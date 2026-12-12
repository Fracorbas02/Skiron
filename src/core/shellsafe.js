/**
 * src/core/shellsafe.js — sécurité shell des templates d'outils custom type « command »
 * (audit 2026-12-12, correctifs S7 / S7b / S7c). SOURCE UNIQUE, zéro dépendance externe.
 *
 * Importé des DEUX côtés pour garantir la même règle partout (même motif de placeholder) :
 * - src/features/tools.js   → validateCommand à l'ENREGISTREMENT (POST/PUT/import → 400 explicite) ;
 * - src/mcp-tools-server.js  → substShell à l'EXECUTION (défense en profondeur : tools.json édité
 *   à la main → isError, RIEN n'est exécuté).
 *
 * RÈGLE (S7c) — checkTemplateSafe(tpl) → { ok:true, reason:null } | { ok:false, reason:<explicite> } :
 * - si le template ne contient AUCUN placeholder {{…}} (RE_PLACEHOLDER), il est accepté tel quel :
 *   aucune substitution n'a lieu, les quotes/backticks sont le choix de l'auteur ;
 * - sinon (template AVEC placeholder), il est REFUSÉ s'il contient :
 *     · un guillemet double « " », une quote simple « ' » ou un backtick « ` » ;
 *     · une substitution de commande « $( » (même collée), de paramètre « ${ » suivie d'un espace
 *       ou d'un « { » (ex. « ${ {{q}} } », « ${{q}} »), ou une expansion arithmétique « $[ » suivie
 *       d'un espace ou d'un « { » ;
 *     · une évaluation arithmétique « (( » suivie d'un espace ou d'un « { » (ex. « (( {{q}} )) ») ;
 *     · un heredoc « << », une process substitution « <( » ou « >( » ;
 *     · un mot-clé d'interpréteur (détection par word-boundary, insensible à la casse) : eval, exec,
 *       sh, bash, dash, zsh, ksh, csh, tcsh, fish, python, python3, perl, ruby, php, node, lua —
 *       le placeholder ne doit pas être passé COMME SCRIPT à un interpréteur (« sh -c {{q}} »,
 *       « python3 -c {{q}} », « eval {{q}} »…).
 *   Raison : à l'exécution, substShell place chaque valeur entre quotes simples '…' ; si le
 *   template place le placeholder dans un CONTEXTE RÉINTERPRÉTÉ (guillemets, backtick, $( ), ${ },
 *   $[ ], (( )), heredoc non quoté, process substitution, ou comme script d'un interpréteur), la
 *   valeur quotée est RE-PARSÉE par ce contexte et la commande qu'elle contient s'exécute → RCE
 *   (prouvé par le relecteur adversarial sur cette machine, sh = bash 5.3 : « echo $[ {{q}} ] » et
 *   « (( {{q}} )) » avec q = « $(touch …) » créent le fichier).
 *
 * isNegativeNumber(v) — /^−\d+(\.\d+)?([eE][+-]?\d+)?$/ : une valeur d'argument commençant par
 * « - » est refusée par défaut (risque d'option, ex. --output=/chemin) SAUF si c'est un nombre
 * négatif (-5, -3.14, -1e3) ou si l'outil déclare allowDashArgs:true.
 *
 * Node >= 20, stdlib uniquement. Voir CONTRACT.md §13.4 / §49.
 */

// placeholder {{param}} d'un template command — motif unique partagé des deux côtés
export const RE_PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const RE_HAS_PLACEHOLDER = new RegExp(RE_PLACEHOLDER.source); // même motif, non global (test)

// Mot-clés d'interpréteurs (word-boundary, insensible à la casse) : le placeholder passé comme
// script à l'un d'eux (« sh -c {{q}} », « python3 -c {{q}} », « eval {{q}} ») serait réinterprété.
const RE_INTERPRETER = /\b(eval|exec|sh|bash|dash|zsh|ksh|csh|tcsh|fish|python3?|perl|ruby|php|node|lua)\b/i;

// Ce qui est interdit dans un template QUI CONTIENT AU MOINS UN placeholder {{…}} (dans l'ordre
// de test : le premier match donne la description du refus).
const FORBIDDEN_WITH_PLACEHOLDER = [
  { re: /"/, desc: 'un guillemet double « " »' },
  { re: /'/, desc: "une quote simple « ' »" },
  { re: /`/, desc: 'un backtick « ` »' },
  { re: /\$\(/, desc: 'une substitution de commande « $( »' },
  { re: /\$\{(\s|\{)/, desc: 'une substitution de paramètre « ${ »' },
  { re: /\$\[(\s|\{)/, desc: 'une expansion arithmétique « $[ »' },
  { re: /\(\((\s|\{)/, desc: 'une évaluation arithmétique « (( »' },
  { re: /<</, desc: 'un heredoc « << »' },
  { re: /<\(/, desc: 'une process substitution « <( »' },
  { re: />\(/, desc: 'une process substitution « >( »' },
  { re: RE_INTERPRETER, desc: 'un interpréteur (eval, exec, sh, bash, python, node, …) — le placeholder ne doit pas être passé comme script à un interpréteur' },
];

/**
 * Fonction pure : { ok:true, reason:null } si le template est sûr pour une exécution shell
 * (substitution {{param}} avec valeurs entre quotes simples), sinon { ok:false, reason }.
 * Voir l'en-tête du module pour la règle complète (audit S7c).
 */
export function checkTemplateSafe(tpl) {
  const s = typeof tpl === 'string' ? tpl : String(tpl);
  const ph = RE_HAS_PLACEHOLDER.exec(s);
  if (!ph) return { ok: true, reason: null }; // pas de placeholder → aucune substitution, quotes conservées
  for (const f of FORBIDDEN_WITH_PLACEHOLDER) {
    if (f.re.test(s)) {
      return {
        ok: false,
        reason:
          `template refusé (audit S7c) : il contient le placeholder {{${ph[1]}}} et ${f.desc} — ` +
          'les valeurs sont automatiquement entourées de quotes simples et ne doivent jamais apparaître dans un contexte réinterprété ' +
          "(guillemets, backtick, substitution, arithmétique, heredoc, process substitution, ou comme script d'un interpréteur) " +
          '- ex. accepté : grep {{q}} fichier',
      };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Nombre négatif strict : « - » suivi d'un nombre décimal/scientifique (ex. -5, -3.14, -1e3).
 * Un argument en « - » qui n'est PAS un nombre négatif est une option potentielle (--output=…).
 */
export function isNegativeNumber(v) {
  const s = typeof v === 'string' ? v : String(v);
  return /^-\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s);
}
