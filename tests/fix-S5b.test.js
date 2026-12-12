// tests/fix-S5b.test.js — résidu S5b du relecteur verify-S5 sur efae29f + résidu N5 :
//
// S5b — sur les routes PUBLIQUES, plus aucune lecture de corps avant les checks de
// secret de path / rate-limit / config :
//   - src/core/httpd.js : hook `preBody` optionnel à l'enregistrement d'une route
//     (opts.preBody(req, params, ip) → { ok:false, status, message[, code][, headers] } | null).
//     Dans handle(), AVANT parseJsonBody : si preBody refuse, le corps non lu est drainé
//     (req.resume(), jamais bufferisé) et la réponse part immédiatement.
//   - src/features/gateway.js : le POST /api/gateway/whatsapp/webhook/:secret est enregistré
//     avec { public:true, maxBody:256 KiB, preBody: waWebhookGate } — le gate (rate-limit M8
//     429 → secret de path 403 → B5 404 → non configuré 503 → app secret requis absent 403)
//     s'exécute AVANT toute lecture du corps. Le GET handshake reste public, sans corps.
//   Tests au socket brut : POST webhook mauvais secret + Content-Length 1 Mio déclaré, 64 Ko
//   envoyés → 403 reçu SANS attendre la fin du corps (timeout 3 s) ; bon secret + corps
//   déclaré > 256 Ko → 413 ; webhook valide signé (HMAC sur le brut, é + \/) → 200.
//
// N5 — isPrivate des entrants WhatsApp : isPrivate = !roomId.includes('@g.us') (un JID de
// groupe « …@g.us » = groupe, PAS un DM ; RE_WA_ROOM accepte les deux). Test : groupe
// @g.us non approuvé + dmOnly → SILENCE (aucun ack envoyé au groupe, aucun run), pendant
// qu'un DM non approuvé reçoit bien l'acquittement (contrôle).
//
// Méthode : deux serveurs bootés en process fils (faux binaire vibe — AUCUN vrai run),
// mock de l'API Graph WhatsApp (le mock B enregistre les envois), sockets bruts (node:net)
// pour prouver que la réponse part avant la fin de l'envoi. Ports aléatoires 17000–17499
// avec retry (contrat §49.1). Répertoires temporaires.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S5b.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'F'.repeat(32);
const WA_PATH_SECRET = 'wa-path-secret-s5b';
const WA_VERIFY = 'wa-verify-s5b';
const WA_APP_SECRET = 'app-secret-s5b-never-logged';
const WA_USER = '33612345678';
const GROUP_JID = '120363999888777@g.us'; // JID de groupe WhatsApp (N5)

let baseA; // serveur A : pairing OFF + app secret (tests S5b webhook signé / 403 / 413)
let baseB; // serveur B : pairing ON (dmOnly par défaut), pas d'app secret (test N5 @g.us)
let srvA, srvB;
let waMockA; // mock Graph (réponses 200 simples)
let waMockB; // mock Graph qui ENREGISTRE les envois (sendReply)
let PORT_A, PORT_B;

/* ================= Helpers ================= */

function writeFakeVibe(dir) {
  const p = path.join(dir, 'fake-vibe');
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

function startWaMock() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.1' }] }));
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

// Mock Graph qui enregistre chaque requête (pour prouver qu'aucun ack n'est envoyé au groupe)
function startWaMockRecording() {
  const sends = [];
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        sends.push({ method: req.method, path: req.url, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.rec' }] }));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ srv: s, sends }));
  });
}

function makeEnv(base, waMockPort, extra = {}) {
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
    VIBECODEWEB_VIBE_BIN: writeFakeVibe(base),
    VIBECODEWEB_VIBE_MODE: 'headless',
    // plateforme WhatsApp (webhook)
    WHATSAPP_ACCESS_TOKEN: 'wa-token-s5b',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_VERIFY_TOKEN: WA_VERIFY,
    WHATSAPP_WEBHOOK_SECRET: WA_PATH_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${waMockPort}`,
    ...extra,
  };
}

function envA() {
  // pairing OFF (hors sujet ici) + app secret pour la vérification HMAC (M7/S8)
  return makeEnv(baseA, waMockA.address().port, {
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_WHATSAPP_APP_SECRET: WA_APP_SECRET,
  });
}

function envB() {
  // pairing ON (config par défaut : pairingRequired=true, allowAllUsers=false, dmOnly=true),
  // PAS d'app secret → pas de signature HMAC requise (juste le secret de path)
  return makeEnv(baseB, waMockB.srv.address().port, {});
}

function mkBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  return base;
}

async function bootServerOnce(env, base, port) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  child.stdout.on('data', (d) => w.write(d));
  child.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (child.exitCode !== null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur mort au démarrage (exit ' + child.exitCode + ') — voir ' + logFile);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // ownership : /api/meta avec NOTRE token ne répond 200 que sur NOTRE serveur
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return child;
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('boot timeout port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

const usedPorts = new Set();
async function bootServerRetry(env, base) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // contrat §49.1 : 17000–17499 avec retry
    if (usedPorts.has(port)) continue;
    try {
      const child = await bootServerOnce(env, base, port);
      usedPorts.add(port);
      return { child, port };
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
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

/**
 * Requête HTTP au socket brut (node:net) : on contrôle exactement ce qui est envoyé.
 * declaredLength est le Content-Length annoncé ; on n'envoie que `chunk` (début du corps)
 * puis on attend la réponse complète → prouve que le serveur répond AVANT la fin de l'envoi.
 */
function rawRequest(port, { method = 'POST', path: p, headers = {}, declared, chunk = null, timeoutMs = 3000 }) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = Buffer.alloc(0);
    let settled = false;
    const t0 = Date.now();
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      const raw = data.toString('utf8');
      const idx = raw.indexOf('\r\n\r\n');
      const head = idx >= 0 ? raw.slice(0, idx) : raw;
      const bodyPart = idx >= 0 ? raw.slice(idx + 4) : '';
      const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(head) || [])[1] || 0);
      const headerLines = head.split('\r\n').slice(1);
      const hdrs = {};
      for (const l of headerLines) {
        const i = l.indexOf(':');
        if (i > 0) hdrs[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      const clen = Number(hdrs['content-length'] || -1);
      const complete = status > 0 && idx >= 0 && (clen < 0 || Buffer.byteLength(bodyPart) >= clen);
      const headBytes = Buffer.byteLength(head + '\r\n\r\n');
      resolve({
        status,
        headers: hdrs,
        body: bodyPart,
        raw,
        ms: Date.now() - t0,
        sentBytes: headBytes + (chunk ? chunk.length : 0),
        declared,
        complete,
        timedOut,
      });
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    sock.on('connect', () => {
      const lines = [
        `${method} ${p} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Content-Type: application/json',
        `Content-Length: ${declared}`,
        'Connection: close',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
      if (chunk) sock.write(chunk);
    });
    sock.on('data', (c) => {
      data = Buffer.concat([data, c]);
      // réponse complète reçue → on peut arrêter de lire (le reste du corps n'est JAMAIS envoyé)
      const idx = data.toString('latin1').indexOf('\r\n\r\n');
      if (idx >= 0) {
        const head = data.toString('latin1').slice(0, idx);
        const m = /content-length:\s*(\d+)/i.exec(head);
        if (m && data.length >= idx + 4 + Number(m[1])) finish(false);
      }
    });
    sock.on('close', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

const hmac = (secret, buf) => 'sha256=' + crypto.createHmac('sha256', secret).update(buf).digest('hex');

async function postWa(port, secret, rawBody, sig) {
  const r = await fetch(`http://127.0.0.1:${port}/api/gateway/whatsapp/webhook/${secret}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(sig ? { 'X-Hub-Signature-256': sig } : {}) },
    body: rawBody,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

// Payload webhook WhatsApp pour un expéditeur donné (DM wa_id ou JID de groupe @g.us)
function waPayload(from, text) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WID1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: String(from).replace(/@g\.us$/, ''), profile: { name: 'Test S5b' } }],
              messages: [{ from, id: 'wamid.' + crypto.randomUUID().slice(0, 8), type: 'text', text: { body: text } }],
            },
          },
        ],
      },
    ],
  });
}

// Payload BRUT avec « é » (non échappé) et « \/ » (échappé par Meta) — seule une signature sur
// le brut passe (S8) ; repris de fix-S5.test.js.
const WA_RAW_PAYLOAD =
  '{"object":"whatsapp_business_account","entry":[{"id":"WID1","changes":[{"field":"messages","value":' +
  '{"messaging_product":"whatsapp","contacts":[{"wa_id":"' + WA_USER + '","profile":{"name":"Élodie\\/B"}}],' +
  '"messages":[{"from":"' + WA_USER + '","id":"wamid.s5b","type":"text","text":{"body":"héllo é \\/ slash"}}]}}]}]}';

/* ================= Boot (test.before) : deux serveurs ================= */

test.before(async () => {
  baseA = mkBase('vcw-fixS5b-A-');
  baseB = mkBase('vcw-fixS5b-B-');
  waMockA = await startWaMock();
  waMockB = await startWaMockRecording();
  const a = await bootServerRetry(envA(), baseA);
  srvA = a.child;
  PORT_A = a.port;
  const b = await bootServerRetry(envB(), baseB);
  srvB = b.child;
  PORT_B = b.port;
});

test.after(() => {
  try { srvA.kill('SIGKILL'); } catch { /* ignore */ }
  try { srvB.kill('SIGKILL'); } catch { /* ignore */ }
  try { waMockA.close(); } catch { /* ignore */ }
  try { waMockB.srv.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(baseA, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(baseB, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservés:', baseA, baseB);
  }
});

/* ================= S5b — mauvais secret de path → 403 AVANT lecture du corps ================= */

test('S5b — POST webhook mauvais secret + Content-Length 1 Mio déclaré, 64 Ko envoyés → 403 reçu sans attendre la fin du corps (timeout 3 s)', async () => {
  const DECLARED = 1024 * 1024; // 1 Mio annoncés
  const chunk = Buffer.alloc(64 * 1024, 0x41); // on n'envoie que le début
  const r = await rawRequest(PORT_A, {
    method: 'POST',
    path: '/api/gateway/whatsapp/webhook/mauvais-secret-s5b',
    declared: DECLARED,
    chunk,
    timeoutMs: 3000,
  });
  assert.equal(r.status, 403, `attendu 403 (preBody avant corps), reçu ${r.status} — raw: ${r.raw.slice(0, 200)}`);
  assert.ok(r.complete, 'réponse HTTP complète reçue (headers + body)');
  assert.ok(!r.timedOut, 'la réponse est arrivée SANS attendre la fin de l\'envoi (timeout 3 s non atteint)');
  assert.match(r.body, /forbidden/);
  assert.ok(r.sentBytes < DECLARED, `réponse reçue alors que seulement ${r.sentBytes} octets envoyés sur ${DECLARED} annoncés — le corps n'a pas été lu`);
  assert.ok(r.ms < 3000, `réponse en ${r.ms} ms (< 3 s) : le corps de 1 Mio n'a pas été attendu`);
  // audit : le refus preBody (secret de path) est audité, sans lire le corps
  const audit = fs.readFileSync(path.join(baseA, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('preBody'), 'refus preBody audité (action preBody)');
  assert.ok(audit.includes('forbidden'), 'raison forbidden auditée');
  assert.ok(!audit.includes(WA_APP_SECRET), 'l\'app secret n\'est jamais audité');
});

/* ================= S5b — bon secret + corps > 256 Ko → 413 (après les checks preBody) ================= */

test('S5b — POST webhook bon secret + Content-Length 300 Ko déclaré (> maxBody 256 KiB) → 413 sans lire le corps', async () => {
  const api = apiFn(PORT_A);
  // active la plateforme whatsapp (sinon le gate preBody répond 404 B5 avant le plafond)
  const tg = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(tg.status, 200, tg.text);

  const DECLARED = 300 * 1024; // > WA_WEBHOOK_MAX_BODY (256 KiB)
  const chunk = Buffer.alloc(64 * 1024, 0x42);
  const r = await rawRequest(PORT_A, {
    method: 'POST',
    path: `/api/gateway/whatsapp/webhook/${WA_PATH_SECRET}`,
    declared: DECLARED,
    chunk,
    timeoutMs: 3000,
  });
  assert.equal(r.status, 413, `attendu 413 (plafond 256 KiB après preBody), reçu ${r.status} — raw: ${r.raw.slice(0, 200)}`);
  assert.ok(r.complete && !r.timedOut, 'réponse 413 complète reçue avant la fin de l\'envoi');
  assert.match(r.body, /too_large/);
  assert.ok(r.sentBytes < DECLARED, 'le corps n\'a pas été entièrement envoyé/lu');
});

test('S5b — bon secret + petit corps + app secret défini MAIS signature absente → 403 bad_signature (le corps EST lu ici : la signature en a besoin)', async () => {
  const api = apiFn(PORT_A);
  const tg = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(tg.status, 200, tg.text);
  // petit corps, bon secret de path, pas de X-Hub-Signature-256 → le gate preBody PASSE
  // (corps lu, plafond OK) puis le handler refuse 403 (fail-closed M7)
  const r = await postWa(PORT_A, WA_PATH_SECRET, WA_RAW_PAYLOAD, null);
  assert.equal(r.status, 403, `attendu 403 bad_signature, reçu ${r.status} ${r.text}`);
  assert.equal(r.json.error, 'forbidden');
  const audit = fs.readFileSync(path.join(baseA, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('bad_signature'), 'signature manquante auditée');
});

/* ================= S5b + S8 — webhook valide signé → 200 ================= */

test('S5b — POST webhook bon secret + signature HMAC valide sur le corps BRUT (é + \\/) → 200, message traité', async () => {
  const api = apiFn(PORT_A);
  const tg = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(tg.status, 200, tg.text);
  assert.ok(WA_RAW_PAYLOAD.includes('é') && WA_RAW_PAYLOAD.includes('\\/'), 'payload brut avec é et \\/');

  const sigRaw = hmac(WA_APP_SECRET, Buffer.from(WA_RAW_PAYLOAD, 'utf8'));
  const ok = await postWa(PORT_A, WA_PATH_SECRET, WA_RAW_PAYLOAD, sigRaw);
  assert.equal(ok.status, 200, `signature sur le brut → 200 attendu, reçu ${ok.status} ${ok.text}`);
  assert.equal(ok.json.processed, 1);

  // le message a bien été traité (room mappée) — pairing OFF sur ce serveur
  const chats = await api('GET', '/api/gateway/whatsapp/chats');
  assert.ok(chats.json.chats.some((c) => c.chatId === WA_USER), 'contact whatsapp mappé après le POST signé');
});

/* ================= N5 — groupe WhatsApp « @g.us » : isPrivate=false → silence dmOnly, aucun run ================= */

test('N5 — groupe @g.us entrant non approuvé + dmOnly → SILENCE (pas d\'ack au groupe), pending enregistré, AUCUN run', async () => {
  const api = apiFn(PORT_B);
  // active la plateforme whatsapp (sinon 404 B5)
  const tg = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(tg.status, 200, tg.text);

  // POST webhook du GROUPE (from = JID @g.us) — bon secret de path, pas d'app secret sur ce serveur
  const groupPayload = waPayload(GROUP_JID, 'salut le groupe');
  const r = await postWa(PORT_B, WA_PATH_SECRET, groupPayload, null);
  assert.equal(r.status, 200, `webhook accepté (200 pour Meta), reçu ${r.status} ${r.text}`);
  assert.equal(r.json.processed, 1, 'le message du groupe est compté par le webhook');

  // SILENCE : aucun ack envoyé au groupe (dmOnly + isPrivate=false) → le mock Graph n'a RIEN reçu
  assert.equal(waMockB.sends.length, 0, `aucun envoi vers le groupe attendu (dmOnly silence), reçu ${JSON.stringify(waMockB.sends.map((s) => s.path))}`);

  // le pending est bien enregistré (visible de l'admin)
  const pairing = await api('GET', '/api/pairing');
  assert.equal(pairing.status, 200, pairing.text);
  assert.ok(
    pairing.json.pending.some((p) => p.platform === 'whatsapp' && p.chatId === GROUP_JID),
    `pending attendu pour ${GROUP_JID} — reçu ${JSON.stringify(pairing.json.pending.map((p) => p.chatId))}`
  );
  // AUCUN run : aucune session créée (pas de ensureRoom pour un chat non approuvé)
  const sessions = await api('GET', '/api/sessions');
  assert.equal(sessions.status, 200, sessions.text);
  assert.equal(sessions.json.sessions.length, 0, `aucune session/run pour le groupe non approuvé — reçu ${sessions.json.sessions.length}`);

  // audit : pending audité (jamais de contenu)
  const audit = fs.readFileSync(path.join(baseB, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('gateway.pairing.pending'), 'pending audité');
});

test('N5 — contrôle : DM whatsapp non approuvé + dmOnly → acquittement ENVOYÉ au DM (pas de silence), toujours aucun run', async () => {
  const api = apiFn(PORT_B);
  const tg = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(tg.status, 200, tg.text);

  const dmPayload = waPayload(WA_USER, 'salut dm');
  const r = await postWa(PORT_B, WA_PATH_SECRET, dmPayload, null);
  assert.equal(r.status, 200, `webhook DM accepté, reçu ${r.status} ${r.text}`);
  assert.equal(r.json.processed, 1);

  // le DM (isPrivate=true) reçoit l'ack « en attente d'approbation » — le silence du test
  // précédent vient bien de isPrivate=false (@g.us), pas d'un chemin d'envoi cassé
  assert.equal(waMockB.sends.length, 1, `exactement 1 envoi attendu (l'ack au DM), reçu ${waMockB.sends.length}`);
  const send = waMockB.sends[0];
  assert.equal(send.method, 'POST');
  assert.ok(send.path.includes('/1234567890/messages'), `envoi vers l'API messages — path ${send.path}`);
  assert.equal(send.body && send.body.to, WA_USER, 'ack envoyé au wa_id du DM');
  assert.ok(String((send.body && send.body.text && send.body.text.body) || '').includes('approbation'), 'ack = message d\'attente d\'approbation');

  // toujours aucun run pour un chat non approuvé
  const sessions = await api('GET', '/api/sessions');
  assert.equal(sessions.json.sessions.length, 0, 'aucun run pour le DM non approuvé non plus');

  // les deux chats sont en pending
  const pairing = await api('GET', '/api/pairing');
  const ids = pairing.json.pending.map((p) => p.chatId);
  assert.ok(ids.includes(GROUP_JID) && ids.includes(WA_USER), `pending groupe + DM — reçu ${JSON.stringify(ids)}`);
});
