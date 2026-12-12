// tests/fix-S5.test.js — correctif F5 (failles S5 + S8, audit 2026-12-12 §1/§5) :
//
// S5 — le corps des requêtes n'est plus lu AVANT l'authentification (DoS mémoire pré-auth) :
//   - src/core/httpd.js handle() : pour toute route NON publique (opts.public à l'enregistrement,
//     ou handler.routeOpts posé par wrap() de mcp.js), auth (cookie vcw_session ou Bearer, via
//     l'option `auth` de createApp) + X-Requested-With: vibecodeweb sur les mutantes sont
//     vérifiés AVANT parseJsonBody/readBody. Le corps non lu est drainé (req.resume, jamais
//     bufferisé) : la réponse 401/403 part immédiatement, même si le client n'a envoyé que le
//     début d'un gros corps (test au socket brut : POST 10 Mio déclaré, 64 KiB envoyés → 401 reçu).
//   - les plafonds maxBody par route (413) restent en place mais ne s'appliquent qu'APRÈS auth.
//   - routes publiques : UNIQUEMENT /api/health + /api/login (server.js) et le webhook WhatsApp
//     GET/POST /api/gateway/whatsapp/webhook/:secret (gateway.js, { public: true }) — protégées
//     autrement (secret de path + HMAC ; rate-limit login + X-Requested-With pour login).
// S8 — signature WhatsApp calculée sur le corps BRUT :
//   - httpd.js parseJsonBody pose req.rawBody (Buffer) AVANT JSON.parse pour toutes les lectures
//     de corps ; gateway.js verifyHubSignature calcule le HMAC sur req.rawBody (Meta échappe
//     « é » et « \/ » : la re-sérialisation ne redonne pas les octets signés). Fail-closed :
//     app secret défini + rawBody absent → 403.
//
// Méthode : vrai serveur booté en process fils (faux binaire vibe — AUCUN vrai run), mock de
// l'API Graph WhatsApp, sockets bruts (node:net) pour prouver que la réponse part avant la fin
// de l'envoi. Ports aléatoires 17000–17499 avec retry (contrat §49.1). Répertoires temporaires.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S5.test.js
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
const WA_PATH_SECRET = 'wa-path-secret-s5';
const WA_VERIFY = 'wa-verify-s5';
const WA_APP_SECRET = 'app-secret-s5-never-logged';
const WA_USER = '33612345678';

let base; // répertoire temporaire racine
let srv; // process fils server.js
let waMock; // mock de l'API Graph WhatsApp
let PORT;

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

function makeEnv(extra = {}) {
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
    VIBECODEWEB_PAIRING: '0', // barrière pairing off : le test S5/S8 ne porte pas sur le gate
    VIBECODEWEB_VIBE_BIN: writeFakeVibe(base),
    VIBECODEWEB_VIBE_MODE: 'headless',
    // plateforme WhatsApp (webhook) + app secret pour la vérification HMAC (M7/S8)
    WHATSAPP_ACCESS_TOKEN: 'wa-token-s5',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_VERIFY_TOKEN: WA_VERIFY,
    WHATSAPP_WEBHOOK_SECRET: WA_PATH_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${waMock.address().port}`,
    VIBECODEWEB_WHATSAPP_APP_SECRET: WA_APP_SECRET,
    ...extra,
  };
}

async function bootServerOnce(env, port) {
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

async function bootServerRetry(env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // contrat §49.1 : 17000–17499 avec retry
    try {
      const child = await bootServerOnce(env, port);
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
 * Retourne { status, headers, body, raw, ms, sentBytes, declared, complete, timedOut }.
 */
function rawRequest(port, { method = 'POST', path: p, headers = {}, declared, chunk = null, timeoutMs = 8000 }) {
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

/* ================= Boot unique (test.before) ================= */

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fixS5-'));
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  waMock = await startWaMock();
  const { child, port } = await bootServerRetry(makeEnv());
  srv = child;
  PORT = port;
});

test.after(() => {
  try { srv.kill('SIGKILL'); } catch { /* ignore */ }
  try { waMock.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ================= S5 — 401/403 AVANT lecture du corps (socket brut, envoi partiel) ================= */

test('S5 — POST 10 Mio non authentifié sur /api/sessions/x/messages → 401 reçu APRÈS 64 KiB seulement (pas de lecture du corps)', async () => {
  const DECLARED = 10 * 1024 * 1024; // 10 Mio annoncés
  const chunk = Buffer.alloc(64 * 1024, 0x41); // on n'envoie que le début
  const r = await rawRequest(PORT, {
    method: 'POST',
    path: '/api/sessions/x/messages',
    declared: DECLARED,
    chunk,
    timeoutMs: 6000,
  });
  assert.equal(r.status, 401, `attendu 401, reçu ${r.status} — raw: ${r.raw.slice(0, 200)}`);
  assert.ok(r.complete, 'réponse HTTP complète reçue (headers + body)');
  assert.ok(!r.timedOut, 'la réponse est arrivée sans attendre la fin de l\'envoi');
  assert.match(r.body, /unauthorized/);
  assert.ok(r.sentBytes < DECLARED, `réponse reçue alors que seulement ${r.sentBytes} octets envoyés sur ${DECLARED} annoncés`);
  assert.ok(r.ms < 5000, `réponse en ${r.ms} ms (< 5 s) : le corps n'a pas été attendu`);
  // audit : le 401 pré-auth est audité
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('unauthorized'), '401 audité');
});

test('S5 — POST 10 Mio authentifié MAIS sans X-Requested-With → 403 avant lecture du corps', async () => {
  const DECLARED = 10 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, 0x42);
  const r = await rawRequest(PORT, {
    method: 'POST',
    path: '/api/sessions/x/messages',
    declared: DECLARED,
    chunk,
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeoutMs: 6000,
  });
  assert.equal(r.status, 403, `attendu 403 (CSRF avant corps), reçu ${r.status}`);
  assert.ok(r.complete && !r.timedOut, 'réponse complète reçue avant la fin de l\'envoi');
  assert.match(r.body, /X-Requested-With/);
  assert.ok(r.sentBytes < DECLARED);
});

test('S5 — GET /api/sessions sans auth → 401 (fetch)', async () => {
  const api = apiFn(PORT);
  const r = await api('GET', '/api/sessions', undefined, { auth: false });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'unauthorized');
});

/* ================= S5 — plafonds maxBody par route, appliqués APRÈS auth (413) ================= */

test('S5 — plafond de la route messages (84 Mio) : 85 Mio déclarés + auth + XW → 413 (sans lire le corps)', async () => {
  const DECLARED = 85 * 1024 * 1024; // > MAX_BODY_MESSAGES (84 Mio)
  const chunk = Buffer.alloc(64 * 1024, 0x43);
  const r = await rawRequest(PORT, {
    method: 'POST',
    path: '/api/sessions/x/messages',
    declared: DECLARED,
    chunk,
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-Requested-With': 'vibecodeweb' },
    timeoutMs: 6000,
  });
  assert.equal(r.status, 413, `attendu 413 (plafond route après auth), reçu ${r.status}`);
  assert.ok(r.complete, 'réponse 413 complète reçue sans attendre le corps');
  assert.match(r.body, /too_large/);
});

test('S5 — même gros corps NON authentifié → 401 (pas 413) : l\'auth passe avant le plafond (preuve déterministe « corps jamais lu »)', async () => {
  // PUT /api/settings : plafond par défaut 1 MiB. Preuve déterministe SANS aucune mesure de
  // durée au mur (pas d'assertion temporelle) : au socket brut on annonce Content-Length:
  // 2 Mio (> plafond) mais on n'envoie QUE 64 Kio, puis on lit la réponse avec un timeout
  // explicite. Recevoir une réponse 401 COMPLÈTE alors que seuls 64 Kio sur 2 Mio annoncés
  // ont été envoyés prouve que le serveur a répondu AVANT de lire le corps — le corps n'a
  // jamais été lu (ni bufferisé) avant la 401, et le plafond 413 n'a pas été appliqué avant
  // l'auth. Un fetch/undici qui enverrait les 2 Mio en entier dépendrait de la course
  // client/serveur (RST quand le serveur ferme après la réponse) → flaky sous charge.
  const DECLARED = 2 * 1024 * 1024; // 2 Mio annoncés > plafond 1 Mio de la route
  const chunk = Buffer.alloc(64 * 1024, 0x6d); // « m » : début du corps, le reste n'est JAMAIS envoyé
  const noAuth = await rawRequest(PORT, {
    method: 'PUT',
    path: '/api/settings',
    declared: DECLARED,
    chunk,
    timeoutMs: 20000, // timeout explicite et généreux — on ne mesure jamais le temps au mur
  });
  assert.ok(!noAuth.timedOut, 'réponse reçue avant le timeout explicite : le corps n\'a pas été attendu');
  assert.ok(noAuth.complete, 'réponse 401 complète (headers + body) reçue');
  assert.equal(noAuth.status, 401, `non authentifié → 401 (pas 413), reçu ${noAuth.status} — raw: ${noAuth.raw.slice(0, 200)}`);
  assert.match(noAuth.body, /unauthorized/);
  assert.ok(
    noAuth.sentBytes < DECLARED,
    `seulement ${noAuth.sentBytes} octets envoyés sur ${DECLARED} annoncés : le corps n'a jamais été lu avant la 401`
  );

  // même gros corps authentifié (+ X-Requested-With) : le plafond s'applique ALORS → 413,
  // même preuve par socket brut (réponse complète reçue sans attendre la fin de l'envoi)
  const authed = await rawRequest(PORT, {
    method: 'PUT',
    path: '/api/settings',
    declared: DECLARED,
    chunk,
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-Requested-With': 'vibecodeweb' },
    timeoutMs: 20000,
  });
  assert.ok(!authed.timedOut && authed.complete, 'réponse 413 complète reçue sans attendre le corps');
  assert.equal(authed.status, 413, `authentifié + corps > 1 Mio → 413, reçu ${authed.status}`);
  assert.match(authed.body, /too_large/);
  assert.ok(authed.sentBytes < DECLARED, '413 répondu avant lecture complète du corps (plafond après auth)');

  // authentifié + corps valide SOUS le plafond (petit corps, envoi complet) → 200
  const api = apiFn(PORT);
  const ok = await api('PUT', '/api/settings', { defaultAgent: '' });
  assert.equal(ok.status, 200, ok.text);
});

test('S5 — corps valide authentifié sous le plafond → 201/202 (création session + message)', async () => {
  const api = apiFn(PORT);
  const home = fs.realpathSync(path.join(base, 'home'));
  const created = await api('POST', '/api/sessions', { workdir: home });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  const msg = await api('POST', `/api/sessions/${sid}/messages`, { text: 'hello s5' });
  assert.equal(msg.status, 202, msg.text);
  assert.ok(msg.json.runId);
});

/* ================= S8 — webhook WhatsApp : public + HMAC sur le corps brut ================= */

// Payload BRUT contenant « é » (non échappé) et « \/ » (échappé par Meta) : JSON.parse →
// re-sérialisation ≠ octets d'origine, donc seule une signature sur le brut passe (S8).
const WA_RAW_PAYLOAD =
  '{"object":"whatsapp_business_account","entry":[{"id":"WID1","changes":[{"field":"messages","value":' +
  '{"messaging_product":"whatsapp","contacts":[{"wa_id":"' + WA_USER + '","profile":{"name":"Élodie\\/B"}}],' +
  '"messages":[{"from":"' + WA_USER + '","id":"wamid.s5","type":"text","text":{"body":"héllo é \\/ slash"}}]}}]}]}';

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

test('S8 — webhook WhatsApp : handshake GET public 200, POST mauvais secret 403, signatures sur le BRUT', async () => {
  const api = apiFn(PORT);
  assert.ok(WA_RAW_PAYLOAD.includes('é') && WA_RAW_PAYLOAD.includes('\\/'), 'le payload brut contient é et \\/');

  // active la plateforme whatsapp (sinon 404 B5)
  const tg = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(tg.status, 200, tg.text);

  // (a) handshake GET — route PUBLIQUE : pas d'auth, pas de X-Requested-With → 200 + challenge
  const hs = await fetch(
    `http://127.0.0.1:${PORT}/api/gateway/whatsapp/webhook/${WA_PATH_SECRET}?hub.mode=subscribe&hub.verify_token=${WA_VERIFY}&hub.challenge=chal-s5`
  );
  assert.equal(hs.status, 200, 'handshake GET public → 200');
  assert.equal(await hs.text(), 'chal-s5');
  // mauvais secret de path → 403 ; mauvais verify_token → 403
  const hsBad = await fetch(
    `http://127.0.0.1:${PORT}/api/gateway/whatsapp/webhook/mauvais?hub.mode=subscribe&hub.verify_token=${WA_VERIFY}&hub.challenge=x`
  );
  assert.equal(hsBad.status, 403);
  const hsBadVt = await fetch(
    `http://127.0.0.1:${PORT}/api/gateway/whatsapp/webhook/${WA_PATH_SECRET}?hub.mode=subscribe&hub.verify_token=mauvais&hub.challenge=x`
  );
  assert.equal(hsBadVt.status, 403);

  // (b) POST sans bon secret de path → 403
  assert.equal((await postWa(PORT, 'mauvais', WA_RAW_PAYLOAD, hmac(WA_APP_SECRET, Buffer.from(WA_RAW_PAYLOAD, 'utf8')))).status, 403);

  // (c) POST bon secret + app secret défini mais PAS de signature → 403 (fail-closed)
  assert.equal((await postWa(PORT, WA_PATH_SECRET, WA_RAW_PAYLOAD, null)).status, 403);
  // signature présente mais invalide (64 hex bidon) → 403
  assert.equal((await postWa(PORT, WA_PATH_SECRET, WA_RAW_PAYLOAD, 'sha256=' + 'ab'.repeat(32))).status, 403);

  // (d) S8 — signature HMAC valide sur le corps BRUT (é + \/) → 200, message traité
  const sigRaw = hmac(WA_APP_SECRET, Buffer.from(WA_RAW_PAYLOAD, 'utf8'));
  const ok = await postWa(PORT, WA_PATH_SECRET, WA_RAW_PAYLOAD, sigRaw);
  assert.equal(ok.status, 200, `signature sur le brut → 200 attendu, reçu ${ok.status} ${ok.text}`);
  assert.equal(ok.json.processed, 1);

  // (e) signature calculée sur le JSON RE-SÉRIALISÉ (l'ancien comportement) → 403 :
  // JSON.stringify(JSON.parse(raw)) ne redonne pas « \/ » → octets différents du brut signé
  const reserialized = JSON.stringify(JSON.parse(WA_RAW_PAYLOAD));
  assert.notEqual(reserialized, WA_RAW_PAYLOAD, 'le re-sérialisé diffère bien du brut (à cause de \\/)');
  const sigRe = hmac(WA_APP_SECRET, Buffer.from(reserialized, 'utf8'));
  assert.notEqual(sigRe, sigRaw);
  const ko = await postWa(PORT, WA_PATH_SECRET, WA_RAW_PAYLOAD, sigRe);
  assert.equal(ko.status, 403, 'signature sur le re-sérialisé → 403 (le serveur signe le brut)');

  // audit : bad_signature audité, l'app secret JAMAIS loggué
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('bad_signature'), 'signature invalide auditée');
  assert.ok(!audit.includes(WA_APP_SECRET), 'l\'app secret n\'est jamais audité');

  // le message a bien été traité (room mappée) — le run part vers le mock Graph
  const chats = await api('GET', '/api/gateway/whatsapp/chats');
  assert.ok(chats.json.chats.some((c) => c.chatId === WA_USER), 'contact whatsapp mappé après le POST signé');
});

/* ================= F5 — login + health restent publics ================= */

test('F5 — /api/health et /api/login restent publics (login : X-Requested-With toujours exigé)', async () => {
  const api = apiFn(PORT);
  const h = await fetch(`http://127.0.0.1:${PORT}/api/health`);
  assert.equal(h.status, 200);
  assert.deepEqual(await h.json(), { ok: true });

  // login public mais mutante → X-Requested-With requis (403 sinon)
  const noXw = await api('POST', '/api/login', { token: TOKEN }, { auth: false, xw: false });
  assert.equal(noXw.status, 403);
  // mauvais token → 401
  const bad = await api('POST', '/api/login', { token: 'mauvais-token' }, { auth: false });
  assert.equal(bad.status, 401);
  // bon token → 200 + cookie de session
  const ok = await api('POST', '/api/login', { token: TOKEN }, { auth: false });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true });
  // le cookie posé fonctionne pour l'API (auth cookie acceptée par le core, avant le corps)
  const r = await fetch(`http://127.0.0.1:${PORT}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vibecodeweb' },
    body: JSON.stringify({ token: TOKEN }),
  });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('vcw_session='), 'cookie vcw_session posé');
  const metaCookie = await fetch(`http://127.0.0.1:${PORT}/api/meta`, { headers: { Cookie: cookie } });
  assert.equal(metaCookie.status, 200, 'auth cookie acceptée par le core');
});

/* ================= F5 — non-régression : les routes existantes répondent comme avant ================= */

test('F5 — routes existantes : 200 avec auth, 401 sans auth (auth avant corps partout sauf public)', async () => {
  const api = apiFn(PORT);
  const getRoutes = [
    '/api/meta',
    '/api/sessions',
    '/api/settings',
    '/api/audit',
    '/api/mcp',
    '/api/gateway/status',
    '/api/pairing',
    '/api/kanban',
    '/api/cron',
    '/api/profiles',
    '/api/skills',
    '/api/tools',
    '/api/teams',
    '/api/analytics/summary',
    '/api/mistral/status',
  ];
  for (const p of getRoutes) {
    const withAuth = await api('GET', p);
    assert.equal(withAuth.status, 200, `GET ${p} avec auth → 200 attendu, reçu ${withAuth.status} ${withAuth.text.slice(0, 120)}`);
    const noAuth = await api('GET', p, undefined, { auth: false });
    assert.equal(noAuth.status, 401, `GET ${p} sans auth → 401 attendu, reçu ${noAuth.status}`);
  }
  // mutantes : 401 sans auth (avant corps), 403 sans X-Requested-With (avant corps)
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 } }, { auth: false })).status, 401);
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 } }, { xw: false })).status, 403);
  assert.equal((await api('DELETE', '/api/sessions/inexistant', undefined, { auth: false })).status, 401);
});
