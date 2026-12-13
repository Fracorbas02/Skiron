<p align="center">
  <img src="public/assets/voilier.png" alt="Skiron" width="128">
</p>

<h1 align="center">Skiron</h1>

<p align="center">
  Une interface web auto-hébergée pour piloter l'agent <b>Mistral Vibe</b> sur son propre serveur.<br>
  Chat, équipes d'agents, mémoire, tâches planifiées, messageries — depuis le navigateur.
</p>

<p align="center">
  <a href="https://docs.hexanibble.fr/docs/Skiron/"><b>Documentation</b></a> ·
  <a href="docs/DEPLOY.md">Déploiement</a> ·
  <a href="CONTRACT.md">Contrat technique</a>
</p>

---

## Pourquoi

J'utilise déjà `vibe` en ligne de commande sur mon serveur. Skiron lui donne une interface web
complète, sans rien ajouter à installer : **zéro dépendance npm**, uniquement la bibliothèque
standard de Node, et un serveur qui démarre avec `node server.js` sur un VPS nu.

## Ce que ça fait

- **Chat** : conversations avec l'agent en streaming, flux de pensée, fork, titres automatiques,
  recherche plein texte dans tout l'historique, export et import.
- **Équipes** : plusieurs agents (locaux `vibe` ou managés Mistral) travaillent ensemble sur une
  tâche et se passent la parole, avec le transcript en direct.
- **Projets** : un dossier partagé avec ses règles (`AGENTS.md`) et son suivi, sur lequel une
  équipe travaille.
- **Mémoire** : chaque profil d'agent a sa mémoire, son profil utilisateur et sa personnalité
  (SOUL), plus des notes ; l'agent apprend et range lui-même ce qui lui servira plus tard.
- **Agents et skills** : édition des agents locaux, agents managés via l'API Mistral, gestion
  et installation de skills.
- **Outils** : l'agent dispose d'outils natifs `vcw_*` (mémoire, kanban, sessions, délégation…)
  exposés par un serveur MCP, et vous pouvez lui en ajouter (`http` ou `command`).
- **Kanban et tâches planifiées** : des tableaux de tâches que l'agent pilote lui-même, et des
  prompts qui tournent sur un intervalle ou une expression cron.
- **Messageries** : Telegram, Discord, Slack et WhatsApp, chaque conversation reliée à une
  session, avec appairage obligatoire des contacts.
- **Administration** : connecteurs MCP, sauvegarde et restauration, statistiques, journal d'audit,
  et une CLI `vcw` pour tout faire depuis le terminal.

## Comment ça marche

```mermaid
flowchart LR
    U["Navigateur"] <-->|"HTTPS + SSE"| P["Reverse proxy TLS<br/>Caddy ou nginx"]
    P <-->|"127.0.0.1:8787"| S["server.js<br/>auth · API · orchestration"]
    G["Telegram · Discord<br/>Slack · WhatsApp"] <-->|"API des plateformes"| S
    S -->|"lance"| V["vibe CLI<br/>ACP ou headless"]
    V <-->|"MCP stdio"| M["mcp-tools-server.js<br/>outils vcw_*"]
    S -->|"HTTPS"| A["API Mistral<br/>agents managés"]
    S --> D[("data/<br/>state.db · audit.log")]
    M --> D
```

Le serveur n'écoute qu'en local. Il lance `vibe` pour chaque run et relaie sa sortie au navigateur
en temps réel (SSE). L'agent accède à la mémoire, au kanban et à l'historique via les outils `vcw_*`
du serveur MCP. Les secrets (token, clé Mistral) ne quittent jamais le serveur.

### Une équipe au travail

Les agents d'une équipe parlent à tour de rôle. Pour passer la main à un collègue, un agent termine
sa réponse par `→ @nom` ; pour clore le travail, par `[TERMINÉ]`.

```mermaid
sequenceDiagram
    actor Vous
    participant O as Skiron
    participant J as Joe
    participant N as Neo
    Vous->>O: Tâche de l'équipe
    O->>J: Tour 1
    J-->>O: Réponse, puis « → @Neo »
    O->>N: Tour 2
    N-->>O: Réponse, puis « → @Joe »
    O->>J: Tour 3
    J-->>O: Réponse, puis « [TERMINÉ] »
    O-->>Vous: Transcript complet
```

## ⚠️ La règle d'or

Skiron pilote un agent qui **exécute du code sur votre serveur**. Quiconque a le token d'accès a
la main sur la machine : **traitez-le comme un mot de passe root**. Il en va de même pour la clé
API Mistral, si vous en configurez une.

En production : écoute sur `127.0.0.1` uniquement, reverse proxy TLS obligatoire, aucun port
applicatif ouvert sur Internet. Suivez [docs/DEPLOY.md](docs/DEPLOY.md) à la lettre.

## Démarrage rapide

**Prérequis** : Node.js **22.13 ou plus récent** (jusqu'à la 24), et le CLI
[`vibe`](https://github.com/mistralai/mistral-vibe) installé et configuré pour l'utilisateur
qui lance le serveur.

```bash
git clone https://github.com/Fracorbas02/Skiron.git && cd Skiron
cp .env.example .env
# Dans .env, définir au minimum VIBECODEWEB_TOKEN (16 caractères ou plus) :
#   VIBECODEWEB_TOKEN=$(openssl rand -base64 32)
chmod 600 .env
npm start
```

Ouvrez ensuite <http://127.0.0.1:8787> et connectez-vous avec le token. Le serveur refuse de
démarrer sans token.

La clé `MISTRAL_API_KEY` est **optionnelle** : sans elle, tout fonctionne sauf les agents managés
Mistral. Toutes les variables sont décrites dans [`.env.example`](.env.example).

### CLI

```bash
export VIBECODEWEB_TOKEN=...
node bin/vcw.js health
node bin/vcw.js run "Résume les tâches en cours du kanban"
```

## Documentation

La documentation complète est sur **[docs.hexanibble.fr/docs/Skiron](https://docs.hexanibble.fr/docs/Skiron/)** :

| Page | Contenu |
| --- | --- |
| [Architecture](https://docs.hexanibble.fr/docs/Skiron/architecture) | Fonctionnement interne, pont vers `vibe`, arborescence |
| [Interface web](https://docs.hexanibble.fr/docs/Skiron/interface-web) | Chaque vue de l'interface |
| [CLI `vcw`](https://docs.hexanibble.fr/docs/Skiron/cli-vcw) | Toutes les commandes du terminal |
| [API HTTP](https://docs.hexanibble.fr/docs/Skiron/api) | Authentification, routes, erreurs |
| [Outils MCP](https://docs.hexanibble.fr/docs/Skiron/outils-mcp) | Outils `vcw_*` et outils personnalisés |
| [Sécurité](https://docs.hexanibble.fr/docs/Skiron/securite) | Modèle de menace et défenses |

Dans le dépôt :

- [docs/DEPLOY.md](docs/DEPLOY.md) : déploiement sur un VPS, à lire avant toute mise en production.
- [CONTRACT.md](CONTRACT.md) : le contrat technique de référence (routes, sécurité, variables
  d'environnement, historique des évolutions).
- [`deploy/`](deploy/) : exemples Caddy, nginx et service systemd.

## Développement

```bash
npm test
```

Les tests utilisent de faux binaires `vibe` : ils ne lancent aucun vrai agent et ne consomment
aucun crédit.

```
server.js              point d'entrée HTTP
src/core/              socle : config, auth, stockage, pont vibe, SSE
src/features/          fonctionnalités : équipes, mémoire, gateway, kanban, cron…
src/mcp-tools-server.js  serveur MCP des outils vcw_*
public/                interface web (HTML, CSS, JS sans framework)
bin/vcw.js             CLI
skills/                skills fournis aux agents
tests/                 suite de tests (node --test)
```

## Licence

Skiron est distribué sous licence [MIT](LICENSE). Les polices de `public/fonts/` (Big Shoulders
Display, Hanken Grotesk, JetBrains Mono) sont sous [SIL Open Font License 1.1](public/fonts/OFL.txt).
