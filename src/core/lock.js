// src/core/lock.js — verrou fichier cross-process (mutex) pour les stores partagés entre
// le serveur web et le pont MCP (ex. data/kanban.json, écrit par les deux process).
//
// Implémentation : création atomique du fichier lock via openSync(..., 'wx') (O_EXCL),
// retry avec attente bornée, et reprise d'un lock périmé UNIQUEMENT quand son détenteur est
// mort (F1, relecteur verify-p4 — voir ci-dessous). Le sleep synchrone utilise Atomics.wait
// (autorisé sur le thread principal sous Node, contrairement aux navigateurs).
//
// P0-3 — deux variantes sur le MÊME mutex (même fichier lock, mêmes règles F1) :
//   - withLock(lockPath, fn, opts) — ASYNC : l'attente entre deux polls est un setTimeout
//     promisifié → la boucle d'événements continue de tourner pendant la contention (timers,
//     handlers HTTP). fn sync ou async, attendue SOUS le verrou dans les deux cas.
//     → variante à utiliser pour TOUT nouveau call site (timer outbox, handler HTTP…) ;
//   - withLockSync(lockPath, fn, opts) — SYNCHRONE legacy (Atomics.wait gèle la boucle
//     d'événements pendant l'attente), strictement inchangée pour les call sites sync
//     existants (cron.js, kanban.js, memory.js, gateway.js, mcp-tools-server.js) :
//     À MIGRER vers withLock dès qu'un call site passe en async. Refuse explicitement les
//     fn async (une promesse non attendue relâcherait le lock avant la fin de la section).
//
// F1 — race du verrou périmé (corrigée) :
//   - à la prise, le fichier lock contient l'identité du détenteur : JSON { pid, host, at } ;
//   - au finally, on ne unlink QUE si le contenu relu (readFileSync + compare exact) est encore
//     le NÔTRE : si un autre process a repris le lock entre-temps, on ne le lui vole pas ;
//   - au vol (mtime > staleMs), on ne vole QUE si le pid du détenteur ne répond plus
//     (process.kill(pid, 0) : ESRCH = mort = vol autorisé ; vivant = attendre/retry puis refuser
//     avec une erreur explicite — JAMAIS de vol d'un détenteur vivant, même s'il dépasse
//     staleMs dans sa section critique, donc jamais deux sections critiques concurrentes).
//     Contenu legacy illisible (pas de JSON {pid,host}) : unlink seulement si stale.
//     Host différent du nôtre : pid non vérifiable à distance → repli sur stale seul.
//
// Contrat : withLock / withLockSync(lockPath, fn) exécutent fn en exclusion mutuelle
// cross-process ; le lock est TOUJOURS relâché (finally, conditionnellement au contenu),
// même si fn throw. Si le lock n'est pas acquis dans timeoutMs → Error (pas de blocage infini).
import fs from 'node:fs';
import os from 'node:os';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_STALE_MS = 15000;
const POLL_MS = 20;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// P0-3 — attente ASYNC entre deux polls : rend la main à la boucle d'événements (choix d'un
// setTimeout promisifié plutôt qu'Atomics.waitAsync : portable, sans SharedArrayBuffer).
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// identité écrite dans le fichier lock à la prise (JSON) : permet au repreneur de vérifier
// que le détenteur est mort avant de voler, et au détenteur de ne relâcher que SON lock
function lockContent() {
  return JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() });
}

// parse le contenu du lock ; null si legacy illisible (pas de pid vérifiable)
function parseLockContent(text) {
  try {
    const o = JSON.parse(text);
    if (o && Number.isInteger(o.pid) && o.pid > 0 && typeof o.host === 'string' && o.host !== '') return o;
  } catch { /* contenu legacy illisible */ }
  return null;
}

// le détenteur est-il encore vivant ?
//   null  = invérifiable (host différent : process.kill ne marche que sur notre host) ;
//   false = mort (ESRCH) ;
//   true  = vivant (signal 0 OK, ou EPERM = le pid existe encore → on considère vivant, sûr)
function holderAlive(info) {
  if (info.host !== os.hostname()) return null;
  try {
    process.kill(info.pid, 0);
    return true;
  } catch (e) {
    if (e && e.code === 'ESRCH') return false;
    return true;
  }
}

// F1 — tentative de reprise d'un lock périmé (mtime > staleMs), logique PARTAGÉE par
// withLockSync et withLock. Retourne le détenteur VIVANT détecté le cas échéant (pour le
// message d'erreur de timeout), sinon la valeur reçue. Ne vole JAMAIS le lock d'un
// détenteur vivant, même > staleMs dans sa section critique.
function tryStealStale(lockPath, staleMs, liveHolder) {
  let stale = false;
  try {
    const st = fs.statSync(lockPath);
    stale = Date.now() - st.mtimeMs > staleMs;
  } catch { return liveHolder; } // lock disparu entre-temps : on retente
  if (!stale) return liveHolder;
  // vol du lock périmé UNIQUEMENT si le détenteur est MORT (ESRCH), ou si le contenu est
  // legacy illisible / le host invérifiable (repli sur stale seul).
  let steal = false;
  try {
    const info = parseLockContent(fs.readFileSync(lockPath, 'utf8'));
    if (info === null) steal = true; // legacy illisible → unlink si stale
    else {
      const alive = holderAlive(info);
      if (alive === false) steal = true; // pid mort (ESRCH) → vol autorisé
      else if (alive === true) { steal = false; liveHolder = info; } // vivant → jamais de vol
      else steal = true; // host invérifiable → repli sur stale
    }
  } catch { return liveHolder; } // lock disparu entre-temps : on retente
  if (steal) {
    try { fs.unlinkSync(lockPath); } catch { /* déjà parti */ }
  }
  return liveHolder;
}

// erreur de timeout explicite (même format pour les deux variantes, préfixe = nom de la fn)
function timeoutError(name, lockPath, timeoutMs, staleMs, liveHolder) {
  const holder = liveHolder
    ? ` — verrou périmé (> ${staleMs} ms) mais détenu par un process VIVANT (pid ${liveHolder.pid}@${liveHolder.host}), vol refusé`
    : '';
  return new Error(`${name}: délai dépassé (${timeoutMs} ms) pour ${lockPath}${holder}`);
}

// lock acquis : on écrit NOTRE identité (pid + host) dans le fichier
function writeIdentity(fd, mine) {
  try { fs.writeSync(fd, mine); } catch { /* écriture échouée : contenu vide = legacy, géré au vol */ }
  fs.closeSync(fd);
}

// F1 — libération CONDITIONNELLE : unlink seulement si le contenu du lock est encore le
// NÔTRE (sinon un autre process a repris le lock entre-temps → on ne le lui vole pas)
function releaseLock(lockPath, mine) {
  try {
    if (fs.readFileSync(lockPath, 'utf8') === mine) fs.unlinkSync(lockPath);
  } catch { /* déjà parti : rien à faire */ }
}

export function withLockSync(lockPath, fn, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
  // P0-3 — garde-fou : une fn async passée ici serait appelée SANS être attendue → le lock
  // serait relâché immédiatement (finally) alors que la section critique tourne encore.
  // Refus explicite : ces call sites doivent utiliser withLock (variante async).
  if (typeof fn === 'function' && fn.constructor.name === 'AsyncFunction') {
    throw new Error('withLockSync: fn async refusée (le lock serait relâché avant la fin) — utiliser withLock, la variante async');
  }
  const deadline = Date.now() + timeoutMs;
  const mine = lockContent();
  let liveHolder = null; // détenteur VIVANT d'un lock périmé qui bloque (erreur explicite en fin de délai)
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx'); // O_EXCL : échoue si le lock existe déjà
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      liveHolder = tryStealStale(lockPath, staleMs, liveHolder);
      if (Date.now() > deadline) throw timeoutError('withLockSync', lockPath, timeoutMs, staleMs, liveHolder);
      sleepSync(POLL_MS);
      continue;
    }
    writeIdentity(fd, mine);
    break;
  }
  try {
    return fn();
  } finally {
    releaseLock(lockPath, mine);
  }
}

// P0-3 — variante ASYNC : même exclusion mutuelle cross-process que withLockSync (même
// fichier lock, mêmes règles F1 de reprise du périmé), mais l'attente entre deux polls
// rend la main à la boucle d'événements → sous contention, le service ne gèle plus.
// fn sync ou async : dans les deux cas le résultat est attendu SOUS le verrou et le lock
// n'est relâché (finally) qu'après résolution/rejet. → à utiliser pour tout NOUVEAU call
// site, notamment depuis un timer (outbox) ou un handler HTTP.
export async function withLock(lockPath, fn, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  const mine = lockContent();
  let liveHolder = null; // détenteur VIVANT d'un lock périmé qui bloque (erreur explicite en fin de délai)
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx'); // O_EXCL : échoue si le lock existe déjà
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      liveHolder = tryStealStale(lockPath, staleMs, liveHolder);
      if (Date.now() > deadline) throw timeoutError('withLock', lockPath, timeoutMs, staleMs, liveHolder);
      await sleep(POLL_MS); // pas d'Atomics.wait : la boucle d'événements n'est pas bloquée
      continue;
    }
    writeIdentity(fd, mine);
    break;
  }
  try {
    return await fn();
  } finally {
    releaseLock(lockPath, mine);
  }
}
