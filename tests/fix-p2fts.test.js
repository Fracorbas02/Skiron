// P2.8 — recherche plein texte FTS5 (trigram remove_diacritics) dans data/state.db :
// searchSessions(handleDb, q, { limit=20, max=100, profile, gateway, since, sessionIds }) :
// - MATCH en phrase exacte échappée (ftsPhrase : AUCUNE syntaxe MATCH exposée à l'utilisateur),
//   tri bm25(entries_fts) puis ts DESC, snippet(entries_fts, 0, '…', '…', '…', 12) pour le
//   highlight, jointure sessions pour les métadonnées (title/profile/gateway/source/ts) ;
// - repli LIKE %q% (échappé, ESCAPE '\') si q < 3 car. (minimum d'un trigram) ;
// - filtres optionnels profile/gateway/since, scoping sessionIds (ensemble vide = fail-closed) ;
// - la façade legacy (tableau de sessions) est inchangée (searchSessionsInMemory).
// Tests purs, sans serveur, sans port : répertoires temporaires + store en mode db uniquement
// (seed via createStore(dataDir, { db })). Aucun vrai run vibe, pas de données réelles.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p2fts.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openStateDb } from '../src/core/db.js';
import { createStore } from '../src/core/store.js';
import { searchSessions, ftsPhrase, foldText, snippetAround } from '../src/core/search.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p2fts-'));
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// Fixture : 10 sessions × 2 entrées (profils/gateways variés, accents) + 1 session « spéciaux ».
// Seed via le store (vrai chemin d'écriture → triggers FTS5 à jour).
function seedStore(t) {
  const dir = tmpDir();
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  const now = 1_800_000_000_000;
  for (let i = 1; i <= 10; i++) {
    const profile = i % 2 === 0 ? 'neo' : 'trinity';
    const gateway = i % 3 === 0 ? `telegram:-100${i}` : null;
    store.insertSession({
      id: 's' + i,
      title: 'session ' + i,
      kind: 'vibe',
      profile,
      gateway,
      source: gateway ? 'gateway' : 'web',
      createdAt: now + i,
      updatedAt: now + i,
      entries: [
        { id: 's' + i + '-e1', type: 'message', role: 'user', text: `question ${i} sur la Mémoire vive`, ts: now + i * 10 },
        { id: 's' + i + '-e2', type: 'message', role: 'assistant', text: `réponse ${i} banale`, ts: now + i * 10 + 1 },
      ],
    });
  }
  store.insertSession({
    id: 's-special', title: 'caractères spéciaux', kind: 'vibe', profile: 'neo',
    createdAt: now + 100, updatedAt: now + 100,
    entries: [
      { id: 'sp-1', type: 'message', role: 'user', text: 'voici " * NEAR ( ) " : et NEAR( et a"b', ts: now + 100 },
      { id: 'sp-2', type: 'message', role: 'user', text: 'taux 100% et _souligné', ts: now + 101 },
    ],
  });
  return { dir, db, store, now };
}

test('P2.8 FTS5 — « memoire » trouve « Mémoire » (trigram remove_diacritics), snippet contient le match, métadonnées jointes', (t) => {
  const { db } = seedStore(t);
  const r = searchSessions(db, 'memoire');
  assert.equal(r.q, 'memoire');
  assert.equal(r.totalSessions, 11);
  assert.equal(r.hits.length, 10); // une entrée par session (s-special ne contient pas « memoire »)
  const h = r.hits.find((x) => x.sessionId === 's1');
  assert.ok(h, 'hit s1 présent');
  assert.equal(h.title, 'session 1');
  assert.equal(h.profile, 'trinity');
  assert.equal(h.kind, 'vibe');
  assert.equal(h.ts, 1_800_000_000_000 + 10);
  assert.ok(Number.isInteger(h.seq) && h.seq >= 1, 'seq présent (pour relire entries.text)');
  assert.match(h.snippet, /Mémoire/, 'le snippet FTS contient le match (forme originale du document)');
  assert.match(h.snippet, /…/, 'snippet() avec marqueurs …');
  // aucune entrée « banale » ne remonte pour « memoire »
  assert.ok(!r.hits.some((x) => x.sessionId === 's-special'));
});

test('P2.8 FTS5 — tri bm25(entries_fts) avant ts DESC (doc dense d\'abord, même avec un ts plus ancien)', (t) => {
  const dir = tmpDir();
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  const store = createStore(dir, { db });
  store.insertSession({
    id: 'dense', title: 'dense', kind: 'vibe', createdAt: 1, updatedAt: 1,
    entries: [{ id: 'd1', type: 'message', role: 'assistant', text: 'mot mot mot mot mot mot mot mot mot mot', ts: 100 }],
  });
  store.insertSession({
    id: 'rare', title: 'rare', kind: 'vibe', createdAt: 2, updatedAt: 2,
    entries: [{ id: 'r1', type: 'message', role: 'assistant', text: 'mot', ts: 999_999 }],
  });
  const r = searchSessions(db, 'mot');
  assert.equal(r.hits.length, 2);
  assert.equal(r.hits[0].sessionId, 'dense', 'bm25 classe le document dense premier (ts 100 < 999 999)');
  assert.equal(r.hits[1].sessionId, 'rare');
});

test('P2.8 — repli LIKE %q% si q < 3 car. (aucun trigram indexable), échappé (\\ % _)', (t) => {
  const { db } = seedStore(t);
  // preuve : en FTS5 pur, une requête de 2 car. ne matche JAMAIS (pas de trigram)
  const nFts = Number(db.prepare('SELECT COUNT(*) AS c FROM entries_fts WHERE entries_fts MATCH ?').get('"vi"').c) || 0;
  assert.equal(nFts, 0, '« vi » ne matche rien en FTS5 (trigram)');
  // … mais le repli LIKE le trouve (« vive » dans « Mémoire vive »)
  const r = searchSessions(db, 'vi');
  assert.equal(r.hits.length, 10, 'repli LIKE : « vi » trouve « vive » dans les 10 sessions');
  assert.ok(r.hits.every((h) => h.sessionId.startsWith('s') && h.sessionId !== 's-special'));
  assert.match(r.hits[0].snippet, /vive/i, 'snippet du repli LIKE autour du match');
  // échappement LIKE : « %_ » (2 car.) ne doit PAS agir comme wildcard
  const rPct = searchSessions(db, '%_');
  assert.equal(rPct.hits.length, 0, '« %_ » échappé → 0 hit (pas un wildcard SQL)');
  const rUs = searchSessions(db, '_s');
  assert.equal(rUs.hits.length, 1, '« _s » échappé → hit littéral sur « _souligné »');
  assert.equal(rUs.hits[0].sessionId, 's-special');
  // q < 2 car. → 0 hit (SEARCH_MIN_Q, inchangé)
  assert.equal(searchSessions(db, 'v').hits.length, 0);
});

test('P2.8 — caractères spéciaux FTS5 (" * NEAR ( ) " :) : pas d\'erreur SQL, recherche littérale', (t) => {
  const { db } = seedStore(t);
  // ftsPhrase : phrase entre guillemets, " internes doublées — aucun opérateur MATCH exposé
  assert.equal(ftsPhrase('a"b'), '"a""b"');
  assert.equal(ftsPhrase('" * NEAR ( ) " :'), '""" * NEAR ( ) "" :"');
  const sp = '" * NEAR ( ) " :';
  const r = searchSessions(db, sp);
  assert.equal(r.hits.length, 1, 'requête littérale retrouvée (phrase exacte)');
  assert.equal(r.hits[0].sessionId, 's-special');
  assert.match(r.hits[0].snippet, /\*/, 'le snippet contient le début du match littéral (« " * » — jamais interprété comme préfixe)');
  // « NEAR( » seul : interprété comme opérateur s'il était cru → ici phrase littérale, 1 hit
  const r2 = searchSessions(db, 'NEAR(');
  assert.equal(r2.hits.length, 1);
  assert.equal(r2.hits[0].sessionId, 's-special');
  // rafale de requêtes hostiles : AUCUNE ne doit lever d'erreur SQL
  for (const q of ['"', '""', '"""', 'a"b"c', '*', 'a*', 'col:x', '^abc', 'NEAR(a b)', 'NOT', 'OR', 'AND', 'a\\b', '100%', '_souligné', '…']) {
    assert.doesNotThrow(() => searchSessions(db, q), `pas d'erreur SQL pour ${JSON.stringify(q)}`);
  }
});

test('P2.8 — filtres profile / gateway / since, limit (défaut 20) borné par max (100), scoping sessionIds', (t) => {
  const { db, now } = seedStore(t);
  // filtre profile
  const rNeo = searchSessions(db, 'memoire', { profile: 'neo' });
  assert.equal(rNeo.hits.length, 5); // s2, s4, s6, s8, s10 (s-special n'a pas « memoire »)
  assert.ok(rNeo.hits.every((h) => h.profile === 'neo'));
  // filtre gateway
  const rGw = searchSessions(db, 'memoire', { gateway: 'telegram:-1006' });
  assert.equal(rGw.hits.length, 1);
  assert.equal(rGw.hits[0].sessionId, 's6');
  assert.equal(rGw.hits[0].gateway, 'telegram:-1006');
  // filtre since (epoch ms) : ts = now + i*10 → since now+55 → i >= 6 → 5 hits
  const rSince = searchSessions(db, 'memoire', { since: now + 55 });
  assert.equal(rSince.hits.length, 5);
  assert.ok(rSince.hits.every((h) => h.ts >= now + 55));
  // limit : défaut 20, max 100
  assert.equal(searchSessions(db, 'question').hits.length, 10); // 10 entrées « question … »
  assert.equal(searchSessions(db, 'question', { limit: 3 }).hits.length, 3);
  assert.equal(searchSessions(db, 'question', { limit: 9999, max: 100 }).hits.length, 10, 'limit borné à max=100 (10 dispo)');
  assert.equal(searchSessions(db, 'question', { limit: 9999, max: 4 }).hits.length, 4, 'max explicite respecté');
  // scoping sessionIds (Set) — fail-closed si vide
  const rScope = searchSessions(db, 'memoire', { sessionIds: new Set(['s1', 's3']) });
  assert.equal(rScope.hits.length, 2);
  assert.ok(rScope.hits.every((h) => h.sessionId === 's1' || h.sessionId === 's3'));
  assert.equal(searchSessions(db, 'memoire', { sessionIds: new Set() }).hits.length, 0, 'périmètre vide = aucun hit');
  // combinaison de filtres
  const rCombo = searchSessions(db, 'memoire', { profile: 'neo', gateway: 'telegram:-1006', since: now });
  assert.equal(rCombo.hits.length, 1);
  assert.equal(rCombo.hits[0].sessionId, 's6');
});

test('P2.8 perf — recherche FTS5 < 50 ms sur 100 000 entrées (seed en masse via tx)', (t) => {
  const dir = tmpDir();
  t.after(() => cleanup(dir));
  const db = openStateDb(dir);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  db.prepare('INSERT INTO sessions (id, created_at, updated_at, title, kind) VALUES (?,?,?,?,?)').run('big', 1, 1, 'big', 'vibe');
  db.tx((tx) => { // UNE transaction pour les 100 000 entrées (seed en masse)
    const ins = tx.prepare('INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)');
    for (let i = 1; i <= 100_000; i++) {
      const text = i % 1000 === 0 ? `entrée ${i} avec Mémoire spéciale` : `entrée ${i} banale lorem ipsum`;
      ins.run('big', i, 'e' + i, null, 'user', 'message', text, 1000 + i, JSON.stringify({ id: 'e' + i, text }));
    }
  });
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM entries').get().c), 100_000);
  const t0 = Date.now();
  const r = searchSessions(db, 'memoire', { limit: 20 });
  const ms = Date.now() - t0;
  assert.equal(r.hits.length, 20); // 100 entrées matchent, limit 20
  assert.ok(r.hits.every((h) => h.sessionId === 'big'));
  assert.match(r.hits[0].snippet, /Mémoire/);
  assert.ok(ms < 50, `recherche FTS5 sur 100 000 entrées en ${ms} ms (< 50 ms)`);
  // le repli LIKE reste utilisable sur la grosse base (2 car.)
  const t1 = Date.now();
  const r2 = searchSessions(db, 'ip');
  const ms2 = Date.now() - t1;
  assert.equal(r2.hits.length, 20);
  assert.ok(ms2 < 50, `repli LIKE sur 100 000 entrées en ${ms2} ms (< 50 ms)`);
});

test('P2.8 — façade : store (listSessions/getSession) → balayage mémoire ; tableau legacy inchangé ; helpers', (t) => {
  const { db, store } = seedStore(t);
  // store (pas de .prepare) → dispatch balayage en mémoire sur getSession
  const rStore = searchSessions(store, 'banale');
  assert.equal(rStore.hits.length, 10);
  assert.equal(rStore.hits[0].sessionId.startsWith('s'), true);
  assert.match(rStore.hits[0].snippet, /banale/);
  // tableau de sessions (signature legacy) — inchangé
  const rArr = searchSessions([{ id: 's', title: 't', kind: 'vibe', entries: [{ text: 'bonjour le monde' }] }], 'monde');
  assert.equal(rArr.hits.length, 1);
  assert.equal(rArr.hits[0].sessionId, 's');
  assert.equal(rArr.hits[0].title, 't');
  assert.equal(searchSessions([], 'x').hits.length, 0); // q < 2 car.
  assert.equal(searchSessions(null, 'monde').hits.length, 0); // source inconnue → vide, jamais de throw
  // helpers
  assert.equal(foldText('Mémoire accentuée'), 'memoire accentuee');
  assert.ok(snippetAround('réponse avec Mémoire accentuée ici', 'memoire').includes('Mémoire'));
  assert.equal(snippetAround('', 'x'), '');
  // le handle db reste la voie FTS (a .prepare)
  assert.equal(searchSessions(db, 'banale').hits.length, 10);
});
