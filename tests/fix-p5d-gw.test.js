// tests/fix-p5d-gw.test.js — vague 5d, tâche P5.6 partie GATEWAY : approbation interactive par
// boutons messagerie / réponse « oui-non » dans src/features/gateway.js UNIQUEMENT.
//
// Contrat P5.6 (commun vague 5) : server.js installe un registre ctx.approvals =
// { request(payload)→Promise<'allow_once'|'cancelled'>, decide(id,decision,by)→bool,
//   onRequest(fn), emit(event,data), listPending(sessionId?)→[...] } avec timeout 300 s →
//   'cancelled' automatique (géré par le REGISTRE, timer unrefé). La gateway s'y branche :
//   - onRequest(approval) : si approval.room (ou session → data/gateway.json, même résolution
//     que P5.4 vcw_send_message) → message de demande AVEC boutons envoyé à la room (Telegram
//     inline_keyboard callback_data « appr:<id>:allow_once|cancelled », Discord components
//     custom_id idem, Slack blocks action_id idem, WhatsApp texte « répondre oui/non ») ;
//   - callbacks : Telegram callback_query intercepté dans le poll getUpdates (answerCallbackQuery
//     200 + editMessageText « approuvé par <by> »), Discord POST /api/gateway/discord/interactions
//     (ed25519, DISCORD_PUBLIC_KEY), Slack POST /api/gateway/slack/interactions (HMAC v0,
//     SLACK_SIGNING_SECRET) ; PLUS réponse texte « oui »/« non » (« approve »/« deny », FR/EN,
//     insensible à la casse) dans la room → decide — chemin couvert par TOUTES les plateformes ;
//   - approbateur = allowlist users (VIBECODEWEB_GATEWAY_ALLOWED_USERS / VIBECODEWEB_<PF>_ALLOWED_USERS,
//     mécanisme userGate) PUIS settings v9.approvals.approvers (lu à chaud) ; non-approbateur →
//     ignoré silencieusement (audit « gateway.approval.ignored » sans contenu) ;
//   - audit : id + decision + by, JAMAIS le toolTitle.
//
// Méthode :
// - tests in-process : le VRAI gatewayMod.register(ctx) est booté avec un mock Telegram local
//   (HTTP 127.0.0.1) et un REGISTRE MOCK fidèle au contrat (request/decide/onRequest/listPending +
//   timer de timeout unrefé lu dans settings) — la gateway est exercée par ses vrais chemins
//   (poll getUpdates → callback_query, route /test → handleIncoming, routes publiques
//   d'interactions Discord/Slack appelées directement avec de vraies signatures ed25519/HMAC) ;
// - tests d'intégration (T9–T12) : le VRAI server.js est booté en fils (il installe le registre
//   ctx.approvals + passe `approvals` au pont ACP) + faux vibe-acp (stub JSON-RPC stdio qui émet
//   session/request_permission à chaque prompt) + mock Telegram : la BOUCLE COMPLÈTE est testée
//   (run gateway → request_permission → sendMessage AVEC inline_keyboard → callback_query poussé
//   dans le mock → decide → « selected » reçu par le pont ACP), plus le refus par texte « non », le
//   timeout automatique (settings.v9.approvals.timeoutSec court) et la session web (room null →
//   aucun message gateway, décision via la route web).
// JAMAIS de vrai run vibe. Ports aléatoires 17000–17499 + retry. TMPDIR isolé par test.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p5d-gw.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gatewayMod from '../src/features/gateway.js';
import { openStateDb } from '../src/core/db.js'; // P2.6 — lecture de state.db (T9)
import { createStore } from '../src/core/store.js'; // P2.6 — store adossé à state.db (T9)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// token UNIQUE à ce fichier (plage de ports 17000–17499 partagée entre suites parallèles)
const TOKEN = 'P5DG' + 'W'.repeat(29);
const TG_CHAT = '424242';
const DC_ROOM = '123456789012345678'; // snowflake Discord valide
const SLACK_ROOM = 'C5DG42';
const APPROVER = '4242'; // dans l'allowlist (env)
const SETTINGS_APPROVER = '555'; // dans settings v9.approvals.approvers
const NON_APPROVER = '9999';
const TOOL_TITLE = 'exec: rm -rf /tmp/cible-P5D'; // ne doit JAMAIS fuiter dans les audits

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}
function listen(srv) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let lastErr = null;
    const tryListen = () => {
      attempt++;
      const port = randomPort();
      srv.once('error', (e) => {
        lastErr = e;
        if (attempt >= 10) return reject(lastErr);
        tryListen();
      });
      srv.listen(port, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        resolve(port);
      });
    };
    tryListen();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, timeoutMs = 45000, step = 100) { // timeout large : la suite complète tourne les fichiers en parallèle
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await sleep(step);
  }
  return false;
}
function mkRes() {
  return {
    status: 0,
    body: null,
    headers: {},
    writeHead(s, h) { this.status = s; if (h && typeof h === 'object') Object.assign(this.headers, h); },
    end(b) { this.body = b; },
  };
}

/* ---------- mock API Telegram : getUpdates (offset inclusif) + sendMessage + answerCallbackQuery
 * + editMessageText + sendChatAction. `sent` = corps des sendMessage ; `calls` = { method, body } ---------- */
function startTgMock() {
  const sent = [];
  const calls = [];
  const state = { updates: [] };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') {
      const off = u.searchParams.get('offset');
      const min = off === null ? 0 : Number(off);
      return json({ ok: true, result: state.updates.filter((x) => x.update_id >= min) });
    }
    if (method === 'sendMessage' || method === 'sendChatAction' || method === 'answerCallbackQuery' || method === 'editMessageText') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        let o = null;
        try { o = JSON.parse(b); } catch { /* ignore */ }
        calls.push({ method, body: o });
        if (method === 'sendMessage') sent.push(o);
        json({ ok: true, result: { message_id: sent.length } }); // HTTP 200
      });
      return;
    }
    json({ ok: false }, 404);
  });
  return listen(srv).then((port) => ({
    srv,
    port,
    sent,
    calls,
    pushMessage(updateId, chatId, text, userId) {
      state.updates.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: Number(userId), first_name: 'Testeur' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P5D' },
          text,
        },
      });
    },
    pushCallback(updateId, chatId, userId, data, messageId) {
      state.updates.push({
        update_id: updateId,
        callback_query: {
          id: 'cbq' + updateId,
          from: { id: Number(userId), first_name: 'Testeur' },
          message: { message_id: messageId, chat: { id: Number(chatId), type: 'private', title: 'TG P5D' } },
          data,
        },
      });
    },
  }));
}

/* ---------- mock API générique (bases Discord/Slack en test) : enregistre tout, répond 200 ---------- */
function startGenericApiMock() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(b); } catch { /* ignore */ }
      calls.push({ method: req.method, path: new URL(req.url, 'http://x').pathname, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: [], channels: [], messages: [] }));
    });
  });
  return listen(srv).then((port) => ({ srv, port, calls }));
}

/* ---------- registre d'approbations MOCK fidèle au contrat P5.6 (server.js l'installe en prod) ----------
 * request(payload) → Promise résolue par decide() OU par le timeout (settings.v9.approvals.timeoutSec,
 * défaut 300 s, timer unrefé) → 'cancelled' automatique. decide retourne false si inconnu/résolu. */
function createMockApprovals(getSettings) {
  const pending = new Map(); // id -> { approval, resolve, timer }
  const listeners = [];
  const decided = [];
  return {
    decided,
    request(payload) {
      return new Promise((resolve) => {
        const id = String(payload.id);
        const st = (typeof getSettings === 'function' ? getSettings() : null) || {};
        const v9 = st && typeof st.v9 === 'object' && !Array.isArray(st.v9) ? st.v9 : {};
        const ap = v9.approvals && typeof v9.approvals === 'object' ? v9.approvals : {};
        const tSec = Number.isFinite(ap.timeoutSec) ? ap.timeoutSec : 300;
        const timer = setTimeout(() => {
          if (pending.delete(id)) resolve('cancelled'); // timeout → cancelled automatique
        }, Math.max(50, tSec * 1000));
        if (typeof timer.unref === 'function') timer.unref();
        pending.set(id, { approval: payload, resolve, timer });
        for (const fn of listeners) { try { fn(payload); } catch { /* ignore */ } }
      });
    },
    decide(id, decision, by) {
      const p = pending.get(String(id));
      if (!p) return false;
      pending.delete(String(id));
      clearTimeout(p.timer);
      decided.push({ id: String(id), decision, by });
      p.resolve(decision);
      return true;
    },
    onRequest(fn) { listeners.push(fn); },
    emit() {},
    listPending() { return [...pending.values()].map((p) => p.approval); },
    pendingCount() { return pending.size; },
  };
}

/* ---------- env : save/restore autour de chaque test in-process ---------- */
const ENV_KEYS = [
  'TELEGRAM_BOT_TOKEN', 'VIBECODEWEB_TELEGRAM_API_BASE',
  'DISCORD_BOT_TOKEN', 'VIBECODEWEB_DISCORD_API_BASE', 'DISCORD_PUBLIC_KEY', 'VIBECODEWEB_DISCORD_CHANNELS',
  'SLACK_BOT_TOKEN', 'VIBECODEWEB_SLACK_API_BASE', 'SLACK_SIGNING_SECRET', 'VIBECODEWEB_SLACK_CHANNELS',
  'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'VIBECODEWEB_WHATSAPP_API_BASE',
  'VIBECODEWEB_GATEWAY_POLL_SEC', 'VIBECODEWEB_PAIRING', 'VIBECODEWEB_GATEWAY_ALLOWED_CHATS',
  'VIBECODEWEB_GATEWAY_ALLOWED_USERS', 'VIBECODEWEB_TELEGRAM_ALLOWED_USERS',
  'VIBECODEWEB_DISCORD_ALLOWED_USERS', 'VIBECODEWEB_SLACK_ALLOWED_USERS', 'VIBECODEWEB_WHATSAPP_ALLOWED_USERS',
];
function withEnv(t, vars) {
  const saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  Object.assign(process.env, vars);
  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

/* ---------- harness in-process : vrai gatewayMod.register(ctx) + mock Telegram + registre mock ---------- */
function makeGw(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5dgw-'));
  t.after(() => {
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  const dataDir = path.join(base, 'data');
  // gateway.json pré-rempli : telegram active+initialisée, room TG_CHAT mappée vers sess-gw-1
  const gwState = (enabled) => ({ enabled, initialized: enabled, lastUpdateId: 0, lastMessageId: null, lastTs: null, chats: {} });
  fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify({
    telegram: { ...gwState(opts.telegramEnabled !== false), chats: opts.telegramEnabled === false ? {} : { [TG_CHAT]: { sessionId: 'sess-gw-1', title: 'TG P5D', createdAt: new Date().toISOString(), isPrivate: true, cursor: '0' } } },
    discord: gwState(Boolean(opts.discordEnabled)),
    slack: gwState(Boolean(opts.slackEnabled)),
    whatsapp: gwState(false),
  }), { mode: 0o600 });

  const settings = opts.settings || {};
  const routes = { get: {}, post: {}, put: {}, patch: {}, delete: {}, opts: {} };
  const audits = [];
  const runs = [];
  const sessions = new Map();
  sessions.set('sess-gw-1', {
    id: 'sess-gw-1', title: 'TG P5D', workdir: path.join(base, 'home'), gateway: 'telegram',
    approvalPolicy: null, kind: 'vibe', model: 'm', agent: '', profile: null, entries: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), activeRunId: null,
  });
  const approvals = createMockApprovals(() => settings);
  const mock = {
    app: {
      get: (p, h, o) => { routes.get[p] = h; routes.opts[p] = o; },
      post: (p, h, o) => { routes.post[p] = h; routes.opts[p] = o; },
      put: (p, h, o) => { routes.put[p] = h; routes.opts[p] = o; },
      patch: (p, h, o) => { routes.patch[p] = h; routes.opts[p] = o; },
      delete: (p, h, o) => { routes.delete[p] = h; routes.opts[p] = o; },
    },
    config: {
      homeDir: path.join(base, 'home'),
      dataDir,
      allowedDirs: [base],
      defaultModel: 'm',
      defaultAgent: '',
      defaultApproval: 'smart-approve',
    },
    store: {
      getSettings: () => settings,
      getSession: (id) => sessions.get(id) || null,
      insertSession(s) { sessions.set(s.id, s); },
      getEntries: () => [],
      countEntries: () => 0,
      db: null,
    },
    logger: {
      info() {}, warn() {}, error() {},
      // arité 4 ≥ 3 → auditCall appelle la forme positionnelle audit(ip, action, target, status)
      audit(ip, action, target, status) { audits.push([ip, action, target, status]); },
    },
    vibe: {
      onRunFinished() {}, // capture seulement (pas de fin de run simulée ici)
      hasActiveRun: () => false,
      startRun: async (session, text) => { runs.push(String(text)); return 'run-p5d'; },
      stopSession: () => false,
    },
    auth: { authenticate: () => true },
    approvals,
  };
  gatewayMod.register(mock);
  return { base, dataDir, routes, audits, runs, sessions, approvals, settings, mock };
}

function approvalPayload(over = {}) {
  return {
    id: crypto.randomUUID(),
    sessionId: 'sess-gw-1',
    runId: 'run-p5d',
    toolTitle: TOOL_TITLE,
    options: [{ optionId: 'allow_once', kind: 'allow_once', label: 'Autoriser une fois' }, { optionId: 'reject_once', kind: 'reject_once', label: 'Refuser' }],
    source: 'gateway',
    room: null, // résolu via la session → gateway.json (comme P5.4)
    ...over,
  };
}

const auditText = (audits) => JSON.stringify(audits);

/* ================= T1 — onRequest → sendMessage AVEC inline_keyboard appr:<id>:… ================= */

test('P5.6 T1 — demande d\'approbation (room résolue via session → gateway.json) → sendMessage Telegram AVEC inline_keyboard appr:<id>:allow_once/:cancelled + audit « gateway.approval.request » SANS le toolTitle', async (t) => {
  const tg = await startTgMock();
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600', // poller inactif ici (on pilote via request directement)
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER,
  });
  const gw = makeGw(t);
  const a = approvalPayload();
  const p = gw.approvals.request(a); // déclenche onRequest → handleApprovalRequest
  assert.ok(await waitFor(() => tg.sent.some((m) => m && m.reply_markup)), 'sendMessage avec reply_markup reçu côté mock');
  const sent = tg.sent.find((m) => m.reply_markup);
  assert.equal(String(sent.chat_id), TG_CHAT, 'envoyé à la room d\'origine de la session');
  assert.ok(String(sent.text).includes('Demande'), 'texte de demande d\'approbation');
  assert.ok(String(sent.text).includes('rm -rf /tmp/cible-P5D'), 'toolTitle (tronqué/nettoyé) affiché dans la room');
  const kb = sent.reply_markup.inline_keyboard;
  assert.ok(Array.isArray(kb) && kb.length === 1 && kb[0].length === 2, 'inline_keyboard 1 ligne × 2 boutons');
  assert.equal(kb[0][0].callback_data, `appr:${a.id}:allow_once`);
  assert.equal(kb[0][1].callback_data, `appr:${a.id}:cancelled`);
  // audit : id + statut, JAMAIS le toolTitle
  assert.ok(gw.audits.some((x) => x[1] === 'gateway.approval.request' && x[2] === `telegram:${TG_CHAT}` && String(x[3]).includes(`id:${a.id}`)), 'audit gateway.approval.request avec id');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'le toolTitle n\'est JAMAIS audité');
  // cleanup : résout la demande pour ne pas laisser de pending
  assert.equal(gw.approvals.decide(a.id, 'cancelled', 'test-cleanup'), true);
  assert.equal(await p, 'cancelled');
});

/* ================= T2 — callback_query d'un approbateur → 200 + edit + decide → selected ================= */

test('P5.6 T2 — callback_query « appr:<id>:allow_once » d\'un approbateur (allowlist) via le poll → answerCallbackQuery (200) + editMessageText « approuvé par <by> » + decide → la promesse request résout "allow_once" (pont ACP → selected)', async (t) => {
  const tg = await startTgMock();
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1', // poller actif : le callback_query arrive par getUpdates
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER,
  });
  const gw = makeGw(t);
  const a = approvalPayload();
  const p = gw.approvals.request(a);
  assert.ok(await waitFor(() => tg.sent.some((m) => m && m.reply_markup)), 'demande envoyée');
  const sentMsg = tg.sent.find((m) => m.reply_markup);
  const messageId = 900 + tg.sent.indexOf(sentMsg);
  tg.pushCallback(10, TG_CHAT, APPROVER, `appr:${a.id}:allow_once`, messageId);
  const decision = await Promise.race([p, sleep(20000).then(() => 'TIMEOUT')]);
  assert.equal(decision, 'allow_once', 'decide → request résout allow_once (le pont ACP répond selected)');
  assert.deepEqual(gw.approvals.decided, [{ id: a.id, decision: 'allow_once', by: `telegram:${APPROVER}` }], 'decide(id, decision, by=userId) appelé');
  // acquittement 200 au mock (answerCallbackQuery) + édition du message
  assert.ok(await waitFor(() => tg.calls.some((c) => c.method === 'answerCallbackQuery' && c.body && c.body.callback_query_id === 'cbq10')), 'answerCallbackQuery reçu (HTTP 200 côté mock)');
  assert.ok(await waitFor(() => tg.calls.some((c) => c.method === 'editMessageText')), 'editMessageText reçu');
  const edit = tg.calls.find((c) => c.method === 'editMessageText');
  assert.ok(String(edit.body.text).includes(`Approuvé par telegram:${APPROVER}`), `message édité « approuvé par <by> » (reçu: ${edit.body.text})`);
  assert.deepEqual(edit.body.reply_markup, { inline_keyboard: [] }, 'clavier retiré après décision');
  // audit decide = id + decision + by, jamais le toolTitle
  assert.ok(gw.audits.some((x) => x[1] === 'gateway.approval.decide' && String(x[3]) === `id:${a.id} allow_once by:telegram:${APPROVER}`), 'audit gateway.approval.decide id+decision+by');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'le toolTitle n\'est JAMAIS audité');
});

/* ================= T3 — callback d'un NON-approbateur → ignoré, toujours pending ================= */

test('P5.6 T3 — callback_query d\'un NON-approbateur → acquitté 200 mais AUCUN decide, demande toujours pending, message non édité, audit « gateway.approval.ignored » sans contenu', async (t) => {
  const tg = await startTgMock();
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER, // 4242 seul ; 9999 hors allowlist
  });
  const gw = makeGw(t);
  const a = approvalPayload();
  const p = gw.approvals.request(a);
  assert.ok(await waitFor(() => tg.sent.some((m) => m && m.reply_markup)), 'demande envoyée');
  tg.pushCallback(11, TG_CHAT, NON_APPROVER, `appr:${a.id}:cancelled`, 901);
  assert.ok(await waitFor(() => tg.calls.some((c) => c.method === 'answerCallbackQuery' && c.body && c.body.callback_query_id === 'cbq11')), 'callback acquitté (200) même non-approbateur');
  await sleep(2500); // laisser passer plusieurs polls
  assert.equal(gw.approvals.decided.length, 0, 'AUCUN decide (non-approbateur ignoré)');
  assert.equal(gw.approvals.pendingCount(), 1, 'la demande est TOUJOURS pending');
  assert.ok(!tg.calls.some((c) => c.method === 'editMessageText'), 'message NON édité');
  assert.ok(gw.audits.some((x) => x[1] === 'gateway.approval.ignored' && String(x[3]).includes(`id:${a.id}`)), 'audit ignored (id seul)');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'audit sans contenu (jamais le toolTitle)');
  assert.equal(gw.approvals.decide(a.id, 'cancelled', 'test-cleanup'), true);
  assert.equal(await p, 'cancelled');
});

/* ================= T4 — réponse TEXTE « non » de l'approbateur → cancelled (+ pas de run) ================= */

test('P5.6 T4 — réponse texte « NON » (insensible à la casse) de l\'approbateur dans la room (route /test → handleIncoming) → decide cancelled → request résout "cancelled" (pont ACP → permission_denied), AUCUN run lancé, confirmation envoyée', async (t) => {
  const tg = await startTgMock();
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600',
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER,
  });
  const gw = makeGw(t);
  const a = approvalPayload();
  const p = gw.approvals.request(a);
  assert.ok(await waitFor(() => tg.sent.some((m) => m && m.reply_markup)), 'demande envoyée');
  const res = mkRes();
  await gw.routes.post['/api/gateway/:platform/test']({
    req: { headers: { 'x-requested-with': 'vibecodeweb' } },
    res,
    params: { platform: 'telegram' },
    query: {},
    body: { chatId: TG_CHAT, text: 'NON', userId: APPROVER },
    ip: '127.0.0.1',
  });
  assert.equal(res.status, 202, `route /test → 202 (reçu ${res.status}: ${res.body})`);
  const decision = await Promise.race([p, sleep(10000).then(() => 'TIMEOUT')]);
  assert.equal(decision, 'cancelled', 'verdict « non » → decide cancelled → request résout cancelled (le pont ACP persiste permission_denied)');
  assert.deepEqual(gw.approvals.decided, [{ id: a.id, decision: 'cancelled', by: `telegram:${APPROVER}` }]);
  assert.equal(gw.runs.length, 0, 'le message verdict ne déclenche AUCUN run');
  assert.ok(await waitFor(() => tg.sent.some((m) => m && typeof m.text === 'string' && m.text.includes('Approbation refusée'))), 'confirmation « refusée » envoyée à la room');
  assert.ok(gw.audits.some((x) => x[1] === 'gateway.approval.decide' && String(x[3]).includes(`id:${a.id} cancelled`)), 'audit decide cancelled');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'jamais le toolTitle dans les audits');
});

/* ================= T5 — timeout court (settings v9.approvals.timeoutSec) → cancelled auto ================= */

test('P5.6 T5 — timeout (timeoutSec court via settings.v9.approvals.timeoutSec, timer géré par le registre) → résolution automatique "cancelled", aucun decide', async (t) => {
  const tg = await startTgMock();
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600',
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER,
  });
  const gw = makeGw(t, { settings: { v9: { approvals: { approvers: [APPROVER], timeoutSec: 1 } } } });
  const a = approvalPayload();
  const p = gw.approvals.request(a);
  assert.ok(await waitFor(() => tg.sent.some((m) => m && m.reply_markup)), 'demande envoyée (boutons)');
  const decision = await Promise.race([p, sleep(10000).then(() => 'TIMEOUT')]);
  assert.equal(decision, 'cancelled', 'après le timeout → cancelled automatique (sans aucun decide humain)');
  assert.equal(gw.approvals.decided.length, 0, 'aucun decide : c\'est le timer du registre qui a résolu');
  assert.ok(gw.audits.some((x) => x[1] === 'gateway.approval.request'), 'audit request présent');
  assert.ok(!gw.audits.some((x) => x[1] === 'gateway.approval.decide'), 'pas d\'audit decide (timeout, pas un votant)');
});

/* ================= T6 — demande SANS room (session web) → aucun message gateway ================= */

test('P5.6 T6 — demande d\'approbation sans room (session web, pas de mapping gateway.json) → AUCUN sendMessage côté messagerie + audit « gateway.approval.no-room »', async (t) => {
  const tg = await startTgMock();
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600',
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER,
  });
  const gw = makeGw(t);
  const a = approvalPayload({ sessionId: 'sess-web-9', room: null }); // session web : pas de mapping
  const p = gw.approvals.request(a);
  await sleep(1200);
  assert.equal(tg.sent.length, 0, 'aucun message envoyé à une room (session web → la carte reste côté web/SSE)');
  assert.ok(gw.audits.some((x) => x[1] === 'gateway.approval.no-room' && String(x[3]).includes(`id:${a.id}`)), 'audit no-room');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'jamais le toolTitle dans les audits');
  assert.equal(gw.approvals.decide(a.id, 'cancelled', 'test-cleanup'), true);
  await p;
});

/* ================= T7 — Discord : composants + route interactions (ed25519) ================= */

const edKeys = crypto.generateKeyPairSync('ed25519');
const ED_PUBLIC_HEX = edKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
function edSign(ts, rawStr) {
  return crypto.sign(null, Buffer.from(ts + rawStr, 'utf8'), edKeys.privateKey).toString('hex');
}

test('P5.6 T7 — Discord : demande envoyée AVEC composants (custom_id appr:<id>:…) ; interaction signée (ed25519) d\'un approbateur → decide + réponse type 4 « approuvé par <by> » ; PING → PONG ; mauvaise signature → 401 ; preBody sans DISCORD_PUBLIC_KEY → 503', async (t) => {
  const generic = await startGenericApiMock();
  t.after(() => { try { generic.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    DISCORD_BOT_TOKEN: 'dc-token-p5dgw',
    VIBECODEWEB_DISCORD_API_BASE: `http://127.0.0.1:${generic.port}`,
    DISCORD_PUBLIC_KEY: ED_PUBLIC_HEX,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600',
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: APPROVER,
  });
  const gw = makeGw(t, { telegramEnabled: false, discordEnabled: true });
  // 1. onRequest → sendApproval Discord avec composants
  const a = approvalPayload({ sessionId: 'sess-x', room: { platform: 'discord', chatId: DC_ROOM } });
  const p = gw.approvals.request(a);
  assert.ok(await waitFor(() => generic.calls.some((c) => c.method === 'POST' && c.path === `/channels/${DC_ROOM}/messages`)), 'message d\'approbation posté sur le salon Discord');
  const sendCall = generic.calls.find((c) => c.method === 'POST' && c.path === `/channels/${DC_ROOM}/messages`);
  const btns = (sendCall.body.components || []).flatMap((r) => r.components || []);
  assert.ok(btns.some((b) => b.custom_id === `appr:${a.id}:allow_once` && b.type === 2), 'bouton custom_id appr:<id>:allow_once');
  assert.ok(btns.some((b) => b.custom_id === `appr:${a.id}:cancelled`), 'bouton custom_id appr:<id>:cancelled');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'jamais le toolTitle dans les audits');
  // 2. interaction MESSAGE_COMPONENT signée, approbateur → decide + type 4
  const body = { type: 3, data: { custom_id: `appr:${a.id}:allow_once` }, channel_id: DC_ROOM, member: { user: { id: APPROVER } }, message: { id: '777' } };
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const res = mkRes();
  await gw.routes.post['/api/gateway/discord/interactions']({
    req: { headers: { 'content-type': 'application/json', 'x-signature-ed25519': edSign(ts, raw), 'x-signature-timestamp': ts }, rawBody: Buffer.from(raw, 'utf8') },
    res, params: {}, query: {}, body, ip: '10.0.0.9',
  });
  assert.equal(res.status, 200, `interaction → 200 (reçu ${res.status}: ${res.body})`);
  const out = JSON.parse(res.body);
  assert.equal(out.type, 4, 'réponse type 4 = mise à jour du message d\'origine');
  assert.ok(out.data.content.includes(`Approuvé par discord:${APPROVER}`), `« approuvé par <by> » (reçu: ${out.data.content})`);
  assert.deepEqual(out.data.components, [], 'composants retirés');
  assert.equal(await Promise.race([p, sleep(5000).then(() => 'TIMEOUT')]), 'allow_once', 'decide → request résout allow_once');
  assert.deepEqual(gw.approvals.decided, [{ id: a.id, decision: 'allow_once', by: `discord:${APPROVER}` }]);
  // 3. PING → PONG
  const ping = JSON.stringify({ type: 1 });
  const ts2 = String(Math.floor(Date.now() / 1000));
  const resPing = mkRes();
  await gw.routes.post['/api/gateway/discord/interactions']({
    req: { headers: { 'content-type': 'application/json', 'x-signature-ed25519': edSign(ts2, ping), 'x-signature-timestamp': ts2 }, rawBody: Buffer.from(ping, 'utf8') },
    res: resPing, params: {}, query: {}, body: { type: 1 }, ip: '10.0.0.9',
  });
  assert.equal(resPing.status, 200);
  assert.deepEqual(JSON.parse(resPing.body), { type: 1 }, 'PING → PONG');
  // 4. mauvaise signature → 401 (fail-closed), aucun decide
  const b = approvalPayload({ sessionId: 'sess-x', room: { platform: 'discord', chatId: DC_ROOM } });
  const p2 = gw.approvals.request(b);
  const bad = JSON.stringify({ type: 3, data: { custom_id: `appr:${b.id}:allow_once` }, channel_id: DC_ROOM, member: { user: { id: APPROVER } } });
  const ts3 = String(Math.floor(Date.now() / 1000));
  const resBad = mkRes();
  await gw.routes.post['/api/gateway/discord/interactions']({
    req: { headers: { 'content-type': 'application/json', 'x-signature-ed25519': '00'.repeat(64), 'x-signature-timestamp': ts3 }, rawBody: Buffer.from(bad, 'utf8') },
    res: resBad, params: {}, query: {}, body: JSON.parse(bad), ip: '10.0.0.9',
  });
  assert.equal(resBad.status, 401, 'signature invalide → 401 (fail-closed)');
  assert.equal(gw.approvals.decided.length, 1, 'aucun decide supplémentaire (seul le #2 a décidé)');
  assert.equal(gw.approvals.pendingCount(), 1, 'la 2e demande reste pending');
  gw.approvals.decide(b.id, 'cancelled', 'test-cleanup');
  await p2;
  // 5. preBody : sans headers de signature → 401 ; testé via l'opt enregistrée
  const pre = gw.routes.opts['/api/gateway/discord/interactions'].preBody;
  assert.ok(pre && typeof pre === 'function', 'preBody enregistré (S5b, checks avant lecture du corps)');
  const v = pre({ headers: {} }, {}, '10.0.0.9');
  assert.equal(v.ok, false);
  assert.equal(v.status, 401, 'preBody sans headers X-Signature-* → 401 avant lecture du corps');
});

test('P5.6 T7b — preBody interactions Discord SANS DISCORD_PUBLIC_KEY → 503 not_configured (fail-closed)', async (t) => {
  withEnv(t, {
    DISCORD_BOT_TOKEN: 'dc-token-p5dgw',
    VIBECODEWEB_DISCORD_API_BASE: 'http://127.0.0.1:1', // jamais appelé (preBody refuse avant)
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600',
    VIBECODEWEB_PAIRING: '0',
  });
  const gw = makeGw(t, { telegramEnabled: false, discordEnabled: true });
  const pre = gw.routes.opts['/api/gateway/discord/interactions'].preBody;
  const v = pre({ headers: { 'x-signature-ed25519': '00'.repeat(64), 'x-signature-timestamp': '1' } }, {}, '10.0.0.9');
  assert.equal(v.ok, false);
  assert.equal(v.status, 503, 'DISCORD_PUBLIC_KEY absent → 503 (chemin texte « oui/non » reste dispo)');
  assert.equal(v.code, 'not_configured');
});

/* ================= T8 — Slack : blocs + route interactions (HMAC v0) + approbateur via settings ================= */

const SLACK_SECRET = 'p5d-slack-signing-secret';
function slackSign(ts, rawStr) {
  return 'v0=' + crypto.createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${rawStr}`).digest('hex');
}

test('P5.6 T8 — Slack : demande envoyée AVEC blocs (action_id appr:<id>:…) ; block_actions signé (HMAC v0) d\'un approbateur settings v9.approvals.approvers → decide cancelled ; url_verification → challenge ; mauvaise signature → 401', async (t) => {
  const generic = await startGenericApiMock();
  t.after(() => { try { generic.srv.close(); } catch { /* ignore */ } });
  withEnv(t, {
    SLACK_BOT_TOKEN: 'xoxb-p5d',
    VIBECODEWEB_SLACK_API_BASE: `http://127.0.0.1:${generic.port}`,
    SLACK_SIGNING_SECRET: SLACK_SECRET,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600',
    VIBECODEWEB_PAIRING: '0',
    // PAS d'allowlist users ici → approbateur = settings v9.approvals.approvers = ['555']
  });
  const gw = makeGw(t, {
    telegramEnabled: false,
    settings: { v9: { approvals: { approvers: [SETTINGS_APPROVER] } } },
  });
  // 1. onRequest → chat.postMessage avec blocs
  const a = approvalPayload({ sessionId: 'sess-x', room: { platform: 'slack', chatId: SLACK_ROOM } });
  const p = gw.approvals.request(a);
  assert.ok(await waitFor(() => generic.calls.some((c) => c.method === 'POST' && c.path === '/chat.postMessage')), 'message d\'approbation posté (chat.postMessage)');
  const post = generic.calls.find((c) => c.path === '/chat.postMessage');
  assert.equal(post.body.channel, SLACK_ROOM);
  const elements = (post.body.blocks || []).flatMap((b) => b.elements || []);
  assert.ok(elements.some((e) => e.action_id === `appr:${a.id}:allow_once`), 'bouton action_id appr:<id>:allow_once');
  assert.ok(elements.some((e) => e.action_id === `appr:${a.id}:cancelled`), 'bouton action_id appr:<id>:cancelled');
  assert.ok(!auditText(gw.audits).includes('rm -rf'), 'jamais le toolTitle dans les audits');
  // 2. block_actions signé, user 555 (approbateur via settings, PAS via allowlist) → decide cancelled
  const body = { type: 'block_actions', actions: [{ type: 'button', action_id: `appr:${a.id}:cancelled` }], channel: { id: SLACK_ROOM }, user: { id: SETTINGS_APPROVER } };
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const res = mkRes();
  await gw.routes.post['/api/gateway/slack/interactions']({
    req: { headers: { 'content-type': 'application/json', 'x-slack-signature': slackSign(ts, raw), 'x-slack-request-timestamp': ts }, rawBody: Buffer.from(raw, 'utf8') },
    res, params: {}, query: {}, body, ip: '10.0.0.8',
  });
  assert.equal(res.status, 200, `block_actions → 200 (reçu ${res.status})`);
  assert.deepEqual(JSON.parse(res.body), { ok: true });
  assert.equal(await Promise.race([p, sleep(5000).then(() => 'TIMEOUT')]), 'cancelled', 'approbateur settings → decide cancelled');
  assert.deepEqual(gw.approvals.decided, [{ id: a.id, decision: 'cancelled', by: `slack:${SETTINGS_APPROVER}` }], 'by = slack:<userId>');
  // 3. url_verification → challenge
  const chal = JSON.stringify({ type: 'url_verification', challenge: 'ch-p5d-123' });
  const ts2 = String(Math.floor(Date.now() / 1000));
  const resCh = mkRes();
  await gw.routes.post['/api/gateway/slack/interactions']({
    req: { headers: { 'content-type': 'application/json', 'x-slack-signature': slackSign(ts2, chal), 'x-slack-request-timestamp': ts2 }, rawBody: Buffer.from(chal, 'utf8') },
    res: resCh, params: {}, query: {}, body: { type: 'url_verification', challenge: 'ch-p5d-123' }, ip: '10.0.0.8',
  });
  assert.equal(resCh.status, 200);
  assert.deepEqual(JSON.parse(resCh.body), { challenge: 'ch-p5d-123' }, 'url_verification → challenge');
  // 4. mauvaise signature → 401, aucun decide
  const b = approvalPayload({ sessionId: 'sess-x', room: { platform: 'slack', chatId: SLACK_ROOM } });
  const p2 = gw.approvals.request(b);
  const bad = JSON.stringify({ type: 'block_actions', actions: [{ action_id: `appr:${b.id}:allow_once` }], channel: { id: SLACK_ROOM }, user: { id: SETTINGS_APPROVER } });
  const ts3 = String(Math.floor(Date.now() / 1000));
  const resBad = mkRes();
  await gw.routes.post['/api/gateway/slack/interactions']({
    req: { headers: { 'content-type': 'application/json', 'x-slack-signature': 'v0=' + 'ab'.repeat(32), 'x-slack-request-timestamp': ts3 }, rawBody: Buffer.from(bad, 'utf8') },
    res: resBad, params: {}, query: {}, body: JSON.parse(bad), ip: '10.0.0.8',
  });
  assert.equal(resBad.status, 401, 'signature HMAC invalide → 401 fail-closed');
  assert.equal(gw.approvals.decided.length, 1, 'aucun decide sur mauvaise signature');
  gw.approvals.decide(b.id, 'cancelled', 'test-cleanup');
  await p2;
});

/* ================= Intégration — vrai server.js (registre ctx.approvals installé par server.js) +
 * faux vibe-acp (stub JSON-RPC qui émet session/request_permission) + mock Telegram =================
 * La boucle complète est exercée par les vrais chemins : run gateway → request_permission →
 * approvals.request (room = room d'origine lue dans gateway.json) → onRequest → sendMessage
 * AVEC inline_keyboard côté mock Telegram → callback_query poussé dans le mock → poll getUpdates
 * → handleIncoming kind:callback → decide → le pont ACP reçoit selected → fin du run. */

// faux binaire vibe-acp : stub JSON-RPC stdio qui émet session/request_permission à chaque prompt
function writeAcpStub(base) {
  const stub = path.join(base, 'fake-vibe-acp');
  const lines = [
    '#!/usr/bin/node',
    'const fs = require("fs");',
    'const readline = require("readline");',
    'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-stub 1.0\\n"); process.exit(0); }',
    'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };',
    'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const promptText = new Map();',
    'const promptOf = new Map();',
    'const remaining = new Map();',
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.id !== undefined && msg.id >= 9000 && (msg.result !== undefined || msg.error !== undefined)) {',
    '    const pid = promptOf.get(msg.id);',
    '    log({ permissionReply: msg.result !== undefined ? msg.result : { error: msg.error }, prompt: pid != null ? promptText.get(pid) : null });',
    '    const left = (remaining.get(pid) || 1) - 1;',
    '    remaining.set(pid, left);',
    '    if (left <= 0) send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });',
    '    return;',
    '  }',
    '  if (msg.id === undefined) return;',
    '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
    '  switch (msg.method) {',
    '    case "initialize": reply({ protocolVersion: 1, agentCapabilities: {}, serverInfo: { name: "stub" } }); break;',
    '    case "session/new": reply({ sessionId: "acp-sess-p5d" }); break;',
    '    case "session/load": case "session/resume": case "session/close": reply({}); break;',
    '    case "session/set_mode": reply({}); break;',
    '    case "session/set_config_option": reply({}); break;',
    '    case "session/prompt": {',
    '      const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";',
    '      promptText.set(msg.id, text);',
    '      const id = 9000 + msg.id;',
    '      promptOf.set(id, msg.id);',
    '      remaining.set(msg.id, 1);',
    '      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { toolCall: { toolCallId: "tc-p5d", title: "exec: rm -rf /tmp/cible-P5D" }, options: [{ optionId: "allow_once", kind: "allow_once", label: "Autoriser une fois" }, { optionId: "reject_once", kind: "reject_once", label: "Refuser" }] } });',
    '      break;',
    '    }',
    '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });',
    '  }',
    '});',
  ];
  fs.writeFileSync(stub, lines.join('\n') + '\n', { mode: 0o755 });
  return stub;
}
function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // groupe de process : kill(-pid) tue le serveur ET ses fils (stub ACP)
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 30000) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`boot timeout port ${port}`);
    }
    await sleep(150);
  }
}
async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 8; i++) {
    try {
      return await bootServerOnce(base, env, randomPort());
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
// Kill du GROUPE de process (spawn detached:true) + attente de la SORTIE RÉELLE du fils :
// évite qu'un test suivant ne « adopte » le port d'un serveur précédent encore vivant.
async function killServerGroup(srv) {
  if (!srv) return;
  try { if (srv.pid) process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
  await new Promise((resolve) => {
    if (srv.exitCode !== null) return resolve();
    const timer = setTimeout(resolve, 5000);
    srv.once('exit', () => { clearTimeout(timer); resolve(); });
  });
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

// Boot un vrai serveur + stub ACP + mock Telegram (avec updates pour pousser un callback_query).
// opts.settingsJson : objet écrit dans data/settings.json AVANT le boot (ex. timeoutSec court).
async function bootIntegration(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5dgw-it-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  if (opts.settingsJson) {
    fs.writeFileSync(path.join(base, 'data', 'settings.json'), JSON.stringify(opts.settingsJson), { mode: 0o600 });
  }
  const stubLog = path.join(base, 'acp-stub.log');
  const acpStub = writeAcpStub(base);
  const vibeStub = writeVibeStub(base);
  const tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: vibeStub,
    VIBECODEWEB_VIBE_MODE: 'acp',
    VIBECODEWEB_VIBE_ACP_BIN: acpStub,
    VIBECODEWEB_STUB_LOG: stubLog,
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0',
    TELEGRAM_BOT_TOKEN: 'tg-token-p5dgw-it',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_TELEGRAM_ALLOWED_USERS: APPROVER,
  };
  const { srv, port, logFile } = await bootServerRetry(base, env);
  // cleanup unique, dans le bon ordre : kill du groupe de process (attendu) → mock TG → TMPDIR
  t.after(async () => {
    await killServerGroup(srv);
    try { tg.srv.close(); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  });
  const api = apiFn(port);
  const stubReplies = (promptText) => {
    if (!fs.existsSync(stubLog)) return [];
    return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.permissionReply && l.prompt === promptText)
      .map((l) => l.permissionReply);
  };
  const dbEntries = (sid) => {
    const db = openStateDb(path.join(base, 'data'));
    try {
      const st = createStore(path.join(base, 'data'), { db });
      return st.getEntries(sid);
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  };
  return { base, srv, port, logFile, api, tg, stubLog, stubReplies, dbEntries };
}

// Envoie un message gateway via la vraie route /test, retourne le sid de la room
async function gwMessage(it, text) {
  const tst = await it.api('POST', '/api/gateway/telegram/test', { chatId: TG_CHAT, text, userId: APPROVER });
  assert.equal(tst.status, 202, `route /test → 202 (reçu ${tst.status}: ${tst.text})`);
  assert.ok(await waitFor(async () => {
    const ch = await it.api('GET', '/api/gateway/telegram/chats');
    return ch.json && ch.json.chats && ch.json.chats.some((c) => c.chatId === TG_CHAT && c.sessionId);
  }, 30000), 'room mappée vers une session');
  const chats = await it.api('GET', '/api/gateway/telegram/chats');
  return chats.json.chats.find((c) => c.chatId === TG_CHAT).sessionId;
}

async function waitRunDone(it, sid, timeoutMs = 60000) {
  assert.ok(await waitFor(async () => {
    const r = await it.api('GET', `/api/sessions/${sid}`);
    return r.status === 200 && r.json.session && r.json.session.activeRunId === null;
  }, timeoutMs, 250), `run terminé (session ${sid})`);
}

async function pendingApproval(it, sid) {
  return await waitFor(async () => {
    const r = await it.api('GET', `/api/sessions/${sid}/approvals`);
    return r.status === 200 && r.json.approvals && r.json.approvals.length > 0;
  }, 30000) ? (await it.api('GET', `/api/sessions/${sid}/approvals`)).json.approvals[0] : null;
}

test('P5.6 T9 — INTÉGRATION boucle complète : run gateway → request_permission → sendMessage AVEC inline_keyboard appr:<id>:… → callback_query d\'un approbateur (allowlist) poussé dans le mock → decide → pont ACP reçoit « selected » → run terminé, answerCallbackQuery + editMessageText « approuvé par » reçus, audit id+decision+by sans toolTitle', async (t) => {
  const it = await bootIntegration(t);
  try {
    const tog = await it.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
    assert.equal(tog.status, 200, `toggle telegram on (reçu ${tog.status}: ${tog.text})`);
    const text = 'p5dgw-a scenario:default';
    const sid = await gwMessage(it, text);
    // 1. la demande d'approbation part vers la room AVEC boutons
    const appr = await pendingApproval(it, sid);
    assert.ok(appr, 'une demande d\'approbation est pending (GET /api/sessions/:id/approvals)');
    assert.equal(appr.room && appr.room.platform, 'telegram');
    assert.equal(appr.room && appr.room.chatId, TG_CHAT, 'room = room d\'origine de la session (gateway.json)');
    assert.ok(await waitFor(() => it.tg.sent.some((m) => m && m.reply_markup)), 'sendMessage AVEC reply_markup reçu côté mock');
    const sent = it.tg.sent.find((m) => m.reply_markup);
    assert.equal(String(sent.chat_id), TG_CHAT);
    const kb = sent.reply_markup.inline_keyboard;
    assert.equal(kb[0][0].callback_data, `appr:${appr.id}:allow_once`);
    assert.equal(kb[0][1].callback_data, `appr:${appr.id}:cancelled`);
    // 2. callback_query de l'approbateur (4242, allowlist) poussé dans le mock → poll getUpdates
    it.tg.pushCallback(10, TG_CHAT, APPROVER, `appr:${appr.id}:allow_once`, 555);
    await waitRunDone(it, sid);
    // 3. le pont ACP a reçu « selected »
    const replies = it.stubReplies(text);
    assert.ok(replies.length > 0, 'le stub a reçu une réponse à sa request_permission');
    assert.deepEqual(replies[0], { outcome: { outcome: 'selected', optionId: 'allow_once' } }, 'approuvé par bouton → selected/allow_once au pont ACP');
    // 4. acquittement 200 (answerCallbackQuery) + édition du message « approuvé par <by> »
    assert.ok(await waitFor(() => it.tg.calls.some((c) => c.method === 'answerCallbackQuery' && c.body && c.body.callback_query_id === 'cbq10')), 'answerCallbackQuery reçu (200 côté mock)');
    assert.ok(await waitFor(() => it.tg.calls.some((c) => c.method === 'editMessageText')), 'editMessageText reçu');
    const edit = it.tg.calls.find((c) => c.method === 'editMessageText');
    assert.ok(String(edit.body.text).includes(`Approuvé par telegram:${APPROVER}`), `message édité « approuvé par <by> » (reçu: ${edit.body.text})`);
    // 5. aucune entrée permission_denied (c'était approuvé)
    const entries = it.dbEntries(sid);
    assert.ok(!entries.some((e) => e && e.detail && e.detail.kind === 'permission_denied'), 'pas de permission_denied (approuvé)');
    // 6. audit : gateway.approval.decide id+decision+by, jamais le toolTitle
    const auditR = await it.api('GET', '/api/audit?limit=500');
    const auditStr = JSON.stringify(auditR.json);
    assert.ok(auditStr.includes('gateway.approval.request'), 'audit gateway.approval.request présent');
    assert.ok(auditStr.includes('gateway.approval.decide'), 'audit gateway.approval.decide présent');
    assert.ok(auditStr.includes(`telegram:${APPROVER}`), 'audit avec by=telegram:4242');
    assert.ok(!auditStr.includes('rm -rf'), 'le toolTitle n\'est JAMAIS audité');
    // 7. serveur toujours vivant
    assert.ok((await fetch(`http://127.0.0.1:${it.port}/api/health`)).ok, 'serveur vivant');
  } catch (e) {
    try { console.error('--- log serveur ---\n' + fs.readFileSync(it.logFile, 'utf8').slice(-4000)); } catch { /* ignore */ }
    throw e;
  }
});

test('P5.6 T10 — INTÉGRATION refus par texte « non » de l\'approbateur dans la room pendant le run → decide cancelled → pont ACP reçoit « cancelled » + entrée permission_denied persistée + confirmation envoyée', async (t) => {
  const it = await bootIntegration(t);
  try {
    const tog = await it.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
    assert.equal(tog.status, 200);
    const text = 'p5dgw-b scenario:default';
    const sid = await gwMessage(it, text);
    const appr = await pendingApproval(it, sid);
    assert.ok(appr, 'demande pending');
    assert.ok(await waitFor(() => it.tg.sent.some((m) => m && m.reply_markup)), 'boutons envoyés');
    // réponse TEXTE « non » de l'approbateur via la route /test (handleIncoming → branche verdict)
    const non = await it.api('POST', '/api/gateway/telegram/test', { chatId: TG_CHAT, text: 'non', userId: APPROVER });
    assert.equal(non.status, 202, `verdict « non » consommé (reçu ${non.status}: ${non.text})`);
    await waitRunDone(it, sid);
    const replies = it.stubReplies(text);
    assert.ok(replies.length > 0, 'réponse permission reçue par le stub');
    assert.deepEqual(replies[0], { outcome: { outcome: 'cancelled' } }, 'refus texte → cancelled au pont ACP');
    // entrée permission_denied persistée en base (comportement F2 sur 'cancelled')
    const entries = it.dbEntries(sid);
    assert.ok(entries.some((e) => e && e.type === 'effect' && e.detail && e.detail.kind === 'permission_denied'), 'permission_denied persisté dans state.db');
    // confirmation envoyée à la room (texte, sans clavier)
    assert.ok(await waitFor(() => it.tg.sent.some((m) => m && typeof m.text === 'string' && m.text.includes('Approbation refusée') && !m.reply_markup)), 'confirmation « refusée » envoyée (texte simple)');
    // audit decide cancelled
    const auditStr = JSON.stringify((await it.api('GET', '/api/audit?limit=500')).json);
    assert.ok(auditStr.includes('gateway.approval.decide'), 'audit decide présent');
    assert.ok(!auditStr.includes('rm -rf'), 'jamais le toolTitle dans les audits');
  } catch (e) {
    try { console.error('--- log serveur ---\n' + fs.readFileSync(it.logFile, 'utf8').slice(-4000)); } catch { /* ignore */ }
    throw e;
  }
});

test('P5.6 T11 — INTÉGRATION timeout court (settings.v9.approvals.timeoutSec=2 écrit avant boot) → décision automatique « cancelled » (timer du registre) → cancelled au pont + permission_denied, aucun clic', async (t) => {
  const it = await bootIntegration(t, { settingsJson: { v9: { approvals: { approvers: [APPROVER], timeoutSec: 2 } } } });
  try {
    const tog = await it.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
    assert.equal(tog.status, 200);
    const text = 'p5dgw-c scenario:default';
    const sid = await gwMessage(it, text);
    const appr = await pendingApproval(it, sid);
    assert.ok(appr, 'demande pending (boutons envoyés)');
    assert.ok(await waitFor(() => it.tg.sent.some((m) => m && m.reply_markup)), 'sendMessage avec boutons reçu');
    // AUCUNE décision humaine → le timer du registre (2 s) annule automatiquement
    await waitRunDone(it, sid, 30000);
    const replies = it.stubReplies(text);
    assert.ok(replies.length > 0, 'réponse permission reçue par le stub');
    assert.deepEqual(replies[0], { outcome: { outcome: 'cancelled' } }, 'timeout → cancelled automatique au pont ACP');
    const entries = it.dbEntries(sid);
    assert.ok(entries.some((e) => e && e.detail && e.detail.kind === 'permission_denied'), 'permission_denied persisté (timeout = refus fail-closed)');
    // aucun answerCallbackQuery (pas de clic) ; audit approval.timeout côté registre
    assert.ok(!it.tg.calls.some((c) => c.method === 'answerCallbackQuery'), 'aucun callback (timeout, pas de clic)');
    const auditStr = JSON.stringify((await it.api('GET', '/api/audit?limit=500')).json);
    assert.ok(auditStr.includes('approval.timeout'), 'audit approval.timeout (registre) présent');
    assert.ok(!auditStr.includes('rm -rf'), 'jamais le toolTitle dans les audits');
  } catch (e) {
    try { console.error('--- log serveur ---\n' + fs.readFileSync(it.logFile, 'utf8').slice(-4000)); } catch { /* ignore */ }
    throw e;
  }
});

test('P5.6 T12 — INTÉGRATION session WEB (pas de room gateway) → demande d\'approbation SANS aucun message Telegram (room null) → décision via la route web POST /api/sessions/:id/approvals/:approvalId → « selected » au pont', async (t) => {
  const it = await bootIntegration(t);
  try {
    const tog = await it.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
    assert.equal(tog.status, 200);
    const nbApprovalMsgAvant = it.tg.sent.filter((m) => m && m.reply_markup).length;
    // session web (pas de mapping gateway.json)
    const created = await it.api('POST', '/api/sessions', { workdir: path.join(it.base, 'home') });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session.id;
    const text = 'p5dgw-web scenario:default';
    const send = await it.api('POST', `/api/sessions/${sid}/messages`, { text });
    assert.equal(send.status, 202, send.text);
    const appr = await pendingApproval(it, sid);
    assert.ok(appr, 'demande pending côté web (SSE/registre)');
    assert.equal(appr.room, null, 'session web → room null');
    // aucun message gateway avec boutons pour cette demande
    await sleep(1500); // laisser un poll passer
    const nbApres = it.tg.sent.filter((m) => m && m.reply_markup).length;
    assert.equal(nbApres, nbApprovalMsgAvant, 'AUCUN sendMessage avec reply_markup pour une session web (pas de room)');
    // décision côté web (web authentifié = approbateur)
    const dec = await it.api('POST', `/api/sessions/${sid}/approvals/${appr.id}`, { decision: 'allow_once' });
    assert.equal(dec.status, 200, `décision web → 200 (reçu ${dec.status}: ${dec.text})`);
    await waitRunDone(it, sid);
    const replies = it.stubReplies(text);
    assert.ok(replies.length > 0, 'réponse permission reçue par le stub');
    assert.deepEqual(replies[0], { outcome: { outcome: 'selected', optionId: 'allow_once' } }, 'approbation web → selected au pont ACP');
    // toujours aucun message d'approbation parti vers Telegram
    assert.equal(it.tg.sent.filter((m) => m && m.reply_markup).length, nbApprovalMsgAvant, 'toujours aucun bouton parti vers Telegram');
  } catch (e) {
    try { console.error('--- log serveur ---\n' + fs.readFileSync(it.logFile, 'utf8').slice(-4000)); } catch { /* ignore */ }
    throw e;
  }
});
