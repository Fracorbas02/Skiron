// tests/fix-p5d-ui.test.js — P5.6 (vague 5d, partie UI web) : carte d'approbation dans le chat.
//
// public/app.js (seul fichier UI modifié par cette tâche) doit :
//   - écouter les events SSE 'permission-request' / 'permission-resolved' du stream de la session
//     (là où sont déjà gérés 'entry'/'status'/'subagents'…) et afficher une carte NON BLOQUANTE
//     en haut du transcript (titre de l'outil, options, boutons « Approuver une fois » =
//     decision 'allow_once' / « Refuser » = 'cancelled', countdown 300 s depuis createdAt) ;
//   - au clic, POSTer /api/sessions/:id/approvals/:id { decision } via le helper api()
//     (cookie + X-Requested-With) ; sur erreur 409/404 → retirer la carte + toast (banner) ;
//   - plusieurs demandes simultanées = plusieurs cartes empilées ; la carte disparaît à
//     'permission-resolved' (résultat affiché brièvement) ;
//   - XSS : toolTitle/options rendus en textContent UNIQUEMENT, jamais en innerHTML.
//
// Tests :
//   1. statique — /usr/bin/node --check public/app.js ;
//   2. statique — source : handlers 'permission-request'/'permission-resolved', POST vers
//      /approvals/, décisions 'allow_once'/'cancelled', countdown createdAt/300 s, cartes
//      empilées, aucune modale, et XSS (un seul innerHTML dans tout app.js = renderMarkdown,
//      aucun innerHTML dans le constructeur de carte, textContent pour toolTitle) ;
//   3. intégration HTTP/SSE — vrai server.js booté en fils (TMPDIR isolé, port aléatoire
//      17000-17499 + retry) + faux binaire vibe-acp émettant session/request_permission :
//      event 'permission-request' reçu sur /api/sessions/:id/stream (fetch + reader),
//      POST approve → 200 et le pont (stub) reçoit « selected » optionId 'allow_once',
//      event 'permission-resolved' émis, re-POST → 404/409, decision invalide → 400,
//      id inconnu → 404, POST sans X-Requested-With → 403 (CSRF).
// Aucun vrai run vibe (faux binaire uniquement). Serveur tué en finally par kill du GROUPE
// de process (spawn detached:true + process.kill(-pid, 'SIGKILL')).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = '/usr/bin/node';
const APP_JS = path.join(ROOT, 'public', 'app.js');
// env propre pour les process fils (contrat §49.1 : pas de LD_LIBRARY_PATH pollué)
const CLEAN_ENV = { PATH: '/usr/bin:/bin', HOME: os.homedir() };
// token unique à ce fichier de test (pas de collision avec les autres fichiers de la suite)
const TOKEN = 'P5DU' + crypto.randomBytes(12).toString('hex');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout ' + what + ' (' + ms + ' ms)');
    await sleep(100);
  }
}

/* ==================== Partie statique ==================== */

test('P5.6 UI — statique : /usr/bin/node --check public/app.js', () => {
  const r = spawnSync(NODE, ['--check', 'public/app.js'], { cwd: ROOT, env: CLEAN_ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, 'node --check public/app.js doit réussir : ' + (r.stderr || ''));
});

test('P5.6 UI — statique : handlers SSE permission-request/resolved + POST /approvals/ + décisions + countdown + cartes empilées', () => {
  const src = fs.readFileSync(APP_JS, 'utf8');
  // handlers branchés sur le stream SSE de la session (même endroit que 'entry'/'status')
  assert.ok(src.includes("addEventListener('permission-request'"), "handler SSE 'permission-request' présent");
  assert.ok(src.includes("addEventListener('permission-resolved'"), "handler SSE 'permission-resolved' présent");
  // décision postée vers la route du contrat (helper api() → cookie + X-Requested-With)
  assert.ok(src.includes("'/approvals/'"), 'POST vers /api/sessions/:id/approvals/:id présent');
  assert.ok(/method:\s*'POST'/.test(src), "appel en POST (helper api : header X-Requested-With)");
  // boutons « Approuver une fois » / « Refuser »
  assert.ok(src.includes("'allow_once'"), "décision 'allow_once' (Approuver une fois)");
  assert.ok(src.includes("'cancelled'"), "décision 'cancelled' (Refuser)");
  assert.ok(src.includes('Approuver une fois') && src.includes('Refuser'), 'libellés des deux boutons');
  // countdown du timeout 300 s basé sur createdAt
  assert.ok(src.includes('createdAt'), 'countdown basé sur createdAt');
  assert.ok(src.includes('300_000') || src.includes('300000'), 'timeout 300 s (contrat P5.6)');
  // plusieurs demandes simultanées = plusieurs cartes empilées (pas de modale)
  assert.ok(/approvalCards\s*=\s*new Map/.test(src), 'registre local des cartes (Map id -> carte)');
  assert.ok(src.includes('box.appendChild(root)'), 'les cartes s’empilent dans le conteneur');
  const section = src.slice(src.indexOf("P5.6 — cartes d'approbation"), src.indexOf('function subEntryPut'));
  assert.ok(section.length > 500, 'section P5.6 présente dans app.js');
  const sansCommentairesModale = section.replace(/jamais de modale|pas de modale/gi, '');
  assert.ok(!/modal/i.test(sansCommentairesModale), 'aucune modale : la carte ne bloque jamais l’UI');
  // la carte disparaît à 'permission-resolved' (résultat affiché brièvement puis retrait)
  assert.ok(/resolveApprovalCard/.test(src) && /setTimeout\(\(\)\s*=>\s*removeApprovalCard/.test(src), 'retrait différé après permission-resolved');
  // erreur 409/404 → carte retirée + toast (banner)
  assert.ok(/catch\s*\(e\)\s*{[\s\S]{0,400}removeApprovalCard\(id\)[\s\S]{0,400}banner\(/.test(src), 'erreur POST → removeApprovalCard + banner (toast)');
});

test('P5.6 UI — statique : XSS — un seul innerHTML dans app.js (renderMarkdown), carte en textContent uniquement', () => {
  const src = fs.readFileSync(APP_JS, 'utf8');
  const assigns = src.split('\n').filter((l) => /\.innerHTML\s*=/.test(l));
  assert.equal(assigns.length, 1, 'UN SEUL innerHTML dans tout app.js : ' + assigns.join(' | '));
  assert.ok(assigns[0].includes('renderMarkdownToHtml'), 'l’unique innerHTML assigne la sortie échappée de renderMarkdownToHtml');
  // le constructeur de la carte d’approbation n’utilise JAMAIS innerHTML
  const card = src.slice(src.indexOf('function addApprovalCard'), src.indexOf('async function decideApproval'));
  assert.ok(card.length > 500, 'constructeur de carte présent');
  assert.ok(!card.includes('innerHTML'), 'aucun innerHTML dans le constructeur de carte');
  assert.ok(card.includes('textContent'), 'toolTitle/options rendus via textContent');
  assert.ok(card.includes('toolTitle'), 'toolTitle rendu dans la carte');
  assert.ok(card.includes('options'), 'options rendues dans la carte');
});

/* ==================== Intégration HTTP/SSE ==================== */

/* ---------- faux binaire vibe-acp : émet session/request_permission au premier prompt ----------
 * --version → OK. Sinon boucle JSON-RPC stdio. Au prompt contenant « scenario:perm », le stub
 * envoie une REQUÊTE session/request_permission (id 9001, toolCall.title + options) au serveur
 * et attend la réponse : dès qu’elle arrive (ligne avec id 9001 et un result), il la loggue
 * ({ permReply }) puis termine le prompt (stopReason end_turn). Aucun vrai run vibe. */
function writePermStub(base) {
  const stub = path.join(base, 'fake-vibe-acp-p5du');
  const lines = [
    '#!/usr/bin/node',
    'const fs = require("fs");',
    'const readline = require("readline");',
    'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-p5du-stub 1.0\\n"); process.exit(0); }',
    'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };',
    'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("close", () => process.exit(0)); // stdin fermé (serveur tué) → on meurt',
    'const SESS = "acp-sess-p5du";',
    'let promptId = null;',
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.id === undefined) return; // notification entrante : ignorée',
    '  if (msg.id === 9001 && !msg.method) { // réponse du serveur à notre session/request_permission',
    '    log({ permReply: msg.result });',
    '    if (promptId !== null) { send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }); promptId = null; }',
    '    return;',
    '  }',
    '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
    '  switch (msg.method) {',
    '    case "initialize": reply({ protocolVersion: 1 }); break;',
    '    case "session/new": reply({ sessionId: SESS }); break;',
    '    case "session/load": case "session/resume": case "session/close": reply({}); break;',
    '    case "session/set_mode": case "session/set_config_option": reply({}); break;',
    '    case "session/prompt": {',
    '      promptId = msg.id;',
    '      const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";',
    '      if (/scenario:perm/.test(text)) {',
    '        log({ permAsked: true });',
    '        send({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: {',
    '          toolCall: { toolCallId: "tc-p5du-1", title: "P5.6 test — écrire un fichier" },',
    '          options: [',
    '            { optionId: "allow_once", label: "Approuver une fois", kind: "allow_once" },',
    '            { optionId: "cancel", label: "Refuser", kind: "reject_once" }',
    '          ]',
    '        } });',
    '      } else {',
    '        reply({ stopReason: "end_turn" });',
    '      }',
    '      break;',
    '    }',
    '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });',
    '  }',
    '});',
  ];
  fs.writeFileSync(stub, lines.join('\n') + '\n', { mode: 0o755 });
  return stub;
}

// Faux binaire vibe (getVersion du pont headless — non utilisé en mode acp forcé)
function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe-p5du');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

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

// Serveur booté en process fils DÉTACHÉ (groupe de process dédié) : le kill final fait
// process.kill(-pid, 'SIGKILL') → tue le serveur ET le faux vibe-acp qu'il a spawné.
async function bootServer(base, port, extraEnv) {
  const srv = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  srv.stdout.resume(); // drain : jamais de pipe pleine qui bloquerait le serveur
  srv.stderr.resume();
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      killServer(srv);
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ', port ' + port + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200 && srv.exitCode === null) return { srv, port };
      }
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 30000) {
      killServer(srv);
      throw new Error('serveur de test non démarré sur le port ' + port + ' (timeout 30 s)');
    }
    await sleep(150);
  }
}

function killServer(srv) {
  if (!srv) return;
  try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch {} }
}

async function bootServerRetry(base, extraEnv, { attempts = 8 } = {}) {
  let lastErr = null;
  const taken = new Set();
  for (let i = 0; i < attempts; i++) {
    let port = 17000 + Math.floor(Math.random() * 500); // plage 17000-17499 (contrat §49.1)
    while (taken.has(port)) port = 17000 + Math.floor(Math.random() * 500);
    taken.add(port);
    try {
      return await bootServer(base, port, extraEnv);
    } catch (e) {
      lastErr = e; // EADDRINUSE ou boot raté → on réessaie sur un autre port
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
}

/* ---------- client SSE minimal (fetch + reader) ---------- */
async function openSseStream(port, sid) {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sid)}/stream`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200, 'stream SSE ouvert (200)');
  assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'), 'content-type text/event-stream');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const events = [];   // { event, data } reçus
  const waiters = [];  // { event, resolve }
  let buf = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          const ev = { event, data };
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].event === ev.event) { waiters[i].resolve(ev); waiters.splice(i, 1); }
          }
        }
      }
    } catch { /* stream fermé (serveur tué) : la boucle se termine */ }
  })();
  const waitEvent = (event, ms) => withTimeout(new Promise((resolve) => {
    const found = events.find((e) => e.event === event);
    if (found) return resolve(found);
    waiters.push({ event, resolve });
  }), ms, 'SSE event ' + event);
  return {
    events,
    waitEvent,
    close: async () => { try { await reader.cancel(); } catch {} try { await pump; } catch {} },
  };
}

function readStubLog(stubLog) {
  try {
    return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

test('P5.6 UI — intégration HTTP/SSE : permission-request sur le stream → POST approve 200 → le pont reçoit « selected » → permission-resolved', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p5du-'))); // TMPDIR isolé
  let srv = null;
  let sse = null;
  try {
    fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
    const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
    const stubLog = path.join(base, 'stub.log');
    fs.writeFileSync(stubLog, '');
    const acpStub = writePermStub(base);
    const vibeStub = writeVibeStub(base);
    const booted = await bootServerRetry(base, {
      VIBECODEWEB_VIBE_BIN: vibeStub,
      VIBECODEWEB_VIBE_MODE: 'acp',
      VIBECODEWEB_VIBE_ACP_BIN: acpStub,
      VIBECODEWEB_STUB_LOG: stubLog,
      VIBECODEWEB_RUN_TIMEOUT_SEC: '600',
    });
    srv = booted.srv;
    const port = booted.port;
    const api = apiFn(port);

    // session de test (workdir dans ALLOWED_DIRS)
    const created = await api('POST', '/api/sessions', { workdir: home });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session.id;

    // stream SSE de la session, ouvert AVANT le message (comme le navigateur)
    sse = await openSseStream(port, sid);
    const hello = await sse.waitEvent('hello', 10000);
    assert.equal(JSON.parse(hello.data).sessionId, sid, 'hello SSE reçu');

    // message déclenchant le scénario « perm » du faux vibe-acp (policy smart-approve par défaut
    // → demande de permission interactive, PAS d'auto-approve)
    const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'scenario:perm hello p5.6' });
    assert.equal(send.status, 202, send.text);
    assert.ok(send.json && send.json.runId, 'runId retourné');

    // 1. event 'permission-request' sur le stream SSE de la session
    const reqEv = await sse.waitEvent('permission-request', 20000);
    const approval = JSON.parse(reqEv.data);
    assert.ok(approval && approval.id, 'approval.id présent (uuid)');
    assert.equal(approval.sessionId, sid, 'approval.sessionId = session courante');
    assert.equal(typeof approval.toolTitle, 'string', 'toolTitle présent (string)');
    assert.ok(approval.toolTitle.includes('P5.6'), 'toolTitle = titre de l’outil du stub');
    assert.ok(Array.isArray(approval.options) && approval.options.length === 2, 'options proposées présentes');
    assert.ok(approval.createdAt, 'createdAt présent (countdown UI côté client)');
    const approvalId = String(approval.id);

    // la demande est aussi listée par la route GET (contrat) — la carte UI s'appuie dessus
    const pending = await api('GET', `/api/sessions/${sid}/approvals`);
    assert.equal(pending.status, 200, pending.text);
    assert.ok((pending.json.approvals || []).some((a) => String(a.id) === approvalId), 'approbation listée en pending');

    // 2. POST de la décision « Approuver une fois » → 200 (c’est ce que fait le clic sur la carte)
    const ok = await api('POST', `/api/sessions/${sid}/approvals/${encodeURIComponent(approvalId)}`, { decision: 'allow_once' });
    assert.equal(ok.status, 200, 'POST approve → 200 : ' + ok.text);
    assert.ok(ok.json && ok.json.ok === true, 'réponse { ok: true }');

    // 3. le pont (faux vibe-acp) a reçu la réponse ACP « selected » avec le littéral allow_once
    const reply = await waitFor(() => readStubLog(stubLog).find((l) => l.permReply), 10000, 'permReply du stub');
    assert.ok(reply.permReply && reply.permReply.outcome, 'réponse JSON-RPC reçue par le stub : ' + JSON.stringify(reply.permReply));
    assert.equal(reply.permReply.outcome.outcome, 'selected', "décision 'allow_once' → outcome 'selected'");
    assert.equal(reply.permReply.outcome.optionId, 'allow_once', "optionId = littéral 'allow_once' (jamais relayé du fils)");

    // 4. event 'permission-resolved' émis sur le stream (la carte UI disparaît là-dessus)
    const resEv = await sse.waitEvent('permission-resolved', 10000);
    const resolved = JSON.parse(resEv.data);
    assert.equal(String(resolved.id), approvalId, 'resolved.id = approval.id');
    assert.equal(resolved.decision, 'allow_once', "resolved.decision = 'allow_once'");
    assert.equal(resolved.sessionId, sid, 'resolved.sessionId = session courante');

    // 5. re-POST sur une approbation déjà décidée → 404/409 (côté UI : carte retirée + toast)
    const again = await api('POST', `/api/sessions/${sid}/approvals/${encodeURIComponent(approvalId)}`, { decision: 'cancelled' });
    assert.ok(again.status === 404 || again.status === 409, 're-POST → 404/409, reçu ' + again.status + ' : ' + again.text);

    // 6. decision invalide → 400 ; id inconnu → 404
    const badDec = await api('POST', `/api/sessions/${sid}/approvals/${encodeURIComponent(approvalId)}`, { decision: 'allow_always' });
    assert.equal(badDec.status, 400, "decision invalide → 400 : " + badDec.text);
    const unknown = await api('POST', `/api/sessions/${sid}/approvals/${crypto.randomUUID()}`, { decision: 'allow_once' });
    assert.equal(unknown.status, 404, 'id inconnu → 404 : ' + unknown.text);

    // 7. CSRF : POST sans X-Requested-With → 403 (même gate que tous les appels fetch de app.js)
    const noCsrf = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/approvals/${encodeURIComponent(crypto.randomUUID())}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(noCsrf.status, 403, 'POST sans X-Requested-With → 403 (CSRF)');

    // 8. non authentifié → 401
    const noAuth = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/approvals/${encodeURIComponent(crypto.randomUUID())}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vibecodeweb' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(noAuth.status, 401, 'POST sans auth → 401');
  } finally {
    if (sse) { try { await sse.close(); } catch {} }
    killServer(srv); // kill du GROUPE de process (detached:true) : serveur + faux vibe-acp
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
    else console.log('TMP conservé:', base);
  }
});
