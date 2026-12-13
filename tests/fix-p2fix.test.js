// tests/fix-p2fix.test.js — correctifs du relecteur verify-p2w34 (P2.2c) :
//   1. db.js migrate() : PRAGMA user_version RELU DANS la transaction BEGIN IMMEDIATE (pas
//      avant) + re-vérification « base du futur » dans la tx → deux connexions sur une base
//      v0/v1 : un seul applique, l'autre skippe sans erreur (spy sur prepare/exec + 2 connexions
//      séquentielles sur le même fichier).
//   2. mcp-tools-server.js doInitSessionsStore : fallback JSON UNIQUEMENT si state.db
//      N'EXISTE PAS (fs.existsSync) ; base existe mais openStateDb échoue (user_version futur)
//      → mode 'db-error' FAIL-CLOSED, lectures/écritures → isError avec le message d'erreur,
//      JAMAIS de lecture JSON ; réessai à chaque appel tant que mode !== 'db' et que le fichier
//      existe (pont booté avant la création de la base → appel suivant en mode db).
//   3. Saves meta-only au démarrage des runs (vibe-acp.js, vibe.js) + PATCH/titre/images
//      (server.js) + ghost runs : spy sur prepare → 0 DELETE FROM entries pendant un run
//      (faux binaire vibe-acp / vibe, jamais de vrai run) ; saveSession appelé SANS la clé
//      entries. Helper saveSessionMeta exporté par store.js et réutilisé par gateway.js.
//   4. Perfs lectures : store.countEntries (COUNT(*), modes db + JSON) utilisé par le /status
//      du gateway ; analytics (summary + sessions/:id) → getEntries AVEC limit 5000.
// Contrat §49.1 : un commit, tests verts, jamais de vrai run vibe (stubs uniquement), pas de
// données réelles, pas de boucle CPU, ports aléatoires 17000-17499 + retry si besoin.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p2fix.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { openStateDb, migrate, MIGRATIONS } from '../src/core/db.js';
import { createStore, saveSessionMeta } from '../src/core/store.js';
import { createAcpBridge } from '../src/core/vibe-acp.js';
import { createVibeBridge } from '../src/core/vibe.js';
import { register as registerAnalytics } from '../src/features/analytics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p2fix-'));
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}
const silentLogger = { info() {}, warn() {}, error() {}, audit() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// spy sur une DatabaseSync : enregistre begin/commit/rollback (exec) et les lectures de
// PRAGMA user_version (prepare) → prouve que la version est relue DANS la transaction
function spyDb(db) {
  const events = [];
  const origExec = db.exec.bind(db);
  const origPrepare = db.prepare.bind(db);
  db.exec = (sql) => {
    const s = String(sql).trim().toUpperCase();
    if (s.startsWith('BEGIN')) events.push('begin');
    else if (s === 'COMMIT') events.push('commit');
    else if (s === 'ROLLBACK') events.push('rollback');
    return origExec(sql);
  };
  db.prepare = (sql) => {
    if (String(sql).trim() === 'PRAGMA user_version') events.push('read-version');
    return origPrepare(sql);
  };
  return events;
}
// assert : chaque 'read-version' est strictement DANS une tx (après un begin, avant commit/rollback)
function assertReadsInTx(events) {
  assert.ok(events.length > 0, 'migrate a ouvert au moins une tx');
  assert.equal(events[0], 'begin', 'la 1re action de migrate() est BEGIN IMMEDIATE (aucune lecture de version avant)');
  let depth = 0;
  for (const e of events) {
    if (e === 'begin') depth++;
    else if (e === 'commit' || e === 'rollback') depth--;
    else if (e === 'read-version') assert.ok(depth >= 1, 'PRAGMA user_version relu DANS la transaction (depth=' + depth + ')');
  }
  assert.equal(depth, 0, 'toutes les tx sont fermées (commit/rollback)');
}

/* ==================== 1. migrate() in-tx ==================== */

test('P2.2c-1a — migrate() relit user_version DANS le BEGIN IMMEDIATE (spy prepare/exec), base v0 fraîche', () => {
  const dir = tmpDir();
  try {
    const db = new DatabaseSync(path.join(dir, 'a.db'));
    db.exec('PRAGMA journal_mode=WAL');
    const events = spyDb(db);
    const v = migrate(db);
    assert.equal(v, MIGRATIONS.length);
    assertReadsInTx(events);
    // une lecture de version par itération de migration + une dernière (rien à faire)
    assert.ok(events.filter((e) => e === 'read-version').length >= MIGRATIONS.length, 'user_version relu à chaque pas, dans la tx');
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), MIGRATIONS.length);
    db.close();
  } finally { cleanup(dir); }
});

test('P2.2c-1b — base « du futur » : le contrôle user_version > MIGRATIONS.length est fait DANS la tx (throw + ROLLBACK)', () => {
  const dir = tmpDir();
  try {
    const db = new DatabaseSync(path.join(dir, 'fut.db'));
    db.exec('PRAGMA journal_mode=WAL');
    db.prepare(`PRAGMA user_version = ${MIGRATIONS.length + 7}`).run(); // posé AVANT le spy
    const events = spyDb(db);
    assert.throws(() => migrate(db), /FUTURE|user_version/i);
    assertReadsInTx(events);
    assert.equal(events[events.length - 1], 'rollback', 'la tx de relecture est rollbackée après le throw');
    db.close();
  } finally { cleanup(dir); }
});

test('P2.2c-1c — deux connexions séquentielles sur base v0 : la 1re applique tout, la 2e skippe sans erreur (compteurs MIGRATIONS)', () => {
  const dir = tmpDir();
  try {
    const f = path.join(dir, 'multi.db');
    const orig = MIGRATIONS.slice();
    const counts = MIGRATIONS.map(() => 0);
    MIGRATIONS.forEach((_, i) => { MIGRATIONS[i] = (db) => { counts[i]++; return orig[i](db); }; });
    try {
      const a = new DatabaseSync(f);
      a.exec('PRAGMA journal_mode=WAL');
      a.exec('PRAGMA busy_timeout=5000');
      assert.equal(migrate(a), MIGRATIONS.length, 'connexion A migre v0 → v' + MIGRATIONS.length);
      assert.deepEqual(counts, MIGRATIONS.map(() => 1), 'A applique chaque migration UNE fois');
      const b = new DatabaseSync(f); // 2e connexion sur le MÊME fichier (WAL, busy_timeout)
      b.exec('PRAGMA journal_mode=WAL');
      b.exec('PRAGMA busy_timeout=5000');
      const before = counts.slice();
      assert.equal(migrate(b), MIGRATIONS.length, 'B ne throw PAS (skip sans erreur)');
      assert.deepEqual(counts, before, 'B ne rejoue AUCUNE migration : version relue dans sa propre tx BEGIN IMMEDIATE');
      b.close();
      a.close();
    } finally {
      MIGRATIONS.forEach((_, i) => { MIGRATIONS[i] = orig[i]; });
    }
  } finally { cleanup(dir); }
});

test('P2.2c-1d — base v1 (schéma v1 posé, user_version=1) : openStateDb applique v2+v3+v4+v5 (p4c : v3 = memory_pending, p4d : v4 = profile_stats, p5b : v5 = cron_executions), la 2e ouverture skippe', () => {
  const dir = tmpDir();
  try {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const f = path.join(dataDir, 'state.db');
    // base v1 « legacy » : schéma v1 + user_version=1
    const raw = new DatabaseSync(f);
    raw.exec('PRAGMA journal_mode=WAL');
    MIGRATIONS[0](raw);
    raw.prepare('PRAGMA user_version = 1').run();
    raw.close();
    const orig = MIGRATIONS.slice();
    const counts = MIGRATIONS.map(() => 0);
    MIGRATIONS.forEach((_, i) => { MIGRATIONS[i] = (db) => { counts[i]++; return orig[i](db); }; });
    try {
      const a = openStateDb(dataDir); // applique v2 + v3 + v4 + v5 (p4c/p4d/p5b)
      assert.equal(a.userVersion, MIGRATIONS.length);
      assert.deepEqual(counts, [0, 1, 1, 1, 1], 'v1 déjà en place (pas rejouée), v2, v3, v4 et v5 appliquées une fois');
      const b = openStateDb(dataDir); // 2e ouverture : rien à rejouer
      assert.equal(b.userVersion, MIGRATIONS.length);
      assert.deepEqual(counts, [0, 1, 1, 1, 1], '2e ouverture skippe sans erreur');
      a.close();
      b.close();
    } finally {
      MIGRATIONS.forEach((_, i) => { MIGRATIONS[i] = orig[i]; });
    }
  } finally { cleanup(dir); }
});

/* ==================== 2. pont MCP : fail-closed db-error + retry ==================== */

// Environnement de test pour le pont (comme fix-p2mcp) : dataDir + homeDir + home + vibeHome
function pontEnv(t, prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dataDir = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  const vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(vibeHome, { recursive: true });
  return { base, dataDir, homeDir, home: base, vibeHome };
}

// Pont MCP réel en process fils, session JSON-RPC stdio interactive (appels espacés dans le temps)
class PontProc {
  constructor(env) {
    this.child = spawn(process.execPath, [PONT], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: env.home,
        VIBE_HOME: env.vibeHome,
        VIBECODEWEB_DATA_DIR: env.dataDir,
        VIBECODEWEB_HOME_DIR: env.homeDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.buf = '';
    this.errBuf = '';
    this.pending = new Map();
    this.nextId = 1;
    this.child.stdout.on('data', (d) => {
      this.buf += d.toString('utf8');
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id != null && this.pending.has(m.id)) {
          this.pending.get(m.id)(m);
          this.pending.delete(m.id);
        }
      }
    });
    this.child.stderr.on('data', (d) => { this.errBuf += d.toString('utf8'); });
    this.child.on('error', () => {});
    this.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  }
  send(o) { try { this.child.stdin.write(JSON.stringify(o) + '\n'); } catch { /* mort */ } }
  call(name, args = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const killer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout appel pont ' + name)); }
      }, 20000);
      if (typeof killer.unref === 'function') killer.unref();
      this.pending.set(id, (m) => {
        clearTimeout(killer);
        const r = m.result || {};
        resolve({ isError: !!r.isError, text: (r.content && r.content[0] && r.content[0].text) || '' });
      });
      this.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    });
  }
  kill() { try { this.child.kill('SIGKILL'); } catch { /* ignore */ } }
}

test('P2.2c-2a — state.db EXISTE mais corrompue (user_version futur) → mode db-error FAIL-CLOSED : search/read/fork en isError, AUCUNE lecture du sessions.json', async (t) => {
  const env = pontEnv(t, 'skiron-p2fix-err-');
  // sessions.json « alléchant » (ne doit JAMAIS être lu tant que state.db existe)
  fs.writeFileSync(
    path.join(env.dataDir, 'sessions.json'),
    JSON.stringify([{ id: 's-json', title: 'TITRE_JSON_SECRET', entries: [{ text: 'contenu json secret' }] }]),
  );
  // state.db existe mais openStateDb va échouer : user_version futur
  const bad = new DatabaseSync(path.join(env.dataDir, 'state.db'));
  bad.prepare(`PRAGMA user_version = ${MIGRATIONS.length + 50}`).run();
  bad.close();

  const p = new PontProc(env);
  try {
    const r1 = await p.call('vcw_sessions_search', { q: 'secret' });
    assert.ok(r1.isError, 'search → isError en mode db-error');
    assert.match(r1.text, /state\.db/, 'le message nomme state.db');
    assert.ok(!r1.text.includes('TITRE_JSON_SECRET') && !r1.text.includes('contenu json secret'), 'AUCUN contenu du sessions.json (pas de fallback)');

    const r2 = await p.call('vcw_sessions_read', { sessionId: 's-json' });
    assert.ok(r2.isError, 'read → isError');
    assert.ok(!r2.text.includes('TITRE_JSON_SECRET'), 'pas de lecture JSON de secours');

    const r3 = await p.call('vcw_sessions_fork', { sessionId: 's-json' });
    assert.ok(r3.isError, 'fork (écriture) → isError aussi, fail-closed des deux côtés');

    // 2e appel : on RÉESSAIE d'ouvrir la base (fichier existe, mode !== 'db') → toujours db-error, toujours pas de JSON
    const r4 = await p.call('vcw_sessions_search', { q: 'secret' });
    assert.ok(r4.isError && !r4.text.includes('TITRE_JSON_SECRET'), 'le retry reste fail-closed (isError, jamais de JSON)');

    await sleep(150); // laisse le stderr se vider
    assert.match(p.errBuf, /db-error/i, 'stderr loggue le mode db-error');
    assert.match(p.errBuf, /FAIL-CLOSED|aucun fallback/i, 'stderr mentionne l’interdiction de fallback');
  } finally {
    p.kill();
  }
});

test('P2.2c-2b — state.db ABSENT au boot → fallback JSON lecture seule ; base créée ensuite → l’appel suivant passe en mode db (retry) et ne lit plus le JSON', async (t) => {
  const env = pontEnv(t, 'skiron-p2fix-fb-');
  fs.writeFileSync(
    path.join(env.dataDir, 'sessions.json'),
    JSON.stringify([{ id: 's-json', title: 'Session JSON legacy', entries: [{ text: 'bonjour le monde json' }] }]),
  );
  // PAS de state.db au boot du pont
  const p = new PontProc(env);
  try {
    const r1 = await p.call('vcw_sessions_read', { sessionId: 's-json' });
    assert.ok(!r1.isError, 'fallback JSON (fichier absent) : lecture seule OK');
    assert.ok(r1.text.includes('Session JSON legacy'));

    const r2 = await p.call('vcw_sessions_fork', { sessionId: 's-json' });
    assert.ok(r2.isError && /absent/i.test(r2.text), 'fork refusé en fallback (jamais d’écriture JSON)');

    const r3 = await p.call('vcw_sessions_search', { q: 'monde' });
    assert.ok(!r3.isError && /1 occurrence/.test(r3.text), 'search fonctionne sur le JSON en fallback');

    // la base apparaît entre-temps (démarrage du serveur) : sessions + entries en base
    const db = openStateDb(env.dataDir);
    const store = createStore(env.dataDir, { db });
    store.insertSession({ id: 's-db', title: 'Session DB', entries: [] });
    store.appendEntry('s-db', { id: 'e1', text: 'contenu base db secret' });
    db.close();

    // appel suivant : existsSync voit le fichier, mode !== 'db' → RÉOUVERTURE → mode db
    const r4 = await p.call('vcw_sessions_read', { sessionId: 's-db' });
    assert.ok(!r4.isError, 'passage en mode db après création de la base');
    assert.ok(r4.text.includes('Session DB') && r4.text.includes('contenu base db secret'), 'lecture depuis state.db');

    const r5 = await p.call('vcw_sessions_read', { sessionId: 's-json' });
    assert.ok(r5.isError && /introuvable/.test(r5.text), 'une fois la base là, AUCUNE lecture du sessions.json (mode db)');

    await sleep(150);
    assert.match(p.errBuf, /ABSENT/i, 'stderr : fallback initial (fichier absent)');
    assert.match(p.errBuf, /ouvert/i, 'stderr : réouverture de state.db après sa création');
  } finally {
    p.kill();
  }
});

/* ==================== 3. saves meta-only (0 resync d'entries au démarrage d'un run) ==================== */

// Faux binaire vibe-acp minimal : prompt → 1 chunk + end_turn (jamais de vrai run vibe)
function writeAcpStub(base) {
  const stub = path.join(base, 'fake-vibe-acp-min');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-stub 1.0\\n"); process.exit(0); }\n' +
      'if (process.argv[2] === "--help") { process.stdout.write("usage\\n"); process.exit(0); }\n' +
      'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("close", () => process.exit(0));\n' +
      'rl.on("line", (line) => {\n' +
      '  let msg; try { msg = JSON.parse(line); } catch { return; }\n' +
      '  if (msg.id === undefined) return;\n' +
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });\n' +
      '  switch (msg.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1 }); break;\n' +
      '    case "session/new": reply({ sessionId: "acp-min" }); break;\n' +
      '    case "session/prompt":\n' +
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-min", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "réponse min" } } } });\n' +
      '      reply({ stopReason: "end_turn" });\n' +
      '      break;\n' +
      '    default: reply({});\n' +
      '  }\n' +
      '});\n',
    { mode: 0o755 },
  );
  return stub;
}

// Faux binaire vibe headless : --version → OK, sinon 1 ligne NDJSON + exit 0
function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe-min');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage\\n"); process.exit(0); }\n' +
      'process.stdout.write(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: "ok headless" }] }) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 },
  );
  return stub;
}

// Store réel + spy : compte les DELETE FROM entries (via prepare du handle db) et mémorise
// les args de chaque saveSession. Le spy est posé APRÈS l'insert initial de la session.
function makeSpyStore(dataDir, db) {
  const real = createStore(dataDir, { db });
  const state = { deletes: 0, saves: [] };
  const origPrepare = db.prepare;
  db.prepare = function (sql) {
    if (/DELETE\s+FROM\s+entries/i.test(String(sql))) state.deletes++;
    return origPrepare.call(this, sql);
  };
  const store = {
    ...real,
    saveSession(s) { state.saves.push(s); return real.saveSession(s); },
  };
  return { store, real, state };
}

test('P2.2c-3a — run ACP (faux vibe-acp) : démarrage du run en meta-only → 0 DELETE FROM entries, saveSession sans clé entries, entrées persistées par upsertEntry', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p2fix-acp-')));
  t.after(() => { if (!process.env.VCW_KEEP_TMP) cleanup(base); });
  const dataDir = path.join(base, 'data');
  const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
  const db = openStateDb(dataDir);
  const { store, real, state } = makeSpyStore(dataDir, db);
  const sse = { broadcast() {} };
  const config = {
    acpBin: writeAcpStub(base),
    vibeBin: writeVibeStub(base),
    allowedDirs: [home],
    homeDir: home,
    dataDir,
    runsDir: path.join(dataDir, 'runs'),
    maxTurns: 5,
    runTimeoutSec: 30,
    defaultApproval: 'smart-approve',
    vibeMode: 'acp',
  };
  let resolveDone;
  const bridge = createAcpBridge({
    config, store, logger: silentLogger, sse, audit: null,
    emit: (s, st) => { if (resolveDone) resolveDone({ state: st }); },
  });
  assert.equal(await bridge.detect(), true, 'stub vibe-acp détecté');

  const sid = 'sess-p2fix-acp';
  // insert AVANT le spy (le resync d'insert sur entries:[] est volontairement hors périmètre)
  real.insertSession({ id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), title: 'p2fix', kind: 'vibe', workdir: home, entries: [] });
  state.deletes = 0;
  state.saves.length = 0;

  const session = real.getSession(sid); // objet canonique AVEC entries (le cas du rapport)
  assert.ok(Array.isArray(session.entries), 'objet canonique avec transcript en mémoire');
  const doneP = new Promise((r) => { resolveDone = r; });
  const runId = bridge.startRun(session, 'hello meta-only');
  assert.ok(runId);
  const { state: st } = await withTimeout(doneP, 30000, 'run ACP min');
  assert.equal(st, 'done');

  assert.equal(state.deletes, 0, '0 DELETE FROM entries pendant TOUT le run (démarrage inclus) — aucun resync complet');
  assert.ok(state.saves.length >= 1, 'au moins un saveSession (meta au démarrage/fin)');
  for (const s of state.saves) {
    assert.ok(!('entries' in s) || !Array.isArray(s.entries), 'saveSession meta-only (pas de clé entries tableau) : ' + JSON.stringify(Object.keys(s)));
  }
  // les entrées, elles, sont bien persistées (par upsertEntry, pas par resync)
  const entries = real.getEntries(sid);
  assert.ok(entries.some((e) => e && e.id === 'user-' + runId), 'entrée user persistée');
  assert.ok(entries.some((e) => e && typeof e.id === 'string' && e.id.startsWith('acp-msg-')), 'entrée assistant streamée persistée');
  // la meta du démarrage a bien été persistée (activeRunId remis à null en fin de run)
  const s2 = real.getSession(sid);
  assert.equal(s2.activeRunId, null);
  db.close();
});

test('P2.2c-3b — run headless (faux vibe) : démarrage du run en meta-only → 0 DELETE FROM entries', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p2fix-hl-')));
  t.after(() => { if (!process.env.VCW_KEEP_TMP) cleanup(base); });
  const dataDir = path.join(base, 'data');
  const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
  const db = openStateDb(dataDir);
  const { store, real, state } = makeSpyStore(dataDir, db);
  const sse = { broadcast() {} };
  const config = {
    acpBin: writeAcpStub(base),
    vibeBin: writeVibeStub(base),
    allowedDirs: [home],
    homeDir: home,
    dataDir,
    runsDir: path.join(dataDir, 'runs'),
    maxTurns: 5,
    runTimeoutSec: 30,
    defaultApproval: 'smart-approve',
    vibeMode: 'headless', // pont headless directement
  };
  let resolveDone;
  const bridge = createVibeBridge({
    config, store, logger: silentLogger, sse, audit: null,
  });
  bridge.onRunFinished((s, st) => { if (resolveDone) resolveDone({ state: st }); });

  const sid = 'sess-p2fix-hl';
  real.insertSession({ id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), title: 'p2fix hl', kind: 'vibe', workdir: home, entries: [] });
  state.deletes = 0;
  state.saves.length = 0;

  const session = real.getSession(sid);
  const doneP = new Promise((r) => { resolveDone = r; });
  const runId = await bridge.startRun(session, 'hello headless');
  assert.ok(runId);
  const { state: st } = await withTimeout(doneP, 30000, 'run headless min');
  assert.equal(st, 'done');

  assert.equal(state.deletes, 0, '0 DELETE FROM entries pendant le run headless (démarrage inclus)');
  for (const s of state.saves) {
    assert.ok(!('entries' in s) || !Array.isArray(s.entries), 'saveSession meta-only en headless aussi');
  }
  const entries = real.getEntries(sid);
  assert.ok(entries.some((e) => e && e.type === 'message'), 'la ligne NDJSON du stub est persistée (upsertEntry)');
  db.close();
});

test('P2.2c-3c — sources : tous les saves meta-only (vibe-acp/vibe.js startRun, server.js PATCH/titre/images/ghost, gateway helper partagé)', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const acp = read('src/core/vibe-acp.js');
  assert.ok(!/store\.saveSession\(session\)/.test(acp), 'vibe-acp.js : plus de saveSession(session) avec le transcript (resync O(n))');
  assert.ok(acp.includes('saveSessionMeta(store, session)'), 'vibe-acp.js : save meta-only au démarrage du run');
  const vb = read('src/core/vibe.js');
  assert.ok(!/store\.saveSession\(session\)/.test(vb), 'vibe.js : plus de saveSession(session) au démarrage du run');
  assert.ok(vb.includes('saveSessionMeta(store, session)'), 'vibe.js : save meta-only au démarrage du run');
  const srv = read('server.js');
  assert.ok(!/store\.saveSession\(/.test(srv), 'server.js : plus aucun saveSession direct (PATCH/titre/ghost → saveSessionMeta, images → upsertEntry)');
  assert.ok((srv.match(/saveSessionMeta\(store, s\)/g) || []).length >= 3, 'server.js : PATCH + titre auto + ghost runs en meta-only');
  assert.ok(srv.includes('store.upsertEntry(s.id, lastUser'), 'server.js images : annotation persistée par upsertEntry (update in place), pas par resync');
  const gw = read('src/features/gateway.js');
  assert.ok(gw.includes("import { saveSessionMeta } from '../core/store.js'"), 'gateway.js réutilise le helper saveSessionMeta exporté par store.js');
  assert.ok(!/function saveSessionMeta\(/.test(gw), 'gateway.js : plus de helper local dupliqué');
});

/* ==================== 4. perfs lectures : countEntries + analytics limit ==================== */

test('P2.2c-4a — store.countEntries (modes db + JSON) + saveSessionMeta ne touche pas aux entries (0 DELETE, meta persistée)', () => {
  const dir = tmpDir();
  try {
    // --- mode db ---
    const dataDir = path.join(dir, 'data');
    const db = openStateDb(dataDir);
    const store = createStore(dataDir, { db });
    store.insertSession({ id: 's1', title: 't', entries: [] });
    store.appendEntry('s1', { text: 'a' });
    store.appendEntry('s1', { text: 'b' });
    store.appendEntry('s1', { text: 'c' });
    assert.equal(store.countEntries('s1'), 3, 'COUNT(*) en base');
    assert.equal(store.countEntries('inconnu'), 0);

    // spy prepare : aucun DELETE FROM entries lors d'un save meta-only
    let deletes = 0;
    const origPrepare = db.prepare;
    db.prepare = function (sql) {
      if (/DELETE\s+FROM\s+entries/i.test(String(sql))) deletes++;
      return origPrepare.call(this, sql);
    };
    const s = store.getSession('s1'); // canonique, AVEC entries
    assert.equal(s.entries.length, 3);
    saveSessionMeta(store, { ...s, title: 'renommé' });
    assert.equal(deletes, 0, 'saveSessionMeta : 0 DELETE FROM entries (aucun resync)');
    assert.equal(store.countEntries('s1'), 3, 'entries intactes');
    assert.equal(store.getSession('s1').title, 'renommé', 'la meta est bien persistée');
    db.close();

    // --- mode JSON pur (createStore sans db) ---
    const dir2 = path.join(dir, 'json');
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, 'sessions.json'), JSON.stringify([{ id: 'sj', title: 'j', entries: [{ text: 'x' }, { text: 'y' }] }]));
    const js = createStore(dir2);
    assert.equal(js.countEntries('sj'), 2, 'countEntries en mode JSON');
    assert.equal(js.countEntries('nope'), 0);
    saveSessionMeta(js, { ...js.getSession('sj'), title: 'j2' });
    assert.equal(js.countEntries('sj'), 2, 'saveSessionMeta en mode JSON : entries conservées');
    assert.equal(js.getSession('sj').title, 'j2');
  } finally { cleanup(dir); }
});

test('P2.2c-4b — gateway /status : COUNT(*) via store.countEntries (source) ; analytics : getEntries AVEC limit 5000 sur les 2 routes', async (t) => {
  const dir = tmpDir();
  t.after(() => cleanup(dir));
  // --- source gateway : /status passe par countEntries ---
  const gw = fs.readFileSync(path.join(ROOT, 'src/features/gateway.js'), 'utf8');
  const iStatus = gw.indexOf("case '/status':");
  assert.ok(iStatus > -1);
  const statusBlock = gw.slice(iStatus, iStatus + 900);
  assert.ok(/countEntries\(session\.id\)/.test(statusBlock), 'gateway /status : store.countEntries(session.id) (COUNT(*)) en branche principale');
  const iCount = statusBlock.indexOf('? ctx.store.countEntries(session.id)');
  const iGet = statusBlock.indexOf('? ctx.store.getEntries(session.id).length');
  assert.ok(iCount > -1, 'branche principale = countEntries (COUNT(*) en base)');
  assert.ok(iGet === -1 || iCount < iGet, 'getEntries().length n’est plus qu’un repli (vieux store sans countEntries)');

  // --- routes analytics réelles (register avec app mock) : getEntries appelé AVEC { limit: 5000 } ---
  const dataDir = path.join(dir, 'data');
  const db = openStateDb(dataDir);
  const real = createStore(dataDir, { db });
  real.insertSession({ id: 's1', title: 't', createdAt: new Date().toISOString(), entries: [] });
  for (let i = 0; i < 10; i++) real.appendEntry('s1', { text: 'e' + i, usage: { input_tokens: 1, output_tokens: 1 } });
  const getEntriesCalls = [];
  const store = {
    ...real,
    getEntries(sid, opts) { getEntriesCalls.push({ sid, opts }); return real.getEntries(sid, opts); },
  };
  const handlers = {};
  const app = { get: (route, fn) => { handlers[route] = fn; } };
  registerAnalytics({ app, store, logger: silentLogger });
  const mkRes = () => {
    const r = { status: 0, body: null, writeHead(s) { r.status = s; }, end(b) { r.body = JSON.parse(b); } };
    return r;
  };
  const req = { headers: {}, params: {}, query: {}, body: {}, ip: '127.0.0.1' };

  const r1 = mkRes();
  await handlers['/api/analytics/summary']({ req, res: r1, params: {}, query: {}, body: {}, ip: '127.0.0.1' });
  assert.equal(r1.status, 200, 'summary 200');
  assert.ok(getEntriesCalls.length >= 1, 'summary a rechargé les entrées via getEntries');
  assert.ok(getEntriesCalls.every((c) => c.opts && c.opts.limit === 5000), 'summary : getEntries(id, { limit: 5000 }) — plafond de lecture');
  assert.ok(r1.body && r1.body.totals && r1.body.totals.sessions === 1);

  getEntriesCalls.length = 0;
  const r2 = mkRes();
  await handlers['/api/analytics/sessions/:id']({ req, res: r2, params: { id: 's1' }, query: {}, body: {}, ip: '127.0.0.1' });
  assert.equal(r2.status, 200, 'sessions/:id 200');
  assert.equal(r2.body.session.id, 's1');
  assert.ok(getEntriesCalls.length >= 1 && getEntriesCalls.every((c) => c.opts && c.opts.limit === 5000), 'sessions/:id : getEntries plafonné à 5000 aussi (pas le transcript complet)');

  // plafond effectif : 6 000 entrées → lecture bornée aux 5 000 dernières
  for (let i = 0; i < 6000; i++) real.appendEntry('s1', { text: 'grosse' + i });
  const capped = real.getEntries('s1', { limit: 5000 });
  assert.equal(capped.length, 5000, 'getEntries limit 5000 effectif sur grosse session');
  assert.equal(real.countEntries('s1'), 6010, 'countEntries compte TOUTES les entrées (COUNT(*), pas le plafond de lecture)');
  db.close();
});
