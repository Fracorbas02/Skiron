// src/core/analytics.js — Analytics façon Hermes (addendum v9 §48.6, bloc B6).
//
// Fonctions pures (testables sans serveur) utilisées par src/features/analytics.js :
//   - extractTokens(entry)    → somme les champs d'usage d'une entry vibe dans les 5 buckets
//                               {input, output, cacheRead, cacheWrite, reasoning}
//                               (shapes réelles vues : entry.usage snake_case
//                               {input_tokens, output_tokens, cached_input_tokens,
//                                cache_write_tokens, reasoning_tokens, total_tokens} et
//                               entry.tokenUsage camelCase {inputTokens, outputTokens,
//                               cachedInputTokens, totalTokens}, plus les champs *tokens*
//                               top-level ; on somme ce qui existe, 0 sinon)
//   - countRuns(session)      → nb d'entrées de statut/run (type 'status'|'run'), + entrées
//                               taguées runId (dédupliquées), + 1 si activeRunId non compté
//   - sessionStats(session)   → {id, title, source, kind, createdAt, updatedAt, runs, entries, tokens}
//                               (source = session.gateway || session.source || 'web')
//   - summarizeSessions(sessions, {days}) → {days:[{date, sessions, runs, tokens}], totals}
//                               fenêtre UTC des `days` derniers jours (aujourd'hui inclus),
//                               chaque session est imputée au jour UTC de son createdAt ;
//                               les sessions hors fenêtre ou sans date valide sont ignorées
//   - tailJsonLines(file, limit) → dernières lignes JSON valides d'un fichier NDJSON
//                               (ordre chronologique, invalides ignorées)
//   - parseAuditLine(line)    → projection {ts, ip, action, target, status} d'une ligne
//                               d'audit (accepte une chaîne JSON ou un objet déjà parsé) ; null si invalide
//
// Zéro dépendance externe — Node >= 20, stdlib uniquement. Jamais de secret loggué ici.

import fs from 'node:fs';

/* ================= Tokens ================= */

export const TOKEN_BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];

export function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

// clé normalisée (minuscules, alphanum uniquement) → bucket ; total_tokens & co → null (ignorés)
const BUCKET_KEYS = {
  input: new Set(['inputtokens', 'prompttokens', 'inputtoken', 'input']),
  output: new Set(['outputtokens', 'completiontokens', 'outputtoken', 'output']),
  cacheRead: new Set(['cachereadinputtokens', 'cachedinputtokens', 'cachereadtokens', 'cacheread']),
  cacheWrite: new Set(['cachewritetokens', 'cachecreationinputtokens', 'cachecreationtokens', 'cachewrite']),
  reasoning: new Set(['reasoningtokens', 'reasoningtoken', 'reasoning']),
};

function bucketOf(key) {
  const norm = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!/token/.test(norm) && norm !== 'reasoning') return null; // seuls les champs *tokens* comptent
  if (/^(max|min|limit|cap)/.test(norm)) return null; // ex. max_output_tokens = paramètre, pas usage
  for (const b of TOKEN_BUCKETS) if (BUCKET_KEYS[b].has(norm)) return b;
  return null; // ex. total_tokens : pas dans les 5 buckets
}

/** Somme les champs d'usage d'une entry vibe dans les 5 buckets (0 si absent). */
export function extractTokens(entry) {
  const out = emptyTokens();
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return out;
  const scan = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        const b = bucketOf(k);
        if (b) out[b] += v;
      } else if (v && typeof v === 'object' && depth === 0 && /token/i.test(k) && k !== 'usage' && k !== 'tokenUsage') {
        scan(v, depth + 1); // ex. entry.tokens = { input_tokens: 3, ... }
      }
    }
  };
  scan(entry, 0); // champs *tokens* top-level (+ objet tokens imbriqué)
  scan(entry.usage, 0); // shape API snake_case
  scan(entry.tokenUsage, 0); // shape interne vibe camelCase
  return out;
}

/* ================= Runs ================= */

/** Nb de runs d'une session : entrées type 'status'/'run' + runId distincts + activeRunId. */
export function countRuns(session) {
  const entries = Array.isArray(session && session.entries) ? session.entries : [];
  let runs = 0;
  const runIds = new Set();
  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const t = String(e.type || '');
    if (t === 'status' || t === 'run') runs += 1;
    else if (typeof e.runId === 'string' && e.runId) runIds.add(e.runId);
  }
  runs += runIds.size;
  const active = session && typeof session.activeRunId === 'string' ? session.activeRunId : '';
  if (active && !runIds.has(active)) runs += 1;
  return runs;
}

/** Tokens agrégés sur toutes les entries d'une session. */
export function sessionTokens(session) {
  const tokens = emptyTokens();
  const entries = Array.isArray(session && session.entries) ? session.entries : [];
  for (const e of entries) {
    const t = extractTokens(e);
    for (const b of TOKEN_BUCKETS) tokens[b] += t[b];
  }
  return tokens;
}

/* ================= Stats session ================= */

/** Statistiques d'une session (contrat GET /api/analytics/sessions/:id + champs internes). */
export function sessionStats(session) {
  const s = session && typeof session === 'object' ? session : {};
  const entries = Array.isArray(s.entries) ? s.entries : [];
  return {
    id: typeof s.id === 'string' ? s.id : null,
    title: typeof s.title === 'string' && s.title ? s.title : null,
    source: typeof s.gateway === 'string' && s.gateway ? s.gateway : (typeof s.source === 'string' && s.source ? s.source : 'web'),
    kind: typeof s.kind === 'string' && s.kind ? s.kind : 'vibe',
    createdAt: typeof s.createdAt === 'string' ? s.createdAt : null,
    updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
    runs: countRuns(s),
    entries: entries.length,
    tokens: sessionTokens(s),
  };
}

/* ================= Agrégation par jour ================= */

/** 'YYYY-MM-DD' (UTC) d'un timestamp (ISO string, ms, Date) ; null si invalide. */
export function dayKey(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export const MAX_DAYS = 90;
const DAY_MS = 86_400_000;

/**
 * Résumé sur une fenêtre de `days` jours UTC terminant aujourd'hui (inclus).
 * Chaque session est imputée au jour UTC de son createdAt : {days:[{date, sessions, runs, tokens}], totals}.
 * totals = {days, sessions, runs, tokens} sur la même fenêtre (sessions hors fenêtre ignorées).
 */
export function summarizeSessions(sessions, opts = {}) {
  let days = Number.isInteger(opts.days) ? opts.days : 7;
  if (days < 1) days = 1;
  if (days > MAX_DAYS) days = MAX_DAYS;
  const list = Array.isArray(sessions) ? sessions : [];
  const todayKey = dayKey(new Date());
  const todayMs = Date.parse(`${todayKey}T00:00:00.000Z`);
  const buckets = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(new Date(todayMs - i * DAY_MS));
    buckets.set(key, { date: key, sessions: 0, runs: 0, tokens: emptyTokens() });
  }
  const totals = { days, sessions: 0, runs: 0, tokens: emptyTokens() };
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const key = dayKey(s.createdAt);
    const b = key ? buckets.get(key) : null;
    if (!b) continue; // hors fenêtre ou date invalide
    const st = sessionStats(s);
    b.sessions += 1;
    b.runs += st.runs;
    totals.sessions += 1;
    totals.runs += st.runs;
    for (const k of TOKEN_BUCKETS) {
      b.tokens[k] += st.tokens[k];
      totals.tokens[k] += st.tokens[k];
    }
  }
  return { days: [...buckets.values()], totals };
}

/* ================= Logs NDJSON ================= */

/**
 * Dernières lignes JSON valides d'un fichier NDJSON (une entrée JSON par ligne),
 * renvoyées dans l'ordre chronologique (la plus ancienne d'abord). Les lignes vides
 * ou illisibles sont ignorées. Fichier absent/illisible → [].
 */
export function tailJsonLines(file, limit = 200) {
  let max = Number.isInteger(limit) && limit >= 1 ? limit : 200;
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const lines = content.split('\n');
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    let obj;
    try {
      obj = JSON.parse(l);
    } catch {
      continue; // ligne invalide : ignorée
    }
    out.push(obj);
  }
  return out.reverse(); // ordre chronologique
}

/**
 * Projette une ligne d'audit (chaîne JSON ou objet parsé) vers {ts, ip, action, target, status}.
 * Retourne null si ce n'est pas un objet JSON. Ne garde que des métadonnées — jamais de contenu.
 */
export function parseAuditLine(line) {
  let obj = line;
  if (typeof line === 'string') {
    const l = line.trim();
    if (!l) return null;
    try {
      obj = JSON.parse(l);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return {
    ts: typeof obj.ts === 'string' ? obj.ts : null,
    ip: typeof obj.ip === 'string' ? obj.ip : '-',
    action: typeof obj.action === 'string' ? obj.action : '-',
    target: typeof obj.target === 'string' ? obj.target : '-',
    status: typeof obj.status === 'string' ? obj.status : '-',
  };
}

/* ================= Usage runs (bloc U2 — agrégation de la table usage_runs) =================
// Helpers PURS de mise en forme / agrégation des lignes `usage_runs` (persistées par U1,
// src/core/usage.js — importé en lecture seule par la feature, jamais modifié ici). Aucune I/O
// dans cette section : les lectures SQL paramétrées vivent dans src/features/analytics.js.
// Formes imposées par CONTRACT-USAGE.md (bloc U2), pinnées par tests/feat-usage-api.test.js :
//   - tokens d'UN run : {input, output, cacheRead, cacheWrite, reasoning, total} — buckets
//     number|null tels que stockés (null = inconnu) ; total = somme des buckets connus,
//     null si les 5 sont inconnus.
//   - tokens AGRÉGÉS (jour / groupe / totaux) : mêmes clés, toujours des nombres (null → 0,
//     jour sans run → zéros) ; total = somme des 5 buckets.
//   - coût USD : sommé TEL QUEL (jamais arrondi — l'UI arrondira à l'affichage, owner U3).
// Métadonnées et nombres UNIQUEMENT dans les formes produites — jamais de contenu de message,
// de prompt ou de secret.
*/

export const USAGE_TOKEN_KEYS = [...TOKEN_BUCKETS, 'total']; // forme imposée U2 (5 buckets + total)
export const USAGE_GROUPS = ['profile', 'agent', 'model']; // ventilations acceptées (whitelist)
export const USAGE_UNKNOWN_KEY = 'inconnus'; // clé de groupe pour une valeur NULL / vide

/** Tokens agrégés nuls (6 clés, zéros) — jours sans run, agrégats vides. */
export function emptyUsageTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

// nombre fini >= 0 tel quel, sinon null (jamais de NaN/Infinity/négatif dans les payloads)
function usageNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

// lit un champ d'une ligne usage_runs en acceptant camelCase (helpers U1) ou snake_case (SQL)
function usageField(row, camel, snake) {
  if (!row || typeof row !== 'object') return undefined;
  return row[camel] !== undefined ? row[camel] : row[snake];
}

function usageNumField(row, camel, snake) {
  return usageNum(usageField(row, camel, snake));
}

function usageStrField(row, camel, snake) {
  const v = usageField(row, camel, snake);
  return typeof v === 'string' && v ? v : null;
}

/**
 * Tokens d'UN run usage_runs → forme imposée {input, output, cacheRead, cacheWrite, reasoning, total}.
 * Buckets number|null tels que stockés (null = inconnu) ; total = somme des buckets connus
 * (null ≡ 0), null si les 5 buckets sont inconnus.
 */
export function usageRunTokens(row) {
  const out = { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null };
  if (!row || typeof row !== 'object') return out;
  out.input = usageNumField(row, 'tokensInput', 'tokens_input');
  out.output = usageNumField(row, 'tokensOutput', 'tokens_output');
  out.cacheRead = usageNumField(row, 'tokensCacheRead', 'tokens_cache_read');
  out.cacheWrite = usageNumField(row, 'tokensCacheWrite', 'tokens_cache_write');
  out.reasoning = usageNumField(row, 'tokensReasoning', 'tokens_reasoning');
  let sum = 0;
  let any = false;
  for (const b of TOKEN_BUCKETS) {
    if (out[b] !== null) {
      any = true;
      sum += out[b];
    }
  }
  out.total = any ? sum : null;
  return out;
}

/**
 * Fenêtre UTC des `days` derniers jours (aujourd'hui inclus) :
 *   { days (entier clampé 1..MAX_DAYS, défaut 7), firstKey, todayKey } — clés 'YYYY-MM-DD' (dayKey).
 * Partagée par l'agrégat pur et le préfiltre SQL de la feature pour des bornes identiques.
 * `now` acceptés : ms, Date ou chaîne parsable (défaut Date.now()).
 */
export function usageWindow(days, now = Date.now()) {
  let d = Number.isInteger(days) ? days : 7;
  if (d < 1) d = 1;
  if (d > MAX_DAYS) d = MAX_DAYS;
  const t = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  const nowMs = Number.isFinite(t) ? t : Date.now();
  const todayKey = dayKey(new Date(nowMs));
  const firstKey = dayKey(new Date(Date.parse(`${todayKey}T00:00:00.000Z`) - (d - 1) * DAY_MS));
  return { days: d, firstKey, todayKey };
}

// clé de ventilation d'une ligne : valeur de la colonne (profile|agent|model), NULL/vide → 'inconnus'
function usageGroupKey(row, group) {
  const v = usageField(row, group, group);
  return typeof v === 'string' && v ? v : USAGE_UNKNOWN_KEY;
}

/**
 * Agrège des lignes usage_runs sur la fenêtre UTC des `days` derniers jours :
 *   { days: [{date, runs, tokens:{…6 clés}, costUsd}],      // TOUS les jours de la fenêtre, zéros inclus
 *     groups: [{key, runs, sessions, tokens:{…}, costUsd}],  // triés par clé croissante
 *     totals: {runs, sessions, tokens:{…}, costUsd} }
 * - imputation au jour UTC de started_at (dayKey) ; hors fenêtre, date invalide ou NULL → ignoré ;
 * - sessions = session_id DISTINCTS non nuls ; tokens agrégés : null → 0 ; costUsd sommé tel quel ;
 * - group ∈ USAGE_GROUPS (repli 'profile' si invalide — la feature valide strictement → 400).
 * PUR : aucune I/O, testable sans base.
 */
export function summarizeUsageRuns(rows, opts = {}) {
  const { days, firstKey, todayKey } = usageWindow(opts.days, opts.now);
  const group = USAGE_GROUPS.includes(opts.group) ? opts.group : 'profile';
  const list = Array.isArray(rows) ? rows : [];

  const dayMap = new Map();
  const firstMs = Date.parse(`${firstKey}T00:00:00.000Z`);
  for (let i = 0; i < days; i++) {
    const key = dayKey(new Date(firstMs + i * DAY_MS));
    dayMap.set(key, { date: key, runs: 0, tokens: emptyUsageTokens(), costUsd: 0 });
  }
  const groups = new Map();
  const tot = { runs: 0, sessions: new Set(), tokens: emptyUsageTokens(), costUsd: 0 };

  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const startedRaw = usageStrField(row, 'startedAt', 'started_at');
    const key = startedRaw === null ? null : dayKey(startedRaw); // null → null (jamais dayKey(null) = epoch)
    if (!key || key < firstKey || key > todayKey) continue; // hors fenêtre ou date invalide
    const day = dayMap.get(key);
    if (!day) continue;
    const t = usageRunTokens(row);
    const cost = usageNumField(row, 'costUsd', 'cost_usd');
    const c = cost === null ? 0 : cost;
    const sid = usageStrField(row, 'sessionId', 'session_id');
    day.runs += 1;
    day.costUsd += c;
    tot.runs += 1;
    tot.costUsd += c;
    if (sid) tot.sessions.add(sid);
    for (const b of TOKEN_BUCKETS) {
      const v = t[b] === null ? 0 : t[b];
      day.tokens[b] += v;
      tot.tokens[b] += v;
    }
    const gk = usageGroupKey(row, group);
    let g = groups.get(gk);
    if (!g) {
      g = { key: gk, runs: 0, sessions: new Set(), tokens: emptyUsageTokens(), costUsd: 0 };
      groups.set(gk, g);
    }
    g.runs += 1;
    g.costUsd += c;
    if (sid) g.sessions.add(sid);
    for (const b of TOKEN_BUCKETS) g.tokens[b] += t[b] === null ? 0 : t[b];
  }

  const withTotal = (tok) => {
    tok.total = TOKEN_BUCKETS.reduce((s, b) => s + tok[b], 0);
    return tok;
  };
  return {
    days: [...dayMap.values()].map((d) => ({ date: d.date, runs: d.runs, tokens: withTotal(d.tokens), costUsd: d.costUsd })),
    groups: [...groups.values()]
      .map((g) => ({ key: g.key, runs: g.runs, sessions: g.sessions.size, tokens: withTotal(g.tokens), costUsd: g.costUsd }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    totals: { runs: tot.runs, sessions: tot.sessions.size, tokens: withTotal(tot.tokens), costUsd: tot.costUsd },
  };
}

/**
 * Ligne usage_runs → forme imposée de GET /api/analytics/usage/runs :
 *   { run_id, started_at, finished_at, status, profile, agent, model, source,
 *     tokens: {input, output, cacheRead, cacheWrite, reasoning, total},
 *     costUsd, context: { used, size } }
 * Métadonnées et nombres UNIQUEMENT (null = inconnu) — jamais de contenu. Accepte les lignes
 * camelCase des helpers U1 (listUsageRuns) ou snake_case d'un SELECT SQL.
 */
export function usageRunRowToApi(row) {
  const r = row && typeof row === 'object' ? row : {};
  return {
    run_id: usageStrField(r, 'runId', 'run_id'),
    started_at: usageStrField(r, 'startedAt', 'started_at'),
    finished_at: usageStrField(r, 'finishedAt', 'finished_at'),
    status: usageStrField(r, 'status', 'status'),
    profile: usageStrField(r, 'profile', 'profile'),
    agent: usageStrField(r, 'agent', 'agent'),
    model: usageStrField(r, 'model', 'model'),
    source: usageStrField(r, 'source', 'source'),
    tokens: usageRunTokens(r),
    costUsd: usageNumField(r, 'costUsd', 'cost_usd'),
    context: {
      used: usageNumField(r, 'contextUsed', 'context_used'),
      size: usageNumField(r, 'contextSize', 'context_size'),
    },
  };
}
