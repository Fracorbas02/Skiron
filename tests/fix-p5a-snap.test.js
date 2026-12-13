// tests/fix-p5a-snap.test.js — vague 5a, tâche P5.1 (audit 2026-12-12 lignes 331-336) : snapshots
// automatiques data/state-snapshots/<ts>/.
//
// - src/features/backup.js : createSnapshot(ctx, reason) — dossier data/state-snapshots/<ts>/
//   (ts horodaté safe) avec copie cohérente de state.db (VACUUM INTO, bind param vérifié sur
//   Node 22.23), copie des data/*.json restants (sauf sessions.json, sauf state-snapshots),
//   copie des dossiers mémoire des profils (profiles/*/memory + SOUL.md) et manifest.json
//   { appVersion (package.json), schemaVersion (PRAGMA user_version), createdAt, reason,
//   files:{path:size}, sha256:{path:hex} }. Rotation : 5 derniers dossiers gardés.
//   Routes (wrap auth+CSRF+audit) : GET /api/snapshots, POST /api/snapshots (manuel),
//   POST /api/snapshots/:id/restore (vérifie les sha256 → 422 si invalide, 404 si id inconnu —
//   id validé RE_SNAP_ID, jamais de path traversal — snapshot pre-restore d'abord, puis
//   application : fichiers + reload stores via ctx.gatewayReloadFromDisk + sessions upsertées
//   depuis state.db du snapshot via le store).
// - src/core/db.js : openStateDb(dataDir, { onBeforeMigrate }) — hook appelé AVANT chaque
//   migration d'une base PRÉ-EXISTANTE (fromVersion > 0), HORS transaction (VACUUM INTO interdit
//   dans une tx) ; un hook qui throw annule la migration (fail-closed). Le core n'importe pas
//   la feature : le callback arrive en option (câblé par server.js vers createSnapshot).
// - server.js : (a) onBeforeMigrate câblé vers createSnapshot('pre-migrate-…'), (c) au boot,
//   appVersion du dernier manifest ≠ package.json → createSnapshot('app-upgrade').
//   (b) POST /api/backup/restore déclenche createSnapshot('pre-restore') (remplace l'ancien
//   snapshotBeforeRestore).
//
// Tests : boot du VRAI server.js en fils (faux binaire vibe, TMPDIR isolé = homeDir de test,
// port aléatoire 17000–17499 + retry — contrat §49.1) pour les routes, plus un test in-process
// pour le hook db.js. Aucun vrai run vibe, aucune donnée réelle.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p5a-snap.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as dbMod from '../src/core/db.js';
import * as storeMod from '../src/core/store.js';

const { openStateDb, MIGRATIONS } = dbMod;
const { createStore } = storeMod;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'P5AS' + 'k'.repeat(28); // token unique à ce fichier (32 car.)
const RE_SNAP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

/* ---------- faux binaire vibe headless (jamais de vrai run) ---------- */
function writeFakeVibe(base, delayMs = 0) {
  const log = path.join(base, 'vibe-argv.log');
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      "import fs from 'node:fs';\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n` +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\n' +
      `const delay = ${delayMs};\n` +
      'const done = () => { emit({ id: "e1", sessionId: "fake-sess-p5a", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" }); };\n' +
      'if (delay > 0) setTimeout(done, delay); else done();\n',
    { mode: 0o755 }
  );
  return { bin: p, log };
}

/* ---------- boot du vrai serveur (port aléatoire 17000–17499 + retry, ownership /api/meta) ---------- */
async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error(`boot timeout port ${port}`);
    }
    await sleep(150);
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = randomPort(); // contrat §49.1 : 17000–17499 + retry
    try {
      return await bootServerOnce(base, env, port);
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

/**
 * Boot un vrai serveur (faux vibe, TMPDIR isolé). `reboot()` relance le serveur sur le MÊME
 * TMPDIR (mêmes data/), pour tester les déclencheurs au boot (app-upgrade).
 */
async function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5a-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fake = writeFakeVibe(base, opts.vibeDelayMs || 0);
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fake.bin,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0', // déterministe : pas de mini-run de titrage
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600', // pas de poll pendant le test
    VIBECODEWEB_PAIRING: '0', // barrière pairing désactivée : le test ne porte pas sur le gate
  };
  let cur = await bootServerRetry(base, env);
  const h = {
    base,
    env,
    fake,
    data: () => path.join(base, 'data'),
    snapsRoot: () => path.join(base, 'data', 'state-snapshots'),
    get srv() { return cur.srv; },
    get port() { return cur.port; },
    api: (m, p, b) => apiFn(cur.port)(m, p, b),
    reboot: async () => {
      try { cur.srv.kill('SIGKILL'); } catch { /* ignore */ }
      await sleep(250);
      cur = await bootServerRetry(base, env);
      return cur;
    },
  };
  t.after(async () => {
    try { cur.srv.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return h;
}

function snapDirs(h) {
  try {
    return fs.readdirSync(h.snapsRoot()).filter((d) => RE_SNAP_ID.test(d));
  } catch { return []; }
}

/* ============ Test 1 — POST /api/snapshots : snapshot complet, manifest sha256 vérifiables,
   state.db intègre, profils copiés, perms 0700/0600, GET /api/snapshots, auth/CSRF ============ */

test('P5.1 — POST /api/snapshots crée un snapshot complet (manifest sha256 vérifiables, state.db intègre relu via openStateDb, profils, perms) et GET /api/snapshots le liste', async (t) => {
  const h = await setup(t);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  // profil avec mémoire + SOUL.md (copié par le snapshot)
  const prof = path.join(h.base, 'home', 'profiles', 'p5prof');
  fs.mkdirSync(path.join(prof, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(prof, 'profile.toml'), 'name = "p5prof"\n');
  fs.writeFileSync(path.join(prof, 'memory', 'MEMORY.md'), '§ entrée mémoire P5A\n');
  fs.writeFileSync(path.join(prof, 'SOUL.md'), '# SOUL p5a\n');
  // gateway.json sur disque (sera copié + relu par le hook au restore)
  fs.writeFileSync(
    path.join(h.data(), 'gateway.json'),
    JSON.stringify({ telegram: { enabled: false, initialized: true, lastUpdateId: 42, lastMessageId: null, lastTs: null, chats: {} } }, null, 2)
  );

  // session écrite AVANT le snapshot (doit être relisible depuis state.db du snapshot)
  const sess = await h.api('POST', '/api/sessions', { title: 'p5a-snap' });
  assert.equal(sess.status, 201, sess.text);
  const sid = sess.json.session.id;

  // auth (401 sans token) + CSRF (403 sans X-Requested-With sur POST)
  const noauth = await fetch(`http://127.0.0.1:${h.port}/api/snapshots`);
  assert.equal(noauth.status, 401, 'GET /api/snapshots sans auth → 401');
  const nocsrf = await fetch(`http://127.0.0.1:${h.port}/api/snapshots`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(nocsrf.status, 403, 'POST /api/snapshots sans X-Requested-With → 403');

  // création manuelle
  const r = await h.api('POST', '/api/snapshots', { reason: 'test-manuel' });
  assert.equal(r.status, 201, r.text);
  const id = r.json.snapshot.id;
  assert.match(id, RE_SNAP_ID, 'id = ts horodaté safe');
  assert.equal(r.json.snapshot.reason, 'test-manuel');
  assert.equal(r.json.snapshot.manifestOk, true);
  const snapDir = path.join(h.snapsRoot(), id);

  // perms : dossiers 0700, fichiers 0600
  assert.equal(fs.statSync(h.snapsRoot()).mode & 0o777, 0o700, 'racine state-snapshots en 0700');
  assert.equal(fs.statSync(snapDir).mode & 0o777, 0o700, 'dossier snapshot en 0700');
  for (const f of ['state.db', 'manifest.json', 'gateway.json']) {
    assert.equal(fs.statSync(path.join(snapDir, f)).mode & 0o777, 0o600, `${f} en 0600`);
  }

  // manifest complet P5.1
  const manifest = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.appVersion, pkg.version, 'appVersion depuis package.json');
  assert.equal(manifest.reason, 'test-manuel');
  assert.equal(manifest.schemaVersion, MIGRATIONS.length, 'schemaVersion = PRAGMA user_version atteint');
  assert.ok(manifest.createdAt);
  assert.ok(manifest.files['state.db'] > 0, 'state.db listé dans le manifest');
  assert.ok(manifest.files['gateway.json'] > 0, 'data/*.json copiés');
  assert.ok(!('sessions.json' in manifest.files), 'sessions.json jamais snapshotté (P2.10b)');
  assert.ok(manifest.files['profiles/p5prof/memory/MEMORY.md'] > 0, 'mémoire du profil copiée');
  assert.ok(manifest.files['profiles/p5prof/SOUL.md'] > 0, 'SOUL.md copié');
  // sha256 vérifiables (recalculés à la main)
  for (const [rel, size] of Object.entries(manifest.files)) {
    const f = path.join(snapDir, rel);
    assert.equal(fs.statSync(f).size, size, `taille de ${rel}`);
    const hex = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    assert.equal(manifest.sha256[rel], hex, `sha256 de ${rel}`);
  }
  // contenu profil identique
  assert.equal(fs.readFileSync(path.join(snapDir, 'profiles/p5prof/memory/MEMORY.md'), 'utf8'), '§ entrée mémoire P5A\n');
  assert.equal(fs.readFileSync(path.join(snapDir, 'profiles/p5prof/SOUL.md'), 'utf8'), '# SOUL p5a\n');

  // state.db du snapshot intègre : copié dans un tmp, ouvert avec openStateDb, session relue via le store
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5a-copy-'));
  try {
    fs.copyFileSync(path.join(snapDir, 'state.db'), path.join(copyDir, 'state.db'));
    const sdb = openStateDb(copyDir);
    try {
      const st = createStore(copyDir, { db: sdb });
      const s = st.getSession(sid);
      assert.ok(s, 'session écrite avant le snapshot relue depuis state.db du snapshot');
      assert.equal(s.title, 'p5a-snap');
      const ic = sdb.db.prepare('PRAGMA integrity_check').get();
      assert.equal(String(ic.integrity_check || ic[Object.keys(ic)[0]]), 'ok', 'integrity_check ok sur la copie');
    } finally {
      sdb.close();
    }
  } finally {
    try { fs.rmSync(copyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // GET /api/snapshots → liste avec les champs du contrat
  const list = await h.api('GET', '/api/snapshots');
  assert.equal(list.status, 200, list.text);
  const found = list.json.snapshots.find((s) => s.id === id);
  assert.ok(found, 'snapshot présent dans la liste');
  assert.equal(found.reason, 'test-manuel');
  assert.equal(found.appVersion, pkg.version);
  assert.equal(found.schemaVersion, manifest.schemaVersion);
  assert.equal(found.manifestOk, true);
  assert.ok(found.size >= manifest.files['state.db'], 'size = taille totale');
  assert.ok(found.createdAt);
});

/* ============ Test 2 — rotation : 7 snapshots → 5 conservés ============ */

test('P5.1 — rotation : 7 snapshots créés → seuls les 5 derniers sont conservés (le plus récent gardé)', async (t) => {
  const h = await setup(t);
  const ids = [];
  for (let i = 0; i < 7; i++) {
    const r = await h.api('POST', '/api/snapshots', { reason: `rot-${i}` });
    assert.equal(r.status, 201, r.text);
    ids.push(r.json.snapshot.id);
    await sleep(5); // ts distincts
  }
  const dirs = snapDirs(h);
  assert.equal(dirs.length, 5, `rotation garde 5 snapshots (reçu ${dirs.length}: ${dirs.join(',')})`);
  assert.ok(dirs.includes(ids[6]), 'le plus récent est conservé');
  assert.ok(!dirs.includes(ids[0]) && !dirs.includes(ids[1]), 'les plus anciens sont supprimés');
  const list = await h.api('GET', '/api/snapshots');
  assert.equal(list.json.snapshots.length, 5, 'GET /api/snapshots reflète la rotation');
  assert.equal(list.json.snapshots[0].id, ids[6], 'liste triée du plus récent au plus ancien');
});

/* ============ Test 3 — restore d'un snapshot : données revenues, hook gateway, pre-restore ============ */

test('P5.1 — POST /api/snapshots/:id/restore : session revenue (relue via le store), gatewayReloaded via le hook, snapshot pre-restore créé ; 404 id inconnu/traversée', async (t) => {
  const h = await setup(t);
  // gateway.json sur disque → le hook ctx.gatewayReloadFromDisk le relit (gatewayReloaded=true)
  fs.writeFileSync(
    path.join(h.data(), 'gateway.json'),
    JSON.stringify({ telegram: { enabled: false, initialized: true, lastUpdateId: 77, lastMessageId: null, lastTs: null, chats: {} } }, null, 2)
  );
  const sess = await h.api('POST', '/api/sessions', { title: 'avant-snap' });
  assert.equal(sess.status, 201, sess.text);
  const sid = sess.json.session.id;
  const snap = await h.api('POST', '/api/snapshots', { reason: 'avant-suppr' });
  assert.equal(snap.status, 201, snap.text);
  const id = snap.json.snapshot.id;

  // divergence : la session est supprimée après le snapshot
  const del = await h.api('DELETE', `/api/sessions/${sid}`);
  assert.equal(del.status, 200, del.text);
  assert.equal((await h.api('GET', `/api/sessions/${sid}`)).status, 404, 'session supprimée avant restore');

  // restore du snapshot
  const rs = await h.api('POST', `/api/snapshots/${id}/restore`, {});
  assert.equal(rs.status, 200, rs.text);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.source, id);
  assert.ok(rs.json.restored.sessions >= 1, 'sessions réinsérées depuis state.db du snapshot');
  assert.equal(rs.json.restored.gatewayReloaded, true, 'hook ctx.gatewayReloadFromDisk appelé (gateway.json relu depuis le disque)');
  assert.match(rs.json.snapshot, /^state-snapshots\//, 'snapshot pre-restore renvoyé');

  // la session est revenue (relue via le store)
  const back = await h.api('GET', `/api/sessions/${sid}`);
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.session.title, 'avant-snap', 'données revenues après restore du snapshot');
  const all = await h.api('GET', '/api/sessions');
  assert.ok(all.json.sessions.some((s) => s.id === sid), 'session listée après restore');

  // le snapshot pre-restore existe avec reason 'pre-restore' et un manifest complet
  const preId = rs.json.snapshot.split('/')[1];
  const list = await h.api('GET', '/api/snapshots');
  const pre = list.json.snapshots.find((s) => s.id === preId);
  assert.ok(pre, 'snapshot pre-restore listé');
  assert.equal(pre.reason, 'pre-restore');
  assert.equal(pre.manifestOk, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(h.snapsRoot(), preId, 'manifest.json'), 'utf8'));
  assert.ok(manifest.sha256 && manifest.sha256['state.db'], 'manifest pre-restore : sha256 présents');
  assert.ok(manifest.appVersion && Number.isInteger(manifest.schemaVersion), 'manifest pre-restore : appVersion + schemaVersion');

  // 404 si id inconnu + jamais de path traversal (id validé RE_SNAP_ID)
  const nf = await h.api('POST', '/api/snapshots/zzz-inconnu/restore', {});
  assert.equal(nf.status, 404, nf.text);
  const trav = await h.api('POST', '/api/snapshots/..%2F..%2F..%2Fetc/restore', {});
  assert.equal(trav.status, 404, `traversée → 404 (reçu ${trav.status})`);
  const trav2 = await h.api('POST', '/api/snapshots/%2E%2E/restore', {});
  assert.equal(trav2.status, 404, '« .. » encodé → 404');
});

/* ============ Test 4 — sha256 corrompu → 422 (avant toute mutation) ============ */

test('P5.1 — restore d\'un snapshot dont un sha256 est corrompu → 422 (et aucun snapshot pre-restore créé)', async (t) => {
  const h = await setup(t);
  await h.api('POST', '/api/sessions', { title: 'p5a-422' });
  const snap = await h.api('POST', '/api/snapshots', { reason: 'avant-corruption' });
  assert.equal(snap.status, 201, snap.text);
  const id = snap.json.snapshot.id;
  const snapDir = path.join(h.snapsRoot(), id);
  // corrompt le dernier octet de state.db (taille identique → seule la vérification sha256 peut voir)
  const f = path.join(snapDir, 'state.db');
  const fd = fs.openSync(f, 'r+');
  const st = fs.fstatSync(fd);
  fs.writeSync(fd, Buffer.from([0xff]), 0, 1, st.size - 1);
  fs.closeSync(fd);

  const before = (await h.api('GET', '/api/snapshots')).json.snapshots.length;
  const rs = await h.api('POST', `/api/snapshots/${id}/restore`, {});
  assert.equal(rs.status, 422, `sha256 invalide → 422 (reçu ${rs.status}: ${rs.text})`);
  assert.equal(rs.json.error, 'integrity');
  const after = (await h.api('GET', '/api/snapshots')).json.snapshots.length;
  assert.equal(after, before, '422 avant toute mutation : aucun snapshot pre-restore créé');
});

/* ============ Test 5 — boot : appVersion du dernier manifest ≠ package.json → snapshot app-upgrade ============ */

test('P5.1 — au boot, si appVersion du dernier manifest ≠ package.json → snapshot reason=app-upgrade (pas de doublon au boot suivant)', async (t) => {
  const h = await setup(t);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const snap = await h.api('POST', '/api/snapshots', { reason: 'avant-upgrade' });
  assert.equal(snap.status, 201, snap.text);
  const id = snap.json.snapshot.id;
  // simule un snapshot posé par une ANCIenne version de l'app (manifest seul touché : il n'est
  // pas dans files/sha256, l'intégrité du snapshot n'est pas en jeu)
  const mFile = path.join(h.snapsRoot(), id, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mFile, 'utf8'));
  m.appVersion = '0.0.0-p5a-old';
  fs.writeFileSync(mFile, JSON.stringify(m, null, 2));

  await h.reboot(); // même dataDir, nouveau port
  const list = await h.api('GET', '/api/snapshots');
  assert.equal(list.status, 200, list.text);
  const up = list.json.snapshots.find((s) => s.reason === 'app-upgrade');
  assert.ok(up, 'snapshot app-upgrade créé au boot après changement de version');
  assert.equal(up.appVersion, pkg.version, 'le snapshot app-upgrade porte la version courante');
  assert.equal(list.json.snapshots[0].id, up.id, 'app-upgrade = snapshot le plus récent');

  await h.reboot(); // 2e boot : plus de différence → pas de doublon
  const list2 = await h.api('GET', '/api/snapshots');
  assert.equal(list2.json.snapshots.filter((s) => s.reason === 'app-upgrade').length, 1, 'pas de doublon au 2e boot');
});

/* ============ Test 6 — POST /api/backup/restore déclenche un snapshot pre-restore (createSnapshot) ============ */

test('P5.1 — POST /api/backup/restore prend d\'abord un snapshot reason=pre-restore (manifest complet P5.1)', async (t) => {
  const h = await setup(t);
  await h.api('POST', '/api/sessions', { title: 'p5a-pre-restore' });
  const rs = await h.api('POST', '/api/backup/restore', { format: 'vibecodeweb-backup', version: 1, data: {} });
  assert.equal(rs.status, 200, rs.text);
  assert.match(rs.json.snapshot, /^state-snapshots\//, 'snapshot pre-restore renvoyé');
  const id = rs.json.snapshot.split('/')[1];
  assert.match(id, RE_SNAP_ID);
  const list = await h.api('GET', '/api/snapshots');
  const pre = list.json.snapshots.find((s) => s.id === id);
  assert.ok(pre, 'snapshot pre-restore listé via GET /api/snapshots');
  assert.equal(pre.reason, 'pre-restore');
  assert.equal(pre.manifestOk, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(h.snapsRoot(), id, 'manifest.json'), 'utf8'));
  assert.ok(manifest.files['state.db'] > 0, 'state.db dans le manifest');
  assert.ok(manifest.sha256 && typeof manifest.sha256['state.db'] === 'string' && manifest.sha256['state.db'].length === 64, 'sha256 64 hex');
  assert.ok(manifest.appVersion, 'appVersion présent');
  assert.ok(Number.isInteger(manifest.schemaVersion), 'schemaVersion entier');
});

/* ============ Test 7 — snapshot pendant un run actif : base copiée intègre (VACUUM INTO) ============ */

test('P5.1 — snapshot pendant un run actif : state.db copié intègre (VACUUM INTO, busy_timeout)', async (t) => {
  const h = await setup(t, { vibeDelayMs: 1200 }); // le faux vibe émet après 1,2 s : run actif
  const sess = await h.api('POST', '/api/sessions', { title: 'p5a-run' });
  assert.equal(sess.status, 201, sess.text);
  const sid = sess.json.session.id;
  const msg = await h.api('POST', `/api/sessions/${sid}/messages`, { text: 'hello p5a' });
  assert.equal(msg.status, 202, msg.text); // run lancé (faux vibe)
  // snapshot pendant que le run est actif
  const snap = await h.api('POST', '/api/snapshots', { reason: 'pendant-run' });
  assert.equal(snap.status, 201, snap.text);
  const id = snap.json.snapshot.id;
  const manifest = JSON.parse(fs.readFileSync(path.join(h.snapsRoot(), id, 'manifest.json'), 'utf8'));
  assert.equal(snap.json.snapshot.manifestOk, true);
  assert.ok(manifest.files['state.db'] > 0);
  // la copie est une base SQLite intègre (header + integrity_check), ouvrable telle quelle
  const snapDb = path.join(h.snapsRoot(), id, 'state.db');
  assert.equal(fs.readFileSync(snapDb).subarray(0, 16).toString('latin1'), 'SQLite format 3\0', 'header SQLite valide');
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5a-run-'));
  try {
    fs.copyFileSync(snapDb, path.join(copyDir, 'state.db'));
    const con = new DatabaseSync(path.join(copyDir, 'state.db'), { readOnly: true });
    const ic = con.prepare('PRAGMA integrity_check').get();
    assert.equal(String(Object.values(ic)[0]), 'ok', 'integrity_check ok sur la copie prise pendant le run');
    con.close();
  } finally {
    try { fs.rmSync(copyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  await h.api('POST', `/api/sessions/${sid}/stop`, {}); // tue le run du faux vibe
});

/* ============ Test 8 (in-process) — db.js : hook onBeforeMigrate avant chaque migration d'une base
   existante (hors tx), jamais sur base neuve, fail-closed si le hook throw ============ */

test('db.js — onBeforeMigrate : appelé avant chaque migration d\'une base pré-existante (hors tx), pas sur base neuve, fail-closed si le hook throw', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5a-db-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

  // base neuve : création du schéma initial → AUCUN appel de hook (fromVersion 0)
  let calls = [];
  let h = openStateDb(dir, { onBeforeMigrate: (info) => calls.push({ fromVersion: info.fromVersion, toVersion: info.toVersion }) });
  assert.equal(h.userVersion, MIGRATIONS.length);
  assert.equal(calls.length, 0, 'base neuve : pas de hook avant la création initiale du schéma');
  h.close();

  // on repasse la base à v(N-1) : le prochain openStateDb applique UNE migration → hook appelé UNE fois
  const raw = new DatabaseSync(path.join(dir, 'state.db'));
  raw.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
  raw.close();
  calls = [];
  h = openStateDb(dir, { onBeforeMigrate: (info) => calls.push({ fromVersion: info.fromVersion, toVersion: info.toVersion }) });
  assert.equal(h.userVersion, MIGRATIONS.length, 'migration appliquée');
  assert.equal(calls.length, 1, 'une migration pendante → un appel de hook (avant la migration)');
  assert.equal(calls[0].fromVersion, MIGRATIONS.length - 1);
  assert.equal(calls[0].toVersion, MIGRATIONS.length);
  h.close();

  // hook qui throw → openStateDb échoue (fail-closed) et la migration N'est PAS appliquée
  const raw2 = new DatabaseSync(path.join(dir, 'state.db'));
  raw2.exec(`PRAGMA user_version = ${MIGRATIONS.length - 2}`);
  raw2.close();
  assert.throws(
    () => openStateDb(dir, { onBeforeMigrate: () => { throw new Error('snapshot KO'); } }),
    /snapshot KO/,
    'un hook qui throw annule la migration (fail-closed)'
  );
  const chk = new DatabaseSync(path.join(dir, 'state.db'), { readOnly: true });
  assert.equal(Number(chk.prepare('PRAGMA user_version').get().user_version), MIGRATIONS.length - 2, 'migration non appliquée après échec du hook');
  chk.close();

  // sans option → comportement inchangé (rétro-compat openStateDb(dataDir))
  const h2 = openStateDb(dir);
  assert.equal(h2.userVersion, MIGRATIONS.length, 'openStateDb(dataDir) sans opts migre normalement');
  h2.close();
});

/* ============ Notes de l'agent (state.db v6) : export / restore de bundle / restore de snapshot ============ */
test('notes — export de bundle, restore de snapshot (note supprimée revenue), restore de bundle (upsert, invalide → 400)', async (t) => {
  const { addNote, removeNote, getNote } = await import('../src/core/notes.js');
  const h = await setup(t);
  // l'agent écrit via le pont MCP dans le même state.db (WAL multi-process) : on fait pareil
  const side = openStateDb(h.data());
  t.after(() => { try { side.close(); } catch { /* ignore */ } });
  const n = addNote(side, { profile: 'neo', title: 'Rapport de veille', body: 'Contenu détaillé du rapport.', tags: ['veille'] });

  const exp = await h.api('GET', '/api/backup/export');
  assert.equal(exp.status, 200, exp.text);
  assert.ok(Array.isArray(exp.json.data.notes), 'data.notes exporté');
  assert.deepEqual(exp.json.data.notes.map((x) => x.id), [n.id]);

  const snap = await h.api('POST', '/api/snapshots', { reason: 'avant-suppr-note' });
  assert.equal(snap.status, 201, snap.text);
  assert.equal(removeNote(side, 'neo', n.id), true);
  const rs = await h.api('POST', `/api/snapshots/${snap.json.snapshot.id}/restore`);
  assert.equal(rs.status, 200, rs.text);
  assert.equal(getNote(side, 'neo', n.id).body, 'Contenu détaillé du rapport.', 'note revenue du snapshot');
  assert.equal(rs.json.restored.notes, 1, rs.text);

  const bundle = exp.json;
  bundle.data.notes[0].body = 'Version restaurée depuis le bundle.';
  const rb = await h.api('POST', '/api/backup/restore', bundle);
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.json.restored.notes, 1);
  assert.equal(getNote(side, 'neo', n.id).body, 'Version restaurée depuis le bundle.');

  bundle.data.notes[0].body = 'fuite ghp_abcdefghijklmnopqrstuvwx';
  const bad = await h.api('POST', '/api/backup/restore', bundle);
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /data\.notes\[0\]/);
  assert.equal(getNote(side, 'neo', n.id).body, 'Version restaurée depuis le bundle.', 'rien écrit sur bundle invalide');
});
