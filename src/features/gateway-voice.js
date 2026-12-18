// src/features/gateway-voice.js — Bloc B1 « Voix (STT/TTS) sur les gateways » (CONTRACT-FEATURES.md).
// Auto-chargée (export register(ctx)), comme les autres features.
//
// Ce module porte TOUTE la politique voix :
//   - config par plateforme persistée dans data/gateway-voice.json (0600, atomique) :
//     { <platform>: { stt: bool, tts: bool } } — **désactivée par défaut** (RGPD : la voix est
//     une donnée biométrique potentielle → consentement explicite de l'admin, rétention 0) ;
//   - le provider exposé sur ctx.voice, consommé par src/features/gateway.js (hook réception
//     audio : détection des notes vocales Telegram/WhatsApp, transcription au drain) ;
//   - les routes d'administration (kit mcp.js : auth + CSRF + audit) :
//       GET  /api/gateway/:platform/voice/config  → { platform, voice, capabilities, ready, limits }
//       POST /api/gateway/:platform/voice/config  {voice:{stt?,tts?}} (ou à plat) → { platform, voice }
//       POST /api/gateway/:platform/voice/test    {text?} → TTS, {audioBase64, mime?} → STT
//
// Sécurité (voir src/core/voice.js pour le détail) :
//   - **aucun fichier audio persisté** : le binaire circule en mémoire et part au process fils
//     STT par stdin ; seul le transcript est conservé (entrée de session champ `transcript`
//     + prompt du run) — jamais le binaire, jamais dans les logs/l'audit (longueurs seules) ;
//   - whitelist de mimes (ogg/opus, mp3, m4a, wav), taille max ~10 Mo, durée max ;
//   - transcription dans un process fils isolé (args en tableau, timeout, pas de shell, env
//     minimal épinglé) ; secrets STT/TTS uniquement en env (VOICE_STT_*, VOICE_TTS_*) ;
//   - fail-closed : provider absent ou STT désactivé → message vocal ignoré (audité), jamais
//     replié en pièce jointe persistée.
//
// Limits connues (hors périmètre B1, signalées au commit) :
//   - l'envoi de réponses VOCALES (TTS) vers les plateformes n'est pas câblé dans gateway.js
//     (périmètre B1 = « hook réception audio uniquement ») : il faudrait des méthodes
//     sendVoice par plateforme (Telegram sendVoice multipart, WhatsApp upload média) ;
//   - Discord/Slack n'ont pas de hook de réception vocale (config possible, inert).

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { PAIRING_PLATFORMS } from '../core/pairing.js';
import {
  VoiceError,
  VOICE_MIMES_ACCEPTED,
  normalizeAudioMime,
  checkAudioConstraints,
  resolveVoicePipeline,
  normalizeVoiceConfigPatch,
  decodeBase64Audio,
  transcribeAudio,
  synthesizeSpeech,
} from '../core/voice.js';

const VOICE_CONFIG_FILE = 'gateway-voice.json';
const TEST_MAX_BODY = 15 * 1024 * 1024; // base64 d'un audio de 10 Mo ≈ 13,3 Mio + marge JSON
const MARK_VOICE = '[message vocal]'; // marqueur injecté dans le prompt pour tracer la provenance

/* ================= Store de config (0600, atomique — même pattern que gateway.json) ================= */

function defaultVoiceState() {
  return Object.fromEntries(PAIRING_PLATFORMS.map((k) => [k, { stt: false, tts: false }]));
}

// Pure : normalise un état lu depuis le disque (booléens uniquement, plateformes connues).
export function normalizeVoiceState(raw) {
  const out = defaultVoiceState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of PAIRING_PLATFORMS) {
    const p = raw[k];
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      out[k] = { stt: p.stt === true, tts: p.tts === true };
    }
  }
  return out;
}

function createVoiceStore(ctx) {
  const file = path.join(dataDir(ctx), VOICE_CONFIG_FILE);
  let data = defaultVoiceState();
  try {
    data = normalizeVoiceState(JSON.parse(fs.readFileSync(file, 'utf8')));
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  } catch { /* absent/illisible → défauts (tout désactivé) */ }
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
      throw new HttpError(500, 'internal', `persistance ${VOICE_CONFIG_FILE} impossible: ${String(e.message).slice(0, 120)}`);
    }
  }
  return { file, data, persist };
}

/* ================= Messages utilisateur (français, sans contenu) ================= */

const MSG_STT_DISABLED = 'Message vocal reçu, mais la transcription vocale est désactivée sur cette plateforme (config voice.stt).';
const MSG_STT_NOT_CONFIGURED = 'Message vocal reçu, mais le service de transcription n’est pas configuré sur le serveur (VOICE_STT_CMD).';
const MSG_BAD_MIME = `Format audio non pris en charge pour la transcription (formats acceptés : ${VOICE_MIMES_ACCEPTED.join(', ')}). Envoyez un message texte.`;
const MSG_TOO_LARGE = 'Message vocal trop volumineux (taille maximale dépassée). Envoyez un message texte.';
const MSG_TOO_LONG = 'Message vocal trop long (durée maximale dépassée). Envoyez un message texte.';
const MSG_STT_FAILED = 'La transcription de votre message vocal a échoué — veuillez réessayer ou envoyer un message texte.';

// Codes VoiceError → { status, code } HTTP pour la route de test.
const VOICE_ERR_HTTP = {
  not_configured: [503, 'not_configured'],
  bad_request: [400, 'bad_request'],
  bad_mime: [400, 'bad_request'],
  empty: [400, 'bad_request'],
  too_long: [400, 'bad_request'],
  too_large: [413, 'too_large'],
  timeout: [502, 'voice_failed'],
  failed: [502, 'voice_failed'],
};

function voiceErrToHttp(e) {
  const [status, code] = VOICE_ERR_HTTP[e && e.code] || [500, 'internal'];
  return new HttpError(status, code, String((e && e.message) || 'erreur voix').slice(0, 300));
}

/* ================= Feature ================= */

export function register(ctx) {
  const { logger } = ctx;
  const store = createVoiceStore(ctx);
  const pipeline = () => resolveVoicePipeline(process.env); // lu à chaud (env stable en prod)

  // Rooms déjà notifiées « voix indisponible » (UNE fois par room et par cause, en mémoire :
  // même pattern que ackedPairing de gateway.js — évite le spam de réponses automatiques).
  const notified = new Set();
  const notifyKey = (platform, roomId, kind) => `${platform}:${roomId}:${kind}`;

  const configFor = (platform) => store.data[platform] || { stt: false, tts: false };
  const voiceStatus = (platform) => {
    const cfg = configFor(platform);
    const p = pipeline();
    return {
      stt: cfg.stt,
      tts: cfg.tts,
      sttReady: Boolean(cfg.stt && p.stt),
      ttsReady: Boolean(cfg.tts && p.tts),
    };
  };

  async function notifyVoiceUnavailable(pf, roomId, kind) {
    const k = notifyKey(pf.key, roomId, kind);
    if (notified.has(k)) return;
    notified.add(k);
    const text = kind === 'not-configured' ? MSG_STT_NOT_CONFIGURED : MSG_STT_DISABLED;
    try { await pf.sendReply(roomId, text); } catch { /* best-effort */ }
  }

  async function replyVoiceRefusal(pf, roomId, code) {
    const text =
      code === 'bad_mime' ? MSG_BAD_MIME
      : code === 'too_large' ? MSG_TOO_LARGE
      : code === 'too_long' ? MSG_TOO_LONG
      : MSG_STT_FAILED;
    try { await pf.sendReply(roomId, text); } catch { /* best-effort */ }
  }

  /**
   * Traitement d'un message vocal entrant (appelé par gateway.js AU DRAIN — jamais dans
   * handleIncoming : le webhook WhatsApp doit répondre 200 avant tout téléchargement).
   * Télécharge l'audio EN MÉMOIRE, vérifie les contraintes, transcrit via le process fils
   * isolé, append une entrée de session avec champ `transcript` (JAMAIS le binaire) et
   * retourne le texte à injecter dans le prompt du run.
   * Tous les refus sont audités (jamais de contenu) et notifiés à la room.
   */
  async function processIncoming({ ctx: c, pf, roomId, session, voice, caption }) {
    const platform = pf.key;
    const target = `${platform}:${roomId}`;
    const st = voiceStatus(platform);
    if (!st.stt) {
      auditCall(c, platform, 'gateway.voice.ignored', target, 'stt-disabled'); // jamais de contenu
      await notifyVoiceUnavailable(pf, roomId, 'stt-disabled');
      return { ok: false, reason: 'stt-disabled' };
    }
    if (!st.sttReady) {
      auditCall(c, platform, 'gateway.voice.ignored', target, 'not-configured');
      await notifyVoiceUnavailable(pf, roomId, 'not-configured');
      return { ok: false, reason: 'not-configured' };
    }
    if (!session || !c.store || typeof c.store.appendEntry !== 'function') {
      auditCall(c, platform, 'gateway.voice.error', target, 'no-session');
      return { ok: false, reason: 'no-session' };
    }
    const p = pipeline();
    // 1) refus précoces (avant tout téléchargement) : mime hors whitelist, durée au-delà du
    //    plafond — l'audio n'est même pas téléchargé (économie + surface réduite)
    const preMime = normalizeAudioMime(voice.mime);
    if (!preMime) {
      auditCall(c, platform, 'gateway.voice.refused', target, 'bad_mime'); // jamais de contenu
      await replyVoiceRefusal(pf, roomId, 'bad_mime');
      return { ok: false, reason: 'bad_mime' };
    }
    if (Number.isFinite(Number(voice.durationSec)) && Number(voice.durationSec) > p.limits.maxDurationSec) {
      auditCall(c, platform, 'gateway.voice.refused', target, 'too_long');
      await replyVoiceRefusal(pf, roomId, 'too_long');
      return { ok: false, reason: 'too_long' };
    }
    // 2) téléchargement EN MÉMOIRE (le descriptor .download() vient de la plateforme ;
    //    httpBuffer plafonne déjà à 20 Mo — on re-contrôle au plafond voix ci-dessous)
    let buf;
    try {
      const dl = await voice.download();
      buf = dl && dl.buf;
    } catch (e) {
      auditCall(c, platform, 'gateway.voice.error', target, 'download');
      if (logger && typeof logger.warn === 'function') {
        try { logger.warn(`gateway ${platform}: téléchargement audio impossible:`, String((e && e.message) || e).slice(0, 120)); } catch { /* ignore */ }
      }
      await replyVoiceRefusal(pf, roomId, 'failed');
      return { ok: false, reason: 'download' };
    }
    // 3) contraintes complètes : whitelist mime, taille max ~10 Mo, durée max (défense en profondeur)
    const chk = checkAudioConstraints(
      { byteLength: buf ? buf.length : 0, mime: voice.mime, durationSec: voice.durationSec ?? null },
      p.limits
    );
    if (!chk.ok) {
      auditCall(c, platform, 'gateway.voice.refused', target, chk.code); // jamais de contenu
      await replyVoiceRefusal(pf, roomId, chk.code);
      return { ok: false, reason: chk.code };
    }
    // 4) transcription dans le process fils isolé (audio par stdin, jamais de fichier)
    let tr;
    try {
      tr = await transcribeAudio(buf, chk.mime, p);
    } catch (e) {
      const code = e instanceof VoiceError ? e.code : 'failed';
      auditCall(c, platform, 'gateway.voice.error', target, code);
      if (logger && typeof logger.warn === 'function') {
        try { logger.warn(`gateway ${platform}: transcription échoue (${code}):`, String((e && e.message) || e).slice(0, 160)); } catch { /* ignore */ }
      }
      await replyVoiceRefusal(pf, roomId, code === 'bad_mime' || code === 'too_large' || code === 'too_long' ? code : 'failed');
      return { ok: false, reason: code };
    }
    const transcript = tr.transcript;
    const marked = `${MARK_VOICE} ${transcript}`;
    // 5) entrée de session avec champ `transcript` — JAMAIS le binaire audio
    try {
      c.store.appendEntry(session.id, {
        type: 'voice',
        role: 'user',
        text: marked,
        transcript,
        mime: chk.mime,
        durationSec: Number.isFinite(Number(voice.durationSec)) ? Number(voice.durationSec) : null,
        gateway: platform,
        ts: new Date().toISOString(),
      });
    } catch (e) {
      // best-effort : le run part quand même avec le transcript dans le prompt
      if (logger && typeof logger.warn === 'function') {
        try { logger.warn(`gateway ${platform}: entrée de session vocal impossible:`, String((e && e.message) || e).slice(0, 120)); } catch { /* ignore */ }
      }
    }
    // 6) audit : longueurs uniquement, jamais le transcript
    auditCall(c, platform, 'gateway.voice.transcribed', target, `len:${transcript.length}`);
    const cap = typeof caption === 'string' ? caption.trim() : '';
    return { ok: true, text: cap ? `${cap}\n${marked}` : marked, transcript };
  }

  // Provider consommé par gateway.js (hook réception audio). Posé AVANT l'enregistrement des
  // routes ; gateway.js le lit paresseusement à chaque message (ordre de chargement sans effet).
  ctx.voice = {
    configFor,
    voiceStatus,
    sttEnabled: (platform) => voiceStatus(platform).sttReady,
    notifyVoiceUnavailable,
    processIncoming,
    limits: () => pipeline().limits,
  };

  /* ---------- Routes (kit mcp.js : auth + CSRF + audit) ---------- */

  const platformOrThrow = (raw) => {
    const p = String(raw || '');
    if (!PAIRING_PLATFORMS.includes(p)) {
      throw new HttpError(404, 'not_found', `plateforme inconnue (${PAIRING_PLATFORMS.join('|')})`);
    }
    return p;
  };

  // GET /api/gateway/:platform/voice/config
  ctx.app.get('/api/gateway/:platform/voice/config', wrap(ctx, 'GET', '/api/gateway/:platform/voice/config', async (c) => {
    const platform = platformOrThrow(c.params.platform);
    const p = pipeline();
    const st = voiceStatus(platform);
    sendJson(c.res, 200, {
      platform,
      voice: { stt: st.stt, tts: st.tts },
      capabilities: { stt: Boolean(p.stt), tts: Boolean(p.tts) },
      ready: { stt: st.sttReady, tts: st.ttsReady },
      limits: { maxBytes: p.limits.maxBytes, maxDurationSec: p.limits.maxDurationSec, mimes: VOICE_MIMES_ACCEPTED },
    });
  }));

  // POST /api/gateway/:platform/voice/config — consentement explicite de l'admin (RGPD)
  ctx.app.post('/api/gateway/:platform/voice/config', wrap(ctx, 'POST', '/api/gateway/:platform/voice/config', async (c) => {
    const platform = platformOrThrow(c.params.platform);
    let patch;
    try {
      patch = normalizeVoiceConfigPatch(c.body);
    } catch (e) {
      throw voiceErrToHttp(e);
    }
    const cur = configFor(platform);
    store.data[platform] = { stt: patch.stt !== undefined ? patch.stt : cur.stt, tts: patch.tts !== undefined ? patch.tts : cur.tts };
    store.persist();
    auditCall(ctx, c.ip, 'gateway.voice.config', platform, 'ok'); // jamais de contenu
    sendJson(c.res, 200, { platform, voice: store.data[platform] });
  }));

  // POST /api/gateway/:platform/voice/test — diagnostic admin du pipeline (STT via audioBase64,
  // TTS via text). Indépendant des flags stt/tts de la plateforme (ce sont eux qui gouvernent
  // le comportement automatique) ; exige la voie configurée côté env.
  ctx.app.post('/api/gateway/:platform/voice/test', wrap(ctx, 'POST', '/api/gateway/:platform/voice/test', async (c) => {
    const platform = platformOrThrow(c.params.platform);
    const body = c.body && typeof c.body === 'object' && !Array.isArray(c.body) ? c.body : {};
    const p = pipeline();
    if (body.audioBase64 !== undefined) {
      // --- test STT : audio base64 + mime → transcript (retourné à l'admin authentifié) ---
      if (!p.stt) {
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, 'not_configured');
        throw new HttpError(503, 'not_configured', 'transcription non configurée (VOICE_STT_CMD absent)');
      }
      let buf;
      try {
        buf = decodeBase64Audio(body.audioBase64, p.limits.maxBytes);
      } catch (e) {
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, e.code || 'bad_request');
        throw voiceErrToHttp(e);
      }
      const chk = checkAudioConstraints({ byteLength: buf.length, mime: body.mime, durationSec: null }, p.limits);
      if (!chk.ok) {
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, chk.code);
        throw new HttpError(chk.code === 'too_large' ? 413 : 400, chk.code === 'too_large' ? 'too_large' : 'bad_request', chk.message);
      }
      try {
        const tr = await transcribeAudio(buf, chk.mime, p);
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, 'ok'); // jamais le transcript
        sendJson(c.res, 200, { ok: true, kind: 'stt', transcript: tr.transcript, mime: chk.mime, durationMs: tr.durationMs });
      } catch (e) {
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, (e && e.code) || 'failed');
        throw voiceErrToHttp(e);
      }
      return;
    }
    if (body.text !== undefined) {
      // --- test TTS : texte → audio synthétisé (métadonnées seules retournées) ---
      if (!p.tts) {
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, 'not_configured');
        throw new HttpError(503, 'not_configured', 'synthèse non configurée (VOICE_TTS_CMD absent)');
      }
      try {
        const r = await synthesizeSpeech(body.text, p);
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, 'ok');
        sendJson(c.res, 200, { ok: true, kind: 'tts', bytes: r.buf.length, mime: r.mime, durationMs: r.durationMs });
      } catch (e) {
        auditCall(ctx, c.ip, 'gateway.voice.test', platform, (e && e.code) || 'failed');
        throw voiceErrToHttp(e);
      }
      return;
    }
    throw new HttpError(400, 'bad_request', 'text (TTS) ou audioBase64+mime (STT) requis');
  }, { maxBody: TEST_MAX_BODY }));

  if (logger && typeof logger.info === 'function') {
    try {
      const p = pipeline();
      logger.info(`gateway voice: chargé (STT ${p.stt ? 'configuré' : 'non configuré'}, TTS ${p.tts ? 'configuré' : 'non configuré'}, défauts désactivés — consentement admin requis)`);
    } catch { /* ignore */ }
  }
}

/* Exportés pour les tests unitaires du bloc (sans effet au chargement). */
export const __test = { normalizeVoiceState, defaultVoiceState, VOICE_CONFIG_FILE, TEST_MAX_BODY, MARK_VOICE };
