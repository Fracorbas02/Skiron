// tests/fix-p3gw.test.js — phase 3 : F11 (B3+B4+B11) + F9 (B6) + F12 (B5) dans gateway.js/cron.js.
//
// F11(a) curseur PAR SALON Discord (lastMessageId) / Slack (lastTs) dans gateway.json
//        (chats[roomId].cursor) : messages entrelacés entre 2 salons → aucun perdu ;
// F11(b) garde de réentrance sur pollOnce : poll lent → aucun doublon ;
// F11(c) première activation → snapshot des curseurs à « maintenant », aucun run sur les
//        vieux messages ;
// F11(d) WhatsApp : dédup par message.id (data/gateway-seen.json, purge 48 h) + réponse 200
//        immédiate au webhook (traitement async) : webhook rejoué → un seul run ;
// F11(e) réponse longue découpée en plusieurs messages (Telegram 4096 : 9000 car. → 3 messages) ;
// F11(f) « écrit… » renvoyé toutes les 4 s pendant le run ;
// F9 (B6) : lastRunAssistantText ne lit que les entrées DU run (run_id en base) ; aucun texte →
//        « run terminé sans réponse » (gateway onRunFinished + livraison cron) ;
// F12 (B5) : /profile neo puis message → spawn avec --workdir …/profiles/neo/context.
//
// Intégration par les VRAIS chemins : boot du vrai server.js en process fils, mocks des API
// Telegram/Discord/Slack/Graph(WhatsApp), FAUX binaire vibe headless (jamais de vrai run vibe).
// Ports aléatoires 17000–17499 + retry (contrat §49.1). Données 100 % en tmpdir.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p3gw.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const TG_CHAT = '424242';
const WA_USER = '33612345678';
const WA_SECRET = 'wa-path-secret-p3gw';
const DC_A = '111';
const DC_B = '222';
const SL_A = 'C111';
const SL_B = 'C222';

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

/* ---------- mock API Telegram ---------- */
function startTgMock() {
  const queue = [];
  const sent = [];
  const actions = [];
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
        try {
          const o = JSON.parse(b);
          if (method === 'sendMessage') sent.push(o);
          else actions.push(o);
        } catch { /* ignore */ }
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
    actions,
    push(chatId, text) {
      updateId += 1;
      queue.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: 1,
          chat: { id: Number(chatId), type: 'private', first_name: 'T' },
          from: { id: 42, first_name: 'T' },
          text,
        },
      });
      return updateId;
    },
    pongs: () => sent.filter((m) => /pong\(/.test(String(m.text))),
  }));
}

/* ---------- mock API Discord (respecte le paramètre `after` comme l'API réelle) ---------- */
function startDcMock({ slowMs = 0 } = {}) {
  const msgs = []; // { id, channel_id, content, author } — persistants (l'API garde l'historique)
  const sent = [];
  let nextId = 910000000000000000n;
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean);
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && parts[0] === 'users' && parts[1] === '@me' && parts[2] === 'channels') return json([]);
    if (req.method === 'GET' && parts[0] === 'users' && parts[1] === '@me') return json({ id: 'bot-dc-p3' });
    if (req.method === 'GET' && parts[0] === 'channels' && parts[2] === 'messages') {
      const channelId = parts[1];
      const after = u.searchParams.get('after');
      if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs)); // poll lent (B4)
      const mine = msgs.filter((m) => String(m.channel_id) === channelId && (after ? BigInt(m.id) > BigInt(after) : true));
      mine.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1)); // desc, comme l'API Discord
      return json(mine);
    }
    if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'messages') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { sent.push({ ...JSON.parse(b), channel_id: parts[1] }); } catch { /* ignore */ }
        json({ id: String(++nextId), channel_id: parts[1] });
      });
      return;
    }
    if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'typing') {
      res.writeHead(204);
      res.end();
      return;
    }
    json({ ok: false }, 404);
  });
  return listen(srv).then((port) => ({
    srv,
    port,
    sent,
    push(channelId, content) {
      nextId += 1n;
      const m = { id: String(nextId), channel_id: String(channelId), content, author: { id: 'user-dc-1', bot: false } };
      msgs.push(m);
      return m;
    },
    pongs: () => sent.filter((m) => /pong\(/.test(String(m.content))),
  }));
}

/* ---------- mock API Slack (respecte `oldest`) ---------- */
function startSlackMock() {
  const msgs = [];
  const sent = [];
  let seq = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean);
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && parts[0] === 'auth.test') return json({ ok: true, user_id: 'BOTP3' });
    if (req.method === 'GET' && parts[0] === 'conversations.history') {
      const channel = u.searchParams.get('channel');
      const oldest = u.searchParams.get('oldest');
      const mine = msgs.filter((m) => m.channel === channel && (oldest ? m.ts > oldest : true));
      mine.sort((a, b) => (a.ts < b.ts ? 1 : -1)); // desc, comme l'API Slack
      return json({ ok: true, messages: mine });
    }
    if (req.method === 'POST' && parts[0] === 'chat.postMessage') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { const o = JSON.parse(b); sent.push({ channel: o.channel, text: o.text }); } catch { /* ignore */ }
        json({ ok: true, ts: '1700000000.000001' });
      });
      return;
    }
    json({ ok: false }, 404);
  });
  return listen(srv).then((port) => ({
    srv,
    port,
    sent,
    push(channel, text) {
      seq += 1;
      const ts = `${1700000000 + seq}.${String(seq).padStart(6, '0')}`;
      msgs.push({ channel, ts, user: 'U1P3', text });
      return ts;
    },
    pongs: () => sent.filter((m) => /pong\(/.test(String(m.text))),
  }));
}

/* ---------- mock API Graph WhatsApp (envois sortants + médias) ---------- */
function startGraphMock({ mediaDelayMs = 0 } = {}) {
  const sent = [];
  const srv = http.createServer(async (req, res) => {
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
    if (req.method === 'GET' && parts[0] === 'dl') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end('PJ-CONTENU-P3');
      return;
    }
    if (req.method === 'GET') {
      if (mediaDelayMs > 0) await new Promise((r) => setTimeout(r, mediaDelayMs)); // téléchargement PJ lent
      return json({ download_url: `http://127.0.0.1:${srv.address().port}/dl/${parts[0]}` });
    }
    json({}, 404);
  });
  return listen(srv).then((port) => ({ srv, port, sent }));
}

/* ---------- faux binaire vibe headless (jamais de vrai run) ----------
 * Comportement selon le prompt (-p) :
 *   - contient TOOLONLY → une seule entry tool SANS texte assistant, exit 0 (run « sans réponse »)
 *   - contient LONG     → entry assistant de 9000 « L », exit 0
 *   - contient SLOW     → attend 9 s puis pong(<prompt>)
 *   - sinon             → pong(<prompt tronqué à 60 car.>)
 * Chaque spawn appende son argv (JSON) dans <base>/vibe-argv.log. */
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
      "if (p.includes('TOOLONLY')) { emit({ id: 't1', sessionId: 'fake-sess-1', turnId: 't1', type: 'tool', role: 'tool', text: '' }); process.exit(0); }\n" +
      "if (p.includes('LONG')) { emit({ id: 'e1', sessionId: 'fake-sess-1', turnId: 't1', type: 'message', role: 'assistant', text: 'L'.repeat(9000) }); process.exit(0); }\n" +
      '(async () => {\n' +
      "  if (p.includes('SLOW')) await new Promise((r) => setTimeout(r, 9000));\n" +
      "  emit({ id: 'e1', sessionId: 'fake-sess-1', turnId: 't1', type: 'message', role: 'assistant', text: 'pong(' + p.slice(0, 60) + ')' });\n" +
      '})();\n',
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

/* Helpers webhook WhatsApp (route publique : pas d'auth ni X-Requested-With) */
function waPayload(from, msgId, body) {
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
              contacts: [{ wa_id: String(from), profile: { name: 'Wa P3' } }],
              messages: [{ from: String(from), id: msgId, type: 'text', text: { body } }],
            },
          },
        ],
      },
    ],
  };
}
function waImagePayload(from, msgId, mediaId, caption) {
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
              contacts: [{ wa_id: String(from), profile: { name: 'Wa P3' } }],
              messages: [{ from: String(from), id: msgId, type: 'image', image: { id: mediaId, caption } }],
            },
          },
        ],
      },
    ],
  };
}
async function postWa(port, secret, body) {
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${port}/api/gateway/whatsapp/webhook/${secret}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text, elapsedMs: Date.now() - t0 };
}

/* prompt (-p) d'une ligne d'argv de spawn */
function promptOf(argv) {
  const i = argv.indexOf('-p');
  return i >= 0 ? String(argv[i + 1]) : '';
}
function workdirOf(argv) {
  const i = argv.indexOf('--workdir');
  return i >= 0 ? String(argv[i + 1]) : null;
}

/**
 * Boot un vrai serveur + mocks TG/DC/Slack/Graph + faux vibe. opts : { dcSlowMs, mediaDelayMs,
 * profileNeo }. Retourne un handle ; le cleanup est enregistré sur t.after. */
async function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3gw-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  if (opts.profileNeo) {
    const pd = path.join(base, 'home', 'profiles', 'neo');
    fs.mkdirSync(pd, { recursive: true });
    fs.writeFileSync(path.join(pd, 'profile.toml'), '[agent]\nname = "neo"\nmodel = "mistral-large-latest"\n');
  }
  const fake = writeFakeVibe(base);
  const tg = await startTgMock();
  const dc = await startDcMock({ slowMs: opts.dcSlowMs || 0 });
  const sl = await startSlackMock();
  const graph = await startGraphMock({ mediaDelayMs: opts.mediaDelayMs || 0 });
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
    VIBECODEWEB_PAIRING: '0', // barrière pairing hors sujet ici
    TELEGRAM_BOT_TOKEN: 'tg-token-p3gw',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    DISCORD_BOT_TOKEN: 'dc-token-p3gw',
    VIBECODEWEB_DISCORD_API_BASE: `http://127.0.0.1:${dc.port}`,
    VIBECODEWEB_DISCORD_CHANNELS: `${DC_A},${DC_B}`,
    SLACK_BOT_TOKEN: 'sl-token-p3gw',
    VIBECODEWEB_SLACK_API_BASE: `http://127.0.0.1:${sl.port}`,
    VIBECODEWEB_SLACK_CHANNELS: `${SL_A},${SL_B}`,
    WHATSAPP_ACCESS_TOKEN: 'wa-tok-p3gw',
    WHATSAPP_PHONE_NUMBER_ID: '999888',
    WHATSAPP_VERIFY_TOKEN: 'wa-verify-p3gw',
    WHATSAPP_WEBHOOK_SECRET: WA_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${graph.port}`,
  };
  const { srv, port, logFile } = await bootServerRetry(base, env);
  const handle = {
    base,
    fake,
    tg,
    dc,
    sl,
    graph,
    srv,
    port,
    logFile,
    api: apiFn(port),
    // spawns = uniquement les vrais runs (argv contenant -p), pas le « --version » du boot
    spawns: () => (fs.existsSync(fake.log) ? fs.readFileSync(fake.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.includes('-p')) : []),
    gatewayJson: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8')),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    for (const m of [tg, dc, sl, graph]) { try { m.srv.close(); } catch { /* ignore */ } }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return handle;
}

/* ================= F11(a)/B3 — Discord : curseur PAR SALON, messages entrelacés → aucun perdu ================= */

test('F11a — Discord : messages entrelacés entre 2 salons → aucun perdu (curseur par salon chats[roomId].cursor)', async (t) => {
  const h = await setup(t);
  const on = await h.api('POST', '/api/gateway/discord/toggle', { enabled: true });
  assert.equal(on.status, 200);

  // entrelacement : A(m1), B(m2), A(m3) avec m1 < m2 < m3 (snowflakes croissants)
  const m1 = h.dc.push(DC_A, 'dc a1 entrelace');
  const m2 = h.dc.push(DC_B, 'dc b1 entrelace');
  const m3 = h.dc.push(DC_A, 'dc a2 entrelace');
  assert.ok(BigInt(m1.id) < BigInt(m2.id) && BigInt(m2.id) < BigInt(m3.id));

  // avec un curseur GLOBAL, le salon A ferait avancer le curseur à m3 et B (after=m3) perdrait m2
  const got = await waitFor(() => {
    const pongs = h.dc.pongs();
    return pongs.filter((m) => String(m.channel_id) === DC_A).length >= 2 && pongs.some((m) => String(m.channel_id) === DC_B);
  }, 30000);
  assert.ok(got, `2 réponses dans le salon A + 1 dans le salon B — reçu: ${JSON.stringify(h.dc.sent.map((m) => [m.channel_id, m.content]))}`);

  // curseurs PAR SALON persistés dans gateway.json
  const gw = h.gatewayJson();
  assert.equal(gw.discord.chats[DC_A].cursor, m3.id, 'curseur du salon A = m3');
  assert.equal(gw.discord.chats[DC_B].cursor, m2.id, 'curseur du salon B = m2 (pas écrasé par A)');
});

/* ================= F11(a)/B3 — Slack : curseur PAR SALON (lastTs) ================= */

test('F11a — Slack : messages entrelacés entre 2 salons → aucun perdu (lastTs par salon)', async (t) => {
  const h = await setup(t);
  const on = await h.api('POST', '/api/gateway/slack/toggle', { enabled: true });
  assert.equal(on.status, 200);

  const ts1 = h.sl.push(SL_A, 'sl a1 entrelace');
  const ts2 = h.sl.push(SL_B, 'sl b1 entrelace');
  const ts3 = h.sl.push(SL_A, 'sl a2 entrelace');
  assert.ok(ts1 < ts2 && ts2 < ts3);

  const got = await waitFor(() => {
    const pongs = h.sl.pongs();
    return pongs.filter((m) => m.channel === SL_A).length >= 2 && pongs.some((m) => m.channel === SL_B);
  }, 30000);
  assert.ok(got, `2 réponses dans ${SL_A} + 1 dans ${SL_B} — reçu: ${JSON.stringify(h.sl.sent)}`);

  const gw = h.gatewayJson();
  assert.equal(gw.slack.chats[SL_A].cursor, ts3, 'lastTs du salon A = ts3');
  assert.equal(gw.slack.chats[SL_B].cursor, ts2, 'lastTs du salon B = ts2 (pas écrasé par A)');
});

/* ================= F11(b)/B4 — garde de réentrance : poll lent → aucun doublon ================= */

test('F11b — Discord poll lent (2,5 s) avec poll 1 s → un seul run pour le message (garde de réentrance pollOnce)', async (t) => {
  const h = await setup(t, { dcSlowMs: 2500 });
  const on = await h.api('POST', '/api/gateway/discord/toggle', { enabled: true });
  assert.equal(on.status, 200);

  h.dc.push(DC_A, 'unique-msg reentrance');
  // le 1er run doit arriver malgré les polls qui se chevauchent
  const ran = await waitFor(() => h.spawns().some((a) => promptOf(a).includes('unique-msg reentrance')), 30000);
  assert.ok(ran, 'le message a bien déclenché un run');
  // laisser passer plusieurs ticks de poll (1 s) pendant le traitement lent : aucun doublon
  await sleep(7000);
  const spawns = h.spawns().filter((a) => promptOf(a).includes('unique-msg reentrance'));
  assert.equal(spawns.length, 1, `exactement 1 run pour le message (pas de doublon de poll) — reçu ${spawns.length}`);
  const pongs = h.dc.pongs().filter((m) => String(m.channel_id) === DC_A && /unique-msg/.test(String(m.content)));
  assert.equal(pongs.length, 1, 'exactement 1 réponse envoyée au salon');
});

/* ================= F11(c)/B11 — première activation : aucun run sur les vieux messages ================= */

test('F11c — Telegram : update poussé AVANT l\'activation → consommé par le snapshot, AUCUN run ; le suivant → run', async (t) => {
  const h = await setup(t);
  // vieux message AVANT le toggle (backlog au moment de la première activation)
  h.tg.push(TG_CHAT, 'vieux message avant activation');
  const on = await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200);

  await sleep(2600); // 2 polls : le snapshot a consommé le vieux update, aucun run
  assert.equal(h.spawns().length, 0, 'AUCUN run sur le vieux message (curseur initialisé à « maintenant » au toggle)');
  const st = await h.api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.lastUpdateId, 1, 'le snapshot a posé lastUpdateId = max des updates présents (1)');

  // un NOUVEAU message après l'activation → traité normalement
  h.tg.push(TG_CHAT, 'nouveau apres activation');
  const ok = await waitFor(() => h.tg.pongs().some((m) => /nouveau apres activation/.test(String(m.text))), 20000);
  assert.ok(ok, 'le nouveau message déclenche bien un run + pong');
  assert.equal(h.spawns().length, 1);
});

test('F11c — Discord : messages poussés AVANT l\'activation → curseurs snapshottés, AUCUN run ; le suivant → run', async (t) => {
  const h = await setup(t);
  const old1 = h.dc.push(DC_A, 'vieux dc a');
  const old2 = h.dc.push(DC_B, 'vieux dc b');
  const on = await h.api('POST', '/api/gateway/discord/toggle', { enabled: true });
  assert.equal(on.status, 200);

  await sleep(2600);
  assert.equal(h.spawns().length, 0, 'AUCUN run sur les vieux messages des salons (snapshot à « maintenant »)');
  const gw = h.gatewayJson();
  assert.equal(gw.discord.chats[DC_A].cursor, old1.id, 'curseur A = dernier vieux message');
  assert.equal(gw.discord.chats[DC_B].cursor, old2.id, 'curseur B = dernier vieux message');

  h.dc.push(DC_B, 'nouveau dc apres activation');
  const ok = await waitFor(() => h.dc.pongs().some((m) => String(m.channel_id) === DC_B && /nouveau dc/.test(String(m.content))), 20000);
  assert.ok(ok, 'le nouveau message du salon B déclenche un run');
  assert.equal(h.spawns().length, 1);
});

/* ================= F11(d)/B11 — WhatsApp : dédup par message.id + 200 immédiate ================= */

test('F11d — webhook WhatsApp rejoué (même message.id) → 200 + processed 0, UN SEUL run (dédup gateway-seen.json)', async (t) => {
  const h = await setup(t);
  const on = await h.api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(on.status, 200);

  const payload = waPayload(WA_USER, 'wamid.dup-p3', 'salut wa dedup p3');
  const r1 = await postWa(h.port, WA_SECRET, payload);
  assert.equal(r1.status, 200);
  assert.equal(r1.json.processed, 1, 'premier POST : 1 message accepté');
  const r2 = await postWa(h.port, WA_SECRET, payload); // rejeu (retry Meta)
  assert.equal(r2.status, 200, 'rejeu → toujours 200 (Meta ne doit pas réessayer en boucle)');
  assert.equal(r2.json.processed, 0, 'rejeu → 0 : message.id déjà vu (dédup)');

  const ran = await waitFor(() => h.spawns().some((a) => promptOf(a).includes('salut wa dedup p3')), 20000);
  assert.ok(ran, 'le run a bien été lancé (phase async après le 200)');
  await sleep(4000); // laisser un éventuel doublon se manifester
  const spawns = h.spawns().filter((a) => promptOf(a).includes('salut wa dedup p3'));
  assert.equal(spawns.length, 1, `UN SEUL run pour le message rejoué — reçu ${spawns.length}`);

  // data/gateway-seen.json : 0600, contient la clé whatsapp:<id>
  const seenFile = path.join(h.base, 'data', 'gateway-seen.json');
  assert.ok(fs.existsSync(seenFile), 'gateway-seen.json persisté');
  assert.equal(fs.statSync(seenFile).mode & 0o777, 0o600);
  const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  assert.ok(seen.seen['whatsapp:wamid.dup-p3'], 'message.id marqué vu');
});

test('F11d — webhook WhatsApp avec PJ lente (3 s) → réponse 200 IMMÉDIATE (traitement async)', async (t) => {
  const h = await setup(t, { mediaDelayMs: 3000 });
  const on = await h.api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(on.status, 200);

  const payload = waImagePayload(WA_USER, 'wamid.slow-p3', 'med-p3-1', 'pj lente p3');
  const r = await postWa(h.port, WA_SECRET, payload);
  assert.equal(r.status, 200);
  assert.equal(r.json.processed, 1);
  assert.ok(r.elapsedMs < 2000, `200 immédiate (reçu en ${r.elapsedMs} ms, téléchargement PJ = 3000 ms)`);

  // le traitement continue en async : le run finit par arriver (après le téléchargement PJ)
  const ran = await waitFor(() => h.spawns().some((a) => promptOf(a).includes('pj lente p3')), 20000);
  assert.ok(ran, 'le run a bien été lancé en async, après la réponse 200');
});

/* ================= F11(e)/B11 — réponse longue découpée en plusieurs messages ================= */

test('F11e — réponse de 9000 car. → 3 sendMessage Telegram (4096 + 4096 + 808), rien n\'est tronqué', async (t) => {
  const h = await setup(t);
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  h.tg.push(TG_CHAT, 'LONG please');

  const got = await waitFor(() => h.tg.sent.filter((m) => String(m.chat_id) === TG_CHAT && /^L+$/.test(String(m.text))).length >= 3, 25000);
  assert.ok(got, '3 sendMessage reçus (découpage 4096)');
  const chunks = h.tg.sent.filter((m) => String(m.chat_id) === TG_CHAT && /^L+$/.test(String(m.text))).map((m) => String(m.text));
  assert.deepEqual(chunks.map((c) => c.length), [4096, 4096, 808], 'découpage Telegram 4096 + 4096 + 808');
  assert.equal(chunks.join('').length, 9000, 'aucun caractère perdu (pas de troncature)');
});

/* ================= F11(f)/B11 — « écrit… » toutes les 4 s pendant le run ================= */

test('F11f — run lent (9 s) → « écrit… » (sendChatAction) renvoyé toutes les 4 s pendant le run', async (t) => {
  const h = await setup(t);
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  h.tg.push(TG_CHAT, 'SLOW typing p3');

  const got = await waitFor(() => h.tg.actions.filter((a) => String(a.chat_id) === TG_CHAT && a.action === 'typing').length >= 2, 15000);
  assert.ok(got, `au moins 2 « écrit… » pendant le run (reçu ${h.tg.actions.length})`);
  // le run finit (~9 s) → la réponse arrive ensuite
  const ok = await waitFor(() => h.tg.pongs().some((m) => /SLOW typing p3/.test(String(m.text))), 25000);
  assert.ok(ok, 'réponse du run lent arrivée après les « écrit… »');
});

/* ================= F9/B6 — run sans texte assistant → message neutre (gateway + cron) ================= */

test('F9 — run sans texte assistant → « run terminé sans réponse » (pas la réponse précédente) : gateway + livraison cron', async (t) => {
  const h = await setup(t);
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  const CHAT = '555777';

  // 1er message : run normal → pong
  h.tg.push(CHAT, 'hello f9 p3');
  const gotPong = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === CHAT && /hello f9 p3/.test(String(m.text))), 20000);
  assert.ok(gotPong, '1er run → pong renvoyé');

  // 2e message : run « tool only » (aucun texte assistant) → message NEUTRE, pas le vieux pong
  h.tg.push(CHAT, 'TOOLONLY f9 p3');
  const gotNeutral = await waitFor(
    () => h.tg.sent.some((m) => String(m.chat_id) === CHAT && String(m.text) === 'run terminé sans réponse'),
    25000
  );
  assert.ok(gotNeutral, 'run sans texte → « run terminé sans réponse » envoyé au chat');
  const afterTool = h.tg.sent.filter((m) => String(m.chat_id) === CHAT);
  assert.equal(String(afterTool[afterTool.length - 1].text), 'run terminé sans réponse', 'la dernière réponse n\'est PAS l\'ancien pong (B6 corrigé)');

  // livraison cron : job en delivery gateway vers le même chat, prompt TOOLONLY → neutre aussi
  const c = await h.api('POST', '/api/cron', {
    name: 'p3-f9',
    prompt: 'TOOLONLY cron p3',
    schedule: { kind: 'interval', everySec: 3600 },
    enabled: false,
    delivery: { type: 'gateway', platform: 'telegram', chatId: CHAT },
  });
  assert.equal(c.status, 201, c.text);
  const run = await h.api('POST', `/api/cron/${c.json.job.id}/run`, {});
  assert.equal(run.status, 202, run.text);
  const gotCronNeutral = await waitFor(
    () => h.tg.sent.filter((m) => String(m.chat_id) === CHAT && String(m.text) === 'run terminé sans réponse').length >= 2,
    25000
  );
  assert.ok(gotCronNeutral, 'livraison cron du run sans texte → « run terminé sans réponse » (pas la réponse précédente)');
  await h.api('DELETE', `/api/cron/${c.json.job.id}`);
});

/* ================= F12/B5 — session gateway avec profil → workdir = profiles/<p>/context ================= */

test('F12 — /profile neo puis message → spawn avec --workdir …/profiles/neo/context (même logique que POST /api/sessions)', async (t) => {
  const h = await setup(t, { profileNeo: true });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  const CHAT = '777888';

  // /profile neo → nouvelle conversation de la room avec le profil neo
  const p = await h.api('POST', '/api/gateway/telegram/test', { chatId: CHAT, text: '/profile neo' });
  assert.equal(p.status, 202, p.text);
  const gotProfile = await waitFor(() => h.tg.sent.some((m) => String(m.chat_id) === CHAT && /Profil « neo » actif/.test(String(m.text))), 15000);
  assert.ok(gotProfile, 'réponse « Profil « neo » actif » reçue');

  // message suivant → run spawné avec le workdir du profil
  const m = await h.api('POST', '/api/gateway/telegram/test', { chatId: CHAT, text: 'hello neo f12 p3' });
  assert.equal(m.status, 202, m.text);
  const ran = await waitFor(() => h.spawns().some((a) => promptOf(a).includes('hello neo f12 p3')), 20000);
  assert.ok(ran, 'run lancé pour le message');
  const spawn = h.spawns().find((a) => promptOf(a).includes('hello neo f12 p3'));
  const expected = fs.realpathSync(path.join(h.base, 'home', 'profiles', 'neo', 'context'));
  assert.equal(workdirOf(spawn), expected, `spawn --workdir = ${expected} — reçu ${workdirOf(spawn)}`);

  // la session mappée a bien le workdir du profil en base (meta)
  const chats = await h.api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c2) => c2.chatId === CHAT);
  assert.ok(chat && chat.profile === 'neo', 'room mappée avec profile=neo');
  const sess = await h.api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200);
  assert.equal(sess.json.session.workdir, expected, 'workdir de la session = profiles/neo/context');
});
