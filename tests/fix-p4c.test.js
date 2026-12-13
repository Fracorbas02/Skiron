// tests/fix-p4c.test.js — vague 4c, tâche P4.5 (file de validation des écritures mémoire/skill,
// docs/AUDIT-2026-12-12.md §5 ligne ~322) + 1 finding LOW du relecteur verify-p3d (validation des
// curseurs par salon dans parseFile de src/features/gateway.js).
//
// P4.5 :
//   - table memory_pending (migration v3 de src/core/db.js : id, profile, kind, action, payload,
//     source, created_at, created_by) ;
//   - réglage par source settings.v9 memory.writeApproval / skills.writeApproval (défaut true pour
//     gateway/cron, false pour web), lu par le pont MCP à chaque appel ; source du run lue dans
//     state.db (table sessions, ligne VCW_RUN_SESSION : gateway → 'gateway', cron_job_id → 'cron',
//     source → sa valeur) avec env de repli (VCW_RUN_SOURCE) ;
//   - écriture vcw_memory (add|patch|remove) ou vcw_skill_write depuis une source soumise à
//     validation → PAS d'écriture disque, insertion dans memory_pending + réponse « en attente
//     d'approbation » ; web → écriture directe ;
//   - routes web (features/memory.js, wrap auth+CSRF+audit) : GET /api/profiles/:name/memory/pending
//     (payload inclus pour l'admin, audit = ids/kind/action seulement), GET /api/memory/pending
//     (tous profils), POST /api/profiles/:name/memory/pending/:id {action: approve|reject}
//     (approve applique via core/memory.js ou core/skillsmd.js puis supprime la ligne ; reject
//     supprime ; 404 si inconnu) ;
//   - commandes gateway « /memory pending|approve <id>|reject <id> » (src/features/gateway.js),
//     réservées aux approbateurs (allowlist userGate, sinon settings approvals.approvers, sinon
//     refus fail-closed) ; audit sans contenu.
// Finding LOW verify-p3d : parseFile valide chats[room].cursor comme les globaux
// (discord /^(0|\d{17,20})$/, slack /^\d+\.\d{6}$/, telegram|whatsapp /^\d+$/) → invalide = null
// (ignoré par le max de mergeChatsCursors).
//
// TESTS (9) — intégration par les VRAIS chemins : boot du vrai server.js en process fils, FAUX
// binaire vibe headless, mock de l'API Telegram local, et VRAI pont MCP (src/mcp-tools-server.js
// spawné en fils, tools/call vcw_memory / vcw_skill_write en JSON-RPC stdio) pointé sur le data/
// du serveur (state.db partagée, WAL multi-process) :
//   1. écriture vcw_memory depuis une session gateway (VCW_RUN_SESSION = session de la room,
//      source lue dans state.db) → rien sur disque, ligne memory_pending créée, réponse « pending » ;
//   2. approve via POST /api/profiles/:name/memory/pending/:id → écriture appliquée, ligne supprimée
//      (+ 404 inconnu / 400 action invalide, audit sans contenu) ;
//   3. reject → rien sur disque, ligne supprimée ;
//   4. source web → écriture directe, pas de pending (+ writeApproval {web:true} → pending) ;
//   5. « /memory pending » depuis le chat : approbateur → liste avec ids ; non-approbateur →
//      refus ; « /memory approve <id> » depuis le chat → appliquée ;
//   6. vcw_skill_write depuis gateway → pending kind=skill ; approve → SKILL.md écrite ; web →
//      directe ;
//   7. migration v2→v4 (user_version, table memory_pending, CRUD via prepare/tx) ;
//   8. curseur de salon invalide dans gateway.json → null (parseFile, test in-process) ;
//   9. GET /api/memory/pending (tous profils) + payload exposé à l'admin mais absent de l'audit.
//
// Contrat §49.1 : TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17000–17499 + retry, token
// unique à ce fichier ('P4C…'), fils tués en after()/finally. Jamais de vrai run vibe.
// Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p4c.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gatewayMod from '../src/features/gateway.js';
import { openStateDb, MIGRATIONS } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');
// token UNIQUE à ce fichier de test (suites parallèles : le check d'ownership /api/meta au boot
// ne distingue que par token)
const TOKEN = 'P4C' + 'R'.repeat(29);
const PROF = 'p4cprof';
const TG_CHAT = '515151';
const TG_USER_OK = '4242'; // approbateur (settings approvals.approvers)
const TG_USER_KO = '9999'; // non-approbateur
const M_GW = 'ENTREEP4CUNIKALPHA'; // entrée écrite depuis la source gateway (test 1)
const M_GW2 = 'ENTREEP4CREJETALPHA'; // entrée rejetée (test 3)
const M_WEB = 'ENTREEP4CWEBALPHA'; // entrée écrite depuis la source web (test 4)
const M_WEB2 = 'ENTREEP4CWEBPENDALPHA'; // entrée web passée en pending via writeApproval (test 4b)
const M_CHAT = 'ENTREEP4CCHATALPHA'; // entrée approuvée depuis le chat (test 5)
const M_SKILL = 'CORPSSKILLP4CALPHA'; // corps de la skill écrite depuis gateway (test 6)
const M_SKILL_WEB = 'WEBSKILLP4CALPHA'; // skill écrite directement depuis web (test 6b)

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
    push(updateId, chatId, text, fromId = TG_USER_OK) {
      state.updates.push({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: Number(fromId), first_name: 'Testeur' },
          chat: { id: Number(chatId), type: 'private', title: 'TG P4C' },
          text,
        },
      });
    },
    // dernier texte envoyé à la room contenant un motif
    lastSentWith(txt) {
      const hits = sent.filter((m) => String(m.text || '').includes(txt));
      return hits.length ? hits[hits.length - 1].text : null;
    },
  }));
}

/* ---------- faux binaire vibe headless (jamais de vrai run vibe) ---------- */
function writeFakeVibe(base) {
  const log = path.join(base, 'vibe-argv.log');
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      "import fs from 'node:fs';\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n` +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p4c\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      "process.stdout.write(JSON.stringify({ id: 'e1', sessionId: 'fake-sess-p4c', type: 'message', role: 'assistant', text: 'pong-p4c(' + p.slice(0, 40) + ')' }) + '\\n');\n" +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  return { bin: p, log };
}

/* ---------- boot du vrai serveur (port aléatoire 17000–17499 + retry, ownership /api/meta) ---------- */
async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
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
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 20000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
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

async function waitFor(cond, timeoutMs = 45000, step = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

/* ---------- session JSON-RPC stdio avec le VRAI pont MCP (spawn fils) ---------- */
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
        reject(new Error('timeout pont MCP P4C, réponses: ' + JSON.stringify(responses).slice(0, 600) + ' stderr: ' + errBuf.slice(0, 300)));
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
let gwSid; // session gateway de la room TG (profil p4cprof)

const memFile = () => path.join(base, 'home', 'profiles', PROF, 'memory', 'MEMORY.md');
const auditText = () => {
  try { return fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8'); } catch { return ''; }
};
const gatewayJson = () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway.json'), 'utf8'));
const settingsFile = () => path.join(base, 'data', 'settings.json');
const readMem = () => { try { return fs.readFileSync(memFile(), 'utf8'); } catch { return ''; } };
const skillFile = (name) => path.join(vibeHomeDir, '.vibe', 'skills', name, 'SKILL.md');

async function pendingList(name) {
  const r = await api('GET', `/api/profiles/${name}/memory/pending`);
  assert.equal(r.status, 200, r.text);
  return r.json.pending;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4c-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  // settings : approbateurs des commandes /memory (mécanisme approvals.approvers, P5.6)
  fs.writeFileSync(settingsFile(), JSON.stringify({ approvals: { approvers: [TG_USER_OK] } }), { mode: 0o600 });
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
    TELEGRAM_BOT_TOKEN: 'tg-token-p4c',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  };
  const booted = await bootServerRetry(base, env);
  server = booted.srv;
  srvPort = booted.port;
  api = apiFn(srvPort);
});

test.after(() => {
  try { if (server) server.kill('SIGTERM'); } catch { /* ignore */ }
  try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ }
  try { if (tg) tg.srv.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ---------- amorçage : profil + room Telegram avec profil ---------- */

test('amorçage — profil p4cprof + room Telegram mappée avec profil (commande /profile)', async () => {
  const c = await api('POST', '/api/profiles', {
    name: PROF,
    displayName: 'P4C',
    memory: '§ 2026-12-01\ncontenu initial MEMOIREP4CINIT\n',
    user: '§ 2026-12-01\nuser initial USERP4CINIT\n',
  });
  assert.equal(c.status, 201, c.text);
  assert.ok(readMem().includes('MEMOIREP4CINIT'));

  const on = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(on.status, 200, on.text);

  const map = await api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT });
  assert.equal(map.status, 201, map.text);

  // commande /profile depuis le chat (user approbateur 4242) → nouvelle session avec le profil
  tg.push(9001, TG_CHAT, `/profile ${PROF}`, TG_USER_OK);
  assert.ok(
    await waitFor(() => tg.lastSentWith(`Profil « ${PROF} » actif`) !== null),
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

/* ---------- T1 — écriture vcw_memory depuis une session gateway → pending, rien sur disque ---------- */

let pendGw; // id du pending créé depuis la source gateway

test('P4.5 T1 — vcw_memory depuis session gateway (source lue dans state.db) → memory_pending, rien sur disque, réponse « en attente »', async () => {
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_GW} contenu unique p4c gateway` } },
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /EN ATTENTE D'APPROBATION|soumise à validation/i, 'réponse explicite « en attente d\'approbation »');
  pendGw = pendingIdOf(r1.text);
  assert.ok(!readMem().includes(M_GW), 'RIEN sur disque tant que pas approuvé');
  // la file en base via la route web
  const rows = await pendingList(PROF);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, pendGw);
  assert.equal(rows[0].kind, 'memory');
  assert.equal(rows[0].action, 'add');
  assert.ok(String(rows[0].source).startsWith('gateway:telegram'), `source = ${rows[0].source}`);
  assert.ok(String(rows[0].payload).includes(M_GW), 'payload exposé à l\'admin (approuve en connaissance de cause)');
  assert.equal(rows[0].created_by, gwSid, 'created_by = VCW_RUN_SESSION');
  // audit : jamais le contenu
  assert.ok(!auditText().includes(M_GW), 'le contenu de l\'écriture n\'est JAMAIS dans l\'audit');
});

/* ---------- T2 — approve via la route POST → appliquée + ligne supprimée ---------- */

test('P4.5 T2 — POST .../pending/:id {action:approve} → écriture appliquée (disque), ligne supprimée ; 404/400', async () => {
  const ok = await api('POST', `/api/profiles/${PROF}/memory/pending/${pendGw}`, { action: 'approve' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, 'approved');
  assert.equal(ok.json.kind, 'memory');
  assert.match(ok.json.detail, /entrée ajoutée/i);
  assert.ok(readMem().includes(M_GW), 'l\'entrée est bien écrite sur disque après approbation');
  assert.equal((await pendingList(PROF)).length, 0, 'ligne memory_pending supprimée après approve');
  assert.ok(!auditText().includes(M_GW), 'audit toujours sans contenu après approve');

  const nf = await api('POST', `/api/profiles/${PROF}/memory/pending/mp-inconnu`, { action: 'approve' });
  assert.equal(nf.status, 404, nf.text);
  const bad = await api('POST', `/api/profiles/${PROF}/memory/pending/${pendGw}`, { action: 'bogus' });
  assert.equal(bad.status, 400, bad.text);
});

/* ---------- T3 — reject → rien sur disque, ligne supprimée ---------- */

let pendRej;

test('P4.5 T3 — écriture gateway puis reject → rien sur disque, ligne supprimée', async () => {
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_GW2} a rejeter p4c` } },
  ]);
  const r1 = callR(responses, 1);
  assert.match(r1.text, /EN ATTENTE/i);
  pendRej = pendingIdOf(r1.text);
  assert.ok(!readMem().includes(M_GW2));
  const rej = await api('POST', `/api/profiles/${PROF}/memory/pending/${pendRej}`, { action: 'reject' });
  assert.equal(rej.status, 200, rej.text);
  assert.equal(rej.json.status, 'rejected');
  assert.ok(!readMem().includes(M_GW2), 'reject : RIEN écrit sur disque');
  assert.equal((await pendingList(PROF)).length, 0);
});

/* ---------- T4 — source web → écriture directe ; + writeApproval {web:true} → pending ---------- */

test('P4.5 T4 — source web : écriture directe (pas de pending) ; writeApproval {web:true} → pending', async () => {
  const s = await api('POST', '/api/sessions', { profile: PROF, title: 'p4c-web' });
  assert.equal(s.status, 201, s.text);
  const sidWeb = s.json.session.id;

  // (a) défaut : web → directe
  const r1 = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: 'web',
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: sidWeb,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_WEB} ecrite en web direct` } },
  ]);
  const c1 = callR(r1.responses, 1);
  assert.equal(c1.isError, false, c1.text);
  assert.match(c1.text, /Entrée ajoutée/, 'web : écriture directe (comportement historique)');
  assert.ok(!/EN ATTENTE/i.test(c1.text), 'pas de statut pending en web par défaut');
  assert.ok(readMem().includes(M_WEB), 'écrite immédiatement sur disque');
  assert.equal((await pendingList(PROF)).length, 0, 'aucun pending créé depuis web');

  // (b) réglage par source : v9.memory.writeApproval = { web: true } → même la source web passe en file
  fs.writeFileSync(settingsFile(), JSON.stringify({ approvals: { approvers: [TG_USER_OK] }, v9: { memory: { writeApproval: { web: true } } } }), { mode: 0o600 });
  const r2 = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: 'web',
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: sidWeb,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_WEB2} web mais soumise a validation` } },
  ]);
  const c2 = callR(r2.responses, 1);
  assert.match(c2.text, /EN ATTENTE/i, 'writeApproval {web:true} → la source web passe aussi en validation');
  const pendWeb = pendingIdOf(c2.text);
  assert.ok(!readMem().includes(M_WEB2));
  const rej = await api('POST', `/api/profiles/${PROF}/memory/pending/${pendWeb}`, { action: 'reject' });
  assert.equal(rej.status, 200, rej.text);
  assert.ok(!readMem().includes(M_WEB2));
  // restore settings (approbateurs seuls, pas de v9)
  fs.writeFileSync(settingsFile(), JSON.stringify({ approvals: { approvers: [TG_USER_OK] } }), { mode: 0o600 });
});

/* ---------- T5 — commandes gateway /memory (approbateur vs non-approbateur) ---------- */

let pendChat;

test('P4.5 T5 — « /memory pending » approbateur → liste avec ids ; non-approbateur → refus ; « /memory approve <id> » → appliquée', async () => {
  // d'abord une écriture en attente (source gateway)
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: `§ 2026-12-12\n${M_CHAT} approuvee depuis le chat` } },
  ]);
  pendChat = pendingIdOf(callR(responses, 1).text);
  assert.ok(!readMem().includes(M_CHAT));

  // (a) approbateur (4242, dans approvals.approvers) → la liste avec l'id, SANS payload
  tg.push(9101, TG_CHAT, '/memory pending', TG_USER_OK);
  assert.ok(
    await waitFor(() => {
      const t = tg.lastSentWith(pendChat);
      return t !== null && t.includes('kind=memory') && t.includes('action=add');
    }),
    '« /memory pending » de l\'approbateur → liste avec id/kind/action'
  );
  const liste = tg.lastSentWith(pendChat);
  assert.ok(!liste.includes(M_CHAT), 'la liste chat ne contient JAMAIS le payload (audit/contenu)');

  // (b) non-approbateur (9999) → refus explicite
  tg.push(9102, TG_CHAT, '/memory pending', TG_USER_KO);
  assert.ok(
    await waitFor(() => tg.lastSentWith('réservée aux approbateurs') !== null),
    '« /memory pending » du non-approbateur → refus'
  );
  assert.ok(!readMem().includes(M_CHAT), 'toujours rien sur disque');

  // (c) approbation depuis le chat
  tg.push(9103, TG_CHAT, `/memory approve ${pendChat}`, TG_USER_OK);
  assert.ok(
    await waitFor(() => tg.lastSentWith(`${pendChat} approuvé`) !== null || tg.lastSentWith('approuvé') !== null),
    '« /memory approve <id> » → réponse d\'approbation'
  );
  assert.ok(readMem().includes(M_CHAT), 'approbation depuis le chat : entrée écrite sur disque');
  assert.equal((await pendingList(PROF)).length, 0, 'ligne supprimée après approbation chat');
  assert.ok(!auditText().includes(M_CHAT), 'audit sans contenu (approbation chat)');

  // (d) reject depuis le chat d'un pending inconnu → message d'erreur propre
  tg.push(9104, TG_CHAT, '/memory reject mp-inconnu', TG_USER_OK);
  assert.ok(await waitFor(() => tg.lastSentWith('introuvable') !== null), 'pending inconnu → « introuvable »');
});

/* ---------- T6 — vcw_skill_write : gateway → pending skill, approve applique ; web → direct ---------- */

let pendSkill;

test('P4.5 T6 — vcw_skill_write depuis gateway → pending kind=skill (rien sur disque) ; approve → SKILL.md écrite ; web → directe', async () => {
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_skill_write', arguments: { name: 'p4cskill', description: 'skill p4c test', content: `# Skill p4c\n\n${M_SKILL} corps unique\n` } },
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /EN ATTENTE/i, 'skill depuis gateway → en attente de validation (plus de refus sec F6)');
  pendSkill = pendingIdOf(r1.text);
  assert.ok(!fs.existsSync(skillFile('p4cskill')), 'SKILL.md PAS écrite tant que pas approuvée');
  const rows = await pendingList(PROF);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'skill');
  assert.equal(rows[0].action, 'write_skill');
  assert.ok(String(rows[0].payload).includes(M_SKILL));

  const ok = await api('POST', `/api/profiles/${PROF}/memory/pending/${pendSkill}`, { action: 'approve' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, 'approved');
  const sk = fs.readFileSync(skillFile('p4cskill'), 'utf8');
  assert.ok(sk.includes(M_SKILL), 'SKILL.md écrite après approbation');
  assert.match(sk, /name: p4cskill/, 'frontmatter présent');
  assert.equal((await pendingList(PROF)).length, 0);

  // web → écriture directe immédiate
  const s = await api('POST', '/api/sessions', { profile: PROF, title: 'p4c-web2' });
  const sidWeb2 = s.json.session.id;
  const r2 = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: 'web',
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: sidWeb2,
  }, [
    { id: 1, name: 'vcw_skill_write', arguments: { name: 'p4cskillweb', description: 'd', content: `${M_SKILL_WEB}\n` } },
  ]);
  const c2 = callR(r2.responses, 1);
  assert.equal(c2.isError, false, c2.text);
  assert.match(c2.text, /Skill « p4cskillweb » écrite/, 'web : skill écrite directement');
  assert.ok(fs.existsSync(skillFile('p4cskillweb')));
  assert.ok(fs.readFileSync(skillFile('p4cskillweb'), 'utf8').includes(M_SKILL_WEB));
});

/* ---------- T9 — route générique tous profils ---------- */

test('P4.5 T9 — GET /api/memory/pending (tous profils, admin) reflète la file', async () => {
  // recrée un pending pour avoir une ligne
  const { responses } = await mcpCall(base, vibeHomeDir, {
    VCW_RUN_SOURCE: `gateway:telegram:${TG_CHAT}`,
    VCW_RUN_PROFILE: PROF,
    VCW_RUN_SESSION: gwSid,
  }, [
    { id: 1, name: 'vcw_memory', arguments: { profile: PROF, action: 'add', text: '§ 2026-12-12\nENTREEP4CGENALPHA pour la route generique' } },
  ]);
  const pid = pendingIdOf(callR(responses, 1).text);
  const g = await api('GET', '/api/memory/pending');
  assert.equal(g.status, 200, g.text);
  assert.ok(Array.isArray(g.json.pending) && g.json.pending.some((x) => x.id === pid), 'la route générique liste le pending');
  assert.equal(g.json.pending.find((x) => x.id === pid).profile, PROF);
  // cleanup : reject
  const rej = await api('POST', `/api/profiles/${PROF}/memory/pending/${pid}`, { action: 'reject' });
  assert.equal(rej.status, 200, rej.text);
});

/* ==================== T7 — migration v2→v4 (unitaire) ==================== */

test('P4.5 T7 — migration v2→v5 : user_version 5 + table memory_pending (CRUD via prepare/tx)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4c-mig-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  // construit une base v2 à la main : applique MIGRATIONS[0] (v1) et MIGRATIONS[1] (v2), pose user_version=2
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(path.join(dir, 'state.db'));
  MIGRATIONS[0](raw);
  raw.exec('PRAGMA user_version = 1');
  MIGRATIONS[1](raw);
  raw.exec('PRAGMA user_version = 2');
  raw.close();

  const h = openStateDb(dir); // applique les migrations v3 + v4 + v5 dans une tx
  try {
    assert.equal(h.userVersion, MIGRATIONS.length, 'user_version monté à la dernière version');
    const tbl = h.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_pending'").get();
    assert.ok(tbl && tbl.name === 'memory_pending', 'table memory_pending créée');
    // CRUD via les helpers prepare/tx réutilisés
    h.tx((tx) => {
      tx.prepare('INSERT INTO memory_pending (id, profile, kind, action, payload, source, created_at, created_by) VALUES (?,?,?,?,?,?,?,?)')
        .run('mp-t1', PROF, 'memory', 'add', JSON.stringify({ text: 'x' }), 'gateway:telegram:1', '2026-12-12T00:00:00.000Z', 'sess1');
    });
    const row = h.prepare('SELECT * FROM memory_pending WHERE id = ?').get('mp-t1');
    assert.equal(row.profile, PROF);
    assert.equal(row.kind, 'memory');
    assert.equal(row.action, 'add');
    assert.equal(JSON.parse(row.payload).text, 'x');
    assert.equal(row.source, 'gateway:telegram:1');
    assert.equal(row.created_by, 'sess1');
    const n = h.tx((tx) => Number(tx.prepare('DELETE FROM memory_pending WHERE id = ?').run('mp-t1').changes));
    assert.equal(n, 1);
    assert.equal(h.prepare('SELECT COUNT(*) AS c FROM memory_pending').get().c, 0);
  } finally {
    h.close();
  }

  // base neuve → directement v5
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4c-mig2-'));
  t.after(() => { try { fs.rmSync(dir2, { recursive: true, force: true }); } catch { /* ignore */ } });
  const h2 = openStateDb(dir2);
  try {
    assert.equal(h2.userVersion, MIGRATIONS.length, 'base neuve : dernière version directement');
    assert.ok(h2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_pending'").get());
  } finally {
    h2.close();
  }
});

/* ==================== T8 — parseFile : curseur de salon invalide → null (in-process) ==================== */

test('p4c T8 (finding LOW verify-p3d) — parseFile valide chats[room].cursor par plateforme : invalide → null', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4c-cur-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const savedEnv = { ...process.env };
  for (const k of ['TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']) delete process.env[k];
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '3600'; // pas de poller in-process
  process.env.VIBECODEWEB_PAIRING = '0';
  try {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    const gwFile = path.join(dir, 'data', 'gateway.json');
    const prFile = path.join(dir, 'data', 'pairing.json');
    fs.writeFileSync(gwFile, JSON.stringify({
      telegram: { enabled: false, initialized: true, lastUpdateId: 50, lastMessageId: null, lastTs: null, chats: { '123': { sessionId: 's1', cursor: '42' }, '999': { sessionId: 's1', cursor: 'abc!!' } } },
      discord: { enabled: false, initialized: true, lastUpdateId: null, lastMessageId: '900', lastTs: null, chats: { '888': { sessionId: 's1', cursor: '123456789012345678' }, '889': { sessionId: 's1', cursor: '123' } } },
      slack: { enabled: false, initialized: true, lastUpdateId: null, lastMessageId: null, lastTs: '200.000002', chats: { C111: { sessionId: 's1', cursor: '200.000002' }, C222: { sessionId: 's1', cursor: 'abc' } } },
      whatsapp: { enabled: false, initialized: true, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: { '336': { sessionId: 's1', cursor: '33612345678' }, '337': { sessionId: 's1', cursor: 'x' } } },
    }), { mode: 0o600 });
    fs.writeFileSync(prFile, JSON.stringify({ migrated: true, config: { allowAllUsers: false, pairingRequired: false, dmOnly: false }, pending: {}, approved: {} }), { mode: 0o600 });

    const routes = { get: {}, post: {}, put: {}, patch: {}, delete: {} };
    const mkRes = () => ({ status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = b; } });
    const mock = {
      app: {
        get: (p, h) => { routes.get[p] = h; },
        post: (p, h) => { routes.post[p] = h; },
        put: (p, h) => { routes.put[p] = h; },
        patch: (p, h) => { routes.patch[p] = h; },
        delete: (p, h) => { routes.delete[p] = h; },
      },
      config: {
        homeDir: path.join(dir, 'home'),
        dataDir: path.join(dir, 'data'),
        allowedDirs: [path.join(dir, 'home')],
        defaultModel: 'm',
        defaultAgent: '',
        defaultApproval: 'smart-approve',
      },
      store: {
        getSettings: () => ({}),
        getSession: (id) => (id === 's1' ? { id } : null),
        insertSession() {},
        saveSession() {},
      },
      logger: { info() {}, warn() {}, error() {}, audit() {} },
      vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => null, stopSession: () => false },
      auth: { authenticate: () => true },
    };
    gatewayMod.register(mock);

    // déclenche un persist() via la vraie route (mapping d'une nouvelle room) → le disque
    // reçoit l'état parsé+validé par parseFile
    const res = mkRes();
    await routes.post['/api/gateway/:platform/chats']({
      req: { headers: { 'x-requested-with': 'vibecodeweb' } },
      res,
      params: { platform: 'telegram' },
      query: {},
      body: { chatId: '777' },
      ip: '127.0.0.1',
    });
    assert.equal(res.status, 201, `mapping 777 créé (reçu ${res.status}: ${res.body})`);

    const gw = JSON.parse(fs.readFileSync(gwFile, 'utf8'));
    // valides conservés
    assert.equal(gw.telegram.chats['123'].cursor, '42', 'telegram ^\\d+$ : 42 conservé');
    assert.equal(gw.discord.chats['888'].cursor, '123456789012345678', 'discord snowflake 18 chiffres conservé');
    assert.equal(gw.slack.chats.C111.cursor, '200.000002', 'slack ^\\d+\\.\\d{6}$ conservé');
    assert.equal(gw.whatsapp.chats['336'].cursor, '33612345678', 'whatsapp ^\\d+$ conservé');
    // invalides → null (ignorés ensuite par le max de mergeChatsCursors)
    assert.equal(gw.telegram.chats['999'].cursor, null, 'telegram « abc!! » → null');
    assert.equal(gw.discord.chats['889'].cursor, null, 'discord « 123 » (pas 17-20 chiffres) → null');
    assert.equal(gw.slack.chats.C222.cursor, null, 'slack « abc » → null');
    assert.equal(gw.whatsapp.chats['337'].cursor, null, 'whatsapp « x » → null');
    assert.ok(gw.telegram.chats['777'].sessionId, 'nouvelle room mappée (persist OK)');
  } finally {
    process.env = savedEnv;
  }
});
