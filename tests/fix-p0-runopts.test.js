// tests/fix-p0-runopts.test.js — P0-4 (audit fonctionnement 2026-12-17) : sanitizeV9 fail-open sur
// platformToolsets. AVANT : une source dont TOUS les globs étaient invalides était supprimée
// silencieusement par sanitizeV9 → resolveRunOptions ne voyait aucun toolset → toolGlobs=[] →
// aucun --enabled-tools → TOUS les outils actifs (contrôle de sécurité silencieusement absent).
// APRÈS (option A validée par l'orchestrateur) : sanitizeV9 conserve l'entrée (tableau brut
// plafonné) → resolveRunOptions déclenche son fail-closed EXISTANT (NATIVE_READONLY_TOOLS +
// toolsetFailClosed + log). resolveRunOptions n'a PAS été modifié.
// Note : le contrat mentionnait « toolGlobs=[] » en sortie de fail-closed ; le fail-closed existant
// émet en réalité NATIVE_READONLY_TOOLS (liste RESTRICTIVE) — c'est cette propriété qui est assertée
// ici, car toolGlobs=[] serait précisément le fail-open que P0-4 corrige.
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/fix-p0-runopts.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sanitizeV9,
  resolveRunOptions,
  resolveSessionRunOptions,
  NATIVE_READONLY_TOOLS,
  V9_GLOBS_MAX_PER_SOURCE,
} from '../src/core/runopts.js';
import { createStore } from '../src/core/store.js';

test('P0-4 — source dont tous les globs sont invalides : entrée conservée par sanitizeV9 → fail-closed au resolve (plus de fail-open)', () => {
  // 1. sanitizeV9 : l'entrée est CONSERVÉE (tableau brut plafonné), plus supprimée silencieusement.
  //    (Régression : avant P0-4, s.platformToolsets valait {} → le assert suivant échouait.)
  const s = sanitizeV9({ platformToolsets: { telegram: ['*', 'vcw_*', 'bad glob', 42] } });
  assert.deepEqual(
    s.platformToolsets,
    { telegram: ['*', 'vcw_*', 'bad glob', 42] },
    'P0-4 : entrée conservée (brut plafonné) au lieu d\'être supprimée'
  );
  // 2. resolveRunOptions sur le résultat sanitisée → le fail-closed existant est déclenché
  const warns = [];
  const r = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: s },
    config: {},
    soul: '',
    logger: { warn: (m) => warns.push(String(m)) },
  });
  assert.equal(r.toolsetFailClosed, true, 'toolsetFailClosed levé (fail-closed, pas fail-open)');
  assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS], '--enabled-tools restrictif read-only émis (jamais [] = fail-open)');
  assert.ok(r.toolGlobs.length > 0, 'un --enabled-tools restrictif est bien émis');
  assert.equal(warns.length, 1, 'incident fail-closed loggué via le logger injecté');
  assert.ok(/fail-closed/.test(warns[0]) && warns[0].includes('telegram'), 'le log nomme la source');
  // 3. aucun glob invalide/dangereux ne fuite dans --enabled-tools (resolve re-filtre)
  for (const bad of ['*', 'vcw_*', 'bad glob']) {
    assert.ok(!r.toolGlobs.includes(bad), bad + ' jamais émis tel quel');
  }
});

test('P0-4 — cas mixte inchangé : globs valides conservés, invalides retirés de la persistance, PAS de fail-closed', () => {
  const s = sanitizeV9({ platformToolsets: { telegram: ['fs_*', '*vcw_*', 'bad glob'] } });
  assert.deepEqual(s.platformToolsets, { telegram: ['fs_*'] }, 'mixte : seul le glob valide persiste (inchangé)');
  const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: s }, config: {}, soul: '' });
  assert.equal(r.toolsetFailClosed, false, 'un glob valide restant → pas de fail-closed');
  assert.deepEqual(r.toolGlobs, ['fs_*', ...NATIVE_READONLY_TOOLS]);
});

test('P0-4 — [] explicite toujours supprimé par sanitizeV9 ; resolve sur [] lu tel quel inchangé (pas de fail-closed)', () => {
  const s = sanitizeV9({ platformToolsets: { telegram: [] } });
  assert.deepEqual(s, {}, '[] explicite → clé supprimée (comportement inchangé)');
  // resolveRunOptions n'a pas été modifié : un [] présent tel quel (édition manuelle) ne fail-close pas
  const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: [] } } }, config: {}, soul: '' });
  assert.equal(r.toolsetFailClosed, false);
  assert.deepEqual(r.toolGlobs, []);
});

test('P0-4 — plafond anti-abus : tableau brut tout-invalide plafonné à V9_GLOBS_MAX_PER_SOURCE, fail-closed préservé', () => {
  const raw = Array.from({ length: 100 }, (_, i) => `bad glob ${i}`);
  const s = sanitizeV9({ platformToolsets: { telegram: raw } });
  assert.equal(s.platformToolsets.telegram.length, V9_GLOBS_MAX_PER_SOURCE, 'tableau brut plafonné');
  const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: s }, config: {}, soul: '' });
  assert.equal(r.toolsetFailClosed, true);
  assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS]);
});

test('P0-4 — idempotence : sanitizeV9(sanitizeV9(x)) === sanitizeV9(x) (re-sanitize à la lecture GET)', () => {
  const x = { platformToolsets: { telegram: ['*', 'vcw_*'], discord: ['read_file', 'bad glob'], slack: [] } };
  const once = sanitizeV9(x);
  assert.deepEqual(sanitizeV9(once), once, 'sanitizeV9 idempotent sur sa propre sortie');
});

test('P0-4 — bout en bout via store.saveSettings (chemin API) : l\'entrée survit à la persistance et fail-close au run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p0-runopts-'));
  try {
    const store = createStore(dir);
    store.saveSettings({ v9: { platformToolsets: { telegram: ['*', 'vcw_*'] } } });
    // rechargement « au boot » (nouveau store) : l'entrée est toujours là — le chemin API est
    // désormais aligné sur le chemin « settings.json édité à la main » (chargé sans sanitize)
    const store2 = createStore(dir);
    assert.deepEqual(store2.getSettings().v9.platformToolsets, { telegram: ['*', 'vcw_*'] }, 'entrée persistée (brut plafonné)');
    const r = resolveSessionRunOptions({ config: {}, store: store2, session: { gateway: 'telegram', agent: '' }, readSoul: () => '' });
    assert.equal(r.toolsetFailClosed, true, 'fail-closed de bout en bout (API → disque → run)');
    assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4 — limite de scope documentée : une valeur non-tableau via l\'API reste jetée par sanitizeV9', () => {
  // Hors scope du contrat P0-4 (qui vise les globs invalides DANS un tableau) : une valeur
  // non-tableau (ex. PUT /api/settings avec platformToolsets:{slack:'fs_*'}) est toujours supprimée
  // silencieusement → même classe de fail-open potentielle. resolveRunOptions fail-closerait dessus
  // si l'entrée survivait (branche « valeur non tableau »). À traiter dans un correctif dédié si
  // jugé nécessaire — signalé à l'orchestrateur dans le rapport P0-4.
  const s = sanitizeV9({ platformToolsets: { slack: 'fs_*' } });
  assert.deepEqual(s, {}, 'non-tableau jeté (comportement inchangé, limite documentée)');
});
