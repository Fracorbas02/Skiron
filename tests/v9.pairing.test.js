// tests/v9.pairing.test.js — bloc B2 (addendum v9 §48.2) : pairing & ACL gateway façon Hermes.
// - tests unitaires purs de src/core/pairing.js (gate, pending/approve/reject/revoke, migration, store 0600)
// - test de l'export sendToPlatform (importé en lecture seule par B3) dans le process de test
// - intégration : boot du vrai serveur (process fils) + mock de l'API Telegram + faux binaire vibe :
//   message d'un chat inconnu → pending + acquittement UNE fois + AUCUN run ; approve → bienvenue + run ;
//   reject ; revoke ; allowAllUsers:true → run direct ; dmOnly (F1/S1 : le gate couvre TOUS les chats,
//   dmOnly:true = groupe non approuvé refusé SILENCIEUSEMENT — pending enregistré, aucun ack, aucun run) ;
//   migration au boot (S1b : seuls les DM de gateway.json → approved by "migration" ; les groupes
//   historiquement mappés → pending, JAMAIS approved automatiquement + warning au boot) ;
//   S1c : cross-check isPrivate persisté × heuristique (id telegram négatif + isPrivate:true →
//   pending, JAMAIS approved ; slack "d…" minuscule = DM des deux côtés /^d/i) ; les pending
//   by:"migration" sont exclus du plafond MAX_PENDING_PER_PLATFORM (3 groupes migrés + 1 DM → ok) ;
//   TOCTOU : le gate est re-vérifié AVANT l'envoi de la réponse du run en cours (révocation
//   mid-run → aucune réponse envoyée au chat révoqué, audité « after-gate-recheck ») ;
//   validations 400/401/403/404 ; pairing.json en 0600 ; code jamais loggué (audit + logs serveur).
//   S1d : gate de LIVRAISON — sendToPlatform (export B2, utilisé par la livraison cron v9) et
//   ctx.gatewaySend (§24, livraison legacy) re-vérifient le gate avant tout sendReply
//   (isRoomAllowed + isApproved si pairing actif + userGateDenies si pertinent) → refus = aucun
//   envoi, audité « gateway.message.dropped / delivery-gate ». Fix S1d/S3 (675dd3c, fail-closed) :
//   le gate de livraison suit l'état du PAIRING, PAS le live (enabled) de la plateforme —
//   plateforme désactivée + chat non approuvé/révoqué → livraison quand même REFUSÉE ; chat
//   approuvé → livraison OK même plateforme off. `enabled` ne sert plus qu'au gate ENTRANT ;
//   handleCommand re-vérifie gateDeniesAtDrain avant chaque reply() (commande après révocation →
//   aucune réponse) ; whatsapp « …@g.us » = groupe (jamais auto-approuvé) ; chatId hors RE_ID
//   ignorés à la migration.
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.pairing.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pairingCore from '../src/core/pairing.js';
import * as gatewayMod from '../src/features/gateway.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18943;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'P'.repeat(32);
const TG_TOKEN = 'test-bot-token-v9-pairing';

let base; // répertoire temporaire racine
let server; // process fils server.js
let serverLog; // fichier log du serveur courant
let vibeHomeDir;
let tgServer; // mock de l'API Telegram
let tgPort;
const tgQueue = []; // updates en attente côté mock getUpdates
const tgSent = []; // sendMessage reçus côté mock
let fakeVibe;

/* ================= Mock de l'API Telegram ================= */

function startTgMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean); // ['bot<token>', method]
      const method = parts[1] || '';
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (method === 'getUpdates') {
        return json({ ok: true, result: tgQueue.splice(0, tgQueue.length) });
      }
      if (method === 'sendMessage' || method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { tgSent.push(JSON.parse(b)); } catch { /* ignore */ }
          json({ ok: true, result: { message_id: tgSent.length } });
        });
        return;
      }
      json({ ok: false, error: 'not found' }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

/* ================= Harnais serveur (style tests/api.v8.test.js) ================= */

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
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
  };
}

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

async function spawnServer(extraEnv = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...serverEnv(), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    serverLog = path.join(base, `server-${Date.now()}-${attempt}.log`);
    const srvLog = fs.createWriteStream(serverLog);
    server.stdout.on('data', (d) => srvLog.write(d));
    server.stderr.on('data', (d) => srvLog.write(d));
    try {
      await waitHealth(8000);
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
  return { status: r.status, json, text };
}

async function waitFor(cond, timeoutMs = 20000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

let tgUpdateId = 0;
function pushTg(chatId, text, { type = 'private', label = 'T' } = {}) {
  tgUpdateId += 1;
  tgQueue.push({
    update_id: tgUpdateId,
    message: {
      message_id: tgUpdateId,
      date: 1,
      chat: { id: chatId, type, first_name: label, title: type === 'group' ? 'Groupe test' : undefined },
      from: { id: 42, first_name: label },
      text,
    },
  });
}

const acks = () => tgSent.filter((m) => /en attente d'approbation/.test(String(m.text)));
const pongs = () => tgSent.filter((m) => /pong\(/.test(String(m.text)));

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-pairing-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe headless : émet UNE entry assistant qui fait écho au prompt (-p), exit 0
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  tgServer = await startTgMock();
  tgPort = tgServer.address().port;
  await spawnServer();
});

test.after(async () => {
  await stopServer();
  try { tgServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ================= Tests unitaires purs — src/core/pairing.js ================= */

test('core/pairing (unit) : gateApplies — matrice pairingRequired × allowAllUsers (F1/S1 : le gate couvre TOUS les chats, dmOnly ne change plus le périmètre)', () => {
  const st = (config) => ({ ...pairingCore.defaultPairingState(), config });
  // défaut : pairingRequired=true, allowAllUsers=false, dmOnly=true → privé ET groupe verrouillés (F1/S1)
  let s = st({ allowAllUsers: false, pairingRequired: true, dmOnly: true });
  assert.equal(pairingCore.gateApplies(s, true), true);
  assert.equal(pairingCore.gateApplies(s, false), true, 'F1/S1 : un groupe est aussi verrouillé quand dmOnly:true');
  // dmOnly=false → idem (le périmètre du gate ne dépend plus de dmOnly)
  s = st({ allowAllUsers: false, pairingRequired: true, dmOnly: false });
  assert.equal(pairingCore.gateApplies(s, true), true);
  assert.equal(pairingCore.gateApplies(s, false), true);
  // allowAllUsers=true → plus de barrière
  s = st({ allowAllUsers: true, pairingRequired: true, dmOnly: true });
  assert.equal(pairingCore.gateApplies(s, true), false);
  assert.equal(pairingCore.gateApplies(s, false), false);
  // pairingRequired=false → plus de barrière
  s = st({ allowAllUsers: false, pairingRequired: false, dmOnly: true });
  assert.equal(pairingCore.gateApplies(s, true), false);
  assert.equal(pairingCore.gateApplies(s, false), false);
});

test('core/pairing (unit) : registerPending (code stable, created, TTL 1 h + attempts/locked — F1/S1), approveChat, rejectPending, revokeApproved', () => {
  const s = pairingCore.defaultPairingState();
  const r1 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '424242', label: 'T', userId: '42' }, '2026-01-01T00:00:00.000Z');
  assert.equal(r1.created, true);
  assert.equal(r1.reason, 'ok');
  assert.match(r1.entry.code, pairingCore.RE_PAIRING_CODE);
  assert.equal(r1.entry.id, 'telegram:424242');
  assert.equal(r1.entry.firstSeenAt, '2026-01-01T00:00:00.000Z');
  // F1/S1 — péremption 1 h + champs anti-bruteforce persistés
  assert.equal(r1.entry.expiresAt, '2026-01-01T01:00:00.000Z');
  assert.equal(r1.entry.attempts, 0);
  assert.equal(r1.entry.locked, false);
  // 2ᵉ message dans la fenêtre de 1 h : même code, firstSeenAt conservé, label rafraîchi
  const r2 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '424242', label: 'T2', userId: '42' }, '2026-01-01T00:30:00.000Z');
  assert.equal(r2.created, false);
  assert.equal(r2.reason, 'ok');
  assert.equal(r2.entry.code, r1.entry.code);
  assert.equal(r2.entry.firstSeenAt, '2026-01-01T00:00:00.000Z');
  assert.equal(r2.entry.label, 'T2');
  // F1/S1 — après l'expiration (1 h), la demande est purgée et recréée avec un NOUVEAU code
  const r3 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '424242', label: 'T3', userId: '42' }, '2026-01-01T02:00:00.000Z');
  assert.equal(r3.created, true);
  assert.notEqual(r3.entry.code, r1.entry.code);
  assert.equal(r3.entry.firstSeenAt, '2026-01-01T02:00:00.000Z');
  assert.equal(r3.entry.expiresAt, '2026-01-01T03:00:00.000Z');
  assert.equal(pairingCore.isApproved(s, 'telegram', '424242'), false);
  // approve : pending → approved (by admin), label repris du pending
  const ap = pairingCore.approveChat(s, 'telegram', '424242', { by: 'admin', now: '2026-01-03T00:00:00.000Z' });
  assert.equal(ap.by, 'admin');
  assert.equal(ap.label, 'T3');
  assert.equal(ap.approvedAt, '2026-01-03T00:00:00.000Z');
  assert.equal(pairingCore.isApproved(s, 'telegram', '424242'), true);
  assert.equal(Object.keys(s.pending).length, 0);
  // revoke
  assert.equal(pairingCore.revokeApproved(s, 'telegram', '424242'), true);
  assert.equal(pairingCore.isApproved(s, 'telegram', '424242'), false);
  assert.equal(pairingCore.revokeApproved(s, 'telegram', '424242'), false);
  // reject
  pairingCore.registerPending(s, { platform: 'discord', chatId: '555' });
  assert.equal(pairingCore.rejectPending(s, 'discord', '555'), true);
  assert.equal(pairingCore.rejectPending(s, 'discord', '555'), false);
  assert.equal(Object.keys(s.pending).length, 0);
});

test('core/pairing (unit) : migrateFromGateway — S1b/S1c : seuls les DM passent en approved by "migration", les groupes/salons en pending (JAMAIS approved auto), idempotent ; cross-check isPrivate × heuristique', () => {
  const s = pairingCore.defaultPairingState();
  const gw = {
    telegram: { chats: { '111': { sessionId: 's1', title: 'telegram: A' }, '-200': { sessionId: 's2' } } },
    discord: { chats: { '333': { sessionId: 's3', title: 'discord: C' } } }, // snowflake : DM non prouvable → traité comme groupe
    slack: { chats: { 'C01': { sessionId: 's5' }, 'D01': { sessionId: 's6' }, d999: { sessionId: 's7', title: 'slack DM minuscule' } } },
    whatsapp: { chats: { '33612345678': { sessionId: 's4' } } },
  };
  const r = pairingCore.migrateFromGateway(s, gw, '2026-01-01T00:00:00.000Z');
  // DM : telegram:111 (id positif), slack:D01, slack:d999 (minuscule, /^d/i), whatsapp:wa_id → approved ; groupes → pending
  assert.deepEqual(r, { approved: 4, pending: 3 });
  assert.equal(s.migrated, true);
  assert.equal(s.approved['telegram:111'].by, 'migration');
  assert.equal(s.approved['telegram:111'].label, 'telegram: A');
  assert.equal(s.approved['slack:D01'].by, 'migration');
  assert.equal(s.approved['slack:d999'].by, 'migration', 'S1c : slack "d999" minuscule = DM → approved (casse harmonisée)');
  assert.equal(s.approved['whatsapp:33612345678'].by, 'migration');
  // groupes/salons → JAMAIS approved automatiquement, pending avec code (TTL 1 h) + by "migration"
  for (const [key, p, id] of [['telegram:-200', 'telegram', '-200'], ['discord:333', 'discord', '333'], ['slack:C01', 'slack', 'C01']]) {
    assert.equal(s.approved[key], undefined, `${key} jamais approuvé automatiquement (S1b)`);
    assert.ok(s.pending[key], `${key} passé en pending`);
    assert.match(s.pending[key].code, pairingCore.RE_PAIRING_CODE);
    assert.equal(s.pending[key].locked, false);
    assert.equal(s.pending[key].expiresAt, '2026-01-01T01:00:00.000Z');
    assert.equal(s.pending[key].by, 'migration', 'S1c : pending migré marqué by:"migration" (exclu du plafond MAX_PENDING_PER_PLATFORM)');
    assert.equal(pairingCore.isApproved(s, p, id), false);
  }
  // S1c — cross-check : isPrivate:true persisté sur un id telegram NÉGATIF (contradiction avec
  // l'heuristique) → JAMAIS auto-approuvé → pending, même avec isPrivate:true
  const s2 = pairingCore.defaultPairingState();
  const gw2 = { telegram: { chats: { '-300': { sessionId: 'sx', isPrivate: true }, '42': { sessionId: 'sy', isPrivate: true } } }, discord: {}, slack: {}, whatsapp: {} };
  assert.deepEqual(pairingCore.migrateFromGateway(s2, gw2, '2026-01-01T00:00:00.000Z'), { approved: 1, pending: 1 });
  assert.equal(s2.approved['telegram:-300'], undefined, 'S1c : id négatif + isPrivate:true → PAS approved (champ non cru)');
  assert.ok(s2.pending['telegram:-300'], '→ pending');
  assert.equal(s2.pending['telegram:-300'].by, 'migration');
  assert.equal(s2.approved['telegram:42'].by, 'migration', 'DM cohérent (isPrivate:true + heuristique privée) → approved');
  // heuristique defaultIsPrivateChat (slack insensible à la casse des deux côtés)
  assert.equal(pairingCore.defaultIsPrivateChat('telegram', '42'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('telegram', '-100123'), false);
  assert.equal(pairingCore.defaultIsPrivateChat('slack', 'D0123'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('slack', 'd0123'), true); // S1c — minuscule
  assert.equal(pairingCore.defaultIsPrivateChat('slack', 'C0123'), false);
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', '33612345678'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('discord', '123456789012345678'), false); // non prouvable → conservateur
  // idempotent : 2ᵉ appel → {0,0}, rien ne change
  assert.deepEqual(pairingCore.migrateFromGateway(s, gw), { approved: 0, pending: 0 });
  assert.equal(Object.keys(s.approved).length, 4);
  assert.equal(Object.keys(s.pending).length, 3);
});

test('core/pairing (unit) : S1d — whatsapp « …@g.us » = groupe (jamais privé) ; migrateFromGateway ignore les chatId hors RE_ID (« abc!! », « …@g.us »)', () => {
  // S1d — heuristique whatsapp : privé UNIQUEMENT si l'id ne contient pas « @ »
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', '33612345678'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', '120363024@g.us'), false, '« …@g.us » = groupe WhatsApp → JAMAIS privé');
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', 'x@g.us'), false);
  // S1d — migration : chatId hors RE_ID ignorés (ni approved ni pending)
  const s = pairingCore.defaultPairingState();
  const gw = {
    telegram: { chats: { 'abc!!': { sessionId: 'x1', isPrivate: true }, '555': { sessionId: 'x2', isPrivate: true }, '-100': { sessionId: 'x3' } } },
    discord: {}, slack: {},
    whatsapp: { chats: { '120363024@g.us': { sessionId: 'x4', isPrivate: true }, '33611223344': { sessionId: 'x5' } } },
  };
  const r = pairingCore.migrateFromGateway(s, gw, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(r, { approved: 2, pending: 1 }); // approved: telegram:555 + whatsapp:33611223344 ; pending: telegram:-100
  assert.equal(s.approved['telegram:555'].by, 'migration');
  assert.equal(s.approved['whatsapp:33611223344'].by, 'migration');
  assert.ok(s.pending['telegram:-100']);
  assert.equal(s.approved['telegram:abc!!'], undefined, 'chatId « abc!! » jamais approved');
  assert.equal(s.pending['telegram:abc!!'], undefined, 'chatId « abc!! » ignoré à la migration (pas de pending)');
  assert.equal(s.approved['whatsapp:120363024@g.us'], undefined, 'S1d : « …@g.us » JAMAIS auto-approuvé');
  assert.equal(s.pending['whatsapp:120363024@g.us'], undefined, '« …@g.us » ignoré (hors RE_ID)');
  assert.ok(!Object.keys(s.approved).some((k) => k.includes('!') || k.includes('@')));
  assert.ok(!Object.keys(s.pending).some((k) => k.includes('!') || k.includes('@')));
});

test('core/pairing (unit) : S1c — slots pending by:"migration" exclus de MAX_PENDING_PER_PLATFORM (3 groupes migrés + nouveau DM → ok)', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-01-01T00:00:00.000Z';
  const gw = { telegram: { chats: { '-11': { sessionId: 'a' }, '-22': { sessionId: 'b' }, '-33': { sessionId: 'c' } } } };
  assert.deepEqual(pairingCore.migrateFromGateway(s, gw, now), { approved: 0, pending: 3 });
  // plafond atteint (3) mais les 3 sont by:"migration" → un DM légitime crée sa demande
  const r1 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '900001', label: 'DM', userId: '42' }, now);
  assert.equal(r1.reason, 'ok', '3 groupes migrés ne bloquent pas la demande d\'un DM (pas max_pending)');
  assert.equal(r1.created, true);
  assert.equal(r1.entry.by, undefined);
  assert.equal(pairingCore.registerPending(s, { platform: 'telegram', chatId: '900002' }, now).reason, 'ok');
  assert.equal(pairingCore.registerPending(s, { platform: 'telegram', chatId: '900003' }, now).reason, 'ok');
  // 4ᵉ demande normale → max_pending (compteur hors migration = 3)
  const r4 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '900004' }, now);
  assert.equal(r4.reason, 'max_pending');
  assert.equal(r4.entry, null);
  assert.equal(Object.keys(s.pending).length, 6);
  // après normalize (reboot), by:"migration" est conservé → l'exclusion tient (3 migrés seuls → DM ok)
  const onlyMig = { 'telegram:-11': s.pending['telegram:-11'], 'telegram:-22': s.pending['telegram:-22'], 'telegram:-33': s.pending['telegram:-33'] };
  const st = pairingCore.normalizePairingState(JSON.parse(JSON.stringify({ migrated: true, pending: onlyMig, approved: {} })));
  assert.equal(st.pending['telegram:-11'].by, 'migration');
  assert.equal(pairingCore.registerPending(st, { platform: 'telegram', chatId: '900010' }, now).reason, 'ok', 'après reload : 3 pending by:"migration" seuls → un DM passe encore');
});

test('core/pairing (unit) : applyConfigPatch — booléens stricts, champs inconnus refusés', () => {
  const cfg = pairingCore.defaultPairingConfig();
  assert.deepEqual(pairingCore.applyConfigPatch(cfg, { allowAllUsers: true }).config, { allowAllUsers: true, pairingRequired: true, dmOnly: true });
  assert.equal(pairingCore.applyConfigPatch(cfg, { allowAllUsers: 'oui' }).ok, false);
  assert.equal(pairingCore.applyConfigPatch(cfg, { inconnu: true }).ok, false);
  assert.equal(pairingCore.applyConfigPatch(cfg, 'x').ok, false);
  assert.equal(pairingCore.applyConfigPatch(cfg, {}).ok, true);
  // le config d'origine n'est pas muté
  assert.deepEqual(cfg, { allowAllUsers: false, pairingRequired: true, dmOnly: true });
});

test('core/pairing (unit) : generateCode — 6 car. alphanum ; store : roundtrip 0600 atomique + normalize stricte', () => {
  for (let i = 0; i < 200; i++) assert.match(pairingCore.generateCode(), pairingCore.RE_PAIRING_CODE);
  assert.equal(pairingCore.isPairingPlatform('telegram'), true);
  // Bloc B2 : signal/matrix sont DESORMAIS des plateformes de pairing (PAIRING_PLATFORMS) —
  // la sonde « plateforme inconnue » porte sur 'sms', toujours inconnue.
  assert.equal(pairingCore.isPairingPlatform('signal'), true);
  assert.equal(pairingCore.isPairingPlatform('matrix'), true);
  assert.equal(pairingCore.isPairingPlatform('sms'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-pairing-store-'));
  try {
    const file = path.join(dir, 'pairing.json');
    const st = pairingCore.createPairingStore(file);
    assert.equal(st.data.migrated, false); // fichier absent → défaut
    pairingCore.registerPending(st.data, { platform: 'telegram', chatId: '9', label: 'x' });
    pairingCore.approveChat(st.data, 'slack', 'C01', { by: 'admin' });
    st.persist();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // roundtrip
    const st2 = pairingCore.createPairingStore(file);
    assert.equal(Object.keys(st2.data.pending).length, 1);
    assert.equal(st2.data.approved['slack:C01'].by, 'admin');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // JSON invalide → défaut ; entrée mal formée (mauvais code) ignorée par normalize
    fs.writeFileSync(file, '{ pas du json', { mode: 0o600 });
    const st3 = pairingCore.createPairingStore(file);
    assert.deepEqual(st3.data, pairingCore.defaultPairingState());
    fs.writeFileSync(file, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: true, pairingRequired: 'oui', dmOnly: false },
      pending: { 'telegram:9': { id: 'telegram:9', platform: 'telegram', chatId: '9', code: '!!bad', firstSeenAt: 'x' }, 'evil': { platform: 'telegram', chatId: '9', code: 'ABC123' } },
      approved: { 'telegram:9': { platform: 'telegram', chatId: '9', label: 'ok', approvedAt: 't', by: 'migration' } },
    }), { mode: 0o600 });
    const st4 = pairingCore.createPairingStore(file);
    assert.equal(st4.data.migrated, true);
    assert.equal(st4.data.config.allowAllUsers, true);
    assert.equal(st4.data.config.pairingRequired, true); // non-booléen → défaut
    assert.equal(st4.data.config.dmOnly, false);
    assert.equal(Object.keys(st4.data.pending).length, 0); // code invalide / clé incohérente → ignorés
    assert.equal(st4.data.approved['telegram:9'].by, 'migration');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================= Export sendToPlatform (B3 l'importe en lecture seule) ================= */

test('sendToPlatform (export gateway.js) : S1d/S3 — chat approuvé → envoi OK même plateforme OFF (le gate suit le pairing, pas enabled) ; chat non approuvé → false + audit « delivery-gate » ; 404/503/400', async () => {
  // register dans le process de test avec un ctx mock (les plateformes lisent l'env à ce moment)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-gw-unit-'));
  const savedEnv = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = 'unit-tok';
  process.env.VIBECODEWEB_TELEGRAM_API_BASE = `http://127.0.0.1:${tgPort}`;
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '1';
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  try {
    // S1d/S3 (675dd3c) — aucun gateway.json ici → plateforme telegram OFF (enabled:false), MAIS le
    // pairing reste actif (config par défaut) : le gate de livraison ne dépend plus de enabled.
    // On seed pairing.json avec le chat 424242 APPROUVÉ → la livraison sortante passe quand même.
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'pairing.json'), JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {},
      approved: { 'telegram:424242': { platform: 'telegram', chatId: '424242', label: 'T', approvedAt: new Date().toISOString(), by: 'admin' } },
    }), { mode: 0o600 });
    const audits = [];
    const mock = {
      app: { get() {}, post() {}, put() {}, patch() {}, delete() {} },
      config: { homeDir: path.join(dir, 'home'), dataDir: path.join(dir, 'data'), defaultModel: 'm', defaultAgent: '', defaultApproval: 'smart-approve' },
      store: { getSettings: () => ({}), getSession: () => null, insertSession() {}, saveSession() {} },
      logger: { info() {}, warn() {}, error() {}, audit(i, a, t, s) { audits.push([i, a, t, s]); } },
      vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => ({}), stopSession: () => false },
      auth: { authenticate: () => true },
    };
    gatewayMod.register(mock);
    // envoi OK vers le mock Telegram (chat approuvé, plateforme off : le pairing est actif mais le chat passe)
    const before = tgSent.length;
    const ok = await gatewayMod.sendToPlatform(mock, 'telegram', '424242', 'hello depuis sendToPlatform');
    assert.equal(ok, true);
    assert.ok(tgSent.length > before);
    assert.equal(String(tgSent[tgSent.length - 1].chat_id), '424242');
    assert.equal(String(tgSent[tgSent.length - 1].text), 'hello depuis sendToPlatform');
    // S1d/S3 — même plateforme OFF, un chat NON approuvé reste REFUSÉ (fail-closed, indépendant de enabled)
    const beforeNA = tgSent.length;
    const okNA = await gatewayMod.sendToPlatform(mock, 'telegram', '777777', 'hello non approuvé');
    assert.equal(okNA, false, 'S1d/S3 : plateforme off + chat non approuvé → sendToPlatform = false');
    assert.equal(tgSent.length, beforeNA, 'S1d/S3 : aucun sendMessage parti vers le chat non approuvé même plateforme off');
    assert.ok(
      audits.some((a) => a[1] === 'gateway.message.dropped' && a[2] === 'telegram:777777' && a[3] === 'delivery-gate'),
      'S1d/S3 : audit « gateway.message.dropped / delivery-gate » même plateforme off (clé platform:chatId, jamais de contenu)'
    );
    // plateforme inconnue → 404
    await assert.rejects(() => gatewayMod.sendToPlatform(mock, 'signal', '1', 'x'), (e) => e.status === 404 && e.code === 'not_found');
    // plateforme non configurée (pas de token discord) → 503
    await assert.rejects(() => gatewayMod.sendToPlatform(mock, 'discord', '123', 'x'), (e) => e.status === 503 && e.code === 'not_configured');
    // chatId invalide → 400 ; texte vide → 400 ; maxLen optionnel → 400
    await assert.rejects(() => gatewayMod.sendToPlatform(mock, 'telegram', 'bad!!', 'x'), (e) => e.status === 400);
    await assert.rejects(() => gatewayMod.sendToPlatform(mock, 'telegram', '424242', '   '), (e) => e.status === 400);
    await assert.rejects(() => gatewayMod.sendToPlatform(mock, 'telegram', '424242', 'abcdef', { maxLen: 3 }), (e) => e.status === 400);
  } finally {
    for (const k of ['TELEGRAM_BOT_TOKEN', 'VIBECODEWEB_TELEGRAM_API_BASE', 'VIBECODEWEB_GATEWAY_POLL_SEC']) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S1d/S3 (unit) — sendToPlatform : gate de livraison avant tout sendReply, INDÉPENDANT de enabled (fix 675dd3c, fail-closed) — plateforme live : chat non approuvé → false + audit « delivery-gate », aucun envoi ; chat approuvé → true ; plateforme OFF : chat non approuvé → false + audit « delivery-gate », aucun envoi ; chat approuvé → true (livraison OK)', async () => {
  const savedEnv = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = 'unit-tok-s1d';
  process.env.VIBECODEWEB_TELEGRAM_API_BASE = `http://127.0.0.1:${tgPort}`;
  // poll à 3600 s : le poller in-process ne doit PAS vider tgQueue (partagé avec le serveur fils
  // des tests d'intégration) — la gate de livraison suit l'état du PAIRING (pairing.json),
  // indépendant de enabled (fix S1d/S3), pas le poller
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '3600';
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  const mkMock = (dir, audits) => ({
    app: { get() {}, post() {}, put() {}, patch() {}, delete() {} },
    config: { homeDir: path.join(dir, 'home'), dataDir: path.join(dir, 'data'), defaultModel: 'm', defaultAgent: '', defaultApproval: 'smart-approve' },
    store: { getSettings: () => ({}), getSession: () => null, insertSession() {}, saveSession() {} },
    logger: { info() {}, warn() {}, error() {}, audit(i, a, t, s) { audits.push([i, a, t, s]); } },
    vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => ({}), stopSession: () => false },
    auth: { authenticate: () => true },
  });
  const dirs = [];
  try {
    // (1) plateforme LIVE (enabled:true) + pairing actif (config défaut) + chat NON approuvé → refus
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-gw-s1d-'));
    dirs.push(dir1);
    fs.mkdirSync(path.join(dir1, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir1, 'data', 'gateway.json'), JSON.stringify({
      telegram: { enabled: true, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(dir1, 'data', 'pairing.json'), JSON.stringify({
      migrated: true, config: { allowAllUsers: false, pairingRequired: true, dmOnly: true }, pending: {}, approved: {},
    }), { mode: 0o600 });
    const audits1 = [];
    const m1 = mkMock(dir1, audits1);
    gatewayMod.register(m1);
    const before1 = tgSent.length;
    const ok1 = await gatewayMod.sendToPlatform(m1, 'telegram', '424242', 'hello gate s1d');
    assert.equal(ok1, false, 'S1d : chat non approuvé + plateforme live + pairing actif → livraison REFUSÉE (false)');
    assert.equal(tgSent.length, before1, 'S1d : AUCUN sendMessage parti vers le chat non approuvé');
    assert.ok(
      audits1.some((a) => a[1] === 'gateway.message.dropped' && a[2] === 'telegram:424242' && a[3] === 'delivery-gate'),
      'S1d : audit « gateway.message.dropped / delivery-gate » (clé platform:chatId, jamais de contenu)'
    );

    // (2) même serveur, chat approuvé (pairing.json ré-écrit) → livraison OK
    fs.writeFileSync(path.join(dir1, 'data', 'pairing.json'), JSON.stringify({
      migrated: true, config: { allowAllUsers: false, pairingRequired: true, dmOnly: true }, pending: {},
      approved: { 'telegram:424242': { platform: 'telegram', chatId: '424242', label: 'T', approvedAt: new Date().toISOString(), by: 'admin' } },
    }), { mode: 0o600 });
    const audits2 = [];
    const m2 = mkMock(dir1, audits2);
    gatewayMod.register(m2); // relit pairing.json (chat approuvé)
    const before2 = tgSent.length;
    const ok2 = await gatewayMod.sendToPlatform(m2, 'telegram', '424242', 'hello approuvé s1d');
    assert.equal(ok2, true, 'chat approuvé → livraison OK');
    assert.equal(tgSent.length, before2 + 1);
    assert.equal(String(tgSent[tgSent.length - 1].chat_id), '424242');
    assert.equal(String(tgSent[tgSent.length - 1].text), 'hello approuvé s1d');
    assert.ok(!audits2.some((a) => a[1] === 'gateway.message.dropped'), 'pas de drop quand le gate passe');

    // (3) plateforme DÉSACTIVÉE (gateway.json absent → enabled:false) — RÉSIDU S1d/S3 (675dd3c) :
    // le gate de livraison ne dépend PLUS de enabled (fail-closed) — `enabled` ne sert plus qu'au
    // gate ENTRANT (poll off / webhook 404). Chat NON approuvé → livraison REFUSÉE (false, aucun
    // envoi, audité « delivery-gate ») ; chat approuvé → livraison OK quand même (pairing actif).
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-gw-s1d-off-'));
    dirs.push(dir3);
    fs.mkdirSync(path.join(dir3, 'data'), { recursive: true });
    // pairing.json par défaut (gate actif : pairingRequired=true, allowAllUsers=false) + aucun chat approuvé
    fs.writeFileSync(path.join(dir3, 'data', 'pairing.json'), JSON.stringify({
      migrated: true, config: { allowAllUsers: false, pairingRequired: true, dmOnly: true }, pending: {}, approved: {},
    }), { mode: 0o600 });
    const audits3 = [];
    const m3 = mkMock(dir3, audits3);
    gatewayMod.register(m3);
    const before3 = tgSent.length;
    const ok3 = await gatewayMod.sendToPlatform(m3, 'telegram', '424242', 'hello off non approuvé s1d');
    assert.equal(ok3, false, 'S1d/S3 : plateforme OFF + chat NON approuvé → sendToPlatform = false (fail-closed, indépendant de enabled)');
    assert.equal(tgSent.length, before3, 'S1d/S3 : AUCUN sendMessage parti vers le chat non approuvé même plateforme off');
    assert.ok(
      audits3.some((a) => a[1] === 'gateway.message.dropped' && a[2] === 'telegram:424242' && a[3] === 'delivery-gate'),
      'S1d/S3 : audit « gateway.message.dropped / delivery-gate » même plateforme off (clé platform:chatId, jamais de contenu)'
    );

    // (3b) même plateforme OFF, chat APPROUVÉ (pairing.json ré-écrit) → livraison OK (le pairing est actif)
    fs.writeFileSync(path.join(dir3, 'data', 'pairing.json'), JSON.stringify({
      migrated: true, config: { allowAllUsers: false, pairingRequired: true, dmOnly: true }, pending: {},
      approved: { 'telegram:424242': { platform: 'telegram', chatId: '424242', label: 'T', approvedAt: new Date().toISOString(), by: 'admin' } },
    }), { mode: 0o600 });
    const audits3b = [];
    const m3b = mkMock(dir3, audits3b);
    gatewayMod.register(m3b); // relit pairing.json (chat approuvé)
    const before3b = tgSent.length;
    const ok3b = await gatewayMod.sendToPlatform(m3b, 'telegram', '424242', 'hello off approuvé s1d');
    assert.equal(ok3b, true, 'S1d/S3 : plateforme OFF + chat approuvé → livraison OK (le gate suit l\'état du pairing, pas enabled)');
    assert.equal(tgSent.length, before3b + 1);
    assert.equal(String(tgSent[tgSent.length - 1].chat_id), '424242');
    assert.equal(String(tgSent[tgSent.length - 1].text), 'hello off approuvé s1d');
    assert.ok(!audits3b.some((a) => a[1] === 'gateway.message.dropped'), 'pas de drop quand le gate passe');
  } finally {
    for (const k of ['TELEGRAM_BOT_TOKEN', 'VIBECODEWEB_TELEGRAM_API_BASE', 'VIBECODEWEB_GATEWAY_POLL_SEC']) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});

/* ================= Intégration HTTP — serveur réel + mock Telegram ================= */

test('pairing API de base : auth 401 / CSRF 403, config par défaut, pairing.json 0600, gateway telegram toggle', async () => {
  // sans auth → 401 ; sans X-Requested-With sur une mutation → 403
  assert.equal((await api('GET', '/api/pairing', undefined, { auth: false })).status, 401);
  assert.equal((await api('PATCH', '/api/pairing/config', { dmOnly: false }, { xw: false })).status, 403);
  const g = await api('GET', '/api/pairing');
  assert.equal(g.status, 200);
  assert.deepEqual(g.json.config, { allowAllUsers: false, pairingRequired: true, dmOnly: true });
  assert.deepEqual(g.json.pending, []);
  assert.deepEqual(g.json.approved, []); // data dir neuf → migration lancée, aucun chat à migrer
  // pairing.json créé au boot, 0600
  const pf = path.join(base, 'data', 'pairing.json');
  assert.ok(fs.existsSync(pf));
  assert.equal(fs.statSync(pf).mode & 0o777, 0o600);
  const raw = JSON.parse(fs.readFileSync(pf, 'utf8'));
  assert.equal(raw.migrated, true);
  // gateway telegram configurée (mock) + toggle on
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.configured, true);
  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.telegram.enabled, true);
});

test('gate pairing : chat inconnu (polling Telegram réel) → pending + acquittement UNE fois + AUCUN run', async () => {
  pushTg(424242, 'salut pairing', { type: 'private', label: 'Toto' });
  const got = await waitFor(() => acks().some((m) => String(m.chat_id) === '424242'));
  assert.ok(got, 'acquittement « en attente d\'approbation » reçu par le mock');
  assert.match(String(acks()[0].text), /Message bien reçu — en attente d'approbation par l'administrateur Skiron/);

  const g = await api('GET', '/api/pairing');
  assert.equal(g.json.pending.length, 1);
  const p = g.json.pending[0];
  assert.equal(p.platform, 'telegram');
  assert.equal(p.chatId, '424242');
  assert.equal(p.id, 'telegram:424242');
  assert.match(p.code, pairingCore.RE_PAIRING_CODE);
  assert.equal(p.label, 'Toto');
  assert.equal(p.userId, '42');
  assert.ok(p.firstSeenAt);

  // AUCUN run : pas de session gateway créée, pas de mapping, pas de pong
  const chats = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(chats.json.chats.find((c) => c.chatId === '424242'), undefined);
  const sessions = await api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'), 'aucune session créée pour un chat non approuvé');
  assert.equal(pongs().length, 0);

  // 2ᵉ message (route test, déterministe) : pending mis à jour, PAS de nouvel acquittement
  const ackCount = acks().length;
  const t = await api('POST', '/api/gateway/telegram/test', { chatId: '424242', text: 'encore un message' });
  assert.equal(t.status, 202);
  assert.equal(t.json.enqueued, false); // rien n'est enfilé : pas de run
  assert.equal(acks().length, ackCount, 'acquittement envoyé UNE fois seulement');
  const g2 = await api('GET', '/api/pairing');
  assert.equal(g2.json.pending.length, 1);
  assert.equal(g2.json.pending[0].code, p.code, 'code conservé au renouvellement de la demande');

  // le code est dans pairing.json (UI admin) mais JAMAIS dans audit.log ni les logs serveur
  const onDisk = fs.readFileSync(path.join(base, 'data', 'pairing.json'), 'utf8');
  assert.ok(onDisk.includes(p.code));
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('gateway.pairing.pending'));
  assert.ok(!audit.includes(p.code), 'le code de pairing ne doit jamais être audité');
  assert.ok(!audit.includes(TG_TOKEN), 'le token Telegram ne doit jamais être loggué');
  const slog = fs.readFileSync(serverLog, 'utf8');
  assert.ok(!slog.includes(p.code), 'le code ne doit jamais apparaître dans les logs serveur');
});

test('pairing config : validations 400 + dmOnly (F1/S1 : gate sur tous les chats ; groupe non approuvé refusé, silencieux si dmOnly:true)', async () => {
  assert.equal((await api('PATCH', '/api/pairing/config', { allowAllUsers: 'oui' })).status, 400);
  assert.equal((await api('PATCH', '/api/pairing/config', { inconnu: true })).status, 400);
  assert.equal((await api('PATCH', '/api/pairing/config', 'x')).status, 400);
  const ok = await api('PATCH', '/api/pairing/config', { dmOnly: false });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.config.dmOnly, false);
  assert.equal(ok.json.config.allowAllUsers, false);
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('pairing.config'));

  // dmOnly:false → un chat de GROUPE est verrouillé comme un DM, AVEC acquittement (pas silencieux)
  await api('POST', '/api/gateway/telegram/test', { chatId: '-100888', text: 'groupe verrouillé', isPrivate: false, label: 'G' });
  let g = await api('GET', '/api/pairing');
  assert.ok(g.json.pending.some((p) => p.chatId === '-100888'), 'groupe en pending quand dmOnly:false');
  assert.ok(acks().some((m) => String(m.chat_id) === '-100888'), 'dmOnly:false → acquittement aussi envoyé dans le groupe');

  // retour dmOnly:true → F1/S1 : le groupe non approuvé est REFUSÉ (pending enregistré pour l'admin)
  // mais SILENCIEUSEMENT (aucun acquittement) et AUCUN run
  const back = await api('PATCH', '/api/pairing/config', { dmOnly: true });
  assert.equal(back.status, 200);
  assert.equal(back.json.config.dmOnly, true);
  await api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '-100888' });
  pushTg(-100999, 'salut le groupe', { type: 'group', label: 'Groupe' });
  const gotPending = await waitFor(async () => {
    const r = await api('GET', '/api/pairing');
    return r.json.pending.some((p) => p.chatId === '-100999');
  });
  assert.ok(gotPending, 'F1/S1 : groupe non approuvé → demande enregistrée (visible de l\'admin) même avec dmOnly:true');
  await new Promise((r) => setTimeout(r, 2500)); // laisser passer 2 polls
  assert.ok(!acks().some((m) => String(m.chat_id) === '-100999'), 'dmOnly:true → AUCUN acquittement dans le groupe (refus silencieux)');
  assert.ok(!pongs().some((m) => String(m.chat_id) === '-100999'), 'F1/S1 : dmOnly:true → AUCUN run pour un groupe non approuvé');
  const chats = await api('GET', '/api/gateway/telegram/chats');
  assert.ok(!chats.json.chats.some((c) => c.chatId === '-100999'), 'pas de mapping de room pour un groupe non approuvé');
  const sessions = await api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'), 'aucune session créée pour un groupe non approuvé');
});

test('approve : 200 + approved + bienvenue envoyée au chat + run ensuite ; validations 400', async () => {
  // validations du body
  // Bloc B2 : 'signal' est désormais une plateforme de pairing connue — la sonde « plateforme
  // inconnue → 400 » porte sur 'sms'. L'approbation signal/matrix passe par les routes dédiées
  // /api/gateway/<plateforme>/pairing/* (bloc B2, fichiers pairing-<plateforme>.json dédiés).
  assert.equal((await api('POST', '/api/pairing/approve', { platform: 'sms', chatId: '1' })).status, 400);
  assert.equal((await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: 'bad!!' })).status, 400);
  assert.equal((await api('POST', '/api/pairing/approve', { platform: 'telegram' })).status, 400);

  const before = tgSent.length;
  const ap = await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '424242' });
  assert.equal(ap.status, 200);
  assert.equal(ap.json.approved.platform, 'telegram');
  assert.equal(ap.json.approved.chatId, '424242');
  assert.equal(ap.json.approved.by, 'admin');
  assert.ok(ap.json.approved.approvedAt);
  const g = await api('GET', '/api/pairing');
  assert.equal(g.json.pending.find((p) => p.chatId === '424242'), undefined, 'pending consommé par l\'approve');
  assert.ok(g.json.approved.some((a) => a.chatId === '424242' && a.by === 'admin'));
  // message de bienvenue envoyé au chat
  assert.ok(tgSent.slice(before).some((m) => /approuv/i.test(String(m.text))), 'bienvenue envoyée au chat approuvé');
  // audit sans le code
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('pairing.approve'));

  // message suivant → run (pas de barrière) → pong
  pushTg(424242, 'bonjour après approbation', { type: 'private', label: 'Toto' });
  const ran = await waitFor(() => pongs().some((m) => /bonjour après approbation/.test(String(m.text))));
  assert.ok(ran, 'run lancé après approbation');
  const chats = await api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c) => c.chatId === '424242');
  assert.ok(chat, 'mapping créé après approbation');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200);
  assert.equal(sess.json.session.gateway, 'telegram');
  assert.ok(sess.json.session.entries.length >= 1);
  // commande bot toujours OK pour un chat approuvé
  const n0 = tgSent.length;
  await api('POST', '/api/gateway/telegram/test', { chatId: '424242', text: '/help' });
  assert.ok(tgSent.slice(n0).some((m) => /commandes/.test(String(m.text))));
});

test('reject : pending supprimé, pas de run ; nouvelle demande → nouveau code + nouvel acquittement', async () => {
  // chat 888 inconnu → pending + ack
  await api('POST', '/api/gateway/telegram/test', { chatId: '888', text: 'demande 888' });
  let g = await api('GET', '/api/pairing');
  const p888 = g.json.pending.find((p) => p.chatId === '888');
  assert.ok(p888);
  const ackCount = acks().filter((m) => String(m.chat_id) === '888').length;
  assert.equal(ackCount, 1);
  // reject → ok, pending supprimé, aucun run (pas de pong pour 888)
  const rj = await api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '888' });
  assert.equal(rj.status, 200);
  assert.equal(rj.json.ok, true);
  g = await api('GET', '/api/pairing');
  assert.equal(g.json.pending.find((p) => p.chatId === '888'), undefined);
  assert.equal(pongs().filter((m) => String(m.chat_id) === '888').length, 0);
  // nouvelle demande → pending recréé avec un NOUVEAU code + nouvel acquittement
  // (texte ≠ code de 6 car. : un message « encore » seul serait traité comme une tentative de code F1/S1)
  await api('POST', '/api/gateway/telegram/test', { chatId: '888', text: 'encore un message' });
  g = await api('GET', '/api/pairing');
  const p888b = g.json.pending.find((p) => p.chatId === '888');
  assert.ok(p888b);
  assert.notEqual(p888b.code, p888.code);
  assert.equal(acks().filter((m) => String(m.chat_id) === '888').length, 2);
  // cleanup
  await api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '888' });
});

test('allowAllUsers:true → run direct sans pending ; retour à false', async () => {
  const cfg = await api('PATCH', '/api/pairing/config', { allowAllUsers: true });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.config.allowAllUsers, true);
  pushTg(999, 'run direct allowAll', { type: 'private', label: 'Neuf' });
  const ran = await waitFor(() => pongs().some((m) => /run direct allowAll/.test(String(m.text))));
  assert.ok(ran, 'allowAllUsers:true → aucun pending, run direct');
  const g = await api('GET', '/api/pairing');
  assert.ok(!g.json.pending.some((p) => p.chatId === '999'));
  const back = await api('PATCH', '/api/pairing/config', { allowAllUsers: false });
  assert.equal(back.status, 200);
  assert.equal(back.json.config.allowAllUsers, false);
});

test('revoke : DELETE /api/pairing/approved/:platform/:chatId → 200 puis 404 ; chat re-verrouillé', async () => {
  const del = await api('DELETE', '/api/pairing/approved/telegram/424242');
  assert.equal(del.status, 200);
  assert.equal(del.json.ok, true);
  assert.equal((await api('DELETE', '/api/pairing/approved/telegram/424242')).status, 404);
  assert.equal((await api('DELETE', '/api/pairing/approved/signal/1')).status, 404); // plateforme inconnue
  assert.equal((await api('DELETE', '/api/pairing/approved/telegram/bad!!')).status, 400);
  // le chat 424242 est à nouveau non approuvé → barrière
  const ackBefore = acks().filter((m) => String(m.chat_id) === '424242').length;
  await api('POST', '/api/gateway/telegram/test', { chatId: '424242', text: 'je reviens' });
  const g = await api('GET', '/api/pairing');
  assert.ok(g.json.pending.some((p) => p.chatId === '424242'), 'chat révoqué → retour en pending');
  assert.equal(acks().filter((m) => String(m.chat_id) === '424242').length, ackBefore + 1);
  // re-approve pour la suite (migration)
  assert.equal((await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '424242' })).status, 200);
});

test('migration au boot : pairing.json absent + chats connus de gateway.json → S1b : DM approved by "migration", GROUPE → pending (jamais approved auto) + warning au boot, puis run direct en DM', async () => {
  // un chat explicitement mappé par l'admin (écrit dans gateway.json)
  const link = await api('POST', '/api/gateway/telegram/chats', { chatId: '555000', label: 'Migration' });
  assert.equal(link.status, 201);
  // un GROUPE historiquement mappé (id négatif telegram, pas de champ isPrivate → heuristique groupe)
  const linkG = await api('POST', '/api/gateway/telegram/chats', { chatId: '-100777', label: 'Groupe Mig' });
  assert.equal(linkG.status, 201);

  // arrêt du serveur, suppression de pairing.json (simule un état pré-v9), reboot
  await stopServer();
  fs.unlinkSync(path.join(base, 'data', 'pairing.json'));
  await spawnServer();

  const g = await api('GET', '/api/pairing');
  assert.equal(g.status, 200);
  // S1b — chats privés connus (424242, 999, 555000) pré-approuvés par la migration
  // (-100999 n'a jamais de mapping : F1/S1, un groupe non approuvé ne lance aucun run)
  for (const id of ['424242', '999', '555000']) {
    const a = g.json.approved.find((x) => x.chatId === id && x.platform === 'telegram');
    assert.ok(a, `chat privé ${id} pré-approuvé par migration`);
    assert.equal(a.by, 'migration');
  }
  // S1b — le groupe historiquement mappé N'EST PAS approuvé : il est en pending (code 1 h)
  assert.ok(!g.json.approved.some((x) => x.chatId === '-100777'), 'S1b : un groupe n\'est JAMAIS approuvé automatiquement par la migration');
  const pendG = g.json.pending.find((x) => x.platform === 'telegram' && x.chatId === '-100777');
  assert.ok(pendG, 'groupe migré → pending (ré-approbation explicite requise)');
  assert.match(pendG.code, pairingCore.RE_PAIRING_CODE);
  assert.equal(pendG.locked, false);
  assert.ok(pendG.expiresAt);
  assert.equal(g.json.pending.length, 1);
  // warning au boot invitant à ré-approuver le groupe
  const slog = fs.readFileSync(serverLog, 'utf8');
  assert.ok(/NON approuvé/i.test(slog) && /ré-approuvez/i.test(slog), 'warning au boot : ré-approuver explicitement les groupes migrés');
  // persistance 0600
  const pf = path.join(base, 'data', 'pairing.json');
  assert.equal(fs.statSync(pf).mode & 0o777, 0o600);
  const raw = JSON.parse(fs.readFileSync(pf, 'utf8'));
  assert.equal(raw.migrated, true);

  // DM migré → run direct (plus de barrière)
  pushTg(555000, 'salut après migration', { type: 'private', label: 'Migration' });
  const ran = await waitFor(() => pongs().some((m) => /salut après migration/.test(String(m.text))));
  assert.ok(ran, 'DM migré approuvé → run direct sans nouvelle approbation');
  // le groupe migré (pending) → AUCUN run, silence (dmOnly:true)
  pushTg(-100777, 'message dans le groupe migré', { type: 'group', label: 'Groupe Mig' });
  await new Promise((r) => setTimeout(r, 2500)); // laisser passer 2 polls
  assert.ok(!pongs().some((m) => String(m.chat_id) === '-100777'), 'groupe migré non approuvé → aucun run');
  // audit : migration + approve présents, jamais de code
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('pairing.approve'));
  assert.ok(!audit.includes(TG_TOKEN));
});

test('S1c — TOCTOU : run actif + révocation mid-run → AUCUNE réponse envoyée au chat révoqué (re-check du gate AVANT sendReply), file purgée, after-gate-recheck audité', async () => {
  // reboot avec un faux vibe LENT (~2,5 s) pour révoquer PENDANT le run
  await stopServer();
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      '(async () => {\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'await new Promise((r) => setTimeout(r, 2500));\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      '})();\n',
    { mode: 0o755 }
  );
  await spawnServer();
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.enabled, true, 'telegram resté enabled (persisté)');

  const ap = await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '313999' });
  assert.equal(ap.status, 200);
  pushTg(313999, 'msg mid-run revoke v9', { type: 'private', label: 'MR' });
  pushTg(313999, 'msg2 mid-run revoke v9', { type: 'private', label: 'MR' });
  await new Promise((r) => setTimeout(r, 1200)); // msg1 en run actif (~2,5 s), msg2 en file
  const del = await api('DELETE', '/api/pairing/approved/telegram/313999');
  assert.equal(del.status, 200, 'révocation du chat approuvé PENDANT le run');
  await new Promise((r) => setTimeout(r, 4500)); // le run se termine après la révocation
  // S1c — re-check isApproved(chat) + userGateDenies(user) AVANT sendReply → refus → pas de réponse
  assert.ok(!pongs().some((m) => String(m.chat_id) === '313999'), 'S1c : run actif + révocation mid-run → aucune réponse envoyée au chat révoqué');
  assert.ok(!pongs().some((m) => /msg2 mid-run revoke v9/.test(String(m.text))), 'msg2 enfilé avant la révocation → aucun run (file purgée)');
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('after-gate-recheck'), 'drop audité « after-gate-recheck » (sans contenu)');
  assert.ok(!audit.includes('msg mid-run revoke v9') && !audit.includes('msg2 mid-run revoke v9'), 'jamais de contenu de message dans l\'audit');
  const g = await api('GET', '/api/pairing');
  assert.ok(!g.json.approved.some((a) => a.chatId === '313999'), 'chat révoqué retiré des approved');
});

test('S1d — livraison cron gatée : chat approuvé → sendMessage ; chat non approuvé/révoqué → AUCUN sendMessage + « delivery-gate » audité ; commande après révocation → aucune réponse', async () => {
  // telegram est resté enabled (toggle fait dans « pairing API de base ») → pairing actif sur la livraison
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.enabled, true);

  // --- chat approuvé → la livraison cron passe (sendMessage reçu côté mock Telegram) ---
  assert.equal((await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '616161' })).status, 200);
  const j1 = await api('POST', '/api/cron', {
    name: 's1d-v9-ok', prompt: 'rappel v9 s1d ok', schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: '616161' }, enabled: false,
  });
  assert.equal(j1.status, 201);
  const job1 = j1.json.job.id;
  assert.equal((await api('POST', `/api/cron/${job1}/run`, {})).status, 202);
  const done1 = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${job1}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  }, 25000); // faux vibe lent (~2,5 s) depuis le test S1c
  assert.ok(done1, 'run cron terminé (done)');
  const got1 = await waitFor(() => pongs().some((m) => String(m.chat_id) === '616161' && /rappel v9 s1d ok/.test(String(m.text))), 15000);
  assert.ok(got1, 'S1d : chat approuvé → la livraison cron EST envoyée (sendMessage côté mock)');

  // --- chat NON approuvé → AUCUN sendMessage (delivery gateway v9 → sendToPlatform gaté) ---
  const j2 = await api('POST', '/api/cron', {
    name: 's1d-v9-ko', prompt: 'rappel v9 s1d ko', schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: '626262' }, enabled: false,
  });
  assert.equal(j2.status, 201);
  const job2 = j2.json.job.id;
  await api('POST', `/api/cron/${job2}/run`, {});
  const done2 = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${job2}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  }, 25000);
  assert.ok(done2);
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(!tgSent.some((m) => String(m.chat_id) === '626262'), 'S1d : chat non approuvé → AUCUN sendMessage de livraison cron (delivery-gate)');
  let audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('delivery-gate'), 'drop audité « delivery-gate »');
  assert.ok(audit.includes('telegram:626262'), 'audit = clé platform:chatId uniquement');
  assert.ok(!audit.includes('rappel v9 s1d ko'), 'jamais de contenu de message dans l\'audit');

  // --- révocation → la livraison vers le chat révoqué S'ARRÊTE ---
  const before = pongs().filter((m) => String(m.chat_id) === '616161').length;
  assert.equal((await api('DELETE', '/api/pairing/approved/telegram/616161')).status, 200);
  await api('POST', `/api/cron/${job1}/run`, {});
  const done3 = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${job1}/executions`);
    return r.json.executions.length >= 2 && r.json.executions[0].status === 'done';
  }, 25000);
  assert.ok(done3);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(pongs().filter((m) => String(m.chat_id) === '616161').length, before, 'S1d : chat RÉVOQUÉ → plus aucun sendMessage de livraison cron (delivery-gate)');
  audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('telegram:616161') && audit.includes('delivery-gate'), 'révocation → drop audité « delivery-gate » pour telegram:616161');

  // --- commande bot APRÈS révocation → aucune réponse de commande ---
  const n0 = tgSent.length;
  const tc = await api('POST', '/api/gateway/telegram/test', { chatId: '616161', text: '/help' });
  assert.equal(tc.status, 202);
  assert.equal(tc.json.enqueued, false, 'chat révoqué → la commande n\'est pas enfilée (gate)');
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(
    !tgSent.slice(n0).some((m) => String(m.chat_id) === '616161' && /commandes/.test(String(m.text))),
    'S1d : commande bot après révocation → AUCUNE réponse de commande envoyée au chat révoqué'
  );
});
