// src/core/pairing.js — Pairing & ACL gateway « façon Hermes » (addendum v9 §48.2)
//
// Modèle de données (data/pairing.json, 0600, écriture atomique tmp+rename) :
//   { migrated: bool,
//     config: { allowAllUsers: bool, pairingRequired: bool, dmOnly: bool },
//     pending:  { "<platform>:<chatId>": { id, platform, chatId, label, userId, firstSeenAt,
//                 expiresAt, attempts, locked, resetAt?, by?, code } },
//     approved: { "<platform>:<chatId>": { platform, chatId, label, approvedAt, by } } }
//
// - code = 6 caractères alphanumériques, affiché dans l'UI admin (GET /api/pairing), JAMAIS loggué/audité.
// - Migration (S1b) : au boot, si !migrated, seuls les chats PRIVÉS (DM) déjà connus de
//   data/gateway.json passent en approved (by: "migration") puis migrated:true. Un chat de
//   groupe/salon n'est JAMAIS approuvé automatiquement : il passe en pending (code généré, visible
//   de l'admin, TTL 1 h, marqué by:"migration") et gateway.js loggue un warning au boot invitant
//   à ré-approuver explicitement.
// - S1c — cross-check migration : le champ persisté isPrivate de gateway.json n'est cru que s'il ne
//   contredit pas l'heuristique defaultIsPrivateChat (slack « D… »/« d… » insensible à la casse des
//   deux côtés) — auto-approbation UNIQUEMENT si isPrivate===true ET heuristic===true (un id telegram
//   négatif n'est JAMAIS auto-approuvé, même avec isPrivate:true persisté) ; sinon pending + warning.
// - S1d — whatsapp : defaultIsPrivateChat('whatsapp', id) = true UNIQUEMENT si l'id ne contient pas
//   « @ » (un id « …@g.us » = groupe WhatsApp → JAMAIS un chat privé, jamais auto-approuvé).
// - S1d — migration : les chatId hors RE_ID (ex. « abc!! », « …@g.us ») sont IGNORÉS à la migration
//   (ni approved ni pending — normalizePairingState les refuserait de toute façon).
// - S1c — slots pending : les entrées pending marquées by:"migration" ne comptent PAS dans le
//   plafond MAX_PENDING_PER_PLATFORM (un flood de groupes migrés n'empêche pas un DM légitime de
//   créer sa demande).
// - Barrière (gateApplies) — F1/S1 : pairingRequired && !allowAllUsers → **TOUS les chats**
//   (DM, groupes Telegram, salons Discord, salons Slack). `dmOnly` ne change plus le périmètre
//   du gate : dmOnly:true signifie « les groupes non approuvés sont REFUSÉS SILENCIEUSEMENT »
//   (pas de réponse envoyée au groupe ; la décision de réponse vit dans gateway.js).
// - Allowlist par utilisateur (F1/S1) : VIBECODEWEB_GATEWAY_ALLOWED_USERS (CSV, toutes plateformes)
//   + VIBECODEWEB_<PLATFORM>_ALLOWED_USERS (TELEGRAM|DISCORD|SLACK|WHATSAPP) — résolue par
//   resolveAllowedUsers() ; null = aucune allowlist définie → comportement pairing seul
//   (chat approuvé = ok pour tout utilisateur du chat).
// - Codes de pairing (F1/S1) : péremption 1 h (expiresAt), max 3 demandes en attente par
//   plateforme (MAX_PENDING_PER_PLATFORM), verrouillage après 5 mauvais codes
//   (MAX_CODE_ATTEMPTS, verifyPendingCode — comparaison en temps constant), le tout persisté
//   dans pairing.json (0600).
// - S1b — lockout TEMPORAIRE : après MAX_CODE_ATTEMPTS mauvais codes, la demande est verrouillée
//   15 min (LOCKOUT_MS, resetAt persisté) puis de nouveau testable (attempts remis à 0) — plus
//   persistant jusqu'à la purge 1 h. Une entrée legacy locked sans resetAt reste verrouillée
//   jusqu'à son expiresAt (fail-closed).
// - S1b — 1 seule demande en attente ACTIVE par chat : pending est indexé par "<platform>:<chatId>",
//   registerPending remplace/met à jour le slot existant au lieu d'empiler.
//
// Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §5/§48.2.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/* ================= Constantes ================= */

export const RE_ID = /^[A-Za-z0-9_-]{1,64}$/; // ids de path / chatId de routes (contrat §5.8)
// Bloc B2 (CONTRACT-FEATURES.md) : signal et matrix rejoignent les plateformes de pairing —
// resolveAllowedUsers reconnaît alors VIBECODEWEB_SIGNAL_ALLOWED_USERS / VIBECODEWEB_MATRIX_ALLOWED_USERS
// et normalizePairingState accepte les entrées pending/approved de ces plateformes.
export const PAIRING_PLATFORMS = ['telegram', 'discord', 'slack', 'whatsapp', 'signal', 'matrix'];
export const RE_PAIRING_CODE = /^[A-Za-z0-9]{6}$/;
// alphabet alphanumérique sans caractères ambigus (0/O, 1/l/I) — reste dans RE_PAIRING_CODE
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export const PAIRING_CONFIG_KEYS = ['allowAllUsers', 'pairingRequired', 'dmOnly'];
// F1/S1 — codes de pairing : péremption 1 h, 3 demandes en attente max par plateforme,
// verrouillage (lockout) après 5 échecs de code — persisté dans pairing.json (0600)
export const CODE_TTL_MS = 60 * 60 * 1000; // 1 h
export const MAX_PENDING_PER_PLATFORM = 3;
export const MAX_CODE_ATTEMPTS = 5;
// S1b — lockout temporaire après MAX_CODE_ATTEMPTS mauvais codes : 15 min (resetAt), puis la
// demande est de nouveau testable (et non plus verrouillée jusqu'à la purge 1 h)
export const LOCKOUT_MS = 15 * 60 * 1000; // 15 min

/** Code de pairing : 6 caractères alphanum (crypto.randomInt, pas de biais de modulo). */
export function generateCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return out;
}

/** ISO d'une date + ms (fallback now+ms si l'entrée n'est pas parsable). */
export function isoPlusMs(iso, ms) {
  const t = Date.parse(String(iso || ''));
  return new Date((Number.isFinite(t) ? t : Date.now()) + ms).toISOString();
}

/** Comparaison de codes en temps constant (hash SHA-256 des deux côtés, longueur fixe). */
export function codeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function pairingKey(platform, chatId) {
  return `${platform}:${String(chatId)}`;
}

export function isPairingPlatform(p) {
  return PAIRING_PLATFORMS.includes(String(p || ''));
}

/* ================= F1/S1 — allowlist par utilisateur ================= */

/** Parse une CSV d'ids utilisateur → Set (ids nettoyés, 64 car. max). */
export function parseAllowedUsersCsv(raw) {
  const set = new Set();
  for (const part of String(raw || '').split(',')) {
    const id = part.trim();
    if (id) set.add(id.slice(0, 64));
  }
  return set;
}

/**
 * Allowlist par utilisateur pour une plateforme : union de VIBECODEWEB_GATEWAY_ALLOWED_USERS
 * (CSV, toutes plateformes) et de VIBECODEWEB_<PLATFORM>_ALLOWED_USERS (ex. TELEGRAM).
 * Retourne **null** si AUCUNE allowlist n'est définie (vide/absente) → comportement pairing
 * seul (chat approuvé = ok). Sinon Set d'ids autorisés (union globale + plateforme).
 */
export function resolveAllowedUsers(env, platform) {
  const p = String(platform || '').toLowerCase();
  if (!PAIRING_PLATFORMS.includes(p)) return null;
  const g = parseAllowedUsersCsv(env && env.VIBECODEWEB_GATEWAY_ALLOWED_USERS);
  const s = parseAllowedUsersCsv(env && env[`VIBECODEWEB_${p.toUpperCase()}_ALLOWED_USERS`]);
  if (!g.size && !s.size) return null;
  return new Set([...g, ...s]);
}

/**
 * F1/S1 — vérifie inc.userId contre l'allowlist. allowlist null/undefined → true (pas
 * d'allowlist définie → le pairing seul décide). Allowlist définie + userId absent → false
 * (fail-closed). Vérifiée pour CHAQUE message, y compris dans un chat approuvé.
 */
export function isUserAllowed(allowedSet, userId) {
  if (allowedSet === null || allowedSet === undefined) return true;
  if (userId === undefined || userId === null || userId === '') return false;
  return allowedSet.has(String(userId));
}

/* ================= État ================= */

export function defaultPairingConfig() {
  return { allowAllUsers: false, pairingRequired: true, dmOnly: true };
}

export function defaultPairingState() {
  return { migrated: false, config: defaultPairingConfig(), pending: {}, approved: {} };
}

/** Normalise un objet lu depuis le disque : shape stricte, entrées mal formées ignorées. */
export function normalizePairingState(raw) {
  const out = defaultPairingState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.migrated = raw.migrated === true;
  if (raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config)) {
    for (const k of PAIRING_CONFIG_KEYS) {
      if (typeof raw.config[k] === 'boolean') out.config[k] = raw.config[k];
    }
  }
  if (raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)) {
    for (const [key, p] of Object.entries(raw.pending)) {
      if (
        p && typeof p === 'object' && !Array.isArray(p) &&
        isPairingPlatform(p.platform) && RE_ID.test(String(p.chatId || '')) &&
        typeof p.code === 'string' && RE_PAIRING_CODE.test(p.code) &&
        key === pairingKey(p.platform, p.chatId)
      ) {
        const firstSeenAt = typeof p.firstSeenAt === 'string' ? p.firstSeenAt : new Date().toISOString();
        const entry = {
          id: key,
          platform: p.platform,
          chatId: String(p.chatId),
          label: String(p.label || p.chatId).slice(0, 180),
          userId: p.userId != null ? String(p.userId).slice(0, 64) : null,
          firstSeenAt,
          // F1/S1 — péremption du code (1 h) ; entrée legacy : expiresAt recalé depuis firstSeenAt
          expiresAt: typeof p.expiresAt === 'string' && p.expiresAt ? p.expiresAt : isoPlusMs(firstSeenAt, CODE_TTL_MS),
          attempts: Number.isInteger(p.attempts) && p.attempts >= 0 ? Math.min(p.attempts, 1000) : 0,
          locked: p.locked === true,
          code: p.code,
        };
        // S1b — lockout temporaire : resetAt (fin du verrouillage 15 min) persisté si présent
        if (typeof p.resetAt === 'string' && p.resetAt) entry.resetAt = p.resetAt;
        // S1c — origine de la demande persistée (ex. by:"migration") : sert à exclure ces entrées
        // du compteur MAX_PENDING_PER_PLATFORM dans registerPending
        if (typeof p.by === 'string' && p.by) entry.by = p.by.slice(0, 64);
        out.pending[key] = entry;
      }
    }
  }
  if (raw.approved && typeof raw.approved === 'object' && !Array.isArray(raw.approved)) {
    for (const [key, a] of Object.entries(raw.approved)) {
      if (
        a && typeof a === 'object' && !Array.isArray(a) &&
        isPairingPlatform(a.platform) && RE_ID.test(String(a.chatId || '')) &&
        key === pairingKey(a.platform, a.chatId)
      ) {
        out.approved[key] = {
          platform: a.platform,
          chatId: String(a.chatId),
          label: String(a.label || a.chatId).slice(0, 180),
          approvedAt: typeof a.approvedAt === 'string' ? a.approvedAt : new Date().toISOString(),
          by: typeof a.by === 'string' && a.by ? a.by.slice(0, 64) : 'admin',
        };
      }
    }
  }
  return out;
}

/* ================= Prédicats / mutations (purs) ================= */

export function isApproved(state, platform, chatId) {
  return Boolean(state && state.approved && state.approved[pairingKey(platform, chatId)]);
}

/**
 * F1/S1 — la barrière de pairing s'applique à **TOUS les chats** (DM, groupes, salons) dès que
 * pairingRequired && !allowAllUsers. `dmOnly` ne change plus le périmètre du gate : il signifie
 * désormais « les groupes non approuvés sont refusés SILENCIEUSEMENT » (la décision de
 * répondre ou non vit dans gateway.js). `isPrivate` est conservé pour compatibilité d'appel.
 */
export function gateApplies(state, isPrivate) {
  const c = (state && state.config) || defaultPairingConfig();
  if (!c.pairingRequired || c.allowAllUsers) return false;
  return true;
}

/** Une demande en attente est expirée si now >= expiresAt (fallback firstSeenAt + TTL). */
export function isPendingExpired(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return false;
  const exp = Date.parse(String(entry.expiresAt || ''));
  const ref = Number.isFinite(exp) ? exp : Date.parse(String(entry.firstSeenAt || '')) + CODE_TTL_MS;
  if (!Number.isFinite(ref)) return false;
  return nowMs >= ref;
}

/** Purge les demandes en attente expirées (> 1 h). Retourne le nombre de purges. */
export function pruneExpiredPending(state, now = new Date().toISOString()) {
  const nowMs = Date.parse(String(now)) || Date.now();
  let n = 0;
  for (const [k, p] of Object.entries((state && state.pending) || {})) {
    if (p && isPendingExpired(p, nowMs)) { delete state.pending[k]; n++; }
  }
  return n;
}

/**
 * Enregistre/met à jour une demande en attente. Le code est généré UNE fois (création) puis
 * conservé ; label/userId sont rafraîchis, firstSeenAt inchangé ; expiresAt = création + 1 h,
 * attempts = 0, locked = false. Les demandes expirées sont purgées avant comptage.
 * F1/S1 — max MAX_PENDING_PER_PLATFORM demandes en attente par plateforme (anti-spam) :
 * au-delà, aucune entrée n'est créée.
 * S1b — UN SEUL pending actif par chat : l'index est "<platform>:<chatId>", un nouveau message
 * dans un chat déjà en attente REMPLACE le slot (mise à jour in place, created:false) au lieu
 * d'empiler — un chat ne peut pas spammer de demandes.
 * S1c — les entrées marquées by:"migration" (groupes/salons migrés au boot) ne comptent PAS dans
 * le plafond MAX_PENDING_PER_PLATFORM : un flood de groupes migrés ne doit pas empêcher un DM
 * légitime de créer sa demande.
 * Retourne { entry, created, reason } avec reason = 'ok' | 'max_pending' (entry null alors).
 */
export function registerPending(state, { platform, chatId, label, userId }, now = new Date().toISOString()) {
  const key = pairingKey(platform, chatId);
  pruneExpiredPending(state, now);
  const existing = state.pending[key];
  if (existing) {
    if (label) existing.label = String(label).slice(0, 180);
    if (userId !== undefined && userId !== null && userId !== '') existing.userId = String(userId).slice(0, 64);
    return { entry: existing, created: false, reason: 'ok' };
  }
  // S1c — compteur MAX_PENDING_PER_PLATFORM hors entrées by:"migration"
  const n = Object.values(state.pending).filter((p) => p && p.platform === String(platform) && p.by !== 'migration').length;
  if (n >= MAX_PENDING_PER_PLATFORM) {
    return { entry: null, created: false, reason: 'max_pending' };
  }
  const entry = {
    id: key,
    platform: String(platform),
    chatId: String(chatId),
    label: String(label || chatId).slice(0, 180),
    userId: userId !== undefined && userId !== null && userId !== '' ? String(userId).slice(0, 64) : null,
    firstSeenAt: now,
    expiresAt: isoPlusMs(now, CODE_TTL_MS), // F1/S1 — le code expire après 1 h
    attempts: 0,
    locked: false,
    code: generateCode(),
  };
  state.pending[key] = entry;
  return { entry, created: true, reason: 'ok' };
}

/**
 * F1/S1 — vérifie un code de pairing soumis par l'utilisateur (message = exactement un code
 * de 6 caractères dans un chat en attente). Le code expire après 1 h ; après MAX_CODE_ATTEMPTS
 * (5) mauvais codes la demande est verrouillée TEMPORAIREMENT LOCKOUT_MS (15 min, resetAt
 * persisté) — puis de nouveau testable (S1b : plus de lockout persistant jusqu'à la purge 1 h ;
 * une entrée legacy locked sans resetAt reste verrouillée jusqu'à expiresAt, fail-closed) —
 * même le bon code est refusé tant que le lockout est actif. Comparaison en temps constant ;
 * le code n'est jamais loggué. En cas de succès, le chat est approuvé (by: "code") et le
 * pending consommé.
 * Retourne { ok:true, approved } ou { ok:false, reason:'no_pending'|'expired'|'locked'|'bad_code', … }.
 */
export function verifyPendingCode(state, platform, chatId, code, now = new Date().toISOString()) {
  const key = pairingKey(platform, chatId);
  const nowMs = Date.parse(String(now)) || Date.now();
  const entry = state && state.pending ? state.pending[key] : null;
  if (!entry) {
    pruneExpiredPending(state, now);
    return { ok: false, reason: 'no_pending' };
  }
  if (isPendingExpired(entry, nowMs)) {
    delete state.pending[key]; // demande expirée (> 1 h) → purgée, code refusé
    return { ok: false, reason: 'expired' };
  }
  if (entry.locked === true || (Number.isInteger(entry.attempts) && entry.attempts >= MAX_CODE_ATTEMPTS)) {
    // S1b — lockout temporaire : resetAt dépassé → déverrouillage (attempts remis à 0) ;
    // legacy (locked sans resetAt) → verrouillé jusqu'à expiresAt (fail-closed)
    const resetMs = Date.parse(String(entry.resetAt || ''));
    const fallbackMs = Date.parse(String(entry.expiresAt || ''));
    const lockEnd = Number.isFinite(resetMs) ? resetMs : fallbackMs;
    if (Number.isFinite(lockEnd) && nowMs >= lockEnd) {
      entry.locked = false;
      entry.attempts = 0;
      delete entry.resetAt;
    } else {
      return { ok: false, reason: 'locked', attempts: entry.attempts, resetAt: entry.resetAt || null };
    }
  }
  if (!codeEquals(String(code || ''), entry.code)) {
    entry.attempts = (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1;
    if (entry.attempts >= MAX_CODE_ATTEMPTS) {
      // anti bruteforce : verrouillage TEMPORAIRE (15 min, S1b) — resetAt persisté
      entry.locked = true;
      entry.resetAt = isoPlusMs(now, LOCKOUT_MS);
      return { ok: false, reason: 'locked', attempts: entry.attempts, resetAt: entry.resetAt };
    }
    return { ok: false, reason: 'bad_code', attempts: entry.attempts, attemptsLeft: MAX_CODE_ATTEMPTS - entry.attempts };
  }
  const approved = approveChat(state, platform, chatId, { by: 'code', label: entry.label, now });
  return { ok: true, approved };
}

/** Approuve un chat : pending → approved (by défaut 'admin'), supprime le pending. */
export function approveChat(state, platform, chatId, { by = 'admin', label, now } = {}) {
  const key = pairingKey(platform, chatId);
  const pend = state.pending[key];
  const entry = {
    platform: String(platform),
    chatId: String(chatId),
    label: String(label || (pend && pend.label) || chatId).slice(0, 180),
    approvedAt: now || new Date().toISOString(),
    by: String(by || 'admin').slice(0, 64),
  };
  state.approved[key] = entry;
  delete state.pending[key];
  return entry;
}

/** Rejette une demande en attente (supprime le pending). Retourne true si un pending existait. */
export function rejectPending(state, platform, chatId) {
  const key = pairingKey(platform, chatId);
  const had = Boolean(state.pending[key]);
  delete state.pending[key];
  return had;
}

/** Révoque un chat approuvé (supprime l'approved). Retourne true s'il était approuvé. */
export function revokeApproved(state, platform, chatId) {
  const key = pairingKey(platform, chatId);
  const had = Boolean(state.approved[key]);
  delete state.approved[key];
  return had;
}

/**
 * S1b — heuristique de « chat privé (DM) » pour un chat historique de gateway.json (qui ne
 * stocke pas toujours isPrivate) :
 *   telegram : id négatif (-100…) = groupe/salon → PAS privé ; id positif = DM privé ;
 *   slack    : id en « D… » = DM ; « C… »/« G… » = salon/groupe ;
 *   whatsapp : privé UNIQUEMENT si l'id ne contient pas « @ » (wa_id individuel) — un id
 *              « …@g.us » = groupe WhatsApp → PAS privé (S1d : jamais d'auto-approbation) ;
 *   discord  : snowflake non prouvable depuis gateway.json → PAS privé (traité comme groupe :
 *              JAMAIS d'approbation automatique sans preuve de DM).
 */
export function defaultIsPrivateChat(platform, chatId) {
  const id = String(chatId || '');
  switch (String(platform)) {
    case 'telegram':
      return !id.startsWith('-');
    case 'slack':
      return /^d/i.test(id);
    case 'whatsapp':
      // S1d — « …@g.us » = groupe WhatsApp : JAMAIS un chat privé
      return !id.includes('@');
    default:
      return false; // discord et inconnu : non prouvable → conservateur (pas d'auto-approve)
  }
}

/**
 * S1b — Migration au boot : si !state.migrated, seuls les chats PRIVÉS (DM) déjà connus de
 * data/gateway.json (<platform>.chats) passent en approved (by: "migration"). Un chat de
 * groupe/salon n'est JAMAIS approuvé automatiquement : il passe en pending (code généré, TTL 1 h,
 * visible de l'admin dans l'UI, marqué by:"migration") et l'appelant (gateway.js) loggue un warning
 * invitant à ré-approuver explicitement.
 * S1c — cross-check : le champ persisté `isPrivate` (posé dans gateway.json par les mappings
 * récents) n'est cru QUE s'il ne contredit pas l'heuristique `isPrivateChat` (défaut
 * defaultIsPrivateChat — slack « D… » insensible à la casse des deux côtés, /^d/i) :
 * auto-approbation (by "migration") UNIQUEMENT si isPrivate===true ET heuristic===true —
 * un id telegram négatif (-100…) ne doit JAMAIS être auto-approuvé, même avec isPrivate:true
 * persisté (champ corrompu/forgé) ; sans champ isPrivate (gateway.json legacy), l'heuristique
 * seule décide. Toute contradiction → pending + warning (fail-closed).
 * S1d — les chatId hors RE_ID (^[A-Za-z0-9_-]{1,64}$, ex. « abc!! » ou « …@g.us ») sont IGNORÉS
 * à la migration : ni approved ni pending (normalizePairingState les refuserait de toute façon).
 * Idempotente. Retourne { approved, pending } (nombres de chats migrés dans chaque bac).
 */
export function migrateFromGateway(state, gatewayData, now = new Date().toISOString(), isPrivateChat = defaultIsPrivateChat) {
  if (!state || state.migrated) return { approved: 0, pending: 0 };
  let approved = 0;
  let pending = 0;
  for (const p of PAIRING_PLATFORMS) {
    const chats = gatewayData && gatewayData[p] && typeof gatewayData[p] === 'object' && !Array.isArray(gatewayData[p])
      ? gatewayData[p].chats
      : null;
    if (!chats || typeof chats !== 'object' || Array.isArray(chats)) continue;
    for (const chatId of Object.keys(chats)) {
      // S1d — chatId exotique (hors RE_ID ^[A-Za-z0-9_-]{1,64}$ : « abc!! », « …@g.us »…) → ignoré
      // à la migration (ni approved ni pending)
      if (!RE_ID.test(String(chatId))) continue;
      const key = pairingKey(p, chatId);
      if (state.approved[key]) continue;
      const m = chats[chatId];
      // heuristique toujours évaluée (vérité de fond) ; slack : /^d/i des deux côtés
      const heuristic = (typeof isPrivateChat === 'function' ? isPrivateChat(p, chatId) : defaultIsPrivateChat(p, chatId)) === true;
      // S1c — cross-check : isPrivate persisté cru uniquement s'il ne contredit pas l'heuristique
      const persisted = m && typeof m.isPrivate === 'boolean' ? m.isPrivate : undefined;
      const priv = persisted === undefined ? heuristic : (persisted === true && heuristic);
      const label = String((m && m.title) || chatId).slice(0, 180);
      if (priv === true) {
        // DM historique → pré-approuvé (by "migration") : le DM continue de fonctionner
        state.approved[key] = {
          platform: p,
          chatId,
          label,
          approvedAt: now,
          by: 'migration',
        };
        approved++;
      } else {
        // S1b/S1c — groupe/salon historique (ou isPrivate contredisant l'heuristique) → PAS
        // approved : pending (code généré pour l'admin, marqué by:"migration" pour ne pas
        // consommer les slots MAX_PENDING_PER_PLATFORM), ré-approbation EXPLICITE requise.
        // Un groupe n'est jamais approuvé automatiquement.
        if (!state.pending[key]) {
          state.pending[key] = {
            id: key,
            platform: p,
            chatId,
            label,
            userId: null,
            firstSeenAt: now,
            expiresAt: isoPlusMs(now, CODE_TTL_MS),
            attempts: 0,
            locked: false,
            by: 'migration', // S1c — exclu du compteur MAX_PENDING_PER_PLATFORM
            code: generateCode(),
          };
        }
        pending++;
      }
    }
  }
  state.migrated = true;
  return { approved, pending };
}

/**
 * Applique un patch partiel de config { allowAllUsers?, pairingRequired?, dmOnly? } (booléens stricts,
 * champs inconnus refusés). Retourne { ok:true, config } ou { ok:false, error } — jamais de throw.
 */
export function applyConfigPatch(config, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'corps JSON objet requis' };
  }
  for (const k of Object.keys(patch)) {
    if (!PAIRING_CONFIG_KEYS.includes(k)) return { ok: false, error: `champ inconnu « ${k} » (attendu ${PAIRING_CONFIG_KEYS.join(' | ')})` };
  }
  const out = { ...(config || defaultPairingConfig()) };
  for (const k of PAIRING_CONFIG_KEYS) {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== 'boolean') return { ok: false, error: `${k} doit être un booléen` };
      out[k] = patch[k];
    }
  }
  return { ok: true, config: out };
}

/* ================= Projections publiques (API) ================= */

/** pending en tableau trié par firstSeenAt croissant — inclut le code (UI admin uniquement),
 *  plus expiresAt / attempts / locked / resetAt (F1/S1 + S1b : péremption 1 h, lockout temporaire
 *  15 min avec resetAt, anti bruteforce). */
export function listPending(state) {
  return Object.values((state && state.pending) || {})
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      id: p.id,
      platform: p.platform,
      chatId: p.chatId,
      label: p.label,
      userId: p.userId,
      firstSeenAt: p.firstSeenAt,
      expiresAt: p.expiresAt,
      attempts: p.attempts,
      locked: p.locked === true,
      resetAt: typeof p.resetAt === 'string' ? p.resetAt : null, // S1b — fin du lockout 15 min
      code: p.code,
    }))
    .sort((a, b) => String(a.firstSeenAt).localeCompare(String(b.firstSeenAt)));
}

/** approved en tableau trié par approvedAt croissant. */
export function listApproved(state) {
  return Object.values((state && state.approved) || {})
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      platform: a.platform,
      chatId: a.chatId,
      label: a.label,
      approvedAt: a.approvedAt,
      by: a.by,
    }))
    .sort((a, b) => String(a.approvedAt).localeCompare(String(b.approvedAt)));
}

/* ================= Persistance data/pairing.json (0600, atomique tmp+rename) ================= */

export function createPairingStore(file) {
  let data = defaultPairingState();

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = normalizePairingState(raw);
      try { fs.chmodSync(file, 0o600); } catch { /* absent : rien à durcir */ }
    } catch {
      data = defaultPairingState();
    }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new Error(`persistance pairing.json impossible: ${String(e && e.message).slice(0, 120)}`);
    }
  }

  load();
  return { file, data, persist, reload: load };
}
