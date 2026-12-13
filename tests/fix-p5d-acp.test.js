// tests/fix-p5d-acp.test.js — vague 5d, P5.6 partie CORE (contrat CONTRACT.md §49.4 +
// docs/AUDIT-2026-12-12.md ligne 336) : registre d'approbations interactives (server.js :
// ctx.approvals), wiring ACP (vibe-acp.js handlePermission), routes web
// GET/POST /api/sessions/:id/approvals[/:approvalId], événements SSE 'permission-request' /
// 'permission-resolved' sur /api/sessions/:id/stream, et sanitizeV9 (approvals.approvers +
// approvals.timeoutSec).
//
// Partie 1 (unitaire, pur) — sanitizeV9 :
//   - approvals.approvers : strings ^[A-Za-z0-9_.-]{1,64}$, max 50, dédoublonnés (ordre
//     conservé), invalides rejetés ; approvals.timeoutSec : int 30..3600 (hors bornes rejeté,
//     non-entier rejeté) ; approvals non-objet ignoré ; junk rejeté.
//
// Partie 2 (pont ACP RÉEL in-process + faux binaire vibe-acp JSON-RPC qui émet
//   session/request_permission et loggue la réponse) :
//   - registre stub présent + décision 'allow_once' → réponse selected optionId 'allow_once'
//     (littéral), payload room mappé depuis gateway.json ({platform, chatId}), source,
//     sessionId, runId, toolTitle transmis à request() ; AUCUNE entrée permission_denied ;
//   - décision 'cancelled' → réponse cancelled + entrée permission_denied persistée ;
//   - SANS ctx.approvals (pont autonome) → cancelled + permission_denied (F2 inchangé) ;
//   - policy 'auto-approve' + option cohérente → selected SANS registre (F2 préservé) ;
//     option incohérente (kind 'allow_always') → cancelled même en auto-approve (F2b).
//
// Partie 3 (boot du VRAI server.js en process group ×2 + faux vibe-acp, ports aléatoires
//   17000–17499 + retry, TMPDIR isolé, kill du process group en after) :
//   serveur A (timeout par défaut 300 s) :
//   (1) message 'P5D-ASK' → événement SSE 'permission-request' reçu sur le stream +
//       GET /api/sessions/:id/approvals liste la demande (id/sessionId/runId/source/room) ;
//   (2) POST approve → 200 + réponse ACP selected 'allow_once' (log du mock) + SSE
//       'permission-resolved' (decision 'allow_once', by 'web') + liste vidée + audit.log
//       SANS contenu (jamais le toolTitle) ;
//   (3) POST deny → cancelled + entrée permission_denied persistée dans la session ;
//   (5) double decide → 409, id inconnu → 404, decision invalide → 400, sans auth → 401,
//       sans X-Requested-With → 403 ;
//   (6) session approvalPolicy 'auto-approve' → selected sans aucune demande enregistrée
//       (GET approvals vide), et option incohérente → cancelled (F2b) ;
//   serveur B (settings.json pré-seeded v9.approvals.timeoutSec = 1) :
//   (4) demande → timeout 1 s → décision automatique 'cancelled' (by 'timeout'), SSE
//       'permission-resolved' émis, réponse ACP cancelled.
//
// Contrat §49.1/§49.4 : TMPDIR isolé (fs.mkdtempSync), token unique à ce fichier ('P5D…'),
// ports aléatoires 17000–17499 + retry, processus fils tués en after()/finally (serveur en
// process group, kill(-pid)), JAMAIS de vrai run vibe (faux binaires uniquement), aucune donnée
// réelle. Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p5d-acp.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeV9,
  RE_V9_APPROVER,
  V9_APPROVERS_MAX,
  V9_APPROVALS_TIMEOUT_MIN,
  V9_APPROVALS_TIMEOUT_MAX,
} from '../src/core/runopts.js';
import { createAcpBridge } from '../src/core/vibe-acp.js';
import { createStore } from '../src/core/store.js';
import { openStateDb } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = '/usr/bin/node';
const TOKEN = 'P5D' + 'D'.repeat(29); // token unique à ce fichier de test (32 car.)

/* ---------- helpers ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, ms, what) {
  const t0 = Date.now();
  for (;;) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout: ' + what);
    await sleep(100);
  }
}

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function tmpBase(t, prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
    else console.log('TMP conservé:', base);
  });
  return base;
}

const silentLogger = () => {
  const warns = [];
  return { warns, info() {}, warn(...a) { warns.push(a.join(' ')); }, error() {} };
};

const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/* ==================== Partie 1 — unitaire (pur) : sanitizeV9 approvals ==================== */

test('P5.6 unit — sanitizeV9 : approvals.approvers (regex, max 50, dédoublonné) + timeoutSec (int 30..3600)', () => {
  assert.equal(sanitizeV9(null), null);
  assert.deepEqual(sanitizeV9({ approvals: 'x' }), {});
  assert.deepEqual(sanitizeV9({ approvals: { approvers: 'x', timeoutSec: 'x' } }), {});
  assert.deepEqual(sanitizeV9({ approvals: {} }), {});
  // approvers valides + dédoublonnage (ordre conservé) + invalides rejetés
  const big = Array.from({ length: 80 }, (_, i) => 'user.' + i); // 80 > max 50
  const out = sanitizeV9({
    approvals: {
      approvers: ['alice', 'bob-1', 'alice', 'bad id!', 'x'.repeat(65), 42, null, 'bob-1', ...big],
      timeoutSec: 120,
    },
    junk: 'drop me',
  });
  assert.deepEqual(out, {
    approvals: {
      approvers: ['alice', 'bob-1', ...big.slice(0, V9_APPROVERS_MAX - 2)], // 50 max, dédoublonnés
      timeoutSec: 120,
    },
  });
  assert.equal(out.approvals.approvers.length, V9_APPROVERS_MAX);
  assert.equal(new Set(out.approvals.approvers).size, V9_APPROVERS_MAX, 'dédoublonné');
  assert.ok(out.approvals.approvers.every((a) => RE_V9_APPROVER.test(a)));
  // timeoutSec : bornes 30..3600, entier strict
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: 30 } }), { approvals: { timeoutSec: 30 } });
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: 3600 } }), { approvals: { timeoutSec: 3600 } });
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: 29 } }), {}); // sous la borne → rejeté
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: 3601 } }), {}); // au-delà → rejeté
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: 30.5 } }), {}); // non entier → rejeté
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: '60' } }), {}); // string → rejetée
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: Number.NaN } }), {});
  // approvers seul / timeoutSec seul / les deux absents
  assert.deepEqual(sanitizeV9({ approvals: { approvers: ['a'] } }), { approvals: { approvers: ['a'] } });
  assert.deepEqual(sanitizeV9({ approvals: { timeoutSec: 300 } }), { approvals: { timeoutSec: 300 } });
  assert.deepEqual(sanitizeV9({ approvals: { approvers: [], timeoutSec: 10 } }), {}); // vide + hors bornes
  // les autres clés v9 restent intactes
  const both = sanitizeV9({ injectSoul: true, approvals: { approvers: ['u1'], timeoutSec: 60 } });
  assert.deepEqual(both, { injectSoul: true, approvals: { approvers: ['u1'], timeoutSec: 60 } });
});

/* ==================== Faux binaire vibe-acp (JSON-RPC stdio) ==================== */

// --version OK ; sinon boucle JSON-RPC. Sur un prompt contenant P5D-ASK / P5D-AUTO /
// P5D-BADOPT, émet une requête session/request_permission (id 9001) et ATTEND la réponse
// du serveur : la réponse ACP reçue est logguée ({permReply}) puis le prompt est répondu
// (stopReason end_turn). P5D-BADOPT envoie une option « allow » INCOHÉRENTE
// (optionId 'allow_once' mais kind 'allow_always') pour tester F2b.
function writeAcpStub(base, logFile) {
  const stub = path.join(base, 'fake-vibe-acp-p5d-' + path.basename(logFile, '.log'));
  fs.writeFileSync(
    stub,
    [
      '#!/usr/bin/node',
      'const fs = require("node:fs");',
      'const readline = require("node:readline");',
      `const LOG = ${JSON.stringify(logFile)};`,
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-p5d-stub 1.0\\n"); process.exit(0); }',
      'const log = (o) => { try { fs.appendFileSync(LOG, JSON.stringify(o) + "\\n"); } catch {} };',
      'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("close", () => process.exit(0));',
      'const SESS = "acp-sess-p5d";',
      'let pendingPrompt = null;',
      'rl.on("line", (line) => {',
      '  let msg; try { msg = JSON.parse(line); } catch { return; }',
      '  if (msg.id === 9001 && (msg.result !== undefined || msg.error !== undefined)) {',
      '    log({ permReply: msg.result !== undefined ? msg.result : { error: msg.error } });',
      '    if (pendingPrompt) { const p = pendingPrompt; pendingPrompt = null; send({ jsonrpc: "2.0", id: p, result: { stopReason: "end_turn" } }); }',
      '    return;',
      '  }',
      '  if (msg.id === undefined) return; // notification entrante : ignorée',
      '  log({ method: msg.method, params: msg.params });',
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
      '  switch (msg.method) {',
      '    case "initialize": reply({ protocolVersion: 1 }); break;',
      '    case "session/new": reply({ sessionId: SESS }); break;',
      '    case "session/load": case "session/resume": case "session/close": reply({}); break;',
      '    case "session/set_mode": case "session/set_config_option": reply({}); break;',
      '    case "session/prompt": {',
      '      const text = ((msg.params.prompt || []).map((b) => (b && b.text) || "").join(" "));',
      '      if (text.includes("P5D-ASK") || text.includes("P5D-AUTO") || text.includes("P5D-BADOPT")) {',
      '        pendingPrompt = msg.id;',
      '        const bad = text.includes("P5D-BADOPT");',
      '        send({',
      '          jsonrpc: "2.0", id: 9001, method: "session/request_permission",',
      '          params: {',
      '            sessionId: SESS,',
      '            toolCall: { toolCallId: "tc-p5d-1", title: "Exécuter une commande p5d" },',
      '            options: bad',
      '              ? [{ optionId: "allow_once", kind: "allow_always", label: "Toujours autoriser" }]',
      '              : [',
      '                  { optionId: "allow_once", kind: "allow_once", label: "Approuver une fois" },',
      '                  { optionId: "cancel", kind: "cancel", label: "Refuser" },',
      '                ],',
      '          },',
      '        });',
      '      } else {',
      '        reply({ stopReason: "end_turn" });',
      '      }',
      '      break;',
      '    }',
      '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });',
      '  }',
      '});',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  return stub;
}

// faux binaire vibe (getVersion headless) — jamais de vrai run
function writeFakeVibeBoot(base, tag) {
  const p = path.join(base, 'fake-vibe-p5d-' + tag);
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9-p5d\\n"); process.exit(0); }\nprocess.exit(0);\n',
    { mode: 0o755 }
  );
  return p;
}

/* ---------- registre d'approbations stub (partie 2, in-process) ---------- */
function approvalsStub(decision) {
  const requests = [];
  const handlers = [];
  return {
    requests,
    onRequest: (fn) => { if (typeof fn === 'function') handlers.push(fn); },
    emit: () => {},
    listPending: () => requests.map((r) => ({ ...r })),
    get: (id) => requests.find((r) => r && r.id === id),
    request: (payload) => {
      requests.push(payload);
      for (const h of handlers) { try { h({ ...payload }); } catch { /* ignore */ } }
      return new Promise((resolve) => setTimeout(() => resolve(decision), 30));
    },
    decide: () => true,
  };
}

/* ==================== Partie 2 — pont ACP réel in-process + faux vibe-acp ==================== */

function mkBridge(t, base, tag, { approvals, sessionFields = {}, gatewayJson = null } = {}) {
  const home = path.join(base, 'home-p5d-' + tag);
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data-p5d-' + tag);
  fs.mkdirSync(dataDir, { recursive: true });
  if (gatewayJson) fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify(gatewayJson), { mode: 0o600 });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  const stubLog = path.join(base, 'acp-p5d-' + tag + '.log');
  const stub = writeAcpStub(base, stubLog);
  const vibeStub = writeFakeVibeBoot(base, tag);
  const logger = silentLogger();
  const events = [];
  const sse = { broadcast(sid, ev, payload) { events.push({ sid, ev, payload }); } };
  const audits = [];
  const audit = (ip, action, target, detail) => audits.push({ action, target, detail });
  const config = {
    acpBin: stub, vibeBin: vibeStub, allowedDirs: [homeReal], homeDir: homeReal,
    dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 60,
    defaultApproval: 'smart-approve', vibeMode: 'acp',
  };
  let resolveDone = null;
  const bridge = createAcpBridge({
    config, store, logger, sse, audit, approvals,
    emit: (s, state) => { if (resolveDone) resolveDone({ state }); },
  });
  const sid = 'sess-p5d-' + tag;
  store.insertSession({
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'p5d ' + tag, kind: 'vibe', workdir: homeReal, entries: [], ...sessionFields,
  });
  return {
    stubLog, events, audits, store, sid,
    async run(text) {
      resolveDone = null;
      const p = new Promise((r) => { resolveDone = r; });
      const session = store.getSession(sid);
      const runId = bridge.startRun(session, text, {});
      assert.ok(runId);
      const { state } = await withTimeout(p, 30000, 'run ACP p5d ' + tag);
      return { runId, state };
    },
  };
}

const permReplies = (stubLog, from = 0) => readLog(stubLog).slice(from).filter((l) => l && l.permReply !== undefined);

test('P5.6 ACP — registre présent + décision allow_once → selected (littéral allow_once), payload room/source/sessionId/runId transmis, aucune entrée permission_denied', async (t) => {
  const base = tmpBase(t, 'vcw-p5d-allow-');
  const approvals = approvalsStub('allow_once');
  const h = mkBridge(t, base, 'allow', {
    approvals,
    gatewayJson: { telegram: { chats: { 778899: { sessionId: 'sess-p5d-allow' } } } },
  });
  let sawOnRequest = null;
  approvals.onRequest((a) => { sawOnRequest = a; });
  const mark = readLog(h.stubLog).length;
  const { state } = await h.run('P5D-ASK allow p5d');
  assert.equal(state, 'done');
  // la réponse ACP reçue par le mock = selected optionId 'allow_once' (littéral)
  const reps = permReplies(h.stubLog, mark);
  assert.equal(reps.length, 1, 'une seule réponse de permission : ' + JSON.stringify(reps));
  assert.deepEqual(reps[0].permReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  // payload transmis au registre : id uuid, sessionId, runId, toolTitle, options, source, room
  assert.equal(approvals.requests.length, 1);
  const p = approvals.requests[0];
  assert.ok(/^[0-9a-f-]{36}$/.test(p.id), 'id uuid : ' + p.id);
  assert.equal(p.sessionId, h.sid);
  assert.ok(p.runId && p.runId.length > 0);
  assert.ok(String(p.toolTitle).includes('commande p5d'), 'toolTitle transmis : ' + p.toolTitle);
  assert.equal(p.options.length, 2);
  assert.equal(p.source, 'web');
  assert.deepEqual(p.room, { platform: 'telegram', chatId: '778899' }, 'room mappé depuis gateway.json');
  assert.ok(sawOnRequest && sawOnRequest.id === p.id, 'onRequest appelé avec la demande');
  // aucune entrée permission_denied
  assert.ok(!h.store.getEntries(h.sid).some((e) => e && e.detail && e.detail.kind === 'permission_denied'), 'pas de permission_denied après un allow');
});

test('P5.6 ACP — décision cancelled → réponse cancelled + entrée permission_denied persistée', async (t) => {
  const base = tmpBase(t, 'vcw-p5d-deny-');
  const h = mkBridge(t, base, 'deny', { approvals: approvalsStub('cancelled') });
  const mark = readLog(h.stubLog).length;
  const { state } = await h.run('P5D-ASK deny p5d');
  assert.equal(state, 'done');
  const reps = permReplies(h.stubLog, mark);
  assert.deepEqual(reps[0].permReply, { outcome: { outcome: 'cancelled' } });
  const denied = h.store.getEntries(h.sid).filter((e) => e && e.detail && e.detail.kind === 'permission_denied');
  assert.equal(denied.length, 1, 'entrée permission_denied persistée : ' + JSON.stringify(denied));
  assert.equal(denied[0].type, 'effect');
  assert.ok(String(denied[0].id).startsWith('acp-perm-'), 'id stable acp-perm-<runId>-<seq> : ' + denied[0].id);
});

test('P5.6 ACP — SANS ctx.approvals (pont autonome) → cancelled + permission_denied (F2 inchangé)', async (t) => {
  const base = tmpBase(t, 'vcw-p5d-nof2-');
  const h = mkBridge(t, base, 'nof2', {}); // pas d'approvals
  const mark = readLog(h.stubLog).length;
  const { state } = await h.run('P5D-ASK autonome p5d');
  assert.equal(state, 'done');
  const reps = permReplies(h.stubLog, mark);
  assert.deepEqual(reps[0].permReply, { outcome: { outcome: 'cancelled' } }, 'F2 : cancelled sans registre');
  const denied = h.store.getEntries(h.sid).filter((e) => e && e.detail && e.detail.kind === 'permission_denied');
  assert.equal(denied.length, 1, 'permission_denied persistée (F2)');
});

test('P5.6 ACP — policy auto-approve + option cohérente → selected SANS registre (F2 préservé) ; option incohérente (kind allow_always) → cancelled (F2b)', async (t) => {
  const base = tmpBase(t, 'vcw-p5d-auto-');
  const h = mkBridge(t, base, 'auto', { sessionFields: { approvalPolicy: 'auto-approve' } }); // pas d'approvals
  // (a) option cohérente → selected allow_once, aucune entrée refusée
  let mark = readLog(h.stubLog).length;
  let r = await h.run('P5D-AUTO p5d');
  assert.equal(r.state, 'done');
  let reps = permReplies(h.stubLog, mark);
  assert.deepEqual(reps[0].permReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } }, 'auto-approve : selected littéral allow_once sans registre');
  assert.ok(!h.store.getEntries(h.sid).some((e) => e && e.detail && e.detail.kind === 'permission_denied'));
  // (b) option incohérente → cancelled même en auto-approve (F2b/S2c)
  mark = readLog(h.stubLog).length;
  r = await h.run('P5D-BADOPT p5d');
  assert.equal(r.state, 'done');
  reps = permReplies(h.stubLog, mark);
  assert.deepEqual(reps[0].permReply, { outcome: { outcome: 'cancelled' } }, 'option incohérente jamais acceptée (F2b)');
  const denied = h.store.getEntries(h.sid).filter((e) => e && e.detail && e.detail.kind === 'permission_denied');
  assert.equal(denied.length, 1, 'permission_denied persistée pour l\'option incohérente');
});

/* ==================== Partie 3 — boot du VRAI server.js (×2) + faux vibe-acp ==================== */

function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // process group → kill(-pid) en after
  });
  const logFile = path.join(base, `server-p5d-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}, port ${port}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // sonde d'ownership : /api/meta avec NOTRE token → c'est bien notre serveur
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile };
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 20000) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`boot timeout port ${port}`);
    }
    await sleep(150);
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await bootServerOnce(base, env, randomPort());
    } catch (e) {
      lastErr = e; // EADDRINUSE → nouveau port aléatoire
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

// Ouvre le stream SSE /api/sessions/:id/stream (auth Bearer) et expose waitEvent(ev, ms, minCount)
async function openStream(port, sid) {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/stream`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200, 'stream SSE ouvert');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  let pumping = true;
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let ev = 'message';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data.startsWith('{')) {
            try { events.push({ ev, data: JSON.parse(data) }); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* stream fermé */ }
    pumping = false;
  })();
  return {
    events,
    get closed() { return !pumping; },
    async waitEvent(ev, ms, minCount = 1) {
      const t0 = Date.now();
      for (;;) {
        const list = events.filter((e) => e.ev === ev);
        if (list.length >= minCount) return list[list.length - 1];
        if (Date.now() - t0 > ms) throw new Error(`SSE timeout event '${ev}' (minCount=${minCount}, reçu=${list.length}) — events: ` + JSON.stringify(events.map((e) => e.ev)));
        await sleep(80);
      }
    },
    close() { reader.cancel().catch(() => {}); },
  };
}

let base, homeReal, acpLogA, acpLogB, serverA, serverB, portA, portB, apiA, apiB;

test.before(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5d-')));
  const vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeReal = fs.realpathSync(path.join(base, 'home'));
  // serveur A : settings vides (timeout par défaut 300 s)
  fs.mkdirSync(path.join(base, 'dataA'), { recursive: true });
  fs.writeFileSync(path.join(base, 'dataA', 'settings.json'), JSON.stringify({}), { mode: 0o600 });
  // serveur B : settings pré-seeded avec v9.approvals.timeoutSec = 1 (lu brut au boot,
  // la lecture du registre est défensive 1..3600 ; la persistance borne à 30..3600)
  fs.mkdirSync(path.join(base, 'dataB'), { recursive: true });
  fs.writeFileSync(
    path.join(base, 'dataB', 'settings.json'),
    JSON.stringify({ v9: { approvals: { timeoutSec: 1, approvers: ['tguser42'] } } }),
    { mode: 0o600 }
  );
  acpLogA = path.join(base, 'acp-p5d-bootA.log');
  acpLogB = path.join(base, 'acp-p5d-bootB.log');
  const acpStubA = writeAcpStub(base, acpLogA);
  const acpStubB = writeAcpStub(base, acpLogB);
  const fakeVibeA = writeFakeVibeBoot(base, 'A');
  const fakeVibeB = writeFakeVibeBoot(base, 'B');
  const mkEnv = (dataDir, acpStub, fakeVibe) => ({
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: dataDir,
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_ACP_BIN: acpStub,
    VIBECODEWEB_VIBE_MODE: 'acp', // pont ACP forcé (faux vibe-acp)
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_PAIRING: '0',
  });
  const bootedA = await bootServerRetry(base, mkEnv(path.join(base, 'dataA'), acpStubA, fakeVibeA));
  serverA = bootedA.srv;
  portA = bootedA.port;
  apiA = apiFn(portA);
  const bootedB = await bootServerRetry(base, mkEnv(path.join(base, 'dataB'), acpStubB, fakeVibeB));
  serverB = bootedB.srv;
  portB = bootedB.port;
  apiB = apiFn(portB);
});

test.after(() => {
  // tue tout le process group des serveurs (serveur + fils vibe-acp fantômes) — kill en after
  for (const srv of [serverA, serverB]) {
    try { if (srv) process.kill(-srv.pid, 'SIGKILL'); } catch { try { if (srv) srv.kill('SIGKILL'); } catch { /* ignore */ } }
  }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

async function newSession(api, extra = {}) {
  const create = await api('POST', '/api/sessions', { workdir: homeReal, ...extra });
  assert.equal(create.status, 201, create.text);
  return create.json.session.id;
}

async function waitRunDone(api, sid, ms = 20000) {
  await waitFor(async () => {
    const d = await api('GET', `/api/sessions/${sid}`);
    return d.status === 200 && d.json.session.activeRunId == null;
  }, ms, `run terminé (session ${sid})`);
}

test('P5.6 boot A — (1) demande → SSE permission-request + GET approvals la liste ; (2) POST approve → selected allow_once + SSE permission-resolved + audit sans contenu', { timeout: 90000 }, async (t) => {
  const sid = await newSession(apiA);
  const stream = await openStream(portA, sid);
  t.after(() => stream.close());
  await stream.waitEvent('hello', 5000);

  // (1) message → demande de permission → événement SSE 'permission-request'
  const msg = await apiA('POST', `/api/sessions/${sid}/messages`, { text: 'P5D-ASK uno p5d' });
  assert.equal(msg.status, 202, msg.text);
  assert.ok(msg.json.runId);
  const reqEv = await stream.waitEvent('permission-request', 15000, 1);
  assert.equal(reqEv.data.sessionId, sid);
  assert.equal(reqEv.data.runId, msg.json.runId);
  assert.equal(reqEv.data.source, 'web');
  assert.ok(/^[0-9a-f-]{36}$/.test(reqEv.data.id), 'id uuid : ' + reqEv.data.id);
  assert.ok(String(reqEv.data.toolTitle).includes('commande p5d'));
  assert.equal(reqEv.data.options.length, 2);
  assert.equal(reqEv.data.room, null, 'session web → pas de room gateway');
  assert.equal(reqEv.data.decided, false);

  // GET /api/sessions/:id/approvals liste la demande en attente
  const list = await apiA('GET', `/api/sessions/${sid}/approvals`);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.approvals.length, 1);
  assert.equal(list.json.approvals[0].id, reqEv.data.id);
  assert.equal(list.json.approvals[0].sessionId, sid);

  // (2) POST approve → 200 + réponse ACP selected 'allow_once' + SSE permission-resolved
  const mark = readLog(acpLogA).length;
  const post = await apiA('POST', `/api/sessions/${sid}/approvals/${reqEv.data.id}`, { decision: 'allow_once' });
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.ok, true);
  const resEv = await stream.waitEvent('permission-resolved', 10000, 1);
  assert.equal(resEv.data.id, reqEv.data.id);
  assert.equal(resEv.data.sessionId, sid);
  assert.equal(resEv.data.decision, 'allow_once');
  assert.equal(resEv.data.by, 'web');
  // le mock ACP a bien reçu selected optionId 'allow_once' (littéral)
  await waitFor(() => {
    const reps = permReplies(acpLogA, mark);
    return reps.some((l) => l.permReply && l.permReply.outcome && l.permReply.outcome.outcome === 'selected' && l.permReply.outcome.optionId === 'allow_once');
  }, 10000, 'réponse ACP selected allow_once (log du mock)');
  // la liste est vidée après décision
  await waitFor(async () => {
    const l = await apiA('GET', `/api/sessions/${sid}/approvals`);
    return l.status === 200 && l.json.approvals.length === 0;
  }, 5000, 'liste des approbations vidée après décision');
  await waitRunDone(apiA, sid);
  // aucune entrée permission_denied après un allow
  const det = await apiA('GET', `/api/sessions/${sid}`);
  assert.ok(!det.json.session.entries.some((e) => e && e.detail && e.detail.kind === 'permission_denied'), 'pas de permission_denied après allow');

  // audit SANS contenu : approval.request / approval.decide présents (ids), jamais le toolTitle
  const auditLog = fs.readFileSync(path.join(base, 'dataA', 'audit.log'), 'utf8');
  assert.ok(auditLog.includes('approval.request'), 'audit approval.request présent');
  assert.ok(auditLog.includes('approval.decide'), 'audit approval.decide présent');
  assert.ok(auditLog.includes(reqEv.data.id), 'audit contient l\'id de la demande');
  assert.ok(!auditLog.includes('commande p5d'), 'JAMAIS le toolTitle dans l\'audit : ' + auditLog.slice(-500));
  assert.ok(!auditLog.includes('Approuver une fois'), 'JAMAIS les options dans l\'audit');
});

test('P5.6 boot A — (3) POST deny → cancelled + entrée permission_denied persistée', { timeout: 90000 }, async (t) => {
  const sid = await newSession(apiA);
  const stream = await openStream(portA, sid);
  t.after(() => stream.close());
  await stream.waitEvent('hello', 5000);
  const msg = await apiA('POST', `/api/sessions/${sid}/messages`, { text: 'P5D-ASK dos p5d' });
  assert.equal(msg.status, 202, msg.text);
  const reqEv = await stream.waitEvent('permission-request', 15000, 1);
  const mark = readLog(acpLogA).length;
  const deny = await apiA('POST', `/api/sessions/${sid}/approvals/${reqEv.data.id}`, { decision: 'cancelled' });
  assert.equal(deny.status, 200, deny.text);
  const resEv = await stream.waitEvent('permission-resolved', 10000, 1);
  assert.equal(resEv.data.decision, 'cancelled');
  await waitFor(() => {
    const reps = permReplies(acpLogA, mark);
    return reps.some((l) => l.permReply && l.permReply.outcome && l.permReply.outcome.outcome === 'cancelled');
  }, 10000, 'réponse ACP cancelled (log du mock)');
  await waitRunDone(apiA, sid);
  // entrée permission_denied persistée dans la session
  const det = await apiA('GET', `/api/sessions/${sid}`);
  const denied = det.json.session.entries.filter((e) => e && e.detail && e.detail.kind === 'permission_denied');
  assert.equal(denied.length, 1, 'permission_denied persistée : ' + JSON.stringify(det.json.session.entries.map((e) => e && e.id)));
  assert.ok(String(denied[0].id).startsWith('acp-perm-' + msg.json.runId), 'id acp-perm-<runId>-… : ' + denied[0].id);
});

test('P5.6 boot A — (5) double decide → 409, id inconnu → 404, decision invalide → 400, sans auth → 401, sans X-Requested-With → 403 ; GET approvals session inconnue → 404', { timeout: 90000 }, async (t) => {
  const sid = await newSession(apiA);
  const stream = await openStream(portA, sid);
  t.after(() => stream.close());
  await stream.waitEvent('hello', 5000);
  const msg = await apiA('POST', `/api/sessions/${sid}/messages`, { text: 'P5D-ASK tres p5d' });
  assert.equal(msg.status, 202, msg.text);
  const reqEv = await stream.waitEvent('permission-request', 15000, 1);
  const id = reqEv.data.id;
  const url = `/api/sessions/${sid}/approvals/${id}`;
  // decision invalide → 400 (validée avant existence/décision)
  const badDec = await apiA('POST', url, { decision: 'yes' });
  assert.equal(badDec.status, 400, badDec.text);
  const badDec2 = await apiA('POST', url, {});
  assert.equal(badDec2.status, 400, badDec2.text);
  // id inconnu → 404
  const unknown = await apiA('POST', `/api/sessions/${sid}/approvals/${crypto.randomUUID()}`, { decision: 'allow_once' });
  assert.equal(unknown.status, 404, unknown.text);
  // approbation d'une AUTRE session → 404 (l'id existe mais n'appartient pas à la session)
  const sid2 = await newSession(apiA);
  const cross = await apiA('POST', `/api/sessions/${sid2}/approvals/${id}`, { decision: 'allow_once' });
  assert.equal(cross.status, 404, cross.text);
  // sans auth → 401 (auth AVANT lecture du corps)
  const noAuth = await fetch(`http://127.0.0.1:${portA}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vibecodeweb' },
    body: JSON.stringify({ decision: 'allow_once' }),
  });
  assert.equal(noAuth.status, 401);
  // sans X-Requested-With → 403 (CSRF)
  const noCsrf = await fetch(`http://127.0.0.1:${portA}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ decision: 'allow_once' }),
  });
  assert.equal(noCsrf.status, 403);
  // première décision valide → 200
  const ok1 = await apiA('POST', url, { decision: 'allow_once' });
  assert.equal(ok1.status, 200, ok1.text);
  // double decide → 409
  const again = await apiA('POST', url, { decision: 'cancelled' });
  assert.equal(again.status, 409, again.text);
  const again2 = await apiA('POST', url, { decision: 'allow_once' });
  assert.equal(again2.status, 409, again2.text);
  // GET approvals sur session inconnue → 404
  const noSess = await apiA('GET', `/api/sessions/${'z'.repeat(32)}/approvals`);
  assert.equal(noSess.status, 404, noSess.text);
  await waitRunDone(apiA, sid);
  await waitRunDone(apiA, sid2).catch(() => {}); // sid2 n'a pas de run
});

test('P5.6 boot A — (6) policy auto-approve → selected SANS registre (GET approvals vide, aucun événement permission-request)', { timeout: 90000 }, async (t) => {
  const sid = await newSession(apiA, { approvalPolicy: 'auto-approve' });
  const stream = await openStream(portA, sid);
  t.after(() => stream.close());
  await stream.waitEvent('hello', 5000);
  const mark = readLog(acpLogA).length;
  const msg = await apiA('POST', `/api/sessions/${sid}/messages`, { text: 'P5D-AUTO p5d' });
  assert.equal(msg.status, 202, msg.text);
  // aucune demande enregistrée côté registre (auto-approve = F2, pas d'appel au registre)
  const listDuring = await apiA('GET', `/api/sessions/${sid}/approvals`);
  assert.equal(listDuring.status, 200);
  assert.equal(listDuring.json.approvals.length, 0, 'auto-approve : aucune demande en attente (F2 préservé)');
  await waitFor(() => {
    const reps = permReplies(acpLogA, mark);
    return reps.some((l) => l.permReply && l.permReply.outcome && l.permReply.outcome.outcome === 'selected' && l.permReply.outcome.optionId === 'allow_once');
  }, 15000, 'auto-approve : selected allow_once sans registre');
  await waitRunDone(apiA, sid);
  const det = await apiA('GET', `/api/sessions/${sid}`);
  assert.ok(!det.json.session.entries.some((e) => e && e.detail && e.detail.kind === 'permission_denied'));
  // aucun événement permission-request sur le stream (le registre n'a jamais été appelé)
  assert.equal(stream.events.filter((e) => e.ev === 'permission-request').length, 0, 'pas d\'événement permission-request en auto-approve');
  // NB : le cas « option incohérente (kind allow_always) → jamais selected » (F2b/S2c) est
  // couvert en partie 2 (pont sans registre) ; avec le registre installé, une option
  // incohérente en auto-approve part à l'approbation interactive (contrat P5.6 « sinon »).
});

test('P5.6 boot B — (4) timeout (settings v9.approvals.timeoutSec=1) → cancelled automatique (by timeout) + SSE permission-resolved + réponse ACP cancelled', { timeout: 90000 }, async (t) => {
  const sid = await newSession(apiB);
  const stream = await openStream(portB, sid);
  t.after(() => stream.close());
  await stream.waitEvent('hello', 5000);
  const mark = readLog(acpLogB).length;
  const msg = await apiB('POST', `/api/sessions/${sid}/messages`, { text: 'P5D-ASK timeout p5d' });
  assert.equal(msg.status, 202, msg.text);
  const reqEv = await stream.waitEvent('permission-request', 15000, 1);
  assert.equal(reqEv.data.sessionId, sid);
  // la demande reste listée avant le timeout
  const list = await apiB('GET', `/api/sessions/${sid}/approvals`);
  assert.equal(list.json.approvals.length, 1);
  // timeout 1 s → décision automatique 'cancelled' + événement permission-resolved (by 'timeout')
  const resEv = await stream.waitEvent('permission-resolved', 15000, 1);
  assert.equal(resEv.data.id, reqEv.data.id);
  assert.equal(resEv.data.decision, 'cancelled', 'timeout → cancelled (fail-closed)');
  assert.equal(resEv.data.by, 'timeout');
  await waitFor(() => {
    const reps = permReplies(acpLogB, mark);
    return reps.some((l) => l.permReply && l.permReply.outcome && l.permReply.outcome.outcome === 'cancelled');
  }, 10000, 'réponse ACP cancelled après timeout (log du mock)');
  // plus rien en attente
  await waitFor(async () => {
    const l = await apiB('GET', `/api/sessions/${sid}/approvals`);
    return l.status === 200 && l.json.approvals.length === 0;
  }, 5000, 'liste vidée après timeout');
  await waitRunDone(apiB, sid);
  // entrée permission_denied persistée (chemin F2 sur cancelled)
  const det = await apiB('GET', `/api/sessions/${sid}`);
  assert.ok(det.json.session.entries.some((e) => e && e.detail && e.detail.kind === 'permission_denied'), 'permission_denied après timeout');
  // audit du timeout sans contenu
  const auditLog = fs.readFileSync(path.join(base, 'dataB', 'audit.log'), 'utf8');
  assert.ok(auditLog.includes('approval.timeout'), 'audit approval.timeout présent');
  assert.ok(!auditLog.includes('commande p5d'), 'audit sans toolTitle (serveur B)');
});
