// tests/feat-connectors.test.js — Bloc B5 de CONTRACT-FEATURES.md : catalogue de connecteurs
// prêts à l'emploi (src/features/connectors.js).
//  - partie unitaire : fonctions pures (catalogue statique, rate limiter, projections,
//    store tools.json avec répertoires temporaires, refus SSRF de httpsGetStatus) + routes
//    invoquées directement via le kit wrap (ctx mock, sender HTTPS injecté — aucun réseau) ;
//  - partie intégration : boot du VRAI serveur en process fils (style tests/v9.cron.test.js,
//    répertoires temporaires, faux binaire vibe, token factice) — auth 401 / CSRF 403,
//    catalogue, activation en un clic → entrée source:'catalog' dans data/tools.json (0600,
//    outil custom pré-existant préservé), 409 doublon / conflit de nom, toggle, delete,
//    /test credential_missing + rate-limit 429 + invariant « aucun secret dans les réponses,
//    le fichier ou l'audit » avec CONNECTOR_GMAIL_TOKEN=test posée par le test.
// Hermétique : aucun accès au checkout principal, aucun secret réel, répertoires tmp.
// Lancer : env -u LD_LIBRARY_PATH node --test tests/feat-connectors.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  register,
  __test,
  CATALOG,
  getTemplate,
  createRateLimiter,
  readToolsFile,
  writeToolsFile,
  httpsGetStatus,
} from '../src/features/connectors.js';
import { HttpError, RE_ID } from '../src/features/mcp.js';
import { NATIVE_TOOLS } from '../src/mcp-tools-server.js';

// Export de test du module (pattern du repo, cf. tests/fix-S4.test.js avec tools.js)
const {
  SOURCE_CATALOG,
  RE_ENV_VAR,
  RE_CATALOG_ID,
  RE_TOOL_NAME,
  RATE_MAX,
  RATE_WINDOW_MS,
  buildInstanceEntry,
  publicInstance,
  publicCatalogEntry,
  assertCatalogSane,
} = __test;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ==================== Partie 1 — tests unitaires ==================== */

test('B5 unit — catalogue statique : 5 connecteurs, formats stricts, https+GET, scopes read-only, aucun shadow natif', () => {
  assert.equal(CATALOG.length, 5);
  assert.deepEqual(CATALOG.map((t) => t.id), ['gmail', 'google_drive', 'google_calendar', 'github', 'notion']);
  const nativeFull = new Set(NATIVE_TOOLS.map((t) => t.name));
  const nativeBare = new Set(NATIVE_TOOLS.map((t) => (t.name.startsWith('vcw_') ? t.name.slice(4) : t.name)));
  for (const tpl of CATALOG) {
    assert.match(tpl.id, RE_CATALOG_ID, `catalogId ${tpl.id}`);
    assert.match(tpl.envVar, RE_ENV_VAR, `envVar ${tpl.envVar}`);
    assert.match(tpl.envVar, /^CONNECTOR_/, 'variable dédiée préfixée CONNECTOR_');
    assert.match(tpl.tool.name, RE_TOOL_NAME, `nom outil ${tpl.tool.name}`);
    assert.ok(!nativeFull.has(tpl.tool.name) && !nativeBare.has(tpl.tool.name), `pas de shadow natif : ${tpl.tool.name}`);
    assert.equal(tpl.tool.method, 'GET', 'read-only : GET uniquement');
    for (const u of [tpl.tool.url, tpl.test.url]) {
      const parsed = new URL(u);
      assert.equal(parsed.protocol, 'https:', `URL https : ${u}`);
    }
    assert.ok(Array.isArray(tpl.scopes) && tpl.scopes.length > 0, 'scopes documentés');
    // scopes read-only par défaut
    const scopes = tpl.scopes.join(' ');
    assert.ok(!/\.auth\/(gmail|drive|calendar)$/.test(scopes), 'pas de scope full-access Google');
    assert.ok(!/(^|\s)repo(\s|$)/.test(scopes), 'pas de scope GitHub « repo » (full)');
    // aucun secret dans le catalogue : que des NOMS de variables d'environnement
    const blob = JSON.stringify(tpl);
    assert.ok(!/Bearer\s+\S+/i.test(blob), 'pas de header Authorization en clair dans le catalogue');
  }
  assert.doesNotThrow(() => assertCatalogSane());
});

test('B5 unit — getTemplate : connu / inconnu', () => {
  assert.equal(getTemplate('gmail').envVar, 'CONNECTOR_GMAIL_TOKEN');
  assert.equal(getTemplate('notion').envVar, 'CONNECTOR_NOTION_TOKEN');
  assert.equal(getTemplate('inconnu'), null);
  assert.equal(getTemplate(''), null);
  assert.equal(getTemplate(undefined), null);
});

test('B5 unit — createRateLimiter : fenêtre glissante, retryAfterSec, clés indépendantes, now injectable', () => {
  const rl = createRateLimiter({ windowMs: 60_000, max: 3 });
  const t0 = 1_000_000;
  assert.deepEqual(rl.check('ip1', t0), { ok: true, retryAfterSec: 0 });
  assert.equal(rl.check('ip1', t0 + 1000).ok, true);
  assert.equal(rl.check('ip1', t0 + 2000).ok, true);
  const blocked = rl.check('ip1', t0 + 3000);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec >= 1 && blocked.retryAfterSec <= 60, `retryAfterSec borné (${blocked.retryAfterSec})`);
  // clé indépendante
  assert.equal(rl.check('ip2', t0 + 3000).ok, true);
  // après la fenêtre, à nouveau ok
  assert.equal(rl.check('ip1', t0 + 61_000).ok, true);
  // défaut = constantes du module
  const def = createRateLimiter();
  for (let i = 0; i < RATE_MAX; i++) assert.equal(def.check('k', 5000 + i).ok, true);
  assert.equal(def.check('k', 5000 + RATE_MAX).ok, false);
  assert.equal(RATE_WINDOW_MS, 60_000);
});

test('B5 unit — buildInstanceEntry : entrée tools source:catalog, credentialEnv = NOM de variable, aucun secret', () => {
  const tpl = getTemplate('gmail');
  const e = buildInstanceEntry(tpl);
  assert.match(e.id, RE_ID);
  assert.equal(e.source, SOURCE_CATALOG);
  assert.equal(e.catalogId, 'gmail');
  assert.equal(e.credentialEnv, 'CONNECTOR_GMAIL_TOKEN', 'NOM de variable, jamais la valeur');
  assert.deepEqual(e.scopes, tpl.scopes);
  assert.equal(e.type, 'http');
  assert.equal(e.http.method, 'GET');
  assert.equal(e.http.url, tpl.tool.url);
  assert.equal(e.enabled, true);
  assert.deepEqual(e.params, { type: 'object', properties: {} });
  assert.ok(e.createdAt && e.updatedAt);
  // aucun secret : pas de Authorization dans les headers, pas de valeur de token nulle part
  assert.ok(!('Authorization' in (e.http.headers || {})), 'pas de header Authorization stocké');
  const blob = JSON.stringify(e);
  assert.ok(!/Bearer\s+\S+/i.test(blob));
  // les scopes sont copiés (pas de référence partagée mutable)
  e.scopes.push('x');
  assert.ok(!tpl.scopes.includes('x'));
});

test('B5 unit — publicInstance / publicCatalogEntry : whitelist de champs, credentialConfigured depuis le template', () => {
  const tpl = getTemplate('github');
  const entry = buildInstanceEntry(tpl);
  delete process.env.CONNECTOR_GITHUB_TOKEN;
  let pub = publicInstance(entry, tpl);
  assert.equal(pub.credentialConfigured, false);
  assert.equal(pub.credentialEnv, 'CONNECTOR_GITHUB_TOKEN');
  assert.equal(pub.source, 'catalog');
  assert.ok(!('http' in pub), 'pas de bloc http brut (headers) dans la vue publique');
  assert.ok(!JSON.stringify(pub).includes('User-Agent'), 'pas de headers dans la vue publique');
  process.env.CONNECTOR_GITHUB_TOKEN = 'unit-test-token';
  try {
    pub = publicInstance(entry, tpl);
    assert.equal(pub.credentialConfigured, true);
    assert.ok(!JSON.stringify(pub).includes('unit-test-token'), 'jamais la valeur du token dans la réponse');
  } finally {
    delete process.env.CONNECTOR_GITHUB_TOKEN;
  }
  // entrée orpheline (catalogId inconnu, tools.json édité à la main) : vue minimale, pas de credentialEnv
  const orphan = publicInstance({ ...entry, catalogId: 'zzz' }, null);
  assert.equal(orphan.invalid, true);
  assert.ok(!('credentialEnv' in orphan), 'pas de credentialEnv pour une entrée orpheline');
  // credentialConfigured ne suit PAS un credentialEnv bricolé dans tools.json
  const bricolé = publicInstance({ ...entry, credentialEnv: 'VIBECODEWEB_TOKEN' }, tpl);
  assert.equal(bricolé.credentialEnv, 'CONNECTOR_GITHUB_TOKEN', 'le template fait foi, pas l entrée');
  // publicCatalogEntry : sans instance puis avec
  const sans = publicCatalogEntry(tpl, []);
  assert.equal(sans.instance, null);
  assert.equal(sans.id, 'github');
  assert.equal(sans.envVar, 'CONNECTOR_GITHUB_TOKEN');
  assert.ok(!JSON.stringify(sans).includes('unit-test-token'));
  const avec = publicCatalogEntry(tpl, [entry]);
  assert.deepEqual(avec.instance, { id: entry.id, enabled: true });
});

test('B5 unit — store tools.json : round-trip atomique 0600, préservation des outils custom, anti-symlink, JSON invalide', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b5-unit-'));
  try {
    const dataDir = path.join(base, 'data');
    const ctx = { config: { dataDir } };
    // absent → liste vide
    assert.deepEqual(readToolsFile(ctx), []);
    // round-trip en préservant un outil custom existant
    const custom = { id: 'custom-1', name: 'mon_outil', description: 'custom', type: 'http', params: { type: 'object', properties: {} }, http: { method: 'GET', url: 'https://example.com' }, enabled: true };
    writeToolsFile(ctx, [custom]);
    const file = path.join(dataDir, 'tools.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'tools.json en 0600');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Array.isArray(raw.tools), 'forme { tools: [...] } comme tools.js');
    const tpl = getTemplate('gmail');
    const inst = buildInstanceEntry(tpl);
    writeToolsFile(ctx, [...readToolsFile(ctx), inst]);
    const back = readToolsFile(ctx);
    assert.equal(back.length, 2);
    assert.deepEqual(back.find((t) => t.id === 'custom-1'), custom, 'outil custom préservé tel quel');
    assert.equal(back.find((t) => t.id === inst.id).source, 'catalog');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // pas de fichier temporaire résiduel
    assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.includes('.tmp-')), []);
    // JSON invalide → HttpError 500
    fs.writeFileSync(file, '{ pas du json', { mode: 0o600 });
    assert.throws(() => readToolsFile(ctx), (e) => e instanceof HttpError && e.status === 500);
    // anti-symlink : tools.json lien symbolique → refus en lecture ET en écriture
    fs.unlinkSync(file);
    const outside = path.join(base, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ tools: [] }));
    fs.symlinkSync(outside, file);
    assert.throws(() => readToolsFile(ctx), (e) => e instanceof HttpError && /lien symbolique/.test(e.message));
    assert.throws(() => writeToolsFile(ctx, []), (e) => e instanceof HttpError && /lien symbolique/.test(e.message));
    assert.equal(JSON.parse(fs.readFileSync(outside, 'utf8')).tools.length, 0, 'la cible du symlink n a pas été écrite');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('B5 unit — httpsGetStatus : refus SSRF et read-only AVANT tout réseau (http, IP interne littérale, méthode non GET, URL invalide)', async () => {
  await assert.rejects(httpsGetStatus('http://example.com/x'), /https/);
  await assert.rejects(httpsGetStatus('https://127.0.0.1/x'), /SSRF|interne/);
  await assert.rejects(httpsGetStatus('https://192.168.1.10/x'), /SSRF|interne/);
  await assert.rejects(httpsGetStatus('https://10.0.0.5/x'), /SSRF|interne/);
  await assert.rejects(httpsGetStatus('https://[::1]/x'), /SSRF|interne/);
  await assert.rejects(httpsGetStatus('https://169.254.169.254/latest/meta-data'), /SSRF|interne/);
  await assert.rejects(httpsGetStatus('https://example.com/', { method: 'POST' }), /GET/);
  await assert.rejects(httpsGetStatus('https://example.com/', { method: 'DELETE' }), /GET/);
  await assert.rejects(httpsGetStatus('pas une url'), /URL invalide/);
});

/* ---------- routes invoquées directement (ctx mock, wrap réel, sender injecté) ---------- */

function makeCtx(dataDir, { authed = true } = {}) {
  const routes = [];
  const audits = [];
  const ctx = {
    app: {
      get: (p, h) => routes.push({ method: 'GET', pattern: p, handler: h }),
      post: (p, h) => routes.push({ method: 'POST', pattern: p, handler: h }),
      delete: (p, h) => routes.push({ method: 'DELETE', pattern: p, handler: h }),
    },
    config: { dataDir },
    logger: { audit: (...a) => audits.push(a), info: () => {}, warn: () => {}, error: () => {} },
    auth: { authenticate: () => authed },
  };
  register(ctx);
  return { ctx, routes, audits };
}

async function callRoute(routes, method, pattern, { params = {}, body = {}, ip = '10.1.2.3', xw = true, auth = true } = {}) {
  const r = routes.find((x) => x.method === method && x.pattern === pattern);
  assert.ok(r, `route ${method} ${pattern} enregistrée`);
  const out = { status: null, body: null };
  const res = { json: (s, b) => { out.status = s; out.body = b; } };
  const headers = {};
  if (xw) headers['x-requested-with'] = 'vibecodeweb';
  await r.handler({ req: { headers, socket: { remoteAddress: ip } }, res, params, query: {}, body, ip });
  return out;
}

function seedTools(dataDir, tools) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, 'tools.json'), JSON.stringify({ tools }, null, 2), { mode: 0o600 });
}

test('B5 unit — routes : auth 401 / CSRF 403 via wrap, catalogue et liste sans secret', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b5-routes-'));
  try {
    const dataDir = path.join(base, 'data');
    // non authentifié → 401 sur toutes les routes
    const ko = makeCtx(dataDir, { authed: false });
    for (const [m, p] of [['GET', '/api/connectors/catalog'], ['GET', '/api/connectors'], ['POST', '/api/connectors'], ['POST', '/api/connectors/:id/toggle'], ['POST', '/api/connectors/:id/test'], ['DELETE', '/api/connectors/:id']]) {
      const r = await callRoute(ko.routes, m, p, { params: { id: 'x' }, body: { catalogId: 'gmail' } });
      assert.equal(r.status, 401, `${m} ${p} → 401 sans auth`);
      assert.equal(r.body.error, 'unauthorized');
    }
    // authentifié mais sans X-Requested-With sur une mutante → 403
    const ok = makeCtx(dataDir);
    const csrf = await callRoute(ok.routes, 'POST', '/api/connectors', { body: { catalogId: 'gmail' }, xw: false });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.body.error, 'forbidden');
    // catalogue : 5 templates, aucun secret
    const cat = await callRoute(ok.routes, 'GET', '/api/connectors/catalog');
    assert.equal(cat.status, 200);
    assert.equal(cat.body.connectors.length, 5);
    assert.ok(!JSON.stringify(cat.body).includes('Bearer'), 'pas de Bearer dans le catalogue');
    const gmail = cat.body.connectors.find((c) => c.id === 'gmail');
    assert.equal(gmail.envVar, 'CONNECTOR_GMAIL_TOKEN');
    assert.equal(gmail.instance, null);
    assert.equal(gmail.credentialConfigured, false);
    // liste vide au départ
    const list = await callRoute(ok.routes, 'GET', '/api/connectors');
    assert.deepEqual(list.body, { connectors: [] });
    // audit présent pour les appels
    const flat = ok.audits.map((a) => a[0]);
    assert.ok(flat.some((e) => e && e.action === 'connectors.catalog'));
    assert.ok(flat.some((e) => e && e.action === 'connectors.list'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('B5 unit — routes : POST create 201/400/409, entrée source:catalog dans tools.json, custom préservé', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b5-create-'));
  try {
    const dataDir = path.join(base, 'data');
    const custom = { id: 'custom-1', name: 'notion', description: 'outil custom existant', type: 'http', params: { type: 'object', properties: {} }, http: { method: 'GET', url: 'https://example.com' }, enabled: true };
    seedTools(dataDir, [custom]);
    const { routes, audits } = makeCtx(dataDir);

    // 400 catalogId inconnu / absent / type invalide
    for (const body of [{ catalogId: 'zzz' }, {}, { catalogId: 42 }, null]) {
      const r = await callRoute(routes, 'POST', '/api/connectors', { body });
      assert.equal(r.status, 400, `400 pour ${JSON.stringify(body)}`);
      assert.equal(r.body.error, 'bad_request');
    }
    // 409 conflit de nom avec l'outil custom « notion »
    const clash = await callRoute(routes, 'POST', '/api/connectors', { body: { catalogId: 'notion' } });
    assert.equal(clash.status, 409);
    assert.equal(clash.body.error, 'conflict');
    // 201 création gmail
    const created = await callRoute(routes, 'POST', '/api/connectors', { body: { catalogId: 'gmail' } });
    assert.equal(created.status, 201);
    const conn = created.body.connector;
    assert.equal(conn.catalogId, 'gmail');
    assert.equal(conn.source, 'catalog');
    assert.equal(conn.credentialEnv, 'CONNECTOR_GMAIL_TOKEN');
    assert.equal(conn.enabled, true);
    assert.match(conn.id, RE_ID);
    assert.ok(!JSON.stringify(created.body).includes('Bearer'));
    // l'entrée est bien dans tools.json, à côté de l'outil custom préservé
    const tools = readToolsFile({ config: { dataDir } });
    assert.equal(tools.length, 2);
    assert.deepEqual(tools.find((t) => t.id === 'custom-1'), custom);
    const entry = tools.find((t) => t.id === conn.id);
    assert.equal(entry.source, 'catalog');
    assert.equal(entry.credentialEnv, 'CONNECTOR_GMAIL_TOKEN');
    assert.equal(fs.statSync(path.join(dataDir, 'tools.json')).mode & 0o777, 0o600);
    // 409 doublon (même catalogId déjà activé)
    const dup = await callRoute(routes, 'POST', '/api/connectors', { body: { catalogId: 'gmail' } });
    assert.equal(dup.status, 409);
    // le catalogue reflète l'instance
    const cat = await callRoute(routes, 'GET', '/api/connectors/catalog');
    assert.deepEqual(cat.body.connectors.find((c) => c.id === 'gmail').instance, { id: conn.id, enabled: true });
    // audit de création sans secret
    const flat = audits.map((a) => a[0]);
    assert.ok(flat.some((e) => e && e.action === 'connectors.create' && e.status === 'ok'));
    assert.ok(!JSON.stringify(flat).includes('Bearer'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('B5 unit — routes : toggle (400/404/persistance), delete (404/ok), routes :id ne touchent pas les outils custom', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b5-toggle-'));
  try {
    const dataDir = path.join(base, 'data');
    const custom = { id: 'custom-1', name: 'mon_outil', description: 'custom', type: 'http', params: { type: 'object', properties: {} }, http: { method: 'GET', url: 'https://example.com' }, enabled: true };
    seedTools(dataDir, [custom]);
    const { routes } = makeCtx(dataDir);
    const created = await callRoute(routes, 'POST', '/api/connectors', { body: { catalogId: 'github' } });
    const id = created.body.connector.id;

    // toggle : 400 sans enabled booléen
    const bad = await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id }, body: {} });
    assert.equal(bad.status, 400);
    const bad2 = await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id }, body: { enabled: 'oui' } });
    assert.equal(bad2.status, 400);
    // toggle off puis on, persisté dans tools.json
    const off = await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id }, body: { enabled: false } });
    assert.equal(off.status, 200);
    assert.equal(off.body.connector.enabled, false);
    let entry = readToolsFile({ config: { dataDir } }).find((t) => t.id === id);
    assert.equal(entry.enabled, false);
    const on = await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id }, body: { enabled: true } });
    assert.equal(on.body.connector.enabled, true);
    // id invalide / inconnu / outil custom → 404 (jamais de mutation d'un outil custom)
    assert.equal((await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id: '../x' }, body: { enabled: true } })).status, 400);
    assert.equal((await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id: 'inconnu' }, body: { enabled: true } })).status, 404);
    assert.equal((await callRoute(routes, 'POST', '/api/connectors/:id/toggle', { params: { id: 'custom-1' }, body: { enabled: false } })).status, 404);
    assert.equal((await callRoute(routes, 'DELETE', '/api/connectors/:id', { params: { id: 'custom-1' } })).status, 404);
    assert.equal((await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id: 'custom-1' } })).status, 404);
    // l'outil custom est intact
    assert.deepEqual(readToolsFile({ config: { dataDir } }).find((t) => t.id === 'custom-1'), custom);
    // delete : 200 puis 404, entrée retirée du fichier, custom préservé
    const del = await callRoute(routes, 'DELETE', '/api/connectors/:id', { params: { id } });
    assert.equal(del.status, 200);
    assert.deepEqual(del.body, { ok: true });
    assert.equal((await callRoute(routes, 'DELETE', '/api/connectors/:id', { params: { id } })).status, 404);
    const remaining = readToolsFile({ config: { dataDir } });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, 'custom-1');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('B5 unit — route /test : credential_missing, ok, http_error, network_error, mismatch credentialEnv, rate-limit 429 (sender injecté, aucun réseau)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b5-test-'));
  const savedToken = process.env.CONNECTOR_GMAIL_TOKEN;
  try {
    const dataDir = path.join(base, 'data');
    const { routes, audits } = makeCtx(dataDir);
    const created = await callRoute(routes, 'POST', '/api/connectors', { body: { catalogId: 'gmail' } });
    const id = created.body.connector.id;
    const tpl = getTemplate('gmail');

    // 1) credential absent → 200 { ok:false, reason:'credential_missing' } (pas d'appel sortant)
    delete process.env.CONNECTOR_GMAIL_TOKEN;
    let called = 0;
    __test.setTestSender(async () => { called++; return { status: 200, bytes: 1 }; });
    const missing = await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id } });
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body.ok, false);
    assert.equal(missing.body.reason, 'credential_missing');
    assert.equal(missing.body.envVar, 'CONNECTOR_GMAIL_TOKEN');
    assert.equal(called, 0, 'aucun appel sortant sans credential');

    // 2) credential présent (factice) + sender 200 → ok:true, Authorization construit depuis l'env
    process.env.CONNECTOR_GMAIL_TOKEN = 'unit-test-fake-token';
    let seenUrl = null;
    let seenHeaders = null;
    __test.setTestSender(async (url, opts) => { seenUrl = url; seenHeaders = opts.headers; return { status: 200, bytes: 42 }; });
    const good = await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id } });
    assert.equal(good.status, 200);
    assert.deepEqual(good.body, { ok: true, status: 200, reason: 'ok' });
    assert.equal(seenUrl, tpl.test.url, 'URL résolue depuis le TEMPLATE');
    assert.equal(seenHeaders.Authorization, 'Bearer unit-test-fake-token', 'header construit depuis la variable d env');
    assert.equal(seenHeaders.Accept, 'application/json', 'headers littéraux du template conservés');
    assert.ok(!JSON.stringify(good.body).includes('unit-test-fake-token'), 'jamais le token dans la réponse');

    // 3) sender 401 → ok:false http_error (credential refusé par le provider)
    __test.setTestSender(async () => ({ status: 401, bytes: 10 }));
    const unauthorized = await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id } });
    assert.deepEqual(unauthorized.body, { ok: false, status: 401, reason: 'http_error' });

    // 4) sender en erreur → ok:false network_error, message tronqué sans secret
    __test.setTestSender(async () => { throw new Error('dns fail ' + 'x'.repeat(500)); });
    const net = await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id } });
    assert.equal(net.body.ok, false);
    assert.equal(net.body.reason, 'network_error');
    assert.ok(net.body.message.length <= 200);

    // 5) credentialEnv bricolé dans tools.json (ex. VIBECODEWEB_TOKEN) → 400, aucun appel sortant
    const file = path.join(dataDir, 'tools.json');
    const tools = JSON.parse(fs.readFileSync(file, 'utf8'));
    tools.tools.find((t) => t.id === id).credentialEnv = 'VIBECODEWEB_TOKEN';
    fs.writeFileSync(file, JSON.stringify(tools, null, 2), { mode: 0o600 });
    called = 0;
    __test.setTestSender(async () => { called++; return { status: 200, bytes: 1 }; });
    const mismatch = await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id } });
    assert.equal(mismatch.status, 400);
    assert.equal(called, 0, 'aucun appel sortant si credentialEnv diverge du template');
    // catalogId inconnu → 400
    tools.tools.find((t) => t.id === id).catalogId = 'zzz';
    fs.writeFileSync(file, JSON.stringify(tools, null, 2), { mode: 0o600 });
    assert.equal((await callRoute(routes, 'POST', '/api/connectors/:id/test', { params: { id } })).status, 400);

    // 6) rate-limit : RATE_MAX appels puis 429 (compteur neuf : ctx/limiter frais)
    fs.rmSync(dataDir, { recursive: true, force: true });
    const fresh = makeCtx(dataDir);
    const c2 = await callRoute(fresh.routes, 'POST', '/api/connectors', { body: { catalogId: 'gmail' } });
    const id2 = c2.body.connector.id;
    __test.setTestSender(async () => ({ status: 200, bytes: 1 }));
    for (let i = 0; i < RATE_MAX; i++) {
      const r = await callRoute(fresh.routes, 'POST', '/api/connectors/:id/test', { params: { id: id2 }, ip: '10.9.9.9' });
      assert.equal(r.status, 200, `appel ${i + 1} dans la limite`);
    }
    const limited = await callRoute(fresh.routes, 'POST', '/api/connectors/:id/test', { params: { id: id2 }, ip: '10.9.9.9' });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error, 'rate_limited');
    // autre IP non limitée
    assert.equal((await callRoute(fresh.routes, 'POST', '/api/connectors/:id/test', { params: { id: id2 }, ip: '10.9.9.10' })).status, 200);
    // audit : rate_limited tracé, aucun token dans l'audit
    const flat = fresh.audits.map((a) => a[0]);
    assert.ok(flat.some((e) => e && e.action === 'connectors.test' && e.status === 'rate_limited'));
    assert.ok(!JSON.stringify(flat).includes('unit-test-fake-token'), 'aucun token dans l audit');
  } finally {
    __test.resetTestSender();
    if (savedToken === undefined) delete process.env.CONNECTOR_GMAIL_TOKEN;
    else process.env.CONNECTOR_GMAIL_TOKEN = savedToken;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/* ==================== Partie 2 — intégration (vrai serveur spawné) ==================== */

const TOKEN = 'b5-integration-token-0123456789';
const FAKE_CONNECTOR_TOKEN = 'b5-fake-connector-token';

let base;
let server;
let PORT;
let BASE;
let fakeVibe;
let gmailId = null; // id de l'instance gmail créée en intégration (partagé entre tests séquentiels)
let testCallsMade = 0; // compteur global d'appels /test (rate-limit partagé par IP)

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* pas prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

async function callTest(id) {
  testCallsMade++;
  return api('POST', `/api/connectors/${id}/test`, {});
}

function serverEnv() {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    VIBECODEWEB_PAIRING: '0',
    // credential factice posée PAR LE TEST (jamais un vrai secret)
    CONNECTOR_GMAIL_TOKEN: FAKE_CONNECTOR_TOKEN,
  };
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b5-integ-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  // outil custom pré-existant (nom « notion » → conflit de nom attendu à l'activation)
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dataDir, 'tools.json'),
    JSON.stringify({
      tools: [{
        id: 'custom-1', name: 'notion', description: 'outil custom pré-existant', type: 'http',
        params: { type: 'object', properties: {} }, http: { method: 'GET', url: 'https://example.com/x' },
        enabled: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }],
    }, null, 2),
    { mode: 0o600 }
  );
  // faux binaire vibe (boot + --version + -p) — aucun vrai vibe appelé
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("1.0.0-fake\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fake-sess", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 40) + ")" }) + "\\n");\n',
    { mode: 0o755 }
  );
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(path.join(base, 'server.log'));
  server.stdout.on('data', (d) => log.write(d));
  server.stderr.on('data', (d) => log.write(d));
  await waitHealth();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('B5 intégration — auth 401 / CSRF 403 sur les routes connecteurs', async () => {
  const noAuth = await api('GET', '/api/connectors/catalog', undefined, { auth: false });
  assert.equal(noAuth.status, 401);
  const noCsrf = await api('POST', '/api/connectors', { catalogId: 'gmail' }, { xw: false });
  assert.equal(noCsrf.status, 403);
  const badId = await api('POST', '/api/connectors/../x/toggle', { enabled: true });
  assert.ok([400, 404].includes(badId.status), `id de path invalide refusé (${badId.status})`);
});

test('B5 intégration — GET catalog : 5 templates, scopes read-only documentés, aucun secret', async () => {
  const r = await api('GET', '/api/connectors/catalog');
  assert.equal(r.status, 200);
  assert.equal(r.json.connectors.length, 5);
  const ids = r.json.connectors.map((c) => c.id);
  assert.deepEqual(ids, ['gmail', 'google_drive', 'google_calendar', 'github', 'notion']);
  const gmail = r.json.connectors.find((c) => c.id === 'gmail');
  assert.equal(gmail.envVar, 'CONNECTOR_GMAIL_TOKEN');
  assert.deepEqual(gmail.scopes, ['https://www.googleapis.com/auth/gmail.readonly']);
  assert.equal(gmail.credentialConfigured, true, 'CONNECTOR_GMAIL_TOKEN posée par le test');
  assert.equal(gmail.instance, null);
  assert.ok(!r.text.includes(FAKE_CONNECTOR_TOKEN), 'jamais la valeur du token dans la réponse');
  assert.ok(!/Bearer\s+\S+/i.test(r.text), 'pas de header Authorization en clair');
});

test('B5 intégration — activation en un clic : 201, entrée source:catalog dans tools.json 0600, custom préservé, 409 doublon et conflit de nom', async () => {
  // 409 conflit de nom : l'outil custom « notion » existe déjà
  const clash = await api('POST', '/api/connectors', { catalogId: 'notion' });
  assert.equal(clash.status, 409);
  // 400 catalogId inconnu
  assert.equal((await api('POST', '/api/connectors', { catalogId: 'zzz' })).status, 400);
  // 201 activation gmail
  const created = await api('POST', '/api/connectors', { catalogId: 'gmail' });
  assert.equal(created.status, 201);
  const conn = created.json.connector;
  assert.equal(conn.source, 'catalog');
  assert.equal(conn.catalogId, 'gmail');
  assert.equal(conn.credentialEnv, 'CONNECTOR_GMAIL_TOKEN');
  assert.equal(conn.credentialConfigured, true);
  assert.ok(!created.text.includes(FAKE_CONNECTOR_TOKEN));
  // 409 doublon
  assert.equal((await api('POST', '/api/connectors', { catalogId: 'gmail' })).status, 409);
  // tools.json : entrée catalogue + custom préservé, 0600, aucun secret
  const file = path.join(base, 'data', 'tools.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const rawText = fs.readFileSync(file, 'utf8');
  assert.ok(!rawText.includes(FAKE_CONNECTOR_TOKEN), 'aucun secret dans tools.json');
  const tools = JSON.parse(rawText).tools;
  assert.equal(tools.length, 2);
  assert.ok(tools.some((t) => t.id === 'custom-1' && t.name === 'notion'), 'outil custom préservé');
  const entry = tools.find((t) => t.id === conn.id);
  assert.equal(entry.source, 'catalog');
  assert.equal(entry.catalogId, 'gmail');
  assert.equal(entry.credentialEnv, 'CONNECTOR_GMAIL_TOKEN');
  assert.equal(entry.http.method, 'GET');
  assert.ok(!('Authorization' in (entry.http.headers || {})), 'pas de header Authorization stocké');
  // GET /api/connectors liste l'instance
  const list = await api('GET', '/api/connectors');
  assert.equal(list.status, 200);
  assert.equal(list.json.connectors.length, 1);
  assert.equal(list.json.connectors[0].id, conn.id);
  // le catalogue reflète l'instance activée
  const cat = await api('GET', '/api/connectors/catalog');
  assert.deepEqual(cat.json.connectors.find((c) => c.id === 'gmail').instance, { id: conn.id, enabled: true });
  // toggle off → persisté
  const off = await api('POST', `/api/connectors/${conn.id}/toggle`, { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.connector.enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tools.find((t) => t.id === conn.id).enabled, false);
  // toggle sur l'outil custom → 404 (jamais de mutation hors catalogue)
  assert.equal((await api('POST', '/api/connectors/custom-1/toggle', { enabled: false })).status, 404);
  // delete → 200 puis 404, custom préservé
  assert.equal((await api('DELETE', `/api/connectors/${conn.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/connectors/${conn.id}`)).status, 404);
  const after = JSON.parse(fs.readFileSync(file, 'utf8')).tools;
  assert.equal(after.length, 1);
  assert.equal(after[0].id, 'custom-1');
  // réactivation pour la suite (route /test)
  const recreated = await api('POST', '/api/connectors', { catalogId: 'gmail' });
  assert.equal(recreated.status, 201);
  gmailId = recreated.json.connector.id;
});

test('B5 intégration — POST /test : credential présent (factice) → réponse sans fuite, forme déterministe', async () => {
  assert.ok(gmailId, 'instance gmail créée au test précédent');
  const r = await callTest(gmailId);
  // Selon le réseau du environnement : http_error (provider joignable, token factice refusé),
  // network_error (pas de réseau) ou ok (proxy captif) — l'INVARIANT est la forme et l'absence
  // de fuite du secret, quel que soit le résultat réseau.
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.ok, 'boolean');
  assert.ok(['ok', 'http_error', 'network_error'].includes(r.json.reason), `reason inattendue: ${r.json.reason}`);
  assert.ok(!r.text.includes(FAKE_CONNECTOR_TOKEN), 'jamais le token dans la réponse');
  assert.ok(!/Bearer\s+/i.test(r.text));
});

test('B5 intégration — POST /test : credential manquant → credential_missing (serveur sans la variable)', async () => {
  // On ne peut pas retirer la variable du serveur déjà lancé : on vérifie ce chemin via une
  // instance dont la variable n'est PAS posée (github : CONNECTOR_GITHUB_TOKEN absente de l'env).
  const created = await api('POST', '/api/connectors', { catalogId: 'github' });
  assert.equal(created.status, 201);
  const id = created.json.connector.id;
  const r = await callTest(id);
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.reason, 'credential_missing');
  assert.equal(r.json.envVar, 'CONNECTOR_GITHUB_TOKEN');
  assert.ok(!r.text.includes(FAKE_CONNECTOR_TOKEN));
  await api('DELETE', `/api/connectors/${id}`);
});

test('B5 intégration — POST /test : rate-limit 429 après RATE_MAX appels (IP unique)', async () => {
  // des appels /test ont déjà eu lieu (tests précédents) : on consomme jusqu'à la limite
  let guard = 0;
  while (testCallsMade < RATE_MAX && guard < RATE_MAX + 5) {
    const r = await callTest(gmailId);
    assert.equal(r.status, 200, `appel ${testCallsMade} dans la limite`);
    guard++;
  }
  const limited = await callTest(gmailId);
  assert.equal(limited.status, 429, `429 attendu après ${RATE_MAX} appels (fait: ${testCallsMade})`);
  assert.equal(limited.json.error, 'rate_limited');
});

test('B5 intégration — audit : actions connectors.* tracées, aucun secret ni contenu dans data/audit.log', async () => {
  const auditFile = path.join(base, 'data', 'audit.log');
  const raw = fs.readFileSync(auditFile, 'utf8');
  assert.ok(!raw.includes(FAKE_CONNECTOR_TOKEN), 'aucun token connecteur dans l audit');
  assert.ok(!raw.includes(TOKEN), 'aucun token admin dans l audit');
  const lines = raw.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const actions = lines.map((e) => e.action);
  for (const a of ['connectors.catalog', 'connectors.list', 'connectors.create', 'connectors.toggle', 'connectors.test', 'connectors.delete']) {
    assert.ok(actions.includes(a), `action ${a} auditée`);
  }
  assert.ok(actions.includes('connectors.test') && lines.some((e) => e.action === 'connectors.test' && e.status === 'rate_limited'), 'rate-limit audité');
});
