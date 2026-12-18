# FEATURE-voice — Voix (STT/TTS) sur les gateways (bloc B1)

Transcription (**STT**) des notes vocales entrantes (Telegram, WhatsApp) en texte injecté dans
le prompt de l'agent, et pipeline de synthèse (**TTS**) pour les réponses sortantes.
Livré par le bloc B1 de `CONTRACT-FEATURES.md` : `src/core/voice.js` (nouveau),
`src/features/gateway-voice.js` (nouveau), hook réception audio dans `src/features/gateway.js`,
tests `tests/feat-voice.test.js`.

## Principe directeur : l'audio ne touche JAMAIS le disque

Le binaire audio circule **en mémoire** (Buffer) et est passé au process fils de transcription
par **stdin** (pipe) ; le transcript est lu sur **stdout**. Aucun fichier temporaire, aucun
fichier dans le workdir de la session, rien à supprimer. Seule la **transcription** est
conservée : dans une entrée de session (champ `transcript`) et dans le prompt du run.
**Jamais le binaire**, jamais dans les logs ni dans l'audit (longueurs uniquement).

## RGPD — la voix est une donnée biométrique potentielle

- **Désactivée par défaut** : config `voice: { stt: false, tts: false }` pour chaque plateforme.
  L'activation est un **consentement explicite** de l'administrateur via
  `POST /api/gateway/:platform/voice/config` (et réversible à tout moment).
- **Rétention 0** sur l'audio : aucun binaire persisté (voir ci-dessus).
- Un message vocal reçu alors que le STT est désactivé est **ignoré** (audité
  `gateway.voice.ignored`), avec une notice envoyée **une fois par room** ; **aucune session
  n'est créée** et il n'y a **jamais de repli** en pièce jointe §29 (qui écrirait le binaire
  dans le workdir) — fail-closed.
- Le transcript n'apparaît que dans l'entrée de session et le prompt du run — pas dans
  `audit.log` (qui ne contient que `len:N`).

## Routes (kit `mcp.js` : auth + CSRF `X-Requested-With` + audit)

`:platform` ∈ `telegram|discord|slack|whatsapp` (404 sinon).

| Route | Corps | Réponse |
|---|---|---|
| `GET /api/gateway/:platform/voice/config` | — | `200 { platform, voice:{stt,tts}, capabilities:{stt,tts}, ready:{stt,tts}, limits:{maxBytes,maxDurationSec,mimes} }` |
| `POST /api/gateway/:platform/voice/config` | `{voice:{stt?,tts?}}` (ou à plat `{stt?,tts?}`), booléens uniquement | `200 { platform, voice:{stt,tts} }` — persisté dans `data/gateway-voice.json` (0600, atomique tmp+rename) ; 400 si invalide |
| `POST /api/gateway/:platform/voice/test` | `{audioBase64, mime}` → test STT ; `{text}` → test TTS | STT : `200 {ok, kind:'stt', transcript, mime, durationMs}` ; TTS : `200 {ok, kind:'tts', bytes, mime, durationMs}` (métadonnées seules, jamais l'audio) ; 400/413/404/503 selon le cas |

- `capabilities` = pipelines configurés côté env ; `ready` = config **et** pipeline (ce qui
  gouverne le comportement automatique). La route de **test** est un diagnostic admin du
  pipeline : elle ne dépend pas des flags `stt`/`tts` de la plateforme.
- `POST .../voice/test` accepte un corps jusqu'à **15 Mio** (`maxBody` dédié) pour transporter
  un audio base64 de 10 Mo ; le binaire décodé est re-contrôlé au plafond voix (413 `too_large`).
- Codes d'erreur voix mappés : `bad_mime`/`too_long`/`empty` → 400 `bad_request`,
  `too_large` → 413 `too_large`, `not_configured` → 503 `not_configured`,
  `timeout`/`failed` → 502 `voice_failed`.

## Flux entrant (hook réception audio dans `gateway.js`)

1. **Détection** : Telegram `message.voice` / `message.audio` (poll `getUpdates`) et WhatsApp
   `type:'audio'` avec drapeau `ptt`/`voice` (webhook) produisent un descripteur
   `inc.voice = { mime, durationSec, download() }`. Les autres audio WhatsApp (fichiers
   musicaux) restent des pièces jointes §29. Discord/Slack : pas de hook de réception vocale.
2. **`handleIncoming`** (après les gates H2 / utilisateur / pairing) : si `ctx.voice` (posé par
   `gateway-voice.js`) indique STT non prêt → ignoré + audité + notice une fois, **sans**
   `ensureRoom` (aucune session créée). Sinon `ensureRoom` + `enqueue` du descripteur vocal.
3. **`drain`** (jamais dans `handleIncoming` : le webhook WhatsApp doit répondre 200 avant tout
   téléchargement — pattern F11(d)) : `ctx.voice.processIncoming` →
   - refus **précoce** sans téléchargement : mime hors whitelist (`bad_mime`), durée au-delà du
     plafond (`too_long`) ;
   - téléchargement **en mémoire** via le `download()` de la plateforme (httpBuffer, plafond
     20 Mo, netguard SSRF inchangé) ;
   - contraintes complètes : whitelist mime, taille max, durée max (`checkAudioConstraints`) ;
   - **transcription dans un process fils isolé** (voir ci-dessous) ;
   - **entrée de session** appendée via `ctx.store.appendEntry` :
     `{ type:'voice', role:'user', text:'[message vocal] <transcript>', transcript, mime,
        durationSec, gateway, ts }` — le champ `transcript` est le contrat B1 ;
   - texte injecté dans le prompt du run : `[message vocal] <transcript>` (préfixé de la
     légende éventuelle) ; audit `gateway.voice.transcribed` avec `len:N` uniquement.
   - en cas de refus/échec : audit (`gateway.voice.refused` / `gateway.voice.error`) + notice à
     la room, aucun run, et la file continue (drain suivant planifié).
   - `msg.voice` est mis à `null` après traitement : pas de double transcription si le message
     est remis en file sur 409 (conflit de run).

## Process fils isolé (STT/TTS) — `src/core/voice.js`

- **Protocole STT** : `VOICE_STT_CMD` + `VOICE_STT_ARGS` (tableau d'args, split espaces —
  jamais de shell) ; le fils lit l'audio sur **stdin**, écrit le transcript UTF-8 sur **stdout**,
  exit 0 = succès. Variables d'env passées au fils : `VOICE_AUDIO_MIME`, `VOICE_STT_LANG`
  (défaut `fr`), `VOICE_STT_API_KEY` si définie.
- **Protocole TTS** : `VOICE_TTS_CMD` + `VOICE_TTS_ARGS` ; le fils lit le texte sur **stdin**,
  écrit l'audio sur **stdout**. Env fils : `VOICE_TTS_MIME` (défaut `audio/mpeg`),
  `VOICE_TTS_API_KEY` si définie.
- **Sécurité du spawn** : args en **tableau** (`shell:false`), **timeout** (défaut 60 s,
  borné [1 s, 300 s], SIGKILL au-delà), captures stdout/stderr **plafonnées** (256 Kio STT,
  12 Mio TTS, 8 Kio stderr), transcript tronqué à 20 000 car., texte TTS borné à 4 096 car.
- **Env du fils minimal et épinglé** (`voiceChildEnv`) : `PATH` figé
  (`VIBECODEWEB_CHILD_PATH` ou `/usr/local/bin:/usr/bin:/bin`, anti PATH-hijack), `HOME`,
  `LANG` + les seules variables `VOICE_*` nécessaires. **Jamais une copie de `process.env`** :
  aucun secret du serveur (token Skiron, tokens bots, clé Mistral) ne fuit vers le process de
  transcription.
- **Secrets** uniquement en env : `VOICE_STT_API_KEY`, `VOICE_TTS_API_KEY`. Ces noms contiennent
  « KEY » → `sanitizedChildEnv` (`src/core/config.js`) les retire **déjà** de l'env des process
  fils vibe (filtre générique `/TOKEN|KEY|SECRET|…/i`) — aucun changement de `config.js` requis.
  Jamais de secret dans un fichier, un log, une réponse ou un commit.

## Variables d'environnement

| Var | Défaut | Rôle |
|---|---|---|
| `VOICE_STT_CMD` | absent | commande du process fils de transcription (absent → STT non configuré) |
| `VOICE_STT_ARGS` | `''` | args du fils STT (split espaces → tableau, jamais de shell) |
| `VOICE_STT_TIMEOUT_SEC` | `60` | timeout STT (borné [1, 300]) |
| `VOICE_STT_API_KEY` | absent | secret transmis au fils STT (env fils uniquement) |
| `VOICE_STT_LANG` | `fr` | indice de langue passé au fils STT |
| `VOICE_TTS_CMD` | absent | commande du process fils de synthèse |
| `VOICE_TTS_ARGS` | `''` | args du fils TTS |
| `VOICE_TTS_TIMEOUT_SEC` | `60` | timeout TTS (borné [1, 300]) |
| `VOICE_TTS_API_KEY` | absent | secret transmis au fils TTS |
| `VOICE_TTS_MIME` | `audio/mpeg` | mime de sortie TTS (whitelist sinon repli `audio/mpeg`) |
| `VOICE_MAX_AUDIO_BYTES` | `10485760` (~10 Mo) | plafond de taille audio entrant (borné [1, 25 Mo]) |
| `VOICE_MAX_DURATION_SEC` | `300` | plafond de durée audio entrant (borné [1, 3600]) |

Whitelist de mimes entrants (paramètres `;…` retirés, casse ignorée) : **ogg/opus**
(`audio/ogg`, `audio/opus`, `application/ogg`…), **mp3** (`audio/mpeg`, `audio/mp3`…),
**m4a** (`audio/mp4`, `audio/m4a`…), **wav** (`audio/wav`, `audio/x-wav`…).

## Persistance

`data/gateway-voice.json` (0600, écriture atomique tmp+rename, même pattern que
`gateway.json`) : `{ <platform>: { stt: bool, tts: bool } }` pour les 4 plateformes.
Lua en lecture : booléens stricts uniquement, plateformes inconnues ignorées, défauts
désactivés. Aucun audio, aucun transcript n'y figure.

## Audit

Actions : `gateway.voice.config` (plateforme), `gateway.voice.test` (plateforme),
`gateway.voice.transcribed` (`len:N`), `gateway.voice.ignored` (`stt-disabled` /
`not-configured`), `gateway.voice.refused` (`bad_mime` / `too_large` / `too_long`),
`gateway.voice.error` (code), `gateway.voice.dropped` (`hook-missing`, fail-closed côté
gateway.js). Cibles = `platform:roomId` ou plateforme. **Jamais de contenu, jamais de
transcript, jamais de secret.**

## Limites connues (hors périmètre B1, signalées au commit)

1. **Envoi de réponses vocales (TTS) non câblé** : le pipeline de synthèse existe (config +
   route de test), mais `gateway.js` n'envoie pas d'audio sortant — le périmètre B1 y est
   limité au « hook réception audio uniquement ». Il faudrait des méthodes `sendVoice` par
   plateforme (Telegram `sendVoice` multipart, WhatsApp upload média) dans `gateway.js`.
2. **Discord/Slack** : config voice possible (routes génériques) mais **inerte** — pas de hook
   de réception vocale câblé pour ces plateformes.
3. **Une seule voix par message** : un message portant à la fois du texte, des PJ §29 et un
   vocal n'est pas prévu (les plateformes concernées n'émettent pas ce mélange).
4. Le transcript est injecté dans le prompt avec le marqueur `[message vocal]` — l'agent sait
   ainsi qu'il s'agit d'une transcription (peut contenir des erreurs de reconnaissance).

## Tests

`env -u LD_LIBRARY_PATH node --test tests/feat-voice.test.js` :
- unitaire : whitelist mimes, contraintes, pipelines d'env, patch de config, base64 strict,
  normalisation d'état ;
- process fils réels (hermétiques, tmp) : transcript, timeout, échec, transcript vide, env fils
  minimal (aucun secret du serveur), **cwd strictement inchangé** (aucune écriture disque) ;
- intégration (vrai serveur + mocks Telegram/Graph + faux vibe + faux STT/TTS) : routes
  (défauts RGPD, validations, auth/CSRF, persistance 0600), vocal désactivé ignoré sans session
  + notice une fois, happy path Telegram (entrée `{transcript}` + prompt + réponse + audit sans
  contenu), refus mime/taille/durée (dont refus précoce sans téléchargement), note vocale
  WhatsApp de bout en bout, route de test STT/TTS, aucun fichier audio sur le disque.
