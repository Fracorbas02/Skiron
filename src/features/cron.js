/**
 * src/features/cron.js — Tâches planifiées (cron) façon Hermes (auto-chargée par le chargeur).
 *
 * Un job cron = un prompt exécuté périodiquement par le pont vibe, dont le résultat est
 * livré dans une session de chat (dé livrée en SSE comme un message classique) :
 *   {
 *     id, name, prompt,                        // prompt : « {{now}} » est remplacé par l'heure du run
 *     schedule: { kind:'interval', everySec } | { kind:'cron', expr },   // expr 5 champs façon cron UNIX
 *     sessionId: string|null,                  // session de livraison (créée auto sinon : « cron: <name> »)
 *     workdir?, agent?, profile?, model?, approvalPolicy?,  // surcharges de la session cible (création auto)
 *                                                        // F3 : la session auto a source:'cron' et
 *                                                        // approvalPolicy:null (sauf surcharge job)
 *     deliver: { platform, roomId } | null,     // addendum v8 §24 — livraison gateway historique
 *     delivery: { type:'session', sessionId? } | { type:'gateway', platform, chatId, label? },  // v9 §48.3 (défaut session)
 *     freshSession: bool (défaut true),   // F16/B13 — true : chaque exécution dans une NOUVELLE session
 *                                          // dédiée (cronJobId), l'ancienne archivée (flag archived) ;
 *                                          // false : session dédiée réutilisée (--resume, historique)
 *     timezone: string|null (IANA),        // F16/B13 — fuseau du job, évalué via Intl.DateTimeFormat ;
 *                                          // null = heure locale du serveur (défaut, rétrocompatible)
 *     maxPrice: number|null,               // P5.5 — budget du job ($, >= 0 ; 0/null = pas de budget de
 *                                          // job) : passé au pont au lancement (opts.maxPrice) et
 *                                          // SURCHARGE le budget de la source « cron » (platformBudgets)
 *                                          // puis le global (v9.budgets) — résolu via resolveRunBudget ;
 *     maxTokens: number|null,              // P5.5 — idem en tokens (opts.maxTokens)
 *     enabled: bool,
 *     createdAt, updatedAt, nextRunAt: ms|null,
 *     lastRunAt: iso|null, lastRunId, lastStatus: 'running'|'error'|null, lastError, runCount,
 *     history: [{ ts, runId, status }]         // v8 §28 — 50 derniers runs
 *   }
 * Historique d'exécutions (v9 §48.3 + P5.2) : table cron_executions de state.db (source unique,
 * migration v5 de src/core/db.js : l'ancien data/cron-executions.json est importé puis renommé
 * .migrated-<ts>) — une ligne par exécution, ring buffer plafonné à EXECUTIONS_MAX (500) :
 *   { id (= runId, PK), jobId, sessionId, runId, manual, startedAt, endedAt, durationMs, status, error? }
 *   — jamais de contenu de message (result_summary ne contient que des flags, ex. {"manual":true}).
 *   status NULL tant que l'exécution n'est pas finalisée ; claimed_by = "pid:bootISO" du process
 *   qui a posé l'insert — au boot, toute exécution encore NULL dont le process claim n'existe plus
 *   (kill(pid,0) → ESRCH, vérifié contre /proc/<pid>/stat champ 22) → status 'interrupted'.
 *
 * Routes (kit mcp.js : auth + CSRF + audit) :
 *   GET    /api/cron            → { jobs:[…] }
 *   POST   /api/cron            → 201 { job }   body { name, prompt, schedule, sessionId?, delivery?, …, enabled? }
 *   GET    /api/cron/:id        → { job }
 *   PUT    /api/cron/:id        → 200 { job }   (champs partiels ; schedule/enabled recalculent nextRunAt)
 *   DELETE /api/cron/:id        → { ok:true }
 *   POST   /api/cron/:id/run    → 202 { runId, executionId, sessionId, job } (déclenchement manuel, même si
 *                                 disabled ; 409 si la session cible a déjà un run actif ; v9 : même pipeline +
 *                                 livraison + historique)
 *   POST   /api/cron/:id/toggle → { job }       (active/désactive)
 *   GET    /api/cron/:id/executions?limit=50 → { executions:[…] }  (v9 §48.3, récentes d'abord, limit 1..500)
 *
 * Scheduler : tick toutes les 10 s (timer unref), exécute les jobs enabled dont nextRunAt <= now.
 * Persistance : data/cron.json (0600, écriture atomique tmp + rename) pour les jobs ;
 * P5.2 : les exécutions vivent dans la table cron_executions de state.db (plus de cron-executions.json).
 * Livraison gateway v9 : sendToPlatform importé de ./gateway.js (contrat §48.2, fourni par B2) — tant que
 * l'export n'existe pas, repli sur ctx.gatewaySend exposé par gateway.js (§24).
 * S1d — les DEUX chemins sont gatés côté gateway.js : avant tout sendReply, le gate est re-vérifié
 * (isRoomAllowed + isApproved si pairing actif + userGateDenies si pertinent) ; le gate de livraison
 * ne dépend PAS de enabled (résidu relecteur verify-S1d finding 1) : chat révoqué/non approuvé +
 * plateforme désactivée → livraison quand même REFUSÉE. Si refus → AUCUN envoi, audité
 * « gateway.message.dropped / delivery-gate ».
 *
 * Correctif F9 (audit §5, B6) : la livraison ne renvoie que la dernière réponse assistant DU RUN qui
 * vient de finir (runSeqBefore = nombre d'entrées de la session avant le run, posé au lancement ;
 * les entrées du run portent le run_id en base) — jamais la réponse d'un run précédent ; aucun
 * texte dans le run → message neutre « run terminé sans réponse ».
 * B6 strict (résidu) : la livraison (delivery gateway + deliver historique + extraction du contenu)
 * n'a lieu QUE si une exécution pendante de CETTE session vient d'être finalisée (execRunId non
 * null) — runId = execRunId sans fallback. Sans exécution pendante (ex. run lancé hors cron sur
 * une session liée via delivery.sessionId/sessionId) : history/status finalisés, AUCUNE livraison
 * (sinon le fallback sur job.lastRunId livrerait une 2ᵉ fois la réponse d'un run précédent).
 *
 * Correctif F16 (audit B13) :
 *  - freshSession (défaut true) : chaque exécution tourne dans une NOUVELLE session liée au job
 *    (cronJobId), l'ancienne session dédiée est archivée (flag archived + archivedAt, entrées
 *    conservées) — plus de --resume réutilisé à l'infini sur la même session dédiée ;
 *  - le hook de fin de run est aussi enregistré sur le pont Mistral (ctx.mistral.onRunFinished) :
 *    un job sur session kind=mistral est finalisé (lastStatus done, exécution done) au lieu de
 *    rester bloqué à 'running' ;
 *  - timezone par job (IANA, validé via Intl.DateTimeFormat) : le parseur cron (core/cron.js)
 *    évalue l'expression dans ce fuseau (gestion DST incluse).
 *
 * Sécurité : prompt jamais loggué (audit = id + nom du job uniquement) ; ids validés RE_ID ;
 * workdir validé contre allowedDirs (realpath + préfixe) ; tailles plafonnées. Zéro dépendance.
 *
 * P5.3 (vague 5a) :
 *  - le store data/cron.json est partagé avec le PONT MCP (outils vcw_cron_create/update/pause/
 *    remove de src/mcp-tools-server.js, process séparé) : chaque lecture-modification-écriture
 *    passe par le verrou cross-process <cron.json>.lock (withLockSync, core/lock.js) et le
 *    fichier est rechargé quand son mtime change (reloadIfChanged) — un job créé depuis le chat
 *    est visible au prochain tick et au prochain GET /api/cron ;
 *  - schedule kind 'once' (job ponctuel, ex. « dans 30 min » parsé par core/cron.js) : le job est
 *    consommé après son exécution (enabled=false) ou au boot si l'échéance est passée ;
 *  - marqueur [SILENT] dans la réponse du run → AUCUNE livraison (audité « silent »), sinon le
 *    marqueur est retiré du texte livré.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import {
  parseSchedule,
  nextRunFor,
  validateDelivery,
  validateTimezone, // F16/B13 — fuseau IANA par job
  createExecution,
  finalizeExecution,
  EXECUTION_STATUSES,
  EXECUTIONS_MAX,
} from '../core/cron.js';
import { saveSessionMeta } from '../core/store.js'; // F16/B13 — archivage meta-only des anciennes sessions dédiées
import { withLockSync } from '../core/lock.js'; // P5.3 — verrou cross-process sur data/cron.json (écrit aussi par le pont MCP : outils vcw_cron_*)
import { sanitizeBudget, V9_BUDGET_MAX_PRICE_MAX, V9_BUDGET_MAX_TOKENS_MAX } from '../core/runopts.js'; // P5.5 — budgets par job (maxPrice/maxTokens) ; aucun cycle (runopts n'atteint pas features/cron.js)
// §48.2 (bloc B2) — gateway.js fournit `export async function sendToPlatform(ctx, platform, chatId, text, opts = {})`
// et, pour F9 (B6), `export function lastRunAssistantText(ctx, store, sessionId, runId, afterSeq)`.
// Import en namespace (et non nommé) pour tolérer l'absence provisoire de l'export : un import nommé
// casserait le chargement du module tant que B2 n'est pas posé. Résolution à l'exécution, avec repli
// sur ctx.gatewaySend (§24) exposé par gateway.js au boot. Lecture seule : on ne modifie PAS gateway.js.
import * as gatewayModule from './gateway.js';

// Envoi d'un texte à une room gateway — signature du contrat §48.2 :
// sendToPlatform(ctx, platform, chatId, text, opts) → Promise. Normalisée en Promise<boolean>
// (false si plateforme inconnue/non configurée/échec réseau — l'export B2 lève des HttpError,
// on ne les laisse jamais remonter dans le hook de fin de run).
function sendToPlatform(ctx, platform, chatId, text, opts = {}) {
  const fn = gatewayModule.sendToPlatform;
  if (typeof fn === 'function') {
    return Promise.resolve()
      .then(() => fn(ctx, platform, chatId, text, opts))
      .then((ok) => Boolean(ok))
      .catch(() => false);
  }
  // B2 pas encore posé → repli sur ctx.gatewaySend(platform, roomId, text) → Promise<boolean>
  if (typeof ctx.gatewaySend === 'function') {
    return Promise.resolve(ctx.gatewaySend(platform, chatId, text)).then((ok) => Boolean(ok));
  }
  return Promise.resolve(false);
}

const RE_JOB_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u;
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const MAX = { prompt: 20_000, model: 100, lastError: 300 };
const TICK_MS = 10_000;
const MAX_JOBS = 200;

/* ================= Persistance data/cron.json (0600, atomique) ================= */

// P0-1 — schedule pour le store : { kind:'cron', expr } | { kind:'interval', everySec } |
// { kind:'once', runAt }. Le champ `parsed` (Sets de parseCronExpr) reste runtime-only :
// JSON.stringify le réduirait à {} et nextRunFor() lèverait TypeError au rechargement.
// Même pattern que scheduleForStore du pont MCP (src/mcp-tools-server.js).
function scheduleForStore(s) {
  if (!s || typeof s !== 'object') return s;
  if (s.kind === 'cron') return { kind: 'cron', expr: s.expr };
  if (s.kind === 'interval') return { kind: 'interval', everySec: s.everySec };
  if (s.kind === 'once') return { kind: 'once', runAt: s.runAt };
  return s; // forme inconnue (fichier édité à la main) : inchangée, re-validée au load
}

function createCronStore(ctx) {
  const file = path.join(dataDir(ctx), 'cron.json');
  // P5.3 — le pont MCP (process séparé, outils vcw_cron_*) écrit data/cron.json AUSSI : chaque
  // lecture-modification-écriture passe par le verrou cross-process <cron.json>.lock, et on
  // recharge le fichier quand son mtime a changé (job créé/modifié par le pont entre deux ticks).
  const lockFile = file + '.lock';
  let jobs = [];
  let lastMtimeMs = -1;

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.jobs) ? raw.jobs : [];
      jobs = arr.filter((j) => j && typeof j === 'object' && RE_ID.test(String(j.id || '')));
      // v9 §48.3 — rétrocompatibilité : les jobs persistés avant B3 n'ont pas de champ delivery
      for (const j of jobs) {
        if (!j.delivery || typeof j.delivery !== 'object') j.delivery = { type: 'session', sessionId: null };
        // F16/B13 — defaults rétrocompatibles : freshSession=true (session neuve par run),
        // timezone=null (heure locale du serveur, comme avant)
        if (j.freshSession === undefined) j.freshSession = true;
        if (j.timezone === undefined || j.timezone === '') j.timezone = null;
        else {
          try { j.timezone = validateTimezone(j.timezone); } catch { j.timezone = null; } // fichier édité à la main
        }
        // P5.5 — budgets du job (maxPrice/maxTokens) : rétrocompat (champs absents → null) +
        // validation (fichier édité à la main : valeur invalide → null, jamais de valeur
        // dangereuse passée au pont)
        const jb = sanitizeBudget({ maxPrice: j.maxPrice, maxTokens: j.maxTokens });
        j.maxPrice = jb && jb.maxPrice !== undefined ? jb.maxPrice : null;
        j.maxTokens = jb && jb.maxTokens !== undefined ? jb.maxTokens : null;
        // H8 — schedule illisible (fichier édité à la main) : le job est désactivé + flagué en
        // mémoire (le tick l'ignore alors) au lieu de bloquer tous les jobs suivants dans la boucle.
        // P0-1 — on AFFECTE le résultat du parsing : schedule.parsed contient des Sets que
        // JSON.stringify réduit à {} dans persist() ; sans ré-affectation, nextRunFor() lève
        // TypeError (parsed.mon.has) au rechargement → job jamais re-planifié après redémarrage.
        try { j.schedule = parseSchedule(j.schedule); } catch { j.enabled = false; j.__invalidSchedule = true; }
      }
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
      try { lastMtimeMs = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
    } catch {
      jobs = [];
      lastMtimeMs = -1;
    }
  }

  // Recharge le fichier si un autre process (pont MCP vcw_cron_*) l'a modifié depuis notre lecture.
  // Fichier absent → on garde l'état courant (ne PAS vider : le fichier peut être en cours de
  // remplacement atomique tmp+rename côté pont).
  function reloadIfChanged() {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs !== lastMtimeMs) load();
    } catch { /* fichier absent : rien à recharger */ }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      // P0-1 — on persiste la forme strippée des schedules (sans `parsed` : Sets → {} en JSON)
      const jobsForStore = jobs.map((j) => (j && typeof j === 'object' ? { ...j, schedule: scheduleForStore(j.schedule) } : j));
      fs.writeFileSync(tmp, JSON.stringify({ jobs: jobsForStore }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
      try { lastMtimeMs = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance cron.json impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  load();

  return {
    file,
    lockFile,
    list: () => withLockSync(lockFile, () => { reloadIfChanged(); return jobs; }),
    get: (id) => withLockSync(lockFile, () => { reloadIfChanged(); return jobs.find((j) => j && j.id === id) || null; }),
    save(job) {
      return withLockSync(lockFile, () => {
        reloadIfChanged(); // ne jamais écraser un job écrit par le pont entre-temps
        const i = jobs.findIndex((j) => j && j.id === job.id);
        if (i >= 0) jobs[i] = job;
        else jobs.push(job);
        persist();
        return job;
      });
    },
    remove(id) {
      return withLockSync(lockFile, () => {
        reloadIfChanged();
        const i = jobs.findIndex((j) => j && j.id === id);
        if (i < 0) return false;
        jobs.splice(i, 1);
        persist();
        return true;
      });
    },
    persistAll: () => withLockSync(lockFile, () => { reloadIfChanged(); persist(); }),
  };
}

/* ============ P5.2 — Historique d'exécutions : table cron_executions de state.db (source unique) ============ */

// bootTimeISO du process courant : Date.now() - process.uptime() (documenté : base uptime, mono-host
// — claimed_by ne contient PAS de host ; la vérification au boot passe par kill(pid,0) puis
// /proc/<pid>/stat champ 22 pour rejeter une réutilisation de pid).
export function bootTimeIso() {
  return new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
}

// Parse claimed_by = "pid:bootISO" → { pid, bootMs } ou null si illisible.
function parseClaimedBy(claimed) {
  if (typeof claimed !== 'string') return null;
  const m = claimed.match(/^(\d{1,10}):(\S+)$/);
  if (!m) return null;
  const pid = Number(m[1]);
  const bootMs = Date.parse(m[2]);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(bootMs)) return null;
  return { pid, bootMs };
}

// Champ 22 de /proc/<pid>/stat (starttime, ticks depuis le boot système, USER_HZ=100) → epoch ms
// du démarrage du process, via le btime de /proc/stat. null si /proc illisible (non-Linux).
function procStartMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // champ 2 (comm) entre parenthèses, peut contenir espaces/')' → on se cale après la DERNIÈRE ')'
    const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    const ticks = Number(rest[19]); // rest[0] = champ 3 (state) → champ 22 = rest[19]
    const b = /btime (\d+)/.exec(fs.readFileSync('/proc/stat', 'utf8'));
    if (!Number.isFinite(ticks) || !b) return null;
    return (Number(b[1]) + ticks / 100) * 1000;
  } catch {
    return null;
  }
}

// Le process claim existe-t-il encore (même host — déploiement mono-host) ?
//   - claimed_by illisible/NULL (ex. ligne migrée d'avant la v5, sans claim) → false (mort) ;
//   - kill(pid,0) → ESRCH : n'existe plus → false ; EPERM → existe (autre user) → vivant ;
//   - si /proc lisible : le starttime du pid doit correspondre au bootISO claim (tolérance 5 s),
//     sinon le pid a été réutilisé par un autre process → false.
// Exporté pour les tests (tests/fix-p5b.test.js).
export function processClaimAlive(claimed) {
  const c = parseClaimedBy(claimed);
  if (!c) return false;
  try {
    process.kill(c.pid, 0);
  } catch (e) {
    if (e && e.code === 'ESRCH') return false; // n'existe plus
    // EPERM → le process existe mais appartient à un autre user → vivant
  }
  const startMs = procStartMs(c.pid);
  if (startMs != null) return Math.abs(startMs - c.bootMs) <= 5000;
  return true; // /proc illisible (hors Linux) → kill(pid,0) seul fait foi
}

// Store des exécutions backed by state.db (handle openStateDb, même pattern que pendingDb de
// features/memory.js : ctx.store.db). La table est la source unique : plus d'écriture de
// cron-executions.json (le legacy est importé par la migration v5 de db.js, renommé .migrated-<ts>).
//   insert(exec)    — à la création de l'exécution : status NULL (running), claimed_by posé ;
//   finalize(exec)  — à la finalisation : UPSERT (status final, endedAt, durationMs, error) ;
//   list()          — toutes les exécutions, récentes d'abord (SELECT ordonné) ;
//   byJob(jobId, n) — exécutions d'un job, récentes d'abord, limité à n ;
//   markInterruptedAtBoot() — au boot : status NULL + claim mort → 'interrupted', ended_at=now.
function createExecutionsStore(ctx, claimedBy) {
  const db = ctx && ctx.store && ctx.store.db;
  if (!db || typeof db.prepare !== 'function') {
    // fail-closed : sans state.db il n'y a plus de persistance des exécutions (la table est la
    // source unique depuis P5.2) — jamais de repli sur un JSON
    throw new Error('cron: state.db indisponible (ctx.store.db) — persistance des exécutions cron requise (migration v5, P5.2)');
  }
  const COLS = 'id, job_id, session_id, status, result_summary, error, started_at, ended_at, duration_ms, claimed_by';
  const INSERT_SQL = `INSERT INTO cron_executions (${COLS})
    VALUES (?,?,?,?,?,?,?,?,?,?)`;
  // upsert : si l'insert de création a échoué (ex. base verrouillée), la finalisation recrée la ligne
  const FINALIZE_SQL = `INSERT INTO cron_executions (${COLS})
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      job_id=excluded.job_id, session_id=excluded.session_id, status=excluded.status,
      result_summary=excluded.result_summary, error=excluded.error, started_at=excluded.started_at,
      ended_at=excluded.ended_at, duration_ms=excluded.duration_ms, claimed_by=excluded.claimed_by`;
  // ring buffer : conserve les EXECUTIONS_MAX plus récentes (jamais de contenu de message)
  const PRUNE_SQL = `DELETE FROM cron_executions WHERE rowid NOT IN
    (SELECT rowid FROM cron_executions ORDER BY started_at DESC, rowid DESC LIMIT ?)`;
  const SELECT_ALL = `SELECT ${COLS} FROM cron_executions ORDER BY started_at DESC, rowid DESC`;
  const SELECT_BY_JOB = `SELECT ${COLS} FROM cron_executions WHERE job_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`;
  const SELECT_RUNNING = `SELECT id, claimed_by FROM cron_executions WHERE status IS NULL`;
  const INTERRUPT_SQL = `UPDATE cron_executions SET status='interrupted', ended_at=? WHERE id=? AND status IS NULL`;

  // ligne → forme JSON historique (shape v9 §48.3 ; id = runId = PK ; status NULL → 'running')
  function rowToExecution(r) {
    let manual = false;
    if (r.result_summary != null) {
      try {
        const s = JSON.parse(r.result_summary);
        if (s && typeof s === 'object') manual = Boolean(s.manual);
      } catch { /* result_summary illisible → manual=false */ }
    }
    const out = {
      id: r.id,
      runId: r.id, // P5.2 — id de la table = runId
      jobId: r.job_id,
      sessionId: r.session_id,
      manual,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      durationMs: r.duration_ms,
      status: r.status === null || r.status === undefined ? 'running' : r.status,
      claimedBy: r.claimed_by,
    };
    if (r.error != null) out.error = r.error; // jamais de contenu de message (tronqué à la source)
    return out;
  }

  function execRow(exec, status, extra = {}) {
    return [
      String(exec.id), // = runId (PK)
      exec.jobId != null ? String(exec.jobId) : null,
      exec.sessionId != null ? String(exec.sessionId) : null,
      status,
      exec.manual ? JSON.stringify({ manual: true }) : null, // result_summary : flags uniquement
      exec.error != null ? String(exec.error) : null,
      exec.startedAt != null ? String(exec.startedAt) : new Date().toISOString(),
      exec.endedAt != null ? String(exec.endedAt) : null,
      exec.durationMs != null && Number.isFinite(exec.durationMs) ? Math.max(0, Math.round(exec.durationMs)) : null,
      exec.claimedBy != null ? String(exec.claimedBy) : (extra.claimedBy || null),
    ];
  }

  return {
    db,
    // insert à la création : status NULL (running), claimed_by = pid:bootISO du process courant
    insert(exec) {
      db.prepare(INSERT_SQL).run(...execRow(exec, null, { claimedBy }));
      db.prepare(PRUNE_SQL).run(EXECUTIONS_MAX); // ring buffer 500
      return exec;
    },
    // update à la finalisation (upsert : recrée la ligne si l'insert de création a échoué)
    finalize(exec) {
      db.prepare(FINALIZE_SQL).run(...execRow(exec, exec.status, { claimedBy }));
      return exec;
    },
    list: () => db.prepare(SELECT_ALL).all().map(rowToExecution),
    byJob: (jobId, limit) => {
      const n = Number.isInteger(limit) && limit > 0 ? limit : 50;
      return db.prepare(SELECT_BY_JOB).all(String(jobId), n).map(rowToExecution);
    },
    // au boot : toute exécution non finalisée (status NULL) dont le process claim n'existe plus
    // → status 'interrupted', ended_at = now. Process encore vivant → on laisse tel quel.
    markInterruptedAtBoot() {
      const rows = db.prepare(SELECT_RUNNING).all();
      if (!rows.length) return 0;
      const nowIso = new Date().toISOString();
      const upd = db.prepare(INTERRUPT_SQL);
      let n = 0;
      for (const r of rows) {
        if (processClaimAlive(r.claimed_by)) continue; // claim vivant (autre process) → laisser
        upd.run(nowIso, r.id);
        n++;
      }
      return n;
    },
  };
}

/* ================= Helpers ================= */

function effectiveDefaults(ctx) {
  const s = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
  const c = ctx.config;
  return {
    defaultModel: s.defaultModel || c.defaultModel,
    defaultAgent: s.defaultAgent !== undefined ? s.defaultAgent : c.defaultAgent,
    defaultApprovalPolicy: s.defaultApprovalPolicy || c.defaultApproval,
    defaultProfile: typeof s.defaultProfile === 'string' ? s.defaultProfile : '',
  };
}

// workdir autorisé : existe, répertoire, realpath contenu dans une racine de allowedDirs
function checkWorkdir(ctx, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'workdir requis (chaîne)' };
  let real;
  try {
    const abs = path.resolve(raw);
    if (!fs.statSync(abs).isDirectory()) return { error: 'workdir n\'est pas un répertoire' };
    real = fs.realpathSync(abs);
  } catch {
    return { error: 'workdir inexistant ou illisible' };
  }
  const ok = (ctx.config.allowedDirs || []).some((root) => real === root || real.startsWith(root + path.sep));
  if (!ok) return { error: 'workdir hors des racines autorisées (VIBECODEWEB_ALLOWED_DIRS)' };
  return { real };
}

// Résout le workdir de la session cible d'un job (profil > agent > workdir du job > homeDir)
function resolveJobWorkdir(ctx, job) {
  const homeDir = ctx.config.homeDir;
  if (job.profile) {
    const ctxDir = path.join(homeDir, 'profiles', job.profile, 'context');
    fs.mkdirSync(ctxDir, { recursive: true });
    return fs.realpathSync(ctxDir);
  }
  if (job.agent) {
    if (fs.existsSync(path.join(homeDir, 'profiles', job.agent, 'profile.toml'))) {
      const ctxDir = path.join(homeDir, 'profiles', job.agent, 'context');
      fs.mkdirSync(ctxDir, { recursive: true });
      return fs.realpathSync(ctxDir);
    }
    const agentDir = path.join(homeDir, 'agents', job.agent);
    fs.mkdirSync(agentDir, { recursive: true });
    return fs.realpathSync(agentDir);
  }
  if (job.workdir) {
    const w = checkWorkdir(ctx, job.workdir);
    if (w.error) throw new HttpError(400, 'bad_request', `workdir du job: ${w.error}`);
    return w.real;
  }
  return homeDir;
}

// Session liée explicite du job (delivery prioritaire sur le champ historique sessionId).
function linkedSessionId(job) {
  return job.delivery && job.delivery.type === 'session' && job.delivery.sessionId
    ? job.delivery.sessionId
    : job.sessionId;
}

// F16/B13 — archive les sessions dédiées existantes du job (flag archived + archivedAt, meta-only
// via saveSessionMeta : les entrées/transcript sont conservés en base) ; retourne le nb archivées.
function archiveDedicatedSessions(ctx, job) {
  let n = 0;
  for (const s of ctx.store.listSessions()) {
    if (!s || s.cronJobId !== job.id || s.archived) continue;
    const full = ctx.store.getSession(s.id);
    if (!full) continue;
    full.archived = true;
    full.archivedAt = new Date().toISOString();
    full.updatedAt = full.archivedAt;
    try { saveSessionMeta(ctx.store, full); n++; } catch { /* ignore */ }
  }
  return n;
}

// Crée la session dédiée « cron: <name> » du job (même shape que POST /api/sessions).
// F3 (audit §1 S3 / §5 F3) : créée avec source:'cron' et approvalPolicy:null (sauf surcharge explicite
// du job) → platformApprovals.cron / platformToolsets.cron s'appliquent au run via resolveRunOptions.
function createDedicatedSession(ctx, job) {
  const eff = effectiveDefaults(ctx);
  const now = new Date().toISOString();
  const profile = job.profile || '';
  const agent = job.agent || profile || eff.defaultProfile || eff.defaultAgent || '';
  const session = {
    id: randomUUID(),
    title: `cron: ${job.name}`,
    workdir: resolveJobWorkdir(ctx, { ...job, profile, agent }),
    model: job.model || eff.defaultModel,
    agent,
    profile: profile || null,
    projectId: null,
    promptId: null,
    mode: null,
    // F3 (audit §1 S3 / §5 F3) — approvalPolicy NON FIGÉ à la création : null sauf surcharge
    // EXPLICITE du job (job.approvalPolicy, déjà whitelisté à la validation). La résolution se
    // fait au run via resolveRunOptions → platformApprovals['cron'] > défaut ; le figer ici à
    // eff.defaultApprovalPolicy rendait platformApprovals.cron inopérant.
    approvalPolicy: job.approvalPolicy || null,
    kind: 'vibe',
    mistralAgentId: null,
    vibeSessionId: null,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
    // F3 — source 'cron' : sans ce champ la source résolvait à 'web' et platformApprovals.cron /
    // platformToolsets.cron ne s'appliquaient jamais aux sessions de jobs cron.
    source: 'cron',
    cronJobId: job.id, // lien retour vers le job (session dédiée)
    archived: false, // F16/B13 — archivage de l'ancienne session dédiée au run suivant (freshSession)
    archivedAt: null,
  };
  ctx.store.insertSession(session);
  return session;
}

// Session d'exécution du job :
//  - session liée (delivery.sessionId / job.sessionId) existante → toujours réutilisée telle
//    quelle (freshSession ne s'applique PAS au lien explicite posé par l'utilisateur) ;
//  - freshSession (défaut true, F16/B13) → les anciennes sessions dédiées du job sont archivées et
//    une NOUVELLE session dédiée est créée : plus de --resume réutilisé à l'infini ;
//  - freshSession:false → comportement historique : la session dédiée est réutilisée.
function ensureSession(ctx, job) {
  const linkedId = linkedSessionId(job);
  if (linkedId) {
    const s = ctx.store.getSession(linkedId);
    if (s) return s;
    // session liée supprimée entre-temps → on retombe sur la session dédiée
  }
  const fresh = job.freshSession !== false; // défaut true (F16/B13)
  if (fresh) archiveDedicatedSessions(ctx, job); // l'ancienne session dédiée part à l'archive
  else {
    const dedicated = ctx.store.listSessions().find((s) => s && s.cronJobId === job.id && !s.archived);
    if (dedicated) return dedicated;
  }
  return createDedicatedSession(ctx, job);
}

// Validation des champs d'un job (création ou patch). Lève HttpError(400).
function validateJobFields(ctx, body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !RE_JOB_NAME.test(body.name.trim())) {
      throw new HttpError(400, 'bad_request', 'name invalide (1..80 car., lettres/chiffres/_/space/.-)');
    }
    out.name = body.name.trim();
  }
  if (!partial || body.prompt !== undefined) {
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      throw new HttpError(400, 'bad_request', 'prompt requis (chaîne non vide)');
    }
    if (body.prompt.length > MAX.prompt) {
      throw new HttpError(400, 'bad_request', `prompt trop long (> ${MAX.prompt} car.)`);
    }
    out.prompt = body.prompt;
  }
  if (!partial || body.schedule !== undefined) {
    try {
      out.schedule = parseSchedule(body.schedule);
    } catch (e) {
      throw new HttpError(400, 'bad_request', `schedule invalide: ${e.message}`);
    }
  }
  if (body.sessionId !== undefined) {
    if (body.sessionId !== null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !RE_ID.test(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!ctx.store.getSession(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId inconnu (session supprimée ?)');
      }
      out.sessionId = body.sessionId;
    } else {
      out.sessionId = null;
    }
  }
  if (body.workdir !== undefined) {
    if (body.workdir !== null && body.workdir !== '') {
      if (typeof body.workdir !== 'string') throw new HttpError(400, 'bad_request', 'workdir doit être une chaîne');
      const w = checkWorkdir(ctx, body.workdir);
      if (w.error) throw new HttpError(400, 'bad_request', `workdir: ${w.error}`);
      out.workdir = w.real;
    } else out.workdir = null;
  }
  if (body.agent !== undefined) {
    const a = typeof body.agent === 'string' ? body.agent.trim() : '';
    if (a && !RE_ID.test(a)) throw new HttpError(400, 'bad_request', 'agent invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    out.agent = a || null;
  }
  if (body.profile !== undefined) {
    const p = typeof body.profile === 'string' ? body.profile.trim() : '';
    if (p) {
      if (!RE_ID.test(p)) throw new HttpError(400, 'bad_request', 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      if (!fs.existsSync(path.join(ctx.config.homeDir, 'profiles', p, 'profile.toml'))) {
        throw new HttpError(400, 'bad_request', `profil « ${p} » inconnu`);
      }
    }
    out.profile = p || null;
  }
  if (body.model !== undefined) {
    const m = typeof body.model === 'string' ? body.model.trim() : '';
    if (m && m.length > MAX.model) throw new HttpError(400, 'bad_request', `model trop long (> ${MAX.model} car.)`);
    out.model = m || null;
  }
  if (body.approvalPolicy !== undefined) {
    if (body.approvalPolicy !== null && !APPROVAL_POLICIES.includes(body.approvalPolicy)) {
      throw new HttpError(400, 'bad_request', `approvalPolicy invalide (${APPROVAL_POLICIES.join('|')})`);
    }
    out.approvalPolicy = body.approvalPolicy || null;
  }
  if (body.enabled !== undefined) {
    out.enabled = Boolean(body.enabled);
  }
  // F16/B13 — freshSession (défaut true à la création) : booléen strict
  if (body.freshSession !== undefined) {
    if (typeof body.freshSession !== 'boolean') {
      throw new HttpError(400, 'bad_request', 'freshSession doit être un booléen');
    }
    out.freshSession = body.freshSession;
  }
  // F16/B13 — timezone IANA par job (null/'' → null = heure locale du serveur)
  if (body.timezone !== undefined) {
    let tz;
    try {
      tz = validateTimezone(body.timezone);
    } catch (e) {
      throw new HttpError(400, 'bad_request', `timezone invalide: ${e.message}`);
    }
    out.timezone = tz;
  }
  // P5.5 — budget du job : maxPrice ($) / maxTokens (tokens), nombre >= 0 ou null (défaut) ;
  // 0 = « pas de budget » pour ce champ. Le job surcharge le budget de la source « cron » au
  // lancement du run (résolution job > source > global dans les ponts, resolveRunBudget).
  for (const key of ['maxPrice', 'maxTokens']) {
    if (body[key] === undefined) continue;
    if (body[key] === null || body[key] === '') {
      out[key] = null;
      continue;
    }
    if (typeof body[key] !== 'number' && typeof body[key] !== 'string') {
      throw new HttpError(400, 'bad_request', `${key} doit être un nombre >= 0 ou null`);
    }
    const n = Number(body[key]);
    const cap = key === 'maxPrice' ? V9_BUDGET_MAX_PRICE_MAX : V9_BUDGET_MAX_TOKENS_MAX;
    if (!Number.isFinite(n) || n < 0 || n > cap) {
      throw new HttpError(400, 'bad_request', `${key} invalide (nombre >= 0 et <= ${cap} attendu)`);
    }
    out[key] = n;
  }
  // addendum v8 §24 — livraison du résultat vers une room gateway (telegram/discord/slack/whatsapp)
  if (body.deliver !== undefined) {
    if (body.deliver === null || body.deliver === '') {
      out.deliver = null;
    } else {
      const d = body.deliver;
      if (typeof d !== 'object' || Array.isArray(d)) {
        throw new HttpError(400, 'bad_request', 'deliver doit être un objet { platform, roomId } ou null');
      }
      const platform = String(d.platform || '');
      const roomId = String(d.roomId || '');
      if (!/^[a-z][a-z0-9-]{0,19}$/.test(platform)) {
        throw new HttpError(400, 'bad_request', 'deliver.platform invalide (^[a-z][a-z0-9-]{0,19}$)');
      }
      if (!roomId || roomId.length > 64 || !/^[A-Za-z0-9_.:-]{1,64}$/.test(roomId)) {
        throw new HttpError(400, 'bad_request', 'deliver.roomId invalide (1..64 car. [A-Za-z0-9_.:-])');
      }
      out.deliver = { platform, roomId };
    }
  }
  // v9 §48.3 — delivery : {type:'session', sessionId?} (défaut) | {type:'gateway', platform, chatId, label?}
  if (body.delivery !== undefined) {
    let d;
    try {
      d = validateDelivery(body.delivery); // null → { type:'session', sessionId:null } (reset défaut)
    } catch (e) {
      throw new HttpError(400, 'bad_request', `delivery invalide: ${e.message}`);
    }
    // la session référencée doit exister sur ce serveur (comme le champ sessionId)
    if (d.type === 'session' && d.sessionId && !ctx.store.getSession(d.sessionId)) {
      throw new HttpError(400, 'bad_request', 'delivery.sessionId inconnu (session supprimée ?)');
    }
    out.delivery = d;
  }
  return out;
}

function publicJob(job) {
  // nextRunAt en iso pour l'UI + champ brut ms conservé pour le scheduler.
  // P0-1 — `schedule.parsed` (Sets) est runtime-only : jamais exposé dans l'API non plus
  // (JSON.stringify le réduirait à {}) — forme strippée, comme dans persist().
  return { ...job, schedule: scheduleForStore(job.schedule), nextRunAtIso: job.nextRunAt ? new Date(job.nextRunAt).toISOString() : null };
}

// F9 (B6) — dernière réponse assistant DU RUN pour la livraison gateway : via le helper exporté par
// gateway.js (lastRunAssistantText : entrées taguées run_id en base, repli afterSeq) — jamais la
// réponse d'un run précédent ; aucun texte dans le run → message neutre « run terminé sans réponse ».

/* ================= Exécution d'un job ================= */

// rt = { execStore, pendingExecutions: Map<runId, execution>, runSeqBefore: Map<runId, number>, claimedBy }
// — v9 §48.3 : historique des exécutions ; F9 : périmètre du run (nb d'entrées avant le run)
async function runJob(ctx, store, rt, job, { manual = false, ip = 'cron' } = {}) {
  // F16/B13 — freshSession : la session cible va être NEUVE, donc le test « session occupée »
  // ci-dessous ne verra rien ; on vérifie AVANT archivage qu'aucune ANCIENNE session dédiée du
  // job n'a encore un run actif (run cron ou run lancé hors cron) → 409 manuel / report +60 s auto
  const fresh = job.freshSession !== false && !ctx.store.getSession(linkedSessionId(job) || '');
  if (fresh) {
    for (const s of ctx.store.listSessions()) {
      if (!s || s.cronJobId !== job.id || s.archived) continue;
      const full = ctx.store.getSession(s.id);
      if (full && (ctx.vibe.hasActiveRun(full) || (ctx.mistral && ctx.mistral.hasActiveRun(full)))) {
        if (manual) throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session cible de ce job');
        job.nextRunAt = Date.now() + 60_000;
        job.updatedAt = new Date().toISOString();
        store.save(job);
        return { skipped: true, reason: 'session occupée' };
      }
    }
  }
  const session = ensureSession(ctx, job);
  // session kind=mistral → pont Mistral (comme POST /api/sessions/:id/messages)
  const isMistral = session.kind === 'mistral';
  const active = isMistral
    ? Boolean(ctx.mistral && ctx.mistral.hasActiveRun(session))
    : ctx.vibe.hasActiveRun(session);
  if (active || ctx.vibe.hasActiveRun(session)) {
    if (manual) throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session cible de ce job');
    // run auto : on reporte (la session est encore occupée)
    job.nextRunAt = Date.now() + 60_000;
    job.updatedAt = new Date().toISOString();
    store.save(job);
    return { skipped: true, reason: 'session occupée' };
  }
  // « {{now}} » dans le prompt = horodatage du run (jamais loggué)
  const prompt = job.prompt.replace(/\{\{\s*now\s*\}\}/g, new Date().toISOString());
  const nowIso = new Date().toISOString();
  // F9 (B6) — nombre d'entrées de la session AVANT ce run : seules les entrées au-delà (celles du
  // run, taguées run_id en base) seront lues à la livraison
  const seqBefore = typeof ctx.store.countEntries === 'function'
    ? ctx.store.countEntries(session.id)
    : (typeof ctx.store.getEntries === 'function' ? ctx.store.getEntries(session.id).length : 0);
  // P5.5 — budget du job passé au pont au lancement (opts.maxPrice/maxTokens) : prioritaire
  // sur le budget de la source « cron » (platformBudgets.cron) puis le global (v9.budgets),
  // résolu dans les ponts via resolveRunBudget. 0/null → champ non passé (pas de budget de job).
  const runOpts = { ip, cronJobId: job.id };
  if (typeof job.maxPrice === 'number' && Number.isFinite(job.maxPrice)) runOpts.maxPrice = job.maxPrice;
  if (typeof job.maxTokens === 'number' && Number.isFinite(job.maxTokens)) runOpts.maxTokens = job.maxTokens;
  let runId;
  try {
    runId = isMistral
      ? ctx.mistral.startRun(session, prompt, runOpts)
      : await ctx.vibe.startRun(session, prompt, runOpts);
  } catch (err) {
    if (err && err.code === 'conflict') {
      if (manual) throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session cible de ce job');
      job.nextRunAt = Date.now() + 60_000;
      job.updatedAt = nowIso;
      store.save(job);
      return { skipped: true, reason: 'conflit de run' };
    }
    throw err;
  }
  job.lastRunAt = nowIso;
  job.lastRunId = runId;
  job.lastStatus = 'running';
  job.lastError = null;
  job.runCount = (job.runCount || 0) + 1;
  // H8 — le recalcul de nextRunAt ne doit JAMAIS faire échouer le job APRÈS le lancement du run
  // F16/B13 — évaluation dans le fuseau du job (timezone IANA, null = heure locale du serveur)
  try {
    job.nextRunAt = job.enabled ? nextRunFor(job.schedule, Date.now(), job.timezone || null) : null;
  } catch { job.nextRunAt = null; } // schedule illisible : plus d'exécution auto
  // P5.3 — job ponctuel (schedule kind 'once', créé ex. via vcw_cron_create « dans 30 min ») :
  // le run est lancé → le job est CONSOMMÉ : désactivé, plus de prochaine exécution
  if (job.schedule && job.schedule.kind === 'once') {
    job.enabled = false;
    job.nextRunAt = null;
  }
  job.updatedAt = nowIso;
  store.save(job);
  // v9 §48.3 + P5.2 — exécution « pendante » : insérée DANS LA TABLE cron_executions à la création
  // (status NULL = running, claimed_by = pid:bootISO du process courant), puis finalisée
  // (status/endedAt/durationMs) par le hook onRunFinished. id de l'exécution = runId (PK).
  // Jamais de contenu de message. Plus d'écriture de cron-executions.json (migration v5).
  const execution = createExecution({
    id: runId, // P5.2 — id = runId (PK de cron_executions)
    jobId: job.id,
    sessionId: session.id,
    runId,
    manual,
    startedAtMs: Date.now(),
  });
  execution.claimedBy = rt.claimedBy; // P5.2 — claim posé à l'insert
  try {
    rt.execStore.insert(execution);
  } catch (e) {
    // l'insert de création a échoué (base verrouillée…) : le run est déjà lancé, on logue et
    // on continue — la finalisation fera un UPSERT qui recréera la ligne (voir finalize)
    if (ctx.logger && typeof ctx.logger.error === 'function') {
      ctx.logger.error(`cron: insert de l'exécution ${runId} en base a échoué: ${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
  rt.pendingExecutions.set(runId, execution);
  rt.runSeqBefore.set(runId, seqBefore); // F9 — périmètre du run pour la livraison
  auditCall(ctx, ip, 'cron.run', `${job.id}:${job.name}`, manual ? `manual:${runId}` : `auto:${runId}`);
  return { runId, sessionId: session.id, executionId: execution.id };
}

/* ================= register ================= */

export function register(ctx) {
  const store = createCronStore(ctx);
  // P5.2 — historique d'exécutions dans la table cron_executions de state.db (source unique,
  // plus de cron-executions.json) + claim du process courant "pid:bootISO" (bootTimeISO basé sur
  // process.uptime(), mono-host — voir processClaimAlive)
  const claimedBy = `${process.pid}:${bootTimeIso()}`;
  const execStore = createExecutionsStore(ctx, claimedBy);
  // P5.2 — au boot : toute exécution non finalisée (status NULL) dont le process claim n'existe
  // plus (kill(pid,0) → ESRCH, et même host — mono-host) → status='interrupted', ended_at=now.
  // Si le pid existe encore (autre process vivant) → on laisse tel quel.
  try {
    const nInterrupted = execStore.markInterruptedAtBoot();
    if (nInterrupted > 0 && ctx.logger) {
      ctx.logger.warn(`cron: ${nInterrupted} exécution(s) non finalisée(s) → « interrupted » (process claim mort au boot)`);
    }
  } catch (e) {
    if (ctx.logger) ctx.logger.error(`cron: marquage « interrupted » au boot a échoué: ${String((e && e.message) || e).slice(0, 120)}`);
  }
  const pendingExecutions = new Map(); // runId → exécution en cours (finalisée par le hook onRunFinished)
  const runSeqBefore = new Map(); // F9 — runId → nb d'entrées de la session avant le run
  const rt = { execStore, pendingExecutions, runSeqBefore, claimedBy };
  const { logger } = ctx;

  // Au boot : recalcule nextRunAt des jobs actifs sans prochaine échéance valide, persiste une fois
  let bootFixed = 0;
  for (const job of store.list()) {
    if (job.__invalidSchedule && logger) {
      logger.error(`cron: job ${job.id} « ${job.name} » — schedule illisible (fichier édité à la main ?), job désactivé`);
    }
    // P5.3 — job ponctuel (once) dont le runAt est passé (ex. serveur arrêté pendant l'échéance)
    // → consommé au boot : désactivé, jamais exécuté
    if (job.enabled && job.schedule && job.schedule.kind === 'once' && Number.isFinite(job.schedule.runAt) && job.schedule.runAt <= Date.now()) {
      job.enabled = false;
      job.nextRunAt = null;
      bootFixed++;
      if (logger) logger.warn(`cron: job ponctuel ${job.id} « ${job.name} » — échéance passée pendant l'arrêt, job désactivé`);
      continue;
    }
    if (job.enabled && (!Number.isFinite(job.nextRunAt) || job.nextRunAt <= 0)) {
      try {
        // F16/B13 — nextRunAt évalué dans le fuseau du job (timezone IANA)
        job.nextRunAt = nextRunFor(parseSchedule(job.schedule), Date.now(), job.timezone || null);
        bootFixed++;
      } catch { job.nextRunAt = null; }
    }
  }
  if (bootFixed > 0) {
    try { store.persistAll(); } catch { /* ignore */ }
  }
  if (logger) logger.info(`cron: ${store.list().length} job(s) chargé(s), ${bootFixed} nextRunAt recalculé(s)`);

  // Scheduler : tick toutes les 10 s, jamais bloquant (unref), exécution séquentielle avec garde de réentrance
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      const now = Date.now();
      for (const job of store.list()) {
        if (!job.enabled || !Number.isFinite(job.nextRunAt) || job.nextRunAt > now) continue;
        try {
          await runJob(ctx, store, rt, job, { manual: false, ip: 'cron' });
        } catch (err) {
          job.lastStatus = 'error';
          job.lastError = String((err && err.message) || err).slice(0, MAX.lastError); // jamais le prompt
          // H8 — ce recalcul ne doit JAMAIS faire sortir de la boucle for (sinon tous les jobs
          // suivants seraient sautés à chaque tick) : fallback +60 s, et job désactivé si le
          // schedule est illisible
          try {
            job.nextRunAt = nextRunFor(parseSchedule(job.schedule), now, job.timezone || null);
          } catch {
            job.nextRunAt = now + 60_000;
            job.enabled = false;
          }
          job.updatedAt = new Date().toISOString();
          try { store.save(job); } catch { /* ignore */ }
          if (logger) logger.error(`cron job ${job.id} en erreur: ${job.lastError.slice(0, 120)}`);
        }
      }
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => {
    tick().catch(() => {});
  }, TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();

  // §24/§28 + v9 §48.3 + P5.2 — à la fin d'un run de job cron :
  //   1. finalise l'exécution pendante (status final, endedAt, durationMs) et la met à jour dans
  //      la table cron_executions de state.db (ring buffer 500, jamais de contenu de message) ;
  //   2. historique du run sur le job (status final, plafonné à 50) ;
  //   3. livraison du résultat : delivery {type:'gateway'} (v9, via sendToPlatform importé de
  //      ./gateway.js — contrat §48.2) prioritaire, sinon deliver historique (§24, via ctx.gatewaySend).
  // gateway.js expose ctx.gatewaySend au boot ; les features sont chargées avant elle (ordre
  // alphabétique) mais le hook ne s'exécute qu'à runtime, quand tout est renseigné.
  // F16/B13 — le même hook est enregistré sur le pont Mistral (ctx.mistral.onRunFinished) :
  // avant, un job sur session kind=mistral n'émettait jamais onRunFinished → lastStatus restait
  // bloqué à 'running', l'exécution n'était jamais finalisée et rien n'était livré.
  const onRunFinished = (session, state) => {
      try {
        if (!session) return;
        // v9 §48.3 — retrouve l'exécution pendante de CETTE session (un seul run actif par session) :
        // fonctionne pour les sessions dédiées (cronJobId) comme pour les sessions liées (delivery/sessionId)
        let exec = null;
        let execRunId = null;
        for (const [rid, e] of pendingExecutions) {
          if (e && e.sessionId === session.id && e.status === null) { exec = e; execRunId = rid; break; }
        }
        const job = exec ? store.get(exec.jobId) : session.cronJobId ? store.get(session.cronJobId) : null;
        if (!job) return;
        // B6 (résidu) — le fallback sur job.lastRunId ne sert QUE le bookkeeping (history
        // ci-dessous) : la livraison, elle, n'utilise QUE execRunId (gate strict plus bas).
        const runId = execRunId || job.lastRunId || null;
        if (exec && execRunId && EXECUTION_STATUSES.includes(state)) {
          pendingExecutions.delete(execRunId);
          const fin = finalizeExecution(exec, state, {
            error: state === 'error' ? 'run terminé en erreur (exit non nul ou signal)' : null,
            endedAtMs: Date.now(),
          });
          // P5.2 — update de la ligne cron_executions (upsert : status final, endedAt, durationMs)
          try { execStore.finalize(fin); } catch { /* ignore */ }
        }
        // §28 — historique des runs du job (plafonné à 50), status final
        job.lastStatus = state;
        job.history = Array.isArray(job.history) ? job.history : [];
        job.history.push({ ts: new Date().toISOString(), runId, status: state });
        if (job.history.length > 50) job.history = job.history.slice(job.history.length - 50);
        job.updatedAt = new Date().toISOString();
        try { store.save(job); } catch { /* ignore */ }
        if (state !== 'done' && state !== 'stopped') return;
        // B6 strict (résidu) — livraison (extraction du contenu + delivery gateway + deliver
        // historique) UNIQUEMENT si une exécution pendante de CETTE session vient d'être
        // finalisée (execRunId non null). Sinon le runId ci-dessus retomberait sur
        // job.lastRunId = run d'un job PRÉCÉDENT et livrerait une nouvelle fois la réponse
        // d'un ANCIEN run (double livraison, ex. run lancé hors cron sur une session liée au
        // job via delivery.sessionId/sessionId, sans pendingExecution). execRunId null →
        // history/status finalisés ci-dessus, AUCUNE livraison.
        if (!execRunId) return;
        // F9 (B6) — périmètre du run qui vient de finir (posé au lancement : runId + seqBefore) :
        // seules les entrées DU run (run_id en base) sont examinées, jamais la réponse d'un run
        // précédent ; aucun texte assistant dans ce run → message NEUTRE
        // (ici runId === execRunId : run de l'exécution pendante qui vient d'être finalisée)
        const seqBefore = rt.runSeqBefore.has(execRunId) ? rt.runSeqBefore.get(execRunId) : 0;
        rt.runSeqBefore.delete(execRunId);
        // P2.10 — transcript lu depuis le store (getEntries/lastEntries), pas session.entries
        const text = gatewayModule.lastRunAssistantText(ctx, ctx.store, session.id, execRunId, seqBefore) || 'run terminé sans réponse';
        // P5.3 — marqueur [SILENT] : si la réponse du run le contient → AUCUNE livraison (ni
        // delivery gateway v9 ni deliver legacy §24), audité « silent » (jamais de contenu) ;
        // sinon le marqueur est retiré du texte livré (défensif : il ne devrait plus rester).
        const RE_SILENT = /\[\s*silent\s*\]/i;
        if (RE_SILENT.test(text)) {
          auditCall(ctx, 'cron', 'cron.deliver', `${job.id}:silent`, 'silent-no-delivery'); // jamais de contenu
          if (logger) logger.info(`cron job ${job.id}: réponse [SILENT] — aucune livraison`);
          return;
        }
        const deliverText = text.replace(RE_SILENT, '').trim();
        const d = job.delivery;
        if (d && d.type === 'gateway') {
          // v9 §48.3 — livraison via sendToPlatform(ctx, platform, chatId, text) importé de ./gateway.js (§48.2)
          Promise.resolve(sendToPlatform(ctx, d.platform, d.chatId, deliverText, { label: d.label || null, jobId: job.id }))
            .then((ok) => {
              // audit = ids uniquement, jamais le contenu du message
              auditCall(ctx, 'cron', 'cron.deliver', `${job.id}:${d.platform}:${d.chatId}`, ok ? 'sent' : 'failed');
            })
            .catch(() => {});
          return;
        }
        if (!job.deliver || typeof ctx.gatewaySend !== 'function') return;
        // §24 — livraison historique (champ deliver)
        Promise.resolve(
          ctx.gatewaySend(job.deliver.platform, job.deliver.roomId, deliverText)
        ).then((ok) => {
          auditCall(ctx, 'cron', 'cron.deliver', `${job.id}:${job.deliver.platform}:${job.deliver.roomId}`, ok ? 'sent' : 'failed');
        }).catch(() => {});
      } catch { /* ignore */ }
  };
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished(onRunFinished);
  }
  // F16/B13 — pont Mistral : même hook de fin de run (les sessions kind=mistral sont finalisées
  // comme les sessions vibe : lastStatus, exécution, livraison)
  if (ctx.mistral && typeof ctx.mistral.onRunFinished === 'function') {
    ctx.mistral.onRunFinished(onRunFinished);
  }

  /* ---------- Routes ---------- */

  ctx.app.get('/api/cron', wrap(ctx, 'GET', '/api/cron', async (c) => {
    sendJson(c.res, 200, { jobs: store.list().map(publicJob) });
  }));

  ctx.app.post('/api/cron', wrap(ctx, 'POST', '/api/cron', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (store.list().length >= MAX_JOBS) {
      throw new HttpError(400, 'bad_request', `trop de jobs (max ${MAX_JOBS})`);
    }
    const fields = validateJobFields(ctx, body, { partial: false });
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
    const job = {
      id: randomUUID(),
      ...fields,
      deliver: fields.deliver !== undefined ? fields.deliver : null, // §24 — livraison gateway
      // v9 §48.3 — livraison : défaut {type:'session'} (rétrocompatible avec ensureSession)
      delivery: fields.delivery !== undefined ? fields.delivery : { type: 'session', sessionId: null },
      // F16/B13 — freshSession défaut true ; timezone défaut null (heure locale du serveur)
      freshSession: fields.freshSession !== undefined ? fields.freshSession : true,
      timezone: fields.timezone !== undefined ? fields.timezone : null,
      // P5.5 — budget du job (null = hérite de la source « cron » puis du global au run)
      maxPrice: fields.maxPrice !== undefined ? fields.maxPrice : null,
      maxTokens: fields.maxTokens !== undefined ? fields.maxTokens : null,
      enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
      nextRunAt: enabled ? nextRunFor(fields.schedule, now, fields.timezone !== undefined ? fields.timezone : null) : null,
      lastRunAt: null,
      lastRunId: null,
      lastStatus: null,
      lastError: null,
      runCount: 0,
      history: [], // §28 — [{ ts, runId, status }] des 50 derniers runs
    };
    store.save(job);
    auditCall(ctx, c.ip, 'cron.create', `${job.id}:${job.name}`, 'created');
    sendJson(c.res, 201, { job: publicJob(job) });
  }));

  const getJob = (c) => {
    const id = c.params.id;
    if (!RE_ID.test(id)) throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    const job = store.get(id);
    if (!job) throw new HttpError(404, 'not_found', 'job inconnu');
    return job;
  };

  ctx.app.get('/api/cron/:id', wrap(ctx, 'GET', '/api/cron/:id', async (c) => {
    sendJson(c.res, 200, { job: publicJob(getJob(c)) });
  }));

  ctx.app.put('/api/cron/:id', wrap(ctx, 'PUT', '/api/cron/:id', async (c) => {
    const job = getJob(c);
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const fields = validateJobFields(ctx, body, { partial: true });
    const wasEnabled = job.enabled;
    Object.assign(job, fields);
    if (fields.enabled !== undefined) job.enabled = fields.enabled;
    job.updatedAt = new Date().toISOString();
    // recalcule nextRunAt si le schedule a changé ou si l'état enabled a changé
    // (F16/B13 : évalué dans le fuseau du job — timezone — mis à jour par le même PUT)
    if (fields.schedule !== undefined || fields.enabled !== undefined || fields.timezone !== undefined || wasEnabled !== job.enabled || !Number.isFinite(job.nextRunAt)) {
      // P0-1 — nextRunFor lève TypeError si schedule.parsed est inexploitable (Sets sérialisés
      // en {}, fichier édité à la main…) : 400 explicite au lieu d'un 500
      try {
        job.nextRunAt = job.enabled ? nextRunFor(job.schedule, Date.now(), job.timezone || null) : null;
      } catch (e) {
        throw new HttpError(400, 'bad_request', `schedule invalide: ${String((e && e.message) || e).slice(0, 120)}`);
      }
    }
    store.save(job);
    auditCall(ctx, c.ip, 'cron.update', `${job.id}:${job.name}`, 'updated');
    sendJson(c.res, 200, { job: publicJob(job) });
  }));

  ctx.app.delete('/api/cron/:id', wrap(ctx, 'DELETE', '/api/cron/:id', async (c) => {
    const job = getJob(c);
    store.remove(job.id);
    auditCall(ctx, c.ip, 'cron.delete', `${job.id}:${job.name}`, 'deleted');
    sendJson(c.res, 200, { ok: true });
  }));

  ctx.app.post('/api/cron/:id/toggle', wrap(ctx, 'POST', '/api/cron/:id/toggle', async (c) => {
    const job = getJob(c);
    job.enabled = !job.enabled;
    job.updatedAt = new Date().toISOString();
    // P0-1 — 400 explicite si le schedule (re)chargé est inexploitable (parsed corrompu), pas un 500
    try {
      job.nextRunAt = job.enabled ? nextRunFor(job.schedule, Date.now(), job.timezone || null) : null;
    } catch (e) {
      throw new HttpError(400, 'bad_request', `schedule invalide: ${String((e && e.message) || e).slice(0, 120)}`);
    }
    store.save(job);
    auditCall(ctx, c.ip, 'cron.toggle', `${job.id}:${job.name}`, job.enabled ? 'enabled' : 'disabled');
    sendJson(c.res, 200, { job: publicJob(job) });
  }));

  ctx.app.post('/api/cron/:id/run', wrap(ctx, 'POST', '/api/cron/:id/run', async (c) => {
    const job = getJob(c);
    const result = await runJob(ctx, store, rt, job, { manual: true, ip: c.ip || 'cron' });
    // v9 §48.3 — le run manuel passe par le même pipeline : livraison + historique d'exécutions
    sendJson(c.res, 202, {
      runId: result.runId,
      executionId: result.executionId || null,
      sessionId: result.sessionId,
      job: publicJob(job),
    });
  }));

  // v9 §48.3 — historique des exécutions d'un job (récentes d'abord, jamais de contenu de message)
  ctx.app.get('/api/cron/:id/executions', wrap(ctx, 'GET', '/api/cron/:id/executions', async (c) => {
    const job = getJob(c); // 400 id invalide / 404 job inconnu
    let limit = 50;
    if (c.query.limit !== undefined && c.query.limit !== '') {
      const n = Number(c.query.limit);
      if (!Number.isInteger(n) || n < 1 || n > EXECUTIONS_MAX) {
        throw new HttpError(400, 'bad_request', `limit invalide (entier 1..${EXECUTIONS_MAX} attendu)`);
      }
      limit = n;
    }
    sendJson(c.res, 200, { executions: execStore.byJob(job.id, limit) });
  }));
}
