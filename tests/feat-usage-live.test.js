// tests/feat-usage-live.test.js — CONTRACT-USAGE.md bloc U1 : capture usage & contexte live.
//
// Partie 1 (unitaire, pur) : normalisation des événements usage des DEUX ponts
//   (normalizeAcpUsageUpdate — schéma ACP courant used/size/cost{_meta} + legacy
//   total_cost/total_tokens ; normalizeAcpPromptUsage — Usage par tour de la réponse prompt ;
//   normalizeHeadlessExport — export.json schema v1), delta cumulatif→run (diffSnapshots),
//   payload SSE imposé (buildUsagePayload), assainissement de ligne (sanitizeUsageRunRow),
//   schéma table usage_runs (colonnes imposées) + CRUD paramétré + purge rétention 400 j +
//   injection SQL refusée (paramétré).
// Partie 2 (intégration ACP) : vrai createAcpBridge + faux binaire vibe-acp (JSON-RPC stdio,
//   émet des usage_update au schéma courant + usage dans la réponse prompt) + vrai store
//   state.db + VRAI hub SSE (createSseHub) derrière un vrai serveur http + client SSE de test
//   (text/event-stream) → table usage_runs remplie (colonnes imposées) + events SSE 'usage'
//   reçus (payload nombres/ids uniquement, avant le 'status' final) ; source VCW_RUN_SOURCE.
// Partie 3 (intégration headless) : vrai createVibeBridge (mode headless) + faux vibe NDJSON
//   (entries avec usage snake_case/camelCase + export.json dans --output-dir) → tokens depuis
//   les entries, coût depuis export.json (tel quel, jamais arrondi), contexte NULL (absent du
//   schéma export v1 — limite documentée) ; variante sans export.json.
// Partie 4 (best-effort) : store.db empoisonné (prepare jette) → le run continue ('done'),
//   warn sans contenu, aucune table usage_runs créée.
//
// Hermétique : TMPDIR isolé (fs.mkdtempSync), faux binaires uniquement (jamais de vrai run
// vibe), port aléatoire 21000–21499 (plage inutilisée par les autres fichiers de tests),
// processus fils tués en after/finally. Lancer :
//   env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-usage-live.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  USAGE_COLUMNS,
  USAGE_RETENTION_DAYS,
  USAGE_RUN_STATUSES,
  TOKEN_BUCKETS,
  normalizeAcpUsageUpdate,
  normalizeAcpPromptUsage,
  normalizeHeadlessExport,
  sumEntriesTokens,
  entryTokens,
  diffSnapshots,
  buildUsagePayload,
  usageDbOf,
  ensureUsageTable,
  sanitizeUsageRunRow,
  upsertUsageRun,
  getUsageRun,
  listUsageRuns,
  purgeUsageRuns,
} from '../src/core/usage.js';
import { createAcpBridge } from '../src/core/vibe-acp.js';
import { createVibeBridge } from '../src/core/vibe.js';
import { createStore } from '../src/core/store.js';
import { openStateDb } from '../src/core/db.js';
import { createSseHub } from '../src/core/sse.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

/* ---------- helpers ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, ms, what) {
  const t0 = Date.now();
  for (;;) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout: ' + what);
    await sleep(100);
  }
}

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function tmpBase(t, prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
    else console.log('TMP conservé:', base);
  });
  return base;
}

const silentLogger = () => {
  const warns = [];
  return { warns, info() {}, warn(...a) { warns.push(a.join(' ')); }, error() {} };
};

// port aléatoire 21000–21499 (plage inutilisée par les autres fichiers de tests)
function randomPort() {
  return 21000 + Math.floor(Math.random() * 500);
}

function listen(srv) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let lastErr = null;
    const tryListen = () => {
      attempt++;
      const port = randomPort();
      srv.once('error', (e) => {
        lastErr = e;
        if (attempt >= 10) return reject(lastErr);
        tryListen();
      });
      srv.listen(port, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        resolve(port);
      });
    };
    tryListen();
  });
}

/* ==================== Partie 1 — unitaire (pur) ==================== */

test('U1 unit — colonnes imposées de usage_runs + statuses + rétention', () => {
  assert.deepEqual(USAGE_COLUMNS, [
    'run_id', 'session_id', 'profile', 'agent', 'model', 'source',
    'started_at', 'finished_at', 'status',
    'tokens_input', 'tokens_output', 'tokens_cache_read', 'tokens_cache_write', 'tokens_reasoning',
    'cost_usd', 'context_used', 'context_size',
  ]);
  assert.deepEqual(USAGE_RUN_STATUSES, ['running', 'done', 'error', 'stopped']);
  assert.deepEqual(TOKEN_BUCKETS, ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total']);
  assert.equal(USAGE_RETENTION_DAYS, 400);
});

test('U1 unit — normalizeAcpUsageUpdate : schéma ACP courant (used/size/cost{_meta})', () => {
  const snap = normalizeAcpUsageUpdate({
    sessionUpdate: 'usage_update',
    used: 15000,
    size: 128000,
    cost: { amount: 0.05, currency: 'USD' },
    _meta: { steps: 2, promptTokens: 12000, completionTokens: 3000, cachedTokens: 2000, totalTokens: 15000, tokensPerSecond: 42.5 },
  });
  assert.deepEqual(snap, {
    contextUsed: 15000,
    contextSize: 128000,
    costUsd: 0.05,
    tokens: { input: 12000, output: 3000, cacheRead: 2000, cacheWrite: null, reasoning: null, total: 15000 },
  });
  // _meta complet (cacheWrite / reasoning)
  const snap2 = normalizeAcpUsageUpdate({
    used: 1, size: 2,
    _meta: { promptTokens: 10, completionTokens: 20, cachedTokens: 3, cachedWriteTokens: 4, thoughtTokens: 5, totalTokens: 42 },
  });
  assert.deepEqual(snap2.tokens, { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, reasoning: 5, total: 42 });
  assert.equal(snap2.costUsd, null, 'cost absent → null (vibe-acp ne l\'émet que si > 0)');
  // cost objet sans currency → amount accepté ; currency non USD → null (jamais de conversion silencieuse)
  assert.equal(normalizeAcpUsageUpdate({ used: 1, size: 2, cost: { amount: 0.25 } }).costUsd, 0.25);
  assert.equal(normalizeAcpUsageUpdate({ used: 1, size: 2, cost: { amount: 5, currency: 'EUR' } }).costUsd, null);
  assert.equal(normalizeAcpUsageUpdate({ used: 1, size: 2, cost: 0.5 }).costUsd, 0.5, 'cost nombre (legacy) accepté');
});

test('U1 unit — normalizeAcpUsageUpdate : formes legacy (u.usage objet / u direct, total_cost/total_tokens) + rejet', () => {
  // legacy p5c : u.usage = { total_cost, total_tokens }
  const leg = normalizeAcpUsageUpdate({ sessionUpdate: 'usage_update', usage: { total_cost: 9, total_tokens: 42 } });
  assert.equal(leg.costUsd, 9);
  assert.equal(leg.tokens.total, 42);
  assert.equal(leg.tokens.input, null);
  assert.equal(leg.contextUsed, null);
  // direct : u = { total_cost, total_tokens, used, size }
  const dir = normalizeAcpUsageUpdate({ total_cost: 1.5, total_tokens: 10, used: 5, size: 100 });
  assert.equal(dir.costUsd, 1.5);
  assert.equal(dir.tokens.total, 10);
  assert.equal(dir.contextUsed, 5);
  assert.equal(dir.contextSize, 100);
  // usage objet snake_case (shape API)
  const sn = normalizeAcpUsageUpdate({ usage: { input_tokens: 7, output_tokens: 8, cache_write_tokens: 2, reasoning_tokens: 1, total_tokens: 18 } });
  assert.deepEqual(sn.tokens, { input: 7, output: 8, cacheRead: null, cacheWrite: 2, reasoning: 1, total: 18 });
  // variantes de noms de contexte
  assert.equal(normalizeAcpUsageUpdate({ context_used: 3, context_size: 99 }).contextUsed, 3);
  assert.equal(normalizeAcpUsageUpdate({ contextUsed: 4, contextSize: 98 }).contextSize, 98);
  // rejets : rien d'utilisable → null
  assert.equal(normalizeAcpUsageUpdate(null), null);
  assert.equal(normalizeAcpUsageUpdate('x'), null);
  assert.equal(normalizeAcpUsageUpdate([]), null);
  assert.equal(normalizeAcpUsageUpdate({}), null);
  assert.equal(normalizeAcpUsageUpdate({ sessionUpdate: 'usage_update' }), null);
  // valeurs invalides ignorées (jamais de NaN/négatif) ; TOUT invalide → null (rien d'utilisable)
  assert.equal(normalizeAcpUsageUpdate({ used: -1, size: 'x', cost: { amount: NaN, currency: 'USD' }, _meta: { promptTokens: -5 } }), null);
  const mixed = normalizeAcpUsageUpdate({ used: 7, size: 'x', cost: { amount: NaN, currency: 'USD' }, _meta: { promptTokens: -5, completionTokens: 12 } });
  assert.equal(mixed.contextUsed, 7, 'champ valide conservé');
  assert.equal(mixed.contextSize, null, 'champ invalide → null');
  assert.equal(mixed.costUsd, null);
  assert.equal(mixed.tokens.input, null, 'négatif → null');
  assert.equal(mixed.tokens.output, 12);
});

test('U1 unit — normalizeAcpPromptUsage : Usage par tour de la réponse session/prompt (camelCase fil + snake_case)', () => {
  assert.deepEqual(
    normalizeAcpPromptUsage({ totalTokens: 16500, inputTokens: 13000, outputTokens: 3500, cachedReadTokens: 2500, cachedWriteTokens: 100, thoughtTokens: 7 }),
    { input: 13000, output: 3500, cacheRead: 2500, cacheWrite: 100, reasoning: 7, total: 16500 },
  );
  assert.deepEqual(
    normalizeAcpPromptUsage({ total_tokens: 10, input_tokens: 6, output_tokens: 4 }),
    { input: 6, output: 4, cacheRead: null, cacheWrite: null, reasoning: null, total: 10 },
  );
  assert.equal(normalizeAcpPromptUsage(null), null);
  assert.equal(normalizeAcpPromptUsage({}), null);
  assert.equal(normalizeAcpPromptUsage({ totalTokens: 'x' }), null);
  assert.equal(normalizeAcpPromptUsage('usage'), null);
});

test('U1 unit — normalizeHeadlessExport : export.json schema v1 (usage/coût DU RUN, contexte absent)', () => {
  const exp = normalizeHeadlessExport({
    schema_version: 1,
    vibe_version: '9.9.9',
    outcome: 'finished',
    session_id: 'fake-sess-u1',
    usage: { input_tokens: 120, output_tokens: 55, cached_input_tokens: 30, total_tokens: 205 },
    cost_usd: 0.004237891234,
    steps: 2,
    started_at: '2026-01-01T00:00:00.000Z',
    ended_at: '2026-01-01T00:01:00.000Z',
    limits: {},
  });
  assert.deepEqual(exp.tokens, { input: 120, output: 55, cacheRead: 30, cacheWrite: null, reasoning: null, total: 205 });
  assert.equal(exp.costUsd, 0.004237891234, 'coût TEL QUEL (jamais arrondi)');
  assert.equal(exp.contextUsed, null, 'contexte ABSENT du schéma export v1 → null (limite documentée)');
  assert.equal(exp.contextSize, null);
  assert.equal(exp.outcome, 'finished');
  assert.equal(exp.sessionId, 'fake-sess-u1');
  // sans usage → tokens null ; sans cost_usd → null
  const noUsage = normalizeHeadlessExport({ outcome: 'finished', cost_usd: 1.5 });
  assert.equal(noUsage.tokens, null);
  assert.equal(noUsage.costUsd, 1.5);
  assert.equal(normalizeHeadlessExport({ outcome: 'finished' }).costUsd, null);
  // rejets
  assert.equal(normalizeHeadlessExport(null), null);
  assert.equal(normalizeHeadlessExport('x'), null);
  assert.equal(normalizeHeadlessExport({}), null);
  // forward-compat : champs de contexte lus s'ils apparaissent un jour
  const fwd = normalizeHeadlessExport({ outcome: 'finished', context_used: 5, context_size: 100 });
  assert.equal(fwd.contextUsed, 5);
  assert.equal(fwd.contextSize, 100);
});

test('U1 unit — entryTokens / sumEntriesTokens : tokens des entries headless (extractTokens)', () => {
  const e1 = { id: 'e1', type: 'message', role: 'assistant', text: 'ok', usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 30, total_tokens: 180 } };
  const e2 = { id: 'e2', type: 'message', role: 'assistant', text: 'ok2', tokenUsage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } };
  assert.deepEqual(entryTokens(e1), { input: 100, output: 50, cacheRead: 30, cacheWrite: 0, reasoning: 0 });
  const sum = sumEntriesTokens([e1, e2, { id: 'e3', type: 'message', text: 'sans usage' }]);
  assert.deepEqual(sum, { input: 120, output: 55, cacheRead: 30, cacheWrite: 0, reasoning: 0, total: 205 });
  assert.equal(sumEntriesTokens([]), null, 'aucune entry → null');
  assert.equal(sumEntriesTokens([{ id: 'e3', text: 'rien' }]), null, 'aucune entry avec usage → null');
  assert.equal(sumEntriesTokens(null), null);
});

test('U1 unit — diffSnapshots : delta cumulatif→run (base null ≡ 0, clamp ≥ 0, cur null → null)', () => {
  const base = { contextUsed: 100, contextSize: 128000, costUsd: 1.5, tokens: { input: 100, output: 50, cacheRead: 10, cacheWrite: null, reasoning: null, total: 160 } };
  const cur = { contextUsed: 900, contextSize: 128000, costUsd: 1.75, tokens: { input: 150, output: 80, cacheRead: 10, cacheWrite: null, reasoning: null, total: 240 } };
  const d = diffSnapshots(base, cur);
  assert.deepEqual(d.tokens, { input: 50, output: 30, cacheRead: 0, cacheWrite: null, reasoning: null, total: 80 });
  assert.equal(d.costUsd, 0.25, '1.75 - 1.5 = 0.25 (exact binaire)');
  // base null ≡ 0 (vibe-acp n'émet cost que si > 0 ; _meta toujours présent dans le schéma courant)
  const d2 = diffSnapshots(
    { costUsd: null, tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null } },
    { costUsd: 0.5, tokens: { input: 42, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 42 } },
  );
  assert.equal(d2.tokens.input, 42);
  assert.equal(d2.tokens.output, null, 'cur null → null (jamais deltayé)');
  assert.equal(d2.costUsd, 0.5);
  // clamp ≥ 0 (compteur qui redescend, ex. compaction)
  const d3 = diffSnapshots(
    { costUsd: 1.0, tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 100 } },
    { costUsd: 0.5, tokens: { input: 80, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 80 } },
  );
  assert.equal(d3.tokens.input, 0);
  assert.equal(d3.costUsd, 0);
  // cur entièrement null → delta null
  const d4 = diffSnapshots(base, { costUsd: null, tokens: {} });
  assert.equal(d4.costUsd, null);
  assert.equal(d4.tokens.input, null);
  // robustesse
  assert.deepEqual(diffSnapshots(null, null), { tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null }, costUsd: null });
});

test('U1 unit — buildUsagePayload : payload SSE imposé, nombres et ids uniquement', () => {
  const p = buildUsagePayload({
    sessionId: 'sess-u1',
    runId: 'run-u1-1',
    context: { used: 15000, size: 128000 },
    run: { tokens: { input: 12000, output: 3000, cacheRead: 2000, cacheWrite: null, reasoning: null, total: 15000 }, costUsd: 0.05 },
    ts: 1700000000000,
  });
  assert.deepEqual(p, {
    sessionId: 'sess-u1',
    runId: 'run-u1-1',
    context: { used: 15000, size: 128000 },
    run: { tokens: { input: 12000, output: 3000, cacheRead: 2000, cacheWrite: null, reasoning: null, total: 15000 }, costUsd: 0.05 },
    ts: 1700000000000,
  });
  // clés exactes (aucun champ contenu/prompt/texte)
  assert.deepEqual(Object.keys(p).sort(), ['context', 'run', 'runId', 'sessionId', 'ts']);
  assert.deepEqual(Object.keys(p.context).sort(), ['size', 'used']);
  assert.deepEqual(Object.keys(p.run).sort(), ['costUsd', 'tokens']);
  assert.deepEqual(Object.keys(p.run.tokens).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'reasoning', 'total']);
  // ts défaut = maintenant (nombre)
  const p2 = buildUsagePayload({ sessionId: 'sess-u1', runId: 'run-u1-1', context: {}, run: {} });
  assert.equal(typeof p2.ts, 'number');
  assert.equal(p2.context.used, null);
  assert.equal(p2.run.costUsd, null);
  // ids invalides → null (l'appelant skippe le broadcast)
  assert.equal(buildUsagePayload({ sessionId: 'bad id!', runId: 'run-u1-1' }), null);
  assert.equal(buildUsagePayload({ sessionId: 'sess-u1', runId: '../etc' }), null);
  assert.equal(buildUsagePayload({}), null);
  // valeurs invalides → null (jamais de NaN/négatif dans le payload)
  const p3 = buildUsagePayload({ sessionId: 'sess-u1', runId: 'run-u1-1', context: { used: -1, size: 'x' }, run: { tokens: { input: NaN }, costUsd: -2 } });
  assert.equal(p3.context.used, null);
  assert.equal(p3.context.size, null);
  assert.equal(p3.run.tokens.input, null);
  assert.equal(p3.run.costUsd, null);
});

test('U1 unit — sanitizeUsageRunRow : validation schéma (ids, tokens tronqués, coût tel quel, status whitelisté)', () => {
  const row = sanitizeUsageRunRow({
    runId: 'run-u1-1', sessionId: 'sess-u1',
    profile: 'prof-u1', agent: 'agent-u1', model: 'mistral-large-latest', source: 'web',
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, status: 'running',
    tokensInput: 12.9, tokensOutput: 50, tokensCacheRead: 0, tokensCacheWrite: -3, tokensReasoning: 'x',
    costUsd: 0.123456789012345, contextUsed: 100.7, contextSize: 128000,
  });
  assert.equal(row.runId, 'run-u1-1');
  assert.equal(row.tokensInput, 12, 'tokens tronqués (counts entiers)');
  assert.equal(row.tokensCacheWrite, null, 'négatif → null');
  assert.equal(row.tokensReasoning, null, 'non nombre → null');
  assert.equal(row.costUsd, 0.123456789012345, 'coût TEL QUEL — jamais d\'arrondi silencieux');
  assert.equal(row.contextUsed, 100);
  assert.equal(row.status, 'running');
  // runId invalide → ligne refusée
  assert.equal(sanitizeUsageRunRow({ runId: '../etc', sessionId: 'sess-u1' }), null);
  assert.equal(sanitizeUsageRunRow({ runId: 'a b', sessionId: 'sess-u1' }), null);
  assert.equal(sanitizeUsageRunRow(null), null);
  assert.equal(sanitizeUsageRunRow('x'), null);
  // sessionId invalide → null (colonne nullable) mais ligne acceptée
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', sessionId: 'bad id!' }).sessionId, null);
  // status hors whitelist → null
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', status: 'bogus' }).status, null);
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', status: 'done' }).status, 'done');
  // meta : caractères de contrôle retirés, tronqué à 160
  const dirty = sanitizeUsageRunRow({ runId: 'run-u1-1', profile: 'a\n\x00b', model: 'x'.repeat(200) });
  assert.equal(dirty.profile, 'ab');
  assert.equal(dirty.model.length, 160);
  // timestamps invalides → null
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', startedAt: 'not-a-date' }).startedAt, null);
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', startedAt: '2026-01-01T00:00:00.000Z' }).startedAt, '2026-01-01T00:00:00.000Z');
  // coût invalide → null
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', costUsd: -1 }).costUsd, null);
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', costUsd: NaN }).costUsd, null);
  assert.equal(sanitizeUsageRunRow({ runId: 'run-u1-1', costUsd: Infinity }).costUsd, null);
});

test('U1 unit — usageDbOf : handle db du store ou null', () => {
  assert.equal(usageDbOf(null), null);
  assert.equal(usageDbOf({}), null);
  assert.equal(usageDbOf({ db: null }), null);
  const fake = { prepare() {} };
  assert.equal(usageDbOf({ db: fake }), fake);
  assert.equal(usageDbOf({ db: { prepare: 'no' } }), null);
});

test('U1 unit — table usage_runs : création à la demande, colonnes imposées, CRUD paramétré, purge 400 j, injection refusée', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-u1-unit-')));
  try {
    const dataDir = path.join(base, 'data');
    const db = openStateDb(dataDir);
    try {
      // création à la demande + idempotente
      assert.equal(ensureUsageTable(db), true);
      assert.equal(ensureUsageTable(db), true, '2e appel idempotent');
      assert.throws(() => ensureUsageTable(null), /handle db invalide/);
      // colonnes imposées (PRAGMA table_info)
      const cols = db.prepare('PRAGMA table_info(usage_runs)').all().map((r) => r.name);
      assert.deepEqual(cols, USAGE_COLUMNS);
      // index présents
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='usage_runs'").all().map((r) => r.name);
      assert.ok(idx.includes('usage_runs_session') && idx.includes('usage_runs_started'), 'index session + started_at : ' + JSON.stringify(idx));

      // dates RELATIVES (la purge 400 j ne doit jamais toucher les lignes récentes du test)
      const now = Date.now();
      const iso = (msAgo) => new Date(now - msAgo).toISOString();
      // insert puis update (ON CONFLICT run_id)
      assert.equal(upsertUsageRun(db, {
        runId: 'run-u1-1', sessionId: 'sess-u1', profile: 'prof-u1', agent: 'agent-u1', model: 'm-u1', source: 'web',
        startedAt: iso(3 * 3600e3), status: 'running',
      }), true);
      let row = getUsageRun(db, 'run-u1-1');
      assert.equal(row.status, 'running');
      assert.equal(row.tokensInput, null);
      assert.equal(upsertUsageRun(db, {
        runId: 'run-u1-1', sessionId: 'sess-u1', profile: 'prof-u1', agent: 'agent-u1', model: 'm-u1', source: 'web',
        startedAt: iso(3 * 3600e3), finishedAt: iso(2 * 3600e3), status: 'done',
        tokensInput: 120, tokensOutput: 55, tokensCacheRead: 30, tokensCacheWrite: 0, tokensReasoning: 0,
        costUsd: 0.004237891234, contextUsed: null, contextSize: null,
      }), true);
      row = getUsageRun(db, 'run-u1-1');
      assert.equal(row.status, 'done');
      assert.equal(row.finishedAt, iso(2 * 3600e3));
      assert.equal(row.tokensInput, 120);
      assert.equal(row.tokensOutput, 55);
      assert.equal(row.tokensCacheRead, 30);
      assert.equal(row.costUsd, 0.004237891234, 'coût relu TEL QUEL (REAL, jamais arrondi)');
      assert.equal(row.contextUsed, null);
      assert.equal(row.profile, 'prof-u1');
      assert.equal(row.source, 'web');
      // runId invalide → refusé (false), aucune écriture
      assert.equal(upsertUsageRun(db, { runId: 'bad id!', sessionId: 'sess-u1' }), false);
      assert.equal(getUsageRun(db, 'bad id!'), null);
      assert.equal(getUsageRun(db, 'run-inexistant'), null);

      // list : ordre récent d'abord, limite, filtre session
      upsertUsageRun(db, { runId: 'run-u1-2', sessionId: 'sess-u1', startedAt: iso(2 * 3600e3), status: 'done' });
      upsertUsageRun(db, { runId: 'run-u1-3', sessionId: 'sess-u2', startedAt: iso(3600e3), status: 'error' });
      const all = listUsageRuns(db);
      assert.deepEqual(all.map((r) => r.runId), ['run-u1-3', 'run-u1-2', 'run-u1-1']);
      assert.deepEqual(listUsageRuns(db, { sessionId: 'sess-u1' }).map((r) => r.runId), ['run-u1-2', 'run-u1-1']);
      assert.equal(listUsageRuns(db, { limit: 2 }).length, 2);
      assert.equal(listUsageRuns(db, { limit: 99999 }).length, 3, 'limit plafonné à 500');
      assert.equal(listUsageRuns(db, { sessionId: 'bad id!' }).length, 3, 'sessionId invalide → sans filtre');

      // injection SQL via une valeur → stockée comme TEXTE (paramétré), table intacte
      const evil = "x'); DROP TABLE usage_runs;--";
      upsertUsageRun(db, { runId: 'run-u1-evil', sessionId: 'sess-u1', profile: evil, startedAt: iso(1800e3), status: 'done' });
      assert.equal(getUsageRun(db, 'run-u1-evil').profile, evil);
      assert.equal(db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='usage_runs'").get().c, 1, 'table toujours là');
      assert.equal(listUsageRuns(db).length, 4);

      // purge rétention : > 400 jours supprimé, récent conservé, started_at NULL jamais purgé
      const old = iso(401 * 86_400_000);
      upsertUsageRun(db, { runId: 'run-u1-old', sessionId: 'sess-u1', startedAt: old, status: 'done' });
      upsertUsageRun(db, { runId: 'run-u1-null', sessionId: 'sess-u1', startedAt: null, status: 'running' });
      const removed = purgeUsageRuns(db, { days: 400 });
      assert.equal(removed, 1, 'une seule ligne de plus de 400 j');
      assert.equal(getUsageRun(db, 'run-u1-old'), null);
      assert.ok(getUsageRun(db, 'run-u1-null'), 'started_at NULL jamais purgé');
      assert.ok(getUsageRun(db, 'run-u1-3'), 'récent conservé');
      assert.equal(purgeUsageRuns(db, { days: 400 }), 0, '2e purge : rien à supprimer');
      assert.equal(purgeUsageRuns(db, { days: 0 }), 0, 'days invalide → défaut 400, rien de récent ne part');
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* ==================== Partie 2 — intégration ACP (vrai pont + faux vibe-acp + vrai hub SSE) ==================== */

// Faux binaire vibe-acp : --version OK ; boucle JSON-RPC stdio. Émet des usage_update au
// SCHÉMA COURANT (used/size/cost{_meta}) : baseline à session/new (sans cost/_meta), puis 2
// updates pendant session/prompt, puis réponse prompt avec usage par tour (camelCase fil).
function writeAcpStub(base, logFile) {
  const stub = path.join(base, 'fake-vibe-acp-u1');
  fs.writeFileSync(
    stub,
    [
      '#!/usr/bin/node',
      'const fs = require("node:fs");',
      'const readline = require("node:readline");',
      `const LOG = ${JSON.stringify(logFile)};`,
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-u1-stub 1.0\\n"); process.exit(0); }',
      'const log = (o) => { try { fs.appendFileSync(LOG, JSON.stringify(o) + "\\n"); } catch {} };',
      'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("close", () => process.exit(0));',
      'const SESS = "acp-sess-u1";',
      'const upd = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: u } });',
      // baseline au démarrage du run : contexte seul, PAS de cost ni _meta (cumul = 0)
      'const baseline = () => upd({ sessionUpdate: "usage_update", used: 100, size: 128000 });',
      'const usage2 = () => upd({ sessionUpdate: "usage_update", used: 15000, size: 128000, cost: { amount: 0.05, currency: "USD" }, _meta: { steps: 2, promptTokens: 12000, completionTokens: 3000, cachedTokens: 2000, totalTokens: 15000 } });',
      'const usage3 = () => upd({ sessionUpdate: "usage_update", used: 16000, size: 128000, cost: { amount: 0.07, currency: "USD" }, _meta: { steps: 3, promptTokens: 13000, completionTokens: 3500, cachedTokens: 2500, totalTokens: 16500 } });',
      'const chunk = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } } });',
      'rl.on("line", (line) => {',
      '  let msg; try { msg = JSON.parse(line); } catch { return; }',
      '  if (msg.id === undefined) return; // notification entrante : ignorée',
      '  log({ method: msg.method, params: msg.params });',
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
      '  switch (msg.method) {',
      '    case "initialize": reply({ protocolVersion: 1 }); break;',
      '    case "session/new": reply({ sessionId: SESS }); baseline(); break;',
      '    case "session/load": case "session/resume": reply({}); baseline(); break;',
      '    case "session/close": reply({}); break;',
      '    case "session/set_mode": case "session/set_config_option": reply({}); break;',
      '    case "session/prompt": {',
      '      chunk("réponse u1");',
      '      usage2();',
      '      usage3();',
      // Usage PAR TOUR ( = par run) dans la réponse prompt, alias camelCase sur le fil
      '      reply({ stopReason: "end_turn", usage: { totalTokens: 16500, inputTokens: 13000, outputTokens: 3500, cachedReadTokens: 2500 } });',
      '      break;',
      '    }',
      '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });',
      '  }',
      '});',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  return stub;
}

// Vrai hub SSE derrière un vrai serveur http (GET /stream?id=<sessionId> → hub.add) +
// client SSE de test (text/event-stream) qui collecte les events { event, data }.
async function startSseHubServer(t, hub) {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/stream') {
      hub.add(u.searchParams.get('id') || '', res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listen(srv);
  t.after(() => { try { srv.close(); } catch { /* ignore */ } });
  return port;
}

function openSseClient(port, sessionId) {
  const events = [];
  const waiters = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/stream?id=' + encodeURIComponent(sessionId) }, (res) => {
    let buf = '';
    res.on('data', (c) => {
      buf += c.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = 'message';
        let data = '';
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { /* heartbeat ": ping" */ }
        const ev = { event, data: parsed };
        events.push(ev);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].event === ev.event) { waiters[i].resolve(ev); waiters.splice(i, 1); }
        }
      }
    });
  });
  return {
    events,
    req,
    waitForEvent(event, ms = 15000) {
      const already = events.find((e) => e.event === event);
      if (already) return Promise.resolve(already);
      return withTimeout(new Promise((resolve) => { waiters.push({ event, resolve }); }), ms, 'SSE event ' + event);
    },
    close() { try { req.destroy(); } catch { /* ignore */ } },
  };
}

function mkAcpU1(t, base, tag, sessionFields) {
  const home = path.join(base, 'home-' + tag);
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data-' + tag);
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  const stubLog = path.join(base, 'acp-' + tag + '.log');
  const stub = writeAcpStub(base, stubLog);
  const vibeStub = path.join(base, 'fake-vibe-' + tag);
  fs.writeFileSync(vibeStub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9-u1\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  const logger = silentLogger();
  const hub = createSseHub(logger);
  t.after(() => { try { hub.closeAll(); } catch { /* ignore */ } });
  const audits = [];
  const audit = (ip, action, target, detail) => audits.push({ action, target, detail });
  const config = {
    acpBin: stub, vibeBin: vibeStub, allowedDirs: [homeReal], homeDir: homeReal,
    dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 60,
    defaultApproval: 'smart-approve', vibeMode: 'acp',
  };
  let resolveDone = null;
  const bridge = createAcpBridge({
    config, store, logger, sse: hub, audit,
    emit: (s, state) => { if (resolveDone) resolveDone({ state }); },
  });
  const sid = 'sess-u1-' + tag;
  store.insertSession({
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'u1 ' + tag, kind: 'vibe', workdir: homeReal, entries: [], ...sessionFields,
  });
  return {
    db, store, logger, hub, sid, stubLog, audits,
    async run(text, opts = {}) {
      resolveDone = null;
      const p = new Promise((r) => { resolveDone = r; });
      const session = store.getSession(sid);
      const runId = bridge.startRun(session, text, opts);
      assert.ok(runId, 'run lancé');
      const { state } = await withTimeout(p, 30000, 'run ACP ' + tag);
      return { runId, state };
    },
  };
}

test('U1 ACP — usage_update (schéma courant) → table usage_runs remplie (colonnes imposées, delta du run, coût tel quel) + events SSE usage reçus par un client SSE (payload nombres/ids, avant status)', async (t) => {
  const base = tmpBase(t, 'vcw-u1-acp-');
  const h = mkAcpU1(t, base, 'main', { profile: 'prof-u1', agent: 'agent-u1', model: 'model-u1' });
  const port = await startSseHubServer(t, h.hub);
  const client = openSseClient(port, h.sid);
  t.after(() => client.close());
  await client.waitForEvent('hello');

  const { runId, state } = await h.run('bonjour u1');
  assert.equal(state, 'done', 'run terminé normalement');
  await client.waitForEvent('status');
  await sleep(150); // laisse arriver les derniers events

  // --- table usage_runs : ligne du run, colonnes imposées ---
  const row = getUsageRun(h.db, runId);
  assert.ok(row, 'ligne usage_runs présente pour le run');
  assert.equal(row.runId, runId);
  assert.equal(row.sessionId, h.sid);
  assert.equal(row.profile, 'prof-u1', 'profile figé au démarrage');
  assert.equal(row.agent, 'agent-u1');
  assert.equal(row.model, 'model-u1');
  assert.equal(row.source, 'web', 'source = VCW_RUN_SOURCE (session web)');
  assert.equal(row.status, 'done');
  assert.ok(row.startedAt && !Number.isNaN(Date.parse(row.startedAt)), 'started_at ISO');
  assert.ok(row.finishedAt && !Number.isNaN(Date.parse(row.finishedAt)), 'finished_at ISO renseigné à la fin');
  // tokens = Usage PAR TOUR de la réponse prompt (delta exact du run), pas le cumul session
  assert.equal(row.tokensInput, 13000);
  assert.equal(row.tokensOutput, 3500);
  assert.equal(row.tokensCacheRead, 2500);
  assert.equal(row.tokensCacheWrite, null);
  assert.equal(row.tokensReasoning, null);
  // coût = delta du cumul session (baseline sans cost ≡ 0 → 0.07) : TEL QUEL
  assert.equal(row.costUsd, 0.07);
  // contexte = dernier état courant lu tel quel
  assert.equal(row.contextUsed, 16000);
  assert.equal(row.contextSize, 128000);
  // une seule ligne pour ce run (PK run_id, upsert)
  assert.equal(h.db.prepare('SELECT count(*) AS c FROM usage_runs WHERE run_id = ?').get(runId).c, 1);

  // --- events SSE 'usage' reçus par le client SSE de test ---
  const usageEvents = client.events.filter((e) => e.event === 'usage');
  assert.ok(usageEvents.length >= 4, 'au moins 4 events usage (baseline + 2 updates + final) : ' + usageEvents.length);
  for (const ev of usageEvents) {
    const p = ev.data;
    assert.ok(p && typeof p === 'object', 'payload JSON objet');
    assert.deepEqual(Object.keys(p).sort(), ['context', 'run', 'runId', 'sessionId', 'ts'], 'clés imposées uniquement (aucun contenu)');
    assert.equal(p.sessionId, h.sid);
    assert.equal(p.runId, runId);
    assert.deepEqual(Object.keys(p.context).sort(), ['size', 'used']);
    assert.deepEqual(Object.keys(p.run).sort(), ['costUsd', 'tokens']);
    assert.deepEqual(Object.keys(p.run.tokens).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'reasoning', 'total']);
    assert.equal(typeof p.ts, 'number');
    // nombres et ids uniquement : aucune valeur chaîne hors ids
    const walk = (o) => {
      for (const [k, v] of Object.entries(o)) {
        if (v === null) continue;
        if (typeof v === 'object') { walk(v); continue; }
        if (k === 'sessionId' || k === 'runId') { assert.equal(typeof v, 'string'); continue; }
        assert.equal(typeof v, 'number', 'champ ' + k + ' = nombre (ou null), jamais de contenu : ' + JSON.stringify(v));
      }
    };
    walk(p);
  }
  // premier event = baseline : delta nul, contexte courant présent
  const first = usageEvents[0].data;
  assert.equal(first.context.used, 100);
  assert.equal(first.context.size, 128000);
  assert.equal(first.run.costUsd, null, 'baseline sans cost → null');
  // dernier event usage = final : tokens du run + coût delta + contexte final
  const last = usageEvents[usageEvents.length - 1].data;
  assert.equal(last.run.tokens.input, 13000);
  assert.equal(last.run.tokens.output, 3500);
  assert.equal(last.run.tokens.cacheRead, 2500);
  assert.equal(last.run.costUsd, 0.07);
  assert.equal(last.context.used, 16000);
  assert.equal(last.context.size, 128000);
  // ordering : le dernier 'usage' précède le 'status' final
  const idxLastUsage = client.events.map((e) => e.event).lastIndexOf('usage');
  const idxStatus = client.events.map((e) => e.event).lastIndexOf('status');
  assert.ok(idxLastUsage > -1 && idxStatus > -1 && idxLastUsage < idxStatus, 'usage final broadcasté AVANT status');
  // le status final est bien done
  const statusEv = client.events.filter((e) => e.event === 'status').pop();
  assert.equal(statusEv.data.state, 'done');
  // aucun warn usage (écritures OK)
  assert.equal(h.logger.warns.filter((w) => /usage/.test(w)).length, 0, 'aucun warn usage : ' + JSON.stringify(h.logger.warns));
});

test('U1 ACP — source VCW_RUN_SOURCE remplie depuis la session (gateway) + run resumée (session/load)', async (t) => {
  const base = tmpBase(t, 'vcw-u1-acp-gw-');
  const h = mkAcpU1(t, base, 'gw', { gateway: 'telegram' });
  const r1 = await h.run('run gateway u1');
  assert.equal(r1.state, 'done');
  const row1 = getUsageRun(h.db, r1.runId);
  assert.ok(row1);
  assert.equal(row1.source, 'gateway:telegram', 'source = VCW_RUN_SOURCE gateway (room absente → sans chatId)');
  assert.equal(row1.status, 'done');
  assert.equal(row1.costUsd, 0.07);
  // 2e run sur la MÊME session → session/load (resume) : baseline reprise, delta recalculé
  const r2 = await h.run('run resumée u1');
  assert.equal(r2.state, 'done');
  const row2 = getUsageRun(h.db, r2.runId);
  assert.ok(row2, 'ligne du 2e run');
  assert.equal(row2.runId, r2.runId);
  assert.notEqual(row2.runId, row1.runId, 'deux runs = deux lignes (PK run_id)');
  assert.equal(row2.status, 'done');
  assert.equal(row2.tokensInput, 13000, 'usage par tour de la réponse prompt (run resumée compris)');
  assert.equal(h.db.prepare('SELECT count(*) AS c FROM usage_runs WHERE session_id = ?').get(h.sid).c, 2);
});

/* ==================== Partie 3 — intégration headless (vrai pont + faux vibe + export.json) ==================== */

// Faux binaire vibe headless : --version/--help OK ; émet 2 entries NDJSON portant de l'usage
// (snake_case puis camelCase) ; écrit export.json dans --output-dir (sauf si noExport).
function writeVibeStubU1(base, tag, { noExport = false } = {}) {
  const bin = path.join(base, 'fake-vibe-u1-' + tag);
  fs.writeFileSync(
    bin,
    [
      '#!/usr/bin/node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const args = process.argv.slice(2);',
      'if (args.includes("--version")) { process.stdout.write("vibe-stub 9.9.9-u1\\n"); process.exit(0); }',
      'if (args.includes("--help")) { process.stdout.write("Usage: vibe\\n  --max-price <P>\\n  --max-tokens <N>\\n  --enabled-tools <G>\\n"); process.exit(0); }',
      'const od = args.indexOf("--output-dir");',
      'const outDir = od >= 0 ? args[od + 1] : null;',
      'const e1 = { id: "e1", sessionId: "fake-sess-u1", type: "message", role: "assistant", text: "ok u1", usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 30, total_tokens: 180 } };',
      'const e2 = { id: "e2", sessionId: "fake-sess-u1", type: "message", role: "assistant", text: "ok2 u1", tokenUsage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } };',
      'process.stdout.write(JSON.stringify(e1) + "\\n");',
      'process.stdout.write(JSON.stringify(e2) + "\\n");',
      noExport ? '// variante noExport : pas de fichier export.json' : [
        'if (outDir) {',
        '  fs.mkdirSync(outDir, { recursive: true });',
        '  fs.writeFileSync(path.join(outDir, "export.json"), JSON.stringify({',
        '    schema_version: 1, vibe_version: "9.9.9-u1", outcome: "finished", session_id: "fake-sess-u1",',
        '    usage: { input_tokens: 120, output_tokens: 55, cached_input_tokens: 30, total_tokens: 205 },',
        '    cost_usd: 0.004237891234, steps: 2,',
        '    started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:01:00.000Z", limits: {},',
        '  }));',
        '}',
      ].join('\n'),
      'process.exit(0);',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  return bin;
}

function mkHeadlessU1(t, base, tag, { noExport = false, sessionFields = {} } = {}) {
  const home = path.join(base, 'home-' + tag);
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data-' + tag);
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  const stub = writeVibeStubU1(base, tag, { noExport });
  const logger = silentLogger();
  const events = [];
  const sse = { broadcast(sid, ev, payload) { events.push({ sid, ev, payload }); } };
  const config = {
    acpBin: stub, vibeBin: stub, allowedDirs: [homeReal], homeDir: homeReal,
    dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 30,
    defaultApproval: 'smart-approve', vibeMode: 'headless',
  };
  const bridge = createVibeBridge({ config, store, logger, sse, audit: null });
  const sid = 'sess-u1-h-' + tag;
  store.insertSession({
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'u1 headless ' + tag, kind: 'vibe', workdir: homeReal, entries: [], model: 'model-u1', ...sessionFields,
  });
  return {
    db, store, logger, events, sid,
    async run(text, opts = {}) {
      let done;
      const doneP = new Promise((res) => { done = res; });
      bridge.onRunFinished((s, st) => done(st));
      const session = store.getSession(sid);
      const runId = await bridge.startRun(session, text, opts);
      assert.ok(runId, 'run lancé');
      const state = await withTimeout(doneP, 20000, 'run headless ' + tag);
      return { runId, state };
    },
  };
}

test('U1 headless — entries NDJSON (usage) + export.json → usage_runs : tokens des entries, coût tel quel, contexte NULL (limite schema v1) + events SSE usage', async (t) => {
  const base = tmpBase(t, 'vcw-u1-head-');
  const h = mkHeadlessU1(t, base, 'main');
  const { runId, state } = await h.run('bonjour u1 headless');
  assert.equal(state, 'done');

  const row = getUsageRun(h.db, runId);
  assert.ok(row, 'ligne usage_runs présente');
  assert.equal(row.runId, runId);
  assert.equal(row.sessionId, h.sid);
  assert.equal(row.model, 'model-u1', 'model figé au démarrage');
  assert.equal(row.source, 'web');
  assert.equal(row.status, 'done');
  assert.ok(row.startedAt && row.finishedAt, 'timestamps renseignés');
  // tokens = SOMME des entries du run (extractTokens) : 100+20 input, 50+5 output, 30 cacheRead
  assert.equal(row.tokensInput, 120);
  assert.equal(row.tokensOutput, 55);
  assert.equal(row.tokensCacheRead, 30);
  assert.equal(row.tokensCacheWrite, 0);
  assert.equal(row.tokensReasoning, 0);
  // coût depuis export.json cost_usd — TEL QUEL, jamais arrondi
  assert.equal(row.costUsd, 0.004237891234);
  // contexte ABSENT du schéma export v1 → NULL (limite documentée)
  assert.equal(row.contextUsed, null);
  assert.equal(row.contextSize, null);

  // events SSE 'usage' : live (1 par entry portant de l'usage) + final
  const usageEvents = h.events.filter((e) => e.ev === 'usage');
  assert.ok(usageEvents.length >= 3, 'au moins 3 events usage (2 live + final) : ' + usageEvents.length);
  for (const e of usageEvents) {
    assert.equal(e.sid, h.sid);
    const p = e.payload;
    assert.deepEqual(Object.keys(p).sort(), ['context', 'run', 'runId', 'sessionId', 'ts']);
    assert.equal(p.sessionId, h.sid);
    assert.equal(p.runId, runId);
  }
  // live : contexte null (indisponible headless), coût null (lu dans export.json à la fin)
  const live = usageEvents[0].payload;
  assert.equal(live.context.used, null);
  assert.equal(live.context.size, null);
  assert.equal(live.run.costUsd, null);
  assert.equal(live.run.tokens.input, 100, 'cumul live après la 1re entry');
  // final : tokens cumulés + coût de l\'export
  const fin = usageEvents[usageEvents.length - 1].payload;
  assert.equal(fin.run.tokens.input, 120);
  assert.equal(fin.run.tokens.output, 55);
  assert.equal(fin.run.costUsd, 0.004237891234);
  assert.equal(fin.context.used, null);
  // status final done broadcasté après le usage final
  const idxLastUsage = h.events.map((e) => e.ev).lastIndexOf('usage');
  const idxStatus = h.events.map((e) => e.ev).lastIndexOf('status');
  assert.ok(idxLastUsage < idxStatus, 'usage final AVANT status');
  assert.equal(h.events.filter((e) => e.ev === 'status').pop().payload.state, 'done');
  assert.equal(h.logger.warns.filter((w) => /usage/.test(w)).length, 0, 'aucun warn usage : ' + JSON.stringify(h.logger.warns));
});

test('U1 headless — sans export.json : run done, coût NULL, tokens depuis les entries (best-effort)', async (t) => {
  const base = tmpBase(t, 'vcw-u1-head-noexp-');
  const h = mkHeadlessU1(t, base, 'noexp', { noExport: true });
  const { runId, state } = await h.run('bonjour u1 sans export');
  assert.equal(state, 'done', 'run terminé malgré l\'absence d\'export.json');
  const row = getUsageRun(h.db, runId);
  assert.ok(row);
  assert.equal(row.status, 'done');
  assert.equal(row.costUsd, null, 'pas d\'export.json → coût inconnu (null), jamais 0 inventé');
  assert.equal(row.tokensInput, 120, 'tokens depuis les entries');
  assert.equal(row.tokensOutput, 55);
  assert.equal(row.contextUsed, null);
  assert.equal(h.logger.warns.filter((w) => /usage/.test(w)).length, 0);
});

/* ==================== Partie 4 — best-effort : erreur d'écriture usage → le run continue ==================== */

test('U1 best-effort — store.db empoisonné (prepare jette) : run ACP continue (done), warn sans contenu, aucune table créée', async (t) => {
  const base = tmpBase(t, 'vcw-u1-besteffort-acp-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  const sid = 'sess-u1-poison';
  store.insertSession({
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'u1 poison', kind: 'vibe', workdir: homeReal, entries: [],
  });
  // store réel pour les sessions, handle db USAGE empoisonné (seules les écritures usage échouent)
  const poisonedStore = { ...store, db: { prepare() { throw new Error('db usage indisponible (simulé)'); } } };
  const stub = writeAcpStub(base, path.join(base, 'acp-poison.log'));
  const vibeStub = path.join(base, 'fake-vibe-poison');
  fs.writeFileSync(vibeStub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9-u1\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  const logger = silentLogger();
  const hub = createSseHub(logger);
  t.after(() => { try { hub.closeAll(); } catch { /* ignore */ } });
  const config = {
    acpBin: stub, vibeBin: vibeStub, allowedDirs: [homeReal], homeDir: homeReal,
    dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 60,
    defaultApproval: 'smart-approve', vibeMode: 'acp',
  };
  let resolveDone = null;
  const bridge = createAcpBridge({
    config, store: poisonedStore, logger, sse: hub, audit: null,
    emit: (s, state) => { if (resolveDone) resolveDone({ state }); },
  });
  const p = new Promise((r) => { resolveDone = r; });
  const session = store.getSession(sid);
  const runId = bridge.startRun(session, 'bonjour u1 best-effort', {});
  assert.ok(runId);
  const { state } = await withTimeout(p, 30000, 'run ACP best-effort');
  assert.equal(state, 'done', 'LE RUN CONTINUE malgré l\'échec d\'écriture usage (best-effort)');
  const usageWarns = logger.warns.filter((w) => /usage .*échoué/.test(w));
  assert.ok(usageWarns.length >= 1, 'warn usage sans contenu : ' + JSON.stringify(logger.warns));
  for (const w of usageWarns) {
    assert.ok(!/bonjour u1 best-effort/.test(w), 'jamais de contenu de message dans le warn');
  }
  // aucune table usage_runs créée sur la vraie base (l'écriture a échoué avant tout SQL)
  const tbl = db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='usage_runs'").get();
  assert.equal(tbl.c, 0, 'table usage_runs absente (écriture usage en échec, run inchangé)');
  // le run a vécu sa vie normale : entries persistées via le vrai store
  assert.ok(store.getEntries(sid).length >= 1, 'entries du run persistées normalement');
});

test('U1 best-effort — store.db empoisonné : run HEADLESS continue (done), warn, pas de table', async (t) => {
  const base = tmpBase(t, 'vcw-u1-besteffort-head-');
  const h = mkHeadlessU1(t, base, 'poison');
  const poisonedStore = { ...h.store, db: { prepare() { throw new Error('db usage indisponible (simulé)'); } } };
  const logger = silentLogger();
  const events = [];
  const sse = { broadcast(sid, ev, payload) { events.push({ sid, ev, payload }); } };
  const homeReal = fs.realpathSync(path.join(base, 'home-poison'));
  const dataDir = path.join(base, 'data-poison');
  const stub = writeVibeStubU1(base, 'poison');
  const cfg = {
    acpBin: stub, vibeBin: stub, allowedDirs: [homeReal], homeDir: homeReal,
    dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 30,
    defaultApproval: 'smart-approve', vibeMode: 'headless',
  };
  const bridge = createVibeBridge({ config: cfg, store: poisonedStore, logger, sse, audit: null });
  let done;
  const doneP = new Promise((res) => { done = res; });
  bridge.onRunFinished((s, st) => done(st));
  const session = h.store.getSession(h.sid);
  const runId = await bridge.startRun(session, 'bonjour u1 best-effort headless', {});
  assert.ok(runId);
  const state = await withTimeout(doneP, 20000, 'run headless best-effort');
  assert.equal(state, 'done', 'LE RUN HEADLESS CONTINUE malgré l\'échec d\'écriture usage');
  assert.ok(logger.warns.filter((w) => /usage .*échoué/.test(w)).length >= 1, 'warn usage : ' + JSON.stringify(logger.warns));
  const t2 = h.db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='usage_runs'").get();
  assert.equal(t2.c, 0, 'table usage_runs absente');
  assert.ok(events.some((e) => e.ev === 'status' && e.payload.state === 'done'), 'status done broadcasté');
});
