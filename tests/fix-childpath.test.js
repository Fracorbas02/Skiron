// tests/fix-childpath.test.js — régression « spawn vibe ENOENT » :
//   depuis S7e, le PATH des process fils est épinglé (/usr/local/bin:/usr/bin:/bin). Avec la config
//   par défaut (VIBECODEWEB_VIBE_BIN absent → « vibe ») et vibe installé dans ~/.local/bin
//   (installation standard « uv tool »), spawn() ne trouvait plus le binaire. Les binaires vibe /
//   vibe-acp sont désormais résolus en chemin ABSOLU au démarrage avec le PATH du serveur.
// + faux positif du filtre anti-secret de la mémoire : « rate-limit Bearer 20/60s/IP » n'est pas un token.
// Node stdlib uniquement ; répertoires temporaires ; aucun vrai run vibe (faux binaire).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExecutable, sanitizedChildEnv, CHILD_PATH_DEFAULT } from '../src/core/config.js';
import { validateEntryContent } from '../src/core/memory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-childpath-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('resolveExecutable : nom nu → chemin absolu via le PATH donné ; chemins et introuvables', (t) => {
  const d = tmp(t);
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'vibe'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'noexec'), '#!/bin/sh\n', { mode: 0o644 });
  fs.mkdirSync(path.join(bin, 'adir'));
  assert.equal(resolveExecutable('vibe', `/nonexistent:${bin}`), path.join(bin, 'vibe'));
  assert.equal(resolveExecutable('noexec', bin), 'noexec', 'non exécutable → ignoré');
  assert.equal(resolveExecutable('adir', bin), 'adir', 'dossier → ignoré');
  assert.equal(resolveExecutable('absent', bin), 'absent', 'introuvable → nom inchangé');
  assert.equal(resolveExecutable('/opt/x/vibe', bin), '/opt/x/vibe', 'chemin absolu inchangé');
  // une entrée relative du PATH (« . ») n'est jamais utilisée
  const cwd = process.cwd();
  try {
    process.chdir(bin);
    assert.equal(resolveExecutable('vibe', '.'), 'vibe');
  } finally { process.chdir(cwd); }
});

test('PATH des fils toujours épinglé (S7e inchangé)', () => {
  const saved = process.env.VIBECODEWEB_CHILD_PATH;
  delete process.env.VIBECODEWEB_CHILD_PATH;
  try {
    assert.equal(sanitizedChildEnv().PATH, CHILD_PATH_DEFAULT);
  } finally {
    if (saved !== undefined) process.env.VIBECODEWEB_CHILD_PATH = saved;
  }
});

test('serveur réel : vibe donné par son nom nu, installé hors des dossiers système → le run aboutit (plus de ENOENT)', async (t) => {
  const base = tmp(t);
  const localBin = path.join(base, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  for (const d of ['data', 'home', 'vibehome', 'work']) fs.mkdirSync(path.join(base, d));
  // faux vibe headless : répond « pong » ; --help pour la détection des flags
  fs.writeFileSync(path.join(localBin, 'vibe'),
    `#!${process.execPath}\n` +
    'if (process.argv.includes("--help")) { console.log("--max-turns"); process.exit(0); }\n' +
    'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fake-sess", turnId: "t1", type: "message", role: "assistant", text: "pong-childpath" }) + "\\n");\n',
    { mode: 0o755 });
  const TOKEN = 'k3Y9-x'.repeat(6);
  const port = 17000 + Math.floor(Math.random() * 500);
  const env = {
    // PATH du SERVEUR = celui de l'opérateur, avec ~/.local/bin ; VIBECODEWEB_VIBE_BIN absent
    PATH: `${localBin}:/usr/bin:/bin`,
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_PORT: String(port),
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_VIBE_MODE: 'headless',
  };
  const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = '';
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));
  t.after(() => { try { process.kill(-srv.pid, 'SIGKILL'); } catch { /* déjà mort */ } });
  const B = `http://127.0.0.1:${port}`;
  const api = async (method, p, body) => {
    const r = await fetch(B + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'vibecodeweb', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { await fetch(B + '/api/health'); up = true; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  assert.ok(up, 'serveur démarré\n' + log);
  const s = await api('POST', '/api/sessions', { workdir: path.join(base, 'work') });
  assert.equal(s.status, 201, JSON.stringify(s.json));
  const id = s.json.session.id;
  const m = await api('POST', `/api/sessions/${id}/messages`, { text: 'ping' });
  assert.equal(m.status, 202, JSON.stringify(m.json));
  let sess;
  for (let i = 0; i < 60; i++) {
    sess = (await api('GET', `/api/sessions/${id}`)).json.session;
    if (!sess.activeRunId) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(!/ENOENT/.test(log), 'aucun spawn ENOENT\n' + log);
  assert.ok((sess.entries || []).some((e) => /pong-childpath/.test(e.text || '')), 'réponse du faux vibe persistée\n' + log);
  assert.ok(log.includes(path.join(localBin, 'vibe')) || !/spawn vibe \[/.test(log), 'binaire résolu en chemin absolu');
});

test('filtre anti-secret de la mémoire : « Bearer » + note courte = pas un secret ; vrai token toujours refusé', () => {
  // faux positif réel : ligne d'une MEMORY.md décrivant l'auth
  assert.doesNotThrow(() => validateEntryContent('- Auth : rate-limit login 5/60s/IP + rate-limit global Bearer 20/60s/IP'));
  assert.doesNotThrow(() => validateEntryContent('utiliser l’authentification Bearer pour l’API'));
  assert.throws(() => validateEntryContent('Bearer abcdefghijklmnop'));
  assert.throws(() => validateEntryContent('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
});
