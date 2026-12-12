/**
 * src/features/teams.js — Bloc « features » de VibeCodeWeb (addendum v3 §12.5).
 *
 * Équipes multi-agents (remplace bots.js supprimé) persistées dans data/teams.json
 * via ctx.store (listTeams/getTeam/saveTeam/deleteTeam) :
 *   - GET    /api/teams           → { teams:[Team] }
 *   - POST   /api/teams           → body { name, task, members:[…], maxRounds?, deliverable?, projectId? }
 *                                   (projectId optionnel : salle liée à un projet ; défaut = hors projet) → 201 { team }
 *   - GET    /api/teams/:id       → { team }
 *   - DELETE /api/teams/:id       → { ok:true } (stoppe un run actif)
 *   - POST   /api/teams/:id/run   → 202 { runId } (409 si déjà running)
 *   - POST   /api/teams/:id/stop  → { ok:true } (flag + SIGTERM du process courant)
 *   - GET    /api/teams/:id/stream → SSE : hello {teamId},
 *                                   team-entry {ts,memberIndex,label,text,mentions?:string[]},
 *                                   team-member-start {runId,memberIndex,label} (juste avant l'appel),
 *                                   team-member-end   {runId,memberIndex,label,ok} (juste après, même en cas d'erreur),
 *                                   team-member-entry {runId,memberIndex,label,entry} (addendum v7 §16.3 :
 *                                     chaque entrée NDJSON parsée du membre, diffusée en live pour la
 *                                     « réflexion en continu » côté frontend),
 *                                   status {runId,state:"running"|"done"|"stopped"|"error"} + heartbeat 25 s
 *
 * Team = { id, name, task, members:[{kind:'vibe',agent,model?,approvalPolicy?,vibeSessionId?}
 *                               | {kind:'mistral',agentId,name}],
 *           maxRounds, status:'idle'|'running'|'done'|'stopped'|'error',
 *           transcript:[{ts,memberIndex,label,text,mentions?:string[]}],
 *           pendingMentions?: string[],   // handles @ des derniers messages humains (init de la file au prochain run)
 *           activeRunId, createdAt, updatedAt }
 *
 * Orchestration (addendum v6 §15.2 — conversation vivante) : boucle de tours, chaque parole d'un
 *   membre = 1 tour, maxRounds = nb max de tours AU TOTAL. File mentionQueue (memberIndex) :
 *   si non vide → le premier membre de la file parle ; sinon round-robin (membre suivant).
 *   Après chaque entrée ajoutée au transcript (agent ou humain via POST /:id/messages), on scanne
 *   son texte (@handle, regex /@([A-Za-z0-9_-]{1,64})/g) et on pousse les memberIndex correspondants
 *   dans la file (dedup, ordre d'apparition). POST /:id/messages stocke aussi les handles dans
 *   team.pendingMentions (persisté) pour initialiser la file au prochain run.
 *   Chaque membre reçoit :
 *   prompt = "Tâche commune : <task>\n\nTranscript :\n<label: texte…>\n\nMembres du projet :
 *             @neo (neo), … Pour adresser la parole à un membre, écris @handle dans ta réponse…\n\n
 *             Tu es <label>, membre de l'équipe. Contribue à la tâche. Si la tâche est terminée,
 *             termine ta réponse par [TERMINÉ]."
 *   + addendum v7 §16.3 : le contenu de <repo>/skills/vcw-team-collab/SKILL.md (lu à chaque run,
 *   tronqué à 10 000 car.) est injecté dans buildPrompt (section « Collaboration d'équipe »).
 *   - membre vibe    → spawn `vibe --workdir <homeDir>/agents/<a> --agent <a> [-p prompt]
 *                       [--resume sid] --output streaming --max-turns 5
 *                       --approval-policy <p> [--model m]`
 *                     (vibeSessionId du membre persisté dans team.members[i])
 *                     — addendum v4 §13.3 : workdir du membre = <homeDir>/agents/<agent>
 *                     (créé auto, realpath) pour un contexte isolé par profil d'agent.
 *   - membre mistral → POST {base}/v1/agents/completions non-stream {agent_id, messages:[{role:'system',content:prompt}]}
 * La réponse (dernier message assistant) est ajoutée au transcript, diffusée en SSE team-entry,
 * et la team est persistée à chaque étape. [TERMINÉ] dans une réponse ou maxRounds atteint → done.
 *
 * Sécurité : validations (name ^[A-Za-z0-9_ .-]{1,80}$, task ≤ 4000 car., 1..8 membres,
 * maxRounds 1..20 défaut 6, agent vibe existant dans ~/.vibe/agents, agentId mistral ^ag_…$),
 * auth/CSRF via le kit (wrap), audit de chaque mutation, spawn args tableau uniquement.
 * Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §12.5.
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

/* ================= Constantes ================= */

const RE_TEAM_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u; // lettres accentuées acceptées (noms en français)
const MAX_TASK_LEN = 4000;
const MAX_DELIVERABLE_LEN = 2000;
const MAX_MESSAGE_LEN = 20000; // §12.5bis — message humain ajouté au transcript (POST /messages)
const MAX_MEMBERS = 8;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 20;
const DEFAULT_MAX_ROUNDS = 6;
const MEMBER_MAX_TURNS = 5; // §12.5 — --max-turns 5 par membre
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const KILL_GRACE_MS = 5000;
const STDERR_MAX = 64 * 1024;
const TERM_MARKER = '[TERMINÉ]';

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
    ...(deliverable ? { deliverable } : {}),
    ...(projectId ? { projectId, projectName } : {}),
  };
}

function memberLabel(member) {
  return member.kind === 'mistral' ? member.name || member.agentId : member.agent;
}

/* ================= Mentions @handle (addendum v6 §15.2) ================= */

const RE_MENTION = /@([A-Za-z0-9_-]{1,64})/g;

// handle d'un membre : vibe → member.agent ; mistral → member.name || member.agentId
function memberHandle(member) {
  return member.kind === 'vibe' ? member.agent : (member.name || member.agentId);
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

// memberIndex des membres dont le handle apparaît dans le texte (dedup, ordre d'apparition)
function scanMentionIndexes(team, text) {
  const out = [];
  for (const h of scanHandles(text)) {
    const i = team.members.findIndex((mem) => memberHandle(mem) === h);
    if (i >= 0 && !out.includes(i)) out.push(i);
  }
  return out;
}

// §39 — pousse dans la file de parole les membres mentionnés par une RÉPONSE d'agent,
// en excluant ceux qui ont déjà parlé pendant ce run (anti ping multiple : un membre ne répond
// qu'une fois par run à une mention d'agent ; les messages humains bypassent via la route /messages)
function queueMentions(run, team, text) {
  const q = run.mentionQueue;
  for (const mi of scanMentionIndexes(team, text)) {
    if (!q.includes(mi) && !(run.spoken && run.spoken.has(mi))) q.push(mi);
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

function entryText(entry) {
  if (!entry) return '';
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.content === 'string') return entry.content;
  if (Array.isArray(entry.content)) {
    return entry.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
  }
  return '';
}

// Pour le log : le prompt n'est jamais loggé, seule sa longueur (§1)
function elidePrompt(args) {
  return args.map((a, i) => (args[i - 1] === '-p' ? `<texte:${a.length} car.>` : a));
}

/* ---------- Prompt commun §12.5 ---------- */
function formatTranscript(team) {
  if (!team.transcript || !team.transcript.length) return '(vide)';
  return team.transcript.map((e) => `${e.label}: ${e.text}`).join('\n');
}

/* ---------- Skill embarquée vcw-team-collab (addendum v7 §16.3) ----------
 * <repo>/skills/vcw-team-collab/SKILL.md (chemin relatif à ce module : src/features/ → racine).
 * Lu à CHAQUE appel de buildPrompt (pas de cache) : le fichier peut être édité à chaud.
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

export function buildPrompt(team, label, roster) {
  // contexte du projet (AGENTS.md du dossier projet) injecté en tête de prompt
  const ctxBlock = typeof team.projectContext === 'string' && team.projectContext.trim()
    ? `Contexte du projet « ${team.projectName || 'projet'} » (AGENTS.md) :\n${team.projectContext}\n\n`
    : '';
  // addendum v7 §16.3 : skill embarquée de collaboration d'équipe (toujours injectée,
  // même sans skill cochée côté profil)
  const skillRaw = readTeamCollabSkill().trim();
  const skillBlock = skillRaw
    ? `\n## Collaboration d'équipe (skill vcw-team-collab)\n\n${skillRaw}\n`
    : '';
  // addendum v6 §15.2 : liste des handles des membres pour le mécanisme de mentions @handle
  const membersLine = (team.members || [])
    .map((m) => `@${memberHandle(m)} (${memberLabel(m)})`)
    .join(', ');
  // roster : chaque membre connaît les autres (handle + rôle/descrip­tion du profil)
  const rosterBlock = typeof roster === 'string' && roster.trim()
    ? `\n## Membres du groupe — tu les connais tous\n${roster}\n` +
      `Pour adresser la parole à un membre (ex: @neo), écris @handle dans ta réponse ; il répondra juste après.\n\n`
    : `Membres du projet : ${membersLine}. Pour adresser la parole à un membre, écris @handle dans ta réponse ; ce membre répondra juste après.\n\n`;
  return (
    ctxBlock +
    skillBlock +
    `Objectif du projet : ${team.task}\n` +
    (team.deliverable ? `Livrable attendu : ${team.deliverable}\n` : '') +
    `\nTranscript :\n${formatTranscript(team)}\n\n` +
    rosterBlock +
    `Tu es ${label}, membre du projet. Contribue à l'objectif. ` +
    `Si le projet est terminé, termine ta réponse par [TERMINÉ].`
  );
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

  /* ---------- Membre vibe : spawn CLI ---------- */
  function runVibeMember(team, member, prompt, run, runId, memberIndex) {
    return new Promise((resolve, reject) => {
      const outDir = path.join(config.runsDir, `team-${team.id}-${runId}-m${memberIndex}`);
      try {
        fs.mkdirSync(outDir, { recursive: true });
      } catch { /* ignore */ }
      // addendum v4 §13.3 — workdir du membre = <homeDir>/agents/<agent> (créé + realpath,
      // homeDir est dans allowedDirs donc le chemin reste autorisé ; member.agent est
      // déjà validé ^[A-Za-z0-9_-]{1,64}$ par validateTeamPayload → pas de traversée)
      const memberWorkdirRaw = path.join(config.homeDir, 'agents', member.agent);
      try {
        fs.mkdirSync(memberWorkdirRaw, { recursive: true });
      } catch { /* ignore */ }
      let memberWorkdir = memberWorkdirRaw;
      try {
        memberWorkdir = fs.realpathSync(memberWorkdirRaw);
      } catch { /* ignore */ }
      const args = [
        '--workdir', memberWorkdir,
        '--agent', member.agent,
        '-p', prompt,
        '--output', 'streaming',
        '--max-turns', String(MEMBER_MAX_TURNS),
        '--approval-policy', member.approvalPolicy || config.defaultApproval,
      ];
      if (member.model && !member.vibeSessionId) args.push('--model', member.model);
      if (member.vibeSessionId) args.push('--resume', member.vibeSessionId);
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
      let lastAssistant = '';
      let lastAssistantId = null; // §39 — id de la dernière entrée assistant (anti-doublon live/final côté UI)
      let lastSessionId = member.vibeSessionId || null;

      const handleLine = (line) => {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          return;
        }
        // addendum v7 §16.3 — réflexion en continu : chaque entrée NDJSON parsée du membre
        // est diffusée en live (en PLUS du lastAssistant conservé ci-dessous)
        if (entry && typeof entry === 'object') {
          hub.broadcast(team.id, 'team-member-entry', {
            runId,
            memberIndex,
            label: memberLabel(member),
            entry,
          });
        }
        if (entry && entry.sessionId) lastSessionId = String(entry.sessionId);
        if (entry && entry.type === 'message' && entry.role === 'assistant') {
          const t = entryText(entry);
          if (t) lastAssistant = t; // dernier message assistant
          if (entry.id != null) lastAssistantId = String(entry.id); // §39
        }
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
        run.lastEntryId = lastAssistantId; // §39 — repris par orchestrate pour l'entrée finale
        if (run.stopRequested) {
          resolve(lastAssistant); // stop : on garde la réponse partielle
          return;
        }
        if (code !== 0 && code !== 3) {
          reject(new Error(`vibe (membre ${member.agent}) exit ${code}: ${stderrBuf.slice(0, 200)}`));
          return;
        }
        if (lastSessionId) member.vibeSessionId = lastSessionId; // persisté dans la team
        resolve(lastAssistant);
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

  /* ---------- Boucle d'orchestration §12.5 + §15.2 (mentions, tours) ----------
   * Chaque parole d'un membre = 1 tour ; maxRounds = nb max de tours AU TOTAL.
   * File mentionQueue (memberIndex, sur l'objet run) : si non vide, le premier membre de la
   * file prend la parole ; sinon round-robin (membre suivant). Après chaque entrée ajoutée au
   * transcript, on scanne ses @handle et on pousse les memberIndex dans la file (dedup, ordre
   * d'apparition). team.pendingMentions (handles des messages humains, persisté) initialise
   * la file au démarrage du run. */
  // Roster du groupe : @handle — description du profil de chaque membre vibe
  function buildRoster(team) {
    return (team.members || []).map((m) => {
      const handle = memberHandle(m);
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
      return `- @${handle} — ${desc || memberLabel(m)}`;
    }).join('\n');
  }

  async function orchestrate(team, runId, run, ip) {
    const mentionQueue = run.mentionQueue;
    const roster = buildRoster(team);
    // init de la file depuis team.pendingMentions (messages humains reçus hors run)
    if (Array.isArray(team.pendingMentions) && team.pendingMentions.length) {
      for (const h of team.pendingMentions) {
        const i = team.members.findIndex((mem) => memberHandle(mem) === h);
        if (i >= 0 && !mentionQueue.includes(i)) mentionQueue.push(i);
      }
      team.pendingMentions = [];
      team.updatedAt = new Date().toISOString();
      persistTeam(team);
    }
    let rr = 0; // index round-robin (membre suivant)
    if (!run.spoken) run.spoken = new Set(); // §39 — membres ayant déjà parlé pendant ce run (anti ping multiple)
    for (let turn = 0; turn < team.maxRounds; turn++) {
      if (run.stopRequested) return 'stopped';
      const i = mentionQueue.length ? mentionQueue.shift() : (rr++ % team.members.length);
      run.spoken.add(i); // ce membre a pris la parole
      const member = team.members[i];
      const label = memberLabel(member);
      const prompt = buildPrompt(team, label, roster);
      hub.broadcast(team.id, 'team-member-start', { runId, memberIndex: i, label, turn: turn + 1, maxRounds: team.maxRounds });
      let text;
      let ok = true;
      try {
        if (member.kind === 'vibe') {
          text = await runVibeMember(team, member, prompt, run, runId, i);
        } else {
          text = await runMistralMember(member, prompt);
        }
      } catch (err) {
        ok = false;
        hub.broadcast(team.id, 'team-member-end', { runId, memberIndex: i, label, ok }); // émis même en cas d'erreur
        throw err;
      }
      hub.broadcast(team.id, 'team-member-end', { runId, memberIndex: i, label, ok });
      if (run.stopRequested) return 'stopped';
      const mentions = scanHandles(text); // handles trouvés dans la réponse → champ mentions
      // §39 — l'entrée finale porte runId + entryId : l'UI remplace ainsi la bulle live (streamée
      // via team-member-entry) par le rendu final, au lieu d'afficher la réponse deux fois
      const entry = {
        ts: new Date().toISOString(),
        memberIndex: i,
        label,
        text,
        runId,
        ...(run.lastEntryId ? { entryId: run.lastEntryId } : {}),
        ...(mentions.length ? { mentions } : {}),
      };
      team.transcript.push(entry);
      team.updatedAt = new Date().toISOString();
      persistTeam(team); // persist à chaque étape
      hub.broadcast(team.id, 'team-entry', entry);
      // la réponse mentionne peut-être un membre → il parlera en priorité au prochain tour
      queueMentions(run, team, text);
      auditCall(ctx, ip, 'team.entry', `${team.id}/${runId}#${i}`, `len:${text.length}`);
      // [TERMINÉ] → done, MAIS si la réponse mentionne un membre (@handle), celui-ci a
      // la parole au prochain tour : on ne s'arrête pas tant que la file de mentions est non vide
      if (text.includes(TERM_MARKER) && !mentionQueue.length) return 'done';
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
  // prochain tour (buildPrompt relit team.transcript à chaque appel, pas de redémarrage nécessaire).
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
    const mentions = scanHandles(trimmed); // handles @ trouvés dans le message humain (§15.2)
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
  buildPrompt,
  formatTranscript,
  memberLabel,
  memberHandle,
  scanHandles,
  scanMentionIndexes,
  queueMentions,
  entryText,
};
