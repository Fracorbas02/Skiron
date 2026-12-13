// tests/fix-search-words.test.js — recherche à plusieurs mots dans les sessions
// (searchSessions, vcw_sessions_search, GET /api/sessions/search) : avant, la requête entière
// était une phrase exacte → « mémoire profil » ne trouvait rien si les deux mots ne se suivaient
// pas. Maintenant : 1. phrase exacte (en tête), 2. tous les mots dans n'importe quel ordre,
// 3. à défaut au moins un mot. Mêmes passes pour le moteur FTS (state.db) et en mémoire.
// Node stdlib uniquement ; répertoires temporaires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStateDb } from '../src/core/db.js';
import { createStore } from '../src/core/store.js';
import { searchSessions, snippetForQuery, queryWords } from '../src/core/search.js';
import { fallbackSearchSessions } from '../src/mcp-tools-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = 1_800_000_000_000;

const SESSIONS = [
  { id: 'a', title: 'phrase', entries: ['On parle de la mémoire du profil neo ici.'] },
  { id: 'b', title: 'désordre', entries: ['Le profil a été créé hier ; sa mémoire est vide.'] },
  { id: 'c', title: 'un seul mot', entries: ['Rien sur la mémoire ici.'] },
  { id: 'd', title: 'hors sujet', entries: ['Déploiement nginx et certificats.'] },
];
const toSession = (s, i) => ({
  id: s.id, title: s.title, kind: 'vibe', profile: 'neo', createdAt: NOW + i, updatedAt: NOW + i,
  entries: s.entries.map((text, j) => ({ id: `${s.id}-e${j}`, type: 'message', role: 'user', text, ts: NOW + i * 10 + j })),
});

function seedDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-search-words-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  SESSIONS.forEach((s, i) => store.insertSession(toSession(s, i)));
  return { dir, db };
}
const ids = (r) => r.hits.map((h) => h.sessionId);

for (const [engine, search] of [
  ['FTS (state.db)', (t) => { const { db } = seedDb(t); return (q, o) => searchSessions(db, q, o); }],
  ['en mémoire', () => { const list = SESSIONS.map(toSession); return (q, o) => searchSessions(list, q, o); }],
]) {
  test(`${engine} — phrase exacte en tête, puis tous les mots dans n'importe quel ordre`, (t) => {
    const s = search(t);
    const r = s('mémoire du profil');
    assert.equal(r.mode, 'all-words');
    assert.equal(ids(r)[0], 'a', 'la phrase exacte est en tête');
    assert.deepEqual(new Set(ids(r)), new Set(['a', 'b']), 'b contient les deux mots dans un autre ordre ; c n’a pas « profil »');

    const r2 = s('profil memoire');
    assert.equal(r2.mode, 'all-words', 'ordre inversé et sans accent');
    assert.deepEqual(new Set(ids(r2)), new Set(['a', 'b']));
    assert.match(r2.hits.find((h) => h.sessionId === 'b').snippet, /profil|mémoire/i, 'extrait centré sur un mot trouvé');
  });

  test(`${engine} — aucun message avec tous les mots → au moins un mot ; un seul mot ; rien`, (t) => {
    const s = search(t);
    const r = s('mémoire zorglub');
    assert.equal(r.mode, 'any-word');
    assert.deepEqual(new Set(ids(r)), new Set(['a', 'b', 'c']));
    const one = s('nginx');
    assert.equal(one.mode, 'phrase');
    assert.deepEqual(ids(one), ['d']);
    assert.equal(s('zorglub blurp').hits.length, 0);
  });

  test(`${engine} — limit respectée sur l'ensemble des passes, sans doublon`, (t) => {
    const s = search(t);
    const r = s('mémoire profil', { limit: 1 });
    assert.equal(r.hits.length, 1);
    const all = s('mémoire profil', { limit: 50 });
    assert.equal(new Set(all.hits.map((h) => h.sessionId + '/' + (h.seq ?? h.ts))).size, all.hits.length, 'pas de doublon');
  });
}

test('FTS — mots courts ignorés pour l’élargissement, syntaxe FTS toujours littérale', (t) => {
  const { db } = seedDb(t);
  // « de » (2 car.) n'est pas indexable en trigram : seul « nginx » sert à élargir
  assert.deepEqual(ids(searchSessions(db, 'nginx de')), ['d']);
  for (const q of ['mémoire OR nginx', 'NOT profil', 'mémoire*', 'title:phrase', 'NEAR(mémoire profil)', '"profil" "mémoire"']) {
    assert.doesNotThrow(() => searchSessions(db, q), q);
  }
  // « OR » n'est jamais un opérateur : chaque mot reste une phrase littérale
  const r = searchSessions(db, 'mémoire OR nginx');
  assert.ok(!ids(r).includes('d') || r.mode === 'any-word', 'pas de OR implicite tant que tous les mots ne sont pas absents');
});

test('helpers — queryWords et snippetForQuery', () => {
  assert.deepEqual(queryWords('  a  bb ccc bb ', 3), ['ccc']);
  assert.deepEqual(queryWords('mémoire profil mémoire'), ['mémoire', 'profil']);
  const text = 'x'.repeat(500) + ' le profil ' + 'y'.repeat(500);
  assert.match(snippetForQuery(text, 'mémoire profil'), /profil/, 'centré sur le mot présent, pas sur le début du texte');
  assert.match(snippetForQuery('la mémoire du profil', 'mémoire du profil'), /mémoire du profil/);
});

test('repli JSON du pont (fallbackSearchSessions) — même moteur, forme des hits inchangée', () => {
  const r = fallbackSearchSessions(SESSIONS.map(toSession), 'profil mémoire');
  assert.equal(r.mode, 'all-words');
  assert.deepEqual(new Set(ids(r)), new Set(['a', 'b']));
  assert.ok(r.hits.every((h) => !('projectId' in h)), 'pas de projectId (forme historique)');
});

test('MCP vcw_sessions_search — plusieurs mots dans le désordre trouvés, mode expliqué au modèle', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-search-mcp-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const db = openStateDb(path.join(base, 'data'));
  const store = createStore(path.join(base, 'data'), { db });
  SESSIONS.forEach((s, i) => store.insertSession(toSession(s, i)));
  db.close();
  const msgs = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vcw_sessions_search', arguments: { q: 'profil mémoire' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'vcw_sessions_search', arguments: { q: 'mémoire zorglub' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
  ];
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/mcp-tools-server.js')], {
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000,
    env: { PATH: '/usr/bin:/bin', HOME: base, VIBE_HOME: base, VIBECODEWEB_DATA_DIR: path.join(base, 'data'), VIBECODEWEB_HOME_DIR: path.join(base, 'home') },
  });
  const out = {};
  for (const line of String(r.stdout || '').split('\n')) {
    try { const j = JSON.parse(line); if (j.id !== undefined) out[j.id] = j; } catch { /* log */ }
  }
  const text1 = out[1].result.content[0].text;
  assert.match(text1, /2 occurrence\(s\)/, text1);
  assert.match(text1, /tous les mots/);
  assert.match(text1, /\[b — désordre/);
  assert.match(out[2].result.content[0].text, /au moins un mot/);
  const desc = out[3].result.tools.find((x) => x.name === 'vcw_sessions_search').description;
  assert.doesNotMatch(desc, /P2\.|FTS5|entries_fts|sessions\.json/, 'description sans jargon interne');
});
