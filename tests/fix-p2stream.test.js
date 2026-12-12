// tests/fix-p2stream.test.js — P2.6 : streaming ACP sans réécriture complète du transcript.
//
// - Pont ACP réel (createAcpBridge, src/core/vibe-acp.js) + vrai store adossé à un vrai
//   state.db (openStateDb/createStore, src/core/db.js/store.js) + faux binaire vibe-acp
//   (stub JSON-RPC stdio) : aucun vrai run vibe.
// - Perf : 5 000 chunks streamés → au plus ~10 écritures en base par seconde de streaming
//   (spy sur store.upsertEntry/appendEntry/saveSession, fenêtre glissante de 1 s), aucun
//   saveSession par chunk, aucune écriture de fichier JSON (sessions.json jamais créé),
//   broadcast SSE immédiat à chaque chunk, flush périodique (≥ 2 flushs avant la fin) +
//   flush final garanti dans finish() (texte cumulé complet en base).
// - kill -9 : vrai serveur booté en process fils, run ACP qui streame sans jamais finir,
//   SIGKILL au milieu → à la réouverture PRAGMA integrity_check = ok, au plus ~1 s de
//   texte perdu, aucune écriture de sessions.json.
// - F10 (B7) : 2 runs sans messageId → 2 entrées distinctes (« acp-msg-<runId>-msg »).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openStateDb } from '../src/core/db.js';
import { createStore } from '../src/core/store.js';
import { createAcpBridge } from '../src/core/vibe-acp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RUN_ENV = { PATH: '/usr/bin:/bin' }; // env d'exécution des tests (contrat §49.1)

/* ---------- faux binaire vibe-acp : scénarios de streaming ----------
 * --version → OK. Sinon boucle JSON-RPC stdio. Le scénario est lu dans le texte du
 * prompt (« scenario:<nom> ») :
 *  - perf5000 : 5 000 agent_message_chunk (messageId 'm1', 20 car. chacun) émis en
 *    ~2,5 s (20 chunks / 10 ms) + un thought tous les 500 chunks, puis stopReason end_turn ;
 *  - nomsgid  : 2 agent_message_chunk SANS messageId, puis end_turn ;
 *  - forever  : un chunk (messageId 'm1', 100 car.) toutes les 50 ms, JAMAIS de réponse
 *    au prompt (run tué par kill -9) ; chaque chunk émis est loggué (compteur cumulé). */
function writeStreamStub(base, logFile) {
  const stub = path.join(base, 'fake-vibe-acp-stream');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-stream-stub 1.0\\n"); process.exit(0); }\n' +
      'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };\n' +
      'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("close", () => process.exit(0)); // stdin fermé (serveur tué) → on meurt\n' +
      'const SESS = "acp-sess-stream";\n' +
      'const chunk = (text, withId) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "agent_message_chunk", ...(withId ? { messageId: "m1" } : {}), content: { type: "text", text } } } });\n' +
      'const thought = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } } });\n' +
      'rl.on("line", (line) => {\n' +
      '  let msg; try { msg = JSON.parse(line); } catch { return; }\n' +
      '  if (msg.id === undefined) return; // notification entrante : ignorée\n' +
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });\n' +
      '  switch (msg.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1 }); break;\n' +
      '    case "session/new": reply({ sessionId: SESS }); break;\n' +
      '    case "session/load": case "session/resume": case "session/close": reply({}); break;\n' +
      '    case "session/set_mode": case "session/set_config_option": reply({}); break;\n' +
      '    case "session/prompt": {\n' +
      '      const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";\n' +
      '      const m = /scenario:([a-z0-9-]+)/.exec(text);\n' +
      '      const sc = m ? m[1] : "default";\n' +
      '      if (sc === "perf5000") {\n' +
      '        let n = 0; const TOTAL = 5000; const C = "x".repeat(20);\n' +
      '        const iv = setInterval(() => {\n' +
      '          for (let k = 0; k < 20 && n < TOTAL; k++, n++) {\n' +
      '            chunk(C, true);\n' +
      '            if ((n + 1) % 500 === 0) thought("t".repeat(10));\n' +
      '          }\n' +
      '          if (n >= TOTAL) { clearInterval(iv); log({ sent: TOTAL }); reply({ stopReason: "end_turn" }); }\n' +
      '        }, 10);\n' +
      '      } else if (sc === "nomsgid") {\n' +
      '        chunk("z".repeat(20), false); chunk("z".repeat(20), false);\n' +
      '        log({ sent: 2 }); reply({ stopReason: "end_turn" });\n' +
      '      } else if (sc === "forever") {\n' +
      '        let n = 0;\n' +
      '        setInterval(() => { n++; chunk("y".repeat(100), true); log({ sent: n }); }, 50);\n' +
      '        // jamais de réponse au prompt : le run ne finit que si on tue le serveur\n' +
      '      } else {\n' +
      '        reply({ stopReason: "end_turn" });\n' +
      '      }\n' +
      '      break;\n' +
      '    }\n' +
      '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });\n' +
      '  }\n' +
      '});\n',
    { mode: 0o755 }
  );
  return stub;
}

// Faux binaire vibe (getVersion du pont headless)
function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

const silentLogger = { info() {}, warn() {}, error() {} };

// Store réel (state.db) + spy : chaque appel d'écriture (upsertEntry/appendEntry/saveSession)
// est enregistré avec son timestamp → mesure des écritures par seconde (fenêtre 1 s).
function makeSpyStore(dataDir, db) {
  const real = createStore(dataDir, { db });
  const writes = []; // { t, op }
  const rec = (op) => writes.push({ t: Date.now(), op });
  const store = {
    ...real,
    insertSession(s) { rec('insertSession'); return real.insertSession(s); },
    saveSession(s) { rec('saveSession'); return real.saveSession(s); },
    upsertEntry(sid, e, o) { rec('upsertEntry'); return real.upsertEntry(sid, e, o); },
    appendEntry(sid, e, o) { rec('appendEntry'); return real.appendEntry(sid, e, o); },
  };
  return { store, writes, real };
}

// nombre max d'écritures dans n'importe quelle fenêtre glissante de `winMs`
function maxWritesPerWindow(writes, winMs = 1000) {
  const ts = writes.map((w) => w.t).sort((a, b) => a - b);
  let max = 0;
  let j = 0;
  for (let i = 0; i < ts.length; i++) {
    while (j < i && ts[i] - ts[j] >= winMs) j++;
    if (i - j + 1 > max) max = i - j + 1;
  }
  return max;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref(); // ne maintient pas le process ouvert
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/* ==================== Partie 1 (en process) : perf + F10 ==================== */

test('P2.6 perf — 5 000 chunks ACP : ≤ ~10 écritures/s, pas de saveSession par chunk, pas de JSON, SSE immédiat, flush final complet', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p2stream-')));
  try {
    const dataDir = path.join(base, 'data');
    const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
    const stubLog = path.join(base, 'stub.log');
    const stub = writeStreamStub(base, stubLog);
    fs.writeFileSync(stubLog, '');
    const db = openStateDb(dataDir);
    const { store, writes, real } = makeSpyStore(dataDir, db);
    const events = [];
    const sse = { broadcast(sid, ev) { events.push({ t: Date.now(), ev }); } };
    const config = {
      acpBin: stub,
      vibeBin: writeVibeStub(base),
      allowedDirs: [home],
      homeDir: home,
      dataDir,
      runsDir: path.join(dataDir, 'runs'),
      maxTurns: 5,
      runTimeoutSec: 60,
      defaultApproval: 'smart-approve',
      vibeMode: 'acp',
    };
    let resolveDone;
    const bridge = createAcpBridge({
      config, store, logger: silentLogger, sse, audit: null,
      emit: (s, state) => { if (resolveDone) resolveDone({ state }); },
    });
    assert.equal(await bridge.detect(), true, 'stub vibe-acp détecté');

    const sid = 'sess-p2stream';
    const session = {
      id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      title: 'p2stream', kind: 'vibe', workdir: home, entries: [],
    };
    real.insertSession(session);

    const doneP = new Promise((r) => { resolveDone = r; });
    const runId = bridge.startRun(session, 'scenario:perf5000 hello p2.6');
    assert.ok(runId, 'runId retourné');
    const { state } = await withTimeout(doneP, 60000, 'run perf5000');
    assert.equal(state, 'done', 'run terminé proprement (stopReason end_turn)');

    // 1. SSE immédiat : une entrée broadcastée par chunk (5 000 chunks message + 10 thoughts + l'entry user)
    const entryEvents = events.filter((e) => e.ev === 'entry').length;
    assert.equal(entryEvents, 5011, 'broadcast SSE « entry » à chaque chunk (streaming non différé)');

    // 2. perf écriture : au plus ~10 écritures en base par seconde de streaming (spy)
    const maxPerSec = maxWritesPerWindow(writes, 1000);
    assert.ok(maxPerSec <= 10, `au plus ~10 écritures/s (mesuré: ${maxPerSec}/s max, ${writes.length} écritures au total pour 5 001 entrées)`);
    // 3. aucun saveSession par chunk (l'ancien code faisait 5 001 resyncs complets)
    const nSave = writes.filter((w) => w.op === 'saveSession').length;
    assert.ok(nSave <= 8, `saveSession debouncé (${nSave} appels pour 5 000 chunks, resync complet impossible)`);
    const nUpsert = writes.filter((w) => w.op === 'upsertEntry').length;
    assert.ok(nUpsert >= 2 && nUpsert <= 20, `entrées écrites par upsertEntry au flush (${nUpsert} upserts : flush périodique + flush final)`);
    // 4. flush périodique AVANT la fin (pas seulement le flush final de finish)
    const finishT = events.length ? Math.max(...events.map((e) => e.t)) : Date.now();
    const upsertsBeforeFinish = writes.filter((w) => w.op === 'upsertEntry' && w.t < finishT - 50).length;
    assert.ok(upsertsBeforeFinish >= 1, 'au moins un flush périodique (timer 1 s) avant la fin du run');

    // 5. aucune écriture de fichier JSON : sessions.json n'existe jamais (state.db = source unique)
    assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'aucun sessions.json créé/écrit pendant le streaming');

    // 6. flush final garanti : texte CUMULÉ complet en base après finish()
    const entries = real.getEntries(sid);
    const msg = entries.find((e) => e && e.id === 'acp-msg-' + runId + '-m1');
    assert.ok(msg, 'entrée message persistée (id préfixé par le runId, F10)');
    assert.equal(msg.text.length, 5000 * 20, 'texte cumulé complet des 5 000 chunks en base (flush final)');
    const reasoning = entries.find((e) => e && e.id === 'acp-reasoning-' + runId);
    assert.ok(reasoning && reasoning.reasoning.length === 10 * 10, 'entrée reasoning cumulée (10 thoughts × 10 car.)');
    const user = entries.find((e) => e && e.id === 'user-' + runId);
    assert.ok(user && user.text === 'scenario:perf5000 hello p2.6', 'entrée user persistée');
    // run_id tagué en base
    const row = db.prepare('SELECT run_id FROM entries WHERE session_id = ? AND entry_id = ?').get(sid, 'acp-msg-' + runId + '-m1');
    assert.equal(row && row.run_id, runId, 'run_id renseigné sur l\'entrée en base');

    db.close();
  } finally {
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
    else console.log('TMP conservé:', base);
  }
});

test('P2.6 F10 (B7) — 2 runs sans messageId → 2 entrées « acp-msg-<runId>-msg » distinctes (pas d\'écrasement)', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p2stream-b7-')));
  try {
    const dataDir = path.join(base, 'data');
    const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
    const stubLog = path.join(base, 'stub.log');
    const stub = writeStreamStub(base, stubLog);
    fs.writeFileSync(stubLog, '');
    const db = openStateDb(dataDir);
    const { store, real } = makeSpyStore(dataDir, db);
    const sse = { broadcast() {} };
    const config = {
      acpBin: stub, vibeBin: writeVibeStub(base), allowedDirs: [home], homeDir: home,
      dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 60,
      defaultApproval: 'smart-approve', vibeMode: 'acp',
    };
    let resolveDone;
    const bridge = createAcpBridge({
      config, store, logger: silentLogger, sse, audit: null,
      emit: (s, state) => { if (resolveDone) resolveDone({ state }); },
    });
    await bridge.detect();

    const sid = 'sess-nomsgid';
    const session = {
      id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      title: 'nomsgid', kind: 'vibe', workdir: home, entries: [],
    };
    real.insertSession(session);

    const runIds = [];
    for (let i = 0; i < 2; i++) {
      const doneP = new Promise((r) => { resolveDone = r; });
      const rid = bridge.startRun(session, 'scenario:nomsgid run ' + (i + 1));
      const { state } = await withTimeout(doneP, 30000, 'run nomsgid ' + (i + 1));
      assert.equal(state, 'done');
      runIds.push(rid);
    }
    assert.notEqual(runIds[0], runIds[1]);

    const entries = real.getEntries(sid);
    const msgs = entries.filter((e) => e && typeof e.id === 'string' && e.id.startsWith('acp-msg-'));
    assert.equal(msgs.length, 2, '2 entrées message distinctes (l\'ancien id « acp-msg-msg » les écrasait)');
    assert.deepEqual(
      new Set(msgs.map((e) => e.id)),
      new Set(['acp-msg-' + runIds[0] + '-msg', 'acp-msg-' + runIds[1] + '-msg']),
      'ids = « acp-msg-<runId>-msg » (préfixés par le run, F10)'
    );
    for (const m of msgs) assert.equal(m.text.length, 2 * 20, 'texte cumulé des 2 chunks sans messageId');
    const users = entries.filter((e) => e && typeof e.id === 'string' && e.id.startsWith('user-'));
    assert.equal(users.length, 2, '2 entrées user distinctes (« user-<runId> »)');

    db.close();
  } finally {
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
    else console.log('TMP conservé:', base);
  }
});

/* ==================== Partie 2 : kill -9 du serveur pendant un run ==================== */

// Token aléatoire par process de test (sonde d'ownership /api/meta, comme fix-S2)
const TOKEN = crypto.randomBytes(16).toString('hex');

function makeEnv(base, extra = {}, token = TOKEN) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: token,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

async function bootServer(base, port, extraEnv, token = TOKEN) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }, token),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch {}
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ', port ' + port + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${token}` } });
        if (m.status === 200 && srv.exitCode === null) return { srv, port };
      }
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 30000) {
      try { srv.kill('SIGKILL'); } catch {}
      throw new Error('serveur de test non démarré sur le port ' + port + ' (timeout 30 s)');
    }
    await sleep(150);
  }
}

async function bootServerRetry(base, extraEnv, token = TOKEN, { attempts = 8 } = {}) {
  let lastErr = null;
  const taken = new Set();
  for (let i = 0; i < attempts; i++) {
    let port = 17000 + Math.floor(Math.random() * 500); // plage 17000-17499 (contrat §49.1)
    while (taken.has(port)) port = 17000 + Math.floor(Math.random() * 500);
    taken.add(port);
    try {
      return await bootServer(base, port, extraEnv, token);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port, token = TOKEN) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
}

test('P2.6 kill -9 — serveur tué au milieu d\'un run streamé : integrity_check ok, ≤ ~1 s de texte perdu, aucun JSON', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p2stream-kill-')));
  let srv = null;
  try {
    fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
    const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
    const dataDir = path.join(base, 'data');
    const stubLog = path.join(base, 'stub.log');
    fs.writeFileSync(stubLog, '');
    const acpStub = writeStreamStub(base, stubLog);
    const vibeStub = writeVibeStub(base);
    const booted = await bootServerRetry(base, {
      VIBECODEWEB_VIBE_BIN: vibeStub,
      VIBECODEWEB_VIBE_MODE: 'acp',
      VIBECODEWEB_VIBE_ACP_BIN: acpStub,
      VIBECODEWEB_STUB_LOG: stubLog,
      VIBECODEWEB_RUN_TIMEOUT_SEC: '600', // le run ne doit pas timeout : on le tue nous-mêmes
    });
    srv = booted.srv;
    const api = apiFn(booted.port);

    const created = await api('POST', '/api/sessions', { workdir: home });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session.id;
    const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'scenario:forever' });
    assert.equal(send.status, 202, send.text);
    const runId = send.json.runId;
    assert.ok(runId);

    // laisser le run streamer ~3 s (chunks toutes les 50 ms, flush toutes les 1 s)
    await sleep(3000);

    // kill -9 du serveur au milieu du run
    srv.kill('SIGKILL');
    await withTimeout(new Promise((r) => { if (srv.exitCode !== null) return r(); srv.once('exit', r); }), 5000, 'exit après SIGKILL');
    srv = null;

    // combien de caractères le stub a émis au total (compteur cumulé loggué)
    const lines = fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const sent = lines.length ? Number(lines[lines.length - 1].sent) || 0 : 0;
    assert.ok(sent >= 20, `le run a bien streamé avant le kill (${sent} chunks émis)`);
    const sentChars = sent * 100;

    // réouverture de la base : PRAGMA integrity_check doit être ok (WAL + flush debouncé)
    const raw = new DatabaseSync(path.join(dataDir, 'state.db'));
    const ic = raw.prepare('PRAGMA integrity_check').get();
    raw.close();
    assert.equal(ic && ic.integrity_check, 'ok', 'PRAGMA integrity_check = ok après kill -9');

    // lecture via le store adossé à state.db (src/core/db.js + store.js)
    const db = openStateDb(dataDir);
    try {
      const st = createStore(dataDir, { db });
      const entries = st.getEntries(sid);
      const msg = entries.find((e) => e && typeof e.id === 'string' && e.id.startsWith('acp-msg-'));
      assert.ok(msg, 'entrée message persistée avant le kill (flush périodique 1 s)');
      assert.equal(msg.id, 'acp-msg-' + runId + '-m1', 'id préfixé par le runId (F10)');
      const lost = sentChars - msg.text.length;
      assert.ok(lost >= 0 && lost <= 3000, `au plus ~1 s de texte perdu (perdu = ${lost} car. sur ${sentChars} émis, flush = 1 s)`);
      assert.ok(entries.some((e) => e && e.id === 'user-' + runId), 'entrée user persistée');
    } finally {
      try { db.close(); } catch {}
    }

    // aucune écriture de fichier JSON pendant le run : sessions.json n'existe pas
    assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'aucun sessions.json écrit (state.db = source unique)');
  } finally {
    if (srv) { try { srv.kill('SIGKILL'); } catch {} }
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
    else console.log('TMP conservé:', base);
  }
});
