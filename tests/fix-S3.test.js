// tests/fix-S3.test.js — correctif F3 (audit §1 S3 / §5 F3) + résidus de relecteurs :
//   A. F3 — les sessions créées par le gateway (ensureRoom) et le cron (ensureSession) gardent
//      approvalPolicy NON figé (null) à la création ; ensureSession pose source:'cron' →
//      platformApprovals[source] / platformToolsets[source] s'appliquent au run (vérifié au spawn
//      via les VRAIS chemins : POST /api/gateway/:platform/chats, POST /api/cron + /run).
//   B. Fail-closed toolset (relecteur S4 finding 4) : platformToolsets[source] existe mais tous les
//      globs sont invalides → PAS de retour à « aucun --enabled-tools » (fail-open) mais un
//      --enabled-tools RESTRICTIF (NATIVE_READONLY_TOOLS) + log + toolsetFailClosed:true.
//      S6b (résidu relecteur verify-S3S6) : un glob « namespace entier » explicite ('*', 'vcw_*',
//      '*vcw_*', 'vcw*', 'vcwx_*'…) est INVALIDE — jamais émis tel quel dans --enabled-tools ;
//      toolset réduit à un tel glob → fail-closed (NATIVE_READONLY_TOOLS + flag) ; sanitizeV9
//      le retire de la persistance si un glob valide subsiste — P0-4 (audit 2026-12-17) : si TOUS
//      les globs sont invalides, l'entrée est conservée (tableau brut) pour fail-closer au resolve
//      au lieu d'être supprimée silencieusement (fail-open).
//      verify-wave7 (fix-globs) : '[' et ']' sont retirés de RE_TOOL_GLOB → les classes de
//      caractères fnmatch ('vcw_[a-z]*', '[v]cw_*', 'vcwx_[a-z]*') sont INVALIDES (filtrées,
//      fail-closed si seules) ; isUnsafeToolGlob teste désormais les globs sur les VRAIS noms
//      complets y compris préfixés MCP → 'mcp__vibecodeweb-tools__*' est filtré.
//   C. Résidu S1d (relecteur verify-S1d finding 1) : le gate de LIVRAISON ne dépend plus de
//      pf.enabled (chat révoqué/non approuvé + plateforme DÉSACTIVÉE → livraison cron bloquée,
//      audité « delivery-gate ») + fallback fail-closed de sendToPlatform si rt.deliverySend absent
//      (aucun envoi, audité « delivery-gate-missing »).
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S3.test.js
// (le node du PATH de la session Vibe est cassé — toujours /usr/bin/node avec un env propre ;
//  port aléatoire 17000-17499 avec retry pour les runs parallèles, contrat §49.1)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRunOptions, resolveSessionRunOptions, sanitizeV9, NATIVE_READONLY_TOOLS, isUnsafeToolGlob, RE_TOOL_GLOB } from '../src/core/runopts.js';
import * as gatewayMod from '../src/features/gateway.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'S'.repeat(32);
const TG_CHAT = '777001'; // chatId de livraison cron pour les tests d'intégration

/* ================= B (unit) — fail-closed toolset dans resolveRunOptions ================= */

test('S3-B (unit) — toolset défini mais tous les globs invalides → fail-closed : NATIVE_READONLY_TOOLS + flag + log', () => {
  // platformToolsets.telegram = ['!!!invalid'] → après filtrage : vide → PAS de fail-open
  const warns = [];
  const r = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['!!!invalid'] } } },
    config: {},
    soul: '',
    logger: { warn: (m) => warns.push(String(m)) },
  });
  assert.equal(r.toolsetFailClosed, true, 'toolsetFailClosed levé (pas de retour fail-open à toolGlobs=[])');
  assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS], '--enabled-tools restrictif (read-only) émis');
  assert.ok(r.toolGlobs.length > 0, '--enabled-tools présent');
  assert.equal(warns.length, 1, 'fail-closed loggué via le logger injecté');
  assert.ok(/fail-closed/.test(warns[0]) && warns[0].includes('telegram'), 'le log nomme la source (jamais de glob)');
  // resolveSessionRunOptions passe le logger au resolveur pur
  const warns2 = [];
  const store = { getSettings: () => ({ v9: { platformToolsets: { telegram: ['!!!invalid', 42] } } }) };
  const r2 = resolveSessionRunOptions({
    config: {}, store, session: { gateway: 'telegram', agent: '' }, readSoul: () => '',
    logger: { warn: (m) => warns2.push(String(m)) },
  });
  assert.equal(r2.toolsetFailClosed, true);
  assert.deepEqual(r2.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  assert.equal(warns2.length, 1);
  // aucun outil d'écriture / custom ne fuite dans la liste fail-closed
  for (const bad of ['*vcw_*', 'vcw_skill_write', 'vcw_memory_write', 'vcw_delegate']) {
    assert.ok(!r.toolGlobs.includes(bad), bad + ' absent du --enabled-tools fail-closed');
  }
  assert.ok(!r.toolGlobs.some((g) => g.startsWith('vcwx_')), 'aucun vcwx_* (outil custom) dans la liste fail-closed');
  // sans toolset pour la source → rien (comportement par défaut inchangé)
  const none = resolveRunOptions({ session: { gateway: 'telegram' }, settings: {}, config: {}, soul: '' });
  assert.deepEqual(none.toolGlobs, []);
  assert.equal(none.toolsetFailClosed, false);
});

test('S3-B S6b (unit) — glob « * » / « vcw_* » / « vcwx_* » explicite dans platformToolsets → INVALIDE : jamais émis tel quel, fail-closed si plus aucun glob valide', () => {
  const warns = [];
  const logger = { warn: (m) => warns.push(String(m)) };
  // « * » seul → fail-closed : NATIVE_READONLY_TOOLS + flag + log, « * » jamais émis
  const r = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['*'] } } },
    config: {},
    soul: '',
    logger,
  });
  assert.equal(r.toolsetFailClosed, true, '« * » → fail-closed (pas de fail-open « aucun --enabled-tools »)');
  assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS], '« * » jamais émis tel quel : liste read-only forcée');
  assert.ok(!r.toolGlobs.includes('*') && !r.toolGlobs.some((g) => g.includes('*')), 'aucun wildcard dans le fail-closed');
  assert.equal(warns.length, 1, 'fail-closed loggué');
  // toutes les variantes « namespace entier » → idem
  for (const bad of ['vcw_*', '*vcw_*', 'vcw*', 'vcwx_*', '*vcwx_*']) {
    const rr = resolveRunOptions({
      session: { gateway: 'telegram' },
      settings: { v9: { platformToolsets: { telegram: [bad] } } },
      config: {},
      soul: '',
    });
    assert.equal(rr.toolsetFailClosed, true, `${bad} → fail-closed`);
    assert.deepEqual(rr.toolGlobs, [...NATIVE_READONLY_TOOLS], `${bad} jamais émis tel quel`);
    assert.ok(!rr.toolGlobs.includes(bad), `${bad} absent de toolGlobs`);
  }
  // mixte : globs valides + « * » → « * » retiré, les valides gardés + natifs read-only forcés, PAS de fail-closed
  const mix = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['fs_*', '*'] } } },
    config: {},
    soul: '',
  });
  assert.equal(mix.toolsetFailClosed, false, 'un glob valide restant → pas de fail-closed');
  assert.deepEqual(mix.toolGlobs, ['fs_*', ...NATIVE_READONLY_TOOLS], '« * » filtré, « fs_* » conservé + NATIVE_READONLY_TOOLS forcés');
  assert.ok(!mix.toolGlobs.includes('*'), '« * » jamais émis même mélangé');
  // globs légitimes (noms exacts, préfixes non-vcw) toujours acceptés
  const ok = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['read_file', 'fs_*', 'vcw_memory_read'] } } },
    config: {},
    soul: '',
  });
  assert.equal(ok.toolsetFailClosed, false);
  assert.ok(ok.toolGlobs.includes('read_file') && ok.toolGlobs.includes('fs_*') && ok.toolGlobs.includes('vcw_memory_read'));
  // sanitizeV9 et les globs dangereux — P0-4 (audit fonctionnement 2026-12-17) : comportement
  // changé. AVANT, une source dont TOUS les globs étaient invalides était supprimée silencieusement
  // → resolve ne voyait aucun toolset → toolGlobs=[] → aucun --enabled-tools → TOUS les outils
  // actifs (fail-open). DÉSORMAIS l'entrée est conservée (tableau brut plafonné) pour que
  // resolveRunOptions déclenche son fail-closed existant ; les globs invalides ne sont jamais émis
  // tels quels (resolve re-filtre). Cas mixte inchangé : globs invalides retirés si un glob valide
  // subsiste ; [] explicite toujours supprimé.
  const s = sanitizeV9({ platformToolsets: { telegram: ['*', 'vcw_*'], discord: ['read_file', 'fs_*'], slack: [] } });
  assert.deepEqual(s.platformToolsets, { telegram: ['*', 'vcw_*'], discord: ['read_file', 'fs_*'] }, 'P0-4 : source toute-invalide conservée (brut) pour le fail-closed ; mixte filtré ; [] supprimé');
  // resolveRunOptions relit les settings SANITIZÉS → telegram a une entrée → fail-closed (plus de fail-open)
  const rs = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: s }, config: {}, soul: '' });
  assert.deepEqual(rs.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  assert.equal(rs.toolsetFailClosed, true, 'P0-4 : fail-closed après sanitize (plus de fail-open)');
  // mais les settings édités À LA MAIN sur disque (non sanitizés) avec ['*'] → fail-closed à la résolution
  const raw = resolveRunOptions({ session: { gateway: 'telegram' }, settings: { v9: { platformToolsets: { telegram: ['*'] } } }, config: {}, soul: '' });
  assert.equal(raw.toolsetFailClosed, true, 'settings.json édité à la main avec « * » → fail-closed au resolve');
  assert.deepEqual(raw.toolGlobs, [...NATIVE_READONLY_TOOLS]);
});

test('S3-B wave7 (unit) — classes fnmatch à crochets INVALIDE + isUnsafeToolGlob sur les vrais noms complets MCP (fix-globs)', () => {
  // 1. RE_TOOL_GLOB : '[' et ']' retirés des caractères autorisés → toute classe de caractères
  //    fnmatch est un glob INVALIDE (côté vibe, fnmatch l'aurait interprétée comme une classe et
  //    aurait ouvert tout le namespace vcw_/vcwx_ dans --enabled-tools)
  for (const bad of ['vcw_[a-z]*', '[v]cw_*', 'vcwx_[a-z]*', 'a[b]', 'vcw_[]*']) {
    assert.equal(RE_TOOL_GLOB.test(bad), false, `${bad} : crochets interdits → glob invalide`);
    assert.equal(isUnsafeToolGlob(bad), false, 'invalide syntaxiquement = filtré ailleurs (pas « unsafe » en soi)');
  }
  // un glob à crochets, seul dans le toolset → filtré → FAIL-CLOSED (NATIVE_READONLY_TOOLS + flag),
  // jamais émis tel quel dans --enabled-tools
  for (const bad of ['vcw_[a-z]*', '[v]cw_*', 'vcwx_[a-z]*']) {
    const r = resolveRunOptions({
      session: { gateway: 'telegram' },
      settings: { v9: { platformToolsets: { telegram: [bad] } } },
      config: {}, soul: '',
    });
    assert.equal(r.toolsetFailClosed, true, `${bad} seul → fail-closed (pas de fail-open)`);
    assert.deepEqual(r.toolGlobs, [...NATIVE_READONLY_TOOLS], `${bad} → --enabled-tools restreint read-only`);
    assert.ok(!r.toolGlobs.includes(bad), `${bad} absent de toolGlobs`);
  }
  // mélangé à un glob valide → juste retiré, pas de fail-closed
  const mix = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['fs_*', 'vcw_[a-z]*', '[v]cw_*'] } } },
    config: {}, soul: '',
  });
  assert.equal(mix.toolsetFailClosed, false);
  assert.deepEqual(mix.toolGlobs, ['fs_*', ...NATIVE_READONLY_TOOLS], 'globs à crochets retirés, « fs_* » conservé');
  // sanitizeV9 retire les globs à crochets de la persistance quand un glob valide subsiste
  // (P0-4 : tableau brut conservé si tous invalides → fail-closed au resolve)
  const s = sanitizeV9({ platformToolsets: { telegram: ['vcw_[a-z]*', '[v]cw_*', 'vcwx_[a-z]*', 'fs_*'] } });
  assert.deepEqual(s.platformToolsets, { telegram: ['fs_*'] }, 'globs à crochets retirés à la persistance');
  // 2. namespace MCP entier : 'mcp__vibecodeweb-tools__*' → dangereux → filtré (fail-closed si seul)
  const mcp = resolveRunOptions({
    session: { gateway: 'telegram' },
    settings: { v9: { platformToolsets: { telegram: ['mcp__vibecodeweb-tools__*'] } } },
    config: {}, soul: '',
  });
  assert.equal(mcp.toolsetFailClosed, true, "'mcp__vibecodeweb-tools__*' seul → fail-closed (detecté par isUnsafeToolGlob)");
  assert.deepEqual(mcp.toolGlobs, [...NATIVE_READONLY_TOOLS]);
  assert.ok(!mcp.toolGlobs.includes('mcp__vibecodeweb-tools__*'), 'jamais émis tel quel dans --enabled-tools');
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__*'), true, "'mcp__vibecodeweb-tools__*' → unsafe");
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcw_*'), true);
  assert.equal(isUnsafeToolGlob('mcp__*'), true);
  // sanitizeV9 retire aussi le namespace MCP entier (même réserve P0-4 : conservé brut s'il est seul)
  const s2 = sanitizeV9({ platformToolsets: { telegram: ['mcp__vibecodeweb-tools__*', 'read_file'] } });
  assert.deepEqual(s2.platformToolsets, { telegram: ['read_file'] });
  // 3. isUnsafeToolGlob sur les VRAIS noms complets (formes nue ET préfixée MCP)
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcw_skill_write'), true, "nom complet MCP d'une écriture → dangereux");
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcwx_x'), true, "nom complet MCP d'un outil custom (commande serveur) → dangereux");
  assert.equal(isUnsafeToolGlob('vcw_skill_write'), true, 'écriture nue → dangereuse');
  assert.equal(isUnsafeToolGlob('vcw_memory_write'), true);
  assert.equal(isUnsafeToolGlob('vcw_kanban_*'), true, 'matche vcw_kanban_add (écriture) → dangereux');
  assert.equal(isUnsafeToolGlob('vcw_*'), true);
  assert.equal(isUnsafeToolGlob('*vcw_*'), true);
  assert.equal(isUnsafeToolGlob('vcwx_*'), true);
  assert.equal(isUnsafeToolGlob('*'), true);
  // 4. négatifs : globs légitimes NON dangereux
  assert.equal(isUnsafeToolGlob('fs_*'), false, 'fs_* → sûr');
  assert.equal(isUnsafeToolGlob('read_file'), false);
  assert.equal(isUnsafeToolGlob('file_system.bash'), false);
  assert.equal(isUnsafeToolGlob('web_*'), false);
  assert.equal(isUnsafeToolGlob('vcw_memory_read'), false, 'natif read-only exact → autorisé (forcé de toute façon via NATIVE_READONLY_TOOLS)');
  assert.equal(isUnsafeToolGlob('mcp__vibecodeweb-tools__vcw_memory_read'), false, 'forme MCP préfixée d\'un natif read-only → autorisé');
});

/* ================= C (unit) — sendToPlatform : fallback fail-closed + gate indépendant de enabled ================= */

// mock de l'API Telegram (sendMessage comptés) — partagé unit + intégration
const tgSent = [];
let tgServer;
let tgPort;

function startTgMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean);
      const method = parts[1] || '';
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (method === 'getUpdates') return json({ ok: true, result: [] });
      if (method === 'sendMessage' || method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          if (method === 'sendMessage') { try { tgSent.push(JSON.parse(b)); } catch { /* ignore */ } }
          json({ ok: true, result: { message_id: tgSent.length } });
        });
        return;
      }
      json({ ok: false }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function mkMockCtx(dir, audits) {
  return {
    app: { get() {}, post() {}, put() {}, patch() {}, delete() {} },
    config: { homeDir: path.join(dir, 'home'), dataDir: path.join(dir, 'data'), defaultModel: 'm', defaultAgent: '', defaultApproval: 'smart-approve' },
    store: {
      getSettings: () => ({}),
      getSession: () => null,
      insertSession() {},
      saveSession() {},
      listSessions: () => [],
    },
    logger: {
      info() {}, warn() {}, error() {},
      audit(i, a, t, s) { audits.push([i, a, t, s]); },
    },
    vibe: { onRunFinished() {}, hasActiveRun: () => false, startRun: async () => ({}), stopSession: () => false },
    auth: { authenticate: () => true },
  };
}

function seedDataDir(dir, { enabled, approved }) {
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'data', 'gateway.json'),
    JSON.stringify({
      telegram: { enabled, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
      discord: { enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
      slack: { enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
      whatsapp: { enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} },
    }),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(dir, 'data', 'pairing.json'),
    JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {},
      approved: approved ? {
        [`telegram:${TG_CHAT}`]: { platform: 'telegram', chatId: TG_CHAT, label: 'T', approvedAt: new Date().toISOString(), by: 'admin' },
      } : {},
    }),
    { mode: 0o600 }
  );
}

test.after(() => {
  try { tgServer.close(); } catch { /* ignore */ }
});

test('S3-C (unit) — sendToPlatform : fallback fail-closed si rt.deliverySend absent → false + audit, AUCUN envoi', async () => {
  // runtime incomplet (pas de deliverySend) — hook __test (pattern des autres features)
  let sendReplyCalls = 0;
  const fakePf = {
    key: 'telegram',
    configured: true,
    textMax: 4096,
    validateRoomId: (id) => /^-?\d{1,19}$/.test(id),
    sendReply: async () => { sendReplyCalls++; },
  };
  const audits = [];
  const ctx = mkMockCtx(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s3-fallback-')), audits);
  gatewayMod.__test.setGatewayRuntime({ ctx, platforms: { telegram: fakePf } }); // PAS de deliverySend
  const ok = await gatewayMod.sendToPlatform(ctx, 'telegram', TG_CHAT, 'hello fallback s3');
  assert.equal(ok, false, 'fail-closed : aucun envoi sans gate (deliverySend absent) → false');
  assert.equal(sendReplyCalls, 0, 'sendReply JAMAIS appelé sans gate');
  assert.ok(
    audits.some((a) => a[1] === 'gateway.message.dropped' && a[2] === `telegram:${TG_CHAT}` && a[3] === 'delivery-gate-missing'),
    'audit « gateway.message.dropped / delivery-gate-missing » (clé platform:chatId, jamais de contenu)'
  );
  gatewayMod.__test.setGatewayRuntime(null); // reset — les tests suivants re-registeront
});

test('S3-C (unit) — gate de livraison INDÉPENDANT de enabled : plateforme DÉSACTIVÉE + chat non approuvé/révoqué → false + « delivery-gate » ; chat approuvé → true', async () => {
  const savedEnv = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = 's3-unit-tok';
  process.env.VIBECODEWEB_TELEGRAM_API_BASE = `http://127.0.0.1:${tgPort}`;
  process.env.VIBECODEWEB_GATEWAY_POLL_SEC = '3600'; // poller inactif (et enabled:false de toute façon)
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  const dirs = [];
  try {
    // (1) plateforme DÉSACTIVÉE (enabled:false) + pairing actif + chat NON approuvé → REFUS
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s3-gate-off-'));
    dirs.push(dir1);
    seedDataDir(dir1, { enabled: false, approved: false });
    const audits1 = [];
    const m1 = mkMockCtx(dir1, audits1);
    gatewayMod.register(m1);
    const before1 = tgSent.length;
    const ok1 = await gatewayMod.sendToPlatform(m1, 'telegram', TG_CHAT, 'hello gate off s3');
    assert.equal(ok1, false, 'S1d résidu : plateforme désactivée + chat non approuvé → livraison REFUSÉE (le gate ne dépend plus de enabled)');
    assert.equal(tgSent.length, before1, 'AUCUN sendMessage parti vers le chat non approuvé');
    assert.ok(
      audits1.some((a) => a[1] === 'gateway.message.dropped' && a[2] === `telegram:${TG_CHAT}` && a[3] === 'delivery-gate'),
      'audit « gateway.message.dropped / delivery-gate » même plateforme off'
    );

    // (2) même plateforme désactivée, chat APPROUVÉ → livraison OK (le gate suit l'état du pairing, pas le live)
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s3-gate-off-ok-'));
    dirs.push(dir2);
    seedDataDir(dir2, { enabled: false, approved: true });
    const audits2 = [];
    const m2 = mkMockCtx(dir2, audits2);
    gatewayMod.register(m2);
    const before2 = tgSent.length;
    const ok2 = await gatewayMod.sendToPlatform(m2, 'telegram', TG_CHAT, 'hello approuvé off s3');
    assert.equal(ok2, true, 'chat approuvé + plateforme désactivée → livraison OK (gate = état du pairing)');
    assert.equal(tgSent.length, before2 + 1);
    assert.equal(String(tgSent[tgSent.length - 1].chat_id), TG_CHAT);
    assert.ok(!audits2.some((a) => a[1] === 'gateway.message.dropped'), 'pas de drop quand le gate passe');

    // (3) chat RÉVOQUÉ (approved vide) + plateforme toujours désactivée → REFUS + audit
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s3-gate-revoked-'));
    dirs.push(dir3);
    seedDataDir(dir3, { enabled: false, approved: false }); // chat révoqué = plus dans approved
    const audits3 = [];
    const m3 = mkMockCtx(dir3, audits3);
    gatewayMod.register(m3);
    const before3 = tgSent.length;
    const ok3 = await gatewayMod.sendToPlatform(m3, 'telegram', TG_CHAT, 'hello révoqué off s3');
    assert.equal(ok3, false, 'chat révoqué + plateforme désactivée → livraison BLOQUÉE (fail-closed, indépendant de enabled)');
    assert.equal(tgSent.length, before3, 'AUCUN sendMessage vers le chat révoqué');
    assert.ok(
      audits3.some((a) => a[1] === 'gateway.message.dropped' && a[2] === `telegram:${TG_CHAT}` && a[3] === 'delivery-gate'),
      'révocation + plateforme off → drop audité « delivery-gate »'
    );
  } finally {
    for (const k of ['TELEGRAM_BOT_TOKEN', 'VIBECODEWEB_TELEGRAM_API_BASE', 'VIBECODEWEB_GATEWAY_POLL_SEC']) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});

/* ==================== Intégration : serveur réel + mock Telegram + faux vibe ==================== */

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
    TELEGRAM_BOT_TOKEN: 's3-e2e-tok',
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '3600', // plateforme NON activée (enabled:false) : le poller ne tourne pas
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

async function waitFor(cond, timeoutMs = 15000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

async function waitRunDone(sessionId, timeoutMs = 15000) {
  return waitFor(async () => {
    const r = await api('GET', `/api/sessions/${sessionId}`);
    return r.status === 200 && r.json.session.activeRunId === null;
  }, timeoutMs);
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

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function argAll(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag) out.push(args[i + 1]);
  return out;
}

test.before(async () => {
  // mock Telegram d'abord (les hooks before s'exécutent dans l'ordre inverse de déclaration :
  // un seul hook ici pour garantir tgPort renseigné avant serverEnv)
  tgServer = await startTgMock();
  tgPort = tgServer.address().port;
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s3-e2e-'));
  vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeDir = fs.realpathSync(path.join(base, 'home'));
  dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  stubLog = path.join(base, 'stub-spawns.log');
  serverLogFile = path.join(base, 'server.log');

  // settings v9 « édités à la main » (chargés tels quels au boot) : telegram → ask + toolset
  // ENTIÈREMENT invalide (fail-closed attendu au spawn) — platformApprovals.cron aussi pour F3 cron
  fs.writeFileSync(
    path.join(dataDir, 'settings.json'),
    JSON.stringify({
      v9: {
        platformApprovals: { telegram: 'ask', cron: 'ask' },
        platformToolsets: { telegram: ['!!!invalid'] },
        injectSoul: true,
      },
    }),
    { mode: 0o600 }
  );

  // faux binaire vibe : --version / --help (avec --enabled-tools) / sinon loggue argv + 1 entry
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
    { mode: 0o755 }
  );

  // boot avec retry sur port aléatoire 17000-17499 + vérification que c'est bien NOTRE serveur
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
            if (m.status === 200) ok = true;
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
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { server.kill('SIGKILL'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('S3-A+B (intégration) — session créée via ensureRoom : approvalPolicy null + spawn « --approval-policy ask » + fail-closed « --enabled-tools » restrictif (toolset !!!invalid)', async () => {
  // vrai chemin : POST /api/gateway/telegram/chats → ensureRoom (plateforme NON activée, pas besoin de token pour cette route)
  const link = await api('POST', '/api/gateway/telegram/chats', { chatId: TG_CHAT, label: 'room s3 e2e' });
  assert.equal(link.status, 201, link.text);
  const sid = link.json.chat.sessionId;
  const g = await api('GET', `/api/sessions/${sid}`);
  assert.equal(g.json.session.approvalPolicy, null, 'F3 : ensureRoom ne fige pas approvalPolicy');
  assert.equal(g.json.session.gateway, 'telegram');

  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'salut s3 e2e' });
  assert.equal(send.status, 202, send.text);
  assert.ok(await waitRunDone(sid), 'run terminé');

  const args = spawnWithPrompt('salut s3 e2e');
  // F3 : platformApprovals.telegram = 'ask' appliqué (la session a approvalPolicy null)
  assert.equal(argValue(args, '--approval-policy'), 'ask', 'F3 : platformApprovals.telegram appliqué au spawn (vrai chemin ensureRoom)');
  // B : toolset telegram = ['!!!invalid'] (settings édités à la main) → fail-closed au spawn :
  // --enabled-tools PRÉSENT et restrictif (NATIVE_READONLY_TOOLS), jamais vide (fail-open)
  const et = argAll(args, '--enabled-tools');
  assert.ok(et.length > 0, 'S3-B : --enabled-tools présent malgré le toolset entièrement invalide (pas de fail-open)');
  assert.deepEqual(et, [...NATIVE_READONLY_TOOLS], 'S3-B : --enabled-tools restrictif = NATIVE_READONLY_TOOLS seuls');
  assert.ok(!et.includes('*vcw_*') && !et.some((x) => x.startsWith('vcwx_')), 'aucun glob large ni outil custom dans le fail-closed');
  // le serveur a loggué le fail-closed (logger injecté via resolveSessionRunOptions n'est pas câblé ici,
  // mais le flag toolsetFailClosed alimente toolsets=10 dans le log « run options »)
  const slog = fs.readFileSync(serverLogFile, 'utf8');
  assert.ok(slog.includes('source=telegram') && slog.includes('policy=ask'));
  assert.ok(slog.includes('toolsets=' + NATIVE_READONLY_TOOLS.length), 'log « run options » : toolsets fail-closed comptés');
});

test('S3-A (intégration) — job cron via ensureSession : session source « cron » + approvalPolicy null + spawn « --approval-policy ask » (platformApprovals.cron)', async () => {
  const job = await api('POST', '/api/cron', {
    name: 's3-e2e-cron', prompt: 'rappel s3 e2e cron', schedule: { kind: 'interval', everySec: 3600 }, enabled: false,
  });
  assert.equal(job.status, 201, job.text);
  const jid = job.json.job.id;
  const run = await api('POST', `/api/cron/${jid}/run`, {});
  assert.equal(run.status, 202, run.text);
  const sid = run.json.sessionId;
  const g = await api('GET', `/api/sessions/${sid}`);
  assert.equal(g.json.session.source, 'cron', 'F3 : ensureSession pose source=cron');
  assert.equal(g.json.session.approvalPolicy, null, 'F3 : ensureSession ne fige pas approvalPolicy');
  assert.ok(await waitRunDone(sid), 'run cron terminé');
  const args = spawnWithPrompt('rappel s3 e2e cron');
  assert.equal(argValue(args, '--approval-policy'), 'ask', 'F3 : platformApprovals.cron appliqué au spawn (vrai chemin ensureSession)');
  assert.deepEqual(argAll(args, '--enabled-tools'), [], 'pas de platformToolsets.cron → aucun --enabled-tools');
  const slog = fs.readFileSync(serverLogFile, 'utf8');
  assert.ok(slog.includes('source=cron'));
});

test('S3-C (intégration) — livraison cron gatée INDÉPENDAMMENT de enabled : chat approuvé + plateforme OFF → sendMessage ; chat révoqué + plateforme OFF → AUCUN sendMessage + audit « delivery-gate »', async () => {
  // la plateforme telegram n'est PAS activée (pas de toggle ; gateway.json enabled:false) :
  // le gate de livraison doit quand même s'appliquer (état du pairing, pas live)
  const st = await api('GET', '/api/gateway/status');
  assert.equal(st.json.telegram.configured, true, 'plateforme telegram configurée (mock)');
  assert.equal(st.json.telegram.enabled, false, 'plateforme désactivée pour ce test');

  // --- chat approuvé → la livraison cron PASSE même plateforme off (positive control) ---
  const ap = await api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: TG_CHAT });
  assert.equal(ap.status, 200, ap.text);
  const job = await api('POST', '/api/cron', {
    name: 's3-e2e-deliver', prompt: 'rappel s3 livraison', schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: TG_CHAT }, enabled: false,
  });
  assert.equal(job.status, 201, job.text);
  const jid = job.json.job.id;
  assert.equal((await api('POST', `/api/cron/${jid}/run`, {})).status, 202);
  assert.ok(await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jid}/executions`);
    return r.status === 200 && r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  }), 'run cron terminé (done)');
  const gotOk = await waitFor(() => tgSent.some((m) => String(m.chat_id) === TG_CHAT && /rappel s3 livraison/.test(String(m.text || ''))));
  assert.ok(gotOk, 'chat approuvé + plateforme OFF → la livraison cron EST envoyée (gate = état du pairing)');

  // --- révocation → plateforme toujours OFF → la livraison est BLOQUÉE + audité ---
  const before = tgSent.filter((m) => String(m.chat_id) === TG_CHAT).length;
  const del = await api('DELETE', `/api/pairing/approved/telegram/${TG_CHAT}`);
  assert.equal(del.status, 200, del.text);
  assert.equal((await api('POST', `/api/cron/${jid}/run`, {})).status, 202);
  assert.ok(await waitFor(async () => {
    const r = await api('GET', `/api/cron/${jid}/executions`);
    return r.status === 200 && r.json.executions.length >= 2 && r.json.executions[0].status === 'done';
  }), '2e run cron terminé (done)');
  await new Promise((r) => setTimeout(r, 800)); // laisser le hook de livraison passer
  const after = tgSent.filter((m) => String(m.chat_id) === TG_CHAT).length;
  assert.equal(after, before, 'S3-C : chat RÉVOQUÉ + plateforme DÉSACTIVÉE → AUCUN sendMessage de livraison cron (gate indépendant de enabled)');
  const audit = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.ok(audit.includes('delivery-gate'), 'drop audité « delivery-gate »');
  assert.ok(audit.includes(`telegram:${TG_CHAT}`), 'audit = clé platform:chatId uniquement');
  assert.ok(!audit.includes('rappel s3 livraison'), 'jamais de contenu de message dans l\'audit');
});
