// tests/fix-p2mcp.test.js — P2.9 : le pont MCP (src/mcp-tools-server.js) travaille
// directement sur data/state.db (openStateDb, WAL multi-process) — corrige B1 : le fork
// partait dans data/sessions.json et était écrasé par le serveur écrivant en parallèle.
//
// - Au boot du pont (main), state.db est ouvert si présent → mode « db » : vcw_sessions_search
//   (SELECT ... LIKE %q% sur entries, scopé au périmètre du run S6), vcw_sessions_read
//   (sessions + entries par id), vcw_sessions_fork (insert session + copie des entries DANS
//   UNE TRANSACTION tx()). Plus aucun accès à data/sessions.json en mode db.
// - Compat : state.db ABSENT (vieux déploiement) → fallback LECTURE SEULE sur sessions.json
//   (warning stderr), jamais d'écriture JSON (fork → isError explicite), le pont ne crée pas
//   la base.
// - Test d'intégration MULTI-PROCESS (critère audit P2.9, corrige B1) : boot du VRAI server.js
//   en fils qui streame un run ACP (faux vibe-acp émettant des chunks, jamais de vrai run
//   vibe) + en parallèle le pont MCP en fils qui fait vcw_sessions_fork sur la session EN
//   COURS → le fork est visible via GET /api/sessions (pendant ET après le run) et le run
//   n'a perdu aucune entrée (ids avant ⊆ ids après, texte cumulé complet en base).
// - Ports aléatoires 17000–17499 + retry (contrat §49.1). Aucun vrai run vibe, pas de données
//   réelles, aucune boucle CPU.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p2mcp.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStateDb } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');
const TOKEN = crypto.randomBytes(16).toString('hex'); // sonde d'ownership /api/meta

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, timeoutMs = 15000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await sleep(step);
  }
  return false;
}

/* ---------- session JSON-RPC stdio avec le VRAI pont MCP (spawn fils, comme fix-S6) ---------- */
function mcpSession(env, runEnv, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PONT], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: env.home,
        VIBE_HOME: env.vibeHome,
        VIBECODEWEB_DATA_DIR: env.dataDir,
        VIBECODEWEB_HOME_DIR: env.homeDir,
        ...runEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let errBuf = '';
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
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.on('error', reject);
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    calls.forEach((c, i) => {
      send({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
    });
    const deadline = Date.now() + 30000;
    (function poll() {
      const got = responses.filter((r) => r.id >= 1 && r.id <= calls.length).length;
      if (got >= calls.length) {
        child.kill('SIGKILL');
        resolve({ responses, stderr: errBuf });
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

function callR(responses, i) {
  const r = responses.find((x) => x.id === i);
  assert.ok(r && r.result, 'réponse pont id ' + i);
  return { isError: !!r.result.isError, text: r.result.content[0].text };
}

// Environnement de test pour le pont : dataDir + homeDir + home + vibeHome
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

const SESSION_INSERT =
  'INSERT INTO sessions (id, created_at, updated_at, title, kind, profile, gateway, source, cron_job_id, pinned, active_run_id, vibe_session_id, meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)';
const ENTRY_INSERT =
  'INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)';

// Seed de la base : 3 sessions (web / telegram room 123 / discord room 999) + 2 entries chacune
function seedDb(dataDir) {
  const db = openStateDb(dataDir);
  const now = Date.now();
  const mk = (id, title, gateway, marker) => {
    db.prepare(SESSION_INSERT).run(id, now, now, title, 'vibe', null, gateway, gateway || null, null, 0, null, null, JSON.stringify({ id, workdir: '/tmp/w-' + id }));
    db.prepare(ENTRY_INSERT).run(id, 1, 'e-' + id + '-1', null, 'user', 'message', marker + ' un', now, JSON.stringify({ id: 'e-' + id + '-1', role: 'user', type: 'message', text: marker + ' un', ts: now }));
    db.prepare(ENTRY_INSERT).run(id, 2, 'e-' + id + '-2', null, 'assistant', 'message', marker + ' deux', now + 1, JSON.stringify({ id: 'e-' + id + '-2', role: 'assistant', type: 'message', text: marker + ' deux', ts: now + 1 }));
  };
  mk('s-web', 'web p29', null, 'p29marker web secret');
  mk('s-tg', 'telegram: 123', 'telegram', 'p29marker tg ok');
  mk('s-dc', 'discord: 999', 'discord', 'p29marker dc secret');
  // entry avec caractères LIKE spéciaux (test d'échappement % _ \)
  db.prepare(ENTRY_INSERT).run('s-web', 3, 'e-s-web-3', null, 'user', 'message', 'taux 100% et _souligné', now + 2, JSON.stringify({ id: 'e-s-web-3', role: 'user', type: 'message', text: 'taux 100% et _souligné', ts: now + 2 }));
  // mapping rooms → sessions (comme data/gateway.json persisté par ensureRoom)
  fs.writeFileSync(
    path.join(dataDir, 'gateway.json'),
    JSON.stringify({
      telegram: { enabled: true, chats: { '123': { sessionId: 's-tg', title: 'telegram: 123' } } },
      discord: { enabled: true, chats: { '999': { sessionId: 's-dc', title: 'discord: 999' } } },
    }),
    { mode: 0o600 }
  );
  return db;
}

/* ==================== 1. mode db : search/read scopés (S6), sessions.json jamais lu ni écrit ==================== */

test('P2.9 mode db — search/read scopés au périmètre du run en base ; sessions.json piège jamais lu ni écrit', async (t) => {
  const env = pontEnv(t, 'vcw-p29-db-');
  const db = seedDb(env.dataDir);
  try {
    // piège : sessions.json présent avec un marker présent UNIQUEMENT dans le JSON
    const jsonTrap = JSON.stringify([{ id: 's-json', title: 'json', kind: 'vibe', entries: [{ role: 'user', text: 'p29marker json-only-trap' }] }]);
    fs.writeFileSync(path.join(env.dataDir, 'sessions.json'), jsonTrap, { mode: 0o600 });

    const runEnv = { VCW_RUN_SOURCE: 'gateway:telegram:123', VCW_RUN_CHAT: '123' };
    const { responses, stderr } = await mcpSession(env, runEnv, [
      { name: 'vcw_sessions_search', args: { q: 'p29marker' } },      // 1 → seul s-tg (room 123)
      { name: 'vcw_sessions_search', args: { q: 'json-only-trap' } }, // 2 → 0 hit (JSON jamais lu en mode db)
      { name: 'vcw_sessions_read', args: { sessionId: 's-tg' } },     // 3 → OK (même room)
      { name: 'vcw_sessions_read', args: { sessionId: 's-dc' } },     // 4 → hors périmètre
      { name: 'vcw_sessions_read', args: { sessionId: 's-web' } },    // 5 → hors périmètre
      { name: 'vcw_sessions_read', args: { sessionId: 's-json' } },   // 6 → hors périmètre (existe dans le JSON, pas en base)
      { name: 'vcw_sessions_fork', args: { sessionId: 's-dc' } },     // 7 → hors périmètre → refusé
    ]);

    const r1 = callR(responses, 1);
    assert.equal(r1.isError, false, r1.text);
    assert.match(r1.text, /p29marker tg ok/, 'hit de la room visible');
    assert.ok(!r1.text.includes('web secret') && !r1.text.includes('dc secret'), 'aucune fuite hors room (scoping S6 conservé en base)');
    assert.match(r1.text, /restreint/, 'le header mentionne la restriction de périmètre');
    assert.match(r1.text, /1\/3 session\(s\) visibles/, 'compteur de périmètre depuis la base');

    const r2 = callR(responses, 2);
    assert.equal(r2.isError, false, r2.text);
    assert.match(r2.text, /0 occurrence/, 'le marker présent seulement dans sessions.json n\'est PAS trouvé (mode db = base seule)');

    const r3 = callR(responses, 3);
    assert.equal(r3.isError, false, r3.text);
    assert.match(r3.text, /telegram: 123/);
    assert.match(r3.text, /p29marker tg ok/);
    assert.match(r3.text, /2 entrée\(s\) au total/);

    for (const i of [4, 5, 6]) {
      const r = callR(responses, i);
      assert.equal(r.isError, true, `read ${i} → isError`);
      assert.match(r.text, /hors du périmètre/);
    }
    const r7 = callR(responses, 7);
    assert.equal(r7.isError, true, 'fork hors périmètre refusé');
    assert.match(r7.text, /hors du périmètre/);

    assert.match(stderr, /state\.db présent/, 'boot : la base est ouverte (log stderr)');
    // sessions.json intact : jamais écrit (ni lu) en mode db
    assert.equal(fs.readFileSync(path.join(env.dataDir, 'sessions.json'), 'utf8'), jsonTrap, 'sessions.json inchangé (aucune écriture JSON)');

    // échappement LIKE : en accès complet (web), « 100% » ne matche que le littéral, « %% » ne matche rien
    const w = await mcpSession(env, { VCW_RUN_SOURCE: 'web' }, [
      { name: 'vcw_sessions_search', args: { q: '100%' } }, // 1 → 1 hit (s-web, littéral)
      { name: 'vcw_sessions_search', args: { q: '%%' } },   // 2 → 0 hit (échappé, pas un wildcard)
      { name: 'vcw_sessions_search', args: { q: '_souligné' } }, // 3 → 1 hit (underscore littéral)
    ]);
    const w1 = callR(w.responses, 1);
    assert.equal(w1.isError, false, w1.text);
    assert.match(w1.text, /1 occurrence/, 'LIKE échappé : « 100% » matche le littéral uniquement');
    assert.match(w1.text, /taux 100% et _souligné/);
    const w2 = callR(w.responses, 2);
    assert.match(w2.text, /0 occurrence/, '« %% » échappé → aucun hit (pas un wildcard SQL)');
    const w3 = callR(w.responses, 3);
    assert.match(w3.text, /1 occurrence/, '« _souligné » échappé → hit littéral');
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
});

/* ==================== 2. fork en base DANS UNE TRANSACTION (tx) : copie + rollback ==================== */

test('P2.9 — fork en base dans UNE tx() : session + entries copiées ; rollback complet si échec mid-tx', async (t) => {
  const env = pontEnv(t, 'vcw-p29-tx-');
  const db = seedDb(env.dataDir);
  try {
    // session « piège » avec une entry entry_id='boom' (insérée AVANT le trigger)
    const now = Date.now();
    db.prepare(SESSION_INSERT).run('s-boom', now, now, 'boom', 'vibe', null, null, null, null, 0, null, null, JSON.stringify({ id: 's-boom', workdir: '/tmp/w-boom' }));
    db.prepare(ENTRY_INSERT).run('s-boom', 1, 'boom', null, 'user', 'message', 'p29 boom', now, JSON.stringify({ id: 'boom', role: 'user', type: 'message', text: 'p29 boom', ts: now }));
    const nSessionsBefore = Number(db.prepare('SELECT COUNT(*) c FROM sessions').get().c);
    // trigger : tout INSERT d'entry entry_id='boom' avorte → le fork de s-boom doit échouer
    db.db.exec(`CREATE TRIGGER p29_fail_boom BEFORE INSERT ON entries WHEN NEW.entry_id = 'boom' BEGIN SELECT RAISE(ABORT, 'p29 boom interdit'); END`);

    const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'web' }, [
      { name: 'vcw_sessions_fork', args: { sessionId: 's-tg', title: 'fork p29' } }, // 1 → OK
      { name: 'vcw_sessions_fork', args: { sessionId: 's-boom' } },                 // 2 → isError (tx avortée)
      { name: 'vcw_sessions_fork', args: { sessionId: 's-inconnu' } },               // 3 → introuvable
      { name: 'vcw_sessions_fork', args: { sessionId: 'bad!!' } },                   // 4 → id invalide
      { name: 'vcw_sessions_fork', args: { sessionId: 's-web', maxEntries: 1 } },    // 5 → OK, tronqué à 1 entry
    ]);

    // 1. fork OK : id parsé, titre, 2 entries copiées
    const r1 = callR(responses, 1);
    assert.equal(r1.isError, false, r1.text);
    const m = /Session forké : ([A-Za-z0-9-]{36})/.exec(r1.text);
    assert.ok(m, 'id du fork parsé: ' + r1.text);
    const forkId = m[1];
    assert.match(r1.text, /fork p29/);
    assert.match(r1.text, /2 entrée\(s\) copiée\(s\)/);

    // le fork est EN BASE : ligne sessions + entries copiées (mêmes entry_id, seq renumérotés)
    const row = db.prepare('SELECT id, title, kind, gateway, vibe_session_id, meta FROM sessions WHERE id = ?').get(forkId);
    assert.ok(row, 'session forkée insérée dans state.db');
    assert.equal(row.title, 'fork p29');
    assert.equal(row.kind, 'vibe');
    assert.equal(row.gateway, 'telegram', 'gateway copié (scoping S6 du fork conservé)');
    assert.equal(row.vibe_session_id, null, 'vibeSessionId remis à zéro');
    const meta = JSON.parse(row.meta);
    assert.equal(meta.workdir, '/tmp/w-s-tg', 'meta JSON conservée (workdir de la source)');
    const fEntries = db.prepare('SELECT seq, entry_id, role, text, data FROM entries WHERE session_id = ? ORDER BY seq').all(forkId);
    assert.equal(fEntries.length, 2, 'entries copiées dans la même tx');
    assert.deepEqual(fEntries.map((e) => e.entry_id), ['e-s-tg-1', 'e-s-tg-2'], 'entry_id conservés');
    assert.deepEqual(fEntries.map((e) => e.seq), [1, 2], 'seq renumérotés 1..n');
    assert.equal(JSON.parse(fEntries[1].data).text, 'p29marker tg ok deux', 'data JSON copiée telle quelle');

    // 2. rollback : le fork de s-boom a avorté au milieu de la tx → AUCUNE session orpheline
    const r2 = callR(responses, 2);
    assert.equal(r2.isError, true, r2.text);
    assert.match(r2.text, /fork impossible en base/);
    assert.match(r2.text, /boom/);
    const nSessionsAfter = Number(db.prepare('SELECT COUNT(*) c FROM sessions').get().c);
    assert.equal(nSessionsAfter, nSessionsBefore + 2, 'seuls les 2 forks réussis (s-tg, s-web) sont insérés — le fork boom a été rollback (pas de session orpheline)');
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) c FROM entries WHERE entry_id = 'boom' AND session_id <> 's-boom'").get().c),
      0,
      'aucune entry « boom » copiée (rollback des entries aussi)'
    );

    const r3 = callR(responses, 3);
    assert.equal(r3.isError, true);
    assert.match(r3.text, /introuvable/);
    const r4 = callR(responses, 4);
    assert.equal(r4.isError, true);
    assert.match(r4.text, /invalide/);

    // 5. maxEntries : fork tronqué aux dernières entrées
    const r5 = callR(responses, 5);
    assert.equal(r5.isError, false, r5.text);
    const forkId5 = /Session forké : ([A-Za-z0-9-]{36})/.exec(r5.text)[1];
    assert.match(r5.text, /1 entrée\(s\) copiée\(s\)/);
    const fe5 = db.prepare('SELECT entry_id FROM entries WHERE session_id = ? ORDER BY seq').all(forkId5);
    assert.deepEqual(fe5.map((e) => e.entry_id), ['e-s-web-3'], 'maxEntries=1 → seule la dernière entry est copiée');

    // read du fork via le pont (read en base) : le transcript copié est relu depuis state.db
    const rd = await mcpSession(env, { VCW_RUN_SOURCE: 'web' }, [
      { name: 'vcw_sessions_read', args: { sessionId: forkId } },
    ]);
    const rrd = callR(rd.responses, 1);
    assert.equal(rrd.isError, false, rrd.text);
    assert.match(rrd.text, /fork p29/);
    assert.match(rrd.text, /p29marker tg ok deux/);
    assert.match(rrd.text, /2 entrée\(s\) au total/);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
});

/* ==================== 3. compat vieux déploiement : state.db absent → fallback lecture seule JSON ==================== */

test('P2.9 compat — state.db ABSENT : fallback lecture seule sessions.json (warning), fork refusé, aucun JSON écrit, base non créée', async (t) => {
  const env = pontEnv(t, 'vcw-p29-fb-');
  // vieux déploiement : sessions.json seul, PAS de state.db
  const raw = JSON.stringify([
    { id: 's-old', title: 'old', kind: 'vibe', gateway: 'telegram', entries: [{ role: 'user', text: 'p29fb marker old', ts: 1 }] },
    { id: 's-old2', title: 'old2', kind: 'vibe', entries: [{ role: 'user', text: 'p29fb autre', ts: 2 }] },
  ]);
  fs.writeFileSync(path.join(env.dataDir, 'sessions.json'), raw, { mode: 0o600 });
  fs.writeFileSync(path.join(env.dataDir, 'gateway.json'), JSON.stringify({ telegram: { enabled: true, chats: { '123': { sessionId: 's-old' } } } }), { mode: 0o600 });
  assert.ok(!fs.existsSync(path.join(env.dataDir, 'state.db')), 'pas de state.db (vieux déploiement)');

  const runEnv = { VCW_RUN_SOURCE: 'gateway:telegram:123', VCW_RUN_CHAT: '123' };
  const { responses, stderr } = await mcpSession(env, runEnv, [
    { name: 'vcw_sessions_search', args: { q: 'p29fb' } },       // 1 → hit s-old seul (scoping room)
    { name: 'vcw_sessions_read', args: { sessionId: 's-old' } }, // 2 → OK depuis le JSON (fallback)
    { name: 'vcw_sessions_read', args: { sessionId: 's-old2' } },// 3 → hors périmètre
    { name: 'vcw_sessions_fork', args: { sessionId: 's-old' } }, // 4 → REFUSÉ (jamais d'écriture JSON)
  ]);

  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /p29fb marker old/, 'fallback : search lit sessions.json');
  assert.ok(!r1.text.includes('p29fb autre'), 'scoping room respecté en fallback');
  const r2 = callR(responses, 2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, /p29fb marker old/, 'fallback : read lit sessions.json');
  const r3 = callR(responses, 3);
  assert.equal(r3.isError, true);
  assert.match(r3.text, /hors du périmètre/);
  const r4 = callR(responses, 4);
  assert.equal(r4.isError, true, 'fork refusé en fallback (lecture seule, P2.9 req#3)');
  assert.match(r4.text, /state\.db/);
  assert.match(r4.text, /lecture seule|jamais/i);

  // warning au boot sur stderr + mode fallback loggué
  assert.match(stderr, /state\.db ABSENT/i, 'warning stderr : state.db absent');
  assert.match(stderr, /LECTURE SEULE/i);

  // sessions.json intact (jamais écrit) et le pont n'a PAS créé state.db
  assert.equal(fs.readFileSync(path.join(env.dataDir, 'sessions.json'), 'utf8'), raw, 'aucune écriture JSON en fallback');
  assert.ok(!fs.existsSync(path.join(env.dataDir, 'state.db')), 'le pont ne crée pas state.db en fallback');
});

/* ==================== 4. MULTI-PROCESS (B1) : fork via le pont PENDANT le streaming d'un run ACP ==================== */

// Faux binaire vibe-acp : scénario « slow » = 60 chunks agent_message_chunk (messageId m1,
// 50 car.) à 100 ms d'intervalle (~6 s de streaming) puis stopReason end_turn.
function writeAcpSlowStub(base) {
  const stub = path.join(base, 'fake-vibe-acp-slow');
  const src = `#!/usr/bin/node
const fs = require("fs");
const readline = require("readline");
if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-slow-stub 1.0\\n"); process.exit(0); }
const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };
const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const SESS = "acp-sess-p29";
const chunk = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } } });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": reply({ protocolVersion: 1 }); break;
    case "session/new": reply({ sessionId: SESS }); break;
    case "session/load": case "session/resume": case "session/close": reply({}); break;
    case "session/set_mode": case "session/set_config_option": reply({}); break;
    case "session/prompt": {
      const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      if (/scenario:slow/.test(text)) {
        let n = 0; const TOTAL = 60; const C = "z".repeat(50);
        const iv = setInterval(() => {
          n++; chunk(C); log({ sent: n });
          if (n >= TOTAL) { clearInterval(iv); reply({ stopReason: "end_turn" }); }
        }, 100);
      } else {
        reply({ stopReason: "end_turn" });
      }
      break;
    }
    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
`;
  fs.writeFileSync(stub, src, { mode: 0o755 });
  return stub;
}

function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

function makeEnv(base, extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ', port ' + port + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200 && srv.exitCode === null) return { srv, port };
      }
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 30000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port + ' (timeout 30 s)');
    }
    await sleep(150);
  }
}

async function bootServerRetry(base, extraEnv, { attempts = 8 } = {}) {
  let lastErr = null;
  const taken = new Set();
  for (let i = 0; i < attempts; i++) {
    let port = randomPort(); // plage 17000-17499 (contrat §49.1)
    while (taken.has(port)) port = randomPort();
    taken.add(port);
    try {
      return await bootServer(base, port, extraEnv);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

test('P2.9 B1 multi-process — fork via le pont PENDANT le streaming d\'un run ACP : visible via GET /api/sessions, aucune entrée perdue, aucun sessions.json', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p29-b1-')));
  t.after(() => {
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
    else console.log('TMP conservé:', base);
  });
  let srv = null;
  let db = null;
  try {
    fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
    const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
    const dataDir = path.join(base, 'data');
    const stubLog = path.join(base, 'stub.log');
    fs.writeFileSync(stubLog, '');
    const acpStub = writeAcpSlowStub(base);
    const vibeStub = writeVibeStub(base);

    // boot du VRAI serveur en fils (state.db créé par server.js), mode ACP avec le faux binaire
    const booted = await bootServerRetry(base, {
      VIBECODEWEB_VIBE_BIN: vibeStub,
      VIBECODEWEB_VIBE_MODE: 'acp',
      VIBECODEWEB_VIBE_ACP_BIN: acpStub,
      VIBECODEWEB_STUB_LOG: stubLog,
      VIBECODEWEB_RUN_TIMEOUT_SEC: '120',
    });
    srv = booted.srv;
    const api = apiFn(booted.port);

    // 2e connexion sur le state.db du serveur (WAL multi-process : lecture pendant les écritures)
    db = openStateDb(dataDir);
    t.after(() => { try { db.close(); } catch { /* ignore */ } });

    // session + run ACP qui streame ~6 s (faux vibe-acp, jamais de vrai run vibe)
    const created = await api('POST', '/api/sessions', { workdir: home });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session.id;
    const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'scenario:slow p29 b1' });
    assert.equal(send.status, 202, send.text);
    const runId = send.json.runId;
    assert.ok(runId);

    // attendre que le run streame et que des entrées soient flushées en base
    const entryIds = () => db.prepare('SELECT entry_id FROM entries WHERE session_id = ? ORDER BY seq').all(sid).map((r) => r.entry_id);
    const okStream = await waitFor(() => db.prepare('SELECT COUNT(*) c FROM entries WHERE session_id = ?').get(sid).c >= 2, 15000);
    assert.ok(okStream, 'run en cours de streaming, entrées flushées dans state.db (user + chunk cumulé)');
    const beforeIds = entryIds();
    assert.ok(beforeIds.length >= 2);
    const msgLenBefore = (() => {
      const r = db.prepare("SELECT data FROM entries WHERE session_id = ? AND entry_id LIKE 'acp-msg-%'").get(sid);
      try { return r && JSON.parse(r.data).text ? JSON.parse(r.data).text.length : 0; } catch { return 0; }
    })();

    // le run est TOUJOURS actif (streaming en cours) au moment du fork
    const sessMid = (await api('GET', `/api/sessions/${sid}`)).json.session;
    assert.ok(sessMid.activeRunId, 'run encore actif pendant le fork (vraiment pendant le streaming)');

    // le pont MCP en process fils fork la session EN COURS via state.db (WAL : tx concurrente)
    const pontEnv = { dataDir, homeDir: path.join(base, 'home'), home: base, vibeHome: path.join(base, 'vibehome') };
    const { responses, stderr } = await mcpSession(pontEnv, { VCW_RUN_SOURCE: 'web' }, [
      { name: 'vcw_sessions_fork', args: { sessionId: sid, title: 'fork-p29-b1' } }, // 1 → fork
      { name: 'vcw_sessions_search', args: { q: 'scenario:slow' } },                 // 2 → search en base pendant le run
    ]);
    assert.match(stderr, /state\.db présent/, 'le pont a ouvert la base du serveur (multi-process)');
    const r1 = callR(responses, 1);
    assert.equal(r1.isError, false, r1.text);
    const m = /Session forké : ([A-Za-z0-9-]{36})/.exec(r1.text);
    assert.ok(m, 'fork OK pendant le streaming: ' + r1.text);
    const forkId = m[1];
    const r2 = callR(responses, 2);
    assert.equal(r2.isError, false, r2.text);
    assert.match(r2.text, /scenario:slow p29 b1/, 'search en base retrouve le prompt du run en cours');

    // B1 : le fork est visible via GET /api/sessions PENDANT le run (base partagée, pas écrasé)
    const list1 = await api('GET', '/api/sessions');
    assert.ok(list1.json.sessions.some((s) => s.id === forkId), 'fork visible via /api/sessions pendant le run');
    const forkRow = db.prepare('SELECT id, title, vibe_session_id FROM sessions WHERE id = ?').get(forkId);
    assert.ok(forkRow, 'ligne du fork dans state.db');
    assert.equal(forkRow.title, 'fork-p29-b1');
    assert.equal(forkRow.vibe_session_id, null);
    const forkEntries = db.prepare('SELECT entry_id FROM entries WHERE session_id = ? ORDER BY seq').all(forkId);
    assert.ok(forkEntries.length >= 1, 'transcript copié dans le fork (même tx)');
    for (const fe of forkEntries) {
      assert.ok(beforeIds.includes(fe.entry_id), `entry du fork ${fe.entry_id} = entry du run en cours (copie fidèle)`);
    }

    // attendre la fin du run (streaming terminé, flush final)
    const done = await waitFor(async () => {
      const s = (await api('GET', `/api/sessions/${sid}`)).json.session;
      return s && !s.activeRunId;
    }, 30000);
    assert.ok(done, 'run terminé (stopReason end_turn après les 60 chunks)');

    // le run n'a perdu AUCUNE entrée : ids avant le fork ⊆ ids après la fin du run
    const afterIds = entryIds();
    for (const id0 of beforeIds) {
      assert.ok(afterIds.includes(id0), `entry ${id0} toujours présente après le fork + fin du run (aucune perte)`);
    }
    // et le streaming a bien continué après le fork (texte cumulé de l'entry msg a grandi)
    const msgRowAfter = db.prepare("SELECT data FROM entries WHERE session_id = ? AND entry_id LIKE 'acp-msg-%'").get(sid);
    const msgLenAfter = JSON.parse(msgRowAfter.data).text.length;
    assert.ok(msgLenAfter > msgLenBefore, `streaming continué après le fork (${msgLenBefore} → ${msgLenAfter} car.)`);
    assert.equal(msgLenAfter, 60 * 50, 'texte cumulé COMPLET des 60 chunks en base (flush final) — aucune entrée perdue');

    // B1 : le fork existe TOUJOURS après la fin du run — le serveur ne l'a pas écrasé
    const list2 = await api('GET', '/api/sessions');
    assert.ok(list2.json.sessions.some((s) => s.id === forkId), 'fork TOUJOURS visible via /api/sessions après le run (B1 corrigé)');
    assert.equal(Number(db.prepare('SELECT COUNT(*) c FROM sessions WHERE id = ?').get(forkId).c), 1, 'fork intact en base');
    assert.ok(Number(db.prepare('SELECT COUNT(*) c FROM entries WHERE session_id = ?').get(forkId).c) >= 1, 'entries du fork intactes');

    // read du fork via le pont (read en base, 2e process)
    const rd = await mcpSession(pontEnv, { VCW_RUN_SOURCE: 'web' }, [
      { name: 'vcw_sessions_read', args: { sessionId: forkId } },
    ]);
    const rrd = callR(rd.responses, 1);
    assert.equal(rrd.isError, false, rrd.text);
    assert.match(rrd.text, /fork-p29-b1/);
    assert.match(rrd.text, /scenario:slow p29 b1/, 'transcript du run en cours relu depuis le fork en base');

    // AUCUN sessions.json : ni le serveur ni le pont n'y ont touché (state.db = source unique)
    assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'aucun data/sessions.json (ni lu ni écrit)');
    assert.ok(fs.existsSync(path.join(dataDir, 'state.db')), 'state.db présent');
  } finally {
    if (srv) { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
  }
});
