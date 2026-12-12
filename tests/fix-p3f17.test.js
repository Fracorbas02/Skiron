// tests/fix-p3f17.test.js — phase 3, tâche F17 (audit §2 B14) : petits bugs divers.
//
// (a) profiles.js sessionMemoryHook : en headless, les messages USER ont aussi type === 'message'
//     → l'ancien critère « e.type === 'message' » pouvait retenir le dernier message utilisateur
//     comme « Réponse » indexée dans memory/SESSIONS.md ; on ne garde que role/type assistant.
// (b) server.js POST /api/sessions/:id/messages : le titre auto était fixé AVANT le contrôle 409
//     (un message refusé modifiait quand même le titre) → déplacé après ; et
//     fs.realpathSync(s.workdir) sans try/catch → 400 propre si le workdir a été supprimé (pas 500).
// (c) server.js POST /api/sessions/:id/fork copiait le champ gateway (et source) → la copie est
//     une session web neuve : gateway/source non repris.
// (d) vibe.js pont headless : /stop n'envoyait que SIGTERM → escalade SIGKILL après KILL_GRACE_MS
//     (5 s), comme le timeout §5.11.
// (e) skillsmd.js writeSkillFile : tmp + process.pid → suffixe uuid (deux écritures simultanées
//     dans le même process ne partagent plus le même fichier tmp).
// (f) vérification denylist S4 : un outil custom nommé comme un natif du pont MCP (forme pleine
//     « vcw_x » ou forme nue « x ») est refusé à la création (POST /api/tools) et à l'édition
//     (PUT /api/tools/:id) → 400.
//
// Intégration par les VRAIS chemins : boot du vrai server.js en process fils, faux binaire vibe
// headless (jamais de vrai run vibe), mock API Telegram minimal, données 100 % en tmpdir.
// Ports aléatoires 17000–17499 + retry (contrat §49.1).
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p3f17.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSkillFile, parseSkillMd } from '../src/core/skillsmd.js';
import { NATIVE_TOOLS } from '../src/mcp-tools-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/* ---------- contrat §49.1 : ports aléatoires 17000–17499 + retry ---------- */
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

/* ---------- env de boot : 100 % tmpdir, jamais de données réelles ---------- */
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
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_RUN_TIMEOUT_SEC: '300',
    ...extra,
  };
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // ownership : /api/meta avec NOTRE token ne répond 200 que sur le serveur lancé ici
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile };
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error(`boot timeout port ${port}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = randomPort(); // 17000–17499 + retry (contrat §49.1)
    try {
      return await bootServerOnce(base, makeEnv(base, extraEnv), port);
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

async function waitFor(cond, timeoutMs = 20000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- faux binaire vibe headless (jamais de vrai run vibe) ----------
 * Comportement selon le prompt (-p) :
 *   - contient STUBBORN → piège SIGTERM (écrit TERM dans le log), reste vivant 60 s,
 *     écrit ALIVE-7S à 7 s s'il est toujours vivant (ne meurt que par SIGKILL) ;
 *   - contient HOOKA    → émet user/assistant/user (type 'message') puis exit 0 ;
 *   - sinon             → dort 8 s, émet une ligne assistant, exit 0. */
function writeFakeVibe(base) {
  const argvLog = path.join(base, 'vibe-argv.log');
  const stubbornLog = path.join(base, 'f17-stubborn.log');
  const p = path.join(base, 'fake-vibe');
  const lines = [
    '#!/usr/bin/node',
    "import fs from 'node:fs';",
    'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }',
    `const argvLog = ${JSON.stringify(argvLog)};`,
    `const stubbornLog = ${JSON.stringify(stubbornLog)};`,
    'fs.appendFileSync(argvLog, JSON.stringify(process.argv) + "\\n");',
    'const i = process.argv.indexOf("-p"); const p = i >= 0 ? String(process.argv[i + 1]) : "";',
    'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'if (p.includes("STUBBORN")) {',
    '  fs.appendFileSync(stubbornLog, "START\\n");',
    '  process.on("SIGTERM", () => { fs.appendFileSync(stubbornLog, "TERM\\n"); });',
    '  setTimeout(() => { fs.appendFileSync(stubbornLog, "ALIVE-7S\\n"); }, 7000);',
    '  setTimeout(() => { process.exit(0); }, 60000);',
    '} else if (p.includes("HOOKA")) {',
    '  emit({ id: "u1", sessionId: "fs-1", type: "message", role: "user", text: "QUESTION-UNE-F17A" });',
    '  emit({ id: "a1", sessionId: "fs-1", type: "message", role: "assistant", text: "REPONSE-F17A" });',
    '  emit({ id: "u2", sessionId: "fs-1", type: "message", role: "user", text: "QUESTION-DEUX-F17A" });',
    '  process.exit(0);',
    '} else {',
    '  setTimeout(() => { emit({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" }); process.exit(0); }, 8000);',
    '}',
  ];
  fs.writeFileSync(p, lines.join('\n') + '\n', { mode: 0o755 });
  return { bin: p, argvLog, stubbornLog };
}

/* ---------- mock API Telegram minimal (ports aléatoires aussi) ---------- */
function startTgMock() {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') return json({ ok: true, result: [] });
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => json({ ok: true, result: { message_id: 1 } }));
      return;
    }
    return json({ ok: true, result: true });
  });
  return listen(srv).then((port) => ({ srv, port }));
}

/* ---------- setup : vrai server.js booté en fils + faux vibe ---------- */
async function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3f17-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fake = writeFakeVibe(base);
  let tg = null;
  const extra = {
    VIBECODEWEB_VIBE_BIN: fake.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
  };
  if (opts.withTelegram) {
    tg = await startTgMock();
    extra.TELEGRAM_BOT_TOKEN = 'tg-token-p3f17';
    extra.VIBECODEWEB_TELEGRAM_API_BASE = `http://127.0.0.1:${tg.port}`;
    extra.VIBECODEWEB_GATEWAY_POLL_SEC = '3600'; // pas de polling pendant le test
  }
  const { srv, port, logFile } = await bootServerRetry(base, extra);
  const h = {
    base,
    home: fs.realpathSync(path.join(base, 'home')),
    fake,
    tg,
    srv,
    port,
    logFile,
    api: apiFn(port),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    if (tg) { try { tg.srv.close(); } catch { /* ignore */ } }
    await sleep(150);
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return h;
}

const img = () => ({ name: 'image.png', mimeType: 'image/png', dataBase64: PNG_B64 });
const activeRunId = async (api, sid) => (await api('GET', `/api/sessions/${sid}`)).json.session.activeRunId;

/* ================= (a) F17(a)/B14 — hook mémoire : dernier entry user headless ≠ Réponse ================= */

test('F17(a)/B14 — sessionMemoryHook : en headless, le dernier message user (type "message") n\'est PAS pris comme Réponse', async (t) => {
  const h = await setup(t);
  const prof = await h.api('POST', '/api/profiles', { name: 'f17a', displayName: 'F17A' });
  assert.equal(prof.status, 201, prof.text);
  const chat = await h.api('POST', '/api/profiles/f17a/chat', {});
  assert.equal(chat.status, 201, chat.text);
  const sid = chat.json.session.id;
  assert.equal(chat.json.session.profile, 'f17a', 'session liée au profil');

  // le faux vibe émet user/assistant/user : le DERNIER entry est un message user (type 'message')
  const m = await h.api('POST', `/api/sessions/${sid}/messages`, { text: 'HOOKA question profil' });
  assert.equal(m.status, 202, m.text);

  const sessionsMd = path.join(h.base, 'home', 'profiles', 'f17a', 'memory', 'SESSIONS.md');
  const ok = await waitFor(() => fs.existsSync(sessionsMd) && fs.readFileSync(sessionsMd, 'utf8').includes('REPONSE-F17A'), 20000);
  assert.ok(ok, `SESSIONS.md indexé avec la réponse assistant — contenu: ${fs.existsSync(sessionsMd) ? fs.readFileSync(sessionsMd, 'utf8') : '(absent)'}`);
  const content = fs.readFileSync(sessionsMd, 'utf8');
  assert.ok(content.includes('- Question : QUESTION-DEUX-F17A'), 'le dernier message user est bien la Question');
  assert.ok(content.includes('- Réponse : REPONSE-F17A'), 'la Réponse est le dernier entry ASSISTANT');
  assert.ok(!content.includes('Réponse : QUESTION-DEUX-F17A'), 'le message user final n\'est PAS retenu comme Réponse (B14 corrigé)');
});

/* ================= (b) F17(b)/B14 — titre fixé APRÈS le 409 ; workdir supprimé → 400 ================= */

test('F17(b)/B14 — POST messages : un 2e message refusé (409) ne fige PAS le titre de la session', async (t) => {
  const h = await setup(t);
  const created = await h.api('POST', '/api/sessions', { workdir: h.home });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  assert.ok(!created.json.session.title, 'titre null à la création');

  // 1er message : image seule (texte vide) → run actif (faux vibe lent 8 s) ; titre posé à '' (falsy)
  const m1 = await h.api('POST', `/api/sessions/${sid}/messages`, { text: '', images: [img()] });
  assert.equal(m1.status, 202, m1.text);
  const active = await waitFor(async () => (await activeRunId(h.api, sid)) != null, 8000);
  assert.ok(active, 'run actif après le 1er message');

  // 2e message pendant le run → 409 ; il ne doit PAS fixer le titre (titre vide = falsy)
  const m2 = await h.api('POST', `/api/sessions/${sid}/messages`, { text: 'TITRE-REFUSE-F17B' });
  assert.equal(m2.status, 409, m2.text);
  assert.equal(m2.json.error, 'conflict');
  const s = await h.api('GET', `/api/sessions/${sid}`);
  assert.ok(!s.json.session.title, `titre toujours vide après le 409 (reçu ${JSON.stringify(s.json.session.title)})`);

  await waitFor(async () => (await activeRunId(h.api, sid)) == null, 15000); // laisse le run finir
});

test('F17(b)/B14 — workdir supprimé entre-temps : POST messages avec image → 400 propre (pas un 500 ENOENT)', async (t) => {
  const h = await setup(t);
  const wd = path.join(h.base, 'wd-f17b2');
  fs.mkdirSync(wd, { recursive: true });
  const created = await h.api('POST', '/api/sessions', { workdir: wd, title: 'wd-f17b2' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;

  fs.rmSync(wd, { recursive: true, force: true }); // workdir supprimé après la création

  const withImg = await h.api('POST', `/api/sessions/${sid}/messages`, { text: 'hello', images: [img()] });
  assert.equal(withImg.status, 400, `400 attendu avec image (reçu ${withImg.status} ${withImg.text})`);
  assert.equal(withImg.json.error, 'bad_request');
  assert.ok(/workdir/i.test(withImg.json.message || ''), `message explicite workdir: ${withImg.text}`);

  const textOnly = await h.api('POST', `/api/sessions/${sid}/messages`, { text: 'hello2' });
  assert.equal(textOnly.status, 400, `400 attendu aussi en texte seul (reçu ${textOnly.status} ${textOnly.text})`);
  assert.equal(textOnly.json.error, 'bad_request');

  const health = await h.api('GET', '/api/health');
  assert.equal(health.status, 200, 'le serveur ne crash pas sur le workdir supprimé');
});

/* ================= (c) F17(c)/B14 — fork : gateway/source non copiés ================= */

test('F17(c)/B14 — fork d\'une session gateway (telegram) puis d\'une session cron : gateway/source NON copiés', async (t) => {
  const h = await setup(t, { withTelegram: true });

  // session créée par le vrai chemin gateway (ensureRoom pose gateway: 'telegram')
  const on = await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  const tst = await h.api('POST', '/api/gateway/telegram/test', { chatId: '171717', text: 'salut fork f17c' });
  assert.equal(tst.status, 202, tst.text);
  const chats = await h.api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c) => c.chatId === '171717');
  assert.ok(chat && chat.sessionId, `room mappée à une session — reçu ${JSON.stringify(chats.json)}`);
  const src = await h.api('GET', `/api/sessions/${chat.sessionId}`);
  assert.equal(src.status, 200);
  assert.equal(src.json.session.gateway, 'telegram', 'la session source a bien le champ gateway');

  const fork = await h.api('POST', `/api/sessions/${chat.sessionId}/fork`, {});
  assert.equal(fork.status, 201, fork.text);
  const f = fork.json.session;
  assert.notEqual(f.id, chat.sessionId);
  assert.ok(!f.gateway, `gateway non copié sur le fork (reçu ${JSON.stringify(f.gateway)})`);
  assert.ok(!f.source, `source non copié sur le fork (reçu ${JSON.stringify(f.source)})`);
  assert.equal(f.vibeSessionId, null, 'vibeSessionId remis à zéro');

  // session cron (source: 'cron') via le vrai chemin POST /api/cron + POST /api/cron/:id/run
  const c = await h.api('POST', '/api/cron', {
    name: 'f17c-cron',
    prompt: 'bonjour cron f17c',
    schedule: { kind: 'interval', everySec: 3600 },
    enabled: false,
  });
  assert.equal(c.status, 201, c.text);
  const run = await h.api('POST', `/api/cron/${c.json.job.id}/run`, {});
  assert.equal(run.status, 202, run.text);
  assert.ok(run.json.sessionId, 'run cron → sessionId');
  const cronSess = await h.api('GET', `/api/sessions/${run.json.sessionId}`);
  assert.equal(cronSess.json.session.source, 'cron', 'la session cron a bien source=cron');
  const fork2 = await h.api('POST', `/api/sessions/${run.json.sessionId}/fork`, {});
  assert.equal(fork2.status, 201, fork2.text);
  assert.ok(!fork2.json.session.source, `source 'cron' non copié sur le fork (reçu ${JSON.stringify(fork2.json.session.source)})`);
  assert.ok(!fork2.json.session.gateway, 'gateway non copié sur le fork cron');
});

/* ================= (d) F17(d)/B14 — /stop headless : escalade SIGKILL après SIGTERM ================= */

test('F17(d)/B14 — /stop sur un fils qui ignore SIGTERM → SIGKILL d\'escalade après ~5 s (KILL_GRACE_MS)', async (t) => {
  const h = await setup(t);
  const created = await h.api('POST', '/api/sessions', { workdir: h.home, title: 'stubborn-f17d' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;

  const m = await h.api('POST', `/api/sessions/${sid}/messages`, { text: 'STUBBORN stop me' });
  assert.equal(m.status, 202, m.text);
  const active = await waitFor(async () => (await activeRunId(h.api, sid)) != null, 8000);
  assert.ok(active, 'run actif (faux vibe STUBBORN)');
  // attendre que le fils ait booté et installé son handler SIGTERM (marqueur START)
  const started = await waitFor(() => fs.existsSync(h.fake.stubbornLog) && fs.readFileSync(h.fake.stubbornLog, 'utf8').includes('START'), 8000);
  assert.ok(started, 'le fils STUBBORN a démarré et piège SIGTERM');

  const t0 = Date.now();
  const stop = await h.api('POST', `/api/sessions/${sid}/stop`, {});
  assert.equal(stop.status, 200, stop.text);

  // le fils piège SIGTERM et reste vivant 60 s : seul le SIGKILL d'escalade (5 s) peut le tuer
  const done = await waitFor(async () => (await activeRunId(h.api, sid)) == null, 14000);
  const elapsed = Date.now() - t0;
  assert.ok(done, `run terminé après le stop grâce au SIGKILL d'escalade (${elapsed} ms)`);
  assert.ok(elapsed >= 4000 && elapsed < 13000, `escalade après ~5 s (reçu ${elapsed} ms)`);

  await sleep(Math.max(0, 8500 - elapsed)); // attendre le marqueur « vivant à 7 s » du fils
  const log = fs.existsSync(h.fake.stubbornLog) ? fs.readFileSync(h.fake.stubbornLog, 'utf8') : '';
  assert.ok(log.includes('START'), 'le fils a démarré');
  assert.ok(log.includes('TERM'), 'le fils a reçu le SIGTERM (et l\'a ignoré)');
  assert.ok(!log.includes('ALIVE-7S'), 'le fils a été tué par SIGKILL avant 7 s — sans escalade il serait encore vivant');
});

/* ================= (e) F17(e)/B14 — writeSkillFile : suffixe tmp uuid ================= */

test('F17(e)/B14 — writeSkillFile : le tmp a un suffixe uuid (pas process.pid), écritures concurrentes sans résidu', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p3f17-skills-'));
  try {
    // capture du chemin tmp réellement utilisé (fs default export = objet partagé mutable)
    const orig = fs.writeFileSync;
    const tmpPaths = [];
    fs.writeFileSync = function (p, ...a) {
      tmpPaths.push(String(p));
      return orig.call(this, p, ...a);
    };
    let res;
    try {
      res = writeSkillFile(dir, { name: 'f17e', description: 'test', content: 'corps' });
    } finally {
      fs.writeFileSync = orig;
    }
    const file = path.join(dir, 'f17e', 'SKILL.md');
    assert.equal(res.path, file);
    assert.equal(tmpPaths.length, 1, `une seule écriture tmp (reçu ${JSON.stringify(tmpPaths)})`);
    assert.ok(tmpPaths[0].startsWith(file + '.tmp-'), `tmp = file + suffixe (reçu ${tmpPaths[0]})`);
    assert.match(tmpPaths[0], /\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, `suffixe uuid (reçu ${tmpPaths[0]})`);
    assert.notEqual(tmpPaths[0], `${file}.tmp-${process.pid}`, 'le suffixe n\'est PLUS process.pid (deux écritures simultanées même process auraient le même tmp)');

    // 8 écritures dans le même process : aucun résidu .tmp-*, contenu final valide
    await Promise.all([...Array(8)].map((_, i) => writeSkillFile(dir, { name: 'f17e', description: `d${i}`, content: `corps ${i}` })));
    const left = fs.readdirSync(path.join(dir, 'f17e')).sort();
    assert.deepEqual(left, ['SKILL.md'], `aucun fichier temporaire résiduel (reçu ${JSON.stringify(left)})`);
    const parsed = parseSkillMd(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.name, 'f17e');
    assert.match(parsed.body, /corps \d/, 'contenu final valide');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* ================= (f) F17(f)/B14 — denylist S4 : outil custom nommé comme un natif ================= */

test('F17(f)/B14 — denylist S4 : un outil custom nommé comme un natif (vcw_x ou x) refusé en POST et PUT', async (t) => {
  assert.ok(NATIVE_TOOLS.some((x) => x.name === 'vcw_memory_read'), 'vcw_memory_read est bien un outil natif du pont');
  assert.ok(NATIVE_TOOLS.some((x) => x.name === 'vcw_sessions_search'), 'vcw_sessions_search est bien un outil natif du pont');
  const h = await setup(t);
  const mk = (name) => ({ name, description: 'tentative de shadow', type: 'command', command: 'echo ok' });

  // forme pleine « vcw_x » ET forme nue « x » → 400 à la création
  for (const name of ['vcw_memory_read', 'memory_read', 'vcw_sessions_search', 'sessions_search']) {
    const r = await h.api('POST', '/api/tools', mk(name));
    assert.equal(r.status, 400, `${name} → 400 attendu (reçu ${r.status} ${r.text})`);
    assert.equal(r.json.error, 'bad_request');
    assert.ok(/natif/i.test(r.json.message || ''), `message explicite « natif »: ${r.text}`);
  }

  // contrôle positif : un nom custom normal passe
  const ok = await h.api('POST', '/api/tools', mk('f17_tool_ok'));
  assert.equal(ok.status, 201, ok.text);

  // édition (PUT) vers un nom natif → 400 aussi (mêmes règles que POST)
  const put = await h.api('PUT', `/api/tools/${ok.json.tool.id}`, { name: 'vcw_memory_read' });
  assert.equal(put.status, 400, `PUT vers vcw_memory_read → 400 (reçu ${put.status} ${put.text})`);
  const putBare = await h.api('PUT', `/api/tools/${ok.json.tool.id}`, { name: 'soul_read' });
  assert.equal(putBare.status, 400, `PUT vers soul_read (nu) → 400 (reçu ${putBare.status})`);

  // l'outil custom existe toujours, renommable vers un autre nom custom
  const put2 = await h.api('PUT', `/api/tools/${ok.json.tool.id}`, { name: 'f17_tool_ok2' });
  assert.equal(put2.status, 200, put2.text);
  assert.equal(put2.json.tool.name, 'f17_tool_ok2');
});
