// tests/fix-S2.test.js — correctif F2 (faille S2, critique) : dans le pont ACP, une demande
// `session/request_permission` SANS approbateur humain est REFUSÉE (« cancelled »), quelle
// que soit la policy — seule la policy explicitement « auto-approve » accepte automatiquement
// (« selected » / allow_once). À chaque refus, une entrée « permission_denied » est persistée
// dans le transcript de la session et diffusée en SSE (visible dans l'UI).
//
// Méthode : vrai serveur booté en process fils (VIBECODEWEB_VIBE_MODE=acp) + faux binaires
// `vibe` (getVersion) et `vibe-acp` (stub JSON-RPC stdio qui émet session/request_permission
// à chaque session/prompt et loggue la réponse du pont). Sessions créées via POST /api/sessions
// (vrai chemin de code), message via POST /api/sessions/:id/messages. Aucun vrai run vibe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);

/* ---------- environnement de test (répertoire temporaire, jamais les données réelles) ---------- */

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

// Faux binaire vibe-acp : --version OK ; sinon boucle readline JSON-RPC. À chaque
// session/prompt, il émet une requête session/request_permission (outil « risquée »),
// loggue la réponse du pont (outcome) puis répond au prompt (stopReason end_turn).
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
      'const prompts = new Map(); // permId -> texte du prompt (pour rattacher la réponse à la demande)\n' +
      'rl.on("line", (line) => {\n' +
      '  let msg; try { msg = JSON.parse(line); } catch { return; }\n' +
      '  if (msg.id !== undefined && msg.id >= 9000 && (msg.result !== undefined || msg.error !== undefined)) {\n' +
      '    // réponse du pont à NOTRE session/request_permission → on loggue puis on clôt le prompt\n' +
      '    log({ permissionReply: msg.result !== undefined ? msg.result : { error: msg.error }, prompt: prompts.get(msg.id) || null });\n' +
      '    send({ jsonrpc: "2.0", id: msg.id - 9000, result: { stopReason: "end_turn" } });\n' +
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
      '      const permId = 9000 + msg.id;\n' +
      '      prompts.set(permId, text);\n' +
      '      log({ prompt: text });\n' +
      '      send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: {\n' +
      '        toolCall: { toolCallId: "tc-" + msg.id, title: "exec: rm -rf /tmp/cible" },\n' +
      '        options: [\n' +
      '          { optionId: "allow_once", kind: "allow_once", label: "Autoriser une fois" },\n' +
      '          { optionId: "reject_once", kind: "reject_once", label: "Refuser" },\n' +
      '        ],\n' +
      '      } });\n' +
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

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // ownership : /api/meta avec NOTRE token ne répond 200 que sur NOTRE serveur
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port };
      }
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // plage 17000-17499 (contrat §49.1)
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
    return { status: r.status, json, text };
  };
}

// Ouvre le stream SSE de la session et accumule le texte brut (hello + events + heartbeats)
async function openSse(port, sid) {
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/stream`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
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

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { server.kill('SIGKILL'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ---------- helper : crée une session (vrai chemin), envoie un message, attend la fin du run ---------- */

async function runSession(approvalPolicy, text) {
  const body = { workdir: home };
  if (approvalPolicy !== undefined) body.approvalPolicy = approvalPolicy;
  const created = await api('POST', '/api/sessions', body);
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  assert.equal(created.json.session.approvalPolicy, approvalPolicy || 'smart-approve');

  // SSE ouvert AVANT le message pour capter l'entrée permission_denied diffusée
  const sse = await openSse(PORT, sid);
  const send = await api('POST', `/api/sessions/${sid}/messages`, { text });
  assert.equal(send.status, 202, send.text);
  assert.ok(send.json.runId, 'runId retourné');

  const deadline = Date.now() + 15000;
  let session = null;
  for (;;) {
    const r = await api('GET', `/api/sessions/${sid}`);
    assert.equal(r.status, 200, r.text);
    session = r.json.session;
    if (session.activeRunId === null) break;
    if (Date.now() > deadline) throw new Error('run ACP non terminé (timeout)');
    await new Promise((r) => setTimeout(r, 120));
  }
  await sse.close();

  // réponse du pont à la demande de permission (stub log, rattachée au prompt)
  const lines = fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const perm = lines.filter((l) => l.permissionReply && l.prompt === text).pop();
  assert.ok(perm, `réponse permission reçue par le stub pour le prompt « ${text} »`);
  return { sid, session, permReply: perm.permissionReply, sseText: sse.text() };
}

function deniedEntries(session) {
  return (session.entries || []).filter((e) => e && e.type === 'effect' && e.detail && e.detail.kind === 'permission_denied');
}

/* ---------- tests ---------- */

test('F2 — smart-approve (défaut) : request_permission → cancelled + entrée permission_denied persistée et diffusée en SSE', async () => {
  const text = 'msg-f2-smart-approve';
  const { session, permReply, sseText } = await runSession('smart-approve', text);

  // 1. le pont répond « cancelled » à la demande de permission
  assert.deepEqual(permReply, { outcome: { outcome: 'cancelled' } });

  // 2. entrée permission_denied dans le transcript (persistée, lue via l'API)
  const denied = deniedEntries(session);
  assert.equal(denied.length, 1, 'une entrée permission_denied dans le transcript');
  assert.equal(denied[0].detail.policy, 'smart-approve');
  assert.ok(/rm -rf/.test(denied[0].detail.message || ''), 'le message rappelle l\'outil refusé');
  assert.equal(denied[0].state.status, 'error');

  // 3. persistée sur disque (sessions.json du data dir de test)
  const onDisk = fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8');
  assert.ok(onDisk.includes('permission_denied'), 'permission_denied persisté dans sessions.json');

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
