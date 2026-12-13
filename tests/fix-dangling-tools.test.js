// tests/fix-dangling-tools.test.js — appels d'outils « en cours » à l'infini (constaté en réel) :
// vibe demande une autorisation pour un appel MCP, personne ne la voit, vibe abandonne (timeout ou
// refus en cascade) et termine le tour SANS envoyer le tool_call_update final des appels en
// attente. Avant : les entrées restaient « in_progress » (spinner infini dans l'UI), la demande
// restait ouverte côté Skiron et produisait une « Permission refusée » tardive, sans nom d'outil.
// Maintenant, à la fin du run :
//   - les appels encore in_progress/pending passent en « failed » (raison explicite) ;
//   - les demandes d'autorisation ouvertes du run sont annulées (approvals.cancelRun) ;
//   - pas d'entrée « Permission refusée » tardive ;
// et le nom de l'outil est repris de l'appel connu quand la demande n'a pas de titre.
// Faux vibe-acp (stub JSON-RPC) ; aucun vrai run vibe ; répertoires temporaires.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpBridge } from '../src/core/vibe-acp.js';
import { createStore } from '../src/core/store.js';
import { openStateDb } from '../src/core/db.js';

const TOOL = 'mcp_vibecodeweb_tools.vcw_sessions_search';

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// faux vibe-acp : au prompt, émet 2 tool_call « in_progress » puis une demande d'autorisation
// SANS titre pour le 2e ; « DANGLE » → termine le tour aussitôt (comme vibe après son propre
// timeout), « WAIT » → attend la réponse à la demande avant de terminer.
function writeStub(base) {
  const stub = path.join(base, 'fake-vibe-acp-dangle');
  fs.writeFileSync(stub, [
    '#!/usr/bin/node',
    'const readline = require("node:readline");',
    'if (process.argv[2] === "--version") { process.stdout.write("stub 1.0\\n"); process.exit(0); }',
    'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("close", () => process.exit(0));',
    'const SESS = "acp-sess-dangle";',
    'let pendingPrompt = null;',
    `const upd = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: u } });`,
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.id === 7001 && msg.method === undefined) {',
    '    if (pendingPrompt) { const p = pendingPrompt; pendingPrompt = null; send({ jsonrpc: "2.0", id: p, result: { stopReason: "end_turn" } }); }',
    '    return;',
    '  }',
    '  if (msg.id === undefined) return;',
    '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
    '  switch (msg.method) {',
    '    case "initialize": reply({ protocolVersion: 1 }); break;',
    '    case "session/new": reply({ sessionId: SESS }); break;',
    '    case "session/load": case "session/resume": case "session/close": case "session/set_mode": case "session/set_config_option": reply({}); break;',
    '    case "session/prompt": {',
    '      const text = (msg.params.prompt || []).map((b) => (b && b.text) || "").join(" ");',
    `      upd({ sessionUpdate: "tool_call", toolCallId: "tc-a", title: ${JSON.stringify(TOOL)}, status: "in_progress", rawInput: { q: "a" } });`,
    `      upd({ sessionUpdate: "tool_call", toolCallId: "tc-b", title: ${JSON.stringify(TOOL)}, status: "pending", rawInput: { q: "b" } });`,
    '      upd({ sessionUpdate: "tool_call", toolCallId: "tc-ok", title: "read_file", status: "in_progress" });',
    '      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-ok", status: "completed" });',
    '      send({ jsonrpc: "2.0", id: 7001, method: "session/request_permission", params: { sessionId: SESS, toolCall: { toolCallId: "tc-b" }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "cancel", kind: "cancel" }] } });',
    '      if (text.includes("DANGLE")) setTimeout(() => reply({ stopReason: "end_turn" }), 150);',
    '      else pendingPrompt = msg.id;',
    '      break;',
    '    }',
    '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });',
    '  }',
    '});',
    '',
  ].join('\n'), { mode: 0o755 });
  return stub;
}

// registre d'approbations minimal, même contrat que server.js (request en attente jusqu'à
// decide / cancelRun)
function registry({ autoDecide = null } = {}) {
  const pending = new Map();
  const requests = [];
  const cancelled = [];
  return {
    requests, cancelled,
    request(p) {
      requests.push(p);
      return new Promise((resolve) => {
        pending.set(p.id, { ...p, resolve });
        if (autoDecide) setTimeout(() => this.decide(p.id, autoDecide), 30);
      });
    },
    decide(id, decision) {
      const a = pending.get(id);
      if (!a) return false;
      pending.delete(id);
      a.resolve(decision);
      return true;
    },
    cancelRun(runId) {
      let n = 0;
      for (const a of [...pending.values()]) if (a.runId === runId && this.decide(a.id, 'cancelled')) n++;
      cancelled.push({ runId, n });
      return n;
    },
    listPending: () => [...pending.values()],
    onRequest() {}, emit() {}, get() {},
  };
}

function mkBridge(t, approvals) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-dangle-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(home);
  fs.mkdirSync(dataDir);
  const db = openStateDb(dataDir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dataDir, { db });
  const vibeStub = path.join(base, 'fake-vibe');
  fs.writeFileSync(vibeStub, '#!/usr/bin/node\nprocess.stdout.write("stub 1.0\\n");\n', { mode: 0o755 });
  const events = [];
  let resolveDone = null;
  const bridge = createAcpBridge({
    config: {
      acpBin: writeStub(base), vibeBin: vibeStub, allowedDirs: [home], homeDir: home, dataDir,
      runsDir: path.join(dataDir, 'runs'), maxTurns: 5, runTimeoutSec: 60, defaultApproval: 'smart-approve', vibeMode: 'acp',
    },
    store,
    logger: { info() {}, warn() {}, error() {} },
    sse: { broadcast(sid, ev, payload) { events.push({ ev, payload }); } },
    audit() {},
    approvals,
    emit: (s, state) => { if (resolveDone) resolveDone(state); },
  });
  const sid = 'sess-dangle';
  store.insertSession({ id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), title: 'd', kind: 'vibe', workdir: home, entries: [] });
  return {
    store, sid, events,
    async run(text) {
      const done = new Promise((r) => { resolveDone = r; });
      const runId = bridge.startRun(store.getSession(sid), text, {});
      const state = await withTimeout(done, 20000, 'run');
      return { runId, state };
    },
  };
}

const tool = (entries, tc) => entries.find((e) => e && e.type === 'tool' && String(e.id).endsWith('-' + tc));

test('fin de run avec appels sans résultat → « failed » ; demande d’autorisation du run annulée ; pas de refus tardif', async (t) => {
  const approvals = registry();
  const h = mkBridge(t, approvals);
  const { runId, state } = await h.run('DANGLE');
  assert.equal(state, 'done');
  const entries = h.store.getEntries(h.sid);
  for (const tc of ['tc-a', 'tc-b']) {
    const e = tool(entries, tc);
    assert.equal(e.status, 'failed', tc + ' plus « en cours » : ' + JSON.stringify(e));
    assert.match(e.error, /interrompu/);
  }
  assert.equal(tool(entries, 'tc-ok').status, 'completed', 'un appel terminé normalement est intact');
  assert.deepEqual(approvals.cancelled, [{ runId, n: 1 }], 'la demande ouverte du run est annulée');
  assert.equal(approvals.listPending().length, 0);
  assert.equal(approvals.requests[0].toolTitle, TOOL, 'nom repris de l’appel connu (demande sans titre)');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!h.store.getEntries(h.sid).some((e) => e && e.detail && e.detail.kind === 'permission_denied'), 'aucune « Permission refusée » tardive');
  // l'UI reçoit la mise à jour (SSE entry) avec le statut final
  assert.ok(h.events.some((x) => x.ev === 'entry' && String(x.payload.id).endsWith('-tc-a') && x.payload.status === 'failed'));
});

test('refus d’une demande sans titre → « Permission refusée » indique le nom de l’outil', async (t) => {
  const approvals = registry({ autoDecide: 'cancelled' });
  const h = mkBridge(t, approvals);
  const { state } = await h.run('WAIT');
  assert.equal(state, 'done');
  const denied = h.store.getEntries(h.sid).filter((e) => e && e.detail && e.detail.kind === 'permission_denied');
  assert.equal(denied.length, 1);
  assert.equal(denied[0].detail.message, TOOL);
});
