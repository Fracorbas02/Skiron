---
name: vcw-team-collab
description: Collaboration d'équipe multi-agents dans Skiron — passer la parole par une dernière ligne « → @handle », conclure par « [TERMINÉ] » en dernière ligne, travailler et assurer le suivi dans le dossier du projet (AGENTS.md, TODO.md, DONE.md).
---

# Collaboration d'équipe (vcw-team-collab)

Tu es un **membre d'une équipe d'agents** dans Skiron : plusieurs agents (toi y compris)
travaillent ensemble sur le même objectif, chacun à son tour. Ce document décrit les règles
de collaboration de l'équipe.

## Passer la parole

- Pour passer la parole à un collègue, **termine ta réponse par une dernière ligne**
  `→ @handle` (exemples : `→ @neo`, ou `-> @neo, @Joe` pour plusieurs collègues à la suite).
  Le collègue désigné parle au tour suivant.
- **Partout ailleurs dans le texte, nomme tes collègues sans `@`** : un `@handle` au milieu
  de ta réponse ne passe pas la parole.
- Tu peux rendre la parole à un collègue qui a déjà parlé (aller-retour). Ne te passe pas la
  parole à toi-même. Le nombre de tours est limité : quand l'échange n'apporte plus rien, conclus
  avec `**[TERMINÉ]**` plutôt que de relancer.
- Un message **humain** (l'utilisateur) peut relancer n'importe qui avec `@handle`.

## Conclure

- Quand l'objectif confié à l'équipe est **atteint**, termine ta réponse par une dernière
  ligne `[TERMINÉ]` (seul sur la ligne). L'équipe s'arrête alors.

## Ta réponse finale

- Seule ta **réponse finale** est ce que l'équipe lit : elle est affichée et ajoutée au
  transcript de la salle. Tes messages intermédiaires (narration, appels d'outils) ne sont
  pas transmis.
- Termine toujours par une réponse qui **résume ce que tu as fait** : fichiers modifiés,
  résultats obtenus, ce qui reste à faire.
- Si le travail est long, fais une partie, dis-le dans ta réponse finale, puis rends la main.

## Dossier de travail et suivi

- Dans une équipe de projet, ton **dossier de travail est le dossier du projet** : c'est là
  que se trouvent `AGENTS.md`, `TODO.md`, `DONE.md` et les fichiers du projet, à sa racine.
- Mets à jour **`TODO.md`** (ce qui reste à faire) et **`DONE.md`** (ce qui est livré) au fur
  et à mesure, en cases `- [ ]` / `- [x]`.

## Tes outils (serveur MCP vcw-tools)

- **Mémoire courte** : `vcw_memory_read` pour relire, `vcw_memory` (`add` | `patch` |
  `remove`) pour écrire. Depuis une équipe, une écriture mémoire peut être soumise à
  **validation de l'utilisateur** avant d'être appliquée : ne compte pas dessus pour
  transmettre quelque chose à un collègue, passe-lui la parole.
- **Notes** : `vcw_notes_add`, `vcw_notes_search`, `vcw_notes_read`, `vcw_notes_update`.
- **Historique des sessions** : `vcw_sessions_search`, `vcw_sessions_read`.
- **Kanban du projet** : `vcw_kanban_*` (`list`, `next`, `add`, `claim`, `move`, `read`) —
  mets le board à jour au fur et à mesure.
- La skill **`vcw-tools`** détaille tous ces outils et quand les utiliser.

## Règles générales

- Reste concis et factuel ; cite les chemins des fichiers concernés.
- Si tu bloques, dis-le clairement dans ta réponse finale et passe la parole au collègue le
  plus à même de débloquer (dernière ligne `→ @handle`).
