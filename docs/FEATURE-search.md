# FEATURE-search — Recherche unifiée BM25 + cross-source (bloc B6)

Recherche plein texte unifiée **sessions + notes + mémoire** avec ranking **BM25** et
**expansion de requête FR** (synonymes courants), exposée par une nouvelle route
`GET /api/search`. Bloc B6 de `CONTRACT-FEATURES.md`.

- Core : `src/core/search.js` (section « B6 » ajoutée en fin de fichier — les fonctions
  historiques `searchSessions`, `ftsPhrase`, `likeEscape`, `snippetAround`, `snippetForQuery`,
  constantes `SEARCH_*`/`FTS_MIN_Q` sont **inchangées**).
- Feature : `src/features/search.js` (nouveau, auto-chargé par `src/core/features.js`).
- Tests : `tests/feat-search.test.js`. Doc : ce fichier.

## Route

```
GET /api/search?q=&sources=sessions,notes,memory&profile=&limit=&expand=1
```

Auth requise (cookie `vcw_session` ou `Authorization: Bearer <VIBECODEWEB_TOKEN>`), via le kit
`wrap` de `src/features/mcp.js` (auth + audit automatiques). Route en GET : lecture seule.

| Paramètre | Requis | Règles |
|---|---|---|
| `q` | oui | ≥ 2 car. (`SEARCH_MIN_Q`), ≤ 200 car. (`CROSS_QUERY_MAX`), espaces collapsés ; sinon `400 bad_request` |
| `sources` | non | liste blanche `sessions`, `notes`, `memory` séparés par des virgules ; défaut : les trois ; source inconnue → `400` |
| `profile` | pour `notes`/`memory` | `^[A-Za-z0-9_-]{1,64}$` (`RE_ID`) ; **requis** si `sources` contient `notes` ou `memory` (sinon `400`) ; filtre optionnel pour `sessions` |
| `limit` | non | entier ≥ 1, défaut 20, **plafonné à 50** (`CROSS_SEARCH_LIMIT_MAX`) ; `limit` invalide → `400` |
| `expand` | non | `expand=1` (ou `true`) → expansion FR (synonymes) |

Réponse `200` :

```json
{
  "q": "memoire",
  "sources": ["sessions", "notes", "memory"],
  "profile": "neo",
  "expand": false,
  "modes": { "sessions": "phrase", "notes": "all-words", "memory": "bm25" },
  "counts": { "sessions": 12, "notes": 1, "memory": 2 },
  "hits": [
    { "source": "sessions", "id": "s1#1", "score": 1, "snippet": "…", "sessionId": "s1", "seq": 1, "title": "…", "profile": "neo", "kind": "vibe", "ts": 1800000000010 },
    { "source": "notes", "id": "<uuid>", "score": 0.83, "snippet": "…", "title": "…", "tags": ["dev"], "profile": "neo", "ts": 1800000000000 },
    { "source": "memory", "id": "neo/memory#0", "score": 0.61, "snippet": "…", "profile": "neo", "kind": "memory", "head": "prefs", "ts": null }
  ]
}
```

- `hits[].score` : score **normalisé par source** (`score brut / max de la source`, meilleur hit
  de chaque source = 1.0), arrondi à 6 décimales ; tri global score décroissant, puis ordre
  des sources (`sessions` < `notes` < `memory`), puis `ts` décroissant, puis `id`.
- `modes[source]` : passe qui a produit les hits — `phrase` | `all-words` | `any-word` |
  `expanded` | `like` (sessions/notes) ; `bm25` | `bm25-expanded` | `like` (memory) ;
  `skipped` (source non exécutée : db absente ou profil manquant) ; `none` (rien trouvé).
- `counts` : contribution de chaque source dans la liste finale.
- Erreurs : `{ "error": "<code>", "message": "…" }` — `400 bad_request`, `401 unauthorized`,
  `503 not_available` (state.db absente pour les sources sessions/notes).

## Fonctionnement

### Sources

- **sessions** — FTS5 `entries_fts` (trigram `remove_diacritics`) sur `state.db`, jointure
  `entries` + `sessions`. Mêmes passes que la route historique `/api/sessions/search` :
  phrase exacte → tous les mots (ET) → au moins un mot (OU, seulement si rien trouvé) ;
  repli `LIKE %q%` échappé sous 3 car. (`FTS_MIN_Q`). Score brut = `-bm25(entries_fts)`.
  Filtre `profile` optionnel (`WHERE s.profile = ?`).
- **notes** — FTS5 `notes_fts` (`bm25(notes_fts, 5.0, 1.0, 3.0)`, mêmes poids que
  `searchNotes` de `src/core/notes.js`), **toujours** `WHERE n.profile = ?`.
- **memory** — documents disque du profil (`MEMORY.md`, `USER.md`, `SOUL.md` sous
  `<homeDir>/profiles/<name>/`), lus via `core/memory.js` (`readDoc` : `RE_ID` + realpath +
  préfixe, anti-symlink), découpés en entrées « § » (`parseEntries`). Pas d'index FTS pour ces
  fichiers : ranking **BM25 Okapi calculé en JS** (`scoreMemoryDocs`/`bm25Score` dans
  `core/search.js`), avec sémantique de correspondance proche du trigram (un terme ≥ 3 car.
  matche les tokens qui le contiennent : « erreur » trouve « erreurs » ; un terme court matche
  en sous-chaîne) et bonus ×1.5 si le document contient la requête entière.

### Expansion FR (`expand=1`)

`expandQueryFr(q)` (core/search.js) : les mots de la requête (pliés : minuscules sans accents,
découpés sur la ponctuation) sont élargis via une table de ~20 groupes de synonymes courants
domaine dev/admin (ex. `bug` → `erreur`, `defaut`, `anomalie`, `plantage`… ; `memoire` →
`souvenir`, `rappel`…). Les synonymes rejoignent **uniquement la passe « au moins un mot »**,
et seulement si les passes précédentes (phrase, tous les mots) n'ont rien trouvé — même
politique que la passe `any-word` historique. Mode reporté : `expanded` / `bm25-expanded`.
Plafond de 16 termes (originaux d'abord). Chaque terme passe par `ftsPhrase`.

### Scoping par profil (fail-closed, double couche)

1. **Route** : `profile` requis pour `notes`/`memory` (400 sinon) ; validé `RE_ID`.
2. **Core** (`searchAll`) : sources `notes`/`memory` ignorées sans `profile`
   (`modes[source] = "skipped"`), et `memoryDocs` **re-filtrés** sur le profil demandé — même
   si l'appelant fournit des documents d'un autre profil, ils sont écartés.
3. Profil inconnu → résultats vides `200` (jamais de 404 : pas d'oracle d'énumération des
   profils). Sessions sans `profile` : recherche admin sur toutes les sessions (comme la route
   historique `/api/sessions/search`).

### Lecture seule

La feature ouvre une **connexion dédiée read-only** sur `state.db`
(`new DatabaseSync(path, { readOnly: true })` + `PRAGMA query_only=ON` + `busy_timeout`, cache
par chemin, repli sur le handle partagé `ctx.store.db` si l'ouverture échoue). Toutes les
requêtes SQL de la section B6 de `core/search.js` sont des `SELECT`. Preuve par test :
toute tentative d'`INSERT` via cette connexion lève `attempt to write a readonly database`.

## Sécurité

- **Aucun opérateur MATCH exposé** : chaque terme/phrase passe par `ftsPhrase` (guillemets
  doublés), les replis `LIKE` par `likeEscape` (`\`, `%`, `_` échappés, `ESCAPE '\'`). Rafale
  de requêtes hostiles testée (`"`, `*`, `NEAR(`, `col:x`, `"*" OR "1"="1`…) : aucune erreur
  SQL, recherche littérale.
- **Pas de fuite cross-profils** : voir scoping ci-dessus ; testé de bout en bout (mot propre à
  un profil invisible pour l'autre, sur les 3 sources).
- **Audit sans contenu** : `auditCall(ctx, ip, 'search', 'len:<N> sources:<...> profile:<...>',
  'hits:<N>')` — jamais la requête elle-même (testé sur `audit.log`).
- **Auth avant lecture** : `wrap` (kit `mcp.js`) ; route GET non mutante (pas de CSRF).
- **Mémoire** : lecture via `core/memory.js` uniquement (realpath + préfixe sous
  `<homeDir>/profiles`, refus des symlinks sortants, `RE_ID` sur le nom) ; plafond défensif de
  2000 entrées indexées par profil (`MEMORY_DOCS_MAX`).
- **Aucun secret** : aucun log de contenu ; longueurs uniquement.
- Zéro dépendance npm, stdlib uniquement, ES modules.

## Limites connues

- **Scores cross-sources approximatifs** : la normalisation `score/max` par source rend les
  scores comparables pour le tri fusionné, mais un « meilleur hit » de notes (1.0) peut passer
  devant un bon hit sessions (0.9) — heuristique assumée, documentée.
- **Source memory hors FTS** : BM25 JS sur fichiers disque (pas d'index persistant) ; la
  correspondance y est par tokens contenant le terme (proche trigram) mais pas identique ;
  coût proportionnel au nombre d'entrées du profil (plafonné à 2000).
- **Expansion FR limitée** : table de synonymes en dur (~20 groupes, domaine dev/admin), pas de
  stemming ni de gestion du pluriel explicite (le trigram/token-contenant couvre une partie) ;
  l'expansion ne s'active que si les passes originales ne trouvent rien.
- **`limit` par source** : chaque source fournit jusqu'à `limit` candidats avant fusion — une
  source très prolifique peut noyer ses propres hits moins bien classés (top-K classique).
- **Requêtes < 3 car.** : repli `LIKE`/sous-chaîne sans ranking BM25 (scores à 1).
- La route ne change **pas** `SEARCH_LIMIT_MAX` (100) ni aucune constante utilisée par les
  routes historiques `/api/sessions/search` et MCP `vcw_sessions_search`.

## Tests

```
env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-search.test.js
```

23 tests : fonctions pures (crossWords, expandQueryFr, bm25Score, scoreMemoryDocs), `searchAll`
sur base temporaire (agrégation, scoping, limit, expansion, LIKE, injections), handler en appel
direct (400/401/503, clamp 50, audit, read-only prouvé, docs mémoire), intégration avec le vrai
serveur spawné (base pré-seedée + profils disque : agrégation 3 sources, cross-profils,
expansion, plafond 50, audit.log sans requête).
