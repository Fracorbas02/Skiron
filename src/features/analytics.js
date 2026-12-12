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
 *
 * Les tokens/runs sont agrégés depuis les entrées des sessions (src/core/analytics.js) ;
 * les logs sont lus en tail de data/audit.log (lignes JSON, invalides ignorées).
 * Audit : les GET ne sont pas auditées (contrat §5.10 = mutations + login uniquement) ;
 * en revanche wrap audite tout échec d'auth/CSRF. Aucun secret n'est jamais lu ni loggué.
 * Zéro dépendance externe — Node >= 20, stdlib uniquement.
 */

import path from 'node:path';
import { HttpError, RE_ID, wrap, sendJson, dataDir } from './mcp.js';
import { summarizeSessions, sessionStats, tailJsonLines, parseAuditLine, MAX_DAYS } from '../core/analytics.js';

// Whitelist stricte du paramètre `file` : seul audit.log est lisible via l'API (anti path traversal)
const LOG_FILES = ['audit.log'];
// P2.2c — plafond de lecture du transcript par session pour les agrégats (runs/tokens) :
// getEntries avec limit (les 5 000 dernières entrées), JAMAIS le transcript complet en mémoire.
const ANALYTICS_ENTRIES_CAP = 5000;
const DEFAULT_LOG_LIMIT = 200;
const MAX_LOG_LIMIT = 500;
const DEFAULT_DAYS = 7;

// entier strict en query string ("7" OK, "7.5"/"x"/"-1"/"0x10" refusés) borné [min,max] ; null si invalide
function parseIntParam(raw, min, max) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  if (n < min || n > max) return null;
  return n;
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
    // P2.2c — lecture PLAFONNÉE : getEntries(id, { limit: 5000 }) (les 5 000 dernières entrées),
    // jamais le transcript complet d'une grosse session en mémoire.
    const sessions = metas.map((m) => {
      if (!m || typeof m !== 'object') return m;
      if (m.id != null && typeof store.getEntries === 'function') {
        return { ...m, entries: store.getEntries(m.id, { limit: ANALYTICS_ENTRIES_CAP }) };
      }
      if (Array.isArray(m.entries)) return { ...m, entries: m.entries.slice(-ANALYTICS_ENTRIES_CAP) }; // transcript déjà en mémoire (mode JSON legacy)
      return m;
    });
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
