// src/core/webfetch.js — récupération web DÉFENSIVE en lecture seule (bloc B4 CONTRACT-FEATURES,
// outil MCP « vcw_web_fetch »). Zéro dépendance, stdlib uniquement.
//
// Menace centrale : CWE-918 (SSRF). L'agent peut demander n'importe quelle URL ; ce module
// garantit qu'AUCUNE connexion ne part vers une cible interne :
//   1. schéma « https: » STRICT (file:, data:, http:, ftp:… refusés) et port 443 uniquement ;
//   2. allowlist de domaines (env WEBFETCH_ALLOWLIST, séparateur « , », domaine exact ou
//      sous-domaines) — FAIL-CLOSED : liste absente/vide = aucun domaine autorisé ;
//   3. résolution DNS contrôlée AVANT connexion via safeLookup (src/core/netguard.js) +
//      re-controle explicite isBlockedIp sur chaque adresse retournée ; les IP littérales sont
//      contrôlées directement (Node ne les passe PAS par le lookup custom) ;
//   4. anti-rebinding DNS : la connexion est ÉPINGLÉE sur les adresses validées (lookup custom
//      qui renvoie la liste vettée, jamais une re-résolution) ;
//   5. max 3 redirections, scheme + port + allowlist + IP re-validés à CHAQUE saut, boucle
//      de redirections détectée ;
//   6. timeout global strict (deadline sur toute l'opération, redirections comprises), corps
//      plafonné (maxBytes, défaut 256 Ko, max 1 Mo) — la socket est détruite au-delà ;
//   7. User-Agent fixe, AUCUN identifiant envoyé (pas d'Authorization/Cookie, user:pass@ refusé),
//      rate-limit par domaine (intervalle minimal entre deux opérations, défaut 1 s).
//
// Journalisation : ce module ne loggue RIEN. L'appelant (pont MCP) loggue au plus le domaine,
// le statut HTTP et des longueurs — jamais l'URL complète (query potentiellement secrète) ni
// le contenu.
//
// Testabilité hermétique : `fetchWebText` accepte `lookup` et `transport` injectés — les tests
// simulent le DNS et les réponses HTTP sans AUCUN réseau sortant (voir tests/feat-webfetch.test.js
// et docs/FEATURE-webfetch.md).
import https from 'node:https';
import net from 'node:net';
import { isBlockedIp, safeLookup } from './netguard.js';

export const WEBFETCH_DEFAULT_MAX_BYTES = 256 * 1024; // 256 Ko (défaut imposé par le contrat)
export const WEBFETCH_MIN_MAX_BYTES = 1024;
export const WEBFETCH_HARD_MAX_BYTES = 1024 * 1024; // plafond absolu : 1 Mo
export const WEBFETCH_DEFAULT_TIMEOUT_MS = 15_000;
export const WEBFETCH_MIN_TIMEOUT_MS = 1_000;
export const WEBFETCH_MAX_TIMEOUT_MS = 60_000;
export const WEBFETCH_MAX_REDIRECTS = 3;
export const WEBFETCH_DEFAULT_RATE_LIMIT_MS = 1_000; // intervalle minimal entre 2 opérations / domaine
export const WEBFETCH_MAX_RATE_LIMIT_MS = 60_000;
export const WEBFETCH_TEXT_MAX_CHARS = 100_000; // plafond du texte extrait (le pont tronque à 20 000)
export const WEBFETCH_USER_AGENT = 'SkironWebFetch/1.0 (lecture seule defensive ; outil vcw_web_fetch)';
export const WEBFETCH_URL_MAX_LEN = 2_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class WebFetchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WebFetchError';
    this.code = code;
  }
}

/* ==================== Allowlist de domaines (WEBFETCH_ALLOWLIST) ==================== */

// Un entrée = un domaine nu (pas de schéma, pas de port, pas de chemin). « .example.com » est
// normalisé en « example.com ». Les entrées invalides sont ignorées (fail-closed : elles
// n'autorisent rien).
const RE_DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function parseAllowlist(raw) {
  const out = [];
  for (const part of String(raw ?? '').split(',')) {
    let d = part.trim().toLowerCase();
    if (!d) continue;
    d = d.replace(/^\.+/, '').replace(/\.+$/, '');
    if (!RE_DOMAIN.test(d)) continue;
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

// Domaine exact OU sous-domaine : « example.com » autorise « example.com » et « a.example.com »,
// jamais « notexample.com » ni « example.com.evil.fr ».
export function hostAllowed(hostname, allowlist) {
  const h = String(hostname ?? '').toLowerCase().replace(/\.+$/, '');
  if (!h) return false;
  for (const d0 of allowlist || []) {
    const d = String(d0).toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
    if (!d) continue;
    if (h === d || h.endsWith('.' + d)) return true;
  }
  return false;
}

export function defaultAllowlist(env = process.env) {
  return parseAllowlist(env.WEBFETCH_ALLOWLIST);
}

/* ==================== Validation d'URL (appliquée à CHAQUE saut) ==================== */

const shortHost = (h) => String(h ?? '').slice(0, 120);

export function validateFetchUrl(rawUrl, { allowlist = [] } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    throw new WebFetchError('bad_url', 'URL invalide (analyse impossible)');
  }
  if (u.protocol !== 'https:') {
    throw new WebFetchError(
      'scheme_refused',
      `schéma « ${u.protocol.replace(/:$/, '') || '(absent)'} » refusé : https uniquement (file:, data:, http:… interdits)`,
    );
  }
  if (u.username || u.password) {
    throw new WebFetchError('credentials_refused', 'identifiants dans l’URL refusés (user:pass@…) — aucun identifiant n’est jamais envoyé');
  }
  if (u.port && u.port !== '443') {
    throw new WebFetchError('port_refused', `port « ${shortHost(u.port)} » refusé : 443 uniquement`);
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) throw new WebFetchError('bad_url', 'nom d’hôte absent');
  // IP littérale : Node ne passe PAS les littéraux par le lookup custom → contrôle direct ici.
  const lit = host.replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(lit) !== 0 && isBlockedIp(lit)) {
    throw new WebFetchError('ssrf_blocked', 'SSRF bloqué : adresse IP interne/non autorisée (loopback, privé, link-local…)');
  }
  // Allowlist FAIL-CLOSED : absente ou vide = aucun domaine autorisé.
  if (!allowlist || allowlist.length === 0) {
    throw new WebFetchError(
      'allowlist_empty',
      'aucun domaine autorisé : configurer WEBFETCH_ALLOWLIST (ex. « example.com,api.example.org ») côté serveur',
    );
  }
  if (!hostAllowed(host, allowlist)) {
    throw new WebFetchError('allowlist_refused', `domaine « ${shortHost(host)} » hors de l’allowlist WEBFETCH_ALLOWLIST`);
  }
  return u;
}

/* ==================== Rate-limit par domaine ==================== */

// Intervalle minimal entre le DÉBUT de deux opérations ciblant le même domaine. Au sein d'une
// même opération (chaîne de redirections), un domaine déjà acquis n'est pas re-compté.
// `minIntervalMs` peut être un nombre ou une fonction (relu à chaque appel — config env live).
export function createRateLimiter({ minIntervalMs = WEBFETCH_DEFAULT_RATE_LIMIT_MS, now = () => Date.now() } = {}) {
  const last = new Map();
  const interval = () => {
    const v = typeof minIntervalMs === 'function' ? minIntervalMs() : minIntervalMs;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return WEBFETCH_DEFAULT_RATE_LIMIT_MS;
    return Math.min(n, WEBFETCH_MAX_RATE_LIMIT_MS);
  };
  return {
    acquire(domain) {
      const ms = interval();
      if (ms === 0) return { ok: true, retryAfterMs: 0 };
      const t = now();
      const prev = last.get(domain);
      if (prev !== undefined && t - prev < ms) {
        return { ok: false, retryAfterMs: Math.max(1, Math.ceil(ms - (t - prev))) };
      }
      last.set(domain, t);
      return { ok: true, retryAfterMs: 0 };
    },
    reset() {
      last.clear();
    },
  };
}

function envRateLimitMs(env = process.env) {
  const raw = String(env.WEBFETCH_RATE_LIMIT_MS ?? '').trim();
  if (raw === '') return WEBFETCH_DEFAULT_RATE_LIMIT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return WEBFETCH_DEFAULT_RATE_LIMIT_MS;
  return Math.min(Math.floor(n), WEBFETCH_MAX_RATE_LIMIT_MS);
}

// Instance partagée par le process long-lived (pont MCP) : l'état persiste entre les appels.
export const sharedRateLimiter = createRateLimiter({ minIntervalMs: () => envRateLimitMs() });

/* ==================== Résolution DNS contrôlée + épinglage ==================== */

// Résout le hostname via `lookup` (safeLookup par défaut) et refuse toute IP bloquée AVANT
// toute connexion. Double barrière : safeLookup filtre déjà, et on re-controle chaque adresse
// retournée avec isBlockedIp (couvre un lookup injecté brut, ex. dns.lookup sans filtre).
// Lève WebFetchError('ssrf_blocked' | 'dns_error' | 'timeout').
function resolveHostChecked(hostname, lookup, deadlineMs, now) {
  const host = String(hostname ?? '').toLowerCase();
  const lit = host.replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
  if (net.isIP(lit) !== 0) {
    // IP littérale : pas de DNS. Re-controle direct (défense en profondeur après validateFetchUrl).
    if (isBlockedIp(lit)) {
      return Promise.reject(new WebFetchError('ssrf_blocked', 'SSRF bloqué : adresse IP interne/non autorisée'));
    }
    return Promise.resolve([{ address: lit, family: net.isIP(lit) }]);
  }
  const remaining = deadlineMs - now();
  if (remaining <= 0) {
    return Promise.reject(new WebFetchError('timeout', 'timeout global dépassé (résolution DNS)'));
  }
  const resolved = new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    try {
      lookup(host, { all: true }, (err, addresses) => {
        if (err) {
          const msg = String((err && err.message) || err).slice(0, 200);
          if (/ssrf|bloqué|blocked/i.test(msg)) {
            done(new WebFetchError('ssrf_blocked', `SSRF bloqué : « ${shortHost(host)} » pointe vers une adresse interne non autorisée`));
          } else {
            done(new WebFetchError('dns_error', `résolution DNS impossible pour « ${shortHost(host)} » : ${msg}`));
          }
          return;
        }
        const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
        if (!list.length) {
          done(new WebFetchError('dns_error', `résolution DNS vide pour « ${shortHost(host)} »`));
          return;
        }
        const norm = [];
        for (const a of list) {
          const address = typeof a === 'string' ? a : a && a.address;
          const family = typeof a === 'object' && a && a.family ? a.family : net.isIP(address) || 4;
          if (!address || isBlockedIp(address)) {
            done(new WebFetchError('ssrf_blocked', `SSRF bloqué : « ${shortHost(host)} » pointe vers une adresse interne non autorisée`));
            return;
          }
          norm.push({ address: String(address), family });
        }
        done(null, norm);
      });
    } catch (e) {
      done(new WebFetchError('dns_error', `résolution DNS impossible pour « ${shortHost(host)} » : ${String((e && e.message) || e).slice(0, 160)}`));
    }
  });
  // watchdog : la résolution DNS elle-même est bornée par la deadline globale
  let timer = null;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new WebFetchError('timeout', `timeout DNS dépassé pour « ${shortHost(host)} »`)), remaining);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([resolved, watchdog]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Lookup ÉPINGLÉ passé à http(s).request : renvoie UNIQUEMENT les adresses validées ci-dessus.
// Anti-rebinding DNS : entre le controle et la connexion, le hostname n'est JAMAIS re-résolu.
function pinLookup(addresses) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const all = Boolean(options && options.all);
    if (all) return callback(null, addresses);
    const first = addresses[0];
    callback(null, first.address, first.family || net.isIP(first.address) || 4);
  };
}

/* ==================== Transport HTTPS par défaut (1 requête, sans redirection) ==================== */

// Une requête GET https vers `url` (déjà validé), avec lookup épinglé, timeout et plafond de
// corps. Résout { statusCode, statusMessage, headers, body:Buffer, truncated }. Ne suit JAMAIS
// les redirections (géré par fetchWebText, qui re-valide chaque saut).
function httpsGetOnce({ url, headers, timeoutMs, lookup, maxBytes }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    let req;
    try {
      req = https.request(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: 443,
          path: (url.pathname || '/') + (url.search || ''),
          method: 'GET',
          headers,
          lookup, // épinglé sur les IPs validées (anti-rebinding)
          timeout: timeoutMs,
          rejectUnauthorized: true, // explicite : jamais de TLS sans vérification de certificat
        },
        (res) => {
          const chunks = [];
          let size = 0;
          let truncated = false;
          res.on('data', (c) => {
            if (truncated) return;
            if (size + c.length > maxBytes) {
              truncated = true;
              const keep = maxBytes - size;
              if (keep > 0) chunks.push(c.slice(0, keep));
              size = maxBytes;
              res.destroy(); // le reste du corps n'est JAMAIS lu
              return;
            }
            chunks.push(c);
            size += c.length;
          });
          res.on('end', () => {
            done(null, {
              statusCode: res.statusCode || 0,
              statusMessage: res.statusMessage || '',
              headers: res.headers || {},
              body: Buffer.concat(chunks),
              truncated,
            });
          });
          res.on('close', () => {
            // après destroy() (plafond atteint), 'end' ne tire pas : on résout tronqué
            if (truncated) {
              done(null, {
                statusCode: res.statusCode || 0,
                statusMessage: res.statusMessage || '',
                headers: res.headers || {},
                body: Buffer.concat(chunks),
                truncated: true,
              });
            }
          });
          res.on('error', (e) => {
            if (truncated) return; // destroy() volontaire : déjà géré par 'close'
            done(new WebFetchError('http_error', `erreur de réception HTTP : ${String((e && e.message) || e).slice(0, 160)}`));
          });
        },
      );
    } catch (e) {
      done(new WebFetchError('http_error', `requête impossible : ${String((e && e.message) || e).slice(0, 160)}`));
      return;
    }
    req.on('timeout', () => {
      req.destroy(new Error(`timeout ${timeoutMs} ms dépassé`));
    });
    req.on('error', (e) => {
      const msg = String((e && e.message) || e);
      if (/timeout/i.test(msg)) done(new WebFetchError('timeout', `timeout ${timeoutMs} ms dépassé`));
      else done(new WebFetchError('http_error', `erreur HTTP : ${msg.slice(0, 200)}`));
    });
    req.end();
  });
}

/* ==================== Conversion corps → texte ==================== */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  euro: '€', deg: '°', plusmn: '±', middot: '·', bull: '•', times: '×', divide: '÷',
  frac12: '½', frac14: '¼', frac34: '¾', iexcl: '¡', iquest: '¿', szlig: 'ß',
  agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç',
  egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ',
  Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Auml: 'Ä', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É',
  Ecirc: 'Ê', Euml: 'Ë', Icirc: 'Î', Iuml: 'Ï', Ocirc: 'Ô', Ouml: 'Ö', Ugrave: 'Ù', Ucirc: 'Û',
  Uuml: 'Ü', Yuml: 'Ÿ', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yacute: 'Ý',
};

export function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&#(x?[0-9a-fA-F]+);/g, (m, body) => {
      const hex = body[0] === 'x' || body[0] === 'X';
      const cp = parseInt(hex ? body.slice(1) : body, hex ? 16 : 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return m;
      try {
        return String.fromCodePoint(cp);
      } catch {
        return m;
      }
    })
    .replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (m, name) => (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : m));
}

// HTML → texte lisible (fonction pure, testable). Ordre volontaire : on retire les balises
// AVANT de décoder les entités, pour qu'un « &lt;script&gt; » reste du TEXTE et ne devienne
// jamais une balise.
//
// Anti-ReDoS : le corps peut atteindre 1 Mo et provient d'un domaine allowlisté (potentiellement
// compromis). L'extraction est donc une UNIQUE passe manuelle (indexOf/charCodeAt, jamais de
// regex sur l'entrée) → temps LINÉAIRE garanti, y compris sur entrées pathologiques
// (« <<<… », « <br<br<br… » sans « > », commentaires ou blocs non terminés).
const BLOCK_NAMES = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'svg', 'canvas', 'object', 'embed']);
const BLOCK_CLOSE_NAMES = new Set([
  'p', 'div', 'li', 'ul', 'ol', 'tr', 'td', 'th', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'article', 'header', 'footer', 'blockquote', 'pre', 'dl', 'dt', 'dd', 'form',
  'fieldset', 'figure', 'figcaption', 'nav', 'aside', 'main', 'title', 'details', 'summary',
]);
const TAG_MAX_LEN = 2048; // au-delà, la « balise » est du bruit pathologique → ignorée

const isAsciiLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isAsciiAlphaNum = (c) => isAsciiLetter(c) || (c >= 48 && c <= 57);

// Une passe : commentaires retirés, blocs non textuels (script/style/… — contenu inclus)
// ignorés (compteur de profondeur ; bloc non terminé → reste ignoré, on n'émet jamais du
// JS/CSS comme texte), <br>/<hr> → saut de ligne, <li> → « - », fermetures de blocs → saut de
// ligne, toutes les autres balises supprimées. Un « < » qui n'ouvre pas une balise valide
// (« <3 », « a < b ») ou sans « > » fermant est conservé comme texte.
function extractTextLinear(s) {
  const out = [];
  let i = 0;
  const n = s.length;
  let depth = 0; // profondeur de bloc non textuel
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      if (depth === 0) out.push(s.slice(i));
      break;
    }
    if (depth === 0) out.push(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end < 0) break; // commentaire non terminé → reste ignoré
      i = end + 3;
      continue;
    }
    let j = lt + 1;
    let closing = false;
    if (j < n && s[j] === '/') {
      closing = true;
      j += 1;
    }
    const nameStart = j;
    if (j < n && isAsciiLetter(s.charCodeAt(j))) {
      j += 1;
      while (j < n && j - nameStart < 24 && isAsciiAlphaNum(s.charCodeAt(j))) j += 1;
    }
    const name = s.slice(nameStart, j).toLowerCase();
    if (name === '') {
      if (depth === 0) out.push('<'); // pas une balise → « < » reste du texte
      i = lt + 1;
      continue;
    }
    const gt = s.indexOf('>', j);
    if (gt < 0) {
      if (depth === 0) out.push(s.slice(lt)); // « < » sans « > » → texte
      break;
    }
    const tagEnd = gt + 1;
    if (tagEnd - lt > TAG_MAX_LEN) {
      i = tagEnd;
      continue; // balise pathologique → ignorée
    }
    if (BLOCK_NAMES.has(name)) {
      if (closing) {
        if (depth > 0) depth -= 1;
      } else {
        depth += 1;
      }
      i = tagEnd;
      continue;
    }
    if (depth > 0) {
      i = tagEnd;
      continue; // à l'intérieur d'un bloc ignoré
    }
    if (!closing && (name === 'br' || name === 'hr')) out.push('\n');
    else if (!closing && name === 'li') out.push('\n- ');
    else if (closing && BLOCK_CLOSE_NAMES.has(name)) out.push('\n');
    i = tagEnd;
  }
  return out.join('');
}

export function htmlToText(html, maxChars = WEBFETCH_TEXT_MAX_CHARS) {
  let s = extractTextLinear(String(html ?? ''));
  s = decodeEntities(s);
  s = s.replace(/\r\n?/g, '\n');
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  if (s.length > maxChars) s = s.slice(0, maxChars) + `\n…[tronqué à ${maxChars} car.]`;
  return s;
}

function parseCharset(contentType) {
  const m = /charset\s*=\s*"?([a-z0-9._-]+)"?/i.exec(String(contentType ?? ''));
  const c = (m ? m[1] : '').toLowerCase();
  if (c === 'utf-8' || c === 'utf8') return 'utf8';
  if (c === 'iso-8859-1' || c === 'latin1' || c === 'latin-1' || c === 'l1') return 'latin1';
  if (c === 'us-ascii' || c === 'ascii') return 'ascii';
  if (c === 'utf-16' || c === 'utf-16le' || c === 'ucs-2' || c === 'ucs2') return 'utf16le';
  return 'utf8'; // inconnu → utf8 (décodage de remplacement, jamais de throw)
}

const TEXT_MIMES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript',
  'application/yaml', 'application/x-yaml', 'application/toml', 'application/x-toml',
  'image/svg+xml',
]);

// Corps → texte selon le Content-Type. Lève WebFetchError('unsupported_content_type') pour un
// type binaire (image, pdf, zip…). Sans Content-Type : sniffing minimal (<!doctype/<html → HTML).
function bodyToText(body, contentType) {
  const ct = String(contentType ?? '');
  const mime = ct.split(';')[0].trim().toLowerCase();
  const charset = parseCharset(ct);
  const raw = body.toString(charset);
  let isHtml = mime === 'text/html' || mime === 'application/xhtml+xml';
  let isText = !mime || mime.startsWith('text/') || TEXT_MIMES.has(mime) || mime.endsWith('+xml');
  if (!mime) {
    const head = raw.slice(0, 512).replace(/^\uFEFF/, '').trimStart().toLowerCase();
    isHtml = head.startsWith('<!doctype') || head.startsWith('<html');
    isText = true;
  }
  if (isHtml) return { text: htmlToText(raw), kind: 'html' };
  if (isText) {
    let text = raw.replace(/\r\n?/g, '\n');
    if (text.length > WEBFETCH_TEXT_MAX_CHARS) text = text.slice(0, WEBFETCH_TEXT_MAX_CHARS) + `\n…[tronqué à ${WEBFETCH_TEXT_MAX_CHARS} car.]`;
    return { text, kind: 'text' };
  }
  throw new WebFetchError('unsupported_content_type', `type de contenu non textuel refusé : « ${mime.slice(0, 100)} »`);
}

/* ==================== API principale ==================== */

function clampInt(value, min, max, dflt) {
  if (value === undefined || value === null || value === '') return dflt;
  const n = Number(value);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// Course contre la deadline globale : si le transport ne respecte pas son timeout, l'opération
// échoue quand même à l'échéance (le transport réel détruit sa socket sur son propre timeout).
function raceDeadline(promise, ms, message) {
  let timer = null;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new WebFetchError('timeout', message)), Math.max(1, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, watchdog]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Récupère une URL https et renvoie son texte extrait.
 * Options (toutes injectables pour les tests hermétiques) :
 *   allowlist   string[]  domaines autorisés (défaut : env WEBFETCH_ALLOWLIST ; vide = tout refusé)
 *   maxBytes    number    plafond du corps (défaut 256 Ko, borné [1 Ko, 1 Mo])
 *   timeoutMs   number    deadline globale (défaut 15 s, borné [1 s, 60 s])
 *   lookup      fn        résolution DNS contrôlée (défaut safeLookup de netguard.js)
 *   transport   fn        1 requête HTTPS (défaut httpsGetOnce) — injecté dans les tests
 *   rateLimiter {acquire} rate-limit par domaine (défaut instance partagée, env WEBFETCH_RATE_LIMIT_MS)
 *   now         fn        horloge (défaut Date.now)
 * → { text, url, statusCode, contentType, truncated, redirects, bytesRead, kind }
 * Lève WebFetchError (code stable) sur tout refus.
 */
export async function fetchWebText(rawUrl, opts = {}) {
  const now = opts.now || (() => Date.now());
  const allowlist = opts.allowlist !== undefined ? opts.allowlist : defaultAllowlist();
  const maxBytes = clampInt(opts.maxBytes, WEBFETCH_MIN_MAX_BYTES, WEBFETCH_HARD_MAX_BYTES, WEBFETCH_DEFAULT_MAX_BYTES);
  const timeoutMs = clampInt(opts.timeoutMs, WEBFETCH_MIN_TIMEOUT_MS, WEBFETCH_MAX_TIMEOUT_MS, WEBFETCH_DEFAULT_TIMEOUT_MS);
  const lookup = opts.lookup || safeLookup;
  const transport = opts.transport || httpsGetOnce;
  const rateLimiter = opts.rateLimiter || sharedRateLimiter;

  const raw = String(rawUrl ?? '').trim();
  if (!raw) throw new WebFetchError('bad_url', 'url requis');
  if (raw.length > WEBFETCH_URL_MAX_LEN) throw new WebFetchError('bad_url', `url trop longue (${WEBFETCH_URL_MAX_LEN} car. max)`);

  let current = validateFetchUrl(raw, { allowlist });
  const deadline = now() + timeoutMs;
  const acquiredDomains = new Set(); // rate-limit : 1 acquisition par domaine et par opération
  const visited = new Set([current.href]);
  let redirects = 0;

  for (;;) {
    if (now() >= deadline) throw new WebFetchError('timeout', `timeout global ${timeoutMs} ms dépassé`);
    const domain = current.hostname.toLowerCase().replace(/\.+$/, '');
    if (!acquiredDomains.has(domain)) {
      const rl = rateLimiter.acquire(domain);
      if (!rl || rl.ok === false) {
        throw new WebFetchError('rate_limited', `rate-limit sur « ${shortHost(domain)} » : réessayer dans ${Math.max(1, (rl && rl.retryAfterMs) || 1000)} ms`);
      }
      acquiredDomains.add(domain);
    }
    // DNS contrôlé AVANT connexion + épinglage anti-rebinding sur les IPs validées
    const addresses = await resolveHostChecked(current.hostname, lookup, deadline, now);
    const remaining = deadline - now();
    if (remaining <= 0) throw new WebFetchError('timeout', `timeout global ${timeoutMs} ms dépassé`);
    const res = await raceDeadline(
      Promise.resolve().then(() =>
        transport({
          url: current,
          headers: {
            'User-Agent': WEBFETCH_USER_AGENT,
            Accept: 'text/html, text/plain, text/markdown, application/json;q=0.9, */*;q=0.1',
            'Accept-Language': 'fr, en;q=0.5',
          },
          timeoutMs: remaining,
          lookup: pinLookup(addresses),
          maxBytes,
        }),
      ),
      remaining,
      `timeout global ${timeoutMs} ms dépassé`,
    );

    // Redirections : max 3, re-validation COMPLÈTE à chaque saut (schéma, port, allowlist, IP)
    const location = res && res.headers ? res.headers.location : undefined;
    if (res && REDIRECT_STATUSES.has(res.statusCode) && location) {
      if (redirects >= WEBFETCH_MAX_REDIRECTS) {
        throw new WebFetchError('too_many_redirects', `plus de ${WEBFETCH_MAX_REDIRECTS} redirections — abandonné`);
      }
      let next;
      try {
        next = new URL(String(location), current);
      } catch {
        throw new WebFetchError('bad_redirect', 'en-tête Location invalide');
      }
      const validated = validateFetchUrl(next.href, { allowlist });
      if (visited.has(validated.href)) throw new WebFetchError('redirect_loop', 'boucle de redirections détectée');
      visited.add(validated.href);
      redirects += 1;
      current = validated;
      continue;
    }
    if (!res || res.statusCode < 200 || res.statusCode >= 300) {
      const code = res ? res.statusCode : 0;
      throw new WebFetchError('http_error', `HTTP ${code}${res && res.statusMessage ? ' ' + String(res.statusMessage).slice(0, 80) : ''}`.slice(0, 200));
    }
    const contentType = String((res.headers && res.headers['content-type']) || '').slice(0, 200);
    let body = res.body || Buffer.alloc(0);
    let truncated = Boolean(res.truncated);
    // Défense en profondeur : le plafond est ré-appliqué ICI (le transport réel détruit déjà la
    // socket au-delà — économie de bande passante) afin de garantir l'invariant quel que soit
    // le transport.
    if (body.length > maxBytes) {
      body = body.slice(0, maxBytes);
      truncated = true;
    }
    const { text, kind } = bodyToText(body, contentType);
    return {
      text,
      url: current.href,
      statusCode: res.statusCode,
      contentType: contentType || '(absent)',
      truncated,
      redirects,
      bytesRead: body.length,
      kind,
    };
  }
}
