// tests/fix-p2store.test.js — P2.5/P2.7 : store adossé à data/state.db (sessions + entries en SQLite,
// teams/projects/settings toujours en JSON), API identique + nouvelles méthodes par entrées, et
// migration douce depuis data/sessions.json (import en UNE transaction, renommage .migrated-<ts>).
// Tests purs, sans serveur, sans port : répertoires temporaires uniquement (jamais data/ du dépôt).
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-p2store.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openStateDb, STATE_DB_FILE } from '../src/core/db.js';
import { createStore, migrateSessionsJson } from '../src/core/store.js';
import { entryIndexText } from '../src/core/search.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p2store-'));
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}
function modeOf(p) {
  return fs.statSync(p).mode & 0o777;
}
function silentLogger() {
  const logs = { info: [], error: [], warn: [] };
  return {
    logs,
    info: (...a) => logs.info.push(a.join(' ')),
    error: (...a) => logs.error.push(a.join(' ')),
    warn: (...a) => logs.warn.push(a.join(' ')),
  };
}

/* Fixture legacy : sessions headless + ACP + gateway + cron + import (formes variées d'entries). */
function legacyFixture() {
  return [
    {
      id: 'sess-headless', title: 'run headless', kind: 'vibe', workdir: '/home/x', model: 'm1',
      agent: 'joe', profile: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:05:00.000Z',
      vibeSessionId: 'vibe-123', activeRunId: null,
      entries: [
        { op: 'append_entry', entry: { id: 'h1', type: 'message', role: 'user', text: 'bonjour headless' } },
        { type: 'projection_delta', payload: { delta: [{ entry: { id: 'h2', type: 'message', role: 'assistant', text: 'réponse avec Mémoire accentuée' } }] } },
        { type: 'status', runId: 'r-h', state: 'done' }, // entry sans id
      ],
    },
    {
      id: 'sess-acp', title: 'run ACP', kind: 'vibe', workdir: '/home/x', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:01:00.000Z',
      entries: [
        { id: 'user-r1', type: 'user', role: 'user', text: 'prompt acp', ts: 1000 },
        { id: 'acp-msg-r1', type: 'assistant', role: 'assistant', text: 'réponse acp', ts: 1001 },
        { id: 'acp-reasoning-r1', type: 'reasoning', reasoning: 'je réfléchis', ts: 1002 },
        { id: 'acp-tool-1', type: 'tool', name: 'read_file', output: 'contenu court', ts: 1003 },
        { id: 'acp-plan', type: 'plan', entries: [{ text: 'étape 1' }], ts: 1004 },
        { id: 'acp-perm-1', type: 'effect', detail: { kind: 'permission_denied' }, ts: 1005 },
      ],
    },
    {
      id: 'sess-gateway', title: 'room telegram', kind: 'vibe', gateway: 'telegram:-100123', source: 'gateway',
      createdAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-01-03T00:01:00.000Z',
      entries: [{ id: 'g1', type: 'message', role: 'user', content: [{ type: 'text', text: 'salut room' }], ts: 2000 }],
    },
    {
      id: 'sess-cron', title: 'job hebdo', kind: 'vibe', source: 'cron', cronJobId: 'job-42', pinned: true,
      createdAt: '2026-01-04T00:00:00.000Z', updatedAt: '2026-01-04T00:01:00.000Z',
      entries: [{ id: 'c1', type: 'message', role: 'assistant', text: 'tick cron', ts: 3000 }],
    },
    {
      id: 'sess-import', title: 'importée', kind: 'mistral', mistralAgentId: 'ag_abc', workdir: '/home/x',
      createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:01:00.000Z',
      entries: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'question import' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'réponse import' }, { type: 'tool_use', name: 'exec', input: { cmd: 'ls' } }] },
      ],
    },
  ];
}

/* ==================== P2.5 — mode SQLite : API identique + API par entrées ==================== */

test('P2.5 — mode db : createStore(dataDir, { db }) CRUD sessions, listSessions sans transcripts, getSession avec entries', () => {
  const dir = tmpDir();
  let db = null;
  try {
    db = openStateDb(dir);
    const store = createStore(dir, { db });
    store.insertSession({ id: 's1', title: 't1', kind: 'vibe', createdAt: '2026-01-01T00:00:00.000Z', entries: [] });
    store.insertSession({ id: 's2', title: 't2', kind: 'mistral', gateway: null, entries: [{ id: 'e1', text: 'x', ts: 1 }] });

    const metas = store.listSessions();
    assert.equal(metas.length, 2);
    for (const m of metas) assert.equal('entries' in m, false, 'listSessions() = métadonnées sans transcripts');
    assert.equal(metas.find((m) => m.id === 's2').title, 't2');

    assert.equal(store.getSession('s2').entries.length, 1, 'getSession charge les entries');
    assert.equal(store.getSession('inconnu'), null);

    // saveSession : upsert meta
    const s1 = store.getSession('s1');
    s1.title = 't1b';
    store.saveSession(s1);
    assert.equal(store.getSession('s1').title, 't1b');

    // deleteSession + cascade
    assert.equal(store.deleteSession('s2'), true);
    assert.equal(store.getSession('s2'), null);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM entries WHERE session_id='s2'").get().c, 0, 'cascade delete');
    assert.equal(store.deleteSession('s2'), false);

    // teams/projects/settings restent en JSON, 0600, et aucun sessions.json n'est écrit en mode db
    store.saveTeam({ id: 'tm1', name: 'équipe' });
    store.saveProject({ id: 'pj1', name: 'proj' });
    store.saveSettings({ defaultModel: 'm9' });
    assert.equal(store.getTeam('tm1').name, 'équipe');
    assert.equal(store.getProject('pj1').name, 'proj');
    assert.equal(store.getSettings().defaultModel, 'm9');
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false, 'pas de double écriture JSON+SQLite');
    assert.equal(modeOf(path.join(dir, 'teams.json')), 0o600);
    assert.equal(modeOf(path.join(dir, 'settings.json')), 0o600);
    assert.equal(modeOf(path.join(dir, STATE_DB_FILE)), 0o600);
  } finally {
    if (db) db.close();
    cleanup(dir);
  }
});

test('P2.5 — API par entrées : appendEntry/upsertEntry/getEntries/lastEntries, seq auto-incrémenté, UNIQUE entry_id, FK, colonnes data/text/run_id', () => {
  const dir = tmpDir();
  let db = null;
  try {
    db = openStateDb(dir);
    const store = createStore(dir, { db });
    store.insertSession({ id: 's1', title: 't', entries: [{ id: 'e1', role: 'user', text: 'un', ts: 1 }] });

    // appendEntry : seq croissants, runId, ts par défaut
    assert.equal(store.appendEntry('s1', { id: 'e2', role: 'assistant', text: 'deux', ts: 2 }, { runId: 'r1' }), 2);
    // P2.2b — entry sans id → id UUID généré par le store (entry_id NOT NULL : un NULL
    // contournait UNIQUE(session_id, entry_id)) ; 2 entries sans id = 2 rows distinctes
    const e3 = { text: 'trois sans id' };
    const e4 = { text: 'quatre sans id' };
    assert.equal(store.appendEntry('s1', e3), 3);
    assert.equal(store.appendEntry('s1', e4), 4);
    assert.match(String(e3.id), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'id randomUUID posé sur l\'entry');
    assert.match(String(e4.id), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.notEqual(e3.id, e4.id, 'ids générés distincts (pas de doublon silencieux)');

    let rows = db.prepare('SELECT seq, entry_id, run_id, role, type, text, ts, data FROM entries WHERE session_id=? ORDER BY seq').all('s1');
    assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3, 4]);
    assert.equal(rows[2].entry_id, e3.id, 'entry_id = id généré (jamais NULL)');
    assert.equal(rows[3].entry_id, e4.id, 'entry_id = id généré (jamais NULL)');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM entries WHERE entry_id IS NULL').get().c, 0, 'aucun entry_id NULL');
    assert.equal(rows[1].run_id, 'r1');
    assert.equal(rows[1].text, entryIndexText({ id: 'e2', role: 'assistant', text: 'deux', ts: 2 }));
    assert.equal(rows[1].data, JSON.stringify({ id: 'e2', role: 'assistant', text: 'deux', ts: 2 }), 'data = JSON brut de l\'entrée');
    assert.equal(rows[0].role, 'user');
    assert.ok(typeof rows[2].ts === 'number' && rows[2].ts > 0, 'ts = entry.ts || now');

    // getEntries : ordre chrono, limit (plafond sur les plus récentes), beforeSeq
    const sansId = [e3.id, e4.id]; // labels des entries sans id (id généré par le store)
    assert.deepEqual(store.getEntries('s1').map((e) => e.id || e.text), ['e1', 'e2', ...sansId]);
    assert.deepEqual(store.getEntries('s1', { limit: 2 }).map((e) => e.id || e.text), sansId);
    assert.deepEqual(store.getEntries('s1', { beforeSeq: 3 }).map((e) => e.id || e.text), ['e1', 'e2']);
    assert.deepEqual(store.getEntries('s1', { beforeSeq: 3, limit: 1 }).map((e) => e.id), ['e2']);
    assert.equal(store.getEntries('s1', { beforeSeq: 999 }).length, 4);
    assert.equal(store.getEntries('inconnu').length, 0);
    // lastEntries(n) = les n dernières, ordre chrono
    assert.deepEqual(store.lastEntries('s1', 2).map((e) => e.id || e.text), sansId);
    assert.equal(store.lastEntries('s1', 99).length, 4);

    // upsertEntry par entry.id : update in place (seq conservé), pas d'ajout ; id inconnu → append ; sans id → append
    assert.equal(store.upsertEntry('s1', { id: 'e2', role: 'assistant', text: 'deux modifié', ts: 20 }, { runId: 'r2' }), 2);
    assert.equal(store.getEntries('s1').length, 4);
    assert.equal(store.getEntries('s1')[1].text, 'deux modifié');
    assert.equal(db.prepare("SELECT run_id FROM entries WHERE session_id='s1' AND entry_id='e2'").get().run_id, 'r2');
    assert.equal(store.upsertEntry('s1', { id: 'e9', text: 'neuf', ts: 9 }), 5);
    assert.equal(store.upsertEntry('s1', { text: 'sans id upsert' }), 6);
    assert.equal(store.getEntries('s1').length, 6);

    // UNIQUE(session_id, entry_id) : appendEntry avec entry.id déjà pris → erreur SQLITE_CONSTRAINT
    assert.throws(() => store.appendEntry('s1', { id: 'e2', text: 'doublon' }), (e) => Number(e.errcode) === 2067 || /UNIQUE/i.test(String(e.message)));
    // FK : appendEntry sur session inexistante → erreur (foreign_keys=ON)
    assert.throws(() => store.appendEntry('session-inconnue', { text: 'x' }));

    // FTS5 (triggers) alimentée par entries.text via le store
    const hits = db.prepare("SELECT e.entry_id FROM entries e JOIN entries_fts f ON e.rowid = f.rowid WHERE entries_fts MATCH ? ORDER BY e.seq").all('modifié');
    assert.deepEqual(hits.map((h) => h.entry_id), ['e2']);

    // saveSession compat : resync COMPLET des entries quand entries est un tableau
    const full = store.getSession('s1');
    full.entries = full.entries.slice(0, 2); // on ne garde que e1, e2
    store.saveSession(full);
    assert.deepEqual(store.getEntries('s1').map((e) => e.id), ['e1', 'e2']);
    assert.deepEqual(db.prepare('SELECT seq FROM entries WHERE session_id=? ORDER BY seq').all('s1').map((r) => r.seq), [1, 2], 'seq repart de 1 après resync');
    // saveSession avec objet meta-only (listSessions) : entries intactes
    const meta = store.listSessions().find((m) => m.id === 's1');
    meta.title = 'titre meta';
    store.saveSession(meta);
    assert.equal(store.getSession('s1').title, 'titre meta');
    assert.equal(store.getEntries('s1').length, 2, 'meta-only save ne vide pas les entries');
    // resync à zéro
    const z = store.getSession('s1');
    z.entries = [];
    store.saveSession(z);
    assert.equal(store.getEntries('s1').length, 0);
  } finally {
    if (db) db.close();
    cleanup(dir);
  }
});

test('P2.5 — persistance au rechargement (réouverture state.db) et listSessions sans transcripts dans les deux modes', () => {
  const dir = tmpDir();
  let db = null;
  try {
    db = openStateDb(dir);
    const store = createStore(dir, { db });
    store.insertSession({
      id: 's1', title: 'persist', kind: 'vibe', pinned: true, gateway: 'whatsapp:room',
      createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z',
      entries: [{ id: 'e1', text: 'persisté', ts: 1 }, { id: 'e2', text: 'aussi', ts: 2 }],
    });
    db.close();
    db = openStateDb(dir); // réouverture : migrations idempotentes, données là
    const store2 = createStore(dir, { db });
    const metas = store2.listSessions();
    assert.equal(metas.length, 1);
    assert.equal('entries' in metas[0], false);
    assert.equal(metas[0].pinned, true, 'champ meta conservé');
    assert.equal(metas[0].gateway, 'whatsapp:room');
    const s = store2.getSession('s1');
    assert.deepEqual(s.entries.map((e) => e.id), ['e1', 'e2']);
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false);
  } finally {
    if (db) db.close();
    cleanup(dir);
  }

  // mode JSON pur (legacy, sans db) : API identique, sessions.json écrit, listSessions sans transcripts
  const dir2 = tmpDir();
  try {
    const js = createStore(dir2);
    js.insertSession({ id: 'j1', title: 'json', entries: [{ id: 'e1', text: 'un', ts: 1 }] });
    assert.equal('entries' in js.listSessions()[0], false, 'mode JSON : listSessions sans transcripts aussi');
    assert.deepEqual(js.getSession('j1').entries.map((e) => e.id), ['e1']);
    assert.equal(js.appendEntry('j1', { id: 'e2', text: 'deux', ts: 2 }), 2);
    assert.equal(js.upsertEntry('j1', { id: 'e2', text: 'deux modifié', ts: 3 }), 2);
    assert.deepEqual(js.getEntries('j1', { limit: 1 }).map((e) => e.id), ['e2']);
    assert.deepEqual(js.lastEntries('j1', 1).map((e) => e.text), ['deux modifié']);
    assert.deepEqual(js.getEntries('j1', { beforeSeq: 2 }).map((e) => e.id), ['e1']);
    // saveSession meta-only : entries conservées (cohérence mode db)
    const meta = js.listSessions()[0];
    meta.title = 'json2';
    js.saveSession(meta);
    assert.equal(js.getSession('j1').title, 'json2');
    assert.equal(js.getEntries('j1').length, 2);
    // persistance JSON au rechargement
    const js2 = createStore(dir2);
    assert.equal(js2.getSession('j1').entries.length, 2);
    assert.equal(modeOf(path.join(dir2, 'sessions.json')), 0o600);
    assert.equal(js2.deleteSession('j1'), true);
  } finally {
    cleanup(dir2);
  }
});

/* ==================== P2.7 — migration douce depuis sessions.json ==================== */

test('P2.7 — migration fixture (headless+ACP+gateway+cron+import) : comptes identiques, seq par ordre, meta conservée, renommage .migrated-<ts>', () => {
  const dir = tmpDir();
  let db = null;
  try {
    const fixture = legacyFixture();
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify(fixture, null, 2), { mode: 0o600 });

    db = openStateDb(dir);
    const logger = silentLogger();
    const mig = migrateSessionsJson(dir, db, logger);
    assert.equal(mig.migrated, fixture.length, 'toutes les sessions importées');
    const totalEntries = fixture.reduce((n, s) => n + (Array.isArray(s.entries) ? s.entries.length : 0), 0);
    assert.equal(mig.entries, totalEntries);
    assert.ok(mig.backup && mig.backup.includes('sessions.json.migrated-'), 'fichier renommé .migrated-<ts>');
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false, 'sessions.json renommé (jamais supprimé, jamais réécrit)');
    assert.equal(fs.existsSync(mig.backup), true, 'sauvegarde présente');
    assert.equal(modeOf(mig.backup), 0o600, 'sauvegarde en 0600');
    assert.ok(logger.logs.info.some((m) => m.includes('migration')), 'migration loguée');

    const store = createStore(dir, { db, logger });
    // comptes identiques via l'API
    assert.equal(store.listSessions().length, fixture.length);
    for (const orig of fixture) {
      const meta = store.listSessions().find((m) => m.id === orig.id);
      assert.ok(meta, `meta ${orig.id} présente`);
      assert.equal('entries' in meta, false);
      assert.equal(meta.title, orig.title);
      assert.equal(meta.gateway || null, orig.gateway || null, 'colonne/meta gateway');
      assert.equal(meta.cronJobId || null, orig.cronJobId || null, 'cronJobId conservé');
      assert.equal(meta.source || null, orig.source || null);
      assert.equal(meta.mistralAgentId || null, orig.mistralAgentId || null);
      assert.equal(meta.pinned || false, Boolean(orig.pinned));
      const s = store.getSession(orig.id);
      // P2.2b — les entries sans id ont reçu un UUID généré à l'import (entry_id NOT NULL) :
      // on compare hors id généré (mêmes entrées, ordre + contenu, ids d'origine conservés)
      const sansIdGenere = s.entries.map((e, i) => {
        const o = Array.isArray(orig.entries) ? orig.entries[i] : null;
        if (o && typeof o === 'object' && o.id == null && e && typeof e === 'object') {
          const c = { ...e };
          delete c.id; // id ajouté par le store à l'import (pas dans le JSON d'origine)
          return c;
        }
        return e;
      });
      assert.deepEqual(sansIdGenere, orig.entries, `entries identiques (ordre + contenu) pour ${orig.id}`);
    }
    // P2.2b — aucun entry_id NULL après migration (NOT NULL + UUID généré à l'import)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM entries WHERE entry_id IS NULL').get().c, 0, 'aucun entry_id NULL');
    // seq = ordre du tableau dans le JSON
    const seqs = db.prepare("SELECT seq, entry_id FROM entries WHERE session_id='sess-acp' ORDER BY seq").all();
    assert.deepEqual(seqs.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(seqs.map((r) => r.entry_id), ['user-r1', 'acp-msg-r1', 'acp-reasoning-r1', 'acp-tool-1', 'acp-plan', 'acp-perm-1']);
    // texte indexé présent (FTS5 alimentée à l'import)
    const fts = db.prepare("SELECT e.entry_id FROM entries e JOIN entries_fts f ON e.rowid=f.rowid WHERE entries_fts MATCH ?").all('réfléchis');
    assert.deepEqual(fts.map((r) => r.entry_id), ['acp-reasoning-r1']);
    // après migration, les écritures store ne recréent PAS sessions.json (source unique = la base)
    store.appendEntry('sess-cron', { id: 'c2', text: 'tock', ts: 4000 });
    store.saveSession(store.getSession('sess-gateway'));
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false, 'pas de double écriture après migration');
    assert.equal(store.getEntries('sess-cron').length, 2);
  } finally {
    if (db) db.close();
    cleanup(dir);
  }
});

test('P2.7 — 2e boot = aucune réimportation (fichier absent OU table non vide), et fixture corrompu → boot OK + .corrupt-<ts> préservé', () => {
  const dir = tmpDir();
  let db = null;
  try {
    const fixture = legacyFixture().slice(0, 2);
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify(fixture));
    db = openStateDb(dir);
    const logger = silentLogger();
    assert.equal(migrateSessionsJson(dir, db, logger).migrated, 2);
    const store = createStore(dir, { db, logger });
    assert.equal(store.listSessions().length, 2);

    // 2e boot (même process, nouvelle ouverture) : fichier déjà renommé → rien
    db.close();
    db = openStateDb(dir);
    const mig2 = migrateSessionsJson(dir, db, logger);
    assert.equal(mig2.migrated, 0);
    assert.equal(mig2.skipped, 'no-file');
    assert.equal(createStore(dir, { db }).listSessions().length, 2, 'aucune réimportation, données intactes');

    // si un sessions.json réapparaît alors que la table est NON vide → aucune réimportation, fichier laissé tel quel
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify([{ id: 'pirate', title: 'p', entries: [] }]));
    const mig3 = migrateSessionsJson(dir, db, logger);
    assert.equal(mig3.migrated, 0);
    assert.equal(mig3.skipped, 'db-non-empty');
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), true, 'fichier non renommé (table non vide)');
    assert.equal(createStore(dir, { db }).getSession('pirate'), null, 'pas de réimportation');
    fs.rmSync(path.join(dir, 'sessions.json'));
  } finally {
    if (db) db.close();
    cleanup(dir);
  }

  // JSON corrompu → même traitement que preserveCorruptJson : .corrupt-<ts> + log, boot OK
  const dir2 = tmpDir();
  let db2 = null;
  try {
    fs.writeFileSync(path.join(dir2, 'sessions.json'), '{ ceci n\'est pas du JSON');
    db2 = openStateDb(dir2);
    const logger = silentLogger();
    const mig = migrateSessionsJson(dir2, db2, logger);
    assert.equal(mig.migrated, 0);
    assert.equal(mig.corrupt, true);
    const corrupt = fs.readdirSync(dir2).filter((f) => f.startsWith('sessions.json.corrupt-'));
    assert.equal(corrupt.length, 1, 'fixture corrompu préservé en .corrupt-<ts>');
    assert.equal(fs.existsSync(path.join(dir2, 'sessions.json')), false);
    assert.ok(logger.logs.error.some((m) => m.includes('corrompu')), 'erreur loguée');
    const store = createStore(dir2, { db: db2, logger }); // boot OK malgré le JSON corrompu
    assert.equal(store.listSessions().length, 0);
    store.insertSession({ id: 's-ok', title: 'après', entries: [{ id: 'e1', text: 'ok', ts: 1 }] });
    assert.equal(store.getSession('s-ok').entries.length, 1);
    assert.equal(fs.existsSync(path.join(dir2, 'sessions.json')), false, 'toujours pas de sessions.json en mode db');
    // 2e boot après corruption : plus de fichier → rien
    assert.equal(migrateSessionsJson(dir2, db2, logger).migrated, 0);
  } finally {
    if (db2) db2.close();
    cleanup(dir2);
  }

  // base vide + aucun fichier → rien à faire
  const dir3 = tmpDir();
  let db3 = null;
  try {
    db3 = openStateDb(dir3);
    const mig = migrateSessionsJson(dir3, db3, silentLogger());
    assert.equal(mig.migrated, 0);
    assert.equal(mig.skipped, 'no-file');
  } finally {
    if (db3) db3.close();
    cleanup(dir3);
  }
});

test('P2.7 — migration robuste : entry_id dupliqués dans le JSON legacy (dernier gagne, pas de crash), ids NULL multiples OK, sessions sans id ignorées', () => {
  const dir = tmpDir();
  let db = null;
  try {
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify([
      { title: 'sans id — ignorée' },
      { id: 's1', title: 'doublons', entries: [
        { id: 'd1', text: 'premier', ts: 1 },
        { id: 'd1', text: 'second (dernier gagne)', ts: 2 },
        { text: 'sans id A', ts: 3 },
        { text: 'sans id B', ts: 4 },
      ] },
    ]));
    db = openStateDb(dir);
    const mig = migrateSessionsJson(dir, db, silentLogger());
    assert.equal(mig.migrated, 1, 'la session sans id est ignorée, pas de crash');
    const store = createStore(dir, { db });
    const entries = store.getEntries('s1');
    assert.equal(entries.length, 3, 'doublon entry_id collapsé (UNIQUE), NULLs conservés');
    assert.deepEqual(entries.map((e) => e.text), ['second (dernier gagne)', 'sans id A', 'sans id B']);
    // le doublon entry_id a fait un UPDATE sur la 1re ligne (seq conservé) : seq restants = 1, 3, 4
    assert.deepEqual(db.prepare('SELECT seq FROM entries WHERE session_id=? ORDER BY seq').all('s1').map((r) => r.seq), [1, 3, 4]);
  } finally {
    if (db) db.close();
    cleanup(dir);
  }
});

/* ==================== P2.6 (critère) — kill -9 simulé : base intègre après réouverture ==================== */

test('kill -9 simulé — process fils tué (SIGKILL) après commits WAL → réouverture : PRAGMA integrity_check = ok, données présentes', async () => {
  const dir = tmpDir();
  try {
    const childDir = path.join(dir, 'data');
    const script = `
      import { openStateDb } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/db.js')).href)};
      import { createStore } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/store.js')).href)};
      const db = openStateDb(${JSON.stringify(childDir)});
      const store = createStore(${JSON.stringify(childDir)}, { db });
      store.insertSession({ id: 'k1', title: 'kill9', kind: 'vibe', entries: [] });
      for (let i = 1; i <= 50; i++) store.appendEntry('k1', { id: 'e' + i, text: 'ligne ' + i, ts: i }, { runId: 'r-k' });
      store.saveSession(Object.assign(store.getSession('k1'), { title: 'kill9-final' }));
      process.stdout.write('READY\\n');
      setInterval(() => {}, 1000); // reste en vie jusqu'au SIGKILL
    `;
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    const deadline = Date.now() + 15000;
    while (!out.includes('READY') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(out.includes('READY'), 'fils prêt (50 entrées committées)');
    child.kill('SIGKILL'); // kill -9 simulé : aucune fermeture propre de la base
    const code = await new Promise((resolve) => child.on('exit', (c, s) => resolve(s || c)));
    assert.equal(code, 'SIGKILL');

    // réouverture après le crash : la base est intègre et contient toutes les transactions committées
    const db = openStateDb(childDir);
    try {
      assert.equal(db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok', 'PRAGMA integrity_check = ok après kill -9');
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM entries WHERE session_id=?').get('k1').c, 50);
      const store = createStore(childDir, { db });
      assert.equal(store.getSession('k1').title, 'kill9-final');
      assert.equal(store.lastEntries('k1', 1)[0].text, 'ligne 50');
      // la base repart proprement après le crash (nouvelles écritures possibles)
      store.appendEntry('k1', { id: 'e51', text: 'après crash', ts: 51 });
      assert.equal(store.getEntries('k1').length, 51);
      assert.equal(db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      db.close();
    }
  } finally {
    cleanup(dir);
  }
});
