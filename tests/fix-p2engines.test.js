// tests/fix-p2engines.test.js — tâche P2.1 (CONTRACT.md §49.4, audit docs/AUDIT-2026-12-12.md §5) :
//   - package.json : engines.node >=22.13 <25 (node:sqlite utilisable sans flag depuis 22.13 ; API modifiée en 23.4+ donc plafond <25 — P2.2b) + scripts
//     start/test avec --disable-warning=ExperimentalWarning (masque l'avertissement
//     « SQLite is experimental » de node:sqlite) ;
//   - server.js : garde-fou boot — sans node:sqlite, exit 1 + message clair « Node >= 22.13 » ;
//   - deploy/vibecodeweb.service + src/features/tools.js (install du pont MCP) : le flag
//     --disable-warning=ExperimentalWarning est posé aussi côté systemd et côté invocation
//     node directe du pont ;
//   - boot RÉEL du serveur en process fils (comme `npm start`, avec le flag) : stderr ne
//     contient PAS « ExperimentalWarning », /api/health répond 200.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p2engines.test.js
// (node du PATH de la session Vibe cassé — toujours /usr/bin/node avec un env propre ;
//  port aléatoire 17000-17499 avec retry pour les runs parallèles, contrat §49.1 ;
//  jamais de vrai run vibe, répertoires temporaires uniquement)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'P'.repeat(32);
const FLAG = '--disable-warning=ExperimentalWarning';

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
    VIBECODEWEB_VIBE_BIN: '/bin/false', // jamais de vrai vibe (contrat §49.1) — /api/health ne l'appelle pas
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_VIBE_ACP_BIN: '/bin/false',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

function mkBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  return base;
}

// Boot un vrai server.js en process fils, capture stdout/stderr, attend que /api/health
// réponde 200 ET que /api/meta valide NOTRE token (ownership : c'est bien notre serveur).
function bootChild(base, port, nodeArgs) {
  const srv = spawn(process.execPath, [...nodeArgs, 'server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  srv.stdout.on('data', (d) => { out.stdout += d.toString('utf8'); });
  srv.stderr.on('data', (d) => { out.stderr += d.toString('utf8'); });
  return { srv, out };
}

async function waitHealthy(port, srv, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) throw new Error(`serveur mort au démarrage (exit ${srv.exitCode})`);
    try {
      const h = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (h.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return true;
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`serveur non démarré sur le port ${port}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

// Port aléatoire 17000-17499 + retry (contrat §49.1)
async function bootServerRetry(base, nodeArgs) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    const { srv, out } = bootChild(base, port, nodeArgs);
    try {
      await waitHealthy(port, srv);
      return { srv, out, port };
    } catch (e) {
      lastErr = e;
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastErr || new Error('boot du serveur de test impossible');
}

/* ---------- P2.1 — package.json (test unitaire via import) ---------- */

test('P2.1 — package.json : engines.node === ">=22.13 <25", start/test masquent ExperimentalWarning', async () => {
  const pkg = (await import(new URL('../package.json', import.meta.url), { with: { type: 'json' } })).default;
  // P2.2b — plafond <25 : node:sqlite est experimental, son API a changé en 23.4+ (engines borné)
  assert.equal(pkg.engines.node, '>=22.13 <25', 'engines.node doit exiger Node >= 22.13 et < 25 (node:sqlite sans flag, API stable)');
  assert.ok(pkg.scripts.start.includes(FLAG), `scripts.start doit contenir ${FLAG} (reçu : ${pkg.scripts.start})`);
  assert.ok(pkg.scripts.start.includes('server.js'), 'scripts.start doit lancer server.js');
  assert.ok(pkg.scripts.test.includes(FLAG), `scripts.test doit contenir ${FLAG} (reçu : ${pkg.scripts.test})`);
  assert.ok(pkg.scripts.test.includes('--test tests/*.test.js'), 'scripts.test doit lancer la suite tests/*.test.js');
});

/* ---------- P2.1 — boot réel avec le flag (comme `npm start`) ---------- */

test('P2.1 — boot réel du serveur AVEC le flag : /api/health 200, aucun « ExperimentalWarning » en stderr', async (t) => {
  const base = mkBase('vcw-p2engines-ok-');
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const { srv, out, port } = await bootServerRetry(base, [FLAG]); // comme scripts.start
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });

  const h = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(h.status, 200, 'GET /api/health doit répondre 200');
  const body = await h.json();
  assert.equal(body.ok, true);

  assert.ok(!out.stderr.includes('ExperimentalWarning'), `stderr ne doit PAS contenir « ExperimentalWarning » (reçu : ${out.stderr.slice(0, 400)})`);
  assert.ok(!out.stdout.includes('ExperimentalWarning'), 'stdout non plus');
});

test('P2.1 — sans le flag, le boot importe node:sqlite et émet bien l’avertissement (le flag ci-dessus est significatif)', async (t) => {
  const base = mkBase('vcw-p2engines-noflag-');
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const { srv, out } = await bootServerRetry(base, []); // boot nu : le garde-fou importe node:sqlite
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  // Node >= 22.13 : node:sqlite est expérimental → avertissement émis sans le flag
  assert.ok(out.stderr.includes('ExperimentalWarning'), 'sans le flag, le warning « SQLite is experimental » doit apparaître (sinon le test au-dessus ne prouve rien)');
});

/* ---------- P2.1 — garde-fou boot : node:sqlite absent → exit 1 + message clair ---------- */

test('P2.1 — garde-fou : sans node:sqlite (--no-experimental-sqlite), exit 1 + message « Node >= 22.13 »', async (t) => {
  // sonde : le flag --no-experimental-sqlite existe-t-il sur ce build de Node ?
  const probe = spawn(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', 'process.exit(0)'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const probeErr = await new Promise((res) => {
    let e = '';
    probe.stderr.on('data', (d) => { e += d.toString('utf8'); });
    probe.on('close', () => res(e));
  });
  if (/bad option|not allowed in this context/i.test(probeErr)) {
    t.skip('ce build de Node ne connaît pas --no-experimental-sqlite : simulation d’absence de node:sqlite impossible ici');
    return;
  }

  const base = mkBase('vcw-p2engines-guard-');
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const port = 17000 + Math.floor(Math.random() * 500);
  const { srv, out } = bootChild(base, port, ['--no-experimental-sqlite']);
  const code = await new Promise((res) => srv.on('close', res));
  assert.equal(code, 1, `sans node:sqlite le boot doit échouer exit 1 (reçu ${code}, stderr : ${out.stderr.slice(0, 400)})`);
  assert.ok(out.stderr.includes('node:sqlite'), 'le message doit nommer node:sqlite');
  assert.ok(out.stderr.includes('22.13'), 'le message doit exiger Node >= 22.13');
  assert.ok(/mettez à jour node/i.test(out.stderr), 'le message doit dire de mettre à jour Node');
});

/* ---------- P2.1 — statique : service systemd, install MCP (tools.js), garde-fou (server.js) ---------- */

test('P2.1 — deploy/vibecodeweb.service, tools.js et server.js portent le flag / le garde-fou', () => {
  const service = fs.readFileSync(path.join(ROOT, 'deploy', 'vibecodeweb.service'), 'utf8');
  const execLine = service.split('\n').find((l) => l.startsWith('ExecStart='));
  assert.ok(execLine, 'ExecStart présent dans l’unité systemd');
  assert.ok(
    execLine === `ExecStart=/usr/bin/node ${FLAG} server.js`,
    `ExecStart doit être « /usr/bin/node ${FLAG} server.js » (WorkingDirectory=/opt/vibecodeweb), reçu : ${execLine}`
  );

  const tools = fs.readFileSync(path.join(ROOT, 'src', 'features', 'tools.js'), 'utf8');
  assert.ok(
    tools.includes(`'${FLAG}'`),
    'tools.js doit passer --disable-warning=ExperimentalWarning au pont MCP (invocation node directe)'
  );

  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(server.includes("await import('node:sqlite')"), 'server.js doit avoir le garde-fou boot sur node:sqlite');
});
