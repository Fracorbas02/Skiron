/**
 * src/core/shellsafe.js — sécurité des templates d'outils custom type « command »
 * (audit 2026-12-12, correctifs S7 / S7b / S7c / S7d / S7e). SOURCE UNIQUE, zéro dépendance externe.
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
 * template restent le choix de l'auteur : « git -c x log {{ref}} » reste accepté).
 *
 * buildArgv(tpl, values, opts) → { ok:true, cmd, args } | { ok:false, reason } PUR : rejoue
 * TOUS les checks statiques du mode argv (whitelist + premier mot) puis découpe le template sur
 * les espaces, remplace chaque placeholder dans chaque mot par la valeur BRUTE (argToString :
 * string directe, sinon JSON.stringify) — le mot entier devient UN élément d'argv (une valeur
 * « a b $(touch x) 'c' » reste un seul argument, jamais découpée ni réinterprétée) — puis applique
 * la règle « - » sur chaque mot résolu contenant un placeholder.
 *
 * isNegativeNumber(v) — /^-\d+(\.\d+)?([eE][+-]?\d+)?$/ : une valeur d'argument commençant par
 * « - » est refusée par défaut (risque d'option, ex. --output=/chemin) SAUF si c'est un nombre
 * négatif (-5, -3.14, -1e3) ou si l'outil déclare allowDashArgs:true.
 *
 * Node >= 20, stdlib uniquement. Voir CONTRACT.md §13.4 / §49.
 */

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

/**
 * Checks STATIQUES du mode argv (template AVEC placeholder), partagés par checkTemplateSafe
 * (enregistrement) et buildArgv (exécution, défense en profondeur) :
 * whitelist de caractères + premier mot littéral (pas de placeholder, pas un programme dangereux,
 * pas un chemin) + aucun mot « programme » dangereux ailleurs dans le template.
 * Retourne { ok:true } | { ok:false, reason }.
 */
function checkArgvStatic(s) {
  // S7d — whitelist de caractères sur le template sans ses placeholders
  const rest = s.replace(RE_PLACEHOLDER, '');
  if (!RE_SIMPLE_CHARS.test(rest)) return { ok: false, reason: REASON_WHITELIST };
  const tplWords = s.split(' ').filter((w) => w.length > 0);
  const first = tplWords.length > 0 ? tplWords[0] : '';
  // S7e (a) — AUCUN placeholder dans le PREMIER mot : le programme doit être un mot littéral du template
  if (RE_HAS_PLACEHOLDER.test(first)) return { ok: false, reason: reasonFirstWordPlaceholder(first) };
  // S7e (b) — premier mot = programme : pas un interpréteur/relanceur (basename, casse-insensitive)
  if (isDangerousProgram(first)) return { ok: false, reason: reasonDangerousProgram(first) };
  // S7e (c) — premier mot = chemin relatif/absolu (« ./evil », « /tmp/x ») → refusé en mode argv
  if (first.includes('/') || first.startsWith('.')) return { ok: false, reason: reasonProgramPath(first) };
  // garde-fou sur TOUS les mots (héritage S7d, regex élargie S7e) : « source {{q}} », « . {{q}} »…
  for (const w of rest.split(' ').filter(Boolean)) {
    if (isDangerousProgram(w)) return { ok: false, reason: reasonDangerousProgram(w) };
  }
  return { ok: true };
}

/**
 * Fonction pure : { ok:true, shell:boolean } | { ok:false, reason }.
 * - shell:true  → pas de placeholder : commande statique de l'auteur, exécutée via sh -c ;
 * - shell:false → template avec placeholder conforme (whitelist + premier mot littéral sûr,
 *   cf. checkArgvStatic) : exécution en argv, SANS shell.
 * Voir l'en-tête du module pour la règle complète (audit S7d + S7e).
 */
export function checkTemplateSafe(tpl) {
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  if (!RE_HAS_PLACEHOLDER.test(s)) {
    // AUCUN placeholder → aucune substitution → commande statique de l'auteur (sh -c comme avant)
    return { ok: true, shell: true };
  }
  const chk = checkArgvStatic(s);
  if (!chk.ok) return chk;
  return { ok: true, shell: false };
}

/**
 * Construction PURE de l'argv d'un template avec placeholder (exécution sans shell) :
 * rejoue d'abord TOUS les checks statiques du mode argv (checkArgvStatic) → { ok:false, reason }
 * si le premier mot contient un placeholder, est un programme dangereux ou est un chemin ;
 * sinon découpe le template sur les espaces, remplace chaque placeholder dans chaque mot par la
 * valeur brute (argToString) — le mot entier devient UN SEUL élément d'argv — puis applique la
 * règle « - » au MOT RÉSOLU (word.startsWith('-') sur le mot final, pas sur la valeur brute) pour
 * chaque mot contenant un placeholder : refusé sauf allowDashArgs (opts.allowDashArgs) ou nombre
 * négatif (isNegativeNumber).
 * Retourne { ok:true, cmd, args } (cmd = premier mot, args = les suivants) | { ok:false, reason }.
 */
export function buildArgv(tpl, values, opts) {
  const allowDashArgs = !!(opts && opts.allowDashArgs);
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  const chk = checkArgvStatic(s);
  if (!chk.ok) return { ok: false, reason: chk.reason };
  const words = s.split(' ').filter((w) => w.length > 0);
  const argv = words.map((w) => w.replace(RE_PLACEHOLDER, (m, key) => argToString(values, key)));
  // S7e — règle « - » sur le MOT RÉSOLU (pas la valeur brute) : « ls -{{q}} » avec q=l → « -l »
  // = option → refusé. Seuls les mots contenant un placeholder sont testés (les mots littéraux
  // du template sont le choix de l'auteur : « git -c x log {{ref}} » passe).
  for (let i = 0; i < words.length; i++) {
    if (!RE_HAS_PLACEHOLDER.test(words[i])) continue;
    const w = argv[i];
    if (w.startsWith('-') && !isNegativeNumber(w) && !allowDashArgs) {
      return { ok: false, reason: reasonDashWord(w) };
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
