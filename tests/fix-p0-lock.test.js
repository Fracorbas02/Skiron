// tests/fix-p0-lock.test.js — P0-3 (CONTRACT-P0) : withLockSync gèle la boucle d'événements
// (sleepSync = Atomics.wait sur le thread principal, polling toutes les 20 ms jusqu'à
// timeoutMs=8000, appelé depuis le timer outbox toutes les 2 s et des handlers HTTP → sous
// contention, tout le service gèle).
//
// Fix vérifié ici :
//   - NOUVELLE variante async withLock(lockPath, fn, opts) : attente entre polls = setTimeout
//     promisifié → la boucle d'événements n'est PAS bloquée (un setInterval continue de
//     ticker pendant l'attente du lock) ; fn sync ou async attendue SOUS le verrou ;
//   - withLockSync STRICTEMENT compatible (même signature, même comportement, même message
//     de timeout, mêmes règles F1) + refuse explicitement les fn async (throw AsyncFunction) ;
//   - les deux variantes partagent le MÊME mutex cross-process (même fichier lock).
//
// Lancer : node --test tests/fix-p0-lock.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withLock, withLockSync } from '../src/core/lock.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ctx(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p0-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir };
}

// écrit un fichier lock « étranger » (autre détenteur) ; ageMs > 0 vieillit le mtime pour
// simuler un lock périmé (> staleMs). raw = contenu legacy illisible éventuel.
function foreignLock(lockPath, { pid = process.pid, host = os.hostname(), ageMs = 0, raw = null } = {}) {
  fs.writeFileSync(lockPath, raw ?? JSON.stringify({ pid, host, at: Date.now() - ageMs }));
  if (ageMs > 0) {
    const old = new Date(Date.now() - ageMs);
    fs.utimesSync(lockPath, old, old);
  }
}

test('P0-3 withLockSync — comportement sync strictement inchangé (valeur, identité, relâché, message de timeout)', (t) => {
  const { dir } = ctx(t);
  const lock = path.join(dir, 'a.lock');
  // fn sync : valeur retournée, identité {pid,host} écrite à la prise, lock relâché après
  let seen = null;
  const r = withLockSync(lock, () => {
    seen = fs.readFileSync(lock, 'utf8');
    return 'ok';
  });
  assert.equal(r, 'ok');
  const info = JSON.parse(seen);
  assert.equal(info.pid, process.pid);
  assert.equal(info.host, os.hostname());
  assert.ok(!fs.existsSync(lock), 'lock relâché en finally');
  // erreur dans fn → lock quand même relâché
  assert.throws(() => withLockSync(lock, () => { throw new Error('boom'); }), /boom/);
  assert.ok(!fs.existsSync(lock), 'lock relâché même sur erreur');
  // contention (lock frais détenu par un pid vivant) → timeout avec le MÊME message qu'avant
  foreignLock(lock);
  assert.throws(
    () => withLockSync(lock, () => {}, { timeoutMs: 150 }),
    (e) => e.message.startsWith('withLockSync: délai dépassé (150 ms) pour ')
  );
  assert.ok(fs.existsSync(lock), 'lock étranger intact (pas de vol d’un détenteur vivant)');
});

test('P0-3 withLockSync — refuse explicitement une fn async (throw si AsyncFunction)', (t) => {
  const { dir } = ctx(t);
  const lock = path.join(dir, 'b.lock');
  assert.throws(
    () => withLockSync(lock, async () => 42),
    (e) => /fn async refusée/.test(e.message) && /withLock/.test(e.message)
  );
  assert.ok(!fs.existsSync(lock), 'garde-fou AVANT toute prise de lock : aucun fichier créé');
  // une fn sync reste acceptée (pas de faux positif du garde-fou)
  assert.equal(withLockSync(lock, () => 'sync-ok'), 'sync-ok');
  assert.ok(!fs.existsSync(lock));
});

test('P0-3 withLock — ne bloque PAS la boucle d’événements pendant l’attente du lock', async (t) => {
  const { dir } = ctx(t);
  const lock = path.join(dir, 'c.lock');
  foreignLock(lock); // lock frais détenu par NOUS (pid vivant) → contention sans vol possible
  let ticks = 0;
  const iv = setInterval(() => { ticks++; }, 10);
  t.after(() => clearInterval(iv));
  const t0 = Date.now();
  await assert.rejects(
    withLock(lock, () => { throw new Error('ne doit pas tourner'); }, { timeoutMs: 400 }),
    (e) => e.message.startsWith('withLock: délai dépassé (400 ms) pour ')
  );
  const elapsed = Date.now() - t0;
  // avec l'ancien sleepSync (Atomics.wait) la boucle était gelée : ticks serait resté à 0
  // pendant toute l'attente. Ici les timers ont tourné pendant la contention.
  assert.ok(ticks >= 10, `la boucle d’événements a tourné pendant l’attente (${ticks} ticks en ${elapsed} ms)`);
  assert.ok(elapsed >= 350, `attente bornée respectée (${elapsed} ms)`);
  assert.ok(fs.existsSync(lock), 'lock du détenteur vivant toujours intact (jamais volé)');
});

test('P0-3 withLock — fn async attendue SOUS le verrou, exclusion mutuelle, relâché après', async (t) => {
  const { dir } = ctx(t);
  const lock = path.join(dir, 'd.lock');
  // section critique async : le lock est présent pendant TOUTE la section, relâché après
  const order = [];
  const r = await withLock(lock, async () => {
    order.push('start');
    assert.ok(fs.existsSync(lock), 'lock présent pendant la section critique async');
    await sleep(120);
    order.push('end');
    return 'valeur';
  });
  assert.equal(r, 'valeur');
  assert.deepEqual(order, ['start', 'end']);
  assert.ok(!fs.existsSync(lock), 'lock relâché après résolution de la promesse');
  // exclusion mutuelle : pendant qu'un withLock async tient le lock, un second withLock sur
  // le même chemin time out (puis réussit après libération)
  const first = withLock(lock, async () => { await sleep(300); return 'first'; });
  assert.ok(fs.existsSync(lock), 'acquisition dès l’appel (avant le 1er await de fn)');
  await assert.rejects(withLock(lock, () => 'second', { timeoutMs: 120 }), /délai dépassé/);
  assert.equal(await first, 'first');
  assert.ok(!fs.existsSync(lock));
  assert.equal(await withLock(lock, () => 'third'), 'third', 'acquis après libération');
  assert.ok(!fs.existsSync(lock));
});

test('P0-3 withLock — règles F1 identiques à withLockSync (vol si mort/legacy, refus si vivant)', async (t) => {
  const { dir } = ctx(t);
  const lock = path.join(dir, 'e.lock');
  // 1. lock périmé au contenu legacy illisible → repris (repli sur stale seul)
  foreignLock(lock, { raw: 'x', ageMs: 120_000 });
  assert.equal(await withLock(lock, () => 'repris', { staleMs: 1000 }), 'repris');
  assert.ok(!fs.existsSync(lock));
  // 2. lock périmé avec pid MORT (ESRCH) → vol autorisé
  const dead = spawnSync(NODE, ['-e', 'process.exit(0)']);
  assert.ok(dead.pid > 0);
  foreignLock(lock, { pid: dead.pid, ageMs: 120_000 });
  assert.equal(await withLock(lock, () => 'repris-mort', { staleMs: 1000 }), 'repris-mort');
  assert.ok(!fs.existsSync(lock));
  // 3. lock périmé avec pid VIVANT (nous-mêmes) → JAMAIS volé : timeout + erreur explicite
  foreignLock(lock, { pid: process.pid, ageMs: 120_000 });
  let ran = false;
  await assert.rejects(
    withLock(lock, () => { ran = true; }, { staleMs: 50, timeoutMs: 200 }),
    (e) => /délai dépassé/.test(e.message) && /VIVANT/.test(e.message)
  );
  assert.equal(ran, false, 'fn jamais exécutée (pas de vol d’un détenteur vivant, même périmé)');
  assert.ok(fs.existsSync(lock), 'lock toujours présent (pas volé)');
});

test('P0-3 withLock / withLockSync — même mutex cross-process (async parent vs sync fils)', async (t) => {
  const { dir } = ctx(t);
  const lock = path.join(dir, 'f.lock');
  const worker = path.join(dir, 'worker.mjs');
  const lockMod = pathToFileURL(path.join(ROOT, 'src', 'core', 'lock.js')).href;
  fs.writeFileSync(worker, `
import { withLockSync } from ${JSON.stringify(lockMod)};
try {
  withLockSync(process.argv[2], () => {}, { timeoutMs: 150 });
  console.log('ACQUIRED');
} catch {
  console.log('TIMEOUT');
}
`);
  // le parent tient le lock via la variante ASYNC (section critique de 400 ms)
  const held = withLock(lock, async () => { await sleep(400); return 'held'; });
  assert.ok(fs.existsSync(lock), 'lock acquis par withLock (async) dès l’appel');
  // un process fils en withLockSync (variante sync legacy) doit ÉCHOUER : même mutex
  const r1 = spawnSync(NODE, [worker, lock], { encoding: 'utf8' });
  assert.match(r1.stdout, /TIMEOUT/, 'le fils sync ne peut pas prendre le lock tenu en async');
  assert.equal(await held, 'held');
  assert.ok(!fs.existsSync(lock), 'lock relâché après la section async');
  // après libération, le même fils acquiert sans problème
  const r2 = spawnSync(NODE, [worker, lock], { encoding: 'utf8' });
  assert.match(r2.stdout, /ACQUIRED/);
  assert.ok(!fs.existsSync(lock));
});
