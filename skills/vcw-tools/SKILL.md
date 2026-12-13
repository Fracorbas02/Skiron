---
name: vcw-tools
description: Tous les outils MCP exposés à l'agent par Skiron (serveur MCP « vcw-tools » enregistré dans ~/.vibe/config.toml) — natifs vcw_* (mémoire persistante, kanban, sessions, skills, cron, délégation) et personnalisés vcwx_* — et quand les utiliser. Indispensable en mode ACP où le prompt harness ne les documente pas.
---

# Outils MCP vcw_* de Skiron (vcw-tools)

Skiron enregistre un serveur MCP stdio (`src/mcp-tools-server.js`) dans la config vibe :
ces outils sont donc disponibles dans **chaque session vibe**, y compris en ACP et pour les membres
d'équipe. Ils lisent/écrivent directement `data/*.json` et `~/.vibecodeweb/` côté serveur.

## Deux familles d'outils MCP

- **Outils natifs `vcw_*`** (mémoire, sessions, kanban, skills, cron, délégation — listés ci-dessous) :
  exposés sous `vcw_<nom>`, inchangé.
- **Outils personnalisés `vcwx_*`** (créés dans Réglages → Outils, stockés dans `data/tools.json`) :
  exposés sous **`vcwx_<nom>`** — préfixe `vcwx_`, pas `vcw_`. L'ancien nom `vcw_<nom>` fonctionne
  encore (alias déprécié) mais ne doit plus être utilisé. Le préfixe `vcw_` est réservé aux natifs :
  ainsi un glob `*vcw_*` ne laisse **jamais** passer un outil personnalisé, y compris ceux de type
  `command` qui exécutent une commande sur le serveur.

## Restriction d'outils par plateforme (toolsets)

Quand un **toolset** est défini pour une source (Réglages v9, ex. `telegram: [read_file]`), seuls les
globs du toolset + une liste explicite d'outils natifs **en lecture seule** sont passés à vibe :
`vcw_memory_read`, `vcw_soul_read`, `vcw_sessions_search`, `vcw_sessions_read`, `vcw_skills_list`,
`vcw_skills_read`, `vcw_kanban_list`, `vcw_kanban_read`, `vcw_profiles_list`, `vcw_cron_list`.
Le glob `*vcw_*` n'est **jamais** forcé : les outils d'écriture (`vcw_memory_write`, `vcw_skill_write`,
`vcw_delegate`, `vcw_sessions_fork`, `vcw_kanban_add/move/claim`…) et tous les outils personnalisés
`vcwx_*` (dont les commandes shell) sont alors exclus de la session.
Sans toolset pour la source, rien n'est filtré : tous les outils (`vcw_*` et `vcwx_*`) restent disponibles.

## Mémoire persistante (façon Hermes) — à utiliser SANS qu'on te le demande

Au début de chaque session, Skiron te montre ta mémoire (bloc « MÉMOIRE PERSISTANTE ») et la
place qu'il reste. Ce bloc est figé : ce que tu écris pendant la session apparaîtra à la suivante.

- `vcw_memory {action, kind?, text | find+replace | contains}` — **tiens ta mémoire à jour toi-même** :
  - `action: "add"` (défaut) + `text` : ajoute un fait court et autonome (doublons refusés) ;
  - `action: "patch"` + `find` (texte unique) + `replace` : corrige une entrée ;
  - `action: "remove"` + `contains` (texte unique) : supprime une entrée ;
  - `kind` : `memory` (défaut, l'essentiel à retenir) | `user` (ce que tu sais de l'utilisateur) | `soul`
    (remplace ta persona : seulement si l'utilisateur le demande).
  - À retenir : préférences et corrections de l'utilisateur, faits stables sur son environnement
    (machines, chemins, conventions, outils), décisions, leçons tirées d'une erreur.
  - À ne pas retenir : l'avancement de la tâche en cours, ce qui est dans le code ou les fichiers,
    le contenu des conversations (`vcw_sessions_search` les retrouve).
  - Plafond atteint : fusionne (`patch`) ou supprime (`remove`) avant d'ajouter.
  - Sur certains canaux (messagerie, cron), l'écriture attend la validation d'un humain.
- `vcw_memory_read {kind?}` — relit ta mémoire telle qu'elle est sur disque maintenant.
- `vcw_soul_read` — relit ta persona (SOUL.md).
- `vcw_memory_search {q}` — recherche plein texte dans la mémoire des profils.
- `vcw_profile_memory {name}` — lit la mémoire complète d'un profil.
- `vcw_profiles_list` — liste les profils existants.
- `vcw_sessions_search {q}` — retrouve le contenu des conversations passées (recherche plein texte).
- `vcw_memory_write {content, kind?}` — ancien nom de `vcw_memory` action `add`, gardé pour compatibilité.

### Notes — ta base illimitée et recherchable

La mémoire ci-dessus est volontairement courte (elle t'est montrée à chaque session). Pour tout
contenu long ou détaillé qui pourra resservir (rapport, veille, synthèse de recherche, procédure,
résultats d'analyse), utilise tes **notes**, stockées en base, sans limite de taille globale :

- `vcw_notes_add {title, body, tags?}` — crée une note (titre parlant + tags pour la retrouver) ;
- `vcw_notes_search {q?, tag?, limit?}` — cherche (insensible aux majuscules et aux accents) ;
  sans `q`, renvoie les notes récentes ;
- `vcw_notes_read {id}` — lit une note entière ;
- `vcw_notes_update {id, append? | body?, title?, tags?}` — complète (`append`) ou réécrit une note ;
- `vcw_notes_remove {id}` — supprime une note.

Les notes ne te sont pas montrées automatiquement : cherche-les (`vcw_notes_search`) avant de
refaire un travail, et garde dans ta mémoire courte une ligne qui renvoie aux notes importantes.

Le paramètre `profile` est facultatif : par défaut, c'est ton profil (le seul modifiable pendant un run).

## Self-improvement (façon Hermes) — skills écrites par l'agent lui-même

- `vcw_skill_write {name, description?, content}` — **écris toi-même** une skill dans
  `~/.vibe/skills/<name>/SKILL.md` quand tu formalises une procédure réutilisable (debug,
  déploiement, revue…). Création ou mise à jour. Dans le transcript Skiron, l'appel
  apparaît avec un badge « Skill écrite — <name> » (classe `.selfimprove`).
- `vcw_skills_list` / `vcw_skills_read {name}` — liste / lit les skills existantes.

## Conversations (sessions)

- `vcw_sessions_search {q}` — recherche plein texte dans l'historique de toutes les sessions.
- `vcw_sessions_read {sessionId, maxEntries?}` — lit une session précise.
- `vcw_sessions_fork {sessionId, title?, maxEntries?}` — fork une conversation (nouvelle session,
  transcript copié) pour explorer une piste sans perdre le fil.

## Kanban (suivi de tâches façon Hermes)

- `vcw_kanban_list {boardId?, status?}` — tâches d'un board.
- `vcw_kanban_next {boardId?}` — prochaine tâche à faire.
- `vcw_kanban_add {title, description?, boardId?, assignee?, priority?}` — nouvelle tâche.
- `vcw_kanban_claim {taskId, assignee}` — prendre une tâche.
- `vcw_kanban_move {taskId, status, note?, by?}` — changer de colonne (`todo|in_progress|blocked|done`).
- `vcw_kanban_read {taskId}` — détail d'une tâche.
- Statuts : `todo` → `in_progress` → `done` (ou `blocked`). Le board existe aussi en UI (`#/kanban`)
  et en CLI (`vcw kanban …`) : mêmes données (`data/kanban.json`).

## Skills

- `vcw_skills_list` / `vcw_skills_read {name}` — skills installés (`~/.vibe/skills`, `~/.agents/skills`).
- UI + CLI pour créer/modifier/synchroniser (`POST /api/skills`, `vcw skills …`).

## Cron (tâches planifiées)

- `vcw_cron_list` — jobs planifiés (le résultat d'un job peut être livré dans une room gateway).
- UI vue « Tâches » et CLI `vcw cron …` pour créer/éditer/supprimer.

## Délégation

- `vcw_delegate {task, agent?, model?, maxTurns?}` — délègue une sous-tâche à un sous-agent vibe
  isolé et récupère sa réponse finale (paralléliser, isoler une recherche).

## Règle d'or

Quand un échange contient une info qui doit **survivre à la session**, écris-la toi-même avec
`vcw_memory`. Ne compte pas sur l'utilisateur pour te le demander.

## Si les outils vcw_* « manquent » dans ta session (cache MCP périmé)

vibe met en cache les descripteurs MCP 24 h (`~/.vibe/logs/mcp-descriptors/…`), clé = config du
serveur, **pas le code** : après une mise à jour de `src/mcp-tools-server.js`, une session en cours
continue de voir les anciens outils. Procédure :

1. Le serveur Skiron est à jour et relancé (`node server.js`).
2. `POST /api/tools/install` (bouton « (ré)installer le pont MCP » dans Réglages → Outils, ou
   `curl -X POST -H "Authorization: Bearer $VIBECODEWEB_TOKEN" -H "X-Requested-With: vibecodeweb"
   http://127.0.0.1:8787/api/tools/install`) → purge le cache (`cachePurged: 1`).
3. **Nouvelle session** (les processus vibe en cours gardent leur liste d'outils).
4. Vérifier : les outils doivent apparaître préfixés par le serveur, ex. `…_vcw_kanban_list`.

Si un outil reste invisible après ça : vérifier que le TOML de l'agent contient le glob
`"*vcw_*"` dans `enabled_tools` pour les outils natifs (allowlist glob — sans lui, les outils MCP
sont filtrés), et `"*vcwx_*"` en plus pour les outils personnalisés.
