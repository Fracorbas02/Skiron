// tests/team-turn.test.js — tâche T1 (contrat docs/CONTRAT-EQUIPES-2026-12-13.md §4 T1) :
// tests UNITAIRES et PURS du module src/features/team-turn.js (§2.2 réponse finale d'un membre,
// §2.3 passage de parole / fin, §2.4 handles, §2.5 prompts, §2.6 fenêtre de transcript).
// Aucun serveur, aucun port, aucun spawn, aucun vrai run vibe : que des objets en mémoire.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createReplyTracker,
  parseMemberReply,
  memberHandles,
  transcriptWindow,
  buildFreshPrompt,
  buildResumePrompt,
  DEFAULT_MEMBER_MAX_TURNS,
  MAX_MEMBER_MAX_TURNS,
  TRANSCRIPT_WINDOW_CHARS,
  ENTRY_WINDOW_CHARS,
} from '../src/features/team-turn.js';

// Membres de test : handles ['joe', 'neo'] (memberHandles → index 0 = joe, 1 = neo)
const MEMBERS = [
  { kind: 'vibe', agent: 'joe' },
  { kind: 'vibe', agent: 'neo' },
];

const msg = (id, text, extra = {}) => ({
  type: 'message',
  role: 'assistant',
  id,
  generationStatus: 'completed',
  ...(typeof text === 'string' ? { text } : { content: text }),
  ...extra,
});

/* ================= §2.2 — createReplyTracker ================= */

test('cas réel §0.1 n°1 : narration puis effect → tour interrompu (final:false)', () => {
  const t = createReplyTracker();
  const narration = 'Je mets à jour le suivi projet, puis je livre ma partie du rapport :'; // 68 car., vu sur un vrai run
  t.push(msg('a1', [{ type: 'text', text: narration }]));
  t.push({ type: 'effect', id: 'e1', toolCallId: 'tc1', detail: { input: { command: 'ls' } } });
  const r = t.result();
  assert.equal(r.final, false);
  assert.equal(r.text, ''); // l'appelant construira le texte de remplacement fixe
  assert.equal(r.partial, narration); // dernière narration, tronquée à 2 000 car.
  assert.equal(r.entryId, 'a1');
});

test('cas réel §0.1 n°2 : message assistant puis rien → final:true', () => {
  const t = createReplyTracker();
  t.push(msg('a1', [{ type: 'text', text: 'Voici ma partie du rapport.' }]));
  const r = t.result();
  assert.equal(r.final, true);
  assert.equal(r.text, 'Voici ma partie du rapport.');
  assert.equal(r.partial, '');
  assert.equal(r.entryId, 'a1');
});

test('réémission du même message avec generationStatus différent : texte de la dernière émission, tour final', () => {
  const t = createReplyTracker();
  t.push(msg('a1', [{ type: 'text', text: 'Bonjour' }], { generationStatus: 'streaming' }));
  t.push(msg('a1', [{ type: 'text', text: 'Bonjour le monde' }], { generationStatus: 'completed' })); // même id
  const r = t.result();
  assert.equal(r.final, true);
  assert.equal(r.text, 'Bonjour le monde'); // réémission = même entrée, contenu à jour
  assert.equal(r.entryId, 'a1');
});

test('retour relecteur : réémission d\'un ANCIEN message après la réponse finale ne la remplace pas', () => {
  const t = createReplyTracker();
  t.push(msg('m1', 'Je lis les fichiers, puis je passe à @neo')); // vieille narration
  t.push(msg('m2', 'Voici le rapport final.')); // réponse finale retenue
  t.push(msg('m1', 'Je lis les fichiers, puis je passe à @neo', { generationStatus: 'completed' })); // réémission de m1 (statut mis à jour)
  const r = t.result();
  assert.equal(r.final, true);
  assert.equal(r.text, 'Voici le rapport final.'); // la réponse postée reste la réponse finale
  assert.equal(r.entryId, 'm2');
});

test('retour relecteur : réémission d\'une vieille narration ne change pas non plus le partial', () => {
  const t = createReplyTracker();
  t.push(msg('m1', 'narration ancienne'));
  t.push(msg('m2', 'narration récente'));
  t.push({ type: 'effect', id: 'e1' }); // dernier événement nouveau = outil → interrompu
  t.push(msg('m1', 'narration ancienne rejouée')); // réémission d'un ancien id
  const r = t.result();
  assert.equal(r.final, false);
  assert.equal(r.partial, 'narration récente'); // pas la vieille narration rejouée
});

test("réémission d'un effect ancien APRÈS le message final ne rend pas le tour interrompu", () => {
  const t = createReplyTracker();
  t.push({ type: 'effect', id: 'e1', toolCallId: 'tc1' });
  t.push({ type: 'reasoning', id: 'r1', text: 'je réfléchis' });
  t.push(msg('a1', 'Réponse finale.'));
  t.push({ type: 'effect', id: 'e1', toolCallId: 'tc1' }); // réémission de e1
  t.push({ type: 'reasoning', id: 'r1', text: 'je réfléchis encore' }); // réémission de r1
  const r = t.result();
  assert.equal(r.final, true);
  assert.equal(r.text, 'Réponse finale.');
});

test('un nouvel effect après le message final rend le tour interrompu', () => {
  const t = createReplyTracker();
  t.push(msg('a1', 'narration'));
  t.push(msg('a2', 'autre narration'));
  t.push({ type: 'effect', id: 'e9', toolCallId: 'tc9' }); // id jamais vu
  const r = t.result();
  assert.equal(r.final, false);
  assert.equal(r.text, '');
  assert.equal(r.partial, 'autre narration');
  assert.equal(r.entryId, 'a2');
});

test('partial tronquée à 2 000 car. quand la narration est longue', () => {
  const t = createReplyTracker();
  const narration = 'n'.repeat(5_000);
  t.push(msg('a1', narration));
  t.push({ type: 'effect', id: 'e1' });
  const r = t.result();
  assert.equal(r.final, false);
  assert.equal(r.partial.length, 2_000);
});

test('le raisonnement n est jamais lu : texte ni mentions ne viennent de lui', () => {
  const t = createReplyTracker();
  t.push({ type: 'reasoning', id: 'r1', text: 'il faut lancer @neo maintenant' });
  t.push(msg('a1', 'Réponse finale sans mention.'));
  t.push({ type: 'reasoning', id: 'r2', text: 'encore du raisonnement avec @neo' });
  // r2 est nouveau et arrive après a1 → tour interrompu, partial = narration a1 (pas le raisonnement)
  let r = t.result();
  assert.equal(r.final, false);
  assert.equal(r.text, '');
  assert.equal(r.partial, 'Réponse finale sans mention.');
  assert.ok(!r.partial.includes('@neo'));
  // et aucun passage de parole ne peut venir du raisonnement
  assert.deepEqual(parseMemberReply(r.partial, MEMBERS, 0), { handoff: [], handoffHandles: [], done: false });
});

test('formes de contenu : chaîne, tableau de blocs, champ text ; blocs reasoning imbriqués ignorés', () => {
  const t = createReplyTracker();
  t.push({ type: 'message', role: 'assistant', id: 'x1', content: 'via content chaîne' });
  t.push({ type: 'message', role: 'assistant', id: 'x2', text: 'via champ text' });
  t.push({
    type: 'message',
    role: 'assistant',
    id: 'x3',
    content: [
      { type: 'text', text: 'A' },
      { type: 'reasoning', content: [{ type: 'text', text: 'secret @neo' }] }, // imbriqué : ignoré
      { type: 'text', text: 'B' },
    ],
  });
  const r = t.result();
  assert.equal(r.final, true);
  assert.equal(r.text, 'AB'); // dernier message retenu (x3), blocs text de premier niveau seuls
  assert.equal(r.entryId, 'x3');
});

test('message user et entrées diverses ne changent pas le caractère final', () => {
  const t = createReplyTracker();
  t.push({ type: 'message', role: 'user', id: 'u1', content: 'salut' });
  t.push(msg('a1', 'réponse'));
  t.push({ type: 'session_start', id: 's1' });
  const r = t.result();
  assert.equal(r.final, true);
  assert.equal(r.text, 'réponse');
});

/* ================= §2.3 — parseMemberReply ================= */

test('« ## 2. Sécurité (@neo) » dans le corps → aucun passage de parole', () => {
  const r = parseMemberReply('## 2. Sécurité (@neo)\nJe détaille la section.\nVoilà la conclusion.', MEMBERS, 0);
  assert.deepEqual(r.handoff, []);
  assert.deepEqual(r.handoffHandles, []);
  assert.equal(r.done, false);
});

test('→ @neo en dernière ligne → passage à neo', () => {
  const r = parseMemberReply('J\'ai fini ma partie.\n→ @neo', MEMBERS, 0);
  assert.deepEqual(r.handoff, [1]);
  assert.deepEqual(r.handoffHandles, ['neo']);
  assert.equal(r.done, false);
});

test('-> @Neo, @joe → les deux, insensible à la casse', () => {
  const r = parseMemberReply('Tour terminé.\n-> @Neo, @joe', MEMBERS, 2); // selfIndex hors équipe
  assert.deepEqual(r.handoff, [1, 0]);
  assert.deepEqual(r.handoffHandles, ['neo', 'joe']);
});

test('se passer la parole à soi-même → ignoré', () => {
  const r = parseMemberReply('Je continue.\n→ @joe', MEMBERS, 0); // joe = selfIndex 0
  assert.deepEqual(r.handoff, []);
  assert.deepEqual(r.handoffHandles, []);
});

test('handle inconnu ignoré ; ligne de handoff hors des deux dernières lignes ignorée', () => {
  assert.deepEqual(parseMemberReply('→ @inconnu\nfin', MEMBERS, 0).handoff, []);
  assert.deepEqual(parseMemberReply('→ @neo\nligne\nfin', MEMBERS, 0).handoff, []); // 3 lignes non vides
});

test('[TERMINÉ] cité au milieu → done:false', () => {
  const r = parseMemberReply('Voici le mot [TERMINÉ] dans une phrase.\nDernière ligne normale.', MEMBERS, 0);
  assert.equal(r.done, false);
});

test('**[TERMINÉ]** en dernière ligne → done:true', () => {
  const r = parseMemberReply('Tout est livré.\n**[TERMINÉ]**', MEMBERS, 0);
  assert.equal(r.done, true);
  assert.deepEqual(r.handoff, []);
});

test('handoff et done peuvent être vrais tous deux (lignes différentes des deux dernières)', () => {
  const r = parseMemberReply('corps\n→ @neo\n[TERMINE]', MEMBERS, 0);
  assert.deepEqual(r.handoff, [1]);
  assert.equal(r.done, true);
});

test('texte non chaîne → rien', () => {
  assert.deepEqual(parseMemberReply(null, MEMBERS, 0), { handoff: [], handoffHandles: [], done: false });
});

/* ================= §2.4 — memberHandles ================= */

test('slug de « Agent Rédaction » → Agent-Redaction ; doublons suffixés ; vibe = agent', () => {
  const handles = memberHandles([
    { kind: 'mistral', name: 'Agent Rédaction', agentId: 'ag_1' },
    { kind: 'mistral', name: 'Agent Rédaction', agentId: 'ag_2' },
    { kind: 'mistral', name: 'Agent Rédaction', agentId: 'ag_3' },
    { kind: 'vibe', agent: 'joe' },
  ]);
  assert.deepEqual(handles, ['Agent-Redaction', 'Agent-Redaction-2', 'Agent-Redaction-3', 'joe']);
});

test('repli sur agentId quand pas de name ; accents retirés ; tronqué à 64 car.', () => {
  assert.deepEqual(memberHandles([{ kind: 'mistral', agentId: 'ag_abc123' }]), ['ag_abc123']);
  assert.deepEqual(memberHandles([{ kind: 'mistral', name: 'Hélène Équipe', agentId: 'ag_x' }]), ['Helene-Equipe']);
  const long = 'a'.repeat(100);
  assert.deepEqual(memberHandles([{ kind: 'mistral', name: long, agentId: 'ag_y' }]), ['a'.repeat(64)]);
});

/* ================= §2.6 — transcriptWindow ================= */

test('fenêtre : 50 entrées de 2 000 car. → ≤ 30 000 car., ligne d\'omission, dernière entrée conservée', () => {
  const entries = Array.from({ length: 50 }, (_, i) => ({ label: `m${i}`, text: 'x'.repeat(2_000) }));
  const win = transcriptWindow(entries);
  assert.ok(win.length <= TRANSCRIPT_WINDOW_CHARS, `len=${win.length}`);
  assert.ok(win.startsWith('(') && win.includes('messages plus anciens omis'), win.slice(0, 120));
  assert.ok(win.includes('m49:')); // dernière entrée conservée
  assert.ok(!win.includes('m0:')); // les plus anciennes omises
  const omis = Number(/^\((\d+) messages/.exec(win)[1]);
  assert.equal(omis, 50 - win.split('\n').length + 1);
});

test('chaque entrée tronquée à 8 000 car., queue gardée et préfixée de […]', () => {
  const win = transcriptWindow([{ label: 'joe', text: 'y'.repeat(10_000) }]);
  const line = win.split('\n')[0];
  assert.ok(line.startsWith('joe: […]') || line.includes('[…]'));
  assert.ok(line.length <= ENTRY_WINDOW_CHARS, `len=${line.length}`);
  assert.ok(line.endsWith('y'.repeat(100))); // queue gardée
});

test('transcript vide → (vide) ; entrée interrupted rendue avec son texte de remplacement, jamais partial', () => {
  assert.equal(transcriptWindow([]), '(vide)');
  const win = transcriptWindow([
    { label: 'joe', text: '[Joe a été interrompu avant de conclure]', interrupted: true, partial: 'narration secrète' },
  ]);
  assert.ok(win.includes('[Joe a été interrompu avant de conclure]'));
  assert.ok(!win.includes('narration secrète'));
});

/* ================= §2.5 — buildFreshPrompt / buildResumePrompt ================= */

test('buildFreshPrompt : ordre SOUL/mémoire → skill → objectif/livrable/dossier → AGENTS.md → membres → transcript → « Tu es »', () => {
  const p = buildFreshPrompt({
    promptPrefix: 'SOUL-TEST',
    memoryPrefix: 'MEMOIRE-TEST',
    skill: 'SKILL-TEST',
    task: 'Tâche test',
    deliverable: 'Livrable test',
    projectDir: '/tmp/proj',
    projectName: 'proj',
    projectContext: 'AGENTS-TEST',
    members: [
      { label: 'Joe', description: 'Profil de Joe', handle: 'joe' },
      { label: 'neo', description: 'Profil de neo', handle: 'neo' },
    ],
    transcript: 'joe: hello',
    label: 'Joe',
  });
  const order = [
    'SOUL-TEST',
    'MEMOIRE-TEST',
    'SKILL-TEST',
    'Objectif du projet : Tâche test',
    'Livrable attendu : Livrable test',
    '/tmp/proj',
    "c'est ton dossier de travail",
    'AGENTS-TEST',
    '## Membres de l\'équipe',
    'Joe — Profil de Joe',
    'neo — Profil de neo',
    '→ @handle',
    'handles : joe, neo',
    '[TERMINÉ]',
    'Transcript :',
    'joe: hello',
    'Tu es Joe',
  ];
  let prev = -1;
  for (const frag of order) {
    const i = p.indexOf(frag);
    assert.ok(i > prev, `fragment absent ou hors ordre : ${frag}`);
    prev = i;
  }
  assert.ok(!p.includes('@Joe —')); // liste des membres SANS @
});

test('buildResumePrompt : uniquement les entrées ≥ lastSeen hors du membre, ni skill ni liste des membres', () => {
  const entries = [
    { memberIndex: 0, label: 'Joe', text: 'msg0' },
    { memberIndex: 1, label: 'neo', text: 'msg1' },
    { memberIndex: 0, label: 'Joe', text: 'msg2' }, // indice ≥ lastSeen mais du membre lui-même → exclu
    { memberIndex: 1, label: 'neo', text: 'msg3' },
    { memberIndex: 1, label: 'neo', text: 'msg4' },
  ];
  const p = buildResumePrompt({ entries, lastSeen: 2, selfIndex: 0, handles: ['joe', 'neo'] });
  assert.ok(p.startsWith('Nouveaux messages depuis ton dernier tour :'));
  assert.ok(p.includes('msg3') && p.includes('msg4'));
  assert.ok(!p.includes('msg0') && !p.includes('msg1') && !p.includes('msg2'));
  assert.ok(!p.includes('## Membres de l\'équipe'));
  assert.ok(!p.includes('SKILL-TEST') && !p.includes('SOUL-TEST'));
  assert.ok(p.includes('→ @handle') && p.includes('[TERMINÉ]')); // rappel de la règle
});

test('buildResumePrompt sans nouveau message → transcript (vide)', () => {
  const p = buildResumePrompt({ entries: [{ memberIndex: 1, label: 'neo', text: 'msg1' }], lastSeen: 5, selfIndex: 0 });
  assert.ok(p.includes('(vide)'));
});

/* ================= Constantes ================= */

test('constantes exportées', () => {
  assert.equal(DEFAULT_MEMBER_MAX_TURNS, 25);
  assert.equal(MAX_MEMBER_MAX_TURNS, 100);
  assert.equal(TRANSCRIPT_WINDOW_CHARS, 30_000);
  assert.equal(ENTRY_WINDOW_CHARS, 8_000);
});
