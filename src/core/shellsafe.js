/**
 * src/core/shellsafe.js — sécurité des templates d'outils custom type « command »
 * (audit 2026-12-12, correctifs S7 / S7b / S7c / S7d). SOURCE UNIQUE, zéro dépendance externe.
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
 * - garde-fou complémentaire (même sans metacaractère, un mot « programme » dangereux reste refusé) :
 *   après retrait des placeholders, AUCUN mot ne doit être un interpréteur/relanceur de commande
 *   (eval, exec, sh, bash, …, python3, perl, node, lua, source, trap, env, xargs, sudo, « . » —
 *   testé sur le mot et sur sa basename pour « /bin/sh ») : en exécution argv, « sh -c {{q}} »
 *   exécuteraity la valeur COMME SCRIPT → RCE. Un mot « sh » dans une URL (https://x.test/sh) est
 *   un faux positif accepté (documenté) : utiliser un template fixe sans placeholder dans ce cas.
 *
 * buildArgv(tpl, values) → { cmd, args } PUR : découpe le template sur les espaces, remplace chaque
 * placeholder dans chaque mot par la valeur BRUTE (argToString : string directe, sinon
 * JSON.stringify) — le mot entier devient UN élément d'argv (une valeur « a b $(touch x) 'c' »
 * reste un seul argument, jamais découpée ni réinterprétée).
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

// S7d — mots « programme » interdits dans un template AVEC placeholder (testés en minuscules,
// sur le mot entier et sur sa basename pour attraper « /bin/sh ») : en exécution argv, passer
// la valeur d'un placeholder COMME SCRIPT à l'un d'eux (« sh -c {{q}} », « python3 -c {{q}} »,
// « env {{q}} »…) exécuterait la commande contenue dans la valeur → RCE. « source »/« . »/« trap »
// sont des builtins shell équivalents. Un template fixe SANS placeholder reste autorisé (shell:true).
const DANGEROUS_WORDS = new Set([
  'eval', 'exec', 'sh', 'bash', 'dash', 'zsh', 'ksh', 'csh', 'tcsh', 'fish',
  'python', 'python3', 'perl', 'ruby', 'php', 'node', 'lua',
  'source', 'trap', 'env', 'xargs', 'sudo', '.',
]);

/** Vrai si le mot (ou sa basename, ex. « /bin/sh » → « sh ») est un programme dangereux. */
export function isDangerousProgram(word) {
  const w = String(word || '');
  if (!w) return false;
  if (DANGEROUS_WORDS.has(w.toLowerCase())) return true;
  if (w.includes('/')) return DANGEROUS_WORDS.has(w.split('/').pop().toLowerCase());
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

/**
 * Fonction pure : { ok:true, shell:boolean } | { ok:false, reason }.
 * - shell:true  → pas de placeholder : commande statique de l'auteur, exécutée via sh -c ;
 * - shell:false → template avec placeholder conforme à la whitelist : exécution en argv, SANS shell.
 * Voir l'en-tête du module pour la règle complète (audit S7d).
 */
export function checkTemplateSafe(tpl) {
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  if (!RE_HAS_PLACEHOLDER.test(s)) {
    // AUCUN placeholder → aucune substitution → commande statique de l'auteur (sh -c comme avant)
    return { ok: true, shell: true };
  }
  // template AVEC placeholder : retirer tous les placeholders, le reste doit être des « mots simples »
  const rest = s.replace(RE_PLACEHOLDER, '');
  if (!RE_SIMPLE_CHARS.test(rest)) {
    return { ok: false, reason: REASON_WHITELIST };
  }
  // garde-fou : aucun mot « programme » dangereux (même composé de caractères autorisés :
  // « sh -c {{q}} », « source {{q}} », « . {{q}} » passent la whitelist de caractères)
  for (const w of rest.split(' ').filter(Boolean)) {
    if (isDangerousProgram(w)) {
      return {
        ok: false,
        reason:
          `template refusé (audit S7d) — le mot « ${w} » est un interpréteur/relanceur de commande ` +
          '(sh, bash, eval, env, source, …) : la valeur d\'un placeholder y serait exécutée COMME SCRIPT — ' +
          'utilisez un template fixe sans placeholder pour du shell avancé',
      };
    }
  }
  return { ok: true, shell: false };
}

/**
 * Construction PURE de l'argv d'un template avec placeholder (exécution sans shell) :
 * découpe le template sur les espaces, remplace chaque placeholder dans chaque mot par la
 * valeur brute (argToString) — le mot entier devient UN SEUL élément d'argv.
 * Retourne { cmd, args } (cmd = premier mot, args = les suivants).
 */
export function buildArgv(tpl, values) {
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  const words = s.split(' ').filter((w) => w.length > 0);
  const argv = words.map((w) => w.replace(RE_PLACEHOLDER, (m, key) => argToString(values, key)));
  return { cmd: argv.length > 0 ? argv[0] : '', args: argv.slice(1) };
}

/**
 * Nombre négatif strict : « - » suivi d'un nombre décimal/scientifique (ex. -5, -3.14, -1e3).
 * Un argument en « - » qui n'est PAS un nombre négatif est une option potentielle (--output=…).
 */
export function isNegativeNumber(v) {
  const s = typeof v === 'string' ? v : String(v);
  return /^-\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s);
}
