// tests/v9.cron.test.js — addendum v9 §48.3 (bloc B3) : cron « façon Hermes »
//  - partie unitaire (fonctions pures de src/core/cron.js) : validateDelivery + historique d'exécutions
//    (createExecution / finalizeExecution / pushExecution / filterExecutionsByJob / sanitizeExecutions)
//  - partie intégration (boot du vrai serveur en process fils, mock de l'API Telegram, faux binaire
//    vibe, style tests/api.v8.test.js) : job delivery gateway, run manuel → sendMessage reçu côté mock
//    + exécution enregistrée (status done) ; job delivery session (rétrocompat) ; validations 400/404/409 ;
//    table cron_executions en base (P5.2) ; audit sans contenu de message.
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.cron.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseSchedule,
  nextRunFor,
  validateDelivery,
  DELIVERY_PLATFORMS,
  createExecution,
  finalizeExecution,
  pushExecution,
  filterExecutionsByJob,
  sanitizeExecutions,
  EXECUTION_STATUSES,
  EXECUTIONS_MAX,
} from '../src/core/cron.js';

/* ==================== Partie 1 — tests unitaires (pur, zéro I/O) ==================== */

test('v9 unit — validateDelivery : défaut, session, gateway, rejets', () => {
  // défaut (rétrocompatible avec ensureSession)
  assert.deepEqual(validateDelivery(null), { type: 'session', sessionId: null });
  assert.deepEqual(validateDelivery(undefined), { type: 'session', sessionId: null });
  assert.deepEqual(validateDelivery(''), { type: 'session', sessionId: null });
  assert.deepEqual(validateDelivery({ type: 'session' }), { type: 'session', sessionId: null });
  assert.deepEqual(validateDelivery({ type: 'session', sessionId: 'abc-123_X' }), { type: 'session', sessionId: 'abc-123_X' });
  assert.deepEqual(validateDelivery({ type: 'session', sessionId: null }), { type: 'session', sessionId: null });

  // gateway — toutes les plateformes de la whitelist
  for (const platform of DELIVERY_PLATFORMS) {
    assert.deepEqual(validateDelivery({ type: 'gateway', platform, chatId: '424242' }), { type: 'gateway', platform, chatId: '424242' });
  }
  // chatId RE_ID : négatif telegram accepté (tiret autorisé), label optionnel tronqué
  assert.deepEqual(
    validateDelivery({ type: 'gateway', platform: 'telegram', chatId: '-100123456789', label: '  Ma room  ' }),
    { type: 'gateway', platform: 'telegram', chatId: '-100123456789', label: 'Ma room' }
  );
  // clés inconnues ignorées
  assert.deepEqual(
    validateDelivery({ type: 'gateway', platform: 'slack', chatId: 'C0123456789AB', evil: 'x' }),
    { type: 'gateway', platform: 'slack', chatId: 'C0123456789AB' }
  );

  // rejets
  assert.throws(() => validateDelivery('telegram'), /objet/);
  assert.throws(() => validateDelivery(['gateway']), /objet/);
  assert.throws(() => validateDelivery({ type: 'web' }), /type invalide/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'Tel!', chatId: '1' }), /platform invalide/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'slackk', chatId: '1' }), /platform invalide/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'telegram' }), /chatId invalide/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'telegram', chatId: '../x' }), /chatId invalide/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'telegram', chatId: 'a'.repeat(65) }), /chatId invalide/);
  assert.throws(() => validateDelivery({ type: 'session', sessionId: '../evil' }), /sessionId invalide/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'telegram', chatId: '1', label: 'x'.repeat(400) }), /label trop long/);
  assert.throws(() => validateDelivery({ type: 'gateway', platform: 'telegram', chatId: '1', label: 42 }), /label doit être une chaîne/);
});

test('v9 unit — createExecution / finalizeExecution : forme, durationMs, troncature, rejets', () => {
  const t0 = Date.parse('2026-01-01T10:00:00.000Z');
  const exec = createExecution({ id: 'exec-1', jobId: 'job-1', sessionId: 'sess-1', runId: 'run-1', manual: true, startedAtMs: t0 });
  assert.deepEqual(exec, {
    id: 'exec-1', jobId: 'job-1', sessionId: 'sess-1', runId: 'run-1', manual: true,
    startedAt: '2026-01-01T10:00:00.000Z', endedAt: null, durationMs: null, status: null, error: null,
  });
  assert.throws(() => createExecution({ id: '../x', jobId: 'j', sessionId: 's', runId: 'r' }), /id invalide/);
  assert.throws(() => createExecution({ id: 'e', jobId: 'j', sessionId: 's', runId: 'r'.padEnd(65, 'x') }), /runId invalide/);

  const fin = finalizeExecution(exec, 'done', { endedAtMs: t0 + 1234 });
  assert.equal(fin.status, 'done');
  assert.equal(fin.endedAt, '2026-01-01T10:00:01.234Z');
  assert.equal(fin.durationMs, 1234);
  assert.ok(!('error' in fin), 'pas de champ error sans erreur (error? optionnel)');

  const err = finalizeExecution(exec, 'error', { error: 'boom ' + 'x'.repeat(500), endedAtMs: t0 + 10 });
  assert.equal(err.status, 'error');
  assert.equal(err.durationMs, 10);
  assert.ok(err.error.length <= 300, 'error tronqué à 300 car.');
  assert.match(err.error, /^boom /);

  const st = finalizeExecution(exec, 'stopped', { endedAtMs: t0 + 5 });
  assert.equal(st.status, 'stopped');
  assert.ok(!('error' in st), 'pas de champ error sans erreur');

  assert.throws(() => finalizeExecution(exec, 'running'), /status invalide/);
  assert.throws(() => finalizeExecution(null, 'done'), /exécution invalide/);
  assert.deepEqual(EXECUTION_STATUSES, ['done', 'error', 'stopped']);
});

test("v9 unit — pushExecution (ring buffer), filterExecutionsByJob (récents d'abord), sanitizeExecutions", () => {
  // ring buffer : plafond à max
  let list = [];
  for (let i = 0; i < EXECUTIONS_MAX + 10; i++) {
    list = pushExecution(list, { id: `e${i}`, jobId: 'j1' });
  }
  assert.equal(list.length, EXECUTIONS_MAX);
  assert.equal(list[0].id, 'e10', 'les plus anciennes sont éjectées');
  assert.equal(list[list.length - 1].id, `e${EXECUTIONS_MAX + 9}`);
  // plafond paramétrable : on ne garde que les 3 dernières
  list = pushExecution(list, { id: 'x' }, 3);
  assert.deepEqual(list.map((e) => e.id), ['e508', 'e509', 'x']);
  let l2 = [];
  for (const id of ['a', 'b', 'c', 'd']) l2 = pushExecution(l2, { id }, 3);
  assert.deepEqual(l2.map((e) => e.id), ['b', 'c', 'd']);

  // filtre par job, récentes d'abord, limit
  const execs = [
    { id: '1', jobId: 'j1', startedAt: '2026-01-01T00:00:00.000Z' },
    { id: '2', jobId: 'j2', startedAt: '2026-01-01T00:01:00.000Z' },
    { id: '3', jobId: 'j1', startedAt: '2026-01-01T00:02:00.000Z' },
    { id: '4', jobId: 'j1', startedAt: '2026-01-01T00:03:00.000Z' },
  ];
  assert.deepEqual(filterExecutionsByJob(execs, 'j1').map((e) => e.id), ['4', '3', '1']);
  assert.deepEqual(filterExecutionsByJob(execs, 'j1', 2).map((e) => e.id), ['4', '3']);
  assert.deepEqual(filterExecutionsByJob(execs, 'j1', 50).map((e) => e.id), ['4', '3', '1']);
  assert.deepEqual(filterExecutionsByJob(execs, 'inconnu'), []);
  assert.deepEqual(filterExecutionsByJob(null, 'j1'), []);

  // sanitize : forme { executions:[…] } ou tableau nu, entrées invalides écartées
  const clean = sanitizeExecutions({
    executions: [
      { id: 'ok1', jobId: 'j1', runId: 'r1', sessionId: 's1', startedAt: '2026-01-01T00:00:00.000Z', status: 'done' },
      { id: '../evil', jobId: 'j1', runId: 'r1', startedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'bad-date', jobId: 'j1', runId: 'r1', startedAt: 'pas-une-date' },
      { id: 'bad-status', jobId: 'j1', runId: 'r1', startedAt: '2026-01-01T00:00:00.000Z', status: 'running' },
      'garbage',
      null,
      { id: 'ok2', jobId: 'j2', runId: 'r2', sessionId: null, startedAt: '2026-01-02T00:00:00.000Z', status: null },
    ],
  });
  assert.deepEqual(clean.map((e) => e.id), ['ok1', 'ok2']);
  assert.deepEqual(sanitizeExecutions('nimp'), []);
  assert.deepEqual(sanitizeExecutions(null), []);
  assert.equal(sanitizeExecutions([{ id: 'x', jobId: 'j', runId: 'r', startedAt: '2026-01-01T00:00:00.000Z' }]).length, 1);
});

test('v9 unit — non-régression parseur cron existant (parseSchedule / nextRunFor)', () => {
  assert.deepEqual(parseSchedule({ kind: 'interval', everySec: 60 }), { kind: 'interval', everySec: 60 });
  assert.throws(() => parseSchedule({ kind: 'interval', everySec: 29 }), /everySec/);
  assert.throws(() => parseSchedule({ kind: 'interval', everySec: 31536001 }), /everySec/);
  const s = parseSchedule({ kind: 'cron', expr: '0 9 * * 1-5' });
  assert.equal(s.kind, 'cron');
  // lundi 5 jan 2026 (getDay()=1) 10:00 → prochain créneau 9h en semaine = mardi 6 jan 9h00 heure LOCALE
  // (le parseur travaille en heure locale, comme cron UNIX) — comparaison indépendante du TZ :
  const from = new Date(2026, 0, 5, 10, 0, 0, 0).getTime(); // lundi 5 jan 2026 10:00 local
  const next = nextRunFor(s, from);
  assert.equal(next, new Date(2026, 0, 6, 9, 0, 0, 0).getTime()); // mardi 6 jan 9h00 local
  assert.equal(nextRunFor({ kind: 'interval', everySec: 30 }, 1000), 31000);
});

/* ==================== Partie 2 — intégration (serveur réel + mock Telegram + faux vibe) ==================== */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18931;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'T'.repeat(32);
const TG_TOKEN = 'tg-token-b3-test';
const TG_CHAT = '424242'; // chatId de livraison
const PROMPT_MARK = 'rappel-b3-secret-prompt'; // contenu du prompt — ne doit JAMAIS apparaître dans audit.log

let base;
let server;
let vibeHomeDir;
let tgServer;
let tgPort;
const tgSent = []; // sendMessage reçus côté mock
const tgQueue = []; // updates en attente (non utilisés ici, mais le poller tourne

function startTgMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean);
      const method = parts[1] || '';
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (method === 'getUpdates') return json({ ok: true, result: tgQueue.splice(0, tgQueue.length) });
      if (method === 'sendMessage' || method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          if (method === 'sendMessage') { try { tgSent.push(JSON.parse(b)); } catch { /* ignore */ } }
          json({ ok: true, result: { message_id: tgSent.length } });
        });
        return;
      }
      if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true } });
      json({ ok: false }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function waitHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* pas prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

let fakeVibe;

function serverEnv() {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    // fix(S3) — résidu S1d : le gate de livraison ne dépend plus de `enabled` (pairing actif par
    // défaut + chat 424242 non approuvé → livraison bloquée). Ces tests vérifient la LIVRAISON
    // elle-même, pas le gate : pairing désactivé ici (les tests de gate vivent dans
    // tests/fix-S1.test.js / tests/v9.pairing.test.js / tests/fix-S3.test.js).
    VIBECODEWEB_PAIRING: '0',
  };
}

async function spawnServer() {
  for (let attempt = 0; attempt < 3; attempt++) {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(path.join(base, `server-${attempt}.log`));
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      await waitHealth(8000);
      return;
    } catch (e) {
      try { server.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('boot serveur de test impossible');
}

async function waitFor(cond, timeoutMs = 10000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-cron-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe headless : émet UNE entry assistant « pong(<prompt>) », exit 0 ;
  // si le prompt contient « lent-b3 » → attend 2,5 s avant de répondre (pour tester le 409 double run)
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'const write = () => process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'if (p.includes("lent-b3")) setTimeout(write, 2500); else write();\n',
    { mode: 0o755 }
  );
  tgServer = await startTgMock();
  tgPort = tgServer.address().port;
  await spawnServer();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { tgServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('v9 B3 intégration — CRUD delivery sur les jobs cron (création, GET, PUT, validations 400)', async () => {
  // création SANS delivery → défaut {type:'session'} (rétrocompatible)
  const c0 = await api('POST', '/api/cron', { name: 'b3-defaut', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 } });
  assert.equal(c0.status, 201);
  assert.deepEqual(c0.json.job.delivery, { type: 'session', sessionId: null });

  // création AVEC delivery gateway telegram
  const c1 = await api('POST', '/api/cron', {
    name: 'b3-gw',
    prompt: `dit ${PROMPT_MARK}`,
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT, label: 'veille b3' },
  });
  assert.equal(c1.status, 201);
  assert.deepEqual(c1.json.job.delivery, { type: 'gateway', platform: 'telegram', chatId: TG_CHAT, label: 'veille b3' });
  const jobId = c1.json.job.id;
  // exposé par GET (détail + liste) via publicJob
  assert.deepEqual((await api('GET', `/api/cron/${jobId}`)).json.job.delivery, c1.json.job.delivery);
  assert.ok((await api('GET', '/api/cron')).json.jobs.find((j) => j.id === jobId).delivery);

  // validations → 400
  const bad = (delivery) => api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 }, delivery });
  assert.equal((await bad('telegram')).status, 400); // pas un objet
  assert.equal((await bad({ type: 'web', chatId: '1' })).status, 400); // type hors whitelist
  assert.equal((await bad({ type: 'gateway', platform: 'Tel!', chatId: '1' })).status, 400); // platform hors whitelist
  assert.equal((await bad({ type: 'gateway', platform: 'slackk', chatId: '1' })).status, 400);
  assert.equal((await bad({ type: 'gateway', platform: 'telegram', chatId: '../x' })).status, 400); // chatId hors RE_ID
  assert.equal((await bad({ type: 'gateway', platform: 'telegram', chatId: 'a'.repeat(65) })).status, 400);
  assert.equal((await bad({ type: 'gateway', platform: 'telegram' })).status, 400); // chatId manquant
  assert.equal((await bad({ type: 'session', sessionId: 'session-inconnue-1234' })).status, 400); // sessionId inconnu
  assert.equal((await bad({ type: 'session', sessionId: '../evil' })).status, 400);

  // sessionId valide → accepté (delivery session liée)
  const s = await api('POST', '/api/sessions', { title: 'b3-cible' });
  assert.equal(s.status, 201);
  const c2 = await api('POST', '/api/cron', {
    name: 'b3-sess', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'session', sessionId: s.json.session.id },
  });
  assert.equal(c2.status, 201);
  assert.deepEqual(c2.json.job.delivery, { type: 'session', sessionId: s.json.session.id });

  // PUT partiel : delivery gateway → session → null (reset défaut)
  const put1 = await api('PUT', `/api/cron/${jobId}`, { delivery: { type: 'session' } });
  assert.equal(put1.status, 200);
  assert.deepEqual(put1.json.job.delivery, { type: 'session', sessionId: null });
  const put2 = await api('PUT', `/api/cron/${jobId}`, { delivery: { type: 'gateway', platform: 'discord', chatId: '555000111222333444' } });
  assert.equal(put2.status, 200);
  assert.deepEqual(put2.json.job.delivery, { type: 'gateway', platform: 'discord', chatId: '555000111222333444' });
  const put3 = await api('PUT', `/api/cron/${jobId}`, { delivery: null });
  assert.equal(put3.status, 200);
  assert.deepEqual(put3.json.job.delivery, { type: 'session', sessionId: null });
  const put4 = await api('PUT', `/api/cron/${jobId}`, { delivery: { type: 'gateway', platform: 'nope', chatId: '1' } });
  assert.equal(put4.status, 400);
  // delivery sessionId inconnu en PUT → 400
  const put5 = await api('PUT', `/api/cron/${jobId}`, { delivery: { type: 'session', sessionId: 'inconnue-99' } });
  assert.equal(put5.status, 400);

  await api('DELETE', `/api/cron/${c0.json.job.id}`);
  await api('DELETE', `/api/cron/${c2.json.job.id}`);
});

test('v9 B3 intégration — run manuel d’un job delivery gateway : 202 {runId, executionId} + sendMessage reçu côté mock Telegram + exécution enregistrée (done)', async () => {
  const c = await api('POST', '/api/cron', {
    name: 'b3-livraison',
    prompt: `rappel ${PROMPT_MARK}`,
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT, label: 'veille' },
    enabled: false, // pas de déclenchement auto pendant le test
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;
  assert.deepEqual(c.json.job.delivery, { type: 'gateway', platform: 'telegram', chatId: TG_CHAT, label: 'veille' });

  const before = tgSent.length;
  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202);
  assert.ok(run.json.runId, 'runId présent');
  assert.ok(run.json.executionId, 'executionId présent (v9 §48.3)');
  assert.ok(run.json.sessionId, 'sessionId présent');
  assert.equal(run.json.job.id, jobId);

  // livraison gateway : le mock Telegram reçoit sendMessage vers TG_CHAT avec la dernière réponse assistant
  const gotDelivery = await waitFor(() => tgSent.length > before, 10000);
  assert.ok(gotDelivery, 'sendMessage reçu côté mock Telegram');
  const last = tgSent[tgSent.length - 1];
  assert.equal(String(last.chat_id), TG_CHAT);
  assert.match(String(last.text), /pong\(rappel/);

  // exécution enregistrée : status done, manual:true, runId/executionId cohérents
  const gotExec = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jobId}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  }, 10000);
  assert.ok(gotExec, 'exécution finalisée (done) dans l’historique');
  const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions[0];
  assert.equal(ex.id, run.json.executionId);
  assert.equal(ex.jobId, jobId);
  assert.equal(ex.runId, run.json.runId);
  assert.equal(ex.sessionId, run.json.sessionId);
  assert.equal(ex.manual, true);
  assert.equal(ex.status, 'done');
  assert.ok(Number.isFinite(Date.parse(ex.startedAt)));
  assert.ok(Number.isFinite(Date.parse(ex.endedAt)));
  assert.ok(Number.isInteger(ex.durationMs) && ex.durationMs >= 0);
  assert.ok(!('error' in ex) || ex.error == null);

  // persistance P5.2 : table cron_executions dans state.db (plus de cron-executions.json), sans contenu de message
  const execFile = path.join(base, 'data', 'cron-executions.json');
  assert.ok(!fs.existsSync(execFile), 'plus de cron-executions.json (P5.2 : table cron_executions en base)');
  const { openStateDb } = await import('../src/core/db.js');
  const sdb = openStateDb(path.join(base, 'data'));
  try {
    const rows = sdb.prepare('SELECT id, result_summary, error FROM cron_executions').all();
    assert.ok(rows.some((r) => r.id === (ex.runId || ex.id)), 'exécution persistée dans cron_executions');
    assert.ok(!JSON.stringify(rows).includes(PROMPT_MARK), 'jamais de contenu de message dans cron_executions');
  } finally { sdb.close(); }

  // audit : cron.run + cron.deliver présents, jamais le contenu du prompt ni le token
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.match(audit, /cron\.run/);
  assert.match(audit, /cron\.deliver/);
  assert.ok(!audit.includes(PROMPT_MARK), 'jamais le contenu du prompt dans audit.log');
  assert.ok(!audit.includes(TG_TOKEN), 'jamais le token Telegram dans audit.log');

  // validations de la route executions
  assert.equal((await api('GET', '/api/cron/job-inconnu/executions')).status, 404);
  assert.equal((await api('GET', `/api/cron/${jobId}/executions?limit=0`)).status, 400);
  assert.equal((await api('GET', `/api/cron/${jobId}/executions?limit=501`)).status, 400);
  assert.equal((await api('GET', `/api/cron/${jobId}/executions?limit=abc`)).status, 400);
  const lim = await api('GET', `/api/cron/${jobId}/executions?limit=1`);
  assert.equal(lim.status, 200);
  assert.equal(lim.json.executions.length, 1);
  const all = await api('GET', `/api/cron/${jobId}/executions?limit=500`);
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.json.executions));

  // un 2ᵉ run manuel → 2ᵉ exécution, plus récente d'abord
  const run2 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run2.status, 202);
  await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jobId}/executions`);
    return r.json.executions.length >= 2 && r.json.executions[0].status === 'done';
  }, 10000);
  const exs = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
  assert.equal(exs.length, 2);
  assert.equal(exs[0].runId, run2.json.runId, 'récent d’abord');
  assert.equal(exs[1].runId, run.json.runId);

  // le job a aussi son history §28 + lastStatus done
  const job = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.equal(job.lastStatus, 'done');
  assert.ok(job.history.length >= 2);
  assert.equal(job.history[job.history.length - 1].runId, run2.json.runId);

  await api('DELETE', `/api/cron/${jobId}`);
  assert.equal((await api('GET', `/api/cron/${jobId}`)).status, 404);
});

test('v9 B3 intégration — 409 double run manuel (faux vibe lent) + exécution toujours enregistrée', async () => {
  const c = await api('POST', '/api/cron', {
    name: 'b3-lent',
    prompt: 'lent-b3 calcul long',
    schedule: { kind: 'interval', everySec: 3600 },
    enabled: false,
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;
  assert.deepEqual(c.json.job.delivery, { type: 'session', sessionId: null }); // défaut

  const r1 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r1.status, 202);
  // run actif sur la session cible → 409 (contrat §17.1)
  const r2 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r2.status, 409);
  assert.equal(r2.json.error, 'conflict');

  // à la fin du run lent : exécution done enregistrée, session dédiée « cron: b3-lent »
  const ok = await waitFor(async () => {
    const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
    return ex.length === 1 && ex[0].status === 'done';
  }, 10000);
  assert.ok(ok, 'exécution du run lent finalisée done');
  const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions[0];
  assert.equal(ex.runId, r1.json.runId);
  assert.equal(ex.manual, true);
  assert.ok(ex.durationMs >= 2000, 'durée cohérente avec le faux vibe lent (2,5 s)');
  const sess = await api('GET', `/api/sessions/${r1.json.sessionId}`);
  assert.equal(sess.json.session.cronJobId, jobId);
  assert.equal(sess.json.session.title, 'cron: b3-lent');

  // aucun sendMessage pour un job delivery=session (pas de livraison gateway)
  const lastSent = tgSent[tgSent.length - 1];
  assert.ok(!String(lastSent.text || '').includes('lent-b3'), 'pas de livraison gateway pour delivery=session');

  await api('DELETE', `/api/cron/${jobId}`);
});

test('v9 B3 intégration — rétrocompat : job sans champ delivery (session liée) → run vers la session existante, pas de session dédiée', async () => {
  const s = await api('POST', '/api/sessions', { title: 'b3-session-liee' });
  const sid = s.json.session.id;
  const c = await api('POST', '/api/cron', {
    name: 'b3-lien',
    prompt: 'vers session liée',
    schedule: { kind: 'interval', everySec: 3600 },
    sessionId: sid,
    delivery: { type: 'session', sessionId: sid },
    enabled: false,
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;
  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202);
  assert.equal(run.json.sessionId, sid, 'delivery.sessionId prioritaire → session liée');
  const ok = await waitFor(async () => {
    const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
    return ex.length === 1 && ex[0].status === 'done';
  }, 10000);
  assert.ok(ok);
  const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions[0];
  assert.equal(ex.sessionId, sid);
  // la session liée a bien reçu l’entry assistant du faux vibe
  const sess = await api('GET', `/api/sessions/${sid}`);
  assert.ok(sess.json.session.entries.some((e) => String(e.text || '').includes('pong(vers session')));
  await api('DELETE', `/api/cron/${jobId}`);
});

test('v9 B3 intégration — livraison vers une plateforme non configurée : le run se termine quand même (exécution done, pas de crash)', async () => {
  // l'export B2 est bien présent dans gateway.js → c'est lui qui est appelé (contrat §48.2)
  const gw = await import('../src/features/gateway.js');
  assert.equal(typeof gw.sendToPlatform, 'function', 'sendToPlatform exporté par gateway.js (§48.2)');

  // discord non configurée dans cet env (pas de DISCORD_BOT_TOKEN) → sendToPlatform → false (503 aplati)
  const c = await api('POST', '/api/cron', {
    name: 'b3-nocfg',
    prompt: 'vers discord non configure',
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'discord', chatId: '555000111222333444' },
    enabled: false,
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;
  const before = tgSent.length;
  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202);
  assert.ok(run.json.executionId);
  // le run vibe se termine normalement malgré l'échec de livraison
  const ok = await waitFor(async () => {
    const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
    return ex.length === 1 && ex[0].status === 'done';
  }, 10000);
  assert.ok(ok, 'exécution done même si la livraison gateway échoue');
  assert.equal(tgSent.length, before, 'rien envoyé sur telegram');
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.match(audit, /cron\.deliver.*failed/, 'audit de la livraison en échec (ids seuls)');
  await api('DELETE', `/api/cron/${jobId}`);
});

test('v9 B3 intégration — auth/CSRF sur les nouvelles routes (401 sans token, 403 sans X-Requested-With)', async () => {
  const c = await api('POST', '/api/cron', { name: 'b3-auth', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 }, enabled: false });
  const jobId = c.json.job.id;
  assert.equal((await api('GET', `/api/cron/${jobId}/executions`, undefined, { auth: false })).status, 401);
  assert.equal((await api('POST', `/api/cron/${jobId}/run`, {}, { xw: false })).status, 403);
  assert.equal((await api('POST', `/api/cron/${jobId}/run`, {}, { auth: false })).status, 401);
  // la route run fonctionne toujours avec le bon header
  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202);
  assert.ok(run.json.executionId);
  await api('DELETE', `/api/cron/${jobId}`);
});
