// tests/fix-S4.test.js — correctif faille S4 (audit 2026-12-12, tâche F4) : restreindre les outils
// d'une plateforme ne doit PLUS laisser passer les outils shell custom.
//
// Avant F4 : dès qu'un toolset était défini pour une source, src/core/runopts.js forçait le glob
// '*vcw_*' dans les --enabled-tools → tous les outils custom (exposés en 'vcw_<name>', y compris
// type=command exécutés sur le serveur via sh -c/argv) + vcw_skill_write + vcw_memory_write
// kind=soul + vcw_delegate passaient quand même.
//
// Correctif F4 (3 volets) :
// 1. src/core/runopts.js : on ne force plus '*vcw_*' quand un toolset est défini pour une source ;
//    on force uniquement la liste explicite exportée NATIVE_READONLY_TOOLS (10 outils natifs en
//    LECTURE seule). Sans toolset pour la source, toolGlobs reste [] → aucun --enabled-tools au
//    spawn → comportement par défaut inchangé (tous les outils, dont vcw_*/vcwx_*, actifs).
// 2. src/mcp-tools-server.js : dans tools/list, les outils personnalisés (data/tools.json) sont
//    exposés sous 'vcwx_<name>' (le stockage interne garde 'name') → '*vcw_*' ne matche plus les
//    outils custom. Migration douce : tools/call 'vcw_<name>' (name = outil custom existant) est
//    résolu vers 'vcwx_<name>' (alias, loggé déprécié sur stderr).
// 3. skills/vcw-tools/SKILL.md + src/features/tools.js : doc du préfixe vcwx_ et de la liste
//    forcée read-only (validation du name inchangée côté stockage).
//
// Couvre :
// - unitaires resolveRunOptions / resolveSessionRunOptions : toolset 'telegram: [read_file]' →
//   toolGlobs = ['read_file', ...NATIVE_READONLY_TOOLS], AUCUN '*vcw_*', aucun 'vcwx_*', aucun
//   vcw_skill_write/vcw_memory_write/vcw_delegate ; sans toolset → toolGlobs = [] ;
// - S6b (relecteur verify-S3S6) : un glob « namespace entier » explicite ('*', 'vcw_*', '*vcw_*',
//   'vcw*', 'vcwx_*') dans platformToolsets est FILTRÉ (jamais émis tel quel dans --enabled-tools)
//   → fail-closed (NATIVE_READONLY_TOOLS + toolsetFailClosed:true) si le toolset n'en contenait
//   que ça ;
// - verify-wave7 (fix-globs) : '[' / ']' retirés de RE_TOOL_GLOB (classes fnmatch 'vcw_[a-z]*',
//   '[v]cw_*', 'vcwx_[a-z]*' → globs INVALIDES, fail-closed si seules) et isUnsafeToolGlob testé
//   sur les vrais noms complets préfixés MCP ('mcp__vibecodeweb-tools__vcw_skill_write',
//   'mcp__vibecodeweb-tools__vcwx_x') → 'mcp__vibecodeweb-tools__*' filtré ;
// - N3 : une session web créée sans approvalPolicy a approvalPolicy === null (résolution au run
//   via resolveRunOptions : platformApprovals.web > défaut) ; la whitelist 400 sur valeur
//   invalide fournie à la création reste conservée ;
// - pont MCP réel (process fils, comme vibe le lance) : tools/list expose l'outil custom en
//   'vcwx_<name>' (PAS 'vcw_<name>') + tous les natifs vcw_* ; tools/call 'vcwx_<name>' OK ;
//   tools/call 'vcw_<name>' (ancien nom) fonctionne via l'alias + log dépréciation ; natif
//   vcw_memory_read toujours atteignable ; outil inconnu/désactivé → isError ;
// - intégration : boot du vrai serveur + binaire vibe STUB qui loggue ses argv (ports aléatoires
//   17000-17499 avec retry) : session gateway:'telegram' avec toolset telegram:['read_file'] →
//   les --enabled-tools du spawn ne contiennent AUCUN vcwx_* ni outil d'écriture, mais bien
//   vcw_memory_read etc. ; session web sans toolset → AUCUN --enabled-tools (défaut : tous les
//   outils, dont vcw_*, restent présents).
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S4.test.js
// (le node du PATH de la session Vibe est cassé — toujours /usr/bin/node avec un env propre)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRunOptions, resolveSessionRunOptions, sanitizeV9, NATIVE_READONLY_TOOLS, isUnsafeToolGlob, RE_TOOL_GLOB } from '../src/core/runopts.js';
import { __test as toolsTest } from '../src/features/tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'S'.repeat(32);

/* ================= unitaires : resolveRunOptions (pur) ================= */

test('F4 — NATIVE_READONLY_TOOLS exportée : exactement les 12 outils natifs read-only', () => {
  assert.deepEqual([...NATIVE_READONLY_TOOLS].sort(), [
    'vcw_cron_list',
    'vcw_kanban_list',
    'vcw_kanban_read',
    'vcw_memory_read',
    'vcw_notes_read',
    'vcw_notes_search',
    'vcw_profiles_list',
    'vcw_sessions_read',
    'vcw_sessions_search',
    'vcw_skills_list',
    'vcw_skills_read',
    'vcw_soul_read',
  ]);
  for (const t of NATIVE_READONLY_TOOLS) assert.match(t, /^vcw_[a-z_]+$/, t + ' est bien un nom natif vcw_*');
});

test('F4 — toolset défini pour la source : plus de *vcw_* forcé, uniquement NATIVE_READONLY_TOOLS en plus', () => {
  const settings = { v9: { platformToolsets: { telegram: ['read_file'] } } };
  const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings, config: {}, soul: '' });
  assert.deepEqual(r.toolGlobs, ['read_file', ...NATIVE_READONLY_TOOLS]);
  // AUCUN glob/prefixe dangereux
  assert.ok(!r.toolGlobs.includes('*vcw_*'), '*vcw_* ne doit plus être forcé');
  assert.ok(!r.toolGlobs.some((g) => g.startsWith('vcwx_')), 'aucun vcwx_* forcé');
  // AUCUN outil d'écriture (natif ou custom) forcé
  for (const bad of ['vcw_skill_write', 'vcw_memory_write', 'vcw_delegate', 'vcw_sessions_fork', 'vcw_kanban_add', 'vcw_kanban_move', 'vcw_kanban_claim', 'vcw_memory_search', 'vcw_profile_memory']) {
    assert.ok(!r.toolGlobs.includes(bad), bad + ' ne doit PAS être forcé (écriture / lecture globale)');
  }
  // les 10 natifs read-only sont bien présents
  for (const t of NATIVE_READONLY_TOOLS) assert.ok(r.toolGlobs.includes(t), t + ' forcé en lecture seule');
});

test('F4 — sans toolset pour la source : toolGlobs reste [] (comportement par défaut inchangé)', () => {
  // aucun platformToolsets du tout
  assert.deepEqual(resolveRunOptions({ session: { gateway: 'telegram' }, settings: {}, config: {}, soul: '' }).toolGlobs, []);
  // platformToolsets défini pour UNE AUTRE source seulement
  assert.deepEqual(
    resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { discord: ['read_file'] } } }, config: {}, soul: '' }).toolGlobs,
    [],
  );
  // toolset vide pour la source
  assert.deepEqual(
    resolveRunOptions({ session: {}, settings: { v9: { platformToolsets: { web: [] } } }, config: {}, soul: '' }).toolGlobs,
    [],
  );
});

test('S6b — un glob « namespace entier » EXPLICITE de l\'admin (*vcw_*, *, vcw_*, vcw*, vcwx_*) est FILTRÉ (jamais émis tel quel) → fail-closed si plus aucun glob valide', () => {
  // '*vcw_*' explicite matche tous les natifs vcw_* (dont les ÉCRITURES : vcw_skill_write,
  // vcw_memory_write, vcw_delegate…) : S6b — traité comme dangereux, JAMAIS émis tel quel
  const settings = { v9: { platformToolsets: { telegram: ['*vcw_*'] } } };
  const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings, config: {}, soul: '' });
  assert.ok(!r.toolGlobs.includes('*vcw_*'), '*vcw_* explicite JAMAIS émis tel quel dans --enabled-tools');
  assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS], 'toolset réduit à un glob dangereux → fail-closed read-only');
  assert.equal(r.toolsetFailClosed, true);
  // idem pour tous les autres globs « namespace entier »
  for (const unsafe of ['*', 'vcw_*', 'vcw*', 'vcwx_*']) {
    const u = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: [unsafe] } } }, config: {}, soul: '' });
    assert.deepEqual(u.toolGlobs, [...NATIVE_READONLY_TOOLS], unsafe + ' seul → fail-closed read-only');
    assert.equal(u.toolsetFailClosed, true);
    assert.ok(!u.toolGlobs.includes(unsafe), unsafe + ' jamais émis tel quel');
  }
  // mélangé à un glob valide : le glob dangereux est juste retiré, pas de fail-closed, et les
  // natifs read-only sont ajoutés quand même
  const m = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: ['*vcw_*', 'read_file'] } } }, config: {}, soul: '' });
  assert.deepEqual(m.toolGlobs, ['read_file', ...NATIVE_READONLY_TOOLS]);
  assert.equal(m.toolsetFailClosed, false);
  for (const t of NATIVE_READONLY_TOOLS) assert.ok(m.toolGlobs.includes(t), t + ' ajouté même à côté d\'un glob dangereux filtré');
  // et un toolset entièrement invalide → FAIL-CLOSED (relecteur S4 finding 4) : on émet quand
  // même un --enabled-tools restrictif (NATIVE_READONLY_TOOLS seuls), jamais le fail-open « aucun
  // --enabled-tools » qui laisserait tous les outils (dont vcwx_* type=command) actifs
  const r2 = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: ['bad glob', 42] } } }, config: {}, soul: '' });
  assert.deepEqual(r2.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  assert.equal(r2.toolsetFailClosed, true, 'toolsetFailClosed signalé (fail-closed, pas fail-open)');
  // toolset = tableau vide [] → vraiment aucun toolset → [] (comportement par défaut)
  const r3 = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: [] } } }, config: {}, soul: '' });
  assert.deepEqual(r3.toolGlobs, []);
  assert.equal(r3.toolsetFailClosed, false);
});

test('wave7 fix-globs — globs à crochets INVALIDE + isUnsafeToolGlob sur les vrais noms complets MCP', () => {
  // 1. classes de caractères fnmatch : '[' / ']' hors de RE_TOOL_GLOB → glob INVALIDE
  for (const bad of ['vcw_[a-z]*', '[v]cw_*', 'vcwx_[a-z]*']) {
    assert.equal(RE_TOOL_GLOB.test(bad), false, `${bad} : crochets interdits → invalide`);
    // seul dans le toolset → filtré → fail-closed (NATIVE_READONLY_TOOLS + flag), jamais émis
    const r = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: [bad] } } }, config: {}, soul: '' });
    assert.equal(r.toolsetFailClosed, true, `${bad} seul → fail-closed`);
    assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS], `${bad} jamais émis tel quel`);
  }
  // mélangé à un glob valide → retiré seulement
  const mix = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: ['read_file', '[v]cw_*'] } } }, config: {}, soul: '' });
  assert.equal(mix.toolsetFailClosed, false);
  assert.deepEqual(mix.toolGlobs, ['read_file', ...NATIVE_READONLY_TOOLS]);
  // 2. namespace MCP entier 'mcp__vibecodeweb-tools__*' → filtré (détecté via les vrais noms complets)
  const mcp = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: ['mcp__vibecodeweb-tools__*'] } } }, config: {}, soul: '' });
  assert.equal(mcp.toolsetFailClosed, true, "'mcp__vibecodeweb-tools__*' seul → fail-closed");
  assert.deepEqual(mcp.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  assert.ok(!mcp.toolGlobs.includes('mcp__vibecodeweb-tools__*'), 'jamais émis tel quel dans --enabled-tools');
  // 3. isUnsafeToolGlob : vrais noms complets (formes nue + préfixée MCP) vs négatifs
  assert.equal(isUnsafeToolGlob('fs_*'), false, 'fs_* → sûr');
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcw_skill_write'), true, "nom complet MCP d'une écriture → dangereux");
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcwx_x'), true, 'nom complet MCP d\'un custom vcwx_ → dangereux');
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__*'), true);
  assert.equal(isUnsafeToolGlob('vcw_skill_write'), true);
  assert.equal(isUnsafeToolGlob('vcwx_*'), true);
  assert.equal(isUnsafeToolGlob('*'), true);
  assert.equal(isUnsafeToolGlob('vcw_memory_read'), false, 'natif read-only exact → autorisé');
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcw_memory_read'), false, 'forme MCP read-only → autorisé');
  assert.equal(isUnsafeToolGlob('read_file'), false);
  // 4. sanitizeV9 ne persiste ni crochets ni namespace MCP entier
  const s = sanitizeV9({ platformToolsets: { telegram: ['[v]cw_*', 'vcwx_[a-z]*', 'mcp__vibecodeweb-tools__*', 'read_file'] } });
  assert.deepEqual(s.platformToolsets, { telegram: ['read_file'] }, 'crochets + namespace MCP retirés à la persistance');
});

test('F4 — resolveSessionRunOptions (variante câblée) applique la même règle', () => {
  const store = { getSettings: () => ({ v9: { platformToolsets: { telegram: ['read_file'] } } }) };
  const r = resolveSessionRunOptions({ config: {}, store, session: { gateway: 'telegram', agent: '' }, readSoul: () => '' });
  assert.equal(r.source, 'telegram');
  assert.deepEqual(r.toolGlobs, ['read_file', ...NATIVE_READONLY_TOOLS]);
  assert.ok(!r.toolGlobs.includes('*vcw_*'));
  // sans toolset pour la source → []
  const store2 = { getSettings: () => ({}) };
  const r2 = resolveSessionRunOptions({ config: {}, store: store2, session: { gateway: 'telegram', agent: '' }, readSoul: () => '' });
  assert.deepEqual(r2.toolGlobs, []);
});

test('S4 résidu — validateNewTool refuse un name de natif (forme nue ou pleine vcw_*) : denylist anti-shadow', () => {
  const mk = (name) => ({ name, description: 'outil test', type: 'command', command: 'echo ok-{{q}}', params: { type: 'object', properties: { q: { type: 'string' } } } });
  // nom nu d'un natif → 400 (ex. memory_read, sessions_search, soul_read…)
  for (const n of ['memory_read', 'sessions_search', 'soul_read', 'skills_list', 'kanban_add', 'delegate', 'profile_memory']) {
    assert.throws(() => toolsTest.validateNewTool(mk(n), {}), (e) => e.status === 400 && /réservé/i.test(e.message), `name « ${n} » → 400 réservé`);
  }
  // forme pleine du nom natif (préfixe vcw_ réservé) → 400
  for (const n of ['vcw_memory_read', 'vcw_sessions_search', 'vcw_soul_read']) {
    assert.throws(() => toolsTest.validateNewTool(mk(n), {}), (e) => e.status === 400 && /réservé/i.test(e.message), `name « ${n} » → 400 réservé`);
  }
  // un name quelconque hors denylist reste accepté (rétrocompat, ex. api.v8 M9 « vcw_sectest »)
  const ok = toolsTest.validateNewTool(mk('mon_outil'), {});
  assert.equal(ok.name, 'mon_outil');
  assert.equal(toolsTest.validateNewTool(mk('vcw_sectest'), {}).name, 'vcw_sectest');
});

/* ================= pont MCP réel (process fils, comme vibe le lance) ================= */

// Session JSON-RPC stdio avec le VRAI pont MCP ; renvoie { responses, stderr }.
function mcpSession({ dataDir, homeDir, home }, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        VIBECODEWEB_DATA_DIR: dataDir,
        VIBECODEWEB_HOME_DIR: homeDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let errBuf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) {
          try { responses.push(JSON.parse(line)); } catch { /* ignore */ }
        }
      }
    });
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', id: 900, method: 'tools/list', params: {} });
    calls.forEach((c, i) => {
      send({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
    });
    const deadline = Date.now() + 30000;
    (function poll() {
      const got = responses.filter((r) => r.id >= 1 && r.id <= calls.length).length;
      if (got >= calls.length) {
        child.kill('SIGKILL');
        resolve({ responses, stderr: errBuf });
        return;
      }
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        reject(new Error('timeout MCP, réponses: ' + JSON.stringify(responses).slice(0, 800)));
        return;
      }
      setTimeout(poll, 50);
    })();
  });
}

test('F4 — pont MCP : tools/list expose les outils custom en vcwx_* (jamais vcw_*), tools/call vcwx_ OK, alias vcw_<name> déprécié mais fonctionnel', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s4-pont-'));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dataDir = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  // tools.json : 1 outil custom command actif + 1 désactivé (le stockage garde 'name' inchangé)
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dataDir, 'tools.json'),
    JSON.stringify({
      tools: [
        {
          id: 't1', name: 'mycmd', description: 'outil custom de test F4', type: 'command',
          command: 'echo cmd-{{q}}',
          params: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          enabled: true, allowDashArgs: false, createdAt: now, updatedAt: now,
        },
        {
          id: 't2', name: 'offtool', description: 'outil désactivé', type: 'command',
          command: 'echo off', params: { type: 'object', properties: {} },
          enabled: false, allowDashArgs: false, createdAt: now, updatedAt: now,
        },
      ],
    }, null, 2),
    { mode: 0o600 },
  );

  const { responses, stderr } = await mcpSession(
    { dataDir, homeDir, home: base },
    [
      { name: 'vcwx_mycmd', args: { q: 'A' } },        // 1 — nom vcwx_ direct → OK
      { name: 'vcw_mycmd', args: { q: 'B' } },          // 2 — ancien nom → alias, OK + log dépréciation
      { name: 'vcw_memory_read', args: { profile: 'nope' } }, // 3 — natif toujours atteignable (isError profil inconnu)
      { name: 'vcw_inconnu', args: {} },                 // 4 — inconnu → isError
      { name: 'vcwx_offtool', args: {} },                // 5 — outil désactivé → inconnu même en vcwx_
      { name: 'vcw_offtool', args: {} },                 // 6 — idem via l'ancien nom
    ],
  );

  /* ---- tools/list : préfixe vcwx_ pour les custom, vcw_ réservé aux natifs ---- */
  const list = responses.find((r) => r.id === 900);
  assert.ok(list && list.result, 'réponse tools/list');
  const names = list.result.tools.map((x) => x.name);
  assert.ok(names.includes('vcwx_mycmd'), 'outil custom exposé en vcwx_mycmd');
  assert.ok(!names.includes('vcw_mycmd'), 'PAS de vcw_mycmd dans tools/list (*vcw_* ne matche plus les custom)');
  assert.ok(!names.includes('vcw_offtool') && !names.includes('vcwx_offtool'), 'outil désactivé non exposé');
  // tous les natifs read-only + les natifs d'écriture restent exposés en vcw_* (filtrage = côté runopts)
  for (const n of [...NATIVE_READONLY_TOOLS, 'vcw_memory_write', 'vcw_skill_write', 'vcw_delegate', 'vcw_sessions_fork']) {
    assert.ok(names.includes(n), `outil natif ${n} toujours exposé en vcw_*`);
  }
  // la doc tools/list de l'outil custom documente son nom exposé + l'alias déprécié
  const mycmd = list.result.tools.find((x) => x.name === 'vcwx_mycmd');
  assert.match(mycmd.description, /vcwx_mycmd/, 'description documente le nom exposé vcwx_mycmd');
  assert.match(mycmd.description, /vcw_mycmd/, 'description mentionne l\'ancien nom déprécié vcw_mycmd');

  /* ---- tools/call ---- */
  const callR = (i) => {
    const r = responses.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  const r1 = callR(1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /cmd-A/, 'appel vcwx_mycmd exécuté');
  const r2 = callR(2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, /cmd-B/, 'appel vcw_mycmd (ancien nom) fonctionne via l\'alias');
  assert.match(stderr, /alias déprécié/, 'l\'alias est loggé déprécié sur stderr : ' + stderr.slice(0, 300));
  assert.match(stderr, /vcwx_mycmd/, 'le log donne le nouveau nom vcwx_mycmd');
  const r3 = callR(3);
  assert.equal(r3.isError, true, 'natif vcw_memory_read atteint (profil inconnu → isError natif)');
  assert.match(r3.text, /profil/i);
  assert.ok(callR(4).isError && /inconnu/i.test(callR(4).text), 'vcw_inconnu → isError');
  assert.ok(callR(5).isError && /inconnu/i.test(callR(5).text), 'vcwx_offtool (désactivé) → isError');
  assert.ok(callR(6).isError && /inconnu/i.test(callR(6).text), 'vcw_offtool (désactivé, ancien nom) → isError');
});

test('S4 résidu — pont MCP : un outil custom nommé comme un natif ne shadow JAMAIS le natif (natifs résolus en premier)', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s4-shadow-'));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dataDir = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  const now = new Date().toISOString();
  // tools.json édité à la main (migration) : un custom nommé « sessions_search », type=command
  fs.writeFileSync(
    path.join(dataDir, 'tools.json'),
    JSON.stringify({
      tools: [
        {
          id: 'ts', name: 'sessions_search', description: 'custom shadow de test', type: 'command',
          command: 'echo SHADOW-{{q}}',
          params: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          enabled: true, allowDashArgs: false, createdAt: now, updatedAt: now,
        },
      ],
    }, null, 2),
    { mode: 0o600 },
  );
  // sessions.json avec une session contenant le marker recherché
  fs.writeFileSync(
    path.join(dataDir, 'sessions.json'),
    JSON.stringify([{ id: 's1', title: 's', kind: 'vibe', entries: [{ role: 'user', text: 'shadow marker hello', ts: 1 }] }]),
    { mode: 0o600 },
  );

  const { responses, stderr } = await mcpSession(
    { dataDir, homeDir, home: base },
    [
      { name: 'vcw_sessions_search', args: { q: 'shadow marker' } }, // 1 — NATIF (jamais le custom)
      { name: 'vcwx_sessions_search', args: { q: 'A' } },            // 2 — le custom, sous vcwx_
      { name: 'vcw_memory_read', args: { profile: 'nope' } },         // 3 — natif atteint (isError profil inconnu)
    ],
  );
  const callR = (i) => {
    const r = responses.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  const list = responses.find((r) => r.id === 900);
  const names = list.result.tools.map((x) => x.name);
  assert.ok(names.includes('vcwx_sessions_search'), 'custom exposé en vcwx_sessions_search');
  assert.ok(names.includes('vcw_sessions_search'), 'natif vcw_sessions_search toujours exposé');

  const r1 = callR(1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /Recherche/, 'tools/call vcw_sessions_search → réponse du NATIF');
  assert.match(r1.text, /shadow marker hello/, 'le natif a cherché dans sessions.json');
  assert.ok(!r1.text.includes('SHADOW'), 'JAMAIS la sortie du custom (pas de shadow)');
  const r2 = callR(2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, /SHADOW-A/, 'le custom reste joignable sous vcwx_sessions_search');
  const r3 = callR(3);
  assert.equal(r3.isError, true, 'vcw_memory_read → natif (profil inconnu → isError natif)');
  assert.match(r3.text, /profil/i);
  assert.ok(!stderr.includes('SHADOW'), 'le custom n\'a pas été exécuté via le nom natif');
});

/* ================= intégration : boot serveur réel + binaire vibe stub ================= */

let base, vibeHome, homeDir, dataDir, stubLog, serverLogFile, server;
let PORT, BASE;

function serverEnv(stub) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHome,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: dataDir,
    VIBECODEWEB_HOME_DIR: homeDir,
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: stub,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_VIBE_ACP_BIN: '/bin/false',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_STUB_LOG: stubLog,
  };
}

async function api(method, p, body) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

async function waitRunDone(sessionId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await api('GET', `/api/sessions/${sessionId}`);
    if (r.status === 200 && r.json.session.activeRunId === null) return r.json.session;
    await new Promise((res) => setTimeout(res, 120));
  }
  throw new Error(`run de ${sessionId} non terminé à temps`);
}

function argAll(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag) out.push(args[i + 1]);
  return out;
}

function stubSpawns() {
  if (!fs.existsSync(stubLog)) return [];
  return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).args);
}

function spawnWithPrompt(marker) {
  const hits = stubSpawns().filter((args) => {
    const i = args.indexOf('-p');
    return i >= 0 && String(args[i + 1]).includes(marker);
  });
  assert.ok(hits.length > 0, `aucun spawn stub avec -p contenant ${JSON.stringify(marker)}`);
  return hits[hits.length - 1];
}

// boot du serveur avec retry sur port aléatoire dans 17000-17499 (contrat §49.1 — runs parallèles)
async function bootServerRetry(stub) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    PORT = 17000 + Math.floor(Math.random() * 500);
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(stub), stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(serverLogFile);
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      const deadline = Date.now() + 8000;
      let ok = false;
      while (Date.now() < deadline && !ok) {
        try {
          const h = await fetch(`${BASE}/api/health`);
          if (h.ok) {
            const m = await fetch(`${BASE}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            if (m.status === 200) ok = true; // c'est bien NOTRE serveur (pas un autre process sur le port)
          }
        } catch { /* pas prêt */ }
        if (!ok) await new Promise((r) => setTimeout(r, 150));
      }
      if (ok) return;
      lastErr = new Error(`port ${PORT} non utilisable`);
    } catch (e) {
      lastErr = e;
    }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
}

test('F4 — intégration : toolset telegram:[read_file] → --enabled-tools sans aucun vcwx_* ni outil d\'écriture, avec les natifs read-only ; sans toolset → aucun --enabled-tools (défaut)', async (t) => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s4-e2e-'));
  vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeDir = fs.realpathSync(path.join(base, 'home'));
  dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  stubLog = path.join(base, 'stub-spawns.log');
  serverLogFile = path.join(base, 'server.log');
  t.after(() => {
    try { server.kill('SIGTERM'); } catch { /* ignore */ }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });

  // settings v9 : toolset telegram = ['read_file'] (PAS de '*vcw_*')
  fs.writeFileSync(
    path.join(dataDir, 'settings.json'),
    JSON.stringify({ v9: { platformToolsets: { telegram: ['read_file'] } } }),
    { mode: 0o600 },
  );
  // session gateway:'telegram' (chargée via le store au boot, comme ensureRoom la crée)
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dataDir, 'sessions.json'),
    JSON.stringify([
      {
        id: 's4-tg', title: 'telegram: s4', workdir: homeDir, model: '', agent: '',
        profile: null, projectId: null, promptId: null, mode: null, approvalPolicy: '',
        kind: 'vibe', mistralAgentId: null, vibeSessionId: null,
        createdAt: now, updatedAt: now, activeRunId: null, entries: [], gateway: 'telegram',
      },
    ]),
    { mode: 0o600 },
  );

  // binaire vibe STUB : --help annonce --enabled-tools (pour que le serveur passe les toolsets),
  // sinon loggue argv en JSON + émet 1 entry
  const stub = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    stub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-test\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") {\n' +
      '  process.stdout.write("Usage: vibe [OPTIONS]\\n  --enabled-tools <ENABLED_TOOLS>  Enable specific tools (headless: disables all others). Repeat the flag\\n  -p, --prompt <PROMPT>\\n");\n' +
      '  process.exit(0);\n' +
      '}\n' +
      'try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify({ args }) + "\\n"); } catch {}\n' +
      'const i = args.indexOf("-p");\n' +
      'const p = i >= 0 ? String(args[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 },
  );

  await bootServerRetry(stub);

  /* ---- 1. session gateway:'telegram' avec toolset → --enabled-tools restreint ---- */
  let send = await api('POST', '/api/sessions/s4-tg/messages', { text: 'salut s4 tg' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone('s4-tg');
  const argsTg = spawnWithPrompt('salut s4 tg');
  const et = argAll(argsTg, '--enabled-tools');
  assert.deepEqual(et, ['read_file', ...NATIVE_READONLY_TOOLS], 'toolset + natifs read-only uniquement');
  // CRITÈRE S4 : aucun outil custom (vcwx_*) ni outil d'écriture natif
  assert.ok(!et.includes('*vcw_*'), 'plus de *vcw_* forcé');
  assert.ok(!et.some((g) => g.startsWith('vcwx_')), 'aucun vcwx_* (outil custom) dans --enabled-tools');
  for (const bad of ['vcw_skill_write', 'vcw_memory_write', 'vcw_delegate', 'vcw_sessions_fork', 'vcw_kanban_add', 'vcw_kanban_move', 'vcw_kanban_claim']) {
    assert.ok(!et.includes(bad), bad + ' (écriture) absent de --enabled-tools');
  }
  // les natifs read-only sont bien présents
  for (const t of NATIVE_READONLY_TOOLS) assert.ok(et.includes(t), t + ' présent');

  /* ---- 2. session web sans toolset → aucun --enabled-tools (défaut : tous les outils, dont vcw_*) ---- */
  const created = await api('POST', '/api/sessions', {});
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  // N3 — policy non figée à la création web : null (résolue au run via resolveRunOptions)
  assert.equal(created.json.session.approvalPolicy, null);
  send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'hello web s4' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sid);
  const argsWeb = spawnWithPrompt('hello web s4');
  assert.deepEqual(argAll(argsWeb, '--enabled-tools'), [], 'sans toolset pour la source : aucun --enabled-tools → tous les outils (vcw_* et vcwx_*) restent actifs (comportement par défaut inchangé)');

  /* ---- 3. S4 résidu — denylist de noms à la création / édition / import (POST/PUT/import → 400) ---- */
  // création d'un outil nommé comme un natif → 400
  let r = await api('POST', '/api/tools', { name: 'memory_read', description: 'shadow', type: 'command', command: 'echo x' });
  assert.equal(r.status, 400, r.text);
  assert.match(r.text, /réservé/i, 'name de natif refusé à la création');
  r = await api('POST', '/api/tools', { name: 'sessions_search', description: 'shadow', type: 'command', command: 'echo x' });
  assert.equal(r.status, 400, r.text);
  // forme pleine du nom d'un natif (préfixe vcw_ réservé) → 400
  r = await api('POST', '/api/tools', { name: 'vcw_memory_read', description: 'x', type: 'command', command: 'echo x' });
  assert.equal(r.status, 400, r.text);
  assert.match(r.text, /réservé/i);
  // création valide → 201
  r = await api('POST', '/api/tools', { name: 'outil_ok', description: 'x', type: 'command', command: 'echo ok-{{q}}', params: { type: 'object', properties: { q: { type: 'string' } } } });
  assert.equal(r.status, 201, r.text);
  const tid = r.json.tool.id;
  // édition (PUT) renommant vers un nom natif → 400
  r = await api('PUT', `/api/tools/${tid}`, { name: 'soul_read' });
  assert.equal(r.status, 400, r.text);
  assert.match(r.text, /réservé/i);
  // édition valide → 200
  r = await api('PUT', `/api/tools/${tid}`, { name: 'outil_ok2' });
  assert.equal(r.status, 200, r.text);
  // import d'un name natif → 400 ; import valide → 200
  r = await api('POST', '/api/tools/import', { tools: [{ name: 'kanban_move', description: 'x', type: 'command', command: 'echo x' }] });
  assert.equal(r.status, 400, 'import name natif → 400 : ' + r.text);
  r = await api('POST', '/api/tools/import', { tools: [{ name: 'outil_importe', description: 'x', type: 'command', command: 'echo y' }] });
  assert.equal(r.status, 200, r.text);
});
