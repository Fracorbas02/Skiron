// tests/fix-S2.test.js — correctif F2 (faille S2, critique) : dans le pont ACP, une demande
// `session/request_permission` SANS approbateur humain est REFUSÉE (« cancelled »), quelle
// que soit la policy — seule la policy explicitement « auto-approve » accepte automatiquement
// (« selected » / allow_once). À chaque refus, une entrée « permission_denied » est persistée
// dans le transcript de la session et diffusée en SSE (visible dans l'UI).
//
// Durcissement F2b (suite au rapport du relecteur verify-S2 — anti-bypass) :
//   1. en auto-approve, « selected » n'est émis QUE si l'option choisie a un optionId valide
//      (string non vide) — options sans allow_once / options[0] sans optionId / optionId vide ou
//      non-string / options vides → « cancelled » + permission_denied (jamais selected sans optionId) ;
//   2. id des entrées permission_denied stable et unique par run (« acp-perm-<runId>-<compteur> »,
//      toolCallId repris seulement s'il est string, nettoyé et tronqué) → plus de collision quand
//      toolCallId manque, se répète ou est non-string : N demandes dans le même run → N entrées distinctes ;
//   3. fallback de policy whitelisté (APPROVAL_POLICIES) : une valeur inconnue retombe sur le
//      défaut sûr « smart-approve », jamais sur « auto-approve ».
//
// Durcissement F2c (faille S2c, critique — relecture de 9908e58) : le sens ACP est dans `kind`,
// que le fils contrôle via params.options. « selected » n'est émis QUE sur une option strictement
// cohérente — optionId === 'allow_once' ET (kind === undefined OU kind === 'allow_once') — et alors
// TOUJOURS avec le littéral optionId:'allow_once' (jamais un optionId relayé venu du fils).
// {optionId:'allow_once', kind:'allow_always'} / {…, kind:'reject_once'} / {optionId:'allow_always',
// kind:'allow_once'} / {optionId:'YES', kind:'allow_once'} → « cancelled » + permission_denied.
//
// Méthode : vrai serveur booté en process fils (VIBECODEWEB_VIBE_MODE=acp) + faux binaires
// `vibe` (getVersion) et `vibe-acp` (stub JSON-RPC stdio qui émet session/request_permission
// à chaque session/prompt — le scénario est lu dans le texte du prompt via « scenario:<nom> » —
// et loggue la réponse du pont). Sessions créées via POST /api/sessions
// (vrai chemin de code), message via POST /api/sessions/:id/messages. Aucun vrai run vibe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStateDb } from '../src/core/db.js'; // P2.6 — state.db = source unique : on lit la persistance via la db
import { createStore } from '../src/core/store.js'; // P2.6 — store adossé à state.db (getEntries)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Token ALÉATOIRE par process de test (32 hex) : la sonde d'ownership /api/meta (Bearer) ne
// répond 200 que sur le serveur qui porte CE token. Un autre serveur squattant le port tiré
// (même suite relancée en parallèle dans 17000-17499, ou le serveur principal de ce fichier)
// répond 401 → jamais de fausse propriété, le retry change simplement de port.
// (≥16 car. et ≥8 car. distincts : conforme à config §5.1, aucun warning de prévisibilité)
const TOKEN = crypto.randomBytes(16).toString('hex');

/* ---------- environnement de test (répertoire temporaire, jamais les données réelles) ---------- */

function makeEnv(base, extra = {}, token = TOKEN) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: token,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

// Faux binaire vibe-acp : --version OK ; sinon boucle readline JSON-RPC. À chaque
// session/prompt, il émet une ou plusieurs requêtes session/request_permission (le scénario
// est lu dans le texte du prompt via « scenario:<nom> »), loggue chaque réponse du pont
// (outcome) puis répond au prompt (stopReason end_turn) une fois toutes les demandes traitées.
function writeAcpStub(base, logFile) {
  const stub = path.join(base, 'fake-vibe-acp');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-stub 1.0\\n"); process.exit(0); }\n' +
      'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };\n' +
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'const promptText = new Map(); // id requête session/prompt -> texte du prompt\n' +
      'const promptOf = new Map();   // id requête permission (>= 9000) -> id requête prompt\n' +
      'const remaining = new Map();  // id requête prompt -> nb de permissions restant à répondre\n' +
      'const OPT_ALLOW = { optionId: "allow_once", kind: "allow_once", label: "Autoriser une fois" };\n' +
      'const OPT_REJECT = { optionId: "reject_once", kind: "reject_once", label: "Refuser" };\n' +
      'function permsFor(scenario, promptId) {\n' +
      '  const base = 9000 + promptId;\n' +
      '  const tc = (id, title) => ({ toolCallId: id, title: title });\n' +
      '  const std = { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [OPT_ALLOW, OPT_REJECT] };\n' +
      '  switch (scenario) {\n' +
      '    case "no-allow": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [OPT_REJECT] } }];\n' +
      '    case "no-optionid": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ kind: "allow_once", label: "Autoriser une fois" }] } }];\n' +
      '    case "empty-optionid": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: "", kind: "allow_once", label: "Autoriser" }] } }];\n' +
      '    case "num-optionid": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: 42, kind: "allow_once", label: "Autoriser" }] } }];\n' +
      '    case "empty-options": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [] } }];\n' +
      // S2c — kind contradictoire / optionId incohérent (le fils contrôle params.options)
      '    case "kind-always": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: "allow_once", kind: "allow_always", label: "Toujours autoriser" }] } }];\n' +
      '    case "kind-reject": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: "allow_once", kind: "reject_once", label: "Refuser" }] } }];\n' +
      '    case "id-always": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: "allow_always", kind: "allow_once", label: "Autoriser une fois" }] } }];\n' +
      '    case "yes-kind": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: "YES", kind: "allow_once", label: "Autoriser" }] } }];\n' +
      // S2c — cas nominal alternatif : optionId allow_once SANS kind (kind === undefined) → cohérent
      '    case "kind-undef": return [{ id: base, params: { toolCall: tc("tc-" + promptId, "exec: rm -rf /tmp/cible"), options: [{ optionId: "allow_once", label: "Autoriser une fois" }] } }];\n' +
      '    case "multi": return [\n' +
      '      { id: base,     params: { options: [OPT_ALLOW, OPT_REJECT] } },\n' +
      '      { id: base + 1, params: { options: [OPT_ALLOW, OPT_REJECT] } },\n' +
      '      { id: base + 2, params: { toolCall: tc("tc-same", "exec: a"), options: [OPT_ALLOW, OPT_REJECT] } },\n' +
      '      { id: base + 3, params: { toolCall: tc("tc-same", "exec: b"), options: [OPT_ALLOW, OPT_REJECT] } },\n' +
      '      { id: base + 4, params: { toolCall: { toolCallId: 12345, title: "exec: c" }, options: [OPT_ALLOW, OPT_REJECT] } }\n' +
      '    ];\n' +
      '    default: return [{ id: base, params: std }];\n' +
      '  }\n' +
      '}\n' +
      'rl.on("line", (line) => {\n' +
      '  let msg; try { msg = JSON.parse(line); } catch { return; }\n' +
      '  if (msg.id !== undefined && msg.id >= 9000 && (msg.result !== undefined || msg.error !== undefined)) {\n' +
      '    // réponse du pont à UNE de nos session/request_permission → log + clôture du prompt quand tout est répondu\n' +
      '    const pid = promptOf.get(msg.id);\n' +
      '    log({ permissionReply: msg.result !== undefined ? msg.result : { error: msg.error }, prompt: promptText.get(pid) || null, seq: msg.id });\n' +
      '    const left = (remaining.get(pid) || 1) - 1;\n' +
      '    remaining.set(pid, left);\n' +
      '    if (left <= 0) send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });\n' +
      '    return;\n' +
      '  }\n' +
      '  if (msg.id === undefined) return; // notification du pont (session/cancel…) : ignorée\n' +
      '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });\n' +
      '  switch (msg.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1, agentCapabilities: {}, serverInfo: { name: "stub" } }); break;\n' +
      '    case "session/new": reply({ sessionId: "acp-sess-s2" }); break;\n' +
      '    case "session/load": case "session/resume": case "session/close": reply({}); break;\n' +
      '    case "session/set_mode": log({ setMode: msg.params.modeId }); reply({}); break;\n' +
      '    case "session/set_config_option": reply({}); break;\n' +
      '    case "session/prompt": {\n' +
      '      const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";\n' +
      '      const m = /scenario:([a-z0-9-]+)/.exec(text);\n' +
      '      const scenario = m ? m[1] : "default";\n' +
      '      log({ prompt: text });\n' +
      '      promptText.set(msg.id, text);\n' +
      '      const perms = permsFor(scenario, msg.id);\n' +
      '      remaining.set(msg.id, perms.length);\n' +
      '      for (const p of perms) { promptOf.set(p.id, msg.id); send({ jsonrpc: "2.0", id: p.id, method: "session/request_permission", params: p.params }); }\n' +
      '      break;\n' +
      '    }\n' +
      '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });\n' +
      '  }\n' +
      '});\n',
    { mode: 0o755 }
  );
  return stub;
}

// Faux binaire vibe (getVersion du pont headless, appelé même en mode acp)
function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

/* ---------- boot du vrai serveur (port aléatoire 17000-17499 + retry, contrat §49.1) ---------- */

async function bootServer(base, port, extraEnv, token = TOKEN) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }, token),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ', port ' + port + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // ownership : /api/meta avec NOTRE token (unique à ce serveur) ne répond 200 que sur
        // NOTRE serveur — un squatter du port (autre process, donc autre token) répond 401
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${token}` } });
        if (m.status === 200 && srv.exitCode === null) return { srv, port };
      }
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 30000) {
      // timeout de boot généreux (charge) : on tue le fils avant de réessayer un autre port
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port + ' (timeout 30 s)');
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

// Arrêt propre d'un serveur fils : SIGTERM, attente de la SORTIE RÉELLE, puis SIGKILL si besoin.
async function killServer(srv) {
  if (!srv) return;
  if (srv.exitCode === null) {
    try { srv.kill('SIGTERM'); } catch { /* ignore */ }
    for (let i = 0; i < 100 && srv.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
    if (srv.exitCode === null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
  await new Promise((resolve) => {
    if (srv.exitCode !== null) return resolve();
    const t = setTimeout(resolve, 5000);
    srv.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function bootServerRetry(base, extraEnv, token = TOKEN, { avoid = [], attempts = 8 } = {}) {
  let lastErr = null;
  const taken = new Set(avoid); // ex. ne jamais re-tirer le port du serveur principal
  for (let i = 0; i < attempts; i++) {
    let port = 17000 + Math.floor(Math.random() * 500); // plage 17000-17499 (contrat §49.1)
    while (taken.has(port)) port = 17000 + Math.floor(Math.random() * 500);
    taken.add(port);
    try {
      return await bootServer(base, port, extraEnv, token);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port, token = TOKEN) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

// Ouvre le stream SSE de la session et accumule le texte brut (hello + events + heartbeats)
async function openSse(port, sid, token = TOKEN) {
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/stream`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  assert.equal(res.status, 200, 'stream SSE ouvert');
  let text = '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
      }
    } catch { /* abort */ }
  })();
  return {
    text: () => text,
    async close() { try { ctrl.abort(); } catch { /* ignore */ } await pump.catch(() => {}); },
  };
}

/* ---------- mise en place : un serveur ACP + stubs ---------- */

let base;
let home;
let dataDir;
let stubLog;
let server;
let PORT;
let api;

test.before(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fix-S2-')));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  home = fs.realpathSync(path.join(base, 'home'));
  dataDir = path.join(base, 'data');
  stubLog = path.join(base, 'acp-stub.log');
  const acpStub = writeAcpStub(base, stubLog);
  const vibeStub = writeVibeStub(base);
  const booted = await bootServerRetry(base, {
    VIBECODEWEB_VIBE_BIN: vibeStub,
    VIBECODEWEB_VIBE_MODE: 'acp',
    VIBECODEWEB_VIBE_ACP_BIN: acpStub,
    VIBECODEWEB_STUB_LOG: stubLog,
  });
  server = booted.srv;
  PORT = booted.port;
  api = apiFn(PORT);
});

test.after(async () => {
  await killServer(server); // cleanup process fils : arrêt réel avant suppression du répertoire tmp
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ---------- helper : crée une session (vrai chemin), envoie un message, attend la fin du run ---------- */

// makeRunner(port, api2, logFile, opts) -> runOnce(approvalPolicy, text) :
// le scénario du stub est lu DANS le texte du message (« … scenario:<nom> »).
// Renvoie { sid, runId, session, permReplies (toutes), permReply (dernière), sseText }.
function makeRunner(port, api2, logFile, { workdir, expectedDefaultPolicy = 'smart-approve', token = TOKEN } = {}) {
  return async function runOnce(approvalPolicy, text) {
    const body = { workdir };
    if (approvalPolicy !== undefined) body.approvalPolicy = approvalPolicy;
    const created = await api2('POST', '/api/sessions', body);
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session.id;
    // policy fournie → stockée telle quelle (whitelistée par le serveur). Non fournie →
    // stockée = défaut du serveur (comportement historique) OU null (N3 : résolue au run
    // via resolveRunOptions) : dans les deux cas c'est le RUN qui applique le fallback sûr.
    const stored = created.json.session.approvalPolicy;
    if (approvalPolicy !== undefined) {
      assert.equal(stored, approvalPolicy, 'policy stockée sur la session');
    } else {
      assert.ok(
        stored === expectedDefaultPolicy || stored === null,
        `policy non fournie → défaut (${expectedDefaultPolicy}) ou null (résolue au run), jamais une valeur non whitelistée : ${JSON.stringify(stored)}`
      );
    }

    // SSE ouvert AVANT le message pour capter l'entrée permission_denied diffusée
    const sse = await openSse(port, sid, token);
    const send = await api2('POST', `/api/sessions/${sid}/messages`, { text });
    assert.equal(send.status, 202, send.text);
    assert.ok(send.json.runId, 'runId retourné');

    const deadline = Date.now() + 45000; // timeout généreux (charge) : le run ACP doit se terminer
    let session = null;
    for (;;) {
      // P5.6 — le serveur booté installe le registre d'approbations : une demande de
      // permission part en attente interactive (SSE 'permission-request' + GET approvals).
      // On décide 'cancelled' via la route POST /approvals/:id (web authentifié = approbateur),
      // exactement comme le ferait l'UI. Les scénarios auto-approve + option cohérente
      // restent sur le chemin F2 (selected immédiat, aucune demande enregistrée).
      const l = await api2('GET', `/api/sessions/${sid}/approvals`);
      if (l.status === 200) {
        for (const a of (l.json && l.json.approvals) || []) {
          const d = await api2('POST', `/api/sessions/${sid}/approvals/${a.id}`, { decision: 'cancelled' });
          assert.ok(d.status === 200 || d.status === 409, `décision acceptée (200) ou déjà décidée (409) : ${d.status} ${d.text}`);
        }
      }
      const r = await api2('GET', `/api/sessions/${sid}`);
      assert.equal(r.status, 200, r.text);
      session = r.json.session;
      if (session.activeRunId === null) break;
      if (Date.now() > deadline) throw new Error('run ACP non terminé (timeout 45 s)');
      await new Promise((r) => setTimeout(r, 120));
    }
    await sse.close();

    // réponses du pont aux demandes de permission (stub log, rattachées au prompt)
    const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const replies = lines.filter((l) => l.permissionReply && l.prompt === text).map((l) => l.permissionReply);
    assert.ok(replies.length > 0, `réponse(s) permission reçue(s) par le stub pour le prompt « ${text} »`);
    return { sid, runId: send.json.runId, session, permReplies: replies, permReply: replies[replies.length - 1], sseText: sse.text() };
  };
}

// runner du serveur principal (défini comme fonction pour lire PORT/api/stubLog au moment de l'appel)
function runSession(approvalPolicy, text) {
  return makeRunner(PORT, api, stubLog, { workdir: home })(approvalPolicy, text);
}

function deniedEntries(session) {
  return (session.entries || []).filter((e) => e && e.type === 'effect' && e.detail && e.detail.kind === 'permission_denied');
}

// P2.6 — la persistance des sessions/entrées est dans data/state.db (SQLite WAL, source
// unique) : on lit les entrées persistées en ouvrant state.db du data dir de test via
// src/core/db.js + un store adossé à cette db. JAMAIS readFileSync(sessions.json),
// qui n'est plus écrit depuis P2.5. (Connexion concurrente au serveur : WAL + busy_timeout.)
function readDbEntries(dir, sid) {
  const db = openStateDb(dir);
  try {
    const st = createStore(dir, { db });
    return st.getEntries(sid);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/* ---------- tests ---------- */

test('F2 — smart-approve (défaut) : request_permission → cancelled + entrée permission_denied persistée et diffusée en SSE', async () => {
  const text = 'msg-f2-smart-approve';
  const { sid, session, permReply, sseText } = await runSession('smart-approve', text);

  // 1. le pont répond « cancelled » à la demande de permission
  assert.deepEqual(permReply, { outcome: { outcome: 'cancelled' } });

  // 2. entrée permission_denied dans le transcript (persistée, lue via l'API)
  const denied = deniedEntries(session);
  assert.equal(denied.length, 1, 'une entrée permission_denied dans le transcript');
  assert.equal(denied[0].detail.policy, 'smart-approve');
  assert.ok(/rm -rf/.test(denied[0].detail.message || ''), 'le message rappelle l\'outil refusé');
  assert.equal(denied[0].state.status, 'error');

  // 3. persistée en base (state.db du data dir de test, source unique depuis P2.5/P2.6)
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions.json')), 'aucun sessions.json écrit (state.db = source unique)');
  const dbEntries = readDbEntries(dataDir, sid);
  assert.ok(
    dbEntries.some((e) => e && e.type === 'effect' && e.detail && e.detail.kind === 'permission_denied'),
    'permission_denied persisté dans state.db'
  );

  // 4. diffusée en SSE (visible dans l'UI)
  assert.ok(sseText.includes('permission_denied'), 'permission_denied présent dans le flux SSE');
});

test('F2 — policy par défaut (non fournie → smart-approve) : refusée aussi', async () => {
  const text = 'msg-f2-default';
  const { session, permReply } = await runSession(undefined, text);
  assert.deepEqual(permReply, { outcome: { outcome: 'cancelled' } });
  assert.equal(deniedEntries(session).length, 1);
});

test('F2 — auto-approve : seule policy qui accepte automatiquement (selected / allow_once), pas d\'entrée permission_denied', async () => {
  const text = 'msg-f2-auto-approve';
  const { session, permReply } = await runSession('auto-approve', text);
  assert.deepEqual(permReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  assert.equal(deniedEntries(session).length, 0, 'aucune entrée permission_denied en auto-approve');
});

test('F2 — ask : refuse tout (comportement conservé) → cancelled + permission_denied', async () => {
  const text = 'msg-f2-ask';
  const { session, permReply } = await runSession('ask', text);
  assert.deepEqual(permReply, { outcome: { outcome: 'cancelled' } });
  assert.equal(deniedEntries(session).length, 1);
  assert.equal(deniedEntries(session)[0].detail.policy, 'ask');
});

test('F2 — accept-edits (ni ask ni auto-approve) : refusée par défaut', async () => {
  const text = 'msg-f2-accept-edits';
  const { session, permReply } = await runSession('accept-edits', text);
  assert.deepEqual(permReply, { outcome: { outcome: 'cancelled' } });
  assert.equal(deniedEntries(session).length, 1);
  assert.equal(deniedEntries(session)[0].detail.policy, 'accept-edits');
});

/* ---------- tests F2b — durcissement anti-bypass (rapport verify-S2) ---------- */

// Aucune réponse « selected » — a fortiori jamais de selected sans optionId valide
function assertAllCancelled(replies) {
  assert.ok(replies.length > 0, 'au moins une réponse permission');
  for (const r of replies) {
    assert.deepEqual(r, { outcome: { outcome: 'cancelled' } }, 'jamais de « selected » : ' + JSON.stringify(r));
  }
}

test('F2b — auto-approve : options sans allow_once / options[0] sans optionId / optionId vide ou non-string / options vides → cancelled + permission_denied, JAMAIS selected', async () => {
  // chaque scénario du stub fabrique des options dégénérées ; en auto-approve le pont doit
  // refuser (cancelled + entrée permission_denied) car aucune option choisie n'a d'optionId valide
  const scenarios = ['no-allow', 'no-optionid', 'empty-optionid', 'num-optionid', 'empty-options'];
  for (const sc of scenarios) {
    const text = `msg-f2b-${sc} scenario:${sc}`;
    const { session, permReplies } = await runSession('auto-approve', text);
    assertAllCancelled(permReplies);
    const denied = deniedEntries(session);
    assert.equal(denied.length, 1, `une entrée permission_denied persistée (scénario ${sc})`);
    assert.equal(denied[0].detail.policy, 'auto-approve', `policy rappelée dans l'entrée (scénario ${sc})`);
    // l'entrée a bien un id (unique) et le refus est aussi présent dans le flux SSE
    assert.ok(typeof denied[0].id === 'string' && denied[0].id.startsWith('acp-perm-'), `id d'entrée valide (scénario ${sc})`);
  }
});

test('F2b — auto-approve + allow_once avec optionId valide → selected AVEC optionId (comportement nominal conservé)', async () => {
  const text = 'msg-f2b-auto-ok scenario:default';
  const { session, permReply } = await runSession('auto-approve', text);
  assert.deepEqual(permReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  assert.equal(deniedEntries(session).length, 0);
});

test('F2b — plusieurs request_permission dans le même run (sans toolCall ×2, toolCallId répété ×2, toolCallId non-string ×1) → 5 entrées permission_denied DISTINCTES, ids uniques, aucun écrasement', async () => {
  const text = 'msg-f2b-multi scenario:multi';
  const { sid, session, permReplies, runId, sseText } = await runSession(undefined, text); // smart-approve (défaut)
  assert.equal(permReplies.length, 5, 'les 5 demandes de permission ont reçu une réponse');
  assertAllCancelled(permReplies);
  const denied = deniedEntries(session);
  assert.equal(denied.length, 5, '5 entrées permission_denied persistées (l\'ancien id dérivé du toolCallId écrasait tout)');
  const ids = denied.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'ids tous uniques (pas de collision)');
  for (const id of ids) {
    assert.ok(id.startsWith('acp-perm-' + runId + '-'), 'id = « acp-perm-<runId>-<compteur> » (+ toolCallId nettoyé si string) : ' + id);
  }
  // persistées en base (state.db) avec des ids distincts
  const dbEntries = readDbEntries(dataDir, sid);
  const dbIds = new Set(dbEntries.map((e) => e && e.id));
  for (const id of ids) assert.ok(dbIds.has(id), 'id persisté dans state.db : ' + id);
  // chaque refus diffusé en SSE
  const sseCount = (sseText.match(/permission_denied/g) || []).length;
  assert.ok(sseCount >= denied.length, 'chaque entrée permission_denied présente dans le flux SSE');
});

test('F2b — fallback de policy : valeur INCONNUE (ex. VIBECODEWEB_DEFAULT_APPROVAL hors whitelist, stockée brute dans la session) → défaut sûr « smart-approve », jamais « auto-approve »', async () => {
  // second serveur avec une policy par défaut inconnue : la session la stocke telle quelle (cas de fallback)
  const base2 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fix-S2b-')));
  fs.mkdirSync(path.join(base2, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base2, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base2, 'data'), { recursive: true });
  const home2 = fs.realpathSync(path.join(base2, 'home'));
  const stubLog2 = path.join(base2, 'acp-stub.log');
  const acpStub2 = writeAcpStub(base2, stubLog2);
  const vibeStub2 = writeVibeStub(base2);
  // Token UNIQUE à ce second serveur : la sonde d'ownership /api/meta ne répond 200 qu'à LUI,
  // même si le port tiré au hasard dans 17000-17499 est squatté par le serveur principal
  // (même process, même plage) ou par une suite parallèle — un squatter répond 401 à notre
  // token et le retry choisit un autre port. Le port du serveur principal est exclu d'emblée.
  const token2 = crypto.randomBytes(16).toString('hex');
  const booted = await bootServerRetry(base2, {
    VIBECODEWEB_VIBE_BIN: vibeStub2,
    VIBECODEWEB_VIBE_MODE: 'acp',
    VIBECODEWEB_VIBE_ACP_BIN: acpStub2,
    VIBECODEWEB_STUB_LOG: stubLog2,
    VIBECODEWEB_DEFAULT_APPROVAL: 'auto-approve-pirate', // INCONNUE (hors APPROVAL_POLICIES)
  }, token2, { avoid: [PORT] });
  try {
    const api2 = apiFn(booted.port, token2);
    const run2 = (approvalPolicy, text) =>
      makeRunner(booted.port, api2, stubLog2, { workdir: home2, expectedDefaultPolicy: 'auto-approve-pirate', token: token2 })(approvalPolicy, text);
    const text = 'msg-f2b-fallback-inconnu';
    const { session, permReplies } = await run2(undefined, text);
    // la valeur inconnue provient du défaut env : stockée brute dans la session (comportement
    // historique) ou null (N3 : jamais stockée, résolue au run) — dans les deux cas elle ne
    // doit JAMAIS être traitée comme « auto-approve » (assert dans makeRunner + ci-dessous)
    assert.ok(
      session.approvalPolicy === 'auto-approve-pirate' || session.approvalPolicy === null,
      'valeur inconnue : stockée brute ou null, jamais auto-approve — ' + JSON.stringify(session.approvalPolicy)
    );
    // …mais le pont retombe sur le défaut sûr : refus + policy « smart-approve » rappelée dans l'entrée
    assertAllCancelled(permReplies);
    const denied = deniedEntries(session);
    assert.equal(denied.length, 1);
    assert.equal(denied[0].detail.policy, 'smart-approve', 'policy inconnue → défaut sûr « smart-approve », jamais « auto-approve »');
  } finally {
    await killServer(booted.srv); // cleanup process fils : sortie réelle avant suppression du tmp
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base2, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

/* ---------- tests F2c (S2c, critique) — cohérence optionId/kind, optionId littéral ---------- */

test('F2c (S2c) — auto-approve : kind contradictoire ou optionId incohérent → cancelled + permission_denied, JAMAIS selected (anti-bypass allow_always / reject_once / optionId relayé)', async () => {
  // le fils contrôle params.options : {optionId:'allow_once', kind:'allow_always'} ne doit PAS
  // rendre allow_always effectif, {optionId:'allow_once', kind:'reject_once'} ne doit PAS inverser
  // la sémantique, {optionId:'allow_always'|'YES', kind:'allow_once'} ne doit PAS être relayé dans
  // « selected » — dans les 4 cas le pont refuse (cancelled + entrée permission_denied persistée)
  const scenarios = ['kind-always', 'kind-reject', 'id-always', 'yes-kind'];
  for (const sc of scenarios) {
    const text = `msg-f2c-${sc} scenario:${sc}`;
    const { sid, session, permReplies, sseText } = await runSession('auto-approve', text);
    assertAllCancelled(permReplies); // chaque réponse est exactement {outcome:{outcome:'cancelled'}} — aucun optionId
    const denied = deniedEntries(session);
    assert.equal(denied.length, 1, `une entrée permission_denied persistée (scénario ${sc})`);
    assert.equal(denied[0].detail.policy, 'auto-approve', `policy rappelée dans l'entrée (scénario ${sc})`);
    assert.ok(typeof denied[0].id === 'string' && denied[0].id.startsWith('acp-perm-'), `id d'entrée valide (scénario ${sc})`);
    assert.ok(sseText.includes('permission_denied'), `refus diffusé en SSE (scénario ${sc})`);
    // persistance en base (state.db)
    const dbEntries = readDbEntries(dataDir, sid);
    assert.ok(dbEntries.some((e) => e && e.id === denied[0].id), `entrée persistée dans state.db (scénario ${sc})`);
  }
});

test('F2c (S2c) — auto-approve : option strictement cohérente {optionId:\'allow_once\', kind:undefined} → selected avec optionId LITTÉRAL \'allow_once\'', async () => {
  const text = 'msg-f2c-kind-undef scenario:kind-undef';
  const { session, permReply } = await runSession('auto-approve', text);
  // deepEqual strict : si le pont relayait un optionId venu du fils (ou ajoutait un champ), ce test échouerait
  assert.deepEqual(permReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } }, 'optionId émis = littéral \'allow_once\'');
  assert.equal(deniedEntries(session).length, 0, 'aucune entrée permission_denied sur un allow cohérent');
});

test('F2c (S2c) — anti-régression du nominal : {optionId:\'allow_once\', kind:\'allow_once\'} → selected \'allow_once\' (scénario default, inchangé)', async () => {
  const text = 'msg-f2c-default scenario:default';
  const { session, permReply } = await runSession('auto-approve', text);
  assert.deepEqual(permReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  assert.equal(deniedEntries(session).length, 0);
});

test('F2c (S2c) — SÛRETÉ PAR DÉFAUT : même en smart-approve, une option cohérente allow_once → cancelled + permission_denied (seule auto-approve accepte)', async () => {
  const text = 'msg-f2c-smart-kind-undef scenario:kind-undef';
  const { session, permReplies } = await runSession('smart-approve', text);
  assertAllCancelled(permReplies);
  const denied = deniedEntries(session);
  assert.equal(denied.length, 1);
  assert.equal(denied[0].detail.policy, 'smart-approve');
});
