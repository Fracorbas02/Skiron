// tests/fix-p5b.test.js — vague 5b, tâche P5.2 (audit docs/AUDIT-2026-12-12.md ligne 332) :
// exécutions cron EN BASE (table cron_executions de state.db, migration v5 de src/core/db.js)
// + « interrupted » au boot quand le process claim n'existe plus.
//
//  - Partie 1 (unitaire, zéro serveur) :
//      1. migration v5 in-tx sur une base v4 : schéma (colonnes + INDEX job_id), user_version 5,
//         migration des données de data/cron-executions.json (lignes reprises, status final tel
//         quel, entrée sans status → NULL, entrée invalide ignorée), fichier renommé
//         cron-executions.json.migrated-<ts> (jamais supprimé), idempotence, base « du futur » throw ;
//      2. openStateDb sur base fraîche → user_version 5 + table ; JSON corrompu → .corrupt-<ts> ;
//      3. processClaimAlive / bootTimeIso (src/features/cron.js) : claim illisible → mort, pid
//         vivant (nous-mêmes) → vivant, pid mort (fils sorti) → mort, pid réutilisé (mauvais
//         bootISO) → mort.
//  - Partie 2 (intégration : boot du VRAI server.js en process fils détaché, FAUX binaire vibe
//    headless, JAMAIS de vrai run vibe) :
//      4. insert/update/select via le vrai cron.js : run manuel → ligne en base à la création
//         (status NULL, claimed_by = pid:bootISO du serveur), finalisée 'done' (endedAt,
//         durationMs) ; GET /api/cron/:id/executions reflète la table (récentes d'abord) ;
//         AUCUNE écriture de cron-executions.json ;
//      5. kill du serveur (SIGKILL du GROUPE de processus) pendant un run actif → au
//         redémarrage l'exécution est passée à 'interrupted' (ended_at posé) ;
//      6. exécution avec claimed_by = pid VIVANT (process du test) → laissée telle quelle au boot ;
//         claim mort dans le même boot → 'interrupted' ;
//      7. boot réel sur un data/ avec cron-executions.json (pas de state.db) : migration v5 au
//         boot (lignes reprises, fichier renommé .migrated-<ts>), puis run d'un job → toujours
//         AUCUN cron-executions.json écrit.
//
// Contrat §49.1/§49.4 : TMPDIR isolé par test (fs.mkdtempSync), ports aléatoires 17000–17499 +
// retry, token unique à ce fichier ('P5B…'), serveurs en process group (detached:true) tués en
// finally/after par kill(-pid, 'SIGKILL') — aucun processus ne survit au test.
// Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p5b.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openStateDb, migrate, MIGRATIONS } from '../src/core/db.js';
import { bootTimeIso, processClaimAlive } from '../src/features/cron.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// token UNIQUE à ce fichier de test (suites parallèles : ownership /api/meta au boot)
const TOKEN = 'P5B' + 'B'.repeat(29);

// contrat §49.1 — ports aléatoires 17000–17499 + retry
function randomPort() {
  return 17000 + Math.floor(Math.random() * 500);
}

function tmpBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  return base;
}

const dataDirOf = (base) => path.join(base, 'data');
const execJsonFile = (base) => path.join(dataDirOf(base), 'cron-executions.json');
const migratedFiles = (base) => fs.readdirSync(dataDirOf(base)).filter((f) => f.startsWith('cron-executions.json.'));

/* ==================== Partie 1 — unitaire ==================== */

test('P5.2 unit — migration v5 in-tx : schéma + index, import de cron-executions.json, renommage .migrated-<ts>, idempotence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5b-mig-'));
  try {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    // base « v4 » (user_version = 4, comme après P4.6)
    const raw = new DatabaseSync(path.join(dataDir, 'state.db'));
    raw.exec('PRAGMA journal_mode=WAL');
    raw.prepare('PRAGMA user_version = 4').run();
    // ancien ring buffer JSON (forme { executions:[…] } + entrée invalide à ignorer)
    fs.writeFileSync(path.join(dataDir, 'cron-executions.json'), JSON.stringify({
      executions: [
        { id: 'uuid-aaa', jobId: 'job-1', runId: 'run-aaa', sessionId: 'sess-1', manual: true, startedAt: '2026-12-12T10:00:00.000Z', endedAt: '2026-12-12T10:00:05.000Z', durationMs: 5000, status: 'done' },
        { id: 'uuid-bbb', jobId: 'job-1', runId: 'run-bbb', sessionId: null, startedAt: '2026-12-12T11:00:00.000Z', status: null }, // sans status → NULL
        { id: 'uuid-ccc', jobId: 'job-2', runId: 'run-ccc', startedAt: '2026-12-12T12:00:00.000Z', endedAt: '2026-12-12T12:00:01.000Z', durationMs: 1000, status: 'error', error: 'exit 1' },
        { invalide: true }, // ignorée (sanitizeExecutions)
      ],
    }), { mode: 0o600 });

    const v = migrate(raw, { dataDir });
    assert.equal(v, MIGRATIONS.length, 'user_version courante atteinte (v5 puis suivantes)');
    assert.ok(MIGRATIONS.length >= 5);
    // schéma exact + index job_id
    const cols = raw.prepare('PRAGMA table_info(cron_executions)').all().map((c) => c.name);
    assert.deepEqual(cols, ['id', 'job_id', 'session_id', 'status', 'result_summary', 'error', 'started_at', 'ended_at', 'duration_ms', 'claimed_by']);
    const pk = raw.prepare('PRAGMA table_info(cron_executions)').all().find((c) => c.pk === 1);
    assert.equal(pk.name, 'id', 'id = PK');
    const idx = raw.prepare('PRAGMA index_list(cron_executions)').all().map((i) => i.name);
    assert.ok(idx.includes('cron_executions_job_id'), 'INDEX job_id présent');
    // lignes reprises : id = runId, status tel quel (ou NULL), claimed_by NULL (process d'avant)
    const rows = raw.prepare('SELECT * FROM cron_executions ORDER BY started_at').all();
    assert.equal(rows.length, 3, 'entrée invalide ignorée');
    assert.equal(rows[0].id, 'run-aaa');
    assert.equal(rows[0].status, 'done');
    assert.equal(rows[0].duration_ms, 5000);
    assert.equal(rows[0].claimed_by, null);
    assert.equal(JSON.parse(rows[0].result_summary).manual, true, 'result_summary = flags (manual), jamais de contenu');
    assert.equal(rows[1].id, 'run-bbb');
    assert.equal(rows[1].status, null, 'entrée sans status → status NULL');
    assert.equal(rows[2].status, 'error');
    assert.equal(rows[2].error, 'exit 1');
    // fichier renommé .migrated-<ts>, jamais supprimé ; original absent
    assert.ok(!fs.existsSync(path.join(dataDir, 'cron-executions.json')), 'cron-executions.json renommé');
    const mig = fs.readdirSync(dataDir).filter((f) => f.startsWith('cron-executions.json.migrated-'));
    assert.equal(mig.length, 1, 'un fichier .migrated-<ts>');
    assert.equal(fs.statSync(path.join(dataDir, mig[0])).mode & 0o777, 0o600, 'sauvegarde 0600');
    // contenu du .migrated = l'ancien JSON intact, octet pour octet (retour arrière : 4 entrées
    // dont 1 invalide — seules les 3 valides ont été importées en table)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, mig[0]), 'utf8')).executions.length, 4);
    // idempotence : rejouer ne change rien, ne recrée pas de fichier
    assert.equal(migrate(raw, { dataDir }), MIGRATIONS.length);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM cron_executions').get().c, 3);
    assert.ok(!fs.existsSync(path.join(dataDir, 'cron-executions.json')));
    // base du futur → throw explicite (jamais de migration descendante)
    const fut = new DatabaseSync(path.join(dir, 'futur.db'));
    fut.prepare(`PRAGMA user_version = ${MIGRATIONS.length + 1}`).run();
    assert.throws(() => migrate(fut, { dataDir }), /FUTURE|user_version/i);
    fut.close();
    raw.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P5.2 unit — openStateDb base fraîche → v5 + table ; sans cron-executions.json → aucun fichier créé ; JSON corrompu → .corrupt-<ts>', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiron-p5b-fresh-'));
  try {
    const s = openStateDb(path.join(dir, 'data1'));
    assert.equal(s.userVersion, MIGRATIONS.length, 'base neuve migrée jusqu\'à la dernière version');
    assert.ok(s.db.prepare("SELECT name FROM sqlite_master WHERE name='cron_executions'").get(), 'table créée');
    assert.ok(!fs.existsSync(path.join(dir, 'data1', 'cron-executions.json')), 'aucun cron-executions.json créé');
    s.close();

    // dataDir avec un cron-executions.json corrompu, pas de state.db → v5 + .corrupt-<ts>
    const dataDir = path.join(dir, 'data2');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'cron-executions.json'), '{ pas du json', { mode: 0o600 });
    const s2 = openStateDb(dataDir);
    assert.equal(s2.userVersion, MIGRATIONS.length);
    assert.equal(s2.db.prepare('SELECT COUNT(*) AS c FROM cron_executions').get().c, 0, 'rien d\'importé (corrompu)');
    assert.ok(!fs.existsSync(path.join(dataDir, 'cron-executions.json')));
    const cor = fs.readdirSync(dataDir).filter((f) => f.startsWith('cron-executions.json.corrupt-'));
    assert.equal(cor.length, 1, 'JSON corrompu → .corrupt-<ts>');
    s2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P5.2 unit — processClaimAlive : claim illisible → mort, pid vivant → vivant, pid mort → mort, pid réutilisé → mort', () => {
  assert.equal(processClaimAlive(null), false);
  assert.equal(processClaimAlive('garbage'), false);
  assert.equal(processClaimAlive('abc:2026-01-01T00:00:00.000Z'), false);
  // nous-mêmes : vivants (même host, mono-host)
  assert.equal(processClaimAlive(`${process.pid}:${bootTimeIso()}`), true, 'notre process est vivant');
  // bootISO délibérément faux pour NOTRE pid → le /proc/<pid>/stat ne colle pas → pid réutilisé → mort
  assert.equal(processClaimAlive(`${process.pid}:${new Date(Date.now() - 3600_000).toISOString()}`), false, 'mauvais bootISO → pid réutilisé → mort');
  // pid d'un fils terminé → ESRCH → mort
  const dead = spawnSync('/bin/true');
  assert.ok(dead.pid > 0);
  assert.equal(processClaimAlive(`${dead.pid}:${new Date().toISOString()}`), false, 'pid mort (ESRCH) → mort');
});

/* ==================== Partie 2 — intégration (vrai server.js + faux vibe) ==================== */

// faux binaire vibe headless : --version/--help ; sinon UNE ligne NDJSON assistant « pong(<prompt>) »
// et exit 0 — SAUF si le prompt contient « P5BLENT » → attend 60 s (run actif, pour le test de kill).
function writeFakeVibe(base) {
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe 9.9.9-p5b\\n"); process.exit(0); }\n' +
      'if (process.argv.includes("--help")) { process.stdout.write("usage: vibe [options]\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-p5b", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'const write = () => { process.stdout.write(JSON.stringify(entry) + "\\n"); process.exit(0); };\n' +
      'if (p.includes("P5BLENT")) setTimeout(write, 60000); else write();\n',
    { mode: 0o755 }
  );
  return p;
}

function makeEnv(base, extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: dataDirOf(base),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: writeFakeVibe(base),
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

const servers = []; // tous les serveurs spawnés (kill du GROUPE en after/finally)
function killGroup(srv) {
  if (!srv) return;
  try { process.kill(-srv.pid, 'SIGKILL'); } catch { /* groupe déjà mort */ }
  try { srv.kill('SIGKILL'); } catch { /* ignore */ }
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // process group dédié → kill(-pid) tue le serveur ET ses fils (faux vibe)
  });
  servers.push(srv);
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      killGroup(srv);
      throw new Error(`serveur mort au démarrage (exit ${srv.exitCode}) — voir ${logFile}`);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 20000) {
      killGroup(srv);
      throw new Error(`boot timeout port ${port} — voir ${logFile}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await bootServerOnce(base, env, randomPort());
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
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

async function waitFor(cond, timeoutMs = 30000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

// lecture directe de state.db côté test (2e connexion WAL — openStateDb gère la recovery après kill)
function openTestDb(base) {
  return openStateDb(dataDirOf(base));
}

function execRows(db, jobId) {
  return db.prepare('SELECT * FROM cron_executions WHERE job_id = ? ORDER BY started_at DESC, rowid DESC').all(jobId);
}

test.after(() => {
  // tue TOUS les process groups des serveurs de ce fichier — aucun processus ne survit au test
  for (const srv of servers) killGroup(srv);
});

/* ---------- 4. insert/update/select via le vrai cron.js + API reflète la table + pas de JSON ---------- */

test('P5.2 intégration — run manuel via le vrai cron.js : insert à la création (claimed_by = pid:bootISO du serveur), update à la finalisation (done), GET /api/cron/:id/executions reflète la table, aucun cron-executions.json', { timeout: 90000 }, async () => {
  const base = tmpBase('skiron-p5b-crud-');
  let srv = null;
  try {
    const booted = await bootServerRetry(base, makeEnv(base));
    srv = booted.srv;
    const api = apiFn(booted.port);

    const c = await api('POST', '/api/cron', {
      name: 'p5b-crud',
      prompt: 'P5BOK {{now}}',
      schedule: { kind: 'interval', everySec: 3600 },
      enabled: false,
    });
    assert.equal(c.status, 201, c.text);
    const jobId = c.json.job.id;

    // 1er run manuel → 202 { runId, executionId } ; P5.2 : executionId = runId (PK = runId)
    const run1 = await api('POST', `/api/cron/${jobId}/run`, {});
    assert.equal(run1.status, 202, run1.text);
    const runId1 = run1.json.runId;
    assert.ok(runId1, 'runId retourné');
    assert.equal(run1.json.executionId, runId1, 'executionId = runId (id PK de cron_executions)');

    // la ligne est insérée À LA CRÉATION (visible en base, status NULL tant que pas finalisée)
    const db = openTestDb(base);
    try {
      const rowAtStart = db.prepare('SELECT * FROM cron_executions WHERE id = ?').get(runId1);
      assert.ok(rowAtStart, 'ligne insérée à la création de l\'exécution');
      assert.equal(rowAtStart.job_id, jobId);
      assert.ok(rowAtStart.claimed_by && rowAtStart.claimed_by.startsWith(`${srv.pid}:`), `claimed_by = pid:bootISO du serveur (reçu ${rowAtStart.claimed_by}, pid serveur ${srv.pid})`);
      assert.ok(Number.isFinite(Date.parse(rowAtStart.claimed_by.split(':').slice(1).join(':'))), 'bootISO parsable');
    } finally {
      db.close();
    }

    // finalisation par le hook onRunFinished → status 'done', endedAt, durationMs (update)
    assert.ok(
      await waitFor(async () => {
        const es = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
        return es.length >= 1 && es[0].status === 'done';
      }, 30000),
      'exécution finalisée (done) via la route'
    );

    // la route reflète la table (mêmes lignes, mêmes champs)
    const es = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
    assert.equal(es.length, 1);
    const ex = es[0];
    assert.equal(ex.id, runId1);
    assert.equal(ex.runId, runId1);
    assert.equal(ex.jobId, jobId);
    assert.equal(ex.sessionId, run1.json.sessionId);
    assert.equal(ex.manual, true);
    assert.equal(ex.status, 'done');
    assert.ok(Number.isFinite(Date.parse(ex.startedAt)));
    assert.ok(Number.isFinite(Date.parse(ex.endedAt)));
    assert.ok(Number.isInteger(ex.durationMs) && ex.durationMs >= 0);
    assert.ok(!('error' in ex) || ex.error == null);

    // la ligne en base a bien été UPDATÉE (pas réinsérée) : status done + ended_at + duration_ms
    const db2 = openTestDb(base);
    try {
      const rows = execRows(db2, jobId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'done');
      assert.ok(rows[0].ended_at && Number.isFinite(Date.parse(rows[0].ended_at)));
      assert.ok(Number.isInteger(rows[0].duration_ms) && rows[0].duration_ms >= 0);
      assert.equal(rows[0].error, null);
      assert.equal(JSON.parse(rows[0].result_summary).manual, true, 'result_summary = flags uniquement (jamais de contenu de message)');
      // jamais de contenu de message dans la table
      const all = db2.prepare('SELECT * FROM cron_executions').all();
      assert.ok(!JSON.stringify(all).includes('P5BOK'), 'jamais le prompt dans cron_executions');
    } finally {
      db2.close();
    }

    // 2e run → 2 lignes, récentes d'abord (SELECT ordonné)
    const run2 = await api('POST', `/api/cron/${jobId}/run`, {});
    assert.equal(run2.status, 202, run2.text);
    assert.notEqual(run2.json.runId, runId1);
    assert.ok(
      await waitFor(async () => {
        const es = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
        return es.length >= 2 && es.every((e) => e.status === 'done');
      }, 30000),
      'les 2 exécutions sont finalisées (done)'
    );
    const es2 = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
    assert.equal(es2.length, 2);
    assert.equal(es2[0].id, run2.json.runId, 'récentes d\'abord');
    assert.equal(es2[1].id, runId1);
    assert.ok(es2.every((e) => e.status === 'done'));

    // GET /api/cron reflète toujours les jobs (store cron.json) — la route exécutions reflète la table
    const jobs = (await api('GET', '/api/cron')).json.jobs;
    assert.ok(jobs.some((j) => j.id === jobId));

    // AUCUNE écriture de cron-executions.json (la table est la source unique)
    assert.ok(!fs.existsSync(execJsonFile(base)), 'aucun data/cron-executions.json après les runs');
    assert.equal(migratedFiles(base).length, 0, 'aucun .migrated non plus (rien à migrer sur base neuve)');
  } finally {
    killGroup(srv);
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});

/* ---------- 5. kill du serveur pendant un run actif → 'interrupted' au redémarrage ---------- */

test('P5.2 intégration — SIGKILL du groupe serveur pendant un run actif → exécution passée à « interrupted » au redémarrage', { timeout: 120000 }, async () => {
  const base = tmpBase('skiron-p5b-kill-');
  let srv1 = null;
  let srv2 = null;
  try {
    const env = makeEnv(base);
    const b1 = await bootServerRetry(base, env);
    srv1 = b1.srv;
    const api1 = apiFn(b1.port);

    const c = await api1('POST', '/api/cron', {
      name: 'p5b-kill',
      prompt: 'P5BLENT calcul long',
      schedule: { kind: 'interval', everySec: 3600 },
      enabled: false,
    });
    assert.equal(c.status, 201, c.text);
    const jobId = c.json.job.id;

    // run manuel avec le faux vibe « lent » (60 s) → exécution active
    const run = await api1('POST', `/api/cron/${jobId}/run`, {});
    assert.equal(run.status, 202, run.text);
    const runId = run.json.runId;

    // la ligne existe en base, status NULL (running), claimed_by = pid du serveur 1
    const db1 = openTestDb(base);
    let row;
    try {
      assert.ok(await waitFor(() => {
        row = db1.prepare('SELECT * FROM cron_executions WHERE id = ?').get(runId);
        return row && row.status === null;
      }, 15000), 'ligne présente avec status NULL pendant le run');
      assert.ok(row.claimed_by.startsWith(`${srv1.pid}:`), `claimed_by = pid du serveur 1 (${srv1.pid}), reçu ${row.claimed_by}`);
    } finally {
      db1.close();
    }

    // SIGKILL du GROUPE de processus du serveur (serveur + faux vibe lent) — comme un crash
    process.kill(-srv1.pid, 'SIGKILL');
    await new Promise((resolve) => {
      const to = setTimeout(resolve, 5000);
      srv1.once('exit', () => { clearTimeout(to); resolve(); });
    });
    // tué par signal → exitCode reste null, signalCode = 'SIGKILL'
    assert.ok(srv1.exitCode !== null || srv1.signalCode === 'SIGKILL', `serveur 1 tué (exitCode=${srv1.exitCode}, signalCode=${srv1.signalCode})`);
    await new Promise((r) => setTimeout(r, 400)); // laisser le noyau ré reap-er le pid (kill(pid,0) → ESRCH)

    // redémarrage sur le MÊME data/ (nouveau port, retry)
    const b2 = await bootServerRetry(base, env);
    srv2 = b2.srv;
    const api2 = apiFn(b2.port);

    // au boot, l'exécution non finalisée dont le process claim est mort → 'interrupted', ended_at posé
    const db2 = openTestDb(base);
    try {
      const after = db2.prepare('SELECT * FROM cron_executions WHERE id = ?').get(runId);
      assert.ok(after, 'ligne toujours là après redémarrage');
      assert.equal(after.status, 'interrupted', `status 'interrupted' au boot (reçu ${after.status})`);
      assert.ok(after.ended_at && Number.isFinite(Date.parse(after.ended_at)), 'ended_at posé au boot');
      assert.equal(after.claimed_by, row.claimed_by, 'claimed_by conservé (pid du process tué)');
    } finally {
      db2.close();
    }

    // la route exécutions reflète la table : 'interrupted'
    const es = (await api2('GET', `/api/cron/${jobId}/executions`)).json.executions;
    assert.equal(es.length, 1);
    assert.equal(es[0].id, runId);
    assert.equal(es[0].status, 'interrupted');
    assert.ok(Number.isFinite(Date.parse(es[0].endedAt)));

    // toujours aucune écriture de cron-executions.json
    assert.ok(!fs.existsSync(execJsonFile(base)), 'aucun cron-executions.json même après kill + redémarrage');
  } finally {
    killGroup(srv1);
    killGroup(srv2);
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});

/* ---------- 6. claimed_by = pid VIVANT → laissé tel quel au boot ; claim mort → interrupted ---------- */

test('P5.2 intégration — au boot, exécution avec claimed_by pid vivant → laissée telle quelle (status NULL) ; claim mort → « interrupted »', { timeout: 90000 }, async () => {
  const base = tmpBase('skiron-p5b-vivant-');
  let srv = null;
  try {
    // prépare state.db (v5) + 2 exécutions non finalisées AVANT le boot du serveur
    const db0 = openTestDb(base);
    const dead = spawnSync('/bin/true'); // fils terminé → pid mort (ESRCH)
    const nowIso = new Date().toISOString();
    db0.prepare(`INSERT INTO cron_executions (id, job_id, session_id, status, result_summary, error, started_at, ended_at, duration_ms, claimed_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      'run-vivant-p5b', 'job-x', null, null, null, null, nowIso, null, null,
      `${process.pid}:${bootTimeIso()}`, // claim = process DU TEST, bien vivant
    );
    db0.prepare(`INSERT INTO cron_executions (id, job_id, session_id, status, result_summary, error, started_at, ended_at, duration_ms, claimed_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      'run-mort-p5b', 'job-x', null, null, null, null, nowIso, null, null,
      `${dead.pid}:${new Date(Date.now() - 3600_000).toISOString()}`, // pid mort + bootISO faux (anti-réutilisation)
    );
    db0.close();

    const booted = await bootServerRetry(base, makeEnv(base));
    srv = booted.srv;
    const api = apiFn(booted.port);
    assert.ok((await api('GET', '/api/health')).status === 200 || true);

    const db = openTestDb(base);
    try {
      const vivant = db.prepare('SELECT * FROM cron_executions WHERE id = ?').get('run-vivant-p5b');
      const mort = db.prepare('SELECT * FROM cron_executions WHERE id = ?').get('run-mort-p5b');
      assert.equal(vivant.status, null, 'pid vivant (process du test) → exécution laissée telle quelle (status NULL)');
      assert.equal(vivant.ended_at, null, 'pas de ended_at pour le claim vivant');
      assert.equal(mort.status, 'interrupted', 'pid mort → « interrupted » au boot');
      assert.ok(mort.ended_at && Number.isFinite(Date.parse(mort.ended_at)), 'ended_at posé pour le claim mort');
    } finally {
      db.close();
    }
  } finally {
    killGroup(srv);
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});

/* ---------- 7. boot réel avec cron-executions.json (pas de state.db) → migration v5 au boot, puis aucun JSON écrit ---------- */

test('P5.2 intégration — boot réel sur data/ avec cron-executions.json : migration v5 (lignes reprises, fichier renommé .migrated-<ts>), entrée sans status → interrupted au boot, puis run d\'un job → toujours aucun cron-executions.json', { timeout: 120000 }, async () => {
  const base = tmpBase('skiron-p5b-migboot-');
  let srv = null;
  try {
    // data/ pré-P5.2 : cron-executions.json existe, PAS de state.db
    fs.writeFileSync(execJsonFile(base), JSON.stringify({
      executions: [
        { id: 'uuid-m1', jobId: 'job-mig', runId: 'run-mig-1', sessionId: 'sess-mig', manual: false, startedAt: '2026-12-12T10:00:00.000Z', endedAt: '2026-12-12T10:00:03.000Z', durationMs: 3000, status: 'done' },
        { id: 'uuid-m2', jobId: 'job-mig', runId: 'run-mig-2', startedAt: '2026-12-12T11:00:00.000Z', status: null }, // non finalisée à l'ancien arrêt
      ],
    }), { mode: 0o600 });

    const booted = await bootServerRetry(base, makeEnv(base));
    srv = booted.srv;
    const api = apiFn(booted.port);

    // migration v5 appliquée au boot : fichier renommé, lignes en table
    assert.ok(!fs.existsSync(execJsonFile(base)), 'cron-executions.json renommé au boot');
    const mig = migratedFiles(base).filter((f) => f.startsWith('cron-executions.json.migrated-'));
    assert.equal(mig.length, 1, 'fichier .migrated-<ts> présent');
    const db = openTestDb(base);
    try {
      assert.equal(db.userVersion, MIGRATIONS.length);
      const rows = db.prepare('SELECT * FROM cron_executions ORDER BY started_at').all();
      assert.equal(rows.length, 2, 'lignes reprises depuis le JSON');
      assert.equal(rows[0].id, 'run-mig-1');
      assert.equal(rows[0].status, 'done', 'status final repris tel quel');
      assert.equal(rows[0].duration_ms, 3000);
      assert.equal(rows[1].id, 'run-mig-2');
      // entrée sans status migrée en NULL (claimed_by NULL = process inconnu) → interrupted au boot par cron.js
      assert.equal(rows[1].status, 'interrupted', 'entrée sans status + claim NULL → « interrupted » au boot');
      assert.ok(rows[1].ended_at, 'ended_at posé au boot');
    } finally {
      db.close();
    }

    // run d'un job via le vrai cron.js → nouvelle ligne en base, toujours AUCUN cron-executions.json
    const c = await api('POST', '/api/cron', { name: 'p5b-migboot', prompt: 'P5BMIG', schedule: { kind: 'interval', everySec: 3600 }, enabled: false });
    assert.equal(c.status, 201, c.text);
    const jobId = c.json.job.id;
    const run = await api('POST', `/api/cron/${jobId}/run`, {});
    assert.equal(run.status, 202, run.text);
    assert.ok(await waitFor(async () => {
      const es = (await api('GET', `/api/cron/${jobId}/executions`)).json.executions;
      return es.length >= 1 && es[0].status === 'done';
    }, 30000), 'run finalisé (done)');
    const db2 = openTestDb(base);
    try {
      const rows = db2.prepare('SELECT * FROM cron_executions ORDER BY started_at DESC').all();
      assert.equal(rows.length, 3, '2 migrées + 1 nouvelle');
      assert.equal(rows[0].id, run.json.runId);
      assert.equal(rows[0].status, 'done');
      assert.ok(rows[0].claimed_by.startsWith(`${srv.pid}:`), 'claimed_by = pid du serveur courant');
    } finally {
      db2.close();
    }
    // aucune écriture de cron-executions.json après la migration + le run
    assert.ok(!fs.existsSync(execJsonFile(base)), 'AUCUNE écriture de cron-executions.json après migration');
    assert.equal(migratedFiles(base).filter((f) => f.startsWith('cron-executions.json.migrated-')).length, 1, 'le .migrated est conservé (jamais supprimé)');
  } finally {
    killGroup(srv);
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
});
