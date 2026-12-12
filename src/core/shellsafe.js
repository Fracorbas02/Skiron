/**
 * src/core/shellsafe.js — sécurité des templates d'outils custom type « command »
 * (audit 2026-12-12, correctifs S7 / S7b / S7c / S7d / S7e / S7f / S7g / S7h). SOURCE UNIQUE, zéro dépendance externe.
 *
 * Importé des DEUX côtés pour garantir la même règle partout (même motif de placeholder) :
 * - src/features/tools.js   → validateCommand à l'ENREGISTREMENT (POST/PUT/import → 400 explicite) ;
 * - src/mcp-tools-server.js  → substShell à l'EXECUTION (défense en profondeur : tools.json édité
 *   à la main → isError, RIEN n'est exécuté).
 *
 * RÈGLE (S7d) — on ABANDONNE la blacklist textuelle (contournable : backslash « e\val », variables
 * « $0 »/« $SHELL », « trap {{q}} DEBUG; echo », « source {{q}} », redirection « > {{q}} »,
 * séparateurs « ; | & »…) au profit d'une WHITELIST + d'une exécution SANS SHELL.
 * checkTemplateSafe(tpl) → { ok:true, shell:boolean } | { ok:false, reason:<explicite> } :
 * - si le template ne contient AUCUN placeholder {{…}} (RE_PLACEHOLDER) → { ok:true, shell:true }
 *   : commande STATIQUE de l'auteur, exécutée via `sh -c` comme aujourd'hui (les quotes, pipes,
 *   redirections sont le choix délibéré de l'auteur, aucune valeur n'est substituée) ;
 * - sinon (template AVEC placeholder) → la grammaire est : retirer tous les placeholders, le reste
 *   doit matcher RE_SIMPLE_CHARS = /^[A-Za-z0-9_@%+=:,./ -]*$/ (espaces uniquement ; AUCUN backslash,
 *   $, quote, backtick, ; | & < > ( ) { } ~ * ? # ! tab ni newline). Si ok → { ok:true, shell:false }
 *   : exécution EN ARGV, SANS SHELL (buildArgv + spawn(cmd, args, {shell:false})) — chaque valeur
 *   devient UN élément d'argv, jamais réinterprétée. Sinon → { ok:false, reason } avec le message
 *   explicite : « template avec placeholder : seuls des mots simples sont autorisés (lettres,
 *   chiffres, _ @ % + = : , . / - et espaces) ; pas de pipes, redirections, quotes, substitutions —
 *   utilisez un template fixe sans placeholder pour du shell avancé ».
 *
 * RÈGLE (S7e) — durcissement structurel du mode argv (relecture de e910608 : 2 RCE résiduelles
 * prouvées en mode argv) : dans un template AVEC placeholder, le PREMIER mot (le programme) doit
 * être un mot LITTÉRAL du template. Sont refusés :
 *   (a) tout placeholder dans le PREMIER mot (avant le premier espace) : « {{q}} {{r}} » avec
 *       q=awk r='BEGIN{system(...)}' choisissait le programme via la valeur → RCE ;
 *   (b) un premier mot dont la BASENAME matche RE_DANGEROUS_PROGRAM (familles d'interpréteurs,
 *       shells, wrappers/relanceurs — casse-insensitive) : « awk {{q}} », « sed {{q}} »,
 *       « sqlite3 {{db}} {{q}} », « timeout {{t}} {{c}} », « python3.14 -c {{q}} »,
 *       « tclsh8.6 {{q}} »… la valeur serait passée COMME SCRIPT à l'interpréteur → RCE ;
 *   (c) un premier mot contenant « / » ou commençant par « . » (chemin relatif/absolu) :
 *       « ./evil {{q}} » exécutait un binaire du cwd du pont (chemin non contrôlé).
 * La règle « - » s'applique désormais au MOT RÉSOLU (après substitution) : on teste
 * word.startsWith('-') sur le mot final, pas sur la valeur brute — « ls -{{q}} » avec q=l produisait
 * l'option -l. Un mot résolu commençant par « - » est refusé sauf allowDashArgs ou nombre négatif
 * (isNegativeNumber), et seulement pour les mots contenant un placeholder (les mots littéraux du
 * template restent le choix de l'auteur : « ls -l {{d}} » reste accepté).
 *
 * RÈGLE (S7f) — CORRECTION STRUCTURELLE FINALE : la denylist de programmes (RE_DANGEROUS_PROGRAM)
 * ne suffit pas — la relecture de 6b00042 a prouvé 8 RCE résiduelles via le vrai pont MCP
 * (git -c core.fsmonitor={{q}} / core.sshCommand / ext::…, tar --to-command, script -c,
 * flock/setsid, rsync -e, ncat --sh-exec, curl file://, cp vers tools.json). On passe à une
 * ALLOWLIST. Règles appliquées à un template AVEC placeholder (mode argv, sans shell), à
 * l'ENREGISTREMENT (tools.js validateCommand → 400) ET à l'exécution (buildArgv/substShell →
 * { ok:false } → isError, RIEN exécuté) :
 *   1. le PREMIER mot est un mot LITTÉRAL (pas de placeholder), sans « / » ni « . » initial, et sa
 *      basename appartient à SAFE_PROGRAMS (allowlist curatée, read-only/bénins) — tout autre
 *      programme est refusé (message : template STATIQUE sans placeholder pour les commandes
 *      avancées, ou outil type:http pour le réseau). Export de SAFE_PROGRAMS + isSafeProgram(word) ;
 *   2. AUCUN placeholder dans un mot de la forme clé=valeur (RE_KEYVAL_PH = /^[A-Za-z0-9_.-]+=.*{{/
 *      sur chaque mot) → refusé (anti config-exécuteurs : git -c core.pager=…, ssh -o, …) ;
 *   3. toute valeur résolue (mot après substitution) ressemblant à une URL (RE_URL =
 *      /^[a-z][a-z0-9+.-]*:\/\//i) passe le NETGUARD existant (import isBlockedIp depuis
 *      core/netguard.js) : bloque file: et tout schéma non http(s), et pour http(s) bloque les
 *      IP/host privés ou internes (IP littérale → isBlockedIp, localhost/​.internal/​.local →
 *      bloqué). Refus si le netguard bloque (isBlockedUrl) ;
 *   4. règle « - » conservée sur le MOT RÉSOLU (sauf allowDashArgs ou nombre négatif) ;
 *   5. protection du DATA_DIR : si un mot résolu contient un chemin dont le realpath est DANS le
 *      dataDir (VIBECODEWEB_DATA_DIR / data/, opts.dataDir) → refusé (anti écrasement de
 *      tools.json & co par un outil command — wordHitsDataDir) ;
 *   6. les templates SANS placeholder restent en shell:true (sh -c) — écrits par l'admin
 *      authentifié uniquement (documenté dans tools/list).
 *
 * RÈGLE (S7g) — résidus prouvés par la relecture de 2105274 (via le vrai pont MCP) : « sort » dans
 * SAFE_PROGRAMS est une RCE (« sort --compress-program {{c}} {{f}} » — forme espace qui contournait
 * RE_KEYVAL_PH — exécute un programme ; « sort -o {{o}} {{i}} » écrit un fichier arbitraire, .bashrc
 * écrasé en preuve) ; le check dataDir n'était fait que si le chemin EXISTait ; le netguard argv
 * laissait passer « http://localhost./x » (point final) et « file:/etc/passwd » (sans //). Correctifs :
 *   1. « sort » est RETIRÉ de SAFE_PROGRAMS ; audit des programmes restants (tous read-only :
 *      « date -f », « grep -f », « file -m » ne lisent qu'en lecture seule) — aucun n'a d'option
 *      d'écriture/exécution de fichiers, et la denylist d'options ci-dessous bloque leurs options
 *      dangereuses résiduelles ; (cet audit est CORRIGÉ par S7h ci-dessous : « file »/« date »/
 *      « hostname » avaient des options d'écriture/état système via clusters/abréviations → retirés) ;
 *   2. DENYLIST d'options dangereuses : tout MOT du template commençant par « - » (mot littéral,
 *      ou partie littérale avant un éventuel placeholder) est normalisé (tirets retirés, lowercase)
 *      et refusé s'il est dans DANGEROUS_OPTIONS {o, output, compress-program, files0-from,
 *      to-command, exec, sh-exec, e, c, t/T, tempdir, eval, load, plugin, init, rcfile, script,
 *      command, pager, editor, sshcommand, fsmonitor, …} OU s'il contient un des fragments
 *      DANGEROUS_OPTION_FRAGMENTS (output, compress, to-command, exec, eval, pager, editor, ssh,
 *      fsmonitor, files0-from, temp, command) — ex. « ls -la {{d}} » reste OK, « ls -o {{o}} {{i}} »,
 *      « grep --exec {{q}} f » sont refusés (isDangerousOption) ;
 *   3. règle dataDir LEXICALE : le check s'applique à TOUT mot résolu contre opts.cwd, SANS exiger
 *      que le chemin existe (abs === dd || abs.startsWith(dd + sep)) — « newfile.json » avec
 *      cwd = dataDir est refusé même s'il n'existe pas encore ; le realpath n'est gardé que comme
 *      check supplémentaire quand le chemin existe (symlinks) ;
 *   4. netguard argv : les points finaux du hostname sont retirés avant le check
 *      (« http://localhost./x » → « localhost » → bloqué) et TOUT schéma « xxx: » non http/https est
 *      bloqué même sans « // » (« file:/etc/passwd », « data:… » → refusé).
 *
 * RÈGLE (S7h) — résidus prouvés par la relecture de 0b8c055 (via le vrai pont MCP) : la denylist
 * d'options ne découpait NI les clusters courts NI les abréviations GNU, et trois programmes de
 * l'allowlist avaient des options d'écriture/état système. Correctifs :
 *   1. « file », « date » et « hostname » sont RETIRÉS de SAFE_PROGRAMS (seule option sûre face aux
 *      options exotiques : « file --compile »/« -C<cluster> »/« --comp » (abréviation GNU) compile
 *      un fichier magic → ÉCRITURE de <m>.mgc ; « date --set »/« -s » modifie l'horloge système ;
 *      « hostname -F <f> »/« hostname {{h}} » modifie le hostname). Audit final : plus AUCUN
 *      programme de l'allowlist n'a d'option d'écriture/exécution de code ou d'état système ;
 *   2. isDangerousOption durci (défense en profondeur, même si un programme ré-entre un jour dans
 *      l'allowlist) : (a) un CLUSTER court « -xyz » teste CHAQUE lettre x, y, z contre la denylist
 *      (« -Cb » → « c » → refusé) ; (b) une option LONGUE « --abc » est testée sur son nom complet
 *      contre la denylist ET contre chaque fragment, ET refusée si sa tête est un PRÉFIXE (≥ 2
 *      caractères) d'un nom/fragment de la denylist — « --comp » est un préfixe de
 *      « compress-program »/« compile » → refusé (les abréviations GNU non ambiguës sont
 *      acceptées par getopt_long) ; (c) nouveaux membres : « f »/« F » (hostname -F), « s »/« set »
 *      (date -s/--set), « compile », « change » en options exactes, et les fragments « compile »,
 *      « set », « change » ajoutés à DANGEROUS_OPTION_FRAGMENTS.
 *
 * RÈGLE (S7i) — derniers ajustements du relecteur verify-S7h sur b5bc966 (faux positifs d'options
 * bénignes + résidu allowDashArgs) :
 *   1. les LETTRES ISOLÉES sont RETIRÉES de DANGEROUS_OPTIONS (« f », « s », « c », « t », « e »,
 *      « o »… bloquaient des témoins sains : cut -f, grep -E/-c, tail -f, wc -c, ls -t, head -c,
 *      stat -c…). Audit du relecteur (--help complet des 37 programmes de SAFE_PROGRAMS) : AUCUN
 *      programme allowlisté n'a d'option d'écriture/exécution en option COURTE (vérifié sur la
 *      machine : « ls -o » = « -l » sans le groupe, bénin). La denylist ne garde donc QUE les
 *      options LONGUES (noms complets de DANGEROUS_OPTIONS + DANGEROUS_OPTION_FRAGMENTS) ; les
 *      clusters courts ne sont plus testés lettre par lettre (sans lettres isolées dans la denylist
 *      ils ne peuvent plus matcher — sûr par l'audit ci-dessus). Le test du NOM LONG COMPLET + des
 *      fragments + du PRÉFIXE GNU (≥ 2 car.) d'une option longue dangereuse est conservé ;
 *   2. nouveaux fragments dangereux : « follow », « retry », « paginat » (tail --follow/--retry,
 *      diff --paginate — processus long / paginateur, DoS) ajoutés à DANGEROUS_OPTION_FRAGMENTS ;
 *   3. isDangerousOption est appliquée à la TÊTE d'option (avant « = ») de chaque MOT RÉSOLU
 *      contenant un placeholder, MÊME avec allowDashArgs:true (résidu point 3 du relecteur : une
 *      valeur « --output=/x » avec allowDashArgs ne doit pas passer l'option dangereuse). La règle
 *      « - » générale (refus des valeurs en « - ») reste levée par allowDashArgs, mais la denylist
 *      d'options dangereuses s'applique TOUJOURS.
 *
 * buildArgv(tpl, values, opts) → { ok:true, cmd, args } | { ok:false, reason } PUR : rejoue
 * TOUS les checks statiques du mode argv (whitelist + premier mot) puis découpe le template sur
 * les espaces, remplace chaque placeholder dans chaque mot par la valeur BRUTE (argToString :
 * string directe, sinon JSON.stringify) — le mot entier devient UN élément d'argv (une valeur
 * « a b $(touch x) 'c' » reste un seul argument, jamais découpée ni réinterprétée) — puis applique
 * la règle « - » sur chaque mot résolu contenant un placeholder, ET (S7i) la denylist d'options
 * dangereuses sur la TÊTE d'option (avant « = ») de chaque mot résolu contenant un placeholder,
 * MÊME avec allowDashArgs:true.
 *
 * isNegativeNumber(v) — /^-\d+(\.\d+)?([eE][+-]?\d+)?$/ : une valeur d'argument commençant par
 * « - » est refusée par défaut (risque d'option, ex. --output=/chemin) SAUF si c'est un nombre
 * négatif (-5, -3.14, -1e3) ou si l'outil déclare allowDashArgs:true.
 *
 * Node >= 20, stdlib uniquement. Voir CONTRACT.md §13.4 / §49.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// S7f règle 3 — netguard (source UNIQUE core/netguard.js, importée ici comme demandé) : le blocage
// SSRF (schémas non http(s), IP/host privés ou internes) s'applique aussi aux mots « URL » d'un
// template argv, y compris les valeurs résolues des placeholders.
import { isBlockedIp } from './netguard.js';

// placeholder {{param}} d'un template command — motif unique partagé des deux côtés
export const RE_PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const RE_HAS_PLACEHOLDER = new RegExp(RE_PLACEHOLDER.source); // même motif, non global (test)

// S7d — WHITELIST de caractères pour la partie statique d'un template AVEC placeholder :
// lettres, chiffres, _ @ % + = : , . / - et espaces UNIQUEMENT (pas de backslash, $, quote,
// backtick, ; | & < > ( ) { } ~ * ? # ! tab newline).
export const RE_SIMPLE_CHARS = /^[A-Za-z0-9_@%+=:,./ -]*$/;

// S7e — familles de programmes DANGEREUX en premier mot d'un template argv (casse-insensitive,
// testées sur la basename du mot pour attraper « /bin/sh » → « sh ») : en exécution argv, passer
// la valeur d'un placeholder COMME SCRIPT à l'un d'eux (« awk {{q}} », « sh -c {{q}} »,
// « python3.14 -c {{q}} », « sqlite3 {{db}} {{q}} », « env {{q}} », « timeout {{t}} {{c}} »…) ou
// lancer un binaire via un chemin (« ./evil {{q}} ») exécuterait la commande contenue dans la
// valeur → RCE (prouvé par la relecture de e910608). Un template fixe SANS placeholder reste
// autorisé (shell:true).
//   - interpréteurs : awk gawk mawk nawk sed perl python\d*(\.\d+)* pypy\d* ruby php node nodejs
//     lua tclsh\d*(\.\d+)* wish\d* expect Rscript
//   - shells : (ba|z|k|d|c|tc)?sh dash fish busybox
//   - wrappers/relanceurs : env xargs find timeout nice nohup stdbuf watch ssh scp sftp sudo gdb
//     nmap vim vi ex ed make gcc cc clang sqlite3 mysql psql redis-cli
//   - builtins shell équivalents (héritage S7d) : eval exec source trap « . »
export const RE_DANGEROUS_PROGRAM = new RegExp(
  '^(?:' +
    'awk|gawk|mawk|nawk|sed|perl|python\\d*(?:\\.\\d+)*|pypy\\d*|ruby|php|node|nodejs|lua|tclsh\\d*(?:\\.\\d+)*|wish\\d*(?:\\.\\d+)*|expect|Rscript' +
    '|(?:ba|z|k|d|c|tc)?sh|dash|fish|busybox' +
    '|env|xargs|find|timeout|nice|nohup|stdbuf|watch|ssh|scp|sftp|sudo|gdb|nmap|vim|vi|ex|ed|make|gcc|cc|clang|sqlite3|mysql|psql|redis-cli' +
    '|eval|exec|source|trap|\\.' +
    ')$',
  'i'
);

/** Vrai si le mot (ou sa basename, ex. « /bin/sh » → « sh ») est un programme dangereux (S7e). */
export function isDangerousProgram(word) {
  const w = String(word || '');
  if (!w) return false;
  const base = w.includes('/') ? w.split('/').pop() : w;
  return RE_DANGEROUS_PROGRAM.test(base);
}

/* ================= S7f — ALLOWLIST de programmes sûrs (correction structurelle FINALE) =================
 * La denylist RE_DANGEROUS_PROGRAM ne suffit pas (relecture de 6b00042 : 8 RCE résiduelles via le
 * vrai pont MCP — git -c core.fsmonitor={{q}}, tar --to-command, script -c, flock/setsid,
 * rsync -e, ncat --sh-exec, curl file://, cp…). En mode argv, le programme (1er mot) doit appartenir
 * à cette ALLOWLIST curatée de programmes read-only/bénins : tout autre programme est refusé. */
export const SAFE_PROGRAMS = [
  'ls', 'cat', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'wc', 'head', 'tail', 'tac',
  'uniq', 'cut', 'tr', 'paste', 'stat', 'du', 'df', 'which', 'type',
  'readlink', 'basename', 'dirname', 'realpath', 'md5sum', 'sha1sum', 'sha256sum', 'base64',
  'od', 'diff', 'cmp', 'seq', 'uname', 'whoami', 'id', 'groups', 'tty',
];
// S7g — « sort » est RETIRÉ (relecture de 2105274 : « sort --compress-program {{c}} {{f}} » exécutait
// un programme et « sort -o {{o}} {{i}} » écrivait un fichier arbitraire).
// S7h — « file », « date » et « hostname » sont RETIRÉS à leur tour (relecture de 0b8c055, prouvé via
// le vrai pont MCP) : « file --compile »/« -Cb »/« --comp » (abréviation GNU) écrit <m>.mgc (écriture
// de fichier), « date --set {{d}} »/« -s » modifie l'horloge système, « hostname -F {{f}} »/
// « hostname {{h}} » modifie le hostname — AUCUN n'est read-only face à ces options exotiques.
// Audit final S7h : plus aucun programme de l'allowlist n'a d'option d'écriture/exécution de code
// ou d'état système (tous read-only : ls cat echo printf grep wc head tail tac uniq cut tr paste
// stat du df which type readlink basename dirname realpath md5sum sha*sum base64 od diff cmp seq
// uname whoami id groups tty), et la denylist d'options durcie ci-dessous (S7g+S7h : clusters +
// abréviations) bloque leurs options dangereuses résiduelles (-o/--output, --to-command, …).
const SAFE_PROGRAMS_SET = new Set(SAFE_PROGRAMS);

/** Vrai si la BASENAME du mot appartient à l'ALLOWLIST SAFE_PROGRAMS (S7f). « /bin/ls » → « ls » → vrai. */
export function isSafeProgram(word) {
  const w = String(word || '');
  if (!w) return false;
  const base = w.includes('/') ? w.split('/').pop() : w;
  return SAFE_PROGRAMS_SET.has(base);
}

// S7f règle 2 — un mot de la forme clé=valeur contenant un placeholder est un « config-exécuteur »
// (git -c core.pager={{q}}, core.fsmonitor={{q}}, ssh -o …) : la valeur serait exécutée COMME COMMANDE.
export const RE_KEYVAL_PH = /^[A-Za-z0-9_.-]+=.*\{\{/;

// S7f règle 3 — un mot ressemblant à une URL (schéma://…) doit passer le netguard.
export const RE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;
// S7g — TOUTE valeur commençant par « schéma: » (même SANS « // », ex. « file:/etc/passwd ») est
// soumise au netguard : seul http/https passe à la suite, tout autre schéma est bloqué.
export const RE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/* ================= S7g + S7h + S7i — denylist d'options dangereuses (mot du template commençant par « - ») =================
 * La relecture de 2105274 a prouvé que des options d'écriture/exécution de fichiers passent en
 * argument séparé (« ls -o {{o}} {{i}} », « sort --compress-program {{c}} {{f}} » — forme espace qui
 * contournait RE_KEYVAL_PH). La relecture de 0b8c055 a prouvé en plus que la denylist ne découpait NI
 * les clusters courts (« file -Cb … » : « C » = --compile) NI les abréviations GNU (« file --comp … » :
 * getopt_long accepte tout préfixe non ambigu, « --comp » = « --compile »).
 * Règle : tout mot du template commençant par « - » est normalisé (tirets retirés, lowercase) sur sa
 * partie LITTÉRALE (avant un éventuel placeholder) et refusé si le résultat est dans
 * DANGEROUS_OPTIONS, contient un fragment de DANGEROUS_OPTION_FRAGMENTS, ou est une option LONGUE
 * dont la tête est un préfixe (≥ 2 car.) d'un nom/fragment de la denylist.
 * S7i — seules les options LONGUES sont dans la denylist : les LETTRES ISOLÉES (« o », « e », « c »,
 * « t », « f », « s »…) sont RETIRÉES (faux positifs : cut -f, grep -E/-c, tail -f, wc -c, ls -t,
 * head -c, stat -c…). Audit du relecteur (--help complet des 37 programmes de SAFE_PROGRAMS) : aucun
 * programme allowlisté n'a d'option d'écriture/exécution en option courte, donc les clusters courts
 * ne sont plus testés lettre par lettre (ils ne matcheraient plus de toute façon sans lettres
 * isolées dans la denylist). Les options bénignes restent OK : « ls -la {{d}} », « grep -i {{q}} f.txt »,
 * « head -n 5 {{f}} », « cut -d, -f1 {{f}} » passent. */
export const DANGEROUS_OPTIONS = new Set([
  'output', 'compress-program', 'files0-from', 'to-command', 'exec', 'sh-exec',
  'tempdir', 'eval', 'load', 'plugin', 'init', 'rcfile', 'script',
  'command', 'pager', 'editor', 'sshcommand', 'fsmonitor',
  // S7h — options d'écriture/état système de « file »/« date »/« hostname » (retirés de l'allowlist,
  // denylist en défense en profondeur), en noms LONGS uniquement (S7i : lettres isolées retirées) :
  // « set » = date --set (modifie l'horloge), « compile » = file --compile (écrit <m>.mgc),
  // « change » (famille --change-* de date/file).
  'set', 'compile', 'change',
]);
export const DANGEROUS_OPTION_FRAGMENTS = [
  'output', 'compress', 'compile', 'to-command', 'exec', 'eval', 'pager', 'editor', 'ssh',
  'fsmonitor', 'files0-from', 'temp', 'command', 'set', 'change',
  // S7i — processus long / paginateur (DoS) : tail --follow/--retry, diff --paginate
  'follow', 'retry', 'paginat',
];

/**
 * Vrai si l'option (mot en « - ») est dangereuse (écriture/exécution/état système/process long).
 * Normalisation : tirets retirés, lowercase ; la tête avant un éventuel « = » est testée aussi
 * (« --output=y » → « output »). S7i — options LONGUES uniquement (plus de lettres isolées dans la
 * denylist, donc plus de test lettre par lettre des clusters courts — sûr : aucun des 37 programmes
 * de SAFE_PROGRAMS n'a d'option courte d'écriture/exécution, audit --help complet) :
 * - option LONGUE « --abc » : le NOM COMPLET est testé contre DANGEROUS_OPTIONS ET chaque fragment
 *   de DANGEROUS_OPTION_FRAGMENTS, et la tête (avant « = ») est aussi comparée comme PRÉFIXE
 *   (≥ 2 caractères) de tout nom/fragment de la denylist — « --comp » est un préfixe de
 *   « compress-program »/« compile » (abréviation GNU acceptée par getopt_long) → dangereux ;
 * - un mot en un seul tiret dont le nom complet (après retrait du tiret) est un nom long de la
 *   denylist reste dangereux aussi (« -output » → « output »).
 */
export function isDangerousOption(opt) {
  const raw = String(opt || '');
  if (!raw.startsWith('-')) return false;
  const n = raw.replace(/^-+/, '').toLowerCase();
  if (!n) return false;
  const head = n.split('=', 1)[0]; // « --output=y » → « output »
  // nom complet (ou tête avant « = ») dans la denylist
  if (DANGEROUS_OPTIONS.has(n)) return true;
  if (DANGEROUS_OPTIONS.has(head)) return true;
  // fragments contenus (« --output-delimiter » contient « output », « --compile » contient « compile »,
  // « --follow » contient « follow », « --paginate » contient « paginat »…)
  if (DANGEROUS_OPTION_FRAGMENTS.some((f) => n.includes(f))) return true;
  if (raw.startsWith('--') && head.length >= 2) {
    // option LONGUE : abréviation GNU (préfixe non ambigu d'une option dangereuse)
    for (const d of DANGEROUS_OPTIONS) if (d.length > 1 && d.startsWith(head)) return true;
    for (const f of DANGEROUS_OPTION_FRAGMENTS) if (f.startsWith(head)) return true;
  }
  return false;
}

/**
 * S7f règle 3 + S7g — vrai si le mot commence par « schéma: » ET que le netguard (core/netguard.js)
 * le bloque : tout schéma non http(s) → bloqué, MÊME SANS « // » (S7g : « file:/etc/passwd »,
 * « data:… », « ftp:x » — RE_SCHEME attrape toute forme « xxx: ») ; http(s) → l'hôte est une IP
 * littérale → isBlockedIp (loopback, RFC1918, CGNAT, link-local 169.254.169.254, NAT64, ULA… — la
 * logique existante, réutilisée telle quelle) ; hôte « localhost »/« *.localhost »/« *.internal »/
 * « *.local » → bloqué, APRÈS retrait des points finaux du hostname (S7g : « localhost. » / « localhost.. »
 * → « localhost » → bloqué — new URL les conserve tels quels, c'était le trou). (Le parser WHATWG
 * normalise les formes d'IP exotiques — 0x7f000001, 2130706433 — en IPv4 dotted, donc net.isIP les
 * attrape.) Aucun programme de l'ALLOWLIST ne fait de réseau : la résolution DNS d'un hôte public
 * n'est pas nécessaire ici, le filtre reste une défense en profondeur synchrone (les outils
 * type:http, eux, passent par safeLookup à la requête).
 */
export function isBlockedUrl(word) {
  const s = String(word || '');
  if (!RE_SCHEME.test(s)) return false; // pas de « schéma: » initial → pas concerné par cette règle
  const scheme = RE_SCHEME.exec(s)[0].slice(0, -1).toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return true; // file:, data:, ftp:, ext:, … (avec OU sans //) → refusé
  let u;
  try {
    u = new URL(s);
  } catch {
    return true; // ressemble à une URL mais illisible → refuser par défaut
  }
  let host = u.hostname || '';
  host = host.replace(/^\[(.*)\]$/, '$1'); // [IPv6] → IPv6
  host = host.replace(/\.+$/, ''); // S7g — points finaux retirés : « localhost. » → « localhost »
  if (!host) return true;
  if (net.isIP(host)) return isBlockedIp(host); // IP littérale → denylist netguard (CWE-918)
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  return false; // hôte public : aucun programme allowlisté ne fait de requête réseau
}

/* ================= S7f règle 5 — protection du DATA_DIR ================= */

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** dataDir effectif : opts.dataDir (pont/tools.js) || VIBECODEWEB_DATA_DIR || <racine>/data. */
function dataDirOf(opts) {
  const d = (opts && opts.dataDir) || process.env.VIBECODEWEB_DATA_DIR || path.join(PROJECT_ROOT, 'data');
  return path.resolve(String(d));
}

/**
 * S7f règle 5 + S7g — vrai si le mot (résolu) désigne un chemin DANS le dataDir : le mot contient
 * littéralement le dataDir, ou bien résolu contre le cwd fils (opts.cwd) / le cwd du process il
 * tombe dans le dataDir. S7g : le check LEXICAL s'applique à TOUT mot résolu, SANS exiger que le
 * chemin existe (abs === dd || abs.startsWith(dd + sep)) — « newfile.json » avec cwd = dataDir
 * résout en <dataDir>/newfile.json → refusé même si le fichier n'existe pas encore (anti écriture
 * future dans tools.json & co) ; le realpath n'est gardé que comme check SUPPLÉMENTAIRE quand le
 * chemin existe (attrape les symlinks pointant dans le dataDir).
 * Anti écrasement/écriture de tools.json & co par un outil command (« cp {{a}} {{b}} »…).
 */
export function wordHitsDataDir(word, opts) {
  const w = String(word || '');
  if (!w) return false;
  const dd = dataDirOf(opts);
  let ddReal = dd;
  try {
    ddReal = fs.realpathSync(dd);
  } catch { /* dataDir absent → forme résolue */ }
  if (w.includes(ddReal) || (dd !== ddReal && w.includes(dd))) return true;
  const inDir = (p) => p === ddReal || p.startsWith(ddReal + path.sep) || p === dd || p.startsWith(dd + path.sep);
  const bases = [];
  if (opts && opts.cwd) bases.push(path.resolve(String(opts.cwd)));
  bases.push(process.cwd());
  for (const base of bases) {
    const abs = path.resolve(base, w);
    // S7g — check LEXICAL sur TOUT mot résolu (plus de garde « pathLike » ni d'exigence d'existence) :
    // compare le chemin absolu résolu lexicalement, que le fichier existe ou non.
    if (inDir(abs)) return true;
    // check realpath si le chemin existe (symlinks pointant dans le dataDir)
    try {
      if (fs.existsSync(abs)) {
        const real = fs.realpathSync(abs);
        if (inDir(real)) return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

/**
 * Valeur d'un argument → chaîne : string telle quelle, autre type → JSON.stringify,
 * clé absente → '' (comme à l'exécution MCP).
 */
export function argToString(args, key) {
  if (!args || !Object.prototype.hasOwnProperty.call(args, key)) return '';
  const v = args[key];
  return typeof v === 'string' ? v : JSON.stringify(v);
}

const REASON_WHITELIST =
  'template refusé (audit S7d) — template avec placeholder : seuls des mots simples sont autorisés ' +
  '(lettres, chiffres, _ @ % + = : , . / - et espaces) ; pas de pipes, redirections, quotes, ' +
  'substitutions — utilisez un template fixe sans placeholder pour du shell avancé';

// S7e — messages explicites des nouveaux refus du mode argv (tous commencent par
// « template refusé (audit S7e) » pour rester cohérents avec la whitelist S7d).
function reasonFirstWordPlaceholder(first) {
  return (
    'template refusé (audit S7e) — le PREMIER mot contient un placeholder : le programme à exécuter ' +
    `serait choisi par la valeur (« ${String(first).slice(0, 40)} » → ex. q=awk r=BEGIN{system(...)} : ` +
    "l'interpréteur exécuterait la valeur COMME SCRIPT = RCE) ; le programme doit être un mot LITTÉRAL du template"
  );
}

function reasonDangerousProgram(word) {
  return (
    `template refusé (audit S7e) — le mot « ${String(word).slice(0, 60)} » est un interpréteur/relanceur de commande ` +
    '(sh, awk, sed, python3.14, tclsh8.6, timeout, env, xargs, find, sudo, sqlite3, …) : la valeur d\'un ' +
    'placeholder y serait exécutée COMME SCRIPT — utilisez un template fixe sans placeholder pour du shell avancé'
  );
}

function reasonProgramPath(first) {
  return (
    `template refusé (audit S7e) — le premier mot « ${String(first).slice(0, 60)} » est un CHEMIN ` +
    '(contient « / » ou commence par « . ») : en exécution argv il désignerait un binaire du cwd du pont ' +
    '(« ./evil {{q}} » → fichier local non contrôlé, un interpréteur qui recevrait la valeur COMME SCRIPT) ; ' +
    'le programme doit être un nom simple LITTÉRAL, résolu via le PATH épinglé des fils'
  );
}

function reasonDashWord(word) {
  return (
    `mot « ${String(word).slice(0, 80)} » : la valeur substituée est refusée (audit S7e) — le mot RÉSOLU ` +
    'commence par « - » (risque d\'option, ex. --output=/chemin, ou « ls -{{q}} » avec q=l → option -l) ' +
    'et l\'outil n\'a pas déclaré allowDashArgs: true (les nombres négatifs comme -5 sont acceptés)'
  );
}

// S7f — messages explicites des nouvelles règles (tous commencent par « template refusé (audit S7f) »
// ou « mot … refusé (audit S7f) » ; « audit S7f » matche aussi /audit S7/ des tests).
function reasonNotAllowlisted(first) {
  return (
    `template refusé (audit S7f) — le programme « ${String(first).slice(0, 60)} » (1er mot) n'est PAS dans ` +
    `l'ALLOWLIST des programmes sûrs (${SAFE_PROGRAMS.join(' ')}) : les interpréteur/relanceur (sh, bash, awk, sed, ` +
    'python3.14, tclsh8.6, timeout, env, xargs, find, sudo, sqlite3…) et les outils réseau/écriture (curl, wget, ' +
    'ssh, git, cp, tar, rsync, ncat, script, flock…) en sont exclus — utilisez un template STATIQUE sans placeholder ' +
    'pour les commandes avancées, ou un outil type:http pour le réseau'
  );
}

function reasonKeyValPlaceholder(word) {
  return (
    `template refusé (audit S7f) — le mot « ${String(word).slice(0, 60)} » est de la forme clé=valeur AVEC un ` +
    'placeholder : les « config-exécuteurs » (git -c core.pager={{q}}, core.fsmonitor={{q}}, core.sshCommand={{q}}, ' +
    'ssh -o …, tar --to-command=…) exécuteraient la valeur COMME COMMANDE → refusé'
  );
}

// S7g/S7h/S7i — message explicite du refus d'une option dangereuse (mot littéral en « - », ou
// tête d'option d'un mot RÉSOLU contenant un placeholder — S7i, même avec allowDashArgs:true).
function reasonDangerousOption(word) {
  return (
    `template refusé (audit S7g/S7h/S7i) — l'option « ${String(word).slice(0, 60)} » (mot en « - ») ` +
    "est dans la DENYLIST d'options dangereuses (écriture/exécution de fichiers, de commandes, état " +
    'système ou process long : --output, --compress-program, --files0-from, --to-command, --exec/--sh-exec, ' +
    '--tempdir, --eval, --load, --plugin, --init, --rcfile, --script, --command, --pager, --editor, ' +
    '--sshCommand, --fsmonitor, --set (date --set), --compile/--change (file --compile), ' +
    '--follow/--retry (tail), --paginate (diff), ou toute option longue contenant ' +
    'output/compress/compile/to-command/exec/eval/pager/editor/ssh/fsmonitor/files0-from/temp/command/' +
    'set/change/follow/retry/paginat ; S7i : seules les options LONGUES sont testées (les lettres ' +
    'isolées -o/-e/-c/-t/-f/-s sont bénignes pour les 37 programmes allowlistés, audit --help), les ' +
    'abréviations GNU d’options longues sont refusées (--comp = --compile/--compress-program), et la ' +
    'denylist s’applique aussi à la tête d’option d’un mot RÉSOLU contenant un placeholder, même avec ' +
    'allowDashArgs:true (une valeur « --output=/x » ne passe pas))'
  );
}

function reasonBlockedUrl(word) {
  return (
    `mot « ${String(word).slice(0, 80)} » refusé (audit S7f) — URL bloquée par le netguard : schéma non http(s) ` +
    '(file:, ftp:, ext::…) interdit, ou hôte/IP privé ou interne (127.0.0.1, 169.254.169.254, RFC1918, ::1…) — SSRF'
  );
}

function reasonDataDir(word, dd) {
  return (
    `mot « ${String(word).slice(0, 80)} » refusé (audit S7f) — chemin dans le DATA_DIR (${String(dd).slice(0, 120)}) : ` +
    'protection de tools.json & co contre toute écriture/écrasement par un outil command'
  );
}

/**
 * Checks STATIQUES du mode argv (template AVEC placeholder), partagés par checkTemplateSafe
 * (enregistrement, opts.dataDir/cwd optionnels) et buildArgv (exécution, défense en profondeur) :
 * whitelist de caractères (S7d) + premier mot littéral (S7e : pas de placeholder, pas un chemin)
 * + S7f règle 1 : la basename du premier mot doit appartenir à l'ALLOWLIST SAFE_PROGRAMS (remplace
 * la denylist RE_DANGEROUS_PROGRAM, insuffisante) + S7f règle 2 : aucun placeholder dans un mot
 * clé=valeur + S7g : denylist d'options dangereuses (isDangerousOption) sur la partie littérale de
 * tout mot commençant par « - » + garde-fou sur tous les mots littéraux (programme dangereux) +
 * S7f règles 3/5 (+ S7g : schémas sans « // » et hostname à points finaux bloqués, dataDir lexical
 * sans exigence d'existence) sur les mots LITTÉRAUX (leur valeur résolue est eux-mêmes : URL →
 * netguard, chemin → DATA_DIR).
 * Retourne { ok:true } | { ok:false, reason }.
 */
function checkArgvStatic(s, opts) {
  // S7d — whitelist de caractères sur le template sans ses placeholders
  const rest = s.replace(RE_PLACEHOLDER, '');
  if (!RE_SIMPLE_CHARS.test(rest)) return { ok: false, reason: REASON_WHITELIST };
  const tplWords = s.split(' ').filter((w) => w.length > 0);
  const first = tplWords.length > 0 ? tplWords[0] : '';
  // S7e (a) — AUCUN placeholder dans le PREMIER mot : le programme doit être un mot littéral du template
  if (RE_HAS_PLACEHOLDER.test(first)) return { ok: false, reason: reasonFirstWordPlaceholder(first) };
  // S7e (c) — premier mot = chemin relatif/absolu (« ./evil », « /tmp/x ») → refusé en mode argv
  if (first.includes('/') || first.startsWith('.')) return { ok: false, reason: reasonProgramPath(first) };
  // S7f règle 1 — ALLOWLIST : la basename du 1er mot doit être un programme sûr (curaté, read-only/bénin).
  // (Couvre aussi l'ancienne règle S7e (b) : tout programme de RE_DANGEROUS_PROGRAM est hors allowlist.)
  if (!isSafeProgram(first)) return { ok: false, reason: reasonNotAllowlisted(first) };
  // S7f règle 2 — AUCUN placeholder dans un mot de la forme clé=valeur (anti config-exécuteurs :
  // « git -c core.pager={{q}} », « core.fsmonitor={{q}} », « ssh -o X={{q}} », « tar --x={{q}} »…)
  for (const w of tplWords) {
    if (RE_KEYVAL_PH.test(w)) return { ok: false, reason: reasonKeyValPlaceholder(w) };
  }
  // S7g/S7h/S7i — DENYLIST d'options dangereuses sur la partie LITTÉRALE de tout mot commençant
  // par « - » (pas seulement les mots avec placeholder : « grep --exec {{q}} f »… ; S7i : options
  // LONGUES uniquement — « grep -c {{ref}} f.txt » passe, « tail --follow {{f}} » est refusé).
  // Les mots RÉSOLUS contenant un placeholder sont testés après substitution dans buildArgv.
  for (const w of tplWords) {
    if (!w.startsWith('-')) continue;
    const head = w.split('{{', 1)[0]; // partie littérale avant un éventuel placeholder
    if (isDangerousOption(head)) return { ok: false, reason: reasonDangerousOption(w) };
  }
  // garde-fou sur TOUS les mots littéraux (héritage S7d/S7e) : « source {{q}} », « . {{q}} »…
  for (const w of rest.split(' ').filter(Boolean)) {
    if (isDangerousProgram(w)) return { ok: false, reason: reasonDangerousProgram(w) };
  }
  // S7f règles 3 + 5 (+ S7g : schémas sans « // », hostname à points finaux, dataDir lexical) sur les
  // mots LITTÉRAUX (sans placeholder) : leur mot résolu est eux-mêmes. Les mots À placeholder ne
  // sont testés qu'après substitution, dans buildArgv.
  for (const w of tplWords) {
    if (RE_HAS_PLACEHOLDER.test(w)) continue;
    if (isBlockedUrl(w)) return { ok: false, reason: reasonBlockedUrl(w) };
    if (wordHitsDataDir(w, opts)) return { ok: false, reason: reasonDataDir(w, dataDirOf(opts)) };
  }
  return { ok: true };
}

/**
 * Fonction pure : { ok:true, shell:boolean } | { ok:false, reason }.
 * - shell:true  → pas de placeholder : commande statique de l'auteur, exécutée via sh -c ;
 * - shell:false → template avec placeholder conforme (whitelist + premier mot littéral de
 *   l'ALLOWLIST + pas de clé=valeur avec placeholder + URL/dataDir sur les mots littéraux,
 *   cf. checkArgvStatic) : exécution en argv, SANS shell.
 * opts optionnel : { dataDir, cwd } (règle S7f 5 — protection du DATA_DIR).
 * Voir l'en-tête du module pour la règle complète (audit S7d + S7e + S7f).
 */
export function checkTemplateSafe(tpl, opts) {
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  if (!RE_HAS_PLACEHOLDER.test(s)) {
    // AUCUN placeholder → aucune substitution → commande statique de l'auteur (sh -c comme avant)
    return { ok: true, shell: true };
  }
  const chk = checkArgvStatic(s, opts);
  if (!chk.ok) return chk;
  return { ok: true, shell: false };
}

/**
 * Construction PURE de l'argv d'un template avec placeholder (exécution sans shell) :
 * rejoue d'abord TOUS les checks statiques du mode argv (checkArgvStatic : whitelist, 1er mot
 * littéral de l'ALLOWLIST SAFE_PROGRAMS, pas de clé=valeur avec placeholder, URL/dataDir sur les
 * mots littéraux) → { ok:false, reason } ; sinon découpe le template sur les espaces, remplace
 * chaque placeholder dans chaque mot par la valeur brute (argToString) — le mot entier devient UN
 * SEUL élément d'argv — puis applique sur chaque MOT RÉSOLU :
 *   - S7e règle « - » (word.startsWith('-') sur le mot final, pas sur la valeur brute), seulement
 *     pour les mots contenant un placeholder : refusé sauf allowDashArgs ou nombre négatif ;
 *   - S7i — denylist d'options dangereuses (isDangerousOption sur la TÊTE avant « = » du mot
 *     résolu) pour chaque mot contenant un placeholder commençant par « - », MÊME avec
 *     allowDashArgs:true : la règle « - » générale est levée par allowDashArgs, mais une valeur
 *     « --output=/x » ne doit pas passer l'option dangereuse ;
 *   - S7f règle 3 + S7g : un mot résolu commençant par « schéma: » (RE_SCHEME, avec OU sans « // »)
 *     doit passer le netguard (isBlockedUrl → isBlockedIp de core/netguard.js ; points finaux du
 *     hostname retirés) ;
 *   - S7f règle 5 + S7g : un mot résolu pointant dans le DATA_DIR (wordHitsDataDir — check lexical
 *     SANS exigence d'existence) → refusé.
 * opts : { allowDashArgs, dataDir, cwd }.
 * Retourne { ok:true, cmd, args } (cmd = premier mot, args = les suivants) | { ok:false, reason }.
 */
export function buildArgv(tpl, values, opts) {
  const allowDashArgs = !!(opts && opts.allowDashArgs);
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  const chk = checkArgvStatic(s, opts);
  if (!chk.ok) return { ok: false, reason: chk.reason };
  const words = s.split(' ').filter((w) => w.length > 0);
  const argv = words.map((w) => w.replace(RE_PLACEHOLDER, (m, key) => argToString(values, key)));
  for (let i = 0; i < words.length; i++) {
    const hadPh = RE_HAS_PLACEHOLDER.test(words[i]);
    const w = argv[i];
    // S7e — règle « - » sur le MOT RÉSOLU (pas la valeur brute) : « ls -{{q}} » avec q=l → « -l »
    // = option → refusé. Seuls les mots contenant un placeholder sont testés (les mots littéraux
    // du template sont le choix de l'auteur : « grep -c {{q}} f » passe).
    // S7i — AVANT la règle « - », la DENYLIST d'options dangereuses s'applique à la TÊTE d'option
    // (avant « = ») de chaque mot résolu contenant un placeholder commençant par « - », MÊME avec
    // allowDashArgs:true : la règle « - » générale est levée par allowDashArgs, mais une valeur
    // « --output=/x » (ou « --follow », « --paginate=x »…) ne doit pas passer l'option dangereuse.
    if (hadPh && w.startsWith('-')) {
      const optHead = w.split('=', 1)[0]; // tête d'option avant « = » : « --output=/x » → « --output »
      if (isDangerousOption(optHead)) {
        return { ok: false, reason: reasonDangerousOption(w) };
      }
      if (!isNegativeNumber(w) && !allowDashArgs) {
        return { ok: false, reason: reasonDashWord(w) };
      }
    }
    // S7f règle 3 + S7g — tout mot RÉSOLU commençant par « schéma: » passe le netguard (tout schéma
    // non http(s) refusé, même sans « // » : file:/etc/passwd ; hostname à points finaux retiré :
    // http://localhost./x bloqué ; IP/host privés ou internes → refusé). Ex. « curl -s {{u}} »
    // n'existe plus (règle 1), mais « cat {{f}} » avec f=file:/etc/passwd ou
    // « grep {{q}} http://169.254.169.254/x » aussi.
    if (isBlockedUrl(w)) {
      return { ok: false, reason: reasonBlockedUrl(w) };
    }
    // S7f règle 5 — protection du DATA_DIR (tools.json & co) contre toute écriture par un outil command
    if (wordHitsDataDir(w, opts)) {
      return { ok: false, reason: reasonDataDir(w, dataDirOf(opts)) };
    }
  }
  return { ok: true, cmd: argv.length > 0 ? argv[0] : '', args: argv.slice(1) };
}

/**
 * Nombre négatif strict : « - » suivi d'un nombre décimal/scientifique (ex. -5, -3.14, -1e3).
 * Un argument en « - » qui n'est PAS un nombre négatif est une option potentielle (--output=…).
 */
export function isNegativeNumber(v) {
  const s = typeof v === 'string' ? v : String(v);
  return /^-\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s);
}
