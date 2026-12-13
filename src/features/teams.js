/**
 * src/features/teams.js — Bloc « features » de Skiron (addendum v3 §12.5).
 *
 * Équipes multi-agents (remplace bots.js supprimé) persistées dans data/teams.json
 * via ctx.store (listTeams/getTeam/saveTeam/deleteTeam) :
 *   - GET    /api/teams           → { teams:[Team] }
 *   - POST   /api/teams           → body { name, task, members:[…], maxRounds?, memberMaxTurns?, deliverable?, projectId? }
 *                                   (projectId optionnel : salle liée à un projet ; défaut = hors projet) → 201 { team }
 *   - GET    /api/teams/:id       → { team }
 *   - PATCH  /api/teams/:id       → body { maxRounds?, memberMaxTurns? } (au moins un champ) → 200 { team }
 *                                   (autorisé pendant un run : s'applique au tour suivant, §2.7)
 *   - DELETE /api/teams/:id       → { ok:true } (stoppe un run actif)
 *   - POST   /api/teams/:id/run   → 202 { runId } (409 si déjà running)
 *   - POST   /api/teams/:id/stop  → { ok:true } (flag + SIGTERM du process courant)
 *   - GET    /api/teams/:id/stream → SSE : hello {teamId},
 *                                   team-entry {ts,memberIndex,label,text,mentions?:string[],interrupted?,partial?,error?},
 *                                   team-member-start {runId,memberIndex,label} (juste avant l'appel),
 *                                   team-member-end   {runId,memberIndex,label,ok,interrupted} (juste après, même en cas d'erreur),
 *                                   team-member-entry {runId,memberIndex,label,entry} (addendum v7 §16.3 :
 *                                     chaque entrée NDJSON parsée du membre, diffusée en live pour la
 *                                     « réflexion en continu » côté frontend),
 *                                   status {runId,state:"running"|"done"|"stopped"|"error"} + heartbeat 25 s
 *
 * Team = { id, name, task, members:[{kind:'vibe',agent,model?,approvalPolicy?,vibeSessionId?,lastSeen?,workdir?}
 *                               | {kind:'mistral',agentId,name}],
 *           maxRounds, memberMaxTurns?, status:'idle'|'running'|'done'|'stopped'|'error',
 *           transcript:[{ts,memberIndex,label,text,mentions?:string[],handoff?,interrupted?,partial?,error?,runId?,entryId?}],
 *           pendingMentions?: string[],   // handles canoniques @ des derniers messages humains (init de la file au prochain run)
 *           activeRunId, createdAt, updatedAt }
 *
 * Orchestration (addendum v6 §15.2 + contrat équipes v2 §2) : boucle de tours, chaque parole d'un
 *   membre = 1 tour, maxRounds = nb max de tours AU TOTAL (REL U à chaque itération : un PATCH
 *   pendant le run s'applique au tour suivant). File mentionQueue (memberIndex) : si non vide →
 *   le premier membre de la file parle ; sinon round-robin (membre suivant). La file n'est
 *   alimentée QUE par le handoff d'une réponse d'agent (parseMemberReply, §2.3 : seules les
 *   deux dernières lignes non vides comptent — ligne `→ @handle` ; un @handle dans le texte
 *   libre ne fait rien). POST /:id/messages stocke les handles canoniques des messages humains
 *   dans team.pendingMentions (persisté) pour initialiser la file au prochain run.
 *   Réponse d'un membre vibe (§2.2, createReplyTracker de team-turn.js) : dernier message
 *   assistant après lequel aucune entrée NOUVELLE de type reasoning/effect/outil n'est apparue,
 *   ET exit 0/3. Sinon tour interrompu : texte de remplacement fixe + interrupted + partial,
 *   aucun handoff/[TERMINÉ] lu. Erreur d'un membre : entrée error:true, le run continue ;
 *   tous les membres en erreur consécutivement → run en error (plus de throw).
 *   - membre vibe    → spawn `vibe --workdir <wd> --agent <a> [-p prompt]
 *                       [--resume sid] --output streaming --max-turns <team.memberMaxTurns ?? 25>
 *                       --approval-policy <p> [--model m]`
 *                     (vibeSessionId du membre persisté dans team.members[i] ; workdir = dossier
 *                     courant persisté dans team.members[i].workdir — s'il change, reprise
 *                     impossible : tour neuf)
 *   - membre mistral → POST {base}/v1/agents/completions non-stream {agent_id, messages:[{role:'system',content:prompt}]}
 *   Prompt (§2.5, T3) : tour neuf → buildFreshPrompt (SOUL + bloc mémoire via resolveRunOptions,
 *   skill vcw-team-collab, objectif/livrable, dossier du projet en absolu, AGENTS.md seulement
 *   pour les membres Mistral, roster, transcript fenêtré §2.6) ; tour repris (--resume) →
 *   buildResumePrompt (uniquement les entrées nouvelles hors membre). lastSeen persisté après
 *   chaque tour. La politique d'approbation du spawn reste celle du membre.
 * La réponse finale est ajoutée au transcript (mentions = handoff), diffusée en SSE team-entry,
 * et la team est persistée à chaque étape. [TERMINÉ] en dernière ligne (et file vide) ou
 * maxRounds atteint → done.
 *
 * Sécurité : validations (name ^[A-Za-z0-9_ .-]{1,80}$, task ≤ 4000 car., 1..8 membres,
 * maxRounds 1..20 défaut 6, memberMaxTurns 1..100 défaut 25, agent vibe existant dans
 * ~/.vibe/agents, agentId mistral ^ag_…$),
 * auth/CSRF via le kit (wrap), audit de chaque mutation, spawn args tableau uniquement.
 * Zéro dépendance externe — Node >= 22.13, stdlib uniquement. Voir CONTRACT.md §12.5.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HttpError,
  RE_ID,
  wrap,
  auditCall,
  sendJson,
  vibeHome,
  vibeBin,
  parseToml,
} from './mcp.js';
import { RE_AGENT_ID } from './mistral.js';
import { sanitizedChildEnv } from '../core/config.js';
import { runContextEnv } from '../core/vibe-acp.js'; // F6 (S6b) — contexte de run posé au spawn du membre (aucun cycle : vibe-acp.js n'importe ni teams ni features.js)
// Contrat équipes v2 (T1, module pur) : suivi de la réponse finale (§2.2), passage de parole
// et fin (§2.3), handles canoniques (§2.4), fenêtre de transcript (§2.6), prompts (§2.5)
import {
  createReplyTracker,
  parseMemberReply,
  memberHandles,
  transcriptWindow,
  buildFreshPrompt,
  buildResumePrompt,
  DEFAULT_MEMBER_MAX_TURNS,
  MAX_MEMBER_MAX_TURNS,
  TRANSCRIPT_WINDOW_CHARS,
  ENTRY_WINDOW_CHARS,
} from './team-turn.js';
// T3 — prompt « façon chat » : SOUL + bloc mémoire via resolveRunOptions (comme src/core/vibe.js),
// snapshot mémoire lu à ce moment-là (readDoc/maxCharsForKind), SOUL du profil (readProfileSoul)
import { resolveRunOptions } from '../core/runopts.js';
import { readDoc, maxCharsForKind } from '../core/memory.js';
import { readProfileSoul } from './profiles.js';

/* ================= Constantes ================= */

const RE_TEAM_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u; // lettres accentuées acceptées (noms en français)
const MAX_TASK_LEN = 4000;
const MAX_DELIVERABLE_LEN = 2000;
const MAX_MESSAGE_LEN = 20000; // §12.5bis — message humain ajouté au transcript (POST /messages)
const MAX_MEMBERS = 8;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 20;
const DEFAULT_MAX_ROUNDS = 6;
// §2.1 — --max-turns par membre : team.memberMaxTurns (entier 1..MAX_MEMBER_MAX_TURNS),
// défaut DEFAULT_MEMBER_MAX_TURNS (25) lu à chaque appel de membre (un PATCH pendant le run
// s'applique au tour suivant)
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const KILL_GRACE_MS = 5000;
const STDERR_MAX = 64 * 1024;

/* ================= Accès dossiers ================= */

function agentsDir(ctx) {
  const c = ctx.config || {};
  return c.agentsDir || path.join(vibeHome(), '.vibe', 'agents');
}

function agentTomlExists(ctx, name) {
  try {
    return fs.statSync(path.join(agentsDir(ctx), `${name}.toml`)).isFile();
  } catch {
    return false;
  }
}

/* ================= Validation ================= */

export function validateTeamPayload(ctx, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  if (typeof body.name !== 'string' || !RE_TEAM_NAME.test(body.name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[\\p{L}\\p{N}_ .-]{1,80}$)');
  }
  if (typeof body.task !== 'string' || !body.task.trim() || body.task.length > MAX_TASK_LEN) {
    throw new HttpError(400, 'bad_request', `task requis (chaîne non vide, <= ${MAX_TASK_LEN} car.)`);
  }
  if (!Array.isArray(body.members) || body.members.length < 1 || body.members.length > MAX_MEMBERS) {
    throw new HttpError(400, 'bad_request', `members requis (tableau de 1 à ${MAX_MEMBERS} membres)`);
  }
  const members = body.members.map((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new HttpError(400, 'bad_request', `members[${i}] doit être un objet`);
    }
    if (m.kind === 'vibe') {
      if (typeof m.agent !== 'string' || !RE_ID.test(m.agent)) {
        throw new HttpError(400, 'bad_request', `members[${i}].agent invalide (attendu ^[A-Za-z0-9_-]{1,64}$)`);
      }
      if (!agentTomlExists(ctx, m.agent)) {
        throw new HttpError(400, 'bad_request', `members[${i}]: agent local « ${m.agent} » introuvable dans ~/.vibe/agents`);
      }
      const out = { kind: 'vibe', agent: m.agent };
      if (m.model !== undefined && m.model !== null) {
        if (typeof m.model !== 'string' || !m.model.trim() || m.model.length > 200) {
          throw new HttpError(400, 'bad_request', `members[${i}].model doit être une chaîne non vide`);
        }
        out.model = m.model.trim();
      }
      if (m.approvalPolicy !== undefined && m.approvalPolicy !== null) {
        if (!APPROVAL_POLICIES.includes(m.approvalPolicy)) {
          throw new HttpError(400, 'bad_request', `members[${i}].approvalPolicy invalide (${APPROVAL_POLICIES.join(' | ')})`);
        }
        out.approvalPolicy = m.approvalPolicy;
      }
      return out;
    }
    if (m.kind === 'mistral') {
      if (typeof m.agentId !== 'string' || !RE_AGENT_ID.test(m.agentId)) {
        throw new HttpError(400, 'bad_request', `members[${i}].agentId invalide (attendu ^ag_[A-Za-z0-9_-]+$)`);
      }
      const out = { kind: 'mistral', agentId: m.agentId };
      if (m.name !== undefined && m.name !== null) {
        if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 80) {
          throw new HttpError(400, 'bad_request', `members[${i}].name doit être une chaîne non vide (<= 80 car.)`);
        }
        out.name = m.name.trim();
      } else {
        out.name = m.agentId;
      }
      return out;
    }
    throw new HttpError(400, 'bad_request', `members[${i}].kind invalide (attendu 'vibe' | 'mistral')`);
  });
  let maxRounds = DEFAULT_MAX_ROUNDS;
  if (body.maxRounds !== undefined && body.maxRounds !== null) {
    if (!Number.isInteger(body.maxRounds) || body.maxRounds < MIN_ROUNDS || body.maxRounds > MAX_ROUNDS) {
      throw new HttpError(400, 'bad_request', `maxRounds invalide (entier ${MIN_ROUNDS}..${MAX_ROUNDS}, défaut ${DEFAULT_MAX_ROUNDS})`);
    }
    maxRounds = body.maxRounds;
  }
  // §2.1/§2.7 — memberMaxTurns optionnel (entier 1..100, défaut non écrit = lu à 25) :
  // --max-turns passé à chaque membre vibe
  let memberMaxTurns;
  if (body.memberMaxTurns !== undefined && body.memberMaxTurns !== null) {
    if (!Number.isInteger(body.memberMaxTurns) || body.memberMaxTurns < 1 || body.memberMaxTurns > MAX_MEMBER_MAX_TURNS) {
      throw new HttpError(400, 'bad_request', `memberMaxTurns invalide (entier 1..${MAX_MEMBER_MAX_TURNS}, défaut ${DEFAULT_MEMBER_MAX_TURNS})`);
    }
    memberMaxTurns = body.memberMaxTurns;
  }
  // deliverable optionnel (UI « Projets » : le résultat attendu du projet)
  let deliverable;
  if (body.deliverable !== undefined && body.deliverable !== null) {
    if (typeof body.deliverable !== 'string' || body.deliverable.length > MAX_DELIVERABLE_LEN) {
      throw new HttpError(400, 'bad_request', `deliverable invalide (chaîne <= ${MAX_DELIVERABLE_LEN} car.)`);
    }
    if (body.deliverable.trim()) deliverable = body.deliverable.trim();
  }
  // projectId optionnel (addendum v7) : lie la salle à un projet existant (son AGENTS.md
  // devient projectContext, injecté en haut du prompt de chaque membre à chaque tour).
  // Défaut : hors projet — aucun contexte de projet n'est injecté.
  let projectId, projectName;
  if (body.projectId !== undefined && body.projectId !== null && body.projectId !== '') {
    if (typeof body.projectId !== 'string' || !RE_ID.test(body.projectId)) {
      throw new HttpError(400, 'bad_request', 'projectId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    const proj = ctx.store.getProject(body.projectId);
    if (!proj) throw new HttpError(400, 'bad_request', `projectId: projet « ${body.projectId} » introuvable`);
    projectId = body.projectId;
    projectName = proj.name || body.projectId;
  }
  return {
    name: body.name,
    task: body.task,
    members,
    maxRounds,
    ...(memberMaxTurns !== undefined ? { memberMaxTurns } : {}),
    ...(deliverable ? { deliverable } : {}),
    ...(projectId ? { projectId, projectName } : {}),
  };
}

function memberLabel(member) {
  return member.kind === 'mistral' ? member.name || member.agentId : member.agent;
}

/* ================= Mentions @handle (addendum v6 §15.2, contrat v2 §2.4) ================= */

const RE_MENTION = /@([A-Za-z0-9_-]{1,64})/g;

// handles canoniques des membres, alignés sur les indices (§2.4 : vibe → agent ; mistral →
// slug du name ; doublons suffixés -2, -3…)
function teamHandles(team) {
  return memberHandles(team.members || []);
}

// index du membre d'un handle, correspondance INSENSIBLE À LA CASSE (§2.3) ; -1 si inconnu
function handleIndex(handles, handle) {
  const k = String(handle || '').toLowerCase();
  return handles.findIndex((h) => String(h).toLowerCase() === k);
}

// handles trouvés dans un texte, dans l'ordre d'apparition, dédupliqués
function scanHandles(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  for (const m of text.matchAll(RE_MENTION)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// memberIndex des membres dont le handle apparaît dans le texte (dedup, ordre d'apparition,
// insensible à la casse ; handle inconnu ignoré)
function scanMentionIndexes(team, text) {
  const handles = teamHandles(team);
  const out = [];
  for (const h of scanHandles(text)) {
    const i = handleIndex(handles, h);
    if (i >= 0 && !out.includes(i)) out.push(i);
  }
  return out;
}

// handles CANONIQUES des membres trouvés dans un texte (stockés dans les entrées / pendingMentions)
function scanMentionHandles(team, text) {
  const handles = teamHandles(team);
  const out = [];
  for (const h of scanHandles(text)) {
    const i = handleIndex(handles, h);
    if (i >= 0 && !out.includes(handles[i])) out.push(handles[i]);
  }
  return out;
}

// §2.3 — pousse dans la file de parole les membres à qui une RÉPONSE d'agent passe la parole
// (handoff de parseMemberReply), en conservant la règle anti-ping §39 : un membre ne répond
// qu'une fois par run à un passage de parole d'agent (run.spoken) ; les messages humains
// relancent n'importe qui (route /messages). Un @handle dans le texte libre ne fait RIEN.
function queueHandoff(run, handoff) {
  const q = run.mentionQueue;
  for (const mi of handoff) {
    if (Number.isInteger(mi) && mi >= 0 && !q.includes(mi) && !(run.spoken && run.spoken.has(mi))) q.push(mi);
  }
}

/* ================= Hub SSE équipes (hello {teamId}, team-entry, status, heartbeat) ================= */

function createTeamHub(logger) {
  const clients = new Map(); // teamId -> Set<res>

  function send(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { /* client parti */ }
  }

  function add(teamId, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    send(res, 'hello', { teamId });
    let set = clients.get(teamId);
    if (!set) {
      set = new Set();
      clients.set(teamId, set);
    }
    set.add(res);
    res.on('close', () => {
      set.delete(res);
      if (set.size === 0) clients.delete(teamId);
    });
  }

  function broadcast(teamId, event, data) {
    const set = clients.get(teamId);
    if (!set) return;
    for (const res of set) send(res, event, data);
  }

  const timer = setInterval(() => {
    for (const set of clients.values()) {
      for (const res of set) {
        try {
          res.write(': ping\n\n');
        } catch { /* ignore */ }
      }
    }
  }, 25_000);
  if (typeof timer.unref === 'function') timer.unref();

  return { add, broadcast };
}

/* ================= Extraction texte des entrées vibe ================= */

// Pour le log : le prompt n'est jamais loggé, seule sa longueur (§1)
function elidePrompt(args) {
  return args.map((a, i) => (args[i - 1] === '-p' ? `<texte:${a.length} car.>` : a));
}

/* ---------- Skill embarquée vcw-team-collab (addendum v7 §16.3, contrat v2 §2.5) ----------
 * <repo>/skills/vcw-team-collab/SKILL.md (chemin relatif à ce module : src/features/ → racine).
 * Lu à CHAQUE tour neuf (pas de cache) : le fichier peut être édité à chaud.
 * Jamais loggué (seule sa présence/longueur importe). */
const SKILL_COLLAB_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'vcw-team-collab', 'SKILL.md'
);
const MAX_SKILL_COLLAB_LEN = 10_000;

function readTeamCollabSkill() {
  try {
    let raw = fs.readFileSync(SKILL_COLLAB_PATH, 'utf8').slice(0, MAX_SKILL_COLLAB_LEN);
    // ignorer le frontmatter YAML (--- ... ---) pour n'injecter que le corps du skill
    if (raw.startsWith('---')) {
      const end = raw.indexOf('\n---', 3);
      if (end >= 0) raw = raw.slice(end + 4);
    }
    return raw;
  } catch {
    return ''; // skill absente : prompt inchangé
  }
}

/* ================= Routes + orchestration ================= */

// H5 — stopRun vit dans le closure de register() ; on l'expose pour stopAndDeleteTeam (utilisé
// aussi par projects.js, qui supprime les équipes liées à un projet supprimé).
let stopRunFn = null;

// H5 — suppression sûre d'une équipe : marque l'objet supprimé (les persistTeam du run en cours
// ne la ressuscitent pas — plus d'équipe « zombie » après DELETE mid-run), stoppe le run actif,
// puis supprime du store.
export function stopAndDeleteTeam(store, team) {
  if (!team) return;
  team.__deleted = true;
  try { if (stopRunFn) stopRunFn(team); } catch { /* ignore */ }
  store.deleteTeam(team.id);
}

export function register(ctx) {
  const { app, config, store, logger } = ctx;
  const hub = createTeamHub(logger);
  const runs = new Map(); // runId -> { stopRequested, child }

  const hasActiveRun = (team) => Boolean(team && team.activeRunId && runs.has(team.activeRunId));

  // H5 — ne persiste une équipe que si elle existe encore dans le store : une équipe supprimée
  // pendant un run ne doit pas réapparaître via les saveTeam du run (finally / étapes).
  function persistTeam(team) {
    if (!team || team.__deleted || !store.getTeam(team.id)) return;
    store.saveTeam(team);
  }

  function getTeamOrError(params, res) {
    const id = params.id;
    if (typeof id !== 'string' || !RE_ID.test(id)) {
      throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    const team = store.getTeam(id);
    if (!team) throw new HttpError(404, 'not_found', 'équipe inconnue');
    return team;
  }

  function stopRun(team) {
    if (!hasActiveRun(team)) return false;
    const run = runs.get(team.activeRunId);
    run.stopRequested = true;
    try {
      if (run.child) run.child.kill('SIGTERM');
    } catch { /* ignore */ }
    return true;
  }
  stopRunFn = stopRun;

  /* ---------- T3 — dossier de travail d'un membre ----------
   * Équipe liée à un projet → <homeDir>/projects/<projectId> (realpath, via teamWorkdirRoot) ;
   * sinon <homeDir>/agents/<agent> (créé + realpath, addendum v4 §13.3 — homeDir est dans
   * allowedDirs donc le chemin reste autorisé ; member.agent / agentId déjà validés par
   * validateTeamPayload → pas de traversée). Le dossier courant est comparé à member.workdir :
   * s'il est absent ou différent, la reprise de session est impossible (tour neuf). */
  function memberWorkdir(team, member) {
    // membre Mistral hors projet : pas de workdir de spawn (aucun vibe lancé) — on ne crée
    // PAS de dossier agents/<agentId> à chaque tour (retour relecteur)
    if (member.kind !== 'vibe' && !(team.projectId && RE_ID.test(team.projectId))) return '';
    const raw = team.projectId && RE_ID.test(team.projectId)
      ? teamWorkdirRoot(team)
      : path.join(config.homeDir, 'agents', member.kind === 'vibe' ? member.agent : member.agentId);
    try {
      fs.mkdirSync(raw, { recursive: true });
    } catch { /* ignore */ }
    try {
      return fs.realpathSync(raw);
    } catch {
      return raw;
    }
  }

  /* ---------- T3 — snapshot mémoire du profil ----------
   * Même forme que ensureMemorySnapshot (src/core/vibe.js) : { memory, user, at, limits? },
   * lu À CE MOMENT (tour neuf uniquement, jamais mis en cache entre les tours). */
  function readMemorySnapshot(profile) {
    let memory = '';
    let user = '';
    try {
      const m = readDoc(ctx, profile, 'memory');
      if (typeof m === 'string') memory = m; // null (profil inconnu) → ''
    } catch { /* profil illisible → mémoire vide, le tour n'est pas bloqué */ }
    try {
      const u = readDoc(ctx, profile, 'user');
      if (typeof u === 'string') user = u;
    } catch { /* idem */ }
    let limits;
    try { limits = { memory: maxCharsForKind('memory'), user: maxCharsForKind('user') }; } catch { limits = undefined; }
    return { memory, user, at: new Date().toISOString(), ...(limits ? { limits } : {}) };
  }

  /* ---------- T3 — prompt d'un membre (§2.5, construit avec le module pur team-turn.js) ----------
   * Tour neuf (!resume) : buildFreshPrompt avec promptPrefix (SOUL) + memoryPrefix (bloc mémoire)
   * obtenus via resolveRunOptions comme le chat — pseudo-session { id: team.id, agent, profile,
   * source: 'team:<id>', memorySnapshot }, runSource 'team:<id>', snapshot lu maintenant, SOUL via
   * readProfileSoul, settings via store.getSettings() — puis skill, objectif/livrable, dossier du
   * projet en absolu, AGENTS.md UNIQUEMENT pour les membres Mistral (vibe lit déjà l'AGENTS.md de
   * son workdir), roster { label, description, handle }, transcript fenêtré (§2.6).
   * Tour repris (resume, --resume) : buildResumePrompt — uniquement les entrées d'indice ≥
   * member.lastSeen hors celles du membre lui-même, fenêtrées, + rappel de la règle. */
  function buildMemberPrompt(team, member, memberIndex, workdir, resume) {
    const handles = teamHandles(team);
    const label = memberLabel(member);
    if (!resume) {
      // SOUL + bloc mémoire UNIQUEMENT pour les membres vibe (profil local
      // <homeDir>/profiles/<agent>) : un membre Mistral (profil ag_… inexistant côté
      // profils, outils vcw_* indisponibles) ne doit pas recevoir un bloc mémoire qui ne
      // lui sert à rien (retour relecteur).
      let promptPrefix = '';
      let memoryPrefix = '';
      if (member.kind === 'vibe') {
        const profile = member.agent;
        const memorySnapshot = readMemorySnapshot(profile);
        const pseudoSession = {
          id: team.id,
          agent: profile,
          profile,
          source: `team:${team.id}`,
          memorySnapshot,
        };
        const soul = readProfileSoul(ctx, profile);
        const runOpts = resolveRunOptions({
          session: pseudoSession,
          settings: store.getSettings(),
          config,
          soul,
          memorySnapshot,
          runSource: `team:${team.id}`,
        });
        promptPrefix = runOpts.promptPrefix;
        memoryPrefix = runOpts.memoryPrefix;
      }
      // la politique d'approbation du spawn reste celle du membre (jamais celle de resolveRunOptions)
      return buildFreshPrompt({
        promptPrefix,
        memoryPrefix,
        skill: readTeamCollabSkill(),
        task: team.task,
        deliverable: team.deliverable || '',
        projectDir: team.projectId ? workdir : '', // dossier du projet en absolu (« c'est ton dossier de travail »)
        projectName: team.projectName || '',
        projectContext: member.kind === 'mistral' ? (team.projectContext || '') : '',
        members: buildRoster(team),
        transcript: transcriptWindow(team.transcript),
        label,
      });
    }
    return buildResumePrompt({
      entries: team.transcript,
      lastSeen: Number.isInteger(member.lastSeen) && member.lastSeen > 0 ? member.lastSeen : 0,
      selfIndex: memberIndex,
      handles,
      maxChars: TRANSCRIPT_WINDOW_CHARS,
      maxEntryChars: ENTRY_WINDOW_CHARS,
    });
  }

  /* ---------- Membre vibe : spawn CLI ----------
   * Renvoie { text, entryId, interrupted, partial } (§2.2) : la réponse finale = dernier message
   * assistant après lequel aucune entrée NOUVELLE de type reasoning/effect/outil n'est apparue,
   * ET le process sort code 0 ou 3. Sinon le tour est interrompu : text='' (l'appelant construit
   * le texte de remplacement fixe), partial = dernière narration tronquée à 2 000 car.
   * opts = { workdir, resume } : dossier de travail courant (T3) et reprise de session. */
  function runVibeMember(team, member, prompt, run, runId, memberIndex, opts) {
    const { workdir, resume } = opts || {};
    return new Promise((resolve, reject) => {
      const outDir = path.join(config.runsDir, `team-${team.id}-${runId}-m${memberIndex}`);
      try {
        fs.mkdirSync(outDir, { recursive: true });
      } catch { /* ignore */ }
      // §2.1 — --max-turns relu à chaque appel (team.memberMaxTurns ou défaut 25)
      const maxTurns = Number.isInteger(team.memberMaxTurns) && team.memberMaxTurns >= 1
        ? team.memberMaxTurns
        : DEFAULT_MEMBER_MAX_TURNS;
      const args = [
        '--workdir', workdir,
        '--agent', member.agent,
        '-p', prompt,
        '--output', 'streaming',
        '--max-turns', String(maxTurns),
        '--approval-policy', member.approvalPolicy || config.defaultApproval, // politique du membre, inchangée
      ];
      if (member.model && !resume) args.push('--model', member.model);
      if (resume && member.vibeSessionId) args.push('--resume', member.vibeSessionId);
      args.push('--output-dir', outDir);
      logger.info('team spawn membre vibe', member.agent, JSON.stringify(elidePrompt(args)));

      // F6 (S6b) — contexte de run posé au spawn du membre (hérité par le pont MCP fils du vibe
      // spawné, sinon il retomberait en accès complet) : profil = agent du membre
      // (VCW_RUN_PROFILE → mémoire/SOUL scopées à ce profil), source explicite « team:<teamId> »
      // → sessions hors périmètre illisibles, vcw_skill_write refusé (source hors « web »)
      const runEnv = runContextEnv({ id: team.id, agent: member.agent }, config, {});
      if (RE_ID.test(team.id)) runEnv.VCW_RUN_SOURCE = `team:${team.id}`;

      let child;
      try {
        child = spawn(vibeBin(ctx), args, { env: { ...sanitizedChildEnv(), ...runEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        reject(e);
        return;
      }
      run.child = child;

      let pending = '';
      let stderrBuf = '';
      let lastSessionId = member.vibeSessionId || null;
      // §2.2 — suivi des entrées streaming : chaque entrée NDJSON parsée est poussée dans le
      // tracker (réémissions du même id gérées) ET diffusée en live (team-member-entry,
      // addendum v7 §16.3 — « réflexion en continu » côté frontend)
      const tracker = createReplyTracker();

      const handleLine = (line) => {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          return;
        }
        if (entry && typeof entry === 'object') {
          tracker.push(entry);
          hub.broadcast(team.id, 'team-member-entry', {
            runId,
            memberIndex,
            label: memberLabel(member),
            entry,
          });
        }
        if (entry && entry.sessionId) lastSessionId = String(entry.sessionId);
      };

      child.stdout.on('data', (chunk) => {
        pending += chunk.toString('utf8');
        let idx;
        while ((idx = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, idx).trim();
          pending = pending.slice(idx + 1);
          if (line) handleLine(line);
        }
      });
      child.stderr.on('data', (c) => {
        if (stderrBuf.length < STDERR_MAX) stderrBuf += c.toString('utf8');
      });

      // timeout run (§5.11) : SIGTERM, 5 s, puis SIGKILL
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const killer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, KILL_GRACE_MS);
        if (typeof killer.unref === 'function') killer.unref();
      }, config.runTimeoutSec * 1000);
      if (typeof timer.unref === 'function') timer.unref();

      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (pending.trim()) handleLine(pending.trim());
        const res = tracker.result();
        run.lastEntryId = res.entryId; // §39 — repris par orchestrate (entrée finale + détection reprise échouée)
        if (run.stopRequested) {
          // stop : on garde le résultat du tracker (interrompu si coupé en cours de génération)
          resolve({ text: res.final ? res.text : '', entryId: res.entryId, interrupted: !res.final, partial: res.partial });
          return;
        }
        if (code !== 0 && code !== 3) {
          reject(new Error(`vibe (membre ${member.agent}) exit ${code}: ${stderrBuf.slice(0, 200)}`));
          return;
        }
        if (lastSessionId) member.vibeSessionId = lastSessionId; // persisté dans la team
        // tour final seulement si exit 0/3 ET aucune entrée nouvelle reasoning/effect/outil
        // après le dernier message assistant (§2.2)
        resolve({ text: res.final ? res.text : '', entryId: res.entryId, interrupted: !res.final, partial: res.partial });
      });
    });
  }

  /* ---------- Membre mistral : completion non-stream via ctx.mistral ---------- */
  async function runMistralMember(member, prompt) {
    const mistral = ctx.mistral;
    if (!mistral || typeof mistral.complete !== 'function') {
      throw new HttpError(503, 'no_mistral_key', 'pont mistral indisponible (MISTRAL_API_KEY non configurée)');
    }
    const r = await mistral.complete(member.agentId, [{ role: 'system', content: prompt }]);
    return r.text || '';
  }

  /* ---------- Boucle d'orchestration §12.5 + §15.2 + contrat v2 §2 (handoff, tours) ----------
   * Chaque parole d'un membre = 1 tour ; maxRounds = nb max de tours AU TOTAL (rel u à chaque
   * itération). File mentionQueue (memberIndex, sur l'objet run) : si non vide, le premier membre
   * de la file prend la parole ; sinon round-robin (membre suivant). La file n'est alimentée que
   * par le handoff de parseMemberReply (§2.3). team.pendingMentions (handles canoniques des
   * messages humains, persisté) initialise la file au démarrage du run. Prompt du membre : T3
   * (buildMemberPrompt — tour neuf ou repris, dossier de travail, mémoire). */
  // Roster du groupe : handle + description du profil de chaque membre vibe
  function buildRoster(team) {
    const handles = teamHandles(team);
    return (team.members || []).map((m, i) => {
      let desc = '';
      if (m.kind === 'vibe' && RE_ID.test(m.agent)) {
        try {
          const raw = fs.readFileSync(path.join(config.homeDir, 'profiles', m.agent, 'profile.toml'), 'utf8');
          const doc = parseToml(raw);
          if (typeof doc.description === 'string' && doc.description.trim()) {
            desc = doc.description.trim().replace(/\s+/g, ' ').slice(0, 300);
          }
        } catch { /* pas de profil → pas de description */ }
      }
      return { label: memberLabel(m), description: desc || memberLabel(m), handle: handles[i] };
    });
  }

  async function orchestrate(team, runId, run, ip) {
    const mentionQueue = run.mentionQueue;
    // init de la file depuis team.pendingMentions (handles canoniques des derniers messages
    // humains reçus hors run ; comparaison insensible à la casse §2.3)
    if (Array.isArray(team.pendingMentions) && team.pendingMentions.length) {
      const handles = teamHandles(team);
      for (const h of team.pendingMentions) {
        const i = handleIndex(handles, h);
        if (i >= 0 && !mentionQueue.includes(i)) mentionQueue.push(i);
      }
      team.pendingMentions = [];
      team.updatedAt = new Date().toISOString();
      persistTeam(team);
    }
    let rr = 0; // index round-robin (membre suivant)
    if (!run.spoken) run.spoken = new Set(); // §39 — membres ayant déjà parlé pendant ce run (anti ping multiple)
    let consecutiveErrors = 0; // §T2 — erreurs consécutives des membres (tous en erreur → run en error)
    // la condition de boucle RELIT team.maxRounds à chaque itération : un PATCH /api/teams/:id
    // pendant le run s'applique au tour suivant (§2.7)
    for (let turn = 0; turn < team.maxRounds; turn++) {
      if (run.stopRequested) return 'stopped';
      const i = mentionQueue.length ? mentionQueue.shift() : (rr++ % team.members.length);
      run.spoken.add(i); // ce membre a pris la parole
      const member = team.members[i];
      const label = memberLabel(member);
      // T3 — dossier de travail courant du membre ; reprise de session possible seulement si
      // member.workdir est renseigné ET identique au dossier actuel (sinon : tour neuf)
      const workdir = memberWorkdir(team, member);
      let resume = member.kind === 'vibe' && Boolean(member.vibeSessionId) && member.workdir === workdir;
      if (member.kind === 'vibe' && !resume) {
        member.vibeSessionId = null; // workdir absent/changé ou pas de session → tour neuf
        member.lastSeen = 0;
      }
      let prompt = buildMemberPrompt(team, member, i, workdir, resume);
      run.lastEntryId = null; // remis à zéro à chaque appel (détection de reprise échouée)
      hub.broadcast(team.id, 'team-member-start', { runId, memberIndex: i, label, turn: turn + 1, maxRounds: team.maxRounds });
      let outcome;
      try {
        if (member.kind === 'vibe') {
          outcome = await runVibeMember(team, member, prompt, run, runId, i, { workdir, resume });
        } else {
          // membre Mistral : toujours un tour « neuf » (pas de session), AGENTS.md inclus
          outcome = { text: await runMistralMember(member, prompt), entryId: null, interrupted: false, partial: '' };
        }
      } catch (err) {
        // T3 — reprise échouée (--resume en erreur avant tout message assistant : run.lastEntryId
        // resté null) → UNE nouvelle tentative en tour neuf avant de compter une erreur
        if (resume && member.kind === 'vibe' && run.lastEntryId == null && !run.stopRequested) {
          member.vibeSessionId = null;
          member.lastSeen = 0;
          resume = false;
          prompt = buildMemberPrompt(team, member, i, workdir, false);
          run.lastEntryId = null;
          hub.broadcast(team.id, 'team-member-start', { runId, memberIndex: i, label, turn: turn + 1, maxRounds: team.maxRounds });
          try {
            outcome = await runVibeMember(team, member, prompt, run, runId, i, { workdir, resume: false });
          } catch (err2) {
            outcome = { error: err2 };
          }
        } else {
          outcome = { error: err };
        }
      }
      // §2.1 — erreur d'un membre : PAS de throw, une entrée error:true est ajoutée, diffusée,
      // et le run continue au tour suivant
      if (outcome.error) {
        consecutiveErrors++;
        const msg = String((outcome.error && outcome.error.message) || outcome.error).slice(0, 200);
        const entry = {
          ts: new Date().toISOString(),
          memberIndex: i,
          label,
          text: `[${label} : erreur — ${msg}]`,
          runId,
          error: true,
        };
        team.transcript.push(entry);
        team.updatedAt = new Date().toISOString();
        member.lastSeen = team.transcript.length; // §2.5 — même en erreur
        member.workdir = workdir; // T3 — dossier utilisé pour ce tour (persisté)
        persistTeam(team);
        hub.broadcast(team.id, 'team-entry', entry);
        hub.broadcast(team.id, 'team-member-end', { runId, memberIndex: i, label, ok: false, interrupted: false });
        auditCall(ctx, ip, 'team.entry', `${team.id}/${runId}#${i}`, `error:${msg.length}`);
        // tous les membres ont échoué consécutivement → le run se termine en error
        if (consecutiveErrors >= team.members.length) return 'error';
        continue;
      }
      consecutiveErrors = 0;
      const interrupted = Boolean(outcome.interrupted);
      hub.broadcast(team.id, 'team-member-end', { runId, memberIndex: i, label, ok: true, interrupted });
      if (run.stopRequested) return 'stopped';
      const maxTurns = Number.isInteger(team.memberMaxTurns) && team.memberMaxTurns >= 1
        ? team.memberMaxTurns
        : DEFAULT_MEMBER_MAX_TURNS;
      let entry;
      let done = false;
      if (interrupted) {
        // §2.2 — tour interrompu : texte de remplacement fixe, champs interrupted + partial ;
        // AUCUN handoff ni [TERMINÉ] n'est lu dans un tour interrompu
        entry = {
          ts: new Date().toISOString(),
          memberIndex: i,
          label,
          text: `[${label} a été interrompu avant de conclure (limite de ${maxTurns} étapes atteinte ou run arrêté)]`,
          runId,
          ...(outcome.entryId ? { entryId: outcome.entryId } : {}),
          interrupted: true,
          ...(outcome.partial ? { partial: outcome.partial } : {}),
        };
      } else {
        // §2.3 — seules les deux dernières lignes non vides de la réponse finale sont lues
        const { handoff, handoffHandles, done: d } = parseMemberReply(outcome.text, team.members, i);
        done = d;
        queueHandoff(run, handoff); // la file de parole n'est alimentée QUE par le handoff
        // §39 + §2.1 — l'entrée finale porte runId + entryId (l'UI remplace la bulle live
        // streamée via team-member-entry par le rendu final) ; mentions vaut exactement handoff
        entry = {
          ts: new Date().toISOString(),
          memberIndex: i,
          label,
          text: outcome.text,
          runId,
          ...(outcome.entryId ? { entryId: outcome.entryId } : {}),
          // §2.1 — handoff posé explicitement ; mentions vaut exactement handoff (entrées d'agent)
          ...(handoffHandles.length ? { handoff: handoffHandles, mentions: handoffHandles } : {}),
        };
      }
      team.transcript.push(entry);
      team.updatedAt = new Date().toISOString();
      member.lastSeen = team.transcript.length; // §2.5 — après chaque tour, même interrompu
      member.workdir = workdir; // T3 — dossier utilisé pour ce tour (persisté)
      persistTeam(team); // persist à chaque étape
      hub.broadcast(team.id, 'team-entry', entry);
      auditCall(ctx, ip, 'team.entry', `${team.id}/${runId}#${i}`, `len:${entry.text.length}`);
      // §2.3 — [TERMINÉ] en dernière ligne → done, MAIS si un membre a reçu la parole
      // (handoff), il parle au prochain tour : on ne s'arrête pas tant que la file est non vide
      if (done && !mentionQueue.length) return 'done';
    }
    return 'done'; // maxRounds atteint
  }

  function startTeamRun(team, ip) {
    const runId = randomUUID();
    const run = { stopRequested: false, child: null, mentionQueue: [], spoken: new Set(), lastEntryId: null }; // §15.2 + §39
    runs.set(runId, run);
    // projet lié : refresh du contexte (AGENTS.md) depuis le disque avant l'orchestration
    if (team.projectId && RE_ID.test(team.projectId)) {
      try {
        team.projectContext = fs.readFileSync(path.join(config.homeDir, 'projects', team.projectId, 'AGENTS.md'), 'utf8');
      } catch { /* projet supprimé : on garde le snapshot en mémoire */ }
    }
    team.status = 'running';
    team.activeRunId = runId;
    team.updatedAt = new Date().toISOString();
    persistTeam(team);
    hub.broadcast(team.id, 'status', { runId, state: 'running' });
    auditCall(ctx, ip, 'team.run', `${team.id}/${runId}`, 'started');
    void (async () => {
      let state = 'done';
      try {
        state = await orchestrate(team, runId, run, ip);
        if (run.stopRequested) state = 'stopped';
      } catch (err) {
        if (run.stopRequested) state = 'stopped';
        else {
          state = 'error';
          logger.error('team run erreur', team.id, runId, String((err && err.message) || err).slice(0, 200));
          hub.broadcast(team.id, 'error', { runId, message: 'erreur pendant le run de l\'équipe' });
        }
      } finally {
        runs.delete(runId);
        team.activeRunId = null;
        team.status = state;
        team.updatedAt = new Date().toISOString();
        persistTeam(team);
        hub.broadcast(team.id, 'status', { runId, state });
        auditCall(ctx, ip, 'team.run.finish', `${team.id}/${runId}`, state);
      }
    })();
    return runId;
  }

  /* ================= Routes ================= */

  // GET /api/teams
  app.get('/api/teams', wrap(ctx, 'GET', '/api/teams', async (c) => {
    sendJson(c.res, 200, { teams: store.listTeams() });
  }));

  // POST /api/teams → 201 { team }
  app.post('/api/teams', wrap(ctx, 'POST', '/api/teams', async (c) => {
    const { res, body, ip } = c;
    const v = validateTeamPayload(ctx, body);
    const now = new Date().toISOString();
    // si la salle est liée à un projet : snapshot du AGENTS.md du projet (comme le chat du
    // projet auto) — startTeamRun le relit de toute façon depuis le disque à chaque run
    let projectContext = '';
    if (v.projectId) {
      try {
        projectContext = fs.readFileSync(path.join(config.homeDir, 'projects', v.projectId, 'AGENTS.md'), 'utf8');
      } catch { /* AGENTS.md absent ou illisible : pas de contexte projet */ }
    }
    const team = {
      id: randomUUID(),
      name: v.name,
      task: v.task,
      ...(v.deliverable ? { deliverable: v.deliverable } : {}),
      ...(v.projectId ? { projectId: v.projectId, projectName: v.projectName, projectContext } : {}),
      members: v.members,
      maxRounds: v.maxRounds,
      ...(v.memberMaxTurns !== undefined ? { memberMaxTurns: v.memberMaxTurns } : {}), // §2.1 — défaut non écrit
      status: 'idle',
      transcript: [],
      pendingMentions: [], // §15.2 : handles @ des messages humains en attente (init de la file au prochain run)
      activeRunId: null,
      createdAt: now,
      updatedAt: now,
    };
    store.saveTeam(team); // création : insert direct (persistTeam ne servirait qu'aux mises à jour d'équipes existantes)
    auditCall(ctx, ip, 'team.create', team.id, `members:${team.members.length}`);
    sendJson(res, 201, { team });
  }));

  // GET /api/teams/:id
  app.get('/api/teams/:id', wrap(ctx, 'GET', '/api/teams/:id', async (c) => {
    const team = getTeamOrError(c.params, c.res);
    sendJson(c.res, 200, { team });
  }));

  // PATCH /api/teams/:id (§2.7) — corps { maxRounds?, memberMaxTurns? } (au moins un champ) →
  // 200 { team } ; 400 si invalide ; 404 si équipe inconnue. AUTORISÉ pendant un run : la boucle
  // d'orchestration relit team.maxRounds à chaque itération et --max-turns est relu à chaque
  // appel de membre → la nouvelle valeur s'applique au tour suivant.
  app.patch('/api/teams/:id', wrap(ctx, 'PATCH', '/api/teams/:id', async (c) => {
    const { res, params, body, ip } = c;
    const team = getTeamOrError(params, res);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const hasRounds = body.maxRounds !== undefined && body.maxRounds !== null;
    const hasTurns = body.memberMaxTurns !== undefined && body.memberMaxTurns !== null;
    if (!hasRounds && !hasTurns) {
      throw new HttpError(400, 'bad_request', 'au moins un champ requis (maxRounds, memberMaxTurns)');
    }
    if (hasRounds) {
      if (!Number.isInteger(body.maxRounds) || body.maxRounds < MIN_ROUNDS || body.maxRounds > MAX_ROUNDS) {
        throw new HttpError(400, 'bad_request', `maxRounds invalide (entier ${MIN_ROUNDS}..${MAX_ROUNDS})`);
      }
      team.maxRounds = body.maxRounds;
    }
    if (hasTurns) {
      if (!Number.isInteger(body.memberMaxTurns) || body.memberMaxTurns < 1 || body.memberMaxTurns > MAX_MEMBER_MAX_TURNS) {
        throw new HttpError(400, 'bad_request', `memberMaxTurns invalide (entier 1..${MAX_MEMBER_MAX_TURNS})`);
      }
      team.memberMaxTurns = body.memberMaxTurns;
    }
    team.updatedAt = new Date().toISOString();
    persistTeam(team);
    auditCall(ctx, ip, 'team.update', team.id, `maxRounds:${team.maxRounds} memberMaxTurns:${team.memberMaxTurns ?? DEFAULT_MEMBER_MAX_TURNS}`);
    sendJson(res, 200, { team });
  }));

  // DELETE /api/teams/:id — H5 : stopAndDeleteTeam marque la team supprimée (le run en cours ne
  // la ressuscite pas via ses persistTeam) + stoppe le run actif + supprime du store
  app.delete('/api/teams/:id', wrap(ctx, 'DELETE', '/api/teams/:id', async (c) => {
    const { res, params, ip } = c;
    const team = getTeamOrError(params, res);
    stopAndDeleteTeam(store, team);
    auditCall(ctx, ip, 'team.delete', team.id, 'ok');
    sendJson(res, 200, { ok: true });
  }));

  // POST /api/teams/:id/run → 202 { runId } (409 si déjà running)
  app.post('/api/teams/:id/run', wrap(ctx, 'POST', '/api/teams/:id/run', async (c) => {
    const { res, params, ip } = c;
    const team = getTeamOrError(params, res);
    if (hasActiveRun(team)) {
      auditCall(ctx, ip, 'team.run', team.id, 'conflict');
      throw new HttpError(409, 'conflict', 'un run est déjà actif sur cette équipe');
    }
    const runId = startTeamRun(team, ip);
    sendJson(res, 202, { runId });
  }));

  // POST /api/teams/:id/stop → { ok:true } (flag + SIGTERM)
  app.post('/api/teams/:id/stop', wrap(ctx, 'POST', '/api/teams/:id/stop', async (c) => {
    const { res, params, ip } = c;
    const team = getTeamOrError(params, res);
    if (!hasActiveRun(team)) {
      auditCall(ctx, ip, 'team.stop', team.id, 'no_active_run');
      throw new HttpError(409, 'conflict', 'aucun run actif sur cette équipe');
    }
    stopRun(team);
    auditCall(ctx, ip, 'team.stop', team.id, 'requested');
    sendJson(res, 200, { ok: true });
  }));

  // §39 — pièce jointe d'équipe : écrite dans le workdir de la salle (dossier projet si lié,
  // sinon homeDir), mêmes règles que les PJ de session (segments ^[A-Za-z0-9_.-]{1,80}$, profondeur
  // ≤ 4, realpath + préfixe, atomique 0600). Le tag « [pièce jointe: <rel>] » est ajouté au texte.
  const RE_ATTACH_SEG = /^[A-Za-z0-9_.-]{1,80}$/;
  const MAX_TEAM_ATTACH = 4;
  const MAX_TEAM_ATTACH_CONTENT = 400_000;

  function teamWorkdirRoot(team) {
    if (team.projectId && RE_ID.test(team.projectId)) {
      return path.join(config.homeDir, 'projects', team.projectId);
    }
    return config.homeDir;
  }

  function writeTeamAttachment(team, name, content) {
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'bad_request', 'attachments[].name requis');
    if (name.includes('\\') || name.includes('\0') || name.startsWith('/') || path.isAbsolute(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide (chemin relatif attendu)');
    }
    const segments = name.split('/');
    if (segments.length < 1 || segments.length > 4 || segments.some((s) => !RE_ATTACH_SEG.test(s))) {
      throw new HttpError(400, 'bad_request', 'name invalide (segments ^[A-Za-z0-9_.-]{1,80}$, profondeur <= 4)');
    }
    if (typeof content !== 'string' || !content.length) throw new HttpError(400, 'bad_request', 'attachments[].content requis (chaîne non vide)');
    if (content.length > MAX_TEAM_ATTACH_CONTENT) throw new HttpError(400, 'bad_request', `pièce jointe trop grande (> ${MAX_TEAM_ATTACH_CONTENT} car.)`);
    // M3 — vrai contrôle realpath (et plus un simple startsWith lexical) : realpathSync du
    // parent + realpathSync de la cible si elle existe, préfixe STRICT sur le realpath du
    // workdir de la salle — comme la route /api/sessions/:id/attachments de server.js.
    // Un symlink posé dans la salle vers l'extérieur est ainsi détecté et refusé.
    const rootReal = fs.realpathSync(teamWorkdirRoot(team));
    const underRoot = (real) => real === rootReal || real.startsWith(rootReal + path.sep);
    const target = path.join(rootReal, ...segments);
    fs.mkdirSync(path.dirname(target), { recursive: true }); // parents manquants (segments validés : jamais de « .. »)
    let parentReal;
    try {
      parentReal = fs.realpathSync(path.dirname(target));
    } catch {
      throw new HttpError(400, 'bad_request', 'répertoire parent illisible dans le workdir de la salle');
    }
    if (!underRoot(parentReal)) {
      throw new HttpError(400, 'bad_request', 'name hors du workdir de la salle (lien symbolique)');
    }
    let targetReal = null;
    try {
      targetReal = fs.realpathSync(target);
    } catch { /* cible inexistante : elle sera créée ci-dessous */ }
    if (targetReal && !underRoot(targetReal)) {
      throw new HttpError(400, 'bad_request', 'name hors du workdir de la salle (lien symbolique)');
    }
    // écriture atomique : tmp 0600 dans le parent résolu + rename, puis chmod 0600 sur la cible
    const tmp = path.join(parentReal, `.${segments[segments.length - 1]}.tmp-${randomUUID()}`);
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
    return segments.join('/'); // chemin relatif tel quel (segments déjà validés)
  }

  // POST /api/teams/:id/messages → body { text, attachments?: [{name, content}] } : ajoute une entrée
  // (maxBody rehaussé : 4 PJ × 400 000 car. + texte 20 000 car. peuvent dépasser le défaut 1 MiB)
  // « Vous » au transcript (diffusée en SSE comme les autres) puis relance l'équipe si aucun run
  // n'est actif — permet de piloter/réorienter une conversation d'équipe comme un chat, pas seulement
  // « Lancer/Stop ». Si un run est déjà actif, l'entrée est simplement lue par les membres à leur
  // prochain tour (le prompt du membre relit team.transcript à chaque tour, pas de redémarrage nécessaire).
  // §39 — attachments optionnel : fichiers écrits dans le workdir de la salle, taggés dans le texte.
  app.post('/api/teams/:id/messages', wrap(ctx, 'POST', '/api/teams/:id/messages', async (c) => {
    const { res, params, body, ip } = c;
    const team = getTeamOrError(params, res);
    const text = body && body.text;
    if (typeof text !== 'string' || !text.trim()) {
      throw new HttpError(400, 'bad_request', 'text requis (chaîne non vide)');
    }
    if (text.length > MAX_MESSAGE_LEN) {
      throw new HttpError(400, 'bad_request', `text trop long (> ${MAX_MESSAGE_LEN} car.)`);
    }
    // §39 — pièces jointes (max 4) : écrites AVANT l'entrée, taggées dans le texte
    let tags = [];
    if (body.attachments !== undefined) {
      if (!Array.isArray(body.attachments) || body.attachments.length > MAX_TEAM_ATTACH) {
        throw new HttpError(400, 'bad_request', `attachments: tableau de 1 à ${MAX_TEAM_ATTACH} pièce(s)`);
      }
      for (const a of body.attachments) {
        const rel = writeTeamAttachment(team, a && a.name, a && a.content);
        tags.push(`[pièce jointe: ${rel}]`);
        auditCall(ctx, ip, 'team.attachment', team.id, rel); // nom + taille seulement
      }
    }
    let trimmed = text.trim();
    if (tags.length) trimmed = trimmed + '\n' + tags.join(' ');
    // message humain : comportement inchangé, TOUS les @handle comptent (§2.3) — stockés en
    // handles canoniques (insensible à la casse côté parsing §2.4)
    const mentions = scanMentionHandles(team, trimmed);
    const entry = { ts: new Date().toISOString(), memberIndex: -1, label: 'Vous', text: trimmed, ...(mentions.length ? { mentions } : {}) };
    // §15.2 : les mentions du message humain alimentent la file de parole — directement dans
    // la file du run actif s'il y en a un, sinon dans team.pendingMentions (persisté) qui
    // initialisera la file au prochain run (drainée + vidée au début d'orchestrate).
    const mentionIdxs = scanMentionIndexes(team, trimmed);
    if (hasActiveRun(team)) {
      const run = runs.get(team.activeRunId);
      if (run) {
        for (const mi of mentionIdxs) {
          if (!run.mentionQueue.includes(mi)) run.mentionQueue.push(mi);
          // §39 — un message HUMAIN explicite re-donne la parole même si le membre a déjà parlé
          if (run.spoken) run.spoken.delete(mi);
        }
      }
    } else if (mentions.length) {
      const pm = Array.isArray(team.pendingMentions) ? team.pendingMentions : [];
      for (const h of mentions) if (!pm.includes(h)) pm.push(h);
      team.pendingMentions = pm;
    }
    team.transcript.push(entry);
    team.updatedAt = new Date().toISOString();
    persistTeam(team);
    hub.broadcast(team.id, 'team-entry', entry);
    auditCall(ctx, ip, 'team.message', team.id, `len:${entry.text.length}`); // jamais de contenu
    let runId = null;
    if (!hasActiveRun(team)) runId = startTeamRun(team, ip);
    sendJson(res, 202, { ok: true, started: Boolean(runId), runId });
  }), { maxBody: 4 * 1024 * 1024 }); // 4 PJ × 400 000 car. + texte 20 000 car. peuvent dépasser 1 MiB

  // GET /api/teams/:id/stream → SSE hello/team-entry/team-member-start/team-member-end/team-member-entry/status + heartbeat
  app.get('/api/teams/:id/stream', wrap(ctx, 'GET', '/api/teams/:id/stream', async (c) => {
    const { res, params } = c;
    const team = getTeamOrError(params, res);
    hub.add(team.id, res); // prend la réponse en charge
  }));
}

export const __test = {
  RE_TEAM_NAME,
  validateTeamPayload,
  memberLabel,
  teamHandles,
  handleIndex,
  scanHandles,
  scanMentionIndexes,
  scanMentionHandles,
  queueHandoff,
  // réexportés depuis le module pur T1 (team-turn.js) pour les tests
  createReplyTracker,
  parseMemberReply,
  memberHandles,
  transcriptWindow,
  buildFreshPrompt,
  buildResumePrompt,
  DEFAULT_MEMBER_MAX_TURNS,
  MAX_MEMBER_MAX_TURNS,
  TRANSCRIPT_WINDOW_CHARS,
  ENTRY_WINDOW_CHARS,
};
