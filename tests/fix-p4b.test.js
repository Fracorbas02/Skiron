// tests/fix-p4b.test.js — vague 4b, tâches P4.4 + P4.7 (docs/AUDIT-2026-12-12.md §5) :
// P4.4 — instantané mémoire GELÉ au premier run d'une session ayant un profil, injecté dans le
//        préfixe du prompt (bloc [MEMORY]…[/MEMORY] + [USER]…[/USER], même mécanisme que le SOUL
//        via src/core/runopts.js) QUEL QUE SOIT le workdir (web, gateway, cron) ; le snapshot est
//        capturé UNE FOIS (readDoc depuis src/core/memory.js, lecture seule) et stocké sur la
//        session (session.memorySnapshot { memory, user, at }) → réutilisé tel quel pour les runs
//        suivants, JAMAIS relu depuis le disque. context/AGENTS.md du profil ne contient PLUS la
//        mémoire (simple pointeur) → plus de double injection ; la route PUT memory/:kind qui
//        régénère AGENTS.md continue de fonctionner.
// P4.7 — fin de SESSIONS.md : le hook sessionMemoryHook n'écrit plus rien ; un SESSIONS.md
//        existant est conservé tel quel (lecture seule), jamais supprimé ; le passé est consultable
//        par la recherche FTS (GET /api/sessions/search, filtre profile=…).
//
// TESTS (6) — intégration par les VRAIS chemins : boot du vrai server.js en process fils,
// FAUX binaire vibe headless qui dump son argv + son env VCW_RUN_* dans un fichier (une ligne
// JSON par invocation) et émet une entry NDJSON « pong:<prompt> » (jamais de vrai run vibe).
//   1. 1er run d'une session web liée au profil → le -p contient [MEMORY]/MEM1 + [USER]/USER1,
//      pas de --resume, snapshot posé sur la session (GET /api/sessions/:id) et ABSENT des
//      résumés de liste (GET /api/sessions).
//   2. Injection quel que soit le workdir : session importée avec workdir HORS du contexte du
//      profil (session « gateway simulée ») + job cron (source 'cron', workdir surchargé) →
//      le -p contient le bloc mémoire, cwd = workdir étranger.
//   3. Snapshot gelé : PUT memory entre deux runs → le 2e run (--resume) ne contient PAS le
//      nouveau contenu, mais contient l'ancien (snapshot réutilisé).
//   4. Session suivante (neuve) → le -p contient le NOUVEAU contenu.
//   5. context/AGENTS.md du profil : plus de sections mémoire ('## Mémoire', '## Profil
//      utilisateur', '## Sessions récentes', contenus MEM1/MEM2 absents), pointeur présent,
//      régénéré même après un PUT memory (route toujours fonctionnelle).
//   6. P4.7 : fin de run → SESSIONS.md inchangé (sentinelle) puis absent reste absent ; la
//      recherche FTS /api/sessions/search?profile=… fonctionne (hit filtré par profil, 0 hit
//      sur un autre profil).
//
// Contrat §49.1 : TMPDIR isolé (fs.mkdtempSync), ports aléatoires 17000–17499 + retry, token
// unique à ce fichier ('P4B…'), fils tués en after(). Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p4b.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'P4B' + 't'.repeat(29); // 32 car. — token unique à ce fichier de test (adopts croisés)
const PROF = 'p4bprof';
const MEM1 = 'MEMOIREP4BUN'; // contenu mémoire initial
const USER1 = 'USERP4BUN'; // contenu user initial
const MEM2 = 'MEMOIREP4BDEUX'; // contenu écrit ENTRE deux runs (test snapshot gelé)
const MARK = 'RECHERCHEP4BXYZ'; // marqueur plein texte (alphanum uniquement → FTS trigram OK)
const SENTINEL = 'SENTINELLE-P4B-SESSIONS';

let base;
let vibeHomeDir;
let fakeVibe;
let dumpFile;
let server;
let BASE;

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

function serverEnv(port) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(port),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless', // pont headless déterministe (le faux binaire dump son argv)
    VIBECODEWEB_AUTOTITLE: '0', // pas de mini-run auto (déterministe)
  };
}

async function spawnServer() {
  const logFile = path.join(base, 'server.log');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const port = randomPort(); // contrat §49.1 : 17000–17499 avec retry
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: serverEnv(port),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = fs.createWriteStream(logFile);
    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const deadline = Date.now() + 8000;
      let ok = false;
      while (Date.now() < deadline && !ok) {
        if (child.exitCode !== null) break;
        try {
          const h = await fetch(`${baseUrl}/api/health`);
          if (h.ok) {
            // ownership : /api/meta avec NOTRE token ne répond 200 que sur NOTRE serveur
            const m = await fetch(`${baseUrl}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
            if (m.status === 200) ok = true;
          }
        } catch { /* pas prêt ou port squatté */ }
        if (!ok) await new Promise((r) => setTimeout(r, 150));
      }
      if (ok) {
        server = child;
        BASE = baseUrl;
        return;
      }
      lastErr = new Error(`port ${port} non utilisable`);
    } catch (e) {
      lastErr = e;
    }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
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

// run terminé sur la session : activeRunId retomé à null (et vibeSessionId posé par le faux vibe)
async function waitRunDone(sid) {
  return waitFor(async () => {
    const r = await api('GET', `/api/sessions/${sid}`);
    const s = r.json && r.json.session;
    return s && s.activeRunId == null && s.vibeSessionId != null;
  }, 20000);
}

function dumpLines() {
  try {
    return fs.readFileSync(dumpFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
function lastDump() {
  const ls = dumpLines();
  return ls.length ? ls[ls.length - 1] : null;
}
function promptOf(rec) {
  const i = rec.argv.indexOf('-p');
  return i >= 0 ? String(rec.argv[i + 1]) : '';
}
// workdir passé au spawn headless : paire '--workdir', <dir> dans l'argv
function workdirOf(rec) {
  const i = rec.argv.indexOf('--workdir');
  return i >= 0 ? String(rec.argv[i + 1]) : '';
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p4b-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  dumpFile = path.join(base, 'vibe-dump.jsonl');
  // Faux binaire vibe headless : dump de CHAQUE invocation (argv + env VCW_RUN_* + cwd) en
  // JSONL, puis UNE entry NDJSON assistant dont le texte RECOPIE le prompt reçu (→ indexée
  // en FTS, consultable par /api/sessions/search) avec un sessionId stable ; exit 0 = done.
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      `const dump = ${JSON.stringify(dumpFile)};\n` +
      'const argv = process.argv.slice(2);\n' +
      'if (argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p4b\\n"); process.exit(0); }\n' +
      'if (argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'fs.appendFileSync(dump, JSON.stringify({ argv, profile: process.env.VCW_RUN_PROFILE || null, source: process.env.VCW_RUN_SOURCE || null, cwd: process.cwd() }) + "\\n");\n' +
      'const i = argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(argv[i + 1]) : "";\n' +
      'const entry = { id: "e-" + process.pid + "-" + Date.now() + "-" + Math.floor(Math.random() * 1e9), sessionId: "p4bvibe1", type: "message", role: "assistant", text: "pong-p4b:" + p };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      'process.exit(0);\n',
    { mode: 0o755 }
  );
  await spawnServer();
});

test.after(() => {
  try { if (server) server.kill('SIGTERM'); } catch { /* ignore */ }
  try { if (server) server.kill('SIGKILL'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ---------- T1 — 1er run d'une session web liée au profil : bloc mémoire dans le -p ---------- */

let sidWeb; // session web de référence (réutilisée en T3)
let sidGw; // session « gateway simulée » (workdir hors contexte profil)
let sidCron; // session du job cron
let sidNew; // session suivante (T4)

test('P4.4 — 1er run session profil (web) : le premier -p contient [MEMORY]/[USER], snapshot posé sur la session', async () => {
  // profil avec mémoire non vide
  const c = await api('POST', '/api/profiles', {
    name: PROF,
    displayName: 'P4B',
    memory: `${MEM1} — mémoire initiale p4b`,
    user: `${USER1} — utilisateur initial p4b`,
  });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.profile.name, PROF);
  // SESSIONS.md pré-existant (sentinelle) : P4.7 — il doit être CONSERVÉ tel quel, jamais réécrit
  const sessionsMd = path.join(base, 'home', 'profiles', PROF, 'memory', 'SESSIONS.md');
  fs.mkdirSync(path.dirname(sessionsMd), { recursive: true });
  fs.writeFileSync(sessionsMd, SENTINEL + '\n', { mode: 0o600 });

  // session web liée au profil → workdir = profiles/<prof>/context
  const s = await api('POST', '/api/sessions', { profile: PROF, title: 'p4b-web' });
  assert.equal(s.status, 201, s.text);
  sidWeb = s.json.session.id;
  assert.equal(s.json.session.profile, PROF);
  assert.ok(s.json.session.workdir.endsWith(path.join('profiles', PROF, 'context')), s.json.session.workdir);

  // 1er run
  const m = await api('POST', `/api/sessions/${sidWeb}/messages`, { text: `run1 ${MARK}` });
  assert.equal(m.status, 202, m.text);
  assert.ok(await waitRunDone(sidWeb), 'run 1 terminé');

  const rec = lastDump();
  assert.ok(rec, 'le faux vibe a dumpé son invocation');
  const p = promptOf(rec);
  assert.ok(p.includes('[MEMORY]') && p.includes('[/MEMORY]'), 'bloc [MEMORY] présent dans le -p');
  assert.ok(p.includes(MEM1), 'contenu MEMORY.md (MEM1) présent dans le -p');
  assert.ok(p.includes('[USER]') && p.includes('[/USER]') && p.includes(USER1), 'bloc [USER] + USER1 présents');
  assert.ok(!p.includes(MEM2), 'le contenu MEM2 (pas encore écrit) est absent');
  assert.ok(!rec.argv.includes('--resume'), '1er run : pas de --resume');
  assert.equal(rec.profile, PROF, 'VCW_RUN_PROFILE posé dans l’env du run');
  assert.equal(workdirOf(rec), fs.realpathSync(path.join(base, 'home', 'profiles', PROF, 'context')), '--workdir = contexte du profil');

  // snapshot gelé stocké sur la session (détail) et retiré des résumés de liste
  const det = await api('GET', `/api/sessions/${sidWeb}`);
  assert.ok(det.json.session.memorySnapshot, 'session.memorySnapshot posé au 1er run');
  assert.ok(det.json.session.memorySnapshot.memory.includes(MEM1));
  assert.ok(det.json.session.memorySnapshot.user.includes(USER1));
  assert.equal(typeof det.json.session.memorySnapshot.at, 'string');
  assert.equal(det.json.session.vibeSessionId, 'p4bvibe1');
  const list = await api('GET', '/api/sessions');
  const summary = list.json.sessions.find((x) => x.id === sidWeb);
  assert.ok(summary && !('memorySnapshot' in summary), 'le snapshot est retiré des résumés de liste (GET /api/sessions)');
});

/* ---------- T2 — injection quel que soit le workdir (session importée + job cron) ---------- */

test('P4.4 — injection quel que soit le workdir : session importée (workdir étranger) et job cron (source cron)', async () => {
  // workdir HORS du contexte du profil (aucun AGENTS.md du profil à cet endroit)
  const gwWork = path.join(base, 'gw-work');
  fs.mkdirSync(gwWork, { recursive: true });

  // (a) session « gateway simulée » : importée avec profile + workdir étranger
  const imp = await api('POST', '/api/sessions/import', {
    kind: 'vibe',
    profile: PROF,
    workdir: gwWork,
    title: 'p4b-gw',
    entries: [],
  });
  assert.equal(imp.status, 201, imp.text);
  sidGw = imp.json.session.id;
  assert.equal(imp.json.session.profile, PROF);
  assert.equal(imp.json.session.workdir, fs.realpathSync(gwWork), 'workdir bien hors du contexte du profil');

  const m1 = await api('POST', `/api/sessions/${sidGw}/messages`, { text: `gw ${MARK}` });
  assert.equal(m1.status, 202, m1.text);
  assert.ok(await waitRunDone(sidGw), 'run gw terminé');
  let rec = lastDump();
  let p = promptOf(rec);
  assert.ok(p.includes('[MEMORY]') && p.includes(MEM1) && p.includes(USER1), 'session workdir étranger : bloc mémoire injecté quand même');
  assert.equal(workdirOf(rec), fs.realpathSync(gwWork), '--workdir = workdir étranger (pas le contexte du profil)');

  // (b) job cron avec profile + workdir surchargé → session source 'cron', workdir étranger
  const cj = await api('POST', '/api/cron', {
    name: 'p4b-cron',
    prompt: `cron ${MARK}`,
    schedule: { kind: 'interval', everySec: 3600 },
    enabled: false,
    profile: PROF,
    workdir: gwWork,
  });
  assert.equal(cj.status, 201, cj.text);
  const jobId = cj.json.job.id;
  const run = await api('POST', `/api/cron/${jobId}/run`, {});
  assert.equal(run.status, 202, run.text);
  sidCron = run.json.sessionId;
  const detCron = await api('GET', `/api/sessions/${sidCron}`);
  assert.equal(detCron.json.session.profile, PROF);
  assert.equal(detCron.json.session.source, 'cron');
  // resolveJobWorkdir : un profil actif prime sur le workdir du job (workdir = contexte du profil)
  assert.ok(detCron.json.session.workdir.endsWith(path.join('profiles', PROF, 'context')), detCron.json.session.workdir);
  assert.ok(await waitRunDone(sidCron), 'run cron terminé');
  rec = lastDump();
  p = promptOf(rec);
  assert.ok(p.includes('[MEMORY]') && p.includes(MEM1) && p.includes('[USER]') && p.includes(USER1), 'run cron : bloc mémoire injecté (workdir non profil)');
  assert.equal(rec.profile, PROF, 'VCW_RUN_PROFILE = profil du job cron');
  assert.ok(String(rec.source).startsWith('cron:'), `VCW_RUN_SOURCE = cron:<jobId> (reçu ${rec.source})`);
  assert.equal(workdirOf(rec), detCron.json.session.workdir, 'run cron : --workdir = workdir de la session cron');

  await api('DELETE', `/api/cron/${jobId}`);
});

/* ---------- T3 — snapshot gelé : écriture mémoire entre deux runs ---------- */

test('P4.4 — snapshot gelé : PUT memory entre deux runs → le 2e run (--resume) ne réinjecte AUCUN bloc mémoire', async () => {
  // écriture mémoire EN COURS de session (route PUT memory/:kind — continue de fonctionner)
  const w = await api('PUT', `/api/profiles/${PROF}/memory/memory`, { content: `${MEM2} — écrit entre deux runs` });
  assert.equal(w.status, 200, w.text);
  const g = await api('GET', `/api/profiles/${PROF}/memory/memory`);
  assert.ok(g.json.content.includes(MEM2), 'le nouveau contenu est bien sur disque (MEMORY.md)');

  // 2e run sur la MÊME session
  const m = await api('POST', `/api/sessions/${sidWeb}/messages`, { text: 'run2' });
  assert.equal(m.status, 202, m.text);
  assert.ok(await waitRunDone(sidWeb), 'run 2 terminé');

  const rec = lastDump();
  const p = promptOf(rec);
  assert.ok(rec.argv.includes('--resume'), '2e run : --resume présent (vibeSessionId posé)');
  assert.ok(!p.includes(MEM2), 'SNAPSHOT GELÉ : le nouveau contenu (MEM2) n’est PAS injecté au 2e run');
  assert.ok(!p.includes(MEM1) && !p.includes('[MEMORY]') && !p.includes('MÉMOIRE PERSISTANTE'),
    '2e run : aucun bloc mémoire (déjà dans l’historique de la session reprise avec --resume)');

  // le snapshot sur la session n'a PAS été relu depuis le disque
  const det = await api('GET', `/api/sessions/${sidWeb}`);
  assert.ok(det.json.session.memorySnapshot.memory.includes(MEM1));
  assert.ok(!det.json.session.memorySnapshot.memory.includes(MEM2), 'session.memorySnapshot non relu (gelé)');
});

/* ---------- T4 — session suivante : le nouveau contenu est injecté ---------- */

test('P4.4 — session suivante (neuve) : le -p contient le NOUVEAU contenu mémoire', async () => {
  const s = await api('POST', '/api/sessions', { profile: PROF, title: 'p4b-web2' });
  assert.equal(s.status, 201, s.text);
  sidNew = s.json.session.id;
  const m = await api('POST', `/api/sessions/${sidNew}/messages`, { text: 'run3' });
  assert.equal(m.status, 202, m.text);
  assert.ok(await waitRunDone(sidNew), 'run 3 (session neuve) terminé');
  const rec = lastDump();
  const p = promptOf(rec);
  assert.ok(p.includes('[MEMORY]') && p.includes(MEM2), 'session suivante : le nouveau contenu (MEM2) est injecté');
  const det = await api('GET', `/api/sessions/${sidNew}`);
  assert.ok(det.json.session.memorySnapshot.memory.includes(MEM2), 'nouveau snapshot capturé au 1er run de la session suivante');
});

/* ---------- T5 — context/AGENTS.md du profil ne contient plus la mémoire ---------- */

test('P4.4 — context/AGENTS.md du profil : plus de sections mémoire, pointeur présent (aussi après PUT memory)', async () => {
  const agentsMd = path.join(base, 'home', 'profiles', PROF, 'context', 'AGENTS.md');
  assert.ok(fs.existsSync(agentsMd), 'AGENTS.md du contexte existe');
  const txt = fs.readFileSync(agentsMd, 'utf8');
  assert.ok(!txt.includes('## Mémoire'), 'plus de section « ## Mémoire »');
  assert.ok(!txt.includes('## Profil utilisateur'), 'plus de section « ## Profil utilisateur »');
  assert.ok(!txt.includes('## Sessions récentes'), 'plus de section « ## Sessions récentes »');
  assert.ok(!txt.includes(MEM1) && !txt.includes(MEM2) && !txt.includes(USER1), 'aucun contenu mémoire/user dans AGENTS.md (pas de double injection)');
  assert.ok(txt.includes('vcw_sessions_search'), 'pointeur vers la recherche FTS présent');
  assert.ok(/inject/i.test(txt), 'pointeur « mémoire injectée par Skiron au premier run » présent');
  // régénéré par le PUT memory de T3 (refreshProfileContext) → toujours sans mémoire
  const w = await api('PUT', `/api/profiles/${PROF}/memory/user`, { content: `${USER1} v2` });
  assert.equal(w.status, 200, w.text);
  const txt2 = fs.readFileSync(agentsMd, 'utf8');
  assert.ok(!txt2.includes('## Mémoire') && !txt2.includes(USER1), 'AGENTS.md régénéré par PUT memory/:kind : toujours sans mémoire');
});

/* ---------- T6 — P4.7 : fin de run → aucune écriture SESSIONS.md + recherche FTS par profil ---------- */

test('P4.7 — fin de run : SESSIONS.md conservé tel quel (sentinelle) puis absent reste absent ; recherche FTS filtrable par profil', async () => {
  const sessionsMd = path.join(base, 'home', 'profiles', PROF, 'memory', 'SESSIONS.md');
  // après les runs 1, 2, gw et cron : le fichier sentinelle n'a PAS été modifié (hook no-op)
  assert.ok(fs.existsSync(sessionsMd), 'SESSIONS.md existant conservé (jamais supprimé)');
  assert.equal(fs.readFileSync(sessionsMd, 'utf8'), SENTINEL + '\n', 'SESSIONS.md inchangé après plusieurs runs terminés (aucune écriture du hook)');

  // absent → reste absent après un run
  fs.rmSync(sessionsMd);
  const m = await api('POST', `/api/sessions/${sidNew}/messages`, { text: 'run4' });
  assert.equal(m.status, 202, m.text);
  assert.ok(await waitRunDone(sidNew), 'run 4 terminé');
  assert.ok(!fs.existsSync(sessionsMd), 'SESSIONS.md absent : toujours absent après un run terminé (P4.7)');

  // recherche FTS filtrable par profil (vcw_sessions_search côté HTTP = GET /api/sessions/search)
  const s1 = await api('GET', `/api/sessions/search?q=${MARK}&profile=${PROF}`);
  assert.equal(s1.status, 200, s1.text);
  assert.ok(Array.isArray(s1.json.hits) && s1.json.hits.length >= 1, 'au moins un hit avec profile=p4bprof');
  assert.ok(s1.json.hits.some((h) => h.sessionId === sidWeb || h.sessionId === sidGw || h.sessionId === sidCron), 'hit sur une session du profil');
  assert.ok(s1.json.hits.every((h) => h.profile === PROF), 'tous les hits filtrés belong au profil');
  const s2 = await api('GET', `/api/sessions/search?q=${MARK}&profile=p4bnone`);
  assert.equal(s2.status, 200);
  assert.equal(s2.json.hits.length, 0, '0 hit avec un autre profil (filtre profile effectif)');
  const s3 = await api('GET', `/api/sessions/search?q=${MARK}`);
  assert.ok(s3.json.hits.length >= 1, 'recherche sans filtre : le passé est bien interrogeable (FTS)');
});
