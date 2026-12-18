# FEATURE-migrate — Migration depuis une installation Hermes (bloc B7)

Import propre d'une installation **Hermes** (sessions, `MEMORY.md`/`USER.md`/`SOUL.md`, skills)
vers des **profils Skiron**, via deux routes HTTP authentifiées. Module :
`src/features/migrate.js` (auto-chargé par `src/core/features.js`, ordre alphabétique).
Tests : `tests/feat-migrate.test.js`. Zéro dépendance npm, stdlib uniquement, ES modules.

## Routes

| Route | Corps | Réponse |
|---|---|---|
| `POST /api/migrate/hermes/preview` | `{path}` **ou** `{files:[…]}`, `{profile?}` | `200` rapport de simulation — **aucune écriture** |
| `POST /api/migrate/hermes/run` | idem + `{profile}` requis si des éléments racine sont importables | `200` rapport d'import exécuté |

Les deux routes passent par le kit `src/features/mcp.js` (`wrap`) : auth (cookie `vcw_session`
ou Bearer) **avant lecture du corps**, `X-Requested-With: vibecodeweb` exigé, audit automatique,
plafond de corps **64 MiB** (`413 too_large` au-delà). Erreurs au format
`{error, message}` (`400 bad_request`, `401`, `403`, `413`).

### Source « path » (chemin serveur)

```json
{ "path": "/home/user/.hermes", "profile": "monprofil" }
```

- Répertoire existant dont le **realpath est strictement contenu** dans une racine autorisée
  (`VIBECODEWEB_ALLOWED_DIRS` + home Skiron) — même contrôle que les workdirs
  (`checkWorkdir`, `src/core/paths.js`). Hors racines, traversal, fichier simple, inexistant → `400`.
- Seuls les fichiers dont le chemin relatif correspond à un **motif reconnu** sont **lus**
  (un `.env` n'est jamais ouvert). **Symlinks jamais suivis** (`lstat`), comptés dans le rapport.
- Plafonds de lecture : profondeur 4, 400 fichiers, 8 MiB/fichier, 64 MiB au total
  (au-delà : entrée « source tronquée » dans le rapport).

### Source « upload » (bundle JSON ≤ 64 MiB)

```json
{
  "profile": "monprofil",
  "files": [
    { "path": "SOUL.md", "content": "Tu es…\n" },
    { "path": "memory/MEMORY.md", "content": "§ …\n" },
    { "path": "skills/mon-skill/SKILL.md", "content": "---\nname: mon-skill\n---\n\n# …\n" },
    { "path": "sessions/s1.json", "content": "{\"title\":\"…\",\"entries\":[…]}" }
  ]
}
```

- Chemins **relatifs POSIX stricts** : segments `^[A-Za-z0-9._-]{1,80}$`, pas de `..`, pas
  d'absolu, pas de backslash, pas de caractères de contrôle/invisibles ; ≤ 400 fichiers,
  ≤ 8 MiB/fichier, ≤ 64 MiB au total, doublons refusés. Toute entrée invalide → `400`
  (fail-closed sur le bundle entier). `path` et `files` sont mutuellement exclusifs.
- Format de session accepté : `{ "entries": [ {…}, … ] }` (ou `{ "session": {…} }`,
  `title` optionnel) en `.json`, ou **NDJSON** (une entry JSON par ligne) en `.jsonl`.
  Plafonds identiques à `POST /api/sessions/import` : ≤ 5000 entries, ≤ 2 Mo sérialisées,
  fichier ≤ 4 MiB, chaque entry = objet JSON.

## Motifs reconnus (chemins relatifs, racine = dossier source)

| Motif | Kind | Profil cible |
|---|---|---|
| `SOUL.md`, `MEMORY.md`, `USER.md`, `memory/MEMORY.md`, `memory/USER.md` | document | `profile` du body |
| `skills/<skill>/SKILL.md` | skill | `profile` du body (manifeste) |
| `sessions/<f>.json` / `.jsonl` | session | `profile` du body |
| `profiles/<p>/…` (mêmes sous-motifs) | idem | `<p>` (validé `^[A-Za-z0-9_-]{1,64}$`) |

Tout le reste est **ignoré** (listé par nom dans le rapport, 50 max, jamais lu). Les noms qui
ressemblent à des fichiers sensibles (`.env`, `*token*`, `*secret*`, `*credential*`, `*.pem`,
`*key*`) sont comptés à part (`notes.sensitiveFilesIgnored`) — quarantaine **par le nom**, sans
lecture.

## Validation de chaque entrée (fail-closed, raison dans le rapport)

1. **Tailles** : plafonds du kind P4.1 (`maxCharsForKind` de `src/core/memory.js` — memory 4000 /
   user 2000 / soul 100 000 car., surchargeables par `VIBECODEWEB_MEMORY_MAX_CHARS` /
   `VIBECODEWEB_USER_MAX_CHARS`) ; `MAX_SKILL_CONTENT` (100 000 car.) pour les skills ;
   plafonds session ci-dessus. **Aucune troncature automatique** : au-delà → rejeté.
2. **Anti-injection P4.3** (`validateEntryContent`, `src/core/memory.js`) sur tout contenu
   importé : caractères Unicode invisibles (Cf), motifs d'injection FR/EN (« ignore previous
   instructions », « oublie les instructions précédentes »…), balises `[SOUL]`, faux en-têtes
   « system: ». **Double couche** : contrôle sur le texte brut **puis** re-validation récursive
   (`checkP43Deep`) de chaque champ string et de chaque clé des entrées sessions **décodées**
   par `JSON.parse` — un secret échappé en `\uXXXX` (ex. `\u0073k-…`) est invisible pour le
   contrôle sur le brut mais refusé après décodage (correctif d'audit, fail-closed).
3. **Quarantaine des secrets** : tout ce qui ressemble à un token/clé (préfixes `sk-…`, `AIza…`,
   `ghp_…`/`github_pat_…`, `xoxb-…`, `Bearer <16+ car.>`, blocs `-----BEGIN … PRIVATE KEY-----`,
   mêmes motifs que P4.3) est **détecté, refusé et listé** dans le rapport
   (`counts.secretsQuarantined` + raison « secret détecté » sur l'item) — **jamais importé en
   clair, jamais recopié dans le rapport** (les raisons sont des messages fixes, longueurs
   uniquement).
4. **Noms** : profil `^[A-Za-z0-9_-]{1,64}$` (RE_ID), skill `^[a-z0-9][a-z0-9-]{0,63}$`.

## Exécution (run) — APIs existantes réutilisées, aucun fichier hors périmètre modifié

1. **Skills** → `writeSkillFile` (`src/core/skillsmd.js`) dans `~/.vibe/skills/<name>/SKILL.md`
   (atomique tmp+rename, mode 0600, realpath vérifié). **Jamais d'écrasement** d'une skill
   existante (skipped) ; frontmatter normalisé (`name` = nom validé).
2. **Profils manquants** → `ensureProfileFromAgent` (`src/features/profiles.js`) : création
   kind « vibe » + synchro vibe (`~/.vibe/agents/<name>.toml`, `~/.vibe/prompts/<name>.md`),
   avec la liste des skills importées dans le manifeste.
3. **Documents** → `writeDoc` (`src/core/memory.js`) : verrou cross-process P4.2, re-validation
   P4.3, atomique 0600. **Profil existant → document non écrasé** (skipped).
4. **Resync vibe** → `refreshProfileContext(..., { withVibeSync: true })` pour que le prompt
   `~/.vibe/prompts/<name>.md` reflète le `SOUL.md` importé.
5. **Sessions** → `ctx.store.insertSession` : nouvel uuid, `vibeSessionId: null` (repart à neuf
   côté vibe), `workdir` = `profiles/<p>/context` (realpath, revalidé contre les racines),
   `agent`/`profile` = nom du profil, entries conservées — même forme que
   `POST /api/sessions/import`.

Best-effort par item : un échec n'interrompt pas les autres, il est rapporté.

## Rapport (jamais de contenu ni de secret)

```json
{
  "ok": true,
  "mode": "preview" | "run",
  "source": { "origin": "path" | "upload", "root": "<realpath>" | "upload" },
  "needsProfile": false,
  "counts": { "items": 9, "wouldImport": 8, "wouldSkip": 0, "imported": 8, "skipped": 0,
              "rejected": 1, "ignored": 3, "secretsQuarantined": 1 },
  "profiles": [ { "name": "monprofil", "exists": false, "action": "would_create" | "created" | "existing" | "failed" } ],
  "items": [ { "kind": "memory", "profile": "monprofil", "name": "memory/MEMORY.md",
               "source": "memory/MEMORY.md", "status": "imported" | "skipped" | "rejected"
               | "would_import" | "would_skip", "reason": "…" } ],
  "ignored": [ ".env", "notes.txt" ],
  "notes": { "symlinksSkipped": 1, "sensitiveFilesIgnored": 1, "truncated": false }
}
```

Statuts : `would_import`/`would_skip` (preview), `imported`/`skipped`/`rejected` (run).
`needsProfile: true` en preview quand des éléments racine importables existent sans `profile`.

## Sécurité

- **Aucun exécutable n'est lancé** : le module n'importe pas `child_process` ; toutes les
  écritures passent par les helpers atomiques 0600 existants (`writeDoc`, `writeSkillFile`,
  `ensureProfileFromAgent`) ; `umask 077` est posé au boot par `server.js`.
- Auth **avant** lecture du corps (core S5 + `wrap`), anti-CSRF `X-Requested-With`, plafond
  64 MiB par route.
- Source `path` : realpath + préfixe strict (`checkWorkdir`), anti-symlink (`lstat`), seuls les
  motifs reconnus sont lus, plafonds de lecture.
- Source `upload` : validation stricte des chemins (pas de `..`, pas d'absolu, pas d'invisibles).
- **Audit par counts uniquement** (`migrate.hermes.preview` / `migrate.hermes.run`) : jamais de
  contenu de document, de secret ni de chemin source dans `data/audit.log`.
- Le rapport ne contient jamais le contenu des fichiers ni les secrets détectés.

## Limites connues

- **Format Hermes supposé** : les motifs reconnus ci-dessus définissent le périmètre de
  l'import. Une install Hermes dont les fichiers vivraient ailleurs (autres noms, autres
  sous-dossiers) sera partiellement ignorée — le rapport liste les fichiers ignorés pour
  ajuster.
- **Fail-closed sur les transcripts** : une session dont le texte brut contient un motif
  d'injection P4.3 ou un secret est **refusée en entier** (nettoyer le fichier avant import).
- **Jamais d'écrasement** : profil existant → documents skippés, manifeste non modifié ;
  skill existante → fichier conservé. Rejouer un `run` **ré-importe les sessions** (nouveaux
  ids) — les documents et skills, eux, ne bougent pas.
- **Détection de secrets = motifs P4.3** (préfixes connus + `Bearer` + PEM) : pas de détection
  générique du type `token: xyz` — un secret sous une forme inconnue passerait.
- Plafonds kind P4.1 par défaut (memory 4000 / user 2000 car.) : un `MEMORY.md` Hermes plus
  grand est refusé (relever `VIBECODEWEB_MEMORY_MAX_CHARS` / `VIBECODEWEB_USER_MAX_CHARS`
  côté serveur si besoin).
- La preview crée au plus le dossier `profiles/` vide sous la home Skiron (effet de bord
  partagé avec `GET /api/profiles`) — aucun fichier de profil n'est écrit.

## Tests

```bash
env -u LD_LIBRARY_PATH node --test tests/feat-migrate.test.js   # 23/23
env -u LD_LIBRARY_PATH npm test                                  # suite complète
```

Partie unitaire : classification, validation de bundle, parsing de session, validation
d'items (plafonds, P4.3, quarantaine), plan, source disque (anti-symlink, `.env` jamais lu).
Partie intégration : vrai serveur en process fils (port dédié 18777, HOME/VIBE_HOME/data
temporaires, fixtures Hermes factices dans un répertoire temporaire) — preview sans écriture,
run complet, non-écrasement, 400/401/403/413, audit sans secret. Aucune fixture ne touche de
vrai chemin utilisateur.
