// tests/fix-p0-cron.test.js — P0-1 (CONTRACT-P0.md) : planification cron cassée après redémarrage.
//
// Bug : load() (src/features/cron.js) appelait parseSchedule(j.schedule) pour valider mais JETAIT
// le résultat. Or schedule.parsed contient des Sets (src/core/cron.js, parseCronExpr) que
// JSON.stringify réduisait à {} dans persist(). Au rechargement, nextRunFor(job.schedule) levait
// TypeError (parsed.mon.has is not a function) :
//   - dans runJob → catch silencieux → nextRunAt=null → job JAMAIS re-planifié après redémarrage ;
//   - dans les routes PUT / toggle → 500.
//
// Fix (src/features/cron.js) :
//   1. load() affecte le résultat : j.schedule = parseSchedule(j.schedule) (auto-réparation des
//      fichiers déjà corrompus : parseSchedule re-parse depuis expr, ignore le parsed {} présent) ;
//   2. persist() sérialise une forme STRIPPÉE du schedule (scheduleForStore, même pattern que le
//      pont MCP src/mcp-tools-server.js) : parsed (Sets) reste runtime-only, jamais persisté ;
//   3. publicJob() strippe aussi parsed dans les réponses API (sinon les Sets fuiterait en {});
//   4. routes PUT et toggle : nextRunFor enveloppé dans try/catch → HttpError(400) au lieu d'un 500.
//
// Tests :
//   - unitaire (pur) : mécanisme du bug (Sets → {} via JSON → TypeError) + auto-réparation par
//     re-parse + round-trip JSON des formes strippées ;
//   - intégration (VRAI server.js en process fils, faux binaire vibe headless, mock API Telegram,
//     style tests/v9.cron.test.js) : création d'un job cron via l'API → persist() sans Sets sur
//     disque → REDÉMARRAGE simulé (serveur tué puis re-booté sur le même data dir, donc load()
//     rejoué) → le job est re-planifié et nextRunFor fonctionne sur le schedule rechargé
//     (toggle off/on, PUT enabled, run manuel → nextRunAt recalculé fini, jamais null).
//
// Contrat §49.1 : TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17500–17999 + retry, token
// unique à ce fichier, processus tués en after()/stopServer, JAMAIS de vrai run vibe. Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p0-cron.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSchedule, nextRunFor } from '../src/core/cron.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// token UNIQUE à ce fichier de test (suites parallèles : ownership au boot)
const TOKEN = 'P0CRON' + 'C'.repeat(26);
const TG_TOKEN = 'tg-token-p0-cron-test';

/* ==================== Partie 1 — unitaire (pur, zéro I/O) ==================== */

test('P0-1 unit — mécanisme du bug : parsed (Sets) → {} via JSON → TypeError ; re-parse auto-répare', () => {
  const s = parseSchedule({ kind: 'cron', expr: '0 9 * * *' });
  assert.ok(s.parsed.mon instanceof Set, 'parsed.mon est un Set en mémoire');

  // ce que l'ancien persist() écrivait : JSON.stringify réduit les Sets à {}
  const relu = JSON.parse(JSON.stringify({ kind: 'cron', expr: s.expr, parsed: s.parsed }));
  assert.deepEqual(relu.parsed.mon, {}, 'Set sérialisé en {} (mécanisme du bug)');
  assert.throws(() => nextRunFor(relu), TypeError, 'nextRunFor lève TypeError sur le schedule rechargé corrompu');

  // le fix load() : parseSchedule ré-affecté → re-parse depuis expr, ignore le parsed {} présent
  const repaired = parseSchedule(relu);
  assert.ok(repaired.parsed.mon instanceof Set, 're-parse restaure de vrais Sets');
  assert.ok(Number.isFinite(nextRunFor(repaired, Date.now())), 'nextRunFor fonctionne après re-parse');

  // forme strippée (ce que persist() écrit après fix) : round-trip JSON sans perte
  const stripped = JSON.parse(JSON.stringify({ kind: 'cron', expr: s.expr }));
  assert.deepEqual(stripped, { kind: 'cron', expr: '0 9 * * *' });
  assert.ok(Number.isFinite(nextRunFor(parseSchedule(stripped), Date.now())), 'nextRunFor OK sur la forme strippée rechargée');

  // formes sans parsed (interval/once) : round-trip JSON intact
  assert.deepEqual(JSON.parse(JSON.stringify(parseSchedule({ kind: 'interval', everySec: 300 }))), { kind: 'interval', everySec: 300 });
  const once = parseSchedule({ kind: 'once', runAt: Date.now() + 3_600_000 });
  assert.deepEqual(JSON.parse(JSON.stringify(once)), { kind: 'once', runAt: once.runAt });
});

/* ==================== Partie 2 — intégration (vrai serveur + redémarrage) ==================== */

// contrat §49.1 — ports aléatoires 17500–17999 + retry (plage distincte des autres fichiers)
function randomPort() {
  return 17500 + Math.floor(Math.random() * 500);
}

let base;
let vibeHomeDir;
let fakeVibe;
let tgServer;
let tgPort;
let server;
let port;
let api;
let jobId;

const cronFile = () => path.join(base, 'data', 'cron.json');

/* ---------- mock API Telegram (le gateway poller tourne, aucune livraison attendue) ---------- */
function startTgMock() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const method = u.pathname.split('/').filter(Boolean)[1] || '';
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (method === 'getUpdates') return json({ ok: true, result: [] });
      if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true } });
      if (method === 'sendMessage' || method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => json({ ok: true, result: { message_id: 1 } }));
        return;
      }
      json({ ok: false }, 404);
    });
    let attempt = 0;
    const tryListen = () => {
      attempt++;
      const p = randomPort();
      srv.once('error', (e) => {
        if (attempt >= 10) return reject(e);
        tryListen();
      });
      srv.listen(p, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        resolve({ srv, port: p });
      });
    };
    tryListen();
  });
}

/* ---------- faux binaire vibe headless (JAMAIS de vrai run vibe) ---------- */
function writeFakeVibe(dir) {
  const p = path.join(dir, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p0cron\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const text = "pong(" + p.slice(0, 60) + ")";\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fake-sess-p0", turnId: "t1", type: "message", role: "assistant", text }) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  return p;
}

function serverEnv(p) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(p),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0', // pas de mini-run auto (déterministe)
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0',
  };
}

/* ---------- boot du vrai serveur (port aléatoire + retry, ownership via token) ---------- */
async function bootServer() {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const p = randomPort();
    const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(p), stdio: ['ignore', 'pipe', 'pipe'] });
    const logFile = path.join(base, `server-${p}-${Date.now()}.log`);
    const w = fs.createWriteStream(logFile);
    srv.stdout.on('data', (d) => w.write(d));
    srv.stderr.on('data', (d) => w.write(d));
    const t0 = Date.now();
    try {
      for (;;) {
        if (srv.exitCode !== null) throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
        try {
          const r = await fetch(`http://127.0.0.1:${p}/api/health`);
          if (r.ok) {
            // ownership : GET /api/cron authentifié → 200 seulement sur NOTRE serveur (token unique)
            const m = await fetch(`http://127.0.0.1:${p}/api/cron`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            if (m.status === 200) return { srv, port: p };
          }
        } catch { /* pas prêt */ }
        if (Date.now() - t0 > 20000) throw new Error(`boot timeout port ${p} — voir ${logFile}`);
        await new Promise((r) => setTimeout(r, 150));
      }
    } catch (e) {
      lastErr = e;
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
  throw lastErr;
}

async function stopServer(srv) {
  if (!srv) return;
  try { srv.kill('SIGKILL'); } catch { /* ignore */ }
  await new Promise((r) => {
    if (srv.exitCode !== null) return r();
    srv.once('exit', r);
    setTimeout(r, 5000);
  });
}

function apiFn(p) {
  return async (method, pathname, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${p}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p0-cron-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fakeVibe = writeFakeVibe(base);
  const tg = await startTgMock();
  tgServer = tg.srv;
  tgPort = tg.port;
  const booted = await bootServer();
  server = booted.srv;
  port = booted.port;
  api = apiFn(port);
});

test.after(async () => {
  await stopServer(server);
  try { if (tgServer) tgServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('P0-1 int — création via API : persist() ne sérialise PAS les Sets (aucune clé parsed dans cron.json)', async () => {
  // expr peu fréquente (1er janvier 9h) : le tick de 10 s ne déclenchera jamais le job pendant le test
  const c = await api('POST', '/api/cron', {
    name: 'p0-restart',
    prompt: 'rappel P0CRON {{now}}',
    schedule: { kind: 'cron', expr: '0 9 1 1 *' },
  });
  assert.equal(c.status, 201, c.text);
  jobId = c.json.job.id;
  assert.deepEqual(c.json.job.schedule, { kind: 'cron', expr: '0 9 1 1 *' }, 'réponse API sans parsed (runtime-only)');
  assert.ok(Number.isFinite(c.json.job.nextRunAt) && c.json.job.nextRunAt > Date.now(), 'nextRunAt calculé à la création');

  // sur disque : la forme strippée, jamais les Sets (avant fix : "parsed":{} dans cron.json)
  const raw = fs.readFileSync(cronFile(), 'utf8');
  assert.ok(!raw.includes('"parsed"'), 'cron.json ne contient aucune clé "parsed" (Sets jamais sérialisés)');
  const disk = JSON.parse(raw).jobs.find((j) => j.id === jobId);
  assert.ok(disk, 'job présent dans data/cron.json');
  assert.deepEqual(disk.schedule, { kind: 'cron', expr: '0 9 1 1 *' }, 'schedule persisté sous forme strippée');
  assert.ok(Number.isFinite(disk.nextRunAt), 'nextRunAt persisté');
});

test('P0-1 int — après REDÉMARRAGE : job re-planifié, nextRunFor fonctionne sur le schedule rechargé (toggle, PUT, run manuel)', { timeout: 180000 }, async () => {
  // simule un redémarrage : serveur tué puis NOUVEAU boot sur le MÊME data dir → load() rejoué
  await stopServer(server);
  const booted = await bootServer();
  server = booted.srv;
  port = booted.port;
  api = apiFn(port);

  // le job rechargé est intact, toujours planifié
  const g = await api('GET', `/api/cron/${jobId}`);
  assert.equal(g.status, 200, g.text);
  assert.deepEqual(g.json.job.schedule, { kind: 'cron', expr: '0 9 1 1 *' }, 'schedule rechargé sous forme strippée');
  assert.equal(g.json.job.enabled, true);
  assert.ok(Number.isFinite(g.json.job.nextRunAt), 'nextRunAt valide après rechargement');

  // toggle off puis on : nextRunFor(schedule rechargé) — avec le bug, le toggle ON levait
  // TypeError (parsed={}) → 500
  const t1 = await api('POST', `/api/cron/${jobId}/toggle`, {});
  assert.equal(t1.status, 200, t1.text);
  assert.equal(t1.json.job.enabled, false);
  assert.equal(t1.json.job.nextRunAt, null);
  const t2 = await api('POST', `/api/cron/${jobId}/toggle`, {});
  assert.equal(t2.status, 200, `toggle ON après redémarrage (500 avec le bug) : ${t2.text}`);
  assert.equal(t2.json.job.enabled, true);
  assert.ok(Number.isFinite(t2.json.job.nextRunAt) && t2.json.job.nextRunAt > Date.now(), 're-planifié après toggle ON');

  // PUT enabled false/true : même chemin nextRunFor sur le schedule rechargé (500 avec le bug)
  const p1 = await api('PUT', `/api/cron/${jobId}`, { enabled: false });
  assert.equal(p1.status, 200, p1.text);
  const p2 = await api('PUT', `/api/cron/${jobId}`, { enabled: true });
  assert.equal(p2.status, 200, `PUT enabled après redémarrage (500 avec le bug) : ${p2.text}`);
  assert.ok(Number.isFinite(p2.json.job.nextRunAt), 'nextRunAt recalculé après PUT');

  // run manuel : runJob recalcule nextRunAt via nextRunFor(job.schedule) — avec le bug, le
  // catch silencieux posait nextRunAt=null → job JAMAIS re-planifié après redémarrage
  const r = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(r.status, 202, r.text);
  const after = await api('GET', `/api/cron/${jobId}`);
  assert.equal(after.status, 200, after.text);
  assert.ok(
    Number.isFinite(after.json.job.nextRunAt) && after.json.job.nextRunAt > Date.now(),
    `job re-planifié après run post-redémarrage (nextRunAt=${after.json.job.nextRunAt}) — null avec le bug`
  );

  // persist() reste strippé après toutes ces écritures (toggle/PUT/run/save du hook)
  const raw = fs.readFileSync(cronFile(), 'utf8');
  assert.ok(!raw.includes('"parsed"'), 'toujours aucune clé "parsed" dans cron.json après toggle/PUT/run');

  await api('DELETE', `/api/cron/${jobId}`);
  assert.equal((await api('GET', `/api/cron/${jobId}`)).status, 404);
});
