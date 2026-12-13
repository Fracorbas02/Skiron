// tests/fix-p3ccron.test.js — vague 3c, résidu B6 (MEDIUM) dans src/features/cron.js :
// hook onRunFinished — « const runId = execRunId || job.lastRunId || null; » livrait (delivery
// gateway + deliver historique + extraction du contenu) même quand AUCUNE exécution pendante ne
// correspondait à la session qui finissait (execRunId === null, ex. run lancé HORS cron sur une
// session liée au job via sessionId/delivery.sessionId, sans pendingExecution) : le fallback sur
// job.lastRunId livrait une 2ᵉ fois la réponse d'un ANCIEN run (double livraison).
// FIX B6 strict : livraison + extraction UNIQUEMENT si execRunId est non null (exécution pendante
// de CETTE session vient d'être finalisée) ; runId = execRunId sans fallback pour la livraison.
// Si execRunId est null : history/status finalisés, AUCUNE livraison.
//
// TEST 1 : job cron delivery gateway, 1er run cron (livraison normale, pose lastRunId + contenu
//          d'ancien run), puis run lancé HORS cron (POST /api/sessions/:id/messages) sur la session
//          liée au job → finish : 0 appel d'envoi côté faux serveur gateway (pas de double
//          livraison), lastStatus/history enregistrés, aucun contenu d'ancien run livré.
// TEST 2 : exécution pendante normale (POST /api/cron/:id/run) → livraison du run COURANT
//          (runId === execRunId, texte = réponse de CE run, une seule livraison).
//
// Intégration par les VRAIS chemins : boot du vrai server.js en process fils, mock de l'API
// Telegram (faux serveur gateway local), FAUX binaire vibe headless (jamais de vrai run vibe).
// TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17000–17499 + retry (contrat §49.1), fils tués
// en after(). Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p3ccron.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const TG_TOKEN = 'tg-token-p3ccron-test';
const TG_CHAT = '424242'; // chatId de livraison du job 1
const TG_CHAT2 = '777001'; // chatId de livraison du job 2 (test 2)
// marques dans les prompts — le faux vibe les recopie dans sa réponse « pong(...) » ; elles ne
// doivent JAMAIS apparaître dans audit.log / cron-executions.json (jamais de contenu de message)
const MARK_RUN1 = 'MARK1-premier-run';
const MARK_WEB = 'MARK2-hors-cron';
const MARK_RUN3 = 'MARK3-run-courant';

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

let base;
let vibeHomeDir;
let fakeVibe;
let server;
let BASE;
let tgServer;
let tgPort;
const tgSent = []; // sendMessage reçus côté faux serveur gateway (mock Telegram)
const tgQueue = []; // updates en attente de polling (non utilisés, le poller tourne à vide)

/* ---------- faux serveur gateway : mock de l'API Telegram (port aléatoire 17000–17499 + retry) ---------- */
function startTgMock() {
  return new Promise((resolve, reject) => {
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
    let lastErr = null;
    let attempt = 0;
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
        resolve({ srv, port });
      });
    };
    tryListen();
  });
}

/* ---------- boot du vrai serveur (port aléatoire 17000–17499 + retry, ownership via /api/meta) ---------- */
function serverEnv(port) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(port),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0', // pas de mini-run auto (déterministe)
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    // pairing désactivé : ces tests vérifient la LIVRAISON elle-même (le gate vit dans
    // tests/fix-S1.test.js / tests/v9.pairing.test.js / tests/fix-S3.test.js)
    VIBECODEWEB_PAIRING: '0',
  };
}

async function spawnServer() {
  const logFile = path.join(base, 'server.log');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const port = randomPort(); // contrat §49.1 : 17000–17499 avec retry
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: serverEnv(port),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = fs.createWriteStream(logFile);
    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const deadline = Date.now() + 8000;
      let ok = false;
      while (Date.now() < deadline && !ok) {
        if (child.exitCode !== null) break;
        try {
          const h = await fetch(`${baseUrl}/api/health`);
          if (h.ok) {
            // ownership : /api/meta avec NOTRE token ne répond 200 que sur NOTRE serveur
            const m = await fetch(`${baseUrl}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            if (m.status === 200) ok = true;
          }
        } catch { /* pas prêt ou port squatté */ }
        if (!ok) await new Promise((r) => setTimeout(r, 150));
      }
      if (ok) {
        server = child;
        BASE = baseUrl;
        return;
      }
      lastErr = new Error(`port ${port} non utilisable`);
    } catch (e) {
      lastErr = e;
    }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
}

async function api(method, p, body) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

async function waitFor(cond, timeoutMs = 15000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

function auditLog() {
  return fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
}
function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3ccron-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe headless : émet UNE entry assistant « pong(<prompt>) » avec un id UNIQUE
  // par émission (sinon l'upsert par entry_id écraserait l'entry du run précédent et le run_id
  // en base ne distinguerait plus les runs) ; exit 0 → state 'done'
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const id = "e-" + process.pid + "-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);\n' +
      'const entry = { id, sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  const mock = await startTgMock();
  tgServer = mock.srv;
  tgPort = mock.port;
  await spawnServer();
});

test.after(() => {
  try { if (server) server.kill('SIGTERM'); } catch { /* ignore */ }
  try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ }
  try { tgServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('P3c B6 résidu — session liée sans pendingExecution : finish du run → 0 envoi gateway, history/status finalisés, aucun contenu d’ancien run livré', async () => {
  // job avec delivery gateway (telegram → faux serveur local), désactivé (pas de run auto)
  const c = await api('POST', '/api/cron', {
    name: 'p3c-b6-liaison',
    prompt: `premier run ${MARK_RUN1}`,
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT, label: 'veille p3c' },
    enabled: false,
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;
  assert.deepEqual(c.json.job.delivery, { type: 'gateway', platform: 'telegram', chatId: TG_CHAT, label: 'veille p3c' });

  // 1er run cron manuel → exécution pendante → livraison normale du run courant + pose de
  // job.lastRunId et du contenu de l'« ancien run » en base (run_id = run1)
  const run1 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run1.status, 202);
  assert.ok(run1.json.runId && run1.json.executionId && run1.json.sessionId);
  const sessionId = run1.json.sessionId; // session dédiée du job (cronJobId = jobId)

  const gotDelivery1 = await waitFor(() => tgSent.length > 0, 15000);
  assert.ok(gotDelivery1, 'livraison normale du 1er run reçue côté faux serveur gateway');
  const sentAfterRun1 = tgSent.length;
  assert.equal(String(tgSent[sentAfterRun1 - 1].chat_id), TG_CHAT);
  assert.match(String(tgSent[sentAfterRun1 - 1].text), new RegExp(MARK_RUN1), 'texte livré = réponse DU 1er run');

  const jobAfterRun1 = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.equal(jobAfterRun1.lastStatus, 'done');
  assert.equal(jobAfterRun1.lastRunId, run1.json.runId, 'lastRunId posé (run de l’ancien run)');
  assert.equal(jobAfterRun1.history.length, 1);
  assert.equal(jobAfterRun1.history[0].runId, run1.json.runId);
  const ex1 = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
  assert.equal(ex1.length, 1);
  assert.equal(ex1[0].status, 'done');
  assert.equal(ex1[0].runId, run1.json.runId);
  assert.equal(ex1[0].sessionId, sessionId);

  // lie explicitement le job à sa session dédiée (champ sessionId ; delivery reste gateway) :
  // la session est désormais « liée » au job
  const put = await api('PUT', `/api/cron/${jobId}`, { sessionId });
  assert.equal(put.status, 200);
  assert.equal(put.json.job.sessionId, sessionId);
  assert.equal(put.json.job.delivery.type, 'gateway', 'delivery gateway conservée');

  // run lancé HORS cron sur la session liée (POST /api/sessions/:id/messages) → AUCUNE
  // exécution pendante (pendingExecution) pour ce run quand il finira
  const web = await api('POST', `/api/sessions/${sessionId}/messages`, { text: `hors cron ${MARK_WEB}` });
  assert.equal(web.status, 202);
  assert.ok(web.json.runId);
  assert.notEqual(web.json.runId, run1.json.runId, 'run hors cron distinct du run cron');

  // le hook onRunFinished DOIT finaliser ce run (history/status) même sans pendingExecution
  const gotHistory2 = await waitFor(async () => {
    const j = (await api('GET', `/api/cron/${jobId}`)).json.job;
    return j && Array.isArray(j.history) && j.history.length >= 2 && j.lastStatus === 'done';
  }, 15000);
  assert.ok(gotHistory2, 'history/status finalisés pour le run hors cron (sans pendingExecution)');
  const jobAfterWeb = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.equal(jobAfterWeb.lastStatus, 'done', 'lastStatus enregistré');
  assert.equal(jobAfterWeb.history.length, 2, '2 entrées d’historique (run cron + run hors cron)');
  // l’exécution pendante du 1er run a bien été finalisée une seule fois ; aucune exécution
  // pendante n’a été créée pour le run hors cron
  const exs = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
  assert.equal(exs.length, 1, 'toujours UNE seule exécution enregistrée (le run hors cron n’en crée pas)');
  assert.equal(exs[0].runId, run1.json.runId);

  // B6 strict : AUCUNE livraison pour le run hors cron — on attend 2,5 s : si le code livrait
  // (bug : fallback runId = job.lastRunId = run1), le sendMessage de l’ancien run arriverait ici
  const gotExtraSend = await waitFor(() => tgSent.length > sentAfterRun1, 2500);
  assert.equal(gotExtraSend, false, '0 appel d’envoi côté faux serveur gateway après le run hors cron (pas de double livraison)');
  assert.equal(tgSent.length, sentAfterRun1, 'aucun sendMessage supplémentaire');
  for (const m of tgSent) {
    assert.doesNotMatch(String(m.text), new RegExp(MARK_WEB), 'jamais le contenu du run hors cron livré');
  }
  // un seul cron.deliver audité (le run cron légitime) — jamais de contenu de message en audit
  const audit = auditLog();
  assert.equal(countOccurrences(audit, 'cron.deliver'), 1, 'une seule livraison auditée (run cron), pas de 2e livraison');
  assert.ok(!audit.includes(MARK_RUN1) && !audit.includes(MARK_WEB), 'jamais le contenu des prompts dans audit.log');
  assert.ok(!audit.includes(TG_TOKEN), 'jamais le token Telegram dans audit.log');
  // P5.2 : plus de cron-executions.json — table cron_executions dans state.db, jamais de contenu de message
  const execFile = path.join(base, 'data', 'cron-executions.json');
  assert.ok(!fs.existsSync(execFile), 'plus de cron-executions.json (P5.2 : table cron_executions)');
  const { openStateDb } = await import('../src/core/db.js');
  const sdb = openStateDb(path.join(base, 'data'));
  try {
    const rows = sdb.prepare('SELECT id, result_summary, error FROM cron_executions').all();
    assert.ok(rows.some((r) => r.id === (exs[0].runId || exs[0].id)), 'exécution persistée dans cron_executions');
    const blob = JSON.stringify(rows);
    assert.ok(!blob.includes(MARK_RUN1) && !blob.includes(MARK_WEB), 'jamais de contenu de message dans cron_executions');
  } finally { sdb.close(); }

  await api('DELETE', `/api/cron/${jobId}`);
  assert.equal((await api('GET', `/api/cron/${jobId}`)).status, 404);
});

test('P3c B6 — exécution pendante normale : livraison du run COURANT (runId === execRunId), une seule fois', async () => {
  const c = await api('POST', '/api/cron', {
    name: 'p3c-b6-courant',
    prompt: `run courant ${MARK_RUN3}`,
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT2 },
    enabled: false,
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;

  const sentBefore = tgSent.length;
  const run3 = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run3.status, 202);
  assert.ok(run3.json.runId && run3.json.executionId && run3.json.sessionId);

  // livraison du run courant : le faux serveur gateway reçoit le sendMessage avec la réponse DE CE run
  const gotDelivery = await waitFor(() => tgSent.length > sentBefore, 15000);
  assert.ok(gotDelivery, 'sendMessage reçu côté faux serveur gateway');
  const last = tgSent[tgSent.length - 1];
  assert.equal(String(last.chat_id), TG_CHAT2);
  assert.match(String(last.text), new RegExp(MARK_RUN3), 'texte livré = réponse DU run courant (pas un ancien run)');

  // exécution pendante finalisée : runId === execRunId === runId du run lancé
  const gotExec = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jobId}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  }, 15000);
  assert.ok(gotExec, 'exécution finalisée (done)');
  const exs = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
  assert.equal(exs[0].runId, run3.json.runId, 'runId de l’exécution pendante === runId du run lancé (execRunId)');
  assert.equal(exs[0].sessionId, run3.json.sessionId);
  assert.equal(exs[0].id, run3.json.executionId);
  assert.equal(exs[0].manual, true);

  // history du job : dernière entrée = ce run ; lastStatus done
  const job = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.equal(job.lastStatus, 'done');
  assert.equal(job.lastRunId, run3.json.runId);
  assert.equal(job.history[job.history.length - 1].runId, run3.json.runId);
  assert.equal(job.history.length, 1);

  // une SEULE livraison pour ce run (pas de double) : on laisse passer 1,5 s, rien de plus ne doit arriver
  const gotExtra = await waitFor(() => tgSent.length > sentBefore + 1, 1500);
  assert.equal(gotExtra, false, 'une seule livraison pour le run courant');
  assert.equal(tgSent.length, sentBefore + 1);

  // audit : cron.run + cron.deliver présents, jamais de contenu
  const audit = auditLog();
  assert.match(audit, /cron\.run/);
  assert.ok(!audit.includes(MARK_RUN3), 'jamais le contenu du prompt dans audit.log');
  assert.ok(!audit.includes(TG_TOKEN), 'jamais le token dans audit.log');

  await api('DELETE', `/api/cron/${jobId}`);
  assert.equal((await api('GET', `/api/cron/${jobId}`)).status, 404);
});
