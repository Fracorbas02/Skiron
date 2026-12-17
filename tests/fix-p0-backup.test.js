// tests/fix-p0-backup.test.js — P0-2 (CONTRACT-P0.md) : la rotation déclenchée par le snapshot
// pre-restore supprimait le snapshot SOURCE en cours de restauration.
//
// Bug : la route POST /api/snapshots/:id/restore fait createSnapshot('pre-restore') PUIS
// applySnapshot(snapDir). Or createSnapshot appelle rotateSnapshots qui ne garde que les
// SNAPSHOT_KEEP=5 plus récents : si on restaure le plus ancien snapshot, la rotation le
// supprimait AVANT qu'applySnapshot ne le lise → ENOENT (500) + perte définitive du snapshot.
//
// Fix (choix documenté dans src/features/backup.js) : createSnapshot accepte un 3e paramètre
// OPTIONNEL keepSourceId, passé en keepId supplémentaire à rotateSnapshots ; la route restore
// y passe l'id source. Rétro-compatible : les appelants existants (server.js, tests) appellent
// createSnapshot(ctx, reason) à 2 args et sont inchangés. La protection ne vaut que pour la
// rotation du restore en cours : au snapshot suivant, la rotation normale reprise ses droits.
//
// Tests (in-process, zéro boot serveur — même pattern que tests/fix-p3cbackup.test.js test 2 :
// faux ctx.app qui capture les routes enregistrées par register(), handler wrappé appelé
// directement avec auth + CSRF simulés ; snapshots créés via createSnapshot exporté, comme
// tests/fix-p5c-fixes.test.js test 1) :
//  1. 6 snapshots créés (rotation → 5 conservés) → restore du PLUS ANCIEN restant via la route
//     → 200, source préservé (dossier + manifest toujours là), contenu restauré sur disque.
//     Sans le fix : 500 (ENOENT) et le dossier source définitivement supprimé.
//  2. la protection est temporaire : un snapshot créé APRÈS le restore rotate normalement et
//     supprime l'ancien source (hors des 5 plus récents, il a été appliqué entre-temps).
//  3. non-régression : createSnapshot(ctx, reason) à 2 args (appel historique) rotate toujours
//     à 5, et le restore d'un snapshot RÉCENT (déjà dans les 5) est inchangé.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p0-backup.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as backupMod from '../src/features/backup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RE_SNAP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- faux ctx minimal (pattern tests/fix-p3cbackup.test.js test 2) ---------- */
// app qui capture les routes, config sur un TMPDIR isolé, store vide (tous les appels store de
// backup.js sont gardés par des typeof), auth OK, logger muet. Pas de state.db : les snapshots
// ne contiennent que data/*.json + manifest — suffisant pour reproduire le bug (l'ENOENT de
// applySnapshot survient sur la 1re lecture de fichier du source supprimé).
function makeCtx(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const homeDir = path.join(dir, 'home');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const routes = { get: {}, post: {} };
  const ctx = {
    app: {
      get: (p, h) => { routes.get[p] = h; },
      post: (p, h) => { routes.post[p] = h; },
      put() {}, patch() {}, delete() {},
    },
    config: { homeDir, dataDir, allowedDirs: [dir], projectRoot: ROOT },
    store: {},
    logger: { info() {}, warn() {}, error() {}, audit() {} },
    auth: { authenticate: () => true },
  };
  backupMod.register(ctx);
  return { dir, homeDir, dataDir, ctx, routes };
}

function mkRes() {
  return {
    status: 0,
    body: null,
    writeHead(s) { this.status = s; },
    end(b) { this.body = b; },
  };
}

// appelle la route POST /api/snapshots/:id/restore via son handler wrappé (auth + CSRF simulés)
async function callRestore(routes, id) {
  const handler = routes.post['/api/snapshots/:id/restore'];
  assert.equal(typeof handler, 'function', 'route POST /api/snapshots/:id/restore enregistrée');
  const res = mkRes();
  await handler({
    req: { headers: { 'x-requested-with': 'vibecodeweb' } },
    res,
    params: { id },
    query: {},
    ip: '127.0.0.1',
    body: {},
  });
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* ignore */ }
  return { status: res.status, json, text: String(res.body) };
}

// ids de snapshots présents (tri lexicographique = chrono sur les ts ISO)
function snapIds(dataDir) {
  try {
    return fs.readdirSync(path.join(dataDir, backupMod.SNAPSHOT_DIR)).filter((d) => RE_SNAP_ID.test(d)).sort();
  } catch { return []; }
}

/* ============ Test 1 — le bug P0-2 : restore du plus ancien snapshot ============ */

test('P0-2 — 6 snapshots → restore du plus ancien restant : 200, source NON supprimé par la rotation du pre-restore, contenu restauré', async (t) => {
  const { dataDir, ctx, routes } = makeCtx(t, 'skiron-p0-backup-');
  const settingsFile = path.join(dataDir, 'settings.json');

  // 6 snapshots → la rotation n'en garde que 5 (comportement normal, SNAPSHOT_KEEP=5)
  const ids = [];
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(settingsFile, JSON.stringify({ marker: `snap-${i}` }, null, 2), { mode: 0o600 });
    ids.push(backupMod.createSnapshot(ctx, `rot-${i}`).id);
    await sleep(10); // ts distincts (ids tri lexicographique = chrono)
  }
  const left = snapIds(dataDir);
  assert.equal(left.length, 5, `rotation normale : 6 créés → 5 conservés (reçu ${left.length})`);
  const oldest = left[0]; // le plus ancien ENCORE présent (ids[0] a déjà été roté à la création du 6e)
  assert.equal(oldest, ids[1], 'le plus ancien restant = 2e snapshot créé (le 1er a été roté)');

  // état live divergent : le restore doit remettre le marqueur du snapshot source ('snap-2')
  fs.writeFileSync(settingsFile, JSON.stringify({ marker: 'live-avant-restore' }, null, 2), { mode: 0o600 });

  // restore du plus ancien via la VRAIE route (handler wrappé de register)
  const rs = await callRestore(routes, oldest);
  assert.equal(rs.status, 200, `restore du plus ancien → 200 (reçu ${rs.status}: ${rs.text}) — sans le fix P0-2 : 500, la rotation du pre-restore ayant supprimé la source avant applySnapshot (ENOENT)`);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.source, oldest, 'source = le snapshot restauré');
  assert.match(rs.json.snapshot, /^state-snapshots\//, 'snapshot pre-restore créé (filet)');
  assert.ok(rs.json.restored.dataFiles >= 1, 'fichiers du source appliqués');

  // le snapshot source N'A PAS été supprimé par la rotation du pre-restore
  const srcDir = path.join(dataDir, backupMod.SNAPSHOT_DIR, oldest);
  assert.ok(fs.existsSync(srcDir), 'dossier du snapshot source toujours présent après le restore (sans le fix : supprimé définitivement)');
  assert.ok(fs.existsSync(path.join(srcDir, 'manifest.json')), 'manifest du source toujours présent');
  assert.ok(snapIds(dataDir).includes(oldest), 'le source est toujours listé dans state-snapshots');

  // le restore a bien APPLIQUÉ le source : settings.json sur disque = marqueur du source
  const restored = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(restored.marker, 'snap-2', `contenu du source restauré sur disque (reçu « ${restored.marker} »)`);
});

/* ============ Test 2 — la protection keepId ne vaut que pour la rotation du restore ============ */

test('P0-2 — protection temporaire : un snapshot créé APRÈS le restore rotate normalement et supprime l\'ancien source', async (t) => {
  const { dataDir, ctx, routes } = makeCtx(t, 'skiron-p0-backup2-');
  const settingsFile = path.join(dataDir, 'settings.json');

  const ids = [];
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(settingsFile, JSON.stringify({ marker: `snap-${i}` }, null, 2), { mode: 0o600 });
    ids.push(backupMod.createSnapshot(ctx, `rot-${i}`).id);
    await sleep(10);
  }
  const oldest = snapIds(dataDir)[0];
  const rs = await callRestore(routes, oldest);
  assert.equal(rs.status, 200, rs.text);
  assert.ok(snapIds(dataDir).includes(oldest), 'source préservé pendant le restore');

  // un snapshot créé APRÈS le restore (appel à 2 args, rotation SANS keepId source) : l'ancien
  // source, hors des 5 plus récents, est roté normalement — la protection était bien scopée au
  // restore en cours (le source a été appliqué entre-temps, rien n'est perdu)
  const s = backupMod.createSnapshot(ctx, 'apres-restore');
  const leftAfter = snapIds(dataDir);
  assert.ok(leftAfter.includes(s.id), 'le nouveau snapshot est conservé');
  assert.ok(!leftAfter.includes(oldest), `l'ancien source est roté par la rotation suivante (restants: ${leftAfter.join(',')})`);
  assert.equal(leftAfter.length, 5, `rotation revenue à 5 snapshots (reçu ${leftAfter.length})`);
});

/* ============ Test 3 — non-régression : appel historique à 2 args + restore d'un snapshot récent ============ */

test('P0-2 — non-régression : createSnapshot(ctx, reason) à 2 args rotate toujours à 5 ; restore d\'un snapshot récent inchangé', async (t) => {
  const { dataDir, ctx, routes } = makeCtx(t, 'skiron-p0-backup3-');
  const settingsFile = path.join(dataDir, 'settings.json');

  // appel historique à 2 args (comme server.js onBeforeMigrate / app-upgrade) : inchangé
  const ids = [];
  for (let i = 1; i <= 7; i++) {
    fs.writeFileSync(settingsFile, JSON.stringify({ marker: `snap-${i}` }, null, 2), { mode: 0o600 });
    ids.push(backupMod.createSnapshot(ctx, `rot-${i}`).id);
    await sleep(10);
  }
  const left = snapIds(dataDir);
  assert.equal(left.length, 5, `7 snapshots créés avec l'appel à 2 args → 5 conservés (reçu ${left.length})`);
  assert.ok(!left.includes(ids[0]) && !left.includes(ids[1]), 'les 2 plus anciens sont rotés');

  // restore du plus RÉCENT (déjà dans les 5 gardés) : comportement identique à avant le fix
  const newest = left[left.length - 1];
  assert.equal(newest, ids[6], 'le plus récent restant = 7e snapshot créé');
  fs.writeFileSync(settingsFile, JSON.stringify({ marker: 'live-divergent' }, null, 2), { mode: 0o600 });
  const rs = await callRestore(routes, newest);
  assert.equal(rs.status, 200, rs.text);
  assert.equal(rs.json.ok, true);
  assert.equal(rs.json.source, newest);
  const restored = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(restored.marker, 'snap-7', `contenu du snapshot récent restauré (reçu « ${restored.marker} »)`);
});
