// tests/fix-p3f16.test.js — phase 3, tâche F16 (audit B13 — cron) :
//  (a) option par job `freshSession` (défaut true) : chaque exécution dans une NOUVELLE session
//      liée au job (cronJobId), l'ancienne session dédiée ARCHIVÉE (flag archived + archivedAt,
//      transcript conservé) — plus de --resume réutilisé à l'infini ; freshSession:false →
//      comportement historique (session dédiée réutilisée) ; un run encore actif sur une
//      ancienne session dédiée bloque toujours (409 manuel) ;
//  (b) hook de fin de run aussi pour le pont Mistral (ctx.mistral.onRunFinished émis dans finish()) :
//      un job sur session kind=mistral est finalisé (lastStatus 'done', exécution 'done' dans
//      l'historique) — avant, lastStatus restait bloqué à 'running' ;
//  (c) fuseau horaire par job (`timezone`, IANA, validé via Intl.DateTimeFormat) : le parseur cron
//      évalue l'expression dans ce fuseau — tests DST Europe/Paris (0 9 * * * au changement
//      d'heure, dans les DEUX sens) et trou DST America/New_York (02:30 inexistant → lendemain),
//      plus validations API (400) et persistance.
//
// Nouveau fichier de test : ports aléatoires 17000-17499 + retry (contrat §49.1, runs parallèles
// possibles) ; jamais de vrai run vibe (faux binaire headless) ; mock SSE de l'API Mistral.
// Lancer : npm test (node --test tests/*.test.js)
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
  validateTimezone,
  wallClockIn,
  epochFromWall,
} from '../src/core/cron.js';
import { createMistralBridge } from '../src/features/mistral.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);

function randomPort() {
  return 17000 + Math.floor(Math.random() * 500); // contrat §49.1 : 17000-17499
}

/* ==================== Partie 1 — tests unitaires (pur, zéro I/O) ==================== */

test('F16 unit — validateTimezone : null/défaut → null, IANA valides acceptés (trim), rejets', () => {
  assert.equal(validateTimezone(null), null);
  assert.equal(validateTimezone(undefined), null);
  assert.equal(validateTimezone(''), null);
  assert.equal(validateTimezone('   '), null);
  assert.equal(validateTimezone('Europe/Paris'), 'Europe/Paris');
  assert.equal(validateTimezone('UTC'), 'UTC');
  assert.equal(validateTimezone('  America/New_York '), 'America/New_York');
  assert.equal(validateTimezone('Etc/GMT-5'), 'Etc/GMT-5');
  assert.throws(() => validateTimezone('Not/AZone'), /timezone invalide/);
  assert.throws(() => validateTimezone('Europe/Paris/../etc'), /timezone invalide/);
  assert.throws(() => validateTimezone(42), /chaîne IANA/);
  assert.throws(() => validateTimezone('x'.repeat(65)), /trop long/);
});

test('F16 unit — wallClockIn / epochFromWall : aller-retour murale dans le fuseau (plusieurs fuseaux)', () => {
  const tzs = ['Europe/Paris', 'America/New_York', 'Asia/Tokyo', 'UTC', 'Australia/Lord_Howe', 'America/Santiago'];
  const stamps = [0, Date.UTC(2026, 2, 29, 0, 30), Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2026, 5, 15, 12, 34, 56), Date.UTC(2026, 10, 1, 5, 30)];
  for (const tz of tzs) {
    for (const ms of stamps) {
      const w = wallClockIn(tz, ms);
      assert.equal(w.dow, new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay(), 'dow = jour de la date calendaire');
      const back = epochFromWall(tz, w.year, w.month, w.day, w.hour, w.minute);
      const w2 = wallClockIn(tz, back);
      assert.deepEqual(
        [w2.year, w2.month, w2.day, w2.hour, w2.minute],
        [w.year, w.month, w.day, w.hour, w.minute],
        `aller-retour ${tz} @ ${new Date(ms).toISOString()}`
      );
    }
  }
});

test('F16 unit — nextRunFor avec timezone : « 0 9 * * * » Europe/Paris correct au changement d’heure (DST, les deux sens)', () => {
  const s = parseSchedule({ kind: 'cron', expr: '0 9 * * *' });
  // contrôle UTC (indépendant du TZ du serveur de test) : sam. 28/03/2026 12:00Z → dim. 29/03 09:00Z
  assert.equal(nextRunFor(s, Date.UTC(2026, 2, 28, 12, 0, 0), 'UTC'), Date.UTC(2026, 2, 29, 9, 0, 0));
  // Europe/Paris, passage à l'heure d'été le 29/03/2026 à 02:00→03:00 (CET→CEST) :
  // 29/03 09:00 CEST = 07:00Z — et PAS 09:00Z (ce que donnerait une évaluation en UTC)
  assert.equal(nextRunFor(s, Date.UTC(2026, 2, 28, 12, 0, 0), 'Europe/Paris'), Date.UTC(2026, 2, 29, 7, 0, 0));
  // retour à l'heure d'hiver le 25/10/2026 (CEST→CET) : 26/10 09:00 CET = 08:00Z
  assert.equal(nextRunFor(s, Date.UTC(2026, 9, 25, 12, 0, 0), 'Europe/Paris'), Date.UTC(2026, 9, 26, 8, 0, 0));
  // minute suivante exclue : à 09:00 pile Paris le 29/03, le prochain est le lendemain 07:00Z
  assert.equal(nextRunFor(s, Date.UTC(2026, 2, 29, 7, 0, 0), 'Europe/Paris'), Date.UTC(2026, 2, 30, 7, 0, 0));
  // sans timezone (tz null) → heure locale du serveur, identique à l'appel historique à 2 args
  assert.equal(nextRunFor(s, 1000), nextRunFor(s, 1000, null));
  assert.equal(nextRunFor(s, 1000, undefined), nextRunFor(s, 1000, null));
  // intervalle : le fuseau ne change rien
  assert.equal(nextRunFor({ kind: 'interval', everySec: 30 }, 1000, 'Europe/Paris'), 31000);
});

test('F16 unit — trou DST : « 30 2 * * * » America/New_York le 08/03/2026 (02:30 n’existe pas, 02:00→03:00) → lendemain 06:30Z', () => {
  const s = parseSchedule({ kind: 'cron', expr: '30 2 * * *' });
  // 08/03/2026 : 02:30 EST n'existe pas (passage à l'heure d'été) → run le 09/03 02:30 EDT = 06:30Z
  assert.equal(nextRunFor(s, Date.UTC(2026, 2, 7, 12, 0, 0), 'America/New_York'), Date.UTC(2026, 2, 9, 6, 30, 0));
  // heure ambiguë (retour à l'heure d'hiver le 01/11/2026, 01:30 existe 2×) → première occurrence 05:30Z
  const amb = parseSchedule({ kind: 'cron', expr: '30 1 * * *' });
  assert.equal(nextRunFor(amb, Date.UTC(2026, 9, 31, 12, 0, 0), 'America/New_York'), Date.UTC(2026, 10, 1, 5, 30, 0));
  // 31 février : aucun match → null dans les deux modes (pas de boucle infinie)
  const feb = parseSchedule({ kind: 'cron', expr: '0 0 31 2 *' });
  assert.equal(nextRunFor(feb, Date.UTC(2026, 0, 1)), null);
  assert.equal(nextRunFor(feb, Date.UTC(2026, 0, 1), 'Europe/Paris'), null);
  // non-régression heure locale : « 0 9 * * 1-5 » depuis lundi 5 jan 2026 10:00 local → mardi 6 jan 9h00 local
  const wk = parseSchedule({ kind: 'cron', expr: '0 9 * * 1-5' });
  const from = new Date(2026, 0, 5, 10, 0, 0, 0).getTime();
  assert.equal(nextRunFor(wk, from), new Date(2026, 0, 6, 9, 0, 0, 0).getTime());
});

test('F16 unit — createMistralBridge expose onRunFinished (contrat du hook de fin de run)', () => {
  const bridge = createMistralBridge({
    config: { mistral: { apiKey: 'k-test', base: 'http://127.0.0.1:1' } },
    store: { getSession: () => null, getEntries: () => [], saveSession: () => {}, upsertEntry: () => 1 },
    logger: null, sse: null, audit: null,
  });
  assert.equal(typeof bridge.onRunFinished, 'function', 'le pont mistral expose onRunFinished(fn) comme le pont vibe');
  assert.doesNotThrow(() => bridge.onRunFinished(() => {}));
  assert.doesNotThrow(() => bridge.onRunFinished(null)); // non-fonction ignorée
});

/* ==================== Partie 2 — intégration (serveur réel + faux vibe + mock API Mistral) ==================== */

const PROMPT_MARK = 'f16-secret-prompt'; // ne doit jamais apparaître dans audit.log / cron-executions.json

function makeEnv(base, extra = {}) {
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
    ...extra,
  };
}

// faux binaire vibe headless : --version + UNE ligne NDJSON assistant puis exit 0 ;
// si le prompt contient « lent-f16 » → attend 2,5 s (pour tester le 409 run actif)
function writeFakeVibe(base) {
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p"); const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'const write = () => process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'if (p.includes("lent-f16")) setTimeout(write, 2500); else write();\n',
    { mode: 0o755 }
  );
  return p;
}

// mock de l'API Mistral (SSE chat-completions) : un delta « pong-mistral-f16 » puis [DONE].
// Port aléatoire 17000-17499 + retry (contrat §49.1).
function startMistralMock() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        if (req.method === 'POST' && String(req.url).startsWith('/v1/agents/completions')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'pong-mistral-f16' } }] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    let attempt = 0;
    const tryListen = () => {
      attempt++;
      const port = randomPort();
      srv.once('error', (e) => {
        if (attempt >= 10) return reject(e);
        tryListen();
      });
      srv.listen(port, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        resolve({ srv, port });
      });
    };
    tryListen();
  });
}

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ')');
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // ownership : /api/meta avec NOTRE token ne répond 200 que sur le serveur de ce test
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port };
      }
    } catch { /* pas encore prêt ou port pris */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      return await bootServer(base, randomPort(), extraEnv);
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

async function waitFor(cond, timeoutMs = 10000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

function makeBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  return { base, home: fs.realpathSync(path.join(base, 'home')), data: path.join(base, 'data') };
}

let base, dataDir, srv, port, api, mistralMock;

test.before(async () => {
  const made = makeBase('vcw-p3f16-');
  base = made.base;
  dataDir = made.data;
  const fakeVibe = writeFakeVibe(base);
  mistralMock = await startMistralMock();
  const booted = await bootServerRetry(base, {
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    MISTRAL_API_KEY: 'test-key-f16', // pont mistral configuré vers le mock SSE
    VIBECODEWEB_MISTRAL_API_BASE: `http://127.0.0.1:${mistralMock.port}`,
  });
  srv = booted.srv;
  port = booted.port;
  api = apiFn(port);
});

test.after(() => {
  try { srv.kill('SIGKILL'); } catch { /* ignore */ }
  try { mistralMock.srv.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

// attend qu'une exécution du job soit finalisée 'done' (et renvoie la liste)
async function waitExecDone(jobId, count, ms = 10000) {
  const ok = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jobId}/executions?limit=500`);
    const exs = (r.json && r.json.executions) || [];
    return exs.length >= count && exs.slice(0, count).every((e) => e.status === 'done');
  }, ms);
  assert.ok(ok, `${count} exécution(s) finalisée(s) 'done' pour le job ${jobId}`);
  return (await api('GET', `/api/cron/${jobId}/executions?limit=500`)).json.executions;
}

test('F16/B13a intégration — validations freshSession/timezone (400) + défauts à la création (true / null)', async () => {
  const mk = (extra) => api('POST', '/api/cron', { name: 'f16-val', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 }, enabled: false, ...extra });
  assert.equal((await mk({ freshSession: 'oui' })).status, 400, 'freshSession non booléen → 400');
  assert.equal((await mk({ freshSession: 1 })).status, 400);
  assert.equal((await mk({ timezone: 'Not/AZone' })).status, 400, 'timezone IANA inconnu → 400');
  assert.equal((await mk({ timezone: 42 })).status, 400);
  assert.equal((await mk({ timezone: 'x'.repeat(65) })).status, 400);
  const ok1 = await mk({ freshSession: false, timezone: 'Europe/Paris' });
  assert.equal(ok1.status, 201, ok1.text);
  assert.equal(ok1.json.job.freshSession, false);
  assert.equal(ok1.json.job.timezone, 'Europe/Paris');
  const ok2 = await mk({}); // défaut
  assert.equal(ok2.status, 201);
  assert.equal(ok2.json.job.freshSession, true, 'freshSession défaut = true (F16/B13)');
  assert.equal(ok2.json.job.timezone, null, 'timezone défaut = null (heure locale, rétrocompatible)');
  // persistance des champs dans data/cron.json
  const cronJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'cron.json'), 'utf8'));
  const jobs = Array.isArray(cronJson) ? cronJson : cronJson.jobs;
  const j1 = jobs.find((j) => j.id === ok1.json.job.id);
  const j2 = jobs.find((j) => j.id === ok2.json.job.id);
  assert.equal(j1.freshSession, false);
  assert.equal(j1.timezone, 'Europe/Paris');
  assert.equal(j2.freshSession, true);
  assert.equal(j2.timezone, null);
  // PUT partiel : timezone valide accepté + recalcul de nextRunAt ; invalide → 400
  // (job réactivé le temps du test pour que nextRunAt soit recalculé, puis désactivé)
  const put = await api('PUT', `/api/cron/${ok2.json.job.id}`, { timezone: 'UTC', schedule: { kind: 'cron', expr: '0 9 * * *' }, enabled: true });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.job.timezone, 'UTC');
  assert.ok(Number.isFinite(put.json.job.nextRunAt) && put.json.job.nextRunAt > Date.now(), 'nextRunAt recalculé dans le fuseau du job');
  await api('PUT', `/api/cron/${ok2.json.job.id}`, { enabled: false });
  assert.equal((await api('PUT', `/api/cron/${ok2.json.job.id}`, { timezone: 'Bad/Zone' })).status, 400);
  assert.equal((await api('PUT', `/api/cron/${ok2.json.job.id}`, { freshSession: 'x' })).status, 400);
  // GET reflète les champs
  const got = await api('GET', `/api/cron/${ok2.json.job.id}`);
  assert.equal(got.json.job.timezone, 'UTC');
  assert.equal(got.json.job.freshSession, true);
  await api('DELETE', `/api/cron/${ok1.json.job.id}`);
  await api('DELETE', `/api/cron/${ok2.json.job.id}`);
});

test('F16/B13a intégration — freshSession (défaut true) : 2 exécutions → 2 sessions distinctes, l’ancienne archivée', async () => {
  const c = await api('POST', '/api/cron', {
    name: 'f16-fresh', prompt: `salut ${PROMPT_MARK}`,
    schedule: { kind: 'interval', everySec: 3600 }, enabled: false,
  });
  assert.equal(c.status, 201, c.text);
  const jobId = c.json.job.id;
  assert.equal(c.json.job.freshSession, true, 'défaut true');

  // 1er run manuel → session dédiée S1
  const r1 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r1.status, 202, r1.text);
  assert.ok(r1.json.sessionId && r1.json.runId && r1.json.executionId);
  const s1 = r1.json.sessionId;
  let exs = await waitExecDone(jobId, 1);
  assert.equal(exs[0].sessionId, s1);
  assert.equal(exs[0].status, 'done');
  assert.equal(exs[0].manual, true);

  // 2e run manuel → session dédiée S2 DISTINCTE (freshSession : pas de --resume à l'infini)
  const r2 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r2.status, 202, r2.text);
  const s2 = r2.json.sessionId;
  assert.notEqual(s2, s1, '2 exécutions → 2 sessions distinctes (freshSession)');
  exs = await waitExecDone(jobId, 2);
  assert.equal(exs.length, 2);
  assert.deepEqual(new Set(exs.map((e) => e.sessionId)), new Set([s1, s2]), 'chaque exécution a sa propre session');
  assert.ok(exs.every((e) => e.status === 'done'));

  // l'ancienne session dédiée est ARCHIVÉE (flag + archivedAt, transcript conservé), la nouvelle non
  const oldSess = (await api('GET', `/api/sessions/${s1}`)).json.session;
  const newSess = (await api('GET', `/api/sessions/${s2}`)).json.session;
  assert.equal(oldSess.cronJobId, jobId);
  assert.equal(oldSess.archived, true, 'ancienne session archivée');
  assert.ok(typeof oldSess.archivedAt === 'string' && Number.isFinite(Date.parse(oldSess.archivedAt)), 'archivedAt posé');
  assert.equal(newSess.cronJobId, jobId);
  assert.ok(!newSess.archived, 'session du run courant non archivée');
  assert.equal(newSess.title, 'cron: f16-fresh');
  // le transcript de l'ancienne session est conservé (pas supprimé)
  assert.ok(oldSess.entries.some((e) => String(e.text || '').includes('pong(salut')), 'transcript de l’ancienne session conservé');

  // le job est finalisé (lastStatus done, history) — via le hook vibe
  const job = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.equal(job.lastStatus, 'done');
  assert.ok(job.history.length >= 2);
  assert.equal(job.runCount, 2);

  // audit : jamais le contenu du prompt
  const audit = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.ok(!audit.includes(PROMPT_MARK), 'jamais le prompt dans audit.log');
  // P5.2 : plus de cron-executions.json — table cron_executions en base, jamais le prompt
  assert.ok(!fs.existsSync(path.join(dataDir, 'cron-executions.json')), 'plus de cron-executions.json (P5.2)');
  const { openStateDb } = await import('../src/core/db.js');
  const sdb = openStateDb(dataDir);
  try {
    const blob = JSON.stringify(sdb.prepare('SELECT id, result_summary, error FROM cron_executions').all());
    assert.ok(!blob.includes(PROMPT_MARK), 'jamais le prompt dans cron_executions');
  } finally { sdb.close(); }

  await api('DELETE', `/api/cron/${jobId}`);
});

test('F16/B13a intégration — freshSession : 409 si un run est encore actif sur l’ancienne session dédiée (pas de 2 runs parallèles)', async () => {
  const c = await api('POST', '/api/cron', {
    name: 'f16-lent', prompt: 'lent-f16 calcul long',
    schedule: { kind: 'interval', everySec: 3600 }, enabled: false,
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;
  const r1 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r1.status, 202);
  // run encore actif (faux vibe lent 2,5 s) → 409 même avec freshSession (garde sur l’ancienne session)
  const r2 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r2.status, 409, 'run actif sur la session dédiée du job → 409');
  assert.equal(r2.json.error, 'conflict');
  const exs = await waitExecDone(jobId, 1);
  assert.equal(exs[0].runId, r1.json.runId);
  assert.ok(exs[0].durationMs >= 2000, 'durée cohérente avec le faux vibe lent');
  // après la fin, un nouveau run repart bien sur une NOUVELLE session
  const r3 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r3.status, 202);
  assert.notEqual(r3.json.sessionId, r1.json.sessionId, 'run suivant → nouvelle session (freshSession)');
  await waitExecDone(jobId, 2);
  await api('DELETE', `/api/cron/${jobId}`);
});

test('F16/B13a intégration — freshSession:false (rétrocompat) : la session dédiée est RÉUTILISÉE, jamais archivée', async () => {
  const c = await api('POST', '/api/cron', {
    name: 'f16-keep', prompt: 'conserve-moi',
    schedule: { kind: 'interval', everySec: 3600 }, enabled: false, freshSession: false,
  });
  assert.equal(c.status, 201);
  assert.equal(c.json.job.freshSession, false);
  const jobId = c.json.job.id;
  const r1 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r1.status, 202);
  await waitExecDone(jobId, 1);
  const r2 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r2.status, 202);
  assert.equal(r2.json.sessionId, r1.json.sessionId, 'freshSession:false → même session réutilisée (--resume)');
  const exs = await waitExecDone(jobId, 2);
  assert.equal(new Set(exs.map((e) => e.sessionId)).size, 1);
  const sess = (await api('GET', `/api/sessions/${r1.json.sessionId}`)).json.session;
  assert.ok(!sess.archived, 'jamais archivée avec freshSession:false');
  assert.equal(sess.cronJobId, jobId);
  await api('DELETE', `/api/cron/${jobId}`);
});

test('F16/B13b intégration — job sur session kind=mistral : hook de fin de run côté pont Mistral → lastStatus done + exécution done + réponse persistée', async () => {
  // session mistral (agent managé) via le vrai chemin de création
  const s = await api('POST', '/api/sessions', { kind: 'mistral', mistralAgentId: 'ag_f16test', title: 'f16-mistral' });
  assert.equal(s.status, 201, s.text);
  const sid = s.json.session.id;
  assert.equal(s.json.session.kind, 'mistral');

  // job livré dans CETTE session (delivery session liée)
  const c = await api('POST', '/api/cron', {
    name: 'f16-mistral-job', prompt: `ping mistral ${PROMPT_MARK}`,
    schedule: { kind: 'interval', everySec: 3600 }, enabled: false,
    delivery: { type: 'session', sessionId: sid },
  });
  assert.equal(c.status, 201, c.text);
  const jobId = c.json.job.id;

  const r = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.sessionId, sid, 'run sur la session mistral liée');
  assert.ok(r.json.runId && r.json.executionId);

  // B13b : avant le fix, lastStatus restait bloqué 'running' (le pont mistral n'émettait pas
  // onRunFinished) — ici le run doit être FINALISÉ des deux côtés
  const exs = await waitExecDone(jobId, 1);
  assert.equal(exs[0].status, 'done', 'exécution finalisée (hook mistral)');
  assert.equal(exs[0].sessionId, sid);
  assert.equal(exs[0].runId, r.json.runId);
  const jobOk = await waitFor(async () => (await api('GET', `/api/cron/${jobId}`)).json.job.lastStatus === 'done', 10000);
  assert.ok(jobOk, 'lastStatus = done (et plus bloqué à running) grâce au hook onRunFinished du pont mistral');
  const job = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.ok(job.history.length >= 1 && job.history[job.history.length - 1].status === 'done');

  // la réponse assistant du run mistral est bien persistée dans la session (via le store)
  const sess = await api('GET', `/api/sessions/${sid}`);
  const entries = sess.json.session.entries || [];
  assert.ok(JSON.stringify(entries).includes('pong-mistral-f16'), 'réponse SSE du mock mistral persistée dans la session');
  // l'entrée user du run aussi
  assert.ok(JSON.stringify(entries).includes('ping mistral'), 'prompt du run persisté (entrée user)');

  // persistance exécution P5.2 : table cron_executions en base (plus de fichier JSON), sans contenu de message
  assert.ok(!fs.existsSync(path.join(dataDir, 'cron-executions.json')), 'plus de cron-executions.json (P5.2)');
  const { openStateDb } = await import('../src/core/db.js');
  const sdb = openStateDb(dataDir);
  try {
    const rows = sdb.prepare('SELECT id, result_summary, error FROM cron_executions').all();
    assert.ok(rows.length >= 1, 'exécution persistée dans cron_executions');
    assert.ok(!JSON.stringify(rows).includes(PROMPT_MARK), 'jamais le prompt dans cron_executions');
  } finally { sdb.close(); }

  await api('DELETE', `/api/cron/${jobId}`);
});
