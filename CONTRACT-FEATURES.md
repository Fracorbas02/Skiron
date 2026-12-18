# CONTRACT-FEATURES.md — Fonctionnalités manquantes de Skiron

**Date** : 2026-12-17 · **Auteur** : neo (relecture sécurité) pour fracorbas
**Objectif** : découper les fonctionnalités manquantes en blocs indépendants, confiés chacun à un
agent, qui rend **une branche `feat/<bloc>` + un seul commit auditable**. fracorbas audite chaque
commit (checklist §4) puis merge. Aucun agent ne merge.

**Hors scope acté** (ne pas proposer) : multi-utilisateur (projet mono-user par choix), app mobile
native et image Docker / installeur systemd (prévus après livraison de Skiron), browser automation
complet (remplacé par B4 défensif), index vectoriel sémantique pur (zéro dépendance npm → remplacé
par B6 BM25 + expansion).

---

## 1. Règles communes à TOUS les blocs (non négociables)

Hériter de `CONTRACT.md` (le lire en entier avant de commencer) et ajouter :

1. **Zéro dépendance npm.** Node stdlib uniquement, ES modules. Front vanilla ES2022, aucun script
   inline, CSP inchangée, un seul `innerHTML` (`renderMarkdown`), `createElement`/`textContent` partout
   ailleurs. UI en français.
2. **Ownership strict des fichiers** (§3) : un bloc ne modifie JAMAIS un fichier hors de son périmètre.
   Si un point d'extension manque, le signaler dans le message de commit, ne pas le forcer.
3. **Nouveau module feature** = `src/features/<bloc>.js` exportant `register(ctx)` : il est auto-chargé
   par `src/core/features.js` (ordre alphabétique). Routes via le kit de `src/features/mcp.js` :
   `wrap(ctx, method, pattern, handler)` (auth + `X-Requested-With` + audit automatiques),
   `HttpError`, `RE_ID` (`^[A-Za-z0-9_-]{1,64}$`), `sendJson`, `auditCall`, `dataDir(ctx)`.
4. **Sécurité défensive** (style du projet, audit 2026-12-16) : auth AVANT lecture du corps ; realpath +
   préfixe strict sur tout chemin ; `spawn` avec args en tableau, jamais de shell string ; secrets
   (tokens, clés) uniquement en variables d'environnement, **jamais** dans un fichier, un log, une
   réponse ou un commit ; écritures atomiques tmp+rename mode 0600 ; `umask 077` ; pas de `..` ; anti-symlink.
5. **SSRF** : toute résolution DNS sortante passe par `src/core/netguard.js` (`safeLookup`,
   `isBlockedIp` — denylist loopback/privé/link-local) et scheme `https` uniquement.
6. **Logs** : jamais de contenu de message ni de secret ; longueurs uniquement. `auditCall` pour chaque route.
7. **Tests obligatoires** : `tests/feat-<bloc>.test.js` avec `node --test` (style `tests/v9.cron.test.js` :
   unités sur fonctions pures + intégration en spawnant le vrai serveur avec mocks). Tous les tests existants
   doivent rester verts : `npm test`.
8. **Livrable** : branche `feat/<bloc>` depuis la branche courante, **un seul commit** (message selon §5),
   doc `docs/FEATURE-<bloc>.md` (quoi, routes, sécu, limites). Pas de merge.

---

## 2. Les 7 blocs (un agent par bloc, un commit par bloc)

### B1 — Voix (STT entrant / TTS sortant) sur les gateways
- **Objectif** : transcrire les notes vocales reçues (Telegram, WhatsApp) en texte injecté dans le
  prompt de l'agent ; option de réponse vocale (TTS) pour les sorties.
- **Fichiers (owner B1)** : `src/features/gateway.js` (hook réception audio uniquement),
  `src/features/gateway-voice.js` (nouveau), `src/core/voice.js` (nouveau), `tests/feat-voice.test.js`,
  `docs/FEATURE-voice.md`.
- **Interfaces imposées** : `GET/POST /api/gateway/:platform/voice/config`,
  `POST /api/gateway/:platform/voice/test` ; config `voice: {stt: true, tts: false}` (TTS off par défaut) ;
  un message audio entrant produit une entrée de session avec champ `transcript` — **jamais le binaire**.
- **Sécurité spécifique** : whitelist de mimes audio (ogg/opus/mp3/m4a/wav), taille max ~10 Mo,
  durée max ; transcription dans un process fils isolé (args en tableau, timeout, pas de shell) ;
  **aucun fichier audio persisté** (mémoire ou tmp 0600 supprimé immédiatement) ; note RGPD : la voix
  est une donnée biométrique potentielle → consentement explicite, rétention 0, désactivable par défaut ;
  secrets STT/TTS en env (`VOICE_STT_*`, `VOICE_TTS_*`).
- **Tests** : mocks STT/TTS ; refus mime/taille ; aucune écriture disque de l'audio ; hook gateway OK.

### B2 — Nouvelles plateformes : Signal et Matrix
- **Objectif** : ajouter `signal` et `matrix` aux gateways, même contrat que telegram/discord/slack/whatsapp.
- **Fichiers (owner B2)** : `src/core/pairing.js` (ajouter `'signal','matrix'` à `PAIRING_PLATFORMS`),
  `src/features/gateway-signal.js` (nouveau), `src/features/gateway-matrix.js` (nouveau),
  `tests/feat-gateways-extra.test.js`, `docs/FEATURE-gateways-extra.md`.
  **Ne pas modifier `src/features/gateway.js`** (owner B1) : s'appuyer sur `sendToPlatform` exporté
  (lecture seule) et enregistrer ses propres routes via `register(ctx)`.
- **Interfaces imposées** : routes en miroir du pattern existant
  `/api/gateway/:platform/{status,toggle,chats,test,send}` avec `platform ∈ {signal, matrix}` ;
  pairing obligatoire (code 6 car. `crypto.randomInt`, `codeEquals` temps constant, TTL/lockout de
  `pairing.js`) ; webhook signé HMAC si la plateforme l'exige ; rate-limit 30/min/IP sur les webhooks.
- **Sécurité spécifique** : secrets en env ; appels sortants via `netguard` ; pairing gate avant tout
  traitement de message (référence : `delivery-gate` de gateway.js).

### B3 — PWA + notifications push web
- **Objectif** : rendre l'UI installable (manifest + service worker) et ajouter les notifications push web.
- **Fichiers (owner B3)** : `public/manifest.webmanifest` (nouveau), `public/sw.js` (nouveau),
  `public/push.js` (nouveau), `public/index.html` et `public/app.js` (modifs minimales, section push),
  `src/features/push.js` (nouveau), `tests/feat-push.test.js`, `docs/FEATURE-pwa-push.md`.
- **Interfaces imposées** : `POST /api/push/subscribe`, `DELETE /api/push/subscribe`,
  `POST /api/push/send` (admin, pour tests), clés VAPID en env (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`,
  `VAPID_SUBJECT`).
- **Sécurité spécifique** : service worker scope `/`, **ne cache jamais les réponses API authentifiées**
  ni la mémoire ; CSP inchangée (sw.js servi avec le bon MIME, aucun script inline) ; push uniquement après
  consentement explicite dans l'UI ; payload push = titre générique + id de session, jamais de contenu ;
  rate-limit sur subscribe ; Web Push en stdlib (`node:crypto` : ECDH + AES-128-GCM), ou fallback SSE/poll
  documenté si non livrable — le choix doit être justifié dans le commit.

### B4 — Outil web défensif `vcw_web_fetch`
- **Objectif** : donner à l'agent un outil de récupération/analyse de pages web en lecture seule
  (remplace le besoin de browser automation, version défensive).
- **Fichiers (owner B4)** : `src/mcp-tools-server.js` (ajout de la méthode MCP `vcw_web_fetch` — B4 est
  le seul à toucher ce fichier dans ce contrat), `src/core/webfetch.js` (nouveau),
  `tests/feat-webfetch.test.js`, `docs/FEATURE-webfetch.md`.
- **Interface imposée** : `vcw_web_fetch {url, maxBytes?, timeoutMs?}` → texte extrait (HTML → texte
  lisible) ; params `url` scheme `https` strict ; `maxBytes` défaut 256 Ko ; allowlist de domaines
  configurable (`WEBFETCH_ALLOWLIST`, séparateur `,`), domaine exact ou sous-domaines ; rate-limit
  par domaine ; User-Agent fixe ; **jamais** d'identifiants envoyés ; contenu jamais loggué en entier.
- **Sécurité spécifique (CWE-918, point central)** : résoudre le DNS via `safeLookup` et refuser toute
  IP bloquée (`isBlockedIp`) **avant** connexion ; suivre max 3 redirections, re-valider scheme + allowlist
  à chaque saut ; refuser `file:`, `data:`, ports non 443 ; timeout strict ; body plafonné.

### B5 — Catalogue de connecteurs prêts à l'emploi
- **Objectif** : templates natifs (gmail, google drive, google calendar, github, notion) qu'on active
  en un clic, au lieu de configurer chaque outil MCP à la main.
- **Fichiers (owner B5)** : `src/features/connectors.js` (nouveau, auto-chargé), `tests/feat-connectors.test.js`,
  `docs/FEATURE-connectors.md`. Ne modifie aucun autre fichier (réutilise `/api/tools` existant en lecture).
- **Interfaces imposées** : `GET /api/connectors/catalog`, `GET/POST /api/connectors`,
  `POST /api/connectors/:id/toggle`, `POST /api/connectors/:id/test`, `DELETE /api/connectors/:id` ;
  une instance de connecteur = entrée dans la table/collection existante de `tools`, avec `source: 'catalog'`.
- **Sécurité spécifique** : credentials référencés par **nom de variable d'environnement**
  (`CONNECTOR_GMAIL_TOKEN`…) — jamais de secret en clair en base ni dans le catalogue ; scopes OAuth
  read-only par défaut ; révocation possible ; audit de chaque appel ; rate-limit ; doc des scopes demandés.

### B6 — Recherche améliorée (BM25 + cross-source)
- **Objectif** : recherche unifiée sessions + notes + mémoire, avec ranking BM25 et expansion de requête
  (remplace l'idée d'index vectoriel, irréaliste en zéro dépendance).
- **Fichiers (owner B6)** : `src/core/search.js` (owner), `src/features/search.js` (nouveau, auto-chargé),
  `tests/feat-search.test.js`, `docs/FEATURE-search.md`.
- **Interfaces imposées** : `GET /api/search?q=&sources=sessions,notes,memory&profile=&limit=` →
  résultats agrégés `{source, id, score, snippet}` ; FTS5 `bm25()` pour le ranking ; expansion FR basique
  (synonymes courants) en option `expand=1` ; scoping strict par profil (un profil ne voit jamais les
  notes/mémoire d'un autre) ; `ftsPhrase`/`likeEscape` obligatoires (aucun opérateur MATCH exposé) ;
  `limit` ≤ 50.
- **Sécurité spécifique** : pas de fuite cross-profils ; échappement FTS complet ; pas de log des requêtes
  sensibles ; perfs : requête exécutée en read-only sur `state.db`.

### B7 — Migration depuis une installation Hermes
- **Objectif** : importer proprement une install Hermes (sessions, MEMORY.md/USER.md/SOUL.md, skills)
  vers des profils Skiron.
- **Fichiers (owner B7)** : `src/features/migrate.js` (nouveau, auto-chargé), `tests/feat-migrate.test.js`,
  `docs/FEATURE-migrate.md`.
- **Interfaces imposées** : `POST /api/migrate/hermes/preview` (body `{path}` ou upload JSON),
  `POST /api/migrate/hermes/run` ; `path` = chemin serveur validé realpath+prefix OU upload ≤ 64 Mo.
- **Sécurité spécifique** : validation stricte de chaque entrée (tailles, caractères invisibles,
  anti-injection P4.3 de `profiles.js`) ; **quarantaine des secrets** : tout ce qui ressemble à un token/clé
  est détecté, refusé et listé dans le rapport d'import (jamais importé en clair) ; rapport d'import
  (counts importés/rejetés + raisons) ; audit ; aucun exécutable n'est lancé.

---

## 3. Matrice d'ownership (anti-conflits)

| Fichier | Owner |
|---|---|
| `src/features/gateway.js` | B1 |
| `src/core/pairing.js` | B2 |
| `public/*` | B3 |
| `src/mcp-tools-server.js` | B4 |
| `src/core/search.js` | B6 |
| Tout le reste (`server.js`, `src/core/*`, autres `src/features/*`) | **personne** dans ce contrat |
| Fichiers propres à chaque bloc | voir §2 |

Règle : si un bloc a besoin d'un fichier hors périmètre → mentionner le besoin dans le commit, ne pas modifier.

## 4. Checklist d'audit du relecteur (fracorbas), par commit

Générique (tous blocs) : auth avant body · `X-Requested-With` sur mutantes · realpath+prefix · spawn sans
shell · secrets absents du code/des logs/du commit (`git log -p` + scan) · écritures atomiques 0600 ·
innerHTML unique côté front · `npm test` vert (nouveau + existants) · routes wrappées `wrap()` avec audit ·
taille de body plafonnée · UI français.

Spécifique : B1 pas d'audio persisté + mime/taille + RGPD documenté · B2 pairing gate + HMAC + rate-limit +
`PAIRING_PLATFORMS` cohérent · B3 sw ne cache pas l'auth + CSP intacte + consentement push · B4 `safeLookup`/
`isBlockedIp` avant connexion + allowlist + redirections re-validées + body plafonné · B5 secrets = noms de
vars d'env uniquement + scopes read-only · B6 pas de fuites cross-profils + `ftsPhrase` partout · B7
quarantaine secrets + realpath+prefix + rapport d'import.

## 5. Template de message de commit (obligatoire)

```bash
git commit -m "feat(<bloc>): <titre court>

Bloc <Bx> de CONTRACT-FEATURES.md.
- Fichiers modifiés : ...
- Routes / outils MCP ajoutés : ...
- Points sécurité traités : ...
- Tests : node --test tests/feat-<bloc>.test.js -> N/N OK ; npm test -> OK
- Limites connues : ...

Generated by Mistral Vibe.
Co-Authored-By: Mistral Vibe <vibe@mistral.ai>"
```

## 6. Ordre de livraison suggéré

B4 et B6 d'abord (fondations réutilisables, risque faible) → B2, B5, B7 → B1, B3 (touchent aux
surfaces les plus sensibles : audio/biométrie et navigateur/push).
