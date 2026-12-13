// src/core/search.js — recherche plein texte dans les sessions (façon Hermes « sessions search »).
// Façade unique searchSessions(source, q, opts), deux moteurs :
// - source = handle db (openStateDb, a une méthode .prepare) → P2.8 : FTS5 sur entries_fts
//   (trigram remove_diacritics) : phrase exacte, puis tous les mots, puis au moins un (chaque
//   terme en phrase échappée), tri bm25(entries_fts) puis
//   ts desc, snippet(entries_fts, 0, '…', '…', '…', 12) pour le highlight, jointure sessions
//   pour les métadonnées, filtres optionnels profile/gateway/since (+ sessionIds pour le
//   scoping S6 du pont MCP) ; repli LIKE %q% (échappé) si q < 3 car. (min d'un trigram).
//   AUCUNE syntaxe MATCH n'est exposée à l'utilisateur : la requête est toujours quotée.
// - source = tableau de sessions (legacy) ou store (listSessions/getSession) → balayage en
//   mémoire sur entryIndexText (P2.res : plus de JSON.stringify brut) ; un store qui expose
//   son handle db (state.db) est redirigé vers FTS5, et la voie legacy store est plafonnée
//   à STORE_FACADE_MAX_SESSIONS sessions chargées.
// Utilisée par GET /api/sessions/search (server.js) et le pont MCP (vcw_sessions_search).

export const SEARCH_MIN_Q = 2;
export const SEARCH_MAX_HITS = 20;
export const SEARCH_LIMIT_MAX = 100; // P2.8 — plafond dur de `limit` (route web + MCP, option `max`)
export const FTS_MIN_Q = 3; // P2.8 — sous 3 car. aucun trigram n'est indexable → repli LIKE %q%

// P2.8 — échappement FTS5 COMPLET : la requête utilisateur est placée entre guillemets doubles
// (phrase exacte) et les " internes sont doublées (escape FTS5) → aucun opérateur MATCH
// (AND/OR/NOT/NEAR/*, préfixe *, colonne:, ^) n'est jamais interprété : recherche littérale.
export function ftsPhrase(q) {
  return '"' + String(q ?? '').replace(/"/g, '""') + '"';
}

// Extrait autour de la requête : l'expression exacte si le texte la contient, sinon le premier
// mot de la requête présent dans le texte (résultats « tous les mots » / « au moins un mot »).
export function snippetForQuery(text, q, before = 120, after = 240) {
  const f = foldText(text);
  const fq = foldText(q);
  if (f.includes(fq)) return snippetAround(text, q, before, after);
  const w = queryWords(fq).find((x) => f.includes(x));
  return snippetAround(text, w || q, before, after);
}

// Mots d'une requête à plusieurs termes (séparés par des espaces), dédoublonnés, au plus 12.
// minLen : longueur minimale d'un mot (FTS_MIN_Q pour le trigram, sinon il n'est pas indexable).
export function queryWords(q, minLen = 1) {
  const words = String(q ?? '').trim().split(/\s+/).filter((w) => w.length >= minLen);
  return [...new Set(words)].slice(0, 12);
}

// P2.8 — échappement LIKE (\, %, _) : la requête est passée en paramètre, jamais concaténée.
export function likeEscape(q) {
  return String(q ?? '').replace(/[\\%_]/g, (c) => '\\' + c);
}

// P2.8 — pliage comparable au tokenizer trigram (remove_diacritics 1 + casse) : sert à
// retrouver une occurrence dans le texte ORIGINAL (ex. « memoire » → « Mémoire »).
export function foldText(s) {
  return String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

// P2.8 — extrait affichable (120/240 car.) autour de la 1re occurrence de q dans text,
// insensible à la casse et aux accents (si introuvable : début du texte tronqué).
export function snippetAround(text, q, before = 120, after = 240) {
  const t = String(text ?? '');
  if (!t) return '';
  const i = foldText(t).indexOf(foldText(q));
  if (i < 0) return t.slice(0, before + after);
  return t.slice(Math.max(0, i - before), i + after);
}

// P2.8 — recherche FTS5 dans state.db. db = handle openStateDb() (src/core/db.js).
// opts : { limit = 20, max = 100, profile, gateway, since, sessionIds }.
// - limit : nb max de hits (défaut 20), borné par max (défaut 100) ;
// - profile / gateway : filtre égalité sur les colonnes sessions (whitelistés par l'appelant) ;
// - since : filtre e.ts >= since (epoch ms ou date ISO parsable) ;
// - sessionIds : Set/tableau d'ids autorisés (scoping S6) — ensemble vide = aucun hit (fail-closed).
// Retourne { q, totalSessions, hits:[{ sessionId, seq, title, kind, profile, gateway, source, ts, snippet }] }.
function searchSessionsDb(db, q, opts = {}) {
  const { limit = SEARCH_MAX_HITS, max = SEARCH_LIMIT_MAX, profile, gateway, since, sessionIds } = opts || {};
  const query = String(q ?? '').trim().toLowerCase();
  const totalSessions = Number(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c) || 0;
  const hits = [];
  if (query.length < SEARCH_MIN_Q) return { q: query, totalSessions, hits };

  const maxLim = Math.max(1, Math.floor(Number(max)) || SEARCH_LIMIT_MAX);
  let lim = Math.floor(Number(limit));
  if (!Number.isFinite(lim) || lim < 1) lim = SEARCH_MAX_HITS;
  lim = Math.min(lim, maxLim);

  // filtres optionnels — toujours en paramètres SQL (jamais de concaténation de valeurs)
  const where = [];
  const params = [];
  if (profile != null && String(profile) !== '') { where.push('s.profile = ?'); params.push(String(profile)); }
  if (gateway != null && String(gateway) !== '') { where.push('s.gateway = ?'); params.push(String(gateway)); }
  let sinceN = NaN;
  if (since != null && since !== '') {
    sinceN = Number.isFinite(Number(since)) ? Number(since) : Date.parse(String(since));
  }
  if (Number.isFinite(sinceN)) { where.push('e.ts >= ?'); params.push(sinceN); }
  if (sessionIds != null) {
    const ids = [...sessionIds].map(String);
    if (ids.length) {
      where.push(`e.session_id IN (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    } else {
      where.push('1 = 0'); // périmètre vide (fail-closed) : aucun hit
    }
  }
  const whereSql = where.length ? ' AND ' + where.join(' AND ') : '';

  if (query.length < FTS_MIN_Q) {
    // repli LIKE %q% (q < 3 car. : aucun trigram indexable) — motif échappé, ESCAPE '\'
    const rows = db.prepare(
      `SELECT e.session_id AS sessionId, e.seq AS seq, e.ts AS ts, e.text AS text,
              s.title AS title, s.kind AS kind, s.profile AS profile, s.gateway AS gateway, s.source AS source
         FROM entries e JOIN sessions s ON s.id = e.session_id
        WHERE e.text LIKE ? ESCAPE '\\'${whereSql}
        ORDER BY e.ts DESC, e.seq DESC
        LIMIT ?`
    ).all('%' + likeEscape(query) + '%', ...params, lim);
    for (const r of rows) {
      hits.push({
        sessionId: r.sessionId,
        seq: r.seq,
        title: r.title || null,
        kind: r.kind || 'vibe',
        profile: r.profile || null,
        gateway: r.gateway || null,
        source: r.source || null,
        ts: r.ts || null,
        snippet: snippetForQuery(r.text, query),
      });
    }
    return { q: query, totalSessions, mode: 'like', hits };
  }

  // FTS5 en trois passes, chacune MATCH sur des phrases échappées (ftsPhrase : aucun opérateur
  // FTS exposé), tri bm25(entries_fts) ASC (meilleur rang d'abord, bm25 est négatif) puis ts DESC,
  // snippet(...) pour le highlight :
  //   1. la requête entière en phrase exacte (résultats les plus précis, en tête) ;
  //   2. requête à plusieurs mots : les messages contenant TOUS les mots (>= 3 car.), dans
  //      n'importe quel ordre, complètent la liste jusqu'à `limit` (dédoublonnés) ;
  //   3. rien trouvé : les messages contenant AU MOINS UN des mots, classés par pertinence.
  // mode renvoyé : 'phrase' | 'all-words' | 'any-word' (| 'like' sous 3 car.).
  const runFts = (match, n) => db.prepare(
    `SELECT e.session_id AS sessionId, e.seq AS seq, e.ts AS ts,
            bm25(entries_fts) AS rank,
            snippet(entries_fts, 0, '…', '…', '…', 12) AS snippet,
            s.title AS title, s.kind AS kind, s.profile AS profile, s.gateway AS gateway, s.source AS source
       FROM entries_fts
       JOIN entries e ON e.rowid = entries_fts.rowid
       JOIN sessions s ON s.id = e.session_id
      WHERE entries_fts MATCH ?${whereSql}
      ORDER BY rank, e.ts DESC
      LIMIT ?`
  ).all(match, ...params, n);
  const seen = new Set();
  const add = (rows) => {
    for (const r of rows) {
      if (hits.length >= lim) return;
      const key = r.sessionId + '\u0000' + r.seq;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        sessionId: r.sessionId,
        seq: r.seq,
        title: r.title || null,
        kind: r.kind || 'vibe',
        profile: r.profile || null,
        gateway: r.gateway || null,
        source: r.source || null,
        ts: r.ts || null,
        snippet: String(r.snippet ?? ''),
      });
    }
  };
  let mode = 'phrase';
  add(runFts(ftsPhrase(query), lim));
  const words = queryWords(query, FTS_MIN_Q);
  const multi = queryWords(query).length > 1 && words.length > 0;
  if (multi && hits.length < lim) {
    const before = hits.length;
    add(runFts(words.map(ftsPhrase).join(' AND '), lim));
    if (hits.length > before) mode = 'all-words';
  }
  if (multi && hits.length === 0 && words.length > 1) {
    add(runFts(words.map(ftsPhrase).join(' OR '), lim));
    if (hits.length) mode = 'any-word';
  }
  return { q: query, totalSessions, mode, hits };
}

// P2.res — plafond de la façade legacy « store » (listSessions + getSession) quand aucun handle
// db n'est exposé : au plus 200 sessions chargées (jamais tous les transcripts en mémoire).
export const STORE_FACADE_MAX_SESSIONS = 200;

// sessions : liste des sessions (avec entries). q : texte recherché (>= 2 car., insensible à la casse).
// Retourne { q, totalSessions, hits:[{ sessionId, title, kind, profile, projectId, ts, snippet }] }.
function searchSessionsInMemory(sessions, q, { limit = SEARCH_MAX_HITS, before = 120, after = 240 } = {}) {
  const query = String(q ?? '').trim().toLowerCase();
  const list = Array.isArray(sessions) ? sessions : [];
  const hits = [];
  if (query.length < SEARCH_MIN_Q) return { q: query, totalSessions: list.length, hits };
  // P2.res — anti-fuite : le match et le snippet portent sur entryIndexText(e) (texte
  // affichable indexé, tronqué), JAMAIS sur JSON.stringify(e) brut — un secret placé dans
  // un champ non indexé (detail, data, meta…) n'est ni trouvé ni exposé en snippet.
  const docs = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    for (const e of s.entries || []) {
      const text = entryIndexText(e);
      if (text) docs.push({ s, e, text, folded: foldText(text) });
    }
  }
  // mêmes passes que le moteur FTS : phrase exacte, puis tous les mots, puis au moins un
  const fq = foldText(query);
  // mots de moins de 3 car. ignorés pour l'élargissement (comme le moteur FTS, où ils ne sont
  // pas indexables en trigram)
  const words = queryWords(fq, FTS_MIN_Q);
  const passes = [{ mode: 'phrase', test: (f) => f.includes(fq) }];
  if (queryWords(fq).length > 1 && words.length > 0) {
    passes.push({ mode: 'all-words', test: (f) => words.every((w) => f.includes(w)) });
    if (words.length > 1) passes.push({ mode: 'any-word', test: (f) => words.some((w) => f.includes(w)), onlyIfEmpty: true });
  }
  const taken = new Set();
  let mode = 'phrase';
  for (const pass of passes) {
    if (pass.onlyIfEmpty && hits.length) break;
    for (const d of docs) {
      if (hits.length >= limit) break;
      if (taken.has(d) || !pass.test(d.folded)) continue;
      taken.add(d);
      if (pass.mode !== 'phrase') mode = pass.mode;
      hits.push({
        sessionId: d.s.id,
        title: d.s.title || null,
        kind: d.s.kind || 'vibe',
        profile: d.s.profile || null,
        projectId: d.s.projectId || null,
        ts: d.e.ts || d.e.createdAt || null,
        snippet: snippetForQuery(d.text, query, before, after),
      });
    }
    if (hits.length >= limit) break;
  }
  return { q: query, totalSessions: list.length, mode, hits };
}

// Façade searchSessions(source, q, opts) — dispatch selon la source :
// handle db (a .prepare) → FTS5 (P2.8) ; store (listSessions/getSession) exposant un handle
// db → redirigé vers FTS5 (P2.res) ; store sans handle db ou tableau de sessions → balayage
// en mémoire (legacy, plafonné à STORE_FACADE_MAX_SESSIONS pour un store) ; autre → vide.
export function searchSessions(source, q, opts = {}) {
  if (Array.isArray(source)) return searchSessionsInMemory(source, q, opts);
  if (source && typeof source.prepare === 'function') return searchSessionsDb(source, q, opts);
  if (source && typeof source.listSessions === 'function' && typeof source.getSession === 'function') {
    // P2.res — redirige vers le handle db quand le store l'expose (state.db = source unique) :
    // plus de rechargement de toutes les sessions (avec transcripts) en mémoire.
    const handle = source.db || source.stateDb || null;
    if (handle && typeof handle.prepare === 'function') return searchSessionsDb(handle, q, opts);
    // appelant legacy (store JSON pur, sans handle db) : version PLAFONNÉE — au plus
    // STORE_FACADE_MAX_SESSIONS sessions chargées via getSession.
    const metas = source.listSessions().slice(0, STORE_FACADE_MAX_SESSIONS);
    return searchSessionsInMemory(metas.map((m) => m && source.getSession(m.id)), q, opts);
  }
  return { q: String(q ?? '').trim().toLowerCase(), totalSessions: 0, hits: [] };
}

// Extrait le texte affichable d'une entry de journal vibe (pour l'export markdown).
export function entryText(e) {
  if (!e || typeof e !== 'object') return '';
  if (typeof e.text === 'string' && e.text) return e.text;
  if (typeof e.content === 'string' && e.content) return e.content;
  if (Array.isArray(e.content)) {
    return e.content
      .map((c) => (c && typeof c === 'object' ? String(c.text || c.content || '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

// Rôle affichable d'une entry : user / assistant / autre (system, tool, reasoning…).
export function entryRole(e) {
  if (!e || typeof e !== 'object') return 'entry';
  if (e.role) return String(e.role);
  if (e.type === 'message' && e.role) return String(e.role);
  return String(e.type || 'entry');
}

/* ==================== P2.4 — texte indexé d'une entry (FTS5, src/core/db.js) ==================== */

// Rôle/type normalisé d'une entry, dans l'ensemble : user / assistant / reasoning / tool / effect /
// plan (repli 'entry'). Couvre les 4 formats de transcripts :
// - headless : lignes NDJSON de vibe (vibe.js handleLine), y compris les records
//   { op:'append_entry', entry:{…} } et { type:'projection_delta', payload:{ delta:[{ entry }] } } ;
// - ACP (vibe-acp.js pushEntry) : type user/assistant/reasoning/tool/plan/effect (+ role) ;
// - import (export JSON) : objets arbitraires ;
// - Mistral (src/features/mistral.js) : { type:'message', role, content:[…] } et reasoning.
export function entryIndexRole(e) {
  if (!e || typeof e !== 'object') return 'entry';
  // record headless : l'entry utile est imbriquée
  const src = (e.entry && typeof e.entry === 'object') ? e.entry : e;
  const role = String(src.role || e.role || '').toLowerCase();
  const type = String(src.type || e.type || '').toLowerCase();
  const id = String(src.id || e.id || '');
  if (role === 'user' || type === 'user' || id.startsWith('user')) return 'user';
  if (type.includes('reason') || type.includes('think') || role === 'reasoning' || id.startsWith('reasoning')) return 'reasoning';
  if (type.includes('tool') || role === 'tool' || id.startsWith('tool') || id.startsWith('acp-tool')) return 'tool';
  if (type === 'plan' || id.startsWith('plan')) return 'plan';
  if (type === 'effect' || id.startsWith('effect') || id.startsWith('acp-perm')) return 'effect';
  if (role === 'assistant' || type === 'assistant' || type === 'message') return 'assistant';
  return 'entry';
}

function shortStr(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max) + '…' : s;
}

const INDEX_TEXT_MAX = 100_000; // plafond de salubrité sur le texte principal (hors tool/reasoning)
const INDEX_TOOL_NAME_MAX = 200;
const INDEX_TOOL_OUT_MAX = 400; // « sortie courte » des tool calls (output / error / content tool_result)
const INDEX_REASONING_MAX = 400; // P2.2b — extrait de raisonnement indexé, JAMAIS le raisonnement complet

// Texte indexé d'une entry (colonne entries.text / entries_fts) : rôle normalisé en première
// ligne, puis entryText (réutilisé : text / content string / blocs content), le reasoning dédié
// (ACP), le nom de l'outil et sa sortie courte pour les tool calls, les étapes d'un plan et le
// détail lisible d'un effect. L'entry brute reste dans entries.data (JSON) — rien n'est perdu.
// P2.2b — anti-fuite d'index : le contenu d'un tool_result (content string ou array de blocs)
// est tronqué à 400 car. comme output/error, et tout reasoning (champ dédié ACP ou texte d'une
// entry reasoning) à 400 car. — on indexe un EXTRAIT (décision produit), jamais le raisonnement
// complet ni la sortie longue d'un outil : un secret placé au-delà de 400 car. n'est PAS foundable.
export function entryIndexText(e) {
  if (!e || typeof e !== 'object') return '';
  // projection_delta headless : indexe la concaténation des entries du delta
  if (e.type === 'projection_delta' && e.payload && Array.isArray(e.payload.delta)) {
    const inner = e.payload.delta
      .map((d) => entryIndexText(d && d.entry))
      .filter(Boolean)
      .join('\n');
    return inner ? entryIndexRole(e) + '\n' + inner : entryIndexRole(e);
  }
  const role = entryIndexRole(e);
  const src = (e.entry && typeof e.entry === 'object') ? e.entry : e; // record headless
  const parts = [role];
  const push = (v, max) => { const s = shortStr(v, max); if (s) parts.push(s); };
  // P2.2b — troncature tool_result / reasoning à 400 car. (voir constantes ci-dessus)
  const clip = role === 'tool' ? INDEX_TOOL_OUT_MAX : role === 'reasoning' ? INDEX_REASONING_MAX : INDEX_TEXT_MAX;
  push(entryText(src), clip); // text / content (string ou blocs [{text|content}]) — tronqué si tool/reasoning
  push(src.reasoning, INDEX_REASONING_MAX); // ACP : champ reasoning dédié (cumulé par run) — tronqué à 400 car.
  // tool calls : nom de l'outil + sortie courte (output / error), tronquées
  push(src.name || src.toolName || src.tool || src.title, INDEX_TOOL_NAME_MAX);
  push(src.output, INDEX_TOOL_OUT_MAX);
  push(src.error, INDEX_TOOL_OUT_MAX);
  // blocs content « tool_use » (Mistral) : le nom de l'outil n'est ni text ni content
  if (Array.isArray(src.content)) {
    for (const c of src.content) {
      if (!c || typeof c !== 'object') continue;
      if (String(c.type || '').includes('tool')) push(c.name || c.tool, INDEX_TOOL_NAME_MAX);
    }
  }
  // plan (ACP) : libellés des étapes
  if (Array.isArray(src.entries)) {
    for (const p of src.entries) {
      if (!p || typeof p !== 'object') continue;
      push(p.content || p.text || p.title, INDEX_TOOL_NAME_MAX);
    }
  }
  // effect (ACP) : message lisible du détail
  if (src.detail && typeof src.detail === 'object') {
    const d = src.detail.display && typeof src.detail.display === 'object' ? src.detail.display : src.detail;
    push(d.message || d.settledMessage || d.verb, INDEX_TOOL_NAME_MAX);
  }
  return parts.join('\n');
}

// Export markdown d'une session (transcript lisible).
export function sessionToMarkdown(s) {
  const lines = [];
  lines.push(`# ${s.title || 'Session sans titre'}`);
  lines.push('');
  lines.push(`- id : ${s.id}`);
  if (s.kind) lines.push(`- kind : ${s.kind}`);
  if (s.profile) lines.push(`- profil : ${s.profile}`);
  if (s.agent) lines.push(`- agent : ${s.agent}`);
  if (s.model) lines.push(`- modèle : ${s.model}`);
  if (s.workdir) lines.push(`- workdir : ${s.workdir}`);
  lines.push(`- créée : ${s.createdAt || ''}`);
  lines.push(`- mise à jour : ${s.updatedAt || ''}`);
  lines.push('');
  for (const e of s.entries || []) {
    const role = entryRole(e);
    if (role !== 'user' && role !== 'assistant') continue; // transcript : uniquement les échanges
    const text = entryText(e);
    if (!text) continue;
    const ts = e.ts || e.createdAt || '';
    lines.push(`## ${role === 'user' ? 'Utilisateur' : 'Assistant'}${ts ? ` — ${ts}` : ''}`);
    lines.push('');
    lines.push(text);
    lines.push('');
  }
  return lines.join('\n');
}
