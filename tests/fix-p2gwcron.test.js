// tests/fix-p2gwcron.test.js — P2.10a : migration des consommateurs gateway/cron vers le store
// SQLite (state.db) :
//   - gateway.js : lastAssistantText / /status lisent le transcript via store.getEntries /
//     lastEntries (jamais session.entries d'un objet meta-only) ; /title et /model persiste les
//     métadonnées via saveSession SANS le tableau entries (saveSessionMeta) ;
//   - cron.js : lastAssistantText (livraison) lit via le store.
// Intégration par les VRAIS chemins : boot du vrai server.js en process fils (store créé avec
// { db } par server.js → data/state.db), mock de l'API Telegram, FAUX binaire vibe headless
// (jamais de vrai run vibe). Ports aléatoires 17000–17499 + retry (contrat §49.1).
// Vérifié : message gateway → run → entrées EN BASE (state.db) + réponse lue depuis la base ;
// run cron manuel → exécution + session cron en base ; AUCUN data/sessions.json écrit.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p2gwcron.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStateDb } from '../src/core/db.js';
import { entryText } from '../src/core/search.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const TG_TOKEN = 'tg-token-p210-test';
const TG_CHAT = '424242';
const PROMPT_MARK = 'p210-secret-prompt'; // contenu du prompt — ne doit JAMAIS apparaître dans audit.log / cron-executions.json

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

let base;
let vibeHomeDir;
let server;
let stateDb; // 2e connexion (lecture) sur data/state.db du serveur (WAL multi-process)
let tgServer;
let tgPort;
const tgSent = []; // sendMessage reçus côté mock Telegram
const tgQueue = []; // updates Telegram en attente de polling

/* ---------- mock de l'API Telegram (port aléatoire 17000–17499 + retry) ---------- */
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
    VIBECODEWEB_PAIRING: '0', // barrière pairing hors sujet ici (testée dans fix-S1/v9.pairing)
  };
}

let fakeVibe;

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

let BASE;

async function api(method, p, body) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

async function waitFor(cond, timeoutMs = 12000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

// entrées d'une session LUES DIRECTEMENT DANS state.db (preuve que tout est en base)
function dbEntries(sessionId) {
  return stateDb.prepare(
    'SELECT seq, entry_id, role, type, text, data FROM entries WHERE session_id = ? ORDER BY seq'
  ).all(String(sessionId));
}
function dbSessionRow(sessionId) {
  return stateDb.prepare(
    'SELECT id, title, kind, gateway, source, cron_job_id, meta FROM sessions WHERE id = ?'
  ).get(String(sessionId));
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p2gwcron-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe headless : émet UNE entry assistant « pong(<prompt>) », exit 0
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
  const mock = await startTgMock();
  tgServer = mock.srv;
  tgPort = mock.port;
  await spawnServer();
  // 2e connexion lecture sur le state.db du serveur (WAL : multi-process OK)
  stateDb = openStateDb(path.join(base, 'data'));
});

test.after(() => {
  try { if (stateDb && typeof stateDb.close === 'function') stateDb.close(); } catch { /* ignore */ }
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { tgServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('P2.10a gateway — message Telegram pollé → run → entrées EN BASE (state.db), réponse lue depuis la base, aucun sessions.json', async () => {
  const dataDir = path.join(base, 'data');
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'pas de sessions.json avant le test');

  // active le polling Telegram (mock)
  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.telegram.enabled, true);

  // pousse un update entrant dans la file du mock (le poller va le lire)
  tgQueue.push({
    update_id: 1,
    message: {
      message_id: 1, date: 1,
      chat: { id: Number(TG_CHAT), type: 'private', first_name: 'T' },
      from: { id: 1, first_name: 'T' },
      text: 'bonjour p210',
    },
  });

  // le run (faux vibe) se termine → onRunFinished → gateway lit la dernière réponse assistant
  // DANS LE STORE (P2.10) → sendReply vers le mock
  const gotReply = await waitFor(() => tgSent.length > 0, 15000);
  assert.ok(gotReply, 'sendMessage reçu côté mock Telegram (réponse du run livrée à la room)');
  const last = tgSent[tgSent.length - 1];
  assert.equal(String(last.chat_id), TG_CHAT);
  assert.match(String(last.text), /pong\(bonjour p210/, 'réponse = dernière entry assistant du run');

  // la room est mappée (gateway.json) et la session existe EN BASE avec gateway='telegram'
  const chats = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(chats.status, 200);
  const chat = chats.json.chats.find((c) => c.chatId === TG_CHAT);
  assert.ok(chat, 'room mappée vers une session');
  const row = dbSessionRow(chat.sessionId);
  assert.ok(row, 'session présente dans state.db (table sessions)');
  assert.equal(row.gateway, 'telegram');

  // les entrées du run sont EN BASE (table entries) — et la réponse envoyée à la room est
  // EXACTEMENT le texte de la dernière entry assistant lue en base (preuve "lue depuis la base")
  const entries = dbEntries(chat.sessionId);
  assert.ok(entries.length >= 1, 'entrées persistées dans state.db');
  const assistants = entries.filter((e) => e.role === 'assistant' && e.text);
  assert.ok(assistants.length >= 1, 'au moins une entry assistant en base');
  const lastAssistant = assistants[assistants.length - 1];
  assert.match(String(lastAssistant.text), /pong\(bonjour p210/);
  // colonne data = JSON brut de l'etry ; entryText(data) = ce que lastAssistantText lit en base
  const lastAssistantTextDb = entryText(JSON.parse(lastAssistant.data));
  assert.equal(String(last.text), lastAssistantTextDb, 'texte du sendMessage = texte de l’entry lue dans state.db (data)');

  // listSessions() côté API ne renvoie PAS les transcripts (métadonnées seulement)
  const list = await api('GET', '/api/sessions');
  assert.equal(list.status, 200);
  const meta = list.json.sessions.find((s) => s.id === chat.sessionId);
  assert.ok(meta, 'session listée');
  assert.equal('entries' in meta, false, 'listSessions = métadonnées sans transcripts');

  // AUCUN sessions.json n'a été écrit (state.db = source unique)
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'aucun data/sessions.json (store SQLite uniquement)');
  assert.ok(fs.existsSync(path.join(dataDir, 'state.db')), 'state.db présent');
});

test('P2.10a gateway — commandes /title (saveSession meta-only) et /status (compte via getEntries) relues depuis la base', async () => {
  const dataDir = path.join(base, 'data');
  const chats = await api('GET', '/api/gateway/telegram/chats');
  const chat = chats.json.chats.find((c) => c.chatId === TG_CHAT);
  assert.ok(chat);

  // /title <texte> → saveSessionMeta (pas de resync des entries) → titre persisté en base
  const before = dbEntries(chat.sessionId).length;
  const t = await api('POST', '/api/gateway/telegram/test', { chatId: TG_CHAT, text: '/title P210 Room' });
  assert.equal(t.status, 202);
  const gotTitle = await waitFor(() => tgSent.some((m) => /Titre mis à jour/.test(String(m.text))), 10000);
  assert.ok(gotTitle, 'réponse « Titre mis à jour » reçue côté mock');
  const row = dbSessionRow(chat.sessionId);
  assert.equal(row.title, 'P210 Room', 'titre persisté en base (meta-only, sans toucher aux entries)');
  assert.equal(dbEntries(chat.sessionId).length, before, 'les entries n’ont PAS été resynchronisées/écrasées par le saveSession meta-only');

  // /status → le compte d'entrées est lu via store.getEntries (pas session.entries)
  const s = await api('POST', '/api/gateway/telegram/test', { chatId: TG_CHAT, text: '/status' });
  assert.equal(s.status, 202);
  const n = dbEntries(chat.sessionId).length;
  const gotStatus = await waitFor(
    () => tgSent.some((m) => new RegExp(`${n} entrée\\(s\\)`).test(String(m.text))),
    10000
  );
  assert.ok(gotStatus, `réponse /status avec le compte lu en base (${n} entrée(s))`);

  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'toujours aucun sessions.json');
});

test('P2.10a cron — run manuel → exécution enregistrée + session cron et entrées EN BASE (state.db), aucun sessions.json', async () => {
  const dataDir = path.join(base, 'data');

  const c = await api('POST', '/api/cron', {
    name: 'p210-cron',
    prompt: `rappel ${PROMPT_MARK}`,
    schedule: { kind: 'interval', everySec: 3600 },
    enabled: false, // pas de déclenchement auto pendant le test
  });
  assert.equal(c.status, 201);
  const jobId = c.json.job.id;

  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202);
  assert.ok(run.json.runId && run.json.executionId && run.json.sessionId);
  const sessionId = run.json.sessionId;

  // exécution finalisée (done) dans l'historique v9 §48.3
  const gotExec = await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jobId}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  }, 15000);
  assert.ok(gotExec, 'exécution finalisée (done)');
  const ex = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions[0];
  assert.equal(ex.id, run.json.executionId);
  assert.equal(ex.runId, run.json.runId);
  assert.equal(ex.sessionId, sessionId);
  assert.equal(ex.manual, true);

  // la session dédiée du job est EN BASE (cron_job_id) avec les entrées du run
  const row = dbSessionRow(sessionId);
  assert.ok(row, 'session cron présente dans state.db');
  assert.equal(row.cron_job_id, jobId);
  assert.equal(row.source, 'cron');
  const entries = dbEntries(sessionId);
  assert.ok(entries.length >= 1, 'entrées du run cron persistées dans state.db');
  const assistants = entries.filter((e) => e.role === 'assistant' && e.text);
  assert.ok(assistants.length >= 1, 'entry assistant du run en base');
  assert.match(String(assistants[assistants.length - 1].text), /pong\(rappel/);

  // historique d'exécutions P5.2 : table cron_executions en base (plus de fichier JSON), jamais de contenu de message
  const execFile = path.join(dataDir, 'cron-executions.json');
  assert.ok(!fs.existsSync(execFile), 'plus de cron-executions.json (P5.2 : table cron_executions)');
  const sdb2 = openStateDb(path.join(dataDir));
  try {
    const rows = sdb2.prepare('SELECT id, result_summary, error FROM cron_executions').all();
    assert.ok(rows.some((r) => r.id === ex.id), 'exécution persistée dans cron_executions');
    assert.ok(!JSON.stringify(rows).includes(PROMPT_MARK), 'jamais le contenu du prompt dans cron_executions');
  } finally { sdb2.close(); }

  // audit : jamais le contenu du prompt ni le token
  const audit = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(audit, /cron\.run/);
  assert.ok(!audit.includes(PROMPT_MARK), 'jamais le contenu du prompt dans audit.log');
  assert.ok(!audit.includes(TG_TOKEN), 'jamais le token Telegram dans audit.log');

  // source unique : AUCUN sessions.json
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'aucun data/sessions.json après run cron (state.db uniquement)');

  await api('DELETE', `/api/cron/${jobId}`);
});
