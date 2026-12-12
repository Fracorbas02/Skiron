/**
 * src/features/backup.js — Backup / restore façon Hermes (« hermes backup »), auto-chargée.
 *
 * - GET  /api/backup/export   → pièce jointe JSON `vibecodeweb-backup-<date>.json` :
 *     { format:'vibecodeweb-backup', version:1, exportedAt, appVersion,
 *       data: { sessions, teams, projects, settings, tools, cron, kanban, gateway, pairing },
 *       // sessions = lu VIA LE STORE (state.db = source unique : listSessions + getSession avec
 *       // entries) ; les autres = data/*.json parsés (pairing.json ajouté — audit B8)
 *       profiles: [{ name, files:{ 'profile.toml': '…', 'SOUL.md': '…', 'memory/MEMORY.md': '…', … } }],
 *       skills:   [{ name, scope, files:{ 'SKILL.md': '…' } }],       // ~/.vibe/skills + ~/.agents/skills
 *       vibeAgents: [{ name, content }] }                              // ~/.vibe/agents/*.toml
 *   AUCUN secret n'est exporté (les tokens restent dans l'env ; gateway.json ne contient que
 *   enabled/cursors/chats).
 * - POST /api/backup/restore  body = bundle → valide strictement, réécrit les fichiers data/*.json
 *   (atomique 0600, SAUF sessions : plus aucun sessions.json écrit), les profils
 *   (<homeDir>/profiles/<name>/…), les skills et les agents vibe (realpath + contrôle de préfixe),
 *   upsert le store (sessions via insertSession/saveSession — UNE transaction en mode db avec
 *   resync des entries, entries seules via upsertEntry ; teams/projects/settings en mémoire)
 *   → 200 { ok, restored:{…}, restartRequired:true } (les stores features cron/gateway/tools
 *   rechargeant au boot, un redémarrage est conseillé — documenté).
 *
 * Sécurité : bundle ≤ 1 MiB (cap httpd), format vérifié, ids RE_ID, segments de chemins validés
 * (pas de « .. »), realpath + préfixe avant chaque écriture, fichiers écrits en 0600 atomique,
 * plafonds (50 profils, 100 fichiers/profil, 200 ko/fichier, 1000 sessions, 500 équipes/jobs,
 * 200 skills, 100 agents), audit avec compteurs uniquement (jamais de contenu).
 * H1 — validateBundle REVALIDE chaque entité restaurée comme à la création : workdir de chaque
 * session/job via checkWorkdir (realpath + préfixe strict dans allowedDirs, src/core/paths.js),
 * agent/profil/projet via RE_ID + existence sur disque, vibeSessionId via RE_ID. Bundle
 * invalide → HttpError 400 : un restore ne peut pas installer un workdir hors sandbox.
 * M9 — l'export masque les valeurs des headers d'outils custom sensibles (même regex/masque
 * que publicTool de src/features/tools.js) : aucun secret dans un bundle exporté.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir, vibeHome } from './mcp.js';
import { checkWorkdir } from '../core/paths.js';

const FORMAT = 'vibecodeweb-backup';
const BUNDLE_VERSION = 1;
const MAX = {
  profiles: 50,
  profileFiles: 100,
  fileContent: 200_000,
  sessions: 1000,
  teams: 500,
  projects: 500,
  cronJobs: 500,
  skills: 200,
  agents: 100,
};
// M9 — même masque que publicTool (src/features/tools.js) : /authorization|api[-_]?key|token|
// secret|password|credential/i (+ cookie/auth de tools.js) → valeur remplacée par MASKED
const RE_SECRET_HDR = /authorization|api[-_]?key|token|secret|password|credential|cookie|proxy-authorization|auth/i;
const MASKED = '••••••';
const RE_SEGMENT = /^[A-Za-z0-9_.-]{1,80}$/;
// P2.10b — sessions.json retiré : en mode db les sessions+entries vivent dans state.db (source
// unique, lu/écrit via le store) ; pairing.json ajouté au bundle (audit B8).
const DATA_FILES = ['teams.json', 'projects.json', 'settings.json', 'tools.json', 'cron.json', 'kanban.json', 'gateway.json', 'pairing.json'];

/* ================= helpers ================= */

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomic0600(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new HttpError(500, 'internal', `écriture ${path.basename(file)} impossible: ${String(e.message).slice(0, 120)}`);
  }
}

// chemin relatif sûr sous une racine (realpath + préfixe)
function safeJoin(root, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new HttpError(400, 'bad_request', 'chemin relatif requis');
  if (rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || path.isAbsolute(rel)) {
    throw new HttpError(400, 'bad_request', 'chemin invalide (relatif attendu)');
  }
  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !RE_SEGMENT.test(seg)) {
      throw new HttpError(400, 'bad_request', `segment invalide dans « ${rel.slice(0, 80)} »`);
    }
  }
  const abs = path.join(root, ...segments);
  // les segments sont validés (pas de « .. »/absolu) : on crée le parent puis on vérifie le realpath
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const parentReal = fs.realpathSync(path.dirname(abs));
  if (parentReal !== root && !parentReal.startsWith(root + path.sep)) {
    throw new HttpError(403, 'forbidden', 'chemin hors de la racine autorisée');
  }
  return abs;
}

function walkFiles(dir, prefix, depth, out, cap) {
  if (depth > 3 || Object.keys(out).length >= cap) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) walkFiles(path.join(dir, e.name), rel, depth + 1, out, cap);
    else if (e.isFile()) {
      try {
        const st = fs.statSync(path.join(dir, e.name));
        if (st.size > MAX.fileContent) continue;
        out[rel] = fs.readFileSync(path.join(dir, e.name), 'utf8');
      } catch { /* ignore */ }
    }
  }
}

function listProfiles(ctx) {
  const root = path.join(ctx.config.homeDir, 'profiles');
  const out = [];
  let subs = [];
  try { subs = fs.readdirSync(root); } catch { return out; }
  for (const name of subs.sort()) {
    if (!RE_ID.test(name)) continue;
    const dir = path.join(root, name);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    const files = {};
    walkFiles(dir, '', 0, files, MAX.profileFiles);
    if (Object.keys(files).length) out.push({ name, files });
    if (out.length >= MAX.profiles) break;
  }
  return out;
}

function listSkills(ctx) {
  const home = vibeHome();
  const bases = [
    { base: path.join(home, '.vibe', 'skills'), scope: '~/.vibe/skills' },
    { base: path.join(home, '.agents', 'skills'), scope: '~/.agents/skills' },
  ];
  const out = [];
  for (const { base, scope } of bases) {
    let subs = [];
    try { subs = fs.readdirSync(base); } catch { continue; }
    for (const name of subs.sort()) {
      if (!RE_ID.test(name)) continue;
      const dir = path.join(base, name);
      try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
      const files = {};
      walkFiles(dir, '', 0, files, 20);
      if (files['SKILL.md']) out.push({ name, scope, files });
      if (out.length >= MAX.skills) return out;
    }
  }
  return out;
}

function listVibeAgents(ctx) {
  const dir = path.join(vibeHome(), '.vibe', 'agents');
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return out; }
  for (const name of entries.sort()) {
    if (!RE_ID.test(name) || !name.endsWith('.toml')) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.size > MAX.fileContent) continue;
      out.push({ name: name.slice(0, -5), content: fs.readFileSync(path.join(dir, name), 'utf8') });
      if (out.length >= MAX.agents) break;
    } catch { /* ignore */ }
  }
  return out;
}

// M9 — masque les headers sensibles des outils custom dans un bundle exporté
// (même traitement que publicTool de src/features/tools.js : la valeur est remplacée,
// jamais exportée en clair). Copie défensive : le store parsé n'est pas muté.
function maskSecretHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k] = RE_SECRET_HDR.test(k) ? MASKED : String(v);
  return out;
}

function maskToolsSecrets(toolsData) {
  if (!toolsData || typeof toolsData !== 'object') return toolsData;
  const arr = Array.isArray(toolsData) ? toolsData : Array.isArray(toolsData.tools) ? toolsData.tools : null;
  if (!arr) return toolsData;
  const masked = arr.map((t) => {
    if (!t || typeof t !== 'object' || !t.http || typeof t.http !== 'object' ||
        !t.http.headers || typeof t.http.headers !== 'object' || Array.isArray(t.http.headers)) return t;
    return { ...t, http: { ...t.http, headers: maskSecretHeaders(t.http.headers) } };
  });
  return Array.isArray(toolsData) ? masked : { ...toolsData, tools: masked };
}

function buildBundle(ctx) {
  const dir = dataDir(ctx);
  const data = {};
  for (const f of DATA_FILES) {
    const parsed = readJsonSafe(path.join(dir, f));
    if (parsed !== null) data[f.replace(/\.json$/, '')] = parsed;
  }
  // P2.10b — sessions + entries VIA LE STORE (state.db = source unique en mode db : aucun
  // sessions.json n'est plus lu) : listSessions() (métadonnées) puis getSession(id) pour
  // recharger chaque transcript (entries) — le bundle garde le même format qu'avant.
  const store = ctx.store;
  if (store && typeof store.listSessions === 'function') {
    data.sessions = store.listSessions().map((m) => {
      if (!m || m.id == null) return m;
      return (typeof store.getSession === 'function' ? store.getSession(m.id) : null) || m;
    });
  }
  // M9 — jamais de secret (headers d'outils) dans l'export
  if (data.tools !== undefined) data.tools = maskToolsSecrets(data.tools);
  let appVersion = '';
  try {
    appVersion = JSON.parse(fs.readFileSync(path.join(ctx.config.projectRoot, 'package.json'), 'utf8')).version || '';
  } catch { /* ignore */ }
  return {
    format: FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion,
    data,
    profiles: listProfiles(ctx),
    skills: listSkills(ctx),
    vibeAgents: listVibeAgents(ctx),
  };
}

/* ================= validation / restore ================= */

/**
 * H1 — Revalidation de CHAQUE entité restaurée « comme à la création » : un bundle restore ne
 * doit pas pouvoir installer un workdir hors des racines autorisées (checkWorkdir : realpath +
 * préfixe strict dans allowedDirs) ni des références (agent / profil / projet) inexistantes sur
 * ce serveur, ni un vibeSessionId qui ne soit pas un id sûr (M1 : il sert ensuite dans des
 * path.join côté vibe-acp). Toute entité invalide → HttpError 400 (bundle rejeté).
 * Les workdir validés sont normalisés en realpath dans le bundle retenu.
 */
function revalidateDataEntities(data, ctx) {
  const cfg = (ctx && ctx.config) || {};
  const homeDir = cfg.homeDir;
  const allowedDirs = Array.isArray(cfg.allowedDirs) ? cfg.allowedDirs : [];
  if (typeof homeDir !== 'string' || !allowedDirs.length) {
    throw new HttpError(500, 'internal', 'config serveur indisponible pour la revalidation du bundle');
  }
  const profilesRoot = path.join(homeDir, 'profiles');
  const projectsRoot = path.join(homeDir, 'projects');
  const agentsRoot = path.join(vibeHome(), '.vibe', 'agents');
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  // RE_ID testé AVANT tout path.join (court-circuit &&) : aucune traversée possible
  const isProfile = (name) => typeof name === 'string' && RE_ID.test(name) && isFile(path.join(profilesRoot, name, 'profile.toml'));
  const isProject = (id) => typeof id === 'string' && RE_ID.test(id) && isDir(path.join(projectsRoot, id));
  // agent = ~/.vibe/agents/<agent>.toml (comme teams.js) ou profil adossé profiles/<agent>/profile.toml
  const isAgent = (name) => typeof name === 'string' && RE_ID.test(name) &&
    (isFile(path.join(agentsRoot, `${name}.toml`)) || isFile(path.join(profilesRoot, name, 'profile.toml')));
  const workdirReal = (owner, w) => {
    const r = checkWorkdir(allowedDirs, w);
    if (r.error) throw new HttpError(400, 'bad_request', `${owner}: workdir refusé — ${r.error}`);
    return r.real;
  };
  const refField = (owner, obj, field, check, what) => {
    const v = obj[field];
    if (v === undefined || v === null || v === '') return;
    if (typeof v !== 'string' || !RE_ID.test(v) || !check(v)) {
      throw new HttpError(400, 'bad_request', `${owner}: ${field} invalide ou ${what} inconnu sur ce serveur`);
    }
  };
  const sessionIdField = (owner, obj) => {
    const v = obj.vibeSessionId;
    if (v === undefined || v === null || v === '') return;
    if (typeof v !== 'string' || !RE_ID.test(v)) {
      throw new HttpError(400, 'bad_request', `${owner}: vibeSessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)`);
    }
  };
  const asArray = (v, key) => (Array.isArray(v) ? v : v && Array.isArray(v[key]) ? v[key] : null);

  const sessions = asArray(data.sessions, 'sessions');
  if (sessions) {
    for (const s of sessions) {
      if (typeof s.workdir !== 'string' || !s.workdir.trim()) {
        throw new HttpError(400, 'bad_request', 'data.sessions: workdir requis (chaîne non vide)');
      }
      s.workdir = workdirReal('data.sessions', s.workdir); // normalisé en realpath
      refField('data.sessions', s, 'agent', isAgent, 'agent');
      refField('data.sessions', s, 'profile', isProfile, 'profil');
      refField('data.sessions', s, 'projectId', isProject, 'projet');
      sessionIdField('data.sessions', s);
    }
  }

  const teams = asArray(data.teams, 'teams');
  if (teams) {
    for (const t of teams) {
      if (t.members !== undefined) {
        if (!Array.isArray(t.members)) throw new HttpError(400, 'bad_request', 'data.teams: members doit être un tableau');
        t.members.forEach((m, i) => {
          const owner = `data.teams: members[${i}]`;
          if (!m || typeof m !== 'object' || Array.isArray(m)) {
            throw new HttpError(400, 'bad_request', `${owner} doit être un objet`);
          }
          refField(owner, m, 'agent', isAgent, 'agent');
          sessionIdField(owner, m);
        });
      }
      refField('data.teams', t, 'projectId', isProject, 'projet');
    }
  }

  const jobs = asArray(data.cron, 'jobs');
  if (jobs) {
    if (jobs.length > MAX.cronJobs) throw new HttpError(400, 'bad_request', `trop de jobs cron (> ${MAX.cronJobs})`);
    for (const j of jobs) {
      const owner = 'data.cron';
      if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.id !== 'string' || !RE_ID.test(j.id)) {
        throw new HttpError(400, 'bad_request', `${owner}: chaque job doit avoir un id valide`);
      }
      refField(owner, j, 'profile', isProfile, 'profil');
      refField(owner, j, 'projectId', isProject, 'projet');
      refField(owner, j, 'agent', isAgent, 'agent');
      if (typeof j.workdir === 'string' && j.workdir.trim()) j.workdir = workdirReal(owner, j.workdir);
      sessionIdField(owner, j);
    }
  }
}

function validateBundle(b, ctx) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'bad_request', 'bundle objet requis');
  if (b.format !== FORMAT) throw new HttpError(400, 'bad_request', `format invalide (attendu "${FORMAT}")`);
  if (!Number.isInteger(b.version) || b.version > BUNDLE_VERSION) throw new HttpError(400, 'bad_request', 'version de bundle non supportée');
  const out = { data: {}, profiles: [], skills: [], vibeAgents: [] };
  if (b.data !== undefined) {
    if (typeof b.data !== 'object' || !b.data || Array.isArray(b.data)) throw new HttpError(400, 'bad_request', 'data doit être un objet');
    for (const key of ['sessions', 'teams', 'projects']) {
      const v = b.data[key];
      if (v === undefined) continue;
      const arr = Array.isArray(v) ? v : v && Array.isArray(v[key]) ? v[key] : null;
      if (!arr) throw new HttpError(400, 'bad_request', `data.${key} doit être un tableau`);
      if (arr.length > MAX[key === 'sessions' ? 'sessions' : key]) throw new HttpError(400, 'bad_request', `trop d'éléments dans data.${key}`);
      for (const item of arr) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !RE_ID.test(item.id)) {
          throw new HttpError(400, 'bad_request', `data.${key}: chaque élément doit avoir un id valide`);
        }
      }
      out.data[key] = arr;
    }
    for (const key of ['settings', 'tools', 'cron', 'kanban', 'gateway', 'pairing']) { // P2.10b — pairing.json (audit B8) est un fichier data comme les autres
      if (b.data[key] === undefined) continue;
      if (typeof b.data[key] !== 'object' || !b.data[key] || Array.isArray(b.data[key])) {
        throw new HttpError(400, 'bad_request', `data.${key} doit être un objet`);
      }
      out.data[key] = b.data[key];
    }
  }
  if (b.profiles !== undefined) {
    if (!Array.isArray(b.profiles) || b.profiles.length > MAX.profiles) throw new HttpError(400, 'bad_request', 'profiles invalide');
    for (const p of b.profiles) {
      if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !RE_ID.test(p.name)) throw new HttpError(400, 'bad_request', 'profil sans name valide');
      if (typeof p.files !== 'object' || !p.files || Array.isArray(p.files)) throw new HttpError(400, 'bad_request', `profil ${p.name}: files objet requis`);
      if (Object.keys(p.files).length > MAX.profileFiles) throw new HttpError(400, 'bad_request', `profil ${p.name}: trop de fichiers`);
      for (const [rel, content] of Object.entries(p.files)) {
        if (typeof content !== 'string' || content.length > MAX.fileContent) throw new HttpError(400, 'bad_request', `profil ${p.name}: fichier « ${rel.slice(0, 60)} » invalide`);
      }
      out.profiles.push(p);
    }
  }
  if (b.skills !== undefined) {
    if (!Array.isArray(b.skills) || b.skills.length > MAX.skills) throw new HttpError(400, 'bad_request', 'skills invalide');
    for (const s of b.skills) {
      if (!s || typeof s !== 'object' || typeof s.name !== 'string' || !RE_ID.test(s.name) || typeof s.files !== 'object' || !s.files) {
        throw new HttpError(400, 'bad_request', 'skill invalide');
      }
      out.skills.push(s);
    }
  }
  if (b.vibeAgents !== undefined) {
    if (!Array.isArray(b.vibeAgents) || b.vibeAgents.length > MAX.agents) throw new HttpError(400, 'bad_request', 'vibeAgents invalide');
    for (const a of b.vibeAgents) {
      if (!a || typeof a !== 'object' || typeof a.name !== 'string' || !RE_ID.test(a.name) || typeof a.content !== 'string' || a.content.length > MAX.fileContent) {
        throw new HttpError(400, 'bad_request', 'agent vibe invalide');
      }
      out.vibeAgents.push(a);
    }
  }
  // H1 — revalidation « comme à la création » de chaque entité (workdir/agent/profil/projet)
  revalidateDataEntities(out.data, ctx);
  return out;
}

/* ================= register ================= */

export function register(ctx) {
  // GET /api/backup/export → pièce jointe JSON
  ctx.app.get('/api/backup/export', wrap(ctx, 'GET', '/api/backup/export', async (c) => {
    const bundle = buildBundle(ctx);
    const sessions = bundle.data.sessions ? (Array.isArray(bundle.data.sessions) ? bundle.data.sessions : bundle.data.sessions.sessions || []).length : 0;
    auditCall(ctx, c.ip, 'backup.export', '-', `sessions:${sessions},profiles:${bundle.profiles.length},skills:${bundle.skills.length}`);
    const date = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    c.res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="vibecodeweb-backup-${date}.json"`,
    });
    c.res.end(JSON.stringify(bundle, null, 2));
  }));

  // POST /api/backup/restore — réécrit les fichiers (atomique 0600) + upsert le store en mémoire
  // maxBody rehaussé : un vrai bundle (transcripts) dépasse le plafond par défaut de 1 MiB
  ctx.app.post('/api/backup/restore', wrap(ctx, 'POST', '/api/backup/restore', async (c) => {
    const v = validateBundle(c.body, ctx); // H1 : revalidation complète (workdir sandbox, ids, existence)
    const dir = dataDir(ctx);
    const restored = { dataFiles: 0, sessions: 0, teams: 0, projects: 0, profiles: 0, skills: 0, vibeAgents: 0 };

    // fichiers data/*.json (P2.10b : sessions.json EXCLU — les sessions passent par le store,
    // state.db = source unique en mode db ; pairing.json inclus — audit B8)
    const fileFor = { teams: 'teams.json', projects: 'projects.json', settings: 'settings.json', tools: 'tools.json', cron: 'cron.json', kanban: 'kanban.json', gateway: 'gateway.json', pairing: 'pairing.json' };
    for (const [key, file] of Object.entries(fileFor)) {
      if (v.data[key] === undefined) continue;
      writeAtomic0600(path.join(dir, file), JSON.stringify(v.data[key], null, 2));
      restored.dataFiles++;
    }
    // P2.10b — sessions restaurées VIA LE STORE, jamais d'écriture de sessions.json :
    // session inconnue → insertSession(s) (mode db : UNE transaction = upsert meta + resync
    // complet des entries) ; session existante → saveSession meta-only (pas de resync qui viderait
    // les entries courantes) puis upsertEntry par entry (dédup par entry.id, UNE tx chacune).
    if (v.data.sessions) {
      for (const s of v.data.sessions) {
        const exists = typeof ctx.store.getSession === 'function' && !!ctx.store.getSession(s.id);
        if (exists) {
          const { entries, ...meta } = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
          ctx.store.saveSession(meta);
          if (Array.isArray(entries) && typeof ctx.store.upsertEntry === 'function') {
            for (const e of entries) ctx.store.upsertEntry(s.id, e);
          }
        } else {
          ctx.store.insertSession(s); // mode db : UNE tx (meta + entries) ; mode JSON : persist sessions.json
        }
        restored.sessions++;
      }
    }
    // upsert en mémoire pour que l'UI voie immédiatement teams/projects/settings
    if (v.data.teams) for (const t of v.data.teams) { ctx.store.saveTeam(t); restored.teams++; }
    if (v.data.projects) for (const p of v.data.projects) { ctx.store.saveProject(p); restored.projects++; }
    if (v.data.settings) ctx.store.saveSettings(v.data.settings);

    // profils <homeDir>/profiles/<name>/…
    if (v.profiles.length) {
      const profilesDir = path.join(ctx.config.homeDir, 'profiles');
      fs.mkdirSync(profilesDir, { recursive: true });
      const root = fs.realpathSync(profilesDir);
      for (const p of v.profiles) {
        for (const [rel, content] of Object.entries(p.files)) {
          // concaténation volontaire (pas path.join) : safeJoin doit voir les « .. » pour les rejeter
          const abs = safeJoin(root, `${p.name}/${rel}`);
          writeAtomic0600(abs, content);
        }
        restored.profiles++;
      }
    }
    // skills ~/.vibe/skills/<name>/… (scope ~/.agents/skills ignoré en restore : lecture seule)
    if (v.skills.length) {
      const skillsDir = path.join(vibeHome(), '.vibe', 'skills');
      fs.mkdirSync(skillsDir, { recursive: true });
      const root = fs.realpathSync(skillsDir);
      for (const s of v.skills) {
        for (const [rel, content] of Object.entries(s.files)) {
          const abs = safeJoin(root, `${s.name}/${rel}`);
          writeAtomic0600(abs, content);
        }
        restored.skills++;
      }
    }
    // agents vibe ~/.vibe/agents/<name>.toml
    if (v.vibeAgents.length) {
      const agentsDir = path.join(vibeHome(), '.vibe', 'agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      const root = fs.realpathSync(agentsDir);
      for (const a of v.vibeAgents) {
        writeAtomic0600(path.join(root, `${a.name}.toml`), a.content);
        restored.vibeAgents++;
      }
    }

    auditCall(ctx, c.ip, 'backup.restore', '-', JSON.stringify(restored));
    sendJson(c.res, 200, {
      ok: true,
      restored,
      // les stores des features cron/gateway/tools ne se rechargent qu'au boot :
      // un redémarrage du serveur est conseillé pour prendre tout le bundle en compte
      restartRequired: true,
    });
  }), { maxBody: 64 * 1024 * 1024 }); // bundle de backup : 64 MiB max
}
