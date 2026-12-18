// tests/feat-search.test.js — B6 « Recherche améliorée (BM25 + cross-source) » (CONTRACT-FEATURES.md).
//   - partie unitaire (fonctions pures de src/core/search.js) : crossWords, expandQueryFr
//     (synonymes FR), bm25Score, scoreMemoryDocs (BM25 JS de la source « memory ») ;
//   - searchAll sur base SQLite temporaire (openStateDb + createStore + addNote) : agrégation
//     sessions/notes/memory, scores normalisés, scoping strict par profil, limit ≤ 50, expansion,
//     repli LIKE, rafale de requêtes hostiles FTS (aucune erreur SQL, aucun opérateur exposé) ;
//   - handler de la feature en appel direct (mock ctx) : validations 400/401/503, clamp limit,
//     audit sans la requête, lecture seule de la connexion dédiée, documents mémoire du profil ;
//   - intégration : boot du vrai serveur en process fils (faux binaire vibe, style
//     tests/fix-audit.test.js / tests/v9.cron.test.js), base pré-seedée, profils sur disque :
//     route GET /api/search de bout en bout, cross-profils, expansion, plafond 50, audit.log.
// Hermetique : répertoires temporaires uniquement, aucune donnée réelle, aucun secret.
// Lancer : env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-search.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStateDb } from '../src/core/db.js';
import { createStore } from '../src/core/store.js';
import { addNote } from '../src/core/notes.js';
import {
  searchAll,
  expandQueryFr,
  crossWords,
  bm25Score,
  scoreMemoryDocs,
  ftsPhrase,
  CROSS_SOURCES,
  CROSS_SEARCH_LIMIT_MAX,
  CROSS_SEARCH_DEFAULT_LIMIT,
  CROSS_QUERY_MAX,
  SEARCH_MIN_Q,
  FTS_MIN_Q,
} from '../src/core/search.js';
import { register, __test } from '../src/features/search.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/* ==================== Partie 1 — fonctions pures ==================== */

test('B6 unit — crossWords : pliage, découpage punctuation, dédoublonnage, plafond 12', () => {
  assert.deepEqual(crossWords('  Bug, mémoire!  bug '), ['bug', 'memoire']);
  assert.deepEqual(crossWords('pense-bête'), ['pense', 'bete']);
  assert.deepEqual(crossWords(''), []);
  assert.deepEqual(crossWords(null), []);
  assert.deepEqual(crossWords('a b c d e f g h i j k l m n'), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'], 'plafonné à 12 mots');
  assert.deepEqual(crossWords('Mémoire MÉMOIRE memoire'), ['memoire'], 'casse et accents pliés');
});

test('B6 unit — expandQueryFr : synonymes FR courants, originaux d\'abord, plafond de termes', () => {
  const bug = expandQueryFr('bug');
  assert.equal(bug[0], 'bug', 'terme original en premier');
  for (const s of ['erreur', 'defaut', 'anomalie', 'plantage']) assert.ok(bug.includes(s), `synonyme ${s} présent`);
  const mem = expandQueryFr('mémoire');
  assert.equal(mem[0], 'memoire', 'requête accentuée pliée');
  for (const s of ['souvenir', 'rappel']) assert.ok(mem.includes(s), `synonyme ${s} présent`);
  assert.deepEqual(expandQueryFr('xyzinconnu'), ['xyzinconnu'], 'mot sans synonyme : inchangé');
  assert.deepEqual(expandQueryFr(''), []);
  assert.deepEqual(expandQueryFr(null), []);
  const multi = expandQueryFr('bug memoire');
  assert.ok(multi.includes('bug') && multi.includes('memoire') && multi.includes('erreur') && multi.includes('souvenir'), 'multi-mots : union des groupes');
  assert.ok(multi.length <= 16, 'plafond de termes respecté');
  const long = expandQueryFr('bug memoire session fichier serveur test note doc aide rapide lent crash');
  assert.ok(long.length <= 16, `plafond 16 termes (${long.length})`);
  assert.deepEqual(long.slice(0, 12), crossWords('bug memoire session fichier serveur test note doc aide rapide lent crash'), 'les 12 originaux d\'abord');
});

test('B6 unit — bm25Score : tf croissant, idf (terme rare > commun), pénalité de longueur', () => {
  assert.equal(bm25Score({ tf: 0, df: 1, docLen: 10, avgDocLen: 10, totalDocs: 3 }), 0);
  assert.equal(bm25Score({ tf: 1, df: 0, docLen: 10, avgDocLen: 10, totalDocs: 3 }), 0);
  assert.equal(bm25Score({ tf: 1, df: 1, docLen: 10, avgDocLen: 10, totalDocs: 0 }), 0);
  const base = { df: 1, docLen: 10, avgDocLen: 10, totalDocs: 100 };
  assert.ok(bm25Score({ ...base, tf: 3 }) > bm25Score({ ...base, tf: 1 }), 'tf plus élevé → score plus élevé');
  assert.ok(
    bm25Score({ tf: 1, df: 1, docLen: 10, avgDocLen: 10, totalDocs: 100 }) >
      bm25Score({ tf: 1, df: 50, docLen: 10, avgDocLen: 10, totalDocs: 100 }),
    'terme rare (df faible) → idf plus élevé'
  );
  assert.ok(
    bm25Score({ tf: 1, df: 1, docLen: 5, avgDocLen: 10, totalDocs: 100 }) >
      bm25Score({ tf: 1, df: 1, docLen: 40, avgDocLen: 10, totalDocs: 100 }),
    'doc plus long que la moyenne → pénalisé'
  );
});

test('B6 unit — scoreMemoryDocs : BM25 JS, accents, pluriel (token contient), terme court, bonus de phrase', () => {
  const docs = [
    { text: 'le bug est la' },
    { text: 'rien a signaler' },
    { text: 'bug bug bug' },
    { text: 'Mémoire vive et erreurs fréquentes' },
  ];
  const sBug = scoreMemoryDocs(docs, ['bug'], null);
  assert.ok(sBug[0] > 0 && sBug[2] > sBug[0], 'tf 3 > tf 1');
  assert.equal(sBug[1], 0, 'doc sans le terme → 0');
  assert.equal(sBug[3], 0);
  const sMem = scoreMemoryDocs(docs, ['memoire'], null);
  assert.ok(sMem[3] > 0, '« memoire » trouve « Mémoire » (pliage accents/casse)');
  const sErr = scoreMemoryDocs(docs, ['erreur'], null);
  assert.ok(sErr[3] > 0, '« erreur » trouve « erreurs » (token contenant le terme, sémantique trigram)');
  const sShort = scoreMemoryDocs([{ text: 'alice au pays' }], ['al'], null);
  assert.ok(sShort[0] > 0, 'terme < 3 car. : sous-chaîne');
  // bonus de phrase : même BM25 de base, le doc contenant la phrase entière gagne
  const pair = [{ text: 'mise a jour complete' }, { text: 'jour de mise' }];
  const sPair = scoreMemoryDocs(pair, ['mise', 'jour'], 'mise a jour');
  assert.ok(sPair[0] > sPair[1], 'bonus de phrase ×1.5 pour le doc contenant la requête entière');
  assert.deepEqual(scoreMemoryDocs([], ['bug'], null), []);
  assert.deepEqual(scoreMemoryDocs(null, ['bug'], null), []);
});

/* ==================== Partie 2 — searchAll sur base temporaire ==================== */

// Fixture : 3 sessions (neo ×2 dont une de 60 entrées, trinity ×1) + 2 notes (neo, trinity).
function seedDb(t) {
  const dir = tmpDir('skiron-b6-');
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  const now = 1_800_000_000_000;
  store.insertSession({
    id: 's1', title: 'session neo', kind: 'vibe', profile: 'neo', source: 'web',
    createdAt: now + 1, updatedAt: now + 1,
    entries: [
      { id: 's1-e1', type: 'message', role: 'user', text: 'question sur la Mémoire vive', ts: now + 10 },
      { id: 's1-e2', type: 'message', role: 'assistant', text: 'réponse banale', ts: now + 11 },
    ],
  });
  store.insertSession({
    id: 's2', title: 'session trinity', kind: 'vibe', profile: 'trinity', source: 'web',
    createdAt: now + 2, updatedAt: now + 2,
    entries: [{ id: 's2-e1', type: 'message', role: 'user', text: 'un bug dans le moteur', ts: now + 20 }],
  });
  const entries = [];
  for (let i = 0; i < 60; i++) {
    entries.push({ id: `s3-e${i}`, type: 'message', role: 'user', text: `memoire entry ${i}`, ts: now + 30 + i });
  }
  store.insertSession({
    id: 's3', title: 'grosse session neo', kind: 'vibe', profile: 'neo', source: 'web',
    createdAt: now + 3, updatedAt: now + 3, entries,
  });
  const noteNeo = addNote(db, { profile: 'neo', title: 'Note neo', body: 'corps avec memoire et bug', tags: ['dev'] });
  const noteTrinity = addNote(db, { profile: 'trinity', title: 'Note trinity', body: 'contenu confidentiel trinity memoire' });
  return { dir, db, store, now, noteNeo, noteTrinity };
}

function memoryDocsFixture() {
  return [
    { id: 'neo/memory#0', profile: 'neo', kind: 'memory', head: 'prefs', text: '§ prefs\nutilise vim et aime la memoire vive' },
    { id: 'neo/user#0', profile: 'neo', kind: 'user', head: '', text: '§\npréfère les réponses courtes' },
    { id: 'trinity/memory#0', profile: 'trinity', kind: 'memory', head: 'secret', text: '§ secret\ndonnée confidentielle trinity' },
  ];
}

test('B6 searchAll — agrégation 3 sources, hits {source,id,score,snippet}, scores normalisés triés desc', (t) => {
  const { db, noteNeo } = seedDb(t);
  const r = searchAll(db, 'memoire', { sources: CROSS_SOURCES, profile: 'neo', memoryDocs: memoryDocsFixture() });
  assert.equal(r.q, 'memoire');
  assert.deepEqual(r.sources, CROSS_SOURCES);
  assert.equal(r.profile, 'neo');
  const sources = new Set(r.hits.map((h) => h.source));
  assert.ok(sources.has('sessions') && sources.has('notes') && sources.has('memory'), `3 sources agrégées (${[...sources]})`);
  for (const h of r.hits) {
    assert.ok(h.source && h.id && typeof h.snippet === 'string', 'hit uniforme source/id/snippet');
    assert.ok(h.score > 0 && h.score <= 1, `score normalisé dans ]0,1] (${h.score})`);
  }
  for (let i = 1; i < r.hits.length; i++) {
    assert.ok(r.hits[i - 1].score >= r.hits[i].score, 'tri score décroissant');
  }
  // meilleur hit de chaque source = 1.0 (normalisation score/max)
  for (const s of ['sessions', 'notes', 'memory']) {
    const best = Math.max(...r.hits.filter((h) => h.source === s).map((h) => h.score));
    assert.equal(best, 1, `meilleur hit de la source ${s} = 1.0`);
  }
  assert.ok(r.hits.some((h) => h.source === 'notes' && h.id === noteNeo.id), 'note neo présente');
  assert.ok(r.hits.some((h) => h.source === 'memory' && h.id === 'neo/memory#0'), 'doc mémoire neo présent');
  const sessHits = r.hits.filter((h) => h.source === 'sessions');
  assert.ok(sessHits.length > 0, 'hits sessions présents');
  assert.ok(sessHits.every((h) => h.profile === 'neo'), 'sessions filtrées sur le profil neo');
  // « question » n\'existe que dans s1-e1 (les 60 entrées de s3 noient s1 dans le top-K de « memoire »)
  const rS1 = searchAll(db, 'question', { sources: ['sessions'], profile: 'neo' });
  assert.ok(rS1.hits.some((h) => h.sessionId === 's1' && h.seq === 1), 'entrée session s1 présente sur son mot unique');
  assert.equal(r.counts.sessions + r.counts.notes + r.counts.memory, r.hits.length, 'counts cohérents');
  assert.ok(r.modes.sessions && r.modes.notes && r.modes.memory, 'modes renseignés par source');
});

test('B6 searchAll — scoping strict par profil : aucune fuite cross-profils', (t) => {
  const { db, noteNeo, noteTrinity } = seedDb(t);
  const docs = memoryDocsFixture();
  // notes : neo ne voit que sa note
  const rNeo = searchAll(db, 'memoire', { sources: ['notes'], profile: 'neo' });
  assert.deepEqual(rNeo.hits.map((h) => h.id), [noteNeo.id]);
  const rTri = searchAll(db, 'memoire', { sources: ['notes'], profile: 'trinity' });
  assert.deepEqual(rTri.hits.map((h) => h.id), [noteTrinity.id]);
  // mot propre à trinity invisible pour neo (notes ET memory)
  const rLeak = searchAll(db, 'confidentiel', { sources: ['notes', 'memory'], profile: 'neo', memoryDocs: docs });
  assert.equal(rLeak.hits.length, 0, 'aucun hit neo sur un mot trinity');
  const rTri2 = searchAll(db, 'confidentiel', { sources: ['notes', 'memory'], profile: 'trinity', memoryDocs: docs });
  assert.ok(rTri2.hits.length >= 2, 'trinity trouve sa note ET son doc mémoire');
  assert.ok(rTri2.hits.every((h) => h.profile === 'trinity' || h.id.startsWith('trinity/') || h.id === noteTrinity.id));
  // sessions filtrées par profil
  const rSess = searchAll(db, 'bug', { sources: ['sessions'], profile: 'neo' });
  assert.equal(rSess.hits.length, 0, 'le bug est dans la session trinity, invisible pour neo');
  const rSessAll = searchAll(db, 'bug', { sources: ['sessions'] });
  assert.ok(rSessAll.hits.some((h) => h.sessionId === 's2'), 'sans profil (admin) la session trinity est visible');
  // memoryDocs d\'un autre profil filtrés même si fournis (défense en profondeur)
  const rFilter = searchAll(db, 'confidentiel', { sources: ['memory'], profile: 'neo', memoryDocs: docs });
  assert.equal(rFilter.hits.length, 0, 'memoryDocs trinity écartés pour profile=neo');
  // sans profil : sources notes/memory ignorées (fail-closed dans le core aussi)
  const rNoProf = searchAll(db, 'memoire', { sources: ['notes', 'memory'], memoryDocs: docs });
  assert.equal(rNoProf.hits.length, 0);
  assert.equal(rNoProf.modes.notes, 'skipped');
  assert.equal(rNoProf.modes.memory, 'skipped');
  // profil inconnu → résultats vides, pas d\'erreur (pas d\'oracle d\'énumération)
  const rUnknown = searchAll(db, 'memoire', { sources: ['notes', 'memory'], profile: 'inconnu', memoryDocs: docs });
  assert.equal(rUnknown.hits.length, 0);
});

test('B6 searchAll — filtre sources, limit (défaut 20, plafond 50), db absente', (t) => {
  const { db } = seedDb(t);
  const docs = memoryDocsFixture();
  // filtre sources
  const rSess = searchAll(db, 'memoire', { sources: ['sessions'], profile: 'neo', memoryDocs: docs });
  assert.ok(rSess.hits.length > 0 && rSess.hits.every((h) => h.source === 'sessions'), 'sources=sessions uniquement');
  // sources invalides ignorées par le core (la route, elle, renvoie 400)
  const rBogus = searchAll(db, 'memoire', { sources: ['sessions', 'bogus'], profile: 'neo' });
  assert.deepEqual(rBogus.sources, ['sessions']);
  // limit : 61 candidats « memoire » en sessions (s1-e1 + 60 × s3)
  assert.equal(searchAll(db, 'memoire', { sources: ['sessions'] }).hits.length, CROSS_SEARCH_DEFAULT_LIMIT, 'défaut 20');
  assert.equal(searchAll(db, 'memoire', { sources: ['sessions'], limit: 3 }).hits.length, 3);
  assert.equal(searchAll(db, 'memoire', { sources: ['sessions'], limit: 999 }).hits.length, CROSS_SEARCH_LIMIT_MAX, 'plafonné à 50');
  assert.equal(CROSS_SEARCH_LIMIT_MAX, 50);
  assert.equal(searchAll(db, 'memoire', { sources: ['sessions'], limit: 0 }).hits.length, CROSS_SEARCH_DEFAULT_LIMIT, 'limit 0 → défaut');
  // db absente : sessions/notes ignorées, memory seule fonctionne avec profil
  const rNoDb = searchAll(null, 'memoire', { sources: ['sessions', 'notes', 'memory'], profile: 'neo', memoryDocs: docs });
  assert.ok(rNoDb.hits.length > 0 && rNoDb.hits.every((h) => h.source === 'memory'), 'memory seule sans db');
  assert.equal(rNoDb.modes.sessions, 'skipped');
  assert.equal(rNoDb.modes.notes, 'skipped');
});

test('B6 searchAll — expansion FR (expand) : synonymes sur la passe « au moins un mot »', (t) => {
  const { db, noteNeo } = seedDb(t);
  // « plantage » n\'apparaît nulle part ; « bug » oui (session trinity s2, note neo)
  const rOff = searchAll(db, 'plantage', { sources: ['sessions', 'notes'], profile: 'neo', expand: false });
  assert.equal(rOff.hits.length, 0, 'sans expansion : aucun hit');
  const rOn = searchAll(db, 'plantage', { sources: ['sessions', 'notes'], profile: 'neo', expand: true });
  assert.ok(rOn.hits.length >= 1, 'avec expansion : le synonyme « bug » trouve la note neo');
  assert.ok(rOn.hits.some((h) => h.source === 'notes' && h.id === noteNeo.id));
  assert.equal(rOn.modes.notes, 'expanded', 'mode expanded reporté');
  assert.equal(rOn.expand, true);
  // sans profil, la session trinity (bug) est trouvée par expansion
  const rAll = searchAll(db, 'plantage', { sources: ['sessions'], expand: true });
  assert.ok(rAll.hits.some((h) => h.sessionId === 's2'), 'expansion trouve « bug » dans s2');
  assert.equal(rAll.modes.sessions, 'expanded');
  // expansion sur la source memory (BM25 JS)
  const rMem = searchAll(db, 'plantage', { sources: ['memory'], profile: 'neo', expand: true, memoryDocs: [
    { id: 'neo/memory#9', profile: 'neo', kind: 'memory', head: 'x', text: '§ x\nun bug connu' },
  ] });
  assert.ok(rMem.hits.length >= 1 && rMem.modes.memory === 'bm25-expanded', 'memory : expansion BM25');
});

test('B6 searchAll — repli LIKE (q < 3 car.) et requête trop courte', (t) => {
  const { db } = seedDb(t);
  const r = searchAll(db, 'vi', { sources: ['sessions'] });
  assert.equal(r.modes.sessions, 'like', 'repli LIKE sous FTS_MIN_Q');
  assert.ok(r.hits.length > 0, '« vi » trouve « vive »');
  assert.ok(r.hits.every((h) => h.score === 1), 'hits LIKE scorés à 1 (normalisés)');
  const rShort = searchAll(db, 'v', { sources: ['sessions'] });
  assert.equal(rShort.hits.length, 0, 'q < SEARCH_MIN_Q → 0 hit (le core est tolérant, la route renvoie 400)');
  assert.equal(SEARCH_MIN_Q, 2);
  assert.equal(FTS_MIN_Q, 3);
  // LIKE échappé : « %_ » n\'est pas un wildcard
  const rPct = searchAll(db, '%_', { sources: ['sessions'] });
  assert.equal(rPct.hits.length, 0, '« %_ » échappé → 0 hit');
});

test('B6 searchAll — requêtes hostiles FTS : aucune erreur SQL, aucun opérateur exposé', (t) => {
  const { db } = seedDb(t);
  assert.equal(ftsPhrase('a"b'), '"a""b"');
  for (const q of ['"', '""', '"""', 'a"b"c', '*', 'a*', 'col:x', '^abc', 'NEAR(a b)', 'NOT', 'OR', 'AND', 'a\\b', '100%', '_souligné', '…', 'memoire" OR "bug', '" * NEAR ( ) " :']) {
    assert.doesNotThrow(() => searchAll(db, q, { sources: CROSS_SOURCES, profile: 'neo', memoryDocs: memoryDocsFixture() }), `pas d'erreur pour ${JSON.stringify(q)}`);
  }
  // injection classique : si les opérateurs étaient interprétés, « "*" OR "1"="1 » matcherait tout
  const rInject = searchAll(db, '"*" OR "1"="1', { sources: ['sessions'] });
  assert.equal(rInject.hits.length, 0, 'aucun opérateur MATCH interprété (requête littérale → 0 hit)');
  // « memoire" OR "bug » : tokenisé en mots littéraux (or < 3 car. ignoré) — l\'entrée « réponse
  // banale » (ni memoire ni bug) ne doit PAS remonter
  const r = searchAll(db, 'memoire" OR "bug', { sources: ['sessions'] });
  assert.ok(!r.hits.some((h) => h.id === 's1#2'), 'recherche littérale : « réponse banale » exclue');
});

/* ==================== Partie 3 — handler de la feature (appel direct, mock ctx) ==================== */

function makeCtx(t, { db = null, homeDir = null, authed = true } = {}) {
  const auditCalls = [];
  const handlers = {};
  const dir = homeDir || tmpDir('skiron-b6-home-');
  if (!homeDir) t.after(() => cleanup(dir));
  const ctx = {
    app: { get(p, fn) { handlers[p] = fn; } },
    config: { homeDir: dir, dataDir: tmpDir('skiron-b6-data-') },
    store: { db },
    logger: {
      audit: (ip, action, target, status) => { auditCalls.push({ ip, action, target, status }); },
      error: () => {}, info: () => {}, warn: () => {},
    },
    auth: { authenticate: (req) => authed && req && req.headers && req.headers.authorization === `Bearer ${TOKEN}` },
  };
  t.after(() => cleanup(ctx.config.dataDir));
  register(ctx);
  const handler = handlers['/api/search'];
  assert.ok(handler, 'route /api/search enregistrée');
  const call = async (query, { auth = true } = {}) => {
    const res = {
      status: null, body: null,
      json(s, o) { this.status = s; this.body = o; },
    };
    const req = { headers: auth ? { authorization: `Bearer ${TOKEN}` } : {} };
    await handler({ req, res, params: {}, query, body: {}, ip: '127.0.0.1' });
    return res;
  };
  return { ctx, handler, call, auditCalls, homeDir: dir };
}

// Profils sur disque pour la source memory (profile.toml + memory/MEMORY.md).
function writeProfile(homeDir, name, memoryMd) {
  const dir = path.join(homeDir, 'profiles', name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.toml'), '# profil de test\n');
  if (memoryMd != null) fs.writeFileSync(path.join(dir, 'memory', 'MEMORY.md'), memoryMd);
}

test('B6 handler — auth requise (401) et validations 400', async (t) => {
  const { call } = makeCtx(t, { authed: false });
  const r401 = await call({ q: 'memoire' }, { auth: false });
  assert.equal(r401.status, 401, 'sans auth → 401');

  // ctx avec une vraie base pour les validations (sinon sessions → 503 avant validation métier)
  const dir = tmpDir('skiron-b6-val-');
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  store.insertSession({
    id: 's1', title: 't', kind: 'vibe', profile: 'neo', source: 'web', createdAt: 1, updatedAt: 1,
    entries: [{ id: 'e1', type: 'message', role: 'user', text: 'memoire vive', ts: 2 }],
  });
  const { call: call2 } = makeCtx(t, { db });
  assert.equal((await call2({})).status, 400, 'q absent → 400');
  assert.equal((await call2({ q: '' })).status, 400);
  assert.equal((await call2({ q: 'a' })).status, 400, 'q < 2 car. → 400');
  assert.equal((await call2({ q: 'x'.repeat(CROSS_QUERY_MAX + 1) })).status, 400, 'q trop long → 400');
  assert.equal((await call2({ q: 'memoire', sources: 'bogus' })).status, 400, 'source inconnue → 400');
  assert.equal((await call2({ q: 'memoire', sources: ',,' })).status, 400, 'sources vide → 400');
  assert.equal((await call2({ q: 'memoire', sources: 'notes' })).status, 400, 'notes sans profile → 400');
  assert.equal((await call2({ q: 'memoire', sources: 'memory' })).status, 400, 'memory sans profile → 400');
  assert.equal((await call2({ q: 'memoire', profile: '../evil' })).status, 400, 'profile invalide → 400');
  assert.equal((await call2({ q: 'memoire', profile: 'a'.repeat(65) })).status, 400);
  assert.equal((await call2({ q: 'memoire', sources: 'sessions', limit: 'abc' })).status, 400, 'limit non entier → 400');
  assert.equal((await call2({ q: 'memoire', sources: 'sessions', limit: '0' })).status, 400, 'limit 0 → 400');
  assert.equal((await call2({ q: 'memoire', sources: 'sessions', limit: '-3' })).status, 400);
  // sessions sans profil : OK (admin)
  const rOk = await call2({ q: 'memoire', sources: 'sessions' });
  assert.equal(rOk.status, 200, 'sessions sans profile accepté');
});

test('B6 handler — 200 forme de réponse, clamp limit à 50, audit sans la requête', async (t) => {
  const dir = tmpDir('skiron-b6-hdl-');
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  const now = 1_800_000_000_000;
  const entries = [];
  for (let i = 0; i < 60; i++) entries.push({ id: `e${i}`, type: 'message', role: 'user', text: `memoire entry ${i}`, ts: now + i });
  store.insertSession({ id: 'big', title: 'big', kind: 'vibe', profile: 'neo', source: 'web', createdAt: now, updatedAt: now, entries });

  const { call, auditCalls } = makeCtx(t, { db });
  const r = await call({ q: 'memoire', sources: 'sessions', limit: '999' });
  assert.equal(r.status, 200);
  assert.equal(r.body.hits.length, 50, 'limit=999 plafonné à 50 sur cette route');
  assert.equal(r.body.q, 'memoire');
  assert.deepEqual(r.body.sources, ['sessions']);
  assert.equal(r.body.profile, null);
  assert.equal(r.body.expand, false);
  const h0 = r.body.hits[0];
  assert.ok(h0.source === 'sessions' && h0.id && typeof h0.score === 'number' && typeof h0.snippet === 'string', 'hit {source,id,score,snippet}');
  // audit : longueur + sources + hits, JAMAIS la requête
  assert.equal(auditCalls.length, 1);
  const a = auditCalls[0];
  assert.equal(a.action, 'search');
  assert.match(a.target, /len:7/, 'longueur de q auditée');
  assert.match(a.target, /sources:sessions/);
  assert.match(a.status, /hits:50/);
  assert.ok(!JSON.stringify(auditCalls).includes('memoire'), 'la requête elle-même n\'apparaît jamais dans l\'audit');

  const r2 = await call({ q: 'memoire', sources: 'sessions', limit: '3', expand: '1' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.hits.length, 3);
  assert.equal(r2.body.expand, true);
});

test('B6 handler — 503 sans state.db pour sessions/notes, memory seule OK sans db', async (t) => {
  const homeDir = tmpDir('skiron-b6-home2-');
  t.after(() => cleanup(homeDir));
  writeProfile(homeDir, 'neo', '§ prefs\nutilise vim et aime la memoire vive\n');
  const { call } = makeCtx(t, { db: null, homeDir });
  const r503 = await call({ q: 'memoire', sources: 'sessions' });
  assert.equal(r503.status, 503, 'sessions sans db → 503');
  assert.equal((await call({ q: 'memoire', sources: 'notes', profile: 'neo' })).status, 503, 'notes sans db → 503');
  const rMem = await call({ q: 'memoire', sources: 'memory', profile: 'neo' });
  assert.equal(rMem.status, 200, 'memory seule fonctionne sans db');
  assert.ok(rMem.body.hits.length >= 1 && rMem.body.hits.every((h) => h.source === 'memory'));
});

test('B6 handler — source memory : documents du profil sur disque, scoping strict, profil inconnu vide', async (t) => {
  const homeDir = tmpDir('skiron-b6-home3-');
  t.after(() => cleanup(homeDir));
  writeProfile(homeDir, 'neo', '§ prefs\nutilise vim et aime la memoire vive\n\n§ workflow\ntoujours lancer les tests\n');
  writeProfile(homeDir, 'trinity', '§ secret\ndonnée confidentielle trinity\n');
  const { call } = makeCtx(t, { homeDir });

  const rNeo = await call({ q: 'memoire', sources: 'memory', profile: 'neo' });
  assert.equal(rNeo.status, 200);
  assert.ok(rNeo.body.hits.length >= 1, 'doc memory neo trouvé');
  assert.ok(rNeo.body.hits.every((h) => h.id.startsWith('neo/') && h.profile === 'neo'), 'uniquement des docs neo');
  assert.ok(rNeo.body.hits.every((h) => h.kind === 'memory'), 'kind renseigné');

  const rLeak = await call({ q: 'confidentiel', sources: 'memory', profile: 'neo' });
  assert.equal(rLeak.body.hits.length, 0, 'mot trinity invisible pour neo');
  const rTri = await call({ q: 'confidentiel', sources: 'memory', profile: 'trinity' });
  assert.ok(rTri.body.hits.length >= 1 && rTri.body.hits.every((h) => h.id.startsWith('trinity/')), 'trinity voit ses docs');

  const rUnknown = await call({ q: 'memoire', sources: 'memory', profile: 'inconnu' });
  assert.equal(rUnknown.status, 200, 'profil inconnu → 200 (pas de 404, pas d\'oracle d\'énumération)');
  assert.equal(rUnknown.body.hits.length, 0);
});

test('B6 handler — connexion dédiée READ-ONLY (preuve) et repli sans db', async (t) => {
  const dir = tmpDir('skiron-b6-ro-');
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  store.insertSession({ id: 's1', title: 't', kind: 'vibe', createdAt: 1, updatedAt: 1, entries: [] });
  const { ctx } = makeCtx(t, { db });

  const ro = await __test.readOnlyDb(ctx);
  assert.ok(ro, 'handle obtenu');
  assert.equal(ro.readOnly, true, 'connexion dédiée read-only');
  assert.notEqual(ro, db, 'connexion DÉDIÉE (pas le handle partagé)');
  assert.equal(Number(ro.prepare('SELECT COUNT(*) AS c FROM sessions').get().c), 1, 'lit les données commitées');
  assert.throws(
    () => ro.prepare("INSERT INTO sessions (id, created_at, updated_at) VALUES ('x', 1, 1)").run(),
    /readonly|read-only/i,
    'toute écriture est refusée par la connexion read-only'
  );
  // même handle mis en cache pour le même chemin
  assert.equal(await __test.readOnlyDb(ctx), ro, 'cache par chemin');
  // repli : sans handle partagé → null
  const { ctx: ctx2 } = makeCtx(t, { db: null });
  assert.equal(await __test.readOnlyDb(ctx2), null);
});

test('B6 handler — readProfileMemoryDocs : entrées « § », plafond, profil inconnu', (t) => {
  const homeDir = tmpDir('skiron-b6-home4-');
  t.after(() => cleanup(homeDir));
  writeProfile(homeDir, 'neo', '§ prefs\nutilise vim\n\n§ workflow\nlance les tests\n');
  const { ctx } = makeCtx(t, { homeDir });
  const docs = __test.readProfileMemoryDocs(ctx, 'neo');
  assert.equal(docs.length, 2, 'une entrée par bloc « § »');
  assert.deepEqual(docs.map((d) => d.id), ['neo/memory#0', 'neo/memory#1']);
  assert.equal(docs[0].kind, 'memory');
  assert.equal(docs[0].head, 'prefs');
  assert.match(docs[0].text, /utilise vim/);
  assert.deepEqual(__test.readProfileMemoryDocs(ctx, 'inconnu'), [], 'profil inconnu → []');
  assert.throws(() => __test.readProfileMemoryDocs(ctx, '../evil'), /invalide/, 'nom invalide → 400 propagé');
});

/* ==================== Partie 4 — intégration (vrai serveur spawné) ==================== */

function makeEnv(base, extra = {}) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_PAIRING: '0',
    ...extra,
  };
}

function writeFakeVibe(base) {
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "ok" }) + "\\n");\n',
    { mode: 0o755 }
  );
  return p;
}

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), VIBECODEWEB_VIBE_BIN: writeFakeVibe(base), VIBECODEWEB_VIBE_MODE: 'headless', ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = fs.createWriteStream(path.join(base, 'server.log'));
  srv.stdout.on('data', (d) => log.write(d));
  srv.stderr.on('data', (d) => log.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ') — voir server.log');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return srv;
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > 10000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('B6 intégration — GET /api/search sur le vrai serveur (base pré-seedée, profils disque)', async (t) => {
  const base = tmpDir('skiron-b6-int-');
  t.after(() => cleanup(base));
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });

  // Pré-seed de state.db AVANT le boot (le serveur rouvre la même base, migrations idempotentes).
  const dataDir = path.join(base, 'data');
  const db = openStateDb(dataDir);
  const store = createStore(dataDir, { db });
  const now = 1_800_000_000_000;
  store.insertSession({
    id: 's1', title: 'session neo', kind: 'vibe', profile: 'neo', source: 'web',
    createdAt: now + 1, updatedAt: now + 1,
    entries: [{ id: 's1-e1', type: 'message', role: 'user', text: 'question sur la Mémoire vive', ts: now + 10 }],
  });
  store.insertSession({
    id: 's2', title: 'session trinity', kind: 'vibe', profile: 'trinity', source: 'web',
    createdAt: now + 2, updatedAt: now + 2,
    entries: [{ id: 's2-e1', type: 'message', role: 'user', text: 'un bug dans le moteur trinity', ts: now + 20 }],
  });
  const bigEntries = [];
  for (let i = 0; i < 60; i++) bigEntries.push({ id: `s3-e${i}`, type: 'message', role: 'user', text: `memoire entry ${i}`, ts: now + 30 + i });
  store.insertSession({ id: 's3', title: 'grosse session', kind: 'vibe', profile: 'neo', source: 'web', createdAt: now + 3, updatedAt: now + 3, entries: bigEntries });
  const noteNeo = addNote(db, { profile: 'neo', title: 'Note neo', body: 'corps avec memoire et bug' });
  addNote(db, { profile: 'trinity', title: 'Note trinity', body: 'contenu confidentiel trinity memoire' });
  db.close();

  // Profils sur disque (source memory).
  const homeDir = path.join(base, 'home');
  writeProfile(homeDir, 'neo', '§ prefs\nutilise vim et aime la memoire vive\n');
  writeProfile(homeDir, 'trinity', '§ secret\ndonnée confidentielle trinity\n');

  let srv = null;
  let port = 0;
  for (let attempt = 0; attempt < 6 && !srv; attempt++) {
    port = 19500 + Math.floor(Math.random() * 400);
    try {
      srv = await bootServer(base, port);
    } catch {
      srv = null;
    }
  }
  assert.ok(srv, 'serveur démarré');
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const BASE = `http://127.0.0.1:${port}`;
  const api = async (p, { auth = true } = {}) => {
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${TOKEN}`;
    const r = await fetch(BASE + p, { headers });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };

  await t.test('agrégation 3 sources avec profil, forme {source,id,score,snippet}', async () => {
    const r = await api('/api/search?q=memoire&sources=sessions,notes,memory&profile=neo');
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const sources = new Set(r.json.hits.map((h) => h.source));
    assert.ok(sources.has('sessions') && sources.has('notes') && sources.has('memory'), `3 sources (${[...sources]})`);
    for (const h of r.json.hits) {
      assert.ok(h.source && h.id && typeof h.score === 'number' && typeof h.snippet === 'string');
      assert.ok(h.score > 0 && h.score <= 1);
    }
    assert.ok(r.json.hits.some((h) => h.source === 'notes' && h.id === noteNeo.id));
    assert.ok(r.json.hits.some((h) => h.source === 'memory' && h.id.startsWith('neo/')));
    assert.ok(!r.text.includes('confidentiel'), 'aucune donnée trinity dans la réponse neo');
  });

  await t.test('auth requise, validations 400', async () => {
    assert.equal((await api('/api/search?q=memoire', { auth: false })).status, 401);
    assert.equal((await api('/api/search?q=')).status, 400);
    assert.equal((await api('/api/search?q=a')).status, 400);
    assert.equal((await api('/api/search?q=memoire&sources=notes')).status, 400, 'notes sans profile → 400');
    assert.equal((await api('/api/search?q=memoire&sources=bogus')).status, 400);
    assert.equal((await api(`/api/search?q=memoire&profile=${encodeURIComponent('../evil')}`)).status, 400);
    assert.equal((await api('/api/search?q=memoire&sources=sessions&limit=abc')).status, 400);
  });

  await t.test('scoping cross-profils de bout en bout', async () => {
    const rNeo = await api('/api/search?q=confidentiel&sources=notes,memory&profile=neo');
    assert.equal(rNeo.status, 200);
    assert.equal(rNeo.json.hits.length, 0, 'neo ne voit rien sur un mot trinity');
    const rTri = await api('/api/search?q=confidentiel&sources=notes,memory&profile=trinity');
    assert.ok(rTri.json.hits.length >= 2, 'trinity trouve sa note et son doc mémoire');
    assert.ok(!rTri.text.includes('vim'), 'réponse trinity sans données neo');
    const rUnknown = await api('/api/search?q=memoire&sources=notes,memory&profile=inconnu');
    assert.equal(rUnknown.status, 200);
    assert.equal(rUnknown.json.hits.length, 0, 'profil inconnu → vide, pas de 404');
  });

  await t.test('expansion FR expand=1', async () => {
    const off = await api('/api/search?q=plantage&sources=sessions,notes&profile=neo');
    assert.equal(off.json.hits.length, 0, 'sans expansion : « plantage » absent des données neo');
    const on = await api('/api/search?q=plantage&sources=sessions,notes&profile=neo&expand=1');
    assert.equal(on.status, 200);
    assert.ok(on.json.hits.length >= 1, 'avec expansion : synonyme « bug » trouvé');
    assert.ok(on.json.hits.some((h) => h.id === noteNeo.id), 'la note neo (bug) remontée');
    assert.equal(on.json.modes.notes, 'expanded');
  });

  await t.test('limit plafonné à 50 sur cette route', async () => {
    const r = await api('/api/search?q=memoire&sources=sessions&limit=999');
    assert.equal(r.status, 200);
    assert.equal(r.json.hits.length, 50, 'limit=999 → 50 (61 candidats)');
    const r3 = await api('/api/search?q=memoire&sources=sessions&limit=3');
    assert.equal(r3.json.hits.length, 3);
  });

  await t.test('audit.log : jamais la requête, uniquement longueurs', async () => {
    const marker = 'qmarkb6z';
    const r = await api(`/api/search?q=${marker}&sources=sessions`);
    assert.equal(r.status, 200);
    const auditFile = path.join(dataDir, 'audit.log');
    const log = fs.readFileSync(auditFile, 'utf8');
    assert.ok(log.includes('"search"'), 'appels search audités');
    assert.ok(!log.includes(marker), 'la requête marqueur n\'apparaît JAMAIS dans audit.log');
    assert.ok(!log.includes('memoire'), 'ni aucune autre requête de ce test');
    assert.ok(!log.includes('plantage'), 'ni la requête d\'expansion');
    assert.match(log, /len:\d+/, 'longueurs auditées');
  });
});
