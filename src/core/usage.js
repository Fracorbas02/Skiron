// src/core/usage.js — Capture usage & contexte live (CONTRACT-USAGE.md, bloc U1).
//
// Module QUASI-PUR (aucune I/O hors handle db passé en argument) utilisé par les deux ponts
// (src/core/vibe-acp.js — ACP, src/core/vibe.js — headless) pour :
//   - normaliser les événements d'usage des DEUX ponts en un snapshot commun ;
//   - calculer le DELTA du run (usage_update ACP est CUMULATIF par session vibe : on mémorise
//     le cumul au démarrage du run — 1er usage_update non replayé — et on soustrait) ;
//   - persister l'usage PAR RUN dans la table `usage_runs` de data/state.db (créée À LA DEMANDE
//     via CREATE TABLE IF NOT EXISTS sur le handle db existant — store.db — sans toucher à
//     db.js/store.js) ; SQL PARAMÉTRÉ uniquement ;
//   - construire le payload de l'événement SSE `usage` broadcasté sur le canal session existant.
//
// Formes empiriques constatées (inspection du binaire vibe-acp installé, mistral-vibe) :
//   - ACP `session/update` → update.sessionUpdate === 'usage_update' (acp/schema.py UsageUpdate,
//     vibe/acp/agent.py::_send_usage_update, émis à session/new, session/load et après chaque
//     tour terminé) :
//       { sessionUpdate: 'usage_update',
//         used: <int>,                    // tokens actuellement dans le contexte
//         size: <int>,                    // taille totale de la fenêtre de contexte
//         cost: { amount: <float>, currency: 'USD' } | null,   // COÛT CUMULATIF session (omis si 0)
//         _meta: { promptTokens, completionTokens, cachedTokens, totalTokens, … } }  // CUMUL session
//     Formes legacy aussi acceptées (celles que parse checkBudgetUsage, P5.5) : u.usage objet ou
//     u directement, champs total_cost/cost, total_tokens/tokens.
//   - ACP réponse `session/prompt` : result.usage = Usage PAR TOUR (donc par run, un prompt par
//     run) — delta exact calculé par vibe-acp vs le début du prompt :
//       { totalTokens, inputTokens, outputTokens, thoughtTokens?, cachedReadTokens?,
//         cachedWriteTokens? }  (alias camelCase sur le fil ; snake_case accepté aussi)
//   - Headless `export.json` (--output-dir/<runId>/export.json, vibe/app_server/run_export.py,
//     schema_version 1) : usage et cost_usd comptent CE RUN SEUL (un run qui resume ne compte
//     pas les runs précédents) :
//       { schema_version: 1, outcome, session_id, usage: { input_tokens, output_tokens,
//         cached_input_tokens, total_tokens } | null, cost_usd: <float> | null, … }
//     LIMITE documentée : export.json schema v1 ne porte AUCUN champ de contexte (used/size) →
//     context_used/context_size restent NULL en headless.
//
// Sécurité : métadonnées UNIQUEMENT (tokens, coût USD, contexte used/size, ids, timestamps) —
// jamais de contenu de message, jamais de prompt, jamais de secret. Coût stocké tel quel
// (REAL, jamais arrondi). Rétention : purge des runs de plus de USAGE_RETENTION_DAYS jours
// (400 — proposition du contrat, À CONFIRMER par fracorbas), exécutée best-effort à la
// première utilisation du handle db par processus.
//
// Zéro dépendance externe — Node >= 22.13, stdlib uniquement.

import { extractTokens } from './analytics.js'; // lecture seule (owner U2 plus tard) : tokens des entries headless
import { RE_ID } from './paths.js'; // ids ^[A-Za-z0-9_-]{1,64}$ (aucun cycle : paths.js n'importe rien du core)

export const USAGE_TABLE = 'usage_runs';
export const USAGE_RETENTION_DAYS = 400; // proposition CONTRACT-USAGE.md — à confirmer par fracorbas
export const USAGE_RUN_STATUSES = ['running', 'done', 'error', 'stopped'];
export const TOKEN_BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total'];

// Colonnes imposées par le contrat (ordre = ordre du CREATE TABLE / INSERT).
export const USAGE_COLUMNS = [
  'run_id', 'session_id', 'profile', 'agent', 'model', 'source',
  'started_at', 'finished_at', 'status',
  'tokens_input', 'tokens_output', 'tokens_cache_read', 'tokens_cache_write', 'tokens_reasoning',
  'cost_usd', 'context_used', 'context_size',
];

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS usage_runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT,
  profile TEXT,
  agent TEXT,
  model TEXT,
  source TEXT,
  started_at TEXT,
  finished_at TEXT,
  status TEXT,
  tokens_input INTEGER,
  tokens_output INTEGER,
  tokens_cache_read INTEGER,
  tokens_cache_write INTEGER,
  tokens_reasoning INTEGER,
  cost_usd REAL,
  context_used INTEGER,
  context_size INTEGER
)`;
const CREATE_IDX_SESSION_SQL = 'CREATE INDEX IF NOT EXISTS usage_runs_session ON usage_runs(session_id)';
const CREATE_IDX_STARTED_SQL = 'CREATE INDEX IF NOT EXISTS usage_runs_started ON usage_runs(started_at)';

const UPSERT_SQL = `INSERT INTO usage_runs (${USAGE_COLUMNS.join(', ')})
  VALUES (${USAGE_COLUMNS.map(() => '?').join(', ')})
  ON CONFLICT(run_id) DO UPDATE SET
    session_id=excluded.session_id, profile=excluded.profile, agent=excluded.agent,
    model=excluded.model, source=excluded.source,
    started_at=excluded.started_at, finished_at=excluded.finished_at, status=excluded.status,
    tokens_input=excluded.tokens_input, tokens_output=excluded.tokens_output,
    tokens_cache_read=excluded.tokens_cache_read, tokens_cache_write=excluded.tokens_cache_write,
    tokens_reasoning=excluded.tokens_reasoning,
    cost_usd=excluded.cost_usd, context_used=excluded.context_used, context_size=excluded.context_size`;

/* ==================== helpers nombres ==================== */

// Nombre fini >= 0 tel quel, sinon null (type STRICT : null/''/true ne valent pas 0 ;
// jamais de NaN/Infinity/négatif dans les payloads ou la base).
function numOrNull(v) {
  if (typeof v !== 'number') return null;
  return Number.isFinite(v) && v >= 0 ? v : null;
}

// Entier (count de tokens / contexte) : tronqué, >= 0, sinon null.
function intOrNull(v) {
  const n = numOrNull(v);
  return n === null ? null : Math.trunc(n);
}

// Coût USD : nombre fini >= 0 stocké TEL QUEL (jamais d'arrondi silencieux), sinon null.
function costOrNull(v) {
  return numOrNull(v);
}

function objOrNull(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

// Première valeur numérique finie >= 0 parmi les candidats (chemins de champs alternatifs).
function firstNum(...vals) {
  for (const v of vals) {
    const n = numOrNull(v);
    if (n !== null) return n;
  }
  return null;
}

function emptyTokenBuckets() {
  return { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null };
}

/* ==================== normalisation ACP ==================== */

// Coût depuis un champ `cost` : objet { amount, currency } (schéma ACP courant) ou nombre
// (legacy). Devise non USD → null (on ne stocke que des USD, contrat §1.7).
function costFromField(c) {
  if (typeof c === 'number') return costOrNull(c);
  const o = objOrNull(c);
  if (!o) return null;
  const cur = typeof o.currency === 'string' ? o.currency.trim().toUpperCase() : '';
  if (cur && cur !== 'USD' && cur !== '$') return null; // jamais de conversion silencieuse
  return costOrNull(o.amount);
}

// Tokens cumulés depuis un objet usage/_meta : accepte snake_case (input_tokens…), camelCase
// (inputTokens…) et les clés _meta de vibe-acp (promptTokens, completionTokens, cachedTokens,
// totalTokens). Chaque bucket est number|null (null = absent de la source).
function tokensFromObject(o) {
  const src = objOrNull(o);
  const out = emptyTokenBuckets();
  if (!src) return out;
  out.input = firstNum(src.input_tokens, src.inputTokens, src.prompt_tokens, src.promptTokens);
  out.output = firstNum(src.output_tokens, src.outputTokens, src.completion_tokens, src.completionTokens);
  out.cacheRead = firstNum(src.cached_input_tokens, src.cachedInputTokens, src.cached_read_tokens, src.cachedReadTokens, src.cached_tokens, src.cachedTokens);
  out.cacheWrite = firstNum(src.cache_write_tokens, src.cacheWriteTokens, src.cached_write_tokens, src.cachedWriteTokens);
  out.reasoning = firstNum(src.reasoning_tokens, src.reasoningTokens, src.thought_tokens, src.thoughtTokens);
  out.total = firstNum(src.total_tokens, src.totalTokens, src.tokens);
  return out;
}

// fusionne les buckets non null de b dans a (a prioritaire)
function mergeTokens(a, b) {
  const out = { ...a };
  for (const k of TOKEN_BUCKETS) if (out[k] === null && b && b[k] !== null && b[k] !== undefined) out[k] = b[k];
  return out;
}

/**
 * Normalise un update ACP `usage_update` (params.update) en snapshot CUMULATIF session :
 *   { contextUsed, contextSize, costUsd, tokens: {input, output, cacheRead, cacheWrite, reasoning, total} }
 * chaque champ number|null (null = absent). Retourne null si rien d'utilisable.
 * Formes acceptées : schéma ACP courant (used/size/cost{_meta}) + legacy (u.usage objet ou u
 * directement, total_cost/cost, total_tokens/tokens) — mêmes champs que checkBudgetUsage (P5.5).
 */
export function normalizeAcpUsageUpdate(u) {
  const root = objOrNull(u);
  if (!root) return null;
  const usage = objOrNull(root.usage); // legacy : u.usage objet (sinon u directement)
  const meta = objOrNull(root._meta);

  // contexte : état COURANT lu tel quel (pas un delta)
  const contextUsed = firstNum(root.used, root.context_used, root.contextUsed, usage && usage.used, usage && usage.context_used);
  const contextSize = firstNum(root.size, root.context_size, root.contextSize, usage && usage.size, usage && usage.context_size);

  // coût CUMULATIF session
  const costUsd = firstNum(
    costFromField(root.cost), costFromField(root.total_cost), costFromField(root.cost_usd), costFromField(root.costUsd),
    usage && costFromField(usage.cost), usage && costFromField(usage.total_cost), usage && costFromField(usage.cost_usd),
  );

  // tokens CUMULÉS session : _meta (schéma courant) puis usage objet puis champs top-level legacy
  let tokens = tokensFromObject(meta);
  tokens = mergeTokens(tokens, tokensFromObject(usage));
  tokens = mergeTokens(tokens, tokensFromObject(root));
  if (tokens.total === null) tokens.total = firstNum(root.total_tokens, root.totalTokens, root.tokens, usage && usage.total_tokens, usage && usage.tokens);

  const anyToken = TOKEN_BUCKETS.some((k) => tokens[k] !== null);
  if (contextUsed === null && contextSize === null && costUsd === null && !anyToken) return null;
  return { contextUsed, contextSize, costUsd, tokens };
}

/**
 * Normalise le `usage` de la RÉPONSE session/prompt ACP (Usage par tour = par run, delta exact
 * calculé par vibe-acp) : { totalTokens, inputTokens, outputTokens, thoughtTokens?,
 * cachedReadTokens?, cachedWriteTokens? } sur le fil (snake_case accepté aussi).
 * Retourne { input, output, cacheRead, cacheWrite, reasoning, total } (number|null) ou null.
 */
export function normalizeAcpPromptUsage(usage) {
  const o = objOrNull(usage);
  if (!o) return null;
  const tokens = tokensFromObject(o);
  return TOKEN_BUCKETS.some((k) => tokens[k] !== null) ? tokens : null;
}

/* ==================== normalisation headless ==================== */

/**
 * Normalise le contenu d'un export.json headless (schema v1, run_export.py) :
 *   { tokens, costUsd, contextUsed, contextSize, outcome, sessionId, startedAt, endedAt }
 * tokens = buckets depuis export.usage (CE RUN SEUL) ou null si absent ; costUsd depuis
 * cost_usd (tel quel) ; contexte : ABSENT du schéma v1 → null (limite documentée), lu si des
 * champs évidents apparaissent un jour (context_used/used, context_size/size).
 * Retourne null si l'objet n'est pas un export exploitable.
 */
export function normalizeHeadlessExport(exportObj) {
  const o = objOrNull(exportObj);
  if (!o) return null;
  const usage = objOrNull(o.usage);
  let tokens = usage ? tokensFromObject(usage) : null;
  if (tokens && !TOKEN_BUCKETS.some((k) => tokens[k] !== null)) tokens = null; // usage présent mais vide/invalide → null
  const costUsd = costOrNull(o.cost_usd !== undefined ? o.cost_usd : o.costUsd);
  const contextUsed = firstNum(o.context_used, o.contextUsed, o.used);
  const contextSize = firstNum(o.context_size, o.contextSize, o.size);
  const outcome = typeof o.outcome === 'string' ? o.outcome.slice(0, 64) : null;
  if (!tokens && costUsd === null && contextUsed === null && contextSize === null && !outcome) return null;
  return {
    tokens,
    costUsd,
    contextUsed,
    contextSize,
    outcome,
    sessionId: typeof o.session_id === 'string' ? o.session_id.slice(0, 64) : (typeof o.sessionId === 'string' ? o.sessionId.slice(0, 64) : null),
    startedAt: typeof o.started_at === 'string' ? o.started_at.slice(0, 40) : null,
    endedAt: typeof o.ended_at === 'string' ? o.ended_at.slice(0, 40) : null,
  };
}

/** Tokens d'UNE entry NDJSON headless (extractTokens, analytics.js — lecture seule). */
export function entryTokens(entry) {
  return extractTokens(entry);
}

/** Somme les tokens des entries NDJSON d'un run headless (extractTokens, analytics.js — lecture seule). */
export function sumEntriesTokens(entries) {
  const out = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
  let seen = false;
  for (const e of Array.isArray(entries) ? entries : []) {
    const t = extractTokens(e);
    let any = false;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
      if (t[k] > 0) any = true;
      out[k] += t[k];
    }
    if (any) seen = true;
  }
  out.total = out.input + out.output + out.cacheRead + out.cacheWrite + out.reasoning;
  return seen ? out : null; // null = aucune entry ne portait d'usage
}

/* ==================== delta run (cumulatif → run) ==================== */

/**
 * Delta entre le cumul au Démarrage du run (base) et le cumul courant (cur) :
 *   { tokens: {…}, costUsd } — chaque champ = max(0, cur - base) si cur est un nombre
 *   (base null ≡ 0 : vibe-acp n'émet cost que si > 0 et _meta est toujours présent dans le
 *   schéma courant ; documenté), null si cur est absent.
 * Le contexte (used/size) n'est PAS deltayé : lu tel quel par l'appelant (état courant).
 */
export function diffSnapshots(base, cur) {
  const b = objOrNull(base) || {};
  const c = objOrNull(cur) || {};
  const bt = objOrNull(b.tokens) || {};
  const ct = objOrNull(c.tokens) || {};
  const tokens = emptyTokenBuckets();
  for (const k of TOKEN_BUCKETS) {
    const cv = numOrNull(ct[k]);
    if (cv === null) { tokens[k] = null; continue; }
    const bv = numOrNull(bt[k]);
    tokens[k] = Math.max(0, cv - (bv === null ? 0 : bv));
  }
  const cCost = numOrNull(c.costUsd);
  const bCost = numOrNull(b.costUsd);
  const costUsd = cCost === null ? null : Math.max(0, cCost - (bCost === null ? 0 : bCost));
  return { tokens, costUsd };
}

/* ==================== payload SSE `usage` (imposé) ==================== */

/**
 * Payload de l'événement SSE `usage` sur le canal session existant :
 *   { sessionId, runId, context: { used, size }, run: { tokens: {…}, costUsd }, ts }
 * NOMBRES ET IDS UNIQUEMENT (null = inconnu) — jamais de contenu de message/prompt/secret.
 * Retourne null si sessionId/runId invalides (hors ^[A-Za-z0-9_-]{1,64}$) → l'appelant skippe.
 */
export function buildUsagePayload({ sessionId, runId, context, run, ts } = {}) {
  const sid = typeof sessionId === 'string' && RE_ID.test(sessionId) ? sessionId : null;
  const rid = typeof runId === 'string' && RE_ID.test(runId) ? runId : null;
  if (!sid || !rid) return null;
  const ctx = objOrNull(context) || {};
  const r = objOrNull(run) || {};
  const rt = objOrNull(r.tokens) || {};
  const tokens = {};
  for (const k of TOKEN_BUCKETS) tokens[k] = numOrNull(rt[k]);
  return {
    sessionId: sid,
    runId: rid,
    context: { used: numOrNull(ctx.used), size: numOrNull(ctx.size) },
    run: { tokens, costUsd: costOrNull(r.costUsd) },
    ts: Number.isFinite(ts) ? ts : Date.now(),
  };
}

/* ==================== schéma + persistance (handle db existant) ==================== */

// Handle db = celui de openStateDb (src/core/db.js) exposé par le store (store.db) :
// interface utilisée ici = prepare(sql) → Statement { run, get, all } (SQL paramétré uniquement).
export function usageDbOf(store) {
  const db = store && store.db;
  return db && typeof db.prepare === 'function' ? db : null;
}

// Handles pour lesquels la table a déjà été assurée dans CE processus (création à la demande,
// une fois par handle) + purge de rétention best-effort à la première assurance.
const ensuredDbs = new WeakSet();

/**
 * Crée la table usage_runs (et ses index) si absente — À LA DEMANDE, via le handle existant
 * (aucune modification de db.js : pas de migration versionnée, CREATE TABLE IF NOT EXISTS).
 * Purge best-effort des runs de plus de USAGE_RETENTION_DAYS jours à la 1re assurance du handle.
 * Propage les erreurs SQL (l'appelant — pont — les attrape en best-effort + warn sans contenu).
 */
export function ensureUsageTable(db) {
  if (!db || typeof db.prepare !== 'function') throw new Error('usage: handle db invalide');
  if (ensuredDbs.has(db)) return true;
  db.prepare(CREATE_TABLE_SQL).run();
  db.prepare(CREATE_IDX_SESSION_SQL).run();
  db.prepare(CREATE_IDX_STARTED_SQL).run();
  ensuredDbs.add(db);
  try { purgeUsageRuns(db, { days: USAGE_RETENTION_DAYS }); } catch { /* rétention best-effort */ }
  return true;
}

// Nettoie une chaîne meta (profile/agent/model/source) : pas de caractères de contrôle, tronquée.
function cleanMetaString(v, max = 160) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
  return s || null;
}

function cleanIsoTs(v) {
  if (typeof v !== 'string' || !v) return null;
  const s = v.slice(0, 40);
  return Number.isNaN(Date.parse(s)) ? null : s;
}

/**
 * Assainit une ligne usage_runs (objet camelCase) avant écriture. Jamais de throw :
 *   - runId invalide (hors RE_ID) → null (ligne refusée) ;
 *   - tokens : entiers >= 0 tronqués, sinon null ; costUsd : nombre >= 0 TEL QUEL (jamais arrondi) ;
 *   - status whitelisté ; timestamps ISO valides sinon null ; meta nettoyée/tronquée.
 */
export function sanitizeUsageRunRow(row) {
  const r = objOrNull(row);
  if (!r) return null;
  const runId = typeof r.runId === 'string' && RE_ID.test(r.runId) ? r.runId : null;
  if (!runId) return null;
  const sessionId = typeof r.sessionId === 'string' && RE_ID.test(r.sessionId) ? r.sessionId : null;
  const status = USAGE_RUN_STATUSES.includes(r.status) ? r.status : null;
  return {
    runId,
    sessionId,
    profile: cleanMetaString(r.profile),
    agent: cleanMetaString(r.agent),
    model: cleanMetaString(r.model),
    source: cleanMetaString(r.source),
    startedAt: cleanIsoTs(r.startedAt),
    finishedAt: cleanIsoTs(r.finishedAt),
    status,
    tokensInput: intOrNull(r.tokensInput),
    tokensOutput: intOrNull(r.tokensOutput),
    tokensCacheRead: intOrNull(r.tokensCacheRead),
    tokensCacheWrite: intOrNull(r.tokensCacheWrite),
    tokensReasoning: intOrNull(r.tokensReasoning),
    costUsd: costOrNull(r.costUsd),
    contextUsed: intOrNull(r.contextUsed),
    contextSize: intOrNull(r.contextSize),
  };
}

// Mapping ligne SQL → objet camelCase (mêmes clés que sanitizeUsageRunRow).
function rowToUsageRun(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    runId: row.run_id, sessionId: row.session_id, profile: row.profile, agent: row.agent,
    model: row.model, source: row.source, startedAt: row.started_at, finishedAt: row.finished_at,
    status: row.status, tokensInput: row.tokens_input, tokensOutput: row.tokens_output,
    tokensCacheRead: row.tokens_cache_read, tokensCacheWrite: row.tokens_cache_write,
    tokensReasoning: row.tokens_reasoning, costUsd: row.cost_usd,
    contextUsed: row.context_used, contextSize: row.context_size,
  };
}

/**
 * Insère ou met à jour la ligne du run (PK run_id) — SQL PARAMÉTRÉ (jamais de concaténation
 * de valeurs). Retourne true si écrit, false si la ligne assainie est refusée (runId invalide).
 */
export function upsertUsageRun(db, row) {
  const clean = sanitizeUsageRunRow(row);
  if (!clean) return false;
  db.prepare(UPSERT_SQL).run(
    clean.runId, clean.sessionId, clean.profile, clean.agent, clean.model, clean.source,
    clean.startedAt, clean.finishedAt, clean.status,
    clean.tokensInput, clean.tokensOutput, clean.tokensCacheRead, clean.tokensCacheWrite, clean.tokensReasoning,
    clean.costUsd, clean.contextUsed, clean.contextSize,
  );
  return true;
}

/** Une ligne usage_runs par run_id (objet camelCase) ou null. */
export function getUsageRun(db, runId) {
  if (typeof runId !== 'string' || !RE_ID.test(runId)) return null;
  const row = db.prepare(`SELECT ${USAGE_COLUMNS.join(', ')} FROM usage_runs WHERE run_id = ?`).get(runId);
  return rowToUsageRun(row);
}

/** Dernières lignes (limit 1..500, défaut 50), plus récentes d'abord ; sessionId optionnel (RE_ID). */
export function listUsageRuns(db, { sessionId, limit } = {}) {
  let lim = Number.isInteger(limit) ? limit : 50;
  if (lim < 1) lim = 1;
  if (lim > 500) lim = 500;
  const cols = USAGE_COLUMNS.join(', ');
  if (typeof sessionId === 'string' && RE_ID.test(sessionId)) {
    return db.prepare(`SELECT ${cols} FROM usage_runs WHERE session_id = ? ORDER BY rowid DESC LIMIT ?`).all(sessionId, lim).map(rowToUsageRun);
  }
  return db.prepare(`SELECT ${cols} FROM usage_runs ORDER BY rowid DESC LIMIT ?`).all(lim).map(rowToUsageRun);
}

/**
 * Rétention : supprime les runs dont started_at est plus vieux que `days` jours (défaut
 * USAGE_RETENTION_DAYS = 400, proposition du contrat À CONFIRMER par fracorbas).
 * Comparaison lexicographique sur ISO-8601 UTC (started_at stocké en toISOString).
 * Retourne le nombre de lignes supprimées.
 */
export function purgeUsageRuns(db, { days, now } = {}) {
  const d = Number.isFinite(days) && days > 0 ? days : USAGE_RETENTION_DAYS;
  const t = Number.isFinite(now) ? now : Date.now();
  const cutoff = new Date(t - d * 86_400_000).toISOString();
  const res = db.prepare('DELETE FROM usage_runs WHERE started_at IS NOT NULL AND started_at < ?').run(cutoff);
  return res && Number.isFinite(res.changes) ? res.changes : 0;
}
