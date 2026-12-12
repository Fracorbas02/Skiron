/**
 * src/features/mcp.js — Bloc « features » de VibeCodeWeb.
 *
 * Gestion des serveurs MCP de `~/.vibe/config.toml` (section [[mcp_servers]]) :
 *   - GET    /api/mcp        → liste parsée depuis le TOML (lecture seule)
 *   - POST   /api/mcp        → `vibe mcp add ...` (spawn args tableau) puis relecture → 201 {server}
 *   - DELETE /api/mcp/:name  → `vibe mcp remove <name>` → {ok:true}
 *
 * La config n'est JAMAIS écrite directement : les mutations passent uniquement par le CLI vibe.
 * Ce module exporte aussi le « kit » partagé par les autres features (wrap avec auth/CSRF,
 * audit, sendJson, validateWorkdir, parseur TOML minimal, runVibe).
 *
 * Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §3/§4/§5.
 * Interface core (src/core/httpd.js) : handler({ req, res, params, query, body, ip }).
 * S5 (audit §1) : le core authentifie AVANT de lire le corps pour toute route non publique
 * (opts.public / handler.routeOpts exposé par wrap()) — les routes features enregistrées via
 * app.* sans { public: true } passent donc par l'auth du core d'abord ; l'auth (cookie vcw_session
 * ou Bearer) et X-Requested-With sur les mutantes restent AUSSI appliquées ici via ctx.auth
 * (contrat §4, défense en profondeur pour les appels directs du handler).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizedChildEnv } from '../core/config.js';

/* ================= Erreurs HTTP (duck-typées {status, code} → reconnues par le core) ================= */

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/* ================= Constantes ================= */

export const RE_ID = /^[A-Za-z0-9_-]{1,64}$/; // ids de path (contrat §5.8)
const RE_MCP_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const TRANSPORTS = ['stdio', 'http', 'streamable-http'];
const MAX_CAPTURE = 64 * 1024; // buffer stdout/stderr du CLI vibe
const CLI_TIMEOUT_MS = 30_000;
const MUTANTS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/* ================= Réponse / audit / enveloppe ================= */

/** Réponse JSON : res.json(status, obj) (mock), ServerResponse brut (core), ou objet mock. */
export function sendJson(res, status, obj) {
  if (res && typeof res.json === 'function') { res.json(status, obj); return; }
  const body = JSON.stringify(obj);
  if (res && typeof res.writeHead === 'function') {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
    return;
  }
  if (res && typeof res === 'object') { res.status = status; res.body = obj; }
}

/**
 * Audit §5.10 — jamais de secret ni de contenu de message.
 * Core : logger.audit(ip, action, target, status) (4 args positionnels) ; on détecte
 * l'arité pour rester compatible avec un logger objet.
 */
export function auditCall(ctx, ip, action, target, status) {
  const lg = ctx && ctx.logger;
  const a = String(action);
  const t = String(target ?? '-');
  const s = String(status);
  const i = ip || '-';
  if (!lg) return;
  if (typeof lg.audit === 'function') {
    try {
      if (lg.audit.length >= 3) lg.audit(i, a, t, s);
      else lg.audit({ ts: new Date().toISOString(), ip: i, action: a, target: t, status: s });
      return;
    } catch {
      try { lg.audit(i, a, t, s); return; } catch { /* ignore */ }
    }
  }
  try { if (typeof lg.info === 'function') lg.info(`audit ${a} ${t.slice(0, 128)} ${s}`); } catch { /* ignore */ }
}

/**
 * Enveloppe des handlers features :
 *  - normalise l'appel core handler({req,res,params,query,body,ip}) (et la forme (req,res) de test)
 *  - §4 : auth requise (ctx.auth.authenticate : cookie vcw_session ou Bearer) → 401 + audit
 *  - §4 : X-Requested-With: vibecodeweb exigé sur les méthodes mutantes → 403 + audit
 *  - convertit les erreurs {status, code} en {error, message}, loggue le reste (tronqué) → 500
 *  - opts { public, maxBody } exposés AU CORE (S5) : la fonction retournée porte `routeOpts`,
 *    que httpd.add() fusionne avec les opts d'enregistrement (les opts explicites gagnent).
 *    `public: true` = route publique (ex. webhook WhatsApp) : ni le core ni ce wrap ne
 *    demandent d'auth/CSRF (protégée autrement, ex. secret de path + HMAC). Par défaut
 *    (public absent/faux) le core authentifie AVANT de lire le corps (S5) et ce wrap
 *    re-vérifie auth + CSRF ici (défense en profondeur, appels directs de test).
 */
export function wrap(ctx, method, pattern, handler, opts = {}) {
  const routeOpts = { public: Boolean(opts && opts.public) };
  if (opts && Number.isFinite(opts.maxBody) && opts.maxBody > 0) routeOpts.maxBody = Math.floor(opts.maxBody);
  const fn = async (a, b) => {
    let c;
    if (b === undefined && a && typeof a === 'object' && (a.req !== undefined || a.request !== undefined)) {
      c = {
        req: a.req || a.request,
        res: a.res || a.response,
        params: a.params || {},
        query: a.query || {},
        body: a.body !== undefined ? a.body : {},
        ip: a.ip || '',
      };
    } else {
      const req = a;
      c = {
        req,
        res: b,
        params: (req && req.params) || {},
        query: (req && req.query) || {},
        body: req && req.body !== undefined ? req.body : {},
        ip: (req && req.ip) || (req && req.socket && req.socket.remoteAddress) || '',
      };
    }
    const { req, res, ip } = c;

    // §4 — auth + anti-CSRF (le core a déjà fait cette barrière AVANT lecture du corps pour
    // les routes non publiques, S5 ; on la garde ici pour les appels directs du handler)
    if (!routeOpts.public) {
      let authed = true;
      try {
        const au = ctx.auth;
        authed = !au || typeof au.authenticate !== 'function' || Boolean(au.authenticate(req));
      } catch { authed = false; }
      if (!authed) {
        auditCall(ctx, ip, `${method} ${pattern}`, 'auth', 'unauthorized');
        sendJson(res, 401, { error: 'unauthorized', message: 'authentification requise (cookie vcw_session ou Bearer)' });
        return;
      }
      // §4 — anti-CSRF (defense in depth avec SameSite=Strict)
      if (MUTANTS.has(method)) {
        const xw = req && req.headers ? req.headers['x-requested-with'] : undefined;
        if (xw !== 'vibecodeweb') {
          auditCall(ctx, ip, `${method} ${pattern}`, 'csrf', 'forbidden');
          sendJson(res, 403, { error: 'forbidden', message: 'header X-Requested-With: vibecodeweb requis' });
          return;
        }
      }
    }
    try {
      await handler(c);
    } catch (err) {
      if (err && typeof err.status === 'number' && typeof err.code === 'string') {
        sendJson(res, err.status, { error: err.code, message: err.message });
        return;
      }
      try {
        if (ctx.logger && typeof ctx.logger.error === 'function') {
          ctx.logger.error(`feature ${method} ${pattern}: ${String((err && err.message) || err).slice(0, 200)}`);
        }
      } catch { /* ignore */ }
      sendJson(res, 500, { error: 'internal', message: 'erreur interne' });
    }
  };
  fn.routeOpts = routeOpts; // S5 — exposé au core : httpd.add() fusionne avec les opts d'enregistrement
  return fn;
}

/* ================= Accès config / env ================= */

export function vibeHome() {
  return process.env.VIBE_HOME || process.env.HOME || os.homedir();
}

export function dataDir(ctx) {
  return (
    (ctx.config && (ctx.config.dataDir || ctx.config.data_dir)) ||
    process.env.VIBECODEWEB_DATA_DIR ||
    'data'
  );
}

export function vibeBin(ctx) {
  return (
    (ctx.vibe && ctx.vibe.bin) ||
    (ctx.config && (ctx.config.vibeBin || ctx.config.vibe_bin)) ||
    process.env.VIBECODEWEB_VIBE_BIN ||
    'vibe'
  );
}

function defaultAllowedRoots() {
  const env = process.env.VIBECODEWEB_ALLOWED_DIRS;
  const raw = env ? env.split(':').filter(Boolean) : [process.env.HOME || os.homedir() || '/'];
  return raw.map((p) => {
    try { return fs.realpathSync(path.resolve(p)); } catch { return path.resolve(p); }
  });
}

/**
 * Validation du workdir « comme dans le core » (contrat §5.8, cf. checkWorkdir de server.js) :
 * utilitaire exposé par ctx.config si présent, sinon contrôle local identique —
 * répertoire existant dont le realpath est contenu dans une racine de allowedDirs.
 * Retourne le realpath.
 */
export function validateWorkdir(ctx, raw) {
  const c = ctx.config || {};
  if (typeof c.validateWorkdir === 'function') {
    const r = c.validateWorkdir(raw);
    if (r && r.ok === false) throw new HttpError(400, 'bad_request', r.error || r.message || 'workdir refusé');
    if (r && r.error) throw new HttpError(400, 'bad_request', r.error);
    return (r && (r.realpath || r.real || r.path)) || raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'bad_request', 'workdir requis (chaîne non vide)');
  }
  let real;
  try {
    const abs = path.resolve(raw);
    if (!fs.statSync(abs).isDirectory()) throw new HttpError(400, 'bad_request', "workdir n'est pas un répertoire");
    real = fs.realpathSync(abs);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'bad_request', 'workdir inexistant ou illisible');
  }
  const roots = Array.isArray(c.allowedDirs) && c.allowedDirs.length ? c.allowedDirs : defaultAllowedRoots();
  const ok = roots.some((r) => real === r || real.startsWith(r + path.sep));
  if (!ok) throw new HttpError(400, 'bad_request', 'workdir hors des racines autorisées (VIBECODEWEB_ALLOWED_DIRS)');
  return real;
}

/* ================= Parseur TOML minimal =================
 * Supporte : commentaires (#), chaînes basiques "..." (échappements) et littérales '...',
 * nombres (int, float, hex, inf/nan), booléens, dates (renvoyées en chaîne), tableaux
 * (multi-lignes, virgule terminale), tables inline { k = v }, sections [a.b],
 * tableaux de tables [[a]], clés pointées a.b = v.
 * Utilisé en lecture (config.toml, agents/*.toml) et en validation syntaxique (PUT agents).
 */
export function parseToml(text) {
  if (typeof text !== 'string') throw new Error('TOML: entrée non textuelle');
  let pos = 0;
  const n = text.length;
  const root = {};
  let cur = root;

  const lineAt = () => text.slice(0, pos).split('\n').length;
  const err = (msg) => { throw new Error(`TOML ligne ${lineAt()}: ${msg}`); };
  const skipWsNlComments = () => {
    while (pos < n) {
      const ch = text[pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') pos++;
      else if (ch === '#') { while (pos < n && text[pos] !== '\n') pos++; }
      else break;
    }
  };
  const skipInlineWs = () => { while (pos < n && (text[pos] === ' ' || text[pos] === '\t')) pos++; };

  function parseString() {
    const q = text[pos];
    pos++;
    let out = '';
    if (q === "'") {
      while (pos < n && text[pos] !== "'") {
        if (text[pos] === '\n') err('chaîne littérale non terminée');
        out += text[pos++];
      }
      if (pos >= n) err('chaîne non terminée');
      pos++;
      return out;
    }
    while (pos < n) {
      const ch = text[pos];
      if (ch === '"') { pos++; return out; }
      if (ch === '\n') err('chaîne non terminée');
      if (ch === '\\') {
        pos++;
        const e = text[pos];
        if (e === 'n') { out += '\n'; pos++; }
        else if (e === 't') { out += '\t'; pos++; }
        else if (e === 'r') { out += '\r'; pos++; }
        else if (e === 'b') { out += '\b'; pos++; }
        else if (e === 'f') { out += '\f'; pos++; }
        else if (e === '"' || e === '\\' || e === '/') { out += e; pos++; }
        else if (e === 'u') { out += String.fromCodePoint(parseInt(text.substr(pos + 1, 4), 16)); pos += 5; }
        else if (e === 'U') { out += String.fromCodePoint(parseInt(text.substr(pos + 1, 8), 16)); pos += 9; }
        else err(`échappement inconnu \\${e || ''}`);
      } else {
        out += ch;
        pos++;
      }
    }
    err('chaîne non terminée');
  }

  function parseScalar() {
    const start = pos;
    while (pos < n && !/[\s,\]}#\n\r]/.test(text[pos])) pos++;
    const raw = text.slice(start, pos);
    if (!raw) err('valeur attendue');
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw === 'inf' || raw === '+inf') return Infinity;
    if (raw === '-inf') return -Infinity;
    if (raw === 'nan' || raw === '+nan' || raw === '-nan') return NaN;
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw; // date/heure → chaîne
    const clean = raw.replace(/_/g, '');
    if (/^0x[0-9a-fA-F]+$/.test(clean)) return parseInt(clean, 16);
    if (/^[+-]?\d+$/.test(clean)) return parseInt(clean, 10);
    if (/^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(clean) && /\d/.test(clean)) return parseFloat(clean);
    err(`valeur invalide: ${raw.slice(0, 32)}`);
  }

  function parseValue() {
    skipInlineWs();
    const ch = text[pos];
    if (ch === '"' || ch === "'") return parseString();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();
    return parseScalar();
  }

  function parseArray() {
    pos++; // [
    const arr = [];
    for (;;) {
      skipWsNlComments();
      if (pos >= n) err('tableau non terminé');
      if (text[pos] === ']') { pos++; return arr; }
      arr.push(parseValue());
      skipWsNlComments();
      if (text[pos] === ',') { pos++; continue; }
      if (text[pos] === ']') { pos++; return arr; }
      err('attendu « , » ou « ] » dans le tableau');
    }
  }

  function parseInlineTable() {
    pos++; // {
    const obj = {};
    for (;;) {
      skipWsNlComments();
      if (pos >= n) err('table inline non terminée');
      if (text[pos] === '}') { pos++; return obj; }
      const key = parseKey();
      skipInlineWs();
      if (text[pos] !== '=') err('attendu « = »');
      pos++;
      obj[key] = parseValue();
      skipWsNlComments();
      if (text[pos] === ',') { pos++; continue; }
      if (text[pos] === '}') { pos++; return obj; }
      err('attendu « , » ou « } » dans la table inline');
    }
  }

  // CWE-1321 — clés réservées INTERDITES (toutes les clés passent par parseKey : clés nues,
  // entre guillemets, chemins pointés, sections, tableaux de tables, tables inline) :
  // « __proto__ » polluerait Object.prototype via descend/setPath (« o[key] = {} » sur
  // l'objet racine déclenche le setter __proto__), « constructor »/« prototype » sont
  // rejetées par défense en profondeur.
  const RE_RESERVED_KEY = /^(__proto__|constructor|prototype)$/;

  function parseKey() {
    skipInlineWs();
    let key;
    if (text[pos] === '"' || text[pos] === "'") key = parseString();
    else {
      const start = pos;
      while (pos < n && /[A-Za-z0-9_-]/.test(text[pos])) pos++;
      key = text.slice(start, pos);
    }
    if (!key) err('clé invalide');
    if (RE_RESERVED_KEY.test(key)) err(`clé réservée interdite « ${key} »`);
    return key;
  }

  function parseKeyPath() {
    const parts = [];
    for (;;) {
      parts.push(parseKey());
      skipInlineWs();
      if (text[pos] === '.') { pos++; continue; }
      break;
    }
    return parts;
  }

  function descend(parts) {
    let o = root;
    for (const key of parts) {
      if (Array.isArray(o[key])) o = o[key][o[key].length - 1];
      else if (typeof o[key] === 'object' && o[key] !== null) o = o[key];
      else { o[key] = {}; o = o[key]; }
    }
    return o;
  }

  function setPath(base, parts, value) {
    let o = base;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      if (typeof o[key] !== 'object' || o[key] === null || Array.isArray(o[key])) o[key] = {};
      o = o[key];
    }
    o[parts[parts.length - 1]] = value;
  }

  const expectEol = () => {
    skipInlineWs();
    if (pos < n && text[pos] === '#') { while (pos < n && text[pos] !== '\n') pos++; }
    if (pos < n && text[pos] !== '\n' && text[pos] !== '\r') err('contenu inattendu en fin de ligne');
  };

  while (pos < n) {
    skipWsNlComments();
    if (pos >= n) break;
    if (text[pos] === '[') {
      const isArrayOfTables = text[pos + 1] === '[';
      pos += isArrayOfTables ? 2 : 1;
      const parts = parseKeyPath();
      skipInlineWs();
      if (isArrayOfTables) {
        if (text[pos] !== ']' || text[pos + 1] !== ']') err('attendu « ]] »');
        pos += 2;
        let o = root;
        for (let i = 0; i < parts.length - 1; i++) {
          const key = parts[i];
          if (Array.isArray(o[key])) o = o[key][o[key].length - 1];
          else if (typeof o[key] === 'object' && o[key] !== null) o = o[key];
          else { o[key] = {}; o = o[key]; }
        }
        const last = parts[parts.length - 1];
        if (!Array.isArray(o[last])) o[last] = [];
        o[last].push({});
        cur = o[last][o[last].length - 1];
      } else {
        if (text[pos] !== ']') err('attendu « ] »');
        pos++;
        cur = descend(parts);
      }
      expectEol();
      continue;
    }
    const parts = parseKeyPath();
    skipInlineWs();
    if (text[pos] !== '=') err('attendu « = »');
    pos++;
    const value = parseValue();
    setPath(cur, parts, value);
    expectEol();
  }
  return root;
}

/* ================= Accès à la config vibe ================= */

function configPath() {
  return path.join(vibeHome(), '.vibe', 'config.toml');
}

async function readConfigToml() {
  try {
    return await fsp.readFile(configPath(), 'utf8');
  } catch {
    return null; // pas de config → liste vide
  }
}

function rawServers(tomlText) {
  if (!tomlText) return [];
  const doc = parseToml(tomlText);
  const arr = doc && doc.mcp_servers;
  return Array.isArray(arr) ? arr.filter((s) => s && typeof s === 'object') : [];
}

// Clés dont la valeur est un secret : jamais renvoyée en clair par l'API (CWE-200)
const RE_SECRET_KEY = /key|token|secret|password|passwd|credential|authorization|cookie|auth/i;
const MASKED = '••••••';

/** Projette une entrée [[mcp_servers]] vers le contrat GET /api/mcp.
 *  Les valeurs sensibles (env/headers) sont masquées côté serveur ; apiKeyEnv
 *  n'expose que le NOM de la variable d'env, jamais sa valeur. */
export function toMcpServer(s) {
  const out = {};
  if (typeof s.name === 'string') out.name = s.name;
  if (typeof s.transport === 'string') out.transport = s.transport;
  if (typeof s.url === 'string') out.url = s.url;
  if (typeof s.command === 'string') out.command = s.command;
  if (Array.isArray(s.args)) out.args = s.args.map(String);
  if (s.env && typeof s.env === 'object' && !Array.isArray(s.env)) {
    const env = {};
    for (const [k, v] of Object.entries(s.env)) env[k] = RE_SECRET_KEY.test(k) ? MASKED : String(v);
    if (Object.keys(env).length) out.env = env;
  }
  const headersSrc =
    s.headers && typeof s.headers === 'object' && !Array.isArray(s.headers)
      ? s.headers
      : s.auth && s.auth.headers && typeof s.auth.headers === 'object' && !Array.isArray(s.auth.headers)
        ? s.auth.headers
        : null;
  if (headersSrc) {
    const headers = {};
    for (const [k, v] of Object.entries(headersSrc)) headers[k] = RE_SECRET_KEY.test(k) ? MASKED : String(v);
    if (Object.keys(headers).length) out.headers = headers;
  }
  if (s.auth && typeof s.auth.api_key_env === 'string' && s.auth.api_key_env) out.apiKeyEnv = s.auth.api_key_env;
  if (typeof s.enabled === 'boolean') out.enabled = s.enabled;
  return out;
}

/* ================= Spawn du CLI vibe (args tableau uniquement, §5.9) ================= */

export function runVibe(ctx, args, timeoutMs = CLI_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(vibeBin(ctx), args, { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: '', error: e.message });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    child.stdout.on('data', (d) => { if (out.length < MAX_CAPTURE) out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (err.length < MAX_CAPTURE) err += d.toString('utf8'); });
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done({ code: -2, stdout: out, stderr: `${err}\n(timeout ${timeoutMs}ms)`, error: 'timeout' });
    }, timeoutMs);
    child.on('error', (e) => done({ code: -1, stdout: out, stderr: err, error: e.message }));
    child.on('close', (code) => done({ code: code === null ? -1 : code, stdout: out, stderr: err }));
  });
}

const firstLine = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l) || '';

/* ================= Routes ================= */

export function register(ctx) {
  const { app } = ctx;

  // GET /api/mcp — lecture seule du TOML
  app.get('/api/mcp', wrap(ctx, 'GET', '/api/mcp', async (c) => {
    const toml = await readConfigToml();
    let servers;
    try {
      servers = rawServers(toml).map(toMcpServer).filter((s) => typeof s.name === 'string');
    } catch (e) {
      throw new HttpError(500, 'internal', `config.toml illisible: ${String(e.message).slice(0, 120)}`);
    }
    sendJson(c.res, 200, { servers });
  }));

  // POST /api/mcp — mutation via `vibe mcp add` uniquement
  app.post('/api/mcp', wrap(ctx, 'POST', '/api/mcp', async (c) => {
    const { res, body, ip } = c;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const { name, transport, url, command, args, env, header, apiKeyEnv } = body;

    if (typeof name !== 'string' || !RE_MCP_NAME.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_.-]{1,64}$)');
    }
    if (typeof transport !== 'string' || !TRANSPORTS.includes(transport)) {
      throw new HttpError(400, 'bad_request', `transport invalide (attendu ${TRANSPORTS.join(' | ')})`);
    }
    if (transport === 'stdio' && (typeof command !== 'string' || !command.trim())) {
      throw new HttpError(400, 'bad_request', 'command requis pour un transport stdio');
    }
    if (transport !== 'stdio' && (typeof url !== 'string' || !/^https?:\/\/\S+$/.test(url))) {
      throw new HttpError(400, 'bad_request', 'url requise (http:// ou https://) pour http/streamable-http');
    }
    // `vibe mcp add` refuse le mélange : options distantes (url/header/apiKeyEnv) interdites en stdio,
    // command/args/env interdits en http/streamable-http → 400 explicite ici.
    if (transport === 'stdio' && (url !== undefined || header !== undefined || apiKeyEnv !== undefined)) {
      throw new HttpError(400, 'bad_request', 'url/header/apiKeyEnv sont réservés aux transports http/streamable-http');
    }
    if (transport !== 'stdio' && (command !== undefined || args !== undefined || env !== undefined)) {
      throw new HttpError(400, 'bad_request', 'command/args/env sont réservés au transport stdio');
    }
    if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
      throw new HttpError(400, 'bad_request', 'args doit être un tableau de chaînes');
    }
    if (env !== undefined && (env === null || typeof env !== 'object' || Array.isArray(env) ||
        Object.entries(env).some(([k, v]) => typeof k !== 'string' || typeof v !== 'string'))) {
      throw new HttpError(400, 'bad_request', 'env doit être un objet { "K": "V" } de chaînes');
    }
    if (header !== undefined && (!Array.isArray(header) ||
        header.some((h) => typeof h !== 'string' || !/^[^=\s]{1,256}=[\s\S]*$/.test(h)))) {
      throw new HttpError(400, 'bad_request', 'header doit être un tableau de chaînes "N=V"');
    }
    if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))) {
      throw new HttpError(400, 'bad_request', "apiKeyEnv doit être un nom de variable d'environnement");
    }

    const tomlBefore = await readConfigToml();
    let existing = [];
    try { existing = rawServers(tomlBefore); } catch { existing = []; }
    if (existing.some((s) => s.name === name)) {
      auditCall(ctx, ip, 'mcp.add', name, 'conflict');
      throw new HttpError(409, 'conflict', `le serveur MCP « ${name} » existe déjà`);
    }

    // Construction du args tableau — jamais de shell string (§5.9)
    const cliArgs = ['mcp', 'add', name, '--transport', transport];
    if (typeof url === 'string') cliArgs.push('--url', url);
    if (typeof command === 'string') cliArgs.push('--command', command);
    if (Array.isArray(args)) for (const a of args) cliArgs.push('--arg', a);
    if (env && typeof env === 'object') for (const [k, v] of Object.entries(env)) cliArgs.push('--env', `${k}=${v}`);
    if (Array.isArray(header)) for (const h of header) cliArgs.push('--header', h);
    if (typeof apiKeyEnv === 'string') cliArgs.push('--api-key-env', apiKeyEnv);

    const r = await runVibe(ctx, cliArgs);
    if (r.code !== 0) {
      auditCall(ctx, ip, 'mcp.add', name, 'error');
      const msg = firstLine(r.stderr || r.stdout || r.error || 'échec de vibe mcp add').slice(0, 300);
      throw new HttpError(400, 'bad_request', `vibe mcp add a échoué: ${msg}`);
    }

    const tomlAfter = await readConfigToml();
    let server = null;
    try {
      server = rawServers(tomlAfter).map(toMcpServer).find((s) => s.name === name) || null;
    } catch { server = null; }
    if (!server) {
      auditCall(ctx, ip, 'mcp.add', name, 'error');
      throw new HttpError(500, 'internal', 'serveur introuvable dans la config après ajout');
    }
    auditCall(ctx, ip, 'mcp.add', name, 'ok');
    sendJson(res, 201, { server });
  }));

  // DELETE /api/mcp/:name — mutation via `vibe mcp remove`
  app.delete('/api/mcp/:name', wrap(ctx, 'DELETE', '/api/mcp/:name', async (c) => {
    const { res, params, ip } = c;
    const name = params.name;
    if (typeof name !== 'string' || !RE_MCP_NAME.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_.-]{1,64}$)');
    }
    const toml = await readConfigToml();
    let existing = [];
    try { existing = rawServers(toml); } catch { existing = []; }
    if (!existing.some((s) => s.name === name)) {
      auditCall(ctx, ip, 'mcp.remove', name, 'not_found');
      throw new HttpError(404, 'not_found', `serveur MCP « ${name} » inconnu`);
    }
    const r = await runVibe(ctx, ['mcp', 'remove', name]);
    if (r.code !== 0) {
      auditCall(ctx, ip, 'mcp.remove', name, 'error');
      const msg = firstLine(r.stderr || r.stdout || r.error || 'échec de vibe mcp remove').slice(0, 300);
      throw new HttpError(400, 'bad_request', `vibe mcp remove a échoué: ${msg}`);
    }
    auditCall(ctx, ip, 'mcp.remove', name, 'ok');
    sendJson(res, 200, { ok: true });
  }));
}

/* Exportés pour les tests unitaires du bloc (sans effet au chargement). */
export const __test = { parseToml, toMcpServer, rawServers, configPath, vibeHome, vibeBin, runVibe, RE_MCP_NAME, TRANSPORTS, validateWorkdir };
