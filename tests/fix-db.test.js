// tests/fix-db.test.js — P2.2/P2.3/P2.4 : module de persistance SQLite partagé (src/core/db.js :
// openStateDb, migrations user_version, tx(), cache de prepare), schéma v1 (sessions, entries,
// entries_fts FTS5 trigram externe + triggers, meta) et entryIndexText (src/core/search.js).
// Tests purs, sans serveur, sans port : répertoires temporaires uniquement (jamais data/ du dépôt).
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-db.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openStateDb, migrate, MIGRATIONS, STATE_DB_FILE, isBusyError } from '../src/core/db.js';
import { entryIndexText, entryIndexRole, searchSessions } from '../src/core/search.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-fixdb-'));
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}
function modeOf(p) {
  return fs.statSync(p).mode & 0o777;
}

function insertSession(s, id) {
  s.prepare(`INSERT INTO sessions(id, created_at, updated_at, title, kind, profile, gateway, source,
             cron_job_id, pinned, active_run_id, vibe_session_id, meta)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, Date.now(), Date.now(), 'titre ' + id, 'vibe', null, null, null, null, 0, null, null, '{}');
}
function insertEntry(s, sessionId, seq, entryId, text, extra = {}) {
  s.prepare('INSERT INTO entries(session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(sessionId, seq, entryId, extra.runId ?? null, extra.role ?? null, extra.type ?? null,
      text, extra.ts ?? Date.now(), extra.data ?? JSON.stringify({ id: entryId }));
}
function ftsMatch(s, q) {
  return s.prepare(`SELECT e.entry_id FROM entries e JOIN entries_fts f ON e.rowid = f.rowid
                    WHERE entries_fts MATCH ? ORDER BY e.seq`).all(q);
}

/* ==================== P2.2 — openStateDb : perms, pragmas, double ouverture ==================== */

test('P2.2 — openStateDb : dossier 0700, fichier state.db 0600, WAL, busy_timeout, foreign_keys, double ouverture sans erreur', () => {
  const dir = tmpDir();
  try {
    const dataDir = path.join(dir, 'data');
    const a = openStateDb(dataDir);
    assert.equal(modeOf(dataDir), 0o700, 'dossier 0700');
    assert.equal(path.basename(a.path), STATE_DB_FILE);
    assert.equal(modeOf(a.path), 0o600, 'fichier 0600');
    assert.equal(a.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(a.db.prepare('PRAGMA synchronous').get().synchronous, 1); // NORMAL
    assert.equal(a.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(a.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    // deuxième connexion sur le même fichier : aucune erreur (WAL), les commits se voient
    const b = openStateDb(dataDir);
    insertSession(a, 's1');
    assert.equal(b.prepare('SELECT count(*) c FROM sessions').get().c, 1);
    insertSession(b, 's2');
    assert.equal(a.prepare('SELECT count(*) c FROM sessions').get().c, 2);
    a.close();
    b.close();
    a.close(); // close idempotent
  } finally {
    cleanup(dir);
  }
});

test('P2.2 — migrations idempotentes via PRAGMA user_version + migrate() sur DatabaseSync nue', () => {
  const dir = tmpDir();
  try {
    const dataDir = path.join(dir, 'data');
    const s = openStateDb(dataDir);
    assert.ok(MIGRATIONS.length >= 1);
    assert.equal(s.userVersion, MIGRATIONS.length);
    assert.equal(migrate(s.db), MIGRATIONS.length); // rejouer ne change rien
    s.close();
    const s2 = openStateDb(dataDir); // réouverture : rien à rejouer
    assert.equal(s2.userVersion, MIGRATIONS.length);
    for (const t of ['sessions', 'entries', 'entries_fts', 'meta']) {
      assert.ok(s2.db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(t), 'table ' + t);
    }
    s2.close();
    // migrate() exporté fonctionne sur une DatabaseSync nue
    const raw = new DatabaseSync(path.join(dir, 'raw.db'));
    assert.equal(migrate(raw), MIGRATIONS.length);
    assert.equal(Number(raw.prepare('PRAGMA user_version').get().user_version), MIGRATIONS.length);
    raw.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2 — tx() : commit + valeur de retour, rollback sur erreur, tx imbriquée aplatie', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    const n = s.tx((h) => {
      insertSession(h, 's1');
      h.tx((h2) => insertSession(h2, 's2')); // imbriquée : même transaction, pas de BEGIN dans BEGIN
      return 42;
    });
    assert.equal(n, 42);
    assert.equal(s.prepare('SELECT count(*) c FROM sessions').get().c, 2);
    assert.throws(() => s.tx((h) => { insertSession(h, 's3'); throw new Error('boom'); }), /boom/);
    assert.equal(s.prepare("SELECT count(*) c FROM sessions WHERE id = 's3'").get().c, 0, 'rollback effectif');
    s.tx((h) => insertSession(h, 's4')); // la connexion reste utilisable après un rollback
    assert.equal(s.prepare("SELECT count(*) c FROM sessions WHERE id = 's4'").get().c, 1);
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2 — prepare() : cache de statements (même objet pour le même SQL) + isBusyError', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    assert.equal(s.prepare('SELECT 1'), s.prepare('SELECT 1'));
    assert.notEqual(s.prepare('SELECT 2'), s.prepare('SELECT 1'));
    assert.ok(isBusyError({ errcode: 5 }));
    assert.ok(isBusyError({ errcode: 6 }));
    assert.ok(isBusyError(new Error('database is locked')));
    assert.ok(!isBusyError(new Error('syntax error')));
    assert.ok(!isBusyError(null));
    s.close();
  } finally {
    cleanup(dir);
  }
});

/* ==================== P2.3 — schéma v1 : FTS synchronisée, contraintes, index ==================== */

test('P2.3 — insert/update/delete d’entries garde entries_fts synchronisée (MATCH) + UNIQUE + cascade', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    insertSession(s, 's1');
    insertEntry(s, 's1', 1, 'e1', 'La Mémoire du profil est persistante', { role: 'assistant', type: 'assistant' });
    insertEntry(s, 's1', 2, 'e2', 'autre contenu', { role: 'user', type: 'user' });
    // INSERT → indexé (via le trigger entries_ai)
    assert.deepEqual(ftsMatch(s, 'memoire').map((r) => r.entry_id), ['e1']);
    assert.equal(s.prepare('SELECT count(*) c FROM entries_fts').get().c, 2);
    // UPDATE → delete old + insert new (trigger entries_au)
    s.prepare('UPDATE entries SET text = ? WHERE session_id = ? AND seq = ?').run('texte modifié mémoire', 's1', 1);
    assert.equal(ftsMatch(s, 'persistante').length, 0);
    assert.deepEqual(ftsMatch(s, 'modifié').map((r) => r.entry_id), ['e1']);
    // DELETE → plus indexé (trigger entries_ad)
    s.prepare('DELETE FROM entries WHERE session_id = ? AND seq = ?').run('s1', 2);
    assert.equal(ftsMatch(s, 'contenu').length, 0);
    assert.equal(s.prepare('SELECT count(*) c FROM entries_fts').get().c, 1);
    // UNIQUE(session_id, entry_id)
    assert.throws(() => insertEntry(s, 's1', 3, 'e1', 'doublon'), /UNIQUE/i);
    // ON DELETE CASCADE (foreign_keys=ON) : supprimer la session vide entries ET entries_fts
    s.prepare('DELETE FROM sessions WHERE id = ?').run('s1');
    assert.equal(s.prepare('SELECT count(*) c FROM entries').get().c, 0);
    assert.equal(s.prepare('SELECT count(*) c FROM entries_fts').get().c, 0);
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.3 — FTS5 trigram remove_diacritics : « memoire » trouve « Mémoire » (casse + accents)', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    insertSession(s, 's1');
    insertEntry(s, 's1', 1, 'e1', 'La Mémoire du profil est persistante');
    insertEntry(s, 's1', 2, 'e2', 'Un texte sans accent');
    assert.deepEqual(ftsMatch(s, 'memoire').map((r) => r.entry_id), ['e1']);
    assert.deepEqual(ftsMatch(s, 'MEMOIRE').map((r) => r.entry_id), ['e1']);
    assert.deepEqual(ftsMatch(s, 'mémoire').map((r) => r.entry_id), ['e1']);
    assert.deepEqual(ftsMatch(s, 'persistante').map((r) => r.entry_id), ['e1']);
    assert.equal(ftsMatch(s, 'absent').length, 0);
    // contenu externe : la colonne text de entries_fts est relue depuis entries
    const row = s.prepare('SELECT text FROM entries_fts WHERE entries_fts MATCH ?').get('memoire');
    assert.ok(String(row.text).includes('Mémoire'));
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.3 — schéma v1 : table meta + index sessions/entries + triggers FTS', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    s.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('k', 'v');
    assert.equal(s.prepare('SELECT value FROM meta WHERE key = ?').get('k').value, 'v');
    const idx = (tbl) => s.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name = ?").all(tbl).map((r) => r.name);
    for (const n of ['sessions_updated_at', 'sessions_profile', 'sessions_gateway', 'sessions_cron_job_id']) {
      assert.ok(idx('sessions').includes(n), 'index sessions.' + n);
    }
    assert.ok(idx('entries').includes('entries_session_ts'), 'index entries(session_id, ts)');
    const trg = s.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => r.name);
    for (const n of ['entries_ai', 'entries_ad', 'entries_au']) assert.ok(trg.includes(n), 'trigger ' + n);
    // colonne text de entries : on y met le blob entryIndexText (rôle + contenu) — FTS le retrouve
    insertSession(s, 's9');
    insertEntry(s, 's9', 1, 'e9', entryIndexText({ type: 'message', role: 'user', content: [{ type: 'text', text: 'Mémoire retrouvée' }] }), { role: 'user', type: 'message' });
    assert.deepEqual(ftsMatch(s, 'memoire').map((r) => r.entry_id), ['e9']);
    assert.deepEqual(ftsMatch(s, 'user').map((r) => r.entry_id), ['e9'], 'le rôle normalisé fait partie du texte indexé');
    s.close();
  } finally {
    cleanup(dir);
  }
});

/* ==================== P2.4 — entryIndexText : 4 formats + rôles normalisés ==================== */

test('P2.4 — entryIndexText/entryIndexRole : formats headless, ACP, import, Mistral', () => {
  // --- headless (lignes NDJSON vibe) ---
  let t = entryIndexText({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Réponse headless' }] });
  assert.ok(t.startsWith('assistant\n'), 'rôle normalisé en tête : ' + JSON.stringify(t));
  assert.ok(t.includes('Réponse headless'));
  assert.equal(entryIndexRole({ type: 'message', role: 'user', content: 'salut' }), 'user');
  // record headless { op:'append_entry', entry:{…} }
  t = entryIndexText({ op: 'append_entry', entry: { role: 'user', type: 'user', content: 'salut record' } });
  assert.ok(t.startsWith('user\n'));
  assert.ok(t.includes('salut record'));
  // reasoning headless
  assert.equal(entryIndexRole({ type: 'reasoning', text: 'je réfléchis' }), 'reasoning');
  assert.ok(entryIndexText({ type: 'reasoning', text: 'je réfléchis' }).includes('je réfléchis'));

  // --- ACP (vibe-acp.js pushEntry) ---
  t = entryIndexText({ id: 'acp-reasoning-r1', type: 'reasoning', reasoning: 'pensée ACP cumulée' });
  assert.ok(t.startsWith('reasoning\n'));
  assert.ok(t.includes('pensée ACP cumulée'));
  t = entryIndexText({ id: 'acp-msg-1', type: 'assistant', role: 'assistant', text: 'réponse ACP' });
  assert.ok(t.startsWith('assistant\n'));
  assert.ok(t.includes('réponse ACP'));
  // tool call ACP : nom + sortie courte
  t = entryIndexText({ id: 'acp-tool-1', type: 'tool', name: 'read_file', status: 'completed', output: 'contenu du fichier', input: { path: '/x' } });
  assert.ok(t.startsWith('tool\n'));
  assert.ok(t.includes('read_file'));
  assert.ok(t.includes('contenu du fichier'));
  assert.ok(!t.includes('/x'), 'input non indexé');
  // sortie tronquée (« sortie courte »)
  const longOut = 'x'.repeat(1000);
  t = entryIndexText({ type: 'tool', name: 'bash', output: longOut });
  assert.ok(t.length < 600, 'sortie tronquée');
  // plan ACP
  t = entryIndexText({ id: 'acp-plan', type: 'plan', entries: [{ content: 'étape 1' }, { content: 'étape 2' }] });
  assert.ok(t.startsWith('plan\n'));
  assert.ok(t.includes('étape 1') && t.includes('étape 2'));
  // effect ACP (permission refusée)
  t = entryIndexText({ id: 'acp-perm-1', type: 'effect', title: 'Permission refusée', detail: { kind: 'permission_denied', message: 'outil bash' } });
  assert.ok(t.startsWith('effect\n'));
  assert.ok(t.includes('Permission refusée'));
  assert.ok(t.includes('outil bash'));

  // --- import (export JSON : objets arbitraires) ---
  t = entryIndexText({ role: 'assistant', text: 'entrée importée' });
  assert.ok(t.includes('assistant') && t.includes('entrée importée'));
  t = entryIndexText({ text: 'texte nu' });
  assert.ok(t.includes('texte nu'));

  // --- Mistral (src/features/mistral.js) ---
  t = entryIndexText({ type: 'message', role: 'user', content: [{ type: 'text', text: 'hello mistral' }] });
  assert.ok(t.startsWith('user\n'));
  assert.ok(t.includes('hello mistral'));
  t = entryIndexText({ type: 'reasoning', role: 'assistant', text: 'raisonnement mistral' });
  assert.ok(t.startsWith('reasoning\n'), 'reasoning prime sur role=assistant');
  assert.ok(t.includes('raisonnement mistral'));
  t = entryIndexText({ type: 'message', role: 'assistant', content: [
    { type: 'tool_use', name: 'bash', input: { command: 'ls' } },
    { type: 'text', text: 'voici le résultat' },
  ] });
  assert.ok(t.includes('bash'), 'nom du tool_use indexé');
  assert.ok(t.includes('voici le résultat'));

  // --- divers ---
  assert.equal(entryIndexText(null), '');
  assert.equal(entryIndexText('x'), '');
  assert.equal(entryIndexRole(null), 'entry');
  assert.equal(entryIndexRole({ type: 'plan' }), 'plan');
  assert.equal(entryIndexRole({ type: 'weird' }), 'entry');
});

test('P2.4 — searchSessions existant inchangé (régression de façade)', () => {
  const r = searchSessions([{ id: 's', title: 't', kind: 'vibe', entries: [{ text: 'bonjour le monde' }] }], 'monde');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].sessionId, 's');
  assert.equal(searchSessions([], 'x').hits.length, 0); // q < 2 car.
});
