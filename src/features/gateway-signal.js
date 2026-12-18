/**
 * src/features/gateway-signal.js — Bloc B2 (CONTRACT-FEATURES.md) : plateforme « signal ».
 *
 * Signal n'a pas d'API bot HTTP native utilisable en stdlib seule (protocole libsignal natif) :
 * l'intégration passe par un sidecar de type « signal-cli-rest-api » joint par HTTP, dont l'URL
 * est configurée par l'opérateur (VIBECODEWEB_SIGNAL_API_BASE, défaut http://127.0.0.1:8080).
 * Contrat sidecar minimal supposé (documenté dans docs/FEATURE-gateways-extra.md) :
 *   - sortant : POST <base>/v1/send { number, recipients:[...], message } (signal-cli-rest-api) ;
 *   - entrant : le sidecar (ou un relais) POSTe les messages sur le webhook public ci-dessous.
 *
 * Entrants = webhook public (Signal ne propose pas de polling exploitable ici) :
 *   POST /api/gateway/signal/webhook/:secret  — route PUBLIQUE (le sidecar n'envoie ni cookie ni
 *   X-Requested-With) protégée par :
 *   - rate-limit 30 req/min/IP (fenêtre glissante, 429 + Retry-After) ;
 *   - secret de path comparé en TEMPS CONSTANT (SIGNAL_WEBHOOK_SECRET, HMAC-SHA256 des deux côtés) ;
 *   - 404 si la plateforme est désactivée (enabled=false), 503 si non configurée ;
 *   - HMAC-SHA256 du corps BRUT (header X-Skiron-Signature-256: sha256=<hex>, req.rawBody posé par
 *     le core AVANT JSON.parse) exigé dès que SIGNAL_HMAC_SECRET est défini — et OBLIGATOIRE
 *     (fail-closed 403) si une allowlist utilisateurs signal est définie (sinon la seule
 *     connaissance du secret de path permettrait d'usurper l'expéditeur, miroir du S1b WhatsApp) ;
 *   - dédup par messageId (ou empreinte sha256 du payload canonique) persistée 48 h ;
 *   - réponse 200 IMMÉDIATE ({ok:true, processed:N}) : les runs sont drainés APRÈS la réponse.
 *   Payload attendu (objet, tableau, ou {messages:[…]}) :
 *     { messageId?, sender, message, groupId?, groupName?, senderName? }
 *     room = groupId || sender ; isPrivate = !groupId ; userId = sender.
 *
 * Pairing & ACL (src/core/pairing.js, état dédié data/pairing-signal.json 0600 — fichier séparé
 * de data/pairing.json de gateway.js pour éviter toute course d'écriture entre modules) :
 *   - gate sur TOUS les chats quand pairingRequired && !allowAllUsers (VIBECODEWEB_PAIRING=0
 *     désactive) : chat non approuvé → pending (code 6 car. crypto.randomInt, TTL 1 h, lockout
 *     15 min après 5 échecs, comparaison codeEquals temps constant) + acquittement UNE fois,
 *     AUCUN run ; dmOnly:true → groupe non approuvé refusé SILENCIEUSEMENT ;
 *   - un message qui EST un code de 6 car. dans un chat en attente = tentative de vérification ;
 *   - allowlist rooms : VIBECODEWEB_SIGNAL_ALLOWED_CHATS (CSV) + entrées « signal:<id> » de
 *     VIBECODEWEB_GATEWAY_ALLOWED_CHATS ; allowlist utilisateurs : resolveAllowedUsers (CSV
 *     VIBECODEWEB_SIGNAL_ALLOWED_USERS + globale), vérifiée sur CHAQUE message ;
 *   - gate de LIVRAISON re-vérifié avant tout envoi de réponse de run ou push /send (isRoomAllowed
 *     + isApproved si pairing actif + allowlist user si userId pertinent) — indépendant de
 *     enabled (fail-closed), audité « gateway.message.dropped / delivery-gate », jamais de contenu.
 *
 * chatId interne : conforme RE_ID ^[A-Za-z0-9_-]{1,64}$ (clés pairing + params de route). Un id
 * externe déjà conforme (UUID Signal) est utilisé tel quel ; sinon (téléphone « +33… », id de
 * groupe) il est remplacé par son empreinte sha256 salée (64 hex) — déterministe, et l'id externe
 * est conservé dans l'entrée de chat (externalId) pour l'envoi et l'affichage.
 *
 * Routes (kit mcp.js : auth + CSRF + audit) — enregistrer AVANT gateway.js (ordre alphabétique :
 * « gateway-signal.js » < « gateway.js »), donc les chemins littéraux ci-dessous priment sur les
 * routes génériques « /api/gateway/:platform/… » de gateway.js pour la plateforme signal :
 *   GET    /api/gateway/signal/status
 *   POST   /api/gateway/signal/toggle {enabled}          (503 si non configuré)
 *   GET    /api/gateway/signal/chats
 *   POST   /api/gateway/signal/chats {chatId, sessionId?, label?}   → 201
 *   DELETE /api/gateway/signal/chats/:chatId             (unlink, session conservée)
 *   POST   /api/gateway/signal/test {chatId, text, label?, isPrivate?, userId?} → 202
 *   POST   /api/gateway/signal/send {chatId, text}       (push sans run ; 403 delivery_gate si
 *                                                          le gate de livraison refuse ; 503 si non configuré)
 *   GET    /api/gateway/signal/pairing                   → { config, pending (avec codes), approved }
 *   PATCH  /api/gateway/signal/pairing/config {allowAllUsers?, pairingRequired?, dmOnly?}
 *   POST   /api/gateway/signal/pairing/approve {chatId}  (+ message de bienvenue)
 *   POST   /api/gateway/signal/pairing/reject {chatId}
 *   DELETE /api/gateway/signal/pairing/approved/:chatId  (révoque + purge file/drain de la room)
 *   POST   /api/gateway/signal/webhook/:secret           (public, voir ci-dessus)
 *
 * Envoi : deliver() délègue D'ABORD à sendToPlatform (export stable de gateway.js, importé en
 * lecture seule) — si le runtime de gateway.js connaît la plateforme (bloc B1), l'envoi passe par
 * lui avec son gate S1d ; s'il la connaît pas (404) ou n'est pas initialisé (503), repli sur
 * l'envoi direct du module (le gate local ayant déjà été vérifié). Jamais de double envoi : un
 * retour false de sendToPlatform n'est PAS suivi d'un repli.
 *
 * Persistance : data/gateway-signal.json (0600, atomique tmp+rename) =
 *   { enabled, initialized, chats: { "<chatId>": { sessionId, title, createdAt, externalId, isPrivate } },
 *     seen: { "<clé dédup>": "<expiresAt ISO>" } }.
 * AUCUN contenu de message ni secret n'est jamais loggué/audité (longueurs uniquement).
 *
 * Zéro dépendance externe — Node >= 22, stdlib uniquement. Voir CONTRACT.md §5/§18/§22 et
 * docs/FEATURE-gateways-extra.md.
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto, { randomUUID } from 'node:crypto';
import { isBlockedIp, safeLookup } from '../core/netguard.js'; // CWE-918 — même denylist que le pont MCP
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { sendToPlatform, lastRunAssistantText } from './gateway.js'; // exports stables, lecture seule
import {
  RE_PAIRING_CODE,
  MAX_PENDING_PER_PLATFORM,
  MAX_CODE_ATTEMPTS,
  createPairingStore,
  pairingKey,
  isApproved,
  gateApplies,
  registerPending,
  verifyPendingCode,
  pruneExpiredPending,
  approveChat,
  rejectPending,
  revokeApproved,
  migrateFromGateway,
  applyConfigPatch,
  resolveAllowedUsers,
  isUserAllowed,
  listPending,
  listApproved,
} from '../core/pairing.js';

const KEY = 'signal';
const RE_SIGNAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RE_BOT_NUMBER = /^\+?[0-9]{5,15}$/; // E.164 (avec ou sans « + »)
const MAX_IN_TEXT = 20_000; // message entrant tronqué
const TEXT_MAX = 4_000; // plafond d'un message sortant (découpé au-delà pour les réponses de run)
const MAX_SEND_TEXT = 100_000; // plafond dur d'un envoi
const HTTP_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 1_000_000;
const MAX_QUEUE_PER_ROOM = 5; // plafond de la file par room (au-delà, le plus ancien est jeté + warn)
const MIN_RUN_INTERVAL_MS = 3_000; // délai minimum entre deux runs d'une même room
const WEBHOOK_RL_WINDOW_MS = 60_000; // fenêtre du rate-limit webhook par IP
const WEBHOOK_RL_MAX = 30; // 30 requêtes/min/IP sur le webhook → 429 au-delà
const WEBHOOK_MAX_BODY = 256 * 1024; // plafond du corps du webhook (413 au-delà, après preBody)
const SEEN_TTL_MS = 48 * 3600 * 1000; // purge des ids de messages vus (48 h)
const SEEN_MAX = 5000;

/* ================= Helpers purs (exportés via __test pour les tests unitaires) ================= */

/**
 * Base API opérateur : http(s) sans credentials ; http n'est accepté que vers une IP LITTÉRALE
 * (sidecar local / mock de test) — tout hostname exige https (règle SSRF du contrat §5) ; la
 * résolution DNS d'un hostname passe de toute façon par safeLookup (netguard) à chaque appel.
 */
function parseBase(raw, fallback) {
  const base = String(raw || fallback).trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(base); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  if (u.protocol === 'http:') {
    const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1');
    if (net.isIP(hostLit) === 0) return null; // http + hostname → refusé (https exigé)
  }
  return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
}

/**
 * chatId interne conforme RE_ID : id externe déjà conforme → tel quel ; sinon empreinte sha256
 * salée (64 hex, dans RE_ID). Déterministe : webhook, routes et pairing tombent d'accord.
 * Retourne null si l'id est inexploitable (vide, > 128 car., caractères de contrôle ou « / »).
 */
function normalizeChatId(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 128 || /[\x00-\x1f\x7f/]/.test(s)) return null;
  if (RE_ID.test(s)) return s;
  return crypto.createHash('sha256').update(`skiron-gw:${KEY}:${s}`).digest('hex');
}

/** Comparaison de secrets en temps constant (sha256 des deux côtés → timingSafeEqual). */
function secretEq(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Vérification HMAC-SHA256 du corps BRUT (header X-Skiron-Signature-256: sha256=<hex>).
 * FAIL-CLOSED : rawBody absent → false (jamais de repli sur du JSON re-sérialisé).
 */
function verifyHmac(req, secret) {
  const sig = String((req && req.headers && req.headers['x-skiron-signature-256']) || '');
  const m = /^sha256=([0-9a-f]{64})$/i.exec(sig);
  if (!m) return false;
  if (!req || req.rawBody === undefined || req.rawBody === null) return false;
  const raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(String(req.rawBody), 'utf8');
  const expectedHex = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const ha = crypto.createHash('sha256').update(expectedHex).digest();
  const hb = crypto.createHash('sha256').update(m[1].toLowerCase()).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Rate-limit à fenêtre glissante en mémoire (ip → timestamps) ; balayage lazy anti-fuite. */
function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return function limited(ip) {
    const now = Date.now();
    const key = String(ip || '-');
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { hits.set(key, arr); return true; }
    arr.push(now);
    hits.set(key, arr);
    if (hits.size > 10_000) {
      for (const [k, v] of hits) {
        if (!v.length || now - v[v.length - 1] >= windowMs) hits.delete(k);
      }
    }
    return false;
  };
}

/** Découpe un texte long en plusieurs messages (coupure préférée saut de ligne puis espace). */
function splitText(text, maxLen) {
  const t = String(text ?? '');
  const max = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 4000;
  if (!t) return [];
  if (t.length <= max) return [t];
  const out = [];
  let rest = t;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max / 2)) cut = rest.lastIndexOf(' ', max);
    if (cut < Math.floor(max / 2)) cut = max; // coupure dure
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\r\n ]+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/** JSON canonique (clés triées) → empreinte stable pour la dédup sans messageId. */
function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
function fallbackSeenHash(obj) {
  try { return crypto.createHash('sha256').update(canonicalJson(obj)).digest('hex'); } catch { return null; }
}

/**
 * Extraction SYNCHRONE des messages d'un payload webhook (sans traitement) : objet seul,
 * tableau, ou { messages: […] }. Items mal formés ignorés. room = groupId || sender ;
 * isPrivate = !groupId ; userId = sender. Texte requis (pas de pièces jointes en v1).
 */
function extractWebhookMessages(payload) {
  const out = [];
  let items = [];
  if (Array.isArray(payload)) items = payload;
  else if (payload && typeof payload === 'object' && Array.isArray(payload.messages)) items = payload.messages;
  else if (payload && typeof payload === 'object' && !Array.isArray(payload)) items = [payload];
  for (const m of items) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const sender = typeof m.sender === 'string' ? m.sender.trim() : '';
    const groupId = typeof m.groupId === 'string' ? m.groupId.trim() : '';
    const external = groupId || sender;
    if (!external) continue;
    const roomId = normalizeChatId(external);
    if (!roomId) continue;
    const rawText = typeof m.message === 'string' ? m.message : (typeof m.text === 'string' ? m.text : '');
    const text = rawText.slice(0, MAX_IN_TEXT);
    if (!text.trim()) continue; // pas de PJ en v1 : sans texte, rien à traiter
    const msgId = typeof m.messageId === 'string' && m.messageId ? m.messageId.slice(0, 128)
      : (typeof m.id === 'string' && m.id ? m.id.slice(0, 128) : null);
    out.push({
      msgId,
      fallbackHash: msgId ? null : fallbackSeenHash(m),
      inc: {
        roomId,
        externalId: external,
        text,
        label: String(m.groupName || m.senderName || external).slice(0, 180),
        isPrivate: !groupId,
        userId: sender || null,
      },
    });
  }
  return out;
}

/* ================= État persistant data/gateway-signal.json (0600, atomique) ================= */

function defaultState() {
  return { enabled: false, initialized: false, chats: {}, seen: {} };
}

function normalizeState(raw) {
  const out = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.enabled = raw.enabled === true;
  out.initialized = raw.initialized === true;
  if (raw.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats)) {
    for (const [cid, m] of Object.entries(raw.chats)) {
      if (!RE_ID.test(cid) || !m || typeof m !== 'object' || Array.isArray(m)) continue;
      const entry = {
        sessionId: typeof m.sessionId === 'string' && RE_ID.test(m.sessionId) ? m.sessionId : null,
        title: String(m.title || cid).slice(0, 180),
        createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date().toISOString(),
      };
      if (typeof m.externalId === 'string' && m.externalId) entry.externalId = m.externalId.slice(0, 128);
      if (typeof m.isPrivate === 'boolean') entry.isPrivate = m.isPrivate;
      out.chats[cid] = entry;
    }
  }
  if (raw.seen && typeof raw.seen === 'object' && !Array.isArray(raw.seen)) {
    const now = Date.now();
    for (const [k, exp] of Object.entries(raw.seen)) {
      if (typeof exp !== 'string') continue;
      const t = Date.parse(exp);
      if (!Number.isFinite(t) || t <= now) continue; // expiré → purgé au chargement
      out.seen[String(k).slice(0, 160)] = exp;
    }
  }
  return out;
}

function createStateStore(file) {
  let data = defaultState();
  function load() {
    try {
      data = normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')));
      try { fs.chmodSync(file, 0o600); } catch { /* absent : rien à durcir */ }
    } catch {
      data = defaultState();
    }
  }
  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    // purge des ids vus expirés + plafond (anti-fuite)
    const now = Date.now();
    for (const [k, exp] of Object.entries(data.seen)) {
      const t = Date.parse(exp);
      if (!Number.isFinite(t) || t <= now) delete data.seen[k];
    }
    const keys = Object.keys(data.seen);
    if (keys.length > SEEN_MAX) {
      keys.sort((a, b) => String(data.seen[a]).localeCompare(String(data.seen[b])));
      for (const k of keys.slice(0, keys.length - SEEN_MAX)) delete data.seen[k];
    }
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new Error(`persistance gateway-${KEY}.json impossible: ${String(e && e.message).slice(0, 120)}`);
    }
  }
  load();
  return { file, data, persist, reload: load };
}

/* ================= Client HTTP sortant (node:http/https, netguard, secrets jamais loggués) ================= */

function httpJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(new Error('url invalide')); return; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { reject(new Error('protocole non supporté')); return; }
    if (u.username || u.password) { reject(new Error('credentials dans l’url refusés')); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body != null ? JSON.stringify(body) : null;
    const hdrs = { Accept: 'application/json', ...headers };
    if (payload != null) {
      hdrs['Content-Type'] = 'application/json';
      hdrs['Content-Length'] = Buffer.byteLength(payload);
    }
    // CWE-918 — toutes les requêtes sortantes vont vers la base configurée par l'opérateur
    // (origine de confiance, pattern gateway.js) : une IP littérale y est acceptée telle quelle
    // (sidecar local / mock), un hostname est résolu via safeLookup qui refuse toute IP interne.
    const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1');
    const opts = {
      method,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      headers: hdrs,
      timeout: timeoutMs,
    };
    if (net.isIP(hostLit) === 0) opts.lookup = safeLookup;
    else if (isBlockedIp(hostLit) && !TRUSTED_LITERAL_ORIGINS.has(u.origin)) {
      reject(new Error(`SSRF bloqué : l'hôte « ${u.hostname.slice(0, 120)} » est une adresse interne non autorisée`));
      return;
    }
    const req = mod.request(opts, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= MAX_CAPTURE) chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non JSON */ }
        resolve({ status: res.statusCode || 0, json, text: text.slice(0, 500) });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout API gateway')));
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

// Origines littérales de confiance : la base API configurée (sidecar local, mocks de test).
// Remplie dans register() ; hors de ces origines, une IP littérale interne est refusée.
const TRUSTED_LITERAL_ORIGINS = new Set();

/** sendJson avec headers additionnels (Retry-After…) — mcp.js sendJson ne les propage pas. */
function sendJsonHeaders(res, status, obj, headers = {}) {
  if (res && typeof res.writeHead === 'function') {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(obj));
    return;
  }
  sendJson(res, status, obj); // mock de test
}

/* ================= Feature ================= */

export function register(ctx) {
  const { logger } = ctx;
  const log = (fn, ...args) => { try { if (logger && typeof logger[fn] === 'function') logger[fn](...args); } catch { /* ignore */ } };

  /* ---------- Configuration (env ; secrets jamais loggués) ---------- */
  const botNumber = String(process.env.SIGNAL_BOT_NUMBER || '').trim();
  const base = parseBase(process.env.VIBECODEWEB_SIGNAL_API_BASE, 'http://127.0.0.1:8080');
  if (base) {
    try { TRUSTED_LITERAL_ORIGINS.add(new URL(base).origin); } catch { /* ignore */ }
  }
  const configured = RE_BOT_NUMBER.test(botNumber) && base !== null;
  const webhookSecret = String(process.env.SIGNAL_WEBHOOK_SECRET || '');
  const hmacSecret = String(process.env.SIGNAL_HMAC_SECRET || '');

  /* ---------- État + pairing (fichiers dédiés, 0600 atomique) ---------- */
  const store = createStateStore(path.join(dataDir(ctx), `gateway-${KEY}.json`));
  const state = store.data;
  const pairing = createPairingStore(path.join(dataDir(ctx), `pairing-${KEY}.json`));
  {
    // Migration au boot : les chats déjà mappés passent en approved (DM prouvable : UUID Signal)
    // ou en pending (jamais auto-approuvés) — via migrateFromGateway de pairing.js.
    const wasMigrated = pairing.data.migrated;
    const gwShape = { [KEY]: { chats: {} } };
    for (const [cid, m] of Object.entries(state.chats)) {
      gwShape[KEY].chats[cid] = { title: m.title, isPrivate: m.isPrivate };
    }
    const mig = migrateFromGateway(
      pairing.data,
      gwShape,
      new Date().toISOString(),
      (p, id) => p === KEY && RE_SIGNAL_UUID.test(String(id)) // seul un UUID Signal prouve un DM
    );
    if (!wasMigrated) {
      pairing.persist();
      if (mig.approved > 0) log('info', `gateway ${KEY}: migration — ${mig.approved} chat(s) privé(s) pré-approuvé(s) (by migration)`);
      if (mig.pending > 0) log('warn', `gateway ${KEY}: migration — ${mig.pending} chat(s) non prouvables comme DM → en attente (pending) — ré-approuvez-les explicitement`);
    }
  }
  const pairingDisabled = String(process.env.VIBECODEWEB_PAIRING || '') === '0';
  if (pairingDisabled) log('warn', `gateway ${KEY}: pairing DÉSACTIVÉ (VIBECODEWEB_PAIRING=0) — tout chat peut déclencher un run`);

  /* ---------- Allowlists ---------- */
  // Rooms : CSV dédié + entrées « signal:<id> » du CSV global (ids externes ou internes, normalisés)
  const allowedChats = new Set();
  {
    const add = (raw) => { const id = normalizeChatId(raw); if (id) allowedChats.add(id); };
    for (const part of String(process.env.VIBECODEWEB_GATEWAY_ALLOWED_CHATS || '').split(',')) {
      const t = part.trim();
      if (!t) continue;
      const idx = t.indexOf(':');
      if (idx > 0 && t.slice(0, idx).trim().toLowerCase() === KEY) add(t.slice(idx + 1).trim());
    }
    for (const part of String(process.env.VIBECODEWEB_SIGNAL_ALLOWED_CHATS || '').split(',')) {
      const t = part.trim();
      if (t) add(t);
    }
  }
  const allowlistOn = allowedChats.size > 0;
  const isRoomAllowed = (roomId) => !allowlistOn || allowedChats.has(roomId);
  // Utilisateurs : resolveAllowedUsers (CSV globale + VIBECODEWEB_SIGNAL_ALLOWED_USERS) ; null = aucune
  const allowedUsers = resolveAllowedUsers(process.env, KEY);
  const userGateDenies = (inc) => allowedUsers !== null && !isUserAllowed(allowedUsers, inc && inc.userId);
  // S1b (miroir WhatsApp) : allowlist utilisateurs définie → HMAC OBLIGATOIRE (fail-closed),
  // sinon la seule connaissance du secret de path permettrait d'usurper l'expéditeur.
  const hmacRequired = allowedUsers !== null;
  if (hmacRequired && !hmacSecret) {
    log('warn', `gateway ${KEY}: allowlist utilisateurs définie MAIS SIGNAL_HMAC_SECRET absent — le POST webhook sera REFUSÉ (403, fail-closed)`);
  }

  /* ---------- Gates ---------- */
  const ackedPairing = new Set(); // rooms ayant déjà reçu l'acquittement « en attente » (UNE fois)
  const userDeniedAcked = new Set(); // (room:user) ayant déjà reçu le refus « utilisateur non autorisé »
  const PAIRING_ACK = 'Message bien reçu — en attente d\'approbation par l\'administrateur Skiron.';
  const PAIRING_WELCOME = 'Chat approuvé par l\'administrateur Skiron — vous pouvez maintenant dialoguer avec l’agent.';
  const PAIRING_USER_DENIED = 'Utilisateur non autorisé — ce compte n\'est pas dans l\'allowlist Skiron (VIBECODEWEB_*ALLOWED_USERS).';
  const PAIRING_LOCKED = 'Trop de tentatives de code — demande verrouillée. Contactez l\'administrateur Skiron.';

  const pairingActive = () => !pairingDisabled && gateApplies(pairing.data, true);
  function isSilentRefusal(inc) {
    const isPrivate = inc && inc.isPrivate !== undefined ? Boolean(inc.isPrivate) : true;
    return !isPrivate && pairing.data.config.dmOnly;
  }
  function pairingGateDenies(inc) {
    if (pairingDisabled) return false;
    if (isApproved(pairing.data, KEY, inc.roomId)) return false;
    const isPrivate = inc.isPrivate !== undefined ? Boolean(inc.isPrivate) : true;
    return gateApplies(pairing.data, isPrivate);
  }
  // Gate de LIVRAISON (S1d) : indépendant de enabled (fail-closed), re-vérifié avant tout envoi
  function deliveryGateDenies(roomId, userId) {
    if (!isRoomAllowed(roomId)) return 'not-allowed';
    if (pairingActive() && !isApproved(pairing.data, KEY, roomId)) return 'not-approved';
    if (userId !== undefined && allowedUsers !== null && !isUserAllowed(allowedUsers, userId)) return 'user-not-allowed';
    return null;
  }
  // Re-check TOCTOU au drain / avant réponse de commande
  function gateDeniesAtDrain(roomId, msg) {
    if (!isRoomAllowed(roomId)) return 'not-allowed';
    if (pairingActive() && !isApproved(pairing.data, KEY, roomId)) return 'not-approved';
    if (msg && msg.userId !== undefined && allowedUsers !== null && !isUserAllowed(allowedUsers, msg.userId)) return 'user-not-allowed';
    return null;
  }

  /* ---------- Envoi ---------- */
  async function sendReply(externalId, text) {
    const r = await httpJson(`${base}/v1/send`, {
      method: 'POST',
      body: { number: botNumber, recipients: [String(externalId)], message: String(text).slice(0, TEXT_MAX) },
    });
    if (r.status < 200 || r.status >= 300) throw new Error(`send HTTP ${r.status}`);
  }
  function externalIdOf(roomId) {
    const m = state.chats[roomId];
    return (m && m.externalId) || roomId;
  }
  // Envoi « brut » (protocole de pairing : acquittements/bienvenue) — pas de gate de livraison,
  // miroir de pf.sendReply dans gateway.js ; découpé si > TEXT_MAX. externalIdOpt permet de
  // viser l'id EXTERNE quand le chat n'a pas encore de mapping (gate pairing : l'ack doit partir
  // vers l'id externe, pas vers l'empreinte interne).
  async function sendRaw(roomId, text, externalIdOpt) {
    const ext = externalIdOpt || externalIdOf(roomId);
    for (const chunk of splitText(text, TEXT_MAX)) await sendReply(ext, chunk);
  }
  /**
   * Envoi avec gate de livraison re-vérifié (réponses de run, push /send). Délégation d'abord à
   * sendToPlatform (export stable de gateway.js) si son runtime connaît la plateforme ; repli
   * direct sinon (404/503). Jamais de double envoi : un false de sendToPlatform n'est pas suivi
   * d'un repli. Retourne true si envoyé, false sinon (jamais de throw réseau).
   */
  async function deliver(roomId, text, userId, externalIdOpt) {
    const why = deliveryGateDenies(roomId, userId);
    if (why) {
      auditCall(ctx, KEY, 'gateway.message.dropped', `${KEY}:${roomId}`, 'delivery-gate'); // jamais de contenu
      log('warn', `gateway ${KEY}: livraison vers la room ${roomId} REFUSÉE par le gate (${why}) — aucun envoi`);
      return false;
    }
    const t = String(text ?? '');
    if (!t.trim() || t.length > MAX_SEND_TEXT) return false;
    const ext = externalIdOpt || externalIdOf(roomId);
    try {
      const ok = await sendToPlatform(ctx, KEY, ext, t, userId !== undefined ? { userId } : {});
      return ok === true;
    } catch (e) {
      const st = e && e.status;
      if (st !== 404 && st !== 503) {
        log('warn', `gateway ${KEY}: sendToPlatform a échoué (${st || 'erreur'}) — aucun repli`);
        return false;
      }
      // plateforme inconnue du runtime gateway.js (ou gateway non initialisée) → envoi direct
    }
    try {
      await sendRaw(roomId, t, ext);
      return true;
    } catch (e) {
      log('warn', `gateway ${KEY}: envoi vers la room ${roomId} a échoué:`, String((e && e.message) || e).slice(0, 120));
      return false;
    }
  }

  /* ---------- Mapping room → session + file + drain (miroir lean de gateway.js) ---------- */
  const queues = new Map(); // roomId -> [{ text, userId, isPrivate }]
  const draining = new Set();
  const lastRunAt = new Map();
  const pendingDrain = new Map();
  const runMsgAt = new Map(); // message du run EN COURS (re-check du gate avant réponse)
  const runScope = new Map(); // sessionId -> { runId, seqBefore }

  function effectiveDefaults() {
    const s = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
    const c = ctx.config || {};
    return {
      defaultModel: s.defaultModel || c.defaultModel || '',
      defaultAgent: s.defaultAgent !== undefined ? s.defaultAgent : (c.defaultAgent || ''),
    };
  }

  function ensureRoom(roomId, label, isPrivate, externalId) {
    const chats = state.chats;
    const existing = chats[roomId];
    if (existing && existing.sessionId && ctx.store.getSession(existing.sessionId)) return existing;
    const eff = effectiveDefaults();
    const now = new Date().toISOString();
    const title = `${KEY}: ${String(label || roomId).slice(0, 180)}`;
    const workdir = (ctx.config && ctx.config.homeDir) || dataDir(ctx);
    const session = {
      id: randomUUID(),
      title,
      workdir,
      model: eff.defaultModel,
      agent: eff.defaultAgent || '',
      profile: null,
      projectId: null,
      promptId: null,
      mode: null,
      approvalPolicy: null, // F3 — non figé : résolu au run (platformApprovals[gateway] > défaut)
      kind: 'vibe',
      mistralAgentId: null,
      vibeSessionId: null,
      createdAt: now,
      updatedAt: now,
      activeRunId: null,
      entries: [],
      gateway: KEY,
    };
    ctx.store.insertSession(session);
    chats[roomId] = {
      sessionId: session.id,
      title,
      createdAt: now,
      externalId: externalId || roomId,
      isPrivate: Boolean(isPrivate),
    };
    store.persist();
    auditCall(ctx, KEY, 'gateway.chat.link', roomId, `auto:${session.id}`);
    return chats[roomId];
  }

  function enqueue(roomId, msg) {
    const q = queues.get(roomId) || [];
    while (q.length >= MAX_QUEUE_PER_ROOM) {
      q.shift();
      log('warn', `gateway ${KEY}: file de la room ${roomId} pleine (${MAX_QUEUE_PER_ROOM}) — message le plus ancien jeté`);
    }
    q.push(msg);
    queues.set(roomId, q);
  }

  function dropQueue(roomId, why) {
    queues.delete(roomId);
    auditCall(ctx, KEY, 'gateway.message.dropped', `${KEY}:${roomId}`, why); // jamais de contenu
    log('warn', `gateway ${KEY}: file de la room ${roomId} jetée (${why}) — aucun run`);
  }

  function roomForSession(sessionId) {
    for (const [roomId, m] of Object.entries(state.chats)) {
      if (m && m.sessionId === sessionId) return roomId;
    }
    return null;
  }

  async function drain(roomId) {
    if (draining.has(roomId)) return;
    draining.add(roomId);
    try {
      // TOCTOU — re-check du gate AU DÉBUT du drain : chat révoqué/config basculée → file jetée
      const q0 = queues.get(roomId) || [];
      if (q0.length && gateDeniesAtDrain(roomId, q0[0])) { dropQueue(roomId, 'after-gate-recheck'); return; }
      const mapping = state.chats[roomId];
      if (!mapping || !mapping.sessionId) return;
      const session = ctx.store.getSession(mapping.sessionId);
      if (!session) return;
      if (ctx.vibe.hasActiveRun(session)) return; // le hook onRunFinished relancera drain
      const q = queues.get(roomId) || [];
      if (!q.length) { queues.delete(roomId); return; }
      // rate-limit par room : au moins MIN_RUN_INTERVAL_MS entre deux runs, sinon drain différé
      const wait = MIN_RUN_INTERVAL_MS - (Date.now() - (lastRunAt.get(roomId) || 0));
      if (wait > 0) {
        if (!pendingDrain.has(roomId)) {
          const t = setTimeout(() => {
            pendingDrain.delete(roomId);
            drain(roomId).catch(() => {});
          }, wait);
          if (typeof t.unref === 'function') t.unref();
          pendingDrain.set(roomId, t);
        }
        return;
      }
      // TOCTOU — re-vérifie le gate juste avant startRun
      if (gateDeniesAtDrain(roomId, q[0])) { dropQueue(roomId, 'after-gate-recheck'); return; }
      const msg = q.shift();
      if (q.length) queues.set(roomId, q); else queues.delete(roomId);
      const text = String((msg && msg.text) || '').slice(0, MAX_IN_TEXT);
      if (!text.trim()) {
        log('warn', `gateway ${KEY}: message sans texte de la room ${roomId} ignoré — aucun run`);
        return;
      }
      lastRunAt.set(roomId, Date.now());
      runMsgAt.set(roomId, msg);
      const seqBefore = typeof ctx.store.countEntries === 'function' ? ctx.store.countEntries(session.id) : 0;
      try {
        const runId = await ctx.vibe.startRun(session, text, { ip: KEY, gateway: KEY });
        runScope.set(session.id, { runId: runId != null ? String(runId) : null, seqBefore });
        auditCall(ctx, KEY, 'gateway.message', roomId, `len:${text.length}`); // jamais le contenu
      } catch (err) {
        if (err && err.code === 'conflict') {
          if (runMsgAt.get(roomId) === msg) runMsgAt.delete(roomId);
          runScope.delete(session.id);
          queues.set(roomId, [msg, ...q]);
          return;
        }
        runScope.delete(session.id);
        throw err;
      }
    } finally {
      draining.delete(roomId);
    }
  }

  /* ---------- Commandes bot minimales (pas de run) ---------- */
  async function handleCommand(roomId, inc) {
    const raw = String(inc.text || '').trim();
    const cmd = (raw.split(/\s+/)[0] || '').toLowerCase();
    const mapping = state.chats[roomId];
    const reply = async (text) => {
      // S1d — re-check du gate AVANT la réponse (révocation entre-temps → aucune réponse)
      if (gateDeniesAtDrain(roomId, inc)) {
        auditCall(ctx, KEY, 'gateway.message.dropped', `${KEY}:${roomId}`, 'after-gate-recheck');
        return;
      }
      await sendRaw(roomId, text, inc.externalId).catch(() => {});
    };
    if (cmd === '/help' || cmd === '/start') {
      await reply(`Commandes ${KEY} : /help — aide, /status — état de la room, /stop — arrêt du run en cours. Tout autre message lance un run sur la session liée.`);
      auditCall(ctx, KEY, 'gateway.command', `${KEY}:${roomId}`, 'help');
      return;
    }
    if (cmd === '/status') {
      const approved = isApproved(pairing.data, KEY, roomId);
      await reply(`Room ${roomId} — ${KEY} : configurée=${configured}, activée=${state.enabled}, approuvée=${approved}, session=${mapping && mapping.sessionId ? mapping.sessionId : 'aucune'}.`);
      auditCall(ctx, KEY, 'gateway.command', `${KEY}:${roomId}`, 'status');
      return;
    }
    if (cmd === '/stop') {
      const session = mapping && mapping.sessionId ? ctx.store.getSession(mapping.sessionId) : null;
      const stopped = session && typeof ctx.vibe.stopSession === 'function' ? Boolean(ctx.vibe.stopSession(session)) : false;
      await reply(stopped ? 'Run arrêté.' : 'Aucun run actif sur cette room.');
      auditCall(ctx, KEY, 'gateway.command', `${KEY}:${roomId}`, stopped ? 'stop-ok' : 'stop-none');
      return;
    }
    await reply(`Commande inconnue — /help pour la liste.`);
    auditCall(ctx, KEY, 'gateway.command', `${KEY}:${roomId}`, 'unknown');
  }

  /* ---------- Pipeline entrant ---------- */
  async function handleIncoming(inc, opts = {}) {
    if (!inc || typeof inc !== 'object') return;
    const roomId = String(inc.roomId || '');
    if (!RE_ID.test(roomId)) return;
    // H2 — allowlist rooms : hors liste → ignoré (pas de ensureRoom, pas de run, pas de réponse)
    if (!isRoomAllowed(roomId)) {
      log('warn', `gateway ${KEY}: message entrant ignoré — room ${roomId} non autorisée (allowlist chats)`);
      auditCall(ctx, KEY, 'gateway.message.denied', `${KEY}:${roomId}`, 'not-allowed'); // jamais de contenu
      return;
    }
    // Allowlist utilisateurs : vérifiée sur CHAQUE message, même dans un chat approuvé
    if (userGateDenies(inc)) {
      auditCall(ctx, KEY, 'gateway.message.denied', `${KEY}:${roomId}`, 'user-not-allowed');
      log('warn', `gateway ${KEY}: message entrant ignoré — utilisateur hors allowlist, room ${roomId}`);
      if (!isSilentRefusal(inc)) {
        const dk = `${roomId}:u:${inc.userId != null ? String(inc.userId) : '-'}`;
        if (!userDeniedAcked.has(dk)) {
          userDeniedAcked.add(dk);
          await sendRaw(roomId, PAIRING_USER_DENIED, inc.externalId).catch(() => {});
        }
      }
      return;
    }
    // Pairing : chat non approuvé + barrière active → pending + acquittement UNE fois, AUCUN run
    if (pairingGateDenies(inc)) {
      const key = pairingKey(KEY, roomId);
      const codeCandidate = String(inc.text || '').trim();
      if (pairing.data.pending[key] && RE_PAIRING_CODE.test(codeCandidate)) {
        const v = verifyPendingCode(pairing.data, KEY, roomId, codeCandidate, new Date().toISOString());
        pairing.persist();
        auditCall(ctx, KEY, 'gateway.pairing.verify', key, v.ok ? 'ok' : v.reason); // jamais le code
        if (v.ok) {
          ackedPairing.delete(key);
          log('info', `gateway ${KEY}: chat ${roomId} approuvé par code de pairing (by code)`);
          if (configured) await sendRaw(roomId, PAIRING_WELCOME, inc.externalId).catch(() => {});
        } else if (v.reason === 'locked') {
          log('warn', `gateway ${KEY}: chat ${roomId} verrouillé après ${MAX_CODE_ATTEMPTS} échecs de code (anti bruteforce)`);
          if (!isSilentRefusal(inc)) await sendRaw(roomId, PAIRING_LOCKED, inc.externalId).catch(() => {});
        } else if (v.reason === 'expired') {
          log('info', `gateway ${KEY}: demande de pairing de ${roomId} expirée — purgée, code refusé`);
        }
        return; // AUCUN run dans tous les cas
      }
      const { entry, created, reason } = registerPending(pairing.data, {
        platform: KEY,
        chatId: roomId,
        label: inc.label,
        userId: inc.userId,
      });
      if (entry) {
        pairing.persist();
        auditCall(ctx, KEY, 'gateway.pairing.pending', key, created ? 'new' : 'seen');
        log('info', `gateway ${KEY}: chat ${roomId} en attente d'approbation admin (demande ${created ? 'créée' : 'mise à jour'})`);
        if ((created || !ackedPairing.has(key)) && !isSilentRefusal(inc)) {
          ackedPairing.add(key);
          await sendRaw(roomId, PAIRING_ACK, inc.externalId).catch(() => {});
        }
      } else {
        auditCall(ctx, KEY, 'gateway.pairing.pending', key, reason || 'refused');
        log('warn', `gateway ${KEY}: demande de pairing pour ${roomId} non enregistrée (max ${MAX_PENDING_PER_PLATFORM} en attente par plateforme)`);
      }
      return; // aucun run, pas de ensureRoom
    }
    const rawText = String(inc.text || '');
    if (rawText.trim().startsWith('/')) {
      await handleCommand(roomId, inc);
      return;
    }
    ensureRoom(roomId, inc.label, inc.isPrivate, inc.externalId);
    const text = rawText.slice(0, MAX_IN_TEXT);
    if (!text.trim()) return;
    enqueue(roomId, { text, userId: inc.userId, isPrivate: inc.isPrivate });
    auditCall(ctx, KEY, 'gateway.message.in', `${KEY}:${roomId}`, `len:${text.length}`); // jamais le contenu
    if (!opts.deferDrain) await drain(roomId);
  }

  /* ---------- Hook fin de run : dernière réponse assistant → room, puis drain ---------- */
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session, runState) => {
      const roomId = session ? roomForSession(session.id) : null;
      if (!roomId) return;
      (async () => {
        // TOCTOU — re-vérifie le gate AVANT d'envoyer la réponse (révocation mid-run)
        const runMsg = runMsgAt.get(roomId) || null;
        runMsgAt.delete(roomId);
        if (gateDeniesAtDrain(roomId, runMsg)) { dropQueue(roomId, 'after-gate-recheck'); return; }
        const scope = runScope.get(session.id) || null;
        runScope.delete(session.id);
        const runId = scope && scope.runId ? scope.runId : null;
        const seqBefore = scope && Number.isInteger(scope.seqBefore) ? scope.seqBefore : 0;
        try {
          if (runState === 'done' || runState === 'stopped') {
            const text = lastRunAssistantText(ctx, ctx.store, session.id, runId, seqBefore) || 'run terminé sans réponse';
            await deliver(roomId, text, runMsg ? runMsg.userId : undefined);
          } else if (runState === 'error') {
            await deliver(roomId, 'Le run a terminé en erreur — voir le détail dans Skiron.', runMsg ? runMsg.userId : undefined);
          }
        } catch (e) {
          log('warn', `gateway ${KEY}: envoi réponse impossible:`, String((e && e.message) || e).slice(0, 120));
        }
        const q = queues.get(roomId) || [];
        if (q.length && gateDeniesAtDrain(roomId, q[0])) { dropQueue(roomId, 'after-gate-recheck'); return; }
        await drain(roomId);
      })().catch(() => {});
    });
  }

  /* ---------- Webhook public (rate-limit + secret de path + HMAC) ---------- */
  const webhookLimited = createRateLimiter({ windowMs: WEBHOOK_RL_WINDOW_MS, max: WEBHOOK_RL_MAX });
  const seenHas = (k) => {
    const exp = state.seen[k];
    if (!exp) return false;
    const t = Date.parse(exp);
    if (!Number.isFinite(t) || t <= Date.now()) { delete state.seen[k]; return false; }
    return true;
  };
  const seenMark = (k) => { state.seen[k] = new Date(Date.now() + SEEN_TTL_MS).toISOString(); };

  function webhookGate(params, ip, { post = false } = {}) {
    const who = String(ip || '-');
    const aud = (reason) => auditCall(ctx, who, 'gateway.webhook', `${KEY}:post`, reason);
    if (webhookLimited(who)) {
      aud('rate_limited');
      return { ok: false, status: 429, code: 'rate_limited', message: `trop de requêtes (max ${WEBHOOK_RL_MAX} req/min/IP)`, headers: { 'Retry-After': '60' } };
    }
    if (!secretEq(String((params && params.secret) || ''), webhookSecret)) {
      aud('forbidden');
      return { ok: false, status: 403, code: 'forbidden', message: 'secret invalide' };
    }
    if (!state.enabled) {
      aud('disabled');
      return { ok: false, status: 404, code: 'not_found', message: `webhook ${KEY} désactivé (plateforme off)` };
    }
    if (post) {
      if (!configured) {
        aud('not_configured');
        return { ok: false, status: 503, code: 'not_configured', message: 'SIGNAL_BOT_NUMBER / VIBECODEWEB_SIGNAL_API_BASE non configurés' };
      }
      if (hmacRequired && !hmacSecret) {
        aud('missing_hmac_secret');
        return { ok: false, status: 403, code: 'forbidden', message: 'SIGNAL_HMAC_SECRET requis (allowlist utilisateurs définie) — webhook refusé (fail-closed)' };
      }
    }
    return { ok: true };
  }

  /* ---------- Routes ---------- */
  const P = `/api/gateway/${KEY}`;

  ctx.app.get(`${P}/status`, wrap(ctx, 'GET', `${P}/status`, async (c) => {
    sendJson(c.res, 200, {
      [KEY]: {
        configured,
        enabled: state.enabled,
        initialized: state.initialized,
        polling: false,
        webhook: configured && Boolean(webhookSecret),
        chats: Object.values(state.chats).filter((m) => m && m.sessionId).length,
      },
    });
  }));

  ctx.app.post(`${P}/toggle`, wrap(ctx, 'POST', `${P}/toggle`, async (c) => {
    if (!configured) throw new HttpError(503, 'not_configured', 'SIGNAL_BOT_NUMBER / VIBECODEWEB_SIGNAL_API_BASE non configurés côté serveur');
    const body = c.body || {};
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    const wasOn = state.enabled;
    state.enabled = body.enabled;
    // webhook-driven : rien à snapshoter — première activation → initialisé (miroir whatsapp)
    if (body.enabled && !wasOn && !state.initialized) state.initialized = true;
    store.persist();
    auditCall(ctx, c.ip, 'gateway.toggle', KEY, body.enabled ? 'on' : 'off');
    sendJson(c.res, 200, { [KEY]: { configured, enabled: state.enabled, initialized: state.initialized, polling: false, webhook: configured && Boolean(webhookSecret), chats: Object.values(state.chats).filter((m) => m && m.sessionId).length } });
  }));

  ctx.app.get(`${P}/chats`, wrap(ctx, 'GET', `${P}/chats`, async (c) => {
    const list = Object.entries(state.chats)
      .filter(([id, m]) => m && m.sessionId && RE_ID.test(id))
      .map(([chatId, m]) => ({ chatId, sessionId: m.sessionId, title: m.title || null, createdAt: m.createdAt || null, externalId: m.externalId || null }))
      .sort((a, b) => a.chatId.localeCompare(b.chatId));
    sendJson(c.res, 200, { chats: list });
  }));

  ctx.app.post(`${P}/chats`, wrap(ctx, 'POST', `${P}/chats`, async (c) => {
    const body = c.body || {};
    const chatId = normalizeChatId(body.chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const externalId = String(body.chatId).trim().slice(0, 128);
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !RE_ID.test(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!ctx.store.getSession(body.sessionId)) throw new HttpError(400, 'bad_request', 'sessionId inconnu');
      state.chats[chatId] = { sessionId: body.sessionId, title: `${KEY}: ${chatId}`, createdAt: new Date().toISOString(), externalId };
    } else {
      ensureRoom(chatId, body.label || externalId, true, externalId);
    }
    store.persist();
    const m = state.chats[chatId];
    auditCall(ctx, c.ip, 'gateway.chat.link', `${KEY}:${chatId}`, m.sessionId);
    sendJson(c.res, 201, { chat: { chatId, sessionId: m.sessionId, title: m.title, externalId: m.externalId || null } });
  }));

  ctx.app.delete(`${P}/chats/:chatId`, wrap(ctx, 'DELETE', `${P}/chats/:chatId`, async (c) => {
    const chatId = normalizeChatId(c.params.chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const chats = state.chats;
    if (!chats[chatId] || !chats[chatId].sessionId) throw new HttpError(404, 'not_found', 'room non mappée');
    const sessionId = chats[chatId].sessionId;
    delete chats[chatId];
    queues.delete(chatId);
    const pd = pendingDrain.get(chatId);
    if (pd) { clearTimeout(pd); pendingDrain.delete(chatId); }
    lastRunAt.delete(chatId);
    runMsgAt.delete(chatId);
    store.persist();
    auditCall(ctx, c.ip, 'gateway.chat.unlink', `${KEY}:${chatId}`, sessionId);
    sendJson(c.res, 200, { ok: true });
  }));

  // Test manuel : simule un message entrant (sans appeler la plateforme)
  ctx.app.post(`${P}/test`, wrap(ctx, 'POST', `${P}/test`, async (c) => {
    const body = c.body || {};
    const chatId = normalizeChatId(body.chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > MAX_IN_TEXT) throw new HttpError(400, 'bad_request', `text requis (1..${MAX_IN_TEXT} car.)`);
    await handleIncoming({
      roomId: chatId,
      externalId: String(body.chatId).trim().slice(0, 128),
      text: text.slice(0, MAX_IN_TEXT),
      label: body.label || String(body.chatId).trim().slice(0, 180),
      isPrivate: body.isPrivate !== undefined ? Boolean(body.isPrivate) : true,
      userId: body.userId !== undefined ? String(body.userId) : undefined,
    });
    const depth = (queues.get(chatId) || []).length;
    auditCall(ctx, c.ip, 'gateway.test', `${KEY}:${chatId}`, `len:${text.length}`); // jamais le contenu
    sendJson(c.res, 202, { enqueued: depth > 0, queueDepth: depth });
  }));

  // Envoi PUSH direct vers une room (sans run) — gate de livraison re-vérifié (403 delivery_gate)
  ctx.app.post(`${P}/send`, wrap(ctx, 'POST', `${P}/send`, async (c) => {
    if (!configured) throw new HttpError(503, 'not_configured', `plateforme ${KEY} non configurée`);
    const body = c.body || {};
    const chatId = normalizeChatId(body.chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > TEXT_MAX) throw new HttpError(400, 'bad_request', `text requis (1..${TEXT_MAX} car.)`);
    const why = deliveryGateDenies(chatId, undefined);
    if (why) {
      auditCall(ctx, KEY, 'gateway.message.dropped', `${KEY}:${chatId}`, 'delivery-gate'); // jamais de contenu
      log('warn', `gateway ${KEY}: livraison vers la room ${chatId} REFUSÉE par le gate (${why}) — aucun envoi`);
      throw new HttpError(403, 'delivery_gate', `livraison refusée par le gate (${why})`);
    }
    const ok = await deliver(chatId, text, undefined, String(body.chatId).trim().slice(0, 128));
    if (!ok) {
      auditCall(ctx, c.ip, 'gateway.send', `${KEY}:${chatId}`, 'send_failed');
      throw new HttpError(502, 'send_failed', `envoi vers ${KEY} impossible`);
    }
    auditCall(ctx, c.ip, 'gateway.send', `${KEY}:${chatId}`, `len:${text.length}`); // jamais le contenu
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- Routes pairing admin (état dédié pairing-signal.json) ---------- */

  ctx.app.get(`${P}/pairing`, wrap(ctx, 'GET', `${P}/pairing`, async (c) => {
    const pruned = pruneExpiredPending(pairing.data);
    if (pruned > 0) pairing.persist();
    sendJson(c.res, 200, {
      config: pairing.data.config,
      pending: listPending(pairing.data),
      approved: listApproved(pairing.data),
    });
  }));

  ctx.app.patch(`${P}/pairing/config`, wrap(ctx, 'PATCH', `${P}/pairing/config`, async (c) => {
    const r = applyConfigPatch(pairing.data.config, c.body || {});
    if (!r.ok) throw new HttpError(400, 'bad_request', r.error);
    pairing.data.config = r.config;
    pairing.persist();
    auditCall(ctx, c.ip, 'pairing.config', KEY, 'ok');
    sendJson(c.res, 200, { config: pairing.data.config });
  }));

  ctx.app.post(`${P}/pairing/approve`, wrap(ctx, 'POST', `${P}/pairing/approve`, async (c) => {
    const body = c.body || {};
    const chatId = normalizeChatId(body.chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const key = pairingKey(KEY, chatId);
    const approved = approveChat(pairing.data, KEY, chatId, { by: 'admin', label: body.label });
    pairing.persist();
    ackedPairing.delete(key);
    auditCall(ctx, c.ip, 'pairing.approve', key, 'ok');
    if (configured) await sendRaw(chatId, PAIRING_WELCOME, String(body.chatId).trim().slice(0, 128)).catch(() => {});
    sendJson(c.res, 200, { approved });
  }));

  ctx.app.post(`${P}/pairing/reject`, wrap(ctx, 'POST', `${P}/pairing/reject`, async (c) => {
    const chatId = normalizeChatId((c.body || {}).chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const had = rejectPending(pairing.data, KEY, chatId);
    if (!had) throw new HttpError(404, 'not_found', 'aucune demande en attente pour ce chat');
    pairing.persist();
    auditCall(ctx, c.ip, 'pairing.reject', pairingKey(KEY, chatId), 'ok');
    sendJson(c.res, 200, { ok: true });
  }));

  ctx.app.delete(`${P}/pairing/approved/:chatId`, wrap(ctx, 'DELETE', `${P}/pairing/approved/:chatId`, async (c) => {
    const chatId = normalizeChatId(c.params.chatId);
    if (!chatId) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const had = revokeApproved(pairing.data, KEY, chatId);
    if (!had) throw new HttpError(404, 'not_found', 'chat non approuvé');
    pairing.persist();
    // purge file + drain différé de la room (miroir DELETE chats)
    queues.delete(chatId);
    const pd = pendingDrain.get(chatId);
    if (pd) { clearTimeout(pd); pendingDrain.delete(chatId); }
    lastRunAt.delete(chatId);
    runMsgAt.delete(chatId);
    auditCall(ctx, c.ip, 'pairing.revoke', pairingKey(KEY, chatId), 'ok');
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- Webhook public ---------- */
  ctx.app.post(`${P}/webhook/:secret`, async (c) => {
    const { res, params, body, req, ip } = c;
    // Gate SANS lecture du corps : quand la requête passe par le core, le hook preBody l'a DÉJÀ
    // exécuté (req.__gwSignalGateOk) ; on ne la rejoue que pour un appel direct du handler (test).
    if (!req || !req.__gwSignalGateOk) {
      const g = webhookGate(params, ip, { post: true });
      if (!g.ok) {
        sendJsonHeaders(res, g.status, { error: g.code, message: g.message }, g.headers || {});
        return;
      }
    }
    // HMAC sur le corps BRUT (req.rawBody posé par le core AVANT JSON.parse) — fail-closed
    if (hmacSecret && !verifyHmac(req, hmacSecret)) {
      auditCall(ctx, ip, 'gateway.webhook', `${KEY}:post`, 'bad_signature');
      sendJsonHeaders(res, 403, { error: 'forbidden', message: 'signature X-Skiron-Signature-256 absente ou invalide' });
      return;
    }
    // Dédup SYNCHRONE (persistée AVANT la réponse : ferme la course entre POST concurrents)
    const extracted = extractWebhookMessages(body);
    const accepted = [];
    let dup = 0;
    for (const item of extracted) {
      const k = item.msgId ? `${KEY}:${item.msgId}` : (item.fallbackHash ? `${KEY}:sha256:${item.fallbackHash}` : null);
      if (!k) { dup++; continue; } // fail-closed : aucune clé stable → ignoré
      if (seenHas(k)) { dup++; continue; }
      seenMark(k);
      accepted.push(item.inc);
    }
    if (dup > 0) auditCall(ctx, ip, 'gateway.webhook', `${KEY}:post`, `duplicates:${dup}`); // jamais d'id ni contenu
    store.persist();
    // Phase 1 (await) : gates + commandes + mapping + enqueue ; les runs sont DIFFÉRÉS
    const rooms = new Set();
    try {
      for (const inc of accepted) {
        await handleIncoming(inc, { deferDrain: true });
        rooms.add(String(inc.roomId));
      }
    } catch (e) {
      log('warn', `gateway ${KEY}: payload illisible:`, String((e && e.message) || e).slice(0, 120));
    }
    sendJson(res, 200, { ok: true, processed: accepted.length });
    // Phase 2 (async, APRÈS le 200) : drain des rooms → runs lancés
    void (async () => {
      for (const roomId of rooms) {
        try { await drain(roomId); } catch (e) {
          log('warn', `gateway ${KEY}: drain async a échoué:`, String((e && e.message) || e).slice(0, 120));
        }
      }
      auditCall(ctx, ip, 'gateway.webhook', `${KEY}:post`, `messages:${accepted.length}`); // jamais de contenu
    })();
  }, {
    public: true, // route publique (le sidecar n'envoie ni cookie ni X-Requested-With)
    maxBody: WEBHOOK_MAX_BODY, // 413 au-delà, APRÈS les checks preBody
    // Checks SANS lecture du corps : rate-limit → secret de path → désactivée → non configuré →
    // HMAC requis absent. Si le gate refuse, le core répond sans lire le corps.
    preBody: (req, params, ip) => {
      const g = webhookGate(params, ip, { post: true });
      if (g.ok) {
        req.__gwSignalGateOk = true; // le handler ne recomptera pas le rate-limit
        return null;
      }
      return g;
    },
  });

  /* ---------- Logs de boot (jamais de secret) ---------- */
  if (configured) {
    log('info', `gateway ${KEY}: configurée (webhook ${webhookSecret ? 'avec secret de path' : 'SANS secret de path — refusé 403'}, hmac ${hmacSecret ? 'actif' : 'absent'}, enabled=${state.enabled}, rooms=${Object.keys(state.chats).length})`);
  } else {
    log('info', `gateway ${KEY}: non configurée (SIGNAL_BOT_NUMBER absent/invalide ou VIBECODEWEB_SIGNAL_API_BASE invalide)`);
  }
  if (allowlistOn) log('info', `gateway ${KEY}: allowlist rooms active — ${allowedChats.size} room(s) autorisée(s)`);
  if (allowedUsers) log('info', `gateway ${KEY}: allowlist utilisateurs active — ${allowedUsers.size} userId autorisé(s)`);
}

/* Exportés pour les tests unitaires du bloc (sans effet au chargement). */
export const __test = {
  KEY,
  RE_SIGNAL_UUID,
  RE_BOT_NUMBER,
  TEXT_MAX,
  MAX_IN_TEXT,
  parseBase,
  normalizeChatId,
  secretEq,
  verifyHmac,
  createRateLimiter,
  splitText,
  canonicalJson,
  fallbackSeenHash,
  extractWebhookMessages,
  defaultState,
  normalizeState,
  createStateStore,
};
