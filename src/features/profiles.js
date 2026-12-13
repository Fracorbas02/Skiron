/**
 * src/features/profiles.js — Profils d'agents façon Hermes (auto-chargée par le chargeur).
 *
 * Un profil = une home dir dédiée : <homeDir>/profiles/<nom>/  (~/.vibecodeweb/profiles/<nom>/)
 *   profile.toml   métadonnées (display_name, description, kind, model, approval_policy,
 *                  mistral_agent_id, skills[], tools[]) — source de vérité éditable
 *   SOUL.md        personnalité → synchronisée vers ~/.vibe/prompts/<nom>.md (system_prompt_id)
 *   memory/        MEMORY.md + USER.md → PAS dans context/AGENTS.md : snapshot gelé injecté par
 *                  Skiron dans le préfixe du prompt au 1er run de chaque session (P4.4) ;
 *                  SESSIONS.md conservé en lecture seule, jamais réécrit (P4.7)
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
 * F3 (verify-p4) — POST/PUT /api/profiles et /api/profiles/import n'écrivent PLUS MEMORY.md /
 * USER.md / SOUL.md en direct : les documents fournis passent par writeDoc (core/memory.js :
 * verrou cross-process P4.2 partagé avec le pont MCP, anti-injection P4.3) après refus explicite
 * 413 au-delà du plafond du kind P4.1 (maxCharsForKind : memory 4000 / user 2000 car. par
 * défaut, env VIBECODEWEB_MEMORY_MAX_CHARS / VIBECODEWEB_USER_MAX_CHARS) ; un PUT partiel qui ne
 * porte pas sur un document ne le réécrit pas (pas de perte concurrente).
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
// F3 (verify-p4) — les documents mémoire/persona écrits par les routes profil (POST/PUT/import)
// passent par writeDoc de core/memory.js : verrou cross-process P4.2 (<file>.lock, partagé avec le
// pont MCP), validation anti-injection P4.3, écriture atomique tmp+rename 0600, plafond du kind
// P4.1 (maxCharsForKind : memory 4000 / user 2000 / soul MAX_DOC_CHARS, surchargeables en env).
// core/memory.js est importé en LECTURE seule ici (aucun cycle d'imports).
import { writeDoc, maxCharsForKind, validateEntryContent } from '../core/memory.js';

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
    `- Ta mémoire (MEMORY.md + USER.md) est injectée par Skiron dans le prompt au premier run de chaque\n` +
    `  session (instantané gelé, réutilisé tel quel pour tous les runs de la session : ce que tu écris en\n` +
    `  cours de session n'apparaît que dans la session suivante). Elle n'est PAS dans context/AGENTS.md.\n` +
    `- Tiens-la à jour toi-même, sans attendre qu'on te le demande, avec l'outil MCP \`vcw_memory\`\n` +
    `  (action add | patch | remove ; kind "memory" pour l'essentiel à retenir, "user" pour ce que tu sais de l'utilisateur) :\n` +
    `  préférences et corrections de l'utilisateur, faits stables sur son environnement, décisions, leçons tirées d'une erreur.\n` +
    `- \`vcw_memory_read\` (kind?) et \`vcw_soul_read\` relisent la mémoire / la persona telles qu'elles sont sur disque.\n` +
    `- Notes (base illimitée, recherchable) : pour un contenu long ou détaillé (rapport, veille, procédure,\n` +
    `  résultats d'analyse), \`vcw_notes_add\` (title, body, tags?) ; \`vcw_notes_search\` (q?, tag?) avant de\n` +
    `  refaire un travail ; \`vcw_notes_read\` / \`vcw_notes_update\` (append) / \`vcw_notes_remove\`. Les notes ne sont\n` +
    `  pas injectées automatiquement : garde dans la mémoire courte une ligne qui renvoie aux notes importantes.\n` +
    `- \`vcw_sessions_search\` (param q, filtre profile) retrouve le plein texte des conversations passées\n` +
    `  (SESSIONS.md n'est plus alimenté automatiquement : le passé vit dans la recherche FTS).\n` +
    `- Self-improvement (façon Hermes) : quand tu établis une procédure réutilisable (debug,\n  déploiement, revue de code…), écris-la TOI-MÊME en skill avec \`vcw_skill_write\`\n  (params : name, description, content) dans ~/.vibe/skills/<name>/SKILL.md.\n` +
    `- Le passé des sessions se retrouve avec \`vcw_sessions_search\` (pas de résumé auto en SESSIONS.md).\n`
  );
}

// P4.4 — ce fichier ne contient PLUS la mémoire (MEMORY.md / USER.md / SESSIONS.md) :
// Skiron injecte le snapshot mémoire gelé dans le préfixe du prompt au premier run de
// chaque session (réutilisé tel quel ensuite), quel que soit le workdir — le recopier
// ici provoquerait une double injection. SESSIONS.md reste consultable en lecture seule
// (affichage profil, vcw_profile_memory) ; le passé est interrogeable via
// vcw_sessions_search (recherche FTS filtrable par profil).
// Exportée aussi pour le pont MCP (src/mcp-tools-server.js, F4 verify-p4) : memoryPostWrite
// régénère le MÊME AGENTS.md (pointeur sans mémoire) après une écriture par le pont.
export function contextAgentsMd(p) {
  return (
    `# Contexte du profil « ${p.displayName || p.name} » — généré par Skiron\n\n` +
    `## Outils MCP vcw_* disponibles dans chaque session (serveur « vcw-tools »)\n\n` +
    `- Mémoire : \`vcw_memory {action: add|patch|remove, kind?: memory|user, text|find+replace|contains}\` —\n` +
    `  tiens-la à jour toi-même, sans attendre qu'on te le demande (préférences, faits stables, décisions, leçons) ;\n` +
    `  \`vcw_memory_read {kind?}\`, \`vcw_soul_read\`, \`vcw_memory_search {q}\`, \`vcw_profile_memory {name}\`, \`vcw_profiles_list\`.\n` +
    `- Notes (base illimitée, recherchable) : \`vcw_notes_add {title, body, tags?}\` pour tout contenu long (rapport,\n` +
    `  veille, procédure) ; \`vcw_notes_search {q?, tag?}\` avant de refaire un travail ; \`vcw_notes_read/update/remove {id}\`.\n` +
    `- Sessions : \`vcw_sessions_search {q}\` (filtrable par profil), \`vcw_sessions_read {sessionId}\`, \`vcw_sessions_fork {sessionId}\`.\n` +
    `- Kanban : \`vcw_kanban_list/next/add/claim/move/read\`. Skills : \`vcw_skills_list/read\`.\n` +
    `- Cron : \`vcw_cron_list\`. Délégation : \`vcw_delegate {task}\`.\n` +
    `- Détail : skill \`vcw-tools\` (voir ~/.vibe/skills/vcw-tools/SKILL.md).\n\n` +
    `## Note sur la mémoire\n\n` +
    `La mémoire du profil (MEMORY.md / USER.md) n'est PAS recopiée dans ce fichier : Skiron\n` +
    `l'injecte dans le préfixe du prompt au premier run de chaque session (snapshot gelé,\n` +
    `réutilisé tel quel pour tous les runs de la session). Le passé des sessions se retrouve\n` +
    `avec \`vcw_sessions_search\` ; un éventuel SESSIONS.md reste lisible en lecture seule.\n`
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

/* v9.2 — guérison au boot : tout TOML d'agent existant d'un profil Skiron doit contenir les
 * globs '*vcw_*' et '*vcwx_*' dans enabled_tools (§39), pour ne jamais bloquer les outils MCP
 * du serveur « vibecodeweb-tools » (natifs vcw_* + custom vcwx_*). On AJOUTE ce qui manque,
 * on ne retire jamais rien (les ajouts manuels sont préservés). Sans liste enabled_tools,
 * rien à faire (défaut vibe = tous les outils). Best-effort : ne bloque jamais le boot. */
function healAgentTomls(ctx) {
  try {
    const vd = vibeDirs(ctx);
    for (const p of listProfiles(ctx)) {
      if (p.kind === 'mistral' || !p.hasVibeAgent) continue;
      const file = path.join(vd.agents, `${p.name}.toml`);
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const m = /^enabled_tools\s*=\s*\[([^\]]*)\]/m.exec(raw);
      if (!m) continue;
      const items = m[1].split(',').map((s) => s.trim()).filter(Boolean);
      const missing = ['*vcw_*', '*vcwx_*'].filter((g) => !items.includes(`"${g}"`) && !items.includes(g));
      if (missing.length === 0) continue;
      const newLine = `enabled_tools = [${[...items, ...missing.map((g) => `"${g}"`)].join(', ')}]`;
      fs.writeFileSync(file, raw.replace(m[0], newLine), { mode: 0o600 });
      try { ctx.logger && ctx.logger.info(`profiles: TOML agent « ${p.name} » guéri au boot (+${missing.join(', ')})`); } catch { /* ignore */ }
    }
  } catch { /* best-effort */ }
}

async function removeVibeSync(ctx, name) {
  const vd = vibeDirs(ctx);
  for (const f of [path.join(vd.agents, `${name}.toml`), path.join(vd.prompts, `${name}.md`)]) {
    try { await fsp.unlink(f); } catch { /* absent */ }
  }
}

async function writeProfile(ctx, p) {
  // F3 (verify-p4) — validation des documents mémoire/persona AVANT toute écriture (un payload
  // rejeté ne laisse aucun fichier derrière, POST create propre) :
  //   - P4.3 : validateEntryContent sur chaque document fourni (soul|memory|user) ;
  //   - P4.1 : refus explicite (413, cohérent P4.2) au-delà du plafond du kind
  //     (maxCharsForKind : memory 4000, user 2000, soul MAX_DOC_CHARS — surchargeables en env),
  //     PAS de troncature automatique.
  // Un champ undefined (PUT partiel / synchro agent) = document INCHangé : on ne réécrit PAS
  // MEMORY.md/USER.md/SOUL.md depuis une copie lue avant → pas de perte face à une écriture
  // concurrente du pont MCP (qui lui verrouille, P4.2).
  for (const kind of ['soul', 'memory', 'user']) {
    const content = kind === 'soul' ? p.soul : kind === 'memory' ? p.memory : p.user;
    if (content === undefined) continue;
    if (typeof content !== 'string') {
      throw new HttpError(400, 'bad_request', `${kind} invalide (chaîne requise)`);
    }
    validateEntryContent(content); // P4.3 — erreur duck-typée {status:400} reconnue par le kit
    const max = maxCharsForKind(kind); // P4.1 — plafond du kind (document entier)
    if (content.length > max) {
      const hint = kind === 'memory' ? 'VIBECODEWEB_MEMORY_MAX_CHARS' : kind === 'user' ? 'VIBECODEWEB_USER_MAX_CHARS' : 'MAX_DOC_CHARS';
      throw new HttpError(
        413,
        'too_large',
        `document « ${kind} » trop grand : ${content.length} car. > plafond ${max} car. (${hint}) — réduisez le contenu, aucune troncature automatique (cohérent P4.2)`
      );
    }
  }
  let current = null;
  try { if (profileDir(ctx, p.name)) current = readProfile(ctx, p.name); } catch { current = null; }
  if (p.color === undefined) {
    p = { ...p, color: current ? (current.color || '') : '' };
  }
  // soul effectif pour la synchro vibe (prompt ~/.vibe/prompts/<name>.md) : champ fourni, sinon
  // SOUL.md actuel du disque (inchangé quand le PUT ne porte pas sur la persona)
  const soulEff = p.soul !== undefined ? p.soul : (current ? (current.soul || '') : '');
  const root = profilesRoot(ctx);
  const dir = path.join(root, p.name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  await writeAtomic(path.join(dir, 'profile.toml'), profileToToml(p));
  // F3 — écritures des documents via writeDoc (core/memory.js) : verrou cross-process P4.2
  // (<file>.lock, même mutex que le pont MCP), re-validation P4.3, atomique tmp+rename 0600.
  // profile.toml vient d'être écrit → le profil est connu de writeDoc (profileDirOrNull).
  for (const kind of ['soul', 'memory', 'user']) {
    const content = kind === 'soul' ? p.soul : kind === 'memory' ? p.memory : p.user;
    if (content === undefined) continue; // non fourni → document inchangé
    const w = await writeDoc(ctx, p.name, kind, content);
    if (!w) throw new HttpError(404, 'not_found', `profil « ${p.name} » introuvable`);
  }
  await writeAtomic(path.join(dir, 'skills', 'skills.txt'), (p.skills || []).join('\n') + (p.skills && p.skills.length ? '\n' : ''));
  await writeAtomic(path.join(dir, 'context', 'AGENTS.md'), contextAgentsMd(p));
  await syncVibe(ctx, { ...p, soul: soulEff });
  return readProfile(ctx, p.name);
}

/* ================= v9 §48.1 — régénération du contexte après édition mémoire =================
 * Utilisé par src/features/memory.js (PUT /api/profiles/:name/memory/:kind) : régénère
 * profiles/<name>/context/AGENTS.md depuis l'état courant du profil. P4.4 : AGENTS.md ne
 * contient PLUS la mémoire (elle est injectée par Skiron dans le préfixe du prompt au
 * premier run de chaque session — snapshot gelé) → simple pointeur à la place.
 * Option withVibeSync:true (kind 'soul') → resynchronise aussi le TOML agent + le prompt
 * vibe (~/.vibe/prompts/<name>.md = SOUL.md). */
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
  // mise à jour partielle : merge sur le profil courant, champs fournis uniquement.
  // F3 (verify-p4) — soul/memory/user non fournis → undefined → writeProfile laisse les
  // documents disque INCHANGÉS (pas de réécriture depuis une copie lue avant → pas de perte
  // face à une écriture concurrente du pont MCP sous verrou P4.2).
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
    soul: f.soul, // undefined → SOUL.md jamais écrasé si non fourni (conservé tel quel)
    memory: undefined, // conservé sur disque
    user: undefined, // conservé sur disque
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
 * P4.7 — FIN de SESSIONS.md : à chaque run terminé en "done" sur une session liée à un
 * profil, le hook n'écrit PLUS aucun résumé dans profiles/<nom>/memory/SESSIONS.md et ne
 * régénère plus context/AGENTS.md (qui ne contient de toute façon plus la mémoire, P4.4).
 * Le passé est consultable par la recherche FTS vcw_sessions_search (filtrable par profil).
 * Un SESSIONS.md existant est CONSERVÉ tel quel (lecture seule : affichage profil,
 * vcw_profile_memory) — jamais supprimé, jamais réécrit. */
function sessionMemoryHook(ctx) {
  return () => {
    // P4.7 — no-op volontaire : aucune écriture de SESSIONS.md en fin de run.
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
  healAgentTomls(ctx); // v9.2 — guérison au boot des TOML agent existants (+ '*vcw_*', '*vcwx_*')

  // hook mémoire de fin de run : P4.7, no-op (plus d'écriture de SESSIONS.md — le passé est
  // consultable via la recherche FTS vcw_sessions_search filtrable par profil)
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
    // F3 (verify-p4) — on valide SEULEMENT les champs fournis par le body (partial) : les documents
    // mémoire/persona NON fournis restent undefined → writeProfile ne les réécrit PAS (pas de perte
    // face à une écriture concurrente du pont MCP sous verrou P4.2).
    const v = validateProfilePayload(body, { partial: true });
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
      soul: v.soul, // undefined → SOUL.md inchangé
      memory: v.memory, // undefined → MEMORY.md inchangé
      user: v.user, // undefined → USER.md inchangé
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

export const __test = { vibeAgentToml, existingAgentTools, syncVibe, ensureBundledSkills, healAgentTomls, sessionMemoryHook };
