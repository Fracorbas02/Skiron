// tests/fix-p4d.test.js — vague 4d : tâches P4.6 (nudges auto / revue mémoire, audit
// docs/AUDIT-2026-12-12.md §5 ligne 323) + P4.8 (notifications gateway, ligne 324) + complément
// sanitizeV9 (v9.memory / v9.skills acceptés par PUT /api/settings — limite connue de la vague 4c).
//
// P4.6 :
//   - migration v4 de src/core/db.js : table profile_stats(profile PK, runs_done, last_nudge_at) ;
//   - hook onRunFinished enregistré depuis features/memory.js register : runs_done incrémenté à
//     chaque fin de run pour le profil de la session ; tous les v9.memory.nudgeInterval runs
//     (défaut 10), curator lancé EN ARRIÈRE-PLAN (session dédiée curatorSession + CURATOR_PROMPT)
//     avec opts.maxPrice = v9.memory.reviewMaxPrice (défaut 0.05) → --max-price 0.05 dans l'argv
//     du faux vibe (pont headless, src/core/vibe.js) et --model = reviewModel si défini ;
//     pas de curator concurrent sur le même profil (garde in-memory + hasActiveRun, 409/ignore) ;
//     la session curator hérite de la source du run déclencheur (champ source) → writeApproval P4.5.
// P4.8 :
//   - à la fin d'un run gateway dont la session est mappée à une room, si une écriture mémoire
//     (add/patch/remove approuvé ou direct) a eu lieu PENDANT le run → UNE FOIS « 💾 Mémoire mise à
//     jour » via deliverySend (gate S1d) ; réglage v9.memory.notifications off|on (défaut on).
//   - détection : marqueur explicite (applyPendingRow → markMemoryTouched(created_by=VCW_RUN_SESSION))
//     + re-check à la fin du run des mtimes des fichiers mémoire du profil (snapshot au startRun via
//     wrap de ctx.vibe.startRun dans features/memory.js) → couvre les écritures DIRECTES du pont MCP
//     fils (process séparé). Audit sans contenu.
// Complément sanitizeV9 (src/core/runopts.js) : PUT /api/settings accepte v9.memory { writeApproval,
//   nudgeInterval, reviewMaxPrice, reviewModel, notifications } et v9.skills { writeApproval }.
//
// TESTS (8) — intégration par les VRAIS chemins : boot du vrai server.js en process fils (detached,
// tué en groupe en after), FAUX binaire vibe headless (dump argv ; prompt « Curation » → sleep 25 s
// pour couvrir le test de concurrence ; prompt « NOTIFWINDOW » → sleep 6 s pour la fenêtre d'écriture
// mémoire pendant le run), mock de l'API Telegram local, et VRAI pont MCP (src/mcp-tools-server.js
// spawné en fils, tools/call vcw_memory en JSON-RPC stdio) pointé sur le data/ du serveur :
//   0. amorçage — profil p4dprof + room Telegram mappée avec profil (commande /profile) ;
//   1. PUT /api/settings : v9.memory/v9.skills invalides rejetés (sanitizeV9), valides acceptés et
//      persistés (GET /api/settings + settings.json sur disque) ;
//   2. nudge : nudgeInterval=3 → 3 runs terminés sur le profil → 1 run curator lancé avec
//      --max-price 0.05 (vérifié dans l'argv du faux vibe) + --model reviewModel + prompt Curation ;
//      profile_stats.runs_done=3, last_nudge_at renseigné ;
//   3. pas de curator concurrent : 3 runs de plus pendant que le 1er curator dort (25 s) → toujours
//      exactement 1 spawn --max-price (runs_done=6, 6%3==0, ignoré) ;
//   4. notification (écriture DIRECTE pendant le run, writeApproval=false) → à la fin du run,
//      exactement 1 message « 💾 Mémoire mise à jour » livré à la room (sendMessage du mock compté) ;
//   5. notifications=off → écriture pendant le run → AUCUN nouveau message de notification ;
//   6. notification (écriture APPROUVÉE pendant le run : pending créé par le pont MCP puis approuvé
//      via POST /api/.../pending/:id pendant le run) → 2e message « 💾 Mémoire mise à jour » ;
//   7. migration v5 : user_version=5, table profile_stats (CRUD + ON CONFLICT), MIGRATIONS.length=5,
//      et sur la base du serveur : profile_stats.p4dprof.runs_done >= 6.
//
// Contrat §49.1 : TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17000–17499 + retry, token unique
// à ce fichier ('P4D…'), processus tués en after()/finally (serveur en process group). Jamais de
// vrai run vibe. Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p4d.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStateDb, MIGRATIONS } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');
// token UNIQUE à ce fichier de test (suites parallèles : le check d'ownership /api/meta au boot
// ne distingue que par token)
const TOKEN = 'P4D' + 'Q'.repeat(29);
const PROF = 'p4dprof';
const TG_CHAT = '626262';
const TG_USER = '4242';
const M_DIRECT = 'P4DNOTIFDIRECTALPHA'; // entrée écrite en direct pendant le run (test 4)
const M_OFF = 'P4DNOTIFOFFALPHA'; // entrée écrite pendant le run avec notifications=off (test 5)
const M_APPR = 'P4DNOTIFAPPROALPHA'; // entrée approuvée pendant le run (test 6)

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

/* ---------- mock API Telegram : getUpdates avec offset + sendMessage enregistré ---------- */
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
    push(updateId, chatId, text, fromId = TG_USER) {
      state.updates.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: Number(fromId), first_name: 'Testeur' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P4D' },
          text,
        },
      });
    },
    pongs: () => sent.filter((m) => /pong\(/.test(String(m.text || ''))),
    notifs: () => sent.filter((m) => String(m.text || '').includes('💾 Mémoire mise à jour')),
  }));
}

/* ---------- faux binaire vibe headless (jamais de vrai run vibe) ----------
 * Chaque spawn appende son argv (JSON) dans <base>/vibe-argv.log. Comportement selon -p :
 *   - contient 'Curation'   → sleep 25 s (fenêtre de concurrence du test 3) puis pong
 *   - contient 'NOTIFWINDOW' → sleep 6 s (fenêtre d'écriture mémoire pendant le run) puis pong
 *   - sinon                 → pong(<prompt tronqué à 60 car.>) immédiat
 * Sortie : une ligne NDJSON { type:'message', role:'assistant', text:'pong(...)', sessionId } + exit 0. */
function writeFakeVibe(base) {
  const log = path.join(base, 'vibe-argv.log');
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      "import fs from 'node:fs';\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n` +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p4d\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\n' +
      '(async () => {\n' +
      "  if (p.includes('Curation')) await new Promise((r) => setTimeout(r, 25000));\n" +
      "  else if (p.includes('NOTIFWINDOW')) await new Promise((r) => setTimeout(r, 6000));\n" +
      "  emit({ id: 'e1', sessionId: 'fake-sess-p4d', turnId: 't1', type: 'message', role: 'assistant', text: 'pong(' + p.slice(0, 60) + ')' });\n" +
      '  process.exit(0);\n' +
      '})();\n',
    { mode: 0o755 }
  );
  return { bin: p, log };
}

/* ---------- boot du vrai serveur (port aléatoire 17000–17499 + retry, ownership /api/meta) ----------
 * Le serveur est spawné DETACHED (process group) : le after() tue tout le groupe (serveur + fils
 * vibe fantômes), jamais de processus laissé derrière. */
async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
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
    await new Promise((r) => setTimeout(r, 150));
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

async function waitFor(cond, timeoutMs = 60000, step = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

/* ---------- session JSON-RPC stdio avec le VRAI pont MCP (spawn fils, tué en finally) ---------- */
function mcpCall(base, vibeHomeDir, runEnv, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PONT], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: base,
        VIBE_HOME: vibeHomeDir,
        VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
        ...runEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let errBuf = '';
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
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.on('error', reject);
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    for (const c of calls) send({ jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: c.name, arguments: c.arguments || {} } });
    const wanted = new Set(calls.map((c) => c.id));
    const deadline = Date.now() + 30000;
    (function poll() {
      const got = responses.filter((r) => wanted.has(r.id));
      if (got.length >= wanted.size) {
        child.kill('SIGKILL');
        resolve({ responses, stderr: errBuf });
        return;
      }
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        reject(new Error('timeout pont MCP P4D, réponses: ' + JSON.stringify(responses).slice(0, 600) + ' stderr: ' + errBuf.slice(0, 300)));
        return;
      }
      setTimeout(poll, 50);
    })();
  });
}

const callR = (responses, id) => {
  const r = responses.find((x) => x.id === id);
  assert.ok(r && r.result, 'réponse pont id ' + id);
  return { isError: !!r.result.isError, text: r.result.content[0].text };
};
const pendingIdOf = (text) => {
  const m = /id=(mp-[A-Za-z0-9_-]+)/.exec(text);
  assert.ok(m, `id pending présent dans la réponse : ${text.slice(0, 300)}`);
  return m[1];
};

/* ==================== état partagé de la partie intégration ==================== */

let base;
let vibeHomeDir;
let fakeVibe;
let tg;
let server;
let srvPort;
let api;
let gwSid; // session gateway de la room TG (profil p4dprof)

const memFile = () => path.join(base, 'home', 'profiles', PROF, 'memory', 'MEMORY.md');
const auditText = () => {
  try { return fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8'); } catch { return ''; }
};
const gatewayJson = () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8'));
const settingsFile = () => path.join(base, 'data', 'settings.json');
const readMem = () => { try { return fs.readFileSync(memFile(), 'utf8'); } catch { return ''; } };
// spawns = uniquement les vrais runs (argv contenant -p), pas le « --version » du boot
const spawns = () => (fs.existsSync(fakeVibe.log)
  ? fs.readFileSync(fakeVibe.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.includes('-p'))
  : []);
const curatorSpawns = () => spawns().filter((a) => a.includes('--max-price'));

function readProfileStats() {
  const db = openStateDb(path.join(base, 'data')); // WAL multi-process : 2e connexion OK
  try {
    return db.prepare('SELECT profile, runs_done, last_nudge_at FROM profile_stats WHERE profile = ?').get(PROF) || null;
  } finally {
    db.close();
  }
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4d-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({}), { mode: 0o600 });
  fakeVibe = writeFakeVibe(base);
  tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fakeVibe.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0', // barrière pairing désactivée (test déterministe)
    TELEGRAM_BOT_TOKEN: 'tg-token-p4d',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  };
  const booted = await bootServerRetry(base, env);
  server = booted.srv;
  srvPort = booted.port;
  api = apiFn(srvPort);
});

test.after(() => {
  // tue tout le process group du serveur (serveur + fils vibe fantômes) — kill en finally
  try { if (server) process.kill(-server.pid, 'SIGKILL'); } catch { try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ } }
  try { if (tg) tg.srv.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ---------- 0. amorçage : profil + room Telegram avec profil ---------- */

test('0 — amorçage : profil p4dprof + room Telegram mappée avec profil (commande /profile)', { timeout: 60000 }, async () => {
  const c = await api('POST', '/api/profiles', {
    name: PROF,
    displayName: 'P4D',
    memory: '§ 2026-12-01\ncontenu initial MEMOIREP4DINIT\n',
    user: '§ 2026-12-01\nuser initial USERP4DINIT\n',
  });
  assert.equal(c.status, 201, c.text);
  assert.ok(readMem().includes('MEMOIREP4DINIT'));

  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);

  const map = await api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT });
  assert.equal(map.status, 201, map.text);

  // commande /profile depuis le chat → nouvelle session avec le profil
  tg.push(9501, TG_CHAT, `/profile ${PROF}`);
  assert.ok(
    await waitFor(() => tg.sent.some((m) => String(m.text || '').includes(`Profil « ${PROF} » actif`))),
    'réponse /profile reçue sur le mock Telegram'
  );
  const gw = gatewayJson();
  gwSid = gw.telegram.chats[TG_CHAT].sessionId;
  assert.ok(gwSid, 'session de la room retrouvée dans gateway.json');
  assert.equal(gw.telegram.chats[TG_CHAT].profile, PROF);
  const det = await api('GET', `/api/sessions/${gwSid}`);
  assert.equal(det.status, 200, det.text);
  assert.equal(det.json.session.gateway, 'telegram', 'session gateway (colonne gateway en base)');
  assert.equal(det.json.session.profile, PROF);
});

/* ---------- 1. sanitizeV9 : PUT /api/settings accepte v9.memory / v9.skills ---------- */

test('1 — PUT /api/settings : v9.memory/v9.skills invalides rejetés, valides acceptés + persistés (sanitizeV9)', { timeout: 30000 }, async () => {
  // (a) valeurs invalides → jetées par sanitizeV9 (jamais persistées telles quelles)
  const bad = await api('PUT', '/api/settings', {
    v9: {
      memory: { nudgeInterval: -5, reviewMaxPrice: 'abc', reviewModel: 'bad model!', notifications: 'maybe', writeApproval: 'oui' },
      skills: { writeApproval: 42 },
    },
  });
  assert.equal(bad.status, 200, bad.text);
  const g1 = await api('GET', '/api/settings');
  assert.equal(g1.status, 200, g1.text);
  assert.equal(g1.json.v9.memory, undefined, 'v9.memory entièrement invalide → clé absente');
  assert.equal(g1.json.v9.skills, undefined, 'v9.skills invalide → clé absente');

  // (b) valeurs valides → acceptées (limite connue de la vague 4c corrigée ici)
  const ok = await api('PUT', '/api/settings', {
    v9: {
      memory: {
        writeApproval: false,
        nudgeInterval: 3, // override pour le test (défaut 10)
        reviewMaxPrice: 0.05,
        reviewModel: 'p4d-model-x',
        notifications: 'on',
      },
      skills: { writeApproval: true },
    },
  });
  assert.equal(ok.status, 200, ok.text);
  const g2 = await api('GET', '/api/settings');
  assert.equal(g2.status, 200, g2.text);
  assert.deepEqual(g2.json.v9.memory, {
    writeApproval: false,
    nudgeInterval: 3,
    reviewMaxPrice: 0.05,
    reviewModel: 'p4d-model-x',
    notifications: 'on',
  }, 'v9.memory persisté tel que sanitizé');
  assert.deepEqual(g2.json.v9.skills, { writeApproval: true }, 'v9.skills.writeApproval persisté');
  const disk = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  assert.equal(disk.v9.memory.nudgeInterval, 3, 'settings.json sur disque contient v9.memory.nudgeInterval');
  assert.equal(disk.v9.skills.writeApproval, true, 'settings.json sur disque contient v9.skills.writeApproval');
});

/* ---------- 2. P4.6 — nudge : 3 runs terminés → 1 run curator avec --max-price 0.05 ---------- */

test('2 — P4.6 nudge : nudgeInterval=3, 3 runs terminés sur le profil → 1 curator lancé avec --max-price 0.05 (+ --model reviewModel), profile_stats à jour', { timeout: 120000 }, async () => {
  const pongsBefore = tg.pongs().length;
  // 3 messages → 3 runs (file par room, rate-limit 3 s entre deux runs du même salon)
  tg.push(9511, TG_CHAT, 'run p4d 1');
  tg.push(9512, TG_CHAT, 'run p4d 2');
  tg.push(9513, TG_CHAT, 'run p4d 3');
  assert.ok(
    await waitFor(() => tg.pongs().length >= pongsBefore + 3, 90000),
    `3 réponses de run reçues (pongs=${tg.pongs().length - pongsBefore})`
  );
  // le nudge a fired à runs_done=3 → 1 spawn curator avec --max-price
  assert.ok(
    await waitFor(() => curatorSpawns().length >= 1, 30000),
    '1 spawn curator avec --max-price apparu dans vibe-argv.log'
  );
  const cur = curatorSpawns();
  assert.equal(cur.length, 1, `exactement 1 run curator lancé (reçu ${cur.length})`);
  const argv = cur[0];
  assert.equal(argv[argv.indexOf('--max-price') + 1], '0.05', '--max-price 0.05 (reviewMaxPrice) passé au binaire vibe');
  const pi = argv.indexOf('-p');
  assert.ok(pi >= 0 && argv[pi + 1].includes('Curation de la mémoire'), 'le prompt du curator est CURATOR_PROMPT');
  assert.ok(argv.includes('--model') && argv[argv.indexOf('--model') + 1] === 'p4d-model-x', '--model = v9.memory.reviewModel');
  // les autres runs (non curator) n'ont PAS de budget (pas de --max-price par défaut)
  const others = spawns().filter((a) => !a.includes('--max-price'));
  assert.ok(others.length >= 3, 'les runs normaux gardent leur argv sans --max-price');
  // table profile_stats (migration v4) : runs_done=3, last_nudge_at renseigné
  const st = readProfileStats();
  assert.ok(st, 'ligne profile_stats pour le profil');
  assert.equal(Number(st.runs_done), 3, 'runs_done = 3 après 3 runs terminés');
  assert.ok(st.last_nudge_at, 'last_nudge_at renseigné au lancement du curator');
  // audit du nudge sans contenu de prompt
  assert.ok(auditText().includes('memory.nudge'), 'audit memory.nudge présent');
});

/* ---------- 3. P4.6 — pas de curator concurrent sur le même profil ---------- */

test('3 — P4.6 concurrence : 3 runs de plus pendant que le 1er curator est actif (25 s) → AUCUN 2e spawn --max-price (409/ignore)', { timeout: 120000 }, async () => {
  const pongsBefore = tg.pongs().length;
  tg.push(9521, TG_CHAT, 'run p4d 4');
  tg.push(9522, TG_CHAT, 'run p4d 5');
  tg.push(9523, TG_CHAT, 'run p4d 6');
  assert.ok(
    await waitFor(() => tg.pongs().length >= pongsBefore + 3, 90000),
    `3 runs de plus terminés (pongs=${tg.pongs().length - pongsBefore})`
  );
  // runs_done=6 → 6 % 3 == 0 → tentative de nudge, mais le curator est toujours actif (sleep 25 s)
  // → garde in-memory + hasActiveRun → ignoré : toujours exactement 1 spawn --max-price
  await new Promise((r) => setTimeout(r, 1500)); // laisse le hook onRunFinished de run 6 passer
  assert.equal(curatorSpawns().length, 1, `pas de curator concurrent (spawns --max-price=${curatorSpawns().length})`);
  const st = readProfileStats();
  assert.equal(Number(st.runs_done), 6, 'runs_done = 6 (le compteur continue même si le nudge est ignoré)');
  // aucune notification mémoire pendant ces runs (pas d'écriture)
  assert.equal(tg.notifs().length, 0, 'aucune notification « Mémoire mise à jour » sans écriture mémoire');
});

/* ---------- 4. P4.8 — écriture DIRECTE pendant un run gateway → 1 notification à la fin du run ---------- */

test('4 — P4.8 : écriture mémoire DIRECTE (writeApproval=false) pendant un run gateway → à la fin du run, exactement 1 « 💾 Mémoire mise à jour » livré à la room', { timeout: 120000 }, async () => {
  // réglages : pas de nudge pendant ce test, notifications on, écriture directe autorisée
  const s = await api('PUT', '/api/settings', {
    v9: { memory: { nudgeInterval: 1000, notifications: 'on', writeApproval: false, reviewMaxPrice: 0.05 } },
  });
  assert.equal(s.status, 200, s.text);
  const g = await api('GET', '/api/settings');
  assert.equal(g.json.v9.memory.writeApproval, false);
  assert.equal(g.json.v9.memory.notifications, 'on');

  const spawnsBefore = spawns().length;
  const pongsBefore = tg.pongs().length;
  tg.push(9531, TG_CHAT, 'NOTIFWINDOW direct p4d'); // run long (6 s) : fenêtre d'écriture
  assert.ok(await waitFor(() => spawns().length > spawnsBefore, 30000), 'le run NOTIFWINDOW a démarré (spawn vu)');

  // PENDANT le run : écriture mémoire directe via le VRAI pont MCP (VCW_RUN_SESSION = session de la room)
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_DIRECT} ecrite en direct pendant le run` } },
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /Entrée ajoutée/, 'writeApproval=false → écriture DIRECTE (pas de pending)');
  assert.ok(readMem().includes(M_DIRECT), 'MEMORY.md contient l\'entrée écrite pendant le run');

  // fin du run → réponse pong + UNE notification
  assert.ok(await waitFor(() => tg.pongs().length > pongsBefore, 60000), 'le run NOTIFWINDOW a terminé (pong reçu)');
  assert.ok(await waitFor(() => tg.notifs().length === 1, 30000), 'exactement 1 notification « 💾 Mémoire mise à jour » livrée');
  assert.ok(!auditText().includes(M_DIRECT), 'audit sans contenu de mémoire');
});

/* ---------- 5. P4.8 — notifications=off → aucun message ---------- */

test('5 — P4.8 : v9.memory.notifications=off → écriture pendant le run → AUCUNE notification', { timeout: 120000 }, async () => {
  const s = await api('PUT', '/api/settings', {
    v9: { memory: { nudgeInterval: 1000, notifications: 'off', writeApproval: false } },
  });
  assert.equal(s.status, 200, s.text);
  const g = await api('GET', '/api/settings');
  assert.equal(g.json.v9.memory.notifications, 'off', 'notifications=off persisté (sanitizeV9)');

  const spawnsBefore = spawns().length;
  const pongsBefore = tg.pongs().length;
  const notifsBefore = tg.notifs().length;
  tg.push(9541, TG_CHAT, 'NOTIFWINDOW off p4d');
  assert.ok(await waitFor(() => spawns().length > spawnsBefore, 30000), 'run démarré');

  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_OFF} ecrite pendant run avec notif off` } },
  ]);
  const r1 = callR(responses, 1);
  assert.match(r1.text, /Entrée ajoutée/);
  assert.ok(readMem().includes(M_OFF));

  assert.ok(await waitFor(() => tg.pongs().length > pongsBefore, 60000), 'run terminé');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(tg.notifs().length, notifsBefore, 'notifications=off → aucune nouvelle notification (écriture pourtant faite)');
});

/* ---------- 6. P4.8 — écriture APPROUVÉE pendant le run → notification ---------- */

test('6 — P4.8 : écriture en file (writeApproval=true) puis APPROUVÉE pendant le run → 2e notification « 💾 Mémoire mise à jour »', { timeout: 120000 }, async () => {
  const s = await api('PUT', '/api/settings', {
    v9: { memory: { nudgeInterval: 1000, notifications: 'on', writeApproval: true } },
  });
  assert.equal(s.status, 200, s.text);

  const spawnsBefore = spawns().length;
  const pongsBefore = tg.pongs().length;
  const notifsBefore = tg.notifs().length;
  tg.push(9551, TG_CHAT, 'NOTIFWINDOW approve p4d');
  assert.ok(await waitFor(() => spawns().length > spawnsBefore, 30000), 'run démarré');

  // pendant le run : le pont MCP met l'écriture en file (writeApproval=true pour gateway)
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_APPR} a approuver pendant le run` } },
  ]);
  const r1 = callR(responses, 1);
  assert.match(r1.text, /EN ATTENTE/i, 'écriture soumise à validation (pending)');
  const pid = pendingIdOf(r1.text);
  assert.ok(!readMem().includes(M_APPR), 'rien sur disque tant que pas approuvé');

  // approbation PENDANT le run (route web) → écriture appliquée + run marqué « mémoire touchée »
  const ap = await api('POST', `/api/profiles/${PROF}/memory/pending/${pid}`, { action: 'approve' });
  assert.equal(ap.status, 200, ap.text);
  assert.equal(ap.json.status, 'approved');
  assert.ok(readMem().includes(M_APPR), 'écriture approuvée appliquée sur disque pendant le run');

  assert.ok(await waitFor(() => tg.pongs().length > pongsBefore, 60000), 'run terminé');
  assert.ok(
    await waitFor(() => tg.notifs().length === notifsBefore + 1, 30000),
    `écriture approuvée pendant le run → 1 notification de plus (total ${tg.notifs().length})`
  );
  assert.ok(!auditText().includes(M_APPR), 'audit toujours sans contenu');
});

/* ---------- 7. migration v4 (test in-process) + état de la base du serveur ---------- */

test('7 — migration v5 : user_version=5, MIGRATIONS.length=5, table profile_stats (CRUD + ON CONFLICT) ; base du serveur : runs_done >= 6', { timeout: 30000 }, async () => {
  assert.ok(MIGRATIONS.length >= 5, 'au moins 5 migrations (v1..v5)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4d-mig-'));
  try {
    const db = openStateDb(dir);
    try {
      assert.equal(db.userVersion, MIGRATIONS.length, 'dernière version après migrations');
      // CRUD + upsert ON CONFLICT sur profile_stats
      db.tx((tx) => {
        tx.prepare('INSERT INTO profile_stats (profile, runs_done, last_nudge_at) VALUES (?, 1, NULL)').run('p4dmig');
        tx.prepare('INSERT INTO profile_stats (profile, runs_done, last_nudge_at) VALUES (?, 1, NULL) ON CONFLICT(profile) DO UPDATE SET runs_done = runs_done + 1').run('p4dmig');
      });
      const row = db.prepare('SELECT runs_done, last_nudge_at FROM profile_stats WHERE profile = ?').get('p4dmig');
      assert.equal(Number(row.runs_done), 2, 'ON CONFLICT incrémente runs_done');
      db.prepare('UPDATE profile_stats SET last_nudge_at = ? WHERE profile = ?').run('2026-12-12T00:00:00.000Z', 'p4dmig');
      assert.ok(db.prepare('SELECT last_nudge_at FROM profile_stats WHERE profile = ?').get('p4dmig').last_nudge_at);
      // idempotent : réouverture ne rejoue rien
      db.close();
      const db2 = openStateDb(dir);
      assert.equal(db2.userVersion, MIGRATIONS.length);
      assert.equal(Number(db2.prepare('SELECT runs_done FROM profile_stats WHERE profile = ?').get('p4dmig').runs_done), 2);
      db2.close();
    } catch (e) {
      try { db.close(); } catch { /* ignore */ }
      throw e;
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  // base du serveur : migration appliquée au boot + compteur alimenté par les runs du test
  const st = readProfileStats();
  assert.ok(st, 'profile_stats présent sur la base du serveur (migration v4 au boot)');
  assert.ok(Number(st.runs_done) >= 6, `runs_done >= 6 (reçu ${st.runs_done})`);
});
