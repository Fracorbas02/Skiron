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
 * - POST /api/backup/restore  body = bundle → valide strictement, prend d'abord un SNAPSHOT
 *   automatique de l'état courant (F13/B8 + P5.1 : createSnapshot — copie des data/*.json +
 *   profils mémoire/SOUL.md + state.db via VACUUM INTO dans data/state-snapshots/<ts>/ +
 *   manifest complet {appVersion, schemaVersion, createdAt, reason, files, sha256} + rotation
 *   des 5 derniers), puis
 *   réécrit les fichiers data/*.json (atomique 0600, SAUF sessions : plus aucun sessions.json
 *   écrit), les profils (<homeDir>/profiles/<name>/…), les skills et les agents vibe (realpath +
 *   contrôle de préfixe), upsert le store (sessions via insertSession/saveSession — UNE
 *   transaction en mode db avec resync des entries, entries seules via upsertEntry ;
 *   teams/projects/settings rechargés EN MÉMOIRE depuis les fichiers restaurés) ; les headers
 *   d'outils masqués (••••••) du bundle reprennent la valeur existante de tools.json (même règle
 *   que l'import d'outils — jamais « •••••• » persisté, l'outil HTTP reste fonctionnel)
 *   → 200 { ok, restored:{…, maskedHeadersKept, gatewayReloaded, pairingReloaded}, snapshot:'state-snapshots/<ts>',
 *   restartRequired:true } (champ gardé pour compat UI ; les stores features gateway/pairing sont
 *   rechargés EN MÉMOIRE via ctx.gatewayReloadFromDisk juste après l'écriture des fichiers data —
 *   cron/tools ne se rechargeant qu'au boot, un redémarrage reste conseillé pour l'intégralité du bundle).
 *
 * - P5.1 — snapshots automatiques data/state-snapshots/<ts>/ (createSnapshot) :
 *   GET  /api/snapshots               → { snapshots:[{id, createdAt, appVersion, schemaVersion, reason, size, manifestOk}] }
 *   POST /api/snapshots              → 201 { ok, snapshot } (body optionnel { reason })
 *   POST /api/snapshots/:id/restore  → vérifie les sha256 du manifest (422 si invalide, 404 si id
 *                                       inconnu — id validé RE_SNAP_ID, jamais de traversée),
 *                                       snapshot pre-restore d'abord (P0-2 : sa rotation préserve
 *                                       le snapshot source via keepId — sinon elle le supprimait
 *                                       s'il était le plus ancien, AVANT application), puis applique (fichiers +
 *                                       reload stores via ctx.gatewayReloadFromDisk + sessions
 *                                       upsertées depuis state.db du snapshot via le store ;
 *                                       gateway-outbox.json EXCLU de l'application — l'outbox
 *                                       live reste autoritaire, aucun message déjà 'sent' ne
 *                                       repasse 'pending' → aucun double envoi)
 *   Déclencheurs automatiques : avant chaque migration de schéma (hook onBeforeMigrate de
 *   src/core/db.js câblé par server.js), avant chaque restore (pre-restore), au boot si la version
 *   de l'app a changé (app-upgrade). Rotation : 5 derniers snapshots gardés.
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
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite'; // F13(a) — snapshot state.db via VACUUM INTO (2e connexion, busy_timeout)
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir, vibeHome } from './mcp.js';
import { checkWorkdir } from '../core/paths.js';
import { exportAllNotes, normalizeExportedNote, upsertNoteFromExport, noteFromRow } from '../core/notes.js'; // notes de l'agent (state.db v6)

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
  notes: 100_000,
};
// M9 — même masque que publicTool (src/features/tools.js) : /authorization|api[-_]?key|token|
// secret|password|credential/i (+ cookie/auth de tools.js) → valeur remplacée par MASKED
const RE_SECRET_HDR = /authorization|api[-_]?key|token|secret|password|credential|cookie|proxy-authorization|auth/i;
const MASKED = '••••••';
const RE_SEGMENT = /^[A-Za-z0-9_.-]{1,80}$/;
// P2.10b — sessions.json retiré : en mode db les sessions+entries vivent dans state.db (source
// unique, lu/écrit via le store) ; pairing.json ajouté au bundle (audit B8).
// P5.2 — cron-executions.json n'est PAS dans DATA_FILES : les exécutions cron vivent dans la
// table cron_executions de state.db (source unique depuis la migration v5), déjà snapshottée
// via VACUUM INTO — aucun export/restore de ce fichier (le .migrated-<ts> éventuel n'est pas un
// *.json : jamais copié non plus).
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
  // Notes de l'agent (table notes de state.db, migration v6) : toutes les notes de tous les profils.
  if (store && store.db && typeof store.db.prepare === 'function') {
    try { data.notes = exportAllNotes(store.db); } catch { /* base sans table notes : rien à exporter */ }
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

/* ================= P5.1 — snapshots automatiques (data/state-snapshots/<ts>/) ================= */

// data/state-snapshots/<ts>/ : copie COHÉRENTE de l'état courant :
//   - state.db via VACUUM INTO sur une 2e connexion (busy_timeout ; vérifié sur Node 22.23 :
//     db.prepare('VACUUM INTO ?').run(file) fonctionne — bind param, aucun risque d'injection
//     de chemin ; repli documenté : PRAGMA wal_checkpoint(TRUNCATE) + copie atomique). Jamais
//     de copie à la main des -wal/-shm : la copie inclut les données validées du WAL.
//   - les data/*.json restants (fichiers uniquement ; jamais le dossier state-snapshots ni les
//     .tmp-<uuid> ; sessions.json EXCLU — P2.10b : les sessions vivent dans state.db) ;
//   - les dossiers mémoire des profils (profiles/<name>/memory/**) + profiles/<name>/SOUL.md ;
//   - manifest.json { appVersion (package.json), schemaVersion (PRAGMA user_version), createdAt,
//     reason, files:{path:size}, sha256:{path:hex} } — écrit EN DERNIER, atomique 0600 : sa
//     présence marque un snapshot complet. `files` reste une map {path: size} (compatibilité
//     avec le manifest existant, lu tel quel par tests/fix-p3b8.test.js) ; les sha256 vivent
//     dans la map `sha256`.
// Rotation : les SNAPSHOT_KEEP dossiers les plus récents sont gardés (tri lexicographique =
// chrono sur des ts ISO), les plus anciens supprimés — JAMAIS celui en cours d'écriture.
// Déclencheurs : (a) avant chaque migration de schéma (hook onBeforeMigrate de db.js, câblé
// par server.js — le core n'importe pas la feature), (b) avant chaque restore (pre-restore),
// (c) au boot quand la version de l'app (package.json) diffère du dernier manifest
// (app-upgrade, server.js), et à la demande (POST /api/snapshots).
// Sécurité : racine et dossiers snapshots en 0700, fichiers en 0600 ; id = ts horodaté safe
// (RE_SNAP_ID — « .. », « / » et les absolus sont impossibles), realpath + préfixe en défense
// en profondeur ; audit avec ids/tailles uniquement (jamais de contenu).
export const SNAPSHOT_DIR = 'state-snapshots';
export const SNAPSHOT_KEEP = 5;
const RE_SNAP_ID = /^[A-Za-z0-9_-]{1,64}$/; // id de snapshot = ts ISO avec ':'/'.' → '-'

// ts horodaté safe (compatible RE_SNAP_ID) : ex. 2026-12-12T10-20-30-123Z
function snapIdNow() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function sha256File(file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function appVersionOf(ctx) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ctx.config.projectRoot, 'package.json'), 'utf8')).version || '';
  } catch { return ''; }
}

// Copie récursive d'un dossier source vers snapDir (noms issus de readdir : jamais de « .. »).
function copyTreeInto(srcDir, relPrefix, copyFile, depth, budget) {
  if (depth > 5 || budget.n >= budget.max) return;
  let ents = [];
  try { ents = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (budget.n >= budget.max) return;
    if (e.name.startsWith('.')) continue;
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    if (e.isDirectory()) copyTreeInto(path.join(srcDir, e.name), rel, copyFile, depth + 1, budget);
    else if (e.isFile()) {
      try {
        const st = fs.statSync(path.join(srcDir, e.name));
        if (st.size > budget.maxSize) continue;
        copyFile(path.join(srcDir, e.name), rel);
        budget.n++;
      } catch { /* ignore */ }
    }
  }
}

// Taille totale (octets) d'un dossier de snapshot.
function dirSize(dir, depth = 0) {
  if (depth > 6) return 0;
  let total = 0;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) {
    if (e.isDirectory()) total += dirSize(path.join(dir, e.name), depth + 1);
    else if (e.isFile()) { try { total += fs.statSync(path.join(dir, e.name)).size; } catch { /* ignore */ } }
  }
  return total;
}

function readManifest(file) {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch { return null; }
}

// Rotation : garde les SNAPSHOT_KEEP plus récents dossiers AVEC manifest (snapshots COMPLETS),
// supprime les autres, JAMAIS keepId (snapshot en cours d'écriture) ni extraKeepId (P0-2 :
// snapshot SOURCE d'un restore en cours, cf. createSnapshot).
// F4 (verify-p5c) — les dossiers « fantômes » (sans manifest lisible : snapshot interrompu avant
// l'écriture du manifest) ne comptent PAS dans la rotation : ils ne consomment aucune des
// SNAPSHOT_KEEP places et sont nettoyés comme les snapshots complets trop anciens.
function rotateSnapshots(ctx, keepId, extraKeepId) {
  const root = path.join(dataDir(ctx), SNAPSHOT_DIR);
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && RE_SNAP_ID.test(e.name))
      .map((e) => e.name);
  } catch { return 0; }
  names.sort(); // ts ISO → ordre chrono
  const valid = names.filter((n) => readManifest(path.join(root, n, 'manifest.json')));
  const keep = new Set(valid.slice(-SNAPSHOT_KEEP)); // F4 — seulement les SNAPSHOT_KEEP plus récents AVEC manifest
  if (keepId) keep.add(keepId); // jamais le snapshot en cours d'écriture (même sans manifest encore)
  if (extraKeepId) keep.add(extraKeepId); // P0-2 — jamais le snapshot source d'un restore en cours
  let removed = 0;
  for (const n of names) {
    if (keep.has(n)) continue;
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); removed++; } catch { /* ignore */ }
  }
  return removed;
}

/**
 * P5.1 — crée un snapshot complet de l'état courant dans data/state-snapshots/<ts>/ puis
 * applique la rotation (SNAPSHOT_KEEP derniers). Synchrone : appelable depuis le hook
 * onBeforeMigrate de db.js (hors transaction). Retourne { id, dir, reason, files }.
 * Un échec (VACUUM INTO impossible…) throw : l'appelant (restore, migration) est fail-closed.
 * P0-2 — 3e paramètre OPTIONNEL keepSourceId (rétro-compatible : les appelants existants —
 * server.js, tests — appellent createSnapshot(ctx, reason) et sont inchangés) : id d'un
 * snapshot à ne JAMAIS supprimer pendant CETTE rotation. Utilisé par la route
 * POST /api/snapshots/:id/restore pour protéger le snapshot SOURCE : sans cela, la rotation
 * déclenchée par le snapshot pre-restore (qui ne garde que les SNAPSHOT_KEEP plus récents)
 * supprimait le plus ancien snapshot AVANT qu'applySnapshot ne le lise → ENOENT (500) + perte
 * définitive du source. Choix retenu (documenté au contrat P0-2) : passer le source en keepId
 * plutôt que de rotater après applySnapshot — la source reste ainsi protégée même si
 * applySnapshot échoue en cours de route. La protection ne vaut que pour cette rotation :
 * au snapshot suivant, la rotation normale reprendra ses droits (le source aura été appliqué).
 */
export function createSnapshot(ctx, reason, keepSourceId) {
  const dir = dataDir(ctx);
  const root = path.join(dir, SNAPSHOT_DIR);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(root, 0o700); } catch { /* best-effort (umask) */ }
  let id = snapIdNow();
  if (fs.existsSync(path.join(root, id))) id = `${id}-${randomUUID().slice(0, 8)}`; // collision même ms
  const snapDir = path.join(root, id);
  fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(snapDir, 0o700); } catch { /* best-effort */ }
  const files = {};  // { path: size } — compat manifest existant
  const sha256 = {}; // { path: hex sha256 }
  const copyFile = (src, rel) => {
    const dst = path.join(snapDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    const buf = fs.readFileSync(src);
    const tmp = `${dst}.tmp-${randomUUID()}`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, dst);
    fs.chmodSync(dst, 0o600);
    files[rel] = buf.length;
    sha256[rel] = createHash('sha256').update(buf).digest('hex');
  };
  // 1. state.db — copie cohérente via VACUUM INTO (2e connexion ; la connexion principale du
  //    serveur peut être en pleine tx WAL, d'où le busy_timeout). Le schéma (user_version) est
  //    lu sur cette même connexion pour le manifest.
  let schemaVersion = 0;
  const dbPath = path.join(dir, 'state.db');
  if (fs.existsSync(dbPath)) {
    const snapDb = path.join(snapDir, 'state.db');
    const con = new DatabaseSync(dbPath);
    try {
      con.exec('PRAGMA busy_timeout=5000');
      con.prepare('VACUUM INTO ?').run(snapDb); // bind param — pas d'injection de chemin
      schemaVersion = Number(con.prepare('PRAGMA user_version').get().user_version) || 0;
    } finally {
      try { con.close(); } catch { /* ignore */ }
    }
    try { fs.chmodSync(snapDb, 0o600); } catch { /* best-effort */ }
    files['state.db'] = fs.statSync(snapDb).size;
    sha256['state.db'] = sha256File(snapDb);
  }
  // 2. data/*.json restants (sauf sessions.json — P2.10b — et cron-executions.json — P5.2 : les
  //    exécutions vivent dans state.db, déjà snapshotté via VACUUM INTO ci-dessus ; le fichier
  //    .migrated-<ts> éventuel ne finit pas par .json → jamais copié non plus)
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { ents = []; }
  for (const e of ents) {
    if (!e.isFile() || !e.name.endsWith('.json') || e.name.startsWith('.')) continue;
    if (e.name === 'sessions.json') continue; // P2.10b — jamais de sessions.json snapshotté
    if (e.name === 'cron-executions.json') continue; // P5.2 — table cron_executions dans state.db (snapshotté)
    copyFile(path.join(dir, e.name), e.name);
  }
  // 3. profils : profiles/<name>/memory/** + profiles/<name>/SOUL.md
  const profilesRoot = path.join(ctx.config.homeDir, 'profiles');
  let subs = [];
  try { subs = fs.readdirSync(profilesRoot, { withFileTypes: true }); } catch { subs = []; }
  for (const p of subs) {
    if (!p.isDirectory() || !RE_ID.test(p.name)) continue;
    const pdir = path.join(profilesRoot, p.name);
    copyTreeInto(path.join(pdir, 'memory'), `profiles/${p.name}/memory`, copyFile, 0, { n: 0, max: 200, maxSize: 2 * 1024 * 1024 });
    const soul = path.join(pdir, 'SOUL.md');
    try {
      const st = fs.statSync(soul);
      if (st.isFile() && st.size <= 2 * 1024 * 1024) copyFile(soul, `profiles/${p.name}/SOUL.md`);
    } catch { /* SOUL.md absent : rien à copier */ }
    if (Object.keys(files).length > 2000) break; // plafond dur anti-dossier énorme
  }
  // 4. manifest.json — écrit EN DERNIER (sa présence = snapshot complet), atomique 0600
  const manifest = {
    appVersion: appVersionOf(ctx),
    schemaVersion,
    createdAt: new Date().toISOString(),
    reason: String(reason || 'manual').slice(0, 120),
    files,  // { path: size }
    sha256, // { path: hex } — P5.1 : vérifié au restore (422 si invalide)
  };
  const mtmp = `${path.join(snapDir, 'manifest.json')}.tmp-${randomUUID()}`;
  fs.writeFileSync(mtmp, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  fs.chmodSync(mtmp, 0o600);
  fs.renameSync(mtmp, path.join(snapDir, 'manifest.json'));
  try { fs.chmodSync(path.join(snapDir, 'manifest.json'), 0o600); } catch { /* best-effort */ }
  // 5. rotation (jamais le snapshot en cours d'écriture, ni keepSourceId — P0-2 : le snapshot
  //    source d'un restore en cours, protégé le temps qu'applySnapshot le lise)
  rotateSnapshots(ctx, id, keepSourceId);
  return { id, dir: `${SNAPSHOT_DIR}/${id}`, reason: manifest.reason, files: Object.keys(files) };
}

// P5.1 — liste les snapshots (plus récent d'abord) :
// [{ id, createdAt, appVersion, schemaVersion, reason, size, manifestOk }]
// manifestOk = manifest lisible + chaque fichier listé présent avec la bonne taille
// (le sha256 complet n'est vérifié qu'au restore, la liste reste bon marché).
export function listSnapshots(ctx) {
  const root = path.join(dataDir(ctx), SNAPSHOT_DIR);
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && RE_SNAP_ID.test(e.name))
      .map((e) => e.name);
  } catch { return []; }
  names.sort().reverse(); // plus récent d'abord (ts ISO)
  return names.map((id) => {
    const snapDir = path.join(root, id);
    const m = readManifest(path.join(snapDir, 'manifest.json'));
    let manifestOk = false;
    if (m && m.files && typeof m.files === 'object' && !Array.isArray(m.files)) {
      manifestOk = true;
      for (const [rel, sz] of Object.entries(m.files)) {
        try {
          const st = fs.statSync(path.join(snapDir, rel));
          if (!st.isFile() || st.size !== sz) { manifestOk = false; break; }
        } catch { manifestOk = false; break; }
      }
    }
    return {
      id,
      createdAt: m && typeof m.createdAt === 'string' ? m.createdAt : null,
      appVersion: m && typeof m.appVersion === 'string' ? m.appVersion : '',
      schemaVersion: m && Number.isInteger(m.schemaVersion) ? m.schemaVersion : null,
      reason: m && typeof m.reason === 'string' ? m.reason : '',
      size: dirSize(snapDir),
      manifestOk,
    };
  });
}

// P5.1 — manifest du snapshot le plus récent VALIDE (null si aucun). Utilisé au boot par
// server.js pour détecter un changement de version de l'app (déclencheur app-upgrade).
// F3 (verify-p5c) — on parcourt les dossiers du plus récent au plus ancien et on retourne le
// PREMIER manifest lisible : un dossier « fantôme » (snapshot interrompu avant l'écriture du
// manifest, dossier le plus récent sans manifest) ne masque plus les snapshots valides plus
// anciens (sinon app-upgrade indétectable, et pire : un fantôme renvoyait null).
export function latestSnapshotManifest(ctx) {
  const root = path.join(dataDir(ctx), SNAPSHOT_DIR);
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && RE_SNAP_ID.test(e.name))
      .map((e) => e.name);
  } catch { return null; }
  names.sort().reverse(); // plus récent d'abord (ts ISO)
  for (const n of names) {
    const m = readManifest(path.join(root, n, 'manifest.json'));
    if (m) return m; // premier manifest lisible en partant du plus récent
  }
  return null; // aucun snapshot avec manifest (que des fantômes ou rien)
}

// P5.1 — vérifie l'intégrité sha256 d'un snapshot : retourne le 1er chemin invalide, sinon null.
function verifySnapshotIntegrity(snapDir, manifest) {
  const files = manifest && manifest.files;
  const hashes = manifest && manifest.sha256;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return '(manifest sans files)';
  if (!hashes || typeof hashes !== 'object' || Array.isArray(hashes)) return '(manifest sans sha256)';
  for (const [rel, sz] of Object.entries(files)) {
    const f = path.join(snapDir, rel);
    let st;
    try { st = fs.statSync(f); } catch { return rel; }
    if (!st.isFile() || st.size !== sz) return rel;
    if (typeof hashes[rel] !== 'string' || sha256File(f) !== hashes[rel]) return rel;
  }
  return null;
}

// P5.1 — applique un snapshot comme un restore : écriture des fichiers (atomique 0600), reload
// des stores en mémoire (gateway/pairing via le hook ctx.gatewayReloadFromDisk, settings/teams/
// projects depuis les fichiers écrits), puis sessions+entries upsertées depuis state.db du
// snapshot via le store. state.db lui-même n'est JAMAIS écrasé (base live ouverte en WAL) :
// les sessions passent par le store (insertSession en UNE tx, ou saveSession meta + upsertEntry).
// F5 (verify-p5c) — sémantique de applySnapshot :
//   - teams/projects/settings/gateway/pairing/profils… = REMPLACEMENT (les fichiers du snapshot
//     écrasent les fichiers live, puis les stores en mémoire sont rechargés depuis le disque) ;
//   - sessions + entries = MERGE (upsert via le store depuis state.db du snapshot : une session
//     existante en live garde ses entries courantes, seules les entries du snapshot sont
//     upsertées par id) ;
//   - state.db, manifest.json, sessions.json, cron-executions.json = JAMAIS écrits (state.db
//     live source unique, cron_executions dans state.db) ;
//   - gateway-outbox.json = JAMAIS écrit non plus (F2, verify-p5c) : l'outbox LIVE est
//     autoritaire — un message déjà 'sent' en live ne doit JAMAIS repasser 'pending' (sinon
//     double envoi au prochain tick du poller). La copie présente dans le snapshot ne sert
//     qu'à la forensics ; les statuts live sont donc conservés tels quels pour tous les ids.
function applySnapshot(ctx, snapDir, manifest) {
  const dir = dataDir(ctx);
  const restored = { dataFiles: 0, profileFiles: 0, sessions: 0, entries: 0, gatewayReloaded: false, pairingReloaded: false };
  const files = manifest.files || {};
  for (const rel of Object.keys(files)) {
    // P5.2 — cron_executions vit dans state.db (jamais restauré fichier par fichier : la table
    // n'est pas touchée par le restore d'un snapshot, state.db live n'est jamais écrasé)
    // F2 (verify-p5c) — gateway-outbox.json exclu : l'outbox live (statuts 'sent' compris) est
    // conservé, aucun message déjà livré n'est renvoyé (anti double envoi).
    if (rel === 'state.db' || rel === 'manifest.json' || rel === 'sessions.json' || rel === 'cron-executions.json' || rel === 'gateway-outbox.json') continue;
    const src = path.join(snapDir, rel);
    // destination : profiles/… → homeDir, sinon dataDir ; segments validés (safeJoin : pas de « .. »)
    const root = rel.startsWith('profiles/') ? ctx.config.homeDir : dir;
    const dst = safeJoin(root, rel);
    const buf = fs.readFileSync(src);
    writeAtomic0600(dst, buf);
    if (rel.startsWith('profiles/')) restored.profileFiles++;
    else restored.dataFiles++;
  }
  // reload gateway/pairing en mémoire via le hook (même contrat que le restore de bundle, p3c)
  if (typeof ctx.gatewayReloadFromDisk === 'function') {
    try {
      const r = ctx.gatewayReloadFromDisk() || {};
      restored.gatewayReloaded = Boolean(r.gateway);
      restored.pairingReloaded = Boolean(r.pairing);
    } catch (e) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`snapshot.restore: gatewayReloadFromDisk a échoué: ${String((e && e.message) || e).slice(0, 120)}`);
      }
    }
  }
  // settings/teams/projects : rechargés EN MÉMOIRE depuis les fichiers écrits (même règle que le restore)
  if (files['settings.json'] && typeof ctx.store.getSettings === 'function') {
    const parsed = readJsonSafe(path.join(dir, 'settings.json'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const live = ctx.store.getSettings();
      if (live && typeof live === 'object') {
        for (const k of Object.keys(live)) delete live[k];
        Object.assign(live, parsed);
      }
    }
  }
  for (const [key, file] of [['teams', 'teams.json'], ['projects', 'projects.json']]) {
    if (!files[file]) continue;
    const parsed = readJsonSafe(path.join(dir, file));
    const arr = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed[key]) ? parsed[key] : null;
    const listFn = key === 'teams' ? 'listTeams' : 'listProjects';
    const saveFn = key === 'teams' ? 'saveTeam' : 'saveProject';
    const delFn = key === 'teams' ? 'deleteTeam' : 'deleteProject';
    if (!arr || typeof ctx.store[listFn] !== 'function' || typeof ctx.store[saveFn] !== 'function') continue;
    const wanted = new Set(arr.map((x) => x && x.id != null ? String(x.id) : null).filter(Boolean));
    for (const x of ctx.store[listFn]()) {
      if (x && x.id != null && !wanted.has(String(x.id)) && typeof ctx.store[delFn] === 'function') ctx.store[delFn](x.id);
    }
    for (const x of arr) ctx.store[saveFn](x);
  }
  // sessions + entries depuis state.db du snapshot (connexion lecture seule) → upsert via le store
  const snapDb = path.join(snapDir, 'state.db');
  if (fs.existsSync(snapDb) && ctx.store && typeof ctx.store.insertSession === 'function') {
    const con = new DatabaseSync(snapDb, { readOnly: true });
    try {
      const rows = con.prepare('SELECT id, meta FROM sessions ORDER BY rowid').all();
      for (const row of rows) {
        let s = {};
        try { s = row.meta ? JSON.parse(row.meta) : {}; } catch { s = {}; }
        if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
        s.id = row.id;
        const entries = con.prepare('SELECT data FROM entries WHERE session_id = ? ORDER BY seq').all(row.id)
          .map((r) => { try { return JSON.parse(r.data); } catch { return null; } })
          .filter(Boolean);
        const exists = typeof ctx.store.getSession === 'function' && !!ctx.store.getSession(row.id);
        if (exists) {
          const { entries: _e, ...meta } = s;
          ctx.store.saveSession(meta); // meta-only (pas de resync qui viderait les entries courantes)
          if (typeof ctx.store.upsertEntry === 'function') {
            for (const e of entries) ctx.store.upsertEntry(row.id, e);
          }
        } else {
          s.entries = entries;
          ctx.store.insertSession(s); // mode db : UNE tx (meta + resync complet des entries)
        }
        restored.sessions++;
        restored.entries += entries.length;
      }
      // notes de l'agent (table notes, migration v6) : upsert par id ; un snapshot plus ancien que
      // la v6 n'a pas de table notes → rien à restaurer. Une note invalide est ignorée (comptée).
      const hasNotes = con.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get();
      if (hasNotes && ctx.store.db) {
        restored.notes = 0;
        restored.notesSkipped = 0;
        for (const r of con.prepare('SELECT * FROM notes ORDER BY created_at, id').all()) {
          try { upsertNoteFromExport(ctx.store.db, noteFromRow(r)); restored.notes++; } catch { restored.notesSkipped++; }
        }
      }
    } finally {
      try { con.close(); } catch { /* ignore */ }
    }
  }
  return restored;
}

/* ================= F13(c) — headers masqués (••••••) du bundle ================= */

// Même règle que l'import d'outils (preserveMaskedHeaders de src/features/tools.js) : dans le
// bundle exporté, un header sensible vaut le masque « •••••• » (jamais le secret). Au restore,
// un header masqué reprend la valeur EXISTANTE dans tools.json (match par id, sinon par name) :
// jamais « •••••• » persisté — l'outil HTTP authentifié reste fonctionnel après le restore.
function keepMaskedHeadersFromDisk(toolsData, toolsFile) {
  let kept = 0;
  if (!toolsData || typeof toolsData !== 'object') return { data: toolsData, kept };
  const existing = readJsonSafe(toolsFile);
  const prevArr = Array.isArray(existing) ? existing : existing && Array.isArray(existing.tools) ? existing.tools : [];
  const byId = new Map();
  const byName = new Map();
  for (const t of prevArr) {
    if (!t || typeof t !== 'object') continue;
    if (t.id != null) byId.set(String(t.id), t);
    if (t.name != null) byName.set(String(t.name), t);
  }
  const prevHeaders = (t) =>
    t && t.http && typeof t.http === 'object' && t.http.headers &&
    typeof t.http.headers === 'object' && !Array.isArray(t.http.headers) ? t.http.headers : null;
  const mergeOne = (t) => {
    if (!t || typeof t !== 'object' || !t.http || typeof t.http !== 'object' ||
        !t.http.headers || typeof t.http.headers !== 'object' || Array.isArray(t.http.headers)) return t;
    const prev = byId.get(String(t.id || '')) || byName.get(String(t.name || '')) || null;
    const ph = prev ? prevHeaders(prev) : null;
    if (!ph) return t;
    let changed = false;
    const headers = { ...t.http.headers };
    for (const [k, v] of Object.entries(headers)) {
      if (v === MASKED && typeof ph[k] === 'string') { headers[k] = ph[k]; kept++; changed = true; }
    }
    return changed ? { ...t, http: { ...t.http, headers } } : t;
  };
  const arr = Array.isArray(toolsData) ? toolsData : Array.isArray(toolsData.tools) ? toolsData.tools : null;
  if (!arr) return { data: toolsData, kept };
  const mapped = arr.map(mergeOne);
  return { data: Array.isArray(toolsData) ? mapped : { ...toolsData, tools: mapped }, kept };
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
    if (b.data.notes !== undefined) {
      // notes de l'agent : revalidées une à une AVANT toute écriture (mêmes contrôles qu'à la
      // création : profil, id, titre, corps, tags, pas de secret ni de caractère invisible)
      if (!Array.isArray(b.data.notes)) throw new HttpError(400, 'bad_request', 'data.notes doit être un tableau');
      if (b.data.notes.length > MAX.notes) throw new HttpError(400, 'bad_request', "trop d'éléments dans data.notes");
      b.data.notes.forEach((n, i) => {
        try { normalizeExportedNote(n); } catch (e) {
          throw new HttpError(400, 'bad_request', `data.notes[${i}] : ${String((e && e.message) || e).slice(0, 160)}`);
        }
      });
      out.data.notes = b.data.notes;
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
    auditCall(ctx, c.ip, 'backup.export', '-', `sessions:${sessions},notes:${(bundle.data.notes || []).length},profiles:${bundle.profiles.length},skills:${bundle.skills.length}`);
    const date = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    c.res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="vibecodeweb-backup-${date}.json"`,
    });
    c.res.end(JSON.stringify(bundle, null, 2));
  }));

  // POST /api/backup/restore — snapshot d'abord, puis réécrit les fichiers (atomique 0600) +
  // upsert le store en mémoire (rechargé depuis les fichiers restaurés, F13/B8)
  // maxBody rehaussé : un vrai bundle (transcripts) dépasse le plafond par défaut de 1 MiB
  ctx.app.post('/api/backup/restore', wrap(ctx, 'POST', '/api/backup/restore', async (c) => {
    const v = validateBundle(c.body, ctx); // H1 : revalidation complète (workdir sandbox, ids, existence)
    const dir = dataDir(ctx);
    const restored = { dataFiles: 0, sessions: 0, teams: 0, projects: 0, profiles: 0, skills: 0, vibeAgents: 0, maskedHeadersKept: 0, gatewayReloaded: false, pairingReloaded: false };

    // F13(a) + P5.1(b) — SNAPSHOT AUTOMATIQUE D'ABORD (audit B8) : createSnapshot — copie des
    // data/*.json + profils mémoire/SOUL.md + state.db (VACUUM INTO) dans
    // data/state-snapshots/<ts>/ + manifest complet (sha256, appVersion, schemaVersion) +
    // rotation (5 derniers), AVANT toute écriture. Échec du snapshot → erreur (fail-closed) :
    // jamais de restore sans filet.
    const snapshot = createSnapshot(ctx, 'pre-restore');

    // fichiers data/*.json (P2.10b : sessions.json EXCLU — les sessions passent par le store,
    // state.db = source unique en mode db ; pairing.json inclus — audit B8)
    const fileFor = { teams: 'teams.json', projects: 'projects.json', settings: 'settings.json', tools: 'tools.json', cron: 'cron.json', kanban: 'kanban.json', gateway: 'gateway.json', pairing: 'pairing.json' };
    for (const [key, file] of Object.entries(fileFor)) {
      if (v.data[key] === undefined) continue;
      let content = v.data[key];
      if (key === 'tools') {
        // F13(c) — headers masqués « •••••• » du bundle → valeur existante de tools.json
        // (même règle que l'import d'outils) : le secret n'est JAMAIS perdu par un restore.
        const r = keepMaskedHeadersFromDisk(content, path.join(dir, file));
        content = r.data;
        restored.maskedHeadersKept += r.kept;
      }
      writeAtomic0600(path.join(dir, file), JSON.stringify(content, null, 2));
      restored.dataFiles++;
    }
    // p3c (audit B8) — RECHARGEMENT EN MÉMOIRE des stores features gateway/pairing via le hook
    // exposé par src/features/gateway.js (commit c06a70b) : après writeAtomic0600 de
    // data/gateway.json + data/pairing.json, les stores EN MÉMOIRE de la feature gateway
    // garderaient sinon leur ancien contenu et le prochain persist() (poll, toggle, mapping de
    // chat, approve/reject pairing) RÉÉCRirait les fichiers restaurés avec l'ancien état. Le hook
    // recharge gateway.json + pairing.json depuis le disque SANS persister (mutation in place :
    // toutes les closures voient le nouvel état). Hook absent (feature gateway non chargée) :
    // on ne fait rien, pas d'erreur. Compteurs gatewayReloaded/pairingReloaded dans la réponse
    // pour l'observabilité + l'audit.
    if (typeof ctx.gatewayReloadFromDisk === 'function') {
      try {
        const r = ctx.gatewayReloadFromDisk() || {};
        restored.gatewayReloaded = Boolean(r.gateway);
        restored.pairingReloaded = Boolean(r.pairing);
      } catch (e) {
        // fail-closed doux : les fichiers sont déjà restaurés sur disque, on signale juste le warn
        if (ctx.logger && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn(`backup.restore: gatewayReloadFromDisk a échoué: ${String((e && e.message) || e).slice(0, 120)}`);
        }
      }
    }
    // P2.10b — sessions restaurées VIA LE STORE, jamais d'écriture de sessions.json, et EN
    // TRANSACTION (vérifié) : session inconnue → insertSession(s) (mode db : UNE transaction =
    // upsert meta + resync complet des entries) ; session existante → saveSession meta-only
    // (tx, pas de resync qui viderait les entries courantes) puis upsertEntry par entry
    // (dédup par entry.id, UNE tx chacune).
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
    // notes de l'agent : upsert par id dans state.db (les notes absentes du bundle sont gardées,
    // même règle que les sessions)
    if (v.data.notes && ctx.store && ctx.store.db) {
      restored.notes = 0;
      for (const n of v.data.notes) {
        upsertNoteFromExport(ctx.store.db, n);
        restored.notes++;
      }
    }
    // F13(b) — RECHARGEMENT EN MÉMOIRE des stores JSON du store principal depuis les fichiers
    // restaurés (audit B8 : sinon le prochain persist d'un poller/mutation réécrirait les
    // fichiers restaurés avec l'état d'avant) :
    //  - settings : l'objet live renvoyé par getSettings() est remplacé EN PLACE (les
    //    lecteurs qui tiennent la référence voient l'état restauré immédiatement) ;
    //  - teams/projects : synchronisation complète (les entrées absentes du bundle sont
    //    supprimées de la mémoire, comme du fichier) ;
    //  - sessions : upsert ci-dessus (state.db = source unique).
    // Le champ restartRequired reste présent pour compat UI (les stores features
    // cron/tools ne se rechargeant qu'au boot, un redémarrage reste conseillé).
    // p3c : gateway/pairing, eux, sont rechargés en mémoire juste après l'écriture des
    // fichiers data via ctx.gatewayReloadFromDisk (voir plus haut).
    if (v.data.settings && typeof ctx.store.getSettings === 'function') {
      const live = ctx.store.getSettings();
      if (live && typeof live === 'object') {
        for (const k of Object.keys(live)) delete live[k];
        Object.assign(live, v.data.settings);
      }
    }
    if (v.data.teams && typeof ctx.store.listTeams === 'function') {
      const wanted = new Set(v.data.teams.map((t) => t && t.id != null ? String(t.id) : null).filter(Boolean));
      for (const t of ctx.store.listTeams()) {
        if (t && t.id != null && !wanted.has(String(t.id)) && typeof ctx.store.deleteTeam === 'function') ctx.store.deleteTeam(t.id);
      }
      for (const t of v.data.teams) { ctx.store.saveTeam(t); restored.teams++; }
    }
    if (v.data.projects && typeof ctx.store.listProjects === 'function') {
      const wanted = new Set(v.data.projects.map((p) => p && p.id != null ? String(p.id) : null).filter(Boolean));
      for (const p of ctx.store.listProjects()) {
        if (p && p.id != null && !wanted.has(String(p.id)) && typeof ctx.store.deleteProject === 'function') ctx.store.deleteProject(p.id);
      }
      for (const p of v.data.projects) { ctx.store.saveProject(p); restored.projects++; }
    }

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

    auditCall(ctx, c.ip, 'backup.restore', '-', JSON.stringify(restored) + ` snapshot:${snapshot.dir}`);
    sendJson(c.res, 200, {
      ok: true,
      restored,
      // F13(a) + P5.1 — snapshot pris AVANT le restore (data/state-snapshots/<ts>/ + manifest)
      snapshot: snapshot.dir,
      // champ gardé pour compat UI (public/app.js) : les stores des features
      // cron/gateway/tools ne se rechargent qu'au boot, un redémarrage reste conseillé
      // pour prendre l'intégralité du bundle en compte
      restartRequired: true,
    });
  }), { maxBody: 64 * 1024 * 1024 }); // bundle de backup : 64 MiB max

  /* ---------- P5.1 — routes snapshots (auth + CSRF + audit via wrap) ---------- */

  // GET /api/snapshots → { snapshots:[{ id, createdAt, appVersion, schemaVersion, reason, size, manifestOk }] }
  ctx.app.get('/api/snapshots', wrap(ctx, 'GET', '/api/snapshots', async (c) => {
    const snapshots = listSnapshots(ctx);
    auditCall(ctx, c.ip, 'snapshots.list', '-', `count:${snapshots.length}`); // jamais de contenu
    sendJson(c.res, 200, { snapshots });
  }));

  // POST /api/snapshots — création manuelle (body optionnel { reason }) → 201 { ok, snapshot }
  ctx.app.post('/api/snapshots', wrap(ctx, 'POST', '/api/snapshots', async (c) => {
    const reason = c.body && typeof c.body.reason === 'string' && c.body.reason.trim()
      ? c.body.reason.trim().slice(0, 120)
      : 'manual';
    const snap = createSnapshot(ctx, reason);
    const summary = listSnapshots(ctx).find((s) => s.id === snap.id) ||
      { id: snap.id, dir: snap.dir, reason: snap.reason };
    auditCall(ctx, c.ip, 'snapshot.create', snap.id, `reason:${snap.reason},files:${snap.files.length}`); // ids/tailles seulement
    sendJson(c.res, 201, { ok: true, snapshot: summary });
  }));

  // POST /api/snapshots/:id/restore — vérifie les sha256 du manifest (422 si invalide), prend un
  // snapshot pre-restore, puis applique le snapshot (fichiers + reload stores via le hook +
  // sessions upsertées via le store). 404 si id inconnu (id validé RE_SNAP_ID : jamais de
  // path traversal). P0-2 : le pre-restore passe l'id source en keepId de sa rotation (sinon
  // la rotation supprimait le source s'il était le plus ancien, AVANT application → ENOENT).
  ctx.app.post('/api/snapshots/:id/restore', wrap(ctx, 'POST', '/api/snapshots/:id/restore', async (c) => {
    const id = String(c.params.id || '');
    if (!RE_SNAP_ID.test(id)) throw new HttpError(404, 'not_found', 'snapshot inconnu');
    const root = path.join(dataDir(ctx), SNAPSHOT_DIR);
    if (!fs.existsSync(root)) throw new HttpError(404, 'not_found', 'snapshot inconnu');
    const snapDir = path.join(root, id);
    let real;
    try { real = fs.realpathSync(snapDir); } catch { throw new HttpError(404, 'not_found', 'snapshot inconnu'); }
    const rootReal = fs.realpathSync(root);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new HttpError(404, 'not_found', 'snapshot inconnu'); // défense en profondeur
    }
    const manifest = readManifest(path.join(snapDir, 'manifest.json'));
    if (!manifest) throw new HttpError(404, 'not_found', 'snapshot sans manifest');
    // intégrité sha256 AVANT toute mutation (fail-closed) → 422 si un fichier est invalide
    const bad = verifySnapshotIntegrity(snapDir, manifest);
    if (bad) {
      throw new HttpError(422, 'integrity', `intégrité du snapshot rompue (taille/sha256 invalide: ${String(bad).slice(0, 80)})`);
    }
    // filet : snapshot de l'état courant AVANT le restore (même règle que POST /api/backup/restore).
    // P0-2 — l'id source est passé en keepId de la rotation : createSnapshot('pre-restore')
    // rotate (SNAPSHOT_KEEP plus récents gardés) et, sans cette protection, supprimait le
    // snapshot source s'il était le plus ancien AVANT qu'applySnapshot ne le lise → ENOENT (500)
    // + perte définitive. La protection ne vaut que pour CETTE rotation : au snapshot suivant,
    // la rotation normale reprendra ses droits (le source aura été appliqué entre-temps).
    const pre = createSnapshot(ctx, 'pre-restore', id);
    const restored = applySnapshot(ctx, snapDir, manifest);
    auditCall(ctx, c.ip, 'snapshot.restore', id, `files:${restored.dataFiles + restored.profileFiles},sessions:${restored.sessions},pre:${pre.id}`); // ids/tailles seulement
    sendJson(c.res, 200, { ok: true, restored, snapshot: pre.dir, source: id });
  }));
}
