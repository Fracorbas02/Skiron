/**
 * src/features/analytics.js — Analytics & logs façon Hermes (addendum v9 §48.6, bloc B6).
 * Auto-chargée par src/core/features.js (register(ctx)), kit partagé de ./mcp.js
 * (wrap = auth + X-Requested-With + audit, sendJson, HttpError, RE_ID, dataDir).
 *
 * Routes (lecture seule, auth requise, aucun contenu de message exposé) :
 *   GET /api/analytics/summary?days=7        → { days:[{date, sessions, runs, tokens}], totals }
 *                                             (days entier 1..90, défaut 7 ; fenêtre UTC)
 *   GET /api/analytics/sessions/:id          → { session:{id, title, source, createdAt, runs, tokens} }
 *                                             (id validé RE_ID, 404 si session inconnue)
 *   GET /api/logs?file=audit.log&limit=200  → { entries:[{ts, ip, action, target, status}] }
 *                                             whitelist file = ['audit.log'] UNIQUEMENT
 *                                             (anti path traversal), limit entier 1..500 défaut 200
 *   GET /api/analytics/usage?days=7&group=profile
 *                                           → { days:[{date, runs, tokens:{…6 clés}, costUsd}],
 *                                               groups:[{key, runs, sessions, tokens:{…}, costUsd}],
 *                                               totals:{runs, sessions, tokens:{…}, costUsd} }
 *                                             (U2 — agrège la table usage_runs ; days entier 1..90
 *                                             défaut 7, group ∈ profile|agent|model défaut profile,
 *                                             clé NULL → « inconnus »)
 *   GET /api/analytics/usage/runs?session=<id>&limit=50
 *                                           → { session:<id>, runs:[{run_id, started_at, finished_at,
 *                                               status, profile, agent, model, source, tokens:{…},
 *                                               costUsd, context:{used, size}}] }
 *                                             (U2 — historique des runs d'une session depuis
 *                                             usage_runs ; limit entier 1..100 défaut 50, session
 *                                             validée RE_ID, session inconnue → 404)
 *
 * Les tokens/runs sont agrégés depuis les entrées des sessions (src/core/analytics.js) ;
 * les logs sont lus en tail de data/audit.log (lignes JSON, invalides ignorées).
 * Les routes U2 agrègent la table usage_runs (persistance U1, src/core/usage.js — helpers
 * importés en LECTURE SEULE) via SQL paramétré : aucune lecture de transcript.
 * Audit : les GET ne sont pas auditées (contrat §5.10 = mutations + login uniquement) ;
 * en revanche wrap audite tout échec d'auth/CSRF. Aucun secret n'est jamais lu ni loggué.
 * Zéro dépendance externe — Node >= 20, stdlib uniquement.
 */

import path from 'node:path';
import { HttpError, RE_ID, wrap, sendJson, dataDir } from './mcp.js';
import {
  summarizeSessions,
  sessionStats,
  tailJsonLines,
  parseAuditLine,
  MAX_DAYS,
  summarizeUsageRuns,
  usageRunRowToApi,
  usageWindow,
  USAGE_GROUPS,
} from '../core/analytics.js';
// U1 (src/core/usage.js) — importé en LECTURE SEULE (owner U1, ne pas modifier) : handle db,
// assurance de la table usage_runs et historique des runs d'une session (SQL paramétré).
import { usageDbOf, ensureUsageTable, listUsageRuns } from '../core/usage.js';

// Whitelist stricte du paramètre `file` : seul audit.log est lisible via l'API (anti path traversal)
const LOG_FILES = ['audit.log'];
// P2.2c — plafond de lecture du transcript par session pour les agrégats (runs/tokens) :
// getEntries avec limit (les 5 000 dernières entrées), JAMAIS le transcript complet en mémoire.
const ANALYTICS_ENTRIES_CAP = 5000;
// P2.res — plafond GLOBAL d'entrées lues sur /api/analytics/summary (toutes sessions
// confondues) : au-delà, les sessions restantes sont agrégées SANS entrées (aucune lecture
// illimitée du store — 50 000 entrées max au total).
export const ANALYTICS_TOTAL_ENTRIES_CAP = 50_000;
const DEFAULT_LOG_LIMIT = 200;
const MAX_LOG_LIMIT = 500;
const DEFAULT_DAYS = 7;
// U2 — historique des runs d'une session : limit entier 1..100, défaut 50
const DEFAULT_USAGE_RUNS_LIMIT = 50;
const MAX_USAGE_RUNS_LIMIT = 100;

// entier strict en query string ("7" OK, "7.5"/"x"/"-1"/"0x10" refusés) borné [min,max] ; null si invalide
// (exporté pour les tests unitaires du bloc U2)
export function parseIntParam(raw, min, max) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  if (n < min || n > max) return null;
  return n;
}

// P2.res — charge les entrées des sessions pour l'agrégat avec DEUX plafonds : par session
// (perSessionCap, via getEntries limit = les plus récentes) et GLOBAL (totalCap : somme des
// entrées lues sur toutes les sessions ; une fois le budget épuisé, aucune autre entrée n'est
// lue). Exporté pour test unitaire.
export function loadSessionsEntries(store, metas, { perSessionCap = ANALYTICS_ENTRIES_CAP, totalCap = ANALYTICS_TOTAL_ENTRIES_CAP } = {}) {
  let remaining = Math.max(0, Math.floor(Number(totalCap)) || 0);
  const out = [];
  for (const m of metas) {
    if (!m || typeof m !== 'object') { out.push(m); continue; }
    if (m.id != null && store && typeof store.getEntries === 'function') {
      if (remaining <= 0) { out.push(m); continue; } // budget global épuisé : aucune lecture
      const limit = Math.min(perSessionCap, remaining);
      const entries = store.getEntries(m.id, { limit });
      remaining -= Array.isArray(entries) ? entries.length : 0;
      out.push({ ...m, entries });
      continue;
    }
    if (Array.isArray(m.entries)) { // transcript déjà en mémoire (mode JSON legacy)
      const cap = Math.min(perSessionCap, remaining);
      const entries = cap > 0 ? m.entries.slice(-cap) : [];
      remaining -= entries.length;
      out.push({ ...m, entries });
      continue;
    }
    out.push(m);
  }
  return out;
}

/* ==================== U2 — validation des paramètres des routes usage (exporté pour tests) ==================== */

// GET /api/analytics/usage : { days, group } — days entier 1..MAX_DAYS (défaut 7), group ∈
// USAGE_GROUPS (défaut 'profile') ; tout paramètre hors bornes/format → HttpError 400.
export function parseUsageQuery(query) {
  const q = query && typeof query === 'object' ? query : {};
  let days = DEFAULT_DAYS;
  if (q.days !== undefined) {
    const n = parseIntParam(q.days, 1, MAX_DAYS);
    if (n === null) {
      throw new HttpError(400, 'bad_request', `days entier requis (1..${MAX_DAYS})`);
    }
    days = n;
  }
  let group = USAGE_GROUPS[0];
  if (q.group !== undefined) {
    const g = String(q.group);
    if (!USAGE_GROUPS.includes(g)) {
      throw new HttpError(400, 'bad_request', `group invalide (attendu ${USAGE_GROUPS.join(' | ')})`);
    }
    group = g;
  }
  return { days, group };
}

// GET /api/analytics/usage/runs : { session, limit } — session OBLIGATOIRE validée RE_ID,
// limit entier 1..100 (défaut 50) ; invalide → HttpError 400.
export function parseUsageRunsQuery(query) {
  const q = query && typeof query === 'object' ? query : {};
  const session = q.session === undefined ? null : String(q.session);
  if (session === null || !RE_ID.test(session)) {
    throw new HttpError(400, 'bad_request', 'session requis (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  let limit = DEFAULT_USAGE_RUNS_LIMIT;
  if (q.limit !== undefined) {
    const n = parseIntParam(q.limit, 1, MAX_USAGE_RUNS_LIMIT);
    if (n === null) {
      throw new HttpError(400, 'bad_request', `limit entier requis (1..${MAX_USAGE_RUNS_LIMIT})`);
    }
    limit = n;
  }
  return { session, limit };
}

// Colonnes lues pour l'agrégat U2 (alias camelCase FIXES — aucune valeur utilisateur dans le SQL ;
// la colonne de ventilation n'est jamais interpolée : le group validé est lu côté JS sur la ligne).
const USAGE_SELECT_COLS =
  'run_id AS runId, session_id AS sessionId, profile, agent, model, source, ' +
  'started_at AS startedAt, finished_at AS finishedAt, status, ' +
  'tokens_input AS tokensInput, tokens_output AS tokensOutput, ' +
  'tokens_cache_read AS tokensCacheRead, tokens_cache_write AS tokensCacheWrite, tokens_reasoning AS tokensReasoning, ' +
  'cost_usd AS costUsd, context_used AS contextUsed, context_size AS contextSize';

// Préfiltre SQL CONSERVATEUR de la fenêtre UTC (bornes passées en PARAMÈTRES) : ne retire que les
// lignes dont le jour UTC — date(started_at), converti en UTC par SQLite — est strictement
// antérieur à la fenêtre. Les lignes au format non parsable par SQLite (date() NULL) sont
// CONSERVÉES : le filtre exact (dayKey, JS) dans summarizeUsageRuns décide, donc aucune ligne
// de la fenêtre n'est perdue par le préfiltre. Exporté pour tests unitaires sur base temporaire.
export function listUsageRowsForWindow(db, days, now = Date.now()) {
  const { firstKey } = usageWindow(days, now);
  return db
    .prepare(
      `SELECT ${USAGE_SELECT_COLS} FROM usage_runs ` +
        'WHERE started_at IS NOT NULL AND (date(started_at) IS NULL OR date(started_at) >= date(?))'
    )
    .all(`${firstKey}T00:00:00.000Z`);
}

export function register(ctx) {
  const { app, store } = ctx;

  // GET /api/analytics/summary?days=7 — agrégat par jour (fenêtre UTC) sur toutes les sessions du store.
  // Enregistrée AVANT /api/analytics/sessions/:id (« summary » validerait sinon RE_ID comme id).
  app.get('/api/analytics/summary', wrap(ctx, 'GET', '/api/analytics/summary', async (c) => {
    const { res, query } = c;
    let days = DEFAULT_DAYS;
    if (query.days !== undefined) {
      const n = parseIntParam(query.days, 1, MAX_DAYS);
      if (n === null) {
        throw new HttpError(400, 'bad_request', `days entier requis (1..${MAX_DAYS})`);
      }
      days = n;
    }
    const metas = typeof store.listSessions === 'function' ? store.listSessions() : [];
    // P2.10b — listSessions() ne renvoie PAS les transcripts (mode db : state.db = source unique,
    // la clé `entries` est absente des métadonnées) → on recharge les entrées de chaque session
    // via store.getEntries(id) pour agréger runs/tokens depuis le transcript réel.
    // P2.2c — lecture PLAFONNÉE par session (getEntries limit 5000, les 5 000 dernières entrées).
    // P2.res — lecture PLAFONNÉE globalement aussi : au total 50 000 entrées max lues sur le
    // summary (loadSessionsEntries, budget global) — jamais de lecture illimitée du store.
    const sessions = loadSessionsEntries(store, metas);
    sendJson(res, 200, summarizeSessions(sessions, { days }));
  }));

  // GET /api/analytics/sessions/:id — stats d'une session (404 si inconnue)
  app.get('/api/analytics/sessions/:id', wrap(ctx, 'GET', '/api/analytics/sessions/:id', async (c) => {
    const { res, params } = c;
    const id = params.id;
    if (typeof id !== 'string' || !RE_ID.test(id)) {
      throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    const s = typeof store.getSession === 'function' ? store.getSession(id) : null;
    if (!s) throw new HttpError(404, 'not_found', 'session inconnue');
    // P2.2c — lecture PLAFONNÉE du transcript (getEntries + limit 5000), pas getSession qui
    // chargerait toutes les entries en mémoire ; les stats portent sur les 5 000 dernières.
    const entries = typeof store.getEntries === 'function'
      ? store.getEntries(id, { limit: ANALYTICS_ENTRIES_CAP })
      : (Array.isArray(s.entries) ? s.entries.slice(-ANALYTICS_ENTRIES_CAP) : []);
    const st = sessionStats({ ...s, entries });
    // contrat §48.6 : uniquement les champs sûrs (jamais les entries ni le workdir)
    sendJson(res, 200, {
      session: {
        id: st.id,
        title: st.title,
        source: st.source,
        createdAt: st.createdAt,
        runs: st.runs,
        tokens: st.tokens,
      },
    });
  }));

  // GET /api/analytics/usage?days=7&group=profile — agrégats de la table usage_runs (U2) :
  // série par jour UTC + ventilation par profil/agent/modèle + totaux sur la fenêtre.
  // Source = usage_runs UNIQUEMENT (SQL paramétré) : aucune lecture de transcript.
  app.get('/api/analytics/usage', wrap(ctx, 'GET', '/api/analytics/usage', async (c) => {
    const { res, query } = c;
    const { days, group } = parseUsageQuery(query);
    const db = usageDbOf(store);
    if (!db) {
      // mode JSON pur legacy (pas de state.db) : aucun usage persisté → forme vide (200)
      sendJson(res, 200, summarizeUsageRuns([], { days, group }));
      return;
    }
    ensureUsageTable(db); // idempotent (CREATE TABLE IF NOT EXISTS) : base fraîche → agrégats vides
    const rows = listUsageRowsForWindow(db, days);
    sendJson(res, 200, summarizeUsageRuns(rows, { days, group }));
  }));

  // GET /api/analytics/usage/runs?session=<id>&limit=50 — historique des runs d'une session (U2),
  // lus depuis usage_runs via le helper U1 listUsageRuns (SQL paramétré, plus récents d'abord).
  app.get('/api/analytics/usage/runs', wrap(ctx, 'GET', '/api/analytics/usage/runs', async (c) => {
    const { res, query } = c;
    const { session, limit } = parseUsageRunsQuery(query);
    // session inconnue → 404. Existence lue via listSessions (métadonnées SANS transcripts —
    // jamais getSession, qui chargerait tout le transcript en mode db).
    const known = typeof store.listSessions === 'function' && store.listSessions().some((m) => m && m.id === session);
    if (!known) throw new HttpError(404, 'not_found', 'session inconnue');
    const db = usageDbOf(store);
    let rows = [];
    if (db) {
      ensureUsageTable(db);
      rows = listUsageRuns(db, { sessionId: session, limit });
    }
    sendJson(res, 200, { session, runs: rows.map(usageRunRowToApi) });
  }));

  // GET /api/logs?file=audit.log&limit=200 — tail du journal d'audit (métadonnées uniquement)
  app.get('/api/logs', wrap(ctx, 'GET', '/api/logs', async (c) => {
    const { res, query } = c;
    const file = query.file === undefined ? LOG_FILES[0] : String(query.file);
    if (!LOG_FILES.includes(file)) {
      throw new HttpError(400, 'bad_request', `file hors whitelist (attendu ${LOG_FILES.join(' | ')})`);
    }
    let limit = DEFAULT_LOG_LIMIT;
    if (query.limit !== undefined) {
      const n = parseIntParam(query.limit, 1, MAX_LOG_LIMIT);
      if (n === null) {
        throw new HttpError(400, 'bad_request', `limit entier requis (1..${MAX_LOG_LIMIT})`);
      }
      limit = n;
    }
    // défense en profondeur : le chemin résolu doit rester strictement dans dataDir
    const base = path.resolve(dataDir(ctx));
    const filePath = path.resolve(base, file);
    if (filePath !== path.join(base, file) || !filePath.startsWith(base + path.sep)) {
      throw new HttpError(400, 'bad_request', 'file refusé');
    }
    const entries = tailJsonLines(filePath, limit)
      .map((o) => parseAuditLine(o))
      .filter(Boolean);
    sendJson(res, 200, { entries });
  }));
}
