/**
 * src/features/gateway.js — Gateway messagerie façon Hermes (Telegram + Discord), auto-chargée.
 *
 * Le serveur SORT vers les API des plateformes en polling — **aucun webhook entrant**, donc
 * compatible avec le déploiement contractuel (bind 127.0.0.1 + reverse proxy TLS) :
 *
 *   Telegram : TELEGRAM_BOT_TOKEN, VIBECODEWEB_TELEGRAM_API_BASE (défaut https://api.telegram.org),
 *              getUpdates?offset=… puis sendMessage.
 *   Discord  : DISCORD_BOT_TOKEN, VIBECODEWEB_DISCORD_API_BASE (défaut https://discord.com/api/v10),
 *              VIBECODEWEB_DISCORD_CHANNELS (CSV d'ids de salons, optionnel — sinon découverte des
 *              salons texte des guilds via /users/@me/guilds + /guilds/<id>/channels, cachée 60 s) ;
 *              messages lues via GET /channels/<id>/messages?after=<snowflake> (snowflakes comparés
 *              en BigInt), réponses via POST /channels/<id>/messages. Les messages de bots sont ignorés.
 *   Slack    : SLACK_BOT_TOKEN (xoxb-…), VIBECODEWEB_SLACK_API_BASE (défaut https://slack.com/api),
 *              VIBECODEWEB_SLACK_CHANNELS (CSV d'ids, optionnel — sinon conversations.list des salons
 *              du bot, cachée 60 s) ; historique via GET /conversations.history?channel=<id>&oldest=<ts>
 *              (ts comparés lexicographiquement), mentions <@U…> retirées, bots ignorés, réponses via
 *              POST /chat.postMessage.
 *   Commun   : VIBECODEWEB_GATEWAY_POLL_SEC (défaut 5, min 1, max 3600).
 *
 * Chaque « room » (chat Telegram / salon Discord) est mappée vers une session Skiron (créée auto
 * « <platform>: <label> », workdir = homeDir, session.gateway = platform) : un message entrant lance
 * un run vibe sur la session (file d'attente par room si un run est actif) ; à la fin du run (hook
 * vibe.onRunFinished), la dernière réponse assistant est renvoyée à la room. Les sessions restent des
 * sessions normales : visibles/resumables/exportables dans l'UI.
 *
 * Persistance : data/gateway.json (0600, atomique) — { telegram:{enabled,lastUpdateId,chats},
 * discord:{enabled,lastMessageId,chats}, slack:{enabled,lastTs,chats} },
 * chats = { "<roomId>": { sessionId, title, createdAt } }.
 * AUCUN contenu de message ni token n'est jamais loggué/audité (longueurs uniquement).
 *
 * Routes (kit mcp.js : auth + CSRF + audit), :platform ∈ telegram|discord|slack :
 *   GET    /api/gateway/status                        → { telegram:{…}, discord:{…} }
 *   POST   /api/gateway/:platform/toggle  {enabled}   → { <platform>:{…} }  (503 si non configuré)
 *   GET    /api/gateway/:platform/chats               → { chats:[{ chatId, sessionId, title, createdAt }] }
 *   POST   /api/gateway/:platform/chats  {chatId, sessionId?, label?} → 201 { chat }
 *   DELETE /api/gateway/:platform/chats/:chatId       → { ok:true } (unlink ; la session est conservée)
 *   POST   /api/gateway/:platform/test   {chatId, text, label?} → 202 { enqueued:true, queueDepth }
 *   POST   /api/gateway/:platform/send   {chatId, text} → 200 { ok:true } (push direct, sans run ; 503 si
 *        la plateforme n'est pas configurée)
 *
 * Sécurité des entrants (audit v8/security-hardening) :
 *   - H2 : VIBECODEWEB_GATEWAY_ALLOWED_CHATS = CSV "platform:roomId,..." (ex. "telegram:-1001234,discord:123456789").
 *     Définie non vide → tout message entrant (poll Telegram/Discord/Slack + webhook WhatsApp) venant d'une room
 *     hors liste est ignoré (warn sans contenu ; pas de ensureRoom, pas de run, pas de réponse, pas de commande bot) ;
 *     vide → toutes les rooms sont acceptées + warning au démarrage « gateway ouverte à toutes les rooms ».
 *   - M8 (DoS) : file par room plafonnée à 5 (au-delà le plus ancien est jeté + warn) ; min 3 s entre deux runs
 *     d'une même room (drain différé par timer) ; webhook WhatsApp rate-limité par IP en mémoire (30 req/min → 429).
 *   - S5b (résidu relecteur verify-S5) : le POST webhook est enregistré avec { public:true, maxBody:256 KiB,
 *     preBody } — le hook preBody du core (httpd.js) exécute AVANT toute lecture du corps les checks qui
 *     n'en ont pas besoin (rate-limit M8 429 → secret de path 403 → B5 404 → plateforme non configurée 503 →
 *     app secret requis absent 403 fail-closed) : un POST avec mauvais secret de path reçoit son 403 sans
 *     que son corps (jusqu'à 1 Mio annoncé) soit lu/bufferisé ; au-delà de 256 KiB → 413 après ces checks.
 *   - N5 : un id de room WhatsApp en « …@g.us » est un GROUPE → isPrivate=false (les DM restent isPrivate=true) :
 *     avec dmOnly, un groupe non approuvé est refusé SILENCIEUSEMENT (pas d'ack), un DM reçoit l'ack.
 *   - B5 : webhook WhatsApp → 404 si la plateforme est désactivée (gateway.json whatsapp.enabled === false).
 *   - M7 : si VIBECODEWEB_WHATSAPP_APP_SECRET est défini, le POST webhook exige un header
 *     X-Hub-Signature-256: sha256=<HMAC-SHA256(body)> valide (comparaison en temps constant). Le core
 *     (httpd.js, S8) conserve le Buffer brut du corps dans req.rawBody AVANT JSON.parse → le HMAC est
 *     calculé sur ces octets exacts (Meta échappe « é » et « \/ » : une re-sérialisation ne redonnerait
 *     pas les octets signés). Fail-closed : app secret défini + rawBody absent → 403.
 *
 * Addendum v9 §48.2 — Pairing & ACL façon Hermes (`allow_all_users:false` + pairing) :
 *   - data/pairing.json (0600, atomique) = { migrated, config:{allowAllUsers,pairingRequired,dmOnly},
 *     pending:{…}, approved:{…} } — helpers purs dans src/core/pairing.js.
 *   - Migration au boot (S1b) : si !migrated, seuls les chats PRIVÉS (DM) déjà connus de gateway.json
 *     passent en approved (by "migration") ; les groupes/salons historiquement mappés passent en
 *     PENDING (jamais approuvés automatiquement) + warning au boot invitant à ré-approuver.
 *   - Barrière : message entrant d'un chat NON approuvé, si pairingRequired && !allowAllUsers &&
 *     (dmOnly ? chat privé : tout chat) → on enregistre/met à jour pending (code 6 car. alphanum, affiché
 *     dans l'UI admin, JAMAIS loggué), on répond UNE fois « Message bien reçu — en attente d'approbation… »
 *     et AUCUN run n'est lancé (pas de ensureRoom, pas de commande bot). VIBECODEWEB_PAIRING=0 désactive.
 *   - Routes : GET /api/pairing ; PATCH /api/pairing/config ; POST /api/pairing/approve {platform,chatId}
 *     (+ message de bienvenue au chat) ; POST /api/pairing/reject ; DELETE /api/pairing/approved/:platform/:chatId
 *     (révoque + PURGE la file et le drain différé de ce chat, comme DELETE /api/gateway/…).
 *   - export sendToPlatform(ctx, platform, chatId, text, opts) — réexport de la logique d'envoi interne,
 *     importé en lecture seule par le bloc B3 (cron delivery).
 *   - TOCTOU (S1b) : le gate est RE-VÉRIFIÉ au moment du drain (juste avant startRun) et dans le
 *     callback onRunFinished qui enchaîne : révocation entre l'envoi et le drain → message jeté
 *     (audité « gateway.message.dropped / after-gate-recheck"), aucun run.
 *
 * Correctif F1 (audit §1 S1, critique) — le pairing protège désormais TOUS les chats :
 *   - Le gate s'applique à tous les chats (DM, groupes Telegram, salons Discord/Slack) quand
 *     pairingRequired && !allowAllUsers. dmOnly:true signifie « les groupes non approuvés sont REFUSÉS
 *     SILENCIEUSEMENT » (pending enregistré pour l'admin, AUCUNE réponse envoyée au groupe, aucun run) ;
 *     dmOnly:false → acquittement aussi envoyé dans les groupes. Un groupe ne sert que s'il a été approuvé
 *     explicitement (pairing) — VIBECODEWEB_GATEWAY_ALLOWED_CHATS (H2) reste supporté et s'ajoute au gate.
 *   - Allowlist par utilisateur : VIBECODEWEB_GATEWAY_ALLOWED_USERS (CSV, toutes plateformes) +
 *     VIBECODEWEB_<PLATFORM>_ALLOWED_USERS (TELEGRAM|DISCORD|SLACK|WHATSAPP), vérifiée sur inc.userId pour
 *     CHAQUE message, y compris dans un chat approuvé. Allowlist définie non vide + userId hors liste →
 *     aucun run, message de refus (ou silence selon dmOnly pour les groupes). Aucune allowlist définie →
 *     comportement pairing seul (chat approuvé = ok).
 *   - Codes de pairing : expiration 1 h, max 3 demandes en attente par plateforme, verrouillage après
 *     5 mauvais codes (anti bruteforce, comparaison en temps constant) — persisté dans pairing.json (0600).
 *     S1b : le lockout est TEMPORAIRE (15 min, resetAt) puis la demande est de nouveau testable ;
 *     1 seul pending actif par chat (le slot est remplacé, pas empilé).
 *     Un message qui EST un code de 6 caractères dans un chat en attente est traité comme tentative de
 *     vérification (POST /api/pairing/verify implicite) : succès → chat approuvé (by "code") + bienvenue.
 *   - S1b — WhatsApp : si une allowlist utilisateurs est définie pour whatsapp
 *     (VIBECODEWEB_WHATSAPP_ALLOWED_USERS ou VIBECODEWEB_GATEWAY_ALLOWED_USERS non vide),
 *     VIBECODEWEB_WHATSAPP_APP_SECRET (HMAC X-Hub-Signature-256) devient OBLIGATOIRE : sans lui le
 *     POST webhook est refusé 403 (fail-closed) — sinon la connaissance seule du secret de path
 *     permettrait d'usurper m.from. Signature présente mais invalide → 403 (fail-closed).
 *   - S1b — Discord : isPrivate est marqué correctement (type 1 = DM) via /users/@me/channels
 *     (et un id d'env commençant par « D » est traité comme DM).
 *   - S1c — TOCTOU : le gate (isApproved(chat) + userGateDenies(user)) est re-vérifié AVANT l'envoi
 *     de la réponse du run en cours (onRunFinished) : si refus → AUCUNE réponse envoyée au chat,
 *     file purgée, audité « after-gate-recheck » (sans contenu). Le message du run en cours est
 *     mémoisé (runMsgAt) au startRun pour ce re-check.
 *   - S1c — migration : le champ isPrivate persisté de gateway.json n'est cru que s'il ne contredit
 *     pas l'heuristique defaultIsPrivateChat (cross-check dans migrateFromGateway) ; les pending
 *     créés par la migration (by:"migration") ne comptent pas dans MAX_PENDING_PER_PLATFORM.
 *     Slack : « D… »/« d… » = DM, insensible à la casse des deux côtés (/^d/i).
 *   - S1d — gate de LIVRAISON : sendToPlatform (export B2) et ctx.gatewaySend (§24, utilisé par la
 *     livraison cron §24 legacy) re-vérifient le gate AVANT tout sendReply (isRoomAllowed H2 +
 *     isApproved si pairing actif + userGateDenies si userId pertinent) : si
 *     refus → AUCUN envoi, audité « gateway.message.dropped / delivery-gate » (clé platform:chatId,
 *     jamais de contenu). La livraison cron v9 (delivery gateway) passe par sendToPlatform donc est
 *     couverte. « Pairing actif » = !VIBECODEWEB_PAIRING=0 + gateApplies — le gate de LIVRAISON ne
 *     dépend PAS de enabled (résidu relecteur verify-S1d finding 1 : chat révoqué/non approuvé +
 *     plateforme désactivée → livraison quand même REFUSÉE, fail-closed) ; `enabled` ne garde son
 *     rôle que pour le gate ENTRANT (poll off / webhook 404 B5). Si rt.deliverySend est absent,
 *     sendToPlatform retombe en fail-closed (aucun envoi, audité « delivery-gate-missing »).
 *   - F3 (audit §1 S3 / §5 F3) — les sessions créées par ensureRoom ont approvalPolicy = null (non
 *     figé) : la policy est résolue au run (resolveRunOptions : platformApprovals[gateway] > défaut).
 *   - S1d — TOCTOU commandes : handleCommand re-vérifie gateDeniesAtDrain juste avant CHAQUE reply()
 *     → révocation/allowlist entre le check initial et l'envoi = aucune réponse envoyée (audité).
 *
 * Correctif F11 (audit §5, B3+B4+B11) :
 *   - (a) curseur PAR SALON pour Discord (lastMessageId) et Slack (lastTs) : stocké par chat dans
 *     gateway.json (chats[roomId].cursor), jamais global — un salon ne fait plus avancer le curseur
 *     des autres (B3). Les rooms non encore mappées ont une entrée « tombstone » { cursor }.
 *     p4c (relecteur verify-p3d, LOW) : chats[room].cursor est VALIDÉ à la lecture de
 *     gateway.json (parseFile → normalizeChats/validRoomCursor : discord /^(0|\d{17,20})$/,
 *     slack /^\d+\.\d{6}$/, telegram|whatsapp /^\d+$/) — invalide → null, ignoré par le max de
 *     mergeChatsCursors.
 *   - P4.5 — commandes « /memory pending|approve <id>|reject <id> » (handleCommand), réservées
 *     aux approbateurs (isMemoryApprover : allowlist userGate, sinon settings approvals.approvers,
 *     sinon refus fail-closed) : file de validation memory_pending (state.db) des écritures
 *     mémoire/skill soumises à validation. Audit sans contenu (ids/kind/action seulement).
 *   - (b) garde de réentrance sur pollOnce : si un poll est en cours, le suivant est sauté (B4).
 *   - (c) première activation d'une plateforme (toggle on, ou boot avec enabled déjà true) : snapshot
 *     des curseurs à « maintenant » (dernier message de chaque salon) — l'historique des 100/200
 *     derniers messages n'est PAS traité comme nouveau (B11).
 *   - (d) WhatsApp : dédup par message.id (data/gateway-seen.json, purge 48 h) + réponse 200
 *     IMMÉDIATE au webhook, le traitement (PJ, runs) étant async (B11).
 *   - (e) réponses longues DÉCOUPÉES en plusieurs messages (Telegram 4096, Discord 2000, Slack
 *     4000, WhatsApp 4096) au lieu d'être tronquées silencieusement (B11).
 *   - (f) indicateur « écrit… » renvoyé toutes les 4 s pendant le run (B11).
 * Correctif F9 (audit §5, B6) : lastRunAssistantText ne considère que les entrées DU RUN qui vient de
 *   finir (run_id posé au startRun et porté par les entrées en base ; repli afterSeq) ; aucun texte →
 *   message neutre « run terminé sans réponse » au lieu de la réponse précédente.
 * Correctif F12 (audit §5, B5) : session gateway avec profil actif → workdir = profiles/<p>/context
 *   (même logique que POST /api/sessions) pour que la mémoire du profil soit injectée.
 *
 * Addendum P5.6 (approbations interactives côté gateway) — si server.js installe le registre
 * ctx.approvals (request/decide/onRequest/emit/listPending, timeout 300 s géré par le registre),
 * la gateway s'y branche via onRequest :
 *   - à chaque demande, si la room d'origine de la session est résolvable (approval.room, sinon
 *     résolution session → data/gateway.json chats[roomId].sessionId, même logique que P5.4
 *     vcw_send_message) → un message de demande est ENVOYÉ à cette room, après re-vérification du
 *     gate de livraison S1d (room non approuvée/hors allowlist → aucun envoi, audité) ;
 *   - boutons : Telegram inline_keyboard (callback_data « appr:<id>:allow_once|cancelled »),
 *     Discord components (custom_id idem), Slack blocks (action_id idem) ; WhatsApp : texte
 *     « répondre oui/non » (les boutons interactifs WhatsApp exigent des modèles approuvés) ;
 *   - callbacks entrants : Telegram callback_query intercepté DANS LE POLL (getUpdates
 *     allowed_updates=message,callback_query → answerCallbackQuery 200 + editMessageText
 *     « ✅ Approuvé par <by> » / « ❌ Refusé par <by> ») ; Discord interactions via la route publique
 *     POST /api/gateway/discord/interactions (vérification ed25519 X-Signature-Ed25519 sur
 *     req.rawBody, DISCORD_PUBLIC_KEY requis sinon 503, PING → PONG) ; Slack via
 *     POST /api/gateway/slack/interactions (HMAC v0 X-Slack-Signature sur req.rawBody,
 *     SLACK_SIGNING_SECRET requis sinon 503 ; content-type JSON accepté — le parser de corps du
 *     core (httpd.js) n'accepte que application/json, donc un payload Slack form-encoded est
 *     refusé 400 : pour Slack le chemin FIABLE est la réponse texte) ;
 *   - réponse TEXTE « oui »/« non » (« approve »/« deny », FR/EN, insensible à la casse) dans la
 *     room pendant le timeout → decide — CHEMIN COUVERT PAR TOUTES LES PLATEFORMES (poll
 *     Telegram/Discord/Slack + webhook WhatsApp) ; le message verdict ne déclenche jamais de run ;
 *   - approbateur = allowlist utilisateurs existante (VIBECODEWEB_GATEWAY_ALLOWED_USERS /
 *     VIBECODEWEB_<PLATFORM>_ALLOWED_USERS, mécanisme userGate) PUIS settings
 *     v9.approvals.approvers (lu à chaud via ctx.store.getSettings, sanitizeV9) — et
 *     settings.approvals.approvers (chemin P4.5 historique) ; rien de configuré → refus
 *     fail-closed côté chat (le web authentifié reste approbateur côté serveur). Non-approbateur
 *     → ignoré silencieusement (audit « gateway.approval.ignored » SANS contenu) ;
 *   - decide : ctx.approvals.decide(id, decision, by=`<platform>:<userId>`) ; le registre gère le
 *     timeout (settings.v9.approvals.timeoutSec, défaut 300 s) → 'cancelled' automatique ;
 *   - AUDIT : id + decision + by uniquement, JAMAIS le toolTitle ni le contenu du message.
 * Couverture par plateforme : Telegram = boutons + callback_query + texte (complet) ; Discord =
 * composants + route interactions (ed25519) + texte ; Slack = blocs + route interactions (JSON) +
 * texte (fiable) ; WhatsApp = texte uniquement (webhook existant).
 *
 * Bloc B1 « Voix (STT/TTS) » (CONTRACT-FEATURES.md) — hook RÉCEPTION audio uniquement :
 *   - Détection : Telegram message.voice / message.audio (poll) et WhatsApp type 'audio' avec
 *     drapeau ptt/voice (webhook) produisent un descripteur inc.voice = { mime, durationSec,
 *     download() } — le binaire n'est JAMAIS persisté (contrairement aux PJ §29) ;
 *   - handleIncoming : si inc.voice, délègue au provider ctx.voice (posé par
 *     features/gateway-voice.js, chargé avant gateway.js par ordre alphabétique) ; provider
 *     absent ou STT non prêt → message ignoré + audité « gateway.voice.ignored », FAIL-CLOSED
 *     (jamais de repli en pièce jointe persistée) ;
 *   - drain : la transcription a lieu AU DRAIN (le webhook WhatsApp répond 200 avant) via
 *     ctx.voice.processIncoming → audio en mémoire → process fils STT isolé (stdin/stdout,
 *     args tableau, timeout, sans shell — voir src/core/voice.js) → entrée de session avec
 *     champ `transcript` (jamais le binaire) + texte « [message vocal] <transcript> » injecté
 *     dans le prompt du run ; msg.voice est ensuite mis à null (pas de double transcription
 *     si le message est remis en file d'attente sur 409) ;
 *   - config par plateforme (voice {stt, tts}, désactivée par défaut — RGPD/consentement) et
 *     routes GET/POST /api/gateway/:platform/voice/config + POST .../voice/test : voir
 *     features/gateway-voice.js et docs/FEATURE-voice.md ;
 *   - L'ENVOI de réponses vocales (TTS) vers les plateformes n'est PAS câblé ici (périmètre
 *     B1 = réception uniquement) : il exigerait des méthodes sendVoice par plateforme.
 *   - L'export sendToPlatform (B2/B3) et son contrat sont INCHANGÉS.
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto, { randomUUID } from 'node:crypto';
import { isBlockedIp, safeLookup } from '../core/netguard.js'; // CWE-918 — même denylist que le pont MCP
import { openStateDb } from '../core/db.js'; // F9 — lecture du run_id des entrées (state.db, WAL : 2e connexion OK)
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir, validateWorkdir } from './mcp.js';
// P4.5 — file de validation memory_pending : helpers partagés avec les routes web
// (features/memory.js n'importe pas gateway.js → aucun cycle)
// P4.8 — consumeMemoryTouched : marqueur « mémoire touchée pendant le run » (notification fin de run)
// F5-gateway (vague 5a) — claimPendingRow/releasePendingClaim : claim atomique des pendings depuis
// le chat aussi (commandes /memory approve|reject → 409 si déjà claimé, comme la route web)
import { listPendingRows, getPendingRow, deletePendingRow, applyPendingRow, consumeMemoryTouched, claimPendingRow, releasePendingClaim } from './memory.js';
import { withLockSync } from '../core/lock.js'; // P5.4 — verrou cross-process de l'outbox gateway-outbox.json (écrit par le pont MCP)
import { entryText, entryRole } from '../core/search.js';
import { saveSessionMeta } from '../core/store.js'; // P2.2c — helper meta-only partagé (store.js n'importe pas gateway, aucun cycle)
import {
  PAIRING_PLATFORMS,
  RE_PAIRING_CODE,
  CODE_TTL_MS,
  MAX_PENDING_PER_PLATFORM,
  MAX_CODE_ATTEMPTS,
  createPairingStore,
  pairingKey,
  isPairingPlatform,
  isApproved,
  gateApplies,
  registerPending,
  verifyPendingCode,
  pruneExpiredPending,
  approveChat,
  rejectPending,
  revokeApproved,
  migrateFromGateway,
  defaultIsPrivateChat,
  normalizePairingState,
  applyConfigPatch,
  resolveAllowedUsers,
  isUserAllowed,
  listPending,
  listApproved,
} from '../core/pairing.js';

const RE_TG_CHAT_ID = /^-?\d{1,19}$/;
const RE_DC_ROOM_ID = /^\d{1,20}$/; // snowflake Discord
// N5 — room WhatsApp : wa_id E.164 sans « + » (5–20 chiffres), ou JID de GROUPE « <id>@g.us »
const RE_WA_ROOM = /^\d{5,20}(@g\.us)?$/;
const MAX_IN_TEXT = 20_000; // message entrant tronqué
const TG_TEXT_MAX = 4096; // limite Telegram
const DC_TEXT_MAX = 2000; // limite Discord
const HTTP_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 1_000_000;
const DC_CHANNEL_CACHE_MS = 60_000;
const MAX_QUEUE_PER_ROOM = 5; // M8 — plafond de la file par room (au-delà, le plus ancien est jeté + warn)
const MIN_RUN_INTERVAL_MS = 3_000; // M8 — délai minimum entre deux runs d'une même room
const WA_WEBHOOK_RL_WINDOW_MS = 60_000; // M8 — fenêtre du rate-limit webhook WhatsApp par IP
const WA_WEBHOOK_RL_MAX = 30; // M8 — 30 requêtes/min/IP sur le webhook WhatsApp → 429 au-delà
const TYPING_INTERVAL_MS = 4_000; // F11(f) — « écrit… » renvoyé toutes les 4 s pendant le run
const SEEN_TTL_MS = 48 * 3600 * 1000; // F11(d) — purge des message.id WhatsApp vus (48 h)
const MAX_SEND_TEXT = 100_000; // F11(e) — plafond dur d'un envoi (au-delà → 400) ; sinon découpé en plusieurs messages

/* ================= B2 §48.2 — export sendToPlatform (importé en lecture seule par B3) ================= */

// Runtime du dernier register() : permet à sendToPlatform (export de module, donc hors de la closure
// de register) d'atteindre les plateformes construites au boot. Le module étant chargé une fois par
// process, il n'y a qu'un seul runtime actif.
let gatewayRuntime = null;

// Hook de test (pattern __test des autres features) : permet de simuler un runtime SANS
// deliverySend pour couvrir le fallback fail-closed de sendToPlatform (S1d résidu).
export const __test = {
  setGatewayRuntime: (rt) => { gatewayRuntime = rt; },
};

/**
 * Envoi d'un texte vers une room d'une plateforme (telegram|discord|slack|whatsapp) — logique
 * interne de la gateway rendue publique pour les autres blocs (B3 : livraison cron → gateway).
 * - platform inconnue → 404 ; plateforme non configurée (token absent) → 503 ;
 *   chatId invalide pour la plateforme → 400 ; text vide ou > maxLen (défaut platform.textMax) → 400.
 * - S1d — GATE DE LIVRAISON : avant tout sendReply, le gate est re-vérifié via rt.deliverySend
 *   (isRoomAllowed H2 + isApproved si pairing actif + userGateDenies si opts.userId pertinent) :
 *   si refus → AUCUN envoi, audité « gateway.message.dropped / delivery-gate » (clé platform:chatId,
 *   jamais de contenu) → false. Le gate de livraison dépend de l'état du PAIRING, pas du live
 *   (enabled) de la plateforme (résidu S1d relecteur). Si rt.deliverySend est absent →
 *   FALLBACK FAIL-CLOSED : aucun envoi, audité « delivery-gate-missing » → false.
 * - succès → true ; refus du gate ou échec réseau de l'envoi → false (jamais de throw réseau,
 *   jamais de secret loggué).
 */
export async function sendToPlatform(ctx, platform, chatId, text, opts = {}) {
  const rt = gatewayRuntime;
  const c = ctx || (rt && rt.ctx) || null;
  if (!rt) throw new HttpError(503, 'not_configured', 'gateway non initialisée (register non appelé)');
  const pf = rt.platforms[String(platform || '')];
  if (!pf) throw new HttpError(404, 'not_found', `plateforme inconnue (${PAIRING_PLATFORMS.join('|')})`);
  if (!pf.configured) throw new HttpError(503, 'not_configured', `plateforme ${pf.key} non configurée (token manquant)`);
  const roomId = String(chatId || '');
  if (!pf.validateRoomId(roomId)) throw new HttpError(400, 'bad_request', `chatId invalide pour ${pf.key}`);
  const t = String(text ?? '');
  const maxLen = Number.isInteger(opts.maxLen) && opts.maxLen > 0 ? opts.maxLen : pf.textMax;
  if (!t.trim() || t.length > MAX_SEND_TEXT) throw new HttpError(400, 'bad_request', `text requis (1..${MAX_SEND_TEXT} car.)`);
  // F11(e) — maxLen EXPLICITE (opts.maxLen) = plafond strict → 400 au-delà (contrat) ; sinon un
  // texte long est DÉCOUPÉ en plusieurs messages de pf.textMax (via sendText dans deliverySend),
  // jamais tronqué silencieusement
  if (Number.isInteger(opts.maxLen) && opts.maxLen > 0 && t.length > maxLen) {
    throw new HttpError(400, 'bad_request', `text requis (1..${maxLen} car.)`);
  }
  try {
    // S1d — re-check du gate de livraison avant tout sendReply (voir rt.deliverySend dans register) :
    // si le gate refuse (room hors allowlist H2, chat non approuvé avec pairing actif, user hors
    // allowlist si opts.userId) → aucun envoi, audité « delivery-gate », retour false.
    // RÉSIDU S1d (relecteur verify-S1d finding 1) — FALLBACK FAIL-CLOSED : si rt.deliverySend est
    // absent (runtime incomplet), on N'ENVOIE RIEN (jamais de sendReply sans gate) → audité
    // « delivery-gate-missing », retour false.
    if (typeof rt.deliverySend !== 'function') {
      auditCall(c, pf.key, 'gateway.message.dropped', `${pf.key}:${roomId}`, 'delivery-gate-missing'); // jamais de contenu
      if (c && c.logger && typeof c.logger.warn === 'function') {
        try { c.logger.warn(`gateway ${pf.key}: livraison vers la room ${roomId} REFUSÉE — gate de livraison indisponible (deliverySend absent, fail-closed) — aucun envoi`); } catch { /* ignore */ }
      }
      return false;
    }
    return await rt.deliverySend(pf, roomId, t, opts.userId);
  } catch (e) {
    if (c && c.logger && typeof c.logger.warn === 'function') {
      try { c.logger.warn(`gateway ${pf.key}: sendToPlatform a échoué:`, String((e && e.message) || e).slice(0, 120)); } catch { /* ignore */ }
    }
    return false;
  }
}

/* ================= Persistance data/gateway.json (0600, atomique) ================= */

function defaultState() {
  // F11(c) — initialized : true quand les curseurs ont été « snapshottés à maintenant » (première
  // activation) ; tant que false, le premier poll fait le snapshot et ne traite aucun historique
  return { enabled: false, initialized: false, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} };
}

const PLATFORM_KEYS = ['telegram', 'discord', 'slack', 'whatsapp'];

/* p3d — comparaison de curseurs, MÊMES sémantiques que les pollers (réutilisée par le reload
 * fusionné du store) : Discord snowflake via BigInt, Slack ts lexicographique
 * ("1234567890.123456" — partie entière de même longueur), Telegram update_id numérique ;
 * repli lexicographique sinon. */
function cursorGreater(pfKey, a, b) {
  const sa = String(a);
  const sb = String(b);
  if (pfKey === 'discord' && /^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    try { return BigInt(sa) > BigInt(sb); } catch { /* repli lexicographique */ }
  }
  if (pfKey === 'telegram') {
    const x = Number(sa);
    const y = Number(sb);
    if (Number.isFinite(x) && Number.isFinite(y)) return x > y;
  }
  return sa > sb; // Slack ts : comparaison lexicographique sûre
}

/* p4c (relecteur verify-p3d, finding LOW) — validation des curseurs PAR SALON à la lecture de
 * gateway.json, mêmes formats que les globaux/pollers : Discord snowflake /^(0|\d{17,20})$/,
 * Slack ts /^\d+\.\d{6}$/ (« 1234567890.123456 »), Telegram update_id /^\d+$/, WhatsApp id
 * numérique /^\d+$/. Un curseur invalide vaut null → ignoré par le max de mergeChatsCursors
 * (jamais de régression de curseur, donc jamais de re-traitement d'historique, à cause d'un
 * curseur corrompu/forgé sur disque). */
const RE_ROOM_CURSOR = {
  discord: /^(0|\d{17,20})$/,
  slack: /^\d+\.\d{6}$/,
  telegram: /^\d+$/,
  whatsapp: /^\d+$/,
};
function validRoomCursor(pfKey, c) {
  if (c === undefined || c === null) return null;
  const s = String(c);
  const re = RE_ROOM_CURSOR[pfKey] || /^\d+$/;
  return re.test(s) ? s : null;
}
// Normalise chats = { "<roomId>": {...} } lu depuis le disque : entrées non-objet ignorées,
// curseur de chaque salon validé (invalide → null, ignoré ensuite par mergeChatsCursors).
function normalizeChats(pfKey, chats) {
  const out = {};
  if (!chats || typeof chats !== 'object' || Array.isArray(chats)) return out;
  for (const [room, entry] of Object.entries(chats)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    out[String(room)] = { ...entry, cursor: validRoomCursor(pfKey, entry.cursor) };
  }
  return out;
}

/* p3d — max de deux curseurs globaux (null = aucun curseur posé) : lastUpdateId (entier JSON) et
 * lastMessageId (snowflake string) via BigInt comme les pollers (Telegram/Discord), lastTs (string
 * Slack) via comparaison lexicographique. */
function maxCursorNumeric(a, b) {
  if (a === null || a === undefined) return (b === null || b === undefined) ? null : b;
  if (b === null || b === undefined) return a;
  const sa = String(a);
  const sb = String(b);
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    try { return BigInt(sa) > BigInt(sb) ? a : b; } catch { /* repli ci-dessous */ }
  }
  const x = Number(sa);
  const y = Number(sb);
  if (Number.isFinite(x) && Number.isFinite(y)) return x > y ? a : b;
  return sa > sb ? a : b;
}
function maxCursorStr(a, b) {
  if (a === null || a === undefined) return (b === null || b === undefined) ? null : b;
  if (b === null || b === undefined) return a;
  return String(a) > String(b) ? a : b;
}

/* p3d — fusion des chats par salon entre l'état mémoire et l'état disque (restore backup) :
 * le disque reste maître pour les métadonnées (sessionId, title, profile…), mais le curseur
 * chats[room].cursor vaut max(mémoire, disque) (cursorGreater) pour ne JAMAIS régresser. Une
 * room connue en mémoire mais absente du disque ne conserve qu'une tombstone { cursor }. */
function mergeChatsCursors(pfKey, memChats, diskChats) {
  const out = {};
  for (const [room, d] of Object.entries(diskChats || {})) {
    if (d && typeof d === 'object' && !Array.isArray(d)) out[room] = { ...d };
  }
  for (const [room, m] of Object.entries(memChats || {})) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const mc = m.cursor;
    const hasMemCursor = mc !== undefined && mc !== null;
    if (out[room]) {
      const dc = out[room].cursor;
      if (hasMemCursor && (dc === undefined || dc === null || cursorGreater(pfKey, mc, dc))) {
        out[room] = { ...out[room], cursor: String(mc) };
      }
    } else if (hasMemCursor) {
      // room mémoire absente du disque : tombstone { cursor } (mapping = disque, curseur conservé)
      out[room] = { cursor: String(mc) };
    }
    // sinon : room mémoire sans curseur → le disque reste maître (rien à fusionner)
  }
  return out;
}

function createGatewayStore(ctx) {
  const file = path.join(dataDir(ctx), 'gateway.json');
  let data = Object.fromEntries(PLATFORM_KEYS.map((k) => [k, defaultState()]));

  // Parse le fichier disque → objet d'état normalisé, ou null si absent/illisible
  function parseFile() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    if (!raw || typeof raw !== 'object') return null;
    const out = Object.fromEntries(PLATFORM_KEYS.map((k) => [k, defaultState()]));
    for (const key of PLATFORM_KEYS) {
      const p = raw[key];
      if (p && typeof p === 'object') {
        out[key] = {
          enabled: Boolean(p.enabled),
          initialized: Boolean(p.initialized),
          lastUpdateId: Number.isInteger(p.lastUpdateId) ? p.lastUpdateId : null,
          lastMessageId: typeof p.lastMessageId === 'string' && /^\d+$/.test(p.lastMessageId) ? p.lastMessageId : null,
          lastTs: typeof p.lastTs === 'string' && /^[\d.]+$/.test(p.lastTs) ? p.lastTs : null,
          // chats = { "<roomId>": { sessionId?, title?, createdAt?, profile?, isPrivate?, cursor? } }
          // F11(a) — chats[roomId].cursor = curseur PAR SALON (Discord lastMessageId / Slack lastTs) ;
          // une room pas encore mappée n'a qu'une entrée « tombstone » { cursor }
          // p4c — curseur de chaque salon VALIDÉ à la lecture (validRoomCursor : invalide → null,
          // ignoré par le max de mergeChatsCursors)
          chats: normalizeChats(key, p.chats),
        };
      }
    }
    return out;
  }

  function load() {
    const fresh = parseFile();
    if (fresh) {
      for (const key of PLATFORM_KEYS) data[key] = fresh[key];
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } else {
      data = Object.fromEntries(PLATFORM_KEYS.map((k) => [k, defaultState()]));
    }
  }

  // p3c (contrat inter-agents, restore backup) — recharge data/gateway.json depuis le disque
  // EN MÉMOIRE, SANS persist() : mutation IN PLACE de `data` pour que les références externes
  // (gatewayRuntime.store.data, closures du register) voient immédiatement le nouvel état.
  // p3d (relecteur verify-p3c finding 1) — FUSION au lieu d'écraser : un restore d'un backup
  // ANCIEN ne doit JAMAIS faire régresser les curseurs (sinon les prochains polls re-traiteraient
  // les messages entre le curseur du backup et maintenant → runs dupliqués ; la dédup waSeen
  // n'existe que pour WhatsApp). Le disque reste maître pour enabled/initialized et les
  // métadonnées des chats (sessionId, title…), mais chaque curseur vaut max(mémoire, disque) :
  // globaux (lastUpdateId, lastMessageId, lastTs) et par salon (chats[room].cursor, même
  // sémantique de comparaison que les pollers via cursorGreater). Retourne true si un état a
  // été rechargé, false si le fichier est absent/illisible (l'état courant est conservé).
  function reload() {
    const fresh = parseFile();
    if (!fresh) return false;
    for (const key of PLATFORM_KEYS) {
      const mem = data[key] || defaultState();
      const disk = fresh[key];
      data[key] = {
        enabled: disk.enabled,
        initialized: disk.initialized,
        lastUpdateId: maxCursorNumeric(mem.lastUpdateId, disk.lastUpdateId),
        lastMessageId: maxCursorNumeric(mem.lastMessageId, disk.lastMessageId),
        lastTs: maxCursorStr(mem.lastTs, disk.lastTs),
        chats: mergeChatsCursors(key, mem.chats, disk.chats),
      };
    }
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    return true;
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance gateway.json impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  load();
  return { file, data, persist, reload };
}

/* ================= F11(d) — data/gateway-seen.json : id de messages déjà traités (dédup webhook
 * WhatsApp par message.id), purge 48 h, 0600 atomique. Clé = "<platform>:<msg_id>" → iso. ================ */

function createSeenStore(ctx) {
  const file = path.join(dataDir(ctx), 'gateway-seen.json');
  let seen = {};
  const purge = (nowMs) => {
    for (const [k, iso] of Object.entries(seen)) {
      const t = Date.parse(iso);
      if (!Number.isFinite(t) || nowMs - t > SEEN_TTL_MS) delete seen[k];
    }
  };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.seen && typeof raw.seen === 'object' && !Array.isArray(raw.seen)) seen = raw.seen;
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  } catch {
    seen = {};
  }
  purge(Date.now()); // purge au chargement
  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ seen }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
  // p3d (relecteur verify-p3c finding 1) — recharge data/gateway-seen.json depuis le disque et
  // fusionne les clés par UNION avec celles déjà en mémoire : JAMAIS supprimer une clé (un restore
  // de backup ancien ne doit pas faire oublier un id déjà traité → sinon rejeu de webhook Meta →
  // run dupliqué). SANS persist() : le disque reste maître tel quel. Retourne true si le fichier
  // a été lu et fusionné, false sinon (l'état mémoire est alors conservé tel quel).
  function mergeFromDisk() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
    if (!raw || !raw.seen || typeof raw.seen !== 'object' || Array.isArray(raw.seen)) return false;
    for (const [k, iso] of Object.entries(raw.seen)) {
      if (!Object.prototype.hasOwnProperty.call(seen, k)) {
        seen[k] = typeof iso === 'string' ? iso : new Date().toISOString();
      }
    }
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    return true;
  }
  return {
    file,
    has: (k) => Object.prototype.hasOwnProperty.call(seen, k),
    mark(k) {
      seen[k] = new Date().toISOString();
      purge(Date.now()); // purge lazy à chaque marquage (48 h)
    },
    persist,
    mergeFromDisk,
    size: () => Object.keys(seen).length,
  };
}

/* p3c — dédup WhatsApp fail-closed quand message.id est absent : clé stable dérivée du payload
 * BRUT du message, sérialisé de façon canonique (clés triées récursivement — un JSON re-sérialisé
 * naïf dépendrait de l'ordre des clés) puis haché en sha256 → « whatsapp:sha256:<hex> ». Un webhook
 * rejoué par Meta sans id ne re-déclenche ainsi AUCUN run. */
function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
function fallbackSeenHash(rawMessage) {
  return crypto.createHash('sha256').update(canonicalJson(rawMessage), 'utf8').digest('hex');
}
/* p3d (doc, relecteur verify-p3c finding 5) — collision de hash : deux payloads DIFFÉRS ayant
 * le même sha256 canonique est hors de portée (sha256) ; une « collision » n'est possible que sur
 * rejeu du payload IDENTIQUE (même sérialisation canonique → même hash → même clé
 * « whatsapp:sha256:<hex> »), et dans ce cas la dédup est exactement le comportement fail-closed
 * voulu : aucun run en double sur rejeu Meta, jamais de run manqué. */


/* ================= Client HTTP générique (node:http/https, AUCUN fetch, secrets jamais loggués) ================= */

function httpJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(new Error('url invalide')); return; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { reject(new Error('protocole non supporté')); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body != null ? JSON.stringify(body) : null;
    const hdrs = { Accept: 'application/json', ...headers };
    if (payload != null) {
      hdrs['Content-Type'] = 'application/json';
      hdrs['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = mod.request(
      { method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: hdrs, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; if (size <= MAX_CAPTURE) chunks.push(c); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non JSON */ }
          resolve({ status: res.statusCode || 0, json, text: text.slice(0, 500) });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout API gateway')));
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

/* Origines de confiance EXPLICITES : les bases API des plateformes configurées par l'opérateur
 * (VIBECODEWEB_*_API_BASE — en test, les mocks 127.0.0.1). Un téléchargement de pièce jointe vers
 * l'une d'elles est autorisé tel quel (c'est la base où part déjà le token bot). Toute AUTRE
 * URL est soumise à la denylist netguard (CWE-918). */
const ALLOWED_FETCH_ORIGINS = new Set(
  [
    'VIBECODEWEB_TELEGRAM_API_BASE',
    'VIBECODEWEB_DISCORD_API_BASE',
    'VIBECODEWEB_SLACK_API_BASE',
    'VIBECODEWEB_WHATSAPP_API_BASE',
  ]
    .map((k) => parseApiBase(process.env[k], ''))
    .filter(Boolean)
    .map((b) => new URL(b).origin)
);

/* Téléchargement brut (pièces jointes gateway) avec plafond 20 Mo.
 * CWE-918 — comme le pont MCP (core/netguard.js, VULN-01) : hors origines configurées, une IP
 * littérale interne est refusée AVANT la requête (Node ne passe pas les littéraux par lookup),
 * et le hostname est résolu via safeLookup qui refuse toute IP interne (loopback, RFC1918,
 * métadonnées cloud…) — aucune fuite du token bot vers une cible interne, pas de TOCTOU DNS. */
function httpBuffer(urlStr, { headers = {}, timeoutMs = HTTP_TIMEOUT_MS, maxBytes = 20_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(new Error('url invalide')); return; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { reject(new Error('protocole non supporté')); return; }
    const trustedOrigin = ALLOWED_FETCH_ORIGINS.has(u.origin);
    if (!trustedOrigin) {
      const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1'); // littéral [IPv6] → IPv6
      if (net.isIP(hostLit) !== 0 && isBlockedIp(hostLit)) {
        reject(new Error(`SSRF bloqué : l'hôte « ${u.hostname.slice(0, 120)} » est une adresse interne non autorisée`));
        return;
      }
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      { method: 'GET', hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers, timeout: timeoutMs, lookup: trustedOrigin ? undefined : safeLookup },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) { req.destroy(new Error('pièce jointe trop grande (> 20 Mo)')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, buf: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout téléchargement PJ')));
    req.on('error', reject);
    req.end();
  });
}

/* Écrit une pièce jointe dans le workdir de la session (nom de fichier sûr, anti-collision,
 * écriture atomique 0600) → retourne le nom relatif utilisé */
const RE_ATTACH_NAME = /^[A-Za-z0-9_.-]{1,80}$/;
function writeAttachmentToSession(session, name, buf) {
  const root = fs.realpathSync(session.workdir);
  const raw = path.basename(String(name || 'attachment')).replace(/[^\w.-]/g, '_');
  const ext = path.extname(raw).slice(0, 16);
  let base = raw.slice(0, raw.length - ext.length).slice(0, 80 - ext.length) || 'attachment';
  if (!RE_ATTACH_NAME.test(base) || (ext && !RE_ATTACH_NAME.test(ext.slice(1)))) { base = 'attachment'; }
  let rel = base + ext;
  let i = 1;
  while (fs.existsSync(path.join(root, rel))) {
    rel = `${base}-${i}${ext}`;
    i++;
    if (i > 100) rel = `att-${randomUUID().slice(0, 8)}${ext}`;
  }
  const target = path.join(root, rel);
  const tmp = path.join(root, `.${rel}.tmp-${randomUUID()}`);
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  fs.chmodSync(target, 0o600);
  return rel;
}

function parseApiBase(raw, fallback) {
  const base = String(raw || fallback).trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(base); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
}

function parsePollSec(raw) {
  if (raw === undefined || raw === '') return 5;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || n > 3600) return null;
  return n;
}

/* ================= Helpers partagés ================= */

function effectiveDefaults(ctx) {
  const s = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
  const c = ctx.config;
  return {
    defaultModel: s.defaultModel || c.defaultModel,
    defaultAgent: s.defaultAgent !== undefined ? s.defaultAgent : c.defaultAgent,
    defaultApprovalPolicy: s.defaultApprovalPolicy || c.defaultApproval,
    defaultProfile: typeof s.defaultProfile === 'string' ? s.defaultProfile : '',
  };
}

/* F9 (B6) — dernière réponse assistant DU RUN qui vient de finir.
 * Priorité : les entrées taguées run_id = runId EN BASE (state.db, lu en 2e connexion WAL) —
 * robuste aux upserts (un entry_id réutilisé écrase l'ancienne entrée sans changer le run_id).
 * Repli (pas de state.db / runId inconnu) : entrées d'index >= afterSeq (nombre d'entrées avant le
 * run), puis lastEntries(200), puis tout le transcript (comportement historique hors gateway).
 * P2.10 — lecture via le store (getEntries/lastEntries) quand pas de db directe.
 * Quand runId est connu et la base répond, on ne retombe JAMAIS sur les autres runs : aucun texte
 * assistant dans CE run → '' (l'appelant enverra le message neutre « run terminé sans réponse »). */
let cachedStateDb; // undefined = pas encore tenté ; null = indisponible ; handle = ouvert
function stateDbHandle(ctx) {
  if (cachedStateDb !== undefined) return cachedStateDb;
  try {
    const dir = dataDir(ctx);
    if (!fs.existsSync(path.join(dir, 'state.db'))) { cachedStateDb = null; return null; }
    cachedStateDb = openStateDb(dir);
    return cachedStateDb;
  } catch {
    cachedStateDb = null;
    return null;
  }
}

export function lastRunAssistantText(ctx, store, sessionId, runId, afterSeq = 0) {
  if (!store || sessionId == null) return '';
  const scan = (entries) => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (entryRole(e) === 'assistant') {
        const t = entryText(e);
        if (t && t.trim()) return t;
      }
    }
    return '';
  };
  // 1) entrées DU run par run_id en base (source de vérité)
  if (runId) {
    const db = stateDbHandle(ctx);
    if (db) {
      try {
        const rows = db
          .prepare('SELECT data FROM entries WHERE session_id = ? AND run_id = ? ORDER BY seq')
          .all(String(sessionId), String(runId));
        const parsed = [];
        for (const r of rows) {
          try { parsed.push(JSON.parse(r.data)); } catch { /* ignore */ }
        }
        return scan(parsed); // '' si aucun texte assistant DANS CE RUN — pas de repli hors run
      } catch { /* repli ci-dessous */ }
    }
  }
  // 2) repli : entrées d'index >= afterSeq (nombre d'entrées avant le run)
  const n = Number.isInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0;
  if (n > 0 && typeof store.getEntries === 'function') {
    return scan(store.getEntries(sessionId).slice(n));
  }
  if (typeof store.lastEntries === 'function') {
    const t = scan(store.lastEntries(sessionId, 200));
    if (t) return t;
  }
  return scan(typeof store.getEntries === 'function' ? store.getEntries(sessionId) : []);
}

/* F11(e) — découpe un texte long en plusieurs messages (limite de la plateforme) au lieu de le
 * tronquer silencieusement : coupure préférée sur un saut de ligne, puis un espace, sinon dure. */
function splitText(text, maxLen) {
  const t = String(text ?? '');
  const max = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 4000;
  if (!t) return [];
  if (t.length <= max) return [t];
  const out = [];
  let rest = t;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max / 2)) cut = rest.lastIndexOf(' ', max);
    if (cut < Math.floor(max / 2)) cut = max; // coupure dure
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\r\n ]+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

// F11(e) — envoi d'un texte vers une room, DÉCOUPÉ en plusieurs messages si > pf.textMax
async function sendText(pf, roomId, text) {
  const chunks = splitText(text, pf.textMax);
  for (const chunk of chunks) await pf.sendReply(roomId, chunk);
}

// P2.10/P2.2c — persiste les métadonnées d'une session SANS resynchroniser les entries :
// saveSessionMeta (exporté par core/store.js, P2.2c) appelle saveSession avec un objet sans la
// clé entries — saveSession ne resync les entries que si `entries` est un tableau. L'objet vient
// de getSession et porte le transcript en mémoire ; un resync écraserait les ajouts concurrents
// faits via appendEntry/upsertEntry.

/* p3c — pré-validation LEXICALE d'un chemin de workdir contre allowedDirs, AVANT toute création
 * de répertoire (validateWorkdir exige un répertoire EXISTANT : un mkdirSync préalable pouvait
 * créer un dossier hors zone — ex. via un composant symlinké — avant que validateWorkdir ne le
 * rejette). Même logique que validateWorkdir (mcp.js) : le realpath du parent le plus proche
 * existant est comparé aux racines autorisées (elles-mêmes résolues). */
function realpathNearestExisting(p) {
  let cur = path.resolve(String(p));
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let real = cur;
  try { real = fs.realpathSync(cur); } catch { /* parent illisible : on garde le chemin résolu */ }
  return tail.length ? path.join(real, ...tail) : real;
}
function lexicalWorkdirAllowed(ctx, candidate) {
  const c = ctx.config || {};
  let roots = Array.isArray(c.allowedDirs) && c.allowedDirs.length ? c.allowedDirs.map(String) : null;
  if (!roots) {
    // même repli que defaultAllowedRoots (mcp.js) : VIBECODEWEB_ALLOWED_DIRS (':' séparé) ou $HOME
    const env = process.env.VIBECODEWEB_ALLOWED_DIRS;
    roots = env ? env.split(':').filter(Boolean) : [process.env.HOME || '/'];
  }
  const realCandidate = realpathNearestExisting(candidate);
  return roots.some((r) => {
    const rootReal = realpathNearestExisting(r);
    return realCandidate === rootReal || realCandidate.startsWith(rootReal + path.sep);
  });
}

/* ================= register ================= */

export function register(ctx) {
  const { logger } = ctx;
  const store = createGatewayStore(ctx);
  const pollSec = parsePollSec(process.env.VIBECODEWEB_GATEWAY_POLL_SEC) || 5;

  /* ---------- B2 §48.2 — pairing & ACL façon Hermes (data/pairing.json, 0600) ---------- */
  const pairing = createPairingStore(path.join(dataDir(ctx), 'pairing.json'));
  {
    // Migration au boot (S1b/S1c) : seuls les chats PRIVÉS (DM) déjà connus de gateway.json sont
    // pré-approuvés (by "migration") ; les groupes/salons historiquement mappés passent en
    // PENDING (jamais approuvés automatiquement) + warning invitant à ré-approuver explicitement.
    // S1c — cross-check : isPrivate persisté cru uniquement s'il ne contredit pas l'heuristique
    // defaultIsPrivateChat (un id telegram négatif avec isPrivate:true → pending, pas approved).
    const wasMigrated = pairing.data.migrated;
    const mig = migrateFromGateway(pairing.data, store.data, new Date().toISOString(), defaultIsPrivateChat);
    if (!wasMigrated) {
      pairing.persist();
      if (mig.approved > 0) logger.info(`gateway pairing: migration — ${mig.approved} chat(s) privé(s) existant(s) pré-approuvé(s) (by migration)`);
      if (mig.pending > 0) logger.warn(`gateway pairing: migration — ${mig.pending} GROUPE(S)/SALON(S) historiquement mappé(s) NON approuvé(s) automatiquement (S1b/S1c : isPrivate persisté non cru quand il contredit l'heuristique, ex. id telegram négatif) : ils sont en attente (pending, code 1 h) — ré-approuvez-les EXPLICITEMENT via l'UI (/api/pairing) ou un code ; un groupe n'est jamais approuvé automatiquement`);
    }
  }
  // VIBECODEWEB_PAIRING=0 → barrière désactivée (escape hatch, ex. tests de régression v8)
  const pairingDisabled = String(process.env.VIBECODEWEB_PAIRING || '') === '0';
  if (pairingDisabled) logger.warn('gateway pairing: DÉSACTIVÉ (VIBECODEWEB_PAIRING=0) — tout chat peut déclencher un run');
  else if (pairing.data.config.pairingRequired && !pairing.data.config.allowAllUsers) {
    logger.info(`gateway pairing: actif (pairingRequired=${pairing.data.config.pairingRequired}, allowAllUsers=${pairing.data.config.allowAllUsers}, dmOnly=${pairing.data.config.dmOnly}) — F1/S1 : gate sur TOUS les chats (DM, groupes, salons) ; chats non approuvés en attente d'approbation admin${pairing.data.config.dmOnly ? ' (groupes refusés silencieusement)' : ''}`);
  }
  // rooms ayant déjà reçu l'acquittement « en attente d'approbation » (réponse UNE fois par demande)
  const ackedPairing = new Set();
  // (platform:chatId:userId) ayant déjà reçu le message de refus « utilisateur non autorisé » (UNE fois)
  const userDeniedAcked = new Set();
  const PAIRING_ACK = 'Message bien reçu — en attente d\'approbation par l\'administrateur Skiron.';
  const PAIRING_WELCOME = 'Chat approuvé par l\'administrateur Skiron — vous pouvez maintenant dialoguer avec l’agent.';
  const PAIRING_USER_DENIED = 'Utilisateur non autorisé — ce compte n\'est pas dans l\'allowlist Skiron (VIBECODEWEB_*ALLOWED_USERS).';
  const PAIRING_LOCKED = 'Trop de tentatives de code — demande verrouillée. Contactez l\'administrateur Skiron.';
  // F1/S1 — un chat de groupe non approuvé est REFUSÉ SILENCIEUSEMENT quand dmOnly:true
  // (aucune réponse envoyée au groupe ; le pending reste visible de l'admin dans l'UI)
  function isSilentRefusal(inc) {
    const isPrivate = inc.isPrivate !== undefined ? Boolean(inc.isPrivate) : true;
    return !isPrivate && pairing.data.config.dmOnly;
  }
  // Barrière F1/S1 : chat non approuvé + config active → le gate s'applique à TOUS les chats
  // (DM, groupes, salons) ; dmOnly ne joue plus ici, seulement sur le silence (isSilentRefusal)
  function pairingGate(pf, inc) {
    if (pairingDisabled) return false;
    if (isApproved(pairing.data, pf.key, inc.roomId)) return false;
    const isPrivate = inc.isPrivate !== undefined ? Boolean(inc.isPrivate) : true;
    return gateApplies(pairing.data, isPrivate);
  }

  /* ---------- Plateformes ---------- */

  const platforms = {};

  /* F11(a)/B3 — curseur PAR SALON, persisté dans gateway.json (chats[roomId].cursor) : Discord
   * (lastMessageId snowflake) et Slack (lastTs) ne partagent PLUS de curseur global. Une room pas
   * encore mappée (pas de sessionId) a une entrée « tombstone » { cursor } — filtrée hors de
   * GET /chats (qui ne liste que les rooms mappées) et préservée par ensureRoom / DELETE. */
  function roomCursor(pfKey, roomId) {
    const c = store.data[pfKey] && store.data[pfKey].chats && store.data[pfKey].chats[roomId];
    return c && c.cursor != null ? String(c.cursor) : null;
  }
  function setRoomCursor(pfKey, roomId, cursor) {
    const chats = store.data[pfKey].chats;
    if (!chats[roomId] || typeof chats[roomId] !== 'object' || Array.isArray(chats[roomId])) chats[roomId] = {};
    chats[roomId].cursor = String(cursor);
  }
  function mappedChats(pfKey) {
    return Object.values(store.data[pfKey].chats).filter((m) => m && m.sessionId);
  }

  // --- Telegram ---
  platforms.telegram = (() => {
    const key = 'telegram';
    const token = String(process.env.TELEGRAM_BOT_TOKEN || '');
    const base = parseApiBase(process.env.VIBECODEWEB_TELEGRAM_API_BASE, 'https://api.telegram.org');
    const configured = Boolean(token) && base !== null;
    const state = () => store.data.telegram;
    // le token est dans le path (/bot<token>/<method>) — l'URL ne doit JAMAIS être logguée
    const call = (method, { query, payload } = {}) => {
      const u = new URL(`${base}/bot${token}/${method}`);
      if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      return httpJson(u.toString(), { method: payload != null ? 'POST' : 'GET', body: payload });
    };
    async function tgDownloadFile(fileId) {
      const r = await call('getFile', { query: { file_id: fileId } });
      const filePath = r.json && r.json.result && r.json.result.file_path;
      if (!filePath) throw new Error('getFile sans file_path');
      return httpBuffer(`${base}/file/bot${token}/${filePath}`);
    }
    // F11(c) + p3c fail-closed — snapshot à la première activation : lastUpdateId = max des
    // update_id EN ATTENTE à ce moment (l'historique n'est PAS traité comme nouveau).
    // initialized = true UNIQUEMENT si le snapshot a RÉUSSI : en cas d'échec (réseau/HTTP),
    // initialized reste false → le tick suivant RETENTE le snapshot (pollOnce) et aucun
    // historique n'est jamais traité comme nouveau.
    async function snapshotTelegram() {
      let ok = false;
      try {
        const r = await call('getUpdates', { query: { timeout: '0', allowed_updates: 'message' } });
        if (r.json && r.json.ok === true) {
          const updates = Array.isArray(r.json.result) ? r.json.result : [];
          let max = state().lastUpdateId;
          for (const u of updates) {
            const id = Number(u && u.update_id);
            if (Number.isInteger(id) && (max === null || id > max)) max = id;
          }
          state().lastUpdateId = max;
          ok = true;
        } else {
          logger.warn('gateway telegram: snapshot initial du curseur a échoué (status HTTP', r.status + ')');
        }
      } catch (e) {
        logger.warn('gateway telegram: snapshot initial du curseur impossible:', String((e && e.message) || e).slice(0, 120));
      }
      if (ok) {
        state().initialized = true;
        store.persist();
      } else {
        // fail-closed (p3c/B11) : initialized reste false, nouvel essai au prochain tick
        logger.warn('gateway telegram: snapshot initial ÉCHOUÉ — initialized reste false (fail-closed), nouvel essai au prochain tick ; aucun historique traité comme nouveau');
      }
    }
    return {
      key,
      configured,
      textMax: TG_TEXT_MAX,
      validateRoomId: (id) => RE_TG_CHAT_ID.test(id),
      cursor: () => state().lastUpdateId,
      status: () => ({ configured, enabled: state().enabled, initialized: state().initialized, polling: configured && state().enabled, chats: mappedChats(key).length, lastUpdateId: state().lastUpdateId }),
      snapshot: () => snapshotTelegram(),
      async pollOnce(onIncoming) {
        // F11(c) — plateforme jamais initialisée (boot avec enabled déjà true) : ce poll fait le
        // snapshot à « maintenant » et ne traite AUCUN update (pas de runs sur l'historique)
        if (!state().initialized) { await snapshotTelegram(); return; }
        const last = state().lastUpdateId;
        // P5.6 — allowed_updates inclut callback_query : les clics sur les boutons des demandes
        // d'approbation arrivent ICI (poll), pas besoin de webhook entrant Telegram
        const r = await call('getUpdates', { query: { timeout: '0', allowed_updates: 'message,callback_query', ...(last === null ? {} : { offset: String(last + 1) }) } });
        if (!r.json || r.json.ok !== true) {
          logger.warn('gateway telegram: getUpdates a échoué (status HTTP', r.status + ')');
          return;
        }
        const updates = Array.isArray(r.json.result) ? r.json.result : [];
        let changed = false;
        for (const u of updates) {
          const id = Number(u && u.update_id);
          if (Number.isInteger(id) && (state().lastUpdateId === null || id > state().lastUpdateId)) {
            state().lastUpdateId = id;
            changed = true;
          }
          // P5.6 — callback_query (clic sur un bouton « appr:<id>:… » d'une demande d'approbation) :
          // transmis à onIncoming comme un entrant dédié kind:'callback' (jamais de run, jamais de
          // commande bot) ; le curseur update_id avance comme pour un message (déjà fait ci-dessus)
          const cq = u && u.callback_query;
          if (cq) {
            const cqChat = cq.message && cq.message.chat;
            const cqRoom = cqChat && cqChat.id != null ? String(cqChat.id) : '';
            if (RE_TG_CHAT_ID.test(cqRoom)) {
              await onIncoming({
                kind: 'callback',
                roomId: cqRoom,
                text: '',
                label: (cqChat.title || [cq.from && cq.from.first_name, cq.from && cq.from.last_name].filter(Boolean).join(' ') || cqRoom),
                attachments: [],
                isPrivate: cqChat.type === 'private',
                userId: cq.from && cq.from.id != null ? String(cq.from.id) : undefined,
                callback: {
                  id: cq.id != null ? String(cq.id) : '',
                  data: typeof cq.data === 'string' ? cq.data : '',
                  messageId: cq.message && cq.message.message_id != null ? String(cq.message.message_id) : null,
                },
              });
            }
            continue;
          }
          const message = u && u.message;
          if (!message || !message.chat) continue;
          const roomId = String((message.chat && message.chat.id) ?? '');
          if (!RE_TG_CHAT_ID.test(roomId)) continue;
          // §29 — pièce jointe : photo (plus grande taille) ou document ; légende = caption
          const attachments = [];
          // B1 — note vocale / fichier audio : descripteur voice transmis au hook voix
          // (ctx.voice, features/gateway-voice.js) — le binaire n'est JAMAIS persisté
          let voice = null;
          if (Array.isArray(message.photo) && message.photo.length) {
            const p = message.photo[message.photo.length - 1];
            if (p && p.file_id) attachments.push({ name: 'photo.jpg', download: () => tgDownloadFile(p.file_id) });
          } else if (message.document && message.document.file_id) {
            attachments.push({ name: message.document.file_name || 'document', download: () => tgDownloadFile(message.document.file_id) });
          } else if (message.voice && message.voice.file_id) {
            voice = {
              mime: typeof message.voice.mime_type === 'string' ? message.voice.mime_type : 'audio/ogg',
              durationSec: Number.isInteger(message.voice.duration) ? message.voice.duration : null,
              download: () => tgDownloadFile(message.voice.file_id),
            };
          } else if (message.audio && message.audio.file_id) {
            voice = {
              mime: typeof message.audio.mime_type === 'string' ? message.audio.mime_type : 'audio/mpeg',
              durationSec: Number.isInteger(message.audio.duration) ? message.audio.duration : null,
              download: () => tgDownloadFile(message.audio.file_id),
            };
          }
          const text = typeof message.text === 'string' ? message.text : (typeof message.caption === 'string' ? message.caption : '');
          if (!text.trim() && attachments.length === 0 && !voice) continue;
          const label = message.chat.title || [message.from && message.from.first_name, message.from && message.from.last_name].filter(Boolean).join(' ') || roomId;
          await onIncoming({
            roomId,
            text: text.slice(0, MAX_IN_TEXT),
            label,
            attachments,
            ...(voice ? { voice } : {}),
            isPrivate: message.chat.type === 'private', // B2 §48.2 — dmOnly
            userId: message.from && message.from.id != null ? String(message.from.id) : undefined,
          });
        }
        if (changed) store.persist();
      },
      async sendReply(roomId, text) {
        const r = await call('sendMessage', { payload: { chat_id: roomId, text: String(text).slice(0, TG_TEXT_MAX), disable_web_page_preview: true } });
        if (!r.json || r.json.ok !== true) logger.warn('gateway telegram: sendMessage a échoué (status HTTP', r.status + ')');
      },
      // §35 — indicateur « écrit… » pendant que le run tourne
      async sendTyping(roomId) {
        const r = await call('sendChatAction', { payload: { chat_id: roomId, action: 'typing' } });
        if (!r.json || r.json.ok !== true) logger.warn('gateway telegram: sendChatAction a échoué (status HTTP', r.status + ')');
      },
      // P5.6 — envoi d'une demande d'approbation AVEC boutons inline_keyboard
      // (callback_data « appr:<id>:allow_once » / « appr:<id>:cancelled »)
      async sendApproval(roomId, text, approvalId) {
        const r = await call('sendMessage', {
          payload: {
            chat_id: roomId,
            text: String(text).slice(0, TG_TEXT_MAX),
            disable_web_page_preview: true,
            reply_markup: {
              inline_keyboard: [[
                { text: '✅ Approuver', callback_data: `appr:${approvalId}:allow_once` },
                { text: '❌ Refuser', callback_data: `appr:${approvalId}:cancelled` },
              ]],
            },
          },
        });
        if (!r.json || r.json.ok !== true) {
          logger.warn('gateway telegram: sendMessage (approval) a échoué (status HTTP', r.status + ')');
          return false;
        }
        return true;
      },
      // P5.6 — acquittement d'un callback_query (Telegram exige une réponse, sinon l'UI
      // « spinner » reste bloquée côté client) : answerCallbackQuery → HTTP 200
      async answerCallback(queryId, text) {
        const r = await call('answerCallbackQuery', { payload: { callback_query_id: queryId, ...(text ? { text: String(text).slice(0, 200) } : {}) } });
        if (!r.json || r.json.ok !== true) logger.warn('gateway telegram: answerCallbackQuery a échoué (status HTTP', r.status + ')');
        return Boolean(r.json && r.json.ok === true);
      },
      // P5.6 — édite le message de demande après décision : « ✅ Approuvé par <by> » (clavier retiré)
      async editApprovalMessage(roomId, messageId, text) {
        const mid = Number(messageId);
        const r = await call('editMessageText', {
          payload: {
            chat_id: roomId,
            message_id: Number.isNaN(mid) ? messageId : mid, // l'API Telegram attend un entier
            text: String(text).slice(0, TG_TEXT_MAX),
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: [] },
          },
        });
        if (!r.json || r.json.ok !== true) logger.warn('gateway telegram: editMessageText (approval) a échoué (status HTTP', r.status + ')');
      },
    };
  })();

  // --- Discord ---
  platforms.discord = (() => {
    const key = 'discord';
    const token = String(process.env.DISCORD_BOT_TOKEN || '');
    const base = parseApiBase(process.env.VIBECODEWEB_DISCORD_API_BASE, 'https://discord.com/api/v10');
    const configured = Boolean(token) && base !== null;
    const state = () => store.data.discord;
    const auth = { Authorization: `Bot ${token}` };
    let botId = null;
    let channelCache = { at: 0, channels: [] };
    const get = (p) => httpJson(`${base}${p}`, { headers: auth });
    const post = (p, payload) => httpJson(`${base}${p}`, { method: 'POST', headers: auth, body: payload });

    // S1b — DM du bot (channels de type 1) via /users/@me/channels, cachés 60 s comme les salons :
    // sert à marquer isPrivate correctement (type 1 = DM) au lieu de tout prendre pour des salons.
    let dmCache = { at: 0, ids: new Set() };
    async function fetchDmChannelIds() {
      const now = Date.now();
      if (dmCache.ids && now - dmCache.at < DC_CHANNEL_CACHE_MS) return dmCache.ids;
      const ids = new Set();
      try {
        const r = await get('/users/@me/channels');
        if (Array.isArray(r.json)) {
          for (const c of r.json) if (c && c.type === 1 && c.id) ids.add(String(c.id));
        }
      } catch { /* la découverte des DM est best-effort */ }
      dmCache = { at: now, ids };
      return ids;
    }
    // un id d'env commençant par « D » est aussi un DM (convention), même si /users/@me/channels échoue
    const isDmId = (ids, id) => ids.has(String(id)) || /^D/i.test(String(id));

    // strict:true (snapshot initial) → une erreur réseau de la découverte PROPAGE (le snapshot
    // doit échouer fail-closed) ; sinon (pollOnce) best-effort comme avant (warn + liste vide)
    async function discoverChannels({ strict = false } = {}) {
      const envList = String(process.env.VIBECODEWEB_DISCORD_CHANNELS || '').split(',').map((s) => s.trim()).filter(Boolean);
      const dmIds = await fetchDmChannelIds();
      if (envList.length) {
        // S1b — isPrivate correct : type 1 (DM) si l'id est un DM connu du bot ou commence par « D »
        return envList.map((id) => ({ id, name: id, type: isDmId(dmIds, id) ? 1 : 0 }));
      }
      const now = Date.now();
      if (channelCache.channels.length && now - channelCache.at < DC_CHANNEL_CACHE_MS) return channelCache.channels;
      const out = [];
      try {
        const guilds = await get('/users/@me/guilds');
        const list = Array.isArray(guilds.json) ? guilds.json : [];
        for (const g of list) {
          const chans = await get(`/guilds/${g.id}/channels`);
          const arr = Array.isArray(chans.json) ? chans.json : [];
          for (const c of arr) if (c && c.type === 0 && c.id) out.push({ id: String(c.id), name: c.name || c.id, type: 0 });
        }
      } catch (e) {
        if (strict) throw e;
        logger.warn('gateway discord: découverte des salons impossible:', String((e && e.message) || e).slice(0, 120));
      }
      // S1b — les DM du bot (type 1) sont aussi des rooms adressables (isPrivate=true au poll)
      for (const id of dmIds) out.push({ id, name: `dm:${id}`, type: 1 });
      channelCache = { at: now, channels: out };
      return out;
    }

    // F11(c) + p3c fail-closed — snapshot à la première activation : curseur de CHAQUE salon =
    // dernier message présent à ce moment (l'historique des 100 derniers messages n'est PAS
    // traité comme nouveau). initialized = true UNIQUEMENT si la découverte des salons ET la
    // lecture de chaque salon ont RÉUSSI ; sinon initialized reste false et le prochain
    // pollOnce retente le snapshot (guard ci-dessous) sans traiter d'historique comme nouveau.
    async function snapshotDiscord() {
      let ok = false;
      try {
        const channels = await discoverChannels({ strict: true });
        ok = true;
        for (const ch of channels) {
          try {
            const r = await get(`/channels/${ch.id}/messages?limit=100`);
            if (r.status >= 400 || !Array.isArray(r.json)) throw new Error(`HTTP ${r.status}`);
            const msgs = r.json;
            let max = null;
            for (const m of msgs) {
              const id = m && m.id ? String(m.id) : null;
              if (id && /^\d+$/.test(id) && (max === null || BigInt(id) > BigInt(max))) max = id;
            }
            if (max) setRoomCursor(key, ch.id, max);
          } catch (e) {
            ok = false; // salon illisible : « maintenant » inconnu pour ce salon → snapshot échoué
            logger.warn('gateway discord: snapshot du salon', ch.id, 'impossible:', String((e && e.message) || e).slice(0, 100));
          }
        }
      } catch (e) {
        logger.warn('gateway discord: snapshot initial impossible (découverte des salons):', String((e && e.message) || e).slice(0, 120));
      }
      if (ok) {
        state().initialized = true;
        store.persist();
      } else {
        // fail-closed (p3c/B11) : initialized reste false, nouvel essai au prochain tick
        logger.warn('gateway discord: snapshot initial ÉCHOUÉ — initialized reste false (fail-closed), nouvel essai au prochain tick ; aucun historique traité comme nouveau');
      }
    }

    return {
      key,
      configured,
      textMax: DC_TEXT_MAX,
      validateRoomId: (id) => RE_DC_ROOM_ID.test(id),
      cursor: () => state().lastMessageId,
      status: () => ({ configured, enabled: state().enabled, initialized: state().initialized, polling: configured && state().enabled, chats: mappedChats(key).length, lastMessageId: state().lastMessageId }),
      snapshot: () => snapshotDiscord(),
      async pollOnce(onIncoming) {
        // F11(c) + p3c — plateforme jamais initialisée (boot avec enabled, ou snapshot initial
        // échoué) : ce poll tente le snapshot à « maintenant » et ne traite AUCUN historique
        // comme nouveau ; si le snapshot échoue, initialized reste false et le tick suivant retente
        if (!state().initialized) { await snapshotDiscord(); return; }
        try {
          if (!botId) {
            const me = await get('/users/@me');
            botId = me.json && me.json.id ? String(me.json.id) : null;
          }
        } catch { /* réessaiera au prochain tick */ }
        const channels = await discoverChannels();
        let changed = false;
        for (const ch of channels) {
          // F11(a)/B3 — curseur PAR SALON (chats[ch.id].cursor), pas le global : chaque salon repart
          // de SON dernier message, aucun message d'un autre salon n'est sauté
          const after = roomCursor(key, ch.id);
          let msgs;
          try {
            const r = await get(`/channels/${ch.id}/messages?limit=100${after ? `&after=${after}` : ''}`);
            msgs = Array.isArray(r.json) ? r.json : [];
          } catch (e) {
            logger.warn('gateway discord: messages du salon', ch.id, 'illisibles:', String((e && e.message) || e).slice(0, 100));
            continue;
          }
          for (const m of msgs.slice().reverse()) { // ascending (snowflake)
            const id = m && m.id ? String(m.id) : null;
            if (!id || !/^\d+$/.test(id)) continue;
            if (after === null || BigInt(id) > BigInt(after)) {
              setRoomCursor(key, ch.id, id); // curseur du salon
              changed = true;
            }
            // champ global lastMessageId conservé pour le status (observabilité uniquement)
            if (state().lastMessageId === null || BigInt(id) > BigInt(state().lastMessageId)) state().lastMessageId = id;
            const author = m.author || {};
            if (author.bot || (botId && author.id === botId)) continue; // ignore tous les bots
            // §29 — pièces jointes Discord (m.attachments[].url, limite CDN)
            const attachments = (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 4)
              .filter((a) => a && a.url)
              .map((a) => ({ name: a.filename || 'attachment', download: () => httpBuffer(a.url, { headers: auth }) }));
            const content = typeof m.content === 'string' ? m.content : '';
            if (!content.trim() && attachments.length === 0) continue;
            const roomId = String(m.channel_id || ch.id);
            await onIncoming({
              roomId,
              text: content.slice(0, MAX_IN_TEXT),
              label: ch.name || roomId,
              attachments,
              isPrivate: ch.type === 1, // B2 §48.2 — salon Discord de type DM
              userId: author.id ? String(author.id) : undefined,
            });
          }
        }
        if (changed) store.persist();
      },
      async sendReply(roomId, text) {
        const r = await post(`/channels/${roomId}/messages`, { content: String(text).slice(0, DC_TEXT_MAX) });
        if (r.status < 200 || r.status >= 300) logger.warn('gateway discord: sendMessage a échoué (status HTTP', r.status + ')');
      },
      // §35 — indicateur « écrit… » (POST /channels/<id>/typing, 204)
      async sendTyping(roomId) {
        const r = await post(`/channels/${roomId}/typing`, {});
        if (r.status < 200 || r.status >= 300) logger.warn('gateway discord: typing a échoué (status HTTP', r.status + ')');
      },
      // P5.6 — envoi d'une demande d'approbation AVEC composants (boutons custom_id
      // « appr:<id>:allow_once » / « appr:<id>:cancelled » — clics reçus via la route publique
      // POST /api/gateway/discord/interactions, voir plus bas)
      async sendApproval(roomId, text, approvalId) {
        const r = await post(`/channels/${roomId}/messages`, {
          content: String(text).slice(0, DC_TEXT_MAX),
          components: [{
            type: 1, // action row
            components: [
              { type: 2, style: 3, label: 'Approuver', custom_id: `appr:${approvalId}:allow_once` }, // style 3 = success
              { type: 2, style: 4, label: 'Refuser', custom_id: `appr:${approvalId}:cancelled` }, // style 4 = danger
            ],
          }],
        });
        if (r.status < 200 || r.status >= 300) {
          logger.warn('gateway discord: envoi message (approval) a échoué (status HTTP', r.status + ')');
          return false;
        }
        return true;
      },
    };
  })();

  // --- Slack ---
  platforms.slack = (() => {
    const key = 'slack';
    const token = String(process.env.SLACK_BOT_TOKEN || '');
    const base = parseApiBase(process.env.VIBECODEWEB_SLACK_API_BASE, 'https://slack.com/api');
    const configured = Boolean(token) && base !== null;
    const state = () => store.data.slack;
    const auth = { Authorization: `Bearer ${token}` };
    let botUserId = null;
    let channelCache = { at: 0, channels: [] };
    const get = (p) => httpJson(`${base}${p}`, { headers: auth });
    const post = (p, payload) => httpJson(`${base}${p}`, { method: 'POST', headers: auth, body: payload });

    // strict:true (snapshot initial) → une erreur réseau de la découverte PROPAGE (snapshot
    // fail-closed) ; sinon (pollOnce) best-effort comme avant
    async function discoverChannels({ strict = false } = {}) {
      const envList = String(process.env.VIBECODEWEB_SLACK_CHANNELS || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (envList.length) return envList.map((id) => ({ id, name: id }));
      const now = Date.now();
      if (channelCache.channels.length && now - channelCache.at < DC_CHANNEL_CACHE_MS) return channelCache.channels;
      const out = [];
      try {
        const r = await get('/conversations.list?types=public_channel,private_channel&limit=200&exclude_archived=1');
        const chans = r.json && Array.isArray(r.json.channels) ? r.json.channels : [];
        for (const c of chans) {
          if (c && c.id && c.is_member !== false) out.push({ id: String(c.id), name: c.name || c.id });
        }
      } catch (e) {
        if (strict) throw e;
        logger.warn('gateway slack: découverte des salons impossible:', String((e && e.message) || e).slice(0, 120));
      }
      channelCache = { at: now, channels: out };
      return out;
    }

    // F11(c) + p3c fail-closed — snapshot à la première activation : curseur de CHAQUE salon =
    // dernier ts présent à ce moment (l'historique des 200 derniers messages n'est PAS traité
    // comme nouveau). initialized = true UNIQUEMENT si la découverte ET la lecture de chaque
    // salon ont RÉUSSI ; sinon initialized reste false et le prochain pollOnce retente.
    async function snapshotSlack() {
      let ok = false;
      try {
        const channels = await discoverChannels({ strict: true });
        ok = true;
        for (const ch of channels) {
          try {
            const r = await get(`/conversations.history?channel=${encodeURIComponent(ch.id)}&limit=200`);
            if (r.status >= 400 || !r.json || r.json.ok !== true || !Array.isArray(r.json.messages)) throw new Error(`HTTP ${r.status}`);
            const msgs = r.json.messages;
            let max = null;
            for (const m of msgs) {
              const ts = m && m.ts ? String(m.ts) : null;
              if (ts && (max === null || ts > max)) max = ts;
            }
            if (max) setRoomCursor(key, ch.id, max);
          } catch (e) {
            ok = false; // salon illisible : « maintenant » inconnu pour ce salon → snapshot échoué
            logger.warn('gateway slack: snapshot du salon', ch.id, 'impossible:', String((e && e.message) || e).slice(0, 100));
          }
        }
      } catch (e) {
        logger.warn('gateway slack: snapshot initial impossible (découverte des salons):', String((e && e.message) || e).slice(0, 120));
      }
      if (ok) {
        state().initialized = true;
        store.persist();
      } else {
        // fail-closed (p3c/B11) : initialized reste false, nouvel essai au prochain tick
        logger.warn('gateway slack: snapshot initial ÉCHOUÉ — initialized reste false (fail-closed), nouvel essai au prochain tick ; aucun historique traité comme nouveau');
      }
    }

    return {
      key,
      configured,
      textMax: 4000,
      validateRoomId: (id) => /^[A-Za-z0-9]{1,24}$/.test(id), // ids Slack C…/G…/D…
      cursor: () => state().lastTs,
      status: () => ({ configured, enabled: state().enabled, initialized: state().initialized, polling: configured && state().enabled, chats: mappedChats(key).length, lastTs: state().lastTs }),
      snapshot: () => snapshotSlack(),
      async pollOnce(onIncoming) {
        // F11(c) + p3c — plateforme jamais initialisée (boot avec enabled, ou snapshot initial
        // échoué) : ce poll tente le snapshot à « maintenant » et ne traite AUCUN historique
        // comme nouveau ; si le snapshot échoue, initialized reste false et le tick suivant retente
        if (!state().initialized) { await snapshotSlack(); return; }
        try {
          if (!botUserId) {
            const t = await post('/auth.test', {});
            if (t.json && t.json.ok) botUserId = String(t.json.user_id || '');
          }
        } catch { /* réessaiera au prochain tick */ }
        const channels = await discoverChannels();
        let changed = false;
        for (const ch of channels) {
          // F11(a)/B3 — curseur PAR SALON (chats[ch.id].cursor = lastTs du salon), pas le global
          const oldest = roomCursor(key, ch.id);
          let msgs = [];
          try {
            const r = await get(`/conversations.history?channel=${encodeURIComponent(ch.id)}&limit=200${oldest ? `&oldest=${oldest}` : ''}`);
            msgs = r.json && Array.isArray(r.json.messages) ? r.json.messages : [];
          } catch (e) {
            logger.warn('gateway slack: historique du salon', ch.id, 'illisible:', String((e && e.message) || e).slice(0, 100));
            continue;
          }
          for (const m of msgs.slice().reverse()) { // du plus ancien au plus récent
            const ts = m && m.ts ? String(m.ts) : null;
            if (!ts) continue;
            // p3c — l'API Slack conversations.history?oldest= est INCLUSIVE : le message avec
            // ts === oldest a DÉJÀ été traité → on le saute (avant setRoomCursor ET avant
            // onIncoming). Sans ce guard, ce message est re-traité à CHAQUE poll → boucle
            // infinie de runs (le guard d'avance du curseur ci-dessous ne protège que le curseur).
            if (oldest !== null && !(ts > oldest)) continue;
            // ts Slack "1234567890.123456" : comparaison lexicographique sûre (partie entière de même longueur)
            if (oldest === null || ts > oldest) {
              setRoomCursor(key, ch.id, ts); // curseur du salon
              changed = true;
            }
            // champ global lastTs conservé pour le status (observabilité uniquement)
            if (state().lastTs === null || ts > state().lastTs) state().lastTs = ts;
            if (m.bot_id || m.subtype === 'bot_message') continue; // ignore tous les bots
            if (botUserId && m.user === botUserId) continue;
            const text = String(typeof m.text === 'string' ? m.text : '')
              .replace(/<@[A-Za-z0-9]+>/g, '') // mentions <@U…>
              .replace(/<#[A-Za-z0-9|]+>/g, '') // refs de salon <#C…|name>
              .replace(/\s{2,}/g, ' ')
              .trim();
            // §29 — fichiers Slack (url_private_download nécessite le Bearer)
            const attachments = (Array.isArray(m.files) ? m.files : []).slice(0, 4)
              .filter((f) => f && f.url_private_download)
              .map((f) => ({ name: f.name || 'file', download: () => httpBuffer(f.url_private_download, { headers: auth }) }));
            if (!text && attachments.length === 0) continue;
            await onIncoming({
              roomId: ch.id,
              text: text.slice(0, MAX_IN_TEXT),
              label: ch.name || ch.id,
              attachments,
              isPrivate: /^d/i.test(String(ch.id)), // B2 §48.2 + S1c — id Slack en « D… »/« d… » = DM (casse harmonisée avec defaultIsPrivateChat, /^d/i)
              userId: m.user ? String(m.user) : undefined,
            });
          }
        }
        if (changed) store.persist();
      },
      async sendReply(roomId, text) {
        const r = await post('/chat.postMessage', { channel: roomId, text: String(text).slice(0, 4000) });
        if (!r.json || r.json.ok !== true) logger.warn('gateway slack: chat.postMessage a échoué (status HTTP', r.status + ')');
      },
      // P5.6 — envoi d'une demande d'approbation AVEC blocs (boutons action_id
      // « appr:<id>:allow_once » / « appr:<id>:cancelled » — clics reçus via la route publique
      // POST /api/gateway/slack/interactions, voir plus bas)
      async sendApproval(roomId, text, approvalId) {
        const t = String(text).slice(0, 3900);
        const r = await post('/chat.postMessage', {
          channel: roomId,
          text: t,
          blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: t } },
            {
              type: 'actions',
              elements: [
                { type: 'button', text: { type: 'plain_text', text: 'Approuver' }, action_id: `appr:${approvalId}:allow_once`, style: 'primary' },
                { type: 'button', text: { type: 'plain_text', text: 'Refuser' }, action_id: `appr:${approvalId}:cancelled`, style: 'danger' },
              ],
            },
          ],
        });
        if (!r.json || r.json.ok !== true) {
          logger.warn('gateway slack: chat.postMessage (approval) a échoué (status HTTP', r.status + ')');
          return false;
        }
        return true;
      },
    };
  })();

  // --- WhatsApp Business Cloud API (webhook entrant + réponses Graph API) ---
  // Les messages entrants arrivent UNIQUEMENT par webhook (Meta ne propose pas de polling) :
  //   GET  /api/gateway/whatsapp/webhook/<secret>?hub.mode=subscribe&hub.verify_token=<env>&hub.challenge=…
  //   POST /api/gateway/whatsapp/webhook/<secret>  (secret du path + verify_token comparés en temps constant ;
  //        404 si la plateforme est désactivée (B5) ; rate-limité 30 req/min/IP → 429 (M8) ; si
  //        VIBECODEWEB_WHATSAPP_APP_SECRET est défini, X-Hub-Signature-256 exigé (M7))
  //Réponses : POST <base>/<phone_number_id>/messages (Bearer WHATSAPP_ACCESS_TOKEN).
  platforms.whatsapp = (() => {
    const key = 'whatsapp';
    const token = String(process.env.WHATSAPP_ACCESS_TOKEN || '');
    const phoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '');
    const base = parseApiBase(process.env.VIBECODEWEB_WHATSAPP_API_BASE, 'https://graph.facebook.com/v21.0');
    const configured = Boolean(token) && Boolean(phoneNumberId) && base !== null;
    const state = () => store.data.whatsapp;
    const auth = { Authorization: `Bearer ${token}` };
    return {
      key,
      configured,
      textMax: 4096,
      validateRoomId: (id) => RE_WA_ROOM.test(id), // wa_id, ou JID de groupe « …@g.us » (N5)
      cursor: () => null,
      status: () => ({ configured, enabled: state().enabled, initialized: state().initialized, polling: false, webhook: configured, chats: mappedChats(key).length }),
      async pollOnce() { /* WhatsApp ne se poll pas : messages entrants = webhook */ },
      // F11(c) — pas de polling webhook : rien à snapshoter, on marque juste la plateforme initialisée
      async snapshot() {
        state().initialized = true;
        store.persist();
      },
      async sendReply(roomId, text) {
        const r = await httpJson(`${base}/${encodeURIComponent(phoneNumberId)}/messages`, {
          method: 'POST',
          headers: auth,
          body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: roomId, type: 'text', text: { body: String(text).slice(0, 4096) } },
        });
        if (r.status < 200 || r.status >= 300) logger.warn('gateway whatsapp: envoi message a échoué (status HTTP', r.status + ')');
      },
      // P5.6 — demande d'approbation WhatsApp : PAS de boutons (les messages interactifs exigent
      // des modèles approuvés par Meta) → texte « répondre oui/non » ; le verdict texte arrive
      // par le webhook existant et est traité par handleIncoming (chemin commun à toutes les plateformes)
      async sendApproval(roomId, text, approvalId) {
        const body = `${String(text).slice(0, 3800)}\nRépondez « oui » (approuver une fois) ou « non » (refuser).`;
        const r = await httpJson(`${base}/${encodeURIComponent(phoneNumberId)}/messages`, {
          method: 'POST',
          headers: auth,
          body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: roomId, type: 'text', text: { body: body.slice(0, 4096) } },
        });
        if (r.status < 200 || r.status >= 300) {
          logger.warn('gateway whatsapp: envoi message (approval) a échoué (status HTTP', r.status + ')');
          return false;
        }
        return true;
      },
      // F11(d) — extraction SYNCHRONE des messages d'un payload webhook Meta (SANS traitement) :
      // le handler webhook marque les message.id vus (dédup) puis répond 200 immédiatement ;
      // c'est l'extraction qui décide quels messages sont nouveaux (msgId déjà vu → ignoré).
      extractWebhookMessages(payload) {
        const out = [];
        const entries = payload && Array.isArray(payload.entry) ? payload.entry : [];
        for (const entry of entries) {
          const changes = entry && Array.isArray(entry.changes) ? entry.changes : [];
          for (const ch of changes) {
            const value = ch && ch.value;
            if (!value) continue;
            const contacts = Array.isArray(value.contacts) ? value.contacts : [];
            const nameOf = (waId) => {
              const c = contacts.find((x) => x && x.wa_id === waId);
              return c && c.profile && c.profile.name ? String(c.profile.name) : waId;
            };
            const messages = Array.isArray(value.messages) ? value.messages : [];
            for (const m of messages) {
              if (!m || typeof m.type !== 'string') continue;
              const roomId = String(m.from || '');
              if (!RE_WA_ROOM.test(roomId)) continue; // N5 — accepte aussi les JID de groupe « …@g.us »
              // B1 — note vocale WhatsApp (audio avec drapeau ptt/voice) : descripteur voice
              // pour le hook voix (ctx.voice) — le binaire n'est JAMAIS persisté. Les autres
              // audio (fichiers musicaux) restent des pièces jointes §29.
              let voice = null;
              if (m.type === 'audio' && m.audio && m.audio.id && (m.audio.ptt === true || m.audio.voice === true)) {
                const media = m.audio;
                voice = {
                  mime: typeof media.mime_type === 'string' ? media.mime_type : 'audio/ogg',
                  durationSec: Number.isInteger(media.seconds) ? media.seconds : (Number.isInteger(media.duration) ? media.duration : null),
                  download: async () => {
                    const meta = await httpJson(`${base}/${encodeURIComponent(media.id)}`, { headers: auth });
                    const dlUrl = meta.json && meta.json.download_url;
                    if (!dlUrl) throw new Error('media sans download_url');
                    return httpBuffer(dlUrl, { headers: auth });
                  },
                };
              }
              // §29 — médias WhatsApp : image/document/audio/video → media id → download_url
              const attachments = [];
              if (!voice && (m.type === 'image' || m.type === 'document' || m.type === 'audio' || m.type === 'video')) {
                const media = m[m.type];
                if (media && media.id) {
                  attachments.push({
                    name: media.filename || m.type,
                    download: async () => {
                      const meta = await httpJson(`${base}/${encodeURIComponent(media.id)}`, { headers: auth });
                      const dlUrl = meta.json && meta.json.download_url;
                      if (!dlUrl) throw new Error('media sans download_url');
                      return httpBuffer(dlUrl, { headers: auth });
                    },
                  });
                }
              }
              let text = '';
              if (m.type === 'text' && m.text && typeof m.text.body === 'string') text = m.text.body.trim();
              else if (m.type === 'image' || m.type === 'document') {
                const cap = m[m.type] && typeof m[m.type].caption === 'string' ? m[m.type].caption.trim() : '';
                text = cap;
              }
              if (!text && attachments.length === 0 && !voice) continue;
              // B2 §48.2 + N5 — WhatsApp : chat privé (DM) par défaut, MAIS un roomId en
              // « …@g.us » est un GROUPE → isPrivate=false (sinon un groupe serait traité comme
              // un DM : avec dmOnly il ne serait pas refusé silencieusement, et la migration ne
              // l'auto-approuverait jamais — defaultIsPrivateChat refuse déjà tout id avec « @ »).
              // userId = wa_id (ou le JID de groupe).
              const isPrivate = !String(roomId).includes('@g.us');
              out.push({
                msgId: m.id != null ? String(m.id) : null, // F11(d) — id du message (dédup)
                // p3c — sans id, hash canonique du payload brut du message (dédup fail-closed)
                fallbackHash: m.id != null ? null : fallbackSeenHash(m),
                inc: { roomId, text: text.slice(0, MAX_IN_TEXT), label: nameOf(roomId), attachments, ...(voice ? { voice } : {}), isPrivate, userId: roomId },
              });
            }
          }
        }
        return out;
      },
      // Traite un payload webhook Meta (body déjà parsé) → onIncoming pour chaque message texte
      async handleWebhookPayload(payload, onIncoming) {
        const list = extractWebhookMessages(payload);
        let n = 0;
        for (const { inc } of list) {
          await onIncoming(inc);
          n++;
        }
        return n;
      },
    };
  })();

  const platformOrThrow = (raw) => {
    const pf = platforms[String(raw || '')];
    if (!pf) throw new HttpError(404, 'not_found', 'plateforme inconnue (telegram|discord|slack|whatsapp)');
    return pf;
  };

  /* ---------- Machinery partagée : mapping room→session, files, drain, hook fin de run ---------- */

  const queues = new Map(); // `${pf}:${roomId}` -> string[] (en mémoire, jamais loggué)
  const draining = new Set();
  const lastRunAt = new Map(); // M8 — `${pf}:${roomId}` -> ts du dernier startRun (rate-limit par room)
  const pendingDrain = new Map(); // M8 — `${pf}:${roomId}` -> timer de drain différé (rate-limit par room)
  const runMsgAt = new Map(); // S1c — `${pf}:${roomId}` -> { text, userId, isPrivate } du run EN COURS (posé au startRun) pour re-vérifier le gate AVANT d'envoyer la réponse
  // F9 (B6) — runScope : sessionId -> { runId, seqBefore } posé au startRun (les entrées du run
  // portent run_id en base ; seqBefore = nb d'entrées avant le run, repli si pas de db)
  const runScope = new Map();
  // F11(f) — typing périodique : `${pf}:${roomId}` -> intervalle « écrit… » (toutes les 4 s)
  const typingTimers = new Map();
  function stopTyping(qk) {
    const t = typingTimers.get(qk);
    if (t) { clearInterval(t); typingTimers.delete(qk); }
  }
  function startTyping(pf, roomId) {
    if (typeof pf.sendTyping !== 'function') return; // Slack n'a pas d'indicateur de frappe
    const qk = `${pf.key}:${roomId}`;
    stopTyping(qk);
    const t = setInterval(() => { pf.sendTyping(roomId).catch(() => {}); }, TYPING_INTERVAL_MS);
    if (typeof t.unref === 'function') t.unref();
    typingTimers.set(qk, t);
  }
  // F11(d) — id de messages webhook déjà traités (dédup WhatsApp par message.id, purge 48 h)
  const waSeen = createSeenStore(ctx);

  // F11(b)/B4 — garde de réentrance sur pollOnce : si un poll est EN COURS, le suivant est SAUTÉ
  // (un poll lent — PJ, runs — ne doit pas faire traiter les mêmes messages deux fois)
  for (const pf of Object.values(platforms)) {
    const orig = pf.pollOnce.bind(pf);
    let busy = false;
    pf.pollOnce = (onIncoming) => {
      if (busy) return Promise.resolve(false);
      busy = true;
      return Promise.resolve()
        .then(() => orig(onIncoming))
        .then(() => true)
        .finally(() => { busy = false; });
    };
  }
  // F11(c) — boot avec une plateforme déjà active mais jamais initialisée → snapshot à « maintenant »
  for (const pf of Object.values(platforms)) {
    if (pf.configured && store.data[pf.key].enabled && !store.data[pf.key].initialized) {
      Promise.resolve(pf.snapshot()).catch(() => {});
    }
  }

  /* ---------- H2 — allowlist des expéditeurs : VIBECODEWEB_GATEWAY_ALLOWED_CHATS ---------- */
  // CSV "platform:roomId,..." (ex. "telegram:-1001234,discord:123456789"). Non vide : seules ces rooms
  // déclenchent quoi que ce soit (message ou commande bot) ; les autres sont ignorées (warn sans contenu,
  // pas de ensureRoom, pas de run, pas de réponse). Vide : toutes les rooms sont acceptées (warning au boot).
  const allowedChats = new Set();
  {
    const csv = String(process.env.VIBECODEWEB_GATEWAY_ALLOWED_CHATS || '').trim();
    for (const part of csv ? csv.split(',') : []) {
      const entry = part.trim();
      if (!entry) continue;
      const sep = entry.indexOf(':');
      const p = sep > 0 ? entry.slice(0, sep).trim().toLowerCase() : '';
      const r = sep > 0 ? entry.slice(sep + 1).trim() : '';
      if (!PLATFORM_KEYS.includes(p) || !r) {
        // on ne logue que la longueur : une entrée invalide vient de l'env et ne doit jamais fuiter
        logger.warn(`gateway: entrée VIBECODEWEB_GATEWAY_ALLOWED_CHATS invalide ignorée (attendu "platform:roomId", ${entry.length} car.)`);
        continue;
      }
      allowedChats.add(`${p}:${r}`);
    }
  }
  const allowlistOn = allowedChats.size > 0;
  function isRoomAllowed(pf, roomId) {
    return !allowlistOn || allowedChats.has(`${pf.key}:${String(roomId)}`);
  }

  /* ---------- F1/S1 — allowlist par UTILISATEUR : VIBECODEWEB_GATEWAY_ALLOWED_USERS +
   * VIBECODEWEB_<PLATFORM>_ALLOWED_USERS (CSV d'ids, ex. "42,1001"). ---------- */
  // Par plateforme : Set d'ids autorisés, ou null si AUCUNE allowlist n'est définie pour la
  // plateforme (ni globale ni spécifique) → comportement pairing seul (chat approuvé = ok).
  // Si une allowlist est définie (non vide), inc.userId doit en faire partie pour CHAQUE message,
  // y compris dans un chat approuvé — sinon aucun run (refus, ou silence selon dmOnly).
  const allowedUsers = {};
  for (const k of PLATFORM_KEYS) allowedUsers[k] = resolveAllowedUsers(process.env, k);
  const anyUserAllowlist = Object.values(allowedUsers).some((s) => s !== null);
  function userGateDenies(pf, inc) {
    return !isUserAllowed(allowedUsers[pf.key], inc.userId);
  }

  // P4.5 + P5.6 — approbateur côté chat (commandes « /memory … » ET demandes de permission) :
  // réutilise le mécanisme userGate (allowlist VIBECODEWEB_GATEWAY_ALLOWED_USERS /
  // VIBECODEWEB_<PF>_ALLOWED_USERS : si elle est définie, seuls ses membres sont approbateurs) ;
  // sinon retombe sur la config « approvers » (settings.v9.approvals.approvers — mécanisme P5.6,
  // sanitizeV9 — et settings.approvals.approvers, chemin P4.5 historique), liste d'ids lue À
  // CHAUD via ctx.store.getSettings ; si RIEN n'est configuré → refus (fail-closed : aucune
  // approbation depuis le chat ; le web authentifié reste approbateur côté serveur).
  function isApprover(pf, userId) {
    const allow = allowedUsers[pf.key];
    if (allow !== null && allow !== undefined) return isUserAllowed(allow, userId);
    try {
      const st = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
      const lists = [];
      const v9 = st && typeof st.v9 === 'object' && !Array.isArray(st.v9) ? st.v9 : {};
      if (v9.approvals && Array.isArray(v9.approvals.approvers)) lists.push(v9.approvals.approvers);
      if (st.approvals && Array.isArray(st.approvals.approvers)) lists.push(st.approvals.approvers);
      if (lists.some((l) => l.length > 0)) {
        if (userId === undefined || userId === null || userId === '') return false;
        return lists.some((l) => l.some((x) => String(x).slice(0, 64) === String(userId).slice(0, 64)));
      }
    } catch { /* settings illisibles → fail-closed ci-dessous */ }
    return false;
  }
  // P4.5 — alias historique (commandes « /memory … »)
  const isMemoryApprover = isApprover;

  // S1b — TOCTOU : re-vérification du gate AU MOMENT DU DRAIN (juste avant startRun) et dans le
  // callback onRunFinished qui enchaîne. Si le chat a été révoqué (ou si la config a basculé, ou si
  // l'utilisateur n'est plus dans l'allowlist) entre l'arrivée du message et le drain, le message
  // est JETÉ (file purgée, audité « after-gate-recheck», aucun run).
  function gateDeniesAtDrain(pf, roomId, msg) {
    if (pairingDisabled) return false;
    const isPrivate = msg && msg.isPrivate !== undefined ? Boolean(msg.isPrivate) : true;
    if (gateApplies(pairing.data, isPrivate) && !isApproved(pairing.data, pf.key, roomId)) return true;
    if (userGateDenies(pf, { userId: msg ? msg.userId : undefined })) return true;
    return false;
  }
  // Purge la file + le drain différé d'une room après un refus du gate (TOCTOU) — comme DELETE /api/gateway/…
  function dropQueueAfterGateRecheck(pf, roomId, why) {
    const k = `${pf.key}:${roomId}`;
    queues.delete(k);
    const pd = pendingDrain.get(k);
    if (pd) { clearTimeout(pd); pendingDrain.delete(k); }
    auditCall(ctx, pf.key, 'gateway.message.dropped', k, why || 'after-gate-recheck'); // jamais de contenu
    logger.warn(`gateway ${pf.key}: message(s) de la room ${roomId} jeté(s) après re-vérification du gate (${why || 'after-gate-recheck'}) — aucun run`);
  }

  /* ---------- S1d — gate de LIVRAISON (sendToPlatform export B2 + ctx.gatewaySend §24 + cron B3) ---------- */
  // « Pairing actif » pour une plateforme = barrière en vigueur : pairing non désactivé
  // (VIBECODEWEB_PAIRING!=0) + gateApplies. RÉSIDU S1d (relecteur verify-S1d finding 1) : le gate de
  // LIVRAISON ne dépend PAS de pf.enabled — il dépend de l'état du pairing, pas du live. La
  // condition `enabled` reste pour le gate ENTRANT (poll : `if (!enabled) return` ; webhook 404
  // B5) : plateforme désactivée = aucun entrant traité, mais une livraison sortante vers un
  // chat NON approuvé/révoqué reste REFUSÉE même plateforme off (fail-closed).
  function pairingActiveFor(pf) {
    return !pairingDisabled && gateApplies(pairing.data, true);
  }
  // Re-vérifie le gate AVANT toute livraison sortante (sendReply hors message entrant) :
  // isRoomAllowed (H2) + isApproved (si pairing actif sur la plateforme) + userGateDenies (si un
  // userId est pertinent). Retourne null si la livraison est OK, sinon la raison du refus.
  function deliveryGateDenies(pf, roomId, userId) {
    if (!isRoomAllowed(pf, roomId)) return 'room-not-allowed';
    if (pairingActiveFor(pf) && !isApproved(pairing.data, pf.key, roomId)) return 'not-approved';
    if (userId !== undefined && userId !== null && userId !== '' && userGateDenies(pf, { userId })) return 'user-not-allowed';
    return null;
  }
  // Envoi gardé : AUCUN sendReply ne part si le gate de livraison refuse — audité
  // « gateway.message.dropped / delivery-gate » (clé platform:chatId, JAMAIS de contenu).
  function deliverySend(pf, roomId, text, userId) {
    const why = deliveryGateDenies(pf, roomId, userId);
    if (why) {
      auditCall(ctx, pf.key, 'gateway.message.dropped', `${pf.key}:${roomId}`, 'delivery-gate'); // jamais de contenu
      logger.warn(`gateway ${pf.key}: livraison vers la room ${roomId} REFUSÉE par le gate (${why}) — aucun envoi (delivery-gate)`);
      return Promise.resolve(false);
    }
    // F11(e) — réponse longue DÉCOUPÉE en plusieurs messages (pf.textMax) au lieu de tronquer
    return sendText(pf, roomId, text).then(() => true).catch(() => false);
  }

  function roomForSession(sessionId) {
    for (const pf of Object.values(platforms)) {
      for (const [roomId, m] of Object.entries(store.data[pf.key].chats)) {
        if (m && m.sessionId === sessionId) return { pf, roomId };
      }
    }
    return null;
  }

  /* ================= P5.6 — approbations interactives côté gateway =================
   * Le registre ctx.approvals (installé par server.js) expose request/decide/onRequest/emit/
   * listPending et gère LUI-MÊME le timeout (settings.v9.approvals.timeoutSec, défaut 300 s)
   * → 'cancelled' automatique. La gateway ne fait que : (a) à onRequest, envoyer la demande
   * à la room d'origine de la session AVEC boutons ; (b) sur callback bouton ou réponse texte
   * « oui/non » d'un APPROBATEUR dans la room, appeler decide ; (c) auditer id+decision+by,
   * jamais le toolTitle. Sans ctx.approvals (headless autonome) → rien n'est câblé ici, le pont
   * ACP garde son comportement F2 (cancelled). */
  const RE_APPR_CB = /^appr:([A-Za-z0-9_-]{1,64}):(allow_once|cancelled)$/;
  const RE_VERDICT_ALLOW = /^(oui|yes|approve|approuver|allow|j['’]approuve)$/i;
  const RE_VERDICT_DENY = /^(non|no|deny|refuser|reject|cancel|annuler)$/i;

  // Verdict texte « oui »/« non » (« approve »/« deny », FR/EN, insensible à la casse) → decision
  function parseApprovalVerdict(text) {
    const t = String(text || '').trim();
    if (!t || t.length > 40) return null;
    if (RE_VERDICT_ALLOW.test(t)) return 'allow_once';
    if (RE_VERDICT_DENY.test(t)) return 'cancelled';
    return null;
  }

  // toolTitle reçu du fils ACP : nettoyé (caractères de contrôle retirés) et tronqué avant
  // d'être affiché dans la room — et JAMAIS audité/loggué
  function sanitizeApprovalTitle(t) {
    return String(t || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 140);
  }

  function approvalsApi() {
    const ap = ctx.approvals;
    return ap && typeof ap.request === 'function' && typeof ap.decide === 'function' ? ap : null;
  }

  // Room d'une demande : approval.room si présent, sinon résolution session → gateway.json
  // (chats[roomId].sessionId), même logique que P5.4 vcw_send_message (roomForSession ci-dessus)
  function approvalRoomOf(approval) {
    const room = approval && approval.room;
    if (room && typeof room === 'object' && !Array.isArray(room)
      && PLATFORM_KEYS.includes(String(room.platform || ''))
      && room.chatId !== undefined && room.chatId !== null && room.chatId !== '') {
      return { platform: String(room.platform), chatId: String(room.chatId) };
    }
    const sid = approval && approval.sessionId;
    if (sid) {
      const hit = roomForSession(String(sid));
      if (hit) return { platform: hit.pf.key, chatId: String(hit.roomId) };
    }
    return null;
  }

  // Demandes en attente résolues vers CETTE room (room du payload ou de la session)
  function pendingApprovalsForRoom(pf, roomId) {
    const ap = approvalsApi();
    if (!ap || typeof ap.listPending !== 'function') return [];
    let list;
    try { list = ap.listPending() || []; } catch { return []; }
    const out = [];
    for (const a of list) {
      if (!a || typeof a !== 'object') continue;
      const room = approvalRoomOf(a);
      if (room && room.platform === pf.key && room.chatId === String(roomId)) out.push(a);
    }
    return out;
  }

  // P5.6 — onRequest : envoie la demande d'approbation à la room (avec boutons si la plateforme
  // le supporte). Gate de livraison S1d re-vérifié : room non approuvée → AUCUN envoi, audité.
  async function handleApprovalRequest(approval) {
    if (!approvalsApi() || !approval || typeof approval.id !== 'string' || !RE_ID.test(approval.id)) return;
    const room = approvalRoomOf(approval);
    if (!room) {
      // session web (pas de room gateway) → aucun message côté messagerie (la carte reste côté web/SSE)
      auditCall(ctx, 'gateway', 'gateway.approval.no-room', '-', `id:${approval.id}`); // jamais de contenu
      return;
    }
    const pf = platforms[room.platform];
    if (!pf || !pf.configured || !pf.validateRoomId(room.chatId)) return;
    const why = deliveryGateDenies(pf, room.chatId, undefined);
    if (why) {
      auditCall(ctx, pf.key, 'gateway.approval.dropped', `${pf.key}:${room.chatId}`, `id:${approval.id} ${why}`); // jamais de contenu
      logger.warn(`gateway ${pf.key}: demande d'approbation ${approval.id} non envoyée à la room ${room.chatId} — gate de livraison (${why})`);
      return;
    }
    const title = sanitizeApprovalTitle(approval.toolTitle);
    const text = `🔐 Demande d'approbation — session « ${String(approval.sessionId || '').slice(0, 8)} »\n`
      + `Outil demandé : ${title || '(sans titre)'}\n`
      + `Autoriser UNE FOIS ? Répondez « oui » / « non » ou utilisez les boutons.`;
    try {
      const send = typeof pf.sendApproval === 'function'
        ? pf.sendApproval.bind(pf)
        : (rid, t) => sendText(pf, rid, `${t}\nRépondez « oui » ou « non ».`).then(() => true);
      const sent = await send(room.chatId, text, approval.id);
      // audit : id + statut UNIQUEMENT — JAMAIS le toolTitle
      auditCall(ctx, pf.key, 'gateway.approval.request', `${pf.key}:${room.chatId}`, `id:${approval.id} ${sent ? 'sent' : 'send-failed'}`);
    } catch (e) {
      auditCall(ctx, pf.key, 'gateway.approval.request', `${pf.key}:${room.chatId}`, `id:${approval.id} send-failed`);
      logger.warn(`gateway ${pf.key}: envoi de la demande d'approbation impossible:`, String((e && e.message) || e).slice(0, 120));
    }
  }

  // P5.6 — décide depuis le chat (callback bouton OU réponse texte) : approbateur requis
  // (isApprover : allowlist userGate puis settings approvals.approvers, fail-closed) ; non
  // approbateur → ignoré silencieusement (audit sans contenu). Retourne true si décidé.
  // AUDIT : id + decision + by, JAMAIS le toolTitle.
  function decideApprovalFromChat(pf, roomId, userId, approvalId, decision) {
    const ap = approvalsApi();
    if (!ap || typeof approvalId !== 'string' || !RE_ID.test(approvalId)
      || (decision !== 'allow_once' && decision !== 'cancelled')) return false;
    const by = `${pf.key}:${userId !== undefined && userId !== null && userId !== '' ? String(userId) : '-'}`;
    if (!isApprover(pf, userId)) {
      auditCall(ctx, pf.key, 'gateway.approval.ignored', `${pf.key}:${roomId}`, `id:${approvalId}`); // sans contenu
      return false;
    }
    let ok = false;
    try { ok = ap.decide(approvalId, decision, by) === true; } catch { ok = false; }
    auditCall(ctx, pf.key, ok ? 'gateway.approval.decide' : 'gateway.approval.ignored', `${pf.key}:${roomId}`, `id:${approvalId} ${decision} by:${by}`); // jamais le toolTitle
    return ok;
  }

  // P5.6 — callback bouton (Telegram callback_query ; Discord/Slack interactions routées ici
  // aussi) : parse « appr:<id>:<decision> », decide si approbateur, acquitte la plateforme
  // (Telegram : answerCallbackQuery 200 + editMessageText « approuvé par <by> »)
  async function handleApprovalCallback(pf, inc) {
    const cb = inc.callback || {};
    const m = RE_APPR_CB.exec(String(cb.data || ''));
    if (!m) return; // callback hors approbation → ignoré
    const [, approvalId, decision] = m;
    const ok = decideApprovalFromChat(pf, inc.roomId, inc.userId, approvalId, decision);
    if (pf.key === 'telegram' && cb.id) {
      // acquittement 200 (obligatoire côté Telegram) — sans rien révéler si non décidée
      await pf.answerCallback(cb.id, ok ? (decision === 'allow_once' ? 'Approuvé' : 'Refusé') : '').catch(() => {});
      if (ok && cb.messageId) {
        const by = `${pf.key}:${inc.userId !== undefined && inc.userId !== null && inc.userId !== '' ? String(inc.userId) : '-'}`;
        await pf.editApprovalMessage(inc.roomId, cb.messageId, `${decision === 'allow_once' ? '✅ Approuvé' : '❌ Refusé'} par ${by}`).catch(() => {});
      }
    }
  }

  // Câblage du registre (si présent) : chaque nouvelle demande part vers la room d'origine
  if (approvalsApi() && typeof ctx.approvals.onRequest === 'function') {
    ctx.approvals.onRequest((approval) => {
      void handleApprovalRequest(approval).catch((e) => {
        try { logger.warn('gateway: handleApprovalRequest a échoué:', String((e && e.message) || e).slice(0, 120)); } catch { /* ignore */ }
      });
    });
  }

  // P4.8 — réglage settings.v9.memory.notifications : 'off'|'on', défaut 'on' (lu à chaque fin
  // de run — settings éditables à chaud). 'off' → aucune notification « Mémoire mise à jour ».
  function memoryNotificationsOn() {
    try {
      const st = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
      const v9 = st && typeof st.v9 === 'object' && !Array.isArray(st.v9) ? st.v9 : {};
      const mem = v9.memory && typeof v9.memory === 'object' && !Array.isArray(v9.memory) ? v9.memory : {};
      return mem.notifications !== 'off';
    } catch {
      return true; // settings illisibles → défaut 'on'
    }
  }

  // §30 — liste des profils disponibles (<homeDir>/profiles/<nom>/profile.toml)
  function listProfiles() {
    const dir = path.join(ctx.config.homeDir, 'profiles');
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'profile.toml')))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  function ensureRoom(pf, roomId, label, profileOpt, isPrivate) {
    const chats = store.data[pf.key].chats;
    const existing = chats[roomId];
    if (existing && ctx.store.getSession(existing.sessionId)) return existing;
    // §30 — profil de la room : override explicite, sinon profil déjà mémorisé, sinon défaut
    const profile = profileOpt !== undefined ? profileOpt : ((existing && existing.profile) || null);
    const eff = effectiveDefaults(ctx);
    const now = new Date().toISOString();
    const title = `${pf.key}: ${String(label || roomId).slice(0, 180)}`;
    // F12 (B5) — profil actif → workdir = profiles/<p>/context (même logique que POST /api/sessions :
    // la mémoire du profil MEMORY.md/USER.md/SESSIONS.md n'est injectée que via le workdir)
    let workdir = ctx.config.homeDir;
    if (profile) {
      const ctxDir = path.join(ctx.config.homeDir, 'profiles', profile, 'context');
      // p3d (relecteur verify-p3c finding 4) — TOCTOU résiduel du pré-check lexical : entre
      // lexicalWorkdirAllowed et mkdirSync, un swap en symlink peut faire créer le dossier HORS
      // zone (validateWorkdir le rejette ensuite → repli homeDir, mais le dossier vide RESTait
      // créé hors zone). On trace la création (created) et, si la validation échoue après
      // création, on NETTOIE le dossier vide créé avant le repli sur homeDir.
      let created = false;
      try {
        // p3c — pré-check LEXICAL contre allowedDirs (realpath du parent existant) AVANT le
        // mkdirSync : hors zone → on ne crée RIEN (pas de dossier hors allowedDirs, même via un
        // composant symlinké) → warn + repli sur homeDir
        if (!lexicalWorkdirAllowed(ctx, ctxDir)) {
          throw new HttpError(400, 'bad_request', 'workdir hors des racines autorisées (pré-check lexical avant création)');
        }
        created = !fs.existsSync(ctxDir);
        fs.mkdirSync(ctxDir, { recursive: true });
        workdir = validateWorkdir(ctx, ctxDir); // realpath + allowedDirs
      } catch (e) {
        if (created) {
          // cleanup du dossier que l'on vient de créer : UNIQUEMENT s'il est toujours un
          // répertoire VIDE (lstat isDirectory : jamais un symlink/fichier swappé entre-temps ;
          // readdir vide : on ne supprime que ce que mkdirSync a créé, rien d'autre)
          try {
            // Node 22 : rmSync(recursive:false) lève ERR_FS_EISDIR sur un dossier → rmdirSync,
            // protégé par le test « répertoire vide » (on ne supprime que ce que mkdirSync a créé)
            if (fs.existsSync(ctxDir) && fs.lstatSync(ctxDir).isDirectory() && fs.readdirSync(ctxDir).length === 0) {
              fs.rmdirSync(ctxDir); // rmdir du dossier vide créé
            }
          } catch { /* cleanup best-effort */ }
        }
        logger.warn(`gateway ${pf.key}: workdir du profil « ${profile} » indisponible (${String((e && e.message) || e).slice(0, 80)}) — repli sur homeDir${created ? ' (dossier créé puis nettoyé)' : ''}`);
        workdir = ctx.config.homeDir;
      }
    }
    const session = {
      id: randomUUID(),
      title,
      workdir,
      model: eff.defaultModel,
      agent: profile || eff.defaultAgent || '',
      profile: profile || eff.defaultProfile || null,
      projectId: null,
      promptId: null,
      mode: null,
      // F3 (audit §1 S3 / §5 F3) — approvalPolicy NON FIGÉ à la création (null) : la résolution se
      // fait au run via resolveRunOptions → platformApprovals[source] (source = gateway) > défaut.
      // Le figer ici à eff.defaultApprovalPolicy rendait platformApprovals[source] inopérant.
      approvalPolicy: null,
      kind: 'vibe',
      mistralAgentId: null,
      vibeSessionId: null,
      createdAt: now,
      updatedAt: now,
      activeRunId: null,
      entries: [],
      gateway: pf.key,
    };
    ctx.store.insertSession(session);
    // S1b — isPrivate persisté dans gateway.json : la migration au boot saura distinguer DM et
    // groupe sans heuristique (un groupe ne doit JAMAIS être approuvé automatiquement)
    chats[roomId] = {
      sessionId: session.id,
      title,
      createdAt: now,
      // F11(a) — préserve le curseur par salon éventuellement déjà posé (tombstone { cursor })
      ...(existing && existing.cursor !== undefined ? { cursor: existing.cursor } : {}),
      ...(profile ? { profile } : {}),
      ...(isPrivate !== undefined ? { isPrivate: Boolean(isPrivate) } : {}),
    };
    store.persist();
    auditCall(ctx, pf.key, 'gateway.chat.link', roomId, `auto:${session.id}`);
    return chats[roomId];
  }

  // S1b — la file par room stocke des objets { text, userId, isPrivate } (et non plus le texte
  // seul) pour pouvoir RE-VÉRIFIER le gate (isApproved + allowlist user) au moment du drain (TOCTOU)
  function enqueue(pf, roomId, msg) {
    const k = `${pf.key}:${roomId}`;
    const q = queues.get(k) || [];
    // M8 — plafond de file par room : au-delà, le plus ancien est jeté (+ warn, jamais de contenu)
    while (q.length >= MAX_QUEUE_PER_ROOM) {
      q.shift();
      logger.warn(`gateway ${pf.key}: file de la room ${roomId} pleine (${MAX_QUEUE_PER_ROOM}) — message le plus ancien jeté`);
    }
    q.push(msg);
    queues.set(k, q);
    return q.length;
  }

  async function drain(pf, roomId) {
    const k = `${pf.key}:${roomId}`;
    if (draining.has(k)) return;
    draining.add(k);
    try {
      // S1b — TOCTOU : re-check du gate AU DÉBUT du drain (avant toute chose) : si le gate refuse
      // (chat révoqué, config basculée, user hors allowlist), la file est jetée, aucun run
      const q0 = queues.get(k) || [];
      if (q0.length && gateDeniesAtDrain(pf, roomId, q0[0])) {
        dropQueueAfterGateRecheck(pf, roomId, 'after-gate-recheck');
        return;
      }
      const mapping = store.data[pf.key].chats[roomId];
      if (!mapping) return;
      const session = ctx.store.getSession(mapping.sessionId);
      if (!session) return;
      if (ctx.vibe.hasActiveRun(session)) return; // le hook onRunFinished relancera drain
      const q = queues.get(k) || [];
      if (!q.length) { queues.delete(k); return; }
      // M8 — rate-limit par room : au moins MIN_RUN_INTERVAL_MS entre deux runs ; sinon drain différé
      const wait = MIN_RUN_INTERVAL_MS - (Date.now() - (lastRunAt.get(k) || 0));
      if (wait > 0) {
        if (!pendingDrain.has(k)) {
          const t = setTimeout(() => {
            pendingDrain.delete(k);
            drain(pf, roomId).catch(() => {});
          }, wait);
          if (typeof t.unref === 'function') t.unref();
          pendingDrain.set(k, t);
        }
        return;
      }
      // S1b — TOCTOU : re-vérifie isApproved(chat) + userGateDenies(user) juste avant startRun ;
      // si le gate refuse (révocation entre l'envoi et le drain), on jette TOUTE la file (audité)
      if (gateDeniesAtDrain(pf, roomId, q[0])) {
        dropQueueAfterGateRecheck(pf, roomId, 'after-gate-recheck');
        return;
      }
      const msg = q.shift();
      let text = String((msg && msg.text) || '');
      if (q.length) queues.set(k, q);
      else queues.delete(k);
      // F11(d) — PJ différées (webhook WhatsApp, réponse 200 déjà partie) : téléchargées ICI, au
      // drain, juste avant le run ; le texte du run reçoit les tags « [pièce jointe: <nom>] »
      if (msg && Array.isArray(msg.attachments) && msg.attachments.length) {
        const tags = await downloadAttachments(pf, roomId, session, msg.attachments);
        msg.attachments = null;
        if (tags.length) text = (text ? text + '\n' : '') + tags.join(' ');
      }
      // B1 — message vocal en file : transcription AU DRAIN via ctx.voice.processIncoming
      // (audio en mémoire → process fils STT isolé → entrée de session {transcript} + texte
      // « [message vocal] … » pour le prompt). Jamais de binaire persisté. En cas de refus/
      // échec, processIncoming a audité et notifié la room : on enchaîne sur le reste de la file.
      if (msg && msg.voice && typeof msg.voice.download === 'function') {
        const v = ctx.voice;
        if (!v || typeof v.processIncoming !== 'function') {
          auditCall(ctx, pf.key, 'gateway.voice.dropped', `${pf.key}:${roomId}`, 'hook-missing'); // fail-closed
          setImmediate(() => drain(pf, roomId).catch(() => {}));
          return;
        }
        const r = await v.processIncoming({ ctx, pf, roomId, session, voice: msg.voice, caption: text });
        msg.voice = null; // consommé : pas de double transcription si remise en file (409)
        if (!r || r.ok !== true) {
          setImmediate(() => drain(pf, roomId).catch(() => {}));
          return;
        }
        text = String(r.text || '');
        msg.text = text;
      }
      if (!text.trim()) {
        logger.warn(`gateway ${pf.key}: message sans texte ni pièce jointe de la room ${roomId} ignoré — aucun run`);
        return;
      }
      lastRunAt.set(k, Date.now());
      // S1c — mémo du message du run lancé : le re-check du gate AVANT sendReply (onRunFinished)
      // portera sur ce userId/isPrivate (TOCTOU révocation mid-run)
      runMsgAt.set(k, msg);
      // F9 (B6) — périmètre du run : nombre d'entrées de la session AVANT ce run (seqBefore) ;
      // le runId retourné par startRun sera porté par les entrées du run (colonne run_id)
      const seqBefore = typeof ctx.store.countEntries === 'function'
        ? ctx.store.countEntries(session.id)
        : (typeof ctx.store.getEntries === 'function' ? ctx.store.getEntries(session.id).length : 0);
      try {
        const runId = await ctx.vibe.startRun(session, text, { ip: pf.key, gateway: pf.key });
        runScope.set(session.id, { runId: runId != null ? String(runId) : null, seqBefore });
        startTyping(pf, roomId); // F11(f) — « écrit… » toutes les 4 s pendant le run
        auditCall(ctx, pf.key, 'gateway.message', roomId, `len:${text.length}`); // jamais le contenu
      } catch (err) {
        if (err && err.code === 'conflict') {
          if (runMsgAt.get(k) === msg) runMsgAt.delete(k); // ce message n'a pas lancé de run
          runScope.delete(session.id); // pas de run lancé pour ce message
          queues.set(k, [msg, ...q]);
          return;
        }
        runScope.delete(session.id);
        throw err;
      }
    } finally {
      draining.delete(k);
    }
  }

  // Commandes du bot (façon Hermes gateway) : /help /new /stop /status — tout autre « /… » inconnu → aide
  async function handleCommand(pf, roomId, label, text, isPrivate, userId) {
    const cmd = (text.trim().split(/\s+/)[0] || '').toLowerCase();
    const chats = store.data[pf.key].chats;
    const mapping = chats[roomId];
    const session = mapping ? ctx.store.getSession(mapping.sessionId) : null;
    // S1d — TOCTOU : le gate (gateDeniesAtDrain : isApproved(chat) + userGateDenies(user)) est
    // RE-VÉRIFIÉ juste avant CHAQUE reply() — révocation / sortie de l'allowlist entre le check
    // initial de handleIncoming et l'envoi → AUCUNE réponse envoyée (audité, file purgée)
    const reply = (t) => {
      if (gateDeniesAtDrain(pf, roomId, { text, userId, isPrivate })) {
        dropQueueAfterGateRecheck(pf, roomId, 'after-gate-recheck');
        return Promise.resolve();
      }
      return sendText(pf, roomId, t).catch(() => {}); // F11(e) — découpé si > textMax
    };
    switch (cmd) {
      case '/start':
      case '/help':
        ensureRoom(pf, roomId, label, undefined, isPrivate);
        await reply('Skiron — commandes : /help, /new (nouvelle conversation), /stop (arrêter le run en cours), /status, /title [texte] (renommer), /model [nom] (modèle de la room), /profile [nom|none] (profil/agent de cette room), /compact (compacter le contexte), /memory pending|approve <id>|reject <id> (approuver les écritures mémoire/skill en attente — approbateurs uniquement). Tout autre message est transmis à l’agent vibe ; la conversation apparaît aussi dans l’UI web.');
        break;
      case '/compact':
        // §38 — vibe compacte AUTOMATIQUEMENT le contexte quand il déborde : rien à déclencher ici,
        // on le dit honnêtement plutôt que de simuler
        await reply('Le contexte est compacté automatiquement par vibe quand il approche de la limite — aucune action nécessaire.');
        break;
      case '/model': {
        // §34 — /model (voir), /model <nom> : vibe n'accepte --model que sur une NOUVELLE session
        // vibe, donc on recrée la conversation de la room avec ce modèle (comme /profile)
        const arg = text.trim().split(/\s+/).slice(1).join(' ').trim();
        if (!arg) {
          const cur = (session && session.model) || effectiveDefaults(ctx).defaultModel || 'défaut';
          await reply(`Modèle actuel : ${cur}. Usage : /model <nom> (appliqué à une nouvelle conversation, « --model » ne vaut que pour une nouvelle session vibe).`);
          break;
        }
        if (!/^[A-Za-z0-9._:/-]{1,64}$/.test(arg)) {
          await reply('Nom de modèle invalide.');
          break;
        }
        if (chats[roomId]) delete chats[roomId];
        ensureRoom(pf, roomId, label, undefined, isPrivate);
        const mapping2 = chats[roomId];
        const s2 = ctx.store.getSession(mapping2.sessionId);
        s2.model = arg;
        s2.updatedAt = new Date().toISOString();
        saveSessionMeta(ctx.store, s2); // P2.10 — meta-only (pas de resync des entries)
        store.persist();
        await reply(`Modèle « ${arg} » actif pour cette room (nouvelle conversation).`);
        break;
      }
      case '/title': {
        // §33 — /title (voir), /title <texte> (renommer la session de la room, fige titleAuto)
        const arg = text.trim().split(/\s+/).slice(1).join(' ').trim();
        if (!arg) {
          await reply(session ? `Titre actuel : « ${session.title || 'sans titre'} ». Usage : /title <nouveau titre>.` : 'Aucune conversation active — envoyez un message pour en créer une.');
          break;
        }
        if (!session) {
          ensureRoom(pf, roomId, label, undefined, isPrivate);
          await reply('Conversation créée — renvoyez /title <texte> pour la renommer.');
          break;
        }
        session.title = arg.slice(0, 200);
        session.titleAuto = false; // titre choisi via la room : plus de génération auto (§27)
        session.updatedAt = new Date().toISOString();
        saveSessionMeta(ctx.store, session); // P2.10 — meta-only (pas de resync des entries)
        chats[roomId].title = session.title;
        store.persist();
        await reply(`Titre mis à jour : « ${session.title} ».`);
        break;
      }
      case '/profile': {
        // §30 — /profile (voir), /profile <nom> (changer, nouvelle conversation), /profile none (défaut)
        const arg = (text.trim().split(/\s+/)[1] || '').toLowerCase();
        if (!arg) {
          const cur = (chats[roomId] && chats[roomId].profile) || effectiveDefaults(ctx).defaultProfile || null;
          const avail = listProfiles();
          await reply(`Profil actuel : ${cur ? `« ${cur} »` : 'défaut'}. Disponibles : ${avail.length ? avail.join(', ') : '(aucun)'}. Usage : /profile <nom> ou /profile none.`);
          break;
        }
        if (arg === 'none') {
          if (chats[roomId]) delete chats[roomId];
          ensureRoom(pf, roomId, label, null, isPrivate);
          await reply('Profil par défaut rétabli (nouvelle conversation).');
          break;
        }
        if (!RE_ID.test(arg)) {
          await reply('Nom de profil invalide (^ [A-Za-z0-9_-]{1,64} $).');
          break;
        }
        if (!fs.existsSync(path.join(ctx.config.homeDir, 'profiles', arg, 'profile.toml'))) {
          await reply(`Profil « ${arg} » introuvable. Disponibles : ${listProfiles().join(', ') || '(aucun)'}.`);
          break;
        }
        if (chats[roomId]) delete chats[roomId];
        ensureRoom(pf, roomId, label, arg, isPrivate);
        await reply(`Profil « ${arg} » actif pour cette room (nouvelle conversation).`);
        break;
      }
      case '/new':
        if (mapping) delete chats[roomId];
        store.persist();
        ensureRoom(pf, roomId, label, undefined, isPrivate);
        await reply('Nouvelle conversation créée.');
        break;
      case '/memory': {
        // P4.5 — file de validation memory_pending : commandes RÉSERVÉES AUX APPROBATEURS
        // (isMemoryApprover : allowlist userGate, sinon settings approvals.approvers, sinon refus
        // fail-closed). « /memory pending » liste les écritures en attente (profil de la room +
        // pendings sans profil) AVEC LEURS IDS mais SANS le contenu ; « /memory approve <id> »
        // applique l'écriture (core/memory.js ou core/skillsmd.js via applyPendingRow) puis
        // supprime la ligne ; « /memory reject <id> » supprime sans écrire. Audit = ids/kind/
        // action, JAMAIS le contenu du payload.
        const parts = text.trim().split(/\s+/);
        const sub = (parts[1] || '').toLowerCase();
        const argId = (parts[2] || '').trim();
        if (!isMemoryApprover(pf, userId)) {
          auditCall(ctx, pf.key, 'gateway.command.denied', `${pf.key}:${roomId}`, 'memory-not-approver'); // jamais de contenu
          await reply('Commande « /memory » réservée aux approbateurs (allowlist utilisateurs ou approvals.approvers) — refusée.');
          break;
        }
        const db = ctx.store && ctx.store.db;
        if (!db || typeof db.prepare !== 'function') {
          await reply('File de validation indisponible (state.db absent sur ce serveur).');
          break;
        }
        const roomProfile = (chats[roomId] && chats[roomId].profile) || null;
        if (sub === 'pending') {
          const rows = roomProfile
            ? [...listPendingRows(db, roomProfile), ...listPendingRows(db, null).filter((r) => r.profile == null)]
            : listPendingRows(db, null);
          if (!rows.length) {
            await reply(`Aucune écriture en attente d'approbation (profil « ${roomProfile || 'tous'} »).`);
            break;
          }
          // liste SANS payload (canal chat) : ids + kind/action/source/date uniquement
          const lines = rows.map((r) => `- ${r.id} | kind=${r.kind} | action=${r.action} | source=${r.source || '-'} | ${r.created_at || ''}`);
          auditCall(ctx, pf.key, 'gateway.command', `${pf.key}:${roomId}`, `memory.pending n:${rows.length}`); // jamais de contenu
          await reply(`Écritures en attente d'approbation (${rows.length}) — profil « ${roomProfile || 'tous'} » :\n${lines.join('\n')}\nApprouver : /memory approve <id> — refuser : /memory reject <id>`);
          break;
        }
        if ((sub === 'approve' || sub === 'reject') && RE_ID.test(argId)) {
          const existing = getPendingRow(db, argId);
          if (!existing || (roomProfile && existing.profile != null && String(existing.profile) !== roomProfile)) {
            await reply(`Pending « ${argId} » introuvable${roomProfile ? ` pour le profil « ${roomProfile} »` : ''}. /memory pending pour la liste.`);
            break;
          }
          // F5-gateway (vague 5a) — CLAIM ATOMIQUE avant toute action (UNE tx, comme la route web
          // POST /api/profiles/:name/memory/pending/:id) : un approve/reject concurrent (UI web
          // ou autre room) voit status='claimed' → 409 explicite ici, AUCUNE double écriture
          const by = `gateway:${pf.key}:${roomId}`;
          const claim = claimPendingRow(db, argId, by);
          if (claim.missing) {
            await reply(`Pending « ${argId} » introuvable. /memory pending pour la liste.`);
            break;
          }
          if (claim.conflict) {
            auditCall(ctx, pf.key, 'memory.pending.claim', `${pf.key}:${roomId}`, `${argId} conflict claimed_by=${claim.row.claimed_by || '?'}`); // jamais de contenu
            await reply(`Pending « ${argId} » déjà en cours de traitement par « ${claim.row.claimed_by || '?'} » (409) — aucune modification effectuée ; réessayez plus tard.`);
            break;
          }
          const row = claim.row;
          if (sub === 'reject') {
            // F6 (verify-p5c) — la suppression DANS UN TRY : si elle échoue (base indisponible…),
            // le claim est RELÂCHÉ (status repasse 'pending') au lieu de rester bloqué 'claimed'.
            try {
              deletePendingRow(db, argId);
            } catch (e) {
              releasePendingClaim(db, argId, by);
              auditCall(ctx, pf.key, 'memory.pending.reject', `${pf.key}:${roomId}`, `${argId} ${row.kind}/${row.action} failed`); // jamais le contenu
              await reply(`Refus de ${argId} impossible : ${String((e && e.message) || e).slice(0, 200)} — la ligne reste en attente (/memory pending pour la liste).`);
              break;
            }
            auditCall(ctx, pf.key, 'memory.pending.reject', `${pf.key}:${roomId}`, `${argId} ${row.kind}/${row.action}`); // jamais le contenu
            await reply(`Pending ${argId} refusé (${row.kind}/${row.action}) — rien n'a été écrit.`);
            break;
          }
          try {
            const applied = await applyPendingRow(ctx, row);
            deletePendingRow(db, argId);
            auditCall(ctx, pf.key, 'memory.pending.approve', `${pf.key}:${roomId}`, `${argId} ${applied.kind}/${applied.action}`); // jamais le contenu
            await reply(`Pending ${argId} approuvé (${applied.kind}/${applied.action}) : ${applied.detail}`);
          } catch (e) {
            // l'application a échoué (doublon/plafond/ambigu/profil disparu…) : claim RELÂCHÉ,
            // la ligne RESTE en attente (reject manuel possible) ; audit sans contenu
            releasePendingClaim(db, argId, by);
            auditCall(ctx, pf.key, 'memory.pending.approve', `${pf.key}:${roomId}`, `${argId} ${row.kind}/${row.action} failed`);
            await reply(`Approbation de ${argId} impossible : ${String((e && e.message) || e).slice(0, 200)} — la ligne reste en attente (/memory reject ${argId} pour la supprimer).`);
          }
          break;
        }
        await reply('Usage : /memory pending | /memory approve <id> | /memory reject <id>');
        break;
      }
      case '/stop':
        if (session && ctx.vibe.hasActiveRun(session)) {
          ctx.vibe.stopSession(session);
          await reply('Run arrêté.');
        } else {
          await reply('Aucun run actif.');
        }
        break;
      case '/status': {
        if (!session) {
          ensureRoom(pf, roomId, label, undefined, isPrivate);
          await reply('Aucune conversation active — envoyez un message pour en créer une.');
          break;
        }
        const active = ctx.vibe.hasActiveRun(session);
        // P2.2c — compte des entrées via COUNT(*) en base (store.countEntries), JAMAIS
        // getEntries(session.id).length qui chargerait tout le transcript en mémoire (O(n))
        const nEntries = typeof ctx.store.countEntries === 'function'
          ? ctx.store.countEntries(session.id)
          : typeof ctx.store.getEntries === 'function'
            ? ctx.store.getEntries(session.id).length
            : (session.entries || []).length;
        await reply(`Session « ${session.title || roomId} » — ${nEntries} entrée(s), run ${active ? 'EN COURS' : 'inactif'}.`);
        break;
      }
      default:
        await reply('Commande inconnue. /help pour la liste.');
    }
    auditCall(ctx, pf.key, 'gateway.command', `${pf.key}:${roomId}`, cmd.slice(0, 20)); // jamais le texte
  }

  // §29 — télécharge les pièces jointes d'un message, les écrit dans le workdir de la session et
  // retourne les tags « [pièce jointe: <nom>] » à ajouter au texte du run
  async function downloadAttachments(pf, roomId, session, atts) {
    const tags = [];
    for (const att of atts) {
      try {
        const dl = await att.download();
        if (!dl || !dl.buf || !dl.buf.length || dl.buf.length > 20_000_000) continue;
        const rel = writeAttachmentToSession(session, att.name, dl.buf);
        tags.push(`[pièce jointe: ${rel}]`);
        auditCall(ctx, pf.key, 'gateway.attachment', `${pf.key}:${roomId}`, rel); // nom de fichier seulement
      } catch (e) {
        logger.warn(`gateway ${pf.key}: pièce jointe ignorée:`, String((e && e.message) || e).slice(0, 100));
      }
    }
    return tags;
  }

  // opts.preDrainOnly / opts.deferAttachments (F11d, webhook WhatsApp uniquement) : enfile le message
  // SANS lancer le drain et SANS télécharger les PJ (elles le seront au drain) → la réponse 200 du
  // webhook part immédiatement, sans attendre les téléchargements ni le run
  async function handleIncoming(pf, inc, opts = {}) {
    if (!pf.validateRoomId(inc.roomId)) return;
    // H2 — allowlist des expéditeurs : room hors liste → ignorée (warn sans contenu ; pas de ensureRoom,
    // pas de run, pas de réponse, et les commandes bot ne sont pas traitées non plus)
    if (!isRoomAllowed(pf, inc.roomId)) {
      logger.warn(`gateway ${pf.key}: message entrant ignoré — room ${inc.roomId} non autorisée (VIBECODEWEB_GATEWAY_ALLOWED_CHATS)`);
      auditCall(ctx, pf.key, 'gateway.message.denied', `${pf.key}:${inc.roomId}`, 'not-allowed'); // jamais de contenu
      return;
    }
    // P5.6 — entrant « kind:callback » (Telegram callback_query, Discord/Slack interactions) :
    // traité comme une réponse à une demande d'approbation (jamais de run, jamais de commande bot)
    if (inc.kind === 'callback') {
      await handleApprovalCallback(pf, inc).catch(() => {});
      return;
    }
    // F1/S1 — allowlist par UTILISATEUR : si une allowlist est définie (non vide) pour la plateforme,
    // CHAQUE message (même dans un chat approuvé) doit venir d'un userId de la liste → sinon AUCUN run,
    // message de refus (ou silence pour un groupe si dmOnly:true, même règle que le gate pairing)
    if (userGateDenies(pf, inc)) {
      auditCall(ctx, pf.key, 'gateway.message.denied', `${pf.key}:${inc.roomId}`, 'user-not-allowed'); // jamais de contenu
      logger.warn(`gateway ${pf.key}: message entrant ignoré — utilisateur hors allowlist (VIBECODEWEB_GATEWAY_ALLOWED_USERS / VIBECODEWEB_${pf.key.toUpperCase()}_ALLOWED_USERS), room ${inc.roomId}`);
      if (!isSilentRefusal(inc)) {
        const dk = `${pf.key}:${inc.roomId}:u:${inc.userId != null ? String(inc.userId) : '-'}`;
        if (!userDeniedAcked.has(dk)) {
          userDeniedAcked.add(dk);
          await pf.sendReply(inc.roomId, PAIRING_USER_DENIED).catch(() => {});
        }
      }
      return;
    }
    // B2 §48.2 + F1/S1 — pairing/ACL : chat non approuvé + barrière active → le gate s'applique à
    // TOUS les chats (DM, groupes, salons) → pending + acquittement UNE fois (SILENCE pour un groupe
    // si dmOnly:true), AUCUN run (pas de ensureRoom, pas de commande bot, pas de pièce jointe)
    if (pairingGate(pf, inc)) {
      const key = pairingKey(pf.key, inc.roomId);
      // F1/S1 — un message qui EST un code de 6 car. dans un chat en attente = tentative de
      // vérification du code de pairing (jamais loggué/audité tel quel)
      const codeCandidate = String(inc.text || '').trim();
      if (pairing.data.pending[key] && RE_PAIRING_CODE.test(codeCandidate)) {
        const v = verifyPendingCode(pairing.data, pf.key, inc.roomId, codeCandidate, new Date().toISOString());
        pairing.persist();
        // audit : le résultat uniquement, JAMAIS le code soumis ni le code attendu
        auditCall(ctx, pf.key, 'gateway.pairing.verify', key, v.ok ? 'ok' : v.reason);
        if (v.ok) {
          ackedPairing.delete(key);
          logger.info(`gateway ${pf.key}: chat ${inc.roomId} approuvé par code de pairing (by code)`);
          if (pf.configured) await pf.sendReply(inc.roomId, PAIRING_WELCOME).catch(() => {});
        } else if (v.reason === 'locked') {
          logger.warn(`gateway ${pf.key}: chat ${inc.roomId} verrouillé après ${MAX_CODE_ATTEMPTS} échecs de code (anti bruteforce)`);
          if (!isSilentRefusal(inc)) await pf.sendReply(inc.roomId, PAIRING_LOCKED).catch(() => {});
        } else if (v.reason === 'expired') {
          logger.info(`gateway ${pf.key}: demande de pairing de ${inc.roomId} expirée (> ${Math.round(CODE_TTL_MS / 60000)} min) — purgée, code refusé`);
        }
        return; // AUCUN run dans tous les cas (code accepté ou refusé)
      }
      const { entry, created, reason } = registerPending(pairing.data, {
        platform: pf.key,
        chatId: inc.roomId,
        label: inc.label,
        userId: inc.userId,
      });
      if (entry) {
        pairing.persist();
        // audit : jamais le code, jamais le contenu du message
        auditCall(ctx, pf.key, 'gateway.pairing.pending', key, created ? 'new' : 'seen');
        logger.info(`gateway ${pf.key}: chat ${inc.roomId} en attente d'approbation admin (demande ${created ? 'créée' : 'mise à jour'}, expire dans ${Math.round(CODE_TTL_MS / 60000)} min)`);
        // F1/S1 — dmOnly:true = groupe non approuvé refusé SILENCIEUSEMENT (pas de réponse au groupe)
        if ((created || !ackedPairing.has(key)) && !isSilentRefusal(inc)) {
          ackedPairing.add(key);
          await pf.sendReply(inc.roomId, PAIRING_ACK).catch(() => {});
        }
      } else {
        // max_pending atteint (3 demandes en attente par plateforme) → rien d'enregistré, aucune réponse
        auditCall(ctx, pf.key, 'gateway.pairing.pending', key, reason || 'refused');
        logger.warn(`gateway ${pf.key}: demande de pairing pour ${inc.roomId} non enregistrée (max ${MAX_PENDING_PER_PLATFORM} demandes en attente par plateforme)`);
      }
      return;
    }
    const rawText = String(inc.text || '');
    // P5.6 — réponse TEXTE à une demande d'approbation en attente pour cette room (« oui »/« non »,
    // « approve »/« deny », FR/EN, insensible à la casse) : consommée ICI, ne déclenche JAMAIS de
    // run ; décide (ctx.approvals.decide) UNIQUEMENT si l'expéditeur est approbateur, sinon
    // ignorée silencieusement (audit « gateway.approval.ignored » sans contenu). Chemin couvert
    // par TOUTES les plateformes (poll Telegram/Discord/Slack + webhook WhatsApp).
    const verdict = parseApprovalVerdict(rawText);
    if (verdict) {
      const pendings = pendingApprovalsForRoom(pf, inc.roomId);
      if (pendings.length) {
        const target = pendings[0]; // la plus ancienne en attente pour cette room
        const ok = decideApprovalFromChat(pf, inc.roomId, inc.userId, target.id, verdict);
        if (ok) {
          await sendText(pf, inc.roomId, verdict === 'allow_once' ? '✅ Approbation accordée (une seule fois).' : '❌ Approbation refusée.').catch(() => {});
        }
        return; // un verdict ne déclenche JAMAIS de run, même ignoré
      }
    }
    if (rawText.trim().startsWith('/')) {
      // commande bot (pas de run) — détectée ici pour toutes les plateformes
      // (userId transmis : le re-check du gate avant chaque reply() de handleCommand en a besoin, S1d)
      await handleCommand(pf, inc.roomId, inc.label, rawText, inc.isPrivate, inc.userId);
      return;
    }
    let text = rawText.slice(0, MAX_IN_TEXT);
    // B1 — message vocal entrant : JAMAIS persisté (binaire), transmis au hook voix ctx.voice
    // (features/gateway-voice.js). Fail-closed : provider absent ou STT non prêt → ignoré +
    // audité SANS créer de session (pas de ensureRoom), jamais de repli en pièce jointe §29
    // (qui écrirait le binaire dans le workdir).
    if (inc.voice && typeof inc.voice === 'object' && typeof inc.voice.download === 'function') {
      const v = ctx.voice;
      const st = v && typeof v.voiceStatus === 'function' ? v.voiceStatus(pf.key) : null;
      if (!st || !st.sttReady) {
        auditCall(ctx, pf.key, 'gateway.voice.ignored', `${pf.key}:${inc.roomId}`, st && st.stt ? 'not-configured' : 'stt-disabled'); // jamais de contenu
        if (v && typeof v.notifyVoiceUnavailable === 'function') {
          v.notifyVoiceUnavailable(pf, inc.roomId, st && st.stt ? 'not-configured' : 'stt-disabled').catch(() => {});
        }
        return;
      }
      ensureRoom(pf, inc.roomId, inc.label, undefined, inc.isPrivate);
      // enfilé tel quel : la transcription aura lieu AU DRAIN (processIncoming), jamais ici —
      // le webhook WhatsApp (opts.preDrainOnly) doit répondre 200 avant tout téléchargement
      enqueue(pf, inc.roomId, { text, voice: inc.voice, userId: inc.userId, isPrivate: inc.isPrivate });
      if (typeof pf.sendTyping === 'function') pf.sendTyping(inc.roomId).catch(() => {}); // §35
      if (opts.preDrainOnly) return; // F11(d) — le drain (transcription + run) se fera APRÈS le 200
      await drain(pf, inc.roomId);
      return;
    }
    ensureRoom(pf, inc.roomId, inc.label, undefined, inc.isPrivate);
    // §29 — pièces jointes : téléchargées puis écrites dans le workdir de la session,
    // le run reçoit « [pièce jointe: <nom>] » en plus de la légende
    const atts = Array.isArray(inc.attachments) ? inc.attachments.slice(0, 4) : [];
    let deferredAtts = null;
    if (atts.length && opts.deferAttachments) {
      // F11(d) — webhook : PJ différées au drain (APRÈS la réponse 200, jamais bloquantes)
      deferredAtts = atts;
    } else if (atts.length) {
      const mapping = store.data[pf.key].chats[inc.roomId];
      const session = mapping && ctx.store.getSession(mapping.sessionId);
      if (session) {
        const tags = await downloadAttachments(pf, inc.roomId, session, atts);
        if (tags.length) text = (text ? text + '\n' : '') + tags.join(' ');
      }
    }
    if (!text.trim() && !deferredAtts) return;
    // S1b — la file conserve { text, userId, isPrivate } pour le re-check du gate au drain (TOCTOU)
    enqueue(pf, inc.roomId, { text, userId: inc.userId, isPrivate: inc.isPrivate, ...(deferredAtts ? { attachments: deferredAtts } : {}) });
    if (typeof pf.sendTyping === 'function') pf.sendTyping(inc.roomId).catch(() => {}); // §35 — « écrit… » pendant le run
    if (opts.preDrainOnly) return; // F11(d) — webhook : le drain (PJ + run) se fera APRÈS la réponse 200
    await drain(pf, inc.roomId);
  }

  // Réponse à la fin d'un run : dernier texte assistant → sendReply, puis drain de la file
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session, state) => {
      const hit = session ? roomForSession(session.id) : null;
      if (!hit) return;
      const { pf, roomId } = hit;
      (async () => {
        const qk = `${pf.key}:${roomId}`;
        stopTyping(qk); // F11(f) — le run est terminé, on arrête « écrit… »
        // S1c — TOCTOU : re-vérifie le gate (isApproved(chat) + userGateDenies(user du run en
        // cours)) AVANT d'envoyer la réponse ; si refus (révocation mid-run, config basculée,
        // user sorti de l'allowlist) → AUCUNE réponse envoyée au chat, file purgée, audité
        // « after-gate-recheck » (sans contenu)
        const runMsg = runMsgAt.get(qk) || null;
        runMsgAt.delete(qk);
        if (gateDeniesAtDrain(pf, roomId, runMsg)) {
          dropQueueAfterGateRecheck(pf, roomId, 'after-gate-recheck');
          return;
        }
        // F9 (B6) — périmètre du run qui vient de finir (posé au startRun : runId + seqBefore) :
        // seules les entrées DU run (run_id en base) sont examinées, jamais la réponse d'un run
        // précédent (B6)
        const scope = runScope.get(session.id) || null;
        runScope.delete(session.id);
        const runId = scope && scope.runId ? scope.runId : null;
        const seqBefore = scope && Number.isInteger(scope.seqBefore) ? scope.seqBefore : 0;
        try {
          if (state === 'done' || state === 'stopped') {
            // P2.10 — transcript lu depuis le store (getEntries/lastEntries), pas session.entries
            // F9 — aucun texte assistant DANS CE RUN → message NEUTRE (pas la réponse précédente)
            const text = lastRunAssistantText(ctx, ctx.store, session.id, runId, seqBefore) || 'run terminé sans réponse';
            await sendText(pf, roomId, text); // F11(e) — découpé en plusieurs messages si > textMax
          } else if (state === 'error') {
            await sendText(pf, roomId, 'Le run a terminé en erreur — voir le détail dans Skiron.');
          }
        } catch (e) {
          logger.warn(`gateway ${pf.key}: envoi réponse impossible:`, String((e && e.message) || e).slice(0, 120));
        }
        // P4.8 — notification « 💾 Mémoire mise à jour » UNE FOIS à la fin du run, si une écriture
        // mémoire (add/patch/remove approuvé ou direct) a eu lieu PENDANT CE run (marqueur posé par
        // features/memory.js : set explicite applyPendingRow + re-check des mtimes au startRun).
        // Réglage settings.v9.memory.notifications : 'off'|'on' (défaut on). Envoi via deliverySend
        // → gate S1d respecté (room révoquée/non approuvée → aucun envoi, audité). Audit sans contenu.
        try {
          const touched = consumeMemoryTouched(ctx, session); // consomme le marqueur (une fois par run)
          if (touched && memoryNotificationsOn()) {
            const sent = await deliverySend(pf, roomId, '💾 Mémoire mise à jour', runMsg ? runMsg.userId : undefined);
            auditCall(ctx, pf.key, 'gateway.memory.notify', `${pf.key}:${roomId}`, sent ? 'sent' : 'delivery-refused'); // jamais de contenu
          }
        } catch (e) {
          logger.warn(`gateway ${pf.key}: notification mémoire impossible:`, String((e && e.message) || e).slice(0, 120));
        }
        // S1b — TOCTOU : re-vérifie le gate avant d'enchaîner le drain de la file ; si le chat a été
        // révoqué (ou l'utilisateur sorti de l'allowlist) pendant le run, on jette la file (audité)
        const q = queues.get(qk) || [];
        if (q.length && gateDeniesAtDrain(pf, roomId, q[0])) {
          dropQueueAfterGateRecheck(pf, roomId, 'after-gate-recheck');
          return;
        }
        await drain(pf, roomId);
      })().catch(() => {});
    });
  }

  // Pollers (un par plateforme, unref)
  for (const pf of Object.values(platforms)) {
    const timer = setInterval(() => {
      if (!pf.configured || !store.data[pf.key].enabled) return;
      pf.pollOnce((inc) => handleIncoming(pf, inc)).catch((e) => {
        logger.warn(`gateway ${pf.key}: poll impossible:`, String((e && e.message) || e).slice(0, 120));
      });
    }, pollSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  if (logger) {
    for (const pf of Object.values(platforms)) {
      logger.info(
        `gateway ${pf.key}: ${pf.configured ? `configurée (poll ${pollSec}s, enabled=${store.data[pf.key].enabled}, rooms=${Object.keys(store.data[pf.key].chats).length})` : 'non configurée (token absent ou base invalide)'}`
      );
    }
    // H2 — état de l'allowlist des expéditeurs au démarrage
    if (allowlistOn) logger.info(`gateway: allowlist expéditeurs active — ${allowedChats.size} room(s) autorisée(s) (VIBECODEWEB_GATEWAY_ALLOWED_CHATS)`);
    else logger.warn('gateway: VIBECODEWEB_GATEWAY_ALLOWED_CHATS vide — gateway ouverte à toutes les rooms (le pairing/ACL s\'applique néanmoins)');
    // F1/S1 — état des allowlists par utilisateur au démarrage
    if (anyUserAllowlist) {
      for (const k of PLATFORM_KEYS) {
        const s = allowedUsers[k];
        if (s) logger.info(`gateway: allowlist utilisateurs active pour ${k} — ${s.size} userId autorisé(s) (VIBECODEWEB_GATEWAY_ALLOWED_USERS / VIBECODEWEB_${k.toUpperCase()}_ALLOWED_USERS)`);
      }
    }
  }

  /* ---------- Routes ---------- */

  ctx.app.get('/api/gateway/status', wrap(ctx, 'GET', '/api/gateway/status', async (c) => {
    const out = {};
    for (const pf of Object.values(platforms)) out[pf.key] = pf.status();
    sendJson(c.res, 200, out);
  }));

  ctx.app.post('/api/gateway/:platform/toggle', wrap(ctx, 'POST', '/api/gateway/:platform/toggle', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    if (!pf.configured) throw new HttpError(503, 'not_configured', `token ${pf.key.toUpperCase()}_BOT_TOKEN non configuré côté serveur`);
    const body = c.body || {};
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    const wasOn = store.data[pf.key].enabled;
    store.data[pf.key].enabled = body.enabled;
    // F11(c) — PREMIÈRE activation (off → on, plateforme jamais initialisée) : snapshot des curseurs
    // à « maintenant » (dernier message de chaque salon) — l'historique n'est PAS traité comme nouveau
    if (body.enabled && !wasOn && !store.data[pf.key].initialized) {
      try {
        await pf.snapshot();
      } catch (e) {
        logger.warn(`gateway ${pf.key}: snapshot initial des curseurs impossible:`, String((e && e.message) || e).slice(0, 120));
        // p3c fail-closed (B11) : on ne marque PAS initialized=true en cas d'échec — il reste
        // false, le prochain pollOnce retente le snapshot (guard) et AUCUN historique n'est
        // traité comme nouveau entre-temps
      }
    }
    store.persist();
    auditCall(ctx, c.ip, 'gateway.toggle', pf.key, body.enabled ? 'on' : 'off');
    sendJson(c.res, 200, { [pf.key]: pf.status() });
  }));

  ctx.app.get('/api/gateway/:platform/chats', wrap(ctx, 'GET', '/api/gateway/:platform/chats', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const chats = store.data[pf.key].chats;
    const list = Object.entries(chats)
      // F11(a) — les entrées « tombstone » { cursor } (room pas encore mappée) ne sont PAS listées
      .filter(([id, m]) => m && m.sessionId && pf.validateRoomId(id))
      .map(([chatId, m]) => ({ chatId, sessionId: m.sessionId, title: m.title || null, createdAt: m.createdAt || null, profile: m.profile || null }))
      .sort((a, b) => a.chatId.localeCompare(b.chatId));
    sendJson(c.res, 200, { chats: list });
  }));

  ctx.app.post('/api/gateway/:platform/chats', wrap(ctx, 'POST', '/api/gateway/:platform/chats', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const body = c.body || {};
    const chatId = typeof body.chatId === 'string' || typeof body.chatId === 'number' ? String(body.chatId) : '';
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', `chatId invalide pour ${pf.key}`);
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !RE_ID.test(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!ctx.store.getSession(body.sessionId)) throw new HttpError(400, 'bad_request', 'sessionId inconnu');
      // F11(a) — préserve le curseur par salon éventuellement déjà posé (tombstone { cursor })
      const prev = store.data[pf.key].chats[chatId];
      store.data[pf.key].chats[chatId] = {
        sessionId: body.sessionId,
        title: `${pf.key}: ${chatId}`,
        createdAt: new Date().toISOString(),
        ...(prev && prev.cursor !== undefined ? { cursor: prev.cursor } : {}),
      };
    } else {
      ensureRoom(pf, chatId, body.label || chatId);
    }
    store.persist();
    const m = store.data[pf.key].chats[chatId];
    auditCall(ctx, c.ip, 'gateway.chat.link', `${pf.key}:${chatId}`, m.sessionId);
    sendJson(c.res, 201, { chat: { chatId, sessionId: m.sessionId, title: m.title } });
  }));

  ctx.app.delete('/api/gateway/:platform/chats/:chatId', wrap(ctx, 'DELETE', '/api/gateway/:platform/chats/:chatId', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const chatId = String(c.params.chatId || '');
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const chats = store.data[pf.key].chats;
    if (!chats[chatId] || !chats[chatId].sessionId) throw new HttpError(404, 'not_found', 'room non mappée');
    const sessionId = chats[chatId].sessionId;
    // F11(a) — le curseur PAR SALON est conservé (tombstone { cursor }) : les messages arrivés
    // entre-temps ne seront pas re-traités comme un historique à rejouer
    if (chats[chatId].cursor !== undefined) chats[chatId] = { cursor: chats[chatId].cursor };
    else delete chats[chatId];
    const qk = `${pf.key}:${chatId}`;
    queues.delete(qk);
    const pd = pendingDrain.get(qk); // M8 — annule aussi un drain différé (rate-limit room)
    if (pd) { clearTimeout(pd); pendingDrain.delete(qk); }
    lastRunAt.delete(qk);
    runMsgAt.delete(qk); // S1c — plus de re-check de gate à la prochaine fin de run pour cette room
    stopTyping(qk); // F11(f) — plus de « écrit… » pour cette room
    store.persist();
    auditCall(ctx, c.ip, 'gateway.chat.unlink', `${pf.key}:${chatId}`, sessionId);
    sendJson(c.res, 200, { ok: true });
  }));

  // Test manuel : simule un message entrant (sans appeler la plateforme)
  ctx.app.post('/api/gateway/:platform/test', wrap(ctx, 'POST', '/api/gateway/:platform/test', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const body = c.body || {};
    const chatId = String(body.chatId || '');
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > MAX_IN_TEXT) throw new HttpError(400, 'bad_request', `text requis (1..${MAX_IN_TEXT} car.)`);
    // passe par handleIncoming : les « /commandes » bot sont traitées, le reste est enfilé
    // B2 §48.2 — isPrivate/userId optionnels (défaut : chat privé) pour simuler privé vs groupe
    await handleIncoming(pf, {
      roomId: chatId,
      text: text.slice(0, MAX_IN_TEXT),
      label: body.label || chatId,
      isPrivate: body.isPrivate !== undefined ? Boolean(body.isPrivate) : true,
      userId: body.userId !== undefined ? String(body.userId) : undefined,
    });
    const depth = (queues.get(`${pf.key}:${chatId}`) || []).length;
    auditCall(ctx, c.ip, 'gateway.test', `${pf.key}:${chatId}`, `len:${text.length}`);
    sendJson(c.res, 202, { enqueued: depth > 0, queueDepth: depth });
  }));

  // §32 — envoi PUSH direct vers une room (sans lancer de run) : le serveur joue le rôle du bot
  ctx.app.post('/api/gateway/:platform/send', wrap(ctx, 'POST', '/api/gateway/:platform/send', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    if (!pf.configured) throw new HttpError(503, 'not_configured', `plateforme ${pf.key} non configurée (token manquant)`);
    const body = c.body || {};
    const chatId = String(body.chatId || '');
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > pf.textMax) throw new HttpError(400, 'bad_request', `text requis (1..${pf.textMax} car.)`);
    // p3c — S1d : le gate de livraison (isRoomAllowed H2 + isApproved si pairing actif +
    // userGateDenies) est vérifié AVANT tout envoi — si le gate refuse → 403 delivery_gate et
    // AUCUN envoi côté plateforme (audit « delivery-gate », jamais de contenu).
    // p3d (relecteur verify-p3c finding 3) — le REFUS DU GATE (403 delivery_gate) est distingué
    // de l'ÉCHEC D'ENVOI (502 send_failed) : deliverySend renvoyait false dans les DEUX cas, la
    // route répondait donc 403 même quand le gate avait accepté mais l'API plateforme était down.
    const why = deliveryGateDenies(pf, chatId, undefined);
    if (why) {
      auditCall(ctx, pf.key, 'gateway.message.dropped', `${pf.key}:${chatId}`, 'delivery-gate'); // jamais de contenu
      logger.warn(`gateway ${pf.key}: livraison vers la room ${chatId} REFUSÉE par le gate (${why}) — aucun envoi (delivery-gate)`);
      throw new HttpError(403, 'delivery_gate', `livraison refusée par le gate (${why})`);
    }
    try {
      await sendText(pf, chatId, text); // F11(e) — réponse découpée si > textMax
    } catch (e) {
      auditCall(ctx, c.ip, 'gateway.send', `${pf.key}:${chatId}`, 'send_failed'); // jamais de contenu
      logger.warn(`gateway ${pf.key}: envoi vers la room ${chatId} a échoué:`, String((e && e.message) || e).slice(0, 120));
      throw new HttpError(502, 'send_failed', `envoi vers ${pf.key} impossible (${String((e && e.message) || e).slice(0, 80)})`);
    }
    auditCall(ctx, c.ip, 'gateway.send', `${pf.key}:${chatId}`, `len:${text.length}`); // jamais le contenu
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- B2 §48.2 — routes pairing / ACL (façon Hermes) ---------- */

  // Valide le corps { platform, chatId } des routes pairing : whitelist de plateformes + chatId RE_ID
  // (et valide pour la plateforme : telegram ^-?\d{1,19}$, discord snowflake, slack ^[A-Za-z0-9]{1,24}$, whatsapp wa_id)
  function pairingBody(c) {
    const body = c.body || {};
    const platform = String(body.platform || '');
    if (!isPairingPlatform(platform)) {
      throw new HttpError(400, 'bad_request', `platform invalide (attendu ${PAIRING_PLATFORMS.join('|')})`);
    }
    const chatId = String(body.chatId || '');
    if (!RE_ID.test(chatId) || !platforms[platform].validateRoomId(chatId)) {
      throw new HttpError(400, 'bad_request', `chatId invalide pour ${platform}`);
    }
    return { platform, chatId };
  }

  // GET /api/pairing → { config, pending:[…] (avec code, UI admin), approved:[…] }
  // F1/S1 — les demandes expirées (> 1 h) sont purgées avant lecture (et persistées)
  ctx.app.get('/api/pairing', wrap(ctx, 'GET', '/api/pairing', async (c) => {
    const pruned = pruneExpiredPending(pairing.data);
    if (pruned > 0) pairing.persist();
    sendJson(c.res, 200, {
      config: pairing.data.config,
      pending: listPending(pairing.data),
      approved: listApproved(pairing.data),
    });
  }));

  // PATCH /api/pairing/config { allowAllUsers?, pairingRequired?, dmOnly? } (booléens stricts) → { config }
  ctx.app.patch('/api/pairing/config', wrap(ctx, 'PATCH', '/api/pairing/config', async (c) => {
    const r = applyConfigPatch(pairing.data.config, c.body);
    if (!r.ok) throw new HttpError(400, 'bad_request', r.error);
    pairing.data.config = r.config;
    pairing.persist();
    auditCall(ctx, c.ip, 'pairing.config', Object.keys(c.body || {}).join(',') || '-', 'ok');
    if (pairingDisabled) logger.warn('gateway pairing: config modifiée MAIS barrière désactivée (VIBECODEWEB_PAIRING=0)');
    sendJson(c.res, 200, { config: pairing.data.config });
  }));

  // POST /api/pairing/approve { platform, chatId } → 200 { approved } + message de bienvenue envoyé au chat
  ctx.app.post('/api/pairing/approve', wrap(ctx, 'POST', '/api/pairing/approve', async (c) => {
    const { platform, chatId } = pairingBody(c);
    const key = pairingKey(platform, chatId);
    const entry = approveChat(pairing.data, platform, chatId, { by: 'admin' });
    pairing.persist();
    // audit : la clé platform:chatId uniquement — JAMAIS le code du pending
    auditCall(ctx, c.ip, 'pairing.approve', key, 'ok');
    const pf = platforms[platform];
    if (pf.configured) await pf.sendReply(chatId, PAIRING_WELCOME).catch(() => {});
    sendJson(c.res, 200, { approved: entry });
  }));

  // POST /api/pairing/reject { platform, chatId } → { ok:true } (supprime le pending, pas de run, pas de message)
  ctx.app.post('/api/pairing/reject', wrap(ctx, 'POST', '/api/pairing/reject', async (c) => {
    const { platform, chatId } = pairingBody(c);
    const key = pairingKey(platform, chatId);
    rejectPending(pairing.data, platform, chatId);
    ackedPairing.delete(key); // une nouvelle demande devra être acquittée à nouveau
    pairing.persist();
    auditCall(ctx, c.ip, 'pairing.reject', key, 'ok');
    sendJson(c.res, 200, { ok: true });
  }));

  // DELETE /api/pairing/approved/:platform/:chatId → { ok:true } (révoque l'approbation ; 404 si non approuvé)
  ctx.app.delete('/api/pairing/approved/:platform/:chatId', wrap(ctx, 'DELETE', '/api/pairing/approved/:platform/:chatId', async (c) => {
    const platform = String(c.params.platform || '');
    if (!isPairingPlatform(platform)) throw new HttpError(404, 'not_found', `plateforme inconnue (${PAIRING_PLATFORMS.join('|')})`);
    const chatId = String(c.params.chatId || '');
    if (!RE_ID.test(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    const key = pairingKey(platform, chatId);
    if (!revokeApproved(pairing.data, platform, chatId)) throw new HttpError(404, 'not_found', 'chat non approuvé');
    ackedPairing.delete(key);
    pairing.persist();
    // S1b — TOCTOU : la révocation purge aussi la file et le drain différé de ce chat (comme
    // DELETE /api/gateway/:platform/chats/:chatId) → aucun run ne partira d'un message enfilé
    const qk = `${platform}:${chatId}`;
    queues.delete(qk);
    const pd = pendingDrain.get(qk);
    if (pd) { clearTimeout(pd); pendingDrain.delete(qk); }
    lastRunAt.delete(qk);
    runMsgAt.delete(qk); // S1c — la réponse du run en cours ne devra PAS partir (re-check gate avant sendReply)
    stopTyping(qk); // F11(f) — plus de « écrit… » pour cette room
    auditCall(ctx, c.ip, 'pairing.revoke', key, 'ok');
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- Webhook WhatsApp (routes PUBLIQUES mais protégées : secret de path + verify token,
   * comparés en temps constant via HMAC-SHA256 ; Meta n'envoie ni cookie ni X-Requested-With) ----------
   * { public: true } (S5) : le core n'exige ni auth ni X-Requested-With AVANT le corps sur ces
   * routes — la protection vient du secret de path (+ HMAC X-Hub-Signature-256 si app secret).
   * S5b (résidu relecteur verify-S5) : le POST est enregistré avec { public:true, maxBody:256 KiB,
   * preBody } — le hook preBody du core exécute waWebhookGate() AVANT toute lecture du corps
   * (rate-limit M8 → 429, secret de path → 403, B5 → 404, non configuré → 503, app secret requis
   * absent → 403) : aucune lecture de corps avant ces checks ; 413 au-delà de 256 KiB seulement
   * APRÈS qu'ils ont passé. Le GET handshake reste public, sans corps, sans preBody. */

  const waVerifyToken = String(process.env.WHATSAPP_VERIFY_TOKEN || '');
  const waWebhookSecret = String(process.env.WHATSAPP_WEBHOOK_SECRET || '');
  const secretEq = (a, b) => {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
  };

  // M7 — App Secret de l'app Meta (OPTIONNEL) : si défini, le POST webhook doit porter un header
  // X-Hub-Signature-256: sha256=<hex> valide (HMAC-SHA256 du body, comparaison en temps constant → 403 sinon).
  // Ne jamais logger ce secret ni la signature.
  const waAppSecret = String(process.env.VIBECODEWEB_WHATSAPP_APP_SECRET || process.env.WHATSAPP_APP_SECRET || '');

  // S1b — si une allowlist utilisateurs est définie pour whatsapp (VIBECODEWEB_WHATSAPP_ALLOWED_USERS
  // ou VIBECODEWEB_GATEWAY_ALLOWED_USERS non vide), VIBECODEWEB_WHATSAPP_APP_SECRET (HMAC) devient
  // OBLIGATOIRE : sans lui le POST webhook est REFUSÉ 403 (fail-closed) — sinon la connaissance seule
  // du secret de path permettrait d'usurper m.from et de passer l'allowlist utilisateurs.
  const waUserAllowlist = resolveAllowedUsers(process.env, 'whatsapp');
  const waAppSecretRequired = waUserAllowlist !== null;
  if (waAppSecretRequired && !waAppSecret) {
    logger.warn('gateway whatsapp: allowlist utilisateurs whatsapp définie MAIS VIBECODEWEB_WHATSAPP_APP_SECRET absent — le POST webhook sera REFUSÉ (403, fail-closed) tant que le secret HMAC n\'est pas configuré');
  } else if (waAppSecret) {
    logger.info('gateway whatsapp: VIBECODEWEB_WHATSAPP_APP_SECRET configuré — X-Hub-Signature-256 exigée et vérifiée sur chaque POST webhook (fail-closed)');
  }

  /* M8 — rate-limit du webhook WhatsApp par IP (map mémoire, fenêtre glissante 60 s) : 30 req/min → 429. */
  const waWebhookHits = new Map(); // ip -> timestamps des requêtes dans la fenêtre
  function waWebhookRateLimited(ip) {
    const now = Date.now();
    const key = String(ip || '-');
    const arr = (waWebhookHits.get(key) || []).filter((t) => now - t < WA_WEBHOOK_RL_WINDOW_MS);
    if (arr.length >= WA_WEBHOOK_RL_MAX) { waWebhookHits.set(key, arr); return true; }
    arr.push(now);
    waWebhookHits.set(key, arr);
    if (waWebhookHits.size > 10_000) { // balayage lazy anti-fuite mémoire (clés mortes)
      for (const [k, v] of waWebhookHits) {
        if (!v.length || now - v[v.length - 1] >= WA_WEBHOOK_RL_WINDOW_MS) waWebhookHits.delete(k);
      }
    }
    return false;
  }

  // S5b — plafond du corps du webhook WhatsApp : un payload Meta valide (quelques messages/PJ)
  // tient largement en 256 KiB ; au-delà → 413, appliqué APRÈS les checks preBody (waWebhookGate).
  const WA_WEBHOOK_MAX_BODY = 256 * 1024;

  /* S5b — gate du webhook exécutée AVANT lecture du corps (tous ces checks n'ont pas besoin du
   * body) : rate-limit M8 par IP (429) → secret de path (403, comparaison en temps constant) →
   * B5 plateforme désactivée (404) → [POST seulement] plateforme non configurée (503) → app
   * secret requis mais absent (403 fail-closed S1b). Retourne { ok:true } ou le verdict de refus
   * { ok:false, status, code, message, headers } — consommé par le hook preBody du core (réponse
   * sans lire le corps) ou, à défaut, par le handler lui-même. Audite la raison, jamais de secret.
   * `post:true` ajoute les checks propres au POST (la handshake GET n'en a pas besoin). */
  function waWebhookGate(params, ip, via, { post = false } = {}) {
    const who = String(ip || '-');
    const aud = (reason) => auditCall(ctx, who, 'gateway.webhook', `whatsapp:${via}`, reason);
    // M8 — rate-limit par IP (30 req/min) → 429
    if (waWebhookRateLimited(who)) {
      aud('rate_limited');
      return { ok: false, status: 429, code: 'rate_limited', message: `trop de requêtes (max ${WA_WEBHOOK_RL_MAX} req/min/IP)`, headers: { 'Retry-After': '60' } };
    }
    // secret de path → 403 (HMAC-SHA256 des deux côtés, temps constant)
    if (!secretEq(String((params && params.secret) || ''), waWebhookSecret)) {
      aud('forbidden');
      return { ok: false, status: 403, code: 'forbidden', message: 'secret invalide' };
    }
    // B5 — plateforme whatsapp désactivée → le webhook n'existe pas (404)
    if (!store.data.whatsapp.enabled) {
      aud('disabled');
      return { ok: false, status: 404, code: 'not_found', message: 'webhook whatsapp désactivé (plateforme off)' };
    }
    if (post) {
      if (!platforms.whatsapp.configured) {
        aud('not_configured');
        return { ok: false, status: 503, code: 'not_configured', message: 'WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID non configurés' };
      }
      // S1b — fail-closed : allowlist utilisateurs whatsapp définie → VIBECODEWEB_WHATSAPP_APP_SECRET
      // OBLIGATOIRE ; sans lui le webhook est refusé 403 (la connaissance seule du secret de path
      // permettrait d'usurper m.from). Audit sans jamais logger le secret.
      if (waAppSecretRequired && !waAppSecret) {
        aud('missing_app_secret');
        return { ok: false, status: 403, code: 'forbidden', message: 'VIBECODEWEB_WHATSAPP_APP_SECRET requis (allowlist utilisateurs whatsapp définie) — webhook refusé (fail-closed)' };
      }
    }
    return { ok: true };
  }

  /* M7 + S8 — vérification de X-Hub-Signature-256 (jamais de log du secret ni de la signature).
   * Le core (src/core/httpd.js, S8) pose req.rawBody = Buffer brut du corps AVANT JSON.parse :
   * le HMAC est calculé sur ces octets exacts — Meta échappe les caractères non ASCII (« é »)
   * et les « / » (« \/ ») dans ses payloads, une re-sérialisation du JSON parsé ne redonnerait
   * PAS les octets signés. FAIL-CLOSED : si l'app secret est défini et que req.rawBody est absent,
   * la vérification échoue (403) — on ne retombe jamais sur une signature calculée sur du JSON
   * re-sérialisé quand un secret est configuré. */
  function verifyHubSignature(req, body) {
    if (!waAppSecret) return true; // secret non configuré → vérification non requise (S1b : impossible si allowlist whatsapp définie, le POST est déjà refusé 403 avant)
    const sig = String((req && req.headers && req.headers['x-hub-signature-256']) || '');
    const m = /^sha256=([0-9a-f]{64})$/i.exec(sig);
    if (!m) return false;
    // S8 — HMAC sur le corps BRUT ; fail-closed si rawBody absent (app secret défini → 403)
    if (!req || req.rawBody === undefined || req.rawBody === null) return false;
    const raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(String(req.rawBody), 'utf8');
    const expectedHex = crypto.createHmac('sha256', waAppSecret).update(raw).digest('hex');
    // hachage des deux hex (longueur fixe) puis timingSafeEqual → comparaison en temps constant
    const ha = crypto.createHash('sha256').update(expectedHex).digest();
    const hb = crypto.createHash('sha256').update(m[1].toLowerCase()).digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  ctx.app.get('/api/gateway/whatsapp/webhook/:secret', async (c) => {
    const { res, params, query, ip } = c;
    // S5b — gate sans corps (le handshake GET n'en a pas) : rate-limit M8 → 429, secret de path
    // → 403, B5 plateforme désactivée → 404 (via le même waWebhookGate que le preBody du POST)
    const g = waWebhookGate(params, ip, 'get');
    if (!g.ok) {
      sendJson(res, g.status, { error: g.code, message: g.message }, g.headers || {});
      return;
    }
    if (query['hub.mode'] === 'subscribe' && secretEq(query['hub.verify_token'], waVerifyToken)) {
      auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:get', 'verify-ok');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(query['hub.challenge'] || ''));
      return;
    }
    auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:get', 'verify-failed');
    sendJson(res, 403, { error: 'forbidden', message: 'vérification échouée' });
  }, { public: true }); // S5 — route publique (handshake GET Meta : ni auth ni X-Requested-With)

  ctx.app.post('/api/gateway/whatsapp/webhook/:secret', async (c) => {
    const { res, params, body, req, ip } = c;
    // S5b — gate (rate-limit M8 + secret de path + B5 + config + app secret requis) : quand la
    // requête passe par le core, le hook preBody ci-dessous l'a DÉJÀ exécutée AVANT la lecture
    // du corps et posé req.waWebhookGateOk (pas de double comptage du rate-limit) ; on ne la
    // rejoue ici que si le handler est appelé directement (hors core, ex. test unitaire).
    if (!req.waWebhookGateOk) {
      const g = waWebhookGate(params, ip, 'post', { post: true });
      if (!g.ok) {
        sendJson(res, g.status, { error: g.code, message: g.message }, g.headers || {});
        return;
      }
    }
    const pf = platforms.whatsapp;
    // M7 — App Secret défini → X-Hub-Signature-256 exigée (fail-closed, comparaison en temps
    // constant). Ce check a BESOIN du corps brut (req.rawBody, S8) : il reste dans le handler,
    // APRÈS lecture du corps (plafonné à maxBody 256 KiB, S5b).
    if (!verifyHubSignature(req, body)) {
      auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:post', 'bad_signature');
      sendJson(res, 403, { error: 'forbidden', message: 'signature X-Hub-Signature-256 absente ou invalide' });
      return;
    }
    // F11(d) — dédup par message.id (SYNCHRONE, data/gateway-seen.json, purge 48 h) : un webhook
    // rejoué par Meta (retry) ne re-déclenche AUCUN run. Les id vus sont marqués AVANT la réponse,
    // ce qui ferme la fenêtre de course entre deux POST concurrents.
    const extracted = pf.extractWebhookMessages(body);
    const accepted = [];
    let dup = 0;
    for (const item of extracted) {
      // p3c — fail-closed : la clé de dédup est TOUJOURS dérivée — message.id si présent,
      // sinon sha256 du payload brut canonique de l'item (« whatsapp:sha256:<hex> ») ; sans
      // aucune des deux → le message est ignoré (compté dup), jamais traité deux fois ni
      // jamais traité sans clé stable.
      const k = item.msgId ? `whatsapp:${item.msgId}` : (item.fallbackHash ? `whatsapp:sha256:${item.fallbackHash}` : null);
      if (!k) { dup++; continue; } // fail-closed : aucune clé stable → ignoré
      if (waSeen.has(k)) { dup++; continue; } // déjà traité → ignoré (200 quand même)
      waSeen.mark(k);
      accepted.push(item.inc);
    }
    if (dup > 0) auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:post', `duplicates:${dup}`); // jamais d'id ni contenu
    waSeen.persist();
    // F11(d) — phase 1 (await, rapide et déterministe) : gate + commandes + mapping + enqueue ;
    // les PJ et le run sont DIFFÉRÉS (deferAttachments/preDrainOnly) → la réponse 200 part
    // IMMÉDIATEMENT, sans attendre les téléchargements de PJ ni le démarrage du run
    const rooms = new Set();
    try {
      for (const inc of accepted) {
        await handleIncoming(pf, inc, { preDrainOnly: true, deferAttachments: true });
        rooms.add(String(inc.roomId));
      }
    } catch (e) {
      logger.warn('gateway whatsapp: payload illisible:', String((e && e.message) || e).slice(0, 120));
    }
    sendJson(res, 200, { ok: true, processed: accepted.length });
    // phase 2 (async, APRÈS le 200) : drain des rooms concernées → PJ téléchargées puis runs lancés
    void (async () => {
      for (const roomId of rooms) {
        try { await drain(pf, roomId); } catch (e) {
          logger.warn('gateway whatsapp: drain async a échoué:', String((e && e.message) || e).slice(0, 120));
        }
      }
      auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:post', `messages:${accepted.length}`); // jamais de contenu
    })();
  }, {
    public: true, // S5 — route publique (POST Meta : ni auth ni X-Requested-With)
    maxBody: WA_WEBHOOK_MAX_BODY, // S5b — 256 KiB : 413 au-delà, APRÈS les checks preBody
    // S5b — checks SANS lecture du corps (hook preBody du core, exécuté avant parseJsonBody) :
    // rate-limit M8 → 429, secret de path → 403, B5 → 404, non configuré → 503, app secret
    // requis absent → 403. Si le gate refuse, le core répond sans lire le corps (drain) ;
    // sinon il lit le corps (plafond maxBody) puis appelle le handler (qui re-vérifie la
    // signature HMAC, seul check ayant besoin du body).
    preBody: (req, params, ip) => {
      const g = waWebhookGate(params, ip, 'post', { post: true });
      if (g.ok) {
        req.waWebhookGateOk = true; // le handler ne recomptera pas le rate-limit
        return null;
      }
      return g; // { ok:false, status, code, message, headers } → réponse sans lire le corps
    },
  });

  /* ---------- P5.6 — routes publiques d'INTERACTIONS (clics sur les boutons d'approbation) ----------
   * Discord et Slack ne livrent pas les clics de boutons par polling : ils POSTent une interaction
   * sur une URL publique. Deux petites routes publiques (même pattern que le webhook WhatsApp :
   * { public:true, maxBody:256 KiB, preBody }) :
   *   POST /api/gateway/discord/interactions  — vérif ed25519 (X-Signature-Ed25519 +
   *     X-Signature-Timestamp sur req.rawBody, clé publique DISCORD_PUBLIC_KEY) ; PING (type 1) →
   *     PONG ; MESSAGE_COMPONENT (type 3) avec custom_id « appr:<id>:<decision> » → decide +
   *     réponse type 4 (le message édité « approuvé par <by> », composants retirés).
   *   POST /api/gateway/slack/interactions    — vérif HMAC v0 (X-Slack-Signature =
   *     v0=HMAC_SHA256(signing_secret, "v0:<ts>:<rawBody>"), SLACK_SIGNING_SECRET, ts à ±5 min) ;
   *     url_verification → challenge ; block_actions (action_id « appr:… ») → decide + 200.
   *     NB : le parser de corps du core (httpd.js) n'accepte que application/json → un payload
   *     Slack form-encoded (default) est refusé 400 AVANT le handler ; pour Slack, le chemin
   *     FIABLE reste la réponse texte « oui/non » (poll). La route JSON couvre un relais/proxy
   *     qui re-encode en JSON.
   * Fail-closed : clé de vérification absente → 503 (preBody, avant lecture du corps) ; signature
   * invalide → 401 ; plateforme désactivée → 404 ; rate-limit 30 req/min/IP → 429. Audit sans
   * contenu (jamais le toolTitle). */
  const INTERACTION_RL_WINDOW_MS = 60_000;
  const INTERACTION_RL_MAX = 30;
  const interHits = new Map(); // ip -> timestamps dans la fenêtre
  function interactionRateLimited(ip) {
    const now = Date.now();
    const key = String(ip || '-');
    const arr = (interHits.get(key) || []).filter((t) => now - t < INTERACTION_RL_WINDOW_MS);
    if (arr.length >= INTERACTION_RL_MAX) { interHits.set(key, arr); return true; }
    arr.push(now);
    interHits.set(key, arr);
    if (interHits.size > 10_000) {
      for (const [k, v] of interHits) {
        if (!v.length || now - v[v.length - 1] >= INTERACTION_RL_WINDOW_MS) interHits.delete(k);
      }
    }
    return false;
  }
  const INTERACTION_MAX_BODY = 256 * 1024;

  // Discord — clé publique ed25519 (hex 64 octets) ; l'objet clé est mis en cache
  const dcPublicKey = String(process.env.DISCORD_PUBLIC_KEY || '');
  let dcKeyObj = null;
  function dcVerifySignature(req) {
    const sig = String((req.headers && req.headers['x-signature-ed25519']) || '');
    const ts = String((req.headers && req.headers['x-signature-timestamp']) || '');
    if (!/^[0-9a-f]{128}$/i.test(sig) || !ts || !Buffer.isBuffer(req.rawBody)) return false;
    // verify-p5 F3 — fraîcheur du timestamp (±5 min, comme Slack) : anti-rejeu d'une interaction signée
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum * 1000) > 300_000) return false;
    try {
      if (!dcKeyObj) {
        const raw = Buffer.from(dcPublicKey, 'hex');
        if (raw.length !== 32) return false; // clé ed25519 brute = 32 octets (64 hex)
        // SPKI DER d'une clé ed25519 : préfixe fixe 302a300506032b6570032100 + clé brute 32 o
        const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
        dcKeyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
      }
      const msg = Buffer.concat([Buffer.from(ts, 'utf8'), req.rawBody]);
      return crypto.verify(null, msg, dcKeyObj, Buffer.from(sig, 'hex')); // ed25519 : algo null
    } catch {
      return false;
    }
  }

  ctx.app.post('/api/gateway/discord/interactions', async (c) => {
    const { res, req, body, ip } = c;
    if (!dcVerifySignature(req)) {
      auditCall(ctx, ip, 'gateway.interaction', 'discord', 'bad_signature');
      sendJson(res, 401, { error: 'unauthorized', message: 'signature Discord invalide' });
      return;
    }
    // PING → PONG (vérification d'URL par Discord)
    if (body && body.type === 1) {
      sendJson(res, 200, { type: 1 });
      return;
    }
    // MESSAGE_COMPONENT (type 3) : custom_id « appr:<id>:<decision> » sur le salon d'origine
    if (body && body.type === 3 && body.data && typeof body.data.custom_id === 'string') {
      const m = RE_APPR_CB.exec(body.data.custom_id);
      if (m) {
        const pf = platforms.discord;
        const roomId = String(body.channel_id || (body.channel && body.channel.id) || '');
        const userId = body.member && body.member.user && body.member.user.id != null
          ? String(body.member.user.id)
          : (body.user && body.user.id != null ? String(body.user.id) : undefined);
        const [, approvalId, decision] = m;
        const ok = pf.validateRoomId(roomId) && isRoomAllowed(pf, roomId)
          ? decideApprovalFromChat(pf, roomId, userId, approvalId, decision)
          : false;
        if (ok) {
          const by = `discord:${userId != null && userId !== '' ? String(userId) : '-'}`;
          // type 4 = mise à jour du message d'origine (boutons retirés, verdict affiché)
          sendJson(res, 200, { type: 4, data: { content: `${decision === 'allow_once' ? '✅ Approuvé' : '❌ Refusé'} par ${by}`, components: [] } });
          return;
        }
        sendJson(res, 200, { type: 6 }); // defer sans édition (non approbateur / déjà résolue)
        return;
      }
    }
    sendJson(res, 200, { ok: true }); // interaction hors approbation → acquittée, ignorée
  }, {
    public: true, // route publique (interactions Discord : ni cookie ni X-Requested-With)
    maxBody: INTERACTION_MAX_BODY,
    preBody: (req, params, ip) => {
      if (interactionRateLimited(ip)) return { ok: false, status: 429, code: 'rate_limited', message: `trop de requêtes (max ${INTERACTION_RL_MAX} req/min/IP)`, headers: { 'Retry-After': '60' } };
      if (!store.data.discord.enabled) return { ok: false, status: 404, code: 'not_found', message: 'plateforme discord désactivée' };
      if (!dcPublicKey) return { ok: false, status: 503, code: 'not_configured', message: 'DISCORD_PUBLIC_KEY non configuré — interactions indisponibles (réponse texte « oui/non » disponible)' };
      if (!req.headers['x-signature-ed25519'] || !req.headers['x-signature-timestamp']) {
        return { ok: false, status: 401, code: 'unauthorized', message: 'headers X-Signature-Ed25519 / X-Signature-Timestamp requis' };
      }
      return null;
    },
  });

  // Slack — secret de signature (SLACK_SIGNING_SECRET) ; vérification HMAC v0 sur req.rawBody
  const slackSigningSecret = String(process.env.SLACK_SIGNING_SECRET || '');
  function slackVerifySignature(req) {
    if (!slackSigningSecret) return false;
    const ts = String((req.headers && req.headers['x-slack-request-timestamp']) || '');
    const sig = String((req.headers && req.headers['x-slack-signature']) || '');
    const m = /^v0=([0-9a-f]{64})$/i.exec(sig);
    if (!m || !/^\d+$/.test(ts) || !Buffer.isBuffer(req.rawBody)) return false;
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // anti-rejeu ±5 min
    const base = `v0:${ts}:${req.rawBody.toString('utf8')}`;
    const expected = 'v0=' + crypto.createHmac('sha256', slackSigningSecret).update(base).digest('hex');
    // comparaison en temps constant sur la chaîne complète « v0=<hex> » (67 car.) des deux côtés
    const ha = crypto.createHash('sha256').update(expected).digest();
    const hb = crypto.createHash('sha256').update(sig.toLowerCase()).digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  ctx.app.post('/api/gateway/slack/interactions', async (c) => {
    const { res, req, body, ip } = c;
    if (!slackVerifySignature(req)) {
      auditCall(ctx, ip, 'gateway.interaction', 'slack', 'bad_signature');
      sendJson(res, 401, { error: 'unauthorized', message: 'signature Slack invalide' });
      return;
    }
    // url_verification (handshake Slack) → challenge
    if (body && body.type === 'url_verification') {
      sendJson(res, 200, { challenge: String(body.challenge || '') });
      return;
    }
    // block_actions / interactive : actions[].action_id « appr:<id>:<decision> »
    const action = body && (body.type === 'block_actions' || body.type === 'interactive')
      && Array.isArray(body.actions) && body.actions[0];
    if (action && typeof action.action_id === 'string') {
      const m = RE_APPR_CB.exec(action.action_id);
      if (m) {
        const pf = platforms.slack;
        const roomId = String((body.channel && body.channel.id) || body.channel_id || '');
        const userId = body.user && body.user.id != null ? String(body.user.id) : undefined;
        const [, approvalId, decision] = m;
        if (pf.validateRoomId(roomId) && isRoomAllowed(pf, roomId)) {
          decideApprovalFromChat(pf, roomId, userId, approvalId, decision);
        }
      }
    }
    sendJson(res, 200, { ok: true }); // Slack exige un 200 rapide
  }, {
    public: true,
    maxBody: INTERACTION_MAX_BODY,
    preBody: (req, params, ip) => {
      if (interactionRateLimited(ip)) return { ok: false, status: 429, code: 'rate_limited', message: `trop de requêtes (max ${INTERACTION_RL_MAX} req/min/IP)`, headers: { 'Retry-After': '60' } };
      if (!store.data.slack.enabled) return { ok: false, status: 404, code: 'not_found', message: 'plateforme slack désactivée' };
      if (!slackSigningSecret) return { ok: false, status: 503, code: 'not_configured', message: 'SLACK_SIGNING_SECRET non configuré — interactions indisponibles (réponse texte « oui/non » disponible)' };
      if (!req.headers['x-slack-signature'] || !req.headers['x-slack-request-timestamp']) {
        return { ok: false, status: 401, code: 'unauthorized', message: 'headers X-Slack-Signature / X-Slack-Request-Timestamp requis' };
      }
      return null;
    },
  });

  // §24 — notification cross-feature : les jobs cron (champ deliver) envoient leur résultat à une room
  // S1d — gate de livraison AVANT tout sendReply (isRoomAllowed + isApproved si pairing actif +
  // userGateDenies si pertinent) : si refus → aucun envoi, audité « delivery-gate », false
  ctx.gatewaySend = (platform, roomId, text) => {
    const pf = platforms[String(platform || '')];
    if (!pf || !pf.configured || !pf.validateRoomId(String(roomId || ''))) return Promise.resolve(false);
    return deliverySend(pf, String(roomId), text, undefined);
  };

  // B2 §48.2 — runtime exposé à l'export de module sendToPlatform (B3 l'importe en lecture seule)
  // S1d — deliverySend/deliveryGateDenies exposés pour le re-check du gate de livraison
  gatewayRuntime = { ctx, platforms, store, pairing, deliverySend, deliveryGateDenies };

  /* ---------- P5.4 — outbox « vcw_send_message » (pont MCP → serveur) ----------
   * Le pont MCP (process fils : ni token serveur ni tokens bot) dépose les messages à envoyer
   * dans data/gateway-outbox.json sous verrou cross-process ; ce poller (toutes les 2 s, unref)
   * les livre via sendToPlatform (export §48.2 — le gate de livraison S1d est re-vérifié à
   * l'envoi : room non approuvée → AUCUN envoi, message marqué « dropped » + audité).
   * Claim en deux phases pour ne JAMAIS tenir le verrou (sync) pendant un appel réseau :
   *   1. sous verrou : pending → 'sending' (+ attempts + claimedAt) ;
   *   2. hors verrou : sendToPlatform ;
   *   3. sous verrou : 'sent' | 'dropped' (gate) | 'failed' (5 tentatives) | repasse 'pending'.
   * F1 (verify-p5c) — réclamation anti-crash : un message resté 'sending' (crash entre 1 et 3)
   * repasse 'pending' au boot du poller et à chaque tick si claimedAt > 60 s → jamais perdu.
   * F8 (verify-p5c) — si l'outbox n'existe pas, le poller ne prend PAS le verrou (pas de
   * fichier .lock créé toutes les 2 s).
   * Audit = ids + room uniquement, JAMAIS le contenu du message. */
  const OUTBOX_FILE = path.join(dataDir(ctx), 'gateway-outbox.json');
  const OUTBOX_LOCK = OUTBOX_FILE + '.lock';
  const OUTBOX_MAX_PENDING = 500;
  const OUTBOX_KEEP_DONE = 100;
  const OUTBOX_MAX_ATTEMPTS = 5;
  // F1 (verify-p5c) — un claim « sending » orphelin (crash entre la phase 1 et la finalisation)
  // est réclamé : repasse 'pending' au boot du poller, et à chaque tick s'il date de > 60 s.
  const OUTBOX_CLAIM_STALE_MS = 60_000;
  function loadOutbox() {
    try {
      const raw = JSON.parse(fs.readFileSync(OUTBOX_FILE, 'utf8'));
      const arr = raw && Array.isArray(raw.messages) ? raw.messages : [];
      return { messages: arr.filter((m) => m && typeof m === 'object' && typeof m.id === 'string') };
    } catch {
      return { messages: [] };
    }
  }
  function saveOutbox(ob) {
    try { fs.mkdirSync(path.dirname(OUTBOX_FILE), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${OUTBOX_FILE}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(ob, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, OUTBOX_FILE);
      try { fs.chmodSync(OUTBOX_FILE, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }
  function pruneOutbox(ob) {
    const pending = ob.messages.filter((m) => m.status === 'pending' || m.status === 'sending');
    const done = ob.messages.filter((m) => m.status !== 'pending' && m.status !== 'sending');
    ob.messages = [...pending.slice(-OUTBOX_MAX_PENDING), ...done.slice(-OUTBOX_KEEP_DONE)];
  }
  let outboxTicking = false;
  async function pollOutbox(atBoot = false) {
    if (outboxTicking) return;
    outboxTicking = true;
    try {
      // F8 (verify-p5c) — si l'outbox n'existe pas, ne PAS prendre le verrou cross-process :
      // aucun fichier <outbox>.lock n'est créé toutes les 2 s pour un simple test d'existence.
      if (!fs.existsSync(OUTBOX_FILE)) return;
      // phase 1 (sous verrou) : réclamation des claims orphelins PUIS claim des messages pending
      const todo = withLockSync(OUTBOX_LOCK, () => {
        const ob = loadOutbox();
        const picked = [];
        let changed = false;
        // F1 (verify-p5c) — réclamation : un message encore 'sending' est un claim resté entre
        // la phase 1 et la finalisation (crash du process). Au boot du poller (atBoot : aucun
        // autre poller ne tourne, le claim est forcément orphelin) et à chaque tick si le claim
        // date de plus de OUTBOX_CLAIM_STALE_MS, il repasse 'pending' → re-livré, jamais perdu.
        const now = Date.now();
        for (const m of ob.messages) {
          if (m.status !== 'sending') continue;
          const claimedAt = Date.parse(typeof m.claimedAt === 'string' ? m.claimedAt : '');
          if (atBoot || Number.isNaN(claimedAt) || now - claimedAt > OUTBOX_CLAIM_STALE_MS) {
            m.status = 'pending';
            delete m.claimedAt;
            changed = true;
          }
        }
        for (const m of ob.messages) {
          if (m.status !== 'pending') continue;
          if (typeof m.platform !== 'string' || typeof m.chatId !== 'string' || typeof m.text !== 'string' || !m.text.trim() || !m.text.slice(0, MAX_SEND_TEXT).trim()) {
            m.status = 'dropped';
            m.error = 'malformed';
            changed = true;
            continue;
          }
          m.status = 'sending';
          m.claimedAt = new Date().toISOString(); // F1 — horodatage du claim (réclamation si bloqué)
          m.attempts = (Number.isInteger(m.attempts) ? m.attempts : 0) + 1;
          changed = true;
          picked.push({ id: m.id, platform: m.platform, chatId: String(m.chatId), text: m.text.slice(0, MAX_SEND_TEXT) });
        }
        if (changed) { pruneOutbox(ob); saveOutbox(ob); }
        return picked;
      });
      // phase 2 (hors verrou) : livraison via sendToPlatform (gate S1d re-vérifié à l'intérieur)
      for (const m of todo) {
        const pf = platforms[m.platform];
        if (!pf) {
          withLockSync(OUTBOX_LOCK, () => {
            const ob = loadOutbox();
            const e = ob.messages.find((x) => x.id === m.id);
            if (e && e.status === 'sending') { e.status = 'dropped'; e.error = 'platform-inconnue'; delete e.claimedAt; pruneOutbox(ob); saveOutbox(ob); }
          });
          auditCall(ctx, m.platform, 'gateway.outbox.dropped', `${m.platform}:${m.chatId}`, `id:${m.id} platform-inconnue`); // jamais de contenu
          continue;
        }
        let ok = false;
        try {
          ok = await sendToPlatform(ctx, m.platform, m.chatId, m.text, { outboxId: m.id });
        } catch { ok = false; }
        withLockSync(OUTBOX_LOCK, () => {
          const ob = loadOutbox();
          const e = ob.messages.find((x) => x.id === m.id);
          if (!e || e.status !== 'sending') return; // déjà finalisé entre-temps (ou réclamé, F1)
          if (ok) {
            e.status = 'sent';
          } else {
            const why = deliveryGateDenies(pf, m.chatId, undefined);
            if (why) { e.status = 'dropped'; e.error = 'delivery-gate:' + why; }
            else if ((Number.isInteger(e.attempts) ? e.attempts : 0) >= OUTBOX_MAX_ATTEMPTS) { e.status = 'failed'; e.error = 'send-failed'; }
            else { e.status = 'pending'; } // retenté au prochain tick
          }
          delete e.claimedAt; // F1 — claim finalisé : plus d'horodatage de claim
          pruneOutbox(ob);
          saveOutbox(ob);
        });
        auditCall(ctx, pf.key, ok ? 'gateway.outbox.sent' : 'gateway.outbox.not-sent', `${pf.key}:${m.chatId}`, `id:${m.id}`); // jamais de contenu
      }
    } catch (e) {
      try { logger.warn(`gateway outbox: poll échoué: ${String((e && e.message) || e).slice(0, 120)}`); } catch { /* ignore */ }
    } finally {
      outboxTicking = false;
    }
  }
  const outboxTimer = setInterval(() => { pollOutbox().catch(() => {}); }, 2000);
  if (typeof outboxTimer.unref === 'function') outboxTimer.unref();
  pollOutbox(true).catch(() => {}); // traitement immédiat au boot (atBoot=true : réclamation F1 de TOUT claim 'sending' orphelin, messages déposés serveur arrêté)

  // p3c — contrat inter-agents (restore de backup, agent p3c-backup) : recharge EN MÉMOIRE
  // store.data depuis data/gateway.json et pairing.data depuis data/pairing.json, SANS persist()
  // (le disque reste maître : aucune réécriture). Mutations IN PLACE pour que toutes les
  // closures (gate, pollers, gatewayRuntime) voient immédiatement le nouvel état.
  // Note : pairing.reload() (createPairingStore) réassigne sa variable closure sans mettre à jour
  // la propriété `data` — on recharge donc ici via normalizePairingState + mutation in place.
  // p3d (relecteur verify-p3c finding 1) — FUSION au lieu d'écraser : store.reload() fusionne
  // les curseurs (max mémoire/disque, globaux et par salon) et waSeen.mergeFromDisk() fusionne
  // data/gateway-seen.json par UNION (aucune clé supprimée) : un restore d'un backup ANCIEN ne fait
  // régresser AUCUN curseur ni aucun id vu → les prochains polls/webhooks ne re-déclenchent AUCUN
  // run. JAMAIS de persist() ici (ni store, ni seen, ni pairing).
  // p3d (finding 2) — le reload de pairing.json est STRICT comme le parse gateway (parseFile) :
  // un JSON racine qui n'est pas un objet non-tableau (42, [], "x", null) ne vide PAS l'état
  // mémoire (normalizePairingState retournerait l'état par défaut, approbations effacées).
  ctx.gatewayReloadFromDisk = () => {
    const gwOk = store.reload();
    const seenOk = waSeen.mergeFromDisk();
    let pairingOk = false;
    try {
      const raw = JSON.parse(fs.readFileSync(pairing.file, 'utf8'));
      // p3d — strict : racine non objet non tableau → on conserve l'état mémoire courant
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('pairing.json: racine non objet (reload strict, état mémoire conservé)');
      }
      const fresh = normalizePairingState(raw);
      for (const k of Object.keys(pairing.data)) delete pairing.data[k];
      Object.assign(pairing.data, fresh);
      pairingOk = true;
    } catch {
      // pairing.json absent/illisible/non-objet : l'état courant est conservé (fail-closed doux)
    }
    logger.info(`gateway: reload depuis le disque (sans persist) — gateway.json ${gwOk ? 'rechargé (curseurs fusionnés max mémoire/disque)' : 'inchangé (illisible/absent)'}, gateway-seen.json ${seenOk ? 'fusionné (union mémoire ∪ disque)' : 'inchangé (illisible/absent)'}, pairing.json ${pairingOk ? 'rechargé' : 'inchangé (illisible/absent/non-objet)'}`);
    return { gateway: gwOk, pairing: pairingOk };
  };
}
