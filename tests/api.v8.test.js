// tests/api.v8.test.js — test d'intégration HTTP de l'addendum v8 (node:test, zéro dep) :
// boot du vrai serveur (process fils, port fixe de test, data/home temporaires) puis appels fetch :
// login, CRUD /api/cron, CRUD /api/skills, /api/sessions/search + /export, audit sans secret,
// et pont MCP (tools/list + tools/call vcw_cron_list / vcw_skills_list / vcw_skills_read).
// Lancer : npm test (node --test tests/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStateDb } from '../src/core/db.js'; // P2.10b — state.db = source unique des sessions (plus de lecture de sessions.json)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18923;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'T'.repeat(32);
const TG_TOKEN = 'test-bot-token-123';

let base; // répertoire temporaire racine
let server; // process fils server.js
let vibeHomeDir;
let tgServer; // mock de l'API Telegram
let tgPort;
const tgQueue = []; // updates en attente côté mock getUpdates
const tgSent = []; // sendMessage reçus côté mock
const tgActions = []; // sendChatAction reçus côté mock (v8 §35 « écrit… »)
let dcServer; // mock de l'API Discord
let dcPort;
const dcQueue = []; // messages en attente côté mock GET messages
const dcTyping = []; // salons ayant reçu POST /typing (v8 §35)
const dcSent = []; // POST messages reçus côté mock
const DC_TOKEN = 'dc-bot-token-456';
const DC_CHANNEL = '555000111222333444';
let slackServer; // mock de l'API Slack
let slackPort;
const slackQueue = []; // messages en attente côté mock conversations.history
const slackSent = []; // chat.postMessage reçus côté mock
const SLACK_TOKEN = 'xoxb-test-token-789';
const SLACK_CHANNEL = 'C0123456789AB';
let waServer; // mock de l'API Graph (WhatsApp)
let waPort;
const waSent = []; // POST /<phoneId>/messages reçus côté mock
const WA_TOKEN = 'wa-access-token-000';
const WA_PHONE_ID = '1234567890';
const WA_VERIFY = 'wa-verify-111';
const WA_SECRET = 'wa-secret-222';
const WA_USER = '33612345678';

function startWaMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && u.pathname === `/${WA_PHONE_ID}/messages`) {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { waSent.push(JSON.parse(b)); } catch { /* ignore */ }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.1' }] }));
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function startSlackMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const method = u.pathname.split('/').filter(Boolean)[0] || '';
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (method === 'auth.test') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => json({ ok: true, user_id: 'B1', team: 'T' }));
        return;
      }
      if (req.method === 'GET' && method === 'conversations.history') {
        return json({ ok: true, messages: slackQueue.splice(0, slackQueue.length) });
      }
      if (req.method === 'POST' && method === 'chat.postMessage') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { slackSent.push(JSON.parse(b)); } catch { /* ignore */ }
          json({ ok: true, ts: '1' });
        });
        return;
      }
      json({ ok: false, error: 'not found' }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function startDiscordMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean);
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && parts[0] === 'users' && parts[1] === '@me') {
        return json({ id: 'bot-1', username: 'vcw-bot' });
      }
      if (req.method === 'GET' && parts[0] === 'files') {
        // téléchargement de pièce jointe Discord (URL CDN factice)
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from('PNG-FACTICE'));
        return;
      }
      if (req.method === 'GET' && parts[0] === 'channels' && parts[2] === 'messages') {
        return json(dcQueue.splice(0, dcQueue.length));
      }
      if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'messages') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { dcSent.push(JSON.parse(b)); } catch { /* ignore */ }
          json({ id: '999', content: b });
        });
        return;
      }
      if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'typing') {
        dcTyping.push(String(parts[1])); // v8 §35 — indicateur « écrit… »
        res.writeHead(204);
        res.end();
        return;
      }
      json({ message: 'not found' }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function startTgMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean); // ['bot<token>', method] ou ['file','bot<token>',...path]
      if (parts[0] === 'file') {
        // téléchargement de fichier Telegram : /file/bot<token>/<file_path>
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from('CONTENU-FICHIER-TEST'));
        return;
      }
      const method = parts[1] || '';
      if (method === 'getFile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { file_id: u.searchParams.get('file_id'), file_path: 'docs/rapport.txt' } }));
        return;
      }
      if (method === 'getUpdates') {
        const pending = tgQueue.splice(0, tgQueue.length);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: pending }));
        return;
      }
      if (method === 'sendMessage') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { tgSent.push(JSON.parse(b)); } catch { /* ignore */ }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { message_id: tgSent.length } }));
        });
        return;
      }
      if (method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { tgActions.push(JSON.parse(b)); } catch { /* ignore */ }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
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
    } catch { /* pas encore prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* pièce jointe ou texte */ }
  return { status: r.status, json, text, headers: r.headers };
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
    DISCORD_BOT_TOKEN: DC_TOKEN,
    VIBECODEWEB_DISCORD_API_BASE: `http://127.0.0.1:${dcPort}`,
    VIBECODEWEB_DISCORD_CHANNELS: DC_CHANNEL,
    SLACK_BOT_TOKEN: SLACK_TOKEN,
    VIBECODEWEB_SLACK_API_BASE: `http://127.0.0.1:${slackPort}`,
    VIBECODEWEB_SLACK_CHANNELS: SLACK_CHANNEL,
    WHATSAPP_ACCESS_TOKEN: WA_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: WA_PHONE_ID,
    WHATSAPP_VERIFY_TOKEN: WA_VERIFY,
    WHATSAPP_WEBHOOK_SECRET: WA_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${waPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0', // v9 §48.2 : barrière pairing désactivée dans les tests de régression v8 (rooms de test non approuvées)
  };
}

// (re)démarre le process fils serveur (avec retry si le port est encore pris après un kill)
async function spawnServer(extraEnv = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...serverEnv(), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    // sortie du serveur conservée pour le debug des tests
    const srvLog = fs.createWriteStream(path.join(base, `server-${attempt}.log`));
    server.stdout.on('data', (d) => srvLog.write(d));
    server.stderr.on('data', (d) => srvLog.write(d));
    try {
      await waitHealth(8000);
      return;
    } catch (e) {
      try { server.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('reboot du serveur de test impossible');
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-api-v8-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe headless : émet UNE entry assistant qui fait écho au prompt (-p), exit 0
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  // mock de l'API Telegram (getUpdates / sendMessage)
  tgServer = await startTgMock();
  tgPort = tgServer.address().port;
  // mock de l'API Discord (users/@me, channels/<id>/messages GET/POST)
  dcServer = await startDiscordMock();
  dcPort = dcServer.address().port;
  // mock de l'API Slack (auth.test, conversations.history, chat.postMessage)
  slackServer = await startSlackMock();
  slackPort = slackServer.address().port;
  // mock de l'API Graph WhatsApp (POST /<phoneId>/messages)
  waServer = await startWaMock();
  waPort = waServer.address().port;
  await spawnServer();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { tgServer.close(); } catch { /* ignore */ }
  try { dcServer.close(); } catch { /* ignore */ }
  try { slackServer.close(); } catch { /* ignore */ }
  try { waServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('health public + login (401 mauvais token, 200 bon) + meta', async () => {
  const h = await fetch(`${BASE}/api/health`);
  assert.equal(h.status, 200);
  assert.deepEqual(await h.json(), { ok: true });
  // login est public (pas d'auth) mais reste une mutation → X-Requested-With exigé (contrat §4)
  const badNoXw = await api('POST', '/api/login', { token: TOKEN }, { auth: false, xw: false });
  assert.equal(badNoXw.status, 403);
  const bad = await api('POST', '/api/login', { token: 'mauvais' }, { auth: false });
  assert.equal(bad.status, 401);
  const ok = await api('POST', '/api/login', { token: TOKEN }, { auth: false });
  assert.equal(ok.status, 200);
  const metaNoAuth = await api('GET', '/api/meta', undefined, { auth: false });
  assert.equal(metaNoAuth.status, 401);
  const meta = await api('GET', '/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.ok, true);
});

test('mutations exigent X-Requested-With (403 sinon)', async () => {
  const r = await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 } }, { xw: false });
  assert.equal(r.status, 403);
});

test('CRUD /api/cron complet + validations + run manuel + persistance 0600', async () => {
  // création intervalle
  const created = await api('POST', '/api/cron', {
    name: 'veille', prompt: 'résume {{now}}', schedule: { kind: 'interval', everySec: 60 }, enabled: true,
  });
  assert.equal(created.status, 201);
  const job = created.json.job;
  assert.equal(job.name, 'veille');
  assert.equal(job.enabled, true);
  assert.ok(Number.isFinite(job.nextRunAt) && job.nextRunAt > Date.now());
  assert.ok(job.nextRunAtIso.startsWith('20'));

  // validations
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 5 } })).status, 400);
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'cron', expr: '* * *' } })).status, 400);
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * 1-5' } })).status, 201);
  const list = await api('GET', '/api/cron');
  assert.equal(list.status, 200);
  assert.equal(list.json.jobs.length, 2);

  // détail / 404
  assert.equal((await api('GET', `/api/cron/${job.id}`)).status, 200);
  assert.equal((await api('GET', '/api/cron/inconnu')).status, 404);

  // update partiel + toggle
  const upd = await api('PUT', `/api/cron/${job.id}`, { enabled: false, name: 'veille-2' });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.job.enabled, false);
  assert.equal(upd.json.job.name, 'veille-2');
  assert.equal(upd.json.job.nextRunAt, null);
  const tog = await api('POST', `/api/cron/${job.id}/toggle`, {});
  assert.equal(tog.json.job.enabled, true);
  assert.ok(Number.isFinite(tog.json.job.nextRunAt));

  // run manuel (vibe = /bin/true → run termine immédiatement) → 202 + lastRunId renseigné
  const run = await api('POST', `/api/cron/${job.id}/run`, {});
  assert.equal(run.status, 202);
  assert.ok(run.json.runId);
  assert.ok(run.json.sessionId); // session dédiée « cron: veille-2 » créée
  await new Promise((r) => setTimeout(r, 300));
  const after = await api('GET', `/api/cron/${job.id}`);
  assert.ok(after.json.job.lastRunId);
  assert.equal(after.json.job.runCount, 1);

  // la session de livraison existe et porte cronJobId
  const sess = await api('GET', `/api/sessions/${run.json.sessionId}`);
  assert.equal(sess.status, 200);
  assert.equal(sess.json.session.cronJobId, job.id);
  assert.equal(sess.json.session.title, 'cron: veille-2');

  // persistance : cron.json en 0600
  const cronFile = path.join(base, 'data', 'cron.json');
  assert.ok(fs.existsSync(cronFile));
  assert.equal(fs.statSync(cronFile).mode & 0o777, 0o600);

  // delete
  assert.equal((await api('DELETE', `/api/cron/${job.id}`)).status, 200);
  assert.equal((await api('GET', `/api/cron/${job.id}`)).status, 404);
  assert.equal((await api('GET', '/api/cron')).json.jobs.length, 1);
});

test('CRUD /api/skills + doublon 409 + name invalide 400 + 404 après delete', async () => {
  const created = await api('POST', '/api/skills', { name: 'test-skill', description: 'une skill de test', content: '# Test\n\ncorps' });
  assert.equal(created.status, 201);
  assert.equal(created.json.skill.name, 'test-skill');
  assert.equal(created.json.skill.writable, true);
  assert.ok(fs.existsSync(path.join(vibeHomeDir, '.vibe', 'skills', 'test-skill', 'SKILL.md')));
  assert.match(created.json.skill.content, /name: test-skill/);

  assert.equal((await api('POST', '/api/skills', { name: 'test-skill', content: 'x' })).status, 409);
  assert.equal((await api('POST', '/api/skills', { name: 'Bad Name', content: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/skills', { name: 'ok-name', content: '' })).status, 400);

  const got = await api('GET', '/api/skills/test-skill');
  assert.equal(got.status, 200);
  assert.match(got.json.skill.content, /corps/);

  const upd = await api('PUT', '/api/skills/test-skill', { description: 'v2' });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.skill.description, 'v2');
  assert.match(upd.json.skill.content, /corps/); // corps conservé

  const list = await api('GET', '/api/skills');
  assert.ok(list.json.skills.some((s) => s.name === 'test-skill'));

  assert.equal((await api('DELETE', '/api/skills/test-skill')).status, 200);
  assert.equal((await api('GET', '/api/skills/test-skill')).status, 404);
  assert.ok(!fs.existsSync(path.join(vibeHomeDir, '.vibe', 'skills', 'test-skill')));
});

test('/api/sessions/search (pas shadowé par /:id) + validation q + export json/md', async () => {
  const s = await api('POST', '/api/sessions', { title: 'smoke' });
  assert.equal(s.status, 201);
  const sid = s.json.session.id;

  // la route /api/sessions/search doit répondre {q,...} et PAS être capturée par /api/sessions/:id (404)
  const r = await api('GET', '/api/sessions/search?q=zzzz');
  assert.equal(r.status, 200);
  assert.equal(r.json.q, 'zzzz');
  assert.deepEqual(r.json.hits, []);
  assert.equal((await api('GET', '/api/sessions/search?q=a')).status, 400);

  // export
  const exJson = await api('GET', `/api/sessions/${sid}/export?format=json`);
  assert.equal(exJson.status, 200);
  assert.equal(exJson.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(exJson.headers.get('content-disposition') || '', /^attachment; filename="session-/);
  assert.equal(exJson.json.session.id, sid);
  const exMd = await api('GET', `/api/sessions/${sid}/export?format=md`);
  assert.equal(exMd.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.match(exMd.text, /# smoke/);

  // /api/sessions/:id toujours intact
  assert.equal((await api('GET', `/api/sessions/${sid}`)).status, 200);
});

test('§46 apparence des profils : couleur validée + avatar (PUT/GET/DELETE, signature, sauvegarde)', async () => {
  const name = 'look-test';
  let r = await api('POST', '/api/profiles', { name, displayName: 'Look', color: '#3366FF' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.profile.color, '#3366ff', 'couleur normalisée en minuscules');
  assert.equal(r.json.profile.hasAvatar, false);
  r = await api('PUT', `/api/profiles/${name}`, { color: 'red' });
  assert.equal(r.status, 400, 'couleur hors #rrggbb refusée');
  r = await api('PUT', `/api/profiles/${name}`, { description: 'sans couleur fournie' });
  assert.equal(r.json.profile.color, '#3366ff', 'couleur conservée par un PUT partiel');

  // PNG 1×1 valide
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  r = await api('PUT', `/api/profiles/${name}/avatar`, { dataUrl: 'data:image/png;base64,' + png });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.profile.hasAvatar, true);
  assert.ok(r.json.profile.avatarRev > 0);
  const img = await fetch(`${BASE}/api/profiles/${name}/avatar?v=1`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await img.arrayBuffer());
  assert.equal(bytes.toString('latin1', 1, 4), 'PNG');

  // type déclaré ≠ contenu, SVG, sans auth/CSRF → refus
  r = await api('PUT', `/api/profiles/${name}/avatar`, { dataUrl: 'data:image/png;base64,' + Buffer.from('<html>pas une image</html>').toString('base64') });
  assert.equal(r.status, 400, 'signature PNG vérifiée');
  r = await api('PUT', `/api/profiles/${name}/avatar`, { dataUrl: 'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64') });
  assert.equal(r.status, 400, 'SVG refusé');
  r = await api('PUT', `/api/profiles/${name}/avatar`, { dataUrl: 'data:image/png;base64,' + png }, { xw: false });
  assert.equal(r.status, 403, 'CSRF exigé');
  const anon = await fetch(`${BASE}/api/profiles/${name}/avatar`);
  assert.equal(anon.status, 401, 'avatar non public');

  // l'avatar (texte) voyage dans la sauvegarde
  r = await api('GET', '/api/backup/export');
  const bundle = JSON.parse(r.text);
  const bp = bundle.profiles.find((p) => p.name === name);
  assert.ok(bp && typeof bp.files['avatar.txt'] === 'string' && bp.files['avatar.txt'].startsWith('data:image/png;base64,'));

  r = await api('DELETE', `/api/profiles/${name}/avatar`);
  assert.equal(r.status, 200);
  assert.equal(r.json.profile.hasAvatar, false);
  r = await api('GET', `/api/profiles/${name}/avatar`);
  assert.equal(r.status, 404);
  await api('DELETE', `/api/profiles/${name}`, { removeVibeAgent: true });
});

test('statique : index.html servi contient la vue Tâches (UI v8)', async () => {
  const r = await fetch(`${BASE}/`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /id="view-tasks"/);
  assert.match(html, /data-route="#\/tasks"/);
  assert.match(html, /id="skill-list"/);
  assert.match(html, /id="export-json-btn"/);
  assert.match(html, /id="gateway-panel"/);
  assert.match(html, /id="session-import-btn"/);
  assert.match(html, /id="skill-sync-btn"/);
  assert.match(html, /id="view-kanban"/);
  assert.match(html, /data-route="#\/kanban"/);
  assert.match(html, /id="kanban-board"/);
  assert.match(html, /id="backup-panel"/);
  assert.match(html, /id="backup-export-btn"/);
  assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/);
});

test('audit : loggé sans secret ni contenu', async () => {
  await api('POST', '/api/cron', { name: 'audit-check', prompt: 'secret-prompt-ne-doit-pas-fuir', schedule: { kind: 'interval', everySec: 3600 } });
  const audit = await api('GET', '/api/audit?limit=50');
  assert.equal(audit.status, 200);
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(!raw.includes(TOKEN), 'le token ne doit jamais être loggué');
  assert.ok(!raw.includes('secret-prompt-ne-doit-pas-fuir'), 'le prompt ne doit jamais être loggué');
  assert.ok(audit.json.entries.length > 0);
});

/* ---------- Pont MCP : outils natifs v8 ---------- */

function mcpCall(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: base,
        VIBE_HOME: vibeHomeDir,
        VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
        VIBECODEWEB_VIBE_BIN: fakeVibe, // vcw_delegate spawn le (faux) binaire vibe
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) { try { responses.push(JSON.parse(line)); } catch { /* ignore */ } }
      }
    });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vcw_cron_list', arguments: {} } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'vcw_skills_list', arguments: {} } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'vcw_skills_read', arguments: { name: 'inexistante' } } });
    const deadline = Date.now() + 8000;
    (function poll() {
      if (responses.length >= 5) {
        child.kill('SIGTERM');
        resolve(responses);
        return;
      }
      if (Date.now() > deadline) { child.kill('SIGTERM'); reject(new Error('timeout MCP, réponses: ' + JSON.stringify(responses).slice(0, 500))); return; }
      setTimeout(poll, 100);
    })();
  });
}

test('pont MCP : vcw_cron_list / vcw_skills_list / vcw_skills_read exposés et fonctionnels', async () => {
  // crée une skill + un job cron pour que les réponses soient non vides
  await api('POST', '/api/skills', { name: 'mcp-skill', description: 'skill mcp', content: '# MCP\n\nbody' });
  await api('POST', '/api/cron', { name: 'mcp-job', prompt: 'p', schedule: { kind: 'cron', expr: '0 8 * * *' } });

  const res = await mcpCall();
  const toolsList = res.find((r) => r.id === 2);
  const names = (toolsList.result.tools || []).map((t) => t.name);
  for (const n of ['vcw_cron_list', 'vcw_skills_list', 'vcw_skills_read', 'vcw_sessions_search', 'vcw_memory_write']) {
    assert.ok(names.includes(n), `outil natif ${n} exposé`);
  }
  const cronList = res.find((r) => r.id === 3);
  const cronText = cronList.result.content[0].text;
  assert.match(cronText, /mcp-job/);
  assert.match(cronText, /0 8 \* \* \*/);
  const skillsList = res.find((r) => r.id === 4);
  assert.match(skillsList.result.content[0].text, /mcp-skill/);
  const skillRead = res.find((r) => r.id === 5);
  assert.equal(skillRead.result.isError, true); // skill inexistante → isError
});

/* ---------- v8 §18 : import de session, sync de skills, gateway Telegram ---------- */

test('import de session : roundtrip export JSON → import (nouvel id, entries conservées, recherchable)', async () => {
  const s = await api('POST', '/api/sessions', { title: 'à exporter' });
  assert.equal(s.status, 201);
  const sid = s.json.session.id;
  const m = await api('POST', `/api/sessions/${sid}/messages`, { text: 'marqueur-import' });
  assert.equal(m.status, 202);
  // attendre la fin du run (faux vibe ~instantané) : activeRunId à null + au moins 1 entry
  const deadline = Date.now() + 5000;
  let sess;
  while (Date.now() < deadline) {
    sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
    if (!sess.activeRunId && sess.entries.length >= 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(sess && sess.entries.length >= 1, 'le run factice a produit une entry');
  assert.match(JSON.stringify(sess.entries), /pong\(marqueur-import\)/);

  const ex = await api('GET', `/api/sessions/${sid}/export?format=json`);
  assert.equal(ex.status, 200);
  const imp = await api('POST', '/api/sessions/import', ex.json);
  assert.equal(imp.status, 201);
  assert.notEqual(imp.json.session.id, sid); // nouvel id
  assert.equal(imp.json.session.entries.length, sess.entries.length);
  assert.match(JSON.stringify(imp.json.session.entries), /pong\(marqueur-import\)/);
  assert.equal(imp.json.session.vibeSessionId, null);
  // la session importée est recherchable
  const sr = await api('GET', '/api/sessions/search?q=marqueur-import');
  assert.ok(sr.json.hits.some((h) => h.sessionId === imp.json.session.id));
  // validations
  assert.equal((await api('POST', '/api/sessions/import', { workdir: '/etc' })).status, 400); // hors allowedDirs
  assert.equal((await api('POST', '/api/sessions/import', { kind: 'mistral' })).status, 400); // sans agentId
  assert.equal((await api('POST', '/api/sessions/import', { entries: 'x' })).status, 400); // entries non tableau
});

test('skills sync (M2 §43) : https: uniquement — file://, http://, credentials et cibles internes (SSRF) refusés', async () => {
  // M2 : file: supprimé (clone de dépôts locaux interdit), http: interdit, credentials interdits
  assert.equal((await api('POST', '/api/skills/sync', { url: 'file:///tmp/x.git' })).status, 400);
  assert.equal((await api('POST', '/api/skills/sync', { url: 'http://example.com/x.git' })).status, 400);
  assert.equal((await api('POST', '/api/skills/sync', { url: 'https://user:pass@github.com/x/y.git' })).status, 400);
  assert.equal((await api('POST', '/api/skills/sync', { url: 'pas une url' })).status, 400);
  // SSRF : hôtes résolvant vers l'interne refusés (littéraux IP privés inclus)
  for (const u of ['https://127.0.0.1/x.git', 'https://localhost/x.git', 'https://[::1]/x.git', 'https://169.254.169.254/x.git', 'https://[64:ff9b::1]/x.git', 'https://100.64.0.1/x.git']) {
    const r = await api('POST', '/api/skills/sync', { url: u });
    assert.equal(r.status, 400, u + ' → 400 attendu, reçu ' + r.status);
    assert.equal(r.json.error, 'ssrf_blocked');
  }
});

test('gateway Telegram : polling → run vibe → sendMessage, mapping persisté 0600, audit sans token', async () => {
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.telegram.configured, true);
  assert.equal(st.json.telegram.enabled, false);

  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.telegram.enabled, true);

  // un message Telegram arrive côté mock
  tgQueue.push({
    update_id: 1,
    message: { message_id: 1, date: 1, chat: { id: 424242, type: 'private', first_name: 'T' }, from: { id: 1, first_name: 'T' }, text: 'bonjour gateway' },
  });

  // attendre que le mock ait reçu un sendMessage (poll 1 s + run factice)
  const deadline = Date.now() + 20_000;
  while (tgSent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length >= 1, 'le mock Telegram a reçu un sendMessage');
  assert.equal(String(tgSent[0].chat_id), '424242');
  assert.match(String(tgSent[0].text), /pong\(bonjour gateway\)/);

  // mapping chat → session persisté et listé
  const chats = await api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c) => c.chatId === '424242');
  assert.ok(chat, 'chat mappé');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200);
  assert.ok(sess.json.session.title.startsWith('telegram:'));
  assert.ok(sess.json.session.entries.length >= 1);

  // persistance 0600 + audit sans token
  assert.equal(fs.statSync(path.join(base, 'data', 'gateway.json')).mode & 0o777, 0o600);
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(!raw.includes(TG_TOKEN), 'le token Telegram ne doit jamais être loggué');

  // unlink
  assert.equal((await api('DELETE', '/api/gateway/telegram/chats/424242')).status, 200);
  const after = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(after.json.chats.find((c) => c.chatId === '424242'), undefined);

  // test manuel (sans Telegram) : /api/gateway/telegram/test
  const t = await api('POST', '/api/gateway/telegram/test', { chatId: '777', text: 'ping manuel' });
  assert.equal(t.status, 202);
  const deadline2 = Date.now() + 10_000;
  const sentBefore = tgSent.length;
  while (tgSent.length === sentBefore && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length > sentBefore, 'sendMessage envoyé pour le message de test');
  assert.match(String(tgSent[tgSent.length - 1].text), /pong\(ping manuel\)/);
});

/* ---------- v8 §19 : kanban façon Hermes ---------- */

test('kanban API : board auto « général », CRUD boards/tâches, move + historique, filtres, 0600, dernier board protégé', async () => {
  const boards0 = await api('GET', '/api/kanban');
  assert.equal(boards0.status, 200);
  assert.ok(boards0.json.boards.length >= 1, 'board « général » créé au boot');
  assert.ok(boards0.json.boards[0].taskCounts);
  const b0 = boards0.json.boards[0];

  const b = await api('POST', '/api/kanban/boards', { name: 'Board test' });
  assert.equal(b.status, 201);
  const boardId = b.json.board.id;
  assert.equal((await api('POST', '/api/kanban/boards', { name: '' })).status, 400);

  const t1 = await api('POST', '/api/kanban/tasks', { boardId, title: 'tâche 1', description: 'd1' });
  assert.equal(t1.status, 201);
  assert.equal(t1.json.task.status, 'todo');
  const t2 = await api('POST', '/api/kanban/tasks', { boardId, title: 'tâche 2' });
  const t3 = await api('POST', '/api/kanban/tasks', { title: 'tâche board par défaut' });
  assert.equal(t3.json.task.boardId, b0.id);
  assert.equal((await api('POST', '/api/kanban/tasks', { title: '' })).status, 400);
  assert.equal((await api('POST', '/api/kanban/tasks', { boardId: 'inconnu', title: 'x' })).status, 404);

  // move avec historique
  const mv = await api('POST', `/api/kanban/tasks/${t1.json.task.id}/move`, { status: 'in_progress', by: 'neo', note: 'prise en charge' });
  assert.equal(mv.status, 200);
  assert.equal(mv.json.task.status, 'in_progress');
  assert.ok(mv.json.task.claimedAt);
  assert.equal(mv.json.task.history.length, 3); // création + status + note
  const mv2 = await api('POST', `/api/kanban/tasks/${t1.json.task.id}/move`, { status: 'done' });
  assert.equal(mv2.json.task.status, 'done');
  assert.ok(mv2.json.task.completedAt);
  assert.equal((await api('POST', `/api/kanban/tasks/${t1.json.task.id}/move`, { status: 'nope' })).status, 400);

  // filtres
  const todos = await api('GET', `/api/kanban/tasks?boardId=${boardId}&status=todo`);
  assert.equal(todos.json.tasks.length, 1);
  assert.equal(todos.json.tasks[0].id, t2.json.task.id);
  assert.equal((await api('GET', '/api/kanban/tasks?status=nope')).status, 400);

  // PUT partiel
  const up = await api('PUT', `/api/kanban/tasks/${t2.json.task.id}`, { assignee: 'neo', description: 'd2' });
  assert.equal(up.status, 200);
  assert.equal(up.json.task.assignee, 'neo');
  assert.equal(up.json.task.description, 'd2');

  // détail board
  const bd = await api('GET', `/api/kanban/boards/${boardId}`);
  assert.equal(bd.status, 200);
  assert.equal(bd.json.tasks.length, 2);

  // persistance 0600
  assert.equal(fs.statSync(path.join(base, 'data', 'kanban.json')).mode & 0o777, 0o600);

  // suppressions + protection du dernier board
  assert.equal((await api('DELETE', `/api/kanban/tasks/${t2.json.task.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/kanban/boards/${boardId}`)).status, 200);
  assert.equal((await api('GET', '/api/kanban')).json.boards.length, 1);
  assert.equal((await api('DELETE', `/api/kanban/boards/${b0.id}`)).status, 400);
});

// helper MCP générique : envoie plusieurs tools/call et collecte les réponses
function mcpTools(calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: base,
        VIBE_HOME: vibeHomeDir,
        VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
        VIBECODEWEB_VIBE_BIN: fakeVibe, // vcw_delegate spawn le (faux) binaire vibe
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) { try { responses.push(JSON.parse(line)); } catch { /* ignore */ } }
      }
    });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    for (const c of calls) send({ jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: c.name, arguments: c.arguments || {} } });
    const wanted = new Set(calls.map((c) => c.id));
    const deadline = Date.now() + 8000;
    (function poll() {
      const got = responses.filter((r) => wanted.has(r.id));
      if (got.length >= calls.length) {
        child.kill('SIGTERM');
        resolve(Object.fromEntries(got.map((r) => [r.id, r])));
        return;
      }
      if (Date.now() > deadline) { child.kill('SIGTERM'); reject(new Error('timeout MCP kanban')); return; }
      setTimeout(poll, 100);
    })();
  });
}

test('pont MCP : vcw_kanban_add/next/claim/move/read/list — l’agent pilote le kanban (fichier partagé avec l’API web)', async () => {
  const boards = await api('GET', '/api/kanban');
  const b0 = boards.json.boards[0];

  const res = await mcpTools([
    { id: 1, name: 'vcw_kanban_add', arguments: { title: 'tâche MCP', description: 'créée via outil agent', boardId: b0.id } },
    { id: 2, name: 'vcw_kanban_next', arguments: { boardId: b0.id } },
    { id: 3, name: 'vcw_kanban_list', arguments: { boardId: b0.id, status: 'todo' } },
  ]);
  const addText = res[1].result.content[0].text;
  assert.match(addText, /Tâche créée/);
  const taskId = (addText.match(/id=([A-Za-z0-9_-]{32,})/) || [])[1];
  assert.ok(taskId, 'id de tâche parsé: ' + addText);
  assert.match(res[2].result.content[0].text, /Prochaine tâche/);
  assert.match(res[3].result.content[0].text, /tâche MCP/);

  const res2 = await mcpTools([
    { id: 4, name: 'vcw_kanban_claim', arguments: { taskId, assignee: 'neo' } },
    { id: 5, name: 'vcw_kanban_move', arguments: { taskId, status: 'done', note: 'livré par l’agent' } },
    { id: 6, name: 'vcw_kanban_read', arguments: { taskId } },
  ]);
  assert.match(res2[4].result.content[0].text, /in_progress/);
  assert.match(res2[5].result.content[0].text, /→ done/);
  const readText = res2[6].result.content[0].text;
  assert.match(readText, /statut: done/);
  assert.match(readText, /livré par l’agent/);

  // le fichier est partagé : l'API web voit la tâche done
  const viaApi = await api('GET', `/api/kanban/tasks/${taskId}`);
  assert.equal(viaApi.status, 200);
  assert.equal(viaApi.json.task.status, 'done');
  assert.equal(viaApi.json.task.assignee, 'neo');

  // validations MCP
  const res3 = await mcpTools([
    { id: 7, name: 'vcw_kanban_move', arguments: { taskId, status: 'nope' } },
    { id: 8, name: 'vcw_kanban_claim', arguments: { taskId: 'inconnu', assignee: 'neo' } },
  ]);
  assert.equal(res3[7].result.isError, true);
  assert.equal(res3[8].result.isError, true);
});

/* ---------- v8 §20 : gateway Discord (REST polling) ---------- */

test('gateway Discord : polling REST → run vibe → POST /messages, mapping persisté, bots ignorés, audit sans token', async () => {
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.telegram.configured, true);
  assert.equal(st.json.discord.configured, true);
  assert.equal(st.json.discord.enabled, false);

  const on = await api('POST', '/api/gateway/discord/toggle', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.discord.enabled, true);

  // un message utilisateur arrive côté mock
  dcQueue.push({
    id: '900000000000000001',
    channel_id: DC_CHANNEL,
    content: 'salut discord',
    author: { id: 'u1', username: 'T', bot: false },
  });

  const deadline = Date.now() + 20_000;
  while (dcSent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(dcSent.length >= 1, 'le mock Discord a reçu un POST /messages');
  assert.match(String(dcSent[0].content), /pong\(salut discord\)/);

  // mapping salon → session
  const chats = await api('GET', '/api/gateway/discord/chats');
  const chat = chats.json.chats.find((c) => c.chatId === DC_CHANNEL);
  assert.ok(chat, 'salon mappé');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200);
  assert.ok(sess.json.session.title.startsWith('discord:'));
  assert.ok(sess.json.session.entries.length >= 1);

  // un message de bot est ignoré (aucun nouveau POST)
  dcQueue.push({
    id: '900000000000000002',
    channel_id: DC_CHANNEL,
    content: 'msg de bot',
    author: { id: 'bot-1', username: 'vcw-bot', bot: true },
  });
  await new Promise((r) => setTimeout(r, 2500)); // laisser passer ~2 ticks de poll
  assert.ok(!dcSent.some((s) => /msg de bot/.test(String(s.content))), 'message de bot ignoré');

  // audit sans token Discord
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(!raw.includes(DC_TOKEN), 'le token Discord ne doit jamais être loggué');

  // route générique : plateforme inconnue → 404 ; test manuel ; unlink
  // Bloc B2 : 'signal' est désormais une plateforme connue (routes dédiées /api/gateway/signal/*,
  // toggle → 503 not_configured sans SIGNAL_BOT_NUMBER) — la sonde « plateforme inconnue → 404 »
  // porte sur 'sms', toujours inconnue.
  assert.equal((await api('POST', '/api/gateway/sms/toggle', { enabled: true })).status, 404);
  const t = await api('POST', '/api/gateway/discord/test', { chatId: '777888999000111222', text: 'ping dc' });
  assert.equal(t.status, 202);
  assert.equal((await api('DELETE', `/api/gateway/discord/chats/${DC_CHANNEL}`)).status, 200);
  const after = await api('GET', '/api/gateway/discord/chats');
  assert.equal(after.json.chats.find((c) => c.chatId === DC_CHANNEL), undefined);
});

/* ---------- v8 §21 : gateway Slack ---------- */

test('gateway Slack : conversations.history → run vibe → chat.postMessage, mentions retirées, bots ignorés, audit sans token', async () => {
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.json.slack.configured, true);
  assert.equal(st.json.slack.enabled, false);
  const on = await api('POST', '/api/gateway/slack/toggle', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.slack.enabled, true);

  // message utilisateur avec mention du bot <@B1>
  slackQueue.push({ ts: '900000000000.000001', user: 'U1', text: 'salut <@B1> slack' });

  const deadline = Date.now() + 20_000;
  while (slackSent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(slackSent.length >= 1, 'le mock Slack a reçu un chat.postMessage');
  assert.match(String(slackSent[0].text), /pong\(salut slack\)/); // mention <@B1> retirée avant le run
  assert.equal(String(slackSent[0].channel), SLACK_CHANNEL);

  // mapping salon → session
  const chats = await api('GET', '/api/gateway/slack/chats');
  const chat = chats.json.chats.find((c) => c.chatId === SLACK_CHANNEL);
  assert.ok(chat, 'salon mappé');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200);
  assert.ok(sess.json.session.title.startsWith('slack:'));
  assert.ok(sess.json.session.entries.length >= 1);

  // message de bot ignoré
  slackQueue.push({ ts: '900000000000.000002', bot_id: 'B9', text: 'msg bot' });
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(!slackSent.some((s) => /msg bot/.test(String(s.text))), 'message de bot ignoré');

  // audit sans token Slack
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(!raw.includes(SLACK_TOKEN), 'le token Slack ne doit jamais être loggué');

  assert.equal((await api('DELETE', `/api/gateway/slack/chats/${SLACK_CHANNEL}`)).status, 200);
});

/* ---------- v8 §22 : gateway WhatsApp (webhook Meta + Graph API) ---------- */

test('gateway WhatsApp : handshake webhook + POST webhook → run vibe → Graph API messages, secrets protégés', async () => {
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.json.whatsapp.configured, true);
  assert.equal(st.json.whatsapp.webhook, true);

  const wh = (secret, q) => fetch(`${BASE}/api/gateway/whatsapp/webhook/${secret}${q}`).then((r) => r.text().then((t) => ({ status: r.status, text: t })));
  // B5 (§43) : tant que la plateforme est désactivée, le webhook répond 404 (même avec le bon secret)
  assert.equal((await wh(WA_SECRET, '?hub.mode=subscribe&hub.verify_token=' + WA_VERIFY + '&hub.challenge=abc')).status, 404);
  assert.equal((await api('POST', `/api/gateway/whatsapp/webhook/${WA_SECRET}`, { entry: [] }, { auth: false, xw: false })).status, 404);
  // active la plateforme pour la suite
  assert.equal((await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true })).status, 200);

  // handshake GET : mauvais secret → 403 ; bon secret + mauvais verify_token → 403 ; tout bon → 200 challenge
  assert.equal((await wh('mauvais', '?hub.mode=subscribe&hub.verify_token=' + WA_VERIFY + '&hub.challenge=abc')).status, 403);
  assert.equal((await wh(WA_SECRET, '?hub.mode=subscribe&hub.verify_token=mauvais&hub.challenge=abc')).status, 403);
  const okHs = await wh(WA_SECRET, `?hub.mode=subscribe&hub.verify_token=${WA_VERIFY}&hub.challenge=challenge-xyz`);
  assert.equal(okHs.status, 200);
  assert.equal(okHs.text, 'challenge-xyz');

  // POST webhook : mauvais secret → 403
  const badPost = await api('POST', '/api/gateway/whatsapp/webhook/mauvais', { entry: [] }, { auth: false, xw: false });
  assert.equal(badPost.status, 403);

  // POST webhook avec un vrai message entrant (route publique : pas d'auth)
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WID1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: WA_USER, profile: { name: 'Toto' } }],
              messages: [{ from: WA_USER, id: 'wamid.abc', type: 'text', text: { body: 'salut whatsapp' } }],
            },
          },
        ],
      },
    ],
  };
  const post = await api('POST', `/api/gateway/whatsapp/webhook/${WA_SECRET}`, payload, { auth: false, xw: false });
  assert.equal(post.status, 200);
  assert.equal(post.json.processed, 1);

  // la réponse de l'agent part via l'API Graph (mock)
  const deadline = Date.now() + 20_000;
  while (waSent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(waSent.length >= 1, 'le mock Graph API a reçu un POST /messages');
  assert.equal(String(waSent[0].to), WA_USER);
  assert.equal(waSent[0].type, 'text');
  assert.match(String(waSent[0].text.body), /pong\(salut whatsapp\)/);

  // mapping + session titrée avec le nom du contact
  const chats = await api('GET', '/api/gateway/whatsapp/chats');
  const chat = chats.json.chats.find((c) => c.chatId === WA_USER);
  assert.ok(chat, 'contact mappé');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.json.session.title, 'whatsapp: Toto');
  assert.ok(sess.json.session.entries.length >= 1);

  // audit sans aucun secret WhatsApp
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  for (const secret of [WA_TOKEN, WA_VERIFY, WA_SECRET]) assert.ok(!raw.includes(secret), `le secret ${secret.slice(0, 8)}… ne doit jamais être loggué`);

  // routes génériques : toggle whatsapp fonctionne (même si le polling est un no-op)
  const on = await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.whatsapp.enabled, true);
  assert.equal((await api('DELETE', `/api/gateway/whatsapp/chats/${WA_USER}`)).status, 200);
});

/* ---------- v8 §23 : backup / restore ---------- */

test('backup : export (bundle sans secrets) → wipe data → restore → reboot → sessions/cron/kanban/skills retrouvés', async () => {
  // données de départ
  assert.equal((await api('POST', '/api/sessions', { title: 'backup-test' })).status, 201);
  await api('POST', '/api/cron', { name: 'backup-job', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 } });
  await api('POST', '/api/kanban/tasks', { title: 'tâche backup' });
  await api('POST', '/api/skills', { name: 'backup-skill', content: '# B\n' });

  // export
  const ex = await api('GET', '/api/backup/export');
  assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-disposition') || '', /vibecodeweb-backup-.*\.json/);
  const bundle = JSON.parse(ex.text);
  assert.equal(bundle.format, 'vibecodeweb-backup');
  const sessArr = Array.isArray(bundle.data.sessions) ? bundle.data.sessions : bundle.data.sessions.sessions;
  assert.ok(sessArr.some((x) => x.title === 'backup-test'));
  assert.ok(bundle.data.cron.jobs.some((j) => j.name === 'backup-job'));
  assert.ok(bundle.data.kanban.tasks.some((t) => t.title === 'tâche backup'));
  assert.ok(bundle.skills.some((x) => x.name === 'backup-skill'));
  // AUCUN secret dans le bundle exporté
  for (const secret of [TOKEN, TG_TOKEN, DC_TOKEN, SLACK_TOKEN, WA_TOKEN, WA_VERIFY, WA_SECRET]) {
    assert.ok(!ex.text.includes(secret), 'le bundle ne doit contenir aucun secret');
  }

  // wipe du data dir + skills, puis reboot à vide
  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  fs.rmSync(path.join(base, 'data'), { recursive: true, force: true });
  fs.rmSync(path.join(vibeHomeDir, '.vibe', 'skills'), { recursive: true, force: true });
  await spawnServer();
  assert.equal((await api('GET', '/api/sessions')).json.sessions.length, 0);
  // v9.2 — au boot, ensureBundledSkills réinstalle les skills bundled du repo (jamais 0)
  assert.deepEqual((await api('GET', '/api/skills')).json.skills.map((x) => x.name).sort(), ['vcw-team-collab', 'vcw-tools']);

  // restore du bundle
  const rs = await api('POST', '/api/backup/restore', bundle);
  assert.equal(rs.status, 200);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.restartRequired, true);
  assert.ok(rs.json.restored.sessions >= 1);
  assert.ok(rs.json.restored.skills >= 1);

  // reboot → tout est rechargé depuis les fichiers restaurés
  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  await spawnServer();
  assert.ok((await api('GET', '/api/sessions')).json.sessions.some((x) => x.title === 'backup-test'));
  assert.ok((await api('GET', '/api/cron')).json.jobs.some((j) => j.name === 'backup-job'));
  assert.ok((await api('GET', '/api/kanban/tasks')).json.tasks.some((t) => t.title === 'tâche backup'));
  assert.ok((await api('GET', '/api/skills')).json.skills.some((x) => x.name === 'backup-skill'));

  // restores invalides → 400
  assert.equal((await api('POST', '/api/backup/restore', { format: 'nope' })).status, 400);
  assert.equal(
    (await api('POST', '/api/backup/restore', { format: 'vibecodeweb-backup', version: 1, profiles: [{ name: '../evil', files: { x: 'y' } }] })).status,
    400
  );
  assert.equal(
    (await api('POST', '/api/backup/restore', { format: 'vibecodeweb-backup', version: 1, profiles: [{ name: 'ok', files: { '../escape': 'y' } }] })).status,
    400
  );
});

/* ---------- v8 §24 : délégation (vcw_delegate) + livraison cron → gateway ---------- */

test('pont MCP : vcw_delegate spawn un run vibe isolé et retourne sa réponse finale', async () => {
  const res = await mcpTools([
    { id: 1, name: 'vcw_delegate', arguments: { task: 'sous-tâche delegate' } },
    { id: 2, name: 'vcw_delegate', arguments: { task: '' } },
    { id: 3, name: 'vcw_delegate', arguments: { task: 'x', agent: 'bad agent!' } },
  ]);
  assert.ok(!res[1].result.isError, 'délégation OK');
  assert.match(res[1].result.content[0].text, /pong\(sous-tâche delegate\)/);
  assert.equal(res[2].result.isError, true); // task vide
  assert.equal(res[3].result.isError, true); // agent invalide
  // le tmp de délégation est nettoyé
  const leftovers = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('vcw-delegate-'));
  assert.equal(leftovers.length, 0, 'workdir temporaire du delegate nettoyé');
});

test('cron deliver : le résultat d’un job est envoyé à la room gateway (telegram) à la fin du run', async () => {
  // job cron avec livraison telegram
  const created = await api('POST', '/api/cron', {
    name: 'notif',
    prompt: 'rappel cron',
    schedule: { kind: 'interval', everySec: 3600 },
    deliver: { platform: 'telegram', roomId: '424242' },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.job.deliver, { platform: 'telegram', roomId: '424242' });
  // validations deliver
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 }, deliver: { platform: 'Tel!', roomId: '1' } })).status, 400);
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 }, deliver: { platform: 'telegram', roomId: '../x' } })).status, 400);

  const before = tgSent.length;
  const run = await api('POST', `/api/cron/${created.json.job.id}/run`, {});
  assert.equal(run.status, 202);
  const deadline = Date.now() + 10_000;
  while (tgSent.length === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length > before, 'la room telegram a reçu la livraison du cron');
  assert.equal(String(tgSent[tgSent.length - 1].chat_id), '424242');
  assert.match(String(tgSent[tgSent.length - 1].text), /pong\(rappel cron\)/);

  // PUT partiel : retirer la livraison
  const upd = await api('PUT', `/api/cron/${created.json.job.id}`, { deliver: null });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.job.deliver, null);
  await api('DELETE', `/api/cron/${created.json.job.id}`);
});

/* ---------- v8 §25 : commandes bot gateway + vcw_sessions_read + vcw_memory_search ---------- */

async function waitTgSent(n, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (tgSent.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 150));
}

test('gateway : commandes bot /help /status /stop /new /inconnue via la route test', async () => {
  const chatId = '31337';
  let n = tgSent.length;

  await api('POST', '/api/gateway/telegram/test', { chatId, text: '/help' });
  await waitTgSent(n + 1);
  assert.match(String(tgSent[n].text), /commandes : \/help/);
  n = tgSent.length;

  await api('POST', '/api/gateway/telegram/test', { chatId, text: '/status' });
  await waitTgSent(n + 1);
  assert.match(String(tgSent[n].text), /Session « telegram:/);
  n = tgSent.length;

  await api('POST', '/api/gateway/telegram/test', { chatId, text: '/stop' });
  await waitTgSent(n + 1);
  assert.match(String(tgSent[n].text), /Aucun run actif/);
  n = tgSent.length;

  // /new : nouvelle session pour la room
  const before = await api('GET', '/api/gateway/telegram/chats');
  const oldSessionId = before.json.chats.find((c) => c.chatId === chatId).sessionId;
  await api('POST', '/api/gateway/telegram/test', { chatId, text: '/new' });
  await waitTgSent(n + 1);
  assert.match(String(tgSent[n].text), /Nouvelle conversation créée/);
  const after = await api('GET', '/api/gateway/telegram/chats');
  const newSessionId = after.json.chats.find((c) => c.chatId === chatId).sessionId;
  assert.notEqual(newSessionId, oldSessionId);
  n = tgSent.length;

  await api('POST', '/api/gateway/telegram/test', { chatId, text: '/bidon' });
  await waitTgSent(n + 1);
  assert.match(String(tgSent[n].text), /Commande inconnue/);

  // un message normal reste un message (pas une commande) → run + réponse pong
  await api('POST', '/api/gateway/telegram/test', { chatId, text: 'message normal' });
  await waitTgSent(n + 2);
  assert.match(String(tgSent[tgSent.length - 1].text), /pong\(message normal\)/);
});

test('pont MCP : vcw_sessions_read (session + entrée) + vcw_memory_search (profils)', async () => {
  // session avec une entry
  const s = await api('POST', '/api/sessions', { title: 'sess-mcp' });
  const sid = s.json.session.id;
  await api('POST', `/api/sessions/${sid}/messages`, { text: 'contenu-lu' });
  const deadline = Date.now() + 5000;
  let sess;
  while (Date.now() < deadline) {
    sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
    if (!sess.activeRunId && sess.entries.length >= 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(sess.entries.length >= 1);

  // mémoire d'un profil dans le home du serveur de test
  const profDir = path.join(base, 'home', 'profiles', 'neo');
  fs.mkdirSync(path.join(profDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(profDir, 'profile.toml'), 'display_name = "Neo"\n');
  fs.writeFileSync(path.join(profDir, 'memory', 'MEMORY.md'), '# Mémoire\n\nmot-cle-memoire ici\n');

  const res = await mcpTools([
    { id: 1, name: 'vcw_sessions_read', arguments: { sessionId: sid } },
    { id: 2, name: 'vcw_sessions_read', arguments: { sessionId: 'inconnu' } },
    { id: 3, name: 'vcw_memory_search', arguments: { q: 'mot-cle' } },
    { id: 4, name: 'vcw_memory_search', arguments: { q: 'a' } },
  ]);
  assert.match(res[1].result.content[0].text, /sess-mcp/);
  assert.match(res[1].result.content[0].text, /pong\(contenu-lu\)/);
  assert.equal(res[2].result.isError, true);
  assert.match(res[3].result.content[0].text, /neo\/memory\/MEMORY\.md/);
  assert.match(res[3].result.content[0].text, /mot-cle-memoire/);
  assert.equal(res[4].result.isError, true);
});

/* ---------- v8 §26 : CLI vcw (bin/vcw.js) ---------- */

function cli(cliArgs, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'vcw.js'), ...cliArgs], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: base,
        VIBECODEWEB_URL: BASE,
        VIBECODEWEB_TOKEN: TOKEN,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('CLI vcw : health, sessions list/search/read/export, cron list, kanban next, skills list, gateway status, run (SSE), sans token → exit 2', async () => {
  // session avec contenu pour search/read
  const s = await api('POST', '/api/sessions', { title: 'cli-test' });
  const sid = s.json.session.id;
  await api('POST', `/api/sessions/${sid}/messages`, { text: 'mot-cle-cli' });
  {
    const deadline = Date.now() + 5000;
    let sess;
    while (Date.now() < deadline) {
      sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
      if (!sess.activeRunId && sess.entries.length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(sess.entries.length >= 1);
  }

  const h = await cli(['health']);
  assert.equal(h.code, 0);
  assert.match(h.out, /ok/);

  const ls = await cli(['sessions']);
  assert.equal(ls.code, 0);
  assert.match(ls.out, /cli-test/);

  const sr = await cli(['sessions', 'search', 'mot-cle-cli']);
  assert.equal(sr.code, 0);
  assert.match(sr.out, /mot-cle-cli/);

  const rd = await cli(['sessions', 'read', sid]);
  assert.equal(rd.code, 0);
  assert.match(rd.out, /cli-test/);
  assert.match(rd.out, /pong\(mot-cle-cli\)/);

  const exFile = path.join(base, 'export-cli.json');
  const ex = await cli(['sessions', 'export', sid, exFile]);
  assert.equal(ex.code, 0);
  assert.ok(fs.existsSync(exFile));
  assert.match(JSON.parse(fs.readFileSync(exFile, 'utf8')).session.id, new RegExp(sid));

  const cr = await cli(['cron', 'list']);
  assert.equal(cr.code, 0);

  const ka = await cli(['kanban', 'next']);
  assert.equal(ka.code, 0);

  const sk = await cli(['skills', 'list']);
  assert.equal(sk.code, 0);
  assert.match(sk.out, /backup-skill/); // restaurée par le test backup

  const gw = await cli(['gateway', 'status']);
  assert.equal(gw.code, 0);
  assert.match(gw.out, /telegram/);

  // run : session + message + streaming SSE jusqu'à la fin du run
  const run = await cli(['run', 'bonjour cli']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /pong\(bonjour cli\)/);

  // cron add via CLI (intervalle) puis list
  const cadd = await cli(['cron', 'add', 'job-cli', 'rappel', '--every', '3600']);
  assert.equal(cadd.code, 0, cadd.err);
  assert.match(cadd.out, /job créé/);
  const crl = await cli(['cron', 'list', '--json']);
  assert.match(crl.out, /job-cli/);

  // token absent → exit 2
  const noTok = await cli(['health'], { VIBECODEWEB_TOKEN: '' });
  assert.equal(noTok.code, 2);

  // mauvais token sur une route protégée → exit 1 (health est public, donc on teste sessions)
  const badTok = await cli(['sessions'], { VIBECODEWEB_TOKEN: 'mauvais-token-12345678' });
  assert.equal(badTok.code, 1);
  assert.match(badTok.err, /unauthorized|401/);
});

/* ---------- v8 §27 : titre de session généré par LLM (autotitle) ---------- */

test('autotitle : session sans titre → titre provisoire (60 car.) puis titre LLM après le 1er run ; PATCH manuel fige le titre', async () => {
  const s = await api('POST', '/api/sessions', {}); // sans titre → titleAuto=true
  const sid = s.json.session.id;
  assert.equal(s.json.session.title, null);
  assert.equal(s.json.session.titleAuto, true);

  await api('POST', `/api/sessions/${sid}/messages`, { text: 'comment déployer un vps avec caddy et nginx en reverse proxy tls' });
  {
    const deadline = Date.now() + 5000;
    let sess;
    while (Date.now() < deadline) {
      sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
      if (!sess.activeRunId && sess.entries.length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // le titre provisoire (60 car.) peut déjà avoir été remplacé par le titre LLM (faux vibe instantané)
    assert.ok(!sess.title || sess.title.startsWith('comment déployer') || sess.title.startsWith('pong('));
  }

  // le hook onRunFinished génère le titre (faux vibe → le titre devient « pong(…) »)
  const deadline = Date.now() + 10_000;
  let sess;
  while (Date.now() < deadline) {
    sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
    if (sess.titleAuto === false && sess.title && !sess.title.startsWith('comment déployer')) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(sess.titleAuto, false, 'titre LLM généré après le 1er run');
  assert.match(sess.title, /^pong\(/);

  // PATCH manuel → titleAuto=false, titre conservé
  await api('PATCH', `/api/sessions/${sid}`, { title: 'Mon titre manuel' });
  const after = await api('GET', `/api/sessions/${sid}`);
  assert.equal(after.json.session.title, 'Mon titre manuel');
  assert.equal(after.json.session.titleAuto, false);

  // pas de tmp restant
  const leftovers = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('vcw-title-'));
  assert.equal(leftovers.length, 0, 'workdir temporaire du titre nettoyé');
});

/* ---------- v8 §28 : historique des runs cron ---------- */

test('cron : historique des runs (status final + runId) renseigné à la fin du run', async () => {
  const created = await api('POST', '/api/cron', { name: 'hist', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 } });
  const id = created.json.job.id;
  assert.deepEqual(created.json.job.history, []);
  const run = await api('POST', `/api/cron/${id}/run`, {});
  assert.equal(run.status, 202);
  const deadline = Date.now() + 8000;
  let job;
  while (Date.now() < deadline) {
    job = (await api('GET', `/api/cron/${id}`)).json.job;
    if (job.history.length >= 1 && job.lastStatus === 'done') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(job.lastStatus, 'done');
  assert.equal(job.history.length, 1);
  assert.equal(job.history[0].status, 'done');
  assert.equal(job.history[0].runId, run.json.runId);
  await api('DELETE', `/api/cron/${id}`);
});

/* ---------- v8 §29 : pièces jointes gateway ---------- */

test('gateway Telegram : pièce jointe (document) téléchargée, écrite dans le workdir 0600, taggée dans le run', async () => {
  // active la gateway si un autre test l'a laissée éteinte
  const st = await api('GET', '/api/gateway/status');
  if (!st.json.telegram.enabled) {
    assert.equal((await api('POST', '/api/gateway/telegram/toggle', { enabled: true })).status, 200);
  }
  const homeDir = path.join(base, 'home');
  const target = path.join(homeDir, 'rapport.txt');
  try { fs.unlinkSync(target); } catch { /* absent */ }

  const before = tgSent.length;
  tgQueue.push({
    update_id: 9001,
    message: {
      message_id: 9001,
      date: 1,
      chat: { id: 424243, type: 'private', first_name: 'Pj' },
      from: { id: 2, first_name: 'Pj' },
      document: { file_id: 'doc1', file_name: 'rapport.txt', mime_type: 'text/plain' },
      caption: 'analyse ce fichier',
    },
  });

  const deadline = Date.now() + 20_000;
  while (tgSent.length <= before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length > before, 'sendMessage reçu après la pièce jointe');
  const last = tgSent[tgSent.length - 1];
  assert.equal(String(last.chat_id), '424243');
  // le prompt du run contient la légende + le tag de la pièce jointe
  assert.match(String(last.text), /analyse ce fichier/);
  assert.match(String(last.text), /\[pièce jointe: rapport\.txt\]/);
  // le fichier a bien été écrit dans le workdir de la session, en 0600, avec le contenu du mock
  assert.ok(fs.existsSync(target), 'rapport.txt présent dans le workdir');
  assert.equal(fs.readFileSync(target, 'utf8'), 'CONTENU-FICHIER-TEST');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  // audit : nom de fichier audité, jamais le token
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(raw.includes('gateway.attachment'));
  assert.ok(!raw.includes(TG_TOKEN));

  // collision de nom → suffixe -1
  const before2 = tgSent.length;
  tgQueue.push({
    update_id: 9002,
    message: {
      message_id: 9002,
      date: 1,
      chat: { id: 424243, type: 'private', first_name: 'Pj' },
      from: { id: 2, first_name: 'Pj' },
      document: { file_id: 'doc2', file_name: 'rapport.txt' },
      caption: 'encore',
    },
  });
  const deadline2 = Date.now() + 20_000;
  while (tgSent.length <= before2 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 200));
  assert.ok(fs.existsSync(path.join(homeDir, 'rapport-1.txt')), 'collision gérée (rapport-1.txt)');
  assert.match(String(tgSent[tgSent.length - 1].text), /\[pièce jointe: rapport-1\.txt\]/);

  await api('DELETE', '/api/gateway/telegram/chats/424243');
});

test('gateway Discord : pièce jointe (attachment url) téléchargée et taggée', async () => {
  const st = await api('GET', '/api/gateway/status');
  if (!st.json.discord.enabled) {
    assert.equal((await api('POST', '/api/gateway/discord/toggle', { enabled: true })).status, 200);
  }
  const homeDir = path.join(base, 'home');
  const target = path.join(homeDir, 'pic.png');
  try { fs.unlinkSync(target); } catch { /* absent */ }

  const before = dcSent.length;
  dcQueue.push({
    id: '9' + Date.now(),
    channel_id: DC_CHANNEL,
    content: 'regarde cette image',
    author: { id: 'user1', bot: false },
    attachments: [{ id: 'a1', url: `http://127.0.0.1:${dcPort}/files/pic.png`, filename: 'pic.png', size: 4 }],
  });
  const deadline = Date.now() + 20_000;
  while (dcSent.length <= before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(dcSent.length > before, 'réponse Discord reçue après la pièce jointe');
  assert.match(String(dcSent[dcSent.length - 1].content), /\[pièce jointe: pic\.png\]/);
  assert.ok(fs.existsSync(target), 'pic.png écrit dans le workdir');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

/* ---------- v8 §30 : commande bot /profile (profil/agent par room) ---------- */

test('gateway : /profile — voir, invalide, introuvable, activer (session agent=profil), none', async () => {
  // profil factice dans le homeDir de test
  const pdir = path.join(base, 'home', 'profiles', 'testprof');
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, 'profile.toml'), '[profile]\nname = "testprof"\n', { mode: 0o600 });

  const chatId = '777001';
  let n = tgSent.length;
  const send = async (text) => {
    await api('POST', '/api/gateway/telegram/test', { chatId, text });
    await waitTgSent(n + 1);
    const t = String(tgSent[n].text);
    n = tgSent.length;
    return t;
  };

  let t = await send('/profile');
  assert.match(t, /Profil actuel :/);
  assert.match(t, /testprof/); // listé comme disponible
  t = await send('/profile bogus!!');
  assert.match(t, /invalide/);
  t = await send('/profile inexistant');
  assert.match(t, /introuvable/);

  t = await send('/profile testprof');
  assert.match(t, /Profil « testprof » actif/);
  const chats = await api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c) => c.chatId === chatId);
  assert.ok(chat, 'room mappée');
  assert.equal(chat.profile, 'testprof');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.status, 200);
  assert.equal(sess.json.session.agent, 'testprof');
  assert.equal(sess.json.session.profile, 'testprof');

  // un message normal repart bien sur la session au profil choisi
  t = await send('salut profil');
  // 1er message de la session au profil : le prompt commence par le bloc mémoire du profil choisi
  // (le faux vibe ne renvoie que les 60 premiers caractères du prompt)
  assert.match(t, /pong\(\n\n\[MÉMOIRE PERSISTANTE — profil « testprof »\]/);

  t = await send('/profile none');
  assert.match(t, /défaut rétabli/);
  const chats2 = await api('GET', '/api/gateway/telegram/chats');
  const chat2 = chats2.json.chats.find((c) => c.chatId === chatId);
  assert.equal(chat2.profile, null);

  await api('DELETE', `/api/gateway/telegram/chats/${chatId}`);
});

/* ---------- v8 §31 : fork de session (API + CLI + MCP vcw_sessions_fork) ---------- */

test('fork de session : POST /api/sessions/:id/fork (copie transcript, nouvel id, vibeSessionId=null) + CLI + MCP', async () => {
  // session source avec un échange
  const s = await api('POST', '/api/sessions', { title: 'src-fork' });
  const sid = s.json.session.id;
  await api('POST', `/api/sessions/${sid}/messages`, { text: 'avant fork' });
  {
    const deadline = Date.now() + 8000;
    let sess;
    while (Date.now() < deadline) {
      sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
      if (!sess.activeRunId && sess.entries.length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(sess.entries.length >= 1);
  }

  // 404 sur id inconnu, 400 sur maxEntries invalide
  assert.equal((await api('POST', '/api/sessions/inexistant/fork', {})).status, 404);
  assert.equal((await api('POST', `/api/sessions/${sid}/fork`, { maxEntries: -1 })).status, 400);
  assert.equal((await api('POST', `/api/sessions/${sid}/fork`, { maxEntries: 99999 })).status, 400);

  // fork par défaut
  const f = await api('POST', `/api/sessions/${sid}/fork`, {});
  assert.equal(f.status, 201);
  const forked = f.json.session;
  assert.notEqual(forked.id, sid);
  assert.equal(forked.title, 'src-fork (fork)');
  assert.equal(forked.vibeSessionId, null);
  assert.equal(forked.workdir, s.json.session.workdir);
  assert.ok(forked.entries.length >= 1, 'transcript copié');
  assert.equal(forked.activeRunId, null);

  // fork avec titre + maxEntries
  const f2 = await api('POST', `/api/sessions/${sid}/fork`, { title: 'ma branche', maxEntries: 1 });
  assert.equal(f2.status, 201);
  assert.equal(f2.json.session.title, 'ma branche');
  assert.equal(f2.json.session.entries.length, 1);

  // persistance : le fork est lisible via l'API
  const got = await api('GET', `/api/sessions/${forked.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.json.session.id, forked.id);

  // CLI : vcw sessions fork <id>
  const cf = await cli(['sessions', 'fork', sid]);
  assert.equal(cf.code, 0, cf.err);
  const m = cf.out.match(/fork créé : ([A-Za-z0-9-]{36})/);
  assert.ok(m, 'id du fork parsé: ' + cf.out);
  assert.equal((await api('GET', `/api/sessions/${m[1]}`)).status, 200);

  // MCP : vcw_sessions_fork persiste le fork dans state.db (P2.10b — source unique, plus de sessions.json)
  const res = await mcpTools([{ id: 1, name: 'vcw_sessions_fork', arguments: { sessionId: sid, title: 'fork-mcp' } }]);
  const txt = res[1].result.content[0].text;
  assert.match(txt, /Session fork/);
  const mcpId = (txt.match(/([A-Za-z0-9-]{36})/) || [])[1];
  assert.ok(mcpId, 'id du fork MCP parsé: ' + txt);
  const db = openStateDb(path.join(base, 'data')); // 2e handle WAL sur le state.db du serveur de test
  try {
    const srow = db.prepare('SELECT id, title, vibe_session_id FROM sessions WHERE id = ?').get(mcpId);
    assert.ok(srow, 'fork MCP persisté dans state.db (table sessions)');
    assert.equal(srow.title, 'fork-mcp');
    assert.equal(srow.vibe_session_id, null);
    const nEntries = Number(db.prepare('SELECT COUNT(*) AS c FROM entries WHERE session_id = ?').get(mcpId).c);
    assert.ok(nEntries >= 1, 'entries du fork persistées dans state.db (table entries)');
  } finally {
    db.close();
  }
  assert.ok(!fs.existsSync(path.join(base, 'data', 'sessions.json')), 'aucun sessions.json (state.db = source unique)');
  // maxEntries invalide côté MCP → erreur propre
  const resBad = await mcpTools([{ id: 2, name: 'vcw_sessions_fork', arguments: { sessionId: 'bad!!' } }]);
  assert.match(resBad[2].result.content[0].text, /invalide/);
});

/* ---------- v8 §32 : push direct vers une room gateway (API + CLI) ---------- */

test('gateway : POST /api/gateway/:platform/send (push sans run) + vcw gateway send + validations + audit sans contenu', async () => {
  const before = tgSent.length;
  const r = await api('POST', '/api/gateway/telegram/send', { chatId: '424242', text: 'push manuel' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  const deadline = Date.now() + 5000;
  while (tgSent.length <= before && Date.now() < deadline) await new Promise((res) => setTimeout(res, 100));
  assert.ok(tgSent.length > before, 'sendMessage reçu (push direct, sans run)');
  assert.equal(String(tgSent[tgSent.length - 1].chat_id), '424242');
  assert.equal(String(tgSent[tgSent.length - 1].text), 'push manuel');

  // validations
  assert.equal((await api('POST', '/api/gateway/telegram/send', { chatId: '424242', text: '   ' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/send', { chatId: 'bad id!', text: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/send', { text: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/inconnue/send', { chatId: '1', text: 'x' })).status, 404);

  // CLI : vcw gateway send telegram 424242 push cli
  const before2 = tgSent.length;
  const c = await cli(['gateway', 'send', 'telegram', '424242', 'push', 'cli']);
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /envoyé sur telegram:424242/);
  const deadline2 = Date.now() + 5000;
  while (tgSent.length <= before2 && Date.now() < deadline2) await new Promise((res) => setTimeout(res, 100));
  assert.ok(tgSent.length > before2, 'sendMessage reçu via la CLI');
  assert.equal(String(tgSent[tgSent.length - 1].text), 'push cli');

  // audit : longueur seulement, jamais le contenu du message
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(raw.includes('gateway.send'));
  assert.ok(!raw.includes('push manuel') && !raw.includes('push cli'), 'contenu du push jamais audité');
});

/* ---------- v8 §33 : commande bot /title (renommer la conversation depuis la room) ---------- */

test('gateway : /title — voir, renommer la session de la room (titleAuto figé), persistance', async () => {
  const chatId = '888001';
  let n = tgSent.length;
  const send = async (text) => {
    await api('POST', '/api/gateway/telegram/test', { chatId, text });
    await waitTgSent(n + 1);
    const t = String(tgSent[n].text);
    n = tgSent.length;
    return t;
  };

  // /title sans conversation → invite à créer la conversation d'abord
  let t = await send('/title');
  assert.match(t, /Aucune conversation active/);

  // un message crée la room + session
  t = await send('bonjour pour title');
  assert.match(t, /pong\(bonjour pour title\)/);

  // /title <texte> renomme
  t = await send('/title Mon super titre');
  assert.match(t, /Titre mis à jour : « Mon super titre »/);
  const chats = await api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c) => c.chatId === chatId);
  assert.equal(chat.title, 'Mon super titre');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.json.session.title, 'Mon super titre');
  assert.equal(sess.json.session.titleAuto, false);

  // /title seul → titre actuel
  t = await send('/title');
  assert.match(t, /Titre actuel : « Mon super titre »/);

  await api('DELETE', `/api/gateway/telegram/chats/${chatId}`);
});

/* ---------- v8 §34 : commande bot /model (modèle de la room, appliqué à une nouvelle conversation) ---------- */

test('gateway : /model — voir, invalide, activer (nouvelle session avec model=<nom>)', async () => {
  const chatId = '888002';
  let n = tgSent.length;
  const send = async (text) => {
    await api('POST', '/api/gateway/telegram/test', { chatId, text });
    await waitTgSent(n + 1);
    const t = String(tgSent[n].text);
    n = tgSent.length;
    return t;
  };

  let t = await send('/model');
  assert.match(t, /Modèle actuel :/);
  t = await send('/model bad model!!');
  assert.match(t, /invalide/);

  const before = await api('GET', '/api/gateway/telegram/chats');
  const old = before.json.chats.find((c) => c.chatId === chatId);
  t = await send('/model test-model-x');
  assert.match(t, /Modèle « test-model-x » actif/);
  const after = await api('GET', '/api/gateway/telegram/chats');
  const chat = after.json.chats.find((c) => c.chatId === chatId);
  assert.ok(chat, 'room remappée');
  if (old) assert.notEqual(chat.sessionId, old.sessionId, 'nouvelle session créée');
  const sess = await api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(sess.json.session.model, 'test-model-x');

  // la conversation repart bien sur la nouvelle session
  t = await send('avec le nouveau modèle');
  assert.match(t, /pong\(avec le nouveau modèle\)/);

  await api('DELETE', `/api/gateway/telegram/chats/${chatId}`);
});

/* ---------- v8 §35 : indicateur « écrit… » pendant le run (Telegram sendChatAction, Discord /typing) ---------- */

test('gateway : typing — sendChatAction (tg) et POST /typing (discord) émis à la réception d’un message', async () => {
  const st = await api('GET', '/api/gateway/status');
  if (!st.json.telegram.enabled) await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  if (!st.json.discord.enabled) await api('POST', '/api/gateway/discord/toggle', { enabled: true });

  // Telegram : un message entrant déclenche sendChatAction typing
  const a0 = tgActions.length;
  const s0 = tgSent.length;
  tgQueue.push({
    update_id: 9501,
    message: { message_id: 9501, date: 1, chat: { id: 424244, type: 'private' }, from: { id: 3 }, text: 'avec typing' },
  });
  let deadline = Date.now() + 20_000;
  while (tgSent.length <= s0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length > s0, 'réponse reçue');
  assert.match(String(tgSent[tgSent.length - 1].text), /pong\(avec typing\)/);
  const act = tgActions.slice(a0).find((a) => String(a.chat_id) === '424244' && a.action === 'typing');
  assert.ok(act, 'sendChatAction typing envoyé pour 424244');

  // Discord : POST /channels/<id>/typing
  const t0 = dcTyping.length;
  const d0 = dcSent.length;
  dcQueue.push({ id: '95' + Date.now(), channel_id: DC_CHANNEL, content: 'typing dc', author: { id: 'user1', bot: false } });
  deadline = Date.now() + 20_000;
  while (dcSent.length <= d0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(dcSent.length > d0, 'réponse discord reçue');
  assert.ok(dcTyping.slice(t0).includes(DC_CHANNEL), 'POST /typing reçu pour le salon discord');

  await api('DELETE', '/api/gateway/telegram/chats/424244').catch(() => {});
});

/* ---------- v8 §36 : CLI vcw gateway chats / link / unlink / on / off / test ---------- */

test('CLI vcw gateway : chats, link, unlink, off/on, test', async () => {
  // session à lier
  const s = await api('POST', '/api/sessions', { title: 'cli-gw-link' });
  const sid = s.json.session.id;

  const link = await cli(['gateway', 'link', 'telegram', '999001', sid, '--label', 'Test CLI']);
  assert.equal(link.code, 0, link.err);
  assert.match(link.out, /999001.*liée/);

  const chats = await cli(['gateway', 'chats', 'telegram']);
  assert.equal(chats.code, 0, chats.err);
  assert.match(chats.out, /999001/);
  assert.match(chats.out, new RegExp(sid));

  // la room liée pointe bien sur la session voulue côté API
  const apiChats = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(apiChats.json.chats.find((c) => c.chatId === '999001').sessionId, sid);

  // test via CLI → message enfilé → run → pong
  const s0 = tgSent.length;
  const t = await cli(['gateway', 'test', 'telegram', '999001', 'via cli gateway test']);
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /enfilé/);
  const deadline = Date.now() + 20_000;
  while (tgSent.length <= s0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length > s0);
  assert.match(String(tgSent[tgSent.length - 1].text), /pong\(via cli gateway test\)/);

  // off puis on
  const off = await cli(['gateway', 'off', 'telegram']);
  assert.equal(off.code, 0, off.err);
  assert.equal((await api('GET', '/api/gateway/status')).json.telegram.enabled, false);
  const on = await cli(['gateway', 'on', 'telegram']);
  assert.equal(on.code, 0, on.err);
  assert.equal((await api('GET', '/api/gateway/status')).json.telegram.enabled, true);

  // unlink
  const un = await cli(['gateway', 'unlink', 'telegram', '999001']);
  assert.equal(un.code, 0, un.err);
  assert.match(un.out, /dissociée/);
  const apiChats2 = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(apiChats2.json.chats.find((c) => c.chatId === '999001'), undefined);
});

/* ---------- v8 §37 : épinglage de sessions (PATCH pinned) ---------- */

test('session : PATCH pinned (épingler/désépingler) + validation 400', async () => {
  const s = await api('POST', '/api/sessions', { title: 'a épingler' });
  const sid = s.json.session.id;
  assert.equal(s.json.session.pinned, undefined);

  const p = await api('PATCH', `/api/sessions/${sid}`, { pinned: true });
  assert.equal(p.status, 200);
  assert.equal(p.json.session.pinned, true);
  const got = await api('GET', `/api/sessions/${sid}`);
  assert.equal(got.json.session.pinned, true, 'persisté');

  // validation
  assert.equal((await api('PATCH', `/api/sessions/${sid}`, { pinned: 'oui' })).status, 400);

  const p2 = await api('PATCH', `/api/sessions/${sid}`, { pinned: false });
  assert.equal(p2.json.session.pinned, false);
  // PATCH titre coexiste
  const p3 = await api('PATCH', `/api/sessions/${sid}`, { title: 'titre modifié', pinned: true });
  assert.equal(p3.json.session.title, 'titre modifié');
  assert.equal(p3.json.session.pinned, true);
  await api('DELETE', `/api/sessions/${sid}`);
});

/* ---------- v8 §38 : commande bot /compact (réponse honnête : compaction auto côté vibe) ---------- */

test('gateway : /compact répond que vibe compacte automatiquement le contexte', async () => {
  const chatId = '888003';
  let n = tgSent.length;
  await api('POST', '/api/gateway/telegram/test', { chatId, text: '/compact' });
  await waitTgSent(n + 1);
  assert.match(String(tgSent[n].text), /compacté automatiquement/);
  await api('DELETE', `/api/gateway/telegram/chats/${chatId}`);
});

/* ---------- v8 §39 : chat d'équipe — pièce jointe, mention, anti-doublon (entryId/runId) ---------- */

test('team §39 : message avec PJ + @mention → PJ écrite 0600 dans le workdir, taggée ; entrées membres avec runId/entryId', async () => {
  // agents vibe factices (TOML requis par validateTeamPayload)
  const adir = path.join(vibeHomeDir, '.vibe', 'agents');
  fs.mkdirSync(adir, { recursive: true });
  for (const a of ['agentA', 'agentB']) {
    fs.writeFileSync(path.join(adir, a + '.toml'), '[agent]\nagent_type = "agent"\n', { mode: 0o600 });
  }

  const created = await api('POST', '/api/teams', {
    name: 'Salle test 39',
    task: 'tester la salle §39',
    members: [{ kind: 'vibe', agent: 'agentA' }, { kind: 'vibe', agent: 'agentB' }],
    maxRounds: 2, // tour 0 = agentB (mention), tour 1 = agentA (round-robin)
  });
  assert.equal(created.status, 201);
  const tid = created.json.team.id;

  const msg = await api('POST', `/api/teams/${tid}/messages`, {
    text: '@agentB salut',
    attachments: [{ name: 'note.txt', content: 'contenu test 39' }],
  });
  assert.equal(msg.status, 202);
  assert.equal(msg.json.started, true, 'le message déclenche un run');

  // attendre la fin du run
  const deadline = Date.now() + 25_000;
  let team;
  while (Date.now() < deadline) {
    team = (await api('GET', `/api/teams/${tid}`)).json.team;
    if (team.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(team && team.status !== 'running', 'run terminé');

  // PJ écrite dans le homeDir (salle hors projet) en 0600 + taggée dans l'entrée « Vous »
  const pj = path.join(base, 'home', 'note.txt');
  assert.ok(fs.existsSync(pj), 'note.txt écrite dans le workdir de la salle');
  assert.equal(fs.readFileSync(pj, 'utf8'), 'contenu test 39');
  assert.equal(fs.statSync(pj).mode & 0o777, 0o600);
  const vous = team.transcript.find((e) => e.memberIndex === -1);
  assert.ok(vous, 'entrée humaine dans le transcript');
  assert.match(vous.text, /\[pièce jointe: note\.txt\]/);
  assert.deepEqual(vous.mentions, ['agentB']);

  // entrées membres : runId + entryId renseignés (contrat anti-doublon live/final côté UI §39)
  const memberEntries = team.transcript.filter((e) => e.memberIndex >= 0);
  assert.ok(memberEntries.length >= 1, 'au moins une réponse de membre');
  for (const e of memberEntries) {
    assert.ok(e.runId, 'runId présent');
    assert.ok(e.entryId, 'entryId présent');
  }
  // agentB a été mentionnée → elle a parlé en priorité au tour 0
  assert.equal(memberEntries[0].memberIndex, 1, 'agentB a pris la parole en premier (mention)');
  const bCount = memberEntries.filter((e) => e.memberIndex === 1).length;
  assert.equal(bCount, 1, 'agentB n’a parlé qu’une fois');

  // validations PJ
  assert.equal((await api('POST', `/api/teams/${tid}/messages`, { text: 'x', attachments: [{ name: '../evil.txt', content: 'x' }] })).status, 400);
  assert.equal((await api('POST', `/api/teams/${tid}/messages`, { text: 'x', attachments: [{ name: 'ok.txt' }] })).status, 400);
  assert.equal((await api('POST', `/api/teams/${tid}/messages`, { text: 'x', attachments: 'non' })).status, 400);

  await api('DELETE', `/api/teams/${tid}`);
});

/* ---------- v8 §40 : install du pont MCP purge le cache de descripteurs vibe (TTL 24 h) ---------- */

test('tools install : purge du cache descripteurs MCP « vibecodeweb-tools » (les nouveaux outils vcw_* seront découverts)', async () => {
  // faux cache de descripteurs vibe (clé = fingerprint config, TTL 24 h) : 1 entrée notre serveur + 1 leurre
  // emplacement réel du cache de vibe : <HOME>/.vibe/logs/mcp-descriptors (vibeHome() = parent de .vibe)
  const cacheDir = path.join(vibeHomeDir, '.vibe', 'logs', 'mcp-descriptors', 'unified', 'v2');
  fs.mkdirSync(cacheDir, { recursive: true });
  const mine = path.join(cacheDir, 'aaaa.json');
  const other = path.join(cacheDir, 'bbbb.json');
  fs.writeFileSync(mine, JSON.stringify({ sourceName: 'vibecodeweb-tools', descriptors: [{ name: 'vcw_memory_write' }] }));
  fs.writeFileSync(other, JSON.stringify({ sourceName: 'graphify', descriptors: [{ name: 'query_graph' }] }));

  const r = await api('POST', '/api/tools/install', {});
  assert.equal(r.status, 200);
  assert.ok(r.json.cachePurged >= 1, 'cachePurged >= 1: ' + JSON.stringify(r.json));
  assert.ok(!fs.existsSync(mine), 'entrée vibecodeweb-tools purgée');
  assert.ok(fs.existsSync(other), 'entrée étrangère (graphify) conservée');
});

/* ---------- v8 §43 : hardening sécurité (audit) — régressions ---------- */

test('B10 : GET /api/meta n’expose plus homeDir ni allowedDirs', async () => {
  const m = await api('GET', '/api/meta');
  assert.equal(m.status, 200);
  assert.equal(m.json.homeDir, undefined);
  assert.equal(m.json.allowedDirs, undefined);
  assert.ok(m.json.version, 'le reste du meta est intact');
});

test('B9 : création de session — modèle hors whitelist → 400', async () => {
  assert.equal((await api('POST', '/api/sessions', { title: 'x', model: 'bad model!!' })).status, 400);
  assert.equal((await api('POST', '/api/sessions', { title: 'x', model: 'm'.repeat(65) })).status, 400);
  const ok = await api('POST', '/api/sessions', { title: 'x', model: 'mistral-large-4-0' });
  assert.equal(ok.status, 201);
  await api('DELETE', `/api/sessions/${ok.json.session.id}`);
});

test('B1 : pièce jointe de session — segments en dotfile (.git/hooks/…) refusés', async () => {
  const s = await api('POST', '/api/sessions', { title: 'b1' });
  const sid = s.json.session.id;
  assert.equal((await api('POST', `/api/sessions/${sid}/attachments`, { name: '.git/hooks/x', content: 'x' })).status, 400);
  assert.equal((await api('POST', `/api/sessions/${sid}/attachments`, { name: 'sous/.env', content: 'x' })).status, 400);
  assert.equal((await api('POST', `/api/sessions/${sid}/attachments`, { name: 'note.txt', content: 'ok' })).status, 200);
  await api('DELETE', `/api/sessions/${sid}`);
});

test('M9 : le bundle de backup masque les headers sensibles des outils custom', async () => {
  const c = await api('POST', '/api/tools', {
    name: 'vcw_sectest',
    description: 'outil de test masquage',
    type: 'http',
    http: { method: 'GET', url: 'https://api.example.com/x', headers: { Authorization: 'Bearer topsecret-xyz', 'X-Api-Key': 'key-abc-123' } },
    params: { type: 'object', properties: {} },
  });
  assert.equal(c.status, 201);
  const ex = await api('GET', '/api/backup/export');
  assert.equal(ex.status, 200);
  assert.ok(!ex.text.includes('topsecret-xyz'), 'Bearer non exporté');
  assert.ok(!ex.text.includes('key-abc-123'), 'api key non exportée');
  assert.ok(ex.text.includes('vcw_sectest'), 'le nom de l’outil reste présent');
  await api('DELETE', '/api/tools/vcw_sectest');
});

test('M3 : pièce jointe d’équipe — traversée ../ refusée par le contrôle realpath', async () => {
  const adir = path.join(vibeHomeDir, '.vibe', 'agents');
  fs.mkdirSync(adir, { recursive: true });
  for (const a of ['agentA', 'agentB']) fs.writeFileSync(path.join(adir, a + '.toml'), '[agent]\nagent_type = "agent"\n', { mode: 0o600 });
  const created = await api('POST', '/api/teams', { name: 'Salle M3', task: 't', members: [{ kind: 'vibe', agent: 'agentA' }], maxRounds: 1 });
  const tid = created.json.team.id;
  const bad = await api('POST', `/api/teams/${tid}/messages`, { text: 'x', attachments: [{ name: '../evil.txt', content: 'x' }] });
  assert.equal(bad.status, 400, 'traversée refusée');
  assert.ok(!fs.existsSync(path.join(base, 'evil.txt')), 'aucune écriture hors du workdir');
  await api('DELETE', `/api/teams/${tid}`);
});

test('M10/M11 : CLI — exports en 0600, http non-loopback refusé', async () => {
  const s = await api('POST', '/api/sessions', { title: 'cli-sec' });
  const sid = s.json.session.id;
  const f = path.join(base, 'export-sec.json');
  const ex = await cli(['sessions', 'export', sid, f]);
  assert.equal(ex.code, 0, ex.err);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600, 'export CLI en 0600');
  const bad = await cli(['health'], { VIBECODEWEB_URL: 'http://example.com' });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /https/i);
  const okLocal = await cli(['health'], { VIBECODEWEB_URL: 'http://127.0.0.1:' + PORT });
  assert.equal(okLocal.code, 0, 'http loopback autorisé');
  await api('DELETE', `/api/sessions/${sid}`);
});

test('H2 : allowlist gateway VIBECODEWEB_GATEWAY_ALLOWED_CHATS — room hors liste ignorée (audit denied, aucun run)', async () => {
  // reboot du serveur AVEC l'allowlist (room 424242 autorisée seulement)
  try { server.kill('SIGKILL'); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 400));
  await spawnServer({ VIBECODEWEB_GATEWAY_ALLOWED_CHATS: 'telegram:424242' });

  // room listée → message accepté → run → pong
  const before = tgSent.length;
  await api('POST', '/api/gateway/telegram/test', { chatId: '424242', text: 'allowé' });
  let deadline = Date.now() + 20_000;
  while (tgSent.length <= before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(tgSent.length > before, 'room autorisée : run exécuté');
  assert.match(String(tgSent[tgSent.length - 1].text), /pong\(allowé\)/);

  // room NON listée → ignorée : pas de sendMessage, audit gateway.message.denied, contenu jamais loggué
  const before2 = tgSent.length;
  await api('POST', '/api/gateway/telegram/test', { chatId: '666666', text: 'refusé-secret' });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(tgSent.length, before2, 'aucun run pour la room non listée');
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(raw.includes('gateway.message.denied'), 'audit denied présent');
  assert.ok(!raw.includes('refusé-secret'), 'contenu du message refusé jamais loggué');

  // retour à un serveur sans allowlist pour la suite de la suite
  try { server.kill('SIGKILL'); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 400));
  await spawnServer();
});
