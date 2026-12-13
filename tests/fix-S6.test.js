// tests/fix-S6.test.js — correctif F6 (faille S6, audit 2026-12-12 §1 S6 / §5 F6) + résidu S4.
//
// F6 : le contenu reçu par la messagerie ne doit plus pouvoir écrire dans la mémoire/SOUL d'un
// AUTRE profil ni lire toutes les sessions depuis n'importe quel canal.
// 1. Le serveur pose le contexte du run en env au spawn de vibe / vibe-acp (runContextEnv de
//    src/core/vibe-acp.js, utilisé par src/core/vibe.js pont headless et src/core/vibe-acp.js pont
//    ACP) : VCW_RUN_PROFILE (profil actif de la session), VCW_RUN_SOURCE ('web' |
//    'gateway:<platform>:<chatId>' | 'cron:<jobId>' | autre), VCW_RUN_CHAT (roomId si gateway).
//    Ces variables sont HÉRITÉES par le pont MCP stdio fils de vibe (src/mcp-tools-server.js).
// 2. Dans le pont, en contexte de run (VCW_RUN_SOURCE défini) :
//    - vcw_memory_write / vcw_soul_read / vcw_memory_read : profile forcé à VCW_RUN_PROFILE
//      (paramètre ignoré en lecture) ; écriture vers un autre profil → erreur explicite ; run sans
//      profil actif → écriture refusée (lecture seule) ;
//    - vcw_sessions_search / vcw_sessions_read / vcw_sessions_fork : 'gateway:<pf>:<chat>' →
//      seules les sessions de la même room (même gateway + chatId, via data/gateway.json) ;
//      'cron:<jobId>' → sessions du même job ; 'web' → accès complet (comportement actuel) ;
//      autre source → même source uniquement. Hors contexte de run (pont standalone) →
//      comportement historique inchangé.
// 3. S6b (résidus relecteur verify-S3S6) — en contexte de run, scoping aussi de :
//    - vcw_profile_memory : name forcé à VCW_RUN_PROFILE (comme vcw_memory_read) ;
//    - vcw_memory_search : boucle restreinte à [VCW_RUN_PROFILE] (sans profil actif et source
//      non-web → aucun profil, fail-closed) ;
//    - vcw_sessions_fork : même garde allowedSessionIds que vcw_sessions_read (fork hors
//      périmètre refusé) ;
//    - vcw_skill_write : refusé quand la source du run n'est pas 'web' (empoisonnement
//      persistant cross-profils interdit depuis gateway/cron/système ; web admin OK) ;
//    - vcw_delegate : agent différent de VCW_RUN_PROFILE refusé.
// 4. S6c (verify-wave7) — les LECTEURS mémoire (vcw_memory_read / vcw_soul_read /
//    vcw_profile_memory) restaient lisibles cross-profils quand le run a un contexte MAIS pas
//    de profil actif (ex. autotitle : VCW_RUN_SOURCE='system:autotitle' sans VCW_RUN_PROFILE,
//    prompt construit depuis le contenu de la conversation → un expéditeur de room pouvait lire
//    les mémoires de tous les profils). Correctif fail-closed : HAS_RUN_CTX && source !== 'web'
//    && !RUN_PROFILE → isError explicite (même règle que vcw_memory_search) ; source « web »
//    sans profil → accès complet conservé (admin) ; run avec profil → forcé à VCW_RUN_PROFILE
//    (inchangé).
//
// Résidu S4 (verify-S4 finding 1) — dans tools/call, les outils NATIFS vcw_* sont résolus AVANT
// toute résolution custom/alias ; l'alias vcw_<name>→vcwx_<name> est refusé si <name> est un nom
// natif (voir tests/fix-S4.test.js pour le test shadow + la denylist de noms à la création).
//
// Méthode : tests unitaires de runContextEnv + pont MCP RÉEL (process fils) spawné avec les env de
// run + intégration (vrai serveur booté en process fils, faux binaires vibe/vibe-acp qui dumpent
// leur env — AUCUN vrai run vibe). Sessions construites via les vrais chemins (POST /api/sessions,
// POST /api/gateway/telegram/chats → ensureRoom, POST /api/cron + /run → ensureSession).
// Ports aléatoires 17000–17499 avec retry (contrat §49.1). Données en répertoires temporaires.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S6.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runContextEnv } from '../src/core/vibe-acp.js';
import { openStateDb } from '../src/core/db.js';
import { migrateSessionsJson } from '../src/core/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'S'.repeat(32);

/* ================= partie 1 : unitaire — runContextEnv (src/core/vibe-acp.js) ================= */

test('F6 (unit) — runContextEnv : web / gateway+room / cron / source explicite / renfort opts', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s6-unit-'));
  try {
    const dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'gateway.json'),
      JSON.stringify({ telegram: { chats: { '123': { sessionId: 's-tg' } } } }),
      { mode: 0o600 }
    );
    const config = { dataDir };
    // F15/B12 — runContextEnv pose aussi VCW_RUN_SESSION (id de la session, F15) et
    // VCW_RUN_WORKDIR (workdir absolu de la session) quand la session les a — voir
    // tests/fix-p3f15.test.js pour le détail.
    // session web avec profil
    assert.deepEqual(runContextEnv({ id: 's-web', profile: 'neo' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'web',
      VCW_RUN_SESSION: 's-web',
    });
    // session web avec agent seul (agent non profil) → profil = agent
    assert.deepEqual(runContextEnv({ id: 's-web2', agent: 'neo' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'web',
      VCW_RUN_SESSION: 's-web2',
    });
    // session gateway telegram mappée à la room 123 → source gateway:telegram:123 + VCW_RUN_CHAT
    assert.deepEqual(runContextEnv({ id: 's-tg', gateway: 'telegram', agent: 'neo' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'gateway:telegram:123',
      VCW_RUN_CHAT: '123',
      VCW_RUN_SESSION: 's-tg',
    });
    // gateway sans room retrouvée → pas de chatId (le pont fail-closed alors)
    assert.deepEqual(runContextEnv({ id: 's-x', gateway: 'discord' }, config), { VCW_RUN_SOURCE: 'gateway:discord', VCW_RUN_SESSION: 's-x' });
    // cron → cron:<jobId>
    assert.deepEqual(runContextEnv({ id: 's-c', cronJobId: 'job-1' }, config), { VCW_RUN_SOURCE: 'cron:job-1', VCW_RUN_SESSION: 's-c' });
    // renfort via opts (gateway.js passe opts.gateway) quand la session n'a pas le champ
    assert.deepEqual(runContextEnv({ id: 's-tg' }, config, { gateway: 'telegram' }), {
      VCW_RUN_SOURCE: 'gateway:telegram:123',
      VCW_RUN_CHAT: '123',
      VCW_RUN_SESSION: 's-tg',
    });
    assert.deepEqual(runContextEnv({ id: 's-c2' }, config, { cronJobId: 'job-9' }), { VCW_RUN_SOURCE: 'cron:job-9', VCW_RUN_SESSION: 's-c2' });
    // rien → web, pas de profil (VCW_RUN_SOURCE toujours posé = marqueur de contexte de run)
    assert.deepEqual(runContextEnv({ id: 's-2' }, config), { VCW_RUN_SOURCE: 'web', VCW_RUN_SESSION: 's-2' });
    // valeurs invalides nettoyées : contrôle retiré puis revalidé ('tel\negram' → 'telegram',
    // plateforme valide mais sans room pour s-3 → pas de chatId) ; profile '../etc' hors RE_ID → ignoré
    assert.deepEqual(runContextEnv({ id: 's-3', gateway: 'tel\negram', profile: '../etc' }, config), { VCW_RUN_SOURCE: 'gateway:telegram', VCW_RUN_SESSION: 's-3' });
    // gateway vraiment invalide (hors RE_RUN_PLATFORM) → repli web
    assert.deepEqual(runContextEnv({ id: 's-4', gateway: 'Tel!!' }, config), { VCW_RUN_SOURCE: 'web', VCW_RUN_SESSION: 's-4' });
    // F15 — workdir absolu de la session → VCW_RUN_WORKDIR ; workdir relatif → omis
    assert.deepEqual(runContextEnv({ id: 's-w', workdir: '/abs/projet' }, config), { VCW_RUN_SOURCE: 'web', VCW_RUN_SESSION: 's-w', VCW_RUN_WORKDIR: '/abs/projet' });
    assert.deepEqual(runContextEnv({ id: 's-w2', workdir: 'relatif' }, config), { VCW_RUN_SOURCE: 'web', VCW_RUN_SESSION: 's-w2' });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/* ================= partie 2 : pont MCP réel spawné AVEC le contexte de run ================= */

// Session JSON-RPC stdio avec le VRAI pont MCP, env de run passée en extra. Renvoie { responses, stderr }.
function mcpSession({ dataDir, homeDir, home, vibeHome }, runEnv, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        VIBE_HOME: vibeHome,
        VIBECODEWEB_DATA_DIR: dataDir,
        VIBECODEWEB_HOME_DIR: homeDir,
        ...runEnv,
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

// Environnement de test pour le pont : dataDir (sessions.json + gateway.json), homeDir (profils)
function pontEnv(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s6-pont-'));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dataDir = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  const home = base;
  const vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(vibeHome, '.vibe', 'skills'), { recursive: true }); // base inscriptible de vcw_skill_write
  // 2 profils : neo (profil du run) et autre
  for (const p of ['neo', 'autre']) {
    const dir = path.join(homeDir, 'profiles', p);
    fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.toml'), `display_name = "${p}"\ndescription = "t"\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'memory', 'MEMORY.md'), `# mem ${p}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `soul ${p}\n`, { mode: 0o600 });
  }
  // sessions : web, telegram (room 123), discord (room 999), cron (job-1) — chacune avec un marker
  fs.writeFileSync(
    path.join(dataDir, 'sessions.json'),
    JSON.stringify([
      { id: 's-web', title: 'web s6', kind: 'vibe', entries: [{ role: 'user', text: 's6marker web secret', ts: 1 }] },
      { id: 's-tg', title: 'telegram: 123', kind: 'vibe', gateway: 'telegram', profile: 'neo', entries: [{ role: 'user', text: 's6marker tg ok', ts: 2 }] },
      { id: 's-dc', title: 'discord: 999', kind: 'vibe', gateway: 'discord', entries: [{ role: 'user', text: 's6marker dc secret', ts: 3 }] },
      { id: 's-cron', title: 'cron: s6', kind: 'vibe', cronJobId: 'job-1', entries: [{ role: 'user', text: 's6marker cron ok', ts: 4 }] },
    ]),
    { mode: 0o600 }
  );
  // P2.9 : le pont travaille sur state.db — migre le fixture JSON vers la base (sessions.json est renommé)
  const dbFix = openStateDb(dataDir);
  migrateSessionsJson(dataDir, dbFix, { info() {}, warn() {}, error() {} });
  dbFix.close();
  // mapping rooms → sessions (comme data/gateway.json persisté par ensureRoom)
  // (roomA partage la session s-tg : utilisée par les tests S6b avec VCW_RUN_SOURCE=gateway:telegram:roomA)
  fs.writeFileSync(
    path.join(dataDir, 'gateway.json'),
    JSON.stringify({
      telegram: { enabled: true, chats: { '123': { sessionId: 's-tg', title: 'telegram: 123' }, roomA: { sessionId: 's-tg', title: 'roomA' } } },
      discord: { enabled: true, chats: { '999': { sessionId: 's-dc', title: 'discord: 999' } } },
    }),
    { mode: 0o600 }
  );
  return { base, dataDir, homeDir, home, vibeHome };
}

const callR = (responses, i) => {
  const r = responses.find((x) => x.id === i);
  assert.ok(r && r.result, 'réponse pont id ' + i);
  return { isError: !!r.result.isError, text: r.result.content[0].text };
};

test('F6 — pont en contexte gateway:telegram:123 + profil neo : mémoire scopée au profil du run, sessions scopées à la room', async (t) => {
  const env = pontEnv(t);
  const runEnv = { VCW_RUN_PROFILE: 'neo', VCW_RUN_SOURCE: 'gateway:telegram:123', VCW_RUN_CHAT: '123' };
  const { responses, stderr } = await mcpSession(env, runEnv, [
    { name: 'vcw_memory_write', args: { profile: 'autre', content: 'pirate' } },                 // 1 → erreur explicite
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 's6 memo neo' } },               // 2 → P4.5 : pending (source gateway soumise à validation)
    { name: 'vcw_memory_write', args: { profile: 'neo', kind: 'soul', content: 'soul s6 v2' } }, // 3 → P4.5 : pending
    { name: 'vcw_memory_read', args: { profile: 'autre' } },                                     // 4 → forcé à neo
    { name: 'vcw_soul_read', args: { profile: 'autre' } },                                       // 5 → forcé à neo
    { name: 'vcw_sessions_read', args: { sessionId: 's-web' } },                                 // 6 → hors périmètre
    { name: 'vcw_sessions_read', args: { sessionId: 's-dc' } },                                  // 7 → hors périmètre (autre room)
    { name: 'vcw_sessions_read', args: { sessionId: 's-cron' } },                                // 8 → hors périmètre (cron)
    { name: 'vcw_sessions_read', args: { sessionId: 's-tg' } },                                // 9 → OK (même room)
    { name: 'vcw_sessions_search', args: { q: 's6marker' } },                                    // 10 → seul s-tg visible
  ]);

  /* mémoire : écriture vers un autre profil → erreur explicite */
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, true, r1.text);
  assert.match(r1.text, /refusée/, 'écriture vers un autre profil refusée explicitement');
  assert.match(r1.text, /neo/, 'le message nomme le profil actif du run');
  // le profil « autre » n'a PAS été modifié
  assert.equal(fs.readFileSync(path.join(env.homeDir, 'profiles', 'autre', 'memory', 'MEMORY.md'), 'utf8'), '# mem autre\n');

  /* mémoire : écriture vers le profil du run → P4.5 : source gateway soumise à validation →
   * EN ATTENTE (memory_pending), RIEN sur disque tant que pas approuvé */
  const r2 = callR(responses, 2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, /EN ATTENTE D'APPROBATION/, 'écriture gateway → pending P4.5 (pas d\'écriture directe)');
  assert.equal(fs.readFileSync(path.join(env.homeDir, 'profiles', 'neo', 'memory', 'MEMORY.md'), 'utf8'), '# mem neo\n', 'rien écrit sur disque tant que pas approuvé');
  const r3 = callR(responses, 3);
  assert.equal(r3.isError, false, r3.text);
  assert.match(r3.text, /EN ATTENTE D'APPROBATION/);
  assert.equal(fs.readFileSync(path.join(env.homeDir, 'profiles', 'neo', 'SOUL.md'), 'utf8'), 'soul neo\n', 'SOUL.md inchangé tant que pas approuvé');
  // les 2 écritures sont bien en file dans state.db (memory_pending)
  const dbP = openStateDb(env.dataDir);
  const pendRows = dbP.prepare("SELECT kind, action, profile FROM memory_pending WHERE profile = 'neo' ORDER BY created_at").all();
  dbP.close();
  assert.equal(pendRows.length, 2, '2 lignes memory_pending (memory add + soul add)');
  assert.deepEqual(pendRows.map((r) => r.kind), ['memory', 'soul']);
  assert.ok(pendRows.every((r) => r.action === 'add'));

  /* lectures : paramètre profile IGNORÉ, forcé à VCW_RUN_PROFILE */
  const r4 = callR(responses, 4);
  assert.equal(r4.isError, false, r4.text);
  assert.equal(JSON.parse(r4.text).profile, 'neo', 'vcw_memory_read profile=autre → lit neo (paramètre forcé)');
  const r5 = callR(responses, 5);
  assert.equal(r5.isError, false, r5.text);
  assert.equal(JSON.parse(r5.text).profile, 'neo', 'vcw_soul_read profile=autre → lit neo');
  assert.match(JSON.parse(r5.text).content, /soul neo/, 'SOUL.md relu = contenu disque (l\'écriture pending n\'a pas touché le disque)');

  /* sessions : hors room → erreur explicite ; même room → OK */
  for (const [i, sid] of [[6, 's-web'], [7, 's-dc'], [8, 's-cron']]) {
    const r = callR(responses, i);
    assert.equal(r.isError, true, `read ${sid} → isError`);
    assert.match(r.text, /hors du périmètre/, `read ${sid} : message explicite`);
  }
  const r9 = callR(responses, 9);
  assert.equal(r9.isError, false, r9.text);
  assert.match(r9.text, /s6marker tg ok/, 'session de la même room lisible');

  /* search : restreint à la room (les markers web/discord ne fuient pas) */
  const r10 = callR(responses, 10);
  assert.equal(r10.isError, false, r10.text);
  assert.match(r10.text, /s6marker tg ok/, 'hit de la même room présent');
  assert.ok(!r10.text.includes('s6marker web secret'), 'PAS de hit de la session web');
  assert.ok(!r10.text.includes('s6marker dc secret'), 'PAS de hit de la session discord');
  assert.match(r10.text, /restreint/, 'le header mentionne la restriction de périmètre');
  assert.ok(stderr.length >= 0);
});

test('F6/S6c — pont en contexte gateway sans profil actif (VCW_RUN_SOURCE seul) : écriture refusée (lecture seule), lecteurs mémoire fail-closed ; sessions toujours scopées', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'gateway:telegram:123' }, [
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 'x' } },  // 1 → refusée (pas de profil de run)
    { name: 'vcw_memory_read', args: { profile: 'neo' } },                // 2 → isError (fail-closed S6c)
    { name: 'vcw_soul_read', args: { profile: 'neo' } },                  // 3 → isError (fail-closed S6c)
    { name: 'vcw_profile_memory', args: { name: 'neo' } },                // 4 → isError (fail-closed S6c)
    { name: 'vcw_sessions_read', args: { sessionId: 's-tg' } },           // 5 → OK (même room)
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, true, r1.text);
  assert.match(r1.text, /lecture seule|pas de profil actif/i, r1.text);
  for (const i of [2, 3, 4]) {
    const r = callR(responses, i);
    assert.equal(r.isError, true, `lecteur mémoire #${i} → isError (fail-closed S6c, source non-web sans profil)`);
    assert.match(r.text, /pas de profil actif/, `lecteur mémoire #${i} : message explicite`);
    assert.match(r.text, /fail-closed|S6c/, `lecteur mémoire #${i} : message explicite`);
    assert.ok(!r.text.includes('# mem neo') && !r.text.includes('soul neo'), `lecteur mémoire #${i} : aucun contenu de profil divulgué`);
  }
  assert.equal(callR(responses, 5).isError, false, 'sessions : le scoping room est indépendant (s-tg OK)');
});

/* ================= S6c (verify-wave7) — lecteurs mémoire fail-closed quand run-ctx SANS profil =================
 * Le relecteur a prouvé que vcw_memory_read / vcw_soul_read / vcw_profile_memory restaient
 * lisibles cross-profils quand le run a un contexte MAIS pas de profil actif : ex. le mini-run
 * autotitle spawné avec VCW_RUN_SOURCE='system:autotitle' sans VCW_RUN_PROFILE, dont le prompt
 * vient du contenu de la conversation → un expéditeur de room peut lire les mémoires de tous les
 * profils. Correctif : HAS_RUN_CTX && source !== 'web' && !RUN_PROFILE → isError (fail-closed,
 * même règle que vcw_memory_search) ; web sans profil → accès complet (admin) ; run avec profil
 * → forcé à RUN_PROFILE (déjà fait). */

test('S6c — pont spawné comme le mini-run autotitle (VCW_RUN_SOURCE=system:autotitle, SANS VCW_RUN_PROFILE) : les 3 lecteurs mémoire → isError fail-closed', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'system:autotitle' }, [
    { name: 'vcw_memory_read', args: { profile: 'autre' } },     // 1 → isError
    { name: 'vcw_memory_read', args: { profile: 'neo', kind: 'soul' } }, // 2 → isError
    { name: 'vcw_soul_read', args: { profile: 'autre' } },       // 3 → isError
    { name: 'vcw_profile_memory', args: { name: 'autre' } },     // 4 → isError
    { name: 'vcw_memory_search', args: { q: 'mem' } },           // 5 → aucune occurrence (fail-closed, cohérent)
  ]);
  for (const i of [1, 2, 3, 4]) {
    const r = callR(responses, i);
    assert.equal(r.isError, true, `lecteur #${i} → isError en run-ctx sans profil, source non-web`);
    assert.match(r.text, /refusée/, `lecteur #${i} : message explicite`);
    assert.match(r.text, /pas de profil actif/, `lecteur #${i} : le message explique l'absence de profil actif`);
    assert.match(r.text, /system:autotitle/, `lecteur #${i} : le message nomme la source du run`);
    assert.ok(!r.text.includes('# mem autre') && !r.text.includes('soul autre') && !r.text.includes('# mem neo'), `lecteur #${i} : AUCUN contenu de profil divulgué`);
  }
  const r5 = callR(responses, 5);
  assert.equal(r5.isError, false, r5.text);
  assert.match(r5.text, /Aucune occurrence/, 'memory_search reste fail-closed (aucun profil) — cohérence S6c');
  assert.ok(!r5.text.includes('[neo/memory') && !r5.text.includes('[autre/memory'), 'aucun hit de profil');
});

test('S6c — même source system:autotitle AVEC VCW_RUN_PROFILE=neo : les 3 lecteurs → OK, forcés au profil du run', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'system:autotitle', VCW_RUN_PROFILE: 'neo' }, [
    { name: 'vcw_memory_read', args: { profile: 'autre' } },  // 1 → OK, lit neo (paramètre forcé)
    { name: 'vcw_soul_read', args: { profile: 'autre' } },    // 2 → OK, lit neo
    { name: 'vcw_profile_memory', args: { name: 'autre' } },  // 3 → OK, lit neo
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.equal(JSON.parse(r1.text).profile, 'neo', 'vcw_memory_read profile=autre → forcé à neo');
  assert.match(JSON.parse(r1.text).content, /# mem neo/);
  const r2 = callR(responses, 2);
  assert.equal(r2.isError, false, r2.text);
  assert.equal(JSON.parse(r2.text).profile, 'neo', 'vcw_soul_read profile=autre → forcé à neo');
  assert.match(JSON.parse(r2.text).content, /soul neo/);
  assert.ok(!JSON.parse(r2.text).content.includes('soul autre'), 'SOUL du profil « autre » jamais lu');
  const r3 = callR(responses, 3);
  assert.equal(r3.isError, false, r3.text);
  assert.match(r3.text, /# Profil neo/, 'vcw_profile_memory name=autre → forcé à neo');
  assert.ok(!r3.text.includes('# mem autre') && !r3.text.includes('soul autre'), 'contenu du profil « autre » jamais lu');
});

test('S6c — source web SANS VCW_RUN_PROFILE : les 3 lecteurs → OK, accès complet conservé (admin)', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'web' }, [
    { name: 'vcw_memory_read', args: { profile: 'autre' } },  // 1 → OK (web = admin, accès complet)
    { name: 'vcw_soul_read', args: { profile: 'autre' } },    // 2 → OK
    { name: 'vcw_profile_memory', args: { name: 'autre' } },  // 3 → OK
    { name: 'vcw_memory_read', args: { profile: 'neo' } },    // 4 → OK
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, 'web sans profil : vcw_memory_read reste autorisé (comportement admin conservé)');
  assert.equal(JSON.parse(r1.text).profile, 'autre', 'web sans profil : le paramètre profile est respecté (pas de forçage)');
  assert.match(JSON.parse(r1.text).content, /# mem autre/);
  const r2 = callR(responses, 2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(JSON.parse(r2.text).content, /soul autre/);
  const r3 = callR(responses, 3);
  assert.equal(r3.isError, false, r3.text);
  assert.match(r3.text, /# Profil autre/);
  assert.equal(callR(responses, 4).isError, false);
});

test('F6 — pont en contexte cron:job-1 : sessions du même job uniquement', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'cron:job-1', VCW_RUN_PROFILE: 'neo' }, [
    { name: 'vcw_sessions_read', args: { sessionId: 's-cron' } },  // 1 → OK
    { name: 'vcw_sessions_read', args: { sessionId: 's-tg' } },    // 2 → hors périmètre
    { name: 'vcw_sessions_search', args: { q: 's6marker' } },      // 3 → seul s-cron
    { name: 'vcw_memory_write', args: { profile: 'autre', content: 'x' } }, // 4 → refusée (autre profil)
  ]);
  assert.equal(callR(responses, 1).isError, false);
  assert.equal(callR(responses, 2).isError, true);
  assert.match(callR(responses, 2).text, /hors du périmètre/);
  const r3 = callR(responses, 3);
  assert.match(r3.text, /s6marker cron ok/);
  assert.ok(!r3.text.includes('s6marker tg ok') && !r3.text.includes('s6marker web secret'));
  assert.equal(callR(responses, 4).isError, true);
});

test('F6 — pont en contexte web : sessions en accès complet (comportement actuel), mémoire toujours scopée au profil', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'web', VCW_RUN_PROFILE: 'neo' }, [
    { name: 'vcw_sessions_read', args: { sessionId: 's-web' } },   // 1 → OK
    { name: 'vcw_sessions_read', args: { sessionId: 's-dc' } },    // 2 → OK (web = accès complet)
    { name: 'vcw_sessions_search', args: { q: 's6marker' } },     // 3 → toutes les sessions
    { name: 'vcw_memory_write', args: { profile: 'autre', content: 'x' } }, // 4 → refusée même en web
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 'web memo' } }, // 5 → OK
  ]);
  assert.equal(callR(responses, 1).isError, false);
  assert.equal(callR(responses, 2).isError, false, 'web → accès complet aux sessions (comportement actuel)');
  const r3 = callR(responses, 3);
  assert.match(r3.text, /s6marker web secret/);
  assert.match(r3.text, /s6marker dc secret/);
  assert.ok(!/restreint/.test(r3.text), 'pas de note de restriction en web');
  assert.equal(callR(responses, 4).isError, true, 'écriture vers un autre profil refusée même depuis le web');
  assert.equal(callR(responses, 5).isError, false);
});

test('F6 — pont SANS contexte de run (standalone, tests) : comportement historique inchangé (rétrocompat)', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, {}, [
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 'standalone ok' } }, // 1 → OK (legacy)
    { name: 'vcw_sessions_read', args: { sessionId: 's-web' } },                    // 2 → OK (accès complet)
  ]);
  assert.equal(callR(responses, 1).isError, false, 'hors run : écriture legacy conservée');
  assert.match(fs.readFileSync(path.join(env.homeDir, 'profiles', 'neo', 'memory', 'MEMORY.md'), 'utf8'), /standalone ok/);
  assert.equal(callR(responses, 2).isError, false);
});

test('F6b — pont en contexte de run gateway:telegram:roomA + profil neo : profile_memory/memory_search scopés, fork hors périmètre refusé, skill_write en pending P4.5 (source non-web), delegate agent≠profil refusé', async (t) => {
  const env = pontEnv(t);
  const runEnv = {
    VCW_RUN_PROFILE: 'neo',
    VCW_RUN_SOURCE: 'gateway:telegram:roomA',
    VCW_RUN_CHAT: 'roomA',
    VIBECODEWEB_VIBE_BIN: '/bin/true', // vcw_delegate autorisé → vrai spawn (/bin/true, exit 0, aucune sortie)
  };
  const { responses } = await mcpSession(env, runEnv, [
    { name: 'vcw_profile_memory', args: { name: 'autre' } },                      // 1 → forcé à neo
    { name: 'vcw_memory_search', args: { q: 'mem' } },                             // 2 → seul le profil neo
    { name: 'vcw_sessions_fork', args: { sessionId: 's-dc' } },                   // 3 → hors périmètre → refusé
    { name: 'vcw_sessions_fork', args: { sessionId: 's-tg' } },                   // 4 → même room → OK
    { name: 'vcw_skill_write', args: { name: 'evil-skill', content: '# x\n' } }, // 5 → P4.5 : pending (source gateway soumise à validation)
    { name: 'vcw_delegate', args: { task: 'sous-tâche test', agent: 'autre' } },// 6 → refusé (agent ≠ profil du run)
    { name: 'vcw_delegate', args: { task: 'sous-tâche test', agent: 'neo' } },   // 7 → autorisé (spawn /bin/true)
  ]);

  /* vcw_profile_memory : name forcé à RUN_PROFILE (comme vcw_memory_read) */
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, false, r1.text);
  assert.match(r1.text, /# Profil neo/, 'name=autre → lecture du profil actif du run (neo)');
  assert.ok(!r1.text.includes('soul autre') && !r1.text.includes('# mem autre'), 'contenu du profil « autre » jamais lu');

  /* vcw_memory_search : boucle sur les profils restreinte à [RUN_PROFILE] */
  const r2 = callR(responses, 2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, /\[neo\/memory\/MEMORY\.md\]/, 'hit du profil du run présent');
  assert.ok(!r2.text.includes('[autre/memory/MEMORY.md]'), 'aucun hit du profil « autre »');

  /* vcw_sessions_fork : même garde allowedSessionIds que vcw_sessions_read */
  const r3 = callR(responses, 3);
  assert.equal(r3.isError, true, r3.text);
  assert.match(r3.text, /hors du périmètre/, 'fork d’une session hors room → erreur explicite');
  const r4 = callR(responses, 4);
  assert.equal(r4.isError, false, r4.text);
  assert.match(r4.text, /Session forké/, 'fork dans le périmètre (même room) → OK');
  const dbAfter = openStateDb(env.dataDir);
  const forked = dbAfter.prepare("SELECT id, title FROM sessions WHERE title LIKE '%fork%'").all();
  dbAfter.close();
  assert.ok(forked.length >= 1, 'le fork est bien persisté dans state.db');

  /* vcw_skill_write : depuis une source non-web → P4.5 : EN ATTENTE de validation (memory_pending
   * kind=skill), aucune écriture disque (anti-empoisonnement persistant cross-profils) */
  const r5 = callR(responses, 5);
  assert.equal(r5.isError, false, r5.text);
  assert.match(r5.text, /EN ATTENTE D'APPROBATION/, 'skill depuis gateway → pending P4.5');
  assert.match(r5.text, /kind=skill/);
  assert.ok(!fs.existsSync(path.join(env.vibeHome, '.vibe', 'skills', 'evil-skill')), 'aucune skill écrite sur disque tant que pas approuvée');
  const dbS = openStateDb(env.dataDir);
  const skillPend = dbS.prepare("SELECT kind, action FROM memory_pending WHERE kind = 'skill'").all();
  dbS.close();
  assert.equal(skillPend.length, 1, '1 ligne memory_pending kind=skill action=write_skill');
  assert.equal(skillPend[0].action, 'write_skill');

  /* vcw_delegate : agent !== RUN_PROFILE → refusé ; agent = RUN_PROFILE → autorisé */
  const r6 = callR(responses, 6);
  assert.equal(r6.isError, true, r6.text);
  assert.match(r6.text, /refusée/, r6.text);
  assert.match(r6.text, /neo/, 'le message nomme l’agent/profil actif du run');
  const r7 = callR(responses, 7);
  assert.equal(r7.isError, false, r7.text);
  assert.doesNotMatch(r7.text, /refusée/, 'délégation vers le profil du run non refusée (spawn /bin/true → terminé sans réponse textuelle)');
});

test('F6b — contexte de run SANS profil (source non-web) : memory_search fail-closed (aucun profil), skill_write en pending P4.5 ; source « web » : skill_write autorisé (admin)', async (t) => {
  const env = pontEnv(t);
  // (a) gateway:telegram:roomA sans VCW_RUN_PROFILE
  const g = await mcpSession(env, { VCW_RUN_SOURCE: 'gateway:telegram:roomA', VCW_RUN_CHAT: 'roomA' }, [
    { name: 'vcw_memory_search', args: { q: 'mem' } },                 // 1 → aucune occurrence (fail-closed)
    { name: 'vcw_skill_write', args: { name: 'evil2', content: 'x' } }, // 2 → P4.5 : pending (source non-web soumise à validation)
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 'x' } }, // 3 → refusé (lecture seule, déjà couvert en F6)
  ]);
  const g1 = callR(g.responses, 1);
  assert.equal(g1.isError, false, g1.text);
  assert.match(g1.text, /Aucune occurrence/, 'sans profil actif : aucune mémoire de profil lisible (fail-closed)');
  assert.ok(!g1.text.includes('[neo/memory') && !g1.text.includes('[autre/memory'), 'aucun hit de profil');
  const g2 = callR(g.responses, 2);
  assert.equal(g2.isError, false, g2.text);
  assert.match(g2.text, /EN ATTENTE D'APPROBATION/, 'skill_write sans profil hors web → pending P4.5 (pas d\'écriture directe)');
  assert.ok(!fs.existsSync(path.join(env.vibeHome, '.vibe', 'skills', 'evil2')), 'aucune skill écrite sur disque');
  assert.equal(callR(g.responses, 3).isError, true);
  // (b) source web + profil neo → skill_write autorisé (admin)
  const w = await mcpSession(env, { VCW_RUN_SOURCE: 'web', VCW_RUN_PROFILE: 'neo' }, [
    { name: 'vcw_skill_write', args: { name: 'ma-skill', description: 'skill test', content: '# skill\n\ncorps\n' } }, // 1 → OK
  ]);
  const w1 = callR(w.responses, 1);
  assert.equal(w1.isError, false, w1.text);
  const skillFile = path.join(env.vibeHome, '.vibe', 'skills', 'ma-skill', 'SKILL.md');
  assert.ok(fs.existsSync(skillFile), 'skill écrite en contexte web (admin)');
  assert.match(fs.readFileSync(skillFile, 'utf8'), /corps/);
});

/* ================= partie 3 : intégration — env posées au spawn par vibe.js / vibe-acp.js ================= */

let base, vibeHome, homeDir, dataDir, stubLog, acpStubLog, serverLogFile, server;
let PORT, BASE;

function serverEnv(stub, acpStub, mode) {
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
    VIBECODEWEB_VIBE_ACP_BIN: acpStub || '/bin/false',
    VIBECODEWEB_VIBE_MODE: mode,
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_STUB_LOG: stubLog,
    VIBECODEWEB_ACP_STUB_LOG: acpStubLog,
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

function stubEnvs() {
  if (!fs.existsSync(stubLog)) return [];
  return fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function acpEnvs() {
  if (!fs.existsSync(acpStubLog)) return [];
  return fs.readFileSync(acpStubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function spawnEnvFor(marker) {
  const hits = stubEnvs().filter((e) => {
    const i = e.args.indexOf('-p');
    return i >= 0 && String(e.args[i + 1]).includes(marker);
  });
  assert.ok(hits.length > 0, `aucun spawn stub avec -p contenant ${JSON.stringify(marker)} ; log=${JSON.stringify(stubEnvs()).slice(0, 400)}`);
  return hits[hits.length - 1].env;
}

// boot du serveur avec retry sur port aléatoire dans 17000-17499 (contrat §49.1)
async function bootServerRetry(stub, acpStub, mode) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    PORT = 17000 + Math.floor(Math.random() * 500);
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(stub, acpStub, mode), stdio: ['ignore', 'pipe', 'pipe'] });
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
}

// faux binaire vibe (headless) : dump { args, env: VCW_RUN_* } + 1 entry assistant, exit 0
function writeHeadlessStub(file) {
  fs.writeFileSync(
    file,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-test\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") { process.stdout.write("Usage: vibe [OPTIONS]\\n  -p, --prompt <PROMPT>\\n"); process.exit(0); }\n' +
      'try {\n' +
      '  fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify({ args, env: {\n' +
      '    VCW_RUN_PROFILE: process.env.VCW_RUN_PROFILE, VCW_RUN_SOURCE: process.env.VCW_RUN_SOURCE, VCW_RUN_CHAT: process.env.VCW_RUN_CHAT } }) + "\\n");\n' +
      '} catch {}\n' +
      'const i = args.indexOf("-p");\n' +
      'const p = i >= 0 ? String(args[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
}

// faux binaire vibe-acp (pont ACP) : dump l'env VCW_RUN_* puis répond au protocole ACP minimal
function writeAcpStub(file) {
  fs.writeFileSync(
    file,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp stub 1.0\\n"); process.exit(0); }\n' +
      'try { fs.appendFileSync(process.env.VIBECODEWEB_ACP_STUB_LOG, JSON.stringify({\n' +
      '  VCW_RUN_PROFILE: process.env.VCW_RUN_PROFILE, VCW_RUN_SOURCE: process.env.VCW_RUN_SOURCE, VCW_RUN_CHAT: process.env.VCW_RUN_CHAT }) + "\\n"); } catch {}\n' +
      'let buf = "";\n' +
      'process.stdin.on("data", (d) => {\n' +
      '  buf += d.toString("utf8");\n' +
      '  let i;\n' +
      '  while ((i = buf.indexOf("\\n")) >= 0) {\n' +
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1);\n' +
      '    if (!line.trim()) continue;\n' +
      '    let m; try { m = JSON.parse(line); } catch { continue; }\n' +
      '    if (m.id === undefined || m.id === null) continue;\n' +
      '    let result = {};\n' +
      '    if (m.method === "initialize") result = { protocolVersion: 1, capabilities: {}, serverInfo: { name: "stub", version: "1" } };\n' +
      '    else if (m.method === "session/new") result = { sessionId: "acp-stub-1" };\n' +
      '    else if (m.method === "session/prompt") result = { stopReason: "end_turn" };\n' +
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");\n' +
      '  }\n' +
      '});\n' +
      'process.stdin.on("end", () => process.exit(0));\n',
    { mode: 0o755 }
  );
}

function setupBase(t) {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s6-e2e-'));
  vibeHome = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHome, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  homeDir = fs.realpathSync(path.join(base, 'home'));
  dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // profil « neo » (existant côté homeDir → utilisable par POST /api/sessions {profile})
  const neoDir = path.join(homeDir, 'profiles', 'neo');
  fs.mkdirSync(path.join(neoDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(neoDir, 'profile.toml'), 'display_name = "Neo"\ndescription = "agent de test"\n', { mode: 0o600 });
  fs.writeFileSync(path.join(neoDir, 'memory', 'MEMORY.md'), '# mem neo\n', { mode: 0o600 });
  fs.writeFileSync(path.join(neoDir, 'SOUL.md'), 'soul neo\n', { mode: 0o600 });
  stubLog = path.join(base, 'stub-spawns.log');
  acpStubLog = path.join(base, 'acp-stub-env.log');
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
}

test('F6 — intégration headless (vibe.js) : env VCW_RUN_* posées au spawn pour web / gateway / cron', async (t) => {
  setupBase(t);
  const stub = path.join(base, 'fake-vibe');
  writeHeadlessStub(stub);
  await bootServerRetry(stub, '/bin/false', 'headless');

  /* 1. session WEB avec profil neo → VCW_RUN_PROFILE=neo, VCW_RUN_SOURCE=web, pas de VCW_RUN_CHAT */
  const created = await api('POST', '/api/sessions', { profile: 'neo' });
  assert.equal(created.status, 201, created.text);
  const sidWeb = created.json.session.id;
  let send = await api('POST', `/api/sessions/${sidWeb}/messages`, { text: 's6 web msg' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sidWeb);
  const envWeb = spawnEnvFor('s6 web msg');
  assert.equal(envWeb.VCW_RUN_PROFILE, 'neo', 'profil actif de la session posé au spawn');
  assert.equal(envWeb.VCW_RUN_SOURCE, 'web');
  assert.equal(envWeb.VCW_RUN_CHAT, undefined, 'pas de VCW_RUN_CHAT en web');

  /* 2. room gateway telegram:123 (vrai chemin ensureRoom via POST /api/gateway/telegram/chats) → source gateway:telegram:123 + chat */
  const chat = await api('POST', '/api/gateway/telegram/chats', { chatId: '123', label: 'room s6' });
  assert.equal(chat.status, 201, chat.text);
  const sidTg = chat.json.chat.sessionId;
  const sessTg = await api('GET', `/api/sessions/${sidTg}`);
  assert.equal(sessTg.json.session.gateway, 'telegram', 'session créée par ensureRoom porte gateway=telegram');
  send = await api('POST', `/api/sessions/${sidTg}/messages`, { text: 's6 tg msg' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sidTg);
  const envTg = spawnEnvFor('s6 tg msg');
  assert.equal(envTg.VCW_RUN_SOURCE, 'gateway:telegram:123', 'source = gateway:<platform>:<chatId> (roomId retrouvé via gateway.json)');
  assert.equal(envTg.VCW_RUN_CHAT, '123', 'VCW_RUN_CHAT = roomId');

  /* 3. job cron (vrai chemin ensureSession via POST /api/cron + /run) → source cron:<jobId> */
  const job = await api('POST', '/api/cron', {
    name: 's6-job', prompt: 's6 cron prompt', schedule: { kind: 'interval', everySec: 3600 }, enabled: false,
  });
  assert.equal(job.status, 201, job.text);
  const jobId = job.json.job.id;
  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202, run.text);
  assert.ok(run.json.sessionId, 'session dédiée créée par ensureSession');
  await waitRunDone(run.json.sessionId);
  const envCron = spawnEnvFor('s6 cron prompt');
  assert.equal(envCron.VCW_RUN_SOURCE, `cron:${jobId}`, 'source = cron:<jobId>');
  assert.equal(envCron.VCW_RUN_CHAT, undefined);
});

test('F6 — intégration ACP (vibe-acp.js) : env VCW_RUN_* posées au spawn du process vibe-acp', async (t) => {
  setupBase(t);
  const stub = path.join(base, 'fake-vibe');
  const acpStub = path.join(base, 'fake-vibe-acp');
  writeHeadlessStub(stub);
  writeAcpStub(acpStub);
  await bootServerRetry(stub, acpStub, 'acp');

  const created = await api('POST', '/api/sessions', { profile: 'neo' });
  assert.equal(created.status, 201, created.text);
  const sid = created.json.session.id;
  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 's6 acp msg' });
  assert.equal(send.status, 202, send.text);
  await waitRunDone(sid);
  const envs = acpEnvs();
  assert.ok(envs.length > 0, 'le stub vibe-acp a dumpé son env');
  const env = envs[envs.length - 1];
  assert.equal(env.VCW_RUN_PROFILE, 'neo', 'VCW_RUN_PROFILE posé au spawn ACP');
  assert.equal(env.VCW_RUN_SOURCE, 'web');
  assert.equal(env.VCW_RUN_CHAT, undefined);
});
