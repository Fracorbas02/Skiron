// src/core/db.js — persistance SQLite de l'état (phase 2, P2.2/P2.3) : data/state.db en WAL.
// Zéro dépendance externe : node:sqlite (DatabaseSync, Node >= 22.13).
//
// - openStateDb(dataDir) : crée le dossier (0700), ouvre dataDir/state.db (fichier 0600),
//   PRAGMA journal_mode=WAL, synchronous=NORMAL, busy_timeout=5000, foreign_keys=ON,
//   applique les migrations, et retourne { db, path, prepare, tx, close, userVersion }.
// - Migrations versionnées : MIGRATIONS[i] amène la base de la version i à i+1, dans UNE
//   transaction, via PRAGMA user_version (transactionnel : un ROLLBACK restaure la version).
//   Idempotent : une base à jour ne rejoue rien.
// - tx(fn) : BEGIN IMMEDIATE / COMMIT / ROLLBACK avec retry sur SQLITE_BUSY ; une tx imbriquée
//   est aplatie dans la transaction courante (pas de BEGIN dans un BEGIN).
// - prepare(sql) : cache de requêtes préparées (Map) — un seul Statement par SQL.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const STATE_DB_FILE = 'state.db';
export const DB_BUSY_TIMEOUT_MS = 5000;

const TX_BUSY_RETRIES = 5; // en plus du busy_timeout interne de SQLite
const TX_BUSY_BACKOFF_MS = 50;

// SQLITE_BUSY (5) / SQLITE_LOCKED (6) — node:sqlite expose errcode + message « database is locked ».
export function isBusyError(err) {
  return !!err && (err.errcode === 5 || err.errcode === 6
    || /locked|busy/i.test(String(err.message || '')));
}

// Sleep synchrone (Atomics.wait) — utilisé uniquement pour l'attente entre deux BEGIN sur busy.
function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

/* ==================== Migrations (P2.3 — schéma v1) ==================== */

// Tableau de fonctions, une par version : MIGRATIONS[i] fait passer user_version de i à i+1.
// Chaque migration s'exécute dans UNE transaction (voir migrate()).
export const MIGRATIONS = [
  // v1 — sessions + entries + entries_fts (FTS5 trigram, contenu externe) + meta.
  function v1(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        created_at INTEGER,
        updated_at INTEGER,
        title TEXT,
        kind TEXT,
        profile TEXT,
        gateway TEXT,
        source TEXT,
        cron_job_id TEXT,
        pinned INTEGER DEFAULT 0,
        active_run_id TEXT,
        vibe_session_id TEXT,
        meta TEXT
      );
      CREATE INDEX IF NOT EXISTS sessions_updated_at ON sessions(updated_at);
      CREATE INDEX IF NOT EXISTS sessions_profile ON sessions(profile);
      CREATE INDEX IF NOT EXISTS sessions_gateway ON sessions(gateway);
      CREATE INDEX IF NOT EXISTS sessions_cron_job_id ON sessions(cron_job_id);

      CREATE TABLE IF NOT EXISTS entries (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        entry_id TEXT,
        run_id TEXT,
        role TEXT,
        type TEXT,
        text TEXT,
        ts INTEGER,
        data TEXT,
        PRIMARY KEY (session_id, seq),
        UNIQUE (session_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS entries_session_ts ON entries(session_id, ts);

      -- FTS5 en contenu externe sur entries(text) ; rowid explicite (entries a une PK composite
      -- mais reste une rowid table : le rowid implicite sert de content_rowid).
      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        text,
        content='entries',
        content_rowid='rowid',
        tokenize='trigram remove_diacritics 1'
      );
      CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
        INSERT INTO entries_fts(rowid, text) VALUES (new.rowid, new.text);
      END;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);
  },
];

// Applique les migrations manquantes sur une DatabaseSync nue (exporté pour les tests).
// Retourne la version atteinte. Idempotent.
export function migrate(db) {
  let version = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
  while (version < MIGRATIONS.length) {
    const next = version + 1;
    db.exec('BEGIN IMMEDIATE');
    try {
      MIGRATIONS[version](db);
      db.prepare(`PRAGMA user_version = ${next}`).run(); // transactionnel
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* base déjà cohérente, on propage */ }
      throw err;
    }
    version = next;
  }
  return version;
}

/* ==================== openStateDb ==================== */

// Ouvre (ou crée) dataDir/state.db et applique les migrations. Retourne un handle avec helpers.
export function openStateDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dataDir, 0o700); } catch { /* chmod best-effort (ex: fs read-only) */ }

  const dbPath = path.join(dataDir, STATE_DB_FILE);
  // Crée le fichier 0600 atomiquement ('wx' échoue si un autre process l'a créé entre-temps :
  // dans ce cas on durcit simplement les perms du fichier existant).
  if (!fs.existsSync(dbPath)) {
    let fd;
    try {
      fd = fs.openSync(dbPath, 'wx', 0o600);
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    if (fd !== undefined) fs.closeSync(fd);
  }
  fs.chmodSync(dbPath, 0o600); // durcit aussi un fichier existant (perms héritées d'une vieille version)

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL'); // persistant ; no-op si déjà WAL (2e connexion)
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec(`PRAGMA busy_timeout=${DB_BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA foreign_keys=ON');
  // Les fichiers -wal/-shm contiennent les mêmes données sensibles → 0600 eux aussi.
  for (const suffix of ['-wal', '-shm']) {
    try {
      const f = dbPath + suffix;
      if (fs.existsSync(f)) fs.chmodSync(f, 0o600);
    } catch { /* best-effort */ }
  }

  migrate(db);

  const prepared = new Map(); // cache de requêtes préparées : sql → Statement
  const state = {
    db,
    path: dbPath,
    dataDir,
    _open: true,
    _inTx: false,
    get userVersion() {
      return Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
    },
    // Statement mis en cache (Map) : un seul prepare par SQL pour toute la vie du handle.
    prepare(sql) {
      let st = prepared.get(sql);
      if (!st) {
        st = db.prepare(sql);
        prepared.set(sql, st);
      }
      return st;
    },
    // Exécute fn(state) dans UNE transaction : BEGIN IMMEDIATE (retry si busy) → fn → COMMIT ;
    // toute erreur → ROLLBACK puis propagation. Une tx imbriquée réutilise la transaction
    // courante (aplatie). Retourne la valeur de fn.
    tx(fn) {
      if (state._inTx) return fn(state); // tx imbriquée : aplatie
      let lastErr = null;
      for (let attempt = 0; attempt <= TX_BUSY_RETRIES; attempt++) {
        try {
          db.exec('BEGIN IMMEDIATE');
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (!isBusyError(err)) throw err;
          sleepSync(TX_BUSY_BACKOFF_MS * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
      state._inTx = true;
      try {
        const result = fn(state);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* rien à annuler */ }
        throw err;
      } finally {
        state._inTx = false;
      }
    },
    // Ferme la connexion (idempotent) et vide le cache de requêtes préparées.
    close() {
      if (!state._open) return;
      state._open = false;
      prepared.clear();
      try { db.close(); } catch { /* déjà fermée */ }
    },
  };
  return state;
}
