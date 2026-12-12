// src/core/pairing.js — Pairing & ACL gateway « façon Hermes » (addendum v9 §48.2)
//
// Modèle de données (data/pairing.json, 0600, écriture atomique tmp+rename) :
//   { migrated: bool,
//     config: { allowAllUsers: bool, pairingRequired: bool, dmOnly: bool },
//     pending:  { "<platform>:<chatId>": { id, platform, chatId, label, userId, firstSeenAt,
//                 expiresAt, attempts, locked, code } },
//     approved: { "<platform>:<chatId>": { platform, chatId, label, approvedAt, by } } }
//
// - code = 6 caractères alphanumériques, affiché dans l'UI admin (GET /api/pairing), JAMAIS loggué/audité.
// - Migration : au boot, si !migrated, tous les chats déjà connus de data/gateway.json
//   (<platform>.chats) passent en approved (by: "migration") puis migrated:true — les rooms
//   déjà mappées continuent de fonctionner sans ré-approbation.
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
//
// Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §5/§48.2.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/* ================= Constantes ================= */

export const RE_ID = /^[A-Za-z0-9_-]{1,64}$/; // ids de path / chatId de routes (contrat §5.8)
export const PAIRING_PLATFORMS = ['telegram', 'discord', 'slack', 'whatsapp'];
export const RE_PAIRING_CODE = /^[A-Za-z0-9]{6}$/;
// alphabet alphanumérique sans caractères ambigus (0/O, 1/l/I) — reste dans RE_PAIRING_CODE
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export const PAIRING_CONFIG_KEYS = ['allowAllUsers', 'pairingRequired', 'dmOnly'];
// F1/S1 — codes de pairing : péremption 1 h, 3 demandes en attente max par plateforme,
// verrouillage (lockout) après 5 échecs de code — persisté dans pairing.json (0600)
export const CODE_TTL_MS = 60 * 60 * 1000; // 1 h
export const MAX_PENDING_PER_PLATFORM = 3;
export const MAX_CODE_ATTEMPTS = 5;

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
        out.pending[key] = {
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
  const n = Object.values(state.pending).filter((p) => p && p.platform === String(platform)).length;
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
 * (5) mauvais codes la demande est verrouillée (même le bon code est alors refusé — purge
 * admin via rejectPending). Comparaison en temps constant ; le code n'est jamais loggué.
 * En cas de succès, le chat est approuvé (by: "code") et le pending consommé.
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
    return { ok: false, reason: 'locked', attempts: entry.attempts };
  }
  if (!codeEquals(String(code || ''), entry.code)) {
    entry.attempts = (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1;
    if (entry.attempts >= MAX_CODE_ATTEMPTS) {
      entry.locked = true; // anti bruteforce : verrouillage après 5 échecs
      return { ok: false, reason: 'locked', attempts: entry.attempts };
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
 * Migration au boot : si !state.migrated, tous les chats déjà connus de data/gateway.json
 * (<platform>.chats) passent en approved (by: "migration"), puis migrated = true.
 * Idempotente. Retourne le nombre de chats migrés.
 */
export function migrateFromGateway(state, gatewayData, now = new Date().toISOString()) {
  if (!state || state.migrated) return 0;
  let n = 0;
  for (const p of PAIRING_PLATFORMS) {
    const chats = gatewayData && gatewayData[p] && typeof gatewayData[p] === 'object' && !Array.isArray(gatewayData[p])
      ? gatewayData[p].chats
      : null;
    if (!chats || typeof chats !== 'object' || Array.isArray(chats)) continue;
    for (const chatId of Object.keys(chats)) {
      const key = pairingKey(p, chatId);
      if (!state.approved[key]) {
        const m = chats[chatId];
        state.approved[key] = {
          platform: p,
          chatId,
          label: String((m && m.title) || chatId).slice(0, 180),
          approvedAt: now,
          by: 'migration',
        };
        n++;
      }
    }
  }
  state.migrated = true;
  return n;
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
 *  plus expiresAt / attempts / locked (F1/S1 : péremption 1 h + anti bruteforce). */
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
