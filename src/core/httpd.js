// src/core/httpd.js — mini-routeur (get/post/put/patch/delete, params :id), parse JSON body (max 1 MiB, 413),
// headers de sécurité sur CHAQUE réponse (§5.6 + B11 HSTS en https), statiques sûrs depuis public/ (§5.7),
// 404/500 JSON pour /api, M12 clientIp (X-Forwarded-For si trustProxy), H3 rate-limit global Bearer (429).
//
// S5 (audit §1) — pour toute route NON publique (opts.public à l'enregistrement, ou handler.routeOpts
// posé par wrap() de mcp.js), l'authentification (cookie vcw_session ou Bearer, via l'option `auth` de
// createApp) et le contrôle anti-CSRF (X-Requested-With: vibecodeweb sur les mutantes) sont faits
// AVANT parseJsonBody/readBody : un client non authentifié ne peut plus faire bufferiser le plafond
// d'une route (84 Mio sur /api/sessions/:id/messages, 64 Mio sur /api/backup/restore…). Le corps non
// lu est drainé (req.resume(), jamais bufferisé) et la réponse 401/403 part immédiatement, même si
// l'envoi du client n'est pas terminé. Les plafonds maxBody par route (413) s'appliquent donc APRÈS auth.
// Routes publiques : login + health (server.js) et webhook WhatsApp (gateway.js) — protégées autrement
// (secret de path + HMAC pour le webhook ; rate-limit login + X-Requested-With pour login).
// S8 (audit §1) — req.rawBody = Buffer brut du corps, posé AVANT JSON.parse pour TOUTES les lectures
// de corps : la vérification HMAC du webhook WhatsApp calcule sa signature sur ces octets exacts.
//
// S5b (résidu relecteur verify-S5 sur efae29f) — hook `preBody` optionnel à l'enregistrement d'une
// route : opts.preBody(req, params, ip) → { ok:false, status, message[, code][, headers] } | null.
// Dans handle(), AVANT parseJsonBody, pour toute route qui le déclare (routes PUBLIQUES ex. webhook
// WhatsApp POST : secret de path + rate-limit M8 vérifiés sans lire le corps). Si preBody refuse,
// le corps non lu est drainé (req.resume(), jamais bufferisé) et la réponse part immédiatement,
// même si l'envoi du client n'est pas terminé (POST 1 Mio déclaré avec mauvais secret → 403 reçu
// après 64 Ko envoyés). Le webhook WhatsApp POST est enregistré avec maxBody 256 KiB (413 au-delà,
// appliqué APRÈS les checks preBody) ; /api/login (server.js) garde son plafond maxBody 16 KiB.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

// §4 — méthodes mutantes : X-Requested-With: vibecodeweb exigé (vérifié AVANT lecture du corps, S5)
const MUTANT_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CSRF_HEADER = 'x-requested-with';
const CSRF_VALUE = 'vibecodeweb';

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; " +
    "form-action 'self'; frame-ancestors 'none'",
};

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/* ---------- M12 (IP client) / B11 (https) / H3 (rate-limit global Bearer) ---------- */

function envBool(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return false;
  return ['true', '1', 'yes', 'on'].includes(String(raw).toLowerCase());
}

// Normalisation IPv6 : « [::1]:8080 » → « ::1 », « ::ffff:1.2.3.4 » → « 1.2.3.4 » (IPv4 mappée)
function normalizeIp(ip) {
  let s = String(ip || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (s.toLowerCase().startsWith('::ffff:') && s.slice(7).includes('.')) s = s.slice(7);
  return s;
}

// M12 — IP du client : si trustProxy, X-Forwarded-For est honoré et on prend la DERNIÈRE
// entrée (celle ajoutée par notre proxy de confiance) ; sinon IP de la socket. IPv6 normalisée.
export function clientIp(req, trustProxy = false) {
  let ip = '';
  if (trustProxy) {
    const xff = String((req.headers && req.headers['x-forwarded-for']) || '');
    const last = xff.split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last) ip = last;
  }
  if (!ip) ip = (req.socket && req.socket.remoteAddress) || '';
  return normalizeIp(ip) || '-';
}

// B11 — la requête est-elle en https ? TLS direct, ou x-forwarded-proto=https derrière proxy de confiance
function isHttpsRequest(req, trustProxy) {
  if (req.socket && req.socket.encrypted) return true;
  if (trustProxy) {
    const proto = String((req.headers && req.headers['x-forwarded-proto']) || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    return proto === 'https';
  }
  return false;
}

// H3 — rate-limit global des échecs Bearer par IP : 20 échecs / 60 s → 429 + Retry-After
// sur toutes les routes /api (appliqué avant routage, donc aussi sur les routes features)
const BEARER_WINDOW_MS = 60_000;
const BEARER_MAX_FAILURES = 20;
const bearerFails = new Map(); // ip -> number[] (timestamps des échecs dans la fenêtre)

function pruneBearerFails(now) {
  for (const [k, v] of bearerFails) {
    const f = v.filter((t) => now - t < BEARER_WINDOW_MS);
    if (f.length) bearerFails.set(k, f);
    else bearerFails.delete(k);
  }
}

// nettoyage périodique de la map mémoire (unref : ne maintient pas le process en vie)
const bearerSweeper = setInterval(() => pruneBearerFails(Date.now()), BEARER_WINDOW_MS);
if (typeof bearerSweeper.unref === 'function') bearerSweeper.unref();

// appelé par auth.js à chaque échec de vérification du header Bearer
export function noteBearerFailure(ip) {
  const now = Date.now();
  const key = ip || '-';
  const arr = (bearerFails.get(key) || []).filter((t) => now - t < BEARER_WINDOW_MS);
  arr.push(now);
  bearerFails.set(key, arr);
  if (bearerFails.size > 1000) pruneBearerFails(now); // borne mémoire
}

// secondes à attendre avant de réessayer (Retry-After), 0 si l'IP n'est pas limitée
export function bearerRetryAfter(ip) {
  const now = Date.now();
  const arr = (bearerFails.get(ip || '-') || []).filter((t) => now - t < BEARER_WINDOW_MS);
  if (arr.length >= BEARER_MAX_FAILURES) {
    return Math.max(1, Math.ceil((arr[0] + BEARER_WINDOW_MS - now) / 1000));
  }
  return 0;
}

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function httpError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { error: code, message }, extraHeaders);
}

function compilePath(pattern) {
  const keys = [];
  const rx = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        keys.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp('^' + rx + '$'), keys };
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const capMib = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > maxBytes) {
      // on ne détruit PAS la socket : on draine pour pouvoir envoyer le 413 (Connection: close posé plus haut)
      req.resume();
      reject(new HttpError(413, 'too_large', `corps > ${capMib} MiB`));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        done = true;
        req.resume(); // draine le reste, la réponse 413 partira avec Connection: close
        reject(new HttpError(413, 'too_large', `corps > ${capMib} MiB`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

export function createApp({ publicDir, logger, trustProxy, auth } = {}) {
  // trustProxy non passé en option → lu depuis l'env (VIBECODEWEB_TRUST_PROXY ; le .env a déjà
  // été chargé dans process.env par loadConfig avant createApp dans server.js)
  const tp = trustProxy !== undefined ? Boolean(trustProxy) : envBool('VIBECODEWEB_TRUST_PROXY');
  // S5 — fonction d'authentification pour la barrière AVANT lecture du corps : `auth` = objet
  // createAuth (méthode authenticate(req)) ou directement (req) => truthy | null.
  // FAIL-CLOSED : sans auth configurée, aucune route non publique n'est servie (tout → 401).
  const authFn =
    typeof auth === 'function'
      ? auth
      : auth && typeof auth.authenticate === 'function'
        ? (req) => auth.authenticate(req)
        : null;
  const requireAuth = authFn || (() => null);
  const routes = [];
  let publicDirReal = null;
  try {
    publicDirReal = fs.realpathSync(publicDir);
  } catch {
    publicDirReal = null; // public/ absent (bloc frontend pas encore livré) → statiques 404
  }

  function add(method, pattern, handler, opts = {}) {
    const { regex, keys } = compilePath(pattern);
    // opts de route : passés explicitement à l'enregistrement, OU exposés par le handler lui-même
    // (wrap() de src/features/mcp.js pose handler.routeOpts = { public, maxBody }) ; les opts
    // explicites gagnent. `public: true` = route publique (S5 : pas d'auth avant le corps).
    const inherited =
      handler && typeof handler === 'function' && handler.routeOpts && typeof handler.routeOpts === 'object'
        ? handler.routeOpts
        : {};
    const merged = { ...inherited, ...(opts || {}) };
    // maxBody optionnel par route (défaut MAX_BODY_BYTES 1 MiB) : les routes à gros payload
    // (images base64, import de session, restore de backup, PJ d'équipe) le rehaussent explicitement.
    // Le plafond n'est appliqué qu'APRÈS l'authentification (S5).
    const maxBody =
      Number.isFinite(merged.maxBody) && merged.maxBody > 0 ? Math.floor(merged.maxBody) : undefined;
    // S5b — hook preBody optionnel (routes publiques, ex. webhook WhatsApp) : exécuté dans
    // handle() AVANT parseJsonBody ; s'il retourne { ok:false, status, message[, code][, headers] },
    // la réponse part SANS lire le corps (drain req.resume()).
    const preBody = typeof merged.preBody === 'function' ? merged.preBody : null;
    routes.push({ method, pattern, regex, keys, handler, maxBody, public: Boolean(merged.public), preBody });
  }

  const app = {
    get: (p, h, opts) => add('GET', p, h, opts),
    post: (p, h, opts) => add('POST', p, h, opts),
    put: (p, h, opts) => add('PUT', p, h, opts),
    patch: (p, h, opts) => add('PATCH', p, h, opts),
    delete: (p, h, opts) => add('DELETE', p, h, opts),
    route: (m, p, h, opts) => add(String(m).toUpperCase(), p, h, opts),
  };

  async function parseJsonBody(req, maxBytes) {
    const method = req.method.toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return {};
    const hasBody =
      req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined;
    if (!hasBody) return {};
    const buf = await readBody(req, maxBytes);
    // S8 — Buffer BRUT du corps conservé sur req AVANT JSON.parse (toutes les lectures de corps) :
    // la vérification HMAC du webhook WhatsApp (gateway.js verifyHubSignature) calcule sa
    // signature sur ces octets exacts (Meta échappe « é » et « \/ » : une re-sérialisation du
    // JSON parsé ne redonnerait pas les octets signés).
    req.rawBody = buf;
    if (buf.length === 0) return {};
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      throw new HttpError(400, 'bad_request', 'Content-Type: application/json requis');
    }
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new HttpError(400, 'bad_request', 'corps JSON invalide');
    }
  }

  // §5.7 — statiques uniquement depuis public/, realpath + préfixe, pas de listing, index.html par défaut
  function serveStatic(res, pathname) {
    if (!publicDirReal) return false;
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    rel = path.normalize(rel).replace(/^([/\\])+/, '');
    if (rel === '' || rel === '.') rel = 'index.html';
    const abs = path.join(publicDirReal, rel);
    if (abs !== publicDirReal && !abs.startsWith(publicDirReal + path.sep)) return false;
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return false;
    }
    if (real !== publicDirReal && !real.startsWith(publicDirReal + path.sep)) return false;
    let stat;
    try {
      stat = fs.statSync(real);
    } catch {
      return false;
    }
    if (stat.isDirectory()) {
      // pas de directory listing : index.html uniquement
      const idx = path.join(real, 'index.html');
      try {
        real = fs.realpathSync(idx);
        stat = fs.statSync(real);
      } catch {
        return false;
      }
    }
    if (!stat.isFile()) return false;
    const ext = path.extname(real).toLowerCase();
    const type = CONTENT_TYPES[ext];
    if (!type) return false;
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
      'Content-Length': stat.size,
    });
    // CWE-754 — un stream sans gestionnaire « error » ferait crasher TOUT le process
    // (uncaughtException, ex. EACCES entre le stat et le open) : on détruit la réponse
    // proprement (les headers sont déjà partis) et on loggue côté serveur uniquement.
    const stream = fs.createReadStream(real);
    stream.on('error', (e) => {
      try { if (logger && typeof logger.error === 'function') logger.error('stream statique', real, String((e && e.message) || e).slice(0, 200)); } catch { /* ignore */ }
      try { res.destroy(); } catch { /* ignore */ }
    });
    res.on('error', () => { try { stream.destroy(); } catch { /* ignore */ } });
    stream.pipe(res);
    return true;
  }

  async function handle(req, res) {
    // §5.6 — headers de sécurité sur CHAQUE réponse (y compris erreurs, SSE, statiques)
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (status, ...rest) => {
      let statusMessage;
      let headers;
      if (typeof rest[0] === 'string') {
        statusMessage = rest[0];
        headers = rest[1];
      } else {
        headers = rest[0];
      }
      const merged = { ...(headers || {}), ...SECURITY_HEADERS }; // les headers de sécurité gagnent toujours
      // B11 — HSTS uniquement si la requête est en https (TLS direct ou x-forwarded-proto=https via proxy de confiance)
      if (isHttpsRequest(req, tp)) {
        merged['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
      }
      const args = statusMessage !== undefined ? [status, statusMessage, merged] : [status, merged];
      return origWriteHead(...args);
    };

    const ip = clientIp(req, tp); // M12 — IP client (X-Forwarded-For si trustProxy, IPv6 normalisée)
    try {
      const u = new URL(req.url, 'http://localhost');
      const pathname = u.pathname;
      const query = Object.fromEntries(u.searchParams.entries());

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        // H3 — rate-limit global des échecs Bearer par IP : au-delà de 20 échecs / 60 s,
        // toute requête /api de cette IP reçoit 429 + Retry-After (avant même le routage)
        const retryAfter = bearerRetryAfter(ip);
        if (retryAfter > 0) {
          req.resume(); // draine le corps non lu
          httpError(
            res,
            429,
            'rate_limited',
            `trop d'échecs Bearer (${BEARER_MAX_FAILURES} / 60 s / IP) — réessayez dans ${retryAfter} s`,
            { 'Retry-After': String(retryAfter) }
          );
          return;
        }
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.regex.exec(pathname);
          if (!m) continue;
          const params = {};
          r.keys.forEach((k, i) => {
            try {
              params[k] = decodeURIComponent(m[i + 1]);
            } catch {
              params[k] = m[i + 1];
            }
          });
          // S5 — barrière AVANT lecture du corps pour toute route NON publique :
          //  1. auth (cookie vcw_session ou Bearer) → 401 sinon ;
          //  2. X-Requested-With: vibecodeweb sur les mutantes → 403 sinon.
          // Le corps non lu est drainé (req.resume() : jamais bufferisé en mémoire) et la
          // réponse part IMMÉDIATEMENT, même si le client n'a pas fini d'envoyer (un POST
          // de 10 Mio non authentifié reçoit son 401 après quelques octets seulement).
          if (!r.public) {
            let authed = false;
            try {
              authed = Boolean(requireAuth(req));
            } catch {
              authed = false;
            }
            if (!authed) {
              req.resume(); // draine le corps non lu sans le bufferiser
              if (logger && typeof logger.audit === 'function') {
                logger.audit(ip, `${r.method} ${r.pattern}`, 'auth', 'unauthorized');
              }
              httpError(res, 401, 'unauthorized', 'authentification requise (cookie vcw_session ou Bearer)');
              return;
            }
            if (MUTANT_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== CSRF_VALUE) {
              req.resume(); // draine le corps non lu sans le bufferiser
              if (logger && typeof logger.audit === 'function') {
                logger.audit(ip, `${r.method} ${r.pattern}`, 'csrf', 'forbidden');
              }
              httpError(res, 403, 'forbidden', 'header X-Requested-With: vibecodeweb requis');
              return;
            }
          }
          // S5b — hook preBody AVANT toute lecture du corps (routes publiques : ex. webhook
          // WhatsApp POST, dont le secret de path + le rate-limit M8 sont vérifiés ici, sans
          // lire le corps). Un verdict { ok:false, status, message } → le corps non lu est
          // drainé (req.resume(), jamais bufferisé) et la réponse part IMMÉDIATEMENT, même
          // si le client n'a pas fini d'envoyer (un POST de 1 Mio avec mauvais secret reçoit
          // son 403 après quelques octets seulement).
          if (typeof r.preBody === 'function') {
            let verdict = null;
            try {
              verdict = r.preBody(req, params, ip);
            } catch {
              verdict = { ok: false, status: 403, code: 'forbidden', message: 'refus preBody' };
            }
            if (verdict && verdict.ok === false) {
              req.resume(); // draine le corps non lu sans le bufferiser
              if (logger && typeof logger.audit === 'function') {
                logger.audit(
                  ip,
                  `${r.method} ${r.pattern}`,
                  'preBody',
                  String(verdict.code || verdict.status || 'refused')
                );
              }
              httpError(
                res,
                Number.isInteger(verdict.status) ? verdict.status : 403,
                typeof verdict.code === 'string' ? verdict.code : 'forbidden',
                String(verdict.message || 'refusé'),
                verdict.headers && typeof verdict.headers === 'object' ? verdict.headers : {}
              );
              return;
            }
          }
          // le corps est lu APRÈS le match de route, après l'auth (S5) et après le hook preBody
          // (S5b) : le plafond est celui de la route (r.maxBody, défaut MAX_BODY_BYTES = 1 MiB).
          const body = await parseJsonBody(req, r.maxBody || MAX_BODY_BYTES);
          try {
            await r.handler({ req, res, params, query, body, ip });
            if (!res.headersSent) httpError(res, 500, 'internal', 'handler sans réponse');
          } catch (err) {
            if (res.headersSent) {
              try {
                res.end();
              } catch {}
            } else if (
              err instanceof HttpError ||
              (err && typeof err.status === 'number' && typeof err.code === 'string')
            ) {
              // HttpError du core ou erreur duck-typée {status, code} (ex. lancée par une feature)
              // 413 : le corps n'a pas été consommé entièrement → on ferme la connexion
              // (err.headers éventuels, ex. Retry-After d'un rate-limit, sont propagés)
              const extra = {
                ...(err.code === 'too_large' ? { Connection: 'close' } : {}),
                ...(err.headers && typeof err.headers === 'object' ? err.headers : {}),
              };
              httpError(res, err.status, err.code, err.message, extra);
            } else {
              logger.error('erreur handler', r.method, r.pattern, err && err.stack ? err.stack : err);
              httpError(res, 500, 'internal', 'erreur interne');
            }
          }
          return;
        }
        req.resume(); // route inconnue : on draine le corps non lu avant le 404
        httpError(res, 404, 'not_found', 'route inconnue');
        return;
      }

      // statiques
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 not found');
        return;
      }
      if (!serveStatic(res, pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 not found');
      }
    } catch (err) {
      try {
        if (err instanceof HttpError || (err && typeof err.status === 'number' && typeof err.code === 'string')) {
          const extra = {
            ...(err.code === 'too_large' ? { Connection: 'close' } : {}),
            ...(err.headers && typeof err.headers === 'object' ? err.headers : {}),
          };
          httpError(res, err.status, err.code, err.message, extra);
        } else {
          logger.error('erreur requête', err && err.stack ? err.stack : err);
          if (!res.headersSent) httpError(res, 500, 'internal', 'erreur interne');
          else res.end();
        }
      } catch {
        try {
          res.destroy();
        } catch {}
      }
    }
  }

  return { app, handle };
}
