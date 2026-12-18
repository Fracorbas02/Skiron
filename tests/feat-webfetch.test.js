// tests/feat-webfetch.test.js — bloc B4 de CONTRACT-FEATURES.md : outil MCP « vcw_web_fetch »
// (récupération web défensive en lecture seule, CWE-918).
//
// Trois parties :
//  1. Unitaires purs : parseAllowlist / hostAllowed / validateFetchUrl / htmlToText /
//     decodeEntities / createRateLimiter (aucune I/O).
//  2. Intégration HERMETIQUE de fetchWebText (src/core/webfetch.js) : un VRAI serveur HTTP
//     local sur 127.0.0.1 (port aléatoire 17000–17499 + retry, contrat §49.1) simule les
//     cibles ; le transport HTTPS est remplacé par un double qui parle HTTP plain à ce
//     serveur local et le lookup DNS est injecté (domaines factices → IP publique de test).
//     AUCUN appel réseau sortant. Couvre : extraction HTML, charsets, sniffing, redirections
//     (re-validation à chaque saut), plafond de corps, timeout, rate-limit, épinglage DNS,
//     User-Agent fixe et absence d'identifiants.
//  3. Intégration du VRAI pont MCP (src/mcp-tools-server.js spawné en fils, style
//     tests/fix-p2mcp.test.js) : tools/list expose vcw_web_fetch ; tools/call renvoie des
//     refus hermétiques (schéma, allowlist, IP littérale, DNS localhost bloqué par
//     safeLookup AVANT connexion, rate-limit câblé) — tous décidés AVANT toute connexion,
//     donc sans réseau. Le chemin « succès » complet est couvert en partie 2 (transport
//     injecté) : en production le transport réel est httpsGetOnce (https + safeLookup).
//
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/feat-webfetch.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fetchWebText,
  validateFetchUrl,
  parseAllowlist,
  hostAllowed,
  htmlToText,
  decodeEntities,
  createRateLimiter,
  WebFetchError,
  WEBFETCH_USER_AGENT,
  WEBFETCH_DEFAULT_MAX_BYTES,
  WEBFETCH_HARD_MAX_BYTES,
  WEBFETCH_MIN_MAX_BYTES,
  WEBFETCH_MAX_REDIRECTS,
} from '../src/core/webfetch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PONT = path.join(ROOT, 'src', 'mcp-tools-server.js');
const PUBLIC_TEST_IP = '93.184.216.34'; // IP publique (example.com) — jamais joignable ici : lookup injecté

/* ==================== Partie 1 — unitaires purs ==================== */

test('B4 unit — parseAllowlist : normalisation, dédup, entrées invalides ignorées (fail-closed)', () => {
  assert.deepEqual(parseAllowlist(''), []);
  assert.deepEqual(parseAllowlist(null), []);
  assert.deepEqual(parseAllowlist(undefined), []);
  assert.deepEqual(parseAllowlist(' Example.COM , .foo.org ,example.com'), ['example.com', 'foo.org']);
  // entrées avec schéma / port / chemin / espaces → ignorées (n'autorisent rien)
  assert.deepEqual(parseAllowlist('https://evil.com/,example.com:443,x y.com,ok.com'), ['ok.com']);
  // dédup insensible à la casse
  assert.deepEqual(parseAllowlist('a.com,A.COM,a.com'), ['a.com']);
  // une IP littérale est une entrée syntaxiquement valide (mais validateFetchUrl la bloquera
  // via isBlockedIp si elle est interne)
  assert.deepEqual(parseAllowlist('127.0.0.1'), ['127.0.0.1']);
});

test('B4 unit — hostAllowed : domaine exact ou sous-domaine, jamais de suffixe trompeur', () => {
  const list = ['example.com'];
  assert.equal(hostAllowed('example.com', list), true);
  assert.equal(hostAllowed('a.example.com', list), true);
  assert.equal(hostAllowed('a.b.example.com', list), true);
  assert.equal(hostAllowed('EXAMPLE.com.', list), true); // casse + point final
  assert.equal(hostAllowed('notexample.com', list), false);
  assert.equal(hostAllowed('example.com.evil.fr', list), false);
  assert.equal(hostAllowed('evil-example.com', list), false);
  assert.equal(hostAllowed('example.com', []), false);
  assert.equal(hostAllowed('', list), false);
});

test('B4 unit — validateFetchUrl : https strict, port 443, pas d’identifiants, allowlist fail-closed', () => {
  const al = ['example.com'];
  // cas nominaux
  assert.equal(validateFetchUrl('https://example.com/', { allowlist: al }).href, 'https://example.com/');
  assert.equal(validateFetchUrl('https://sub.example.com:443/x?q=1', { allowlist: al }).href, 'https://sub.example.com/x?q=1'); // :443 normalisé par l'URL
  // schéma : tout sauf https refusé
  for (const bad of ['http://example.com/', 'file:///etc/passwd', 'data:text/html,x', 'ftp://example.com/', 'javascript:alert(1)']) {
    assert.throws(() => validateFetchUrl(bad, { allowlist: al }), (e) => e instanceof WebFetchError && e.code === 'scheme_refused', bad);
  }
  // port : seul 443 (explicite ou implicite)
  assert.throws(() => validateFetchUrl('https://example.com:8443/', { allowlist: al }), (e) => e.code === 'port_refused');
  assert.throws(() => validateFetchUrl('https://example.com:444/', { allowlist: al }), (e) => e.code === 'port_refused');
  // identifiants dans l'URL : jamais
  assert.throws(() => validateFetchUrl('https://user:pass@example.com/', { allowlist: al }), (e) => e.code === 'credentials_refused');
  assert.throws(() => validateFetchUrl('https://user@example.com/', { allowlist: al }), (e) => e.code === 'credentials_refused');
  // IP littérales internes : bloquées AVANT tout DNS (Node ne passe pas les littéraux par le lookup)
  for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '0.0.0.0']) {
    assert.throws(() => validateFetchUrl(`https://${ip}/`, { allowlist: [ip] }), (e) => e.code === 'ssrf_blocked', ip);
  }
  assert.throws(() => validateFetchUrl('https://[::1]/', { allowlist: ['::1'] }), (e) => e.code === 'ssrf_blocked');
  // IP publique littérale : acceptable SI explicitement allowlistée
  assert.equal(validateFetchUrl(`https://${PUBLIC_TEST_IP}/`, { allowlist: [PUBLIC_TEST_IP] }).hostname, PUBLIC_TEST_IP);
  // allowlist fail-closed
  assert.throws(() => validateFetchUrl('https://example.com/', { allowlist: [] }), (e) => e.code === 'allowlist_empty');
  assert.throws(() => validateFetchUrl('https://example.com/', {}), (e) => e.code === 'allowlist_empty');
  assert.throws(() => validateFetchUrl('https://other.com/', { allowlist: al }), (e) => e.code === 'allowlist_refused');
  assert.throws(() => validateFetchUrl('https://example.com.evil.fr/', { allowlist: al }), (e) => e.code === 'allowlist_refused');
  // URL invalide
  assert.throws(() => validateFetchUrl('not a url', { allowlist: al }), (e) => e.code === 'bad_url');
});

test('B4 unit — htmlToText : blocs non textuels retirés, entités décodées APRÈS le strip', () => {
  const html =
    '<html><head><title>Titre &amp; co</title><style>.x{color:red}</style></head>' +
    '<body><h1>Bonjour</h1><script>tracker()</script><noscript>nojs</noscript>' +
    '<p>Para <b>une</b><br>ligne 2</p><ul><li>un</li><li>deux &lt;3</li></ul>' +
    '<!-- commentaire --><p>fin&nbsp;!</p></body></html>';
  const text = htmlToText(html);
  assert.match(text, /Titre & co/);
  assert.match(text, /Bonjour/);
  assert.match(text, /Para une\nligne 2/);
  assert.match(text, /- un/);
  assert.match(text, /- deux <3/);
  assert.match(text, /fin !/);
  assert.ok(!text.includes('tracker'), 'contenu <script> retiré');
  assert.ok(!text.includes('color:red'), 'contenu <style> retiré');
  assert.ok(!text.includes('nojs'), 'contenu <noscript> retiré');
  assert.ok(!text.includes('commentaire'), 'commentaire retiré');
  assert.ok(!text.includes('<b>'), 'balises retirées');
  // entités décodées APRÈS le strip : « &lt;script&gt; » reste du TEXTE, jamais une balise
  const injected = htmlToText('&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.ok(injected.includes('<script>alert(1)</script>'), 'entité décodée en texte, pas en balise : ' + injected);
  // plafond de caractères
  const capped = htmlToText('<p>' + 'x'.repeat(500) + '</p>', 100);
  assert.ok(capped.length <= 100 + 40, 'plafonné : ' + capped.length);
  assert.match(capped, /tronqué/);
});

test('B4 unit — decodeEntities : nommées, numériques dec/hex, invalides laissées telles quelles', () => {
  assert.equal(decodeEntities('&amp;&lt;&gt;&quot;&apos;&nbsp;'), '&<>"\' ');
  assert.equal(decodeEntities('&#233;&#xE9;&#x1F600;'), 'éé😀');
  assert.equal(decodeEntities('&inconnu;'), '&inconnu;');
  assert.equal(decodeEntities('&#xD800;'), '&#xD800;'); // surrogate → inchangé
  assert.equal(decodeEntities('&#99999999;'), '&#99999999;'); // hors Unicode → inchangé
  assert.equal(decodeEntities('&amp'), '&amp'); // sans point-virgule → inchangé
});

test('B4 unit — htmlToText : cas limites (« < » seul conservé, bloc/commentaire orphelin → reste ignoré)', () => {
  assert.equal(htmlToText('a < b et <3'), 'a < b et <3');
  assert.equal(htmlToText('<script>evil()'), ''); // bloc non terminé → reste ignoré (jamais de JS comme texte)
  assert.equal(htmlToText('avant <!-- jamais fini'), 'avant'); // commentaire non terminé → reste ignoré
  assert.equal(htmlToText('<p>ok</p><script>x'), 'ok'); // texte avant le bloc orphelin conservé
});

test('B4 unit — htmlToText anti-ReDoS : entrées pathologiques ~1 Mo traitées en temps linéaire', () => {
  // Le corps peut atteindre 1 Mo (domaine allowlisté potentiellement compromis) : l'extraction
  // est une passe unique indexOf/charCodeAt — aucun backtracking regex sur l'entrée.
  const t0 = Date.now();
  const r1 = htmlToText('<'.repeat(1024 * 1024)); // 1 Mo de « < » sans « > »
  const r2 = htmlToText('<br'.repeat(350000)); // spam de balises sans « > »
  const r3 = htmlToText('<!--x'.repeat(200000)); // commentaires non terminés
  const r4 = htmlToText('<script>'.repeat(100000)); // blocs non terminés
  const r5 = htmlToText('<div' + 'x'.repeat(1024 * 1024)); // pseudo-balise géante
  const dt = Date.now() - t0;
  assert.ok(dt < 10000, `extraction pathologique trop lente : ${dt} ms`);
  for (const r of [r1, r2, r3, r4, r5]) assert.equal(typeof r, 'string');
  assert.ok(r1.length <= 100000 + 64, 'sortie plafonnée');
});

test('B4 unit — createRateLimiter : intervalle par domaine, horloge injectée, reset', () => {
  let now = 10_000;
  const rl = createRateLimiter({ minIntervalMs: 1000, now: () => now });
  assert.deepEqual(rl.acquire('a.com'), { ok: true, retryAfterMs: 0 });
  const second = rl.acquire('a.com');
  assert.equal(second.ok, false);
  assert.ok(second.retryAfterMs > 0 && second.retryAfterMs <= 1000);
  assert.deepEqual(rl.acquire('b.com'), { ok: true, retryAfterMs: 0 }); // autre domaine : indépendant
  now += 999;
  assert.equal(rl.acquire('a.com').ok, false);
  now += 1;
  assert.deepEqual(rl.acquire('a.com'), { ok: true, retryAfterMs: 0 });
  rl.reset();
  assert.deepEqual(rl.acquire('a.com'), { ok: true, retryAfterMs: 0 });
  // intervalle 0 = désactivé ; fonction relue à chaque appel
  const off = createRateLimiter({ minIntervalMs: 0, now: () => now });
  assert.equal(off.acquire('a.com').ok, true);
  assert.equal(off.acquire('a.com').ok, true);
  let ms = 5000;
  const live = createRateLimiter({ minIntervalMs: () => ms, now: () => now });
  assert.equal(live.acquire('a.com').ok, true);
  assert.equal(live.acquire('a.com').ok, false);
  ms = 0;
  assert.equal(live.acquire('a.com').ok, true);
});

/* ============ Partie 2 — intégration hermétique de fetchWebText ============
 * Vrai serveur HTTP local 127.0.0.1 (port aléatoire 17000–17499 + retry) + transport double
 * (HTTP plain vers ce serveur) + lookup DNS injecté. Aucun réseau sortant. */

const HTML_PAGE =
  '<!DOCTYPE html><html><head><title>Page test &amp; co</title><style>.a{color:red}</style></head>' +
  '<body><h1>Bonjour</h1><script>tracker()</script><p>Para <b>une</b><br>ligne 2</p>' +
  '<ul><li>un</li><li>deux</li></ul><p>fin&nbsp;!</p></body></html>';

function targetHandler(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  if (p === '/page') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
  } else if (p === '/plain') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ligne1\nligne2\n');
  } else if (p === '/latin') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=iso-8859-1' });
    res.end(Buffer.from('café crème', 'latin1'));
  } else if (p === '/json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  } else if (p === '/image') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  } else if (p === '/noct-html') {
    res.writeHead(200, {}); // pas de Content-Type → sniffing
    res.end('<!DOCTYPE html><html><body><p>sniffé</p></body></html>');
  } else if (p === '/noct-text') {
    res.writeHead(200, {});
    res.end('juste du texte');
  } else if (p === '/redir-relative') {
    res.writeHead(302, { Location: '/page' });
    res.end();
  } else if (p === '/redir-other') {
    res.writeHead(302, { Location: 'https://other.test/page' });
    res.end();
  } else if (p === '/redir-http') {
    res.writeHead(302, { Location: 'http://fake.test/page' });
    res.end();
  } else if (p === '/redir-port') {
    res.writeHead(302, { Location: 'https://fake.test:8443/page' });
    res.end();
  } else if (p === '/redir-ip') {
    res.writeHead(302, { Location: 'https://127.0.0.1/page' });
    res.end();
  } else if (p === '/redir-cred') {
    res.writeHead(302, { Location: 'https://user:pass@fake.test/page' });
    res.end();
  } else if (p === '/loop-a') {
    res.writeHead(302, { Location: '/loop-b' });
    res.end();
  } else if (p === '/loop-b') {
    res.writeHead(302, { Location: '/loop-a' });
    res.end();
  } else if (p.startsWith('/chain/')) {
    const n = Number(p.slice('/chain/'.length));
    if (Number.isFinite(n) && n < 5) {
      res.writeHead(302, { Location: `/chain/${n + 1}` });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('fin de chaîne');
    }
  } else if (p === '/big') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('x'.repeat(300 * 1024));
  } else if (p === '/slow') {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('trop tard');
    }, 5000);
  } else if (p === '/status404') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  } else if (p === '/status500') {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('boom');
  } else if (p === '/echo-headers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.headers));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('no route');
  }
}

// Port aléatoire 17000–17499 + retry (contrat §49.1) — serveur frais par tentative.
async function listenRetry() {
  let lastErr = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    const server = http.createServer(targetHandler);
    const sockets = new Set();
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    try {
      await new Promise((resolve, reject) => {
        const onErr = (e) => { server.removeListener('listening', onOk); reject(e); };
        const onOk = () => { server.removeListener('error', onErr); resolve(); };
        server.once('error', onErr);
        server.once('listening', onOk);
        server.listen(port, '127.0.0.1');
      });
      return {
        port,
        close: () =>
          new Promise((resolve) => {
            for (const s of sockets) s.destroy();
            server.close(() => resolve());
            setTimeout(resolve, 2000).unref();
          }),
      };
    } catch (e) {
      lastErr = e;
      try { server.close(); } catch { /* ignore */ }
      for (const s of sockets) s.destroy();
      if (e && e.code !== 'EADDRINUSE') throw e;
    }
  }
  throw lastErr || new Error('aucun port libre dans 17000–17499');
}

// Double du transport HTTPS : parle HTTP plain au serveur local 127.0.0.1. Ignore maxBytes
// (fetchWebText ré-applique le plafond lui-même — défense en profondeur) et enregistre les appels.
function makeTransport(port, calls) {
  return ({ url, headers, timeoutMs, lookup }) =>
    new Promise((resolve, reject) => {
      calls.push({ href: url.href, headers: { ...headers }, pinnedLookup: lookup });
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: (url.pathname || '/') + (url.search || ''),
          method: 'GET',
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              statusCode: res.statusCode || 0,
              statusMessage: res.statusMessage || '',
              headers: res.headers || {},
              body: Buffer.concat(chunks),
              truncated: false,
            }),
          );
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout du double')));
      req.on('error', reject);
      req.end();
    });
}

// Lookup DNS injecté : hostname → IP (défaut : IP publique de test). Jamais de vrai DNS.
function makeLookup(map, counter) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (counter) counter.n += 1;
    const all = Boolean(options && options.all);
    const entry = Object.prototype.hasOwnProperty.call(map, hostname) ? map[hostname] : PUBLIC_TEST_IP;
    const list = (Array.isArray(entry) ? entry : [entry]).map((address) => ({
      address,
      family: String(address).includes(':') ? 6 : 4,
    }));
    if (all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  };
}

async function expectCode(promise, code) {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof WebFetchError, 'WebFetchError attendu, reçu : ' + e);
    assert.equal(e.code, code, 'code attendu ' + code + ', reçu ' + e.code + ' (' + e.message + ')');
    return e;
  }
  assert.fail('rejet attendu avec le code ' + code);
}

test('B4 int — serveur local + transport double + lookup injecté (hermétique)', async (t) => {
  const target = await listenRetry();
  t.after(() => target.close());
  const calls = [];
  const transport = makeTransport(target.port, calls);
  const lookup = makeLookup({});
  const base = { allowlist: ['fake.test', 'other.test'], transport, lookup, rateLimiter: createRateLimiter({ minIntervalMs: 0 }) };

  await t.test('page HTML → texte extrait, User-Agent fixe, aucun identifiant envoyé', async () => {
    calls.length = 0;
    const r = await fetchWebText('https://fake.test/page', base);
    assert.equal(r.statusCode, 200);
    assert.equal(r.kind, 'html');
    assert.equal(r.redirects, 0);
    assert.equal(r.truncated, false);
    assert.match(r.text, /Page test & co/);
    assert.match(r.text, /Bonjour/);
    assert.match(r.text, /- un/);
    assert.ok(!r.text.includes('tracker'), 'script retiré');
    assert.ok(!r.text.includes('color:red'), 'style retiré');
    // en-têtes réellement envoyés par le transport :
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['User-Agent'], WEBFETCH_USER_AGENT, 'User-Agent fixe imposé');
    const lower = Object.keys(calls[0].headers).map((k) => k.toLowerCase());
    assert.ok(!lower.includes('authorization'), 'jamais d’Authorization');
    assert.ok(!lower.includes('cookie'), 'jamais de Cookie');
    assert.equal(calls[0].href, 'https://fake.test/page');
  });

  await t.test('text/plain brut, charset iso-8859-1, JSON tel quel', async () => {
    const plain = await fetchWebText('https://fake.test/plain', base);
    assert.equal(plain.kind, 'text');
    assert.equal(plain.text, 'ligne1\nligne2\n');
    const latin = await fetchWebText('https://fake.test/latin', base);
    assert.match(latin.text, /café crème/);
    const json = await fetchWebText('https://fake.test/json', base);
    assert.equal(json.text, '{"ok":true}');
  });

  await t.test('type binaire refusé (unsupported_content_type)', async () => {
    await expectCode(fetchWebText('https://fake.test/image', base), 'unsupported_content_type');
  });

  await t.test('sniffing sans Content-Type : HTML détecté, texte brut sinon', async () => {
    const h = await fetchWebText('https://fake.test/noct-html', base);
    assert.equal(h.kind, 'html');
    assert.match(h.text, /sniffé/);
    const tx = await fetchWebText('https://fake.test/noct-text', base);
    assert.equal(tx.kind, 'text');
    assert.match(tx.text, /juste du texte/);
  });

  await t.test('redirection relative suivie (1 saut), même domaine non re-compté au rate-limit', async () => {
    calls.length = 0;
    let now = 1000;
    // intervalle ÉNORME : si le 2e saut (même domaine) re-acquérait, il serait refusé
    const rl = createRateLimiter({ minIntervalMs: 3_600_000, now: () => now });
    const r = await fetchWebText('https://fake.test/redir-relative', { ...base, rateLimiter: rl });
    assert.equal(r.redirects, 1);
    assert.equal(r.url, 'https://fake.test/page');
    assert.match(r.text, /Bonjour/);
    assert.equal(calls.length, 2, 'deux requêtes HTTP (initial + saut)');
    // une NOUVELLE opération sur le même domaine est bien rate-limitée
    await expectCode(fetchWebText('https://fake.test/plain', { ...base, rateLimiter: rl }), 'rate_limited');
    now += 3_600_001;
    const ok = await fetchWebText('https://fake.test/plain', { ...base, rateLimiter: rl });
    assert.equal(ok.statusCode, 200);
  });

  await t.test('redirection vers autre domaine : suivie si allowlisté, refusée sinon (re-validation à chaque saut)', async () => {
    calls.length = 0;
    const ok = await fetchWebText('https://fake.test/redir-other', base); // other.test allowlisté
    assert.equal(ok.redirects, 1);
    assert.equal(ok.url, 'https://other.test/page');
    calls.length = 0;
    await expectCode(
      fetchWebText('https://fake.test/redir-other', { ...base, allowlist: ['fake.test'] }),
      'allowlist_refused',
    );
    assert.equal(calls.length, 1, 'le saut refusé ne déclenche AUCUNE seconde requête');
  });

  await t.test('redirections dangereuse refusées à chaque saut : http, port, IP interne, identifiants', async () => {
    await expectCode(fetchWebText('https://fake.test/redir-http', base), 'scheme_refused');
    await expectCode(fetchWebText('https://fake.test/redir-port', base), 'port_refused');
    await expectCode(fetchWebText('https://fake.test/redir-ip', base), 'ssrf_blocked');
    await expectCode(fetchWebText('https://fake.test/redir-cred', base), 'credentials_refused');
  });

  await t.test('boucle de redirections détectée ; max 3 redirections puis too_many_redirects', async () => {
    await expectCode(fetchWebText('https://fake.test/loop-a', base), 'redirect_loop');
    calls.length = 0;
    await expectCode(fetchWebText('https://fake.test/chain/0', base), 'too_many_redirects');
    assert.equal(calls.length, 1 + WEBFETCH_MAX_REDIRECTS, 'initial + 3 sauts maximum');
  });

  await t.test('corps plafonné : défaut 256 Ko, maxBytes borné [1 Ko, 1 Mo]', async () => {
    const def = await fetchWebText('https://fake.test/big', base);
    assert.equal(def.truncated, true);
    assert.equal(def.bytesRead, WEBFETCH_DEFAULT_MAX_BYTES);
    const big = await fetchWebText('https://fake.test/big', { ...base, maxBytes: WEBFETCH_HARD_MAX_BYTES });
    assert.equal(big.truncated, false);
    assert.equal(big.bytesRead, 300 * 1024);
    const tiny = await fetchWebText('https://fake.test/big', { ...base, maxBytes: 10 }); // borné au min
    assert.equal(tiny.truncated, true);
    assert.equal(tiny.bytesRead, WEBFETCH_MIN_MAX_BYTES);
    const huge = await fetchWebText('https://fake.test/big', { ...base, maxBytes: 10 ** 9 }); // borné au max
    assert.equal(huge.bytesRead, 300 * 1024);
    assert.equal(huge.truncated, false);
    const nan = await fetchWebText('https://fake.test/big', { ...base, maxBytes: 'abc' }); // invalide → défaut
    assert.equal(nan.bytesRead, WEBFETCH_DEFAULT_MAX_BYTES);
  });

  await t.test('timeout global strict (le transport lent est coupé à la deadline)', async () => {
    const t0 = Date.now();
    await expectCode(fetchWebText('https://fake.test/slow', { ...base, timeoutMs: 1000 }), 'timeout');
    assert.ok(Date.now() - t0 < 4000, 'coupé bien avant les 5 s du serveur');
  });

  await t.test('statuts d’erreur HTTP → http_error', async () => {
    const e404 = await expectCode(fetchWebText('https://fake.test/status404', base), 'http_error');
    assert.match(e404.message, /404/);
    await expectCode(fetchWebText('https://fake.test/status500', base), 'http_error');
  });

  await t.test('DNS vers IP bloquée → ssrf_blocked AVANT toute connexion (transport jamais appelé)', async () => {
    for (const [host, ip] of [['blocked.test', '127.0.0.1'], ['private.test', '10.0.0.5'], ['linklocal.test', '169.254.169.254'], ['v6.test', '::1'], ['cgnat.test', '100.64.0.1']]) {
      calls.length = 0;
      const lu = makeLookup({ [host]: ip });
      await expectCode(
        fetchWebText(`https://${host}/page`, { ...base, allowlist: [host], lookup: lu }),
        'ssrf_blocked',
      );
      assert.equal(calls.length, 0, host + ' : aucune requête partie');
    }
  });

  await t.test('épinglage anti-rebinding : la connexion n’utilise QUE les IPs validées', async () => {
    calls.length = 0;
    const counter = { n: 0 };
    const lu = makeLookup({}, counter);
    const r = await fetchWebText('https://fake.test/plain', { ...base, lookup: lu });
    assert.equal(r.statusCode, 200);
    assert.equal(counter.n, 1, 'une seule résolution DNS par saut');
    const pinned = calls[0].pinnedLookup;
    assert.equal(typeof pinned, 'function');
    // le lookup épinglé renvoie la liste vettée SANS re-resoudre (counter inchangé)
    const all = await new Promise((resolve, reject) => pinned('fake.test', { all: true }, (e, a) => (e ? reject(e) : resolve(a))));
    assert.deepEqual(all, [{ address: PUBLIC_TEST_IP, family: 4 }]);
    const single = await new Promise((resolve, reject) => pinned('fake.test', (e, addr, fam) => (e ? reject(e) : resolve([addr, fam]))));
    assert.deepEqual(single, [PUBLIC_TEST_IP, 4]);
    assert.equal(counter.n, 1, 'aucune re-résolution via le lookup épinglé');
  });

  await t.test('en-têtes effectivement reçus par la cible : User-Agent fixe, zéro identifiant', async () => {
    const r = await fetchWebText('https://fake.test/echo-headers', base);
    const headers = JSON.parse(r.text);
    assert.equal(headers['user-agent'], WEBFETCH_USER_AGENT);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers['x-requested-with'], undefined);
  });

  await t.test('refus en amont : schéma, allowlist vide, url manquante/trop longue', async () => {
    await expectCode(fetchWebText('http://fake.test/page', base), 'scheme_refused');
    await expectCode(fetchWebText('https://fake.test/page', { ...base, allowlist: [] }), 'allowlist_empty');
    await expectCode(fetchWebText('', base), 'bad_url');
    await expectCode(fetchWebText('https://fake.test/' + 'a'.repeat(3000), base), 'bad_url');
  });
});

/* ============ Partie 3 — le VRAI pont MCP (spawn fils, style fix-p2mcp) ============
 * Tous les appels testés sont refusés AVANT toute connexion (validation d'URL, allowlist,
 * IP littérale, DNS localhost bloqué par safeLookup, rate-limit) → hermétiques. */

function mcpSession(env, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PONT], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: env.home,
        VIBE_HOME: env.vibeHome,
        VIBECODEWEB_DATA_DIR: env.dataDir,
        VIBECODEWEB_HOME_DIR: env.homeDir,
        ...env.extra,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let errBuf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) {
          try { responses.push(JSON.parse(line)); } catch { /* ignore */ }
        }
      }
    });
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.on('error', reject);
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    let id = 1;
    for (const c of calls) {
      if (c.method === 'tools/list') send({ jsonrpc: '2.0', id: id++, method: 'tools/list' });
      else send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
    }
    child.stdin.end();
    child.on('close', () => resolve({ responses, stderr: errBuf }));
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } reject(new Error('timeout pont MCP')); }, 30000).unref();
  });
}

function makeEnv(extra) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-webfetch-test-'));
  return {
    home: base,
    vibeHome: path.join(base, '.vibe'),
    dataDir: path.join(base, 'data'),
    homeDir: path.join(base, 'home'),
    extra: extra || {},
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

const callResult = (responses, id) => {
  const r = responses.find((x) => x.id === id);
  assert.ok(r && r.result, 'réponse pont id ' + id + ' : ' + JSON.stringify(responses).slice(0, 400));
  return { isError: !!r.result.isError, text: (r.result.content && r.result.content[0] && r.result.content[0].text) || '' };
};

test('B4 pont — tools/list expose vcw_web_fetch ; refus hermétiques avant toute connexion', async (t) => {
  const env = makeEnv({ WEBFETCH_ALLOWLIST: 'example.com,127.0.0.1' });
  t.after(() => env.cleanup());
  const { responses, stderr } = await mcpSession(env, [
    { method: 'tools/list' }, // id 1
    { name: 'vcw_web_fetch', args: {} }, // id 2 — url manquant
    { name: 'vcw_web_fetch', args: { url: 'http://example.com/' } }, // id 3 — schéma
    { name: 'vcw_web_fetch', args: { url: 'https://other.com/' } }, // id 4 — hors allowlist
    { name: 'vcw_web_fetch', args: { url: 'https://127.0.0.1/' } }, // id 5 — IP littérale interne
    { name: 'vcw_web_fetch', args: { url: 'https://example.com/', maxBytes: 'abc' } }, // id 6 — param invalide
  ]);
  const list = responses.find((x) => x.id === 1);
  assert.ok(list && list.result, 'réponse tools/list');
  const tool = list.result.tools.find((x) => x.name === 'vcw_web_fetch');
  assert.ok(tool, 'vcw_web_fetch exposé dans tools/list');
  assert.deepEqual(tool.inputSchema.required, ['url']);
  assert.ok(tool.inputSchema.properties.maxBytes && tool.inputSchema.properties.timeoutMs);

  const r2 = callResult(responses, 2);
  assert.equal(r2.isError, true);
  assert.match(r2.text, /url requis/);
  const r3 = callResult(responses, 3);
  assert.equal(r3.isError, true);
  assert.match(r3.text, /scheme_refused/);
  const r4 = callResult(responses, 4);
  assert.equal(r4.isError, true);
  assert.match(r4.text, /allowlist_refused/);
  const r5 = callResult(responses, 5);
  assert.equal(r5.isError, true);
  assert.match(r5.text, /ssrf_blocked/, 'IP littérale interne refusée sans DNS ni connexion');
  const r6 = callResult(responses, 6);
  assert.equal(r6.isError, true);
  assert.match(r6.text, /maxBytes invalide/);
  // aucun contenu de page ni URL complète dans les logs stderr du pont
  assert.ok(!stderr.includes('http://example.com/'), 'pas d’URL dans les logs : ' + stderr.slice(0, 300));
});

test('B4 pont — sans WEBFETCH_ALLOWLIST : tout refusé (fail-closed)', async (t) => {
  const env = makeEnv({}); // pas d'allowlist
  t.after(() => env.cleanup());
  const { responses } = await mcpSession(env, [{ name: 'vcw_web_fetch', args: { url: 'https://example.com/' } }]);
  const r = callResult(responses, 1);
  assert.equal(r.isError, true);
  assert.match(r.text, /allowlist_empty/);
});

test('B4 pont — DNS localhost bloqué par safeLookup AVANT connexion + rate-limit câblé', async (t) => {
  // localhost résout vers ::1 / 127.0.0.1 (bloqués par netguard) : le refus survient pendant
  // la résolution, AVANT toute connexion — hermétique, aucun listener requis.
  const env = makeEnv({ WEBFETCH_ALLOWLIST: 'localhost', WEBFETCH_RATE_LIMIT_MS: '60000' });
  t.after(() => env.cleanup());
  const { responses } = await mcpSession(env, [
    { name: 'vcw_web_fetch', args: { url: 'https://localhost/' } }, // id 1
    { name: 'vcw_web_fetch', args: { url: 'https://localhost/' } }, // id 2 — immédiat
  ]);
  const r1 = callResult(responses, 1);
  assert.equal(r1.isError, true, 'premier appel refusé (DNS bloqué) : ' + r1.text);
  assert.match(r1.text, /ssrf_blocked|dns_error/);
  const r2 = callResult(responses, 2);
  assert.equal(r2.isError, true);
  assert.match(r2.text, /rate_limited/, 'le rate-limit par domaine est câblé dans le pont : ' + r2.text);
});

test('B4 pont — WEBFETCH_RATE_LIMIT_MS=0 désactive le rate-limit', async (t) => {
  const env = makeEnv({ WEBFETCH_ALLOWLIST: 'localhost', WEBFETCH_RATE_LIMIT_MS: '0' });
  t.after(() => env.cleanup());
  const { responses } = await mcpSession(env, [
    { name: 'vcw_web_fetch', args: { url: 'https://localhost/' } },
    { name: 'vcw_web_fetch', args: { url: 'https://localhost/' } },
  ]);
  const r1 = callResult(responses, 1);
  const r2 = callResult(responses, 2);
  assert.equal(r1.isError, true);
  assert.equal(r2.isError, true);
  assert.ok(!/rate_limited/.test(r2.text), 'pas de rate-limit quand désactivé : ' + r2.text);
});
