# FEATURE — usage-api (bloc U2 de CONTRACT-USAGE.md)

API d'**agrégation de l'usage** persisté par U1 (table `usage_runs` de `data/state.db`) : ventilations
par profil / agent / modèle, série historique par jour UTC, totaux de fenêtre, et historique des runs
d'une session. **Additif uniquement** — les routes analytics existantes (`/api/analytics/summary`,
`/api/analytics/sessions/:id`, `/api/logs`) sont inchangées.

- Branche : `feat/usage-u2` (un seul commit, auditable). U1 mergé dans main (`3d28492`) ;
  U3 (UI) sera lancé après merge de U2 — non anticipé ici.
- Fichiers : `src/core/analytics.js` (extension — helpers PURS d'agrégation), 
  `src/features/analytics.js` (extension — 2 routes + validateurs + préfiltre SQL),
  `tests/feat-usage-api.test.js` (NOUVEAU), `docs/FEATURE-usage-api.md` (ce fichier).
- `src/core/usage.js` (U1) : **importé en lecture seule** (`usageDbOf`, `ensureUsageTable`,
  `listUsageRuns`) — non modifié. `db.js` / `store.js` / `sse.js` / `server.js` / `public/*` :
  **non modifiés**.
- Rétrocompat pinnée : `extractTokens` et les exports existants de `core/analytics.js` sont
  intacts (U1 en dépend) ; `tests/v9.analytics.test.js` + `tests/feat-usage-live.test.js` verts.

## 1. Routes ajoutées

Toutes deux en GET, **auth requise** (cookie `vcw_session` ou Bearer, via `wrap` du kit `mcp.js`),
**non auditées** (§5.10, comme l'existant analytics — `wrap` audite seulement les échecs d'auth).
Réponses = **ids + nombres + métadonnées de run uniquement** — jamais de contenu de message, de
prompt ou de secret.

### `GET /api/analytics/usage?days=7&group=profile|agent|model`

Agrège `usage_runs` sur la fenêtre UTC des `days` derniers jours (aujourd'hui inclus) :

- `days` : entier **1..90** (réutilise `MAX_DAYS` + `parseIntParam`), défaut **7** ; hors bornes ou
  non entier → **400**.
- `group` : `profile` | `agent` | `model`, défaut **profile** ; autre valeur → **400**.
  `key` = la valeur de la colonne correspondante de `usage_runs` ; **NULL (ou vide) → clé
  `inconnus`** (constante exportée `USAGE_UNKNOWN_KEY`).
- `days[]` : série par jour UTC (imputation au jour de `started_at` via `dayKey` existant) —
  **tous** les jours de la fenêtre, zéros inclus, du plus ancien au plus récent.
- `groups[]` : ventilation sur toute la fenêtre, **triée par clé croissante**.
- `totals` : global fenêtre. `sessions` = `session_id` **distincts non nuls**.
- Tokens agrégés : 6 clés `{input, output, cacheRead, cacheWrite, reasoning, total}` toujours
  numériques (NULL → 0 ; `total` = somme des 5 buckets — la table n'a pas de colonne total).
- `costUsd` : **sommé tel quel, jamais arrondi** (l'UI arrondira à l'affichage — owner U3).

Exemple de réponse réelle (fixtures des tests d'intégration) :

```json
{
  "days": [
    { "date": "2026-12-18", "runs": 1,
      "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "total": 0 },
      "costUsd": 0 },
    { "date": "2026-12-20", "runs": 1,
      "tokens": { "input": 100, "output": 50, "cacheRead": 10, "cacheWrite": 5, "reasoning": 2, "total": 167 },
      "costUsd": 0.1 }
  ],
  "groups": [
    { "key": "inconnus", "runs": 1, "sessions": 1,
      "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "total": 0 },
      "costUsd": 0 },
    { "key": "prof-a", "runs": 2, "sessions": 1,
      "tokens": { "input": 300, "output": 50, "cacheRead": 10, "cacheWrite": 5, "reasoning": 2, "total": 367 },
      "costUsd": 0.30000000000000004 }
  ],
  "totals": { "runs": 3, "sessions": 1,
    "tokens": { "input": 300, "output": 50, "cacheRead": 10, "cacheWrite": 5, "reasoning": 2, "total": 367 },
    "costUsd": 0.30000000000000004 }
}
```

### `GET /api/analytics/usage/runs?session=<id>&limit=50`

Historique des runs d'une session, lus depuis `usage_runs` via le helper U1 `listUsageRuns`
(SQL paramétré, **plus récents d'abord** — `rowid DESC`) :

- `session` : **obligatoire**, validé `RE_ID` (`^[A-Za-z0-9_-]{1,64}$`) → **400** si absent/invalide ;
  **session inconnue → 404** (existence lue via `store.listSessions()` — métadonnées SANS
  transcripts, jamais `getSession` qui chargerait tout le transcript en mode db).
- `limit` : entier **1..100**, défaut **50** (même `parseIntParam`) ; invalide → **400**.
- Une session connue **sans runs** → `200 { session, runs: [] }`.
- Contraire à la route d'agrégation : **pas de filtre de fenêtre** — tous les runs de la session
  (y compris `started_at` NULL) sont retournés, dans la limite de `limit`.
- Tokens **par run** : buckets `number|null` **tels que stockés** (null = inconnu) ; `total` =
  somme des buckets connus, **null si les 5 sont inconnus** (« inconnu » ≠ « zéro »).

Exemple de réponse réelle :

```json
{
  "session": "ab12cd34-…",
  "runs": [
    { "run_id": "run-u2-a", "started_at": "2026-12-20T13:00:00.000Z",
      "finished_at": "2026-12-20T13:05:00.000Z", "status": "done",
      "profile": "prof-a", "agent": "agent-a", "model": "model-a", "source": "web",
      "tokens": { "input": 100, "output": 50, "cacheRead": 10, "cacheWrite": 5, "reasoning": 2, "total": 167 },
      "costUsd": 0.1, "context": { "used": 1000, "size": 128000 } },
    { "run_id": "run-u2-c", "started_at": "2026-12-18T13:00:00.000Z",
      "finished_at": "2026-12-18T13:01:00.000Z", "status": "error",
      "profile": null, "agent": null, "model": "model-b", "source": "cron:job-1",
      "tokens": { "input": null, "output": null, "cacheRead": null, "cacheWrite": null, "reasoning": null, "total": null },
      "costUsd": null, "context": { "used": null, "size": null } }
  ]
}
```

## 2. Architecture (helpers et flux de données)

```
GET /api/analytics/usage        feature: parseUsageQuery (400) → usageDbOf(store)
                                → ensureUsageTable (idempotent) → listUsageRowsForWindow (SQL
                                paramétré, préfiltre conservateur) → summarizeUsageRuns (pur)
GET /api/analytics/usage/runs   feature: parseUsageRunsQuery (400) → listSessions (404 si inconnu)
                                → listUsageRuns (helper U1) → usageRunRowToApi (pur)
```

- **`src/core/analytics.js`** (pur, sans I/O) — nouveaux exports :
  `USAGE_TOKEN_KEYS` (6 clés), `USAGE_GROUPS`, `USAGE_UNKNOWN_KEY` (`'inconnus'`),
  `emptyUsageTokens()`, `usageRunTokens(row)`, `usageWindow(days, now)`,
  `summarizeUsageRuns(rows, {days, group, now})`, `usageRunRowToApi(row)`.
  Les lignes sont lues en camelCase (alias SQL fixes / helpers U1) **ou** snake_case.
- **`src/features/analytics.js`** — nouveaux exports (pour tests unitaires) :
  `parseIntParam` (désormais exporté), `parseUsageQuery`, `parseUsageRunsQuery`,
  `listUsageRowsForWindow(db, days, now)`.
- **Préfiltre SQL conservateur** : `WHERE started_at IS NOT NULL AND (date(started_at) IS NULL
  OR date(started_at) >= date(?))` — la borne est un **paramètre** ; ne retire que les lignes
  dont le jour UTC (converti par SQLite) précède la fenêtre ; les formats non parsables par
  SQLite (`date()` NULL) sont **conservés** pour que le filtre exact `dayKey` (JS) décide →
  aucune ligne de la fenêtre n'est perdue. Le filtre JS dans `summarizeUsageRuns` est
  **autoritaire** (hors fenêtre / date invalide / NULL / futur → ignoré).
- **SQL paramétré uniquement** : aucune valeur utilisateur dans le SQL ; la colonne de
  ventilation n'est **jamais interpolée** (le `group` validé est lu côté JS sur la ligne) ;
  `session`/`limit` passent par les helpers U1 paramétrés.
- **Aucune lecture de transcript** sur ces routes (les agrégats viennent de `usage_runs`) —
  les plafonds P2.res (5 000 / 50 000 entries) sont inchangés et inchangés par U2.
- Mode **JSON pur legacy** (pas de `store.db`) : `/api/analytics/usage` → 200 forme vide ;
  `/api/analytics/usage/runs` → 200 `runs: []` (la session existe dans le store JSON).

## 3. Sécurité

- Auth **avant** toute lecture (core S5 + `wrap`) ; 401 audité par `wrap` ; GET non auditées (§5.10).
- Validation stricte des paramètres (`parseIntParam` entier strict borné, whitelist `group`,
  `RE_ID` sur `session`) → 400 systématiques, testés.
- Réponses : clés exactes pinnées par les tests (aucune clé superflue ne peut fuiter) ;
  ids + nombres + meta de run uniquement ; token jamais présent dans les réponses (testé).
- `ensureUsageTable` idempotent (`CREATE TABLE IF NOT EXISTS` via le handle existant, comme U1) :
  base fraîche → agrégats vides, pas d'erreur SQL. Erreur SQL réelle → 500 via `wrap`.
- **Scoping par profil** : Skiron est mono-utilisateur à la couche HTTP (un seul token admin) ;
  comme les routes analytics existantes, U2 n'introduit **aucun** filtrage par profil ni fuite
  cross-profils nouvelle — les ventilations *lisent* la colonne `profile` de `usage_runs`
  (donnée de regroupement, déjà exposée par le payload SSE `usage` d'U1).
- Coût USD restitué **tel quel** (somme flottante brute, ex. `0.30000000000000004`) — jamais
  arrondi côté API (contrat §1.7 ; arrondi = owner U3 à l'affichage).

## 4. Limites connues

1. **`total` n'existe pas en colonne** : il est calculé (somme des 5 buckets). Par run : null si
   les 5 buckets sont NULL ; agrégé : toujours un nombre (NULL → 0).
2. **Formats de `started_at` exotiques** : les writers U1 stockent `toISOString()` (absolu).
   Pour une ligne insérée à la main avec un format **sans fuseau** (ex. `12/20/2026`), le filtre
   exact `dayKey` suit la sémantique `Date.parse` (heure **locale**) — l'imputation au jour peut
   donc dépendre du fuseau de la machine pour ces seules lignes-là. Le préfiltre SQL reste
   conservateur dans tous les cas.
3. **Runs futurs** (horloge déréglée, `started_at` > aujourd'hui UTC) : exclus des agrégats
   fenêtrés (mais présents dans `/usage/runs`).
4. **`sessions`** = `session_id` distincts **non nuls** ; un run sans session ne compte pas.
5. **Ordre de `/usage/runs`** = `rowid DESC` (ordre d'insertion, helper U1) — pas un tri sur
   `started_at`.
6. **`group`** : tri des `groups[]` par clé croissante (code units) — déterministe, documenté ;
   l'UI (U3) pourra re-trier à l'affichage.
7. **Rétention 400 jours** (U1, à confirmer par fracorbas) borne la profondeur d'historique.

## 5. Tests

`tests/feat-usage-api.test.js` (12 tests, `node --test`) :

- **Unitaires purs** : `usageWindow` (clamp 1..90, défaut 7, clés UTC, changement de mois) ;
  `usageRunTokens` (null = inconnu, total) ; `usageRunRowToApi` (forme imposée exacte, NULL
  préservés) ; `summarizeUsageRuns` (série par jour zéros pré-remplis, ventilations
  profile/agent/model, clé NULL/vide → `inconnus`, sessions distincts, coût sommé tel quel
  `0.1+0.2 = 0.30000000000000004`, hors fenêtre / date invalide / NULL / futur ignorés, cas
  limites days/group, invariants somme(jours) = somme(groupes) = totaux) ;
  `parseIntParam` / `parseUsageQuery` / `parseUsageRunsQuery` (tous les cas limites 400) ;
  `listUsageRowsForWindow` sur **base réelle temporaire** (préfiltre conservateur, alias
  camelCase, robustesse au fuseau pour formats sans fuseau).
- **Intégration HTTP** : vrai serveur spawné (port aléatoire 17000–17499 avec retry, style
  `fix-audit.test.js`), sessions créées via `POST /api/sessions/import`, fixtures `usage_runs`
  insérées via les **helpers U1** (`ensureUsageTable`/`upsertUsageRun`) sur le `state.db` du
  serveur (WAL multi-process) → 200 avec formes imposées et valeurs exactes, 400 paramètres
  invalides, 404 session inconnue, 401 sans auth, session sans runs → `runs: []`, token absent
  des réponses, rétrocompat `/api/analytics/summary` + `/api/analytics/sessions/:id` + `/api/logs`.

Commandes :

```bash
env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-usage-api.test.js
env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/v9.analytics.test.js tests/feat-usage-live.test.js
env -u LD_LIBRARY_PATH npm test   # suite complète, séquentielle, machine calme
```

Résultats : voir message de commit (12/12 sur le fichier U2 ; suites U1 et analytics vertes ;
suite complète = baseline main + 12 nouveaux tests, aucun nouvel échec).

## 6. Besoins hors périmètre signalés (aucun forcé)

- **Aucun** : les helpers U1 `listUsageRuns` / `ensureUsageTable` / `usageDbOf` couvrent
  exactement le besoin des deux routes ; aucun besoin de modifier `usage.js`, `db.js`,
  `store.js`, `sse.js`, `server.js` ou `public/*`.
- Note pour U3 (UI) : arrondir `costUsd` à l'affichage uniquement ; la clé `inconnus` est à
  afficher telle quelle (ou traduite côté UI).
