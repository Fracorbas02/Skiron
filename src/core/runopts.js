// src/core/runopts.js — addendum v9 §48.5 (bloc B5) : options de run « façon Hermes ».
// Module PUREMENT FONCTIONNEL (aucune I/O ; un seul import, sans cycle : NATIVE_TOOLS, les noms
// des outils natifs du pont MCP depuis src/mcp-tools-server.js — le graphe d'imports de
// mcp-tools-server.js n'atteint ni runopts.js ni store.js) → testable à l'unité :
//   - resolveRunOptions({ session, settings, config, soul, memorySnapshot?, logger? })
//       → { source, approvalPolicy, toolGlobs:[], promptPrefix, memoryPrefix, toolsetFailClosed }
//       (`logger` est optionnel et purement injecté — le module reste sans I/O : quand un
//        toolset est défini pour la source mais que TOUS ses globs sont invalides, on retombe
//        en FAIL-CLOSED sur NATIVE_READONLY_TOOLS et on loggue l'événement via logger.warn)
//   - resolveSessionRunOptions({ config, store, settings, session, gateway, readSoul })
//       → variante « câblée » pour les ponts (vibe.js / vibe-acp.js) : lit les settings
//         via store.getSettings(), lit le SOUL via readSoul(name) (injecté par l'appelant
//         pour garder ce module pur — readProfileSoul vient de src/features/profiles.js),
//         et tient compte d'un gateway passé en option de run (opts.gateway, ex. gateway.js)
//         quand la session n'a ni gateway ni source.
//   - sanitizeV9(v9) → normalise la clé settings.v9 (persistée via store.saveSettings) ;
//   - resolveRunBudget({ session, settings, source, gateway, budget }) → budget EFFECTIF d'un
//     run (P5.5) : { maxPrice, maxTokens } — priorité par champ : budget explicite/job
//     (args.budget, ex. opts.maxPrice d'un job cron ou du curator P4.6) > platformBudgets[kind
//     de source] (settings.v9) > budgets global (settings.v9) > rien. 0 = « pas de budget » à ce
//     niveau → niveau suivant ; un champ résolu vaut null (aucun cap) ou un nombre > 0.
//   - sanitizeBudget(v) → normalise un objet { maxPrice?, maxTokens? } (jamais de throw).
//
// Contrat §48.5 :
//   source          = session.gateway || session.source || 'web'
//   approvalPolicy  = session.approvalPolicy || settings.v9.platformApprovals[source] || config.defaultApproval
//   toolGlobs       = settings.v9.platformToolsets[source] || [] (+ NATIVE_READONLY_TOOLS forcés
//                     quand un toolset est défini pour la source — F4 : jamais '*vcw_*') ;
//                     S6b (relecteur verify-S3S6) : un glob « namespace entier » explicite
//                     ('*', 'vcw_*', '*vcw_*', 'vcw*', 'vcwx_*'…) est INVALIDE — filtré ici,
//                     jamais émis tel quel ; dans sanitizeV9, retiré de la persistance si un glob
//                     valide subsiste, tableau brut conservé si tous sont invalides (P0-4 :
//                     fail-closed au resolve plutôt que suppression silencieuse = fail-open) ;
//                     verify-wave7 (fix-globs) : '[' et ']' sont retirés de RE_TOOL_GLOB (les
//                     classes de caractères fnmatch contournaient isUnsafeToolGlob) et
//                     isUnsafeToolGlob teste désormais les globs sur les VRAIS noms complets,
//                     y compris préfixés MCP ('mcp__vibecodeweb-tools__vcw_skill_write',
//                     'mcp__vibecodeweb-tools__vcwx_x'…) → 'mcp__vibecodeweb-tools__*' est
//                     détecté comme dangereux ;
//                     FAIL-CLOSED (relecteur S4 finding 4) : si le toolset de la source existe
//                     mais ne contient AUCUN glob valide, on émet quand même un --enabled-tools
//                     restrictif (NATIVE_READONLY_TOOLS) au lieu de retomber sur « aucun
//                     --enabled-tools » (fail-open) ; l'incident est loggué (logger injecté)
//                     et signalé par toolsetFailClosed:true dans le résultat.
//   promptPrefix    = (settings.v9.injectSoul !== false && soul non vide)
//                     ? ("\n\n[SOUL]\n" + soul + "\n[/SOUL]\n").slice(0, 8000) : ''
//                     → injecté sur le PREMIER message du run uniquement (même pattern que
//                       applySkillsPrefix : 1er run de la session, !session.vibeSessionId).
//   memoryPrefix    = bloc mémoire P4.4 (buildMemoryBlock) : en-tête qui explique à l'agent ce
//                     qu'est sa mémoire, la place utilisée, comment et QUAND la mettre à jour
//                     (vcw_memory), selon le mode d'écriture réel du canal (direct / validation
//                     humaine / lecture seule), puis les blocs [MEMORY]…[/MEMORY] et
//                     [USER]…[/USER] du snapshot GELÉ (« (vide) » si vide). Produit dès que la
//                     session a un profil ; '' sinon (et sans snapshot). Plafonné à
//                     MEMORY_SNAPSHOT_MAX_CHARS, balises toujours fermées (F11).
//                     → injecté au PREMIER message de la session uniquement (comme le SOUL) :
//                       avec --resume, vibe garde ce message dans son historique.
//
// Sécurité : validation stricte partout (whitelists, regex), aucune confiance dans les
// settings lus sur disque (ils peuvent être édités à la main ou restaurés d'un backup) :
// toute valeur invalide retombe sur le défaut sûr. Jamais de contenu loggué.

// Seul import du module (accessible sans cycle) : les NOMS des outils natifs du pont MCP
// « vibecodeweb-tools » — isUnsafeToolGlob teste les globs sur ces vrais noms complets,
// y compris préfixés MCP (relecteur verify-wave7, tâche fix-globs).
import { NATIVE_TOOLS } from '../mcp-tools-server.js';

// même regex que src/core/paths.js (redéfinie ici pour garder ce module 100 % pur)
export const RE_ID = /^[A-Za-z0-9_-]{1,64}$/;
// source de run : 'web' | plateforme gateway ('telegram'…) | 'cron'… — whitelist de forme
export const RE_SOURCE = /^[a-z][a-z0-9-]{0,19}$/;
// mêmes politiques que server.js / profiles.js (§4)
export const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
// plafond du prefix SOUL injecté dans le prompt (§48.5 : tronqué à 8 000 car.)
export const SOUL_MAX_CHARS = 8000;
// P4.4 — plafond du bloc mémoire (snapshot gelé) injecté dans le prompt : MEMORY.md (plafond
// 20 000 car. côté profil) + USER.md (8 000) + balises → plafonné à 32 000 car.
// F11 (relecteur verify-p4) : la troncature à ce plafond coupe le CONTENU INTERNE de chaque
// bloc [MEMORY]/[USER] et préserve la balise fermante [/MEMORY]/[/USER] (voir resolveRunOptions).
export const MEMORY_SNAPSHOT_MAX_CHARS = 32000;
// glob d'outils autorisé dans platformToolsets (noms d'outils vibe : file_system.bash,
// mcp__serveur__outil, fs_*…) — pas d'espace, pas de /, pas de contrôle, et PAS de crochets
// '[' / ']' (relecteur verify-wave7, fix-globs : côté vibe, fnmatch interprète '[a-z]' comme
// une classe de caractères alors que globToRegExp l'échappe littéralement en JS → 'vcw_[a-z]*',
// '[v]cw_*', 'vcwx_[a-z]*' contournaient isUnsafeToolGlob et ouvraient tout le namespace
// vcw_/vcwx_ (écritures + commandes) dans --enabled-tools). Un glob contenant des crochets est
// désormais INVALIDE : filtré ici et dans sanitizeV9 — fail-closed s'il est seul dans le toolset
// (P0-4 : sanitizeV9 conserve alors le tableau brut pour que resolveRunOptions déclenche ce
// fail-closed au lieu de supprimer l'entrée silencieusement).
export const RE_TOOL_GLOB = /^[A-Za-z0-9_*?.:-]{1,128}$/;
// S6b (relecteur verify-S3S6) — globs « namespace entier » INTERDITS dans platformToolsets :
// '*' matche TOUS les outils (dont les customs vcwx_* type=command exécutés sur le serveur) ;
// 'vcw_*' / '*vcw_*' / 'vcw*' matchent tous les natifs vcw_* (dont les ÉCRITURES :
// vcw_skill_write, vcw_memory_write, vcw_delegate, vcw_sessions_fork, kanban…) ; 'vcwx_*' matche
// tous les customs. Un tel glob est traité comme INVALIDE (filtré dans resolveRunOptions ; dans
// sanitizeV9, retiré si un glob valide subsiste — P0-4 : tableau brut conservé si tous sont
// invalides, pour déclencher le fail-closed au resolve) : jamais émis tel quel dans
// --enabled-tools ; si le toolset de la source ne contient plus aucun glob valide → fail-closed
// (NATIVE_READONLY_TOOLS + toolsetFailClosed).
function globToRegExp(glob) {
  let re = '';
  for (const ch of String(glob)) {
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
// isUnsafeToolGlob est défini plus bas, après NATIVE_READONLY_TOOLS dont il a besoin.
// Relecteur verify-wave7 (fix-globs) : il teste désormais le glob (côté JS, via globToRegExp)
// contre les VRAIS noms complets des outils dangereux — formes nue ET préfixée MCP
// ('mcp__vibecodeweb-tools__vcw_skill_write', 'mcp__vibecodeweb-tools__vcwx_x') — et non plus
// seulement quelques échantillons nus : 'mcp__vibecodeweb-tools__*' est ainsi détecté.
// F4 (audit S4, docs/AUDIT-2026-12-12.md §1 S4 / §5 F4) — liste EXPLICITE des outils natifs
// du pont MCP « vibecodeweb-tools » en LECTURE seule, forcés quand un toolset est défini pour
// une source. On ne force JAMAIS le glob '*vcw_*' : il laisserait passer les outils natifs en
// écriture (vcw_skill_write, vcw_memory_write kind=soul, vcw_delegate, vcw_sessions_fork,
// vcw_kanban_add/move/claim…) ET tous les outils personnalisés — exposés sous le préfixe
// 'vcwx_<name>' depuis F4 (src/mcp-tools-server.js), dont les type=command exécutés sur le
// serveur. Sans toolset pour la source, toolGlobs reste [] (aucun --enabled-tools au spawn :
// tous les outils, dont vcw_*/vcwx_*, restent actifs — comportement par défaut inchangé).
export const NATIVE_READONLY_TOOLS = [
  'vcw_memory_read',
  'vcw_soul_read',
  'vcw_sessions_search',
  'vcw_sessions_read',
  'vcw_skills_list',
  'vcw_skills_read',
  'vcw_kanban_list',
  'vcw_kanban_read',
  'vcw_profiles_list',
  'vcw_cron_list',
  'vcw_notes_search', // notes de l'agent (lecture)
  'vcw_notes_read',
];
// préfixe sous lequel vibe voit les outils du pont MCP dans --enabled-tools :
// 'mcp__<SERVER_NAME>__<outil>' avec SERVER_NAME = 'vibecodeweb-tools'
// (src/mcp-tools-server.js, enregistré dans ~/.vibe/config.toml)
const MCP_TOOL_PREFIX = 'mcp__vibecodeweb-tools__';
// Relecteur verify-wave7 (fix-globs) — cibles de isUnsafeToolGlob : les VRAIS noms complets
// des outils dangereux tels que vus par vibe, en forme nue ET préfixée MCP :
//   - les natifs en ÉCRITURE / scoping run (NATIVE_TOOLS hors NATIVE_READONLY_TOOLS :
//     vcw_skill_write, vcw_memory_write, vcw_profile_memory, vcw_memory_search, vcw_delegate,
//     vcw_sessions_fork, vcw_kanban_next/add/claim/move…) ;
//   - un échantillon d'outils custom vcwx_<name> (F4 : type=command exécutés sur le serveur).
// Un glob matchant l'un de ces noms ouvrirait côté vibe (fnmatch) tout ou partie du namespace
// vcw_ (écritures) ou vcwx_ (commandes) : il est dangereux. Un glob ne matchant que des noms
// read-only précis (ex. 'vcw_memory_read', 'mcp__vibecodeweb-tools__vcw_memory_read') reste
// autorisé — les natifs read-only sont de toute façon forcés via NATIVE_READONLY_TOOLS quand un
// toolset est défini pour la source.
const UNSAFE_TARGETS = (() => {
  const dangerous = NATIVE_TOOLS.map((t) => t.name).filter((n) => !NATIVE_READONLY_TOOLS.includes(n));
  return [...dangerous, ...dangerous.map((n) => MCP_TOOL_PREFIX + n), 'vcwx_x', MCP_TOOL_PREFIX + 'vcwx_x'];
})();
// vrai si le glob matche (côté JS, via globToRegExp) l'un des vrais noms complets ci-dessus
export function isUnsafeToolGlob(glob) {
  if (typeof glob !== 'string' || !RE_TOOL_GLOB.test(glob)) return false; // invalide syntaxiquement (ex. crochets '[' ']') = filtré ailleurs
  let re;
  try { re = globToRegExp(glob); } catch { return true; }
  return UNSAFE_TARGETS.some((name) => re.test(name));
}
// plafonds anti-abus sur settings.v9 (écriture via store.saveSettings)
export const V9_SOURCES_MAX = 16; // entrées max par sous-objet
export const V9_GLOBS_MAX_PER_SOURCE = 32;
// P5.5 (audit ligne 335) — budgets par source et par job : settings.v9.platformBudgets =
// { web|gateway|cron: { maxPrice?, maxTokens? } } (clés source connues UNIQUEMENT) +
// settings.v9.budgets = défaut global { maxPrice?, maxTokens? }. maxPrice en $ (borné),
// maxTokens en tokens (borné) ; 0 = « pas de budget » (jamais passé en flag --max-price 0).
export const V9_BUDGET_SOURCES = ['web', 'gateway', 'cron'];
export const V9_BUDGET_MAX_PRICE_MAX = 1000; // $ — même ordre que V9_REVIEW_MAX_PRICE_MAX
export const V9_BUDGET_MAX_TOKENS_MAX = 1_000_000_000;
// P4.5/P4.6/P4.8 — v9.memory / v9.skills : nom de modèle (même forme que RE_MODEL de server.js)
const RE_V9_MODEL = /^[A-Za-z0-9._:/-]{1,64}$/;
// clé d'une map writeApproval : kind de source (web|gateway|cron|other|none) ou source brute (« gateway:telegram:123 »)
const RE_V9_APPROVAL_KEY = /^[A-Za-z0-9:_-]{1,160}$/;
const V9_APPROVAL_MAX = 32; // entrées max dans une map writeApproval
const V9_NUDGE_INTERVAL_MAX = 100000;
const V9_REVIEW_MAX_PRICE_MAX = 1000;
// P5.6 — approbations interactives : settings.v9.approvals = { approvers: [...], timeoutSec }.
// approvers : id d'approbateurs gateway (Telegram/Discord/Slack…) autorisés à décider,
// forme ^[A-Za-z0-9_.-]{1,64}$, max 50, dédoublonnés ; timeoutSec : entier 30..3600 (défaut 300),
// délai avant décision automatique « cancelled » d'une demande en attente.
export const RE_V9_APPROVER = /^[A-Za-z0-9_.-]{1,64}$/;
export const V9_APPROVERS_MAX = 50;
export const V9_APPROVALS_TIMEOUT_MIN = 30;
export const V9_APPROVALS_TIMEOUT_MAX = 3600;
export const V9_APPROVALS_TIMEOUT_DEFAULT = 300;

// Normalise une valeur writeApproval (P4.5) : booléen (toutes sources) ou { clé: bool }.
// Retourne undefined si rien de valide (la clé est alors simplement non persistée).
function sanitizeWriteApproval(v) {
  if (typeof v === 'boolean') return v;
  const o = asObj(v);
  if (!o) return undefined;
  const m = {};
  let n = 0;
  for (const [k, val] of Object.entries(o)) {
    if (n >= V9_APPROVAL_MAX) break;
    if (!RE_V9_APPROVAL_KEY.test(k) || typeof val !== 'boolean') continue;
    m[k] = val;
    n++;
  }
  return Object.keys(m).length > 0 ? m : undefined;
}

function asObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

/* ================= Bloc mémoire du 1er message (P4.4, version « auto-explicative ») =================
 * Le bloc injecté au PREMIER message d'une session (jamais aux suivants : avec --resume, vibe garde
 * déjà ce message dans l'historique ; le réinjecter à chaque tour accumulait une copie par message)
 * dit à l'agent :
 *   - que c'est SA mémoire longue, figée au début de la session, et combien de place il reste ;
 *   - comment la modifier (vcw_memory add|patch|remove, kind memory|user) et QUAND le faire de
 *     lui-même, sans qu'on le lui demande (quoi retenir / quoi ne pas retenir) ;
 *   - le mode d'écriture réel du canal : direct, soumis à validation humaine (P4.5), ou lecture
 *     seule (toolset de la source sans vcw_memory).
 * Il est présent même quand la mémoire est vide (sinon un profil neuf ne commence jamais à
 * mémoriser). Les consignes de fond sont AUSSI dans la description de l'outil vcw_memory
 * (src/mcp-tools-server.js), envoyée au modèle à chaque appel : elles survivent à une compaction
 * de l'historique, contrairement à ce bloc. */
const MCP_PREFIX_FOR_MEMORY = 'mcp__vibecodeweb-tools__';

// Même règle que writeApprovalFor (src/mcp-tools-server.js, qui reste l'autorité à l'écriture) :
// booléen global, sinon map { clé: bool } testée sur le kind de source puis la source brute
// (VCW_RUN_SOURCE) ; défaut : web → écriture directe, toute autre source → validation.
// Dupliquée ici car runopts.js ne peut pas importer la logique du pont sans cycle d'imports.
export function memoryWriteApproval(v9, sourceKind, rawSource) {
  const mem = asObj(asObj(v9) && v9.memory);
  const map = mem ? mem.writeApproval : undefined;
  if (typeof map === 'boolean') return map;
  const o = asObj(map);
  if (o) {
    for (const key of [String(sourceKind || ''), String(rawSource || '')]) {
      if (key && typeof o[key] === 'boolean') return o[key];
    }
  }
  const k = String(sourceKind || 'none');
  return !(k === 'web' || k === 'none');
}

// Kind de source d'une session, aligné sur runSourceKind du pont : gateway > cron > source connue
// > 'other' ; pas de source = 'web'.
export function memorySourceKind(session) {
  const sess = asObj(session) || {};
  if (sess.gateway) return 'gateway';
  if (sess.cronJobId) return 'cron';
  const s = typeof sess.source === 'string' ? sess.source : '';
  if (!s) return 'web';
  if (s === 'web' || s === 'gateway' || s === 'cron') return s;
  return 'other';
}

// L'outil vcw_memory est-il activable avec ce toolset ? (toolGlobs vide = aucun --enabled-tools
// = tous les outils actifs). En pratique isUnsafeToolGlob filtre tout glob qui matche un outil
// d'écriture : une source avec toolset est donc toujours en lecture seule.
function toolEnabled(toolGlobs, name) {
  if (!Array.isArray(toolGlobs) || toolGlobs.length === 0) return true;
  return toolGlobs.some((g) => {
    let re;
    try { re = globToRegExp(g); } catch { return false; }
    return re.test(name) || re.test(MCP_PREFIX_FOR_MEMORY + name);
  });
}
const memoryToolEnabled = (toolGlobs) => toolEnabled(toolGlobs, 'vcw_memory');

const fmtInt = (n) => String(Math.max(0, Math.floor(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

function memoryUsage(label, content, limit) {
  const used = content.length;
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? `${label} ${fmtInt(used)}/${fmtInt(limit)} car.`
    : `${label} ${fmtInt(used)} car.`;
}

/**
 * Construit le bloc mémoire du 1er message. Pure.
 * @param {object} a
 * @param {string} [a.profile]   nom du profil ('' si inconnu)
 * @param {object} a.snapshot    { memory, user, at, limits?: { memory, user } }
 * @param {'direct'|'approval'|'readonly'} a.writeMode
 * @returns {string} bloc ('\n\n' en tête, '\n' en fin), plafonné à MEMORY_SNAPSHOT_MAX_CHARS ;
 *   chaque bloc [MEMORY]/[USER] reste correctement fermé (on tronque le CONTENU, jamais la balise).
 */
export function buildMemoryBlock({ profile, snapshot, writeMode, notesSearch = true }) {
  const snap = asObj(snapshot) || {};
  const mem = typeof snap.memory === 'string' ? snap.memory : '';
  const usr = typeof snap.user === 'string' ? snap.user : '';
  const limits = asObj(snap.limits) || {};
  const who = profile && RE_ID.test(profile) ? ` — profil « ${profile} »` : '';

  const lines = [
    `[MÉMOIRE PERSISTANTE${who}]`,
    'Voici ta mémoire courte (les faits essentiels), qui persiste d\'une session à l\'autre, dans son état au début de cette session ' +
      `(${memoryUsage('MEMORY', mem, limits.memory)} · ${memoryUsage('USER', usr, limits.user)}). ` +
      'Elle est figée : ce que tu y changes sera visible à la prochaine session.',
  ];
  if (writeMode === 'readonly') {
    lines.push('Sur ce canal, ta mémoire est en lecture seule : tu ne peux pas la modifier.');
  } else {
    lines.push(
      'Tiens-la à jour TOI-MÊME, sans attendre qu\'on te le demande, avec l\'outil vcw_memory ' +
        '(action add | patch | remove ; kind "memory" pour l\'essentiel à retenir, "user" pour ce que tu sais de l\'utilisateur).'
    );
    if (writeMode === 'approval') {
      lines.push('Sur ce canal, tes écritures sont mises en attente et appliquées après validation par un humain.');
    }
    lines.push(
      'À retenir : préférences et corrections de l\'utilisateur, faits stables sur son environnement ' +
        '(machines, chemins, conventions, outils), décisions prises, leçons tirées d\'une erreur.',
      'À ne pas retenir : l\'avancement de la tâche en cours, ce qui se retrouve dans le code ou les fichiers, ' +
        'le contenu des conversations (retrouvable avec vcw_sessions_search).',
      'Une entrée = un fait court et autonome. Plafond atteint : fusionne (patch) ou supprime (remove) avant d\'ajouter.',
      'Pour un contenu long ou détaillé (rapport, veille, procédure, résultats d\'analyse), utilise tes notes : ' +
        'vcw_notes_add (sans limite de taille globale, recherchable avec vcw_notes_search) ; garde seulement ' +
        'dans cette mémoire l\'essentiel et, si utile, une ligne qui renvoie à la note.'
    );
  }
  // notes (vcw_notes_*) : en écriture, les notes ne passent pas par la file de validation (elles ne
  // sont jamais injectées automatiquement) ; en lecture seule, on ne cite la recherche que si le
  // toolset du canal l'autorise.
  if (writeMode !== 'readonly') {
    lines.push('Avant de refaire un travail, cherche s\'il existe déjà dans tes notes (vcw_notes_search).');
  } else if (notesSearch) {
    lines.push('Tu peux chercher dans tes notes avec vcw_notes_search et les lire avec vcw_notes_read.');
  }
  const header = '\n\n' + lines.join('\n') + '\n';

  // contenu des deux blocs, tronqué proprement pour tenir dans le plafond global
  const blocs = [['MEMORY', mem.trim() ? mem : '(vide)'], ['USER', usr.trim() ? usr : '(vide)']];
  const overhead = (tag) => `[${tag}]\n`.length + `\n[/${tag}]`.length;
  const fixed = header.length + '\n'.length * (blocs.length - 1) + '\n'.length
    + blocs.reduce((n, b) => n + overhead(b[0]), 0);
  const perBloc = Math.max(0, Math.floor((MEMORY_SNAPSHOT_MAX_CHARS - fixed) / blocs.length));
  const parts = blocs.map(([tag, content]) => `[${tag}]\n${Array.from(content).slice(0, perBloc).join('')}\n[/${tag}]`);
  return header + parts.join('\n') + '\n';
}

/* ================= P5.5 — budgets par source et par job (audit ligne 335) =================
 * settings.v9.platformBudgets = { web|gateway|cron: { maxPrice?, maxTokens? } } (clés connues
 * uniquement — sanitizeV9 rejette toute autre clé) ; settings.v9.budgets = défaut global.
 * maxPrice = plafond de coût en $ (borné à V9_BUDGET_MAX_PRICE_MAX), maxTokens = plafond de
 * tokens (borné à V9_BUDGET_MAX_TOKENS_MAX). 0 = « pas de budget » : jamais passé en flag
 * (--max-price 0 n'est JAMAIS émis), la résolution passe au niveau suivant. */

/**
 * Normalise un objet budget { maxPrice?, maxTokens? } (P5.5). Ne throw JAMAIS.
 * @returns {{ maxPrice?: number, maxTokens?: number } | null} — null si aucun champ valide.
 * Valeurs acceptées : nombres finis >= 0 et <= la borne ; 0 est conservé (= « pas de budget »).
 */
export function sanitizeBudget(v) {
  const o = asObj(v);
  if (!o) return null;
  const out = {};
  if (typeof o.maxPrice === 'number' && Number.isFinite(o.maxPrice)
    && o.maxPrice >= 0 && o.maxPrice <= V9_BUDGET_MAX_PRICE_MAX) {
    out.maxPrice = o.maxPrice;
  }
  if (typeof o.maxTokens === 'number' && Number.isFinite(o.maxTokens)
    && o.maxTokens >= 0 && o.maxTokens <= V9_BUDGET_MAX_TOKENS_MAX) {
    out.maxTokens = o.maxTokens;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Kind de source pour les budgets (P5.5) : 'cron' (job cron : session.cronJobId ou
 * source 'cron') > 'gateway' (session.gateway / opts.gateway / source 'gateway') > la source
 * elle-même si c'est une clé connue ('web') ; toute autre source retombe sur 'web'.
 */
export function budgetSourceKind(session, source, gateway) {
  const sess = asObj(session) || {};
  if (sess.cronJobId || source === 'cron') return 'cron';
  if (sess.gateway || gateway || source === 'gateway') return 'gateway';
  if (typeof source === 'string' && V9_BUDGET_SOURCES.includes(source)) return source;
  return 'web';
}

// pickBudgetVal : valeur de budget UTILISABLE (> 0, finie, dans la borne) ou null
// (absente / 0 / invalide = « pas de budget » à ce niveau → on passe au niveau suivant).
function pickBudgetVal(v, max) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > max) return null;
  return v;
}

/**
 * Résout le budget EFFECTIF d'un run (P5.5). Pure.
 * Priorité PAR CHAMP : args.budget (explicite/job : opts.maxPrice/maxTokens passés au startRun,
 * ex. job cron ou curator P4.6) > settings.v9.platformBudgets[kind] > settings.v9.budgets
 * (défaut global) > rien. Un champ non résolu vaut null (aucun cap) ; jamais 0.
 * @param {object}  args.session  session du run (champs lus : gateway, cronJobId, source)
 * @param {object}  args.settings réglages persistés (clé v9)
 * @param {string}  [args.source] source résolue du run (runOpts.source)
 * @param {string}  [args.gateway] opts.gateway du startRun (repli)
 * @param {object}  [args.budget] budget explicite/job { maxPrice?, maxTokens? }
 * @returns {{ maxPrice: number|null, maxTokens: number|null }}
 */
export function resolveRunBudget(args = {}) {
  const { session, settings, source, gateway, budget } = args || {}; // null safe
  const st = asObj(settings) || {};
  const v9 = asObj(st.v9) || {};
  const kind = budgetSourceKind(session, source, gateway);
  const pb = asObj(v9.platformBudgets) || {};
  const srcB = asObj(pb[kind]) || {};
  const glob = asObj(v9.budgets) || {};
  const jobB = asObj(budget) || {};
  const maxPrice = pickBudgetVal(jobB.maxPrice, V9_BUDGET_MAX_PRICE_MAX)
    ?? pickBudgetVal(srcB.maxPrice, V9_BUDGET_MAX_PRICE_MAX)
    ?? pickBudgetVal(glob.maxPrice, V9_BUDGET_MAX_PRICE_MAX)
    ?? null;
  const maxTokens = pickBudgetVal(jobB.maxTokens, V9_BUDGET_MAX_TOKENS_MAX)
    ?? pickBudgetVal(srcB.maxTokens, V9_BUDGET_MAX_TOKENS_MAX)
    ?? pickBudgetVal(glob.maxTokens, V9_BUDGET_MAX_TOKENS_MAX)
    ?? null;
  return { maxPrice, maxTokens };
}

/**
 * Résout les options d'un run (contrat §48.5). Pure.
 * @param {object}  args.session  session (champs lus : gateway, source, approvalPolicy, agent)
 * @param {object}  args.settings réglages persistés (data/settings.json) — clé `v9` optionnelle
 * @param {object}  args.config   config serveur (champ lu : defaultApproval)
 * @param {string}  args.soul     contenu du SOUL.md de l'agent de la session ('' si aucun)
 * @param {object}  [args.memorySnapshot] snapshot mémoire gelé { memory, user, at } (P4.4) — lu
 *                                        sur la session par resolveSessionRunOptions
 * @param {object}  [args.logger] logger optionnel (méthode warn) — fail-closed toolset uniquement
 * @returns {{ source:string, approvalPolicy:string, toolGlobs:string[], promptPrefix:string,
 *             memoryPrefix:string, toolsetFailClosed:boolean }}
 */
export function resolveRunOptions(args = {}) {
  const { session, settings, config, soul, memorySnapshot, runSource, logger } = args || {}; // null safe
  const sess = asObj(session) || {};
  const st = asObj(settings) || {};
  const cfg = asObj(config) || {};
  const v9 = asObj(st.v9) || {};

  // source = session.gateway || session.source || 'web' (valeur invalidée → 'web')
  let source = sess.gateway || sess.source || 'web';
  if (typeof source !== 'string' || !RE_SOURCE.test(source)) source = 'web';

  // approvalPolicy = session.approvalPolicy || platformApprovals[source] || config.defaultApproval
  let approvalPolicy = typeof sess.approvalPolicy === 'string' ? sess.approvalPolicy : '';
  if (!APPROVAL_POLICIES.includes(approvalPolicy)) approvalPolicy = ''; // valeur session non whitelistée → ignorée
  if (!approvalPolicy) {
    const pa = asObj(v9.platformApprovals) || {};
    const cand = pa[source];
    if (typeof cand === 'string' && APPROVAL_POLICIES.includes(cand)) approvalPolicy = cand;
  }
  if (!approvalPolicy) {
    approvalPolicy = typeof cfg.defaultApproval === 'string' && APPROVAL_POLICIES.includes(cfg.defaultApproval)
      ? cfg.defaultApproval
      : 'smart-approve';
  }

  // toolGlobs = platformToolsets[source] || [] (chaque glob validé, plafonné)
  let toolGlobs = [];
  // FAIL-CLOSED (relecteur S4 finding 4) : un toolset défini pour la source mais entièrement
  // invalide ne doit JAMAIS retomber sur « aucun --enabled-tools » (fail-open : tous les
  // outils resteraient actifs, dont les outils custom vcwx_* type=command) → on émet à la place
  // un --enabled-tools RESTRICTIF (NATIVE_READONLY_TOOLS seuls) + log + toolsetFailClosed.
  let toolsetFailClosed = false;
  const ts = asObj(v9.platformToolsets) || {};
  const raw = ts[source];
  if (Array.isArray(raw)) {
    toolGlobs = raw
      // S6b — les globs « namespace entier » ('*', 'vcw_*', '*vcw_*', 'vcwx_*'…) sont INVALIDES :
      // jamais émis tels quels (fail-closed si plus aucun glob valide ne reste)
      .filter((g) => typeof g === 'string' && RE_TOOL_GLOB.test(g) && !isUnsafeToolGlob(g))
      .slice(0, V9_GLOBS_MAX_PER_SOURCE);
    if (raw.length > 0 && toolGlobs.length === 0) {
      toolGlobs = [...NATIVE_READONLY_TOOLS];
      toolsetFailClosed = true;
    }
  } else if (raw !== undefined && raw !== null) {
    // valeur non tableau (settings édités à la main) = toolset illisible → fail-closed idem
    toolGlobs = [...NATIVE_READONLY_TOOLS];
    toolsetFailClosed = true;
  }
  if (toolsetFailClosed && logger && typeof logger.warn === 'function') {
    try {
      logger.warn(`runopts: toolset défini pour la source « ${source} » mais sans aucun glob valide — fail-closed : --enabled-tools restreint à NATIVE_READONLY_TOOLS (${toolGlobs.length} outil(s))`);
    } catch { /* ignore */ }
  }
  // F4 (audit S4) — les toolsets sont une RESTRICTION posée par-dessus la liste de l'agent,
  // jamais un remplacement brutal : quand un toolset est défini pour la source, on force
  // uniquement NATIVE_READONLY_TOOLS (outils natifs du pont en LECTURE seule), dédupliqués.
  // JAMAIS le glob '*vcw_*' (voir la définition de NATIVE_READONLY_TOOLS ci-dessus).
  // Sans toolset pour la source : toolGlobs reste [] → aucun --enabled-tools n'est passé au
  // spawn → comportement par défaut inchangé (tous les outils, dont vcw_*/vcwx_*, actifs).
  if (toolGlobs.length) {
    for (const t of NATIVE_READONLY_TOOLS) {
      if (!toolGlobs.includes(t)) toolGlobs.push(t);
    }
  }

  // promptPrefix : injection du SOUL (sauf injectSoul === false), tronqué à 8 000 car.
  let promptPrefix = '';
  const s = typeof soul === 'string' ? soul : '';
  if (v9.injectSoul !== false && s.trim()) {
    promptPrefix = ('\n\n[SOUL]\n' + s + '\n[/SOUL]\n').slice(0, SOUL_MAX_CHARS);
  }

  // P4.4 — memoryPrefix : bloc mémoire « auto-explicatif » (buildMemoryBlock) construit depuis le
  // snapshot gelé (memorySnapshot = { memory, user, at, limits? }, capturé UNE FOIS au premier run
  // par les ponts vibe.js / vibe-acp.js et stocké sur la session). Produit dès que la session a un
  // profil (même mémoire vide) ou qu'un snapshot est fourni. Les ponts ne l'injectent qu'au
  // PREMIER message de la session (comme le SOUL). Il remplace l'ancien « profileHint ».
  let memoryPrefix = '';
  const snap = asObj(memorySnapshot);
  const rawProfile = typeof sess.profile === 'string' && sess.profile ? sess.profile
    : typeof sess.agent === 'string' ? sess.agent : '';
  const profile = RE_ID.test(rawProfile) ? rawProfile : '';
  if (profile || snap) {
    const writeMode = !memoryToolEnabled(toolGlobs)
      ? 'readonly'
      : memoryWriteApproval(v9, memorySourceKind(sess), runSource) ? 'approval' : 'direct';
    memoryPrefix = buildMemoryBlock({ profile, snapshot: snap || {}, writeMode, notesSearch: toolEnabled(toolGlobs, 'vcw_notes_search') });
  }

  return { source, approvalPolicy, toolGlobs, promptPrefix, memoryPrefix, toolsetFailClosed };
}

/**
 * Variante « câblée » pour les ponts vibe (src/core/vibe.js, src/core/vibe-acp.js).
 * - settings : argument explicite, sinon lus via store.getSettings() ;
 * - soul : lu via readSoul(agent) UNIQUEMENT quand session.agent est renseigné et valide
 *   (readProfileSoul de profiles.js ; toute erreur → '' — un SOUL illisible ne bloque pas le run) ;
 * - gateway : opts.gateway du startRun (ex. gateway.js passe la plateforme) sert de source
 *   seulement si la session n'a ni `gateway` ni `source` (la session persistée reste prioritaire).
 * - memorySnapshot : P4.4 — snapshot gelé lu sur la session (champ `memorySnapshot` posé par le
 *   pont au premier run), sauf si un `memorySnapshot` explicite est passé en argument.
 * - logger  : optionnel, passé à resolveRunOptions (fail-closed toolset uniquement).
 * Toujours pure (readSoul/logger injectés) : aucun import, aucune I/O directe.
 */
export function resolveSessionRunOptions(args = {}) {
  const { config, store, settings, session, gateway, readSoul, memorySnapshot, runSource, logger } = args || {}; // null safe
  const st = settings !== undefined ? settings : (store && typeof store.getSettings === 'function' ? store.getSettings() : {});
  const sess = asObj(session) || {};

  let soul = '';
  const agent = typeof sess.agent === 'string' ? sess.agent : '';
  if (agent && RE_ID.test(agent) && typeof readSoul === 'function') {
    try {
      const s = readSoul(agent);
      if (typeof s === 'string') soul = s;
    } catch {
      soul = ''; // SOUL illisible → pas d'injection, run inchangé
    }
  }

  let eff = sess;
  if (typeof gateway === 'string' && RE_SOURCE.test(gateway) && !sess.gateway && !sess.source) {
    eff = { ...sess, gateway };
  }

  // P4.4 — snapshot mémoire gelé de la session (posé par le pont au premier run) ; un
  // memorySnapshot explicite en argument prime (utile pour les tests unitaires)
  const snap = memorySnapshot !== undefined ? memorySnapshot : eff.memorySnapshot;

  return resolveRunOptions({ session: eff, settings: st, config, soul, memorySnapshot: snap, runSource, logger });
}

/**
 * Normalise la clé `v9` des settings avant persistance (store.saveSettings).
 * Ne throw JAMAIS (la persistance doit rester totale) : toute valeur invalide est
 * jetée, un v9 non-objet devient {} ; `null` signifie « supprimer la clé ».
 * - platformApprovals : { source: policy } avec source RE_SOURCE et policy whitelistée ;
 * - platformToolsets   : { source: [globs RE_TOOL_GLOB] } — P0-4 (audit fonctionnement 2026-12-17) :
 *   une source dont TOUS les globs sont invalides garde son entrée (tableau brut plafonné) pour que
 *   resolveRunOptions déclenche son fail-closed, au lieu d'être supprimée silencieusement (fail-open) ;
 * - injectSoul         : booléen.
 * - P4.5/P4.6/P4.8 — memory : { writeApproval (bool|{source:bool}), nudgeInterval (int >= 1),
 *   reviewMaxPrice (nombre >= 0), reviewModel (string), notifications ('on'|'off') } ;
 *   skills : { writeApproval (bool|{source:bool}) }.
 * - P5.5 — platformBudgets : { web|gateway|cron: { maxPrice?, maxTokens? } } (clés connues
 *   uniquement, valeurs sanitizeBudget) ; budgets : { maxPrice?, maxTokens? } (défaut global).
 * - P5.6 — approvals : { approvers: [id ^[A-Za-z0-9_.-]{1,64}$ max 50 dédoublonnés],
 *   timeoutSec: int 30..3600 } (approbateurs gateway + timeout des demandes de permission).
 * - P5.3/P5.4 — cron : { allowAgentScheduling (bool) } ; sendMessage : { allowAnyRoom (bool),
 *   maxPerRun (int 1..100, défaut 10) }.
 */
export function sanitizeV9(v9) {
  if (v9 === null) return null;
  const src = asObj(v9);
  if (!src) return {};
  const out = {};
  const pa = asObj(src.platformApprovals);
  if (pa) {
    const m = {};
    let n = 0;
    for (const [k, val] of Object.entries(pa)) {
      if (n >= V9_SOURCES_MAX) break;
      if (!RE_SOURCE.test(k) || !APPROVAL_POLICIES.includes(val)) continue;
      m[k] = val;
      n++;
    }
    if (Object.keys(m).length > 0) out.platformApprovals = m;
  }
  const ts = asObj(src.platformToolsets);
  if (ts) {
    const m = {};
    let n = 0;
    for (const [k, val] of Object.entries(ts)) {
      if (n >= V9_SOURCES_MAX) break;
      if (!RE_SOURCE.test(k) || !Array.isArray(val)) continue;
      const globs = val
        // S6b — globs « namespace entier » ('*', 'vcw_*'…) retirés de la persistance quand au
        // moins un glob valide subsiste (resolveRunOptions re-filtre de toute façon à la résolution)
        .filter((g) => typeof g === 'string' && RE_TOOL_GLOB.test(g) && !isUnsafeToolGlob(g))
        .slice(0, V9_GLOBS_MAX_PER_SOURCE);
      if (globs.length > 0) {
        m[k] = globs;
        n++;
      } else if (val.length > 0) {
        // P0-4 (audit fonctionnement 2026-12-17) — FAIL-OPEN corrigé : une source dont TOUS les
        // globs sont invalides ne doit pas être supprimée silencieusement. Sans entrée,
        // resolveRunOptions ne voit aucun toolset → toolGlobs=[] → aucun --enabled-tools → TOUS
        // les outils actifs. On conserve l'entrée avec le tableau BRUT plafonné : resolveRunOptions
        // re-filtre (raw.length > 0 filtré à 0) et déclenche son fail-closed existant
        // (NATIVE_READONLY_TOOLS + toolsetFailClosed + log) — les globs invalides ne sont jamais
        // émis tels quels. Aligne le chemin API sur le chemin « settings.json édité à la main »
        // (chargé sans sanitize), qui fail-close déjà. Un [] explicite reste supprimé (inchangé).
        m[k] = val.slice(0, V9_GLOBS_MAX_PER_SOURCE);
        n++;
      }
    }
    if (Object.keys(m).length > 0) out.platformToolsets = m;
  }
  if (typeof src.injectSoul === 'boolean') out.injectSoul = src.injectSoul;
  // P5.5 — platformBudgets : { <kind>: { maxPrice?, maxTokens? } } — clés connues UNIQUEMENT
  // (web|gateway|cron), chaque entrée normalisée par sanitizeBudget (nombres >= 0, maxPrice
  // borné ; 0 conservé = « pas de budget ») ; une entrée sans aucun champ valide est jetée
  const pb = asObj(src.platformBudgets);
  if (pb) {
    const m = {};
    let n = 0;
    for (const [k, val] of Object.entries(pb)) {
      if (n >= V9_SOURCES_MAX) break;
      if (!V9_BUDGET_SOURCES.includes(k)) continue; // clé source inconnue → rejetée
      const b = sanitizeBudget(val);
      if (b) {
        m[k] = b;
        n++;
      }
    }
    if (Object.keys(m).length > 0) out.platformBudgets = m;
  }
  // P5.5 — budgets : défaut global { maxPrice?, maxTokens? } (mêmes règles)
  const gb = sanitizeBudget(src.budgets);
  if (gb) out.budgets = gb;
  // P4.5/P4.6/P4.8 — v9.memory : writeApproval (bool ou { source: bool }), nudgeInterval (entier >= 0, 0 = désactivé,
  // défaut 10, lu par le hook de fin de run), reviewMaxPrice (nombre >= 0, défaut 0.05, passé en
  // --max-price au curator), reviewModel (modèle du curator, passé en --model), notifications
  // ('on'|'off', défaut on — notification gateway « 💾 Mémoire mise à jour » en fin de run)
  const mem = asObj(src.memory);
  if (mem) {
    const m = {};
    const wa = sanitizeWriteApproval(mem.writeApproval);
    if (wa !== undefined) m.writeApproval = wa;
    if (Number.isInteger(mem.nudgeInterval) && mem.nudgeInterval >= 0 && mem.nudgeInterval <= V9_NUDGE_INTERVAL_MAX) { // 0 = curation auto désactivée
      m.nudgeInterval = mem.nudgeInterval;
    }
    if (typeof mem.reviewMaxPrice === 'number' && Number.isFinite(mem.reviewMaxPrice)
      && mem.reviewMaxPrice >= 0 && mem.reviewMaxPrice <= V9_REVIEW_MAX_PRICE_MAX) {
      m.reviewMaxPrice = mem.reviewMaxPrice;
    }
    if (typeof mem.reviewModel === 'string' && RE_V9_MODEL.test(mem.reviewModel)) m.reviewModel = mem.reviewModel;
    if (mem.notifications === 'on' || mem.notifications === 'off') m.notifications = mem.notifications;
    if (Object.keys(m).length > 0) out.memory = m;
  }
  // P4.5 — v9.skills.writeApproval : idem pour vcw_skill_write
  const sk = asObj(src.skills);
  if (sk) {
    const m = {};
    const wa = sanitizeWriteApproval(sk.writeApproval);
    if (wa !== undefined) m.writeApproval = wa;
    if (Object.keys(m).length > 0) out.skills = m;
  }
  // P5.6 — v9.approvals : { approvers: [id…], timeoutSec } — approbateurs gateway autorisés à
  // décider une demande de permission (en plus du web authentifié, admin) + timeout de
  // résolution automatique. approvers : strings ^[A-Za-z0-9_.-]{1,64}$, max 50, dédoublonnés
  // (ordre conservé) ; timeoutSec : entier 30..3600. Toute valeur invalide est rejetée.
  const ap = asObj(src.approvals);
  if (ap) {
    const m = {};
    if (Array.isArray(ap.approvers)) {
      const seen = new Set();
      const list = [];
      for (const a of ap.approvers) {
        if (typeof a !== 'string' || !RE_V9_APPROVER.test(a)) continue;
        if (seen.has(a)) continue; // dédoublonné
        seen.add(a);
        list.push(a);
        if (list.length >= V9_APPROVERS_MAX) break;
      }
      if (list.length > 0) m.approvers = list;
    }
    if (Number.isInteger(ap.timeoutSec)
      && ap.timeoutSec >= V9_APPROVALS_TIMEOUT_MIN
      && ap.timeoutSec <= V9_APPROVALS_TIMEOUT_MAX) {
      m.timeoutSec = ap.timeoutSec;
    }
    if (Object.keys(m).length > 0) out.approvals = m;
  }
  // P5.3 — v9.cron.allowAgentScheduling (bool) : autorise vcw_cron_* depuis une session cron
  const cr = asObj(src.cron);
  if (cr) {
    const m = {};
    if (typeof cr.allowAgentScheduling === 'boolean') m.allowAgentScheduling = cr.allowAgentScheduling;
    if (Object.keys(m).length > 0) out.cron = m;
  }
  // P5.4 — v9.sendMessage : { allowAnyRoom (bool), maxPerRun (int 1..100) } pour vcw_send_message
  const sm = asObj(src.sendMessage);
  if (sm) {
    const m = {};
    if (typeof sm.allowAnyRoom === 'boolean') m.allowAnyRoom = sm.allowAnyRoom;
    if (Number.isInteger(sm.maxPerRun) && sm.maxPerRun >= 1 && sm.maxPerRun <= 100) m.maxPerRun = sm.maxPerRun;
    if (Object.keys(m).length > 0) out.sendMessage = m;
  }
  return out;
}
