# FEATURE — usage-ui (bloc U3 de CONTRACT-USAGE.md)

Interface du **dashboard d'utilisation** (vue `#/analytics` étendue) et de la **jauge de contexte
live** dans le chat. Dernier bloc du contrat : il consomme les interfaces **réelles** de U1
(capture usage + SSE `usage`) et U2 (routes d'agrégation), toutes deux mergées dans main
(`3d28492` puis `b60dfa4`). **Additif uniquement** — la vue `#/analytics` existante
(summary + logs) et toutes ses routes continuent de fonctionner à l'identique.

- Branche : `feat/usage-u3` (un seul commit, auditable). U1 + U2 mergés dans main ; fracorbas
  audite puis merge — **rien n'est pushé ni mergé par cette branche**.
- Fichiers (périmètre exclusif U3) : `public/app.js`, `public/index.html`, `public/style.css`
  (extensions additives), `tests/feat-usage-ui.test.js` (NOUVEAU), `docs/FEATURE-usage-ui.md`
  (ce fichier).
- **Lecture seule, non modifiés** : `src/core/usage.js`, `src/core/vibe-acp.js`, `src/core/vibe.js`
  (U1) ; `src/core/analytics.js`, `src/features/analytics.js` (U2) ; `src/core/db.js`,
  `store.js`, `sse.js`, `server.js` et tout le reste (personne — aucun besoin signalé).
- Rétrocompat pinnée par les tests existants : `tests/v9.ui.test.js`, `tests/fix-p5d-ui.test.js`,
  `tests/v9.analytics.test.js`, `tests/feat-usage-live.test.js`, `tests/feat-usage-api.test.js`
  verts, plus `npm test` séquentiel complet.

## 1. Vue `#/analytics` étendue — dashboard usage

La vue existante (totaux + tableau par jour via `GET /api/analytics/summary?days=`, aperçu des
logs via `GET /api/logs?file=audit.log`) est **conservée telle quelle**. En dessous est ajoutée la
section **« Utilisation par run (usage persisté) »**, alimentée par les routes U2 sur la même
fenêtre que le sélecteur de période existant (**7 / 30 / 90 jours**, `ana-days`) :

| Bloc | Id DOM | Source | Contenu |
|---|---|---|---|
| Tableau global | `#ana-usage-totals` | `totals` de `GET /api/analytics/usage?days=<d>&group=profile` | Runs, Sessions, tokens par bucket + total, **Coût USD** |
| Ventilation par profil | `#ana-usage-profile` | `groups` de `...&group=profile` | tableau + barres CSS |
| Ventilation par agent TOML | `#ana-usage-agent` | `groups` de `...&group=agent` | tableau + barres CSS |
| Ventilation par modèle | `#ana-usage-model` | `groups` de `...&group=model` | tableau + barres CSS |
| Historique par jour | `#ana-usage-days` | `days` (série identique quelle que soit la ventilation) | tableau + barres CSS |

Détails :

- Les **3 ventilations sont chargées en parallèle** (`Promise.all`) à chaque rafraîchissement
  (bouton `ana-refresh` ou changement de période — câblage existant réutilisé) ; une erreur de ce
  bloc est isolée (banner « Usage : … ») et ne casse pas le summary existant.
- **Barres CSS vanilla** (zéro librairie) : `.usage-bar` / `.usage-bar-fill` dans `public/style.css` ;
  la largeur est posée en **CSSOM** (`fill.style.width = pct + '%'`) — compatible avec la CSP
  `style-src 'self'` (aucun attribut `style` dans le HTML). Pourcentage = part relative au maximum
  de la série (`usageBarPct`, clampé 0..100, 1 décimale) ; `title` informatif sur la barre.
- **Clé NULL → « inconnus »** : affichée **telle quelle** (repli local identique si la clé est absente).
- **Coût USD** : l'API restitue le float **brut** (ex. `0.30000000000000004`) ; l'UI l'**arrondit à
  l'affichage uniquement, 4 décimales max** (`fmtUsd` : `Math.round(n * 10000) / 10000`, zéros
  superflus retirés) — **jamais au stockage** (aucune écriture de ce bloc).
- **Grands nombres** : réutilisation de `fmtTokens` (k/M) pour les tableaux ; `fmtInt` (séparateur
  de milliers par espace) pour la jauge.
- Rendu 100 % `createElement`/`textContent` (helper `el()` existant) — **aucun `innerHTML` ajouté**
  (compte vérifié inchangé vs main par `tests/feat-usage-ui.test.js`).

## 2. Jauge de contexte live dans le chat

Dans l'en-tête de la session active (`.chat-title-block`, sous `#chat-badges`) :

```html
<div id="ctx-gauge" class="ctx-gauge" role="status" aria-live="polite" hidden>
  <span id="ctx-gauge-context" class="ctx-gauge-item"></span>
  <span class="ctx-gauge-sep" aria-hidden="true">·</span>
  <span id="ctx-gauge-run" class="ctx-gauge-item"></span>
</div>
```

- **Libellés FR** : `Contexte : X / Y tokens (Z %)` + `Run : N tokens · coût C $` (nombres
  uniquement — jamais de contenu de message, de prompt ou de secret).
- **Alimentée par le SSE `usage`** (U1) écouté sur le **même `EventSource`** que `entry`/`status`
  (`openStream`, `public/app.js`) : `es.addEventListener('usage', …)` → `onUsageEvent` →
  `usageEventToGauge` (normalisation pure) → `renderCtxGauge`. **Mise à jour à chaque événement
  reçu.** Moments d'émission constatés dans `src/core/vibe-acp.js` (lecture seule) :
  - à **chaque notification ACP `usage_update`** pendant le run (`handleUsageUpdate`, broadcast
    `sse.broadcast(sessionId, 'usage', payload)`) ;
  - **une dernière fois dans `finish()`, AVANT le broadcast `status` terminal** (tokens exacts du
    run depuis la réponse `session/prompt` si fournie, sinon dernier delta).
  → l'émission est bien **live** (pas seulement en fin de run) : aucun gap U1 à signaler.
- **État initial** au chargement / à l'ouverture d'une session (et à chaque resync
  `refreshSessionQuiet`, ex. reconnexion SSE) : `initCtxGauge` → si `session.activeRunId` est
  présent, `GET /api/analytics/usage/runs?session=<id>&limit=1` (route U2) puis
  `applyUsageRowToGauge` → `renderCtxGauge`. **Anti-course** : la ligne relue n'écrase pas un
  état `live` déjà reçu par SSE (`g.live`), ni une ligne d'un autre `run_id`.
- **Masquée hors run actif** : `hidden` par défaut ; visible au `status` `running`
  (`showCtxGaugeRun`) et à l'ouverture d'une session avec run actif ; masquée au `status`
  terminal (`done`/`error`/`stopped` → `hideCtxGauge`), à la déconnexion (`showLogin`) et sur
  toute session sans run actif.
- **`context.size` null/inconnu (ou `<= 0`) → tokens affichés SANS pourcentage** (garde
  `size === null || size <= 0` dans `formatCtxGauge` — pas de division par zéro) ; `context.used`
  inconnu → `Contexte : —`. Cas headless documenté U1 (contexte NULL du schéma export v1) couvert.
- `role="status"` + `aria-live="polite"` ; filtré sur `sessionId === state.currentSessionId`
  (le canal SSE est par session).

## 3. Sécurité

- **CSP inchangée** (meta comparée à main par le test), aucun script inline, aucun gestionnaire
  inline (`onclick=` etc.), aucun attribut `style` dans le HTML.
- **Compte `innerHTML` de `public/app.js` inchangé vs main** (lignes, occurrences et assignations
  comparées par `tests/feat-usage-ui.test.js` via `git show main:public/app.js`) : l'unique
  assignation reste `renderMarkdown`.
- **Données d'usage = métadonnées** : ids + nombres uniquement dans le DOM et les payloads
  (le test d'intégration vérifie récursivement qu'aucune valeur chaîne hors `sessionId`/`runId`
  n'apparaît dans les events `usage` reçus).
- Coût arrondi **à l'affichage uniquement** (4 décimales max) ; UI en français, thème sombre
  existant réutilisé (variables CSS `--accent`, `--inset`, `--line`, …).

## 4. Tests

`tests/feat-usage-ui.test.js` (`node --test`, hermétique — TMPDIR isolé, faux binaires uniquement,
port 22000–22499 inutilisé par les autres suites, kill du groupe de process en `finally`) :

1. **Statiques** : `node --check public/app.js` ; ids DOM présents et grep croisé dans les deux
   sens ; écoute SSE `usage` + cycle de vie de la jauge câblés ; routes U2 consommées ; libellés
   FR ; règles métier dans le source (arrondi 4 décimales, garde anti division par zéro, clé
   « inconnus ») ; compte `innerHTML` inchangé vs main ; CSP/gestionnaires inline inchangés ;
   zéro emoji ; styles présents.
2. **Unitaires purs (vm)** : les fonctions pures sont **extraites du source réel** de `app.js`
   (`numOrNull`, `fmtInt`, `fmtUsd`, `usdLabel`, `usageBarPct`, `formatCtxGauge`,
   `usageEventToGauge`, `applyUsageRowToGauge`) et évaluées dans un bac à sable `node:vm` →
   tests du vrai code UI (arrondi du float brut, jauge sans pourcentage si `size` null, etc.).
3. **Intégration HTTP/SSE** : vrai `server.js` booté en fils + faux `vibe-acp` émettant des
   `usage_update` (schéma courant) → client SSE de test recevant les events `usage` sur
   `/api/sessions/:id/stream` (payload nombres/ids, dernier **avant** le `status` final) ;
   **handler UI mis à jour** : le payload réellement reçu passe par `usageEventToGauge` +
   `formatCtxGauge` extraits de `app.js` → libellés attendus ; état initial via
   `GET /api/analytics/usage/runs?session=<id>&limit=1` → `applyUsageRowToGauge` → mêmes libellés ;
   routes dashboard `GET /api/analytics/usage?days=7&group=profile|agent|model` (forme
   `days`/`groups`/`totals`, 400 sur `group` invalide, 404 session inconnue).

Commandes :

```bash
env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-usage-ui.test.js
env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/*.test.js
```

## 5. Limites connues

- La jauge n'affiche le **pourcentage de contexte que si `context.size` est connu** (schéma ACP
  courant) ; en mode headless (export v1) le contexte est NULL côté U1 → tokens sans pourcentage
  (comportement prévu, pas une régression).
- **Écart de `tokens.total` entre les deux interfaces U1/U2** (constaté en intégration, interfaces
  consommées telles quelles) : le payload SSE `usage` porte le `total` de la source (ex. 16 500,
  `totalTokens` ACP où le cache est inclus dans input), tandis que `GET /api/analytics/usage/runs`
  recompute `total` = **somme des 5 buckets** (la table `usage_runs` n'a pas de colonne total ;
  ex. 13 000+3 500+2 500 = 19 000). Conséquence cosmétique : l'état initial de la jauge (lu via
  l'API) peut afficher un total de run différent de celui du live SSE qui le corrige dès le
  premier événement. Correction éventuelle = côté U2 (`usageRunTokens`), hors périmètre U3.
- La série « Historique par jour » affiche **tous les jours de la fenêtre, zéros inclus** (forme
  imposée par l'API U2) — jusqu'à 90 lignes pour une fenêtre 90 j.
- Les 3 ventilations déclenchent 3 requêtes GET à chaque rafraîchissement de la vue (lectures
  SQL paramétrées légères, outil d'administration local).
- La jauge est liée au **run actif de la session web courante** ; les runs gateway n'ont pas de
  jauge dans cette UI (pas de chat web associé).

## 6. Besoins hors périmètre

**Aucun.** Aucun fichier hors du périmètre U3 n'a été modifié ; aucun besoin backend supplémentaire
identifié (l'émission SSE `usage` est bien live à chaque `usage_update` — voir §2).
