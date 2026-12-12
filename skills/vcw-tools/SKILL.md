---
name: vcw-tools
description: Tous les outils MCP exposés à l'agent par VibeCodeWeb (serveur MCP « vcw-tools » enregistré dans ~/.vibe/config.toml) — natifs vcw_* (mémoire persistante, kanban, sessions, skills, cron, délégation) et personnalisés vcwx_* — et quand les utiliser. Indispensable en mode ACP où le prompt harness ne les documente pas.
---

# Outils MCP vcw_* de VibeCodeWeb (vcw-tools)

VibeCodeWeb enregistre un serveur MCP stdio (`src/mcp-tools-server.js`) dans la config vibe :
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

- `vcw_memory_write {profile, content, kind?}` — **écris toi-même** dans ta mémoire toute info
  importante : décision prise, préférence de l'utilisateur, config, procédure, URL, bug trouvé.
  `kind?` optionnel (défaut `memory`) : `memory` → append dans `memory/MEMORY.md`, `user` → append
  dans `memory/USER.md`, `soul` → remplace `SOUL.md` (persona). C'est ce qui donne un suivi
  continu du travail entre sessions.
- `vcw_memory_read {profile, kind?}` — lit un document de mémoire d'un profil : `kind` =
  `memory` (défaut, MEMORY.md) | `user` (USER.md) | `soul` (SOUL.md).
- `vcw_soul_read {profile}` — lit la persona (SOUL.md) d'un profil.
- `vcw_memory_search {q}` — recherche plein texte dans la mémoire de **tous** les profils.
- `vcw_profile_memory {name}` — lit la mémoire complète d'un profil (MEMORY.md + USER.md + SESSIONS.md).
- `vcw_profiles_list` — liste les profils existants.
- VibeCodeWeb indexe aussi automatiquement chaque session terminée dans `memory/SESSIONS.md`.

## Self-improvement (façon Hermes) — skills écrites par l'agent lui-même

- `vcw_skill_write {name, description?, content}` — **écris toi-même** une skill dans
  `~/.vibe/skills/<name>/SKILL.md` quand tu formalises une procédure réutilisable (debug,
  déploiement, revue…). Création ou mise à jour. Dans le transcript VibeCodeWeb, l'appel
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
`vcw_memory_write`. Ne compte pas sur l'utilisateur pour te le demander.

## Si les outils vcw_* « manquent » dans ta session (cache MCP périmé)

vibe met en cache les descripteurs MCP 24 h (`~/.vibe/logs/mcp-descriptors/…`), clé = config du
serveur, **pas le code** : après une mise à jour de `src/mcp-tools-server.js`, une session en cours
continue de voir les anciens outils. Procédure :

1. Le serveur VibeCodeWeb est à jour et relancé (`node server.js`).
2. `POST /api/tools/install` (bouton « (ré)installer le pont MCP » dans Réglages → Outils, ou
   `curl -X POST -H "Authorization: Bearer $VIBECODEWEB_TOKEN" -H "X-Requested-With: vibecodeweb"
   http://127.0.0.1:8787/api/tools/install`) → purge le cache (`cachePurged: 1`).
3. **Nouvelle session** (les processus vibe en cours gardent leur liste d'outils).
4. Vérifier : les outils doivent apparaître préfixés par le serveur, ex. `…_vcw_kanban_list`.

Si un outil reste invisible après ça : vérifier que le TOML de l'agent contient le glob
`"*vcw_*"` dans `enabled_tools` pour les outils natifs (allowlist glob — sans lui, les outils MCP
sont filtrés), et `"*vcwx_*"` en plus pour les outils personnalisés.
