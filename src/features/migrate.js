/**
 * src/features/migrate.js — Bloc B7 : migration depuis une installation Hermes (auto-chargée).
 *
 * Import propre d'une install Hermes (sessions, MEMORY.md/USER.md/SOUL.md, skills) vers des
 * profils Skiron, en deux routes (kit mcp.js : auth + X-Requested-With + audit automatiques) :
 *
 *   POST /api/migrate/hermes/preview  body {path} OU {files:[{path,content}]} (upload ≤ 64 MiB)
 *                                     → 200 { rapport } — AUCUNE écriture (simulation).
 *   POST /api/migrate/hermes/run      idem + {profile?} (requis si des éléments racine sont
 *                                     importables) → 200 { rapport } — exécute l'import.
 *
 * Source « path » : répertoire serveur validé realpath + préfixe strict sous les racines
 * autorisées (checkWorkdir de src/core/paths.js, mêmes racines que les workdirs). Seuls les
 * fichiers dont le chemin relatif correspond à un motif reconnu sont LUS (un .env n'est jamais
 * ouvert) ; les symlinks ne sont jamais suivis (lstat).
 *
 * Source « upload » : bundle JSON { files:[{ path, content }] } — chemins relatifs stricts
 * (segments ^[A-Za-z0-9._-]{1,80}$, pas de « .. », pas d'absolu, pas de backslash ni de
 * caractères invisibles), ≤ 400 fichiers, ≤ 8 MiB/fichier, ≤ 64 MiB au total.
 *
 * Motifs reconnus (chemins relatifs POSIX, racine = dossier source) :
 *   SOUL.md | MEMORY.md | USER.md | memory/MEMORY.md | memory/USER.md
 *   skills/<skill>/SKILL.md          sessions/<f>.json | sessions/<f>.jsonl
 *   profiles/<p>/… (mêmes sous-motifs) → profil cible <p>
 * Les éléments racine vont vers le profil cible donné par {profile}.
 * Tout le reste est ignoré (listé par nom dans le rapport, jamais lu) ; les noms qui ressemblent
 * à des fichiers sensibles (.env, *token*, *secret*, *credential*, *.pem, *key*) sont comptés
 * à part (quarantaine par le nom, sans lecture).
 *
 * Validation de CHAQUE entrée (fail-closed, raison dans le rapport) :
 *   - tailles : plafonds du kind P4.1 (maxCharsForKind : memory 4000 / user 2000 / soul 100 000
 *     car., surchargeables par env) pour les documents ; MAX_SKILL_CONTENT pour les skills ;
 *     session ≤ 4 MiB, ≤ 5000 entries, ≤ 2 Mo sérialisées (mêmes plafonds que /api/sessions/import) ;
 *   - anti-injection P4.3 (validateEntryContent de src/core/memory.js) sur tout contenu importé :
 *     caractères Unicode invisibles (Cf), motifs d'injection FR/EN, balises [SOUL], faux en-têtes
 *     « system: », et QUARANTAINE DES SECRETS (clés type sk-…/AIza…/ghp_…/xoxb-…, « Bearer … »,
 *     blocs PEM) — détectés, refusés, listés dans le rapport (comptés dans secretsQuarantined),
 *     JAMAIS importés en clair ni recopiés dans le rapport (raisons = messages fixes, longueurs
 *     uniquement) ;
 *   - noms : profil ^[A-Za-z0-9_-]{1,64}$ (RE_ID), skill ^[a-z0-9][a-z0-9-]{0,63}$.
 *
 * Exécution (run) — réutilise les APIs exportées existantes, aucun fichier hors périmètre modifié :
 *   - skills → writeSkillFile (src/core/skillsmd.js) dans ~/.vibe/skills/<name>/SKILL.md,
 *     atomique 0600, JAMAIS d'écrasement d'une skill existante ;
 *   - profils manquants → ensureProfileFromAgent (src/features/profiles.js, création kind « vibe »
 *     + synchro vibe ~/~/.vibe/agents + prompts) avec la liste des skills importées ;
 *   - documents → writeDoc (src/core/memory.js : verrou cross-process P4.2 + re-validation P4.3 +
 *     atomique tmp+rename 0600) ; profil existant → document NON écrasé (skipped) ;
 *   - resynchronisation vibe (prompt = SOUL.md importé) → refreshProfileContext withVibeSync ;
 *   - sessions → ctx.store.insertSession (nouvel uuid, vibeSessionId null, workdir = context du
 *     profil, entries conservées) — même forme que POST /api/sessions/import.
 *
 * Sécurité : AUCUN exécutable n'est lancé (aucun child_process) ; aucune écriture directe dans ce
 * module (tout passe par les helpers atomiques 0600 ci-dessus, umask 077 posé au boot par
 * server.js) ; audit par counts uniquement (jamais de contenu, de secret ni de chemin source) ;
 * realpath + préfixe strict sur la source ; anti-symlink ; pas de « .. ».
 *
 * Zéro dépendance — Node >= 22, stdlib uniquement, ES modules. Voir docs/FEATURE-migrate.md.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  HttpError,
  RE_ID,
  wrap,
  auditCall,
  sendJson,
  vibeHome,
} from './mcp.js';
import { checkWorkdir } from '../core/paths.js';
import {
  ensureProfileFromAgent,
  hasProfile,
  refreshProfileContext,
} from './profiles.js';
import {
  writeDoc,
  validateEntryContent,
  maxCharsForKind,
} from '../core/memory.js';
import {
  validateSkillName,
  parseSkillMd,
  writeSkillFile,
  MAX_SKILL_CONTENT,
} from '../core/skillsmd.js';

/* ================= Constantes (plafonds) ================= */

const MAX_BODY_UPLOAD = 64 * 1024 * 1024; // 64 MiB — upload JSON (mission B7)
const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB par fichier (lecture source / content bundle)
const MAX_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB au total pour une source
const MAX_SESSION_BYTES = 4 * 1024 * 1024; // 4 MiB par session (miroir MAX_BODY_IMPORT de server.js)
const MAX_SESSION_ENTRIES = 5000; // miroir POST /api/sessions/import
const MAX_SESSION_ENTRIES_JSON = 2_000_000; // 2 Mo sérialisées (miroir import)
const MAX_BUNDLE_FILES = 400;
const MAX_SOURCE_FILES_READ = 400;
const MAX_WALK_DEPTH = 4;
const MAX_IGNORED_LISTED = 50;
const MAX_REASON_LEN = 200;
const RE_BUNDLE_SEGMENT = /^[A-Za-z0-9._-]{1,80}$/;
const RE_CONTROL_OR_INVISIBLE = /[\p{Cf}\x00-\x1f\x7f]/u;
// Noms de fichiers « sensibles » : quarantaine par le nom (jamais lus), comptés à part.
const RE_SENSITIVE_NAME = /(^|[/._-])(env|pem|key|keys|credential|credentials|secret|secrets|token|tokens)([./_-]|$)/i;

/* ================= Classification des chemins relatifs ================= */

const DOC_KIND = { SOUL: 'soul', MEMORY: 'memory', USER: 'user' };

/**
 * Classe un chemin relatif POSIX → { kind, profile, name } ou null si non reconnu.
 * profile = null pour les motifs racine (le profil cible est fourni par {profile} au run),
 * sinon le nom du sous-dossier profiles/<p>/.
 */
export function classifyRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 300) return null;
  let m;
  if ((m = /^(SOUL|MEMORY|USER)\.md$/.exec(rel))) {
    return { kind: DOC_KIND[m[1]], profile: null, name: m[0] };
  }
  if ((m = /^memory\/(MEMORY|USER)\.md$/.exec(rel))) {
    return { kind: DOC_KIND[m[1]], profile: null, name: `memory/${m[0].split('/')[1]}` };
  }
  if ((m = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel))) {
    return { kind: 'skill', profile: null, name: m[1] };
  }
  if ((m = /^sessions\/([^/]+)\.(json|jsonl)$/i.exec(rel))) {
    return { kind: 'session', profile: null, name: m[1] };
  }
  if ((m = /^profiles\/([^/]+)\/(SOUL|MEMORY|USER)\.md$/.exec(rel))) {
    return { kind: DOC_KIND[m[2]], profile: m[1], name: m[2] + '.md' };
  }
  if ((m = /^profiles\/([^/]+)\/memory\/(MEMORY|USER)\.md$/.exec(rel))) {
    return { kind: DOC_KIND[m[2]], profile: m[1], name: `memory/${m[2]}.md` };
  }
  if ((m = /^profiles\/([^/]+)\/skills\/([^/]+)\/SKILL\.md$/.exec(rel))) {
    return { kind: 'skill', profile: m[1], name: m[2] };
  }
  if ((m = /^profiles\/([^/]+)\/sessions\/([^/]+)\.(json|jsonl)$/i.exec(rel))) {
    return { kind: 'session', profile: m[1], name: m[2] };
  }
  return null;
}

/** Vrai si le nom de fichier « ressemble » à un fichier sensible (quarantaine par le nom). */
export function isSensitiveName(rel) {
  return RE_SENSITIVE_NAME.test(String(rel || ''));
}

/* ================= Validation du bundle uploadé ================= */

/**
 * Valide un chemin relatif de bundle → chaîne normalisée, ou lève HttpError 400.
 * Refuse : absolu, backslash, « .. », segment vide/« . », caractères de contrôle ou invisibles,
 * segments hors ^[A-Za-z0-9._-]{1,80}$.
 */
export function validateBundleRelPath(p) {
  if (typeof p !== 'string' || !p || p.length > 200) {
    throw new HttpError(400, 'bad_request', 'path de fichier invalide (chaîne 1..200 car. requise)');
  }
  if (RE_CONTROL_OR_INVISIBLE.test(p)) {
    throw new HttpError(400, 'bad_request', 'path de fichier avec caractères de contrôle/invisibles refusé');
  }
  if (p.startsWith('/') || p.includes('\\')) {
    throw new HttpError(400, 'bad_request', 'path de fichier absolu ou avec backslash refusé (chemin relatif POSIX requis)');
  }
  const segs = p.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..' || !RE_BUNDLE_SEGMENT.test(s)) {
      throw new HttpError(400, 'bad_request', `segment de chemin invalide dans « ${p.slice(0, 120)} » (attendu ^[A-Za-z0-9._-]{1,80}$, pas de « .. »)`);
    }
  }
  return p;
}

/**
 * Valide le tableau files d'un bundle uploadé → [{ rel, text }].
 * Lève HttpError 400 sur toute entrée invalide (fail-closed sur le bundle entier).
 */
export function parseBundleFiles(files) {
  if (!Array.isArray(files)) {
    throw new HttpError(400, 'bad_request', 'files doit être un tableau [{path, content}]');
  }
  if (files.length > MAX_BUNDLE_FILES) {
    throw new HttpError(400, 'bad_request', `trop de fichiers dans le bundle (> ${MAX_BUNDLE_FILES})`);
  }
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const f of files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      throw new HttpError(400, 'bad_request', 'chaque fichier du bundle doit être un objet {path, content}');
    }
    const rel = validateBundleRelPath(f.path);
    if (seen.has(rel)) {
      throw new HttpError(400, 'bad_request', `chemin dupliqué dans le bundle : « ${rel.slice(0, 120)} »`);
    }
    seen.add(rel);
    if (typeof f.content !== 'string') {
      throw new HttpError(400, 'bad_request', `content requis (chaîne) pour « ${rel.slice(0, 120)} »`);
    }
    const bytes = Buffer.byteLength(f.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw new HttpError(400, 'bad_request', `fichier trop grand (> ${MAX_FILE_BYTES} octets) : « ${rel.slice(0, 120)} »`);
    }
    total += bytes;
    if (total > MAX_TOTAL_BYTES) {
      throw new HttpError(400, 'bad_request', `bundle trop volumineux (plafond total ${MAX_TOTAL_BYTES} octets)`);
    }
    out.push({ rel, text: f.content });
  }
  return out;
}

/* ================= Lecture d'une source « path » (realpath + préfixe, anti-symlink) ================= */

function allowedRoots(ctx) {
  const c = ctx.config || {};
  if (Array.isArray(c.allowedDirs) && c.allowedDirs.length) return c.allowedDirs;
  return [c.homeDir || process.env.VIBECODEWEB_HOME_DIR || os.homedir() || '/'];
}

/**
 * Valide le chemin source {path} : répertoire existant dont le realpath est STRICTEMENT contenu
 * dans une racine autorisée (même contrôle que les workdirs, src/core/paths.js checkWorkdir).
 * Retourne le realpath. Lève HttpError 400 sinon.
 */
export function resolveSourceRoot(ctx, raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'bad_request', 'path requis (chaîne non vide)');
  }
  if (RE_CONTROL_OR_INVISIBLE.test(raw)) {
    throw new HttpError(400, 'bad_request', 'path avec caractères de contrôle/invisibles refusé');
  }
  const w = checkWorkdir(allowedRoots(ctx), raw);
  if (w.error) {
    throw new HttpError(400, 'bad_request', `chemin source refusé : ${w.error}`);
  }
  return w.real;
}

/**
 * Marche la source sur disque : ne LIT que les fichiers dont le chemin relatif matche un motif
 * reconnu (classifyRel) — un .env ou tout autre fichier non reconnu n'est jamais ouvert.
 * Symlinks jamais suivis (lstat). Plafonds : profondeur, nombre de fichiers lus, taille/fichier,
 * taille totale. Retourne { files:[{rel, text|null, error?}], ignored:[rel…], counts }.
 */
export function readSourceFromPath(rootReal) {
  const files = [];
  const ignored = [];
  const counts = { ignored: 0, sensitiveFilesIgnored: 0, symlinksSkipped: 0, truncated: false };
  let totalBytes = 0;
  let readCount = 0;
  const noteIgnored = (rel, sensitive) => {
    counts.ignored++;
    if (sensitive) counts.sensitiveFilesIgnored++;
    if (ignored.length < MAX_IGNORED_LISTED) ignored.push(rel);
  };
  const stack = [[rootReal, '', 0]];
  while (stack.length) {
    const [dir, relDir, depth] = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // répertoire illisible : ignoré
    }
    for (const ent of ents) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      let lst;
      try {
        lst = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        // anti-symlink : jamais suivi, jamais lu — compté à part
        counts.symlinksSkipped++;
        noteIgnored(rel, isSensitiveName(rel));
        continue;
      }
      if (lst.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) stack.push([abs, rel, depth + 1]);
        else noteIgnored(rel, false);
        continue;
      }
      if (!lst.isFile()) {
        noteIgnored(rel, false);
        continue;
      }
      const cls = classifyRel(rel);
      if (!cls) {
        noteIgnored(rel, isSensitiveName(rel)); // jamais lu
        continue;
      }
      if (readCount >= MAX_SOURCE_FILES_READ || totalBytes + lst.size > MAX_TOTAL_BYTES) {
        if (!counts.truncated) {
          // une seule entrée d'erreur pour signaler la troncature, le reste est compté « ignoré »
          counts.truncated = true;
          files.push({ rel, text: null, error: 'source tronquée (plafond de lecture atteint)' });
        } else {
          noteIgnored(rel, false);
        }
        continue;
      }
      if (lst.size > MAX_FILE_BYTES) {
        files.push({ rel, text: null, error: `fichier trop grand (${lst.size} octets > plafond ${MAX_FILE_BYTES})` });
        continue;
      }
      let text = null;
      try {
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        files.push({ rel, text: null, error: 'fichier illisible' });
        continue;
      }
      readCount++;
      totalBytes += lst.size;
      files.push({ rel, text });
    }
  }
  return { origin: 'path', root: rootReal, files, ignored, counts };
}

/* ================= Validation d'un item (pure, fail-closed) ================= */

// P4.3 : validateEntryContent lève une erreur duck-typée dont le message est une chaîne FIXE
// (aucun contenu recopié) — utilisable telle quelle comme raison dans le rapport.
function checkP43(text) {
  try {
    validateEntryContent(text);
    return null;
  } catch (e) {
    return String((e && e.message) || 'contenu refusé (P4.3)').slice(0, MAX_REASON_LEN);
  }
}

// P4.3 — re-validation sur le contenu DÉCODÉ (correctif d'audit) : JSON.parse décode les
// échappements \uXXXX que le contrôle sur le texte brut ne voit pas (ex. un secret « sk-… »
// écrit « \u0073k-… » : invisible pour le filtre sur le brut, puis décodé en clair par JSON.parse
// et persisté dans state.db).
// Pattern de référence : core/memory.js migrateDocToEntries, qui valide entryText(e) APRÈS
// parsing. Parcours itératif (pile explicite, pas de récursion) de chaque champ string ET de
// chaque clé d'objet (les clés sont persistées telles quelles) — fail-closed, messages fixes
// (aucun contenu recopié dans la raison).
const P43_DEEP_MAX_NODES = 200000;
function checkP43Deep(value) {
  const stack = [value];
  let nodes = 0;
  while (stack.length) {
    const v = stack.pop();
    if (++nodes > P43_DEEP_MAX_NODES) return 'contenu refusé (P4.3) : structure trop imbriquée';
    if (typeof v === 'string') {
      const reason = checkP43(v);
      if (reason) return reason;
    } else if (v && typeof v === 'object') {
      if (Array.isArray(v)) {
        for (const x of v) stack.push(x);
      } else {
        for (const k of Object.keys(v)) {
          stack.push(k);
          stack.push(v[k]);
        }
      }
    }
  }
  return null;
}

function reject(item, reason) {
  item.status = 'rejected';
  item.reason = String(reason).slice(0, MAX_REASON_LEN);
  return item;
}

/**
 * Parse un fichier de session (.json = {entries:[…]} ou {session:{entries:[…]}, title?} ;
 * .jsonl = une entry JSON par ligne) → { session:{ title, entries } } ou { error }.
 * Plafonds identiques à POST /api/sessions/import. P4.3 : chaque champ string et chaque clé
 * des entrées DÉCODÉES est re-validé (checkP43Deep) — le contrôle sur le texte brut ne suffit
 * pas, JSON.parse décodant les échappements \uXXXX (correctif d'audit).
 */
export function parseSessionText(source, text) {
  const isJsonl = /\.jsonl$/i.test(String(source || ''));
  let entries = [];
  let title = null;
  if (isJsonl) {
    const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
    for (const line of lines) {
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        return { error: 'ligne NDJSON invalide (JSON illisible)' };
      }
      if (!o || typeof o !== 'object' || Array.isArray(o)) {
        return { error: 'entry NDJSON non objet (objet JSON requis par ligne)' };
      }
      entries.push(o);
    }
  } else {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return { error: 'JSON illisible' };
    }
    const obj =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw.session && typeof raw.session === 'object' && !Array.isArray(raw.session)
          ? raw.session
          : raw
        : null;
    if (!obj) return { error: 'format de session non reconnu (objet JSON attendu)' };
    if (!Array.isArray(obj.entries)) {
      return { error: 'format de session non reconnu (tableau « entries » requis)' };
    }
    entries = obj.entries;
    if (typeof obj.title === 'string' && obj.title.trim()) {
      title = obj.title.trim().slice(0, 200);
      const deepTitle = checkP43Deep(title);
      if (deepTitle) return { error: deepTitle };
    }
  }
  if (entries.length > MAX_SESSION_ENTRIES) {
    return { error: `trop d'entries (> ${MAX_SESSION_ENTRIES})` };
  }
  let total = 0;
  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      return { error: 'chaque entry doit être un objet JSON' };
    }
    const deep = checkP43Deep(e);
    if (deep) return { error: deep };
    total += JSON.stringify(e).length;
    if (total > MAX_SESSION_ENTRIES_JSON) {
      return { error: 'entries trop volumineuses (> 2 Mo sérialisées)' };
    }
  }
  return { session: { title, entries } };
}

/**
 * Valide un item classifié contre son contenu (tailles, P4.3, noms, parsing) — pur.
 * Enrichit item.skill / item.session / item.text (jamais exposés dans le rapport) ou
 * pose item.status='rejected' + item.reason (message fixe, longueurs uniquement).
 */
export function validateItem(item, text) {
  if (typeof text !== 'string') return reject(item, 'contenu illisible');
  if (item.kind === 'soul' || item.kind === 'memory' || item.kind === 'user') {
    const cap = maxCharsForKind(item.kind); // P4.1 — plafond du kind (env-surchargeable)
    if (text.length > cap) {
      return reject(item, `document trop grand (${text.length} car. > plafond ${cap} car. du kind « ${item.kind} » — aucune troncature automatique)`);
    }
    const p43 = checkP43(text);
    if (p43) return reject(item, p43);
    item.text = text;
    return item;
  }
  if (item.kind === 'skill') {
    if (text.length > MAX_SKILL_CONTENT + 4096) {
      return reject(item, `SKILL.md trop grand (${text.length} car.)`);
    }
    const p43 = checkP43(text);
    if (p43) return reject(item, p43);
    const fm = parseSkillMd(text);
    const body = fm.body || '';
    if (!body.trim()) return reject(item, 'SKILL.md sans contenu (corps markdown vide)');
    if (body.length > MAX_SKILL_CONTENT) {
      return reject(item, `contenu de skill trop long (${body.length} car. > plafond ${MAX_SKILL_CONTENT})`);
    }
    const nameErr = validateSkillName(item.name);
    if (nameErr) return reject(item, nameErr);
    item.skill = { name: item.name, description: fm.description || '', content: body };
    item.text = text;
    return item;
  }
  // session
  if (Buffer.byteLength(text, 'utf8') > MAX_SESSION_BYTES) {
    return reject(item, `session trop volumineuse (> ${MAX_SESSION_BYTES} octets)`);
  }
  const p43 = checkP43(text);
  if (p43) return reject(item, p43);
  const parsed = parseSessionText(item.source, text);
  if (parsed.error) return reject(item, parsed.error);
  item.session = parsed.session;
  item.text = text;
  return item;
}

/**
 * Construit le plan d'import (pur) : classifie chaque fichier, valide chaque item.
 * files = [{ rel, text|null, error? }]. rootProfile = profil cible des éléments racine (ou null).
 * Retourne { items, ignored, rootProfile } — items[].text/skill/session jamais sérialisés tels quels.
 */
export function buildPlan(files, rootProfile) {
  const items = [];
  const ignored = [];
  for (const f of files) {
    const cls = classifyRel(f.rel);
    if (!cls) {
      if (ignored.length < MAX_IGNORED_LISTED) ignored.push(f.rel);
      continue;
    }
    const profile = cls.profile === null ? rootProfile || null : cls.profile;
    const item = {
      kind: cls.kind,
      profile,
      name: String(cls.name).slice(0, 120),
      source: String(f.rel).slice(0, 200),
      status: 'ok',
      reason: null,
    };
    if (profile !== null && !RE_ID.test(profile)) {
      items.push(reject(item, 'nom de profil invalide (attendu ^[A-Za-z0-9_-]{1,64}$)'));
      continue;
    }
    if (f.error) {
      items.push(reject(item, f.error));
      continue;
    }
    items.push(validateItem(item, f.text));
  }
  return { items, ignored, rootProfile: rootProfile || null };
}

/* ================= Lecture de la source depuis le corps de requête ================= */

function readSource(ctx, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  const hasPath = body.path !== undefined;
  const bundleObj =
    body.files !== undefined
      ? body
      : body.bundle && typeof body.bundle === 'object' && !Array.isArray(body.bundle) && body.bundle.files !== undefined
        ? body.bundle
        : null;
  if (hasPath && bundleObj) {
    throw new HttpError(400, 'bad_request', '« path » et « files » sont mutuellement exclusifs (une seule source par requête)');
  }
  if (hasPath) {
    const rootReal = resolveSourceRoot(ctx, body.path);
    return readSourceFromPath(rootReal);
  }
  if (bundleObj) {
    return {
      origin: 'upload',
      root: 'upload',
      files: parseBundleFiles(bundleObj.files),
      ignored: [],
      counts: { ignored: 0, sensitiveFilesIgnored: 0, symlinksSkipped: 0, truncated: false },
    };
  }
  throw new HttpError(400, 'bad_request', 'source requise : « path » (chemin serveur) ou « files » (bundle JSON uploadé)');
}

function optionalProfile(body) {
  const p = body && body.profile;
  if (p === undefined || p === null || p === '') return null;
  if (typeof p !== 'string' || !RE_ID.test(p)) {
    throw new HttpError(400, 'bad_request', 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  return p;
}

/* ================= Rapport (jamais de contenu ni de secret) ================= */

function publicItem(it, status, reason) {
  const out = {
    kind: it.kind,
    profile: it.profile,
    name: it.name,
    source: it.source,
    status,
  };
  const r = reason !== undefined ? reason : it.reason;
  if (r) out.reason = String(r).slice(0, MAX_REASON_LEN);
  return out;
}

function isSecretReason(reason) {
  return typeof reason === 'string' && /secret/i.test(reason);
}

function skillsDir() {
  return path.join(vibeHome(), '.vibe', 'skills');
}

function skillFileExists(name) {
  try {
    return fs.existsSync(path.join(skillsDir(), name, 'SKILL.md'));
  } catch {
    return false;
  }
}

function homeDirOf(ctx) {
  const h =
    (ctx && ctx.config && ctx.config.homeDir) ||
    process.env.VIBECODEWEB_HOME_DIR ||
    path.join(os.homedir(), '.vibecodeweb');
  try {
    return fs.realpathSync(path.resolve(h));
  } catch {
    return path.resolve(h);
  }
}

function baseCounts() {
  return { items: 0, wouldImport: 0, wouldSkip: 0, imported: 0, skipped: 0, rejected: 0, ignored: 0, secretsQuarantined: 0 };
}

/** Rapport de preview : statuts would_import / would_skip / rejected, AUCUNE écriture. */
function previewReport(ctx, plan, src) {
  const counts = baseCounts();
  const items = [];
  const targets = new Set();
  for (const it of plan.items) {
    counts.items++;
    if (it.status === 'rejected') {
      counts.rejected++;
      if (isSecretReason(it.reason)) counts.secretsQuarantined++;
      items.push(publicItem(it, 'rejected'));
      continue;
    }
    if (it.profile) targets.add(it.profile);
    let status = 'would_import';
    let reason;
    if (it.kind === 'skill') {
      if (skillFileExists(it.skill.name)) {
        status = 'would_skip';
        reason = 'skill existante conservée (jamais d’écrasement)';
      }
    } else if (it.kind !== 'session' && it.profile && hasProfile(ctx, it.profile)) {
      status = 'would_skip';
      reason = 'profil existant : document non écrasé';
    }
    if (status === 'would_skip') counts.wouldSkip++;
    else counts.wouldImport++;
    items.push(publicItem(it, status, reason));
  }
  const needsProfile = !plan.rootProfile && plan.items.some((it) => it.status === 'ok' && it.profile === null);
  const ignored = [...src.ignored, ...plan.ignored].slice(0, MAX_IGNORED_LISTED);
  counts.ignored = src.counts.ignored + plan.ignored.length;
  return {
    ok: true,
    mode: 'preview',
    source: { origin: src.origin, root: src.origin === 'path' ? src.root : 'upload' },
    needsProfile,
    counts,
    profiles: [...targets].slice(0, MAX_IGNORED_LISTED).map((name) => {
      const exists = hasProfile(ctx, name);
      return { name, exists, action: exists ? 'existing' : 'would_create' };
    }),
    items,
    ignored,
    notes: {
      symlinksSkipped: src.counts.symlinksSkipped,
      sensitiveFilesIgnored: src.counts.sensitiveFilesIgnored,
      truncated: src.counts.truncated,
    },
  };
}

/* ================= Exécution (run) ================= */

/**
 * Exécute le plan : skills (global ~/~/.vibe/skills, jamais d'écrasement) → création des profils
 * manquants (ensureProfileFromAgent) → documents (writeDoc, profil existant = non écrasé) →
 * resync vibe (refreshProfileContext) → sessions (store.insertSession). Best-effort par item :
 * un échec n'interrompt pas les autres, il est rapporté.
 */
async function runPlan(ctx, plan, src) {
  const counts = baseCounts();
  const items = [];
  const profileAction = new Map(); // name → 'existing' | 'created' | 'failed'
  const profileNote = new Map();
  const skillNamesByProfile = new Map();
  const docsWritten = new Map();

  const okItems = plan.items.filter((it) => it.status === 'ok');
  const targets = [...new Set(okItems.map((it) => it.profile).filter(Boolean))];

  // 0) existence des profils cibles (lecture seule) — pour les raisons des skills
  const profileExists = new Map();
  for (const name of targets) {
    let exists = false;
    try {
      exists = hasProfile(ctx, name);
    } catch {
      exists = false;
    }
    profileExists.set(name, exists);
  }

  // 1) skills — fichiers globaux ~/.vibe/skills/<name>/SKILL.md (writeSkillFile : atomique 0600)
  const skillOutcome = new Map(); // item → 'imported' | 'exists' | 'failed'
  for (const it of okItems) {
    if (it.kind !== 'skill') continue;
    counts.items++;
    if (skillFileExists(it.skill.name)) {
      skillOutcome.set(it, 'exists');
    } else {
      try {
        fs.mkdirSync(skillsDir(), { recursive: true });
        writeSkillFile(skillsDir(), {
          name: it.skill.name,
          description: it.skill.description,
          content: it.skill.content,
        });
        skillOutcome.set(it, 'imported');
      } catch (e) {
        skillOutcome.set(it, 'failed');
        it.runReason = String((e && e.message) || 'écriture de la skill impossible').slice(0, MAX_REASON_LEN);
      }
    }
    if (it.profile && (skillOutcome.get(it) === 'imported' || skillOutcome.get(it) === 'exists')) {
      if (!skillNamesByProfile.has(it.profile)) skillNamesByProfile.set(it.profile, []);
      skillNamesByProfile.get(it.profile).push(it.skill.name);
    }
  }

  // 2) profils — création des profils cibles manquants (ensureProfileFromAgent : structure +
  //    synchro vibe), avec la liste des skills importées dans leur manifeste
  for (const name of targets) {
    if (profileExists.get(name)) {
      profileAction.set(name, 'existing');
      continue;
    }
    try {
      await ensureProfileFromAgent(ctx, name, {
        displayName: name,
        skills: (skillNamesByProfile.get(name) || []).slice(0, 50),
      });
      profileAction.set(name, 'created');
    } catch (e) {
      profileAction.set(name, 'failed');
      profileNote.set(name, String((e && e.message) || 'création impossible').slice(0, MAX_REASON_LEN));
    }
  }

  // 3) documents — writeDoc (verrou P4.2 + P4.3 + atomique 0600) ; profil existant = NON écrasé
  for (const it of okItems) {
    if (it.kind === 'skill' || it.kind === 'session') continue;
    counts.items++;
    const action = it.profile ? profileAction.get(it.profile) : undefined;
    if (!it.profile) {
      items.push(publicItem(it, 'skipped', 'profil cible requis (éléments racine : fournir « profile »)'));
      counts.skipped++;
      continue;
    }
    if (action === 'existing') {
      items.push(publicItem(it, 'skipped', 'profil existant : document non écrasé'));
      counts.skipped++;
      continue;
    }
    if (action === 'failed') {
      items.push(publicItem(it, 'rejected', `profil cible impossible à créer${profileNote.get(it.profile) ? ` (${profileNote.get(it.profile)})` : ''}`));
      counts.rejected++;
      continue;
    }
    try {
      const w = await writeDoc(ctx, it.profile, it.kind, it.text);
      if (!w) throw new HttpError(404, 'not_found', 'profil cible introuvable (document non écrit)');
      docsWritten.set(it.profile, (docsWritten.get(it.profile) || 0) + 1);
      items.push(publicItem(it, 'imported'));
      counts.imported++;
    } catch (e) {
      const reason = String((e && e.message) || 'écriture du document impossible').slice(0, MAX_REASON_LEN);
      items.push(publicItem(it, 'rejected', reason));
      counts.rejected++;
      if (isSecretReason(reason)) counts.secretsQuarantined++;
    }
  }

  // 4) resync vibe des profils créés ayant reçu un document (prompt = SOUL.md importé)
  for (const [name, action] of profileAction) {
    if (action !== 'created' || !docsWritten.get(name)) continue;
    try {
      await refreshProfileContext(ctx, name, { withVibeSync: true });
    } catch (e) {
      profileNote.set(name, `resync vibe partielle : ${String((e && e.message) || 'échec').slice(0, 120)}`);
      try {
        if (ctx.logger && typeof ctx.logger.warn === 'function') {
          ctx.logger.warn(`migrate: resync vibe du profil « ${name} » échouée (documents importés)`);
        }
      } catch { /* ignore */ }
    }
  }

  // 5) sessions — store.insertSession (nouvel uuid, vibeSessionId null, workdir = context du profil)
  const roots = allowedRoots(ctx);
  for (const it of okItems) {
    if (it.kind !== 'session') continue;
    counts.items++;
    const action = it.profile ? profileAction.get(it.profile) : undefined;
    if (!it.profile) {
      items.push(publicItem(it, 'rejected', 'profil cible requis pour importer une session'));
      counts.rejected++;
      continue;
    }
    if (action === 'failed') {
      items.push(publicItem(it, 'rejected', 'profil cible impossible à créer'));
      counts.rejected++;
      continue;
    }
    try {
      const home = homeDirOf(ctx);
      const ctxDir = path.join(home, 'profiles', it.profile, 'context');
      fs.mkdirSync(ctxDir, { recursive: true });
      let workdir = home;
      const w = checkWorkdir(roots, ctxDir);
      if (!w.error) workdir = w.real;
      const now = new Date().toISOString();
      const fallbackTitle = `Import Hermes — ${it.name}`.slice(0, 200);
      const session = {
        id: randomUUID(),
        title: it.session.title || fallbackTitle,
        titleAuto: false,
        workdir,
        model: String((ctx.config && ctx.config.defaultModel) || ''),
        agent: it.profile,
        profile: it.profile,
        projectId: null,
        promptId: null,
        mode: null,
        approvalPolicy: null,
        kind: 'vibe',
        mistralAgentId: null,
        vibeSessionId: null, // la session repart à neuf côté vibe
        createdAt: now,
        updatedAt: now,
        activeRunId: null,
        entries: it.session.entries,
      };
      ctx.store.insertSession(session);
      items.push(publicItem(it, 'imported'));
      counts.imported++;
    } catch (e) {
      items.push(publicItem(it, 'rejected', String((e && e.message) || 'import de la session impossible').slice(0, MAX_REASON_LEN)));
      counts.rejected++;
    }
  }

  // 6) items skills — statuts finaux (raisons dépendant de l'état des profils)
  for (const it of okItems) {
    if (it.kind !== 'skill') continue;
    const outcome = skillOutcome.get(it);
    if (outcome === 'imported') {
      items.push(publicItem(it, 'imported'));
      counts.imported++;
    } else if (outcome === 'exists') {
      const manifestNote = it.profile
        ? profileExists.get(it.profile)
          ? ' ; manifeste du profil existant non modifié'
          : ' ; ajoutée au manifeste du profil'
        : '';
      items.push(publicItem(it, 'skipped', `skill existante conservée (jamais d’écrasement)${manifestNote}`));
      counts.skipped++;
    } else {
      items.push(publicItem(it, 'rejected', it.runReason || 'écriture de la skill impossible'));
      counts.rejected++;
    }
  }

  // 7) items rejetés en amont (validation) — rapportés tels quels
  for (const it of plan.items) {
    if (it.status !== 'rejected') continue;
    counts.items++;
    counts.rejected++;
    if (isSecretReason(it.reason)) counts.secretsQuarantined++;
    items.push(publicItem(it, 'rejected'));
  }

  const ignored = [...src.ignored, ...plan.ignored].slice(0, MAX_IGNORED_LISTED);
  counts.ignored = src.counts.ignored + plan.ignored.length;
  return {
    ok: true,
    mode: 'run',
    source: { origin: src.origin, root: src.origin === 'path' ? src.root : 'upload' },
    needsProfile: false,
    counts,
    profiles: targets.slice(0, MAX_IGNORED_LISTED).map((name) => ({
      name,
      exists: profileExists.get(name) || profileAction.get(name) === 'created',
      action: profileAction.get(name) || 'existing',
      ...(profileNote.get(name) ? { note: profileNote.get(name) } : {}),
    })),
    items,
    ignored,
    notes: {
      symlinksSkipped: src.counts.symlinksSkipped,
      sensitiveFilesIgnored: src.counts.sensitiveFilesIgnored,
      truncated: src.counts.truncated,
    },
  };
}

/* ================= register ================= */

export function register(ctx) {
  const { app } = ctx;

  // POST /api/migrate/hermes/preview — simulation SANS aucune écriture
  app.post(
    '/api/migrate/hermes/preview',
    wrap(
      ctx,
      'POST',
      '/api/migrate/hermes/preview',
      async (c) => {
        const { res, body, ip } = c;
        const src = readSource(ctx, body);
        const rootProfile = optionalProfile(body);
        const plan = buildPlan(src.files, rootProfile);
        const report = previewReport(ctx, plan, src);
        auditCall(
          ctx,
          ip,
          'migrate.hermes.preview',
          rootProfile || '-',
          `items:${report.counts.items},wouldImport:${report.counts.wouldImport},wouldSkip:${report.counts.wouldSkip},rejected:${report.counts.rejected},secrets:${report.counts.secretsQuarantined}`
        );
        sendJson(res, 200, report);
      },
      { maxBody: MAX_BODY_UPLOAD }
    )
  );

  // POST /api/migrate/hermes/run — exécute l'import (best-effort par item, rapport complet)
  app.post(
    '/api/migrate/hermes/run',
    wrap(
      ctx,
      'POST',
      '/api/migrate/hermes/run',
      async (c) => {
        const { res, body, ip } = c;
        const src = readSource(ctx, body);
        const rootProfile = optionalProfile(body);
        const plan = buildPlan(src.files, rootProfile);
        // profil cible requis si des éléments RACINE importables existent sans « profile »
        const rootOk = plan.items.filter((it) => it.status === 'ok' && it.profile === null);
        if (rootOk.length > 0 && !rootProfile) {
          throw new HttpError(
            400,
            'bad_request',
            '« profile » requis : profil cible des éléments situés à la racine de la source (SOUL.md, memory/, skills/, sessions/)'
          );
        }
        const report = await runPlan(ctx, plan, src);
        auditCall(
          ctx,
          ip,
          'migrate.hermes.run',
          rootProfile || '-',
          `items:${report.counts.items},imported:${report.counts.imported},skipped:${report.counts.skipped},rejected:${report.counts.rejected},secrets:${report.counts.secretsQuarantined}`
        );
        sendJson(res, 200, report);
      },
      { maxBody: MAX_BODY_UPLOAD }
    )
  );
}

/* Exportés pour les tests unitaires du bloc (sans effet au chargement). */
export const __test = {
  classifyRel,
  isSensitiveName,
  validateBundleRelPath,
  parseBundleFiles,
  resolveSourceRoot,
  readSourceFromPath,
  parseSessionText,
  validateItem,
  buildPlan,
  previewReport,
  runPlan,
  MAX_BODY_UPLOAD,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_SESSION_BYTES,
  MAX_SESSION_ENTRIES,
  MAX_BUNDLE_FILES,
};
