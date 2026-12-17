// server.js — Skiron backend-core (contrat §4)
// node:http pur, zéro dépendance externe. Démarrage : `node server.js` (refus sans VIBECODEWEB_TOKEN >= 16 car.)
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

import { loadConfig } from './src/core/config.js';
import { createLogger } from './src/core/logger.js';
import { createAuth } from './src/core/auth.js';
import { createApp, sendJson, httpError } from './src/core/httpd.js';
import { createStore, migrateSessionsJson, saveSessionMeta } from './src/core/store.js'; // P2.5/P2.7 — store hybride + migration douce ; P2.2c — saveSessionMeta (saves meta-only, aucun resync d'entries)
// P2.5 — db.js importe STATISTIQUEMENT node:sqlite : import dynamique APRÈS le garde-fou ci-dessous,
// sinon un Node sans sqlite mourrait sur l'import statique avant le message clair du garde-fou.
import { sanitizeV9 } from './src/core/runopts.js'; // addendum v9 §48.5 — normalisation de settings.v9 (GET/PUT /api/settings)
import { createSseHub } from './src/core/sse.js';
import { createVibeBridge } from './src/core/vibe.js';
import { scanSubagents } from './src/core/vibe-acp.js';
import { loadFeatures } from './src/core/features.js';
import { searchSessions, sessionToMarkdown } from './src/core/search.js'; // addendum v8 — recherche/export de sessions
import { createMistralBridge } from './src/features/mistral.js'; // addendum v3 §12.4

// P2.1 — garde-fou boot : la persistance (phase 2, data/state.db) s'appuie sur le module
// intégré node:sqlite, disponible SANS flag depuis Node 22.13 (voir engines dans package.json).
// Import dynamique au tout premier plan du boot : si le module est absent (Node trop ancien
// ou build sans SQLite), message explicite + exit 1 — on ne démarre pas « à moitié ».
try {
  await import('node:sqlite');
} catch {
  console.error(
    '[démarrage] ERREUR : module node:sqlite introuvable — Node >= 22.13 requis ' +
      '(module node:sqlite intégré, utilisable sans flag). Mettez à jour Node ' +
      '(voir "engines" dans package.json).'
  );
  process.exit(1);
}
// P2.5 — import dynamique de db.js (qui importe node:sqlite en statique) une fois le garde-fou passé
const { openStateDb, assertFts5Available } = await import('./src/core/db.js');
// P5.1 — snapshots automatiques (data/state-snapshots/<ts>/) : import dynamique comme db.js,
// car backup.js importe node:sqlite en statique → placé APRÈS le garde-fou node:sqlite ci-dessus.
// Le core (db.js) n'importe PAS la feature : il reçoit le hook onBeforeMigrate en option.
const { createSnapshot, latestSnapshotManifest } = await import('./src/features/backup.js');
// P2.2b — smoke test FTS5 au boot, juste après le garde-fou node:sqlite : crée une table FTS5 en
// :memory:, indexe, MATCH, drop (assertFts5Available, src/core/db.js). Si ce Node embarque un
// SQLite compilé SANS FTS5 — entries_fts en dépend — message clair + exit 1 : on ne démarre pas
// « à moitié » avec une recherche plein texte cassée.
try {
  assertFts5Available();
} catch (err) {
  console.error(
    '[démarrage] ERREUR : FTS5 indisponible dans node:sqlite (CREATE VIRTUAL TABLE … USING fts5 a échoué) — ' +
      'la recherche plein texte (entries_fts, data/state.db) est requise. ' +
      (err && err.message ? `Détail : ${err.message}` : '')
  );
  process.exit(1);
}

// M5 — umask restrictif posé AU PREMIER OCTET du boot : tout fichier/répertoire créé
// ensuite par le process (dataDir, runsDir, store, logs, pièces jointes, runs) naît
// au plus en 0600/0700, même si l'umask système est permissif.
process.umask(0o077);

const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// §5.1 — refus de démarrer sans VIBECODEWEB_TOKEN (>= 16 caractères) : exit 1 + message clair
let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[démarrage] ERREUR : ${err.message}`);
  process.exit(1);
}

// M5 — dataDir et runsDir en 0700 : créés avec ce mode (umask 077 posé plus haut) et
// resserrés par chmodSync s'ils existaient déjà avec des droits plus larges.
for (const dir of [config.dataDir, config.runsDir]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

const logger = createLogger(config.dataDir);

// CWE-754 — aucun crash process sur erreur non catchée : on loggue la stack côté serveur
// (jamais renvoyée au client) et le process continue de servir. Les streams de fichiers
// sont en plus protégés individuellement (httpd.js serveStatic, route files ci-dessous).
process.on('unhandledRejection', (err) => {
  logger.error('unhandledRejection', err && err.stack ? err.stack : String(err));
});
process.on('uncaughtException', (err) => {
  logger.error('uncaughtException', err && err.stack ? err.stack : String(err));
});

// P2.5/P2.7 — persistance phase 2 : sessions + entries dans data/state.db (SQLite WAL via openStateDb,
// migrations appliquées), source UNIQUE (plus aucun sessions.json écrit). teams/projects/settings
// restent en JSON dans le store. Garde-fou P2.1 ci-dessus : node:sqlite est forcément présent ici.
// P5.1(a) — option onBeforeMigrate : un snapshot (createSnapshot, VACUUM INTO hors transaction)
// est pris AVANT chaque migration de schéma d'une base pré-existante. Un échec du hook annule la
// migration (fail-closed, db.js) : jamais de changement de schéma sans filet.
const stateDb = openStateDb(config.dataDir, {
  onBeforeMigrate: ({ fromVersion, toVersion }) => {
    const s = createSnapshot({ config, logger }, `pre-migrate-${fromVersion}-to-${toVersion}`);
    logger.info(`P5.1: migration schéma v${fromVersion}→v${toVersion} — snapshot ${s.dir} pris avant`);
  },
});
const store = createStore(config.dataDir, { db: stateDb, logger });
// P2.7 — migration douce au boot : si la table sessions est vide ET data/sessions.json existe →
// import en UNE transaction puis renommage en sessions.json.migrated-<ts> (jamais supprimé) ;
// JSON corrompu → préservé en .corrupt-<ts> + log. 2e boot = aucune réimportation.
const legacyMigration = migrateSessionsJson(config.dataDir, stateDb, logger);
if (legacyMigration.migrated > 0) {
  logger.info(`P2.7 : ${legacyMigration.migrated} session(s), ${legacyMigration.entries || 0} entrée(s) importée(s) de sessions.json vers state.db (${legacyMigration.backup ? path.basename(legacyMigration.backup) : 'renommé'})`);
} else if (legacyMigration.corrupt) {
  logger.error('P2.7 : sessions.json illisible/corrompu — préservé (.corrupt-<ts>), aucune importation');
}

// P5.1(c) — au boot, si la version de l'app (package.json) diffère de celle du DERNIER snapshot
// (manifest), un snapshot 'app-upgrade' est posé : filet avant qu'une nouvelle version de Skiron
// ne touche au schéma ou aux données. Premier boot sans aucun snapshot : rien (pas de « changement »
// détectable). Un échec ici ne bloque PAS le boot (logué) — seul le hook pre-migrate est
// fail-closed (la migration elle-même est en jeu).
try {
  const lastSnap = latestSnapshotManifest({ config, logger });
  if (lastSnap && lastSnap.appVersion !== pkg.version) {
    const s = createSnapshot({ config, logger }, 'app-upgrade');
    logger.info(`P5.1: version app ${lastSnap.appVersion || '?'} → ${pkg.version} — snapshot 'app-upgrade' ${s.dir}`);
  }
} catch (err) {
  logger.error(`P5.1: snapshot app-upgrade impossible: ${String((err && err.message) || err).slice(0, 200)}`);
}

// addendum v7 §16.1.1 — runs fantômes au boot : les process fils meurent avec le serveur,
// les activeRunId persistés deviennent fantômes (UI bloquée « run en cours » impossible à stopper)
// → reset + persistance. Le nombre est loggé (jamais d'id de run détaillé ici).
let ghostRuns = 0;
for (const s of store.listSessions()) {
  if (s && s.activeRunId) {
    s.activeRunId = null;
    s.updatedAt = new Date().toISOString();
    saveSessionMeta(store, s); // P2.2c — meta-only (listSessions ne renvoie pas les entries, saveSessionMeta rend l'invariant explicite)
    ghostRuns++;
  }
}
for (const t of store.listTeams()) {
  if (t && t.activeRunId) {
    t.activeRunId = null;
    if (t.status === 'running') t.status = 'stopped';
    t.updatedAt = new Date().toISOString();
    store.saveTeam(t);
    ghostRuns++;
  }
}
logger.info('runs actifs perdus au redémarrage:', ghostRuns);

const sse = createSseHub(logger);
const audit = (ip, action, target, status) => logger.audit(ip, action, target, status);
const auth = createAuth(config, logger);
// P5.6 — timeout effectif des approbations : lu dans les settings persistées à CHAQUE demande.
// La persistance (store.saveSettings → sanitizeV9) borne timeoutSec à 30..3600 ; la LECTURE
// ici est défensive (entier 1..3600, défaut 300) car le fichier settings.json peut être édité
// à la main — un timeout court est fail-closed (décision 'cancelled' = refus), jamais l'inverse.
function approvalsTimeoutSec() {
  try {
    const v9 = (store.getSettings() && store.getSettings().v9) || {};
    const ap = v9 && typeof v9 === 'object' && !Array.isArray(v9) ? v9.approvals : null;
    const t = ap && typeof ap === 'object' ? ap.timeoutSec : undefined;
    if (Number.isInteger(t) && t >= 1 && t <= 3600) return t;
  } catch { /* ignore */ }
  return 300;
}
// P5.6 — registre d'approbations installé sur le ctx : passé au pont vibe (createVibeBridge →
// createAcpBridge) pour résoudre les session/request_permission, et exposé aux features
// (ctx.approvals, ex. gateway pour les boutons Telegram/Discord/Slack).
const approvals = createApprovalsRegistry({ sse, audit, logger, timeoutSec: approvalsTimeoutSec });
const vibe = createVibeBridge({ config, store, logger, sse, audit, approvals });
// addendum v3 §12.4 — pont agents managés Mistral (runs des sessions kind=mistral + équipes)
const mistral = createMistralBridge({ config, store, logger, sse, audit });
const { app, handle } = createApp({ publicDir: config.publicDir, logger, auth }); // S5 : `auth` → barrière AVANT lecture du corps dans httpd.handle()

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/; // §5.8
const RE_MODEL = /^[A-Za-z0-9._:/-]{1,64}$/; // B9 — whitelist du nom de modèle (création/import de session)
const RE_MISTRAL_AGENT_ID = /^ag_[A-Za-z0-9_-]+$/; // addendum v3 §12.4
const MUTANTS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const MAX_TEXT_LEN = 100_000;
// Plafonds de body PAR ROUTE (défaut 1 MiB dans httpd.js) — rehaussés explicitement pour les
// routes à gros payload, sinon la feature est inopérante (ex. images base64, restore de backup) :
const MAX_BODY_MESSAGES = 84 * 1024 * 1024; // 8 images × 10 MiB encodés (MAX_IMAGES_PER_MSG × MAX_IMAGE_B64_LEN) + marge JSON
const MAX_BODY_IMPORT = 4 * 1024 * 1024; // import de session : entries plafonnées à 2 Mo sérialisées côté handler
const MAX_BODY_ATTACH = 2 * 1024 * 1024; // pièce jointe session : 400 000 car. + marge d'échappement JSON
const MAX_BODY_LOGIN = 16 * 1024; // /api/login : body = {token} uniquement — route PUBLIQUE (corps lu avant auth), plafond resserré à 16 Kio

// addendum §11.4 — defaults effectifs = settings persistées (data/settings.json) sinon config
function effectiveDefaults() {
  const s = typeof store.getSettings === 'function' ? store.getSettings() : {};
  return {
    defaultModel: s.defaultModel || config.defaultModel,
    defaultAgent: s.defaultAgent !== undefined ? s.defaultAgent : config.defaultAgent,
    defaultApprovalPolicy: s.defaultApprovalPolicy || config.defaultApproval,
    // profil par défaut de l'utilisateur : pris en compte quand aucun agent/profil n'est précisé
    defaultProfile: typeof s.defaultProfile === 'string' ? s.defaultProfile : '',
    // addendum v9 §48.5 — options de run (renormalisées à la lecture, le fichier peut être édité à la main)
    v9: sanitizeV9(s.v9) || {},
  };
}

// Enveloppe commune : auth (sauf routes publiques) + X-Requested-With obligatoire sur les méthodes mutantes.
// S5 (audit §1) : le core (httpd.handle) fait DÉJÀ cette barrière AVANT de lire le corps pour toute
// route non publique (opts.public exposé à l'enregistrement ci-dessous) — un POST non authentifié
// reçoit son 401 sans que son corps soit bufferisé. Les checks ci-dessous restent en défense en
// profondeur (appels directs du handler) : pour une route publique, seul X-Requested-With reste
// exigé ici (ex. POST /api/login), le webhook WhatsApp (gateway.js) n'en a pas besoin (secret de path).
// Routes publiques du core : UNIQUEMENT /api/health et /api/login ci-dessous (+ webhook WhatsApp
// dans gateway.js) — ne pas en ajouter sans revue de sécurité.
function api(method, pattern, handler, opts = {}) {
  app.route(method, pattern, async (ctx) => {
    const { req, res, ip } = ctx;
    if (!opts.public && !auth.authenticate(req)) {
      audit(ip, `${method} ${pattern}`, 'auth', 'unauthorized');
      return httpError(res, 401, 'unauthorized', 'authentification requise (cookie vcw_session ou Bearer)');
    }
    if (MUTANTS.has(method) && req.headers['x-requested-with'] !== 'vibecodeweb') {
      audit(ip, `${method} ${pattern}`, 'csrf', 'forbidden');
      return httpError(res, 403, 'forbidden', 'header X-Requested-With: vibecodeweb requis');
    }
    return handler(ctx);
  }, { maxBody: opts.maxBody, public: opts.public }); // public exposé au core (S5 : auth avant corps sinon)
}

// P5.6 — registre d'approbations interactives (contrat vague 5d, audit ligne 336) : map
// in-memory des demandes de permission ACP en attente de décision humaine (web SSE +
// boutons gateway via onRequest). API :
//   request(payload) → Promise<'allow_once'|'cancelled'>  payload = { id?, sessionId, runId,
//     toolTitle, options, source, room: {platform, chatId}|null } — enregistre la demande,
//     émet 'permission-request' sur le stream SSE de la session, appelle les handlers
//     onRequest (gateway), retourne une Promise résolue par decide() ;
//   decide(id, decision, by) → bool — false si inconnu ou déjà décidé (la route distingue
//     404 vs 409 via get()) ; émet 'permission-resolved' + résout la Promise ;
//   onRequest(fn) — fn(approval) à chaque demande ;
//   emit(event, data, sessionId) — broadcast SSE sur /api/sessions/:id/stream (event: <type>) ;
//   listPending(sessionId?) → [...] ; get(id) → vue publique ou undefined.
// Timeout (settings.v9.approvals.timeoutSec, défaut 300 s, lu à chaque demande) → décision
// automatique 'cancelled' (timer unref). AUDIT SANS CONTENU : jamais toolTitle/options/room,
// uniquement id/sessionId/decision/by.
function createApprovalsRegistry({ sse, audit, logger, timeoutSec }) {
  const pending = new Map(); // id -> demande { id, sessionId, runId, toolTitle, options, source, room, createdAt, timer, decided, decision, by, decidedAt, resolve }
  // Décisions résolues conservées (plafonnées) : un second decide sur le même id → 409
  // (et non 404 « inconnu ») tant que la décision reste mémorisée.
  const decided = new Map(); // id -> vue publique { …, decided: true, decision, by, decidedAt }
  const DECIDED_MAX = 500;
  const requestHandlers = [];

  // Vue publique d'une demande (sans les champs internes timer/resolve)
  function publicView(a) {
    return {
      id: a.id,
      sessionId: a.sessionId,
      runId: a.runId,
      toolTitle: a.toolTitle,
      options: a.options,
      source: a.source,
      room: a.room,
      createdAt: a.createdAt,
      decided: a.decided,
      decision: a.decision || null,
      by: a.by || null,
      decidedAt: a.decidedAt || null,
    };
  }

  function emit(event, data, sessionId) {
    if (sessionId && ID_RE.test(String(sessionId))) sse.broadcast(String(sessionId), event, data);
  }

  function decide(id, decision, by) {
    const a = pending.get(id);
    if (!a || a.decided) return false;
    if (decision !== 'allow_once' && decision !== 'cancelled') return false;
    a.decided = true;
    a.decision = decision;
    a.by = typeof by === 'string' && by ? by.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64) : 'unknown';
    a.decidedAt = new Date().toISOString();
    if (a.timer) { clearTimeout(a.timer); a.timer = null; }
    pending.delete(id);
    // décision mémorisée (plafond DECIDED_MAX, eviction FIFO) → re-decide = 409, pas 404
    decided.set(id, publicView(a));
    if (decided.size > DECIDED_MAX) decided.delete(decided.keys().next().value);
    emit('permission-resolved', { id: a.id, sessionId: a.sessionId, decision: a.decision, by: a.by, decidedAt: a.decidedAt }, a.sessionId);
    a.resolve(decision);
    return true;
  }

  function request(payload) {
    const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const id = typeof p.id === 'string' && ID_RE.test(p.id) ? p.id : crypto.randomUUID();
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId.slice(0, 64) : '';
    const timeout = timeoutSec(); // lu à chaque demande (settings.v9.approvals.timeoutSec)
    return new Promise((resolve) => {
      const a = {
        id,
        sessionId,
        runId: typeof p.runId === 'string' ? p.runId.slice(0, 64) : null,
        toolTitle: typeof p.toolTitle === 'string' ? p.toolTitle.slice(0, 200) : '',
        options: Array.isArray(p.options) ? p.options.filter((o) => o && typeof o === 'object').slice(0, 16) : [],
        source: typeof p.source === 'string' ? p.source.slice(0, 160) : 'web',
        room: p.room && typeof p.room === 'object' && !Array.isArray(p.room)
          ? {
            platform: String(p.room.platform || '').replace(/[^a-z0-9-]/gi, '_').slice(0, 20),
            chatId: String(p.room.chatId || '').slice(0, 128),
          }
          : null,
        createdAt: new Date().toISOString(),
        timer: null,
        decided: false,
        decision: null,
        by: null,
        decidedAt: null,
        resolve,
      };
      a.timer = setTimeout(() => {
        // timeout → décision automatique 'cancelled' (fail-closed : jamais d'auto-approve)
        audit('-', 'approval.timeout', `${id}/${sessionId}`, 'cancelled'); // ids uniquement
        logger.info('approbation expirée (timeout ' + timeout + ' s)', id, 'session=' + sessionId);
        decide(id, 'cancelled', 'timeout');
      }, timeout * 1000);
      if (typeof a.timer.unref === 'function') a.timer.unref();
      pending.set(id, a);
      audit('-', 'approval.request', `${id}/${sessionId}`, 'pending'); // JAMAIS toolTitle/options/room
      emit('permission-request', publicView(a), sessionId);
      for (const fn of requestHandlers) {
        try { fn(publicView(a)); } catch (e) {
          logger.warn('onRequest approbation:', String((e && e.message) || e).slice(0, 150));
        }
      }
    });
  }

  function onRequest(fn) {
    if (typeof fn === 'function') requestHandlers.push(fn);
  }

  // Fin d'un run : ses demandes encore ouvertes sont annulées (décision 'cancelled', by
  // 'run-ended') → carte retirée côté UI via 'permission-resolved'. @returns nb annulées.
  function cancelRun(runId) {
    if (!runId) return 0;
    let n = 0;
    for (const a of [...pending.values()]) {
      if (a.runId === String(runId) && decide(a.id, 'cancelled', 'run-ended')) n++;
    }
    return n;
  }

  function listPending(sessionId) {
    const out = [];
    for (const a of pending.values()) {
      if (sessionId && a.sessionId !== sessionId) continue;
      out.push(publicView(a));
    }
    return out;
  }

  function get(id) {
    const a = pending.get(id);
    if (a) return publicView(a);
    return decided.get(id); // décision résolue (decided: true) ou undefined (inconnu → 404)
  }

  return { request, decide, onRequest, emit, listPending, get, cancelRun };
}

function stripEntries(s) {
  const { entries, memorySnapshot, ...rest } = s;
  // P4.4 — le snapshot mémoire gelé (jusqu'à ~32 Ko par session) est retiré des RÉSUMÉS de
  // liste (GET /api/sessions) pour alléger la réponse ; il reste disponible en entier via
  // GET /api/sessions/:id (détail de session).
  return rest;
}

// §5.8 — workdir : existe, est un répertoire, realpath contenu dans une racine autorisée
function checkWorkdir(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'workdir requis (chaîne)' };
  let real;
  try {
    const abs = path.resolve(raw);
    if (!fs.statSync(abs).isDirectory()) return { error: 'workdir n\'est pas un répertoire' };
    real = fs.realpathSync(abs);
  } catch {
    return { error: 'workdir inexistant ou illisible' };
  }
  const ok = config.allowedDirs.some((root) => real === root || real.startsWith(root + path.sep));
  if (!ok) return { error: 'workdir hors des racines autorisées (VIBECODEWEB_ALLOWED_DIRS)' };
  return { real };
}

function getSessionOrError(params, res) {
  const id = params.id;
  if (!ID_RE.test(id)) {
    httpError(res, 400, 'bad_request', 'id invalide (^[A-Za-z0-9_-]{1,64}$)');
    return null;
  }
  const s = store.getSession(id);
  if (!s) {
    httpError(res, 404, 'not_found', 'session inconnue');
    return null;
  }
  return s;
}

// ---------- Routes core (contrat §4) ----------

api('GET', '/api/health', ({ res }) => sendJson(res, 200, { ok: true }), { public: true });

api('POST', '/api/login', ({ req, res, body, ip }) => {
  if (!auth.rateLimitOk(ip)) {
    audit(ip, 'login', 'auth', 'rate_limited');
    return httpError(res, 429, 'rate_limited', 'trop de tentatives de login (5 / 60 s / IP)');
  }
  if (auth.verifyToken(body && body.token)) {
    audit(ip, 'login', 'auth', 'success');
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookieHeader(req) });
  }
  audit(ip, 'login', 'auth', 'failure');
  return httpError(res, 401, 'unauthorized', 'token invalide');
}, { public: true, maxBody: MAX_BODY_LOGIN }); // plafond 16 Kio (défaut 1 Mio inutile : body = {token})

api('POST', '/api/logout', ({ req, res, ip }) => {
  audit(ip, 'logout', 'auth', 'success');
  return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.expireCookieHeader(req) });
});

api('GET', '/api/meta', async ({ res }) => {
  const vibeVersion = await vibe.getVersion();
  const eff = effectiveDefaults();
  // B10 — homeDir et allowedDirs ne sont PLUS exposés ici : ce sont des chemins absolus
  // du serveur, sans intérêt pour le client authentifié (fuite d'info côté API).
  sendJson(res, 200, {
    ok: true,
    version: pkg.version,
    vibeVersion,
    models: config.models || [],
    defaultModel: eff.defaultModel,
    defaultAgent: eff.defaultAgent,
    defaultApprovalPolicy: eff.defaultApprovalPolicy,
    maxTurns: config.maxTurns,
    runTimeoutSec: config.runTimeoutSec,
    approvalPolicies: APPROVAL_POLICIES,
  });
});

// addendum §11.4 — réglages globaux persistés
api('GET', '/api/settings', ({ res }) => {
  sendJson(res, 200, effectiveDefaults());
});

api('PUT', '/api/settings', ({ res, body, ip }) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return httpError(res, 400, 'bad_request', 'corps JSON objet requis');
  }
  const eff = effectiveDefaults();
  const patch = {};
  if (body.defaultModel !== undefined) {
    if (typeof body.defaultModel !== 'string' || !body.defaultModel.trim()) {
      return httpError(res, 400, 'bad_request', 'defaultModel doit être une chaîne non vide');
    }
    const m = body.defaultModel.trim();
    if (Array.isArray(config.models) && config.models.length > 0 && !config.models.includes(m)) {
      return httpError(res, 400, 'bad_request', `defaultModel inconnu du catalogue vibe (${config.models.join(', ')})`);
    }
    patch.defaultModel = m;
  }
  if (body.defaultAgent !== undefined) {
    if (typeof body.defaultAgent !== 'string') {
      return httpError(res, 400, 'bad_request', 'defaultAgent doit être une chaîne (vide = aucun)');
    }
    patch.defaultAgent = body.defaultAgent.trim();
  }
  if (body.defaultApprovalPolicy !== undefined) {
    if (!APPROVAL_POLICIES.includes(body.defaultApprovalPolicy)) {
      return httpError(res, 400, 'bad_request', `defaultApprovalPolicy invalide (${APPROVAL_POLICIES.join('|')})`);
    }
    patch.defaultApprovalPolicy = body.defaultApprovalPolicy;
  }
  if (body.defaultProfile !== undefined) {
    if (typeof body.defaultProfile !== 'string') {
      return httpError(res, 400, 'bad_request', 'defaultProfile doit être une chaîne (vide = aucun)');
    }
    const p = body.defaultProfile.trim();
    if (p && !ID_RE.test(p)) {
      return httpError(res, 400, 'bad_request', 'defaultProfile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    if (p && !fs.existsSync(path.join(config.homeDir, 'profiles', p, 'profile.toml'))) {
      return httpError(res, 400, 'bad_request', `defaultProfile « ${p} » : profil inconnu`);
    }
    patch.defaultProfile = p;
  }
  // addendum v9 §48.5 — forward de la clé v9 (objet, ou null pour supprimer) : normalisée par
  // sanitizeV9 dans store.saveSettings ; les valeurs invalides y retombent sur des valeurs sûres
  if (body.v9 !== undefined) patch.v9 = body.v9;
  store.saveSettings(patch);
  audit(ip, 'settings.update', Object.keys(patch).join(','), 'ok');
  sendJson(res, 200, effectiveDefaults());
});

api('GET', '/api/sessions', ({ res }) => {
  sendJson(res, 200, { sessions: store.listSessions().map(stripEntries) });
});

// addendum v8 — recherche plein texte dans les discussions (façon Hermes « sessions search »).
// ENREGISTRÉE AVANT /api/sessions/:id : le routeur prend la 1re route qui match, et « search »
// validerait sinon RE_ID comme id de session.
// P2.8 — FTS5 (bm25 + snippet, repli LIKE < 3 car.) directement sur state.db via
// searchSessions(stateDb, q, …) : plus de rechargement de toutes les sessions en mémoire.
// Filtres optionnels whitelistés : limit (défaut 20, max 100), profile (ID_RE), gateway.
api('GET', '/api/sessions/search', ({ res, query, ip }) => {
  const q = typeof query.q === 'string' ? query.q : '';
  if (q.trim().length < 2) {
    return httpError(res, 400, 'bad_request', 'paramètre q requis (>= 2 caractères)');
  }
  let limit;
  if (query.limit !== undefined && query.limit !== '') {
    if (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit)) {
      return httpError(res, 400, 'bad_request', 'limit invalide (entier >= 1 attendu)');
    }
    limit = Number(query.limit);
    if (limit < 1) return httpError(res, 400, 'bad_request', 'limit invalide (entier >= 1 attendu)');
    if (limit > 100) limit = 100; // max 100 (SEARCH_LIMIT_MAX, search.js)
  }
  let profile;
  if (query.profile !== undefined && query.profile !== '') {
    if (typeof query.profile !== 'string' || !ID_RE.test(query.profile)) {
      return httpError(res, 400, 'bad_request', 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    profile = query.profile;
  }
  let gateway;
  if (query.gateway !== undefined && query.gateway !== '') {
    if (typeof query.gateway !== 'string' || !/^[A-Za-z0-9_:.-]{1,160}$/.test(query.gateway)) {
      return httpError(res, 400, 'bad_request', 'gateway invalide (attendu ^[A-Za-z0-9_:.-]{1,160}$)');
    }
    gateway = query.gateway;
  }
  const result = searchSessions(stateDb, q, { limit, profile, gateway }); // limit undefined → défaut 20
  audit(ip, 'sessions.search', `len:${q.trim().length}`, `hits:${result.hits.length}`); // jamais la requête elle-même
  sendJson(res, 200, result);
});

// addendum v8 — export d'une session (JSON complet ou transcript markdown), en pièce jointe
api('GET', '/api/sessions/:id/export', ({ res, params, query, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  const format = query.format === 'md' ? 'md' : 'json';
  const safeTitle = (s.title || s.id).replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 80);
  if (format === 'md') {
    const body = sessionToMarkdown(s);
    audit(ip, 'session.export', s.id, 'md');
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="session-${safeTitle}.md"`,
    });
    res.end(body);
    return;
  }
  audit(ip, 'session.export', s.id, 'json');
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="session-${safeTitle}.json"`,
  });
  res.end(JSON.stringify({ exportedAt: new Date().toISOString(), session: s }, null, 2));
});

api('POST', '/api/sessions', ({ res, body, ip }) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return httpError(res, 400, 'bad_request', 'corps JSON objet requis');
  }
  // addendum v3 §12.4 — kind 'vibe' (défaut) | 'mistral' (agent managé)
  const kind = body.kind === undefined ? 'vibe' : body.kind;
  if (kind !== 'vibe' && kind !== 'mistral') {
    return httpError(res, 400, 'bad_request', "kind invalide (attendu 'vibe' | 'mistral')");
  }
  // B9 — si body.model est fourni, il doit respecter la whitelist ^[A-Za-z0-9._:/-]{1,64}$ (sinon 400)
  if (body.model !== undefined && body.model !== null) {
    if (typeof body.model !== 'string' || !RE_MODEL.test(body.model.trim())) {
      return httpError(res, 400, 'bad_request', 'model invalide (attendu ^[A-Za-z0-9._:/-]{1,64}$)');
    }
  }
  const eff = effectiveDefaults(); // addendum §11.4
  let mistralAgentId = null;
  let agentName = ''; // addendum v4 §13.3
  let profileName = ''; // profil lié : workdir = <homeDir>/profiles/<profile>/context
  let projectId = ''; // projet lié : workdir = <homeDir>/projects/<id> (AGENTS.md du projet injecté)
  let promptId = '';
  let mode = '';
  let w;
  if (kind === 'mistral') {
    // §12.4 — session mistral : workdir forcé à homeDir, agentId validé ^ag_[A-Za-z0-9_-]+$
    const agentId = body.mistralAgentId;
    if (typeof agentId !== 'string' || !RE_MISTRAL_AGENT_ID.test(agentId)) {
      return httpError(res, 400, 'bad_request', 'mistralAgentId invalide (attendu ^ag_[A-Za-z0-9_-]+$)');
    }
    mistralAgentId = agentId;
    w = { real: config.homeDir };
  } else {
    // profil lié (prioritaire sur agent/workdir) : le contexte du profil devient le workdir
    if (typeof body.profile === 'string' && body.profile.trim()) {
      profileName = body.profile.trim();
      if (!ID_RE.test(profileName)) {
        return httpError(res, 400, 'bad_request', 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!fs.existsSync(path.join(config.homeDir, 'profiles', profileName, 'profile.toml'))) {
        return httpError(res, 400, 'bad_request', `profil « ${profileName} » inconnu`);
      }
    }
    if (profileName) {
      agentName = profileName;
      const ctxDir = path.join(config.homeDir, 'profiles', profileName, 'context');
      try {
        fs.mkdirSync(ctxDir, { recursive: true });
      } catch (err) {
        // CWE-209 — détail (chemin absolu) loggué côté serveur, message générique au client
        logger.error('création contexte profil impossible', String((err && err.message) || err).slice(0, 200));
        return httpError(res, 500, 'internal', 'création du contexte profil impossible');
      }
      w = checkWorkdir(ctxDir);
      if (w.error) return httpError(res, 400, 'bad_request', w.error);
    } else {
    agentName =
      typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : eff.defaultAgent || '';
    // profil par défaut de l'utilisateur quand aucun agent n'est précisé
    if (!agentName && eff.defaultProfile) agentName = eff.defaultProfile;
    if (agentName) {
      if (!ID_RE.test(agentName)) {
        return httpError(res, 400, 'bad_request', 'agent invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (fs.existsSync(path.join(config.homeDir, 'profiles', agentName, 'profile.toml'))) {
        // agent adossé à un profil → workdir = contexte du profil + lien profile
        profileName = agentName;
        const ctxDir = path.join(config.homeDir, 'profiles', profileName, 'context');
        try {
          fs.mkdirSync(ctxDir, { recursive: true });
        } catch (err) {
          logger.error('création contexte profil impossible', String((err && err.message) || err).slice(0, 200));
          return httpError(res, 500, 'internal', 'création du contexte profil impossible');
        }
        w = checkWorkdir(ctxDir);
      } else {
        // addendum v4 §13.3 — contexte isolé par agent : workdir = <homeDir>/agents/<agent>
        // (créé auto, realpath, puis checkWorkdir — homeDir est dans allowedDirs donc OK)
        const agentDir = path.join(config.homeDir, 'agents', agentName);
        try {
          fs.mkdirSync(agentDir, { recursive: true });
        } catch (err) {
          logger.error('création workdir agent impossible', String((err && err.message) || err).slice(0, 200));
          return httpError(res, 500, 'internal', 'création du workdir agent impossible');
        }
        w = checkWorkdir(agentDir);
      }
      if (w.error) return httpError(res, 400, 'bad_request', w.error);
    } else {
      // addendum §11.2 — workdir optionnel, défaut = homeDir dédiée (~/.vibecodeweb)
      w = typeof body.workdir === 'string' && body.workdir.trim()
        ? checkWorkdir(body.workdir)
        : { real: config.homeDir };
      if (w.error) return httpError(res, 400, 'bad_request', w.error);
    }
    }
    // projet lié (optionnel) : workdir = dossier du projet → son AGENTS.md est lu par vibe
    if (kind === 'vibe' && typeof body.projectId === 'string' && body.projectId.trim()) {
      projectId = body.projectId.trim();
      if (!ID_RE.test(projectId)) {
        return httpError(res, 400, 'bad_request', 'projectId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (typeof store.getProject !== 'function' || !store.getProject(projectId)) {
        return httpError(res, 400, 'bad_request', `projet « ${projectId} » inconnu`);
      }
      w = checkWorkdir(path.join(config.homeDir, 'projects', projectId));
      if (w.error) return httpError(res, 400, 'bad_request', w.error);
      if (typeof body.promptId === 'string' && ID_RE.test(body.promptId.trim())) promptId = body.promptId.trim();
      if (body.mode !== undefined && !['default', 'agent', 'team'].includes(body.mode)) {
        return httpError(res, 400, 'bad_request', "mode invalide (attendu 'default' | 'agent' | 'team')");
      }
      mode = body.mode || '';
    }
  }
  if (body.approvalPolicy !== undefined && !APPROVAL_POLICIES.includes(body.approvalPolicy)) {
    return httpError(res, 400, 'bad_request', `approvalPolicy invalide (${APPROVAL_POLICIES.join('|')})`);
  }
  const now = new Date().toISOString();
  const session = {
    id: crypto.randomUUID(),
    // addendum §11.3 — titre null si non fourni (auto depuis le 1er message)
    title:
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 200)
        : null,
    // addendum v8 §27 — titleAuto=true si le titre n'a pas été donné par l'utilisateur :
    // le 1er run terminé déclenche une génération de titre par LLM (feature autotitle.js)
    titleAuto: !(typeof body.title === 'string' && body.title.trim()),
    workdir: w.real,
    model:
      typeof body.model === 'string' && body.model.trim() ? body.model.trim() : eff.defaultModel,
    agent: kind === 'mistral' ? '' : agentName, // addendum v4 §13.3 (workdir = <homeDir>/agents/<agentName> si non vide)
    profile: kind === 'vibe' ? profileName || null : null, // profil lié (workdir = profiles/<profile>/context)
    projectId: kind === 'vibe' ? projectId || null : null, // projet lié (workdir = projects/<projectId>)
    promptId: kind === 'vibe' ? promptId || null : null,
    mode: kind === 'vibe' ? mode || null : null,
    // N3 — policy NON figée à la création web (null si non fournie) : platformApprovals.web
    // s'appliquera au run via resolveRunOptions (session > platformApprovals[source] > défaut),
    // comme gateway/cron. La whitelist ci-dessus (400 si fournie et hors liste) est conservée.
    approvalPolicy: body.approvalPolicy || null,
    // addendum v3 §12.4
    kind,
    mistralAgentId,
    vibeSessionId: null,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
  };
  store.insertSession(session);
  audit(ip, 'session.create', session.id, `created:${kind}`);
  sendJson(res, 201, { session });
});

// addendum v8 §18.2 — import d'une session exportée (GET /api/sessions/:id/export?format=json)
// body = export complet { exportedAt, session } ou session nue. Nouvel id, vibeSessionId remis à
// zéro (la session repart à neuf côté vibe), workdir revalidé contre allowedDirs, entries plafonnés.
api('POST', '/api/sessions/import', ({ res, body, ip }) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return httpError(res, 400, 'bad_request', 'corps JSON objet requis');
  }
  const raw = body.session && typeof body.session === 'object' && !Array.isArray(body.session) ? body.session : body;
  const kind = raw.kind === undefined ? 'vibe' : raw.kind;
  if (kind !== 'vibe' && kind !== 'mistral') {
    return httpError(res, 400, 'bad_request', "kind invalide (attendu 'vibe' | 'mistral')");
  }
  // B9 — si un modèle est repris de l'export, même whitelist que la création (sinon 400)
  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model !== 'string' || !RE_MODEL.test(raw.model.trim())) {
      return httpError(res, 400, 'bad_request', 'model invalide (attendu ^[A-Za-z0-9._:/-]{1,64}$)');
    }
  }
  // workdir : repris de l'export mais REVALIDÉ (l'export peut venir d'ailleurs)
  const w = raw.workdir ? checkWorkdir(raw.workdir) : { real: config.homeDir };
  if (w.error) return httpError(res, 400, 'bad_request', `workdir de l'export: ${w.error}`);
  const eff = effectiveDefaults();
  let agentName = typeof raw.agent === 'string' && raw.agent.trim() ? raw.agent.trim() : '';
  if (agentName && !ID_RE.test(agentName)) {
    return httpError(res, 400, 'bad_request', 'agent invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  if (!agentName && eff.defaultProfile && kind === 'vibe') agentName = eff.defaultProfile;
  let profileName = typeof raw.profile === 'string' && raw.profile.trim() ? raw.profile.trim() : '';
  if (profileName) {
    if (!ID_RE.test(profileName)) return httpError(res, 400, 'bad_request', 'profile invalide');
    if (!fs.existsSync(path.join(config.homeDir, 'profiles', profileName, 'profile.toml'))) {
      return httpError(res, 400, 'bad_request', `profil « ${profileName} » inconnu sur ce serveur`);
    }
  }
  let projectId = typeof raw.projectId === 'string' && raw.projectId.trim() ? raw.projectId.trim() : '';
  if (projectId) {
    if (!ID_RE.test(projectId)) return httpError(res, 400, 'bad_request', 'projectId invalide');
    if (!store.getProject(projectId)) return httpError(res, 400, 'bad_request', `projet « ${projectId} » inconnu sur ce serveur`);
  }
  if (raw.approvalPolicy !== undefined && raw.approvalPolicy !== null && !APPROVAL_POLICIES.includes(raw.approvalPolicy)) {
    return httpError(res, 400, 'bad_request', `approvalPolicy invalide (${APPROVAL_POLICIES.join('|')})`);
  }
  let mistralAgentId = null;
  if (kind === 'mistral') {
    if (typeof raw.mistralAgentId !== 'string' || !RE_MISTRAL_AGENT_ID.test(raw.mistralAgentId)) {
      return httpError(res, 400, 'bad_request', 'mistralAgentId invalide (attendu ^ag_[A-Za-z0-9_-]+$)');
    }
    mistralAgentId = raw.mistralAgentId;
  }
  // entries : objets uniquement, plafonnés (count + taille totale sérialisée)
  let entries = [];
  if (raw.entries !== undefined) {
    if (!Array.isArray(raw.entries)) return httpError(res, 400, 'bad_request', 'entries doit être un tableau');
    if (raw.entries.length > 5000) return httpError(res, 400, 'bad_request', 'trop d\'entries (> 5000)');
    let total = 0;
    for (const e of raw.entries) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        return httpError(res, 400, 'bad_request', 'chaque entry doit être un objet JSON');
      }
      total += JSON.stringify(e).length;
      if (total > 2_000_000) return httpError(res, 400, 'bad_request', 'entries trop volumineuses (> 2 Mo sérialisées)');
      entries.push(e);
    }
  }
  const now = new Date().toISOString();
  const session = {
    id: crypto.randomUUID(), // nouvel id : jamais de collision avec une session existante
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : null,
    titleAuto: false, // session importée : pas de génération auto de titre (§27)
    workdir: w.real,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 100) : eff.defaultModel,
    agent: kind === 'mistral' ? '' : agentName,
    profile: kind === 'vibe' ? profileName || null : null,
    projectId: kind === 'vibe' ? projectId || null : null,
    promptId: kind === 'vibe' && typeof raw.promptId === 'string' && ID_RE.test(raw.promptId) ? raw.promptId : null,
    mode: kind === 'vibe' && ['default', 'agent', 'team'].includes(raw.mode) ? raw.mode : null,
    // N3 — idem import : pas de policy figée (null) → platformApprovals.web s'applique au run
    approvalPolicy: raw.approvalPolicy || null,
    kind,
    mistralAgentId,
    vibeSessionId: null, // la session repart à neuf côté vibe
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries,
  };
  store.insertSession(session);
  audit(ip, 'session.import', session.id, `kind:${kind},entries:${entries.length}`);
  sendJson(res, 201, { session });
}, { maxBody: MAX_BODY_IMPORT });

// addendum v8 §31 — fork d'une session (façon Hermes) : copie complète (transcript inclus) dans une
// NOUVELLE session, vibeSessionId remis à zéro (le prochain run repart à neuf côté vibe avec le
// transcript déjà chargé dans le store). Body optionnel { title?, maxEntries? }.
api('POST', '/api/sessions/:id/fork', ({ res, params, body, ip }) => {
  const src = getSessionOrError(params, res);
  if (!src) return;
  if (body && typeof body !== 'object') return httpError(res, 400, 'bad_request', 'corps JSON objet requis');
  let maxEntries = 5000;
  if (body && body.maxEntries !== undefined) {
    if (!Number.isInteger(body.maxEntries) || body.maxEntries < 0 || body.maxEntries > 5000) {
      return httpError(res, 400, 'bad_request', 'maxEntries entier requis (0–5000)');
    }
    maxEntries = body.maxEntries;
  }
  const srcEntries = Array.isArray(src.entries) ? src.entries : [];
  const entries = srcEntries.slice(-maxEntries);
  const now = new Date().toISOString();
  const title = body && typeof body.title === 'string' && body.title.trim()
    ? body.title.trim().slice(0, 200)
    : `${(src.title || 'session').slice(0, 180)} (fork)`;
  const forked = {
    id: crypto.randomUUID(),
    title,
    titleAuto: false,
    workdir: src.workdir,
    model: src.model || null,
    agent: src.agent || '',
    profile: src.profile || null,
    projectId: src.projectId || null,
    promptId: src.promptId || null,
    mode: src.mode || null,
    approvalPolicy: src.approvalPolicy || null,
    kind: src.kind === 'mistral' ? 'mistral' : 'vibe',
    mistralAgentId: src.kind === 'mistral' ? src.mistralAgentId : null,
    vibeSessionId: null, // repart à neuf côté vibe
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries,
    // B14 — gateway/source NON copiés sur le fork : la copie est une session WEB neuve
    // (vibeSessionId remis à zéro ci-dessus) ; hériter de `gateway` (room d'origine) ou
    // `source` ('cron') la ferait apparaître comme session de gateway/cron (filtres de
    // recherche, résolution de la source des run options) alors qu'aucun chat/job ne la pilote.
  };
  store.insertSession(forked);
  audit(ip, 'session.fork', forked.id, `from:${src.id},entries:${entries.length}`);
  sendJson(res, 201, { session: forked });
});

api('GET', '/api/sessions/:id', ({ res, params }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  sendJson(res, 200, { session: s });
});

api('PATCH', '/api/sessions/:id', ({ res, params, body, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  let changed = false;
  if (body && typeof body.title === 'string' && body.title.trim()) {
    s.title = body.title.trim().slice(0, 200);
    s.titleAuto = false; // titre saisi par l'utilisateur : plus de génération auto (§27)
    changed = true;
  }
  // §37 — épinglage d'une conversation (façon Hermes « pin »)
  if (body && Object.prototype.hasOwnProperty.call(body, 'pinned')) {
    if (typeof body.pinned !== 'boolean') return httpError(res, 400, 'bad_request', 'pinned doit être un booléen');
    s.pinned = body.pinned;
    changed = true;
  }
  if (changed) {
    s.updatedAt = new Date().toISOString();
    saveSessionMeta(store, s); // P2.2c — meta-only (title/pinned/updatedAt) : pas de resync complet des entries
    audit(ip, 'session.update', s.id, 'updated');
  }
  sendJson(res, 200, { session: s });
});

// P0-5 — changement de modèle en cours de conversation : met à jour session.model sans recréer
// la session. Le nouveau modèle sera appliqué au prochain run (set_config_option model en ACP,
// voir vibe-acp.js ; en headless --model est refusé sur --resume, voir vibe.js).
api('PATCH', '/api/sessions/:id/model', ({ res, params, body, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return httpError(res, 400, 'bad_request', 'corps JSON objet requis');
  }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    return httpError(res, 400, 'bad_request', 'model doit être une chaîne non vide');
  }
  const m = body.model.trim();
  // B9 — même whitelist qu'à la création de session
  if (!RE_MODEL.test(m)) {
    return httpError(res, 400, 'bad_request', 'model invalide (attendu ^[A-Za-z0-9._:/-]{1,64}$)');
  }
  // même contrôle catalogue que PUT /api/settings (defaultModel) : si config.models est non
  // vide, le modèle doit y figurer
  if (Array.isArray(config.models) && config.models.length > 0 && !config.models.includes(m)) {
    return httpError(res, 400, 'bad_request', `model inconnu du catalogue vibe (${config.models.join(', ')})`);
  }
  // 409 si un run est actif : on ne change pas le modèle en plein run (même garde que
  // POST /api/sessions/:id/messages)
  const isMistral = s.kind === 'mistral';
  const active = isMistral ? mistral.hasActiveRun(s) : vibe.hasActiveRun(s);
  if (active || vibe.hasActiveRun(s)) {
    return httpError(res, 409, 'conflict', 'un run est déjà actif sur cette session');
  }
  s.model = m;
  s.updatedAt = new Date().toISOString();
  saveSessionMeta(store, s); // P2.2c — meta-only (model/updatedAt) : pas de resync complet des entries
  audit(ip, 'session.model', s.id, 'model:' + m);
  sendJson(res, 200, { ok: true, model: m });
});

api('DELETE', '/api/sessions/:id', ({ res, params, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  vibe.stopSession(s); // tue le run actif s'il y en a un
  mistral.stopSession(s); // addendum v3 §12.4 — run mistral actif également
  store.deleteSession(s.id);
  audit(ip, 'session.delete', s.id, 'deleted');
  sendJson(res, 200, { ok: true });
});

api('POST', '/api/sessions/:id/messages', async ({ res, params, body, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  const text = typeof (body && body.text) === 'string' ? body.text : '';
  // v9 vision — images jointes (Ctrl+V / picker) : base64, plafonds vibe-acp (8 images, 10 MiB encodé)
  const rawImages = Array.isArray(body && body.images) ? body.images : [];
  if (!text.trim() && rawImages.length === 0) {
    return httpError(res, 400, 'bad_request', 'text requis (chaîne non vide) ou images');
  }
  if (text.length > MAX_TEXT_LEN) return httpError(res, 400, 'bad_request', 'text trop long');
  let images = [];
  const prepared = []; // images validées mais PAS encore écrites sur disque
  if (rawImages.length) {
    if (s.kind === 'mistral') {
      return httpError(res, 400, 'bad_request', 'images non supportées en session managée (mistral) — session vibe uniquement');
    }
    if (rawImages.length > MAX_IMAGES_PER_MSG) {
      return httpError(res, 400, 'bad_request', `trop d'images (max ${MAX_IMAGES_PER_MSG} par message)`);
    }
    // B14 — realpathSync protégé : workdir supprimé entre-temps → 400 propre (pas un 500 ENOENT)
    let workdirReal;
    try {
      workdirReal = fs.realpathSync(s.workdir);
    } catch {
      return httpError(res, 400, 'bad_request', 'workdir de la session supprimé ou illisible');
    }
    // F14 (B9) — noms déjà pris dans CE lot (le serveur ne fait pas confiance au dédup client)
    const claimed = new Set();
    // 1re passe : validation de TOUT le lot (aucune écriture partielle sur 400/413)
    for (const im of rawImages) {
      const name = im && typeof im.name === 'string' ? im.name : '';
      const mimeType = im && typeof im.mimeType === 'string' ? im.mimeType : '';
      const dataBase64 = im && typeof im.dataBase64 === 'string' ? im.dataBase64 : '';
      if (!RE_ATTACH_SEGMENT.test(name)) return httpError(res, 400, 'bad_request', 'image: name invalide');
      const ext = path.extname(name).toLowerCase();
      const allowedExt = IMAGE_MIME_EXT[mimeType];
      if (!allowedExt || !allowedExt.includes(ext)) {
        return httpError(res, 400, 'bad_request', `image: mimeType ${mimeType || '?'} incompatible avec l'extension ${ext || '?'}`);
      }
      if (dataBase64.length > MAX_IMAGE_B64_LEN) {
        return httpError(res, 413, 'too_large', `image trop lourde (max ${MAX_IMAGE_B64_LEN} octets encodés base64)`);
      }
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64) || dataBase64.length % 4 !== 0) {
        return httpError(res, 400, 'bad_request', 'image: dataBase64 invalide');
      }
      const buf = Buffer.from(dataBase64, 'base64');
      if (buf.length > MAX_IMAGE_BYTES) return httpError(res, 413, 'too_large', `image trop lourde (max ${MAX_IMAGE_BYTES} octets décodés)`);
      // F14 (B9) — nom unique côté serveur, JAMAIS d'écrasement (collage « image.png » répété
      // ou vrai fichier du projet « logo.png » préservé) : le nom retenu part dans le prompt,
      // l'écriture disque et l'annotation d'entrée (vignettes).
      const uniq = uniqueImageName(workdirReal, name, claimed);
      claimed.add(uniq);
      const file = path.join(workdirReal, uniq);
      const real = fs.realpathSync(path.dirname(file)) + path.sep + uniq;
      if (!real.startsWith(workdirReal + path.sep)) return httpError(res, 403, 'forbidden', 'hors workdir');
      prepared.push({ name: uniq, mimeType, dataBase64, buf, file });
      images.push({ name: uniq, mimeType, dataBase64 });
    }
  }
  // addendum v3 §12.4 — dispatch selon le kind de la session
  const isMistral = s.kind === 'mistral';
  const active = isMistral ? mistral.hasActiveRun(s) : vibe.hasActiveRun(s);
  // 409 AVANT toute écriture disque ET avant toute mutation de la session : une requête refusée
  // ne doit laisser aucun fichier orphelin NI fixer le titre (B14 : le titre auto passait avant
  // ce contrôle — un 2e message refusé modifiait quand même le titre de la session)
  if (active || vibe.hasActiveRun(s)) {
    return httpError(res, 409, 'conflict', 'un run est déjà actif sur cette session');
  }
  // addendum §11.3 — titre automatique depuis le premier message (§27 : titleAuto → titre LLM ensuite)
  // B14 — posé APRÈS le contrôle 409 : un message refusé (409) ne change pas le titre
  if (!s.title) {
    s.title = text.trim().slice(0, 60);
    s.titleAuto = true;
    s.updatedAt = new Date().toISOString();
    saveSessionMeta(store, s); // P2.2c — meta-only (titre auto) : pas de resync complet des entries
  }
  // 2e passe : écriture des images validées (atomique tmp+rename 0600) ; en cas d'erreur
  // d'écriture on nettoie ce qui a déjà été écrit (pas de fichier partiel)
  const written = [];
  try {
    for (const p of prepared) {
      const tmp = p.file + '.tmp-' + crypto.randomUUID();
      fs.writeFileSync(tmp, p.buf, { mode: 0o600 });
      fs.renameSync(tmp, p.file);
      try { fs.chmodSync(p.file, 0o600); } catch { /* best-effort */ }
      written.push(p.file);
    }
  } catch (err) {
    for (const f of written) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
    throw err; // 500 via httpd — aucun run lancé, aucun fichier laissé
  }
  let runId;
  try {
    // vibe.startRun est async (détection ACP en mode auto) ; mistral.startRun reste sync
    runId = isMistral ? mistral.startRun(s, text, { ip }) : await vibe.startRun(s, text, { ip, images });
  } catch (err) {
    if (err && err.code === 'conflict') {
      // course : startRun a détecté un run actif entre-temps → on nettoie les images écrites
      for (const f of written) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
      return httpError(res, 409, 'conflict', 'un run est déjà actif sur cette session');
    }
    // autre erreur après écriture des images : le run n'a pas démarré, on nettoie aussi
    for (const f of written) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
    throw err; // HttpError duck-typée (ex. 503 no_mistral_key) → gérée par httpd
  }
  // v9 vision — annote l'entrée user (si déjà pushée) avec les images, pour les vignettes dans l'UI
  // (sans jamais stocker le base64 dans les entrées)
  if (images.length) {
    const meta = images.map(({ name, mimeType }) => ({ name, mimeType }));
    const lastUser = [...(s.entries || [])].reverse().find((e) => e && (e.role === 'user' || e.type === 'user' || e.type === 'user_message'));
    if (lastUser && !Array.isArray(lastUser.images)) {
      lastUser.images = meta;
      // P2.2c — l'annotation (métadonnées d'images) de l'entrée user est persistée par
      // upsertEntry (update in place, seq conservé), PAS par saveSession(s) qui resync
      // tout le transcript (DELETE FROM entries + réinsert O(n))
      store.upsertEntry(s.id, lastUser, { runId });
    }
  }
  audit(ip, 'message.send', s.id, `accepted:${runId}` + (images.length ? `+${images.length}img` : ''));
  sendJson(res, 202, { runId });
}, { maxBody: MAX_BODY_MESSAGES });

// v9 vision — sert une image jointe d'une session (vignettes dans le transcript) : workdir uniquement,
// extensions image uniquement, taille plafonnée, jamais de contenu loggué.
const IMAGE_MIME_EXT = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'], 'image/gif': ['.gif'] };
const IMAGE_EXT_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

// F14 (audit B9) — nom d'image UNIQUE côté serveur, jamais d'écrasement : un collage
// s'appelle presque toujours « image.png », donc sans suffixe chaque nouveau collage
// écraserait le précédent (et pourrait écraser un vrai fichier du projet, ex. logo.png).
// Si le nom existe déjà dans le workdir (ou est déjà pris dans ce lot), on suffixe -2, -3…
// (uuid8 au-delà de 100), tronqué pour rester dans RE_ATTACH_SEGMENT (≤ 80 car.). Le nom final
// alimente l'écriture disque, le prompt du run ET l'annotation d'entrée → les vignettes UI
// (/api/sessions/:id/files/:name) pointent vers le nouveau chemin.
function uniqueImageName(workdirReal, name, claimed) {
  const ext = path.extname(name).toLowerCase();
  const base = name.slice(0, name.length - ext.length);
  let cand = name;
  let n = 1;
  while ((claimed.has(cand) || fs.existsSync(path.join(workdirReal, cand))) && n <= 100) {
    n++;
    const suffix = `-${n}`;
    const maxBase = 80 - ext.length - suffix.length; // RE_ATTACH_SEGMENT : 1..80 car.
    const b = base.length > maxBase ? base.slice(0, maxBase) : base;
    cand = b + suffix + ext;
  }
  if (claimed.has(cand) || fs.existsSync(path.join(workdirReal, cand))) {
    cand = `img-${crypto.randomUUID().slice(0, 8)}${ext}`; // repli sûr, jamais d'écrasement
  }
  return cand;
}
const MAX_IMAGES_PER_MSG = 8; // = MAX_IMAGES_PER_MESSAGE de vibe-acp
const MAX_IMAGE_B64_LEN = 10 * 1024 * 1024; // = MAX_ENCODED_IMAGE_BYTES de vibe-acp (10 MiB encodés)
const MAX_IMAGE_BYTES = ((10 * 1024 * 1024) * 3) / 4 | 0; // = MAX_IMAGE_BYTES de vibe-acp (décodés)
api('GET', '/api/sessions/:id/files/:name', ({ res, params }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  const name = String(params.name || '');
  if (!RE_ATTACH_SEGMENT.test(name)) return httpError(res, 400, 'bad_request', 'name invalide');
  const ct = IMAGE_EXT_MIME[path.extname(name).toLowerCase()];
  if (!ct) return httpError(res, 400, 'bad_request', 'seules les images sont servies (png/jpg/jpeg/webp/gif)');
  const workdirReal = fs.realpathSync(s.workdir);
  let real;
  try {
    real = fs.realpathSync(path.join(workdirReal, name));
  } catch {
    return httpError(res, 404, 'not_found', 'fichier absent');
  }
  if (real !== workdirReal && !real.startsWith(workdirReal + path.sep)) {
    return httpError(res, 403, 'forbidden', 'hors workdir');
  }
  let st;
  try { st = fs.statSync(real); } catch { return httpError(res, 404, 'not_found', 'fichier absent'); }
  if (!st.isFile() || st.size > MAX_IMAGE_B64_LEN) return httpError(res, 404, 'not_found', 'fichier absent ou trop gros');
  res.writeHead(200, { 'Content-Type': ct, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  // CWE-754 — stream protégé : une erreur E/S (fichier supprimé/illisible entre le stat et le
  // open) ne doit JAMAIS crasher le process (uncaughtException) → on détruit la réponse.
  const stream = fs.createReadStream(real);
  stream.on('error', (e) => {
    logger.error('stream fichier session', real, String((e && e.message) || e).slice(0, 200));
    try { res.destroy(); } catch { /* ignore */ }
  });
  res.on('error', () => { try { stream.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
});

api('POST', '/api/sessions/:id/stop', ({ res, params, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  vibe.stopSession(s);
  mistral.stopSession(s); // addendum v3 §12.4 — stoppe aussi un run mistral actif
  audit(ip, 'run.stop', s.id, 'requested');
  sendJson(res, 200, { ok: true });
});

// addendum v7 §16.1.2 — pièce jointe de session : écrit un fichier DANS le workdir de la session
// (l'agent y accède ensuite via read_file). Validations strictes + realpath + contrôle de préfixe,
// écriture atomique tmp+rename mode 0600, audit (name + taille, JAMAIS le contenu).
const RE_ATTACH_SEGMENT = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_ATTACHMENT_DEPTH = 4;
const MAX_ATTACHMENT_CONTENT = 400_000;

api('POST', '/api/sessions/:id/attachments', ({ res, params, body, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return httpError(res, 400, 'bad_request', 'corps JSON objet requis');
  }
  const { name, content } = body;
  if (typeof name !== 'string' || !name.trim()) {
    return httpError(res, 400, 'bad_request', 'name requis (chemin relatif dans le workdir)');
  }
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/') || path.isAbsolute(name)) {
    return httpError(res, 400, 'bad_request', 'name invalide (chemin relatif attendu, backslash et chemin absolu interdits)');
  }
  const segments = name.split('/');
  if (segments.length < 1 || segments.length > MAX_ATTACHMENT_DEPTH) {
    return httpError(res, 400, 'bad_request', `name invalide (profondeur <= ${MAX_ATTACHMENT_DEPTH} segments)`);
  }
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || !RE_ATTACH_SEGMENT.test(seg)) {
      return httpError(res, 400, 'bad_request', 'name invalide (segments ^[A-Za-z0-9_.-]{1,80}$, pas de « .. » ni de segment vide)');
    }
    // B1 — dotfiles interdits : aucun segment ne doit commencer par « . » (ex. .git/hooks/...)
    if (seg.startsWith('.')) {
      return httpError(res, 400, 'bad_request', 'name invalide (dotfiles interdits : aucun segment ne commence par « . »)');
    }
  }
  if (typeof content !== 'string') {
    return httpError(res, 400, 'bad_request', 'content requis (chaîne)');
  }
  if (content.length > MAX_ATTACHMENT_CONTENT) {
    return httpError(res, 400, 'bad_request', `content trop long (> ${MAX_ATTACHMENT_CONTENT} car.)`);
  }
  // realpath + contrôle de préfixe : le parent (et la cible si elle existe) doit être
  // le workdir de la session ou strictement dessous (bloque les symlinks sortants)
  let workdirReal;
  try {
    workdirReal = fs.realpathSync(s.workdir);
  } catch {
    return httpError(res, 400, 'bad_request', 'workdir de la session inexistant ou illisible');
  }
  const underWorkdir = (real) => real === workdirReal || real.startsWith(workdirReal + path.sep);
  const targetAbs = path.join(workdirReal, ...segments);
  let parentReal;
  try {
    parentReal = fs.realpathSync(path.dirname(targetAbs));
  } catch {
    return httpError(res, 400, 'bad_request', 'répertoire parent inexistant dans le workdir');
  }
  if (!underWorkdir(parentReal)) {
    return httpError(res, 400, 'bad_request', 'name hors du workdir de la session');
  }
  try {
    const targetReal = fs.realpathSync(targetAbs);
    if (!underWorkdir(targetReal)) {
      return httpError(res, 400, 'bad_request', 'name hors du workdir de la session (lien symbolique)');
    }
  } catch { /* cible inexistante : elle sera créée */ }
  // écriture atomique : tmp 0600 + rename, puis chmod 0600 sur la cible (resserré si elle existait)
  const tmp = path.join(parentReal, `.${segments[segments.length - 1]}.tmp-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
    fs.renameSync(tmp, targetAbs);
    fs.chmodSync(targetAbs, 0o600);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* tmp absent : rien à nettoyer */ }
    // CWE-209 — détail de l'erreur système (chemin) loggué côté serveur uniquement
    logger.error('écriture pièce jointe impossible', String((err && err.message) || err).slice(0, 200));
    return httpError(res, 500, 'internal', 'écriture de la pièce jointe impossible');
  }
  const size = fs.statSync(targetAbs).size;
  const realPath = fs.realpathSync(targetAbs);
  audit(ip, 'session.attachment', `${s.id}:${name}`, `size:${size}`); // JAMAIS le contenu
  sendJson(res, 200, { file: { name, size, path: realPath } });
}, { maxBody: MAX_BODY_ATTACH });

// Liste les subagents (sessions filles vibe) d'une session + leurs dernières entrées journal
api('GET', '/api/sessions/:id/subagents', ({ res, params, query }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  let maxEntries = Number.parseInt((query && query.maxEntries) || '60', 10);
  if (!Number.isInteger(maxEntries) || maxEntries < 1) maxEntries = 60;
  if (maxEntries > 2000) maxEntries = 2000;
  let subs = s.vibeSessionId ? scanSubagents(s.vibeSessionId, { withEntries: true, maxEntries }) : [];
  const subId = query && typeof query.sub === 'string' ? query.sub : null;
  if (subId) subs = subs.filter((x) => x.id === subId);
  sendJson(res, 200, { subs });
});

api('GET', '/api/sessions/:id/stream', ({ res, params }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  sse.add(s.id, res); // prend la réponse en charge (hello + events + heartbeat)
});

// P5.6 — approbations interactives : liste des demandes en attente d'une session.
// Les événements 'permission-request' / 'permission-resolved' sont diffusés sur le stream
// SSE ci-dessus (event: permission-request / permission-resolved).
api('GET', '/api/sessions/:id/approvals', ({ res, params }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  sendJson(res, 200, { approvals: approvals.listPending(s.id) });
});

// P5.6 — décision d'une approbation (Approuver une fois / Refuser côté web). Web authentifié
// = approbateur : même si settings.v9.approvals.approvers est non vide (il ne concerne que la
// gateway), le décideur web est accepté — le web est admin. 404 si id inconnu (ou hors de la
// session), 409 si déjà décidé, 400 si decision invalide. Audit sans contenu :
// id/sessionId/decision/by uniquement (jamais toolTitle/options).
api('POST', '/api/sessions/:id/approvals/:approvalId', ({ res, params, body, ip }) => {
  const s = getSessionOrError(params, res);
  if (!s) return;
  const approvalId = params.approvalId;
  if (!ID_RE.test(approvalId)) {
    return httpError(res, 400, 'bad_request', 'approvalId invalide (^[A-Za-z0-9_-]{1,64}$)');
  }
  const decision = body && body.decision;
  if (decision !== 'allow_once' && decision !== 'cancelled') {
    return httpError(res, 400, 'bad_request', "decision invalide (attendu 'allow_once'|'cancelled')");
  }
  const existing = approvals.get(approvalId);
  if (!existing || existing.sessionId !== s.id) {
    return httpError(res, 404, 'not_found', 'approbation inconnue');
  }
  if (existing.decided || !approvals.decide(approvalId, decision, 'web')) {
    return httpError(res, 409, 'conflict', 'approbation déjà décidée');
  }
  audit(ip, 'approval.decide', `${approvalId}/${s.id}`, `${decision}/web`); // ids + décision uniquement
  sendJson(res, 200, { ok: true, approval: approvals.get(approvalId) || { id: approvalId, sessionId: s.id, decision, by: 'web' } });
});

api('GET', '/api/audit', ({ res, query }) => {
  let limit = Number.parseInt(query.limit || '200', 10);
  if (!Number.isInteger(limit) || limit < 1) limit = 200;
  if (limit > 1000) limit = 1000;
  sendJson(res, 200, { entries: logger.readAudit(limit) });
});

// ---------- Features (auto-load src/features/*.js, ordre alphabétique) ----------
// addendum v3 — ctx enrichi : sse (hub §4.1) + mistral (pont §12.4, aussi utilisé par teams.js)
// P5.6 — approvals (registre d'approbations) exposé aux features : gateway s'y branche via
// onRequest pour poster les boutons d'approbation dans la room d'origine de la session.
const ctx = { app, config, store, logger, vibe, auth, sse, mistral, approvals };
const loadedFeatures = await loadFeatures(ctx, config.featuresDir, logger);
if (loadedFeatures.length > 0) logger.info('features chargées :', loadedFeatures.join(', '));

// §5.2 — warning si exposé sur toutes les interfaces
if (config.host === '0.0.0.0' || config.host === '::') {
  logger.warn(
    `ATTENTION : bind sur ${config.host} — le service est exposé sur TOUTES les interfaces. ` +
      'Exige un reverse proxy TLS devant + cette authentification (token).'
  );
}

const server = http.createServer((req, res) => {
  handle(req, res);
});

server.listen(config.port, config.host, () => {
  logger.info(
    `Skiron v${pkg.version} démarré sur http://${config.host}:${config.port} ` +
      `(dataDir=${config.dataDir}, vibeBin=${config.vibeBin}, maxTurns=${config.maxTurns})`
  );
});
