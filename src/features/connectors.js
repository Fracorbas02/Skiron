/**
 * src/features/connectors.js — Bloc B5 de CONTRACT-FEATURES.md : catalogue de connecteurs
 * prêts à l'emploi (gmail, google drive, google calendar, github, notion).
 *
 * Objectif : activer un connecteur en UN clic (POST /api/connectors {catalogId}) au lieu de
 * configurer chaque outil MCP à la main. Une instance de connecteur = UNE entrée dans la
 * collection existante `tools` (data/tools.json, même fichier que src/features/tools.js),
 * marquée `source: 'catalog'` ; elle est donc exposée à vibe par le pont MCP sous
 * « vcwx_<name> » comme n'importe quel outil custom (src/mcp-tools-server.js relit
 * tools.json à chaque requête).
 *
 * Routes (auth + X-Requested-With sur les mutantes via le kit wrap de mcp.js, audit de
 * chaque appel) :
 *   - GET    /api/connectors/catalog       → { connectors:[Template public + instance?] }
 *   - GET    /api/connectors               → { connectors:[Instance publique] }
 *   - POST   /api/connectors               → body {catalogId} → 201 {connector} (409 si déjà
 *                                            activé ou si le nom d'outil est déjà pris)
 *   - POST   /api/connectors/:id/toggle    → body {enabled:boolean} → {connector}
 *   - POST   /api/connectors/:id/test      → test réel en HTTPS GET read-only vers l'endpoint
 *                                            de test du template → {ok, status?, reason?}
 *                                            (rate-limité : 10 tests / 60 s / IP)
 *   - DELETE /api/connectors/:id           → {ok:true} (révocation côté Skiron)
 *
 * Sécurité spécifique B5 :
 *   - Credentials référencés par NOM de variable d'environnement (CONNECTOR_GMAIL_TOKEN…) :
 *     JAMAIS de secret en clair dans tools.json, le catalogue, une réponse ou un log. Seule
 *     la valeur booléenne « credentialConfigured » (variable définie ou non) est exposée.
 *   - L'endpoint de test et le nom de variable d'environnement sont TOUJOURS résolus depuis
 *     le CATALOGUE STATIQUE (matché par catalogId), jamais depuis l'entrée tools.json :
 *     tools.json est éditable à la main (documenté côté pont) — une entrée bricolée ne peut
 *     pas détourner /test vers une autre variable d'environnement (ex. VIBECODEWEB_TOKEN)
 *     ni vers une autre URL. Toute divergence entry/template → 400.
 *   - Scopes OAuth read-only par défaut (gmail.readonly, drive.readonly, calendar.readonly,
 *     GitHub lecture, Notion « read content ») ; le test n'émet que des GET.
 *   - SSRF : schéma https uniquement, IP littérale contrôlée (isBlockedIp) et résolution DNS
 *     via safeLookup (src/core/netguard.js) — même barrière que le pont MCP.
 *   - Le corps de la réponse du provider n'est JAMAIS conservé ni loggué (comptage d'octets
 *     uniquement) : il peut contenir des données utilisateur. Jamais de token dans les logs
 *     (longueurs/statuts uniquement), auditCall sur chaque route.
 *   - Révocation : DELETE (supprime l'entrée) + toggle enabled:false ; la révocation côté
 *     provider se fait dans la console du provider (documenté dans docs/FEATURE-connectors.md).
 *   - Écritures tools.json : atomiques (tmp + rename), mode 0600, anti-symlink (lstat +
 *     realpath dans le dataDir résolu), dataDir créé en 0700 si absent.
 *
 * Points d'extension hors périmètre (signalés dans le message de commit, aucune modification
 * de tools.js / mcp.js / mcp-tools-server.js) :
 *   1. src/features/tools.js garde un cache en mémoire de tools.json chargé au boot : une
 *      mutation via /api/tools (POST/PUT/DELETE/toggle/import) persiste sa copie et peut
 *      ÉCRASER des entrées `source:'catalog'` écrites ici. Ce module relit tools.json à
 *      chaque opération (jamais de cache) pour ne jamais écraser les outils custom, mais la
 *      réciproque nécessite un rechargement côté tools.js (ou un store partagé exposé).
 *   2. Le pont MCP (src/mcp-tools-server.js, bloc B4) ne résout pas `credentialEnv` : les
 *      entrées catalogue sont exposées (vcwx_<name>) mais l'appel sortant part SANS en-tête
 *      Authorization tant que le pont n'injecte pas `Bearer <process.env[credentialEnv]>`
 *      pour les entrées `source:'catalog'` (les headers {{param}} y sont interdits — M13).
 *      En l'état, seule la route /test (qui résout le secret côté serveur) est fonctionnelle
 *      de bout en bout ; l'usage par le LLM nécessite ce point d'extension B4.
 *   3. PUT /api/tools/:id (tools.js) reconstruit une entrée depuis ses champs connus et
 *      perdrait source/catalogId/credentialEnv/scopes : les instances catalogue se gèrent
 *      UNIQUEMENT via /api/connectors (documenté dans docs/FEATURE-connectors.md).
 *
 * Zéro dépendance externe — Node >= 22.13, stdlib uniquement, ES modules.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import https from 'node:https';

import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { isBlockedIp, safeLookup } from '../core/netguard.js';
// Denylist des noms natifs du pont (même usage que src/features/tools.js) : import SANS effet
// de bord (garde isMainModule dans mcp-tools-server.js ; déjà dans le graphe statique de
// server.js via runopts.js). Sert à refuser tout nom d'outil catalogue qui shadow un natif.
import { NATIVE_TOOLS } from '../mcp-tools-server.js';

/* ================= Constantes ================= */

const SOURCE_CATALOG = 'catalog';
// Même regex que RE_TOOL_NAME de src/features/tools.js (non exporté au niveau module).
const RE_TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;
const RE_CATALOG_ID = /^[a-z][a-z0-9_]{1,63}$/;
const RE_ENV_VAR = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_BODY = 4096; // petits corps JSON ({catalogId} / {enabled})
const TEST_TIMEOUT_MS = 10_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 10; // 10 tests / 60 s / IP (route /test = seul appel sortant)

// Noms natifs du pont (forme pleine « vcw_x » et forme nue « x ») — réservés (anti-shadow).
const NATIVE_FULL_NAMES = new Set(NATIVE_TOOLS.map((t) => t.name));
const NATIVE_BARE_NAMES = new Set(
  NATIVE_TOOLS.map((t) => (typeof t.name === 'string' && t.name.startsWith('vcw_') ? t.name.slice(4) : t.name))
);

/* ================= Catalogue statique (aucun secret : noms de variables d'env uniquement) ================= */

export const CATALOG = Object.freeze([
  {
    id: 'gmail',
    label: 'Gmail',
    description: 'Lecture des messages du compte Gmail connecté (API Gmail v1).',
    envVar: 'CONNECTOR_GMAIL_TOKEN',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    docsUrl: 'https://developers.google.com/gmail/api/auth/scopes',
    tool: {
      name: 'gmail',
      description:
        'Liste les messages du compte Gmail connecté (lecture seule, API Gmail v1). ' +
        'Credential : variable d\'environnement CONNECTOR_GMAIL_TOKEN sur le serveur (scope gmail.readonly).',
      method: 'GET',
      url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages',
      headers: { Accept: 'application/json' },
    },
    test: {
      url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      headers: { Accept: 'application/json' },
    },
  },
  {
    id: 'google_drive',
    label: 'Google Drive',
    description: 'Lecture des fichiers du Google Drive connecté (API Drive v3).',
    envVar: 'CONNECTOR_GOOGLE_DRIVE_TOKEN',
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    docsUrl: 'https://developers.google.com/drive/api/guides/api-specific-auth',
    tool: {
      name: 'google_drive',
      description:
        'Liste les fichiers du Google Drive connecté (lecture seule, API Drive v3). ' +
        'Credential : variable d\'environnement CONNECTOR_GOOGLE_DRIVE_TOKEN sur le serveur (scope drive.readonly).',
      method: 'GET',
      url: 'https://www.googleapis.com/drive/v3/files',
      headers: { Accept: 'application/json' },
    },
    test: {
      url: 'https://www.googleapis.com/drive/v3/about?fields=user',
      headers: { Accept: 'application/json' },
    },
  },
  {
    id: 'google_calendar',
    label: 'Google Calendar',
    description: 'Lecture des événements de l\'agenda principal (API Calendar v3).',
    envVar: 'CONNECTOR_GOOGLE_CALENDAR_TOKEN',
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    docsUrl: 'https://developers.google.com/calendar/api/guides/auth',
    tool: {
      name: 'google_calendar',
      description:
        'Liste les événements de l\'agenda principal connecté (lecture seule, API Calendar v3). ' +
        'Credential : variable d\'environnement CONNECTOR_GOOGLE_CALENDAR_TOKEN sur le serveur (scope calendar.readonly).',
      method: 'GET',
      url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
      headers: { Accept: 'application/json' },
    },
    test: {
      url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList',
      headers: { Accept: 'application/json' },
    },
  },
  {
    id: 'github',
    label: 'GitHub',
    description: 'Lecture des dépôts du compte GitHub connecté (API REST v3).',
    envVar: 'CONNECTOR_GITHUB_TOKEN',
    scopes: ['public_repo', 'read:user'],
    docsUrl: 'https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps',
    tool: {
      name: 'github',
      description:
        'Liste les dépôts du compte GitHub connecté (lecture seule, API REST). ' +
        'Credential : variable d\'environnement CONNECTOR_GITHUB_TOKEN sur le serveur ' +
        '(PAT fine-grained en lecture seule recommandé, ou scopes public_repo + read:user).',
      method: 'GET',
      url: 'https://api.github.com/user/repos',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'skiron-connectors',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
    test: {
      url: 'https://api.github.com/user',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'skiron-connectors',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  },
  {
    id: 'notion',
    label: 'Notion',
    description: 'Lecture des utilisateurs visibles par l\'intégration Notion connectée (API v1).',
    envVar: 'CONNECTOR_NOTION_TOKEN',
    scopes: ['read_content'],
    docsUrl: 'https://developers.notion.com/docs/authorization',
    tool: {
      name: 'notion',
      description:
        'Liste les utilisateurs visibles par l\'intégration Notion connectée (lecture seule, API v1). ' +
        'Credential : variable d\'environnement CONNECTOR_NOTION_TOKEN sur le serveur ' +
        '(token d\'intégration interne avec capacité « Read content » uniquement).',
      method: 'GET',
      url: 'https://api.notion.com/v1/users',
      headers: { Accept: 'application/json', 'Notion-Version': '2022-06-28' },
    },
    test: {
      url: 'https://api.notion.com/v1/users/me',
      headers: { Accept: 'application/json', 'Notion-Version': '2022-06-28' },
    },
  },
]);

/** Template du catalogue par id, ou null si inconnu. */
export function getTemplate(catalogId) {
  return CATALOG.find((t) => t.id === catalogId) || null;
}

// Fail fast au chargement si le catalogue statique est incohérent (erreur de programmation,
// pas une erreur utilisateur) : ids/noms/env vars valides, URLs https, GET uniquement,
// pas de doublon, pas de shadow d'un outil natif du pont.
function assertCatalogSane() {
  const ids = new Set();
  const names = new Set();
  for (const tpl of CATALOG) {
    if (!tpl || typeof tpl !== 'object') throw new Error('connectors: template invalide');
    if (!RE_CATALOG_ID.test(tpl.id)) throw new Error(`connectors: catalogId invalide « ${tpl.id} »`);
    if (ids.has(tpl.id)) throw new Error(`connectors: catalogId dupliqué « ${tpl.id} »`);
    ids.add(tpl.id);
    if (!RE_ENV_VAR.test(tpl.envVar)) throw new Error(`connectors: envVar invalide pour « ${tpl.id} »`);
    if (!Array.isArray(tpl.scopes) || tpl.scopes.some((s) => typeof s !== 'string')) {
      throw new Error(`connectors: scopes invalides pour « ${tpl.id} »`);
    }
    const name = tpl.tool && tpl.tool.name;
    if (typeof name !== 'string' || !RE_TOOL_NAME.test(name)) {
      throw new Error(`connectors: nom d'outil invalide pour « ${tpl.id} »`);
    }
    if (names.has(name)) throw new Error(`connectors: nom d'outil dupliqué « ${name} »`);
    names.add(name);
    if (NATIVE_FULL_NAMES.has(name) || NATIVE_BARE_NAMES.has(name)) {
      throw new Error(`connectors: « ${name} » shadow un outil natif du pont (vcw_*) — interdit`);
    }
    for (const u of [tpl.tool.url, tpl.test && tpl.test.url]) {
      let parsed;
      try { parsed = new URL(String(u)); } catch { throw new Error(`connectors: URL invalide pour « ${tpl.id} »`); }
      if (parsed.protocol !== 'https:') throw new Error(`connectors: URL non https pour « ${tpl.id} » (SSRF)`);
    }
    if (tpl.tool.method !== 'GET') throw new Error(`connectors: méthode non GET pour « ${tpl.id} » (read-only)`);
  }
}
assertCatalogSane();

/* ================= Rate limiter (pur, testable) ================= */

/**
 * Fenêtre glissante en mémoire : `max` appels par `windowMs` et par clé (ip).
 * check(key, now) → { ok, retryAfterSec }. Pur : `now` injectable pour les tests.
 */
export function createRateLimiter({ windowMs = RATE_WINDOW_MS, max = RATE_MAX } = {}) {
  const hits = new Map();
  return {
    check(key, now = Date.now()) {
      const k = String(key || '-');
      const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
      if (arr.length >= max) {
        hits.set(k, arr);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
      }
      arr.push(now);
      hits.set(k, arr);
      if (hits.size > 1000) {
        for (const [kk, vv] of hits) if (!vv.some((t) => now - t < windowMs)) hits.delete(kk);
      }
      return { ok: true, retryAfterSec: 0 };
    },
  };
}

/* ================= Store tools.json (lecture fraîche à chaque opération, écriture atomique 0600) ================= */

// Chemin de tools.json dans le dataDir RÉSOLU (realpath), avec refus des liens symboliques.
function toolsFilePath(ctx) {
  const dirRaw = dataDir(ctx);
  let dir;
  try {
    dir = fs.realpathSync(dirRaw);
  } catch {
    try {
      fs.mkdirSync(dirRaw, { recursive: true, mode: 0o700 });
      dir = fs.realpathSync(dirRaw);
    } catch {
      throw new HttpError(500, 'internal', 'dataDir inaccessible');
    }
  }
  const file = path.join(dir, 'tools.json');
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) {
      throw new HttpError(500, 'internal', 'tools.json est un lien symbolique — refusé (anti-symlink)');
    }
    if (fs.realpathSync(file) !== file) {
      throw new HttpError(500, 'internal', 'tools.json hors du dataDir — refusé');
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e && e.code !== 'ENOENT') throw new HttpError(500, 'internal', 'tools.json inaccessible');
  }
  return file;
}

/**
 * Lit tools.json FRÈCHEMENT (aucun cache en mémoire) : tableau d'entrées objects.
 * Accepte les deux formes historiques (tableau racine ou { tools: [...] }, comme le pont).
 */
export function readToolsFile(ctx) {
  const file = toolsFilePath(ctx);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw new HttpError(500, 'internal', 'tools.json illisible');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(500, 'internal', 'tools.json invalide (JSON malformé)');
  }
  const arr = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.tools) ? parsed.tools : [];
  return arr.filter((t) => t && typeof t === 'object' && !Array.isArray(t));
}

// Écriture atomique : tmp (0600, flag wx) + rename, chmod 0600 sur la cible, anti-symlink
// revérifié juste avant le rename. Forme écrite identique à tools.js : { "tools": [...] }.
export function writeToolsFile(ctx, tools) {
  const file = toolsFilePath(ctx);
  const tmp = path.join(path.dirname(file), `.tools.json.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify({ tools }, null, 2), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) {
        throw new HttpError(500, 'internal', 'tools.json est un lien symbolique — refusé (anti-symlink)');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e && e.code !== 'ENOENT') throw e;
    }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    if (e instanceof HttpError) throw e;
    throw new HttpError(500, 'internal', `écriture tools.json impossible: ${String(e && e.message ? e.message : e).slice(0, 120)}`);
  }
}

/* ================= Construction / projection des entrées ================= */

// Entrée tools.json d'une instance catalogue. credentialEnv = NOM de variable d'environnement
// (jamais la valeur) ; headers = uniquement des en-têtes littéraux NON secrets (Accept,
// User-Agent, Notion-Version…) — l'Authorization est résolu à l'exécution (voir point
// d'extension B4 en en-tête de fichier).
function buildInstanceEntry(tpl) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    name: tpl.tool.name,
    description: tpl.tool.description,
    type: 'http',
    params: { type: 'object', properties: {} },
    http: { method: tpl.tool.method, url: tpl.tool.url, headers: { ...tpl.tool.headers } },
    enabled: true,
    source: SOURCE_CATALOG,
    catalogId: tpl.id,
    credentialEnv: tpl.envVar,
    scopes: [...tpl.scopes],
    createdAt: now,
    updatedAt: now,
  };
}

// Vue publique d'une instance : whitelist de champs (jamais de headers, jamais de secret).
// credentialConfigured est calculé depuis le TEMPLATE (pas depuis l'entrée tools.json,
// éditable à la main) pour ne jamais fuiter l'état d'une variable d'env arbitraire.
function publicInstance(entry, tpl) {
  const base = {
    id: entry.id,
    catalogId: entry.catalogId,
    name: entry.name,
    enabled: entry.enabled !== false,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
  if (!tpl) {
    // Entrée orpheline (catalogId inconnu — tools.json édité à la main) : vue minimale.
    return { ...base, invalid: true };
  }
  return {
    ...base,
    description: entry.description,
    source: SOURCE_CATALOG,
    credentialEnv: tpl.envVar,
    scopes: [...tpl.scopes],
    credentialConfigured: Boolean(process.env[tpl.envVar]),
    tool: { type: 'http', method: tpl.tool.method, url: tpl.tool.url },
  };
}

// Vue publique d'un template de catalogue (+ instance existante éventuelle).
function publicCatalogEntry(tpl, instances) {
  const inst = instances.find((e) => e && e.catalogId === tpl.id) || null;
  return {
    id: tpl.id,
    label: tpl.label,
    description: tpl.description,
    envVar: tpl.envVar,
    scopes: [...tpl.scopes],
    docsUrl: tpl.docsUrl,
    credentialConfigured: Boolean(process.env[tpl.envVar]),
    instance: inst ? { id: inst.id, enabled: inst.enabled !== false } : null,
    tool: { name: tpl.tool.name, description: tpl.tool.description, type: 'http', method: tpl.tool.method, url: tpl.tool.url },
    test: { method: 'GET', url: tpl.test.url },
  };
}

/* ================= Appel HTTPS sortant sécurisé (netguard, GET read-only) ================= */

/**
 * GET HTTPS vers une URL du catalogue. Résout { status, bytes } — le CORPS n'est jamais
 * conservé (comptage d'octets uniquement : il peut contenir des données utilisateur).
 * Barrières SSRF : schéma https obligatoire, IP littérale contrôlée (isBlockedIp), résolution
 * DNS via safeLookup (src/core/netguard.js). Rejette toute méthode non GET.
 */
export function httpsGetStatus(urlString, { headers = {}, timeoutMs = TEST_TIMEOUT_MS, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(String(urlString));
    } catch {
      reject(new Error('URL invalide'));
      return;
    }
    if (u.protocol !== 'https:') {
      reject(new Error('schéma non https refusé (SSRF)'));
      return;
    }
    if (String(method).toUpperCase() !== 'GET') {
      reject(new Error('méthode non GET refusée (lecture seule)'));
      return;
    }
    // Une IP littérale court-circuite le lookup custom (Node ne passe pas les littéraux par
    // dns.lookup) → contrôle direct de l'hôte AVANT la requête (même règle que le pont MCP).
    const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1');
    if (net.isIP(hostLit) !== 0 && isBlockedIp(hostLit)) {
      reject(new Error('SSRF bloqué : adresse interne non autorisée'));
      return;
    }
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        headers,
        timeout: timeoutMs,
        lookup: safeLookup, // CWE-918 : refuse la connexion si le hostname résout vers une IP interne
      },
      (res) => {
        let bytes = 0;
        res.on('data', (c) => { bytes += c.length; }); // comptage uniquement, jamais de conservation
        res.on('end', () => resolve({ status: res.statusCode || 0, bytes }));
        res.on('error', (e) => reject(new Error(`erreur réponse: ${String(e && e.message ? e.message : e).slice(0, 120)}`)));
      }
    );
    req.on('timeout', () => req.destroy(new Error(`timeout ${timeoutMs} ms dépassé`)));
    req.on('error', (e) => reject(new Error(String(e && e.message ? e.message : e).slice(0, 200))));
    req.end();
  });
}

/* ================= register ================= */

// Point d'injection RÉSERVÉ AUX TESTS UNITAIRES (jamais exposé via HTTP, zéro dépendance
// npm donc aucun code tiers ne peut le déclencher) : remplace l'appel HTTPS sortant de la
// route /test pour tester la logique sans réseau réel. Réinitialisé par resetTestSender().
let testSender = httpsGetStatus;

export function register(ctx) {
  const { app } = ctx;
  const limiter = createRateLimiter();

  const listInstances = () => readToolsFile(ctx).filter((t) => t && t.source === SOURCE_CATALOG);

  // Instance catalogue par id de path : RE_ID + source:'catalog' exigés (une route
  // /api/connectors/:id ne doit JAMAIS muter un outil custom ordinaire).
  function findInstanceOrError(id) {
    if (typeof id !== 'string' || !RE_ID.test(id)) {
      throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    const entry = listInstances().find((t) => t.id === id) || null;
    if (!entry) throw new HttpError(404, 'not_found', 'connecteur inconnu');
    return entry;
  }

  // GET /api/connectors/catalog → templates + instance existante éventuelle (aucun secret)
  app.get('/api/connectors/catalog', wrap(ctx, 'GET', '/api/connectors/catalog', async (c) => {
    const instances = listInstances();
    auditCall(ctx, c.ip, 'connectors.catalog', `count:${CATALOG.length}`, 'ok');
    sendJson(c.res, 200, { connectors: CATALOG.map((tpl) => publicCatalogEntry(tpl, instances)) });
  }));

  // GET /api/connectors → instances activées (source:'catalog' uniquement)
  app.get('/api/connectors', wrap(ctx, 'GET', '/api/connectors', async (c) => {
    const instances = listInstances();
    auditCall(ctx, c.ip, 'connectors.list', `count:${instances.length}`, 'ok');
    sendJson(c.res, 200, { connectors: instances.map((e) => publicInstance(e, getTemplate(e.catalogId))) });
  }));

  // POST /api/connectors {catalogId} → 201 {connector} (une instance par template)
  app.post('/api/connectors', wrap(ctx, 'POST', '/api/connectors', async (c) => {
    const { res, body, ip } = c;
    const catalogId = body && typeof body === 'object' && !Array.isArray(body) ? body.catalogId : undefined;
    const tpl = typeof catalogId === 'string' ? getTemplate(catalogId) : null;
    if (!tpl) {
      auditCall(ctx, ip, 'connectors.create', String(catalogId || '-').slice(0, 64), 'bad_request');
      throw new HttpError(400, 'bad_request', `catalogId inconnu (attendu : ${CATALOG.map((t) => t.id).join(', ')})`);
    }
    const tools = readToolsFile(ctx);
    if (tools.some((t) => t && t.source === SOURCE_CATALOG && t.catalogId === tpl.id)) {
      auditCall(ctx, ip, 'connectors.create', tpl.id, 'conflict');
      throw new HttpError(409, 'conflict', `le connecteur « ${tpl.id} » est déjà activé`);
    }
    if (tools.some((t) => t && t.name === tpl.tool.name)) {
      auditCall(ctx, ip, 'connectors.create', tpl.id, 'conflict');
      throw new HttpError(409, 'conflict', `un outil nommé « ${tpl.tool.name} » existe déjà dans tools`);
    }
    const entry = buildInstanceEntry(tpl);
    writeToolsFile(ctx, [...tools, entry]);
    auditCall(ctx, ip, 'connectors.create', `${entry.id}:${tpl.id}`, 'ok');
    sendJson(res, 201, { connector: publicInstance(entry, tpl) });
  }), { maxBody: MAX_BODY });

  // POST /api/connectors/:id/toggle {enabled:boolean} → {connector}
  app.post('/api/connectors/:id/toggle', wrap(ctx, 'POST', '/api/connectors/:id/toggle', async (c) => {
    const { res, params, body, ip } = c;
    const entry = findInstanceOrError(params.id);
    if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
      throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    }
    const tools = readToolsFile(ctx);
    const i = tools.findIndex((t) => t && t.id === entry.id && t.source === SOURCE_CATALOG);
    if (i < 0) throw new HttpError(404, 'not_found', 'connecteur inconnu');
    const updated = { ...tools[i], enabled: body.enabled, updatedAt: new Date().toISOString() };
    tools[i] = updated;
    writeToolsFile(ctx, tools);
    auditCall(ctx, ip, 'connectors.toggle', `${entry.id}:${entry.catalogId}`, `enabled:${updated.enabled}`);
    sendJson(res, 200, { connector: publicInstance(updated, getTemplate(updated.catalogId)) });
  }), { maxBody: MAX_BODY });

  // POST /api/connectors/:id/test → GET HTTPS read-only vers l'endpoint de test du TEMPLATE
  // (jamais depuis l'entrée tools.json). Rate-limité. Réponse sans secret ni corps provider.
  app.post('/api/connectors/:id/test', wrap(ctx, 'POST', '/api/connectors/:id/test', async (c) => {
    const { res, params, ip } = c;
    const entry = findInstanceOrError(params.id);
    const rl = limiter.check(ip || '-');
    if (!rl.ok) {
      auditCall(ctx, ip, 'connectors.test', `${entry.id}:${entry.catalogId}`, 'rate_limited');
      throw new HttpError(429, 'rate_limited', `trop de tests (max ${RATE_MAX} par minute) — réessayez dans ${rl.retryAfterSec} s`);
    }
    const tpl = getTemplate(entry.catalogId);
    if (!tpl) {
      auditCall(ctx, ip, 'connectors.test', `${entry.id}:${entry.catalogId}`, 'bad_request');
      throw new HttpError(400, 'bad_request', 'instance invalide : catalogId inconnu du catalogue');
    }
    // tools.json est éditable à la main : on EXIGE la correspondance avec le template pour
    // le nom de la variable d'environnement (sinon une entrée bricolée pourrait détourner
    // le test vers une autre variable, ex. VIBECODEWEB_TOKEN).
    if (entry.credentialEnv !== tpl.envVar) {
      auditCall(ctx, ip, 'connectors.test', `${entry.id}:${tpl.id}`, 'bad_request');
      throw new HttpError(400, 'bad_request', 'credentialEnv ne correspond pas au template du catalogue (tools.json modifié à la main ?)');
    }
    const token = process.env[tpl.envVar];
    if (typeof token !== 'string' || !token) {
      auditCall(ctx, ip, 'connectors.test', `${entry.id}:${tpl.id}`, 'credential_missing');
      sendJson(res, 200, {
        ok: false,
        reason: 'credential_missing',
        envVar: tpl.envVar,
        message: `variable d'environnement ${tpl.envVar} non définie sur le serveur`,
      });
      return;
    }
    let r;
    try {
      r = await testSender(tpl.test.url, {
        headers: { ...tpl.test.headers, Authorization: `Bearer ${token}` },
        timeoutMs: TEST_TIMEOUT_MS,
      });
    } catch (e) {
      // Message d'erreur tronqué : il ne contient ni le token ni le corps de la réponse.
      auditCall(ctx, ip, 'connectors.test', `${entry.id}:${tpl.id}`, 'network_error');
      sendJson(res, 200, { ok: false, reason: 'network_error', message: String(e && e.message ? e.message : e).slice(0, 200) });
      return;
    }
    const ok = r.status >= 200 && r.status < 300;
    auditCall(ctx, ip, 'connectors.test', `${entry.id}:${tpl.id}`, ok ? 'ok' : `http_${r.status}`);
    sendJson(res, 200, ok
      ? { ok: true, status: r.status, reason: 'ok' }
      : { ok: false, status: r.status, reason: 'http_error' });
  }), { maxBody: MAX_BODY });

  // DELETE /api/connectors/:id → {ok:true} (révocation côté Skiron ; la révocation du token
  // côté provider se fait dans la console du provider — voir docs/FEATURE-connectors.md)
  app.delete('/api/connectors/:id', wrap(ctx, 'DELETE', '/api/connectors/:id', async (c) => {
    const { res, params, ip } = c;
    const entry = findInstanceOrError(params.id);
    const tools = readToolsFile(ctx);
    const remaining = tools.filter((t) => !(t && t.id === entry.id && t.source === SOURCE_CATALOG));
    if (remaining.length === tools.length) throw new HttpError(404, 'not_found', 'connecteur inconnu');
    writeToolsFile(ctx, remaining);
    auditCall(ctx, ip, 'connectors.delete', `${entry.id}:${entry.catalogId}`, 'ok');
    sendJson(res, 200, { ok: true });
  }));
}

export const __test = {
  CATALOG,
  SOURCE_CATALOG,
  RE_TOOL_NAME,
  RE_CATALOG_ID,
  RE_ENV_VAR,
  RATE_WINDOW_MS,
  RATE_MAX,
  TEST_TIMEOUT_MS,
  MAX_BODY,
  getTemplate,
  createRateLimiter,
  readToolsFile,
  writeToolsFile,
  buildInstanceEntry,
  publicInstance,
  publicCatalogEntry,
  httpsGetStatus,
  assertCatalogSane,
  setTestSender(fn) { testSender = fn; },
  resetTestSender() { testSender = httpsGetStatus; },
};
