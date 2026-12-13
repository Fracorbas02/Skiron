// src/core/lock.js — verrou fichier cross-process (mutex) pour les stores partagés entre
// le serveur web et le pont MCP (ex. data/kanban.json, écrit par les deux process).
//
// Implémentation : création atomique du fichier lock via openSync(..., 'wx') (O_EXCL),
// retry avec attente bornée, et reprise d'un lock périmé UNIQUEMENT quand son détenteur est
// mort (F1, relecteur verify-p4 — voir ci-dessous). Le sleep synchrone utilise Atomics.wait
// (autorisé sur le thread principal sous Node, contrairement aux navigateurs).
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
// Contrat : withLockSync(lockPath, fn) exécute fn en exclusion mutuelle cross-process ;
// le lock est TOUJOURS relâché (finally, conditionnellement au contenu), même si fn throw.
// Si le lock n'est pas acquis dans timeoutMs → Error (pas de blocage infini).
import fs from 'node:fs';
import os from 'node:os';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_STALE_MS = 15000;
const POLL_MS = 20;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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

export function withLockSync(lockPath, fn, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  const mine = lockContent();
  let liveHolder = null; // détenteur VIVANT d'un lock périmé qui bloque (erreur explicite en fin de délai)
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx'); // O_EXCL : échoue si le lock existe déjà
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      // lock périmé ? (mtime > staleMs)
      let stale = false;
      try {
        const st = fs.statSync(lockPath);
        stale = Date.now() - st.mtimeMs > staleMs;
      } catch { /* lock disparu entre-temps : on retente */ }
      if (stale) {
        // F1 — vol du lock périmé UNIQUEMENT si le détenteur est MORT (ESRCH), ou si le
        // contenu est legacy illisible / le host invérifiable (repli sur stale seul).
        // Un détenteur VIVANT ne se fait JAMAIS voler son lock (même > staleMs).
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
        } catch { /* lock disparu entre-temps : on retente */ }
        if (steal) {
          try { fs.unlinkSync(lockPath); } catch { /* déjà parti */ }
        }
      }
      if (Date.now() > deadline) {
        const holder = liveHolder
          ? ` — verrou périmé (> ${staleMs} ms) mais détenu par un process VIVANT (pid ${liveHolder.pid}@${liveHolder.host}), vol refusé`
          : '';
        throw new Error(`withLockSync: délai dépassé (${timeoutMs} ms) pour ${lockPath}${holder}`);
      }
      sleepSync(POLL_MS);
      continue;
    }
    // lock acquis : on écrit NOTRE identité (pid + host) dans le fichier
    try { fs.writeSync(fd, mine); } catch { /* écriture échouée : contenu vide = legacy, géré au vol */ }
    fs.closeSync(fd);
    break;
  }
  try {
    return fn();
  } finally {
    // F1 — libération CONDITIONNELLE : unlink seulement si le contenu du lock est encore le
    // NÔTRE (sinon un autre process a repris le lock entre-temps → on ne le lui vole pas)
    try {
      if (fs.readFileSync(lockPath, 'utf8') === mine) fs.unlinkSync(lockPath);
    } catch { /* déjà parti : rien à faire */ }
  }
}
