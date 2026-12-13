// tests/fix-p5c-fixes.test.js — vague 5c : correctifs des findings du relecteur verify-p5a
// (vague 5a). Fichiers corrigés : src/features/gateway.js, src/features/backup.js,
// src/features/memory.js.
//
//  - F1 (gateway.js, poller outbox) : un crash entre le claim phase 1 (pending→sending) et la
//    finalisation laissait le message 'sending' indéfiniment → perdu. FIX : claimedAt posé au
//    claim ; au boot du poller (atBoot) ET à chaque tick si claimedAt > 60 s, le message
//    'sending' repasse 'pending' sous lock (réclamation) puis est re-livré.
//    TEST : outbox pré-écrite avec un message 'sending' claimedAt vieux de 120 s → au boot il est
//    réclamé puis livré (sent, attempts 1→2, mock Telegram) ; un claim frais (< 60 s) n'est PAS
//    réclamé ; un claim vieux de 61 s écrit après le boot est réclamé au tick suivant puis livré.
//  - F8 (gateway.js pollOutbox) : existsSync(OUTBOX_FILE) avant withLockSync → aucun fichier
//    gateway-outbox.json.lock créé toutes les 2 s quand l'outbox n'existe pas.
//    TEST : serveur sans outbox + fs.watch du data dir pendant > 2 ticks → 0 événement .lock.
//  - F2 (backup.js applySnapshot) : gateway-outbox.json EXCLU de la copie d'application (comme
//    state.db/manifest/sessions.json/cron-executions.json) → un message déjà 'sent' en live ne
//    repasse jamais 'pending' → aucun double envoi.
//    TEST : outbox live X 'sent' (livré 1 fois) ; snapshot crafté avec X 'pending' → restore →
//    X reste 'sent' côté live, aucun renvoi côté mock.
//  - F3 (backup.js latestSnapshotManifest) : parcours du plus récent au plus ancien, premier
//    manifest lisible retourné (un dossier fantôme plus récent ne masque plus le valide).
//    TEST unitaire : fantôme plus récent qu'un valide → retourne le valide ; que des fantômes → null.
//  - F4 (backup.js rotateSnapshots) : seuls les dossiers AVEC manifest comptent dans la rotation
//    (5 snapshots COMPLETS gardés) ; les fantômes sont exclus du compte et nettoyés.
//    TEST unitaire : 6 snapshots + 2 fantômes → rotation garde 5 dossiers, tous avec manifest.
//  - F5 (doc) : commentaire de sémantique d'applySnapshot (teams/projects = remplacement,
//    sessions = merge, outbox/state.db exclus).
//  - F6 (gateway.js /memory reject + memory.js route web) : deletePendingRow englobé dans un
//    try + releasePendingClaim en catch → si la suppression échoue, le claim est relâché
//    (status repasse 'pending') et la route web répond 500 propre.
//    TEST : trigger SQLite BEFORE DELETE … RAISE(ABORT) posé depuis le test sur state.db (mock du
//    throw sur delete) → POST web reject → 500 + ligne conservée status='pending' ;
//    /memory reject depuis le chat (mock Telegram) → réponse « impossible » + status='pending' ;
//    après DROP TRIGGER, les deux chemins re-fonctionnent (200 / « refusé », ligne supprimée).
//
// Contrat §49.1/§49.4 : boot du VRAI server.js en fils détaché (faux binaire vibe, mock API
// Telegram, TMPDIR isolé par fs.mkdtempSync), ports aléatoires 17000–17499 + retry, token
// unique à ce fichier ('P5C…'), kill du process group (detached + kill(-pid, SIGKILL)) en
// after/t.after, JAMAIS de vrai run vibe, aucune donnée réelle.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p5c-fixes.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStateDb } from '../src/core/db.js';
import { withLockSync } from '../src/core/lock.js';
import { latestSnapshotManifest, createSnapshot, SNAPSHOT_DIR } from '../src/features/backup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// token UNIQUE à ce fichier de test (suites parallèles : ownership /api/meta au boot)
const TOKEN = 'P5C' + 'C'.repeat(29);
const PROF = 'p5cprof';
const TG_CHAT = '535353';
const TG_USER = '5555';
const RE_SNAP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

/* ==================== Partie unitaire (F3/F4, in-process, zéro serveur) ==================== */

test('1 — F3/F4 (unitaire) backup.js : latestSnapshotManifest recule au snapshot valide derrière un fantôme ; rotation ne garde que 5 snapshots COMPLETS (fantômes exclus du compte)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5c-unit-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const ctx = { config: { dataDir: dir, homeDir: home, projectRoot: ROOT } };
  const snaps = () => {
    try { return fs.readdirSync(path.join(dir, SNAPSHOT_DIR)).filter((d) => RE_SNAP_ID.test(d)); } catch { return []; }
  };
  const hasManifest = (d) => fs.existsSync(path.join(dir, SNAPSHOT_DIR, d, 'manifest.json'));

  // 6 snapshots complets → la rotation n'en garde que 5
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const s = createSnapshot(ctx, `rot-${i}`);
    assert.match(s.id, RE_SNAP_ID);
    ids.push(s.id);
    await sleep(5); // ts distincts
  }
  assert.equal(snaps().length, 5, `6 snapshots créés → 5 conservés (reçu ${snaps().length})`);
  assert.ok(snaps().every(hasManifest), 'tous les conservés ont un manifest');
  let m = latestSnapshotManifest(ctx);
  assert.ok(m && m.reason === 'rot-5', `latestSnapshotManifest → le plus récent valide (reçu ${m && m.reason})`);

  // F3 — deux dossiers fantômes (sans manifest) PLUS RÉCENTS que tout valide
  fs.mkdirSync(path.join(dir, SNAPSHOT_DIR, 'zzz-p5c-fantome-1'), { recursive: true });
  fs.mkdirSync(path.join(dir, SNAPSHOT_DIR, 'zzz-p5c-fantome-2'), { recursive: true });
  m = latestSnapshotManifest(ctx);
  assert.ok(m && m.reason === 'rot-5', `F3 : le fantôme le plus récent est sauté, le valide est retourné (reçu ${m && m.reason})`);

  // F4 — une rotation de plus : 5 snapshots COMPLETS gardés, fantômes exclus du compte et nettoyés
  const s7 = createSnapshot(ctx, 'rot-6');
  const left = snaps();
  assert.equal(left.length, 5, `F4 : rotation garde 5 dossiers (reçu ${left.length}: ${left.join(',')})`);
  assert.ok(left.every(hasManifest), 'F4 : les 5 conservés ont TOUS un manifest (les fantômes ne comptent pas)');
  assert.ok(left.includes(s7.id), 'le snapshot complet le plus récent est conservé');
  assert.ok(!left.includes('zzz-p5c-fantome-1') && !left.includes('zzz-p5c-fantome-2'), 'les dossiers fantômes sont nettoyés par la rotation');
  m = latestSnapshotManifest(ctx);
  assert.ok(m && m.reason === 'rot-6', 'latestSnapshotManifest = le plus récent valide après rotation');

  // que des fantômes → null
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5c-unit2-'));
  try {
    fs.mkdirSync(path.join(dir2, SNAPSHOT_DIR, 'zzz-seul-fantome'), { recursive: true });
    const m2 = latestSnapshotManifest({ config: { dataDir: dir2, homeDir: dir2, projectRoot: ROOT } });
    assert.equal(m2, null, 'aucun manifest lisible (que des fantômes) → null');
  } finally {
    try { fs.rmSync(dir2, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* ==================== Partie intégration (boot du vrai server.js) ==================== */

/* ---------- mock API Telegram ---------- */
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
          from: { id: Number(fromId), first_name: 'Testeur P5C' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P5C' },
          text,
        },
      });
    },
    sentWith: (needle) => sent.filter((m) => String(m.text || '').includes(needle)),
  }));
}

/* ---------- faux binaire vibe headless (JAMAIS de vrai run vibe) ---------- */
function writeFakeVibe(baseDir) {
  const log = path.join(baseDir, 'vibe-argv.log');
  const p = path.join(baseDir, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      "import fs from 'node:fs';\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n` +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p5c\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fake-sess-p5c", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" }) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  return { bin: p, log };
}

/* ---------- boot du vrai serveur (process group, tué en after) ---------- */
async function bootServerOnce(baseDir, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const logFile = path.join(baseDir, `server-${port}-${Date.now()}.log`);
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
    await sleep(150);
  }
}

async function bootServerRetry(baseDir, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await bootServerOnce(baseDir, env, randomPort());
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

async function waitFor(cond, timeoutMs = 30000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await sleep(step);
  }
  return false;
}

/* ==================== état partagé (serveur principal) ==================== */

let base;
let vibeHomeDir;
let fakeVibe;
let tg;
let server;
let srvPort;
let api;

const outboxFile = () => path.join(base, 'data', 'gateway-outbox.json');
const outboxLock = () => outboxFile() + '.lock';
function readOutbox() {
  try { return JSON.parse(fs.readFileSync(outboxFile(), 'utf8')); } catch { return { messages: [] }; }
}
// écriture de l'outbox SOUS le verrou cross-process (comme le pont MCP)
function upsertOutboxMsg(m) {
  withLockSync(outboxLock(), () => {
    const ob = readOutbox();
    const i = ob.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) ob.messages[i] = m; else ob.messages.push(m);
    fs.writeFileSync(outboxFile(), JSON.stringify(ob, null, 2), { mode: 0o600 });
  });
}
function outboxMsg(id) {
  return readOutbox().messages.find((x) => x.id === id) || null;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5c-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fs.writeFileSync(path.join(base, 'data', 'settings.json'), JSON.stringify({}), { mode: 0o600 });
  // profil p5cprof (la route web /api/profiles/:name/... exige un profil existant)
  const profDir = path.join(base, 'home', 'profiles', PROF);
  fs.mkdirSync(profDir, { recursive: true });
  fs.writeFileSync(path.join(profDir, 'profile.toml'), `name = "${PROF}"\n`, { mode: 0o600 });
  fakeVibe = writeFakeVibe(base);
  tg = await startTgMock();
  // F1 — outbox pré-écrite AVANT le boot : message 'sending' avec claimedAt vieux de 120 s
  // (crash simulé entre le claim phase 1 et la finalisation)
  const staleBoot = {
    id: 'gm-p5c-f1-boot',
    platform: 'telegram',
    chatId: TG_CHAT,
    text: 'P5C-F1-BOOT-STALE',
    sessionId: null,
    source: null,
    createdAt: new Date(Date.now() - 130_000).toISOString(),
    status: 'sending',
    attempts: 1,
    claimedAt: new Date(Date.now() - 120_000).toISOString(),
  };
  fs.writeFileSync(outboxFile(), JSON.stringify({ messages: [staleBoot] }, null, 2), { mode: 0o600 });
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
    VIBECODEWEB_GATEWAY_POLL_SEC: '1', // le chat /memory est poussé via le mock Telegram
    VIBECODEWEB_PAIRING: '0', // barrière pairing désactivée : livraisons + commandes OK
    VIBECODEWEB_TELEGRAM_ALLOWED_USERS: TG_USER, // 5555 = approbateur des commandes /memory
    TELEGRAM_BOT_TOKEN: 'tg-token-p5c',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  };
  const booted = await bootServerRetry(base, env);
  server = booted.srv;
  srvPort = booted.port;
  api = apiFn(srvPort);
  // active la plateforme Telegram (le poller getUpdates ne tourne que si enabled=true) et
  // attend le snapshot initial du curseur (initialized=true) avant de pousser des updates
  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);
  assert.ok(
    await waitFor(async () => {
      const st = await api('GET', '/api/gateway/status');
      return st.json && st.json.telegram && st.json.telegram.initialized === true;
    }, 20000),
    'telegram initialisé (snapshot du curseur fait au 1er poll)'
  );
});

test.after(() => {
  // tue tout le process group du serveur (serveur + fils vibe fantômes) — kill en after
  try { if (server) process.kill(-server.pid, 'SIGKILL'); } catch { try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ } }
  try { if (tg) tg.srv.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ---------- F1 — réclamation des claims 'sending' orphelins ---------- */

test('2 — F1 : claim "sending" orphelin réclamé (boot + > 60 s) puis livré ; claim frais (< 60 s) non réclamé', { timeout: 90000 }, async () => {
  // (a) boot : le message 'sending' claimedAt il y a 120 s est réclamé (atBoot) puis re-claimé et livré
  assert.ok(
    await waitFor(() => { const m = outboxMsg('gm-p5c-f1-boot'); return m && m.status === 'sent'; }, 20000),
    'F1 boot : le message stale repasse pending puis est livré (sent)'
  );
  const a = outboxMsg('gm-p5c-f1-boot');
  assert.equal(a.attempts, 2, `re-claim après réclamation (attempts 1→2, reçu ${a.attempts})`);
  assert.ok(!a.claimedAt, 'claimedAt soldé à la finalisation');
  assert.ok(await waitFor(() => tg.sentWith('P5C-F1-BOOT-STALE').length >= 1, 10000), 'livré côté mock Telegram');

  // (b) claim FRAIS (< 60 s) : pas réclamé tant que frais → reste 'sending', jamais livré
  const fresh = {
    id: 'gm-p5c-f1-fresh',
    platform: 'telegram',
    chatId: TG_CHAT,
    text: 'P5C-F1-FRESH',
    createdAt: new Date().toISOString(),
    status: 'sending',
    attempts: 1,
    claimedAt: new Date().toISOString(),
  };
  upsertOutboxMsg(fresh);
  await sleep(5200); // > 2 ticks de 2 s
  const mb = outboxMsg('gm-p5c-f1-fresh');
  assert.ok(mb && mb.status === 'sending', `claim frais (< 60 s) non réclamé (reçu ${mb && mb.status})`);
  assert.equal(tg.sentWith('P5C-F1-FRESH').length, 0, 'pas livré tant que le claim est frais');

  // (c) le même claim vieilli à 61 s (réécrit après le boot) → réclamé au tick suivant puis livré
  upsertOutboxMsg({ ...fresh, claimedAt: new Date(Date.now() - 61_000).toISOString() });
  assert.ok(
    await waitFor(() => { const m = outboxMsg('gm-p5c-f1-fresh'); return m && m.status === 'sent'; }, 20000),
    'F1 : claim > 60 s réclamé au tick suivant (sending→pending→sending) puis livré'
  );
  assert.ok(tg.sentWith('P5C-F1-FRESH').length >= 1, 'livré après réclamation (> 60 s)');
  const mc = outboxMsg('gm-p5c-f1-fresh');
  assert.equal(mc.attempts, 2, 'attempts incrémenté au re-claim');
});

/* ---------- F8 — pas de fichier .lock tant que l'outbox n'existe pas ---------- */

test('3 — F8 : sans fichier gateway-outbox.json, le poller ne crée AUCUN fichier .lock (existsSync avant withLockSync)', { timeout: 60000 }, async (t) => {
  // serveur dédié, SANS outbox pré-écrite
  const base2 = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5c-f8-'));
  fs.mkdirSync(path.join(base2, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base2, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base2, 'data'), { recursive: true });
  fs.writeFileSync(path.join(base2, 'data', 'settings.json'), JSON.stringify({}), { mode: 0o600 });
  const fake2 = writeFakeVibe(base2);
  const tg2 = await startTgMock();
  const env2 = {
    PATH: '/usr/bin:/bin',
    HOME: base2,
    VIBE_HOME: path.join(base2, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base2, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base2, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base2,
    VIBECODEWEB_VIBE_BIN: fake2.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600', // pas de poll entrant pendant le test
    VIBECODEWEB_PAIRING: '0',
    TELEGRAM_BOT_TOKEN: 'tg-token-p5c-f8',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg2.port}`,
  };
  const booted = await bootServerRetry(base2, env2);
  const srv2 = booted.srv;
  t.after(() => {
    try { process.kill(-srv2.pid, 'SIGKILL'); } catch { try { srv2.kill('SIGKILL'); } catch { /* ignore */ } }
    try { tg2.srv.close(); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base2, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base2);
    }
  });
  const data2 = path.join(base2, 'data');
  assert.equal(fs.existsSync(path.join(data2, 'gateway-outbox.json')), false, 'aucun outbox au départ');

  // fs.watch du data dir : tout événement sur le fichier .lock de l'outbox est enregistré
  const lockEvents = [];
  const watcher = fs.watch(data2, (eventType, filename) => {
    if (filename && filename.includes('gateway-outbox.json.lock')) lockEvents.push(`${eventType}:${filename}`);
  });
  try {
    await sleep(5200); // > 2 ticks du poller (2 s)
    assert.equal(fs.existsSync(path.join(data2, 'gateway-outbox.json')), false, "l'outbox n'a jamais été créé");
    assert.equal(fs.existsSync(path.join(data2, 'gateway-outbox.json.lock')), false, 'aucun .lock persistant');
    assert.deepEqual(lockEvents, [], `F8 : aucun fichier .lock créé tant que l'outbox n'existe pas (reçu ${lockEvents.length}: ${lockEvents.slice(0, 5).join(' | ')})`);
    // le serveur tourne toujours (santé OK)
    const r = await fetch(`http://127.0.0.1:${booted.port}/api/health`);
    assert.ok(r.ok, 'serveur toujours en vie après les ticks');
  } finally {
    watcher.close();
  }
});

/* ---------- F2 — applySnapshot n'écrase pas l'outbox live ---------- */

// snapshot crafté à la main (manifest + sha256 corrects) ne contenant qu'un gateway-outbox.json
function craftSnapshot(baseDir, id, files) {
  const snapDir = path.join(baseDir, 'data', SNAPSHOT_DIR, id);
  fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
  const manifest = {
    appVersion: '0.0.0-p5c-craft',
    schemaVersion: 5,
    createdAt: new Date().toISOString(),
    reason: 'craft-p5c-f2',
    files: {},
    sha256: {},
  };
  for (const [rel, content] of Object.entries(files)) {
    const dst = path.join(snapDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content, { mode: 0o600 });
    manifest.files[rel] = Buffer.byteLength(content);
    manifest.sha256[rel] = crypto.createHash('sha256').update(content).digest('hex');
  }
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return snapDir;
}

test('4 — F2 : restore d\'un snapshot — gateway-outbox.json NON écrasé (X reste "sent" côté live, aucun double envoi)', { timeout: 90000 }, async () => {
  // (1) message live X en pending → livré par le poller → 'sent' (1 seul envoi côté mock)
  const textX = 'P5C-F2-NEVER-DOUBLE';
  upsertOutboxMsg({
    id: 'gm-p5c-f2-x',
    platform: 'telegram',
    chatId: TG_CHAT,
    text: textX,
    createdAt: new Date().toISOString(),
    status: 'pending',
    attempts: 0,
  });
  assert.ok(await waitFor(() => { const m = outboxMsg('gm-p5c-f2-x'); return m && m.status === 'sent'; }, 20000), 'X livré (sent) avant le restore');
  assert.ok(await waitFor(() => tg.sentWith(textX).length === 1, 10000), `X envoyé UNE fois côté mock (reçu ${tg.sentWith(textX).length})`);

  // (2) snapshot crafté contenant le MÊME id X en 'pending' (+ Y, présent seulement dans le snapshot)
  const snapOutbox = JSON.stringify({
    messages: [
      { id: 'gm-p5c-f2-x', platform: 'telegram', chatId: TG_CHAT, text: textX, createdAt: new Date().toISOString(), status: 'pending', attempts: 0 },
      { id: 'gm-p5c-f2-y', platform: 'telegram', chatId: TG_CHAT, text: 'P5C-F2-Y-SNAPONLY', createdAt: new Date().toISOString(), status: 'pending', attempts: 0 },
    ],
  }, null, 2);
  const craftId = '2026-12-30T00-00-00-000Z';
  craftSnapshot(base, craftId, { 'gateway-outbox.json': snapOutbox });

  // (3) restore du snapshot crafté
  const rs = await api('POST', `/api/snapshots/${craftId}/restore`, {});
  assert.equal(rs.status, 200, rs.text);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.source, craftId);

  // (4) l'outbox LIVE n'a pas été écrasé : X reste 'sent', Y n'est pas importé
  const x = outboxMsg('gm-p5c-f2-x');
  assert.ok(x && x.status === 'sent', `F2 : X reste 'sent' côté live après restore (reçu ${x && x.status})`);
  assert.ok(!outboxMsg('gm-p5c-f2-y'), "F2 : Y (présent seulement dans le snapshot) n'écrase rien côté live");

  // (5) aucun double envoi : attendre > 2 ticks du poller
  await sleep(5200);
  assert.equal(tg.sentWith(textX).length, 1, `F2 : X envoyé UNE SEULE fois malgré le restore (reçu ${tg.sentWith(textX).length})`);
  assert.equal(tg.sentWith('P5C-F2-Y-SNAPONLY').length, 0, 'Y jamais livré (outbox du snapshot non appliqué)');
  const x2 = outboxMsg('gm-p5c-f2-x');
  assert.ok(x2 && x2.status === 'sent', 'X toujours sent après les ticks suivants');
});

/* ---------- F6 — deletePendingRow dans un try + releasePendingClaim en catch ---------- */

// handle db côté test (WAL : accès concurrent au state.db du serveur, comme le pont MCP)
function testDb() {
  return openStateDb(path.join(base, 'data'));
}
function ensureClaimCols(h) {
  const cols = h.db.prepare('PRAGMA table_info(memory_pending)').all().map((r) => String(r.name));
  try {
    if (!cols.includes('status')) h.db.exec("ALTER TABLE memory_pending ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
    if (!cols.includes('claimed_by')) h.db.exec('ALTER TABLE memory_pending ADD COLUMN claimed_by TEXT');
  } catch { /* colonnes déjà posées par le serveur entre-temps */ }
}
function insertPending(h, id) {
  ensureClaimCols(h);
  h.db.prepare(
    'INSERT OR REPLACE INTO memory_pending (id, profile, kind, action, payload, source, created_at, created_by, status, claimed_by) VALUES (?,?,?,?,?,?,?,?,?,NULL)'
  ).run(id, null, 'memory', 'add', JSON.stringify({ text: '§ entrée p5c test F6 (jamais auditée)' }), 'test', new Date().toISOString(), 'p5c-test', 'pending');
}
function pendingRow(h, id) {
  return h.db.prepare('SELECT id, status, claimed_by FROM memory_pending WHERE id = ?').get(id) || null;
}
const TRIGGER_BOOM = "CREATE TRIGGER IF NOT EXISTS p5c_boom_delete BEFORE DELETE ON memory_pending BEGIN SELECT RAISE(ABORT, 'p5c-boom-delete'); END";
const TRIGGER_DROP = 'DROP TRIGGER IF EXISTS p5c_boom_delete';

test('5 — F6 (route web) : delete en échec (trigger RAISE) → 500 propre + claim relâché (status repasse pending) ; puis reject normal après DROP TRIGGER', { timeout: 60000 }, async () => {
  const h = testDb();
  try {
    insertPending(h, 'mp5cweb01');
    assert.equal(pendingRow(h, 'mp5cweb01').status, 'pending');
    // mock du throw sur delete : tout DELETE sur memory_pending échoue
    h.db.exec(TRIGGER_BOOM);
    const rs = await api('POST', `/api/profiles/${PROF}/memory/pending/mp5cweb01`, { action: 'reject' });
    assert.equal(rs.status, 500, `F6 web : delete en échec → 500 propre (reçu ${rs.status}: ${rs.text})`);
    assert.equal(rs.json && rs.json.error, 'internal');
    const row = pendingRow(h, 'mp5cweb01');
    assert.ok(row, 'F6 web : la ligne est conservée (reject manuel possible)');
    assert.equal(row.status, 'pending', `F6 web : claim relâché, status repasse 'pending' (reçu ${row.status})`);
    assert.equal(row.claimed_by, null, 'claimed_by remis à NULL');
    // sans le trigger, le reject refonctionne et supprime la ligne
    h.db.exec(TRIGGER_DROP);
    const rs2 = await api('POST', `/api/profiles/${PROF}/memory/pending/mp5cweb01`, { action: 'reject' });
    assert.equal(rs2.status, 200, `reject normal après DROP TRIGGER → 200 (reçu ${rs2.status}: ${rs2.text})`);
    assert.equal(rs2.json.status, 'rejected');
    assert.equal(pendingRow(h, 'mp5cweb01'), null, 'ligne supprimée par le reject normal');
  } finally {
    try { h.db.exec(TRIGGER_DROP); } catch { /* ignore */ }
    try { h.close(); } catch { /* ignore */ }
  }
});

test('6 — F6 (chat /memory reject) : delete en échec (trigger RAISE) → réponse « impossible » + claim relâché (status pending) ; puis reject normal', { timeout: 90000 }, async () => {
  const h = testDb();
  try {
    insertPending(h, 'mp5cgw01');
    h.db.exec(TRIGGER_BOOM);
    const sentBefore = tg.sent.length;
    tg.push(9501, TG_CHAT, '/memory reject mp5cgw01');
    // le claim est posé (poll 1 s) puis le delete échoue → reply « impossible » + release
    assert.ok(
      await waitFor(() => tg.sent.slice(sentBefore).some((m) => /impossible/.test(String(m.text || ''))), 30000),
      'F6 chat : réponse « Refus … impossible » reçue depuis le chat (delete en échec)'
    );
    const row = pendingRow(h, 'mp5cgw01');
    assert.ok(row, 'F6 chat : la ligne est conservée');
    assert.equal(row.status, 'pending', `F6 chat : claim relâché, status repasse 'pending' (reçu ${row && row.status})`);
    assert.equal(row.claimed_by, null, 'claimed_by remis à NULL');
    // sans le trigger, /memory reject depuis le chat refonctionne
    h.db.exec(TRIGGER_DROP);
    const sentBefore2 = tg.sent.length;
    tg.push(9502, TG_CHAT, '/memory reject mp5cgw01');
    assert.ok(
      await waitFor(() => tg.sent.slice(sentBefore2).some((m) => /refusé/.test(String(m.text || ''))), 30000),
      'après DROP TRIGGER, /memory reject depuis le chat → « refusé »'
    );
    assert.equal(pendingRow(h, 'mp5cgw01'), null, 'ligne supprimée par le reject chat normal');
  } finally {
    try { h.db.exec(TRIGGER_DROP); } catch { /* ignore */ }
    try { h.close(); } catch { /* ignore */ }
  }
});
