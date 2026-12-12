// tests/fix-misc.test.js — résidus du relecteur global verify-global (fix-misc) :
//   N3 (résidu S3 web) — création/import de session WEB : approvalPolicy NON figée (null) quand
//      absente du body → platformApprovals.web s'applique au spawn (vérifié via le VRAI chemin :
//      POST /api/sessions + POST /api/sessions/:id/messages + lecture des argv du stub vibe).
//      La whitelist de body.approvalPolicy est conservée (400 si fournie et invalide ; policy
//      explicite prioritaire sur platformApprovals.web).
//   login maxBody — POST /api/login plafonné à 16 Kio (route publique, corps lu avant auth) :
//      corps > 16 Kio → 413 too_large ; petit corps mauvais token → 401 ; bon token → 200.
//   (N1 '*vcwx_*' dans le TOML profil est couvert par tests/v9.enabledtools.test.js.)
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-misc.test.js
// (node du PATH de la session Vibe cassé — toujours /usr/bin/node avec un env propre ;
//  port aléatoire 17000-17499 avec retry pour les runs parallèles, contrat §49.1)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'M'.repeat(32);

let base, vibeHome, homeDir, dataDir, stubLog, serverLogFile, server;
let PORT, BASE;

function serverEnv(stub) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: dataDir,
    VIBECODEWEB_HOME_DIR: homeDir,
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: stub,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_VIBE_ACP_BIN: '/bin/false',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_STUB_LOG: stubLog,
  };
}

async function api(method, p, body, { auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function waitFor(cond, timeoutMs = 15000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

async function waitRunDone(sessionId, timeoutMs = 15000) {
  return waitFor(async () => {
    const r = await api('GET', `/api/sessions/${sessionId}`);
    return r.status === 200 && r.json.session.activeRunId === null;
  }, timeoutMs);
}

function stubSpawns() {
  if (!fs.existsSync(stubLog)) return [];
  return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).args);
}

function spawnWithPrompt(marker) {
  const hits = stubSpawns().filter((args) => {
    const i = args.indexOf('-p');
    return i >= 0 && String(args[i + 1]).includes(marker);
  });
  assert.ok(hits.length > 0, `aucun spawn stub avec -p contenant ${JSON.stringify(marker)}`);
  return hits[hits.length - 1];
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fixmisc-'));
  vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeDir = fs.realpathSync(path.join(base, 'home'));
  dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  stubLog = path.join(base, 'stub-spawns.log');
  serverLogFile = path.join(base, 'server.log');

  // settings v9 « édités à la main » (chargés tels quels au boot) : platformApprovals.web = 'ask'
  fs.writeFileSync(
    path.join(dataDir, 'settings.json'),
    JSON.stringify({ v9: { platformApprovals: { web: 'ask' }, injectSoul: true } }),
    { mode: 0o600 }
  );

  // faux binaire vibe : --version / --help (avec --enabled-tools) / sinon loggue argv + 1 entry
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-test\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") {\n' +
      '  process.stdout.write("Usage: vibe [OPTIONS]\\n  --enabled-tools <ENABLED_TOOLS>  Enable specific tools (headless: disables all others). Repeat the flag\\n  -p, --prompt <PROMPT>\\n");\n' +
      '  process.exit(0);\n' +
      '}\n' +
      'try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify({ args }) + "\\n"); } catch {}\n' +
      'const i = args.indexOf("-p");\n' +
      'const p = i >= 0 ? String(args[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );

  // boot avec retry sur port aléatoire 17000-17499 + vérification que c'est bien NOTRE serveur
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    PORT = 17000 + Math.floor(Math.random() * 500);
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(stub), stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(serverLogFile);
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      const deadline = Date.now() + 8000;
      let ok = false;
      while (Date.now() < deadline && !ok) {
        try {
          const h = await fetch(`${BASE}/api/health`);
          if (h.ok) {
            const m = await fetch(`${BASE}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            if (m.status === 200) ok = true;
          }
        } catch { /* pas prêt */ }
        if (!ok) await new Promise((r) => setTimeout(r, 150));
      }
      if (ok) return;
      lastErr = new Error(`port ${PORT} non utilisable`);
    } catch (e) {
      lastErr = e;
    }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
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

test('N3 — POST /api/sessions SANS approvalPolicy → session.approvalPolicy null + spawn « --approval-policy ask » (platformApprovals.web)', async () => {
  const created = await api('POST', '/api/sessions', { title: 'fix-misc web' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  assert.equal(created.json.session.approvalPolicy, null, 'N3 : pas de policy figée à la création web (null, pas eff.defaultApprovalPolicy)');

  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'fix-misc web ask marker' });
  assert.equal(send.status, 202, send.text);
  assert.ok(await waitRunDone(sid), 'run terminé');

  const args = spawnWithPrompt('fix-misc web ask marker');
  assert.equal(argValue(args, '--approval-policy'), 'ask', 'N3 : platformApprovals.web=ask appliqué au spawn (vrai chemin web)');
  const slog = fs.readFileSync(serverLogFile, 'utf8');
  assert.ok(slog.includes('source=web') && slog.includes('policy=ask'), 'log « run options » : source=web policy=ask');
});

test('N3 — whitelist conservée : approvalPolicy invalide → 400 ; explicite → prioritaire au spawn (auto-approve)', async () => {
  const bad = await api('POST', '/api/sessions', { approvalPolicy: 'bogus-policy' });
  assert.equal(bad.status, 400, 'approvalPolicy hors whitelist → 400 (whitelist conservée)');
  assert.match(bad.text, /approvalPolicy invalide/);

  const created = await api('POST', '/api/sessions', { title: 'fix-misc explicite', approvalPolicy: 'auto-approve' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  assert.equal(created.json.session.approvalPolicy, 'auto-approve', 'policy explicite conservée telle quelle');

  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'fix-misc explicite marker' });
  assert.equal(send.status, 202, send.text);
  assert.ok(await waitRunDone(sid), 'run terminé');
  const args = spawnWithPrompt('fix-misc explicite marker');
  assert.equal(argValue(args, '--approval-policy'), 'auto-approve', 'policy explicite de la session prioritaire sur platformApprovals.web');
});

test('N3 — POST /api/sessions/import sans approvalPolicy → null (platformApprovals.web au run) ; invalide → 400', async () => {
  const imp = await api('POST', '/api/sessions/import', { session: { title: 'imp fix-misc', workdir: homeDir } });
  assert.equal(imp.status, 201, imp.text);
  assert.equal(imp.json.session.approvalPolicy, null, 'N3 : import ne fige pas non plus la policy');

  const imp2 = await api('POST', '/api/sessions/import', { session: { title: 'imp2', workdir: homeDir, approvalPolicy: 'accept-edits' } });
  assert.equal(imp2.status, 201, imp2.text);
  assert.equal(imp2.json.session.approvalPolicy, 'accept-edits');

  const bad = await api('POST', '/api/sessions/import', { session: { title: 'imp3', workdir: homeDir, approvalPolicy: 'nope' } });
  assert.equal(bad.status, 400, 'import : approvalPolicy invalide → 400 (whitelist conservée)');
});

test('login maxBody — POST /api/login : corps > 16 Kio → 413 too_large ; petit corps mauvais token → 401 ; bon token → 200', async () => {
  // route PUBLIQUE : le plafond de 16 Kio s'applique même sans auth (corps lu avant le handler)
  const big = await api('POST', '/api/login', { token: 'x'.repeat(20 * 1024) }, { auth: false });
  assert.equal(big.status, 413, `corps > 16 Kio → 413, reçu ${big.status}`);
  assert.equal(big.json && big.json.error, 'too_large');

  const wrong = await api('POST', '/api/login', { token: 'mauvais-token' }, { auth: false });
  assert.equal(wrong.status, 401, 'petit corps + mauvais token → 401 (le handler tourne encore normalement)');

  const ok = await api('POST', '/api/login', { token: TOKEN }, { auth: false });
  assert.equal(ok.status, 200, `bon token → 200, reçu ${ok.status}`);
  assert.equal(ok.json && ok.json.ok, true);
  assert.ok(ok.headers.get('set-cookie') && ok.headers.get('set-cookie').includes('vcw_session'), 'cookie de session posé');
});
