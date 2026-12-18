# FEATURE — PWA + notifications push web (bloc B3)

Rendre l'UI Skiron **installable** (PWA : manifeste + service worker) et ajouter les
**notifications push web** (Web Push standard, RFC 8291 + RFC 8292), implémentées en
**stdlib pure** (`node:crypto` : ECDH P-256 + HKDF-SHA-256 + AES-128-GCM) — zéro dépendance
npm, pas de fallback SSE/poll.

## Fichiers

| Fichier | Rôle |
|---|---|
| `src/features/push.js` | feature auto-chargée : routes, VAPID, chiffrement aes128gcm, store, rate-limit |
| `public/manifest.webmanifest` | manifeste PWA (nom canonique) |
| `public/manifest.json` | **alias identique** servi aujourd'hui (voir « Limite MIME » plus bas) |
| `public/sw.js` | service worker (scope `/`) : pass-through réseau **sans aucun cache**, handlers `push` / `notificationclick` |
| `public/push.js` | module UI « notifications » (chargé par `app.js` en `import()` dynamique) |
| `public/index.html` | + `<link rel="manifest">`, + `<meta name="theme-color">`, + bouton `#push-btn` (masqué par défaut), + zone `#push-status` |
| `public/app.js` | modifs additives minimales : événement `skiron:auth`, lien profond `?session=<id>#/chat`, `import('./push.js')` |
| `public/assets/icon-192.png`, `icon-512.png` | icônes PWA générées depuis `voilier.png` (pixel-art, upscale 2× net) |
| `tests/feat-push.test.js` | 27 tests (unitaires + intégration vrai serveur + mock push) |
| `docs/FEATURE-pwa-push.md` | ce document |

## Configuration (variables d'environnement)

```bash
# Générer une paire de clés VAPID (P-256) — une fois, à mettre dans .env (chmod 600) :
node --input-type=module -e '
  import { generateVapidKeys } from "./src/features/push.js";
  const k = generateVapidKeys();
  console.log("VAPID_PUBLIC_KEY=" + k.publicKey);
  console.log("VAPID_PRIVATE_KEY=" + k.privateKey);'

VAPID_PUBLIC_KEY=<base64url, point P-256 non compressé 65 octets>
VAPID_PRIVATE_KEY=<base64url, scalaire 32 octets>     # secret — jamais commité, jamais loggué
VAPID_SUBJECT=mailto:admin@example.com                 # ou https://… (contact opérateur, RFC 8292)
```

Sans ces trois variables, la feature est **désactivée fail-closed** : `GET /api/push/config`
répond `{enabled:false}`, les mutations répondront `503 not_configured`, et le bouton
notifications reste masqué dans l'UI. La cohérence de la paire de clés est vérifiée au
démarrage (clé publique dérivé de la privée doit correspondre).

> `VIBECODEWEB_PUSH_ALLOW_LOOPBACK=1` : exception **opt-in, désactivée par défaut**, qui
> autorise les endpoints `http://127.0.0.1` / `http://[::1]` / `http://localhost` (littéraux
> loopback, sans résolution DNS). Réservée aux tests d'intégration avec un mock local —
> même esprit que les `VIBECODEWEB_*_API_BASE` de `gateway.js`. Ne pas activer en production.

## Routes

Toutes derrière l'auth du core (cookie `vcw_session` ou `Bearer`) + `X-Requested-With:
vibecodeweb` sur les mutantes (vérifiés **avant** lecture du corps, S5), via le kit
`wrap()` de `src/features/mcp.js` (audit automatique).

| Route | Corps | Réponse |
|---|---|---|
| `GET /api/push/config` | — | `200 {ok, enabled, publicKey}` — clé publique VAPID (non secrète) pour le `pushManager.subscribe()` du navigateur |
| `POST /api/push/subscribe` | `{endpoint, keys:{p256dh, auth}}` | `201 {ok, id}` (création) / `200 {ok, id, updated:true}` (upsert) ; `400` validation ; `429` rate-limit (10/min/IP) |
| `DELETE /api/push/subscribe` | `{endpoint}` | `200 {ok:true}` ; `404` si inconnu ; `429` (bucket séparé, 10/min/IP) |
| `POST /api/push/send` | `{sessionId, endpoint?}` | `200 {ok, sent, gone, failed, results:[{id, status, httpStatus}]}` — route **admin de test** (l'auth du serveur est un jeton unique opérateur) ; sans `endpoint`, envoi à tous les abonnements ; `404` si aucun abonnement ; `429` (20/min/IP) |

`id` = empreinte SHA-256 de l'endpoint. L'endpoint (qui porte un jeton d'inscription du
service push) n'apparaît **ni dans les logs, ni dans l'audit, ni dans les réponses**.

Persistance : `data/push-subscriptions.json` (0600, écriture atomique tmp+rename, umask 077
posé par `server.js`, mutations sérialisées). Un `404`/`410` du service push lors d'un envoi
supprime l'abonnement devenu invalide.

## Sécurité

- **Auth AVANT lecture du corps** (core S5) + re-vérification dans `wrap` (défense en profondeur).
- **Rate-limit** par IP à fenêtre glissante sur `subscribe` (10/min) et `send` (20/min) → `429 rate_limited`.
- **SSRF (CWE-918)** : endpoints `https` uniquement ; IP littérale interne refusée par
  `netguard.isBlockedIp` **avant** la requête (Node ne passe pas les littéraux par le lookup) ;
  résolution DNS via `netguard.safeLookup` (option `lookup` de `http(s).request`) — refuse
  loopback, RFC1918, link-local/métadonnées cloud, CGNAT, ULA, multicast. Re-contrôle à
  l'envoi (le fichier store peut être édité à la main). Exception loopback opt-in documentée
  ci-dessus (tests uniquement).
- **Payload push = titre générique + id de session uniquement** (`{"title":"Skiron","sessionId":…}`),
  jamais de contenu de message ; le service worker affiche un corps générique constant.
  `sessionId` validé `^[A-Za-z0-9_-]{1,64}$`.
- **Secrets** : clé privée VAPID lue depuis l'env, jamais loggée (les raisons de refus de
  config ne contiennent aucun matériel de clé), jamais dans une réponse.
- **CSP inchangée** : aucun script inline, aucun gestionnaire inline ; `index.html` garde un
  seul `<script src="/app.js">` (push.js est chargé par `import()` dynamique same-origin) ;
  un seul `innerHTML` dans tout le frontend (renderMarkdown, inchangé) ; `textContent` partout.
- **Service worker sans cache** : l'API Cache n'est jamais utilisée ; le handler `fetch` est
  un pass-through réseau pur et **n'intercepte jamais `/api/*`** (réponses authentifiées) ;
  rien n'est stocké (sessions, mémoire).
- **Consentement explicite** : aucun abonnement push sans clic sur `#push-btn`
  (`Notification.requestPermission()` puis `pushManager.subscribe()`).
- **VAPID (RFC 8292)** : JWT ES256 (`aud` = origine de l'endpoint, `exp` = now + 12 h ≤ 24 h,
  `sub` = contact), en-tête `Authorization: vapid t=<jwt>, k=<clé publique>`.
- **Chiffrement (RFC 8291, aes128gcm)** : ECDH éphémère P-256 côté serveur, chaîne HKDF
  (« WebPush: info », « Content-Encoding: aes128gcm/nonce »), AES-128-GCM, corps
  `salt(16) ‖ rs=4096 ‖ idlen=65 ‖ clé éphémère ‖ ciphertext+tag`, plaintext paddé du
  délimiteur `0x02` (RFC 8188). Vérifié par round-trip complet dans les tests (le test
  déchiffre avec la clé privée « navigateur »).

## Frontend

- **Installation PWA** : manifeste (`name`, `short_name`, `start_url: /`, `scope: /`,
  `display: standalone`, thème sombre `#0d0e12`, icônes 192/512) + service worker avec
  handler `fetch` (critère d'installabilité). Nécessite HTTPS (ou localhost) — derrière le
  reverse proxy TLS documenté dans `docs/DEPLOY.md`.
- **Bouton `#push-btn`** (rail, icône cloche SVG, masqué tant que support navigateur + config
  serveur + auth ne sont pas validés) : clic → demande de permission → abonnement →
  `POST /api/push/subscribe`. Second clic → désabonnement local + `DELETE`.
- **Clic sur une notification** : focus sur une fenêtre existante (naviguée vers
  `/?session=<id>#/chat`) ou nouvelle fenêtre ; `app.js` consomme le paramètre `session`
  (validé) et ouvre la conversation, puis nettoie l'URL.
- Messages d'état dans `#push-status` (classe `.banner` existante, `role="status"`).

## Tests

```bash
env -u LD_LIBRARY_PATH node --test tests/feat-push.test.js   # 27/27
env -u LD_LIBRARY_PATH npm test                              # suite complète
```

- **Unitaires** : base64url strict, HKDF vs vecteurs RFC 5869, VAPID (génération, validation
  fail-closed,JWT vérifié par `crypto.verify`, altération détectée), validation
  d'endpoints (https, SSRF, exception loopback), validation d'abonnement, rate-limiter,
  payload sans contenu, round-trip aes128gcm + falsification GCM, garde SSRF du transport.
- **Statiques frontend** : manifeste JSON valide + icônes aux bonnes dimensions, sw.js sans
  cache et garde `/api/`, index.html (manifest, theme-color, ids, UN seul script, CSP
  inchangée), push.js (consentement, zéro innerHTML).
- **Intégration** (vrai serveur spawné, répertoires temporaires, faux binaire vibe **et**
  faux `vibe-acp` épinglé — `acp.detect()` tourne au boot même en headless —, mock push
  loopback) : 401/403/400, subscribe 201/200 + persistance 0600, **envoi chiffré de bout en
  bout** (en-têtes VAPID vérifiés, JWT vérifié, corps déchiffré avec la clé privée cliente),
  410 → suppression, DELETE 404/200, audit sans endpoint ni secret, 503 sans VAPID,
  rate-limit 429, persistance après redémarrage, refus SSRF via l'API. Ports aléatoires
  17000–17499 avec retry + vérification d'ownership (anti-collision entre worktrees).

## Limites connues

1. **MIME `.webmanifest` absent du core** : `src/core/httpd.js` (`CONTENT_TYPES`, hors
   périmètre B3 — `src/core/*` n'a pas de propriétaire dans ce contrat) ne connaît pas
   l'extension `.webmanifest` → ce fichier serait servi en 404. Le manifeste est donc aussi
   livré sous `public/manifest.json` (servi en `application/json`, accepté par les
   navigateurs pour `rel=manifest`) et c'est lui que référence `index.html`. **Action core
   recommandée** : ajouter `'.webmanifest': 'application/manifest+json; charset=utf-8'` à
   `CONTENT_TYPES`, puis basculer le `<link rel="manifest">` vers `/manifest.webmanifest` et
   supprimer l'alias. `sw.js` est servi en `text/javascript` (correct pour un service worker,
   scope `/` car à la racine).
2. **`.env.example`** (fichier du bloc backend-core, hors périmètre) ne documente pas encore
   `VAPID_*` ni `VIBECODEWEB_PUSH_ALLOW_LOOPBACK` — à ajouter lors de l'intégration.
3. **Push web exige HTTPS** en production (ou localhost) : derrière le reverse proxy TLS
   existant. Safari/iOS : push web uniquement pour les PWA installées (iOS/iPadOS 16.4+),
   et `web push` non supporté sur macOS < 13.
4. **Pas de ciblage par utilisateur** : l'auth Skiron est un jeton unique opérateur ; tous les
   abonnements enregistrés reçoivent les envois « broadcast » de `/api/push/send` (route de test
   admin). Un vrai déclencheur métier (fin de run, mention) n'est **pas** câblé dans ce bloc :
   il faudrait un hook dans `server.js`/`src/core/vibe.js` (hors périmètre) — le point
   d'extension côté feature est `POST /api/push/send`.
5. **Pas de VAPID rotation** ni de gestion d'expiration des abonnements côté client au-delà
   du 404/410 du service push.
6. Le rate-limit est **en mémoire** (par process) : un redémarrage le réinitialise — acceptable
   pour un service mono-process derrière auth opérateur.
