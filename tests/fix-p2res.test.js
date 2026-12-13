// tests/fix-p2res.test.js — correctifs des « résidus mineurs P2 » (rapport verify-p2final) :
//  1. vibe-acp.js : ids des tool calls ACP préfixés par le runId (« acp-tool-<runId>-<toolCallId> »)
//     — 2 runs avec le même toolCallId → 2 entrées distinctes ; la fusion intra-run du
//     tool_call_update reste correcte (même runId → même id → 1 entrée par run, statut final).
//  2. Anti-fuite du repli JSON : search.js (searchSessionsInMemory) et mcp-tools-server.js
//     (fallbackSearchSessions, repli sessions.json) → match + snippet depuis entryIndexText(entry)
//     + snippetAround, JAMAIS JSON.stringify(entry) brut.
//  3. Façade store de searchSessions → redirigée vers le handle db (store.db, FTS5) quand il est
//     exposé ; voie legacy (store JSON sans db) plafonnée à STORE_FACADE_MAX_SESSIONS (200 sessions).
//  4. Fork (mcp-tools-server.js) : selectLastEntryRows = SELECT … ORDER BY seq DESC LIMIT ? puis
//     reverse — copie des N dernières entrées sans charger tout le transcript.
//  5. mistral.js : debounce de la persistance streamée (pending par session + flush 1 s + flush
//     final garanti dans finish()) — 2 000 deltas → ≤ ~10 flush/s (spy upsertEntry) — et
//     saveSessionMeta importé de store.js (plus de copie locale).
//  6. analytics.js : plafond GLOBAL d'entrées lues sur /api/analytics/summary
//     (loadSessionsEntries, 50 000 par défaut) ; autotitle.js : getEntries(id, { limit: 50 }).
// Tests sans vrai run vibe (stub ACP stdio + mock SSE local), pas de données réelles, pas de
// boucle CPU, ports aléatoires 17000-17499 + retry si le port est pris (contrat §49.1).
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p2res.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { openStateDb } from '../src/core/db.js';
import { createStore } from '../src/core/store.js';
import { searchSessions, STORE_FACADE_MAX_SESSIONS } from '../src/core/search.js';
import { createAcpBridge } from '../src/core/vibe-acp.js';
import { createMistralBridge } from '../src/features/mistral.js';
import { fallbackSearchSessions, selectLastEntryRows } from '../src/mcp-tools-server.js';
import { loadSessionsEntries, ANALYTICS_TOTAL_ENTRIES_CAP } from '../src/features/analytics.js';
import { register as registerAutotitle, AUTOTITLE_ENTRIES_CAP } from '../src/features/autotitle.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const silentLogger = { info() {}, warn() {}, error() {} };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function tmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}
// contrat §49.1 — port aléatoire 17000-17499
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}
function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
async function waitFor(cond, ms, what) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout ' + what);
    await sleep(25);
  }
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

/* ==================== 1. vibe-acp.js — ids tool ACP préfixés par le runId ==================== */

// Faux binaire vibe-acp (stub JSON-RPC stdio, aucun vrai run vibe) : au session/prompt, émet
// un tool_call (toolCallId « tc-1 ») puis un tool_call_update (MÊME toolCallId, completed),
// puis répond stopReason end_turn.
function writeAcpStub(base) {
  const stub = path.join(base, 'fake-vibe-acp-p2res');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-stub 1.0\\n"); process.exit(0); }\n' +
      'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("close", () => process.exit(0));\n' +
      'const SESS = "acp-sess-p2res";\n' +
      'rl.on("line", (line) => {\n' +
      '  let msg; try { msg = JSON.parse(line); } catch { return; }\n' +
      '  if (msg.id === undefined) return;\n' +
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });\n' +
      '  switch (msg.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1 }); break;\n' +
      '    case "session/new": reply({ sessionId: SESS }); break;\n' +
      '    case "session/load": case "session/resume": case "session/close": reply({}); break;\n' +
      '    case "session/set_mode": case "session/set_config_option": reply({}); break;\n' +
      '    case "session/prompt":\n' +
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "lire_fichier", rawInput: { path: "/tmp/x" } } } });\n' +
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "contenu-ok" } } });\n' +
      '      reply({ stopReason: "end_turn" });\n' +
      '      break;\n' +
      '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });\n' +
      '  }\n' +
      '});\n',
    { mode: 0o755 }
  );
  return stub;
}

function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

test('P2.res 1 — ids tool ACP « acp-tool-<runId>-<toolCallId> » : 2 runs, même toolCallId → 2 entrées distinctes, fusion intra-run OK', async (t) => {
  const base = tmpDir('vcw-p2res-acp-');
  t.after(() => cleanup(base));
  const dataDir = path.join(base, 'data');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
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
    config, store, logger: silentLogger, sse: { broadcast() {} }, audit: null,
    emit: (s, state) => { if (resolveDone) resolveDone(state); },
  });
  assert.equal(await bridge.detect(), true, 'stub vibe-acp détecté');

  const sid = 'sess-p2res-tool';
  const session = {
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'p2res-tool', kind: 'vibe', workdir: home, entries: [],
  };
  store.insertSession(session);

  const runIds = [];
  for (let i = 0; i < 2; i++) {
    const doneP = new Promise((r) => { resolveDone = r; });
    const rid = bridge.startRun(session, 'run tool ' + (i + 1));
    assert.ok(rid, 'runId retourné');
    const state = await withTimeout(doneP, 30000, 'run acp tool ' + (i + 1));
    assert.equal(state, 'done');
    runIds.push(rid);
  }
  assert.notEqual(runIds[0], runIds[1]);

  const entries = store.getEntries(sid);
  const tools = entries.filter((e) => e && typeof e.id === 'string' && e.id.startsWith('acp-tool-'));
  assert.equal(tools.length, 2, '2 entrées tool distinctes : 2 runs avec le même toolCallId ne s\'écrasent plus');
  assert.deepEqual(
    new Set(tools.map((e) => e.id)),
    new Set(['acp-tool-' + runIds[0] + '-tc-1', 'acp-tool-' + runIds[1] + '-tc-1']),
    'ids = « acp-tool-<runId>-tc-1 » (préfixés par le runId)'
  );
  for (const e of tools) {
    assert.equal(e.name, 'lire_fichier');
    assert.equal(e.status, 'completed', 'fusion intra-run du tool_call_update (même runId → même id → 1 entrée/run)');
    assert.equal(e.output, 'contenu-ok', 'output du tool_call_update fusionné');
    assert.deepEqual(e.input, { path: '/tmp/x' }, 'input initial conservé par la fusion');
  }
});

/* ==================== 2. Anti-fuite du repli JSON (search.js + mcp-tools-server.js) ==================== */

test('P2.res 2 — anti-fuite repli : match/snippet depuis entryIndexText, jamais JSON.stringify(entry) brut', () => {
  const sessions = [{
    id: 's1', title: 't', kind: 'vibe', profile: null, projectId: null,
    entries: [
      { id: 'e1', type: 'effect', ts: 1, text: 'bonjour le monde', detail: { secret: 'TOPSECRET-42' } },
      { id: 'e2', type: 'message', role: 'assistant', ts: 2, content: [{ type: 'text', text: 'réponse banale' }] },
    ],
  }];
  // search.js — voie legacy (tableau de sessions)
  assert.equal(searchSessions(sessions, 'TOPSECRET').hits.length, 0, 'secret hors texte indexé : aucun hit');
  assert.equal(searchSessions(sessions, 'secret').hits.length, 0, 'même le NOM du champ JSON n\'est plus matché (avant : hit + fuite du snippet)');
  const r = searchSessions(sessions, 'monde');
  assert.equal(r.hits.length, 1);
  assert.match(r.hits[0].snippet, /bonjour le monde/);
  assert.ok(!r.hits[0].snippet.includes('TOPSECRET') && !r.hits[0].snippet.includes('"detail"'),
    'snippet = extrait du texte indexé, pas de JSON brut');
  const r2 = searchSessions(sessions, 'banale');
  assert.equal(r2.hits.length, 1);
  assert.match(r2.hits[0].snippet, /réponse banale/);
  // mcp-tools-server.js — repli sessions.json (vieux déploiement)
  assert.equal(fallbackSearchSessions(sessions, 'TOPSECRET').hits.length, 0);
  assert.equal(fallbackSearchSessions(sessions, 'secret').hits.length, 0);
  const fr = fallbackSearchSessions(sessions, 'monde');
  assert.equal(fr.hits.length, 1);
  assert.equal(fr.hits[0].sessionId, 's1');
  assert.match(fr.hits[0].snippet, /bonjour le monde/);
  assert.ok(!fr.hits[0].snippet.includes('TOPSECRET') && !fr.hits[0].snippet.includes('"detail"'),
    'repli pont MCP : snippet depuis entryIndexText, pas de JSON brut');
  // plafond de hits du repli
  const many = [{ id: 'm', entries: Array.from({ length: 30 }, (_, i) => ({ id: 'e' + i, text: 'motif ' + i })) }];
  assert.equal(fallbackSearchSessions(many, 'motif').hits.length, 20, 'repli plafonné à 20 hits par défaut');
  assert.equal(fallbackSearchSessions(many, 'motif', { limit: 5 }).hits.length, 5);
});

/* ==================== 3. Façade store de searchSessions ==================== */

test('P2.res 3 — façade store : redirigée vers le handle db (FTS5) si exposé, plafonnée à 200 sessions sinon', (t) => {
  // (a) store adossé à state.db → store.db exposé → redirection FTS5 (pas de balayage mémoire)
  const base = tmpDir('vcw-p2res-facade-');
  t.after(() => cleanup(base));
  const db = openStateDb(base);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(base, { db });
  assert.ok(store.db && typeof store.db.prepare === 'function', 'handle db exposé sur le store (mode db)');
  const now = 1_800_000_000_000;
  for (let i = 1; i <= 3; i++) {
    store.insertSession({
      id: 's' + i, title: 'session ' + i, kind: 'vibe', createdAt: now + i, updatedAt: now + i,
      entries: [{ id: 's' + i + '-e1', type: 'message', role: 'user', text: 'question banale ' + i, ts: now + i }],
    });
  }
  const rDb = searchSessions(store, 'banale');
  assert.equal(rDb.hits.length, 3, 'voie FTS5 via le handle db (redirection), hits depuis entries_fts');
  assert.ok(rDb.hits.every((h) => h.sessionId.startsWith('s')));

  // (b) store JSON pur (pas de handle db) → voie legacy PLAFONNÉE à STORE_FACADE_MAX_SESSIONS
  const base2 = tmpDir('vcw-p2res-facadejson-');
  t.after(() => cleanup(base2));
  const jstore = createStore(base2); // mode JSON pur
  assert.equal(jstore.db, undefined, 'pas de handle db en mode JSON');
  const N = STORE_FACADE_MAX_SESSIONS + 50;
  for (let i = 0; i < N; i++) {
    jstore.insertSession({
      id: 'j' + i, title: 'j' + i, kind: 'vibe',
      entries: [{ id: 'j' + i + '-e', type: 'message', role: 'user', text: 'motif-cible xyz' }],
    });
  }
  const rj = searchSessions(jstore, 'motif-cible', { limit: N });
  assert.equal(rj.hits.length, STORE_FACADE_MAX_SESSIONS,
    `voie legacy plafonnée : au plus ${STORE_FACADE_MAX_SESSIONS} sessions chargées via getSession (jamais les ${N})`);
  assert.ok(rj.totalSessions <= STORE_FACADE_MAX_SESSIONS, 'totalSessions borné au périmètre réellement balayé');
  assert.ok(rj.hits.every((h) => String(h.sessionId).startsWith('j')));
});

/* ==================== 4. Fork — SELECT … ORDER BY seq DESC LIMIT ? + reverse ==================== */

test('P2.res 4 — fork : selectLastEntryRows (DESC LIMIT + reverse), N dernières sans charger tout le transcript', (t) => {
  const base = tmpDir('vcw-p2res-fork-');
  t.after(() => cleanup(base));
  const db = openStateDb(base);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  db.prepare('INSERT INTO sessions (id, created_at, updated_at, title, kind) VALUES (?,?,?,?,?)').run('s-fork', 1, 1, 'fork me', 'vibe');
  db.tx((tx) => {
    const ins = tx.prepare('INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)');
    for (let i = 1; i <= 20000; i++) {
      ins.run('s-fork', i, 'e' + i, null, 'user', 'message', 'ligne ' + i, 1000 + i, JSON.stringify({ id: 'e' + i, text: 'ligne ' + i }));
    }
  });
  const t0 = Date.now();
  const rows = selectLastEntryRows(db, 's-fork', 5000);
  const ms = Date.now() - t0;
  assert.equal(rows.length, 5000, '5 000 dernières lignes copiées (LIMIT)');
  assert.equal(rows[0].seq, 15001, 'ordre chrono après reverse : la copie commence à seq 15001');
  assert.equal(rows[4999].seq, 20000);
  assert.equal(rows[4999].entry_id, 'e20000', 'la dernière entrée de la source est copiée');
  assert.ok(ms < 1000, `sélection des 5 000 dernières sur 20 000 en ${ms} ms (< 1 s : pas de chargement complet du transcript)`);
  // bornes
  assert.equal(selectLastEntryRows(db, 's-fork', 0).length, 0);
  assert.equal(selectLastEntryRows(db, 's-fork', 999999).length, 20000, 'LIMIT supérieur au total → tout, en ordre chrono');
  const three = selectLastEntryRows(db, 's-fork', 3);
  assert.deepEqual(three.map((r) => r.entry_id), ['e19998', 'e19999', 'e20000']);
  assert.deepEqual(three.map((r) => r.seq), [19998, 19999, 20000], 'reverse → seq croissant');
  assert.equal(selectLastEntryRows(db, 'inconnu', 10).length, 0);
});

/* ==================== 5. mistral.js — debounce du streaming + saveSessionMeta importé ==================== */

// Mock de l'API Mistral (SSE chat-completions) : TOTAL deltas « a », 100 deltas / 10 ms
// (~2 s pour 2 000) puis [DONE]. Port aléatoire 17000-17499 + retry (contrat §49.1).
function startSseMock(total) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      req.on('data', () => {}); // consomme le body
      if (req.method !== 'POST' || !String(req.url).startsWith('/v1/agents/completions')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let n = 0;
      const iv = setInterval(() => {
        for (let k = 0; k < 100 && n < total; k++, n++) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'a' } }] }) + '\n\n');
        }
        if (n >= total) {
          clearInterval(iv);
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 10);
      res.on('close', () => clearInterval(iv)); // socket fermé → stoppe le flux
    });
    let attempt = 0;
    const tryListen = () => {
      attempt++;
      const port = randomPort();
      srv.once('error', (e) => {
        if (attempt >= 10) return reject(e);
        tryListen();
      });
      srv.listen(port, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        resolve({ srv, port });
      });
    };
    tryListen();
  });
}

test('P2.res 5 — pont mistral : debounce (2 000 deltas → ≤ ~10 flush/s, flush final dans finish()) + saveSessionMeta importé de store.js', async (t) => {
  // (a) source : saveSessionMeta importé depuis store.js, plus de copie locale
  const src = fs.readFileSync(path.join(ROOT, 'src/features/mistral.js'), 'utf8');
  assert.match(src, /import\s*\{\s*saveSessionMeta\s*\}\s*from\s*'\.\.\/core\/store\.js'/,
    'saveSessionMeta importé depuis ../core/store.js');
  assert.ok(!/function\s+saveSessionMeta\s*\(/.test(src), 'plus de copie locale de saveSessionMeta dans mistral.js');

  // (b) comportement : mock SSE 2 000 deltas + spy sur upsertEntry
  const TOTAL = 2000;
  const mock = await startSseMock(TOTAL);
  t.after(() => { try { mock.srv.close(); } catch { /* ignore */ } });
  const upserts = []; // { t, entryId }
  const sessions = new Map();
  const store = {
    getSession(id) { return sessions.get(id) || null; },
    getEntries(id) { const s = sessions.get(id); return (s && s.entries) || []; },
    saveSession(s) {
      const old = sessions.get(s.id) || {};
      sessions.set(s.id, { ...old, ...s, entries: old.entries || [] }); // meta-only : entries conservées
    },
    upsertEntry(sid, entry) {
      upserts.push({ t: Date.now(), entryId: entry && entry.id });
      const s = sessions.get(sid) || { id: sid, entries: [] };
      if (!Array.isArray(s.entries)) s.entries = [];
      const i = entry && entry.id != null ? s.entries.findIndex((e) => e && e.id === entry.id) : -1;
      if (i >= 0) s.entries[i] = entry; else s.entries.push(entry);
      sessions.set(sid, s);
      return s.entries.length;
    },
  };
  const session = { id: 's-mistral', kind: 'mistral', mistralAgentId: 'ag_test', title: 'm', entries: [] };
  sessions.set(session.id, session);
  let resolveDone;
  const sse = {
    broadcast(sid, ev, payload) {
      if (ev === 'status' && payload && payload.state === 'done' && resolveDone) resolveDone();
    },
  };
  const bridge = createMistralBridge({
    config: { mistral: { apiKey: 'k-test', base: `http://127.0.0.1:${mock.port}` } },
    store, logger: silentLogger, sse, audit: null,
  });
  const doneP = new Promise((r) => { resolveDone = r; });
  const runId = bridge.startRun(session, 'salut');
  assert.ok(runId);
  await withTimeout(doneP, 30000, 'run mistral mock (2 000 deltas)');

  const msgUpserts = upserts.filter((u) => u.entryId === 'msg-' + runId);
  assert.ok(msgUpserts.length >= 1 && msgUpserts.length <= 10,
    `entrée assistant persistée par flushs debouncés : ${msgUpserts.length} upsert(s) pour ${TOTAL} deltas (attendu 1..~10, avant : ${TOTAL})`);
  const perSec = maxWritesPerWindow(upserts, 1000);
  assert.ok(perSec <= 10, `≤ ~10 écritures/s en fenêtre glissante de 1 s (mesuré : ${perSec})`);
  const finalEntry = store.getEntries(session.id).find((e) => e && e.id === 'msg-' + runId);
  assert.ok(finalEntry, 'flush final garanti dans finish() : entrée persistée en base');
  assert.equal(finalEntry.content[0].text.length, TOTAL, 'texte cumulé complet des 2 000 deltas après le flush final');
  assert.equal(store.getSession(session.id).activeRunId, null, 'activeRunId remis à zéro (meta persistée via saveSessionMeta du store)');
});

/* ==================== 6. analytics (plafond global) + autotitle (limit 50) ==================== */

test('P2.res 6a — analytics/summary : plafond GLOBAL d\'entrées lues (loadSessionsEntries, 50 000 par défaut)', () => {
  assert.equal(ANALYTICS_TOTAL_ENTRIES_CAP, 50_000, 'plafond global = 50 000 entrées au total');
  const metas = Array.from({ length: 10 }, (_, i) => ({ id: 's' + i, createdAt: new Date().toISOString(), title: 's' + i }));
  const calls = [];
  const store = {
    listSessions: () => metas,
    getEntries(id, opts) {
      calls.push({ id, limit: opts && opts.limit });
      const n = Math.max(0, Math.min(Number(opts && opts.limit) || 0, 5));
      return Array.from({ length: n }, () => ({ type: 'message', role: 'user', text: 'x' }));
    },
  };
  const out = loadSessionsEntries(store, metas, { perSessionCap: 5, totalCap: 20 });
  const totalRead = out.reduce((a, s) => a + (Array.isArray(s.entries) ? s.entries.length : 0), 0);
  assert.equal(totalRead, 20, 'budget global 20 épuisé exactement (plafond global respecté)');
  assert.equal(calls.length, 4, 'seules 4 sessions lues (4 × 5 = 20) ; au-delà du budget, AUCUNE lecture');
  assert.deepEqual(calls.map((c) => c.limit), [5, 5, 5, 5], 'per-session cap passé à getEntries (min(perSession, reste))');
  // plafonds par défaut : per-session 5 000, global 50 000
  const calls2 = [];
  const store2 = {
    listSessions: () => metas.slice(0, 2),
    getEntries(id, opts) { calls2.push(opts && opts.limit); return []; },
  };
  loadSessionsEntries(store2, metas.slice(0, 2));
  assert.deepEqual(calls2, [5000, 5000], 'perSessionCap par défaut = 5 000 (les plus récentes)');
});

test('P2.res 6b — autotitle : transcript lu via getEntries(id, { limit: 50 })', async (t) => {
  const base = tmpDir('vcw-p2res-autotitle-');
  t.after(() => cleanup(base));
  // stub vibe (mini-run de titre) : répond un titre en NDJSON, exit 0 — aucun vrai run vibe
  const vibeStub = path.join(base, 'fake-vibe-title');
  fs.writeFileSync(
    vibeStub,
    '#!/usr/bin/node\nprocess.stdout.write(JSON.stringify({ role: "assistant", text: "Titre Proposé Ici" }) + "\\n");\nprocess.exit(0);\n',
    { mode: 0o755 }
  );
  const prevAuto = process.env.VIBECODEWEB_AUTOTITLE;
  delete process.env.VIBECODEWEB_AUTOTITLE; // register() ne s'exécute que si autotitle actif
  t.after(() => { if (prevAuto !== undefined) process.env.VIBECODEWEB_AUTOTITLE = prevAuto; });

  let hook = null;
  const getEntriesCalls = [];
  const saved = [];
  const store = {
    getEntries(id, opts) {
      getEntriesCalls.push({ id, opts });
      return [
        { role: 'user', text: 'de quoi parle cette session' },
        { role: 'assistant', text: 'on parle de tests' },
      ];
    },
    saveSession(s) { saved.push(s); },
  };
  const ctx = {
    store,
    config: { vibeBin: vibeStub, dataDir: path.join(base, 'data') },
    vibe: { onRunFinished(fn) { hook = fn; } },
    logger: silentLogger,
  };
  registerAutotitle(ctx);
  assert.equal(typeof hook, 'function', 'hook onRunFinished enregistré');
  assert.equal(AUTOTITLE_ENTRIES_CAP, 50);

  const session = { id: 's-at', title: 'provisoire', titleAuto: true, entries: [{ role: 'user', text: 'x' }] };
  hook(session, 'done');
  await waitFor(() => saved.length === 1, 15000, 'autotitle (mini-run stub)');

  assert.equal(getEntriesCalls.length, 1, 'transcript lu UNE fois via le store');
  assert.deepEqual(getEntriesCalls[0].opts, { limit: 50 }, 'getEntries plafonné à 50 entrées (jamais le transcript complet)');
  assert.equal(saved.length, 1);
  assert.ok(!('entries' in saved[0]), 'save meta-only (sans la clé entries)');
  assert.equal(session.title, 'Titre Proposé Ici');
  assert.equal(session.titleAuto, false);
});
