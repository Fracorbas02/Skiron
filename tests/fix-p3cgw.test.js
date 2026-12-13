// tests/fix-p3cgw.test.js — vague 3c : 6 findings dans src/features/gateway.js.
//
// F1 (HIGH)  Slack : conversations.history?oldest= est INCLUSIVE → le message ts === oldest était
//            re-traité à CHAQUE poll (boucle infinie de runs). Guard « ts > oldest » avant
//            setRoomCursor ET onIncoming. Test : mock Slack inclusif renvoyant toujours le même
//            message → 1 seul run après plusieurs polls.
// F2 (MED)   WhatsApp : dédup contournée si message.id absent → clé stable
//            « whatsapp:sha256:<sha256 du payload brut canonique> » (fail-closed).
//            Test : même payload posté 2 fois SANS id → 1 seul run, 2e POST → 200 processed:0.
// F3 (MED)   B11 fail-open : initialized=true posé même en cas d'échec du snapshot (telegram,
//            discord, slack, toggle). Fail-closed : initialized=true seulement si le snapshot a
//            réussi ; guard « !initialized → snapshot » dans pollOnce discord/slack aussi ;
//            aucun historique traité comme nouveau ensuite.
//            Test : API Slack down au toggle → status initialized:false ; API up ensuite →
//            snapshot retenté, AUCUN run sur le vieux message.
// F4 (MED)   POST /api/gateway/:platform/send appelait pf.sendReply directement (bypass du gate
//            de livraison S1d) → passe par deliverySend, 403 delivery_gate si refus.
//            Test : pairing actif + room non approuvée → 403, aucun envoi ; approuvée → 200 + envoi.
// F5 (LOW)   mkdirSync avant validateWorkdir dans ensureRoom → pré-check LEXICAL contre
//            allowedDirs (realpath du parent existant) AVANT mkdirSync ; hors zone → rien créé,
//            repli homeDir. Test : profiles symlinké hors zone → aucun répertoire créé hors zone.
// F6 (contrat inter-agents) ctx.gatewayReloadFromDisk : recharge gateway.json + pairing.json EN
//            MÉMOIRE, SANS persist(). Test in-process : fichiers modifiés sur disque → le hook
//            reflète le nouveau contenu dans /api/gateway/status et /api/pairing, sans réécriture.
//
// Intégration par les VRAIS chemins : boot du vrai server.js en process fils, mocks locaux des
// API Slack/Telegram/Graph(WhatsApp), FAUX binaire vibe headless (jamais de vrai run vibe).
// Ports aléatoires 17000–17499 + retry (contrat §49.1). Données 100 % en tmpdir.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p3cgw.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gatewayMod from '../src/features/gateway.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const TG_CHAT = '424242';
const SL_A = 'C111';
const WA_USER = '33612345678';
const WA_SECRET = 'wa-path-secret-p3cgw';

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

/* ---------- mock API Slack — oldest INCLUSIF comme l'API réelle + flag fail (API down) ---------- */
function startSlackMock() {
  const msgs = [];
  const sent = [];
  const state = { fail: false };
  let seq = 0;
  const srv = http.createServer((req, res) => {
    if (state.fail) { req.socket.destroy(); return; } // API « down » : connexion coupée
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean);
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && parts[0] === 'auth.test') return json({ ok: true, user_id: 'BOTP3C' });
    if (req.method === 'GET' && parts[0] === 'conversations.history') {
      const channel = u.searchParams.get('channel');
      const oldest = u.searchParams.get('oldest');
      // API Slack RÉELLE : oldest est INCLUSIF (ts >= oldest renvoyé aussi)
      const mine = msgs.filter((m) => m.channel === channel && (oldest ? m.ts >= oldest : true));
      mine.sort((a, b) => (a.ts < b.ts ? 1 : -1)); // desc, comme l'API Slack
      return json({ ok: true, messages: mine });
    }
    if (req.method === 'POST' && parts[0] === 'chat.postMessage') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { const o = JSON.parse(b); sent.push({ channel: o.channel, text: o.text }); } catch { /* ignore */ }
        json({ ok: true, ts: '1700000000.000099' });
      });
      return;
    }
    json({ ok: false }, 404);
  });
  return listen(srv).then((port) => ({
    srv,
    port,
    sent,
    state,
    push(channel, text) {
      seq += 1;
      const ts = `${1700000000 + seq}.${String(seq).padStart(6, '0')}`;
      msgs.push({ channel, ts, user: 'U1P3C', text });
      return ts;
    },
  }));
}

/* ---------- mock API Telegram (envois sortants seulement ici) ---------- */
function startTgMock() {
  const sent = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') return json({ ok: true, result: [] });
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
  return listen(srv).then((port) => ({ srv, port, sent }));
}

/* ---------- mock API Graph WhatsApp (envois sortants) ---------- */
function startGraphMock() {
  const sent = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean);
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && parts[1] === 'messages') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { sent.push(JSON.parse(b)); } catch { /* ignore */ }
        json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.1' }] });
      });
      return;
    }
    json({}, 404);
  });
  return listen(srv).then((port) => ({ srv, port, sent }));
}

/* ---------- faux binaire vibe headless (jamais de vrai run) : pong(<prompt tronqué>) ---------- */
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

async function waitFor(cond, timeoutMs = 25000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function promptOf(argv) {
  const i = argv.indexOf('-p');
  return i >= 0 ? String(argv[i + 1]) : '';
}

/* Helpers webhook WhatsApp (route publique : pas d'auth ni X-Requested-With) */
function waPayloadNoId(from, body) {
  // payload SANS message.id (Meta peut rejouer un webhook sans id)
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WID1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: String(from), profile: { name: 'Wa P3C' } }],
              messages: [{ from: String(from), type: 'text', text: { body } }],
            },
          },
        ],
      },
    ],
  };
}
async function postWa(port, secret, body) {
  const r = await fetch(`http://127.0.0.1:${port}/api/gateway/whatsapp/webhook/${secret}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

/**
 * Boot un vrai serveur + mocks + faux vibe. opts : { pairing (défaut true), allowedDirs, env (overrides) }.
 */
async function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3cgw-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fake = writeFakeVibe(base);
  const tg = await startTgMock();
  const sl = await startSlackMock();
  const graph = await startGraphMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: opts.allowedDirs || base,
    VIBECODEWEB_VIBE_BIN: fake.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0', // déterministe : pas de mini-run de titrage
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    ...(opts.pairing === false ? { VIBECODEWEB_PAIRING: '0' } : {}), // défaut : pairing ACTIF
    TELEGRAM_BOT_TOKEN: 'tg-token-p3cgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    SLACK_BOT_TOKEN: 'sl-token-p3cgw',
    VIBECODEWEB_SLACK_API_BASE: `http://127.0.0.1:${sl.port}`,
    VIBECODEWEB_SLACK_CHANNELS: SL_A,
    WHATSAPP_ACCESS_TOKEN: 'wa-tok-p3cgw',
    WHATSAPP_PHONE_NUMBER_ID: '999888',
    WHATSAPP_VERIFY_TOKEN: 'wa-verify-p3cgw',
    WHATSAPP_WEBHOOK_SECRET: WA_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${graph.port}`,
    ...(opts.env || {}),
  };
  const { srv, port, logFile } = await bootServerRetry(base, env);
  const handle = {
    base,
    fake,
    tg,
    sl,
    graph,
    srv,
    port,
    logFile,
    api: apiFn(port),
    // spawns = uniquement les vrais runs (argv contenant -p)
    spawns: () => (fs.existsSync(fake.log) ? fs.readFileSync(fake.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.includes('-p')) : []),
    spawnsWith: (txt) => (fs.existsSync(fake.log) ? fs.readFileSync(fake.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.includes('-p') && promptOf(a).includes(txt)) : []),
    gatewayJson: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8')),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    for (const m of [tg, sl, graph]) { try { m.srv.close(); } catch { /* ignore */ } }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return handle;
}

/* ================= F1 (HIGH) — Slack : oldest INCLUSIF → plus de boucle infinie de runs ================= */

test('F1 — Slack : conversations.history?oldest= inclusif → le message ts === oldest n\'est plus re-traité à chaque poll (1 seul run)', async (t) => {
  const h = await setup(t, { pairing: false });
  const on = await h.api('POST', '/api/gateway/slack/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  // snapshot à « maintenant » avec un historique VIDE → pas de curseur posé, initialized=true
  const st0 = await h.api('GET', '/api/gateway/status');
  assert.equal(st0.json.slack.initialized, true, 'snapshot initial OK (historique vide)');
  assert.equal(h.gatewayJson().slack.chats[SL_A], undefined, 'aucun curseur posé (pas de message)');

  // 1er message : le 1er poll (oldest=null) le traite → run 1 + curseur = ts
  const TXT = 'boucle infinie slack p3c';
  const ts = h.sl.push(SL_A, TXT);
  const gotRun = await waitFor(() => h.spawnsWith(TXT).length === 1, 20000);
  assert.ok(gotRun, '1er poll → 1 run lancé pour le message');
  const cur = await waitFor(() => (h.gatewayJson().slack.chats[SL_A] || {}).cursor === ts, 10000);
  assert.ok(cur, `curseur du salon posé à ts=${ts}`);

  // le mock renvoie TOUJOURS le même message (oldest inclusif) : les polls suivants ne doivent
  // déclencher AUCUN onIncoming/run supplémentaire (compteur = 1)
  await sleep(7000); // ~7 polls à 1 s
  assert.equal(h.spawnsWith(TXT).length, 1, `après plusieurs polls, toujours 1 seul run (reçu ${h.spawnsWith(TXT).length}) — pas de boucle infinie`);
  assert.equal((h.gatewayJson().slack.chats[SL_A] || {}).cursor, ts, 'curseur stable');
});

/* ================= F2 (MED) — WhatsApp : dédup fail-closed sans message.id ================= */

test('F2 — webhook WhatsApp rejoué SANS message.id → dédup par sha256 du payload canonique : 1 seul run, 2e POST → 200 processed:0', async (t) => {
  const h = await setup(t, { pairing: false });
  const on = await h.api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);

  const TXT = 'wa sans id p3c';
  const payload = waPayloadNoId(WA_USER, TXT);
  const r1 = await postWa(h.port, WA_SECRET, payload);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.processed, 1, '1er POST → 1 message accepté');
  const gotRun = await waitFor(() => h.spawnsWith(TXT).length === 1, 20000);
  assert.ok(gotRun, '1er POST → 1 run lancé');

  // Meta rejoue le MÊME webhook (même payload, toujours sans id) → dédup fail-closed (sha256)
  const r2 = await postWa(h.port, WA_SECRET, payload);
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.processed, 0, '2e POST (même payload sans id) → processed:0 (dupliqué via sha256 du payload canonique)');
  await sleep(3500); // laisser passer d'éventuels drains async
  assert.equal(h.spawnsWith(TXT).length, 1, `toujours 1 seul run après le rejeu (reçu ${h.spawnsWith(TXT).length})`);
});

/* ================= F3 (MED) — B11 fail-closed : initialized seulement si le snapshot a réussi ================= */

test('F3 — API Slack down au toggle → initialized:false (fail-closed) ; API up ensuite → snapshot retenté, AUCUN historique traité comme nouveau', async (t) => {
  const h = await setup(t, { pairing: false });
  // un vieux message dans l'historique du mock + API « down » (sockets détruites)
  h.sl.push(SL_A, 'vieux message historique p3c');
  h.sl.state.fail = true;

  const on = await h.api('POST', '/api/gateway/slack/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.slack.initialized, false, 'toggle avec API down → initialized:false (pas de fail-open)');

  // les polls suivants retentent le snapshot (tous échouent tant que l'API est down)
  await sleep(2200);
  const st = await h.api('GET', '/api/gateway/status');
  assert.equal(st.json.slack.initialized, false, 'GET /api/gateway/status → slack.initialized:false tant que l\'API est down');
  assert.equal(h.spawns().length, 0, 'aucun run tant que le snapshot n\'a pas réussi');

  // l'API revient : le prochain poll retente le snapshot → curseur = vieux ts, AUCUN run sur l'historique
  h.sl.state.fail = false;
  const initOk = await waitFor(async () => (await h.api('GET', '/api/gateway/status')).json.slack.initialized === true, 15000);
  assert.ok(initOk, 'API up → le tick suivant retente et RÉUSSIT le snapshot (initialized:true)');
  await sleep(2500); // quelques polls avec oldest = vieux ts (inclusif : le vieux message revient)
  assert.equal(h.spawns().length, 0, 'AUCUN run sur le message historique (snapshot à « maintenant » + guard ts > oldest)');
  assert.equal((h.gatewayJson().slack.chats[SL_A] || {}).cursor, '1700000001.000001', 'curseur posé sur le dernier ts connu');
});

/* ================= F4 (MED) — POST /send passe par le gate de livraison S1d (403 delivery_gate) ================= */

test('F4 — POST /api/gateway/:platform/send : pairing actif + room non approuvée → 403 delivery_gate et aucun envoi ; room approuvée → 200 + envoi', async (t) => {
  const h = await setup(t, { pairing: true }); // pairing ACTIF (config par défaut : pairingRequired)

  // room NON approuvée → le gate de livraison refuse : 403, AUCUN sendMessage côté plateforme
  const r1 = await h.api('POST', '/api/gateway/telegram/send', { chatId: TG_CHAT, text: 'push p3c non approuve' });
  assert.equal(r1.status, 403, `room non approuvée → 403 (reçu ${r1.status}: ${r1.text})`);
  assert.equal(r1.json.error, 'delivery_gate');
  assert.equal(h.tg.sent.length, 0, 'AUCUN envoi côté plateforme tant que la room n\'est pas approuvée');

  // approbation admin → la livraison repasse
  const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: TG_CHAT });
  assert.equal(ap.status, 200, ap.text);
  const welcome = h.tg.sent.filter((m) => /approuvé par l/.test(String(m.text)));
  assert.equal(welcome.length, 1, 'message de bienvenue envoyé à l\'approbation');

  const r2 = await h.api('POST', '/api/gateway/telegram/send', { chatId: TG_CHAT, text: 'push p3c approuve' });
  assert.equal(r2.status, 200, `room approuvée → 200 (reçu ${r2.status}: ${r2.text})`);
  assert.equal(r2.json.ok, true);
  assert.ok(h.tg.sent.some((m) => String(m.text) === 'push p3c approuve' && String(m.chat_id) === TG_CHAT), 'envoi effectué côté plateforme après approbation');
});

/* ================= F5 (LOW) — pré-check lexical allowedDirs AVANT mkdirSync dans ensureRoom ================= */

test('F5 — pré-check lexical : home/profiles symlinké hors allowedDirs → aucun répertoire créé hors zone, repli homeDir', async (t) => {
  // base dédié pour ce test (on connaît le chemin avant boot)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3cgw-f5-'));
  const zone = path.join(base, 'zone');
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(zone, { recursive: true });
  // home/profiles → symlink vers base/outside (HORS allowedDirs = [homeDir, zone])
  fs.mkdirSync(path.join(base, 'outside', 'neo'), { recursive: true });
  fs.writeFileSync(path.join(base, 'outside', 'neo', 'profile.toml'), '[agent]\nname = "neo"\n');
  fs.symlinkSync(path.join(base, 'outside'), path.join(base, 'home', 'profiles'));

  const fake = writeFakeVibe(base);
  const tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: zone, // restreint : homeDir est toujours ajouté par config, zone seule sinon
    VIBECODEWEB_VIBE_BIN: fake.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0',
    TELEGRAM_BOT_TOKEN: 'tg-token-p3cgw-f5',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  };
  const { srv, port } = await bootServerRetry(base, env);
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    try { tg.srv.close(); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  });
  const api = apiFn(port);

  // /profile neo → ensureRoom avec profile=neo → ctxDir = home/profiles/neo/context (symlink → hors zone)
  const p = await api('POST', '/api/gateway/telegram/test', { chatId: TG_CHAT, text: '/profile neo' });
  assert.equal(p.status, 202, p.text);
  await sleep(800); // laisser le handleCommand finir (ensureRoom synchrone, reply async)

  // AUCUN répertoire créé hors zone (ni via le symlink, ni en direct)
  assert.equal(fs.existsSync(path.join(base, 'outside', 'neo', 'context')), false, 'hors zone : profiles/neo/context N\'a PAS été créé (pré-check lexical avant mkdirSync)');
  assert.equal(fs.existsSync(path.join(base, 'home', 'profiles', 'neo', 'context')), false, 'idem via le chemin symlinké');

  // la room est mappée, workdir replié sur homeDir
  const chats = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(chats.status, 200);
  const chat = chats.json.chats.find((c) => c.chatId === TG_CHAT);
  assert.ok(chat && chat.sessionId, 'room mappée malgré le repli');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200, sess.text);
  assert.equal(sess.json.session.workdir, fs.realpathSync(path.join(base, 'home')), 'workdir replié sur homeDir');
});

/* ================= F6 (contrat inter-agents) — ctx.gatewayReloadFromDisk : reload mémoire sans persist ================= */

test('F6 — ctx.gatewayReloadFromDisk : recharge gateway.json + pairing.json en mémoire, SANS réécriture disque ; status reflète le nouveau contenu', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3cgw-f6-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const savedEnv = { ...process.env };
  const touchedEnv = ['TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'VIBECODEWEB_GATEWAY_POLL_SEC'];
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '3600'; // pollers in-process inactifs (non configurés de toute façon)
  try {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    const gwFile = path.join(dir, 'data', 'gateway.json');
    const prFile = path.join(dir, 'data', 'pairing.json');
    fs.writeFileSync(gwFile, JSON.stringify({
      telegram: { enabled: false, initialized: false, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
    }), { mode: 0o600 });
    fs.writeFileSync(prFile, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {},
      approved: {},
    }), { mode: 0o600 });

    const routes = { get: {}, post: {}, put: {}, patch: {}, delete: {} };
    const mkRes = () => ({
      status: 0,
      body: null,
      writeHead(s) { this.status = s; },
      end(b) { this.body = b; },
    });
    const mock = {
      app: {
        get: (p, h) => { routes.get[p] = h; },
        post: (p, h) => { routes.post[p] = h; },
        put: (p, h) => { routes.put[p] = h; },
        patch: (p, h) => { routes.patch[p] = h; },
        delete: (p, h) => { routes.delete[p] = h; },
      },
      config: {
        homeDir: path.join(dir, 'home'),
        dataDir: path.join(dir, 'data'),
        allowedDirs: [path.join(dir, 'home')],
        defaultModel: 'm',
        defaultAgent: '',
        defaultApproval: 'smart-approve',
      },
      store: { getSettings: () => ({}), getSession: () => null, insertSession() {}, saveSession() {} },
      logger: { info() {}, warn() {}, error() {}, audit() {} },
      vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => null, stopSession: () => false },
      auth: { authenticate: () => true },
    };
    gatewayMod.register(mock);
    assert.equal(typeof mock.gatewayReloadFromDisk, 'function', 'register() expose ctx.gatewayReloadFromDisk');

    // état initial (lu depuis le disque au register)
    let res = mkRes();
    await routes.get['/api/gateway/status']({ req: { headers: {} }, res, params: {}, query: {}, ip: '127.0.0.1' });
    assert.equal(res.status, 200);
    let st = JSON.parse(res.body);
    assert.equal(st.telegram.enabled, false);
    assert.equal(st.telegram.lastUpdateId, null);

    // simule un restore de backup : les DEUX fichiers sont réécrits sur disque
    fs.writeFileSync(gwFile, JSON.stringify({
      telegram: {
        enabled: true,
        initialized: true,
        lastUpdateId: 424242,
        lastMessageId: null,
        lastTs: null,
        chats: { '999888': { sessionId: 'sess-x', title: 'telegram: 999888', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true } },
      },
    }), { mode: 0o600 });
    fs.writeFileSync(prFile, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {},
      approved: { 'telegram:999888': { platform: 'telegram', chatId: '999888', label: 'T', approvedAt: '2026-01-01T00:00:00.000Z', by: 'restore' } },
    }), { mode: 0o600 });
    const gwBytes = fs.readFileSync(gwFile);
    const prBytes = fs.readFileSync(prFile);

    // appel du hook (contrat p3c-backup)
    const r = mock.gatewayReloadFromDisk();
    assert.deepEqual(r, { gateway: true, pairing: true });

    // le status reflète le NOUVEAU contenu en mémoire
    res = mkRes();
    await routes.get['/api/gateway/status']({ req: { headers: {} }, res, params: {}, query: {}, ip: '127.0.0.1' });
    st = JSON.parse(res.body);
    assert.equal(st.telegram.enabled, true, 'gateway.json rechargé : enabled=true');
    assert.equal(st.telegram.initialized, true);
    assert.equal(st.telegram.lastUpdateId, 424242);
    assert.equal(st.telegram.chats, 1, 'chat rechargé depuis le disque');

    // le pairing reflète le NOUVEAU contenu en mémoire
    res = mkRes();
    await routes.get['/api/pairing']({ req: { headers: {} }, res, params: {}, query: {}, ip: '127.0.0.1' });
    const pr = JSON.parse(res.body);
    assert.ok(pr.approved.some((a) => a.platform === 'telegram' && a.chatId === '999888' && a.by === 'restore'), 'pairing.json rechargé : approved reflète le disque');

    // SANS persist() : aucune réécriture des fichiers par le hook
    assert.ok(fs.readFileSync(gwFile).equals(gwBytes), 'gateway.json NON réécrit par le hook (reload mémoire seul)');
    assert.ok(fs.readFileSync(prFile).equals(prBytes), 'pairing.json NON réécrit par le hook (reload mémoire seul)');
  } finally {
    for (const k of touchedEnv) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});
