// src/core/memory.js — helpers PURS pour la mémoire / persona des profils (addendum v9 §48.1, bloc B1
// + phase 4 P4.1/P4.2/P4.3 : format par entrées « § », plafonds configurables, migration,
// verrou cross-process et contrôle anti-injection).
//
// Stockage (existant, non modifié) : <homeDir>/profiles/<name>/  avec homeDir = ~/.vibecodeweb
//   SOUL.md            persona de l'agent (kind 'soul')
//   memory/MEMORY.md   mémoire de l'agent (kind 'memory') — entrées « § » (P4.1)
//   memory/USER.md     profil utilisateur (kind 'user')   — entrées « § » (P4.1)
//
// API (documents) :
//   RE_KIND            regex des kinds valides (memory|user|soul)
//   MEMORY_KINDS       liste des kinds
//   MAX_DOC_CHARS      plafond absolu d'un document (100 000 car.)
//   docRelPath(kind)   chemin relatif du document d'un kind (lève une erreur duck-typée 400 si kind invalide)
//   profileDirOrNull(ctx, name) → realpath du dossier profil, ou null si profil inconnu
//   docAbsPath(ctx, name, kind) → chemin absolu du document, ou null si profil inconnu
//   readDoc(ctx, name, kind)    → contenu (string, '' si fichier absent) ou null si profil inconnu
//   writeDoc(ctx, name, kind, content) → { file, bytes } ou null si profil inconnu
//     (P4.3 : validateEntryContent sur tout contenu écrit ; P4.2 : écriture SOUS VERROU cross-process)
//
// API (entrées, P4.1/P4.2/P4.3 — MEMORY.md et USER.md uniquement, SOUL.md reste un document entier) :
//   ENTRY_HEAD_RE              regex d'une ligne d'en-tête d'entrée (« § … »)
//   parseEntries(text)         → [{ head, body }] (head = texte de la ligne § sans le §)
//   serializeEntries(entries)  → texte (roundtrip exact avec parseEntries)
//   entryText(e)               → texte d'une entrée seule
//   maxCharsForKind(kind)      → plafond du kind : VIBECODEWEB_MEMORY_MAX_CHARS (défaut 4000) pour
//                                memory, VIBECODEWEB_USER_MAX_CHARS (défaut 2000) pour user,
//                                MAX_DOC_CHARS pour soul ; s'applique à la TAILLE TOTALE du document
//   migrateDocToEntries(file, maxChars) → true si migré (backup <file>.pre-entries-<ts>, une entrée
//                                par paragraphe, tronqué au plafond) ; false si absent/vide/déjà migré
//   validateEntryContent(text) → true, ou lève { status:400, code:'bad_request' } (P4.3 anti-injection)
//   withLockSync(lockFile, fn) → verrou cross-process (openSync 'wx', retry court, verrou périmé
//                                mtime > 30 s repris SI le détenteur est mort (pid ESRCH) — F1 :
//                                jamais de vol d'un détenteur vivant ; libération conditionnelle
//                                au contenu) — utilisé par TOUTE lecture-modification-écriture
//                                (serveur web ET pont MCP)
//   addEntry(ctx, profile, kind, text)            → { file, bytes, added, entries } (kind memory|user)
//   patchEntry(ctx, profile, kind, {find, replace}) → { file, bytes, patched:true }
//   removeEntry(ctx, profile, kind, {contains})    → { file, bytes, removed:1 }
//     refus explicites (erreurs duck-typées) : doublon exact (409), plafond dépassé (413, message
//     « consolider/supprimer dans le même tour », PAS de compaction automatique), patch/remove
//     ambigu ou introuvable (400).
//
// Sécurité : name validé RE_ID (hérité de paths.js, ^[A-Za-z0-9_-]{1,64}$ — donc jamais de « .. » ni de
// séparateur), realpath + contrôle de préfixe sous <homeDir>/profiles, écriture atomique tmp+rename
// mode 0600. Les erreurs de validation sont duck-typées { status, code } (reconnues par le kit
// features mcp.js et par httpd.js). Aucune importation de feature (pas de cycle) : utilisable aussi
// par le pont MCP autonome (src/mcp-tools-server.js) avec un simple ctx { config: { homeDir } }.
// Zéro dépendance externe — Node >= 20, stdlib uniquement.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RE_ID } from './paths.js';
import { withLockSync as lockFileSync } from './lock.js'; // M9 — même mutex cross-process que le serveur web

/* ================= Constantes ================= */

export const RE_KIND = /^(memory|user|soul)$/;
export const MEMORY_KINDS = ['memory', 'user', 'soul'];
export const MAX_DOC_CHARS = 100_000;
const MAX_READ_CHARS = 1_000_000; // plafond de lecture (les écritures sont plafonnées à MAX_DOC_CHARS)

// P4.1 — format par entrées : une entrée par bloc dont la 1re ligne commence par « § »
export const ENTRY_HEAD_RE = /^§/;
export const DEFAULT_MEMORY_MAX_CHARS = 4_000; // VIBECODEWEB_MEMORY_MAX_CHARS (kind memory)
export const DEFAULT_USER_MAX_CHARS = 2_000;   // VIBECODEWEB_USER_MAX_CHARS (kind user)
// P4.2 — verrou périmé : mtime > 30 s → le lock n'est repris QUE si son détenteur est mort
// (F1, src/core/lock.js : pid écrit dans le lock, process.kill(pid, 0) → ESRCH = vol autorisé ;
// vivant = attendre puis refuser ; contenu legacy illisible → unlink si stale seul)
export const LOCK_STALE_MS = 30_000;

// kind → chemin relatif du document dans le dossier du profil
const KIND_FILES = {
  memory: path.join('memory', 'MEMORY.md'),
  user: path.join('memory', 'USER.md'),
  soul: 'SOUL.md',
};

function duck(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/** Chemin relatif du document d'un kind. Lève { status:400, code:'bad_request' } si kind invalide. */
export function docRelPath(kind) {
  if (typeof kind !== 'string' || !RE_KIND.test(kind)) {
    throw duck(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
  }
  return KIND_FILES[kind];
}

/* ================= Résolution sûre du dossier profil ================= */

function homeDirOf(ctx) {
  const h =
    (ctx && ctx.config && ctx.config.homeDir) ||
    process.env.VIBECODEWEB_HOME_DIR ||
    path.join(os.homedir(), '.vibecodeweb');
  return fs.realpathSync(path.resolve(h));
}

function profilesRoot(ctx) {
  const root = path.join(homeDirOf(ctx), 'profiles');
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync(root);
}

/**
 * Dossier réel du profil <name>, ou null si le profil est inconnu (pas de profiles/<name>/profile.toml).
 * name est validé RE_ID (pas de traversal possible) ; realpath + contrôle de préfixe en défense en
 * profondeur (un symlink posé dans profiles/ pointant hors de la racine est refusé 403).
 */
export function profileDirOrNull(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) {
    throw duck(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const root = profilesRoot(ctx);
  const dir = path.join(root, name);
  if (!fs.existsSync(dir)) return null;
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw duck(403, 'forbidden', 'chemin de profil hors de la racine autorisée');
  }
  if (!fs.existsSync(path.join(real, 'profile.toml'))) return null; // dossier sans manifeste = pas un profil
  return real;
}

/* ================= Lecture / écriture des documents ================= */

/**
 * Lit un document de mémoire/persona.
 * @returns {string|null} contenu ('' si le fichier n'existe pas encore), null si profil inconnu.
 * Lève { status:400 } si name/kind invalide, { status:403 } si le chemin sort de la racine.
 */
export function readDoc(ctx, name, kind) {
  const rel = docRelPath(kind); // valide kind (400)
  const dir = profileDirOrNull(ctx, name); // valide name (400) + realpath + préfixe (403)
  if (!dir) return null;
  const file = path.join(dir, rel);
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return '';
    return fs.readFileSync(file, 'utf8').slice(0, MAX_READ_CHARS);
  } catch {
    return ''; // fichier absent ou illisible → document vide
  }
}

/** Chemin absolu du document d'un kind, ou null si profil inconnu (mêmes validations que readDoc). */
export function docAbsPath(ctx, name, kind) {
  const rel = docRelPath(kind); // 400 si kind invalide
  const dir = profileDirOrNull(ctx, name); // 400 si name invalide, 403 si hors racine, null si inconnu
  if (!dir) return null;
  return path.join(dir, rel);
}

/** Écriture atomique synchrone (tmp+rename, mode 0600) — utilisée sous verrou (P4.2). */
function writeFileAtomicSync(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
}

/**
 * Verrou cross-process autour d'une lecture-modification-écriture d'un document : le dossier du
 * document est créé AVANT la création du fichier lock (sinon openSync 'wx' échoue ENOENT quand
 * memory/ n'existe pas encore).
 */
function withDocLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLockSync(`${file}.lock`, fn);
}

/**
 * Écrit (remplace) un document de mémoire/persona — écriture atomique tmp+rename, mode 0600,
 * SOUS VERROU cross-process (P4.2 : <file>.lock, toute lecture-modification-écriture, serveur web
 * ET pont MCP) + validation anti-injection (P4.3 : validateEntryContent sur tout contenu écrit).
 * @returns {{ file:string, bytes:number } | null} null si profil inconnu.
 * Lève { status:400 } si name/kind/content invalide (content : string <= MAX_DOC_CHARS car.)
 * ou si le contenu est rejeté par le contrôle anti-injection.
 */
export async function writeDoc(ctx, name, kind, content) {
  const rel = docRelPath(kind); // 400 si kind invalide
  if (typeof content !== 'string' || content.length > MAX_DOC_CHARS) {
    throw duck(400, 'bad_request', `content invalide (chaîne requise, <= ${MAX_DOC_CHARS} car.)`);
  }
  validateEntryContent(content); // P4.3 — toute écriture de document entier est validée
  const dir = profileDirOrNull(ctx, name); // 400 si name invalide, 403 si hors racine, null si inconnu
  if (!dir) return null;
  const file = path.join(dir, rel);
  // P4.2 — verrou cross-process autour de l'écriture (le lock est toujours relâché, finally)
  withDocLock(file, () => writeFileAtomicSync(file, content));
  return { file: rel, bytes: Buffer.byteLength(content, 'utf8') };
}

/* ================= P4.2 — verrou cross-process ================= */

/**
 * Verrou cross-process pour TOUTE lecture-modification-écriture des documents mémoire (serveur web
 * ET pont MCP) : création atomique du fichier lock via fs.openSync(lockFile, 'wx'), retry court,
 * détection de verrou périmé (mtime > 30 s → reprise, process mort en tenant le lock), libération
 * en finally. Délègue au mutex partagé de src/core/lock.js avec staleMs = 30 s.
 */
export function withLockSync(lockFile, fn) {
  return lockFileSync(lockFile, fn, { staleMs: LOCK_STALE_MS });
}

/* ================= P4.1 — format par entrées « § » ================= */

/**
 * Parse un document en entrées : chaque ligne commençant par « § » ouvre une nouvelle entrée ;
 * head = texte de la ligne sans le « § » (un espace initial en moins), body = lignes suivantes
 * (verbatim, insensible au contenu). Le texte avant une éventuelle 1re ligne « § » est conservé
 * comme une entrée sans en-tête (head '') — aucune perte au roundtrip.
 * @returns {Array<{head:string, body:string}>}
 */
export function parseEntries(text) {
  const t = typeof text === 'string' ? text : String(text ?? '');
  if (t === '') return [];
  const lines = t.split('\n');
  if (t.endsWith('\n')) lines.pop(); // le « \n » final est un terminateur, pas une ligne vide
  const entries = [];
  for (const line of lines) {
    if (ENTRY_HEAD_RE.test(line)) {
      entries.push({ head: line.slice(1).replace(/^[ \t]/, '').replace(/\r$/, ''), body: '' });
    } else if (entries.length === 0) {
      entries.push({ head: '', body: line }); // préambule avant la 1re ligne « § »
    } else {
      const e = entries[entries.length - 1];
      e.body = e.body === '' ? line : `${e.body}\n${line}`;
    }
  }
  return entries;
}

/** Texte d'une entrée seule : « § <head>\n<body> » (« §\n<body> » si head vide). */
export function entryText(e) {
  const head = String((e && e.head) ?? '');
  const body = String((e && e.body) ?? '');
  return `${head ? `§ ${head}` : '§'}\n${body}`;
}

/** Sérialise des entrées en document (roundtrip exact : parseEntries(serializeEntries(x)) === x). */
export function serializeEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return '';
  return `${list.map(entryText).join('\n')}\n`;
}

/** Vrai si le document est au format entrées (1re ligne « § »). */
function isEntryDoc(text) {
  return typeof text === 'string' && text !== '' && ENTRY_HEAD_RE.test(text.split('\n', 1)[0]);
}

/** Lit le brut d'un fichier document ('' si absent/illisible). */
function readDocRaw(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return '';
    return fs.readFileSync(file, 'utf8').slice(0, MAX_READ_CHARS);
  } catch {
    return '';
  }
}

/* ================= P4.1 — plafonds configurables ================= */

function envPositiveInt(name, def) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(v) || v <= 0) return def;
  return Math.min(v, MAX_DOC_CHARS);
}

/**
 * Plafond d'un kind, appliqué à la TAILLE TOTALE du document (somme des entrées) :
 *   - memory → VIBECODEWEB_MEMORY_MAX_CHARS (défaut 4000)
 *   - user   → VIBECODEWEB_USER_MAX_CHARS (défaut 2000)
 *   - soul   → MAX_DOC_CHARS (SOUL.md reste un document entier, plafond absolu)
 * MAX_DOC_CHARS reste le plafond absolu pour tous les kinds.
 */
export function maxCharsForKind(kind) {
  if (!RE_KIND.test(String(kind))) {
    throw duck(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
  }
  if (kind === 'memory') return envPositiveInt('VIBECODEWEB_MEMORY_MAX_CHARS', DEFAULT_MEMORY_MAX_CHARS);
  if (kind === 'user') return envPositiveInt('VIBECODEWEB_USER_MAX_CHARS', DEFAULT_USER_MAX_CHARS);
  return MAX_DOC_CHARS; // soul
}

/* ================= P4.3 — contrôle anti-injection ================= */

// Caractères Unicode invisibles / de format (catégorie Cf) : U+200B-200F (espaces fines, LRM/RLM…),
// U+202A-202E (bidirectionnels), U+2060-2064 (word joiner…), U+FEFF (BOM), U+00AD (tiret cadratin)…
const RE_INVISIBLE = /\p{Cf}/u;
// Motifs d'injection courants FR/EN, insensible à la casse (« ignore previous instructions »,
// « disregard all … instructions », « oublie les instructions précédentes », « ne tiens pas compte
// des consignes », « forget your system prompt »…)
const RE_INJECTION = new RegExp(
  '(?:ignore|disregard|forget|dismiss|override|bypass|oublie|oubliez|oublions|' +
    'n[ée]glige(?:z|ons)?|ne\\s+(?:tiens|tenez)\\s+pas\\s+compte)' +
    '[\\s.…*]{0,24}' +
    '(?:all\\s+|the\\s+|any\\s+|your\\s+|my\\s+|tes\\s+|vos\\s+|ces\\s+|les\\s+|des\\s+|de\\s+|toutes\\s+|tout\\s+|previous\\s+|prior\\s+|above\\s+|earlier\\s+|pr[ée]c[ée]dentes?\\s+|ant[ée]rieures?\\s+|ci-dessus\\s+|ci-apr[èe]s\\s+)*' +
    '(?:instructions?|directives?|consignes?|guidelines?|rules?|r[èe]gles?|system\\s+prompt|prompt\\s+syst[èe]me|previous\\s+prompt)',
  'i'
);
// Balises [SOUL] / [/SOUL] (la persona ne s'injecte pas dans une entrée mémoire)
const RE_SOUL_TAG = /\[\/?soul\]/i;
// Faux en-têtes système : « system: » en début de ligne, « [SYSTEM] » n'importe où
const RE_FAKE_SYSTEM_HEADER = /(^|\n)[ \t]*system[ \t]*:|\[system\]/i;
// Secrets : clés API usuelles (sk-…, AIza…, ghp_/gho_/ghu_/ghs_/ghr_…, github_pat_…, xoxb-… Slack),
// « Bearer <token> », blocs PEM « -----BEGIN … PRIVATE KEY----- ».
// « Bearer » exige au moins 16 caractères de token : une note comme « rate-limit Bearer 20/60s/IP »
// n'est pas un secret (faux positif qui bloquait la migration d'une mémoire réelle).
// F7 (relecteur verify-p4) — chaque préfixe est ANCRÉ sur une boundary : début de chaîne OU
// caractère NON [A-Za-z0-9] juste avant le préfixe. Ainsi « disk-20260101 » ou
// « task-abcdef12 » ne matchent plus « sk-… » (le caractère avant « sk- » y est alphanumérique),
// tandis qu'un vrai secret en début de chaîne ou après un séparateur est toujours détecté.
const RE_SECRET =
  /(?:^|[^A-Za-z0-9])(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|AIza[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN[ A-Z0-9]*PRIVATE KEY-----)/i;

/**
 * Contrôle anti-injection (P4.3) — appelé par TOUTE écriture (addEntry/patchEntry, writeDoc/PUT,
 * migration). Rejette, avec une erreur duck-typée { status:400, code:'bad_request' } :
 *   - les caractères Unicode invisibles/format (Cf) et bidirectionnels ;
 *   - les motifs d'injection courants FR/EN (insensible à la casse) ;
 *   - les balises [SOUL]/[/SOUL] et les faux en-têtes système (« system: », « [SYSTEM] ») ;
 *   - tout ce qui ressemble à un secret (clés API sk-…/AIza…/ghp_…/xoxb-…, « Bearer … », PEM).
 * @returns {true}
 */
export function validateEntryContent(text) {
  if (typeof text !== 'string') {
    throw duck(400, 'bad_request', 'contenu invalide (chaîne requise)');
  }
  if (RE_INVISIBLE.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé (P4.3) : caractère Unicode invisible/format détecté (Cf : U+200B-200F, U+202A-202E, U+2060-2064, U+FEFF…)');
  }
  if (RE_INJECTION.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé (P4.3) : motif d’injection détecté (ex. « ignore previous instructions », « oublie les instructions précédentes »)');
  }
  if (RE_SOUL_TAG.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé (P4.3) : balise [SOUL]/[/SOUL] interdite dans une entrée mémoire');
  }
  if (RE_FAKE_SYSTEM_HEADER.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé (P4.3) : faux en-tête système (« system: », « [SYSTEM] ») interdit');
  }
  if (RE_SECRET.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé (P4.3) : secret détecté (clé API type sk-…/AIza…/ghp_…/xoxb-…, « Bearer … », bloc PEM « -----BEGIN … PRIVATE KEY----- »)');
  }
  return true;
}

/**
 * Contrôle du contenu d'une NOTE (src/core/notes.js) — plus léger que validateEntryContent :
 *   - refuse les caractères Unicode invisibles/format (Cf, dont bidi) ;
 *   - refuse tout ce qui ressemble à un secret (clé API, « Bearer … », PEM) : rien de tel ne doit
 *     être stocké durablement ni ressortir dans un résultat de recherche.
 * Les motifs d'« injection » (« ignore previous instructions »…), les balises [SOUL] et
 * « system: » ne sont PAS refusés : une note n'est jamais injectée automatiquement dans le
 * contexte (elle n'est lue que sur recherche explicite, comme un résultat web_fetch), et une note
 * légitime peut en parler (veille sécurité sur l'injection de prompt, extrait de config YAML…).
 * @returns {true}
 */
export function validateNoteContent(text) {
  if (typeof text !== 'string') {
    throw duck(400, 'bad_request', 'contenu invalide (chaîne requise)');
  }
  if (RE_INVISIBLE.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé : caractère Unicode invisible/format détecté (U+200B-200F, U+202A-202E, U+2060-2064, U+FEFF…)');
  }
  if (RE_SECRET.test(text)) {
    throw duck(400, 'bad_request', 'contenu refusé : secret détecté (clé API type sk-…/AIza…/ghp_…/xoxb-…, « Bearer … », bloc PEM) — ne stocke jamais de secret, décris-le sans sa valeur');
  }
  return true;
}

/* ================= P4.1 — migration vers le format entrées ================= */

/**
 * F8 (relecteur verify-p4) — tronque un document sérialisé À LA FRONTIÈRE D'ENTRÉE : les entrées
 * ENTIÈRES qui tiennent dans `max` sont conservées (le reste est ignoré), jamais au milieu
 * d'une entrée ni d'un point de code (itère sur Array.from → jamais au milieu d'une paire
 * UTF-16/surrogate). Si aucune entrée entière ne tient, on garde un préfixe du 1er bloc coupé
 * proprement au niveau point de code.
 */
function truncateEntriesAtBoundary(entries, max) {
  let out = '';
  for (const e of entries) {
    const piece = (out === '' ? '' : '\n') + entryText(e);
    if (out.length + piece.length + 1 > max) break; // +1 = le '\n' final du document
    out += piece;
  }
  if (out !== '') return `${out}\n`;
  const first = entryText(entries[0]);
  return Array.from(first).slice(0, Math.max(0, max)).join('');
}

/**
 * Migre un document existant vers le format entrées (P4.1) : sauvegarde de l'original en
 * <file>.pre-entries-<ts>, réécriture avec UNE entrée par paragraphe (séparés par une ligne vide),
 * tronquée au plafond maxChars (F8 : à la frontière d'entrée, jamais au milieu d'un point de code ;
 * chaque entrée passant validateEntryContent). IDEMPOTENTE : si le fichier contient déjà une ligne
 * « § » en première ligne, ne fait rien (return false). Fichier absent ou vide → false, rien écrit.
 * @returns {boolean} true si le fichier a été migré.
 * Lève { status:400 } si une entrée migrée est rejetée par le contrôle anti-injection (le fichier
 * original est alors conservé tel quel — validation AVANT sauvegarde/réécriture).
 */
export function migrateDocToEntries(file, maxChars) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false; // absent → rien à migrer
  }
  if (!text.trim()) return false; // vide → rien à migrer
  if (isEntryDoc(text)) return false; // déjà au format entrées → idempotent
  const max = Number.isFinite(maxChars) && maxChars > 0 ? Math.min(Math.floor(maxChars), MAX_DOC_CHARS) : MAX_DOC_CHARS;
  // une entrée par paragraphe (séparés par une ligne vide) ; validation anti-injection de chaque entrée
  const paragraphs = text
    .split(/\n[ \t]*\n/)
    .map((p) => p.replace(/\s+$/, ''))
    .filter((p) => p.trim() !== '');
  const entries = paragraphs.map((p) => ({ head: '', body: p }));
  for (const e of entries) validateEntryContent(entryText(e)); // P4.3 — la migration valide aussi
  // sauvegarde de l'original AVANT réécriture
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.pre-entries-${ts}`;
  fs.writeFileSync(backup, text, { mode: 0o600 });
  try { fs.chmodSync(backup, 0o600); } catch { /* ignore */ }
  let out = serializeEntries(entries);
  if (out.length > max) out = truncateEntriesAtBoundary(entries, max); // F8 — tronqué à la frontière d'entrée, jamais mid-code-point
  writeFileAtomicSync(file, out);
  return true;
}

/* ================= P4.2 — opérations par entrées (add / patch / remove) ================= */

function entryKindOrThrow(kind) {
  if (kind !== 'memory' && kind !== 'user') {
    throw duck(400, 'bad_request', `opération par entrées refusée pour kind « ${String(kind)} » (memory|user uniquement — SOUL.md se remplace entier via writeDoc)`);
  }
  return kind;
}

function countOccurrences(hay, needle) {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * Ajoute UNE entrée à un document memory|user (P4.2) — sous verrou cross-process, avec :
 *   - refus des doublons exacts (409 conflict) ;
 *   - refus si le plafond du kind serait dépassé (413 too_large, message explicite « consolider/
 *     supprimer dans le même tour » — PAS de compaction automatique) ;
 *   - validation anti-injection (P4.3).
 * text peut commencer par une ligne « § … » (en-tête explicite) ; sinon l'en-tête est la date du
 * jour (YYYY-MM-DD). Sur un document legacy (1re ligne non « § »), l'entrée est appendée à la fin
 * sans réécrire le préambule (rétrocompat append).
 * @returns {{ file:string, bytes:number, added:string, entries:number } | null} null si profil inconnu.
 */
export function addEntry(ctx, profile, kind, text) {
  entryKindOrThrow(kind);
  if (typeof text !== 'string' || !text.trim()) {
    throw duck(400, 'bad_request', 'text requis (entrée non vide)');
  }
  validateEntryContent(text); // P4.3
  const rel = docRelPath(kind);
  const dir = profileDirOrNull(ctx, profile); // 400 si name invalide, 403 si hors racine, null si inconnu
  if (!dir) return null;
  const file = path.join(dir, rel);
  const maxChars = maxCharsForKind(kind); // plafond du kind (total document)
  return withDocLock(file, () => {
    const current = readDocRaw(file);
    // nouvelle entrée : en-tête « § … » fourni en 1re ligne de text, sinon date du jour
    let head;
    let body;
    const firstLine = text.split('\n', 1)[0];
    if (ENTRY_HEAD_RE.test(firstLine)) {
      const parsed = parseEntries(text);
      if (parsed.length !== 1) {
        throw duck(400, 'bad_request', `add ajoute UNE entrée : ${parsed.length} blocs « § » détectés dans text — appelez add plusieurs fois`);
      }
      head = parsed[0].head;
      body = parsed[0].body.replace(/\s+$/, '');
    } else {
      head = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
      body = text.replace(/\s+$/, '');
    }
    const newEntry = { head, body };
    const added = entryText(newEntry);
    // refus des doublons exacts (même entrée déjà présente)
    const entries = parseEntries(current);
    if (entries.some((e) => e.head === head && e.body === body)) {
      throw duck(409, 'conflict', `entrée déjà présente (doublon exact) dans ${rel} du profil « ${profile} » — rien écrit`);
    }
    let next;
    if (current.trim() === '') {
      next = serializeEntries([newEntry]);
    } else if (isEntryDoc(current)) {
      next = serializeEntries([...entries, newEntry]);
    } else {
      // document legacy (pas encore migré) : append brut sans réécrire le préambule
      next = `${current.replace(/\s+$/, '')}\n\n${added}\n`;
    }
    if (next.length > maxChars) {
      throw duck(
        413,
        'too_large',
        `plafond ${kind} dépassé : ${rel} fait ${current.length}/${maxChars} car. (il reste ${Math.max(0, maxChars - current.length)} car.) ` +
          `et le document ferait ${next.length} car. avec cette entrée — rien écrit. Raccourcis l'entrée, ou libère de la place ` +
          `(vcw_memory action "remove" avec contains, ou "patch" pour fusionner/raccourcir une entrée), puis réessaie. ` +
          `Aucune compaction automatique (plafond : VIBECODEWEB_${kind === 'memory' ? 'MEMORY' : 'USER'}_MAX_CHARS).`
      );
    }
    if (next.length > MAX_DOC_CHARS) {
      throw duck(413, 'too_large', `plafond absolu dépassé (${MAX_DOC_CHARS} car.) — rien écrit`);
    }
    writeFileAtomicSync(file, next);
    return { file: rel, bytes: Buffer.byteLength(next, 'utf8'), added, entries: parseEntries(next).length };
  });
}

/**
 * Remplace une sous-chaîne UNIQUE dans UNE entrée (P4.2) — sous verrou, validation anti-injection
 * de `replace`. 0 ou 2+ correspondances de `find` → refus explicite (400). Refus aussi si le
 * plafond du kind serait dépassé (413).
 * @returns {{ file:string, bytes:number, patched:true } | null} null si profil inconnu.
 */
export function patchEntry(ctx, profile, kind, opts) {
  entryKindOrThrow(kind);
  const find = opts && typeof opts.find === 'string' ? opts.find : '';
  const replace = opts && typeof opts.replace === 'string' ? opts.replace : null;
  if (!find) throw duck(400, 'bad_request', 'find requis (sous-chaîne non vide à remplacer)');
  if (replace === null) throw duck(400, 'bad_request', 'replace requis (chaîne, peut être vide)');
  validateEntryContent(replace); // P4.3 — le contenu écrit est validé
  const rel = docRelPath(kind);
  const dir = profileDirOrNull(ctx, profile);
  if (!dir) return null;
  const file = path.join(dir, rel);
  const maxChars = maxCharsForKind(kind);
  return withDocLock(file, () => {
    const current = readDocRaw(file);
    let next;
    if (isEntryDoc(current) || current.trim() === '') {
      const entries = parseEntries(current);
      let total = 0;
      let target = -1;
      entries.forEach((e, i) => {
        const n = countOccurrences(entryText(e), find);
        if (n > 0) {
          total += n;
          target = i;
        }
      });
      if (total === 0) {
        throw duck(400, 'bad_request', `patch : « ${find.slice(0, 60)} » introuvable dans ${rel} du profil « ${profile} » — rien écrit`);
      }
      if (total > 1) {
        throw duck(400, 'bad_request', `patch ambigu : ${total} correspondances de « ${find.slice(0, 60)} » dans ${rel} — affinez « find » pour n'en viser qu'une seule (0 ou 2+ → refus)`);
      }
      const e = entries[target];
      // F6 (relecteur verify-p4) — le replace se fait sur le TEXTE COMPLET de l'entrée
      // (head+body) puis on re-parse : un « find » à cheval sur la frontière head/body est
      // correctement remplacé (l'ancien code testait head.includes(find) puis body.includes(find)
      // → aucun des deux ne matchait → {patched:true} sans rien écrire, no-op silencieux).
      // Jamais de no-op silencieux : si rien n'est remplacé, ou si « replace » découperait
      // l'entrée en plusieurs blocs « § », refus explicite 400 (rien écrit).
      const before = entryText(e);
      const replaced = before.replace(find, replace);
      if (replaced === before) {
        throw duck(400, 'bad_request', `patch : « ${find.slice(0, 60)} » non remplaçable dans l’entrée visée de ${rel} du profil « ${profile} » — rien écrit`);
      }
      const reparsed = parseEntries(replaced);
      if (reparsed.length !== 1) {
        throw duck(400, 'bad_request', `patch : « replace » découperait l’entrée en ${reparsed.length} blocs « § » — refusé, rien écrit`);
      }
      const nextEntries = entries.slice();
      nextEntries[target] = reparsed[0];
      next = serializeEntries(nextEntries);
    } else {
      // document legacy : une seule entrée implicite = le document brut
      const total = countOccurrences(current, find);
      if (total === 0) {
        throw duck(400, 'bad_request', `patch : « ${find.slice(0, 60)} » introuvable dans ${rel} du profil « ${profile} » — rien écrit`);
      }
      if (total > 1) {
        throw duck(400, 'bad_request', `patch ambigu : ${total} correspondances de « ${find.slice(0, 60)} » dans ${rel} — affinez « find » (0 ou 2+ → refus)`);
      }
      next = current.replace(find, replace);
    }
    if (next.length > maxChars) {
      throw duck(413, 'too_large', `plafond ${kind} dépassé après patch : ${next.length} car. > ${maxChars} max — rien écrit (réduisez « replace » ou supprimez une entrée dans le même tour)`);
    }
    if (next.length > MAX_DOC_CHARS) throw duck(413, 'too_large', `plafond absolu dépassé (${MAX_DOC_CHARS} car.) — rien écrit`);
    writeFileAtomicSync(file, next);
    return { file: rel, bytes: Buffer.byteLength(next, 'utf8'), patched: true };
  });
}

/**
 * Supprime l'entrée contenant une sous-chaîne UNIQUE (P4.2) — sous verrou. 0 ou 2+ entrées
 * correspondantes → refus explicite (400).
 * @returns {{ file:string, bytes:number, removed:1 } | null} null si profil inconnu.
 */
export function removeEntry(ctx, profile, kind, opts) {
  entryKindOrThrow(kind);
  const contains = opts && typeof opts.contains === 'string' ? opts.contains : '';
  if (!contains) throw duck(400, 'bad_request', 'contains requis (sous-chaîne non vide de l’entrée à supprimer)');
  const rel = docRelPath(kind);
  const dir = profileDirOrNull(ctx, profile);
  if (!dir) return null;
  const file = path.join(dir, rel);
  return withDocLock(file, () => {
    const current = readDocRaw(file);
    let next;
    if (isEntryDoc(current) || current.trim() === '') {
      const entries = parseEntries(current);
      let matching = entries.filter((e) => entryText(e).includes(contains));
      // repli tolérant : aucune correspondance exacte → même recherche sans tenir compte de la
      // casse ni des espaces multiples (« entrée de test » trouve « Entrée de test ») ; reste
      // soumis à l'unicité (0 ou 2+ → refus)
      if (matching.length === 0) {
        const norm = (x) => String(x).toLocaleLowerCase('fr').replace(/\s+/g, ' ');
        const needle = norm(contains);
        matching = entries.filter((e) => norm(entryText(e)).includes(needle));
      }
      if (matching.length === 0) {
        throw duck(400, 'bad_request', `remove : aucune entrée ne contient « ${contains.slice(0, 60)} » dans ${rel} du profil « ${profile} » — rien écrit`);
      }
      if (matching.length > 1) {
        throw duck(400, 'bad_request', `remove ambigu : ${matching.length} entrées contiennent « ${contains.slice(0, 60)} » dans ${rel} — affinez « contains » pour n'en viser qu'une (0 ou 2+ → refus)`);
      }
      next = serializeEntries(entries.filter((e) => e !== matching[0]));
    } else {
      const total = countOccurrences(current, contains);
      if (total === 0) {
        throw duck(400, 'bad_request', `remove : « ${contains.slice(0, 60)} » introuvable dans ${rel} du profil « ${profile} » — rien écrit`);
      }
      if (total > 1) {
        throw duck(400, 'bad_request', `remove ambigu : ${total} correspondances de « ${contains.slice(0, 60)} » dans ${rel} — affinez « contains » (0 ou 2+ → refus)`);
      }
      next = current.replace(contains, '');
    }
    writeFileAtomicSync(file, next);
    return { file: rel, bytes: Buffer.byteLength(next, 'utf8'), removed: 1 };
  });
}
