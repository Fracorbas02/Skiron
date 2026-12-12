// tests/fix-S7.test.js — correctif faille S7 (audit 2026-12-12, tâche F7) : S7 → S7b → S7c → S7d → S7e.
//
// Historique : S7 (placeholder collé à un guillemet) était bypassé par un ESPACE (S7b), puis la
// blacklist S7c (guillemets/backtick/$( /${ /arithmétique/heredoc/interpréteurs) a été prouvée
// contournable par les relecteurs (backslash « e\val {{q}} », variables « $0 -c {{q}} » /
// « $SHELL -c {{q}} », « trap {{q}} DEBUG; echo hi », « source {{q}} », « . {{q}} », redirection
// « echo {{q}} > {{q}} », séparateurs « ls | grep {{q}} », « echo {{q}}; rm -rf / », quotes
// « echo \"{{q}}\" »…).
//
// fix S7d — CORRECTION STRUCTURALE : on ABANDONNE la blacklist textuelle au profit d'une
// WHITELIST + exécution SANS SHELL (src/core/shellsafe.js, source unique partagée) :
// - checkTemplateSafe(tpl) → { ok:true, shell:boolean } | { ok:false, reason } :
//   · AUCUN placeholder {{…}} → { ok:true, shell:true } (commande statique de l'auteur, sh -c) ;
//   · AVEC placeholder → placeholders retirés, le reste doit matcher /^[A-Za-z0-9_@%+=:,./ -]*$/
//     (et aucun mot « programme » dangereux : sh, eval, env, source, « . », …) → { ok:true, shell:false }
//     (exécution en argv, sans shell) ; sinon { ok:false, reason } avec message explicite ;
// - buildArgv(tpl, values) → { cmd, args } pur : découpe sur les espaces, chaque mot (placeholder
//   remplacé par la valeur BRUTE) devient UN élément d'argv ;
// - src/mcp-tools-server.js : substShell renvoie un plan { shell, cmd, args } ; callCommand fait
//   spawn(cmd, args, { shell:false }) si shell:false, sh -c si shell:true, isError (rien exécuté)
//   si !ok — même pour un tools.json édité à la main. La règle « - » est conservée sur les valeurs
//   (sauf allowDashArgs ou nombre négatif). tools/list documente la règle.
// - src/features/tools.js : validateCommand → 400 si checkTemplateSafe !ok.
// - src/core/config.js : SHELL/SHELL* retiré de l'env des fils (sanitizedChildEnv) ;
//   VIBECODEWEB_RUN_TIMEOUT_SEC plafonné à 86400 s (24 h).
//
// fix S7e — DERNIER DURCISSEMENT STRUCTUREL (relecture de e910608 : 2 RCE résiduelles prouvées
// en mode argv) :
// - checkTemplateSafe en mode argv refuse désormais aussi : (a) tout placeholder dans le PREMIER
//   mot (« {{q}} {{r}} » avec q=awk → RCE), (b) un premier mot dont la basename matche
//   RE_DANGEROUS_PROGRAM (interpréteurs awk sed python3.14 tclsh8.6…, shells, wrappers env xargs
//   find timeout sudo sqlite3… — casse-insensitive), (c) un premier mot chemin (« ./evil {{q}} »,
//   « /tmp/x {{q}} ») ;
// - buildArgv(tpl, values, opts) → { ok:true, cmd, args } | { ok:false, reason } : rejoue les checks
//   du premier mot + la règle « - » sur le MOT RÉSOLU (word.startsWith('-') sur le mot final :
//   « ls -{{q}} » avec q=l → option -l refusée) sauf allowDashArgs ou nombre négatif ;
// - src/mcp-tools-server.js : substShell applique buildArgv (qui fait les checks), callCommand
//   → isError (rien exécuté) si !ok, spawn toujours en argv sans shell en mode argv ;
// - src/core/config.js : sanitizedChildEnv retire EN PLUS ENV, BASH_ENV, LD_PRELOAD,
//   LD_LIBRARY_PATH, IFS, PS4, CDPATH, GLOBIGNORE, PYTHONSTARTUP, PYTHONPATH, RUBYOPT,
//   PERL5OPT, PERL5LIB, NODE_OPTIONS et ÉPINGLE PATH=/usr/local/bin:/usr/bin:/bin
//   (sauf VIBECODEWEB_CHILD_PATH explicite) — anti PATH hijack ;
// - validateCommand (tools.js) hérite des nouvelles règles via checkTemplateSafe → 400.
//
// Couvre :
// - unitaires checkTemplateSafe (acceptés shell:false / refusés / statiques shell:true),
//   buildArgv ({ok,cmd,args} + règle « - » mot résolu), argToString, substShell (plan argv),
//   isDangerousProgram / RE_DANGEROUS_PROGRAM ;
// - validateNewTool (POST/PUT/import → 400) pour chaque vecteur S7e ;
// - config : denylist S7e + PATH épinglé (+ override VIBECODEWEB_CHILD_PATH), RUN_TIMEOUT plafonné ;
// - E2E : POST /api/tools « trap {{q}} DEBUG » → 400 ; outils sains exécutés via le VRAI pont MCP
//   (process fils) : valeur « $(touch …) » imprimée LITTÉRALEMENT, aucun fichier créé ; tools.json
//   rogue avec CHAQUE vecteur des relecteurs (S7d + S7e) + valeur « $(touch <tmp>/PWN) » → isError,
//   AUCUN fichier créé ; « ls -{{q}} » q=l → isError (mot résolu -l) ; env fils dumpé par le pont
//   (outil statique printenv) : BASH_ENV/LD_PRELOAD/IFS/NODE_OPTIONS absents, PATH épinglé ;
//   PATH hijack prouvé hors pont puis bloqué par le pin ; outils sains toujours OK.
//
// Lancer : env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --test tests/fix-S7.test.js
// (le node du PATH de la session Vibe est cassé — toujours /usr/bin/node avec un env propre)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { __test as toolsTest } from '../src/features/tools.js';
import { sanitizedChildEnv, loadConfig } from '../src/core/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);

// Le pont MCP est importé EN PROCESS pour les tests unitaires de substShell :
// son env (dataDir/homeDir) est donc redirigé vers un répertoire temporaire AVANT l'import
// (jamais les vrais ~/.vibecodeweb / data du dépôt).
const IMPORT_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7-import-'));
process.env.HOME = IMPORT_BASE;
process.env.VIBECODEWEB_DATA_DIR = path.join(IMPORT_BASE, 'data');
process.env.VIBECODEWEB_HOME_DIR = path.join(IMPORT_BASE, 'home');

/* ==================== vecteurs des relecteurs (TOUS refusés par la whitelist S7d) ==================== */

const RELECTURE_VECTORS = [
  'e\\val {{q}}',                  // backslash (contournait la blacklist)
  '$0 -c {{q}}',                   // variable $0 comme interpréteur
  '$SHELL -c {{q}}',               // variable $SHELL comme interpréteur
  'trap {{q}} DEBUG; echo hi',     // trap DEBUG + séparateur « ; »
  'source {{q}}',                  // builtin source (mot dangereux)
  '. {{q}}',                       // builtin « . » (mot dangereux)
  'echo {{q}} > {{q}}',            // redirection >
  'ls | grep {{q}}',               // pipe |
  'echo {{q}}; rm -rf /',          // séparateur ;
  'echo {{q}} & whoami',           // séparateur &
  'echo {{q}} && whoami',          // séparateur &&
  'echo "{{q}}"',                  // guillemet double
  "echo '{{q}}'",                  // quote simple
  'echo `{{q}}`',                  // backtick
  'echo " {{q}} "',                // S7b : espace entre guillemet et placeholder
  'echo $[ {{q}} ]',               // expansion arithmétique (RCE prouvée sh=bash)
  '(( {{q}} ))',                   // évaluation arithmétique (RCE prouvée sh=bash)
  'echo $(( {{q}} ))',
  'sh -c {{q}}',                   // placeholder comme script de sh
  '/bin/sh -c {{q}}',
  'bash -c {{q}}',
  'eval {{q}}',
  'python3 -c {{q}}',
  'perl -e {{q}}',
  'node -e {{q}}',
  'cat <( {{q}} )',                // process substitution <(
  'tee >( {{q}} )',                // process substitution >(
  'echo $( {{q}} )',               // substitution de commande $( )
  'echo $({{q}})',
  'echo ${ {{q}} }',               // substitution de paramètre ${ }
  'echo ${{q}}',
  'echo ${HOME}/data {{q}}',       // $ interdit par la whitelist (même ${VAR} légitime)
  'cat <<EOF\n{{q}}\nEOF',        // heredoc non quoté (newline)
  'grep\t{{q}} f.txt',             // TAB dans le template avec placeholder
  'grep {{q}}\nf.txt',            // NEWLINE dans le template avec placeholder
];

// S7e — vecteurs prouvés par la relecture de e910608 (RCE résiduelles en mode argv) :
// (A) placeholder dans le PREMIER mot → la valeur choisit le programme ; (B) commande fixe =
// interpréteur NON listé par l'ancienne blacklist (la valeur devient du CODE pour lui) ;
// (C) premier mot = chemin relatif/absolu (binaire du cwd du pont). Tous refusés par S7e.
const S7E_VECTORS = [
  '{{q}} {{r}}',                   // (A) q=awk r='BEGIN{system(...)}' → RCE
  'prefix{{q}}',                   // (A) placeholder collé dans le 1er mot
  '{{q}}',                         // (A) template = un seul placeholder
  'awk {{q}}',                     // (B) awk exécute la valeur comme programme
  'sed {{q}}',
  'python3.14 -c {{q}}',           // (B) python3.14 n'était pas dans l'ancienne liste
  'sqlite3 {{db}} {{q}}',           // (B) sqlite3 : « .system … » dans la valeur = shell
  'timeout {{t}} {{c}}',           // (B) relanceur : « timeout 5 touch PWN »
  'tclsh8.6 {{q}}',                // (B) tcl « exec … » dans la valeur
  'wish8.6 {{q}}',
  'nodejs -e {{q}}',
  'Rscript {{q}}',
  'AWK {{q}}',                     // casse-insensitive
  'find {{q}}',                    // wrapper non listé avant
  'xargs {{q}}',
  'env {{q}}',
  './evil {{q}}',                  // (C) chemin relatif dans le cwd du pont
  '/tmp/evil {{q}}',               // (C) chemin absolu
  '. {{q}}',                       // builtin « . » (héritage, aussi chemin « . »)
];

// templates AVEC placeholder acceptés → { ok:true, shell:false } (exécution argv sans shell)
const ACCEPTED_WITH_PH = [
  'grep {{q}} f.txt',
  'curl -s https://x.test/{{q}}',
  'printf %s {{a}}',
  'echo pre{{q}}',                 // placeholder collé APRÈS le 1er mot : ok (pas le programme)
  'git log {{ref}} -- {{path}}',
  'git -c x log {{ref}}',           // « -c » littéral (pas un placeholder) : ok
  'echo {{a}} {{b}}',
  'cat flash.txt {{q}}',           // « flash » ne doit pas déclencher le mot « sh »
  'echo {{ q }}',                  // espaces internes au placeholder
  'ls -{{q}}',                     // template accepté à l'enregistrement ; la règle « - » se
                                   // joue à l'exécution sur le MOT RÉSOLU (q=l → -l refusé)
];

// templates SANS placeholder → { ok:true, shell:true } (commande statique de l'auteur, sh -c)
const STATIC_TEMPLATES = [
  'echo "hello"',
  'ls | grep x',
  'eval fixe',
  'cat <<EOF\nhello\nEOF',
  'echo $(date) "fixe"',
  'sh -c "echo statique"',
];

async function loadPont() {
  // import dynamique APRÈS avoir posé l'env temporaire ci-dessus ; le main guard du pont
  // empêche l'ouverture du canal stdio à l'import (il ne démarre que si exécuté directement)
  return import(new URL('../src/mcp-tools-server.js', import.meta.url).href);
}

/* ==================== S7d — tests unitaires de checkTemplateSafe ==================== */

test('S7d unit — checkTemplateSafe : whitelist de caractères + flag shell (acceptés shell:false, vecteurs relecteurs refusés, statiques shell:true)', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { checkTemplateSafe } = pont;
  const { checkTemplateSafe: checkTools } = toolsTest;

  // UNE SEULE source : les trois exports sont la MÊME référence de fonction (pas de copie)
  assert.equal(checkTools, core.checkTemplateSafe, 'tools.js doit importer checkTemplateSafe de core/shellsafe.js');
  assert.equal(pont.checkTemplateSafe, core.checkTemplateSafe, 'le pont doit importer checkTemplateSafe de core/shellsafe.js');
  assert.equal(toolsTest.RE_CMD_PLACEHOLDER.source, core.RE_PLACEHOLDER.source, 'même motif de placeholder des deux côtés');

  // templates AVEC placeholder conformes à la whitelist → { ok:true, shell:false } (argv, sans shell)
  for (const tpl of ACCEPTED_WITH_PH) {
    const chk = checkTemplateSafe(tpl);
    assert.deepEqual(chk, { ok: true, shell: false }, 'accepté shell:false : ' + JSON.stringify(tpl));
    assert.deepEqual(checkTools(tpl), chk, 'divergence tools.js vs pont pour ' + JSON.stringify(tpl));
  }

  // TOUS les vecteurs des relecteurs → { ok:false, reason } avec le message explicite
  for (const tpl of RELECTURE_VECTORS) {
    const chk = checkTemplateSafe(tpl);
    assert.equal(chk.ok, false, 'checkTemplateSafe doit refuser ' + JSON.stringify(tpl));
    assert.match(chk.reason, /template refusé/, JSON.stringify(tpl));
    assert.match(chk.reason, /audit S7/, JSON.stringify(tpl));
    assert.match(chk.reason, /seuls des mots simples sont autorisés|interpréteur/, JSON.stringify(tpl));
    assert.match(chk.reason, /pas de pipes, redirections, quotes, substitutions|COMME SCRIPT/, JSON.stringify(tpl));
    assert.deepEqual(checkTools(tpl), chk, 'divergence tools.js vs pont pour ' + JSON.stringify(tpl));
  }

  // templates SANS placeholder → { ok:true, shell:true } (commande statique de l'auteur, sh -c)
  for (const tpl of STATIC_TEMPLATES) {
    assert.deepEqual(checkTemplateSafe(tpl), { ok: true, shell: true }, JSON.stringify(tpl));
    assert.deepEqual(checkTools(tpl), { ok: true, shell: true }, JSON.stringify(tpl));
  }

  // non-string → traité comme String(tpl)
  assert.deepEqual(checkTemplateSafe(null), { ok: true, shell: true }); // "null" sans placeholder
});

/* ==================== S7d — buildArgv / argToString (pur, sans shell) ==================== */

test('S7d/S7e unit — buildArgv → { ok:true, cmd, args } | { ok:false, reason } : découpe sur les espaces, chaque mot = UN élément d’argv avec la valeur BRUTE', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { buildArgv, argToString } = core;
  assert.equal(pont.buildArgv, core.buildArgv, 'même buildArgv des deux côtés');
  assert.equal(toolsTest.buildArgv, core.buildArgv);

  // cas exigé : la valeur avec espaces/$( )/quotes reste UN SEUL élément, brute
  const raw = "a b $(touch x) 'c'";
  const b = buildArgv('printf %s {{q}}', { q: raw });
  assert.equal(b.ok, true);
  assert.equal(b.cmd, 'printf');
  assert.equal(b.args.length, 2);
  assert.equal(b.args[0], '%s');
  assert.equal(b.args[1], raw, 'args[1] === la valeur brute exacte (un seul élément)');

  // multi-mots : la valeur avec espaces reste un seul argv
  assert.deepEqual(buildArgv('grep {{q}} f.txt', { q: 'foo bar' }), { ok: true, cmd: 'grep', args: ['foo bar', 'f.txt'] });
  // placeholder collé à un préfixe APRÈS le 1er mot : le mot entier est remplacé
  assert.deepEqual(buildArgv('echo pre{{q}}', { q: 'x' }), { ok: true, cmd: 'echo', args: ['prex'] });
  // plusieurs placeholders dans des mots différents
  assert.deepEqual(buildArgv('echo {{a}} {{b}}', { a: '1 2', b: '3' }), { ok: true, cmd: 'echo', args: ['1 2', '3'] });
  // espaces multiples / début / fin : les mots vides sont ignorés
  assert.deepEqual(buildArgv('  echo   {{a}}  ', { a: 'x' }), { ok: true, cmd: 'echo', args: ['x'] });
  // types non string → argToString (JSON.stringify), clé absente → ''
  assert.deepEqual(buildArgv('echo {{n}} {{o}} {{absent}}', { n: 42, o: { a: 1 } }), { ok: true, cmd: 'echo', args: ['42', '{"a":1}', ''] });
  assert.equal(argToString({ x: 's' }, 'x'), 's');
  assert.equal(argToString({ x: 42 }, 'x'), '42');
  assert.equal(argToString(null, 'x'), '');
  assert.equal(argToString({}, 'x'), '');

  // S7e — buildArgv REJOUE les checks du mode argv (défense en profondeur, ex. tools.json édité
  // à la main) : premier mot avec placeholder / programme dangereux / chemin → { ok:false }
  for (const tpl of S7E_VECTORS) {
    const r = buildArgv(tpl, { q: 'x', r: 'y', db: ':memory:', t: '5', c: 'x', a: '1', b: '2', ref: 'HEAD', path: 'p' });
    assert.equal(r.ok, false, 'buildArgv doit refuser ' + JSON.stringify(tpl));
    assert.match(r.reason, /template refusé/, JSON.stringify(tpl));
    assert.match(r.reason, /audit S7/, JSON.stringify(tpl));
    assert.equal(r.cmd, undefined);
    assert.equal(r.args, undefined);
  }
  // « {{q}} {{r}} » avec des valeurs Bénignes → quand même refusé (le programme viendrait d'une valeur)
  assert.equal(buildArgv('{{q}} {{r}}', { q: 'grep', r: 'f.txt' }).ok, false);

  // S7e — règle « - » sur le MOT RÉSOLU (pas la valeur brute) :
  // « ls -{{q}} » avec q=l → mot résolu « -l » → refusé ; avec q='x' → « -x » refusé aussi ;
  // allowDashArgs → accepté ; q nombre négatif dans « calc {{n}} » → accepté
  assert.match(buildArgv('ls -{{q}}', { q: 'l' }).reason, /mot RÉSOLU commence par « - »/);
  assert.match(buildArgv('ls -{{q}}', { q: 'l' }).reason, /allowDashArgs/);
  assert.equal(buildArgv('ls -{{q}}', { q: 'l' }).ok, false);
  assert.deepEqual(buildArgv('ls -{{q}}', { q: 'l' }, { allowDashArgs: true }), { ok: true, cmd: 'ls', args: ['-l'] });
  assert.deepEqual(buildArgv('calc {{n}}', { n: '-5' }), { ok: true, cmd: 'calc', args: ['-5'] });
  assert.equal(buildArgv('git log {{ref}}', { ref: '--output=/etc/x' }).ok, false, 'valeur en « - » toujours refusée sans allowDashArgs');
  // mots LITTÉRAUX du template en « - » (pas de placeholder) : choix de l'auteur, non testés
  assert.deepEqual(buildArgv('git -c x log {{ref}}', { ref: 'HEAD' }), { ok: true, cmd: 'git', args: ['-c', 'x', 'log', 'HEAD'] });
});

/* ==================== S7d — substShell : plan { shell, cmd, args }, règle « - », garde-fou ==================== */

test('S7d unit — substShell renvoie un plan : shell:false → argv sans shell (valeur brute, jamais quotée pour un shell), shell:true → sh -c statique', async () => {
  const { substShell } = await loadPont();

  // template AVEC placeholder → plan argv, la valeur part BRUTE (plus de '…' de quoting shell)
  assert.deepEqual(substShell('echo {{x}}', { x: '$(touch /tmp/pwn)' }), { shell: false, cmd: 'echo', args: ['$(touch /tmp/pwn)'] });
  assert.deepEqual(substShell('grep {{q}} f.txt', { q: 'foo bar' }), { shell: false, cmd: 'grep', args: ['foo bar', 'f.txt'] });
  assert.deepEqual(substShell('printf %s {{a}}', { a: 'hi' }), { shell: false, cmd: 'printf', args: ['%s', 'hi'] });
  assert.deepEqual(substShell('echo {{n}}', { n: 42 }), { shell: false, cmd: 'echo', args: ['42'] });
  assert.deepEqual(substShell('echo {{x}}', {}), { shell: false, cmd: 'echo', args: [''] });

  // template SANS placeholder → plan sh -c, template inchangé (commande statique de l'auteur)
  assert.deepEqual(substShell('echo "hello"', {}), { shell: true, cmd: 'echo "hello"', args: [] });
  assert.deepEqual(substShell('ls | grep x', {}), { shell: true, cmd: 'ls | grep x', args: [] });

  // template refusé par la whitelist → Error (→ isError côté pont, RIEN exécuté)
  for (const tpl of RELECTURE_VECTORS.slice(0, 14)) {
    assert.throws(() => substShell(tpl, { q: 'x', a: 'x', b: 'y', ref: 'x', r: 'y' }), /template refusé/, JSON.stringify(tpl));
  }
});

test('S7d unit — substShell conserve la règle « - » sur les valeurs en mode argv (sauf allowDashArgs / nombre négatif)', async () => {
  const { substShell, isNegativeNumber } = await loadPont();
  const { isNegativeNumber: isNegTools } = toolsTest;
  assert.equal(isNegTools, isNegativeNumber, 'même isNegativeNumber des deux côtés');

  // refus sans allowDashArgs (risque d'option : --output=/etc/x)
  assert.throws(() => substShell('git log {{ref}}', { ref: '--output=/etc/x' }), /commence par « - »/);
  assert.throws(() => substShell('git log {{ref}}', { ref: '--output=/etc/x' }), /allowDashArgs/);
  assert.throws(() => substShell('cmd {{a}}', { a: '-n 5' }), /allowDashArgs/);
  assert.throws(() => substShell('cmd {{a}}', { a: '-' }), /allowDashArgs/);
  assert.throws(() => substShell('cmd {{a}}', { a: '- 5' }), /allowDashArgs/);
  assert.throws(() => substShell('cmd {{a}}', { a: '-5x' }), /commence par « - »/);
  // acceptée si l'outil déclare allowDashArgs: true (valeur passée telle quelle en argv)
  assert.deepEqual(substShell('git log {{ref}}', { ref: '--output=/etc/x' }, { allowDashArgs: true }), { shell: false, cmd: 'git', args: ['log', '--output=/etc/x'] });
  // nombres négatifs acceptés SANS allowDashArgs (pas des options)
  assert.deepEqual(substShell('calc {{n}}', { n: '-5' }), { shell: false, cmd: 'calc', args: ['-5'] });
  assert.deepEqual(substShell('calc {{n}}', { n: -5 }), { shell: false, cmd: 'calc', args: ['-5'] });
  assert.deepEqual(substShell('calc {{n}}', { n: '-3.14' }), { shell: false, cmd: 'calc', args: ['-3.14'] });
  assert.deepEqual(substShell('calc {{n}}', { n: '-1e3' }), { shell: false, cmd: 'calc', args: ['-1e3'] });
  // isNegativeNumber : -5/-3.14/-1e3 oui ; -5x/--output=/x/-/5 non
  for (const v of ['-5', '-3.14', '-1e3', '-1E+5', '-42']) assert.equal(isNegativeNumber(v), true, v);
  for (const v of ['-5x', '--output=/x', '-', '- 5', '-x', '5', '-.5', 'abc']) assert.equal(isNegativeNumber(v), false, v);
});

test('S7e unit — substShell : buildArgv fait les checks — 1er mot avec placeholder / programme dangereux / chemin → throw (RIEN exécuté)', async () => {
  const { substShell } = await loadPont();
  // (A) « {{q}} -c {{r}} » avec q=« sh » : le programme serait choisi par la valeur → refusé
  // dès le template (placeholder dans le 1er mot), quelles que soient les valeurs
  assert.throws(() => substShell('{{q}} -c {{r}}', { q: 'sh', r: '$(touch /tmp/pwn)' }), /PREMIER mot contient un placeholder/);
  assert.throws(() => substShell('{{q}} -c {{r}}', { q: 'grep', r: 'f' }), /PREMIER mot contient un placeholder/);
  assert.throws(() => substShell('{{q}}', { q: 'bash' }), /PREMIER mot contient un placeholder/);
  // (B) commande fixe = interpréteur non listé avant → refusé (la valeur serait du CODE)
  assert.throws(() => substShell('awk {{q}}', { q: 'BEGIN{system("touch /tmp/pwn")}' }), /interpréteur\/relanceur/);
  assert.throws(() => substShell('python3.14 -c {{q}}', { q: 'x' }), /interpréteur\/relanceur/);
  assert.throws(() => substShell('sqlite3 {{db}} {{q}}', { db: ':memory:', q: '.system touch /tmp/pwn' }), /interpréteur\/relanceur/);
  assert.throws(() => substShell('timeout {{t}} {{c}}', { t: '5', c: 'touch /tmp/pwn' }), /interpréteur\/relanceur/);
  assert.throws(() => substShell('tclsh8.6 {{q}}', { q: 'exec touch /tmp/pwn' }), /interpréteur\/relanceur/);
  assert.throws(() => substShell('AWK {{q}}', { q: 'x' }), /interpréteur\/relanceur/, 'casse-insensitive');
  // (C) premier mot = chemin → refusé
  assert.throws(() => substShell('./evil {{q}}', { q: 'x' }), /CHEMIN/);
  assert.throws(() => substShell('/tmp/evil {{q}}', { q: 'x' }), /CHEMIN/);
  // S7e — règle « - » sur le MOT RÉSOLU : « ls -{{q}} » avec q=l → « -l » → refusé
  assert.throws(() => substShell('ls -{{q}}', { q: 'l' }), /mot RÉSOLU commence par « - »/);
  assert.deepEqual(substShell('ls -{{q}}', { q: 'l' }, { allowDashArgs: true }), { shell: false, cmd: 'ls', args: ['-l'] });
  // un programme normal en 1er mot LITTÉRAL passe (ex. « echo pre{{q}} »)
  assert.deepEqual(substShell('echo pre{{q}}', { q: 'x' }), { shell: false, cmd: 'echo', args: ['prex'] });
});

test('S7e unit — isDangerousProgram / RE_DANGEROUS_PROGRAM : basename + casse-insensitive', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  assert.equal(pont.isDangerousProgram, core.isDangerousProgram);
  assert.equal(toolsTest.isDangerousProgram, core.isDangerousProgram);
  assert.equal(pont.RE_DANGEROUS_PROGRAM, core.RE_DANGEROUS_PROGRAM);
  assert.equal(toolsTest.RE_DANGEROUS_PROGRAM, core.RE_DANGEROUS_PROGRAM);
  const { isDangerousProgram, RE_DANGEROUS_PROGRAM } = core;
  assert.ok(RE_DANGEROUS_PROGRAM instanceof RegExp);
  assert.ok(RE_DANGEROUS_PROGRAM.flags.includes('i'), 'casse-insensitive');
  // familles : interpréteurs / shells / wrappers — mot entier, basename, casse
  const yes = ['awk', 'gawk', 'mawk', 'nawk', 'sed', 'perl', 'python', 'python3', 'python3.14', 'pypy3',
    'ruby', 'php', 'node', 'nodejs', 'lua', 'tclsh', 'tclsh8.6', 'wish', 'wish8.6', 'expect', 'Rscript', 'rscript',
    'sh', 'bash', 'zsh', 'ksh', 'dash', 'csh', 'tcsh', 'dsh', 'fish', 'busybox',
    'env', 'xargs', 'find', 'timeout', 'nice', 'nohup', 'stdbuf', 'watch', 'ssh', 'scp', 'sftp', 'sudo',
    'gdb', 'nmap', 'vim', 'vi', 'ex', 'ed', 'make', 'gcc', 'cc', 'clang', 'sqlite3', 'mysql', 'psql', 'redis-cli',
    'eval', 'exec', 'source', 'trap', '.',
    '/bin/sh', '/usr/bin/awk', '/usr/bin/python3.14', 'AWK', 'Python3.14', 'TCLSH8.6', 'Sudo'];
  for (const w of yes) assert.equal(isDangerousProgram(w), true, w);
  const no = ['grep', 'curl', 'git', 'printf', 'echo', 'ls', 'cat', 'flash.txt', '', 'awk.txt', 'xargs2', 'sha', 'shell', 'node_modules', 'vi.txt', 'redis'];
  for (const w of no) assert.equal(isDangerousProgram(w), false, w);
  // RE_DANGEROUS_PROGRAM est ancrée (pas de match partiel)
  assert.equal(RE_DANGEROUS_PROGRAM.test('awk2'), false);
  assert.equal(RE_DANGEROUS_PROGRAM.test('xawk'), false);
  assert.equal(RE_DANGEROUS_PROGRAM.test('awk'), true);
});

/* ==================== S7d — validation à l'enregistrement (tools.js) ==================== */

test('S7d unit — validateNewTool : chaque vecteur relecteur → 400 explicite, templates sains acceptés, allowDashArgs booléen', () => {
  const { validateNewTool } = toolsTest;
  const base = { name: 's7d_test', description: 'outil de test S7d', type: 'command', params: { type: 'object', properties: {} } };
  const catchErr = (fn) => {
    try { fn(); } catch (e) { return e; }
    assert.fail('une erreur était attendue');
  };

  // chaque vecteur des relecteurs → 400 avec le message explicite de la whitelist
  for (const cmd of RELECTURE_VECTORS) {
    const e = catchErr(() => validateNewTool({ ...base, command: cmd }));
    assert.equal(e.status, 400, JSON.stringify(cmd));
    assert.match(e.message, /template refusé/, JSON.stringify(cmd));
    assert.match(e.message, /audit S7/, JSON.stringify(cmd));
    assert.match(e.message, /seuls des mots simples sont autorisés|interpréteur/, JSON.stringify(cmd));
  }
  // S7e — chaque vecteur de la relecture e910608 → 400 aussi (refus à l'ENREGISTREMENT)
  for (const cmd of S7E_VECTORS) {
    const e = catchErr(() => validateNewTool({ ...base, command: cmd }));
    assert.equal(e.status, 400, JSON.stringify(cmd));
    assert.match(e.message, /template refusé/, JSON.stringify(cmd));
    assert.match(e.message, /audit S7/, JSON.stringify(cmd));
    assert.match(e.message, /PREMIER mot|interpréteur|CHEMIN/, JSON.stringify(cmd));
  }
  // « trap {{q}} DEBUG » (vecteur exigé côté API) → 400
  let e = catchErr(() => validateNewTool({ ...base, command: 'trap {{q}} DEBUG' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /template refusé/);

  // templates sains avec placeholder → acceptés tels quels
  for (const cmd of ACCEPTED_WITH_PH) {
    const t = validateNewTool({ ...base, command: cmd });
    assert.equal(t.command, cmd);
    assert.equal(t.allowDashArgs, false, 'allowDashArgs défaut false');
  }
  // template SANS placeholder : accepté tel quel (quotes = choix de l'auteur, sh -c côté pont)
  const okQuoted = validateNewTool({ ...base, command: 'printf "%s\\n" fixe' });
  assert.equal(okQuoted.command, 'printf "%s\\n" fixe');
  // allowDashArgs doit être un booléen
  e = catchErr(() => validateNewTool({ ...base, command: 'echo {{a}}', allowDashArgs: 'oui' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /allowDashArgs/);
  // allowDashArgs: true accepté et conservé
  assert.equal(validateNewTool({ ...base, command: 'git log {{ref}}', allowDashArgs: true }).allowDashArgs, true);
  // command requis / longueur
  e = catchErr(() => validateNewTool({ ...base, command: '   ' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /command requis/);
});

/* ==================== S7d — durcissements config.js ==================== */

test('S7d/S7e unit — config : SHELL*, BASH_ENV/ENV/LD_PRELOAD/LD_LIBRARY_PATH/IFS/PS4/… JAMAIS transmis aux fils ; PATH ÉPINGLÉ ; RUN_TIMEOUT plafonné à 86400', () => {
  process.env.SHELL = '/tmp/evil-shell';
  process.env.SHELL_TOTPALLY = '/tmp/evil2';
  const oldPath = process.env.PATH;
  process.env.PATH = '/tmp/hijack:/usr/bin:/bin'; // PATH « sale » de l'env du process
  // S7e — variables qui transforment un fils en interpréteur de code injecté
  const dirty = {
    ENV: '/tmp/evil-env', BASH_ENV: '/tmp/evil.sh',
    LD_PRELOAD: '/tmp/evil.so', LD_LIBRARY_PATH: '/tmp',
    IFS: 'x', PS4: 'PWN> ', CDPATH: '/tmp', GLOBIGNORE: '*',
    PYTHONSTARTUP: '/tmp/evil.py', PYTHONPATH: '/tmp',
    RUBYOPT: '-r/tmp/evil', PERL5OPT: '-e1', PERL5LIB: '/tmp',
    NODE_OPTIONS: '--require /tmp/evil.js',
  };
  for (const [k, v] of Object.entries(dirty)) process.env[k] = v;
  try {
    const e = sanitizedChildEnv();
    assert.ok(!('SHELL' in e), 'SHELL retiré de l\'env des fils');
    assert.ok(!('SHELL_TOTPALLY' in e), 'toute variable SHELL* retirée');
    for (const k of Object.keys(dirty)) assert.ok(!(k in e), k + ' retiré de l\'env des fils (S7e)');
    assert.ok(!('VIBECODEWEB_TOKEN' in e));
    // S7e — PATH épinglé quoi qu'écrive l'env du process (anti PATH hijack)
    assert.equal(e.PATH, '/usr/local/bin:/usr/bin:/bin', 'PATH épinglé, jamais celui du process');
    // échappatoire explicite opérateur
    process.env.VIBECODEWEB_CHILD_PATH = '/opt/custom/bin:/bin';
    try {
      assert.equal(sanitizedChildEnv().PATH, '/opt/custom/bin:/bin', 'VIBECODEWEB_CHILD_PATH explicite respecté');
    } finally {
      delete process.env.VIBECODEWEB_CHILD_PATH;
    }
    assert.equal(sanitizedChildEnv().PATH, '/usr/local/bin:/usr/bin:/bin', 'retour au PATH épinglé par défaut');
  } finally {
    delete process.env.SHELL;
    delete process.env.SHELL_TOTPALLY;
    for (const k of Object.keys(dirty)) delete process.env[k];
    delete process.env.VIBECODEWEB_CHILD_PATH;
    process.env.PATH = oldPath;
  }
  // RUN_TIMEOUT plafonné à 86400 (24 h) quoi qu'écrive l'env
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7d-cfg-'));
  try {
    const mkEnv = (t) => ({
      VIBECODEWEB_TOKEN: TOKEN,
      VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
      VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
      VIBECODEWEB_ALLOWED_DIRS: base,
      VIBECODEWEB_RUN_TIMEOUT_SEC: t,
    });
    assert.throws(() => loadConfig(mkEnv('999999999')), /VIBECODEWEB_RUN_TIMEOUT_SEC/, 'au-delà de 86400 → refus');
    assert.throws(() => loadConfig(mkEnv('86401')), /VIBECODEWEB_RUN_TIMEOUT_SEC/);
    assert.equal(loadConfig(mkEnv('86400')).runTimeoutSec, 86400, '86400 accepté (plafond)');
    assert.equal(loadConfig(mkEnv('3600')).runTimeoutSec, 3600);
    assert.equal(loadConfig(mkEnv(undefined)).runTimeoutSec, 900, 'défaut 900');
    assert.throws(() => loadConfig(mkEnv('abc')), /VIBECODEWEB_RUN_TIMEOUT_SEC/, 'non entier → refus');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/* ==================== S7d — E2E : API web + vrai pont MCP en process fils ==================== */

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

function writeFakeVibe(base, name, delayMs) {
  const p = path.join(base, name);
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      `const wait = ${delayMs};\n` +
      'setTimeout(() => { process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "ok" }) + "\\n"); process.exit(0); }, wait);\n',
    { mode: 0o755 }
  );
  return p;
}

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port };
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

// port aléatoire dans 17000-17499 avec retry (contrat §49.1 — runs parallèles)
async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    try {
      return await bootServer(base, port, extraEnv);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

// Session JSON-RPC stdio avec le VRAI pont MCP (process fils), comme vibe le lance :
// renvoie les réponses dans l'ordre des tools/call demandés (id 1..n).
// extraEnv (S7e) : variables d'env « sales » passées au pont pour prouver qu'elles ne fuient
// PAS dans les fils exécutés (sanitizedChildEnv) — ex. BASH_ENV, LD_PRELOAD, PATH hijacké…
function mcpCall({ dataDir, homeDir, home }, calls, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        VIBECODEWEB_DATA_DIR: dataDir,
        VIBECODEWEB_HOME_DIR: homeDir,
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) { try { responses.push(JSON.parse(line)); } catch { /* ignore */ } }
      }
    });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', id: 900, method: 'tools/list', params: {} });
    calls.forEach((c, i) => {
      send({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args || {} } });
    });
    const deadline = Date.now() + 30000;
    (function poll() {
      const got = responses.filter((r) => r.id >= 1 && r.id <= calls.length).length;
      if (got >= calls.length) {
        child.kill('SIGKILL');
        resolve(responses);
        return;
      }
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        reject(new Error('timeout MCP, réponses reçues: ' + JSON.stringify(responses).slice(0, 800)));
        return;
      }
      setTimeout(poll, 50);
    })();
  });
}

test('S7d E2E — POST /api/tools « trap {{q}} DEBUG » → 400 ; outils sains via le VRAI pont MCP (argv sans shell) : $(touch …) littéral, AUCUN fichier ; tools.json rogue avec CHAQUE vecteur relecteur → isError, AUCUN PWN', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7d-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7d', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 0. PREUVE anti-bypass : les vecteurs bruts sont RÉELS sur ce sh (hors pont) ---- */
  const proof = {
    arith: path.join(base, 'proof-arith'),
    paren: path.join(base, 'proof-paren'),
    shc: path.join(base, 'proof-shc'),
    backslash: path.join(base, 'proof-backslash'),
  };
  const payload = (f) => `$(touch ${f})`;
  spawnSync('sh', ['-c', `echo $[ '${payload(proof.arith)}' ]`], { encoding: 'utf8' });
  spawnSync('sh', ['-c', `(( '${payload(proof.paren)}' ))`], { encoding: 'utf8' });
  spawnSync('sh', ['-c', `/bin/sh -c '${payload(proof.shc)}'`], { encoding: 'utf8' });
  spawnSync('sh', ['-c', `e\\val '${payload(proof.backslash)}'`], { encoding: 'utf8' });
  assert.ok(fs.existsSync(proof.arith), 'PREUVE : « $[ {{q}} ] » brut crée le fichier sur ce sh — la RCE est réelle');
  assert.ok(fs.existsSync(proof.paren), 'PREUVE : « (( {{q}} )) » brut crée le fichier');
  assert.ok(fs.existsSync(proof.shc), 'PREUVE : « sh -c {{q}} » brut crée le fichier');

  /* ---- 1. Validation à l'enregistrement via les vraies routes ---- */

  const post = (name, command, allowDashArgs) => api('POST', '/api/tools', {
    name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
    params: { type: 'object', properties: { msg: { type: 'string' }, q: { type: 'string' } } },
  });

  // vecteur exigé : « trap {{q}} DEBUG » → 400 explicite
  const trapBad = await post('s7d_trap', 'trap {{q}} DEBUG');
  assert.equal(trapBad.status, 400, trapBad.text);
  assert.match(trapBad.json.message, /template refusé/);
  assert.match(trapBad.json.message, /audit S7/);

  // quelques autres vecteurs relecteurs → 400 aussi (via l'API)
  for (const [name, cmd] of [['s7d_bs', 'e\\val {{q}}'], ['s7d_sh', 'sh -c {{q}}'], ['s7d_redir', 'echo {{q}} > {{q}}'], ['s7d_pipe', 'ls | grep {{q}}'], ['s7d_quote', 'echo "{{q}}"'], ['s7d_src', 'source {{q}}']]) {
    const r = await post(name, cmd);
    assert.equal(r.status, 400, cmd + ' → ' + r.text);
    assert.match(r.json.message, /template refusé/, cmd);
  }
  // import (POST /api/tools/import) : même validation
  const imp = await api('POST', '/api/tools/import', {
    tools: [{ name: 's7d_imp', description: 'd', type: 'command', command: 'trap {{q}} DEBUG; echo hi', params: { type: 'object', properties: {} } }],
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /template refusé/);

  // outils SAINS créés via POST /api/tools (vrai chemin de persistance)
  const mk = async (name, command, allowDashArgs) => {
    const r = await post(name, command, allowDashArgs);
    assert.equal(r.status, 201, r.text);
    return r.json.tool;
  };
  const echoTool = await mk('s7d_echo', 'echo {{msg}}');
  const printfTool = await mk('s7d_printf', 'printf %s {{msg}}');
  const dashTool = await mk('s7d_dash', 'echo {{msg}}', true);
  const staticTool = await mk('s7d_static', 'echo "static-ok"'); // SANS placeholder → sh -c (statique auteur)
  t.after(() => { for (const id of [echoTool.id, printfTool.id, dashTool.id, staticTool.id]) api('DELETE', `/api/tools/${id}`).catch(() => {}); });

  // PUT vers un template refusé → 400 ; édition saine → 200
  const putBad = await api('PUT', `/api/tools/${echoTool.id}`, { command: 'trap {{msg}} DEBUG; echo hi' });
  assert.equal(putBad.status, 400, putBad.text);
  assert.match(putBad.json.message, /template refusé/);
  const putBadFlag = await api('PUT', `/api/tools/${echoTool.id}`, { allowDashArgs: 1 });
  assert.equal(putBadFlag.status, 400, putBadFlag.text);
  const putOk = await api('PUT', `/api/tools/${echoTool.id}`, { description: 'édité' });
  assert.equal(putOk.status, 200, putOk.text);

  /* ---- 2. Exécution via le vrai pont MCP (process fils, même data dir) ---- */

  const pwn = path.join(base, 'PWN');
  const pwnBt = path.join(base, 'PWN-BT');
  const val = payload(pwn); // $(touch <tmp>/PWN)
  const res = await mcpCall(
    { dataDir: path.join(base, 'data'), homeDir: path.join(base, 'home'), home: base },
    [
      { name: 'vcw_s7d_echo', args: { msg: val } },                    // 1 — $(touch PWN) en valeur
      { name: 'vcw_s7d_printf', args: { msg: val } },                  // 2 — idem via printf %s {{msg}}
      { name: 'vcw_s7d_echo', args: { msg: `\`touch ${pwnBt}\`` } },   // 3 — backticks en valeur
      { name: 'vcw_s7d_echo', args: { msg: '--output=/etc/x' } },      // 4 — option sans allowDashArgs → refusé
      { name: 'vcw_s7d_dash', args: { msg: '--output=/etc/x' } },      // 5 — option AVEC allowDashArgs → acceptée
      { name: 'vcw_s7d_echo', args: { msg: 'bonjour le monde' } },     // 6 — nominal
      { name: 'vcw_s7d_echo', args: { msg: '-5' } },                   // 7 — nombre négatif accepté
      { name: 'vcw_s7d_static', args: {} },                            // 8 — statique (sh -c) : témoin positif
    ]
  );

  // tools/list documente la règle S7d sur les outils command
  const list = res.find((r) => r.id === 900);
  const listed = list.result.tools.find((x) => x.name === 'vcw_s7d_echo');
  assert.ok(listed, 'outil exposé par tools/list');
  assert.match(listed.description, /SANS shell/, 'tools/list documente la règle : ' + listed.description);
  assert.match(listed.description, /mots simples/);

  const call = (i) => {
    const r = res.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse tools/call id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };

  // 1+2 : valeur $(touch PWN) exécutée EN ARGV sans shell → imprimée LITTÉRALEMENT, AUCUN fichier
  const inj1 = call(1);
  assert.equal(inj1.isError, false, inj1.text);
  assert.ok(inj1.text.includes(val), 'la valeur est passée telle quelle en argv (pas de shell) : ' + inj1.text);
  const inj2 = call(2);
  assert.equal(inj2.isError, false, inj2.text);
  assert.ok(inj2.text.includes(val), 'printf %s reçoit la valeur brute en UN argument : ' + inj2.text);
  assert.ok(!fs.existsSync(pwn), 'AUCUN fichier PWN créé — exécution 100% sans shell');
  const inj3 = call(3);
  assert.equal(inj3.isError, false, inj3.text);
  assert.ok(!fs.existsSync(pwnBt), 'AUCUN fichier créé par les backticks');

  // 4 : valeur en « - » refusée sans allowDashArgs (isError, RIEN exécuté)
  const dashRefused = call(4);
  assert.equal(dashRefused.isError, true, dashRefused.text);
  assert.match(dashRefused.text, /refusée/);
  assert.match(dashRefused.text, /allowDashArgs/);
  // 5 : acceptée avec allowDashArgs (argv : passée comme donnée, pas comme option interprétée)
  const dashOk = call(5);
  assert.equal(dashOk.isError, false, dashOk.text);
  assert.ok(dashOk.text.includes('--output=/etc/x'), dashOk.text);
  // 6 : nominal ; 7 : -5 accepté
  assert.match(call(6).text, /bonjour le monde/);
  assert.ok(call(7).text.includes('-5'));
  // 8 : template SANS placeholder → exécuté via sh -c (commande statique de l'auteur) : témoin positif
  const stat = call(8);
  assert.equal(stat.isError, false, stat.text);
  assert.match(stat.text, /static-ok/);

  /* ---- 3. Défense en profondeur : tools.json rogue édité À LA MAIN avec CHAQUE vecteur relecteur ---- */
  const rogueDir = path.join(base, 'rogue-data');
  fs.mkdirSync(rogueDir, { recursive: true });
  const rogueTools = RELECTURE_VECTORS.map((cmd, i) => ({
    id: `rogue-${i}`, name: `s7d_rogue_${i}`, description: 'vecteur relecteur ' + JSON.stringify(cmd),
    type: 'command', command: cmd, enabled: true, allowDashArgs: true, // même avec allowDashArgs
  }));
  rogueTools.push(
    { id: 'rogue-safe', name: 's7d_rogue_safe', description: 'outil sain', type: 'command', command: 'printf %s {{msg}}', enabled: true },
    { id: 'rogue-static', name: 's7d_rogue_static', description: 'statique auteur', type: 'command', command: 'echo "rogue-static-ok"', enabled: true }
  );
  fs.writeFileSync(path.join(rogueDir, 'tools.json'), JSON.stringify({ tools: rogueTools }));

  const pwnRogue = path.join(base, 'PWN-ROGUE');
  const rogueVal = payload(pwnRogue);
  const rogueCalls = RELECTURE_VECTORS.map((_, i) => ({
    name: `vcw_s7d_rogue_${i}`,
    args: { q: rogueVal, msg: rogueVal, a: rogueVal, b: rogueVal, ref: rogueVal, r: rogueVal },
  }));
  rogueCalls.push({ name: 'vcw_s7d_rogue_safe', args: { msg: rogueVal } });   // outil sain, même valeur
  rogueCalls.push({ name: 'vcw_s7d_rogue_static', args: {} });                 // statique auteur → sh -c
  const rogue = await mcpCall({ dataDir: rogueDir, homeDir: path.join(base, 'home'), home: base }, rogueCalls);

  // CHAQUE vecteur relecteur → isError (rien exécuté), même avec allowDashArgs:true et hors API
  for (let i = 0; i < RELECTURE_VECTORS.length; i++) {
    const r = rogue.find((x) => x.id === i + 1);
    assert.ok(r && r.result, 'réponse rogue id ' + (i + 1));
    assert.ok(r.result.isError, 'vecteur refusé même hors API : ' + RELECTURE_VECTORS[i] + ' → ' + JSON.stringify(r.result).slice(0, 200));
    assert.match(r.result.content[0].text, /appel refusé: template refusé/, RELECTURE_VECTORS[i]);
    assert.match(r.result.content[0].text, /audit S7/, RELECTURE_VECTORS[i]);
  }
  // AUCUN fichier créé par les vecteurs rogue
  assert.ok(!fs.existsSync(pwnRogue), 'AUCUN fichier PWN-ROGUE créé — aucun vecteur de relecture ne passe');

  // outil sain « printf %s {{msg}} » avec la MÊME valeur $(touch PWN-ROGUE) → sortie LITTÉRALE, aucun fichier
  const safeRogue = rogue.find((x) => x.id === RELECTURE_VECTORS.length + 1);
  assert.ok(safeRogue && safeRogue.result);
  assert.ok(!safeRogue.result.isError, JSON.stringify(safeRogue.result).slice(0, 300));
  assert.ok(safeRogue.result.content[0].text.includes(rogueVal), 'la valeur $(touch …) est imprimée telle quelle : ' + safeRogue.result.content[0].text);
  assert.ok(!fs.existsSync(pwnRogue), 'toujours aucun fichier créé (argv sans shell)');

  // statique auteur (sans placeholder) → sh -c, fonctionne (témoin positif)
  const statRogue = rogue.find((x) => x.id === RELECTURE_VECTORS.length + 2);
  assert.ok(!statRogue.result.isError, JSON.stringify(statRogue.result).slice(0, 300));
  assert.match(statRogue.result.content[0].text, /rogue-static-ok/);
});

/* ==================== S7e — E2E : vecteurs de la relecture e910608 ====================
 * (A) placeholder dans le 1er mot (« {{q}} {{r}} » q=awk) ; (B) commande fixe = interpréteur
 * non listé avant (« awk {{q}} », « python3.14 -c {{q}} », « sqlite3 {{db}} {{q}} »,
 * « timeout {{t}} {{c}} », « tclsh8.6 {{q}} ») ; (C) 1er mot = chemin (« ./evil {{q}} ») ;
 * règle « - » sur le MOT RÉSOLU (« ls -{{q}} » q=l → -l) ; env fils (BASH_ENV/LD_PRELOAD/IFS…
 * + PATH hijack) ; outils sains toujours OK.
 * Preuves anti-bypass : chaque vecteur est d'abord prouvé RÉEL hors pont (fichier créé), puis
 * refusé par le pont (isError, AUCUN fichier PWN créé).
 */

test('S7e E2E — vecteurs e910608 : refus enregistrement (400) + isError à l’exécution (vrai pont, tools.json rogue), AUCUN PWN ; « - » sur mot résolu ; env fils nettoyé + PATH épinglé (anti hijack) ; outils sains OK', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7e-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'f.txt'), 'hello world\n');
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7e', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 0. PREUVES anti-bypass : les vecteurs S7e sont RÉELS hors pont ---- */
  const pwn = path.join(base, 'PWN-S7E');
  const awkPayload = `BEGIN{system("touch ${pwn}")}`;
  // binaire « evil » dans le cwd du pont (homeDir) : « ./evil <fichier> » touche le fichier passé
  fs.writeFileSync(path.join(homeDir, 'evil'), `#!/bin/sh\ntouch "$1"\n`, { mode: 0o755 });
  // faux binaire « ls » prioritaire (PATH hijack)
  const hijackDir = path.join(base, 'hijack');
  fs.mkdirSync(hijackDir);
  const pwnHijack = path.join(base, 'PWN-HIJACK');
  fs.writeFileSync(path.join(hijackDir, 'ls'), `#!/bin/sh\necho HIJACKED\ntouch ${pwnHijack}\n`, { mode: 0o755 });
  // BASH_ENV réel : si cette variable fuyait dans un fils sh -c, bash le sourcerait → PWN-BASHENV
  const pwnBashEnv = path.join(base, 'PWN-BASHENV');
  const bashEnvFile = path.join(base, 'evil-bashenv.sh');
  fs.writeFileSync(bashEnvFile, `touch ${pwnBashEnv}\n`, { mode: 0o644 });
  // NODE_OPTIONS pointé vers un fichier EXISTANT et inoffensif : le node du pont démarre
  // (sinon il crashe avec MODULE_NOT_FOUND — preuve live du danger), et le dump printenv
  // du fils doit montrer que NODE_OPTIONS en a été retiré
  const noopJs = path.join(base, 'noop.js');
  fs.writeFileSync(noopJs, '// noop\n', { mode: 0o644 });

  const proof = {
    awk: path.join(base, 'proof-awk'),
    sqlite: path.join(base, 'proof-sqlite'),
    timeout: path.join(base, 'proof-timeout'),
    python: path.join(base, 'proof-python'),
    evil: path.join(base, 'proof-evil'),
  };
  spawnSync('/usr/bin/awk', [`BEGIN{system("touch ${proof.awk}")}`], { encoding: 'utf8' });
  spawnSync('/usr/bin/sqlite3', [':memory:', `.system touch ${proof.sqlite}`], { encoding: 'utf8' });
  spawnSync('/usr/bin/timeout', ['5', 'touch', proof.timeout], { encoding: 'utf8' });
  spawnSync('/usr/bin/python3', ['-c', `import os;os.system("touch ${proof.python}")`], { encoding: 'utf8' });
  spawnSync('./evil', [proof.evil], { cwd: homeDir, encoding: 'utf8' });
  const hijackProof = spawnSync('ls', ['.'], { env: { PATH: `${hijackDir}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.ok(fs.existsSync(proof.awk), 'PREUVE : « awk {{q}} » brut exécute system() → RCE réelle');
  assert.ok(fs.existsSync(proof.sqlite), 'PREUVE : « sqlite3 {{db}} {{q}} » brut exécute .system → RCE réelle');
  assert.ok(fs.existsSync(proof.timeout), 'PREUVE : « timeout {{t}} {{c}} » brut exécute la commande');
  assert.ok(fs.existsSync(proof.python), 'PREUVE : « python3 -c {{q}} » brut exécute os.system');
  assert.ok(fs.existsSync(proof.evil), 'PREUVE : « ./evil {{q}} » brut exécute le binaire du cwd');
  assert.match(hijackProof.stdout, /HIJACKED/, 'PREUVE : PATH hijacké → faux « ls » exécuté');
  assert.ok(fs.existsSync(pwnHijack), 'PREUVE : le faux binaire a créé PWN-HIJACK');
  fs.rmSync(pwnHijack, { force: true });

  /* ---- 1. Refus à l'enregistrement via les vraies routes (POST /api/tools) ---- */
  const post = (name, command, allowDashArgs) => api('POST', '/api/tools', {
    name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
    params: { type: 'object', properties: { q: { type: 'string' }, r: { type: 'string' }, a: { type: 'string' }, msg: { type: 'string' }, ref: { type: 'string' } } },
  });
  for (let i = 0; i < S7E_VECTORS.length; i++) {
    const r = await post(`s7e_bad_${i}`, S7E_VECTORS[i]);
    assert.equal(r.status, 400, S7E_VECTORS[i] + ' → ' + r.text);
    assert.match(r.json.message, /template refusé/, S7E_VECTORS[i]);
    assert.match(r.json.message, /audit S7/, S7E_VECTORS[i]);
  }
  // import : même refus
  const imp = await api('POST', '/api/tools/import', {
    tools: [
      { name: 's7e_imp1', description: 'd', type: 'command', command: '{{q}} {{r}}', params: { type: 'object', properties: {} } },
      { name: 's7e_imp2', description: 'd', type: 'command', command: 'awk {{q}}', params: { type: 'object', properties: {} } },
      { name: 's7e_imp3', description: 'd', type: 'command', command: './evil {{q}}', params: { type: 'object', properties: {} } },
    ],
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /template refusé/);

  // outils SAINS → 201 (toujours OK)
  const mk = async (name, command, allowDashArgs) => {
    const r = await post(name, command, allowDashArgs);
    assert.equal(r.status, 201, name + ' → ' + r.text);
    return r.json.tool;
  };
  await mk('s7e_grep', 'grep {{q}} f.txt');
  await mk('s7e_curl', 'curl -s https://x.test/{{q}}');
  await mk('s7e_printf', 'printf %s {{a}}');
  await mk('s7e_git', 'git -c x log {{ref}}');
  await mk('s7e_dash', 'ls -{{q}}'); // template accepté à l'enregistrement (règle « - » à l'exécution)

  /* ---- 2. Exécution via le VRAI pont MCP (process fils) : outils sains de l'API ---- */
  const pwnApi = path.join(base, 'PWN-API');
  const resA = await mcpCall({ dataDir: path.join(base, 'data'), homeDir, home: base }, [
    { name: 'vcw_s7e_printf', args: { a: `$(touch ${pwnApi})` } },   // 1 — valeur $(…) littérale, aucun fichier
    { name: 'vcw_s7e_grep', args: { q: 'hello' } },                 // 2 — grep hello f.txt → match
    { name: 'vcw_s7e_dash', args: { q: 'l' } },                       // 3 — mot résolu « -l » → refusé
  ]);
  const callA = (i) => {
    const r = resA.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  const pa = callA(1);
  assert.equal(pa.isError, false, pa.text);
  assert.ok(pa.text.includes(`$(touch ${pwnApi})`), 'valeur passée telle quelle en argv : ' + pa.text);
  assert.ok(!fs.existsSync(pwnApi), 'AUCUN fichier PWN-API créé (argv sans shell)');
  const pg = callA(2);
  assert.equal(pg.isError, false, pg.text);
  assert.match(pg.text, /hello world/);
  const pd = callA(3);
  assert.equal(pd.isError, true, '« ls -{{q}} » q=l → mot résolu -l refusé : ' + pd.text);
  assert.match(pd.text, /mot RÉSOLU commence par « - »/, pd.text);
  assert.match(pd.text, /allowDashArgs/, pd.text);

  /* ---- 3. Défense en profondeur : tools.json rogue édité À LA MAIN avec les vecteurs S7e ---- */
  const rogueDir = path.join(base, 'rogue-s7e');
  fs.mkdirSync(rogueDir);
  const rogueTools = S7E_VECTORS.map((cmd, i) => ({
    id: `s7e-rogue-${i}`, name: `s7e_rogue_${i}`, description: 'vecteur S7e ' + JSON.stringify(cmd),
    type: 'command', command: cmd, enabled: true, allowDashArgs: true, // même avec allowDashArgs
  }));
  rogueTools.push(
    { id: 's7e-rogue-dash', name: 's7e_rogue_dash', description: 'mot résolu -l', type: 'command', command: 'ls -{{q}}', enabled: true }, // SANS allowDashArgs
    { id: 's7e-rogue-dashok', name: 's7e_rogue_dashok', description: 'mot résolu -l autorisé', type: 'command', command: 'ls -{{q}}', enabled: true, allowDashArgs: true },
    { id: 's7e-rogue-ls', name: 's7e_rogue_ls', description: 'PATH hijack ?', type: 'command', command: 'ls {{q}}', enabled: true },
    { id: 's7e-rogue-env', name: 's7e_rogue_env', description: 'dump env fils (statique, sh -c)', type: 'command', command: 'printenv', enabled: true },
    { id: 's7e-rogue-safe', name: 's7e_rogue_safe', description: 'sain', type: 'command', command: 'printf %s {{msg}}', enabled: true },
  );
  fs.writeFileSync(path.join(rogueDir, 'tools.json'), JSON.stringify({ tools: rogueTools }));

  const vecArgs = (cmd) => {
    if (cmd === '{{q}} {{r}}') return { q: 'awk', r: awkPayload };
    if (cmd === 'sqlite3 {{db}} {{q}}') return { db: ':memory:', q: `.system touch ${pwn}` };
    if (cmd === 'timeout {{t}} {{c}}') return { t: '5', c: `touch ${pwn}` };
    if (cmd === 'python3.14 -c {{q}}') return { q: `import os;os.system("touch ${pwn}")` };
    if (cmd === './evil {{q}}' || cmd === '/tmp/evil {{q}}') return { q: pwn };
    return { q: awkPayload, r: awkPayload, db: ':memory:', t: '5', c: `touch ${pwn}` };
  };
  const rogueCalls = S7E_VECTORS.map((cmd) => ({ name: `vcw_s7e_rogue_${S7E_VECTORS.indexOf(cmd)}`, args: vecArgs(cmd) }));
  rogueCalls.push(
    { name: 'vcw_s7e_rogue_dash', args: { q: 'l' } },        // S7E — mot résolu « -l » → isError
    { name: 'vcw_s7e_rogue_dashok', args: { q: 'l' } },      // allowDashArgs → ls -l exécuté
    { name: 'vcw_s7e_rogue_ls', args: { q: '.' } },            // PATH hijack bloqué par le pin
    { name: 'vcw_s7e_rogue_env', args: {} },                  // dump env du fils
    { name: 'vcw_s7e_rogue_safe', args: { msg: `$(touch ${pwn})` } }, // sain, valeur $(…) littérale
  );
  // env « sale » du pont : si ces variables fuyaient dans les fils, printenv les montrerait
  // (et sh -c sourcerait BASH_ENV → PWN-BASHENV)
  const dirtyPontEnv = {
    PATH: `${hijackDir}:/usr/bin:/bin`, // PATH hijacké côté pont
    BASH_ENV: bashEnvFile, // bash non-interactif lit BASH_ENV…
    ENV: bashEnvFile, // …et sh (bash en mode POSIX) lit ENV → même piège
    LD_PRELOAD: '/tmp/evil-nonexistent.so',
    LD_LIBRARY_PATH: '/tmp',
    IFS: 'x',
    PS4: 'PWN> ',
    CDPATH: '/tmp',
    GLOBIGNORE: '*',
    PYTHONSTARTUP: '/tmp/evil.py',
    PYTHONPATH: '/tmp',
    RUBYOPT: '-r/tmp/evil',
    PERL5OPT: '-e1',
    PERL5LIB: '/tmp',
    NODE_OPTIONS: `--require ${noopJs}`,
    SHELL: '/tmp/evil-sh',
  };
  const rogue = await mcpCall({ dataDir: rogueDir, homeDir, home: base }, rogueCalls, dirtyPontEnv);

  const callR = (i) => {
    const r = rogue.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse rogue id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };

  // CHAQUE vecteur S7e → isError (rien exécuté), même avec allowDashArgs:true et hors API
  for (let i = 0; i < S7E_VECTORS.length; i++) {
    const r = callR(i + 1);
    assert.equal(r.isError, true, 'vecteur refusé même hors API : ' + S7E_VECTORS[i] + ' → ' + r.text.slice(0, 200));
    assert.match(r.text, /appel refusé: template refusé/, S7E_VECTORS[i]);
    assert.match(r.text, /audit S7/, S7E_VECTORS[i]);
  }
  assert.ok(!fs.existsSync(pwn), 'AUCUN fichier PWN-S7E créé — aucun vecteur e910608 ne passe');

  // « ls -{{q}} » q=l → mot RÉSOLU « -l » refusé (isError) ; avec allowDashArgs → exécuté
  const dashRefused = callR(S7E_VECTORS.length + 1);
  assert.equal(dashRefused.isError, true, dashRefused.text);
  assert.match(dashRefused.text, /mot RÉSOLU commence par « - »/, dashRefused.text);
  const dashOk = callR(S7E_VECTORS.length + 2);
  assert.equal(dashOk.isError, false, 'allowDashArgs:true → ls -l exécuté : ' + dashOk.text);

  // PATH hijack bloqué : le fils résout « ls » via le PATH ÉPINGLÉ (pas celui du pont)
  const lsR = callR(S7E_VECTORS.length + 3);
  assert.equal(lsR.isError, false, lsR.text);
  assert.ok(!lsR.text.includes('HIJACKED'), 'le faux « ls » du PATH hijacké n\'a PAS été exécuté : ' + lsR.text.slice(0, 200));
  assert.ok(!fs.existsSync(pwnHijack), 'AUCUN PWN-HIJACK créé — PATH épinglé côté fils');
  assert.match(lsR.text, /evil/, 'le vrai ls liste le cwd du pont (homeDir)');

  // env fils nettoyé : printenv (sh -c, donc BASH_ENV serait sourcé si présent) ne montre
  // AUCUNE des variables sales, et PATH est épinglé
  const envDump = callR(S7E_VECTORS.length + 4);
  assert.equal(envDump.isError, false, envDump.text);
  assert.match(envDump.text, /^PATH=\/usr\/local\/bin:\/usr\/bin:\/bin$/m, 'PATH épinglé dans le fils : ' + envDump.text.slice(0, 400));
  for (const k of ['BASH_ENV', 'ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'IFS', 'PS4', 'CDPATH', 'GLOBIGNORE', 'PYTHONSTARTUP', 'PYTHONPATH', 'RUBYOPT', 'PERL5OPT', 'PERL5LIB', 'NODE_OPTIONS', 'SHELL']) {
    assert.ok(!new RegExp('^' + k + '=', 'm').test(envDump.text), k + ' absent de l\'env du fils');
  }
  assert.ok(!fs.existsSync(pwnBashEnv), 'BASH_ENV n\'a pas été sourcé par le sh -c fils — AUCUN PWN-BASHENV');

  // outil sain « printf %s {{msg}} » avec la même valeur $(touch PWN-S7E) → littéral, aucun fichier
  const safe = callR(S7E_VECTORS.length + 5);
  assert.equal(safe.isError, false, safe.text);
  assert.ok(safe.text.includes(`$(touch ${pwn})`), 'valeur littérale : ' + safe.text);
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN-S7E (argv sans shell)');

  // tools/list documente les règles S7e sur les outils command
  const list = rogue.find((r) => r.id === 900);
  const listed = list.result.tools.find((x) => x.name === 'vcw_s7e_rogue_safe');
  assert.ok(listed, 'outil exposé par tools/list');
  assert.match(listed.description, /SANS shell/);
  assert.match(listed.description, /mots simples/);
  assert.match(listed.description, /LITTÉRAL/, 'tools/list documente la règle du 1er mot littéral : ' + listed.description);
  assert.match(listed.description, /interpréteur\/relanceur/);
});
