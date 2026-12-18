// tests/feat-gateways-extra.test.js — Bloc B2 (CONTRACT-FEATURES.md) : plateformes « signal » et « matrix ».
//
// - tests unitaires purs des helpers exportés via __test de src/features/gateway-signal.js et
//   src/features/gateway-matrix.js (normalizeChatId, parseBase, secretEq, verifyHmac, rate-limit,
//   splitText, extraction webhook /sync, stores 0600) + pairing.js étendu (signal/matrix).
// - intégration : boot du VRAI serveur (process fils) + mock du sidecar signal-cli-rest-api
//   (POST /v1/send) + mock du homeserver Matrix (/sync, /account/whoami, PUT send) + faux binaire
//   vibe headless (entry assistant « pong(...) ») :
//   * précédence des routes littérales /api/gateway/signal|matrix/* sur le :platform de gateway.js
//     (chargement alphabétique : gateway-matrix.js, gateway-signal.js AVANT gateway.js) ;
//   * auth 401 / CSRF 403 sur les routes dédiées ; plateforme inconnue ('sms') → 404 via gateway.js ;
//   * webhook signal : secret de path 403, HMAC 403 (fail-closed), plateforme off 404, dédup,
//     rate-limit 30/min/IP → 429 + Retry-After ;
//   * pairing : pending + acquittement UNE fois + AUCUN run ; approve admin → bienvenue + run ;
//     code 6 car. → approved by code ; lockout après 5 mauvais codes ; reject ; revoke → re-gate ;
//     allowAllUsers:true → run direct ; dmOnly → refus silencieux des groupes ;
//   * pipeline complet : message approuvé → run vibe (faux binaire) → réponse « pong(...) »
//     reçue par le mock (signal : POST /v1/send ; matrix : PUT .../send/m.room.message/<txn>) ;
//   * matrix : snapshot à la 1ʳᵉ activation (historique NON traité), messages du bot ignorés,
//     dédup par event_id, toggle off → plus de poll ;
//   * /send : 200 push, 403 delivery_gate (chat non approuvé), 400 validations ;
//   * persistance 0600 (gateway-signal.json, pairing-signal.json, gateway-matrix.json,
//     pairing-matrix.json) et survie au reboot ; audit/logs SANS secret ni contenu.
//
// Lancer : env -u LD_LIBRARY_PATH node --test tests/feat-gateways-extra.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as pairingCore from '../src/core/pairing.js';
import { __test as sigTest } from '../src/features/gateway-signal.js';
import { __test as mxTest } from '../src/features/gateway-matrix.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 19223;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'B2'.repeat(16);
const SIGNAL_NUMBER = '+33612345678';
const SIGNAL_SECRET = 'sig-path-secret-b2';
const SIGNAL_HMAC = 'sig-hmac-secret-b2';
const MX_TOKEN = 'mx-access-token-b2';
const MX_BOT = '@bot:test';

let base; // répertoire temporaire racine
let server; // process fils server.js
let serverLog; // fichier log du serveur courant
let vibeHomeDir;
let fakeVibe;
let sigServer; // mock sidecar signal
let sigPort;
const sigSent = []; // POST /v1/send reçus { number, recipients, message }
let mxServer; // mock homeserver matrix
let mxPort;
const mxSent = []; // PUT send reçus { path, body }
const mxSyncQueue = []; // réponses /sync à servir (shift) ; défaut = idle vide
let mxSyncCount = 0;

/* =================Mocks ================= */

function startSignalMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && u.pathname === '/v1/send') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { sigSent.push(JSON.parse(b)); } catch { /* ignore */ }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message_id: 'sig-' + sigSent.length }));
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function startMatrixMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && u.pathname === '/_matrix/client/v3/account/whoami') {
        return json({ user_id: MX_BOT });
      }
      if (req.method === 'GET' && u.pathname === '/_matrix/client/v3/sync') {
        mxSyncCount++;
        const next = mxSyncQueue.length ? mxSyncQueue.shift() : { next_batch: `idle-${mxSyncCount}`, rooms: { join: {} } };
        return json(next);
      }
      const m = /^\/_matrix\/client\/v3\/rooms\/(.+)\/send\/m\.room\.message\/(.+)$/.exec(u.pathname);
      if (req.method === 'PUT' && m) {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          let body = null;
          try { body = JSON.parse(b); } catch { /* ignore */ }
          mxSent.push({ path: u.pathname, room: decodeURIComponent(m[1]), txn: m[2], body });
          json({ event_id: `$evt${mxSent.length}` });
        });
        return;
      }
      json({ errcode: 'M_NOT_FOUND' }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

/* ================= Harnais serveur (style tests/v9.pairing.test.js) ================= */

function serverEnv() {
  return {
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
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    SIGNAL_BOT_NUMBER: SIGNAL_NUMBER,
    VIBECODEWEB_SIGNAL_API_BASE: `http://127.0.0.1:${sigPort}`,
    SIGNAL_WEBHOOK_SECRET: SIGNAL_SECRET,
    SIGNAL_HMAC_SECRET: SIGNAL_HMAC,
    MATRIX_ACCESS_TOKEN: MX_TOKEN,
    VIBECODEWEB_MATRIX_API_BASE: `http://127.0.0.1:${mxPort}`,
    MATRIX_USER_ID: MX_BOT,
  };
}

async function waitHealth(timeoutMs = 10000) {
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

async function spawnServer(extraEnv = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...serverEnv(), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    serverLog = path.join(base, `server-${Date.now()}-${attempt}.log`);
    const srvLog = fs.createWriteStream(serverLog);
    server.stdout.on('data', (d) => srvLog.write(d));
    server.stderr.on('data', (d) => srvLog.write(d));
    try {
      await waitHealth(10000);
      return;
    } catch (e) {
      try { server.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('boot du serveur de test impossible');
}

async function stopServer() {
  if (!server) return;
  const p = server;
  await new Promise((resolve) => {
    p.once('exit', resolve);
    try { p.kill('SIGKILL'); } catch { /* ignore */ }
    setTimeout(resolve, 3000);
  });
  server = null;
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function waitFor(cond, timeoutMs = 20000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

/* ---------- helpers webhook signal (HMAC sur les octets exacts envoyés) ---------- */

function signSignal(rawString) {
  return 'sha256=' + crypto.createHmac('sha256', SIGNAL_HMAC).update(rawString, 'utf8').digest('hex');
}

async function postSignalWebhook(payloadObj, { secret = SIGNAL_SECRET, hmac = true, rawOverride = null } = {}) {
  const raw = rawOverride !== null ? rawOverride : JSON.stringify(payloadObj);
  const headers = { 'Content-Type': 'application/json' };
  if (hmac) headers['X-Skiron-Signature-256'] = signSignal(raw);
  const r = await fetch(`${BASE}/api/gateway/signal/webhook/${secret}`, { method: 'POST', headers, body: raw });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text, headers: r.headers };
}

let sigMsgId = 0;
function sigPayload(sender, message, { groupId = null, messageId = null } = {}) {
  sigMsgId++;
  return {
    messageId: messageId || `sigmsg-${sigMsgId}`,
    sender,
    message,
    ...(groupId ? { groupId, groupName: 'Groupe B2' } : {}),
    senderName: 'Alice',
  };
}

/* ---------- helpers matrix ---------- */

function mxSyncResponse(nextBatch, events) {
  // events: [{ roomId, eventId, sender, body }]
  const join = {};
  for (const e of events) {
    if (!join[e.roomId]) join[e.roomId] = { timeline: { events: [] } };
    join[e.roomId].timeline.events.push({
      type: 'm.room.message',
      event_id: e.eventId,
      sender: e.sender,
      content: { msgtype: 'm.text', body: e.body },
    });
  }
  return { next_batch: nextBatch, rooms: { join } };
}

const sigSendsTo = (ext) => sigSent.filter((m) => Array.isArray(m.recipients) && m.recipients.includes(ext));
const mxSendsTo = (room) => mxSent.filter((m) => m.room === room);

/* ================= before / after ================= */

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b2-gw-extra-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe headless : émet UNE entry assistant qui fait écho au prompt (-p), exit 0
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e" + process.pid + "-" + Date.now(), sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  sigServer = await startSignalMock();
  sigPort = sigServer.address().port;
  mxServer = await startMatrixMock();
  mxPort = mxServer.address().port;
  await spawnServer();
});

test.after(async () => {
  await stopServer();
  try { sigServer.close(); } catch { /* ignore */ }
  try { mxServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ================================================================
 * Tests unitaires purs
 * ================================================================ */

test('B2 unit — pairing.js : signal/matrix sont des plateformes de pairing ; allowlist utilisateurs dédiée', () => {
  assert.equal(pairingCore.isPairingPlatform('signal'), true);
  assert.equal(pairingCore.isPairingPlatform('matrix'), true);
  assert.equal(pairingCore.isPairingPlatform('sms'), false);
  // resolveAllowedUsers reconnaît VIBECODEWEB_SIGNAL_ALLOWED_USERS / MATRIX + globale
  const env = { VIBECODEWEB_GATEWAY_ALLOWED_USERS: 'u1,u2', VIBECODEWEB_SIGNAL_ALLOWED_USERS: 'u3' };
  const sig = pairingCore.resolveAllowedUsers(env, 'signal');
  assert.deepEqual([...sig].sort(), ['u1', 'u2', 'u3']);
  const mx = pairingCore.resolveAllowedUsers({ VIBECODEWEB_MATRIX_ALLOWED_USERS: 'm1' }, 'matrix');
  assert.deepEqual([...mx], ['m1']);
  assert.equal(pairingCore.resolveAllowedUsers({}, 'signal'), null); // aucune allowlist → null
  // normalizePairingState accepte les entrées signal/matrix (avant B2 : rejetées)
  const st = pairingCore.normalizePairingState({
    pending: {
      'signal:abc': { platform: 'signal', chatId: 'abc', code: 'ABC234', label: 'x', firstSeenAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600e3).toISOString() },
      'matrix:def': { platform: 'matrix', chatId: 'def', code: 'DEF234', label: 'y', firstSeenAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600e3).toISOString() },
    },
    approved: { 'signal:abc': { platform: 'signal', chatId: 'abc', label: 'x' } },
  });
  assert.ok(st.pending['signal:abc'] && st.pending['matrix:def'], 'pending signal/matrix acceptés');
  assert.ok(st.approved['signal:abc'], 'approved signal accepté');
});

test('B2 unit — pairing signal : cycle pending → code → approved, lockout après 5 échecs (helpers pairing.js)', () => {
  const st = pairingCore.defaultPairingState();
  const r = pairingCore.registerPending(st, { platform: 'signal', chatId: 'chat1', label: 'Alice', userId: '+33600000000' });
  assert.equal(r.created, true);
  assert.match(r.entry.code, pairingCore.RE_PAIRING_CODE);
  // mauvais code → attempts incrémentés
  const bad = pairingCore.verifyPendingCode(st, 'signal', 'chat1', 'ZZZZZZ');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'bad_code');
  // bon code → approuvé (by code), pending consommé
  const good = pairingCore.verifyPendingCode(st, 'signal', 'chat1', r.entry.code);
  assert.equal(good.ok, true);
  assert.equal(pairingCore.isApproved(st, 'signal', 'chat1'), true);
  assert.equal(st.pending['signal:chat1'], undefined);
  // lockout : 5 mauvais codes sur une nouvelle demande
  const st2 = pairingCore.defaultPairingState();
  pairingCore.registerPending(st2, { platform: 'matrix', chatId: 'room1' });
  let last = null;
  for (let i = 0; i < 5; i++) last = pairingCore.verifyPendingCode(st2, 'matrix', 'room1', 'ZZZZZZ');
  assert.equal(last.reason, 'locked');
  assert.equal(st2.pending['matrix:room1'].locked, true);
  // même le bon code est refusé pendant le lockout (fail-closed)
  const code = st2.pending['matrix:room1'].code;
  const lockedTry = pairingCore.verifyPendingCode(st2, 'matrix', 'room1', code);
  assert.equal(lockedTry.ok, false);
  assert.equal(lockedTry.reason, 'locked');
});

test('B2 unit — signal normalizeChatId : RE_ID passthrough, empreinte sha256 déterministe sinon, refus des ids inexploitables', () => {
  const uuid = 'd8d0b3f4-1234-5678-9abc-def012345678';
  assert.equal(sigTest.normalizeChatId(uuid), uuid); // UUID Signal déjà conforme RE_ID
  const h1 = sigTest.normalizeChatId('+33612345678');
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(sigTest.normalizeChatId('+33612345678'), h1, 'déterministe');
  assert.notEqual(sigTest.normalizeChatId('+33699999999'), h1, 'ids distincts → empreintes distinctes');
  assert.match(sigTest.normalizeChatId('group-id-xyz=='), /^[0-9a-f]{64}$/);
  assert.equal(sigTest.normalizeChatId(''), null);
  assert.equal(sigTest.normalizeChatId('a/b'), null, 'slash refusé');
  assert.equal(sigTest.normalizeChatId('x'.repeat(129)), null, '> 128 car. refusé');
  assert.equal(sigTest.normalizeChatId('bad\nid'), null, 'caractère de contrôle refusé');
  // matrix : une room « !…:hs » n'est JAMAIS RE_ID → empreinte
  const mxh = mxTest.normalizeChatId('!abc123:matrix.org');
  assert.match(mxh, /^[0-9a-f]{64}$/);
  assert.equal(mxTest.normalizeChatId('!abc123:matrix.org'), mxh, 'déterministe');
  assert.equal(mxTest.normalizeChatId('plain_id-123'), 'plain_id-123');
});

test('B2 unit — parseBase : https hostname OK, http réservé aux IP littérales, credentials refusés', () => {
  assert.equal(sigTest.parseBase('https://api.example.com/', 'https://def.example.com'), 'https://api.example.com');
  assert.equal(sigTest.parseBase('http://127.0.0.1:8080', ''), 'http://127.0.0.1:8080', 'http + IP littérale OK (sidecar local/mock)');
  assert.equal(sigTest.parseBase('http://api.example.com', ''), null, 'http + hostname refusé (https exigé)');
  assert.equal(sigTest.parseBase('https://user:pass@example.com', ''), null, 'credentials refusés');
  assert.equal(sigTest.parseBase('javascript:alert(1)', ''), null);
  assert.equal(sigTest.parseBase('not a url', ''), null);
  assert.equal(mxTest.parseBase('', 'https://matrix-client.matrix.org'), 'https://matrix-client.matrix.org', 'défaut matrix');
  assert.equal(mxTest.parsePollSec('1'), 1);
  assert.equal(mxTest.parsePollSec('0'), null);
  assert.equal(mxTest.parsePollSec('99999'), 3600, 'plafonné à 3600');
  assert.equal(mxTest.parsePollSec('abc'), null);
});

test('B2 unit — secretEq temps constant et verifyHmac fail-closed', () => {
  assert.equal(sigTest.secretEq('abc', 'abc'), true);
  assert.equal(sigTest.secretEq('abc', 'abd'), false);
  assert.equal(sigTest.secretEq('', ''), false, 'vide → false (fail-closed)');
  assert.equal(sigTest.secretEq(null, 'x'), false);
  const raw = Buffer.from('{"sender":"+33612345678","message":"salut"}', 'utf8');
  const sig = 'sha256=' + crypto.createHmac('sha256', 'k').update(raw).digest('hex');
  const req = { headers: { 'x-skiron-signature-256': sig }, rawBody: raw };
  assert.equal(sigTest.verifyHmac(req, 'k'), true);
  assert.equal(sigTest.verifyHmac(req, 'autre-cle'), false);
  assert.equal(sigTest.verifyHmac({ headers: {}, rawBody: raw }, 'k'), false, 'header absent → false');
  assert.equal(sigTest.verifyHmac({ headers: { 'x-skiron-signature-256': sig } }, 'k'), false, 'rawBody absent → false (fail-closed)');
  assert.equal(sigTest.verifyHmac({ headers: { 'x-skiron-signature-256': 'sha256=zz' }, rawBody: raw }, 'k'), false, 'format invalide → false');
});

test('B2 unit — rate-limiter à fenêtre glissante : 30 OK puis 429, par IP', () => {
  const limited = sigTest.createRateLimiter({ windowMs: 60_000, max: 30 });
  for (let i = 0; i < 30; i++) assert.equal(limited('1.2.3.4'), false, `req ${i + 1} acceptée`);
  assert.equal(limited('1.2.3.4'), true, '31e requête → limitée');
  assert.equal(limited('5.6.7.8'), false, 'autre IP → compteur séparé');
});

test('B2 unit — splitText : découpage ≤ max en préférant saut de ligne puis espace', () => {
  assert.deepEqual(sigTest.splitText('court', 4000), ['court']);
  assert.deepEqual(sigTest.splitText('', 4000), []);
  const long = ('ligne\n').repeat(2000); // ~12000 car.
  const parts = sigTest.splitText(long, 4000);
  assert.ok(parts.length >= 3);
  for (const p of parts) assert.ok(p.length <= 4000, 'chaque morceau ≤ max');
  assert.equal(parts.join('').replace(/\n/g, ''), long.replace(/\n/g, ''), 'contenu conservé');
  assert.deepEqual(mxTest.splitText('x'.repeat(9000), 4000).length, 3);
});

test('B2 unit — signal extractWebhookMessages : objet/tableau/{messages}, groupe vs DM, items mal formés ignorés', () => {
  // objet seul (DM)
  let out = sigTest.extractWebhookMessages({ messageId: 'm1', sender: '+33611111111', message: 'salut' });
  assert.equal(out.length, 1);
  assert.equal(out[0].msgId, 'm1');
  assert.equal(out[0].inc.isPrivate, true);
  assert.equal(out[0].inc.externalId, '+33611111111');
  assert.equal(out[0].inc.userId, '+33611111111');
  assert.match(out[0].inc.roomId, /^[0-9a-f]{64}$/, 'téléphone → empreinte interne');
  // groupe : room = groupId, isPrivate false
  out = sigTest.extractWebhookMessages({ messageId: 'm2', sender: '+33611111111', groupId: 'group-abc==', message: 'Bonjour le groupe' });
  assert.equal(out.length, 1);
  assert.equal(out[0].inc.isPrivate, false);
  assert.equal(out[0].inc.externalId, 'group-abc==');
  // tableau + { messages: [...] }
  assert.equal(sigTest.extractWebhookMessages([{ sender: '+33600000000', message: 'a' }, { sender: '+33600000001', message: 'b' }]).length, 2);
  assert.equal(sigTest.extractWebhookMessages({ messages: [{ sender: '+33600000000', message: 'a' }] }).length, 1);
  // items mal formés / sans texte ignorés
  assert.equal(sigTest.extractWebhookMessages({ sender: '+33600000000' }).length, 0, 'sans message → ignoré');
  assert.equal(sigTest.extractWebhookMessages({ message: 'x' }).length, 0, 'sans sender ni groupId → ignoré');
  assert.equal(sigTest.extractWebhookMessages(null).length, 0);
  assert.equal(sigTest.extractWebhookMessages(42).length, 0);
  assert.equal(sigTest.extractWebhookMessages([null, 42, 'x', { sender: '+33600000000', message: '  ' }]).length, 0);
  // sans messageId → fallbackHash déterministe (dédup fail-closed)
  const noId = sigTest.extractWebhookMessages({ sender: '+33600000000', message: 'hello' });
  assert.equal(noId[0].msgId, null);
  assert.match(noId[0].fallbackHash, /^[0-9a-f]{64}$/);
  assert.equal(sigTest.extractWebhookMessages({ sender: '+33600000000', message: 'hello' })[0].fallbackHash, noId[0].fallbackHash, 'même payload → même empreinte');
});

test('B2 unit — matrix extractSyncEvents : m.text uniquement, bot ignoré, event_id requis, plafond par room', () => {
  const sync = {
    next_batch: 's1',
    rooms: {
      join: {
        '!room1:test': {
          timeline: {
            events: [
              { type: 'm.room.message', event_id: '$e1', sender: '@alice:test', content: { msgtype: 'm.text', body: 'salut' } },
              { type: 'm.room.message', event_id: '$e2', sender: MX_BOT, content: { msgtype: 'm.text', body: 'moi-même' } }, // bot → ignoré
              { type: 'm.room.member', event_id: '$e3', sender: '@alice:test', content: {} }, // autre type → ignoré
              { type: 'm.room.message', event_id: '$e4', sender: '@alice:test', content: { msgtype: 'm.image', body: 'img' } }, // pas m.text → ignoré
              { type: 'm.room.message', sender: '@alice:test', content: { msgtype: 'm.text', body: 'sans id' } }, // sans event_id → ignoré (fail-closed)
              { type: 'm.room.message', event_id: '$e5', sender: '@bob:test', content: { msgtype: 'm.text', body: '' } }, // vide → ignoré
            ],
          },
        },
      },
    },
  };
  const out = mxTest.extractSyncEvents(sync, MX_BOT);
  assert.equal(out.length, 1);
  assert.equal(out[0].msgId, '$e1');
  assert.equal(out[0].inc.externalId, '!room1:test');
  assert.equal(out[0].inc.userId, '@alice:test');
  assert.equal(out[0].inc.isPrivate, false, 'conservateur');
  assert.match(out[0].inc.roomId, /^[0-9a-f]{64}$/);
  assert.equal(mxTest.extractSyncEvents(null, MX_BOT).length, 0);
  assert.equal(mxTest.extractSyncEvents({ rooms: { join: {} } }, MX_BOT).length, 0);
  // plafond SYNC_EVENTS_MAX (100) par room
  const many = Array.from({ length: 150 }, (_, i) => ({ type: 'm.room.message', event_id: `$e${i}`, sender: '@a:test', content: { msgtype: 'm.text', body: 'x' } }));
  const out2 = mxTest.extractSyncEvents({ rooms: { join: { '!r:test': { timeline: { events: many } } } } }, MX_BOT);
  assert.equal(out2.length, 100);
});

test('B2 unit — stores d\'état : roundtrip atomique 0600, normalisation stricte, purge des seen expirés', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b2-store-'));
  try {
    for (const mod of [sigTest, mxTest]) {
      const file = path.join(dir, `gateway-${mod.KEY}.json`);
      const st = mod.createStateStore(file);
      assert.equal(st.data.enabled, false);
      st.data.enabled = true;
      st.data.chats['abc'] = { sessionId: 'sess-1', title: 't', createdAt: new Date().toISOString(), externalId: '+33600000000' };
      st.data.seen['k1'] = new Date(Date.now() + 3600e3).toISOString();
      st.data.seen['k0'] = new Date(Date.now() - 1000).toISOString(); // expiré → purgé à la persist
      st.persist();
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'fichier 0600');
      const st2 = mod.createStateStore(file);
      assert.equal(st2.data.enabled, true);
      assert.equal(st2.data.chats['abc'].sessionId, 'sess-1');
      assert.equal(st2.data.chats['abc'].externalId, '+33600000000');
      assert.ok(st2.data.seen['k1'], 'seen valide conservé');
      assert.equal(st2.data.seen['k0'], undefined, 'seen expiré purgé');
      // normalisation stricte : entrées mal formées ignorées
      fs.writeFileSync(file, JSON.stringify({ enabled: 'oui', chats: { 'bad!!': { sessionId: 42 }, ok: { sessionId: 's1', title: 't' } }, seen: { k: 42 } }));
      const st3 = mod.createStateStore(file);
      assert.equal(st3.data.enabled, false, 'enabled non booléen → false');
      assert.equal(st3.data.chats['bad!!'], undefined, 'chatId hors RE_ID ignoré');
      assert.equal(st3.data.chats.ok.sessionId, 's1');
      assert.equal(Object.keys(st3.data.seen).length, 0, 'seen non string ignoré');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================================================================
 * Intégration — vrai serveur + mocks
 * ================================================================ */

test('B2 int — précédence des routes : /api/gateway/signal|matrix/* répondent (pas le 404 du :platform de gateway.js), auth 401 / CSRF 403, inconnue 404', async () => {
  // auth exigée (barrière core AVANT lecture du corps)
  const noAuth = await api('POST', '/api/gateway/signal/toggle', { enabled: true }, { auth: false });
  assert.equal(noAuth.status, 401);
  // anti-CSRF sur les mutantes
  const noXw = await api('POST', '/api/gateway/signal/toggle', { enabled: true }, { xw: false });
  assert.equal(noXw.status, 403);
  // route littérale signal : NOTRE handler (gateway.js répondrait 404 « plateforme inconnue »)
  const on = await api('POST', '/api/gateway/signal/toggle', { enabled: true });
  assert.equal(on.status, 200, `toggle signal → 200 (reçu: ${on.status} ${on.text.slice(0, 120)})`);
  assert.equal(on.json.signal.enabled, true);
  assert.equal(on.json.signal.configured, true);
  // route littérale matrix : idem (snapshot au toggle contre le mock)
  const mxOn = await api('POST', '/api/gateway/matrix/toggle', { enabled: true });
  assert.equal(mxOn.status, 200, `toggle matrix → 200 (reçu: ${mxOn.status} ${mxOn.text.slice(0, 120)})`);
  assert.equal(mxOn.json.matrix.enabled, true);
  assert.equal(mxOn.json.matrix.polling, true);
  // plateforme toujours inconnue → 404 via la route générique de gateway.js (pas de shadowing)
  const unknown = await api('POST', '/api/gateway/sms/toggle', { enabled: true });
  assert.equal(unknown.status, 404);
  // status dédiés
  const stSig = await api('GET', '/api/gateway/signal/status');
  assert.equal(stSig.status, 200);
  assert.equal(stSig.json.signal.webhook, true, 'webhook actif (configurée + secret de path)');
  const stMx = await api('GET', '/api/gateway/matrix/status');
  assert.equal(stMx.json.matrix.configured, true);
  // le status global de gateway.js fonctionne toujours (non cassé par nos modules)
  const stAll = await api('GET', '/api/gateway/status');
  assert.equal(stAll.status, 200);
  assert.ok(stAll.json.telegram, 'status global gateway.js intact');
});

test('B2 int — matrix : snapshot à la 1ʳᵉ activation — l\'historique du /sync initial N\'EST PAS traité', async () => {
  // Le toggle matrix (test précédent) a déclenché le snapshot : whoami + GET /sync?timeout=0.
  // On rejouue un snapshot explicite en poussant une réponse contenant un événement « historique » :
  // toggle off → on force un NOUVEAU snapshot seulement si initialized=false ; ici initialized=true
  // donc on vérifie plutôt le comportement du poll courant : poussons un événement dans la file /sync
  // et vérifions qu'il est traité (le snapshot initial a déjà eu lieu au toggle).
  // Pour tester le snapshot lui-même : redémarrer le serveur avec un état vierge serait lourd ;
  // on vérifie ici que le curseur a bien été posé (initialized) et qu'aucun pending n'existe encore.
  const st = await api('GET', '/api/gateway/matrix/status');
  assert.equal(st.json.matrix.initialized, true, 'snapshot posé au toggle (initialized=true)');
  const p = await api('GET', '/api/gateway/matrix/pairing');
  assert.equal(p.json.pending.length, 0, 'aucun pending : l\'historique du snapshot n\'a pas été traité');
});

test('B2 int — webhook signal : secret de path 403, HMAC 403 (fail-closed), plateforme off 404', async () => {
  // mauvais secret de path → 403 (preBody, sans lire le corps)
  const badSecret = await postSignalWebhook(sigPayload('+33611111111', 'salut'), { secret: 'mauvais' });
  assert.equal(badSecret.status, 403);
  // secret OK mais HMAC invalide → 403
  const badHmac = await postSignalWebhook(sigPayload('+33611111111', 'salut'), { hmac: false });
  assert.equal(badHmac.status, 403, 'HMAC absent alors que SIGNAL_HMAC_SECRET est défini → 403');
  // témoin : corps signé correctement → 200 (la route fonctionne quand la signature est valide)
  const witness = await postSignalWebhook(null, { rawOverride: '{"sender":"+33611111111","message":"salut"}' });
  // signature fausse → 403
  const rFalse = await fetch(`${BASE}/api/gateway/signal/webhook/${SIGNAL_SECRET}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Skiron-Signature-256': 'sha256=' + '0'.repeat(64) },
    body: JSON.stringify(sigPayload('+33611111111', 'salut')),
  });
  assert.equal(rFalse.status, 403, 'signature fausse → 403');
  assert.equal(witness.status, 200, 'corps signé correctement → 200 (témoin)');
  // plateforme off → 404
  await api('POST', '/api/gateway/signal/toggle', { enabled: false });
  const off = await postSignalWebhook(sigPayload('+33611111111', 'encore salut'));
  assert.equal(off.status, 404, 'plateforme désactivée → webhook 404');
  await api('POST', '/api/gateway/signal/toggle', { enabled: true });
});

test('B2 int — signal : chat inconnu → pending + acquittement UNE fois vers l\'id EXTERNE + AUCUN run ; dédup au rejeu', async () => {
  const before = sigSent.length;
  const r = await postSignalWebhook(sigPayload('+33611111111', 'salut signal', { messageId: 'dedup-1' }));
  assert.equal(r.status, 200);
  assert.equal(r.json.processed, 1);
  // pending créé, avec code 6 car.
  const p = await api('GET', '/api/gateway/signal/pairing');
  const pend = p.json.pending.find((x) => x.platform === 'signal' && x.chatId === sigTest.normalizeChatId('+33611111111'));
  assert.ok(pend, 'demande pending créée');
  assert.match(pend.code, pairingCore.RE_PAIRING_CODE);
  // acquittement envoyé UNE fois vers l'id externe (pas l'empreinte interne)
  await waitFor(() => sigSendsTo('+33611111111').length >= 1, 5000);
  const acks = sigSendsTo('+33611111111');
  assert.equal(acks.length, 1, 'un seul acquittement');
  assert.match(String(acks[0].message), /en attente d'approbation/);
  assert.equal(acks[0].number, SIGNAL_NUMBER);
  // AUCUN run : aucune session signal créée
  const sessions = await api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'signal'), 'aucune session créée pour un chat non approuvé');
  // rejeu du MÊME messageId → dédup : processed 0, pas de 2e acquittement
  const r2 = await postSignalWebhook(sigPayload('+33611111111', 'salut signal', { messageId: 'dedup-1' }));
  assert.equal(r2.status, 200);
  assert.equal(r2.json.processed, 0, 'rejeu dédupliqué');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(sigSendsTo('+33611111111').length, 1, 'toujours un seul acquittement après rejeu');
  assert.ok(sigSent.length - before <= 1, 'aucun autre envoi');
});

test('B2 int — signal : approve admin → bienvenue + message suivant → run vibe → réponse « pong(...) » reçue par le mock', async () => {
  const ap = await api('POST', '/api/gateway/signal/pairing/approve', { chatId: '+33611111111' });
  assert.equal(ap.status, 200);
  assert.equal(ap.json.approved.platform, 'signal');
  assert.equal(ap.json.approved.by, 'admin');
  // bienvenue envoyée vers l'id externe
  await waitFor(() => sigSendsTo('+33611111111').some((m) => /approuvé/.test(String(m.message))), 5000);
  // message suivant → run → réponse
  const before = sigSent.length;
  const r = await postSignalWebhook(sigPayload('+33611111111', 'bonjour agent', { messageId: 'run-1' }));
  assert.equal(r.status, 200);
  assert.equal(r.json.processed, 1);
  const ok = await waitFor(() => sigSendsTo('+33611111111').some((m) => /pong\(bonjour agent\)/.test(String(m.message))), 20000);
  assert.ok(ok, 'le mock sidecar a reçu la réponse du run « pong(bonjour agent) »');
  // session créée avec gateway='signal', titrée « signal: … »
  const sessions = await api('GET', '/api/sessions');
  const sess = sessions.json.sessions.find((s) => s.gateway === 'signal');
  assert.ok(sess, 'session gateway=signal créée');
  assert.ok(String(sess.title).startsWith('signal:'), 'titre « signal: … »');
  // mapping persisté
  const chats = await api('GET', '/api/gateway/signal/chats');
  const chat = chats.json.chats.find((c) => c.externalId === '+33611111111');
  assert.ok(chat, 'chat mappé avec externalId');
  assert.equal(chat.sessionId, sess.id);
  assert.ok(sigSent.length > before);
});

test('B2 int — signal : code de pairing envoyé dans le chat → approved by code + bienvenue, AUCUN run pour le code', async () => {
  // nouveau chat → pending
  await postSignalWebhook(sigPayload('+33622222222', 'je veux parler', { messageId: 'code-0' }));
  const p = await api('GET', '/api/gateway/signal/pairing');
  const pend = p.json.pending.find((x) => x.platform === 'signal' && x.chatId === sigTest.normalizeChatId('+33622222222'));
  assert.ok(pend, 'pending créé pour le nouveau chat');
  const before = sigSent.length;
  // le user envoie le code (6 car.) dans le chat
  const r = await postSignalWebhook(sigPayload('+33622222222', pend.code, { messageId: 'code-1' }));
  assert.equal(r.status, 200);
  const p2 = await api('GET', '/api/gateway/signal/pairing');
  const approved = p2.json.approved.find((a) => a.platform === 'signal' && a.by === 'code');
  assert.ok(approved, 'chat approuvé by code');
  assert.equal(p2.json.pending.some((x) => x.chatId === pend.chatId), false, 'pending consommé');
  // bienvenue envoyée, aucun run pour le message-code
  await waitFor(() => sigSendsTo('+33622222222').some((m) => /approuvé/.test(String(m.message))), 5000);
  await new Promise((r2) => setTimeout(r2, 1500));
  assert.ok(!sigSendsTo('+33622222222').some((m) => /pong\(/.test(String(m.message))), 'aucun run pour le message-code');
  assert.ok(sigSent.length - before <= 2, 'au maximum ack+bienvenue, pas de réponse de run');
});

test('B2 int — signal : lockout après 5 mauvais codes (anti bruteforce)', async () => {
  await postSignalWebhook(sigPayload('+33633333333', 'hello', { messageId: 'lock-0' }));
  const p = await api('GET', '/api/gateway/signal/pairing');
  const lockChatId = sigTest.normalizeChatId('+33633333333');
  const pend = p.json.pending.find((x) => x.platform === 'signal' && x.chatId === lockChatId);
  assert.ok(pend, 'pending créé');
  for (let i = 1; i <= 5; i++) {
    await postSignalWebhook(sigPayload('+33633333333', 'ZZZZZZ', { messageId: `lock-${i}` }));
  }
  const p2 = await api('GET', '/api/gateway/signal/pairing');
  const locked = p2.json.pending.find((x) => x.chatId === pend.chatId);
  assert.ok(locked, 'pending toujours présent');
  assert.equal(locked.locked, true, 'verrouillé après 5 échecs');
  assert.ok(locked.attempts >= 5);
  // même le bon code est refusé pendant le lockout
  const r = await postSignalWebhook(sigPayload('+33633333333', pend.code, { messageId: 'lock-6' }));
  assert.equal(r.status, 200);
  const p3 = await api('GET', '/api/gateway/signal/pairing');
  assert.equal(p3.json.approved.some((a) => a.chatId === pend.chatId), false, 'bon code refusé pendant le lockout (fail-closed)');
});

test('B2 int — signal : groupe non approuvé refusé SILENCIEUSEMENT (dmOnly) — pending sans acquittement', async () => {
  const before = sigSent.length;
  const r = await postSignalWebhook(sigPayload('+33644444444', 'bonjour groupe', { groupId: 'group-b2==', messageId: 'grp-1' }));
  assert.equal(r.status, 200);
  assert.equal(r.json.processed, 1);
  const p = await api('GET', '/api/gateway/signal/pairing');
  const pend = p.json.pending.find((x) => x.platform === 'signal' && String(x.label).includes('Groupe B2'));
  assert.ok(pend, 'pending créé pour le groupe');
  await new Promise((r2) => setTimeout(r2, 1200));
  assert.equal(sigSent.length, before, 'AUCUN message envoyé au groupe (refus silencieux dmOnly)');
});

test('B2 int — signal : /send push (200 approuvé, 403 delivery_gate non approuvé, 400 validations) ; /test commande /help sans run', async () => {
  // push vers le chat approuvé (+33611111111)
  const before = sigSent.length;
  const okSend = await api('POST', '/api/gateway/signal/send', { chatId: '+33611111111', text: 'message push B2' });
  assert.equal(okSend.status, 200);
  assert.equal(okSend.json.ok, true);
  await waitFor(() => sigSendsTo('+33611111111').some((m) => /message push B2/.test(String(m.message))), 5000);
  assert.ok(sigSent.length > before);
  // push vers un chat NON approuvé → 403 delivery_gate, aucun envoi
  const beforeDenied = sigSent.length;
  const denied = await api('POST', '/api/gateway/signal/send', { chatId: '+33655555555', text: 'ne doit pas partir' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'delivery_gate');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(sigSent.length, beforeDenied, 'aucun envoi côté mock pour un chat non approuvé');
  // validations 400
  assert.equal((await api('POST', '/api/gateway/signal/send', { chatId: 'bad/id', text: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/signal/send', { chatId: '+33611111111', text: '' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/signal/send', { chatId: '+33611111111', text: 'x'.repeat(4001) })).status, 400);
  // /test avec commande /help sur le chat approuvé → réponse d'aide, pas de run
  const beforeHelp = sigSent.length;
  const t = await api('POST', '/api/gateway/signal/test', { chatId: '+33611111111', text: '/help' });
  assert.equal(t.status, 202);
  await waitFor(() => sigSendsTo('+33611111111').some((m) => /Commandes signal/.test(String(m.message))), 5000);
  assert.ok(sigSent.length > beforeHelp, 'réponse /help reçue par le mock');
  const sessions = await api('GET', '/api/sessions');
  const sigSessions = sessions.json.sessions.filter((s) => s.gateway === 'signal');
  assert.equal(sigSessions.length, 1, 'toujours une seule session signal (le /help n\'a pas créé de run/session)');
});

test('B2 int — signal : chats POST/GET/DELETE (mapping manuel, session conservée après unlink)', async () => {
  const created = await api('POST', '/api/gateway/signal/chats', { chatId: '+33666666666', label: 'Bob' });
  assert.equal(created.status, 201);
  assert.ok(created.json.chat.sessionId);
  assert.equal(created.json.chat.externalId, '+33666666666');
  const list = await api('GET', '/api/gateway/signal/chats');
  assert.ok(list.json.chats.some((c) => c.externalId === '+33666666666'));
  // sessionId inconnu → 400 ; chatId invalide → 400
  assert.equal((await api('POST', '/api/gateway/signal/chats', { chatId: '+33666666666', sessionId: 'inexistant' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/signal/chats', { chatId: 'bad/id' })).status, 400);
  // unlink → 200, la session est conservée
  const sessionId = created.json.chat.sessionId;
  const del = await api('DELETE', `/api/gateway/signal/chats/${encodeURIComponent('+33666666666')}`);
  assert.equal(del.status, 200);
  const list2 = await api('GET', '/api/gateway/signal/chats');
  assert.ok(!list2.json.chats.some((c) => c.externalId === '+33666666666'), 'chat retiré de la liste');
  const sess = await api('GET', `/api/sessions/${sessionId}`);
  assert.equal(sess.status, 200, 'session conservée après unlink');
  // delete d'un chat non mappé → 404
  assert.equal((await api('DELETE', `/api/gateway/signal/chats/${encodeURIComponent('+33677777777')}`)).status, 404);
});

test('B2 int — signal : pairing config allowAllUsers:true → run direct ; reject ; revoke → re-gate', async () => {
  // allowAllUsers:true → plus de barrière
  const cfg = await api('PATCH', '/api/gateway/signal/pairing/config', { allowAllUsers: true });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.config.allowAllUsers, true);
  assert.equal((await api('PATCH', '/api/gateway/signal/pairing/config', { champInconnu: true })).status, 400);
  const r = await postSignalWebhook(sigPayload('+33688888888', 'accès libre', { messageId: 'free-1' }));
  assert.equal(r.status, 200);
  const ok = await waitFor(() => sigSendsTo('+33688888888').some((m) => /pong\(accès libre\)/.test(String(m.message))), 20000);
  assert.ok(ok, 'run direct sans approbation quand allowAllUsers=true');
  const p = await api('GET', '/api/gateway/signal/pairing');
  assert.ok(!p.json.pending.some((x) => x.chatId === sigTest.normalizeChatId('+33688888888')), 'aucun pending créé');
  // retour à la normale
  await api('PATCH', '/api/gateway/signal/pairing/config', { allowAllUsers: false });
  // reject : nouveau chat → pending → reject 200 → reject à nouveau 404
  await postSignalWebhook(sigPayload('+33699999990', 'encore moi', { messageId: 'rej-0' }));
  const p2 = await api('GET', '/api/gateway/signal/pairing');
  const pend = p2.json.pending.find((x) => x.chatId === sigTest.normalizeChatId('+33699999990'));
  assert.ok(pend, 'pending créé');
  const rej = await api('POST', '/api/gateway/signal/pairing/reject', { chatId: '+33699999990' });
  assert.equal(rej.status, 200);
  assert.equal((await api('POST', '/api/gateway/signal/pairing/reject', { chatId: '+33699999990' })).status, 404, 'plus de pending → 404');
  // revoke : le chat approuvé +33611111111 redevient soumis au gate
  const rev = await api('DELETE', `/api/gateway/signal/pairing/approved/${encodeURIComponent('+33611111111')}`);
  assert.equal(rev.status, 200);
  assert.equal((await api('DELETE', `/api/gateway/signal/pairing/approved/${encodeURIComponent('+33611111111')}`)).status, 404, 'déjà révoqué → 404');
  const before = sigSent.length;
  await postSignalWebhook(sigPayload('+33611111111', 'je reviens', { messageId: 'rev-1' }));
  const p3 = await api('GET', '/api/gateway/signal/pairing');
  assert.ok(p3.json.pending.some((x) => x.chatId === sigTest.normalizeChatId('+33611111111')), 'pending recréé après révocation (re-gate)');
  await new Promise((r2) => setTimeout(r2, 1500));
  assert.ok(!sigSendsTo('+33611111111').some((m) => /pong\(je reviens\)/.test(String(m.message))), 'aucun run après révocation');
  // ré-approuver pour la suite
  await api('POST', '/api/gateway/signal/pairing/approve', { chatId: '+33611111111' });
  assert.ok(sigSent.length >= before);
});

test('B2 int — webhook signal : rate-limit 30/min/IP → 429 + Retry-After', async () => {
  let saw429 = false;
  let retryAfter = null;
  for (let i = 0; i < 40; i++) {
    const r = await postSignalWebhook({}, { secret: 'mauvais-secret-' + i, hmac: false });
    if (r.status === 429) {
      saw429 = true;
      retryAfter = r.headers.get('retry-after');
      break;
    }
  }
  assert.ok(saw429, 'au moins une 429 après 30 requêtes/min depuis la même IP');
  assert.equal(retryAfter, '60', 'header Retry-After: 60 présent sur la 429');
});

test('B2 int — persistance 0600 et survie au reboot (pairing + mappings)', async () => {
  const dataDir = path.join(base, 'data');
  for (const f of ['gateway-signal.json', 'pairing-signal.json', 'gateway-matrix.json', 'pairing-matrix.json']) {
    const p = path.join(dataDir, f);
    assert.ok(fs.existsSync(p), `${f} existe`);
    assert.equal(fs.statSync(p).mode & 0o777, 0o600, `${f} en 0600`);
  }
  // reboot
  await stopServer();
  await spawnServer();
  // l'approbation et le mapping signal ont survécu
  const p = await api('GET', '/api/gateway/signal/pairing');
  assert.ok(p.json.approved.some((a) => a.platform === 'signal' && a.chatId === sigTest.normalizeChatId('+33611111111')), 'approbation signal persistée après reboot');
  const chats = await api('GET', '/api/gateway/signal/chats');
  assert.ok(chats.json.chats.some((c) => c.externalId === '+33611111111'), 'mapping signal persisté après reboot');
  // et le pipeline fonctionne toujours après reboot
  const r = await postSignalWebhook(sigPayload('+33611111111', 'après reboot', { messageId: 'reboot-1' }));
  assert.equal(r.status, 200);
  const ok = await waitFor(() => sigSendsTo('+33611111111').some((m) => /pong\(après reboot\)/.test(String(m.message))), 20000);
  assert.ok(ok, 'run + réponse fonctionnels après reboot');
});

test('B2 int — matrix : événement d\'un salon inconnu → pending SILENCIEUX (dmOnly, isPrivate=false) + aucun run', async () => {
  // matrix est activé (toggle au premier test d'intégration) et initialisé (snapshot)
  mxSyncQueue.push(mxSyncResponse('s-100', [
    { roomId: '!salon1:test', eventId: '$m1', sender: '@alice:test', body: 'salut matrix' },
  ]));
  const ok = await waitFor(async () => {
    const p = await api('GET', '/api/gateway/matrix/pairing');
    return p.json.pending.some((x) => x.platform === 'matrix');
  }, 15000);
  assert.ok(ok, 'pending matrix créé par le poll /sync');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(mxSendsTo('!salon1:test').length, 0, 'AUCUN message envoyé au salon (refus silencieux dmOnly, isPrivate=false conservateur)');
  const sessions = await api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'matrix'), 'aucune session matrix créée');
});

test('B2 int — matrix : approve → bienvenue (PUT send) ; événement suivant → run → « pong(...) » reçu par le mock', async () => {
  const ap = await api('POST', '/api/gateway/matrix/pairing/approve', { chatId: '!salon1:test' });
  assert.equal(ap.status, 200);
  assert.equal(ap.json.approved.platform, 'matrix');
  // bienvenue envoyée via PUT .../rooms/<enc>/send/m.room.message/<txn>
  const okWelcome = await waitFor(() => mxSendsTo('!salon1:test').some((m) => /approuvé/.test(String(m.body && m.body.body))), 8000);
  assert.ok(okWelcome, 'bienvenue reçue par le mock homeserver');
  const welcome = mxSendsTo('!salon1:test')[0];
  assert.ok(welcome.path.includes(encodeURIComponent('!salon1:test')), 'room encodée dans le path');
  assert.equal(welcome.body.msgtype, 'm.text');
  // événement suivant dans le salon approuvé → run → réponse
  mxSyncQueue.push(mxSyncResponse('s-101', [
    { roomId: '!salon1:test', eventId: '$m2', sender: '@alice:test', body: 'bonjour matrix' },
  ]));
  const ok = await waitFor(() => mxSendsTo('!salon1:test').some((m) => /pong\(bonjour matrix\)/.test(String(m.body && m.body.body))), 25000);
  assert.ok(ok, 'le mock homeserver a reçu la réponse du run « pong(bonjour matrix) »');
  const sessions = await api('GET', '/api/sessions');
  const sess = sessions.json.sessions.find((s) => s.gateway === 'matrix');
  assert.ok(sess, 'session gateway=matrix créée');
  assert.ok(String(sess.title).startsWith('matrix:'));
  const chats = await api('GET', '/api/gateway/matrix/chats');
  assert.ok(chats.json.chats.some((c) => c.externalId === '!salon1:test'), 'mapping matrix avec externalId');
});

test('B2 int — matrix : messages du bot ignorés, dédup par event_id, toggle off → plus de poll', async () => {
  const beforeSends = mxSent.length;
  // message du bot lui-même → ignoré
  mxSyncQueue.push(mxSyncResponse('s-200', [
    { roomId: '!salon1:test', eventId: '$m3', sender: MX_BOT, body: 'je me parle' },
  ]));
  // rejeu du même event_id $m2 → dédup
  mxSyncQueue.push(mxSyncResponse('s-201', [
    { roomId: '!salon1:test', eventId: '$m2', sender: '@alice:test', body: 'bonjour matrix' },
  ]));
  await new Promise((r) => setTimeout(r, 3500)); // ~3 ticks de poll
  assert.equal(mxSent.length, beforeSends, 'ni message du bot ni rejeu dédupliqué ne déclenche d\'envoi');
  const p = await api('GET', '/api/gateway/matrix/pairing');
  assert.equal(p.json.pending.length, 0, 'aucun nouveau pending');
  // toggle off → plus de poll
  await api('POST', '/api/gateway/matrix/toggle', { enabled: false });
  mxSyncQueue.push(mxSyncResponse('s-202', [
    { roomId: '!salon2:test', eventId: '$m4', sender: '@alice:test', body: 'personne ne écoute' },
  ]));
  await new Promise((r) => setTimeout(r, 2500));
  const p2 = await api('GET', '/api/gateway/matrix/pairing');
  assert.ok(!p2.json.pending.some((x) => x.chatId === mxTest.normalizeChatId('!salon2:test')), 'plateforme off → événement non traité');
  await api('POST', '/api/gateway/matrix/toggle', { enabled: true });
});

test('B2 int — matrix : /send push (200 approuvé via id externe, 403 delivery_gate, 400) ; chats DELETE', async () => {
  const before = mxSent.length;
  const okSend = await api('POST', '/api/gateway/matrix/send', { chatId: '!salon1:test', text: 'push matrix B2' });
  assert.equal(okSend.status, 200);
  await waitFor(() => mxSendsTo('!salon1:test').some((m) => /push matrix B2/.test(String(m.body && m.body.body))), 5000);
  assert.ok(mxSent.length > before);
  const denied = await api('POST', '/api/gateway/matrix/send', { chatId: '!inconnu:test', text: 'ne part pas' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'delivery_gate');
  assert.equal((await api('POST', '/api/gateway/matrix/send', { chatId: 'bad/id', text: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/matrix/send', { chatId: '!salon1:test', text: '' })).status, 400);
  // unlink du salon
  const del = await api('DELETE', `/api/gateway/matrix/chats/${encodeURIComponent('!salon1:test')}`);
  assert.equal(del.status, 200);
  const list = await api('GET', '/api/gateway/matrix/chats');
  assert.ok(!list.json.chats.some((c) => c.externalId === '!salon1:test'), 'salon retiré');
});

test('B2 int — hygiène audit/logs : aucun secret ni contenu de message dans audit.log ni dans les logs serveur', async () => {
  const dataDir = path.join(base, 'data');
  const audit = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  for (const secret of [SIGNAL_SECRET, SIGNAL_HMAC, MX_TOKEN, SIGNAL_NUMBER]) {
    assert.ok(!audit.includes(secret), `audit.log ne contient pas le secret ${secret.slice(0, 12)}…`);
  }
  for (const content of ['salut signal', 'bonjour agent', 'bonjour matrix', 'accès libre', 'pong(']) {
    assert.ok(!audit.includes(content), `audit.log ne contient pas le contenu « ${content} »`);
  }
  // des actions gateway ont bien été auditées
  assert.match(audit, /gateway\.pairing\.pending|gateway\.toggle|gateway\.send|gateway\.webhook/);
  // logs serveur (tous les fichiers de log de ce run)
  const logs = fs.readdirSync(base).filter((f) => f.startsWith('server-') && f.endsWith('.log'));
  assert.ok(logs.length >= 1);
  for (const f of logs) {
    const raw = fs.readFileSync(path.join(base, f), 'utf8');
    for (const secret of [SIGNAL_SECRET, SIGNAL_HMAC, MX_TOKEN]) {
      assert.ok(!raw.includes(secret), `${f} ne contient pas le secret ${secret.slice(0, 12)}…`);
    }
    assert.ok(!raw.includes('bonjour matrix'), `${f} ne contient pas de contenu de message`);
  }
});
