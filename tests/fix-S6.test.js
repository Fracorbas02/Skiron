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
//    - vcw_sessions_search / vcw_sessions_read : 'gateway:<pf>:<chat>' → seules les sessions de
//      la même room (même gateway + chatId, via data/gateway.json) ; 'cron:<jobId>' → sessions
//      du même job ; 'web' → accès complet (comportement actuel) ; autre source → même source
//      uniquement. Hors contexte de run (pont standalone) → comportement historique inchangé.
// 3. vcw_skill_write : inchangé (skills globales par design).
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
    // session web avec profil
    assert.deepEqual(runContextEnv({ id: 's-web', profile: 'neo' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'web',
    });
    // session web avec agent seul (agent non profil) → profil = agent
    assert.deepEqual(runContextEnv({ id: 's-web2', agent: 'neo' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'web',
    });
    // session gateway telegram mappée à la room 123 → source gateway:telegram:123 + VCW_RUN_CHAT
    assert.deepEqual(runContextEnv({ id: 's-tg', gateway: 'telegram', agent: 'neo' }, config), {
      VCW_RUN_PROFILE: 'neo',
      VCW_RUN_SOURCE: 'gateway:telegram:123',
      VCW_RUN_CHAT: '123',
    });
    // gateway sans room retrouvée → pas de chatId (le pont fail-closed alors)
    assert.deepEqual(runContextEnv({ id: 's-x', gateway: 'discord' }, config), { VCW_RUN_SOURCE: 'gateway:discord' });
    // cron → cron:<jobId>
    assert.deepEqual(runContextEnv({ id: 's-c', cronJobId: 'job-1' }, config), { VCW_RUN_SOURCE: 'cron:job-1' });
    // renfort via opts (gateway.js passe opts.gateway) quand la session n'a pas le champ
    assert.deepEqual(runContextEnv({ id: 's-tg' }, config, { gateway: 'telegram' }), {
      VCW_RUN_SOURCE: 'gateway:telegram:123',
      VCW_RUN_CHAT: '123',
    });
    assert.deepEqual(runContextEnv({ id: 's-c2' }, config, { cronJobId: 'job-9' }), { VCW_RUN_SOURCE: 'cron:job-9' });
    // rien → web, pas de profil (VCW_RUN_SOURCE toujours posé = marqueur de contexte de run)
    assert.deepEqual(runContextEnv({ id: 's-2' }, config), { VCW_RUN_SOURCE: 'web' });
    // valeurs invalides nettoyées : contrôle retiré puis revalidé ('tel\negram' → 'telegram',
    // plateforme valide mais sans room pour s-3 → pas de chatId) ; profile '../etc' hors RE_ID → ignoré
    assert.deepEqual(runContextEnv({ id: 's-3', gateway: 'tel\negram', profile: '../etc' }, config), { VCW_RUN_SOURCE: 'gateway:telegram' });
    // gateway vraiment invalide (hors RE_RUN_PLATFORM) → repli web
    assert.deepEqual(runContextEnv({ id: 's-4', gateway: 'Tel!!' }, config), { VCW_RUN_SOURCE: 'web' });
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
  // mapping rooms → sessions (comme data/gateway.json persisté par ensureRoom)
  fs.writeFileSync(
    path.join(dataDir, 'gateway.json'),
    JSON.stringify({
      telegram: { enabled: true, chats: { '123': { sessionId: 's-tg', title: 'telegram: 123' } } },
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
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 's6 memo neo' } },               // 2 → OK
    { name: 'vcw_memory_write', args: { profile: 'neo', kind: 'soul', content: 'soul s6 v2' } }, // 3 → OK (SOUL du profil du run)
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

  /* mémoire : écriture vers le profil du run → OK */
  const r2 = callR(responses, 2);
  assert.equal(r2.isError, false, r2.text);
  assert.match(fs.readFileSync(path.join(env.homeDir, 'profiles', 'neo', 'memory', 'MEMORY.md'), 'utf8'), /s6 memo neo/);
  const r3 = callR(responses, 3);
  assert.equal(r3.isError, false, r3.text);
  assert.match(fs.readFileSync(path.join(env.homeDir, 'profiles', 'neo', 'SOUL.md'), 'utf8'), /soul s6 v2/);

  /* lectures : paramètre profile IGNORÉ, forcé à VCW_RUN_PROFILE */
  const r4 = callR(responses, 4);
  assert.equal(r4.isError, false, r4.text);
  assert.equal(JSON.parse(r4.text).profile, 'neo', 'vcw_memory_read profile=autre → lit neo (paramètre forcé)');
  const r5 = callR(responses, 5);
  assert.equal(r5.isError, false, r5.text);
  assert.equal(JSON.parse(r5.text).profile, 'neo', 'vcw_soul_read profile=autre → lit neo');
  assert.match(JSON.parse(r5.text).content, /soul s6 v2/);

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

test('F6 — pont en contexte gateway sans profil actif (VCW_RUN_SOURCE seul) : écriture refusée (lecture seule), lectures OK', async (t) => {
  const env = pontEnv(t);
  const { responses } = await mcpSession(env, { VCW_RUN_SOURCE: 'gateway:telegram:123' }, [
    { name: 'vcw_memory_write', args: { profile: 'neo', content: 'x' } },  // 1 → refusée (pas de profil de run)
    { name: 'vcw_memory_read', args: { profile: 'neo' } },                // 2 → OK (lecture seule)
    { name: 'vcw_sessions_read', args: { sessionId: 's-tg' } },           // 3 → OK (même room)
  ]);
  const r1 = callR(responses, 1);
  assert.equal(r1.isError, true, r1.text);
  assert.match(r1.text, /lecture seule|pas de profil actif/i, r1.text);
  assert.equal(callR(responses, 2).isError, false);
  assert.equal(callR(responses, 3).isError, false);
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
