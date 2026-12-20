// tests/feat-usage-api.test.js — CONTRACT-USAGE.md bloc U2 : API d'agrégation usage.
//
// Partie 1 (unitaire, pur) : helpers de src/core/analytics.js (usageWindow, usageRunTokens,
//   usageRunRowToApi, summarizeUsageRuns — ventilations profile/agent/model, série par jour UTC,
//   coût sommé tel quel, clés NULL → « inconnus », cas limites days/group) + validateurs de
//   paramètres de src/features/analytics.js (parseUsageQuery, parseUsageRunsQuery, parseIntParam)
//   + préfiltre SQL listUsageRowsForWindow sur base temporaire RÉELLE (openStateDb + helpers U1
//   ensureUsageTable/upsertUsageRun) : conservateur (ne perd aucune ligne de la fenêtre).
// Partie 2 (intégration HTTP) : boot du vrai serveur en process fils (port aléatoire
//   17000–17499 avec retry, style tests/fix-audit.test.js), sessions créées via le vrai chemin
//   POST /api/sessions/import, fixtures usage_runs insérées via les helpers U1 sur le state.db
//   du serveur (WAL, process concurrent) → routes 200 avec les formes imposées, 400 paramètres
//   invalides, 404 session inconnue, 401 sans auth, rétrocompat /api/analytics/summary et
//   /api/analytics/sessions/:id inchangées.
// Hermétique : TMPDIR isolé (fs.mkdtempSync), faux binaire vibe, token de test, processus fils
// tué en after. Lancer :
//   env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-usage-api.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TOKEN_BUCKETS,
  MAX_DAYS,
  dayKey,
  USAGE_TOKEN_KEYS,
  USAGE_GROUPS,
  USAGE_UNKNOWN_KEY,
  emptyUsageTokens,
  usageRunTokens,
  usageWindow,
  summarizeUsageRuns,
  usageRunRowToApi,
} from '../src/core/analytics.js';
import {
  parseIntParam,
  parseUsageQuery,
  parseUsageRunsQuery,
  listUsageRowsForWindow,
} from '../src/features/analytics.js';
import { ensureUsageTable, upsertUsageRun, listUsageRuns } from '../src/core/usage.js';
import { openStateDb } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-20T15:00:00.000Z'); // jeudi, milieu de journée UTC
const iso = (ms) => new Date(ms).toISOString();
const near = (a, b, eps = 1e-12) => Math.abs(a - b) < eps;

/* ==================== Partie 1 — unitaire (pur) ==================== */

test('U2 unit — usageWindow : clamp days 1..90 (défaut 7) et clés UTC bornantes', () => {
  assert.deepEqual(usageWindow(3, NOW), { days: 3, firstKey: '2026-12-18', todayKey: '2026-12-20' });
  assert.deepEqual(usageWindow(1, NOW), { days: 1, firstKey: '2026-12-20', todayKey: '2026-12-20' });
  assert.equal(usageWindow(undefined, NOW).days, 7); // défaut
  assert.equal(usageWindow(0, NOW).days, 1); // clamp bas
  assert.equal(usageWindow(-5, NOW).days, 1);
  assert.equal(usageWindow(200, NOW).days, MAX_DAYS); // clamp haut (90)
  assert.equal(usageWindow(2.5, NOW).days, 7); // non entier → défaut
  assert.equal(usageWindow(7, NOW).firstKey, '2026-12-14');
  // now accepté en ms / Date / chaîne
  assert.equal(usageWindow(2, new Date(NOW)).todayKey, '2026-12-20');
  assert.equal(usageWindow(2, '2026-12-20T15:00:00.000Z').todayKey, '2026-12-20');
  // fenêtre qui chevauche un changement de mois
  assert.deepEqual(usageWindow(3, Date.parse('2026-03-01T12:00:00.000Z')), { days: 3, firstKey: '2026-02-27', todayKey: '2026-03-01' });
});

test('U2 unit — usageRunTokens : buckets null = inconnu, total = somme des connus (null si tous inconnus)', () => {
  // camelCase (helpers U1)
  assert.deepEqual(
    usageRunTokens({ tokensInput: 100, tokensOutput: 50, tokensCacheRead: 10, tokensCacheWrite: 5, tokensReasoning: 2 }),
    { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 167 }
  );
  // snake_case (SELECT SQL)
  assert.deepEqual(
    usageRunTokens({ tokens_input: 7, tokens_output: 3 }),
    { input: 7, output: 3, cacheRead: null, cacheWrite: null, reasoning: null, total: 10 }
  );
  // tous inconnus → total null (pas 0 : « inconnu » ≠ « zéro »)
  assert.deepEqual(usageRunTokens({}), { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null });
  assert.deepEqual(usageRunTokens(null).total, null);
  // valeurs invalides → null (jamais de NaN/négatif dans les payloads)
  assert.deepEqual(usageRunTokens({ tokensInput: -5, tokensOutput: NaN, tokensCacheRead: 'x' }), {
    input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null,
  });
  assert.deepEqual(Object.keys(usageRunTokens({})).sort(), [...USAGE_TOKEN_KEYS].sort());
});

test('U2 unit — usageRunRowToApi : forme imposée exacte de /api/analytics/usage/runs', () => {
  const api = usageRunRowToApi({
    runId: 'run-1', sessionId: 's1', profile: 'p1', agent: 'a1', model: 'm1', source: 'web',
    startedAt: '2026-12-20T10:00:00.000Z', finishedAt: '2026-12-20T10:05:00.000Z', status: 'done',
    tokensInput: 100, tokensOutput: 50, tokensCacheRead: 10, tokensCacheWrite: null, tokensReasoning: 5,
    costUsd: 0.1, contextUsed: 1000, contextSize: 128000,
  });
  assert.deepEqual(Object.keys(api).sort(), [
    'agent', 'context', 'costUsd', 'finished_at', 'model', 'profile', 'run_id', 'source', 'started_at', 'status', 'tokens',
  ]);
  assert.equal(api.run_id, 'run-1');
  assert.equal(api.started_at, '2026-12-20T10:00:00.000Z');
  assert.equal(api.finished_at, '2026-12-20T10:05:00.000Z');
  assert.equal(api.status, 'done');
  assert.equal(api.profile, 'p1');
  assert.equal(api.source, 'web');
  assert.deepEqual(api.tokens, { input: 100, output: 50, cacheRead: 10, cacheWrite: null, reasoning: 5, total: 165 });
  assert.equal(api.costUsd, 0.1);
  assert.deepEqual(api.context, { used: 1000, size: 128000 });
  assert.deepEqual(Object.keys(api.context).sort(), ['size', 'used']);
  // ligne snake_case + valeurs NULL préservées (inconnu)
  const nul = usageRunRowToApi({ run_id: 'run-2', started_at: null, status: 'running', cost_usd: null, context_used: null });
  assert.equal(nul.run_id, 'run-2');
  assert.equal(nul.started_at, null);
  assert.equal(nul.finished_at, null);
  assert.equal(nul.profile, null);
  assert.equal(nul.costUsd, null);
  assert.deepEqual(nul.context, { used: null, size: null });
  assert.deepEqual(nul.tokens, { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null });
  // entrée invalide → forme nulle complète (jamais de throw)
  assert.equal(usageRunRowToApi(null).run_id, null);
});

// fixtures partagées des tests d'agrégation (NOW = 2026-12-20T15:00Z, fenêtre days=3 → 18..20)
function aggFixtures() {
  return [
    { runId: 'r1', sessionId: 's1', profile: 'p1', agent: 'a1', model: 'm1', source: 'web', startedAt: '2026-12-20T10:00:00.000Z', status: 'done', tokensInput: 100, tokensOutput: 50, tokensCacheRead: 10, tokensCacheWrite: 5, tokensReasoning: 2, costUsd: 0.1, contextUsed: 1000, contextSize: 128000 },
    { runId: 'r2', sessionId: 's1', profile: 'p1', agent: 'a2', model: 'm1', source: 'web', startedAt: '2026-12-19T10:00:00.000Z', status: 'done', tokensInput: 200, tokensOutput: null, tokensCacheRead: null, tokensCacheWrite: null, tokensReasoning: null, costUsd: 0.2 },
    { runId: 'r3', sessionId: 's2', profile: null, agent: null, model: 'm2', source: 'cron:j1', startedAt: '2026-12-18T10:00:00.000Z', status: 'error', tokensInput: null, tokensOutput: null, tokensCacheRead: null, tokensCacheWrite: null, tokensReasoning: null, costUsd: null },
    { runId: 'r4', sessionId: 's2', profile: 'p2', agent: 'a1', model: 'm2', source: 'web', startedAt: '2026-12-10T10:00:00.000Z', status: 'done', tokensInput: 999, costUsd: 9 }, // hors fenêtre days=3
    { runId: 'r5', sessionId: null, profile: 'p2', agent: 'a1', model: 'm2', source: 'web', startedAt: 'garbage', status: 'done', tokensInput: 888, costUsd: 8 }, // date invalide
    { runId: 'r6', sessionId: 's3', profile: 'p2', agent: 'a1', model: 'm2', source: 'web', startedAt: null, status: 'running', tokensInput: 777, costUsd: 7 }, // started_at NULL
    { runId: 'r7', sessionId: 's3', profile: 'p2', agent: 'a1', model: 'm2', source: 'web', startedAt: '2026-12-25T10:00:00.000Z', status: 'done', tokensInput: 666, costUsd: 6 }, // futur
  ];
}

test('U2 unit — summarizeUsageRuns : série par jour UTC (zéros pré-remplis), ventilation profile, totaux', () => {
  const agg = summarizeUsageRuns(aggFixtures(), { days: 3, group: 'profile', now: NOW });
  // jours : exactement la fenêtre, du plus ancien au plus récent
  assert.deepEqual(agg.days.map((d) => d.date), ['2026-12-18', '2026-12-19', '2026-12-20']);
  for (const d of agg.days) {
    assert.deepEqual(Object.keys(d).sort(), ['costUsd', 'date', 'runs', 'tokens']);
    assert.deepEqual(Object.keys(d.tokens).sort(), [...USAGE_TOKEN_KEYS].sort());
  }
  // 18 : r3 seul (tokens tous NULL → zéros agrégés, coût NULL → 0)
  assert.equal(agg.days[0].runs, 1);
  assert.deepEqual(agg.days[0].tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 });
  assert.equal(agg.days[0].costUsd, 0);
  // 19 : r2 (output/cache NULL → 0 dans l'agrégat)
  assert.equal(agg.days[1].runs, 1);
  assert.deepEqual(agg.days[1].tokens, { input: 200, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 200 });
  assert.ok(near(agg.days[1].costUsd, 0.2));
  // 20 : r1
  assert.equal(agg.days[2].runs, 1);
  assert.deepEqual(agg.days[2].tokens, { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 167 });
  assert.ok(near(agg.days[2].costUsd, 0.1));
  // hors fenêtre (r4), date invalide (r5), NULL (r6), futur (r7) → ignorés partout
  assert.equal(agg.totals.runs, 3);
  // ventilation profile : clés triées, NULL → « inconnus », sessions DISTINCTES
  assert.deepEqual(agg.groups.map((g) => g.key), [USAGE_UNKNOWN_KEY, 'p1']);
  const inconnus = agg.groups[0];
  assert.deepEqual(Object.keys(inconnus).sort(), ['costUsd', 'key', 'runs', 'sessions', 'tokens']);
  assert.equal(inconnus.runs, 1);
  assert.equal(inconnus.sessions, 1); // s2
  assert.deepEqual(inconnus.tokens, emptyUsageTokens());
  assert.equal(inconnus.costUsd, 0);
  const p1 = agg.groups[1];
  assert.equal(p1.runs, 2); // r1 + r2
  assert.equal(p1.sessions, 1); // s1 compte UNE fois malgré 2 runs
  assert.deepEqual(p1.tokens, { input: 300, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 367 });
  // coût sommé TEL QUEL (jamais arrondi) : 0.1 + 0.2 en flottant brut
  assert.ok(near(p1.costUsd, 0.1 + 0.2));
  assert.equal(p1.costUsd, 0.30000000000000004);
  // totaux
  assert.deepEqual(Object.keys(agg.totals).sort(), ['costUsd', 'runs', 'sessions', 'tokens']);
  assert.equal(agg.totals.runs, 3);
  assert.equal(agg.totals.sessions, 2); // s1, s2 (session NULL de r5 non comptée de toute façon)
  assert.deepEqual(agg.totals.tokens, { input: 300, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 367 });
  assert.equal(agg.totals.costUsd, 0.30000000000000004);
  // invariants : somme des jours = somme des groupes = totaux (runs)
  assert.equal(agg.days.reduce((s, d) => s + d.runs, 0), agg.totals.runs);
  assert.equal(agg.groups.reduce((s, g) => s + g.runs, 0), agg.totals.runs);
});

test('U2 unit — summarizeUsageRuns : ventilations agent et model, clé vide → « inconnus »', () => {
  const rows = aggFixtures();
  const byAgent = summarizeUsageRuns(rows, { days: 3, group: 'agent', now: NOW });
  assert.deepEqual(byAgent.groups.map((g) => g.key), ['a1', 'a2', USAGE_UNKNOWN_KEY]); // tri par clé croissante
  assert.equal(byAgent.groups.find((g) => g.key === 'a1').runs, 1); // r1 (r4/r5/r6/r7 hors fenêtre)
  assert.equal(byAgent.groups.find((g) => g.key === 'a2').runs, 1); // r2
  assert.equal(byAgent.groups.find((g) => g.key === USAGE_UNKNOWN_KEY).runs, 1); // r3 (agent NULL)
  const byModel = summarizeUsageRuns(rows, { days: 3, group: 'model', now: NOW });
  assert.deepEqual(byModel.groups.map((g) => g.key), ['m1', 'm2']);
  assert.equal(byModel.groups.find((g) => g.key === 'm1').runs, 2); // r1 + r2
  assert.equal(byModel.groups.find((g) => g.key === 'm2').runs, 1); // r3
  assert.equal(byModel.groups.find((g) => g.key === 'm1').sessions, 1); // s1
  // chaîne vide = inconnu (cleanMetaString d'U1 ne stocke jamais '', défense en profondeur)
  const empty = summarizeUsageRuns([{ runId: 'r8', sessionId: 's9', profile: '', startedAt: '2026-12-20T10:00:00.000Z' }], { days: 3, group: 'profile', now: NOW });
  assert.deepEqual(empty.groups.map((g) => g.key), [USAGE_UNKNOWN_KEY]);
  // group invalide → repli 'profile' (la feature, elle, renvoie 400 — testé plus bas)
  const fallback = summarizeUsageRuns(rows, { days: 3, group: 'nope', now: NOW });
  assert.deepEqual(fallback.groups.map((g) => g.key), [USAGE_UNKNOWN_KEY, 'p1']);
});

test('U2 unit — summarizeUsageRuns : cas limites (days clamp/défaut, entrées invalides, fenêtre 1 jour)', () => {
  const rows = aggFixtures();
  // days clampé : 0 → 1 jour (aujourd'hui seul : r1)
  const d1 = summarizeUsageRuns(rows, { days: 0, now: NOW });
  assert.equal(d1.days.length, 1);
  assert.equal(d1.days[0].date, '2026-12-20');
  assert.equal(d1.totals.runs, 1);
  // days > 90 → 90 jours ; défaut 7
  assert.equal(summarizeUsageRuns(rows, { days: 200, now: NOW }).days.length, MAX_DAYS);
  assert.equal(summarizeUsageRuns(rows, { now: NOW }).days.length, 7);
  // avec days=7 la fenêtre couvre r4 (10 jours) ? non : 7 jours → 14..20, r4 (10) reste dehors
  assert.equal(summarizeUsageRuns(rows, { days: 7, now: NOW }).totals.runs, 3);
  assert.equal(summarizeUsageRuns(rows, { days: 90, now: NOW }).totals.runs, 4); // r4 inclus (10 j)
  // entrées invalides : null, non-tableau, lignes non objets → ignorées sans throw
  const empty = summarizeUsageRuns(null, { days: 3, now: NOW });
  assert.equal(empty.days.length, 3);
  assert.deepEqual(empty.groups, []);
  assert.deepEqual(empty.totals, { runs: 0, sessions: 0, tokens: emptyUsageTokens(), costUsd: 0 });
  const mixed = summarizeUsageRuns([null, 42, 'x', [], ...rows], { days: 3, now: NOW });
  assert.equal(mixed.totals.runs, 3);
  // sessions : NULL non compté, doublons dédupliqués
  const s = summarizeUsageRuns([
    { runId: 'x1', sessionId: 'sA', profile: 'p', startedAt: '2026-12-20T01:00:00.000Z' },
    { runId: 'x2', sessionId: 'sA', profile: 'p', startedAt: '2026-12-20T02:00:00.000Z' },
    { runId: 'x3', sessionId: null, profile: 'p', startedAt: '2026-12-20T03:00:00.000Z' },
    { runId: 'x4', sessionId: 'sB', profile: 'p', startedAt: '2026-12-20T04:00:00.000Z' },
  ], { days: 1, now: NOW });
  assert.equal(s.totals.runs, 4);
  assert.equal(s.totals.sessions, 2); // sA, sB
  assert.equal(s.groups[0].sessions, 2);
});

test('U2 unit — parseIntParam / parseUsageQuery / parseUsageRunsQuery : cas limites days/group/session/limit', () => {
  // parseIntParam (réutilisé tel quel par les routes U2)
  assert.equal(parseIntParam('7', 1, 90), 7);
  assert.equal(parseIntParam(' 7 ', 1, 90), 7); // trimé
  assert.equal(parseIntParam('07', 1, 90), 7);
  for (const bad of ['0', '91', '-1', 'abc', '2.5', '', '0x10', '1e2', '7.0']) {
    assert.equal(parseIntParam(bad, 1, 90), null, `days=${bad}`);
  }
  // parseUsageQuery : défauts
  assert.deepEqual(parseUsageQuery({}), { days: 7, group: 'profile' });
  assert.deepEqual(parseUsageQuery(undefined), { days: 7, group: 'profile' });
  assert.deepEqual(parseUsageQuery({ days: '1', group: 'agent' }), { days: 1, group: 'agent' });
  assert.deepEqual(parseUsageQuery({ days: '90', group: 'model' }), { days: 90, group: 'model' });
  assert.deepEqual(parseUsageQuery({ group: 'profile' }), { days: 7, group: 'profile' });
  // 400 : days hors bornes / non entier ; group hors whitelist (casse sensible)
  for (const q of [{ days: '0' }, { days: '91' }, { days: '-1' }, { days: 'abc' }, { days: '2.5' }, { days: '' }, { group: 'foo' }, { group: '' }, { group: 'PROFILE' }, { group: ' profile' }]) {
    assert.throws(() => parseUsageQuery(q), (e) => e && e.status === 400 && e.code === 'bad_request', JSON.stringify(q));
  }
  // parseUsageRunsQuery : session obligatoire + RE_ID, limit 1..100 défaut 50
  assert.deepEqual(parseUsageRunsQuery({ session: 'abc-123_X' }), { session: 'abc-123_X', limit: 50 });
  assert.deepEqual(parseUsageRunsQuery({ session: 's1', limit: '1' }), { session: 's1', limit: 1 });
  assert.deepEqual(parseUsageRunsQuery({ session: 's1', limit: '100' }), { session: 's1', limit: 100 });
  for (const q of [{}, { session: '' }, { session: 'bad id!' }, { session: 'a'.repeat(65) }, { session: 's1', limit: '0' }, { session: 's1', limit: '101' }, { session: 's1', limit: 'abc' }, { session: 's1', limit: '2.5' }, { limit: '50' }]) {
    assert.throws(() => parseUsageRunsQuery(q), (e) => e && e.status === 400 && e.code === 'bad_request', JSON.stringify(q));
  }
  assert.deepEqual(USAGE_GROUPS, ['profile', 'agent', 'model']);
});

test('U2 unit — listUsageRowsForWindow : préfiltre SQL conservateur sur base réelle (helpers U1)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-u2-unit-'));
  try {
    const db = openStateDb(dir);
    try {
      ensureUsageTable(db);
      const put = (row) => assert.equal(upsertUsageRun(db, row), true, row.runId);
      put({ runId: 'in-window', sessionId: 's1', profile: 'p1', startedAt: '2026-12-20T10:00:00.000Z', status: 'done', tokensInput: 100, costUsd: 0.1 });
      put({ runId: 'old', sessionId: 's1', startedAt: '2026-12-01T10:00:00.000Z', status: 'done' }); // hors fenêtre days=3
      put({ runId: 'null-ts', sessionId: 's1', startedAt: null, status: 'running' }); // started_at NULL
      put({ runId: 'exotic', sessionId: 's1', startedAt: '12/20/2026', status: 'done' }); // Date.parse OK, SQLite date() NULL
      put({ runId: 'boundary', sessionId: 's1', startedAt: '2026-12-18T00:00:00.000Z', status: 'done' }); // 1er jour de la fenêtre
      const rows = listUsageRowsForWindow(db, 3, NOW);
      const ids = rows.map((r) => r.runId).sort();
      // conservateur : in-window + boundary + exotic (format non parsable par SQLite, conservé
      // pour que le filtre dayKey JS décide) ; old et null-ts exclus
      assert.deepEqual(ids, ['boundary', 'exotic', 'in-window']);
      // alias camelCase fixes présents (forme attendue par summarizeUsageRuns)
      const r = rows.find((x) => x.runId === 'in-window');
      assert.equal(r.sessionId, 's1');
      assert.equal(r.profile, 'p1');
      assert.equal(r.startedAt, '2026-12-20T10:00:00.000Z');
      assert.equal(r.tokensInput, 100);
      assert.equal(r.costUsd, 0.1);
      assert.ok('tokensCacheRead' in r && 'contextUsed' in r && 'contextSize' in r);
      // le filtre exact JS (summarizeUsageRuns) tranche ensuite. NB : dayKey suit la sémantique
      // Date.parse — pour un format SANS fuseau (ex. '12/20/2026') l'interprétation dépend du
      // fuseau local de la machine (les writers U1 stockent toujours toISOString(), absolu) ;
      // on calcule donc la clé attendue via dayKey plutôt que de la coder en dur.
      const exoticKey = dayKey('12/20/2026');
      const w3 = usageWindow(3, NOW);
      const exoticIn3 = exoticKey !== null && exoticKey >= w3.firstKey && exoticKey <= w3.todayKey;
      const agg = summarizeUsageRuns(rows, { days: 3, now: NOW });
      assert.equal(agg.totals.runs, 2 + (exoticIn3 ? 1 : 0)); // in-window + boundary (+ exotic si dans la fenêtre)
      // days=1 : seule la journée du 20 ; in-window y est, boundary (18) est exclue par le préfiltre
      const w1 = usageWindow(1, NOW);
      const exoticIn1 = exoticKey === w1.todayKey;
      assert.equal(
        summarizeUsageRuns(listUsageRowsForWindow(db, 1, NOW), { days: 1, now: NOW }).totals.runs,
        1 + (exoticIn1 ? 1 : 0)
      );
      // helper U1 listUsageRuns utilisable tel quel pour la route /runs (plus récents d'abord = rowid DESC)
      const hist = listUsageRuns(db, { sessionId: 's1', limit: 2 });
      assert.deepEqual(hist.map((h) => h.runId), ['boundary', 'exotic']); // 2 dernières lignes insérées
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ==================== Partie 2 — intégration HTTP (vrai serveur, fixtures usage_runs) ==================== */

const TOKEN = 'U'.repeat(40); // token de test, jamais loggué/audité côté serveur
let base; // répertoire temporaire racine
let server; // process fils server.js
let PORT; // port aléatoire 17000–17499
let fakeVibe;

function makeEnv(extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    ...extra,
  };
}

async function bootServer(port) {
  const srv = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: makeEnv({ VIBECODEWEB_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const srvLog = fs.createWriteStream(path.join(base, 'server.log'));
  srv.stdout.on('data', (d) => srvLog.write(d));
  srv.stderr.on('data', (d) => srvLog.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return srv;
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry() {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // plage §49.1, inutilisée par les autres suites
    try {
      const srv = await bootServer(port);
      PORT = port;
      return srv;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function api(method, p, body, { auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: r.status, json, text };
}

// fixtures d'usage insérées via les helpers U1 sur le state.db DU SERVEUR (WAL multi-process)
let FIX; // { tA, tB, tC, dayA, dayB, dayC }
let SID1; // id de la session créée via POST /api/sessions/import (fixtures)
function insertFixtures(sessionId) {
  const now = Date.now();
  const tA = now - 2 * 3600e3; // aujourd'hui (ou hier 23h si minuit proche — dayKey calcule la clé)
  const tB = now - 26 * 3600e3;
  const tC = now - 50 * 3600e3;
  FIX = { tA, tB, tC, dayA: dayKey(tA), dayB: dayKey(tB), dayC: dayKey(tC) };
  const db = openStateDb(path.join(base, 'data'));
  try {
    ensureUsageTable(db);
    const put = (row) => assert.equal(upsertUsageRun(db, { sessionId, ...row }), true, row.runId);
    put({
      runId: 'run-u2-a', profile: 'prof-a', agent: 'agent-a', model: 'model-a', source: 'web',
      startedAt: iso(tA), finishedAt: iso(tA + 300e3), status: 'done',
      tokensInput: 100, tokensOutput: 50, tokensCacheRead: 10, tokensCacheWrite: 5, tokensReasoning: 2,
      costUsd: 0.1, contextUsed: 1000, contextSize: 128000,
    });
    put({
      runId: 'run-u2-b', profile: 'prof-a', agent: 'agent-b', model: 'model-a', source: 'web',
      startedAt: iso(tB), finishedAt: iso(tB + 300e3), status: 'done',
      tokensInput: 200, costUsd: 0.2,
    });
    put({
      runId: 'run-u2-c', profile: null, agent: null, model: 'model-b', source: 'cron:job-1',
      startedAt: iso(tC), finishedAt: iso(tC + 60e3), status: 'error',
      // tokens et coût tous NULL (inconnus)
    });
    put({
      runId: 'run-u2-d', profile: 'prof-a', agent: 'agent-a', model: 'model-a', source: 'web',
      startedAt: null, status: 'running', // started_at NULL : hors agrégats fenêtrés, présent dans /runs
    });
  } finally {
    db.close();
  }
}

test.before(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-u2-api-')));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  // faux binaire vibe : --version pour /api/meta, sinon exit 0 immédiat (aucun run réel)
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/env node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe-stub 9.9.9\\n"); }\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  server = await bootServerRetry();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('intégration — les routes usage exigent une auth (401 sans Bearer)', async () => {
  for (const p of ['/api/analytics/usage', '/api/analytics/usage/runs?session=abc123']) {
    const r = await api('GET', p, undefined, { auth: false });
    assert.equal(r.status, 401, p);
    assert.equal(r.json.error, 'unauthorized');
  }
});

test('intégration — GET /api/analytics/usage : forme imposée + agrégats exacts sur fixtures (défaut days=7, group=profile)', async () => {
  // session créée via le vrai chemin, puis fixtures usage_runs via les helpers U1
  const imp = await api('POST', '/api/sessions/import', { title: 'u2-fixtures', entries: [] });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  const sid = imp.json.session.id;
  assert.ok(sid);
  SID1 = sid;
  insertFixtures(sid);

  const r = await api('GET', '/api/analytics/usage');
  assert.equal(r.status, 200, r.text);
  assert.ok(!r.text.includes(TOKEN), 'token absent de la réponse');
  const body = r.json;
  assert.deepEqual(Object.keys(body).sort(), ['days', 'groups', 'totals']);
  // days : 7 entrées (défaut), formes exactes
  assert.equal(body.days.length, 7);
  for (const d of body.days) {
    assert.deepEqual(Object.keys(d).sort(), ['costUsd', 'date', 'runs', 'tokens']);
    assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(Object.keys(d.tokens).sort(), [...USAGE_TOKEN_KEYS].sort());
  }
  // les 3 runs datés sont imputés à leur jour UTC (clés calculées depuis les mêmes timestamps)
  const dayA = body.days.find((d) => d.date === FIX.dayA);
  const dayB = body.days.find((d) => d.date === FIX.dayB);
  const dayC = body.days.find((d) => d.date === FIX.dayC);
  assert.ok(dayA && dayB && dayC, 'jours des fixtures présents dans la fenêtre de 7 jours');
  assert.equal(dayA.runs, 1);
  assert.deepEqual(dayA.tokens, { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 167 });
  assert.ok(near(dayA.costUsd, 0.1));
  assert.equal(dayB.runs, 1);
  assert.deepEqual(dayB.tokens, { input: 200, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 200 });
  assert.ok(near(dayB.costUsd, 0.2));
  assert.equal(dayC.runs, 1);
  assert.deepEqual(dayC.tokens, emptyUsageTokens()); // tokens NULL → zéros agrégés
  assert.equal(dayC.costUsd, 0);
  // run-u2-d (started_at NULL) : absent des agrégats fenêtrés
  assert.equal(body.totals.runs, 3);
  // ventilation profile : « inconnus » (run-u2-c, profile NULL) + prof-a (2 runs, 1 session)
  assert.deepEqual(body.groups.map((g) => g.key), [USAGE_UNKNOWN_KEY, 'prof-a']);
  for (const g of body.groups) {
    assert.deepEqual(Object.keys(g).sort(), ['costUsd', 'key', 'runs', 'sessions', 'tokens']);
  }
  const inconnus = body.groups[0];
  assert.equal(inconnus.runs, 1);
  assert.equal(inconnus.sessions, 1);
  assert.deepEqual(inconnus.tokens, emptyUsageTokens());
  assert.equal(inconnus.costUsd, 0);
  const profA = body.groups[1];
  assert.equal(profA.runs, 2);
  assert.equal(profA.sessions, 1);
  assert.deepEqual(profA.tokens, { input: 300, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 367 });
  assert.equal(profA.costUsd, 0.30000000000000004); // sommé tel quel, jamais arrondi
  // totaux
  assert.deepEqual(Object.keys(body.totals).sort(), ['costUsd', 'runs', 'sessions', 'tokens']);
  assert.equal(body.totals.runs, 3);
  assert.equal(body.totals.sessions, 1);
  assert.deepEqual(body.totals.tokens, { input: 300, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 367 });
  assert.equal(body.totals.costUsd, 0.30000000000000004);
  // invariants de cohérence
  assert.equal(body.days.reduce((s, d) => s + d.runs, 0), body.totals.runs);
  assert.equal(body.groups.reduce((s, g) => s + g.runs, 0), body.totals.runs);

  // group=agent / group=model sur la même fenêtre
  const byAgent = await api('GET', '/api/analytics/usage?days=7&group=agent');
  assert.equal(byAgent.status, 200);
  assert.deepEqual(byAgent.json.groups.map((g) => g.key), ['agent-a', 'agent-b', USAGE_UNKNOWN_KEY]);
  assert.equal(byAgent.json.groups.find((g) => g.key === 'agent-a').runs, 1);
  assert.equal(byAgent.json.groups.find((g) => g.key === 'agent-b').runs, 1);
  const byModel = await api('GET', '/api/analytics/usage?group=model');
  assert.equal(byModel.status, 200);
  assert.deepEqual(byModel.json.groups.map((g) => g.key), ['model-a', 'model-b']);
  assert.equal(byModel.json.groups.find((g) => g.key === 'model-a').runs, 2);
  assert.equal(byModel.json.groups.find((g) => g.key === 'model-b').runs, 1);

  // days=3 : structure (fenêtre de 3 jours terminant aujourd'hui) + cohérence
  const d3 = await api('GET', '/api/analytics/usage?days=3');
  assert.equal(d3.status, 200);
  assert.equal(d3.json.days.length, 3);
  assert.equal(d3.json.days[2].date, dayKey(Date.now()));
  assert.equal(d3.json.days.reduce((s, d) => s + d.runs, 0), d3.json.totals.runs);
  assert.equal((await api('GET', '/api/analytics/usage?days=1')).json.days.length, 1);
  assert.equal((await api('GET', '/api/analytics/usage?days=90')).status, 200);

  // 400 : days hors bornes / non entier, group hors whitelist
  for (const bad of ['0', '91', '-1', 'abc', '2.5', '']) {
    const r400 = await api('GET', `/api/analytics/usage?days=${encodeURIComponent(bad)}`);
    assert.equal(r400.status, 400, `days=${bad}`);
    assert.equal(r400.json.error, 'bad_request');
  }
  for (const bad of ['foo', '', 'PROFILE']) {
    const r400 = await api('GET', `/api/analytics/usage?group=${encodeURIComponent(bad)}`);
    assert.equal(r400.status, 400, `group=${bad}`);
    assert.equal(r400.json.error, 'bad_request');
  }
});

test('intégration — GET /api/analytics/usage/runs : historique d\'une session (forme imposée, ordre, limit)', async () => {
  // réutilise la session + fixtures du test précédent (même serveur, tests séquentiels dans le fichier)
  const sid = SID1;
  assert.ok(sid, 'session du test précédent');

  const r = await api('GET', `/api/analytics/usage/runs?session=${sid}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(!r.text.includes(TOKEN));
  assert.deepEqual(Object.keys(r.json).sort(), ['runs', 'session']);
  assert.equal(r.json.session, sid);
  // 4 runs insérés (a, b, c, d) — y compris run-u2-d au started_at NULL (hors agrégats fenêtrés
  // mais présent dans l'historique) ; plus récents d'abord (rowid DESC = ordre d'insertion inversé)
  assert.deepEqual(r.json.runs.map((x) => x.run_id), ['run-u2-d', 'run-u2-c', 'run-u2-b', 'run-u2-a']);
  for (const run of r.json.runs) {
    assert.deepEqual(Object.keys(run).sort(), [
      'agent', 'context', 'costUsd', 'finished_at', 'model', 'profile', 'run_id', 'source', 'started_at', 'status', 'tokens',
    ]);
    assert.deepEqual(Object.keys(run.tokens).sort(), [...USAGE_TOKEN_KEYS].sort());
    assert.deepEqual(Object.keys(run.context).sort(), ['size', 'used']);
  }
  const a = r.json.runs.find((x) => x.run_id === 'run-u2-a');
  assert.equal(a.started_at, iso(FIX.tA));
  assert.equal(a.finished_at, iso(FIX.tA + 300e3));
  assert.equal(a.status, 'done');
  assert.equal(a.profile, 'prof-a');
  assert.equal(a.agent, 'agent-a');
  assert.equal(a.model, 'model-a');
  assert.equal(a.source, 'web');
  assert.deepEqual(a.tokens, { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 167 });
  assert.equal(a.costUsd, 0.1); // tel quel
  assert.deepEqual(a.context, { used: 1000, size: 128000 });
  const c = r.json.runs.find((x) => x.run_id === 'run-u2-c');
  assert.equal(c.status, 'error');
  assert.equal(c.profile, null); // NULL préservé = inconnu
  assert.equal(c.source, 'cron:job-1');
  assert.deepEqual(c.tokens, { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null });
  assert.equal(c.costUsd, null);
  assert.deepEqual(c.context, { used: null, size: null });
  const d = r.json.runs.find((x) => x.run_id === 'run-u2-d');
  assert.equal(d.started_at, null);
  assert.equal(d.status, 'running');

  // limit : 1..100, défaut 50 — limit=2 → les 2 plus récents
  const l2 = await api('GET', `/api/analytics/usage/runs?session=${sid}&limit=2`);
  assert.equal(l2.status, 200);
  assert.deepEqual(l2.json.runs.map((x) => x.run_id), ['run-u2-d', 'run-u2-c']);
  assert.equal((await api('GET', `/api/analytics/usage/runs?session=${sid}&limit=100`)).status, 200);

  // session connue SANS runs → 200 runs: []
  const imp2 = await api('POST', '/api/sessions/import', { title: 'u2-vide', entries: [] });
  assert.equal(imp2.status, 201);
  const empty = await api('GET', `/api/analytics/usage/runs?session=${imp2.json.session.id}`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { session: imp2.json.session.id, runs: [] });

  // 404 session inconnue (id valide RE_ID) ; 400 session absente/invalide, limit invalide
  assert.equal((await api('GET', '/api/analytics/usage/runs?session=zzzzzz')).status, 404);
  assert.equal((await api('GET', '/api/analytics/usage/runs?session=' + 'a'.repeat(64))).status, 404);
  for (const p of [
    '/api/analytics/usage/runs',
    '/api/analytics/usage/runs?session=',
    '/api/analytics/usage/runs?session=bad%20id',
    `/api/analytics/usage/runs?session=${sid}&limit=0`,
    `/api/analytics/usage/runs?session=${sid}&limit=101`,
    `/api/analytics/usage/runs?session=${sid}&limit=abc`,
    `/api/analytics/usage/runs?session=${sid}&limit=2.5`,
  ]) {
    const r400 = await api('GET', p);
    assert.equal(r400.status, 400, p);
    assert.equal(r400.json.error, 'bad_request');
  }
});

test('intégration — rétrocompat : /api/analytics/summary et /api/analytics/sessions/:id inchangés', async () => {
  const sum = await api('GET', '/api/analytics/summary');
  assert.equal(sum.status, 200);
  assert.equal(sum.json.days.length, 7);
  assert.ok(sum.json.totals && typeof sum.json.totals.sessions === 'number');
  assert.equal((await api('GET', '/api/analytics/summary?days=0')).status, 400); // validation existante intacte
  const sessions = await api('GET', '/api/sessions');
  const sid = sessions.json.sessions[0].id;
  const s = await api('GET', `/api/analytics/sessions/${sid}`);
  assert.equal(s.status, 200);
  assert.deepEqual(Object.keys(s.json.session).sort(), ['createdAt', 'id', 'runs', 'source', 'title', 'tokens']);
  assert.equal((await api('GET', '/api/analytics/sessions/zzzzzz')).status, 404);
  assert.equal((await api('GET', '/api/logs')).status, 200);
});
