// src/core/vibe.js — pont Vibe (contrat §6) : wrapper qui délègue au pont ACP (vibe-acp,
// streaming token-par-token, src/core/vibe-acp.js) ou au pont headless (vibe -p --output
// streaming, ci-dessous). Choix : VIBECODEWEB_VIBE_MODE = auto (défaut : ACP si `vibe-acp
// --version` répond, sinon headless) | acp | headless. Le headless reste donc le backup.
// Interface commune : getVersion() / startRun(session, text, opts) / stopSession(session) /
// hasActiveRun(session). startRun devient async (attente de la détection ACP en mode auto).
// P5.5 (audit ligne 335) — budgets : le budget effectif du run est résolu à chaque startRun
// (resolveRunBudget, src/core/runopts.js : job/explicite opts > platformBudgets[source] >
// v9.budgets global) et passé au binaire headless via --max-price/--max-tokens (uniquement
// quand > 0 et accepté par le binaire — détection F9) ; le pont ACP (vibe-acp.js) reçoit le
// même budget résolu.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizedChildEnv } from './config.js';
import { assertWorkdir, RE_ID } from './paths.js';
import { saveSessionMeta } from './store.js'; // P2.2c — saves meta-only (aucun resync d'entries ; store.js n'importe pas vibe, aucun cycle)
import { createAcpBridge, applySkillsPrefix, runContextEnv } from './vibe-acp.js'; // §16.1.3 — skills préchargées + F6 : contexte du run (env VCW_RUN_*) posé au spawn (helper partagé, aucun cycle : vibe-acp n'importe pas vibe)
import { resolveSessionRunOptions, resolveRunBudget } from './runopts.js'; // addendum v9 §48.5 (B5) — options de run façon Hermes (module pur) ; P5.5 — resolveRunBudget (budget effectif du run)
import { readDoc, maxCharsForKind } from './memory.js'; // P4.4 — lecture seule de MEMORY.md/USER.md d'un profil (aucun cycle : memory.js n'importe que paths.js)
import { readProfileSoul } from '../features/profiles.js'; // §48.5 — SOUL du profil de l'agent (lecture seule ; aucun cycle : profiles.js n'importe que mcp.js → core/config.js)
import { // U1 (CONTRACT-USAGE.md) — capture usage par run + contexte live (chemin headless) ;
  usageDbOf, ensureUsageTable, upsertUsageRun, normalizeHeadlessExport, buildUsagePayload, entryTokens,
} from './usage.js'; // module quasi-pur (aucun cycle : usage.js n'importe que analytics.js + paths.js)

const STDERR_MAX = 64 * 1024;
const KILL_GRACE_MS = 5000;
const NDJSON_MAX = 1024 * 1024; // M14 — plafond du buffer NDJSON en attente (1 Mo)

// M5 — resserre les permissions de tout ce que vibe a écrit dans runsDir/<runId>
// (fichiers 0600, répertoires 0700 ; symlinks ignorés, jamais suivis)
function lockDownRunDir(runDir, depth = 0) {
  try { fs.chmodSync(runDir, 0o700); } catch { /* ignore */ }
  if (depth > 4) return;
  let entries = [];
  try { entries = fs.readdirSync(runDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(runDir, e.name);
    try {
      if (e.isDirectory()) { fs.chmodSync(p, 0o700); lockDownRunDir(p, depth + 1); }
      else if (e.isFile()) fs.chmodSync(p, 0o600);
    } catch { /* ignore */ }
  }
}

/* ================= Pont headless (vibe -p --output streaming) — backup ================= */

function createHeadlessBridge({ config, store, logger, sse, audit, emit }) {
  const runs = new Map(); // runId -> { child, sessionId, stopRequested, timedOut, ip, runOpts }
  let versionCache = null;

  // U1 — handle db pour la persistance usage (store.db = handle openStateDb ; null en mode
  // JSON pur → persistance usage skippée). Jamais de throw ici.
  const usageDb = usageDbOf(store);
  // U1 — écriture usage BEST-EFFORT : une erreur d'écriture usage ne doit JAMAIS faire échouer
  // un run → warn sans contenu + le run continue.
  function usageSafe(what, fn) {
    if (!usageDb) return;
    try {
      fn(usageDb);
    } catch (e) {
      logger.warn('usage ' + what + ' échoué (best-effort, run inchangé):', String((e && e.message) || e).slice(0, 200));
    }
  }
  // U1 — ligne usage_runs complète depuis l'état usage du run (métadonnées FIGÉES au démarrage).
  function usageRowFor(run, extra = {}) {
    const st = (run && run.usage) || {};
    return {
      runId: run.runId,
      sessionId: st.sessionId || run.sessionId,
      profile: st.profile ?? null,
      agent: st.agent ?? null,
      model: st.model ?? null,
      source: st.source || 'web',
      startedAt: st.startedAt || null,
      status: 'running',
      ...extra,
    };
  }

  // addendum v9 §48.5 (B5) — options de run « façon Hermes » résolues pour chaque run.
  // readSoul lit le SOUL.md du profil de l'agent (readProfileSoul, lecture seule) ;
  // toute erreur → '' (un SOUL illisible ne bloque jamais le run).
  const readSoul = (name) => {
    try { return readProfileSoul({ config }, name); } catch { return ''; }
  };
  // P4.4 — snapshot mémoire GELÉ au premier run : pour une session ayant un profil
  // (session.profile || session.agent) et sans vibeSessionId (1er run), on lit UNE FOIS
  // MEMORY.md + USER.md via readDoc (src/core/memory.js, lecture seule) et on stocke le
  // snapshot sur la session (champ memorySnapshot { memory, user, at }, persisté via la
  // colonne meta de state.db). Les runs suivants RÉUTILISENT ce snapshot tel quel — la
  // mémoire écrite en cours de session n'est JAMAIS relue ni réinjectée (elle n'apparaît
  // que dans la session suivante). Fonctionne quel que soit le workdir (web, gateway,
  // cron) : l'injection passe par le préfixe du prompt (runopts), pas par AGENTS.md.
  function ensureMemorySnapshot(session) {
    const sess = session || {};
    const profile =
      typeof sess.profile === 'string' && RE_ID.test(sess.profile) ? sess.profile
        : typeof sess.agent === 'string' && RE_ID.test(sess.agent) ? sess.agent
          : '';
    if (!profile) return;
    if (sess.memorySnapshot || sess.vibeSessionId) return; // snapshot déjà gelé, ou run pas premier
    let memory = '';
    let user = '';
    try {
      const m = readDoc({ config }, profile, 'memory');
      if (typeof m === 'string') memory = m; // null (profil inconnu) → ''
    } catch { /* profil illisible → mémoire vide, le run n'est pas bloqué */ }
    try {
      const u = readDoc({ config }, profile, 'user');
      if (typeof u === 'string') user = u;
    } catch { /* idem */ }
    // plafonds du moment, pour afficher la place utilisée dans le bloc mémoire (buildMemoryBlock)
    let limits;
    try { limits = { memory: maxCharsForKind('memory'), user: maxCharsForKind('user') }; } catch { limits = undefined; }
    sess.memorySnapshot = { memory, user, at: new Date().toISOString(), ...(limits ? { limits } : {}) };
    sess.updatedAt = new Date().toISOString();
    try { saveSessionMeta(store, sess); } catch { /* persisté au prochain save meta du run de toute façon */ }
  }
  function runOptsFor(session, opts = {}) {
    ensureMemorySnapshot(session); // P4.4 — capture une fois au 1er run, puis snapshot gelé
    const runOpts = resolveSessionRunOptions({
      config, store, session, gateway: opts.gateway, readSoul,
      // source brute du run (VCW_RUN_SOURCE) : sert au mode d'écriture annoncé dans le bloc mémoire
      runSource: runContextEnv(session, config, opts).VCW_RUN_SOURCE,
    });
    // P5.5 — budget EFFECTIF du run, résolu ici : explicite/job (opts.maxPrice/maxTokens, ex.
    // job cron ou curator P4.6) > platformBudgets[kind de source] (settings.v9) > budgets
    // global (settings.v9.budgets) > rien. 0 = « pas de budget » → champ non résolu (null),
    // JAMAIS passé en flag (--max-price 0 n'est jamais émis).
    runOpts.budget = resolveRunBudget({
      session,
      settings: store && typeof store.getSettings === 'function' ? store.getSettings() : {},
      source: runOpts.source,
      gateway: opts.gateway,
      budget: { maxPrice: opts.maxPrice, maxTokens: opts.maxTokens },
    });
    return runOpts;
  }

  // §48.5 — toolsets par source : appliqués via `--enabled-tools <glob>` (répété) SI le
  // binaire l'expose (`vibe --help` contient --enabled-tools). Détection mise en cache au
  // 1er besoin ; si le flag est absent, les toolsets sont ignorés (warn) plutôt que de
  // casser le spawn avec un flag inconnu sur un vibe ancien.
  // F9 (relecteur verify-p4) — même mécanisme pour --max-price/--max-tokens : texte du
  // `vibe --help` mis en cache UNE FOIS (partagé), plus une sonde d'acceptation des options
  // inconnues (option bidon + --version : un parser strict de binaire legacy répond
  // « unknown option » + exit != 0 ; un binaire qui tolère les options inconnues répond 0,
  // auquel cas passer --max-price est sans danger même s'il ne le connaît pas).
  let helpTextP = null;
  function vibeHelpText() {
    if (!helpTextP) {
      helpTextP = new Promise((resolve) => {
        let child;
        try {
          child = spawn(config.vibeBin, ['--help'], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
          resolve('');
          return;
        }
        let out = '';
        const to = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve('');
        }, 8000);
        if (typeof to.unref === 'function') to.unref();
        child.stdout.on('data', (c) => { if (out.length < 256 * 1024) out += c.toString('utf8'); });
        child.stderr.on('data', () => {});
        child.on('error', () => { clearTimeout(to); resolve(''); });
        child.on('close', () => { clearTimeout(to); resolve(out); });
      });
    }
    return helpTextP;
  }

  let enabledToolsFlagP = null;
  function enabledToolsFlagSupported() {
    if (!enabledToolsFlagP) enabledToolsFlagP = vibeHelpText().then((out) => out.includes('--enabled-tools'));
    return enabledToolsFlagP;
  }

  // F9 — sonde : le binaire tolère-t-il les options inconnues ? (option bidon sans aucun
  // sous-chaîne '-p' + --version ; exit 0 et pas de « unknown option » → tolérant).
  // Mise en cache UNE FOIS par pont.
  let unknownFlagToleratedP = null;
  function unknownFlagTolerated() {
    if (!unknownFlagToleratedP) {
      unknownFlagToleratedP = new Promise((resolve) => {
        let child;
        try {
          child = spawn(config.vibeBin, ['--vcwprobe9x', '--version'], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
          resolve(false);
          return;
        }
        let err = '';
        const to = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve(false);
        }, 8000);
        if (typeof to.unref === 'function') to.unref();
        child.stdout.on('data', () => {});
        child.stderr.on('data', (c) => { if (err.length < 64 * 1024) err += c.toString('utf8'); });
        child.on('error', () => { clearTimeout(to); resolve(false); });
        child.on('close', (code) => {
          clearTimeout(to);
          resolve(code === 0 && !/unknown|unrecognized|invalid|not recognized|not supported/i.test(err));
        });
      });
    }
    return unknownFlagToleratedP;
  }

  // F9 — le binaire accepte-t-il --max-price / --max-tokens ? Oui si `vibe --help` les liste,
  // OU s'il tolère les options inconnues (passer le flag est alors sans danger). Détecté UNE
  // FOIS (mis en cache), jamais à chaque run.
  let budgetFlagsP = null;
  function budgetFlagsSupported() {
    if (!budgetFlagsP) {
      budgetFlagsP = Promise.all([vibeHelpText(), unknownFlagTolerated()]).then(([help, tolerant]) => ({
        maxPrice: help.includes('--max-price') || tolerant,
        maxTokens: help.includes('--max-tokens') || tolerant,
      }));
    }
    return budgetFlagsP;
  }
  let budgetWarned = false; // F9 — warn UNE FOIS si un budget demandé n'est pas supporté

  // Version mise en cache au démarrage
  function getVersion() {
    if (versionCache !== null) return Promise.resolve(versionCache);
    return new Promise((resolve) => {
      let child;
      try {
        // env assaini : le token web ne doit jamais fuiter dans un process fils (/proc/<pid>/environ)
        child = spawn(config.vibeBin, ['--version'], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        versionCache = null;
        resolve(null);
        return;
      }
      let out = '';
      child.stdout.on('data', (c) => {
        if (out.length < STDERR_MAX) out += c.toString('utf8'); // M14 — buffer de lecture plafonné
      });
      child.stderr.on('data', () => {});
      child.on('error', () => {
        versionCache = null;
        resolve(null);
      });
      child.on('close', (code) => {
        versionCache = code === 0 ? (out.trim().split('\n')[0] || null) : null;
        resolve(versionCache);
      });
    });
  }

  // Pour le log : le texte du prompt n'est jamais loggé, seule sa longueur (§1)
  function elideArgs(args) {
    return args.map((a, i) => (args[i - 1] === '-p' || args[i - 1] === '--prompt' ? `<texte:${a.length} car.>` : a));
  }

  // §6 — 1er message : vibe --workdir W -p TEXT --output streaming --max-turns N --approval-policy P
  //        [--model M] [--agent A] [--enabled-tools G]… --output-dir DATADIR/runs/RUNID ;
  //        messages suivants : + --resume SID.
  // addendum v9 §48.5 (B5) : `runOpts` (résolu par startRun via resolveSessionRunOptions) pilote
  //   --approval-policy (session > platformApprovals[source] > défaut), les toolsets par
  //   source (--enabled-tools <glob> répété, si le binaire l'expose) et le prefix SOUL injecté
  //   dans le -p du PREMIER run uniquement (même condition firstRun que les skills §16.1.3).
  function buildArgs(session, text, runId, workdirReal, runOpts, flags, opts = {}) {
    const firstRun = !session.vibeSessionId;
    let prompt = text;
    // P4.4 — bloc mémoire (consignes + snapshot gelé [MEMORY]/[USER]) : injecté au PREMIER
    // message de la session uniquement, comme le SOUL — avec --resume, vibe garde ce message
    // dans son historique (le réinjecter ajoutait une copie par tour). Quel que soit le workdir
    // (web, gateway, cron) : l'injection passe par le préfixe du prompt, pas par AGENTS.md.
    if (firstRun && runOpts.memoryPrefix) prompt = runOpts.memoryPrefix + prompt;
    // §48.5 — injection du SOUL au premier message du run (session neuve) uniquement, AVANT le
    // bloc mémoire : ordre final = [SOUL] (identité) → mémoire → message
    if (firstRun && runOpts.promptPrefix) prompt = runOpts.promptPrefix + prompt;
    // §16.1.3 — premier run d'une session (!vibeSessionId) : préfixe le prompt des skills
    // préchargées (contenu jamais loggué : elideArgs ne loggue que la longueur du -p)
    prompt = applySkillsPrefix(session, config, prompt, firstRun, logger);
    // v9 vision — images jointes : déposées dans le workdir par server.js ; le CLI headless
    // n'a pas de bloc image, on les mentionne pour que l'agent les lise via read_file
    if (Array.isArray(opts.images) && opts.images.length) {
      prompt += '\n\n[Images jointes dans le workdir : ' + opts.images.map((i) => i.name).join(', ') + ' — lis-les avec read_file]';
    }
    const args = [
      '--workdir', workdirReal,
      '-p', prompt,
      '--output', 'streaming',
      '--max-turns', String(config.maxTurns),
      '--approval-policy', runOpts.approvalPolicy, // §48.5 — policy résolue (session > source > config.defaultApproval)
    ];
    // P5.5 + P4.6 — budget EFFECTIF du run (runOpts.budget, résolu job > source > global) :
    // --max-price / --max-tokens passés au binaire UNIQUEMENT quand résolus à une valeur > 0
    // (0 = pas de budget → JAMAIS de flag à 0) ET acceptés par le binaire (F9 : détection
    // unique via vibe --help / sonde, mise en cache ; un binaire legacy qui répondrait
    // « unknown option » ne reçoit JAMAIS ces flags). Sans budget résolu : aucun flag
    // (comportement inchangé).
    const budget = flags.budget || {};
    const effMaxPrice = Number(runOpts.budget && runOpts.budget.maxPrice);
    if (budget.maxPrice && Number.isFinite(effMaxPrice) && effMaxPrice > 0) {
      args.push('--max-price', String(effMaxPrice));
    }
    const effMaxTokens = Number(runOpts.budget && runOpts.budget.maxTokens);
    if (budget.maxTokens && Number.isFinite(effMaxTokens) && effMaxTokens > 0) {
      args.push('--max-tokens', String(Math.trunc(effMaxTokens)));
    }
    // /!\ --model n'est accepté par vibe que pour une NOUVELLE session
    // ("Error: --model only applies to a new session") : on ne le passe pas avec --resume.
    // P0-5 — changement de modèle en cours de conversation : en headless c'est impossible
    // (vibe refuse --model avec --resume, limitation du binaire, pas de fix côté Skiron).
    // Si session.model a été modifié via PATCH /api/sessions/:id/model alors que la session
    // vibe existe déjà (session.vibeModel = modèle à la création), on ne peut pas l'appliquer :
    // on loggue un avertissement. Seul le mode ACP permet le changement à chaud
    // (set_config_option model sur session resumée, voir vibe-acp.js).
    if (session.model && !session.vibeSessionId) {
      args.push('--model', session.model);
    } else if (session.model && session.vibeSessionId && session.vibeModel && session.model !== session.vibeModel) {
      logger.warn(
        `session ${session.id}: modèle demandé '${session.model}' ≠ modèle de la session vibe '${session.vibeModel}' — ` +
          'changement impossible en headless (--resume refuse --model) ; nouvelle session vibe requise (ou passer en mode ACP)'
      );
    }
    if (session.agent) args.push('--agent', session.agent);
    if (session.vibeSessionId) args.push('--resume', session.vibeSessionId);
    // §48.5 — toolsets par source : --enabled-tools <glob> (répété) si `vibe --help` l'expose
    if (flags.toolsFlag) for (const g of runOpts.toolGlobs) args.push('--enabled-tools', g);
    args.push('--output-dir', path.join(config.runsDir, runId));
    return args;
  }

  function hasActiveRun(session) {
    return Boolean(session.activeRunId && runs.has(session.activeRunId));
  }

  // async (détection mise en cache du flag --enabled-tools, §48.5) : l'API du wrapper
  // createVibeBridge reste inchangée (startRun était déjà awaité par tous les appelants).
  async function startRun(session, text, opts = {}) {
    if (hasActiveRun(session)) {
      const e = new Error('un run est déjà actif sur cette session');
      e.code = 'conflict';
      throw e;
    }
    // M1 — vibeSessionId (reçu d'un run précédent ou d'un restore) n'est JAMAIS un chemin :
    // on ne le passe en --resume que s'il matche ^[A-Za-z0-9_-]{1,64}$
    if (session.vibeSessionId != null && session.vibeSessionId !== '' && !RE_ID.test(String(session.vibeSessionId))) {
      const e = new Error('vibeSessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      e.status = 400;
      e.code = 'bad_request';
      throw e;
    }
    // H1 — défense en profondeur : realpath(session.workdir) doit rester dans allowedDirs
    // avant chaque spawn, sinon on refuse le run (le store a pu être altéré hors UI)
    const workdirReal = assertWorkdir(config.allowedDirs, session.workdir);
    // addendum v9 §48.5 (B5) — options de run résolues pour cette session
    // (source = session.gateway || opts.gateway || session.source || 'web')
    const runOpts = runOptsFor(session, opts);
    logger.info(
      'run options',
      'source=' + runOpts.source,
      'policy=' + runOpts.approvalPolicy,
      'toolsets=' + runOpts.toolGlobs.length,
      'soul=' + (runOpts.promptPrefix ? runOpts.promptPrefix.length + ' car.' : 'non'),
      'memory=' + (runOpts.memoryPrefix && !session.vibeSessionId ? runOpts.memoryPrefix.length + ' car.' : 'non'),
      'budget=' + (runOpts.budget && (runOpts.budget.maxPrice > 0 || runOpts.budget.maxTokens > 0) ? 'oui' : 'non') // P5.5 — montants jamais loggués ici
    ); // jamais de contenu (SOUL, mémoire, prompt, globs) loggué — le spawn loggue le -p élidé
    const runId = crypto.randomUUID();
    const runDir = path.join(config.runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 }); // M5 — répertoire run en 0700
    try { fs.chmodSync(runDir, 0o700); } catch { /* umask permissif */ }
    const run = { child: null, sessionId: session.id, runId, stopRequested: false, timedOut: false, ndjsonOverflow: false, ip: opts.ip || '-', runOpts, usage: null }; // usage: U1
    // posé AVANT le 1er await ci-dessous → un 2e startRun concurrent reste bien en 409 conflict
    runs.set(runId, run);
    session.activeRunId = runId;
    session.updatedAt = new Date().toISOString();
    // P2.2c — save META-ONLY (activeRunId/updatedAt, sans la clé entries) : pas de resync
    // complet O(n) des entries au démarrage du run (les lignes NDJSON passent par upsertEntry)
    saveSessionMeta(store, session);

    // U1 — capture usage : état du run + ligne usage_runs au DÉMARRAGE (best-effort).
    // Métadonnées figées depuis la session au démarrage ; source = VCW_RUN_SOURCE.
    // tokens = cumul des entries NDJSON du run (extractTokens) ; sawTokens = au moins une
    // entry portait de l'usage (sinon repli sur export.json à la fin).
    run.usage = {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
      sawTokens: false,
      sessionId: String(session.id),
      profile: typeof session.profile === 'string' && session.profile ? session.profile : null,
      agent: typeof session.agent === 'string' && session.agent ? session.agent : null,
      model: typeof session.model === 'string' && session.model ? session.model : null,
      source: runContextEnv(session, config, opts).VCW_RUN_SOURCE || 'web',
      startedAt: new Date().toISOString(),
    };
    usageSafe('start', (db) => {
      ensureUsageTable(db);
      upsertUsageRun(db, usageRowFor(run));
    });

    // §48.5 — toolsets par source : appliqués seulement si `vibe --help` expose --enabled-tools
    const toolsFlag = runOpts.toolGlobs.length > 0 ? await enabledToolsFlagSupported() : false;
    if (runOpts.toolGlobs.length > 0 && !toolsFlag) {
      logger.warn('vibe sans --enabled-tools (vibe --help) : toolsets ignorés pour la source', runOpts.source);
    }
    // F9 + P5.5 — budget du run (runOpts.budget résolu : job > source > global ; > 0 uniquement) :
    // --max-price/--max-tokens passés seulement si le binaire les accepte (détection unique
    // mise en cache : vibe --help les liste, ou options inconnues tolérées) ; sinon warn UNE
    // FOIS et lancement SANS les flags (jamais de spawn en « unknown option »)
    const bPrice = Number(runOpts.budget && runOpts.budget.maxPrice);
    const bTokens = Number(runOpts.budget && runOpts.budget.maxTokens);
    const wantsPrice = Number.isFinite(bPrice) && bPrice > 0;
    const wantsTokens = Number.isFinite(bTokens) && bTokens > 0;
    const budget = (wantsPrice || wantsTokens) ? await budgetFlagsSupported() : { maxPrice: false, maxTokens: false };
    if ((wantsPrice && !budget.maxPrice) || (wantsTokens && !budget.maxTokens)) {
      if (!budgetWarned) {
        budgetWarned = true;
        logger.warn('vibe n’accepte pas --max-price/--max-tokens (vibe --help) : budget du run ignoré, lancement sans ces flags');
      }
    }
    const args = buildArgs(session, text, runId, workdirReal, runOpts, { toolsFlag, budget }, opts);
    logger.info('spawn', config.vibeBin, JSON.stringify(elideArgs(args)));

    let child;
    try {
      // F6 (S6) + F15 (B12) — env de contexte du run posée au spawn (héritée par le pont MCP fils
      // du process vibe) : VCW_RUN_PROFILE / VCW_RUN_SOURCE / VCW_RUN_CHAT / VCW_RUN_SESSION /
      // VCW_RUN_WORKDIR (workdir de la session → cwd des sous-runs vcw_delegate) — via le helper
      // partagé runContextEnv (vibe-acp.js), après sanitizedChildEnv() pour que ces valeurs
      // explicites priment
      child = spawn(config.vibeBin, args, {
        env: { ...sanitizedChildEnv(), ...runContextEnv(session, config, opts) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(runId, null, null, err, '');
      throw err;
    }
    run.child = child;

    let stderrBuf = '';
    let pending = '';

    child.stdout.on('data', (chunk) => {
      pending += chunk.toString('utf8');
      if (pending.length > NDJSON_MAX) {
        // M14 — ligne NDJSON interminable > 1 Mo : kill du fils (état error) + libération du buffer
        run.ndjsonOverflow = true;
        logger.warn('buffer NDJSON > plafond (1 Mo), kill du fils', runId);
        pending = '';
        sse.broadcast(session.id, 'error', { runId, message: 'flux vibe trop volumineux (plafond NDJSON dépassé)' });
        try { child.kill('SIGTERM'); } catch {}
        const killer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, KILL_GRACE_MS);
        if (typeof killer.unref === 'function') killer.unref();
        return;
      }
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx).trim();
        pending = pending.slice(idx + 1);
        if (!line) continue;
        handleLine(session, runId, line);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < STDERR_MAX) stderrBuf += chunk.toString('utf8');
    });

    // §5.11 — timeout : SIGTERM, 5 s, puis SIGKILL
    const timer = setTimeout(() => {
      run.timedOut = true;
      logger.warn('run timeout, SIGTERM', runId);
      try {
        child.kill('SIGTERM');
      } catch {}
      const killer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }, config.runTimeoutSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', (err) => {
      logger.error('échec spawn vibe:', err.message);
      sse.broadcast(session.id, 'error', { runId, message: 'échec du lancement de vibe' });
      finish(runId, null, null, err, stderrBuf);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (pending.trim()) handleLine(session, runId, pending.trim());
      finish(runId, code, signal, null, stderrBuf);
    });

    return runId;
  }

  function handleLine(session, runId, line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      logger.warn('ligne NDJSON invalide ignorée (longueur', line.length, ')');
      sse.broadcast(session.id, 'error', { runId, message: 'ligne NDJSON invalide reçue de vibe' });
      return;
    }
    // P2.6 — chaque ligne NDJSON est écrite directement en base (upsert par id, runId
    // tagué), sans saveSession par ligne : un kill -9 ne perd aucune ligne reçue.
    // Le store met aussi à jour la session en mémoire (cache d'identité).
    try {
      store.upsertEntry(session.id, entry, { runId });
    } catch (e) {
      logger.warn('upsertEntry (headless) échoué:', String((e && e.message) || e).slice(0, 200));
    }
    if (entry && entry.sessionId) {
      const sid = String(entry.sessionId);
      // M1 — un id de session vibe n'est jamais un chemin : on ne le persiste que s'il
      // matche ^[A-Za-z0-9_-]{1,64}$ (il sert ensuite dans des path.join côté vibe-acp)
      if (RE_ID.test(sid)) {
        session.vibeSessionId = sid;
        // P0-5 — mémoriser le modèle avec lequel la session vibe a été créée (passé via
        // --model au premier run). En headless, --model est refusé sur --resume : si
        // session.model change ensuite (PATCH /api/sessions/:id/model), on ne pourra pas
        // l'appliquer. Ce champ sert à détecter le décalage et à warn (voir buildArgs).
        if (!session.vibeModel && session.model) session.vibeModel = session.model;
      } else logger.warn('sessionId reçu de vibe ignoré (hors ^[A-Za-z0-9_-]{1,64}$), longueur', sid.length);
    }
    sse.broadcast(session.id, 'entry', entry);

    // U1 — capture usage headless LIVE : une entry NDJSON portant des champs d'usage alimente
    // le cumul du run (entryTokens = extractTokens) → persistance (best-effort) + event SSE
    // 'usage'. Contexte et coût INDISPONIBLES en live headless → null (le coût est lu dans
    // export.json à la fin du run ; le contexte est absent du schéma export v1 — limite documentée).
    {
      const run = runs.get(runId);
      const st = run && run.usage;
      if (st) {
        const t = entryTokens(entry);
        let any = false;
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
          if (t[k] > 0) any = true;
          st.tokens[k] += t[k];
        }
        if (any) {
          st.sawTokens = true;
          st.tokens.total = st.tokens.input + st.tokens.output + st.tokens.cacheRead + st.tokens.cacheWrite + st.tokens.reasoning;
          usageSafe('update', (db) => {
            ensureUsageTable(db);
            upsertUsageRun(db, usageRowFor(run, {
              tokensInput: st.tokens.input,
              tokensOutput: st.tokens.output,
              tokensCacheRead: st.tokens.cacheRead,
              tokensCacheWrite: st.tokens.cacheWrite,
              tokensReasoning: st.tokens.reasoning,
            }));
            const payload = buildUsagePayload({
              sessionId: String(session.id),
              runId,
              context: { used: null, size: null },
              run: { tokens: st.tokens, costUsd: null },
            });
            if (payload) sse.broadcast(session.id, 'usage', payload);
          });
        }
      }
    }
  }

  function finish(runId, code, signal, spawnErr, stderrBuf) {
    const run = runs.get(runId);
    if (!run) return;
    runs.delete(runId);
    // B14 — run terminé : annule l'escalade SIGKILL du stop (évite de tuer un pid réutilisé)
    if (run.stopKiller) {
      clearTimeout(run.stopKiller);
      run.stopKiller = null;
    }
    // M5 — fichiers écrits par vibe dans runsDir/<runId> (export.json…) : 0600 explicite
    lockDownRunDir(path.join(config.runsDir, runId));
    const session = store.getSession(run.sessionId);

    let state;
    if (spawnErr) state = 'error';
    else if (run.stopRequested) state = 'stopped';
    else if (run.timedOut || run.ndjsonOverflow) state = 'error'; // M14 — plafond NDJSON dépassé = erreur
    else if (code === 0 || code === 3) state = 'done'; // §6 — exit 0 ou 3 = done
    else state = 'error';

    if (session) {
      session.activeRunId = null;
      session.updatedAt = new Date().toISOString();
      // P2.6 — meta-only : les entrées ont été écrites ligne à ligne (upsertEntry dans
      // handleLine), pas de resync complet du transcript ici
      const { entries, ...meta } = session;
      store.saveSession(meta);
    }
    // U1 — finalise la ligne usage_runs du run (best-effort) + dernier event SSE 'usage'
    // AVANT le broadcast 'status' : tokens = somme des entries du run (extractTokens) ; si
    // AUCUNE entry ne portait d'usage, repli sur export.usage (CE RUN SEUL, run_export.py) ;
    // coût depuis export.json cost_usd (stocké TEL QUEL) ; contexte ABSENT du schéma export
    // v1 → null (limite documentée, champs lus s'ils apparaissent un jour).
    if (run.usage) {
      usageSafe('finish', (db) => {
        ensureUsageTable(db);
        let exp = null;
        if (RE_ID.test(String(runId))) { // runId = uuid serveur — jamais un chemin fourni par le fils
          try {
            exp = normalizeHeadlessExport(JSON.parse(fs.readFileSync(path.join(config.runsDir, String(runId), 'export.json'), 'utf8')));
          } catch { /* pas d'export.json (binaire ancien, crash, run arrêté) → null */ }
        }
        const st = run.usage;
        const tokens = st.sawTokens ? st.tokens : (exp && exp.tokens ? exp.tokens : null);
        const costUsd = exp ? exp.costUsd : null;
        const ctx = exp ? { used: exp.contextUsed, size: exp.contextSize } : { used: null, size: null };
        upsertUsageRun(db, usageRowFor(run, {
          status: state,
          finishedAt: new Date().toISOString(),
          tokensInput: tokens ? tokens.input : null,
          tokensOutput: tokens ? tokens.output : null,
          tokensCacheRead: tokens ? tokens.cacheRead : null,
          tokensCacheWrite: tokens ? tokens.cacheWrite : null,
          tokensReasoning: tokens ? tokens.reasoning : null,
          costUsd,
          contextUsed: ctx.used,
          contextSize: ctx.size,
        }));
        const payload = buildUsagePayload({
          sessionId: String(run.sessionId),
          runId,
          context: ctx,
          run: { tokens: tokens || {}, costUsd },
        });
        if (payload) sse.broadcast(run.sessionId, 'usage', payload);
      });
    }
    sse.broadcast(run.sessionId, 'status', {
      runId,
      state,
      ...(code !== null && code !== undefined ? { exitCode: code } : {}),
      ...(signal ? { signal } : {}),
    });
    if (typeof emit === 'function') emit(session, state); // hook fin de run (mémoire profil…)
    if (audit) audit(run.ip, 'run.finish', `${run.sessionId}/${runId}`, state);
    if (state === 'error') {
      logger.warn('run terminé en erreur', runId, 'exit=', code, 'signal=', signal);
      if (stderrBuf) logger.warn('stderr vibe (tronqué):', stderrBuf.slice(0, 2000));
    } else {
      logger.info('run terminé', runId, 'state=', state, 'exit=', code);
    }
  }

  // §5.12 — stop : SIGTERM sur le process fils, puis escalade SIGKILL après KILL_GRACE_MS
  // (B14 — même escalade que le timeout §5.11 : un fils qui ignore/attrape SIGTERM devait
  // pouvoir être tué quand même, sinon le run restait actif indéfiniment)
  function stopSession(session) {
    if (!hasActiveRun(session)) return false;
    const run = runs.get(session.activeRunId);
    run.stopRequested = true;
    try {
      run.child.kill('SIGTERM');
    } catch {}
    if (run.stopKiller) clearTimeout(run.stopKiller);
    run.stopKiller = setTimeout(() => {
      run.stopKiller = null;
      try {
        run.child.kill('SIGKILL');
      } catch {}
    }, KILL_GRACE_MS);
    if (typeof run.stopKiller.unref === 'function') run.stopKiller.unref();
    return true;
  }

  return { getVersion, startRun, stopSession, hasActiveRun };
}

/* ================= Wrapper : choisit ACP ou headless ================= */

export function createVibeBridge(ctx) {
  const { config, logger } = ctx;
  // hooks de fin de run (ex. mémoire persistante des profils) : onRunFinished(fn(session, state))
  const hooks = [];
  const emit = (session, state) => {
    for (const h of hooks) {
      try { h(session, state); } catch (e) {
        logger.warn('hook runFinished:', String((e && e.message) || e).slice(0, 150));
      }
    }
  };
  const headless = createHeadlessBridge({ ...ctx, emit });
  const acp = createAcpBridge({ ...ctx, emit });

  // Détection ACP lancée au boot ; en mode auto, le 1er run attend cette détection
  const mode = config.vibeMode; // 'auto' | 'acp' | 'headless'
  const acpReadyP = acp.detect();
  let acpReady = mode !== 'auto';
  acpReadyP.then((ok) => {
    acpReady = ok;
    logger.info(mode === 'auto'
      ? `pont vibe : mode auto → ${ok ? 'ACP (vibe-acp, streaming token-par-token)' : 'headless (vibe-acp indisponible, backup)'} (${config.acpBin})`
      : `pont vibe : mode forcé ${mode}`);
  });

  function pick() {
    if (mode === 'headless') return headless;
    if (mode === 'acp') return acp;
    return acpReady ? acp : headless; // auto
  }

  return {
    getVersion: () => headless.getVersion(),
    onRunFinished(fn) {
      if (typeof fn === 'function') hooks.push(fn);
    },
    async startRun(session, text, opts = {}) {
      if (mode === 'auto') acpReady = await acpReadyP;
      // H1 — défense en profondeur : realpath(session.workdir) dans allowedDirs avant tout spawn
      // (les deux ponts re-vérifient aussi juste avant leur spawn respectif)
      assertWorkdir(config.allowedDirs, session.workdir);
      const bridge = pick();
      return bridge.startRun(session, text, opts);
    },
    stopSession(session) {
      if (acp.stopSession(session)) return true;
      return headless.stopSession(session);
    },
    hasActiveRun(session) {
      return acp.hasActiveRun(session) || headless.hasActiveRun(session);
    },
  };
}
