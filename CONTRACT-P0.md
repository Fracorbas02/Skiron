# CONTRACT-P0 — Fixes bloquants + Feature sélection de modèle

Date : 2026-12-17
Branche : `docs/readme`

## Contexte

Suite aux audits (sécurité, fonctionnement, utilité), on corrige les 4 bloquants P0 et on ajoute
la sélection du modèle en cours de conversation (Mistral 5).

## Règles communes à TOUS les agents

1. **JS vanilla, zéro dépendance npm, Node >= 22.13, stdlib uniquement.**
2. **Ne modifier QUE les fichiers assignés.** Tout autre fichier est hors scope.
3. **Ne JAMAIS changer la signature des fonctions exportées existantes** sauf indication contraire
   explicite dans le bloc de l'agent. Ajout de nouvelles fonctions autorisées.
4. **Style** : correspondance avec le code existant (commentaires en français, gestion d'erreur
   dense, `HttpError` pour les erreurs HTTP, `logger.warn` pour le best-effort).
5. **Tests** : chaque agent crée SON fichier de test dédié (nom impose ci-dessous). Utiliser
   `node --test`. Les tests existants doivent continuer de passer.
6. **Pas de commit** : chaque agent laisse son travail dans le working tree. L'intégration et le
   commit sont faits par l'agent principal.
7. **Vérification** : chaque agent DOIT exécuter son fichier de test et les tests existants qui
   couvrent ses fichiers modifies, et rapporter le résultat.

## Fichiers assignés par agent

| Agent | Fichiers en écriture | Fichier de test à créer |
|-------|---------------------|------------------------|
| P0-1 Cron | `src/features/cron.js` | `tests/fix-p0-cron.test.js` |
| P0-2 Backup | `src/features/backup.js` | `tests/fix-p0-backup.test.js` |
| P0-3 Lock | `src/core/lock.js` | `tests/fix-p0-lock.test.js` |
| P0-4 Runopts | `src/core/runopts.js` | `tests/fix-p0-runopts.test.js` |
| P0-5 Modèle Backend | `server.js`, `src/core/vibe-acp.js`, `src/core/vibe.js` | `tests/fix-p0-model-api.test.js` |
| P0-6 Modèle Frontend | `public/app.js`, `public/index.html`, `public/style.css` | (tests backend couvre l'API ; frontend vérifié manuellement) |

## Détails par bloc

### P0-1 — Cron : planification cassée après redémarrage

**Bug** : `load()` (ligne ~180) appelle `parseSchedule(j.schedule)` pour valider mais **jette le
résultat**. Or `schedule.parsed` contient des `Set` (voir `src/core/cron.js:13`) qui se serealisent
en `{}` via `JSON.stringify` dans `persist()` (ligne ~204). Au rechargement, `nextRunFor()` lève
`TypeError: parsed.mon.has is not a function` → le job n'est jamais re-planifié.

**Fix requis** :
1. Dans `load()` : affecter le résultat — `j.schedule = parseSchedule(j.schedule)` (dans le `try`
   existant qui гère déjà `__invalidSchedule`).
2. Dans `persist()` : sérialiser une forme **strippée** de `schedule` (sans la clé `parsed` qui
   contient des Sets). Regarder comment `scheduleForStore` ou équivalent existe déjà dans
   `src/core/cron.js` pour réutiliser le même pattern.
3. Routes `PUT` (ligne ~1080) et `toggle` (ligne ~1098) : envelopper `nextRunFor` dans un
   `try/catch` → `HttpError(400, ...)` au lieu d'un 500.

**Test requis** : créer un job via l'API → simuler un redémarrage (re-appeler `load()`) → vérifier
que `nextRunFor` fonctionne et que le job est re-planifié. Vérifier aussi que `persist()` ne
sérialise pas de Sets.

**Contrainte** : ne pas changer la signature des fonctions exportées du module cron.

### P0-2 — Backup : la rotation supprime le snapshot en cours de restauration

**Bug** : la route restore fait `createSnapshot('pre-restore')` PUIS `applySnapshot(snapDir)`
(`src/features/backup.js:1121-1122`). Or `createSnapshot` appelle `rotateSnapshots` (ligne ~482)
qui ne garde que les 5 plus récents (`SNAPSHOT_KEEP=5`, ligne ~299). Si on restaure le plus ancien
snapshot, la rotation le supprime AVANT que `applySnapshot` ne le lise → ENOENT + perte définitive.

**Fix requis** : passer le snapshot source en `keepId` dans la rotation (le mécanisme `keepId`
existe déjà ligne ~386), OU ne rotater qu'après `applySnapshot`. Au choix de l'agent, documenter
le choix.

**Test requis** : créer 6 snapshots → restaurer le plus ancien → vérifier qu'il n'est pas supprimé
et que le restore réussit.

### P0-3 — Lock : `withLockSync` gèle la boucle d'événements

**Bug** : `sleepSync` = `Atomics.wait` sur le thread principal (`src/core/lock.js:30`), polling
toutes les 20 ms jusqu'à `timeoutMs=8000`. Appelé depuis le timer outbox toutes les 2 s
(`src/features/gateway.js:3406`) et des handlers HTTP → sous contention, **tout le service gèle**.

**Fix requis** :
1. **Ajouter** une variante async `withLock(lockPath, fn, opts)` qui utilise `Atomics.waitAsync`
   ou un `setTimeout` promisifié entre les polls — **sans bloquer la boucle d'événements**.
2. **Ne PAS changer** la signature ni le comportement de `withLockSync` (utilisé dans du code
   synchrone legacy). Le marquer en commentaire comme « à migrer vers withLock ».
3. Refuser explicitement les fn async passées à `withLockSync` (throw si `fn.constructor.name ===
   'AsyncFunction'`).
4. Documenter dans les commentaires que les nouveaux call sites doivent utiliser `withLock`.

**Test requis** : vérifier que `withLock` ne bloque pas la boucle d'événements (un `setInterval`
continue de ticker pendant l'attente du lock). Vérifier que `withLockSync` throw sur fn async.

**Contrainte critique** : `withLockSync` doit rester strictement compatible (même signature, même
comportement) car il est utilisé dans `src/features/cron.js`, `src/features/kanban.js`,
`src/core/memory.js`, `src/features/gateway.js` qui ne sont PAS en scope de cet agent.

### P0-4 — Runopts : `sanitizeV9` fail-open sur `platformToolsets`

**Bug** : `sanitizeV9` (`src/core/runopts.js:592-609`) **supprime silencieusement** une source
dont tous les globs sont invalides. Or `resolveRunOptions` (lignes ~457-470) implémente un
fail-closed pour ce cas. Résultat : `toolGlobs=[]`, `toolsetFailClosed=false` → **aucun
`--enabled-tools` → tous les outils actifs**. Un contrôle de sécurité silencieusement absent.

**Fix requis** : dans `sanitizeV9`, **conserver l'entrée** `platformToolsets[k]` même quand tous
les globs sont invalides (liste vide `[]` ou marqueur), pour que `resolveRunOptions` déclenche
son fail-closed existant. Ne pas changer le comportement de `resolveRunOptions`.

**Test requis** : `sanitizeV9` avec une source dont tous les globs sont invalides → vérifier que
l'entrée est conservée (vide) → passer le résultat à `resolveRunOptions` → vérifier que
`toolsetFailClosed=true` et `toolGlobs=[]`.

**Contrainte** : ne changer aucun autre export de `runopts.js`.

### P0-5 — Feature Modèle Backend

**Objectif** : permettre de changer le modèle d'une session existante en cours de conversation.

**État actuel** :
- `config.defaultModel` existe (env `VIBECODEWEB_DEFAULT_MODEL` > `active_model` vibe >
  `mistral-large-latest`). Déjà un `PUT /api/settings` qui accepte `defaultModel`.
- À la création de session, `model` est stocké sur la session (`server.js:701`).
- Au run headless (`src/core/vibe.js:282`) : `--model` passé **uniquement si nouvelle session**
  (`!session.vibeSessionId`). Vibe refuse `--model` avec `--resume`.
- Au run ACP (`src/core/vibe-acp.js:1094`) : `set_config_option model` **uniquement si
  `!resumed`**.

**Travail requis** :

1. **Nouvel endpoint** `PATCH /api/sessions/:id/model` dans `server.js` :
   - Body : `{ model: string }` (validé contre `RE_MODEL` existant ligne 180, et contre
     `config.models` si le catalogue est non vide — même logique que `PUT /api/settings` ligne 465).
   - Met à jour `session.model` + `session.updatedAt`, persiste via `saveSessionMeta(store, s)`.
   - Returns `{ ok: true, model }`.
   - Audit : `audit(ip, 'session.model', session.id, 'model:' + model)`.
   - 409 si un run est actif sur la session (on ne change pas le modèle en plein run).
   - 404 si session inconnue (réutiliser `getSessionOrError`).

2. **`src/core/vibe-acp.js`** : supprimer la condition `!resumed` ligne 1094 pour que
   `set_config_option model` soit appelé **aussi sur session resumée**. Le protocole ACP supporte
   `set_config_option` à tout moment. Garder le `.catch()` best-effort existant.

3. **`src/core/vibe.js`** (headless) : `--model` est refusé par vibe sur `--resume`. Ne PAS
   essayer de le passer. À la place, ajouter un commentaire explicatif et, si `session.model`
   diffère du modèle de la session vibe resumée, logger un `logger.warn` indiquant que le
   changement de modèle nécessite une nouvelle session vibe en mode headless. (Limitation
   documentée, pas de fix possible côté Skiron.)

**Test requis** (`tests/fix-p0-model-api.test.js`) :
- Créer une session → `PATCH /api/sessions/:id/model` avec un modèle valide → vérifier 200 +
  session.model mis à jour.
- PATCH avec modèle invalide (hors `RE_MODEL`) → 400.
- PATCH avec run actif → 409.
- PATCH session inexistante → 404.

### P0-6 — Feature Modèle Frontend

**Objectif** : UI pour changer le modèle en cours de conversation.

**État actuel** :
- `public/index.html:139` : `<span id="model-badge" class="badge model">` dans la sidebar.
- `public/index.html:647-648` : `<select id="set-model">` dans les settings (déjà fonctionnel
  pour le modèle par défaut).
- `public/app.js` : `modelList()` (ligne 337), `fillModelSelect()` (ligne ~369),
  `refreshModelBadge()` (ligne ~346).

**Travail requis** :

1. **`public/index.html`** : dans le `chat-header` (zone `chat-head-row`, après `chat-badges`),
   ajouter un sélecteur de modèle compact :
   ```html
   <select id="chat-model-select" class="chat-model-select" title="Modèle de cette conversation"></select>
   ```
   Le `model-badge` de la sidebar reste en lecture seule (indicateur global).

2. **`public/app.js`** :
   - Remplir `chat-model-select` avec `modelList()` + une option "Par défaut (X)" (même pattern
     que `fillModelSelect` existant).
   - À la sélection d'une session (`selectSession`), positionner le select sur `session.model`.
   - Au `change` du select : appeler `PATCH /api/sessions/:id/model` avec le nouveau modèle.
     Sur succès : mettre à jour l'état local + badge. Sur erreur : banner + revert du select.
   - Désactiver le select quand un run est actif ou quand aucune session n'est sélectionnée.
   - Le select doit être invisible en mode équipe (team) et en mode agent managé Mistral
     (le modèle est fixé par l'agent managé).

3. **`public/style.css`** : style sobre pour `.chat-model-select` (cohérent avec les `badge` et
   `btn-mini` existants, thème sombre).

**Contrainte** : ne pas casser le `model-badge` sidebar existant ni le `set-model` des settings.

## Ordre d'intégration (pour l'agent principal)

1. Attendre les 6 agents.
2. Vérifier que chaque fichier de test passe : `node --test tests/fix-p0-*.test.js`.
3. Lancer la suite complète : `npm test`.
4. Vérifier manuellement la cohérence frontend (select modèle dans le chat).
5. Commit unique : `fix(P0): 4 bloquants + sélection modèle en conversation`.
