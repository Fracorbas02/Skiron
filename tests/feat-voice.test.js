// tests/feat-voice.test.js — bloc B1 « Voix (STT/TTS) sur les gateways » (CONTRACT-FEATURES.md).
//  - partie unitaire (fonctions pures de src/core/voice.js + normalisation de config de
//    src/features/gateway-voice.js) : whitelist mimes, contraintes taille/durée, résolution des
//    pipelines d'env, patch de config, décodage base64 strict ;
//  - partie process fils (vrais spawn, hermétiques, répertoires temporaires) : transcribeAudio /
//    synthesizeSpeech avec faux enfants STT/TTS — timeout, échec, transcript vide, AUCUNE
//    écriture disque de l'audio (cwd vide avant/après), env fils minimal (aucun secret du
//    serveur ne fuit vers le process de transcription) ;
//  - partie intégration (boot du vrai serveur en process fils, mocks Telegram + Graph WhatsApp,
//    faux binaire vibe, faux enfants STT/TTS, style tests/v9.cron.test.js) : routes
//    config/test (auth + CSRF + validations + persistance 0600), STT désactivé par défaut
//    (RGPD : ignoré + audité, aucune session créée, notice UNE fois), note vocale Telegram →
//    transcription → entrée de session {transcript} + prompt « [message vocal] … » + réponse,
//    refus mime/taille/durée, note vocale WhatsApp de bout en bout (webhook), route de test
//    STT/TTS, audit sans contenu ni secret, aucun fichier audio écrit sur le disque.
// Lancer : env -u LD_LIBRARY_PATH node --test tests/feat-voice.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  VoiceError,
  VOICE_MIME_WHITELIST,
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_DURATION_SEC,
  normalizeAudioMime,
  resolveVoiceLimits,
  checkAudioConstraints,
  resolveVoicePipeline,
  normalizeVoiceConfigPatch,
  decodeBase64Audio,
  voiceChildEnv,
  runVoiceChild,
  transcribeAudio,
  synthesizeSpeech,
} from '../src/core/voice.js';
import { normalizeVoiceState } from '../src/features/gateway-voice.js';
import { PAIRING_PLATFORMS } from '../src/core/pairing.js';

/* ==================== Partie 1 — tests unitaires (pur, zéro I/O) ==================== */

test('B1 unit — normalizeAudioMime : whitelist ogg/opus/mp3/m4a/wav, paramètres retirés, refus', () => {
  // acceptés (casse insensibles, paramètres « ;… » retirés)
  assert.equal(normalizeAudioMime('audio/ogg'), 'audio/ogg');
  assert.equal(normalizeAudioMime('audio/opus'), 'audio/ogg');
  assert.equal(normalizeAudioMime('audio/ogg; codecs=opus'), 'audio/ogg'); // WhatsApp voice note
  assert.equal(normalizeAudioMime('APPLICATION/OGG'), 'audio/ogg');
  assert.equal(normalizeAudioMime('audio/mpeg'), 'audio/mpeg');
  assert.equal(normalizeAudioMime('audio/mp3'), 'audio/mpeg');
  assert.equal(normalizeAudioMime('audio/mp4'), 'audio/mp4');
  assert.equal(normalizeAudioMime('audio/m4a'), 'audio/mp4');
  assert.equal(normalizeAudioMime('audio/x-m4a'), 'audio/mp4');
  assert.equal(normalizeAudioMime('audio/wav'), 'audio/wav');
  assert.equal(normalizeAudioMime('audio/x-wav'), 'audio/wav');
  assert.equal(normalizeAudioMime(' audio/wave '), 'audio/wav');
  // refusés
  assert.equal(normalizeAudioMime('audio/flac'), null);
  assert.equal(normalizeAudioMime('video/mp4'), null);
  assert.equal(normalizeAudioMime('text/plain'), null);
  assert.equal(normalizeAudioMime('image/png'), null);
  assert.equal(normalizeAudioMime(''), null);
  assert.equal(normalizeAudioMime(null), null);
  assert.equal(normalizeAudioMime(undefined), null);
  assert.equal(normalizeAudioMime(42), null);
  assert.equal(normalizeAudioMime('audio/ogg'.repeat(20)), null); // > 128 car.
  // la whitelist ne contient que les 4 familles imposées
  const fams = new Set([...VOICE_MIME_WHITELIST.values()]);
  assert.deepEqual([...fams].sort(), ['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav']);
});

test('B1 unit — resolveVoiceLimits / checkAudioConstraints : défauts, plafonds, refus', () => {
  const def = resolveVoiceLimits({});
  assert.equal(def.maxBytes, DEFAULT_MAX_AUDIO_BYTES);
  assert.equal(def.maxDurationSec, DEFAULT_MAX_DURATION_SEC);
  // env opérateur borné
  assert.deepEqual(resolveVoiceLimits({ VOICE_MAX_AUDIO_BYTES: '2048', VOICE_MAX_DURATION_SEC: '42' }), { maxBytes: 2048, maxDurationSec: 42 });
  assert.equal(resolveVoiceLimits({ VOICE_MAX_AUDIO_BYTES: 'abc' }).maxBytes, DEFAULT_MAX_AUDIO_BYTES); // invalide → défaut
  assert.equal(resolveVoiceLimits({ VOICE_MAX_AUDIO_BYTES: String(30 * 1024 * 1024) }).maxBytes, DEFAULT_MAX_AUDIO_BYTES); // > borne haute → défaut
  assert.equal(resolveVoiceLimits({ VOICE_MAX_DURATION_SEC: '0' }).maxDurationSec, DEFAULT_MAX_DURATION_SEC);

  const limits = { maxBytes: 100, maxDurationSec: 10 };
  assert.deepEqual(checkAudioConstraints({ byteLength: 50, mime: 'audio/ogg', durationSec: 5 }, limits), { ok: true, mime: 'audio/ogg' });
  assert.deepEqual(checkAudioConstraints({ byteLength: 50, mime: 'audio/ogg; codecs=opus', durationSec: null }, limits), { ok: true, mime: 'audio/ogg' });
  assert.equal(checkAudioConstraints({ byteLength: 50, mime: 'audio/flac' }, limits).code, 'bad_mime');
  assert.equal(checkAudioConstraints({ byteLength: 101, mime: 'audio/ogg' }, limits).code, 'too_large');
  assert.equal(checkAudioConstraints({ byteLength: 100, mime: 'audio/ogg' }, limits).ok, true); // pile au plafond
  assert.equal(checkAudioConstraints({ byteLength: 50, mime: 'audio/ogg', durationSec: 11 }, limits).code, 'too_long');
  assert.equal(checkAudioConstraints({ byteLength: 50, mime: 'audio/ogg', durationSec: 10 }, limits).ok, true);
  assert.equal(checkAudioConstraints({ byteLength: 0, mime: 'audio/ogg' }, limits).code, 'empty');
  assert.equal(checkAudioConstraints({ byteLength: -5, mime: 'audio/ogg' }, limits).code, 'empty');
  assert.equal(checkAudioConstraints({}, limits).code, 'bad_mime'); // mime absent d'abord
});

test('B1 unit — resolveVoicePipeline : env opérateur, args tableau, timeouts bornés, clés API', () => {
  // rien configuré → voies nulles
  const none = resolveVoicePipeline({});
  assert.equal(none.stt, null);
  assert.equal(none.tts, null);
  assert.equal(none.lang, 'fr');

  const p = resolveVoicePipeline({
    VOICE_STT_CMD: '/usr/bin/stt-tool',
    VOICE_STT_ARGS: '--model tiny --lang auto',
    VOICE_STT_TIMEOUT_SEC: '45',
    VOICE_STT_API_KEY: 'sk-stt-secret',
    VOICE_STT_LANG: 'fr',
    VOICE_TTS_CMD: '/usr/bin/tts-tool',
    VOICE_TTS_API_KEY: 'sk-tts-secret',
    VOICE_TTS_MIME: 'audio/ogg',
  });
  assert.equal(p.stt.cmd, '/usr/bin/stt-tool');
  assert.deepEqual(p.stt.args, ['--model', 'tiny', '--lang', 'auto']); // split espaces, JAMAIS de shell
  assert.equal(p.stt.timeoutMs, 45_000);
  assert.equal(p.stt.apiKey, 'sk-stt-secret');
  assert.equal(p.tts.cmd, '/usr/bin/tts-tool');
  assert.deepEqual(p.tts.args, []);
  assert.equal(p.tts.timeoutMs, 60_000); // défaut
  assert.equal(p.tts.mime, 'audio/ogg');
  assert.equal(p.tts.apiKey, 'sk-tts-secret');

  // commande vide/invalide → voie nulle (fail-closed)
  assert.equal(resolveVoicePipeline({ VOICE_STT_CMD: '   ' }).stt, null);
  assert.equal(resolveVoicePipeline({ VOICE_STT_CMD: 'a'.repeat(600) }).stt, null);
  assert.equal(resolveVoicePipeline({ VOICE_STT_CMD: '/bin/x', VOICE_STT_ARGS: 'ok\0bad' }).stt, null); // NUL → refus
  // timeout borné [1 s, 300 s]
  assert.equal(resolveVoicePipeline({ VOICE_STT_CMD: '/bin/x', VOICE_STT_TIMEOUT_SEC: '0' }).stt.timeoutMs, 60_000);
  assert.equal(resolveVoicePipeline({ VOICE_STT_CMD: '/bin/x', VOICE_STT_TIMEOUT_SEC: '99999' }).stt.timeoutMs, 60_000);
  assert.equal(resolveVoicePipeline({ VOICE_STT_CMD: '/bin/x', VOICE_STT_TIMEOUT_SEC: '5' }).stt.timeoutMs, 5_000);
  // TTS mime hors whitelist → repli audio/mpeg
  assert.equal(resolveVoicePipeline({ VOICE_TTS_CMD: '/bin/y', VOICE_TTS_MIME: 'audio/flac' }).tts.mime, 'audio/mpeg');
});

test('B1 unit — normalizeVoiceConfigPatch : {voice:{…}} ou à plat, booléens uniquement', () => {
  assert.deepEqual(normalizeVoiceConfigPatch({ voice: { stt: true } }), { stt: true });
  assert.deepEqual(normalizeVoiceConfigPatch({ voice: { stt: true, tts: false } }), { stt: true, tts: false });
  assert.deepEqual(normalizeVoiceConfigPatch({ tts: true }), { tts: true }); // à plat
  assert.deepEqual(normalizeVoiceConfigPatch({ stt: false, tts: true }), { stt: false, tts: true });
  assert.throws(() => normalizeVoiceConfigPatch(null), (e) => e instanceof VoiceError && e.code === 'bad_request');
  assert.throws(() => normalizeVoiceConfigPatch('x'), /objet/);
  assert.throws(() => normalizeVoiceConfigPatch({}), /au moins un champ/);
  assert.throws(() => normalizeVoiceConfigPatch({ voice: {} }), /au moins un champ/);
  assert.throws(() => normalizeVoiceConfigPatch({ voice: 'oui' }), /objet/);
  assert.throws(() => normalizeVoiceConfigPatch({ voice: { stt: 'oui' } }), /booléen/);
  assert.throws(() => normalizeVoiceConfigPatch({ stt: 1 }), /booléen/);
});

test('B1 unit — decodeBase64Audio : strict, plafond avant décodage', () => {
  const buf = Buffer.from('audio-binaire-de-test');
  const b64 = buf.toString('base64');
  assert.deepEqual(decodeBase64Audio(b64, 1024), buf);
  assert.deepEqual(decodeBase64Audio(b64, buf.length), buf); // pile au plafond
  assert.throws(() => decodeBase64Audio(b64, buf.length - 1), (e) => e.code === 'too_large');
  assert.throws(() => decodeBase64Audio('', 1024), (e) => e.code === 'bad_request');
  assert.throws(() => decodeBase64Audio('!!!pas-base64!!!', 1024), (e) => e.code === 'bad_request');
  assert.throws(() => decodeBase64Audio('abc', 1024), (e) => e.code === 'bad_request'); // longueur % 4 !== 0
  assert.throws(() => decodeBase64Audio(42, 1024), (e) => e.code === 'bad_request');
  // plafond AVANT décodage : une entrée énorme est refusée sans allouer
  const huge = 'A'.repeat(4 * 1024 * 1024);
  assert.throws(() => decodeBase64Audio(huge, 1024), (e) => e.code === 'too_large');
});

test('B1 unit — normalizeVoiceState : défauts désactivés, booléens uniquement (RGPD)', () => {
  const def = normalizeVoiceState(null);
  assert.deepEqual(def.telegram, { stt: false, tts: false });
  assert.deepEqual(def.whatsapp, { stt: false, tts: false });
  // Robuste aux plateformes ajoutées (B2 a ajouté signal/matrix à PAIRING_PLATFORMS après B1) :
  // toutes les plateformes connues ont les défauts désactivés (RGPD), sans liste en dur.
  assert.deepEqual(Object.keys(def).sort(), [...PAIRING_PLATFORMS].sort());
  for (const p of PAIRING_PLATFORMS) assert.deepEqual(def[p], { stt: false, tts: false });
  const s = normalizeVoiceState({ telegram: { stt: true, tts: 'oui' }, whatsapp: { stt: 1 }, evil: { stt: true } });
  assert.deepEqual(s.telegram, { stt: true, tts: false }); // 'oui' → false (booléen strict)
  assert.deepEqual(s.whatsapp, { stt: false, tts: false }); // 1 → false
  assert.equal(s.evil, undefined); // plateforme inconnue ignorée
  assert.deepEqual(normalizeVoiceState('garbage').discord, { stt: false, tts: false });
});

/* ==================== Partie 2 — process fils (vrais spawn, hermétiques) ==================== */

// Répertoire temporaire pour les faux enfants et les cwds de test
const unitBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b1-voice-unit-'));

// Faux enfant STT : lit l'audio sur stdin, écrit « transcription factice (<n> octets) » sur
// stdout, et les CLÉS de son environnement sur stderr (pour vérifier l'env minimal).
const fakeSttPath = path.join(unitBase, 'fake-stt.cjs');
fs.writeFileSync(
  fakeSttPath,
  'let ch = [];\n' +
    'process.stdin.on("data", (c) => ch.push(c));\n' +
    'process.stdin.on("end", () => {\n' +
    '  const n = Buffer.concat(ch).length;\n' +
    '  process.stderr.write("ENVKEYS:" + Object.keys(process.env).sort().join(",") + "\\n");\n' +
    '  process.stdout.write("transcription factice (" + n + " octets)");\n' +
    '});\n'
);
// Faux enfant STT qui échoue (exit 3)
const fakeSttFailPath = path.join(unitBase, 'fake-stt-fail.cjs');
fs.writeFileSync(fakeSttFailPath, 'process.stdin.resume();\nprocess.stdin.on("end", () => { process.stderr.write("boom\\n"); process.exit(3); });\n');
// Faux enfant STT qui ne répond jamais (timeout)
const fakeSttSlowPath = path.join(unitBase, 'fake-stt-slow.cjs');
fs.writeFileSync(fakeSttSlowPath, 'process.stdin.resume();\nsetTimeout(() => process.stdout.write("trop tard"), 30000);\n');
// Faux enfant STT qui répond vide
const fakeSttEmptyPath = path.join(unitBase, 'fake-stt-empty.cjs');
fs.writeFileSync(fakeSttEmptyPath, 'process.stdin.resume();\nprocess.stdin.on("end", () => process.stdout.write("   \\n"));\n');
// Faux enfant TTS : lit le texte sur stdin, écrit « FAKEAUDIO:<texte> » sur stdout
const fakeTtsPath = path.join(unitBase, 'fake-tts.cjs');
fs.writeFileSync(
  fakeTtsPath,
  'let ch = [];\n' +
    'process.stdin.on("data", (c) => ch.push(c));\n' +
    'process.stdin.on("end", () => {\n' +
    '  const t = Buffer.concat(ch).toString("utf8");\n' +
    '  process.stdout.write(Buffer.concat([Buffer.from("FAKEAUDIO:"), Buffer.from(t)]));\n' +
    '});\n'
);
// Faux enfant qui quitte IMMÉDIATEMENT sans lire stdin (EPIPE côté parent : ne doit pas planter)
const fakeSttNoReadPath = path.join(unitBase, 'fake-stt-noread.cjs');
fs.writeFileSync(fakeSttNoReadPath, 'process.exit(0);\n');

const sttPipeline = (over = {}) => ({
  limits: { maxBytes: 1024, maxDurationSec: 60 },
  lang: 'fr',
  stt: { cmd: process.execPath, args: [fakeSttPath], timeoutMs: 10_000, apiKey: null, ...over },
  tts: null,
});

test('B1 child — transcribeAudio : stdin/stdout, transcript, AUCUNE écriture disque', async () => {
  const cwd = path.join(unitBase, 'cwd-stt');
  fs.mkdirSync(cwd, { recursive: true });
  const before = fs.readdirSync(cwd);
  const audio = Buffer.from('ODD-AUDIO-BYTES-0123456789');
  const r = await transcribeAudio(audio, 'audio/ogg', sttPipeline(), { cwd });
  assert.equal(r.transcript, `transcription factice (${audio.length} octets)`);
  assert.ok(Number.isInteger(r.durationMs) && r.durationMs >= 0);
  // l'audio n'a touché AUCUN fichier : le cwd du fils est strictement inchangé
  assert.deepEqual(fs.readdirSync(cwd), before);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('B1 child — env du fils minimal : aucun secret du serveur ne fuit, clé API transmise si configurée', async () => {
  // secrets posés dans l'env du process de test (comme le vrai serveur les aurait)
  process.env.VIBECODEWEB_TOKEN = 'tok-secret-serveur-123';
  process.env.TELEGRAM_BOT_TOKEN = 'tg-secret-456';
  process.env.MISTRAL_API_KEY = 'mistral-secret-789';
  try {
    const r = await runVoiceChild({
      cmd: process.execPath,
      args: [fakeSttPath],
      input: Buffer.from('abc'),
      timeoutMs: 10_000,
      env: { VOICE_AUDIO_MIME: 'audio/ogg', VOICE_STT_API_KEY: 'sk-stt-secret' },
    });
    assert.equal(r.code, 0);
    const keys = (r.stderr.match(/ENVKEYS:([^\n]*)/) || [])[1] || '';
    // la clé API de la voie EST transmise (le fils STT en a besoin)
    assert.match(keys, /VOICE_STT_API_KEY/);
    assert.match(keys, /VOICE_AUDIO_MIME/);
    // mais AUCUN secret du serveur ne fuit vers le fils
    assert.doesNotMatch(keys, /VIBECODEWEB_TOKEN/);
    assert.doesNotMatch(keys, /TELEGRAM_BOT_TOKEN/);
    assert.doesNotMatch(keys, /MISTRAL_API_KEY/);
    assert.ok(!r.stderr.includes('tok-secret-serveur-123'));
    assert.ok(!r.stderr.includes('tg-secret-456'));
    assert.ok(!r.stderr.includes('mistral-secret-789'));
    // PATH épinglé (anti PATH-hijack), pas celui hérité
    const env = voiceChildEnv({});
    assert.equal(env.PATH, process.env.VIBECODEWEB_CHILD_PATH || '/usr/local/bin:/usr/bin:/bin');
    assert.equal(env.VIBECODEWEB_TOKEN, undefined);
  } finally {
    delete process.env.VIBECODEWEB_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.MISTRAL_API_KEY;
  }
});

test('B1 child — transcribeAudio : échec fils, timeout, transcript vide, mimes/tailles refusés, non configuré', async () => {
  const audio = Buffer.from('abc');
  // échec du fils (exit 3)
  await assert.rejects(
    () => transcribeAudio(audio, 'audio/ogg', sttPipeline({ args: [fakeSttFailPath] })),
    (e) => e instanceof VoiceError && e.code === 'failed' && /code 3/.test(e.message)
  );
  // timeout (SIGKILL) — timeoutMs court passé en option (les tests ne dépendent pas de l'env)
  await assert.rejects(
    () => transcribeAudio(audio, 'audio/ogg', sttPipeline({ args: [fakeSttSlowPath] }), { timeoutMs: 400 }),
    (e) => e instanceof VoiceError && e.code === 'timeout'
  );
  // transcript vide
  await assert.rejects(
    () => transcribeAudio(audio, 'audio/ogg', sttPipeline({ args: [fakeSttEmptyPath] })),
    (e) => e.code === 'empty'
  );
  // mime hors whitelist → refus AVANT spawn
  await assert.rejects(() => transcribeAudio(audio, 'audio/flac', sttPipeline()), (e) => e.code === 'bad_mime');
  // taille au-delà du plafond
  await assert.rejects(() => transcribeAudio(Buffer.alloc(2048), 'audio/ogg', sttPipeline()), (e) => e.code === 'too_large');
  // audio vide
  await assert.rejects(() => transcribeAudio(Buffer.alloc(0), 'audio/ogg', sttPipeline()), (e) => e.code === 'empty');
  // pipeline non configuré
  await assert.rejects(() => transcribeAudio(audio, 'audio/ogg', { limits: { maxBytes: 1024, maxDurationSec: 60 }, stt: null, tts: null }), (e) => e.code === 'not_configured');
  // commande inexistante → échec propre (pas de crash)
  await assert.rejects(() => transcribeAudio(audio, 'audio/ogg', sttPipeline({ cmd: '/inexistant/stt' })), (e) => e.code === 'failed');
  // fils qui quitte sans lire stdin → EPIPE avalé, pas d'exception non gérée, erreur propre
  // (pipeline dédié avec plafond 128 Kio pour que le spawn ait bien lieu avec un input de 64 Kio)
  const bigPipeline = { ...sttPipeline({ args: [fakeSttNoReadPath] }), limits: { maxBytes: 128 * 1024, maxDurationSec: 60 } };
  await assert.rejects(
    () => transcribeAudio(Buffer.alloc(64 * 1024, 7), 'audio/ogg', bigPipeline),
    (e) => e instanceof VoiceError && (e.code === 'empty' || e.code === 'failed')
  );
});

test('B1 child — synthesizeSpeech : texte par stdin, audio sur stdout, validations', async () => {
  const cwd = path.join(unitBase, 'cwd-tts');
  fs.mkdirSync(cwd, { recursive: true });
  const pipeline = {
    limits: { maxBytes: 1024, maxDurationSec: 60 },
    lang: 'fr',
    stt: null,
    tts: { cmd: process.execPath, args: [fakeTtsPath], timeoutMs: 10_000, apiKey: null, mime: 'audio/mpeg' },
  };
  const r = await synthesizeSpeech('bonjour vocal', pipeline, { cwd });
  assert.equal(r.buf.toString('utf8'), 'FAKEAUDIO:bonjour vocal');
  assert.equal(r.mime, 'audio/mpeg');
  assert.deepEqual(fs.readdirSync(cwd), []); // aucune écriture disque
  // validations
  await assert.rejects(() => synthesizeSpeech('', pipeline), (e) => e.code === 'bad_request');
  await assert.rejects(() => synthesizeSpeech('x'.repeat(5000), pipeline), (e) => e.code === 'bad_request');
  await assert.rejects(() => synthesizeSpeech(42, pipeline), (e) => e.code === 'bad_request');
  await assert.rejects(() => synthesizeSpeech('bonjour', { ...pipeline, tts: null }), (e) => e.code === 'not_configured');
  await assert.rejects(() => synthesizeSpeech('bonjour', { ...pipeline, tts: { ...pipeline.tts, args: [fakeSttFailPath] } }), (e) => e.code === 'failed');
});

test.after(() => {
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(unitBase, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* ==================== Partie 3 — intégration (vrai serveur + mocks) ==================== */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const TG_TOKEN = 'tg-token-b1-voice';
const TG_CHAT = '424242';
const WA_TOKEN = 'wa-token-b1-voice';
const WA_PHONE_ID = '1234567890';
const WA_VERIFY = 'wa-verify-b1';
const WA_SECRET = 'wa-secret-b1';
const WA_USER = '33612345678';
// plafonds voix volontairement minuscules pour tester les refus sans gros buffers
const VOICE_MAX_BYTES = 64;
const VOICE_MAX_DUR = 10;

let base;
let server;
let PORT = 0;
let BASE = '';
let vibeHomeDir;
let fakeVibe;
let vibeLogFile;
let tgServer;
let tgPort;
let waServer;
let waPort;
const tgQueue = []; // updates en attente côté mock getUpdates
const tgSent = []; // sendMessage reçus côté mock
const tgGetFileCalls = []; // file_id demandés via getFile
let tgFileBuf = Buffer.alloc(0); // contenu servi par /file/bot…
const waSent = []; // POST /<phoneId>/messages reçus côté mock
let waFileBuf = Buffer.alloc(0); // contenu servi par /dl/<id>
const waMediaCalls = []; // media id résolus via GET /<media_id>

function startTgMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean);
      // /bot<token>/<method> ou /file/bot<token>/<path>
      const method = parts[1] || '';
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (parts[0] === 'file') {
        // téléchargement du fichier audio (binaire en mémoire côté mock)
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(tgFileBuf);
        return;
      }
      if (method === 'getUpdates') return json({ ok: true, result: tgQueue.splice(0, tgQueue.length) });
      if (method === 'getFile') {
        const fileId = u.searchParams.get('file_id') || '';
        tgGetFileCalls.push(fileId);
        return json({ ok: true, result: { file_path: `voice/${fileId}.ogg` } });
      }
      if (method === 'sendMessage' || method === 'sendChatAction') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          if (method === 'sendMessage') { try { tgSent.push(JSON.parse(b)); } catch { /* ignore */ } }
          json({ ok: true, result: { message_id: tgSent.length } });
        });
        return;
      }
      if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true } });
      json({ ok: false }, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function startWaMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const parts = u.pathname.split('/').filter(Boolean);
      const json = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && parts[0] === 'dl') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(waFileBuf);
        return;
      }
      if (req.method === 'GET' && parts.length === 1 && /^media-/.test(parts[0])) {
        // résolution du media id → download_url (MÊME origine que la base, sinon netguard SSRF) ;
        // gateway.js lit meta.json.download_url
        waMediaCalls.push(parts[0]);
        return json({ download_url: `http://127.0.0.1:${waPort}/dl/${parts[0]}`, mime_type: 'audio/ogg', file_size: waFileBuf.length });
      }
      if (req.method === 'POST' && parts[0] === WA_PHONE_ID && parts[1] === 'messages') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          try { waSent.push(JSON.parse(b)); } catch { /* ignore */ }
          json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.1' }] });
        });
        return;
      }
      json({}, 404);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function serverEnv() {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
    WHATSAPP_ACCESS_TOKEN: WA_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: WA_PHONE_ID,
    WHATSAPP_VERIFY_TOKEN: WA_VERIFY,
    WHATSAPP_WEBHOOK_SECRET: WA_SECRET,
    VIBECODEWEB_WHATSAPP_API_BASE: `http://127.0.0.1:${waPort}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    VIBECODEWEB_PAIRING: '0', // ces tests vérifient le flux voix, pas le gate pairing
    // pipelines voix : faux enfants node (absolus, args tableau)
    VOICE_STT_CMD: process.execPath,
    VOICE_STT_ARGS: path.join(base, 'fake-stt.cjs'),
    VOICE_TTS_CMD: process.execPath,
    VOICE_TTS_ARGS: path.join(base, 'fake-tts.cjs'),
    VOICE_MAX_AUDIO_BYTES: String(VOICE_MAX_BYTES),
    VOICE_MAX_DURATION_SEC: String(VOICE_MAX_DUR),
  };
}

async function waitHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* pas prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function spawnServer() {
  for (let attempt = 0; attempt < 4; attempt++) {
    // port aléatoire haut (évite les collisions avec les autres sessions de test sur la machine)
    PORT = 20000 + Math.floor(Math.random() * 1000);
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(path.join(base, `server-${attempt}.log`));
    server.stdout.on('data', (d) => log.write(d));
    server.stderr.on('data', (d) => log.write(d));
    try {
      await waitHealth(8000);
      return;
    } catch (e) {
      try { server.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('boot serveur de test impossible');
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

async function waitFor(cond, timeoutMs = 12000, step = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

const vibeLog = () => {
  try { return fs.readFileSync(vibeLogFile, 'utf8'); } catch { return ''; }
};
const auditLog = () => {
  try { return fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8'); } catch { return ''; }
};

function pushTgVoice(updateId, fileId, { mime = 'audio/ogg', duration = 3, caption } = {}) {
  tgQueue.push({
    update_id: updateId,
    message: {
      message_id: updateId,
      chat: { id: Number(TG_CHAT), type: 'private' },
      from: { id: 42, first_name: 'Alice' },
      ...(caption ? { caption } : {}),
      voice: { file_id: fileId, mime_type: mime, duration },
    },
  });
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-b1-voice-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  // faux binaire vibe headless : journalise chaque prompt reçue, émet UNE entry assistant
  // « pong(<prompt tronqué 60 car.) », exit 0
  vibeLogFile = path.join(base, 'vibe-prompts.log');
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'const fs = require("fs");\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      `fs.appendFileSync(${JSON.stringify(vibeLogFile)}, p + "\\n---\\n");\n` +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  // faux enfants STT/TTS (mêmes protocoles que la partie 2)
  fs.writeFileSync(
    path.join(base, 'fake-stt.cjs'),
    'let ch = [];\nprocess.stdin.on("data", (c) => ch.push(c));\nprocess.stdin.on("end", () => {\n' +
      '  const n = Buffer.concat(ch).length;\n  process.stdout.write("transcription factice (" + n + " octets)");\n});\n'
  );
  fs.writeFileSync(
    path.join(base, 'fake-tts.cjs'),
    'let ch = [];\nprocess.stdin.on("data", (c) => ch.push(c));\nprocess.stdin.on("end", () => {\n' +
      '  const t = Buffer.concat(ch).toString("utf8");\n  process.stdout.write(Buffer.concat([Buffer.from("FAKEAUDIO:"), Buffer.from(t)]));\n});\n'
  );
  tgServer = await startTgMock();
  tgPort = tgServer.address().port;
  waServer = await startWaMock();
  waPort = waServer.address().port;
  await spawnServer();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { tgServer.close(); } catch { /* ignore */ }
  try { waServer.close(); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('B1 int — routes config : défauts désactivés (RGPD), capabilities, validations, auth/CSRF, aucune écriture sur GET', async () => {
  // défauts : tout désactivé, pipelines configurés côté env mais pas « ready »
  const g0 = await api('GET', '/api/gateway/telegram/voice/config');
  assert.equal(g0.status, 200);
  assert.deepEqual(g0.json.voice, { stt: false, tts: false });
  assert.deepEqual(g0.json.capabilities, { stt: true, tts: true }); // VOICE_STT_CMD/TTS_CMD posés
  assert.deepEqual(g0.json.ready, { stt: false, tts: false });
  assert.equal(g0.json.limits.maxBytes, VOICE_MAX_BYTES);
  assert.equal(g0.json.limits.maxDurationSec, VOICE_MAX_DUR);
  assert.deepEqual(g0.json.limits.mimes, ['ogg/opus', 'mp3', 'm4a', 'wav']);
  // GET n'écrit rien : pas de fichier de config tant que l'admin n'a pas POSTé
  assert.ok(!fs.existsSync(path.join(base, 'data', 'gateway-voice.json')), 'GET ne persiste rien');

  // plateforme inconnue → 404
  assert.equal((await api('GET', '/api/gateway/nope/voice/config')).status, 404);
  assert.equal((await api('POST', '/api/gateway/nope/voice/config', { voice: { stt: true } })).status, 404);
  // validations 400
  assert.equal((await api('POST', '/api/gateway/telegram/voice/config', {})).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/config', { voice: {} })).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/config', { voice: { stt: 'oui' } })).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/config', 'garbage')).status, 400);
  // auth 401 / CSRF 403
  assert.equal((await api('GET', '/api/gateway/telegram/voice/config', undefined, { auth: false })).status, 401);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/config', { voice: { stt: true } }, { auth: false })).status, 401);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/config', { voice: { stt: true } }, { xw: false })).status, 403);
});

test('B1 int — STT désactivé par défaut : note vocale ignorée + audité, AUCUNE session créée, notice UNE fois', async () => {
  // active la plateforme Telegram (snapshot initial : file vide → initialized, aucun historique)
  const t = await api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  assert.equal(t.status, 200);
  assert.equal(t.json.telegram.enabled, true);

  const before = tgSent.length;
  tgFileBuf = Buffer.from('A'.repeat(32));
  pushTgVoice(1, 'f-disabled-1');
  const gotNotice = await waitFor(() => tgSent.length > before, 12000);
  assert.ok(gotNotice, 'notice « transcription désactivée » reçue côté mock Telegram');
  assert.match(String(tgSent[tgSent.length - 1].text), /transcription vocale est désactivée/);
  assert.equal(String(tgSent[tgSent.length - 1].chat_id), TG_CHAT);

  // AUCUNE session créée pour la room (pas de ensureRoom sur le chemin refusé)
  const chats = await api('GET', '/api/gateway/telegram/chats');
  assert.equal(chats.status, 200);
  assert.deepEqual(chats.json.chats, [], 'aucune session créée pour un vocal refusé');
  // aucun run lancé
  assert.equal(vibeLog(), '', 'aucun run vibe pour un vocal désactivé');
  // audité, sans contenu
  assert.match(auditLog(), /gateway\.voice\.ignored/);
  assert.match(auditLog(), /stt-disabled/);

  // 2ᵉ note vocale : PAS de 2ᵉ notice (UNE fois par room), mais 2ᵉ audit
  pushTgVoice(2, 'f-disabled-2');
  await new Promise((r) => setTimeout(r, 2500)); // 2 ticks de poll
  assert.equal(tgSent.length, before + 1, 'notice envoyée UNE seule fois par room');
  const nIgnored = (auditLog().match(/gateway\.voice\.ignored/g) || []).length;
  assert.ok(nIgnored >= 2, 'chaque vocal ignoré est audité');
});

test('B1 int — activation STT + note vocale Telegram : transcription → entrée {transcript} + prompt + réponse, zéro fichier audio', async () => {
  // consentement explicite admin (RGPD)
  const cfg = await api('POST', '/api/gateway/telegram/voice/config', { voice: { stt: true } });
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.json.voice, { stt: true, tts: false });
  // persistance 0600 atomique
  const cfgFile = path.join(base, 'data', 'gateway-voice.json');
  assert.ok(fs.existsSync(cfgFile), 'config persistée');
  assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600, 'gateway-voice.json en 0600');
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).telegram, { stt: true, tts: false });
  const g = await api('GET', '/api/gateway/telegram/voice/config');
  assert.deepEqual(g.json.ready, { stt: true, tts: false });

  // note vocale entrante (32 octets ≤ plafond 64, mime ogg, durée 3 s ≤ 10 s)
  tgFileBuf = Buffer.from('B'.repeat(32));
  const before = tgSent.length;
  pushTgVoice(3, 'f-ok-1');
  const okRun = await waitFor(() => vibeLog().includes('transcription factice (32 octets)'), 15000);
  assert.ok(okRun, 'run vibe lancé avec le transcript dans le prompt');
  assert.match(vibeLog(), /\[message vocal\] transcription factice \(32 octets\)/, 'prompt marqué « [message vocal] »');
  assert.deepEqual(tgGetFileCalls, ['f-ok-1'], 'audio téléchargé via getFile (en mémoire)');

  // entrée de session avec champ `transcript` — JAMAIS le binaire
  const chats = (await api('GET', '/api/gateway/telegram/chats')).json.chats;
  assert.equal(chats.length, 1);
  const sess = await api('GET', `/api/sessions/${chats[0].sessionId}`);
  assert.equal(sess.status, 200);
  const ventries = sess.json.session.entries.filter((e) => e && e.type === 'voice');
  assert.equal(ventries.length, 1, 'une entrée de session de type voice');
  assert.equal(ventries[0].transcript, 'transcription factice (32 octets)');
  assert.equal(ventries[0].mime, 'audio/ogg');
  assert.equal(ventries[0].durationSec, 3);
  assert.equal(ventries[0].role, 'user');
  assert.ok(!JSON.stringify(ventries[0]).includes('QkJC'), 'jamais de binaire/base64 dans l\'entrée');

  // réponse assistant renvoyée à la room
  const gotReply = await waitFor(() => tgSent.length > before && /pong\(\[message vocal\]/.test(String(tgSent[tgSent.length - 1].text || '')), 12000);
  assert.ok(gotReply, 'réponse pong([message vocal] …) reçue côté mock');

  // audit : transcribed avec longueur, JAMAIS le contenu ni le token
  const audit = auditLog();
  assert.match(audit, /gateway\.voice\.transcribed/);
  assert.match(audit, /len:\d+/);
  assert.ok(!audit.includes('transcription factice'), 'jamais le transcript dans audit.log');
  assert.ok(!audit.includes(TG_TOKEN), 'jamais le token Telegram dans audit.log');

  // AUCUN fichier audio écrit : workdir de la session et data/ restent sans audio
  const audioRe = /\.(ogg|opus|mp3|m4a|wav)$/i;
  const walk = (dir) => {
    let out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out = out.concat(walk(p));
      else out.push(p);
    }
    return out;
  };
  const homeFiles = fs.existsSync(path.join(base, 'home')) ? walk(path.join(base, 'home')) : [];
  assert.deepEqual(homeFiles.filter((f) => audioRe.test(f)), [], 'aucun fichier audio dans le workdir');
  const dataFiles = walk(path.join(base, 'data'));
  assert.deepEqual(dataFiles.filter((f) => audioRe.test(f)), [], 'aucun fichier audio dans data/');
});

test('B1 int — refus mime (audio/flac) : pas de run, notice, audit bad_mime', async () => {
  const before = tgSent.length;
  const vibeBefore = vibeLog();
  tgFileBuf = Buffer.from('C'.repeat(32));
  pushTgVoice(4, 'f-badmime', { mime: 'audio/flac' });
  const got = await waitFor(() => tgSent.length > before, 12000);
  assert.ok(got, 'notice de refus reçue');
  assert.match(String(tgSent[tgSent.length - 1].text), /Format audio non pris en charge/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(vibeLog(), vibeBefore, 'aucun run pour un mime refusé');
  assert.match(auditLog(), /gateway\.voice\.refused[\s\S]{0,80}bad_mime/);
  // refus PRÉCOCE : l'audio n'est même pas téléchargé (pas de getFile pour f-badmime)
  assert.ok(!tgGetFileCalls.includes('f-badmime'), 'mime refusé avant téléchargement');
});

test('B1 int — refus taille (> 64 octets) : notice too_large, audit, pas de run', async () => {
  const before = tgSent.length;
  const vibeBefore = vibeLog();
  tgFileBuf = Buffer.from('D'.repeat(128)); // > plafond 64
  pushTgVoice(5, 'f-toolarge');
  const got = await waitFor(() => tgSent.length > before, 12000);
  assert.ok(got, 'notice « trop volumineux » reçue');
  assert.match(String(tgSent[tgSent.length - 1].text), /trop volumineux/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(vibeLog(), vibeBefore, 'aucun run pour un audio trop volumineux');
  assert.match(auditLog(), /gateway\.voice\.refused[\s\S]{0,80}too_large/);
});

test('B1 int — refus durée (> 10 s) : refus PRÉCOCE sans téléchargement, notice, audit', async () => {
  const before = tgSent.length;
  const vibeBefore = vibeLog();
  const getFileBefore = tgGetFileCalls.length;
  tgFileBuf = Buffer.from('E'.repeat(32));
  pushTgVoice(6, 'f-toolong', { duration: 60 });
  const got = await waitFor(() => tgSent.length > before, 12000);
  assert.ok(got, 'notice « trop long » reçue');
  assert.match(String(tgSent[tgSent.length - 1].text), /trop long/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(vibeLog(), vibeBefore, 'aucun run pour un vocal trop long');
  assert.equal(tgGetFileCalls.length, getFileBefore, 'durée refusée AVANT téléchargement (pas de getFile)');
  assert.match(auditLog(), /gateway\.voice\.refused[\s\S]{0,80}too_long/);
});

test('B1 int — note vocale WhatsApp de bout en bout : webhook 200 → transcription → entrée {transcript} + réponse Graph', async () => {
  // active WhatsApp + consentement STT pour cette plateforme
  assert.equal((await api('POST', '/api/gateway/whatsapp/toggle', { enabled: true })).status, 200);
  const cfg = await api('POST', '/api/gateway/whatsapp/voice/config', { stt: true }); // à plat accepté
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.json.voice, { stt: true, tts: false });

  waFileBuf = Buffer.from('F'.repeat(32));
  const vibeBefore = vibeLog();
  const payload = {
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: WA_USER, profile: { name: 'Toto' } }],
          messages: [{
            id: 'wamid.100',
            from: WA_USER,
            type: 'audio',
            audio: { id: 'media-1', mime_type: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 },
          }],
        },
      }],
    }],
  };
  const r = await fetch(`${BASE}/api/gateway/whatsapp/webhook/${WA_SECRET}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j, { ok: true, processed: 1 });

  // phase 2 (après le 200) : téléchargement média → transcription → run
  const okRun = await waitFor(() => vibeLog().length > vibeBefore.length && vibeLog().includes('transcription factice (32 octets)'), 15000);
  assert.ok(okRun, 'run vibe lancé depuis le webhook WhatsApp');
  assert.deepEqual(waMediaCalls, ['media-1'], 'media résolu via GET /<media_id> puis download_url');

  // session WhatsApp titrée « whatsapp: Toto », entrée voice avec mime canonique
  const chats = (await api('GET', '/api/gateway/whatsapp/chats')).json.chats;
  assert.equal(chats.length, 1);
  assert.equal(chats[0].title, 'whatsapp: Toto');
  const sess = await api('GET', `/api/sessions/${chats[0].sessionId}`);
  const ventries = sess.json.session.entries.filter((e) => e && e.type === 'voice');
  assert.equal(ventries.length, 1);
  assert.equal(ventries[0].transcript, 'transcription factice (32 octets)');
  assert.equal(ventries[0].mime, 'audio/ogg'); // « audio/ogg; codecs=opus » normalisé
  assert.equal(ventries[0].durationSec, 3);

  // réponse envoyée via Graph API
  const gotReply = await waitFor(() => waSent.length >= 1, 12000);
  assert.ok(gotReply, 'réponse reçue côté mock Graph');
  assert.equal(waSent[0].to, WA_USER);
  assert.match(String(waSent[0].text && waSent[0].text.body || ''), /pong\(\[message vocal\]/);

  // audit sans contenu ni secret WhatsApp
  const audit = auditLog();
  assert.ok(!audit.includes('transcription factice'));
  assert.ok(!audit.includes(WA_TOKEN));
  assert.ok(!audit.includes(WA_SECRET));
});

test('B1 int — route de test STT/TTS : transcript retourné à l\'admin, métadonnées TTS, refus 400/413/404', async () => {
  // STT : audio base64 + mime → transcript (admin authentifié uniquement)
  const audio = Buffer.from('G'.repeat(32));
  const stt = await api('POST', '/api/gateway/telegram/voice/test', { audioBase64: audio.toString('base64'), mime: 'audio/ogg' });
  assert.equal(stt.status, 200);
  assert.equal(stt.json.ok, true);
  assert.equal(stt.json.kind, 'stt');
  assert.equal(stt.json.transcript, 'transcription factice (32 octets)');
  assert.equal(stt.json.mime, 'audio/ogg');

  // TTS : texte → métadonnées seules (jamais l'audio dans la réponse JSON)
  const tts = await api('POST', '/api/gateway/telegram/voice/test', { text: 'bonjour' });
  assert.equal(tts.status, 200);
  assert.equal(tts.json.kind, 'tts');
  assert.equal(tts.json.bytes, Buffer.byteLength('FAKEAUDIO:bonjour'));
  assert.equal(tts.json.mime, 'audio/mpeg');
  assert.ok(!('buf' in tts.json) && !('audio' in tts.json), 'pas de binaire dans la réponse');

  // refus
  assert.equal((await api('POST', '/api/gateway/telegram/voice/test', {})).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/test', { audioBase64: audio.toString('base64'), mime: 'audio/flac' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/test', { audioBase64: '!!!', mime: 'audio/ogg' })).status, 400);
  const big = await api('POST', '/api/gateway/telegram/voice/test', { audioBase64: Buffer.alloc(128).toString('base64'), mime: 'audio/ogg' });
  assert.equal(big.status, 413);
  assert.equal(big.json.error, 'too_large');
  assert.equal((await api('POST', '/api/gateway/telegram/voice/test', { text: '' })).status, 400);
  assert.equal((await api('POST', '/api/gateway/nope/voice/test', { text: 'x' })).status, 404);
  // auth/CSRF
  assert.equal((await api('POST', '/api/gateway/telegram/voice/test', { text: 'x' }, { auth: false })).status, 401);
  assert.equal((await api('POST', '/api/gateway/telegram/voice/test', { text: 'x' }, { xw: false })).status, 403);

  // audit : route tracée, jamais le transcript ni les secrets
  const audit = auditLog();
  assert.match(audit, /gateway\.voice\.test/);
  assert.ok(!audit.includes('transcription factice'), 'jamais le transcript de test dans audit.log');
  assert.ok(!audit.includes(TOKEN), 'jamais le token dans audit.log');
});

test('B1 int — config TTS activable mais envoi vocal sortant non câblé (limite documentée) ; persistance.reload', async () => {
  // TTS activable via la config (le pipeline de synthèse existe et est testable) — l'ENVOI
  // de réponses vocales vers les plateformes reste hors périmètre B1 (réception uniquement).
  const cfg = await api('POST', '/api/gateway/telegram/voice/config', { voice: { tts: true } });
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.json.voice, { stt: true, tts: true });
  const g = await api('GET', '/api/gateway/telegram/voice/config');
  assert.deepEqual(g.json.voice, { stt: true, tts: true });
  assert.deepEqual(g.json.ready, { stt: true, tts: true });
  // retour arrière possible (désactivable — RGPD)
  const off = await api('POST', '/api/gateway/telegram/voice/config', { voice: { stt: false, tts: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.json.voice, { stt: false, tts: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(base, 'data', 'gateway-voice.json'), 'utf8')).telegram, { stt: false, tts: false });
});
