/**
 * src/features/profiles.js — Profils d'agents façon Hermes (auto-chargée par le chargeur).
 *
 * Un profil = une home dir dédiée : <homeDir>/profiles/<nom>/  (~/.vibecodeweb/profiles/<nom>/)
 *   profile.toml   métadonnées (display_name, description, kind, model, approval_policy,
 *                  mistral_agent_id, skills[], tools[]) — source de vérité éditable
 *   SOUL.md        personnalité → synchronisée vers ~/.vibe/prompts/<nom>.md (system_prompt_id)
 *   memory/        MEMORY.md + USER.md → copiés dans context/AGENTS.md (lu par vibe à chaque session)
 *   skills/        skills.txt = manifeste des skills actifs (les skills vivent dans ~/.vibe/skills)
 *   context/       workdir de l'agent (home de travail) + AGENTS.md généré
 *
 * Synchro vibe (kind vibe|dual) à chaque sauvegarde :
 *   ~/.vibe/agents/<nom>.toml   (agent_type, display_name, system_prompt_id=<nom>, active_model,
 *                                enabled_skills, enabled_tools)
 *   ~/.vibe/prompts/<nom>.md    = SOUL.md (system prompt custom : REMPLACE le prompt harness)
 *
 * Routes (toutes wrappées auth+CSRF+audit via le kit mcp.js) :
 *   GET    /api/profiles                 → { profiles:[…] }
 *   POST   /api/profiles                 → body {name, displayName?, …} → 201 { profile }
 *   GET    /api/profiles/:name           → { profile } (détail complet)
 *   PUT    /api/profiles/:name           → body partiel → 200 { profile } (resynchro vibe)
 *   DELETE /api/profiles/:name           → body {removeVibeAgent?} → { ok:true }
 *   POST   /api/profiles/:name/chat      → 201 { session } (session liée au profil)
 *   GET    /api/profiles/:name/export    → JSON du profil (manifeste exportable)
 *   POST   /api/profiles/import          → body { profile:{…} } → 201 { profile }
 *   GET    /api/skills                   → { skills:[{name,description,path,scope}] } (~/.vibe/skills, ~/.agents/skills)
 *   PUT    /api/profiles/:name/avatar    → body {dataUrl} (png/jpeg/webp/gif base64, <= 180 000 car.) → { profile }
 *   GET    /api/profiles/:name/avatar    → octets de l'image (Content-Type validé) ; 404 si aucun
 *   DELETE /api/profiles/:name/avatar    → { profile }
 *
 * Apparence (v8 §46) : profile.toml gagne `color` (#rrggbb, couleur de l'agent dans l'UI) ; l'avatar
 * est stocké en TEXTE (avatar.txt = data URL) pour traverser tel quel la sauvegarde/restauration
 * (backup.js lit les fichiers de profil en utf8). Le profil JSON expose hasAvatar + avatarRev (mtime).
 *
 * Sécurité : name ^[A-Za-z0-9_-]{1,64}$ (RE_ID), realpath + contrôle de préfixe, écritures
 * atomiques tmp+rename mode 0600, aucune exécution de shell string, secrets jamais loggés.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  HttpError,
  RE_ID,
  wrap,
  auditCall,
  sendJson,
  parseToml,
  vibeHome,
} from './mcp.js';

const RE_SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RE_MISTRAL_AGENT_ID = /^ag_[A-Za-z0-9_-]+$/;
const KINDS = ['vibe', 'mistral', 'dual'];
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const MAX = { displayName: 120, description: 500, model: 100, soul: 20000, memory: 20000, user: 8000, skills: 50, tools: 100 };

/* ================= chemins sûrs ================= */

function profilesRoot(ctx) {
  const root = path.join(ctx.config.homeDir, 'profiles');
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync(root);
}

function profileDir(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const root = profilesRoot(ctx);
  const dir = path.join(root, name);
  if (!fs.existsSync(dir)) return null;
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new HttpError(403, 'forbidden', 'chemin de profil hors de la racine autorisée');
  }
  return real;
}

function vibeDirs(ctx) {
  const home = vibeHome();
  return {
    agents: path.join(home, '.vibe', 'agents'),
    prompts: path.join(home, '.vibe', 'prompts'),
    skills: [path.join(home, '.vibe', 'skills'), path.join(home, '.agents', 'skills')],
  };
}

async function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${randomUUID()}`;
  await fsp.writeFile(tmp, content, { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, file);
}

/* ================= (dé)sérialisation TOML maison ================= */

function tomlStr(s) {
  return JSON.stringify(String(s)); // chaînes basiques TOML compatibles JSON
}

function toToml(fields) {
  const lines = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) lines.push(`${k} = [${v.map(tomlStr).join(', ')}]`);
    else if (typeof v === 'number' || typeof v === 'boolean') lines.push(`${k} = ${v}`);
    else lines.push(`${k} = ${tomlStr(v)}`);
  }
  return lines.join('\n') + '\n';
}

const PROFILE_KEYS = {
  display_name: 'displayName',
  description: 'description',
  kind: 'kind',
  model: 'model',
  approval_policy: 'approvalPolicy',
  mistral_agent_id: 'mistralAgentId',
  skills: 'skills',
  tools: 'tools',
  color: 'color',
};

/* ---------- apparence (§46) : couleur + avatar ---------- */
const RE_COLOR = /^#[0-9a-fA-F]{6}$/;
const AVATAR_FILE = 'avatar.txt';
const AVATAR_MAX = 180_000; // < MAX.fileContent de backup.js (200 000) → l'avatar est sauvegardé
const RE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;

/** Décode et valide une data URL d'avatar (type déclaré ET signature binaire). Pas de SVG. */
function decodeAvatar(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > AVATAR_MAX) return null;
  const m = RE_DATA_URL.exec(dataUrl);
  if (!m) return null;
  const mime = m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 12) return null;
  const sig = {
    'image/png': buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG',
    'image/jpeg': buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
    'image/gif': buf.toString('latin1', 0, 4) === 'GIF8',
    'image/webp': buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP',
  };
  return sig[mime] ? { mime, buf } : null;
}

function tomlToProfile(name, doc, dir) {
  const p = { name, path: dir };
  for (const [tk, jk] of Object.entries(PROFILE_KEYS)) {
    if (doc[tk] !== undefined) p[jk] = doc[tk];
  }
  p.kind = p.kind || 'vibe';
  if (typeof p.color !== 'string' || !RE_COLOR.test(p.color)) p.color = '';
  p.skills = Array.isArray(p.skills) ? p.skills.map(String) : [];
  p.tools = Array.isArray(p.tools) ? p.tools.map(String) : [];
  return p;
}

function profileToToml(p) {
  return toToml({
    display_name: p.displayName || '',
    description: p.description || '',
    kind: p.kind || 'vibe',
    model: p.model || '',
    approval_policy: p.approvalPolicy || '',
    mistral_agent_id: p.mistralAgentId || '',
    skills: p.skills || [],
    tools: p.tools || [],
    color: p.color || '',
  });
}

/* ================= lecture/écriture d'un profil ================= */

function readFileSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function readProfile(ctx, name) {
  const dir = profileDir(ctx, name);
  if (!dir) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
  const tomlRaw = readFileSafe(path.join(dir, 'profile.toml'));
  let doc = {};
  if (tomlRaw.trim()) {
    try { doc = parseToml(tomlRaw); } catch { doc = {}; } // profil lisible même si TOML cassé
  }
  const p = tomlToProfile(name, doc, dir);
  p.soul = readFileSafe(path.join(dir, 'SOUL.md'));
  p.memory = readFileSafe(path.join(dir, 'memory', 'MEMORY.md'));
  p.user = readFileSafe(path.join(dir, 'memory', 'USER.md'));
  p.sessions = readFileSafe(path.join(dir, 'memory', 'SESSIONS.md'));
  p.skillsManifest = readFileSafe(path.join(dir, 'skills', 'skills.txt')).split('\n').map((s) => s.trim()).filter(Boolean);
  const vd = vibeDirs(ctx);
  p.hasVibeAgent = fs.existsSync(path.join(vd.agents, `${name}.toml`));
  p.hasVibePrompt = fs.existsSync(path.join(vd.prompts, `${name}.md`));
  p.hasAvatar = false;
  p.avatarRev = 0;
  try {
    const st = fs.statSync(path.join(dir, AVATAR_FILE));
    if (st.isFile() && st.size > 0) { p.hasAvatar = true; p.avatarRev = Math.floor(st.mtimeMs); }
  } catch { /* pas d'avatar */ }
  return p;
}

function listProfiles(ctx) {
  const root = profilesRoot(ctx);
  let names = [];
  try { names = fs.readdirSync(root).filter((n) => RE_ID.test(n) && fs.statSync(path.join(root, n)).isDirectory()); }
  catch { return []; }
  return names.sort().map((n) => {
    try { return readProfile(ctx, n); } catch { return { name: n, path: path.join(root, n), kind: 'vibe', skills: [], tools: [] }; }
  });
}

/* ================= synchro vibe (TOML agent + prompt + AGENTS.md) ================= */

/** enabled_tools lus dans le TOML agent existant (~/.vibe/agents/<name>.toml) ; [] si absent/invalide. */
function existingAgentTools(vd, name) {
  try {
    const doc = parseToml(fs.readFileSync(path.join(vd.agents, `${name}.toml`), 'utf8'));
    return Array.isArray(doc.enabled_tools) ? doc.enabled_tools.map(String) : [];
  } catch {
    return [];
  }
}

/* v9.2 — installe les skills bundled du repo (répertoire skills/ à la racine) dans
 * ~/.vibe/skills si absentes (jamais d'écrasement, fichiers copiés sans symlinks en 0600).
 * Appelé une fois au boot : rend le skill « vcw-tools » (doc de tous les outils MCP vcw_*)
 * réellement disponible. */
function ensureBundledSkills(ctx) {
  try {
    const repoSkills = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');
    const destBase = vibeDirs(ctx).skills[0]; // ~/.vibe/skills (inscriptible)
    fs.mkdirSync(destBase, { recursive: true });
    for (const name of fs.readdirSync(repoSkills)) {
      const srcDir = path.join(repoSkills, name);
      if (!fs.statSync(srcDir).isDirectory() || !fs.existsSync(path.join(srcDir, 'SKILL.md'))) continue;
      const destDir = path.join(destBase, name);
      if (fs.existsSync(path.join(destDir, 'SKILL.md'))) continue; // jamais d'écrasement
      fs.mkdirSync(destDir, { recursive: true });
      for (const f of fs.readdirSync(srcDir)) {
        const s = path.join(srcDir, f);
        if (!fs.statSync(s).isFile()) continue;
        fs.copyFileSync(s, path.join(destDir, f));
        try { fs.chmodSync(path.join(destDir, f), 0o600); } catch { /* best-effort */ }
      }
    }
  } catch { /* best-effort : ne bloque jamais le boot */ }
}

function vibeAgentToml(p, extraTools = []) {
  // §39 — enabled_tools est une allowlist GLOB (fnmatch, cf. vibe core/utils/matching.py) :
  // on y ajoute toujours '*vcw_*' pour ne jamais bloquer les outils MCP natifs du serveur
  // « vibecodeweb-tools » (mémoire vcw_memory_write, kanban vcw_kanban_*, sessions, cron…)
  // et '*vcwx_*' (N1, F4) pour ne pas bloquer les outils PERSONNALISÉS, exposés sous
  // « vcwx_<name> » par le pont MCP depuis F4 (l'alias « vcw_<name> » continue de fonctionner).
  // v9 — on PRÉSERVE aussi les outils déjà présents dans le TOML agent existant (ex.
  // web_search / web_fetch ajoutés à la main dans ~/.vibe/agents/<name>.toml) :
  // la synchro du profil ne doit jamais rétrécir la liste d'outils de l'agent.
  const tools = [...new Set([...(p.tools || []), ...extraTools.filter((t) => typeof t === 'string' && t), '*vcw_*', '*vcwx_*'])].slice(0, 200);
  return (
    `# Agent généré par Skiron depuis le profil ~/.vibecodeweb/profiles/${p.name}/profile.toml\n` +
    `# Éditez le profil dans l'UI (vue Profils), pas ce fichier.\n` +
    toToml({
      agent_type: 'agent',
      display_name: p.displayName || p.name,
      description: p.description || '',
      system_prompt_id: p.name,
      active_model: p.model || '',
      enabled_skills: (Array.isArray(p.skills) && p.skills.length ? p.skills : ['vcw-tools']), // v9.2 — doc des outils vcw_* par défaut
      enabled_tools: tools,
    })
  );
}

function vibePromptMd(p) {
  const soul = (p.soul || '').trim();
  if (soul) return soul + '\n';
  return (
    `Tu es ${p.displayName || p.name}, un agent spécialisé hébergé dans Skiron.\n` +
    `Réponds en français, de façon concise et sourcée.\n\n` +
    `## Mémoire persistante (façon Hermes)\n` +
    `Ce profil a une mémoire sur disque : ~/.vibecodeweb/profiles/${p.name}/memory/.\n` +
    `- Ta mémoire (MEMORY.md + USER.md + SESSIONS.md) est injectée dans chaque session via AGENTS.md.\n` +
    `- Quand un échange contient une info importante (décision, config, préférence, procédure, URL),\n` +
    `  résume-la et ajoute-la toi-même avec l'outil MCP \`vcw_memory_write\` (params : profile="${p.name}", content="…", kind="memory"|"user"|"soul", kind optionnel = "memory").\n` +
    `- \`vcw_memory_read\` (params : profile="${p.name}", kind?) et \`vcw_soul_read\` (param profile) relisent la mémoire / la persona.\n` +
    `- \`vcw_sessions_search\` (param q) retrouve le plein texte des conversations passées.\n` +
    `- Self-improvement (façon Hermes) : quand tu établis une procédure réutilisable (debug,\n  déploiement, revue de code…), écris-la TOI-MÊME en skill avec \`vcw_skill_write\`\n  (params : name, description, content) dans ~/.vibe/skills/<name>/SKILL.md.\n` +
    `- Skiron indexe aussi automatiquement chaque session terminée dans memory/SESSIONS.md.\n`
  );
}

function contextAgentsMd(p) {
  return (
    `# Contexte du profil « ${p.displayName || p.name} » — généré par Skiron\n\n` +
    `## Outils MCP vcw_* disponibles dans chaque session (serveur « vcw-tools »)\n\n` +
    `- Mémoire : \`vcw_memory_write {profile, content, kind?}\` (écris toi-même les infos importantes ; kind = memory|user|soul, défaut memory),\n` +
    `  \`vcw_memory_read {profile, kind?}\`, \`vcw_soul_read {profile}\`, \`vcw_memory_search {q}\`, \`vcw_profile_memory {name}\`, \`vcw_profiles_list\`.\n` +
    `- Sessions : \`vcw_sessions_search {q}\`, \`vcw_sessions_read {sessionId}\`, \`vcw_sessions_fork {sessionId}\`.\n` +
    `- Kanban : \`vcw_kanban_list/next/add/claim/move/read\`. Skills : \`vcw_skills_list/read\`.\n` +
    `- Cron : \`vcw_cron_list\`. Délégation : \`vcw_delegate {task}\`.\n` +
    `- Détail : skill \`vcw-tools\` (voir ~/.vibe/skills/vcw-tools/SKILL.md).\n\n` +
    `## Mémoire de l'agent (MEMORY.md)\n\n${(p.memory || '').trim() || '(vide)'}\n\n` +
    `## Profil utilisateur (USER.md)\n\n${(p.user || '').trim() || '(vide)'}\n\n` +
    `## Sessions récentes (SESSIONS.md)\n\n${(p.sessions || '').trim() || '(vide)'}\n`
  );
}

async function syncVibe(ctx, p) {
  if (p.kind === 'mistral') return; // pas d'agent vibe local pour un pur profil mistral
  const vd = vibeDirs(ctx);
  fs.mkdirSync(vd.agents, { recursive: true });
  fs.mkdirSync(vd.prompts, { recursive: true });
  await writeAtomic(path.join(vd.agents, `${p.name}.toml`), vibeAgentToml(p, existingAgentTools(vd, p.name)));
  await writeAtomic(path.join(vd.prompts, `${p.name}.md`), vibePromptMd(p));
}

async function removeVibeSync(ctx, name) {
  const vd = vibeDirs(ctx);
  for (const f of [path.join(vd.agents, `${name}.toml`), path.join(vd.prompts, `${name}.md`)]) {
    try { await fsp.unlink(f); } catch { /* absent */ }
  }
}

async function writeProfile(ctx, p) {
  if (p.color === undefined) {
    let cur = '';
    try { if (profileDir(ctx, p.name)) cur = readProfile(ctx, p.name).color || ''; } catch { /* nouveau profil */ }
    p = { ...p, color: cur };
  }
  const root = profilesRoot(ctx);
  const dir = path.join(root, p.name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  await writeAtomic(path.join(dir, 'profile.toml'), profileToToml(p));
  await writeAtomic(path.join(dir, 'SOUL.md'), p.soul || '');
  await writeAtomic(path.join(dir, 'memory', 'MEMORY.md'), p.memory || '');
  await writeAtomic(path.join(dir, 'memory', 'USER.md'), p.user || '');
  await writeAtomic(path.join(dir, 'skills', 'skills.txt'), (p.skills || []).join('\n') + (p.skills && p.skills.length ? '\n' : ''));
  await writeAtomic(path.join(dir, 'context', 'AGENTS.md'), contextAgentsMd(p));
  await syncVibe(ctx, p);
  return readProfile(ctx, p.name);
}

/* ================= v9 §48.1 — régénération du contexte après édition mémoire =================
 * Utilisé par src/features/memory.js (PUT /api/profiles/:name/memory/:kind) : régénère
 * profiles/<name>/context/AGENTS.md depuis l'état courant du profil (mémoire à jour, injectée
 * par vibe à la prochaine session). Option withVibeSync:true (kind 'soul') → resynchronise aussi
 * le TOML agent + le prompt vibe (~/.vibe/prompts/<name>.md = SOUL.md). */
export async function refreshProfileContext(ctx, name, { withVibeSync = false } = {}) {
  const p = readProfile(ctx, name); // 404 si profil absent
  const dir = profileDir(ctx, name);
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  await writeAtomic(path.join(dir, 'context', 'AGENTS.md'), contextAgentsMd(p));
  if (withVibeSync) await syncVibe(ctx, p);
  return p;
}

/* ================= auto-sync profil ← agent (appelé par agents.js) ================= */

/** Vrai si le profil <name> existe (profiles/<name>/profile.toml présent). */
export function hasProfile(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) return false;
  let dir;
  try { dir = profileDir(ctx, name); } catch { return false; }
  return !!dir && fs.existsSync(path.join(dir, 'profile.toml'));
}

/** Contenu de profiles/<name>/SOUL.md ('' si profil absent ou champ invalide). */
export function readProfileSoul(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) return '';
  let dir;
  try { dir = profileDir(ctx, name); } catch { return ''; }
  if (!dir) return '';
  return readFileSafe(path.join(dir, 'SOUL.md'));
}

/**
 * Crée ou met à jour le profil <name> à partir des champs fournis par l'agent vibe.
 * fields = { displayName?, description?, model?, approvalPolicy?, skills?, tools?, soul? } (tous optionnels) :
 *  - profil absent → création (kind 'vibe', displayName = fields.displayName || name, + champs fournis)
 *    via la logique interne existante (writeProfile + syncVibe) ;
 *  - profil existant → seuls les champs fournis ( !== undefined ) sont remplacés (readProfile, merge,
 *    writeProfile) — writeProfile resynchronise déjà le TOML vibe + le prompt (~/.vibe/prompts/<name>.md) ;
 *  - soul n'est JAMAIS écrasé si fields.soul est undefined (SOUL.md existant conservé).
 * Retourne le profil résultant (readProfile).
 */
export async function ensureProfileFromAgent(ctx, name, fields = {}) {
  if (typeof name !== 'string' || !RE_ID.test(name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const f = fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {};
  if (f.soul !== undefined && (typeof f.soul !== 'string' || f.soul.length > MAX.soul)) {
    throw new HttpError(400, 'bad_request', `soul invalide (chaîne <= ${MAX.soul} car.)`);
  }
  if (!profileDir(ctx, name)) {
    // création
    return writeProfile(ctx, {
      name,
      displayName: typeof f.displayName === 'string' && f.displayName ? f.displayName : name,
      description: typeof f.description === 'string' ? f.description : '',
      kind: 'vibe',
      model: typeof f.model === 'string' ? f.model : '',
      approvalPolicy: typeof f.approvalPolicy === 'string' ? f.approvalPolicy : '',
      mistralAgentId: '',
      skills: Array.isArray(f.skills) ? f.skills.map(String) : [],
      tools: Array.isArray(f.tools) ? f.tools.map(String) : [],
      soul: typeof f.soul === 'string' ? f.soul : '',
      memory: '',
      user: '',
    });
  }
  // mise à jour partielle : merge sur le profil courant, champs fournis uniquement
  const current = readProfile(ctx, name);
  const pickStr = (v, cur, fallback) => (typeof v === 'string' ? v : (cur !== undefined && cur !== null ? cur : fallback));
  return writeProfile(ctx, {
    name,
    displayName: f.displayName !== undefined ? pickStr(f.displayName, current.displayName, name) : (current.displayName || name),
    description: f.description !== undefined ? pickStr(f.description, current.description, '') : (current.description || ''),
    kind: current.kind || 'vibe',
    model: f.model !== undefined ? pickStr(f.model, current.model, '') : (current.model || ''),
    approvalPolicy: f.approvalPolicy !== undefined ? pickStr(f.approvalPolicy, current.approvalPolicy, '') : (current.approvalPolicy || ''),
    mistralAgentId: current.mistralAgentId || '',
    skills: Array.isArray(f.skills) ? f.skills.map(String) : (current.skills || []),
    tools: Array.isArray(f.tools) ? f.tools.map(String) : (current.tools || []),
    soul: f.soul !== undefined ? f.soul : (current.soul || ''), // jamais écrasé si undefined
    memory: current.memory || '',
    user: current.user || '',
  });
}

/* ================= validation du payload ================= */

function validateProfilePayload(body, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  const out = {};
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !RE_ID.test(body.name)) {
      throw new HttpError(400, 'bad_request', 'name requis (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    out.name = body.name;
  }
  const strField = (key, max, label) => {
    if (body[key] === undefined) return;
    if (body[key] !== null && (typeof body[key] !== 'string' || body[key].length > max)) {
      throw new HttpError(400, 'bad_request', `${label} invalide (chaîne <= ${max} car.)`);
    }
    out[key] = body[key] === null ? '' : body[key].trim();
  };
  strField('displayName', MAX.displayName, 'displayName');
  strField('description', MAX.description, 'description');
  strField('model', MAX.model, 'model');
  strField('soul', MAX.soul, 'soul (SOUL.md)');
  strField('memory', MAX.memory, 'memory (MEMORY.md)');
  strField('user', MAX.user, 'user (USER.md)');
  if (body.color !== undefined) {
    if (body.color !== '' && body.color !== null && (typeof body.color !== 'string' || !RE_COLOR.test(body.color))) {
      throw new HttpError(400, 'bad_request', 'color invalide (attendu #rrggbb ou vide)');
    }
    out.color = body.color ? body.color.toLowerCase() : '';
  }
  if (body.kind !== undefined) {
    if (!KINDS.includes(body.kind)) throw new HttpError(400, 'bad_request', `kind invalide (${KINDS.join('|')})`);
    out.kind = body.kind;
  }
  if (body.approvalPolicy !== undefined) {
    if (body.approvalPolicy !== '' && !APPROVAL_POLICIES.includes(body.approvalPolicy)) {
      throw new HttpError(400, 'bad_request', `approvalPolicy invalide (${APPROVAL_POLICIES.join('|')})`);
    }
    out.approvalPolicy = body.approvalPolicy;
  }
  if (body.mistralAgentId !== undefined) {
    if (body.mistralAgentId !== '' && (typeof body.mistralAgentId !== 'string' || !RE_MISTRAL_AGENT_ID.test(body.mistralAgentId))) {
      throw new HttpError(400, 'bad_request', 'mistralAgentId invalide (attendu ^ag_[A-Za-z0-9_-]+$)');
    }
    out.mistralAgentId = body.mistralAgentId;
  }
  for (const [key, re, max, label] of [
    ['skills', RE_SKILL_NAME, MAX.skills, 'skills'],
    ['tools', /^[A-Za-z0-9_.-]{1,64}$/, MAX.tools, 'tools'],
  ]) {
    if (body[key] === undefined) continue;
    if (!Array.isArray(body[key]) || body[key].length > max || body[key].some((v) => typeof v !== 'string' || !re.test(v))) {
      throw new HttpError(400, 'bad_request', `${label} invalide (tableau <= ${max}, entrées ${re})`);
    }
    out[key] = body[key].map((s) => s.trim()).filter(Boolean);
  }
  return out;
}

/* ================= skills dispo (~/.vibe/skills, ~/.agents/skills) ================= */

function parseSkillFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { name: '', description: '' };
  const fm = m[1];
  const get = (k) => {
    const r = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm);
    return r ? r[1].trim().replace(/^["']|["']$/g, '') : '';
  };
  return { name: get('name'), description: get('description') };
}

function listSkills(ctx) {
  const vd = vibeDirs(ctx);
  const out = [];
  for (const [i, base] of vd.skills.entries()) {
    let subs = [];
    try { subs = fs.readdirSync(base).filter((n) => fs.statSync(path.join(base, n)).isDirectory()); } catch { continue; }
    for (const sub of subs.sort()) {
      const file = path.join(base, sub, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const fm = parseSkillFrontmatter(readFileSafe(file));
      out.push({
        name: fm.name || sub,
        description: fm.description,
        path: path.join(base, sub),
        scope: i === 0 ? '~/.vibe/skills' : '~/.agents/skills',
      });
    }
  }
  return out;
}

/* ================= création de session liée à un profil ================= */

function createSessionForProfile(ctx, p) {
  const { config, store } = ctx;
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(),
    title: p.displayName || p.name,
    workdir: config.homeDir,
    model: p.model || config.defaultModel,
    agent: '',
    approvalPolicy: p.approvalPolicy || config.defaultApproval,
    kind: 'vibe',
    mistralAgentId: null,
    profile: p.name,
    vibeSessionId: null,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
  };
  if (p.kind === 'mistral') {
    if (!p.mistralAgentId) {
      throw new HttpError(400, 'bad_request', 'profil mistral sans mistralAgentId : renseignez-le dans le profil');
    }
    session.kind = 'mistral';
    session.mistralAgentId = p.mistralAgentId;
    session.workdir = config.homeDir;
  } else {
    // workdir = home du profil : profiles/<nom>/context (créé auto)
    const ctxDir = path.join(profilesRoot(ctx), p.name, 'context');
    fs.mkdirSync(ctxDir, { recursive: true });
    session.workdir = fs.realpathSync(ctxDir);
    session.agent = p.name; // agent vibe généré par la synchro
  }
  store.insertSession(session);
  return session;
}

/* ================= mémoire auto des sessions (façon Hermes) =================
 * À chaque run terminé en "done" sur une session liée à un profil, on indexe la session dans
 * profiles/<nom>/memory/SESSIONS.md (date, titre, extrait question/réponse) et on régénère
 * context/AGENTS.md → la mémoire est de nouveau injectée dans la PROCHAINE session du profil. */
const SESSIONS_MAX = 200_000;

function sessionMemoryHook(ctx) {
  return (session, state) => {
    if (state !== 'done' || !session || !session.profile) return;
    const name = session.profile;
    if (!RE_ID.test(name)) return;
    let dir;
    try { dir = profileDir(ctx, name); } catch { return; }
    if (!dir) return;
    // P2.10b — le transcript est lu VIA LE STORE (state.db = source unique) : l'objet session
    // passé au hook peut être meta-only (sans `entries`) en mode db → lecture partielle bornée
    // (lastEntries) d'abord, repli sur le transcript complet (getEntries) si rien trouvé.
    const store = ctx.store;
    let entries = [];
    if (session && session.id != null && store && typeof store.getEntries === 'function') {
      if (typeof store.lastEntries === 'function') entries = store.lastEntries(session.id, 200);
      if (!entries.length) entries = store.getEntries(session.id);
    }
    if (!entries.length && session && Array.isArray(session.entries)) entries = session.entries;
    const lastUser = [...entries].reverse().find((e) => e && (e.role === 'user' || e.type === 'user'));
    // B14 — ne garder QUE role/type assistant : en headless, les messages USER ont aussi
    // type === 'message' (avec role 'user') → l'ancien critère e.type === 'message' pouvait
    // retenir le message utilisateur comme « dernière réponse » (ex. run arrêté juste après
    // l'écho du prompt). On ne garde donc que les entrées explicitement assistant.
    const lastAssistant = [...entries].reverse().find((e) => e && (e.role === 'assistant' || e.type === 'assistant'));
    const txt = (e) => String((e && (e.text || e.content)) || '').replace(/\s+/g, ' ').trim();
    const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const line =
      `\n## ${when} — ${String(session.title || 'sans titre').slice(0, 80)}\n` +
      `- Question : ${(txt(lastUser) || '(—)').slice(0, 200)}\n` +
      `- Réponse : ${(txt(lastAssistant) || '(—)').slice(0, 300)}\n`;
    try {
      const memDir = path.join(dir, 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      const f = path.join(memDir, 'SESSIONS.md');
      let cur = '';
      try { cur = fs.readFileSync(f, 'utf8'); } catch { /* absent */ }
      let next = cur + line;
      if (next.length > SESSIONS_MAX) next = next.slice(next.length - SESSIONS_MAX);
      fs.writeFileSync(f, next, { mode: 0o600 });
      // régénère context/AGENTS.md avec la mémoire à jour (lu par vibe à la prochaine session)
      const p = readProfile(ctx, name);
      fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'context', 'AGENTS.md'), contextAgentsMd(p), { mode: 0o600 });
    } catch (e) {
      ctx.logger.warn('mémoire session profil', name, ':', String((e && e.message) || e).slice(0, 150));
    }
  };
}

/* ================= register ================= */

// Valide le modèle contre le catalogue vibe ([[models]] de la config) quand il est connu
function checkModel(ctx, model) {
  const models = ctx.config && ctx.config.models;
  if (model && Array.isArray(models) && models.length && !models.includes(model)) {
    throw new HttpError(400, 'bad_request', `model inconnu du catalogue vibe (${models.join(', ')})`);
  }
}

export function register(ctx) {
  const { app } = ctx;

  ensureBundledSkills(ctx); // v9.2 — skills bundled du repo (vcw-tools…) installées si absentes

  // hook mémoire : indexe chaque session terminée dans la mémoire du profil
  if (ctx.vibe && typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished(sessionMemoryHook(ctx));
  }

  // GET /api/profiles
  app.get('/api/profiles', wrap(ctx, 'GET', '/api/profiles', async (c) => {
    sendJson(c.res, 200, { profiles: listProfiles(ctx) });
  }));

  // GET /api/skills (sélecteur de skills de l'UI)
  app.get('/api/skills', wrap(ctx, 'GET', '/api/skills', async (c) => {
    sendJson(c.res, 200, { skills: listSkills(ctx) });
  }));

  // POST /api/profiles
  app.post('/api/profiles', wrap(ctx, 'POST', '/api/profiles', async (c) => {
    const { res, body, ip } = c;
    const v = validateProfilePayload(body);
    if (v.model) checkModel(ctx, v.model);
    if (profileDir(ctx, v.name)) {
      throw new HttpError(409, 'conflict', `profil « ${v.name} » existe déjà`);
    }
    const p = await writeProfile(ctx, {
      name: v.name,
      displayName: v.displayName || v.name,
      description: v.description || '',
      kind: v.kind || 'vibe',
      model: v.model || '',
      approvalPolicy: v.approvalPolicy || '',
      mistralAgentId: v.mistralAgentId || '',
      skills: v.skills || [],
      tools: v.tools || [],
      color: v.color || '',
      soul: v.soul || '',
      memory: v.memory || '',
      user: v.user || '',
    });
    auditCall(ctx, ip, 'profile.create', p.name, `kind:${p.kind}`);
    sendJson(res, 201, { profile: p });
  }));

  // POST /api/profiles/import (body { profile:{…} } ou profil direct)
  app.post('/api/profiles/import', wrap(ctx, 'POST', '/api/profiles/import', async (c) => {
    const { res, body, ip } = c;
    const raw = body && body.profile && typeof body.profile === 'object' ? body.profile : body;
    const v = validateProfilePayload(raw);
    if (profileDir(ctx, v.name)) {
      throw new HttpError(409, 'conflict', `profil « ${v.name} » existe déjà (supprimez-le avant import)`);
    }
    const p = await writeProfile(ctx, {
      name: v.name,
      displayName: v.displayName || v.name,
      description: v.description || '',
      kind: v.kind || 'vibe',
      model: v.model || '',
      approvalPolicy: v.approvalPolicy || '',
      mistralAgentId: v.mistralAgentId || '',
      skills: v.skills || [],
      tools: v.tools || [],
      color: v.color || '',
      soul: v.soul || '',
      memory: v.memory || '',
      user: v.user || '',
    });
    auditCall(ctx, ip, 'profile.import', p.name, `kind:${p.kind}`);
    sendJson(res, 201, { profile: p });
  }));

  // GET /api/profiles/:name
  app.get('/api/profiles/:name', wrap(ctx, 'GET', '/api/profiles/:name', async (c) => {
    sendJson(c.res, 200, { profile: readProfile(ctx, c.params.name) });
  }));

  // PUT /api/profiles/:name (partiel)
  app.put('/api/profiles/:name', wrap(ctx, 'PUT', '/api/profiles/:name', async (c) => {
    const { res, body, ip } = c;
    const name = c.params.name;
    const current = readProfile(ctx, name); // 404 si absent
    const v = validateProfilePayload({ ...current, ...body, name }, { partial: true });
    if (v.model) checkModel(ctx, v.model);
    const p = await writeProfile(ctx, {
      name,
      displayName: v.displayName !== undefined ? v.displayName : (current.displayName || name),
      description: v.description !== undefined ? v.description : (current.description || ''),
      kind: v.kind || current.kind || 'vibe',
      model: v.model !== undefined ? v.model : (current.model || ''),
      approvalPolicy: v.approvalPolicy !== undefined ? v.approvalPolicy : (current.approvalPolicy || ''),
      mistralAgentId: v.mistralAgentId !== undefined ? v.mistralAgentId : (current.mistralAgentId || ''),
      skills: v.skills !== undefined ? v.skills : (current.skills || []),
      tools: v.tools !== undefined ? v.tools : (current.tools || []),
      color: v.color !== undefined ? v.color : (current.color || ''),
      soul: v.soul !== undefined ? v.soul : (current.soul || ''),
      memory: v.memory !== undefined ? v.memory : (current.memory || ''),
      user: v.user !== undefined ? v.user : (current.user || ''),
    });
    auditCall(ctx, ip, 'profile.update', name, Object.keys(v).join(','));
    sendJson(res, 200, { profile: p });
  }));

  // DELETE /api/profiles/:name — body { removeVibeAgent?:boolean } supprime aussi le TOML+prompt vibe
  app.delete('/api/profiles/:name', wrap(ctx, 'DELETE', '/api/profiles/:name', async (c) => {
    const { res, body, ip } = c;
    const name = c.params.name;
    const dir = profileDir(ctx, name);
    if (!dir) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    fs.rmSync(dir, { recursive: true, force: true });
    if (body && body.removeVibeAgent === true) await removeVibeSync(ctx, name);
    auditCall(ctx, ip, 'profile.delete', name, 'ok');
    sendJson(res, 200, { ok: true });
  }));

  // POST /api/profiles/:name/chat → session liée au profil
  app.post('/api/profiles/:name/chat', wrap(ctx, 'POST', '/api/profiles/:name/chat', async (c) => {
    const { res, ip } = c;
    const p = readProfile(ctx, c.params.name);
    const session = createSessionForProfile(ctx, p);
    auditCall(ctx, ip, 'profile.chat', p.name, `session:${session.id}`);
    sendJson(res, 201, { session });
  }));

  // §46 — avatar : PUT (data URL validée) / GET (octets) / DELETE
  app.put('/api/profiles/:name/avatar', wrap(ctx, 'PUT', '/api/profiles/:name/avatar', async (c) => {
    const { res, body, ip } = c;
    const name = c.params.name;
    const dir = profileDir(ctx, name);
    if (!dir) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    const dataUrl = body && typeof body.dataUrl === 'string' ? body.dataUrl.trim() : '';
    if (!decodeAvatar(dataUrl)) {
      throw new HttpError(400, 'bad_request', `image invalide (png/jpeg/webp/gif en base64, <= ${AVATAR_MAX} car.)`);
    }
    await writeAtomic(path.join(dir, AVATAR_FILE), dataUrl);
    auditCall(ctx, ip, 'profile.avatar.set', name, `chars:${dataUrl.length}`);
    sendJson(res, 200, { profile: readProfile(ctx, name) });
  }));

  app.get('/api/profiles/:name/avatar', wrap(ctx, 'GET', '/api/profiles/:name/avatar', async (c) => {
    const { res } = c;
    const dir = profileDir(ctx, c.params.name);
    if (!dir) throw new HttpError(404, 'not_found', 'profil introuvable');
    const img = decodeAvatar(readFileSafe(path.join(dir, AVATAR_FILE)).trim());
    if (!img) throw new HttpError(404, 'not_found', 'aucun avatar');
    res.writeHead(200, {
      'Content-Type': img.mime,
      'Content-Length': img.buf.length,
      // l'URL porte ?v=<avatarRev> : cache long sans risque de périmé
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    });
    res.end(img.buf);
  }));

  app.delete('/api/profiles/:name/avatar', wrap(ctx, 'DELETE', '/api/profiles/:name/avatar', async (c) => {
    const { res, ip } = c;
    const name = c.params.name;
    const dir = profileDir(ctx, name);
    if (!dir) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    try { fs.rmSync(path.join(dir, AVATAR_FILE), { force: true }); } catch { /* déjà absent */ }
    auditCall(ctx, ip, 'profile.avatar.delete', name, 'ok');
    sendJson(res, 200, { profile: readProfile(ctx, name) });
  }));

  // GET /api/profiles/:name/export → manifeste JSON exportable
  app.get('/api/profiles/:name/export', wrap(ctx, 'GET', '/api/profiles/:name/export', async (c) => {
    const p = readProfile(ctx, c.params.name);
    const vd = vibeDirs(ctx);
    sendJson(c.res, 200, {
      profile: {
        name: p.name,
        displayName: p.displayName || '',
        description: p.description || '',
        kind: p.kind,
        model: p.model || '',
        approvalPolicy: p.approvalPolicy || '',
        mistralAgentId: p.mistralAgentId || '',
        skills: p.skills || p.skillsManifest || [],
        tools: p.tools || [],
        color: p.color || '',
        soul: p.soul || '',
        memory: p.memory || '',
        user: p.user || '',
      },
      vibeAgentToml: p.hasVibeAgent ? readFileSafe(path.join(vd.agents, `${p.name}.toml`)) : null,
      exportedAt: new Date().toISOString(),
      app: 'vibecodeweb',
    });
  }));
}

export const __test = { vibeAgentToml, existingAgentTools, syncVibe, ensureBundledSkills, sessionMemoryHook };
