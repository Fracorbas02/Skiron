# FEATURE — Gateways « signal » et « matrix » (bloc B2)

Bloc B2 de `CONTRACT-FEATURES.md` : ajoute les plateformes **Signal** et **Matrix** aux gateways
Skiron, avec le même contrat que telegram/discord/slack/whatsapp (mapping room → session Skiron,
run vibe sur message entrant, réponse renvoeyée dans la room, pairing/ACL façon Hermes).

- `src/features/gateway-signal.js` — plateforme `signal` (webhook entrant public protégé).
- `src/features/gateway-matrix.js` — plateforme `matrix` (polling `/sync` du Client-Server API).
- `src/core/pairing.js` — `PAIRING_PLATFORMS` étendu à `['telegram','discord','slack','whatsapp','signal','matrix']`
  (seule modification de ce fichier : `resolveAllowedUsers` reconnaît alors
  `VIBECODEWEB_SIGNAL_ALLOWED_USERS` / `VIBECODEWEB_MATRIX_ALLOWED_USERS` et
  `normalizePairingState` accepte les entrées de ces plateformes).
- `tests/feat-gateways-extra.test.js` — tests unitaires + intégration (vrai serveur + mocks).

Les deux modules sont **auto-chargés** par `src/core/features.js`. Ordre alphabétique :
`gateway-matrix.js` < `gateway-signal.js` < `gateway.js` — leurs routes **littérales**
`/api/gateway/signal/*` et `/api/gateway/matrix/*` sont donc enregistrées **avant** les routes
génériques `/api/gateway/:platform/*` de `gateway.js` et priment pour ces deux plateformes
(le routeur `src/core/httpd.js` prend la première route qui matche). Les autres plateformes
(telegram/discord/slack/whatsapp) restent servies par `gateway.js`, inchangé.

## 1. Signal (`gateway-signal.js`)

Signal n'a pas d'API bot HTTP native utilisable en stdlib seule (protocole libsignal natif) :
l'intégration passe par un **sidecar** de type `signal-cli-rest-api` joint en HTTP, configuré par
l'opérateur. Contrat sidecar minimal supposé :

- **sortant** : `POST <base>/v1/send` `{ number, recipients: [<id externe>], message }` ;
- **entrant** : le sidecar (ou un relais) POSTe les messages sur le webhook public ci-dessous.

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `SIGNAL_BOT_NUMBER` | — (requis) | numéro E.164 du compte bot (`^\+?[0-9]{5,15}$`) |
| `VIBECODEWEB_SIGNAL_API_BASE` | `http://127.0.0.1:8080` | base du sidecar ; `http` accepté **uniquement vers une IP littérale** (sidecar local / mock), tout hostname exige `https` ; résolution DNS via `safeLookup` (netguard) |
| `SIGNAL_WEBHOOK_SECRET` | — | secret de **path** du webhook (comparaison temps constant) ; absent → webhook refusé 403 |
| `SIGNAL_HMAC_SECRET` | — | si défini, header `X-Skiron-Signature-256: sha256=<HMAC-SHA256(corps brut)>` exigé sur chaque POST ; **obligatoire (fail-closed 403) si une allowlist utilisateurs signal est définie** (miroir du S1b WhatsApp : sans HMAC, la seule connaissance du secret de path permettrait d'usurper l'expéditeur) |
| `VIBECODEWEB_SIGNAL_ALLOWED_CHATS` | — | CSV d'ids de rooms autorisées (ids **externes** ou internes) |
| `VIBECODEWEB_SIGNAL_ALLOWED_USERS` | — | CSV d'ids utilisateurs autorisés (union avec `VIBECODEWEB_GATEWAY_ALLOWED_USERS`) |
| `VIBECODEWEB_GATEWAY_ALLOWED_CHATS` | — | CSV global : les entrées `signal:<id>` sont honors par ce module |
| `VIBECODEWEB_GATEWAY_POLL_SEC` | 5 | (non utilisé par signal — webhook-driven) |
| `VIBECODEWEB_PAIRING` | — | `=0` désactive la barrière de pairing (escape hatch) |

### Webhook entrant (route PUBLIQUE)

`POST /api/gateway/signal/webhook/:secret` — `{ public: true, maxBody: 256 KiB, preBody }` :

1. `preBody` (AVANT lecture du corps) : rate-limit **30 req/min/IP** (fenêtre glissante → `429`
   + `Retry-After: 60`) → secret de path (temps constant → `403`) → plateforme désactivée (`404`)
   → non configurée (`503`) → HMAC requis mais absent (`403`, fail-closed) ;
2. handler : vérification **HMAC-SHA256 du corps brut** (`req.rawBody` posé par le core avant
   `JSON.parse`, comparaison temps constant, fail-closed si `rawBody` absent) ;
3. dédup **synchrone** par `messageId` (ou empreinte sha256 du payload canonique) persistée 48 h
   dans `gateway-signal.json` (`seen`) — marquée AVANT la réponse 200 ;
4. réponse **200 immédiate** `{ ok:true, processed:N }` ; les runs sont drainés **après** la réponse.

Payload attendu (objet seul, tableau, ou `{ "messages": [...] }`) :

```json
{ "messageId": "…", "sender": "+33612345678", "message": "texte",
  "groupId": "…", "groupName": "…", "senderName": "Alice" }
```

`room = groupId || sender` ; `isPrivate = !groupId` ; `userId = sender`. Items mal formés ou sans
texte ignorés (pas de pièces jointes en v1). Pas de handshake GET (le sidecar n'en exige pas).

### chatId interne

Conforme `RE_ID` `^[A-Za-z0-9_-]{1,64}$` (clés de pairing + params de route) : un id externe déjà
conforme (UUID Signal) est utilisé tel quel ; sinon (téléphone `+33…`, id de groupe) il est
remplacé par son **empreinte sha256 salée** (64 hex, déterministe). L'id externe est conservé dans
l'entrée de chat (`externalId`) pour l'envoi et l'affichage ; les routes acceptent les deux formes
(elles normalisent l'entrée).

## 2. Matrix (`gateway-matrix.js`)

Matrix (Client-Server API d'un homeserver) n'a **pas de webhook sortant natif** (les appservices
sont le mécanisme inverse) : les entrants arrivent par **polling** de `GET /sync`, comme
Telegram/Discord/Slack. L'exigence « webhook signé HMAC si la plateforme l'exige » ne s'applique
donc pas à Matrix.

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `MATRIX_ACCESS_TOKEN` | — (requis) | token d'accès (Bearer) ; le filtre générique `TOKEN` de `sanitizedChildEnv` le retire de l'env des process fils |
| `VIBECODEWEB_MATRIX_API_BASE` | `https://matrix-client.matrix.org` | URL du homeserver (mêmes règles que signal : http réservé aux IP littérales, hostname → https + `safeLookup`) |
| `MATRIX_USER_ID` | — | id du bot (`@bot:hs`) pour ignorer ses propres messages ; sinon résolu une fois via `GET /_matrix/client/v3/account/whoami` |
| `VIBECODEWEB_MATRIX_ALLOWED_CHATS` / `…_ALLOWED_USERS` | — | CSV allowlists (idem signal) ; entrées `matrix:<id>` du CSV global honors |
| `VIBECODEWEB_GATEWAY_POLL_SEC` | 5 | période de poll (min 1, max 3600), partagée avec gateway.js |

### Polling `/sync`

- `GET <base>/_matrix/client/v3/sync?since=<next_batch>&timeout=<ms>` (Bearer) ; curseur
  `next_batch` persisté ; garde de réentrance ; long-poll plafonné à 30 s.
- **Première activation** (toggle on, ou boot avec `enabled` déjà true) : **snapshot** du curseur
  à « maintenant » (`GET /sync?timeout=0`) **sans traiter l'historique** ; fail-closed : en cas
  d'échec `initialized` reste `false` et le tick suivant retente.
- Seuls les événements `m.room.message` / `msgtype = m.text` des rooms **jointes** sont traités ;
  messages du bot ignorés (`sender === botUserId`) ; dédup par `event_id` (48 h) ; plafond 100
  événements par room et par poll ; `isPrivate = false` par défaut (conservateur, comme Discord :
  un salon Matrix n'est pas prouvable comme DM depuis `/sync`).
- **sortant** : `PUT <base>/_matrix/client/v3/rooms/<roomId encodé>/send/m.room.message/<txnId>`
  `{ msgtype:"m.text", body }` ; `txnId = uuid` ; découpé si > 4000 car.

### chatId interne

Une room Matrix `!<opaque>:<hs>` n'est **jamais** conforme `RE_ID` (« `!` », « `:` ») → empreinte
sha256 salée (64 hex, déterministe) ; l'id externe est conservé (`externalId`) et encodé
(`encodeURIComponent`) dans le path d'envoi.

## 3. Routes (les deux plateformes)

Kit `mcp.js` (`wrap` : auth + `X-Requested-With` + conversion d'erreurs) + `auditCall` sur chaque
route. `<p>` = `signal` ou `matrix` :

| Route | Description |
|---|---|
| `GET /api/gateway/<p>/status` | `{ <p>: { configured, enabled, initialized, polling, webhook, chats } }` |
| `POST /api/gateway/<p>/toggle` `{enabled}` | 503 `not_configured` si non configuré ; matrix : 1ʳᵉ activation → snapshot |
| `GET /api/gateway/<p>/chats` | rooms mappées `{ chatId, sessionId, title, createdAt, externalId }` |
| `POST /api/gateway/<p>/chats` `{chatId, sessionId?, label?}` | 201 ; `sessionId` validé `RE_ID` + existant, sinon session créée auto (`<p>: <label>`, workdir = homeDir, `gateway = <p>`, `approvalPolicy = null` non figé) |
| `DELETE /api/gateway/<p>/chats/:chatId` | unlink (session conservée), purge file/drain de la room |
| `POST /api/gateway/<p>/test` `{chatId, text, label?, isPrivate?, userId?}` | 202 — simule un message entrant (commandes `/…` comprises) |
| `POST /api/gateway/<p>/send` `{chatId, text}` | push sans run ; 503 si non configuré ; **403 `delivery_gate`** si le gate de livraison refuse ; 502 `send_failed` |
| `GET /api/gateway/<p>/pairing` | `{ config, pending (avec codes), approved }` — état dédié `pairing-<p>.json` |
| `PATCH /api/gateway/<p>/pairing/config` | `{ allowAllUsers?, pairingRequired?, dmOnly? }` (booléens stricts) |
| `POST /api/gateway/<p>/pairing/approve` `{chatId}` | approuve + message de bienvenue |
| `POST /api/gateway/<p>/pairing/reject` `{chatId}` | 404 si pas de pending |
| `DELETE /api/gateway/<p>/pairing/approved/:chatId` | révoque + purge file/drain (re-gate immédiat) |
| `POST /api/gateway/<p>/webhook/:secret` | **signal uniquement** (public, voir §1) |

Commandes bot minimales (chat approuvé, pas de run) : `/help` (`/start`), `/status`, `/stop` ;
toute autre `/…` inconnue → aide. Réponse re-vérifiée contre le gate avant envoi (TOCTOU).

## 4. Pairing & ACL (mécanismes de `src/core/pairing.js`)

- **État dédié par plateforme** : `data/pairing-signal.json` / `data/pairing-matrix.json`
  (0600, atomique tmp+rename via `createPairingStore`) — **fichiers séparés** de
  `data/pairing.json` de `gateway.js` pour éviter toute course d'écriture entre modules
  (chaque module garde une copie en mémoire de SON fichier).
- Gate sur **tous** les chats quand `pairingRequired && !allowAllUsers` : chat non approuvé →
  `registerPending` (code 6 car. `crypto.randomInt`, TTL 1 h, max 3 pending/plateforme, lockout
  15 min après 5 échecs, `codeEquals` temps constant) + acquittement **une fois** + **aucun run**
  (pas de `ensureRoom`) ; `dmOnly:true` → groupe/salon non approuvé refusé **silencieusement**.
- Un message qui EST un code de 6 car. dans un chat en attente = tentative de vérification
  (`verifyPendingCode`) → succès : approuvé `by:"code"` + bienvenue ; jamais de run pour le code.
- Allowlist rooms (H2) : CSV dédié + entrées `<p>:<id>` du CSV global — room hors liste → ignorée
  (pas de run, pas de réponse, pas de commande).
- Allowlist utilisateurs : `resolveAllowedUsers` (CSV globale + `VIBECODEWEB_<P>_ALLOWED_USERS`),
  vérifiée sur **chaque** message (`userId`) ; définie + userId absent/hors liste → refus
  (fail-closed) + message de refus une fois (ou silence si groupe et `dmOnly`).
- **Gate de livraison** (miroir S1d) re-vérifié avant tout envoi de réponse de run ou push
  `/send` : `isRoomAllowed` + `isApproved` si pairing actif + allowlist user si `userId`
  pertinent — **indépendant de `enabled`** (fail-closed) ; refus → aucun envoi, audité
  `gateway.message.dropped / delivery-gate` (clé `plateforme:chatId`, jamais de contenu).
- TOCTOU : le gate est re-vérifié au drain (avant `startRun`) et dans le hook `onRunFinished`
  (avant d'envoyer la réponse) — révocation mid-run → message jeté, audité `after-gate-recheck`.
- Migration au boot : `migrateFromGateway` sur les chats déjà mappés — signal : seul un **UUID**
  prouve un DM (heuristique passée en 4ᵉ argument) ; matrix : rien n'est prouvable → tout en
  pending (jamais d'auto-approbation d'un salon).

## 5. Pipeline message → run → réponse

`handleIncoming` (après gates) : commandes `/…` → sinon `ensureRoom` (session auto) → file par
room (plafond 5, min 3 s entre deux runs, drain différé) → `ctx.vibe.startRun(session, text,
{ ip: <p>, gateway: <p> })` → hook `ctx.vibe.onRunFinished` → `lastRunAssistantText` (export de
`gateway.js`, entrées du run via `run_id`/`seqBefore`) → `deliver` (gate de livraison re-vérifié)
→ réponse découpée si > 4000 car.

**Envoi** : `deliver()` délègue d'abord à **`sendToPlatform`** (export stable de `gateway.js`,
importé en lecture seule) — si le runtime de `gateway.js` connaît la plateforme (travail du bloc
B1), l'envoi passe par lui avec son gate S1d ; s'il ne la connaît pas (`404`) ou n'est pas
initialisé (`503`), **repli** sur l'envoi direct du module (gate local déjà vérifié). Jamais de
double envoi : un retour `false` de `sendToPlatform` n'est pas suivi d'un repli. Les messages de
protocole de pairing (acquittement/bienvenue/verrouillage) utilisent `sendRaw` (envoi direct,
miroir de `pf.sendReply` dans gateway.js) vers l'**id externe**.

## 6. Sécurité

- Secrets **uniquement en variables d'environnement**, jamais persistés, jamais loggués/audités,
  jamais dans une réponse ; logs = longueurs uniquement (`len:N`).
- Auth AVANT lecture du corps sur toutes les routes non publiques (core S5) + `wrap` (défense en
  profondeur) ; webhook public protégé par rate-limit + secret de path temps constant + HMAC du
  corps brut (fail-closed) + `maxBody` 256 KiB + `preBody` (refus sans lire le corps).
- Sortants : uniquement vers la base configurée par l'opérateur (origine de confiance, pattern
  `gateway.js`) ; `http` réservé aux IP littérales ; hostname → `https` + résolution via
  `safeLookup` (netguard, CWE-918) ; IP littérale hors origine de confiance → `isBlockedIp`.
  **Aucune URL dérivée d'un message entrant n'est jamais sollicitée** (pas de téléchargement de
  pièce jointe en v1).
- Écritures atomiques tmp+rename mode 0600 (`gateway-<p>.json`, `pairing-<p>.json`) ; ids validés
  `RE_ID` ; pas de `..` ; pas de shell (aucun `spawn` dans ces modules).
- `MATRIX_ACCESS_TOKEN` / `SIGNAL_*_SECRET` sont retirés de l'env des process fils par le filtre
  générique `TOKEN|SECRET|…` de `sanitizedChildEnv` (`src/core/config.js`).

## 7. Limites connues

- **Signal** : dépend d'un sidecar `signal-cli-rest-api` (contrat `/v1/send` + webhook) — pas de
  support natif libsignal ; pas de pièces jointes (v1) ; pas de polling (webhook uniquement) ;
  pas de handshake GET.
- **Matrix** : pas de webhook (la plateforme n'en offre pas) ; `isPrivate=false` conservateur
  (dmOnly → refus silencieux des salons non approuvés jusqu'à approbation) ; pas de pièces
  jointes ; pas de gestion des invitations/joins automatiques (le bot doit être rejoint dans la
  room) ; étiquette de room = id de room (pas de résolution du nom `m.room.name`).
- Les deux modules dupliquent volontairement leur petit kit (client HTTP netguard, rate-limiter,
  store atomique, splitText) pour respecter le périmètre de fichiers disjoint du contrat —
  factorisation possible dans un bloc ultérieur.
- `GET /api/gateway/status` (global, `gateway.js`) ne liste pas signal/matrix : chaque module
  expose son propre `GET /api/gateway/<p>/status` (agrégation UI = bloc B3).
- `sanitizedChildEnv` (`src/core/config.js`, hors périmètre B2) : `SIGNAL_BOT_NUMBER` (donnée
  personnelle, pas un credential) n'est pas dans la denylist explicite — à ajouter si souhaité.
  `.env.example` (hors périmètre B2) ne documente pas les nouvelles variables.

## 8. Notes d'intégration cross-blocs (hors périmètre B2)

- **`gateway.js` (bloc B1)** : `pairingBody()` (routes `/api/pairing/approve|reject`) suppose
  `platforms[platform]` existant pour tout `isPairingPlatform(platform)` — avec signal/matrix
  ajoutés à `PAIRING_PLATFORMS`, un `POST /api/pairing/approve {platform:"signal"}` retourne 500
  (TypeError) tant que B1 n'a pas enregistré ces plateformes dans son runtime. L'approbation
  signal/matrix passe par les routes dédiées `/api/gateway/<p>/pairing/*` en attendant.
- **`sendToPlatform`** : ne connaît que les plateformes du runtime de `gateway.js` ; nos modules
  basculent sur leur envoi direct tant que B1 ne les y a pas enregistrées (voir §5).
- **`public/` (bloc B3)** : l'UI doit agréger `GET /api/gateway/signal/status`,
  `GET /api/gateway/matrix/status`, `GET /api/gateway/<p>/pairing` (codes de pairing dédiés) —
  `GET /api/pairing` de `gateway.js` ne voit que `data/pairing.json`.
- **`src/core/config.js` / `.env.example`** (personne dans ce contrat) : denylist
  `SIGNAL_BOT_NUMBER` + documentation des variables (voir §7).
- Tests existants ajustés (sonde « plateforme inconnue » déplacée de `signal` vers `sms`, toujours
  inconnue) : `tests/v9.pairing.test.js` (2 assertions), `tests/api.v8.test.js` (1 assertion) —
  requis par l'ajout imposé de signal/matrix à `PAIRING_PLATFORMS`.
