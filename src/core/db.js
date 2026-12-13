// src/core/db.js — persistance SQLite de l'état (phase 2, P2.2/P2.3) : data/state.db en WAL.
// Zéro dépendance externe : node:sqlite (DatabaseSync, Node >= 22.13).
//
// - openStateDb(dataDir, opts) : crée le dossier (0700), ouvre dataDir/state.db (fichier 0600),
//   PRAGMA busy_timeout AVANT journal_mode=WAL (vérifié en relisant le pragma : throw si
//   !== 'wal'), synchronous=NORMAL, foreign_keys=ON, recursive_triggers=ON (sinon un
//   INSERT OR REPLACE contourne les triggers FTS5 → index incohérent), applique les
//   migrations (opts.onBeforeMigrate, P5.1 : hook avant chaque migration d'une base
//   pré-existante, hors transaction), et retourne { db, path, prepare, tx, close, userVersion }.
// - Migrations versionnées : MIGRATIONS[i] amène la base de la version i à i+1, dans UNE
//   transaction, via PRAGMA user_version (transactionnel : un ROLLBACK restaure la version).
//   P2.2c : user_version est RELU DANS la transaction BEGIN IMMEDIATE (pas avant) → deux
//   ouvertures concurrentes ne peuvent pas appliquer la même migration (la 2e skippe).
//   Idempotent : une base à jour ne rejoue rien. Une base « du futur » (user_version >
//   MIGRATIONS.length, re-vérifié dans la tx) → throw explicite (jamais de migration
//   descendante silencieuse).
// - tx(fn) : BEGIN IMMEDIATE / COMMIT / ROLLBACK avec retry sur SQLITE_BUSY ; une tx imbriquée
//   est aplatie dans la transaction courante (pas de BEGIN dans un BEGIN) ; fn doit être
//   SYNCHRONE (une promesse retournée → ROLLBACK + throw) ; _inTx n'est remis à false que
//   si le ROLLBACK du catch a réussi.
// - prepare(sql) : cache de requêtes préparées (Map) — un seul Statement par SQL.
// - P2.2b — smoke FTS5 : assertFts5Available() crée/détruit une FTS5 en :memory: (appelé au
//   boot par server.js après le garde-fou node:sqlite) ; hardenFilePerms() chmod best-effort+log.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
// P5.2 — v5 : migration des données de data/cron-executions.json → table cron_executions ;
// sanitizeExecutions est le même assainissement défensif que celui de l'ancien store JSON
// (src/core/cron.js est pur, aucun import de db.js → pas de cycle).
import { sanitizeExecutions } from './cron.js';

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

// P2.2b — chmod best-effort + log (JAMAIS de throw) : durcit les perms d'un fichier existant
// (héritées d'une vieille version du code) même si le chmod échoue (fs read-only, droits
// insuffisants…) → on logue l'échec et on continue (la fenêtre de perms est alors réduite,
// pas bloquante). Retourne true si le chmod a réussi.
export function hardenFilePerms(file, mode, what = path.basename(String(file))) {
  try {
    fs.chmodSync(file, mode);
    return true;
  } catch (err) {
    console.error(`[db] chmod ${mode.toString(8)} sur ${what} a échoué (${err && err.code ? err.code : err.message}) — perms non durcies, on continue`);
    return false;
  }
}

// P2.2b — vérifie en RELISANT le pragma que journal_mode est bien 'wal' (on ne le suppose pas :
// poser WAL peut échouer silencieusement si une autre connexion tient la base, ou si le fs ne
// supporte pas WAL) → throw clair sinon. Une base ':memory:' est acceptée (rien à persister).
export function ensureWalMode(db, dbPath) {
  const row = db.prepare('PRAGMA journal_mode').get();
  const mode = row && row.journal_mode != null ? String(row.journal_mode) : '';
  if (mode === 'wal') return mode;
  if (dbPath === ':memory:') return mode; // base mémoire : WAL sans objet
  throw new Error(`db: journal_mode='${mode || '(vide)'}' au lieu de 'wal' pour ${dbPath} — persistance WAL requise (autre connexion active ? fs sans support WAL ?)`);
}

// P2.2b — smoke test FTS5 : crée une FTS5, indexe, MATCH, drop — sur la base passée en argument.
// Lève une erreur claire si ce Node embarque un SQLite compilé SANS FTS5 (entries_fts en
// dépend). Appelé au boot par server.js via assertFts5Available() (base :memory:).
export function fts5SmokeTest(db) {
  db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS vcw_fts5_probe USING fts5(text)');
  db.prepare('INSERT INTO vcw_fts5_probe(text) VALUES (?)').run('smoke test fts5');
  const n = Number(db.prepare("SELECT count(*) AS c FROM vcw_fts5_probe WHERE vcw_fts5_probe MATCH 'smoke'").get().c) || 0;
  if (n < 1) throw new Error('fts5: MATCH ne retourne rien après INSERT — moteur FTS5 inutilisable');
  db.exec('DROP TABLE vcw_fts5_probe');
}

// P2.2b — smoke FTS5 sur une base :memory: (aucun fichier créé). Throw si FTS5 absent.
export function assertFts5Available() {
  const probe = new DatabaseSync(':memory:');
  try {
    fts5SmokeTest(probe);
  } finally {
    try { probe.close(); } catch { /* déjà fermée */ }
  }
}

/* ==================== Migrations (P2.3 — schéma v1, … v5 P5.2) ==================== */

// Tableau de fonctions, une par version : MIGRATIONS[i] fait passer user_version de i à i+1.
// Chaque migration s'exécute dans UNE transaction (voir migrate()) et reçoit (db, opts) —
// opts.dataDir (posé par openStateDb) sert à la v5 (P5.2 : import de cron-executions.json).
// Une migration peut retourner { legacyFile, corrupt? } : migrate() renomme le fichier legacy
// en .migrated-<ts>/.corrupt-<ts> APRÈS le COMMIT (même pattern que sessions.json.migrated, P2.7).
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

  // v2 — entry_id NOT NULL (P2.2b) : un entry_id NULL contournait UNIQUE(session_id, entry_id)
  // (dans un index UNIQUE, les NULL sont distincts → upsert « par id » sur NULL insérait en
  // double au lieu de mettre à jour). SQLite ne permet pas d ALTER une contrainte de colonne
  // → rebuild de la table : rowid préservés (content_rowid de entries_fts), les entry_id NULL
  // reçoivent un UUID généré ici, index + triggers recréés, puis rebuild FTS5 ('rebuild') pour
  // garantir un index neuf et cohérent.
  function v2(db) {
    db.exec(`
      CREATE TABLE entries_new (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        entry_id TEXT NOT NULL,
        run_id TEXT,
        role TEXT,
        type TEXT,
        text TEXT,
        ts INTEGER,
        data TEXT,
        PRIMARY KEY (session_id, seq),
        UNIQUE (session_id, entry_id)
      );
    `);
    const rows = db.prepare(
      'SELECT rowid, session_id, seq, entry_id, run_id, role, type, text, ts, data FROM entries ORDER BY rowid'
    ).all();
    const ins = db.prepare(
      'INSERT INTO entries_new (rowid, session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?,?)'
    );
    for (const r of rows) {
      ins.run(
        r.rowid, r.session_id, r.seq,
        r.entry_id != null ? String(r.entry_id) : randomUUID(), // NULL → UUID (jamais de NULL)
        r.run_id, r.role, r.type, r.text, r.ts, r.data,
      );
    }
    db.exec('DROP TABLE entries'); // les triggers entries_ai/ad/au partent avec la table
    db.exec('ALTER TABLE entries_new RENAME TO entries');
    db.exec('CREATE INDEX IF NOT EXISTS entries_session_ts ON entries(session_id, ts)');
    db.exec(`CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
      INSERT INTO entries_fts(rowid, text) VALUES (new.rowid, new.text);
    END`);
    db.exec(`CREATE TRIGGER entries_ad AFTER DELETE ON entries BEGIN
      INSERT INTO entries_fts(entries_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END`);
    db.exec(`CREATE TRIGGER entries_au AFTER UPDATE ON entries BEGIN
      INSERT INTO entries_fts(entries_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO entries_fts(rowid, text) VALUES (new.rowid, new.text);
    END`);
    // resynchronise entries_fts from scratch (rebuild) : index neuf, cohérent avec la table
    db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('rebuild')`);
  },

  // v3 — P4.5 : file de validation des écritures mémoire/skill (audit §5 P4.5) :
  // une écriture vcw_memory (add|patch|remove) ou vcw_skill_write provenant d'une source
  // soumise à validation (settings.v9 memory.writeApproval / skills.writeApproval, défaut true
  // pour gateway/cron, false pour web) n'est PAS écrite sur disque mais insérée ici, en attente
  // d'approbation (routes web features/memory.js ou commandes gateway « /memory approve|reject »).
  //   - kind   : memory|user|soul (écriture mémoire) ou skill (vcw_skill_write) ;
  //   - action : add|patch|remove (mémoire) ou write_skill (skill) ;
  //   - payload: JSON des arguments normalisés de l'écriture (rejoué tel quel à l'approbation) ;
  //   - source : source brute du run (web|gateway:<pf>:<chat>|cron:<job>|…) ;
  //   - created_by : id de session du run (VCW_RUN_SESSION) ou profil.
  // L'approbation applique l'écriture via core/memory.js (addEntry/patchEntry/removeEntry/writeDoc)
  // ou core/skillsmd.js (writeSkillFile) PUIS supprime la ligne ; le rejet supprime la ligne.
  function v3(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_pending (
        id TEXT PRIMARY KEY,
        profile TEXT,
        kind TEXT NOT NULL,
        action TEXT NOT NULL,
        payload TEXT NOT NULL,
        source TEXT,
        created_at TEXT,
        created_by TEXT
      );
      CREATE INDEX IF NOT EXISTS memory_pending_profile ON memory_pending(profile);
    `);
  },

  // v4 — P4.6 : compteur de runs terminés par profil pour les nudges de revue automatique
  // (audit §5 P4.6) : à chaque fin de run (hook onRunFinished des ponts vibe, enregistré par
  // features/memory.js) sur une session avec profil, runs_done est incrémenté pour ce profil ;
  // tous les `settings.v9.memory.nudgeInterval` runs, un curator est lancé en arrière-plan
  // (last_nudge_at = heure du dernier lancement).
  function v4(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS profile_stats (
        profile TEXT PRIMARY KEY,
        runs_done INTEGER NOT NULL DEFAULT 0,
        last_nudge_at TEXT
      );
    `);
  },

  // v5 — P5.2 (audit §5 ligne 332) : table cron_executions — l'historique des exécutions cron
  // passe de data/cron-executions.json (ring buffer 500) à state.db, source unique :
  //   id TEXT PRIMARY KEY = runId de l'exécution ;
  //   job_id, session_id ;
  //   status TEXT NULL — NULL tant que l'exécution n'est pas finalisée (le feature cron pose
  //     'done'|'error'|'stopped' à la finalisation, ou 'interrupted' au boot quand le process
  //     claimed_by n'existe plus) ;
  //   result_summary TEXT NULL — petit JSON de flags (ex. {"manual":true}), JAMAIS de contenu
  //     de message ;
  //   error TEXT NULL, started_at TEXT, ended_at TEXT, duration_ms INTEGER ;
  //   claimed_by TEXT NULL — "pid:bootISO" du process qui a posé l'insert (P5.2) ;
  //   INDEX job_id.
  // Migration des données (dans la transaction) : data/cron-executions.json s'il existe est lu,
  // assaini (sanitizeExecutions, mêmes règles que l'ancien store JSON) et inséré ici — status
  // final tel quel, entrées sans status → NULL, claimed_by inconnu → NULL. Le fichier est
  // renommé en cron-executions.json.migrated-<ts> (ou .corrupt-<ts> si JSON illisible) APRÈS le
  // COMMIT par migrate() — même pattern que sessions.json.migrated-<ts> (P2.7 : JAMAIS
  // supprimé, retour arrière possible ; si la tx échoue → ROLLBACK, le fichier reste en place
  // et la migration est rejouée au boot suivant).
  function v5(db, opts = {}) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cron_executions (
        id TEXT PRIMARY KEY,
        job_id TEXT,
        session_id TEXT,
        status TEXT,
        result_summary TEXT,
        error TEXT,
        started_at TEXT,
        ended_at TEXT,
        duration_ms INTEGER,
        claimed_by TEXT
      );
      CREATE INDEX IF NOT EXISTS cron_executions_job_id ON cron_executions(job_id);
    `);
    const dataDir = opts && typeof opts.dataDir === 'string' ? opts.dataDir : null;
    if (!dataDir) return null; // migrate(db) hors openStateDb (tests) : schéma seul, pas de fichier
    const file = path.join(dataDir, 'cron-executions.json');
    let exists = false;
    try { exists = fs.existsSync(file); } catch { exists = false; }
    if (!exists) return null;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
    if (raw === null) {
      // JSON corrompu → renommé en .corrupt-<ts> après COMMIT (même traitement que
      // preserveCorruptJson de core/store.js, P2.7) ; aucune importation
      return { legacyFile: file, corrupt: true, migratedRows: 0 };
    }
    const list = sanitizeExecutions(raw); // entrées invalides ignorées (jamais de crash au boot)
    if (list.length) {
      const ins = db.prepare(
        `INSERT OR REPLACE INTO cron_executions
           (id, job_id, session_id, status, result_summary, error, started_at, ended_at, duration_ms, claimed_by)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      );
      for (const e of list) {
        ins.run(
          String(e.runId || e.id), // id = runId (PK)
          e.jobId != null ? String(e.jobId) : null,
          e.sessionId != null ? String(e.sessionId) : null,
          e.status != null ? String(e.status) : null, // sans status → NULL (→ « interrupted » au boot si claim mort)
          e.manual ? JSON.stringify({ manual: true }) : null, // result_summary : flags, jamais de contenu
          e.error != null ? String(e.error).slice(0, 300) : null,
          e.startedAt != null ? String(e.startedAt) : null,
          e.endedAt != null ? String(e.endedAt) : null,
          Number.isInteger(e.durationMs) ? e.durationMs : null,
          null, // claimed_by inconnu pour une entrée migrée (process d'avant la v5) → NULL
        );
      }
    }
    return { legacyFile: file, corrupt: false, migratedRows: list.length };
  },

  // v6 — notes de l'agent : mémoire d'archive ILLIMITÉE et recherchable, par profil (src/core/notes.js,
  // outils MCP vcw_notes_*). Contrairement à MEMORY.md/USER.md (petits, injectés au début de chaque
  // session), les notes ne sont lues que quand l'agent les cherche : pas de plafond global, seulement
  // une borne de sécurité par note. FTS5 trigram (insensible casse/accents) sur titre + corps + tags.
  function v6(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        source_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notes_profile_updated ON notes(profile, updated_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        title,
        body,
        tags,
        content='notes',
        content_rowid='rowid',
        tokenize='trigram remove_diacritics 1'
      );
      CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, title, body, tags) VALUES ('delete', old.rowid, old.title, old.body, old.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, title, body, tags) VALUES ('delete', old.rowid, old.title, old.body, old.tags);
        INSERT INTO notes_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
      END;
    `);
  },
];

// P5.2 — renomme un fichier JSON legacy APRÈS le COMMIT de la migration qui l'a importé
// (jamais supprimé — retour arrière) : <file>.migrated-<ts> (import OK) ou <file>.corrupt-<ts>
// (JSON illisible). En cas d'échec du renommage, le fichier reste en place (la migration est
// idempotente : INSERT OR REPLACE sur la PK, et au boot suivant la table est déjà à jour).
function renameLegacyJsonAfterCommit(file, kind) {
  const bak = `${file}.${kind}-${Date.now()}`;
  try {
    fs.renameSync(file, bak);
    try { fs.chmodSync(bak, 0o600); } catch { /* best-effort */ }
  } catch (e) {
    console.error(`[db] renommage de ${path.basename(file)} en ${path.basename(bak)} impossible (${e && e.code ? e.code : e.message}) — import effectué, fichier laissé en place`);
  }
}

// Applique les migrations manquantes sur une DatabaseSync nue (exporté pour les tests).
// Retourne la version atteinte. Idempotent.
// P2.2c — la version est relue DANS la transaction BEGIN IMMEDIATE (jamais avant) : deux
// connexions concurrentes sur la même base ne peuvent pas appliquer la même migration —
// la seconde, une fois son BEGIN IMMEDIATE acquis (elle attend le COMMIT de la première grâce
// au busy_timeout posé avant migrate()), relit un user_version déjà monté et ne fait rien
// (skip sans erreur). Le contrôle « base du futur » est lui aussi fait DANS la transaction :
// user_version > MIGRATIONS.length → throw explicite (jamais de migration descendante
// silencieuse), avec ROLLBACK de la tx de relecture.
// P5.1 — opts.onBeforeMigrate({ db, fromVersion, toVersion }) : hook appelé AVANT chaque
// application de migration, mais HORS transaction (un VACUUM INTO de snapshot —
// src/features/backup.js createSnapshot — est INTERDIT dans une tx : « cannot VACUUM from
// within a transaction »). Structure : une 1re tx BEGIN IMMEDIATE relit la version (lecture
// autoritaire, P2.2c) et se ferme par COMMIT sans écrire ; le hook tourne ensuite hors tx ;
// une 2e tx applique la migration (la version y est RE-LUE : une course avec un autre
// process est gérée — la 2e voit user_version monté et applique la suivante ou sort).
// openStateDb n'active le hook que pour une base PRÉ-EXISTANTE (fichier non vide avant
// ouverture) : la création du schéma initial sur une base neuve ne déclenche aucun
// snapshot. Un hook qui throw annule la migration (fail-closed : jamais de changement de
// schéma sans filet) et l'erreur remonte à openStateDb.
export function migrate(db, opts = {}) {
  const hook = typeof opts.onBeforeMigrate === 'function' ? opts.onBeforeMigrate : null;
  for (;;) {
    db.exec('BEGIN IMMEDIATE');
    let version;
    try {
      // relecture DANS la tx (BEGIN IMMEDIATE = verrou d'écriture acquis → lecture de
      // l'état commité le plus récent, à l'abri d'une migration concurrente)
      version = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
      // base « du futur » : user_version > MIGRATIONS.length = base écrite par une version
      // PLUS RÉCENTE du code → throw explicite (vérifié DANS la tx, pas avant)
      if (version > MIGRATIONS.length) {
        throw new Error(`db: user_version=${version} > ${MIGRATIONS.length} — base écrite par une version FUTURE du code, migration descendante impossible (mettez à jour Skiron avant d'ouvrir cette base)`);
      }
      if (version >= MIGRATIONS.length) {
        db.exec('COMMIT'); // rien à migrer : la tx n'a servi qu'à relire la version en exclusion d'écriture
        return version;
      }
      // migration en attente : la tx de relecture se ferme SANS écrire (COMMIT), le hook
      // onBeforeMigrate tournera hors tx juste après, puis la migration sera appliquée dans
      // une nouvelle tx (2e bloc ci-dessous).
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* base déjà cohérente, on propage */ }
      throw err;
    }
    // P5.1 — hook AVANT la migration, HORS transaction (VACUUM INTO interdit dans une tx)
    if (hook) hook({ db, fromVersion: version, toVersion: version + 1 });
    db.exec('BEGIN IMMEDIATE');
    try {
      // la version est RE-LUE dans cette tx d'application : si un autre process a migré
      // entre-temps, on applique la migration suivante (ou on sort) — jamais de double
      // application (P2.2c).
      const v2 = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
      if (v2 > MIGRATIONS.length) {
        throw new Error(`db: user_version=${v2} > ${MIGRATIONS.length} — base écrite par une version FUTURE du code, migration descendante impossible (mettez à jour Skiron avant d'ouvrir cette base)`);
      }
      if (v2 >= MIGRATIONS.length) {
        db.exec('COMMIT'); // migré entre-temps par un autre process
        return v2;
      }
      // P5.2 — opts transmis à la migration (v5 a besoin de opts.dataDir pour lire
      // data/cron-executions.json) ; la migration peut retourner { legacyFile, corrupt }
      // → le renommage du fichier legacy a lieu APRÈS le COMMIT (jamais avant : si la tx
      // échoue → ROLLBACK, le fichier doit rester en place pour être rejoué au boot suivant)
      const migRes = MIGRATIONS[v2](db, opts);
      db.prepare(`PRAGMA user_version = ${v2 + 1}`).run(); // transactionnel
      db.exec('COMMIT');
      if (migRes && migRes.legacyFile) {
        renameLegacyJsonAfterCommit(migRes.legacyFile, migRes.corrupt ? 'corrupt' : 'migrated');
      }
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* base déjà cohérente, on propage */ }
      throw err;
    }
  }
}

/* ==================== openStateDb ==================== */

// Ouvre (ou crée) dataDir/state.db et applique les migrations. Retourne un handle avec helpers.
// P5.1 — opts.onBeforeMigrate : hook appelé avant chaque migration d'une base pré-existante
// (voir migrate(db, opts)) ; passé par server.js, qui le câble vers createSnapshot (le core
// n'importe PAS la feature backup : le callback arrive en option).
export function openStateDb(dataDir, opts = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  hardenFilePerms(dataDir, 0o700, path.basename(dataDir) + '/'); // chmod best-effort (ex: fs read-only)

  const dbPath = path.join(dataDir, STATE_DB_FILE);
  // P5.1 — la base PRÉ-EXISTE si le fichier était déjà là, non vide, avant cette ouverture :
  // c'est la condition d'activation du hook onBeforeMigrate (protéger des données existantes
  // avant un changement de schéma) ; une base neuve (création du schéma initial) ne déclenche
  // aucun snapshot. simple stat fs : AUCUNE lecture de pragma avant le 1er BEGIN de migrate().
  let preExisted = false;
  try { preExisted = fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0; } catch { preExisted = false; }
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
  // P2.2b — chmod du fichier db en try/catch (+log) : un échec (fs read-only…) ne doit pas
  // empêcher l'ouverture. Dudit aussi un fichier existant (perms héritées d'une vieille version).
  hardenFilePerms(dbPath, 0o600, STATE_DB_FILE);

  const db = new DatabaseSync(dbPath);
  // P2.2b — ORDRE des PRAGMA : busy_timeout AVANT journal_mode (poser WAL rend SQLITE_BUSY si une
  // autre connexion est active : avec busy_timeout posé d'abord, SQLite attend au lieu d'échouer).
  db.exec(`PRAGMA busy_timeout=${DB_BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA journal_mode=WAL'); // persistant ; no-op si déjà WAL (2e connexion)
  ensureWalMode(db, dbPath); // relit le pragma : throw si !== 'wal' (sauf :memory:)
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('PRAGMA foreign_keys=ON');
  // P2.2b — recursive_triggers=ON : par défaut (0), un INSERT OR REPLACE sur entries ne tire PAS
  // le trigger AFTER DELETE (les triggers de suppression du REPLACE ne tirent que si les triggers
  // récursifs sont actifs) → entries_fts gardait l'ancien texte (doublon d'index, fuite) et un
  // contournement des contraintes UNIQUE côté FTS. ON = REPLACE fait delete+insert proprement.
  db.exec('PRAGMA recursive_triggers=ON');
  if (Number(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers) !== 1) {
    throw new Error('db: PRAGMA recursive_triggers=ON non appliqué — cohérence FTS5 des triggers non garantie');
  }
  // Les fichiers -wal/-shm contiennent les mêmes données sensibles → 0600 eux aussi.
  for (const suffix of ['-wal', '-shm']) {
    const f = dbPath + suffix;
    if (fs.existsSync(f)) hardenFilePerms(f, 0o600, STATE_DB_FILE + suffix);
  }

  // P5.1 — le hook onBeforeMigrate n'est transmis à migrate() que si la base pré-existait.
  // P5.2 — dataDir est TOUJOURS transmis à migrate() : la migration v5 importe
  // data/cron-executions.json dans la table cron_executions (même sur une base neuve : no-op
  // s'il n'y a pas de fichier).
  migrate(db, { ...(preExisted ? opts : { ...opts, onBeforeMigrate: undefined }), dataDir });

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
        // P2.2b — tx() est SYNCHRONE : si fn retourne une promesse (thenable), le COMMIT
        // ci-dessous aurait lieu AVANT l'exécution de fn (la tx ne couvrirait rien) →
        // ROLLBACK + erreur explicite.
        if (result && typeof result.then === 'function') {
          throw new Error('tx(): fn a retourné une promesse (thenable) — tx() est synchrone, ne retournez pas de promesse (faites l\'await hors de tx)');
        }
        db.exec('COMMIT');
        state._inTx = false;
        return result;
      } catch (err) {
        let rolledBack = false;
        try { db.exec('ROLLBACK'); rolledBack = true; } catch { /* rollback impossible */ }
        // P2.2b — _inTx n'est remis à false QUE si le ROLLBACK a réussi : si le ROLLBACK
        // échoue, la connexion reste marquée « en tx » (état inconnu, on ne masque pas) et
        // tout BEGIN suivant serait refusé par SQLite (pas de BEGIN dans un BEGIN).
        if (rolledBack) state._inTx = false;
        throw err;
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
