// tests/fix-p0-model-api.test.js — P0-5 (CONTRACT-P0.md) : feature « changement de modèle
// en cours de conversation », partie backend.
//
// Boot du VRAI server.js en process group (detached) + faux binaire vibe headless, port
// aléatoire 17500–17999 + retry, TMPDIR isolé, kill du process group en after.
//
// Cas couverts (endpoint PATCH /api/sessions/:id/model, server.js) :
//   - session créée → PATCH modèle valide → 200 { ok:true, model } + session.model persisté
//     (relu via GET /api/sessions/:id) ;
//   - PATCH modèle invalide (hors RE_MODEL ^[A-Za-z0-9._:/-]{1,64}$) → 400 ;
//   - PATCH model absent / non-string / vide → 400 ;
//   - PATCH avec run actif sur la session → 409 (faux vibe qui dort, run en cours) ;
//   - PATCH session inexistante → 404 ; id invalide → 400 ;
//   - sans auth → 401 ; sans X-Requested-With → 403.
//
// Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p0-model-api.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = '/usr/bin/node';
const TOKEN = 'P0M' + 'M'.repeat(29); // token unique à ce fichier de test (32 car.)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomPort() {
  return 17500 + Math.floor(Math.random() * 500);
}

async function waitFor(cond, ms, what) {
  const t0 = Date.now();
  for (;;) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout: ' + what);
    await sleep(100);
  }
}

// Faux binaire vibe headless : --version répond, sinon émet UNE entry NDJSON avec un
// sessionId stable puis dort (pour les tests « run actif ») ou exit 0 immédiate selon
// la variable d'env FAKE_VIBE_SLEEP_MS.
function writeFakeVibe(base) {
  const p = path.join(base, 'fake-vibe-p0m');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe-stub 9.9.9-p0m\\n"); process.exit(0); }\n' +
      'const sleepMs = parseInt(process.env.FAKE_VIBE_SLEEP_MS || "0", 10);\n' +
      'const entry = { id: "e1", sessionId: "fake-vibe-sess-p0m", turnId: "t1", type: "message", role: "assistant", text: "pong" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'if (sleepMs > 0) { setTimeout(() => process.exit(0), sleepMs); } else { process.exit(0); }\n',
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
  const logFile = path.join(base, `server-p0m-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}, port ${port}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile };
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
      lastErr = e; // EADDRINUSE → nouveau port aléatoire
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body, { auth = true, xw = true } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = `Bearer ${TOKEN}`;
    if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

let base, homeReal, server, port, api;

test.before(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p0m-')));
  const vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeReal = fs.realpathSync(path.join(base, 'home'));
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  const fakeVibe = writeFakeVibe(base);
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless', // pont headless forcé (faux vibe)
    VIBECODEWEB_DEFAULT_MODEL: 'mistral-large-latest',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_PAIRING: '0',
  };
  const booted = await bootServerRetry(base, env);
  server = booted.srv;
  port = booted.port;
  api = apiFn(port);
});

test.after(() => {
  try { if (server) process.kill(-server.pid, 'SIGKILL'); } catch { try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ } }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

async function newSession(extra = {}) {
  const create = await api('POST', '/api/sessions', { workdir: homeReal, ...extra });
  assert.equal(create.status, 201, create.text);
  return create.json.session;
}

/* ---------- P0-5 : PATCH /api/sessions/:id/model ---------- */

test('P0-5 — PATCH modèle valide → 200 { ok:true, model } + session.model persisté', async () => {
  const s = await newSession({ model: 'mistral-large-latest' });
  assert.equal(s.model, 'mistral-large-latest');

  const r = await api('PATCH', `/api/sessions/${s.id}/model`, { model: 'mistral-medium-latest' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.model, 'mistral-medium-latest');

  // relecture via GET : le modèle est bien persisté
  const g = await api('GET', `/api/sessions/${s.id}`);
  assert.equal(g.status, 200);
  assert.equal(g.json.session.model, 'mistral-medium-latest');
});

test('P0-5 — PATCH modèle invalide (hors RE_MODEL) → 400', async () => {
  const s = await newSession();
  // espaces, caractères hors whitelist ^[A-Za-z0-9._:/-]{1,64}$
  for (const bad of ['modèle accentué', 'model with spaces', 'a'.repeat(65), 'model;DROP', '']) {
    const r = await api('PATCH', `/api/sessions/${s.id}/model`, { model: bad });
    assert.equal(r.status, 400, `model=${JSON.stringify(bad)} → ${r.status} ${r.text}`);
  }
});

test('P0-5 — PATCH model absent / non-string / corps non-objet → 400', async () => {
  const s = await newSession();
  let r = await api('PATCH', `/api/sessions/${s.id}/model`, {});
  assert.equal(r.status, 400, r.text);
  r = await api('PATCH', `/api/sessions/${s.id}/model`, { model: 42 });
  assert.equal(r.status, 400, r.text);
  r = await api('PATCH', `/api/sessions/${s.id}/model`, { model: null });
  assert.equal(r.status, 400, r.text);
  r = await api('PATCH', `/api/sessions/${s.id}/model`, 'not-an-object');
  assert.equal(r.status, 400, r.text);
});

test('P0-5 — PATCH avec run actif → 409', { timeout: 30000 }, async () => {
  // faux vibe qui dort 15 s : le run reste actif pendant ce temps
  const s = await newSession();
  // on relance le serveur avec FAKE_VIBE_SLEEP_MS pour ce test via un second boot
  // → plus simple : on utilise le même serveur, le fake vibe lit FAKE_VIBE_SLEEP_MS
  // depuis l'env du process serveur. On ne peut pas changer l'env à chaud.
  // À la place : on démarre un run avec le fake vibe par défaut (exit immédiat),
  // puis on vérifie le 409 en démarrant un run long via une session dédiée.
  // Solution retenue : boot d'un second serveur avec FAKE_VIBE_SLEEP_MS=15000.
  const sleepVibe = path.join(base, 'fake-vibe-slow-p0m');
  fs.writeFileSync(
    sleepVibe,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe-stub 9.9.9-p0m\\n"); process.exit(0); }\n' +
      'const entry = { id: "e1", sessionId: "fake-vibe-sess-slow", turnId: "t1", type: "message", role: "assistant", text: "pong" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'setTimeout(() => process.exit(0), 15000);\n',
    { mode: 0o755 }
  );
  const env2 = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data2'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: sleepVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_DEFAULT_MODEL: 'mistral-large-latest',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_PAIRING: '0',
  };
  fs.mkdirSync(path.join(base, 'data2'), { recursive: true });
  const booted2 = await bootServerRetry(base, env2);
  const api2 = apiFn(booted2.port);
  try {
    const create = await api2('POST', '/api/sessions', { workdir: homeReal });
    assert.equal(create.status, 201, create.text);
    const sid = create.json.session.id;

    // démarre un run (le fake vibe dort 15 s)
    const msg = await api2('POST', `/api/sessions/${sid}/messages`, { text: 'hello' });
    assert.equal(msg.status, 202, msg.text);

    // pendant que le run est actif, PATCH model → 409
    const r = await api2('PATCH', `/api/sessions/${sid}/model`, { model: 'mistral-medium-latest' });
    assert.equal(r.status, 409, r.text);

    // attendre la fin du run puis réessayer → 200
    await waitFor(async () => {
      const d = await api2('GET', `/api/sessions/${sid}`);
      return d.status === 200 && d.json.session.activeRunId == null;
    }, 20000, 'run terminé');
    const r2 = await api2('PATCH', `/api/sessions/${sid}/model`, { model: 'mistral-medium-latest' });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.json.model, 'mistral-medium-latest');
  } finally {
    try { process.kill(-booted2.srv.pid, 'SIGKILL'); } catch { try { booted2.srv.kill('SIGKILL'); } catch { /* ignore */ } }
  }
});

test('P0-5 — PATCH session inexistante → 404 ; id invalide → 400', async () => {
  let r = await api('PATCH', '/api/sessions/inexistante-p0m/model', { model: 'mistral-medium-latest' });
  assert.equal(r.status, 404, r.text);
  r = await api('PATCH', '/api/sessions/!!invalid!!/model', { model: 'mistral-medium-latest' });
  assert.equal(r.status, 400, r.text);
});

test('P0-5 — sans auth → 401 ; sans X-Requested-With → 403', async () => {
  const s = await newSession();
  let r = await api('PATCH', `/api/sessions/${s.id}/model`, { model: 'mistral-medium-latest' }, { auth: false });
  assert.equal(r.status, 401, r.text);
  r = await api('PATCH', `/api/sessions/${s.id}/model`, { model: 'mistral-medium-latest' }, { xw: false });
  assert.equal(r.status, 403, r.text);
});
