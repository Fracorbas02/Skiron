// src/core/notes.js — notes de l'agent : mémoire d'archive ILLIMITÉE et recherchable, par profil.
//
// Deux étages de mémoire dans Skiron :
//   - MEMORY.md / USER.md (core/memory.js) : petits, plafonnés, injectés au début de CHAQUE session ;
//   - les notes (ce module, table `notes` de state.db, migration v6) : sans plafond global, lues
//     seulement quand l'agent les cherche (outils MCP vcw_notes_*). Un rapport, une veille, une
//     procédure, des résultats d'analyse vont ici ; MEMORY garde l'essentiel et un renvoi.
//
// Module pur côté I/O : toutes les fonctions reçoivent le handle openStateDb (src/core/db.js :
// { prepare, tx }) — utilisé par le serveur (ctx.store.db) et par le pont MCP (process séparé, même
// fichier en WAL). Aucune importation de node:sqlite ici.
//
// Règles :
//   - toujours scopé par profil (WHERE profile = ?) : un profil ne voit ni ne modifie jamais les
//     notes d'un autre ;
//   - contenu contrôlé par validateNoteContent (pas de caractères invisibles, pas de secrets) ;
//   - borne de sécurité PAR NOTE (NOTE_BODY_MAX), pas de plafond sur le nombre ni le total ;
//   - recherche : FTS5 trigram (insensible casse/accents) sur titre + corps + tags, tous les mots
//     (>= 3 car.) requis, repli « au moins un mot » classé par pertinence si aucun résultat,
//     repli LIKE pour une requête trop courte ; la syntaxe MATCH n'est jamais exposée.
import { randomUUID } from 'node:crypto';
import { validateNoteContent } from './memory.js';
import { ftsPhrase, likeEscape, snippetAround, FTS_MIN_Q } from './search.js';

export const NOTE_TITLE_MAX = 200;
export const NOTE_BODY_MAX = 1_000_000; // borne de sécurité par note (~1 Mo de texte), pas un plafond global
export const NOTE_TAGS_MAX = 20;
export const NOTES_SEARCH_DEFAULT = 10;
export const NOTES_SEARCH_MAX = 50;
const RE_TAG = /^[\p{L}\p{N}_.-]{1,40}$/u;
const RE_NOTE_ID = /^[A-Za-z0-9-]{8,64}$/;
const RE_PROFILE = /^[A-Za-z0-9_-]{1,64}$/;

function duck(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

function profileOrThrow(profile) {
  if (typeof profile !== 'string' || !RE_PROFILE.test(profile)) {
    throw duck(400, 'bad_request', 'profil invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  return profile;
}

function idOrThrow(id) {
  if (typeof id !== 'string' || !RE_NOTE_ID.test(id)) throw duck(400, 'bad_request', 'id de note invalide');
  return id;
}

function titleOrThrow(title) {
  const t = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  if (!t) throw duck(400, 'bad_request', 'title requis (titre court de la note)');
  if (t.length > NOTE_TITLE_MAX) throw duck(400, 'bad_request', `title trop long (${t.length} > ${NOTE_TITLE_MAX} car.)`);
  validateNoteContent(t);
  return t;
}

function bodyOrThrow(body, field = 'body') {
  if (typeof body !== 'string' || !body.trim()) throw duck(400, 'bad_request', `${field} requis (contenu de la note)`);
  if (body.length > NOTE_BODY_MAX) {
    throw duck(413, 'too_large', `${field} trop long (${body.length} > ${NOTE_BODY_MAX} car. par note) — découpe en plusieurs notes`);
  }
  validateNoteContent(body);
  return body;
}

/** Normalise des tags (tableau ou chaîne « a, b c ») → tableau dédoublonné en minuscules. */
export function normalizeTags(tags) {
  if (tags === undefined || tags === null || tags === '') return [];
  const list = Array.isArray(tags) ? tags : String(tags).split(/[\s,;]+/);
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') throw duck(400, 'bad_request', 'tags : chaînes attendues');
    const t = raw.trim().replace(/^#/, '').toLocaleLowerCase('fr');
    if (!t) continue;
    if (!RE_TAG.test(t)) throw duck(400, 'bad_request', `tag invalide « ${t.slice(0, 40)} » (lettres, chiffres, _ . - ; 40 car. max)`);
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > NOTE_TAGS_MAX) throw duck(400, 'bad_request', `trop de tags (${out.length} > ${NOTE_TAGS_MAX})`);
  return out;
}

const tagsToCol = (tags) => tags.join(' ');
const colToTags = (col) => String(col || '').split(' ').filter(Boolean);

function rowToNote(r) {
  return {
    id: r.id,
    profile: r.profile,
    title: r.title,
    body: r.body,
    tags: colToTags(r.tags),
    sourceSessionId: r.source_session_id || null,
    createdAt: new Date(Number(r.created_at)).toISOString(),
    updatedAt: new Date(Number(r.updated_at)).toISOString(),
  };
}

/** Crée une note. @returns note complète. */
export function addNote(db, { profile, title, body, tags, sessionId } = {}) {
  profileOrThrow(profile);
  const t = titleOrThrow(title);
  const b = bodyOrThrow(body);
  const tg = normalizeTags(tags);
  const now = Date.now();
  const id = randomUUID();
  const src = typeof sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(sessionId) ? sessionId : null;
  db.tx(() => {
    db.prepare(
      'INSERT INTO notes (id, profile, title, body, tags, source_session_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run(id, profile, t, b, tagsToCol(tg), src, now, now);
  });
  return getNote(db, profile, id);
}

/** Lit une note du profil (null si absente ou d'un autre profil). */
export function getNote(db, profile, id) {
  profileOrThrow(profile);
  idOrThrow(id);
  const r = db.prepare('SELECT * FROM notes WHERE id = ? AND profile = ?').get(id, profile);
  return r ? rowToNote(r) : null;
}

/**
 * Modifie une note : title / body (remplacement) / append (ajout à la fin) / tags (remplacement).
 * @returns note complète, ou null si absente.
 */
export function updateNote(db, { profile, id, title, body, append, tags } = {}) {
  profileOrThrow(profile);
  idOrThrow(id);
  if (title === undefined && body === undefined && append === undefined && tags === undefined) {
    throw duck(400, 'bad_request', 'rien à modifier (title, body, append ou tags)');
  }
  return db.tx(() => {
    const r = db.prepare('SELECT * FROM notes WHERE id = ? AND profile = ?').get(id, profile);
    if (!r) return null;
    const nextTitle = title !== undefined ? titleOrThrow(title) : r.title;
    let nextBody = body !== undefined ? bodyOrThrow(body) : r.body;
    if (append !== undefined) {
      bodyOrThrow(append, 'append');
      nextBody = nextBody.replace(/\s+$/, '') + '\n\n' + append;
      if (nextBody.length > NOTE_BODY_MAX) {
        throw duck(413, 'too_large', `la note dépasserait ${NOTE_BODY_MAX} car. — crée une note de suite`);
      }
    }
    const nextTags = tags !== undefined ? tagsToCol(normalizeTags(tags)) : r.tags;
    db.prepare('UPDATE notes SET title = ?, body = ?, tags = ?, updated_at = ? WHERE id = ? AND profile = ?')
      .run(nextTitle, nextBody, nextTags, Math.max(Date.now(), Number(r.updated_at) + 1), id, profile);
    return rowToNote(db.prepare('SELECT * FROM notes WHERE id = ?').get(id));
  });
}

/** Supprime une note du profil. @returns true si supprimée, false si absente. */
export function removeNote(db, profile, id) {
  profileOrThrow(profile);
  idOrThrow(id);
  let changes = 0;
  db.tx(() => {
    changes = Number(db.prepare('DELETE FROM notes WHERE id = ? AND profile = ?').run(id, profile).changes) || 0;
  });
  return changes > 0;
}

/** Nombre de notes d'un profil. */
export function countNotes(db, profile) {
  profileOrThrow(profile);
  return Number(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE profile = ?').get(profile).n) || 0;
}

/**
 * Recherche dans les notes d'un profil.
 * @param {object} o
 * @param {string} o.profile
 * @param {string} [o.q]     mots-clés ; vide → notes les plus récentes
 * @param {string} [o.tag]   filtre sur un tag exact
 * @param {number} [o.limit] défaut 10, max 50
 * @returns {{ total:number, hits:Array<{id,title,tags,updatedAt,snippet}>, mode:string }}
 *   total = nombre de notes du profil ; mode = 'recent' | 'all-words' | 'any-word' | 'like'
 */
export function searchNotes(db, { profile, q, tag, limit } = {}) {
  profileOrThrow(profile);
  const lim = Math.max(1, Math.min(Number.isInteger(limit) ? limit : NOTES_SEARCH_DEFAULT, NOTES_SEARCH_MAX));
  const total = countNotes(db, profile);
  let tagFilter = '';
  const tagParams = [];
  if (tag !== undefined && tag !== null && tag !== '') {
    const [t] = normalizeTags([String(tag)]);
    tagFilter = " AND (' ' || n.tags || ' ') LIKE ? ESCAPE '\\'";
    tagParams.push('% ' + likeEscape(t) + ' %');
  }
  const query = typeof q === 'string' ? q.replace(/\s+/g, ' ').trim() : '';
  const toHit = (r, snippet) => ({
    id: r.id,
    title: r.title,
    tags: colToTags(r.tags),
    updatedAt: new Date(Number(r.updated_at)).toISOString(),
    snippet,
  });

  if (!query) {
    const rows = db.prepare(
      `SELECT n.* FROM notes n WHERE n.profile = ?${tagFilter} ORDER BY n.updated_at DESC LIMIT ?`
    ).all(profile, ...tagParams, lim);
    return { total, mode: 'recent', hits: rows.map((r) => toHit(r, r.body.slice(0, 240))) };
  }

  const words = [...new Set(query.split(' ').filter((w) => w.length >= FTS_MIN_Q))].slice(0, 12);
  if (words.length === 0) {
    // requête trop courte pour le trigram → LIKE sur titre, corps et tags
    const like = '%' + likeEscape(query) + '%';
    const rows = db.prepare(
      `SELECT n.* FROM notes n
        WHERE n.profile = ?${tagFilter}
          AND (n.title LIKE ? ESCAPE '\\' OR n.body LIKE ? ESCAPE '\\' OR n.tags LIKE ? ESCAPE '\\')
        ORDER BY n.updated_at DESC LIMIT ?`
    ).all(profile, ...tagParams, like, like, like, lim);
    return { total, mode: 'like', hits: rows.map((r) => toHit(r, snippetAround(r.body, query))) };
  }

  const run = (match) => db.prepare(
    `SELECT n.*, bm25(notes_fts, 5.0, 1.0, 3.0) AS rank,
            snippet(notes_fts, 1, '«', '»', '…', 24) AS snip
       FROM notes_fts
       JOIN notes n ON n.rowid = notes_fts.rowid
      WHERE notes_fts MATCH ? AND n.profile = ?${tagFilter}
      ORDER BY rank, n.updated_at DESC
      LIMIT ?`
  ).all(match, profile, ...tagParams, lim);
  // chaque mot est une phrase échappée (ftsPhrase) : aucun opérateur MATCH n'est interprété
  const phrases = words.map(ftsPhrase);
  let mode = 'all-words';
  let rows = run(phrases.join(' AND '));
  if (rows.length === 0 && phrases.length > 1) {
    mode = 'any-word';
    rows = run(phrases.join(' OR '));
  }
  return {
    total,
    mode,
    hits: rows.map((r) => toHit(r, String(r.snip || '').trim() || snippetAround(r.body, words[0]))),
  };
}

/** Toutes les notes de tous les profils (export de sauvegarde). */
export function exportAllNotes(db) {
  return db.prepare('SELECT * FROM notes ORDER BY created_at, id').all().map(rowToNote);
}

/**
 * Valide une note exportée (bundle de sauvegarde, snapshot) SANS rien écrire : mêmes contrôles
 * qu'à la création. @returns les valeurs de colonnes prêtes à insérer ; throw (400/413) sinon.
 */
export function normalizeExportedNote(n) {
  if (!n || typeof n !== 'object' || Array.isArray(n)) throw duck(400, 'bad_request', 'note exportée : objet requis');
  const profile = profileOrThrow(n.profile);
  const id = idOrThrow(n.id);
  const title = titleOrThrow(n.title);
  const body = bodyOrThrow(n.body);
  const tags = tagsToCol(normalizeTags(n.tags));
  const created = Date.parse(n.createdAt) || Date.now();
  const updated = Date.parse(n.updatedAt) || created;
  const src = typeof n.sourceSessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(n.sourceSessionId) ? n.sourceSessionId : null;
  return { id, profile, title, body, tags, src, created, updated };
}

/**
 * Réinsère une note exportée (restauration de sauvegarde / snapshot) : upsert par id, contenu
 * revalidé (normalizeExportedNote). @returns true si écrite.
 */
export function upsertNoteFromExport(db, n) {
  const v = normalizeExportedNote(n);
  db.tx(() => {
    db.prepare(
      `INSERT INTO notes (id, profile, title, body, tags, source_session_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET profile = excluded.profile, title = excluded.title, body = excluded.body,
         tags = excluded.tags, source_session_id = excluded.source_session_id, updated_at = excluded.updated_at`
    ).run(v.id, v.profile, v.title, v.body, v.tags, v.src, v.created, v.updated);
  });
  return true;
}

/** Ligne brute de la table notes (ex. lue dans le state.db d'un snapshot) → format exporté. */
export function noteFromRow(r) {
  return rowToNote(r);
}
