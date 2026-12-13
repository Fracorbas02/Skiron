/**
 * src/features/memory.js — Mémoire & persona façon Hermes (addendum v9 §48.1, bloc B1).
 * Auto-chargée par le chargeur (src/core/features.js), kit partagé de ./mcp.js (wrap auth+CSRF+audit).
 *
 * Stockage (existant, voir src/features/profiles.js) : <homeDir>/profiles/<name>/ avec
 * SOUL.md (persona), memory/MEMORY.md, memory/USER.md. La lecture/écriture passe par les
 * helpers purs de src/core/memory.js (readDoc/writeDoc : validation RE_ID, realpath + préfixe,
 * écriture atomique 0600, plafond 100 000 car.).
 *
 * Routes (toutes wrappées auth + X-Requested-With + audit) :
 *   GET  /api/profiles/:name/memory          → { memory, user, soul } (contenus ; 404 si profil inconnu)
 *   GET  /api/profiles/:name/memory/:kind     → { kind, content } (kind ∈ memory|user|soul ; 404/400)
 *   PUT  /api/profiles/:name/memory/:kind     → body {content} → { kind, bytes } (écriture atomique 0600
 *                                               SOUS VERROU cross-process, AGENTS.md du contexte régénéré,
 *                                               prompt vibe resynchronisé si kind=soul ; P4.1 : document
 *                                               entier tronqué au plafond du kind ; P4.3 : validation
 *                                               anti-injection ; audit = name/kind/bytes, JAMAIS le contenu)
 * Au boot (register) : migration P4.1 de MEMORY.md / USER.md de tous les profils existants
 * (format entrées « § », sauvegarde .pre-entries-<ts>, plafond du kind, idempotent) — F8 :
 * chaque migration tourne SOUS VERROU cross-process (withLockSync sur <file>.lock).
 *   P4.5 — file de validation (state.db table memory_pending, migration v3 de core/db.js) :
 *   GET  /api/profiles/:name/memory/pending     → { pending: [...] } (payload inclus : l'admin
 *                                               approuve en connaissance de cause ; audit = n:<count>,
 *                                               JAMAIS le contenu)
 *   GET  /api/memory/pending                     → idem, tous profils (admin)
 *   POST /api/profiles/:name/memory/pending/:id  → body {action: approve|reject} : approve applique
 *                                               l'écriture (core/memory.js add/patch/remove/writeDoc ou
 *                                               core/skillsmd.js writeSkillFile) puis supprime la ligne
 *                                               (422 + ligne conservée si l'application échoue — F2 :
 *                                               contenu skill rejeté par validateEntryContent à
 *                                               l'approbation) ; reject supprime ; 404 si inconnu.
 *                                               F5 : claim atomique en tx (UPDATE … WHERE status='pending',
 *                                               changes===1) avant toute action → approve/reject
 *                                               concurrent sur le même id → 409, aucune double écriture ;
 *                                               migration in-tx des colonnes status/claimed_by. Audit =
 *                                               name/id + kind/action, jamais le payload.
 *   Les helpers (pendingDb/listPendingRows/getPendingRow/deletePendingRow/insertPendingRow/
 *   applyPendingRow) sont exportés pour la gateway (commandes « /memory … », gateway.js).
 *   POST /api/profiles/:name/memory/curate   → body {sessionId?} → 202 { sessionId, runId } : crée ou
 *                                               réutilise une session dédiée (titre « Curator <name>",
 *                                               workdir = homeDir) et y lance un run vibe via ctx.vibe
 *                                               avec le prompt de curation CURATOR_PROMPT (l'agent lit
 *                                               via vcw_memory_read et écrit via vcw_memory_write — le
 *                                               serveur ne parse pas le diff). 409 si un run est déjà
 *                                               actif sur la session, 404 si profil/session inconnu.
 *   P4.6 — nudges auto (audit §5 ligne 323) : hook onRunFinished enregistré depuis register :
 *                                               table profile_stats (migration v4), runs_done incrémenté
 *                                               à chaque fin de run pour le profil de la session ; tous les
 *                                               v9.memory.nudgeInterval runs (défaut 10), curator lancé en
 *                                               arrière-plan (session dédiée + CURATOR_PROMPT) avec
 *                                               opts.maxPrice = v9.memory.reviewMaxPrice (défaut 0.05 →
 *                                               --max-price headless / set_config_option ACP) et
 *                                               session.model = v9.memory.reviewModel si défini ; la
 *                                               session curator hérite de la source du run déclencheur
 *                                               (writeApproval P4.5 s'applique) ; pas de curator
 *                                               concurrent (garde in-memory + hasActiveRun, 409/ignore).
 *                                               F10 : la session curator a profile=<name> (persisté) →
 *                                               VCW_RUN_PROFILE posé au spawn même sans agent toml ;
 *                                               les sessions curator (s.curator) sont exclues de
 *                                               sessionProfileOf et du comptage profile_stats (pas de
 *                                               boucle curator-sur-curator).
 *   P4.8 — notifications gateway (audit §5 ligne 324) : marqueur « mémoire touchée » par run
 *                                               (markMemoryTouched / consumeMemoryTouched exportés, + snapshot
 *                                               des mtimes au startRun via wrap de ctx.vibe.startRun) ;
 *                                               gateway.js consomme à la fin du run pour livrer
 *                                               « 💾 Mémoire mise à jour » (v9.memory.notifications, défaut on).
 *
 * Sécurité : aucun secret ni contenu de message loggué/audité ; ids validés RE_ID ; écritures 0600.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, vibeHome } from './mcp.js';
import {
  readDoc,
  writeDoc,
  docRelPath,
  profileDirOrNull,
  maxCharsForKind,
  validateEntryContent,
  migrateDocToEntries,
  addEntry,
  patchEntry,
  removeEntry,
  withLockSync, // F8 (verify-p4) — migration au boot SOUS verrou cross-process (même <file>.lock que core/memory.js)
  RE_KIND,
  MEMORY_KINDS,
  MAX_DOC_CHARS,
} from '../core/memory.js';
import { writeSkillFile } from '../core/skillsmd.js'; // P4.5 — approbation d'un pending skill (write_skill)
import { hasProfile, refreshProfileContext } from './profiles.js';
import { saveSessionMeta } from '../core/store.js'; // P4.6 — persistance meta-only de la session curator (store.js n'importe aucune feature → aucun cycle)

/** Prompt du curator : tâche de fond qui range la mémoire d'un profil (mêmes règles que le bloc
 * mémoire injecté aux sessions, core/runopts.js buildMemoryBlock, et que la description de
 * vcw_memory) — consolider plutôt qu'empiler, contenu long → note, jamais la persona. */
export function CURATOR_PROMPT(profile) {
  return [
    `# Curation de la mémoire du profil « ${profile} » (tâche de fond)`,
    ``,
    `Tu n'es pas en conversation : personne ne lit ta réponse en direct. Ta seule tâche est de`,
    `remettre en ordre la mémoire persistante du profil « ${profile} » d'après son activité récente.`,
    `N'invente rien ; dans le doute, ne change rien.`,
    ``,
    `1. Lis l'état actuel : \`vcw_memory_read\` (kind "memory", puis kind "user") et tes notes`,
    `   récentes avec \`vcw_notes_search\` sans q.`,
    `2. Parcours l'activité récente : \`vcw_sessions_search\` (mots-clés) puis \`vcw_sessions_read\``,
    `   sur les conversations utiles.`,
    `3. Mets la mémoire courte à jour avec \`vcw_memory\` (action add | patch | remove) :`,
    `   - à retenir : préférences et corrections de l'utilisateur, faits stables sur son`,
    `     environnement (machines, chemins, conventions, outils), décisions prises, leçons tirées`,
    `     d'une erreur ;`,
    `   - à ne pas retenir : l'avancement d'une tâche, ce qui se trouve dans le code ou les`,
    `     fichiers, le contenu des conversations (retrouvable avec vcw_sessions_search) ;`,
    `   - consolide plutôt qu'empiler : fusionne les doublons et corrige ce qui est devenu faux`,
    `     (patch), supprime ce qui est périmé (remove). Une entrée = un fait court et autonome ;`,
    `   - contenu long ou détaillé (rapport, procédure, résultats) : mets-le dans une note`,
    `     (\`vcw_notes_add\`, ou \`vcw_notes_update\` avec append pour compléter une note existante)`,
    `     et garde au plus une ligne qui y renvoie dans la mémoire courte ;`,
    `   - plafond atteint : libère de la place (patch, remove ou déplacement vers une note) avant`,
    `     d'ajouter.`,
    `4. Ne touche ni à la persona (SOUL), ni aux skills, ni à rien d'autre.`,
    `5. S'il n'y a rien d'utile à changer, ne change rien.`,
    ``,
    `Termine par un résumé de 3 lignes au plus : ce que tu as ajouté, modifié, supprimé ou`,
    `déplacé en note (ou « rien à changer »).`,
  ].join('\n');
}

/** Titre de la session dédiée au curator d'un profil (tâche de fond, pas une conversation). */
export const curatorTitle = (name) => `Curation mémoire · ${name}`;

function requireProfile(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  if (!hasProfile(ctx, name)) {
    throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
  }
}

/* ==================== P4.5 — file de validation memory_pending (state.db, migration v3) ====================
 * Helpers partagés (exportés) : utilisés par les routes de CE fichier ET par les commandes
 * gateway « /memory pending|approve|reject » (src/features/gateway.js importe ces helpers —
 * aucun cycle : ce module n'importe pas gateway.js).
 *
 * - pendingDb(ctx)          → handle openStateDb (ctx.store.db) ou null (mode JSON pur legacy)
 * - listPendingRows(db, profile) → lignes memory_pending (profile null/absent = tous profils),
 *                              triées par created_at croissant ; payload renvoyé TEL QUEL (JSON string)
 * - getPendingRow(db, id)    → ligne ou null (id validé RE_ID par l'appelant)
 * - deletePendingRow(db, id)→ true si une ligne a été supprimée (dans UNE tx)
 * - insertPendingRow(db, row) → insère la ligne (UNE tx) ; row = { id, profile, kind, action,
 *                              payload (objet → sérialisé), source, created_by }
 * - applyPendingRow(ctx, row) → applique l'écriture en attente (add/patch/remove via
 *                              core/memory.js, write_skill via core/skillsmd.js) + régénère le
 *                              contexte du profil ; retourne une chaîne de détail ; LÈVE HttpError
 *                              404/422 si l'écriture est impossible (profil disparu, payload
 *                              illisible, doublon/plafond/ambigu — mêmes erreurs que core/memory.js)
 *                              → l'appelant décide de garder la ligne (reject manuel possible).
 * Audit : toujours ids/kind/action, JAMAIS le contenu du payload. */

export function pendingDb(ctx) {
  const db = ctx && ctx.store && ctx.store.db;
  if (!db || typeof db.prepare !== 'function') return null;
  // F5 (verify-p4) — migration « v5 » (colonnes status/claimed_by) à la première ouverture du
  // handle : in-tx, idempotente (contrôlée par PRAGMA), SANS toucher à PRAGMA user_version
  // (core/db.js appartient à une autre vague — poser user_version=5 ici mettrait la base en
  // « version future » pour openStateDb).
  try { ensurePendingClaimCols(db); } catch { /* retenté à l'appel suivant (handle non marqué) */ }
  return db;
}

/* ---- F5 (verify-p4) — claim atomique des pendings (anti double approve/reject) ----
 * Colonnes ajoutées à memory_pending (migration in-tx, idempotente) :
 *   - status TEXT NOT NULL DEFAULT 'pending'   ('pending' | 'claimed')
 *   - claimed_by TEXT                         (qui a claimé : ip web, id session…)
 * Le claim est un UPDATE ... WHERE id=? AND status='pending' DANS UNE TRANSACTION :
 * changes===1 → l'appelant agit (seul) ; sinon la ligne est absente (404) ou déjà claimée (409). */
const pendingClaimMigrated = new WeakSet();

export function ensurePendingClaimCols(db) {
  if (!db || typeof db.tx !== 'function' || pendingClaimMigrated.has(db)) return;
  db.tx((tx) => {
    const cols = tx.prepare('PRAGMA table_info(memory_pending)').all().map((r) => String(r.name));
    if (!cols.includes('status')) {
      tx.prepare("ALTER TABLE memory_pending ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'").run();
    }
    if (!cols.includes('claimed_by')) {
      tx.prepare('ALTER TABLE memory_pending ADD COLUMN claimed_by TEXT').run();
    }
  });
  pendingClaimMigrated.add(db);
}

const PENDING_COLS = 'id, profile, kind, action, payload, source, created_at, created_by, status, claimed_by';

/**
 * F5 — claim atomique d'un pending (UNE tx). Retourne :
 *   { row }            → claim OK (changes===1), row.status='claimed' : l'appelant agit seul ;
 *   { missing: true }   → ligne absente ;
 *   { conflict: true, row } → déjà claimée (status='claimed') → l'appelant doit répondre 409.
 */
export function claimPendingRow(db, id, claimedBy) {
  if (!db || typeof id !== 'string' || !RE_ID.test(id)) return { missing: true };
  ensurePendingClaimCols(db);
  const by = String(claimedBy || '').slice(0, 128) || null;
  return db.tx((tx) => {
    const row = tx.prepare(`SELECT ${PENDING_COLS} FROM memory_pending WHERE id = ?`).get(id) || null;
    if (!row) return { missing: true };
    if (String(row.status || 'pending') !== 'pending') return { conflict: true, row };
    const r = tx
      .prepare(`UPDATE memory_pending SET status = 'claimed', claimed_by = ? WHERE id = ? AND status = 'pending'`)
      .run(by, id);
    if (Number(r.changes) !== 1) return { conflict: true, row };
    return { row: { ...row, status: 'claimed', claimed_by: by } };
  });
}

/**
 * F5 — libère un claim (l'application de l'écriture a échoué → 422) : la ligne est CONSERVÉE et
 * redevient manipulable (status='pending', claimed_by=NULL), seulement si elle est encore claimée
 * par nous. Retourne true si le claim a été relâché.
 */
export function releasePendingClaim(db, id, claimedBy) {
  if (!db || typeof id !== 'string' || !RE_ID.test(id)) return false;
  ensurePendingClaimCols(db);
  const by = String(claimedBy || '').slice(0, 128) || null;
  return db.tx((tx) => {
    const r = tx
      .prepare(`UPDATE memory_pending SET status = 'pending', claimed_by = NULL WHERE id = ? AND status = 'claimed' AND claimed_by IS ?`)
      .run(id, by);
    return Number(r.changes) > 0;
  });
}

export function listPendingRows(db, profile) {
  if (!db) return [];
  const sql = profile
    ? `SELECT ${PENDING_COLS} FROM memory_pending WHERE profile = ? ORDER BY created_at ASC, id ASC`
    : `SELECT ${PENDING_COLS} FROM memory_pending ORDER BY created_at ASC, id ASC`;
  return db.prepare(sql).all(...(profile ? [String(profile)] : []));
}

export function getPendingRow(db, id) {
  if (!db || typeof id !== 'string' || !RE_ID.test(id)) return null;
  return db.prepare(`SELECT ${PENDING_COLS} FROM memory_pending WHERE id = ?`).get(id) || null;
}

export function deletePendingRow(db, id) {
  if (!db || typeof id !== 'string' || !RE_ID.test(id)) return false;
  return db.tx((tx) => Number(tx.prepare('DELETE FROM memory_pending WHERE id = ?').run(id).changes) > 0);
}

export function insertPendingRow(db, row) {
  const o = row && typeof row === 'object' ? row : {};
  const id = String(o.id || '');
  if (!RE_ID.test(id)) throw new HttpError(400, 'bad_request', 'id de pending invalide');
  const payload = typeof o.payload === 'string' ? o.payload : JSON.stringify(o.payload ?? {});
  db.tx((tx) => {
    tx.prepare(
      'INSERT INTO memory_pending (id, profile, kind, action, payload, source, created_at, created_by) VALUES (?,?,?,?,?,?,?,?)'
    ).run(
      id,
      o.profile != null ? String(o.profile) : null,
      String(o.kind || ''),
      String(o.action || ''),
      payload,
      o.source != null ? String(o.source).slice(0, 160) : null,
      o.created_at || new Date().toISOString(),
      o.created_by != null ? String(o.created_by).slice(0, 128) : null,
    );
  });
  return id;
}

// Applique une écriture en attente. row = ligne memory_pending (payload = JSON string).
// Retourne { kind, action, detail } ; lève HttpError en cas d'impossibilité.
export async function applyPendingRow(ctx, row) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string') {
    throw new HttpError(404, 'not_found', 'entrée pending introuvable');
  }
  let payload;
  try {
    payload = JSON.parse(String(row.payload || '{}'));
  } catch {
    throw new HttpError(422, 'invalid_payload', `payload JSON illisible (pending ${row.id})`);
  }
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const kind = String(row.kind || '');
  const action = String(row.action || '');
  const memCtx = { config: { homeDir: ctx.config.homeDir } }; // même ctx minimal que le pont MCP

  // kind=skill → write_skill via core/skillsmd.js (base inscriptible ~/.vibe/skills)
  if (kind === 'skill') {
    if (action !== 'write_skill') throw new HttpError(422, 'invalid_action', `action « ${action} » inconnue pour kind=skill (attendu write_skill)`);
    const content = String(p.content || '');
    const description = String(p.description || '');
    // F2 (verify-p4) — validation anti-injection P4.3 à l'APPROBATION aussi : un contenu injecté
    // (ligne insérée hors enfilage, ex. base écrite par une version antérieure) → 422 et la ligne
    // est CONSERVÉE par l'appelant (jamais écrite sur disque).
    try {
      validateEntryContent(content);
      validateEntryContent(description);
    } catch (e) {
      throw new HttpError(422, 'invalid_content', `contenu skill rejeté à l'approbation (P4.3) : ${String((e && e.message) || e).slice(0, 300)}`);
    }
    const base = path.join(vibeHome(), '.vibe', 'skills');
    const r = writeSkillFile(base, {
      name: String(p.name || ''),
      description,
      content,
    });
    try { markMemoryTouched(row.created_by); } catch { /* best-effort */ } // P4.8 — écriture appliquée pendant le run de created_by
    return { kind, action, detail: `skill « ${String(p.name || '')} » écrite (${r.bytes} octets) : ${r.path}` };
  }

  // kind memory|user|soul → add/patch/remove via core/memory.js (mêmes règles P4.2/P4.3)
  if (!RE_KIND.test(kind)) throw new HttpError(422, 'invalid_kind', `kind « ${kind} » invalide (attendu ${MEMORY_KINDS.join('|')}|skill)`);
  const name = String(row.profile || '');
  if (!RE_ID.test(name) || !hasProfile(ctx, name)) {
    throw new HttpError(404, 'not_found', `profil « ${name} » introuvable (pending ${row.id})`);
  }
  let detail;
  if (action === 'add') {
    const text = String(p.text ?? '');
    if (kind === 'soul') {
      const w = await writeDoc(memCtx, name, 'soul', text + '\n');
      if (!w) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
      detail = `SOUL.md du profil « ${name} » remplacé (${w.bytes} octets)`;
    } else {
      const r = addEntry(memCtx, name, kind, text);
      if (!r) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
      detail = `entrée ajoutée à « ${kind === 'user' ? 'USER.md' : 'MEMORY.md'} » du profil « ${name} » (${r.bytes} octets, ${r.entries} entrée(s))`;
    }
  } else if (action === 'patch') {
    const r = patchEntry(memCtx, name, kind, { find: p.find, replace: p.replace });
    if (!r) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    detail = `entrée patchée dans le document « ${kind} » du profil « ${name} » (${r.bytes} octets)`;
  } else if (action === 'remove') {
    const r = removeEntry(memCtx, name, kind, { contains: p.contains });
    if (!r) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    detail = `entrée supprimée du document « ${kind} » du profil « ${name} » (${r.bytes} octets)`;
  } else {
    throw new HttpError(422, 'invalid_action', `action « ${action} » invalide (attendu add|patch|remove|write_skill)`);
  }
  // effets de bord post-écriture (comme la route PUT) : régénère context/AGENTS.md du profil,
  // resync du prompt vibe si kind=soul — best-effort (ne masque pas l'écriture réussie)
  try {
    await refreshProfileContext(ctx, name, { withVibeSync: kind === 'soul' });
  } catch (e) {
    ctx.logger.warn('refresh contexte profil après approbation pending:', String((e && e.message) || e).slice(0, 150));
  }
  try { markMemoryTouched(row.created_by); } catch { /* best-effort */ } // P4.8 — écriture appliquée pendant le run de created_by
  return { kind, action, detail };
}

// Projection « admin » d'une ligne pending pour la route GET : le payload EST renvoyé (l'admin
// approuve en connaissance de cause — route authentifiée), mais l'AUDIT ne logue que id/kind/action.
function pendingToJson(row) {
  return {
    id: row.id,
    profile: row.profile,
    kind: row.kind,
    action: row.action,
    payload: row.payload,
    source: row.source,
    created_at: row.created_at,
    created_by: row.created_by,
    status: row.status || 'pending', // F5
    claimed_by: row.claimed_by != null ? row.claimed_by : null, // F5
  };
}

/* ==================== P4.6 — revue automatique (nudges) + P4.8 — marqueur « mémoire touchée » ====================
 * P4.6 (audit §5 ligne 323) — compteur de runs terminés par profil (table profile_stats,
 * migration v4 de core/db.js) : à chaque fin de run (hook onRunFinished des ponts vibe, même
 * mécanisme que cron.js — enregistré ici depuis register via ctx), runs_done est incrémenté
 * pour le profil de la session (si session.profile). Tous les `settings.v9.memory.nudgeInterval`
 * runs (défaut 10), le curator existant (curatorSession + CURATOR_PROMPT) est lancé EN
 * ARRIÈRE-PLAN sur la session dédiée du profil, avec --max-price = v9.memory.reviewMaxPrice
 * (défaut 0.05, passé en opts.maxPrice → --max-price côté headless, set_config_option côté ACP)
 * et --model = v9.memory.reviewModel si défini (posé sur session.model). PAS de curator
 * concurrent sur le même profil : garde in-memory (curatorBusy) + hasActiveRun sur la session
 * curator (champ curator) → 409/ignore si déjà actif. La session curator HÉRITE de la source du
 * run déclencheur (champ source = 'gateway' | 'cron' | source du run | 'web') pour que la file
 * de validation P4.5 (writeApproval) s'applique à ses écritures.
 *
 * P4.8 (audit §5 ligne 324) — marqueur « mémoire touchée pendant le run » : un simple Set
 * in-memory par session de run (markMemoryTouched, posé par applyPendingRow quand une écriture
 * APPROUVÉE est appliquée pour le run queued (created_by = VCW_RUN_SESSION)) + un re-check à la
 * fin du run : snapshot des mtimes des fichiers mémoire du profil de la session AU DÉMARRAGE du
 * run (wrap de ctx.vibe.startRun ci-dessous — tous les lanceurs web/gateway/cron passent par là),
 * comparé à la fin du run par consumeMemoryTouched → détecte aussi les écritures DIRECTES faites
 * par le pont MCP fils (hors process serveur). gateway.js consomme ce marqueur à la livraison de
 * fin de run pour envoyer « 💾 Mémoire mise à jour » (une fois par run). */

const RE_RUN_SOURCE_KIND = /^[a-z][a-z0-9-]{0,19}$/; // même forme que RE_SOURCE (core/runopts.js)
const NUDGE_INTERVAL_DEFAULT = 10;
const REVIEW_MAX_PRICE_DEFAULT = 0.05;

// Réglage v9.memory lu à chaque besoin (settings éditables à chaud, jamais mises en cache ici)
function memorySettings(ctx) {
  try {
    const st = ctx && ctx.store && typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
    const v9 = st && typeof st.v9 === 'object' && !Array.isArray(st.v9) ? st.v9 : {};
    const mem = v9.memory && typeof v9.memory === 'object' && !Array.isArray(v9.memory) ? v9.memory : {};
    return mem;
  } catch {
    return {};
  }
}

// Profil actif d'une session (même règle que ensureMemorySnapshot des ponts : profile || agent).
// F10 (verify-p4) — une session curator (champ curator) est EXCLUE : sessionProfileOf renvoie ''
// → ses runs ne sont PAS comptés dans profile_stats (pas de boucle curator-sur-curator) et aucun
// baseline de mtimes n'est pris (le profil actif du curator reste posé sur la session, F10 :
// VCW_RUN_PROFILE est donc posé au spawn même sans agent toml).
function sessionProfileOf(sess) {
  const s = sess || {};
  if (s.curator) return ''; // F10 — sessions curator exclues
  if (typeof s.profile === 'string' && RE_ID.test(s.profile)) return s.profile;
  if (typeof s.agent === 'string' && RE_ID.test(s.agent)) return s.agent;
  return '';
}

// P4.6 — garde in-memory : PAS de curator concurrent sur le même profil
const curatorBusy = new Set(); // profils avec un curator en cours de lancement/actif
// curation automatique en cours : profil → { triggerId, runId, curatorSessionId } (notification de fin)
const curatorTriggers = new Map();

// Notification « tâche de fond » diffusée sur le flux SSE d'une conversation (event
// 'background-task') : l'UI affiche un bandeau au lieu de laisser croire à une conversation.
function notifyBackgroundTask(ctx, sessionId, payload) {
  if (!sessionId || !RE_ID.test(sessionId) || !ctx.sse || typeof ctx.sse.broadcast !== 'function') return;
  try { ctx.sse.broadcast(sessionId, 'background-task', { kind: 'memory-curator', ...payload }); } catch { /* best-effort */ }
}

// Résumé final du curator (dernier message assistant de sa session), tronqué
function curatorSummary(ctx, session) {
  try {
    const entries = session && Array.isArray(session.entries) && session.entries.length
      ? session.entries
      : (typeof ctx.store.getEntries === 'function' ? ctx.store.getEntries(session.id) : []);
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e && e.type === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
        const t = e.text.replace(/\s+/g, ' ').trim();
        return t.length > 300 ? t.slice(0, 300) + '…' : t;
      }
    }
  } catch { /* ignore */ }
  return '';
}

// Source « kind » du run déclencheur, héritée par la session curator (champ source)
function triggerSourceOf(sess) {
  const s = sess || {};
  if (typeof s.gateway === 'string' && s.gateway) return 'gateway';
  if (typeof s.cronJobId === 'string' && s.cronJobId) return 'cron';
  if (typeof s.source === 'string' && RE_RUN_SOURCE_KIND.test(s.source)) return s.source;
  return 'web';
}

// P4.6 — lance le curator d'un profil en arrière-plan (session dédiée + CURATOR_PROMPT + budget).
// Appelé sans await depuis le hook onRunFinished. 409/ignore si un curator est déjà actif.
async function launchCurator(ctx, profile, triggerSession) {
  if (curatorBusy.has(profile)) return; // garde in-memory (course entre deux fins de run)
  const session = curatorSession(ctx, profile); // session dédiée (champ curator), créée si absente
  if (ctx.vibe.hasActiveRun(session)) return; // déjà actif → ignore (équivalent 409)
  curatorBusy.add(profile);
  try {
    const src = triggerSourceOf(triggerSession);
    // la session curator hérite de la source du run déclencheur → writeApproval (P4.5) s'applique
    session.source = src;
    const mem = memorySettings(ctx);
    if (typeof mem.reviewModel === 'string' && mem.reviewModel) session.model = mem.reviewModel; // → --model (1er run) / set_config_option model (ACP)
    // chaque curation repart d'une session vibe neuve : mémoire injectée à jour au 1er message,
    // pas d'historique de curations précédentes qui s'accumule (contexte et coût)
    session.vibeSessionId = null;
    session.updatedAt = new Date().toISOString();
    try { saveSessionMeta(ctx.store, session); } catch { /* best-effort : persisté au prochain save meta */ }
    const opts = { ip: 'memory-nudge', source: src };
    const mp = Number(mem.reviewMaxPrice);
    // --max-price = reviewMaxPrice (défaut 0.05) — passé en opts.maxPrice (vibe.js / vibe-acp.js)
    opts.maxPrice = Number.isFinite(mp) && mp >= 0 ? mp : REVIEW_MAX_PRICE_DEFAULT;
    const runId = await ctx.vibe.startRun(session, CURATOR_PROMPT(profile), opts);
    // notification « tâche de fond » sur la conversation qui l'a déclenchée (et à sa fin, voir
    // le hook de fin de run du curator dans register)
    const triggerId = triggerSession && typeof triggerSession.id === 'string' ? triggerSession.id : '';
    curatorTriggers.set(profile, { triggerId, runId, curatorSessionId: session.id });
    notifyBackgroundTask(ctx, triggerId, { state: 'running', profile, sessionId: session.id, runId });
    const db = pendingDb(ctx);
    if (db) {
      try {
        db.prepare('UPDATE profile_stats SET last_nudge_at = ? WHERE profile = ?').run(new Date().toISOString(), profile);
      } catch { /* best-effort */ }
    }
    auditCall(ctx, 'memory', 'memory.nudge', profile, `run:${runId} src:${src}`); // jamais le prompt
    ctx.logger.info(`P4.6 nudge : curator lancé pour le profil « ${profile} » (run ${runId}, source=${src}, max-price=${opts.maxPrice})`);
  } catch (e) {
    // 409 (run déjà actif sur la session curator) → ignoré silencieusement ; autre erreur → warn
    if (!(e && e.code === 'conflict')) {
      ctx.logger.warn('P4.6 nudge : lancement du curator a échoué:', String((e && e.message) || e).slice(0, 150));
    }
  } finally {
    // la garde est relâchée par le hook de fin du run curator (register) ; ici couvre le cas
    // où startRun a levé avant de poser activeRunId
    if (!ctx.vibe.hasActiveRun(session)) curatorBusy.delete(profile);
  }
}

/* ---------- P4.8 — marqueur « mémoire touchée pendant le run » ---------- */

// F12 (verify-p4, doc) — memoryTouched et memBaseline sont VOLONTAIREMENT in-memory :
//   - memoryTouched (Set de sessionId) : un run dont le marqueur n'est jamais consommé (session
//     web sans livraison gateway, ou consommation manquée) → aucune notification « 💾 Mémoire mise
//     à jour » pour ce run ; le marqueur est consommé UNE FOIS par consumeMemoryTouched ;
//   - memBaseline (Map sessionId → snapshot mtimes) : posée au startRun, consommée à la fin du run ;
//   - au RESTART du serveur, les marqueurs/baselines en mémoire sont PERDUS (les écritures déjà
//     faites restent sur disque — seules les notifications de fin de run en cours sont perdues).
const memoryTouched = new Set(); // sessionId de runs marqués (écriture approuvée appliquée — applyPendingRow)
const memBaseline = new Map(); // sessionId -> { '<fichier>': 'mtimeMs:size' } snapshot au startRun

// Fichiers mémoire/persona du profil surveillés (mtime) pour détecter une écriture pendant le run
function profileMemFiles(ctx, profile) {
  const dir = profileDirOrNull(ctx, profile); // realpath + contrôle de préfixe
  if (!dir) return [];
  return [
    path.join(dir, 'memory', 'MEMORY.md'),
    path.join(dir, 'memory', 'USER.md'),
    path.join(dir, 'SOUL.md'),
  ];
}

function statSnapshot(files) {
  const o = {};
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      o[f] = `${st.mtimeMs}:${st.size}`;
    } catch {
      o[f] = ''; // fichier absent
    }
  }
  return o;
}

function snapshotsDiffer(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    if ((a || {})[k] !== (b || {})[k]) return true;
  }
  return false;
}

// Marque le run de la session comme « mémoire touchée » (appelé par applyPendingRow avec
// created_by = VCW_RUN_SESSION du run qui a mis l'écriture en file)
export function markMemoryTouched(sessionId) {
  if (typeof sessionId === 'string' && RE_ID.test(sessionId)) memoryTouched.add(sessionId);
}

// Consomme le marqueur du run de la session : true si une écriture mémoire (add/patch/remove,
// approuvée ou directe) a eu lieu PENDANT ce run — marqueur explicite (applyPendingRow) OU
// re-check des mtimes des fichiers mémoire du profil entre le startRun et maintenant (écritures
// directes du pont MCP fils). Appelé UNE FOIS à la fin du run (par gateway.js à la livraison).
export function consumeMemoryTouched(ctx, session) {
  const sess = session || {};
  const sid = typeof sess.id === 'string' ? sess.id : '';
  if (!sid) return false;
  let touched = memoryTouched.has(sid);
  if (touched) memoryTouched.delete(sid);
  const base = memBaseline.get(sid);
  memBaseline.delete(sid);
  if (!touched && base) {
    const profile = sessionProfileOf(sess);
    if (profile) {
      const now = statSnapshot(profileMemFiles(ctx, profile));
      if (snapshotsDiffer(base, now)) touched = true;
    }
  }
  return touched;
}

/** Session dédiée au curator d'un profil : retrouvée (champ curator) ou créée (titre « Curator <name>»). */
function curatorSession(ctx, name) {
  const existing = ctx.store
    .listSessions()
    .find((s) => s && s.curator === name && s.kind !== 'mistral');
  if (existing) {
    // F10 (verify-p4) — profil actif posé (persisté) sur la session curator existante :
    // VCW_RUN_PROFILE = name au spawn du run (runContextEnv : session.profile || session.agent),
    // même SANS agent toml ~/.vibe/agents/<name>.toml → le curator peut écrire la mémoire.
    if (existing.profile !== name || existing.title !== curatorTitle(name)) {
      existing.profile = name;
      existing.title = curatorTitle(name); // ancien titre « Curator <name> » → titre de tâche de fond
      try { saveSessionMeta(ctx.store, existing); } catch { /* best-effort : persisté au prochain save */ }
    }
    return existing;
  }
  const now = new Date().toISOString();
  const agentToml = path.join(vibeHome(), '.vibe', 'agents', `${name}.toml`);
  const session = {
    id: randomUUID(),
    title: curatorTitle(name),
    titleAuto: false,
    workdir: ctx.config.homeDir, // homeDir (realpath, dans allowedDirs) — PAS le contexte du profil
    model: ctx.config.defaultModel,
    agent: fs.existsSync(agentToml) ? name : '', // persona SOUL.md si l'agent vibe est synchronisé
    profile: name, // F10 — profil actif posé (persisté) → VCW_RUN_PROFILE=name au spawn même sans agent toml ; sessionProfileOf exclut les curators du comptage profile_stats (pas de boucle)
    projectId: null,
    promptId: null,
    mode: null,
    approvalPolicy: ctx.config.defaultApproval,
    kind: 'vibe',
    mistralAgentId: null,
    vibeSessionId: null,
    curator: name,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
  };
  ctx.store.insertSession(session);
  return session;
}

export function register(ctx) {
  const { app } = ctx;

  // F5 (verify-p4) — migration des colonnes status/claimed_by de memory_pending à l'enregistrement
  // (in-tx, idempotente, via pendingDb → ensurePendingClaimCols) : les routes et la gateway la
  // re-jouent de toute façon à la première utilisation de pendingDb.
  try { pendingDb(ctx); } catch (e) {
    try { ctx.logger.warn('F5 migration memory_pending (status/claimed_by):', String((e && e.message) || e).slice(0, 150)); } catch { /* ignore */ }
  }

  // P4.6 — hook de fin de run (même mécanisme que cron.js : ctx.vibe.onRunFinished) :
  // compteur de runs terminés par profil (profile_stats, migration v4) + nudge tous les N runs.
  if (ctx.vibe && typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session) => {
      try {
        const sess = session || {};
        const sid = typeof sess.id === 'string' ? sess.id : '';
        if (sid && !sessionProfileOf(sess)) memBaseline.delete(sid); // P4.8 — nettoyage baseline (run sans profil, y compris curator F10)
        if (sess.curator) return; // F10 — session curator : pas de comptage profile_stats, pas de boucle curator-sur-curator
        const profile = sessionProfileOf(sess);
        if (!profile) return; // pas de profil → pas de compteur
        const db = pendingDb(ctx);
        if (!db) return; // state.db indisponible → pas de compteur (mode sans base)
        const mem = memorySettings(ctx);
        // nudgeInterval : 0 = curation automatique désactivée ; absent/invalide = défaut (10)
        const nudgeInterval = Number.isInteger(mem.nudgeInterval) && mem.nudgeInterval >= 0
          ? mem.nudgeInterval
          : NUDGE_INTERVAL_DEFAULT;
        let runsDone = 0;
        db.tx((tx) => {
          tx.prepare(
            'INSERT INTO profile_stats (profile, runs_done, last_nudge_at) VALUES (?, 1, NULL) ' +
            'ON CONFLICT(profile) DO UPDATE SET runs_done = runs_done + 1'
          ).run(profile);
          const row = tx.prepare('SELECT runs_done FROM profile_stats WHERE profile = ?').get(profile);
          runsDone = row ? Number(row.runs_done) || 0 : 0;
        });
        if (nudgeInterval > 0 && runsDone > 0 && runsDone % nudgeInterval === 0) {
          void launchCurator(ctx, profile, sess); // EN ARRIÈRE-PLAN (pas d'await dans le hook)
        }
      } catch (e) {
        ctx.logger.warn('P4.6 hook runFinished:', String((e && e.message) || e).slice(0, 150));
      }
    });
    // P4.6 — libération de la garde curator quand le run du curator se termine
    // (F10 : la session curator a un champ curator → sessionProfileOf renvoie '' → le hook
    // ci-dessus ne compte PAS ses runs dans profile_stats : pas de boucle curator-sur-curator)
    ctx.vibe.onRunFinished((s, state) => {
      try {
        if (!s || !s.curator) return;
        const profile = String(s.curator);
        curatorBusy.delete(profile);
        const t = curatorTriggers.get(profile);
        if (!t || t.curatorSessionId !== s.id) return; // curation manuelle : pas de conversation à notifier
        curatorTriggers.delete(profile);
        notifyBackgroundTask(ctx, t.triggerId, {
          state: state === 'done' ? 'done' : (state === 'stopped' ? 'stopped' : 'error'),
          profile,
          sessionId: s.id,
          runId: t.runId,
          summary: curatorSummary(ctx, s),
        });
      } catch { /* ignore */ }
    });
  }

  // P4.8 — snapshot des fichiers mémoire du profil de la session AU DÉMARRAGE de chaque run :
  // wrap de ctx.vibe.startRun (tous les lanceurs — web server.js, gateway.js, cron.js — appellent
  // ctx.vibe.startRun à l'exécution, donc voient le wrap). La comparaison à la fin du run
  // (consumeMemoryTouched, appelé par gateway.js) détecte les écritures mémoire DIRECTES faites
  // pendant le run par le pont MCP fils (process séparé : seul le disque est partagé).
  if (ctx.vibe && typeof ctx.vibe.startRun === 'function') {
    const origStartRun = ctx.vibe.startRun.bind(ctx.vibe);
    ctx.vibe.startRun = (session, text, opts = {}) => {
      try {
        const sess = session || {};
        const profile = sessionProfileOf(sess);
        if (profile && typeof sess.id === 'string' && sess.id) {
          memBaseline.set(String(sess.id), statSnapshot(profileMemFiles(ctx, profile)));
        }
      } catch { /* best-effort : un snapshot manqué ne bloque jamais le run */ }
      return origStartRun(session, text, opts);
    };
  }

  // P4.1 — migration au boot : pour chaque profil existant lu depuis <homeDir>/profiles
  // (liste des dossiers ^[A-Za-z0-9_-]{1,64}$ avec profile.toml — profiles.js lu en LECTURE SEULE),
  // MEMORY.md / USER.md existants passent au format entrées « § » : une entrée par paragraphe,
  // tronquée au plafond du kind (VIBECODEWEB_MEMORY_MAX_CHARS / VIBECODEWEB_USER_MAX_CHARS),
  // sauvegarde de l'original en <file>.pre-entries-<ts>. Idempotent (1re ligne déjà « § » → rien).
  // SOUL.md n'est PAS migré (document entier, plafond MAX_DOC_CHARS). Toute erreur est loguée
  // (warn) sans empêcher le boot : le fichier est conservé tel quel.
  // F8 (verify-p4) — chaque migration est exécutée SOUS VERROU cross-process (withLockSync sur
  // <file>.lock, le MÊME mutex que core/memory.js writeDoc/addEntry et le pont MCP) : une migration
  // au boot concurrente avec un autre process (2e boot, pont) ne perd aucune écriture et reste
  // idempotente.
  try {
    const root = path.join(ctx.config.homeDir, 'profiles');
    let names = [];
    try {
      names = fs.readdirSync(root).filter((n) => RE_ID.test(n) && fs.statSync(path.join(root, n)).isDirectory());
    } catch { names = []; }
    for (const name of names) {
      const dir = profileDirOrNull(ctx, name); // realpath + contrôle de préfixe (403 si symlink hors racine)
      if (!dir) continue;
      for (const kind of ['memory', 'user']) {
        const file = path.join(dir, docRelPath(kind));
        if (!fs.existsSync(file)) continue;
        try {
          // F8 — migration sous le verrou cross-process du document (retry 8 s, lock périmé
          // repris après 30 s : un process mort en tenant le lock ne bloque pas le boot)
          const migrated = withLockSync(`${file}.lock`, () => migrateDocToEntries(file, maxCharsForKind(kind)));
          if (migrated) {
            ctx.logger.info(`P4.1 migration mémoire « ${name}/${kind} » → format entrées « § » (sauvegarde ${path.basename(file)}.pre-entries-<ts>)`);
          }
        } catch (e) {
          ctx.logger.warn(`P4.1 migration mémoire « ${name}/${kind} » échouée, fichier conservé tel quel :`, String((e && e.message) || e).slice(0, 150));
        }
      }
    }
  } catch (e) {
    ctx.logger.warn('P4.1 migration mémoire au boot interrompue :', String((e && e.message) || e).slice(0, 150));
  }

  // P4.5 — file de validation (state.db, migration v3) : routes ENREGISTRÉES AVANT
  // /api/profiles/:name/memory/:kind (le routeur matche au premier enregistré : « pending »
  // ne doit pas être capturé par le paramètre :kind).
  // Toutes wrappées auth + X-Requested-With + audit ; l'audit ne logue QUE ids/kind/action,
  // JAMAIS le contenu du payload.

  // GET /api/profiles/:name/memory/pending → { pending: [...] } (payload inclus : l'admin approuve
  // en connaissance de cause — route authentifiée ; l'audit, lui, ne retient que n:<count>)
  app.get('/api/profiles/:name/memory/pending', wrap(ctx, 'GET', '/api/profiles/:name/memory/pending', async (c) => {
    const name = c.params.name;
    requireProfile(ctx, name); // 400 name invalide, 404 profil inconnu
    const db = pendingDb(ctx);
    if (!db) throw new HttpError(503, 'not_available', 'state.db indisponible — file de validation inactive (mode sans base)');
    const rows = listPendingRows(db, name);
    auditCall(ctx, c.ip, 'memory.pending.list', name, `n:${rows.length}`); // jamais de contenu
    sendJson(c.res, 200, { pending: rows.map(pendingToJson) });
  }));

  // GET /api/memory/pending → { pending: [...] } tous profils confondus (admin)
  app.get('/api/memory/pending', wrap(ctx, 'GET', '/api/memory/pending', async (c) => {
    const db = pendingDb(ctx);
    if (!db) throw new HttpError(503, 'not_available', 'state.db indisponible — file de validation inactive (mode sans base)');
    const rows = listPendingRows(db, null);
    auditCall(ctx, c.ip, 'memory.pending.list', '*', `n:${rows.length}`); // jamais de contenu
    sendJson(c.res, 200, { pending: rows.map(pendingToJson) });
  }));

  // POST /api/profiles/:name/memory/pending/:id body {action: approve|reject} →
  //   approve : CLAIM atomique (F5, UNE tx : UPDATE … WHERE status='pending', n'agir que si
  //             changes===1) puis applique l'écriture (core/memory.js ou core/skillsmd.js) PUIS
  //             supprime la ligne ; si l'application échoue (doublon/plafond/ambigu/profil
  //             disparu/contenu injecté F2…) → claim relâché, 422 (ou l'erreur duck-typée), la ligne
  //             est CONSERVÉE (reject manuel possible) ;
  //   reject  : claim atomique puis supprime la ligne sans rien écrire ;
  //   404 si id inconnu (ou profil ≠ name), 409 si déjà claimé par un autre traitement
  //   (approve/reject concurrent — F5), 400 si action invalide.
  app.post('/api/profiles/:name/memory/pending/:id', wrap(ctx, 'POST', '/api/profiles/:name/memory/pending/:id', async (c) => {
    const { res, body, params, ip } = c;
    const name = params.name;
    requireProfile(ctx, name);
    const id = String(params.id || '');
    if (!RE_ID.test(id)) throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    const action = body && typeof body.action === 'string' ? body.action : '';
    if (!['approve', 'reject'].includes(action)) {
      throw new HttpError(400, 'bad_request', 'action invalide (attendu approve|reject)');
    }
    const db = pendingDb(ctx);
    if (!db) throw new HttpError(503, 'not_available', 'state.db indisponible — file de validation inactive (mode sans base)');
    // règle profil (inchangée) : 404 si inconnu, ou si la ligne appartient à un AUTRE profil (les
    // pendings skill sans profil restent approuvables depuis n'importe quelle route profil)
    const existing = getPendingRow(db, id);
    if (!existing || (existing.profile != null && String(existing.profile) !== name)) {
      throw new HttpError(404, 'not_found', `pending « ${id} » introuvable pour le profil « ${name} »`);
    }
    // F5 — claim atomique AVANT toute action (UNE tx) : un approve/reject concurrent sur le même
    // id voit status='claimed' → 409, aucune double écriture
    const by = `web:${ip || 'local'}`;
    const claim = claimPendingRow(db, id, by);
    if (claim.missing) {
      throw new HttpError(404, 'not_found', `pending « ${id} » introuvable pour le profil « ${name} »`);
    }
    if (claim.conflict) {
      throw new HttpError(409, 'conflict', `pending « ${id} » déjà en cours de traitement (claimed_by=${claim.row.claimed_by || '?'}) — réessayez plus tard`);
    }
    const row = claim.row;
    if (action === 'reject') {
      // F6 (verify-p5c) — suppression DANS UN TRY : si elle échoue, le claim est RELÂCHÉ
      // (status repasse 'pending', ligne conservée) et l'erreur repart en 500 propre.
      try {
        deletePendingRow(db, id);
      } catch (e) {
        releasePendingClaim(db, id, by);
        throw new HttpError(500, 'internal', `suppression du pending impossible: ${String((e && e.message) || e).slice(0, 160)}`);
      }
      auditCall(ctx, ip, 'memory.pending.reject', `${name}/${id}`, `${row.kind}/${row.action}`); // jamais le contenu
      sendJson(res, 200, { id, status: 'rejected' });
      return;
    }
    // approve : applique l'écriture puis supprime la ligne ( DANS UNE TX pour la suppression :
    // l'écriture disque, elle, est atomique via core/memory.js — ordre : écriture d'abord, puis
    // suppression de la ligne ; si l'écriture lève → claim relâché + 422 et la ligne reste)
    let applied;
    try {
      applied = await applyPendingRow(ctx, row);
    } catch (e) {
      releasePendingClaim(db, id, by); // F5 — claim relâché, ligne conservée (reject manuel possible)
      if (e && Number.isInteger(e.status)) throw e; // HttpError (404/422…) → propagée telle quelle
      throw new HttpError(422, 'apply_failed', String((e && e.message) || e).slice(0, 300));
    }
    // F6 (verify-p5c) — idem : si la suppression de la ligne échoue APRES une écriture réussie,
    // le claim est relâché (la ligne repasse 'pending', un reject manuel reste possible).
    try {
      deletePendingRow(db, id);
    } catch (e) {
      releasePendingClaim(db, id, by);
      throw new HttpError(500, 'internal', `suppression du pending impossible après application: ${String((e && e.message) || e).slice(0, 160)}`);
    }
    auditCall(ctx, ip, 'memory.pending.approve', `${name}/${id}`, `${row.kind}/${row.action}`); // jamais le contenu
    sendJson(res, 200, { id, status: 'approved', kind: applied.kind, action: applied.action, detail: applied.detail });
  }));

  // GET /api/profiles/:name/memory → { memory, user, soul }
  app.get('/api/profiles/:name/memory', wrap(ctx, 'GET', '/api/profiles/:name/memory', async (c) => {
    const name = c.params.name;
    requireProfile(ctx, name);
    sendJson(c.res, 200, {
      memory: readDoc(ctx, name, 'memory') ?? '',
      user: readDoc(ctx, name, 'user') ?? '',
      soul: readDoc(ctx, name, 'soul') ?? '',
    });
  }));

  // GET /api/profiles/:name/memory/:kind → { kind, content }
  app.get('/api/profiles/:name/memory/:kind', wrap(ctx, 'GET', '/api/profiles/:name/memory/:kind', async (c) => {
    const { name, kind } = c.params;
    if (!RE_KIND.test(String(kind))) {
      throw new HttpError(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
    }
    const content = readDoc(ctx, name, kind); // 400 si name invalide, null si profil inconnu
    if (content === null) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    sendJson(c.res, 200, { kind, content });
  }));

  // PUT /api/profiles/:name/memory/:kind body {content} → { kind, bytes }
  app.put('/api/profiles/:name/memory/:kind', wrap(ctx, 'PUT', '/api/profiles/:name/memory/:kind', async (c) => {
    const { res, body, params, ip } = c;
    const { name, kind } = params;
    if (!RE_KIND.test(String(kind))) {
      throw new HttpError(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (typeof body.content !== 'string' || body.content.length > MAX_DOC_CHARS) {
      throw new HttpError(400, 'bad_request', `content invalide (chaîne requise, <= ${MAX_DOC_CHARS} car.)`);
    }
    // P4.3 — la route PUT passe par la même validation anti-injection que add/patch (core/memory.js)
    validateEntryContent(body.content);
    // P4.1 — PUT garde la sémantique « document entier » mais tronqué au plafond du kind
    // (VIBECODEWEB_MEMORY_MAX_CHARS / VIBECODEWEB_USER_MAX_CHARS ; MAX_DOC_CHARS = plafond absolu ci-dessus)
    const maxChars = maxCharsForKind(kind);
    const content = body.content.length > maxChars ? body.content.slice(0, maxChars) : body.content;
    const w = await writeDoc(ctx, name, kind, content); // 400 name/kind, 403 hors racine, null si profil inconnu ; verrou + P4.3 + atomique 0600
    if (!w) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    // le contexte du profil (AGENTS.md injecté à la prochaine session) reflète la mémoire à jour ;
    // kind=soul → resynchronise aussi le prompt vibe (~/.vibe/prompts/<name>.md)
    try {
      await refreshProfileContext(ctx, name, { withVibeSync: kind === 'soul' });
    } catch (e) {
      ctx.logger.warn('refresh contexte profil après écriture mémoire:', String((e && e.message) || e).slice(0, 150));
    }
    auditCall(ctx, ip, 'memory.write', `${name}/${kind}`, `bytes:${w.bytes}`); // jamais le contenu
    sendJson(res, 200, { kind, bytes: w.bytes });
  }));

  // POST /api/profiles/:name/memory/curate body {sessionId?} → 202 { sessionId, runId }
  app.post('/api/profiles/:name/memory/curate', wrap(ctx, 'POST', '/api/profiles/:name/memory/curate', async (c) => {
    const { res, body, params, ip } = c;
    const name = params.name;
    requireProfile(ctx, name); // 400 si name invalide, 404 si profil inconnu
    let session;
    const sid = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (sid) {
      if (!RE_ID.test(sid)) throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      session = ctx.store.getSession(sid);
      if (!session) throw new HttpError(404, 'not_found', `session « ${sid} » introuvable`);
    } else {
      session = curatorSession(ctx, name); // dédiée « Curation mémoire · <name> », créée si absente
      if (!ctx.vibe.hasActiveRun(session)) session.vibeSessionId = null; // curation = session vibe neuve
    }
    if (ctx.vibe.hasActiveRun(session)) {
      throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session de curation');
    }
    const runId = await ctx.vibe.startRun(session, CURATOR_PROMPT(name), { ip });
    auditCall(ctx, ip, 'memory.curate', name, `session:${session.id} run:${runId}`); // jamais le prompt
    sendJson(res, 202, { sessionId: session.id, runId });
  }));
}
