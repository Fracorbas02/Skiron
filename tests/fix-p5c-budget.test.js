// tests/fix-p5c-budget.test.js — vague 5c, P5.5 (audit docs/AUDIT-2026-12-12.md ligne 335) :
// budgets --max-price/--max-tokens par source (settings.v9.platformBudgets) et par job cron.
//
// Partie 1 (unitaire, pur) :
//   - sanitizeV9 : platformBudgets (clés connues web/gateway/cron UNIQUEMENT, valeurs invalides
//     rejetées, maxPrice borné, 0 accepté = « pas de budget ») + budgets global v9.budgets ;
//   - resolveRunBudget : priorité par champ job > platformBudgets[kind] > v9.budgets > rien ;
//     0 = absent (niveau suivant) ; kind de source (gateway/cron/web).
// Partie 2 (pont headless RÉEL + faux binaire vibe qui dump son argv) :
//   - budget source gateway → argv contient --max-price/--max-tokens ;
//   - budget job (opts, ex. job cron) > source cron → c'est le job qui gagne ;
//   - budget global v9.budgets appliqué à une source sans platformBudgets ;
//   - pas de budget → aucun flag ; maxPrice 0 → JAMAIS de --max-price 0 ;
//   - binaire legacy (parser strict, --help sans --max-price) → aucun flag, run 'done', warn 1 fois (F9).
// Partie 3 (pont ACP RÉEL + faux binaire vibe-acp JSON-RPC qui loggue ses requêtes) :
//   - set_config_option max_price/max_tokens émis (budget source) ;
//   - usage sous le budget → run 'done' ; usage_update total_cost > budget → run arrêté 'stopped'
//     + entrée assistant explicite « run arrêté : budget dépassé (max-price …) » persistée (run_id)
//     + audit run.budget sans contenu ; idem max-tokens.
// Partie 4 (boot du VRAI server.js en process group + faux vibe-acp + mock Telegram, ports
//   aléatoires 17000–17499 + retry, TMPDIR isolé, kill du process group en after) :
//   - PUT /api/settings v9.platformBudgets.gateway + message Telegram « P5C-OVER » → run ACP
//     arrêté sur usage simulé (usage_update total_cost > budget) → livraison gateway (mock
//     Telegram) du message explicite « run arrêté : budget dépassé (max-price 0.05 $) » ;
//   - POST /api/cron avec maxPrice/maxTokens de job + delivery gateway → run manuel → le JOB
//     gagne sur la source « cron » (label 0.05 et non 9), exécution 'stopped' en base, livraison
//     du message explicite ; validation 400 sur maxPrice invalide (POST + schéma cron.js).
//
// Contrat §49.1/§49.4 : TMPDIR isolé (fs.mkdtempSync), token unique à ce fichier ('P5C…'),
// ports aléatoires 17000–17499 + retry, processus fils tués en after()/finally (serveur en
// process group, kill(-pid)), JAMAIS de vrai run vibe (faux binaires uniquement), aucune donnée
// réelle. Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p5c-budget.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeV9,
  sanitizeBudget,
  resolveRunBudget,
  budgetSourceKind,
  V9_BUDGET_SOURCES,
  V9_BUDGET_MAX_PRICE_MAX,
  V9_BUDGET_MAX_TOKENS_MAX,
} from '../src/core/runopts.js';
import { createVibeBridge } from '../src/core/vibe.js';
import { createAcpBridge } from '../src/core/vibe-acp.js';
import { createStore } from '../src/core/store.js';
import { openStateDb } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = '/usr/bin/node';
const TOKEN = 'P5C' + 'C'.repeat(29); // token unique à ce fichier de test (32 car.)
const TG_CHAT = '515151';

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

/* ==================== Partie 1 — unitaire (pur) ==================== */

test('P5.5 unit — sanitizeV9 : platformBudgets (clés connues uniquement, invalides rejetées, maxPrice borné, 0 = pas de budget) + budgets global', () => {
  assert.equal(sanitizeV9(null), null);
  assert.deepEqual(sanitizeV9({ platformBudgets: 'x', budgets: [1] }), {});
  // clés connues web/gateway/cron uniquement ; valeurs invalides rejetées ; maxPrice borné
  const out = sanitizeV9({
    platformBudgets: {
      web: { maxPrice: 0.2, maxTokens: 5000 },
      gateway: { maxPrice: -1, maxTokens: 'x' }, // invalide → entrée jetée
      cron: { maxPrice: 2000 }, // > borne → champ rejeté → entrée vide → jetée
      telegram: { maxPrice: 1 }, // clé inconnue → rejetée
      junk: { maxPrice: 1 }, // idem
      other: { maxTokens: Number.NaN }, // NaN → rejeté
    },
    budgets: { maxPrice: 0.9, maxTokens: 123 },
    junk: 'drop me',
  });
  assert.deepEqual(out, {
    platformBudgets: { web: { maxPrice: 0.2, maxTokens: 5000 } },
    budgets: { maxPrice: 0.9, maxTokens: 123 },
  });
  // 0 accepté (persisté) = « pas de budget » ; non-nombres rejetés ; Infinity rejeté
  const out2 = sanitizeV9({
    platformBudgets: { cron: { maxPrice: 0 }, gateway: { maxTokens: 0, maxPrice: '0.5' } },
    budgets: { maxTokens: Infinity },
  });
  assert.deepEqual(out2, { platformBudgets: { cron: { maxPrice: 0 }, gateway: { maxTokens: 0 } } });
  // sanitizeBudget direct : jamais de throw
  assert.equal(sanitizeBudget(null), null);
  assert.equal(sanitizeBudget('x'), null);
  assert.equal(sanitizeBudget({}), null);
  assert.equal(sanitizeBudget({ maxPrice: -1, maxTokens: -2 }), null);
  assert.deepEqual(sanitizeBudget({ maxPrice: 0.05, maxTokens: 512 }), { maxPrice: 0.05, maxTokens: 512 });
  assert.equal(V9_BUDGET_SOURCES.includes('web') && V9_BUDGET_SOURCES.includes('gateway') && V9_BUDGET_SOURCES.includes('cron'), true);
  assert.ok(V9_BUDGET_MAX_PRICE_MAX > 0 && V9_BUDGET_MAX_TOKENS_MAX > V9_BUDGET_MAX_PRICE_MAX);
});

test('P5.5 unit — resolveRunBudget : priorité par champ job > platformBudgets[kind] > v9.budgets > rien ; 0 = absent ; kind de source', () => {
  // défaut : rien
  assert.deepEqual(resolveRunBudget({}), { maxPrice: null, maxTokens: null });
  assert.deepEqual(resolveRunBudget(null), { maxPrice: null, maxTokens: null });
  // kind de source
  assert.equal(budgetSourceKind({ gateway: 'telegram' }, 'telegram'), 'gateway');
  assert.equal(budgetSourceKind({}, 'telegram', 'telegram'), 'gateway'); // repli opts.gateway
  assert.equal(budgetSourceKind({ cronJobId: 'j1' }, 'cron'), 'cron');
  assert.equal(budgetSourceKind({}, 'cron'), 'cron');
  assert.equal(budgetSourceKind({}, 'web'), 'web');
  assert.equal(budgetSourceKind({}, 'custom-src'), 'web'); // source inconnue → web
  // budget par source gateway
  const r1 = resolveRunBudget({
    session: { gateway: 'telegram' }, source: 'telegram',
    settings: { v9: { platformBudgets: { gateway: { maxPrice: 0.2, maxTokens: 5000 }, web: { maxPrice: 9 } } } },
  });
  assert.deepEqual(r1, { maxPrice: 0.2, maxTokens: 5000 }, 'platformBudgets.gateway (pas web) pour une session gateway');
  // budget par source cron (session cronJobId)
  const r2 = resolveRunBudget({
    session: { source: 'cron', cronJobId: 'j1' }, source: 'cron',
    settings: { v9: { platformBudgets: { cron: { maxPrice: 0.5 }, web: { maxPrice: 9 } }, budgets: { maxPrice: 0.9 } } },
  });
  assert.deepEqual(r2, { maxPrice: 0.5, maxTokens: null });
  // priorité par champ : job > source > global (maxPrice job, maxTokens source, le global ne sert pas)
  const r3 = resolveRunBudget({
    session: { source: 'cron', cronJobId: 'j1' }, source: 'cron',
    settings: { v9: { platformBudgets: { cron: { maxPrice: 0.5, maxTokens: 9000 } }, budgets: { maxPrice: 0.9, maxTokens: 111 } } },
    budget: { maxPrice: 0.05 }, // job : maxPrice seul
  });
  assert.deepEqual(r3, { maxPrice: 0.05, maxTokens: 9000 }, 'job surcharge maxPrice ; maxTokens retombe sur la source (pas le global)');
  // 0 = « pas de budget » à ce niveau → niveau suivant (global ici)
  const r4 = resolveRunBudget({
    session: {}, source: 'web',
    settings: { v9: { platformBudgets: { web: { maxPrice: 0 } }, budgets: { maxPrice: 0.3 } } },
  });
  assert.deepEqual(r4, { maxPrice: 0.3, maxTokens: null }, 'maxPrice 0 à la source = absent → global 0.3 ; jamais 0 résolu');
  // valeurs invalides (settings édités à la main) ignorées
  const r5 = resolveRunBudget({
    session: {}, source: 'web',
    settings: { v9: { platformBudgets: { web: { maxPrice: -5, maxTokens: 1e30 } } } },
    budget: { maxPrice: 'x', maxTokens: NaN },
  });
  assert.deepEqual(r5, { maxPrice: null, maxTokens: null });
  // source sans budget + global vide → rien (comportement actuel : aucun flag)
  assert.deepEqual(resolveRunBudget({ session: {}, source: 'web', settings: { v9: {} } }), { maxPrice: null, maxTokens: null });
});

/* ==================== Partie 2 — pont headless réel + faux vibe (dump argv) ==================== */

// Faux binaire vibe : parser STRICT (option inconnue → « unknown option » + exit 2) ; --help =
// `help` ; les runs dumpent leur argv dans DUMP puis émettent une ligne NDJSON + exit 0.
function writeVibeStub(base, tag, modern) {
  const dump = path.join(base, `argv-${tag}.jsonl`);
  const help = modern
    ? 'Usage: vibe [OPTIONS]\n  --max-price <PRICE>   Budget max du run\n  --max-tokens <N>     Plafond de tokens\n  --enabled-tools <G>  Tools activés\n  -p, --prompt <PROMPT>\n  --workdir <DIR>\n'
    : 'usage: vibe [options]\n  -p, --prompt <PROMPT>\n  --workdir <DIR>\n  --output <FMT>\n'; // legacy : PAS de --max-price
  const known = ['--version', '--help', '-p', '--prompt', '--workdir', '--output', '--max-turns', '--approval-policy', '--model', '--agent', '--resume', '--output-dir'];
  if (modern) known.push('--max-price', '--max-tokens', '--enabled-tools');
  const lines = [
    '#!/usr/bin/node',
    "const fs = require('node:fs');",
    `const DUMP = ${JSON.stringify(dump)};`,
    'const args = process.argv.slice(2);',
    `const KNOWN = new Set(${JSON.stringify(known)});`,
    "for (const a of args) { if (a.startsWith('--') && !KNOWN.has(a)) { process.stderr.write('vibe: unknown option ' + a + '\\n'); process.exit(2); } }",
    `if (args.includes('--help')) { process.stdout.write(${JSON.stringify(help)}); process.exit(0); }`,
    "if (args.includes('--version')) { process.stdout.write('vibe-stub 9.9.9-p5c\\n'); process.exit(0); }",
    "fs.appendFileSync(DUMP, JSON.stringify(args) + '\\n');",
    "process.stdout.write(JSON.stringify({ id: 'e1', sessionId: 'fake-sess-p5c', type: 'message', role: 'assistant', text: 'ok p5c' }) + '\\n');",
    'process.exit(0);',
    '',
  ];
  const bin = path.join(base, `fake-vibe-${tag}`);
  fs.writeFileSync(bin, lines.join('\n'), { mode: 0o755 });
  return { bin, dump };
}

const readDump = (dump) => (fs.existsSync(dump)
  ? fs.readFileSync(dump, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

// Monte un pont headless réel (vrai store state.db) avec un v9 donné ; retourne un lanceur de run.
function mkHeadless(t, base, tag, modern, v9, sessionFields) {
  const home = path.join(base, 'home-' + tag);
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data-' + tag);
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  store.saveSettings({ v9 });
  const stub = writeVibeStub(base, tag, modern);
  const logger = silentLogger();
  const sse = { broadcast() {} };
  const config = {
    acpBin: stub.bin, // mode headless forcé → le pont ACP n'est jamais choisi
    vibeBin: stub.bin,
    allowedDirs: [homeReal],
    homeDir: homeReal,
    dataDir,
    runsDir: path.join(dataDir, 'runs'),
    maxTurns: 5,
    runTimeoutSec: 30,
    defaultApproval: 'smart-approve',
    vibeMode: 'headless',
  };
  const bridge = createVibeBridge({ config, store, logger, sse, audit: null });
  const sid = 'sess-p5c-' + tag;
  store.insertSession({
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'p5c ' + tag, kind: 'vibe', workdir: homeReal, entries: [], ...sessionFields,
  });
  return {
    stub,
    logger,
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

test('P5.5 headless — budget source gateway → argv contient --max-price/--max-tokens (faux vibe qui dump argv)', async (t) => {
  const base = tmpBase(t, 'vcw-p5c-hw-gw-');
  const h = mkHeadless(t, base, 'gw', true, { platformBudgets: { gateway: { maxPrice: 0.2, maxTokens: 5000 }, web: { maxPrice: 9 } } }, { gateway: 'telegram' });
  const { state } = await h.run('bonjour p5c gateway');
  assert.equal(state, 'done');
  const spawns = readDump(h.stub.dump).filter((a) => a.includes('-p'));
  assert.equal(spawns.length, 1);
  const args = spawns[0];
  const i = args.indexOf('--max-price');
  assert.ok(i >= 0 && args[i + 1] === '0.2', '--max-price 0.2 (source gateway) dans argv : ' + JSON.stringify(args));
  const j = args.indexOf('--max-tokens');
  assert.ok(j >= 0 && args[j + 1] === '5000', '--max-tokens 5000 dans argv : ' + JSON.stringify(args));
});

test('P5.5 headless — budget job (opts, ex. job cron) > source cron → c\'est le job qui gagne', async (t) => {
  const base = tmpBase(t, 'vcw-p5c-hw-job-');
  const h = mkHeadless(t, base, 'job', true, { platformBudgets: { cron: { maxPrice: 0.5, maxTokens: 9000 } } }, { source: 'cron', cronJobId: 'job-p5c-1' });
  const { state } = await h.run('run job p5c', { maxPrice: 0.05, maxTokens: 512 }); // budget du job passé en opts (comme cron.js)
  assert.equal(state, 'done');
  const args = readDump(h.stub.dump).filter((a) => a.includes('-p'))[0];
  const i = args.indexOf('--max-price');
  assert.ok(i >= 0 && args[i + 1] === '0.05', '--max-price 0.05 (JOB, pas la source 0.5) : ' + JSON.stringify(args));
  const j = args.indexOf('--max-tokens');
  assert.ok(j >= 0 && args[j + 1] === '512', '--max-tokens 512 (JOB, pas 9000) : ' + JSON.stringify(args));
  assert.ok(!args.includes('0.5') && !args.includes('9000'), 'aucune valeur de la source dans argv');
});

test('P5.5 headless — budget global v9.budgets appliqué à une source sans platformBudgets ; pas de budget → aucun flag ; jamais de --max-price 0', async (t) => {
  const base = tmpBase(t, 'vcw-p5c-hw-glob-');
  // (a) global v9.budgets, source web sans platformBudgets → flags du global
  const h1 = mkHeadless(t, base, 'glob', true, { budgets: { maxPrice: 0.3, maxTokens: 64 } }, {});
  await h1.run('run global p5c');
  const a1 = readDump(h1.stub.dump).filter((x) => x.includes('-p'))[0];
  assert.ok(a1.indexOf('--max-price') >= 0 && a1[a1.indexOf('--max-price') + 1] === '0.3', 'global maxPrice 0.3 : ' + JSON.stringify(a1));
  assert.ok(a1.indexOf('--max-tokens') >= 0 && a1[a1.indexOf('--max-tokens') + 1] === '64', 'global maxTokens 64');
  // (b) AUCUN budget (ni source ni global) → aucun flag (comportement actuel)
  const h2 = mkHeadless(t, base, 'none', true, {}, {});
  await h2.run('run sans budget p5c');
  const a2 = readDump(h2.stub.dump).filter((x) => x.includes('-p'))[0];
  assert.ok(!a2.includes('--max-price') && !a2.includes('--max-tokens'), 'pas de budget → aucun flag : ' + JSON.stringify(a2));
  // (c) maxPrice 0 (source) + global à 0 → JAMAIS de --max-price 0
  const h3 = mkHeadless(t, base, 'zero', true, { platformBudgets: { web: { maxPrice: 0, maxTokens: 0 } }, budgets: { maxPrice: 0 } }, {});
  const r3 = await h3.run('run zero p5c');
  assert.equal(r3.state, 'done');
  const a3 = readDump(h3.stub.dump).filter((x) => x.includes('-p'))[0];
  assert.ok(!a3.includes('--max-price') && !a3.includes('--max-tokens'), 'budget 0 = pas de budget → AUCUN flag (jamais --max-price 0) : ' + JSON.stringify(a3));
});

test('P5.5 headless — binaire legacy sans --max-price → pas de flag, pas de crash (détection F9), warn UNE FOIS sur 2 runs', async (t) => {
  const base = tmpBase(t, 'vcw-p5c-hw-legacy-');
  const h = mkHeadless(t, base, 'legacy', false, { platformBudgets: { web: { maxPrice: 0.1, maxTokens: 100 } } }, {});
  const r1 = await h.run('run legacy 1 p5c');
  const r2 = await h.run('run legacy 2 p5c');
  assert.deepEqual([r1.state, r2.state], ['done', 'done'], 'runs terminés SANS erreur malgré le budget demandé (pas de « unknown option »)');
  const spawns = readDump(h.stub.dump).filter((a) => a.includes('-p'));
  assert.equal(spawns.length, 2);
  for (const args of spawns) {
    assert.ok(!args.includes('--max-price') && !args.includes('--max-tokens'), 'binaire legacy : AUCUN flag budget dans argv : ' + JSON.stringify(args));
  }
  const warns = h.logger.warns.filter((w) => /max-price/.test(w));
  assert.equal(warns.length, 1, 'warn UNE FOIS (détection mise en cache) sur 2 runs : ' + JSON.stringify(h.logger.warns));
});

/* ==================== Partie 3 — pont ACP réel + faux vibe-acp (log des requêtes) ==================== */

// Faux binaire vibe-acp : --version OK ; sinon boucle JSON-RPC stdio. Toutes les requêtes sont
// logguées dans LOG. Scénario lu dans le prompt : « OVER » → chunk + usage_update
// total_cost 9 / total_tokens 42 puis PAS de réponse (le serveur doit arrêter le run) ;
// « UNDER » → usage_update sous le budget puis stopReason end_turn.
function writeAcpStub(base, logFile) {
  const stub = path.join(base, 'fake-vibe-acp-p5c');
  fs.writeFileSync(
    stub,
    [
      '#!/usr/bin/node',
      'const fs = require("node:fs");',
      'const readline = require("node:readline");',
      `const LOG = ${JSON.stringify(logFile)};`,
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-p5c-stub 1.0\\n"); process.exit(0); }',
      'const log = (o) => { try { fs.appendFileSync(LOG, JSON.stringify(o) + "\\n"); } catch {} };',
      'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("close", () => process.exit(0));',
      'const SESS = "acp-sess-p5c";',
      'const usage = (cost, tokens) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "usage_update", usage: { total_cost: cost, total_tokens: tokens } } } });',
      'const chunk = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } } });',
      'rl.on("line", (line) => {',
      '  let msg; try { msg = JSON.parse(line); } catch { return; }',
      '  if (msg.id === undefined) return; // notification entrante : ignorée',
      '  log({ method: msg.method, params: msg.params });',
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
      '  switch (msg.method) {',
      '    case "initialize": reply({ protocolVersion: 1 }); break;',
      '    case "session/new": reply({ sessionId: SESS }); break;',
      '    case "session/load": case "session/resume": case "session/close": reply({}); break;',
      '    case "session/set_mode": case "session/set_config_option": reply({}); break;',
      '    case "session/prompt": {',
      '      const text = ((msg.params.prompt || []).map((b) => (b && b.text) || "").join(" "));',
      '      if (text.includes("OVER")) {',
      '        chunk("réponse partielle p5c");',
      '        usage(9, 42);',
      '        // pas de réponse au prompt : le run ne finit que si le serveur l\'arrête (budget)',
      '      } else if (text.includes("UNDER")) {',
      '        usage(0.01, 5);',
      '        reply({ stopReason: "end_turn" });',
      '      } else {',
      '        reply({ stopReason: "end_turn" });',
      '      }',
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

const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function mkAcp(t, base, tag, v9, sessionFields) {
  const home = path.join(base, 'home-' + tag);
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data-' + tag);
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  store.saveSettings({ v9 });
  const stubLog = path.join(base, 'acp-' + tag + '.log');
  const stub = writeAcpStub(base, stubLog);
  // faux vibe pour le getVersion du pont headless (mode acp forcé ici : pont ACP direct)
  const vibeStub = path.join(base, 'fake-vibe-' + tag);
  fs.writeFileSync(vibeStub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9-p5c\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  const logger = silentLogger();
  const events = [];
  const sse = { broadcast(sid, ev, payload) { events.push({ ev, payload }); } };
  const audits = [];
  const audit = (ip, action, target, detail) => audits.push({ action, target, detail });
  const config = {
    acpBin: stub, vibeBin: vibeStub, allowedDirs: [homeReal], homeDir: homeReal,
    dataDir, runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 60,
    defaultApproval: 'smart-approve', vibeMode: 'acp',
  };
  let resolveDone;
  const doneP = new Promise((r) => { resolveDone = r; });
  const bridge = createAcpBridge({
    config, store, logger, sse, audit,
    emit: (s, state) => { if (resolveDone) resolveDone({ state }); },
  });
  const sid = 'sess-acp-' + tag;
  store.insertSession({
    id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    title: 'acp ' + tag, kind: 'vibe', workdir: homeReal, entries: [], ...sessionFields,
  });
  return {
    stubLog, events, audits, db, store, sid,
    async run(text, opts = {}) {
      resolveDone = null;
      const p = new Promise((r) => { resolveDone = r; });
      const session = store.getSession(sid);
      const runId = bridge.startRun(session, text, opts);
      assert.ok(runId);
      const { state } = await withTimeout(p, 30000, 'run ACP ' + tag);
      return { runId, state };
    },
  };
}

test('P5.5 ACP — set_config_option max_price/max_tokens émis (budget source gateway, mock ACP qui log) + usage SOUS le budget → run done', async (t) => {
  const base = tmpBase(t, 'vcw-p5c-acp-under-');
  const h = mkAcp(t, base, 'under', { platformBudgets: { gateway: { maxPrice: 0.05, maxTokens: 100000 } } }, { gateway: 'telegram' });
  const { state } = await h.run('UNDER p5c');
  assert.equal(state, 'done', 'usage sous le budget → run terminé normalement');
  const reqs = readLog(h.stubLog);
  const cfg = reqs.filter((r) => r.method === 'session/set_config_option');
  assert.ok(cfg.some((r) => r.params.configId === 'max_price' && r.params.value === '0.05'), 'set_config_option max_price 0.05 émis : ' + JSON.stringify(cfg));
  assert.ok(cfg.some((r) => r.params.configId === 'max_tokens' && r.params.value === '100000'), 'set_config_option max_tokens 100000 émis');
  // aucune entrée budget, status final done
  assert.ok(!h.store.getEntries(h.sid).some((e) => e && String(e.id).startsWith('acp-budget-')), 'pas d\'entrée budget (pas de dépassement)');
  const status = h.events.filter((e) => e.ev === 'status').pop();
  assert.equal(status.payload.state, 'done');
});

test('P5.5 ACP — usage_update total_cost > budget → run arrêté état stopped + entrée explicite persistée (run_id) + audit sans contenu ; idem max-tokens', async (t) => {
  const base = tmpBase(t, 'vcw-p5c-acp-over-');
  // (a) dépassement max-price (budget global v9.budgets)
  const h1 = mkAcp(t, base, 'over1', { budgets: { maxPrice: 0.05 } }, {});
  const r1 = await h1.run('OVER p5c price');
  assert.equal(r1.state, 'stopped', 'run arrêté côté serveur sur dépassement (état stopped)');
  const status1 = h1.events.filter((e) => e.ev === 'status').pop();
  assert.equal(status1.payload.state, 'stopped');
  const entries1 = h1.store.getEntries(h1.sid);
  const b1 = entries1.find((e) => e && e.id === 'acp-budget-' + r1.runId);
  assert.ok(b1, 'entrée explicite « run arrêté » persistée');
  assert.equal(b1.role, 'assistant');
  assert.equal(b1.text, 'run arrêté : budget dépassé (max-price 0.05 $)', 'message explicite livré tel quel par lastRunAssistantText : ' + JSON.stringify(b1.text));
  // persistée AVEC run_id en base (périmètre du run pour la livraison gateway/cron)
  const row1 = h1.db.prepare('SELECT run_id FROM entries WHERE session_id = ? AND entry_id = ?').get(h1.sid, 'acp-budget-' + r1.runId);
  assert.equal(row1 && row1.run_id, r1.runId, 'entrée budget taguée run_id en base');
  // audit sans contenu
  assert.ok(h1.audits.some((a) => a.action === 'run.budget' && a.detail === 'max-price' && a.target === `${h1.sid}/${r1.runId}`), 'audit run.budget (ids + kind, sans contenu)');
  // set_config_option émis en best-effort AVANT la surveillance
  const cfg1 = readLog(h1.stubLog).filter((r) => r.method === 'session/set_config_option');
  assert.ok(cfg1.some((r) => r.params.configId === 'max_price' && r.params.value === '0.05'), 'set_config_option max_price émis (best-effort)');
  // la dernière entrée assistant du run est le message explicite (livraison = ce texte)
  const assistants = entries1.filter((e) => e && e.role === 'assistant' && e.text);
  assert.equal(assistants[assistants.length - 1].text, 'run arrêté : budget dépassé (max-price 0.05 $)');

  // (b) dépassement max-tokens (budget source web)
  const h2 = mkAcp(t, base, 'over2', { platformBudgets: { web: { maxTokens: 10 } } }, {});
  const r2 = await h2.run('OVER p5c tokens'); // stub émet total_tokens 42 > 10
  assert.equal(r2.state, 'stopped');
  const b2 = h2.store.getEntries(h2.sid).find((e) => e && e.id === 'acp-budget-' + r2.runId);
  assert.equal(b2.text, 'run arrêté : budget dépassé (max-tokens 10)', 'dépassement max-tokens : ' + JSON.stringify(b2 && b2.text));
  assert.ok(h2.audits.some((a) => a.action === 'run.budget' && a.detail === 'max-tokens'));
});

/* ==================== Partie 4 — boot du VRAI server.js + faux vibe-acp + mock Telegram ==================== */

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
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

// mock API Telegram : getUpdates (avec offset), getMe, sendMessage/sendChatAction → sent[]
function startTgMock() {
  const sent = [];
  const state = { updates: [] };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') {
      const off = u.searchParams.get('offset');
      const min = off === null ? 0 : Number(off);
      return json({ ok: true, result: state.updates.filter((x) => x.update_id >= min) });
    }
    if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true } });
    if (method === 'sendMessage' || method === 'sendChatAction') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { const o = JSON.parse(b); if (method === 'sendMessage') sent.push(o); } catch { /* ignore */ }
        json({ ok: true, result: { message_id: sent.length } });
      });
      return;
    }
    json({ ok: false }, 404);
  });
  return listen(srv).then((port) => ({
    srv,
    port,
    sent,
    push(updateId, chatId, text) {
      state.updates.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: 424242, first_name: 'Testeur P5C' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P5C' },
          text,
        },
      });
    },
    sentWith: (needle) => sent.filter((m) => String(m.text || '').includes(needle)),
  }));
}

// faux binaire vibe (getVersion headless) — jamais de vrai run
function writeFakeVibeBoot(base) {
  const p = path.join(base, 'fake-vibe-boot');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe 9.9.9-p5c\\n"); process.exit(0); }\n' +
      'if (process.argv[2] === "--help") { process.stdout.write("Usage: vibe\\n  --max-price <P>\\n  --max-tokens <N>\\n"); process.exit(0); }\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  return p;
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // process group → kill(-pid) en after
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 20000) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`boot timeout port ${port}`);
    }
    await sleep(150);
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await bootServerOnce(base, env, randomPort());
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

let base, tg, acpLog, server, srvPort, api;

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5c-'));
  const vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fs.writeFileSync(path.join(base, 'data', 'settings.json'), JSON.stringify({}), { mode: 0o600 });
  acpLog = path.join(base, 'acp-requests.log');
  const acpStub = writeAcpStub(base, acpLog);
  const fakeVibe = writeFakeVibeBoot(base);
  tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_ACP_BIN: acpStub,
    VIBECODEWEB_VIBE_MODE: 'acp', // pont ACP forcé (faux vibe-acp)
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0', // barrière pairing désactivée (livraisons OK)
    TELEGRAM_BOT_TOKEN: 'tg-token-p5c',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  };
  const booted = await bootServerRetry(base, env);
  server = booted.srv;
  srvPort = booted.port;
  api = apiFn(srvPort);
});

test.after(() => {
  // tue tout le process group du serveur (serveur + fils vibe-acp fantômes) — kill en after
  try { if (server) process.kill(-server.pid, 'SIGKILL'); } catch { try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ } }
  try { if (tg) tg.srv.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('P5.5 boot — PUT /api/settings platformBudgets.gateway + message Telegram « P5C-OVER » → run ACP arrêté (usage simulé > budget) → livraison gateway du message explicite (mock Telegram)', { timeout: 90000 }, async () => {
  // (a) settings v9.platformBudgets (sanitizeV9 via saveSettings) : gateway 0.05 $ / 100000 tok, cron 9 $ / 888888 tok
  const put = await api('PUT', '/api/settings', {
    v9: {
      platformBudgets: {
        gateway: { maxPrice: 0.05, maxTokens: 100000 },
        cron: { maxPrice: 9, maxTokens: 888888 },
        telegram: { maxPrice: 1 }, // clé inconnue → rejetée par sanitizeV9
        web: { maxPrice: -3 }, // invalide → rejetée
      },
      budgets: { maxPrice: 'x' }, // invalide → rejetée
    },
  });
  assert.equal(put.status, 200, put.text);
  const get = await api('GET', '/api/settings');
  assert.deepEqual(get.json.v9.platformBudgets, {
    gateway: { maxPrice: 0.05, maxTokens: 100000 },
    cron: { maxPrice: 9, maxTokens: 888888 },
  }, 'platformBudgets persistés (sanitizeV9 : clés connues + valeurs valides seulement) : ' + JSON.stringify(get.json.v9));
  assert.equal(get.json.v9.budgets, undefined, 'budgets global invalide rejeté');

  // (b) room Telegram mappée + toggle
  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  const map = await api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT });
  assert.equal(map.status, 201, map.text);

  // (c) message entrant « P5C-OVER » → run ACP (faux vibe-acp émet usage_update total_cost 9 > 0.05)
  tg.push(9701, TG_CHAT, 'P5C-OVER bonjour p5c');
  const delivered = await waitFor(() => tg.sentWith('run arrêté : budget dépassé (max-price 0.05 $)').length > 0, 60000, 'livraison gateway du message explicite budget');
  assert.ok(delivered, 'message explicite « run arrêté : budget dépassé (max-price 0.05 $) » livré sur le mock Telegram');
  const msg = tg.sentWith('run arrêté : budget dépassé (max-price 0.05 $)')[0];
  assert.equal(String(msg.chat_id), TG_CHAT, 'livré à la bonne room');

  // (d) set_config_option max_price/max_tokens émis en best-effort (budget source gateway)
  const reqs = readLog(acpLog);
  const cfg = reqs.filter((r) => r.method === 'session/set_config_option');
  assert.ok(cfg.some((r) => r.params.configId === 'max_price' && r.params.value === '0.05'), 'set_config_option max_price 0.05 (source gateway) : ' + JSON.stringify(cfg));
  assert.ok(cfg.some((r) => r.params.configId === 'max_tokens' && r.params.value === '100000'), 'set_config_option max_tokens 100000 (source gateway)');

  // (e) le run est bien terminé (session gateway libérée)
  const list = await api('GET', '/api/sessions');
  const gwSess = (list.json.sessions || []).find((s) => s.gateway === 'telegram');
  assert.ok(gwSess, 'session gateway trouvée');
  await waitFor(async () => {
    const d = await api('GET', `/api/sessions/${gwSess.id}`);
    return d.status === 200 && d.json.session.activeRunId == null;
  }, 30000, 'run terminé (activeRunId null)');
});

test('P5.5 boot — job cron avec maxPrice/maxTokens (POST/PUT /api/cron) + delivery gateway → run manuel : le JOB gagne sur la source « cron », exécution stopped, message explicite livré ; validation 400', { timeout: 90000 }, async () => {
  // (a) validation du schéma cron côté route : maxPrice invalide → 400
  const bad1 = await api('POST', '/api/cron', { name: 'P5C bad1', prompt: 'x', schedule: { kind: 'cron', expr: '0 9 * * *' }, maxPrice: -1 });
  assert.equal(bad1.status, 400, bad1.text);
  const bad2 = await api('POST', '/api/cron', { name: 'P5C bad2', prompt: 'x', schedule: { kind: 'cron', expr: '0 9 * * *' }, maxTokens: 'abc' });
  assert.equal(bad2.status, 400, bad2.text);
  const bad3 = await api('POST', '/api/cron', { name: 'P5C bad3', prompt: 'x', schedule: { kind: 'cron', expr: '0 9 * * *' }, maxPrice: 999999 });
  assert.equal(bad3.status, 400, 'maxPrice au-delà de la borne → 400');

  // (b) création du job avec budget de job + delivery gateway (room Telegram)
  const create = await api('POST', '/api/cron', {
    name: 'P5C job budget',
    prompt: 'P5C-OVER cron p5c',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    enabled: false, // déclenché manuellement
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT },
    maxPrice: 0.05, // job : 0.05 $ (source « cron » = 9 $ → le job doit gagner)
    maxTokens: 777, // job : 777 (source = 888888 → le job doit gagner)
  });
  assert.equal(create.status, 201, create.text);
  const job = create.json.job;
  assert.equal(job.maxPrice, 0.05);
  assert.equal(job.maxTokens, 777);

  // (c) PUT partiel : maxPrice modifié, persisté
  const put = await api('PUT', `/api/cron/${job.id}`, { maxPrice: 0.07 });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.job.maxPrice, 0.07);
  assert.equal(put.json.job.maxTokens, 777, 'maxTokens conservé (patch partiel)');
  await api('PUT', `/api/cron/${job.id}`, { maxPrice: 0.05 }); // retour à 0.05 pour le run

  // (d) run manuel → le faux vibe-acp émet usage_update total_cost 9 (> 0.05 du job) → arrêté
  const logBefore = readLog(acpLog).length; // seules les requêtes DU run cron sont lues ensuite
  const sentBefore = tg.sentWith('run arrêté : budget dépassé').length;
  const run = await api('POST', `/api/cron/${job.id}/run`);
  assert.equal(run.status, 202, run.text);
  assert.ok(run.json.runId && run.json.sessionId);

  // livraison du message explicite par le mécanisme existant (cron.deliver → sendToPlatform)
  const delivered = await waitFor(() => tg.sentWith('run arrêté : budget dépassé (max-price 0.05 $)').length > sentBefore, 60000, 'livraison cron du message explicite');
  assert.ok(delivered, 'message « run arrêté : budget dépassé (max-price 0.05 $) » livré (0.05 = JOB, pas 9 = source cron)');

  // le pont a bien reçu le budget DU JOB (set_config_option max_price 0.05 / max_tokens 777, pas 9 / 888888)
  const cfg = readLog(acpLog).slice(logBefore).filter((r) => r.method === 'session/set_config_option');
  assert.ok(cfg.length > 0, 'le run cron a bien émis des set_config_option : ' + JSON.stringify(readLog(acpLog).slice(logBefore)));
  assert.ok(cfg.some((r) => r.params.configId === 'max_price' && r.params.value === '0.05'), 'set_config_option max_price 0.05 (job) : ' + JSON.stringify(cfg));
  assert.ok(cfg.some((r) => r.params.configId === 'max_tokens' && r.params.value === '777'), 'set_config_option max_tokens 777 (job) : ' + JSON.stringify(cfg));
  assert.ok(!cfg.some((r) => r.params.configId === 'max_price' && r.params.value === '9'), 'jamais la valeur de la source (9) pour ce run');
  assert.ok(!cfg.some((r) => r.params.configId === 'max_tokens' && r.params.value === '888888'), 'jamais la valeur de la source (888888) pour ce run');

  // (e) exécution finalisée 'stopped' dans cron_executions (base)
  await waitFor(async () => {
    const ex = await api('GET', `/api/cron/${job.id}/executions?limit=5`);
    return ex.status === 200 && ex.json.executions.length > 0 && ex.json.executions[0].status === 'stopped';
  }, 30000, 'exécution cron finalisée stopped');
  const ex = await api('GET', `/api/cron/${job.id}/executions?limit=5`);
  assert.equal(ex.json.executions[0].status, 'stopped', 'exécution cron : état stopped après dépassement budget : ' + JSON.stringify(ex.json.executions[0]));
  assert.equal(ex.json.executions[0].runId, run.json.runId);

  // (f) le job reflète le run arrêté
  const jobAfter = await api('GET', `/api/cron/${job.id}`);
  assert.equal(jobAfter.json.job.lastStatus, 'stopped', 'lastStatus du job = stopped');
});
