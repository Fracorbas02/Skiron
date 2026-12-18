/**
 * src/features/gateway-matrix.js — Bloc B2 (CONTRACT-FEATURES.md) : plateforme « matrix ».
 *
 * Matrix (Client-Server API d'un homeserver) : pas de webhook sortant natif (les appservices
 * sont le mécanisme inverse) — les entrants arrivent donc par POLLING du endpoint /sync, comme
 * Telegram/Discord/Slack. L'exigence « webhook signé HMAC si la plateforme l'exige » ne
 * s'applique pas : Matrix ne l'exige pas (et ne l'offre pas).
 *
 *   - Env : MATRIX_ACCESS_TOKEN (secret : jamais persisté, jamais loggué/audité — le filtre
 *     générique « TOKEN » de sanitizedChildEnv le retire de l'env des process fils),
 *     VIBECODEWEB_MATRIX_API_BASE (défaut https://matrix-client.matrix.org ; http accepté
 *     uniquement vers une IP littérale — mock de test ; tout hostname exige https et sa
 *     résolution DNS passe par safeLookup/netguard), MATRIX_USER_ID (optionnel — sinon résolu
 *     une fois via /account/whoami, pour ignorer les messages du bot lui-même),
 *     VIBECODEWEB_GATEWAY_POLL_SEC (défaut 5, min 1, max 3600, partagé avec gateway.js).
 *   - Lecture : GET <base>/_matrix/client/v3/sync?since=<next_batch>&timeout=<ms> (Bearer) ;
 *     curseur next_batch persisté ; PREMIÈRE activation → snapshot du curseur à « maintenant "
 *     SANS traiter l'historique (fail-closed : initialized reste false si le snapshot échoue,
 *     nouvel essai au tick suivant) ; garde de réentrance sur le poll ; seuls les événements
 *     m.room.message / m.text des rooms jointes sont traités ; messages du bot ignorés ;
 *     dédup par event_id (48 h).
 *   - Écriture : PUT <base>/_matrix/client/v3/rooms/<roomId encodé>/send/m.room.message/<txnId>
 *     { msgtype:"m.text", body } (Bearer) ; txnId = uuid ; découpé si > TEXT_MAX.
 *
 * chatId interne : conforme RE_ID ^[A-Za-z0-9_-]{1,64}$ (clés pairing + params de route). Un id
 * de room Matrix « !<opaque>:<hs> » n'y conforma JAMAIS (« ! », « : ») → remplacée par son
 * empreinte sha256 salée (64 hex), déterministe ; l'id externe est conservé dans l'entrée de
 * chat (externalId) pour l'envoi et l'affichage. isPrivate = false par défaut (conservateur,
 * comme Discord : un salon Matrix n'est pas prouvable comme DM depuis /sync).
 *
 * Pairing & ACL (src/core/pairing.js, état dédié data/pairing-matrix.json 0600 — fichier séparé
 * de data/pairing.json de gateway.js pour éviter toute course d'écriture entre modules) :
 *   - gate sur TOUS les chats quand pairingRequired && !allowAllUsers (VIBECODEWEB_PAIRING=0
 *     désactive) : chat non approuvé → pending (code 6 car. crypto.randomInt, TTL 1 h, lockout
 *     15 min après 5 échecs, codeEquals temps constant) + acquittement UNE fois, AUCUN run ;
 *     dmOnly:true → salon non approuvé refusé SILENCIEUSEMENT ;
 *   - un message qui EST un code de 6 car. dans un chat en attente = tentative de vérification ;
 *   - allowlist rooms : VIBECODEWEB_MATRIX_ALLOWED_CHATS (CSV) + entrées « matrix:<id> » de
 *     VIBECODEWEB_GATEWAY_ALLOWED_CHATS ; allowlist utilisateurs : resolveAllowedUsers (CSV
 *     VIBECODEWEB_MATRIX_ALLOWED_USERS + globale), vérifiée sur CHAQUE message ;
 *   - gate de LIVRAISON re-vérifié avant tout envoi de réponse de run ou push /send — indépendant
 *     de enabled (fail-closed), audité « gateway.message.dropped / delivery-gate ».
 *
 * Routes (kit mcp.js : auth + CSRF + audit) — enregistrées AVANT gateway.js (ordre alphabétique :
 * « gateway-matrix.js » < « gateway.js »), donc les chemins littéraux priment sur les routes
 * génériques « /api/gateway/:platform/… » de gateway.js pour la plateforme matrix :
 *   GET    /api/gateway/matrix/status
 *   POST   /api/gateway/matrix/toggle {enabled}          (503 si non configuré ; 1ʳᵉ activation → snapshot)
 *   GET    /api/gateway/matrix/chats
 *   POST   /api/gateway/matrix/chats {chatId, sessionId?, label?}   → 201
 *   DELETE /api/gateway/matrix/chats/:chatId             (unlink, session conservée)
 *   POST   /api/gateway/matrix/test {chatId, text, label?, isPrivate?, userId?} → 202
 *   POST   /api/gateway/matrix/send {chatId, text}       (push sans run ; 403 delivery_gate ; 503 si non configuré)
 *   GET    /api/gateway/matrix/pairing                   → { config, pending (avec codes), approved }
 *   PATCH  /api/gateway/matrix/pairing/config {allowAllUsers?, pairingRequired?, dmOnly?}
 *   POST   /api/gateway/matrix/pairing/approve {chatId}  (+ message de bienvenue)
 *   POST   /api/gateway/matrix/pairing/reject {chatId}
 *   DELETE /api/gateway/matrix/pairing/approved/:chatId  (révoque + purge file/drain de la room)
 *
 * Envoi : deliver() délègue D'ABORD à sendToPlatform (export stable de gateway.js, importé en
 * lecture seule) — si le runtime de gateway.js connaît la plateforme (bloc B1) ; sinon (404/503)
 * repli sur l'envoi direct du module (gate local déjà vérifié). Jamais de double envoi.
 *
 * Persistance : data/gateway-matrix.json (0600, atomique tmp+rename) =
 *   { enabled, initialized, nextBatch, botUserId, chats: { "<chatId>": { sessionId, title,
 *     createdAt, externalId, isPrivate } }, seen: { "<event_id>": "<expiresAt ISO>" } }.
 * AUCUN contenu de message ni secret n'est jamais loggué/audité (longueurs uniquement).
 *
 * Zéro dépendance externe — Node >= 22, stdlib uniquement. Voir CONTRACT.md §5/§20 et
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

const KEY = 'matrix';
const MAX_IN_TEXT = 20_000; // message entrant tronqué
const TEXT_MAX = 4_000; // plafond d'un message sortant (découpé au-delà pour les réponses de run)
const MAX_SEND_TEXT = 100_000; // plafond dur d'un envoi
const HTTP_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 1_000_000;
const MAX_QUEUE_PER_ROOM = 5; // plafond de la file par room (au-delà, le plus ancien est jeté + warn)
const MIN_RUN_INTERVAL_MS = 3_000; // délai minimum entre deux runs d'une même room
const SEEN_TTL_MS = 48 * 3600 * 1000; // purge des event_id vus (48 h)
const SEEN_MAX = 5000;
const SYNC_EVENTS_MAX = 100; // plafond d'événements timeline traités par room et par poll
const SYNC_TIMEOUT_MAX_MS = 30_000; // long-poll /sync plafonné à 30 s

/* ================= Helpers purs (exportés via __test pour les tests unitaires) ================= */

/**
 * Base API opérateur : http(s) sans credentials ; http n'est accepté que vers une IP LITTÉRALE
 * (mock de test) — tout hostname exige https (règle SSRF du contrat §5) ; la résolution DNS d'un
 * hostname passe de toute façon par safeLookup (netguard) à chaque appel.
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

/** pollSec partagé (VIBECODEWEB_GATEWAY_POLL_SEC, défaut 5, min 1, max 3600). */
function parsePollSec(raw) {
  const n = Number(String(raw || '').trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(Math.max(Math.floor(n), 1), 3600);
}

/**
 * chatId interne conforme RE_ID : id externe déjà conforme → tel quel ; sinon empreinte sha256
 * salée (64 hex, dans RE_ID) — cas de TOUTE room Matrix « !…:hs ». Déterministe.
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

/**
 * Extraction des messages d'une réponse /sync (sans traitement) : rooms jointes → timeline →
 * événements m.room.message de msgtype m.text. Messages du bot (sender === botUserId) ignorés,
 * autres types d'événements ignorés. isPrivate = false (conservateur). Plafonné à SYNC_EVENTS_MAX
 * événements par room (les plus récents sont dans la timeline).
 */
function extractSyncEvents(sync, botUserId) {
  const out = [];
  const rooms = sync && sync.rooms && typeof sync.rooms === 'object' ? sync.rooms : {};
  const join = rooms.join && typeof rooms.join === 'object' ? rooms.join : {};
  for (const [roomId, room] of Object.entries(join)) {
    if (!room || typeof room !== 'object') continue;
    const timeline = room.timeline && typeof room.timeline === 'object' ? room.timeline : {};
    const events = Array.isArray(timeline.events) ? timeline.events : [];
    const internalId = normalizeChatId(roomId);
    if (!internalId) continue;
    let taken = 0;
    for (const e of events) {
      if (taken >= SYNC_EVENTS_MAX) break;
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (e.type !== 'm.room.message') continue;
      const content = e.content && typeof e.content === 'object' ? e.content : {};
      if (content.msgtype !== 'm.text') continue;
      if (typeof content.body !== 'string' || !content.body.trim()) continue;
      const sender = typeof e.sender === 'string' ? e.sender : '';
      if (botUserId && sender === botUserId) continue; // messages du bot ignorés
      const eventId = typeof e.event_id === 'string' && e.event_id ? e.event_id.slice(0, 128) : null;
      if (!eventId) continue; // fail-closed : pas de clé de dédup stable → ignoré
      taken++;
      out.push({
        msgId: eventId,
        inc: {
          roomId: internalId,
          externalId: String(roomId).slice(0, 128),
          text: content.body.slice(0, MAX_IN_TEXT),
          label: String(roomId).slice(0, 180),
          isPrivate: false, // conservateur : un salon Matrix n'est pas prouvable comme DM
          userId: sender || null,
        },
      });
    }
  }
  return out;
}

/* ================= État persistant data/gateway-matrix.json (0600, atomique) ================= */

function defaultState() {
  return { enabled: false, initialized: false, nextBatch: null, botUserId: null, chats: {}, seen: {} };
}

function normalizeState(raw) {
  const out = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.enabled = raw.enabled === true;
  out.initialized = raw.initialized === true;
  if (typeof raw.nextBatch === 'string' && raw.nextBatch) out.nextBatch = raw.nextBatch.slice(0, 256);
  if (typeof raw.botUserId === 'string' && raw.botUserId) out.botUserId = raw.botUserId.slice(0, 256);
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

// Origines littérales de confiance : la base API configurée (mock de test). Remplie dans register().
const TRUSTED_LITERAL_ORIGINS = new Set();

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
    // (origine de confiance, pattern gateway.js) : IP littérale acceptée telle quelle (mock),
    // hostname résolu via safeLookup qui refuse toute IP interne.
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

/* ================= Feature ================= */

export function register(ctx) {
  const { logger } = ctx;
  const log = (fn, ...args) => { try { if (logger && typeof logger[fn] === 'function') logger[fn](...args); } catch { /* ignore */ } };

  /* ---------- Configuration (env ; secrets jamais loggués) ---------- */
  const token = String(process.env.MATRIX_ACCESS_TOKEN || '');
  const base = parseBase(process.env.VIBECODEWEB_MATRIX_API_BASE, 'https://matrix-client.matrix.org');
  if (base) {
    try { TRUSTED_LITERAL_ORIGINS.add(new URL(base).origin); } catch { /* ignore */ }
  }
  const configured = Boolean(token) && base !== null;
  const auth = { Authorization: `Bearer ${token}` };
  const pollSec = parsePollSec(process.env.VIBECODEWEB_GATEWAY_POLL_SEC) || 5;
  const syncTimeoutMs = Math.min(Math.max(pollSec * 1000, 1000), SYNC_TIMEOUT_MAX_MS);

  /* ---------- État + pairing (fichiers dédiés, 0600 atomique) ---------- */
  const store = createStateStore(path.join(dataDir(ctx), `gateway-${KEY}.json`));
  const state = store.data;
  let botUserId = String(process.env.MATRIX_USER_ID || state.botUserId || '');
  const pairing = createPairingStore(path.join(dataDir(ctx), `pairing-${KEY}.json`));
  {
    // Migration au boot : rien n'est prouvable comme DM depuis /sync (conservateur, comme
    // Discord) → les chats déjà mappés passent en pending (jamais auto-approuvés).
    const wasMigrated = pairing.data.migrated;
    const gwShape = { [KEY]: { chats: {} } };
    for (const [cid, m] of Object.entries(state.chats)) {
      gwShape[KEY].chats[cid] = { title: m.title, isPrivate: m.isPrivate };
    }
    const mig = migrateFromGateway(pairing.data, gwShape, new Date().toISOString(), () => false);
    if (!wasMigrated) {
      pairing.persist();
      if (mig.pending > 0) log('warn', `gateway ${KEY}: migration — ${mig.pending} chat(s) → en attente (pending) — ré-approuvez-les explicitement (un salon n'est jamais auto-approuvé)`);
    }
  }
  const pairingDisabled = String(process.env.VIBECODEWEB_PAIRING || '') === '0';
  if (pairingDisabled) log('warn', `gateway ${KEY}: pairing DÉSACTIVÉ (VIBECODEWEB_PAIRING=0) — tout chat peut déclencher un run`);

  /* ---------- Allowlists ---------- */
  const allowedChats = new Set();
  {
    const add = (raw) => { const id = normalizeChatId(raw); if (id) allowedChats.add(id); };
    for (const part of String(process.env.VIBECODEWEB_GATEWAY_ALLOWED_CHATS || '').split(',')) {
      const t = part.trim();
      if (!t) continue;
      const idx = t.indexOf(':');
      if (idx > 0 && t.slice(0, idx).trim().toLowerCase() === KEY) add(t.slice(idx + 1).trim());
    }
    for (const part of String(process.env.VIBECODEWEB_MATRIX_ALLOWED_CHATS || '').split(',')) {
      const t = part.trim();
      if (t) add(t);
    }
  }
  const allowlistOn = allowedChats.size > 0;
  const isRoomAllowed = (roomId) => !allowlistOn || allowedChats.has(roomId);
  const allowedUsers = resolveAllowedUsers(process.env, KEY);
  const userGateDenies = (inc) => allowedUsers !== null && !isUserAllowed(allowedUsers, inc && inc.userId);

  /* ---------- Gates ---------- */
  const ackedPairing = new Set();
  const userDeniedAcked = new Set();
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
  function deliveryGateDenies(roomId, userId) {
    if (!isRoomAllowed(roomId)) return 'not-allowed';
    if (pairingActive() && !isApproved(pairing.data, KEY, roomId)) return 'not-approved';
    if (userId !== undefined && allowedUsers !== null && !isUserAllowed(allowedUsers, userId)) return 'user-not-allowed';
    return null;
  }
  function gateDeniesAtDrain(roomId, msg) {
    if (!isRoomAllowed(roomId)) return 'not-allowed';
    if (pairingActive() && !isApproved(pairing.data, KEY, roomId)) return 'not-approved';
    if (msg && msg.userId !== undefined && allowedUsers !== null && !isUserAllowed(allowedUsers, msg.userId)) return 'user-not-allowed';
    return null;
  }

  /* ---------- Envoi ---------- */
  async function sendReply(externalId, text) {
    const txnId = randomUUID();
    const r = await httpJson(
      `${base}/_matrix/client/v3/rooms/${encodeURIComponent(String(externalId))}/send/m.room.message/${txnId}`,
      { method: 'PUT', headers: auth, body: { msgtype: 'm.text', body: String(text).slice(0, TEXT_MAX) } }
    );
    if (r.status < 200 || r.status >= 300) throw new Error(`send HTTP ${r.status}`);
  }
  function externalIdOf(roomId) {
    const m = state.chats[roomId];
    return (m && m.externalId) || roomId;
  }
  async function sendRaw(roomId, text, externalIdOpt) {
    const ext = externalIdOpt || externalIdOf(roomId);
    for (const chunk of splitText(text, TEXT_MAX)) await sendReply(ext, chunk);
  }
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
  const queues = new Map();
  const draining = new Set();
  const lastRunAt = new Map();
  const pendingDrain = new Map();
  const runMsgAt = new Map();
  const runScope = new Map();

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
      approvalPolicy: null, // F3 — non figé : résolu au run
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
      const q0 = queues.get(roomId) || [];
      if (q0.length && gateDeniesAtDrain(roomId, q0[0])) { dropQueue(roomId, 'after-gate-recheck'); return; }
      const mapping = state.chats[roomId];
      if (!mapping || !mapping.sessionId) return;
      const session = ctx.store.getSession(mapping.sessionId);
      if (!session) return;
      if (ctx.vibe.hasActiveRun(session)) return; // le hook onRunFinished relancera drain
      const q = queues.get(roomId) || [];
      if (!q.length) { queues.delete(roomId); return; }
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
    if (!isRoomAllowed(roomId)) {
      log('warn', `gateway ${KEY}: message entrant ignoré — room ${roomId} non autorisée (allowlist chats)`);
      auditCall(ctx, KEY, 'gateway.message.denied', `${KEY}:${roomId}`, 'not-allowed'); // jamais de contenu
      return;
    }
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
        return;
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
      return;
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

  /* ---------- Hook fin de run ---------- */
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session, runState) => {
      const roomId = session ? roomForSession(session.id) : null;
      if (!roomId) return;
      (async () => {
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

  /* ---------- Polling /sync ---------- */
  const seenHas = (k) => {
    const exp = state.seen[k];
    if (!exp) return false;
    const t = Date.parse(exp);
    if (!Number.isFinite(t) || t <= Date.now()) { delete state.seen[k]; return false; }
    return true;
  };
  const seenMark = (k) => { state.seen[k] = new Date(Date.now() + SEEN_TTL_MS).toISOString(); };

  let polling = false;
  async function resolveBotUserId() {
    if (botUserId) return;
    try {
      const w = await httpJson(`${base}/_matrix/client/v3/account/whoami`, { headers: auth });
      if (w.status >= 200 && w.status < 300 && w.json && typeof w.json.user_id === 'string' && w.json.user_id) {
        botUserId = w.json.user_id;
        state.botUserId = botUserId;
        store.persist();
      }
    } catch { /* best-effort : sans whoami, les messages du bot ne sont pas filtrés */ }
  }

  // F11(c) — première activation : snapshot du curseur à « maintenant », historique NON traité.
  // Fail-closed : en cas d'échec, initialized reste false → nouvel essai au tick suivant.
  async function snapshot() {
    await resolveBotUserId();
    try {
      const r = await httpJson(`${base}/_matrix/client/v3/sync?timeout=0`, { headers: auth });
      if (r.status >= 200 && r.status < 300 && r.json && typeof r.json.next_batch === 'string' && r.json.next_batch) {
        state.nextBatch = r.json.next_batch;
        state.initialized = true;
        store.persist();
        log('info', `gateway ${KEY}: snapshot initial du curseur /sync posé — l'historique n'est PAS traité comme nouveau`);
      } else {
        log('warn', `gateway ${KEY}: snapshot initial échoué (HTTP ${r.status}) — initialized reste false (fail-closed), nouvel essai au prochain tick`);
      }
    } catch (e) {
      log('warn', `gateway ${KEY}: snapshot initial impossible:`, String((e && e.message) || e).slice(0, 120));
    }
  }

  async function pollOnce() {
    if (polling) return; // garde de réentrance (F11(b))
    if (!configured || !state.enabled) return;
    polling = true;
    try {
      if (!state.initialized) { await snapshot(); return; }
      const q = state.nextBatch
        ? `?since=${encodeURIComponent(state.nextBatch)}&timeout=${syncTimeoutMs}`
        : `?timeout=${syncTimeoutMs}`;
      const r = await httpJson(`${base}/_matrix/client/v3/sync${q}`, {
        headers: auth,
        timeoutMs: syncTimeoutMs + 15_000,
      });
      if (r.status < 200 || r.status >= 300) {
        log('warn', `gateway ${KEY}: sync a échoué (HTTP ${r.status})`);
        return;
      }
      const sync = r.json;
      if (!sync || typeof sync !== 'object') return;
      if (typeof sync.next_batch === 'string' && sync.next_batch) state.nextBatch = sync.next_batch;
      const events = extractSyncEvents(sync, botUserId);
      let n = 0;
      let dup = 0;
      for (const item of events) {
        const k = `${KEY}:${item.msgId}`;
        if (seenHas(k)) { dup++; continue; }
        seenMark(k);
        await handleIncoming(item.inc);
        n++;
      }
      store.persist();
      if (n || dup) auditCall(ctx, KEY, 'gateway.poll', KEY, `messages:${n}${dup ? ` duplicates:${dup}` : ''}`); // jamais de contenu
    } catch (e) {
      log('warn', `gateway ${KEY}: poll impossible:`, String((e && e.message) || e).slice(0, 120));
    } finally {
      polling = false;
    }
  }

  const pollTimer = setInterval(() => {
    pollOnce().catch((e) => log('warn', `gateway ${KEY}: poll impossible:`, String((e && e.message) || e).slice(0, 120)));
  }, pollSec * 1000);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();

  /* ---------- Routes ---------- */
  const P = `/api/gateway/${KEY}`;
  const statusObj = () => ({
    configured,
    enabled: state.enabled,
    initialized: state.initialized,
    polling: true,
    webhook: false,
    chats: Object.values(state.chats).filter((m) => m && m.sessionId).length,
  });

  ctx.app.get(`${P}/status`, wrap(ctx, 'GET', `${P}/status`, async (c) => {
    sendJson(c.res, 200, { [KEY]: statusObj() });
  }));

  ctx.app.post(`${P}/toggle`, wrap(ctx, 'POST', `${P}/toggle`, async (c) => {
    if (!configured) throw new HttpError(503, 'not_configured', 'MATRIX_ACCESS_TOKEN / VIBECODEWEB_MATRIX_API_BASE non configurés côté serveur');
    const body = c.body || {};
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    const wasOn = state.enabled;
    state.enabled = body.enabled;
    // F11(c) — PREMIÈRE activation : snapshot du curseur à « maintenant » (historique non traité) ;
    // fail-closed : en cas d'échec initialized reste false, le prochain poll retente le snapshot.
    if (body.enabled && !wasOn && !state.initialized) {
      try { await snapshot(); } catch (e) {
        log('warn', `gateway ${KEY}: snapshot initial impossible:`, String((e && e.message) || e).slice(0, 120));
      }
    }
    store.persist();
    auditCall(ctx, c.ip, 'gateway.toggle', KEY, body.enabled ? 'on' : 'off');
    sendJson(c.res, 200, { [KEY]: statusObj() });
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
      ensureRoom(chatId, body.label || externalId, false, externalId);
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
      isPrivate: body.isPrivate !== undefined ? Boolean(body.isPrivate) : false,
      userId: body.userId !== undefined ? String(body.userId) : undefined,
    });
    const depth = (queues.get(chatId) || []).length;
    auditCall(ctx, c.ip, 'gateway.test', `${KEY}:${chatId}`, `len:${text.length}`); // jamais le contenu
    sendJson(c.res, 202, { enqueued: depth > 0, queueDepth: depth });
  }));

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

  /* ---------- Routes pairing admin (état dédié pairing-matrix.json) ---------- */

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
    queues.delete(chatId);
    const pd = pendingDrain.get(chatId);
    if (pd) { clearTimeout(pd); pendingDrain.delete(chatId); }
    lastRunAt.delete(chatId);
    runMsgAt.delete(chatId);
    auditCall(ctx, c.ip, 'pairing.revoke', pairingKey(KEY, chatId), 'ok');
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- Logs de boot (jamais de secret) ---------- */
  if (configured) {
    log('info', `gateway ${KEY}: configurée (poll ${pollSec}s, enabled=${state.enabled}, rooms=${Object.keys(state.chats).length})`);
  } else {
    log('info', `gateway ${KEY}: non configurée (MATRIX_ACCESS_TOKEN absent ou VIBECODEWEB_MATRIX_API_BASE invalide)`);
  }
  if (allowlistOn) log('info', `gateway ${KEY}: allowlist rooms active — ${allowedChats.size} room(s) autorisée(s)`);
  if (allowedUsers) log('info', `gateway ${KEY}: allowlist utilisateurs active — ${allowedUsers.size} userId autorisé(s)`);
}

/* Exportés pour les tests unitaires du bloc (sans effet au chargement). */
export const __test = {
  KEY,
  TEXT_MAX,
  MAX_IN_TEXT,
  parseBase,
  parsePollSec,
  normalizeChatId,
  secretEq,
  splitText,
  extractSyncEvents,
  defaultState,
  normalizeState,
  createStateStore,
};
