// tests/fix-S1.test.js — correctif F1 (faille S1, critique — audit 2026-12-12 §1/§5) :
// le pairing protège désormais TOUS les chats (DM, groupes Telegram, salons Discord/Slack).
//
// - dmOnly:true = « les groupes non approuvés sont REFUSÉS SILENCIEUSEMENT » (pending enregistré
//   pour l'admin, AUCUNE réponse au groupe, AUCUN run) ; dmOnly:false = acquittement aussi dans les groupes.
// - Allowlist par utilisateur : VIBECODEWEB_GATEWAY_ALLOWED_USERS (CSV, toutes plateformes) +
//   VIBECODEWEB_<PLATFORM>_ALLOWED_USERS — vérifiée sur inc.userId pour CHAQUE message, y compris
//   dans un chat approuvé. Allowlist définie + userId hors liste → aucun run (refus, ou silence
//   selon dmOnly pour les groupes). Aucune allowlist → comportement pairing seul (chat approuvé = ok).
// - Codes de pairing : expiration 1 h, max 3 demandes en attente par plateforme, lockout après
//   5 mauvais codes (anti bruteforce) — persisté dans pairing.json (0600), code jamais loggué/audité.
// - VIBECODEWEB_GATEWAY_ALLOWED_CHATS (H2) reste supporté et s'ajoute au gate.
//
// Méthode : tests unitaires purs de src/core/pairing.js + intégration (vrai serveur booté en process
// fils, mock API Telegram + mock API Discord, faux binaire vibe — AUCUN vrai run vibe).
// Sessions construites via les vrais chemins (polling gateway / route /test / approve).
// Ports aléatoires 17000–17499 avec retry (contrat §49.1). Données dans des répertoires temporaires.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S1.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pairingCore from '../src/core/pairing.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'S'.repeat(32);
const TG_TOKEN = 'test-bot-token-fix-s1';
const DC_CHANNEL = '444555666777'; // salon texte de serveur (type 0 → isPrivate false)

/* ================= Tests unitaires purs — src/core/pairing.js ================= */

test('F1 (unit) — gateApplies couvre TOUS les chats (DM, groupes, salons) quand la barrière est active', () => {
  const st = (config) => ({ ...pairingCore.defaultPairingState(), config });
  for (const dmOnly of [true, false]) {
    const s = st({ allowAllUsers: false, pairingRequired: true, dmOnly });
    assert.equal(pairingCore.gateApplies(s, true), true, `dmOnly=${dmOnly} : DM verrouillé`);
    assert.equal(pairingCore.gateApplies(s, false), true, `dmOnly=${dmOnly} : groupe/salon verrouillé (F1/S1)`);
  }
  for (const cfg of [
    { allowAllUsers: true, pairingRequired: true, dmOnly: true },
    { allowAllUsers: false, pairingRequired: false, dmOnly: false },
  ]) {
    const s = st(cfg);
    assert.equal(pairingCore.gateApplies(s, true), false);
    assert.equal(pairingCore.gateApplies(s, false), false);
  }
});

test('F1 (unit) — resolveAllowedUsers / isUserAllowed : union globale+plateforme, null si aucune, fail-closed', () => {
  const env = {};
  // aucune allowlist définie → null (comportement pairing seul)
  assert.equal(pairingCore.resolveAllowedUsers(env, 'telegram'), null);
  assert.equal(pairingCore.resolveAllowedUsers(env, 'discord'), null);
  assert.equal(pairingCore.resolveAllowedUsers(env, 'signal'), null); // plateforme inconnue
  // globale seule
  env.VIBECODEWEB_GATEWAY_ALLOWED_USERS = '1001, 1002 ,';
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'telegram')].sort(), ['1001', '1002']);
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'slack')].sort(), ['1001', '1002']);
  // + spécifique plateforme (union)
  env.VIBECODEWEB_TELEGRAM_ALLOWED_USERS = '42';
  const tg = pairingCore.resolveAllowedUsers(env, 'telegram');
  assert.deepEqual([...tg].sort(), ['1001', '1002', '42']);
  env.VIBECODEWEB_DISCORD_ALLOWED_USERS = '7';
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'discord')].sort(), ['1001', '1002', '7']);
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'telegram')].sort(), ['1001', '1002', '42']);
  // isUserAllowed : null → true (pas d'allowlist), userId absent + allowlist définie → false
  assert.equal(pairingCore.isUserAllowed(null, '42'), true);
  assert.equal(pairingCore.isUserAllowed(null, undefined), true);
  assert.equal(pairingCore.isUserAllowed(tg, '42'), true);
  assert.equal(pairingCore.isUserAllowed(tg, 42), true); // number accepté (stringifié)
  assert.equal(pairingCore.isUserAllowed(tg, '777'), false);
  assert.equal(pairingCore.isUserAllowed(tg, undefined), false);
  assert.equal(pairingCore.isUserAllowed(tg, ''), false);
  assert.equal(pairingCore.isUserAllowed(new Set(['1']), '1'), true);
  assert.equal(pairingCore.isUserAllowed(new Set(), '1'), false);
});

test('F1 (unit) — registerPending : TTL 1 h, max 3 pending par plateforme, purge des demandes expirées', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-02-01T00:00:00.000Z';
  const r1 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '1', label: 'a', userId: '42' }, now);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.entry.expiresAt, '2026-02-01T01:00:00.000Z'); // CODE_TTL_MS = 1 h
  pairingCore.registerPending(s, { platform: 'telegram', chatId: '2' }, now);
  const r3 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '3' }, now);
  assert.equal(r3.reason, 'ok');
  assert.equal(Object.keys(s.pending).length, 3);
  // 4ᵉ demande en attente sur la MÊME plateforme → refusée (max_pending), rien d'enregistré
  const r4 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '4' }, now);
  assert.equal(r4.reason, 'max_pending');
  assert.equal(r4.entry, null);
  assert.equal(Object.keys(s.pending).length, 3);
  // autre plateforme : compteur indépendant
  const r5 = pairingCore.registerPending(s, { platform: 'discord', chatId: '9' }, now);
  assert.equal(r5.reason, 'ok');
  // demande expirée (> 1 h) → purgée, recréée avec un NOUVEAU code
  const r6 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '1' }, '2026-02-01T02:00:00.000Z');
  assert.equal(r6.created, true);
  assert.notEqual(r6.entry.code, r1.entry.code);
  assert.equal(r6.entry.expiresAt, '2026-02-01T03:00:00.000Z');
  // à 02:00, telegram 1/2/3 (expirés à 01:00) ET discord:9 (expiré à 01:00) sont purgés
  assert.equal(Object.keys(s.pending).filter((k) => k.startsWith('telegram:')).length, 1); // seul le nouveau telegram:1
  assert.equal(Object.keys(s.pending).filter((k) => k.startsWith('discord:')).length, 0);
  // pruneExpiredPending explicite
  const n = pairingCore.pruneExpiredPending(s, '2026-02-01T04:00:00.000Z');
  assert.equal(n, 1);
  assert.equal(Object.keys(s.pending).length, 0);
});

test('F1 (unit) — verifyPendingCode : bad_code → lockout après 5 échecs (bon code ensuite refusé), ok, expiré, no_pending', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-02-01T00:00:00.000Z';
  // no_pending
  let v = pairingCore.verifyPendingCode(s, 'telegram', '999', 'AAAAAA', now);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'no_pending');
  const { entry } = pairingCore.registerPending(s, { platform: 'telegram', chatId: '500', label: 'C', userId: '42' }, now);
  const code = entry.code;
  // 4 mauvais codes → bad_code avec attempts croissant
  for (let i = 1; i <= 4; i++) {
    v = pairingCore.verifyPendingCode(s, 'telegram', '500', 'ZZZZZZ', now);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'bad_code');
    assert.equal(v.attempts, i);
    assert.equal(v.attemptsLeft, 5 - i);
  }
  // 5ᵉ mauvais code → lockout
  v = pairingCore.verifyPendingCode(s, 'telegram', '500', 'ZZZZZZ', now);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'locked');
  assert.equal(s.pending['telegram:500'].locked, true);
  assert.equal(s.pending['telegram:500'].attempts, 5);
  // même le BON code est refusé après le lockout (anti bruteforce)
  v = pairingCore.verifyPendingCode(s, 'telegram', '500', code, now);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'locked');
  assert.equal(pairingCore.isApproved(s, 'telegram', '500'), false);
  // purge admin (reject) puis nouvelle demande : le bon code approuve (by "code")
  assert.equal(pairingCore.rejectPending(s, 'telegram', '500'), true);
  const r2 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '500', label: 'C2', userId: '42' }, now);
  v = pairingCore.verifyPendingCode(s, 'telegram', '500', r2.entry.code, now);
  assert.equal(v.ok, true);
  assert.equal(v.approved.by, 'code');
  assert.equal(pairingCore.isApproved(s, 'telegram', '500'), true);
  assert.equal(s.pending['telegram:500'], undefined, 'pending consommé par l\'approbation');
  // code expiré (> 1 h) → refus 'expired' + pending purgé
  const r3 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '600' }, now);
  v = pairingCore.verifyPendingCode(s, 'telegram', '600', r3.entry.code, '2026-02-01T02:30:00.000Z');
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'expired');
  assert.equal(s.pending['telegram:600'], undefined);
});

test('F1 (unit) — normalizePairingState conserve expiresAt/attempts/locked (legacy : expiresAt = firstSeenAt + 1 h) + store 0600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fixS1-store-'));
  try {
    const file = path.join(dir, 'pairing.json');
    fs.writeFileSync(file, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {
        'telegram:7': { id: 'telegram:7', platform: 'telegram', chatId: '7', label: 'L', userId: '42', firstSeenAt: '2026-02-01T00:00:00.000Z', code: 'ABC123' }, // legacy : sans expiresAt
        'telegram:8': { id: 'telegram:8', platform: 'telegram', chatId: '8', label: 'M', userId: '43', firstSeenAt: '2026-02-01T00:00:00.000Z', expiresAt: '2026-02-01T00:20:00.000Z', attempts: 2, locked: true, code: 'DEF234' },
      },
      approved: {},
    }), { mode: 0o600 });
    const st = pairingCore.createPairingStore(file);
    assert.equal(st.data.pending['telegram:7'].expiresAt, '2026-02-01T01:00:00.000Z', 'legacy : expiresAt recalé depuis firstSeenAt + TTL');
    assert.equal(st.data.pending['telegram:7'].attempts, 0);
    assert.equal(st.data.pending['telegram:7'].locked, false);
    assert.equal(st.data.pending['telegram:8'].expiresAt, '2026-02-01T00:20:00.000Z');
    assert.equal(st.data.pending['telegram:8'].attempts, 2);
    assert.equal(st.data.pending['telegram:8'].locked, true);
    // listPending expose les nouveaux champs (UI admin)
    const lp = pairingCore.listPending(st.data);
    assert.equal(lp.find((p) => p.chatId === '8').attempts, 2);
    assert.equal(lp.find((p) => p.chatId === '8').locked, true);
    assert.ok(lp.find((p) => p.chatId === '7').expiresAt);
    // persistance 0600 + roundtrip des nouveaux champs
    st.persist();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const st2 = pairingCore.createPairingStore(file);
    assert.equal(st2.data.pending['telegram:8'].locked, true);
    assert.equal(st2.data.pending['telegram:8'].attempts, 2);
    assert.equal(st2.data.pending['telegram:8'].expiresAt, '2026-02-01T00:20:00.000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================= Harnais d'intégration : vrai serveur + mocks plateformes + faux vibe ================= */

function startTgMock() {
  const queue = [];
  const sent = [];
  let updateId = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') return json({ ok: true, result: queue.splice(0, queue.length) });
    if (method === 'sendMessage' || method === 'sendChatAction') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { sent.push(JSON.parse(b)); } catch { /* ignore */ }
        json({ ok: true, result: { message_id: sent.length } });
      });
      return;
    }
    json({ ok: false, error: 'not found' }, 404);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      port: srv.address().port,
      sent,
      push(chatId, text, { type = 'private', label = 'T', userId = 42 } = {}) {
        updateId += 1;
        queue.push({
          update_id: updateId,
          message: {
            message_id: updateId,
            date: 1,
            chat: { id: chatId, type, first_name: label, title: type === 'group' ? 'Groupe test' : undefined },
            from: { id: userId, first_name: label },
            text,
          },
        });
      },
      pongs: () => sent.filter((m) => /pong\(/.test(String(m.text))),
    }));
  });
}

function startDcMock() {
  const queue = [];
  const sent = [];
  let msgId = 900000000000000000n;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean); // ex. ['channels', id, 'messages']
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && parts[0] === 'users' && parts[1] === '@me') return json({ id: 'bot-dc-1' });
    if (req.method === 'GET' && parts[0] === 'channels' && parts[2] === 'messages') {
      return json(queue.splice(0, queue.length)); // liste de messages (snowflakes croissants)
    }
    if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'messages') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { sent.push(JSON.parse(b)); } catch { /* ignore */ }
        json({ id: String(++msgId), channel_id: parts[1] });
      });
      return;
    }
    if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'typing') {
      res.writeHead(204); res.end(); return;
    }
    json({ ok: false }, 404);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      port: srv.address().port,
      sent,
      push(channelId, content, userId) {
        msgId += 1n;
        queue.push({ id: String(msgId), channel_id: String(channelId), content, author: { id: String(userId), bot: false } });
      },
    }));
  });
}

function writeFakeVibe(base) {
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  return p;
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur mort au démarrage (exit ' + srv.exitCode + ') — voir ' + logFile);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('boot timeout port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // contrat §49.1 : port aléatoire 17000–17499
    try {
      return await bootServerOnce(base, env, port);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body, { auth = true, xw = true } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = `Bearer ${TOKEN}`;
    if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

async function waitFor(cond, timeoutMs = 20000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Boot un serveur réel (process fils) + mock Telegram (+ mock Discord si opts.discord) + faux vibe.
 * opts.seedPairing écrit data/pairing.json AVANT le boot. Retourne un handle ; le cleanup est
 * enregistré sur t.after.
 */
async function setupGw(t, extraEnv = {}, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fixS1-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fakeVibe = writeFakeVibe(base);
  const tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    ...extraEnv,
  };
  if (opts.seedPairing) {
    fs.mkdirSync(path.join(base, 'data'), { recursive: true });
    fs.writeFileSync(path.join(base, 'data', 'pairing.json'), JSON.stringify(opts.seedPairing), { mode: 0o600 });
  }
  let dc = null;
  if (opts.discord) {
    dc = await startDcMock();
    env.DISCORD_BOT_TOKEN = 'dc-token-fix-s1';
    env.VIBECODEWEB_DISCORD_API_BASE = `http://127.0.0.1:${dc.port}`;
    env.VIBECODEWEB_DISCORD_CHANNELS = opts.discord.channel; // salon texte de serveur (type 0)
  }
  const { srv, port, logFile } = await bootServerRetry(base, env);
  const handle = {
    base, tg, dc, srv, port, logFile,
    api: apiFn(port),
    pushTg: (chatId, text, o) => tg.push(chatId, text, o),
    pushDc: (channelId, content, userId) => dc.push(channelId, content, userId),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 200));
    try { tg.srv.close(); } catch { /* ignore */ }
    if (dc) { try { dc.srv.close(); } catch { /* ignore */ } }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return handle;
}

/* ================= Intégration — serveur A : config par défaut, AUCUNE allowlist utilisateurs ================= */

test('F1 intégration A — config par défaut (pairingRequired, dmOnly:true) : groupes/salons verrouillés, codes', async (t) => {
  const h = await setupGw(t, {}, { discord: { channel: DC_CHANNEL } });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  await h.api('POST', '/api/gateway/discord/toggle', { enabled: true });

  await t.test('groupe Telegram non approuvé → AUCUN run, refus SILENCIEUX (dmOnly:true), pending visible de l\'admin', async () => {
    h.pushTg(-100777, 'salut le groupe', { type: 'group', label: 'Groupe S1', userId: 42 });
    const got = await waitFor(async () => (await h.api('GET', '/api/pairing')).json.pending.some((p) => p.platform === 'telegram' && p.chatId === '-100777'));
    assert.ok(got, 'demande pending enregistrée (visible dans l\'UI admin)');
    await sleep(2500); // laisser passer 2 polls
    const g = await h.api('GET', '/api/pairing');
    const pend = g.json.pending.find((p) => p.chatId === '-100777');
    assert.ok(pend.expiresAt, 'péremption du code (expiresAt) persistée');
    assert.equal(pend.locked, false);
    assert.equal(pend.attempts, 0);
    // SILENCE : aucun acquittement envoyé au groupe (dmOnly:true)
    assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '-100777'), 'dmOnly:true → aucune réponse au groupe non approuvé');
    // AUCUN run
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-100777'), 'aucun run pour le groupe non approuvé');
    const chats = await h.api('GET', '/api/gateway/telegram/chats');
    assert.ok(!chats.json.chats.some((c) => c.chatId === '-100777'), 'pas de mapping de room');
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'), 'aucune session créée');
    // la route /test est bloquée aussi
    const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '-100777', text: 'test route groupe', isPrivate: false, userId: '42' });
    assert.equal(r.status, 202);
    assert.equal(r.json.enqueued, false, 'rien n\'est enfilé pour un groupe non approuvé');
  });

  await t.test('DM non approuvé → pending + acquittement (comportement conservé)', async () => {
    const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '424243', text: 'salut dm' });
    assert.equal(r.json.enqueued, false);
    const g = await h.api('GET', '/api/pairing');
    assert.ok(g.json.pending.some((p) => p.chatId === '424243'));
    assert.ok(h.tg.sent.some((m) => String(m.chat_id) === '424243' && /en attente d'approbation/.test(String(m.text))), 'acquittement envoyé en DM');
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '424243'));
    await h.api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '424243' }); // cleanup
  });

  await t.test('groupe approuvé → bienvenue + run (aucune allowlist définie = comportement pairing seul)', async () => {
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '-100777' });
    assert.equal(ap.status, 200);
    assert.equal(ap.json.approved.by, 'admin');
    assert.ok(h.tg.sent.some((m) => String(m.chat_id) === '-100777' && /approuv/i.test(String(m.text))), 'bienvenue envoyée au groupe approuvé');
    h.pushTg(-100777, 'run dans le groupe', { type: 'group', label: 'Groupe S1', userId: 42 });
    const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '-100777' && /run dans le groupe/.test(String(m.text))));
    assert.ok(ran, 'groupe approuvé → run (aucune allowlist utilisateurs définie)');
    const chats = await h.api('GET', '/api/gateway/telegram/chats');
    assert.ok(chats.json.chats.some((c) => c.chatId === '-100777'), 'mapping créé après approbation');
  });

  await t.test('code de pairing correct → chat approuvé (by code) + run ; mauvais code → attempts sans approbation', async () => {
    await h.api('POST', '/api/gateway/telegram/test', { chatId: '777001', text: 'demande de pairing' });
    let g = await h.api('GET', '/api/pairing');
    const p = g.json.pending.find((x) => x.chatId === '777001');
    assert.ok(p, 'pending créé');
    const code = p.code;
    // mauvais code → bad_code (attempts=1), pas d'approbation, pas de run
    const t1 = await h.api('POST', '/api/gateway/telegram/test', { chatId: '777001', text: 'AAAAAA' });
    assert.equal(t1.json.enqueued, false);
    g = await h.api('GET', '/api/pairing');
    assert.equal(g.json.pending.find((x) => x.chatId === '777001').attempts, 1);
    assert.ok(!g.json.approved.some((a) => a.chatId === '777001'));
    // bon code → approuvé by "code" + bienvenue
    const t2 = await h.api('POST', '/api/gateway/telegram/test', { chatId: '777001', text: code });
    assert.equal(t2.json.enqueued, false, 'le message-code lui-même ne lance pas de run');
    g = await h.api('GET', '/api/pairing');
    const ap = g.json.approved.find((a) => a.chatId === '777001');
    assert.ok(ap, 'chat approuvé par le code');
    assert.equal(ap.by, 'code');
    assert.ok(!g.json.pending.some((x) => x.chatId === '777001'), 'pending consommé');
    assert.ok(h.tg.sent.some((m) => String(m.chat_id) === '777001' && /approuv/i.test(String(m.text))), 'bienvenue envoyée');
    // message suivant → run
    h.pushTg(777001, 'après le code', { type: 'private', label: 'Code', userId: 42 });
    const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '777001' && /après le code/.test(String(m.text))));
    assert.ok(ran, 'run après approbation par code');
    // le code n'est JAMAIS audité ni loggué
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('gateway.pairing.verify'));
    assert.ok(!audit.includes(code), 'le code de pairing ne doit jamais être audité');
    const slog = fs.readFileSync(h.logFile, 'utf8');
    assert.ok(!slog.includes(code), 'le code ne doit jamais apparaître dans les logs serveur');
    assert.ok(!slog.includes(TG_TOKEN), 'le token Telegram ne doit jamais être loggué');
  });

  await t.test('5 mauvais codes → lockout anti bruteforce ; même le bon code est alors refusé', async () => {
    await h.api('POST', '/api/gateway/telegram/test', { chatId: '888002', text: 'demande lockout' });
    let g = await h.api('GET', '/api/pairing');
    const code888 = g.json.pending.find((x) => x.chatId === '888002').code;
    for (let i = 0; i < pairingCore.MAX_CODE_ATTEMPTS; i++) {
      const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '888002', text: 'ZZZZZZ' });
      assert.equal(r.json.enqueued, false);
    }
    g = await h.api('GET', '/api/pairing');
    const pend = g.json.pending.find((x) => x.chatId === '888002');
    assert.ok(pend, 'pending toujours là (verrouillé, pas supprimé)');
    assert.equal(pend.attempts, 5);
    assert.equal(pend.locked, true);
    // le bon code est refusé après le lockout
    await h.api('POST', '/api/gateway/telegram/test', { chatId: '888002', text: code888 });
    g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.approved.some((a) => a.chatId === '888002'), 'lockout : même le bon code est refusé');
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '888002'), 'aucun run');
    // audit : raisons seulement, jamais les codes
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('locked'));
    assert.ok(!audit.includes(code888) && !audit.includes('ZZZZZZ'), 'aucun code (bon ou mauvais) audité');
    // purge admin
    assert.equal((await h.api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '888002' })).status, 200);
    g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.pending.some((x) => x.chatId === '888002'));
  });

  await t.test('salon Discord de serveur (type 0, isPrivate=false) non approuvé → AUCUN run', async () => {
    h.pushDc(DC_CHANNEL, 'salut discord salon', '111');
    const got = await waitFor(async () => (await h.api('GET', '/api/pairing')).json.pending.some((p) => p.platform === 'discord' && p.chatId === DC_CHANNEL));
    assert.ok(got, 'pending discord enregistré (salon de serveur verrouillé — F1/S1)');
    await sleep(2500);
    assert.equal(h.dc.sent.length, 0, 'aucune réponse envoyée au salon non approuvé (silence dmOnly:true)');
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'discord'), 'aucune session discord créée');
    const chats = await h.api('GET', '/api/gateway/discord/chats');
    assert.equal(chats.json.chats.length, 0, 'pas de mapping de salon');
    // route /test aussi bloquée
    const r = await h.api('POST', '/api/gateway/discord/test', { chatId: DC_CHANNEL, text: 'test salon discord', isPrivate: false, userId: '111' });
    assert.equal(r.status, 202);
    assert.equal(r.json.enqueued, false, 'rien n\'est enfilé pour un salon non approuvé');
    // approbation explicite → le salon peut alors servir
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'discord', chatId: DC_CHANNEL });
    assert.equal(ap.status, 200);
    assert.ok(h.dc.sent.some((m) => /approuv/i.test(String(m.content))), 'bienvenue envoyée au salon approuvé');
  });
});

/* ================= Intégration — code expiré (> 1 h) ================= */

test('F1 intégration — code de pairing expiré (> 1 h) → refus, demande purgée', async (t) => {
  const seed = {
    migrated: true,
    config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
    pending: {
      'telegram:555555': {
        id: 'telegram:555555', platform: 'telegram', chatId: '555555', label: 'Expiré', userId: '42',
        firstSeenAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T01:00:00.000Z',
        attempts: 0, locked: false, code: 'ABC123',
      },
    },
    approved: {},
  };
  const h = await setupGw(t, {}, { seedPairing: seed });
  // le code soumis après expiration est REFUSÉ (pas d'approbation, pas de run, pending purgé)
  const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '555555', text: 'ABC123' });
  assert.equal(r.json.enqueued, false);
  let g = await h.api('GET', '/api/pairing');
  assert.ok(!g.json.approved.some((a) => a.chatId === '555555'), 'code expiré → pas d\'approbation');
  assert.ok(!g.json.pending.some((p) => p.chatId === '555555'), 'demande expirée purgée');
  assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '555555'), 'aucun run');
  // un message normal recrée une demande fraîche avec un NOUVEAU code (TTL 1 h)
  await h.api('POST', '/api/gateway/telegram/test', { chatId: '555555', text: 'nouvelle demande' });
  g = await h.api('GET', '/api/pairing');
  const p = g.json.pending.find((x) => x.chatId === '555555');
  assert.ok(p, 'nouvelle demande enregistrée');
  assert.notEqual(p.code, 'ABC123');
  assert.ok(p.expiresAt > p.firstSeenAt, 'nouvelle péremption 1 h');
});

/* ================= Intégration — serveur B : allowlist par utilisateur ================= */

test('F1 intégration B — allowlist utilisateurs (VIBECODEWEB_GATEWAY_ALLOWED_USERS=1001 + VIBECODEWEB_TELEGRAM_ALLOWED_USERS=42)', async (t) => {
  const h = await setupGw(t, {
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: '1001',
    VIBECODEWEB_TELEGRAM_ALLOWED_USERS: '42',
  });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });

  await t.test('chat non approuvé + userId hors allowlist → aucun pending, aucun run (gate user avant pairing)', async () => {
    h.pushTg(-200556, 'groupe inconnu user 777', { type: 'group', label: 'G', userId: 777 });
    await sleep(2500);
    const g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.pending.some((p) => p.chatId === '-200556'), 'aucune demande enregistrée pour un utilisateur non autorisé');
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-200556'));
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'));
  });

  await t.test('groupe approuvé + userId hors allowlist → AUCUN run (silence groupe) ; user 42 et 1001 → run', async () => {
    // approbation explicite du groupe (l'admin connaît le chatId)
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '-200555' });
    assert.equal(ap.status, 200);
    // user 777 : ni dans l'allowlist globale (1001) ni telegram (42) → refusé, AUCUN run
    h.pushTg(-200555, 'groupe user 777', { type: 'group', label: 'Groupe B', userId: 777 });
    await sleep(2500);
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-200555' && /user 777/.test(String(m.text))), 'user hors allowlist → aucun run dans le groupe approuvé');
    assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '-200555' && /non autorisé/.test(String(m.text))), 'groupe + dmOnly:true → refus silencieux');
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'), 'aucune session créée par l\'utilisateur non autorisé');
    // user 42 (allowlist telegram) → run
    h.pushTg(-200555, 'groupe user 42', { type: 'group', label: 'Groupe B', userId: 42 });
    const ran42 = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '-200555' && /user 42/.test(String(m.text))));
    assert.ok(ran42, 'groupe approuvé + user 42 dans VIBECODEWEB_TELEGRAM_ALLOWED_USERS → run');
    // user 1001 (allowlist globale seule) → run aussi
    h.pushTg(-200555, 'groupe user 1001', { type: 'group', label: 'Groupe B', userId: 1001 });
    const ran1001 = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '-200555' && /user 1001/.test(String(m.text))));
    assert.ok(ran1001, 'groupe approuvé + user 1001 dans VIBECODEWEB_GATEWAY_ALLOWED_USERS → run');
  });

  await t.test('DM approuvé + userId hors allowlist → AUCUN run + message de refus ; user allowlisté → run', async () => {
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '424999' });
    assert.equal(ap.status, 200);
    // user 777 en DM approuvé → refus avec message (DM = pas silencieux)
    h.pushTg(424999, 'dm user 777', { type: 'private', label: 'DM B', userId: 777 });
    const denied = await waitFor(() => h.tg.sent.some((m) => String(m.chat_id) === '424999' && /non autorisé/.test(String(m.text))));
    assert.ok(denied, 'message de refus envoyé en DM (allowlist non satisfaite)');
    await sleep(1500);
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '424999' && /user 777/.test(String(m.text))), 'DM approuvé mais user hors allowlist → aucun run');
    // user 42 → run
    h.pushTg(424999, 'dm user 42', { type: 'private', label: 'DM B', userId: 42 });
    const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '424999' && /user 42/.test(String(m.text))));
    assert.ok(ran, 'DM approuvé + user dans l\'allowlist → run');
    // audit : refus tracé (sans contenu)
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('user-not-allowed'), 'refus allowlist audité');
    assert.ok(!audit.includes('dm user 777'), 'jamais de contenu de message dans l\'audit');
  });
});
