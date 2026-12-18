# FEATURE-webfetch — outil MCP `vcw_web_fetch` (bloc B4)

Récupération/analyse de pages web en **lecture seule** pour l'agent, version défensive qui
remplace le besoin de navigation automatisée (browser automation). Livré dans le cadre du
bloc B4 de `CONTRACT-FEATURES.md`.

- **Nouveau** : `src/core/webfetch.js` (toute la logique), `tests/feat-webfetch.test.js`,
  ce document.
- **Modifié** : `src/mcp-tools-server.js` (outil natif `vcw_web_fetch` ajouté à `NATIVE_TOOLS`,
  fonction `nativeWebFetch`, ajout à `ASYNC_NATIVE_TOOLS`).
- **Aucune route HTTP** ajoutée : l'outil est exposé uniquement via le pont MCP
  (`tools/list` / `tools/call`), comme les autres outils natifs `vcw_*`.

## Interface

```
vcw_web_fetch { url, maxBytes?, timeoutMs? }  →  texte extrait
```

| Paramètre | Défaut | Bornes | Rôle |
|---|---|---|---|
| `url` | — (requis) | ≤ 2000 car. | URL **https** uniquement, port 443, domaine allowlisté |
| `maxBytes` | 262 144 (256 Ko) | 1 024 … 1 048 576 (1 Mo) | plafond du corps téléchargé |
| `timeoutMs` | 15 000 | 1 000 … 60 000 | deadline **globale** (redirections comprises) |

Réponse (succès) : en-tête `[HTTP <status>] <url>` + métadonnées (type de contenu, tronquence,
nombre de redirections) puis le **texte extrait** — HTML converti en texte lisible
(`htmlToText`) ou texte brut selon le `Content-Type`. Le pont tronque la réponse à 20 000 car.
(comme tous les outils natifs). Erreurs → `isError: true` avec un code stable :
`bad_url`, `scheme_refused`, `port_refused`, `credentials_refused`, `allowlist_empty`,
`allowlist_refused`, `ssrf_blocked`, `dns_error`, `rate_limited`, `timeout`,
`too_many_redirects`, `redirect_loop`, `bad_redirect`, `http_error`,
`unsupported_content_type`.

Types de contenu acceptés : `text/html`, `application/xhtml+xml` (→ texte extrait), `text/*`,
`application/json`, `application/xml` et `*+xml`, `application/javascript`, `application/yaml`,
`application/toml`, `image/svg+xml` (→ texte brut). Sans `Content-Type` : sniffing minimal
(`<!doctype`/`<html` → HTML). Tout le reste (images, PDF, zip, binaires) → refusé.

## Configuration (environnement du serveur)

| Variable | Défaut | Rôle |
|---|---|---|
| `WEBFETCH_ALLOWLIST` | **vide → tout refusé** | domaines autorisés, séparateur `,`. Domaine exact **ou sous-domaines** (`example.com` autorise `a.example.com`, jamais `notexample.com` ni `example.com.evil.fr`). Entrées avec schéma/port/chemin ignorées. **Fail-closed** : absente ou vide = aucun fetch possible. |
| `WEBFETCH_RATE_LIMIT_MS` | `1000` | intervalle minimal entre le début de deux opérations ciblant le **même domaine** (0 = désactivé, max 60 000). Au sein d'une même opération (chaîne de redirections), un domaine déjà acquis n'est pas re-compté. |

Ces variables se définissent dans le `.env` du projet (chargé au boot par `src/core/config.js`)
ou dans l'environnement du service systemd. Le nom `WEBFETCH_ALLOWLIST` ne matche pas le
filtre « nom sensible » de `sanitizedChildEnv()` (`src/core/config.js`) : la variable traverse
donc jusqu'au process vibe puis au pont MCP qu'il spawn. **Après ajout de l'outil, purger le
cache de descripteurs MCP** (`POST /api/tools/install`, §40 du CONTRACT.md) puis ouvrir une
**nouvelle session** pour que l'agent voie `vcw_web_fetch`.

## Sécurité (CWE-918 — point central)

Toute la logique vit dans `src/core/webfetch.js` et réutilise `src/core/netguard.js`
(`safeLookup`, `isBlockedIp`) **tel quel** (aucune modification de netguard) :

1. **Schéma `https:` strict** — `file:`, `data:`, `http:`, `ftp:`, `javascript:`… refusés ;
   **port 443 uniquement** (tout port explicite autre que 443 refusé).
2. **Allowlist fail-closed** (`WEBFETCH_ALLOWLIST`) vérifiée sur le hostname normalisé.
3. **DNS contrôlé AVANT connexion** : résolution via `safeLookup` (qui refuse toute IP
   loopback/privée/link-local/CGNAT/NAT64/…) **plus** re-controle explicite `isBlockedIp` sur
   chaque adresse retournée (couvre un lookup non filtrant). Les **IP littérales** sont
   contrôlées directement (Node ne les passe pas par le `lookup` custom).
4. **Anti-rebinding DNS** : la connexion est **épinglée** sur les adresses validées — le
   `lookup` passé à `https.request` renvoie uniquement cette liste vettée, jamais une
   re-résolution (pas de TOCTOU entre le contrôle et la connexion).
5. **Redirections** : max **3**, et à **chaque saut** re-validation complète (schéma, port,
   identifiants, allowlist, IP littérale) + nouvelle résolution DNS contrôlée ; boucle de
   redirections détectée (`redirect_loop`).
6. **Timeout global strict** : une deadline unique couvre DNS + tous les sauts ; chaque
   requête reçoit le temps restant et une watchdog coupe l'opération à l'échéance même si le
   transport ne coopère pas.
7. **Corps plafonné** : le transport réel détruit la socket au-delà de `maxBytes` (économie de
   bande passante) **et** `fetchWebText` ré-applique le plafond sur le corps reçu (défense en
   profondeur, invariant garanti quel que soit le transport).
8. **Aucun identifiant jamais envoyé** : `user:pass@` dans l'URL refusé ; seuls `User-Agent`
   (fixe `SkironWebFetch/1.0`), `Accept` et `Accept-Language` sont posés — jamais
   `Authorization`, jamais `Cookie`.
9. **Rate-limit par domaine** (état partagé dans le process du pont, persistant entre appels).
10. **Logs sobres** : le pont loggue au plus `host=<domaine> status=<code> bytes=<n>
    chars=<n> redirects=<n>` — jamais l'URL complète (query potentiellement secrète), jamais
    le contenu. `webfetch.js` ne loggue rien lui-même.
11. TLS : `rejectUnauthorized: true` explicite (jamais de certificat non vérifié).
12. **Anti-ReDoS** : l'extraction HTML→texte est une passe unique manuelle
    (`indexOf`/`charCodeAt`, aucune regex sur l'entrée) → temps linéaire garanti même sur un
    corps pathologique de 1 Mo servi par un domaine allowlisté compromis (couvert par un test
    de non-régression dans `tests/feat-webfetch.test.js`).

## Articulation validation DNS ↔ tests (herméticité)

Les tests ne font **aucun appel réseau sortant**. Trois niveaux :

- **Unitaires purs** (`parseAllowlist`, `hostAllowed`, `validateFetchUrl`, `htmlToText`,
  `decodeEntities`, `createRateLimiter`) : aucune I/O.
- **Intégration de `fetchWebText`** : un **vrai serveur HTTP local sur 127.0.0.1** (port
  aléatoire 17000–17499 + retry, contrat §49.1) simule les cibles ; le **transport HTTPS est
  injecté** (double qui parle HTTP plain à ce serveur local) et le **lookup DNS est injecté**
  (domaines factices → IP publique de test `93.184.216.34`, ou → IP bloquée pour tester le
  refus). Cela exerce le vrai code de `fetchWebText` : extraction, charsets, sniffing,
  redirections et leur re-validation, plafond de corps, timeout (serveur lent), rate-limit,
  **épinglage** (le lookup passé au transport ne re-résout jamais) et en-têtes réellement
  envoyés. Le refus « DNS → IP bloquée » est vérifié **avant** l'appel au transport
  (asserté : zéro requête partie).
- **Vrai pont MCP spawné** (`tests/feat-webfetch.test.js` partie 3, style
  `tests/fix-p2mcp.test.js`) : `tools/list` expose l'outil ; les `tools/call` testés sont tous
  **refusés avant toute connexion** (schéma, allowlist absente/hors liste, IP littérale
  `127.0.0.1`, `https://localhost/` dont le DNS → `::1`/`127.0.0.1` est bloqué par
  `safeLookup` pendant la résolution, rate-limit câblé via `WEBFETCH_RATE_LIMIT_MS`). Le
  chemin « succès » de bout en bout via le transport réel nécessiterait une vraie cible HTTPS
  publique — interdit en test ; il est couvert au niveau module (transport injecté) et le
  transport réel (`httpsGetOnce`) reprend les mêmes invariants (lookup épinglé, timeout,
  plafond, `rejectUnauthorized`).

## Limites connues

- **Pas de rendu JavaScript** : le HTML brut est converti en texte (scripts retirés) — une page
  100 % JS donne peu de texte. Pas de PDF, images, ni binaires (refusés).
- Le contenu des blocs `<pre>` est aplati par la collapse des espaces (pas de préservation de
  mise en forme).
- Charsets exotiques → décodés en utf-8 (seuls utf-8/latin1/ascii/utf-16le sont mappés).
- Le rate-limit **refuse** (message « réessayer dans N ms ») au lieu d'attendre — l'agent doit
  réessayer plus tard.
- Pas de cache : chaque appel refait une requête (le rate-limit par domaine limite l'impact).
- **Hors périmètre B4, à traiter par le mainteneur** :
  - `src/core/runopts.js` : `NATIVE_READONLY_TOOLS` ne contient pas `vcw_web_fetch` → quand un
    admin définit un **toolset** pour une source, l'outil n'est **pas** émis automatiquement
    (contrairement aux 12 natifs read-only listés). À ajouter si souhaité.
  - `.env.example` : les variables `WEBFETCH_ALLOWLIST` / `WEBFETCH_RATE_LIMIT_MS` n'y sont pas
    documentées (fichier hors périmètre B4) — le présent document fait foi.
  - `skills/vcw-tools/SKILL.md` : la liste des outils `vcw_*` n'y mentionne pas encore
    `vcw_web_fetch`.
