// src/core/store.js — persistance de l'état (phase 2, P2.5/P2.7).
//
// Deux modes :
// - mode SQLite (prod, server.js) : createStore(dataDir, { db }) où `db` = handle openStateDb()
//   (src/core/db.js, data/state.db en WAL, migrations appliquées). Les SESSIONS et leurs ENTRIES
//   passent dans les tables `sessions` + `entries` (state.db = source unique : aucun sessions.json
//   n'est plus écrit). teams/projects/settings restent en JSON (fichiers 0600, écriture atomique).
// - mode JSON pur (tests unitaires legacy) : createStore(dataDir) sans `db` → comportement historique
//   : sessions.json en mémoire + persisté atomiquement. L'API publique est identique dans les deux modes.
//
// API sessions (identique dans les deux modes) :
// - listSessions()        → métadonnées SANS transcripts (pas de clé `entries`)
// - getSession(id)        → session AVEC `entries` chargées (tableau, ordre chronologique seq)
// - insertSession(s)      → upsert (mode db) / push (mode JSON)
// - saveSession(s)        → upsert des métadonnées + resync COMPLET des entries si (et seulement si)
//                           `s.entries` est un tableau (compat : un objet meta-only venant de listSessions()
//                           ne vide PAS les entrées). En mode db, une transaction unique.
// - saveSessionMeta(store, s) (exporté, P2.2c) → saveSession d'un objet SANS la clé entries :
//                           AUCUNE écriture sur la table entries (pas de DELETE FROM entries, pas de
//                           resync O(n)). C'est le helper de TOUS les saves meta-only (démarrage des
//                           runs vibe.js/vibe-acp.js, PATCH session, titre auto, images, gateway…).
// - countEntries(id)      → COUNT(*) des entries d'une session (mode db : SELECT COUNT(*), jamais
//                           getEntries().length qui chargerait tout le transcript — P2.2c).
// - deleteSession(id)     → suppression + cascade des entries (ON DELETE CASCADE, FK ON)
// - appendEntry(sessionId, entry, { runId })   → append (seq auto-incrémenté par session), retourne seq.
//                                               UNIQUE(session_id, entry_id) : un entry.id déjà présent → erreur.
// - upsertEntry(sessionId, entry, { runId })   → UN statement INSERT … ON CONFLICT(session_id, entry_id)
//                                               DO UPDATE (JAMAIS OR REPLACE : avec recursive_triggers=0,
//                                               OR REPLACE ne tire pas le trigger AFTER DELETE → FTS5
//                                               incohérent ; même avec ON, il réassigne le rowid) ;
//                                               update in place (seq conservé, renvoyé par RETURNING) ;
//                                               entry sans id → id généré (randomUUID), donc append.
// - getEntries(sessionId, { limit, beforeSeq }) → entries (ordre chrono), beforeSeq = seq < beforeSeq,
//                                               limit = plafond sur les plus récentes (pagination).
// - lastEntries(sessionId, n)                  → les n dernières entries (ordre chrono).
//   Colonne entries.data = JSON brut de l'entrée ; entries.text = entryIndexText(entry) (search.js, FTS5) ;
//   ts = entry.ts || now. P2.2b : entry_id NOT NULL (migration v2 de db.js) — le store génère un
//   crypto.randomUUID quand l'entry n'a pas d'id (jamais de NULL, qui contournait UNIQUE).
//
// Migration douce (P2.7) : migrateSessionsJson(dataDir, stateDb, logger) — si la table sessions est vide
// ET data/sessions.json existe → import en UNE transaction (sessions + entries, seq par ordre) puis
// renommage en sessions.json.migrated-<ts> (jamais supprimé). JSON corrompu → preserveCorruptJson
// (.corrupt-<ts>) + log. 2e boot = aucune réimportation. Appelée au boot par server.js.
//
// Contenu sensible (transcripts, réglages) : fichiers JSON toujours en 0600, y compris au premier
// chargement (durcit les perms héritées d'une version antérieure du fichier sur disque) ; state.db
// et ses -wal/-shm sont gérés en 0600 par db.js.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeV9 } from './runopts.js'; // addendum v9 §48.5 — normalisation de settings.v9 (module pur, aucun cycle)
import { entryIndexRole, entryIndexText } from './search.js'; // P2.4 — texte/rôle indexés (module pur, aucun cycle)

// CWE-755 — JSON corrompu sur disque : JAMAIS de reset silencieux. Le fichier est renommé
// (<file>.corrupt-<ts>, préservé pour forensic) + une erreur explicite est loguée, puis on
// repart sur l'état vide (le prochain persist écrasera proprement). ENOENT = premier boot,
// rien à logger.
export function preserveCorruptJson(file, err, logger) {
  try {
    const bak = `${file}.corrupt-${Date.now()}`;
    fs.renameSync(file, bak);
    const msg = `store: ${path.basename(file)} illisible/corrompu (${err && err.code ? err.code : 'JSON invalide'}) — renommé en ${path.basename(bak)}, état reparti à vide`;
    if (logger && typeof logger.error === 'function') logger.error(msg);
    else console.error(`[store] ${msg}`);
  } catch { /* renommage impossible : on logue au moins l'erreur d'origine */ 
    const msg = `store: ${path.basename(file)} illisible/corrompu (${err && err.code ? err.code : 'JSON invalide'}) — état reparti à vide`;
    if (logger && typeof logger.error === 'function') logger.error(msg);
    else console.error(`[store] ${msg}`);
  }
}

/* ==================== P2.5 — mapping lignes ↔ objets (mode SQLite) ==================== */

const SESSION_COLS = 'id, created_at, updated_at, title, kind, profile, gateway, source, cron_job_id, pinned, active_run_id, vibe_session_id, meta';

// upsert par id (préserve le rowid → ordre d'insertion de listSessions) ; meta = JSON de la session SANS entries
const SESSION_UPSERT_SQL = `INSERT INTO sessions (${SESSION_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    created_at=excluded.created_at, updated_at=excluded.updated_at, title=excluded.title,
    kind=excluded.kind, profile=excluded.profile, gateway=excluded.gateway, source=excluded.source,
    cron_job_id=excluded.cron_job_id, pinned=excluded.pinned, active_run_id=excluded.active_run_id,
    vibe_session_id=excluded.vibe_session_id, meta=excluded.meta`;

const ENTRY_INSERT_SQL = 'INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)';
// resync/migration : robuste aux entry_id dupliqués dans un JSON legacy (dernier gagne, jamais de crash au boot)
const ENTRY_UPSERT_SQL = `${ENTRY_INSERT_SQL}
  ON CONFLICT(session_id, entry_id) DO UPDATE SET
    run_id=excluded.run_id, role=excluded.role, type=excluded.type, text=excluded.text,
    ts=excluded.ts, data=excluded.data`;
// P2.2b — upsertEntry : UN SEUL statement INSERT … ON CONFLICT(session_id, entry_id) DO UPDATE
// (JAMAIS INSERT OR REPLACE). seq = MAX(seq)+1 calculé en SQL dans le VALUES (chemin INSERT) ;
// en cas de conflit, seq n'est PAS dans le SET → conservé, et renvoyé par RETURNING.
const ENTRY_UPSERT_SEQ_SQL = `INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data)
  VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM entries WHERE session_id = ?), ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(session_id, entry_id) DO UPDATE SET
    run_id=excluded.run_id, role=excluded.role, type=excluded.type, text=excluded.text,
    ts=excluded.ts, data=excluded.data
  RETURNING seq`;

// meta = session complète SANS la clé entries (les entries vivent dans la table entries)
function sessionMetaJson(s) {
  const { entries, ...rest } = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  return JSON.stringify(rest);
}

function sessionRowArgs(s) {
  const o = s && typeof s === 'object' ? s : {};
  return [
    String(o.id),
    o.createdAt != null ? o.createdAt : null,
    o.updatedAt != null ? o.updatedAt : null,
    o.title != null ? String(o.title) : null,
    o.kind != null ? String(o.kind) : null,
    o.profile != null ? String(o.profile) : null,
    typeof o.gateway === 'string' && o.gateway ? o.gateway : null,
    typeof o.source === 'string' && o.source ? o.source : null,
    o.cronJobId != null ? String(o.cronJobId) : null,
    o.pinned ? 1 : 0,
    o.activeRunId != null ? String(o.activeRunId) : null,
    o.vibeSessionId != null ? String(o.vibeSessionId) : null,
    sessionMetaJson(o),
  ];
}

// ligne sessions → objet meta (sans entries) ; meta en JSON, id forcé depuis la colonne
function rowToMeta(row) {
  let s = {};
  try {
    const m = row && row.meta ? JSON.parse(row.meta) : null;
    if (m && typeof m === 'object' && !Array.isArray(m)) s = m;
  } catch { /* meta illisible : on repart de {} */ }
  s.id = row.id;
  return s;
}

// entry → 9 args de la table entries ; data = JSON brut, text = entryIndexText (FTS5), ts = entry.ts || now
// P2.2b — entry_id NOT NULL (migration v2 de db.js) : quand l'entry n'a pas d'id, le store en
// génère un (crypto.randomUUID), posé sur l'objet lui-même (donc persisté dans data et vu par le
// cache d'identité) — JAMAIS de entry_id NULL (un NULL contournait UNIQUE(session_id, entry_id)).
function entryRowArgs(sessionId, seq, entry, runId) {
  const isObj = !!(entry && typeof entry === 'object');
  let eid;
  if (isObj && entry.id != null) eid = String(entry.id);
  else {
    eid = randomUUID();
    if (isObj) entry.id = eid; // id généré posé sur l'objet (data JSON + cache cohérents)
  }
  return [
    String(sessionId),
    seq,
    eid,
    runId != null ? String(runId) : null,
    entryIndexRole(entry),
    isObj && entry.type != null ? String(entry.type) : null,
    entryIndexText(entry),
    isObj && entry.ts != null ? entry.ts : Date.now(),
    JSON.stringify(entry === undefined ? null : entry),
  ];
}

function parseEntryData(data) {
  try { return JSON.parse(data); } catch { return null; }
}

/* ==================== P2.2c — helpers partagés ==================== */

// P2.2c — persiste les métadonnées d'une session SANS resynchroniser les entries :
// saveSession ne resync les entries que si `entries` est un tableau — on retire donc la clé
// (l'objet canonique de getSession porte le transcript en mémoire ; un resync complet ici
// serait un DELETE FROM entries + réinsert O(n) à chaque save meta, et écraserait les ajouts
// concurrents faits via appendEntry/upsertEntry). AUCUN resync complet d'entries hors
// migration/import/restore (backup.js garde son resync volontaire).
export function saveSessionMeta(store, session) {
  const { entries, ...meta } = session && typeof session === 'object' && !Array.isArray(session) ? session : {};
  store.saveSession(meta);
}

/* ==================== P2.7 — migration douce depuis data/sessions.json ==================== */

// Import de sessions.json dans state.db si (et seulement si) la table sessions est vide ET le fichier
// existe. Import en UNE transaction (sessions + entries, seq = ordre du tableau). Puis renommage du
// fichier en sessions.json.migrated-<ts> (JAMAIS supprimé — retour arrière). JSON corrompu →
// preserveCorruptJson (.corrupt-<ts>) + log, aucune importation. Retourne { migrated, backup?, corrupt?, skipped? }.
// Idempotent : 2e boot (table non vide ou fichier absent) → aucune réimportation.
export function migrateSessionsJson(dataDir, stateDb, logger) {
  if (!stateDb || typeof stateDb.prepare !== 'function') return { migrated: 0, skipped: 'no-db' };
  const sessionsFile = path.join(dataDir, 'sessions.json');
  if (!fs.existsSync(sessionsFile)) return { migrated: 0, skipped: 'no-file' };
  const n = Number(stateDb.prepare('SELECT COUNT(*) AS c FROM sessions').get().c) || 0;
  if (n > 0) return { migrated: 0, skipped: 'db-non-empty' }; // déjà migré (ou base déjà alimentée) : jamais de réimportation
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  } catch (e) {
    preserveCorruptJson(sessionsFile, e, logger); // même traitement que le chargement JSON (.corrupt-<ts>)
    return { migrated: 0, corrupt: true };
  }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.sessions) ? raw.sessions : []);
  let count = 0;
  let entries = 0;
  stateDb.tx((tx) => { // UNE transaction : tout ou rien
    const upS = tx.prepare(SESSION_UPSERT_SQL);
    const upE = tx.prepare(ENTRY_UPSERT_SQL);
    for (const s of list) {
      if (!s || typeof s !== 'object' || s.id == null) continue; // entrée invalide ignorée (jamais de crash au boot)
      const id = String(s.id);
      upS.run(...sessionRowArgs(s));
      count++;
      const arr = Array.isArray(s.entries) ? s.entries : [];
      arr.forEach((e, i) => {
        upE.run(...entryRowArgs(id, i + 1, e, null)); // seq = ordre dans le tableau
        entries++;
      });
    }
  });
  // renommage (jamais supprimé) + durcissement 0600 de la sauvegarde
  const bak = `${sessionsFile}.migrated-${Date.now()}`;
  let backup = null;
  try {
    fs.renameSync(sessionsFile, bak);
    try { fs.chmodSync(bak, 0o600); } catch { /* best-effort */ }
    backup = bak;
  } catch (e) {
    const msg = `store: renommage de sessions.json en ${path.basename(bak)} impossible (${e && e.code ? e.code : e.message}) — import effectué, fichier laissé en place`;
    if (logger && typeof logger.error === 'function') logger.error(msg);
    else console.error(`[store] ${msg}`);
  }
  const msg = `store: migration sessions.json → state.db : ${count} session(s), ${entries} entrée(s) importée(s)` + (backup ? `, fichier renommé en ${path.basename(backup)}` : '');
  if (logger && typeof logger.info === 'function') logger.info(msg);
  else console.error(`[store] ${msg}`);
  return { migrated: count, entries, backup };
}

/* ==================== createStore ==================== */

// createStore(dataDir)                     → mode JSON pur (tests legacy)
// createStore(dataDir, logger)             → mode JSON pur + logger
// createStore(dataDir, { db })             → mode SQLite (db = handle openStateDb) ; { db, logger } accepté
// createStore(dataDir, logger, { db })     → idem
export function createStore(dataDir, loggerOrOpts = null, maybeOpts = null) {
  let logger = null;
  let opts = {};
  if (loggerOrOpts && typeof loggerOrOpts === 'object' &&
      (typeof loggerOrOpts.info === 'function' || typeof loggerOrOpts.error === 'function' || typeof loggerOrOpts.warn === 'function')) {
    logger = loggerOrOpts; // 2e arg = logger (createLogger ou stub { error(){} })
    if (maybeOpts && typeof maybeOpts === 'object') opts = maybeOpts;
  } else if (loggerOrOpts && typeof loggerOrOpts === 'object') {
    opts = { ...loggerOrOpts }; // 2e arg = options { db, logger }
    logger = opts.logger || null;
    if (maybeOpts && typeof maybeOpts === 'object') opts = { ...opts, ...maybeOpts };
  }
  const stateDb = opts.db || null; // handle openStateDb() (prepare/tx) ou null → mode JSON

  fs.mkdirSync(dataDir, { recursive: true });
  const sessionsFile = path.join(dataDir, 'sessions.json');
  const teamsFile = path.join(dataDir, 'teams.json');
  const projectsFile = path.join(dataDir, 'projects.json'); // index des projets (dossiers dans <homeDir>/projects)

  function hardenPerms(file) {
    try { fs.chmodSync(file, 0o600); } catch { /* fichier absent : rien à durcir */ }
  }

  function loadList(file, key) {
    hardenPerms(file);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(raw)) return raw;
      if (raw && Array.isArray(raw[key])) return raw[key];
      return [];
    } catch (e) {
      if (!e || e.code !== 'ENOENT') preserveCorruptJson(file, e, logger);
      return [];
    }
  }

  // écriture atomique : fichier tmp UNIQUE (0600) + rename, puis chmod 0600 sur la cible
  // (tmp unique : deux instances partageant le dataDir ne s'entrelacent pas sur le même tmp)
  function persist(file, data) {
    const tmp = `${file}.tmp-${randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
    fs.renameSync(tmp, file);
    hardenPerms(file);
  }

  function loadObj(file) {
    hardenPerms(file);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) {
      if (!e || e.code !== 'ENOENT') preserveCorruptJson(file, e, logger);
      return {};
    }
  }

  function upsert(list, item) {
    const i = list.findIndex((x) => x && x.id === item.id);
    if (i >= 0) list[i] = item;
    else list.push(item);
  }

  function removeById(list, id) {
    const i = list.findIndex((x) => x && x.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  }

  // teams/projects/settings restent en JSON dans les deux modes
  const teams = loadList(teamsFile, 'teams');
  const projects = loadList(projectsFile, 'projects');
  const settingsFile = path.join(dataDir, 'settings.json');
  const settings = loadObj(settingsFile);

  const common = {
    // teams (addendum v3 §12.5)
    listTeams: () => teams,
    getTeam: (id) => teams.find((t) => t && t.id === id) || null,
    saveTeam(t) {
      upsert(teams, t);
      persist(teamsFile, teams);
    },
    deleteTeam(id) {
      const ok = removeById(teams, id);
      if (ok) persist(teamsFile, teams);
      return ok;
    },
    // projects (dossiers <homeDir>/projects/<id>/ + index data/projects.json)
    listProjects: () => projects,
    getProject: (id) => projects.find((p) => p && p.id === id) || null,
    saveProject(p) {
      upsert(projects, p);
      persist(projectsFile, projects);
    },
    deleteProject(id) {
      const ok = removeById(projects, id);
      if (ok) persist(projectsFile, projects);
      return ok;
    },
    // settings (addendum §11.4)
    getSettings: () => settings,
    saveSettings(patch) {
      const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? { ...patch } : {};
      // addendum v9 §48.5 (bloc B5) — la clé `v9` (options de run façon Hermes :
      // platformApprovals / platformToolsets / injectSoul) est normalisée avant persistance
      // (sanitizeV9 : whitelists + plafonds, ne throw jamais) ; `v9: null` supprime la clé.
      if (Object.prototype.hasOwnProperty.call(p, 'v9')) {
        const v = sanitizeV9(p.v9);
        delete p.v9;
        if (v === null) delete settings.v9;
        else settings.v9 = v;
      }
      Object.assign(settings, p);
      persist(settingsFile, settings);
    },
  };

  /* ---------- mode SQLite (prod) : sessions + entries dans state.db ---------- */
  if (stateDb) {
    // Cache d'identité par process : getSession(id) renvoie TOUJOURS le même objet (avec son tableau
    // entries vivant), comme le mode JSON — les ponts (vibe.js/vibe-acp.js) mutent l'objet reçu puis
    // resauvegardent via saveSession ; sans ce cache, les mutations en mémoire entre deux getSession
    // seraient perdues. P2.2c : un saveSession META-ONLY (sans clé entries, voir saveSessionMeta)
    // met à jour la meta de l'objet canonique EN PLACE (identité préservée, aucun resync d'entries) ;
    // seul un saveSession AVEC entries (tableau) resync les entrées et remplace le canonique.
    // La base reste la source persistée (rechargée à la réouverture).
    const sessionCache = new Map(); // id → objet session canonique (avec entries)

    function dbGetEntries(sessionId, { limit, beforeSeq } = {}) {
      let sql = 'SELECT data FROM entries WHERE session_id = ?';
      const args = [String(sessionId)];
      if (beforeSeq != null && Number.isFinite(Number(beforeSeq))) {
        sql += ' AND seq < ?';
        args.push(Number(beforeSeq));
      }
      sql += ' ORDER BY seq DESC'; // les plus récentes d'abord pour le LIMIT, puis on remet en ordre chrono
      if (limit != null && Number.isFinite(Number(limit))) {
        sql += ' LIMIT ?';
        args.push(Math.max(0, Math.floor(Number(limit))));
      }
      const rows = stateDb.prepare(sql).all(...args);
      const out = new Array(rows.length);
      for (let i = rows.length - 1; i >= 0; i--) out[rows.length - 1 - i] = parseEntryData(rows[i].data);
      return out;
    }

    function dbUpsertSession(s) {
      if (!s || s.id == null) throw new Error('saveSession/insertSession: session sans id');
      const id = String(s.id);
      stateDb.tx((tx) => { // UNE transaction : meta + resync entries
        tx.prepare(SESSION_UPSERT_SQL).run(...sessionRowArgs(s));
        if (Array.isArray(s.entries)) { // resync COMPLET (compat) — meta-only (sans clé entries) → entrées intactes
          tx.prepare('DELETE FROM entries WHERE session_id = ?').run(id);
          const ins = tx.prepare(ENTRY_UPSERT_SQL);
          s.entries.forEach((e, i) => ins.run(...entryRowArgs(id, i + 1, e, null)));
        }
      });
      if (Array.isArray(s.entries)) {
        sessionCache.set(id, s); // l'objet sauvé (avec resync complet) devient le canonique
      } else {
        // P2.2c — meta-only : AUCUN resync d'entries (pas de DELETE FROM entries) ET identité du
        // cache PRÉSERVÉE : getSession(id) doit continuer de renvoyer le MÊME objet (contrat du
        // cache d'identité ci-dessus) — la meta de l'objet canonique est mise à jour en place, ses
        // entries en mémoire sont conservées. Sans cela, les mutations faites par les ponts entre
        // deux saves (ex. session.vibeSessionId reçu pendant le run) seraient perdues au prochain
        // getSession (rechargé depuis la base sans ces mutations).
        const c = sessionCache.get(id);
        if (c && c !== s) {
          const keepEntries = c.entries;
          for (const k of Object.keys(c)) delete c[k];
          Object.assign(c, s);
          if (!Array.isArray(c.entries)) c.entries = keepEntries;
        }
        // c === s (l'objet sauvé EST le canonique, ex. PATCH) ou pas en cache : rien à faire,
        // la base est à jour et le prochain getSession chargera meta+entries depuis la base
      }
    }

    function dbGetSession(id) {
      id = String(id);
      if (sessionCache.has(id)) return sessionCache.get(id);
      const row = stateDb.prepare(`SELECT ${SESSION_COLS} FROM sessions WHERE id = ?`).get(id);
      if (!row) return null;
      const s = rowToMeta(row);
      s.entries = dbGetEntries(id);
      sessionCache.set(id, s);
      return s;
    }

    // le cache d'identité reflète aussi les écritures par entrées (sinon un saveSession ultérieur
    // resynchroniserait des entries périmées et écraserait les ajouts)
    function cacheAppend(id, entry) {
      const c = sessionCache.get(id);
      if (!c) return;
      if (!Array.isArray(c.entries)) c.entries = [];
      c.entries.push(entry);
    }
    function cacheUpsert(id, entry) {
      const c = sessionCache.get(id);
      if (!c) return;
      if (!Array.isArray(c.entries)) c.entries = [];
      const i = entry && entry.id != null ? c.entries.findIndex((e) => e && e.id === entry.id) : -1;
      if (i >= 0) c.entries[i] = entry;
      else c.entries.push(entry);
    }

    // append : seq auto-incrémenté par session ; UNIQUE(session_id, entry_id) → entry.id dupliqué = erreur
    function dbAppendEntry(sessionId, entry, runId) {
      const id = String(sessionId);
      const seq = stateDb.tx((tx) => {
        const s = Number(tx.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM entries WHERE session_id = ?').get(id).m) + 1;
        tx.prepare(ENTRY_INSERT_SQL).run(...entryRowArgs(id, s, entry, runId));
        return s;
      });
      cacheAppend(id, entry);
      return seq;
    }

    return {
      ...common,
      // P2.res — handle db exposé (utilisation lecture seule) : la façade
      // searchSessions(store, …) (src/core/search.js) s'en sert pour rediriger la recherche
      // vers FTS5 au lieu de recharger tous les transcripts en mémoire.
      db: stateDb,
      // métadonnées SANS transcripts (pas de clé entries)
      listSessions: () => stateDb
        .prepare(`SELECT ${SESSION_COLS} FROM sessions ORDER BY rowid`)
        .all()
        .map(rowToMeta),
      // session AVEC entries chargées (ordre chrono) — même référence à chaque appel (cache d'identité)
      getSession: (id) => dbGetSession(id),
      insertSession(s) { dbUpsertSession(s); },
      saveSession(s) { dbUpsertSession(s); },
      deleteSession(id) {
        sessionCache.delete(String(id));
        return stateDb.tx((tx) => Number(tx.prepare('DELETE FROM sessions WHERE id = ?').run(String(id)).changes) > 0);
        // ON DELETE CASCADE (foreign_keys=ON) : les entries partent avec la session
      },
      // append : seq auto-incrémenté par session ; UNIQUE(session_id, entry_id) → entry.id dupliqué = erreur
      appendEntry(sessionId, entry, { runId } = {}) {
        return dbAppendEntry(sessionId, entry, runId != null ? runId : null);
      },
      // upsert par entry.id — UN SEUL statement INSERT … ON CONFLICT(session_id, entry_id) DO UPDATE
      // (JAMAIS OR REPLACE) : update in place, seq conservé (RETURNING seq) ; entry sans id →
      // id généré par entryRowArgs (randomUUID) donc append. Le tout dans UNE transaction.
      upsertEntry(sessionId, entry, { runId } = {}) {
        const id = String(sessionId);
        const args = entryRowArgs(id, 0, entry, runId != null ? runId : null);
        // args = [session_id, seq(0, ignoré), entry_id, run_id, role, type, text, ts, data] ;
        // le SQL prend session_id deux fois (VALUES + sous-select MAX(seq)) → args[0] en 1er ET 2e.
        const seq = stateDb.tx((tx) => Number(
          tx.prepare(ENTRY_UPSERT_SEQ_SQL).get(args[0], args[0], ...args.slice(2)).seq
        ));
        cacheUpsert(id, entry);
        return seq;
      },
      getEntries: (sessionId, opts2) => dbGetEntries(sessionId, opts2),
      lastEntries(sessionId, n) { return dbGetEntries(sessionId, { limit: n }); },
      // P2.2c — COUNT(*) en base, jamais getEntries().length (qui chargerait tout le transcript)
      countEntries(sessionId) {
        return Number(stateDb.prepare('SELECT COUNT(*) AS c FROM entries WHERE session_id = ?').get(String(sessionId)).c) || 0;
      },
    };
  }

  /* ---------- mode JSON pur (tests legacy, createStore(dataDir) sans db) ---------- */
  const sessions = loadList(sessionsFile, 'sessions');

  const jsonApi = {
    ...common,
    // métadonnées SANS transcripts (cohérence avec le mode db)
    listSessions: () => sessions.map((s) => {
      const { entries, ...rest } = s && typeof s === 'object' ? s : {};
      return rest;
    }),
    getSession: (id) => sessions.find((s) => s && s.id === id) || null, // objet vivant, AVEC entries
    insertSession(s) {
      sessions.push(s);
      persist(sessionsFile, sessions);
    },
    saveSession(s) {
      const i = sessions.findIndex((x) => x && x.id === s.id);
      if (i >= 0) {
        // objet meta-only (sans clé entries, ex. venu de listSessions()) → entries existantes conservées
        sessions[i] = s && s.entries === undefined ? { ...s, entries: sessions[i] && sessions[i].entries } : s;
      } else {
        sessions.push(s);
      }
      persist(sessionsFile, sessions);
    },
    deleteSession(id) {
      const ok = removeById(sessions, id);
      if (ok) persist(sessionsFile, sessions);
      return ok;
    },
    appendEntry(sessionId, entry) {
      const s = sessions.find((x) => x && x.id === sessionId);
      if (!s) throw new Error(`appendEntry: session inconnue « ${sessionId} »`);
      if (!Array.isArray(s.entries)) s.entries = [];
      s.entries.push(entry);
      persist(sessionsFile, sessions);
      return s.entries.length; // seq = position (1-based)
    },
    upsertEntry(sessionId, entry) {
      const s = sessions.find((x) => x && x.id === sessionId);
      if (!s) throw new Error(`upsertEntry: session inconnue « ${sessionId} »`);
      if (!Array.isArray(s.entries)) s.entries = [];
      const i = entry && entry.id != null ? s.entries.findIndex((e) => e && e.id === entry.id) : -1;
      if (i >= 0) s.entries[i] = entry;
      else s.entries.push(entry);
      persist(sessionsFile, sessions);
      return i >= 0 ? i + 1 : s.entries.length;
    },
    getEntries(sessionId, { limit, beforeSeq } = {}) {
      const s = sessions.find((x) => x && x.id === sessionId);
      if (!s) return [];
      let arr = Array.isArray(s.entries) ? s.entries.slice() : [];
      if (beforeSeq != null && Number.isFinite(Number(beforeSeq))) {
        const b = Number(beforeSeq);
        arr = arr.filter((_, i) => i + 1 < b); // seq (1-based) < beforeSeq
      }
      if (limit != null && Number.isFinite(Number(limit))) {
        const l = Math.max(0, Math.floor(Number(limit)));
        arr = l > 0 ? arr.slice(-l) : []; // plafond sur les plus récentes
      }
      return arr;
    },
    lastEntries(sessionId, n) { return jsonApi.getEntries(sessionId, { limit: n }); },
    // P2.2c — même API que le mode db (compte en mémoire ici, le JSON est déjà chargé)
    countEntries(sessionId) {
      const s = sessions.find((x) => x && x.id === sessionId);
      return s && Array.isArray(s.entries) ? s.entries.length : 0;
    },
  };
  return jsonApi;
}
