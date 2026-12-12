// tests/fix-S9.test.js — correctif S9 (audit 2026-12-12 §1 « divers, faible ») : le rate-limit
// derrière proxy bloquait tout le monde (5 mauvais logins d'un attaquant = admin bloqué 60 s ;
// 20 échecs Bearer = toute l'API bloquée pour tous quand tous les clients partagent l'IP du proxy).
//
// Correctif (src/core/auth.js uniquement) : rate-limit en DOUBLE DIMENSION, IP + empreinte
// d'identifiant (SHA-256 hex du secret soumis — token de login ou bearer — jamais loggué) :
//   - /api/login : empreinte = hash du token soumis, plafond 5/60 s par dimension ;
//   - échecs Bearer (API) : empreinte = hash du bearer présenté, plafond 20/60 s par dimension ;
//   - le blocage (429) n'intervient que si LES DEUX dimensions (IP ET empreinte) dépassent
//     le plafond. Le rate-limit par IP reste en parallèle (dimension IP toujours suivie).
//
// Scénarios testés (vrai serveur booté en process fils, faux binaire vibe — AUCUN vrai run) :
//   1. 5 mauvais logins avec 5 tokens DIFFÉRENTS depuis 127.0.0.1 → le 6e avec le BON token → 200 ;
//   2. 5 mauvais logins avec le MÊME mauvais token → 6e (bon token) → 429 (empreinte épuisée) ;
//   3. 20 mauvais Bearer variés → le 21e avec le bon bearer → 200 ;
//   4. 20 mauvais Bearer identiques → 21e → 429 + Retry-After (toute l'API bloquée pour cette IP) ;
//   + tests unitaires createAuth (rateLimitOk/verifyToken/authenticate) et vérification que ni
//     les secrets soumis ni leurs empreintes SHA-256 n'apparaissent dans les logs serveur.
// Ports aléatoires 17000–17499 avec retry (contrat §49.1). Répertoires temporaires.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S9.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAuth } from '../src/core/auth.js';
import { bearerRetryAfter } from '../src/core/httpd.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'S'.repeat(32);
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* ================= Helpers ================= */

function writeFakeVibe(dir) {
  const p = path.join(dir, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const args = process.argv.slice(2);\n' +
      'if (args[0] === "--version") { process.stdout.write("vibe-stub 9.9.9-test\\n"); process.exit(0); }\n' +
      'if (args[0] === "--help" || args[0] === "-h") {\n' +
      '  process.stdout.write("Usage: vibe [OPTIONS]\\n  --enabled-tools <ENABLED_TOOLS>\\n  -p, --prompt <PROMPT>\\n");\n' +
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
  return p;
}

async function bootServer(base) {
  const stub = writeFakeVibe(base);
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: stub,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_VIBE_ACP_BIN: '/bin/false',
    VIBECODEWEB_AUTOTITLE: '0',
    VIBECODEWEB_PAIRING: '0', // le test S9 ne porte pas sur la barrière pairing
    VIBECODEWEB_STUB_LOG: path.join(base, 'stub-spawns.log'),
  };
  const logFile = path.join(base, 'server.log');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const port = 17000 + Math.floor(Math.random() * 500); // contrat §49.1 : 17000–17499 avec retry
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...env, VIBECODEWEB_PORT: String(port) },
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
      if (ok) return { child, port, baseUrl, logFile };
      lastErr = new Error(`port ${port} non utilisable`);
    } catch (e) {
      lastErr = e;
    }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error('boot du serveur de test impossible');
}

// Un serveur neuf par scénario : les maps de rate-limit (IP + empreintes) sont ainsi isolées.
async function withServer(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s9-'));
  let srv = null;
  try {
    srv = await bootServer(base);
    await fn(srv);
  } finally {
    if (srv) {
      try { srv.child.kill('SIGTERM'); } catch { /* ignore */ }
      try { srv.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  }
}

async function login(baseUrl, token) {
  const r = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vibecodeweb' },
    body: JSON.stringify({ token }),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function metaWithBearer(baseUrl, bearer) {
  const r = await fetch(`${baseUrl}/api/meta`, { headers: { Authorization: `Bearer ${bearer}` } });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text, headers: r.headers };
}

/* ================= Scénarios intégration (vrai serveur) ================= */

test('S9 login — 5 mauvais tokens DIFFÉRENTS depuis 127.0.0.1 : le 6e avec le BON token réussit (200)', async () => {
  await withServer(async ({ baseUrl, logFile }) => {
    const bad = [];
    for (let i = 0; i < 5; i++) {
      const t = `mauvais-login-${i}-S9`;
      bad.push(t);
      const r = await login(baseUrl, t);
      assert.equal(r.status, 401, `mauvais login #${i + 1} → 401`);
      assert.equal(r.json.error, 'unauthorized');
    }
    const ok = await login(baseUrl, TOKEN);
    assert.equal(ok.status, 200, '6e login avec le BON token → 200 (IP à 5 tentatives mais empreintes dispersées)');
    assert.equal(ok.json.ok, true);
    assert.ok(ok.headers.get('set-cookie'), 'cookie de session posé au login réussi');
    // preuve « jamais loggué » : ni les secrets soumis ni leurs empreintes SHA-256 dans les logs
    const log = fs.readFileSync(logFile, 'utf8');
    for (const t of [...bad, TOKEN]) {
      assert.ok(!log.includes(t), `le secret soumis n'apparaît jamais dans les logs : ${t.slice(0, 12)}…`);
      assert.ok(!log.includes(sha256hex(t)), `l'empreinte sha256 n'apparaît jamais dans les logs : ${t.slice(0, 12)}…`);
    }
  });
});

test('S9 login — 5 mauvais logins avec le MÊME mauvais token : 6e (bon token) bloqué 429 (empreinte épuisée)', async () => {
  await withServer(async ({ baseUrl, logFile }) => {
    const t = 'mauvais-login-identique-S9';
    for (let i = 0; i < 5; i++) {
      const r = await login(baseUrl, t);
      assert.equal(r.status, 401, `mauvais login #${i + 1} (même token) → 401`);
    }
    const r = await login(baseUrl, TOKEN);
    assert.equal(r.status, 429, '6e login (bon token) → 429 : IP ET empreinte du mauvais token épuisées');
    assert.equal(r.json.error, 'rate_limited');
    const log = fs.readFileSync(logFile, 'utf8');
    assert.ok(!log.includes(t), 'le mauvais token jamais loggué');
    assert.ok(!log.includes(sha256hex(t)), "l'empreinte du mauvais token jamais logguée");
  });
});

test('S9 Bearer — 20 bearers DIFFÉRENTS depuis 127.0.0.1 : le 21e avec le bon bearer passe (200)', async () => {
  await withServer(async ({ baseUrl }) => {
    for (let i = 0; i < 20; i++) {
      const r = await metaWithBearer(baseUrl, `mauvais-bearer-${i}-S9`);
      assert.equal(r.status, 401, `mauvais bearer #${i + 1} → 401`);
    }
    const ok = await metaWithBearer(baseUrl, TOKEN);
    assert.equal(ok.status, 200, '21e requête avec le bon bearer → 200 (IP à 20 échecs mais empreintes dispersées)');
    assert.equal(ok.json.ok, true);
  });
});

test('S9 Bearer — 20 bearers IDENTIQUES depuis 127.0.0.1 : 21e bloqué 429 + Retry-After (IP + empreinte épuisées)', async () => {
  await withServer(async ({ baseUrl }) => {
    const t = 'mauvais-bearer-identique-S9';
    for (let i = 0; i < 20; i++) {
      const r = await metaWithBearer(baseUrl, t);
      assert.equal(r.status, 401, `mauvais bearer #${i + 1} (identique) → 401`);
    }
    const r = await metaWithBearer(baseUrl, TOKEN);
    assert.equal(r.status, 429, '21e requête (bon bearer) → 429 : toute l\'API bloquée pour cette IP');
    assert.equal(r.json.error, 'rate_limited');
    assert.ok(Number(r.headers.get('retry-after')) > 0, 'Retry-After présent sur le 429');
  });
});

/* ================= Tests unitaires (createAuth en direct) ================= */

test('S9 unit — login : rateLimitOk + verifyToken, double dimension (tokens variés vs identique)', () => {
  const logger = { audit() {}, info() {}, warn() {} };
  const mk = () => createAuth({ token: TOKEN, sessionTtlSec: 3600, trustProxy: false }, logger);

  // 5 mauvais tokens différents depuis la même IP → la 6e tentative (bon token) est acceptée
  const a = mk();
  for (let i = 0; i < 5; i++) {
    assert.equal(a.rateLimitOk('10.0.0.1'), true, `tentative ${i + 1} acceptée`);
    assert.equal(a.verifyToken(`bad-${i}`), false, 'mauvais token refusé');
  }
  assert.equal(a.rateLimitOk('10.0.0.1'), true, '6e : IP épuisée mais empreintes dispersées → acceptée');
  assert.equal(a.verifyToken(TOKEN), true, 'bon token accepté');
  assert.equal(a.rateLimitOk('10.9.9.9'), true, 'autre IP non limitée');

  // 5 mauvais logins avec le MÊME token → la 6e est refusée (empreinte épuisée + IP épuisée)
  const b = mk();
  for (let i = 0; i < 5; i++) {
    assert.equal(b.rateLimitOk('10.0.0.2'), true, `tentative ${i + 1} acceptée`);
    assert.equal(b.verifyToken('bad-same'), false);
  }
  assert.equal(b.rateLimitOk('10.0.0.2'), false, '6e : IP + empreinte épuisées → refusée (429 côté serveur)');
  assert.equal(b.verifyToken(TOKEN), true, 'la vérification du token elle-même est inchangée');

  // compat historique : sans aucune empreinte enregistrée, la dimension IP seule bloque (5/60 s)
  const c = mk();
  for (let i = 0; i < 5; i++) assert.equal(c.rateLimitOk('10.0.0.3'), true, `tentative ${i + 1}`);
  assert.equal(c.rateLimitOk('10.0.0.3'), false, '6e tentative refusée (IP seule, comme avant S9)');
});

test('S9 unit — bearer : 20 bearers variés → pas de 429 httpd ; 20 identiques → 429 (bearerRetryAfter)', () => {
  const logger = { audit() {}, info() {}, warn() {} };
  const a = createAuth({ token: TOKEN, sessionTtlSec: 3600, trustProxy: false }, logger);
  const req = (b) => ({ headers: { authorization: `Bearer ${b}` } }); // pas de socket → IP '-'
  for (let i = 0; i < 20; i++) assert.equal(a.authenticate(req(`ubad-${i}`)), null, `bearer varié #${i + 1} → null`);
  assert.equal(bearerRetryAfter('-'), 0, '20 bearers variés : bucket IP de httpd NON rempli → pas de 429 global');
  for (let i = 0; i < 20; i++) assert.equal(a.authenticate(req('ubad-same')), null, `bearer identique #${i + 1} → null`);
  assert.ok(bearerRetryAfter('-') > 0, '20 bearers identiques : IP + empreinte épuisées → 429 + Retry-After httpd');
  // le bon bearer reste accepté par authenticate (le 429 part du pré-routage de httpd)
  assert.deepEqual(a.authenticate(req(TOKEN)), { via: 'bearer' });
});
