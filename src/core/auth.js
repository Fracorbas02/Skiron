// src/core/auth.js — token (timingSafeEqual), cookie vcw_session signé HMAC, rate-limit login,
// rate-limit GLOBAL des échecs Bearer (H3 → 429 + Retry-After sur tout /api), middleware auth
// S9  — rate-limit en DOUBLE DIMENSION (IP + empreinte d'identifiant) : l'empreinte est le hash
//   SHA-256 hex du secret soumis (token de login / bearer présenté) — jamais loggué, jamais persisté.
// S9b — le relecteur a prouvé que S9 supprimait tout plafond dur : un attaquant variant son token
//   à chaque essai n'était JAMAIS bloqué (brute-force illimité du token maître). S9b restaure un
//   PLAFOND IP DUR indépendant des empreintes — 100 tentatives ÉCHOUÉES / 60 s / IP, login ET
//   Bearer → 429 inconditionnel — auquel s'ajoute le blocage par empreinte keyed PAR IP
//   (fp[ip][hash], 5/60 s login, 20/60 s Bearer). Les maps de rate-limit sont plafonnées
//   strictement (LRU 10 000 entrées max, prune des expirées à chaque insert).
//   Blocage login (429) si : échecs(ip) ≥ 100/60 s (plafond dur) OU une empreinte de CETTE IP
//   ≥ 5/60 s OU (compat historique §5.5) 5 tentatives IP sans aucune empreinte pour cette IP.
//   Blocage Bearer (429 + Retry-After, pré-routage httpd sur tout /api) si : échecs(ip) ≥ 100/60 s
//   OU empreinte de CETTE IP ≥ 20/60 s.
//   Dette technique documentée (hors scope S9/S9b) : le cookie vcw_session est un HMAC stateless —
//   il ne peut PAS être révoqué côté serveur (un logout ne l'invalide pas s'il a fuité).
import crypto from 'node:crypto';
import { clientIp, noteBearerFailure, bearerRetryAfter } from './httpd.js'; // M12 (IP client) + H3/S9b (échecs Bearer)

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
// S9 — empreinte d'identifiant : SHA-256 hex du secret soumis (jamais loggué)
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 5; // §5.5 — 5 tentatives / 60 s (empreinte + compat IP seule)
// S9 — plafonds Bearer identiques à ceux de httpd.js (H3), appliqués sur les deux dimensions
const BEARER_WINDOW_MS = 60_000;
const BEARER_MAX_FAILURES = 20;
// S9b — PLAFOND IP DUR (indépendant des empreintes) : 100 tentatives échouées / 60 s / IP
const IP_WINDOW_MS = 60_000;
const IP_MAX_FAILURES = 100;
// S9b — plafond strict (LRU) des maps de rate-limit : 10 000 entrées max par map
const MAP_CAP = 10_000;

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

  // S9b — helpers de plafonnement strict des maps (LRU MAP_CAP, prune des expirées à chaque
  // insert). `pruneWindowed` (déclaré plus bas, hissé) nettoie une map ip -> number[] ; ici on
  // ajoute l'éviction LRU (entrée la plus ancienne) quand le plafond est dépassé.
  function evictLru(map, cap) {
    while (map.size > cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest); // itération Map : supprimer la clé courante est sûr
    }
  }

  // S9b — prune des empreintes expirées d'une map ip -> Map<fp -> number[]>
  function pruneFpOuter(map, now, window) {
    for (const [ip, inner] of map) {
      for (const [fp, arr] of inner) {
        const f = arr.filter((t) => now - t < window);
        if (f.length) {
          if (f.length !== arr.length) inner.set(fp, f);
        } else inner.delete(fp);
      }
      if (!inner.size) map.delete(ip);
    }
  }

  // S9b — prune des fps expirées d'une map fp -> number[] (une IP)
  function pruneFpInner(perIp, now, window) {
    for (const [fp, arr] of perIp) {
      const f = arr.filter((t) => now - t < window);
      if (f.length) {
        if (f.length !== arr.length) perIp.set(fp, f);
      } else perIp.delete(fp);
    }
  }

  // S9b — rate-limit login, trois dimensions :
  //   - `hits` : tentatives au guichet par IP (comportement historique §5.5, conservé) ;
  //   - `loginIpFails` : tentatives ÉCHOUÉES par IP → PLAFOND IP DUR 100/60 s (S9b, anti brute-force) ;
  //   - `loginFpHits` : empreintes keyed PAR IP (ip -> Map<fp -> number[]>), plafond 5/60 s par fp.
  // `loginGateIp` : IP de la tentative en cours — server.js enchaîne rateLimitOk(ip) puis
  //   verifyToken(token) de façon synchrone dans le handler /api/login, ce qui corrèle l'échec
  //   à la bonne IP (Node est mono-thread : aucun entrelacement entre les deux appels).
  const hits = new Map(); // ip -> number[] (tentatives au guichet)
  const loginIpFails = new Map(); // ip -> number[] (échecs — plafond dur S9b 100/60 s)
  const loginFpHits = new Map(); // ip -> Map<fp -> number[]> (empreintes keyed par IP, 5/60 s)
  let loginGateIp = null;

  // S9b — enregistre un échec de login : TOUJOURS comptabilisé pour le plafond IP dur (même si
  // le token soumis est malformé), plus l'empreinte sha256hex du token keyed par IP quand c'est
  // une chaîne non vide. Ni le secret ni l'empreinte ne sont jamais loggués.
  function noteLoginFailure(ip, token) {
    const now = Date.now();
    const key = ip || '-';
    const fails = (loginIpFails.get(key) || []).filter((t) => now - t < IP_WINDOW_MS); // prune à l'insert
    fails.push(now);
    loginIpFails.delete(key);
    loginIpFails.set(key, fails); // LRU : la clé devient la plus récente
    if (loginIpFails.size > MAP_CAP) {
      pruneWindowed(loginIpFails, now, IP_WINDOW_MS); // prune global des expirées
      evictLru(loginIpFails, MAP_CAP); // puis éviction LRU si toujours au-dessus du plafond
    }
    if (typeof token !== 'string' || token.length === 0) return;
    const fp = sha256hex(token);
    let perIp = loginFpHits.get(key);
    if (perIp === undefined) perIp = new Map();
    // S9b — plafond strict : prune des expirées à chaque insert + éviction LRU AVANT d'insérer
    // la clé courante (sinon une inner map encore vide serait prunée) ; la clé courante est
    // ensuite (re)insérée comme la plus récente
    if (!loginFpHits.has(key) && loginFpHits.size >= MAP_CAP) {
      pruneFpOuter(loginFpHits, now, LOGIN_WINDOW_MS);
      evictLru(loginFpHits, MAP_CAP - 1); // laisser la place à la clé courante
    }
    loginFpHits.delete(key);
    loginFpHits.set(key, perIp); // LRU
    const arr = (perIp.get(fp) || []).filter((t) => now - t < LOGIN_WINDOW_MS); // prune à l'insert
    arr.push(now);
    perIp.delete(fp);
    perIp.set(fp, arr); // LRU
    if (perIp.size > MAP_CAP) {
      pruneFpInner(perIp, now, LOGIN_WINDOW_MS);
      evictLru(perIp, MAP_CAP);
    }
  }

  // verifyToken exposé : check en temps constant + enregistrement S9b de l'échec (plafond IP
  // dur + empreinte keyed par IP) quand le token est refusé
  function verifyToken(t) {
    const ok = checkToken(t);
    if (!ok) noteLoginFailure(loginGateIp, t);
    loginGateIp = null;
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

  // Rate-limit login (fenêtre glissante 60 s) — S9b : PLAFOND IP DUR + empreintes keyed par IP.
  //   - `hits` (tentatives au guichet, dimension IP historique §5.5) est toujours suivi ;
  //   - `loginIpFails` (échecs par IP, alimenté par verifyToken) → PLAFOND IP DUR 100/60 s :
  //     429 inconditionnel, quel que soit le nombre d'empreintes différentes (S9b) ;
  //   - `loginFpHits` (empreintes keyed par IP fp[ip][hash]) : si UNE empreinte de CETTE IP
  //     atteint 5/60 s → 429.
  // La tentative est refusée (false → 429) si l'une de ces conditions est vraie :
  //   échecs(ip) ≥ 100/60 s  OU  une empreinte de cette IP ≥ 5/60 s  OU  (compat historique :
  //   5 tentatives IP sans aucune empreinte enregistrée pour cette IP → blocage IP seul).
  function rateLimitOk(ip) {
    const now = Date.now();
    const key = ip || '-';
    loginGateIp = key; // corrélation synchrone avec l'appel verifyToken qui suit (server.js)
    const arr = (hits.get(key) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
    const ipAttemptsOver = arr.length >= LOGIN_MAX_ATTEMPTS;
    // S9b — plafond IP dur sur les ÉCHECS (indépendant des empreintes)
    const fails = (loginIpFails.get(key) || []).filter((t) => now - t < IP_WINDOW_MS);
    const ipFailsOver = fails.length >= IP_MAX_FAILURES;
    // dimension empreinte keyed par IP
    let fpSeen = false;
    let fpOver = false;
    const perIp = loginFpHits.get(key);
    if (perIp !== undefined) {
      for (const farr of perIp.values()) {
        let n = 0;
        for (const t of farr) if (now - t < LOGIN_WINDOW_MS) n++;
        if (n > 0) fpSeen = true;
        if (n >= LOGIN_MAX_ATTEMPTS) {
          fpOver = true;
          break;
        }
      }
    }
    const blocked = ipFailsOver || fpOver || (ipAttemptsOver && !fpSeen);
    if (blocked) {
      hits.set(key, arr);
      return false;
    }
    arr.push(now);
    hits.delete(key);
    hits.set(key, arr); // LRU
    if (hits.size > MAP_CAP) {
      pruneWindowed(hits, now, LOGIN_WINDOW_MS);
      evictLru(hits, MAP_CAP);
    }
    return true;
  }

  // S9b — échecs Bearer : empreintes keyed PAR IP (fp[ip][hash]) + PLAFOND IP DUR.
  // httpd.js garde son bucket IP (noteBearerFailure → bearerRetryAfter → 429 + Retry-After en
  // pré-routage sur tout /api), mais on ne le remplit QUE quand le blocage est justifié :
  //   - plafond IP DUR : 100 échecs Bearer / 60 s pour cette IP → 429, quel que soit le nombre
  //     d'empreintes différentes (S9b, anti brute-force du token maître) ;
  //   - OU empreinte de CETTE IP : 20 échecs / 60 s sur le MÊME bearer (hash) → 429.
  // 20 bearers variés depuis une IP (< 100) ne déclenchent donc PAS le 429 global.
  const bearerIpHits = new Map(); // ip -> number[] (échecs — plafond dur 100/60 s)
  const bearerFpHits = new Map(); // ip -> Map<fp -> number[]> (20/60 s par empreinte, keyed par IP)
  function noteBearerFailureScoped(ip, bearer) {
    const now = Date.now();
    const key = ip || '-';
    const fp = sha256hex(bearer);
    // dimension IP (plafond dur 100/60 s)
    const iarr = (bearerIpHits.get(key) || []).filter((t) => now - t < BEARER_WINDOW_MS); // prune à l'insert
    iarr.push(now);
    bearerIpHits.delete(key);
    bearerIpHits.set(key, iarr); // LRU
    if (bearerIpHits.size > MAP_CAP) {
      pruneWindowed(bearerIpHits, now, BEARER_WINDOW_MS);
      evictLru(bearerIpHits, MAP_CAP);
    }
    // dimension empreinte keyed par IP (20/60 s)
    let perIp = bearerFpHits.get(key);
    if (perIp === undefined) perIp = new Map();
    // S9b — plafond strict : prune des expirées à chaque insert + éviction LRU AVANT
    // d'insérer la clé courante, qui est ensuite (re)insérée comme la plus récente
    if (!bearerFpHits.has(key) && bearerFpHits.size >= MAP_CAP) {
      pruneFpOuter(bearerFpHits, now, BEARER_WINDOW_MS);
      evictLru(bearerFpHits, MAP_CAP - 1);
    }
    bearerFpHits.delete(key);
    bearerFpHits.set(key, perIp); // LRU
    const farr = (perIp.get(fp) || []).filter((t) => now - t < BEARER_WINDOW_MS); // prune à l'insert
    farr.push(now);
    perIp.delete(fp);
    perIp.set(fp, farr); // LRU
    if (perIp.size > MAP_CAP) {
      pruneFpInner(perIp, now, BEARER_WINDOW_MS);
      evictLru(perIp, MAP_CAP);
    }
    // S9b — blocage si le PLAFOND IP DUR (100/60 s) est atteint (même avec des empreintes
    // toutes différentes) OU si l'empreinte de CETTE IP atteint 20/60 s : on remplit alors
    // le bucket IP de httpd.js pour que son 429 pré-routage (avec Retry-After) s'applique
    if (iarr.length >= IP_MAX_FAILURES || farr.length >= BEARER_MAX_FAILURES) {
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
      // H3 + S9b — échec Bearer comptabilisé sur les deux dimensions keyed par IP : plafond IP
      // dur 100/60 s (S9b) OU empreinte de cette IP 20/60 s → httpd répond 429 + Retry-After
      // sur TOUTES les routes /api avant routage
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
