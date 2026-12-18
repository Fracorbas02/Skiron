// src/features/push.js — bloc B3 (CONTRACT-FEATURES.md) : notifications push web (Web Push).
//
// Objectif : rendre l'UI installable (PWA : manifest + service worker, livrés dans public/) et
// permettre l'envoi de notifications push navigateur via les services push (RFC 8291 + RFC 8292),
// implémentés ICI en stdlib pure (node:crypto : ECDH P-256 + HKDF-SHA-256 + AES-128-GCM) —
// zéro dépendance npm, pas de fallback SSE/poll : le Web Push standard est livrable en stdlib.
//
// Routes (kit de src/features/mcp.js : wrap → auth + X-Requested-With + audit automatiques) :
//   GET    /api/push/config     → { ok, enabled, publicKey } (clé publique VAPID, non secrète)
//   POST   /api/push/subscribe  { endpoint, keys:{ p256dh, auth } } → 201 { ok, id } (200 si maj)
//   DELETE /api/push/subscribe  { endpoint } → { ok:true } (404 si inconnu)
//   POST   /api/push/send       { sessionId, endpoint? } → { ok, sent, gone, failed, results }
//                           (route admin de test : tous les utilisateurs authentifiés sont admin,
//                            l'auth du serveur est un jeton unique opérateur)
//
// Sécurité :
//   - auth AVANT lecture du corps (core S5) + re-vérification dans wrap (défense en profondeur) ;
//   - rate-limit par IP sur subscribe (10/min) et send (20/min) → 429 ;
//   - SSRF (CWE-918) : endpoint https uniquement, IP littérale interne refusée (netguard
//     isBlockedIp) AVANT la requête, résolution DNS via netguard safeLookup (option `lookup`).
//     EXCEPTION opt-in documentée : VIBECODEWEB_PUSH_ALLOW_LOOPBACK=1 autorise les endpoints
//     http://127.0.0.1 / http://[::1] / http://localhost (littéraux loopback, SANS résolution
//     DNS) — réservé aux tests d'intégration avec un mock local, DÉSACTIVÉ par défaut. Même
//     esprit que les VIBECODEWEB_*_API_BASE de gateway.js (mocks 127.0.0.1 en test).
//   - payload push = titre générique + id de session UNIQUEMENT, jamais de contenu de message ;
//   - secrets (clé privée VAPID) lus depuis l'environnement, jamais loggés, jamais dans une
//     réponse ; l'endpoint (qui contient un jeton d'inscription) n'apparaît ni dans les logs,
//     ni dans l'audit, ni dans les réponses : seul son empreinte sha256 (id) y figure ;
//   - persistance data/push-subscriptions.json en 0600, écriture atomique tmp+rename, umask 077
//     (posé par server.js au boot) ; mutations sérialisées par une file de promesses ;
//   - 404/410 du service push → abonnement supprimé (il n'est plus valide).
//
// Variables d'environnement :
//   VAPID_PUBLIC_KEY   base64url du point P-256 non compressé (65 octets, 0x04 || X || Y)
//   VAPID_PRIVATE_KEY  base64url du scalaire privé (32 octets)
//   VAPID_SUBJECT      contact opérateur : mailto:… ou https://… (RFC 8292)
//   VIBECODEWEB_PUSH_ALLOW_LOOPBACK=1  (défaut absent) exception loopback http pour les tests
// Générer une paire de clés : import { generateVapidKeys } from './src/features/push.js' (voir
// docs/FEATURE-pwa-push.md pour la commande prête à l'emploi).
//
// Hors périmètre signalé : src/core/httpd.js CONTENT_TYPES ne connaît pas « .webmanifest »
// (le manifeste est donc aussi livré sous public/manifest.json, servi en application/json) ;
// .env.example ne documente pas encore VAPID_* (fichier du bloc backend-core).

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { wrap, HttpError, RE_ID, sendJson, auditCall, dataDir } from './mcp.js';
import { isBlockedIp, safeLookup } from '../core/netguard.js';

/* ================= Constantes ================= */

const STORE_FILE = 'push-subscriptions.json';
const MAX_ENDPOINT_LEN = 2048;
const PUSH_TTL_SEC = 3600; // durée de vie du message chez le service push
const VAPID_EXP_SEC = 12 * 3600; // exp du JWT VAPID (RFC 8292 : ≤ 24 h)
const SEND_TIMEOUT_MS = 10_000;
const SUBSCRIBE_RATE = { windowMs: 60_000, max: 10 }; // par IP
const SEND_RATE = { windowMs: 60_000, max: 20 }; // par IP
const PUSH_TITLE = 'Skiron'; // titre générique — jamais de contenu dans le payload
const RS = 4096; // taille de record aes128gcm (RFC 8291)

/* ================= base64url strict ================= */

const RE_B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

export function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

// Décodage STRICT : Buffer.from(s, 'base64url') est tolérant (ignore les caractères invalides),
// on valide donc la forme AVANT (longueur plafonnée, alphabet base64url, padding optionnel).
export function b64urlDecode(s, maxLen = 256) {
  if (typeof s !== 'string' || !s || s.length > maxLen || !RE_B64URL.test(s)) return null;
  try {
    return Buffer.from(s, 'base64url');
  } catch {
    return null;
  }
}

/* ================= HKDF-SHA-256 (RFC 5869) ================= */

export function hkdfExtract(salt, ikm) {
  return crypto.createHmac('sha256', Buffer.from(salt)).update(Buffer.from(ikm)).digest();
}

export function hkdfExpand(prk, info, length) {
  const infoBuf = Buffer.from(info);
  const blocks = [];
  let prev = Buffer.alloc(0);
  for (let i = 1; blocks.length * 32 < length; i++) {
    prev = crypto.createHmac('sha256', Buffer.from(prk)).update(Buffer.concat([prev, infoBuf, Buffer.from([i])])).digest();
    blocks.push(prev);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

/* ================= Clés VAPID (RFC 8292) ================= */

// Génère une paire de clés VAPID (P-256) au format des variables d'environnement.
export function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64urlEncode(ecdh.getPublicKey(null, 'uncompressed')),
    privateKey: b64urlEncode(ecdh.getPrivateKey()),
  };
}

// Charge et VALIDE la configuration VAPID depuis l'environnement. Fail-closed : toute
// anomalie → { enabled:false, reason } (la raison ne contient jamais de matériel de clé).
export function loadVapidConfig(env = process.env) {
  const pubRaw = env.VAPID_PUBLIC_KEY;
  const privRaw = env.VAPID_PRIVATE_KEY;
  const subject = env.VAPID_SUBJECT;
  if (!pubRaw || !privRaw || !subject) {
    return { enabled: false, reason: 'VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT manquants' };
  }
  const publicKey = b64urlDecode(pubRaw, 200);
  const privateKey = b64urlDecode(privRaw, 100);
  if (!publicKey || publicKey.length !== 65 || publicKey[0] !== 0x04) {
    return { enabled: false, reason: 'VAPID_PUBLIC_KEY invalide (point P-256 non compressé de 65 octets attendu)' };
  }
  if (!privateKey || privateKey.length !== 32) {
    return { enabled: false, reason: 'VAPID_PRIVATE_KEY invalide (scalaire de 32 octets attendu)' };
  }
  if (typeof subject !== 'string' || !/^(mailto:\S+|https:\/\/\S+)$/.test(subject) || subject.length > 200) {
    return { enabled: false, reason: 'VAPID_SUBJECT invalide (mailto:… ou https://… attendu)' };
  }
  // Cohérence de la paire : la clé publique dérivée de la privée doit être identique.
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privateKey);
    if (!ecdh.getPublicKey(null, 'uncompressed').equals(publicKey)) {
      return { enabled: false, reason: 'paire de clés VAPID incohérente (publique ≠ dérivée de la privée)' };
    }
  } catch {
    return { enabled: false, reason: 'clé privée VAPID illisible (scalaire hors courbe)' };
  }
  let privateKeyObject;
  try {
    privateKeyObject = crypto.createPrivateKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: b64urlEncode(publicKey.subarray(1, 33)),
        y: b64urlEncode(publicKey.subarray(33, 65)),
        d: b64urlEncode(privateKey),
      },
    });
  } catch {
    return { enabled: false, reason: 'clé privée VAPID inutilisable (import JWK refusé)' };
  }
  return {
    enabled: true,
    publicKey,
    privateKey,
    privateKeyObject,
    subject,
    publicKeyB64: b64urlEncode(publicKey),
  };
}

// JWT VAPID (RFC 8292) : ES256, aud = origine de l'endpoint, exp ≤ 24 h, sub = contact.
// Signature au format JWS brut (R || S, 64 octets) via dsaEncoding 'ieee-p1363'.
export function buildVapidJwt({ aud, sub, privateKeyObject, nowSec = Math.floor(Date.now() / 1000), expSec = VAPID_EXP_SEC }) {
  if (!Number.isInteger(nowSec) || !Number.isInteger(expSec) || expSec <= 0 || expSec > 24 * 3600) {
    throw new Error('buildVapidJwt: expSec invalide (1..86400)');
  }
  const header = b64urlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8'));
  const payload = b64urlEncode(Buffer.from(JSON.stringify({ aud, exp: nowSec + expSec, sub }), 'utf8'));
  const input = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(input, 'utf8'), { key: privateKeyObject, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64urlEncode(sig)}`;
}

/* ================= Chiffrement du payload (RFC 8291, aes128gcm) ================= */

// Chiffre `payload` pour l'abonné (clé publique uaPublic 65 octets, secret auth 16 octets).
// Retourne le corps POST complet : salt(16) || rs(4) || idlen(1) || as_public(65) || record.
// Le record = AES-128-GCM(plaintext || 0x02) || tag(16) — 0x02 = délimiteur de dernier
// record (RFC 8188), sans padding additionnel.
export function encryptPushPayload(payload, { uaPublic, authSecret }) {
  if (!Buffer.isBuffer(uaPublic) || uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('encryptPushPayload: uaPublic invalide (point P-256 non compressé de 65 octets)');
  }
  if (!Buffer.isBuffer(authSecret) || authSecret.length !== 16) {
    throw new Error('encryptPushPayload: authSecret invalide (16 octets)');
  }
  const plain = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');

  // 1. ECDH éphémère côté serveur (as) avec la clé publique de l'agent utilisateur (ua).
  const as = crypto.createECDH('prime256v1');
  as.generateKeys();
  const asPublic = as.getPublicKey(null, 'uncompressed');
  const ecdhSecret = as.computeSecret(uaPublic);

  // 2. Chaîne HKDF de RFC 8291 §3.3.
  const prkKey = hkdfExtract(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);
  const salt = crypto.randomBytes(16);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  // 3. AES-128-GCM sur plaintext || 0x02 (délimiteur « dernier record »).
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.from([0x02])])), cipher.final()]);
  const tag = cipher.getAuthTag();

  // 4. En-tête aes128gcm : salt || rs || idlen || keyid (clé publique éphémère).
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RS, 16);
  header[20] = asPublic.length;
  asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext, tag]);
}

/* ================= Payload et requête push ================= */

// Payload = titre générique + id de session. JAMAIS de contenu de message (règle B3).
export function buildPushPayload({ sessionId }) {
  if (typeof sessionId !== 'string' || !RE_ID.test(sessionId)) {
    throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  return Buffer.from(JSON.stringify({ title: PUSH_TITLE, sessionId }), 'utf8');
}

// Construit la requête POST vers le service push : en-têtes VAPID + aes128gcm + corps chiffré.
export function buildPushRequest({ endpoint, p256dh, auth, payload, vapid, nowSec }) {
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'bad_request', 'endpoint invalide (URL)');
  }
  const jwt = buildVapidJwt({ aud: u.origin, sub: vapid.subject, privateKeyObject: vapid.privateKeyObject, nowSec });
  const body = encryptPushPayload(payload, { uaPublic: p256dh, authSecret: auth });
  return {
    url: endpoint,
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapid.publicKeyB64}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(PUSH_TTL_SEC),
      'Content-Length': String(body.length),
    },
    body,
  };
}

/* ================= Validation des endpoints et abonnements ================= */

function loopbackHostOf(u) {
  const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  return hostLit === '127.0.0.1' || hostLit === '::1' || hostLit === 'localhost';
}

// Valide un endpoint de service push. https exigé ; IP littérale interne refusée (netguard).
// Exception opt-in (VIBECODEWEB_PUSH_ALLOW_LOOPBACK=1,.tests) : http:// loopback littéral.
// Retourne la chaîne ORIGINALe (un endpoint est opaque : on ne le normalise pas).
export function validatePushEndpoint(raw, { allowLoopback = false } = {}) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_ENDPOINT_LEN) {
    throw new HttpError(400, 'bad_request', `endpoint invalide (chaîne de 1..${MAX_ENDPOINT_LEN} caractères)`);
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, 'bad_request', 'endpoint invalide (URL)');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'bad_request', 'endpoint invalide (identifiants dans l’URL interdits)');
  }
  if (!u.hostname) {
    throw new HttpError(400, 'bad_request', 'endpoint invalide (hôte manquant)');
  }
  const loopbackOk = allowLoopback && loopbackHostOf(u);
  if (u.protocol === 'http:' && !loopbackOk) {
    throw new HttpError(400, 'bad_request', 'endpoint invalide (schéma https requis)');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new HttpError(400, 'bad_request', 'endpoint invalide (schéma https requis)');
  }
  // IP littérale : Node ne passe PAS les littéraux par le lookup custom → contrôle direct ici.
  const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(hostLit) !== 0 && !loopbackOk && isBlockedIp(hostLit)) {
    throw new HttpError(400, 'bad_request', 'endpoint refusé (adresse interne non autorisée)');
  }
  return raw;
}

// Valide le corps de POST /api/push/subscribe → { endpoint, p256dh:Buffer, auth:Buffer }.
export function validateSubscriptionInput(body, { allowLoopback = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  const endpoint = validatePushEndpoint(body.endpoint, { allowLoopback });
  const keys = body.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    throw new HttpError(400, 'bad_request', 'keys requis ({ p256dh, auth })');
  }
  const p256dh = b64urlDecode(keys.p256dh, 200);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04) {
    throw new HttpError(400, 'bad_request', 'keys.p256dh invalide (point P-256 non compressé de 65 octets, base64url)');
  }
  const auth = b64urlDecode(keys.auth, 64);
  if (!auth || auth.length !== 16) {
    throw new HttpError(400, 'bad_request', 'keys.auth invalide (16 octets, base64url)');
  }
  return { endpoint, p256dh, auth };
}

// id d'abonnement = empreinte sha256 de l'endpoint (l'endpoint lui-même, qui porte un jeton
// d'inscription, n'apparaît jamais dans les logs, l'audit ou les réponses).
export function subscriptionIdFor(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint), 'utf8').digest('hex');
}

/* ================= Rate-limit par IP (fenêtre glissante) ================= */

export function createRateLimiter({ windowMs, max, now = () => Date.now() }) {
  const hits = new Map(); // clé -> timestamps dans la fenêtre
  return {
    check(key) {
      const t = now();
      const k = String(key || '-');
      const arr = (hits.get(k) || []).filter((x) => t - x < windowMs);
      if (arr.length >= max) {
        hits.set(k, arr);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((arr[0] + windowMs - t) / 1000)) };
      }
      arr.push(t);
      hits.set(k, arr);
      if (hits.size > 1000) {
        for (const [kk, vv] of hits) if (!vv.some((x) => t - x < windowMs)) hits.delete(kk);
      }
      return { ok: true, retryAfterSec: 0 };
    },
  };
}

/* ================= Envoi HTTP vers le service push (SSRF : netguard) ================= */

// POST du corps chiffré vers l'endpoint. Résout { ok, status, gone } — jamais de rejet :
// l'appelant décide (404/410 → abonnement supprimé). Aucun contenu d'URL dans les erreurs
// remontées (l'endpoint porte un jeton d'inscription).
export function postPushEndpoint(endpoint, { headers, body }, { allowLoopback = false, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(endpoint);
    } catch {
      resolve({ ok: false, status: 0, gone: false });
      return;
    }
    const loopbackOk = allowLoopback && loopbackHostOf(u);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopbackOk)) {
      resolve({ ok: false, status: 0, gone: false });
      return;
    }
    const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1');
    if (net.isIP(hostLit) !== 0 && !loopbackOk && isBlockedIp(hostLit)) {
      resolve({ ok: false, status: 0, gone: false });
      return;
    }
    const mod = u.protocol === 'https:' ? https : http;
    let req;
    try {
      req = mod.request(
        {
          method: 'POST',
          hostname: u.hostname,
          port: u.port || undefined,
          path: u.pathname + u.search,
          headers,
          timeout: timeoutMs,
          // CWE-918 : hors exception loopback opt-in, la résolution DNS passe par netguard
          // (refuse toute IP interne : loopback, RFC1918, link-local, métadonnées cloud…).
          lookup: loopbackOk ? undefined : safeLookup,
        },
        (res) => {
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > 4096) req.destroy(); // réponse bornée : on ne lit pas plus de 4 Ko
          });
          res.on('end', () => {
            const status = res.statusCode || 0;
            resolve({ ok: status >= 200 && status < 300, status, gone: status === 404 || status === 410 });
          });
          res.on('error', () => resolve({ ok: false, status: res.statusCode || 0, gone: false }));
        }
      );
    } catch {
      resolve({ ok: false, status: 0, gone: false });
      return;
    }
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ ok: false, status: 0, gone: false }));
    req.end(body);
  });
}

/* ================= Persistance data/push-subscriptions.json (0600, atomique) ================= */

function createPushStore(ctx) {
  const file = path.join(dataDir(ctx), STORE_FILE);
  let subs = [];
  let queue = Promise.resolve(); // file de mutations (processus unique écrivain)

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.subscriptions) ? raw.subscriptions : [];
      subs = arr.filter(
        (s) =>
          s &&
          typeof s === 'object' &&
          typeof s.id === 'string' &&
          RE_ID.test(s.id) &&
          typeof s.endpoint === 'string' &&
          s.endpoint.length <= MAX_ENDPOINT_LEN &&
          typeof s.p256dh === 'string' &&
          typeof s.auth === 'string'
      );
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      subs = [];
    }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ subscriptions: subs }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance ${STORE_FILE} impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  // Sérialise les lecture-modification-écriture : le mutator reçoit une COPIE (draft),
  // retourne un résultat ; la copie est persistée puis devient l'état courant.
  function update(mutator) {
    const run = queue.then(() => {
      const draft = subs.map((s) => ({ ...s }));
      const result = mutator(draft);
      subs = draft;
      persist();
      return result;
    });
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  load();

  return {
    file,
    list: () => subs.map((s) => ({ ...s })),
    get: (id) => {
      const s = subs.find((x) => x.id === id);
      return s ? { ...s } : null;
    },
    update,
  };
}

/* ================= Routes ================= */

export function register(ctx) {
  const { app } = ctx;
  const allowLoopback = /^(1|true|yes|on)$/i.test(String(process.env.VIBECODEWEB_PUSH_ALLOW_LOOPBACK || ''));
  const vapid = loadVapidConfig(process.env);
  if (!vapid.enabled) {
    try {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`push: notifications désactivées (${vapid.reason}) — les routes push répondront 503`);
      }
    } catch { /* ignore */ }
  }
  const store = createPushStore(ctx);
  const subscribeLimit = createRateLimiter(SUBSCRIBE_RATE);
  const unsubscribeLimit = createRateLimiter(SUBSCRIBE_RATE); // bucket séparé : le désabonnement ne doit pas être bloqué par les abonnements
  const sendLimit = createRateLimiter(SEND_RATE);

  const requireConfigured = () => {
    if (!vapid.enabled) {
      throw new HttpError(503, 'not_configured', 'notifications push non configurées côté serveur (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT)');
    }
  };

  // GET /api/push/config — état + clé publique VAPID (non secrète) pour le subscribe navigateur.
  app.get('/api/push/config', wrap(ctx, 'GET', '/api/push/config', async (c) => {
    sendJson(c.res, 200, { ok: true, enabled: vapid.enabled, publicKey: vapid.enabled ? vapid.publicKeyB64 : null });
  }));

  // POST /api/push/subscribe — enregistre (ou met à jour) l'abonnement du navigateur.
  app.post('/api/push/subscribe', wrap(ctx, 'POST', '/api/push/subscribe', async (c) => {
    requireConfigured();
    const rl = subscribeLimit.check(c.ip);
    if (!rl.ok) {
      auditCall(ctx, c.ip, 'push.subscribe', '-', 'rate_limited');
      throw new HttpError(429, 'rate_limited', `trop de demandes d'abonnement (${SUBSCRIBE_RATE.max}/min) — réessayez dans ${rl.retryAfterSec} s`);
    }
    const input = validateSubscriptionInput(c.body, { allowLoopback });
    const id = subscriptionIdFor(input.endpoint);
    const p256dh = b64urlEncode(input.p256dh);
    const auth = b64urlEncode(input.auth);
    const created = await store.update((draft) => {
      const i = draft.findIndex((s) => s.id === id);
      if (i >= 0) {
        draft[i] = { ...draft[i], endpoint: input.endpoint, p256dh, auth };
        return false;
      }
      draft.push({ id, endpoint: input.endpoint, p256dh, auth, createdAt: new Date().toISOString() });
      return true;
    });
    auditCall(ctx, c.ip, 'push.subscribe', id, created ? 'created' : 'updated');
    sendJson(c.res, created ? 201 : 200, { ok: true, id, updated: !created });
  }));

  // DELETE /api/push/subscribe — désabonnement. Validation légère (chaîne) + correspondance
  // exacte : on doit pouvoir se désabonner même si la config a changé entre-temps.
  app.delete('/api/push/subscribe', wrap(ctx, 'DELETE', '/api/push/subscribe', async (c) => {
    const rl = unsubscribeLimit.check(c.ip);
    if (!rl.ok) {
      auditCall(ctx, c.ip, 'push.unsubscribe', '-', 'rate_limited');
      throw new HttpError(429, 'rate_limited', `trop de demandes (${SUBSCRIBE_RATE.max}/min) — réessayez dans ${rl.retryAfterSec} s`);
    }
    const endpoint = c.body && c.body.endpoint;
    if (typeof endpoint !== 'string' || !endpoint || endpoint.length > MAX_ENDPOINT_LEN) {
      throw new HttpError(400, 'bad_request', `endpoint requis (chaîne de 1..${MAX_ENDPOINT_LEN} caractères)`);
    }
    const id = subscriptionIdFor(endpoint);
    const removed = await store.update((draft) => {
      const i = draft.findIndex((s) => s.id === id && s.endpoint === endpoint);
      if (i < 0) return false;
      draft.splice(i, 1);
      return true;
    });
    if (!removed) {
      auditCall(ctx, c.ip, 'push.unsubscribe', id, 'not_found');
      throw new HttpError(404, 'not_found', 'abonnement inconnu');
    }
    auditCall(ctx, c.ip, 'push.unsubscribe', id, 'ok');
    sendJson(c.res, 200, { ok: true });
  }));

  // POST /api/push/send — route admin de TEST : envoie une notification (titre générique +
  // sessionId) à tous les abonnements, ou à un seul si `endpoint` est fourni.
  app.post('/api/push/send', wrap(ctx, 'POST', '/api/push/send', async (c) => {
    requireConfigured();
    const rl = sendLimit.check(c.ip);
    if (!rl.ok) {
      auditCall(ctx, c.ip, 'push.send', '-', 'rate_limited');
      throw new HttpError(429, 'rate_limited', `trop d'envois (${SEND_RATE.max}/min) — réessayez dans ${rl.retryAfterSec} s`);
    }
    const body = c.body && typeof c.body === 'object' && !Array.isArray(c.body) ? c.body : {};
    const payload = buildPushPayload({ sessionId: body.sessionId }); // 400 si invalide
    let targets;
    if (body.endpoint !== undefined) {
      if (typeof body.endpoint !== 'string' || !body.endpoint || body.endpoint.length > MAX_ENDPOINT_LEN) {
        throw new HttpError(400, 'bad_request', `endpoint invalide (chaîne de 1..${MAX_ENDPOINT_LEN} caractères)`);
      }
      const id = subscriptionIdFor(body.endpoint);
      const sub = store.get(id);
      if (!sub || sub.endpoint !== body.endpoint) {
        throw new HttpError(404, 'not_found', 'abonnement inconnu');
      }
      targets = [sub];
    } else {
      targets = store.list();
    }
    if (targets.length === 0) {
      throw new HttpError(404, 'not_found', 'aucun abonnement push enregistré');
    }
    const results = [];
    for (const sub of targets) {
      let r = { ok: false, status: 0, gone: false };
      try {
        const p256dh = b64urlDecode(sub.p256dh, 200);
        const auth = b64urlDecode(sub.auth, 64);
        if (p256dh && auth) {
          const req = buildPushRequest({ endpoint: sub.endpoint, p256dh, auth, payload, vapid });
          r = await postPushEndpoint(sub.endpoint, req, { allowLoopback });
        }
      } catch {
        r = { ok: false, status: 0, gone: false };
      }
      if (r.gone) {
        // 404/410 : l'abonnement n'est plus valide côté service push → on le supprime.
        await store.update((draft) => {
          const i = draft.findIndex((s) => s.id === sub.id);
          if (i >= 0) draft.splice(i, 1);
          return true;
        });
      }
      results.push({ id: sub.id, status: r.gone ? 'gone' : r.ok ? 'sent' : 'error', httpStatus: r.status || 0 });
    }
    const sent = results.filter((r) => r.status === 'sent').length;
    const gone = results.filter((r) => r.status === 'gone').length;
    auditCall(ctx, c.ip, 'push.send', `${sent}/${results.length}`, sent === results.length ? 'ok' : 'partial');
    sendJson(c.res, 200, { ok: true, sent, gone, failed: results.length - sent - gone, results });
  }));
}

// Exportés pour les tests unitaires du bloc (sans effet au chargement).
export const __test = {
  STORE_FILE,
  MAX_ENDPOINT_LEN,
  PUSH_TTL_SEC,
  PUSH_TITLE,
  RS,
  loopbackHostOf,
  createPushStore,
  postPushEndpoint,
};
