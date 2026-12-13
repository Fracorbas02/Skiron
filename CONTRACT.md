# CONTRACT.md — Skiron

Interface web d'administration du harnais Vibe (Mistral Vibe CLI) tournant sur un VPS.
Objectif : exposer une UI web (chat + gestion) qui pilote `vibe` en mode headless sur le
serveur, avec gestion des serveurs MCP (nouveaux outils) et des agents/bots (Mistral).

Projet racine : `/home/fracorbas/Documents/GIT/perso/Skiron/`

## 1. Règles communes (obligatoires pour tous les blocs)

- **Zéro dépendance npm externe.** Node.js >= 20, modules ES (`"type": "module"`), stdlib uniquement (`node:http`, `node:crypto`, `node:fs`, `node:path`, `node:child_process`, `node:url`). Le serveur doit pouvoir démarrer avec un simple `node server.js` sur un VPS nu.
- **Frontend vanilla** : HTML + CSS + JS ES2022 pur, aucun framework, aucun CDN, **aucun script inline** (CSP stricte), aucun gestionnaire d'événements inline (`onclick=` interdit).
- UI en **français**, thème sombre. Texte utilisateur toujours inséré via `textContent` ou après échappement HTML — jamais d'`innerHTML` avec des données.
- **Sécurité défensive obligatoire** (voir §5) : ce service donne accès à un agent qui exécute du code sur le serveur. Aucune exception.
- Ne jamais logger de secrets (token, clés API, contenus de messages). Logger au plus les longueurs.
- Ne pas créer de fichiers hors de son périmètre (§3). En cas de besoin, le signaler dans le message final.
- Ne pas modifier les fichiers d'un autre bloc. Lire `CONTRACT.md` en entier avant de commencer.
- Identifiants/contract : noms de routes, de champs JSON, d'ids DOM définis ci-dessous — ne pas les renommer.

## 2. Architecture

```
Navigateur ──HTTP/SSE──> server.js (node:http, 127.0.0.1:8787 par défaut)
                             │ spawn (args tableau, jamais de shell string)
                             ▼
                       `vibe -p ... --output streaming [--resume SID] --workdir DIR ...`
                             │ stdout NDJSON (1 entrée JSON par ligne)
                             ▼
                       store JSON (data/) + broadcast SSE vers les clients connectés
```

Le pont vers Vibe est prouvé : `vibe -p "..." --output streaming --max-turns N --workdir D`
émet sur stdout des lignes NDJSON (entries du journal : `type` = `message`/`reasoning`/`tool_call`/..., champ `sessionId`). `vibe --resume <sessionId> -p "..."` reprend la conversation. `vibe mcp add|remove` gère les serveurs MCP dans `~/.vibe/config.toml` (section `[[mcp_servers]]`). Les agents custom sont des fichiers TOML dans `~/.vibe/agents/*.toml` lancés via `vibe --agent <name>`.

## 3. Périmètre des fichiers (disjoints — ne toucher que ceux-là)

| Bloc | Fichiers |
|---|---|
| backend-core | `package.json`, `.env.example`, `server.js`, `src/core/*.js` (config, logger/audit, auth, httpd, store, vibe, sse, features-loader) |
| features | `src/features/mcp.js`, `src/features/agents.js`, `src/features/bots.js` uniquement |
| frontend | `public/index.html`, `public/app.js`, `public/style.css` uniquement |
| docs-deploy | `README.md`, `.gitignore`, `docs/DEPLOY.md`, `deploy/vibecodeweb.service`, `deploy/Caddyfile.example`, `deploy/nginx-site.conf.example` uniquement |

Convention features : chaque fichier de `src/features/` est un module ES qui exporte
`export function register(ctx)` (et éventuellement `export const routes` non requis).
`ctx` = `{ app, config, store, logger, vibe, auth }` où `app` expose `app.get/post/put/patch/delete(path, handler)`.
Le chargeur (dans `src/core/`) importe automatiquement tous les `src/features/*.js`
(ordre alphabétique) et appelle `register(ctx)`. **Ne pas modifier `server.js` ni `src/core/`.**

## 4. Contrat HTTP

Préfixe `/api`. Sauf `/api/health` et `/api/login`, toutes les routes exigent une auth :
cookie `vcw_session` **ou** header `Authorization: Bearer <VIBECODEWEB_TOKEN>`.
Toute méthode mutante (POST/PUT/PATCH/DELETE) exige en plus le header
`X-Requested-With: vibecodeweb` (anti-CSRF, defense in depth avec SameSite=Strict).

Corps JSON uniquement, `Content-Type: application/json`. **Authentification AVANT lecture du corps**
(fix S5) : pour toute route non publique, le cookie/Bearer (+ `X-Requested-With` sur les mutantes) est
vérifié avant `parseJsonBody` — un client non authentifié reçoit 401/403 sans que son corps soit
lu/bufferisé (drainé via `req.resume()`). La lecture conserve le Buffer brut dans `req.rawBody`
(utilisé pour la vérification HMAC du webhook WhatsApp, fix S8).
Routes publiques (`{public:true}` à l'enregistrement) : `/api/health`, `/api/login` (corps ≤ 16 KiB),
webhooks WhatsApp GET/POST (corps ≤ 256 KiB, gate `preBody` = rate-limit + secret de path AVANT
lecture du corps). Toutes les autres routes : auth d'abord.
Taille max du corps **par route** (`maxBody`, 413 sinon) : défaut 1 MiB ; `POST /api/sessions/:id/messages`
84 MiB (8 images × 10 MiB) ; `POST /api/sessions/import` 4 MiB ; PJ session 2 MiB ; PJ équipe 4 MiB ;
`POST /api/backup/restore` 64 MiB.
Erreurs : `{ "error": "<code>", "message": "..." }` — codes : `unauthorized`, `forbidden`,
`not_found`, `bad_request`, `conflict`, `rate_limited`, `too_large`, `internal`.

### Core
- `GET /api/health` (public) → `200 {ok:true}`
- `POST /api/login` body `{token}` → `200 {ok:true}` + `Set-Cookie: vcw_session=...` ; `401` si token faux ; `429` si rate-limit (5 tentatives/60 s/IP)
- `POST /api/logout` → `200 {ok:true}`, cookie expiré
- `GET /api/meta` → `{ok, version, vibeVersion, defaultModel, defaultAgent, defaultApprovalPolicy, maxTurns, runTimeoutSec, approvalPolicies:["ask","accept-edits","smart-approve","auto-approve"], allowedDirs:[...]}`
- `GET /api/sessions` → `{sessions:[SessionSummary]}` (sans `entries`)
- `POST /api/sessions` body `{workdir, title?, model?, agent?, approvalPolicy?}` → `201 {session:Session}` ; `400` si `workdir` hors des racines autorisées
- `GET /api/sessions/:id` → `{session:Session}` (avec `entries`)
- `PATCH /api/sessions/:id` body `{title?}` → `{session}`
- `DELETE /api/sessions/:id` → `{ok:true}` (tue le run actif s'il y en a un)
- `POST /api/sessions/:id/messages` body `{text}` → `202 {runId}` ; `409 {error:"conflict"}` si un run est déjà actif sur la session
- `POST /api/sessions/:id/stop` → `{ok:true}` (SIGTERM sur le process fils)
- `GET /api/sessions/:id/stream` → **SSE** (voir §4.1)
- `GET /api/audit?limit=200` → `{entries:[{ts,ip,action,target,status}]}`

### Features (mcp.js)
- `GET /api/mcp` → `{servers:[{name, transport, url?, command?, args?, env?, headers?, enabled?}]}` (parsé depuis `~/.vibe/config.toml`, section `[[mcp_servers]]`)
- `POST /api/mcp` body `{name, transport:"stdio"|"http"|"streamable-http", url?, command?, args?, env?{"K":"V"}, header?["N=V"], apiKeyEnv?}` → exécute `vibe mcp add ...` (spawn args tableau) puis → `201 {server}` relu depuis la config
- `DELETE /api/mcp/:name` → `vibe mcp remove <name>` → `{ok:true}`

### Features (agents.js)
- `GET /api/agents` → `{agents:[{name, displayName?, description?, model?, enabledTools?, file}]}` (liste `~/.vibe/agents/*.toml`, parsing TOML minimal : clés simples + tableaux de chaînes)
- `GET /api/agents/:name` → `{name, toml}` (contenu brut)
- `PUT /api/agents/:name` body `{toml}` → écrit `~/.vibe/agents/<name>.toml` (mode 0600), `name` validé `^[A-Za-z0-9_-]{1,64}$` → `{name}`
- `DELETE /api/agents/:name` → `{ok:true}`

### Features (bots.js) — presets nommés (agent + modèle + workdir + politique) persistés dans `data/bots.json`
- `GET /api/bots` → `{bots:[Bot]}`
- `POST /api/bots` body `{name, description?, agent?, model?, workdir, approvalPolicy?}` → `201 {bot}` (id = uuid)
- `PUT /api/bots/:id` body (champs partiels) → `{bot}`
- `DELETE /api/bots/:id` → `{ok:true}`
- `POST /api/bots/:id/run` body `{text}` → crée une session web à partir du bot, y envoie le message → `202 {sessionId, runId}`

### Modèles de données
- `Session = {id, title, workdir, model, agent, approvalPolicy, vibeSessionId|null, createdAt, updatedAt, activeRunId|null, entries:[Entry]}`
- `Entry` = entry NDJSON brute émise par vibe (on stocke tel quel : `{id, sessionId, turnId, type, role?, content?, text?, ...}`)
- `Bot = {id, name, description, agent, model, workdir, approvalPolicy, createdAt, updatedAt}`
- Persistance : `data/sessions.json`, `data/bots.json` (écriture atomique tmp+rename), `data/audit.log` (lignes JSON), `data/runs/<runId>/` (export vibe via `--output-dir`).

### 4.1 SSE — `GET /api/sessions/:id/stream`
Headers : `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.
Événements :
- `event: hello` data `{sessionId}` à la connexion
- `event: entry` data = Entry JSON (chaque ligne NDJSON reçue de vibe)
- `event: status` data `{runId, state:"running"|"done"|"error"|"stopped", exitCode?}`
- `event: error` data `{runId?, message}`
Heartbeat `: ping\n\n` toutes les 25 s. Un client SSE voit les runs de sa session (tous runs confondus de la session, filtrés côté client par runId si besoin).

## 5. Exigences de sécurité (obligatoires, testables)

1. **Refus de démarrer sans `VIBECODEWEB_TOKEN`** (>= 16 caractères) : exit code 1 + message clair.
2. Bind par défaut `127.0.0.1:8787` ; si `VIBECODEWEB_HOST` est `0.0.0.0`/`::`, warning explicite au démarrage ("exposé sur toutes les interfaces — exige un reverse proxy TLS + cette auth").
3. Cookie `vcw_session` = `base64url(payload).base64url(hmac)` avec `payload={"iat":...,"exp":...}`, HMAC-SHA256, clé = SHA256(token) (invalide le cookie si le token change). Attributs : `HttpOnly; SameSite=Strict; Path=/; Max-Age=<TTL>` ; `Secure` si la requête est HTTPS (socket chiffré, ou `X-Forwarded-Proto: https` si `VIBECODEWEB_TRUST_PROXY=true`).
4. Comparaison du token en temps constant (`crypto.timingSafeEqual` sur buffers de même longueur).
5. Rate-limit login : 5 tentatives / 60 s / IP → `429` ; tout échec audité.
6. Headers de sécurité sur **chaque** réponse : `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, et CSP : `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`.
7. Serveur de fichiers statiques : uniquement depuis `public/`, résolution `realpath` + vérification de préfixe, pas de directory listing, `index.html` par défaut, content-types sûrs (html/css/js/svg/png/ico/json/map), `Cache-Control: no-store` pour le HTML.
8. Validation des paramètres de path : ids `^[A-Za-z0-9_-]{1,64}$` ; `workdir` doit exister, être un répertoire, et son `realpath` doit être contenu dans une des racines de `VIBECODEWEB_ALLOWED_DIRS` (défaut `$HOME`), racines résolues en realpath.
9. `child_process.spawn` toujours avec **tableau d'args** (jamais `exec` avec string interpolée).
10. Audit : chaque appel mutant et chaque login (succès/échec) ajoute une ligne JSON dans `data/audit.log` `{ts, ip, action, target, status}` — jamais de token ni de contenu de message.
11. Timeout des runs : `VIBECODEWEB_RUN_TIMEOUT_SEC` (défaut 900) → SIGTERM, 5 s, puis SIGKILL.
12. Un seul run actif par session (409 sinon) ; `stop` envoie SIGTERM.

## 6. Contrat pont Vibe (`src/core/vibe.js`)

- Binaire : `VIBECODEWEB_VIBE_BIN` (défaut `vibe`). Version mise en cache au démarrage (`vibe --version`).
- Premier message d'une session :
  `vibe --workdir <w> -p <text> --output streaming --max-turns <N> --approval-policy <p> [--model <m>] [--agent <a>] --output-dir <dataDir>/runs/<runId>`
- Messages suivants : idem + `--resume <vibeSessionId>`.
- `N` = `VIBECODEWEB_MAX_TURNS` (défaut 25). Env hérité du process.
- stdout découpé en lignes ; chaque ligne non vide = JSON.parse → entry ; push dans `session.entries`, broadcast SSE `entry`, extraire `sessionId`.
- Fin : `status` done (exitCode 0 ou 3) / error (autre) ; si `sessionId` connu → `session.vibeSessionId` ; persister ; audit.
- stderr : bufferisé (max 64 Ko), logué tronqué en cas d'erreur.

## 7. Variables d'environnement

| Var | Défaut | Rôle |
|---|---|---|
| `VIBECODEWEB_TOKEN` | **requis** | token d'accès (Bearer + login) |
| `VIBECODEWEB_HOST` | `127.0.0.1` | bind |
| `VIBECODEWEB_PORT` | `8787` | port |
| `VIBECODEWEB_ALLOWED_DIRS` | `$HOME` | racines autorisées pour `workdir` (séparées par `:`) |
| `VIBECODEWEB_DATA_DIR` | `./data` | persistance |
| `VIBECODEWEB_VIBE_BIN` | `vibe` | binaire vibe |
| `VIBECODEWEB_DEFAULT_MODEL` | `mistral-large-latest` | modèle proposé par défaut |
| `VIBECODEWEB_DEFAULT_AGENT` | `""` | agent par défaut |
| `VIBECODEWEB_DEFAULT_APPROVAL` | `smart-approve` | politique d'approbation par défaut |
| `VIBECODEWEB_MAX_TURNS` | `25` | `--max-turns` |
| `VIBECODEWEB_RUN_TIMEOUT_SEC` | `900` | timeout d'un run |
| `VIBECODEWEB_TRUST_PROXY` | `false` | honorer `X-Forwarded-Proto` pour le flag `Secure` |
| `VIBECODEWEB_SESSION_TTL_SEC` | `43200` | durée de validité du cookie |

## 8. Contrat frontend (`public/`)

- Routes de hachage : `#/chat` (défaut), `#/mcp`, `#/agents`, `#/bots`, `#/settings`. Écran de login si 401.
- ids DOM attendus : `#login-view`, `#login-token`, `#login-submit`, `#login-error`, `#app`, `#nav a[data-route]`, `#session-list`, `#new-session-form` avec `#ns-workdir`, `#ns-title`, `#ns-model`, `#ns-agent`, `#ns-approval`, `#chat-log`, `#composer` avec `#composer-input`, `#composer-send`, `#composer-stop`, `#session-title`, `#mcp-list`, `#mcp-form`, `#agent-list`, `#agent-editor`, `#agent-save`, `#agent-delete`, `#bot-list`, `#bot-form`, `#meta-view`, `#audit-list`.
- Helper `api(path, {method, body})` : ajoute `X-Requested-With: vibecodeweb`, gère 401 → écran login, parse JSON, lève sur erreur.
- SSE : `new EventSource('/api/sessions/' + id + '/stream')` ; `entry` → rendu, `status` done/error/stopped → réactive le composer et rafraîchit la liste ; `error` → bannière.
- Rendu des entrées : `role:user` → `.msg.user` ; `role:assistant` → `.msg.assistant` (texte échappé puis blocs ``` → `<pre><code>`) ; `type` contenant `tool` → `.msg.tool` repliable (`<details>`) ; `reasoning` → `.msg.reasoning` repliable. Jamais d'HTML injecté.
- Classes CSS : `.msg`, `.user`, `.assistant`, `.tool`, `.reasoning`, `.banner.error`, `.badge`, etc. dans `style.css`.

## 9. Vérification exigée de chaque bloc

- **backend-core** : `node --check` sur chaque fichier ; démarrer avec un token de test ; `curl` health → login (cookie) → meta → créer session (`workdir=/tmp`) → poster un message réel (`texte` bref, max-turns 1 via env) → lire le flux SSE → vérifier `vibeSessionId` retenu et `--resume` au 2ᵉ message. Reporter les commandes + résultats.
- **features** : `node --check` ; test du parser MCP sur la config réelle (lecture seule) ; test CRUD agents avec un agent temporaire clairement nommé (`vcw-selftest`) puis suppression ; test bots via curl contre le serveur lancé par backend-core si dispo, sinon tests unitaires des modules avec un store temporaire. Ne jamais laisser de fichier de test dans `~/.vibe`.
- **frontend** : `node --check public/app.js` ; `curl` la page servie (200 + headers CSP) ; cohérence ids HTML ↔ app.js (grep croisé).
- **docs-deploy** : chemins absolus cohérents avec le projet ; `systemd-analyze verify` du unit si systemd présent ; relecture de DEPLOY.md (TLS obligatoire, firewall, tunnel SSH, pas de `0.0.0.0` sans proxy).

## 10. Message final attendu de chaque bloc

Liste des fichiers créés/modifiés, commandes de vérification + résultat, écarts éventuels au contrat, et fichiers qu'il aurait fallu toucher hors périmètre.

## 11. Addendum v2 — retours utilisateur (style Hermes, automatisation, bug modèle)

### 11.1 Modèle par défaut lu dans la config vibe (bug « Unknown model: mistral-large-latest »)
- Résolution du modèle par défaut : `VIBECODEWEB_DEFAULT_MODEL` (env) > `active_model` lu dans le fichier de config vibe > `mistral-large-latest`.
- Fichier de config vibe : `VIBECODEWEB_VIBE_CONFIG`, défaut `~/.vibe/config.toml`. Parsing TOML minimal (réutiliser le parseur existant `parseToml` de `src/features/mcp.js` ou un parseur core équivalent — les tables `[[models]]` deviennent un tableau d'objets avec champs `alias`/`name`).
- `GET /api/meta` gagne **`models: string[]`** = tous les `alias` (plus `name` si différent) des `[[models]]`, avec `active_model` en premier. Sert à peupler le sélecteur de modèle côté UI.

### 11.2 Home dédiée façon `~/.hermes` — le workdir n'est plus demandé à l'utilisateur
- Nouvelle var d'env **`VIBECODEWEB_HOME_DIR`**, défaut `~/.vibecodeweb`. Le répertoire est créé au boot (mkdir -p) et son realpath est ajouté automatiquement en tête de `allowedDirs`.
- `POST /api/sessions` : `workdir` devient **optionnel** — défaut = `homeDir`. Validation inchangée (realpath dans allowedDirs).
- `POST /api/bots` et `PUT /api/bots/:id` : idem, `workdir` optionnel → défaut `homeDir`.
- `GET /api/meta` gagne **`homeDir`**.

### 11.3 Titre de session automatique
- `POST /api/sessions` sans `title` → `title: null`.
- Au premier `POST /api/sessions/:id/messages`, si `session.title == null` → `title = text.trim().slice(0, 60)` (persisté).

### 11.4 Réglages globaux persistés (nouveau)
- Persistance `data/settings.json` via le store : `{ defaultModel?, defaultAgent?, defaultApprovalPolicy? }`.
- **`GET /api/settings`** → `{ defaultModel, defaultAgent, defaultApprovalPolicy }` effectifs (settings sinon défauts config, modèle résolu per 11.1).
- **`PUT /api/settings`** body partiel ; validation : `defaultApprovalPolicy` ∈ `["ask","accept-edits","smart-approve","auto-approve"]` ; `defaultModel` ∈ `meta.models` si la liste est non vide (sinon chaîne non vide) ; `defaultAgent` chaîne (vide = aucun). Persisté + audit.
- `GET /api/meta` : `defaultModel/defaultAgent/defaultApprovalPolicy` reflètent désormais les **settings effectifs** (11.4), pas seulement la config.
- Les nouvelles sessions (`POST /api/sessions` sans champs explicites) et les bots sans champs explicites utilisent ces défauts effectifs.

### 11.5 UI v2 style Hermes (périmètre `public/` uniquement)
- **Sidebar gauche** : bouton « + Nouvelle session » (aucun champ), liste des sessions (titre auto, workdir en petit, bouton supprimer).
- **Top bar** : logo « Skiron », nav Chat / MCP / Agents / Bots / Réglages, badge du modèle actif (+ agent si renseigné), bouton Déconnexion.
- **Chat** : bulles avec rôle (avatar/label), rendu **markdown sûr** côté client (échappement HTML d'abord, puis : blocs de code délimités par trois backticks avec label de langage + bouton « Copier », code inline, gras, italique, titres, listes, liens http(s) uniquement, blockquote, hr) ; tool calls en cartes repliables (nom d'outil + args/résultat en `<pre>`) ; reasoning repliable ; indicateur « en cours… » pendant le stream ; auto-scroll ; resync à la reconnexion SSE.
- **Composer** : textarea auto-extensible, Entrée = envoyer, Maj+Entrée = saut de ligne, boutons Envoyer / Stop (Stop visible pendant un run).
- **Plus de champ workdir** dans les formulaires session et bot — tout est automatique (homeDir). Les formulaires bot gardent nom/description/agent/modèle/approbation avec option « Par défaut ».
- **Page Réglages** : selects modèle (options `meta.models`), agent (options `GET /api/agents`), approbation (`meta.approvalPolicies`) → `PUT /api/settings` ; affichage de `homeDir`, `vibeVersion`, et audit (`GET /api/audit`).
- Conservé : hash routing (#/chat, #/mcp, #/agents, #/bots, #/settings), helper `api()` + `X-Requested-With: vibecodeweb` + 401 → login, SSE `hello/entry/status/error`, **CSP : aucun script inline, aucun `innerHTML` avec des données** (createElement + textContent, ou markdown préalablement échappé), classes cohérentes avec `style.css`.

## 12. Addendum v3 — UI moderne façon Hermes, flux de pensée, agents managés Mistral, équipes multi-agents

### 12.1 Entrées « effect » de vibe → flux de pensée (thought stream)
Vibe émet des entrées `type:"effect"` pour chaque outil : champs observés — `title` (ex "file_system.bash"), `detail.toolName`, `detail.kind`, `detail.input` (ex {command}), `detail.display.{verb,settledVerb,message,settledMessage,summary,statusText}` (ex verb "Running", settledVerb "Ran", settledMessage "ls /tmp"), `state.status` ("running"/"completed"/…), `state.output` ({stdout,stderr,…}) ou `state.error`.
Le front rend ça en **lignes compactes inline** dans le flux : icône + « {settledVerb|verb} {settledMessage|message|title} » + spinner tant que running + ✓/✗ selon `state.status` + `<details>` dépliant avec input JSON et output tronqué. `type:"reasoning"` → repliable « Raisonnement ». `type:"message"` → bulles user/assistant.

### 12.2 Markdown riche (fix : les tableaux rendu brut en v2)
Renderer markdown côté client, toujours sûr (échapper HTML d'abord) : blocs de code (trois backticks) avec label de langue + bouton Copier + **coloration syntaxique légère par regex** (innerHTML autorisé UNIQUEMENT sur le code préalablement échappé, tokens enveloppés dans des <span class="tok-*">) ; tableaux markdown `| a | b |` + ligne d'alignement `:--`/`--:`/`:-:` → <table> ; ~~barré~~ ; tâches `- [ ]` / `- [x]` ; `code` inline ; **gras** ; *italique* ; # titres ; listes ; > blockquote ; liens et images **http(s) uniquement** ; hr. Ordre : extraction des blocs de code d'abord, puis rendu bloc (titres/listes/tableaux/quote/hr), puis inline.

### 12.3 MCP déplacé dans Réglages
Nav finale : **Chat / Équipes / Agents / Réglages**. L'onglet MCP disparaît ; la gestion MCP (liste + ajout stdio/http + suppression, routes /api/mcp inchangées) devient une section « Outils & connecteurs MCP » de la page Réglages. L'onglet Bots disparaît (remplacé par Équipes, §12.5).

### 12.4 Agents managés Mistral (Studio Agents API beta) — nouveau module `src/features/mistral.js`
Config : `MISTRAL_API_KEY` (ou `VIBECODEWEB_MISTRAL_API_KEY`) + `VIBECODEWEB_MISTRAL_API_BASE` (défaut `https://api.mistral.ai`). Sans clé : GET → `{configured:false,...}`, mutations → 503 `{error:"no_mistral_key"}`. Jamais de log de la clé. Appels UNIQUEMENT vers `base` (env publique pour tests mock), header `Authorization: Bearer <clé>`, timeout 120 s, ids validés `^[A-Za-z0-9_-]{1,64}$`.
Routes (toutes auditées) :
- `GET /api/mistral/status` → `{configured, base}`
- `GET /api/mistral/connectors` → proxy `GET {base}/v1/connectors` → `{connectors:[...]}`
- `GET /api/mistral/agents` → proxy `GET {base}/v1/agents` → `{agents:[{id:"ag_…",name,description,model,…}]}`
- `POST /api/mistral/agents` body `{name, description?, model, instructions?, connectorIds?: string[], builtinTools?: ("web_search"|"code_interpreter"|"image_generation")[]}` → `tools = [...builtinTools.map(t=>({type:t})), ...connectorIds.map(id=>({type:"connector",connectorId:id}))]` → `POST {base}/v1/agents` → 201 `{agent}`
- `DELETE /api/mistral/agents/:id` → `DELETE {base}/v1/agents/{id}` → `{ok:true}`
- Sessions de chat avec agent managé : `POST /api/sessions` accepte `kind:"mistral"` + `mistralAgentId` (workdir forcé à homeDir). `Session.kind` = `'vibe'` (défaut) | `'mistral'` ; la session stocke `mistralAgentId`. `POST /api/sessions/:id/messages` sur kind mistral → `POST {base}/v1/agents/completions` `{agent_id, messages:[transcript…], stream:true}` → parse le flux SSE type chat-completions → normalise en entrées (message/reasoning/effect) poussées dans `session.entries` + hub SSE ; fallback non-stream si besoin. Le transcript se reconstruit depuis `session.entries` (role user/assistant).

### 12.5 Équipes multi-agents (remplace Bots — « trancher ») — nouveau module `src/features/teams.js`, suppression de bots.js
- **Supprimer** `src/features/bots.js` et toutes les routes `/api/bots*` (plus de page Bots).
- `Team = {id, name, task, members:[{kind:'vibe', agent, model?, approvalPolicy?, vibeSessionId?} | {kind:'mistral', agentId, name}], maxRounds, status:'idle'|'running'|'done'|'stopped'|'error', transcript:[{ts, memberIndex, label, text}], activeRunId, createdAt, updatedAt}` — persisté `data/teams.json` (étendre le store : listTeams/getTeam/saveTeam/deleteTeam).
- Routes : `GET /api/teams` ; `POST /api/teams {name, task, members:[…], maxRounds?}` → 201 (validation : name `^[A-Za-z0-9_ .-]{1,80}$`, task non vide ≤ 4000 car., 1..8 membres, maxRounds 1..20 défaut 6, membres vibe → agent existe dans ~/.vibe/agents, membres mistral → agentId `^ag_[A-Za-z0-9_-]+$`) ; `GET /api/teams/:id` ; `DELETE /api/teams/:id` ; `POST /api/teams/:id/run` → 202 `{runId}` (409 si déjà running) ; `POST /api/teams/:id/stop` ; `GET /api/teams/:id/stream` (SSE : `hello`, `team-entry` {ts,memberIndex,label,text,partial?}, `status` {runId,state}) + heartbeat.
- Orchestration (dans teams.js) : boucle `for round in 1..maxRounds` : pour chaque membre dans l'ordre, prompt = `Tâche commune : <task>

Transcript :
<transcript formaté « label: texte »>

Tu es <label>, membre de l'équipe. Contribue à la tâche. Si la tâche est terminée, termine ta réponse par [TERMINÉ].` ; membre vibe → spawn `vibe --workdir homeDir --agent <agent> [-p prompt] [--resume <vibeSessionId>] --output streaming --max-turns 5 --approval-policy <p> [--model m]` (vibeSessionId du membre persisté dans la team) ; membre mistral → `POST {base}/v1/agents/completions` non-stream `{agent_id, messages:[{role:'system',content:prompt}]}`. La réponse texte est extraite (dernier message assistant), ajoutée au transcript, diffusée en SSE `team-entry`. Arrêt si `[TERMINÉ]` dans une réponse ou maxRounds atteint → status `done`. `stop` → abort (flag + SIGTERM du process courant). Persist à chaque étape. Audit.

### 12.6 UI v3 (maquette Hermes fournie par l'utilisateur)
- **Sidebar façon Hermes** : section « SESSIONS » (bouton « + New session », champ de recherche filtre, liste avec titre + date relative + ✕) et section « ÉQUIPES » (liste + ✕). Top bar : logo, onglets Chat/Équipes/Agents/Réglages, badge modèle actif, Déconnexion.
- **Chat** : bulles avec avatar (Vibe) et nom, actions sous chaque message (copier, heure), markdown riche §12.2, **flux de pensée §12.1** (reasoning + effets en lignes « Ran … » avec état), bannière d'erreur stylisée, composer façon Hermes (placeholder « Message pour vibe… », Entrée/Maj+Entrée, boutons Envoyer/Stop).
- **Page Agents** : deux cartes — « Agents locaux (vibe) » (liste + éditeur TOML + nouveau/supprimer ; note : contexte auto `~/.vibecodeweb/agents/<name>`) et « Agents managés Mistral » (status clé, liste depuis /api/mistral/agents, formulaire création name/description/model/instructions + multi-select connecteurs depuis /api/mistral/connectors + checkboxes outils builtin web_search/code_interpreter/image_generation, supprimer, bouton « Discuter » → `POST /api/sessions {kind:"mistral", mistralAgentId, title}` → chat).
- **Page Équipes** : liste des teams (nom, tâche tronquée, statut badge, membres) + formulaire création (nom, tâche, cases à cocher membres = agents locaux + managés, maxRounds) + « Lancer » → vue détail équipe avec **transcript live façon chat de groupe** (SSE /api/teams/:id/stream, bulles par membre avec label coloré) + bouton Stop + relancer.
- **Page Réglages** : réglages globaux (modèle/agent/approbation → PUT /api/settings, §11.4) + **section « Outils & connecteurs MCP »** (liste /api/mcp + formulaire ajout + delete) + méta (homeDir, vibeVersion, models) + audit.
- Conservé : hash routing (#/chat, #/teams, #/agents, #/settings), api() + X-Requested-With + 401→login, CSP stricte (aucun script inline, innerHTML seulement sur contenu échappé pour le highlight de code), createElement/textContent partout ailleurs, thème sombre, FR.

### 12.7 Périmètre v3 (disjoint)
- **backend-v3** : `server.js`, `src/core/*` (dont store.js : teams), `src/features/mistral.js` (nouveau), `src/features/teams.js` (nouveau), **suppression** de `src/features/bots.js`, `.env.example` (ajout MISTRAL_API_KEY, VIBECODEWEB_MISTRAL_API_BASE), `package.json` si besoin.
- **frontend-v3** : `public/*` uniquement.
- **docs-v3** : `README.md`, `docs/DEPLOY.md`, `deploy/*` uniquement (documenter MISTRAL_API_KEY côté VPS, équipes, agents managés, sécurité).

### 12.8 Vérification exigée v3
- backend-v3 : node --check ; serveur lancé avec token test ; **mock de l'API Mistral** (petit serveur node local émulant GET /v1/connectors, GET/POST/DELETE /v1/agents, POST /v1/agents/completions en SSE) pointé via `VIBECODEWEB_MISTRAL_API_BASE=http://127.0.0.1:<port>` → tester status/connectors/agents CRUD + session kind mistral + message streamé en SSE ; sans clé → 503 clair ; teams : créer team avec 2 agents locaux (créer 2 TOML de test dans ~/.vibe/agents puis supprimer), run réel (petite tâche, maxRounds 2, max-turns 5) → transcript rempli, SSE team-entry, status done, [TERMINÉ] ou rounds ; 409 double run ; stop. Nettoyer.
- frontend-v3 : node --check app.js ; grep croisé ids/classes ; négatifs (innerHTML non échappé, script inline, onclick) ; serveur réel : statiques 200 + CSP ; meta/settings/teams/mistral endpoints contre le backend.
- docs-v3 : cohérence chemins/env, relecture.

## 13. Addendum v4 — fix markdown (tableaux/gras+code), flux de pensée sobre, contexte par agent, outils personnalisés MCP

### 13.1 Fix rendu markdown (bug : backticks littérales dans les cellules de tableau, gras+code cassé)
- Le rendu inline (code span, gras, italique, barré, liens, images) doit s'appliquer **dans toutes les cellules de tableau**, pas seulement hors tableau.
- Ordre inline : code spans `...` EN PREMIER (leur contenu est protégé), puis images, liens, **gras**, *italique*, ~~barré~~ — pour que `**gras + `code`**` fonctionne.
- Ordre global : échapper HTML → extraire les blocs de code (fences, avec placeholders) → rendu bloc (titres, listes, tableaux, blockquote, hr) → rendu inline partout (y compris cellules) → réinjecter les blocs de code (avec highlight sur code échappé).
- Fonction pure testable `renderMarkdownToHtml(text)` ; tests unitaires en node (tableau avec `code` en cellule, **gras+`code`**, etc.).

### 13.2 Flux de pensée sobre (style Hermes images fournies)
- Chaque entrée non-message (effect, reasoning, callback, type inconnu) → **UNE ligne compacte** : icône selon kind/type, label court (`settledVerb settledMessage` || `toolName` || `title` || type), état (spinner animé / ✓ / ✗), chevron, bouton × (dismiss persisté en localStorage `vcw-dismissed`).
- Clic sur la ligne → déplie les détails inline (input en JSON pretty + output stdout/stderr tronqué). Mise à jour live par id conservée (running → completed).
- Plus de grosses cartes séparées. CSS sobre (fond discret, petit texte). Les « Entrée : callback » deviennent des lignes sobres comme les autres.

### 13.3 Contexte des agents (question utilisateur + behavior)
- Rappel documented : profils d'agents = TOML dans `~/.vibe/agents/` (côté vibe) ; l'historique de conversation est stocké par **vibe dans `~/.vibe/`**, indexé par workdir ; notre home applicative = `~/.vibecodeweb`. Les agents managés Mistral ont leur contexte côté Studio (rien en local).
- **Nouveau** : une session créée avec `agent: "<name>"` a pour workdir **`<homeDir>/agents/<name>`** (créé auto, realpath, sous homeDir donc autorisé) → contexte isolé par profil d'agent. Idem pour les membres vibe des équipes (teams.js). Sessions sans agent → homeDir inchangé. Note affichée dans l'UI (section agents locaux).

### 13.4 Outils personnalisés (custom tools) + import/export + pont MCP vers vibe
Contexte : vibe 3.x ne charge PLUS les tools Python de `~/.vibe/tools/` (déprécié, warning au démarrage) ; le point d'extension supporté est **MCP**. On expose donc les outils custom via un petit serveur MCP stdio que vibe lance.
- `src/features/tools.js` : persistance `data/tools.json` (mode 0600). `Tool = {id, name ^[a-z][a-z0-9_]{1,63}$, description, type:'http'|'command', params (JSON schema objet), http?:{method,url,headers?,body?}, command?: string (template {{param}}), enabled, createdAt, updatedAt}`.
  - Routes : `GET /api/tools`, `POST /api/tools`, `PUT /api/tools/:id`, `DELETE /api/tools/:id`, `POST /api/tools/:id/toggle {enabled}`, `GET /api/tools/export` → JSON téléchargeable (Content-Disposition), `POST /api/tools/import {tools:[...]}` → merge par name (remplace existant), `POST /api/tools/install` → enregistre le pont dans vibe : `vibe mcp add vibecodeweb-tools --transport stdio --command <node> <abs>/src/mcp-tools-server.js` (idempotent : si `vibecodeweb-tools` déjà dans GET /api/mcp → ok). Validations : url http(s) uniquement, method ∈ GET|POST|PUT|PATCH|DELETE, params = objet JSON schema valide, command non vide si type=command. Audit. Jamais de secret loggué (headers peut contenir des clés : masqué UI/logs).
- `src/mcp-tools-server.js` (autonome, lancé par vibe) : lit `VIBECODEWEB_DATA_DIR`/tools.json (défaut `<racine>/data/tools.json`). Transport stdio MCP en **NDJSON JSON-RPC** (un message JSON par ligne) : `initialize` → `{protocolVersion, capabilities:{tools:{}}, serverInfo}` ; `notifications/*` et `ping` → ignorer/`{}` ; `tools/list` → tools enabled, nom `vcw_<name>`, `inputSchema` = params ; `tools/call {name, arguments}` → exécute avec substitution `{{param}}` : type http → requête node http(s) (timeout 30 s, url http(s) obligatoire, body template) ; type command → substitution shell-safe (valeur entre single quotes, `'` échappé en `'\''`) puis `spawn('sh',['-c',cmd])`, cwd = homeDir, timeout 30 s. Réponse `{result:{content:[{type:'text',text}], isError?}}`, texte tronqué à 20000 car. Erreurs → isError:true. Boucle readline stdin.
- `server.js` : `POST /api/sessions` avec `agent` non vide → workdir = `<homeDir>/agents/<agent>` (mkdir + realpath + validation allowedDirs). `teams.js` : workdir des membres vibe idem.
- Sécurité : type `command` exécute sur le serveur (comme le bash de vibe) → avertissement affiché à la création dans l'UI + doc.

### 13.5 UI v4 (périmètre `public/`)
- Fix markdown §13.1 dans app.js (+ tests unitaires node de renderMarkdownToHtml).
- Flux de pensée sobre §13.2 (remplace les grosses cartes effect/reasoning par des lignes compactes dépliables + dismiss ×).
- Réglages : nouvelle section « Outils personnalisés » — liste (nom `vcw_*`, type, toggle enabled, éditer, supprimer), boutons « Exporter JSON » / « Importer JSON » (file input) / « (Ré)installer dans vibe » (POST /api/tools/install), formulaire création/édition (nom, description, type, params JSON schema, bloc http method/url/headers/body, bloc command template `{{param}}`), avertissement sécurité type command.
- Note « contexte auto : ~/.vibecodeweb/agents/<nom> » sous la section agents locaux.

### 13.6 Périmètre v4 (disjoint)
- **backend-v4** : `server.js`, `src/core/*`, `src/features/tools.js` (nouveau), `src/mcp-tools-server.js` (nouveau), `src/features/teams.js` (workdir membre), `.env.example` si besoin.
- **frontend-v4** : `public/*` uniquement.
- **docs-v4** : `README.md`, `docs/DEPLOY.md`, `deploy/*` (custom tools + pont MCP, contexte agents, note tools Python dépréciés, sécurité type command, export/import).

### 13.7 Vérification exigée v4
- backend-v4 : node --check ; **test du pont MCP à la main** : `node src/mcp-tools-server.js` avec VIBECODEWEB_DATA_DIR=/tmp/... , envoyer sur stdin `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}`, `tools/list`, `tools/call` (tool http vers un mini serveur local, et tool command `echo {{x}}`) → lire stdout NDJSON ; tools CRUD/import/export/toggle via curl ; `install` testé avec HOME jetable (`HOME=/tmp/vcw-home vibe mcp add …` via le endpoint avec env? le endpoint utilise le vibe du process — pour ne pas polluer la vraie config, tester la commande `vibe mcp add` avec HOME=/tmp jetable séparément et vérifier l'install endpoint en mockant ou en acceptant l'ajout sur la vraie config puis `vibe mcp remove`) ; session avec agent → workdir `<homeDir>/agents/<agent>` vérifié ; teams membre workdir idem.
- frontend-v4 : node --check ; tests node du renderer (cas bug) ; grep croisés ids/classes ; négatifs sécurité (innerHTML hors code échappé, etc.) ; serveur réel : statiques 200 + CSP ; routes /api/tools contre le backend.
- docs-v4 : cohérence.

## 14. Addendum v5 — refonte UI « le vent », navigation resserrée, chat d'équipe

### 14.1 Navigation (périmètre `public/` uniquement)
- Le bandeau n'a plus d'onglets : marque + badge modèle + roue ⚙ (→ `#/settings`) + déconnexion.
- La sidebar porte un bouton à deux états **Chat / Bots** en tête (remplace les anciens onglets
  Projets/Agents du bandeau) : « Chat » affiche agents/projets/conversations (inchangé) ;
  « Bots » affiche une liste d'agents (chat 1:1 rapide, même mécanique que la section Agents de
  Chat) et la liste des équipes (« Salles »). Le mode de la sidebar est **indépendant du hash** une
  fois l'app démarrée (sticky, changé uniquement par les deux boutons) — un clic sur un agent
  depuis Bots navigue vers `#/chat` pour afficher le fil, sans faire basculer la sidebar vers Chat.
- Page Agents : reliée à Réglages (bouton « Gérer les agents → » dans Réglages, bouton « ← Réglages »
  dans Agents) plutôt que présente dans le bandeau ; route `#/agents` inchangée.
- Scoping projet (chat) : la bascule « quitter le projet » n'est plus un badge `×` noyé parmi les
  badges de session — nouvelle barre dédiée au-dessus du titre de conversation (nom du projet,
  lien « Contexte du projet → », bouton texte « Quitter le projet »).
- Journal d'audit : Réglages n'affiche plus que les dernières entrées (`?limit=20`) + lien
  « Voir tous les logs → » vers une page dédiée `#/audit` (jusqu'à 1000 entrées, même backend).

### 14.2 Chat d'équipe (teams) : composer + endpoint `POST /api/teams/:id/messages`
- Avant : une équipe n'avait que Lancer/Stop sur une tâche fixée à la création — impossible
  d'envoyer un message une fois la conversation démarrée.
- Nouveau : `POST /api/teams/:id/messages` `{text}` → ajoute une entrée
  `{ts, memberIndex:-1, label:'Vous', text}` au transcript (diffusée en SSE `team-entry` comme les
  autres), **puis démarre un run si aucun n'est actif** (`startTeamRun`) ; si un run est déjà actif,
  l'entrée est simplement lue par les membres à leur prochain tour (`buildPrompt` relit
  `team.transcript` à chaque appel, pas de redémarrage nécessaire). Validation : `text` non vide,
  ≤ 20000 car. Audit `team.message` (jamais le contenu). `#team-view` a maintenant un composer
  (même pattern Entrée/Maj+Entrée que le chat 1:1) ; le frontend distingue `memberIndex === -1`
  (auteur = l'utilisateur) des entrées de membres (`memberIndex % 8` → couleur).

### 14.3 Périmètre v5
- **backend-v5** : `src/features/teams.js` (nouvelle route `/messages` uniquement).
- **frontend-v5** : `public/*` (navigation, barre de scoping projet, page audit dédiée, composer
  d'équipe, polices auto-hébergées dans `public/fonts/`).

### 14.4 Vérification exigée v5
- backend-v5 : node --check ; `POST /api/teams/:id/messages` testé via curl (entrée ajoutée au
  transcript, SSE `team-entry` reçu, run démarré si idle, pas de doublon de run si déjà actif).
- frontend-v5 : node --check ; grep croisés ids/classes (`byId`, `$$`) contre `index.html` ; serveur
  réel : statiques 200 (CSS/JS/polices) ; routes `#/chat #/bots(via sidebar) #/teams #/agents
  #/settings #/audit` navigables.

## 15. Addendum v6 — « + » projet dans la sidebar, salles d'équipe vivantes (mentions), page projet (discussions / contexte / fichiers)

Trois blocs en parallèle, **périmètres de fichiers disjoints** (voir §15.3). Lire ce §15 en entier
avant de commencer. Règles communes §1/§5 inchangées (zéro dépendance, vanilla, un seul `innerHTML`
dans `renderMarkdown`, `textContent` partout ailleurs, délégation `data-action`, audit des mutations,
realpath + contrôle de préfixe, écritures atomiques 0600, jamais de secret loggué).

### 15.1 Bloc A — sidebar « + » projet + modale « Nouveau projet » (point 1)

Objectifs :
- Ajouter un bouton **« + »** (`#project-add-btn`, classe `side-add`) dans le `.side-head` de la
  section **Projets** de la sidebar (`public/index.html`, `<aside id="sidebar">`), à côté du
  `<span class="side-title">Projets</span>`. Clic → ouvre une **modale « Nouveau projet »**
  `#project-modal` (pattern identique à `#conv-modal` : backdrop cliquable, bouton close,
  fermeture Échap, `role="dialog" aria-modal="true"`).
- La modale `#project-modal` est placée dans `#app`, **après `#layout`** (frère des vues, donc
  visible quel que soit le hash — le mode sidebar est indépendant du hash). Le `form#project-form`
  (avec TOUS ses champs actuels : `#project-name`, `#project-description`, `#project-objective`,
  `#project-deliverable`, `#project-members`, `#project-default-profile`, `#project-create`) est
  **déplacé** de `#project-list-view` vers `#project-modal-card`. Les ids ne changent pas → le
  listener existant `#project-form submit → onProjectSubmit` continue de fonctionner.
- **En mode Bots, plus de création de projet** : le bouton `#project-add-btn` est masqué par CSS
  (`#sidebar.mode-bots #project-add-btn { display:none }`), et `#/teams` (page principale du mode
  Bots) n'affiche plus aucun formulaire de création de projet (il est dans la modale, ouverte
  uniquement depuis le mode Chat). La liste des projets (`#project-cards`) reste visible en mode Bots.
- Fonctions : `openProjectModal()` / `closeProjectModal()` (function declarations, section
  sidebar d'app.js ~391–731). `closeProjectModal()` doit être appelable depuis le bloc C.
- Le bloc C fera appel à `closeProjectModal()` dans `onProjectSubmit` après succès.

### 15.2 Bloc B — salles d'équipe vivantes : membres hors du titre, indicateur de travail, mentions @agent (point 2)

Backend (`src/features/teams.js`, périmètre exclusif du bloc B) :
- **Nouveaux événements SSE** sur `GET /api/teams/:id/stream` :
  - `team-member-start` → `{ runId, memberIndex, label }` émis juste avant d'appeler un membre ;
  - `team-member-end` → `{ runId, memberIndex, label, ok }` émis juste après sa réponse.
  - `team-entry` gagne un champ optionnel `mentions: string[]` (handles trouvés dans le texte).
- **Mentions** : handle d'un membre = `kind==='vibe' ? member.agent : (member.name || member.agentId)`.
  Regex `/@([A-Za-z0-9_-]{1,64})/g` sur chaque nouveau message (agent ou humain). Quand un message
  mentionne `@handle` d'un membre, ce membre **parle ensuite en priorité** (file `mentionQueue`
  de memberIndex, dédupliquée, ordre d'apparition). Sinon, round-robin classique. Chaque parole
  d'un membre = 1 tour ; `maxRounds` = nb max de tours au total. `[TERMINÉ]` → done (inchangé).
  `POST /api/teams/:id/messages` avec un `@handle` → la file est initialisée avec ces mentions au
  prochain run (l'entrée « Vous » reste `memberIndex:-1`).
- `buildPrompt` inclut la liste des handles : `Membres : @neo (neo), @trinity (trinity). Pour
  adresser la parole à un membre, écris @handle dans ta réponse ; il répondra juste après.`
- Audit inchangé (jamais le contenu des messages).

Frontend (app.js section équipes ~1958–2323 + section markdown ~1134–1403 ; index.html `#team-view`
uniquement) :
- **Membres hors du titre** : `#team-members-view` reste une rangée dédiée SOUS le `.team-head`,
  mais le header doit rester compact : corriger le débordement du titre (`.team-head-info h2` :
  `overflow-wrap:anywhere`, ellipsis si besoin). Les badges membres portent `data-member-index="i"`.
- **Indicateur de travail** : sur `team-member-start`, le badge du membre gagne la classe `working`
  (⟳ animé) ; sur `team-member-end`, on la retire. Un indicateur « <label> écrit… » peut être ajouté
  en tête du transcript (`#team-typing`).
- **Mentions rendues** : dans `renderInlineHtml` (section markdown), ajouter EN DERNIER dans
  `INLINE_RE` l'alternative `(?<![A-Za-z0-9_@])@([A-Za-z0-9_-]{1,64})` → `<span class="mention">@x</span>`
  (ne pas casser les tests VCW-MD existants). Clic sur un badge membre → insère `@handle ` dans
  `#team-composer-input` (optionnel mais souhaité).
- Le composer équipe (`#team-composer`) existe déjà — l'utilisateur peut tagger `@agent` directement.

### 15.3 Bloc C — page projet : discussions, instructions (contexte), fichiers (point 3)

Backend (`src/features/projects.js`, périmètre exclusif du bloc C) — nouvelles routes :
- `GET /api/projects/:id/files` → `200 { files:[{ name, size, mtime, reserved }] }` : liste
  **récursive** (profondeur ≤ 6) des fichiers réguliers du dossier projet, `name` = chemin relatif
  POSIX depuis la racine du projet, trié. `reserved:true` pour `AGENTS.md`, `TODO.md`, `DONE.md`,
  `project.json`.
- `POST /api/projects/:id/files` body `{ name, content }` → crée/écrase un fichier texte.
  Validations : `name` chemin relatif, chaque segment `^[A-Za-z0-9_.-]{1,80}$`, pas de `..`,
  profondeur ≤ 4, realpath (du parent) strictement sous le realpath du dossier projet,
  `name !== 'project.json'`, `content` string ≤ 400 000 car. Écriture atomique 0600 (`writeAtomic`).
  → `200 { file:{ name, size, mtime } }`. Audit `project.file.upload` (name + taille, jamais le contenu).
- `GET /api/projects/:id/file?path=<rel>` → `200 { name, size, content }` (prévisualisation ;
  si size > 1 000 000 → 400 `file_too_large`). realpath check identique.
- `DELETE /api/projects/:id/file?path=<rel>` → `200 { ok:true }` ; interdit pour `project.json`
  (400). Audit `project.file.delete`.
- Toutes ces routes passent par le kit `wrap` (auth + CSRF + audit) comme les autres.

Frontend (app.js section projets ~2323–2594 ; index.html `#project-view` + en-tête de
`#project-list-view` SANS toucher au `form#project-form` géré par le bloc A) :
- **Onglets dans `#project-view`** : `#project-tabs` avec 3 boutons `data-tab="convs|context|files"`
  et 3 panneaux `#project-tab-convs` (contient `#project-conv-list` existant, enrichi), 
  `#project-tab-context` (le panel d'édition existant : champs + `#project-ctx-agents/todo/done` =
  instructions du projet = AGENTS.md du dossier), `#project-tab-files` (nouveau).
- **3.1 Discussions** : le bouton « Ouvrir » d'une carte projet (`renderProjectCards`, data-action
  `open`) appelle désormais `openProject(id)` (la page du projet, onglet convs) au lieu de
  `enterProjectChat`. Un bouton « Entrer dans le chat du projet » (`#project-enter-chat`) appelle
  `enterProjectChat(id)`. La sidebar (dossiers dépliables → `enterProjectChat`) reste inchangée.
- **3.3 Fichiers** : panneau `#project-tab-files` avec input file `#project-file-upload` (multiple,
  fichiers texte ≤ 400 Ko, lus via `FileReader.readAsText` puis `POST /api/projects/:id/files`
  `{name: file.name, content}`), liste `#project-file-list` (`GET .../files`, boutons prévisualiser
  → `GET .../file?path=` dans `#project-file-preview`, supprimer → `DELETE .../file?path=`).
  Rafraîchir la liste après chaque opération. Les fichiers uploadés vivent dans le dossier du projet
  = workdir des sessions du projet → accessibles à vibe (read_file…) dans chaque prompt.

### 15.4 Périmètres de fichiers (disjoints — ne sortir sous aucun prétexte)

| Bloc | Fichiers / zones exactes |
|---|---|
| A sidebar-projets | `public/index.html` : `<aside id="sidebar">` + retrait du `form#project-form` de `#project-list-view` + ajout de `#project-modal` après `#layout` dans `#app`. `public/app.js` : lignes ~391–731 (routeur/sidebar/modale conv) + `wireEvents()` (~3537–3673, RÉSERVÉ à A) uniquement. `public/style.css` : insérer avant `/* ---------- zone principale ---------- */` (`.side-add`, `#project-add-btn`, règle mode-bots) et avant `/* ---------- composer` (styles `#project-modal`). |
| B teams-chat | `src/features/teams.js` (tout). `public/app.js` : section markdown ~1134–1403 + section équipes ~1958–2323 uniquement (listeners top-level dans cette section, JAMAIS dans `wireEvents`). `public/index.html` : `#team-view` uniquement. `public/style.css` : insérer avant `/* ---------- vue agents ---------- */`. |
| C projets-page | `src/features/projects.js` (tout). `public/app.js` : section projets ~2323–2594 uniquement (listeners top-level dans cette section). `public/index.html` : en-tête de `#project-list-view` (`h2`, `p`, `#project-cards` — PAS le `form#project-form`) + `#project-view` tout entier. `public/style.css` : insérer avant `/* ---------- réglages : lien vers Agents`. |

Règles de non-conflit : chaque bloc pose ses `addEventListener` en top-level de SA section d'app.js
(le module est exécuté après le DOM, comme `wireEvents`) ; seul le bloc A édite `wireEvents()`.
Ne jamais renommer un id/classe existant (grep croisé exigé). `state` (lignes ~92–133) est en
lecture seule pour B et C : gardez votre état local dans une `const` de votre section.

### 15.5 Vérification exigée de chaque bloc

- `node --check` sur chaque JS modifié. Grep croisés `byId('…')` / `$$('…')` / `data-action` /
  `dataset.` d'app.js contre les ids/classes de index.html et style.css.
- Bloc B : démarrer le serveur (token de test) et vérifier via `curl` : création d'équipe,
  `POST /:id/messages` avec `@handle`, `curl -N /api/teams/:id/stream` pendant un run → présence
  de `team-member-start` / `team-member-end` / `team-entry` avec `mentions`.
- Bloc C : `curl` `GET /api/projects`, `POST /api/projects`, `GET /:id/files`, `POST /:id/files`
  (upload), `GET /:id/file?path=…`, `DELETE /:id/file?path=…` (vérifier 400 sur `..` et sur
  `project.json`), `PUT /:id` inchangé.
- Bloc A : statiques 200, grep des ids de la modale, règle CSS mode-bots présente.
- Aucun secret loggué ; audit présent sur chaque mutation ; `X-Requested-With` toujours requis
  (déjà géré par `wrap`/`api`).

## 16. Addendum v7 — runs fantômes au boot, pièces jointes, skills préchargées, chat d'équipe auto par projet, « + » agent, nav/SSE fixes, reasoning ACP cumulé

Même règles §1/§5. Trois blocs parallèles, périmètres disjoints (§16.4). Ne jamais renommer un
id/classe existant. Un seul `innerHTML` (renderMarkdown). Listeners : seul le bloc E édite
`wireEvents()` ; D et F posent leurs listeners en top-level de LEUR section d'app.js (jamais dans
`wireEvents`), ou backend pur pour D.

### 16.1 Bloc D — backend core (`server.js`, `src/core/store.js`, `src/core/vibe.js`, `src/core/vibe-acp.js` uniquement)

1. **Runs fantômes au boot** : dans `server.js`, juste après `createStore(...)`, nettoyer :
   pour chaque session avec `activeRunId` → `activeRunId = null`, `saveSession`, compter ;
   idem teams (`activeRunId=null`, et si `status==='running'` → `status='stopped'`), `saveTeam`.
   Logger `INFO runs actifs perdus au redémarrage: N`. (Les process fils meurent avec le serveur,
   les `activeRunId` persistés devenaient fantômes → UI bloquée « run en cours » impossible à stopper.)
2. **Pièces jointes de session** : nouvelle route core
   `POST /api/sessions/:id/attachments` body `{name, content}` → écrit le fichier DANS
   `session.workdir` (realpath du parent strictement sous realpath de `session.workdir`, `name`
   segments `^[A-Za-z0-9_.-]{1,80}$`, pas de `..`, pas de chemin absolu/backslash, profondeur ≤ 4,
   `content` string ≤ 400 000 car., écriture atomique tmp+rename mode 0600) → `200 {file:{name,size,path}}`.
   404 session inconnue, validations → 400. Audit `session.attachment` (name + taille, JAMAIS le
   contenu). La route passe par l'enveloppe `api()` (auth + X-Requested-With + audit).
3. **Skills préchargées au démarrage d'une session** : au premier run d'une session
   (`!session.vibeSessionId`), lire les skills activées :
   - si `session.profile` : `<homeDir>/profiles/<profile>/profile.toml` → champ `skills` (array) ;
   - sinon si `session.agent` : `~/.vibe/agents/<agent>.toml` → `enabled_skills` (array) ;
   - lire chaque `~/.vibe/skills/<name>/SKILL.md` (puis `~/.agents/skills/<name>/SKILL.md` en repli),
   - et préfixer le prompt utilisateur d'un bloc :
     `# Skills préchargées pour cette session\n\n## <name>\n\n<contenu SKILL.md>`
     (tronqué à 8 000 car. par skill, max 10 skills, dans l'ordre). À faire dans `vibe.js`
     (`buildArgs`/`startRun`) ET dans `vibe-acp.js` (premier `session/prompt` d'une session neuve).
   Ne JAMAIS logger le contenu des skills (juste les noms + nb). Si aucun skill → prompt inchangé.
4. **Reasoning ACP cumulé** (`vibe-acp.js`, `handleUpdate` case `agent_thought_chunk`) : id STABLE
   par run (`acp-reasoning-<runId>` au lieu de `acp-th-<messageId>` qui fragmentait les lignes de
   pensée en « L'utilisateur me », « Les outils »…) avec texte CUMULÉ via `run.acc` (même mécanisme
   que `agent_message_chunk`). Idem si des `tool_call` updates arrivent par morceaux : id stable par
   toolCallId, entrée mise à jour par id (pas une nouvelle ligne par chunk).

### 16.2 Bloc E — frontend chat/nav/composer/sidebar (`public/app.js` sections ~391–731, 492–559, 914–995, 1879–1958 + `wireEvents()` RÉSERVÉ à E ; `public/index.html` : sidebar + `#chat-view` + modale agent après `#layout` ; `public/style.css` : insérer avant `/* ---------- zone principale ---------- */` et avant `/* ---------- composer`)

1. **Fix navigation** : tout clic qui appelle `selectSession(...)` (notamment `onSessionListClick`,
   et les enfants `session` de `onProjectSidebarClick`) doit ENSURE `#/chat` :
   `if (location.hash !== '#/chat') location.hash = '#/chat'; else route();` après sélection.
   (Bug : depuis Réglages, cliquer sur une discussion ne changeait pas de page.)
2. **Fix resync SSE** : dans `openStream`, gestionnaire `error` SANS `ev.data` (connexion perdue,
   EventSource tente de se reconnecter) → appeler `refreshSessionQuiet()` (resync `activeRunId`
   depuis le serveur) ; si l'API échoue (status 0, serveur down) → `setBusy(false)` +
   `banner('Serveur inaccessible — le run en cours a pu être interrompu.', true)`.
   Ne PAS setBusy(false) sur une simple reconnexion transitoire si le serveur répond et que
   `activeRunId` est encore là.
3. **Pièce jointe dans le composer** : dans `#chat-view` `.composer-pill`, ajouter un bouton
   `#composer-attach` (＋, title « Joindre un fichier ») + `<input type="file" id="composer-file" multiple hidden>`
   + un conteneur `#composer-attachments` (chips avec nom + ✕). Flux : sélection de fichiers →
   `FileReader.readAsText` (texte uniquement, ≤ 400 Ko chacun, sinon banner) →
   `POST /api/sessions/<id>/attachments {name, content}` → chip ajoutée (ou remplacée si même nom).
   À l'envoi (`onSend`) : si chips présentes, append au texte :
   `\n\n[Pièces jointes déposées dans le workdir de la session : <noms…>]` puis vider les chips.
   Les fichiers sont écrits dans le workdir → l'agent y accède via read_file.
4. **« + » Agents** : bouton `#agent-add-btn` (classe `side-add`) dans le `.side-head` « Agents »
   de `.sidebar-chat` (PAS dans `.sidebar-bots`) → modale `#agent-modal` (après `#layout`, pattern
   `#project-modal`) avec champs `#agent-new-name`, `#agent-new-display`, `#agent-new-description`
   + submit → `POST /api/profiles {name, displayName, description}` → fermer modale, `loadAgents()`
   (et profils), `location.hash = '#/agents'`. Masqué en mode bots :
   `#sidebar.mode-bots #agent-add-btn { display:none }`.
   `openAgentModal()`/`closeAgentModal()` dans la section sidebar ; listeners dans `wireEvents()`.

### 16.3 Bloc F — projets/équipes (`src/features/projects.js`, `src/features/teams.js`, `skills/vcw-team-collab/SKILL.md` (NOUVEAU, racine repo), `public/app.js` sections ~1958–2594 uniquement, `public/index.html` : `#team-view` + vues projet, `public/style.css` : insérer avant `/* ---------- vue agents ---------- */`)

1. **Chat d'équipe AUTO à la création du projet** : `POST /api/projects` crée aussi une team
   `{ id, name: '<projet> — équipe', task: objective || 'Discussion du projet', deliverable,
   members: project.members.map(m => ({kind:'vibe', agent:m})), maxRounds: 20, auto: true,
   projectId, projectContext: <AGENTS.md>, projectName, status:'idle', transcript: [], … }`
   (création interne — autoriser 0 membre pour une team auto). Réponse : `201 { project, team }`.
   `PUT /api/projects/:id` : synchroniser la team auto (members, projectContext, deliverable, task
   si objective change) si elle existe. `DELETE /api/projects/:id` supprime déjà les teams liées.
2. **« Chat du projet » = cette team auto** : frontend — `#project-enter-chat` et le clic sur un
   dossier projet (`.folder-head` dans `onProjectSidebarClick`) ouvrent `openTeam(teamAuto)`
   (team avec `auto:true` et `projectId`) au lieu de `enterProjectChat`.
   **Fix bug** : `enterProjectChat(id)` ne doit plus sélectionner une session HORS projet :
   poser `state.currentSessionId = null` avant `loadChatView()` pour que `loadSessions` prenne la
   plus récente DU projet (pool projet), ou ouvrir la team auto si elle existe.
3. **Réflexion en continu des membres** (`teams.js`) : pendant `runVibeMember`, broadcaster chaque
   entrée NDJSON parsée en live : nouvel event SSE `team-member-entry`
   `{ runId, memberIndex, label, entry }` (en plus de `team-member-start/end`). Le frontend
   (section équipes) affiche ces entrées dans `#team-transcript` comme des lignes de pensée du
   membre (réutiliser le rendu thought-line, dédup par `entry.id`, préfixe de clé
   `tm:<runId>:<entry.id>`), suivies de l'entrée finale `team-entry` à la clôture du tour.
   → on voit l'agent réfléchir/outiller en direct, pas seulement sa réponse finale.
4. **Skill embarquée `vcw-team-collab`** : créer `skills/vcw-team-collab/SKILL.md` (racine repo)
   documentant la collaboration d'équipe : mentionner `@handle` d'un collègue pour lui passer la
   parole (il répond juste après), `[TERMINÉ]` pour conclure, le contexte projet est dans AGENTS.md,
   etc. `teams.js` lit ce fichier à chaque run (chemin `<repo>/skills/vcw-team-collab/SKILL.md`,
   tronqué à 10 000 car.) et le préfixe dans `buildPrompt` (section « Collaboration d'équipe »)
   pour que chaque membre sache comment appeler un collègue — même sans skill cochée.

### 16.4 Périmètres (disjoints)

| Bloc | Fichiers |
|---|---|
| D backend-core | `server.js`, `src/core/store.js`, `src/core/vibe.js`, `src/core/vibe-acp.js` UNIQUEMENT |
| E frontend-chat | `public/app.js` (sections ~391–731, 492–559, 914–995, 1879–1958 + `wireEvents()` réservé), `public/index.html` (sidebar, `#chat-view`, modale `#agent-modal` après `#layout`), `public/style.css` (avant « zone principale » et avant « composer ») |
| F projets/équipes | `src/features/projects.js`, `src/features/teams.js`, `skills/vcw-team-collab/SKILL.md` (nouveau), `public/app.js` (sections ~1958–2594 UNIQUEMENT), `public/index.html` (`#team-view` + vues projet), `public/style.css` (avant « vue agents ») |

### 16.5 Vérification exigée

- `node --check` tous les JS modifiés ; grep croisés ids/classes app.js ↔ index.html ↔ style.css.
- D : serveur de test — tuer le serveur pendant un run simulé, redémarrer → `GET /api/sessions/:id`
  montre `activeRunId:null` ; `POST /:id/attachments` OK + rejets (`..`, >400 Ko, hors workdir) ;
  premier run d'une session avec agent ayant des skills → le spawn loggue les noms de skills
  (pas le contenu) ; ACP : reasoning cumulé en UNE entrée par run.
- E : clic sur une discussion depuis `#/settings` → navigue vers `#/chat` ; SSE coupé → resync ;
  upload PJ via curl + UI ; modale agent → POST /api/profiles 201.
- F : POST /api/projects → réponse contient `team` auto ; PUT membres → team auto sync ; SSE run équipe
  → `team-member-entry` présents ; prompt membre contient le skill vcw-team-collab.

## 17. Addendum v8 — parité Hermes : tâches planifiées (cron), gestionnaire de skills, recherche/export de sessions

Mêmes règles §1/§5. Le chargeur de features (`src/core/features.js`) est **inchangé** : auto-load de
tous les `src/features/*.js` (ordre alphabétique) — `cron.js` et `skills.js` s'enregistrent seuls via
`register(ctx)`.

### 17.1 Tâches planifiées (cron) — `src/features/cron.js` + `src/core/cron.js`

**Modèle `Job`** :
```
Job = { id (uuid), name, prompt,
        schedule: { kind:'interval', everySec } | { kind:'cron', expr },
        sessionId: string|null, workdir?, agent?, profile?, model?, approvalPolicy?,
        enabled: bool,
        createdAt, updatedAt,                    // ISO
        nextRunAt: ms|null,                      // champ brut pour le scheduler
        nextRunAtIso,                            // dérivé, ajouté aux réponses API
        lastRunAt: ISO|null, lastRunId, lastStatus: 'running'|'error'|null, lastError, runCount }
```

- **Persistance** : `data/cron.json` (`{ jobs:[…] }`), mode **0600**, écriture **atomique tmp+rename**
  (`cron.json.tmp-<uuid>` puis `renameSync`).
- **Scheduler** : tick toutes les **10 s** (`setInterval` **unref** + garde de réentrance), exécute
  séquentiellement les jobs `enabled` dont `nextRunAt <= now`. **Au boot**, le `nextRunAt` des jobs
  actifs sans échéance valide est recalculé (`nextRunFor`) et persisté une fois.
- **Livraison** : dans la session liée (`job.sessionId`) si elle existe, sinon dans une **session dédiée**
  « `cron: <name>` » (recherchée/créée par `session.cronJobId === job.id`, même shape que
  `POST /api/sessions`). Workdir de la session auto : profil → `<homeDir>/profiles/<profile>/context`,
  agent → `<homeDir>/agents/<agent>`, sinon `job.workdir` validé, défaut homeDir.
- **`{{now}}`** dans le prompt = horodatage ISO du run (jamais loggué).
- **409** si un run est déjà actif sur la session cible (déclenchement manuel) ; en automatique, le
  run est **reporté de +60 s** (`nextRunAt = now + 60 000`) sans erreur.
- **Routes** (kit `wrap` de mcp.js : auth + CSRF + audit) :
  - `GET /api/cron` → `200 { jobs:[…] }`
  - `POST /api/cron` body `{name, prompt, schedule, sessionId?, workdir?, agent?, profile?, model?, approvalPolicy?, enabled?}` → `201 { job }`
  - `GET /api/cron/:id` → `200 { job }`
  - `PUT /api/cron/:id` (champs **partiels** ; si `schedule`/`enabled` change → `nextRunAt` recalculé) → `200 { job }`
  - `DELETE /api/cron/:id` → `200 { ok:true }`
  - `POST /api/cron/:id/toggle` → `200 { job }`
  - `POST /api/cron/:id/run` → `202 { runId, sessionId, job }` (manuel, même si `disabled`)
  - Erreurs : `400 bad_request` (champ invalide, id invalide, `sessionId` inconnu, workdir hors
    racines, prompt > 20 000 car., max 200 jobs), `404 not_found` (job inconnu), `409 conflict`
    (run actif sur la session cible).
- **Parseur cron** (`src/core/cron.js`, fonctions pures, aucune I/O) : **5 champs** (min heure jour-mois
  mois jour-semaine), `*`, `*/n`, plages `a-b`, listes `a,b,c`, noms `jan..dec` / `sun..sat`,
  **7 = dimanche = 0**, règle **vixie** (dom ET dow restreints → OU ; sinon ET), prochain run
  strictement après `fromMs`, **cap 5 ans → `null`** (ex. 31 février). `interval.everySec` =
  entier **30..31 536 000** (1 an).

### 17.2 Gestionnaire de skills — `src/features/skills.js` + `src/core/skillsmd.js`

- **Format** `SKILL.md` = frontmatter `---\nname: …\ndescription: …\n---` + corps markdown
  (`buildSkillMd` / `parseSkillMd`, fonctions pures ; frontmatter optionnel à la lecture).
- **Bases** : `~/.vibe/skills/<name>/SKILL.md` (**inscriptible**) et `~/.agents/skills/<name>/SKILL.md`
  (**lecture seule → 403** en écriture/suppression).
- **Routes** : `GET /api/skills` → `{ skills:[…] }` (déjà assuré par `profiles.js`, sélecteur UI) ;
  CRUD dans `skills.js` :
  - `POST /api/skills` body `{name, description?, content}` → `201 { skill }`, **`409` si le nom existe déjà** ;
  - `GET /api/skills/:name` → `{ skill:{ name, description, path, scope, writable, content, mtime } }` (`404` sinon) ;
  - `PUT /api/skills/:name` body `{description?, content?}` → `200 { skill }` (`403` si scope lecture seule) ;
  - `DELETE /api/skills/:name` → `200 { ok:true }` (`403` si scope lecture seule ; supprime le dossier).
- **Sécurité** : `name` validé `^[a-z0-9][a-z0-9-]{0,63}$` (`RE_SKILL_NAME`), realpath + **contrôle de
  préfixe** sous la racine skills (dossier hors racine ignoré), écriture **atomique tmp+rename**,
  tailles plafonnées (description ≤ 1 024 car., content ≤ 100 000 car., lecture fichier ≤ 200 000 car.).

### 17.3 Recherche / export de sessions — `src/core/search.js` + `server.js` (2 routes)

- `GET /api/sessions/search?q=` — **enregistrée AVANT** `GET /api/sessions/:id` (le routeur prend la
  1ʳᵉ route qui match ; « search » validerait sinon RE_ID comme id de session). `q` ≥ **2 caractères**
  sinon `400 bad_request`. Réponse `{ q, totalSessions, hits:[{ sessionId, title, kind, profile,
  projectId, ts, snippet }] }`, **max 20 hits** (`SEARCH_MAX_HITS`), recherche insensible à la casse
  sur le JSON de chaque entry, snippet = 120 car. avant / 240 après le match. **Audit = longueur de
  `q` uniquement** (`len:N`), jamais la requête elle-même.
- `GET /api/sessions/:id/export?format=json|md` — **pièce jointe** (`Content-Disposition: attachment;
  filename="session-<titre>.json|.md"`, `Cache-Control: no-store`) : `json` = `{ exportedAt, session }`
  (session complète avec `entries`) ; `md` = transcript **user/assistant uniquement** via
  `sessionToMarkdown` (`src/core/search.js`).

### 17.4 Outils MCP natifs ajoutés — `src/mcp-tools-server.js` (`NATIVE_TOOLS`)

À côté des outils custom `vcw_<name>`, le pont expose des outils natifs résolus côté serveur (aucun
secret loggué) : `vcw_sessions_search` `{q}`, `vcw_profile_memory` `{name}`, `vcw_profiles_list`,
`vcw_memory_write` `{profile, content}` — plus les **3 nouveaux (v8)** :
- `vcw_skills_list` — catalogue des skills (`~/.vibe/skills`, `~/.agents/skills`) avec description ;
- `vcw_skills_read` `{name}` — contenu complet du SKILL.md d'une skill ;
- `vcw_cron_list` — liste des tâches planifiées (`data/cron.json`) : planning, prochaine exécution,
  dernier run, prompt tronqué — **lecture seule** ; la gestion cron se fait via l'API web `/api/cron`.

### 17.5 Sécurité v8

- Audit cron = **`id:name` du job uniquement, jamais le prompt** (`cron.run` loggue
  `manual:<runId>` / `auto:<runId>`) ; `lastError` tronqué à 300 car.
- Ids de path validés `RE_ID` (`^[A-Za-z0-9_-]{1,64}$`, exporté par `src/features/mcp.js`).
- `workdir` d'un job validé contre `allowedDirs` (existe, répertoire, **realpath + préfixe**).
- Tailles plafonnées : prompt ≤ 20 000 car., model ≤ 100 car., max 200 jobs.

### 17.6 Périmètre v8

- **Nouveaux** : `src/core/cron.js`, `src/core/skillsmd.js`, `src/core/search.js`,
  `src/features/cron.js`, `src/features/skills.js`, `tests/v8.test.js`.
- **Modifiés** : `server.js` (2 routes : `/api/sessions/search`, `/api/sessions/:id/export`),
  `src/mcp-tools-server.js` (3 outils natifs : `vcw_skills_list`, `vcw_skills_read`, `vcw_cron_list`).
- Chargeur de features inchangé (auto-load alphabétique).

### 17.7 Vérification exigée v8

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → `tests/v8.test.js` :
  27 tests (parseur cron 5 champs + noms + vixie + cap 5 ans, `parseSchedule` 30..31 536 000,
  skillsmd aller-retour, search q ≥ 2 / max 20 + `sessionToMarkdown` user/assistant uniquement).

## 18. Addendum v8 §18 — gateway Telegram (façon Hermes), import de sessions, sync de skills git

### 18.1 Gateway Telegram — `src/features/gateway.js` (nouveau, auto-chargée)

Le serveur **sort** vers l'API Telegram en polling (`getUpdates`) — **aucun webhook entrant**, donc
compatible avec le déploiement contractuel (bind `127.0.0.1` + reverse proxy TLS) :

- Env : `TELEGRAM_BOT_TOKEN` (secret : jamais persisté, jamais loggué/audité, **retiré de l'env des
  process fils** par `sanitizedChildEnv` — CWE-526), `VIBECODEWEB_TELEGRAM_API_BASE` (défaut
  `https://api.telegram.org`, surchargeable pour tests/mock ; http(s) sans credentials validé au boot),
  `VIBECODEWEB_GATEWAY_POLL_SEC` (défaut 5, min 1, max 3600).
- Persistance : `data/gateway.json` (0600, atomique) = `{ telegram:{ enabled, lastUpdateId, chats } }`,
  `chats = { "<chatId>": { sessionId, title, createdAt } }`. `chatId` validé `^-?\d{1,19}$`.
- Chaque chat est mappé vers une **session Skiron** (créée auto, titre `telegram: <label>`,
  workdir = homeDir, champ `session.gateway = 'telegram'`) : message entrant → run vibe sur la session
  (file d'attente en mémoire par chat si un run est actif) ; à la fin du run (**hook
  `vibe.onRunFinished`**) la dernière réponse assistant (`entryRole==='assistant'` + `entryText`,
  tronquée à 4096 car.) est envoyée via `sendMessage`. `/start` → message d'accueil, pas de run.
- Client HTTP : `node:http/https` uniquement (pas de fetch, comme `mistral.js`), timeout 30 s,
  le token est dans le **path** de l'URL (`/bot<token>/<method>`) — cette URL n'est **jamais logguée**.
- Messages entrants tronqués à 20 000 car. ; **audit = `len:N` / chatId, jamais le contenu**.
- Routes : `GET /api/gateway/status` → `{ telegram:{ configured, enabled, polling, chats, lastUpdateId } }` ;
  `POST /api/gateway/telegram/toggle {enabled}` (503 `not_configured` si pas de token) ;
  `GET /api/gateway/telegram/chats` ; `POST /api/gateway/telegram/chats {chatId, sessionId?}` → 201
  (session existante validée, ou créée) ; `DELETE /api/gateway/telegram/chats/:chatId` (unlink, la session
  est conservée) ; `POST /api/gateway/telegram/test {chatId, text}` → 202 (simule un message entrant).
- Poller : `setInterval` unref + garde de réentrance ; `lastUpdateId` persisté (offset = last+1).

### 18.2 Import de sessions — `server.js` (1 route)

- `POST /api/sessions/import` — body = export de `GET /api/sessions/:id/export?format=json`
  (`{ exportedAt, session }`) ou session nue. **Nouvel `id`** (uuid), `vibeSessionId` remis à `null`
  (la session repart à neuf côté vibe), `activeRunId` à `null`, `workdir` **revalidé** contre
  `allowedDirs` (realpath + préfixe), `profile`/`projectId` doivent exister sur ce serveur,
  `mistralAgentId` validé `^ag_…$` si `kind:'mistral'`, `approvalPolicy` whitelist, `entries` =
  objets uniquement, ≤ 5000 entries et ≤ 2 Mo sérialisées sinon 400. → `201 { session }`, audit
  `session.import` (`kind` + nombre d'entries).

### 18.3 Sync de skills depuis un dépôt git — `src/features/skills.js` (1 route)

- `POST /api/skills/sync { url }` (façon « hermes skills sync ») : `url` validée (`https:` ou `file:`,
  **pas de credentials** `user:pass@`), puis `git clone --depth 1 <url> <tmp>` (**args en tableau**,
  jamais de shell string, env assaini, timeout 90 s). Scan du clone : `<repo>/SKILL.md`,
  `<repo>/<name>/SKILL.md`, `<repo>/skills/<name>/SKILL.md` → copie dans `~/.vibe/skills/<name>/`
  (name validé `^[a-z0-9][a-z0-9-]{0,63}$`, **noms existants jamais écrasés** = comptés `skipped`,
  realpath + contrôle de préfixe après copie, tmp supprimé en `finally`).
  → `201 { synced, skipped, names }` ; `git clone` en échec → `502 sync_failed`.
  Audit : **host uniquement** (`skill.sync`), jamais l'URL complète.

### 18.4 Périmètre v8 §18

- **Nouveaux** : `src/features/gateway.js`, `tests/api.v8.test.js` (intégration HTTP).
- **Modifiés** : `src/core/config.js` (`sanitizedChildEnv` retire `TELEGRAM_BOT_TOKEN`),
  `server.js` (route `/api/sessions/import`), `src/features/skills.js` (route `/api/skills/sync`),
  `.env.example` (3 nouvelles variables), `tests/v8.test.js` (test `sanitizedChildEnv`).

### 18.5 Vérification exigée v8 §18

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 39 tests, 0 fail, dont :
  gateway testée **de bout en bout** (mock de l'API Telegram + faux binaire vibe émettant une entry
  assistant : polling → run → `sendMessage` reçu par le mock, mapping persisté 0600, audit sans token) ;
  sync skills via un **vrai repo git local** (`file://`, `git init` + commit dans le test) ;
  import de session en roundtrip export→import (nouvel id, entries conservées, session retrouvée
  par `/api/sessions/search`).

## 19. Addendum v8 §19 — Kanban façon Hermes (boards de tâches pilotés par l'agent)

### 19.1 Modèle — `src/features/kanban.js` (nouveau, auto-chargée)

- Board = `{ id, name, projectId|null, createdAt, updatedAt }` ; Task = `{ id, boardId, title, description,
  status: todo|in_progress|blocked|done, assignee|null, createdAt, updatedAt, claimedAt?, completedAt?,
  history:[{ts, field, from, to, by}] }`.
- Persistance `data/kanban.json` (0600, atomique) = `{ boards, tasks }`. Un board **« général »** est
  créé au boot s'il n'y en a aucun. **Le store recharge le fichier à chaque accès** : le pont MCP
  (`vcw_kanban_*`) écrit le même fichier directement → dernier écrivain gagne, jamais de cache stale.
- Plafonds : 50 boards, 2000 tâches, title 200 car., description 20 000 car., 500 entrées d'historique.

### 19.2 Routes (kit mcp.js : auth + CSRF + audit)

- `GET /api/kanban` → `{ boards:[{…, taskCounts:{todo,in_progress,blocked,done}}] }`
- `POST /api/kanban/boards {name, projectId?}` → 201 ; `GET/PUT /api/kanban/boards/:id` ;
  `DELETE /api/kanban/boards/:id` (400 si c'est le dernier board ; tâches supprimées avec)
- `GET /api/kanban/tasks?boardId=&status=&assignee=` → `{ tasks }` (filtres validés)
- `POST /api/kanban/tasks {boardId?, title, description?, assignee?}` → 201 (boardId omis = board par défaut)
- `GET /api/kanban/tasks/:id` ; `PUT /api/kanban/tasks/:id {title?, description?, assignee?}`
- `POST /api/kanban/tasks/:id/move {status, note?, by?}` → changement de statut **avec historique**
  (`claimedAt` si → in_progress, `completedAt` si → done) ; `DELETE /api/kanban/tasks/:id`
- Audit : `id` + statut uniquement — **jamais title/description/note**.

### 19.3 Outils MCP natifs — l'agent pilote le kanban lui-même

`src/mcp-tools-server.js` expose (écriture atomique 0600 de `data/kanban.json`) :
`vcw_kanban_list {boardId?, status?}`, `vcw_kanban_next {boardId?}` (plus ancienne tâche todo, description
complète), `vcw_kanban_add {title, description?, boardId?, assignee?}`, `vcw_kanban_claim {taskId,
assignee}` (→ in_progress + assignee), `vcw_kanban_move {taskId, status, note?}` (historique),
`vcw_kanban_read {taskId}` (détail + historique).

### 19.4 Périmètre v8 §19

- **Nouveau** : `src/features/kanban.js`. **Modifié** : `src/mcp-tools-server.js` (6 outils natifs),
  `tests/api.v8.test.js` (2 tests kanban).

### 19.5 Vérification exigée v8 §19

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 41 tests, 0 fail, dont :
  CRUD boards/tâches, move + historique (création/status/note), filtres, `kanban.json` en 0600, dernier
  board protégé (400) ; et côté MCP : `vcw_kanban_add` → `next` → `claim` → `move(done)` → `read`
  (historique « livré par l'agent »), la tâche étant **visible ensuite via l'API web** (fichier partagé).

## 20. Addendum v8 §20 — Gateway multi-plateformes : Discord rejoint Telegram

### 20.1 `src/features/gateway.js` généralisé en plateformes

- Abstraction plateforme : chaque plateforme expose `{ key, configured, textMax, validateRoomId, status(),
  pollOnce(onIncoming), sendReply(roomId, text) }`. Machinery partagée : mapping room→session
  (`session.gateway = <platform>`), files d'attente par room, `drain` (run vibe si aucun run actif),
  hook `vibe.onRunFinished` → dernière réponse assistant renvoyée à la room puis drain.
- `data/gateway.json` (0600) gagne une clé `discord: { enabled, lastMessageId, chats }` (rétrocompatible :
  la clé `telegram` est inchangée).
- **Routes génériques** `:platform ∈ telegram|discord` (les chemins Telegram existants sont inchangés) :
  `GET /api/gateway/status` → `{ telegram:{…}, discord:{…} }` ;
  `POST /api/gateway/:platform/toggle {enabled}` (503 `not_configured` si token absent, 404 plateforme
  inconnue) ; `GET/POST /api/gateway/:platform/chats` ; `DELETE /api/gateway/:platform/chats/:chatId` ;
  `POST /api/gateway/:platform/test {chatId, text, label?}` → 202.

### 20.2 Plateforme Discord (REST polling, aucun webhook entrant)

- Env : `DISCORD_BOT_TOKEN` (secret : jamais loggué/audité, **retiré de l'env des fils** par
  `sanitizedChildEnv`), `VIBECODEWEB_DISCORD_API_BASE` (défaut `https://discord.com/api/v10`, mockable),
  `VIBECODEWEB_DISCORD_CHANNELS` (CSV d'ids de salons — sinon découverte auto des salons texte des
  guilds via `GET /users/@me/guilds` + `GET /guilds/<id>/channels`, cachée 60 s), poll
  `VIBECODEWEB_GATEWAY_POLL_SEC` partagée.
- Lecture : `GET /channels/<id>/messages?limit=100&after=<snowflake>` — snowflakes comparés en **BigInt**
  (précision 64 bits), `lastMessageId` persisté comme chaîne ; messages traités du plus ancien au plus
  récent ; **messages de bots ignorés** (y compris le bot lui-même via `GET /users/@me`).
- Écriture : `POST /channels/<id>/messages { content }` (tronqué à 2000 car.), header
  `Authorization: Bot <token>` — jamais loggué.
- `chatId` Discord = snowflake `^\d{1,20}$` ; Telegram = `^-?\d{1,19}$` (validation par plateforme).
- Fix notable : l'appel Telegram `sendMessage` passait `payload` au lieu de `body` (POST sans corps) —
  corrigé, couvert par le test Telegram.

### 20.3 Périmètre v8 §20

- **Modifiés** : `src/features/gateway.js` (réécrit en plateformes), `src/core/config.js`
  (`sanitizedChildEnv` retire `DISCORD_BOT_TOKEN`), `.env.example` (3 nouvelles variables),
  `tests/api.v8.test.js` (mock Discord + test gateway Discord), `tests/v8.test.js` (test env Discord).

### 20.4 Vérification exigée v8 §20

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 43 tests, 0 fail, dont :
  gateway **Discord** de bout en bout (mock API Discord : poll → run vibe factice → `POST /messages`
  reçu avec « pong(salut discord) », mapping persisté, **message de bot ignoré**, audit sans token,
  `POST /api/gateway/slack/toggle` → 404) et gateway **Telegram** toujours OK (régression couverte).

## 21. Addendum v8 §21 — Gateway Slack (3ᵉ plateforme)

### 21.1 Plateforme `slack` dans `src/features/gateway.js`

- Env : `SLACK_BOT_TOKEN` (xoxb-… ; secret jamais loggué/audité, **retiré de l'env des fils** par
  `sanitizedChildEnv`), `VIBECODEWEB_SLACK_API_BASE` (défaut `https://slack.com/api`, mockable),
  `VIBECODEWEB_SLACK_CHANNELS` (CSV d'ids de salons — sinon `GET /conversations.list?types=public_channel,private_channel`
  des salons du bot, cachée 60 s).
- Lecture : `GET /conversations.history?channel=<id>&limit=200&oldest=<ts>` — curseur `lastTs` persisté
  (comparaison **lexicographique** des ts « 1234567890.123456 », sûre tant que la partie entière a la même
  longueur) ; messages traités du plus ancien au plus récent ; **bots ignorés** (`bot_id`,
  `subtype:'bot_message'`, ou `user === user_id` de `auth.test`) ; **mentions `<@U…>` et refs `<#C…|…>`
  retirées** du texte avant le run.
- Écriture : `POST /chat.postMessage { channel, text }` (tronqué 4000 car.), header
  `Authorization: Bearer <token>` jamais loggué.
- `chatId` Slack = `^[A-Za-z0-9]{1,24}$` (C…/G…/D…). `data/gateway.json` gagne `slack:{enabled,lastTs,chats}`.
- Routes génériques inchangées (`/api/gateway/:platform/…` avec `:platform ∈ telegram|discord|slack`) ;
  le panneau UI Réglages boucle sur les clés de `/api/gateway/status` → Slack apparaît sans changement UI.

### 21.2 Périmètre v8 §21

- **Modifiés** : `src/features/gateway.js` (plateforme slack), `src/core/config.js` (`sanitizedChildEnv`
  retire `SLACK_BOT_TOKEN`), `.env.example` (3 variables), `tests/api.v8.test.js` (mock Slack + test),
  `tests/v8.test.js` (test env Slack).

### 21.3 Vérification exigée v8 §21

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 45 tests, 0 fail, dont :
  gateway **Slack** de bout en bout (mock : `conversations.history` → run factice → `chat.postMessage`
  reçu avec « pong(salut slack) » — mention `<@B1>` retirée —, mapping persisté, message de bot ignoré,
  audit sans token, unlink OK) ; Telegram et Discord toujours OK.

## 22. Addendum v8 §22 — Gateway WhatsApp Business Cloud API (4ᵉ plateforme, webhook entrant)

### 22.1 Plateforme `whatsapp` dans `src/features/gateway.js`

WhatsApp ne propose **pas de polling** : les entrants arrivent par webhook Meta. L'endpoint est public
(Meta n'envoie ni cookie ni `X-Requested-With`) mais protégé par **deux secrets comparés en temps
constant** (HMAC-SHA256 + `crypto.timingSafeEqual`) :

- `GET /api/gateway/whatsapp/webhook/:secret?hub.mode=subscribe&hub.verify_token=<env>&hub.challenge=…`
  → 200 + `challenge` si `hub.verify_token` == `WHATSAPP_VERIFY_TOKEN` (handshake Meta) ; sinon 403.
- `POST /api/gateway/whatsapp/webhook/:secret` → 200 `{ ok:true, processed:N }` si `:secret` ==
  `WHATSAPP_WEBHOOK_SECRET`. Payload `entry[].changes[].value.messages[]` : seuls les `type:'text'`
  sont pris, `from` (wa_id `^\d{5,20}$`) devient le roomId, le label vient de
  `contacts[].profile.name`. Audit = `messages:N`, **jamais de contenu**.
- Sortants : `POST <base>/<WHATSAPP_PHONE_NUMBER_ID>/messages` (Bearer `WHATSAPP_ACCESS_TOKEN`,
  `text.body` tronqué à 4096 car.). `pollOnce` = no-op (webhook-driven).
- Env : `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`,
  `WHATSAPP_WEBHOOK_SECRET`, `VIBECODEWEB_WHATSAPP_API_BASE` (défaut `https://graph.facebook.com/v21.0`,
  mockable). Les 3 secrets sont **retirés de l'env des process fils** (`sanitizedChildEnv`).
- `data/gateway.json` gagne `whatsapp:{enabled,chats}`. Routes génériques `:platform` inchangées ;
  `status()` expose `{ configured, enabled, polling:false, webhook:true, chats }`. Le panneau UI boucle
  sur les clés de `/api/gateway/status` → WhatsApp apparaît sans changement UI.
- URL à renseigner chez Meta : `https://<domaine>/api/gateway/whatsapp/webhook/<WHATSAPP_WEBHOOK_SECRET>`
  (derrière le reverse proxy TLS ; le secret de path tient lieu de signature tant que le body brut
  n'est pas disponible pour vérifier `X-Hub-Signature-256`).

### 22.2 Périmètre v8 §22

- **Modifiés** : `src/features/gateway.js` (plateforme whatsapp + 2 routes webhook brutes),
  `src/core/config.js` (3 secrets WhatsApp dans `sanitizedChildEnv`), `.env.example`,
  `tests/api.v8.test.js` (mock Graph API + test webhook complet), `tests/v8.test.js`.

### 22.3 Vérification exigée v8 §22

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 47 tests, 0 fail, dont :
  handshake webhook (mauvais secret → 403, mauvais verify_token → 403, handshake OK → 200 challenge),
  POST webhook (mauvais secret → 403 ; payload valide → `processed:1` → run factice → mock Graph API
  reçoit `POST /1234567890/messages` `to=33612345678` avec « pong(salut whatsapp) », session titrée
  « whatsapp: Toto » via `contacts[].profile.name`), audit sans aucun des 3 secrets, toggle/unlink OK ;
  Telegram/Discord/Slack toujours OK.

## 23. Addendum v8 §23 — Backup / restore façon Hermes (« hermes backup »)

### 23.1 `src/features/backup.js` (nouveau, auto-chargée)

- `GET /api/backup/export` → pièce jointe JSON `vibecodeweb-backup-<date>.json` :
  `{ format:'vibecodeweb-backup', version:1, exportedAt, appVersion, data:{ sessions, teams, projects,
  settings, tools, cron, kanban, gateway }, profiles:[{name, files:{…}}], skills:[{name, scope,
  files:{…}}], vibeAgents:[{name, content}] }` — data/*.json parsés, profils sous
  `<homeDir>/profiles/<name>/` (arborescence ≤ 3 niveaux, ≤ 200 ko/fichier), skills
  `~/.vibe/skills` + `~/.agents/skills`, agents `~/.vibe/agents/*.toml`.
  **AUCUN secret n'est exporté** (les tokens restent dans l'env ; `gateway.json` ne contient que
  enabled/cursors/chats) — couvert par un test qui scanne le bundle.
- `POST /api/backup/restore` body = bundle → **validation stricte** (format, version, ids `RE_ID`,
  plafonds : 1000 sessions, 50 profils, 100 fichiers/profil, 200 ko/fichier, 200 skills, 100 agents ;
  cap corps 64 MiB) puis réécriture : fichiers `data/*.json` en **atomique 0600**,
  profils/skills/agents via `safeJoin` (segments validés, **concaténation sans `path.join` pour que
  les « .. » soient vus et rejetés**, mkdir parent + realpath + contrôle de préfixe) ; upsert en
  mémoire du store (sessions/teams/projects/settings) → `200 { ok, restored:{…}, restartRequired:true }`
  (les stores features cron/gateway/tools ne se rechargent qu'au boot : redémarrage conseillé).
- Audit : compteurs uniquement (`backup.export`/`backup.restore`), jamais de contenu.

### 23.2 Périmètre v8 §23

- **Nouveau** : `src/features/backup.js`. **Modifié** : `tests/api.v8.test.js` (test backup complet).

### 23.3 Vérification exigée v8 §23

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 48 tests, 0 fail, dont :
  export (bundle contient sessions/cron/kanban/skills, **aucun secret** parmi les 7 testés) → wipe du
  data dir + skills → reboot à vide → `POST /api/backup/restore` 200 (`restartRequired:true`) → reboot →
  sessions/cron/kanban/skills retrouvés via l'API ; restores invalides (mauvais format, name `../evil`,
  fichier `../escape`) → 400.

## 24. Addendum v8 §24 — Délégation de sous-agents (`vcw_delegate`) + livraison cron → gateway

### 24.1 `vcw_delegate` — outil MCP natif (façon Hermes « delegate »)

- `src/mcp-tools-server.js` : `vcw_delegate { task, agent?, model?, maxTurns? }` spawn un **run vibe isolé**
  (`spawn` args tableau, jamais de shell ; `--workdir` = tmp `vcw-delegate-*`, `-p task --output streaming
  --max-turns N (1..100, défaut 25) --approval-policy <VIBECODEWEB_DELEGATE_APPROVAL|smart-approve>
  --output-dir <tmp>/runs`), env **assaini** (`sanitizedChildEnv`), timeout
  `VIBECODEWEB_DELEGATE_TIMEOUT_SEC` (défaut 300 s) puis SIGKILL, **tmp nettoyé en `finally`**.
  Retourne la **dernière réponse assistant** (exit 0/3 = succès ; autre exit → `isError` + stderr tronqué).
  La tâche n'est jamais logguée. Le dispatch natif de `tools/call` est passé en `await` (certains
  natifs sont async).

### 24.2 Livraison des résultats cron vers une room gateway

- Champ `deliver: { platform, roomId } | null` sur les jobs cron (validé sur `POST /api/cron` et
  `PUT /api/cron/:id` : platform `^[a-z][a-z0-9-]{0,19}$`, roomId `^[A-Za-z0-9_.:-]{1,64}$`).
- `src/features/gateway.js` expose `ctx.gatewaySend(platform, roomId, text)` (plateforme connue +
  configurée + roomId valide par la plateforme, sinon `false`).
- `src/features/cron.js` enregistre un hook `vibe.onRunFinished` : à la fin d'un run de job
  (`session.cronJobId`) avec `deliver`, la dernière réponse assistant est envoyée à la room
  (`(run cron terminé sans réponse textuelle)` si vide). La feature cron est chargée avant gateway
  (ordre alphabétique) mais le hook ne s'exécute qu'à runtime, quand `ctx.gatewaySend` est renseigné.

### 24.3 Périmètre v8 §24

- **Modifiés** : `src/mcp-tools-server.js` (`vcw_delegate` + dispatch await), `src/features/cron.js`
  (champ `deliver` + hook), `src/features/gateway.js` (`ctx.gatewaySend`), `tests/api.v8.test.js`.

### 24.4 Vérification exigée v8 §24

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 50 tests, 0 fail, dont :
  `vcw_delegate` via le vrai pont MCP (faux binaire vibe) → « pong(sous-tâche delegate) », workdir tmp
  nettoyé, `task` vide / `agent` invalide → `isError` ; cron `deliver:{platform:'telegram',
  roomId:'424242'}` → run manuel → le mock Telegram reçoit `sendMessage` « pong(rappel cron) » ;
  `deliver` invalide → 400 ; `PUT deliver:null` → livraison retirée.

## 25. Addendum v8 §25 — Commandes bot gateway + outils MCP sessions_read / memory_search

### 25.1 Commandes du bot (toutes plateformes) — `src/features/gateway.js`

- `handleIncoming` détecte tout message commençant par « / » → `handleCommand` (aucun run lancé) :
  `/help` (ou `/start`) → bienvenue + liste ; `/new` → supprime le mapping et crée une **nouvelle
  session** pour la room ; `/stop` → `vibe.stopSession` si un run est actif (« Run arrêté. » / « Aucun
  run actif. ») ; `/status` → titre de session + nombre d'entrées + run EN COURS/inactif ;
  commande inconnue → « Commande inconnue. /help… ». Audit = `gateway.command` + commande (20 car.),
  jamais le texte du message.
- La route `POST /api/gateway/:platform/test` passe désormais par `handleIncoming` (les commandes
  sont donc testables sans plateforme réelle) ; réponse `202 { enqueued, queueDepth }`.
- Les parseurs de plateformes ne posent plus de champ `command` (détection centralisée sur le texte).

### 25.2 Outils MCP natifs — `src/mcp-tools-server.js`

- `vcw_sessions_read { sessionId, maxEntries? (1..500, défaut 50) }` → métadonnées de la session +
  dernières entrées textuelles `[role] texte` (complète `vcw_sessions_search`) ; session inconnue →
  `isError`.
- `vcw_memory_search { q }` (`q` ≥ 2 car.) → scan de `~/.vibecodeweb/profiles/*/memory/*.md`,
  max 20 occurrences avec extraits `[profil/memory/FICHIER]`.

### 25.3 Périmètre v8 §25

- **Modifiés** : `src/features/gateway.js`, `src/mcp-tools-server.js`, `tests/api.v8.test.js`.

### 25.4 Vérification exigée v8 §25

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 52 tests, 0 fail, dont :
  commandes bot via `POST /api/gateway/telegram/test` (réponses reçues côté mock Telegram : /help, /status
  « Session « telegram:… », /stop « Aucun run actif », /new « Nouvelle conversation » + sessionId
  changée, /bidon « Commande inconnue », puis message normal → « pong(message normal) ») ; MCP :
  `vcw_sessions_read` retourne la session + « pong(contenu-lu) » (inconnu → isError) ;
  `vcw_memory_search` trouve `neo/memory/MEMORY.md` (« mot-cle-memoire »), `q` < 2 car. → isError.

## 26. Addendum v8 §26 — CLI terminal `vcw` (façon « hermes » CLI)

### 26.1 `bin/vcw.js` (nouveau, zéro dépendance, Node >= 20, `bin.vcw` dans package.json)

Client HTTP de l'API du serveur (qui pilote le backend vibe CLI) : `VIBECODEWEB_URL` (défaut
`http://127.0.0.1:8787`) + `VIBECODEWEB_TOKEN` (env, jamais affiché/loggué ; exit 2 si absent).

- `vcw health | meta`
- `vcw sessions [--json]` ; `sessions search <q...>` ; `sessions read <id> [--entries N]` ;
  `sessions export <id> <fichier> [--md]` (pièce jointe téléchargée)
- `vcw run <texte...> [--agent A] [--model M] [--workdir W]` → crée une session, envoie le message,
  **stream SSE** `/api/sessions/:id/stream` jusqu'au `status` done/error/stopped, affiche la dernière
  réponse assistant (reader cancelé en fin de stream pour libérer la socket)
- `vcw cron list|show <id>|add <nom> <prompt...> (--every <sec>|--cron "expr")|run <id>|toggle <id>|rm <id>`
- `vcw kanban list [--status S]|next|add <titre...>|claim <id> <assignee>|move <id> <status> [note...]|read <id>`
- `vcw skills list|read <nom>|sync <url>`
- `vcw gateway status`
- `vcw backup export <fichier>`
- `--json` = JSON brut partout ; en-tête `X-Requested-With: vibecodeweb` sur toute mutation (§4) ;
  exit 1 sur erreur API (message `code: message`), 2 sur usage/token absent.

### 26.2 Périmètre v8 §26

- **Nouveaux** : `bin/vcw.js`. **Modifiés** : `package.json` (`bin`), `tests/api.v8.test.js`.

### 26.3 Vérification exigée v8 §26

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 53 tests, 0 fail, dont :
  le CLI est spawné contre le vrai serveur de test : `health`, `sessions` (liste « cli-test »),
  `sessions search mot-cle-cli`, `sessions read <id>` (avec « pong(mot-cle-cli) »),
  `sessions export <id> <file>` (fichier écrit, session.id OK), `cron list`, `kanban next`,
  `skills list` (« backup-skill » restaurée), `gateway status` (telegram), `cron add --every 3600`,
  **`run bonjour cli` → streaming SSE → affiche « pong(bonjour cli) »**, token absent → exit 2,
  mauvais token sur route protégée → exit 1.

## 27. Addendum v8 §27 — Titre de session généré par LLM (façon Hermes)

### 27.1 `src/features/autotitle.js` (nouveau, auto-chargée) + flag `titleAuto` (server.js)

- `POST /api/sessions` sans `title` → `titleAuto: true` ; le 1er message pose le titre provisoire
  (60 premiers car., §11.3) en conservant `titleAuto=true`. `PATCH /api/sessions/:id {title}` et
  `POST /api/sessions/import` posent `titleAuto=false` (titre figé par l'utilisateur).
- Hook `vibe.onRunFinished` : à la fin du 1er run `done` d'une session `titleAuto`, un **mini-run vibe
  isolé** (spawn args tableau, workdir `vcw-title-*` en tmp, `--max-turns 2`, `--approval-policy`
  `VIBECODEWEB_DELEGATE_APPROVAL|smart-approve`, `--output streaming`, env assaini, timeout 60 s puis
  SIGKILL, tmp nettoyé en `finally`) reçoit « En 3 à 8 mots, titre court… » + extrait 1er user/1er
  assistant (500 car. chacun) ; la dernière réponse assistant (≤ 80 car., guillemets retirés) devient
  le titre, `titleAuto=false`, persisté. Garde anti-réentrance par session. Audit = `len:N` seulement.
- `VIBECODEWEB_AUTOTITLE=0` désactive la feature (défaut 1).

### 27.2 Périmètre v8 §27

- **Nouveau** : `src/features/autotitle.js`. **Modifiés** : `server.js` (champ `titleAuto` à la
  création, au titre auto du 1er message, au PATCH, à l'import), `.env.example`, `tests/api.v8.test.js`.

### 27.3 Vérification exigée v8 §27

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 54 tests, 0 fail, dont :
  session créée sans titre (`titleAuto:true`) → 1er message → run factice terminé → le hook génère le
  titre (« pong(…) » avec le faux binaire), `titleAuto:false` ; `PATCH {title}` fige le titre manuel ;
  aucun répertoire `vcw-title-*` restant.

## 28. Addendum v8 §28 — Historique des runs cron + recherche plein texte serveur dans la sidebar

### 28.1 Historique des runs cron — `src/features/cron.js`

- Le job gagne `history: [{ ts, runId, status }]` (plafonné aux **50 derniers** runs). Le hook
  `vibe.onRunFinished` déjà présent (§24, livraison gateway) enregistre désormais aussi le **status
  final** (`job.lastStatus = state`) et pousse l'entrée d'historique avec `job.lastRunId`.

### 28.2 Recherche serveur dans la sidebar (UI)

- Le champ `#session-search` de la sidebar interroge `GET /api/sessions/search?q=` (debounce 300 ms,
  q ≥ 2 car., max 20 hits) et affiche les hits (sessionId + titre + extrait) ; < 2 car. → filtre local
  habituel ; clic sur un hit → ouvre la session. 400/erreur → repli sur le filtre local.

### 28.3 Périmètre v8 §28

- **Modifiés** : `src/features/cron.js` (history), `public/` (recherche sidebar), `tests/api.v8.test.js`.

### 28.4 Vérification exigée v8 §28

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 55 tests, 0 fail, dont :
  run manuel d'un job cron → `history[0] = { status:'done', runId }` (runId = celui du 202) et
  `lastStatus:'done'`.

## 29. Addendum v8 §29 — Pièces jointes gateway (façon Hermes)

### 29.1 Concept

- Un message entrant peut contenir des **pièces jointes** (photo/document Telegram, attachment
  Discord, fichier Slack, média WhatsApp). Elles sont téléchargées (plafond **20 Mo**,
  timeout HTTP dédié), écrites dans le **workdir de la session** de la room (nom de fichier assaini,
  anti-collision `-1`, `-2`…, écriture atomique **0600**), et le run reçoit le texte de la légende
  suivi du tag `[pièce jointe: <nom>]` (max 4 PJ par message). Audit `gateway.attachment` = nom de
  fichier uniquement (jamais de contenu, jamais de token).

### 29.2 Implémentation — `src/features/gateway.js`

- `httpBuffer(url, {headers, timeoutMs, maxBytes=20_000_000})` → `{status, buf}` (destroy au-delà du
  plafond) ; `writeAttachmentToSession(session, name, buf)` → nom relatif (base `RE_ATTACH_NAME`,
  `path.basename`, extension conservée, suffixe `-N` en cas de collision).
- `handleIncoming` : commandes d'abord (`/…`), sinon `ensureRoom` puis téléchargement des PJ et
  concaténation des tags au texte ; texte vide + aucune PJ → ignoré.
- Extraction par plateforme dans chaque `pollOnce` / webhook :
  Telegram `message.photo` (plus grande taille, `photo.jpg`) ou `message.document` → `getFile` →
  `file_path` → `GET /file/bot<token>/<file_path>` ; légende = `caption`.
  Discord `m.attachments[].url` (header `Authorization: Bot …`). Slack `m.files[].url_private_download`
  (Bearer). WhatsApp types `image|document|audio|video` → `GET /<media_id>` → `download_url` →
  téléchargement (Bearer).

### 29.3 Périmètre v8 §29

- **Modifiés** : `src/features/gateway.js`, `tests/api.v8.test.js` (mocks Telegram `getFile` +
  `/file/bot…`, Discord `/files/…`).

### 29.4 Vérification exigée v8 §29

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 57 tests, 0 fail, dont :
  document Telegram `rapport.txt` → fichier écrit dans le workdir (contenu exact, mode 0600), réponse
  `pong(…\n[pièce jointe: rapport.txt])`, collision → `rapport-1.txt` ; attachment Discord `pic.png` →
  tag `[pièce jointe: pic.png]` + fichier 0600 ; audit contient `gateway.attachment` et jamais le token.

## 30. Addendum v8 §30 — Profil/agent par room gateway (commande `/profile`)

### 30.1 Concept

- Hermes permet de choisir le profil (agent) derrière une room de gateway. Ici : la mapping
  `chats[roomId]` gagne un champ optionnel **`profile`** ; à la (re)création de la session de la room,
  `session.agent = profile || defaultAgent` et `session.profile = profile || defaultProfile`.

### 30.2 Implémentation — `src/features/gateway.js`

- `ensureRoom(pf, roomId, label, profileOpt)` : `profileOpt` explicite (chaîne ou `null`) sinon
  `existing.profile` mémorisé ; persisté dans `chats[roomId] = {…, profile?}`.
- `listProfiles()` : noms des dossiers `<homeDir>/profiles/<nom>/` possédant un `profile.toml`.
- Commande bot **`/profile`** : `/profile` → profil actuel + disponibles + usage ;
  `/profile <nom>` → validation `RE_ID` + existence de `profile.toml` (sinon erreur listant les
  profils), suppression de l'ancienne mapping, recréation de la session avec ce profil, réponse de
  confirmation ; `/profile none` → retour au profil par défaut. `/help` mentionne la commande.
- `GET /api/gateway/:platform/chats` expose désormais `profile` par chat.

### 30.3 Périmètre v8 §30

- **Modifiés** : `src/features/gateway.js`, `tests/api.v8.test.js`.

### 30.4 Vérification exigée v8 §30

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 58 tests, 0 fail, dont :
  `/profile` (voir), `/profile bogus!!` (400-ish « invalide »), `/profile inexistant` (« introuvable »),
  `/profile testprof` → mapping `profile:'testprof'` + session `agent:'testprof'` + message suivant →
  `pong(…)`, `/profile none` → `profile:null`.

## 31. Addendum v8 §31 — Fork de session (façon Hermes)

### 31.1 Concept

- Hermes permet de « forker » une conversation pour explorer une piste sans perdre le fil. Ici :
  **nouvelle session** avec le transcript copié, `vibeSessionId` remis à zéro (le prochain run repart
  à neuf côté vibe), mêmes réglages (workdir, modèle, agent/profil, projet, approvalPolicy, kind).

### 31.2 Implémentation

- **API** (`server.js`) : `POST /api/sessions/:id/fork` body optionnel `{ title?, maxEntries? }`
  (`maxEntries` entier 0–5000, défaut 5000 — copie depuis la fin) → `201 {session}` ; 404 si session
  inconnue, 400 si `maxEntries` invalide. Titre défaut « `<titre>` (fork) ». Audit `session.fork`
  (`from:<id>,entries:<n>`).
- **CLI** (`bin/vcw.js`) : `vcw sessions fork <id> [--title <titre>] [--json]`.
- **MCP** (`src/mcp-tools-server.js`) : outil natif `vcw_sessions_fork {sessionId, title?, maxEntries?}`
  — l'agent fork sa propre session ; écrit `data/sessions.json` en atomique 0600 (même pattern que le
  kanban, rechargé par le store à chaque accès).

### 31.3 Périmètre v8 §31

- **Modifiés** : `server.js`, `bin/vcw.js`, `src/mcp-tools-server.js`, `public/index.html`,
  `public/app.js` (bouton « Fork » dans le header de la vue chat → fork + ouverture du fork),
  `tests/api.v8.test.js`.

### 31.4 Vérification exigée v8 §31

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 59 tests, 0 fail, dont :
  fork API (201, nouvel id, `vibeSessionId:null`, entries copiées, titre « (fork) », `maxEntries:1` →
  1 entry, 400/404), CLI `vcw sessions fork` (exit 0, fork lisible via API), MCP `vcw_sessions_fork`
  (persisté dans `data/sessions.json`, `sessionId` invalide → erreur propre).

## 32. Addendum v8 §32 — Push direct vers une room gateway (API + CLI) + badge profil dans l'UI

### 32.1 Concept

- Hermes peut pousser un message à une room sans lancer d'agent. Ici : **`POST
  /api/gateway/:platform/send {chatId, text}`** → `pf.sendReply` directement (aucun run, aucune
  session) → `200 {ok:true}` ; 400 si `chatId`/`text` invalide (text 1..`platform.textMax`), 404 si
  plateforme inconnue, 503 si non configurée. Audit `gateway.send` = `len:N` uniquement (jamais le
  contenu). Côté CLI : **`vcw gateway send <platform> <chatId> <texte...>`**.

### 32.2 UI

- Panneau gateway (Réglages) : badge « profil · <nom> » sur la carte d'une room ayant un profil
  (§30 exposé par `GET /api/gateway/:platform/chats`).

### 32.3 Périmètre v8 §32

- **Modifiés** : `src/features/gateway.js`, `bin/vcw.js`, `public/app.js`, `tests/api.v8.test.js`.

### 32.4 Vérification exigée v8 §32

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 60 tests, 0 fail, dont :
  `POST send` → `sendMessage` reçu par le mock sans run, 400 (text vide / chatId invalide / chatId
  manquant), 404 plateforme inconnue, CLI `vcw gateway send` (exit 0, message arrivé), audit contient
  `gateway.send` mais jamais le contenu du message.

## 33. Addendum v8 §33 — Commande bot `/title` (renommer la conversation depuis la room)

### 33.1 Concept

- Hermes renomme une conversation depuis le gateway. Ici : **`/title`** → titre actuel + usage ;
  **`/title <texte>`** → renomme la session de la room (`session.title`, `titleAuto=false` figé —
  plus de génération auto §27, `updatedAt` maj), met à jour `chats[roomId].title` et persiste
  (`sessions.json` + `gateway.json`). Sans conversation active : invite à envoyer un message d'abord.
  `/help` mentionne la commande.

### 33.2 Périmètre v8 §33

- **Modifiés** : `src/features/gateway.js`, `tests/api.v8.test.js`.

### 33.3 Vérification exigée v8 §33

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 61 tests, 0 fail, dont :
  `/title` sans room → « Aucune conversation active » ; message → `pong(…)` ; `/title Mon super titre`
  → réponse « Titre mis à jour », mapping `chats` + session `title='Mon super titre'`,
  `titleAuto:false` ; `/title` seul → « Titre actuel : … ».

## 34. Addendum v8 §34 — Commande bot `/model` (modèle de la room)

### 34.1 Concept

- vibe n'accepte `--model` que pour une **nouvelle** session (`--resume` l'interdit), donc
  `/model <nom>` recrée la conversation de la room avec ce modèle (même mécanique que `/profile` §30) :
  mapping supprimée, `ensureRoom` recrée la session, `session.model = <nom>` persisté.

### 34.2 Implémentation — `src/features/gateway.js`

- `/model` → modèle actuel + usage ; `/model <nom>` → validation `^[A-Za-z0-9._:/-]{1,64}$`, recréation
  de la room, `session.model` persisté, réponse de confirmation. `/help` mentionne la commande.

### 34.3 Périmètre v8 §34

- **Modifiés** : `src/features/gateway.js`, `tests/api.v8.test.js`.

### 34.4 Vérification exigée v8 §34

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 62 tests, 0 fail, dont :
  `/model` (voir), `/model bad model!!` (« invalide »), `/model test-model-x` → nouvelle session avec
  `model:'test-model-x'`, message suivant → `pong(…)` sur cette session.

## 35. Addendum v8 §35 — Indicateur « écrit… » pendant le run (typing)

### 35.1 Concept

- À la réception d'un message (non commande), la gateway signale à la plateforme que le bot « écrit »
  pendant que le run tourne : **Telegram** `sendChatAction {action:'typing'}`, **Discord**
  `POST /channels/<id>/typing` (204). Slack/WhatsApp : pas d'équivalent simple, hook absent.

### 35.2 Implémentation — `src/features/gateway.js`

- Chaque plateforme expose optionnellement `sendTyping(roomId)` ; `handleIncoming` l'appelle
  (fire-and-forget, erreurs logguées sans casser le flux) juste après `enqueue`, avant `drain`.

### 35.3 Périmètre v8 §35

- **Modifiés** : `src/features/gateway.js`, `tests/api.v8.test.js` (mocks `sendChatAction` / `/typing`).

### 35.4 Vérification exigée v8 §35

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 64 tests, 0 fail, dont :
  message Telegram → `sendChatAction typing` reçu par le mock pour le chat + `pong(…)` ; message
  Discord → `POST /typing` reçu pour le salon + réponse.

## 36. Addendum v8 §36 — CLI `vcw gateway` complète (chats/link/unlink/on/off/test)

### 36.1 Commandes (`bin/vcw.js`)

- `vcw gateway chats <platform> [--json]` (liste des rooms mappées, avec `profile` §30) ;
  `vcw gateway link <platform> <chatId> [sessionId] [--label <label>]` (POST chats → 201) ;
  `vcw gateway unlink <platform> <chatId>` (DELETE) ;
  `vcw gateway on|off <platform>` (toggle polling) ; `vcw gateway test <platform> <chatId> <texte...>`
  (POST test → message enfilé, run) ; `vcw gateway send …` (§32) et `status` inchangés.
- Correction : le header anti-CSRF `X-Requested-With` est désormais posé sur **toute** méthode non
  GET/HEAD, même sans body (DELETE était rejeté 403 auparavant).

### 36.2 Périmètre v8 §36

- **Modifiés** : `bin/vcw.js`, `tests/api.v8.test.js`.

### 36.3 Vérification exigée v8 §36

- Suite complète → 64 tests, 0 fail, dont : `link` puis `chats` (room + sessionId visibles), `test` via CLI
  → `pong(…)` arrivé sur la room, `off`/`on` (status bascule), `unlink` (room disparue).

## 37. Addendum v8 §37 — Épinglage des conversations (façon Hermes « pin »)

### 37.1 Implémentation

- **API** (`server.js`) : `PATCH /api/sessions/:id` accepte désormais `pinned` (booléen, 400 sinon) en
  plus de `title` ; persisté dans `sessions.json`.
- **UI** (`public/app.js`, `index.html` inchangé) : la sidebar trie les épinglées d'abord (★ dans le
  titre), bouton ☆/★ sur chaque item (distingué du ✕ de suppression via `dataset.pin`), handler
  `togglePinSession` → PATCH + rechargement.

### 37.2 Vérification exigée v8 §37

- Suite complète → 66 tests, 0 fail, dont : PATCH `pinned:true` → persisté au GET, `pinned:'oui'` → 400,
  `pinned:false`, PATCH title+pinned combinés.

## 38. Addendum v8 §38 — Commande bot `/compact`

- vibe compacte **automatiquement** le contexte quand il approche de la limite : la commande répond
  honnêtement « compacté automatiquement par vibe » au lieu de simuler une action. `/help` la mentionne.
  **Modifiés** : `src/features/gateway.js`, `tests/api.v8.test.js`. Vérification : suite → 66 tests, 0 fail
  (test `/compact` → réponse « compacté automatiquement »).

## 39. Addendum v8 §39 — Chat d'équipe : anti-doublon, anti ping multiple, pièces jointes, autocomplétion @ + skills ACP

### 39.1 Anti-doublon live/final (`src/features/teams.js` + `public/app.js`)

- Pendant un tour, chaque entrée NDJSON du membre est streamée (`team-member-entry`) et rendue en
  bulle live ; à la fin du tour, l'entrée finale (`team-entry`) était rendue une **deuxième fois**.
  Fix : `runVibeMember` mémorise `lastAssistantId` et le pose sur `run.lastEntryId` ; l'entrée finale
  persistée/diffusée porte désormais **`runId` + `entryId`** ; côté UI, `renderTeamEntry` remplace la
  bulle live correspondante (`teamMsgEls`, clé `tm:<runId>:<entryId>`) par le rendu final à la même
  position.

### 39.2 Anti ping multiple (mentions)

- *(Remplacé par §50 équipes v2 : `run.spoken` supprimé, l'aller-retour est permis.)*
  `run.spoken` (Set de memberIndex) : un membre ne répond **qu'une fois par run** à une mention
  d'agent (`queueMentions` exclut `spoken`) ; les **messages humains** remettent explicitement la
  parole (route `/messages` fait `spoken.delete(mi)`). L'étiquette est documentée dans le skill
  embarqué `skills/vcw-team-collab/SKILL.md` (injecté dans chaque prompt d'équipe).

### 39.3 Pièces jointes dans le chat d'équipe

- `POST /api/teams/:id/messages` accepte `attachments: [{name, content}]` (max 4, ≤ 400 000 car.)
  → écrits dans le workdir de la salle (dossier projet si lié, sinon homeDir) avec les mêmes
  règles que les PJ de session (segments `^[A-Za-z0-9_.-]{1,80}$`, profondeur ≤ 4, realpath +
  préfixe, atomique 0600) ; le texte reçoit `\n[pièce jointe: <rel>]`. UI : bouton ＋ + chips dans
  le composer équipe (`#team-attach-btn`, `#team-attach-file`).

### 39.4 Autocomplétion `@membre` (UI)

- Saisie de `@partiel` dans `#team-composer-input` → popup `#team-mention-pop` (handles des membres
  de la salle courante), navigation ↑/↓ + Entrée/Tab, clic souris ; insertion de `@handle `.

### 39.5 Skills & visibilité des outils MCP en ACP

- Nouveau skill **`vcw-tools`** (`skills/vcw-tools/SKILL.md`, aussi installé dans `~/.vibe/skills/`) :
  liste les 18 outils MCP `vcw_*` (mémoire `vcw_memory_write/search`, kanban, sessions, skills,
  cron, délégation) + règle d'or « écris ta mémoire toi-même ».
- `contextAgentsMd` (AGENTS.md généré des profils) gains une section « Outils MCP vcw_* » injectée
  dans **chaque** session (indispensable en ACP où un SOUL.md custom remplace le prompt par défaut).
- `vibeAgentToml` ajoute le glob **`*vcw_*`** à `enabled_tools` (allowlist glob fnmatch de vibe) :
  les outils MCP du serveur `vibecodeweb-tools` ne sont plus bloqués par la whitelist des agents.
- Skill `vcw-ui` et `vcw-memoire` mis à jour (vues v8, kanban, ACP).

### 39.6 Périmètre v8 §39

- **Modifiés** : `src/features/teams.js`, `src/features/profiles.js`, `public/app.js`,
  `public/index.html`, `public/style.css`, `skills/vcw-team-collab/SKILL.md`,
  `skills/vcw-tools/SKILL.md` (nouveau), `tests/v8.test.js`, `tests/api.v8.test.js`.

### 39.7 Vérification exigée v8 §39

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → 68 tests, 0 fail, dont :
  unit `queueMentions` (spoken exclu, dedup, handle inconnu ignoré) ; API team avec PJ + `@agentB` →
  fichier 0600 + tag `[pièce jointe: note.txt]` + `mentions:['agentB']` + entrées membres avec
  `runId`/`entryId` + validations 400 (`../evil.txt`, content manquant, attachments non tableau).

## 40. Addendum v8 §40 — Cache de descripteurs MCP vibe : purge à l'install du pont (outils vcw_* enfin visibles)

### 40.1 Problème constaté

- vibe met en cache les `tools/list` de chaque serveur MCP sous
  `<vibeHome>/logs/mcp-descriptors/{unified,legacy}[/v2]/*.json`, clé = **fingerprint de la config du
  serveur** (nom/commande/args/env) + révision — **pas le contenu du script**, TTL 24 h. Donc un
  `mcp-tools-server.js` enrichi (nouveaux outils `vcw_kanban_*`, `vcw_cron_list`, `vcw_delegate`…) restait
  invisible des sessions existantes : seuls les 4 outils d'origine apparaissaient.

### 40.2 Correctif — `src/features/tools.js`

- `purgeMcpDescriptorCache(ctx)` : parcours récursif (profondeur 2) de
  `<vibeHome>/logs/mcp-descriptors/`, supprime les entrées dont `sourceName === 'vibecodeweb-tools'`,
  laisse les autres serveurs intacts, loggue le nombre purgé.
- Appelé dans `POST /api/tools/install` **dans les deux branches** (déjà installé ou non) → la réponse
  inclut `cachePurged`. Procédure : relancer le serveur, bouton « (ré)installer le pont MCP »
  (Réglages → Outils), puis **nouvelle session** avec les agents (les processus vibe en cours
  gardent leur liste d'outils jusqu'à leur propre redémarrage).

### 40.3 Périmètre v8 §40

- **Modifiés** : `src/features/tools.js`, `tests/api.v8.test.js`.

### 40.4 Vérification exigée v8 §40

- Suite complète → 69 tests, 0 fail, dont : faux cache `unified/v2/*.json` (1 entrée
  `vibecodeweb-tools` + 1 leurre `graphify`) → `POST /api/tools/install` → 200 avec
  `cachePurged >= 1`, entrée purgée, leurre conservé. Vérifié aussi à la main : `tools/list` sur
  `src/mcp-tools-server.js` courant → 17 outils `vcw_*`.

## 41. Addendum v8 §41 — Procédure « outils vcw_* manquants » documentée dans le skill vcw-tools

- Le skill `skills/vcw-tools/SKILL.md` (aussi installé dans `~/.vibe/skills/vcw-tools/`) documente
  désormais la procédure complète : cache descripteurs MCP vibe (TTL 24 h, clé = config) → purge via
  `POST /api/tools/install` (§40) → **nouvelle session** → vérification ; + rappel du glob
  `"*vcw_*"` requis dans `enabled_tools` des TOML d'agents (§39).
- **Modifiés** : `skills/vcw-tools/SKILL.md` (doc seule, aucun code). Suite : 69 tests, 0 fail.

## 42. Addendum v8 §42 — Réglages en page flottante + sidebar de catégories (UI)

### 42.1 Concept

- `#/settings` ouvre désormais une **page flottante plein écran** (overlay `position:fixed` + backdrop
  flouté, carte `min(1180px, 96vw)`) avec en tête un bouton **✕ Fermer** (ou Échap ou clic sur le backdrop →
  retour `#/chat`). À l'intérieur : **sidebar gauche `#settings-nav`** listant les catégories + contenu
  droit `#settings-content`. Catégorie active persistée (`localStorage vcw.settingsCat`).
- **Ajouter une catégorie** = 1 bloc `<section class="settings-cat" id="cat-<id>" data-cat="<id>">` dans
  `#settings-content` (index.html) + 1 entrée dans `SETTINGS_CATS` (app.js). Aucune autre modification.

### 42.2 Catégories actuelles

`general` (⌘ Général : settings-form + raccourci agents), `mcp` (⇄ Connecteurs MCP),
`gateway` (➤ Gateway messagerie), `backup` (▣ Sauvegarde), `tools` (✚ Outils personnalisés),
`server` (▤ Serveur & audit : meta-view + aperçu journal).

Icônes = **symboles monochromes uniquement** (pas d'emoji) dans toute l'UI ajoutée en v8.

### 42.3 Contrat DOM

- **Aucun id existant renommé/supprimé** (§8) : test de garde dans `tests/v8.test.js` (tous les ids
  `settings-form`, `mcp-*`, `gateway-panel`, `backup-panel`, `tool-*`, `meta-view`, `audit-list`… +
  nouveaux ids + 1 seul `innerHTML` dans app.js). Responsive : sous 860 px la nav passe en ligne horizontale.

### 42.4 Périmètre v8 §42

- **Modifiés** : `public/index.html`, `public/style.css`, `public/app.js`, `tests/v8.test.js`.
- Vérification : suite complète → **70 tests, 0 fail** (test de garde §42 inclus).

## 43. Addendum v8 §43 — Durcissement sécurité (suite à l'audit complet, 5 sous-agents)

Rapport d'audit : 0 CRITIQUE, 3 HAUTE, 14 MOYENNE, 19 BASSE. Corrections intégrées (branche
`v8/security-hardening`) :

- **H1** — `src/features/backup.js` : le restore revalide chaque entité comme à la création
  (workdir via `checkWorkdir` realpath+préfixe — nouveau `src/core/paths.js` ; agent/profile/
  projectId via `RE_ID` + existence disque ; teams/cron idem) → bundle invalide = 400.
  Défense en profondeur : `assertWorkdir` avant chaque spawn dans `src/core/vibe.js` et
  `vibe-acp.js` (`--workdir`/`cwd` = realpath, refuse si hors `allowedDirs`).
- **H2** — `src/features/gateway.js` : allowlist `VIBECODEWEB_GATEWAY_ALLOWED_CHATS`
  (CSV `platform:roomId`) ; room hors liste = ignorée (audit `gateway.message.denied`, aucun run,
  aucune réponse, commandes bot restreintes) ; liste vide = mode ouvert + warning au boot.
- **H3** — rate-limit global Bearer 20 échecs/60 s/IP → 429 + `Retry-After` (`auth.js` +
  pre-check `httpd.js`) ; `audit.log` plafonné à 5 Mo (rotation `.1` 0600) ; warning entropie token.
- **M1** — `vibeSessionId` validé `RE_ID` avant tout `path.join` (vibe.js, vibe-acp.js).
- **M2** — `POST /api/skills/sync` : `https:` uniquement, résolution DNS anti-IP-privées
  (SSRF), symlinks jamais suivis (`copySkillDirSafe`, realpath vérifié par fichier).
- **M3** — PJ d'équipe : vrai contrôle realpath parent+cible (plus de contrôle lexical seul).
- **M4** — `sanitizedChildEnv()` : filtre générique `/TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE/i`
  + allowlist (PATH, HOME, LANG, VIBECODEWEB_*, …) en plus de la denylist.
- **M5** — `process.umask(0o077)` au boot, dataDir/runsDir en 0700, fichiers de run 0600.
- **M7/B5** — webhook WhatsApp : 404 si plateforme désactivée ; `VIBECODEWEB_WHATSAPP_APP_SECRET`
  optionnel → HMAC `X-Hub-Signature-256` exigé (temps constant, fail-closed).
- **M8** — gateway : file par room plafonnée à 5, min 3 s entre deux runs d'une room,
  webhook WhatsApp limité à 30 req/min/IP (429).
- **M9** — le bundle de backup masque les headers sensibles des outils custom.
- **M10/M11/I5** — CLI `vcw` : exports écrits en 0600, `http://` non-loopback refusé
  (https requis), `AbortSignal.timeout(30 s)` sur les requêtes courtes (600 s sur le stream SSE).
- **M12** — `clientIp()` : `X-Forwarded-For` (dernière entrée) si `trustProxy`, normalisation IPv6.
- **M13** — outils MCP `http` : plus de substitution `{{param}}` dans les headers (rejet explicite).
- **M14** — buffers NDJSON plafonnés à 1 Mo (kill du fils + run en erreur).
- **B1/B4/B9/B10/B11/B14-B17** — dotfiles PJ refusés, denylist SSRF étendue (NAT64, CGNAT,
  `::ffff:`, `0.0.0.0/8`, littéraux IP vérifiés avant connexion), modèle de session whitelisté,
  `/api/meta` n'expose plus `homeDir`/`allowedDirs`, HSTS si https, PORT strict, umask/0700,
  warning perms `.env` et root+`/`.
- **UI** — « Réglages » retiré de la top-nav (la roue ⚙ suffit) ; icônes monochromes.

### Vérification exigée v8 §43

- `env -i PATH=/usr/bin:/bin HOME=/home/fracorbas /usr/bin/node --test tests/` → **78 tests, 0 fail**,
  dont : H3 (unit rate-limit 20/60 s), H2 (allowlist : room listée → run, room non listée → aucun
  sendMessage + audit `gateway.message.denied` + contenu jamais loggué), B5 (webhook 404 si off),
  M2 (file://, http, credentials, IP internes → 400 `ssrf_blocked`), M3 (`../evil.txt` équipe →
  400, rien d'écrit), M9 (bundle sans `topsecret-xyz`), B1 (dotfiles → 400), B9 (modèle invalide →
  400), B10 (meta sans homeDir), M10 (export CLI 0600), M11 (http non-loopback → exit 2).
- Les 2 tests préexistants volontairement ajustés : sync `file://` (M2) et webhook WhatsApp
  (B5 : enable avant handshake).

## 44. Addendum v8 §44 — Refonte visuelle « aurora v2 » + zéro emoji (branche v8/ui-redesign)

- **Zéro emoji dans `public/`** : tous les pictographes remplacés par des symboles monochromes
  (＋ attach, ⇩ import, ▦ dossier, ✚ outil, ◌ reasoning, ○/◉ user/assistant, ❏ doc, ≣ fichiers,
  ◍ web, ⊙ recherche, ⇄ MCP, ▨ image). Test de garde : regex pictographes sur index.html/app.js/
  style.css → aucun hit.
- **Peau « aurora v2 »** : surcouche 100 % CSS ajoutée en fin de `style.css` (aucun id/classe
  renommé, contrat §8 intact) — tokens redéfinis (fond #0c1017 + halos aurora, rayons 10/18 px,
  ombres, anneau de focus), topbar en verre dépoli, nav en pilules avec actif ceinturé, boutons
  primaires en dégradé Mistral avec ombre portée chaude + effet d'enfoncement au clic, champs avec
  focus ring, panneaux/cartes en cartes élevées, sidebar avec item actif ceinturé, bulles chat
  asymétriques (user en dégradé, assistant en panneau), composer flottant avec focus-within,
  scrollbars fines, `color-scheme: dark`, `::selection` accentuée, modales 20 px, petites
  animations d'apparition des vues.
- Vérification : suite complète → **79 tests, 0 fail** (test de garde §44 inclus : aucun emoji,
  peau présente, toujours UN SEUL `innerHTML` dans app.js).

### §44 v3 — peau « from scratch » + palette de glyphes sûre (branche v8/ui-redesign)

- **Glyphes « non pris » corrigés** : la machine cible ne embarque que Noto Sans (Latin),
  Noto Sans Symbols(2), JetBrainsMono NF et Noto CJK — les pictographes avancés
  (⟳ U+27F3, etc.) s'affichaient en boîtes. Politique : palette de symboles sûrs vérifiée
  via `fc-list ":charset=XXXX"` (présent dans ≥ 20 polices : flèches 2190-2197/21D0-D4/21E7-E8,
  formes géométriques 25A0-25CF, coches 2713/2715/2717, 2699, 2318, 2020/2021, 26A0).
  Remplacements effectués : ＋→`+`, ⇩→`↓`, ▦→`▪`, ✚→`±`, ◌→`…`, ◉→`●`, ❏→`□`, ≣→`≡`,
  ◍→`@`, ⊙→`?`, ⇄→`↔`, ▨→`▫`, ★→`◆`, ☆→`◇`, ➤→`→`, ⑂→`*`, ▣→`■`, ▤→`▲`, ⟳→`…`.
- **Peau v3** (fin de `style.css`, surcharge la v2) inspirée Linear/Vercel/Raycast :
  base `#0a0a0d` + halos radiaux discrets, bordures `rgba(255,255,255,0.06-0.09)`,
  topbar 56 px floutée, sidebar 280 px façon command-palette (micro-labels capitales),
  boutons 8 px avec `scale(0.98)` au clic, focus ring accent, bulles chat (user en dégradé
  Mistral, assistant en texte plein), composer flottant 18 px, colonnes kanban en panneaux,
  modales 18-20 px, scrollbars 8 px, `color-scheme: dark`. Aucun id/classe renommé.
- Vérification : accolades CSS équilibrées, `node --check public/app.js` OK,
  suite complète → **79 tests, 0 fail**.

## 45. Addendum v8 §45 — Peau « Atelier » (branche v8/ui-redesign)

- **style.css réécrit de zéro** (≈ 1 000 lignes, remplace la base v6 + surcouches « aurora v2 » et
  v3 empilées) : jetons de design uniques, une seule famille de texte (Hanken Grotesk) + JetBrains
  Mono, un seul accent « braise » (#ff7a2f), rayons 7–18 px, ombres douces.
- **Navigation** : `#topbar` devient un **rail vertical d'icônes SVG inline** (Chat, Équipes, Agents,
  Tâches, Kanban ; en bas Thème, Réglages `#settings-btn`, Déconnexion `#logout-btn`). Sur mobile
  (≤ 680 px) le rail devient une barre d'onglets en bas. `#model-badge` déplacé en pied de sidebar.
- **Thème clair / sombre** : `#theme-btn` → `data-theme` sur `<html>` (persisté `vcw.theme`),
  sinon `prefers-color-scheme`. `<meta name="color-scheme" content="dark light">`.
- **Bandeau `#banner`** → toast flottant, fermable au clic.
- Chat : messages assistant en texte libre + avatar, messages utilisateur en bulle à droite ;
  flux de pensée en puces ; modales unifiées (sélecteurs `[id$="-modal…"]`) ; kanban à pastilles
  de statut ; réglages en feuille flottante.
- Aucun id/classe du contrat renommé ; `#agents-back` masqué (Agents est dans le rail).
- Vérification : `node --check public/app.js`, grep croisé `byId()` ↔ index.html (0 absent),
  suite complète → **79 tests, 0 fail** (test §44 : marqueur de peau mis à jour).

## 46. Addendum v8 §46 — Apparence des agents (couleur + image de profil)

- **Backend (`src/features/profiles.js`)** : `profile.toml` gagne `color` (`#rrggbb` ou vide, normalisé
  en minuscules, conservé par les PUT partiels et l'auto-sync agent→profil) ; exposé dans le profil
  JSON + export/import. Avatar stocké en **texte** (`avatar.txt` = data URL) pour traverser tel quel
  la sauvegarde (backup.js lit en utf8). Routes (auth + CSRF + audit via `wrap`) :
  `PUT /api/profiles/:name/avatar {dataUrl}` (png/jpeg/webp/gif base64 ≤ 180 000 car., **signature
  binaire vérifiée**, SVG refusé), `GET /api/profiles/:name/avatar` (octets, Content-Type validé,
  nosniff, cache immuable via `?v=<avatarRev>`), `DELETE /api/profiles/:name/avatar`. Profil JSON :
  `hasAvatar`, `avatarRev` (mtime).
- **Frontend** : bloc « Apparence » dans le formulaire d'agent (aperçu, 10 pastilles + automatique +
  couleur libre, image recadrée 256×256 côté navigateur via canvas). Couleur effective = couleur du
  profil, sinon couleur stable dérivée du nom. Appliquée : pastille/mini-avatar de la sidebar et de la
  liste Agents, avatar des messages, **thème de la vue chat** (accent, citations, liens, envoi —
  variables CSS posées par CSSOM, CSP inchangée), avatar + nom des membres dans les salles d'équipe.
- Vérification : 80 tests, 0 fail (nouveau test d'intégration §46).

## 48. Addendum v9 — Agentique « façon Hermes » autour de vibe (branche `v9/hermes-agentics`)

**Principe** : `vibe` reste le moteur et le fournisseur (spawn du binaire, modèles, MCP, sessions).
On porte au-dessus la **couche agentique** d'Hermes (NousResearch/hermes-agent) : mémoire
MEMORY.md / USER.md / SOUL.md + curator, pairing/ACL gateway, cron avec livraison gateway +
historique d'exécutions, skills marketplace + versions, options de run (toolsets par source,
approvals, injection du SOUL), analytics/logs. Référence inspectée : `~/.hermes` d'une instance
Hermes en prod (voir §48.0).

Règles : toutes celles de §1–§9 (zéro dépendance npm, sécurité §5 sans exception, pas de secrets
loggués, écritures atomiques 0600 dans `data/`). **Ne pas modifier `server.js`** : les features
sont auto-chargées depuis `src/features/*.js` (`src/core/features.js`), chaque module exporte
`register(ctx)`. Les nouveaux fichiers de données : `data/pairing.json`,
`data/cron-executions.json` (0600, atomiques). Tests : un fichier `tests/v9.<bloc>.test.js` par
bloc, style `tests/api.v8.test.js` (boot serveur en process fils) ou unitaires purs.
Commande de test dans le bac à sable : `env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.*.test.js`
(le `node` du PATH est celui de Vibe Desktop et est cassé ici) ; `node --check` sur chaque fichier.
Ne rien push. Ne toucher que son périmètre.

### 48.0 Périmètre des blocs (disjoints — ne toucher que ceux-là)

| Bloc | Fichiers propres (création/modification) | Lecture seule autorisée |
|---|---|---|
| B1 mémoire/persona | `src/features/profiles.js`, `src/mcp-tools-server.js`, NEW `src/features/memory.js`, NEW `src/core/memory.js`, `tests/v9.memory.test.js` | `src/core/store.js`, `src/core/vibe.js` (via `ctx.vibe`) |
| B2 pairing gateway | `src/features/gateway.js`, NEW `src/core/pairing.js`, `tests/v9.pairing.test.js` | `src/features/mcp.js` (kit), `src/core/store.js` |
| B3 cron delivery/history | `src/features/cron.js`, `src/core/cron.js`, `tests/v9.cron.test.js` | `src/features/gateway.js` (import `sendToPlatform`) |
| B4 skills marketplace | `src/features/skills.js`, `tests/v9.skills.test.js` | — |
| B5 run options | `src/core/vibe.js`, `src/core/vibe-acp.js`, `src/core/store.js`, NEW `src/core/runopts.js`, `tests/v9.runopts.test.js` | `src/features/profiles.js` (import `readProfileSoul`) |
| B6 analytics/logs | NEW `src/features/analytics.js`, NEW `src/core/analytics.js`, `tests/v9.analytics.test.js` | `src/core/store.js`, `data/*` (read) |
| B7 UI v9 (onde 2) | `public/index.html`, `public/app.js`, `public/style.css` | toutes les routes §48.1–§48.6 |
| QA (onde 3) | corrections minimales sur l'ensemble | tout |

### 48.1 B1 — Mémoire & persona (MEMORY.md / USER.md / SOUL.md + curator)
- Stockage existant (ne pas casser) : `~/.vibecodeweb/profiles/<name>/SOUL.md`, `memory/MEMORY.md`,
  `memory/USER.md` (voir `writeProfile` dans profiles.js). Helpers purs dans NEW `src/core/memory.js`
  : `readDoc(ctx, name, kind)`, `writeDoc(ctx, name, kind, content)` (kind ∈ `memory|user|soul`,
  validation `RE_ID` sur name, taille max 100 000 car., écriture atomique 0600), `RE_KIND`.
- Routes (NEW `src/features/memory.js`, auto-chargé, kit `./mcp.js` comme gateway.js) :
  - `GET /api/profiles/:name/memory` → `{memory, user, soul}` (contenus)
  - `GET /api/profiles/:name/memory/:kind` → `{kind, content}` (`404` si profil inconnu)
  - `PUT /api/profiles/:name/memory/:kind` body `{content}` → `{kind, bytes}`
  - `POST /api/profiles/:name/memory/curate` body `{sessionId?}` → `202 {sessionId, runId}` :
    crée/réutilise une session dédiée (titre `Curator <name>`, workdir = homeDir) et y lance un run
    vibe via `ctx.vibe` avec un prompt de curation (constante dans memory.js) invitant l'agent à lire
    MEMORY.md/USER.md via `vcw_memory_read` et à écrire via `vcw_memory_write` — le serveur ne parse
    pas le diff, l'agent édite via les outils.
- Outils MCP (dans `src/mcp-tools-server.js`, même pattern que `NATIVE_TOOLS`) :
  - `vcw_memory_read {profile, kind?}` → `{profile, kind, content}` (kind défaut `memory`)
  - `vcw_memory_write` : ajoute `kind?` optionnel (défaut `memory`, rétrocompatible)
  - `vcw_soul_read {profile}` → `{profile, content}`
- Tests : unitaires core/memory.js (validation, 0600, roundtrip) + intégration boot serveur :
  PUT/GET mémoire, 404 profil inconnu, tools/call `vcw_memory_read`/`vcw_memory_write`.

### 48.2 B2 — Pairing & ACL gateway (façon Hermes `allow_all_users:false` + pairing)
- Data : `data/pairing.json` (0600, atomique) =
  `{migrated:false, config:{allowAllUsers:false, pairingRequired:true, dmOnly:true}, pending:{}, approved:{}}`
  ; `pending[id] = {id, platform, chatId, label, userId, firstSeenAt, code}` (code = 6 car. alphanum,
  affiché dans l'UI admin, jamais loggué) ; `approved["<platform>:<chatId>"] = {platform, chatId, label, approvedAt, by}`.
- Migration : au boot, si `!migrated`, tous les chats déjà connus de `data/gateway.json`
  (`<platform>.chats`) passent en `approved` (by `migration`), puis `migrated:true`.
- Comportement : message entrant d'un chat non approuvé → si `pairingRequired && !(allowAllUsers) && (dmOnly ? chat privé : tout chat)` :
  enregistrer/mettre à jour `pending`, répondre UNE fois via le send interne
  « Message bien reçu — en attente d'approbation par l'administrateur Skiron. » et **ne pas lancer de run** ;
  sinon comportement actuel. Les messages des bots sont toujours ignorés (existant).
- B2 ajoute dans `src/features/gateway.js` : `export async function sendToPlatform(ctx, platform, chatId, text, opts = {})`
  (réexport de la logique d'envoi interne, plateformes `telegram|discord|slack|whatsapp`) — **B3 l'importe en lecture seule**.
- Routes (dans gateway.js) :
  - `GET /api/pairing` → `{config, pending:[...], approved:[...]}`
  - `PATCH /api/pairing/config` body `{allowAllUsers?, pairingRequired?, dmOnly?}` (booleans) → `{config}`
  - `POST /api/pairing/approve {platform, chatId}` → `200 {approved:{...}}` + message de bienvenue envoyé au chat
  - `POST /api/pairing/reject {platform, chatId}` → `{ok:true}` (supprime pending, pas de run)
  - `DELETE /api/pairing/approved/:platform/:chatId` → `{ok:true}`
  - validation : platform whitelist, chatId `RE_ID`, id `RE_ID` ; audit via `auditCall`.
- Tests : boot serveur + mock Telegram (style api.v8.test.js) : message chat inconnu → pending + aucune exécution + sendMessage d'acquittement ; approve → run ; config `allowAllUsers:true` → run direct ; migration auto-approve.

### 48.3 B3 — Cron : livraison gateway + historique d'exécutions + run manuel
- Modèle job : ajout de `job.delivery` = `{type:'session', sessionId?}` (défaut, rétrocompatible avec
  `ensureSession`) | `{type:'gateway', platform, chatId, label?}`. `validateJobFields` et `publicJob`
  l'exposent ; `PATCH /api/cron/:id` accepte `delivery` (validation : type whitelist, platform whitelist,
  chatId `RE_ID`).
- Exécutions : `data/cron-executions.json` (0600) `{executions:[...]}` ring buffer 500 entrées max,
  entrée = `{id, jobId, sessionId, runId, manual, startedAt, endedAt, durationMs, status:'done'|'error'|'stopped', error?}`
  (**jamais de contenu de message**). Enregistrement à la fin de chaque run (hook existant).
- Livraison : si `delivery.type==='gateway'`, à la fin du run envoyer `lastAssistantText(session)` via
  `sendToPlatform(ctx, platform, chatId, text)` importé de `./gateway.js` (B2 garantit l'export).
- Routes : `GET /api/cron/:id/executions?limit=50` → `{executions:[...]}` (récent d'abord) ;
  `POST /api/cron/:id/run` → `202 {runId, executionId}` (déclenchement manuel, même pipeline + livraison + historique).
- Tests : unit validation delivery ; intégration boot serveur + mock Telegram : job delivery gateway, run manuel,
  vérifier sendMessage reçu côté mock + exécution enregistrée (status done) ; job session (rétrocompat) inchangé.

### 48.4 B4 — Skills : marketplace + versions + rollback
- Routes (dans `src/features/skills.js`) :
  - `POST /api/skills/install {source}` → `201 {skill:{name, path}, versioned:boolean, version?:string}`.
    `source` = URL git `https:` (clone `--depth 1` dans tmp) | `file:` (tests) | URL raw SKILL.md
    `https:` | `skills.sh:<id>`. **Allowlist de hosts** pour toute URL : `github.com`,
    `raw.githubusercontent.com`, `codeload.github.com`, `skills.sh`, `api.skills.sh` —
    refus `400 bad_request` sinon (anti-SSRF, CWE-918). Si la skill existe déjà : copier l'ancien
    répertoire dans `~/.vibe/skills/.versions/<name>/<id>/` (id = `YYYYMMDDTHHMMSSZ`) AVANT écrasement
    (`versioned:true`), jamais d'écrasement silencieux.
  - `GET /api/skills/catalog?q=<texte>` → `{results:[{name, description?, source?}]}` via
    `https://skills.sh/api/search?q=...` (timeout 10 s, sans clé) ; réseau KO → `502 {error:'catalog_unreachable'}`.
  - `GET /api/skills/:name/versions` → `{versions:[{id, createdAt, files:[...]}]}`
  - `POST /api/skills/:name/rollback {version}` → restaure le contenu versionné → `{skill:{name}, restored}` (`404` si version inconnue)
- Validation `RE_SKILL_NAME` (existant) ; nom de répertoire résolu en realpath + préfixe sous `~/.vibe/skills`.
- Tests : install depuis un repo git local `file://` (comme le sync existant) ; double install → version créée ;
  rollback → contenu restauré ; host non allowlisté → 400 ; catalog : test réseau réel ou skip propre si KO.

### 48.5 B5 — Options de run : approvals par source + toolsets par plateforme + injection SOUL
- NEW `src/core/runopts.js` (pur, testable) :
  `export function resolveRunOptions({session, settings, config, soul})` →
  `{source, approvalPolicy, toolGlobs:[], promptPrefix}`.
  - `source = session.gateway || session.source || 'web'`
  - `settings.v9 = {platformApprovals:{telegram:'ask',...}, platformToolsets:{telegram:['...'],...}, injectSoul:true}`
    (persisté via `store.getSettings()/saveSettings()` sous la clé `v9`)
  - `approvalPolicy = session.approvalPolicy || settings.v9?.platformApprovals?.[source] || config.defaultApproval`
  - `toolGlobs = settings.v9?.platformToolsets?.[source] || []` — application au spawn : B5 vérifie
    `vibe --help` / `vibe chat --help` ; si un flag existe (ex. `--enabled-tools`) → args ajoutés ;
    sinon l'implémentation documente le choix retenu dans son message final (le test porte sur le resolver).
  - `promptPrefix` : si `settings.v9?.injectSoul !== false` et `soul` non vide →
    `"\n\n[SOUL]\n" + soul + "\n[/SOUL]\n"` tronqué à 8 000 car. ; injecté sur le **premier** message
    du run uniquement (pattern existant `applySkillsPrefix` dans vibe-acp.js pour l'ACP, et prepend
    du texte dans `createVibeBridge` pour le CLI).
  - `soul` fourni par l'appelant via `readProfileSoul(ctx, session.agent)` (import read-only depuis
    `../features/profiles.js`) quand `session.agent` est renseigné.
- `src/core/vibe.js` (`createVibeBridge`) et `src/core/vibe-acp.js` (`createAcpBridge`) : appliquer
  `resolveRunOptions` au lancement de chaque run sans casser l'API existante de `ctx.vibe` (B1/B3 en dépendent).
- Tests : unit `resolveRunOptions` (matrice sources × settings, troncature SOUL, defaults) ;
  intégration avec **binaire vibe stub** (`VIBECODEWEB_VIBE_BIN` pointant vers un script qui loggue
  ses argv en JSON) : session avec `gateway:'telegram'` → vérifier `--approval-policy` résolu et le
  prefix SOUL dans le premier `-p`.

### 48.6 B6 — Analytics & logs
- NEW `src/core/analytics.js` (pur) : `summarizeSessions(sessions, {days})` →
  `{days:[{date, sessions, runs, tokens:{input, output, cacheRead, cacheWrite, reasoning}}], totals}` ;
  `sessionStats(session)` ; `tailJsonLines(file, limit)` (parse lignes JSON, ignore les invalides) ;
  `parseAuditLine`. Les tokens sont extraits des entrées de session contenant des champs d'usage
  (inspecter la shape réelle de `data/sessions.json` — clés uniquement — entry `type`/`usage`/champs
  `*tokens*` ; sommer ce qui existe, 0 sinon). `runs` = nombre d'entrées de statut/run ou `activeRunId`.
- Routes (NEW `src/features/analytics.js`) :
  - `GET /api/analytics/summary?days=7` → `{days:[...], totals:{...}}` (days ∈ 1..90)
  - `GET /api/analytics/sessions/:id` → `{session:{id, title, source, createdAt, runs, tokens}}` (`404` si inconnu)
  - `GET /api/logs?file=audit.log&limit=200` → `{entries:[{ts, ip, action, target, status}]}` — **whitelist** `file` ∈ `['audit.log']` uniquement, `limit` ≤ 500.
- Tests : unit agrégation sur store temporaire peuplé de sessions synthétiques (avec entrées d'usage) ;
  route boot serveur : summary + logs tail + 400 file interdit.

### 48.7 B7 — UI v9 (public/ uniquement, ids préfixés, zéro emoji, français)
- Ajouter aux `ROUTES`/`VIEW_IDS` existants (`public/app.js` ~ligne 467) : `#/pairing`, `#/memory`, `#/analytics`
  + entrées `<a data-route>` dans `#nav` (icônes SVG inline sobres, comme les existantes).
- Vues (sections `<section id="view-pairing" class="view" hidden>` etc. dans index.html) :
  - **Pairing** (`pair-*`) : toggles config (allowAllUsers, pairingRequired, dmOnly) → PATCH /api/pairing/config ;
    liste pending (label, platform, chatId, code, date) avec boutons Approuver/Refuser ; liste approved avec Révoquer.
  - **Mémoire** (`mem-*`) : select profil (`vcw_profiles_list` via GET /api/profiles — voir routes existantes) ;
    3 onglets Mémoire / Utilisateur / SOUL (textarea + Enregistrer → PUT) ; bouton « Lancer le curator » → POST curate → bascule sur la session retournée.
  - **Analytics** (`ana-*`) : totaux + tableau par jour (runs, sessions, tokens) via GET /api/analytics/summary?days= ; liens logs → `#/audit` existant.
  - **Cron** : dans la vue Tâches existante, par job : bouton « Exécuter » (POST /api/cron/:id/run) + liste des exécutions (GET executions) — horodatage, statut, durée.
  - **Skills** : dans la vue skills existante (Réglages) : champ source + Installer (POST /api/skills/install), recherche catalog (GET catalog?q=), versions + rollback par skill.
  - **Réglages** : nouvelle catégorie « v9 » : selects approval par source (web/telegram/discord/slack/whatsapp/cron), champs toolsets par source (CSV de globs), toggle injectSoul — PATCH settings existant (`/api/settings` si exposé, sinon la route settings du store).
- Contraintes : helper `api()` existant, `textContent` uniquement (jamais `innerHTML` avec données), CSP OK, ids jamais renvoyés, `node --check public/app.js`, grep croisé ids HTML ↔ JS.

### 48.8 Vérification exigée de chaque bloc v9
- `node --check` sur chaque fichier modifié ; `env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.<bloc>.test.js` → 0 fail ;
  boot serveur réel (style api.v8.test.js) pour les routes ; aucun secret loggué ; nouveaux fichiers data en 0600.
- Message final (§10) : fichiers, commandes + résultats, écarts, besoins hors périmètre.

---

## 49. Contrat de branche — correctifs de l'audit 2026-12-12 (`feat/persistence-and-audit-fixes`)

Périmètre de la branche : `docs/AUDIT-2026-12-12.md` (commité en tête de branche). Cette section ne décrit que la **phase 1 (sécurité, tâches F1–F8)** ; les phases 2–5 (persistance `state.db`, mémoire façon Hermes, snapshots) seront décrites ici quand elles commenceront.

### 49.1 Règles de travail (contraignantes)

- Zéro dépendance externe. Node cible : `>=22.13` (`node:sqlite` intégré). **Ne jamais lancer de vrai run vibe** : utiliser les faux binaires des tests. Ne jamais toucher aux données réelles (`data/` du dépôt, `~/.vibecodeweb`, `~/.vibe`) : répertoires temporaires uniquement dans les tests.
- Tests : `env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME node --test tests/*.test.js` (le `node` du PATH de la session Vibe est cassé — toujours passer par `/usr/bin/node` avec un env propre). Un **nouveau fichier de test** doit utiliser un port aléatoire dans **17000–17499** avec retry (pattern de `tests/fix-audit.test.js` / `tests/v9.vision.test.js`) pour permettre des runs parallèles ; ne jamais modifier les ports fixes des suites existantes (18923, 18931, 18934, 18941, 18943, 18947…).
- Un commit par tâche, message préfixé par l'id de tâche (ex. `fix(S1): …`), suivi du bloc standard Mistral Vibe. Ne commiter que ses propres fichiers (ownership ci-dessous).
- Ne PAS modifier `CONTRACT.md` ni `README.md` dans les tâches (le mainteneur de branche le fait en fin de phase) — sauf `skills/vcw-tools/SKILL.md` qui appartient à F4.
- Construire les sessions de test via les vrais chemins (`ensureRoom`, `ensureSession`, `POST /api/sessions`), jamais à la main.
- Après chaque tâche : `node --check` sur chaque fichier modifié + la suite de tests concernée verte.

### 49.2 Ownership des fichiers par vague (évite les conflits entre agents parallèles)

| Vague | Tâche | Fichiers (ownership exclusive) |
|---|---|---|
| 1 | F2 (S2) | `src/core/vibe-acp.js`, `tests/fix-S2.test.js` (nouveau) |
| 1 | F7 (S7) | `src/features/tools.js`, `src/mcp-tools-server.js`, `tests/fix-S7.test.js` (nouveau) |
| 1 | F8 (B10) | `deploy/nginx-site.conf.example`, `docs/DEPLOY.md` |
| 2 | F1 (S1) | `src/core/pairing.js`, `src/features/gateway.js`, `tests/v9.pairing.test.js` |
| 2 | F4 (S4) | `src/core/runopts.js`, `src/mcp-tools-server.js`, `src/features/tools.js`, `skills/vcw-tools/SKILL.md`, `tests/fix-S4.test.js` (nouveau) |
| 3 | F3 (S3) | `src/features/gateway.js`, `src/features/cron.js`, `src/core/runopts.js`, `tests/v9.runopts.test.js` |
| 3 | F6 (S6 partiel) | `src/mcp-tools-server.js`, `src/core/vibe.js`, `src/core/vibe-acp.js`, `tests/fix-S6.test.js` (nouveau) |
| 4 | F5 (S5+S8) | `src/core/httpd.js`, `server.js`, `src/features/mcp.js`, `src/features/gateway.js`, `tests/fix-S5.test.js` (nouveau) |

À l'intérieur d'une vague, les agents travaillent en parallèle sur des fichiers disjoints ; entre deux vagues, un commit + une revue de vérification (agents relecteurs) valident le diff avant de passer à la vague suivante.

### 49.3 Nouveaux contrats introduits par la phase 1 — **phase 1 terminée** (34 commits, 321 tests verts)

- **Pairing/ACL (S1)** : le gate s'applique à **tous** les chats (groupes compris) ; `dmOnly:true` = groupes non approuvés refusés silencieusement. Allowlist par utilisateur : `VIBECODEWEB_GATEWAY_ALLOWED_USERS` + `VIBECODEWEB_<PLATFORM>_ALLOWED_USERS` (TELEGRAM/DISCORD/SLACK/WHATSAPP), vérifiée sur chaque message y compris en chat approuvé (fail-closed si userId absent). Codes de pairing : TTL 1 h, max 3 pending/plateforme (hors `by:"migration"`), lockout 15 min après 5 échecs, 1 pending par chat, comparaison temps constant, code jamais loggué. Migration : DM seuls auto-approuvés (cross-check `isPrivate` × heuristique ; WhatsApp `@g.us` jamais privé). Re-check du gate au drain, avant chaque réponse de commande et avant le `sendReply` de fin de run (anti-TOCTOU) ; la **livraison** (cron → `sendToPlatform`/`gatewaySend`) est gatée indépendamment de `enabled`, fail-closed. WhatsApp : si une allowlist users whatsapp est définie, `VIBECODEWEB_WHATSAPP_APP_SECRET` devient **obligatoire** (403 sinon) et la signature HMAC est vérifiée sur `req.rawBody` (fail-closed).
- **Approbations (S2/S3)** : ACP `session/request_permission` → `cancelled` + entrée `permission_denied` persistée, sauf policy `auto-approve` explicite ET option strictement cohérente (`optionId==='allow_once'`, `kind` absent/`allow_once`), `optionId` émis en littéral. Sessions gateway/cron créées avec `approvalPolicy: null` (+ `source:'cron'`) → `platformApprovals[source]`/`platformToolsets[source]` s'appliquent (web aussi). Toolset invalide → **fail-closed** (`NATIVE_READONLY_TOOLS` + `toolsetFailClosed`), globs « namespace entier » (`*`, `vcw_*`, `vcwx_*`, `mcp__…__*`, crochets `[…]` interdits) jamais émis.
- **Outils MCP (S4/S6)** : outils custom exposés en **`vcwx_<name>`** (alias `vcw_<name>` déprécié, natifs résolus **avant** tout alias, noms de natifs réservés à la création) ; quand un toolset est défini pour une source, seuls les globs du toolset + `NATIVE_READONLY_TOOLS` (10 natifs read-only) sont émis. Contexte du run transmis au pont via env (`VCW_RUN_PROFILE`/`VCW_RUN_SOURCE`/`VCW_RUN_CHAT`, posée par vibe.js/vibe-acp.js/autotitle/teams) : mémoire/SOUL scopées au profil du run (écriture cross-profil refusée, lectures fail-closed sans profil hors web), `vcw_sessions_search/read/fork` restreints à la même room/job/source, `vcw_skill_write` refusé hors web, `vcw_delegate` limité au profil du run.
- **Outils `command` (S7)** : module unique `src/core/shellsafe.js`. Template **sans** placeholder → `sh -c` (statique, admin). Template **avec** placeholder → whitelist de caractères + exécution **argv sans shell** (`spawn(cmd, args, {shell:false})`) ; 1er mot = programme de l'allowlist `SAFE_PROGRAMS` (read-only), littéral, sans chemin ; pas de placeholder en 1er mot ni en mot `clé=valeur` ; denylist d'options dangereuses (longues + fragments, même avec `allowDashArgs`) ; règle « - » sur le mot résolu (sauf nombre négatif / `allowDashArgs`) ; netguard sur toute URL résolue (schémas non http(s) bloqués, IP/host privés bloqués) ; protection lexical+realpath du `dataDir`. Appliqué à l'enregistrement (400) ET à l'exécution (isError, rien exécuté). Env des fils assaini (`config.js`) : denylist étendue (SHELL*, BASH_ENV, LD_PRELOAD, IFS, PAGER, EDITOR, NODE_OPTIONS…), **PATH épinglé** (`VIBECODEWEB_CHILD_PATH` pour surcharger), `VIBECODEWEB_RUN_TIMEOUT_SEC` plafonné à 86400.
- **HTTP (S5/S8/S9)** : routes publiques = `/api/health`, `/api/login` (16 KiB), webhooks WhatsApp (256 KiB + `preBody`) ; auth avant lecture du corps partout ailleurs ; `req.rawBody` conservé ; rate-limit double dimension **IP dur (100/60 s) + empreinte d'identifiant keyed par IP** (5/60 s login, 20/60 s bearer), maps LRU plafonnées. Cookie HMAC stateless : révocation côté serveur non faite (dette actée).
- **Déploiement (B10)** : `deploy/nginx-site.conf.example` a des `location` dédiées (90m messages, 64m restore, 4m import/PJ) et 1m ailleurs ; plafond UI restore aligné à 64 MiB.

### 49.4 Phases 2–5 — persistance façon Hermes (plan, d'après docs/AUDIT-2026-12-12.md §5)

Règles de travail identiques à §49.1 (mêmes vagues + relecteurs adverses, un commit par tâche avec l'id, tests via les vrais chemins, jamais de vrai run vibe, pas de données réelles, ports de test aléatoires 17000–17499 pour les nouveaux fichiers).

- **Phase 2 — `data/state.db`** (SQLite WAL via `node:sqlite`, FTS5 trigram) : remplace `sessions.json` comme source unique des sessions/entrées. Tâches P2.1 (engines `>=22.13` + garde-fou boot), P2.2 (`src/core/db.js` : openStateDb, migrations `user_version`, `tx()`, cache de requêtes), P2.3 (schéma v1 : `sessions`, `entries`, `entries_fts` externe + triggers), P2.4 (`entryIndexText`), P2.5 (store même API + `appendEntry`/`upsertEntry`/`getEntries` + migration douce depuis `sessions.json`), P2.6 (flush debouncé en ACP, plus de réécriture par token), P2.7 (migration au boot, `sessions.json.migrated-<ts>`), P2.8 (recherche FTS5 `bm25` + `snippet`, filtres, repli LIKE < 3 car.), P2.9 (pont MCP lit/écrit la base directement — corrige B1), P2.10 (tous les consommateurs : server.js, vibe.js, vibe-acp.js, gateway.js, cron.js, profiles.js, analytics.js, autotitle.js, mistral.js, teams.js, backup.js, bin/vcw.js ; `grep sessions.json` ne doit plus rien trouver que la migration et ses tests).
- **Phase 3 — bugs restants** — **TERMINÉE** (commits `46e9d35`, `6f51b2d`, `ec793a5`, `a2f8144`, `5189e1e`, vagues relecteurs `c85b46a`, `c06a70b`, `996fb1d`, `81d11c7`) : F9 (B6 réponse du run courant), F10 (B7 ids ACP préfixés par run), F11 (B3/B4/B11 curseur par salon + garde réentrance + curseur initial « maintenant » + dédup WhatsApp + 200 immédiat + découpage réponses + typing périodique), F12 (B5 workdir profil gateway), F13 (B8 restore : snapshot d'abord, transaction, rechargement stores, headers masqués, pairing.json dans le bundle), F14 (B9 noms d'image uniques), F15 (B12 delegate utile), F16 (B13 cron freshSession + hook mistral + fuseau horaire), F17 (B14 divers).
- **Phase 4 — mémoire façon Hermes** — **TERMINÉE** (commits `959152a`, `919dd85`, `7094bc6`, `e7ec9bd`, relecteur verify-p4 en cours) : P4.1 (entrées `§` + plafonds `VIBECODEWEB_MEMORY_MAX_CHARS`/`USER_MAX_CHARS` + migration), P4.2 (outil `vcw_memory` add/patch/remove, lock cross-process), P4.3 (contrôle anti-injection des entrées), P4.4 (snapshot gelé au 1er run, injecté via runopts quel que soit le workdir, plus dans `context/AGENTS.md`), P4.5 (file de validation `memory_pending` + routes + `/memory pending` gateway), P4.6 (nudges auto tous les N runs avec `--max-price` + `profile_stats`), P4.7 (fin de SESSIONS.md, recherche FTS par profil), P4.8 (notifications ✦ + gateway « 💾 Mémoire mise à jour »).
- **Phase 5 — snapshots, cron en base, budgets, approbations** — **TERMINÉE** (commits `76ba775`, `b78b5fc`, `08bed6d`, `4503a84`, `99b4628`, `17b16ea`, `0bcbd7b`, `199c507`, relecteur verify-p5 en cours) : P5.1 (`data/state-snapshots/<ts>/` via `VACUUM INTO` + manifest sha256 + rotation 5 + routes), P5.2 (`cron_executions` en base, migration v5 + `interrupted` au boot), P5.3 (outils `vcw_cron_*` + parseur FR/EN + `[SILENT]`), P5.4 (`vcw_send_message` via outbox + poller gaté), P5.5 (budgets `--max-price`/`--max-tokens` par source `platformBudgets` et par job, arrêt serveur ACP sur dépassement → `stopped` + livraison), P5.6 (approbations interactives : registre `ctx.approvals` timeout 300 s, SSE `permission-request` + carte web, routes POST, boutons Telegram/Discord/Slack + texte oui/non gateway, `approvals.approvers`). Dette levée : S2 headless → couvert par P5.6 (sans registre = comportement F2). Relecteur verify-p5 : OK (571/571) + correctifs `f03f231` (sanitizeV9 `cron`/`sendMessage`, budget par job `vcw_cron_*`, fraîcheur timestamp Discord ±5 min).

## 50. Équipes v2 — refonte des salles d'agents (branche `feat/teams-v2`)

Contrat de départ : `docs/CONTRAT-EQUIPES-2026-12-13.md` (non commité — le dépôt est public). Implémentation en 3 vagues : T1 (module pur `src/features/team-turn.js` + tests), T5 (skill `vcw-team-collab`), T6 (UI `public/`), puis T2–T4 (`src/features/teams.js`, `tests/fix-teams-v2.test.js`, `tests/v8.test.js`), clôture T7. Résumé du contrat §2 :

### 50.1 Données (`data/teams.json`) — champs optionnels, aucune migration
- `team.memberMaxTurns` : entier 1..100, défaut lu `25` → `--max-turns` de chaque membre vibe (relu à chaque appel).
- `team.members[i].lastSeen` (défaut `0`) : longueur du transcript déjà connue du membre ; `team.members[i].workdir` : dossier utilisé pour créer `vibeSessionId` — s'il change, reprise impossible (session vidée, `lastSeen = 0`, tour neuf).
- Entrées de transcript : `handoff: string[]` (handles à qui la réponse passe la parole ; **`mentions` vaut exactement `handoff`** pour les entrées d'agent — messages humains inchangés), `interrupted: true` + `partial` (narration ≤ 2 000 car. ; `text` = texte de remplacement fixe), `error: true` (`text` = `[<label> : erreur — …]` ≤ 200 car.).
- SSE `team-member-end` : payload `{runId, memberIndex, label, ok, interrupted}`.

### 50.2 Réponse finale et convention de parole (module pur `src/features/team-turn.js`)
- Réponse finale = dernier message `assistant` après lequel **aucune entrée nouvelle** (id jamais vu) de type `reasoning`/`effect`/outil n'est apparue, ET exit 0/3. Sinon tour **interrompu** : aucun handoff/[TERMINÉ] lu. Le raisonnement n'est **jamais** lu (ni texte ni mentions).
- Seules les **deux dernières lignes non vides** de la réponse sont lues : `→ @handle[, @handle…]` (handoff, insensible à la casse, handle inconnu/soi-même ignoré) ou `**[TERMINÉ]**` (fin). Un `@handle` ailleurs dans le texte ne fait rien. Handoff prioritaire si la file n'est pas vide. Plus de règle « une fois par run » (§39 `run.spoken` supprimé) : un membre qui a déjà parlé peut recevoir la parole (aller-retour A → B → A) ; les boucles sont bornées par `maxRounds` et `[TERMINÉ]`. Sans handoff, la parole passe au membre suivant celui qui vient de parler (pas deux tours d'affilée du même membre).
- Handles : vibe → `member.agent` ; mistral → slug de `member.name` (NFD, diacritiques retirées, hors `[A-Za-z0-9_-]` → `-`, 1..64 car., repli `agentId`) ; doublons suffixés `-2`, `-3`…

### 50.3 Prompts, dossier de travail, fenêtre (§2.5/§2.6)
- Tour neuf : SOUL + bloc mémoire via `resolveRunOptions` (pseudo-session `source:'team:<id>'`, snapshot `readDoc`+`maxCharsForKind` lu au moment, SOUL via `readProfileSoul`), skill `vcw-team-collab`, objectif/livrable/**dossier du projet en absolu**, AGENTS.md **seulement pour les membres Mistral**, roster sans `@` + règle `→ @handle` / `[TERMINÉ]`, transcript fenêtré, « Tu es <label>… ». Tour repris (`--resume`) : uniquement les entrées d'indice ≥ `lastSeen` hors soi, fenêtrées, + rappel de la règle. `lastSeen` persisté après chaque tour (même interrompu/erreur). Reprise échouée : un retry en tour neuf. Approbation = celle du membre.
- Équipe de projet → workdir = realpath du dossier du projet ; sinon `<homeDir>/agents/<agent>`.
- Fenêtre : chaque entrée tronquée à 8 000 car. (queue gardée, `[…]`) ; total ≤ 30 000 car. (entrées les plus récentes, ligne d'omission en tête). Entrée interrompue rendue avec son texte de remplacement.
- Erreur d'un membre : entrée `error:true`, SSE, run continue ; tous les membres en erreur consécutives → run `error`.

### 50.4 API + UI
- `POST /api/teams` accepte `memberMaxTurns` (1..100, sinon 400). `PATCH /api/teams/:id` : `{ maxRounds? (1..20), memberMaxTurns? (1..100) }` → 200 `{team}`, 400/404, audit `team.update`, **autorisé pendant un run** (appliqué au tour suivant — `maxRounds` relu à chaque itération).
- UI : en-tête de salle avec « Tours de parole » (maxRounds) et « Étapes par tour » (memberMaxTurns, défaut affiché 25) enregistrés par PATCH au `change` ; modale de création avec les mêmes champs (défauts 6/25) ; entrées `interrupted` (atténué, `partial` en mode « Détails ») et `error` rendues ; placeholder du composer rappelle `@nom`.
