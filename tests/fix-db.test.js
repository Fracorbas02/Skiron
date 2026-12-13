// tests/fix-db.test.js — P2.2/P2.3/P2.4 : module de persistance SQLite partagé (src/core/db.js :
// openStateDb, migrations user_version, tx(), cache de prepare), schéma v1 (sessions, entries,
// entries_fts FTS5 trigram externe + triggers, meta) et entryIndexText (src/core/search.js).
// P2.2b — correctifs du relecteur adversarial (rapport verify-p2w1) : recursive_triggers=ON +
// OR REPLACE vs FTS + integrity-check/rebuild, ordre PRAGMA + vérification WAL (ensureWalMode),
// migration v2 entry_id NOT NULL (+ base du futur throw), tx() thenable + _inTx, hardenFilePerms,
// troncature à 400 car. du contenu tool_result / reasoning (anti-fuite d'index), store upsertEntry
// en INSERT..ON CONFLICT DO UPDATE + UUID généré, smoke FTS5 (assertFts5Available), umask 0o077
// en tête de bin/vcw.js + src/mcp-tools-server.js, regex node|nodejs (tools.js), engines <25.
// Tests purs, sans serveur, sans port : répertoires temporaires uniquement (jamais data/ du dépôt).
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-db.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  openStateDb, migrate, MIGRATIONS, STATE_DB_FILE, isBusyError,
  ensureWalMode, hardenFilePerms, fts5SmokeTest, assertFts5Available,
} from '../src/core/db.js';
import { entryIndexText, entryIndexRole, searchSessions } from '../src/core/search.js';
import { createStore } from '../src/core/store.js';
import { __test as toolsTest } from '../src/features/tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/* ==================== P2.2b — correctifs du relecteur adversarial (verify-p2w1) ==================== */

test('P2.2b — recursive_triggers=ON à l\'ouverture + INSERT OR REPLACE ne contourne plus les triggers FTS5 (integrity-check + rebuild)', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    // PRAGMA recursive_triggers=ON posé ET vérifié à l'ouverture
    assert.equal(Number(s.db.prepare('PRAGMA recursive_triggers').get().recursive_triggers), 1, 'recursive_triggers=ON');
    insertSession(s, 's1');
    insertEntry(s, 's1', 1, 'e1', 'alpha ancien texte');
    insertEntry(s, 's1', 2, 'e2', 'beta autre');
    // contournement classique : INSERT OR REPLACE (avec recursive_triggers=0, le trigger
    // AFTER DELETE ne tirait pas → l'ancien texte restait indexé dans entries_fts = fuite)
    s.db.exec(`INSERT OR REPLACE INTO entries(session_id, seq, entry_id, run_id, role, type, text, ts, data)
      VALUES ('s1', 1, 'e1', NULL, 'assistant', 'assistant', 'gamma nouveau texte', 99, '{}')`);
    assert.equal(ftsMatch(s, 'alpha').length, 0, 'l\'ancien texte n\'est plus foundable (trigger delete tiré)');
    assert.deepEqual(ftsMatch(s, 'gamma').map((r) => r.entry_id), ['e1']);
    assert.deepEqual(ftsMatch(s, 'beta').map((r) => r.entry_id), ['e2']);
    // contrôle d'intégrité FTS5 (ne throw pas) + rebuild possible et idempotent
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')`);
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('rebuild')`);
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')`);
    assert.deepEqual(ftsMatch(s, 'gamma').map((r) => r.entry_id), ['e1'], 'rebuild : FTS resynchronisée depuis entries');
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — PRAGMA dans le bon ordre + vérification : busy_timeout avant journal_mode, ensureWalMode throw si !== wal (sauf :memory:)', () => {
  const dir = tmpDir();
  try {
    // base FICHIER en journal_mode=DELETE → ensureWalMode throw clair
    const f = path.join(dir, 'delete-mode.db');
    const raw = new DatabaseSync(f);
    raw.exec('PRAGMA journal_mode=DELETE');
    assert.equal(String(raw.prepare('PRAGMA journal_mode').get().journal_mode), 'delete');
    assert.throws(() => ensureWalMode(raw, f), /wal/i);
    raw.close();
    // :memory: accepté (rien à persister)
    const mem = new DatabaseSync(':memory:');
    assert.doesNotThrow(() => ensureWalMode(mem, ':memory:'));
    mem.close();
    // openStateDb : busy_timeout relu = 5000, WAL vérifié en relisant le pragma
    const s = openStateDb(path.join(dir, 'data'));
    assert.equal(Number(s.db.prepare('PRAGMA busy_timeout').get().timeout), 5000, 'busy_timeout posé (avant journal_mode)');
    assert.equal(ensureWalMode(s.db, s.path), 'wal', 'journal_mode relu = wal');
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — migration v2 : entry_id NOT NULL (rebuild, rowids préservés, NULL→UUID, FTS rebuild) + base « du futur » throw', () => {
  const dir = tmpDir();
  try {
    // (a) base fraîche : schéma v6, entry_id NOT NULL, user_version = MIGRATIONS.length
    // (p4c — v3 ajoute memory_pending, P4.5 ; p4d — v4 ajoute profile_stats, P4.6 ; p5b — v5 ajoute cron_executions, P5.2 ; v6 ajoute notes)
    const s = openStateDb(path.join(dir, 'data'));
    assert.equal(MIGRATIONS.length, 6, 'v1 (schéma) + v2 (entry_id NOT NULL) + v3 (memory_pending P4.5) + v4 (profile_stats P4.6) + v5 (cron_executions P5.2) + v6 (notes)');
    assert.equal(s.userVersion, 6);
    const col = s.db.prepare('PRAGMA table_info(entries)').all().find((c) => c.name === 'entry_id');
    assert.equal(col.notnull, 1, 'entry_id NOT NULL');
    insertSession(s, 's1');
    assert.throws(() => s.db.exec(`INSERT INTO entries(session_id, seq, entry_id, text) VALUES ('s1', 1, NULL, 'y')`), /NOT NULL/i);
    s.close();

    // (b) base v1 legacy avec entry_id NULL → migrate() applique v2 : UUID, rowids préservés, FTS OK
    const legacyPath = path.join(dir, 'legacy.db');
    const raw = new DatabaseSync(legacyPath);
    raw.exec('PRAGMA journal_mode=WAL');
    MIGRATIONS[0](raw); // schéma v1
    raw.prepare('PRAGMA user_version = 1').run();
    raw.exec(`INSERT INTO sessions(id, meta) VALUES ('s1', '{}')`);
    raw.exec(`INSERT INTO entries(session_id, seq, entry_id, text, ts, data) VALUES ('s1', 1, 'e1', 'Mémoire legacy', 1, '{}')`);
    raw.exec(`INSERT INTO entries(session_id, seq, entry_id, text, ts, data) VALUES ('s1', 2, NULL, 'sans id un', 2, '{}')`);
    raw.exec(`INSERT INTO entries(session_id, seq, entry_id, text, ts, data) VALUES ('s1', 3, NULL, 'sans id deux', 3, '{}')`);
    assert.equal(Number(raw.prepare('PRAGMA user_version').get().user_version), 1);
    assert.equal(migrate(raw), 6, 'v2 (entry_id NOT NULL) + v3 (memory_pending) + v4 (profile_stats) + v5 (cron_executions P5.2) + v6 (notes) appliquées');
    const rows = raw.prepare('SELECT rowid, seq, entry_id, text FROM entries ORDER BY seq').all();
    assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3]);
    assert.deepEqual(rows.map((r) => r.rowid), [1, 2, 3], 'rowids préservés (content_rowid de entries_fts)');
    assert.equal(rows[0].entry_id, 'e1', 'entry_id existant conservé');
    assert.match(String(rows[1].entry_id), UUID_RE, 'NULL → UUID généré');
    assert.match(String(rows[2].entry_id), UUID_RE);
    assert.notEqual(rows[1].entry_id, rows[2].entry_id);
    assert.equal(Number(raw.prepare('PRAGMA table_info(entries)').all().find((c) => c.name === 'entry_id').notnull), 1);
    // FTS cohérente après le rebuild + integrity-check OK
    const m = raw.prepare(`SELECT e.entry_id FROM entries e JOIN entries_fts f ON e.rowid = f.rowid WHERE entries_fts MATCH ? ORDER BY e.seq`).all('memoire');
    assert.deepEqual(m.map((r) => r.entry_id), ['e1']);
    raw.exec(`INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')`);
    // triggers recréés et fonctionnels après le rebuild
    raw.exec(`INSERT INTO entries(session_id, seq, entry_id, text) VALUES ('s1', 4, 'e4', 'après rebuild delta')`);
    const m2 = raw.prepare(`SELECT e.entry_id FROM entries e JOIN entries_fts f ON e.rowid = f.rowid WHERE entries_fts MATCH ?`).all('delta');
    assert.deepEqual(m2.map((r) => r.entry_id), ['e4']);
    raw.close();

    // (c) base du futur : user_version > MIGRATIONS.length → throw explicite
    const fut = new DatabaseSync(path.join(dir, 'future.db'));
    fut.prepare(`PRAGMA user_version = ${MIGRATIONS.length + 5}`).run();
    assert.throws(() => migrate(fut), /FUTURE|user_version/i);
    fut.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — tx() : thenable retourné par fn → ROLLBACK + throw ; _inTx remis à false UNIQUEMENT si le ROLLBACK a réussi', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    // fn retourne une promesse → la tx aurait été COMMITée avant l'exécution de fn : ROLLBACK + throw
    assert.throws(
      () => s.tx((h) => { insertSession(h, 'sx'); return Promise.resolve(1); }),
      /promesse|thenable|synchrone/i,
    );
    assert.equal(s.prepare("SELECT count(*) c FROM sessions WHERE id = 'sx'").get().c, 0, 'rollback effectif');
    assert.equal(s._inTx, false, '_inTx remis à false après un rollback réussi');
    // erreur classique → rollback + _inTx false + connexion réutilisable
    assert.throws(() => s.tx((h) => { insertSession(h, 'sy'); throw new Error('boom'); }), /boom/);
    assert.equal(s._inTx, false);
    assert.equal(s.prepare("SELECT count(*) c FROM sessions WHERE id = 'sy'").get().c, 0);
    s.tx((h) => insertSession(h, 'ok1'));
    assert.equal(s.prepare("SELECT count(*) c FROM sessions WHERE id = 'ok1'").get().c, 1);
    // ROLLBACK impossible (mock) → _inTx RESTE true : on ne masque pas un état de tx inconnu
    const origExec = s.db.exec.bind(s.db);
    s.db.exec = (sql) => {
      if (String(sql).trim().toUpperCase() === 'ROLLBACK') throw new Error('pas de tx active');
      return origExec(sql);
    };
    assert.throws(() => s.tx((h) => { insertSession(h, 'sz'); throw new Error('boom2'); }), /boom2/);
    assert.equal(s._inTx, true, '_inTx conservé quand le ROLLBACK échoue');
    s.db.exec = origExec;
    try { origExec('ROLLBACK'); } catch { /* tx déjà fermée */ }
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — hardenFilePerms : chmod en try/catch + log (jamais de throw, retourne false en échec)', () => {
  const dir = tmpDir();
  try {
    assert.equal(hardenFilePerms(path.join(dir, 'absent.db'), 0o600, 'absent.db'), false, 'chmod en échec → false, PAS de throw');
    const f = path.join(dir, 'x.db');
    fs.writeFileSync(f, 'x');
    assert.equal(hardenFilePerms(f, 0o600, 'x.db'), true);
    assert.equal(modeOf(f), 0o600);
    // openStateDb fonctionne même si le chmod du fichier db échoue (fs read-only simulé impossible ici,
    // mais le chemin est try/catch : on vérifie juste que l'ouverture durcit quand même)
    const s = openStateDb(path.join(dir, 'data'));
    assert.equal(modeOf(s.path), 0o600, 'state.db 0600');
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — entryIndexText : troncature à 400 car. du contenu tool_result (string/array) et du reasoning (anti-fuite d\'index)', () => {
  const SECRET_T = 'SECRET_TOOL_XYZW';
  const SECRET_A = 'SECRET_ARR_XYZW';
  const SECRET_R = 'SECRET_REASON_XYZW';
  const SECRET_RT = 'SECRET_RTEXT_XYZW';
  // tool_result, content STRING au-delà de 400 car. → non indexé
  let t = entryIndexText({ type: 'tool', name: 'read_file', content: 'A'.repeat(500) + SECRET_T });
  assert.ok(!t.includes(SECRET_T), 'secret au-delà de 400 car. non indexé (content string)');
  // tool_result, content ARRAY au-delà de 400 car. → non indexé
  t = entryIndexText({ type: 'tool', name: 'read_file', content: [{ type: 'text', text: 'B'.repeat(500) + SECRET_A }] });
  assert.ok(!t.includes(SECRET_A), 'secret au-delà de 400 car. non indexé (content array)');
  // output/error tronqués à 400 (déjà le cas) : un secret en position > 400 non indexé
  t = entryIndexText({ type: 'tool', name: 'bash', output: 'O'.repeat(500) + SECRET_T });
  assert.ok(!t.includes(SECRET_T));
  // reasoning (champ ACP) au-delà de 400 car. → non indexé ; le texte principal, lui, est indexé
  t = entryIndexText({ type: 'assistant', role: 'assistant', text: 'réponse ok', reasoning: 'R'.repeat(500) + SECRET_R });
  assert.ok(!t.includes(SECRET_R), 'secret reasoning au-delà de 400 car. non indexé');
  assert.ok(t.includes('réponse ok'), 'texte principal toujours indexé');
  // entry reasoning : son texte est tronqué à 400 car. aussi
  t = entryIndexText({ type: 'reasoning', text: 'T'.repeat(500) + SECRET_RT });
  assert.ok(!t.includes(SECRET_RT), 'secret reasoning (entry) au-delà de 400 car. non indexé');
  // MAIS un secret DANS les 400 premiers caractères reste foundable
  t = entryIndexText({ type: 'tool', name: 'read_file', content: 'C'.repeat(100) + SECRET_T + 'D'.repeat(500) });
  assert.ok(t.includes(SECRET_T), 'secret dans les 400 premiers car. indexé (extrait)');
});

test('P2.2b — pipeline FTS complète : un secret au-delà de la troncature n\'est PAS foundable en MATCH', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    const store = createStore(dir, { db: s });
    store.insertSession({ id: 's1', title: 't', entries: [] });
    const SECRET = 'SECRET_FTS_XYZW';
    // secret au-delà de 400 car. dans le content d'un tool_result → PAS dans entries.text → pas de MATCH
    store.appendEntry('s1', { type: 'tool', name: 'bash', content: 'E'.repeat(600) + SECRET, ts: 1 });
    // secret dans les 400 premiers car. → foundable (contrôle positif)
    store.appendEntry('s1', { type: 'tool', name: 'bash', content: 'F'.repeat(50) + SECRET, ts: 2 });
    // secret au-delà de 400 car. dans un reasoning → pas de MATCH non plus
    store.appendEntry('s1', { type: 'reasoning', reasoning: 'G'.repeat(600) + SECRET, ts: 3 });
    assert.equal(ftsMatch(s, SECRET.toLowerCase()).length, 1, 'seul l\'extrait dans les 400 premiers car. est foundable');
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')`);
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — store : 2 appendEntry sans id → 2 rows distinctes (pas de doublon silencieux) ; upsertEntry = INSERT..ON CONFLICT DO UPDATE (jamais OR REPLACE)', () => {
  const dir = tmpDir();
  try {
    const s = openStateDb(path.join(dir, 'data'));
    const store = createStore(dir, { db: s });
    store.insertSession({ id: 's1', title: 't', entries: [] });
    // 2 inserts sans id → 2 rows, entry_id générés (UUID), distincts — jamais de NULL ni de doublon silencieux
    assert.equal(store.appendEntry('s1', { text: 'sans id un' }), 1);
    assert.equal(store.appendEntry('s1', { text: 'sans id deux' }), 2);
    let rows = s.prepare('SELECT seq, entry_id FROM entries WHERE session_id = ? ORDER BY seq').all('s1');
    assert.equal(rows.length, 2);
    assert.match(String(rows[0].entry_id), UUID_RE, 'entry_id = UUID généré (NOT NULL)');
    assert.match(String(rows[1].entry_id), UUID_RE);
    assert.notEqual(rows[0].entry_id, rows[1].entry_id);
    assert.equal(s.prepare('SELECT COUNT(*) c FROM entries WHERE entry_id IS NULL').get().c, 0);
    // upsertEntry par id : update in place, seq conservé, UNE seule row, FTS mise à jour (trigger au)
    assert.equal(store.upsertEntry('s1', { id: 'e1', text: 'alpha upsert', ts: 10 }), 3);
    assert.equal(store.upsertEntry('s1', { id: 'e1', text: 'beta upsert', ts: 11 }), 3, 'seq conservé (update in place)');
    assert.equal(s.prepare("SELECT COUNT(*) c FROM entries WHERE session_id = 's1' AND entry_id = 'e1'").get().c, 1, 'une seule row pour e1');
    assert.deepEqual(ftsMatch(s, 'beta').map((r) => r.entry_id), ['e1']);
    assert.equal(ftsMatch(s, 'alpha').length, 0, 'l\'ancien texte n\'est plus indexé (pas de OR REPLACE fuyant)');
    // upsertEntry sans id → append (id généré)
    assert.equal(store.upsertEntry('s1', { text: 'upsert sans id' }), 4);
    assert.equal(s.prepare('SELECT COUNT(*) c FROM entries WHERE session_id = ?').get('s1').c, 4, '2 appends + upsert e1 + upsert sans id');
    // intégrité FTS après toutes les écritures (upserts + appends)
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')`);
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('rebuild')`);
    s.db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')`);
    assert.deepEqual(ftsMatch(s, 'beta').map((r) => r.entry_id), ['e1']);
    s.close();
  } finally {
    cleanup(dir);
  }
});

test('P2.2b — smoke FTS5 au boot : assertFts5Available() OK sur ce Node ; fts5SmokeTest propage une erreur claire si FTS5 absent', () => {
  assert.doesNotThrow(() => assertFts5Available(), 'FTS5 disponible (create/insert/MATCH/drop en :memory:)');
  // câblage du « throw clair » : une base dont exec échoue propage l'erreur (server.js → exit 1)
  assert.throws(() => fts5SmokeTest({ exec() { throw new Error('fts5 absent'); } }), /fts5 absent/);
  // le boot server.js appelle le smoke APRÈS le garde-fou node:sqlite
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const iGuard = srv.indexOf("await import('node:sqlite')");
  const iSmoke = srv.indexOf('assertFts5Available()');
  assert.ok(iGuard > -1 && iSmoke > -1 && iSmoke > iGuard, 'server.js : assertFts5Available() appelé après le garde-fou node:sqlite');
});

test('P2.2b — umask 0o077 posé en tête de bin/vcw.js et src/mcp-tools-server.js (fenêtre de perms -wal/-shm)', () => {
  for (const rel of ['bin/vcw.js', 'src/mcp-tools-server.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const i = src.indexOf('process.umask(0o077)');
    assert.ok(i > -1, `${rel} pose process.umask(0o077)`);
    // en tête : avant toute ouverture de base / store / canal stdio / lecture d'argv
    for (const marker of ['openStateDb', 'DatabaseSync', 'createStore', 'createInterface', 'const PROJECT_ROOT', 'const args =']) {
      const j = src.indexOf(marker);
      if (j > -1) assert.ok(i < j, `${rel} : umask posé avant « ${marker} »`);
    }
  }
});

test('P2.2b — tools.js : le test du binaire node matche aussi « nodejs » (Debian) — isNodeBinary/RE_NODE_BIN', () => {
  assert.ok(toolsTest.isNodeBinary('/usr/bin/node'));
  assert.ok(toolsTest.isNodeBinary('/usr/bin/nodejs'), 'Debian : binaire « nodejs »');
  assert.ok(toolsTest.isNodeBinary('/usr/bin/node.exe'));
  assert.ok(toolsTest.isNodeBinary('/usr/bin/nodejs.exe'));
  assert.ok(toolsTest.isNodeBinary('C:/Program Files/nodejs/node.exe'));
  assert.ok(toolsTest.isNodeBinary('/opt/x/nodejs'));
  assert.ok(!toolsTest.isNodeBinary('/usr/bin/vibe'));
  assert.ok(!toolsTest.isNodeBinary('/usr/bin/nodex'));
  assert.ok(!toolsTest.isNodeBinary('/usr/bin/nod'));
  assert.ok(!toolsTest.isNodeBinary(''));
  assert.ok(!toolsTest.isNodeBinary(null));
  assert.equal(toolsTest.isNodeBinary(process.execPath), true, 'le node qui fait tourner les tests est reconnu');
  assert.ok(toolsTest.RE_NODE_BIN instanceof RegExp);
});

test('P2.2b — package.json : engines.node === ">=22.13 <25" (node:sqlite experimental, API modifiée en 23.4+)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '>=22.13 <25');
});
