# FEATURE — Catalogue de connecteurs prêts à l'emploi (bloc B5)

Module : `src/features/connectors.js` (auto-chargé par `src/core/features.js`).
Tests : `tests/feat-connectors.test.js`. Contrat : `CONTRACT-FEATURES.md` bloc B5.

## Quoi

Des **templates natifs** de connecteurs (Gmail, Google Drive, Google Calendar, GitHub, Notion)
activables **en un clic** via l'API, au lieu de configurer chaque outil MCP à la main.

Une **instance** de connecteur = une entrée dans la collection existante `tools`
(`data/tools.json`, le même fichier que `src/features/tools.js`), marquée `source: "catalog"`.
Elle est donc exposée à vibe par le pont MCP (`src/mcp-tools-server.js`, qui relit tools.json à
chaque requête) sous le nom `vcwx_<name>`, comme n'importe quel outil custom.

## Les 5 connecteurs et les scopes demandés

Scopes **read-only par défaut** : le connecteur n'émet que des `GET`. C'est à l'administrateur
de créer le token côté provider avec le scope minimal ci-dessous.

| Connecteur | `catalogId` | Variable d'environnement | Scopes demandés (read-only) | Endpoint de test |
|---|---|---|---|---|
| Gmail | `gmail` | `CONNECTOR_GMAIL_TOKEN` | `https://www.googleapis.com/auth/gmail.readonly` | `GET https://gmail.googleapis.com/gmail/v1/users/me/profile` |
| Google Drive | `google_drive` | `CONNECTOR_GOOGLE_DRIVE_TOKEN` | `https://www.googleapis.com/auth/drive.readonly` | `GET https://www.googleapis.com/drive/v3/about?fields=user` |
| Google Calendar | `google_calendar` | `CONNECTOR_GOOGLE_CALENDAR_TOKEN` | `https://www.googleapis.com/auth/calendar.readonly` | `GET https://www.googleapis.com/calendar/v3/users/me/calendarList` |
| GitHub | `github` | `CONNECTOR_GITHUB_TOKEN` | PAT fine-grained **lecture seule** recommandé (Contents: Read, Metadata: Read) ; à défaut scopes classic `public_repo` + `read:user` | `GET https://api.github.com/user` |
| Notion | `notion` | `CONNECTOR_NOTION_TOKEN` | token d'intégration interne avec capacité **« Read content »** uniquement | `GET https://api.notion.com/v1/users/me` |

Docs providers : voir le champ `docsUrl` de chaque template (`GET /api/connectors/catalog`).

## Routes

Toutes derrière l'auth habituelle (cookie `vcw_session` ou `Authorization: Bearer
<VIBECODEWEB_TOKEN>`) + `X-Requested-With: vibecodeweb` sur les mutantes (kit `wrap` de
`src/features/mcp.js`). **Audit de chaque appel** (`connectors.catalog|list|create|toggle|test|delete`).

| Route | Corps | Réponse |
|---|---|---|
| `GET /api/connectors/catalog` | — | `200 { connectors: [ { id, label, description, envVar, scopes, docsUrl, credentialConfigured, instance: null \| {id, enabled}, tool, test } ] }` |
| `GET /api/connectors` | — | `200 { connectors: [instance publique] }` (entrées `source:"catalog"` uniquement) |
| `POST /api/connectors` | `{ "catalogId": "gmail" }` | `201 { connector }` ; `400` catalogId inconnu ; `409` déjà activé ou nom d'outil déjà pris |
| `POST /api/connectors/:id/toggle` | `{ "enabled": false }` | `200 { connector }` ; `404` si ce n'est pas une instance catalogue |
| `POST /api/connectors/:id/test` | — | `200 { ok, status?, reason? }` — `reason` ∈ `ok` \| `http_error` \| `credential_missing` \| `network_error` ; `429 rate_limited` au-delà de **10 tests / 60 s / IP** |
| `DELETE /api/connectors/:id` | — | `200 { ok: true }` ; `404` si inconnu |

`credentialConfigured` est un **booléen** (variable définie ou non) — jamais la valeur, jamais
sa longueur. Les vues publiques sont des **whitelists** de champs : aucun header HTTP, aucun
secret n'en fait partie.

## Mise en place (admin)

1. Créer le token côté provider avec le scope read-only du tableau ci-dessus.
2. Poser la variable d'environnement **dans l'environnement du service Skiron** (unit systemd
   `Environment=CONNECTOR_GMAIL_TOKEN=...`, ou fichier d'env hors git) — **jamais** dans
   `tools.json`, jamais dans le catalogue, jamais dans un commit. Redémarrer le service.
3. Activer : `POST /api/connectors { "catalogId": "gmail" }` puis vérifier :
   `POST /api/connectors/<id>/test` → `{ "ok": true, "status": 200 }`.

## Sécurité

- **Credentials référencés par NOM de variable d'environnement** (`credentialEnv`) : aucune
  valeur de secret n'est écrite dans `tools.json`, le catalogue, une réponse API ou un log.
  Seule la route `/test` lit la valeur, côté serveur, pour construire le header
  `Authorization: Bearer <valeur>` **au moment de l'appel**.
- **Le template fait foi, pas le fichier** : l'URL de test et le nom de variable d'environnement
  sont résolus depuis le **catalogue statique** (matché par `catalogId`), jamais depuis
  l'entrée `tools.json` — éditable à la main. Toute divergence (`credentialEnv` bricolé vers
  `VIBECODEWEB_TOKEN` par exemple, `catalogId` inconnu) → `400`, **aucun appel sortant**.
  But : une entrée trafiquée ne peut pas détourner `/test` vers une autre variable d'env ni
  vers une autre URL.
- **SSRF** : schéma `https` uniquement, IP littérale contrôlée (`isBlockedIp`) et résolution
  DNS via `safeLookup` (`src/core/netguard.js`) — même barrière que le pont MCP. `/test`
  n'émet que des `GET` (read-only par construction).
- **Rate-limit** : 10 appels `/test` / 60 s / IP (fenêtre glissante en mémoire) → `429`.
  C'est la seule route qui effectue un appel réseau sortant.
- **Corps des réponses provider jamais conservé** : comptage d'octets uniquement (il peut
  contenir des données utilisateur). Messages d'erreur tronqués, sans token.
- **Écritures `tools.json`** : atomiques (tmp + rename), mode `0600`, anti-symlink (`lstat` +
  `realpath` dans le `dataDir` résolu), `dataDir` créé en `0700` si absent. Lecture **fraîche
  à chaque opération** (aucun cache en mémoire dans ce module).
- **Révocation** : `DELETE /api/connectors/:id` (supprime l'entrée) ou `toggle enabled:false`.
  Côté provider : révoquer le token dans la console du provider et/ou retirer la variable
  d'environnement puis redémarrer. Les deux sont nécessaires pour une révocation complète.
- Les routes `/:id` ne mutent **jamais** un outil custom ordinaire (`source != "catalog"` → 404).

## Modèle de données (entrée tools.json)

```json
{
  "id": "<uuid>",
  "name": "gmail",
  "description": "…",
  "type": "http",
  "params": { "type": "object", "properties": {} },
  "http": { "method": "GET", "url": "https://gmail.googleapis.com/gmail/v1/users/me/messages", "headers": { "Accept": "application/json" } },
  "enabled": true,
  "source": "catalog",
  "catalogId": "gmail",
  "credentialEnv": "CONNECTOR_GMAIL_TOKEN",
  "scopes": ["https://www.googleapis.com/auth/gmail.readonly"],
  "createdAt": "…", "updatedAt": "…"
}
```

`headers` ne contient que des en-têtes littéraux **non secrets** (`Accept`, `User-Agent`,
`Notion-Version`…). `credentialEnv` est un **nom** de variable, jamais une valeur.

## Limites connues

1. **Cache de `tools.js`** : `src/features/tools.js` garde une copie en mémoire de tools.json
   chargée au boot. Une mutation via `/api/tools` (POST/PUT/DELETE/toggle/import) persiste sa
   copie et peut **écraser des entrées `source:"catalog"`** écrites par ce module (qui, lui,
   relit le fichier à chaque opération et n'écrase jamais les outils custom). Point d'extension
   pour tools.js : recharger avant chaque persistance, ou exposer un store partagé.
2. **Injection du credential à l'exécution (pont MCP, bloc B4)** : `src/mcp-tools-server.js`
   n'a pas de résolution de `credentialEnv` et interdit les `{{param}}` dans les headers (M13).
   Les entrées catalogue sont exposées (`vcwx_<name>`) mais l'appel sortant part **sans**
   `Authorization` tant que le pont n'injecte pas `Bearer <process.env[credentialEnv]>` pour
   les entrées `source:"catalog"`. En l'état, **seule la route `/test` est fonctionnelle de
   bout en bout** ; l'usage par le LLM nécessite ce point d'extension B4.
3. **`PUT /api/tools/:id`** (tools.js) reconstruit une entrée depuis ses champs connus et
   perde `source`/`catalogId`/`credentialEnv`/`scopes` : les instances catalogue se gèrent
   **uniquement via `/api/connectors`** (ne pas les éditer via `/api/tools`).
4. **Endpoints fixes, sans paramètres** (v1) : chaque connecteur expose un seul endpoint de
   lecture (liste messages / fichiers / événements / dépôts / utilisateurs). Pas de template
   `{{param}}` dans les URL (substitution brute non encodée côté pont).
5. **`/test` dépend du réseau sortant** du serveur (DNS + HTTPS vers le provider). Sans réseau,
   `reason: "network_error"`.
6. **Une instance par template** : `409` si le `catalogId` est déjà activé (réactiver après
   `DELETE`). Maximum 5 instances catalogue.

## Tests

`env -u LD_LIBRARY_PATH node --test tests/feat-connectors.test.js` — 18 tests :
- unitaires (11) : catalogue statique (formats, https, GET, scopes read-only, anti-shadow
  natif), rate limiter, projections publiques (whitelist, `credentialConfigured` depuis le
  template), store tools.json (round-trip 0600, préservation custom, anti-symlink, JSON
  invalide), refus SSRF de `httpsGetStatus` (http, IP internes littérales, non-GET), routes
  invoquées directement via `wrap` (401/403, 201/400/409, toggle/delete, `/test` avec sender
  HTTPS injecté : credential_missing / ok / http_error / network_error / mismatch / 429) ;
- intégration (7) : vrai serveur spawné (répertoires tmp, faux binaire vibe, tokens factices) —
  auth/CSRF, catalogue sans secret, activation → entrée `source:"catalog"` dans tools.json
  0600 avec outil custom pré-existant préservé, 409 doublon/conflit de nom, toggle persisté,
  delete, `/test` credential_missing + rate-limit 429 + invariant « aucun secret dans la
  réponse, tools.json ou audit.log » avec `CONNECTOR_GMAIL_TOKEN` factice.
