// tests/fix-S1.test.js — correctif F1 (faille S1, critique — audit 2026-12-12 §1/§5) :
// le pairing protège désormais TOUS les chats (DM, groupes Telegram, salons Discord/Slack).
//
// - dmOnly:true = « les groupes non approuvés sont REFUSÉS SILENCIEUSEMENT » (pending enregistré
//   pour l'admin, AUCUNE réponse au groupe, AUCUN run) ; dmOnly:false = acquittement aussi dans les groupes.
// - Allowlist par utilisateur : VIBECODEWEB_GATEWAY_ALLOWED_USERS (CSV, toutes plateformes) +
//   VIBECODEWEB_<PLATFORM>_ALLOWED_USERS — vérifiée sur inc.userId pour CHAQUE message, y compris
//   dans un chat approuvé. Allowlist définie + userId hors liste → aucun run (refus, ou silence
//   selon dmOnly pour les groupes). Aucune allowlist → comportement pairing seul (chat approuvé = ok).
// - Codes de pairing : expiration 1 h, max 3 demandes en attente par plateforme, lockout après
//   5 mauvais codes (anti bruteforce) — persisté dans pairing.json (0600), code jamais loggué/audité.
// - VIBECODEWEB_GATEWAY_ALLOWED_CHATS (H2) reste supporté et s'ajoute au gate.
//
// Correctif S1b (relecteur) :
// - Migration au boot DM-ONLY : seuls les chats privés (DM) de gateway.json passent en approved
//   (by "migration") ; un groupe/salon historiquement mappé passe en PENDING (jamais approuvé
//   automatiquement) + warning au boot invitant à ré-approuver explicitement.
// - TOCTOU : le gate (isApproved + allowlist user) est RE-VÉRIFIÉ au début de drain() et juste
//   avant startRun, et dans le callback onRunFinished qui enchaîne → message jeté (audité
//   « after-gate-recheck »), aucun run. DELETE /api/pairing/approved/… purge aussi la file et le
//   drain différé du chat (comme DELETE /api/gateway/…).
// - WhatsApp : si une allowlist users est définie pour whatsapp, VIBECODEWEB_WHATSAPP_APP_SECRET
//   (HMAC X-Hub-Signature-256) est OBLIGATOIRE → sinon POST webhook 403 fail-closed ; signature
//   invalide → 403.
// - Discord : isPrivate correct (type 1 = DM via /users/@me/channels, ou id d'env en « D… »).
// - Lockout temporaire 15 min (resetAt) après 5 mauvais codes, puis de nouveau testable ;
//   1 seul pending actif par chat (slot remplacé, pas empilé).
//
// Correctif S1c (3 résidus du relecteur sur e991f9e) :
// - TOCTOU : le gate (isApproved(chat) + userGateDenies(user)) est re-vérifié AVANT l'envoi de la
//   réponse du run en cours (onRunFinished, via le message mémoisé au startRun) — révocation
//   mid-run → AUCUNE réponse envoyée au chat révoqué, file purgée, audité « after-gate-recheck ».
// - Migration cross-check : le champ persisté isPrivate de gateway.json n'est cru que s'il ne
//   contredit pas l'heuristique defaultIsPrivateChat — auto-approbation (by "migration") UNIQUEMENT
//   si isPrivate===true ET heuristic===true (id telegram négatif + isPrivate:true → pending,
//   JAMAIS approved). Slack « d… » minuscule = DM des deux côtés (/^d/i).
// - Slots pending : les entrées by:"migration" sont EXCLUES du compteur MAX_PENDING_PER_PLATFORM
//   (3 groupes migrés + 1 nouveau DM → la demande du DM est acceptée, pas max_pending).
//
// Correctif S1d (résidus du relecteur sur dbb0a72) :
// - Gate de LIVRAISON : sendToPlatform (export B2) et ctx.gatewaySend (§24, livraison cron legacy)
//   re-vérifient le gate AVANT tout sendReply (isRoomAllowed H2 + isApproved si pairing actif sur la
//   plateforme live + userGateDenies si userId pertinent) → si refus : AUCUN envoi, audité
//   « gateway.message.dropped / delivery-gate » (clé platform:chatId, jamais de contenu).
//   La livraison cron v9 (delivery gateway) passe par sendToPlatform → couverte.
// - TOCTOU commandes : handleCommand re-vérifie gateDeniesAtDrain juste avant chaque reply().
// - Migration whatsapp : defaultIsPrivateChat('whatsapp', id) = true seulement si !id.includes('@')
//   (« …@g.us » = groupe WhatsApp → jamais auto-approuvé).
// - Migration : les chatId hors RE_ID (ex. « abc!! », « …@g.us ») sont ignorés à la migration.
//
// Méthode : tests unitaires purs de src/core/pairing.js + intégration (vrai serveur booté en process
// fils, mock API Telegram + mock API Discord, faux binaire vibe — AUCUN vrai run vibe).
// Sessions construites via les vrais chemins (polling gateway / route /test / approve).
// Ports aléatoires 17000–17499 avec retry (contrat §49.1). Données dans des répertoires temporaires.
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S1.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pairingCore from '../src/core/pairing.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'S'.repeat(32);
const TG_TOKEN = 'test-bot-token-fix-s1';
const DC_CHANNEL = '444555666777'; // salon texte de serveur (type 0 → isPrivate false)
const DC_DM = '777000111222333444'; // DM du bot (type 1 via /users/@me/channels → isPrivate true)
const WA_PATH_SECRET = 'wa-path-secret-s1b';

/* ================= Tests unitaires purs — src/core/pairing.js ================= */

test('F1 (unit) — gateApplies couvre TOUS les chats (DM, groupes, salons) quand la barrière est active', () => {
  const st = (config) => ({ ...pairingCore.defaultPairingState(), config });
  for (const dmOnly of [true, false]) {
    const s = st({ allowAllUsers: false, pairingRequired: true, dmOnly });
    assert.equal(pairingCore.gateApplies(s, true), true, `dmOnly=${dmOnly} : DM verrouillé`);
    assert.equal(pairingCore.gateApplies(s, false), true, `dmOnly=${dmOnly} : groupe/salon verrouillé (F1/S1)`);
  }
  for (const cfg of [
    { allowAllUsers: true, pairingRequired: true, dmOnly: true },
    { allowAllUsers: false, pairingRequired: false, dmOnly: false },
  ]) {
    const s = st(cfg);
    assert.equal(pairingCore.gateApplies(s, true), false);
    assert.equal(pairingCore.gateApplies(s, false), false);
  }
});

test('F1 (unit) — resolveAllowedUsers / isUserAllowed : union globale+plateforme, null si aucune, fail-closed', () => {
  const env = {};
  // aucune allowlist définie → null (comportement pairing seul)
  assert.equal(pairingCore.resolveAllowedUsers(env, 'telegram'), null);
  assert.equal(pairingCore.resolveAllowedUsers(env, 'discord'), null);
  assert.equal(pairingCore.resolveAllowedUsers(env, 'signal'), null); // plateforme inconnue
  // globale seule
  env.VIBECODEWEB_GATEWAY_ALLOWED_USERS = '1001, 1002 ,';
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'telegram')].sort(), ['1001', '1002']);
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'slack')].sort(), ['1001', '1002']);
  // + spécifique plateforme (union)
  env.VIBECODEWEB_TELEGRAM_ALLOWED_USERS = '42';
  const tg = pairingCore.resolveAllowedUsers(env, 'telegram');
  assert.deepEqual([...tg].sort(), ['1001', '1002', '42']);
  env.VIBECODEWEB_DISCORD_ALLOWED_USERS = '7';
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'discord')].sort(), ['1001', '1002', '7']);
  assert.deepEqual([...pairingCore.resolveAllowedUsers(env, 'telegram')].sort(), ['1001', '1002', '42']);
  // isUserAllowed : null → true (pas d'allowlist), userId absent + allowlist définie → false
  assert.equal(pairingCore.isUserAllowed(null, '42'), true);
  assert.equal(pairingCore.isUserAllowed(null, undefined), true);
  assert.equal(pairingCore.isUserAllowed(tg, '42'), true);
  assert.equal(pairingCore.isUserAllowed(tg, 42), true); // number accepté (stringifié)
  assert.equal(pairingCore.isUserAllowed(tg, '777'), false);
  assert.equal(pairingCore.isUserAllowed(tg, undefined), false);
  assert.equal(pairingCore.isUserAllowed(tg, ''), false);
  assert.equal(pairingCore.isUserAllowed(new Set(['1']), '1'), true);
  assert.equal(pairingCore.isUserAllowed(new Set(), '1'), false);
});

test('F1 (unit) — registerPending : TTL 1 h, max 3 pending par plateforme, purge des demandes expirées', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-02-01T00:00:00.000Z';
  const r1 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '1', label: 'a', userId: '42' }, now);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.entry.expiresAt, '2026-02-01T01:00:00.000Z'); // CODE_TTL_MS = 1 h
  pairingCore.registerPending(s, { platform: 'telegram', chatId: '2' }, now);
  const r3 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '3' }, now);
  assert.equal(r3.reason, 'ok');
  assert.equal(Object.keys(s.pending).length, 3);
  // 4ᵉ demande en attente sur la MÊME plateforme → refusée (max_pending), rien d'enregistré
  const r4 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '4' }, now);
  assert.equal(r4.reason, 'max_pending');
  assert.equal(r4.entry, null);
  assert.equal(Object.keys(s.pending).length, 3);
  // autre plateforme : compteur indépendant
  const r5 = pairingCore.registerPending(s, { platform: 'discord', chatId: '9' }, now);
  assert.equal(r5.reason, 'ok');
  // demande expirée (> 1 h) → purgée, recréée avec un NOUVEAU code
  const r6 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '1' }, '2026-02-01T02:00:00.000Z');
  assert.equal(r6.created, true);
  assert.notEqual(r6.entry.code, r1.entry.code);
  assert.equal(r6.entry.expiresAt, '2026-02-01T03:00:00.000Z');
  // à 02:00, telegram 1/2/3 (expirés à 01:00) ET discord:9 (expiré à 01:00) sont purgés
  assert.equal(Object.keys(s.pending).filter((k) => k.startsWith('telegram:')).length, 1); // seul le nouveau telegram:1
  assert.equal(Object.keys(s.pending).filter((k) => k.startsWith('discord:')).length, 0);
  // pruneExpiredPending explicite
  const n = pairingCore.pruneExpiredPending(s, '2026-02-01T04:00:00.000Z');
  assert.equal(n, 1);
  assert.equal(Object.keys(s.pending).length, 0);
});

test('F1 (unit) — verifyPendingCode : bad_code → lockout après 5 échecs (bon code ensuite refusé), ok, expiré, no_pending', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-02-01T00:00:00.000Z';
  // no_pending
  let v = pairingCore.verifyPendingCode(s, 'telegram', '999', 'AAAAAA', now);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'no_pending');
  const { entry } = pairingCore.registerPending(s, { platform: 'telegram', chatId: '500', label: 'C', userId: '42' }, now);
  const code = entry.code;
  // 4 mauvais codes → bad_code avec attempts croissant
  for (let i = 1; i <= 4; i++) {
    v = pairingCore.verifyPendingCode(s, 'telegram', '500', 'ZZZZZZ', now);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'bad_code');
    assert.equal(v.attempts, i);
    assert.equal(v.attemptsLeft, 5 - i);
  }
  // 5ᵉ mauvais code → lockout
  v = pairingCore.verifyPendingCode(s, 'telegram', '500', 'ZZZZZZ', now);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'locked');
  assert.equal(s.pending['telegram:500'].locked, true);
  assert.equal(s.pending['telegram:500'].attempts, 5);
  // même le BON code est refusé après le lockout (anti bruteforce)
  v = pairingCore.verifyPendingCode(s, 'telegram', '500', code, now);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'locked');
  assert.equal(pairingCore.isApproved(s, 'telegram', '500'), false);
  // purge admin (reject) puis nouvelle demande : le bon code approuve (by "code")
  assert.equal(pairingCore.rejectPending(s, 'telegram', '500'), true);
  const r2 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '500', label: 'C2', userId: '42' }, now);
  v = pairingCore.verifyPendingCode(s, 'telegram', '500', r2.entry.code, now);
  assert.equal(v.ok, true);
  assert.equal(v.approved.by, 'code');
  assert.equal(pairingCore.isApproved(s, 'telegram', '500'), true);
  assert.equal(s.pending['telegram:500'], undefined, 'pending consommé par l\'approbation');
  // code expiré (> 1 h) → refus 'expired' + pending purgé
  const r3 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '600' }, now);
  v = pairingCore.verifyPendingCode(s, 'telegram', '600', r3.entry.code, '2026-02-01T02:30:00.000Z');
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'expired');
  assert.equal(s.pending['telegram:600'], undefined);
});

test('F1 (unit) — normalizePairingState conserve expiresAt/attempts/locked (legacy : expiresAt = firstSeenAt + 1 h) + store 0600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fixS1-store-'));
  try {
    const file = path.join(dir, 'pairing.json');
    fs.writeFileSync(file, JSON.stringify({
      migrated: true,
      config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
      pending: {
        'telegram:7': { id: 'telegram:7', platform: 'telegram', chatId: '7', label: 'L', userId: '42', firstSeenAt: '2026-02-01T00:00:00.000Z', code: 'ABC123' }, // legacy : sans expiresAt
        'telegram:8': { id: 'telegram:8', platform: 'telegram', chatId: '8', label: 'M', userId: '43', firstSeenAt: '2026-02-01T00:00:00.000Z', expiresAt: '2026-02-01T00:20:00.000Z', attempts: 2, locked: true, code: 'DEF234' },
      },
      approved: {},
    }), { mode: 0o600 });
    const st = pairingCore.createPairingStore(file);
    assert.equal(st.data.pending['telegram:7'].expiresAt, '2026-02-01T01:00:00.000Z', 'legacy : expiresAt recalé depuis firstSeenAt + TTL');
    assert.equal(st.data.pending['telegram:7'].attempts, 0);
    assert.equal(st.data.pending['telegram:7'].locked, false);
    assert.equal(st.data.pending['telegram:8'].expiresAt, '2026-02-01T00:20:00.000Z');
    assert.equal(st.data.pending['telegram:8'].attempts, 2);
    assert.equal(st.data.pending['telegram:8'].locked, true);
    // listPending expose les nouveaux champs (UI admin)
    const lp = pairingCore.listPending(st.data);
    assert.equal(lp.find((p) => p.chatId === '8').attempts, 2);
    assert.equal(lp.find((p) => p.chatId === '8').locked, true);
    assert.ok(lp.find((p) => p.chatId === '7').expiresAt);
    // persistance 0600 + roundtrip des nouveaux champs
    st.persist();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const st2 = pairingCore.createPairingStore(file);
    assert.equal(st2.data.pending['telegram:8'].locked, true);
    assert.equal(st2.data.pending['telegram:8'].attempts, 2);
    assert.equal(st2.data.pending['telegram:8'].expiresAt, '2026-02-01T00:20:00.000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S1b (unit) — migrateFromGateway : DM → approved by "migration" ; groupe/salon → pending, JAMAIS approved automatiquement', () => {
  const s = pairingCore.defaultPairingState();
  const gw = {
    telegram: { chats: { '313900': { sessionId: 'a', title: 'telegram: DM', isPrivate: true }, '-313901': { sessionId: 'b', title: 'telegram: Groupe' } } },
    discord: { chats: { '333': { sessionId: 'c' } } }, // snowflake : DM non prouvable → groupe
    slack: { chats: { 'D01': { sessionId: 'd' }, 'C01': { sessionId: 'e' } } },
    whatsapp: { chats: { '33612345678': { sessionId: 'f' } } },
  };
  const r = pairingCore.migrateFromGateway(s, gw, '2026-02-01T00:00:00.000Z');
  assert.deepEqual(r, { approved: 3, pending: 3 }); // telegram:313900 (isPrivate), slack:D01, whatsapp
  assert.equal(s.migrated, true);
  assert.equal(s.approved['telegram:313900'].by, 'migration');
  assert.equal(s.approved['slack:D01'].by, 'migration');
  assert.equal(s.approved['whatsapp:33612345678'].by, 'migration');
  for (const [key, p, id] of [['telegram:-313901', 'telegram', '-313901'], ['discord:333', 'discord', '333'], ['slack:C01', 'slack', 'C01']]) {
    assert.equal(s.approved[key], undefined, `${key} jamais approuvé automatiquement (S1b)`);
    assert.ok(s.pending[key], `${key} → pending`);
    assert.match(s.pending[key].code, pairingCore.RE_PAIRING_CODE);
    assert.equal(s.pending[key].expiresAt, '2026-02-01T01:00:00.000Z');
    assert.equal(pairingCore.isApproved(s, p, id), false);
  }
  // idempotent
  assert.deepEqual(pairingCore.migrateFromGateway(s, gw), { approved: 0, pending: 0 });
  assert.equal(Object.keys(s.approved).length, 3);
  assert.equal(Object.keys(s.pending).length, 3);
});

test('S1c (unit) — migrateFromGateway cross-check : isPrivate persisté non cru s\'il contredit l\'heuristique (telegram négatif + isPrivate:true → JAMAIS approved, pending) ; slack "d123" minuscule = DM', () => {
  const s = pairingCore.defaultPairingState();
  const gw = {
    telegram: {
      chats: {
        '-100999': { sessionId: 'a', title: 'Groupe isPrivate forged', isPrivate: true }, // contradiction → pending
        '424242': { sessionId: 'b', title: 'DM ok', isPrivate: true }, // cohérent → approved
        '555': { sessionId: 'c', title: 'DM isPrivate:false', isPrivate: false }, // contradiction → conservateur → pending
        '777': { sessionId: 'd', title: 'DM legacy' }, // pas d'isPrivate → heuristique seule → approved
      },
    },
    slack: {
      chats: {
        d123: { sessionId: 'e', title: 'Slack DM minuscule' }, // /^d/i → approved
        D456: { sessionId: 'f', title: 'Slack DM', isPrivate: true }, // cohérent → approved
        C789: { sessionId: 'g', title: 'Salon' }, // → pending
      },
    },
    discord: { chats: { '999888777666555444': { sessionId: 'h', isPrivate: true } } }, // snowflake non prouvable → heuristique false → pending
    whatsapp: { chats: { '33611223344': { sessionId: 'i' } } }, // toujours privé → approved
  };
  const r = pairingCore.migrateFromGateway(s, gw, '2026-02-01T00:00:00.000Z');
  assert.deepEqual(r, { approved: 5, pending: 4 }); // approved: tg 424242, tg 777, slack d123, slack D456, whatsapp ; pending: tg -100999, tg 555, slack C789, discord
  // S1c — le cas critique : id telegram NÉGATIF + isPrivate:true persisté → JAMAIS approved
  assert.equal(s.approved['telegram:-100999'], undefined, 'id telegram négatif + isPrivate:true → PAS approved (champ non cru, contradiction)');
  assert.ok(s.pending['telegram:-100999'], '→ pending');
  assert.equal(s.pending['telegram:-100999'].by, 'migration', 'pending migré marqué by:"migration" (exclu du plafond MAX_PENDING)');
  assert.match(s.pending['telegram:-100999'].code, pairingCore.RE_PAIRING_CODE);
  // DM cohérent → approved by "migration"
  assert.equal(s.approved['telegram:424242'].by, 'migration');
  assert.equal(s.approved['telegram:777'].by, 'migration', 'legacy sans isPrivate → heuristique seule décide');
  // isPrivate:false sur un DM (contradiction) → conservateur → pending
  assert.equal(s.approved['telegram:555'], undefined);
  assert.ok(s.pending['telegram:555']);
  // slack minuscule "d123" → DM → approved (casse harmonisée /^d/i des deux côtés)
  assert.ok(s.approved['slack:d123'], 'slack "d123" minuscule = DM → approved');
  assert.equal(pairingCore.defaultIsPrivateChat('slack', 'd123'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('slack', 'D123'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('slack', 'c123'), false);
  assert.ok(s.approved['slack:D456']);
  assert.ok(s.pending['slack:C789']);
  // discord snowflake + isPrivate:true → heuristique false (non prouvable) → pending (conservateur)
  assert.equal(s.approved['discord:999888777666555444'], undefined);
  assert.ok(s.pending['discord:999888777666555444']);
  // whatsapp toujours privé
  assert.ok(s.approved['whatsapp:33611223344']);
  // idempotent
  assert.deepEqual(pairingCore.migrateFromGateway(s, gw), { approved: 0, pending: 0 });
});

test('S1c (unit) — registerPending : les pending by:"migration" sont EXCLUS du plafond MAX_PENDING_PER_PLATFORM (3 groupes migrés + nouveau DM → ok, pas max_pending) ; normalize préserve by', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-02-01T00:00:00.000Z';
  // 3 groupes telegram migrés au boot → 3 pending by:"migration"
  const gw = { telegram: { chats: { '-1': { sessionId: 'a' }, '-2': { sessionId: 'b' }, '-3': { sessionId: 'c' } } } };
  assert.deepEqual(pairingCore.migrateFromGateway(s, gw, now), { approved: 0, pending: 3 });
  for (const id of ['-1', '-2', '-3']) assert.equal(s.pending[`telegram:${id}`].by, 'migration');
  // le plafond (3) est atteint MAIS les entrées migrées ne comptent pas → un DM légitime crée sa demande
  const r1 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '900001', label: 'DM', userId: '42' }, now);
  assert.equal(r1.reason, 'ok', '3 groupes migrés ne bloquent pas la demande d\'un DM (slots by:"migration" exclus)');
  assert.equal(r1.created, true);
  assert.notEqual(r1.entry.by, 'migration');
  const r2 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '900002' }, now);
  const r3 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '900003' }, now);
  assert.equal(r2.reason, 'ok');
  assert.equal(r3.reason, 'ok');
  // 4ᵉ demande NON migrée → max_pending (le plafond compte les seules demandes normales : 3)
  const r4 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '900004' }, now);
  assert.equal(r4.reason, 'max_pending');
  assert.equal(r4.entry, null);
  assert.equal(Object.keys(s.pending).length, 6); // 3 migration + 3 normales
  // normalizePairingState préserve by:"migration" (roundtrip disque) → l'exclusion survit au reboot
  const st = pairingCore.normalizePairingState({
    migrated: true,
    pending: { 'telegram:-9': { id: 'telegram:-9', platform: 'telegram', chatId: '-9', firstSeenAt: now, expiresAt: '2026-02-01T01:00:00.000Z', code: 'ABC123', by: 'migration' } },
    approved: {},
  });
  assert.equal(st.pending['telegram:-9'].by, 'migration');
  const r5 = pairingCore.registerPending(st, { platform: 'telegram', chatId: '900010' }, now);
  assert.equal(r5.reason, 'ok', 'après reload, l\'entrée by:"migration" est toujours exclue du compteur');
  // contrôle : sans marqueur migration, 3 pending → 4ᵉ refusée (comportement F1/S1 conservé)
  const s2 = pairingCore.defaultPairingState();
  pairingCore.registerPending(s2, { platform: 'discord', chatId: '1' }, now);
  pairingCore.registerPending(s2, { platform: 'discord', chatId: '2' }, now);
  pairingCore.registerPending(s2, { platform: 'discord', chatId: '3' }, now);
  assert.equal(pairingCore.registerPending(s2, { platform: 'discord', chatId: '4' }, now).reason, 'max_pending');
});

test('S1b (unit) — lockout TEMPORAIRE 15 min (resetAt) : verrouillé à +14 min, de nouveau testable à +16 min ; legacy locked sans resetAt → verrouillé jusqu\'à expiresAt', () => {
  const s = pairingCore.defaultPairingState();
  const t0 = '2026-02-01T00:00:00.000Z';
  const { entry } = pairingCore.registerPending(s, { platform: 'telegram', chatId: '700', label: 'L', userId: '42' }, t0);
  const code = entry.code;
  for (let i = 0; i < pairingCore.MAX_CODE_ATTEMPTS; i++) {
    pairingCore.verifyPendingCode(s, 'telegram', '700', 'ZZZZZZ', t0);
  }
  // lockout posé avec resetAt = +15 min
  assert.equal(s.pending['telegram:700'].locked, true);
  assert.equal(s.pending['telegram:700'].resetAt, '2026-02-01T00:15:00.000Z');
  let v = pairingCore.verifyPendingCode(s, 'telegram', '700', code, t0);
  assert.equal(v.reason, 'locked');
  assert.equal(v.resetAt, '2026-02-01T00:15:00.000Z');
  // à +14 min : toujours verrouillé (même le bon code refusé)
  v = pairingCore.verifyPendingCode(s, 'telegram', '700', code, '2026-02-01T00:14:00.000Z');
  assert.equal(v.reason, 'locked');
  assert.equal(pairingCore.isApproved(s, 'telegram', '700'), false);
  // à +16 min : déverrouillé (attempts remis à 0) → mauvais code compte pour 1, bon code approuve
  v = pairingCore.verifyPendingCode(s, 'telegram', '700', 'ZZZZZZ', '2026-02-01T00:16:00.000Z');
  assert.equal(v.reason, 'bad_code');
  assert.equal(v.attempts, 1);
  assert.equal(s.pending['telegram:700'].locked, false);
  assert.equal(s.pending['telegram:700'].resetAt, undefined);
  v = pairingCore.verifyPendingCode(s, 'telegram', '700', code, '2026-02-01T00:16:30.000Z');
  assert.equal(v.ok, true, 'après le lockout 15 min, le bon code approuve de nouveau');
  assert.equal(pairingCore.isApproved(s, 'telegram', '700'), true);
  // entrée legacy locked SANS resetAt → verrouillée jusqu'à expiresAt (fail-closed, pas jusqu'à la purge 1 h ? si : expiresAt = purge)
  const s2 = pairingCore.defaultPairingState();
  pairingCore.registerPending(s2, { platform: 'telegram', chatId: '701' }, t0);
  s2.pending['telegram:701'].locked = true;
  s2.pending['telegram:701'].attempts = 5; // legacy : pas de resetAt
  v = pairingCore.verifyPendingCode(s2, 'telegram', '701', 'ABC123', '2026-02-01T00:30:00.000Z');
  assert.equal(v.reason, 'locked', 'legacy sans resetAt → verrouillé jusqu\'à expiresAt (00:30 < 01:00)');
});

test('S1b (unit) — registerPending : UN SEUL pending actif par chat (slot remplacé, pas empilé) ; normalizePairingState conserve resetAt, listPending l\'expose', () => {
  const s = pairingCore.defaultPairingState();
  const now = '2026-02-01T00:00:00.000Z';
  const r1 = pairingCore.registerPending(s, { platform: 'telegram', chatId: '800', label: 'A', userId: '42' }, now);
  for (let i = 0; i < 5; i++) {
    const r = pairingCore.registerPending(s, { platform: 'telegram', chatId: '800', label: `A${i}`, userId: '42' }, now);
    assert.equal(r.created, false, 'slot existant remplacé (mise à jour), pas de nouvelle entrée');
    assert.equal(r.entry.code, r1.entry.code, 'code conservé tant que le pending est actif');
  }
  assert.equal(Object.keys(s.pending).length, 1, '1 seul pending actif pour ce chat');
  // normalize conserve resetAt + listPending l'expose (UI admin)
  const raw = {
    migrated: true,
    config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
    pending: {
      'telegram:801': {
        id: 'telegram:801', platform: 'telegram', chatId: '801', label: 'B', userId: '43',
        firstSeenAt: now, expiresAt: '2026-02-01T01:00:00.000Z', attempts: 5, locked: true,
        resetAt: '2026-02-01T00:15:00.000Z', code: 'ABC123',
      },
    },
    approved: {},
  };
  const st = pairingCore.normalizePairingState(raw);
  assert.equal(st.pending['telegram:801'].resetAt, '2026-02-01T00:15:00.000Z');
  assert.equal(st.pending['telegram:801'].locked, true);
  const lp = pairingCore.listPending(st);
  assert.equal(lp[0].resetAt, '2026-02-01T00:15:00.000Z');
  assert.equal(lp[0].locked, true);
  // entrée sans resetAt → resetAt null dans la projection
  const st2 = pairingCore.normalizePairingState({ pending: { 'telegram:802': { id: 'telegram:802', platform: 'telegram', chatId: '802', firstSeenAt: now, code: 'DEF234' } } });
  assert.equal(pairingCore.listPending(st2)[0].resetAt, null);
});

/* ================= Harnais d'intégration : vrai serveur + mocks plateformes + faux vibe ================= */

function startTgMock() {
  const queue = [];
  const sent = [];
  let updateId = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const method = u.pathname.split('/').filter(Boolean)[1] || '';
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (method === 'getUpdates') return json({ ok: true, result: queue.splice(0, queue.length) });
    if (method === 'sendMessage' || method === 'sendChatAction') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { sent.push(JSON.parse(b)); } catch { /* ignore */ }
        json({ ok: true, result: { message_id: sent.length } });
      });
      return;
    }
    json({ ok: false, error: 'not found' }, 404);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      port: srv.address().port,
      sent,
      push(chatId, text, { type = 'private', label = 'T', userId = 42 } = {}) {
        updateId += 1;
        queue.push({
          update_id: updateId,
          message: {
            message_id: updateId,
            date: 1,
            chat: { id: chatId, type, first_name: label, title: type === 'group' ? 'Groupe test' : undefined },
            from: { id: userId, first_name: label },
            text,
          },
        });
      },
      pongs: () => sent.filter((m) => /pong\(/.test(String(m.text))),
    }));
  });
}

function startDcMock(dms = []) {
  const queue = [];
  const sent = [];
  let msgId = 900000000000000000n;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean); // ex. ['channels', id, 'messages']
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    // S1b — DM du bot (type 1) exposés par /users/@me/channels
    if (req.method === 'GET' && parts[0] === 'users' && parts[1] === '@me' && parts[2] === 'channels') return json(dms);
    if (req.method === 'GET' && parts[0] === 'users' && parts[1] === '@me') return json({ id: 'bot-dc-1' });
    if (req.method === 'GET' && parts[0] === 'channels' && parts[2] === 'messages') {
      // comme l'API Discord : uniquement les messages DU salon demandé (les autres restent en file)
      const all = queue.splice(0, queue.length);
      const mine = [];
      for (const m of all) (String(m.channel_id) === parts[1] ? mine : queue).push(m);
      return json(mine);
    }
    if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'messages') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try { sent.push({ ...JSON.parse(b), channel_id: parts[1] }); } catch { /* ignore */ }
        json({ id: String(++msgId), channel_id: parts[1] });
      });
      return;
    }
    if (req.method === 'POST' && parts[0] === 'channels' && parts[2] === 'typing') {
      res.writeHead(204); res.end(); return;
    }
    json({ ok: false }, 404);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      port: srv.address().port,
      sent,
      push(channelId, content, userId) {
        msgId += 1n;
        queue.push({ id: String(msgId), channel_id: String(channelId), content, author: { id: String(userId), bot: false } });
      },
    }));
  });
}

function writeFakeVibe(base, slowMs = 0) {
  const p = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      '(async () => {\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      (slowMs > 0 ? `await new Promise((r) => setTimeout(r, ${slowMs}));\n` : '') +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n' +
      '})();\n',
    { mode: 0o755 }
  );
  return p;
}

/* Helpers webhook WhatsApp (route publique : pas d'auth ni X-Requested-With) */
function waPayload(from) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WID1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: String(from), profile: { name: 'Wa User' } }],
              messages: [{ from: String(from), id: 'wamid.s1b', type: 'text', text: { body: 'salut whatsapp s1b' } }],
            },
          },
        ],
      },
    ],
  };
}
async function postWa(port, secret, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/api/gateway/whatsapp/webhook/${secret}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}
// HMAC façon Meta : le core ne conserve pas le body brut (F5) → signature sur JSON.stringify(body)
function waSig(appSecret, body) {
  return 'sha256=' + crypto.createHmac('sha256', appSecret).update(JSON.stringify(body)).digest('hex');
}

async function bootServerOnce(base, env, port) {
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, VIBECODEWEB_PORT: String(port), VIBECODEWEB_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const logFile = path.join(base, `server-${port}-${Date.now()}.log`);
  const w = fs.createWriteStream(logFile);
  srv.stdout.on('data', (d) => w.write(d));
  srv.stderr.on('data', (d) => w.write(d));
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur mort au démarrage (exit ' + srv.exitCode + ') — voir ' + logFile);
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port, logFile }; // ownership : c'est NOTRE serveur
      }
    } catch { /* pas prêt */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('boot timeout port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, env) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // contrat §49.1 : port aléatoire 17000–17499
    try {
      return await bootServerOnce(base, env, port);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body, { auth = true, xw = true } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = `Bearer ${TOKEN}`;
    if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

async function waitFor(cond, timeoutMs = 20000, step = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await cond()) return true; } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Boot un serveur réel (process fils) + mock Telegram (+ mock Discord si opts.discord) + faux vibe.
 * opts.seedPairing écrit data/pairing.json AVANT le boot ; opts.seedGateway écrit data/gateway.json
 * AVANT le boot (teste la migration S1b/S1c) ; opts.slowVibe ralentit le faux vibe (~2,5 s, ou
 * opts.slowVibeMs) pour laisser un run actif le temps d'enfiler un 2ᵉ message / révoquer mid-run
 * (TOCTOU) ; opts.whatsapp configure la
 * plateforme WhatsApp (webhook) avec une base bidon (le mock Telegram). Retourne un handle ;
 * le cleanup est enregistré sur t.after.
 */
async function setupGw(t, extraEnv = {}, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-fixS1-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fakeVibe = writeFakeVibe(base, opts.slowVibe ? (opts.slowVibeMs || 2500) : 0);
  const tg = await startTgMock();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    VIBECODEWEB_TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
    VIBECODEWEB_GATEWAY_POLL_SEC: '1',
    ...extraEnv,
  };
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  if (opts.seedGateway) {
    fs.writeFileSync(path.join(base, 'data', 'gateway.json'), JSON.stringify(opts.seedGateway), { mode: 0o600 });
  }
  if (opts.seedPairing) {
    fs.writeFileSync(path.join(base, 'data', 'pairing.json'), JSON.stringify(opts.seedPairing), { mode: 0o600 });
  }
  if (opts.whatsapp) {
    env.WHATSAPP_ACCESS_TOKEN = 'wa-token-s1b';
    env.WHATSAPP_PHONE_NUMBER_ID = 'wa-phone-1';
    env.WHATSAPP_VERIFY_TOKEN = 'wa-verify-s1b';
    env.WHATSAPP_WEBHOOK_SECRET = WA_PATH_SECRET;
    env.VIBECODEWEB_WHATSAPP_API_BASE = `http://127.0.0.1:${tg.port}`; // base bidon (jamais atteinte avant le 403)
  }
  let dc = null;
  if (opts.discord) {
    dc = await startDcMock(opts.discord.dms || []);
    env.DISCORD_BOT_TOKEN = 'dc-token-fix-s1';
    env.VIBECODEWEB_DISCORD_API_BASE = `http://127.0.0.1:${dc.port}`;
    env.VIBECODEWEB_DISCORD_CHANNELS = opts.discord.channel; // CSV d'ids (salon type 0 et/ou DM type 1)
  }
  const { srv, port, logFile } = await bootServerRetry(base, env);
  const handle = {
    base, tg, dc, srv, port, logFile,
    api: apiFn(port),
    pushTg: (chatId, text, o) => tg.push(chatId, text, o),
    pushDc: (channelId, content, userId) => dc.push(channelId, content, userId),
  };
  t.after(async () => {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 200));
    try { tg.srv.close(); } catch { /* ignore */ }
    if (dc) { try { dc.srv.close(); } catch { /* ignore */ } }
    if (!process.env.VCW_KEEP_TMP) {
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      console.log('TMP conservé:', base);
    }
  });
  return handle;
}

/* ================= Intégration — serveur A : config par défaut, AUCUNE allowlist utilisateurs ================= */

test('F1 intégration A — config par défaut (pairingRequired, dmOnly:true) : groupes/salons verrouillés, codes', async (t) => {
  const h = await setupGw(t, {}, { discord: { channel: DC_CHANNEL } });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });
  await h.api('POST', '/api/gateway/discord/toggle', { enabled: true });

  await t.test('groupe Telegram non approuvé → AUCUN run, refus SILENCIEUX (dmOnly:true), pending visible de l\'admin', async () => {
    h.pushTg(-100777, 'salut le groupe', { type: 'group', label: 'Groupe S1', userId: 42 });
    const got = await waitFor(async () => (await h.api('GET', '/api/pairing')).json.pending.some((p) => p.platform === 'telegram' && p.chatId === '-100777'));
    assert.ok(got, 'demande pending enregistrée (visible dans l\'UI admin)');
    await sleep(2500); // laisser passer 2 polls
    const g = await h.api('GET', '/api/pairing');
    const pend = g.json.pending.find((p) => p.chatId === '-100777');
    assert.ok(pend.expiresAt, 'péremption du code (expiresAt) persistée');
    assert.equal(pend.locked, false);
    assert.equal(pend.attempts, 0);
    // SILENCE : aucun acquittement envoyé au groupe (dmOnly:true)
    assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '-100777'), 'dmOnly:true → aucune réponse au groupe non approuvé');
    // AUCUN run
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-100777'), 'aucun run pour le groupe non approuvé');
    const chats = await h.api('GET', '/api/gateway/telegram/chats');
    assert.ok(!chats.json.chats.some((c) => c.chatId === '-100777'), 'pas de mapping de room');
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'), 'aucune session créée');
    // la route /test est bloquée aussi
    const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '-100777', text: 'test route groupe', isPrivate: false, userId: '42' });
    assert.equal(r.status, 202);
    assert.equal(r.json.enqueued, false, 'rien n\'est enfilé pour un groupe non approuvé');
  });

  await t.test('DM non approuvé → pending + acquittement (comportement conservé)', async () => {
    const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '424243', text: 'salut dm' });
    assert.equal(r.json.enqueued, false);
    const g = await h.api('GET', '/api/pairing');
    assert.ok(g.json.pending.some((p) => p.chatId === '424243'));
    assert.ok(h.tg.sent.some((m) => String(m.chat_id) === '424243' && /en attente d'approbation/.test(String(m.text))), 'acquittement envoyé en DM');
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '424243'));
    await h.api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '424243' }); // cleanup
  });

  await t.test('groupe approuvé → bienvenue + run (aucune allowlist définie = comportement pairing seul)', async () => {
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '-100777' });
    assert.equal(ap.status, 200);
    assert.equal(ap.json.approved.by, 'admin');
    assert.ok(h.tg.sent.some((m) => String(m.chat_id) === '-100777' && /approuv/i.test(String(m.text))), 'bienvenue envoyée au groupe approuvé');
    h.pushTg(-100777, 'run dans le groupe', { type: 'group', label: 'Groupe S1', userId: 42 });
    const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '-100777' && /run dans le groupe/.test(String(m.text))));
    assert.ok(ran, 'groupe approuvé → run (aucune allowlist utilisateurs définie)');
    const chats = await h.api('GET', '/api/gateway/telegram/chats');
    assert.ok(chats.json.chats.some((c) => c.chatId === '-100777'), 'mapping créé après approbation');
  });

  await t.test('code de pairing correct → chat approuvé (by code) + run ; mauvais code → attempts sans approbation', async () => {
    await h.api('POST', '/api/gateway/telegram/test', { chatId: '777001', text: 'demande de pairing' });
    let g = await h.api('GET', '/api/pairing');
    const p = g.json.pending.find((x) => x.chatId === '777001');
    assert.ok(p, 'pending créé');
    const code = p.code;
    // mauvais code → bad_code (attempts=1), pas d'approbation, pas de run
    const t1 = await h.api('POST', '/api/gateway/telegram/test', { chatId: '777001', text: 'AAAAAA' });
    assert.equal(t1.json.enqueued, false);
    g = await h.api('GET', '/api/pairing');
    assert.equal(g.json.pending.find((x) => x.chatId === '777001').attempts, 1);
    assert.ok(!g.json.approved.some((a) => a.chatId === '777001'));
    // bon code → approuvé by "code" + bienvenue
    const t2 = await h.api('POST', '/api/gateway/telegram/test', { chatId: '777001', text: code });
    assert.equal(t2.json.enqueued, false, 'le message-code lui-même ne lance pas de run');
    g = await h.api('GET', '/api/pairing');
    const ap = g.json.approved.find((a) => a.chatId === '777001');
    assert.ok(ap, 'chat approuvé par le code');
    assert.equal(ap.by, 'code');
    assert.ok(!g.json.pending.some((x) => x.chatId === '777001'), 'pending consommé');
    assert.ok(h.tg.sent.some((m) => String(m.chat_id) === '777001' && /approuv/i.test(String(m.text))), 'bienvenue envoyée');
    // message suivant → run
    h.pushTg(777001, 'après le code', { type: 'private', label: 'Code', userId: 42 });
    const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '777001' && /après le code/.test(String(m.text))));
    assert.ok(ran, 'run après approbation par code');
    // le code n'est JAMAIS audité ni loggué
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('gateway.pairing.verify'));
    assert.ok(!audit.includes(code), 'le code de pairing ne doit jamais être audité');
    const slog = fs.readFileSync(h.logFile, 'utf8');
    assert.ok(!slog.includes(code), 'le code ne doit jamais apparaître dans les logs serveur');
    assert.ok(!slog.includes(TG_TOKEN), 'le token Telegram ne doit jamais être loggué');
  });

  await t.test('5 mauvais codes → lockout anti bruteforce ; même le bon code est alors refusé', async () => {
    await h.api('POST', '/api/gateway/telegram/test', { chatId: '888002', text: 'demande lockout' });
    let g = await h.api('GET', '/api/pairing');
    const code888 = g.json.pending.find((x) => x.chatId === '888002').code;
    for (let i = 0; i < pairingCore.MAX_CODE_ATTEMPTS; i++) {
      const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '888002', text: 'ZZZZZZ' });
      assert.equal(r.json.enqueued, false);
    }
    g = await h.api('GET', '/api/pairing');
    const pend = g.json.pending.find((x) => x.chatId === '888002');
    assert.ok(pend, 'pending toujours là (verrouillé, pas supprimé)');
    assert.equal(pend.attempts, 5);
    assert.equal(pend.locked, true);
    // le bon code est refusé après le lockout
    await h.api('POST', '/api/gateway/telegram/test', { chatId: '888002', text: code888 });
    g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.approved.some((a) => a.chatId === '888002'), 'lockout : même le bon code est refusé');
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '888002'), 'aucun run');
    // audit : raisons seulement, jamais les codes
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('locked'));
    assert.ok(!audit.includes(code888) && !audit.includes('ZZZZZZ'), 'aucun code (bon ou mauvais) audité');
    // purge admin
    assert.equal((await h.api('POST', '/api/pairing/reject', { platform: 'telegram', chatId: '888002' })).status, 200);
    g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.pending.some((x) => x.chatId === '888002'));
  });

  await t.test('salon Discord de serveur (type 0, isPrivate=false) non approuvé → AUCUN run', async () => {
    h.pushDc(DC_CHANNEL, 'salut discord salon', '111');
    const got = await waitFor(async () => (await h.api('GET', '/api/pairing')).json.pending.some((p) => p.platform === 'discord' && p.chatId === DC_CHANNEL));
    assert.ok(got, 'pending discord enregistré (salon de serveur verrouillé — F1/S1)');
    await sleep(2500);
    assert.equal(h.dc.sent.length, 0, 'aucune réponse envoyée au salon non approuvé (silence dmOnly:true)');
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'discord'), 'aucune session discord créée');
    const chats = await h.api('GET', '/api/gateway/discord/chats');
    assert.equal(chats.json.chats.length, 0, 'pas de mapping de salon');
    // route /test aussi bloquée
    const r = await h.api('POST', '/api/gateway/discord/test', { chatId: DC_CHANNEL, text: 'test salon discord', isPrivate: false, userId: '111' });
    assert.equal(r.status, 202);
    assert.equal(r.json.enqueued, false, 'rien n\'est enfilé pour un salon non approuvé');
    // approbation explicite → le salon peut alors servir
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'discord', chatId: DC_CHANNEL });
    assert.equal(ap.status, 200);
    assert.ok(h.dc.sent.some((m) => /approuv/i.test(String(m.content))), 'bienvenue envoyée au salon approuvé');
  });
});

/* ================= Intégration — code expiré (> 1 h) ================= */

test('F1 intégration — code de pairing expiré (> 1 h) → refus, demande purgée', async (t) => {
  const seed = {
    migrated: true,
    config: { allowAllUsers: false, pairingRequired: true, dmOnly: true },
    pending: {
      'telegram:555555': {
        id: 'telegram:555555', platform: 'telegram', chatId: '555555', label: 'Expiré', userId: '42',
        firstSeenAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T01:00:00.000Z',
        attempts: 0, locked: false, code: 'ABC123',
      },
    },
    approved: {},
  };
  const h = await setupGw(t, {}, { seedPairing: seed });
  // le code soumis après expiration est REFUSÉ (pas d'approbation, pas de run, pending purgé)
  const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '555555', text: 'ABC123' });
  assert.equal(r.json.enqueued, false);
  let g = await h.api('GET', '/api/pairing');
  assert.ok(!g.json.approved.some((a) => a.chatId === '555555'), 'code expiré → pas d\'approbation');
  assert.ok(!g.json.pending.some((p) => p.chatId === '555555'), 'demande expirée purgée');
  assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '555555'), 'aucun run');
  // un message normal recrée une demande fraîche avec un NOUVEAU code (TTL 1 h)
  await h.api('POST', '/api/gateway/telegram/test', { chatId: '555555', text: 'nouvelle demande' });
  g = await h.api('GET', '/api/pairing');
  const p = g.json.pending.find((x) => x.chatId === '555555');
  assert.ok(p, 'nouvelle demande enregistrée');
  assert.notEqual(p.code, 'ABC123');
  assert.ok(p.expiresAt > p.firstSeenAt, 'nouvelle péremption 1 h');
});

/* ================= Intégration — serveur B : allowlist par utilisateur ================= */

test('F1 intégration B — allowlist utilisateurs (VIBECODEWEB_GATEWAY_ALLOWED_USERS=1001 + VIBECODEWEB_TELEGRAM_ALLOWED_USERS=42)', async (t) => {
  const h = await setupGw(t, {
    VIBECODEWEB_GATEWAY_ALLOWED_USERS: '1001',
    VIBECODEWEB_TELEGRAM_ALLOWED_USERS: '42',
  });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });

  await t.test('chat non approuvé + userId hors allowlist → aucun pending, aucun run (gate user avant pairing)', async () => {
    h.pushTg(-200556, 'groupe inconnu user 777', { type: 'group', label: 'G', userId: 777 });
    await sleep(2500);
    const g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.pending.some((p) => p.chatId === '-200556'), 'aucune demande enregistrée pour un utilisateur non autorisé');
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-200556'));
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'));
  });

  await t.test('groupe approuvé + userId hors allowlist → AUCUN run (silence groupe) ; user 42 et 1001 → run', async () => {
    // approbation explicite du groupe (l'admin connaît le chatId)
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '-200555' });
    assert.equal(ap.status, 200);
    // user 777 : ni dans l'allowlist globale (1001) ni telegram (42) → refusé, AUCUN run
    h.pushTg(-200555, 'groupe user 777', { type: 'group', label: 'Groupe B', userId: 777 });
    await sleep(2500);
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-200555' && /user 777/.test(String(m.text))), 'user hors allowlist → aucun run dans le groupe approuvé');
    assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '-200555' && /non autorisé/.test(String(m.text))), 'groupe + dmOnly:true → refus silencieux');
    const sessions = await h.api('GET', '/api/sessions');
    assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'telegram'), 'aucune session créée par l\'utilisateur non autorisé');
    // user 42 (allowlist telegram) → run
    h.pushTg(-200555, 'groupe user 42', { type: 'group', label: 'Groupe B', userId: 42 });
    const ran42 = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '-200555' && /user 42/.test(String(m.text))));
    assert.ok(ran42, 'groupe approuvé + user 42 dans VIBECODEWEB_TELEGRAM_ALLOWED_USERS → run');
    // user 1001 (allowlist globale seule) → run aussi
    h.pushTg(-200555, 'groupe user 1001', { type: 'group', label: 'Groupe B', userId: 1001 });
    const ran1001 = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '-200555' && /user 1001/.test(String(m.text))));
    assert.ok(ran1001, 'groupe approuvé + user 1001 dans VIBECODEWEB_GATEWAY_ALLOWED_USERS → run');
  });

  await t.test('DM approuvé + userId hors allowlist → AUCUN run + message de refus ; user allowlisté → run', async () => {
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '424999' });
    assert.equal(ap.status, 200);
    // user 777 en DM approuvé → refus avec message (DM = pas silencieux)
    h.pushTg(424999, 'dm user 777', { type: 'private', label: 'DM B', userId: 777 });
    const denied = await waitFor(() => h.tg.sent.some((m) => String(m.chat_id) === '424999' && /non autorisé/.test(String(m.text))));
    assert.ok(denied, 'message de refus envoyé en DM (allowlist non satisfaite)');
    await sleep(1500);
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '424999' && /user 777/.test(String(m.text))), 'DM approuvé mais user hors allowlist → aucun run');
    // user 42 → run
    h.pushTg(424999, 'dm user 42', { type: 'private', label: 'DM B', userId: 42 });
    const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '424999' && /user 42/.test(String(m.text))));
    assert.ok(ran, 'DM approuvé + user dans l\'allowlist → run');
    // audit : refus tracé (sans contenu)
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('user-not-allowed'), 'refus allowlist audité');
    assert.ok(!audit.includes('dm user 777'), 'jamais de contenu de message dans l\'audit');
  });
});

/* ================= S1b — migration au boot DM-ONLY (intégration) ================= */

test('S1b intégration — migration au boot : DM de gateway.json → approved by "migration" ; groupe → pending (jamais approved) + warning au boot ; aucun run dans le groupe', async (t) => {
  const seedGateway = {
    telegram: {
      enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null,
      chats: {
        '313900': { sessionId: 'sess-dm-mig', title: 'telegram: DM mig', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true },
        '-313901': { sessionId: 'sess-grp-mig', title: 'telegram: Groupe mig', createdAt: '2026-01-01T00:00:00.000Z' }, // pas d'isPrivate → heuristique : id négatif = groupe
      },
    },
  };
  const h = await setupGw(t, {}, { seedGateway });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });

  const g = await h.api('GET', '/api/pairing');
  const aDm = g.json.approved.find((x) => x.platform === 'telegram' && x.chatId === '313900');
  assert.ok(aDm && aDm.by === 'migration', 'DM historique → approved by "migration"');
  assert.ok(!g.json.approved.some((x) => x.chatId === '-313901'), 'S1b : un groupe n\'est JAMAIS approuvé automatiquement par la migration');
  const pGrp = g.json.pending.find((x) => x.platform === 'telegram' && x.chatId === '-313901');
  assert.ok(pGrp, 'groupe historique → pending (ré-approbation explicite requise)');
  assert.match(pGrp.code, pairingCore.RE_PAIRING_CODE);
  assert.equal(pGrp.locked, false);
  const slog = fs.readFileSync(h.logFile, 'utf8');
  assert.ok(/NON approuvé/i.test(slog) && /ré-approuvez/i.test(slog), 'warning au boot invitant à ré-approuver le groupe migré');

  // DM migré → run direct
  h.pushTg(313900, 'msg dm migré', { type: 'private', label: 'DM mig', userId: 42 });
  const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '313900' && /msg dm migré/.test(String(m.text))));
  assert.ok(ran, 'DM migré (approved) → run direct');
  // groupe migré non approuvé → AUCUN run (silence dmOnly:true)
  h.pushTg(-313901, 'msg groupe migré', { type: 'group', label: 'Groupe mig', userId: 42 });
  await sleep(2500); // laisser passer 2 polls
  assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-313901'), 'groupe migré non approuvé → aucun run');
  assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '-313901'), 'groupe + dmOnly:true → silence (pas d\'acquittement)');
});

/* ================= S1b/S1c — TOCTOU : re-check du gate au drain, avant sendReply (run actif) + purge sur revoke ================= */

test('S1b/S1c intégration — TOCTOU : run actif + gate renforcé/révocation mid-run → AUCUNE réponse envoyée au chat (re-check AVANT sendReply), file purgée, after-gate-recheck audité', async (t) => {
  const h = await setupGw(t, {}, {
    slowVibe: true, // run lent (~2,5 s) : on enfile un 2ᵉ message puis on renforce le gate / on révoque PENDANT le run
    seedPairing: { migrated: true, config: { allowAllUsers: true, pairingRequired: true, dmOnly: true }, pending: {}, approved: {} },
  });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });

  await t.test('gate renforcé (allowAllUsers false) PENDANT le run → la réponse du run en cours N\'EST PAS envoyée (re-check avant sendReply) ; msg2 en file purgé', async () => {
    // allowAllUsers:true → pas de gate : msg1 lance un run (lent ~2,5 s), msg2 reste en file
    h.pushTg(3131301, 'msg1 toctou', { type: 'private', label: 'TOCTOU', userId: 42 });
    h.pushTg(3131301, 'msg2 toctou', { type: 'private', label: 'TOCTOU', userId: 42 });
    await sleep(1200); // les 2 messages sont pollés : msg1 en run actif, msg2 en file (run qui finit à ~2,5–3,5 s)
    const cfg = await h.api('PATCH', '/api/pairing/config', { allowAllUsers: false });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.config.allowAllUsers, false, 'le gate s\'applique désormais à tous les chats (bascule mid-run)');
    await sleep(4500); // le run de msg1 se termine APRÈS le basculement
    // S1c — re-check du gate AVANT sendReply : la réponse du run en cours est jetée (pas de pong)
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '3131301'), 'S1c : aucune réponse au chat dont le gate a basculé mid-run (ni msg1 ni msg2)');
    assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '3131301' && m.text != null), 'aucun message TEXTE envoyé à 3131301 après le basculement (le « écrit… » parti avant le basculement est OK)');
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('after-gate-recheck'), 'drop audité « after-gate-recheck » (jamais de contenu)');
    assert.ok(!audit.includes('msg1 toctou') && !audit.includes('msg2 toctou'), 'jamais de contenu de message dans l\'audit');
  });

  await t.test('run actif + révocation mid-run → AUCUNE réponse envoyée au chat révoqué ; la file est purgée', async () => {
    const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '3131302' });
    assert.equal(ap.status, 200);
    h.pushTg(3131302, 'msg1 revoke', { type: 'private', label: 'REVOKE', userId: 42 });
    h.pushTg(3131302, 'msg2 revoke', { type: 'private', label: 'REVOKE', userId: 42 });
    await sleep(1200); // msg1 en run actif (lent), msg2 en file
    const del = await h.api('DELETE', '/api/pairing/approved/telegram/3131302');
    assert.equal(del.status, 200, 'révocation du chat approuvé PENDANT le run');
    await sleep(4500); // le run se termine après la révocation
    // S1c — re-check isApproved(chat) avant sendReply → refus → aucune réponse du run en cours
    assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '3131302'), 'S1c : run actif + révocation mid-run → aucune réponse envoyée au chat révoqué');
    assert.ok(!h.tg.pongs().some((m) => /msg2 revoke/.test(String(m.text))), 'revoke purge la file : msg2 enfilé avant la révocation → aucun run');
    const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
    assert.ok(audit.includes('after-gate-recheck'), 'drop audité « after-gate-recheck » (réponse du run en cours non envoyée)');
    // après révocation, plus rien n'est enfilé pour ce chat
    const t2 = await h.api('POST', '/api/gateway/telegram/test', { chatId: '3131302', text: 'après révocation' });
    assert.equal(t2.status, 202);
    assert.equal(t2.json.enqueued, false, 'chat révoqué → plus rien n\'est enfilé (gate)');
    const g = await h.api('GET', '/api/pairing');
    assert.ok(!g.json.approved.some((a) => a.chatId === '3131302'), 'chat révoqué retiré des approved');
  });
});

/* ================= S1c — migration cross-check (intégration) + slots by:"migration" ================= */

test('S1c intégration — migration : groupe telegram négatif + isPrivate:true persisté → PENDING (jamais approved) ; slack "d123" minuscule → approved ; 3 groupes migrés + nouveau DM → demande acceptée (pas max_pending)', async (t) => {
  const seedGateway = {
    telegram: {
      enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null,
      chats: {
        '-424242': { sessionId: 's1', title: 'Groupe isPrivate forged', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true }, // contradiction → pending
        '-424243': { sessionId: 's2', title: 'Groupe 2', createdAt: '2026-01-01T00:00:00.000Z' }, // heuristique (id négatif) → pending
        '-424244': { sessionId: 's3', title: 'Groupe 3', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true }, // contradiction → pending
        '424245': { sessionId: 's4', title: 'DM mig', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true }, // cohérent → approved
      },
    },
    slack: {
      enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null,
      chats: { d123: { sessionId: 's5', title: 'Slack DM minuscule', createdAt: '2026-01-01T00:00:00.000Z' } }, // /^d/i → approved
    },
  };
  const h = await setupGw(t, {}, { seedGateway });
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true });

  const g = await h.api('GET', '/api/pairing');
  // DM cohérent → approved by "migration" ; slack "d123" minuscule → approved (casse harmonisée)
  const aDm = g.json.approved.find((x) => x.platform === 'telegram' && x.chatId === '424245');
  assert.ok(aDm && aDm.by === 'migration', 'DM isPrivate:true + heuristique privée → approved by "migration"');
  assert.ok(g.json.approved.some((x) => x.platform === 'slack' && x.chatId === 'd123' && x.by === 'migration'), 'S1c : slack "d123" minuscule = DM → approved');
  // les 3 groupes (dont 2 avec isPrivate:true « forged ») → JAMAIS approved → pending
  for (const id of ['-424242', '-424243', '-424244']) {
    assert.ok(!g.json.approved.some((x) => x.platform === 'telegram' && x.chatId === id), `S1c : ${id} (id négatif${id !== '-424243' ? ' + isPrivate:true persisté' : ''}) JAMAIS approved automatiquement`);
    const p = g.json.pending.find((x) => x.platform === 'telegram' && x.chatId === id);
    assert.ok(p, `${id} → pending (ré-approbation explicite requise)`);
    assert.match(p.code, pairingCore.RE_PAIRING_CODE);
  }
  // les pending migrés sont marqués by:"migration" dans pairing.json (exclus du plafond MAX_PENDING)
  const raw = JSON.parse(fs.readFileSync(path.join(h.base, 'data', 'pairing.json'), 'utf8'));
  for (const id of ['-424242', '-424243', '-424244']) assert.equal(raw.pending[`telegram:${id}`].by, 'migration');
  // warning au boot invitant à ré-approuver
  const slog = fs.readFileSync(h.logFile, 'utf8');
  assert.ok(/NON approuvé/i.test(slog) && /ré-approuvez/i.test(slog), 'warning au boot pour les groupes migrés non approuvés');

  // S1c — slots : 3 groupes migrés (by:"migration") = plafond telegram atteint MAIS hors compteur →
  // un nouveau DM crée sa demande (pas max_pending)
  const r = await h.api('POST', '/api/gateway/telegram/test', { chatId: '900777', text: 'demande dm s1c' });
  assert.equal(r.status, 202);
  assert.equal(r.json.enqueued, false, 'chat non approuvé → rien n\'enfilé (gate)');
  const g2 = await h.api('GET', '/api/pairing');
  const pDm = g2.json.pending.find((x) => x.platform === 'telegram' && x.chatId === '900777');
  assert.ok(pDm, 'S1c : 3 groupes migrés + nouveau DM → la demande du DM EST enregistrée (pas max_pending)');
  const raw2 = JSON.parse(fs.readFileSync(path.join(h.base, 'data', 'pairing.json'), 'utf8'));
  assert.notEqual(raw2.pending['telegram:900777'].by, 'migration', 'la nouvelle demande n\'est pas marquée migration');

  // le DM migré (approved) fonctionne → run direct
  h.pushTg(424245, 'msg dm migré s1c', { type: 'private', label: 'DM mig', userId: 42 });
  const ran = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '424245' && /msg dm migré s1c/.test(String(m.text))));
  assert.ok(ran, 'DM migré (approved) → run direct');
  // le groupe « forged » (isPrivate:true persisté, id négatif) → aucun run, silence (dmOnly:true)
  h.pushTg(-424242, 'msg groupe forged', { type: 'group', label: 'Groupe forged', userId: 42 });
  await sleep(2500); // laisser passer 2 polls
  assert.ok(!h.tg.pongs().some((m) => String(m.chat_id) === '-424242'), 'S1c : groupe id négatif + isPrivate:true → aucun run (jamais approved par la migration)');
  assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '-424242'), 'groupe + dmOnly:true → silence (pas d\'acquittement)');
});

/* ================= S1b — WhatsApp : HMAC obligatoire si allowlist (fail-closed) ================= */

test('S1b intégration — WhatsApp : allowlist définie SANS VIBECODEWEB_WHATSAPP_APP_SECRET → POST webhook 403 fail-closed (missing_app_secret)', async (t) => {
  const h = await setupGw(t, { VIBECODEWEB_WHATSAPP_ALLOWED_USERS: '336001122' }, { whatsapp: true });
  await h.api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });

  // handshake GET (vérification Meta, sans corps) toujours OK avec le bon secret de path
  const hs = await fetch(`http://127.0.0.1:${h.port}/api/gateway/whatsapp/webhook/${WA_PATH_SECRET}?hub.mode=subscribe&hub.verify_token=wa-verify-s1b&hub.challenge=abc`);
  assert.equal(hs.status, 200);

  const payload = waPayload('336009999');
  // POST avec le BON secret de path mais sans app secret configuré → 403 fail-closed
  const r = await postWa(h.port, WA_PATH_SECRET, payload);
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'forbidden');
  // même avec un header signature quelconque → toujours 403 (le check « secret requis » passe avant)
  const r2 = await postWa(h.port, WA_PATH_SECRET, payload, { 'X-Hub-Signature-256': waSig('bidon', payload) });
  assert.equal(r2.status, 403);
  const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('missing_app_secret'), 'refus fail-closed audité');
  // aucun message traité : pas de pending, pas de run
  const g = await h.api('GET', '/api/pairing');
  assert.equal(g.json.pending.length, 0);
  const sessions = await h.api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'whatsapp'));
});

test('S1b intégration — WhatsApp : allowlist + app secret → signature absente/invalide 403 (bad_signature), valide 200 ; secret jamais loggué', async (t) => {
  const h = await setupGw(t, {
    VIBECODEWEB_WHATSAPP_ALLOWED_USERS: '336001122',
    VIBECODEWEB_WHATSAPP_APP_SECRET: 'app-secret-s1b',
  }, { whatsapp: true });
  await h.api('POST', '/api/gateway/whatsapp/toggle', { enabled: true });

  const payload = waPayload('336009999'); // user hors allowlist
  // sans header X-Hub-Signature-256 → 403
  assert.equal((await postWa(h.port, WA_PATH_SECRET, payload)).status, 403);
  // signature invalide (64 hex mais mauvais HMAC) → 403
  assert.equal((await postWa(h.port, WA_PATH_SECRET, payload, { 'X-Hub-Signature-256': 'sha256=' + 'ab'.repeat(32) })).status, 403);
  // signature valide (HMAC-SHA256 du body re-sérialisé, clé = app secret) → 200, message traité
  const ok = await postWa(h.port, WA_PATH_SECRET, payload, { 'X-Hub-Signature-256': waSig('app-secret-s1b', payload) });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.processed, 1);
  // user 336009999 hors allowlist → refus allowlist, AUCUN run
  const sessions = await h.api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'whatsapp'), 'user hors allowlist → aucun run');
  const audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('bad_signature'), 'signature invalide auditée');
  assert.ok(audit.includes('user-not-allowed'), 'refus allowlist audité');
  assert.ok(!audit.includes('app-secret-s1b'), 'l\'app secret n\'est jamais audité');
  const slog = fs.readFileSync(h.logFile, 'utf8');
  assert.ok(!slog.includes('app-secret-s1b'), 'l\'app secret n\'est jamais loggué');
});

/* ================= S1b — Discord : isPrivate correct (DM type 1) ================= */

test('S1b intégration — Discord : DM (type 1 via /users/@me/channels) → isPrivate=true → acquittement en DM ; salon (type 0) → silence (dmOnly:true)', async (t) => {
  const h = await setupGw(t, {}, { discord: { channel: `${DC_DM},${DC_CHANNEL}`, dms: [{ id: DC_DM, type: 1 }] } });
  await h.api('POST', '/api/gateway/discord/toggle', { enabled: true });

  h.pushDc(DC_DM, 'salut en DM discord', '222');
  h.pushDc(DC_CHANNEL, 'salut salon discord', '111');
  const got = await waitFor(async () => {
    const g = await h.api('GET', '/api/pairing');
    return g.json.pending.some((p) => p.platform === 'discord' && p.chatId === DC_DM) &&
      g.json.pending.some((p) => p.platform === 'discord' && p.chatId === DC_CHANNEL);
  });
  assert.ok(got, 'pending enregistrés pour le DM et pour le salon');
  await sleep(2500); // laisser passer 2 polls
  // DM (isPrivate=true) → acquittement « en attente d'approbation » envoyé
  assert.ok(
    h.dc.sent.some((m) => String(m.channel_id) === DC_DM && /en attente d'approbation/.test(String(m.content))),
    'DM non approuvé → acquittement (isPrivate=true, pas de silence)'
  );
  // salon (isPrivate=false) + dmOnly:true → AUCUNE réponse (refus silencieux)
  assert.ok(!h.dc.sent.some((m) => String(m.channel_id) === DC_CHANNEL), 'salon non approuvé → silence (dmOnly:true)');
  // aucun run dans les deux cas
  assert.ok(!h.dc.sent.some((m) => /pong\(/.test(String(m.content))), 'aucun run pour les chats non approuvés');
  const sessions = await h.api('GET', '/api/sessions');
  assert.ok(!sessions.json.sessions.some((s) => s.gateway === 'discord'), 'aucune session discord créée');
});

/* ================= S1d — whatsapp « …@g.us » + chatId hors RE_ID à la migration (unit) ================= */

test('S1d (unit) — defaultIsPrivateChat whatsapp : « …@g.us » = groupe (jamais privé) ; migrateFromGateway IGNORE les chatId hors RE_ID (« abc!! », « …@g.us »)', () => {
  // heuristique whatsapp : wa_id individuel = DM privé ; tout id contenant « @ » = groupe
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', '33612345678'), true);
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', '120363024@g.us'), false, 'S1d : « …@g.us » = groupe WhatsApp → JAMAIS privé');
  assert.equal(pairingCore.defaultIsPrivateChat('whatsapp', 'abc@g.us'), false);
  // migration : chatId exotiques ignorés (ni approved ni pending), le reste inchangé
  const s = pairingCore.defaultPairingState();
  const gw = {
    telegram: { chats: {
      'abc!!': { sessionId: 'x1', title: 'Exotique', isPrivate: true }, // hors RE_ID, même avec isPrivate:true forgé
      '555': { sessionId: 'x2', isPrivate: true }, // DM cohérent → approved
      '-100': { sessionId: 'x3' }, // groupe → pending
    } },
    whatsapp: { chats: {
      '120363024@g.us': { sessionId: 'x4', isPrivate: true }, // hors RE_ID + groupe → ignoré
      '33611223344': { sessionId: 'x5' }, // wa_id → approved
    } },
  };
  const r = pairingCore.migrateFromGateway(s, gw, '2026-02-01T00:00:00.000Z');
  assert.deepEqual(r, { approved: 2, pending: 1 }); // telegram:555 + whatsapp:33611223344 ; pending telegram:-100
  assert.equal(s.approved['telegram:555'].by, 'migration');
  assert.equal(s.approved['whatsapp:33611223344'].by, 'migration');
  assert.ok(s.pending['telegram:-100']);
  // S1d — exotiques : AUCUNE entrée (approved ni pending)
  assert.equal(s.approved['telegram:abc!!'], undefined, 'chatId « abc!! » jamais approved');
  assert.equal(s.pending['telegram:abc!!'], undefined, 'chatId « abc!! » ignoré à la migration (pas de pending)');
  assert.equal(s.approved['whatsapp:120363024@g.us'], undefined, 'S1d : « …@g.us » JAMAIS auto-approuvé');
  assert.equal(s.pending['whatsapp:120363024@g.us'], undefined, '« …@g.us » ignoré (hors RE_ID)');
  assert.ok(!Object.keys(s.approved).some((k) => k.includes('!') || k.includes('@')));
  assert.ok(!Object.keys(s.pending).some((k) => k.includes('!') || k.includes('@')));
  // idempotent
  assert.deepEqual(pairingCore.migrateFromGateway(s, gw), { approved: 0, pending: 0 });
});

/* ================= S1d — migration (intégration) : chatId exotiques ignorés au boot ================= */

test('S1d intégration — migration au boot : « abc!! » (telegram) et « …@g.us » (whatsapp) IGNORÉS ; wa_id whatsapp → approved by "migration"', async (t) => {
  const seedGateway = {
    telegram: {
      enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null,
      chats: {
        'abc!!': { sessionId: 's-exo', title: 'Exotique', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true }, // forgé
        '515151': { sessionId: 's-dm', title: 'DM', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true },
      },
    },
    whatsapp: {
      enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null,
      chats: {
        '120363024@g.us': { sessionId: 's-grp', title: 'Groupe WA', createdAt: '2026-01-01T00:00:00.000Z', isPrivate: true }, // forgé
        '33699887766': { sessionId: 's-wa', title: 'WA DM', createdAt: '2026-01-01T00:00:00.000Z' },
      },
    },
  };
  const h = await setupGw(t, {}, { seedGateway });
  const g = await h.api('GET', '/api/pairing');
  assert.ok(g.json.approved.some((a) => a.platform === 'telegram' && a.chatId === '515151' && a.by === 'migration'), 'DM telegram → approved by "migration"');
  assert.ok(g.json.approved.some((a) => a.platform === 'whatsapp' && a.chatId === '33699887766' && a.by === 'migration'), 'wa_id whatsapp → approved by "migration"');
  assert.ok(!g.json.approved.some((a) => a.chatId === 'abc!!' || a.chatId.includes('@g.us')), 'S1d : « abc!! » / « …@g.us » JAMAIS approved');
  assert.ok(!g.json.pending.some((p) => p.chatId === 'abc!!' || p.chatId.includes('@g.us')), 'S1d : chatId exotiques ignorés à la migration (pas de pending)');
  const raw = JSON.parse(fs.readFileSync(path.join(h.base, 'data', 'pairing.json'), 'utf8'));
  assert.ok(!Object.keys(raw.approved).some((k) => k.includes('!') || k.includes('@')), 'pairing.json : aucune clé exotique en approved');
  assert.ok(!Object.keys(raw.pending).some((k) => k.includes('!') || k.includes('@')), 'pairing.json : aucune clé exotique en pending');
});

/* ================= S1d — gate de livraison cron + commande après révocation (intégration) ================= */

test('S1d intégration — livraison cron gatée : chat approuvé → sendMessage ; chat non approuvé/révoqué → AUCUN sendMessage + « delivery-gate » audité (delivery v9 ET deliver legacy) ; commande après révocation → aucune réponse', async (t) => {
  const h = await setupGw(t, {});
  await h.api('POST', '/api/gateway/telegram/toggle', { enabled: true }); // plateforme LIVE → pairing actif aussi sur la livraison

  // --- chat approuvé → la livraison cron passe (sendMessage reçu côté mock Telegram) ---
  const ap = await h.api('POST', '/api/pairing/approve', { platform: 'telegram', chatId: '717171' });
  assert.equal(ap.status, 200);
  const job1 = await h.api('POST', '/api/cron', {
    name: 's1d-ok', prompt: 'rappel s1d ok', schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: '717171' }, enabled: false,
  });
  assert.equal(job1.status, 201);
  const id1 = job1.json.job.id;
  assert.equal((await h.api('POST', `/api/cron/${id1}/run`, {})).status, 202);
  const done1 = await waitFor(async () => {
    const r = await h.api('GET', `/api/cron/${id1}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  });
  assert.ok(done1, 'run cron terminé (done)');
  const delivered = await waitFor(() => h.tg.pongs().some((m) => String(m.chat_id) === '717171' && /rappel s1d ok/.test(String(m.text))));
  assert.ok(delivered, 'S1d : chat approuvé → la livraison cron EST envoyée (sendMessage reçu côté mock)');

  // --- chat NON approuvé → AUCUNE livraison (delivery gateway v9, via sendToPlatform) ---
  const job2 = await h.api('POST', '/api/cron', {
    name: 's1d-ko', prompt: 'rappel s1d ko', schedule: { kind: 'interval', everySec: 3600 },
    delivery: { type: 'gateway', platform: 'telegram', chatId: '717172' }, enabled: false,
  });
  assert.equal(job2.status, 201);
  const id2 = job2.json.job.id;
  await h.api('POST', `/api/cron/${id2}/run`, {});
  const done2 = await waitFor(async () => {
    const r = await h.api('GET', `/api/cron/${id2}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  });
  assert.ok(done2);
  await sleep(800);
  assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '717172'), 'S1d : chat non approuvé → AUCUN sendMessage de livraison cron (delivery-gate)');
  let audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('delivery-gate'), 'drop audité « delivery-gate »');
  assert.ok(audit.includes('telegram:717172'), 'audit = clé platform:chatId uniquement');
  assert.ok(!audit.includes('rappel s1d ko'), 'jamais de contenu de message dans l\'audit');

  // --- chemin legacy deliver (§24, via ctx.gatewaySend) → aussi gaté ---
  const job3 = await h.api('POST', '/api/cron', {
    name: 's1d-legacy', prompt: 'rappel s1d legacy', schedule: { kind: 'interval', everySec: 3600 },
    deliver: { platform: 'telegram', roomId: '717173' }, enabled: false,
  });
  assert.equal(job3.status, 201);
  const id3 = job3.json.job.id;
  await h.api('POST', `/api/cron/${id3}/run`, {});
  await waitFor(async () => {
    const r = await h.api('GET', `/api/cron/${id3}/executions`);
    return r.json.executions.length >= 1 && r.json.executions[0].status === 'done';
  });
  await sleep(800);
  assert.ok(!h.tg.sent.some((m) => String(m.chat_id) === '717173'), 'S1d : deliver legacy vers chat non approuvé → AUCUN sendMessage (ctx.gatewaySend gaté)');

  // --- révocation → la livraison vers le chat révoqué S'ARRÊTE ---
  const pongsBefore = h.tg.pongs().filter((m) => String(m.chat_id) === '717171').length;
  const del = await h.api('DELETE', '/api/pairing/approved/telegram/717171');
  assert.equal(del.status, 200);
  await h.api('POST', `/api/cron/${id1}/run`, {});
  const done3 = await waitFor(async () => {
    const r = await h.api('GET', `/api/cron/${id1}/executions`);
    return r.json.executions.length >= 2 && r.json.executions[0].status === 'done';
  });
  assert.ok(done3);
  await sleep(800);
  const pongsAfter = h.tg.pongs().filter((m) => String(m.chat_id) === '717171').length;
  assert.equal(pongsAfter, pongsBefore, 'S1d : chat RÉVOQUÉ → plus aucun sendMessage de livraison cron (delivery-gate)');
  audit = fs.readFileSync(path.join(h.base, 'data', 'audit.log'), 'utf8');
  assert.ok(audit.includes('telegram:717171') && audit.includes('delivery-gate'), 'révocation → drop audité « delivery-gate » pour telegram:717171');

  // --- commande bot APRÈS révocation → aucune réponse de commande ---
  const n0 = h.tg.sent.length;
  const tc = await h.api('POST', '/api/gateway/telegram/test', { chatId: '717171', text: '/help' });
  assert.equal(tc.status, 202);
  assert.equal(tc.json.enqueued, false, 'chat révoqué → la commande n\'est pas enfilée (gate)');
  await sleep(1500);
  assert.ok(
    !h.tg.sent.slice(n0).some((m) => String(m.chat_id) === '717171' && /commandes/.test(String(m.text))),
    'S1d : commande bot après révocation → AUCUNE réponse de commande envoyée au chat révoqué'
  );
});
