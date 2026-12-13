// tests/v9.memory.test.js — bloc B1 de l'addendum v9 (CONTRACT.md §48.1) : mémoire & persona
// façon Hermes (MEMORY.md / USER.md / SOUL.md + curator).
//
// - Tests UNITAIRES des helpers purs src/core/memory.js (validation RE_ID/RE_KIND, plafond
//   100 000 car., roundtrip readDoc/writeDoc, écriture atomique 0600, profil inconnu → null,
//   symlink hors racine → 403).
// - Tests d'INTÉGRATION HTTP : boot du vrai serveur (process fils, port dédié, data/home
//   temporaires, faux binaire vibe headless) → routes /api/profiles/:name/memory* (GET/PUT,
//   404/400/401/403) + POST curate (202, session « Curator <name> », run vibe, 409 si run actif,
//   réutilisation de la session) + audit sans contenu.
// - Pont MCP (src/mcp-tools-server.js en process fils) : tools/list expose vcw_memory_read /
//   vcw_soul_read / vcw_memory_write (avec kind? dans le schéma) ; tools/call read/write sur
//   chaque kind, rétrocompatibilité (kind omis = append MEMORY.md), profil inconnu → isError.
//
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.memory.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readDoc,
  writeDoc,
  profileDirOrNull,
  docRelPath,
  RE_KIND,
  MEMORY_KINDS,
  MAX_DOC_CHARS,
} from '../src/core/memory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18941; // port dédié au bloc B1 (18923=v8, 18931=B3 cron, 18934=B6 analytics, 18947=B4 skills)
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'T'.repeat(32);

/* ================= partie 1 : tests unitaires de src/core/memory.js ================= */

function unitCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-mem-unit-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { dir, ctx: { config: { homeDir: home } }, home };
}

function mkProfile(ctx, name) {
  const dir = path.join(ctx.config.homeDir, 'profiles', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.toml'), `display_name = "${name}"\nkind = "vibe"\n`);
}

test('unit: RE_KIND / MEMORY_KINDS / docRelPath', () => {
  assert.deepEqual(MEMORY_KINDS, ['memory', 'user', 'soul']);
  for (const k of MEMORY_KINDS) assert.ok(RE_KIND.test(k));
  for (const bad of ['', 'Memory', 'sessions', 'memory2', '../x', 'a b']) assert.ok(!RE_KIND.test(bad));
  assert.equal(docRelPath('memory'), path.join('memory', 'MEMORY.md'));
  assert.equal(docRelPath('user'), path.join('memory', 'USER.md'));
  assert.equal(docRelPath('soul'), 'SOUL.md');
  assert.throws(() => docRelPath('nope'), (e) => e.status === 400 && e.code === 'bad_request');
});

test('unit: writeDoc/readDoc roundtrip sur les 3 kinds, 0600, atomique', async () => {
  const { dir, ctx } = unitCtx();
  try {
    mkProfile(ctx, 'neo');
    for (const kind of MEMORY_KINDS) {
      const content = `# doc ${kind}\n\n- info ${kind}\n`;
      const w = await writeDoc(ctx, 'neo', kind, content);
      assert.ok(w && typeof w.bytes === 'number' && w.bytes > 0, `writeDoc ${kind} → {file, bytes}`);
      assert.equal(readDoc(ctx, 'neo', kind), content, `roundtrip ${kind}`);
      const file = path.join(ctx.config.homeDir, 'profiles', 'neo', docRelPath(kind));
      assert.equal(fs.readFileSync(file, 'utf8'), content);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, `mode 0600 pour ${kind}`);
    }
    // remplacement (sémantique PUT) + aucun fichier tmp laissé derrière
    await writeDoc(ctx, 'neo', 'memory', 'remplacé\n');
    assert.equal(readDoc(ctx, 'neo', 'memory'), 'remplacé\n');
    const leftovers = fs.readdirSync(path.join(ctx.config.homeDir, 'profiles', 'neo', 'memory')).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftovers, [], 'pas de fichier tmp résiduel (atomique tmp+rename)');
    // readDoc sur fichier absent → '' (pas d'erreur)
    mkProfile(ctx, 'vide');
    assert.equal(readDoc(ctx, 'vide', 'soul'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unit: validations — name RE_ID, kind, plafond 100 000, profil inconnu → null', async () => {
  const { dir, ctx } = unitCtx();
  try {
    mkProfile(ctx, 'neo');
    // name invalide → 400 (jamais de traversal)
    for (const bad of ['../evil', 'a b', 'x'.repeat(65), '', 'a/b']) {
      assert.throws(() => readDoc(ctx, bad, 'memory'), (e) => e.status === 400 && e.code === 'bad_request');
      await assert.rejects(() => writeDoc(ctx, bad, 'memory', 'x'), (e) => e.status === 400);
      assert.throws(() => profileDirOrNull(ctx, bad), (e) => e.status === 400);
    }
    // kind invalide → 400
    assert.throws(() => readDoc(ctx, 'neo', 'nope'), (e) => e.status === 400);
    await assert.rejects(() => writeDoc(ctx, 'neo', 'nope', 'x'), (e) => e.status === 400);
    // content invalide → 400
    await assert.rejects(() => writeDoc(ctx, 'neo', 'memory', 42), (e) => e.status === 400);
    await assert.rejects(() => writeDoc(ctx, 'neo', 'memory', 'x'.repeat(MAX_DOC_CHARS + 1)), (e) => e.status === 400);
    assert.equal(MAX_DOC_CHARS, 100_000);
    const ok = await writeDoc(ctx, 'neo', 'memory', 'x'.repeat(MAX_DOC_CHARS));
    assert.equal(ok.bytes, MAX_DOC_CHARS);
    // profil inconnu → null (pas d'exception)
    assert.equal(readDoc(ctx, 'inconnu', 'memory'), null);
    assert.equal(await writeDoc(ctx, 'inconnu', 'memory', 'x'), null);
    assert.equal(profileDirOrNull(ctx, 'inconnu'), null);
    // dossier présent mais SANS profile.toml → pas un profil
    fs.mkdirSync(path.join(ctx.config.homeDir, 'profiles', 'pasunprofil'), { recursive: true });
    assert.equal(readDoc(ctx, 'pasunprofil', 'memory'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unit: symlink posé dans profiles/ pointant hors de la racine → 403', async () => {
  const { dir, ctx } = unitCtx();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-mem-outside-'));
    fs.writeFileSync(path.join(outside, 'profile.toml'), 'kind = "vibe"\n');
    const root = path.join(ctx.config.homeDir, 'profiles');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'evil'), 'dir');
    assert.throws(() => readDoc(ctx, 'evil', 'memory'), (e) => e.status === 403 && e.code === 'forbidden');
    await assert.rejects(() => writeDoc(ctx, 'evil', 'memory', 'x'), (e) => e.status === 403);
    fs.rmSync(outside, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================= partie 2 : intégration HTTP (serveur réel) ================= */

let base;
let server;
let vibeHomeDir;
let fakeVibe;
let delayFile;

async function waitHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* pas encore prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function waitRunDone(sessionId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let sess;
  while (Date.now() < deadline) {
    sess = (await api('GET', `/api/sessions/${sessionId}`)).json.session;
    if (sess && !sess.activeRunId) return sess;
    await new Promise((r) => setTimeout(r, 100));
  }
  return sess;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9mem-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  delayFile = path.join(base, 'vibe-delay-ms');
  // faux binaire vibe headless : émet UNE entry assistant « pong(<prompt>) » ; délai optionnel
  // via le fichier <base>/vibe-delay-ms (sert à tester le 409 du curator pendant un run actif)
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'let delay = 0;\n' +
      'try { delay = parseInt(fs.readFileSync(process.env.FAKE_VIBE_DELAY_FILE, "utf8"), 10) || 0; } catch {}\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 80) + ")" };\n' +
      'const emit = () => process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'if (delay > 0) setTimeout(emit, delay); else emit();\n',
    { mode: 0o755 }
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: base,
        VIBE_HOME: vibeHomeDir,
        VIBECODEWEB_TOKEN: TOKEN,
        VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
        VIBECODEWEB_ALLOWED_DIRS: base,
        VIBECODEWEB_PORT: String(PORT),
        VIBECODEWEB_HOST: '127.0.0.1',
        VIBECODEWEB_VIBE_BIN: fakeVibe,
        VIBECODEWEB_VIBE_MODE: 'headless',
        FAKE_VIBE_DELAY_FILE: delayFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = fs.createWriteStream(path.join(base, `server-${attempt}.log`));
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      await waitHealth(8000);
      return;
    } catch (e) {
      try { server.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('boot du serveur de test impossible');
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('intégration: routes /api/profiles/:name/memory — GET all/kind, PUT, 404/400/401/403, 0600, AGENTS.md régénéré', async () => {
  const home = path.join(base, 'home');
  // profil de test
  const c = await api('POST', '/api/profiles', { name: 'neo', displayName: 'Neo', soul: 'Tu es Neo.\n' });
  assert.equal(c.status, 201, c.text);

  // GET all → 3 documents vides au départ (soul vient du POST)
  let r = await api('GET', '/api/profiles/neo/memory');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json).sort(), ['memory', 'soul', 'user']);
  assert.equal(r.json.soul, 'Tu es Neo.', 'le POST /api/profiles trimme le soul (validation existante)');
  assert.equal(r.json.memory, '');

  // PUT memory
  const memContent = '# Mémoire de Neo\n\n- 2026-01-01 : décision importante\n';
  r = await api('PUT', '/api/profiles/neo/memory/memory', { content: memContent });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.kind, 'memory');
  assert.equal(r.json.bytes, Buffer.byteLength(memContent, 'utf8'));
  // GET kind
  r = await api('GET', '/api/profiles/neo/memory/memory');
  assert.equal(r.status, 200);
  assert.equal(r.json.kind, 'memory');
  assert.equal(r.json.content, memContent);
  // GET all reflète le PUT
  r = await api('GET', '/api/profiles/neo/memory');
  assert.equal(r.json.memory, memContent);
  // fichier sur disque, 0600, au bon endroit
  const memFile = path.join(home, 'profiles', 'neo', 'memory', 'MEMORY.md');
  assert.equal(fs.readFileSync(memFile, 'utf8'), memContent);
  assert.equal(fs.statSync(memFile).mode & 0o777, 0o600);
  // AGENTS.md du contexte régénéré par le PUT — P4.4 : il ne contient PLUS la mémoire
  // (injectée par Skiron dans le préfixe du prompt au 1er run, snapshot gelé), juste un
  // pointeur ; la mémoire reste sur disque dans MEMORY.md (assertions ci-dessus)
  const agentsMd = fs.readFileSync(path.join(home, 'profiles', 'neo', 'context', 'AGENTS.md'), 'utf8');
  assert.ok(!agentsMd.includes('décision importante'), 'P4.4 : AGENTS.md ne contient plus le contenu mémoire (pas de double injection)');
  assert.ok(!agentsMd.includes('## Mémoire'), 'P4.4 : plus de section « ## Mémoire » dans AGENTS.md');
  assert.ok(agentsMd.includes('vcw_sessions_search'), 'pointeur présent dans AGENTS.md');

  // PUT user + soul
  r = await api('PUT', '/api/profiles/neo/memory/user', { content: '- préfère le thème sombre\n' });
  assert.equal(r.status, 200);
  assert.equal(r.json.kind, 'user');
  r = await api('PUT', '/api/profiles/neo/memory/soul', { content: 'Tu es Neo, version 2.\n' });
  assert.equal(r.status, 200);
  assert.equal(r.json.kind, 'soul');
  r = await api('GET', '/api/profiles/neo/memory/soul');
  assert.equal(r.json.content, 'Tu es Neo, version 2.\n');
  // kind=soul → prompt vibe resynchronisé
  const promptFile = path.join(vibeHomeDir, '.vibe', 'prompts', 'neo.md');
  assert.equal(fs.readFileSync(promptFile, 'utf8'), 'Tu es Neo, version 2.\n');
  // SOUL.md 0600
  assert.equal(fs.statSync(path.join(home, 'profiles', 'neo', 'SOUL.md')).mode & 0o777, 0o600);

  // validations
  assert.equal((await api('GET', '/api/profiles/inconnu/memory')).status, 404, 'GET all profil inconnu → 404');
  assert.equal((await api('GET', '/api/profiles/inconnu/memory/memory')).status, 404, 'GET kind profil inconnu → 404');
  assert.equal((await api('GET', '/api/profiles/neo/memory/badkind')).status, 400, 'kind invalide → 400');
  assert.equal((await api('GET', '/api/profiles/bad%20name/memory')).status, 400, 'name invalide → 400');
  assert.equal((await api('PUT', '/api/profiles/neo/memory/badkind', { content: 'x' })).status, 400);
  assert.equal((await api('PUT', '/api/profiles/neo/memory/memory', { content: 42 })).status, 400, 'content non chaîne → 400');
  assert.equal((await api('PUT', '/api/profiles/neo/memory/memory', { content: 'x'.repeat(100_001) })).status, 400, '> 100 000 car. → 400');
  assert.equal((await api('PUT', '/api/profiles/inconnu/memory/memory', { content: 'x' })).status, 404);
  // auth / CSRF
  assert.equal((await api('GET', '/api/profiles/neo/memory', undefined, { auth: false })).status, 401);
  assert.equal((await api('PUT', '/api/profiles/neo/memory/memory', { content: 'x' }, { xw: false })).status, 403);

  // audit : memory.write loggé avec name/kind/bytes, JAMAIS le contenu
  const auditRaw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.match(auditRaw, /memory\.write/);
  assert.ok(!auditRaw.includes('décision importante'), 'le contenu mémoire ne doit jamais être audité');
  assert.ok(!auditRaw.includes(TOKEN), 'le token ne doit jamais être loggué');
});

test('intégration: POST /api/profiles/:name/memory/curate → 202, session « Curator neo », run vibe, réutilisation, 409, 404', async () => {
  const home = path.join(base, 'home');
  // curate sur profil inconnu → 404
  assert.equal((await api('POST', '/api/profiles/inconnu/memory/curate', {})).status, 404);
  // sessionId invalide → 400 ; session inconnue → 404
  assert.equal((await api('POST', '/api/profiles/neo/memory/curate', { sessionId: 'bad id!' })).status, 400);
  assert.equal((await api('POST', '/api/profiles/neo/memory/curate', { sessionId: 'inconnu-1' })).status, 404);

  // premier curate → session dédiée créée + run lancé
  let r = await api('POST', '/api/profiles/neo/memory/curate', {});
  assert.equal(r.status, 202, r.text);
  assert.ok(r.json.runId && r.json.sessionId);
  const sid = r.json.sessionId;
  let sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
  assert.equal(sess.title, 'Curation mémoire · neo');
  assert.equal(sess.workdir, fs.realpathSync(home), 'workdir = homeDir');
  assert.equal(sess.curator, 'neo');
  assert.equal(sess.activeRunId, r.json.runId);

  // 409 pendant que le run est actif (faux vibe retardé via le fichier délai)
  fs.writeFileSync(delayFile, '2500');
  try {
    // deuxième curate (même profil) → réutilise la session, mais le run est actif → 409
    // (on force un run actif d'abord : le 1er curate a pu terminer entre-temps, on relance)
    if (!sess.activeRunId) {
      r = await api('POST', '/api/profiles/neo/memory/curate', {});
      assert.equal(r.status, 202);
      assert.equal(r.json.sessionId, sid, 'réutilisation de la session dédiée');
    }
    const r2 = await api('POST', '/api/profiles/neo/memory/curate', {});
    assert.equal(r2.status, 409, 'run actif → 409 conflict');
  } finally {
    fs.rmSync(delayFile, { force: true });
  }

  // attendre la fin du run → la session a des entries (faux vibe) et activeRunId null
  sess = await waitRunDone(sid);
  assert.ok(sess && !sess.activeRunId, 'run terminé');
  assert.ok(sess.entries.length >= 1, 'le run factice a produit une entry');
  assert.match(JSON.stringify(sess.entries), /pong\(/);

  // curate avec sessionId explicite → réutilise CETTE session
  const s2 = await api('POST', '/api/sessions', { title: 'session cible' });
  assert.equal(s2.status, 201);
  const sid2 = s2.json.session.id;
  r = await api('POST', '/api/profiles/neo/memory/curate', { sessionId: sid2 });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.sessionId, sid2);
  await waitRunDone(sid2);

  // audit du curate (sans le prompt)
  const auditRaw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.match(auditRaw, /memory\.curate/);
  assert.ok(!auditRaw.includes('Curation de la mémoire'), 'le prompt de curation n\'est jamais audité');
});

/* ================= partie 3 : pont MCP (process fils) ================= */

function mcpTools(calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: base,
        VIBE_HOME: vibeHomeDir,
        VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
        VIBECODEWEB_VIBE_BIN: fakeVibe,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) { try { responses.push(JSON.parse(line)); } catch { /* ignore */ } }
      }
    });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} });
    for (const c of calls) send({ jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: c.name, arguments: c.arguments || {} } });
    const wanted = new Set([99, ...calls.map((c) => c.id)]);
    const deadline = Date.now() + 10_000;
    (function poll() {
      const got = responses.filter((r) => wanted.has(r.id));
      if (got.length >= wanted.size) {
        child.kill('SIGTERM');
        resolve(Object.fromEntries(got.map((r) => [r.id, r])));
        return;
      }
      if (Date.now() > deadline) { child.kill('SIGTERM'); reject(new Error('timeout MCP mémoire, réponses: ' + JSON.stringify(responses).slice(0, 600))); return; }
      setTimeout(poll, 100);
    })();
  });
}

test('MCP: tools/list expose vcw_memory_read / vcw_soul_read / vcw_memory_write(kind?)', async () => {
  const res = await mcpTools([]);
  const list = res[99].result.tools;
  const names = list.map((t) => t.name);
  for (const n of ['vcw_memory_read', 'vcw_soul_read', 'vcw_memory_write', 'vcw_memory_search', 'vcw_profile_memory', 'vcw_profiles_list']) {
    assert.ok(names.includes(n), `outil ${n} exposé`);
  }
  const wr = list.find((t) => t.name === 'vcw_memory_write');
  assert.ok(wr.inputSchema.properties.kind, 'vcw_memory_write a un param kind?');
  assert.deepEqual(wr.inputSchema.properties.kind.enum, ['memory', 'user', 'soul']);
  assert.ok(!wr.inputSchema.required.includes('kind'), 'kind reste optionnel (rétrocompatible)');
  const rd = list.find((t) => t.name === 'vcw_memory_read');
  assert.ok(rd.inputSchema.properties.kind && rd.inputSchema.properties.kind.enum.includes('soul'));
  assert.deepEqual(rd.inputSchema.required, [], 'profile facultatif (défaut : profil du run)');
});

test('MCP: vcw_memory_read / vcw_soul_read / vcw_memory_write sur chaque kind + validations', async () => {
  const home = path.join(base, 'home');
  const memFile = path.join(home, 'profiles', 'neo', 'memory', 'MEMORY.md');
  const userFile = path.join(home, 'profiles', 'neo', 'memory', 'USER.md');
  const soulFile = path.join(home, 'profiles', 'neo', 'SOUL.md');
  const before = {
    memory: fs.readFileSync(memFile, 'utf8'),
    user: fs.existsSync(userFile) ? fs.readFileSync(userFile, 'utf8') : '',
    soul: fs.readFileSync(soulFile, 'utf8'),
  };

  const res = await mcpTools([
    { id: 1, name: 'vcw_memory_read', arguments: { profile: 'neo' } }, // kind défaut = memory
    { id: 2, name: 'vcw_memory_read', arguments: { profile: 'neo', kind: 'user' } },
    { id: 3, name: 'vcw_memory_read', arguments: { profile: 'neo', kind: 'soul' } },
    { id: 4, name: 'vcw_soul_read', arguments: { profile: 'neo' } },
    { id: 5, name: 'vcw_memory_read', arguments: { profile: 'neo', kind: 'bogus' } },
    { id: 6, name: 'vcw_memory_read', arguments: { profile: 'inconnu' } },
    { id: 7, name: 'vcw_memory_write', arguments: { profile: 'neo', content: '- 2026-02-02 : info MCP append\n' } }, // rétrocompatible : MEMORY.md
    { id: 8, name: 'vcw_memory_write', arguments: { profile: 'neo', kind: 'user', content: '- pref: thème sombre\n' } },
    { id: 9, name: 'vcw_memory_write', arguments: { profile: 'neo', kind: 'soul', content: 'Tu es Neo, v3.' } },
    { id: 10, name: 'vcw_memory_write', arguments: { profile: 'neo', kind: 'bogus', content: 'x' } },
    { id: 11, name: 'vcw_memory_write', arguments: { profile: 'inconnu', content: 'x' } },
    { id: 12, name: 'vcw_memory_read', arguments: { profile: 'neo', kind: 'memory' } }, // relit après écriture
    { id: 13, name: 'vcw_soul_read', arguments: { profile: 'neo' } },
  ]);
  const text = (id) => res[id].result.content[0].text;
  const isErr = (id) => res[id].result.isError === true;

  // lectures : JSON { profile, kind, content }
  const r1 = JSON.parse(text(1));
  assert.equal(r1.profile, 'neo');
  assert.equal(r1.kind, 'memory');
  assert.equal(r1.content, before.memory);
  const r2 = JSON.parse(text(2));
  assert.equal(r2.kind, 'user');
  assert.equal(r2.content, before.user);
  const r3 = JSON.parse(text(3));
  assert.equal(r3.kind, 'soul');
  assert.equal(r3.content, before.soul);
  const r4 = JSON.parse(text(4));
  assert.deepEqual(Object.keys(r4).sort(), ['content', 'profile']);
  assert.equal(r4.content, before.soul);
  assert.ok(isErr(5), 'kind bogus → isError');
  assert.ok(isErr(6), 'profil inconnu → isError');

  // écritures
  assert.ok(!isErr(7) && !isErr(8) && !isErr(9), text(7) + text(8) + text(9));
  assert.ok(isErr(10), 'write kind bogus → isError');
  assert.ok(isErr(11), 'write profil inconnu → isError');

  // effet sur disque : append (rétrocompatible) pour memory, append pour user, remplacement pour soul
  const afterMem = fs.readFileSync(memFile, 'utf8');
  assert.ok(afterMem.startsWith(before.memory.replace(/\s*$/, '')), 'MEMORY.md : append (contenu conservé)');
  assert.match(afterMem, /info MCP append/);
  assert.equal(fs.statSync(memFile).mode & 0o777, 0o600, 'MEMORY.md toujours 0600 après écriture MCP');
  const afterUser = fs.readFileSync(userFile, 'utf8');
  assert.match(afterUser, /thème sombre/);
  assert.equal(afterUser.includes('info MCP append'), false, 'USER.md distinct de MEMORY.md');
  assert.equal(fs.statSync(soulFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(soulFile, 'utf8'), 'Tu es Neo, v3.\n', 'SOUL.md remplacé (kind=soul)');
  // prompt vibe resynchronisé (agent neo synchronisé par la création du profil)
  assert.equal(fs.readFileSync(path.join(vibeHomeDir, '.vibe', 'prompts', 'neo.md'), 'utf8'), 'Tu es Neo, v3.\n');
  // AGENTS.md régénéré après écriture par le pont MCP (vcw_memory_write) — F4 (verify-p4, vague 4e) :
  // aligné sur contextAgentsMd (P4.4, src/features/profiles.js) → pointeur SANS la mémoire (elle
  // reste dans MEMORY.md, injectée via le snapshot gelé au 1er run : plus de double injection)
  const agentsMdMcp = fs.readFileSync(path.join(home, 'profiles', 'neo', 'context', 'AGENTS.md'), 'utf8');
  assert.ok(!agentsMdMcp.includes('info MCP append'), 'F4 : AGENTS.md régénéré par le pont ne contient PLUS le contenu mémoire');
  assert.ok(!agentsMdMcp.includes('## Mémoire'), 'F4 : plus de section « ## Mémoire »');
  assert.ok(agentsMdMcp.includes('vcw_sessions_search'), 'pointeur présent');

  // relecture après écriture
  const r12 = JSON.parse(text(12));
  assert.match(r12.content, /info MCP append/);
  const r13 = JSON.parse(text(13));
  assert.equal(r13.content, 'Tu es Neo, v3.\n');
});
