// tests/feat-usage-ui.test.js — CONTRACT-USAGE.md bloc U3 : UI dashboard usage + jauge de contexte live.
//
// Partie 1 (statique, lecture de fichiers + node --check) :
//   - ids DOM ajoutés (ctx-gauge, ctx-gauge-context, ctx-gauge-run, ana-usage-totals,
//     ana-usage-profile, ana-usage-agent, ana-usage-model, ana-usage-days) présents dans
//     index.html ET référencés dans app.js (grep croisé dans les DEUX sens pour ctx-*) ;
//   - écoute SSE 'usage' câblée sur le MÊME EventSource que 'entry'/'status' (openStream), avec
//     jauge visible au 'status' running (showCtxGaugeRun) et masquée au status terminal
//     (hideCtxGauge), état initial via initCtxGauge dans selectSession + refreshSessionQuiet ;
//   - routes U2 consommées : /api/analytics/usage?days=&group=profile|agent|model (×3) et
//     /api/analytics/usage/runs?session=&limit=1 ;
//   - role="status" + aria-live + hidden sur la jauge ; libellés FR ;
//   - gardes sécurité : compte innerHTML de app.js INCHANGÉ vs main (lignes, occurrences,
//     assignations), aucun gestionnaire inline, aucun script inline, CSP meta inchangée vs main,
//     zéro emoji dans les 3 fichiers touchés, styles .ctx-gauge/.usage-bar dans style.css ;
//   - règles métier présentes dans le source : arrondi coût 4 décimales max à l'affichage
//     (fmtUsd), garde anti division par zéro (size <= 0), clé « inconnus » affichée telle quelle.
//
// Partie 2 (unitaire pur, vm) : les fonctions PURES de app.js (numOrNull, fmtInt, fmtUsd, usdLabel,
//   usageBarPct, formatCtxGauge, usageEventToGauge, applyUsageRowToGauge) sont EXTRAITES du source
//   réel puis évaluées dans un bac à sable node:vm → tests unitaires du vrai code UI :
//   arrondi du coût brut API (0.30000000000000004 → « 0.3 »), jauge SANS pourcentage si
//   context.size null/inconnu (pas de division par zéro), libellés FR, normalisation du payload
//   SSE 'usage' et d'une ligne run U2.
//
// Partie 3 (intégration HTTP/SSE) : vrai server.js booté en fils (TMPDIR isolé, port aléatoire
//   22000–22499, plage inutilisée par les autres suites) + faux binaire vibe-acp (JSON-RPC stdio)
//   émettant des usage_update au schéma courant (used/size/cost{_meta}) + usage dans la réponse
//   prompt → un client SSE de test reçoit les events 'usage' sur /api/sessions/:id/stream
//   (payload nombres/ids uniquement, dernier AVANT le 'status' final) ; le payload réellement reçu
//   est passé aux fonctions pures EXTRAITES de app.js (usageEventToGauge → formatCtxGauge) →
//   libellés de jauge mis à jour (« handler UI mis à jour ») ; GET
//   /api/analytics/usage/runs?session=<id>&limit=1 (état initial de la jauge) → ligne du run →
//   applyUsageRowToGauge → formatCtxGauge → libellés cohérents ; GET /api/analytics/usage
//   ?days=7&group=profile|agent|model → forme dashboard (days/groups/totals) consommée par la vue.
//
// Hermétique : TMPDIR isolé (fs.mkdtempSync), faux binaires uniquement (jamais de vrai run vibe),
// processus fils tués en finally par kill du GROUPE (spawn detached:true + process.kill(-pid)).
// Lancer : env -u LD_LIBRARY_PATH node --disable-warning=ExperimentalWarning --test tests/feat-usage-ui.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const APP_JS = path.join(ROOT, 'public', 'app.js');
const HTML = path.join(ROOT, 'public', 'index.html');
const CSS = path.join(ROOT, 'public', 'style.css');
// env propre pour les process fils (pas de LD_LIBRARY_PATH pollué — contrat §49.1)
const CLEAN_ENV = { PATH: '/usr/bin:/bin', HOME: os.homedir() };
// token unique à ce fichier de test (pas de collision avec les autres fichiers de la suite)
const TOKEN = 'U3UI' + crypto.randomBytes(12).toString('hex');

const html = fs.readFileSync(HTML, 'utf8');
const appJs = fs.readFileSync(APP_JS, 'utf8');
const css = fs.readFileSync(CSS, 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout ' + what + ' (' + ms + ' ms)');
    await sleep(100);
  }
}

/* ==================== Partie 1 — statique ==================== */

test('U3 UI — statique : node --check public/app.js', () => {
  const r = spawnSync(NODE, ['--check', 'public/app.js'], { cwd: ROOT, env: CLEAN_ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, 'node --check public/app.js doit réussir : ' + (r.stderr || ''));
});

test('U3 UI — statique : ids DOM ajoutés présents dans index.html ET référencés dans app.js (grep croisé)', () => {
  const IDS = [
    'ctx-gauge', 'ctx-gauge-context', 'ctx-gauge-run',
    'ana-usage-totals', 'ana-usage-profile', 'ana-usage-agent', 'ana-usage-model', 'ana-usage-days',
  ];
  for (const id of IDS) {
    assert.ok(html.includes(`id="${id}"`), `id "${id}" présent dans index.html`);
    assert.ok(appJs.includes(`'${id}'`), `id "${id}" référencé (littéral) dans app.js`);
  }
  // grep croisé complet du préfixe ctx- dans les DEUX sens (comme v9.ui.test.js pour ana-*)
  const htmlCtx = [...new Set([...html.matchAll(/id="(ctx-[A-Za-z0-9-]+)"/g)].map((m) => m[1]))];
  const jsCtx = [...new Set([...appJs.matchAll(/'(ctx-[A-Za-z0-9-]+)'/g)].map((m) => m[1]))];
  assert.ok(htmlCtx.length >= 3, 'index.html contient les ids ctx-* (' + htmlCtx.length + ')');
  for (const id of htmlCtx) assert.ok(appJs.includes(id), `id "${id}" (index.html) référencé dans app.js`);
  for (const id of jsCtx) assert.ok(html.includes(`id="${id}"`), `id "${id}" (app.js) existe dans index.html`);
  // jauge : role="status" + aria-live + masquée par défaut (hidden)
  const gauge = html.match(/<div id="ctx-gauge"[^>]*>/);
  assert.ok(gauge, 'conteneur #ctx-gauge présent');
  assert.ok(/role="status"/.test(gauge[0]), 'jauge role="status"');
  assert.ok(/aria-live="polite"/.test(gauge[0]), 'jauge aria-live="polite"');
  assert.ok(/\shidden[\s>]/.test(gauge[0]), 'jauge masquée par défaut (attribut hidden)');
});

test('U3 UI — statique : écoute SSE usage câblée sur le même EventSource + cycle de vie de la jauge', () => {
  // handler 'usage' sur le stream de session (même openStream que 'entry'/'status')
  assert.ok(appJs.includes("addEventListener('usage'"), "handler SSE 'usage' présent (openStream)");
  const openStreamSrc = appJs.slice(appJs.indexOf('function openStream'), appJs.indexOf("es.addEventListener('subagents'"));
  assert.ok(openStreamSrc.includes("addEventListener('entry'"), 'openStream écoute déjà entry');
  assert.ok(openStreamSrc.includes("addEventListener('status'"), 'openStream écoute déjà status');
  assert.ok(openStreamSrc.includes("addEventListener('usage'"), "openStream écoute 'usage' sur le MÊME canal");
  // cycle de vie : visible au running, masquée au terminal, état initial à l'ouverture/resync
  assert.ok(appJs.includes('showCtxGaugeRun(st.runId)'), 'status running → showCtxGaugeRun (jauge visible)');
  assert.ok(appJs.includes('hideCtxGauge(); // U3 — jauge masquée hors run actif'), 'status terminal → hideCtxGauge');
  assert.ok(appJs.includes('initCtxGauge(s); // U3 — état initial de la jauge'), 'selectSession → initCtxGauge (état initial)');
  assert.ok(appJs.includes('initCtxGauge(s); // U3 — resync de la jauge'), 'refreshSessionQuiet → initCtxGauge (resync)');
  assert.ok(appJs.includes('function onUsageEvent'), 'onUsageEvent présent');
  assert.ok(appJs.includes('function renderCtxGauge'), 'renderCtxGauge présent');
  assert.ok(appJs.includes('function usageEventToGauge'), 'usageEventToGauge (normalisation pure) présent');
  // mise à jour à CHAQUE event : onUsageEvent réassigne state.usageGauge puis renderCtxGauge
  const onUsage = appJs.slice(appJs.indexOf('function onUsageEvent'), appJs.indexOf('function showCtxGaugeRun'));
  assert.ok(/state\.usageGauge\s*=\s*g/.test(onUsage), 'onUsageEvent met à jour state.usageGauge à chaque event');
  assert.ok(onUsage.includes('renderCtxGauge()'), 'onUsageEvent re-rend la jauge à chaque event');
  // filtre anti-course : un event d une AUTRE session est ignoré
  assert.ok(onUsage.includes('d.sessionId !== state.currentSessionId'), 'onUsageEvent filtre sur la session courante');
});

test('U3 UI — statique : routes U2 consommées par le dashboard et la jauge', () => {
  for (const frag of [
    "'/api/analytics/usage?days='",       // agrégats usage (dashboard)
    "'&group=profile'",                    // ventilation profil
    "'&group=agent'",                      // ventilation agent TOML
    "'&group=model'",                      // ventilation modèle
    "'/api/analytics/usage/runs?session='", // état initial de la jauge
    "'&limit=1'",                          // dernier run seulement
  ]) {
    assert.ok(appJs.includes(frag), 'app.js référence ' + frag);
  }
  // les 3 ventilations chargées en parallèle + rendu dashboard
  assert.ok(appJs.includes('function loadUsageDashboard'), 'loadUsageDashboard présent');
  assert.ok(appJs.includes('function renderUsageDashboard'), 'renderUsageDashboard présent');
  assert.ok(appJs.includes('function renderUsageGroups'), 'renderUsageGroups présent (tableaux + barres)');
  assert.ok(appJs.includes('function renderUsageDays'), 'renderUsageDays présent (historique par jour)');
  assert.ok(appJs.includes('function renderUsageTotals'), 'renderUsageTotals présent (tableau global)');
  assert.ok(appJs.includes('function usageBar'), 'usageBar présent (barres CSS vanilla)');
  assert.ok(/Promise\.all\(/.test(appJs.slice(appJs.indexOf('function loadUsageDashboard'), appJs.indexOf('function renderUsageDashboard'))), 'les 3 ventilations chargées en parallèle (Promise.all)');
  // branché sur le chargement de la vue analytics existante (additif)
  const loadAnalyticsSrc = appJs.slice(appJs.indexOf('async function loadAnalytics'), appJs.indexOf('function fmtTokens'));
  assert.ok(loadAnalyticsSrc.includes('loadUsageDashboard(days)'), 'loadAnalytics charge aussi le dashboard usage');
  assert.ok(loadAnalyticsSrc.includes("'/api/analytics/summary?days='"), 'loadAnalytics conserve le summary existant');
  // sélecteur de période 7/30/90 j existant toujours câblé
  assert.ok(html.includes('<option value="7" selected>7 jours</option>'), 'option 7 jours conservée');
  assert.ok(html.includes('<option value="30">30 jours</option>'), 'option 30 jours conservée');
  assert.ok(html.includes('<option value="90">90 jours</option>'), 'option 90 jours conservée');
  // libellés FR des nouvelles sections
  for (const label of ['Par profil', 'Par agent TOML', 'Par modèle', 'Historique par jour', 'Utilisation par run']) {
    assert.ok(html.includes(label), 'libellé FR « ' + label + ' » dans index.html');
  }
});

test('U3 UI — statique : règles métier dans le source (arrondi coût, anti division par zéro, clé inconnus)', () => {
  assert.ok(appJs.includes('function fmtUsd'), 'fmtUsd présent');
  assert.ok(appJs.includes('Math.round(n * 10000) / 10000'), 'arrondi à 4 décimales max (affichage uniquement)');
  assert.ok(appJs.includes('function formatCtxGauge'), 'formatCtxGauge présent');
  const fmtSrc = appJs.slice(appJs.indexOf('function formatCtxGauge'), appJs.indexOf('function renderCtxGauge'));
  assert.ok(fmtSrc.includes('size === null || size <= 0'), 'garde anti division par zéro (size null/<= 0 → sans pourcentage)');
  assert.ok(fmtSrc.includes("'Contexte : '"), 'libellé FR « Contexte : »');
  assert.ok(fmtSrc.includes("'Run : '"), 'libellé FR « Run : »');
  assert.ok(fmtSrc.includes("' · coût '"), 'libellé FR « coût »');
  assert.ok(appJs.includes("'inconnus'"), 'clé NULL affichée « inconnus » (repli)');
  assert.ok(appJs.includes('function fmtInt'), 'fmtInt présent (grands nombres lisibles)');
  assert.ok(appJs.includes('function usageBarPct'), 'usageBarPct présent (barres relatives au max)');
  // texte utilisateur inséré via textContent uniquement dans le nouveau code (aucun innerHTML)
  const u3src = appJs.slice(appJs.indexOf('U3 (CONTRACT-USAGE.md) — dashboard usage'), appJs.indexOf('v9 §48.3 — historique des exécutions cron'));
  assert.ok(u3src.length > 3000, 'section U3 présente dans app.js');
  assert.ok(!u3src.includes('innerHTML'), 'aucun innerHTML dans toute la section U3');
  assert.ok(u3src.includes('textContent'), 'textContent utilisé dans la section U3');
  assert.ok(u3src.includes('createElement') || u3src.includes("el('"), 'createElement/el() utilisés dans la section U3');
});

test('U3 UI — statique : compte innerHTML de app.js INCHANGÉ vs main + CSP/gestionnaires inline inchangés', () => {
  const countIn = (src) => ({
    lines: src.split('\n').filter((l) => l.includes('innerHTML')).length,
    occurrences: (src.match(/innerHTML/g) || []).length,
    assigns: (src.match(/\.innerHTML\s*=/g) || []).length,
  });
  const now = countIn(appJs);
  // référence = main (U1+U2 mergés) via git show ; repli : la garde classique « UN SEUL innerHTML »
  const git = spawnSync('git', ['show', 'main:public/app.js'], { cwd: ROOT, env: CLEAN_ENV, encoding: 'utf8' });
  if (git.status === 0 && git.stdout) {
    const main = countIn(git.stdout);
    assert.equal(now.lines, main.lines, `lignes contenant innerHTML inchangées vs main (${main.lines} → ${now.lines})`);
    assert.equal(now.occurrences, main.occurrences, `occurrences innerHTML inchangées vs main (${main.occurrences} → ${now.occurrences})`);
    assert.equal(now.assigns, main.assigns, `assignations innerHTML inchangées vs main (${main.assigns} → ${now.assigns})`);
  } else {
    assert.equal(now.assigns, 1, 'repli : toujours UN SEUL innerHTML dans app.js (renderMarkdown)');
  }
  assert.equal(now.assigns, 1, 'toujours UN SEUL innerHTML assigné dans app.js (renderMarkdown)');
  // aucun gestionnaire d'événements inline / aucun script inline / CSP inchangée
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'aucun gestionnaire inline dans index.html');
  assert.ok(!/\sstyle="/.test(html), 'aucun attribut style inline dans index.html');
  assert.ok(/<script type="module" src="\/app\.js"><\/script>/.test(html), 'script externe unique conservé');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[^<]/.test(html), 'aucun script inline');
  const cspNow = (html.match(/Content-Security-Policy[^>]*content="([^"]+)"/) || [])[1];
  const gitHtml = spawnSync('git', ['show', 'main:public/index.html'], { cwd: ROOT, env: CLEAN_ENV, encoding: 'utf8' });
  if (gitHtml.status === 0 && gitHtml.stdout) {
    const cspMain = (gitHtml.stdout.match(/Content-Security-Policy[^>]*content="([^"]+)"/) || [])[1];
    assert.ok(cspNow, 'meta CSP présente');
    assert.equal(cspNow, cspMain, 'CSP inchangée vs main');
  } else {
    assert.ok(cspNow && cspNow.includes("script-src 'self'"), 'CSP stricte conservée (repli)');
  }
  // zéro emoji dans les fichiers touchés (garde v9)
  const picto = /[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}]/u;
  assert.ok(!picto.test(html), 'aucun emoji dans index.html');
  assert.ok(!picto.test(appJs), 'aucun emoji dans app.js');
  assert.ok(!picto.test(css), 'aucun emoji dans style.css');
  // styles des nouveaux composants présents
  for (const sel of ['.ctx-gauge', '.ctx-gauge-item', '.usage-group', '.usage-bar', '.usage-bar-fill', 'table.usage-table']) {
    assert.ok(css.includes(sel), 'style ' + sel + ' présent dans style.css');
  }
});

/* ==================== Partie 2 — fonctions pures extraites du source réel (vm) ==================== */

// Extrait une fonction déclarée au niveau top de app.js (fin = première accolade seule en
// colonne 0) — les fonctions pures U3 n'ont aucun bloc interne non indenté.
function extractFunction(src, name) {
  const re = new RegExp('^function ' + name + '\\(', 'm');
  const m = re.exec(src);
  assert.ok(m, 'function ' + name + '() présente dans app.js');
  const rest = src.slice(m.index);
  const end = rest.indexOf('\n}\n');
  assert.ok(end > 0, 'fin de function ' + name + '() trouvée');
  return rest.slice(0, end + 3);
}

function loadPureUiFunctions() {
  const names = ['numOrNull', 'fmtInt', 'fmtUsd', 'usdLabel', 'usageBarPct', 'formatCtxGauge', 'usageEventToGauge', 'applyUsageRowToGauge'];
  const code = names.map((n) => extractFunction(appJs, n)).join('\n') +
    '\n;globalThis.__pure = { ' + names.join(', ') + ' };';
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'appjs-u3-pure-extract.js' });
  return sandbox.__pure;
}

const PURE = loadPureUiFunctions();

test('U3 UI — pur : fmtUsd arrondit le coût brut API à 4 décimales max (affichage uniquement)', () => {
  assert.equal(PURE.fmtUsd(0.30000000000000004), '0.3', 'float brut API → « 0.3 »');
  assert.equal(PURE.fmtUsd(0.123456), '0.1235', 'arrondi à 4 décimales');
  assert.equal(PURE.fmtUsd(2), '2', 'entier sans décimales superflues');
  assert.equal(PURE.fmtUsd(0), '0', 'zéro → « 0 »');
  assert.equal(PURE.fmtUsd(0.07), '0.07', '0.07 tel quel');
  assert.equal(PURE.fmtUsd(null), '—', 'null → « — » (inconnu)');
  assert.equal(PURE.fmtUsd(undefined), '—', 'undefined → « — »');
  assert.equal(PURE.fmtUsd('abc'), '—', 'non numérique → « — »');
  assert.equal(PURE.fmtUsd(NaN), '—', 'NaN → « — »');
  assert.equal(PURE.usdLabel(0.30000000000000004), '0.3 $', 'usdLabel avec devise');
  assert.equal(PURE.usdLabel(null), '—', 'usdLabel null → « — »');
});

test('U3 UI — pur : fmtInt / numOrNull / usageBarPct', () => {
  assert.equal(PURE.fmtInt(12000), '12 000', 'séparateur de milliers (espace)');
  assert.equal(PURE.fmtInt(999), '999');
  assert.equal(PURE.fmtInt(1000000), '1 000 000');
  assert.equal(PURE.fmtInt(0), '0');
  assert.equal(PURE.numOrNull(5), 5);
  assert.equal(PURE.numOrNull(null), null);
  assert.equal(PURE.numOrNull(NaN), null);
  assert.equal(PURE.numOrNull(Infinity), null);
  assert.equal(PURE.numOrNull('x'), null);
  assert.equal(PURE.usageBarPct(50, 200), 25, 'barre relative au max');
  assert.equal(PURE.usageBarPct(1, 3), 33.3, 'une décimale');
  assert.equal(PURE.usageBarPct(300, 200), 100, 'clampé à 100');
  assert.equal(PURE.usageBarPct(0, 200), 0, 'valeur nulle → barre vide');
  assert.equal(PURE.usageBarPct(null, 200), 0, 'inconnu → barre vide');
  assert.equal(PURE.usageBarPct(50, 0), 0, 'max nul → pas de division par zéro');
  assert.equal(PURE.usageBarPct(50, null), 0, 'max inconnu → barre vide');
});

test('U3 UI — pur : formatCtxGauge — libellés FR, pourcentage, anti division par zéro', () => {
  // cas nominal : contexte connu + taille connue → « X / Y tokens (Z %) »
  const full = PURE.formatCtxGauge({ contextUsed: 16000, contextSize: 128000, tokensTotal: 16500, costUsd: 0.07 });
  assert.equal(full.context, 'Contexte : 16 000 / 128 000 tokens (12.5 %)');
  assert.equal(full.run, 'Run : 16 500 tokens · coût 0.07 $');
  // coût brut non arrondi en entrée → arrondi à l'affichage (4 décimales max)
  const raw = PURE.formatCtxGauge({ contextUsed: 1, contextSize: 3, tokensTotal: 10, costUsd: 0.30000000000000004 });
  assert.equal(raw.context, 'Contexte : 1 / 3 tokens (33.3 %)');
  assert.equal(raw.run, 'Run : 10 tokens · coût 0.3 $');
  // context.size NULL/inconnu → tokens SANS pourcentage (pas de division par zéro)
  const noSize = PURE.formatCtxGauge({ contextUsed: 12000, contextSize: null, tokensTotal: 5000, costUsd: null });
  assert.equal(noSize.context, 'Contexte : 12 000 tokens', 'size null → pas de pourcentage');
  assert.ok(!noSize.context.includes('%'), 'aucun « % » quand size est inconnu');
  assert.equal(noSize.run, 'Run : 5 000 tokens · coût —');
  // size <= 0 → idem (garde anti division par zéro)
  const zeroSize = PURE.formatCtxGauge({ contextUsed: 12000, contextSize: 0, tokensTotal: null, costUsd: null });
  assert.equal(zeroSize.context, 'Contexte : 12 000 tokens', 'size 0 → pas de division par zéro');
  assert.equal(zeroSize.run, 'Run : — · coût —');
  // context.used inconnu → « — »
  const noUsed = PURE.formatCtxGauge({ contextUsed: null, contextSize: 128000, tokensTotal: null, costUsd: null });
  assert.equal(noUsed.context, 'Contexte : —');
  // tout inconnu
  const empty = PURE.formatCtxGauge({});
  assert.equal(empty.context, 'Contexte : —');
  assert.equal(empty.run, 'Run : — · coût —');
  // null/undefined en entrée ne jettent pas
  assert.doesNotThrow(() => PURE.formatCtxGauge(null));
  assert.doesNotThrow(() => PURE.formatCtxGauge(undefined));
});

test('U3 UI — pur : usageEventToGauge normalise le payload SSE impose (nombres/ids, null = inconnu)', () => {
  const payload = {
    sessionId: 's1', runId: 'r1',
    context: { used: 16000, size: 128000 },
    run: { tokens: { input: 13000, output: 3500, cacheRead: 2500, cacheWrite: null, reasoning: null, total: 16500 }, costUsd: 0.07 },
    ts: 1700000000000,
  };
  const g = PURE.usageEventToGauge(payload);
  assert.ok(g && g.visible === true && g.live === true, 'état de jauge visible + live');
  assert.equal(g.runId, 'r1');
  assert.equal(g.contextUsed, 16000);
  assert.equal(g.contextSize, 128000);
  assert.equal(g.tokensTotal, 16500);
  assert.equal(g.costUsd, 0.07);
  // champs absents/null → null (jamais NaN)
  const sparse = PURE.usageEventToGauge({ sessionId: 's1', runId: 'r1', context: { used: null, size: null }, run: { tokens: {}, costUsd: null } });
  assert.equal(sparse.contextUsed, null);
  assert.equal(sparse.contextSize, null);
  assert.equal(sparse.tokensTotal, null);
  assert.equal(sparse.costUsd, null);
  // entrées invalides → null (jamais de throw)
  assert.equal(PURE.usageEventToGauge(null), null);
  assert.equal(PURE.usageEventToGauge(undefined), null);
  assert.equal(PURE.usageEventToGauge('x'), null);
  assert.equal(PURE.usageEventToGauge(42), null);
});

test('U3 UI — pur : applyUsageRowToGauge recopie une ligne run U2 (état initial de la jauge)', () => {
  const row = {
    run_id: 'r1', started_at: '2026-12-20T10:00:00.000Z', finished_at: null, status: 'running',
    profile: null, agent: null, model: 'mistral-large-latest', source: 'web',
    tokens: { input: 13000, output: 3500, cacheRead: 2500, cacheWrite: null, reasoning: null, total: 16500 },
    costUsd: 0.07,
    context: { used: 16000, size: 128000 },
  };
  const g = { visible: true, live: false, runId: 'r1', contextUsed: null, contextSize: null, tokensTotal: null, costUsd: null };
  PURE.applyUsageRowToGauge(g, row);
  assert.equal(g.contextUsed, 16000);
  assert.equal(g.contextSize, 128000);
  assert.equal(g.tokensTotal, 16500);
  assert.equal(g.costUsd, 0.07);
  const f = PURE.formatCtxGauge(g);
  assert.equal(f.context, 'Contexte : 16 000 / 128 000 tokens (12.5 %)');
  assert.equal(f.run, 'Run : 16 500 tokens · coût 0.07 $');
  // ligne sans contexte (headless, contexte NULL documenté U1) → tokens sans pourcentage
  const g2 = { visible: true, live: false, runId: 'r2', contextUsed: null, contextSize: null, tokensTotal: null, costUsd: null };
  PURE.applyUsageRowToGauge(g2, { run_id: 'r2', tokens: { total: 42 }, costUsd: null, context: { used: null, size: null } });
  assert.equal(PURE.formatCtxGauge(g2).context, 'Contexte : —');
  assert.equal(PURE.formatCtxGauge(g2).run, 'Run : 42 tokens · coût —');
  // robustesse : entrées invalides ne jettent pas
  assert.doesNotThrow(() => PURE.applyUsageRowToGauge(null, row));
  assert.doesNotThrow(() => PURE.applyUsageRowToGauge(g, null));
});

/* ==================== Partie 3 — intégration HTTP/SSE (vrai server.js + faux vibe-acp) ==================== */

/* ---------- faux binaire vibe-acp : émet des usage_update (schéma courant used/size/cost{_meta})
 * pendant session/prompt + usage par tour dans la réponse prompt. --version OK. Aucun vrai run. */
function writeAcpStub(base) {
  const stub = path.join(base, 'fake-vibe-acp-u3ui');
  const lines = [
    '#!/usr/bin/node',
    'const readline = require("node:readline");',
    'if (process.argv[2] === "--version") { process.stdout.write("vibe-acp-u3ui-stub 1.0\\n"); process.exit(0); }',
    'const send = (o) => { try { process.stdout.write(JSON.stringify(o) + "\\n"); } catch { process.exit(0); } };',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("close", () => process.exit(0)); // stdin fermé (serveur tué) → on meurt',
    'const SESS = "acp-sess-u3ui";',
    'const upd = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: u } });',
    '// baseline au démarrage du run : contexte seul, PAS de cost ni _meta (cumul = 0)',
    'const baseline = () => upd({ sessionUpdate: "usage_update", used: 100, size: 128000 });',
    'const usage2 = () => upd({ sessionUpdate: "usage_update", used: 15000, size: 128000, cost: { amount: 0.05, currency: "USD" }, _meta: { steps: 2, promptTokens: 12000, completionTokens: 3000, cachedTokens: 2000, totalTokens: 15000 } });',
    'const usage3 = () => upd({ sessionUpdate: "usage_update", used: 16000, size: 128000, cost: { amount: 0.07, currency: "USD" }, _meta: { steps: 3, promptTokens: 13000, completionTokens: 3500, cachedTokens: 2500, totalTokens: 16500 } });',
    'const chunk = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESS, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } } });',
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.id === undefined) return; // notification entrante : ignorée',
    '  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });',
    '  switch (msg.method) {',
    '    case "initialize": reply({ protocolVersion: 1 }); break;',
    '    case "session/new": reply({ sessionId: SESS }); baseline(); break;',
    '    case "session/load": case "session/resume": reply({}); baseline(); break;',
    '    case "session/close": reply({}); break;',
    '    case "session/set_mode": case "session/set_config_option": reply({}); break;',
    '    case "session/prompt": {',
    '      chunk("réponse u3");',
    '      usage2();',
    '      usage3();',
    '      // Usage PAR TOUR ( = par run) dans la réponse prompt, alias camelCase sur le fil',
    '      reply({ stopReason: "end_turn", usage: { totalTokens: 16500, inputTokens: 13000, outputTokens: 3500, cachedReadTokens: 2500 } });',
    '      break;',
    '    }',
    '    default: send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });',
    '  }',
    '});',
    '',
  ];
  fs.writeFileSync(stub, lines.join('\n'), { mode: 0o755 });
  return stub;
}

// Faux binaire vibe headless (getVersion au boot — non utilisé en mode acp forcé)
function writeVibeStub(base) {
  const stub = path.join(base, 'fake-vibe-u3ui');
  fs.writeFileSync(stub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });
  return stub;
}

function makeEnv(base, extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

// Serveur booté en process fils DÉTACHÉ (groupe dédié) : le kill final tue serveur + faux vibe-acp.
async function bootServer(base, port, extraEnv) {
  const srv = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  srv.stdout.resume(); // drain : jamais de pipe pleine qui bloquerait le serveur
  srv.stderr.resume();
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      killServer(srv);
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ', port ' + port + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200 && srv.exitCode === null) return { srv, port };
      }
    } catch { /* pas encore prêt ou port squatté */ }
    if (Date.now() - t0 > 30000) {
      killServer(srv);
      throw new Error('serveur de test non démarré sur le port ' + port + ' (timeout 30 s)');
    }
    await sleep(150);
  }
}

function killServer(srv) {
  if (!srv) return;
  try { process.kill(-srv.pid, 'SIGKILL'); } catch { try { srv.kill('SIGKILL'); } catch {} }
}

async function bootServerRetry(base, extraEnv, { attempts = 8 } = {}) {
  let lastErr = null;
  const taken = new Set();
  for (let i = 0; i < attempts; i++) {
    let port = 22000 + Math.floor(Math.random() * 500); // plage 22000-22499 inutilisée par les autres suites
    while (taken.has(port)) port = 22000 + Math.floor(Math.random() * 500);
    taken.add(port);
    try {
      return await bootServer(base, port, extraEnv);
    } catch (e) {
      lastErr = e; // EADDRINUSE ou boot raté → on réessaie sur un autre port
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
}

/* ---------- client SSE minimal (fetch + reader), comme tests/fix-p5d-ui.test.js ---------- */
async function openSseStream(port, sid) {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sid)}/stream`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200, 'stream SSE ouvert (200)');
  assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'), 'content-type text/event-stream');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const events = [];   // { event, data } reçus (data = string brute)
  const waiters = [];  // { event, resolve }
  let buf = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          const ev = { event, data };
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].event === ev.event) { waiters[i].resolve(ev); waiters.splice(i, 1); }
          }
        }
      }
    } catch { /* stream fermé (serveur tué) : la boucle se termine */ }
  })();
  const waitEvent = (event, ms) => withTimeout(new Promise((resolve) => {
    const found = events.find((e) => e.event === event);
    if (found) return resolve(found);
    waiters.push({ event, resolve });
  }), ms, 'SSE event ' + event);
  return {
    events,
    waitEvent,
    close: async () => { try { await reader.cancel(); } catch {} try { await pump; } catch {} },
  };
}

test('U3 UI — intégration : events SSE usage reçus sur le stream session → handler UI (code réel extrait) mis à jour + état initial via runs?limit=1 + routes dashboard', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-u3ui-'))); // TMPDIR isolé
  let srv = null;
  let sse = null;
  try {
    fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
    const home = fs.realpathSync(fs.mkdirSync(path.join(base, 'home'), { recursive: true }) && path.join(base, 'home'));
    const acpStub = writeAcpStub(base);
    const vibeStub = writeVibeStub(base);
    const booted = await bootServerRetry(base, {
      VIBECODEWEB_VIBE_BIN: vibeStub,
      VIBECODEWEB_VIBE_MODE: 'acp',
      VIBECODEWEB_VIBE_ACP_BIN: acpStub,
      VIBECODEWEB_RUN_TIMEOUT_SEC: '600',
    });
    srv = booted.srv;
    const port = booted.port;
    const api = apiFn(port);

    // session de test (workdir dans ALLOWED_DIRS)
    const created = await api('POST', '/api/sessions', { workdir: home });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session.id;

    // stream SSE de la session, ouvert AVANT le message (comme le navigateur)
    sse = await openSseStream(port, sid);
    const hello = await sse.waitEvent('hello', 10000);
    assert.equal(JSON.parse(hello.data).sessionId, sid, 'hello SSE reçu');

    // message → le faux vibe-acp émet baseline + 2 usage_update + usage en réponse prompt
    const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'bonjour u3 ui' });
    assert.equal(send.status, 202, send.text);
    const runId = send.json && send.json.runId;
    assert.ok(runId, 'runId retourné');

    // 1. events 'usage' reçus sur le stream (au moins baseline + 2 updates + final = 4)
    await waitFor(() => sse.events.filter((e) => e.event === 'usage').length >= 4, 20000, 'au moins 4 events usage');
    await sse.waitEvent('status', 20000); // status terminal
    await sleep(200); // laisse arriver les derniers events
    const usageEvents = sse.events.filter((e) => e.event === 'usage');
    assert.ok(usageEvents.length >= 4, 'au moins 4 events usage (baseline + 2 updates + final) : ' + usageEvents.length);

    // 2. payload impose : nombres et ids UNIQUEMENT (jamais de contenu), clés exactes
    for (const ev of usageEvents) {
      const p = JSON.parse(ev.data);
      assert.deepEqual(Object.keys(p).sort(), ['context', 'run', 'runId', 'sessionId', 'ts'], 'clés imposées uniquement');
      assert.equal(p.sessionId, sid, 'payload.sessionId = session courante');
      assert.equal(p.runId, runId, 'payload.runId = run courant');
      assert.deepEqual(Object.keys(p.context).sort(), ['size', 'used']);
      assert.deepEqual(Object.keys(p.run).sort(), ['costUsd', 'tokens']);
      assert.deepEqual(Object.keys(p.run.tokens).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'reasoning', 'total']);
      assert.equal(typeof p.ts, 'number');
      const walk = (o) => {
        for (const [k, v] of Object.entries(o)) {
          if (v === null) continue;
          if (typeof v === 'object') { walk(v); continue; }
          if (k === 'sessionId' || k === 'runId') { assert.equal(typeof v, 'string'); continue; }
          assert.equal(typeof v, 'number', 'champ ' + k + ' = nombre (ou null), jamais de contenu : ' + JSON.stringify(v));
        }
      };
      walk(p);
    }

    // 3. ordering : le dernier 'usage' précède le 'status' final (constaté dans vibe-acp.js finish())
    const idxLastUsage = sse.events.map((e) => e.event).lastIndexOf('usage');
    const idxStatus = sse.events.map((e) => e.event).lastIndexOf('status');
    assert.ok(idxLastUsage > -1 && idxStatus > -1 && idxLastUsage < idxStatus, 'usage final broadcasté AVANT status');
    const statusEv = sse.events.filter((e) => e.event === 'status').pop();
    assert.equal(JSON.parse(statusEv.data).state, 'done', 'status final = done');

    // 4. HANDLER UI MIS À JOUR : le dernier payload réellement reçu passe par le VRAI code UI
    //    (usageEventToGauge + formatCtxGauge extraits de public/app.js) → libellés de jauge.
    const lastPayload = JSON.parse(usageEvents[usageEvents.length - 1].data);
    assert.equal(lastPayload.context.used, 16000, 'contexte final used');
    assert.equal(lastPayload.context.size, 128000, 'contexte final size');
    assert.equal(lastPayload.run.tokens.total, 16500, 'tokens total du run (usage par tour)');
    assert.equal(lastPayload.run.costUsd, 0.07, 'coût delta du run, tel quel');
    const gaugeState = PURE.usageEventToGauge(lastPayload);
    assert.ok(gaugeState && gaugeState.visible, 'usageEventToGauge → état visible');
    const labels = PURE.formatCtxGauge(gaugeState);
    assert.equal(labels.context, 'Contexte : 16 000 / 128 000 tokens (12.5 %)', 'jauge contexte mise à jour par le event reçu');
    assert.equal(labels.run, 'Run : 16 500 tokens · coût 0.07 $', 'compteur du run mis à jour (coût arrondi à l affichage)');
    // un event intermédiaire (usage2, used=15000) met aussi à jour la jauge à CHAQUE événement reçu
    const midEv = usageEvents.map((e) => JSON.parse(e.data)).find((p) => p.context && p.context.used === 15000);
    assert.ok(midEv, 'event intermédiaire (used=15000) reçu');
    const midLabels = PURE.formatCtxGauge(PURE.usageEventToGauge(midEv));
    assert.equal(midLabels.context, 'Contexte : 15 000 / 128 000 tokens (11.7 %)', 'event intermédiaire → jauge intermédiaire');
    assert.equal(midLabels.run, 'Run : 15 000 tokens · coût 0.05 $');

    // 5. ÉTAT INITIAL de la jauge : GET /api/analytics/usage/runs?session=<id>&limit=1 (route U2)
    //    → ligne du run → applyUsageRowToGauge (vrai code UI) → formatCtxGauge → mêmes libellés.
    const runs = await api('GET', `/api/analytics/usage/runs?session=${encodeURIComponent(sid)}&limit=1`);
    assert.equal(runs.status, 200, runs.text);
    assert.equal(runs.json.session, sid);
    assert.ok(Array.isArray(runs.json.runs) && runs.json.runs.length === 1, 'limit=1 → une seule ligne (la plus récente)');
    const row = runs.json.runs[0];
    assert.equal(row.run_id, runId, 'ligne du run courant');
    assert.equal(row.context.used, 16000);
    assert.equal(row.context.size, 128000);
    assert.equal(row.tokens.input, 13000);
    assert.equal(row.tokens.output, 3500);
    assert.equal(row.tokens.cacheRead, 2500);
    // sémantique U2 documentée : la table usage_runs n'a PAS de colonne total → l'API recompute
    // total = somme des 5 buckets (13000+3500+2500 = 19000 ; le cache ACP étant inclus dans
    // input, cette somme diffère du totalTokens de la source — limite documentée, interfaces
    // U1/U2 consommées telles quelles).
    assert.equal(row.tokens.total, 19000, 'total API = somme des buckets (sémantique U2)');
    assert.equal(row.costUsd, 0.07);
    const initState = { visible: true, live: false, runId: row.run_id, contextUsed: null, contextSize: null, tokensTotal: null, costUsd: null };
    PURE.applyUsageRowToGauge(initState, row);
    const initLabels = PURE.formatCtxGauge(initState);
    assert.equal(initLabels.context, 'Contexte : 16 000 / 128 000 tokens (12.5 %)', 'état initial via runs?limit=1 → contexte identique au live');
    assert.equal(initLabels.run, 'Run : 19 000 tokens · coût 0.07 $', 'état initial via runs?limit=1 → tokens = total API (somme des buckets U2)');
    // session inconnue → 404 (contrat U2, consommé tel quel par initCtxGauge)
    const unknown = await api('GET', '/api/analytics/usage/runs?session=session-inconnue-u3&limit=1');
    assert.equal(unknown.status, 404, 'session inconnue → 404');

    // 6. routes dashboard consommées par la vue : GET /api/analytics/usage?days=7&group=...
    for (const group of ['profile', 'agent', 'model']) {
      const agg = await api('GET', `/api/analytics/usage?days=7&group=${group}`);
      assert.equal(agg.status, 200, `group=${group} → 200 : ` + agg.text);
      const j = agg.json;
      assert.ok(Array.isArray(j.days) && j.days.length === 7, `group=${group} : série de 7 jours`);
      assert.ok(Array.isArray(j.groups), `group=${group} : groups présent`);
      assert.ok(j.totals && typeof j.totals === 'object', `group=${group} : totals présent`);
      assert.ok(j.totals.runs >= 1, `group=${group} : au moins le run de test agrégé`);
      assert.ok(j.totals.tokens && typeof j.totals.tokens.total === 'number', `group=${group} : tokens.total numérique`);
      assert.equal(typeof j.totals.costUsd, 'number', `group=${group} : costUsd numérique (brut, arrondi à l affichage côté UI)`);
      for (const d of j.days) {
        assert.deepEqual(Object.keys(d).sort(), ['costUsd', 'date', 'runs', 'tokens'], `group=${group} : forme d un jour`);
      }
      for (const g of j.groups) {
        assert.deepEqual(Object.keys(g).sort(), ['costUsd', 'key', 'runs', 'sessions', 'tokens'], `group=${group} : forme d un groupe`);
        assert.equal(typeof g.key, 'string', 'clé affichée telle quelle (« inconnus » si NULL)');
      }
    }
    // group invalide → 400 (contrat U2)
    const badGroup = await api('GET', '/api/analytics/usage?days=7&group=bogus');
    assert.equal(badGroup.status, 400, 'group invalide → 400');
  } finally {
    if (sse) { try { await sse.close(); } catch {} }
    killServer(srv); // kill du GROUPE de process (detached:true) : serveur + faux vibe-acp
    if (!process.env.VCW_KEEP_TMP) { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
    else console.log('TMP conservé:', base);
  }
});
