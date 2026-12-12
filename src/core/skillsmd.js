// src/core/skillsmd.js — gestion du format SKILL.md (skills façon Hermes / Vibe) :
// frontmatter `---\nname: ...\ndescription: ...\n---` + corps markdown. Fonctions pures
// (sauf writeSkillFile, I/O disque volontairement isolée et testable).

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const RE_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/; // nom de skill (dossier ~/.vibe/skills/<name>)
export const MAX_SKILL_DESC = 1024;
export const MAX_SKILL_CONTENT = 100_000;

// Retourne un message d'erreur si le nom est invalide, sinon null.
export function validateSkillName(name) {
  if (typeof name !== 'string' || !RE_SKILL_NAME.test(name)) {
    return 'name invalide (attendu ^[a-z0-9][a-z0-9-]{0,63}$)';
  }
  return null;
}

function escapeFm(value) {
  // frontmatter "key: value" sur une ligne : on retire les sauts de ligne et on tronque
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_SKILL_DESC);
}

// Construit le contenu SKILL.md complet (frontmatter + corps).
export function buildSkillMd({ name, description = '', content = '' }) {
  const fm = ['---', `name: ${escapeFm(name)}`, `description: ${escapeFm(description)}`, '---', ''].join('\n');
  const body = String(content ?? '').replace(/\s*$/, '') + '\n';
  return fm + body;
}

// Parse un SKILL.md → { name, description, body, hasFrontmatter }.
// Le frontmatter est optionnel ; sans lui, name/description sont vides et body = tout le texte.
export function parseSkillMd(text) {
  const raw = String(text ?? '');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { name: '', description: '', body: raw, hasFrontmatter: false };
  const fm = m[1];
  const body = raw.slice(m[0].length);
  const grab = (key) => {
    const r = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(fm);
    return r ? r[1].trim() : '';
  };
  return {
    name: grab('name'),
    description: grab('description'),
    body,
    hasFrontmatter: true,
  };
}

/**
 * Écrit <skillsDir>/<name>/SKILL.md (création OU mise à jour — self-improvement façon Hermes :
 * l'agent formalise lui-même ses procédures). Écriture atomique tmp+rename, mode 0600.
 * Rejette (Error avec .code) : name invalide ('bad_request'), contenu trop long ('too_large'),
 * répertoire existant qui serait un symlink hors racine ('forbidden').
 * Retourne { path, bytes }.
 */
export function writeSkillFile(skillsDir, { name, description = '', content = '' }) {
  const err = validateSkillName(name);
  if (err) { const e = new Error(err); e.code = 'bad_request'; throw e; }
  const body = String(content ?? '');
  if (body.length > MAX_SKILL_CONTENT) {
    const e = new Error(`content trop long (max ${MAX_SKILL_CONTENT} car.)`);
    e.code = 'too_large';
    throw e;
  }
  const root = fs.realpathSync(skillsDir);
  let dir = path.join(root, name);
  if (fs.existsSync(dir)) {
    dir = fs.realpathSync(dir); // symlink éventuel résolu
    if (dir !== root && !dir.startsWith(root + path.sep)) {
      const e = new Error('répertoire de skill hors de la racine (symlink)');
      e.code = 'forbidden';
      throw e;
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  const data = buildSkillMd({ name, description, content: body });
  // B14 — suffixe uuid et non plus process.pid : deux écritures simultanées dans le MÊME
  // process (appels MCP concurrents) partageaient le même tmp-<pid> → collision/écrasement
  const tmp = file + '.tmp-' + randomUUID();
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
  return { path: file, bytes: Buffer.byteLength(data) };
}
