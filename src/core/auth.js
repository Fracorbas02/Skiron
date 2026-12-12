// src/core/auth.js — token (timingSafeEqual), cookie vcw_session signé HMAC, rate-limit login (5/60 s),
// rate-limit GLOBAL des échecs Bearer (H3, 20/60 s → 429 + Retry-After sur tout /api), middleware auth
// S9 — rate-limit en DOUBLE DIMENSION (IP + empreinte d'identifiant) : l'empreinte est le hash
//   SHA-256 hex du secret soumis (token de login / bearer présenté) — jamais loggué, jamais persisté.
//   Le blocage n'intervient que si LES DEUX dimensions dépassent le plafond (5/60 s login,
//   20/60 s Bearer) : derrière un proxy partagé, 5 mauvais logins avec des tokens variés ne
//   bloquent plus le login de l'admin, et 20 échecs Bearer variés ne bloquent plus toute l'API.
//   Dette technique documentée (hors scope S9) : le cookie vcw_session est un HMAC stateless —
//   il ne peut PAS être révoqué côté serveur (un logout ne l'invalide pas s'il a fuité).
import crypto from 'node:crypto';
import { clientIp, noteBearerFailure, bearerRetryAfter } from './httpd.js'; // M12 (IP client) + H3/S9 (échecs Bearer)

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
// S9 — empreinte d'identifiant : SHA-256 hex du secret soumis (jamais loggué)
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 5; // §5.5 — 5 tentatives / 60 s
// S9 — plafonds Bearer identiques à ceux de httpd.js (H3), appliqués sur les deux dimensions
const BEARER_WINDOW_MS = 60_000;
const BEARER_MAX_FAILURES = 20;

export function createAuth(config, logger) {
  // Hash du token : comparaison en temps constant sur buffers de même longueur (32 octets)
  const tokenHash = sha256(config.token);
  // Clé HMAC du cookie = SHA256(token) → invalide les cookies si le token change
  const sessionKey = sha256(config.token);

  // comparaison en temps constant, SANS effet de bord (interne)
  function checkToken(t) {
    if (typeof t !== 'string' || t.length === 0) return false;
    const h = sha256(t);
    return h.length === tokenHash.length && crypto.timingSafeEqual(h, tokenHash);
  }

  // S9 — empreintes des tokens soumis au login : fp -> timestamps des ÉCHECS dans la fenêtre
  // (fp = sha256hex(token), jamais loggué). Alimentée par verifyToken : server.js appelle
  // rateLimitOk(ip) puis verifyToken(body.token) sur POST /api/login.
  const loginFpHits = new Map(); // fp -> number[]
  function noteLoginFp(token) {
    if (typeof token !== 'string' || token.length === 0) return;
    const now = Date.now();
    const fp = sha256hex(token);
    const arr = (loginFpHits.get(fp) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
    arr.push(now);
    loginFpHits.set(fp, arr);
    if (loginFpHits.size > 1000) pruneWindowed(loginFpHits, now, LOGIN_WINDOW_MS);
  }

  // verifyToken exposé : check en temps constant + enregistrement S9 de l'empreinte à l'échec
  function verifyToken(t) {
    const ok = checkToken(t);
    if (!ok) noteLoginFp(t);
    return ok;
  }

  // Cookie = base64url(payload).base64url(hmac), payload = {"iat":...,"exp":...}
  function signPayload(payload) {
    const p = b64u(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', sessionKey).update(p).digest();
    return `${p}.${b64u(sig)}`;
  }

  function verifySessionCookie(value) {
    if (typeof value !== 'string') return null;
    const i = value.lastIndexOf('.');
    if (i <= 0) return null;
    const p = value.slice(0, i);
    const sig = value.slice(i + 1);
    const expected = b64u(crypto.createHmac('sha256', sessionKey).update(p).digest());
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function parseCookies(req) {
    const header = req.headers.cookie || '';
    const out = {};
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        try {
          out[k] = decodeURIComponent(v);
        } catch {
          out[k] = v;
        }
      }
    }
    return out;
  }

  function isHttps(req) {
    if (req.socket && req.socket.encrypted) return true;
    if (config.trustProxy) {
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      return proto === 'https';
    }
    return false;
  }

  function sessionCookieHeader(req) {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iat: now, exp: now + config.sessionTtlSec };
    let c = `vcw_session=${signPayload(payload)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.sessionTtlSec}`;
    if (isHttps(req)) c += '; Secure';
    return c;
  }

  function expireCookieHeader(req) {
    let c = 'vcw_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';
    if (isHttps(req)) c += '; Secure';
    return c;
  }

  function pruneWindowed(map, now, window) {
    for (const [k, v] of map) {
      const f = v.filter((t) => now - t < window);
      if (f.length) map.set(k, f);
      else map.delete(k);
    }
  }

  // Rate-limit login (fenêtre glissante 60 s) — DOUBLE DIMENSION S9 : IP + empreinte.
  //   - dimension IP : `hits` (conservée ; c'est elle que le handler de server.js consulte → 429) ;
  //   - dimension empreinte : `loginFpHits` (hash du token soumis, alimentée par verifyToken).
  // La tentative est refusée (false → 429) SEULEMENT si LES DEUX dimensions atteignent le
  // plafond de 5/60 s : 5 mauvais logins avec des tokens variés depuis une IP partagée
  // (proxy) ne bloquent plus le login de l'admin, et inversement une empreinte seule épuisée
  // ne bloque que si l'IP l'est aussi. Compat : si aucune empreinte n'a encore été enregistrée
  // sur cette instance, on retombe sur la dimension IP seule (comportement historique).
  const hits = new Map(); // ip -> number[]
  function rateLimitOk(ip) {
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
    const ipOver = arr.length >= LOGIN_MAX_ATTEMPTS;
    let fpSeen = false;
    let fpOver = false;
    for (const farr of loginFpHits.values()) {
      const n = farr.filter((t) => now - t < LOGIN_WINDOW_MS).length;
      if (n > 0) fpSeen = true;
      if (n >= LOGIN_MAX_ATTEMPTS) {
        fpOver = true;
        break;
      }
    }
    const blocked = ipOver && (fpSeen ? fpOver : true);
    if (blocked) {
      hits.set(ip, arr);
      return false;
    }
    arr.push(now);
    hits.set(ip, arr);
    if (hits.size > 1000) pruneWindowed(hits, now, LOGIN_WINDOW_MS);
    return true;
  }

  // S9 — échecs Bearer en double dimension : IP + empreinte du bearer présenté (sha256hex,
  // jamais loggué). httpd.js garde son bucket IP (noteBearerFailure → bearerRetryAfter →
  // 429 + Retry-After en pré-routage sur tout /api), mais on ne le remplit QUE quand les
  // DEUX dimensions dépassent 20/60 s : 20 bearers variés depuis une IP partagée ne bloquent
  // plus toute l'API, tandis que 20 échecs sur le MÊME bearer (IP + empreinte épuisées)
  // bloquent bien l'IP (429 + Retry-After).
  const bearerIpHits = new Map(); // ip -> number[]
  const bearerFpHits = new Map(); // ip -> Map<fp -> number[]>
  function noteBearerFailureScoped(ip, bearer) {
    const now = Date.now();
    const key = ip || '-';
    const fp = sha256hex(bearer);
    const iarr = (bearerIpHits.get(key) || []).filter((t) => now - t < BEARER_WINDOW_MS);
    iarr.push(now);
    bearerIpHits.set(key, iarr);
    let perIp = bearerFpHits.get(key);
    if (!perIp) {
      perIp = new Map();
      bearerFpHits.set(key, perIp);
    }
    const farr = (perIp.get(fp) || []).filter((t) => now - t < BEARER_WINDOW_MS);
    farr.push(now);
    perIp.set(fp, farr);
    if (bearerIpHits.size > 1000) pruneWindowed(bearerIpHits, now, BEARER_WINDOW_MS);
    if (bearerFpHits.size > 1000) {
      for (const [k, inner] of bearerFpHits) {
        const kept = new Map();
        for (const [f, v] of inner) {
          const f2 = v.filter((t) => now - t < BEARER_WINDOW_MS);
          if (f2.length) kept.set(f, f2);
        }
        if (kept.size) bearerFpHits.set(k, kept);
        else bearerFpHits.delete(k);
      }
    }
    // blocage combiné (IP ET empreinte au-delà du plafond) → on remplit le bucket IP de
    // httpd.js pour que son 429 pré-routage (avec Retry-After) se déclenche sur tout /api
    if (iarr.length >= BEARER_MAX_FAILURES && farr.length >= BEARER_MAX_FAILURES) {
      let n = 0;
      while (bearerRetryAfter(key) === 0 && n < BEARER_MAX_FAILURES) {
        noteBearerFailure(key);
        n++;
      }
    }
  }

  // Auth : cookie vcw_session valide OU header Authorization: Bearer <token>
  function authenticate(req) {
    const cookies = parseCookies(req);
    if (cookies.vcw_session && verifySessionCookie(cookies.vcw_session)) return { via: 'cookie' };
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    if (m) {
      const presented = m[1].trim();
      if (checkToken(presented)) return { via: 'bearer' };
      // H3 + S9 — échec Bearer comptabilisé sur les DEUX dimensions (IP du client + empreinte
      // du bearer présenté, hash SHA-256) : au-delà de 20 échecs / 60 s sur les deux, httpd
      // répond 429 + Retry-After sur TOUTES les routes /api avant routage
      noteBearerFailureScoped(clientIp(req, config.trustProxy), presented);
    }
    return null;
  }

  return {
    verifyToken,
    verifySessionCookie,
    signPayload,
    sessionCookieHeader,
    expireCookieHeader,
    rateLimitOk,
    authenticate,
    parseCookies,
  };
}
