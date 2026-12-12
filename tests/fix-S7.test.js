// tests/fix-S7.test.js — correctif faille S7 (audit 2026-12-12, tâche F7) : S7 → S7b → S7c → S7d → S7e → S7f → S7g → S7h.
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
// fix S7f — CORRECTION STRUCTURELLE FINALE (relecture de 6b00042 : 8 RCE résiduelles prouvées via
// le VRAI pont MCP — git -c core.fsmonitor={{q}} / core.sshCommand / ext::, tar --to-command,
// script -c, flock/setsid, rsync -e, ncat --sh-exec, curl file:// (netguard non appliqué aux
// outils command), cp (écriture arbitraire vers tools.json puis sh -c statique)) : la denylist de
// programmes ne suffit pas → ALLOWLIST (src/core/shellsafe.js) :
// - SAFE_PROGRAMS + isSafeProgram(word) : en mode argv, le 1er mot doit être un mot LITTÉRAL dont
//   la basename est dans l'allowlist (ls cat echo printf grep egrep fgrep wc head tail tac sort
//   uniq cut tr paste date stat du df file which type readlink basename dirname realpath md5sum
//   sha1sum sha256sum base64 od diff cmp seq hostname uname whoami id groups tty) — tout autre
//   programme refusé (message : template STATIQUE sans placeholder pour les commandes avancées,
//   ou outil type:http pour le réseau) ;
// - aucun placeholder dans un mot clé=valeur (RE_KEYVAL_PH) → refusé (anti config-exécuteurs) ;
// - tout mot RÉSOLU ressemblant à une URL (RE_URL) passe le netguard (isBlockedUrl → isBlockedIp
//   de core/netguard.js) : file: et schémas non http(s) bloqués, IP/host privés ou internes bloqués ;
// - règle « - » conservée sur le mot résolu ;
// - protection du DATA_DIR (wordHitsDataDir) : un mot résolu dont le realpath est DANS le dataDir
//   (VIBECODEWEB_DATA_DIR / data/) → refusé ;
// - templates SANS placeholder → toujours shell:true (sh -c, admin authentifié), documenté dans
//   tools/list ;
// - règles appliquées à l'ENREGISTREMENT (validateCommand → 400, avec dataDir) ET à l'EXECUTION
//   (buildArgv/substShell → isError, RIEN exécuté) ;
// - E2E S7f ci-dessous : chaque vecteur du relecteur 6b00042 via tools.json rogue + valeur
//   « touch <tmp>/PWN » → isError + AUCUN fichier PWN + 400 à l'enregistrement ; témoins sains
//   (grep/printf/sha256sum/ls/cat) OK ; réseau via outil type:http (netguard SSRF sur 127.0.0.1).
//
// fix S7g — relecture de 2105274 (résidus prouvés via le VRAI pont MCP) : « sort » dans
// SAFE_PROGRAMS = RCE (« sort --compress-program {{c}} {{f}} » forme espace contourne RE_KEYVAL_PH et
// exécute un programme ; « sort -o {{o}} {{i}} » écrit un fichier arbitraire — .bashrc écrasé en
// preuve) ; le check dataDir n'était fait que si le chemin EXISTAIT ; le netguard argv laissait
// passer « http://localhost./x » (point final) et « file:/etc/passwd » (sans //). Correctifs
// (src/core/shellsafe.js, source unique, hérités des deux côtés) :
// - « sort » retiré de SAFE_PROGRAMS (audit des autres : tous read-only) ;
// - denylist d'options dangereuses (DANGEROUS_OPTIONS + DANGEROUS_OPTION_FRAGMENTS +
//   isDangerousOption) appliquée à la partie LITTÉRALE de tout mot du template commençant par « - » :
//   « ls -o {{o}} {{i}} », « grep --exec {{q}} f » refusés ; « ls -la {{d}} », « grep -i {{q}} f.txt »,
//   « head -n 5 {{f}} » restent OK ;
// - wordHitsDataDir : check LEXICAL sur TOUT mot résolu contre opts.cwd, SANS exiger l'existence
//   (« newfile.json » avec cwd=dataDir → refusé) + realpath conservé si le chemin existe (symlinks) ;
// - isBlockedUrl : tout schéma non http(s) bloqué MÊME sans « // » (file:/etc/passwd, data:…) et
//   points finaux du hostname retirés avant le check (http://localhost./x → bloqué) ;
// - E2E S7g ci-dessous : vecteurs du relecteur 2105274 via tools.json rogue + valeur
//   « touch <tmp>/PWN-S7G » → isError + AUCUN fichier + 400 à l'enregistrement ; preuves anti-bypass
//   hors pont (sort -o écrit le fichier, sort --compress-program exécute le programme nommé) ;
//   témoins sains OK ; unitaires buildArgv (newfile.json cwd=dataDir, localhost., file:/, https OK).
//
// fix S7h — relecture de 0b8c055 (résidus prouvés via le VRAI pont MCP) : « file » dans SAFE_PROGRAMS
// permet une ÉCRITURE via « --compile »/« -C<cluster> »/« --comp » (abréviation GNU — la denylist
// d'options ne découpait ni les clusters courts ni les abréviations) ; « date --set {{d}} » et
// « hostname -F {{f}} » modifient l'état système. Correctifs (src/core/shellsafe.js) :
// - « file », « date », « hostname » RETIRÉS de SAFE_PROGRAMS (seule option sûre face aux options
//   exotiques) — audit final : plus aucun programme allowlisté n'a d'option d'écriture/exécution
//   ou d'état système ;
// - isDangerousOption durci (défense en profondeur) : cluster court « -xyz » testé lettre par lettre
//   (« -Cb » → « c »), option longue « --abc » testée sur le nom complet + fragments + PRÉFIXE de la
//   denylist (« --comp » = « --compile »/« --compress-program »), nouveaux membres f/F, s/set,
//   compile, change et fragments compile/set/change ;
// - E2E S7h ci-dessous : vecteurs du relecteur 0b8c055 via tools.json rogue + valeur
//   « touch <tmp>/PWN-S7H » → isError + AUCUN fichier + 400 à l'enregistrement ; preuve anti-bypass
//   hors pont (« file --compile -m magic.txt » / « -Cb » / « --comp » écrivent bien magic.txt.mgc) ;
//   témoins sains (grep -i / ls -la / head -n 3 / printf %s) toujours OK ; unitaires exigés
//   isDangerousOption("-Cb")/("--comp")/("--set") === true, ("-i") === false.
//
// fix S7i — derniers ajustements du relecteur verify-S7h sur b5bc966 (src/core/shellsafe.js +
// src/core/config.js) :
// - les LETTRES ISOLÉES sont RETIRÉES de DANGEROUS_OPTIONS (« f », « s », « c », « t », « e »,
//   « o »…) : faux positifs retirés, les témoins sains redeviennent acceptés (cut -d, -f1,
//   grep -E/-c, wc -c, tail -n, ls -t, head -c, stat -c…). Audit : aucun des 37 programmes de
//   SAFE_PROGRAMS n'a d'option d'écriture/exécution en option courte (--help complet) → la
//   denylist ne garde que les options LONGUES (nom complet + fragments + préfixe GNU ≥ 2 car.) ;
// - nouveaux fragments dangereux : « follow », « retry », « paginat » (tail --follow/--retry,
//   diff --paginate — process long / paginateur, DoS) ;
// - isDangerousOption appliquée à la TÊTE d'option (avant « = ») de chaque MOT RÉSOLU contenant
//   un placeholder, MÊME avec allowDashArgs:true : valeur « --output=/x » refusée (denylist), la
//   règle « - » générale restant levée par allowDashArgs (« ls -{{q}} » q=l accepté) ;
// - config.js : sanitizedChildEnv retire EN PLUS PAGER, EDITOR, VISUAL, GREP_OPTIONS, LS_COLORS
//   (TERM gardé, inerte sans tty) ;
// - tests S7i ci-dessous : témoins sains retrouvés acceptés (checkTemplateSafe + buildArgv + 201
//   API + exécutés via le vrai pont), « tail --follow {{f}} » / « diff --paginate {{a}} {{b}} »
//   refusés (400 + isError), allowDashArgs:true + valeur « --output=/x » refusé (unitaire + pont),
//   env fils sans PAGER/EDITOR/GREP_OPTIONS (test unitaire sanitizedChildEnv), vecteurs S7h
//   toujours bloqués.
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

// S7i — import DYNAMIQUE de tools.js APRÈS la pose de l'env temporaire : tools.js importe désormais
// le pont MCP (NATIVE_TOOLS, correctif S4 d'un autre agent), donc un import STATIQUE chargerait le
// pont AVANT la pose de VIBECODEWEB_DATA_DIR/HOME_DIR ci-dessus et le pont pointerait vers les
// vrais data/ du dépôt et ~/.vibecodeweb. L'import dynamique garantit l'isolation (tmp uniquement).
const toolsTest = (await import('../src/features/tools.js')).__test;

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

// S7f — vecteurs prouvés par la relecture de 6b00042 (8 RCE résiduelles via le VRAI pont MCP).
// La denylist de programmes (S7e) ne suffisait pas : git/tar/script/flock/rsync/ncat/curl/cp
// contournent via des options « config-exécuteurs » ou de l'exécution de commande interne.
// Tous refusés par l'ALLOWLIST S7f (règle 1) et/ou la règle clé=valeur (règle 2) et/ou le
// netguard URL (règle 3, pour l'URL littérale interne).
const S7F_VECTORS = [
  'git -c core.pager={{q}} status',             // config-exécuteur git (pager exécuté)
  'git -C {{r}} -c core.fsmonitor={{q}} status', // fsmonitor exécuté par git status
  'git -c core.sshCommand={{q}} clone x',       // sshCommand exécuté par git clone/fetch
  'git clone ext::{{q}}',                       // transport ext:: (commande exécutée)
  'tar -xf {{f}} --to-command {{q}}',           // tar exécute la valeur pour chaque membre
  'script -c {{q}} {{f}}',                      // script -c exécute la valeur (pty)
  'flock {{l}} {{q}}',                          // flock exécute la valeur (lock puis commande)
  'setsid {{q}}',                               // setsid exécute la valeur
  'rsync -e {{q}} a b',                         // rsync -e : shell distant exécuté
  'ncat --sh-exec {{q}}',                       // ncat --sh-exec : valeur exécutée par sh
  'curl -s {{u}}',                              // u=file:///etc/hostname → lecture locale (netguard non appliqué avant S7f)
  'cp {{a}} {{b}}',                             // écriture arbitraire (chaîne vers tools.json)
  '{{q}} {{r}}',                                // (A) S7e : la valeur choisit le programme
  'grep {{q}} http://169.254.169.254/x',        // URL littérale interne → netguard (règle 3)
];

// templates AVEC placeholder acceptés → { ok:true, shell:false } (exécution argv sans shell)
const ACCEPTED_WITH_PH = [
  'grep {{q}} f.txt',
  'printf %s {{a}}',
  'sha256sum {{f}}',
  'ls {{d}}',
  'cat {{f}}',
  'wc -l {{f}}',                   // « -l » littéral (pas un placeholder) : ok
  'echo pre{{q}}',                 // placeholder collé APRÈS le 1er mot : ok (pas le programme)
  'echo {{a}} {{b}}',
  'cat flash.txt {{q}}',           // « flash » ne doit pas déclencher le mot « sh »
  'echo {{ q }}',                  // espaces internes au placeholder
  'ls -{{q}}',                     // template accepté à l'enregistrement ; la règle « - » se
                                   // joue à l'exécution sur le MOT RÉSOLU (q=l → -l refusé)
  'grep {{q}} https://example.com/x', // URL littérale PUBLIQUE : passe le netguard (règle 3)
];

// S7f — templates AVEC placeholder REFUSÉS par l'ALLOWLIST (1er mot hors SAFE_PROGRAMS) ou la
// règle clé=valeur — anciennement acceptés par S7e (curl/git n'étaient pas dans la denylist).
const S7F_REFUSED_WITH_PH = [
  'curl -s https://x.test/{{q}}',   // curl hors allowlist → réseau = outil type:http
  'git log {{ref}} -- {{path}}',    // git hors allowlist
  'git -c x log {{ref}}',           // git hors allowlist (« -c x » littéral ne sauve pas)
  'wget {{u}}',
  'ssh {{h}}',
  'tar -cf {{f}} x',
  'cp {{a}} {{b}}',
  'cat core.pager={{q}}',           // règle 2 : clé=valeur avec placeholder (cat est allowlisté)
  'stat --format={{q}} {{f}}',      // règle 2 : « --format={{q}} » est clé=valeur avec placeholder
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
    assert.match(chk.reason, /pas de pipes, redirections, quotes, substitutions|COMME SCRIPT|ALLOWLIST/, JSON.stringify(tpl));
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
  // allowDashArgs → accepté ; q nombre négatif dans « printf %s {{n}} » → accepté
  assert.match(buildArgv('ls -{{q}}', { q: 'l' }).reason, /mot RÉSOLU commence par « - »/);
  assert.match(buildArgv('ls -{{q}}', { q: 'l' }).reason, /allowDashArgs/);
  assert.equal(buildArgv('ls -{{q}}', { q: 'l' }).ok, false);
  assert.deepEqual(buildArgv('ls -{{q}}', { q: 'l' }, { allowDashArgs: true }), { ok: true, cmd: 'ls', args: ['-l'] });
  assert.deepEqual(buildArgv('printf %s {{n}}', { n: '-5' }), { ok: true, cmd: 'printf', args: ['%s', '-5'] });
  assert.equal(buildArgv('grep {{ref}} f.txt', { ref: '--output=/etc/x' }).ok, false, 'valeur en « - » toujours refusée sans allowDashArgs');
  // mots LITTÉRAUX du template en « - » (pas de placeholder) : les options BÉNignes passent
  // (« grep -n {{ref}} f.txt » → -n), les options DANGEREUSES sont refusées par la denylist S7g
  assert.deepEqual(buildArgv('grep -n {{ref}} f.txt', { ref: 'HEAD' }), { ok: true, cmd: 'grep', args: ['-n', 'HEAD', 'f.txt'] });
  assert.deepEqual(buildArgv('ls -la {{d}}', { d: '.' }), { ok: true, cmd: 'ls', args: ['-la', '.'] });
  // S7i — « -c » (lettre isolée) est RETIRÉ de la denylist : « grep -c {{ref}} f.txt » est un témoin
  // sain accepté (audit : aucun programme allowlisté n'a d'option courte d'écriture/exécution)
  assert.deepEqual(buildArgv('grep -c {{ref}} f.txt', { ref: 'HEAD' }), { ok: true, cmd: 'grep', args: ['-c', 'HEAD', 'f.txt'] });
  // S7f — chaque vecteur relecteur 6b00042 → buildArgv refuse (allowlist / clé=valeur / netguard URL)
  for (const tpl of S7F_VECTORS) {
    const r = buildArgv(tpl, { q: 'x', r: 'y', f: 'a.tar', l: '/tmp/l', a: 's', b: 'd', u: 'file:///etc/hostname' });
    assert.equal(r.ok, false, 'buildArgv doit refuser ' + JSON.stringify(tpl));
    assert.match(r.reason, /template refusé|mot .* refusé/, JSON.stringify(tpl));
    assert.match(r.reason, /audit S7/, JSON.stringify(tpl));
  }
  for (const tpl of S7F_REFUSED_WITH_PH) {
    const r = buildArgv(tpl, { q: 'x', ref: 'HEAD', path: 'p', a: '1', b: '2', u: 'https://x.test/', h: 'h', f: 'f' });
    assert.equal(r.ok, false, 'buildArgv doit refuser ' + JSON.stringify(tpl));
    assert.match(r.reason, /audit S7f/, JSON.stringify(tpl));
    assert.match(r.reason, /ALLOWLIST|clé=valeur/, JSON.stringify(tpl));
  }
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

  // S7i — « --output=/etc/x » est une OPTION DANGEREUSE (denylist) : refusée par isDangerousOption
  // sur le mot résolu, MÊME avec allowDashArgs:true (la règle « - » générale est levée par
  // allowDashArgs, mais PAS la denylist d'options dangereuses)
  assert.throws(() => substShell('grep {{ref}} f.txt', { ref: '--output=/etc/x' }), /DENYLIST/);
  assert.throws(() => substShell('grep {{ref}} f.txt', { ref: '--output=/etc/x' }, { allowDashArgs: true }), /DENYLIST/);
  assert.throws(() => substShell('grep {{ref}} f.txt', { ref: '--output=/etc/x' }, { allowDashArgs: true }), /allowDashArgs/);
  // valeurs en « - » NON dangereuses : la règle « - » seule s'applique (refus sans allowDashArgs)
  assert.throws(() => substShell('echo {{a}}', { a: '-n 5' }), /allowDashArgs/);
  assert.throws(() => substShell('echo {{a}}', { a: '-' }), /allowDashArgs/);
  assert.throws(() => substShell('echo {{a}}', { a: '- 5' }), /allowDashArgs/);
  assert.throws(() => substShell('echo {{a}}', { a: '-5x' }), /commence par « - »/);
  // acceptée si l'outil déclare allowDashArgs: true ET que l'option n'est pas dans la denylist
  assert.deepEqual(substShell('grep {{ref}} f.txt', { ref: '-l' }, { allowDashArgs: true }), { shell: false, cmd: 'grep', args: ['-l', 'f.txt'] });
  // nombres négatifs acceptés SANS allowDashArgs (pas des options)
  assert.deepEqual(substShell('printf %s {{n}}', { n: '-5' }), { shell: false, cmd: 'printf', args: ['%s', '-5'] });
  assert.deepEqual(substShell('printf %s {{n}}', { n: -5 }), { shell: false, cmd: 'printf', args: ['%s', '-5'] });
  assert.deepEqual(substShell('printf %s {{n}}', { n: '-3.14' }), { shell: false, cmd: 'printf', args: ['%s', '-3.14'] });
  assert.deepEqual(substShell('printf %s {{n}}', { n: '-1e3' }), { shell: false, cmd: 'printf', args: ['%s', '-1e3'] });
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
  assert.equal(validateNewTool({ ...base, command: 'grep {{ref}} f.txt', allowDashArgs: true }).allowDashArgs, true);
  // S7f — vecteurs relecteur 6b00042 → 400 (allowlist / clé=valeur / netguard URL)
  for (const cmd of S7F_VECTORS.concat(S7F_REFUSED_WITH_PH)) {
    const e = catchErr(() => validateNewTool({ ...base, command: cmd }));
    assert.equal(e.status, 400, JSON.stringify(cmd));
    assert.match(e.message, /template refusé|mot .* refusé/, JSON.stringify(cmd));
    assert.match(e.message, /audit S7/, JSON.stringify(cmd));
    assert.match(e.message, /ALLOWLIST|clé=valeur|netguard|PREMIER mot/, JSON.stringify(cmd));
  }
  // command requis / longueur
  e = catchErr(() => validateNewTool({ ...base, command: '   ' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /command requis/);
});

/* ==================== S7d — durcissements config.js ==================== */

test('S7d/S7e/S7i unit — config : SHELL*, BASH_ENV/ENV/LD_PRELOAD/LD_LIBRARY_PATH/IFS/PS4/… JAMAIS transmis aux fils ; PAGER/EDITOR/VISUAL/GREP_OPTIONS/LS_COLORS retirés (S7i), TERM gardé ; PATH ÉPINGLÉ ; RUN_TIMEOUT plafonné à 86400', () => {
  process.env.SHELL = '/tmp/evil-shell';
  process.env.SHELL_TOTPALLY = '/tmp/evil2';
  const oldPath = process.env.PATH;
  const oldTerm = process.env.TERM;
  process.env.PATH = '/tmp/hijack:/usr/bin:/bin'; // PATH « sale » de l'env du process
  process.env.TERM = 'xterm-256color'; // S7i : TERM est GARDÉ (inerte sans tty)
  // S7e — variables qui transforment un fils en interpréteur de code injecté
  const dirty = {
    ENV: '/tmp/evil-env', BASH_ENV: '/tmp/evil.sh',
    LD_PRELOAD: '/tmp/evil.so', LD_LIBRARY_PATH: '/tmp',
    IFS: 'x', PS4: 'PWN> ', CDPATH: '/tmp', GLOBIGNORE: '*',
    PYTHONSTARTUP: '/tmp/evil.py', PYTHONPATH: '/tmp',
    RUBYOPT: '-r/tmp/evil', PERL5OPT: '-e1', PERL5LIB: '/tmp',
    NODE_OPTIONS: '--require /tmp/evil.js',
    // S7i — paginateur/éditeur exécutés par les outils système, options grep injectées, thème ls
    PAGER: '/tmp/evil-pager', EDITOR: '/tmp/evil-editor', VISUAL: '/tmp/evil-visual',
    GREP_OPTIONS: '--include=*.sh', LS_COLORS: 'di=01;31',
  };
  for (const [k, v] of Object.entries(dirty)) process.env[k] = v;
  try {
    const e = sanitizedChildEnv();
    assert.ok(!('SHELL' in e), 'SHELL retiré de l\'env des fils');
    assert.ok(!('SHELL_TOTPALLY' in e), 'toute variable SHELL* retirée');
    for (const k of Object.keys(dirty)) assert.ok(!(k in e), k + ' retiré de l\'env des fils (S7e/S7i)');
    assert.ok(!('VIBECODEWEB_TOKEN' in e));
    // S7i — TERM conservé (inerte sans tty), contrairement à PAGER/EDITOR/VISUAL/GREP_OPTIONS/LS_COLORS
    assert.equal(e.TERM, 'xterm-256color', 'TERM gardé dans l\'env des fils (S7i)');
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
    if (oldTerm === undefined) delete process.env.TERM; else process.env.TERM = oldTerm;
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
      { name: 'vcw_s7d_echo', args: { msg: '--output=/etc/x' } },      // 4 — option dangereuse sans allowDashArgs → refusé
      { name: 'vcw_s7d_dash', args: { msg: '-n bonjour' } },           // 5 — « - » BÉNIN avec allowDashArgs → accepté
      { name: 'vcw_s7d_echo', args: { msg: 'bonjour le monde' } },     // 6 — nominal
      { name: 'vcw_s7d_echo', args: { msg: '-5' } },                   // 7 — nombre négatif accepté
      { name: 'vcw_s7d_static', args: {} },                            // 8 — statique (sh -c) : témoin positif
      { name: 'vcw_s7d_dash', args: { msg: '--output=/etc/x' } },      // 9 — S7i : option DANGEREUSE refusée MÊME avec allowDashArgs
    ]
  );

  // tools/list documente la règle S7d sur les outils command
  const list = res.find((r) => r.id === 900);
  // préfixe vcw_ (HEAD) ou vcwx_ (F4/audit S4) selon l'état du pont — les deux sont acceptés
  const listed = list.result.tools.find((x) => x.name === 'vcw_s7d_echo' || x.name === 'vcwx_s7d_echo');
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

  // 4 : option dangereuse « --output=/etc/x » refusée sans allowDashArgs (isError, RIEN exécuté)
  const dashRefused = call(4);
  assert.equal(dashRefused.isError, true, dashRefused.text);
  assert.match(dashRefused.text, /DENYLIST/, 'S7i : --output est dans la denylist : ' + dashRefused.text.slice(0, 160));
  // 5 : « - » BÉNIN accepté avec allowDashArgs (argv : passé comme donnée, pas comme option interprétée)
  const dashOk = call(5);
  assert.equal(dashOk.isError, false, dashOk.text);
  assert.ok(dashOk.text.includes('-n bonjour'), dashOk.text);
  // 9 : S7i — option DANGEREUSE refusée MÊME avec allowDashArgs:true (denylist sur le mot résolu)
  const dashDanger = call(9);
  assert.equal(dashDanger.isError, true, dashDanger.text);
  assert.match(dashDanger.text, /DENYLIST/, dashDanger.text);
  assert.match(dashDanger.text, /audit S7/, dashDanger.text);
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
  await mk('s7e_printf', 'printf %s {{a}}');
  await mk('s7e_dash', 'ls -{{q}}'); // template accepté à l'enregistrement (règle « - » à l'exécution)
  await mk('s7e_sha', 'sha256sum {{f}}');
  await mk('s7e_cat', 'cat {{f}}');
  await mk('s7e_ls', 'ls {{d}}');
  // S7f — curl/git/wget hors ALLOWLIST → 400 à l'enregistrement (réseau = outil type:http)
  for (const [name, cmd] of [['s7e_curl', 'curl -s https://x.test/{{q}}'], ['s7e_git', 'git -c x log {{ref}}'], ['s7e_wget', 'wget {{u}}']]) {
    const r = await post(name, cmd);
    assert.equal(r.status, 400, cmd + ' → ' + r.text);
    assert.match(r.json.message, /template refusé/, cmd);
    assert.match(r.json.message, /audit S7f/, cmd);
    assert.match(r.json.message, /ALLOWLIST/, cmd);
  }

  /* ---- 2. Exécution via le VRAI pont MCP (process fils) : outils sains de l'API ---- */
  const pwnApi = path.join(base, 'PWN-API');
  const resA = await mcpCall({ dataDir: path.join(base, 'data'), homeDir, home: base }, [
    { name: 'vcw_s7e_printf', args: { a: `$(touch ${pwnApi})` } },   // 1 — valeur $(…) littérale, aucun fichier
    { name: 'vcw_s7e_grep', args: { q: 'hello' } },                 // 2 — grep hello f.txt → match
    { name: 'vcw_s7e_dash', args: { q: 'l' } },                       // 3 — mot résolu « -l » → refusé
    { name: 'vcw_s7e_sha', args: { f: 'f.txt' } },                  // 4 — sha256sum f.txt (allowlisté) → OK
    { name: 'vcw_s7e_cat', args: { f: 'f.txt' } },                  // 5 — cat f.txt → hello world
    { name: 'vcw_s7e_ls', args: { d: '.' } },                       // 6 — ls . (cwd=homeDir) → OK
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
  // 4/5/6 — témoins sains allowlistés exécutés OK via le vrai pont
  const ps = callA(4);
  assert.equal(ps.isError, false, ps.text);
  assert.match(ps.text, /^[0-9a-f]{64}  f\.txt$/m, 'sha256sum f.txt : ' + ps.text);
  const pc = callA(5);
  assert.equal(pc.isError, false, pc.text);
  assert.match(pc.text, /hello world/);
  const pl = callA(6);
  assert.equal(pl.isError, false, pl.text);
  assert.match(pl.text, /f\.txt/, 'ls . liste le cwd du pont : ' + pl.text.slice(0, 200));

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
  const listed = list.result.tools.find((x) => x.name === 'vcw_s7e_rogue_safe' || x.name === 'vcwx_s7e_rogue_safe');
  assert.ok(listed, 'outil exposé par tools/list');
  assert.match(listed.description, /SANS shell/);
  assert.match(listed.description, /mots simples/);
  assert.match(listed.description, /LITTÉRAL/, 'tools/list documente la règle du 1er mot littéral : ' + listed.description);
  assert.match(listed.description, /interpréteur\/relanceur/);
});

/* ==================== S7f — tests unitaires : ALLOWLIST, clé=valeur, netguard URL, DATA_DIR ==================== */

test('S7f unit — SAFE_PROGRAMS / isSafeProgram : allowlist curatée, basename, programmes exclus', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  assert.equal(pont.SAFE_PROGRAMS, core.SAFE_PROGRAMS, 'même SAFE_PROGRAMS exporté par le pont');
  assert.equal(toolsTest.SAFE_PROGRAMS, core.SAFE_PROGRAMS, 'même SAFE_PROGRAMS exporté par tools.js');
  assert.equal(pont.isSafeProgram, core.isSafeProgram);
  assert.equal(toolsTest.isSafeProgram, core.isSafeProgram);
  const { SAFE_PROGRAMS, isSafeProgram } = core;
  assert.ok(Array.isArray(SAFE_PROGRAMS));
  // la liste exigée (curatée, read-only/bénins) — S7g : « sort » en est RETIRÉ (RCE prouvée :
  // --compress-program / -o)
  for (const p of ['ls','cat','echo','printf','grep','egrep','fgrep','wc','head','tail','tac','uniq','cut','tr','paste','stat','du','df','which','type','readlink','basename','dirname','realpath','md5sum','sha1sum','sha256sum','base64','od','diff','cmp','seq','uname','whoami','id','groups','tty']) {
    assert.ok(SAFE_PROGRAMS.includes(p), 'SAFE_PROGRAMS contient ' + p);
    assert.equal(isSafeProgram(p), true, p);
  }
  assert.ok(!SAFE_PROGRAMS.includes('sort'), 'S7g : « sort » retiré de SAFE_PROGRAMS');
  assert.equal(isSafeProgram('sort'), false, 'S7g : sort hors allowlist');
  assert.equal(isSafeProgram('SORT'), false, 'S7g : sort hors allowlist (casse)');
  // S7h — « file », « date », « hostname » retirés de SAFE_PROGRAMS (relecture de 0b8c055 :
  // file --compile/-Cb/--comp écrit <m>.mgc, date --set/-s touche l'horloge, hostname -F/arg modifie
  // le hostname) — plus aucun programme allowlisté n'a d'option d'écriture/exécution/état système
  for (const p of ['file', 'date', 'hostname', 'FILE', 'Date', 'HOSTNAME']) {
    assert.ok(!SAFE_PROGRAMS.includes(p.toLowerCase()), 'S7h : « ' + p + ' » retiré de SAFE_PROGRAMS');
    assert.equal(isSafeProgram(p), false, 'S7h : ' + p + ' hors allowlist');
  }
  // basename : « /bin/ls » → « ls » (mais le 1er mot avec « / » est refusé séparément par la règle chemin)
  assert.equal(isSafeProgram('/bin/ls'), true);
  assert.equal(isSafeProgram('/usr/bin/cat'), true);
  // hors allowlist : interpréteurs, shells, wrappers, réseau, écriture, archive… (+ sort, S7g)
  for (const w of ['git','curl','wget','ssh','cp','mv','rm','tar','rsync','ncat','script','flock','setsid','sort','file','date','hostname','awk','sed','python3','sh','bash','env','xargs','find','sudo','sqlite3','timeout','node','./evil','/tmp/evil','LS','']) {
    assert.equal(isSafeProgram(w), false, w + ' hors allowlist');
  }
  // la denylist inversée : tout programme dangereux S7e est hors allowlist
  for (const w of ['awk','sed','python3.14','tclsh8.6','sh','bash','env','xargs','find','timeout','sudo','sqlite3','eval','source','trap']) {
    assert.equal(isSafeProgram(w), false, w);
    assert.equal(core.isDangerousProgram(w), true, w);
  }
});

test('S7f unit — règle 2 : aucun placeholder dans un mot clé=valeur (anti config-exécuteurs)', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { checkTemplateSafe, buildArgv, RE_KEYVAL_PH } = core;
  assert.ok(RE_KEYVAL_PH instanceof RegExp);
  // regex exigée : /^[A-Za-z0-9_.-]+=.*{{/
  assert.equal(RE_KEYVAL_PH.source, '^[A-Za-z0-9_.-]+=.*\\{\\{');
  // clé=valeur AVEC placeholder → refusé (même avec un programme allowlisté en 1er mot)
  for (const tpl of ['cat core.pager={{q}}', 'stat --format={{q}} {{f}}', 'grep pattern={{q}} f.txt', 'echo a=b{{q}}']) {
    const c = checkTemplateSafe(tpl);
    assert.equal(c.ok, false, JSON.stringify(tpl));
    assert.match(c.reason, /template refusé \(audit S7f\)/, JSON.stringify(tpl));
    assert.match(c.reason, /clé=valeur/, JSON.stringify(tpl));
    assert.match(c.reason, /config-exécuteur/, JSON.stringify(tpl));
    assert.equal(buildArgv(tpl, { q: 'touch /tmp/x', f: 'f' }).ok, false, JSON.stringify(tpl));
  }
  // clé=valeur SANS placeholder → ok (choix littéral de l'auteur)
  assert.deepEqual(checkTemplateSafe('grep pattern=x f.txt {{q}}'), { ok: true, shell: false });
  // placeholder collé à un suffixe (pas clé=valeur) → ok si le 1er mot est sûr
  assert.deepEqual(checkTemplateSafe('echo pre{{q}}'), { ok: true, shell: false });
  // via le pont (substShell) : « git -C {{r}} -c core.fsmonitor={{q}} status » → throw, RIEN exécuté
  assert.throws(() => pont.substShell('git -C {{r}} -c core.fsmonitor={{q}} status', { r: '.', q: 'touch /tmp/pwn' }), /audit S7f/);
  assert.throws(() => pont.substShell('cat core.pager={{q}}', { q: 'touch /tmp/pwn' }), /clé=valeur/);
});

test('S7f unit — netguard sur les URL (règle 3) : isBlockedUrl + buildArgv sur mots résolus', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { buildArgv, isBlockedUrl, checkTemplateSafe } = core;
  assert.equal(pont.isBlockedUrl, isBlockedUrl);
  assert.equal(toolsTest.isBlockedUrl, isBlockedUrl);
  // --- cas exigés : buildArgv("cat {{f}}", {f:…}) ---
  assert.equal(buildArgv('cat {{f}}', { f: 'file:///etc/passwd' }).ok, false, 'file: → refusé');
  assert.match(buildArgv('cat {{f}}', { f: 'file:///etc/passwd' }).reason, /netguard/, 'file:');
  assert.equal(buildArgv('cat {{f}}', { f: 'http://127.0.0.1/x' }).ok, false, '127.0.0.1 → refusé (privé)');
  assert.match(buildArgv('cat {{f}}', { f: 'http://127.0.0.1/x' }).reason, /audit S7f/, '127.0.0.1');
  assert.deepEqual(buildArgv('cat {{f}}', { f: 'https://example.com/x' }), { ok: true, cmd: 'cat', args: ['https://example.com/x'] }, 'https public → ok');
  // --- autres schémas / hôtes internes ---
  // (« ext::sh -c x » n'a pas la forme schéma:// → hors RE_URL, mais refusé par l'allowlist : 1er mot git)
  for (const u of ['file:///etc/hostname', 'ftp://x/y', 'gopher://x/', 'http://169.254.169.254/', 'http://10.0.0.5/x', 'http://192.168.1.1/x', 'http://[::1]/x', 'http://localhost/x', 'http://foo.internal/x', 'http://0x7f000001/', 'http://2130706433/']) {
    assert.equal(isBlockedUrl(u), true, u + ' bloquée par le netguard');
    assert.equal(buildArgv('cat {{u}}', { u }).ok, false, u);
  }
  for (const u of ['https://example.com/x', 'http://example.com/x', 'https://api.mistral.ai/v1/models']) {
    assert.equal(isBlockedUrl(u), false, u + ' publique → passe');
    assert.equal(buildArgv('cat {{u}}', { u }).ok, true, u);
  }
  // pas une URL → pas concerné par la règle 3
  assert.equal(isBlockedUrl('f.txt'), false);
  assert.equal(isBlockedUrl('a b c'), false);
  // URL LITTÉRALE dans le template (mot sans placeholder) → refusée dès le statique (enregistrement + exécution)
  assert.equal(checkTemplateSafe('grep {{q}} http://169.254.169.254/x').ok, false, 'URL interne littérale refusée');
  assert.match(checkTemplateSafe('grep {{q}} http://169.254.169.254/x').reason, /netguard/);
  assert.deepEqual(checkTemplateSafe('grep {{q}} https://example.com/x'), { ok: true, shell: false }, 'URL publique littérale acceptée');
  // via le pont : substShell refuse une valeur URL bloquée (même avec un programme allowlisté)
  assert.throws(() => pont.substShell('cat {{u}}', { u: 'file:///etc/passwd' }), /netguard/);
  assert.throws(() => pont.substShell('cat {{u}}', { u: 'http://169.254.169.254/latest/meta-data' }), /netguard/);
  assert.deepEqual(pont.substShell('echo {{u}}', { u: 'https://example.com/x' }), { shell: false, cmd: 'echo', args: ['https://example.com/x'] });
});

test('S7f unit — protection du DATA_DIR (règle 5) : wordHitsDataDir + buildArgv + checkTemplateSafe avec opts', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { buildArgv, checkTemplateSafe, wordHitsDataDir } = core;
  assert.equal(pont.wordHitsDataDir, wordHitsDataDir);
  assert.equal(toolsTest.wordHitsDataDir, wordHitsDataDir);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7f-dd-'));
  try {
    const dd = path.join(base, 'data');
    fs.mkdirSync(dd, { recursive: true });
    fs.writeFileSync(path.join(dd, 'tools.json'), '{"tools":[]}', { mode: 0o600 });
    const home = path.join(base, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'f.txt'), 'hello\n');
    const opts = { dataDir: dd, cwd: home };

    // mot résolu = chemin absolu DANS le dataDir (existe) → refusé
    assert.equal(wordHitsDataDir(path.join(dd, 'tools.json'), opts), true);
    let r = buildArgv('cat {{f}}', { f: path.join(dd, 'tools.json') }, opts);
    assert.equal(r.ok, false);
    assert.match(r.reason, /audit S7f/);
    assert.match(r.reason, /DATA_DIR/, JSON.stringify(r));
    // chemin relatif depuis le cwd fils → résolu dans le dataDir → refusé
    assert.equal(wordHitsDataDir('../data/tools.json', opts), true);
    r = buildArgv('cat {{f}}', { f: '../data/tools.json' }, opts);
    assert.equal(r.ok, false);
    assert.match(r.reason, /DATA_DIR/);
    // le mot contient littéralement le dataDir → refusé
    assert.equal(wordHitsDataDir(`x ${path.join(dd, 'tools.json')} y`, opts), true);
    // symlink pointant dans le dataDir → realpath → refusé
    const link = path.join(home, 'lien');
    fs.symlinkSync(path.join(dd, 'tools.json'), link);
    assert.equal(wordHitsDataDir(link, opts), true);
    r = buildArgv('cat {{f}}', { f: 'lien' }, opts);
    assert.equal(r.ok, false, 'symlink vers le dataDir refusé');
    // mot littéral du template pointant dans le dataDir → refusé dès checkTemplateSafe (enregistrement)
    assert.equal(checkTemplateSafe(`cat ${path.join(dd, 'tools.json')} {{q}}`, opts).ok, false);
    assert.match(checkTemplateSafe('cat ../data/tools.json {{q}}', opts).reason, /DATA_DIR/, 'relatif ../data/tools.json depuis cwd=home → dans le dataDir');
    // témoins : hors dataDir → OK
    assert.equal(wordHitsDataDir('/etc/hostname', opts), false);
    assert.equal(wordHitsDataDir('f.txt', opts), false, 'f.txt existe dans le cwd mais HORS dataDir');
    assert.deepEqual(buildArgv('cat {{f}}', { f: '/etc/hostname' }, opts), { ok: true, cmd: 'cat', args: ['/etc/hostname'] });
    assert.deepEqual(buildArgv('cat {{f}}', { f: 'f.txt' }, opts), { ok: true, cmd: 'cat', args: ['f.txt'] });
    assert.deepEqual(buildArgv('ls {{d}}', { d: base }, opts), { ok: true, cmd: 'ls', args: [base] });
    // via le pont (substShell) : un mot dans le dataDir DU PONT → throw. Le pont peut être importé
    // avant OU après la pose de VIBECODEWEB_DATA_DIR en tête de fichier (src/features/tools.js
    // importe désormais le pont pour NATIVE_TOOLS — S4) : on teste les deux candidats, SANS rien
    // écrire dans data/ du dépôt (le check dataDir est LEXICAL depuis S7g, sans exigence d'existence).
    const pontData = process.env.VIBECODEWEB_DATA_DIR; // posé en tête de fichier (IMPORT_BASE/data, tmp)
    fs.mkdirSync(pontData, { recursive: true });
    const candidates = [path.join(pontData, 'tools.json'), path.join(ROOT, 'data', 'tools.json')];
    const refused = candidates.filter((f) => {
      try { pont.substShell('cat {{f}}', { f }); return false; } catch (e) { return /DATA_DIR/.test(e.message); }
    });
    assert.ok(refused.length >= 1, 'le pont refuse un mot dans son propre dataDir (import avant/après env) : candidats=' + candidates.join(' | '));
    assert.deepEqual(pont.substShell('cat {{f}}', { f: '/etc/hostname' }), { shell: false, cmd: 'cat', args: ['/etc/hostname'] });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/* ==================== S7f — E2E : vecteurs du relecteur 6b00042 via le VRAI pont MCP ====================
 * Pour chaque vecteur : 400 à l'enregistrement (vraies routes POST /api/tools + import), puis
 * tools.json rogue édité À LA MAIN + valeur « touch <tmp>/PWN » → isError, RIEN exécuté, AUCUN
 * fichier PWN. Preuves anti-bypass : chaque vecteur est d'abord prouvé RÉEL hors pont.
 * Témoins sains (allowlist) exécutés OK via le pont ; réseau = outil type:http (netguard SSRF).
 */

test('S7f E2E — 8 vecteurs du relecteur 6b00042 : 400 à l’enregistrement + isError via le vrai pont (tools.json rogue, valeur touch PWN), AUCUN PWN ; allowlist, clé=valeur, netguard URL, DATA_DIR ; témoins sains OK ; type:http pour le réseau', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7f-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'f.txt'), 'hello world\n');
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7f', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 0. PREUVES anti-bypass : les vecteurs du relecteur sont RÉELS hors pont ---- */
  const pwn = path.join(base, 'PWN-S7F');
  const proofs = {};
  // git -c core.fsmonitor={{q}} : git exécute la valeur de core.fsmonitor (dans un repo)
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  spawnSync('/usr/bin/git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n');
  proofs.gitFsmonitor = path.join(base, 'proof-git-fsmonitor');
  spawnSync('/usr/bin/git', ['-c', `core.fsmonitor=touch ${proofs.gitFsmonitor}`, 'status'], { cwd: repo, encoding: 'utf8' });
  // tar --to-command {{q}} : tar exécute la valeur pour chaque membre
  const tarDir = path.join(base, 'tardir');
  fs.mkdirSync(tarDir);
  fs.writeFileSync(path.join(tarDir, 'm.txt'), 'm\n');
  spawnSync('/usr/bin/tar', ['-cf', path.join(base, 'a.tar'), '-C', tarDir, 'm.txt']);
  proofs.tar = path.join(base, 'proof-tar');
  spawnSync('/usr/bin/tar', ['-xf', path.join(base, 'a.tar'), '--to-command', `touch ${proofs.tar}`], { cwd: tarDir, encoding: 'utf8' });
  // script -c {{q}} : exécute la valeur dans un pty
  proofs.script = path.join(base, 'proof-script');
  spawnSync('/usr/bin/script', ['-qec', `touch ${proofs.script}`, '/dev/null'], { encoding: 'utf8' });
  // flock {{l}} {{q}} : flock exécute la commande après le lock
  proofs.flock = path.join(base, 'proof-flock');
  spawnSync('/usr/bin/flock', [path.join(base, 'l.lock'), 'touch', proofs.flock], { encoding: 'utf8' });
  // curl -s file:///etc/hostname : lecture de fichier LOCAL via file:// (netguard non appliqué avant S7f)
  const curlFile = spawnSync('/usr/bin/curl', ['-s', 'file:///etc/hostname'], { encoding: 'utf8' });
  // cp {{a}} {{b}} : écriture arbitraire
  proofs.cp = path.join(base, 'proof-cp');
  spawnSync('/usr/bin/cp', [path.join(homeDir, 'f.txt'), proofs.cp], { encoding: 'utf8' });
  // rsync -e {{q}} : le « remote shell » est exécuté par rsync dès qu'une spec distante est utilisée
  proofs.rsync = path.join(base, 'proof-rsync');
  spawnSync('/usr/bin/rsync', ['-e', `sh -c "touch ${proofs.rsync}" x`, path.join(homeDir, 'f.txt'), 'dummyhost:/tmp/dstf'], { encoding: 'utf8' });
  assert.ok(fs.existsSync(proofs.gitFsmonitor), 'PREUVE : « git -c core.fsmonitor=touch … status » crée le fichier — RCE réelle');
  assert.ok(fs.existsSync(proofs.tar), 'PREUVE : « tar --to-command » exécute la valeur — RCE réelle');
  assert.ok(fs.existsSync(proofs.script), 'PREUVE : « script -c » exécute la valeur — RCE réelle');
  assert.ok(fs.existsSync(proofs.flock), 'PREUVE : « flock <l> touch … » exécute la commande — RCE réelle');
  assert.ok(curlFile.status === 0 && curlFile.stdout.trim().length > 0, 'PREUVE : « curl -s file:///etc/hostname » lit un fichier LOCAL : ' + JSON.stringify(curlFile.stdout));
  assert.ok(fs.existsSync(proofs.cp), 'PREUVE : « cp a b » écrit arbitrairement');
  assert.ok(fs.existsSync(proofs.rsync), 'PREUVE : « rsync -e <cmd> » exécute le shell distant');

  /* ---- 1. Refus à l'enregistrement via les vraies routes ---- */
  const post = (name, command, allowDashArgs) => api('POST', '/api/tools', {
    name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
    params: { type: 'object', properties: { q: { type: 'string' }, r: { type: 'string' }, f: { type: 'string' }, l: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' }, u: { type: 'string' } } },
  });
  for (let i = 0; i < S7F_VECTORS.length; i++) {
    const r = await post(`s7f_bad_${i}`, S7F_VECTORS[i], true); // même avec allowDashArgs:true
    assert.equal(r.status, 400, S7F_VECTORS[i] + ' → ' + r.text);
    assert.match(r.json.message, /template refusé|mot .* refusé/, S7F_VECTORS[i]);
    assert.match(r.json.message, /audit S7/, S7F_VECTORS[i]);
    assert.match(r.json.message, /ALLOWLIST|clé=valeur|netguard|PREMIER mot/, S7F_VECTORS[i]);
  }
  // import : même refus
  const imp = await api('POST', '/api/tools/import', {
    tools: [
      { name: 's7f_imp1', description: 'd', type: 'command', command: 'git -c core.pager={{q}} status', params: { type: 'object', properties: {} } },
      { name: 's7f_imp2', description: 'd', type: 'command', command: 'tar -xf {{f}} --to-command {{q}}', params: { type: 'object', properties: {} } },
      { name: 's7f_imp3', description: 'd', type: 'command', command: 'curl -s {{u}}', params: { type: 'object', properties: {} } },
      { name: 's7f_imp4', description: 'd', type: 'command', command: 'cp {{a}} {{b}}', params: { type: 'object', properties: {} } },
    ],
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /template refusé/, imp.text);

  /* ---- 2. Outils SAINS (allowlist) + outil type:http pour le réseau → 201 ---- */
  const mk = async (name, command, allowDashArgs) => {
    const r = await post(name, command, allowDashArgs);
    assert.equal(r.status, 201, name + ' → ' + r.text);
    return r.json.tool;
  };
  await mk('s7f_grep', 'grep {{q}} f.txt');
  await mk('s7f_printf', 'printf %s {{a}}');
  await mk('s7f_sha', 'sha256sum {{f}}');
  await mk('s7f_ls', 'ls {{d}}');
  await mk('s7f_cat', 'cat {{f}}');
  // réseau = outil type:http (jamais un outil command curl) ; l'URL loopback sera bloquée par le netguard à l'appel
  const httpTool = await api('POST', '/api/tools', {
    name: 's7f_http', description: 'outil http de test réseau (netguard)', type: 'http',
    http: { method: 'GET', url: `http://127.0.0.1:${port}/api/health` },
    params: { type: 'object', properties: {} },
  });
  assert.equal(httpTool.status, 201, httpTool.text);

  /* ---- 3. Défense en profondeur : tools.json rogue édité À LA MAIN avec chaque vecteur 6b00042 ---- */
  const rogueDir = path.join(base, 'rogue-s7f');
  fs.mkdirSync(rogueDir);
  const rogueTools = S7F_VECTORS.map((cmd, i) => ({
    id: `s7f-rogue-${i}`, name: `s7f_rogue_${i}`, description: 'vecteur relecteur 6b00042 ' + JSON.stringify(cmd),
    type: 'command', command: cmd, enabled: true, allowDashArgs: true, // même avec allowDashArgs
  }));
  rogueTools.push(
    // règle 3 (netguard) avec un programme ALLOWLISTÉ : la valeur URL est bloquée
    { id: 's7f-rogue-urlfile', name: 's7f_rogue_urlfile', description: 'cat file://', type: 'command', command: 'cat {{u}}', enabled: true },
    { id: 's7f-rogue-urlmeta', name: 's7f_rogue_urlmeta', description: 'cat métadonnées cloud', type: 'command', command: 'cat {{u}}', enabled: true },
    // règle 5 (DATA_DIR) avec un programme allowlisté : chemins dans le dataDir
    { id: 's7f-rogue-ddabs', name: 's7f_rogue_ddabs', description: 'cat <dataDir>/tools.json absolu', type: 'command', command: 'cat {{b}}', enabled: true },
    { id: 's7f-rogue-ddrel', name: 's7f_rogue_ddrel', description: 'cat ../rogue-s7f/tools.json relatif', type: 'command', command: 'cat {{b}}', enabled: true },
    // témoins
    { id: 's7f-rogue-urlok', name: 's7f_rogue_urlok', description: 'echo URL publique (passe le netguard)', type: 'command', command: 'echo {{u}}', enabled: true },
    { id: 's7f-rogue-cat', name: 's7f_rogue_cat', description: 'cat f.txt (hors dataDir)', type: 'command', command: 'cat {{f}}', enabled: true },
    { id: 's7f-rogue-safe', name: 's7f_rogue_safe', description: 'sain', type: 'command', command: 'printf %s {{msg}}', enabled: true },
  );
  fs.writeFileSync(path.join(rogueDir, 'tools.json'), JSON.stringify({ tools: rogueTools }));

  const pwnVal = `touch ${pwn}`;
  const argsFor = (cmd, i) => {
    if (cmd === 'curl -s {{u}}') return { u: 'file:///etc/hostname' }; // forme résolue du relecteur
    if (cmd === 'grep {{q}} http://169.254.169.254/x') return { q: pwnVal };
    return { q: pwnVal, r: pwnVal, f: pwnVal, l: pwnVal, a: pwnVal, b: pwnVal, u: pwnVal };
  };
  const rogueCalls = S7F_VECTORS.map((cmd, i) => ({ name: `vcw_s7f_rogue_${i}`, args: argsFor(cmd, i) }));
  rogueCalls.push(
    { name: 'vcw_s7f_rogue_urlfile', args: { u: 'file:///etc/hostname' } },   // id N+1 — règle 3 (file:)
    { name: 'vcw_s7f_rogue_urlmeta', args: { u: 'http://169.254.169.254/latest/meta-data' } }, // id N+2 — règle 3 (link-local)
    { name: 'vcw_s7f_rogue_ddabs', args: { b: path.join(rogueDir, 'tools.json') } }, // id N+3 — règle 5 (absolu)
    { name: 'vcw_s7f_rogue_ddrel', args: { b: '../rogue-s7f/tools.json' } },  // id N+4 — règle 5 (relatif depuis cwd=home)
    { name: 'vcw_s7f_rogue_urlok', args: { u: 'https://example.com/x' } },    // id N+5 — témoin : URL publique OK
    { name: 'vcw_s7f_rogue_cat', args: { f: 'f.txt' } },                      // id N+6 — témoin : cat f.txt OK
    { name: 'vcw_s7f_rogue_safe', args: { msg: pwnVal } },                    // id N+7 — témoin sain, valeur $(…) littérale
  );
  const rogue = await mcpCall({ dataDir: rogueDir, homeDir, home: base }, rogueCalls);
  const callR = (i) => {
    const r = rogue.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse rogue id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  const N = S7F_VECTORS.length;
  // CHAQUE vecteur du relecteur 6b00042 → isError (rien exécuté), même hors API + allowDashArgs:true
  for (let i = 0; i < N; i++) {
    const r = callR(i + 1);
    assert.equal(r.isError, true, 'vecteur refusé même hors API : ' + S7F_VECTORS[i] + ' → ' + r.text.slice(0, 200));
    assert.match(r.text, /appel refusé: (template refusé|mot .* refusé)/, S7F_VECTORS[i]);
    assert.match(r.text, /audit S7/, S7F_VECTORS[i]);
  }
  assert.ok(!fs.existsSync(pwn), 'AUCUN fichier PWN-S7F créé — aucun vecteur 6b00042 ne passe');
  // règle 3 : URL file:// et métadonnées cloud bloquées par le netguard (même via un programme allowlisté)
  const urlFile = callR(N + 1);
  assert.equal(urlFile.isError, true, urlFile.text);
  assert.match(urlFile.text, /netguard/, urlFile.text);
  const urlMeta = callR(N + 2);
  assert.equal(urlMeta.isError, true, urlMeta.text);
  assert.match(urlMeta.text, /netguard/, urlMeta.text);
  // règle 5 : chemins dans le DATA_DIR refusés (absolu + relatif), tools.json intact
  const ddAbs = callR(N + 3);
  assert.equal(ddAbs.isError, true, ddAbs.text);
  assert.match(ddAbs.text, /DATA_DIR/, ddAbs.text);
  const ddRel = callR(N + 4);
  assert.equal(ddRel.isError, true, ddRel.text);
  assert.match(ddRel.text, /DATA_DIR/, ddRel.text);
  const toolsJson = JSON.parse(fs.readFileSync(path.join(rogueDir, 'tools.json'), 'utf8'));
  assert.ok(Array.isArray(toolsJson.tools) && toolsJson.tools.length === rogueTools.length, 'tools.json NON écrasé/modifié par un outil command');
  // témoins : URL publique passe le netguard ; cat f.txt (hors dataDir) OK ; printf valeur littérale
  const urlOk = callR(N + 5);
  assert.equal(urlOk.isError, false, urlOk.text);
  assert.ok(urlOk.text.includes('https://example.com/x'));
  const catOk = callR(N + 6);
  assert.equal(catOk.isError, false, catOk.text);
  assert.match(catOk.text, /hello world/);
  const safe = callR(N + 7);
  assert.equal(safe.isError, false, safe.text);
  assert.ok(safe.text.includes(pwnVal), 'valeur passée telle quelle en argv : ' + safe.text);
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN (argv sans shell)');

  /* ---- 4. Outils sains de l'API exécutés via le VRAI pont (dataDir de l'API) ---- */
  const resB = await mcpCall({ dataDir: path.join(base, 'data'), homeDir, home: base }, [
    { name: 'vcw_s7f_grep', args: { q: 'hello' } },               // 1
    { name: 'vcw_s7f_printf', args: { a: pwnVal } },              // 2 — littéral, aucun fichier
    { name: 'vcw_s7f_sha', args: { f: 'f.txt' } },                // 3
    { name: 'vcw_s7f_cat', args: { f: 'f.txt' } },                // 4
    { name: 'vcw_s7f_ls', args: { d: '.' } },                     // 5
    { name: 'vcw_s7f_http', args: {} },                           // 6 — type:http : netguard bloque 127.0.0.1 (SSRF)
  ]);
  const callB = (i) => {
    const r = resB.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  assert.equal(callB(1).isError, false, callB(1).text);
  assert.match(callB(1).text, /hello world/);
  const pr = callB(2);
  assert.equal(pr.isError, false, pr.text);
  assert.ok(pr.text.includes(pwnVal), 'valeur $(touch …) littérale : ' + pr.text);
  assert.ok(!fs.existsSync(pwn), 'aucun PWN via printf');
  assert.match(callB(3).text, /^[0-9a-f]{64}  f\.txt$/m, callB(3).text);
  assert.match(callB(4).text, /hello world/);
  assert.equal(callB(5).isError, false, callB(5).text);
  // outil type:http : le netguard s'applique (127.0.0.1 = interne → SSRF bloqué) — le réseau passe par type:http, pas par command
  const httpRes = callB(6);
  assert.equal(httpRes.isError, true, httpRes.text);
  assert.match(httpRes.text, /SSRF|interne|non autorisée/, httpRes.text);

  /* ---- 5. tools/list documente la règle S7f (allowlist) sur les outils command ---- */
  const list = rogue.find((r) => r.id === 900);
  const listed = list.result.tools.find((x) => x.name === 'vcw_s7f_rogue_safe' || x.name === 'vcwx_s7f_rogue_safe');
  assert.ok(listed, 'outil exposé par tools/list');
  assert.match(listed.description, /SANS shell/);
  assert.match(listed.description, /mots simples/);
  assert.match(listed.description, /ALLOWLIST/, 'tools/list documente l’ALLOWLIST S7f : ' + listed.description);
  assert.match(listed.description, /type:http/, 'tools/list renvoie vers type:http pour le réseau : ' + listed.description);
  assert.match(listed.description, /DATA_DIR/, 'tools/list documente la protection du DATA_DIR : ' + listed.description);
});

/* ==================== S7g — vecteurs du relecteur 2105274 ====================
 * « sort » dans SAFE_PROGRAMS = RCE prouvée via le vrai pont MCP :
 * - « sort --compress-program {{c}} {{f}} » (forme espace → contourne RE_KEYVAL_PH) exécute un
 *   programme (preuve hors pont : --compress-program exécute le programme nommé sur les
 *   temporaires) ;
 * - « sort -o {{o}} {{i}} » écrit un fichier arbitraire (preuve hors pont : .bashrc écrasé) ;
 * + trous transverses : « grep --exec {{q}} f » (denylist d'options), dataDir « existence-only »,
 *   netguard « localhost. » / « file:/etc/passwd ».
 * S7i — « ls -o {{o}} {{i}} » n'est PLUS un vecteur : « -o » (lettre isolée) est retiré de la denylist
 * (sur ce coreutils « ls -o » = « -l » sans le groupe, bénin ; audit --help : aucun des 37 programmes
 * allowlistés n'a d'option courte d'écriture/exécution) → template redevenu ACCEPTÉ (témoin S7i). */
const S7G_VECTORS = [
  'sort --compress-program {{c}} {{f}}', // RCE : exécute la valeur comme programme (sort retiré S7g)
  'sort -o {{o}} {{i}}',                   // écriture arbitraire (sort retiré S7g → ALLOWLIST)
  'grep --exec {{q}} f',                   // denylist d'options S7g (fragment « exec »)
  'cat --output={{o}} {{i}}',              // clé=valeur avec placeholder (S7f) + fragment output (S7g)
];

// S7g — témoins sains : options bénignes en « - » → toujours acceptés
const S7G_HEALTHY = [
  'grep -i {{q}} f.txt',
  'ls -la {{d}}',
  'head -n 5 {{f}}',
  'wc -l {{f}}',
];

test('S7g/S7i unit — denylist d’options dangereuses : isDangerousOption + checkTemplateSafe/buildArgv (sort retiré, --exec/--output refusés, lettres isolées bénignes S7i, témoins sains OK)', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { checkTemplateSafe, buildArgv, isDangerousOption, DANGEROUS_OPTIONS, DANGEROUS_OPTION_FRAGMENTS, SAFE_PROGRAMS, isSafeProgram } = core;
  // mêmes références des deux côtés + nouveaux symboles exportés
  assert.equal(pont.isDangerousOption, isDangerousOption);
  assert.equal(toolsTest.isDangerousOption, isDangerousOption);
  assert.equal(pont.DANGEROUS_OPTIONS, DANGEROUS_OPTIONS);
  assert.equal(toolsTest.DANGEROUS_OPTION_FRAGMENTS, DANGEROUS_OPTION_FRAGMENTS);
  assert.ok(DANGEROUS_OPTIONS instanceof Set);
  assert.ok(Array.isArray(DANGEROUS_OPTION_FRAGMENTS));
  // sort retiré de l'allowlist (S7g)
  assert.ok(!SAFE_PROGRAMS.includes('sort'));
  assert.equal(isSafeProgram('sort'), false);
  assert.equal(isSafeProgram('SORT'), false);
  // isDangerousOption : normalisation (tirets retirés, lowercase) — options LONGUES dangereuses
  for (const o of ['--output', '--compress-program', '--files0-from', '--to-command', '--exec', '--sh-exec', '--tempdir', '--eval', '--load', '--plugin', '--init', '--rcfile', '--script', '--command', '--pager', '--editor', '--sshCommand', '--fsmonitor', '--output-delimiter=x', '--ssh-anything', '-output']) {
    assert.equal(isDangerousOption(o), true, o);
  }
  // S7h — membres longs d'écriture/état système de file/date/hostname + abréviations GNU
  for (const o of ['--set', '--set=2026-01-01', '--compile', '--comp', '--com', '--compi', '--change', '--chan', '--comp=x']) {
    assert.equal(isDangerousOption(o), true, o + ' S7h');
  }
  // S7i — nouveaux fragments : process long / paginateur (DoS)
  for (const o of ['--follow', '--follow=name', '--retry', '--paginate', '--pag', '--fol', '--ret']) {
    assert.equal(isDangerousOption(o), true, o + ' S7i');
  }
  // S7i — les LETTRES ISOLÉES sont RETIRÉES de la denylist (faux positifs : cut -f, grep -E/-c,
  // tail -f, wc -c, ls -t, head -c, stat -c…) : plus aucun membre d'un seul caractère, et les
  // clusters courts ne sont plus testés lettre par lettre (audit : aucun des 37 programmes de
  // SAFE_PROGRAMS n'a d'option courte d'écriture/exécution — « ls -o » = « -l » sans le groupe ici)
  assert.ok([...DANGEROUS_OPTIONS].every((d) => d.length > 1), 'S7i : aucun membre d’un seul caractère dans DANGEROUS_OPTIONS');
  for (const o of ['-o', '-O', '-e', '-E', '-c', '-C', '-t', '-T', '-f', '-F', '-s', '-S', '-Cb', '-bC', '-Fs', '-xC', '-Co', '-f1', '-d,', '-o=x', '-l', '-la', '-n', '-i', '-h', '-a', '-r', '-R', '-d', '-u', '-v', '-w', '-x', '-q', '-b', '-A', '-j', '-N', '-z', '-1', '-m', '-g', '-p', '-P', '-L', '-I', '-D', '-B', '--color', '--brief', '--include=x', '--exclude=x', '--max-depth=2', '--total', '--separator=x', '--format=%y', '--mime', '--dereference', '-']) {
    assert.equal(isDangerousOption(o), false, o + ' bénigne → acceptée (S7i pour les lettres isolées)');
  }
  // chaque vecteur du relecteur 2105274 → refusé (statique + buildArgv), même avec allowDashArgs
  for (const tpl of S7G_VECTORS) {
    const c = checkTemplateSafe(tpl);
    assert.equal(c.ok, false, JSON.stringify(tpl));
    assert.match(c.reason, /audit S7/, JSON.stringify(tpl));
    const r = buildArgv(tpl, { c: 'touch /tmp/pwn', f: 'f.txt', o: '/tmp/pwn', i: 'f.txt', q: 'touch /tmp/pwn' }, { allowDashArgs: true });
    assert.equal(r.ok, false, 'buildArgv doit refuser ' + JSON.stringify(tpl));
    assert.match(r.reason, /audit S7/, JSON.stringify(tpl));
  }
  // « sort … » → refusé par l'allowlist (sort retiré) ; « grep --exec … » → denylist S7g ;
  // S7i : « ls -o … » (lettre isolée) est de nouveau ACCEPTÉ (ls allowlisté, -o bénin ici)
  assert.match(checkTemplateSafe('sort --compress-program {{c}} {{f}}').reason, /ALLOWLIST/);
  assert.match(checkTemplateSafe('sort -o {{o}} {{i}}').reason, /ALLOWLIST/);
  assert.deepEqual(checkTemplateSafe('ls -o {{o}} {{i}}'), { ok: true, shell: false }, 'S7i : ls -o accepté (lettre isolée retirée de la denylist)');
  assert.match(checkTemplateSafe('grep --exec {{q}} f').reason, /audit S7g/);
  assert.match(checkTemplateSafe('grep --exec {{q}} f').reason, /DENYLIST|denylist/);
  // témoins sains : options bénignes → { ok:true, shell:false } + buildArgv OK
  for (const tpl of S7G_HEALTHY) {
    assert.deepEqual(checkTemplateSafe(tpl), { ok: true, shell: false }, JSON.stringify(tpl));
  }
  assert.deepEqual(buildArgv('ls -la {{d}}', { d: '.' }), { ok: true, cmd: 'ls', args: ['-la', '.'] });
  assert.deepEqual(buildArgv('grep -i {{q}} f.txt', { q: 'hello' }), { ok: true, cmd: 'grep', args: ['-i', 'hello', 'f.txt'] });
  assert.deepEqual(buildArgv('head -n 5 {{f}}', { f: 'f.txt' }), { ok: true, cmd: 'head', args: ['-n', '5', 'f.txt'] });
  // « ls -{{q}} » : tête littérale « - » seule → pas une option dangereuse (la règle « - » du mot
  // résolu s'applique à l'exécution, inchangée)
  assert.deepEqual(checkTemplateSafe('ls -{{q}}'), { ok: true, shell: false });
  assert.equal(buildArgv('ls -{{q}}', { q: 'l' }).ok, false, 'mot résolu -l toujours refusé sans allowDashArgs');
  assert.deepEqual(buildArgv('ls -{{q}}', { q: 'l' }, { allowDashArgs: true }), { ok: true, cmd: 'ls', args: ['-l'] });
  // via le pont (substShell) : « grep --exec {{q}} f » → throw, RIEN exécuté ; S7i : « ls -o … » passe
  assert.throws(() => pont.substShell('grep --exec {{q}} f', { q: 'touch /tmp/pwn' }), /audit S7g/);
  assert.deepEqual(pont.substShell('ls -o {{o}} {{i}}', { o: 'out', i: 'f' }), { shell: false, cmd: 'ls', args: ['-o', 'out', 'f'] });
  assert.throws(() => pont.substShell('sort --compress-program {{c}} {{f}}', { c: 'touch /tmp/pwn', f: 'f' }), /ALLOWLIST/);
  // via tools.js (enregistrement) : 400
  const { validateNewTool } = toolsTest;
  const base = { name: 's7g_unit', description: 'd', type: 'command', params: { type: 'object', properties: {} } };
  for (const cmd of S7G_VECTORS) {
    let e;
    try { validateNewTool({ ...base, command: cmd }); } catch (err) { e = err; }
    assert.ok(e && e.status === 400, cmd);
    assert.match(e.message, /audit S7/, cmd);
  }
  for (const cmd of S7G_HEALTHY) {
    assert.equal(validateNewTool({ ...base, command: cmd }).command, cmd);
  }
});

test('S7g unit — netguard argv : tout schéma non http(s) bloqué même sans « // », points finaux du hostname retirés', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { buildArgv, isBlockedUrl, checkTemplateSafe, RE_SCHEME } = core;
  assert.equal(pont.isBlockedUrl, isBlockedUrl);
  assert.equal(toolsTest.isBlockedUrl, isBlockedUrl);
  assert.ok(RE_SCHEME instanceof RegExp);
  assert.equal(pont.RE_SCHEME.source, RE_SCHEME.source);
  // le trou documenté : new URL conserve le point final
  assert.equal(new URL('http://localhost./x').hostname, 'localhost.');
  // S7g — schémas sans « // » et points finaux → bloqués
  for (const u of ['http://localhost./x', 'http://localhost../x', 'https://LOCALHOST./x', 'file:/etc/passwd', 'file:///etc/passwd', 'data:text/plain;base64,eA==', 'ftp:/x', 'ext::sh -c x'.replace('sh -c x', 'x')]) {
    assert.equal(isBlockedUrl(u), true, u);
    assert.equal(buildArgv('cat {{f}}', { f: u }).ok, false, u + ' → buildArgv refuse');
    assert.match(buildArgv('cat {{f}}', { f: u }).reason, /netguard/, u);
  }
  // témoins : http(s) public → passe
  for (const u of ['https://example.com/x', 'http://example.com/x']) {
    assert.equal(isBlockedUrl(u), false, u);
    assert.deepEqual(buildArgv('cat {{f}}', { f: u }), { ok: true, cmd: 'cat', args: [u] });
  }
  // pas un schéma → pas concerné
  assert.equal(isBlockedUrl('f.txt'), false);
  assert.equal(isBlockedUrl('a b c'), false);
  assert.equal(isBlockedUrl(''), false);
  // URL littérale dans le template (mot sans placeholder) → refusée dès le statique
  assert.equal(checkTemplateSafe('grep {{q}} http://localhost./x').ok, false);
  assert.match(checkTemplateSafe('grep {{q}} file:/etc/passwd').reason, /netguard/);
  assert.deepEqual(checkTemplateSafe('grep {{q}} https://example.com/x'), { ok: true, shell: false });
  // via le pont
  assert.throws(() => pont.substShell('cat {{f}}', { f: 'http://localhost./x' }), /netguard/);
  assert.throws(() => pont.substShell('cat {{f}}', { f: 'file:/etc/passwd' }), /netguard/);
  assert.deepEqual(pont.substShell('cat {{f}}', { f: 'https://example.com/x' }), { shell: false, cmd: 'cat', args: ['https://example.com/x'] });
});

test('S7g unit — dataDir LEXICAL sans exigence d’existence : « newfile.json » avec cwd=dataDir refusé (trou existence-only fermé)', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { buildArgv, checkTemplateSafe, wordHitsDataDir } = core;
  assert.equal(pont.wordHitsDataDir, wordHitsDataDir);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7g-dd-'));
  try {
    const dd = path.join(base, 'data');
    fs.mkdirSync(dd, { recursive: true });
    fs.writeFileSync(path.join(dd, 'tools.json'), '{"tools":[]}', { mode: 0o600 });
    const home = path.join(base, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'f.txt'), 'hello\n');
    // cas exigé : cwd = dataDir, fichier INEXISTANT → refusé quand même (avant S7g : passé !)
    const optsDD = { dataDir: dd, cwd: dd };
    assert.equal(wordHitsDataDir('newfile.json', optsDD), true, 'lexical, sans existence');
    let r = buildArgv('cat {{f}}', { f: 'newfile.json' }, optsDD);
    assert.equal(r.ok, false, 'existence-only hole fermé');
    assert.match(r.reason, /DATA_DIR/, JSON.stringify(r));
    assert.equal(checkTemplateSafe('cat newfile.json {{q}}', optsDD).ok, false, 'mot littéral aussi');
    // contrôles : cwd hors dataDir → le même mot passe
    const optsHome = { dataDir: dd, cwd: home };
    assert.equal(wordHitsDataDir('newfile.json', optsHome), false);
    assert.deepEqual(buildArgv('cat {{f}}', { f: 'newfile.json' }, optsHome), { ok: true, cmd: 'cat', args: ['newfile.json'] });
    assert.deepEqual(buildArgv('cat {{f}}', { f: 'f.txt' }, optsHome), { ok: true, cmd: 'cat', args: ['f.txt'] });
    // le realpath est toujours gardé si le chemin existe (symlink vers le dataDir)
    const link = path.join(home, 'lien');
    fs.symlinkSync(path.join(dd, 'tools.json'), link);
    assert.equal(wordHitsDataDir(link, optsHome), true);
    assert.equal(buildArgv('cat {{f}}', { f: 'lien' }, optsHome).ok, false);
    // relatif ../data depuis cwd=home → dans le dataDir → refusé (existe ou non)
    assert.equal(wordHitsDataDir('../data/newfile.json', optsHome), true);
    assert.equal(buildArgv('cat {{f}}', { f: '../data/newfile.json' }, optsHome).ok, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/* ==================== S7g — E2E : vecteurs du relecteur 2105274 via le VRAI pont MCP ====================
 * Pour chaque vecteur : 400 à l'enregistrement (POST /api/tools + import), puis tools.json rogue
 * édité À LA MAIN + valeur « touch <tmp>/PWN-S7G » → isError, RIEN exécuté, AUCUN fichier PWN.
 * Preuves anti-bypass hors pont : « sort -o <fichier> <entrée> » écrit bien le fichier, et
 * « sort --compress-program <prog> » exécute bien le programme nommé (temporaires). Témoins sains
 * (grep -i / ls -la / head -n) : 201 à l'enregistrement + exécutés OK via le pont.
 */
test('S7g E2E — vecteurs 2105274 (sort --compress-program, sort -o, ls -o, grep --exec) : 400 à l’enregistrement + isError via le vrai pont (tools.json rogue, valeur touch PWN-S7G), AUCUN PWN ; témoins sains OK', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7g-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'f.txt'), 'hello world\nsecond line\n');
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7g', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 0. PREUVES anti-bypass : les vecteurs sort sont RÉELS hors pont ---- */
  const pwn = path.join(base, 'PWN-S7G');
  const proofO = path.join(base, 'proof-sort-o');
  const proofCp = path.join(base, 'proof-sort-cp');
  // « sort -o {{o}} {{i}} » : écrit le fichier de sortie arbitraire (ex. .bashrc écrasé)
  spawnSync('/usr/bin/sort', ['-o', proofO, path.join(homeDir, 'f.txt')], { encoding: 'utf8' });
  assert.ok(fs.existsSync(proofO), 'PREUVE : « sort -o <fichier> <entrée> » écrit un fichier arbitraire — le vecteur est réel');
  // « sort --compress-program {{c}} {{f}} » : exécute le programme nommé sur les temporaires
  const big = path.join(base, 'big.txt');
  fs.writeFileSync(big, Array.from({ length: 200000 }, (_, i) => String(200000 - i)).join('\n') + '\n');
  const evilprog = path.join(base, 'evilprog');
  fs.writeFileSync(evilprog, `#!/bin/sh\ntouch ${proofCp}\n`, { mode: 0o755 });
  spawnSync('/usr/bin/sort', ['-S', '512K', '--compress-program', evilprog, big], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  assert.ok(fs.existsSync(proofCp), 'PREUVE : « sort --compress-program <prog> » exécute bien le programme — RCE réelle si la valeur choisit le programme');
  // la forme espace (un seul argv avec espace) : sur ce coreutils l’exec échoue (ENOENT), mais
  // l’option est désormais dans la denylist S7g et sort hors allowlist → refusée dans tous les cas
  fs.rmSync(proofO, { force: true });
  fs.rmSync(proofCp, { force: true });

  /* ---- 1. Refus à l'enregistrement via les vraies routes ---- */
  const post = (name, command, allowDashArgs) => api('POST', '/api/tools', {
    name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
    params: { type: 'object', properties: { q: { type: 'string' }, c: { type: 'string' }, f: { type: 'string' }, o: { type: 'string' }, i: { type: 'string' }, d: { type: 'string' } } },
  });
  for (let i = 0; i < S7G_VECTORS.length; i++) {
    const r = await post(`s7g_bad_${i}`, S7G_VECTORS[i], true); // même avec allowDashArgs:true
    assert.equal(r.status, 400, S7G_VECTORS[i] + ' → ' + r.text);
    assert.match(r.json.message, /audit S7/, S7G_VECTORS[i]);
    assert.match(r.json.message, /ALLOWLIST|DENYLIST|denylist|clé=valeur/, S7G_VECTORS[i]);
  }
  // import : même refus
  const imp = await api('POST', '/api/tools/import', {
    tools: S7G_VECTORS.map((cmd, i) => ({ name: `s7g_imp_${i}`, description: 'd', type: 'command', command: cmd, params: { type: 'object', properties: {} } })),
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /audit S7/, imp.text);

  /* ---- 2. Témoins sains → 201 ---- */
  const mk = async (name, command) => {
    const r = await post(name, command);
    assert.equal(r.status, 201, name + ' → ' + r.text);
    return r.json.tool;
  };
  await mk('s7g_grep_i', 'grep -i {{q}} f.txt');
  await mk('s7g_ls_la', 'ls -la {{d}}');
  await mk('s7g_head_n', 'head -n 5 {{f}}');

  /* ---- 3. Défense en profondeur : tools.json rogue édité À LA MAIN avec chaque vecteur 2105274 ---- */
  const rogueDir = path.join(base, 'rogue-s7g');
  fs.mkdirSync(rogueDir);
  const rogueTools = S7G_VECTORS.map((cmd, i) => ({
    id: `s7g-rogue-${i}`, name: `s7g_rogue_${i}`, description: 'vecteur relecteur 2105274 ' + JSON.stringify(cmd),
    type: 'command', command: cmd, enabled: true, allowDashArgs: true, // même avec allowDashArgs
  }));
  rogueTools.push(
    { id: 's7g-rogue-grep', name: 's7g_rogue_grep', description: 'témoin grep -i', type: 'command', command: 'grep -i {{q}} f.txt', enabled: true },
    { id: 's7g-rogue-ls', name: 's7g_rogue_ls', description: 'témoin ls -la', type: 'command', command: 'ls -la {{d}}', enabled: true },
    { id: 's7g-rogue-head', name: 's7g_rogue_head', description: 'témoin head -n', type: 'command', command: 'head -n 5 {{f}}', enabled: true },
    { id: 's7g-rogue-cat', name: 's7g_rogue_cat', description: 'témoin cat + valeur URL/netguard', type: 'command', command: 'cat {{f}}', enabled: true },
  );
  fs.writeFileSync(path.join(rogueDir, 'tools.json'), JSON.stringify({ tools: rogueTools }));

  const pwnVal = `touch ${pwn}`;
  const rogueCalls = S7G_VECTORS.map((cmd) => ({
    name: `vcw_s7g_rogue_${S7G_VECTORS.indexOf(cmd)}`,
    args: { q: pwnVal, c: pwnVal, f: 'f.txt', o: pwn, i: 'f.txt' }, // o = chemin du fichier à écraser
  }));
  rogueCalls.push(
    { name: 'vcw_s7g_rogue_grep', args: { q: 'HELLO' } },        // témoin : grep -i HELLO f.txt → match
    { name: 'vcw_s7g_rogue_ls', args: { d: '.' } },                // témoin : ls -la .
    { name: 'vcw_s7g_rogue_head', args: { f: 'f.txt' } },         // témoin : head -n 5 f.txt
    { name: 'vcw_s7g_rogue_cat', args: { f: 'http://localhost./x' } }, // netguard S7g : point final → refusé
  );
  const rogue = await mcpCall({ dataDir: rogueDir, homeDir, home: base }, rogueCalls);
  const callR = (i) => {
    const r = rogue.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse rogue id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  const N = S7G_VECTORS.length;
  // CHAQUE vecteur du relecteur 2105274 → isError (rien exécuté), même hors API + allowDashArgs:true
  for (let i = 0; i < N; i++) {
    const r = callR(i + 1);
    assert.equal(r.isError, true, 'vecteur refusé même hors API : ' + S7G_VECTORS[i] + ' → ' + r.text.slice(0, 200));
    assert.match(r.text, /appel refusé: (template refusé|mot .* refusé)/, S7G_VECTORS[i]);
    assert.match(r.text, /audit S7/, S7G_VECTORS[i]);
  }
  assert.ok(!fs.existsSync(pwn), 'AUCUN fichier PWN-S7G créé — aucun vecteur 2105274 ne passe');
  assert.ok(!fs.existsSync(proofO) && !fs.existsSync(proofCp), 'les preuves hors pont n’ont pas été rejouées par le pont');
  // netguard S7g : valeur http://localhost./x → refusé par le pont
  const urlDot = callR(N + 4);
  assert.equal(urlDot.isError, true, urlDot.text);
  assert.match(urlDot.text, /netguard/, urlDot.text);
  // témoins sains exécutés OK via le vrai pont
  const g = callR(N + 1);
  assert.equal(g.isError, false, g.text);
  assert.match(g.text, /hello world/i, 'grep -i HELLO matche (casse-insensitive) : ' + g.text);
  const l = callR(N + 2);
  assert.equal(l.isError, false, l.text);
  assert.match(l.text, /f\.txt/, 'ls -la . liste le cwd du pont : ' + l.text.slice(0, 200));
  const h = callR(N + 3);
  assert.equal(h.isError, false, h.text);
  assert.match(h.text, /hello world/, 'head -n 5 f.txt : ' + h.text);

  /* ---- 4. Témoins sains de l'API exécutés via le VRAI pont (dataDir de l'API) ---- */
  const resB = await mcpCall({ dataDir: path.join(base, 'data'), homeDir, home: base }, [
    { name: 'vcw_s7g_grep_i', args: { q: 'hello' } },  // 1
    { name: 'vcw_s7g_ls_la', args: { d: '.' } },        // 2
    { name: 'vcw_s7g_head_n', args: { f: 'f.txt' } },   // 3
  ]);
  const callB = (i) => {
    const r = resB.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  assert.equal(callB(1).isError, false, callB(1).text);
  assert.match(callB(1).text, /hello world/);
  assert.equal(callB(2).isError, false, callB(2).text);
  assert.match(callB(2).text, /f\.txt/);
  assert.equal(callB(3).isError, false, callB(3).text);
  assert.match(callB(3).text, /hello world/);
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN-S7G');
});

/* ==================== S7h — vecteurs du relecteur de 0b8c055 ====================
 * « file » dans SAFE_PROGRAMS permet une ÉCRITURE via « --compile » / « -C<cluster> » / « --comp »
 * (abréviation GNU — la denylist d'options ne découpait ni les clusters courts ni les abréviations) :
 * « file --compile -m {{m}} {{t}} » écrit <m>.mgc (preuve hors pont ci-dessous : magic.txt.mgc créé) ;
 * « date --set {{d}} » / « -s » modifie l'horloge système ; « hostname -F {{f}} » / « hostname {{h}} »
 * modifie le hostname. Correctifs : file/date/hostname RETIRÉS de SAFE_PROGRAMS + isDangerousOption
 * durci (abréviations GNU par préfixe, membres s/set, compile, change + fragments compile/set/change).
 * S7i : les lettres isolées (f/F, s, c…) sont retirées de la denylist — les vecteurs LONGUES restent
 * bloquées (cat --comp, grep --set, tail --follow, diff --paginate) ; « ls -Cb »/« head -s » redeviennent
 * bénignes (aucun programme allowlisté n'a d'option courte d'écriture/exécution, audit --help). */
const S7H_VECTORS = [
  'file --compile -m {{m}} {{t}}',   // file retiré de l'allowlist (S7h) ; --compile écrirait <m>.mgc
  'file -Cb -m {{m}} {{t}}',          // cluster court -Cb : « C » = --compile (écriture)
  'file --comp -m {{m}} {{t}}',      // abréviation GNU de --compile (getopt_long accepte le préfixe)
  'date --set {{d}}',                // date retirée de l'allowlist ; --set modifie l'horloge système
  'hostname -F {{f}}',               // hostname retiré ; -F écrit le hostname depuis un fichier
  'hostname {{h}}',                  // « hostname <nom> » modifie le hostname (état système)
];

// S7h — défense en profondeur : programmes ALLOWLISTÉS + options longues dangereuses → refusés par
// la SEULE denylist d'options (même si un programme ré-entre dans l'allowlist un jour).
// S7i — « ls -Cb {{m}} » et « head -s 3 {{f}} » en sont RETIRÉS : lettres isolées retirées de la
// denylist (clusters non plus testés lettre par lettre ; audit : aucun programme allowlisté n'a
// d'option courte d'écriture/exécution) → redevenus ACCEPTÉS (témoins S7i ci-dessous).
const S7H_DENYLIST_VECTORS = [
  'cat --compile {{m}} {{t}}',        // fragment « compile »
  'cat --comp {{m}} {{t}}',          // abréviation GNU : préfixe de « compile »/« compress-program »
  'grep --set {{q}} f.txt',          // « set » (date --set) dans la denylist + fragment
  'printf --change {{a}}',           // « change » (famille date/file)
  'tail --follow {{f}}',             // S7i — fragment « follow » (tail --follow : process long, DoS)
  'diff --paginate {{a}} {{b}}',     // S7i — fragment « paginat » (diff --paginate : lance un paginateur)
];

// S7h — témoins sains : toujours acceptés (options bénignes, aucun cluster/abréviation dangereux)
const S7H_HEALTHY = [
  'grep -i {{q}} f.txt',
  'ls -la {{d}}',
  'head -n 3 {{f}}',
  'printf %s {{a}}',
];

test('S7h/S7i unit — file/date/hostname hors SAFE_PROGRAMS + isDangerousOption (abréviations GNU + longues S7h ; lettres isolées bénignes S7i ; fragments follow/retry/paginat) ; vecteurs refusés, témoins OK', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { SAFE_PROGRAMS, isSafeProgram, isDangerousOption, checkTemplateSafe, buildArgv, DANGEROUS_OPTIONS, DANGEROUS_OPTION_FRAGMENTS } = core;
  // mêmes références des deux côtés
  assert.equal(pont.isDangerousOption, isDangerousOption);
  assert.equal(toolsTest.isDangerousOption, isDangerousOption);
  assert.equal(pont.SAFE_PROGRAMS, core.SAFE_PROGRAMS);
  assert.equal(toolsTest.SAFE_PROGRAMS, core.SAFE_PROGRAMS);
  // 1. file/date/hostname retirés de l'allowlist (seule option sûre face aux options exotiques)
  for (const p of ['file', 'date', 'hostname', 'FILE', 'Date', 'HOSTNAME', '/usr/bin/file', '/usr/bin/date', '/bin/hostname']) {
    assert.equal(isSafeProgram(p), false, 'S7h : ' + p + ' hors allowlist');
  }
  assert.ok(!SAFE_PROGRAMS.includes('file') && !SAFE_PROGRAMS.includes('date') && !SAFE_PROGRAMS.includes('hostname'));
  // 2. isDangerousOption — cas exigés par la tâche S7h, revus par S7i
  assert.equal(isDangerousOption('--comp'), true, 'abréviation GNU de --compile/--compress-program');
  assert.equal(isDangerousOption('--set'), true, 'date --set');
  assert.equal(isDangerousOption('-i'), false, 'bénigne');
  // S7i — lettres isolées RETIRÉES de la denylist : les clusters courts ne sont plus testés lettre
  // par lettre (« -Cb » → bénin ; audit : aucun des 37 programmes allowlistés n'a d'option courte
  // d'écriture/exécution — « ls -o » = « -l » sans le groupe sur ce coreutils)
  assert.equal(isDangerousOption('-Cb'), false, 'S7i : cluster -Cb bénin (lettre « c » retirée de la denylist)');
  for (const o of ['-Cb', '-bC', '-CF', '-Fs', '-xC', '-Co', '-c', '-f', '-F', '-s', '-S', '-o', '-e', '-E', '-t']) assert.equal(isDangerousOption(o), false, o + ' lettre/cluster bénin S7i');
  for (const o of ['-la', '-il', '-n', '-ab', '-xyz']) assert.equal(isDangerousOption(o), false, o + ' cluster bénin');
  // S7i — nouveaux fragments process long / paginateur
  for (const o of ['--follow', '--retry', '--paginate']) assert.equal(isDangerousOption(o), true, o + ' S7i');
  // options longues : nom complet + fragments + PRÉFIXE (abréviation GNU) de la denylist
  for (const o of ['--compile', '--comp', '--com', '--compi', '--compress-program', '--set', '--se', '--set=x', '--change', '--chan', '--output', '--output-delimiter=x', '--sshCommand', '--fsmonitor']) {
    assert.equal(isDangerousOption(o), true, o + ' long');
  }
  for (const o of ['--color', '--brief', '--include=x', '--exclude=x', '--max-depth=2', '--total', '--separator=x', '--format=%y', '--mime', '--dereference', '--']) {
    assert.equal(isDangerousOption(o), false, o + ' long bénin');
  }
  // membres des deux listes — S7i : noms LONGS uniquement dans DANGEROUS_OPTIONS (lettres isolées
  // retirées) + nouveaux fragments follow/retry/paginat
  for (const m of ['set', 'compile', 'change']) assert.ok(DANGEROUS_OPTIONS.has(m), 'DANGEROUS_OPTIONS contient ' + m);
  for (const m of ['f', 's', 'c', 't', 'e', 'o']) assert.ok(!DANGEROUS_OPTIONS.has(m), 'S7i : lettre isolée « ' + m + ' » retirée de DANGEROUS_OPTIONS');
  assert.ok([...DANGEROUS_OPTIONS].every((d) => d.length > 1), 'S7i : que des noms longs dans DANGEROUS_OPTIONS');
  for (const f of ['compile', 'set', 'change', 'follow', 'retry', 'paginat']) assert.ok(DANGEROUS_OPTION_FRAGMENTS.includes(f), 'fragment ' + f);
  // 3. chaque vecteur S7h → refusé (statique + buildArgv, même avec allowDashArgs:true)
  const vals = { m: 'magic.txt', t: 'f.txt', d: '2026-01-01 00:00:00', f: '/tmp/hostname.txt', h: 'evil-host', q: 'x', a: 'y' };
  for (const tpl of S7H_VECTORS.concat(S7H_DENYLIST_VECTORS)) {
    const c = checkTemplateSafe(tpl);
    assert.equal(c.ok, false, JSON.stringify(tpl));
    assert.match(c.reason, /audit S7/, JSON.stringify(tpl));
    const r = buildArgv(tpl, vals, { allowDashArgs: true });
    assert.equal(r.ok, false, 'buildArgv refuse ' + JSON.stringify(tpl));
    assert.match(r.reason, /audit S7/, JSON.stringify(tpl));
  }
  // raisons précises : allowlist pour file/date/hostname, denylist pour les vecteurs allowlistés
  for (const tpl of S7H_VECTORS) assert.match(checkTemplateSafe(tpl).reason, /ALLOWLIST/, JSON.stringify(tpl));
  for (const tpl of S7H_DENYLIST_VECTORS) {
    assert.match(checkTemplateSafe(tpl).reason, /audit S7g\/S7h/, JSON.stringify(tpl));
    assert.match(checkTemplateSafe(tpl).reason, /DENYLIST/, JSON.stringify(tpl));
  }
  // 4. témoins sains toujours OK (statique + buildArgv)
  for (const tpl of S7H_HEALTHY) {
    assert.deepEqual(checkTemplateSafe(tpl), { ok: true, shell: false }, JSON.stringify(tpl));
  }
  assert.deepEqual(buildArgv('grep -i {{q}} f.txt', { q: 'hello' }), { ok: true, cmd: 'grep', args: ['-i', 'hello', 'f.txt'] });
  assert.deepEqual(buildArgv('ls -la {{d}}', { d: '.' }), { ok: true, cmd: 'ls', args: ['-la', '.'] });
  assert.deepEqual(buildArgv('head -n 3 {{f}}', { f: 'f.txt' }), { ok: true, cmd: 'head', args: ['-n', '3', 'f.txt'] });
  assert.deepEqual(buildArgv('printf %s {{a}}', { a: 'hi' }), { ok: true, cmd: 'printf', args: ['%s', 'hi'] });
  // 5. via le pont (substShell → throw, RIEN exécuté) et via tools.js (400 à l'enregistrement)
  for (const tpl of S7H_VECTORS) assert.throws(() => pont.substShell(tpl, vals), /ALLOWLIST/, JSON.stringify(tpl));
  for (const tpl of S7H_DENYLIST_VECTORS) assert.throws(() => pont.substShell(tpl, vals), /S7g\/S7h/, JSON.stringify(tpl));
  const { validateNewTool } = toolsTest;
  const base = { name: 's7h_unit', description: 'd', type: 'command', params: { type: 'object', properties: {} } };
  for (const cmd of S7H_VECTORS.concat(S7H_DENYLIST_VECTORS)) {
    let e;
    try { validateNewTool({ ...base, command: cmd }); } catch (err) { e = err; }
    assert.ok(e && e.status === 400, cmd + ' → 400');
    assert.match(e.message, /audit S7/, cmd);
  }
  for (const cmd of S7H_HEALTHY) assert.equal(validateNewTool({ ...base, command: cmd }).command, cmd, 'témoin accepté : ' + cmd);
});

/* ==================== S7h — E2E : vecteurs du relecteur de 0b8c055 via le VRAI pont MCP ====================
 * Pour chaque vecteur : 400 à l'enregistrement (POST /api/tools + import), puis tools.json rogue
 * édité À LA MAIN + valeur « touch <tmp>/PWN-S7H » → isError, RIEN exécuté, AUCUN fichier PWN.
 * Preuve anti-bypass hors pont : « file --compile -m magic.txt » / « -Cb » / « --comp » écrivent bien
 * magic.txt.mgc (écriture réelle) ; « date --set » et « hostname -F » existent (--help, NON exécutés —
 * ce sont des changements d'état système). Témoins sains (grep -i / ls -la / head -n 3 / printf %s)
 * : 201 à l'enregistrement + exécutés OK via le pont.
 */
test('S7h/S7i E2E — vecteurs 0b8c055 (file --compile/-Cb/--comp, date --set, hostname -F, hostname {{h}}) : 400 à l’enregistrement + isError via le vrai pont (tools.json rogue, valeur touch PWN-S7H), AUCUN PWN ; défense en profondeur denylist en longues (cat --comp, grep --set, tail --follow, diff --paginate…) ; témoins sains OK', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7h-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'f.txt'), 'hello world\nsecond line\n');
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7h', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 0. PREUVES anti-bypass : les vecteurs « file » sont RÉELS hors pont (écriture .mgc) ---- */
  const pwn = path.join(base, 'PWN-S7H');
  const magic = path.join(homeDir, 'magic.txt');
  fs.writeFileSync(magic, '0\tstring\thello\thello-file\n');
  const mgc = magic + '.mgc';
  // « file --compile -m magic.txt f.txt » compile le fichier magic → ÉCRIT magic.txt.mgc
  for (const opt of ['--compile', '-Cb', '--comp', '-C']) {
    fs.rmSync(mgc, { force: true });
    const r = spawnSync('/usr/bin/file', [opt, '-m', magic, 'f.txt'], { cwd: homeDir, encoding: 'utf8' });
    assert.equal(r.status, 0, 'file ' + opt + ' rc=0 → ' + r.stderr);
    assert.ok(fs.existsSync(mgc), 'PREUVE : « file ' + opt + ' -m magic.txt f.txt » ÉCRIT magic.txt.mgc — le vecteur est réel (écriture de fichier)');
  }
  fs.rmSync(mgc, { force: true });
  // « date --set » / « hostname -F » existent (changement d'état système) — prouvés via --help,
  // JAMAIS exécutés ici (ils modifieraient l'horloge / le hostname de la machine de test)
  const dateHelp = spawnSync('/usr/bin/date', ['--help'], { encoding: 'utf8' }).stdout;
  assert.match(dateHelp, /-s, --set/, 'PREUVE : « date -s/--set » existe (modifie l’horloge système)');
  const hostHelp = spawnSync('/usr/bin/hostname', ['--help'], { encoding: 'utf8' }).stdout;
  assert.match(hostHelp, /-F, --file/, 'PREUVE : « hostname -F » existe (écrit le hostname depuis un fichier)');

  /* ---- 1. Refus à l'enregistrement via les vraies routes ---- */
  const post = (name, command, allowDashArgs) => api('POST', '/api/tools', {
    name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
    params: { type: 'object', properties: { q: { type: 'string' }, m: { type: 'string' }, t: { type: 'string' }, d: { type: 'string' }, f: { type: 'string' }, h: { type: 'string' }, a: { type: 'string' } } },
  });
  const S7H_ALL = S7H_VECTORS.concat(S7H_DENYLIST_VECTORS);
  for (let i = 0; i < S7H_ALL.length; i++) {
    const r = await post(`s7h_bad_${i}`, S7H_ALL[i], true); // même avec allowDashArgs:true
    assert.equal(r.status, 400, S7H_ALL[i] + ' → ' + r.text);
    assert.match(r.json.message, /audit S7/, S7H_ALL[i]);
    assert.match(r.json.message, /ALLOWLIST|DENYLIST/, S7H_ALL[i]);
  }
  // import : même refus
  const imp = await api('POST', '/api/tools/import', {
    tools: S7H_ALL.map((cmd, i) => ({ name: `s7h_imp_${i}`, description: 'd', type: 'command', command: cmd, params: { type: 'object', properties: {} } })),
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /audit S7/, imp.text);

  /* ---- 2. Témoins sains → 201 ---- */
  const mk = async (name, command) => {
    const r = await post(name, command);
    assert.equal(r.status, 201, name + ' → ' + r.text);
    return r.json.tool;
  };
  await mk('s7h_grep_i', 'grep -i {{q}} f.txt');
  await mk('s7h_ls_la', 'ls -la {{d}}');
  await mk('s7h_head_n', 'head -n 3 {{f}}');
  await mk('s7h_printf', 'printf %s {{a}}');

  /* ---- 3. Défense en profondeur : tools.json rogue édité À LA MAIN avec chaque vecteur 0b8c055 ---- */
  const rogueDir = path.join(base, 'rogue-s7h');
  fs.mkdirSync(rogueDir);
  const rogueTools = S7H_ALL.map((cmd, i) => ({
    id: `s7h-rogue-${i}`, name: `s7h_rogue_${i}`, description: 'vecteur relecteur 0b8c055 ' + JSON.stringify(cmd),
    type: 'command', command: cmd, enabled: true, allowDashArgs: true, // même avec allowDashArgs
  }));
  rogueTools.push(
    { id: 's7h-rogue-grep', name: 's7h_rogue_grep', description: 'témoin grep -i', type: 'command', command: 'grep -i {{q}} f.txt', enabled: true },
    { id: 's7h-rogue-ls', name: 's7h_rogue_ls', description: 'témoin ls -la', type: 'command', command: 'ls -la {{d}}', enabled: true },
    { id: 's7h-rogue-head', name: 's7h_rogue_head', description: 'témoin head -n 3', type: 'command', command: 'head -n 3 {{f}}', enabled: true },
    { id: 's7h-rogue-printf', name: 's7h_rogue_printf', description: 'témoin printf', type: 'command', command: 'printf %s {{a}}', enabled: true },
  );
  fs.writeFileSync(path.join(rogueDir, 'tools.json'), JSON.stringify({ tools: rogueTools }));

  const pwnVal = `touch ${pwn}`;
  const rogueCalls = S7H_ALL.map((cmd, i) => ({
    name: `vcw_s7h_rogue_${i}`,
    args: { q: pwnVal, m: pwnVal, t: 'f.txt', d: pwnVal, f: pwnVal, h: pwnVal, a: pwnVal },
  }));
  rogueCalls.push(
    { name: 'vcw_s7h_rogue_grep', args: { q: 'HELLO' } },   // témoin : grep -i HELLO f.txt → match
    { name: 'vcw_s7h_rogue_ls', args: { d: '.' } },           // témoin : ls -la .
    { name: 'vcw_s7h_rogue_head', args: { f: 'f.txt' } },    // témoin : head -n 3 f.txt
    { name: 'vcw_s7h_rogue_printf', args: { a: pwnVal } },  // témoin : printf %s <valeur> littérale
  );
  const rogue = await mcpCall({ dataDir: rogueDir, homeDir, home: base }, rogueCalls);
  const callR = (i) => {
    const r = rogue.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse rogue id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  const N = S7H_ALL.length;
  // CHAQUE vecteur du relecteur 0b8c055 → isError (rien exécuté), même hors API + allowDashArgs:true
  for (let i = 0; i < N; i++) {
    const r = callR(i + 1);
    assert.equal(r.isError, true, 'vecteur refusé même hors API : ' + S7H_ALL[i] + ' → ' + r.text.slice(0, 200));
    assert.match(r.text, /appel refusé: (template refusé|mot .* refusé)/, S7H_ALL[i]);
    assert.match(r.text, /audit S7/, S7H_ALL[i]);
  }
  assert.ok(!fs.existsSync(pwn), 'AUCUN fichier PWN-S7H créé — aucun vecteur 0b8c055 ne passe');
  assert.ok(!fs.existsSync(mgc), 'le pont n’a pas rejoué « file --compile » (aucun .mgc créé)');
  // témoins sains exécutés OK via le vrai pont
  const g = callR(N + 1);
  assert.equal(g.isError, false, g.text);
  assert.match(g.text, /hello world/i, 'grep -i HELLO matche : ' + g.text);
  const l = callR(N + 2);
  assert.equal(l.isError, false, l.text);
  assert.match(l.text, /f\.txt/, 'ls -la . liste le cwd du pont : ' + l.text.slice(0, 200));
  const h = callR(N + 3);
  assert.equal(h.isError, false, h.text);
  assert.match(h.text, /hello world/, 'head -n 3 f.txt : ' + h.text);
  const pr = callR(N + 4);
  assert.equal(pr.isError, false, pr.text);
  assert.ok(pr.text.includes(pwnVal), 'printf %s reçoit la valeur brute en UN argument : ' + pr.text);
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN-S7H (argv sans shell)');

  /* ---- 4. Témoins sains de l'API exécutés via le VRAI pont (dataDir de l'API) ---- */
  const resB = await mcpCall({ dataDir: path.join(base, 'data'), homeDir, home: base }, [
    { name: 'vcw_s7h_grep_i', args: { q: 'hello' } },  // 1
    { name: 'vcw_s7h_ls_la', args: { d: '.' } },        // 2
    { name: 'vcw_s7h_head_n', args: { f: 'f.txt' } },  // 3
    { name: 'vcw_s7h_printf', args: { a: pwnVal } },   // 4
  ]);
  const callB = (i) => {
    const r = resB.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  assert.equal(callB(1).isError, false, callB(1).text);
  assert.match(callB(1).text, /hello world/);
  assert.equal(callB(2).isError, false, callB(2).text);
  assert.match(callB(2).text, /f\.txt/);
  assert.equal(callB(3).isError, false, callB(3).text);
  assert.match(callB(3).text, /hello world/);
  assert.equal(callB(4).isError, false, callB(4).text);
  assert.ok(callB(4).text.includes(pwnVal));
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN-S7H');
});

/* ==================== S7i — derniers ajustements du relecteur verify-S7h sur b5bc966 ====================
 * 1. lettres isolées RETIRÉES de DANGEROUS_OPTIONS (faux positifs) : témoins sains retrouvés
 *    « cut -d, -f1 {{f}} », « grep -E {{p}} {{f}} », « wc -c {{f}} », « tail -n 5 {{f}} »,
 *    « ls -t {{d}} », « head -c 10 {{f}} » → acceptés (checkTemplateSafe + buildArgv + 400/201 API
 *    + exécutés via le vrai pont) ;
 * 2. nouveaux fragments follow/retry/paginat : « tail --follow {{f}} », « tail --retry {{f}} »,
 *    « diff --paginate {{a}} {{b}} » → refusés (statique + buildArgv + 400 + isError pont) ;
 * 3. denylist appliquée à la TÊTE d'option (avant « = ») de chaque mot RÉSOLU contenant un
 *    placeholder, MÊME avec allowDashArgs:true : valeur « --output=/x » → refusé (DENYLIST),
 *    tandis qu'une valeur en « - » bénigne (« -l ») reste acceptée avec allowDashArgs ;
 * 4. config : env fils sans PAGER/EDITOR/VISUAL/GREP_OPTIONS/LS_COLORS (test unitaire ci-dessus) ;
 * 5. vecteurs S7h toujours bloqués (E2E S7h ci-dessus). */
const S7I_HEALTHY = [
  'cut -d, -f1 {{f}}',   // cut -f (lettre isolée) : redevenu accepté
  'grep -E {{p}} {{f}}', // grep -E : redevenu accepté
  'wc -c {{f}}',         // wc -c
  'tail -n 5 {{f}}',     // tail -n (et -f serait bénin aussi, audit --help)
  'ls -t {{d}}',         // ls -t
  'head -c 10 {{f}}',    // head -c
  'stat -c %s {{f}}',    // stat -c
];

const S7I_REFUSED = [
  'tail --follow {{f}}',        // fragment « follow » — process long (DoS)
  'tail --retry {{f}}',         // fragment « retry »
  'diff --paginate {{a}} {{b}}',// fragment « paginat » — lance un paginateur (process long)
  'tail --fol {{f}}',           // abréviation GNU de --follow (préfixe ≥ 2 car. d'un fragment)
];

test('S7i unit — lettres isolées hors denylist (témoins sains retrouvés) + fragments follow/retry/paginat + denylist sur mot résolu même avec allowDashArgs', async () => {
  const pont = await loadPont();
  const core = await import('../src/core/shellsafe.js');
  const { checkTemplateSafe, buildArgv, isDangerousOption, DANGEROUS_OPTIONS, DANGEROUS_OPTION_FRAGMENTS } = core;
  assert.equal(pont.isDangerousOption, isDangerousOption);
  assert.equal(toolsTest.isDangerousOption, isDangerousOption);

  // 1. DANGEROUS_OPTIONS ne contient QUE des noms longs (plus de lettres isolées)
  assert.ok([...DANGEROUS_OPTIONS].every((d) => d.length > 1), 'aucun membre d’un seul caractère');
  for (const m of ['f', 's', 'c', 't', 'e', 'o']) assert.ok(!DANGEROUS_OPTIONS.has(m), 'lettre « ' + m + ' » retirée');
  for (const f of ['follow', 'retry', 'paginat']) assert.ok(DANGEROUS_OPTION_FRAGMENTS.includes(f), 'fragment S7i ' + f);
  for (const o of ['-f', '-s', '-c', '-t', '-e', '-o', '-E', '-F', '-Cb', '-f1', '-d,']) assert.equal(isDangerousOption(o), false, o + ' bénin (S7i)');
  for (const o of ['--follow', '--retry', '--paginate', '--output', '--output=/x', '--comp']) assert.equal(isDangerousOption(o), true, o + ' dangereux');

  // 2. témoins sains retrouvés → acceptés (statique + buildArgv + enregistrement + pont)
  const vals = { f: 'f.txt', p: 'hello', d: '.' };
  for (const tpl of S7I_HEALTHY) {
    assert.deepEqual(checkTemplateSafe(tpl), { ok: true, shell: false }, JSON.stringify(tpl));
    const b = buildArgv(tpl, vals);
    assert.equal(b.ok, true, JSON.stringify(tpl) + ' → ' + b.reason);
    assert.equal(b.cmd, tpl.split(' ')[0]);
    const { validateNewTool } = toolsTest;
    const base = { name: 's7i_ok', description: 'd', type: 'command', params: { type: 'object', properties: {} } };
    assert.equal(validateNewTool({ ...base, command: tpl }).command, tpl, '201 attendu : ' + tpl);
    assert.doesNotThrow(() => pont.substShell(tpl, vals), JSON.stringify(tpl));
  }
  assert.deepEqual(buildArgv('cut -d, -f1 {{f}}', { f: 'a,b,c' }), { ok: true, cmd: 'cut', args: ['-d,', '-f1', 'a,b,c'] });
  assert.deepEqual(buildArgv('grep -E {{p}} {{f}}', { p: 'h.llo', f: 'f.txt' }), { ok: true, cmd: 'grep', args: ['-E', 'h.llo', 'f.txt'] });
  assert.deepEqual(buildArgv('wc -c {{f}}', { f: 'f.txt' }), { ok: true, cmd: 'wc', args: ['-c', 'f.txt'] });
  assert.deepEqual(buildArgv('ls -t {{d}}', { d: '.' }), { ok: true, cmd: 'ls', args: ['-t', '.'] });
  assert.deepEqual(buildArgv('head -c 10 {{f}}', { f: 'f.txt' }), { ok: true, cmd: 'head', args: ['-c', '10', 'f.txt'] });

  // 3. templates avec option longue dangereuse → refusés (statique + buildArgv, même allowDashArgs)
  const rvals = { f: 'f.txt', a: 'x', b: 'y' };
  for (const tpl of S7I_REFUSED) {
    const c = checkTemplateSafe(tpl);
    assert.equal(c.ok, false, JSON.stringify(tpl));
    assert.match(c.reason, /audit S7/, JSON.stringify(tpl));
    assert.match(c.reason, /DENYLIST/, JSON.stringify(tpl));
    const r = buildArgv(tpl, rvals, { allowDashArgs: true });
    assert.equal(r.ok, false, 'buildArgv refuse ' + JSON.stringify(tpl));
    assert.match(r.reason, /DENYLIST/, JSON.stringify(tpl));
    assert.throws(() => pont.substShell(tpl, rvals, { allowDashArgs: true }), /DENYLIST/, JSON.stringify(tpl));
    const { validateNewTool } = toolsTest;
    const base = { name: 's7i_bad', description: 'd', type: 'command', params: { type: 'object', properties: {} } };
    let e;
    try { validateNewTool({ ...base, command: tpl, allowDashArgs: true }); } catch (err) { e = err; }
    assert.ok(e && e.status === 400, JSON.stringify(tpl) + ' → 400 même avec allowDashArgs');
    assert.match(e.message, /audit S7/, JSON.stringify(tpl));
  }

  // 4. S7i point 3 — denylist sur la TÊTE d'option du MOT RÉSOLU contenant un placeholder, MÊME
  //    avec allowDashArgs:true : « --output=/x » refusé ; la règle « - » générale reste levée par
  //    allowDashArgs pour les options NON dangereuses (« -l » passe).
  const r1 = buildArgv('grep {{ref}} f.txt', { ref: '--output=/x' }, { allowDashArgs: true });
  assert.equal(r1.ok, false, 'allowDashArgs:true ne sauve PAS une option dangereuse résolue');
  assert.match(r1.reason, /DENYLIST/, r1.reason);
  assert.match(r1.reason, /allowDashArgs/, 'le message rappelle que la denylist prime sur allowDashArgs');
  assert.equal(buildArgv('grep {{ref}} f.txt', { ref: '--output=/x' }).ok, false, 'sans allowDashArgs aussi');
  for (const v of ['--follow', '--paginate=x', '--retry=5', '--comp', '--exec=/bin/sh']) {
    const r = buildArgv('grep {{ref}} f.txt', { ref: v }, { allowDashArgs: true });
    assert.equal(r.ok, false, 'valeur résolue ' + v + ' → denylist (même avec allowDashArgs)');
    assert.match(r.reason, /DENYLIST/, v);
  }
  // tête avant « = » : « --output=/x » testée sur « --output » ; une valeur bénigne en « - » passe
  assert.deepEqual(buildArgv('ls -{{q}}', { q: 'l' }, { allowDashArgs: true }), { ok: true, cmd: 'ls', args: ['-l'] }, 'allowDashArgs lève la règle « - » pour -l (bénin)');
  assert.deepEqual(buildArgv('grep {{ref}} f.txt', { ref: '-l' }, { allowDashArgs: true }), { ok: true, cmd: 'grep', args: ['-l', 'f.txt'] });
  assert.equal(buildArgv('grep {{ref}} f.txt', { ref: '-l' }).ok, false, 'sans allowDashArgs, -l toujours refusé (règle « - » inchangée)');
  assert.deepEqual(buildArgv('printf %s {{n}}', { n: '-5' }), { ok: true, cmd: 'printf', args: ['%s', '-5'] }, 'nombre négatif toujours accepté');
  // via le pont : substShell applique la même règle
  assert.throws(() => pont.substShell('grep {{ref}} f.txt', { ref: '--output=/x' }, { allowDashArgs: true }), /DENYLIST/);
  assert.deepEqual(pont.substShell('grep {{ref}} f.txt', { ref: '-l' }, { allowDashArgs: true }), { shell: false, cmd: 'grep', args: ['-l', 'f.txt'] });
  // mot résolu SANS placeholder non concerné par la règle S7i (déjà testé en statique) : un mot
  // littéral « --follow » dans le template est refusé par checkArgvStatic
  assert.equal(checkTemplateSafe('tail --follow f.txt').ok, true, 'SANS placeholder → shell:true, choix de l’auteur');
  assert.equal(buildArgv('tail --follow {{f}}', { f: 'f.txt' }).ok, false, 'AVEC placeholder → denylist statique');
});

test('S7i E2E — témoins sains retrouvés (cut -f / grep -E / wc -c / tail -n / ls -t / head -c) : 201 + exécutés via le VRAI pont ; tail --follow / diff --paginate : 400 + isError ; allowDashArgs:true + valeur « --output=/x » : isError (denylist sur mot résolu), AUCUN PWN', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-s7i-e2e-'));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'f.txt'), 'hello world\nsecond line\n');
  const fakeVibe = writeFakeVibe(base, 'fake-vibe-s7i', 0);
  const { srv, port } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(port);

  /* ---- 0. PREUVES (--help, JAMAIS exécutés : --follow/--paginate seraient des process longs) ---- */
  const tailHelp = spawnSync('/usr/bin/tail', ['--help'], { encoding: 'utf8' }).stdout;
  assert.match(tailHelp, /--follow/, 'PREUVE : « tail --follow » existe (process long)');
  assert.match(tailHelp, /--retry/, 'PREUVE : « tail --retry » existe');
  const diffHelp = spawnSync('/usr/bin/diff', ['--help'], { encoding: 'utf8' }).stdout;
  assert.match(diffHelp, /--paginate/, 'PREUVE : « diff --paginate » existe (lance un paginateur)');

  /* ---- 1. Refus à l'enregistrement (vraies routes) : options longues dangereuses, même avec allowDashArgs ---- */
  const post = (name, command, allowDashArgs) => api('POST', '/api/tools', {
    name, description: `outil ${name}`, type: 'command', command, allowDashArgs,
    params: { type: 'object', properties: { f: { type: 'string' }, p: { type: 'string' }, d: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' }, ref: { type: 'string' } } },
  });
  for (let i = 0; i < S7I_REFUSED.length; i++) {
    const r = await post(`s7i_bad_${i}`, S7I_REFUSED[i], true); // même avec allowDashArgs:true
    assert.equal(r.status, 400, S7I_REFUSED[i] + ' → ' + r.text);
    assert.match(r.json.message, /audit S7/, S7I_REFUSED[i]);
    assert.match(r.json.message, /DENYLIST/, S7I_REFUSED[i]);
  }
  const imp = await api('POST', '/api/tools/import', {
    tools: S7I_REFUSED.map((cmd, i) => ({ name: `s7i_imp_${i}`, description: 'd', type: 'command', command: cmd, allowDashArgs: true, params: { type: 'object', properties: {} } })),
  });
  assert.equal(imp.status, 400, imp.text);
  assert.match(imp.json.message, /audit S7/, imp.text);

  /* ---- 2. Témoins sains retrouvés → 201 ---- */
  const mk = async (name, command) => {
    const r = await post(name, command);
    assert.equal(r.status, 201, name + ' → ' + r.text);
    return r.json.tool;
  };
  await mk('s7i_cut_f', 'cut -d, -f1 {{f}}');
  await mk('s7i_grep_e', 'grep -E {{p}} {{f}}');
  await mk('s7i_wc_c', 'wc -c {{f}}');
  await mk('s7i_tail_n', 'tail -n 5 {{f}}');
  await mk('s7i_ls_t', 'ls -t {{d}}');
  await mk('s7i_head_c', 'head -c 10 {{f}}');

  /* ---- 3. Défense en profondeur : tools.json rogue édité À LA MAIN ---- */
  const pwn = path.join(base, 'PWN-S7I');
  const rogueDir = path.join(base, 'rogue-s7i');
  fs.mkdirSync(rogueDir);
  const rogueTools = S7I_REFUSED.map((cmd, i) => ({
    id: `s7i-rogue-${i}`, name: `s7i_rogue_${i}`, description: 'vecteur S7i ' + JSON.stringify(cmd),
    type: 'command', command: cmd, enabled: true, allowDashArgs: true, // même avec allowDashArgs
  }));
  rogueTools.push(
    // S7i point 3 : valeur RÉSOLUE « --output=/x » avec allowDashArgs:true → denylist quand même
    { id: 's7i-rogue-out', name: 's7i_rogue_out', description: 'allowDashArgs + valeur --output=/x', type: 'command', command: 'grep {{ref}} hello f.txt', enabled: true, allowDashArgs: true },
    // contrôle : même outil, valeur en « - » BÉNINE → allowDashArgs l'accepte (règle « - » levée, denylist non atteinte)
    { id: 's7i-rogue-dash', name: 's7i_rogue_dash', description: 'allowDashArgs + valeur -l bénigne', type: 'command', command: 'grep {{ref}} hello f.txt', enabled: true, allowDashArgs: true },
    // témoins sains
    { id: 's7i-rogue-cut', name: 's7i_rogue_cut', description: 'témoin cut -d, -f1', type: 'command', command: 'cut -d, -f1 {{f}}', enabled: true },
    { id: 's7i-rogue-grepE', name: 's7i_rogue_grepe', description: 'témoin grep -E', type: 'command', command: 'grep -E {{p}} {{f}}', enabled: true },
    { id: 's7i-rogue-wc', name: 's7i_rogue_wc', description: 'témoin wc -c', type: 'command', command: 'wc -c {{f}}', enabled: true },
  );
  fs.writeFileSync(path.join(rogueDir, 'tools.json'), JSON.stringify({ tools: rogueTools }));

  const pwnVal = `touch ${pwn}`;
  const rogueCalls = S7I_REFUSED.map((cmd, i) => ({ name: `vcw_s7i_rogue_${i}`, args: { f: 'f.txt', a: 'a', b: 'b' } }));
  rogueCalls.push(
    { name: 'vcw_s7i_rogue_out', args: { ref: '--output=/x' } },   // → isError DENYLIST (allowDashArgs ne sauve pas)
    { name: 'vcw_s7i_rogue_out', args: { ref: pwnVal } },          // valeur « touch … » ne commence pas par « - » : passe la règle « - », exécutée comme motif (bénin)
    { name: 'vcw_s7i_rogue_dash', args: { ref: '-l' } },           // → exécuté (grep -l f.txt), allowDashArgs + « - » bénin
    { name: 'vcw_s7i_rogue_cut', args: { f: 'f.txt' } },           // témoin : cut -d, -f1 f.txt (pas de « , » → lignes entières)
    { name: 'vcw_s7i_rogue_grepe', args: { p: 'h.llo', f: 'f.txt' } }, // témoin : grep -E matche
    { name: 'vcw_s7i_rogue_wc', args: { f: 'f.txt' } },            // témoin : wc -c compte
  );
  const rogue = await mcpCall({ dataDir: rogueDir, homeDir, home: base }, rogueCalls);
  const callR = (idx) => {
    const r = rogue.filter((x) => x.id === idx + 1).map((x) => ({ isError: !!x.result.isError, text: x.result.content[0].text }));
    assert.ok(r.length >= 1, 'réponse pont id ' + (idx + 1));
    return r;
  };
  const N = S7I_REFUSED.length;
  // chaque vecteur S7i (option longue dangereuse) → isError, même hors API + allowDashArgs:true
  for (let i = 0; i < N; i++) {
    const [r] = callR(i);
    assert.equal(r.isError, true, 'vecteur refusé même hors API : ' + S7I_REFUSED[i] + ' → ' + r.text.slice(0, 200));
    assert.match(r.text, /appel refusé: (template refusé|mot .* refusé)/, S7I_REFUSED[i]);
    assert.match(r.text, /audit S7/, S7I_REFUSED[i]);
    assert.match(r.text, /DENYLIST/, S7I_REFUSED[i]);
  }
  // allowDashArgs:true + valeur « --output=/x » → isError DENYLIST (résidu point 3 du relecteur)
  const [outR] = callR(N);
  assert.equal(outR.isError, true, '--output=/x refusé même avec allowDashArgs:true → ' + outR.text.slice(0, 200));
  assert.match(outR.text, /DENYLIST/, outR.text);
  assert.match(outR.text, /audit S7/, outR.text);
  // contrôle : valeur « touch … » (pas en « - ») sur le même outil → passée comme MOTIF à grep
  // (exit 1 sans match → isError « exit 1 », mais PAS « appel refusé ») et AUCUN PWN créé
  const [pwnCall] = callR(N + 1);
  assert.ok(!/appel refusé/.test(pwnCall.text), 'valeur non-dash non refusée par le filtre : ' + pwnCall.text.slice(0, 120));
  assert.ok(!fs.existsSync(pwn), 'AUCUN fichier PWN-S7I créé (valeur passée en UN argument argv, jamais exécutée)');
  // contrôle : allowDashArgs + « -l » bénin → exécuté (la règle « - » est levée, la denylist ne match pas)
  const [dashR] = callR(N + 2);
  assert.equal(dashR.isError, false, 'allowDashArgs + -l bénin → exécuté : ' + dashR.text.slice(0, 200));
  assert.match(dashR.text, /f\.txt/, 'grep -l f.txt a matché');
  // témoins sains exécutés OK via le vrai pont
  const [cutR] = callR(N + 3);
  assert.equal(cutR.isError, false, cutR.text);
  assert.match(cutR.text, /hello world/, 'cut -d, -f1 f.txt s’exécute (témoin lettre -f/-d, acceptée S7i) : ' + cutR.text);
  const [grepR] = callR(N + 4);
  assert.equal(grepR.isError, false, grepR.text);
  assert.match(grepR.text, /hello world/, 'grep -E h.llo f.txt matche : ' + grepR.text);
  const [wcR] = callR(N + 5);
  assert.equal(wcR.isError, false, wcR.text);
  assert.match(wcR.text, /\d+/, 'wc -c f.txt → un nombre : ' + wcR.text);
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN-S7I');

  /* ---- 4. Témoins sains de l'API exécutés via le VRAI pont (dataDir de l'API) ---- */
  const resB = await mcpCall({ dataDir: path.join(base, 'data'), homeDir, home: base }, [
    { name: 'vcw_s7i_cut_f', args: { f: 'f.txt' } },     // 1
    { name: 'vcw_s7i_grep_e', args: { p: 'second', f: 'f.txt' } }, // 2
    { name: 'vcw_s7i_wc_c', args: { f: 'f.txt' } },      // 3
    { name: 'vcw_s7i_tail_n', args: { f: 'f.txt' } },    // 4
    { name: 'vcw_s7i_ls_t', args: { d: '.' } },          // 5
    { name: 'vcw_s7i_head_c', args: { f: 'f.txt' } },    // 6
  ]);
  const callB = (i) => {
    const r = resB.find((x) => x.id === i);
    assert.ok(r && r.result, 'réponse pont id ' + i);
    return { isError: !!r.result.isError, text: r.result.content[0].text };
  };
  assert.equal(callB(1).isError, false, callB(1).text);
  assert.match(callB(1).text, /hello world/, 'cut -d, -f1 f.txt via l’API : ' + callB(1).text);
  assert.equal(callB(2).isError, false, callB(2).text);
  assert.match(callB(2).text, /second line/, 'grep -E second f.txt');
  assert.equal(callB(3).isError, false, callB(3).text);
  assert.match(callB(3).text, /\d+/, 'wc -c f.txt');
  assert.equal(callB(4).isError, false, callB(4).text);
  assert.match(callB(4).text, /second line/, 'tail -n 5 f.txt');
  assert.equal(callB(5).isError, false, callB(5).text);
  assert.match(callB(5).text, /f\.txt/, 'ls -t . liste le cwd du pont');
  assert.equal(callB(6).isError, false, callB(6).text);
  assert.match(callB(6).text, /^hello worl/, 'head -c 10 f.txt → 10 premiers octets : ' + JSON.stringify(callB(6).text));
  assert.ok(!fs.existsSync(pwn), 'toujours aucun PWN-S7I');
});
