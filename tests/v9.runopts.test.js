// tests/v9.runopts.test.js — addendum v9 §48.5 (bloc B5 « options de run ») : tests unitaires
// du resolver pur (src/core/runopts.js), de la persistance settings.v9 (src/core/store.js),
// puis intégration : boot du vrai serveur avec un binaire vibe STUB qui loggue ses argv en JSON,
// session gateway:'telegram' → on vérifie --approval-policy résolu, les --enabled-tools et le
// prefix SOUL dans le premier -p (et PAS dans le second, avec --resume).
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.runopts.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveRunOptions,
  resolveSessionRunOptions,
  sanitizeV9,
  APPROVAL_POLICIES,
  SOUL_MAX_CHARS,
  V9_GLOBS_MAX_PER_SOURCE,
  NATIVE_READONLY_TOOLS,
  memoryWriteApproval,
  memorySourceKind,
} from '../src/core/runopts.js';
import { createStore } from '../src/core/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ================= tests unitaires : resolveRunOptions (pur) ================= */

test('resolveRunOptions — défauts (source web, policy config, pas de toolsets ni SOUL)', () => {
  const r = resolveRunOptions({ session: {}, settings: {}, config: { defaultApproval: 'smart-approve' }, soul: '' });
  assert.deepEqual(r, { source: 'web', approvalPolicy: 'smart-approve', toolGlobs: [], promptPrefix: '', memoryPrefix: '', toolsetFailClosed: false });
});

test('resolveRunOptions — matrice des sources', () => {
  const cfg = { defaultApproval: 'accept-edits' };
  assert.equal(resolveRunOptions({ session: { gateway: 'telegram' }, settings: {}, config: cfg, soul: '' }).source, 'telegram');
  assert.equal(resolveRunOptions({ session: { source: 'cron' }, settings: {}, config: cfg, soul: '' }).source, 'cron');
  // gateway prioritaire sur source
  assert.equal(resolveRunOptions({ session: { gateway: 'discord', source: 'cron' }, settings: {}, config: cfg, soul: '' }).source, 'discord');
  // valeurs invalides → 'web' (jamais de traversal/injection via la source)
  assert.equal(resolveRunOptions({ session: { gateway: '../evil' }, settings: {}, config: cfg, soul: '' }).source, 'web');
  assert.equal(resolveRunOptions({ session: { gateway: 'TELEGRAM' }, settings: {}, config: cfg, soul: '' }).source, 'web');
  assert.equal(resolveRunOptions({ session: { source: 'x'.repeat(40) }, settings: {}, config: cfg, soul: '' }).source, 'web');
  // entrées non objets → défauts sûrs
  assert.deepEqual(resolveRunOptions({}), { source: 'web', approvalPolicy: 'smart-approve', toolGlobs: [], promptPrefix: '', memoryPrefix: '', toolsetFailClosed: false });
  assert.deepEqual(resolveRunOptions(null), { source: 'web', approvalPolicy: 'smart-approve', toolGlobs: [], promptPrefix: '', memoryPrefix: '', toolsetFailClosed: false });
});

test('resolveRunOptions — approvalPolicy : session > platformApprovals[source] > config.defaultApproval', () => {
  const settings = { v9: { platformApprovals: { telegram: 'ask', web: 'auto-approve' } } };
  const cfg = { defaultApproval: 'accept-edits' };
  // 1. la policy explicite de la session gagne toujours
  assert.equal(
    resolveRunOptions({ session: { gateway: 'telegram', approvalPolicy: 'accept-edits' }, settings, config: cfg, soul: '' }).approvalPolicy,
    'accept-edits'
  );
  // 2. sinon la policy de la source
  assert.equal(resolveRunOptions({ session: { gateway: 'telegram', approvalPolicy: '' }, settings, config: cfg, soul: '' }).approvalPolicy, 'ask');
  assert.equal(resolveRunOptions({ session: {}, settings, config: cfg, soul: '' }).approvalPolicy, 'auto-approve');
  // 3. source sans entrée platformApprovals → défaut config
  assert.equal(resolveRunOptions({ session: { gateway: 'slack' }, settings, config: cfg, soul: '' }).approvalPolicy, 'accept-edits');
  // valeurs non whitelistées ignorées des deux côtés
  const bad = { v9: { platformApprovals: { telegram: 'yolo' } } };
  assert.equal(resolveRunOptions({ session: { gateway: 'telegram', approvalPolicy: 'nope' }, settings: bad, config: cfg, soul: '' }).approvalPolicy, 'accept-edits');
  // defaultApproval hors whitelist → repli 'smart-approve'
  assert.equal(resolveRunOptions({ session: {}, settings: {}, config: { defaultApproval: 'yolo' }, soul: '' }).approvalPolicy, 'smart-approve');
  assert.ok(APPROVAL_POLICIES.includes('ask') && APPROVAL_POLICIES.includes('auto-approve'));
});

test('resolveRunOptions — toolGlobs par source (validation + plafond + F4 NATIVE_READONLY_TOOLS + S6b globs dangereux filtrés)', () => {
  const settings = { v9: { platformToolsets: { telegram: ['fs_*', '*vcw_*', 'bad glob', 42, '', 'mcp__vibecodeweb-tools__*'], discord: ['*'] } } };
  const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings, config: {}, soul: '' });
  // F4 + S6b + fix-globs — plus de '*vcw_*' ni de 'mcp__vibecodeweb-tools__*' (ni forcé ni émis tel
  // quel : glob « namespace entier » filtré par isUnsafeToolGlob, y compris préfixé mcp__) ; seuls les
  // globs valides du toolset + les NATIVE_READONLY_TOOLS explicites
  assert.deepEqual(r.toolGlobs, ['fs_*', ...NATIVE_READONLY_TOOLS]);
  assert.equal(r.toolsetFailClosed, false);
  assert.deepEqual(resolveRunOptions({ session: {}, settings, config: {}, soul: '' }).toolGlobs, []);
  // S6b — '*' explicite est un glob dangereux : filtré ; le toolset discord ne contient plus aucun
  // glob valide → FAIL-CLOSED (NATIVE_READONLY_TOOLS + flag), jamais '*' émis tel quel
  const rd = resolveRunOptions({ session: { gateway: 'discord' }, settings, config: {}, soul: '' });
  assert.deepEqual(rd.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  assert.equal(rd.toolsetFailClosed, true);
  assert.ok(!rd.toolGlobs.includes('*') && !rd.toolGlobs.includes('*vcw_*'));
  // S6b — tous les globs « namespace entier » ('*', 'vcw_*', '*vcw_*', 'vcw*', 'vcwx_*') sont filtrés
  for (const unsafe of ['*', 'vcw_*', '*vcw_*', 'vcw*', 'vcwx_*']) {
    const mixed = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: [unsafe, 'read_file'] } } }, config: {}, soul: '' });
    assert.deepEqual(mixed.toolGlobs, ['read_file', ...NATIVE_READONLY_TOOLS], unsafe + ' filtré, glob valide conservé');
    assert.equal(mixed.toolsetFailClosed, false);
    const alone = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: [unsafe] } } }, config: {}, soul: '' });
    assert.deepEqual(alone.toolGlobs, [...NATIVE_READONLY_TOOLS], unsafe + ' seul → fail-closed read-only');
    assert.equal(alone.toolsetFailClosed, true);
    assert.ok(!alone.toolGlobs.includes(unsafe), unsafe + ' jamais émis tel quel');
  }
  // plafond à V9_GLOBS_MAX_PER_SOURCE (+ NATIVE_READONLY_TOOLS forcés)
  const many = { v9: { platformToolsets: { web: Array.from({ length: 100 }, (_, i) => `g${i}_*`) } } };
  const capped = resolveRunOptions({ session: {}, settings: many, config: {}, soul: '' }).toolGlobs;
  assert.equal(capped.length, V9_GLOBS_MAX_PER_SOURCE + NATIVE_READONLY_TOOLS.length);
  for (const t of NATIVE_READONLY_TOOLS) assert.ok(capped.includes(t), t + ' conservé même au plafond');
  // platformToolsets non objet → []
  assert.deepEqual(resolveRunOptions({ session: {}, settings: { v9: { platformToolsets: 'x' } }, config: {}, soul: '' }).toolGlobs, []);
  // FAIL-CLOSED (relecteur S4 finding 4) : toolset défini pour la source mais tous les globs
  // invalides → PAS de retour à « aucun --enabled-tools » (fail-open) mais liste RESTRICTIVE
  // NATIVE_READONLY_TOOLS + flag + log (logger injecté)
  const warns = [];
  const fc = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['!!!invalid'] } } },
    config: {}, soul: '',
    logger: { warn: (m) => warns.push(String(m)) },
  });
  assert.equal(fc.toolsetFailClosed, true, 'toolsetFailClosed levé');
  assert.deepEqual(fc.toolGlobs, [...NATIVE_READONLY_TOOLS], '--enabled-tools restrictif (read-only) émis malgré le toolset invalide');
  assert.equal(warns.length, 1, 'événement fail-closed loggué via le logger injecté');
  assert.ok(/fail-closed/.test(warns[0]) && warns[0].includes('telegram'));
  // variante : mélange invalide (tableau non vide filtré à zéro)
  const fc2 = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: ['bad glob', 42] } } }, config: {}, soul: '' });
  assert.equal(fc2.toolsetFailClosed, true);
  assert.deepEqual(fc2.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  // valeur non tableau (settings édités à la main) → fail-closed idem
  const fc3 = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: 'fs_*' } } }, config: {}, soul: '' });
  assert.equal(fc3.toolsetFailClosed, true);
  assert.deepEqual(fc3.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  // tableau vide explicite → PAS de fail-closed (pas de glob invalide ; comportement F4 conservé)
  const empty = resolveRunOptions({ session: {}, settings: { v9: { platformToolsets: { web: [] } } }, config: {}, soul: '' });
  assert.equal(empty.toolsetFailClosed, false);
  assert.deepEqual(empty.toolGlobs, []);
});

test('resolveRunOptions — injection du SOUL (promptPrefix) et troncature à 8000 car.', () => {
  const cfg = { defaultApproval: 'smart-approve' };
  // injection par défaut quand soul non vide
  const r = resolveRunOptions({ session: { agent: 'neo' }, settings: { v9: {} }, config: cfg, soul: 'Tu es Neo.' });
  assert.equal(r.promptPrefix, '\n\n[SOUL]\nTu es Neo.\n[/SOUL]\n');
  // injectSoul === false → pas d'injection
  assert.equal(resolveRunOptions({ session: {}, settings: { v9: { injectSoul: false } }, config: cfg, soul: 'X' }).promptPrefix, '');
  // soul vide / espaces → pas d'injection
  assert.equal(resolveRunOptions({ session: {}, settings: { v9: {} }, config: cfg, soul: '' }).promptPrefix, '');
  assert.equal(resolveRunOptions({ session: {}, settings: { v9: {} }, config: cfg, soul: '   \n ' }).promptPrefix, '');
  // troncature à SOUL_MAX_CHARS (8000)
  const big = resolveRunOptions({ session: {}, settings: { v9: {} }, config: cfg, soul: 'S'.repeat(20000) });
  assert.equal(big.promptPrefix.length, SOUL_MAX_CHARS);
  assert.ok(big.promptPrefix.startsWith('\n\n[SOUL]\n'));
  assert.equal(SOUL_MAX_CHARS, 8000);
  // v9 non objet → traité comme {} → injectSoul par défaut (true) : le SOUL est injecté
  assert.equal(resolveRunOptions({ session: {}, settings: { v9: 'nope' }, config: cfg, soul: 'X' }).promptPrefix, '\n\n[SOUL]\nX\n[/SOUL]\n');
});

/* ================= tests unitaires : resolveSessionRunOptions (variante câblée) ================= */

test('resolveSessionRunOptions — settings via store, SOUL via readSoul, gateway opt', () => {
  const store = { getSettings: () => ({ v9: { platformApprovals: { telegram: 'ask' }, platformToolsets: { telegram: ['fs_*'] } } }) };
  const calls = [];
  const readSoul = (name) => { calls.push(name); return `SOUL-DE-${name}`; };
  // agent renseigné → readSoul appelé, SOUL injecté ; gateway opt → source telegram
  const r = resolveSessionRunOptions({
    config: { defaultApproval: 'smart-approve' },
    store,
    session: { agent: 'neo', approvalPolicy: '' },
    gateway: 'telegram',
    readSoul,
  });
  assert.deepEqual(calls, ['neo']);
  assert.equal(r.source, 'telegram');
  assert.equal(r.approvalPolicy, 'ask');
  assert.deepEqual(r.toolGlobs, ['fs_*', ...NATIVE_READONLY_TOOLS]); // F4 : natifs read-only forcés, plus de '*vcw_*'
  assert.equal(r.toolsetFailClosed, false);
  assert.equal(r.promptPrefix, '\n\n[SOUL]\nSOUL-DE-neo\n[/SOUL]\n');
  // la session persistée reste prioritaire sur l'option gateway
  const r2 = resolveSessionRunOptions({ config: {}, store, session: { gateway: 'discord', agent: '' }, gateway: 'telegram', readSoul });
  assert.equal(r2.source, 'discord');
  // agent invalide → readSoul jamais appelé, pas de SOUL
  const r3 = resolveSessionRunOptions({ config: {}, store, session: { agent: '../evil', approvalPolicy: null }, gateway: 'web', readSoul });
  assert.deepEqual(calls, ['neo']); // pas de nouvel appel
  assert.equal(r3.promptPrefix, '');
  // readSoul qui throw → '' (ne bloque pas le run)
  const r4 = resolveSessionRunOptions({
    config: {}, store: { getSettings: () => ({}) }, session: { agent: 'neo' },
    readSoul: () => { throw new Error('io'); },
  });
  assert.equal(r4.promptPrefix, '');
  assert.equal(r4.approvalPolicy, 'smart-approve');
  // settings explicites prioritaires sur le store
  const r5 = resolveSessionRunOptions({
    config: { defaultApproval: 'ask' }, store, settings: {}, session: {}, readSoul,
  });
  assert.equal(r5.approvalPolicy, 'ask');
});

/* ================= tests unitaires : sanitizeV9 ================= */

test('sanitizeV9 — normalisation stricte (whitelists, plafonds, jamais de throw)', () => {
  assert.equal(sanitizeV9(null), null); // suppression explicite de la clé
  assert.deepEqual(sanitizeV9('x'), {});
  assert.deepEqual(sanitizeV9([1]), {});
  assert.deepEqual(sanitizeV9({}), {});
  const out = sanitizeV9({
    platformApprovals: { telegram: 'ask', 'bad source': 'ask', discord: 'yolo', web: 'auto-approve' },
    platformToolsets: { telegram: ['fs_*', 'vcw_*', 'bad glob', 7], slack: 'nope', cron: ['*'] },
    injectSoul: false,
    junk: 'drop me',
  });
  assert.deepEqual(out, {
    platformApprovals: { telegram: 'ask', web: 'auto-approve' },
    // S6b — les globs « namespace entier » ('vcw_*', '*') sont retirés de la persistance quand un
    // glob valide subsiste (telegram). P0-4 (audit fonctionnement 2026-12-17) : une source dont
    // TOUS les globs sont invalides (cron: ['*']) n'est PLUS supprimée silencieusement — l'entrée
    // est conservée (tableau brut plafonné) pour que resolveRunOptions déclenche son fail-closed
    // (avant : suppression → toolGlobs=[] → aucun --enabled-tools → tous les outils actifs).
    // slack: 'nope' (non tableau) reste jeté ; [] explicite reste supprimé.
    platformToolsets: { telegram: ['fs_*'], cron: ['*'] },
    injectSoul: false,
  });
  // plafond de globs par source
  const many = sanitizeV9({ platformToolsets: { web: Array.from({ length: 100 }, (_, i) => `g${i}_*`) } });
  assert.equal(many.platformToolsets.web.length, V9_GLOBS_MAX_PER_SOURCE);
});

/* ================= test store : persistance settings.v9 (0600, atomique) ================= */

test('store.saveSettings — normalise et persiste la clé v9 (0600), v9:null supprime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-runopts-store-'));
  try {
    const store = createStore(dir);
    store.saveSettings({
      defaultModel: 'm1',
      v9: { platformApprovals: { telegram: 'ask', evil: 'yolo' }, platformToolsets: { telegram: ['fs_*', 'bad glob'] }, injectSoul: true, junk: 1 },
    });
    const file = path.join(dir, 'settings.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(store.getSettings().v9, {
      platformApprovals: { telegram: 'ask' },
      platformToolsets: { telegram: ['fs_*'] },
      injectSoul: true,
    });
    assert.equal(store.getSettings().defaultModel, 'm1');
    // rechargement au boot → v9 relu tel quel
    const store2 = createStore(dir);
    assert.deepEqual(store2.getSettings().v9.platformApprovals, { telegram: 'ask' });
    // saveSettings SANS v9 → la clé v9 est conservée
    store2.saveSettings({ defaultAgent: 'neo' });
    assert.equal(store2.getSettings().v9.platformToolsets.telegram[0], 'fs_*');
    assert.equal(store2.getSettings().defaultAgent, 'neo');
    // v9: null → clé supprimée
    store2.saveSettings({ v9: null });
    assert.equal(store2.getSettings().v9, undefined);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.v9, undefined);
    assert.equal(raw.defaultAgent, 'neo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================= intégration : boot serveur réel + binaire vibe stub ================= */

const TOKEN = 'R'.repeat(32);
const SOUL_TEXT = 'Tu es Neo, profil de test B5.';

let base, vibeHome, homeDir, dataDir, stubLog, serverLogFile, server;
let PORT, BASE; // port tiré au hasard au boot (évite les collisions avec d'autres suites en parallèle)

function serverEnv(stub) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: dataDir,
    VIBECODEWEB_HOME_DIR: homeDir,
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: stub,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_VIBE_ACP_BIN: '/bin/false',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_STUB_LOG: stubLog,
  };
}

async function api(method, p, body) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

async function waitHealth(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* pas prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function waitRunDone(sessionId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await api('GET', `/api/sessions/${sessionId}`);
    if (r.status === 200 && r.json.session.activeRunId === null) return r.json.session;
    await new Promise((res) => setTimeout(res, 120));
  }
  throw new Error(`run de ${sessionId} non terminé à temps`);
}

function stubSpawns() {
  // lignes JSON {args} écrites par le stub vibe (une par spawn avec -p)
  if (!fs.existsSync(stubLog)) return [];
  return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).args);
}

function spawnWithPrompt(marker) {
  const hits = stubSpawns().filter((args) => {
    const i = args.indexOf('-p');
    return i >= 0 && String(args[i + 1]).includes(marker);
  });
  assert.ok(hits.length > 0, `aucun spawn stub avec -p contenant ${JSON.stringify(marker)}`);
  return hits[hits.length - 1];
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function argAll(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag) out.push(args[i + 1]);
  return out;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-runopts-'));
  vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeDir = fs.realpathSync(path.join(base, 'home'));
  dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  stubLog = path.join(base, 'stub-spawns.log');
  serverLogFile = path.join(base, 'server.log');

  // profil neo avec un SOUL.md (readProfileSoul lit <homeDir>/profiles/<name>/SOUL.md)
  const profDir = path.join(homeDir, 'profiles', 'neo');
  fs.mkdirSync(profDir, { recursive: true });
  fs.writeFileSync(path.join(profDir, 'SOUL.md'), SOUL_TEXT, { mode: 0o600 });

  // settings v9 pré-seédés (persistés via store au boot) : telegram → ask + toolsets, SOUL injecté.
  // '*vcw_*' est volontairement présent dans le seed : S6b — il doit être filtré à la résolution
  // (resolveRunOptions) comme à la lecture (GET /api/settings), jamais émis dans --enabled-tools.
  fs.writeFileSync(
    path.join(dataDir, 'settings.json'),
    JSON.stringify({
      v9: {
        platformApprovals: { telegram: 'ask' },
        platformToolsets: { telegram: ['fs_*', '*vcw_*'] },
        injectSoul: true,
      },
    }),
    { mode: 0o600 }
  );

  // session pré-seédée gateway:'telegram', agent 'neo', approvalPolicy vide (→ policy de la source)
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dataDir, 'sessions.json'),
    JSON.stringify([
      {
        id: 'sess-tg-1', title: 'telegram: test', workdir: homeDir, model: '', agent: 'neo',
        profile: null, projectId: null, promptId: null, mode: null, approvalPolicy: '',
        kind: 'vibe', mistralAgentId: null, vibeSessionId: null,
        createdAt: now, updatedAt: now, activeRunId: null, entries: [], gateway: 'telegram',
      },
    ]),
    { mode: 0o600 }
  );

  // binaire vibe STUB : --version / --help (avec --enabled-tools) / sinon loggue argv + émet 1 entry
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-test\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") {\n' +
      '  process.stdout.write("Usage: vibe [OPTIONS]\\n  --enabled-tools <ENABLED_TOOLS>  Enable specific tools (headless: disables all others). Repeat the flag\\n  -p, --prompt <PROMPT>\\n");\n' +
      '  process.exit(0);\n' +
      '}\n' +
      'try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify({ args }) + "\\n"); } catch {}\n' +
      'const i = args.indexOf("-p");\n' +
      'const p = i >= 0 ? String(args[i + 1]) : "";\n' +
      'const emit = () => {\n' +
      '  const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      '  process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      '  process.exit(0);\n' +
      '};\n' +
      'if (p.includes("SLOWMARK")) setTimeout(emit, 4000); else emit();\n',
    { mode: 0o755 }
  );

  // boot du serveur avec retry sur port aléatoire + vérification que c'est bien NOTRE serveur
  // (GET /api/meta avec notre token doit répondre 200 — sinon un autre process squatte le port)
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    PORT = 18200 + Math.floor(Math.random() * 1500);
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(stub), stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(serverLogFile);
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      await waitHealth(8000);
      const meta = await api('GET', '/api/meta');
      if (meta.status === 200) return; // c'est bien notre serveur
      lastErr = new Error(`port ${PORT} : un autre serveur répond (meta=${meta.status})`);
    } catch (e) {
      lastErr = e;
    }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('intégration — session gateway:telegram : --approval-policy ask, --enabled-tools, prefix SOUL au 1er -p', async () => {
  // 1er message sur la session telegram (approvalPolicy vide → policy de la source 'telegram')
  const send = await api('POST', '/api/sessions/sess-tg-1/messages', { text: 'salut tg' });
  assert.equal(send.status, 202);
  assert.ok(send.json.runId);
  const s = await waitRunDone('sess-tg-1');
  assert.equal(s.vibeSessionId, 'fake-sess-1'); // retenu depuis l'entry du stub
  assert.ok(s.entries.some((e) => e.role === 'assistant' && /pong\(/.test(e.text || '')));

  const args = spawnWithPrompt('salut tg');
  // §48.5 — approvalPolicy résolue : session('') → platformApprovals.telegram('ask')
  assert.equal(argValue(args, '--approval-policy'), 'ask');
  // §48.5 — toolsets par source appliqués via --enabled-tools (stub annonce le flag dans --help)
  // F4 + S6b — plus de '*vcw_*' (ni forcé ni émis tel quel : le '*vcw_*' du seed est filtré comme
  // glob dangereux) ; seuls les globs valides + les NATIVE_READONLY_TOOLS explicites sont passés
  assert.deepEqual(argAll(args, '--enabled-tools'), ['fs_*', ...NATIVE_READONLY_TOOLS]);
  // agent de la session passé tel quel
  assert.equal(argValue(args, '--agent'), 'neo');
  // §48.5 — prefix SOUL injecté dans le PREMIER -p uniquement
  const p = argValue(args, '-p');
  assert.ok(p.startsWith('\n\n[SOUL]\n'), 'le -p doit commencer par le bloc [SOUL]');
  assert.ok(p.includes(SOUL_TEXT));
  assert.ok(p.includes('\n[/SOUL]\n'));
  assert.ok(p.includes('salut tg'));
  assert.ok(p.includes('[MÉMOIRE PERSISTANTE — profil « neo »]'), 'bloc mémoire (remplace le hint de profil) au 1er run');
  assert.ok(p.indexOf('[/SOUL]') < p.indexOf('[MÉMOIRE PERSISTANTE'), 'ordre : SOUL puis mémoire');
  assert.ok(p.includes('lecture seule'), 'toolset défini pour telegram → mémoire annoncée en lecture seule');
  assert.ok(!args.includes('--resume'));

  // le log serveur ne contient JAMAIS le contenu du SOUL ni du prompt (elideArgs sur -p)
  const slog = fs.readFileSync(serverLogFile, 'utf8');
  assert.ok(!slog.includes(SOUL_TEXT));
  assert.ok(!slog.includes('salut tg'));
  assert.ok(slog.includes('source=telegram'));
  assert.ok(slog.includes('policy=ask'));
});

test('intégration — 2e message : --resume, PAS de prefix SOUL, policy de la source conservée', async () => {
  const send = await api('POST', '/api/sessions/sess-tg-1/messages', { text: 'deuxième message' });
  assert.equal(send.status, 202);
  await waitRunDone('sess-tg-1');
  const args = spawnWithPrompt('deuxième message');
  assert.equal(argValue(args, '--resume'), 'fake-sess-1');
  assert.equal(argValue(args, '--approval-policy'), 'ask'); // la policy de la source s'applique à chaque run
  assert.deepEqual(argAll(args, '--enabled-tools'), ['fs_*', ...NATIVE_READONLY_TOOLS]); // F4 + S6b ('*vcw_*' du seed filtré)
  const p = argValue(args, '-p');
  assert.ok(!p.includes('[SOUL]'), 'pas de SOUL au 2e run (resume)');
  assert.ok(p.endsWith('deuxième message'));
});

test('intégration — session web sans agent : policy défaut, pas de toolsets, pas de SOUL', async () => {
  const created = await api('POST', '/api/sessions', {});
  assert.equal(created.status, 201);
  const sid = created.json.session.id;
  // N3/S6b — la policy n'est PAS figée à la création web : approvalPolicy === null (résolution au
  // run via resolveRunOptions : platformApprovals.web > config.defaultApproval)
  assert.equal(created.json.session.approvalPolicy, null);
  // la whitelist 400 sur valeur invalide fournie à la création est conservée
  const badPol = await api('POST', '/api/sessions', { approvalPolicy: 'yolo' });
  assert.equal(badPol.status, 400, badPol.text);
  assert.match(badPol.text, /approvalPolicy invalide/);
  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'hello web' });
  assert.equal(send.status, 202);
  await waitRunDone(sid);
  const args = spawnWithPrompt('hello web');
  // le spawn retombe sur la bonne policy via resolveRunOptions malgré approvalPolicy null :
  // pas de platformApprovals.web → config.defaultApproval ('smart-approve')
  assert.equal(argValue(args, '--approval-policy'), 'smart-approve');
  assert.deepEqual(argAll(args, '--enabled-tools'), []); // pas de platformToolsets.web
  assert.equal(argValue(args, '-p'), 'hello web'); // agent '' → pas de SOUL
  assert.equal(argValue(args, '--agent'), undefined);
});

test('intégration ACP — set_mode résolu, enabled_tools, prefix SOUL au 1er prompt (vibe-acp stub JSON-RPC)', async () => {
  // base dédiée + seeds identiques (settings v9 telegram, session gateway:telegram agent neo, SOUL.md)
  const base2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-runopts-acp-'));
  const vibeHome2 = path.join(base2, 'vibehome');
  fs.mkdirSync(vibeHome2, { recursive: true });
  fs.mkdirSync(path.join(base2, 'home'), { recursive: true });
  const home2 = fs.realpathSync(path.join(base2, 'home'));
  const data2 = path.join(base2, 'data');
  fs.mkdirSync(data2, { recursive: true });
  const acpLog = path.join(base2, 'acp-requests.log');
  const prof2 = path.join(home2, 'profiles', 'neo');
  fs.mkdirSync(prof2, { recursive: true });
  fs.writeFileSync(path.join(prof2, 'SOUL.md'), SOUL_TEXT, { mode: 0o600 });
  fs.writeFileSync(path.join(data2, 'settings.json'), JSON.stringify({
    v9: { platformApprovals: { telegram: 'ask' }, platformToolsets: { telegram: ['fs_*', '*vcw_*'] }, injectSoul: true },
  }), { mode: 0o600 });
  const now2 = new Date().toISOString();
  fs.writeFileSync(path.join(data2, 'sessions.json'), JSON.stringify([{
    id: 'sess-acp-1', title: 'telegram: acp', workdir: home2, model: '', agent: 'neo',
    profile: null, projectId: null, promptId: null, mode: null, approvalPolicy: '',
    kind: 'vibe', mistralAgentId: null, vibeSessionId: null,
    createdAt: now2, updatedAt: now2, activeRunId: null, entries: [], gateway: 'telegram',
  }]), { mode: 0o600 });

  // stub vibe-acp : --version OK, sinon boucle readline JSON-RPC (loggue set_mode / set_config_option / prompt)
  const acpStub = path.join(base2, 'fake-vibe-acp');
  fs.writeFileSync(
    acpStub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-stub 1.0\\n"); process.exit(0); }\n' +
      'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("line", (line) => {\n' +
      '  let msg; try { msg = JSON.parse(line); } catch { return; }\n' +
      '  if (msg.id === undefined) return;\n' +
      '  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");\n' +
      '  const err = () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nf" } }) + "\\n");\n' +
      '  switch (msg.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1, agentCapabilities: {}, serverInfo: { name: "stub" } }); break;\n' +
      '    case "session/new": reply({ sessionId: "acp-sess-1" }); break;\n' +
      '    case "session/load": log({ method: msg.method, sessionId: msg.params.sessionId }); reply({}); break;\n' +
      '    case "session/resume": log({ method: msg.method, sessionId: msg.params.sessionId }); reply({}); break;\n' +
      '    case "session/close": reply({}); break;\n' +
      '    case "session/set_mode": log({ method: msg.method, modeId: msg.params.modeId }); reply({}); break;\n' +
      '    case "session/set_config_option": log({ method: msg.method, configId: msg.params.configId, value: msg.params.value }); reply({}); break;\n' +
      '    case "session/prompt": log({ method: msg.method, prompt: msg.params.prompt }); reply({ stopReason: "end_turn" }); break;\n' +
      '    default: err();\n' +
      '  }\n' +
      '});\n',
    { mode: 0o755 }
  );
  // stub vibe headless (getVersion) — réutilise un stub minimal
  const vibeStub2 = path.join(base2, 'fake-vibe');
  fs.writeFileSync(vibeStub2, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });

  let srv = null;
  let port2 = 0;
  const base2Url = () => `http://127.0.0.1:${port2}`;
  const api2 = async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(base2Url() + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
  try {
    // boot avec retry sur port aléatoire + vérification du token (notre serveur)
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      port2 = 19800 + Math.floor(Math.random() * 1500);
      srv = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
          PATH: '/usr/bin:/bin', HOME: base2, VIBE_HOME: vibeHome2,
          VIBECODEWEB_TOKEN: TOKEN, VIBECODEWEB_DATA_DIR: data2, VIBECODEWEB_HOME_DIR: home2,
          VIBECODEWEB_ALLOWED_DIRS: base2, VIBECODEWEB_PORT: String(port2), VIBECODEWEB_HOST: '127.0.0.1',
          VIBECODEWEB_VIBE_BIN: vibeStub2, VIBECODEWEB_VIBE_MODE: 'acp', VIBECODEWEB_VIBE_ACP_BIN: acpStub,
          VIBECODEWEB_AUTOTITLE: '0', VIBECODEWEB_STUB_LOG: acpLog,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      srv.stdout.on('data', () => {});
      srv.stderr.on('data', () => {});
      try {
        const deadline = Date.now() + 8000;
        let up = false;
        while (Date.now() < deadline && !up) {
          try { up = (await fetch(`${base2Url()}/api/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 150)); }
        }
        if (!up) throw new Error('health KO');
        const meta = await api2('GET', '/api/meta');
        if (meta.status === 200) break; // c'est bien notre serveur
        lastErr = new Error(`port ${port2} squatté (meta=${meta.status})`);
      } catch (e) {
        lastErr = e;
      }
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 400));
      srv = null;
    }
    if (!srv) throw lastErr || new Error('boot ACP impossible');

    // 1er run : session gateway:telegram → set_mode 'ask', enabled_tools, prompt préfixé du SOUL
    const send = await api2('POST', '/api/sessions/sess-acp-1/messages', { text: 'salut acp' });
    assert.equal(send.status, 202);
    {
      const deadline = Date.now() + 15000;
      let done = false;
      while (Date.now() < deadline && !done) {
        const r = await api2('GET', '/api/sessions/sess-acp-1');
        if (r.status === 200 && r.json.session.activeRunId === null) done = true;
        else await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(done, 'run ACP non terminé');
    }
    const reqs = fs.readFileSync(acpLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const setMode = reqs.find((r) => r.method === 'session/set_mode');
    assert.ok(setMode, 'session/set_mode reçu');
    assert.equal(setMode.modeId, 'ask'); // §48.5 — policy résolue (platformApprovals.telegram)
    const toolsOpt = reqs.find((r) => r.method === 'session/set_config_option' && r.configId === 'enabled_tools');
    assert.ok(toolsOpt, 'set_config_option enabled_tools reçu');
    assert.deepEqual(toolsOpt.value, ['fs_*', ...NATIVE_READONLY_TOOLS]); // toolsets par source (S6b : '*vcw_*' du seed filtré) + F4 natifs read-only
    const prompts = reqs.filter((r) => r.method === 'session/prompt').map((r) => r.prompt[0].text);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].startsWith('\n\n[SOUL]\n') && prompts[0].includes(SOUL_TEXT) && prompts[0].includes('salut acp') && prompts[0].includes('[MÉMOIRE PERSISTANTE — profil « neo »]'));

    // 2e run : resume (session/load), PAS de SOUL dans le prompt
    const send2 = await api2('POST', '/api/sessions/sess-acp-1/messages', { text: 'deuxième acp' });
    assert.equal(send2.status, 202);
    {
      const deadline = Date.now() + 15000;
      let done = false;
      while (Date.now() < deadline && !done) {
        const r = await api2('GET', '/api/sessions/sess-acp-1');
        if (r.status === 200 && r.json.session.activeRunId === null) done = true;
        else await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(done, '2e run ACP non terminé');
    }
    const reqs2 = fs.readFileSync(acpLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const loads = reqs2.filter((r) => r.method === 'session/load');
    assert.ok(loads.length >= 1, 'session/load (resume) reçu au 2e run');
    const prompts2 = reqs2.filter((r) => r.method === 'session/prompt').map((r) => r.prompt[0].text);
    assert.equal(prompts2.length, 2);
    assert.ok(!prompts2[1].includes('[SOUL]'), 'pas de SOUL au 2e prompt');
    assert.ok(!prompts2[1].includes('MÉMOIRE PERSISTANTE') && !prompts2[1].includes('[MEMORY]'), 'ACP : pas de bloc mémoire au 2e prompt (1er message uniquement)');
    assert.ok(prompts2[0].indexOf('[/SOUL]') < prompts2[0].indexOf('[MÉMOIRE PERSISTANTE'), 'ACP : ordre SOUL puis mémoire');
    assert.ok(prompts2[1].endsWith('deuxième acp'));
    const setMode2 = reqs2.filter((r) => r.method === 'session/set_mode').pop();
    assert.equal(setMode2.modeId, 'ask'); // policy de la source à chaque run
  } finally {
    try { srv && srv.kill('SIGTERM'); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base2, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

test('intégration — 409 si un run est déjà actif (API ctx.vibe inchangée)', async () => {
  // le stub reste 4 s sur un prompt contenant SLOWMARK → fenêtre déterministe pour le 2e POST
  const send = await api('POST', '/api/sessions/sess-tg-1/messages', { text: 'SLOWMARK encore un' });
  assert.equal(send.status, 202);
  const again = await api('POST', '/api/sessions/sess-tg-1/messages', { text: 'conflit' });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'conflict');
  await waitRunDone('sess-tg-1', 15000);
  // stop sur session sans run actif → ok:true (API existante)
  const stop = await api('POST', '/api/sessions/sess-tg-1/stop', {});
  assert.equal(stop.status, 200);
  assert.deepEqual(stop.json, { ok: true });
});

test('QA §48.5 — PUT /api/settings forward la clé v9 (sanitizeV9 via store) et GET /api/settings la renvoie normalisée', async () => {
  // 1. GET initial : v9 pré-seédé au boot, renvoyé normalisé (sanitizeV9 à la lecture :
  // S6b — le '*vcw_*' du seed est filtré, jamais renvoyé tel quel)
  const g0 = await api('GET', '/api/settings');
  assert.equal(g0.status, 200);
  assert.deepEqual(g0.json.v9, {
    platformApprovals: { telegram: 'ask' },
    platformToolsets: { telegram: ['fs_*'] },
    injectSoul: true,
  });

  // 2. PUT avec v9 (correctif QA server.js) → 200 et la réponse contient v9 normalisé
  const put = await api('PUT', '/api/settings', {
    v9: { platformApprovals: { telegram: 'ask' }, platformToolsets: { telegram: ['fs_*'] }, injectSoul: false },
  });
  assert.equal(put.status, 200);
  assert.deepEqual(put.json.v9, {
    platformApprovals: { telegram: 'ask' },
    platformToolsets: { telegram: ['fs_*'] },
    injectSoul: false,
  });

  // 3. GET renvoie la valeur persistée (relue + renormalisée à la lecture)
  const g1 = await api('GET', '/api/settings');
  assert.equal(g1.status, 200);
  assert.deepEqual(g1.json.v9, put.json.v9);

  // 4. valeurs invalides sanitisées (jamais persistées telles quelles) : policy hors whitelist,
  //    source invalide, glob invalide, injectSoul non booléen, champ inconnu → jetés
  const putBad = await api('PUT', '/api/settings', {
    v9: {
      platformApprovals: { telegram: 'yolo', 'BAD SOURCE': 'ask', discord: 'ask' },
      platformToolsets: { telegram: ['fs_*', 'bad glob', 42] },
      injectSoul: 'oui',
      champInconnu: true,
    },
  });
  assert.equal(putBad.status, 200);
  assert.deepEqual(putBad.json.v9, {
    platformApprovals: { discord: 'ask' },
    platformToolsets: { telegram: ['fs_*'] },
  });

  // 5. v9 non-objet → sanitisée en {} (pas d'erreur 500)
  const putStr = await api('PUT', '/api/settings', { v9: 'garbage' });
  assert.equal(putStr.status, 200);
  assert.deepEqual(putStr.json.v9, {});

  // 6. v9: null → clé supprimée, GET renvoie {}
  const putNull = await api('PUT', '/api/settings', { v9: null });
  assert.equal(putNull.status, 200);
  assert.deepEqual(putNull.json.v9, {});
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.ok(!('v9' in onDisk));
  assert.equal(fs.statSync(path.join(dataDir, 'settings.json')).mode & 0o777, 0o600);

  // 7. CSRF : PUT sans X-Requested-With → 403
  const noCsrf = await fetch(BASE + '/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ v9: {} }),
  });
  assert.equal(noCsrf.status, 403);

  // restaure le seed v9 (les tests d'intégration du haut lisent platformApprovals.telegram)
  const restore = await api('PUT', '/api/settings', {
    v9: { platformApprovals: { telegram: 'ask' }, platformToolsets: { telegram: ['fs_*', '*vcw_*'] }, injectSoul: true },
  });
  assert.equal(restore.status, 200);
  assert.deepEqual(restore.json.v9.platformToolsets.telegram, ['fs_*'], 'S6b : *vcw_* du PUT filtré à l\'écriture (sanitizeV9 dans saveSettings)');
});

test('bloc mémoire — présent dès qu’il y a un profil (même mémoire vide), consignes d’usage, profil invalide → rien', () => {
  const r = resolveRunOptions({ session: { agent: 'neo' }, settings: {}, config: {}, soul: '' });
  assert.ok(r.memoryPrefix.startsWith('\n\n[MÉMOIRE PERSISTANTE — profil « neo »]\n'), 'en-tête avec le nom du profil');
  assert.ok(r.memoryPrefix.includes('[MEMORY]\n(vide)\n[/MEMORY]') && r.memoryPrefix.includes('[USER]\n(vide)\n[/USER]'), 'mémoire vide affichée « (vide) »');
  assert.match(r.memoryPrefix, /vcw_memory/, 'outil de mise à jour nommé');
  assert.match(r.memoryPrefix, /sans attendre qu'on te le demande/, 'consigne proactive');
  assert.match(r.memoryPrefix, /À retenir/);
  assert.match(r.memoryPrefix, /À ne pas retenir/);
  assert.ok(!/profile="/.test(r.memoryPrefix), 'plus de consigne obsolète « passe profile= »');
  // session.profile prioritaire sur session.agent
  assert.ok(resolveRunOptions({ session: { profile: 'trinity', agent: 'neo' }, settings: {}, config: {}, soul: '' }).memoryPrefix.includes('« trinity »'));
  // profil invalide / absent (et pas de snapshot) → aucun bloc
  assert.equal(resolveRunOptions({ session: { agent: '../evil' }, settings: {}, config: {}, soul: '' }).memoryPrefix, '');
  assert.equal(resolveRunOptions({ session: {}, settings: {}, config: {}, soul: '' }).memoryPrefix, '');
  assert.ok(!('profileHint' in r), 'profileHint supprimé (remplacé par le bloc mémoire)');
});

test('bloc mémoire — place utilisée / plafonds du snapshot', () => {
  const snap = { memory: '§ a\nprod = zorglub-42', user: '§ u\naime le café', at: 'x', limits: { memory: 4000, user: 2000 } };
  const r = resolveRunOptions({ session: { profile: 'neo' }, settings: {}, config: {}, soul: '', memorySnapshot: snap });
  assert.ok(r.memoryPrefix.includes(`MEMORY ${snap.memory.length}/4\u202f000 car.`), r.memoryPrefix.slice(0, 300));
  assert.ok(r.memoryPrefix.includes(`USER ${snap.user.length}/2\u202f000 car.`));
  assert.ok(r.memoryPrefix.includes('[MEMORY]\n§ a\nprod = zorglub-42\n[/MEMORY]'));
  // snapshot ancien (sans limits) → usage seul, sans plafond
  const r2 = resolveRunOptions({ session: { profile: 'neo' }, settings: {}, config: {}, soul: '', memorySnapshot: { memory: 'abc', user: '', at: 'x' } });
  assert.ok(r2.memoryPrefix.includes('MEMORY 3 car.') && r2.memoryPrefix.includes('USER 0 car.'));
});

test('bloc mémoire — mode d’écriture annoncé : direct (web), validation (gateway/cron), lecture seule (toolset)', () => {
  const mk = (session, settings = {}, runSource) => resolveRunOptions({ session, settings, config: {}, soul: '', runSource }).memoryPrefix;
  const APPROVAL = /validation par un humain/;
  const RO = /lecture seule/;
  // web : écriture directe
  const web = mk({ profile: 'neo' });
  assert.ok(!APPROVAL.test(web) && !RO.test(web) && /Tiens-la à jour/.test(web));
  // gateway / cron : validation par défaut
  assert.match(mk({ profile: 'neo', gateway: 'telegram' }), APPROVAL);
  assert.match(mk({ profile: 'neo', cronJobId: 'job1', source: 'cron' }), APPROVAL);
  // réglage memory.writeApproval : booléen global, par kind de source, par source brute
  assert.ok(!APPROVAL.test(mk({ profile: 'neo', gateway: 'telegram' }, { v9: { memory: { writeApproval: false } } })));
  assert.match(mk({ profile: 'neo' }, { v9: { memory: { writeApproval: true } } }), APPROVAL);
  assert.ok(!APPROVAL.test(mk({ profile: 'neo', gateway: 'telegram' }, { v9: { memory: { writeApproval: { gateway: false } } } })));
  assert.ok(!APPROVAL.test(mk({ profile: 'neo', gateway: 'telegram' }, { v9: { memory: { writeApproval: { 'gateway:telegram:42': false } } } }, 'gateway:telegram:42')));
  assert.match(mk({ profile: 'neo', gateway: 'telegram' }, { v9: { memory: { writeApproval: { 'gateway:telegram:42': false } } } }, 'gateway:telegram:7'), APPROVAL);
  // toolset défini pour la source → vcw_memory jamais activable → lecture seule, sans consignes d'écriture
  const ro = mk({ profile: 'neo', gateway: 'telegram' }, { v9: { platformToolsets: { telegram: ['read_file'] } } });
  assert.match(ro, RO);
  assert.ok(!/Tiens-la à jour/.test(ro) && !/À retenir/.test(ro), 'pas de consigne d’écriture en lecture seule');
});

test('bloc mémoire — memoryWriteApproval identique à la règle du pont MCP (writeApprovalFor)', () => {
  assert.equal(memoryWriteApproval({}, 'web', 'web'), false);
  assert.equal(memoryWriteApproval({}, 'none', ''), false);
  assert.equal(memoryWriteApproval({}, 'gateway', 'gateway:telegram:1'), true);
  assert.equal(memoryWriteApproval({}, 'cron', 'cron:j'), true);
  assert.equal(memoryWriteApproval({}, 'other', 'x'), true);
  assert.equal(memoryWriteApproval({ memory: { writeApproval: { cron: false } } }, 'cron', 'cron:j'), false);
  assert.equal(memorySourceKind({ gateway: 'slack', source: 'web' }), 'gateway');
  assert.equal(memorySourceKind({ cronJobId: 'j' }), 'cron');
  assert.equal(memorySourceKind({ source: 'cron' }), 'cron');
  assert.equal(memorySourceKind({ source: 'teams' }), 'other');
  assert.equal(memorySourceKind({}), 'web');
});

/* ================= F3 (audit §1 S3 / §5 F3) — sessions créées via les VRAIS chemins ================= */
// ensureRoom (gateway) et ensureSession (cron) créent la session avec approvalPolicy NON figé
// (null) → la policy résolue au run vient de platformApprovals[source] (source = gateway / 'cron').

test('F3 — session créée via ensureRoom (POST /api/gateway/telegram/chats) : approvalPolicy null + spawn « --approval-policy ask » (platformApprovals.telegram)', async () => {
  // vrai chemin de création de room → ensureRoom (pas de session fabriquée à la main)
  const link = await api('POST', '/api/gateway/telegram/chats', { chatId: '555000777', label: 'room s3 f3' });
  assert.equal(link.status, 201, link.text);
  const sid = link.json.chat.sessionId;
  assert.ok(sid);
  // F3 : la session persistée a approvalPolicy null (non figé) et gateway 'telegram'
  const g = await api('GET', `/api/sessions/${sid}`);
  assert.equal(g.status, 200);
  assert.equal(g.json.session.approvalPolicy, null, 'F3 : ensureRoom ne fige plus approvalPolicy (null)');
  assert.equal(g.json.session.gateway, 'telegram');
  // run sur cette session → la policy résolue = platformApprovals.telegram ('ask' seedé)
  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'salut room s3 f3' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sid);
  const args = spawnWithPrompt('salut room s3 f3');
  assert.equal(argValue(args, '--approval-policy'), 'ask', 'F3 : platformApprovals.telegram appliqué au spawn (session créée via ensureRoom)');
  assert.deepEqual(argAll(args, '--enabled-tools'), ['fs_*', ...NATIVE_READONLY_TOOLS]); // S6b : '*vcw_*' filtré
  // le log serveur trace la source résolue
  const slog = fs.readFileSync(serverLogFile, 'utf8');
  assert.ok(slog.includes('source=telegram'));
  assert.ok(slog.includes('policy=ask'));
});

test('F3 — session cron créée via ensureSession (POST /api/cron + /run) : source « cron », approvalPolicy null + spawn « --approval-policy ask » (platformApprovals.cron)', async () => {
  // réglage platformApprovals.cron = 'ask' (la seed ne contient que telegram)
  const put = await api('PUT', '/api/settings', {
    v9: { platformApprovals: { telegram: 'ask', cron: 'ask' }, platformToolsets: { telegram: ['fs_*', '*vcw_*'] }, injectSoul: true },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.v9.platformApprovals.cron, 'ask');
  assert.deepEqual(put.json.v9.platformToolsets.telegram, ['fs_*'], 'S6b : *vcw_* du PUT filtré à la persistance');
  try {
    // job cron (delivery session par défaut) → ensureSession crée la session dédiée au run
    const job = await api('POST', '/api/cron', {
      name: 's3-cron-f3', prompt: 'rappel s3 cron f3 {{now}}', schedule: { kind: 'interval', everySec: 3600 }, enabled: false,
    });
    assert.equal(job.status, 201, job.text);
    const jid = job.json.job.id;
    const run = await api('POST', `/api/cron/${jid}/run`, {});
    assert.equal(run.status, 202, run.text);
    const sid = run.json.sessionId;
    assert.ok(sid);
    // F3 : la session dédiée a source 'cron' (plus 'web') et approvalPolicy null (non figé)
    const g = await api('GET', `/api/sessions/${sid}`);
    assert.equal(g.status, 200);
    assert.equal(g.json.session.source, 'cron', 'F3 : ensureSession pose source=cron');
    assert.equal(g.json.session.approvalPolicy, null, 'F3 : ensureSession ne fige plus approvalPolicy (null)');
    assert.equal(g.json.session.cronJobId, jid);
    await waitRunDone(sid);
    const args = spawnWithPrompt('rappel s3 cron f3');
    assert.equal(argValue(args, '--approval-policy'), 'ask', 'F3 : platformApprovals.cron appliqué au spawn (session créée via ensureSession)');
    // pas de toolset pour la source 'cron' → aucun --enabled-tools
    assert.deepEqual(argAll(args, '--enabled-tools'), []);
    const slog = fs.readFileSync(serverLogFile, 'utf8');
    assert.ok(slog.includes('source=cron'), 'log serveur : source=cron');
    assert.ok(slog.includes('policy=ask'));
  } finally {
    // restaure la seed v9 (telegram uniquement) pour ne pas polluer d'éventuels tests suivants
    const restore = await api('PUT', '/api/settings', {
      v9: { platformApprovals: { telegram: 'ask' }, platformToolsets: { telegram: ['fs_*', '*vcw_*'] }, injectSoul: true },
    });
    assert.equal(restore.status, 200);
  }
});
