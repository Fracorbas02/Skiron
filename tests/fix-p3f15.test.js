// tests/fix-p3f15.test.js — phase 3, tâche F15 (bug B12) : vcw_delegate « utile ».
//
// F15/B12 :
//   (a) le sous-agent travaille dans le WORKDIR DU PARENT : VCW_RUN_WORKDIR est posé par
//       runContextEnv (src/core/vibe-acp.js, utilisé aussi par src/core/vibe.js au spawn) ;
//       le pont l'utilise comme cwd du sous-run (`--workdir <parent>`, lecture seule pour le
//       pont : les artefacts vont dans le tmp via --output-dir), ou `vibe --worktree` si le
//       workdir est un dépôt git ;
//   (b) extraction de la réponse via entryText (gère `text` ET `content`) ;
//   (c) exécution HORS de la file sérialisée du pont : un autre outil répond immédiatement
//       pendant une délégation ;
//   (d) délégation enregistrée comme SESSION ENFANT dans state.db (source « delegate »,
//       parentSessionId = VCW_RUN_SESSION) avec son transcript → visible dans l'UI.
//
// Méthode : tests unitaires de runContextEnv + pont MCP RÉEL (process fils, stdio) avec faux
// binaire vibe (émet `content` au lieu de `text`, lit un fichier du workdir parent, délai
// optionnel) — AUCUN vrai run vibe + intégration (vrai server.js en process fils, faux
// binaires vibe/vibe-acp qui dumpent leur env VCW_RUN_*). state.db ouverte via le vrai
// openStateDb. TMPDIR isolé par test (pas de collision de tmp vcw-delegate-* entre suites).
// Nouveau fichier de test : ports aléatoires 17000-17499 avec retry (contrat §49.1).
// Lancer : npm test (node --test tests/*.test.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runContextEnv } from '../src/core/vibe-acp.js';
import { openStateDb } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'F'.repeat(32);

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ================= partie 1 : unitaire — runContextEnv pose VCW_RUN_SESSION / VCW_RUN_WORKDIR ================= */

test('F15 (unit) — runContextEnv : VCW_RUN_SESSION + VCW_RUN_WORKDIR posés, valeurs invalides omises', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p3f15-unit-'));
  try {
    const config = { dataDir: path.join(base, 'data') };
    // session complète : profil + id + workdir absolu + source web
    assert.deepEqual(runContextEnv({ id: 's-1', profile: 'neo', workdir: '/abs/projet' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'web',
      VCW_RUN_SESSION: 's-1',
      VCW_RUN_WORKDIR: '/abs/projet',
    });
    // workdir relatif → omis ; id hors RE_ID → omis (rien ne fuite, pas de chemin relatif)
    assert.deepEqual(runContextEnv({ id: 'bad id!', workdir: 'relatif/ici' }, config), { VCW_RUN_SOURCE: 'web' });
    // caractères de contrôle retirés du workdir ; id valide retenu
    const env = runContextEnv({ id: 's-2', workdir: '/abs/ok\n' }, config);
    assert.equal(env.VCW_RUN_WORKDIR, '/abs/ok');
    assert.equal(env.VCW_RUN_SESSION, 's-2');
    assert.equal(env.VCW_RUN_SOURCE, 'web');
    // sans workdir → pas de VCW_RUN_WORKDIR (le pont retombe sur le tmp historique)
    assert.deepEqual(runContextEnv({ id: 's-3' }, config), { VCW_RUN_SOURCE: 'web', VCW_RUN_SESSION: 's-3' });
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* ================= partie 2 : pont MCP réel (stdio) + faux binaire vibe ================= */

// Faux binaire vibe headless pour vcw_delegate : émet UNE entrée assistant avec `content`
// (STRING, pas `text` — teste entryText) contenant les marqueurs de ce qu'il a vu :
// dir lu (--workdir ou cwd), présence de --worktree, contenu de fichier-parent.txt, etc.
// VIBECODEWEB_FAKE_DELAY_MS : délai avant émission (test de non-blocage, via setTimeout,
// jamais de boucle CPU).
function writeFakeDelegateVibe(file) {
  fs.writeFileSync(
    file,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const path = require("path");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-f15\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") { process.stdout.write("Usage: vibe [OPTIONS]\\n"); process.exit(0); }\n' +
      'const wi = args.indexOf("--workdir");\n' +
      'const hasWorktree = args.includes("--worktree");\n' +
      'const dir = wi >= 0 ? args[wi + 1] : process.cwd();\n' +
      'let file = "";\n' +
      'try { file = fs.readFileSync(path.join(dir, "fichier-parent.txt"), "utf8").trim(); } catch {}\n' +
      'const oi = args.indexOf("--output-dir");\n' +
      'const outDir = oi >= 0 ? args[oi + 1] : "";\n' +
      'const entry = {\n' +
      '  id: "e1", sessionId: "fs-child-1", turnId: "t1", type: "message", role: "assistant",\n' +
      '  content: "CONTENT-OK dir=" + dir + " cwd=" + process.cwd() + " worktree=" + (hasWorktree ? 1 : 0) +\n' +
      '    " workdirArg=" + (wi >= 0 ? args[wi + 1] : "none") + " outdirTmp=" + (/vcw-delegate-/.test(outDir) ? 1 : 0) +\n' +
      '    " file=" + file,\n' +
      '};\n' +
      'const d = Number(process.env.VIBECODEWEB_FAKE_DELAY_MS || "0");\n' +
      'setTimeout(() => { process.stdout.write(JSON.stringify(entry) + "\\n"); }, d > 0 ? d : 0);\n',
    { mode: 0o755 }
  );
}

// Environnement de test pour le pont : dataDir (state.db + session parente), homeDir, TMPDIR
// isolé (les tmp vcw-delegate-* de CE test ne polluent pas os.tmpdir() des autres suites),
// workdir parent « projet » avec un fichier marqueur.
function pontEnv(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p3f15-pont-'));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dataDir = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  const vibeHome = path.join(base, 'vibehome');
  const tmpDir = path.join(base, 'tmp');
  const workdir = path.join(base, 'projet');
  for (const d of [dataDir, homeDir, vibeHome, tmpDir, workdir]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(vibeHome, '.vibe', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(workdir, 'fichier-parent.txt'), 'MARQUEUR-FICHIER-PARENT-42\n', { mode: 0o600 });
  // state.db (vrai chemin) + session parente « s-parent » (source web)
  const db = openStateDb(dataDir);
  db.prepare(
    'INSERT INTO sessions (id, created_at, updated_at, title, kind, profile, gateway, source, cron_job_id, pinned, active_run_id, vibe_session_id, meta)' +
      ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run('s-parent', Date.now(), Date.now(), 'session parente f15', 'vibe', 'neo', null, 'web', null, 0, null, null, JSON.stringify({ workdir }));
  db.close();
  return { base, dataDir, homeDir, home: base, vibeHome, tmpDir, workdir };
}

// Session JSON-RPC stdio avec le VRAI pont MCP. Renvoie { responses, order, stderr } —
// order = ordre d'ARRIVÉE des réponses (teste le non-blocage de la file sérialisée).
function mcpSession(env, runEnv, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: env.home,
        VIBE_HOME: env.vibeHome,
        VIBECODEWEB_DATA_DIR: env.dataDir,
        VIBECODEWEB_HOME_DIR: env.homeDir,
        TMPDIR: env.tmpDir, // tmp vcw-delegate-* isolés pour ce test
        ...runEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let errBuf = '';
    const responses = [];
    const order = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const r = JSON.parse(line);
          responses.push(r);
          if (r.id !== undefined && r.id !== null && r.id !== 0) order.push(r.id);
        } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    for (const c of calls) send({ jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: c.name, arguments: c.arguments || {} } });
    const deadline = Date.now() + 30000;
    (function poll() {
      const got = responses.filter((r) => r.id >= 1 && r.id <= Math.max(...calls.map((c) => c.id))).length;
      if (got >= calls.length) {
        child.kill('SIGKILL');
        resolve({ responses, order, stderr: errBuf });
        return;
      }
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        reject(new Error('timeout MCP, réponses: ' + JSON.stringify(responses).slice(0, 800)));
        return;
      }
      setTimeout(poll, 50);
    })();
  });
}

const callR = (responses, i) => {
  const r = responses.find((x) => x.id === i);
  assert.ok(r && r.result, 'réponse pont id ' + i);
  return { isError: !!r.result.isError, text: r.result.content[0].text };
};

test('F15/B12(a+b+d) — delegate dans le workdir parent : réponse extraite de `content`, fichier du parent lu, session enfant dans state.db', async (t) => {
  const env = pontEnv(t);
  const fake = path.join(env.base, 'fake-vibe');
  writeFakeDelegateVibe(fake);
  const runEnv = {
    VCW_RUN_SOURCE: 'web',
    VCW_RUN_PROFILE: 'neo',
    VCW_RUN_SESSION: 's-parent',
    VCW_RUN_WORKDIR: env.workdir,
    VIBECODEWEB_VIBE_BIN: fake,
  };
  const { responses } = await mcpSession(env, runEnv, [
    { id: 1, name: 'vcw_delegate', arguments: { task: 'lis fichier-parent.txt et réponds' } },
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  // (b) le faux vibe émet `content` (pas `text`) → la réponse est quand même récupérée
  assert.match(r1.text, /CONTENT-OK/, 'réponse extraite via entryText (champ content, pas text)');
  // (a) le sous-run a lu un fichier DU WORKDIR PARENT (passé en --workdir)
  assert.match(r1.text, /MARQUEUR-FICHIER-PARENT-42/, 'le sous-agent lit un fichier du workdir parent');
  assert.match(r1.text, new RegExp('workdirArg=' + escapeRegExp(env.workdir)), '--workdir <workdir parent> passé au spawn');
  assert.match(r1.text, /worktree=0/, 'workdir non git → pas de --worktree');
  assert.match(r1.text, /outdirTmp=1/, 'les artefacts du sous-run vont dans le tmp (--output-dir), jamais dans le parent');
  // (d) la réponse nomme la session enfant créée
  const m = r1.text.match(/session enfant « delegate » : ([A-Za-z0-9_-]{1,64})/);
  assert.ok(m, 'la réponse de la délégation nomme la session enfant : ' + r1.text.slice(0, 300));
  const childId = m[1];
  // (d) la session enfant est bien dans state.db : source delegate, parentSessionId, vibeSessionId, transcript
  const db = openStateDb(env.dataDir);
  const row = db.prepare('SELECT id, title, source, profile, vibe_session_id, active_run_id, meta FROM sessions WHERE id = ?').get(childId);
  assert.ok(row, 'session enfant enregistrée dans state.db');
  assert.equal(row.source, 'delegate');
  assert.equal(row.profile, 'neo');
  assert.equal(JSON.parse(row.meta).parentSessionId, 's-parent', 'parentSessionId = VCW_RUN_SESSION');
  assert.equal(JSON.parse(row.meta).delegate.workdir, env.workdir);
  assert.equal(row.vibe_session_id, 'fs-child-1', 'vibeSessionId du sous-run retenu');
  assert.equal(row.active_run_id, null, 'délégation terminée → plus de run actif');
  const n = db.prepare('SELECT COUNT(*) AS c FROM entries WHERE session_id = ?').get(childId).c;
  assert.ok(n >= 1, 'le transcript du sous-run est dans entries (visible dans l’UI)');
  const first = db.prepare('SELECT role, text FROM entries WHERE session_id = ? ORDER BY seq LIMIT 1').get(childId);
  assert.equal(first.role, 'assistant');
  assert.match(first.text, /CONTENT-OK/);
  db.close();
  // visible via l’outil réel (source web = accès complet)
  const again = await mcpSession(env, { VCW_RUN_SOURCE: 'web', VCW_RUN_PROFILE: 'neo' }, [
    { id: 1, name: 'vcw_sessions_read', arguments: { sessionId: childId } },
  ]);
  const rr = callR(again.responses, 1);
  assert.equal(rr.isError, false, rr.text);
  assert.match(rr.text, /CONTENT-OK/, 'vcw_sessions_read relit le transcript de la session enfant');
  // le tmp de la délégation (TMPDIR isolé de ce test) est nettoyé
  assert.equal(fs.readdirSync(env.tmpDir).filter((d) => d.startsWith('vcw-delegate-')).length, 0, 'tmp vcw-delegate-* nettoyé');
});

test('F15/B12(c) — exécution HORS de la file sérialisée : un autre outil répond pendant une délégation lente', async (t) => {
  const env = pontEnv(t);
  const fake = path.join(env.base, 'fake-vibe-slow');
  writeFakeDelegateVibe(fake); // VIBECODEWEB_FAKE_DELAY_MS lu par le faux binaire
  const runEnv = {
    VCW_RUN_SOURCE: 'web',
    VCW_RUN_SESSION: 's-parent',
    VCW_RUN_WORKDIR: env.workdir,
    VIBECODEWEB_VIBE_BIN: fake,
    VIBECODEWEB_FAKE_DELAY_MS: '2500', // délégation lente (2,5 s)
  };
  const t0 = Date.now();
  const { responses, order } = await mcpSession(env, runEnv, [
    { id: 1, name: 'vcw_delegate', arguments: { task: 'tâche lente de 2,5 s' } }, // id 1 envoyé EN PREMIER
    { id: 2, name: 'vcw_sessions_read', arguments: { sessionId: 's-parent' } },  // id 2 : outil rapide
  ]);
  const r1 = callR(responses, 1);
  const r2 = callR(responses, 2);
  assert.equal(r1.isError, false, r1.text);
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, /session parente f15/);
  // la réponse de l'autre outil (id 2) est ARRIVÉE AVANT celle de la délégation (id 1) :
  // avec l'ancienne file sérialisée, id 2 aurait attendu la fin des 2,5 s de id 1
  assert.deepEqual([...order].sort((a, b) => a - b), [1, 2]);
  assert.ok(order.indexOf(2) < order.indexOf(1), `ordre d’arrivée ${JSON.stringify(order)} : l’autre outil répond pendant la délégation (hors file sérialisée)`);
  assert.ok(Date.now() - t0 >= 2400, 'la délégation a bien duré ~2,5 s (le test a attendu le sous-run)');
});

test('F15/B12(a) — workdir parent DÉPÔT GIT → `vibe --worktree` (pas de --workdir), cwd = workdir parent', async (t) => {
  const env = pontEnv(t);
  fs.mkdirSync(path.join(env.workdir, '.git')); // dépôt git factice (le pont teste l'existence de .git)
  const fake = path.join(env.base, 'fake-vibe-git');
  writeFakeDelegateVibe(fake);
  const { responses } = await mcpSession(env, {
    VCW_RUN_SOURCE: 'web',
    VCW_RUN_SESSION: 's-parent',
    VCW_RUN_WORKDIR: env.workdir,
    VIBECODEWEB_VIBE_BIN: fake,
  }, [
    { id: 1, name: 'vcw_delegate', arguments: { task: 'tâche sur le dépôt' } },
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /worktree=1/, 'dépôt git → flag --worktree passé à vibe');
  assert.match(r1.text, /workdirArg=none/, 'pas de --workdir quand --worktree est utilisé');
  assert.match(r1.text, new RegExp('cwd=' + escapeRegExp(env.workdir)), 'spawn en cwd = workdir parent (vibe y détecte le dépôt)');
  assert.match(r1.text, /MARQUEUR-FICHIER-PARENT-42/, 'le sous-run lit toujours le fichier du parent (cwd)');
  assert.match(r1.text, /outdirTmp=1/);
});

test('F15/B12 — hors contexte de run (standalone) : repli historique sur le workdir tmp vcw-delegate-*', async (t) => {
  const env = pontEnv(t);
  const fake = path.join(env.base, 'fake-vibe-legacy');
  writeFakeDelegateVibe(fake);
  const { responses } = await mcpSession(env, { VIBECODEWEB_VIBE_BIN: fake }, [
    { id: 1, name: 'vcw_delegate', arguments: { task: 'legacy' } },
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /workdirArg=.*vcw-delegate-/, 'sans VCW_RUN_WORKDIR → --workdir = tmp vcw-delegate-* (comportement historique)');
  assert.match(r1.text, /worktree=0/);
  // session enfant quand même enregistrée (state.db présent) mais SANS parentSessionId
  const m = r1.text.match(/session enfant « delegate » : ([A-Za-z0-9_-]{1,64})/);
  assert.ok(m, 'session enfant nommée dans la réponse');
  const db = openStateDb(env.dataDir);
  const row = db.prepare('SELECT source, meta FROM sessions WHERE id = ?').get(m[1]);
  assert.equal(row.source, 'delegate');
  assert.equal(JSON.parse(row.meta).parentSessionId, null, 'pas de VCW_RUN_SESSION → parentSessionId null');
  db.close();
  // tmp nettoyé
  assert.equal(fs.readdirSync(env.tmpDir).filter((d) => d.startsWith('vcw-delegate-')).length, 0);
});

/* ================= partie 3 : intégration — VCW_RUN_SESSION / VCW_RUN_WORKDIR posés au spawn par vibe.js / vibe-acp.js ================= */

let e2eBase, e2eVibeHome, e2eHomeDir, e2eDataDir, stubLog, acpStubLog, serverLogFile, server;
let PORT, BASE;

function e2eServerEnv(extra) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: e2eBase,
    VIBE_HOME: e2eVibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: e2eDataDir,
    VIBECODEWEB_HOME_DIR: e2eHomeDir,
    VIBECODEWEB_ALLOWED_DIRS: e2eBase,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_STUB_LOG: stubLog,
    VIBECODEWEB_ACP_STUB_LOG: acpStubLog,
    ...extra,
  };
}

async function e2eApi(method, p, body) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

// boot du serveur avec retry sur port aléatoire 17000-17499 (contrat §49.1)
async function bootServerRetry(extraEnv) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    PORT = 17000 + Math.floor(Math.random() * 500);
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: e2eServerEnv(extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(serverLogFile);
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      const deadline = Date.now() + 8000;
      let ok = false;
      while (Date.now() < deadline && !ok) {
        try {
          const h = await fetch(`${BASE}/api/health`);
          if (h.ok) {
            const m = await fetch(`${BASE}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            if (m.status === 200) ok = true;
          }
        } catch { /* pas prêt */ }
        if (!ok) await new Promise((r) => setTimeout(r, 150));
      }
      if (ok) return;
      lastErr = new Error(`port ${PORT} non utilisable`);
    } catch (e) {
      lastErr = e;
    }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
}

// faux binaire vibe headless : dump { args, env VCW_RUN_* } + 1 entry assistant, exit 0
function writeHeadlessStub(file) {
  fs.writeFileSync(
    file,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-f15\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") { process.stdout.write("Usage: vibe [OPTIONS]\\n  -p, --prompt <PROMPT>\\n  --enabled-tools <G>\\n"); process.exit(0); }\n' +
      'try {\n' +
      '  fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify({ args, env: {\n' +
      '    VCW_RUN_PROFILE: process.env.VCW_RUN_PROFILE, VCW_RUN_SOURCE: process.env.VCW_RUN_SOURCE, VCW_RUN_CHAT: process.env.VCW_RUN_CHAT,\n' +
      '    VCW_RUN_SESSION: process.env.VCW_RUN_SESSION, VCW_RUN_WORKDIR: process.env.VCW_RUN_WORKDIR } }) + "\\n");\n' +
      '} catch {}\n' +
      'const i = args.indexOf("-p");\n' +
      'const p = i >= 0 ? String(args[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-f15", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
}

// faux binaire vibe-acp : dump l'env VCW_RUN_* + protocole ACP minimal
function writeAcpStub(file) {
  fs.writeFileSync(
    file,
    '#!/usr/bin/node\n' +
      'const fs = require("fs"); const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp stub 1.0\\n"); process.exit(0); }\n' +
      'try { fs.appendFileSync(process.env.VIBECODEWEB_ACP_STUB_LOG, JSON.stringify({\n' +
      '  VCW_RUN_PROFILE: process.env.VCW_RUN_PROFILE, VCW_RUN_SOURCE: process.env.VCW_RUN_SOURCE, VCW_RUN_CHAT: process.env.VCW_RUN_CHAT,\n' +
      '  VCW_RUN_SESSION: process.env.VCW_RUN_SESSION, VCW_RUN_WORKDIR: process.env.VCW_RUN_WORKDIR }) + "\\n"); } catch {}\n' +
      'let buf = "";\n' +
      'process.stdin.on("data", (d) => {\n' +
      '  buf += d.toString("utf8");\n' +
      '  let i;\n' +
      '  while ((i = buf.indexOf("\\n")) >= 0) {\n' +
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1);\n' +
      '    if (!line.trim()) continue;\n' +
      '    let m; try { m = JSON.parse(line); } catch { continue; }\n' +
      '    if (m.id === undefined || m.id === null) continue;\n' +
      '    let result = {};\n' +
      '    if (m.method === "initialize") result = { protocolVersion: 1, capabilities: {}, serverInfo: { name: "stub", version: "1" } };\n' +
      '    else if (m.method === "session/new") result = { sessionId: "acp-f15-1" };\n' +
      '    else if (m.method === "session/prompt") result = { stopReason: "end_turn" };\n' +
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");\n' +
      '  }\n' +
      '});\n' +
      'process.stdin.on("end", () => process.exit(0));\n',
    { mode: 0o755 }
  );
}

function setupE2e(t) {
  e2eBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p3f15-e2e-'));
  e2eVibeHome = path.join(e2eBase, 'vibehome');
  fs.mkdirSync(e2eVibeHome, { recursive: true });
  fs.mkdirSync(path.join(e2eBase, 'home'), { recursive: true });
  e2eHomeDir = fs.realpathSync(path.join(e2eBase, 'home'));
  e2eDataDir = path.join(e2eBase, 'data');
  fs.mkdirSync(e2eDataDir, { recursive: true });
  stubLog = path.join(e2eBase, 'stub-spawns.log');
  acpStubLog = path.join(e2eBase, 'acp-stub-env.log');
  serverLogFile = path.join(e2eBase, 'server.log');
  t.after(() => {
    try { server.kill('SIGTERM'); } catch { /* ignore */ }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(e2eBase, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', e2eBase);
    }
  });
}

async function waitRunDone(sessionId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await e2eApi('GET', `/api/sessions/${sessionId}`);
    if (r.status === 200 && r.json.session.activeRunId === null) return r.json.session;
    await new Promise((res) => setTimeout(res, 120));
  }
  throw new Error(`run de ${sessionId} non terminé à temps`);
}

const stubEnvs = () => (fs.existsSync(stubLog) ? fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const acpEnvs = () => (fs.existsSync(acpStubLog) ? fs.readFileSync(acpStubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('F15 — intégration headless (vibe.js) : VCW_RUN_SESSION + VCW_RUN_WORKDIR posés au spawn de vibe', async (t) => {
  setupE2e(t);
  const stub = path.join(e2eBase, 'fake-vibe');
  writeHeadlessStub(stub);
  await bootServerRetry({ VIBECODEWEB_VIBE_BIN: stub, VIBECODEWEB_VIBE_ACP_BIN: '/bin/false', VIBECODEWEB_VIBE_MODE: 'headless' });

  // session avec workdir explicite (vrai chemin POST /api/sessions)
  const projDir = path.join(e2eBase, 'projet-f15');
  fs.mkdirSync(projDir, { recursive: true });
  const created = await e2eApi('POST', '/api/sessions', { workdir: projDir, title: 'f15 headless' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  const send = await e2eApi('POST', `/api/sessions/${sid}/messages`, { text: 'f15 marqueur headless' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sid);

  const hits = stubEnvs().filter((e) => {
    const i = e.args.indexOf('-p');
    return i >= 0 && String(e.args[i + 1]).includes('f15 marqueur headless');
  });
  assert.ok(hits.length > 0, 'aucun spawn stub avec le -p marqué');
  const env = hits[hits.length - 1].env;
  assert.equal(env.VCW_RUN_SOURCE, 'web');
  assert.equal(env.VCW_RUN_SESSION, sid, 'VCW_RUN_SESSION = id de la session du run (posée par vibe.js via runContextEnv)');
  assert.equal(env.VCW_RUN_WORKDIR, fs.realpathSync(projDir), 'VCW_RUN_WORKDIR = workdir de la session (realpath)');
  // le spawn headless garde son --workdir habituel
  const w = hits[hits.length - 1].args.indexOf('--workdir');
  assert.ok(w >= 0 && hits[hits.length - 1].args[w + 1] === fs.realpathSync(projDir));
});

test('F15 — intégration ACP (vibe-acp.js) : VCW_RUN_SESSION + VCW_RUN_WORKDIR posés au spawn de vibe-acp', async (t) => {
  setupE2e(t);
  const stub = path.join(e2eBase, 'fake-vibe');
  const acpStub = path.join(e2eBase, 'fake-vibe-acp');
  writeHeadlessStub(stub);
  writeAcpStub(acpStub);
  await bootServerRetry({ VIBECODEWEB_VIBE_BIN: stub, VIBECODEWEB_VIBE_ACP_BIN: acpStub, VIBECODEWEB_VIBE_MODE: 'acp' });

  const projDir = path.join(e2eBase, 'projet-f15-acp');
  fs.mkdirSync(projDir, { recursive: true });
  const created = await e2eApi('POST', '/api/sessions', { workdir: projDir, title: 'f15 acp' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  const send = await e2eApi('POST', `/api/sessions/${sid}/messages`, { text: 'f15 marqueur acp' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sid);

  const envs = acpEnvs();
  assert.ok(envs.length > 0, 'le stub vibe-acp a dumpé son env');
  const env = envs[envs.length - 1];
  assert.equal(env.VCW_RUN_SOURCE, 'web');
  assert.equal(env.VCW_RUN_SESSION, sid, 'VCW_RUN_SESSION posée au spawn ACP');
  assert.equal(env.VCW_RUN_WORKDIR, fs.realpathSync(projDir), 'VCW_RUN_WORKDIR posée au spawn ACP (cwd du process = workdir)');
});
