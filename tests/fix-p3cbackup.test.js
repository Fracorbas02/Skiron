// tests/fix-p3cbackup.test.js — vague 3c : 1 finding MEDIUM dans src/features/backup.js.
//
// Finding (MEDIUM, audit B8) — POST /api/backup/restore : après writeAtomic0600 des fichiers
// data/*.json (gateway.json, pairing.json inclus), les stores EN MÉMOIRE de la feature gateway
// (créés dans register() de src/features/gateway.js via createGatewayStore + createPairingStore)
// gardaient leur ANCIEN contenu → au prochain persist() gateway (poll, toggle, mapping de chat,
// pairing) ils RÉÉCRIVaient les fichiers restaurés avec l'ancien état, annulant le restore.
// FIX : après l'écriture des fichiers data, le handler appelle le hook exposé par gateway.js
// (commit c06a70b) ctx.gatewayReloadFromDisk() (recharge gateway.json + pairing.json en mémoire
// SANS persister) et expose restored.gatewayReloaded / restored.pairingReloaded dans la réponse.
//
// Test 1 (intégration, vrais chemins) : boot du vrai server.js en fils (faux binaire vibe, TMPDIR
// isolé = homeDir de test, port aléatoire 17000–17499 + retry — contrat §49.1), mock API Telegram :
//   1. toggle telegram ON + mapping d'une room → état mémoire/disque « ancien » (enabled=true) ;
//   2. bundle de restore minimal valide (lu dans validateBundle : data.gateway + data.pairing,
//      état DIFFÉRENT : telegram enabled=false, lastUpdateId=9999, chat mappé sur une autre session,
//      pairing approved by:'restore') → POST /api/backup/restore → 200 + gatewayReloaded:true ;
//   3. GET /api/gateway/status + /api/gateway/telegram/chats + /api/pairing reflètent l'état
//      RESTAURÉ (rechargé en mémoire depuis le disque) ;
//   4. prochain persist gateway (mapping d'une 2e room via POST /api/gateway/telegram/chats) et
//      prochain persist pairing (PATCH /api/pairing/config) → lecture des fichiers sur disque :
//      l'état restauré est TOUJOURS là (l'ancien état mémoire n'a pas écrasé le restore).
//      Anti-régression : sans le fix, data/gateway.json contiendrait enabled=true (ancien état).
// Test 2 (in-process) : hook absent (feature gateway non chargée) → restore OK, pas d'erreur,
// restored.gatewayReloaded === false, fichiers bien écrits.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p3cbackup.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as backupMod from '../src/features/backup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const TG_CHAT = '424242';
const TG_CHAT2 = '777000';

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

/* ---------- mock API Telegram (getUpdates vide : snapshot initial OK, aucun run) ---------- */
function startTgMock() {
  const sent = [];
  const state = { updates: [] };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') return json({ ok: true, result: state.updates });
    if (method === 'sendMessage' || method === 'sendChatAction') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { const o = JSON.parse(b); if (method === 'sendMessage') sent.push(o); } catch { /* ignore */ }
        json({ ok: true, result: { message_id: sent.length } });
      });
      return;
    }
    json({ ok: false }, 404);
  });
  return listen(srv).then((port) => ({ srv, port, sent, state }));
}

/* ---------- faux binaire vibe headless (jamais de vrai run) ---------- */
function writeFakeVibe(base) {
  const log = path.join(base, 'vibe-argv.log');
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      "import fs from 'node:fs';\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n` +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\n' +
      "emit({ id: 'e1', sessionId: 'fake-sess-1', turnId: 't1', type: 'message', role: 'assistant', text: 'pong(' + p.slice(0, 60) + ')' });\n",
    { mode: 0o755 }
  );
  return { bin: p, log };
}

/* ---------- boot du vrai serveur (port aléatoire 17000–17499 + retry, ownership /api/meta) ---------- */
async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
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
      throw new Error(`boot timeout port ${port}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = randomPort(); // contrat §49.1 : 17000–17499 + retry
    try {
      return await bootServerOnce(base, env, port);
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Boot un vrai serveur + mock Telegram + faux vibe, TMPDIR isolé.
 */
async function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3cbackup-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fake = writeFakeVibe(base);
  const tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fake.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0', // déterministe : pas de mini-run de titrage
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600', // pas de poll pendant le test (persist testé = mapping de chat)
    VIBECODEWEB_PAIRING: '0', // barrière pairing désactivée : le test ne porte pas sur le gate
    TELEGRAM_BOT_TOKEN: 'tg-token-p3cbackup',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  };
  const { srv, port, logFile } = await bootServerRetry(base, env);
  const handle = {
    base,
    fake,
    tg,
    srv,
    port,
    logFile,
    api: apiFn(port),
    gatewayJson: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8')),
    pairingJson: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'pairing.json'), 'utf8')),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    try { tg.srv.close(); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return handle;
}

/* ================= Test 1 (intégration) — restore recharge en mémoire les stores gateway/pairing ================= */

test('restore backup : ctx.gatewayReloadFromDisk rechargé en mémoire — status reflète l\'état restauré et le prochain persist gateway/pairing ne l\'écrase pas', async (t) => {
  const h = await setup(t);

  // --- 1. état « ancien » via les vrais chemins : toggle telegram ON + mapping d'une room ---
  const on = await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.telegram.enabled, true);

  const sess = await h.api('POST', '/api/sessions', {});
  assert.equal(sess.status, 201, sess.text);
  const sid = sess.json.session.id;
  assert.ok(sid, 'session web créée (id pour le mapping restauré)');

  const map1 = await h.api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT });
  assert.equal(map1.status, 201, map1.text);
  const roomSessionId = map1.json.chat.sessionId;
  assert.ok(roomSessionId && roomSessionId !== sid, 'room mappée sur sa propre session (ensureRoom)');

  // état ancien en mémoire ET sur disque : enabled=true, chat mappé sur roomSessionId
  let st = await h.api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.enabled, true);
  assert.equal(h.gatewayJson().telegram.enabled, true, 'disque: ancien état enabled=true');
  assert.equal(h.gatewayJson().telegram.chats[TG_CHAT].sessionId, roomSessionId);

  // --- 2. bundle de restore minimal valide (format lu dans validateBundle) : état DIFFÉRENT ---
  const bundle = {
    format: 'vibecodeweb-backup',
    version: 1,
    data: {
      gateway: {
        telegram: {
          enabled: false, // différent de l'état mémoire (true)
          initialized: false,
          lastUpdateId: 9999, // marqueur du restore
          lastMessageId: null,
          lastTs: null,
          chats: { [TG_CHAT]: { sessionId: sid, title: `telegram: ${TG_CHAT}`, createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true } },
        },
      },
      pairing: {
        migrated: true,
        config: { allowAllUsers: false, pairingRequired: false, dmOnly: false },
        pending: {},
        approved: { [`telegram:${TG_CHAT}`]: { platform: 'telegram', chatId: TG_CHAT, label: 'T', approvedAt: '2026-01-01T00:00:00.000Z', by: 'restore' } },
      },
    },
  };
  const rs = await h.api('POST', '/api/backup/restore', bundle);
  assert.equal(rs.status, 200, rs.text);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.restored.dataFiles, 2, 'gateway.json + pairing.json écrits');
  assert.equal(rs.json.restored.gatewayReloaded, true, 'hook gatewayReloadFromDisk appelé et gateway.json rechargé en mémoire');
  assert.equal(rs.json.restored.pairingReloaded, true, 'pairing.json rechargé en mémoire');
  assert.equal(typeof rs.json.snapshot, 'string', 'snapshot pre-restore présent');
  assert.equal(rs.json.restartRequired, true, 'champ compat UI conservé');

  // --- 3a. le disque contient l'état restauré ---
  const gwDisk = h.gatewayJson();
  assert.equal(gwDisk.telegram.enabled, false, 'disque restauré: enabled=false');
  assert.equal(gwDisk.telegram.lastUpdateId, 9999, 'disque restauré: lastUpdateId=9999');
  assert.equal(gwDisk.telegram.chats[TG_CHAT].sessionId, sid, 'disque restauré: chat mappé sur la session du bundle');
  const prDisk = h.pairingJson();
  assert.equal(prDisk.approved[`telegram:${TG_CHAT}`].by, 'restore', 'disque restauré: pairing approved by=restore');

  // --- 3b. la MÉMOIRE reflète l'état restauré (rechargé depuis le disque par le hook) ---
  st = await h.api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.enabled, false, 'mémoire rechargée: GET /api/gateway/status → enabled=false (sans le fix: true, ancien état)');
  assert.equal(st.json.telegram.lastUpdateId, 9999, 'mémoire rechargée: lastUpdateId=9999 (sans le fix: null)');
  const chats = await h.api('GET', '/api/gateway/telegram/chats');
  assert.equal(chats.status, 200, chats.text);
  const c1 = chats.json.chats.find((c) => c.chatId === TG_CHAT);
  assert.ok(c1 && c1.sessionId === sid, 'mémoire rechargée: la room restaurée (sessionId du bundle) est listée (sans le fix: roomSessionId)');
  const pr = await h.api('GET', '/api/pairing');
  assert.equal(pr.status, 200, pr.text);
  assert.ok(pr.json.approved.some((a) => a.platform === 'telegram' && a.chatId === TG_CHAT && a.by === 'restore'), 'mémoire pairing rechargée: approved by=restore visible via /api/pairing');
  assert.equal(pr.json.config.dmOnly, false, 'mémoire pairing rechargée: config du bundle');

  // --- 4a. prochain persist GATEWAY (mapping d'une 2e room → store.persist()) : l'état restauré SUR DISQUE est conservé ---
  const map2 = await h.api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT2, sessionId: sid });
  assert.equal(map2.status, 201, map2.text);
  const gwAfter = h.gatewayJson();
  assert.equal(gwAfter.telegram.enabled, false, 'ANTI-RÉGRESSION: après persist, data/gateway.json garde enabled=false (sans le fix: true, ancien état mémoire réécrit)');
  assert.equal(gwAfter.telegram.lastUpdateId, 9999, 'après persist: lastUpdateId restauré conservé');
  assert.equal(gwAfter.telegram.chats[TG_CHAT].sessionId, sid, 'après persist: mapping restauré conservé (sans le fix: roomSessionId)');
  assert.equal(gwAfter.telegram.chats[TG_CHAT2].sessionId, sid, 'le nouveau mapping a bien été persisté');

  // --- 4b. prochain persist PAIRING (PATCH config → pairing.persist()) : idem pour pairing.json ---
  const pc = await h.api('PATCH', '/api/pairing/config', { dmOnly: true });
  assert.equal(pc.status, 200, pc.text);
  assert.equal(pc.json.config.dmOnly, true);
  const prAfter = h.pairingJson();
  assert.equal(prAfter.config.dmOnly, true, 'le patch de config a bien été persisté');
  assert.ok(prAfter.approved[`telegram:${TG_CHAT}`] && prAfter.approved[`telegram:${TG_CHAT}`].by === 'restore', 'ANTI-RÉGRESSION: après persist pairing, data/pairing.json garde l\'approved restauré (sans le fix: perdu, ancien état mémoire)');
  const pr2 = await h.api('GET', '/api/pairing');
  assert.ok(pr2.json.approved.some((a) => a.by === 'restore'), 'mémoire pairing toujours cohérente après persist');
});

/* ================= Test 2 (in-process) — hook absent : pas d'erreur, compteurs à false ================= */

test('hook absent (feature gateway non chargée) → POST /api/backup/restore OK, restored.gatewayReloaded === false, fichiers écrits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3cbackup-nohook-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });

  const routes = { post: {} };
  const mkRes = () => ({
    status: 0,
    body: null,
    writeHead(s) { this.status = s; },
    end(b) { this.body = b; },
  });
  const mock = {
    app: {
      get() {}, put() {}, patch() {}, delete() {},
      post: (p, h) => { routes.post[p] = h; },
    },
    config: {
      homeDir: path.join(dir, 'home'),
      dataDir: path.join(dir, 'data'),
      allowedDirs: [path.join(dir, 'home')],
    },
    store: {},
    logger: { info() {}, warn() {}, error() {}, audit() {} },
    auth: { authenticate: () => true },
    // PAS de ctx.gatewayReloadFromDisk : feature gateway non chargée
  };
  backupMod.register(mock);
  const handler = routes.post['/api/backup/restore'];
  assert.equal(typeof handler, 'function', 'route POST /api/backup/restore enregistrée');

  const res = mkRes();
  await handler({
    req: { headers: { 'x-requested-with': 'vibecodeweb' } },
    res,
    params: {},
    query: {},
    ip: '127.0.0.1',
    body: { format: 'vibecodeweb-backup', version: 1, data: { gateway: { telegram: { enabled: true, initialized: true, lastUpdateId: 1, lastMessageId: null, lastTs: null, chats: {} } } } },
  });
  assert.equal(res.status, 200, `restore sans hook → 200, pas d'erreur (reçu ${res.status}: ${res.body})`);
  const json = JSON.parse(res.body);
  assert.equal(json.ok, true);
  assert.equal(json.restored.dataFiles, 1);
  assert.equal(json.restored.gatewayReloaded, false, 'hook absent → compteur à false, aucune erreur');
  assert.equal(json.restored.pairingReloaded, false);
  const gw = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'gateway.json'), 'utf8'));
  assert.equal(gw.telegram.enabled, true, 'gateway.json bien écrit sur disque malgré l\'absence de hook');
});
