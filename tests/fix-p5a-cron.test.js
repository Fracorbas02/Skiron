// tests/fix-p5a-cron.test.js — vague 5a : P5.3 (cron depuis le chat : outils vcw_cron_* +
// parseur FR/EN + [SILENT]) + P5.4 (vcw_send_message) + correctif F5-gateway (claim pending
// côté chat). Audit docs/AUDIT-2026-12-12.md lignes 333-334 (P5.3/P5.4).
//
//  - Partie unitaire (parseur pur de src/core/cron.js) : ≥ 15 cas FR/EN + cas limites
//    (« dans 0 min », heure invalide « 25h », « 9h75 », sous-minute, vide, garbage, cron invalide)
//    + kind 'once' (parseSchedule objet/chaîne, nextRunFor) ;
//  - Partie intégration (boot du VRAI server.js en process fils détaché, mock API Telegram,
//    FAUX binaire vibe headless, VRAI pont MCP src/mcp-tools-server.js spawné en fils) :
//      2. vcw_cron_create depuis une session Telegram (mock) → job créé avec delivery = room
//         d'origine, visible dans GET /api/cron (reload cross-process du store) + cron.json
//         sur disque ; pas de perte quand le serveur écrit ensuite (POST /api/cron web) ;
//         update (« toutes les 5 min » → « * /5 * * * * »), pause, remove ; job ponctuel
//         « dans 30 min » → schedule { kind:'once', runAt } ;
//      3. vcw_cron_create depuis une session cron → isError (sauf settings.v9.cron.allowAgentScheduling=true,
//         lu depuis data/settings.json à chaud) ;
//      4. [SILENT] : job delivery gateway dont la réponse contient [SILENT] → 0 sendMessage
//         côté mock (audit « silent-no-delivery ») ; job témoin sans [SILENT] → livraison OK ;
//      5. vcw_send_message : room d'origine → OK + livré côté mock ; autre room refusée sans
//         allowAnyRoom ; room non approuvée (pairing actif côté pont) refusée ; 11e envoi d'un
//         même run refusé (plafond 10) ;
//      6. F5-gateway : /memory approve depuis le chat avec claim préalable (course simulée)
//         → réponse « déjà en cours de traitement » (409) ; après release → approuvé.
//
// Contrat §49.1/§49.4 : TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17000–17499 + retry,
// token unique à ce fichier ('P5A…'), processus tués en after()/finally (serveur en process
// group), JAMAIS de vrai run vibe. Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p5a-cron.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSchedule, parseScheduleText, nextRunFor } from '../src/core/cron.js';
import { openStateDb } from '../src/core/db.js';
import { claimPendingRow, releasePendingClaim } from '../src/features/memory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');
// token UNIQUE à ce fichier de test (suites parallèles : ownership /api/meta au boot)
const TOKEN = 'P5A' + 'A'.repeat(29);
const PROF = 'p5aprof';
const TG_CHAT = '737373';
const TG_USER = '7777';
const OTHER_CHAT = '999888'; // room NON approuvée (test 5c)
const M_RACE = 'P5ARACECLAIMPENDING'; // entrée mémoire du test 6 (jamais dans l'audit)

/* ==================== Partie 1 — parseur pur (zéro I/O) ==================== */

test('P5.3 unit — parseScheduleText FR/EN (≥ 15 cas) + cas limites', () => {
  const now = Date.parse('2026-12-12T10:00:00.000Z'); // samedi
  const ok = (t) => parseScheduleText(t, { now });
  // expressions cron classiques
  assert.deepEqual(ok('0 9 * * *').schedule, { cron: '0 9 * * *' });
  assert.deepEqual(ok('*/5 * * * *').schedule, { cron: '*/5 * * * *' });
  assert.deepEqual(ok('0 9 * * mon-fri').schedule, { cron: '0 9 * * mon-fri' });
  assert.equal(ok('0 9 * * *').ok, true);
  // jobs ponctuels FR/EN
  assert.deepEqual(ok('dans 30 min').schedule, { once: true, runAt: now + 30 * 60_000 });
  assert.deepEqual(ok('in 30 minutes').schedule, { once: true, runAt: now + 30 * 60_000 });
  assert.deepEqual(ok('dans 2 h').schedule, { once: true, runAt: now + 2 * 3_600_000 });
  assert.deepEqual(ok('in 2 hours').schedule, { once: true, runAt: now + 2 * 3_600_000 });
  assert.deepEqual(ok('dans 3 jours').schedule, { once: true, runAt: now + 3 * 86_400_000 });
  assert.deepEqual(ok('dans 1 min').schedule, { once: true, runAt: now + 60_000 });
  // quotidiens FR/EN
  assert.deepEqual(ok('tous les jours à 9h').schedule, { cron: '0 9 * * *' });
  assert.deepEqual(ok('tous les jours à 9h30').schedule, { cron: '30 9 * * *' });
  assert.deepEqual(ok('every day at 9am').schedule, { cron: '0 9 * * *' });
  assert.deepEqual(ok('every day at 9:30pm').schedule, { cron: '30 21 * * *' });
  assert.deepEqual(ok('daily at 18h').schedule, { cron: '0 18 * * *' });
  // semaine ouvrée FR/EN
  assert.deepEqual(ok('en semaine à 9h').schedule, { cron: '0 9 * * 1-5' });
  assert.deepEqual(ok('weekdays at 9:00').schedule, { cron: '0 9 * * 1-5' });
  // récurrents FR/EN
  assert.deepEqual(ok('toutes les 5 min').schedule, { cron: '*/5 * * * *' });
  assert.deepEqual(ok('every 5 minutes').schedule, { cron: '*/5 * * * *' });
  assert.deepEqual(ok('toutes les 2 h').schedule, { cron: '0 */2 * * *' });
  assert.deepEqual(ok('every hour').schedule, { cron: '0 * * * *' });
  // jour de semaine FR/EN
  assert.deepEqual(ok('tous les lundis à 10h').schedule, { cron: '0 10 * * 1' });
  assert.deepEqual(ok('every monday at 10:00').schedule, { cron: '0 10 * * 1' });
  assert.deepEqual(ok('tous les vendredis à 8h30').schedule, { cron: '30 8 * * 5' });
  // casse insensible
  assert.deepEqual(ok('WEEKDAYS AT 9:00').schedule, { cron: '0 9 * * 1-5' });
  assert.deepEqual(ok('Every Day at 9AM').schedule, { cron: '0 9 * * *' });

  // ---- cas limites → ok:false + message explicite (schedule: null) ----
  const ko = (t) => parseScheduleText(t, { now });
  assert.equal(ko('dans 0 min').ok, false);
  assert.match(ko('dans 0 min').error, /minimum 1 minute/);
  assert.equal(ko('dans 0 min').schedule, null);
  assert.match(ko('toutes les 30 s').error, /sous-minute/);
  assert.match(ko('tous les jours à 25h').error, /heure invalide/);
  assert.match(ko('tous les jours à 9h75').error, /minutes invalides/);
  assert.match(ko('0 25 * * *').error, /hors limites|invalide/);
  assert.match(ko('').error, /vide/);
  assert.match(ko('hello world').error, /non comprise/);
  assert.match(ko('dans 2 lightyears').error, /unité inconnue/);

  // parseSchedule (forme chaîne) : relaie le parseur texte, lève Error explicite sinon
  assert.deepEqual(parseSchedule('tous les jours à 9h', { now }), { kind: 'cron', expr: '0 9 * * *', parsed: parseSchedule('0 9 * * *').parsed });
  const once = parseSchedule('dans 30 min', { now });
  assert.deepEqual(once, { kind: 'once', runAt: now + 30 * 60_000 });
  assert.equal(nextRunFor(once, now), now + 30 * 60_000, 'once dans le futur → runAt');
  assert.equal(nextRunFor(once, now + 31 * 60_000), null, 'once consommé (passé) → null');
  assert.throws(() => parseSchedule('dans 0 min', { now }), /minimum 1 minute/);
  // forme objet 'once' (rétro-compat + extension)
  assert.deepEqual(parseSchedule({ kind: 'once', runAt: now + 60_000 }), { kind: 'once', runAt: now + 60_000 });
  assert.deepEqual(parseSchedule({ once: true, runAt: now + 60_000 }), { kind: 'once', runAt: now + 60_000 });
  assert.deepEqual(parseSchedule({ cron: '0 9 * * *' }).kind, 'cron');
  assert.throws(() => parseSchedule({ kind: 'once', runAt: -5 }), /runAt invalide/);
  assert.throws(() => parseSchedule({ kind: 'once', runAt: 1.5 }), /runAt invalide/);
  // non-régression formes objet historiques
  assert.deepEqual(parseSchedule({ kind: 'interval', everySec: 300 }), { kind: 'interval', everySec: 300 });
  assert.equal(parseSchedule({ kind: 'cron', expr: '0 9 * * *' }).expr, '0 9 * * *');
});

/* ==================== Partie 2 — intégration ==================== */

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

/* ---------- mock API Telegram ---------- */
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
    push(updateId, chatId, text, fromId = TG_USER) {
      state.updates.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: Number(fromId), first_name: 'Testeur P5A' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P5A' },
          text,
        },
      });
    },
    sentWith: (needle) => sent.filter((m) => String(m.text || '').includes(needle)),
  }));
}

/* ---------- faux binaire vibe headless (JAMAIS de vrai run vibe) ----------
 * argv loggé dans <base>/vibe-argv.log ; si le prompt contient « SILENTJOB » → réponse
 * « voici le secret p5asilent [SILENT] » (test [SILENT]) ; sinon « pong(<prompt>) ». */
function writeFakeVibe(base) {
  const log = path.join(base, 'vibe-argv.log');
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      "import fs from 'node:fs';\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n` +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p5a\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const text = p.includes("SILENTJOB") ? "voici le secret p5asilent [SILENT]" : "pong(" + p.slice(0, 60) + ")";\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fake-sess-p5a", turnId: "t1", type: "message", role: "assistant", text }) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  return { bin: p, log };
}

/* ---------- boot du vrai serveur (process group, tué en after) ---------- */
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
        reject(new Error('timeout pont MCP P5A, réponses: ' + JSON.stringify(responses).slice(0, 600) + ' stderr: ' + errBuf.slice(0, 300)));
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
const jobIdOf = (text) => {
  const m = /id=([A-Za-z0-9-]{36})/.exec(text);
  assert.ok(m, `id de job présent dans la réponse : ${String(text).slice(0, 300)}`);
  return m[1];
};

/* ==================== état partagé ==================== */

let base;
let vibeHomeDir;
let fakeVibe;
let tg;
let server;
let srvPort;
let api;
let gwSid; // session gateway de la room TG (profil p5aprof)

const settingsFile = () => path.join(base, 'data', 'settings.json');
const pairingFile = () => path.join(base, 'data', 'pairing.json');
const cronFile = () => path.join(base, 'data', 'cron.json');
const outboxFile = () => path.join(base, 'data', 'gateway-outbox.json');
const gatewayJson = () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8'));
const memFile = () => path.join(base, 'home', 'profiles', PROF, 'memory', 'MEMORY.md');
const readMem = () => { try { return fs.readFileSync(memFile(), 'utf8'); } catch { return ''; } };
const auditText = () => { try { return fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8'); } catch { return ''; } };
const readCronDisk = () => JSON.parse(fs.readFileSync(cronFile(), 'utf8'));
const gwRunEnv = () => ({
  VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
  VCW_RUN_CHAT: TG_CHAT,
  VCW_RUN_SESSION: gwSid,
  VCW_RUN_PROFILE: PROF,
});

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5a-'));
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
    VIBECODEWEB_PAIRING: '0', // barrière pairing désactivée côté serveur (livraisons OK)
    VIBECODEWEB_TELEGRAM_ALLOWED_USERS: TG_USER, // 7777 = approbateur des commandes /memory
    TELEGRAM_BOT_TOKEN: 'tg-token-p5a',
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

/* ---------- 0. amorçage : profil + room Telegram mappée avec profil ---------- */

test('0 — amorçage : profil p5aprof + room Telegram mappée (commande /profile)', { timeout: 60000 }, async () => {
  const c = await api('POST', '/api/profiles', {
    name: PROF,
    displayName: 'P5A',
    memory: '§ 2026-12-01\ncontenu initial MEMOIREP5AINIT\n',
  });
  assert.equal(c.status, 201, c.text);
  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  const map = await api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT });
  assert.equal(map.status, 201, map.text);
  tg.push(9601, TG_CHAT, `/profile ${PROF}`);
  assert.ok(
    await waitFor(() => tg.sentWith(`Profil « ${PROF} » actif`).length > 0, 30000),
    'réponse /profile reçue sur le mock Telegram'
  );
  const gw = gatewayJson();
  gwSid = gw.telegram.chats[TG_CHAT].sessionId;
  assert.ok(gwSid, 'session de la room retrouvée dans gateway.json');
  const det = await api('GET', `/api/sessions/${gwSid}`);
  assert.equal(det.status, 200, det.text);
  assert.equal(det.json.session.gateway, 'telegram');
  assert.equal(det.json.session.profile, PROF);
});

/* ---------- 2. vcw_cron_* depuis une session Telegram (vrai pont MCP) ---------- */

test('2 — P5.3 : vcw_cron_create depuis session Telegram → delivery = room d\'origine, visible dans GET /api/cron (reload cross-process) ; update/pause/remove ; job ponctuel « dans 30 min » ; pas de perte cross-process', { timeout: 90000 }, async () => {
  // (a) création « tous les jours à 9h » depuis le chat
  const r1 = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_cron_create', arguments: { name: 'P5A daily', prompt: 'rapporte P5ACRONOK {{now}}', schedule: 'tous les jours à 9h' } },
  ]);
  const c1 = callR(r1.responses, 1);
  assert.equal(c1.isError, false, c1.text);
  const jobA = jobIdOf(c1.text);
  assert.match(c1.text, /0 9 \* \* \*/);
  assert.match(c1.text, /telegram:737373/, 'delivery = room d\'origine dans la réponse');

  // visible côté serveur (GET /api/cron) avec delivery room d'origine + schedule cron
  const list1 = await api('GET', '/api/cron');
  assert.equal(list1.status, 200, list1.text);
  const jA = list1.json.jobs.find((j) => j.id === jobA);
  assert.ok(jA, 'job créé par le pont visible dans GET /api/cron (reloadIfChanged)');
  assert.deepEqual(jA.delivery, { type: 'gateway', platform: 'telegram', chatId: TG_CHAT });
  assert.deepEqual(jA.schedule, { kind: 'cron', expr: '0 9 * * *' });
  assert.ok(Number.isFinite(jA.nextRunAt) && jA.nextRunAt > Date.now(), 'nextRunAt calculé (lendemain 9h)');
  // et sur disque (store partagé data/cron.json)
  const disk = readCronDisk();
  assert.ok(disk.jobs.some((j) => j.id === jobA), 'job présent dans data/cron.json (store partagé)');

  // (b) job ponctuel « dans 30 min » → schedule once + runAt futur
  const r2 = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_cron_create', arguments: { name: 'P5A once', prompt: 'ponctuel P5AONCE', schedule: 'dans 30 min' } },
  ]);
  const c2 = callR(r2.responses, 1);
  assert.equal(c2.isError, false, c2.text);
  assert.match(c2.text, /ponctuel/);
  const jobC = jobIdOf(c2.text);
  const jC = (await api('GET', '/api/cron')).json.jobs.find((j) => j.id === jobC);
  assert.equal(jC.schedule.kind, 'once');
  assert.ok(Number.isInteger(jC.schedule.runAt) && jC.schedule.runAt > Date.now(), 'runAt dans le futur');
  assert.ok(jC.nextRunAt === jC.schedule.runAt, 'nextRunAt = runAt pour un job once');

  // (c) pas de perte cross-process : le serveur écrit un job via l'API web, le job du pont reste
  const web = await api('POST', '/api/cron', { name: 'P5A web', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 } });
  assert.equal(web.status, 201, web.text);
  const jobB = web.json.job.id;
  const ids = (await api('GET', '/api/cron')).json.jobs.map((j) => j.id);
  assert.ok(ids.includes(jobA) && ids.includes(jobB) && ids.includes(jobC), `A+B+C visibles (reçu ${ids.length} jobs)`);

  // (d) update : « toutes les 5 min » → expr cron * /5
  const r3 = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_cron_update', arguments: { id: jobA, schedule: 'toutes les 5 min' } },
  ]);
  const c3 = callR(r3.responses, 1);
  assert.equal(c3.isError, false, c3.text);
  const jA2 = (await api('GET', `/api/cron/${jobA}`)).json.job;
  assert.deepEqual(jA2.schedule, { kind: 'cron', expr: '*/5 * * * *' });

  // (e) schedule invalide → isError explicite
  const r3b = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_cron_create', arguments: { name: 'P5A bad', prompt: 'p', schedule: 'dans 0 min' } },
    { id: 2, name: 'vcw_cron_create', arguments: { name: 'P5A bad2', prompt: 'p', schedule: 'hello world' } },
  ]);
  assert.equal(callR(r3b.responses, 1).isError, true);
  assert.match(callR(r3b.responses, 1).text, /minimum 1 minute/);
  assert.equal(callR(r3b.responses, 2).isError, true);
  assert.match(callR(r3b.responses, 2).text, /non comprise/);

  // (f) pause puis remove depuis le pont
  const r4 = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_cron_pause', arguments: { id: jobA } },
  ]);
  assert.equal(callR(r4.responses, 1).isError, false, callR(r4.responses, 1).text);
  const jA3 = (await api('GET', `/api/cron/${jobA}`)).json.job;
  assert.equal(jA3.enabled, false, 'pause → enabled=false');
  assert.equal(jA3.nextRunAt, null, 'pause → nextRunAt=null');
  const r5 = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_cron_remove', arguments: { id: jobA } },
    { id: 2, name: 'vcw_cron_remove', arguments: { id: jobC } },
  ]);
  assert.equal(callR(r5.responses, 1).isError, false);
  assert.equal(callR(r5.responses, 2).isError, false);
  const idsAfter = (await api('GET', '/api/cron')).json.jobs.map((j) => j.id);
  assert.ok(!idsAfter.includes(jobA) && !idsAfter.includes(jobC), 'jobs supprimés par le pont, visibles côté serveur');
  assert.ok(idsAfter.includes(jobB), 'le job web B est toujours là');
  await api('DELETE', `/api/cron/${jobB}`);
});

/* ---------- 3. interdit depuis une session cron, sauf allowAgentScheduling ---------- */

test('3 — P5.3 : vcw_cron_create depuis une session cron → isError, puis OK avec settings.v9.cron.allowAgentScheduling=true (lu à chaud)', { timeout: 60000 }, async () => {
  const cronEnv = { VCW_RUN_SOURCE: 'cron:job-p5a-test', VCW_RUN_PROFILE: PROF };
  const r1 = await mcpCall(base, vibeHomeDir, cronEnv, [
    { id: 1, name: 'vcw_cron_create', arguments: { name: 'P5A depuis cron', prompt: 'p', schedule: 'tous les jours à 9h' } },
  ]);
  const c1 = callR(r1.responses, 1);
  assert.equal(c1.isError, true, 'création refusée depuis une session cron');
  assert.match(c1.text, /session cron/);
  assert.match(c1.text, /allowAgentScheduling/);
  assert.equal((await api('GET', '/api/cron')).json.jobs.length, 0, 'aucun job créé');

  // réglage explicite à chaud (lu depuis data/settings.json par le pont à chaque appel)
  fs.writeFileSync(settingsFile(), JSON.stringify({ v9: { cron: { allowAgentScheduling: true } } }), { mode: 0o600 });
  const r2 = await mcpCall(base, vibeHomeDir, cronEnv, [
    { id: 1, name: 'vcw_cron_create', arguments: { name: 'P5A cron-ok', prompt: 'p P5ACRONOK2', schedule: 'every day at 8am' } },
  ]);
  const c2 = callR(r2.responses, 1);
  assert.equal(c2.isError, false, c2.text);
  const jobId = jobIdOf(c2.text);
  const j = (await api('GET', `/api/cron/${jobId}`)).json.job;
  assert.equal(j.schedule.expr, '0 8 * * *', '« every day at 8am » parsé');
  assert.deepEqual(j.delivery, { type: 'session', sessionId: null }, 'sans room d\'origine → delivery session (auto)');
  const r3 = await mcpCall(base, vibeHomeDir, cronEnv, [
    { id: 1, name: 'vcw_cron_remove', arguments: { id: jobId } },
  ]);
  assert.equal(callR(r3.responses, 1).isError, false);
  assert.equal((await api('GET', '/api/cron')).json.jobs.length, 0);
  // restore settings (test 5c écrira allowAnyRoom en fusionnant)
  fs.writeFileSync(settingsFile(), JSON.stringify({}), { mode: 0o600 });
});

/* ---------- 4. [SILENT] → aucune livraison ---------- */

test('4 — P5.3 [SILENT] : job delivery gateway dont la réponse contient [SILENT] → 0 envoi côté mock ; job témoin → livraison OK', { timeout: 90000 }, async () => {
  // job SILENT (désactivé : run manuel uniquement)
  const cs = await api('POST', '/api/cron', {
    name: 'P5A silent',
    prompt: 'SILENTJOB dis-moi quelque chose',
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT },
    enabled: false,
  });
  assert.equal(cs.status, 201, cs.text);
  const jobSilent = cs.json.job.id;
  // job témoin (livraison normale)
  const cn = await api('POST', '/api/cron', {
    name: 'P5A normal',
    prompt: 'NORMALJOB hello',
    schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT },
    enabled: false,
  });
  assert.equal(cn.status, 201, cn.text);
  const jobNormal = cn.json.job.id;

  const sentBefore = tg.sent.length;
  const runS = await api('POST', `/api/cron/${jobSilent}/run`, {});
  assert.equal(runS.status, 202, runS.text);
  const runN = await api('POST', `/api/cron/${jobNormal}/run`, {});
  assert.equal(runN.status, 202, runN.text);

  // les deux exécutions se finalisent (done)
  assert.ok(
    await waitFor(async () => {
      const es = (await api('GET', `/api/cron/${jobSilent}/executions`)).json.executions;
      const en = (await api('GET', `/api/cron/${jobNormal}/executions`)).json.executions;
      return es.length >= 1 && es[0].status === 'done' && en.length >= 1 && en[0].status === 'done';
    }, 30000),
    'les deux runs manuels sont finalisés (done)'
  );
  // livraison du témoin reçue côté mock
  assert.ok(await waitFor(() => tg.sentWith('pong(NORMALJOB').length >= 1, 30000), 'job témoin → sendMessage reçu (contrôle)');
  // laisse le hook de livraison du job SILENT passer (async)
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(tg.sent.length - sentBefore, 1, `exactement 1 sendMessage (le témoin) — le job [SILENT] n'a RIEN livré (reçu ${tg.sent.length - sentBefore})`);
  assert.equal(tg.sentWith('p5asilent').length, 0, 'aucun message contenant le contenu [SILENT]');
  assert.equal(tg.sentWith('[SILENT]').length, 0, 'le marqueur [SILENT] n\'est jamais livré');
  assert.ok(auditText().includes('silent-no-delivery'), 'audit « cron.deliver … silent-no-delivery » présent');
  assert.ok(!auditText().includes('p5asilent'), 'audit sans contenu de message');

  await api('DELETE', `/api/cron/${jobSilent}`);
  await api('DELETE', `/api/cron/${jobNormal}`);
});

/* ---------- 5. vcw_send_message ---------- */

test('5 — P5.4 : vcw_send_message — room d\'origine OK + livré, autre room refusée (allowAnyRoom off), room non approuvée refusée (pairing), plafond 10/run', { timeout: 120000 }, async () => {
  // (a) + (d) plafond : 11 appels dans UN pont (compteur in-memory par run) → 10 OK, 11e isError
  const calls = [];
  for (let i = 1; i <= 11; i++) {
    calls.push({ id: i, name: 'vcw_send_message', arguments: { text: `P5ASEND-${i} hello room` } });
  }
  const r1 = await mcpCall(base, vibeHomeDir, { ...gwRunEnv(), VIBECODEWEB_PAIRING: '0' }, calls);
  for (let i = 1; i <= 10; i++) {
    const c = callR(r1.responses, i);
    assert.equal(c.isError, false, `envoi ${i} OK: ${c.text}`);
    assert.match(c.text, /telegram:737373/, 'room d\'origine utilisée par défaut');
  }
  const c11 = callR(r1.responses, 11);
  assert.equal(c11.isError, true, '11e envoi refusé (plafond 10/run)');
  assert.match(c11.text, /plafond/);
  // livraison effective côté mock (outbox → sendToPlatform côté serveur)
  assert.ok(await waitFor(() => tg.sentWith('P5ASEND-1').length >= 1, 30000), 'message de la room d\'origine livré côté mock Telegram');
  assert.ok(await waitFor(() => tg.sentWith('P5ASEND-10').length >= 1, 30000), '10e message livré aussi');
  const ob = JSON.parse(fs.readFileSync(outboxFile(), 'utf8'));
  assert.ok(ob.messages.filter((m) => m.status === 'sent').length >= 10, 'outbox: messages marqués sent');

  // (b) autre room que l'origine, sans allowAnyRoom → refus
  const r2 = await mcpCall(base, vibeHomeDir, { ...gwRunEnv(), VIBECODEWEB_PAIRING: '0' }, [
    { id: 1, name: 'vcw_send_message', arguments: { text: 'P5A autre room', platform: 'telegram', chatId: OTHER_CHAT } },
  ]);
  const c2 = callR(r2.responses, 1);
  assert.equal(c2.isError, true);
  assert.match(c2.text, /room d'origine|allowAnyRoom/);

  // (c) allowAnyRoom=true + pairing actif côté pont + room 999888 NON approuvée → refus « not-approved »
  // settings.json (lu à chaque appel par le pont) : allowAnyRoom=true (cron.allowAgentScheduling remis à false)
  fs.writeFileSync(
    settingsFile(),
    JSON.stringify({ v9: { sendMessage: { allowAnyRoom: true } } }),
    { mode: 0o600 }
  );
  // pairing.json : barrière active, seule la room d'origine est approuvée
  fs.writeFileSync(
    pairingFile(),
    JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {},
      approved: { [`telegram:${TG_CHAT}`]: { platform: 'telegram', chatId: TG_CHAT, label: 'room p5a', approvedAt: new Date().toISOString(), by: 'test' } },
    }),
    { mode: 0o600 }
  );
  const r3 = await mcpCall(base, vibeHomeDir, { ...gwRunEnv(), VIBECODEWEB_PAIRING: '1' }, [
    { id: 1, name: 'vcw_send_message', arguments: { text: 'P5A non approuvee', platform: 'telegram', chatId: OTHER_CHAT } },
    { id: 2, name: 'vcw_send_message', arguments: { text: 'P5A approuvee room origine' } },
  ]);
  const c3 = callR(r3.responses, 1);
  assert.equal(c3.isError, true, 'room non approuvée refusée');
  assert.match(c3.text, /non approuvée|not-approved/);
  const c4 = callR(r3.responses, 2);
  assert.equal(c4.isError, false, `room d'origine approuvée → OK: ${c4.text}`);
  assert.ok(await waitFor(() => tg.sentWith('P5A approuvee room origine').length >= 1, 30000), 'livraison room approuvée reçue côté mock');
  // restore settings
  fs.writeFileSync(settingsFile(), JSON.stringify({}), { mode: 0o600 });
});

/* ---------- 6. F5-gateway : /memory approve avec claim (course simulée → 409) ---------- */

test('6 — F5-gateway : /memory approve depuis le chat — claim préalable (course) → « déjà en cours de traitement » (409), puis release → approuvé', { timeout: 90000 }, async () => {
  // pending créé via le VRAI pont MCP (source gateway → writeApproval=true par défaut → file)
  const r1 = await mcpCall(base, vibeHomeDir, gwRunEnv(), [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_RACE} entrée du test claim` } },
  ]);
  const c1 = callR(r1.responses, 1);
  assert.equal(c1.isError, false, c1.text);
  assert.match(c1.text, /EN ATTENTE/i, 'écriture gateway soumise à validation (pending)');
  const pid = /id=(mp-[A-Za-z0-9_-]+)/.exec(c1.text)[1];
  assert.ok(!readMem().includes(M_RACE), 'rien sur disque tant que pas approuvé');

  // course simulée : un AUTRE traitement claim la ligne (comme la route web) dans state.db
  const db = openStateDb(path.join(base, 'data'));
  try {
    const claim = claimPendingRow(db, pid, 'web:race-test');
    assert.ok(claim.row && !claim.conflict, 'claim externe posé (course simulée)');
    // /memory approve depuis le chat → 409 explicite, aucune écriture
    const sentBefore = tg.sent.length;
    tg.push(9611, TG_CHAT, `/memory approve ${pid}`);
    assert.ok(
      await waitFor(() => tg.sent.slice(sentBefore).some((m) => /déjà en cours de traitement/.test(String(m.text || ''))), 30000),
      'réponse 409 « déjà en cours de traitement » reçue depuis le chat'
    );
    assert.ok(!readMem().includes(M_RACE), 'toujours rien sur disque (claim concurrent)');
    assert.ok(auditText().includes('memory.pending.claim'), 'audit memory.pending.claim présent');
    // release du claim concurrent → l'approbation chat fonctionne
    assert.equal(releasePendingClaim(db, pid, 'web:race-test'), true);
    const sentBefore2 = tg.sent.length;
    tg.push(9612, TG_CHAT, `/memory approve ${pid}`);
    assert.ok(
      await waitFor(() => tg.sent.slice(sentBefore2).some((m) => /approuvé/.test(String(m.text || ''))), 30000),
      'après release, /memory approve depuis le chat → approuvé'
    );
    assert.ok(readMem().includes(M_RACE), 'écriture appliquée sur disque après approbation chat');
    assert.ok(!auditText().includes(M_RACE), 'audit sans contenu de mémoire');
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
});
