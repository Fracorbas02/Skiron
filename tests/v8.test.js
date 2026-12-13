// tests/v8.test.js — suite node:test (zéro dep) des modules pur de l'addendum v8 :
// cron (parseur d'expressions 5 champs + prochain run), skillsmd (frontmatter SKILL.md),
// search (recherche plein texte dans les sessions + export markdown).
// Lancer : npm test (node --test tests/)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { parseCronExpr, parseCronField, parseSchedule, nextRunAfter, nextRunFor } from '../src/core/cron.js';
import { validateSkillName, buildSkillMd, parseSkillMd, RE_SKILL_NAME } from '../src/core/skillsmd.js';
import { searchSessions, sessionToMarkdown, entryText, entryRole } from '../src/core/search.js';
import { sanitizedChildEnv } from '../src/core/config.js';

test('sanitizedChildEnv retire aussi TELEGRAM_BOT_TOKEN des process fils (CWE-526)', () => {
  process.env.TELEGRAM_BOT_TOKEN = 'bot-secret-de-test';
  const e = sanitizedChildEnv();
  assert.equal(e.TELEGRAM_BOT_TOKEN, undefined);
  delete process.env.TELEGRAM_BOT_TOKEN;
});

test('sanitizedChildEnv retire aussi DISCORD_BOT_TOKEN des process fils (CWE-526)', () => {
  process.env.DISCORD_BOT_TOKEN = 'dc-secret-de-test';
  const e = sanitizedChildEnv();
  assert.equal(e.DISCORD_BOT_TOKEN, undefined);
  delete process.env.DISCORD_BOT_TOKEN;
});

test('sanitizedChildEnv retire aussi SLACK_BOT_TOKEN des process fils (CWE-526)', () => {
  process.env.SLACK_BOT_TOKEN = 'xoxb-secret-de-test';
  const e = sanitizedChildEnv();
  assert.equal(e.SLACK_BOT_TOKEN, undefined);
  delete process.env.SLACK_BOT_TOKEN;
});

test('sanitizedChildEnv retire aussi les secrets WhatsApp des process fils (CWE-526)', () => {
  process.env.WHATSAPP_ACCESS_TOKEN = 'wa-secret';
  process.env.WHATSAPP_VERIFY_TOKEN = 'wa-verify-secret';
  process.env.WHATSAPP_WEBHOOK_SECRET = 'wa-path-secret';
  const e = sanitizedChildEnv();
  assert.equal(e.WHATSAPP_ACCESS_TOKEN, undefined);
  assert.equal(e.WHATSAPP_VERIFY_TOKEN, undefined);
  assert.equal(e.WHATSAPP_WEBHOOK_SECRET, undefined);
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_VERIFY_TOKEN;
  delete process.env.WHATSAPP_WEBHOOK_SECRET;
});

/* ---------- cron : parseCronField / parseCronExpr ---------- */

test('parseCronField : "*", pas, plages, listes, noms', () => {
  assert.equal(parseCronField('*', 0, 59).size, 60);
  assert.deepEqual([...parseCronField('*/15', 0, 59)].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.deepEqual([...parseCronField('9-17', 0, 23)], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual([...parseCronField('1,15,30', 0, 59)].sort((a, b) => a - b), [1, 15, 30]);
  assert.deepEqual([...parseCronField('mon-fri', 0, 7, ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'])].sort(), [1, 2, 3, 4, 5]);
  // 7 = dimanche ramené à 0
  assert.ok(parseCronField('7', 0, 7, ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']).has(0));
});

test('parseCronField : invalides lèvent', () => {
  assert.throws(() => parseCronField('', 0, 59));
  assert.throws(() => parseCronField('61', 0, 59));
  assert.throws(() => parseCronField('5-2', 0, 59));
  assert.throws(() => parseCronField('*/0', 0, 59));
  assert.throws(() => parseCronField('abc', 0, 59));
  assert.throws(() => parseCronField('1,,2', 0, 59));
});

test('parseCronExpr : 5 champs requis + noms de mois', () => {
  const p = parseCronExpr('0 9 1 jan *');
  assert.ok(p.mon.has(1));
  assert.ok(p.dom.has(1));
  assert.throws(() => parseCronExpr('0 9 1 jan')); // 4 champs
  assert.throws(() => parseCronExpr('* * * * * *')); // 6 champs
  assert.throws(() => parseCronExpr('0 9 32 * *')); // jour 32
});

/* ---------- cron : nextRunAfter ---------- */

// Toutes les dates sont construites en heure LOCALE (les getters de nextRunAfter sont locaux)
const D = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

test('nextRunAfter : pas toutes les 15 min', () => {
  const p = parseCronExpr('*/15 * * * *');
  assert.equal(nextRunAfter(p, D(2025, 1, 6, 10, 7)), D(2025, 1, 6, 10, 15));
  assert.equal(nextRunAfter(p, D(2025, 1, 6, 10, 15)), D(2025, 1, 6, 10, 30)); // strictement après
});

test('nextRunAfter : tous les jours à 9h', () => {
  const p = parseCronExpr('0 9 * * *');
  assert.equal(nextRunAfter(p, D(2025, 1, 6, 10, 7)), D(2025, 1, 7, 9, 0));
  assert.equal(nextRunAfter(p, D(2025, 1, 6, 8, 59)), D(2025, 1, 6, 9, 0));
});

test('nextRunAfter : jour de semaine (lundi 6 jan 2025)', () => {
  const p = parseCronExpr('0 12 * * mon');
  // vendredi 3 jan 2025 15:00 → lundi 6 jan 12:00
  assert.equal(nextRunAfter(p, D(2025, 1, 3, 15, 0)), D(2025, 1, 6, 12, 0));
});

test('nextRunAfter : dom ET dow restreints → OU (vixie)', () => {
  const p = parseCronExpr('0 0 13 * fri');
  // mercredi 1 jan 2025 → vendredi 3 jan 2025 (dow match) avant le 13
  assert.equal(nextRunAfter(p, D(2025, 1, 1, 0, 0)), D(2025, 1, 3, 0, 0));
});

test('nextRunAfter : 29 février → 2028 (cap 5 ans)', () => {
  const p = parseCronExpr('0 0 29 2 *');
  assert.equal(nextRunAfter(p, D(2025, 1, 1, 0, 0)), D(2028, 2, 29, 0, 0));
});

test('nextRunAfter : impossible dans la fenêtre → null', () => {
  const p = parseCronExpr('0 0 31 2 *'); // 31 février n'existe jamais
  assert.equal(nextRunAfter(p, D(2025, 1, 1, 0, 0)), null);
});

/* ---------- cron : parseSchedule / nextRunFor ---------- */

test('parseSchedule : interval 30..31536000', () => {
  assert.deepEqual(parseSchedule({ kind: 'interval', everySec: 60 }), { kind: 'interval', everySec: 60 });
  assert.throws(() => parseSchedule({ kind: 'interval', everySec: 29 }));
  assert.throws(() => parseSchedule({ kind: 'interval', everySec: 31536001 }));
  assert.throws(() => parseSchedule({ kind: 'interval', everySec: '60' }));
  assert.throws(() => parseSchedule({ kind: 'once' }));
  assert.throws(() => parseSchedule(null));
});

test('parseSchedule : cron conserve expr normalisée + parsée', () => {
  const s = parseSchedule({ kind: 'cron', expr: '  0   9 *  *  * ' });
  assert.equal(s.kind, 'cron');
  assert.equal(s.expr, '0 9 * * *');
  assert.ok(s.parsed.min.has(0));
  assert.throws(() => parseSchedule({ kind: 'cron', expr: 'invalid' }));
});

test('nextRunFor : interval = from + everySec', () => {
  const s = parseSchedule({ kind: 'interval', everySec: 300 });
  assert.equal(nextRunFor(s, 1_000_000), 1_000_000 + 300_000);
});

/* ---------- skillsmd ---------- */

test('validateSkillName : ^[a-z0-9][a-z0-9-]{0,63}$', () => {
  assert.equal(validateSkillName('vcw-team-collab'), null);
  assert.equal(validateSkillName('a'), null);
  assert.match(validateSkillName('Bad Name'), /invalide/);
  assert.match(validateSkillName('-bad'), /invalide/);
  assert.match(validateSkillName('../etc'), /invalide/);
  assert.match(validateSkillName('a'.repeat(65)), /invalide/);
  assert.ok(RE_SKILL_NAME.test('skill-01'));
});

test('buildSkillMd/parseSkillMd : aller-retour + description sur une ligne', () => {
  const md = buildSkillMd({ name: 'demo', description: 'une\nskill de test', content: '# Corps\n\ntexte\n' });
  assert.ok(md.startsWith('---\nname: demo\ndescription: une skill de test\n---\n'));
  const p = parseSkillMd(md);
  assert.equal(p.name, 'demo');
  assert.equal(p.description, 'une skill de test');
  assert.equal(p.body.trim(), '# Corps\n\ntexte');
  assert.equal(p.hasFrontmatter, true);
});

test('parseSkillMd : sans frontmatter → body = tout', () => {
  const p = parseSkillMd('# juste du texte');
  assert.equal(p.hasFrontmatter, false);
  assert.equal(p.body, '# juste du texte');
});

/* ---------- search ---------- */

const fakeSessions = [
  {
    id: 's1', title: 'Déploiement VPS', kind: 'vibe', profile: 'neo', projectId: null,
    entries: [
      { type: 'message', role: 'user', text: 'Comment on déploie sur le VPS ?' },
      { type: 'message', role: 'assistant', text: 'Avec Caddy en reverse proxy TLS sur le port 443.' },
    ],
  },
  {
    id: 's2', title: 'Recette cuisine', kind: 'vibe', profile: null, projectId: 'p1',
    entries: [{ type: 'message', role: 'user', text: 'une tarte aux pommes' }],
  },
];

test('searchSessions : trouve et tronque, jamais la requête dans les logs', () => {
  const r = searchSessions(fakeSessions, 'caddy');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].sessionId, 's1');
  assert.equal(r.hits[0].title, 'Déploiement VPS');
  assert.ok(r.hits[0].snippet.toLowerCase().includes('caddy'));
  assert.equal(r.totalSessions, 2);
});

test('searchSessions : q < 2 car. → 0 hit, limite 20', () => {
  assert.equal(searchSessions(fakeSessions, 'a').hits.length, 0);
  const many = Array.from({ length: 30 }, (_, i) => ({
    id: `s${i}`, entries: [{ type: 'message', role: 'user', text: `motif recherché ${i}` }],
  }));
  assert.equal(searchSessions(many, 'motif').hits.length, 20);
  assert.equal(searchSessions([], 'x').hits.length, 0);
});

test('entryText/entryRole + sessionToMarkdown : transcript user/assistant uniquement', () => {
  assert.equal(entryText({ text: 'hello' }), 'hello');
  assert.equal(entryText({ content: [{ type: 'text', text: 'a' }, { text: 'b' }] }), 'a\nb');
  assert.equal(entryRole({ role: 'user' }), 'user');
  const md = sessionToMarkdown(fakeSessions[0]);
  assert.ok(md.includes('# Déploiement VPS'));
  assert.ok(md.includes('## Utilisateur'));
  assert.ok(md.includes('## Assistant'));
  assert.ok(md.includes('Caddy en reverse proxy'));
  assert.ok(!md.includes('tarte aux pommes'));
});

/* ---------- v8 §39 + contrat v2 §2.3 : dédup du passage de parole (anti ping multiple) ---------- */
import { __test as teamTest } from '../src/features/teams.js';

test('teams v2 §2.3 queueHandoff : un membre ayant déjà parlé peut recevoir la parole (aller-retour), dedup file', () => {
  const run = { mentionQueue: [] };
  // la file n'est alimentée QUE par le handoff de parseMemberReply (§2.3), plus par le texte libre
  teamTest.queueHandoff(run, [1, 0]); // handoff vers agentB puis agentA, même s'ils ont déjà parlé
  assert.deepEqual(run.mentionQueue, [1, 0], 'pas de règle « une fois par run » : l’aller-retour est permis');
  teamTest.queueHandoff(run, [0]);
  assert.deepEqual(run.mentionQueue, [1, 0], 'dedup : pas de doublon dans la file');
  teamTest.queueHandoff(run, [-1, 'x']); // index invalide ignoré (hors [0, members.length[ ))
  assert.deepEqual(run.mentionQueue, [1, 0], 'index invalide ignoré');
});

test('teams v2 §2.3/§2.4 : parseMemberReply ne lit que les 2 dernières lignes ; handles canoniques insensibles à la casse', () => {
  const members = [
    { kind: 'vibe', agent: 'Joe' },
    { kind: 'mistral', agentId: 'ag_x1', name: 'Agent Rédaction' }, // slug → Agent-Redaction
  ];
  assert.deepEqual(teamTest.memberHandles(members), ['Joe', 'Agent-Redaction']);
  // « @Agent-Redaction » dans le corps → aucun handoff (seules les 2 dernières lignes comptent)
  let r = teamTest.parseMemberReply('## 2. Sécurité (@Agent-Redaction)\nvoici mon travail', members, 0);
  assert.deepEqual(r, { handoff: [], handoffHandles: [], done: false });
  // handoff en dernière ligne, insensible à la casse
  r = teamTest.parseMemberReply('voici mon travail\n-> @agent-redaction', members, 0);
  assert.deepEqual(r, { handoff: [1], handoffHandles: ['Agent-Redaction'], done: false });
  // se passer la parole à soi-même → ignoré
  r = teamTest.parseMemberReply('travail\n→ @joe', members, 0);
  assert.deepEqual(r.handoff, []);
  // [TERMINÉ] cité au milieu → pas done ; seul en dernière ligne → done
  assert.equal(teamTest.parseMemberReply('voici [TERMINÉ] cité\nfin', members, 0).done, false);
  assert.equal(teamTest.parseMemberReply('fin\n**[TERMINÉ]**', members, 0).done, true);
});

/* ---------- v8 §42 : Réglages en page flottante + sidebar de catégories (garde du contrat DOM) ---------- */

test('UI §42 : index.html — overlay flottant + nav + catégories, ids du contrat §8 préservés', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  // nouveaux ids §42
  for (const id of ['settings-float', 'settings-float-backdrop', 'settings-nav', 'settings-content', 'settings-close']) {
    assert.ok(html.includes(`id="${id}"`), `id ${id} présent`);
  }
  // une section de catégorie par entrée de SETTINGS_CATS (app.js)
  const cats = ['general', 'mcp', 'gateway', 'backup', 'tools', 'server'];
  for (const c of cats) {
    assert.ok(html.includes(`class="settings-cat" id="cat-${c}" data-cat="${c}"`), `catégorie ${c} câblée`);
  }
  const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  for (const c of cats) {
    assert.ok(appJs.includes(`id: '${c}'`), `SETTINGS_CATS contient ${c}`);
  }
  // ids du contrat §8 encore présents (pas renommés par le rewrap)
  for (const id of ['view-settings', 'settings-form', 'mcp-list', 'mcp-form', 'gateway-panel', 'backup-panel', 'tool-actions', 'tool-list', 'tool-form', 'meta-view', 'audit-list', 'settings-goto-agents', 'settings-goto-audit']) {
    assert.ok(html.includes(`id="${id}"`), `id contrat ${id} préservé`);
  }
  // un seul innerHTML autorisé dans app.js (renderMarkdown) — inchangé par §42
  const occurrences = appJs.match(/\.innerHTML\s*=/g) || [];
  assert.equal(occurrences.length, 1, 'toujours UN SEUL innerHTML dans app.js');
});

/* ---------- v8 §44/§45 : peau « Atelier » (remplace aurora v2) + zéro emoji dans l'UI ---------- */

test('UI §44 : aucun pictographe/emoji dans public/ (symboles monochromes uniquement) + peau §44 présente', () => {
  const picto = /[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}]/u;
  for (const f of ['index.html', 'app.js', 'style.css']) {
    const s = fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
    assert.ok(!picto.test(s), `aucun emoji dans public/${f}`);
  }
  const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.ok(css.includes('peau « Atelier »'), 'peau §45 présente dans style.css');
  // contrat : un seul innerHTML toujours
  const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.equal((appJs.match(/\.innerHTML\s*=/g) || []).length, 1);
});
