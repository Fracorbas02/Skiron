// tests/fix-S7.test.js — correctif faille S7 (audit 2026-12-12, tâche F7) :
// injection shell via les templates des outils custom de type « command ».
//
// Couvre :
// - src/features/tools.js  : à l'enregistrement (POST/PUT/import), un template dont un
//   placeholder {{param}} est collé à un guillemet (" ou ') est REFUSÉ (400 explicite) ;
//   champ allowDashArgs (booléen) validé ;
// - src/mcp-tools-server.js : substShell — quoting '…' conservé (neutralise $(...) et
//   backticks), valeur commençant par « - » refusée sans allowDashArgs:true (acceptée
//   avec), placeholder collé à un guillemet refusé aussi à l'exécution (défense en
//   profondeur si tools.json est édité à la main) ;
// - E2E : outils créés via POST /api/tools puis exécutés via le vrai pont MCP
//   (process fils, JSON-RPC stdio) — aucune exécution de $(...) et aucune option.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S7.test.js
// (le node du PATH de la session Vibe est cassé — toujours /usr/bin/node avec un env propre)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { __test as toolsTest } from '../src/features/tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);

// Le pont MCP est importé EN PROCESS pour les tests unitaires de substShell :
// son env (dataDir/homeDir) est donc redirigé vers un répertoire temporaire AVANT l'import
// (jamais les vrais ~/.vibecodeweb / data du dépôt).
const IMPORT_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7-import-'));
process.env.HOME = IMPORT_BASE;
process.env.VIBECODEWEB_DATA_DIR = path.join(IMPORT_BASE, 'data');
process.env.VIBECODEWEB_HOME_DIR = path.join(IMPORT_BASE, 'home');

/* ==================== S7 — tests unitaires de substShell (pont MCP) ==================== */

async function loadPont() {
  // import dynamique APRÈS avoir posé l'env temporaire ci-dessus ; le main guard du pont
  // empêche l'ouverture du canal stdio à l'import (il ne démarre que si exécuté directement)
  return import(new URL('../src/mcp-tools-server.js', import.meta.url).href);
}

test('S7 unit — substShell conserve le quoting \'…\' : $(...) et backticks neutralisés, apostrophe échappée', async () => {
  const { substShell } = await loadPont();
  // $(cmd) entre single quotes : jamais exécuté par sh
  assert.equal(substShell('echo {{x}}', { x: '$(touch /tmp/pwn)' }), "echo '$(touch /tmp/pwn)'");
  // backticks idem
  assert.equal(substShell('echo {{x}}', { x: '`touch /tmp/pwn2`' }), 'echo \'`touch /tmp/pwn2`\'');
  // apostrophe dans la valeur : 'a'\''b' (impossible de sortir du quoting)
  assert.equal(substShell('echo {{x}}', { x: "a'b" }), "echo 'a'\\''b'");
  // valeur commençant par un tiret mais sans rapport + espaces
  assert.equal(substShell('grep {{q}} f.txt', { q: 'foo bar' }), "grep 'foo bar' f.txt");
  // argument non chaîne → JSON.stringify, toujours quoté
  assert.equal(substShell('echo {{n}}', { n: 42 }), "echo '42'");
  assert.equal(substShell('echo {{o}}', { o: { a: 1 } }), "echo '{\"a\":1}'");
  // argument absent → chaîne vide quotée
  assert.equal(substShell('echo {{x}}', {}), "echo ''");
});

test('S7 unit — substShell refuse une valeur commençant par « - » sans allowDashArgs, l’accepte avec', async () => {
  const { substShell } = await loadPont();
  // refus sans allowDashArgs (risque d'option : --output=/etc/x)
  assert.throws(() => substShell('git log {{ref}}', { ref: '--output=/etc/x' }), /commence par « - »/);
  assert.throws(() => substShell('git log {{ref}}', { ref: '--output=/etc/x' }), /allowDashArgs/);
  assert.throws(() => substShell('cmd {{a}}', { a: '-n 5' }), /allowDashArgs/);
  // acceptée si l'outil déclare allowDashArgs: true (toujours quotée)
  assert.equal(
    substShell('git log {{ref}}', { ref: '--output=/etc/x' }, { allowDashArgs: true }),
    "git log '--output=/etc/x'"
  );
  // une valeur normale (même avec espaces) passe toujours
  assert.equal(substShell('git log {{ref}}', { ref: 'ma branche' }), "git log 'ma branche'");
});

test('S7 unit — substShell refuse un placeholder collé à un guillemet dans le template (défense en profondeur)', async () => {
  const { substShell } = await loadPont();
  // vecteur confirmé de l'audit : grep "{{q}}" f → grep "'$(cmd)'" f → $(cmd) exécuté
  assert.throws(() => substShell('grep "{{q}}" f', { q: 'x' }), /guillemet/);
  assert.throws(() => substShell('grep "{{q}}" f', { q: 'x' }), /audit S7/);
  // même classe avec des single quotes (le '…' auto serait absorbé : ''val'')
  assert.throws(() => substShell("echo '{{q}}'", { q: 'x' }), /guillemet/);
  // guillemet seulement d'un côté (ex. JSON embarqué) : tout aussi dangereux
  assert.throws(() => substShell('curl -d "{\\"q\\":\\"{{q}}\\"}" x', { q: 'a' }), /guillemet/);
  // templates sains acceptés : quotes NON collées au placeholder
  assert.equal(substShell('grep {{q}} f.txt', { q: 'x' }), "grep 'x' f.txt");
  assert.equal(substShell("printf '%s' {{a}}", { a: 'hi' }), "printf '%s' 'hi'");
});

/* ==================== S7 — validation à l'enregistrement (tools.js) ==================== */

test('S7 unit — validateNewTool : template avec "{{q}}" rejeté (400 explicite), template sain accepté, allowDashArgs booléen', () => {
  const { validateNewTool } = toolsTest;
  const base = { name: 's7_test', description: 'outil de test S7', type: 'command', params: { type: 'object', properties: {} } };
  const catchErr = (fn) => {
    try { fn(); } catch (e) { return e; }
    assert.fail('une erreur était attendue');
  };

  // template avec placeholder entre guillemets doubles → 400 avec message explicite
  let e = catchErr(() => validateNewTool({ ...base, command: 'grep "{{q}}" f' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /audit S7/);
  assert.match(e.message, /\{\{q\}\}/);
  // single quotes collées → idem
  assert.throws(() => validateNewTool({ ...base, command: "echo '{{q}}'" }), /audit S7/);
  // template sain accepté (placeholder nu)
  const ok = validateNewTool({ ...base, command: 'grep {{q}} f.txt' });
  assert.equal(ok.command, 'grep {{q}} f.txt');
  assert.equal(ok.allowDashArgs, false, 'allowDashArgs défaut false');
  // allowDashArgs doit être un booléen
  e = catchErr(() => validateNewTool({ ...base, command: 'echo {{a}}', allowDashArgs: 'oui' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /allowDashArgs/);
  // allowDashArgs: true accepté et conservé
  const okDash = validateNewTool({ ...base, command: 'git log {{ref}}', allowDashArgs: true });
  assert.equal(okDash.allowDashArgs, true);
});

/* ==================== S7 — E2E : API web + vrai pont MCP en process fils ==================== */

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

function writeFakeVibe(base, name, delayMs) {
  const p = path.join(base, name);
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      `const wait = ${delayMs};\n` +
      'setTimeout(() => { process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "ok" }) + "\\n"); process.exit(0); }, wait);\n',
    { mode: 0o755 }
  );
  return p;
}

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
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port };
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

// port aléatoire dans 17000-17499 avec retry (contrat §49.1 — runs parallèles)
async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500);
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

// Session JSON-RPC stdio avec le VRAI pont MCP (process fils), comme vibe le lance :
// renvoie les réponses dans l'ordre des tools/call demandés (id 1..n).
function mcpCall({ dataDir, homeDir, home }, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        VIBECODEWEB_DATA_DIR: dataDir,
        VIBECODEWEB_HOME_DIR: homeDir,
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
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', id: 900, method: 'tools/list', params: {} });
    calls.forEach((c, i) => {
      send({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
    });
    const deadline = Date.now() + 20000;
    (function poll() {
      const got = responses.filter((r) => r.id >= 1 && r.id <= calls.length).length;
      if (got >= calls.length) {
        child.kill('SIGKILL');
        resolve(responses);
        return;
      }
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        reject(new Error('timeout MCP, réponses reçues: ' + JSON.stringify(responses).slice(0, 800)));
        return;
      }
      setTimeout(poll, 50);
    })();
  });
}

test('S7 E2E — enregistrement (API) puis exécution (pont MCP) : template quoté 400, $(...) neutralisé, « - » refusé sans allowDashArgs', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 1. Validation à l'enregistrement via les vraies routes ---- */

  // template avec placeholder entre guillemets doubles → 400 explicite
  const bad = await api('POST', '/api/tools', {
    name: 's7_bad', description: 'template quoté', type: 'command',
    command: 'grep "{{q}}" f', params: { type: 'object', properties: { q: { type: 'string' } } },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.json.message, /audit S7/);
  assert.match(bad.json.message, /\{\{q\}\}/);

  // allowDashArgs non booléen → 400
  const badFlag = await api('POST', '/api/tools', {
    name: 's7_flag', description: 'flag invalide', type: 'command',
    command: 'echo {{a}}', allowDashArgs: 'oui', params: { type: 'object', properties: {} },
  });
  assert.equal(badFlag.status, 400, badFlag.text);
  assert.match(badFlag.json.message, /allowDashArgs/);

  // outils sains créés via POST /api/tools (vrai chemin de persistance)
  const mk = async (name, command, allowDashArgs) => {
    const r = await api('POST', '/api/tools', {
      name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
      params: { type: 'object', properties: { msg: { type: 'string' } } },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.tool;
  };
  const echoTool = await mk('s7_echo', 'echo {{msg}}');                    // sans allowDashArgs
  const dashTool = await mk('s7_dash', 'echo {{msg}}', true);               // allowDashArgs: true
  t.after(() => { for (const id of [echoTool.id, dashTool.id]) api('DELETE', `/api/tools/${id}`).catch(() => {}); });

  // édition (PUT) vers un template quoté → 400 ; allowDashArgs non booléen → 400 ; édition saine → 200
  const putBad = await api('PUT', `/api/tools/${echoTool.id}`, { command: 'grep "{{msg}}" f' });
  assert.equal(putBad.status, 400, putBad.text);
  assert.match(putBad.json.message, /audit S7/);
  const putBadFlag = await api('PUT', `/api/tools/${echoTool.id}`, { allowDashArgs: 1 });
  assert.equal(putBadFlag.status, 400, putBadFlag.text);
  const putOk = await api('PUT', `/api/tools/${echoTool.id}`, { description: 'édité' });
  assert.equal(putOk.status, 200, putOk.text);
  assert.equal(putOk.json.tool.allowDashArgs, false, 'allowDashArgs conservé (false) après PUT partiel');

  // l'import (POST /api/tools/import) applique la même validation
  const imp = await api('POST', '/api/tools/import', {
    tools: [{ name: 's7_imp', description: 'd', type: 'command', command: 'echo "{{x}}"', params: { type: 'object', properties: {} } }],
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /audit S7/);

  /* ---- 2. Exécution via le vrai pont MCP (process fils, même data dir) ---- */

  const pwned = path.join(base, 'pwned-shell');
  const pwnedBt = path.join(base, 'pwned-backtick');
  const res = await mcpCall(
    { dataDir: path.join(base, 'data'), homeDir: path.join(base, 'home'), home: base },
    [
      { name: 'vcw_s7_echo', args: { msg: `$(touch ${pwned})` } },          // injection $(...) → neutre
      { name: 'vcw_s7_echo', args: { msg: `\`touch ${pwnedBt}\`` } },         // injection backticks → neutre
      { name: 'vcw_s7_echo', args: { msg: '--output=/etc/x' } },              // option sans allowDashArgs → refusé
      { name: 'vcw_s7_dash', args: { msg: '--output=/etc/x' } },             // option AVEC allowDashArgs → accepté
      { name: 'vcw_s7_echo', args: { msg: 'bonjour le monde' } },           // cas nominal
    ]
  );

  // l'outil est bien exposé par tools/list
  const list = res.find((r) => r.id === 900);
  const names = (list.result.tools || []).map((x) => x.name);
  assert.ok(names.includes('vcw_s7_echo') && names.includes('vcw_s7_dash'), 'outils custom exposés: ' + names.join(','));

  const call = (i) => {
    const r = res.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse tools/call id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };

  // 1+2 : $(touch …) et `touch …` NON exécutés — le quoting '…' les neutralise, sortie littérale
  const inj1 = call(1);
  assert.equal(inj1.isError, false, inj1.text);
  assert.ok(inj1.text.includes(`$(touch ${pwned})`), 'la valeur est imprimée telle quelle (quotée): ' + inj1.text);
  assert.ok(!fs.existsSync(pwned), 'AUCUN fichier créé par $(...) — pas d’injection');
  const inj2 = call(2);
  assert.equal(inj2.isError, false, inj2.text);
  assert.ok(!fs.existsSync(pwnedBt), 'AUCUN fichier créé par backticks — pas d’injection');

  // 3 : valeur en « - » refusée sans allowDashArgs (isError, RIEN exécuté)
  const dashRefused = call(3);
  assert.equal(dashRefused.isError, true, dashRefused.text);
  assert.match(dashRefused.text, /refusée/);
  assert.match(dashRefused.text, /allowDashArgs/);

  // 4 : même valeur acceptée avec allowDashArgs: true (toujours quotée → passée comme argument)
  const dashOk = call(4);
  assert.equal(dashOk.isError, false, dashOk.text);
  assert.ok(dashOk.text.includes('--output=/etc/x'), 'valeur passée telle quelle: ' + dashOk.text);

  // 5 : cas nominal intact
  const nominal = call(5);
  assert.equal(nominal.isError, false, nominal.text);
  assert.match(nominal.text, /bonjour le monde/);

  /* ---- 3. Défense en profondeur : tools.json édité À LA MAIN (template quoté) ---- */
  const rogueDir = path.join(base, 'rogue-data');
  fs.mkdirSync(rogueDir, { recursive: true });
  fs.writeFileSync(
    path.join(rogueDir, 'tools.json'),
    JSON.stringify({
      tools: [
        { id: 'rogue1', name: 's7_rogue', description: 'template quoté écrit à la main', type: 'command', command: 'echo "{{msg}}"', enabled: true, allowDashArgs: true },
      ],
    })
  );
  const rogue = await mcpCall(
    { dataDir: rogueDir, homeDir: path.join(base, 'home'), home: base },
    [{ name: 'vcw_s7_rogue', args: { msg: '$(touch ' + pwned + ')' } }]
  );
  const rogueRes = rogue.find((r) => r.id === 1);
  assert.ok(rogueRes.result.isError, 'template quoté refusé même hors API: ' + JSON.stringify(rogueRes.result).slice(0, 300));
  assert.match(rogueRes.result.content[0].text, /template refusé/);
  assert.ok(!fs.existsSync(pwned), 'toujours aucune exécution de $(...)');
});
