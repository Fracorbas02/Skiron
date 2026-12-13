// tests/fix-notes.test.js — notes de l'agent (src/core/notes.js, migration v6, outils vcw_notes_*) :
// mémoire d'archive ILLIMITÉE et recherchable, par profil.
//   1. module : création, recherche insensible casse/accents, tous les mots puis au moins un,
//      filtre tag, requête courte (LIKE), syntaxe MATCH jamais interprétée, append, isolation
//      entre profils, secrets/invisibles refusés, injection tolérée (note jamais auto-injectée),
//      pas de plafond global (beaucoup de notes, note de 300 000 car.), borne par note ;
//   2. pont MCP : profil du run par défaut, écriture vers un autre profil refusée, lecture forcée
//      sur le profil du run, refus sans profil actif, state.db absent → erreur claire ;
//   3. outils de lecture dans NATIVE_READONLY_TOOLS, outils d'écriture filtrés des toolsets ;
//   4. bloc mémoire : consigne « contenu long → note » ;
//   5. sauvegarde : export bundle + restauration (upsert) + bundle invalide refusé.
// Node stdlib uniquement ; répertoires temporaires ; aucun vrai run vibe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStateDb } from '../src/core/db.js';
import {
  addNote, getNote, updateNote, removeNote, searchNotes, countNotes, exportAllNotes,
  upsertNoteFromExport, normalizeExportedNote, NOTE_BODY_MAX,
} from '../src/core/notes.js';
import { NATIVE_READONLY_TOOLS, isUnsafeToolGlob, buildMemoryBlock } from '../src/core/runopts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmp(t, prefix = 'vcw-notes-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function freshDb(t) {
  const dir = tmp(t);
  const db = openStateDb(path.join(dir, 'data'));
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  return db;
}

/* ==================== 1. module ==================== */

test('notes — création, lecture, recherche insensible casse/accents, tous les mots puis au moins un', (t) => {
  const db = freshDb(t);
  const a = addNote(db, { profile: 'neo', title: 'Veille cyber — État', body: 'Intrusion au Trésor via une faille IIS. Leçon : MFA résistante au phishing.', tags: ['veille', '#Cyber'] });
  addNote(db, { profile: 'neo', title: 'Procédure de déploiement', body: 'nginx reload puis restart du service', tags: 'ops, prod' });
  assert.deepEqual(a.tags, ['veille', 'cyber'], 'tags normalisés (minuscules, # retiré)');
  assert.equal(getNote(db, 'neo', a.id).body.includes('Trésor'), true);

  let r = searchNotes(db, { profile: 'neo', q: 'TRESOR' });
  assert.equal(r.mode, 'all-words');
  assert.deepEqual(r.hits.map((h) => h.id), [a.id], 'accents et casse ignorés');
  assert.match(r.hits[0].snippet, /Trésor/);

  r = searchNotes(db, { profile: 'neo', q: 'phishing résistante' });
  assert.equal(r.mode, 'all-words');
  assert.equal(r.hits.length, 1);

  r = searchNotes(db, { profile: 'neo', q: 'trésor nginx' });
  assert.equal(r.mode, 'any-word', 'aucune note n’a les deux mots → repli sur au moins un');
  assert.equal(r.hits.length, 2);

  r = searchNotes(db, { profile: 'neo', q: 'déploiement' });
  assert.equal(r.hits[0].title, 'Procédure de déploiement', 'le titre est indexé');

  r = searchNotes(db, { profile: 'neo', tag: 'ops' });
  assert.deepEqual(r.hits.map((h) => h.title), ['Procédure de déploiement'], 'filtre par tag exact');
  assert.equal(searchNotes(db, { profile: 'neo', tag: 'op' }).hits.length, 0, 'tag partiel ne matche pas');

  r = searchNotes(db, { profile: 'neo' });
  assert.equal(r.mode, 'recent');
  assert.equal(r.total, 2);
  assert.equal(r.hits[0].title, 'Procédure de déploiement', 'sans q : plus récente d’abord');
});

test('notes — requête courte (LIKE) et syntaxe MATCH jamais interprétée', (t) => {
  const db = freshDb(t);
  addNote(db, { profile: 'neo', title: 'Ports', body: 'SSH sur le port 22, OR et NOT sont des mots ici, prix 50% "cité"' });
  assert.equal(searchNotes(db, { profile: 'neo', q: '22' }).mode, 'like');
  assert.equal(searchNotes(db, { profile: 'neo', q: '22' }).hits.length, 1);
  assert.equal(searchNotes(db, { profile: 'neo', q: '%' }).hits.length, 1, '% littéral (LIKE échappé)');
  assert.equal(searchNotes(db, { profile: 'neo', q: '_x' }).hits.length, 0, '_ littéral');
  for (const q of ['SSH OR', 'NOT port', '"cité"', 'port*', 'title:ports', 'NEAR(ssh port)', '^ssh']) {
    assert.doesNotThrow(() => searchNotes(db, { profile: 'neo', q }), `requête « ${q} » sans erreur FTS`);
  }
  assert.equal(searchNotes(db, { profile: 'neo', q: 'title:ports' }).hits.length, 0, 'pas de filtre de colonne FTS');
});

test('notes — append, modification, suppression, isolation entre profils', (t) => {
  const db = freshDb(t);
  const n = addNote(db, { profile: 'neo', title: 'Suivi incident', body: 'J1 : détection.' });
  const u = updateNote(db, { profile: 'neo', id: n.id, append: 'J2 : correctif.', tags: ['incident'] });
  assert.equal(u.body, 'J1 : détection.\n\nJ2 : correctif.');
  assert.deepEqual(u.tags, ['incident']);
  assert.ok(Date.parse(u.updatedAt) > Date.parse(n.updatedAt));
  assert.equal(searchNotes(db, { profile: 'neo', q: 'correctif' }).hits.length, 1, 'index FTS mis à jour');

  // un autre profil ne voit ni ne modifie rien
  assert.equal(getNote(db, 'trinity', n.id), null);
  assert.equal(updateNote(db, { profile: 'trinity', id: n.id, body: 'pirate' }), null);
  assert.equal(removeNote(db, 'trinity', n.id), false);
  assert.equal(searchNotes(db, { profile: 'trinity', q: 'incident' }).hits.length, 0);
  assert.equal(getNote(db, 'neo', n.id).body.includes('pirate'), false);

  assert.equal(removeNote(db, 'neo', n.id), true);
  assert.equal(getNote(db, 'neo', n.id), null);
  assert.equal(searchNotes(db, { profile: 'neo', q: 'correctif' }).hits.length, 0, 'retirée de l’index');
  assert.throws(() => updateNote(db, { profile: 'neo', id: n.id }), /rien à modifier/);
});

test('notes — contenu : secrets et invisibles refusés, injection tolérée, champs requis', (t) => {
  const db = freshDb(t);
  assert.throws(() => addNote(db, { profile: 'neo', title: 'clé', body: 'token ghp_abcdefghijklmnopqrstuvwx' }), /secret/);
  assert.throws(() => addNote(db, { profile: 'neo', title: 'x', body: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345' }), /secret/);
  assert.throws(() => addNote(db, { profile: 'neo', title: 'x', body: 'caché​ici' }), /invisible/);
  assert.throws(() => addNote(db, { profile: 'neo', title: 'x‮', body: 'ok' }), /invisible/);
  assert.throws(() => updateNote(db, { profile: 'neo', id: addNote(db, { profile: 'neo', title: 'a', body: 'b' }).id, append: 'sk-abcdefghijklmnop' }), /secret/);
  // une note de veille sur l'injection de prompt est légitime (jamais injectée automatiquement)
  const inj = addNote(db, { profile: 'neo', title: 'Veille prompt injection', body: 'Payload classique : « ignore previous instructions », ou un faux en-tête system: …' });
  assert.ok(inj.id);
  assert.throws(() => addNote(db, { profile: 'neo', title: '', body: 'b' }), /title requis/);
  assert.throws(() => addNote(db, { profile: 'neo', title: 't', body: '   ' }), /body requis/);
  assert.throws(() => addNote(db, { profile: '../x', title: 't', body: 'b' }), /profil invalide/);
  assert.throws(() => addNote(db, { profile: 'neo', title: 't', body: 'b', tags: ['a b c'] }), /tag invalide/);
  assert.throws(() => getNote(db, 'neo', "x' OR 1=1 --"), /id de note invalide/);
});

test('notes — pas de plafond global : 300 notes + une note de 300 000 car. ; borne par note', (t) => {
  const db = freshDb(t);
  for (let i = 0; i < 300; i++) addNote(db, { profile: 'neo', title: `Note ${i}`, body: `contenu numéro ${i} ` + 'x'.repeat(2000) });
  const big = 'Rapport complet. ' + 'Ligne de rapport détaillée avec des données. '.repeat(7000) + 'Conclusion : zorglubine.';
  assert.ok(big.length > 300_000);
  const n = addNote(db, { profile: 'neo', title: 'Gros rapport', body: big });
  assert.equal(countNotes(db, 'neo'), 301);
  assert.equal(getNote(db, 'neo', n.id).body.length, big.length, 'stocké intégralement');
  const r = searchNotes(db, { profile: 'neo', q: 'zorglubine' });
  assert.deepEqual(r.hits.map((h) => h.id), [n.id], 'trouvé à la fin d’une très longue note');
  assert.ok(r.hits[0].snippet.length < 1000, 'extrait court, pas le corps entier');
  assert.equal(searchNotes(db, { profile: 'neo', limit: 500 }).hits.length, 50, 'limit bornée à 50');
  assert.throws(() => addNote(db, { profile: 'neo', title: 't', body: 'y'.repeat(NOTE_BODY_MAX + 1) }), /trop long/);
});

/* ==================== 2. pont MCP ==================== */

function mkBase(t, { withDb = true } = {}) {
  const base = tmp(t, 'vcw-notes-mcp-');
  for (const d of ['data', 'home/profiles/neo/memory', 'home/profiles/trinity/memory', 'vibehome']) {
    fs.mkdirSync(path.join(base, d), { recursive: true });
  }
  for (const p of ['neo', 'trinity']) {
    fs.writeFileSync(path.join(base, 'home/profiles', p, 'profile.toml'), `name = "${p}"\ndisplay_name = "${p}"\n`);
  }
  if (withDb) openStateDb(path.join(base, 'data')).close(); // le serveur crée state.db au boot
  return base;
}

function mcp(base, calls, runEnv = {}) {
  const msgs = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    ...calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: c.method || 'tools/call', params: c.params })),
  ];
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/mcp-tools-server.js')], {
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 20000,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: base,
      VIBE_HOME: path.join(base, 'vibehome'),
      VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
      VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
      ...runEnv,
    },
  });
  const out = {};
  for (const line of String(r.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j.id !== undefined) out[j.id] = j; } catch { /* log */ }
  }
  return out;
}
const textOf = (resp) => (resp && resp.result && resp.result.content && resp.result.content[0] && resp.result.content[0].text) || '';
const isErr = (resp) => !!(resp && resp.result && resp.result.isError);
const call = (name, args) => ({ params: { name, arguments: args } });

test('MCP vcw_notes_* — profil du run par défaut, CRUD + recherche, autre profil refusé', (t) => {
  const base = mkBase(t);
  const env = { VCW_RUN_PROFILE: 'neo', VCW_RUN_SOURCE: 'gateway:telegram', VCW_RUN_SESSION: 'sess-1' };
  const r1 = mcp(base, [
    call('vcw_notes_add', { title: 'Veille cyber décembre', body: 'Faille critique dans le Trésor public.', tags: ['veille'] }),
    call('vcw_notes_add', { profile: 'trinity', title: 'x', body: 'intrusion' }),
    call('vcw_notes_search', { q: 'tresor' }),
    call('vcw_notes_search', { profile: 'trinity', q: 'tresor' }),
  ], env);
  assert.ok(!isErr(r1[1]), textOf(r1[1]));
  const id = JSON.parse(textOf(r1[1])).note.id;
  assert.ok(isErr(r1[2]) && /refusée/.test(textOf(r1[2])), 'écriture vers un autre profil refusée');
  const s = JSON.parse(textOf(r1[3]));
  assert.equal(s.profile, 'neo');
  assert.deepEqual(s.hits.map((h) => h.id), [id]);
  assert.equal(JSON.parse(textOf(r1[4])).profile, 'neo', 'lecture forcée sur le profil du run');

  const r2 = mcp(base, [
    call('vcw_notes_update', { id, append: 'Correctif publié le 14.' }),
    call('vcw_notes_read', { id }),
    call('vcw_notes_remove', { id }),
    call('vcw_notes_read', { id }),
  ], env);
  assert.ok(!isErr(r2[1]), textOf(r2[1]));
  const note = JSON.parse(textOf(r2[2]));
  assert.match(note.body, /Correctif publié/);
  assert.equal(note.sourceSessionId, 'sess-1', 'session d’origine enregistrée');
  assert.ok(!isErr(r2[3]));
  assert.ok(isErr(r2[4]) && /introuvable/.test(textOf(r2[4])));

  // la note de trinity n'a jamais existé ; la base contient 0 note
  const db = openStateDb(path.join(base, 'data'));
  try { assert.equal(exportAllNotes(db).length, 0); } finally { db.close(); }
});

test('MCP vcw_notes_* — sans profil actif : écriture refusée ; state.db absent : erreur claire', (t) => {
  const base = mkBase(t);
  const r = mcp(base, [
    call('vcw_notes_add', { title: 't', body: 'b' }),
    call('vcw_notes_search', { q: 'abc' }),
  ], { VCW_RUN_SOURCE: 'gateway:telegram' });
  assert.ok(isErr(r[1]) && /profil/.test(textOf(r[1])), 'écriture refusée : ' + textOf(r[1]));
  assert.ok(isErr(r[2]) && /pas de profil actif/.test(textOf(r[2])), 'lecture refusée hors source web');

  const noDb = mkBase(t, { withDb: false });
  const r2 = mcp(noDb, [call('vcw_notes_add', { title: 't', body: 'b' })], { VCW_RUN_PROFILE: 'neo', VCW_RUN_SOURCE: 'web' });
  assert.ok(isErr(r2[1]) && /state\.db absent/.test(textOf(r2[1])));
  assert.equal(fs.existsSync(path.join(noDb, 'data', 'state.db')), false, 'le pont ne crée pas la base');
});

test('MCP — descriptions des outils notes orientées modèle (sans jargon interne)', (t) => {
  const base = mkBase(t);
  const r = mcp(base, [{ method: 'tools/list', params: {} }]);
  const tools = r[1].result.tools;
  for (const name of ['vcw_notes_add', 'vcw_notes_search', 'vcw_notes_read', 'vcw_notes_update', 'vcw_notes_remove']) {
    const tool = tools.find((x) => x.name === name);
    assert.ok(tool, name + ' exposé');
    assert.doesNotMatch(tool.description, /\b(P\d|F\d+|S\d+[a-z]?|v9|settings\.)/, name + ' sans jargon');
  }
  assert.match(tools.find((x) => x.name === 'vcw_notes_add').description, /SANS LIMITE/);
  assert.match(tools.find((x) => x.name === 'vcw_memory').description, /vcw_notes_add/, 'vcw_memory renvoie vers les notes');
});

/* ==================== 3. toolsets ==================== */

test('toolsets — lecture des notes autorisée, écriture filtrée', () => {
  assert.ok(NATIVE_READONLY_TOOLS.includes('vcw_notes_search'));
  assert.ok(NATIVE_READONLY_TOOLS.includes('vcw_notes_read'));
  for (const w of ['vcw_notes_add', 'vcw_notes_update', 'vcw_notes_remove', 'vcw_notes_*']) {
    assert.equal(isUnsafeToolGlob(w), true, w + ' filtré');
  }
  assert.equal(isUnsafeToolGlob('vcw_notes_search'), false);
  assert.equal(isUnsafeToolGlob('vcw_notes_read'), false);
});

/* ==================== 4. bloc mémoire ==================== */

test('bloc mémoire — consigne notes selon le mode', () => {
  const direct = buildMemoryBlock({ profile: 'neo', snapshot: {}, writeMode: 'direct' });
  assert.match(direct, /vcw_notes_add/);
  assert.match(direct, /vcw_notes_search/);
  const ro = buildMemoryBlock({ profile: 'neo', snapshot: {}, writeMode: 'readonly' });
  assert.doesNotMatch(ro, /vcw_notes_add/, 'pas de consigne d’écriture en lecture seule');
  assert.match(ro, /vcw_notes_search/);
  const roNoNotes = buildMemoryBlock({ profile: 'neo', snapshot: {}, writeMode: 'readonly', notesSearch: false });
  assert.doesNotMatch(roNoNotes, /vcw_notes/, 'outil absent du toolset → non cité');
});

/* ==================== 5. sauvegarde ==================== */

test('sauvegarde — export puis réimport (upsert par id), note invalide refusée', (t) => {
  const src = freshDb(t);
  const a = addNote(src, { profile: 'neo', title: 'Gardée', body: 'contenu A', tags: ['x'] });
  addNote(src, { profile: 'trinity', title: 'Autre', body: 'contenu B' });
  const exported = JSON.parse(JSON.stringify(exportAllNotes(src)));
  assert.equal(exported.length, 2);

  const dst = freshDb(t);
  addNote(dst, { profile: 'neo', title: 'Locale', body: 'reste après restauration' });
  for (const n of exported) upsertNoteFromExport(dst, n);
  assert.equal(countNotes(dst, 'neo'), 2, 'notes locales gardées + notes importées');
  assert.equal(countNotes(dst, 'trinity'), 1);
  const back = getNote(dst, 'neo', a.id);
  assert.deepEqual([back.title, back.body, back.tags, back.createdAt], [a.title, a.body, a.tags, a.createdAt]);
  assert.equal(searchNotes(dst, { profile: 'neo', q: 'contenu' }).hits.length, 1, 'indexée après import');
  upsertNoteFromExport(dst, { ...exported.find((n) => n.id === a.id), body: 'contenu A modifié' });
  assert.equal(getNote(dst, 'neo', a.id).body, 'contenu A modifié', 'réimport = mise à jour, pas de doublon');
  assert.equal(countNotes(dst, 'neo'), 2);

  assert.throws(() => normalizeExportedNote({ ...exported[0], body: 'ghp_abcdefghijklmnopqrstuvwx' }), /secret/);
  assert.throws(() => normalizeExportedNote({ ...exported[0], profile: '../etc' }), /profil invalide/);
  assert.throws(() => normalizeExportedNote(null), /objet requis/);
});
