// tests/fix-teams-v2.test.js — tests d'intégration de la vague 2 (T2+T3+T4) du contrat équipes v2
// (docs/CONTRAT-EQUIPES-2026-12-13.md §4, NON commité) : vrai serveur booté en process fils +
// FAUX binaire vibe qui lit un scénario dans un fichier JSON (VIBECODEWEB_VIBE_BIN, pattern
// writeFakeVibe de tests/fix-S5.test.js) — AUCUN vrai run vibe/Mistral lancé.
//
// Le faux vibe : lit le scénario (env FAKE_VIBE_SCENARIO, fichier JSON { calls: [...] }),
// émet les entrées NDJSON du call courant (index = nb de lignes déjà présentes dans le fichier
// de capture FAKE_VIBE_CAPTURE), écrit dans la capture le prompt reçu (-p) et les args
// (--workdir, --max-turns, --resume, --agent), puis sort avec le code du scénario.
// Répertoires temporaires (VIBECODEWEB_DATA_DIR / VIBECODEWEB_HOME_DIR / VIBE_HOME).
// Port aléatoire dans 17500–17999 avec retry. Lancer :
// env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-teams-v2.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'V'.repeat(32);
const AGENTS = ['agentA', 'agentB', 'agentC'];

let base; // répertoire temporaire racine
let srv; // process fils server.js
let PORT;
let scenarioFile; // chemin du scénario JSON courant (réécrit avant chaque run)
let captureFile; // fichier de capture des appels du faux vibe (vidé avant chaque run)
let mistralMock; // serveur http mock de l'API Mistral (membres kind=mistral)
let mistralCapture; // bodies reçus par le mock Mistral (NDJSON)

/* ================= Faux binaire vibe « scénario » ================= */

function writeFakeVibe(dir) {
  const p = path.join(dir, 'fake-vibe-scenario');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const argv = process.argv.slice(2);\n' +
      'if (argv.includes("--help") || argv.includes("--version")) { process.stdout.write("fake-vibe 0.0\\n"); process.exit(0); }\n' +
      'const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_VIBE_SCENARIO, "utf8"));\n' +
      'const cap = process.env.FAKE_VIBE_CAPTURE;\n' +
      'const idx = cap && fs.existsSync(cap) ? fs.readFileSync(cap, "utf8").split("\\n").filter(Boolean).length : 0;\n' +
      'const calls = scenario.calls || [];\n' +
      'const call = calls.length ? calls[Math.min(idx, calls.length - 1)] : {};\n' +
      'const gi = (flag) => { const k = argv.indexOf(flag); return k >= 0 && k + 1 < argv.length ? argv[k + 1] : null; };\n' +
      'const rec = { argv, prompt: gi("-p") || "", workdir: gi("--workdir"), maxTurns: gi("--max-turns"), resume: gi("--resume"), agent: gi("--agent") };\n' +
      'if (cap) fs.appendFileSync(cap, JSON.stringify(rec) + "\\n");\n' +
      'const emit = () => {\n' +
      '  for (const e of (call.entries || [])) process.stdout.write(JSON.stringify(e) + "\\n");\n' +
      '  if (call.stderr) process.stderr.write(call.stderr);\n' +
      '  process.exit(call.exitCode == null ? 0 : call.exitCode);\n' +
      '};\n' +
      'if (call.delayMs) setTimeout(emit, call.delayMs); else emit();\n',
    { mode: 0o755 }
  );
  return p;
}

/* ================= Boot ================= */

function makeEnv(extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_PAIRING: '0',
    VIBECODEWEB_VIBE_BIN: writeFakeVibe(base),
    VIBECODEWEB_VIBE_MODE: 'headless',
    MISTRAL_API_KEY: 'fake-key', // pont mistral configuré vers le mock local
    VIBECODEWEB_MISTRAL_API_BASE: `http://127.0.0.1:${mistralMock.address().port}`,
    FAKE_VIBE_SCENARIO: scenarioFile,
    FAKE_VIBE_CAPTURE: captureFile,
    ...extra,
  };
}

async function bootServerOnce(env, port) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  fs.writeFileSync(logFile, '');
  child.stdout.on('data', (d) => fs.appendFileSync(logFile, d));
  child.stderr.on('data', (d) => fs.appendFileSync(logFile, d));
  const t0 = Date.now();
  for (;;) {
    if (child.exitCode !== null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur mort au démarrage (exit ' + child.exitCode + ') — voir ' + logFile);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // ownership : /api/meta avec NOTRE token ne répond 200 que sur NOTRE serveur
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return child;
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('boot timeout port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17500 + Math.floor(Math.random() * 500); // 17500–17999 avec retry (contrat)
    try {
      return { child: await bootServerOnce(env, port), port };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

let api;

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-teamsv2-'));
  scenarioFile = path.join(base, 'scenario.json');
  captureFile = path.join(base, 'capture.ndjson');
  fs.writeFileSync(scenarioFile, '{"calls":[]}');
  fs.writeFileSync(captureFile, '');
  // mock de l'API Mistral (POST /v1/agents/completions) : capture le body reçu, répond une
  // complétion fixe — AUCUN vrai appel Mistral
  mistralCapture = path.join(base, 'mistral-capture.ndjson');
  fs.writeFileSync(mistralCapture, '');
  mistralMock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      fs.appendFileSync(mistralCapture, body + '\n');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'réponse mistral du run' } }] }));
    });
  });
  await new Promise((r) => mistralMock.listen(0, '127.0.0.1', r));
  // agents vibe factices (TOML requis par validateTeamPayload)
  const adir = path.join(base, 'vibehome', '.vibe', 'agents');
  fs.mkdirSync(adir, { recursive: true });
  for (const a of AGENTS) fs.writeFileSync(path.join(adir, a + '.toml'), '[agent]\nagent_type = "agent"\n', { mode: 0o600 });
  // profils (requis par projects.validateMembers + snapshot mémoire + roster)
  for (const a of AGENTS) {
    const pdir = path.join(base, 'home', 'profiles', a);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'profile.toml'), `[profile]\ndescription = "desc ${a}"\n`, { mode: 0o600 });
  }
  // mémoire du profil agentA (S6) : profiles/<name>/memory/MEMORY.md
  fs.mkdirSync(path.join(base, 'home', 'profiles', 'agentA', 'memory'), { recursive: true });
  fs.writeFileSync(
    path.join(base, 'home', 'profiles', 'agentA', 'memory', 'MEMORY.md'),
    '§ Fait de test v2\nLe VPS est à jour.\n',
    { mode: 0o600 }
  );
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const { child, port } = await bootServerRetry(makeEnv());
  srv = child;
  PORT = port;
  api = apiFn(PORT);
});

test.after(() => {
  try { srv.kill('SIGKILL'); } catch { /* ignore */ }
  try { mistralMock.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

/* ================= Helpers ================= */

// réécrit le scénario et vide la capture, crée une équipe, lance un run, attend la fin
function writeScenario(calls) {
  fs.writeFileSync(scenarioFile, JSON.stringify({ calls }));
  fs.writeFileSync(captureFile, '');
}

function readCapture() {
  return fs.readFileSync(captureFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const vibeMembers = (names) => names.map((a) => ({ kind: 'vibe', agent: a }));

async function createTeam(body) {
  const r = await api('POST', '/api/teams', body);
  assert.equal(r.status, 201, r.text);
  return r.json.team;
}

async function waitTeamIdle(tid, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const g = await api('GET', `/api/teams/${tid}`);
    const team = g.json && g.json.team;
    if (team && team.status !== 'running') return team;
    if (Date.now() > deadline) throw new Error('run toujours running après ' + timeoutMs + ' ms');
    await new Promise((res) => setTimeout(res, 150));
  }
}

async function runTeam(tid, timeoutMs = 25000) {
  const r = await api('POST', `/api/teams/${tid}/run`, {});
  assert.equal(r.status, 202, r.text);
  return waitTeamIdle(tid, timeoutMs);
}

const memberEntries = (team) => team.transcript.filter((e) => e.memberIndex >= 0);

const assistant = (text, id, sessionId) => ({ type: 'message', role: 'assistant', id, sessionId, text });

/* ================= 1 — membre coupé (narration puis effect, exit 0) ================= */

test('T2 §2.2 — membre coupé → entrée interrupted:true + partial, aucun handoff lu, ordre = tour de rôle', async () => {
  writeScenario([
    { entries: [assistant('Je continue et je mentionne @agentC dans ma narration', 'm1', 's1'), { type: 'effect', id: 'ef1' }], exitCode: 0 },
    { entries: [assistant('réponse B', 'm2', 's1')], exitCode: 0 },
  ]);
  const team = await createTeam({ name: 'Salle V2-1', task: 't1', members: vibeMembers(['agentA', 'agentB', 'agentC']), maxRounds: 2 });
  const done = await runTeam(team.id);
  assert.equal(done.status, 'done', JSON.stringify(done.transcript));
  const me = memberEntries(done);
  assert.equal(me.length, 2);
  assert.equal(me[0].memberIndex, 0);
  assert.equal(me[0].interrupted, true);
  assert.match(me[0].partial, /Je continue et je mentionne @agentC/);
  assert.equal(me[0].text, '[agentA a été interrompu avant de conclure (limite de 25 étapes atteinte ou run arrêté)]');
  assert.equal(me[0].mentions, undefined, 'aucun handoff lu dans un tour interrompu (narration @agentC ignorée)');
  // l'autre membre NON lancé par la narration @agentC : tour de rôle → agentB (index 1), pas agentC
  assert.equal(me[1].memberIndex, 1, 'tour suivant = round-robin (agentB), pas agentC mentionné dans la narration');
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 2 — `→ @B` en dernière ligne → B parle au tour suivant ================= */

test('T2 §2.3 — handoff `→ @agentB` en dernière ligne → mentions = handoff, B parle au tour suivant', async () => {
  writeScenario([
    { entries: [assistant('voici mon travail\n→ @agentB', 'm1', 's1')], exitCode: 0 },
    { entries: [assistant('réponse B', 'm2', 's1')], exitCode: 0 },
  ]);
  const team = await createTeam({ name: 'Salle V2-2', task: 't2', members: vibeMembers(['agentA', 'agentB']), maxRounds: 2 });
  const done = await runTeam(team.id);
  const me = memberEntries(done);
  assert.equal(me.length, 2);
  assert.deepEqual(me[0].handoff, ['agentB'], 'champ handoff posé (§2.1)');
  assert.deepEqual(me[0].mentions, ['agentB'], 'mentions vaut exactement le handoff');
  assert.equal(me[1].memberIndex, 1, 'agentB a pris la parole au tour suivant');
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 2b — aller-retour A → @B → @A, puis tour de rôle sans répétition ================= */

test('T2 §2.3 — aller-retour : B rend la parole à A qui a déjà parlé ; sans handoff, le suivant de celui qui a parlé', async () => {
  writeScenario([
    { entries: [assistant('à toi\n→ @agentB', 'm1', 's1')], exitCode: 0 },
    { entries: [assistant('je te la rends\n→ @agentA', 'm2', 's2')], exitCode: 0 },
    { entries: [assistant('merci, j’ai fini', 'm3', 's1')], exitCode: 0 },
    { entries: [assistant('ok', 'm4', 's2')], exitCode: 0 },
  ]);
  const team = await createTeam({ name: 'Salle V2-2b', task: 't2b', members: vibeMembers(['agentA', 'agentB']), maxRounds: 4 });
  const done = await runTeam(team.id);
  const order = memberEntries(done).map((e) => e.memberIndex);
  // A → B (handoff) → A (handoff retour, A avait déjà parlé) → B (tour de rôle : suivant de A, pas B deux fois)
  assert.deepEqual(order, [0, 1, 0, 1], JSON.stringify(done.transcript.map((e) => [e.memberIndex, e.text])));
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 3 — @B dans le corps → aucune priorité ================= */

test('T2 §2.3 — @handle dans le corps de la réponse → aucune priorité de parole', async () => {
  writeScenario([
    { entries: [assistant('voici @agentC dans le corps de ma réponse\nfin', 'm1', 's1')], exitCode: 0 },
    { entries: [assistant('réponse B', 'm2', 's1')], exitCode: 0 },
  ]);
  const team = await createTeam({ name: 'Salle V2-3', task: 't3', members: vibeMembers(['agentA', 'agentB', 'agentC']), maxRounds: 2 });
  const done = await runTeam(team.id);
  const me = memberEntries(done);
  assert.equal(me.length, 2);
  assert.equal(me[0].mentions, undefined, 'pas de mentions : le @ du corps ne compte pas');
  assert.equal(me[1].memberIndex, 1, 'tour de rôle (agentB), pas agentC mentionné dans le corps');
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 4 — 2e tour d'un membre : --resume + prompt sans skill, nouveaux messages seuls ================= */

test('T3 §2.5 — 2e tour d\'un membre : --resume + prompt SANS skill, uniquement les nouveaux messages', async () => {
  writeScenario([
    { entries: [assistant('réponse A1', 'm1', 's1')], exitCode: 0 }, // tour 0 : agentA (neuf)
    { entries: [assistant('réponse B', 'm2', 's1')], exitCode: 0 }, // tour 1 : agentB (neuf)
    { entries: [assistant('réponse A2', 'm3', 's1')], exitCode: 0 }, // tour 2 : agentA (repris)
  ]);
  const team = await createTeam({ name: 'Salle V2-4', task: 't4', members: vibeMembers(['agentA', 'agentB']), maxRounds: 3 });
  const done = await runTeam(team.id);
  assert.equal(done.status, 'done');
  const cap = readCapture();
  assert.equal(cap.length, 3, JSON.stringify(cap.map((c) => c.argv)));
  // tour neuf : prompt complet (skill + objectif + roster + « Tu es … »)
  assert.match(cap[0].prompt, /Collaboration d'équipe/);
  assert.match(cap[0].prompt, /Objectif du projet : t4/);
  assert.match(cap[0].prompt, /Tu es agentA/);
  assert.equal(cap[0].resume, null, '1er tour sans --resume');
  assert.equal(cap[0].maxTurns, '25', 'défaut 25 étapes');
  // 2e tour du membre agentA : --resume + prompt de reprise
  assert.equal(cap[2].resume, 's1', '--resume avec la session vibe persistée');
  assert.match(cap[2].prompt, /Nouveaux messages depuis ton dernier tour/);
  assert.match(cap[2].prompt, /réponse B/, 'contient le nouveau message de B (indice >= lastSeen, hors agentA)');
  assert.ok(!cap[2].prompt.includes('réponse A1'), 'ne contient pas les entrées déjà vues par agentA');
  assert.ok(!cap[2].prompt.includes('Collaboration d\'équipe'), 'PAS de skill dans le prompt de reprise');
  assert.ok(!cap[2].prompt.includes('Objectif du projet'), 'PAS d\'objectif dans le prompt de reprise');
  assert.ok(!cap[2].prompt.includes('MÉMOIRE PERSISTANTE'), 'PAS de bloc mémoire dans le prompt de reprise');
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 5 — équipe de projet : --workdir = dossier du projet ; changement → pas de --resume ================= */

test('T3 — équipe de projet : --workdir = dossier du projet ; dossier changé → tour neuf (pas de --resume)', async () => {
  const proj = await api('POST', '/api/projects', { name: 'Projet V2', objective: 'obj', members: ['agentA'] });
  assert.equal(proj.status, 201, proj.text);
  const pid = proj.json.project.id;
  const projDir = fs.realpathSync(path.join(base, 'home', 'projects', pid));

  writeScenario([
    { entries: [assistant('r1', 'm1', 's-proj')], exitCode: 0 },
    { entries: [assistant('r2', 'm2', 's-proj')], exitCode: 0 },
  ]);
  const team = await createTeam({ name: 'Salle V2-5', task: 't5', members: vibeMembers(['agentA']), maxRounds: 2, projectId: pid });
  const done1 = await runTeam(team.id);
  assert.equal(done1.status, 'done');
  let cap = readCapture();
  assert.equal(cap.length, 2);
  assert.equal(cap[0].workdir, projDir, '--workdir = dossier du projet (realpath)');
  assert.equal(cap[0].resume, null);
  assert.equal(cap[1].workdir, projDir);
  assert.equal(cap[1].resume, 's-proj', '2e tour : reprise dans le même dossier');
  // le prompt du tour neuf contient le dossier du projet en absolu
  assert.ok(cap[0].prompt.includes(projDir), 'projectDir passé en absolu dans le prompt');

  // changement de dossier : on remplace le dossier projet par un symlink → realpath différent
  fs.renameSync(path.join(base, 'home', 'projects', pid), path.join(base, 'home', 'projects', pid + '.bak'));
  fs.symlinkSync(path.join(base, 'home', 'agents'), path.join(base, 'home', 'projects', pid));
  // un seul tour pour ce run
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, { maxRounds: 1 })).status, 200);
  writeScenario([
    { entries: [assistant('r3', 'm3', 's-proj')], exitCode: 0 },
  ]);
  const done2 = await runTeam(team.id);
  assert.equal(done2.status, 'done');
  cap = readCapture();
  assert.equal(cap.length, 1);
  assert.equal(cap[0].resume, null, 'dossier changé → PAS de --resume (tour neuf)');
  assert.equal(cap[0].workdir, fs.realpathSync(path.join(base, 'home', 'agents')), 'nouveau workdir = realpath du dossier courant');
  await api('DELETE', `/api/teams/${team.id}`);
  await api('DELETE', `/api/projects/${pid}`);
});

/* ================= 6 — 1er tour : le prompt contient le bloc mémoire du profil ================= */

test('T3 §2.5 — 1er tour : le prompt contient le bloc mémoire (« mémoire courte ») du profil', async () => {
  writeScenario([{ entries: [assistant('r1', 'm1', 's1')], exitCode: 0 }]);
  const team = await createTeam({ name: 'Salle V2-6', task: 't6', members: vibeMembers(['agentA']), maxRounds: 1 });
  const done = await runTeam(team.id);
  assert.equal(done.status, 'done');
  const cap = readCapture();
  assert.equal(cap.length, 1);
  assert.match(cap[0].prompt, /MÉMOIRE PERSISTANTE/);
  assert.match(cap[0].prompt, /mémoire courte/);
  assert.match(cap[0].prompt, /Fait de test v2/, 'contenu de MEMORY.md du profil injecté (snapshot)');
  assert.match(cap[0].prompt, /\[MEMORY\]/);
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 7 — erreur d'un membre : entrée error, run continue ; tous en erreur → status error ================= */

test('T2 — membre en erreur (exit 1) → entrée error:true, le run continue ; tous en erreur → statut error', async () => {
  // (a) un membre en erreur, l'autre répond : le run continue et termine done
  writeScenario([
    { entries: [], stderr: 'boom A', exitCode: 1 }, // tour 0 : agentA en erreur
    { entries: [assistant('ok B', 'm2', 's1')], exitCode: 0 }, // tour 1 : agentB répond
  ]);
  const team = await createTeam({ name: 'Salle V2-7a', task: 't7', members: vibeMembers(['agentA', 'agentB']), maxRounds: 2 });
  const done = await runTeam(team.id);
  assert.equal(done.status, 'done', 'le run continue après l\'erreur d\'un membre');
  const me = memberEntries(done);
  assert.equal(me.length, 2);
  assert.equal(me[0].error, true);
  assert.match(me[0].text, /^\[agentA : erreur — /);
  assert.match(me[0].text, /boom A/);
  assert.ok(me[0].text.length <= 200 + 40, 'message d\'erreur court');
  assert.equal(me[1].error, undefined);
  assert.equal(me[1].text, 'ok B');
  await api('DELETE', `/api/teams/${team.id}`);

  // (b) tous les membres en erreur consécutivement → run terminé en error
  writeScenario([
    { entries: [], stderr: 'boom A', exitCode: 1 },
    { entries: [], stderr: 'boom B', exitCode: 1 },
    { entries: [], stderr: 'boom A2', exitCode: 1 },
    { entries: [], stderr: 'boom B2', exitCode: 1 },
  ]);
  const team2 = await createTeam({ name: 'Salle V2-7b', task: 't7', members: vibeMembers(['agentA', 'agentB']), maxRounds: 6 });
  const done2 = await runTeam(team2.id);
  assert.equal(done2.status, 'error', 'tous les membres en erreur consécutivement → run en error');
  const me2 = memberEntries(done2);
  assert.equal(me2.length, 2, 'le run s\'arrête dès que nb d\'erreurs consécutives >= nb de membres');
  assert.ok(me2.every((e) => e.error === true));
  await api('DELETE', `/api/teams/${team2.id}`);
});

/* ================= 8 — PATCH /api/teams/:id : memberMaxTurns appliqué au tour suivant, 400/404 ================= */

test('T2 §2.7 — PATCH /api/teams/:id : memberMaxTurns 12 → --max-turns 12 au tour suivant (même pendant un run) ; valeurs invalides → 400', async () => {
  // validation à la création
  assert.equal((await api('POST', '/api/teams', { name: 'x', task: 't', members: vibeMembers(['agentA']), memberMaxTurns: 0 })).status, 400);
  assert.equal((await api('POST', '/api/teams', { name: 'x', task: 't', members: vibeMembers(['agentA']), memberMaxTurns: 101 })).status, 400);
  const cOk = await api('POST', '/api/teams', { name: 'Salle V2-8c', task: 't', members: vibeMembers(['agentA']), memberMaxTurns: 12 });
  assert.equal(cOk.status, 201);
  assert.equal(cOk.json.team.memberMaxTurns, 12);
  await api('DELETE', `/api/teams/${cOk.json.team.id}`);
  const cDef = await createTeam({ name: 'Salle V2-8d', task: 't', members: vibeMembers(['agentA']) });
  assert.equal(cDef.memberMaxTurns, undefined, 'défaut non écrit à la création');
  await api('DELETE', `/api/teams/${cDef.id}`);

  // PATCH : validations
  const team = await createTeam({ name: 'Salle V2-8', task: 't8', members: vibeMembers(['agentA']), maxRounds: 3 });
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, {})).status, 400, 'au moins un champ requis');
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, { memberMaxTurns: 0 })).status, 400);
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, { memberMaxTurns: 101 })).status, 400);
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, { memberMaxTurns: '12' })).status, 400);
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, { maxRounds: 0 })).status, 400);
  assert.equal((await api('PATCH', `/api/teams/${team.id}`, { maxRounds: 21 })).status, 400);
  assert.equal((await api('PATCH', '/api/teams/inexistant', { maxRounds: 5 })).status, 404);
  const p = await api('PATCH', `/api/teams/${team.id}`, { maxRounds: 3 });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.team.maxRounds, 3);
  assert.equal(p.json.team.memberMaxTurns, undefined, 'memberMaxTurns non écrit → défaut à la lecture');
  // PATCH memberMaxTurns sur une autre équipe : 200 + persisté
  const team8b = await createTeam({ name: 'Salle V2-8b', task: 't', members: vibeMembers(['agentA']) });
  const p2 = await api('PATCH', `/api/teams/${team8b.id}`, { memberMaxTurns: 12 });
  assert.equal(p2.status, 200, p2.text);
  assert.equal(p2.json.team.memberMaxTurns, 12);
  const g2 = await api('GET', `/api/teams/${team8b.id}`);
  assert.equal(g2.json.team.memberMaxTurns, 12, 'persisté');
  await api('DELETE', `/api/teams/${team8b.id}`);
  // persistance
  const g = await api('GET', `/api/teams/${team.id}`);
  assert.equal(g.json.team.maxRounds, 3);
  // audit team.update
  const audit = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('team.update'), 'PATCH audité (team.update)');

  // PATCH PENDANT un run : appliqué au tour suivant (--max-turns relu à chaque appel)
  writeScenario([
    { entries: [assistant('r1', 'm1', 's1')], exitCode: 0, delayMs: 1200 }, // tour 0 lent : le PATCH tombe avant le tour 1
    { entries: [assistant('r2', 'm2', 's1')], exitCode: 0 },
    { entries: [assistant('r3', 'm3', 's1')], exitCode: 0 },
  ]);
  const run = await api('POST', `/api/teams/${team.id}/run`, {});
  assert.equal(run.status, 202, run.text);
  await new Promise((r) => setTimeout(r, 300)); // le 1er tour est lancé (max-turns 25)
  const mid = await api('PATCH', `/api/teams/${team.id}`, { memberMaxTurns: 12 }); // autorisé pendant le run
  assert.equal(mid.status, 200, mid.text);
  const done = await waitTeamIdle(team.id);
  assert.equal(done.status, 'done');
  const cap = readCapture();
  assert.equal(cap.length, 3);
  assert.equal(cap[0].maxTurns, '25', 'tour 0 lancé avant le PATCH : défaut 25');
  assert.equal(cap[1].maxTurns, '12', 'tour 1 : --max-turns 12 (PATCH appliqué au tour suivant)');
  assert.equal(cap[2].maxTurns, '12');
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 9 — [TERMINÉ] cité au milieu → le run continue ================= */

test('T2 §2.3 — [TERMINÉ] cité au milieu de la réponse → le run continue (seule une dernière ligne compte)', async () => {
  writeScenario([
    { entries: [assistant('voici [TERMINÉ] cité au milieu\nma réponse', 'm1', 's1')], exitCode: 0 },
    { entries: [assistant('ok B', 'm2', 's1')], exitCode: 0 },
  ]);
  const team = await createTeam({ name: 'Salle V2-9', task: 't9', members: vibeMembers(['agentA', 'agentB']), maxRounds: 2 });
  const done = await runTeam(team.id);
  assert.equal(done.status, 'done');
  const me = memberEntries(done);
  assert.equal(me.length, 2, 'le run a continué après le [TERMINÉ] cité (2 tours effectués)');
  assert.match(me[0].text, /\[TERMINÉ\] cité/);
  assert.equal(me[1].memberIndex, 1);
  await api('DELETE', `/api/teams/${team.id}`);
});

/* ================= 10 — membre Mistral : pas de bloc mémoire/SOUL, pas de dossier agents/ag_… ================= */

test('T3 retour relecteur — membre Mistral : prompt sans [MÉMOIRE]/[SOUL], aucun dossier agents/ag_… créé', async () => {
  fs.writeFileSync(mistralCapture, '');
  writeScenario([]); // aucun appel vibe attendu (membre 100 % mistral)
  const team = await createTeam({
    name: 'Salle V2-10',
    task: 't10',
    members: [{ kind: 'mistral', agentId: 'ag_test1', name: 'Agent Rédaction' }],
    maxRounds: 1,
  });
  const done = await runTeam(team.id);
  assert.equal(done.status, 'done', JSON.stringify(done.transcript));
  const me = memberEntries(done);
  assert.equal(me.length, 1);
  assert.equal(me[0].label, 'Agent Rédaction');
  assert.equal(me[0].text, 'réponse mistral du run');
  // le prompt envoyé au pont Mistral (messages[0].content) ne contient ni bloc mémoire ni SOUL
  const bodies = fs.readFileSync(mistralCapture, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(bodies.length, 1, 'un seul appel completions');
  assert.equal(bodies[0].agent_id, 'ag_test1');
  const prompt = bodies[0].messages[0].content;
  assert.ok(!prompt.includes('[MÉMOIRE'), 'pas de bloc mémoire pour un membre Mistral (profil ag_… inexistant)');
  assert.ok(!prompt.includes('[SOUL]'), 'pas de SOUL pour un membre Mistral');
  assert.ok(prompt.includes('Objectif du projet : t10'), 'objectif présent');
  assert.ok(prompt.includes('Agent Rédaction —'), 'roster présent (label sans @)');
  assert.ok(prompt.includes('handles : Agent-Redaction'), 'handle slugifié dans la ligne de règle (§2.4)');
  // aucun dossier agents/ag_… créé dans le homeDir (le workdir d'un membre Mistral hors projet est vide)
  const agentsDir = path.join(base, 'home', 'agents');
  const entries = fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : [];
  assert.ok(!entries.some((e) => e.startsWith('ag_')), 'aucun dossier agents/ag_… créé : ' + entries.join(','));
  await api('DELETE', `/api/teams/${team.id}`);
});
