// tests/feat-push.test.js — bloc B3 (CONTRACT-FEATURES.md) : PWA + notifications push web.
//
// Partie 1 — tests unitaires (fonctions pures de src/features/push.js) :
//   base64url strict, HKDF-SHA-256 (vecteurs RFC 5869), clés VAPID (génération, validation
//   fail-closed, cohérence de paire), JWT VAPID ES256 (signature vérifiée par crypto.verify,
//   aud/exp/sub), validation d'endpoints (https, SSRF IP internes, exception loopback opt-in),
//   validation d'abonnement (p256dh 65 octets / auth 16 octets), rate-limiter à fenêtre
//   glissante, payload (titre générique + sessionId, jamais de contenu), chiffrement
//   aes128gcm RFC 8291 (round-trip complet : le test déchiffre avec la clé PRIVÉE cliente,
//   falsification détectée par GCM), garde SSRF du transport postPushEndpoint.
//
// Partie 2 — gardes statiques frontend : manifest (JSON valide, icônes 192/512 réelles),
//   sw.js (aucun cache, /api/ jamais intercepté, handlers push/notificationclick), index.html
//   (manifest + theme-color + #push-btn + #push-status, UN seul <script>, CSP inchangée),
//   push.js (consentement explicite, aucun innerHTML).
//
// Partie 3 — intégration : boot du VRAI serveur (process fils, répertoires temporaires,
//   faux binaire vibe, VAPID générées, VIBECODEWEB_PUSH_ALLOW_LOOPBACK=1 pour le mock local)
//   + mock de service push sur 127.0.0.1 qui reçoit le POST, vérifie les en-têtes et
//   DÉCHIFFRE le corps avec la clé privée cliente. Couvre : auth 401 / CSRF 403, validations
//   400, subscribe 201/200 + persistance 0600, send chiffré de bout en bout, 410 → abonnement
//   supprimé, DELETE 404/200, audit sans endpoint ni secret, 503 si VAPID absent, rate-limit
//   429 sur subscribe, persistance après redémarrage, refus SSRF via l'API.
//
// Hermétique : aucun accès réseau externe (tous les endpoints sont loopback ou rejetés avant
// toute connexion), répertoires temporaires, aucun fichier laissé dans ~/.vibe.
// Lancer : env -u LD_LIBRARY_PATH node --test tests/feat-push.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  b64urlEncode,
  b64urlDecode,
  hkdfExtract,
  hkdfExpand,
  generateVapidKeys,
  loadVapidConfig,
  buildVapidJwt,
  encryptPushPayload,
  buildPushPayload,
  buildPushRequest,
  validatePushEndpoint,
  validateSubscriptionInput,
  subscriptionIdFor,
  createRateLimiter,
  postPushEndpoint,
} from '../src/features/push.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'B3push-T0ken-9f8e7d6c5b4a3210'; // >= 16 car., >= 8 distincts (pas de warning boot)
const SUBJECT = 'mailto:b3-test@example.com';

/* ============================================================
 * Partie 1 — tests unitaires
 * ============================================================ */

test('B3 unit — b64urlDecode strict (alphabet, longueur, padding)', () => {
  assert.deepEqual(b64urlDecode('aGVsbG8'), Buffer.from('hello'));
  assert.deepEqual(b64urlDecode('aGVsbG8='), Buffer.from('hello'));
  assert.equal(b64urlDecode(''), null);
  assert.equal(b64urlDecode('!!!'), null);
  assert.equal(b64urlDecode('aGV sbG8'), null); // espace refusé (décodage Node tolérant → nous sommes stricts)
  assert.equal(b64urlDecode(42), null);
  assert.equal(b64urlDecode('A'.repeat(300), 256), null); // plafond de longueur
  assert.equal(b64urlEncode(Buffer.from('hello')), 'aGVsbG8');
});

test('B3 unit — HKDF-SHA-256 conforme RFC 5869 (cas 1 et 3)', () => {
  // Cas 1 : IKM = 0x0b × 22, salt = 0x000102…0c, info = 0xf0f1…f9, L = 42
  const prk1 = hkdfExtract(Buffer.from('000102030405060708090a0b0c', 'hex'), Buffer.from('0b'.repeat(22), 'hex'));
  assert.equal(prk1.toString('hex'), '077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5');
  const okm1 = hkdfExpand(prk1, Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'), 42);
  assert.equal(okm1.toString('hex'), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
  // Cas 3 : salt et info vides, L = 42
  const prk3 = hkdfExtract(Buffer.alloc(0), Buffer.from('0b'.repeat(22), 'hex'));
  const okm3 = hkdfExpand(prk3, Buffer.alloc(0), 42);
  assert.equal(okm3.toString('hex'), '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8');
  // Expand multi-blocs (L > 32)
  const okmLong = hkdfExpand(prk1, Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'), 82);
  assert.equal(okmLong.length, 82);
  assert.equal(okmLong.subarray(0, 42).toString('hex'), okm1.toString('hex'));
});

test('B3 unit — clés VAPID : génération, validation fail-closed, cohérence de paire', () => {
  const keys = generateVapidKeys();
  const pub = b64urlDecode(keys.publicKey);
  const priv = b64urlDecode(keys.privateKey);
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 0x04);
  assert.equal(priv.length, 32);

  const ok = loadVapidConfig({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: SUBJECT });
  assert.equal(ok.enabled, true);
  assert.equal(ok.publicKeyB64, keys.publicKey);
  assert.equal(ok.subject, SUBJECT);

  // fail-closed : chaque anomalie → enabled:false, raison SANS matériel de clé
  const cases = [
    [{}, 'manquants'],
    [{ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey }, 'manquants'],
    [{ VAPID_PUBLIC_KEY: 'AAAA', VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: SUBJECT }, 'VAPID_PUBLIC_KEY invalide'],
    [{ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: 'AAAA', VAPID_SUBJECT: SUBJECT }, 'VAPID_PRIVATE_KEY invalide'],
    [{ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'pas-un-contact' }, 'VAPID_SUBJECT invalide'],
  ];
  for (const [env, reasonPart] of cases) {
    const r = loadVapidConfig(env);
    assert.equal(r.enabled, false, JSON.stringify(Object.keys(env)));
    assert.ok(r.reason.includes(reasonPart), r.reason);
    assert.ok(!r.reason.includes(keys.privateKey), 'la raison ne fuit pas la clé privée');
    assert.ok(!r.reason.includes(keys.publicKey), 'la raison ne fuit pas la clé publique');
  }
  // paire incohérente : une AUTRE clé privée avec la même publique
  const other = generateVapidKeys();
  const mismatch = loadVapidConfig({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: other.privateKey, VAPID_SUBJECT: SUBJECT });
  assert.equal(mismatch.enabled, false);
  assert.ok(mismatch.reason.includes('incohérente'));
});

test('B3 unit — JWT VAPID ES256 : structure, claims, signature vérifiable, altération détectée', () => {
  const keys = generateVapidKeys();
  const cfg = loadVapidConfig({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: SUBJECT });
  const nowSec = 1_700_000_000;
  const jwt = buildVapidJwt({ aud: 'https://push.example.com', sub: cfg.subject, privateKeyObject: cfg.privateKeyObject, nowSec });
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' });
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  assert.equal(payload.aud, 'https://push.example.com');
  assert.equal(payload.sub, SUBJECT);
  assert.equal(payload.exp, nowSec + 12 * 3600);

  // signature vérifiée avec la clé PUBLIQUE (format JWS brut R||S)
  const pubObj = crypto.createPublicKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: b64urlEncode(cfg.publicKey.subarray(1, 33)), y: b64urlEncode(cfg.publicKey.subarray(33, 65)) },
  });
  const sig = b64urlDecode(parts[2]);
  assert.equal(sig.length, 64);
  assert.equal(crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), { key: pubObj, dsaEncoding: 'ieee-p1363' }, sig), true);
  // payload altéré → signature invalide
  const evilPayload = b64urlEncode(Buffer.from(JSON.stringify({ aud: 'https://evil.example', exp: payload.exp, sub: SUBJECT })));
  assert.equal(crypto.verify('sha256', Buffer.from(parts[0] + '.' + evilPayload), { key: pubObj, dsaEncoding: 'ieee-p1363' }, sig), false);
  // exp > 24 h refusé (RFC 8292)
  assert.throws(() => buildVapidJwt({ aud: 'x', sub: SUBJECT, privateKeyObject: cfg.privateKeyObject, expSec: 25 * 3600 }), /expSec/);
});

test('B3 unit — validatePushEndpoint : https exigé, SSRF IP internes, exception loopback opt-in', () => {
  // cas nominal : chaîne originale retournée telle quelle (endpoint opaque)
  const ep = 'https://fcm.googleapis.com/fcm/send/abc123?_x=1';
  assert.equal(validatePushEndpoint(ep), ep);
  // schéma
  assert.throws(() => validatePushEndpoint('http://example.com/x'), /https requis/);
  assert.throws(() => validatePushEndpoint('ftp://example.com/x'), /https requis/);
  assert.throws(() => validatePushEndpoint('not-a-url'), /URL/);
  assert.throws(() => validatePushEndpoint(''), /endpoint invalide/);
  assert.throws(() => validatePushEndpoint('https://example.com/' + 'a'.repeat(3000)), /endpoint invalide/);
  // identifiants dans l'URL
  assert.throws(() => validatePushEndpoint('https://user:pass@example.com/x'), /identifiants/);
  // IP littérales internes (netguard) — même en https
  assert.throws(() => validatePushEndpoint('https://127.0.0.1/x'), /adresse interne/);
  assert.throws(() => validatePushEndpoint('https://10.0.0.5/x'), /adresse interne/);
  assert.throws(() => validatePushEndpoint('https://192.168.1.20/x'), /adresse interne/);
  assert.throws(() => validatePushEndpoint('https://169.254.169.254/latest/meta-data'), /adresse interne/);
  assert.throws(() => validatePushEndpoint('https://[::1]/x'), /adresse interne/);
  // exception loopback OPT-IN (tests) : http:// loopback littéral uniquement
  assert.throws(() => validatePushEndpoint('http://127.0.0.1:1234/x'), /https requis/);
  assert.equal(validatePushEndpoint('http://127.0.0.1:1234/x', { allowLoopback: true }), 'http://127.0.0.1:1234/x');
  assert.equal(validatePushEndpoint('http://[::1]:1234/x', { allowLoopback: true }), 'http://[::1]:1234/x');
  assert.equal(validatePushEndpoint('http://localhost:1234/x', { allowLoopback: true }), 'http://localhost:1234/x');
  // … mais pas http non-loopback, même avec l'option
  assert.throws(() => validatePushEndpoint('http://192.168.1.10:9999/x', { allowLoopback: true }), /https requis/);
  assert.throws(() => validatePushEndpoint('http://example.com/x', { allowLoopback: true }), /https requis/);
  // … et les IP internes non-loopback restent refusées avec l'option
  assert.throws(() => validatePushEndpoint('https://192.168.1.10/x', { allowLoopback: true }), /adresse interne/);
});

test('B3 unit — validateSubscriptionInput : p256dh 65 octets (0x04…), auth 16 octets', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const p256dh = b64urlEncode(ua.getPublicKey(null, 'uncompressed'));
  const auth = b64urlEncode(crypto.randomBytes(16));
  const endpoint = 'https://push.example.com/sub/1';
  const ok = validateSubscriptionInput({ endpoint, keys: { p256dh, auth } });
  assert.equal(ok.endpoint, endpoint);
  assert.equal(ok.p256dh.length, 65);
  assert.equal(ok.auth.length, 16);

  assert.throws(() => validateSubscriptionInput(null), /objet requis/);
  assert.throws(() => validateSubscriptionInput([]), /objet requis/);
  assert.throws(() => validateSubscriptionInput({ endpoint, keys: null }), /keys requis/);
  assert.throws(() => validateSubscriptionInput({ endpoint, keys: { p256dh: 'AAAA', auth } }), /p256dh invalide/);
  assert.throws(() => validateSubscriptionInput({ endpoint, keys: { p256dh: p256dh.slice(0, -4), auth } }), /p256dh invalide/);
  // point compressé (33 octets, 0x02/0x03) refusé : il faut le point non compressé
  const compressed = b64urlEncode(Buffer.concat([Buffer.from([0x02]), ua.getPublicKey(null, 'uncompressed').subarray(1, 33)]));
  assert.throws(() => validateSubscriptionInput({ endpoint, keys: { p256dh: compressed, auth } }), /p256dh invalide/);
  assert.throws(() => validateSubscriptionInput({ endpoint, keys: { p256dh, auth: 'AAAA' } }), /auth invalide/);
  assert.throws(() => validateSubscriptionInput({ endpoint, keys: { p256dh, auth: b64urlEncode(crypto.randomBytes(15)) } }), /auth invalide/);
  assert.throws(() => validateSubscriptionInput({ endpoint: 'http://evil.com/x', keys: { p256dh, auth } }), /https requis/);
});

test('B3 unit — subscriptionIdFor : empreinte sha256 stable, sans fuite de l’endpoint', () => {
  const ep = 'https://push.example.com/sub/secret-token-123';
  const id = subscriptionIdFor(ep);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(id, subscriptionIdFor(ep));
  assert.notEqual(id, subscriptionIdFor(ep + 'x'));
  assert.ok(!id.includes('secret-token'));
});

test('B3 unit — createRateLimiter : fenêtre glissante, 429 + retryAfter, clés indépendantes', () => {
  let now = 1_000_000;
  const rl = createRateLimiter({ windowMs: 60_000, max: 3, now: () => now });
  assert.deepEqual(rl.check('ip1'), { ok: true, retryAfterSec: 0 });
  assert.equal(rl.check('ip1').ok, true);
  assert.equal(rl.check('ip1').ok, true);
  const blocked = rl.check('ip1');
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec >= 1 && blocked.retryAfterSec <= 60);
  // autre clé indépendante
  assert.equal(rl.check('ip2').ok, true);
  // la fenêtre glisse : après 60 s, le premier hit sort de la fenêtre
  now += 60_001;
  assert.equal(rl.check('ip1').ok, true);
});

test('B3 unit — buildPushPayload : titre générique + sessionId uniquement, jamais de contenu', () => {
  const buf = buildPushPayload({ sessionId: 'sess-ABC_123' });
  const obj = JSON.parse(buf.toString('utf8'));
  assert.deepEqual(obj, { title: 'Skiron', sessionId: 'sess-ABC_123' });
  assert.deepEqual(Object.keys(obj).sort(), ['sessionId', 'title']);
  assert.throws(() => buildPushPayload({ sessionId: '../evil' }), (e) => e.status === 400 && e.code === 'bad_request');
  assert.throws(() => buildPushPayload({ sessionId: 'x'.repeat(65) }), (e) => e.status === 400);
  assert.throws(() => buildPushPayload({}), (e) => e.status === 400);
});

test('B3 unit — aes128gcm RFC 8291 : round-trip complet (déchiffrement côté client) + falsification détectée', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const uaPub = ua.getPublicKey(null, 'uncompressed');
  const authSecret = crypto.randomBytes(16);
  const payload = Buffer.from(JSON.stringify({ title: 'Skiron', sessionId: 'sess-1' }));

  const body = encryptPushPayload(payload, { uaPublic: uaPub, authSecret });
  // en-tête : salt(16) || rs(4)=4096 || idlen(1)=65 || as_pub(65)
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  assert.equal(body.length, 16 + 4 + 1 + 65 + payload.length + 1 + 16);

  const { plaintext } = decryptPushBody(body, { uaEcdh: ua, uaPub, authSecret });
  assert.equal(plaintext.toString('utf8'), payload.toString('utf8'));

  // falsification d'un octet du ciphertext → erreur GCM (tag)
  const tampered = Buffer.from(body);
  tampered[tampered.length - 20] ^= 0xff;
  assert.throws(() => decryptPushBody(tampered, { uaEcdh: ua, uaPub, authSecret }));
  // mauvais secret auth → erreur GCM
  assert.throws(() => decryptPushBody(body, { uaEcdh: ua, uaPub, authSecret: crypto.randomBytes(16) }));
  // entrées invalides refusées
  assert.throws(() => encryptPushPayload(payload, { uaPublic: Buffer.alloc(65), authSecret }), /uaPublic/);
  assert.throws(() => encryptPushPayload(payload, { uaPublic: uaPub, authSecret: Buffer.alloc(15) }), /authSecret/);
});

test('B3 unit — buildPushRequest : en-têtes VAPID + aes128gcm + TTL, corps déchiffrable, aud = origine', () => {
  const keys = generateVapidKeys();
  const cfg = loadVapidConfig({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: SUBJECT });
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const uaPub = ua.getPublicKey(null, 'uncompressed');
  const authSecret = crypto.randomBytes(16);
  const endpoint = 'https://push.example.com:8443/sub/abc';
  const payload = buildPushPayload({ sessionId: 'sess-9' });
  const nowSec = 1_700_000_000;
  const req = buildPushRequest({
    endpoint,
    p256dh: uaPub,
    auth: authSecret,
    payload,
    vapid: cfg,
    nowSec,
  });
  assert.equal(req.url, endpoint);
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(req.headers['Content-Type'], 'application/octet-stream');
  assert.equal(req.headers.TTL, '3600');
  assert.equal(Number(req.headers['Content-Length']), req.body.length);
  const auth = req.headers.Authorization;
  assert.ok(auth.startsWith('vapid t='), auth.slice(0, 40));
  const [tPart, kPart] = auth.split(', ');
  const jwt = tPart.slice('vapid t='.length);
  assert.equal(kPart, 'k=' + keys.publicKey);
  // JWT : aud = origine de l'endpoint (avec port), signature valide
  const payloadJwt = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
  assert.equal(payloadJwt.aud, 'https://push.example.com:8443');
  assert.equal(payloadJwt.sub, SUBJECT);
  const pubObj = crypto.createPublicKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: b64urlEncode(cfg.publicKey.subarray(1, 33)), y: b64urlEncode(cfg.publicKey.subarray(33, 65)) },
  });
  const [h, p, s] = jwt.split('.');
  assert.equal(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pubObj, dsaEncoding: 'ieee-p1363' }, b64urlDecode(s)), true);
  // corps déchiffrable côté client
  const { plaintext } = decryptPushBody(req.body, { uaEcdh: ua, uaPub, authSecret });
  assert.deepEqual(JSON.parse(plaintext.toString('utf8')), { title: 'Skiron', sessionId: 'sess-9' });
});

test('B3 unit — postPushEndpoint : garde SSRF du transport (loopback refusé sans opt-in, accepté avec)', async () => {
  const mock = await startPushMock();
  try {
    const endpoint = `http://127.0.0.1:${mock.port}/push/x`;
    const before = mock.received.length;
    // sans opt-in : refusé AVANT toute connexion (schéma http non-loopback-autorisé)
    const r1 = await postPushEndpoint(endpoint, { headers: {}, body: Buffer.from('x') }, { allowLoopback: false });
    assert.equal(r1.ok, false);
    assert.equal(mock.received.length, before, 'aucune requête ne doit partir');
    // IP interne littérale en https : refusée aussi
    const r2 = await postPushEndpoint('https://127.0.0.1:1/x', { headers: {}, body: Buffer.from('x') }, { allowLoopback: false });
    assert.equal(r2.ok, false);
    assert.equal(mock.received.length, before);
    // avec opt-in : la requête part bien vers le mock loopback
    const r3 = await postPushEndpoint(endpoint, { headers: { 'Content-Length': '1' }, body: Buffer.from('x') }, { allowLoopback: true });
    assert.equal(r3.ok, true);
    assert.equal(r3.status, 201);
    assert.equal(mock.received.length, before + 1);
  } finally {
    mock.srv.close();
  }
});

/* ============================================================
 * Partie 2 — gardes statiques frontend
 * ============================================================ */

test('B3 statique — manifest : JSON valide, champs PWA, icônes 192/512 réelles, .webmanifest = .json', () => {
  const webmanifest = fs.readFileSync(path.join(ROOT, 'public', 'manifest.webmanifest'), 'utf8');
  const json = fs.readFileSync(path.join(ROOT, 'public', 'manifest.json'), 'utf8');
  assert.equal(webmanifest, json, 'les deux fichiers sont identiques (alias MIME, voir commit)');
  const m = JSON.parse(webmanifest);
  assert.equal(m.name, 'Skiron — console Vibe');
  assert.equal(m.short_name, 'Skiron');
  assert.equal(m.start_url, '/');
  assert.equal(m.scope, '/');
  assert.equal(m.display, 'standalone');
  assert.equal(m.lang, 'fr');
  assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
  const sizes = m.icons.map((i) => i.sizes).sort();
  assert.deepEqual(sizes, ['192x192', '512x512']);
  for (const icon of m.icons) {
    const p = path.join(ROOT, 'public', icon.src);
    assert.ok(fs.existsSync(p), `icône ${icon.src} existe`);
    const buf = fs.readFileSync(p);
    assert.equal(buf.readUInt32BE(0), 0x89504e47, 'PNG valide');
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    assert.equal(`${w}x${h}`, icon.sizes, `dimensions réelles de ${icon.src}`);
  }
});

test('B3 statique — sw.js : aucun cache, /api/ jamais intercepté, handlers push + notificationclick', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  assert.ok(!sw.includes('caches.'), 'API Cache jamais utilisée');
  assert.ok(!sw.includes('cache.put'), 'aucune mise en cache');
  assert.ok(sw.includes("url.pathname.startsWith('/api/')"), 'garde /api/ présente');
  assert.ok(sw.includes("addEventListener('push'"), 'handler push');
  assert.ok(sw.includes("addEventListener('notificationclick'"), 'handler notificationclick');
  assert.ok(sw.includes("addEventListener('fetch'"), 'handler fetch (critère installabilité)');
  assert.ok(sw.includes('showNotification'), 'notification affichée');
  // le payload ne doit jamais afficher de contenu : corps générique constant
  assert.ok(sw.includes("body: 'Nouvelle activité sur Skiron'"), 'corps de notification générique');
});

test('B3 statique — index.html : manifest + theme-color + #push-btn + #push-status, UN seul script, CSP inchangée', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('<link rel="manifest" href="/manifest.json">'), 'link manifest');
  assert.ok(html.includes('<meta name="theme-color" content="#0d0e12">'), 'meta theme-color');
  assert.ok(html.includes('id="push-btn"'), 'bouton push (consentement explicite)');
  assert.ok(html.includes('id="push-status"'), 'zone de statut push');
  assert.ok(html.includes('aria-pressed="false"'), 'état aria du bouton');
  // CSP inchangée (même chaîne qu’avant B3)
  const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
  assert.ok(html.includes(CSP), 'CSP meta inchangée');
  // un seul <script>, externe
  assert.equal((html.match(/<script/g) || []).length, 1, 'un seul <script> dans index.html');
  assert.ok(/<script type="module" src="\/app\.js"><\/script>/.test(html));
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'aucun gestionnaire inline');
  assert.ok(!/\sstyle="/.test(html), 'aucun style inline');
});

test('B3 statique — push.js et app.js : consentement explicite, zéro innerHTML, routes push câblées', () => {
  const push = fs.readFileSync(path.join(ROOT, 'public', 'push.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(push.includes('Notification.requestPermission()'), 'consentement explicite navigateur');
  assert.ok(push.includes('pushManager.subscribe'), 'subscribe navigateur');
  assert.ok(push.includes("'/api/push/config'"), 'GET config');
  assert.ok(push.includes("'/api/push/subscribe'"), 'POST/DELETE subscribe');
  assert.ok(push.includes("navigator.serviceWorker.register('/sw.js')"), 'enregistrement du SW');
  assert.equal((push.match(/\.innerHTML\s*=/g) || []).length, 0, 'aucun innerHTML dans push.js');
  assert.equal((appJs.match(/\.innerHTML\s*=/g) || []).length, 1, 'toujours UN SEUL innerHTML dans app.js');
  // app.js charge push.js en import dynamique (pas de 2e <script>) + événement auth + lien profond
  assert.ok(appJs.includes("import('./push.js')"), 'import dynamique de push.js');
  assert.ok(appJs.includes("new Event('skiron:auth')"), 'événement skiron:auth émis par showApp');
  assert.ok(appJs.includes("get('session')"), 'lien profond ?session= consommé');
});

/* ============================================================
 * Partie 3 — intégration (vrai serveur spawné + mock push)
 * ============================================================ */

// Déchiffre un corps aes128gcm côté « navigateur » (clé privée cliente).
function decryptPushBody(body, { uaEcdh, uaPub, authSecret }) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPub = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  const tag = record.subarray(record.length - 16);
  const ct = record.subarray(0, record.length - 16);
  const ecdhSecret = uaEcdh.computeSecret(asPub);
  const prkKey = hkdfExtract(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPub, asPub]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  let plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  while (plain.length && plain[plain.length - 1] === 0) plain = plain.subarray(0, plain.length - 1);
  assert.equal(plain[plain.length - 1], 0x02, 'délimiteur de dernier record 0x02');
  return { plaintext: plain.subarray(0, plain.length - 1), rs, idlen, asPub };
}

function startPushMock() {
  const received = [];
  const srv = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      const status = req.url.startsWith('/gone') ? 410 : req.url.startsWith('/missing') ? 404 : 201;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, received }));
  });
}

async function startServer(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-feat-push-'));
  const fakeVibe = path.join(dir, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  const vibeHome = path.join(dir, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: dir,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(dir, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(dir, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: dir,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    // IMPORTANT hermeticité : acp.detect() est lancé au boot MÊME en mode headless (vibe.js)
    // et spawnerait le VRAI vibe-acp du PATH (qui écrit trusted_folders.toml dans VIBE_HOME
    // et peut recréer le répertoire temporaire après le nettoyage) → on l'épingle aussi au fake.
    VIBECODEWEB_VIBE_ACP_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    ...extraEnv,
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...env, VIBECODEWEB_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = fs.createWriteStream(path.join(dir, `server-${port}.log`));
    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    const base = `http://127.0.0.1:${port}`;
    // attendre que CE serveur-là réponde à NOTRE token (ownership anti-collision de port)
    const deadline = Date.now() + 8000;
    let ok = false;
    let foreign = false;
    while (Date.now() < deadline && !ok && !foreign) {
      try {
        const r = await fetch(`${base}/api/push/config`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (r.status === 200) ok = true;
        else if (r.status === 401) foreign = true; // un serveur étrangers occupe le port
      } catch { /* pas encore prêt */ }
      if (!ok && !foreign) await new Promise((r) => setTimeout(r, 150));
    }
    if (ok) return { child, base, dir, port };
    lastErr = new Error(foreign ? `port ${port} occupé par un serveur étranger` : `port ${port} sans réponse`);
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
}

// Tue le fils et ATTEND sa mort effective (les signaux sont asynchrones : sans cela le fils
// peut recréer des fichiers après le rmSync du nettoyage).
async function killServer(s) {
  if (!s || !s.child) return;
  try { s.child.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((resolve) => {
    if (s.child.exitCode !== null || s.child.signalCode !== null) return resolve();
    const t = setTimeout(resolve, 3000);
    s.child.once('exit', () => { clearTimeout(t); resolve(); });
    setTimeout(() => { try { s.child.kill('SIGKILL'); } catch { /* ignore */ } }, 500);
  });
  try { s.child.kill('SIGKILL'); } catch { /* ignore */ }
}

async function stopServer(s) {
  if (!s) return;
  await killServer(s);
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function api(base, method, p, body, { auth = true, xw = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
  const res = await fetch(base + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: res.status, json, text };
}

// contexte d'intégration partagé (serveur A configuré + mock + clé cliente)
let srvA;
let mock;
let vapidKeys;
let ua; // ECDH client (navigateur simulé)
let uaPub;
let authSecret;

test.before(async () => {
  mock = await startPushMock();
  vapidKeys = generateVapidKeys();
  ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  uaPub = ua.getPublicKey(null, 'uncompressed');
  authSecret = crypto.randomBytes(16);
  srvA = await startServer({
    VAPID_PUBLIC_KEY: vapidKeys.publicKey,
    VAPID_PRIVATE_KEY: vapidKeys.privateKey,
    VAPID_SUBJECT: SUBJECT,
    VIBECODEWEB_PUSH_ALLOW_LOOPBACK: '1',
  });
});

test.after(async () => {
  await stopServer(srvA);
  try { mock.srv.close(); } catch { /* ignore */ }
});

function clientKeys() {
  return { p256dh: b64urlEncode(uaPub), auth: b64urlEncode(authSecret) };
}

test('B3 int — GET /api/push/config : 401 sans auth, 200 {enabled, publicKey} avec auth', async () => {
  const noAuth = await api(srvA.base, 'GET', '/api/push/config', undefined, { auth: false });
  assert.equal(noAuth.status, 401);
  const r = await api(srvA.base, 'GET', '/api/push/config');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.enabled, true);
  assert.equal(r.json.publicKey, vapidKeys.publicKey);
});

test('B3 int — subscribe : 401/403/400 puis 201 + 200 (upsert), persistance 0600', async () => {
  const endpoint = `http://127.0.0.1:${mock.port}/push/abc123`;
  // 401 sans auth (le core refuse AVANT la route)
  const noAuth = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint, keys: clientKeys() }, { auth: false });
  assert.equal(noAuth.status, 401);
  // 403 sans X-Requested-With
  const noXw = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint, keys: clientKeys() }, { xw: false });
  assert.equal(noXw.status, 403);
  // 400 endpoint http non-loopback
  const badScheme = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint: 'http://example.com/x', keys: clientKeys() });
  assert.equal(badScheme.status, 400);
  // 400 clés invalides
  const badKeys = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint, keys: { p256dh: 'AAAA', auth: 'BBBB' } });
  assert.equal(badKeys.status, 400);
  // 201 création
  const created = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint, keys: clientKeys() });
  assert.equal(created.status, 201);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.id, subscriptionIdFor(endpoint));
  assert.equal(created.json.updated, false);
  // 200 upsert (même endpoint)
  const again = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint, keys: clientKeys() });
  assert.equal(again.status, 200);
  assert.equal(again.json.updated, true);
  // persistance : fichier 0600, une souscription, id = empreinte (pas d'endpoint en clair dans l'id)
  const file = path.join(srvA.dir, 'data', 'push-subscriptions.json');
  assert.ok(fs.existsSync(file), 'push-subscriptions.json écrit');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'fichier en 0600');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.subscriptions.length, 1);
  assert.equal(stored.subscriptions[0].id, subscriptionIdFor(endpoint));
  assert.equal(stored.subscriptions[0].endpoint, endpoint);
});

test('B3 int — subscribe SSRF via l’API : IP internes littérales refusées (400), http non-loopback refusé', async () => {
  for (const ep of ['http://192.168.1.10:9999/x', 'https://10.1.2.3/x', 'https://169.254.169.254/latest', 'http://example.com/x']) {
    const r = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint: ep, keys: clientKeys() });
    assert.equal(r.status, 400, ep);
    assert.equal(r.json.error, 'bad_request');
  }
});

test('B3 int — send : notification chiffrée livrée au mock (VAPID + aes128gcm vérifiés, payload sans contenu)', async () => {
  const endpoint = `http://127.0.0.1:${mock.port}/push/abc123`; // déjà abonné (test précédent)
  const before = mock.received.length;
  const r = await api(srvA.base, 'POST', '/api/push/send', { sessionId: 'sess-ABC_123' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.sent, 1);
  assert.equal(r.json.failed, 0);
  assert.equal(mock.received.length, before + 1, 'le mock a reçu le POST');

  const got = mock.received[mock.received.length - 1];
  assert.equal(got.url, '/push/abc123');
  // en-têtes Web Push
  assert.equal(got.headers['content-encoding'], 'aes128gcm');
  assert.equal(got.headers['content-type'], 'application/octet-stream');
  assert.equal(got.headers.ttl, '3600');
  const authz = got.headers.authorization;
  assert.ok(authz.startsWith('vapid t='), 'schéma vapid');
  const [tPart, kPart] = authz.split(', ');
  assert.equal(kPart, 'k=' + vapidKeys.publicKey);
  const jwt = tPart.slice('vapid t='.length);
  // JWT vérifié avec la clé publique VAPID + claims
  const pubObj = crypto.createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64urlEncode(b64urlDecode(vapidKeys.publicKey).subarray(1, 33)),
      y: b64urlEncode(b64urlDecode(vapidKeys.publicKey).subarray(33, 65)),
    },
  });
  const [h, p, s] = jwt.split('.');
  assert.equal(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pubObj, dsaEncoding: 'ieee-p1363' }, b64urlDecode(s)), true);
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(claims.aud, `http://127.0.0.1:${mock.port}`);
  assert.equal(claims.sub, SUBJECT);
  assert.ok(Math.abs(claims.exp - Math.floor(Date.now() / 1000) - 12 * 3600) < 60, 'exp ≈ now + 12 h');
  // corps déchiffré avec la clé PRIVÉE cliente : titre générique + sessionId, rien d'autre
  const { plaintext } = decryptPushBody(got.body, { uaEcdh: ua, uaPub, authSecret });
  assert.deepEqual(JSON.parse(plaintext.toString('utf8')), { title: 'Skiron', sessionId: 'sess-ABC_123' });
  // la réponse ne fuit pas l'endpoint
  assert.ok(!r.text.includes(endpoint), 'endpoint absent de la réponse');
  assert.ok(!r.text.includes(authSecret.toString('base64url')), 'secret auth absent de la réponse');
});

test('B3 int — send : 400 sessionId invalide, 404 endpoint inconnu', async () => {
  const bad = await api(srvA.base, 'POST', '/api/push/send', { sessionId: '../evil' });
  assert.equal(bad.status, 400);
  const unknown = await api(srvA.base, 'POST', '/api/push/send', { sessionId: 'sess-1', endpoint: `http://127.0.0.1:${mock.port}/inconnu` });
  assert.equal(unknown.status, 404);
});

test('B3 int — send 410 du service push → abonnement supprimé (gone)', async () => {
  const goneEndpoint = `http://127.0.0.1:${mock.port}/gone/xyz`;
  const sub = await api(srvA.base, 'POST', '/api/push/subscribe', { endpoint: goneEndpoint, keys: clientKeys() });
  assert.equal(sub.status, 201);
  const r = await api(srvA.base, 'POST', '/api/push/send', { sessionId: 'sess-1', endpoint: goneEndpoint });
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 1);
  assert.equal(r.json.results[0].status, 'gone');
  assert.equal(r.json.results[0].httpStatus, 410);
  assert.equal(r.json.gone, 1);
  // l'abonnement a été retiré du store
  const file = path.join(srvA.dir, 'data', 'push-subscriptions.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(!stored.subscriptions.some((s) => s.endpoint === goneEndpoint), 'abonnement 410 supprimé');
});

test('B3 int — DELETE subscribe : 404 inconnu, 200 existant, puis send sans abonnement → 404', async () => {
  const endpoint = `http://127.0.0.1:${mock.port}/push/abc123`;
  const unknown = await api(srvA.base, 'DELETE', '/api/push/subscribe', { endpoint: `http://127.0.0.1:${mock.port}/push/inconnu` });
  assert.equal(unknown.status, 404);
  const ok = await api(srvA.base, 'DELETE', '/api/push/subscribe', { endpoint });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true });
  const file = path.join(srvA.dir, 'data', 'push-subscriptions.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.subscriptions.length, 0, 'store vide après désabonnement');
  // plus aucun abonnement → send 404
  const none = await api(srvA.base, 'POST', '/api/push/send', { sessionId: 'sess-1' });
  assert.equal(none.status, 404);
});

test('B3 int — audit : actions push.* tracées, AUCUN endpoint ni secret dans audit.log', async () => {
  const auditFile = path.join(srvA.dir, 'data', 'audit.log');
  assert.ok(fs.existsSync(auditFile));
  const log = fs.readFileSync(auditFile, 'utf8');
  assert.ok(log.includes('push.subscribe'), 'subscribe audité');
  assert.ok(log.includes('push.send'), 'send audité');
  assert.ok(log.includes('push.unsubscribe'), 'unsubscribe audité');
  // aucun matériel sensible : endpoint (jeton d'inscription), clés, token
  assert.ok(!log.includes(`/push/abc123`), 'endpoint absent de l’audit');
  assert.ok(!log.includes(b64urlEncode(uaPub)), 'p256dh absente de l’audit');
  assert.ok(!log.includes(b64urlEncode(authSecret)), 'secret auth absent de l’audit');
  assert.ok(!log.includes(vapidKeys.privateKey), 'clé privée VAPID absente de l’audit');
  assert.ok(!log.includes(TOKEN), 'token absent de l’audit');
});

test('B3 int — serveur SANS VAPID : config enabled:false, subscribe/send → 503 not_configured', async () => {
  const srvB = await startServer({}); // pas de VAPID_* dans l'env
  try {
    const cfg = await api(srvB.base, 'GET', '/api/push/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.enabled, false);
    assert.equal(cfg.json.publicKey, null);
    const sub = await api(srvB.base, 'POST', '/api/push/subscribe', { endpoint: `http://127.0.0.1:${mock.port}/push/x`, keys: clientKeys() });
    assert.equal(sub.status, 503);
    assert.equal(sub.json.error, 'not_configured');
    const send = await api(srvB.base, 'POST', '/api/push/send', { sessionId: 'sess-1' });
    assert.equal(send.status, 503);
  } finally {
    await stopServer(srvB);
  }
});

test('B3 int — rate-limit subscribe : 10/min par IP puis 429 rate_limited', async () => {
  const srvC = await startServer({
    VAPID_PUBLIC_KEY: vapidKeys.publicKey,
    VAPID_PRIVATE_KEY: vapidKeys.privateKey,
    VAPID_SUBJECT: SUBJECT,
    VIBECODEWEB_PUSH_ALLOW_LOOPBACK: '1',
  });
  try {
    for (let i = 0; i < 10; i++) {
      const r = await api(srvC.base, 'POST', '/api/push/subscribe', {
        endpoint: `http://127.0.0.1:${mock.port}/push/rate-${i}`,
        keys: clientKeys(),
      });
      assert.equal(r.status, 201, `subscribe #${i + 1}`);
    }
    const blocked = await api(srvC.base, 'POST', '/api/push/subscribe', {
      endpoint: `http://127.0.0.1:${mock.port}/push/rate-11`,
      keys: clientKeys(),
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, 'rate_limited');
    assert.match(blocked.json.message, /réessayez dans \d+ s/);
  } finally {
    await stopServer(srvC);
  }
});

test('B3 int — persistance après redémarrage : l’abonnement survit au reboot du serveur', async () => {
  const env = {
    VAPID_PUBLIC_KEY: vapidKeys.publicKey,
    VAPID_PRIVATE_KEY: vapidKeys.privateKey,
    VAPID_SUBJECT: SUBJECT,
    VIBECODEWEB_PUSH_ALLOW_LOOPBACK: '1',
  };
  const srvD = await startServer(env);
  const endpoint = `http://127.0.0.1:${mock.port}/push/persist-1`;
  try {
    const sub = await api(srvD.base, 'POST', '/api/push/subscribe', { endpoint, keys: clientKeys() });
    assert.equal(sub.status, 201);
  } finally {
    // on garde le répertoire de données : redémarrage sur le MÊME dir (killServer attend la mort)
    await killServer(srvD);
  }
  // redémarrage avec le même data dir (startServer recrée un dir neuf → on réutilise srvD.dir)
  const rebooted = await startServerInDir(srvD.dir, env);
  try {
    const before = mock.received.length;
    const r = await api(rebooted.base, 'POST', '/api/push/send', { sessionId: 'sess-after-reboot' });
    assert.equal(r.status, 200);
    assert.equal(r.json.sent, 1, 'abonnement relu depuis le disque après reboot');
    assert.equal(mock.received.length, before + 1);
    const got = mock.received[mock.received.length - 1];
    const { plaintext } = decryptPushBody(got.body, { uaEcdh: ua, uaPub, authSecret });
    assert.deepEqual(JSON.parse(plaintext.toString('utf8')), { title: 'Skiron', sessionId: 'sess-after-reboot' });
  } finally {
    await stopServer(rebooted);
  }
});

// variante de startServer qui réutilise un répertoire de données existant (reboot)
async function startServerInDir(dir, extraEnv = {}) {
  const fakeVibe = path.join(dir, 'fake-vibe');
  const vibeHome = path.join(dir, 'vibehome');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: dir,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(dir, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(dir, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: dir,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_ACP_BIN: fakeVibe, // voir startServer : detect() au boot ne doit pas lancer le vrai vibe-acp
    VIBECODEWEB_VIBE_MODE: 'headless',
    ...extraEnv,
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...env, VIBECODEWEB_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = fs.createWriteStream(path.join(dir, `server-reboot-${port}.log`));
    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 8000;
    let ok = false;
    let foreign = false;
    while (Date.now() < deadline && !ok && !foreign) {
      try {
        const r = await fetch(`${base}/api/push/config`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (r.status === 200) ok = true;
        else if (r.status === 401) foreign = true;
      } catch { /* pas prêt */ }
      if (!ok && !foreign) await new Promise((r) => setTimeout(r, 150));
    }
    if (ok) return { child, base, dir, port };
    lastErr = new Error(foreign ? `port ${port} occupé` : `port ${port} sans réponse`);
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw lastErr || new Error('reboot impossible');
}
