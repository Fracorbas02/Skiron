// tests/fix-S7.test.js — correctif faille S7 (audit 2026-12-12, tâche F7) + fix S7b :
// injection shell via les templates des outils custom de type « command ».
// Le correctif S7 (8e2b5d7, « placeholder collé à un guillemet ») était BYPASSÉ par un
// simple espace entre le guillemet et le placeholder (echo " {{q}} " → RCE prouvée par
// le relecteur adversarial). S7b remplace le check d'adjacence par une RÈGLE ROBUSTE,
// identique des deux côtés via la fonction pure checkTemplateSafe(tpl) → {ok, reason} :
// si le template contient AU MOINS UN placeholder {{…}}, il ne doit contenir AUCUN
// guillemet (" ou '), backtick, « $( » ni heredoc « << » — même séparés du placeholder
// par des espaces. Les templates SANS placeholder gardent leurs quotes.
//
// Couvre :
// - src/features/tools.js  : à l'enregistrement (POST/PUT/import), tout template avec
//   placeholder contenant un guillemet/backtick/$( /<< (même avec espaces) est REFUSÉ
//   (400 explicite) ; champ allowDashArgs (booléen) validé ;
// - src/mcp-tools-server.js : substShell — quoting '…' conservé (neutralise $(...) et
//   backticks), valeur commençant par « - » refusée sans allowDashArgs:true (acceptée
//   avec ; nombres négatifs -5 acceptés), règle checkTemplateSafe appliquée aussi à
//   l'exécution (défense en profondeur si tools.json est édité à la main) ;
// - E2E : outils créés via POST /api/tools puis exécutés via le vrai pont MCP
//   (process fils, JSON-RPC stdio) — bypass « espace » refusé (API 400 + isError au pont,
//   AUCUN fichier créé par $(touch …)), -5 accepté.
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
  // S7b — faux positif corrigé : un NOMBRE NÉGATIF (« - » suivi d'un chiffre) est accepté
  // SANS allowDashArgs (ce n'est pas une option)
  assert.equal(substShell('calc {{n}}', { n: '-5' }), "calc '-5'");
  assert.equal(substShell('calc {{n}}', { n: -5 }), "calc '-5'"); // nombre → JSON.stringify
  assert.equal(substShell('calc {{n}}', { n: '-3.14' }), "calc '-3.14'");
  // « - » suivi d'autre chose qu'un chiffre reste refusé sans allowDashArgs
  assert.throws(() => substShell('cmd {{a}}', { a: '- 5' }), /allowDashArgs/);
  assert.throws(() => substShell('cmd {{a}}', { a: '-x' }), /commence par « - »/);
});

test('S7b unit — checkTemplateSafe/substShell : TOUS les bypass du relecteur sont refusés (guillemet/backtick/$( /heredoc, même avec des espaces)', async () => {
  const { substShell, checkTemplateSafe } = await loadPont();
  const { checkTemplateSafe: checkTools } = toolsTest;
  // chaque bypass du relecteur adversarial (le fix S7 « caractère adjacent » était
  // contourné par un simple ESPACE entre le guillemet et le placeholder — preuve PWNED)
  const bypasses = [
    'echo " {{q}} "',                       // espace entre " et placeholder (preuve du relecteur)
    'echo "{{q}} "',                        // guillemet collé avant, espace après
    'echo " {{ q }} "',                     // espaces internes au placeholder + espaces autour
    'echo `{{q}}`',                         // backtick autour du placeholder
    'echo ` {{q}} `',                       // backtick + espaces
    'echo $( {{q}} )',                      // $( ... ) avec espace
    'echo $({{q}})',                        // $( ... ) collé
    'cat <<EOF\n{{q}}\nEOF',               // heredoc non quoté
    'cat <<-EOF\n{{q}}\nEOF',              // heredoc <<- non quoté
    "cat <<'EOF'\n{{q}}\nEOF",             // heredoc à délimiteur quoté (contient ')
    'echo "{{a}} et {{b}}"',                // multi-placeholders entre guillemets
    "echo ' {{q}} '",                       // single-quote + espace
    'grep "{{q}}" f',                       // vecteur historique collé
    "echo '{{q}}'",                         // single-quote collée
    'curl -d "{\\\\"q\\\\":\\\\"{{q}}\\\\"}" x', // JSON embarqué (guillemet d'un côté)
  ];
  for (const tpl of bypasses) {
    const chk = checkTemplateSafe(tpl);
    assert.equal(chk.ok, false, 'checkTemplateSafe doit refuser ' + JSON.stringify(tpl));
    assert.match(chk.reason, /audit S7/, JSON.stringify(tpl));
    assert.match(chk.reason, /quotes simples/, JSON.stringify(tpl));
    assert.match(chk.reason, /guillemet|backtick|\$\(|heredoc/, JSON.stringify(tpl));
    // les deux côtés (tools.js et mcp-tools-server.js) répondent IDENTIQUEMENT (même motif de placeholder)
    assert.deepEqual(checkTools(tpl), chk, 'divergence tools.js vs pont pour ' + JSON.stringify(tpl));
    // substShell lève à l'exécution (défense en profondeur, tools.json édité à la main) → RIEN n'est exécuté
    assert.throws(() => substShell(tpl, { q: 'x', a: 'x', b: 'y' }), /template refusé \(audit S7\)/, JSON.stringify(tpl));
  }
  // templates SAINS avec placeholder : acceptés, identiques des deux côtés
  const safe = ['grep {{q}} f.txt', 'echo {{a}} {{b}}', 'printf %s {{a}}', 'git log {{ref}} -- {{path}}'];
  for (const tpl of safe) {
    const chk = checkTemplateSafe(tpl);
    assert.equal(chk.ok, true, JSON.stringify(tpl));
    assert.equal(chk.reason, null);
    assert.deepEqual(checkTools(tpl), chk);
  }
  // templates SANS placeholder : quotes/backticks/$( ) conservés (règle S7b)
  const noPh = ['echo "hello"', "printf '%s\\n' x", 'cat <<EOF\nhello\nEOF', 'echo $(date) "fixe"'];
  for (const tpl of noPh) {
    assert.equal(checkTemplateSafe(tpl).ok, true, JSON.stringify(tpl));
    assert.deepEqual(checkTools(tpl), checkTemplateSafe(tpl));
    assert.equal(substShell(tpl, {}), tpl, 'inchangé sans placeholder : ' + JSON.stringify(tpl));
  }
  // le quoting automatique '…' est conservé pour le cas général
  assert.equal(substShell('grep {{q}} f.txt', { q: 'x' }), "grep 'x' f.txt");
  assert.equal(substShell('printf %s {{a}}', { a: 'hi' }), "printf %s 'hi'");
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
  // S7b — bypass « espace » : guillemet/backtick/$( /heredoc NON collé(s) au placeholder
  // mais PRÉSENT dans le template → quand même refusé (400 explicite)
  const bypassCmds = [
    'echo " {{q}} "', 'echo "{{q}} "', 'echo " {{ q }} "', 'echo `{{q}}`', 'echo ` {{q}} `',
    'echo $( {{q}} )', 'echo $({{q}})', 'cat <<EOF\n{{q}}\nEOF', "cat <<-EOF\n{{q}}\nEOF",
    'echo "{{a}} et {{b}}"', "echo ' {{q}} '",
  ];
  for (const cmd of bypassCmds) {
    e = catchErr(() => validateNewTool({ ...base, command: cmd }));
    assert.equal(e.status, 400, cmd);
    assert.match(e.message, /audit S7/, cmd);
    assert.match(e.message, /quotes simples/, cmd);
  }
  // template SANS placeholder : les quotes sont conservées (règle S7b)
  const okQuoted = validateNewTool({ ...base, command: 'printf "%s\\n" fixe' });
  assert.equal(okQuoted.command, 'printf "%s\\n" fixe');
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

test('S7b E2E — enregistrement (API) puis exécution (vrai pont MCP, process fils) : bypass « espace » 400/isError, $(...) jamais exécuté, « - » refusé sans allowDashArgs, -5 accepté', async (t) => {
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

  // S7b — bypass du relecteur : ESPACE entre le guillemet et le placeholder → 400 aussi
  const badSpace = await api('POST', '/api/tools', {
    name: 's7_badspace', description: 'bypass espace', type: 'command',
    command: 'echo " {{q}} "', params: { type: 'object', properties: { q: { type: 'string' } } },
  });
  assert.equal(badSpace.status, 400, badSpace.text);
  assert.match(badSpace.json.message, /audit S7/);
  assert.match(badSpace.json.message, /quotes simples/);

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
  const putBadSpace = await api('PUT', `/api/tools/${echoTool.id}`, { command: 'echo " {{msg}} "' });
  assert.equal(putBadSpace.status, 400, putBadSpace.text);
  assert.match(putBadSpace.json.message, /audit S7/);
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
  const impSpace = await api('POST', '/api/tools/import', {
    tools: [{ name: 's7_imp2', description: 'd', type: 'command', command: 'echo \' {{x}} \'', params: { type: 'object', properties: {} } }],
  });
  assert.equal(impSpace.status, 400, impSpace.text);
  assert.match(impSpace.json.message, /audit S7/);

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
      { name: 'vcw_s7_echo', args: { msg: '-5' } },                        // S7b : nombre négatif accepté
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

  // 6 : S7b — nombre négatif « -5 » ACCEPTÉ comme valeur sans allowDashArgs (pas une option)
  const neg = call(6);
  assert.equal(neg.isError, false, neg.text);
  assert.ok(neg.text.includes('-5'), 'valeur -5 passée telle quelle (quotée): ' + neg.text);

  /* ---- 3. Défense en profondeur : tools.json édité À LA MAIN (templates quoté ET bypass « espace ») ---- */
  const rogueDir = path.join(base, 'rogue-data');
  fs.mkdirSync(rogueDir, { recursive: true });
  fs.writeFileSync(
    path.join(rogueDir, 'tools.json'),
    JSON.stringify({
      tools: [
        { id: 'rogue1', name: 's7_rogue', description: 'template quoté écrit à la main', type: 'command', command: 'echo "{{msg}}"', enabled: true, allowDashArgs: true },
        { id: 'rogue2', name: 's7_rogue2', description: 'BYPASS espace écrit à la main', type: 'command', command: 'echo " {{msg}} "', enabled: true, allowDashArgs: true },
      ],
    })
  );
  const pwned2 = path.join(base, 'pwned-espace');
  const rogue = await mcpCall(
    { dataDir: rogueDir, homeDir: path.join(base, 'home'), home: base },
    [
      { name: 'vcw_s7_rogue', args: { msg: '$(touch ' + pwned + ')' } },
      { name: 'vcw_s7_rogue2', args: { msg: '$(touch ' + pwned2 + ')' } }, // bypass espace + $(touch …)
    ]
  );
  const rogueRes = rogue.find((r) => r.id === 1);
  assert.ok(rogueRes.result.isError, 'template quoté refusé même hors API: ' + JSON.stringify(rogueRes.result).slice(0, 300));
  assert.match(rogueRes.result.content[0].text, /template refusé/);
  assert.ok(!fs.existsSync(pwned), 'toujours aucune exécution de $(...)');

  // S7b — bypass « espace entre guillemet et placeholder » (preuve PWNED du relecteur) :
  // refusé à l'exécution par le pont même hors API, et la valeur $(touch …) n'exécute RIEN
  const rogue2Res = rogue.find((r) => r.id === 2);
  assert.ok(rogue2Res && rogue2Res.result, 'réponse rogue2 reçue');
  assert.ok(rogue2Res.result.isError, 'bypass espace refusé même hors API: ' + JSON.stringify(rogue2Res.result).slice(0, 300));
  assert.match(rogue2Res.result.content[0].text, /template refusé/);
  assert.match(rogue2Res.result.content[0].text, /audit S7/);
  assert.match(rogue2Res.result.content[0].text, /quotes simples/);
  assert.ok(!fs.existsSync(pwned2), 'AUCUN fichier créé par le bypass « espace » + $(touch …) — RCE bloquée');
});
