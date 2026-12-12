# VibeCodeWeb

Interface web d'administration du harnais agentique **Vibe** (Mistral Vibe CLI) tournant sur un VPS.
Depuis un navigateur (navigation **Chat / Équipes / Agents / Réglages**), vous :

- **Chat** — pilotez des sessions `vibe` en streaming (SSE) : chat classique avec l'agent local,
  ou session `kind:"mistral"` qui discute avec un **agent managé Mistral** (API Studio, piloté
  depuis le serveur) ;
- **Équipes** — des **équipes multi-agents** : plusieurs agents locaux `vibe` et/ou managés
  Mistral conversent pour résoudre une tâche commune (transcript live en SSE, orchestration
  tour par tour côté serveur) ;
- **Agents** — gérez les **agents locaux** (`~/.vibe/agents/*.toml`, édition TOML — contexte
  isolé par agent : `~/.vibecodeweb/agents/<nom>`, v4) et les **agents managés Mistral**
  (création/suppression via l'API Studio, clé API côté serveur) ;
- **Réglages** — réglages globaux (modèle/agent/approbation), **outils & connecteurs MCP**,
  **outils personnalisés** `vcw_*` (v4), méta (homeDir, versions) et audit ;
- **Tâches planifiées (v8)** — des **jobs cron façon Hermes** (intervalle 30 s..1 an, ou expression
  cron 5 champs) dont le prompt tourne en boucle et dont le résultat est livré dans une session de
  chat (liée au job, ou dédiée « cron: <nom> ») ;
- **Skills (v8)** — gérez les **skills** (`~/.vibe/skills`, inscriptible ; `~/.agents/skills`,
  lecture seule) : création/édition/suppression de `SKILL.md` (frontmatter `name`/`description` +
  markdown) ;
- **Recherche & export (v8)** — recherche plein texte dans toutes les discussions
  (`GET /api/sessions/search`) et export/import d'une session en pièce jointe (JSON complet ou
  transcript markdown, `POST /api/sessions/import`) ;
- **Gateway messagerie (v8 §18–§22)** — façon Hermes : chaque contact/salon est mappé à une session de
  chat VibeCodeWeb (créée auto « telegram: … » / « discord: … » / « slack: … » / « whatsapp: … ») et la
  réponse de l'agent lui est renvoyée à la fin de chaque run. **Telegram**, **Discord**, **Slack** :
  polling REST sortant (aucun webhook entrant) ; **WhatsApp Business Cloud API** : webhook entrant
  protégé par secret de path + verify token (comparaison temps constant), réponses via l'API Graph.
  Bots ignorés partout, salons/contacts via `VIBECODEWEB_*_CHANNELS` ou découverte auto. Config :
  `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `SLACK_BOT_TOKEN`, `WHATSAPP_ACCESS_TOKEN` +
  `WHATSAPP_PHONE_NUMBER_ID` + `WHATSAPP_VERIFY_TOKEN` + `WHATSAPP_WEBHOOK_SECRET` (+ bases API
  surchargeables, `VIBECODEWEB_GATEWAY_POLL_SEC`), panneau par plateforme (boucle automatique) dans
  Réglages ;
- **Sync de skills (v8 §18)** — `POST /api/skills/sync {url}` clone un dépôt de skills
  (`https:`/`file:`, `git clone --depth 1`) et copie les `SKILL.md` trouvées dans
  `~/.vibe/skills/` (façon « hermes skills sync » ; les noms existants ne sont jamais écrasés) ;
- **Sauvegarde (v8 §23)** — **backup/restore façon Hermes** : `GET /api/backup/export` exporte tout
  l'état en une pièce jointe JSON (sessions, équipes, projets, réglages, outils, cron, kanban, gateway,
  profils, skills, agents vibe — **aucun secret**) ; `POST /api/backup/restore` restaure un bundle
  (validation stricte, écritures atomiques 0600, `restartRequired:true`) ;
- **Kanban (v8 §19)** — des **boards de tâches façon Hermes** (todo / en cours / bloquée / terminée,
  assignation, historique) ; l'agent pilote le board lui-même via les outils MCP `vcw_kanban_*`
  (`list`/`next`/`add`/`claim`/`move`/`read`), vue dédiée « Kanban » dans la top bar.

> ⚠️ **VibeCodeWeb n'est pas une application web comme les autres** : son interface pilote un agent
> qui **exécute du code sur le serveur**. Le token d'accès est donc un secret critique — traitez-le
> comme un mot de passe root. Depuis la **v3**, le serveur détient en plus une **clé API Mistral**
> (`MISTRAL_API_KEY`) pour les agents managés et les équipes mixtes : c'est un **second secret
> critique** (accès au compte Mistral : agents, connecteurs OAuth Gmail/Drive/GitHub…, crédits API).
> Mêmes règles que le token : fichier d'env `0600`, jamais loggué, jamais côté navigateur. En
> production, déployez **uniquement** selon [**docs/DEPLOY.md**](docs/DEPLOY.md) : bind `127.0.0.1`
> uniquement, reverse proxy TLS obligatoire, **aucun port applicatif ouvert sur Internet**.
> Depuis la **v4**, les **outils personnalisés de type `command`** s'exécutent eux aussi **sur le
> serveur** (même niveau d'accès que le bash de vibe) — voir
> [Outils personnalisés (v4)](#outils-personnalisés-v4).

## Flux des requêtes (v3–v4)

```
┌─────────────┐   HTTPS :443    ┌─────────────────────┐   127.0.0.1:8787    ┌──────────────────────┐
│  Navigateur │ ──────────────▶ │  Reverse proxy TLS  │ ─────────────────▶ │  server.js           │
│  (UI web)   │                 │  (Caddy / nginx)    │   localhost only   │  node:http + auth    │
└─────────────┘                 └─────────────────────┘                    └──────────┬───────────┘
       ▲                                                                                │
       │   SSE (text/event-stream)                                                      │ spawn (args en tableau,
       │   /api/sessions/:id/stream + /api/teams/:id/stream                              │ jamais de shell string)
       └────────────────────────────────────────────────────────────────────────────────┤
                                                                                        ├───────────────┐
                                                                                        ▼               ▼ HTTPS :443 sortant
                                                                              ┌──────────────────┐   ┌───────────────────────────┐
                                                                              │  vibe CLI        │   │  API Mistral Studio       │
                                                                              │  (headless)      │   │  POST /v1/agents          │
                                                                              │  chat + équipes  │   │  POST /v1/agents/completions
                                                                              │  agents locaux   │   │  GET/DELETE /v1/agents    │
                                                                              │  ──▶ ~/.vibe     │   │  GET /v1/connectors       │
                                                                              └────────┬─────────┘   └───────────▲───────────────┘
                                                                                       │ stdout NDJSON       │ Authorization: Bearer MISTRAL_API_KEY
                                                                                       ▼                     │ (la clé ne quitte JAMAIS le serveur)
                                                              data/ : sessions.json, teams.json, tools.json (v4, 0600), runs/, audit.log
```

> **v4 — pont MCP « vibecodeweb-tools »** : vibe lance `node src/mcp-tools-server.js` (serveur
> MCP stdio, NDJSON JSON-RPC sur stdin/stdout), qui lit `data/tools.json` et expose les outils
> personnalisés à vibe sous les noms **`vcw_<name>`** — voir
> [Outils personnalisés (v4)](#outils-personnalisés-v4).
>
> **Outils natifs `vcw_*` du pont** : en plus des outils personnalisés, `src/mcp-tools-server.js`
> expose des outils natifs résolus côté serveur (jamais de secret loggué) — `vcw_sessions_search`
> (recherche plein texte dans l'historique des conversations), `vcw_profile_memory` /
> `vcw_profiles_list` / `vcw_memory_write` (mémoire persistante des profils), et depuis la **v8** :
> `vcw_skills_list` / `vcw_skills_read` (catalogue des skills `~/.vibe/skills` et
> `~/.agents/skills`), `vcw_cron_list` (liste des tâches planifiées — **lecture seule**, la gestion
> cron passe par l'API web `/api/cron`), depuis la **v8 §19** `vcw_kanban_list` / `vcw_kanban_next` /
> `vcw_kanban_add` / `vcw_kanban_claim` / `vcw_kanban_move` / `vcw_kanban_read` (le kanban est piloté
> **par l'agent lui-même**, en écriture, via `data/kanban.json`), depuis la **v8 §24**
> `vcw_delegate` (sous-agent vibe isolé), et depuis la **v8 §25** `vcw_sessions_read` (lire une
> session) et `vcw_memory_search` (recherche dans la mémoire des profils).

En développement local (sans reverse proxy) : `http://127.0.0.1:8787`.
En production : `https://vibe.example.com` (voir [docs/DEPLOY.md](docs/DEPLOY.md)).

## Prérequis

- **Node.js >= 20** (modules ES, stdlib uniquement — **zéro dépendance npm** : `npm install` n'est
  même pas nécessaire, le serveur démarre avec un simple `node server.js` sur un VPS nu).
- **CLI `vibe` installé et configuré** pour l'utilisateur qui lance le serveur (clé API Mistral
  renseignée dans `~/.vibe`, ou via variable d'environnement — voir DEPLOY.md §2).
- **Clé API Mistral dédiée (v3, optionnelle)** pour les agents managés / équipes mixtes : créez-la
  dans la console Mistral avec les **scopes agents/connecteurs strictement nécessaires**, puis
  renseignez-la via `MISTRAL_API_KEY` (ou `VIBECODEWEB_MISTRAL_API_KEY`) — voir DEPLOY.md §3.1.
  **Sans elle, l'application démarre normalement** (chat `vibe`, équipes 100 % locales, MCP…),
  mais `GET /api/mistral/status` renvoie `{"configured":false}` et les mutations
  `/api/mistral/*` renvoient `503 {"error":"no_mistral_key"}`.
- Pour la production : un VPS Linux, un nom de domaine pointant dessus, Caddy ou nginx, un pare-feu
  (`ufw`) — voir [docs/DEPLOY.md](docs/DEPLOY.md).

## Installation

```bash
git clone <ce-dépôt> vibecodeweb && cd vibecodeweb
cp .env.example .env
# Éditer .env : définir au minimum VIBECODEWEB_TOKEN (>= 16 caractères), ex. :
#   VIBECODEWEB_TOKEN=$(openssl rand -base64 32)
# v3 optionnel — agents managés Mistral (clé dédiée, scopes minimaux) :
#   MISTRAL_API_KEY=...            # ou VIBECODEWEB_MISTRAL_API_KEY=...
#   VIBECODEWEB_MISTRAL_API_BASE=https://api.mistral.ai   # défaut ; surchargeable (tests/mock)
chmod 600 .env        # les secrets ne doivent être lisibles que par vous
```

Le serveur **refuse de démarrer** sans `VIBECODEWEB_TOKEN` (>= 16 caractères) — contrat §5.1.
`MISTRAL_API_KEY` est **optionnelle** : sans elle, le serveur démarre, seules les fonctions
Mistral sont désactivées (503).

## Lancement

```bash
npm start        # ou directement :
node server.js
```

## Premier accès

```bash
curl -s http://127.0.0.1:8787/api/health      # → {"ok":true}   (seule route publique avec /api/login)
curl -s http://127.0.0.1:8787/api/meta        # → 401 {"error":"unauthorized"} sans token
# v3 — statut de la clé API Mistral côté serveur (auth requise) :
curl -s -H "Authorization: Bearer $VIBECODEWEB_TOKEN" http://127.0.0.1:8787/api/mistral/status
#   → {"configured":true,"base":"https://api.mistral.ai"}   ou {"configured":false} sans clé
# Ouvrir http://127.0.0.1:8787 dans un navigateur → écran de login → saisir le token.
# En API : POST /api/login avec {"token":"..."} → cookie vcw_session (HttpOnly, SameSite=Strict).
```

En production, le premier accès se fait sur `https://vibe.example.com` (TLS obligatoire, DEPLOY.md §5).

## API (résumé — contrat complet dans CONTRACT.md §4, §12 et §13)

- **Chat vibe** (inchangé) : `POST /api/sessions`, `POST /api/sessions/:id/messages`,
  SSE `GET /api/sessions/:id/stream`.
- **Sessions « agent managé »** : `POST /api/sessions` avec `{kind:"mistral", mistralAgentId}`
  (workdir forcé à la homeDir) ; `POST /api/sessions/:id/messages` appelle côté serveur
  `POST {base}/v1/agents/completions` (`stream:true`) et normalise le flux en entrées
  `message`/`reasoning`/`effect` poussées dans la session + SSE.
- **Agents managés Mistral** (toutes auditées ; 503 `no_mistral_key` sans clé) :
  `GET /api/mistral/status` → `{configured, base}` · `GET /api/mistral/connectors` ·
  `GET /api/mistral/agents` · `POST /api/mistral/agents`
  (`{name, model, description?, instructions?, connectorIds?, builtinTools?}`) ·
  `DELETE /api/mistral/agents/:id`.
- **Équipes multi-agents** (remplacent les bots de la v2) : `GET/POST /api/teams`,
  `GET/DELETE /api/teams/:id`, `POST /api/teams/:id/run` → `202 {runId}` (409 si déjà running),
  `POST /api/teams/:id/stop`, SSE `GET /api/teams/:id/stream`
  (événements `hello`, `team-entry`, `status`). Membres : `{kind:'vibe', agent, model?,
  approvalPolicy?}` et/ou `{kind:'mistral', agentId, name}`.
- **MCP** (routes inchangées, UI déplacée dans Réglages) : `GET/POST /api/mcp`,
  `DELETE /api/mcp/:name`.
- **Outils personnalisés (v4)** : `GET/POST /api/tools`, `PUT/DELETE /api/tools/:id`,
  `POST /api/tools/:id/toggle {enabled}`, `GET /api/tools/export` (JSON téléchargeable),
  `POST /api/tools/import {tools:[...]}` (merge par nom), `POST /api/tools/install`
  (enregistre le pont MCP stdio « vibecodeweb-tools » dans la config vibe — **idempotent**).
  Les outils sont exposés à vibe sous les noms `vcw_<name>` via `node src/mcp-tools-server.js`.
- **Tâches planifiées cron (v8)** : `GET/POST /api/cron`, `GET/PUT/DELETE /api/cron/:id`,
  `POST /api/cron/:id/toggle`, `POST /api/cron/:id/run` → `202 {runId, sessionId, job}`
  (`409` si un run est déjà actif sur la session cible). Un job =
  `{name, prompt, schedule:{kind:'interval', everySec: 30..31536000} | {kind:'cron', expr 5 champs}, sessionId?, workdir?, agent?, profile?, model?, approvalPolicy?, enabled?}` ;
  livraison dans la session liée sinon session dédiée « cron: <nom> » ; `{{now}}` dans le prompt =
  horodatage du run ; persistance `data/cron.json` (0600, écriture atomique), scheduler tick 10 s,
  `nextRunAt` recalculé au boot.
- **Skills (v8)** : `GET /api/skills`, `POST /api/skills` (`201`, `409` si le nom existe déjà),
  `GET /api/skills/:name`, `PUT /api/skills/:name`, `DELETE /api/skills/:name`
  (`403` sur `~/.agents/skills`, lecture seule). `SKILL.md` = frontmatter `--- name/description ---`
  + corps markdown ; nom `^[a-z0-9][a-z0-9-]{0,63}$`.
- **Recherche / export / import de sessions (v8)** : `GET /api/sessions/search?q=` (`q` ≥ 2 caractères,
  max 20 résultats, audit = longueur de `q` uniquement) → `{q, totalSessions, hits:[{sessionId,
  title, kind, profile, projectId, ts, snippet}]}` ; `GET /api/sessions/:id/export?format=json|md` →
  pièce jointe (`Content-Disposition: attachment`) : JSON complet de la session, ou transcript
  markdown user/assistant ; `POST /api/sessions/import` (body = export JSON) → `201 {session}`
  (nouvel id, `workdir` revalidé contre `allowedDirs`, `vibeSessionId` remis à zéro, entries
  plafonnées à 5000 / 2 Mo).
- **Gateway messagerie (v8 §18–§22, plateformes `telegram` | `discord` | `slack` | `whatsapp`)** :
  routes génériques `GET /api/gateway/status` → `{ telegram:{…}, discord:{…}, slack:{…}, whatsapp:{…} }` ;
  `POST /api/gateway/:platform/toggle
  {enabled}` (503 si token absent, 404 si plateforme inconnue) ; `GET/POST /api/gateway/:platform/chats`
  (`{chatId, sessionId?, label?}` → 201), `DELETE /api/gateway/:platform/chats/:chatId` (unlink),
  `POST /api/gateway/:platform/test {chatId, text, label?}` → 202 (simule un message entrant).
  Persistance `data/gateway.json` (0600) ; les tokens bot ne sont jamais loggués ni audités, et sont
  retirés de l'env des process fils.
- **Sync de skills (v8 §18)** : `POST /api/skills/sync {url}` → `201 {synced, skipped, names}`
  (`url` `https:`/`file:` sans credentials ; `git clone --depth 1` en args tableau, timeout 90 s ;
  copie dans `~/.vibe/skills/`, noms existants sautés ; `502 sync_failed` si le clone échoue).
- **Kanban (v8 §19)** : `GET /api/kanban` (boards + `taskCounts`), `POST /api/kanban/boards`,
  `GET/PUT/DELETE /api/kanban/boards/:id` (dernier board protégé), `GET /api/kanban/tasks?boardId=&status=&assignee=`,
  `POST /api/kanban/tasks`, `GET/PUT/DELETE /api/kanban/tasks/:id`,
  `POST /api/kanban/tasks/:id/move {status, note?, by?}` (historique ; statuts
  `todo|in_progress|blocked|done`) → persistance `data/kanban.json` (0600). Côté agent, les mêmes
  opérations passent par les outils MCP `vcw_kanban_list/next/add/claim/move/read`.
- **Backup / restore (v8 §23)** : `GET /api/backup/export` → pièce jointe
  `vibecodeweb-backup-<date>.json` (bundle complet sans secrets) ; `POST /api/backup/restore` (body =
  bundle, ≤ 1 MiB) → `200 { ok, restored:{…}, restartRequired:true }`, 400 si bundle invalide.
- **Délégation & livraison cron (v8 §24)** : les jobs cron acceptent `deliver:{platform, roomId}` —
  le résultat du run est envoyé à la room gateway (telegram/discord/slack/whatsapp) à la fin du run ;
  l'agent dispose de l'outil MCP `vcw_delegate {task, agent?, model?, maxTurns?}` pour déléguer une
  sous-tâche à un sous-agent vibe isolé (workdir temporaire) et récupérer sa réponse finale.
- **Commandes bot gateway (v8 §25)** : `/help`, `/new` (nouvelle conversation), `/stop` (arrête le
  run en cours), `/status` — sur toutes les plateformes ; plus côté agent les outils MCP
  `vcw_sessions_read {sessionId, maxEntries?}` (lire une session) et `vcw_memory_search {q}`
  (recherche plein texte dans la mémoire des profils).
- **Pièces jointes gateway (v8 §29)** : photo/document Telegram, attachment Discord, fichier Slack,
  média WhatsApp → téléchargés (≤ 20 Mo), écrits en **0600** dans le workdir de la session de la
  room, et le run reçoit `[pièce jointe: <nom>]` en plus de la légende (max 4 PJ/message, noms
  assainis, anti-collision `-1`, `-2`… ; audit = nom de fichier seul).
- **Profil par room gateway (v8 §30)** : commande bot `/profile` (`/profile <nom>` active un
  profil/agent pour la room — nouvelle session créée avec `agent=<nom>` ; `/profile none` revient
  au défaut ; la mapping persiste `profile` et `GET /api/gateway/:platform/chats` l'expose).
- **Fork de session (v8 §31)** : `POST /api/sessions/:id/fork {title?, maxEntries?}` → 201 (nouvelle
  session, transcript copié depuis la fin, `vibeSessionId` remis à zéro) ; bouton « Fork » dans le
  header de la vue chat ; `vcw sessions fork <id>` ; outil MCP `vcw_sessions_fork` pour que l'agent
  fork sa propre conversation.
- **Push direct vers une room gateway (v8 §32)** : `POST /api/gateway/:platform/send {chatId, text}`
  → 200 (envoi bot immédiat, sans run ; 503 si plateforme non configurée) et
  `vcw gateway send <platform> <chatId> <texte...>` ; audit = longueur seulement. Les rooms ayant un
  profil affichent un badge « profil · <nom> » dans le panneau gateway des Réglages.
- **Commande bot `/title` (v8 §33)** : `/title <texte>` renomme la conversation de la room (session
  + mapping gateway persistées, `titleAuto` figé) ; `/title` seul affiche le titre actuel.
- **Commande bot `/model` (v8 §34)** : `/model <nom>` applique un modèle à la room — comme vibe
  n'accepte `--model` que sur une nouvelle session, la conversation est recréée avec ce modèle ;
  `/model` seul affiche le modèle actuel.
- **Indicateur « écrit… » (v8 §35)** : à chaque message entrant, `sendChatAction typing` (Telegram) /
  `POST /channels/<id>/typing` (Discord) pendant que le run tourne.
- **CLI gateway complète (v8 §36)** : `vcw gateway chats <platform>`, `link <platform> <chatId>
  [sessionId] [--label X]`, `unlink`, `on|off <platform>`, `test <platform> <chatId> <texte...>`,
  `send` (§32), `status`.
- **Conversations épinglées (v8 §37)** : `PATCH /api/sessions/:id {pinned:true|false}` ; la sidebar
  affiche ★ et trie les épinglées en premier (bouton ☆/★ sur chaque conversation).
- **Commande bot `/compact` (v8 §38)** : réponse honnête — vibe compacte automatiquement le contexte
  quand il approche de la limite.
- **Chat d'équipe amélioré (v8 §39)** : plus de réponses affichées en double (l'entrée finale
  remplace la bulle live streamée via `runId`/`entryId`) ; un membre ne répond qu'une fois par run à
  une mention `@handle` (anti ping multiple, les messages humains re-pinguent librement) ; **pièces
  jointes** dans le composer équipe (＋, fichiers texte ≤ 400 Ko écrits en 0600 dans le workdir de
  la salle, tag `[pièce jointe: …]`) ; **autocomplétion `@membre`** (↑/↓/Entrée ou clic).
- **Cache descripteurs MCP (v8 §40)** : vibe cache les `tools/list` MCP 24 h (clé = config, pas le code) ;
  `POST /api/tools/install` purge désormais ce cache pour `vibecodeweb-tools` → après une mise à jour de
  `src/mcp-tools-server.js`, le bouton « (ré)installer le pont MCP » + une **nouvelle session** rendent
  les nouveaux outils `vcw_*` (kanban, cron, délégation…) visibles des agents.
- **Skills ACP (v8 §39)** : nouveau skill **`vcw-tools`** (tous les outils MCP `vcw_*` : mémoire,
  kanban, sessions, cron, délégation) installé dans `~/.vibe/skills/` ; l'AGENTS.md généré des profils
  liste les outils MCP disponibles à chaque session ; les TOML d'agents incluent le glob `*vcw_*` dans
  `enabled_tools` pour ne jamais bloquer le serveur MCP `vibecodeweb-tools`. Règle d'or documentée :
  l'agent écrit lui-même sa mémoire (`vcw_memory_write`) pour un suivi continu.
- **CLI terminal (v8 §26)** — façon « hermes » CLI : `bin/vcw.js` (binaire `vcw` via `package.json`)
  pilote l'API du serveur en ligne de commande : `vcw sessions [search|read|export]`,
  **`vcw run <texte>`** (nouvelle session + streaming SSE jusqu'à la fin du run), `vcw cron …`,
  `vcw kanban …`, `vcw skills …`, `vcw gateway status`, `vcw backup export <fichier>` — avec
  `VIBECODEWEB_URL` + `VIBECODEWEB_TOKEN` en variables d'environnement et `--json` partout.
- **Titres de sessions par LLM (v8 §27)** — façon Hermes : une session créée sans titre reçoit un
  titre provisoire (60 premiers caractères), puis un mini-run vibe résume la conversation en 3–8 mots
  à la fin du premier échange (`src/features/autotitle.js`, désactivable via `VIBECODEWEB_AUTOTITLE=0`) ;
  un titre saisi manuellement fige la session.

## Outils personnalisés (v4)

> **Note importante — vibe 3.x** : vibe **ne charge plus les tools Python** de `~/.vibe/tools/`
> (mécanisme **déprécié**, un warning est émis au démarrage). Le **point d'extension supporté est
> MCP** : VibeCodeWeb expose donc ses outils personnalisés via un **pont MCP stdio** lancé par vibe.

**Quoi** : des outils définis dans l'UI (Réglages → **Outils personnalisés**), de deux types :

- **`http`** — requête HTTP(S) paramétrable (méthode `GET|POST|PUT|PATCH|DELETE`, URL **http(s)
  obligatoire**, headers, body) avec templates `{{param}}` ;
- **`command`** — commande exécutée **sur le serveur** (template `{{param}}`).

Ils sont exposés à `vibe` via un petit **serveur MCP stdio** (`src/mcp-tools-server.js`, transport
NDJSON JSON-RPC sur stdin/stdout) que **vibe lance lui-même** :

```bash
vibe mcp add vibecodeweb-tools --transport stdio \
  --command node --args /chemin/absolu/vers/VibeCodeWeb/src/mcp-tools-server.js
```

Les outils apparaissent alors dans vibe sous les noms **`vcw_<name>`** (`tools/list`), avec leur
`inputSchema` = les `params` (JSON schema) définis dans l'UI.

**Comment** : Réglages → Outils personnalisés → **créer** un outil (nom `^[a-z][a-z0-9_]{1,63}$`,
description, type, params en JSON schema, bloc `http` ou `command`) → puis **« (Ré)installer dans
vibe »** (`POST /api/tools/install` — **idempotent** : si « vibecodeweb-tools » est déjà présent dans
`GET /api/mcp`, l'appel réussit sans rien dupliquer). Au lancement, vibe spawn
`node src/mcp-tools-server.js`, qui lit **`data/tools.json`** (`$VIBECODEWEB_DATA_DIR/tools.json`,
défaut `./data/tools.json`) et sert `tools/list` / `tools/call`.

**Import / export JSON** : boutons **« Exporter JSON »** (`GET /api/tools/export`,
`Content-Disposition: attachment`) et **« Importer JSON »** (`POST /api/tools/import {tools:[...]}`,
merge par nom — un nom existant est remplacé). Pratique pour partager/versionner une bibliothèque
d'outils — **mais l'export contient la définition complète, headers compris : traitez-le comme un
secret** (ne le committez jamais, retirez les headers avant de le diffuser).

**Sécurité** :

- ⚠️ **type `command` = exécution de code sur le serveur**, au même niveau que le bash de vibe :
  un avertissement est affiché à la création dans l'UI. N'y mettez que des commandes sûres, et **ne
  mettez jamais de secret en clair dans les templates** (URL, body, commande) — les secrets vont
  dans les **headers**.
- Les headers (qui peuvent contenir des clés API) sont stockés **uniquement côté serveur**, dans
  `data/tools.json` : fichier écrit en **mode 0600**, **gitignoré** (`data/` est dans `.gitignore`),
  jamais loggué (masqués dans l'UI et les logs).
- À l'exécution (pont MCP) : appels `http` limités à des URL **http(s)** avec timeout 30 s ;
  `command` exécutée via `sh -c` avec les valeurs passées **entre single quotes** (`'` échappé en
  `'\''`, jamais d'interpolation shell directe), cwd = homeDir, timeout 30 s ; la sortie retournée
  à vibe est tronquée à 20 000 caractères.

## Où vit le contexte des agents

- **Agents locaux (vibe)** : les profils sont des fichiers TOML dans **`~/.vibe/agents/`** (gérés
  dans l'UI, page Agents). L'**historique de conversation est stocké par vibe dans `~/.vibe/`,
  indexé par workdir**. Depuis la v4, une session créée avec `agent: "<nom>"` (et idem pour les
  membres vibe des équipes) a pour workdir **`<homeDir>/agents/<nom>`** — créé automatiquement, soit
  `~/.vibecodeweb/agents/<nom>` par défaut, donc **sous la homeDir et automatiquement autorisé** :
  le **contexte est isolé par profil d'agent**. Les sessions sans agent utilisent la homeDir
  (`~/.vibecodeweb`) inchangée.
- **Agents managés Mistral** : leur contexte vit **côté Studio** (chez Mistral) — **rien n'est
  stocké en local** pour eux.

**API agents managés — fonctionnement** : elle est **fonctionnelle dès qu'une clé API est détenue
par le serveur** (`MISTRAL_API_KEY` ou `VIBECODEWEB_MISTRAL_API_KEY` — clé dédiée à scopes minimaux,
voir DEPLOY.md §3.1). Le serveur fait alors **proxy** vers l'API Studio
(`VIBECODEWEB_MISTRAL_API_BASE`, défaut `https://api.mistral.ai`, `Authorization: Bearer <clé>`,
timeout 120 s — la clé ne quitte jamais le serveur) :

- `GET/POST /api/mistral/agents`, `DELETE /api/mistral/agents/:id` → proxies de
  **`GET/POST/DELETE {base}/v1/agents`** ;
- `GET /api/mistral/connectors` → proxy de **`GET {base}/v1/connectors`** ;
- `POST /api/sessions {kind:"mistral", mistralAgentId}` puis `POST /api/sessions/:id/messages` →
  **`POST {base}/v1/agents/completions`** (`stream:true`), flux SSE normalisé en entrées
  `message`/`reasoning`/`effect` poussées dans la session et diffusées en SSE.

Sans clé : `GET /api/mistral/status` → `{"configured":false}` et toute mutation `/api/mistral/*` →
`503 {"error":"no_mistral_key"}` (comportement normal, pas un bug).

## Arborescence du projet

```
VibeCodeWeb/
├── CONTRACT.md                  # contrat complet : HTTP (§4), sécurité (§5), pont vibe (§6),
│                                #   env (§7), addendum v3 agents managés + équipes (§12),
│                                #   addendum v4 outils personnalisés + contexte agents (§13)
├── package.json                 # "type": "module", script "start", zéro dépendance
├── .env.example                 # modèle de configuration (VIBECODEWEB_TOKEN requis,
│                                #   MISTRAL_API_KEY optionnel v3)
├── .gitignore                   # data/, .env, node_modules/, *.log
├── server.js                    # point d'entrée (node:http, bind 127.0.0.1:8787 par défaut)
├── src/
│   ├── core/                    # config, auth, httpd, store, vibe, sse, audit, chargeur de features
│   ├── features/                # mcp.js, agents.js, mistral.js (agents managés Studio, v3),
│   │                            #   teams.js (équipes multi-agents, v3 — remplace bots.js),
│   │                            #   tools.js (outils personnalisés vcw_*, v4)
│   └── mcp-tools-server.js      # pont MCP stdio « vibecodeweb-tools », lancé PAR vibe (v4) :
│                                #   lit data/tools.json, sert tools/list + tools/call (NDJSON)
├── public/                      # frontend vanilla (index.html, app.js, style.css) — thème sombre, FR,
│                                #   nav Chat / Équipes / Agents / Réglages, MCP + outils
│                                #   personnalisés dans Réglages
├── data/                        # persistance runtime (gitignorée) : sessions.json, teams.json,
│                                #   audit.log, runs/<runId>/, tools.json (v4, mode 0600 —
│                                #   définitions des outils personnalisés + headers = secret)
├── docs/
│   └── DEPLOY.md                # guide de déploiement VPS défensif (systemd, TLS, pare-feu,
│                                #   tunnel SSH, clé API Mistral dédiée)
└── deploy/
    ├── vibecodeweb.service      # unité systemd durcie
    ├── Caddyfile.example        # reverse proxy Caddy (TLS auto) → 127.0.0.1:8787
    └── nginx-site.conf.example  # reverse proxy nginx (443) → 127.0.0.1:8787
```

## Variables d'environnement (v3–v4 — la liste complète est dans CONTRACT.md §7)

| Var | Défaut | Rôle |
|---|---|---|
| `VIBECODEWEB_TOKEN` | **requis** | token d'accès UI (Bearer + login) — secret n° 1 |
| `MISTRAL_API_KEY` ou `VIBECODEWEB_MISTRAL_API_KEY` | *(vide)* | **clé API Mistral détenue par le serveur** (agents managés, équipes mixtes) — secret n° 2, optionnel : sans elle l'app démarre mais `/api/mistral/*` → `configured:false` / `503 no_mistral_key` |
| `VIBECODEWEB_MISTRAL_API_BASE` | `https://api.mistral.ai` | base de l'API Studio ; tous les appels partent UNIQUEMENT vers cette URL (surchargeable pour tests/mock) |

> Note (v3) : un `MISTRAL_API_KEY` « nu » dans l'environnement du service est **hérité par les
> processus `vibe` spawnés** (contrat §6) — le CLI s'authentifierait alors aussi avec cette clé.
> Si vous voulez que le CLI garde sa propre clé (`~/.vibe/config.toml`) et que l'app ait la sienne,
> utilisez **`VIBECODEWEB_MISTRAL_API_KEY`** pour l'application.
>
> Note (v4) : les outils personnalisés sont persistés dans
> **`$VIBECODEWEB_DATA_DIR/tools.json`** (défaut `./data/tools.json`, mode **0600**, gitignoré via
> `data/`). `VIBECODEWEB_DATA_DIR` est **hérité par les processus `vibe` spawnés** (contrat §6) :
> c'est ainsi que le pont MCP `node src/mcp-tools-server.js` lancé par vibe retrouve le fichier.

## Sécurité (résumé du contrat §5 + addenda v3/v4 — aucune exception)

- Refus de démarrer sans `VIBECODEWEB_TOKEN` (>= 16 caractères) ; comparaison en temps constant.
- Bind `127.0.0.1:8787` par défaut — **jamais d'exposition directe du port** ; warning explicite si
  `VIBECODEWEB_HOST=0.0.0.0`.
- Auth sur toutes les routes `/api/*` sauf `/api/health` et `/api/login` : cookie `vcw_session`
  (HMAC-SHA256, invalide si le token change) **ou** `Authorization: Bearer <token>`.
- Toute méthode mutante exige en plus `X-Requested-With: vibecodeweb` (anti-CSRF, en complément de
  `SameSite=Strict`).
- Rate-limit du login : 5 tentatives / 60 s / IP → `429` ; chaque tentative est auditée.
- Headers de sécurité sur **chaque** réponse + CSP stricte (`default-src 'self'`, `frame-ancestors
  'none'`, aucun script inline côté frontend).
- `workdir` validé par `realpath` contre `VIBECODEWEB_ALLOWED_DIRS` (défaut `$HOME`, plus la
  homeDir dédiée `~/.vibecodeweb` ajoutée automatiquement).
- `child_process.spawn` toujours avec **tableau d'args**, jamais de shell string.
- Audit de chaque appel mutant et de chaque login dans `data/audit.log` (`{ts,ip,action,target,
  status}` — jamais de token, jamais de clé API, jamais de contenu de message).
- Un seul run actif par session/équipe (`409` sinon), timeout des runs
  (`VIBECODEWEB_RUN_TIMEOUT_SEC`, défaut 900 s → SIGTERM puis SIGKILL), corps de requête limité
  à 1 MiB (`413`).
- **Second secret côté serveur (v3)** : `MISTRAL_API_KEY` donne accès au **compte Mistral** (agents
  managés, connecteurs OAuth Gmail/Drive/GitHub, consommation de crédits). Mêmes règles que le
  token : fichier d'env `0600` root:root, **jamais logguée** (longueurs au plus), jamais commitée,
  **jamais transmise au navigateur** — le serveur appelle l'API Studio en HTTPS sortant
  (`Authorization: Bearer <clé>`, uniquement vers `VIBECODEWEB_MISTRAL_API_BASE`, timeout 120 s,
  ids validés `^[A-Za-z0-9_-]{1,64}$`) et le front ne reçoit que des listes/réponses normalisées.
  **Scope recommandé** : une **clé API Mistral dédiée à ce service**, restreinte aux scopes
  agents/connecteurs strictement nécessaires (pas de scope admin/facturation) — voir DEPLOY.md §3.1.
- **Outils personnalisés (v4)** : les définitions (dont les **headers**, qui peuvent contenir des
  clés API) sont stockées dans `data/tools.json` — mode **0600**, gitignoré, jamais loggué (masquées
  dans l'UI et les logs). Un outil de type **`command` s'exécute sur le serveur**, au même niveau
  que le bash de vibe (avertissement affiché à la création) : **aucun secret en clair dans les
  templates** (URL, body, commande) — les secrets vont dans les headers, côté serveur uniquement.

## Déploiement en production

Voir [**docs/DEPLOY.md**](docs/DEPLOY.md) — guide pas à pas et défensif :

1. utilisateur dédié `vibecodeweb` (sans shell) + répertoires `/opt/vibecodeweb`, `/var/lib/vibecodeweb` ;
2. service systemd durci ([`deploy/vibecodeweb.service`](deploy/vibecodeweb.service)) avec
   `EnvironmentFile=-/etc/vibecodeweb/env` (0600) : `VIBECODEWEB_TOKEN` (obligatoire) **et**
   `MISTRAL_API_KEY` / `VIBECODEWEB_MISTRAL_API_KEY` (optionnel, v3 — agents managés) ;
3. **reverse proxy TLS obligatoire** : [`deploy/Caddyfile.example`](deploy/Caddyfile.example)
   (TLS auto) ou [`deploy/nginx-site.conf.example`](deploy/nginx-site.conf.example) (443 →
   `proxy_pass http://127.0.0.1:8787`, buffering off pour la SSE — `/api/sessions/:id/stream` **et**
   `/api/teams/:id/stream`) ;
4. pare-feu `ufw` : `default deny incoming`, ouvrir **uniquement** 22/tcp et 443/tcp — **ne jamais
   ouvrir 8787** (le VPS a besoin d'un egress 443 sortant vers `api.mistral.ai` pour les agents
   managés) ;
5. alternative sans port ouvert : tunnel SSH (`ssh -N -L 8787:127.0.0.1:8787 vps`) ou VPN/WireGuard ;
6. rotation des **deux secrets** (token UI + clé API Mistral), fail2ban sur les 401, mises à jour,
   monitoring, checklist post-déploiement (dont `/api/mistral/status` → `configured:true`, et v4 :
   `GET /api/tools` → 200 + `POST /api/tools/install` idempotent — DEPLOY.md §12).

## Limitations connues

- **Un seul token partagé** : pas de comptes individuels ni de rôles — tout détenteur du token a un
  contrôle total sur l'agent (et donc sur le serveur). D'où l'importance capitale de DEPLOY.md.
- **Deux secrets côté VPS (v3)** : token UI + clé API Mistral. Une compromission de l'interface
  expose potentiellement les deux (l'env du process est lisible par l'utilisateur de service) :
  d'où une **clé Mistral dédiée à scopes minimaux** + rotation régulière des deux — DEPLOY.md §8.
- **Sans `MISTRAL_API_KEY`** : l'app démarre, mais agents managés, sessions `kind:"mistral"` et
  membres d'équipe `mistral` sont indisponibles (`GET /api/mistral/status` → `configured:false`,
  mutations → `503 {"error":"no_mistral_key"}`).
- **Stockage plat en JSON** (`data/sessions.json`, `data/teams.json`) : mono-instance, pas de base
  de données ; penser aux sauvegardes chiffrées de `data/` (l'historique des conversations est
  sensible).
- **SSE unidirectionnel** (pas de WebSocket) : le reverse proxy doit désactiver le buffering pour
  `/api/sessions/:id/stream` **et** `/api/teams/:id/stream` (c'est le cas dans les deux exemples
  `deploy/`).
- **Corps de requête limité à 1 MiB** (`413` au-delà).
- **Zéro dépendance npm** : stdlib Node uniquement — pas de hot-reload ; redémarrer le service après
  une mise à jour du code.
- **vibe 3.x** : les tools Python de `~/.vibe/tools/` ne sont **plus chargés** (mécanisme déprécié,
  warning au démarrage) — utilisez les **outils personnalisés MCP** (`vcw_*`, v4) à la place.

## Documentation

- [docs/DEPLOY.md](docs/DEPLOY.md) — déploiement défensif sur VPS, dont la clé API Mistral dédiée
  (agents managés) : lecture indispensable avant toute mise en production.
- [CONTRACT.md](CONTRACT.md) — contrat complet : routes HTTP (§4), exigences de sécurité testables
  (§5), contrat du pont `vibe` (§6), variables d'environnement (§7), contrat frontend (§8),
  addendum v3 — agents managés Mistral, équipes multi-agents, UI (§12), addendum v4 — outils
  personnalisés MCP (`vcw_*`), contexte par agent, flux de pensée sobre (§13).

> **Note agents** — si les outils MCP `vcw_*` semblent manquer dans une session : le cache descripteurs
> MCP de vibe (24 h, clé = config) est purgé par `POST /api/tools/install` (§40) ; ouvrir ensuite une
> **nouvelle session** et vérifier le glob `"*vcw_*"` dans `enabled_tools`. Procédure détaillée dans le
> skill `vcw-tools`.

- **Réglages en page flottante (v8 §42)** : `#/settings` ouvre un overlay plein écran avec sidebar de
  catégories (Général, Connecteurs MCP, Gateway, Sauvegarde, Outils personnalisés, Serveur & audit) ;
  catégorie active mémorisée, fermeture par ✕/Échap/backdrop. Ajouter une catégorie = 1 bloc
  `.settings-cat` dans `index.html` + 1 entrée dans `SETTINGS_CATS` (`app.js`).

## Durcissement sécurité (v8 §43, branche `v8/security-hardening`)

Suite à un audit complet (0 critique / 3 hautes / 14 moyennes) : revalidation complète au restore de
backup + `assertWorkdir` avant chaque spawn (H1), allowlist des expéditeurs gateway
(`VIBECODEWEB_GATEWAY_ALLOWED_CHATS`, H2), rate-limit Bearer global 20/60 s + rotation `audit.log`
(H3), validation `vibeSessionId`, sync skills en `https:` uniquement anti-SSRF sans symlinks,
contrôles realpath sur les PJ, filtre générique des secrets dans l'env des process fils, umask 0077,
HMAC webhook WhatsApp optionnel, plafonds anti-DoS (file gateway, buffers NDJSON), masquage des
secrets dans le bundle de backup, CLI en 0600 + https hors loopback, HSTS, `/api/meta` épuré.
Nouvelles variables : `VIBECODEWEB_GATEWAY_ALLOWED_CHATS`, `VIBECODEWEB_WHATSAPP_APP_SECRET` (voir
`.env.example`). Suite : 78 tests, 0 fail.

## Addendum v9 — agentique « façon Hermes » (branche `v9/hermes-agentics`, contrat §48)

- **Pairing / ACL gateway** (`data/pairing.json`, routes `/api/pairing*`, vue `#/pairing`) : un chat
  non approuvé reçoit un acquittement unique et **aucun run** n'est lancé tant que l'admin n'a pas
  approuvé (`POST /api/pairing/approve`) ; rejet/révocation, config `allowAllUsers|pairingRequired|
  dmOnly` (`PATCH /api/pairing/config`), migration auto des rooms déjà connues de `gateway.json`.
  Le code de pairing (6 car.) est affiché à l'admin, jamais loggué. `VIBECODEWEB_PAIRING=0`
  désactive la barrière (réservé aux tests de régression).
- **Mémoire MEMORY / USER / SOUL + curator** (contrat §48.1, vue `#/memory`) : routes
  `GET/PUT /api/profiles/:name/memory[/:kind]` (kind `memory|user|soul`, écriture atomique 0600) et
  `POST /api/profiles/:name/memory/curate` (run vibe dédié « Curator <name> ») ; nouveaux outils MCP
  `vcw_memory_read {profile, kind?}`, `vcw_soul_read {profile}` et paramètre `kind?` de
  `vcw_memory_write` (défaut `memory`, rétrocompatible).
- **Cron : livraison gateway + historique** (§48.3) : `job.delivery = {type:'session'} |
  {type:'gateway', platform, chatId}` livré via `sendToPlatform` à la fin du run ;
  `POST /api/cron/:id/run` (manuel, `202 {runId, executionId}`) et
  `GET /api/cron/:id/executions` (historique, `data/cron-executions.json` ring buffer 500, 0600).
- **Skills marketplace + versions** (§48.4) : `POST /api/skills/install {source}` (git `https:`,
  raw SKILL.md, `file:` local, `skills.sh:<id>` — allowlist de hosts anti-SSRF, `400` sinon),
  `GET /api/skills/catalog?q=` (skills.sh), snapshots dans `~/.vibe/skills/.versions/<name>/<id>/`
  avant écrasement, `GET /api/skills/:name/versions`, `POST /api/skills/:name/rollback {version}`.
- **Options de run par source** (§48.5, `settings.v9` exposé par `GET/PUT /api/settings`) :
  `platformApprovals` (ex. `telegram:'ask'`), `platformToolsets` (globs → `--enabled-tools` répété
  si `vibe --help` l'expose), `injectSoul` (bloc `[SOUL]…[/SOUL]` préfixé au 1er message du run).
  Résolution `session > source > config` dans `src/core/runopts.js` (normalisée par `sanitizeV9`).
- **Analytics & logs** (§48.6, vue `#/analytics`) : `GET /api/analytics/summary?days=1..90`,
  `GET /api/analytics/sessions/:id`, `GET /api/logs?file=audit.log&limit=1..500` (whitelist stricte).

Tests : `env -u LD_LIBRARY_PATH /usr/bin/node --test tests/*.test.js` → **152 tests, 0 fail**.

## Durcissement sécurité — audit du 12/12/2026 (branche `feat/persistence-and-audit-fixes`, contrat §49)

Suite à `docs/AUDIT-2026-12-12.md` (failles S1–S9 prouvées), 34 commits, **321 tests, 0 fail** :

- **S1 — Pairing/ACL renforcé** : le gate couvre **tous les chats** (groupes compris ; `dmOnly` = groupes
  refusés silencieusement), allowlist par utilisateur (`VIBECODEWEB_GATEWAY_ALLOWED_USERS` +
  `VIBECODEWEB_<PLATFORM>_ALLOWED_USERS`), codes à TTL 1 h / max 3 pending / lockout 15 min,
  migration DM-only, re-check du gate avant chaque envoi (anti-TOCTOU), gate de livraison cron
  indépendant de l'état live de la plateforme, HMAC WhatsApp obligatoire si allowlist whatsapp.
- **S2/S3 — Approbations réelles** : en ACP, toute demande de permission est **refusée** sauf
  policy `auto-approve` explicite (option `allow_once` strictement cohérente) ; `platformApprovals`
  et `platformToolsets` s'appliquent enfin aux sessions gateway/cron/web (créées sans policy figée) ;
  toolset invalide = **fail-closed** (natifs read-only), globs « namespace entier » jamais émis.
- **S4/S6 — Outils MCP cloisonnés** : outils custom exposés en `vcwx_<name>` (natifs `vcw_*` réservés,
  résolus avant tout alias) ; contexte du run transmis au pont (`VCW_RUN_*`) → mémoire/SOUL scopées
  au profil de la session, sessions restreintes à la même room/source, `vcw_skill_write` refusé hors web.
- **S7 — Outils `command` sans shell pour les valeurs** (`src/core/shellsafe.js`) : template avec
  placeholder = allowlist de programmes read-only + exécution **argv sans shell** ; plus de `sh -c`
  sur une valeur substituée. Env des fils assaini (denylist étendue, PATH épinglé).
- **S5/S8/S9 — HTTP** : auth **avant** lecture du corps (401 sans bufferiser), `req.rawBody` pour la
  signature HMAC WhatsApp (vérifiée sur le brut), plafonds par route (login 16 KiB, webhook 256 KiB,
  messages 84 MiB, restore 64 MiB — nginx d'exemple et UI alignés), rate-limit double dimension
  **IP dur 100/60 s + empreinte d'identifiant par IP** (anti brute-force du token).
- Voir `CONTRACT.md` §49.3 pour le détail des contrats et `.env.example` pour les nouvelles variables.
