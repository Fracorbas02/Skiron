---
name: vcw-team-collab
description: Collaboration d'équipe multi-agents dans Skiron — passer la parole avec @handle, conclure avec [TERMINÉ], contexte projet dans AGENTS.md, suivi dans TODO.md/DONE.md, transcript partagé relu par tous à chaque tour.
---

# Collaboration d'équipe (vcw-team-collab)

Tu es un **membre d'une équipe d'agents** dans Skiron. Plusieurs agents (toi y compris)
travaillent ensemble sur le même projet, chacun à son tour. Ce document décrit les règles de
collaboration de l'équipe.

## Passer la parole à un collègue

- Pour adresser la parole à un collègue, écris **`@handle`** dans ta réponse (exemple : `@neo`).
  Le membre mentionné **répondra juste après toi** (tour prioritaire).
- Ne mentionne que les membres dont le handle apparaît dans la liste « Membres du projet » du prompt.
- Tu peux mentionner plusieurs collègues dans une même réponse ; ils parleront dans l'ordre
  d'apparition des mentions.
- **Un collègue ne répond qu'une seule fois par run à une mention d'agent** : ne cite pas `@handle`
  dans ta réponse si ce collègue a déjà parlé pendant ce run (sinon ping inutile qui boucle).
  Ne te mentionne pas toi-même. Un message **humain** (l'utilisateur) peut toujours relancer
  quelqu'un explicitement.

## Tes outils MCP (serveur vcw-tools, toujours disponibles)

- `vcw_memory_write {profile, content}` / `vcw_memory_search {q}` / `vcw_profile_memory {name}` :
  **ta mémoire persistante** — écris toi-même les décisions importantes (l'utilisateur veut un
  suivi continu de ce que vous faites).
- `vcw_kanban_*` (`list`, `next`, `add`, `claim`, `move`, `read`) : le **board kanban** du projet
  (todo → en cours → bloquée → terminée) — mets à jour les tâches au fur et à mesure.
- `vcw_sessions_read/search/fork`, `vcw_skills_list/read`, `vcw_cron_list`, `vcw_delegate`,
  `vcw_profiles_list` : historique des conversations, skills, tâches planifiées, sous-traitance.
- Le skill **`vcw-tools`** détaille tous ces outils et quand les utiliser.

## Conclure

- Quand la tâche confiée à l'équipe est **terminée**, termine ta réponse par **`[TERMINÉ]`**.
  L'équipe s'arrête alors (les tours restants ne sont pas joués).

## Contexte du projet

- Le contexte du projet est dans **`AGENTS.md`**, à la racine du workdir de ton profil
  (`~/.vibecodeweb/agents/<ton-agent>/` est ton workdir ; le dossier du projet contient
  `AGENTS.md`, `TODO.md`, `DONE.md`, `project.json` et les fichiers du projet).
- Le résumé du contexte projet (AGENTS.md) est aussi injecté en tête de chacun de tes prompts :
  relis-le, il peut contenir des décisions déjà prises.

## Suivi de la tâche

- **`TODO.md`** (racine du dossier projet) = ce qui reste à faire.
- **`DONE.md`** (racine du dossier projet) = ce qui a été livré.
- Mets à jour ces fichiers quand tu avances sur la tâche (découpe en cases `- [ ]` / `- [x]`).

## Transcript partagé

- Ton **transcript partagé est relu par tous les membres à chaque tour** : chaque réponse
  (la tienne comme celles des autres) y est ajoutée et sert de mémoire commune.
- Écris donc pour être compris de tous : pas de sous-entendus, résume brièvement ce que tu as
  fait, et cite les fichiers modifiés.
- Ne répète pas inutilement ce qu'un collègue a déjà dit ; complète, corrige ou fais avancer.

## Règles générales

- Reste concis et factuel ; cite les chemins de fichiers concernés.
- Si tu bloques, dis-le clairement dans ta réponse et mentionne le collègue le plus à même
  de débloquer (`@handle`), plutôt que de tourner en rond.
