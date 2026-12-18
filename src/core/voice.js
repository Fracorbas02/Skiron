// src/core/voice.js — Bloc B1 « Voix (STT/TTS) sur les gateways » (CONTRACT-FEATURES.md).
//
// Transcription (STT) de notes vocales entrantes et synthèse (TTS) de réponses sortantes pour
// les gateways Skiron. Zéro dépendance npm, stdlib uniquement, ES modules.
//
// Principe directeur : **l'audio ne touche JAMAIS le disque**. Le binaire circule en mémoire
// (Buffer) et est passé au process fils de transcription par **stdin** (pipe) ; le transcript
// est lu sur **stdout**. Aucun fichier temporaire, donc rien à supprimer, rien à fuiter.
//
// Process fils isolé (§sécurité B1) :
//   - spawn avec **args en tableau**, jamais de shell string (shell:false par défaut) ;
//   - timeout (SIGKILL au-delà), captures stdout/stderr plafonnées ;
//   - env du fils **minimale et épinglée** (PATH figé, HOME, LANG + les seules variables
//     VOICE_* nécessaires) — jamais une copie de process.env : aucun secret du serveur
//     (VIBECODEWEB_TOKEN, tokens bots…) ne fuit vers le process de transcription ;
//   - la commande et ses args viennent UNIQUEMENT de l'env opérateur (VOICE_STT_CMD /
//     VOICE_STT_ARGS, VOICE_TTS_CMD / VOICE_TTS_ARGS) — aucune donnée utilisateur n'y entre
//     (l'audio part par stdin, le mime par variable d'env du fils).
//
// Secrets : uniquement en variables d'environnement (VOICE_STT_API_KEY / VOICE_TTS_API_KEY),
// jamais dans un fichier, un log, une réponse ou un commit. NB : ces noms contiennent « KEY »,
// donc sanitizedChildEnv (src/core/config.js) les retire DÉJÀ de l'env des process fils vibe
// (filtre générique /TOKEN|KEY|SECRET|…/i) — aucun changement de config.js requis.
//
// RGPD : la voix est une donnée biométrique potentielle. La feature est **désactivée par
// défaut** (config voice {stt:false, tts:false}, consentement explicite de l'admin via
// POST /api/gateway/:platform/voice/config), rétention 0 (aucun audio persisté), et le
// transcript n'apparaît que dans l'entrée de session et le prompt du run — jamais dans les
// logs ni l'audit (longueurs uniquement).

import { spawn } from 'node:child_process';
import os from 'node:os';

/* ================= Constantes ================= */

// Whitelist de mimes audio (B1) : ogg/opus, mp3, m4a, wav. Clé = mime normalisé en entrée
// (minuscules, paramètres « ;… » retirés), valeur = mime canonique passé au process fils.
export const VOICE_MIME_WHITELIST = new Map([
  ['audio/ogg', 'audio/ogg'],
  ['audio/opus', 'audio/ogg'],
  ['audio/x-ogg', 'audio/ogg'],
  ['application/ogg', 'audio/ogg'],
  ['audio/mpeg', 'audio/mpeg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/x-mp3', 'audio/mpeg'],
  ['audio/mp4', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/wav', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/vnd.wave', 'audio/wav'],
]);

export const VOICE_MIMES_ACCEPTED = ['ogg/opus', 'mp3', 'm4a', 'wav']; // libellé UI/documentation

export const DEFAULT_MAX_AUDIO_BYTES = 10 * 1024 * 1024; // ~10 Mo (B1)
export const DEFAULT_MAX_DURATION_SEC = 300; // 5 min
export const DEFAULT_STT_TIMEOUT_MS = 60_000;
export const DEFAULT_TTS_TIMEOUT_MS = 60_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 300_000;
export const MAX_TRANSCRIPT_CHARS = 20_000; // plafond du texte injecté dans le prompt
export const MAX_TTS_TEXT_CHARS = 4_096;
export const MAX_STT_STDOUT_BYTES = 256 * 1024; // capture stdout du fils STT
export const MAX_TTS_STDOUT_BYTES = 12 * 1024 * 1024; // capture stdout du fils TTS (audio)
export const MAX_STDERR_CAPTURE = 8 * 1024;

// PATH épinglé pour les process fils voix (même politique que CHILD_PATH_DEFAULT du core :
// un PATH hérité contenant un faux binaire prioritaire est un vecteur prouvé — PATH hijack).
export const VOICE_CHILD_PATH_DEFAULT = '/usr/local/bin:/usr/bin:/bin';

/* ================= Erreurs ================= */

// VoiceError : { code } stable, reconnu par les appelants (routes → HTTP, gateway → audit).
export class VoiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VoiceError';
    this.code = code;
  }
}

/* ================= Fonctions pures ================= */

/** Normalise un mime audio entrant → mime canonique de la whitelist, ou null si refusé.
 *  Insensible à la casse, paramètres (« audio/ogg; codecs=opus ») retirés. */
export function normalizeAudioMime(raw) {
  if (typeof raw !== 'string') return null;
  const base = raw.split(';')[0].trim().toLowerCase();
  if (!base || base.length > 128) return null;
  return VOICE_MIME_WHITELIST.get(base) || null;
}

/** Lit et borne un entier d'env ; retour fallback si absent/invalide/hors bornes. */
function envInt(env, name, fallback, min, max) {
  const raw = env && env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** Limites audio effectives (taille max ~10 Mo, durée max) — env opérateur, bornées.
 *  Bornes basses à 1 : un plafond plus strict est toujours sûr (c'est un refus, pas une ouverture). */
export function resolveVoiceLimits(env = process.env) {
  return {
    maxBytes: envInt(env, 'VOICE_MAX_AUDIO_BYTES', DEFAULT_MAX_AUDIO_BYTES, 1, 25 * 1024 * 1024),
    maxDurationSec: envInt(env, 'VOICE_MAX_DURATION_SEC', DEFAULT_MAX_DURATION_SEC, 1, 3600),
  };
}

/**
 * Contrôle des contraintes d'un audio entrant (pur).
 * @returns {{ok:true, mime:string}|{ok:false, code:string, message:string}}
 */
export function checkAudioConstraints({ byteLength, mime, durationSec } = {}, limits = resolveVoiceLimits()) {
  const canonical = normalizeAudioMime(mime);
  if (!canonical) {
    return { ok: false, code: 'bad_mime', message: `format audio non pris en charge (acceptés : ${VOICE_MIMES_ACCEPTED.join(', ')})` };
  }
  const size = Number(byteLength);
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, code: 'empty', message: 'audio vide' };
  }
  if (size > limits.maxBytes) {
    return { ok: false, code: 'too_large', message: `audio trop volumineux (${size} octets > plafond ${limits.maxBytes})` };
  }
  if (durationSec !== null && durationSec !== undefined) {
    const d = Number(durationSec);
    if (Number.isFinite(d) && d > limits.maxDurationSec) {
      return { ok: false, code: 'too_long', message: `audio trop long (${Math.round(d)} s > plafond ${limits.maxDurationSec} s)` };
    }
  }
  return { ok: true, mime: canonical };
}

/** Valide une commande de process fils (env opérateur) : chaîne non vide, sans NUL, bornée. */
function cleanCmd(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 512 || s.includes('\0')) return null;
  return s;
}

/** Args d'env opérateur : tableau de chaînes (déjà splittés) ou CSV/espaces → tableau borné.
 *  Aucun shell n'intervient : chaque item est UN argument passé tel quel à spawn. */
function cleanArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let arr;
  if (Array.isArray(raw)) arr = raw;
  else arr = String(raw).split(/\s+/).filter(Boolean);
  const out = [];
  for (const a of arr) {
    const s = String(a);
    if (!s || s.length > 512 || s.includes('\0')) return null; // arg invalide → pipeline refusé
    out.push(s);
    if (out.length > 64) return null;
  }
  return out;
}

/**
 * Résout les pipelines STT/TTS depuis l'env opérateur (pur : env passé en argument).
 * Voie STT : VOICE_STT_CMD (+ VOICE_STT_ARGS, VOICE_STT_TIMEOUT_SEC, VOICE_STT_API_KEY,
 *            VOICE_STT_LANG) — le fils lit l'audio sur stdin, écrit le transcript sur stdout.
 * Voie TTS : VOICE_TTS_CMD (+ VOICE_TTS_ARGS, VOICE_TTS_TIMEOUT_SEC, VOICE_TTS_API_KEY,
 *            VOICE_TTS_MIME) — le fils lit le texte sur stdin, écrit l'audio sur stdout.
 * Commande absente/invalide → voie null (non configurée).
 */
export function resolveVoicePipeline(env = process.env) {
  const limits = resolveVoiceLimits(env);
  const sttCmd = cleanCmd(env && env.VOICE_STT_CMD);
  const sttArgs = cleanArgs(env && env.VOICE_STT_ARGS);
  const ttsCmd = cleanCmd(env && env.VOICE_TTS_CMD);
  const ttsArgs = cleanArgs(env && env.VOICE_TTS_ARGS);
  const apiKey = (v) => (typeof v === 'string' && v.trim() ? v : null);
  return {
    limits,
    lang: typeof (env && env.VOICE_STT_LANG) === 'string' && env.VOICE_STT_LANG.trim() ? env.VOICE_STT_LANG.trim().slice(0, 16) : 'fr',
    stt: sttCmd && sttArgs
      ? {
          cmd: sttCmd,
          args: sttArgs,
          timeoutMs: envInt(env, 'VOICE_STT_TIMEOUT_SEC', DEFAULT_STT_TIMEOUT_MS / 1000, MIN_TIMEOUT_MS / 1000, MAX_TIMEOUT_MS / 1000) * 1000,
          apiKey: apiKey(env && env.VOICE_STT_API_KEY),
        }
      : null,
    tts: ttsCmd && ttsArgs
      ? {
          cmd: ttsCmd,
          args: ttsArgs,
          timeoutMs: envInt(env, 'VOICE_TTS_TIMEOUT_SEC', DEFAULT_TTS_TIMEOUT_MS / 1000, MIN_TIMEOUT_MS / 1000, MAX_TIMEOUT_MS / 1000) * 1000,
          apiKey: apiKey(env && env.VOICE_TTS_API_KEY),
          mime: normalizeAudioMime(env && env.VOICE_TTS_MIME) || 'audio/mpeg',
        }
      : null,
  };
}

/**
 * Normalise le corps de POST /api/gateway/:platform/voice/config (pur).
 * Accepte {voice:{stt?,tts?}} ou {stt?,tts?} à plat ; booléens uniquement.
 * @returns {{stt?:boolean, tts?:boolean}} patch partiel (au moins une clé)
 * @throws VoiceError('bad_request') si invalide
 */
export function normalizeVoiceConfigPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new VoiceError('bad_request', 'corps JSON objet requis');
  }
  const src = body.voice !== undefined ? body.voice : body;
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw new VoiceError('bad_request', 'voice doit être un objet {stt?, tts?}');
  }
  const out = {};
  for (const k of ['stt', 'tts']) {
    if (src[k] === undefined) continue;
    if (typeof src[k] !== 'boolean') {
      throw new VoiceError('bad_request', `${k} doit être un booléen`);
    }
    out[k] = src[k];
  }
  if (!Object.keys(out).length) {
    throw new VoiceError('bad_request', 'au moins un champ stt ou tts (booléen) requis');
  }
  return out;
}

/** Décode une charge base64 (route de test STT) avec validation stricte et plafond. */
export function decodeBase64Audio(raw, maxBytes) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VoiceError('bad_request', 'audioBase64 requis (chaîne base64 non vide)');
  }
  const s = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) {
    throw new VoiceError('bad_request', 'audioBase64 invalide (base64 strict attendu)');
  }
  // plafond AVANT décodage : base64 = 4/3 de la taille binaire
  if (s.length > Math.ceil((maxBytes + 3) / 3) * 4) {
    throw new VoiceError('too_large', `audio trop volumineux (plafond ${maxBytes} octets)`);
  }
  const buf = Buffer.from(s, 'base64');
  if (buf.length > maxBytes) {
    throw new VoiceError('too_large', `audio trop volumineux (${buf.length} octets > plafond ${maxBytes})`);
  }
  return buf;
}

/* ================= Process fils isolé ================= */

/**
 * Env minimal et épinglé pour un process fils voix : JAMAIS une copie de process.env.
 * Seules les variables explicitement nécessaires y entrent (clé API de la voie concernée).
 */
export function voiceChildEnv(extra = {}) {
  const env = {
    PATH: process.env.VIBECODEWEB_CHILD_PATH || VOICE_CHILD_PATH_DEFAULT,
    HOME: os.homedir(),
    LANG: 'C.UTF-8',
  };
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v === 'string' && v) env[k] = v;
  }
  return env;
}

/**
 * Exécute un process fils voix (args en tableau, sans shell, timeout, captures plafonnées).
 * @returns {Promise<{code:number, stdout:Buffer, stderr:string, timedOut:boolean}>}
 *   code -1 = erreur de spawn, -2 = timeout (SIGKILL). Ne rejette jamais pour un échec fils.
 */
export function runVoiceChild({ cmd, args = [], input = null, timeoutMs = DEFAULT_STT_TIMEOUT_MS, maxOutputBytes = MAX_STT_STDOUT_BYTES, env = {}, cwd = undefined }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        env: voiceChildEnv(env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false, // jamais de shell string (§5.9)
        cwd,
      });
    } catch (e) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String((e && e.message) || e).slice(0, 200), timedOut: false });
      return;
    }
    const chunks = [];
    let outLen = 0;
    let err = '';
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done({ code: -2, stdout: Buffer.concat(chunks), stderr: `${err}\n(timeout ${timeoutMs} ms)`.slice(0, 400), timedOut: true });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (d) => {
      if (outLen < maxOutputBytes) {
        const keep = d.subarray(0, maxOutputBytes - outLen);
        chunks.push(keep);
        outLen += keep.length;
      }
    });
    child.stderr.on('data', (d) => { if (err.length < MAX_STDERR_CAPTURE) err += d.toString('utf8').slice(0, MAX_STDERR_CAPTURE - err.length); });
    child.on('error', (e) => done({ code: -1, stdout: Buffer.concat(chunks), stderr: String((e && e.message) || e).slice(0, 200), timedOut: false }));
    child.on('close', (code) => done({ code: code === null ? -1 : code, stdout: Buffer.concat(chunks), stderr: err.slice(0, 400), timedOut: false }));
    // entrée par stdin (pipe) : l'audio/le texte ne touche jamais le disque ni les args.
    // EPIPE avalé : un fils qui quitte sans lire son stdin ne doit JAMAIS faire planter le
    // serveur par une exception non gérée sur le stream.
    try {
      child.stdin.on('error', () => { /* EPIPE / flux fermé : ignoré */ });
      if (input === null) child.stdin.end();
      else child.stdin.end(input);
    } catch { /* stdin déjà fermé */ }
  });
}

/**
 * Transcrit un audio (Buffer en mémoire) via le process fils STT.
 * @returns {Promise<{transcript:string, durationMs:number}>}
 * @throws VoiceError ('not_configured' | 'bad_mime' | 'too_large' | 'too_long' | 'empty' |
 *   'timeout' | 'failed')
 */
export async function transcribeAudio(buf, mime, pipeline, { timeoutMs, cwd } = {}) {
  if (!pipeline || !pipeline.stt) {
    throw new VoiceError('not_configured', 'transcription non configurée (VOICE_STT_CMD absent)');
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new VoiceError('empty', 'audio vide');
  }
  const chk = checkAudioConstraints({ byteLength: buf.length, mime, durationSec: null }, pipeline.limits);
  if (!chk.ok) throw new VoiceError(chk.code, chk.message);
  const started = Date.now();
  const r = await runVoiceChild({
    cmd: pipeline.stt.cmd,
    args: pipeline.stt.args,
    input: buf,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : pipeline.stt.timeoutMs,
    maxOutputBytes: MAX_STT_STDOUT_BYTES,
    cwd,
    env: {
      VOICE_AUDIO_MIME: chk.mime,
      VOICE_STT_LANG: pipeline.lang,
      ...(pipeline.stt.apiKey ? { VOICE_STT_API_KEY: pipeline.stt.apiKey } : {}),
    },
  });
  const durationMs = Date.now() - started;
  if (r.timedOut) throw new VoiceError('timeout', `transcription timeout (${Math.round(durationMs)} ms)`);
  if (r.code !== 0) {
    throw new VoiceError('failed', `process STT en échec (code ${r.code})${r.stderr ? ` — ${r.stderr.split(/\r?\n/)[0].slice(0, 160)}` : ''}`);
  }
  const transcript = r.stdout.toString('utf8').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TRANSCRIPT_CHARS);
  if (!transcript) throw new VoiceError('empty', 'transcript vide retourné par le process STT');
  return { transcript, durationMs };
}

/**
 * Synthétise une réponse texte en audio via le process fils TTS.
 * @returns {Promise<{buf:Buffer, mime:string, durationMs:number}>}
 * @throws VoiceError ('not_configured' | 'bad_request' | 'timeout' | 'failed' | 'empty')
 */
export async function synthesizeSpeech(text, pipeline, { timeoutMs, cwd } = {}) {
  if (!pipeline || !pipeline.tts) {
    throw new VoiceError('not_configured', 'synthèse non configurée (VOICE_TTS_CMD absent)');
  }
  const t = typeof text === 'string' ? text.trim() : '';
  if (!t || t.length > MAX_TTS_TEXT_CHARS) {
    throw new VoiceError('bad_request', `texte requis (1..${MAX_TTS_TEXT_CHARS} car.)`);
  }
  const started = Date.now();
  const r = await runVoiceChild({
    cmd: pipeline.tts.cmd,
    args: pipeline.tts.args,
    input: Buffer.from(t, 'utf8'),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : pipeline.tts.timeoutMs,
    maxOutputBytes: MAX_TTS_STDOUT_BYTES,
    cwd,
    env: {
      VOICE_TTS_MIME: pipeline.tts.mime,
      ...(pipeline.tts.apiKey ? { VOICE_TTS_API_KEY: pipeline.tts.apiKey } : {}),
    },
  });
  const durationMs = Date.now() - started;
  if (r.timedOut) throw new VoiceError('timeout', `synthèse timeout (${Math.round(durationMs)} ms)`);
  if (r.code !== 0) {
    throw new VoiceError('failed', `process TTS en échec (code ${r.code})${r.stderr ? ` — ${r.stderr.split(/\r?\n/)[0].slice(0, 160)}` : ''}`);
  }
  if (!r.stdout.length) throw new VoiceError('empty', 'audio vide retourné par le process TTS');
  return { buf: r.stdout, mime: pipeline.tts.mime, durationMs };
}

/* Exportés pour les tests unitaires du bloc (sans effet au chargement). */
export const __test = { envInt, cleanCmd, cleanArgs };
