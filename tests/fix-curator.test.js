// tests/fix-curator.test.js — curator de la mémoire (tâche de fond lancée tous les N runs) :
//   - prompt aligné sur les règles du bloc mémoire (consolider, contenu long → note, jamais la
//     persona, rien à changer → rien), sans jargon interne ;
//   - settings.v9.memory.nudgeInterval = 0 → curation automatique désactivée ;
//   - notification « tâche de fond » (SSE 'background-task') sur la conversation déclenchante, au
//     lancement puis à la fin (avec le résumé du curator) ;
//   - session dédiée titrée « Curation mémoire · <profil> » (ancien titre renommé), session vibe
//     neuve à chaque curation.
// Node stdlib ; contexte simulé (aucun vrai run vibe).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStateDb } from '../src/core/db.js';
import * as memoryMod from '../src/features/memory.js';
import { sanitizeV9 } from '../src/core/runopts.js';

const { CURATOR_PROMPT, curatorTitle } = memoryMod;
const waitFor = async (cond, ms = 5000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (cond()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

function mockCtx(t, { settings = {}, sessions = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-curator-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-curator-data-'));
  fs.mkdirSync(path.join(home, 'profiles'), { recursive: true });
  const db = openStateDb(data);
  t.after(() => {
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  });
  const hooks = [];
  const started = [];
  const broadcasts = [];
  const ctx = {
    app: { get() {}, post() {}, put() {}, patch() {}, delete() {} },
    config: { homeDir: home, dataDir: data, allowedDirs: [home], defaultModel: 'm', defaultApproval: 'smart-approve' },
    store: {
      db,
      getSettings: () => settings,
      listSessions: () => sessions.slice(),
      getSession: (id) => sessions.find((s) => s.id === id) || null,
      insertSession: (s) => { sessions.push(s); },
      saveSession: () => {},
    },
    sse: { broadcast: (sid, ev, payload) => broadcasts.push({ sid, ev, payload }) },
    logger: { info() {}, warn() {}, error() {}, audit() {} },
    vibe: {
      onRunFinished: (h) => hooks.push(h),
      hasActiveRun: () => false,
      startRun: async (s, text, opts) => { started.push({ s: { ...s }, ref: s, text, opts }); return 'run-' + started.length; },
      stopSession: () => false,
    },
    auth: { authenticate: () => true },
  };
  memoryMod.register(ctx);
  return { ctx, hooks, started, broadcasts, sessions };
}

test('prompt du curator — règles alignées, notes, jamais la persona, sans jargon interne', () => {
  const p = CURATOR_PROMPT('neo');
  assert.match(p, /Curation de la mémoire du profil « neo »/);
  assert.match(p, /tâche de fond/i);
  assert.match(p, /vcw_notes_add/);
  assert.match(p, /consolide plutôt qu'empiler/);
  assert.match(p, /Ne touche ni à la persona/);
  assert.match(p, /rien d'utile à changer, ne change rien/);
  assert.doesNotMatch(p, /\bP\d\.\d|DANS LE MÊME|entrée datée|réécris SOUL/i);
});

test('nudgeInterval = 0 → curation automatique désactivée (et conservé par sanitizeV9)', async (t) => {
  assert.equal(sanitizeV9({ memory: { nudgeInterval: 0 } }).memory.nudgeInterval, 0);
  const { hooks, started } = mockCtx(t, { settings: { v9: { memory: { nudgeInterval: 0 } } } });
  for (let i = 0; i < 25; i++) hooks[0]({ id: 's-' + i, profile: 'neo' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(started.length, 0, 'aucun curator lancé');
});

test('notification « tâche de fond » sur la conversation déclenchante : lancement puis fin avec résumé', async (t) => {
  const old = { id: 'cur-old', curator: 'neo', profile: 'neo', title: 'Curator neo', vibeSessionId: 'old-vibe', kind: 'vibe', entries: [] };
  const { hooks, started, broadcasts } = mockCtx(t, { settings: { v9: { memory: { nudgeInterval: 1 } } }, sessions: [old] });
  hooks[0]({ id: 'conv-1', profile: 'neo' });
  assert.ok(await waitFor(() => started.length === 1), 'curator lancé');
  const cur = started[0];
  assert.equal(cur.s.id, 'cur-old', 'session dédiée réutilisée');
  assert.equal(cur.s.title, curatorTitle('neo'), 'ancien titre « Curator neo » renommé');
  assert.equal(cur.s.title, 'Curation mémoire · neo');
  assert.equal(cur.s.vibeSessionId, null, 'session vibe neuve à chaque curation');
  const run = broadcasts.find((b) => b.ev === 'background-task' && b.payload.state === 'running');
  assert.ok(run, 'notification de lancement');
  assert.equal(run.sid, 'conv-1', 'sur la conversation qui a déclenché la curation');
  assert.deepEqual([run.payload.kind, run.payload.profile, run.payload.sessionId], ['memory-curator', 'neo', 'cur-old']);

  // fin du run curator (hook de fin, avec l'état) → notification de fin + résumé
  cur.ref.entries = [{ type: 'assistant', text: 'Ajouté : préférence réponses courtes.\nDéplacé en note : rapport PQC.' }];
  for (const h of hooks) h(cur.ref, 'done');
  const done = broadcasts.find((b) => b.ev === 'background-task' && b.payload.state === 'done');
  assert.ok(done, 'notification de fin');
  assert.equal(done.sid, 'conv-1');
  assert.match(done.payload.summary, /préférence réponses courtes\. Déplacé en note/);
  // une 2e fin (curation manuelle ensuite) ne renotifie pas
  for (const h of hooks) h(cur.ref, 'done');
  assert.equal(broadcasts.filter((b) => b.payload && b.payload.state === 'done').length, 1);
});
