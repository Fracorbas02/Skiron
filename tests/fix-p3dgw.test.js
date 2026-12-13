// tests/fix-p3dgw.test.js — vague 3d : 5 findings du relecteur adverse verify-p3c, tous dans
// src/features/gateway.js.
//
// F1 (MEDIUM, prioritaire) — ctx.gatewayReloadFromDisk (posé par c06a70b, appelé par le restore de
//   backup depuis 996fb1d) ÉCRASAIT les curseurs par les valeurs DISQUE : après un restore d'un
//   backup ancien, les prochains polls re-traitaient les messages entre le curseur du backup et
//   maintenant → runs dupliqués (la dédup waSeen n'existe que pour WhatsApp). Le hook ne rechargeait
//   pas non plus data/gateway-seen.json.
//   FIX : fusion au lieu d'écraser — curseurs = max(mémoire, disque) (globaux lastUpdateId /
//   lastMessageId / lastTs ET par salon chats[room].cursor, mêmes sémantiques de comparaison que
//   les pollers : snowflake Discord via BigInt, ts Slack lexicographique, update_id Telegram
//   numérique) ; gateway-seen.json rechargé depuis le disque ET fusionné par UNION
//   (seenStore.mergeFromDisk, aucune clé supprimée) ; JAMAIS de persist() dans le hook.
//   Test 1 (intégration, vrais chemins) : boot vrai serveur (faux binaire vibe, mocks Telegram/
//   Graph locaux, TMPDIR isolé), poller jusqu'à C1 = dernier updateId, restore d'un bundle avec
//   C0 < C1 → status = C1 (pas C0), poll suivant sans aucun re-run, gateway-seen.json = union.
//   Test 2 (in-process, déterministe) : fusion des curseurs PAR SALON (slack ts, discord snowflake)
//   et globaux via le hook + un persist déclenché par la route chats → lecture du disque fusionné.
// F2 (LOW) — reload pairing pas assez strict : normalizePairingState(42 | [] | "x") retournait
//   l'état par défaut (approbations effacées) sans erreur, alors que parseFile (gateway) est strict.
//   FIX : racine JSON non objet non tableau → pairingOk=false et état mémoire CONSERVÉ.
//   Test 3 (in-process) : pairing.json = "42" sur disque → hook → pairing.data inchangé, pairingOk false.
// F3 (LOW) — POST /api/gateway/:platform/send : deliverySend renvoie false AUSSI bien si le gate
//   refuse que si l'envoi échoue → 403 delivery_gate même quand le gate a accepté mais l'API
//   plateforme est down. FIX : gate d'abord (403 delivery_gate) puis envoi (échec → 502 send_failed).
//   Test 4 (intégration) : room non approuvée → 403 ; approuvée + faux serveur DOWN → 502 ; up → 200.
// F4 (LOW) — TOCTOU résiduel du pré-check lexical (ensureRoom) : entre lexicalWorkdirAllowed et
//   mkdirSync, un swap en symlink pouvait faire créer le dossier hors zone (validateWorkdir rejette
//   ensuite → repli homeDir, mais le dossier vide restait). FIX : trace created + cleanup du
//   dossier vide créé si la validation échoue avant le repli (rmdirSync — Node 22 : rmSync
//   recursive:false lève ERR_FS_EISDIR sur un dossier).
//   Test 5 (in-process) : hook config.validateWorkdir qui refuse APRÈS le mkdirSync → le répertoire
//   créé est supprimé, repli sur homeDir, aucun résidu.
// F5 (LOW, doc) — commentaire documentant que la collision du hash de dédup WA n'est possible que
//   sur rejeu de payload identique (comportement fail-closed voulu).
//
// Intégration par les VRAIS chemins : boot du vrai server.js en fils, mocks locaux des API
// Telegram/Graph(WhatsApp), FAUX binaire vibe headless (jamais de vrai run vibe).
// Ports aléatoires 17000–17499 + retry (contrat §49.1). Données 100 % en tmpdir.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p3dgw.test.js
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
// token UNIQUE à ce fichier : les suites parallèles partagent la plage de ports 17000–17499 et le
// check d'ownership /api/meta au boot ne distingue que par token — un token distinct évite
// d'adopter le serveur d'un autre fichier de test (faux « c'est NOTRE serveur »)
const TOKEN = 'P3D' + 'Q'.repeat(29);
const TG_CHAT = '424242';
const TG_CHAT2 = '777000';
const WA_USER = '33612345678';
const WA_SECRET = 'wa-path-secret-p3dgw';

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

/* ---------- mock API Telegram — getUpdates avec offset (sémantique réelle) + push + flag down ---------- */
function startTgMock() {
  const sent = [];
  const state = { updates: [], fail: false };
  const srv = http.createServer((req, res) => {
    if (state.fail) { req.socket.destroy(); return; } // API « down » : connexion coupée
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') {
      // API Telegram réelle : offset = update_id mini renvoyé (inclusif)
      const off = u.searchParams.get('offset');
      const min = off === null ? 0 : Number(off);
      return json({ ok: true, result: state.updates.filter((x) => x.update_id >= min) });
    }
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
  return listen(srv).then((port) => ({
    srv,
    port,
    sent,
    state,
    push(updateId, chatId, text) {
      state.updates.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: 4242, first_name: 'Testeur' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P3D' },
          text,
        },
      });
    },
  }));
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
    if (Date.now() - t0 > 20000) { // tolérant à la charge parallèle de la suite complète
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

async function waitFor(cond, timeoutMs = 60000, step = 250) {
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
function waPayloadWithId(id, from, body) {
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
              contacts: [{ wa_id: String(from), profile: { name: 'Wa P3D' } }],
              messages: [{ id, from: String(from), type: 'text', text: { body } }],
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
 * Boot un vrai serveur + mocks + faux vibe. opts : { pairing (défaut false = barrière OFF) }.
 */
async function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3dgw-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fake = writeFakeVibe(base);
  const tg = await startTgMock();
  const graph = await startGraphMock();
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
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    ...(opts.pairing ? {} : { VIBECODEWEB_PAIRING: '0' }), // défaut : barrière pairing désactivée
    TELEGRAM_BOT_TOKEN: 'tg-token-p3dgw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    WHATSAPP_ACCESS_TOKEN: 'wa-tok-p3dgw',
    WHATSAPP_PHONE_NUMBER_ID: '999888',
    WHATSAPP_VERIFY_TOKEN: 'wa-verify-p3dgw',
    WHATSAPP_WEBHOOK_SECRET: WA_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${graph.port}`,
  };
  const { srv, port, logFile } = await bootServerRetry(base, env);
  const handle = {
    base,
    fake,
    tg,
    graph,
    srv,
    port,
    logFile,
    api: apiFn(port),
    // spawns = uniquement les vrais runs (argv contenant -p)
    spawnsWith: (txt) => (fs.existsSync(fake.log) ? fs.readFileSync(fake.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.includes('-p') && promptOf(a).includes(txt)) : []),
    gatewayJson: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8')),
    seenJson: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway-seen.json'), 'utf8')),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    for (const m of [tg, graph]) { try { m.srv.close(); } catch { /* ignore */ } }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return handle;
}

/* ============ F1 (MEDIUM, prioritaire) — test 1 (intégration) : curseur global Telegram + seen WA ============ */

test('F1 (intégration) — restore d\'un backup ANCIEN (C0 < C1) : curseur Telegram reste C1 (max mémoire/disque), aucun re-run au poll suivant, gateway-seen.json fusionné en union', async (t) => {
  const h = await setup(t, { pairing: false });
  const TXT_A = 'p3dA1alpha';
  const TXT_B = 'p3dB2beta';
  const TXT_D = 'p3dD6wa';
  const TXT_E = 'p3dE3gamma';
  const TXT_G = 'p3dG7wa';

  // --- 1. plateformes ON (snapshot à « maintenant », aucun historique traité) ---
  for (const pf of ['telegram', 'whatsapp']) {
    const on = await h.api('POST', `/api/gateway/${pf}/toggle`, { enabled: true });
    assert.equal(on.status, 200, on.text);
  }

  // --- 2. Telegram : poller jusqu'à C1 = 1002 (deux updates traités → 2 runs) ---
  h.tg.push(1001, TG_CHAT, TXT_A);
  h.tg.push(1002, TG_CHAT, TXT_B);
  assert.ok(await waitFor(() => h.spawnsWith(TXT_A).length === 1 && h.spawnsWith(TXT_B).length === 1), '2 updates → 2 runs');
  let st = await h.api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.lastUpdateId, 1002, 'curseur C1 = 1002 en mémoire (et persisté)');
  assert.equal(h.gatewayJson().telegram.lastUpdateId, 1002, 'C1 aussi sur disque avant le restore');

  // --- 3. WhatsApp : un webhook avec id W1 → traité (run) + vu (gateway-seen.json) ---
  const rW1 = await postWa(h.port, WA_SECRET, waPayloadWithId('W1', WA_USER, TXT_D));
  assert.equal(rW1.status, 200, rW1.text);
  assert.equal(rW1.json.processed, 1, '1er webhook W1 → accepté');
  assert.ok(await waitFor(() => h.spawnsWith(TXT_D).length === 1), 'webhook W1 → 1 run');
  assert.ok(h.seenJson().seen['whatsapp:W1'], 'W1 persisté dans gateway-seen.json');

  // --- 4. session web (pour le mapping restauré du bundle) ---
  const sess = await h.api('POST', '/api/sessions', {});
  assert.equal(sess.status, 201, sess.text);
  const sid = sess.json.session.id;

  // --- 5. simule un backup ANCIEN sur disque : gateway.json avec C0 < C1 + seen avec W0 seul ---
  fs.writeFileSync(
    path.join(h.base, 'data', 'gateway-seen.json'),
    JSON.stringify({ seen: { 'whatsapp:W0': new Date().toISOString() } }),
    { mode: 0o600 }
  );
  const iso = '2026-01-01T00:00:00.000Z';
  const bundle = {
    format: 'vibecodeweb-backup',
    version: 1,
    data: {
      gateway: {
        telegram: {
          enabled: true,
          initialized: true,
          lastUpdateId: 1000, // C0 < C1
          lastMessageId: null,
          lastTs: null,
          chats: { [TG_CHAT]: { sessionId: sid, title: `telegram: ${TG_CHAT}`, createdAt: iso, isPrivate: true, cursor: '1000' } },
        },
        whatsapp: {
          enabled: true,
          initialized: true,
          lastUpdateId: null,
          lastMessageId: null,
          lastTs: null,
          chats: { [WA_USER]: { sessionId: sid, title: `whatsapp: ${WA_USER}`, createdAt: iso, isPrivate: true } },
        },
      },
      pairing: {
        migrated: true,
        config: { allowAllUsers: false, pairingRequired: false, dmOnly: false },
        pending: {},
        approved: {},
      },
    },
  };
  const rs = await h.api('POST', '/api/backup/restore', bundle);
  assert.equal(rs.status, 200, rs.text);
  assert.equal(rs.json.restored.gatewayReloaded, true, 'hook appelé, gateway.json rechargé en mémoire');
  assert.equal(rs.json.restored.pairingReloaded, true);

  // --- 6. le store exposé reflète max(mémoire, disque) : C1, PAS C0 ---
  st = await h.api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.lastUpdateId, 1002, 'ANTI-RÉGRESSION: après restore d\'un backup à 1000, le curseur mémoire reste 1002 (sans le fix: 1000)');

  // --- 7. le hook n'a RIEN persisté : le disque garde encore les valeurs du bundle ---
  assert.equal(h.gatewayJson().telegram.lastUpdateId, 1000, 'disque = bundle (1000) tant qu\'aucun persist gateway n\'a lieu (hook sans persist)');
  assert.ok(h.seenJson().seen['whatsapp:W0'] && !h.seenJson().seen['whatsapp:W1'], 'gateway-seen.json disque = {W0} seul (le hook ne persiste PAS le seen)');

  // --- 8. un prochain persist gateway écrit l'état FUSIONNÉ (mapping du disque, curseur max) ---
  const map2 = await h.api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT2 });
  assert.equal(map2.status, 201, map2.text);
  const gw = h.gatewayJson();
  assert.equal(gw.telegram.lastUpdateId, 1002, 'après persist: lastUpdateId fusionné = 1002 (pas 1000) persisté sur disque');
  assert.equal(gw.telegram.chats[TG_CHAT].sessionId, sid, 'métadonnée du chat = disque (restore maître du mapping)');
  assert.ok(gw.telegram.chats[TG_CHAT2].sessionId, 'nouveau mapping bien persisté');

  // --- 9. poll suivant : AUCUN re-run des messages déjà traités (curseur C1 conservé) ---
  h.tg.push(1003, TG_CHAT, TXT_E);
  assert.ok(await waitFor(() => h.spawnsWith(TXT_E).length === 1), 'update 1003 → 1 run (le poll repart de C1=1002, offset 1003)');
  await sleep(4000); // laisser passer d'éventuels re-runs parasites (rate-limit 3 s)
  assert.equal(h.spawnsWith(TXT_A).length, 1, 'ANTI-RÉGRESSION: update 1001 NON re-traité après le restore (sans le fix: 2 runs, curseur régressé à 1000 → offset 1001 rejouait 1001/1002)');
  assert.equal(h.spawnsWith(TXT_B).length, 1, 'update 1002 non re-traité non plus');
  assert.equal(h.gatewayJson().telegram.lastUpdateId, 1003, 'curseur avancé à 1003 et persisté');

  // --- 10. seen WhatsApp : UNION mémoire ∪ disque — W0 (disque seul) et W1 (mémoire seule) dédupliqués ---
  const rW0 = await postWa(h.port, WA_SECRET, waPayloadWithId('W0', WA_USER, TXT_G));
  assert.equal(rW0.status, 200, rW0.text);
  assert.equal(rW0.json.processed, 0, 'ANTI-RÉGRESSION: W0 (présent seulement dans le seen DISQUE) est dédupliqué grâce à la fusion union du hook (sans le fix: processed 1 → run dupliqué)');
  const rW1b = await postWa(h.port, WA_SECRET, waPayloadWithId('W1', WA_USER, TXT_D));
  assert.equal(rW1b.json.processed, 0, 'W1 (présent seulement en mémoire) n\'a jamais été supprimé par le reload');
  await sleep(3000);
  assert.equal(h.spawnsWith(TXT_G).length, 0, 'aucun run pour le webhook rejoué W0');
  assert.equal(h.spawnsWith(TXT_D).length, 1, 'toujours 1 seul run pour W1');
  const seen = h.seenJson().seen;
  assert.ok(seen['whatsapp:W0'] && seen['whatsapp:W1'], 'gateway-seen.json persisté = UNION des ids {W0, W1}');
});

/* ============ F1 — test 2 (in-process, déterministe) : fusion des curseurs PAR SALON + globaux ============ */

test('F1 (in-process) — hook : curseurs par salon (slack ts, discord snowflake) et globaux = max(mémoire, disque) après recharge ; métadonnées des chats = disque', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3dgw-f1b-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const savedEnv = { ...process.env };
  const touchedEnv = ['TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'VIBECODEWEB_GATEWAY_POLL_SEC'];
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '3600'; // pas de poller in-process
  try {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    const gwFile = path.join(dir, 'data', 'gateway.json');
    const prFile = path.join(dir, 'data', 'pairing.json');
    // état initial (mémoire au register) : curseurs "récents" C1
    fs.writeFileSync(gwFile, JSON.stringify({
      telegram: { enabled: false, initialized: true, lastUpdateId: 50, lastMessageId: null, lastTs: null, chats: { '123': { sessionId: 's1', cursor: '50' } } },
      // p4c — curseurs par salon VALIDÉS à la lecture (snowflake 17-20 chiffres discord, ts slack
      // ^\d+\.\d{6}$) : les valeurs de fixture sont mises au format valide
      discord: { enabled: false, initialized: true, lastUpdateId: null, lastMessageId: '900', lastTs: null, chats: { '888': { sessionId: 's1', cursor: '900000000000000009' } } },
      slack: { enabled: false, initialized: true, lastUpdateId: null, lastMessageId: null, lastTs: '200.000002', chats: { C111: { sessionId: 's1', cursor: '200.000002' } } },
      whatsapp: { enabled: false, initialized: true, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
    }), { mode: 0o600 });
    fs.writeFileSync(prFile, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: false, dmOnly: false },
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
      store: {
        getSettings: () => ({}),
        getSession: (id) => (id === 's1' || id === 'sX' ? { id } : null),
        insertSession() {},
        saveSession() {},
      },
      logger: { info() {}, warn() {}, error() {}, audit() {} },
      vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => null, stopSession: () => false },
      auth: { authenticate: () => true },
    };
    gatewayMod.register(mock);
    assert.equal(typeof mock.gatewayReloadFromDisk, 'function', 'register() expose ctx.gatewayReloadFromDisk');

    // le disque est réécrit avec un backup ANCIEN : curseurs C0 < C1 + une room en plus (C999)
    fs.writeFileSync(gwFile, JSON.stringify({
      telegram: { enabled: true, initialized: true, lastUpdateId: 10, lastMessageId: null, lastTs: null, chats: { '123': { sessionId: 'sX', cursor: '10', title: 'old' } } },
      discord: { enabled: true, initialized: true, lastUpdateId: null, lastMessageId: '100', lastTs: null, chats: { '888': { sessionId: 'sX', cursor: '100000000000000009' } } },
      slack: { enabled: true, initialized: true, lastUpdateId: null, lastMessageId: null, lastTs: '100.000001', chats: { C111: { sessionId: 'sX', cursor: '100.000001' }, C999: { sessionId: 'sX', cursor: '5.000005' } } },
      whatsapp: { enabled: true, initialized: true, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
    }), { mode: 0o600 });
    const gwBytes = fs.readFileSync(gwFile);

    const r = mock.gatewayReloadFromDisk();
    assert.deepEqual(r, { gateway: true, pairing: true });
    assert.ok(fs.readFileSync(gwFile).equals(gwBytes), 'le hook ne réécrit PAS gateway.json (pas de persist)');

    // déclenche un persist gateway via la vraie route (mapping d'une room) → le disque reçoit l'état fusionné
    const res = mkRes();
    await routes.post['/api/gateway/:platform/chats']({
      req: { headers: { 'x-requested-with': 'vibecodeweb' } },
      res,
      params: { platform: 'slack' },
      query: {},
      body: { chatId: 'C222' }, // pas de sessionId → ensureRoom → persist
      ip: '127.0.0.1',
    });
    assert.equal(res.status, 201, `mapping C222 créé (reçu ${res.status}: ${res.body})`);

    const gw = JSON.parse(fs.readFileSync(gwFile, 'utf8'));
    // curseurs globaux = max(mémoire, disque)
    assert.equal(gw.telegram.lastUpdateId, 50, 'telegram lastUpdateId = max(50, 10) = 50 (sans le fix: 10)');
    assert.equal(gw.discord.lastMessageId, '900', 'discord lastMessageId (BigInt) = max(900, 100) = 900 (sans le fix: 100)');
    assert.equal(gw.slack.lastTs, '200.000002', 'slack lastTs (lexicographique) = max(200.000002, 100.000001) (sans le fix: 100.000001)');
    // curseurs PAR SALON = max(mémoire, disque) ; métadonnées = disque
    assert.equal(gw.telegram.chats['123'].cursor, '50', 'curseur salon telegram = max(50, 10) (sans le fix: 10)');
    assert.equal(gw.telegram.chats['123'].sessionId, 'sX', 'sessionId du chat = disque (restore maître du mapping)');
    assert.equal(gw.discord.chats['888'].cursor, '900000000000000009', 'curseur salon discord (snowflake BigInt) = max(900000000000000009, 100000000000000009) (sans le fix: 100000000000000009)');
    assert.equal(gw.slack.chats.C111.cursor, '200.000002', 'curseur salon slack (ts lexicographique) = max(200.000002, 100.000001) (sans le fix: 100.000001)');
    assert.equal(gw.slack.chats.C999.cursor, '5.000005', 'room présente seulement côté disque conservée telle quelle (ts valide)');
    assert.ok(gw.slack.chats.C222.sessionId, 'nouveau mapping persisté');
    // enabled vient du disque (maître) même si la mémoire avait false
    assert.equal(gw.telegram.enabled, true, 'enabled = disque (maître pour la config)');
  } finally {
    for (const k of touchedEnv) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

/* ================= F2 (LOW) — reload pairing STRICT : racine non objet → état mémoire conservé ================= */

test('F2 — pairing.json = "42" (ou []) sur disque → hook : pairingOk=false et pairing.data CONSERVÉ (approbations non effacées) ; objet valide → rechargé normalement', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3dgw-f2-'));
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
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: false },
      pending: {},
      approved: { 'telegram:999888': { platform: 'telegram', chatId: '999888', label: 'T', approvedAt: '2026-01-01T00:00:00.000Z', by: 'admin' } },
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

    const callPairing = async () => {
      const res = mkRes();
      await routes.get['/api/pairing']({ req: { headers: {} }, res, params: {}, query: {}, ip: '127.0.0.1' });
      assert.equal(res.status, 200);
      return JSON.parse(res.body);
    };
    let pr = await callPairing();
    assert.ok(pr.approved.some((a) => a.platform === 'telegram' && a.chatId === '999888' && a.by === 'admin'), 'état initial : approved admin présent');

    const gwBytes = fs.readFileSync(gwFile);

    // --- racine "42" (nombre) : STRICT → pairingOk=false, état mémoire CONSERVÉ ---
    fs.writeFileSync(prFile, '42', { mode: 0o600 });
    let r = mock.gatewayReloadFromDisk();
    assert.equal(r.gateway, true, 'gateway.json valide → rechargé');
    assert.equal(r.pairing, false, 'ANTI-RÉGRESSION: racine 42 → pairingOk=false (sans le fix: true + approbations effacées par normalizePairingState)');
    pr = await callPairing();
    assert.ok(pr.approved.some((a) => a.chatId === '999888' && a.by === 'admin'), 'ANTI-RÉGRESSION: l\'approbation admin est TOUJOURS là en mémoire (sans le fix: effacée)');
    assert.ok(fs.readFileSync(prFile).equals(Buffer.from('42')), 'le hook ne réécrit PAS pairing.json (pas de persist)');

    // --- racine [] (tableau) : idem ---
    fs.writeFileSync(prFile, '[]', { mode: 0o600 });
    r = mock.gatewayReloadFromDisk();
    assert.equal(r.pairing, false, 'racine [] → pairingOk=false');
    pr = await callPairing();
    assert.ok(pr.approved.some((a) => a.chatId === '999888'), 'toujours pas effacé (tableau)');

    // --- sanity : un VRAI objet reste rechargé normalement ---
    fs.writeFileSync(prFile, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: false },
      pending: {},
      approved: { 'telegram:777000': { platform: 'telegram', chatId: '777000', label: 'R', approvedAt: '2026-02-02T00:00:00.000Z', by: 'restore' } },
    }), { mode: 0o600 });
    r = mock.gatewayReloadFromDisk();
    assert.equal(r.pairing, true, 'objet valide → pairingOk=true (reload normal)');
    pr = await callPairing();
    assert.ok(pr.approved.some((a) => a.chatId === '777000' && a.by === 'restore'), 'le nouvel état du disque est reflété');
    assert.ok(!pr.approved.some((a) => a.chatId === '999888'), 'remplacé par le contenu disque (objet valide)');

    // gateway.json jamais réécrit par le hook
    assert.ok(fs.readFileSync(gwFile).equals(gwBytes), 'gateway.json non réécrit par le hook');
  } finally {
    for (const k of touchedEnv) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

/* ================= F3 (LOW) — POST /send : 403 delivery_gate (gate) vs 502 send_failed (API down) ================= */

test('F3 — POST /api/gateway/telegram/send : room non approuvée → 403 delivery_gate (aucun envoi) ; approuvée + API down → 502 send_failed (PAS 403) ; API up → 200 + envoi', async (t) => {
  const h = await setup(t, { pairing: true }); // barrière pairing ACTIVE (défaut)

  // room NON approuvée → le gate refuse : 403 delivery_gate, AUCUN sendMessage côté plateforme
  const r1 = await h.api('POST', '/api/gateway/telegram/send', { chatId: TG_CHAT, text: 'push p3d non approuve' });
  assert.equal(r1.status, 403, `room non approuvée → 403 (reçu ${r1.status}: ${r1.text})`);
  assert.equal(r1.json.error, 'delivery_gate');
  assert.equal(h.tg.sent.length, 0, 'aucun envoi tant que la room n\'est pas approuvée');

  // approbation admin → la livraison repasse (API up)
  const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: TG_CHAT });
  assert.equal(ap.status, 200, ap.text);

  // API plateforme DOWN (sockets détruites) + gate OK → 502 send_failed (et PAS 403 delivery_gate)
  h.tg.state.fail = true;
  const r2 = await h.api('POST', '/api/gateway/telegram/send', { chatId: TG_CHAT, text: 'push p3d api down' });
  assert.equal(r2.status, 502, `ANTI-RÉGRESSION: gate accepté mais API down → 502 send_failed (sans le fix: 403 delivery_gate car deliverySend renvoie false dans les deux cas) — reçu ${r2.status}: ${r2.text}`);
  assert.equal(r2.json.error, 'send_failed');
  assert.equal(h.tg.sent.length, 1, 'seul le welcome d\'approbation a été envoyé (l\'envoi down n\'a rien envoyé)');

  // API up → 200 + envoi effectué
  h.tg.state.fail = false;
  const r3 = await h.api('POST', '/api/gateway/telegram/send', { chatId: TG_CHAT, text: 'push p3d api up' });
  assert.equal(r3.status, 200, `API up → 200 (reçu ${r3.status}: ${r3.text})`);
  assert.equal(r3.json.ok, true);
  assert.ok(h.tg.sent.some((m) => String(m.text) === 'push p3d api up' && String(m.chat_id) === TG_CHAT), 'envoi effectué côté plateforme');
});

/* ================= F4 (LOW) — TOCTOU résiduel ensureRoom : cleanup du dossier créé si validateWorkdir échoue ================= */

test('F4 — ensureRoom : validateWorkdir refuse APRÈS le mkdirSync (hook de test) → le répertoire créé est nettoyé (dossier vide supprimé), repli sur homeDir, aucun résidu', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3dgw-f4-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const savedEnv = { ...process.env };
  const touchedEnv = ['TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'VIBECODEWEB_GATEWAY_POLL_SEC', 'VIBECODEWEB_PAIRING', 'VIBECODEWEB_TELEGRAM_API_BASE'];
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.TELEGRAM_BOT_TOKEN = 'tg-token-p3dgw-f4'; // plateforme configurée (route /test exige configured)
  process.env.VIBECODEWEB_TELEGRAM_API_BASE = 'http://127.0.0.1:1'; // port mort : ECONNREFUSED immédiat (le reply échoue, swallowed)
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '3600'; // pas de poller
  process.env.VIBECODEWEB_PAIRING = '0'; // barrière off : le test porte sur le workdir, pas le gate
  try {
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, 'profiles', 'neo'), { recursive: true }); // profil « neo » valide (profile.toml requis par /profile)
    fs.writeFileSync(path.join(home, 'profiles', 'neo', 'profile.toml'), '[agent]\nname = "neo"\n');
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    const ctxDir = path.join(home, 'profiles', 'neo', 'context'); // sera créé par mkdirSync puis refusé par validateWorkdir

    const routes = { get: {}, post: {}, put: {}, patch: {}, delete: {} };
    const mkRes = () => ({
      status: 0,
      body: null,
      writeHead(s) { this.status = s; },
      end(b) { this.body = b; },
    });
    const inserted = [];
    const mock = {
      app: {
        get: (p, h) => { routes.get[p] = h; },
        post: (p, h) => { routes.post[p] = h; },
        put: (p, h) => { routes.put[p] = h; },
        patch: (p, h) => { routes.patch[p] = h; },
        delete: (p, h) => { routes.delete[p] = h; },
      },
      config: {
        homeDir: home,
        dataDir: path.join(dir, 'data'),
        allowedDirs: [home], // le pré-check LEXICAL passe (ctxDir sous home)
        defaultModel: 'm',
        defaultAgent: '',
        defaultApproval: 'smart-approve',
        // hook de test (contrat validateWorkdir mcp.js) : refuse APRÈS la création → simule le
        // swap symlink entre lexicalWorkdirAllowed et mkdirSync (dossier créé hors zone rejeté)
        validateWorkdir: () => ({ ok: false, error: 'refus simulé après création (test TOCTOU p3d)' }),
      },
      store: {
        getSettings: () => ({}),
        getSession: () => null,
        insertSession: (s) => { inserted.push(s); },
        saveSession() {},
      },
      logger: { info() {}, warn() {}, error() {}, audit() {} },
      vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => null, stopSession: () => false },
      auth: { authenticate: () => true },
    };
    gatewayMod.register(mock);

    // /profile neo → ensureRoom(pf, roomId, label, 'neo', …) : lexical OK → mkdirSync crée ctxDir →
    // validateWorkdir (hook) refuse → cleanup + repli homeDir
    const res = mkRes();
    await routes.post['/api/gateway/:platform/test']({
      req: { headers: { 'x-requested-with': 'vibecodeweb' } },
      res,
      params: { platform: 'telegram' },
      query: {},
      body: { chatId: TG_CHAT, text: '/profile neo' },
      ip: '127.0.0.1',
    });
    assert.equal(res.status, 202, `commande /profile traitée (reçu ${res.status}: ${res.body})`);

    assert.equal(fs.existsSync(ctxDir), false, 'ANTI-RÉGRESSION: le répertoire créé par mkdirSync puis refusé par validateWorkdir a été NETTOYÉ (sans le fix: le dossier vide restait créé)');
    assert.equal(fs.existsSync(path.join(home, 'profiles', 'neo', 'profile.toml')), true, 'on n\'a rien supprimé d\'autre (profile.toml intact, parents conservés)');
    assert.equal(inserted.length, 1, 'session créée malgré le repli');
    assert.equal(inserted[0].workdir, home, 'workdir replié sur homeDir');
    const gw = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'gateway.json'), 'utf8'));
    assert.equal(gw.telegram.chats[TG_CHAT].profile, 'neo', 'mapping persisté avec le profil demandé');
  } finally {
    for (const k of touchedEnv) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});
