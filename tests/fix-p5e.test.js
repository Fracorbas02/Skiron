// tests/fix-p5e.test.js — correctifs mineurs du relecteur verify-p5 (phase 5) :
//   F1 : sanitizeV9 persiste v9.cron.allowAgentScheduling + v9.sendMessage.{allowAnyRoom,maxPerRun}
//        via PUT /api/settings (runopts.js) ;
//   F2 : vcw_cron_create/update acceptent maxPrice/maxTokens (budget par job depuis le chat,
//        mcp-tools-server.js) ;
//   F3 : fenêtre de fraîcheur ±5 min sur X-Signature-Timestamp des interactions Discord
//        (gateway.js dcVerifySignature, anti-rejeu comme Slack).
//
// Contrat §49.1 : TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17000–17499 + retry, token
// unique, jamais de vrai run vibe, kill des process groups (detached + kill(-pid)) en finally.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin /usr/bin/node --test tests/fix-p5e.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { sanitizeV9 } from '../src/core/runopts.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = '/usr/bin/node';
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');
const TOKEN = 'P5E' + 'E'.repeat(29);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  return base;
}

/* ---------- 1. sanitizeV9 : cron.allowAgentScheduling + sendMessage (F1, unit) ---------- */

test('F1 — sanitizeV9 persiste v9.cron.allowAgentScheduling et v9.sendMessage', () => {
  const out = sanitizeV9({
    cron: { allowAgentScheduling: true, autreCle: 'x' },
    sendMessage: { allowAnyRoom: true, maxPerRun: 5, maxPerRunInvalide: 999 },
    approvals: { timeoutSec: 60 },
  });
  assert.deepEqual(out.cron, { allowAgentScheduling: true });
  assert.deepEqual(out.sendMessage, { allowAnyRoom: true, maxPerRun: 5 });
  assert.deepEqual(out.approvals, { timeoutSec: 60 });
  // valeurs invalides rejetées, jamais de throw
  const bad = sanitizeV9({ cron: { allowAgentScheduling: 'oui' }, sendMessage: { maxPerRun: 0 } });
  assert.equal(bad.cron, undefined);
  assert.equal(bad.sendMessage, undefined);
  assert.equal(sanitizeV9(null), null);
});

/* ---------- 2. vcw_cron_create/update : maxPrice/maxTokens (F2, vrai pont MCP) ---------- */

function mcpSession(env, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [PONT], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: env.base,
        VIBE_HOME: path.join(env.base, 'vibehome'),
        VIBECODEWEB_DATA_DIR: path.join(env.base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(env.base, 'home'),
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
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    calls.forEach((c, i) => {
      send({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
    });
    const deadline = Date.now() + 30000;
    (function poll() {
      if (responses.filter((r) => r.id >= 1 && r.id <= calls.length).length >= calls.length) {
        child.kill('SIGKILL');
        resolve(responses);
        return;
      }
      if (Date.now() > deadline) { child.kill('SIGKILL'); reject(new Error('timeout MCP')); return; }
      setTimeout(poll, 50);
    })();
  });
}

test('F2 — vcw_cron_create/update avec maxPrice/maxTokens (budget par job depuis le chat)', async (t) => {
  const base = tmpBase('skiron-p5e-pont-');
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const env = { base };

  const responses = await mcpSession(env, [
    { name: 'vcw_cron_create', args: { name: 'job-budget', prompt: 'rappel p5e', schedule: 'tous les jours à 9h', maxPrice: 0.5, maxTokens: 999 } },
    { name: 'vcw_cron_create', args: { name: 'job-bad', prompt: 'x', schedule: 'tous les jours à 9h', maxPrice: -3 } },
  ]);
  const r1 = responses.find((r) => r.id === 1);
  assert.ok(r1 && r1.result && !r1.result.isError, 'create avec budget accepté : ' + JSON.stringify(r1.result || r1).slice(0, 300));
  const r2 = responses.find((r) => r.id === 2);
  assert.ok(r2 && r2.result && r2.result.isError, 'maxPrice négatif → isError');

  // le job persisté porte bien le budget
  const jobs = JSON.parse(fs.readFileSync(path.join(base, 'data', 'cron.json'), 'utf8'));
  const jobsList = Array.isArray(jobs) ? jobs : (jobs.jobs || []);
  const job = jobsList.find((j) => j && j.name === 'job-budget');
  assert.ok(job, 'job créé');
  assert.equal(job.maxPrice, 0.5);
  assert.equal(job.maxTokens, 999);

  // update : maxPrice null → effacé ; maxTokens valide → posé
  const responses2 = await mcpSession(env, [
    { name: 'vcw_cron_update', args: { id: job.id, maxPrice: null, maxTokens: 1234 } },
  ]);
  const r3 = responses2.find((r) => r.id === 1);
  assert.ok(r3 && r3.result && !r3.result.isError, 'update budget accepté');
  const jobs2 = JSON.parse(fs.readFileSync(path.join(base, 'data', 'cron.json'), 'utf8'));
  const job2 = (Array.isArray(jobs2) ? jobs2 : (jobs2.jobs || [])).find((j) => j && j.id === job.id);
  assert.equal(job2.maxPrice, null, 'maxPrice null → effacé');
  assert.equal(job2.maxTokens, 1234);
});

/* ---------- 3. PUT /api/settings persiste v9.cron / v9.sendMessage (F1, intégration) ---------- */

async function bootServer(base, port, extraEnv) {
  const srv = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: base,
      VIBE_HOME: path.join(base, 'vibehome'),
      VIBECODEWEB_TOKEN: TOKEN,
      VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
      VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
      VIBECODEWEB_ALLOWED_DIRS: base,
      VIBECODEWEB_HOST: '127.0.0.1',
      VIBECODEWEB_PORT: String(port),
      VIBECODEWEB_AUTOTITLE: '0',
      VIBECODEWEB_VIBE_BIN: path.join(base, 'fake-vibe'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  srv.stdout.resume();
  srv.stderr.resume();
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) { try { process.kill(-srv.pid, 'SIGKILL'); } catch { /* ignore */ } throw new Error('serveur mort au boot'); }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      // health seul ne suffit pas : attendre que les routes authentifiées répondent (boot complet)
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return srv;
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 30000) { try { process.kill(-srv.pid, 'SIGKILL'); } catch { /* ignore */ } throw new Error('timeout boot'); }
    await sleep(150);
  }
}

async function bootServerRetry(base, extraEnv) {
  const taken = new Set();
  let lastErr = null;
  for (let i = 0; i < 8; i++) {
    let port = 17000 + Math.floor(Math.random() * 500);
    while (taken.has(port)) port = 17000 + Math.floor(Math.random() * 500);
    taken.add(port);
    try { return { srv: await bootServer(base, port, extraEnv), port }; } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function api(port) {
  return async (method, p, body, extraHeaders) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...(extraHeaders || {}) };
    if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

test('F1/F3 — PUT /api/settings persiste v9.cron + v9.sendMessage ; interactions Discord : timestamp frais accepté, périmé (±5 min) rejeté 401', { timeout: 90000 }, async (t) => {
  const base = tmpBase('skiron-p5e-http-');
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  // faux binaire vibe (jamais de vrai run)
  fs.writeFileSync(path.join(base, 'fake-vibe'), '#!/usr/bin/node\nprocess.exit(0);\n', { mode: 0o755 });
  // paire ed25519 pour signer les interactions Discord
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawHex = spki.subarray(spki.length - 32).toString('hex'); // 32 derniers octets = clé brute

  const { srv, port } = await bootServerRetry(base, {
    DISCORD_BOT_TOKEN: 'dc-token-p5e',
    DISCORD_PUBLIC_KEY: rawHex,
  });
  t.after(() => { try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch { /* ignore */ } } });
  const call = api(port);

  // (a) F1 — PUT /api/settings avec v9.cron + v9.sendMessage → persistés (sanitizeV9 les connaît)
  const put = await call('PUT', '/api/settings', { v9: { cron: { allowAgentScheduling: true }, sendMessage: { allowAnyRoom: true, maxPerRun: 7 } } });
  assert.equal(put.status, 200, put.text);
  const get = await call('GET', '/api/settings');
  assert.equal(get.json.v9.cron.allowAgentScheduling, true, 'cron.allowAgentScheduling persisté');
  assert.equal(get.json.v9.sendMessage.allowAnyRoom, true);
  assert.equal(get.json.v9.sendMessage.maxPerRun, 7);

  // (b) F3 — active discord, signe un PING : timestamp frais → 200 {type:1} ; périmé → 401
  const tog = await call('POST', '/api/gateway/discord/toggle', { enabled: true });
  assert.equal(tog.status, 200, tog.text);

  const postInteraction = async (tsSec) => {
    const body = JSON.stringify({ type: 1 });
    const ts = String(tsSec);
    const sig = crypto.sign(null, Buffer.concat([Buffer.from(ts, 'utf8'), Buffer.from(body, 'utf8')]), privateKey).toString('hex');
    const r = await fetch(`http://127.0.0.1:${port}/api/gateway/discord/interactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': ts },
      body,
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };

  const fresh = await postInteraction(Math.floor(Date.now() / 1000));
  assert.equal(fresh.status, 200, 'timestamp frais → 200 PONG');
  assert.deepEqual(fresh.json, { type: 1 });

  const stale = await postInteraction(Math.floor(Date.now() / 1000) - 600); // -10 min
  assert.equal(stale.status, 401, 'timestamp périmé (> 5 min) → 401 anti-rejeu');
});
