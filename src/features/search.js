// src/features/search.js — B6 « Recherche améliorée (BM25 + cross-source) » de CONTRACT-FEATURES.md.
// Auto-chargée par le chargeur (src/core/features.js), kit partagé de ./mcp.js (wrap auth + audit).
//
// Route (GET, lecture seule) :
//   GET /api/search?q=&sources=sessions,notes,memory&profile=&limit=&expand=1
//     → 200 { q, sources, profile, expand, modes, counts,
//              hits: [{ source, id, score, snippet, … }] }   (score normalisé par source, tri desc)
//     - q        : requis, >= 2 car. (SEARCH_MIN_Q), <= 200 car. (CROSS_QUERY_MAX) ;
//     - sources  : liste blanche sessions|notes|memory séparés par des virgules (défaut : toutes) ;
//     - profile  : ^[A-Za-z0-9_-]{1,64}$ (RE_ID) ; REQUIS pour les sources notes/memory
//                  (scoping strict : un profil ne voit jamais les notes/mémoire d'un autre) ;
//                  filtre optionnel pour sessions ; profil inconnu → résultats vides (200),
//                  jamais de 404 (pas d'oracle d'énumération des profils) ;
//     - limit    : entier >= 1, plafonné à 50 (CROSS_SEARCH_LIMIT_MAX — SEARCH_LIMIT_MAX=100 des
//                  routes historiques est inchangé) ;
//     - expand=1 : expansion FR (synonymes courants, expandQueryFr de core/search.js).
//
// Sécurité :
//   - auth (cookie/Bearer) via wrap AVANT toute lecture ; route en GET (pas de CSRF mutant) ;
//   - aucune syntaxe MATCH exposée : chaque terme passe par ftsPhrase, les replis LIKE par
//     likeEscape (core/search.js) ;
//   - base ouverte en READ-ONLY dédié (node:sqlite DatabaseSync readOnly + PRAGMA query_only,
//     repli sur le handle partagé ctx.store.db) : la route n'écrit JAMAIS dans state.db ;
//   - mémoire lue via core/memory.js (readDoc : RE_ID + realpath + préfixe sous <homeDir>/profiles,
//     anti-symlink) ; documents filtrés sur le profil demandé, re-filtrés dans core/search.js ;
//   - audit = longueur de q + sources + profil + nb de hits, JAMAIS la requête elle-même ;
//   - aucun contenu de message loggué.
//
// Zéro dépendance externe — Node >= 22.13, stdlib uniquement.

import { HttpError, RE_ID, wrap, auditCall, sendJson } from './mcp.js';
import {
  searchAll,
  CROSS_SOURCES,
  CROSS_SEARCH_LIMIT_MAX,
  CROSS_SEARCH_DEFAULT_LIMIT,
  CROSS_QUERY_MAX,
  MEMORY_DOCS_MAX,
  SEARCH_MIN_Q,
} from '../core/search.js';
import {
  readDoc,
  parseEntries,
  entryText as memoryEntryText,
  profileDirOrNull,
  MEMORY_KINDS,
} from '../core/memory.js';

/* ---------- Base en lecture seule (connexion dédiée, repli handle partagé) ---------- */

// Cache par chemin de base : handle read-only, ou null si l'ouverture a échoué (→ repli sur le
// handle partagé, qui ne sert ici que des SELECT de toute façon).
const roCache = new Map();

async function readOnlyDb(ctx) {
  const shared =
    ctx && ctx.store && ctx.store.db && typeof ctx.store.db.prepare === 'function' ? ctx.store.db : null;
  const p = shared && typeof shared.path === 'string' ? shared.path : null;
  if (!p || p === ':memory:') return shared;
  if (roCache.has(p)) return roCache.get(p) || shared;
  let handle = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(p, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=5000'); } catch { /* best-effort */ }
    try { db.exec('PRAGMA query_only=ON'); } catch { /* best-effort (déjà read-only) */ }
    const cache = new Map();
    handle = {
      path: p,
      readOnly: true,
      prepare(sql) {
        let st = cache.get(sql);
        if (!st) {
          st = db.prepare(sql);
          cache.set(sql, st);
        }
        return st;
      },
      close() {
        try { db.close(); } catch { /* déjà fermée */ }
      },
    };
  } catch {
    handle = null; // repli : handle partagé (SELECT uniquement dans searchAll)
  }
  roCache.set(p, handle);
  return handle || shared;
}

/* ---------- Documents mémoire du profil (disque, via core/memory.js) ---------- */

// Lit MEMORY.md / USER.md / SOUL.md du profil et les découpe en entrées « § » indexables.
// Profil inconnu → tableau vide (pas de 404 : pas d'oracle d'énumération). Les erreurs de
// validation (400/403 : nom invalide, symlink hors racine) sont propagées (fail-closed).
function readProfileMemoryDocs(ctx, profile) {
  const docs = [];
  const dir = profileDirOrNull(ctx, profile); // 400 nom invalide, 403 hors racine, null si inconnu
  if (!dir) return docs;
  for (const kind of MEMORY_KINDS) {
    let content = '';
    try {
      content = readDoc(ctx, profile, kind) || '';
    } catch {
      content = '';
    }
    if (!content.trim()) continue;
    let entries = [];
    try {
      entries = parseEntries(content);
    } catch {
      entries = [];
    }
    for (let i = 0; i < entries.length && docs.length < MEMORY_DOCS_MAX; i++) {
      const text = memoryEntryText(entries[i]);
      if (!text.trim()) continue;
      docs.push({
        id: `${profile}/${kind}#${i}`,
        profile,
        kind,
        index: i,
        head: entries[i].head || '',
        text,
      });
    }
  }
  return docs;
}

/* ---------- Route ---------- */

export function register(ctx) {
  const { app } = ctx;
  if (!app || typeof app.get !== 'function') return;

  app.get('/api/search', wrap(ctx, 'GET', '/api/search', async (c) => {
    const { res, ip } = c;
    const query = c.query || {};
    const q = query && typeof query.q === 'string' ? query.q : '';
    const trimmed = q.replace(/\s+/g, ' ').trim();
    if (trimmed.length < SEARCH_MIN_Q) {
      throw new HttpError(400, 'bad_request', `paramètre q requis (>= ${SEARCH_MIN_Q} caractères)`);
    }
    if (trimmed.length > CROSS_QUERY_MAX) {
      throw new HttpError(400, 'bad_request', `q trop long (${trimmed.length} > ${CROSS_QUERY_MAX} car.)`);
    }

    // sources : liste blanche, défaut = toutes
    let sources = [...CROSS_SOURCES];
    if (query.sources !== undefined && query.sources !== '') {
      const list = String(query.sources).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!list.length || list.some((s) => !CROSS_SOURCES.includes(s))) {
        throw new HttpError(400, 'bad_request', `sources invalide (attendu : ${CROSS_SOURCES.join(', ')}, séparés par des virgules)`);
      }
      sources = [...new Set(list)];
    }

    // profile : RE_ID ; REQUIS pour notes/memory (scoping strict inter-profils)
    let profile = null;
    if (query.profile !== undefined && query.profile !== '') {
      if (typeof query.profile !== 'string' || !RE_ID.test(query.profile)) {
        throw new HttpError(400, 'bad_request', 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      profile = query.profile;
    }
    if (!profile && sources.some((s) => s === 'notes' || s === 'memory')) {
      throw new HttpError(400, 'bad_request', 'profile requis pour les sources notes/memory (scoping strict par profil) — précisez profile= ou limitez sources à sessions');
    }

    // limit : entier >= 1, plafonné à CROSS_SEARCH_LIMIT_MAX (50) sur cette route
    let limit = CROSS_SEARCH_DEFAULT_LIMIT;
    if (query.limit !== undefined && query.limit !== '') {
      if (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit)) {
        throw new HttpError(400, 'bad_request', 'limit invalide (entier >= 1 attendu)');
      }
      limit = Number(query.limit);
      if (limit < 1) throw new HttpError(400, 'bad_request', 'limit invalide (entier >= 1 attendu)');
      if (limit > CROSS_SEARCH_LIMIT_MAX) limit = CROSS_SEARCH_LIMIT_MAX;
    }

    const expand = query.expand === '1' || query.expand === 'true';

    // base en lecture seule (connexion dédiée read-only, repli handle partagé)
    const db = await readOnlyDb(ctx);
    if (!db && sources.some((s) => s !== 'memory')) {
      throw new HttpError(503, 'not_available', 'state.db indisponible — sources sessions/notes inactives');
    }

    // documents mémoire du profil demande (disque, realpath + préfixe via core/memory.js)
    const memoryDocs = sources.includes('memory') && profile ? readProfileMemoryDocs(ctx, profile) : [];

    const result = searchAll(db, trimmed, { sources, profile, limit, expand, memoryDocs });
    // audit : longueur de q, sources, profil, nb de hits — JAMAIS la requête elle-même
    auditCall(
      ctx,
      ip,
      'search',
      `len:${trimmed.length} sources:${sources.join('+')}${profile ? ` profile:${profile}` : ''}`,
      `hits:${result.hits.length}`
    );
    sendJson(res, 200, result);
  }));
}

/* Exportés pour les tests (sans effet au chargement). */
export const __test = { readOnlyDb, readProfileMemoryDocs, roCache };
