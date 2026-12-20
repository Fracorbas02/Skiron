# FEATURE — usage-live (bloc U1 de CONTRACT-USAGE.md)

Capture de l'**usage des runs** (tokens, coût USD, contexte) sur les **deux ponts** (ACP +
headless), persistance **par run** dans `data/state.db` (table `usage_runs`), et **live** vers
l'UI via un événement **SSE `usage`** sur le canal session existant.

- Branche : `feat/usage-u1` (un seul commit, auditable).
- Fichiers : `src/core/usage.js` (NOUVEAU, module quasi-pur), `src/core/vibe-acp.js` (hook
  `usage_update` + broadcast), `src/core/vibe.js` (hook chemin headless),
  `tests/feat-usage-live.test.js`, `docs/FEATURE-usage-live.md` (ce fichier).
- `db.js` / `store.js` / `sse.js` / `server.js` : **non modifiés**. `usage.js` crée sa table à
  la demande (`CREATE TABLE IF NOT EXISTS`) via le handle db existant (`store.db`, handle
  `openStateDb`) et réutilise `sse.broadcast` existant. Aucune route HTTP ajoutée en U1
  (U2/U3 liront la table ; helpers `getUsageRun` / `listUsageRuns` fournis).

## 1. Ce qui est capté

| Donnée | ACP (vibe-acp) | Headless (vibe -p) |
|---|---|---|
| Tokens du run | delta du cumul session (`usage_update._meta`) **ou** `usage` de la réponse `session/prompt` (Usage **par tour = par run**, priorité à la fin) | somme des entries NDJSON du run (`extractTokens`) ; repli sur `export.json.usage` si aucune entry ne portait d'usage |
| Coût USD du run | delta du cumul session (`usage_update.cost.amount`, devise USD uniquement) | `export.json.cost_usd` (ce run seul), stocké **tel quel** (jamais arrondi) |
| Contexte `used` / `size` | lu **tel quel** (état courant) depuis `usage_update.used` / `.size` | **indisponible** (absent du schéma export v1) → `NULL` |
| Métadonnées | `profile`/`agent`/`model` figés depuis la session **au démarrage**, `source` = `VCW_RUN_SOURCE` (`runContextEnv` : `web`, `gateway:<plateforme>[:<chatId>]`, `cron:<jobId>`, …) | idem |

**Données = métadonnées uniquement** : tokens, coût, contexte used/size, ids, timestamps.
Jamais de contenu de message, jamais de prompt, jamais de secret — dans la table, les
payloads SSE, les logs ou les warns.

## 2. Formes empiriques constatées (inspection du binaire vibe-acp installé)

Source : `vibe/acp/agent.py::_send_usage_update` + `acp/schema.py` (UsageUpdate, Usage, Cost) +
`vibe/app_server/run_export.py` (RunExport/RunUsage, schema_version 1) de mistral-vibe.

### ACP `session/update` → `update.sessionUpdate === "usage_update"`

Émis à `session/new`, `session/load` et après chaque tour terminé (`TurnCompleted`) :

```json
{
  "sessionUpdate": "usage_update",
  "used": 15000,                  // tokens actuellement dans le contexte (état courant)
  "size": 128000,                 // taille totale de la fenêtre de contexte
  "cost": { "amount": 0.05, "currency": "USD" },   // COÛT CUMULATIF session — omis (null) si 0
  "_meta": { "steps": 2, "promptTokens": 12000, "completionTokens": 3000,
             "cachedTokens": 2000, "totalTokens": 15000, "tokensPerSecond": 42.5, … }  // CUMUL session
}
```

Noms de champs **constatés** : `used`, `size`, `cost: {amount, currency}`,
`_meta.{promptTokens, completionTokens, cachedTokens, totalTokens, …}`.
Formes **legacy** également acceptées (celles que parse `checkBudgetUsage`, P5.5 — inchangé) :
`u.usage` objet ou `u` directement, champs `total_cost`/`cost`, `total_tokens`/`tokens`.

### ACP réponse `session/prompt` → `result.usage`

Usage **par tour** (donc par run — un prompt par run), delta exact calculé par vibe-acp vs le
début du prompt. Alias **camelCase sur le fil** (snake_case accepté aussi) :

```json
{ "totalTokens": 16500, "inputTokens": 13000, "outputTokens": 3500,
  "cachedReadTokens": 2500, "cachedWriteTokens": 100, "thoughtTokens": 7 }
```

### Headless `export.json` (`--output-dir/<runId>/export.json`, schema v1)

`usage` et `cost_usd` comptent **ce run seul** (un run qui resume ne compte pas les runs
précédents) :

```json
{
  "schema_version": 1, "outcome": "finished", "session_id": "…",
  "usage": { "input_tokens": 120, "output_tokens": 55, "cached_input_tokens": 30, "total_tokens": 205 },
  "cost_usd": 0.004237891234, "steps": 2, "started_at": "…", "ended_at": "…", "limits": {…}
}
```

**Limite** : le schéma v1 ne porte **aucun champ de contexte** (`used`/`size`) →
`context_used`/`context_size` restent `NULL` en headless (lus si des champs évidents
apparaissent un jour — forward-compat dans `normalizeHeadlessExport`).

## 3. Delta run (cumulatif → run)

`usage_update` ACP est **cumulatif par session vibe**. Le pont mémorise le cumul au
**démarrage du run** (1er `usage_update` non replayé = `base`) et calcule le **delta**
(`diffSnapshots`) : `max(0, courant − base)` par bucket ; `base` nulle ≡ 0 (vibe-acp n'émet
`cost` que si > 0 et `_meta` est toujours présent dans le schéma courant). Le contexte
`used`/`size` n'est **pas** deltayé : lu tel quel (état courant de la fenêtre).
En fin de run, les tokens de la **réponse prompt** (`Usage` par tour) priment sur le delta
calculé (plus exact) ; le coût reste le delta du cumul.
Headless : pas de delta nécessaire — `export.json` est déjà par run ; les tokens live sont le
cumul des entries du run.

## 4. Table `usage_runs` (state.db)

Créée **à la demande** (`ensureUsageTable`, une fois par handle db et par processus) via le
handle existant — **aucune migration versionnée ajoutée** (db.js non modifié). Colonnes
imposées par le contrat :

| Colonne | Type | Note |
|---|---|---|
| `run_id` | TEXT PRIMARY KEY | runId Skiron (uuid) |
| `session_id` | TEXT | id session Skiron |
| `profile`, `agent`, `model` | TEXT | figés au démarrage du run (NULL si absents) |
| `source` | TEXT | `VCW_RUN_SOURCE` (`web`, `gateway:telegram[:chat]`, `cron:<job>`, …) |
| `started_at`, `finished_at` | TEXT | ISO-8601 UTC (`toISOString`) ; `finished_at` NULL pendant le run |
| `status` | TEXT | `running` \| `done` \| `error` \| `stopped` |
| `tokens_input`, `tokens_output`, `tokens_cache_read`, `tokens_cache_write`, `tokens_reasoning` | INTEGER | delta du run ; NULL = inconnu |
| `cost_usd` | REAL | USD, **tel quel** (jamais arrondi) ; NULL = inconnu |
| `context_used`, `context_size` | INTEGER | état courant (ACP) ; NULL en headless |

Index : `usage_runs_session(session_id)`, `usage_runs_started(started_at)`.
Écritures : `upsertUsageRun` (INSERT … ON CONFLICT(run_id) DO UPDATE), **SQL paramétré
uniquement** (test d'injection en place). Lectures : `getUsageRun(db, runId)`,
`listUsageRuns(db, {sessionId, limit})` (limit 1..500, défaut 50, plus récentes d'abord).

**Rétention** : `purgeUsageRuns(db, {days})` supprime les runs dont `started_at` dépasse
`USAGE_RETENTION_DAYS = 400` jours (comparaison lexicographique ISO UTC ; `started_at` NULL
jamais purgé). Exécutée **best-effort à la 1re assurance du handle db** par processus.
**400 jours = proposition du contrat, À CONFIRMER par fracorbas** (constante
exportée `USAGE_RETENTION_DAYS`, changement = 1 ligne).

## 5. Événement SSE `usage`

Broadcasté sur le canal session existant (`sse.broadcast(sessionId, 'usage', payload)`) —
même mécanisme que `entry`/`status`/`subagents`. Payload **imposé** :

```json
{
  "sessionId": "…", "runId": "…",
  "context": { "used": 16000, "size": 128000 },
  "run": { "tokens": { "input": 13000, "output": 3500, "cacheRead": 2500,
                        "cacheWrite": null, "reasoning": null, "total": 16500 },
           "costUsd": 0.07 },
  "ts": 1700000000000
}
```

**Nombres et ids uniquement** (`null` = inconnu) — jamais de contenu. Émis : à chaque
`usage_update` ACP (live), à chaque entry headless portant de l'usage (live), et une **dernière
fois dans `finish()` AVANT le broadcast `status`** (valeurs finales). Côté ACP le 1er event
(baseline) porte le contexte courant avec un delta nul.

## 6. Sécurité

- **Best-effort** : toute erreur d'écriture usage est attrapée (`usageSafe`) → `logger.warn`
  sans contenu (message d'erreur tronqué à 200 car.) + **le run continue** (testé : store.db
  empoisonné → run `done`, aucune table créée).
- **SQL paramétré uniquement** (jamais de concaténation de valeurs) ; injection testée.
- Payloads SSE : ids validés `^[A-Za-z0-9_-]{1,64}$` (`buildUsagePayload` retourne null sinon
  → broadcast skippé), valeurs numériques finies ≥ 0 sinon null.
- `sanitizeUsageRunRow` : runId RE_ID obligatoire (ligne refusée sinon), meta nettoyée
  (caractères de contrôle retirés, tronquée 160), tokens tronqués ≥ 0, coût fini ≥ 0 **tel
  quel**, status whitelisté, timestamps ISO valides.
- Devise : seul `USD` (ou absent/`$`) est accepté pour `cost.amount` — jamais de conversion
  silencieuse (EUR → null).
- Headless : `export.json` lu depuis `path.join(config.runsDir, runId, 'export.json')` avec
  `runId` validé RE_ID (uuid serveur, jamais un chemin fourni par le fils) ; lecture en
  try/catch (absent/illisible → null).
- `checkBudgetUsage` (P5.5) **inchangé** — le hook U1 est appelé **après** lui dans le
  `case 'usage_update'` ; `tests/fix-p5c-budget.test.js` reste vert.
- Dépendance lecture seule : `extractTokens` de `src/core/analytics.js` (owner U2 plus tard) —
  importé par `usage.js` pour les tokens des entries headless (comportement pinné par
  `tests/v9.analytics.test.js`).

## 7. Limites connues

1. **Headless : contexte `used`/`size` indisponible** (absent du schéma `export.json` v1) →
   colonnes NULL + payload `context: {used: null, size: null}`. Le coût headless n'arrive
   qu'en **fin de run** (export.json) — pas de coût live.
2. **ACP session resumée** : si le `usage_update` de `session/load` arrive pendant le replay
   (flag `replaying`), il est ignoré et la baseline est prise au 1er `usage_update` suivant →
   le delta coût/tokens peut sous-compter le 1er tour (les tokens finaux viennent de toute
   façon de la réponse prompt, exacts).
3. **Coût ACP** : delta du cumul session ; si le binaire n'émet jamais `cost` (ou en devise
   non USD), `cost_usd` reste NULL.
4. **Rétention 400 jours** : proposition du contrat, **à confirmer par fracorbas**.
5. **Pas de route HTTP en U1** (hors périmètre : server.js/features non modifiables) — U2
   exposera la lecture via `getUsageRun`/`listUsageRuns`.
6. Tokens headless = somme des entries ; si les entries ne portent pas d'usage, repli sur
   `export.json.usage` (par run). Un double compte est impossible par construction (repli
   seulement si `sawTokens` faux).

## 8. Tests

`tests/feat-usage-live.test.js` (17 tests, `node --test`) :

- **Unitaires purs** : normalisation des deux ponts (schéma courant + legacy + rejets),
  delta cumulatif→run (base null ≡ 0, clamp ≥ 0), payload SSE imposé (clés exactes, nombres/
  ids uniquement), assainissement de ligne, schéma table (colonnes imposées via
  `PRAGMA table_info`), CRUD paramétré + upsert, purge 400 j, injection SQL refusée.
- **Intégration ACP** : vrai `createAcpBridge` + faux vibe-acp (JSON-RPC stdio émettant des
  `usage_update` au schéma courant + `usage` dans la réponse prompt) + vrai store state.db +
  **vrai hub SSE** (`createSseHub`) derrière un vrai serveur http + **client SSE de test**
  (`text/event-stream`) → table remplie (colonnes imposées, delta, coût tel quel) + events
  `usage` reçus (payload nombres/ids, dernier avant `status`) ; source `VCW_RUN_SOURCE`
  (web + gateway) ; run resumée (session/load).
- **Intégration headless** : vrai `createVibeBridge` (mode headless) + faux vibe NDJSON
  (entries usage snake_case/camelCase + export.json) → tokens des entries, coût tel quel,
  contexte NULL ; variante sans export.json (coût NULL, run done).
- **Best-effort** : store.db empoisonné → run ACP **et** headless continient (`done`), warn
  sans contenu, aucune table créée.

Commandes :

```bash
env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-usage-live.test.js
env -u LD_LIBRARY_PATH npm test   # suite complète, séquentielle, machine calme
```

Rétrocompat vérifiée : `tests/v9.analytics.test.js`, `tests/fix-p5c-budget.test.js`,
`tests/fix-p5d-acp.test.js` verts ; suite complète : voir message de commit.
