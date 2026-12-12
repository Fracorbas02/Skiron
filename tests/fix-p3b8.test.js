// tests/fix-p3b8.test.js — phase 3, tâches F13 (audit B8 backup/restore) + F14 (audit B9 images collées).
//
// F13 (B8) :
//  - restore = SNAPSHOT automatique d'abord : data/state-snapshots/<ts>/ = copie des
//    data/*.json + state.db via VACUUM INTO + manifest minimal (P5.1 ajoutera sha256 + rotation) ;
//  - headers d'outils masqués « •••••• » dans le bundle → valeur EXISTANTE de tools.json reprise
//    au restore (même règle que l'import d'outils) : l'outil HTTP authentifié reste fonctionnel ;
//  - rechargement EN MÉMOIRE des stores JSON (settings/teams/projects) depuis les fichiers
//    restaurés, au lieu de se reposer sur restartRequired (champ gardé pour compat UI) ;
//  - pairing.json inclus dans le bundle ; sessions appliquées dans la base en transaction (P2.10b) ;
//  - test aller-retour export → restore : outil authentifié OK, aucune réécriture par un poller
//    (gateway toutes les 1 s ici, cron toutes les 10 s) juste après le restore.
// F14 (B9) : nom d'image UNIQUE côté serveur, jamais d'écrasement — deux collages successifs de
//    image.png → deux fichiers distincts, vignettes (entrée annotée + /files/:name) correctes.
//
// Nouveau fichier de test : ports aléatoires 17000-17499 avec retry (runs parallèles possibles).
// Lancer : npm test (node --test tests/*.test.js)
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
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');
const MASKED = '••••••';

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
        // M14 — ownership : /api/health est public ; /api/meta avec NOTRE token ne répond 200
        // que sur le serveur lancé par ce test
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

// boot avec retry sur un NOUVEAU port aléatoire (plage 17000-17499, hors ports fixes des autres suites)
async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    try {
      return await bootServer(base, port, extraEnv);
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
    return { status: r.status, json, text, headers: r.headers };
  };
}

// faux binaire vibe headless : --version + une ligne NDJSON assistant puis exit
function writeFakeVibe(base, name) {
  const p = path.join(base, name);
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p"); const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "vu(" + p.length + ")" }) + "\\n");\n',
    { mode: 0o755 }
  );
  return p;
}

// faux binaire ACP (JSON-RPC stdio) : loggue session/prompt dans VIBECODEWEB_STUB_LOG
function writeAcpStub(base, name) {
  const p = path.join(base, name);
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'const fs = require("fs"); const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("stub 1.0\\n"); process.exit(0); }\n' +
      'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("line", (line) => { let m; try { m = JSON.parse(line); } catch { return; } if (m.id === undefined) return;\n' +
      '  const reply = (r) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: r }) + "\\n");\n' +
      '  switch (m.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1, agentCapabilities: {} }); break;\n' +
      '    case "session/new": reply({ sessionId: "acp-1" }); break;\n' +
      '    case "session/close": reply({}); break;\n' +
      '    case "session/prompt": log({ method: m.method, prompt: m.params.prompt }); reply({ stopReason: "end_turn" }); break;\n' +
      '    default: reply({});\n' +
      '  } });\n',
    { mode: 0o755 }
  );
  return p;
}

// mock minimal de l'API Telegram (getUpdates renvoie la file poussée par le test)
function startTgMock(tgQueue, tgSent) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean);
      const method = parts[1] || '';
      if (method === 'getUpdates') {
        const pending = tgQueue.splice(0, tgQueue.length);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: pending }));
        return;
      }
      if (method === 'sendMessage' || method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { if (method === 'sendMessage') tgSent.push(JSON.parse(b)); } catch { /* ignore */ }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: {} }));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function makeBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  return { base, home: fs.realpathSync(path.join(base, 'home')), data: path.join(base, 'data') };
}

async function waitRunDone(api, sid, ms = 9000) {
  const t0 = Date.now();
  for (;;) {
    const s = await api('GET', `/api/sessions/${sid}`);
    if (s.json && s.json.session && !s.json.session.activeRunId) return;
    if (Date.now() - t0 > ms) throw new Error('run toujours actif après ' + ms + ' ms');
    await new Promise((r) => setTimeout(r, 150));
  }
}

/* ==================== F14 (B9) — noms d'images uniques, jamais d'écrasement ==================== */

test('F14/B9 — collages successifs de image.png → noms uniques côté serveur, aucun écrasement, vignettes correctes', async (t) => {
  const { base, home } = makeBase('vcw-p3b8-f14-');
  const acpLog = path.join(base, 'acp.log');
  const acpStub = writeAcpStub(base, 'fake-vibe-acp');
  const vibeStub = writeFakeVibe(base, 'fake-vibe');
  const { srv, port } = await bootServerRetry(base, {
    VIBECODEWEB_VIBE_BIN: vibeStub,
    VIBECODEWEB_VIBE_MODE: 'acp',
    VIBECODEWEB_VIBE_ACP_BIN: acpStub,
    VIBECODEWEB_STUB_LOG: acpLog,
  });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  // session via le vrai chemin de création
  const created = await api('POST', '/api/sessions', { workdir: home, title: 'p3b8-f14' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;

  // un VRAI fichier du projet qui ne doit JAMAIS être écrasé par un collage
  fs.writeFileSync(path.join(home, 'logo.png'), 'LOGO-ORIGINAL', { mode: 0o600 });

  const img = (name) => ({ name, mimeType: 'image/png', dataBase64: PNG_B64 });
  const send = async (text, images) => {
    const r = await api('POST', `/api/sessions/${sid}/messages`, { text, images });
    assert.equal(r.status, 202, r.text);
    await waitRunDone(api, sid);
  };

  await send('m1', [img('image.png')]);
  await send('m2', [img('image.png')]);   // même nom, message suivant → image-2.png
  await send('m3', [img('logo.png')]);    // collision avec un fichier projet → logo-2.png
  await send('m4', [img('image.png'), img('image.png')]); // doublon DANS le lot → -3 / -4

  // fichiers distincts, contenu exact, aucun écrasement
  for (const f of ['image.png', 'image-2.png', 'image-3.png', 'image-4.png', 'logo-2.png']) {
    const p = path.join(home, f);
    assert.ok(fs.existsSync(p), f + ' existe');
    assert.deepEqual(fs.readFileSync(p), PNG_BYTES, f + ' = contenu décodé exact');
    assert.equal(fs.statSync(p).mode & 0o777, 0o600, f + ' en 0600');
  }
  assert.equal(fs.readFileSync(path.join(home, 'logo.png')).toString(), 'LOGO-ORIGINAL', 'fichier projet jamais écrasé');

  // vignettes : la route files sert chaque nom unique (URL construite depuis l'entrée annotée)
  for (const f of ['image.png', 'image-2.png', 'image-3.png', 'image-4.png', 'logo-2.png']) {
    const g = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/files/${f}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(g.status, 200, 'GET files/' + f);
    assert.equal(g.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await g.arrayBuffer()), PNG_BYTES, 'contenu servi pour ' + f);
  }
  const gl = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/files/logo.png`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(gl.status, 200);
  assert.equal(Buffer.from(await gl.arrayBuffer()).toString(), 'LOGO-ORIGINAL', 'logo.png inchangé servi tel quel');

  // entrées user annotées avec les NOMS FINAUX (c'est l'URL des vignettes côté UI, public/app.js)
  const s = await api('GET', `/api/sessions/${sid}`);
  const userEntries = (s.json.session.entries || [])
    .filter((e) => (e.role === 'user' || e.type === 'user' || e.type === 'user_message') && Array.isArray(e.images));
  assert.deepEqual(
    userEntries.map((e) => e.images.map((i) => i.name)),
    [['image.png'], ['image-2.png'], ['logo-2.png'], ['image-3.png', 'image-4.png']],
    'chaque entrée user porte le nom unique retenu côté serveur'
  );
  assert.ok(!JSON.stringify(s.json.session.entries).includes(PNG_B64), 'base64 jamais persisté dans les entrées');

  // le prompt ACP a mentionné les noms finaux (lisibles via read_file par l'agent)
  let lines = [];
  try { lines = fs.readFileSync(acpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { /* log pas encore là */ }
  const prompts = lines.filter((l) => l.method === 'session/prompt').map((l) => JSON.stringify(l.prompt));
  assert.ok(prompts.some((p) => p.includes('image-2.png')), 'prompt mentionne le nom unique image-2.png');
  assert.ok(prompts.some((p) => p.includes('logo-2.png')), 'prompt mentionne logo-2.png');
});

/* ==================== F13 (B8) — aller-retour export → restore ==================== */

test('F13/B8 — export → restore : snapshot pre-restore, headers masqués conservés, reload mémoire, pairing.json, aucun poller ne réécrit juste après', async (t) => {
  const { base, home, data } = makeBase('vcw-p3b8-f13-');
  const fakeVibe = writeFakeVibe(base, 'fake-vibe');
  const tgQueue = [];
  const tgSent = [];
  const tg = await startTgMock(tgQueue, tgSent);
  t.after(() => { try { tg.srv.close(); } catch { /* ignore */ } });
  const { srv, port } = await bootServerRetry(base, {
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    TELEGRAM_BOT_TOKEN: 'test-bot-token-p3b8',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1', // poller gateway toutes les 1 s dans ce test
  });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  // ---- données de départ (vrais chemins) ----
  const created = await api('POST', '/api/sessions', { workdir: home, title: 'p3b8-f13' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  assert.equal((await api('POST', '/api/gateway/telegram/toggle', { enabled: true })).status, 200);
  assert.equal((await api('POST', '/api/gateway/telegram/chats', { chatId: '12345', sessionId: sid })).status, 201);
  assert.equal((await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '12345' })).status, 200);
  const job = await api('POST', '/api/cron', { name: 'p3b8-job', prompt: 'dis bonjour', schedule: { kind: 'interval', everySec: 3600 } });
  assert.equal(job.status, 201, job.text);
  const tool = await api('POST', '/api/tools', {
    name: 'p3b8_http', description: 'outil http authentifié de test',
    type: 'http',
    http: { method: 'GET', url: 'http://127.0.0.1:9/x', headers: { Authorization: 'Bearer SECRET-ORIG-111', 'X-Api-Key': 'KEY-ORIG-222' } },
    params: { type: 'object', properties: {} },
  });
  assert.equal(tool.status, 201, tool.text);
  const toolId = tool.json.tool.id;
  assert.equal((await api('PUT', '/api/settings', { defaultAgent: 'avant' })).status, 200);

  // ---- export : bundle masqué, pairing.json inclus ----
  const ex = await api('GET', '/api/backup/export');
  assert.equal(ex.status, 200);
  const bundle = JSON.parse(ex.text);
  assert.equal(bundle.format, 'vibecodeweb-backup');
  assert.ok(!ex.text.includes('SECRET-ORIG-111') && !ex.text.includes('KEY-ORIG-222'), 'aucun secret dans le bundle exporté');
  const bTool = (Array.isArray(bundle.data.tools) ? bundle.data.tools : bundle.data.tools.tools).find((x) => x.name === 'p3b8_http');
  assert.equal(bTool.http.headers.Authorization, MASKED, 'header sensible masqué dans le bundle');
  assert.equal(bTool.http.headers['X-Api-Key'], MASKED, 'api-key masquée dans le bundle');
  assert.ok(bundle.data.pairing && bundle.data.pairing.approved && bundle.data.pairing.approved['telegram:12345'], 'pairing.json DANS le bundle (audit B8)');
  assert.ok(bundle.data.cron.jobs.some((j) => j.name === 'p3b8-job'), 'cron dans le bundle');
  assert.ok(bundle.data.gateway.telegram.chats['12345'].sessionId === sid, 'gateway (chat lié) dans le bundle');
  const bSess = (Array.isArray(bundle.data.sessions) ? bundle.data.sessions : bundle.data.sessions.sessions).find((x) => x.id === sid);
  assert.ok(bSess, 'session dans le bundle');

  // ---- divergence : l'état courant change APRÈS l'export ----
  assert.equal((await api('PUT', `/api/tools/${toolId}`, {
    http: { method: 'GET', url: 'http://127.0.0.1:9/x', headers: { Authorization: 'Bearer SECRET-UPDATED-789', 'X-Api-Key': 'KEY-ORIG-222' } },
  })).status, 200);
  assert.equal((await api('PUT', '/api/settings', { defaultAgent: 'apres', defaultApprovalPolicy: 'ask' })).status, 200);
  assert.ok(fs.readFileSync(path.join(data, 'tools.json'), 'utf8').includes('SECRET-UPDATED-789'), 'état courant = nouveau secret');

  // ---- restore du bundle (aller-retour) ----
  const rs = await api('POST', '/api/backup/restore', bundle);
  assert.equal(rs.status, 200, rs.text);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.restartRequired, true, 'champ gardé pour compat UI');
  assert.match(rs.json.snapshot || '', /^state-snapshots\//, 'snapshot pre-restore renvoyé');
  assert.ok(rs.json.restored.maskedHeadersKept >= 1, 'headers masqués repris de la valeur existante');
  assert.ok(rs.json.restored.sessions >= 1 && rs.json.restored.dataFiles >= 1);

  // (c) headers masqués : le fichier restauré garde le secret COURANT, jamais « •••••• »
  const toolsJson = fs.readFileSync(path.join(data, 'tools.json'), 'utf8');
  assert.ok(toolsJson.includes('SECRET-UPDATED-789'), 'tools.json restauré garde la valeur existante du header masqué');
  assert.ok(!toolsJson.includes(MASKED), 'jamais de masque persisté dans tools.json');
  // l'API masque toujours (CWE-200) — et le pont MCP relit tools.json à chaque requête : l'outil
  // HTTP authentifié reste fonctionnel après le restore (le vrai header partira à l'appel)
  const list = await api('GET', '/api/tools');
  const lTool = list.json.tools.find((x) => x.name === 'p3b8_http');
  assert.equal(lTool.http.headers.Authorization, MASKED, 'GET /api/tools toujours masqué');

  // (b) reload mémoire : settings relu depuis le fichier restauré, visible immédiatement
  const settingsJson = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
  assert.equal(settingsJson.defaultAgent, 'avant', 'settings.json restauré');
  assert.ok(!('defaultApprovalPolicy' in settingsJson), 'clé post-export absente du fichier restauré');
  const eff = await api('GET', '/api/settings');
  assert.equal(eff.json.defaultAgent, 'avant', 'reload EN MÉMOIRE : GET /api/settings voit l’état restauré sans redémarrage');
  // une mutation post-restore persiste la mémoire rechargée (pas l'état d'avant restore)
  assert.equal((await api('PUT', '/api/settings', { defaultAgent: 'apres-restore' })).status, 200);
  const settingsJson2 = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
  assert.equal(settingsJson2.defaultAgent, 'apres-restore');
  assert.ok(!('defaultApprovalPolicy' in settingsJson2), 'la mutation post-restore ne fait pas ressortir l’état d’avant (mémoire rechargée)');

  // pairing.json restauré
  const pairingJson = JSON.parse(fs.readFileSync(path.join(data, 'pairing.json'), 'utf8'));
  assert.ok(pairingJson.approved && pairingJson.approved['telegram:12345'], 'pairing.json restauré');

  // (a) snapshot pre-restore : répertoire + manifest + state.db (VACUUM INTO) + copie des json,
  //     pris AVANT les écritures du restore (settings snapshot = état « apres/ask », pas restauré)
  const snaps = fs.readdirSync(path.join(data, 'state-snapshots'));
  assert.equal(snaps.length, 1, 'un snapshot créé');
  const snapDir = path.join(data, 'state-snapshots', snaps[0]);
  const manifest = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.reason, 'pre-restore');
  assert.ok(manifest.files['state.db'] > 0 && manifest.files['tools.json'] > 0, 'manifest minimal : liste des fichiers copiés');
  const snapDb = fs.readFileSync(path.join(snapDir, 'state.db'));
  assert.equal(snapDb.subarray(0, 16).toString('latin1'), 'SQLite format 3\0', 'state.db snapshoté via VACUUM INTO (header SQLite valide)');
  assert.ok(fs.readFileSync(path.join(snapDir, 'settings.json'), 'utf8').includes('"apres"'), 'snapshot = état AVANT restore (settings)');
  assert.ok(JSON.parse(fs.readFileSync(path.join(snapDir, 'settings.json'), 'utf8')).defaultApprovalPolicy === 'ask', 'snapshot contient la clé post-export');
  assert.ok(fs.readFileSync(path.join(snapDir, 'tools.json'), 'utf8').includes('SECRET-UPDATED-789'), 'snapshot tools.json = état avant restore');
  assert.equal(fs.statSync(path.join(snapDir, 'state.db')).mode & 0o777, 0o600, 'snapshot db en 0600');

  // session toujours là via le store (restore en base, P2.10b)
  const sess = await api('GET', '/api/sessions');
  assert.ok(sess.json.sessions.some((x) => x.id === sid), 'session restaurée via le store');

  // ---- poller juste après le restore : un update Telegram fait persister gateway.json par le
  // poller (1 s) — le contenu restauré (chat lié) doit survivre, aucune réécriture destructive ----
  tgQueue.push({ update_id: 1001, message: { message_id: 1, chat: { id: 12345, type: 'private' }, from: { id: 42, first_name: 'T' }, text: 'salut p3b8' } });
  await new Promise((r) => setTimeout(r, 12000)); // poller gateway (1 s) + tick cron (10 s) ont tourné
  const gw = JSON.parse(fs.readFileSync(path.join(data, 'gateway.json'), 'utf8'));
  assert.ok(gw.telegram.chats['12345'] && gw.telegram.chats['12345'].sessionId === sid, 'chat restauré toujours mappé après persist du poller');
  assert.ok(gw.telegram.lastUpdateId >= 1001, 'le poller a bien persisté (curseur) — sans écraser le restauré');
  const cronJson = JSON.parse(fs.readFileSync(path.join(data, 'cron.json'), 'utf8'));
  const rj = (Array.isArray(cronJson) ? cronJson : cronJson.jobs).find((j) => j.name === 'p3b8-job');
  assert.ok(rj && rj.id === job.json.job.id && rj.prompt === 'dis bonjour', 'job cron restauré intact après le tick (aucune réécriture par un poller)');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).defaultAgent, 'apres-restore', 'settings non réécrits par un poller');
  assert.ok(fs.readFileSync(path.join(data, 'tools.json'), 'utf8').includes('SECRET-UPDATED-789'), 'tools.json non réécrit par un poller (secret intact)');
});
