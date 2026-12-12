# DEPLOY.md — Déploiement défensif de VibeCodeWeb sur un VPS

> **Pourquoi ce guide est aussi strict** : VibeCodeWeb n'est pas une application web ordinaire.
> Son interface pilote le CLI `vibe`, un **agent qui exécute du code sur le serveur** (fichiers,
> commandes, outils MCP). Si l'interface est exposée à Internet et que le token fuite, un
> attaquant obtient une **exécution de code arbitraire sur le VPS**. Tout ce guide part de ce
> principe :
>
> - le port applicatif **8787 ne doit JAMAIS être ouvert sur Internet** (l'app bind `127.0.0.1`) ;
> - l'accès passe **obligatoirement par un reverse proxy TLS** sur 443 (Caddy ou nginx) ;
> - le token est un secret root : fichier `0600`, rotation régulière, jamais dans git ni dans les logs ;
> - **depuis la v3, la clé API Mistral (`MISTRAL_API_KEY`) est un second secret root** : elle est
>   détenue par le serveur et pilote l'API Studio du compte Mistral (agents managés, connecteurs
>   OAuth Gmail/Drive/GitHub…, crédits API) — clé **dédiée à ce service, scopes minimaux**,
>   fichier `0600`, jamais logguée, jamais transmise au navigateur, rotation régulière (§3.1, §8) ;
> - **depuis la v4, `data/tools.json` (mode 0600) contient les définitions des outils
>   personnalisés, dont les headers peuvent embarquer des clés API** : même régime que les
>   secrets — gitignoré via `data/`, jamais loggué, sauvegardé chiffré (§10) ; le pont MCP
>   « vibecodeweb-tools » lancé par vibe le lit via `VIBECODEWEB_DATA_DIR` (§0, §12) ;
> - le service tourne sous un **utilisateur dédié sans shell**, sandboxé par systemd.
>
> En développement local, `cp .env.example .env` + `node server.js` suffit. Ce document décrit la
> **production**.

## Sommaire

0. Topologie de référence · 1. Prérequis · 2. Utilisateur dédié et répertoires ·
3. Fichier d'environnement `/etc/vibecodeweb/env` (token + clé API Mistral, §3.1 agents managés) ·
4. Service systemd ·
5. Reverse proxy TLS (obligatoire) · 6. Pare-feu · 7. Alternative : aucun port ouvert ·
8. Rotation des secrets (token UI + clé API Mistral) · 9. fail2ban sur les 401 ·
10. Mises à jour et sauvegardes ·
11. Monitoring · 12. Checklist post-déploiement · 13. Réponse à incident

---

## 0. Topologie de référence

```
Internet ── :443 (TLS) ──▶ VPS ┌──────────────────┐   ┌────────────────────────────┐
                                │ Caddy ou nginx   │──▶│ server.js  127.0.0.1:8787  │──┬─ spawn (args tableau) ─▶ vibe CLI
  navigateur ◀── SSE ──────────│ (reverse proxy)  │   │ token UI + audit + sandbox │  │                          (agents locaux, exécute
                                └──────────────────┘   └────────────────────────────┘  │                          des outils sur le VPS)
                                                                                       │ egress HTTPS :443 sortant
                                                                                       ▼  Bearer MISTRAL_API_KEY
                                                                        data/ = /var/lib/vibecodeweb   api.mistral.ai (Studio API) :
                                                                        sessions.json, teams.json,      /v1/agents, /v1/agents/completions,
                                                                        tools.json (v4, 0600),          /v1/connectors  ← la clé ne quitte
                                                                        audit.log, runs/<runId>/        JAMAIS le serveur
                                                                        ~/.vibe (config, MCP, agents)

Pare-feu (ufw) : 22/tcp (SSH) + 443/tcp (HTTPS) ouverts — RIEN d'autre. 8787 : jamais.
Le VPS a aussi besoin d'un **egress 443 sortant** vers api.mistral.ai (agents managés, v3) :
vérifiez que votre hébergeur ne bloque pas la sortie 443.
Alternative : aucun port applicatif exposé → tunnel SSH ou VPN (§7).
```

> **v4 — pont MCP des outils personnalisés** : la config vibe de l'utilisateur de service
> (`~vibecodeweb/.vibe/config.toml`, section `[[mcp_servers]]`) enregistre un serveur MCP stdio
> « **vibecodeweb-tools** » : `vibe` lance `node /opt/vibecodeweb/src/mcp-tools-server.js`, qui lit
> **`$VIBECODEWEB_DATA_DIR/tools.json`** (ici `/var/lib/vibecodeweb/tools.json`, mode 0600) et
> expose les outils à vibe sous les noms `vcw_<name>`. **Aucun réglage systemd supplémentaire
> n'est nécessaire** : `ReadWritePaths=/var/lib/vibecodeweb` couvre déjà le dataDir, et
> `/opt/vibecodeweb` en lecture seule suffit pour lire le code du pont (`ProtectSystem=strict`).
> Note : vibe 3.x ne charge plus les tools Python de `~/.vibe/tools/` (déprécié, warning au
> démarrage) — **MCP est le point d'extension supporté**.

---

## 1. Prérequis

Sur un VPS Debian/Ubuntu LTS à jour, avec un nom de domaine dont les enregistrements **A/AAAA
pointent vers l'IP du VPS** (ex. `vibe.example.com`) :

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y ufw fail2ban git curl ca-certificates
```

- **Node.js >= 20** installé système-wide, binaire accessible en `/usr/bin/node` :
  `node -v` doit afficher `v20.x` ou supérieur (l'unité systemd utilise `/usr/bin/node`).
- **CLI `vibe` installé et configuré** (voir §2) : `vibe --version` fonctionne pour l'utilisateur de
  service, et la clé API Mistral est renseignée.
- **Clé API Mistral dédiée (v3, optionnelle)** pour les agents managés et équipes mixtes : à créer
  dans la **console Mistral** (Studio) avec les scopes **agents/connecteurs strictement nécessaires**
  — procédure et mise en garde en §3.1. Sans elle, l'app démarre quand même (chat `vibe`, équipes
  100 % locales) mais les fonctions Mistral renvoient `503 no_mistral_key`.
- **Caddy** (recommandé — TLS automatique) : `sudo apt install caddy`, **ou** **nginx + certbot** :
  `sudo apt install -y nginx certbot python3-certbot-nginx`.

---

## 2. Utilisateur dédié et répertoires

**Pourquoi un utilisateur dédié** : si l'interface est compromise, le processus compromis tourne
sous un compte sans shell (`/usr/sbin/nologin`), sans mot de passe, avec un sandbox systemd — le
« rayon d'explosion » est limité à ce compte, pas à root.

```bash
# Utilisateur système dédié, avec home (le CLI vibe y écrit ~/.vibe), sans shell
sudo useradd --system --create-home --shell /usr/sbin/nologin vibecodeweb

# Arborescence
sudo mkdir -p /opt/vibecodeweb /var/lib/vibecodeweb /srv/projects /etc/vibecodeweb
sudo chmod 750 /etc/vibecodeweb

# Copie du projet en lecture seule pour le service (root:root, non modifiable)
sudo cp -r /chemin/vers/VibeCodeWeb/. /opt/vibecodeweb/
sudo chown -R root:root /opt/vibecodeweb
sudo find /opt/vibecodeweb -type d -exec chmod 755 {} +
sudo find /opt/vibecodeweb -type f -exec chmod 644 {} +

# Données applicatives : seules écritures autorisées au service (avec sa home)
sudo chown vibecodeweb:vibecodeweb /var/lib/vibecodeweb
sudo chmod 700 /var/lib/vibecodeweb

# Projets gérés par l'agent (workdirs autorisés)
sudo chown vibecodeweb:vibecodeweb /srv/projects
sudo chmod 750 /srv/projects
```

**Installer/configurer le CLI vibe pour cet utilisateur** (et pas pour root) : suivez la procédure
officielle d'installation de Vibe en tant que `vibecodeweb`, puis renseignez la **clé API Mistral**
— soit dans la configuration de vibe (`sudo -u vibecodeweb vibe …`, fichier `~/.vibe/config.toml`
**chmod 600**), soit via une variable d'environnement déclarée dans `/etc/vibecodeweb/env` (§3,
le service transmet son environnement au processus `vibe`, contrat §6). Vérifications :

```bash
sudo -u vibecodeweb vibe --version
sudo -u vibecodeweb bash -c 'ls -l ~/.vibe/config.toml'    # doit être en 0600
# Test réel (consomme un peu de crédit API) :
sudo -u vibecodeweb vibe -p "réponds juste OK" --max-turns 1
```

> **Pourquoi** : l'UI gère les serveurs MCP et les agents de **ce** `~/.vibe` (contrat §4) — c'est
> la configuration de l'utilisateur de service qui compte, pas celle de root.
>
> **v3 — deux clés possibles, bien les distinguer** : le CLI `vibe` s'authentifie avec la clé de
> `~/.vibe/config.toml` **ou** avec `MISTRAL_API_KEY` si cette variable est dans l'environnement du
> service (les processus `vibe` spawnés héritent de l'env du serveur, contrat §6). Pour les
> **agents managés**, l'application accepte `MISTRAL_API_KEY` **ou** `VIBECODEWEB_MISTRAL_API_KEY`.
> Si vous voulez que le CLI garde sa propre clé et que l'app en ait une autre, définissez
> **uniquement** `VIBECODEWEB_MISTRAL_API_KEY` dans `/etc/vibecodeweb/env` (§3) ; un
> `MISTRAL_API_KEY` « nu » serait hérité par le CLI, qui s'authentifierait aussi avec.

---

## 3. Fichier d'environnement `/etc/vibecodeweb/env`

**Pourquoi un fichier hors du projet** : les secrets (token d'accès UI **et** clé API Mistral, v3)
ne doivent jamais traîner dans le dépôt, dans un `docker-compose`, dans l'historique shell ou dans
`ps`. systemd lit ce fichier **en root** avant de céder les privilèges à `vibecodeweb` :
`root:root` + `0600` le rend lisible uniquement par root.

```bash
sudo install -o root -g root -m 0600 /dev/null /etc/vibecodeweb/env
sudoedit /etc/vibecodeweb/env    # ou sudo nano /etc/vibecodeweb/env
```

Contenu (adapter) :

```bash
# --- Obligatoire : token d'accès (>= 16 caractères) -------------------------
# Générer d'abord : openssl rand -base64 32   →  chaîne de 44 caractères
VIBECODEWEB_TOKEN=__COLLER_ICI_LE_RESULTAT_DE_openssl_rand_base64_32__

# --- Bind : laisser les défauts, ne JAMAIS exposer directement ---------------
VIBECODEWEB_HOST=127.0.0.1        # défaut — l'app n'écoute que sur localhost
VIBECODEWEB_PORT=8787             # défaut — ne JAMAIS ouvrir ce port (voir §6)

# --- Données et répertoires autorisés ----------------------------------------
VIBECODEWEB_DATA_DIR=/var/lib/vibecodeweb   # aussi lu par le pont MCP « vibecodeweb-tools » (v4)
                                             # lancé par vibe (env hérité, contrat §6) : il y lit
                                             # tools.json (0600) — définitions des outils vcw_*
VIBECODEWEB_ALLOWED_DIRS=/srv/projects     # workdirs autorisés pour l'agent (realpath, ':' séparés)

# --- Reverse proxy TLS de confiance devant l'app ------------------------------
# L'app pose alors le flag Secure sur le cookie (contrat §5.3). Ne l'activer
# QUE si le proxy (Caddy/nginx) est devant et pose lui-même X-Forwarded-Proto.
VIBECODEWEB_TRUST_PROXY=true

# --- Optionnels ---------------------------------------------------------------
# VIBECODEWEB_SESSION_TTL_SEC=43200
# VIBECODEWEB_RUN_TIMEOUT_SEC=900
# VIBECODEWEB_MAX_TURNS=25

# --- v3 : agents managés Mistral (OPTIONNEL) -----------------------------------
# Clé API Mistral détenue par le SERVEUR : elle pilote l'API Studio du compte
# (POST/GET/DELETE /v1/agents, POST /v1/agents/completions, GET /v1/connectors).
#   Sans elle : l'app DÉMARRE normalement, mais GET /api/mistral/status →
#   {"configured":false} et toute mutation /api/mistral/* → 503 {"error":"no_mistral_key"}
#   (idem pour les sessions kind:"mistral" et les membres d'équipe mistral).
#   Clé DÉDIÉE à ce service, scopes agents/connecteurs minimaux (§3.1) — JAMAIS logguée.
#   Préférer VIBECODEWEB_MISTRAL_API_KEY si le CLI vibe doit garder sa propre clé dans
#   ~/.vibe/config.toml : un MISTRAL_API_KEY "nu" est hérité par les processus vibe
#   spawnés (contrat §6, env hérité) et le CLI s'authentifierait aussi avec.
# MISTRAL_API_KEY=...
# ou VIBECODEWEB_MISTRAL_API_KEY=...
# Base de l'API Studio — tous les appels y partent UNIQUEMENT (défaut, surchargeable
# pour tests/mock) :
# VIBECODEWEB_MISTRAL_API_BASE=https://api.mistral.ai
```

```bash
sudo chmod 600 /etc/vibecodeweb/env
sudo ls -l /etc/vibecodeweb/env    # → -rw------- 1 root root
```

> L'application **refuse de démarrer** si `VIBECODEWEB_TOKEN` manque ou fait moins de 16 caractères
> (exit 1 + message explicite, contrat §5.1) : un déploiement sans token est impossible.

### 3.1 Agents managés Mistral — créer une clé API dédiée (v3)

**Pourquoi une clé dédiée à scopes minimaux** : la clé posée côté serveur pilote l'**API Studio du
compte Mistral** — créer/supprimer des agents, lister les connecteurs, lancer des completions
(consommation de **crédits API**). Or l'environnement d'un process est lisible par son propriétaire :
un agent `vibe` compromis (tournant sous `vibecodeweb`) peut lire l'env du serveur. La clé est donc
exposée par construction en cas de compromission de l'interface. Conséquences :

- **jamais votre clé personnelle** : créez dans la console Mistral une clé **dédiée à VibeCodeWeb** ;
- **scopes strictement nécessaires** : agents + connecteurs uniquement — **pas** de scope
  admin/facturation ; la consommation de crédits reste ainsi isolée et surveillable ;
- **rotation régulière** (§8) et **surveillance des crédits** dans la console Studio (une clé qui
  fuite se voit à la consommation anormale).

**Procédure** :

```bash
# 1) Console Mistral (console.mistral.ai) → "API keys" → créer une clé "vibecodeweb"
#    en cochant UNIQUEMENT les scopes agents/connectors nécessaires.
# 2) La coller dans /etc/vibecodeweb/env (0600 root:root) :
#      VIBECODEWEB_MISTRAL_API_KEY=...     # préféré : le CLI garde sa propre clé de ~/.vibe
#    ou MISTRAL_API_KEY=...                # alors héritée aussi par le CLI vibe (contrat §6)
# 3) sudo systemctl restart vibecodeweb
# 4) Vérifier (auth UI requise) :
curl -s -H "Authorization: Bearer $VIBECODEWEB_TOKEN" http://127.0.0.1:8787/api/mistral/status
#    → {"configured":true,"base":"https://api.mistral.ai"}
```

**Connecteurs OAuth (Gmail, Drive, GitHub…) : ils se configurent côté Studio, PAS sur le VPS**.
Vous (ou les utilisateurs du compte) vous connectez en OAuth dans la console Mistral ; le VPS ne
voit que des **ids de connecteurs**. L'UI les lit via `GET /api/mistral/connectors` et les attache
aux agents managés à la création (`connectorIds` → `tools:[{type:"connector",connectorId}]`).
Aucun secret OAuth n'est donc stocké sur le VPS — seulement la clé API.

**Sans clé (digression utile)** : ne renseignez rien. L'app démarre, le chat `vibe`, les équipes
100 % locales et MCP fonctionnent ; `GET /api/mistral/status` → `{"configured":false,...}` et toute
mutation `/api/mistral/*` → `503 {"error":"no_mistral_key"}` (contrat §12.4). C'est le
comportement attendu, pas un bug.

**Transport et confinement de la clé (contrat §12.4)** : appels UNIQUEMENT vers
`VIBECODEWEB_MISTRAL_API_BASE` (défaut `https://api.mistral.ai`, HTTPS) avec
`Authorization: Bearer <clé>`, timeout 120 s, ids validés `^[A-Za-z0-9_-]{1,64}$` ; la clé n'est
**jamais logguée** (longueurs au plus) et **ne transite jamais vers le navigateur** — le serveur
fait les appels Studio en egress et le front ne reçoit que des listes d'agents/connecteurs et des
réponses normalisées. Chaque appel mutant est audité (`data/audit.log`).

---

## 4. Service systemd

Installer l'unité fournie (`deploy/vibecodeweb.service`) :

```bash
sudo install -m 0644 deploy/vibecodeweb.service /etc/systemd/system/vibecodeweb.service
sudo systemctl daemon-reload
sudo systemctl enable --now vibecodeweb
sudo systemctl status vibecodeweb --no-pager
sudo journalctl -u vibecodeweb -n 50 --no-pager
```

Vérifications immédiates :

```bash
# 1) Le port n'écoute QUE sur localhost
sudo ss -ltnp | grep 8787          # → 127.0.0.1:8787  (PAS 0.0.0.0)

# 2) Health local OK, API protégée
curl -s http://127.0.0.1:8787/api/health     # → {"ok":true}
curl -s http://127.0.0.1:8787/api/meta       # → 401 {"error":"unauthorized"}
```

**Ce que fait l'unité** (voir commentaires dans `deploy/vibecodeweb.service`) :
`User/Group=vibecodeweb`, `WorkingDirectory=/opt/vibecodeweb`,
`EnvironmentFile=-/etc/vibecodeweb/env` (**0600 root:root** : `VIBECODEWEB_TOKEN` obligatoire +
`MISTRAL_API_KEY`/`VIBECODEWEB_MISTRAL_API_KEY` optionnel v3 — agents managés, §3.1),
`ExecStart=/usr/bin/node server.js`, `Restart=on-failure`, et un sandbox : `NoNewPrivileges=true`,
`PrivateTmp=true`, `ProtectSystem=strict` (tout le système en lecture seule sauf
`ReadWritePaths=/var/lib/vibecodeweb /home/vibecodeweb` — le dataDir inclut `tools.json` (v4, 0600),
lu par le pont MCP `node src/mcp-tools-server.js` que **vibe** lance : `ReadWritePaths` le couvre
déjà, et `/opt` en lecture seule suffit pour lire le code du pont, donc **aucun réglage en plus**),
`ProtectHome=read-only`, `CapabilityBoundingSet=` vide, `LimitNOFILE=65536`, `UMask=0027`.

> **Pourquoi** : même en cas de compromission de l'interface (qui pilote un agent exécutant du
> code), le processus ne peut ni modifier le code applicatif (`/opt` en lecture seule), ni écrire
> hors de ses données, ni charger de module noyau, ni obtenir de nouvelles capacités.

---

## 5. Reverse proxy TLS — OBLIGATOIRE

**Pourquoi** : le token (Bearer), le cookie de session et **le contenu des conversations** avec
l'agent transitent entre le navigateur et le VPS. En clair (HTTP), n'importe qui sur le chemin les
intercepte. De plus, le flag `Secure` du cookie n'est posé que si la requête est vue en HTTPS
(contrat §5.3, via `X-Forwarded-Proto` + `VIBECODEWEB_TRUST_PROXY=true`). Enfin, le proxy sur 443
permet de garder 8787 fermé : l'app n'est joignable que depuis le VPS.

### Option A — Caddy (recommandé : TLS automatique Let's Encrypt)

```bash
sudo apt install -y caddy
sudo cp deploy/Caddyfile.example /etc/caddy/Caddyfile
sudo sed -i 's/vibe\.example\.com/VOTRE_DOMAINE/g' /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -s https://VOTRE_DOMAINE/api/health    # → {"ok":true}
```

`deploy/Caddyfile.example` : site HTTPS → `reverse_proxy 127.0.0.1:8787`, `encode gzip zstd`, et
pour la SSE (`/api/sessions/*/stream` **et** `/api/teams/*/stream` — équipes v3)
`flush_interval -1` + `read_buffer 0` + timeouts à 0
(**sans flush immédiat, le chat semblerait « bloqué » jusqu'à la fin du run**).

### Option B — nginx + certbot

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo cp deploy/nginx-site.conf.example /etc/nginx/sites-available/vibecodeweb.conf
sudo sed -i 's/vibe\.example\.com/VOTRE_DOMAINE/g' /etc/nginx/sites-available/vibecodeweb.conf
sudo ln -s /etc/nginx/sites-available/vibecodeweb.conf /etc/nginx/sites-enabled/
sudo certbot --nginx -d VOTRE_DOMAINE          # émet les certificats et renseigne le bloc ssl
sudo nginx -t && sudo systemctl reload nginx
curl -s https://VOTRE_DOMAINE/api/health       # → {"ok":true}
```

`deploy/nginx-site.conf.example` : `listen 443 ssl`, `proxy_pass http://127.0.0.1:8787` (upstream
avec `keepalive`), `proxy_set_header X-Forwarded-Proto $scheme` (indispensable pour le flag
`Secure`), `proxy_http_version 1.1` + `proxy_buffering off` + `proxy_read_timeout 3600s` pour la
SSE (`/api/sessions/:id/stream` **et** `/api/teams/:id/stream` — équipes v3 ; le buffering est
désactivé au niveau serveur, donc toutes les routes SSE en bénéficient), des `location` dédiées
pour les routes à gros corps (tableau ci-dessous), `client_max_body_size 1m` partout ailleurs
(contrat §4), et `limit_req` 5 r/m sur `/api/login` → 429.

**Plafonds de corps (`client_max_body_size`)** — chaque `location` dédiée est alignée sur le
`maxBody` de la route côté serveur (`src/core/httpd.js`, `server.js`,
`src/features/backup.js`, `src/features/teams.js`) :

| Route | Plafond serveur (`maxBody`) | Plafond nginx |
|---|---|---|
| `POST /api/sessions/:id/messages` (collage d'images : 8 × 10 Mio encodés + marge JSON) | 84 Mio | `90m` |
| `POST /api/backup/restore` (bundle de backup) | 64 Mio | `64m` |
| `POST /api/sessions/import` (import de session) | 4 Mio | `4m` |
| `POST /api/sessions/:id/attachments` (pièce jointe de session) | 2 Mio | `4m` |
| `POST /api/teams/:id/messages` (message d'équipe avec pièces jointes) | 4 Mio | `4m` |
| **toute autre route** | 1 Mio (défaut) | `1m` |

> **Garder `client_max_body_size` à `1m` partout ailleurs** : c'est la protection DoS côté
> proxy (faille **S5** de l'audit — `docs/AUDIT-2026-12-12.md` §2 : le corps est lu AVANT
> l'authentification côté app, donc sans plafond nginx bas, un client non authentifié peut
> faire bufferiser des dizaines de Mio en RAM par requête via les routes à plafond haut).
> Ne monter un plafond que sur les routes du tableau, au plus juste.

> Ne servir l'app qu'en HTTPS. Ne jamais désactiver TLS « provisoirement » : le token circule
> à chaque requête.

---

## 6. Pare-feu

**Pourquoi** : la seule ligne de défense réseau. L'app écoute sur `127.0.0.1`, donc 8787 n'a
**aucune raison** d'être ouvert — et toute ouverture de 8787 = exposition directe d'une interface
qui exécute du code sur le serveur.

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp       # SSH (clé uniquement — voir ci-dessous)
sudo ufw allow 443/tcp      # HTTPS (reverse proxy)
# sudo ufw allow 80/tcp     # UNIQUEMENT le temps d'un défi ACME HTTP-01, puis le refermer :
#                           # Caddy utilise de préférence le défi TLS-ALPN sur 443.
# INTERDIT : sudo ufw allow 8787   ← ne JAMAIS exécuter ceci
sudo ufw enable
sudo ufw status verbose
```

**Egress (v3)** : les agents managés appellent `api.mistral.ai` en **HTTPS sortant depuis le VPS**
(`:443` sortant, `ufw default allow outgoing` le couvre). Vérifiez juste que votre hébergeur ne
bloque pas la sortie 443 ; aucune règle entrante n'est à ouvrir pour cela.

Vérification **depuis une autre machine que le VPS** (pas depuis le VPS lui-même) :

```bash
curl -m 5 http://IP_DU_VPS:8787/api/health    # doit échouer (timeout / connexion refusée)
sudo nmap -p 22,80,443,8787 IP_DU_VPS          # 8787 doit apparaître closed/filtered
```

Et sur le VPS : `sudo ss -ltnp` ne doit montrer 8787 **que** sur `127.0.0.1`.

**Durcissement SSH rapide** (22 est ouvert) : dans `/etc/ssh/sshd_config`,
`PermitRootLogin no`, `PasswordAuthentication no`, puis `sudo systemctl reload sshd`.
Accès par clé uniquement.

---

## 7. Alternative : aucun port applicatif exposé

Si vous ne voulez **aucun** port ouvert supplémentaire (ni 443 pour l'app), deux options :

### 7a. Tunnel SSH (le plus simple)

Depuis votre machine locale :

```bash
ssh -N -L 8787:127.0.0.1:8787 VOTRE_USER_SSH@IP_DU_VPS
# puis navigateur sur http://127.0.0.1:8787
```

Le trafic passe dans le tunnel SSH (chiffré de bout en bout). Notes :
- le cookie n'a pas le flag `Secure` (socket local non TLS), mais le canal est chiffré par SSH ;
- l'accès n'est possible que depuis la machine qui ouvre le tunnel ;
- le pare-feu du VPS n'ouvre **rien** de plus (22 suffit).

### 7b. VPN (WireGuard)

Installer WireGuard sur le VPS et sur votre poste ; l'interface VPN a son propre réseau
(ex. `10.66.0.0/24`). Deux variantes :

- **variante simple** : garder l'app sur `127.0.0.1` et utiliser un forward local
  (`ssh -L` comme en 7a, ou `socat` côté client) ;
- **variante directe** : binder l'app sur l'IP de l'interface VPN uniquement
  (`VIBECODEWEB_HOST=10.66.0.1` dans `/etc/vibecodeweb/env`, puis `systemctl restart vibecodeweb`)
  et n'autoriser 8787 **que sur cette interface** :
  `sudo ufw allow in on wg0 to any port 8787` — **jamais** `ufw allow 8787` tout court.

> Dans tous les cas : 8787 ne doit rester joignable que depuis localhost, le tunnel SSH, ou le
> réseau VPN — jamais depuis Internet.

---

## 8. Rotation des secrets (token UI + clé API Mistral)

Deux secrets vivent dans `/etc/vibecodeweb/env` : le **token d'accès UI** et, depuis la v3, la
**clé API Mistral** (`MISTRAL_API_KEY`/`VIBECODEWEB_MISTRAL_API_KEY`). Faites tourner les deux
régulièrement (ex. tous les 90 jours) et **immédiatement** en cas de doute.

### 8a. Token d'accès UI (`VIBECODEWEB_TOKEN`)

```bash
NEW_TOKEN=$(openssl rand -base64 32)
sudo sed -i "s|^VIBECODEWEB_TOKEN=.*|VIBECODEWEB_TOKEN=${NEW_TOKEN}|" /etc/vibecodeweb/env
sudo chmod 600 /etc/vibecodeweb/env
sudo systemctl restart vibecodeweb
sudo systemctl status vibecodeweb --no-pager
# Communiquer le nouveau token hors-bande (gestionnaire de secrets, pas par email/chat en clair)
```

**Pourquoi c'est efficace** : la clé de signature HMAC du cookie `vcw_session` est `SHA256(token)`
(contrat §5.3) — changer le token **invalide immédiatement tous les cookies existants** et tous les
anciens Bearer. Aucun redémarrage client nécessaire.

Générer un token fort : `openssl rand -base64 32` (44 caractères). Longueur minimale acceptée : 16.

### 8b. Clé API Mistral (`MISTRAL_API_KEY` / `VIBECODEWEB_MISTRAL_API_KEY`)

```bash
# 1) Console Mistral → API keys : RÉVOQUER l'ancienne clé "vibecodeweb" (effet immédiat,
#    même sans redémarrer le service), puis en créer une nouvelle (mêmes scopes minimaux, §3.1).
# 2) Mettre à jour /etc/vibecodeweb/env (0600 root:root), ex. :
sudo sed -i "s|^VIBECODEWEB_MISTRAL_API_KEY=.*|VIBECODEWEB_MISTRAL_API_KEY=${NEW_MISTRAL_KEY}|" /etc/vibecodeweb/env
sudo chmod 600 /etc/vibecodeweb/env
# 3) Redémarrer et vérifier :
sudo systemctl restart vibecodeweb
curl -s -H "Authorization: Bearer $VIBECODEWEB_TOKEN" http://127.0.0.1:8787/api/mistral/status
#    → {"configured":true,"base":"https://api.mistral.ai"}
```

**Pourquoi les deux** : le token protège l'interface (et donc l'exécution de code sur le VPS) ;
la clé Mistral protège le **compte Mistral** (agents managés, connecteurs OAuth, crédits API).
En cas d'incident, **révoquez d'abord la clé côté console Mistral** (révocation instantanée, ne
dépend pas du VPS) puis renouvelez-la dans l'env ; renouvelez le token ensuite (§8a).

---

## 9. fail2ban sur les 401

L'app rate-limite déjà le login (5 tentatives / 60 s / IP → `429`, contrat §5.5) et audite chaque
échec dans `data/audit.log`. fail2ban ajoute un **bannissement au pare-feu** contre le brute force
distribué (plusieurs IP) :

`/etc/fail2ban/filter.d/vibecodeweb.conf` (avec nginx ; adapter le format de log) :

```ini
[Definition]
failregex = ^<HOST> -.*"POST /api/login HTTP/[^"]+" 401
ignoreregex =
```

`/etc/fail2ban/jail.d/vibecodeweb.local` :

```ini
[vibecodeweb]
enabled  = true
port     = http,https
filter   = vibecodeweb
logpath  = /var/log/nginx/vibecodeweb.access.log
maxretry = 10
findtime = 600
bantime  = 3600
backend  = auto
```

Avec **Caddy** (logs JSON dans le journal) : `backend = systemd` + `journalmatch =
_SYSTEMD_UNIT=caddy.service` dans la jail, ou configurez un fichier de log dans le Caddyfile
(bloc `log { output file … }` commenté dans `deploy/Caddyfile.example`).

```bash
sudo systemctl restart fail2ban
sudo fail2ban-client status vibecodeweb
sudo fail2ban-client set vibecodeweb banip 203.0.113.42   # ban manuel si besoin
```

---

## 10. Mises à jour et sauvegardes

- **Système** : activer les mises à jour de sécurité automatiques
  (`sudo apt install -y unattended-upgrades`, configuration par défaut = security only), puis
  `sudo reboot` si un noyau a été mis à jour.
- **Node.js** : suivre la branche LTS (>= 20) via votre gestionnaire de paquets, puis
  `sudo systemctl restart vibecodeweb`.
- **VibeCodeWeb** : `cd /opt/vibecodeweb && sudo git pull && sudo systemctl restart vibecodeweb`,
  puis vérifier `curl -s http://127.0.0.1:8787/api/health` → `{"ok":true}`.
- **CLI vibe** : mettre à jour selon sa procédure officielle, en tant que `vibecodeweb`.
- **Sauvegardes chiffrées, hors du VPS** (rsync vers un stockage chiffré) :
  - `/var/lib/vibecodeweb/` (`data/`) : **historique des conversations et exports de runs — très
    sensible** ; depuis la v4, **`tools.json` (mode 0600)** y figure aussi : définitions des
    outils personnalisés `vcw_*`, dont les **headers peuvent contenir des clés API** — traiter ce
    fichier comme un secret (sauvegarde chiffrée uniquement, jamais de commit, ne jamais exporter
    ni coller son contenu en clair) ;
  - `/etc/vibecodeweb/env` : contient les **deux secrets** (token UI `VIBECODEWEB_TOKEN` +
    clé API Mistral v3) — sauvegarder chiffré, ou mieux : les régénérer depuis la console Mistral
    et un gestionnaire de secrets plutôt que de restaurer le fichier ;
  - `~vibecodeweb/.vibe/` : configuration MCP/agents (éventuellement la clé du CLI, en 0600).
  - Ne **jamais** committer `.env` ni `data/` : c'est le rôle de `.gitignore`.
- **Rotation des logs** (`data/audit.log` grossit) — `/etc/logrotate.d/vibecodeweb` :

```
/var/lib/vibecodeweb/audit.log {
    weekly
    rotate 12
    compress
    missingok
    notifempty
    create 0640 vibecodeweb vibecodeweb
}
```

---

## 11. Monitoring

```bash
# Service
sudo systemctl status vibecodeweb --no-pager
sudo journalctl -u vibecodeweb -f                 # logs temps réel
sudo journalctl -u vibecodeweb -p err --since "24 hours ago"   # erreurs uniquement

# Test de résilience : tuer le process, systemd le relance (Restart=on-failure)
sudo pkill -f "node server.js"; sleep 6; sudo systemctl is-active vibecodeweb   # → active

# Audit applicatif (contrat §5.10) : une ligne JSON par action
sudo tail -f /var/lib/vibecodeweb/audit.log | jq .
# champs : {ts, ip, action, target, status} — jamais de token ni de contenu de message
# Alerte à mettre en place : pics de action=login status=401, ou actions depuis une IP inconnue.

# Health check externe (ne révèle rien de sensible) — cron / uptimeRobot :
curl -fsS https://VOTRE_DOMAINE/api/health        # → {"ok":true}

# Espace disque : data/runs/<runId>/ (exports vibe) peut grossir
sudo du -sh /var/lib/vibecodeweb && df -h /
```

---

## 12. Checklist post-déploiement

```bash
# Réseau
[ ] sudo ss -ltnp | grep 8787            → 127.0.0.1:8787 UNIQUEMENT
[ ] depuis l'extérieur : curl -m 5 http://IP_VPS:8787  → échoue
[ ] nmap -p 8787 IP_VPS depuis l'extérieur               → closed/filtered
[ ] sudo ufw status                     → 22/tcp + 443/tcp ouverts, tout le reste deny incoming

# Application (en local sur le VPS)
[ ] curl -s http://127.0.0.1:8787/api/health            → {"ok":true}
[ ] curl -s http://127.0.0.1:8787/api/meta              → 401 {"error":"unauthorized"}
[ ] toutes les autres routes /api sans auth            → 401 (sauf /api/health et /api/login)

# v3 — agents managés Mistral (si la clé est déployée, §3.1)
[ ] curl -s -H "Authorization: Bearer $VIBECODEWEB_TOKEN" http://127.0.0.1:8787/api/mistral/status
#      → {"configured":true,"base":"https://api.mistral.ai"}   (sans clé : configured:false, et
#        toute mutation /api/mistral/* → 503 {"error":"no_mistral_key"} — comportement normal)
[ ] GET /api/mistral/agents et GET /api/mistral/connectors (avec auth) → 200, listes Studio
[ ] la clé Mistral n'apparaît dans AUCUN log : sudo journalctl -u vibecodeweb | grep -c "MISTRAL_API_KEY=..." → 0
#    (vérifier qu'aucune ligne de log ne contient la valeur de la clé)

# v4 — outils personnalisés (pont MCP « vibecodeweb-tools »)
[ ] curl -s -H "Authorization: Bearer $VIBECODEWEB_TOKEN" http://127.0.0.1:8787/api/tools
#      → 200 {"tools":[...]}   (liste des outils, headers masqués)
[ ] POST /api/tools/install (avec X-Requested-With: vibecodeweb) → ok, et le REJOUER → toujours ok
#      (idempotent : « vibecodeweb-tools » n'est enregistré qu'une seule fois)
[ ] GET /api/mcp (auth) → « vibecodeweb-tools » présent UNE SEULE FOIS, transport stdio,
#      command = node + /opt/vibecodeweb/src/mcp-tools-server.js
[ ] test du pont MCP à la main (tools/list en NDJSON) :
#      echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
#        | sudo -u vibecodeweb VIBECODEWEB_DATA_DIR=/var/lib/vibecodeweb \
#            node /opt/vibecodeweb/src/mcp-tools-server.js
#      → une ligne NDJSON de réponse, outils nommés vcw_<name> (tools enabled uniquement)
[ ] ls -l /var/lib/vibecodeweb/tools.json → -rw------- (0600) ; couvert par data/ dans .gitignore
[ ] aucun secret en clair dans les templates d'outils (URL/body/commande) : les clés sont
#      UNIQUEMENT dans les headers de tools.json, jamais logguées

# Application (via le proxy TLS, depuis l'extérieur)
[ ] curl -s https://VOTRE_DOMAINE/api/health           → {"ok":true}
[ ] curl -sk https://VOTRE_DOMAINE/api/meta             → 401
[ ] 6 POST /api/login faux en < 60 s depuis une même IP → le 6ème = 429 (rate-limit 5/60s)
[ ] POST /api/sessions sans X-Requested-With: vibecodeweb → refusé (anti-CSRF)
[ ] curl -sI https://VOTRE_DOMAINE/                     → CSP, X-Frame-Options: DENY,
      X-Content-Type-Options: nosniff, Referrer-Policy, Permissions-Policy présents
[ ] Set-Cookie vcw_session                              → HttpOnly; SameSite=Strict; Secure; Path=/
[ ] TLS : protocoles TLSv1.2+ uniquement (testeur SSL Labs → A)

# Secrets et fichiers
[ ] ls -l /etc/vibecodeweb/env          → -rw------- root:root (0600) — contient VIBECODEWEB_TOKEN
      ET (v3) MISTRAL_API_KEY ou VIBECODEWEB_MISTRAL_API_KEY
[ ] .gitignore contient bien data/ (donc tools.json, v4) et .env ; aucun secret dans git ni dans les logs
[ ] aucun secret en clair dans ce dépôt : `grep -R "VIBECODEWEB_TOKEN=" .` et
      `grep -R "MISTRAL_API_KEY=" .` ne doivent montrer que des placeholders (.env.example,
      cette doc) — jamais une vraie valeur de token ni de clé API Mistral

# Service
[ ] sudo systemctl is-enabled vibecodeweb  → enabled
[ ] sudo systemctl is-active vibecodeweb   → active
[ ] test de crash : kill du process → systemd relance (Restart=on-failure)
[ ] sudo tail /var/lib/vibecodeweb/audit.log → des lignes JSON apparaissent après un login
```

---

## 13. Réponse à incident (token, clé API Mistral ou session compromis)

1. **Révoquer immédiatement les DEUX secrets** :
   - console Mistral → API keys : **révoquer la clé VibeCodeWeb** (effet immédiat, ne dépend pas
     du VPS), puis la renouveler dans `/etc/vibecodeweb/env` + `systemctl restart vibecodeweb` (§8b) ;
   - nouveau token + `systemctl restart vibecodeweb` (§8a) — invalide tous les cookies et Bearer
     existants.
2. **Enquêter** : `sudo journalctl -u vibecodeweb -p err --since "72 hours ago"` et surtout
   `sudo jq 'select(.action=="login" and .status!=200)' /var/lib/vibecodeweb/audit.log` :
   quelles IP, quelles actions (`sessions.create`, `messages.send` = runs exécutés,
   `mistral.*` = appels API Studio effectués avec la clé), quand.
3. **Évaluer l'impact** : lister les sessions récentes (`GET /api/sessions` avec le nouveau token)
   et inspecter `data/runs/<runId>/` pour voir ce que l'agent a exécuté ; côté compte Mistral :
   vérifier dans la console Studio quels agents/completions ont été créés ou consommés avec la clé.
4. **Bannir** : `sudo fail2ban-client set vibecodeweb banip <IP>`.
5. **Changer les secrets exposés** par l'agent sur le VPS (clés API dans l'environnement, dans
   `~/.vibe`, dans les projets de `/srv/projects`) — et déconnecter les connecteurs OAuth compromis
   côté console Mistral. Si des **outils personnalisés** (`/var/lib/vibecodeweb/tools.json`, v4)
   ont des **headers contenant des clés API**, révoquez ces clés également.
6. **Post-mortem** : comment le secret a-t-il fuité (log, dépôt, capture d'écran, `ps`, env du
   process lisible par l'utilisateur de service ?) — resserrer en conséquence (0600, .gitignore,
   rotation, clé Mistral dédiée à scopes minimaux, 2FA partout ailleurs).

---

*Voir aussi : [README.md](../README.md) (mise en route rapide) et [CONTRACT.md](../CONTRACT.md) (§5
sécurité, §7 variables d'environnement). Les exemples de configuration sont dans
[`deploy/vibecodeweb.service`](../deploy/vibecodeweb.service),
[`deploy/Caddyfile.example`](../deploy/Caddyfile.example) et
[`deploy/nginx-site.conf.example`](../deploy/nginx-site.conf.example).*
