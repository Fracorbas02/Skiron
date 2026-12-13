/**
 * src/features/tools.js — Bloc backend-v4 de Skiron (addendum v4 §13.4).
 *
 * Outils personnalisés (custom tools) exposés à vibe via un pont MCP stdio
 * (src/mcp-tools-server.js, installé dans ~/.vibe/config.toml par POST /api/tools/install).
 * Exposés au LLM sous le préfixe « vcwx_<name> » (F4, audit S4 : le préfixe « vcw_ » est réservé
 * aux outils natifs du pont, donc un glob '*vcw_*' ne laisse jamais passer un outil custom,
 * notamment type=command) ; le stockage interne (data/tools.json) garde `name` inchangé et
 * l'ancien nom « vcw_<name> » reste accepté en tools/call (alias déprécié, résolu vers
 * « vcwx_<name> » par le pont).
 * S4 (résidu) — denylist de noms à l'enregistrement (POST/PUT/import → 400) : `name` ne doit
 * être égal ni au nom plein ni au nom nu d'un outil natif du pont (NATIVE_TOOLS de
 * src/mcp-tools-server.js, ex. « vcw_memory_read » ou « memory_read ») — le namespace « vcw_ »
 * est réservé aux natifs ; côté pont, tools/call résout les natifs AVANT tout alias et refuse
 * l'alias « vcw_<name> » vers un nom natif → aucun shadow de natif par un outil custom, même
 * type=command. Les autres noms restent exposés en « vcwx_<name> » (préfixe « vcwx_ » ne matche
 * pas le glob '*vcw_*').
 *
 * Persistance : data/tools.json (mode 0600, écriture atomique tmp + rename).
 * Tool = { id, name ^[a-z][a-z0-9_]{1,63}$, description, type:'http'|'command',
 *          params (JSON schema objet), http?:{method,url,headers?,body?},
 *          command?: string (template {{param}}), allowDashArgs?: boolean (défaut false,
 *          type=command : autorise les valeurs d'arguments commençant par « - »),
 *          enabled, createdAt, updatedAt }
 *
 * Routes (auth + X-Requested-With sur les mutantes via le kit wrap de mcp.js) :
 *   - GET    /api/tools            → { tools:[Tool] }
 *   - POST   /api/tools            → 201 { tool } (409 si name existe déjà)
 *   - PUT    /api/tools/:id        → { tool } (champs partiels, 409 si name en conflit)
 *   - DELETE /api/tools/:id        → { ok:true }
 *   - POST   /api/tools/:id/toggle → body { enabled:boolean } → { tool }
 *   - GET    /api/tools/export     → JSON téléchargeable (Content-Disposition: attachment)
 *   - POST   /api/tools/import     → body { tools:[...] } → merge par name (remplace l'existant)
 *   - POST   /api/tools/install    → `vibe mcp add vibecodeweb-tools --transport stdio
 *                                     --command <node> [--arg --disable-warning=ExperimentalWarning]
 *                                     --arg <abs>/src/mcp-tools-server.js`
 *                                     (idempotent : test via la config = source de GET /api/mcp)
 *
 * Validations strictes §13.4 : name ^[a-z][a-z0-9_]{1,63}$, type http|command,
 * url http(s) uniquement, method ∈ GET|POST|PUT|PATCH|DELETE, params = objet JSON schema
 * valide (racine type "object"), command non vide si type=command.
 * Audit S7d/S7e (injection shell) — règles sur type=command, appliquées à l'enregistrement
 * (validateCommand) ET à l'exécution (substShell du pont, défense en profondeur) via la
 * fonction pure checkTemplateSafe du module partagé src/core/shellsafe.js (SOURCE UNIQUE,
 * même motif de placeholder RE_PLACEHOLDER des deux côtés). On abandonne la blacklist
 * textuelle (contournable) au profit d'une WHITELIST + exécution sans shell :
 *   - template SANS placeholder {{…}} → accepté tel quel (commande statique de l'auteur,
 *     exécutée via sh -c côté pont) ;
 *   - template AVEC placeholder → accepté seulement si, une fois les placeholders retirés,
 *     il ne reste QUE des mots simples (lettres, chiffres, _ @ % + = : , . / - et espaces), ET
 *     si son PREMIER mot (le programme) est un mot LITTÉRAL sûr (S7e) : aucun placeholder dans ce
 *     premier mot, aucun mot « programme » dangereux (RE_DANGEROUS_PROGRAM : interpréteurs
 *     awk sed python3.14 tclsh8.6…, shells sh bash…, wrappers env xargs find timeout sudo
 *     sqlite3… — testés sur la basename, casse-insensitive), et pas de chemin (« ./evil », « /x ») ;
 *     il est alors exécuté EN ARGV, SANS SHELL (buildArgv + spawn(cmd, args, {shell:false})) :
 *     la valeur d'un placeholder devient UN élément d'argv, jamais réinterprétée, et la règle
 *     « - » est testée sur le MOT RÉSOLU (« ls -{{q}} » avec q=l → option -l refusée). Sinon → REFUSÉ (400 ici,
 *     isError côté pont, RIEN exécuté) — plus aucun vecteur de relecture ne passe
 *     (« e\val {{q}} », « $0/$SHELL -c {{q}} », « trap {{q}} DEBUG; … », « source {{q}} »,
 *     « echo {{q}} > {{q}} », « ls | grep {{q}} », « echo "{{q}}" », « sh -c {{q}} », « {{q}} {{r}} » (q=awk → RCE), « awk {{q}} », « python3.14 -c {{q}} », « sqlite3 {{db}} {{q}} », « timeout {{t}} {{c}} », « tclsh8.6 {{q}} », « ./evil {{q}} »…) ;
 *   - audit S7f (relecture de 6b00042 : 8 RCE résiduelles via le vrai pont MCP — git -c
 *     core.fsmonitor={{q}} / core.sshCommand / ext::, tar --to-command, script -c, flock/setsid,
 *     rsync -e, ncat --sh-exec, curl file://, cp vers tools.json) : la denylist de programmes ne
 *     suffit pas → ALLOWLIST. En mode argv, le 1er mot (programme) doit être un mot LITTÉRAL
 *     dont la basename est dans SAFE_PROGRAMS (allowlist curatée read-only/bénins : ls cat echo
 *     printf grep … tty) — tout autre programme refusé (message : template STATIQUE sans
 *     placeholder pour les commandes avancées, ou outil type:http pour le réseau) ; aucun
 *     placeholder dans un mot clé=valeur (git -c core.pager={{q}}, ssh -o …) ; tout mot résolu
 *     ressemblant à une URL passe le netguard (isBlockedUrl → core/netguard.js : file: et schémas
 *     non http(s) bloqués, IP/host privés ou internes bloqués pour http(s)) ; tout mot résolu
 *     pointant dans le DATA_DIR refusé (protection de tools.json & co) — appliquées à
 *     l'enregistrement (400 ici, checkTemplateSafe avec dataDir) ET à l'exécution (buildArgv /
 *     substShell côté pont, isError + rien exécuté) ; les templates SANS placeholder restent en
 *     shell:true (sh -c, écrits par l'admin authentifié uniquement) ;
 *   - audit S7g (relecture de 2105274 : « sort --compress-program {{c}} {{f}} » exécutait un
 *     programme, « sort -o {{o}} {{i}} » écrivait un fichier arbitraire ; trou dataDir
 *     « existence-only » ; netguard « localhost. » / « file:/etc/passwd » passés) : « sort »
 *     retiré de SAFE_PROGRAMS, denylist d'options dangereuses (isDangerousOption) sur tout mot
 *     littéral commençant par « - », wordHitsDataDir lexical sans exigence d'existence,
 *     isBlockedUrl sur tout schéma non http(s) même sans « // » + points finaux du hostname
 *     retirés — toutes ces règles passent par checkTemplateSafe (source unique
 *     src/core/shellsafe.js) donc 400 ici automatiquement ;
 *   - champ optionnel `allowDashArgs: boolean` (défaut false) : autorise les valeurs
 *     d'arguments commençant par « - » à l'exécution (refusées sinon, risque d'option
 *     type --output=/chemin) ; les nombres négatifs (-5, -3.14, isNegativeNumber) sont
 *     toujours acceptés.
 *
 * Sécurité : audit de chaque mutation ; JAMAIS de secret loggué — les headers HTTP
 * peuvent contenir des clés (Authorization, etc.) : ils ne sont écrits dans aucun log
 * (seuls id/name/type de l'outil apparaissent dans l'audit et les logs).
 * Un outil type=command exécute du code sur le serveur (comme le bash de vibe) :
 * avertissement côté UI/doc ; ici on se contente de ne jamais logger la commande exécutée.
 *
 * Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §13.4.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Audit S7d/S7e/S7f/S7g — source UNIQUE de la règle shell-safe (checkTemplateSafe + isNegativeNumber +
// RE_PLACEHOLDER + buildArgv + isDangerousProgram + RE_DANGEROUS_PROGRAM + SAFE_PROGRAMS +
// isSafeProgram + isBlockedUrl + wordHitsDataDir + RE_SCHEME + DANGEROUS_OPTIONS +
// DANGEROUS_OPTION_FRAGMENTS + isDangerousOption), partagée avec le pont
// MCP src/mcp-tools-server.js (défense en profondeur : même règle à l'enregistrement et à l'exécution)
import {
  RE_PLACEHOLDER,
  RE_DANGEROUS_PROGRAM,
  checkTemplateSafe,
  isNegativeNumber,
  buildArgv,
  isDangerousProgram,
  SAFE_PROGRAMS,
  isSafeProgram,
  isBlockedUrl,
  wordHitsDataDir,
  RE_SCHEME,
  DANGEROUS_OPTIONS,
  DANGEROUS_OPTION_FRAGMENTS,
  isDangerousOption,
} from '../core/shellsafe.js';
import {
  HttpError,
  RE_ID,
  wrap,
  auditCall,
  sendJson,
  parseToml,
  toMcpServer,
  runVibe,
  vibeHome,
  dataDir,
} from './mcp.js';
// S4 (résidu) — source unique des noms natifs du pont MCP (aucun cycle : mcp-tools-server.js
// n'importe que des modules core) : sert de DENYLIST à la validation (un outil custom ne doit
// JAMAIS porter le nom nu d'un natif ni le préfixe « vcw_ », sinon shadow du natif via l'alias
// « vcw_<name> » du tools/call — résolu côté pont : natifs d'abord, alias refusé)
import { NATIVE_TOOLS } from '../mcp-tools-server.js';

/* ================= Constantes ================= */

const RE_TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/; // §13.4
// S4 (résidu verify-S4 finding 1) — denylist de noms issue des NATIVE_TOOLS du pont
// (src/mcp-tools-server.js) : le namespace « vcw_ » est RÉSERVÉ aux outils natifs. Un name égal
// au nom d'un natif — forme pleine « vcw_memory_read » OU forme nue « memory_read » — est refusé
// à la création, à l'édition (PUT) et à l'import → 400 (anti-shadow : sinon l'alias
// « vcw_<name> » du tools/call pourrait viser le custom au lieu du natif). Le pont résout de
// toute façon les natifs AVANT tout alias et refuse l'alias vers un nom natif. L'outil custom
// reste exposé en « vcwx_<name> » (préfixe « vcwx_ » choisi précisément pour ne PAS matcher '*vcw_*').
const NATIVE_FULL_NAMES = new Set(NATIVE_TOOLS.map((t) => t.name));
const NATIVE_BARE_NAMES = new Set(
  NATIVE_TOOLS.map((t) => (typeof t.name === 'string' && t.name.startsWith('vcw_') ? t.name.slice(4) : t.name))
);
// placeholder {{param}} d'un template command — motif UNIQUE de src/core/shellsafe.js
// (re-exporté sous l'ancien nom pour compatibilité __test)
const RE_CMD_PLACEHOLDER = RE_PLACEHOLDER;
// Règle S7d/S7e/S7f — DÉLÉGUÉE à src/core/shellsafe.js (checkTemplateSafe importée ci-dessus) :
// même fonction pure, même motif de placeholder, appliquée ici à l'enregistrement
// (validateCommand, avec opts.dataDir pour la règle S7f 5) ET côté pont MCP à l'exécution
// (substShell). WHITELIST : un template AVEC placeholder n'est accepté que si, placeholders
// retirés, il ne reste que des mots simples (lettres, chiffres, _ @ % + = : , . / - et espaces),
// ET si son premier mot est un mot LITTÉRAL dont la basename est dans l'ALLOWLIST
// SAFE_PROGRAMS (S7f), sans chemin (« ./x »/« /x »), ET aucun mot clé=valeur avec placeholder
// (S7f), ET les mots littéraux URL/dataDir passent (S7f règles 3/5) — il sera exécuté en argv
// SANS shell côté pont, avec la règle « - » testée sur le mot résolu. Template SANS placeholder
// → accepté tel quel (statique, sh -c, admin authentifié uniquement).

const TOOL_TYPES = ['http', 'command'];
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']; // whitelist §13.4
const RE_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/; // token HTTP (RFC 9110)
const MAX_DESC = 2000;
// P2.2b — le binaire node s'appelle aussi « nodejs » (paquet Debian) : node, node.exe,
// nodejs, nodejs.exe, node.js (testé sur la BASENAME de process.execPath, casse-insensitive).
export const RE_NODE_BIN = /^(node|nodejs)(\.exe|js)?$/i;
export function isNodeBinary(execPath) {
  return RE_NODE_BIN.test(path.basename(String(execPath || '')));
}
const MAX_PARAMS_JSON = 16_000;
const MAX_HEADERS = 32;
const MAX_HEADER_VALUE = 4096;
const MAX_HTTP_BODY = 65_536;
const MAX_COMMAND = 8192;
const MAX_TOOLS = 500;
const MAX_IMPORT = 200;
const INSTALL_NAME = 'vibecodeweb-tools';

/* §40 — purge du cache de descripteurs MCP de vibe pour notre serveur.
 * vibe met en cache les tools/list de chaque serveur MCP sous
 * ~/.vibe/logs/mcp-descriptors/{unified,legacy}/… (TTL 24 h), avec une clé =
 * fingerprint de la CONFIG du serveur (pas du code). Conséquence : si
 * mcp-tools-server.js évolue (nouvel outil, description réécrite), vibe continue de
 * présenter au modèle les vieux outils jusqu'à expiration du cache.
 * Purge : (a) à chaque (ré)installation du pont (route tools install) ; (b) AU BOOT du serveur,
 * uniquement si le cache est périmé, c.-à-d. si un outil natif y manque ou y a une description /
 * un schéma différent (purgeStaleMcpDescriptorCache). La session vibe suivante re-découvre alors
 * les outils à jour.
 * Racines : vibeHome() désigne le dossier PARENT de .vibe dans Skiron (cf. config.toml, agents) →
 * <vibeHome>/.vibe/logs/mcp-descriptors ; <vibeHome>/logs/mcp-descriptors est aussi parcouru au cas
 * où VIBE_HOME pointerait directement sur le dossier .vibe (convention de vibe). Seuls les fichiers
 * JSON dont sourceName = « vibecodeweb-tools » sont supprimés. */
function mcpDescriptorRoots() {
  const h = vibeHome();
  return [...new Set([path.join(h, '.vibe', 'logs', 'mcp-descriptors'), path.join(h, 'logs', 'mcp-descriptors')])];
}

// vrai si le cache ne correspond plus aux outils natifs exposés par le pont
function descriptorCacheIsStale(doc) {
  const list = doc && Array.isArray(doc.descriptors) ? doc.descriptors : [];
  const byName = new Map();
  for (const d of list) {
    const n = d && (d.remoteName || d.name);
    if (typeof n === 'string') byName.set(n, d);
  }
  for (const t of NATIVE_TOOLS) {
    const d = byName.get(t.name);
    if (!d) return true;
    if (d.description !== t.description) return true;
    if (JSON.stringify(d.inputSchema) !== JSON.stringify(t.inputSchema)) return true;
  }
  return false;
}

function purgeMcpDescriptorCache(ctx, { onlyIfStale = false } = {}) {
  let purged = 0;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 2) walk(p, depth + 1);
        continue;
      }
      if (!e.name.endsWith('.json')) continue;
      try {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        const src = d.sourceName || d.source_name || '';
        if (src !== INSTALL_NAME) continue;
        if (onlyIfStale && !descriptorCacheIsStale(d)) continue;
        fs.unlinkSync(p);
        purged++;
      } catch { /* fichier illisible : on ignore */ }
    }
  };
  for (const root of mcpDescriptorRoots()) walk(root, 0);
  if (purged && ctx.logger) ctx.logger.info(`tools: cache descripteurs MCP « ${INSTALL_NAME} » purgé (${purged} entrée(s)) — les outils à jour (vcw_* natifs, vcwx_* perso) seront découverts à la prochaine session vibe`);
  return purged;
}

/** Au boot : purge le cache vibe de notre serveur MCP s'il ne correspond plus aux outils natifs. */
export function purgeStaleMcpDescriptorCache(ctx) {
  try { return purgeMcpDescriptorCache(ctx, { onlyIfStale: true }); } catch { return 0; }
}

// Chemin absolu du pont MCP lancé par vibe (<racine>/src/mcp-tools-server.js)
const MCP_SERVER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp-tools-server.js');

const firstLine = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l) || '';

/* ================= Persistance data/tools.json (0600, atomique) ================= */

function createToolsStore(ctx) {
  const file = path.join(dataDir(ctx), 'tools.json');
  let tools = [];

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tools) ? raw.tools : [];
      tools = arr.filter((t) => t && typeof t === 'object');
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      tools = []; // fichier absent ou illisible → liste vide
    }
  }

  // écriture atomique : tmp (mode 0600) + rename, puis chmod 0600 sur la cible
  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ tools }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance tools.json impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  load();

  return {
    file,
    list: () => tools,
    get: (id) => tools.find((t) => t && t.id === id) || null,
    findByName: (name) => tools.find((t) => t && t.name === name) || null,
    save(tool) {
      const i = tools.findIndex((t) => t && t.id === tool.id);
      if (i >= 0) tools[i] = tool;
      else tools.push(tool);
      persist();
      return tool;
    },
    remove(id) {
      const i = tools.findIndex((t) => t && t.id === id);
      if (i < 0) return false;
      tools.splice(i, 1);
      persist();
      return true;
    },
  };
}

/* ================= Validations strictes §13.4 ================= */

function validateParamsSchema(params) {
  if (params === undefined || params === null) return { type: 'object', properties: {} };
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new HttpError(400, 'bad_request', 'params doit être un objet (JSON schema)');
  }
  if (params.type !== undefined && params.type !== 'object') {
    throw new HttpError(400, 'bad_request', 'params.type doit être "object" (schéma racine)');
  }
  if (
    params.properties !== undefined &&
    (typeof params.properties !== 'object' || params.properties === null || Array.isArray(params.properties))
  ) {
    throw new HttpError(400, 'bad_request', 'params.properties doit être un objet');
  }
  if (params.required !== undefined && (!Array.isArray(params.required) || params.required.some((r) => typeof r !== 'string'))) {
    throw new HttpError(400, 'bad_request', 'params.required doit être un tableau de chaînes');
  }
  if (JSON.stringify(params).length > MAX_PARAMS_JSON) {
    throw new HttpError(400, 'bad_request', `params trop grand (> ${MAX_PARAMS_JSON} car. en JSON)`);
  }
  return params;
}

function validateHttpConfig(http) {
  if (!http || typeof http !== 'object' || Array.isArray(http)) {
    throw new HttpError(400, 'bad_request', 'http requis (objet {method,url,headers?,body?}) pour type=http');
  }
  if (typeof http.method !== 'string' || !HTTP_METHODS.includes(http.method.toUpperCase())) {
    throw new HttpError(400, 'bad_request', `http.method invalide (whitelist ${HTTP_METHODS.join('|')})`);
  }
  if (typeof http.url !== 'string' || !http.url.trim()) {
    throw new HttpError(400, 'bad_request', 'http.url requis (chaîne non vide)');
  }
  let u;
  try {
    u = new URL(http.url.trim());
  } catch {
    throw new HttpError(400, 'bad_request', 'http.url invalide (URL absolue attendue)');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HttpError(400, 'bad_request', 'http.url doit être en http:// ou https:// (refus des autres protocoles)');
  }
  const out = { method: http.method.toUpperCase(), url: u.toString() };
  if (http.headers !== undefined) {
    if (typeof http.headers !== 'object' || http.headers === null || Array.isArray(http.headers)) {
      throw new HttpError(400, 'bad_request', 'http.headers doit être un objet { "Nom": "valeur" }');
    }
    const entries = Object.entries(http.headers);
    if (entries.length > MAX_HEADERS) {
      throw new HttpError(400, 'bad_request', `http.headers: trop d'en-têtes (> ${MAX_HEADERS})`);
    }
    const headers = {};
    for (const [k, v] of entries) {
      if (typeof k !== 'string' || !RE_HEADER_NAME.test(k)) {
        throw new HttpError(400, 'bad_request', `http.headers: nom d'en-tête invalide "${String(k).slice(0, 40)}"`);
      }
      if (typeof v !== 'string' || v.length > MAX_HEADER_VALUE) {
        throw new HttpError(400, 'bad_request', `http.headers.${k}: valeur chaîne <= ${MAX_HEADER_VALUE} car. requise`);
      }
      headers[k] = v;
    }
    out.headers = headers;
  }
  if (http.body !== undefined) {
    if (typeof http.body !== 'string' || http.body.length > MAX_HTTP_BODY) {
      throw new HttpError(400, 'bad_request', `http.body doit être une chaîne <= ${MAX_HTTP_BODY} car.`);
    }
    out.body = http.body;
  }
  return out;
}

function validateCommand(command, opts) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new HttpError(400, 'bad_request', 'command requis (template non vide, ex. "grep {{q}} f.txt") pour type=command');
  }
  if (command.length > MAX_COMMAND) {
    throw new HttpError(400, 'bad_request', `command trop long (> ${MAX_COMMAND} car.)`);
  }
  // Audit S7d/S7e/S7f : règle via checkTemplateSafe du module partagé src/core/shellsafe.js (même
  // fonction pure et même motif de placeholder que substShell côté pont MCP) — whitelist de
  // caractères + premier mot littéral de l'ALLOWLIST SAFE_PROGRAMS (S7f, pas de programme
  // dangereux ni chemin) + pas de clé=valeur avec placeholder (S7f) + URL/dataDir sur les mots
  // littéraux (S7f) + exécution argv sans shell pour les templates avec placeholder — les
  // nouvelles règles passent par là automatiquement. opts.dataDir = dataDir(ctx) pour la
  // règle S7f 5 (protection du DATA_DIR). Voir l'en-tête.
  const chk = checkTemplateSafe(command, opts);
  if (!chk.ok) throw new HttpError(400, 'bad_request', chk.reason);
  return command;
}

/**
 * Validation d'un payload de tool NEUF (POST / import) :
 * retourne un objet tool normalisé SANS id/createdAt/updatedAt (posés par l'appelant).
 * opts optionnel : { dataDir } (règle S7f 5 — protection du DATA_DIR à l'enregistrement).
 */
function validateNewTool(body, opts) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  if (typeof body.name !== 'string' || !RE_TOOL_NAME.test(body.name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[a-z][a-z0-9_]{1,63}$)');
  }
  // S4 (résidu) — name = nom d'un natif du pont (forme pleine « vcw_x » ou nue « x ») refusé :
  // le namespace « vcw_ » est réservé aux natifs (anti-shadow ; le pont résout de toute façon
  // les natifs vcw_* en premier et refuse l'alias « vcw_<name> » vers un nom natif)
  if (NATIVE_FULL_NAMES.has(body.name) || NATIVE_BARE_NAMES.has(body.name)) {
    throw new HttpError(400, 'bad_request', `name « ${body.name} » réservé : c'est le nom d'un outil natif du pont MCP (vcw_${body.name.replace(/^vcw_/, '')}) — le préfixe « vcw_ » est réservé aux natifs, aucun outil custom ne peut porter ce nom (exposé en « vcwx_<name> »)`);
  }
  if (typeof body.description !== 'string' || !body.description.trim() || body.description.length > MAX_DESC) {
    throw new HttpError(400, 'bad_request', `description requise (chaîne non vide, <= ${MAX_DESC} car.)`);
  }
  if (typeof body.type !== 'string' || !TOOL_TYPES.includes(body.type)) {
    throw new HttpError(400, 'bad_request', `type invalide (attendu ${TOOL_TYPES.join('|')})`);
  }
  // Audit S7d — allowDashArgs : booléen optionnel, réservé aux outils type=command
  // (autorise à l'exécution les valeurs d'arguments commençant par « - » ; refusées sinon,
  // sauf les nombres négatifs comme -5/-3.14 qui ne sont pas des options — isNegativeNumber)
  if (body.allowDashArgs !== undefined && typeof body.allowDashArgs !== 'boolean') {
    throw new HttpError(400, 'bad_request', 'allowDashArgs doit être un booléen (réservé aux outils type=command, audit S7)');
  }
  const tool = {
    name: body.name,
    description: body.description.trim(),
    type: body.type,
    params: validateParamsSchema(body.params),
    enabled: body.enabled !== undefined ? body.enabled : true,
    allowDashArgs: body.allowDashArgs === true,
  };
  if (typeof tool.enabled !== 'boolean') {
    throw new HttpError(400, 'bad_request', 'enabled doit être un booléen');
  }
  if (tool.type === 'http') tool.http = validateHttpConfig(body.http);
  else tool.command = validateCommand(body.command, opts);
  return tool;
}

/* ================= Helpers routes ================= */

// Même source que GET /api/mcp : section [[mcp_servers]] (ou mcp_servers = [...]) de ~/.vibe/config.toml
function listMcpServers() {
  try {
    const file = path.join(vibeHome(), '.vibe', 'config.toml');
    const doc = parseToml(fs.readFileSync(file, 'utf8'));
    const arr = doc && Array.isArray(doc.mcp_servers) ? doc.mcp_servers : [];
    return arr.filter((s) => s && typeof s === 'object').map(toMcpServer).filter((s) => typeof s.name === 'string');
  } catch {
    return [];
  }
}

/* ================= register ================= */

export { checkTemplateSafe, isNegativeNumber, RE_PLACEHOLDER, buildArgv, isDangerousProgram, RE_DANGEROUS_PROGRAM, SAFE_PROGRAMS, isSafeProgram, isBlockedUrl, wordHitsDataDir, RE_SCHEME, DANGEROUS_OPTIONS, DANGEROUS_OPTION_FRAGMENTS, isDangerousOption };

export function register(ctx) {
  const { app } = ctx;
  const store = createToolsStore(ctx);
  // §40 — cache de descripteurs vibe périmé (outils ajoutés / descriptions réécrites) → purgé au boot
  purgeStaleMcpDescriptorCache(ctx);
  // S7f — dataDir transmis à la validation (règle 5 : protection du DATA_DIR à l'enregistrement)
  const dd = dataDir(ctx);

  function getToolOrError(params) {
    const id = params.id;
    if (typeof id !== 'string' || !RE_ID.test(id)) {
      throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    const tool = store.get(id);
    if (!tool) throw new HttpError(404, 'not_found', 'outil inconnu');
    return tool;
  }

  // Les réponses API ne renvoient jamais les valeurs d'en-têtes sensibles en clair (CWE-200)
  const RE_SECRET_HDR = /authorization|api[-_]?key|token|secret|password|cookie|proxy-authorization|auth/i;
  const MASKED = '••••••';
  function publicTool(t) {
    if (!t || typeof t !== 'object') return t;
    const out = { ...t };
    if (out.http && typeof out.http === 'object' && out.http.headers && typeof out.http.headers === 'object' && !Array.isArray(out.http.headers)) {
      const headers = {};
      for (const [k, v] of Object.entries(out.http.headers)) headers[k] = RE_SECRET_HDR.test(k) ? MASKED : String(v);
      out.http = { ...out.http, headers };
    }
    return out;
  }

  // L'ordre d'enregistrement compte : les routes statiques (export/import/install)
  // sont enregistrées AVANT /api/tools/:id pour ne pas être capturées par le paramètre.

  // GET /api/tools → { tools:[...] }
  app.get('/api/tools', wrap(ctx, 'GET', '/api/tools', async (c) => {
    sendJson(c.res, 200, { tools: store.list().map(publicTool) });
  }));

  // POST /api/tools → 201 { tool }
  app.post('/api/tools', wrap(ctx, 'POST', '/api/tools', async (c) => {
    const { res, body, ip } = c;
    const v = validateNewTool(body, { dataDir: dd });
    if (store.findByName(v.name)) {
      auditCall(ctx, ip, 'tools.create', v.name, 'conflict');
      throw new HttpError(409, 'conflict', `un outil nommé « ${v.name} » existe déjà`);
    }
    if (store.list().length >= MAX_TOOLS) {
      throw new HttpError(400, 'bad_request', `trop d'outils (max ${MAX_TOOLS})`);
    }
    const now = new Date().toISOString();
    // NB : on ne loggue JAMAIS http.headers (peut contenir des secrets) — seulement id/name/type
    const tool = { ...v, id: randomUUID(), createdAt: now, updatedAt: now };
    store.save(tool);
    auditCall(ctx, ip, 'tools.create', `${tool.id}:${tool.name}`, `type:${tool.type}`);
    sendJson(res, 201, { tool: publicTool(tool) });
  }));

  // À l'import, un header dont la valeur est le masque d'export (••••••) signifie « secret non
  // exporté » : on conserve la valeur courante de l'outil existant, sinon le round-trip
  // export → import casserait l'outil. Retourne { tool, maskedKept }.
  function preserveMaskedHeaders(existing, incoming) {
    let maskedKept = 0;
    const tool = { ...incoming };
    if (
      tool.http && existing.http &&
      tool.http.headers && typeof tool.http.headers === 'object' && !Array.isArray(tool.http.headers) &&
      existing.http.headers && typeof existing.http.headers === 'object' && !Array.isArray(existing.http.headers)
    ) {
      const headers = { ...tool.http.headers };
      for (const [k, v] of Object.entries(headers)) {
        if (v === MASKED && typeof existing.http.headers[k] === 'string') {
          headers[k] = existing.http.headers[k];
          maskedKept++;
        }
      }
      tool.http = { ...tool.http, headers };
    }
    return { tool, maskedKept };
  }

  // GET /api/tools/export → JSON téléchargeable (Content-Disposition: attachment).
  // CWE-200 — comme GET /api/tools, les headers sensibles sont MASQUÉS dans l'export :
  // un fichier exporté ne contient aucun secret (réimporté tel quel, voir preserveMaskedHeaders).
  app.get('/api/tools/export', wrap(ctx, 'GET', '/api/tools/export', async (c) => {
    const { res, ip } = c;
    auditCall(ctx, ip, 'tools.export', `count:${store.list().length}`, 'ok');
    const payload = { version: 1, exportedAt: new Date().toISOString(), tools: store.list().map(publicTool) };
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="vibecodeweb-tools.json"',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload, null, 2));
  }));

  // POST /api/tools/import → body { tools:[...] } → merge par name (remplace l'existant)
  app.post('/api/tools/import', wrap(ctx, 'POST', '/api/tools/import', async (c) => {
    const { res, body, ip } = c;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.tools)) {
      throw new HttpError(400, 'bad_request', 'corps attendu : { "tools": [ ... ] }');
    }
    if (body.tools.length < 1 || body.tools.length > MAX_IMPORT) {
      throw new HttpError(400, 'bad_request', `tools: tableau de 1 à ${MAX_IMPORT} entrées requis`);
    }
    // validation stricte de TOUT le lot avant toute mutation
    const incoming = body.tools.map((t, i) => {
      try {
        return validateNewTool(t, { dataDir: dd });
      } catch (e) {
        if (e instanceof HttpError) throw new HttpError(400, 'bad_request', `tools[${i}]: ${e.message}`);
        throw e;
      }
    });
    const seen = new Set();
    incoming.forEach((t, i) => {
      if (seen.has(t.name)) {
        throw new HttpError(400, 'bad_request', `tools[${i}]: name « ${t.name} » dupliqué dans le lot`);
      }
      seen.add(t.name);
    });
    // plafond : seules les CRÉATIONS comptent (un import qui met à jour des outils existants
    // ne doit pas échouer « trop d'outils » alors qu'aucun outil n'est créé)
    const creations = incoming.filter((t) => !store.findByName(t.name)).length;
    if (store.list().length + creations > MAX_TOOLS) {
      throw new HttpError(400, 'bad_request', `trop d'outils au total (max ${MAX_TOOLS})`);
    }
    const now = new Date().toISOString();
    let created = 0;
    let updated = 0;
    let maskedKept = 0;
    for (const t of incoming) {
      const existing = store.findByName(t.name);
      if (existing) {
        // merge par name : remplace le contenu, conserve id/createdAt ; les headers masqués
        // à l'export (••••••) reprennent la valeur courante (round-trip sans perdre le secret)
        const { tool, maskedKept: mk } = preserveMaskedHeaders(existing, t);
        maskedKept += mk;
        store.save({ ...tool, id: existing.id, createdAt: existing.createdAt, updatedAt: now });
        updated++;
      } else {
        store.save({ ...t, id: randomUUID(), createdAt: now, updatedAt: now });
        created++;
      }
    }
    auditCall(ctx, ip, 'tools.import', `created:${created},updated:${updated}`, 'ok');
    sendJson(res, 200, { ok: true, imported: incoming.length, created, updated, maskedSecretsKept: maskedKept });
  }));

  // POST /api/tools/install → enregistre le pont MCP dans vibe (idempotent)
  app.post('/api/tools/install', wrap(ctx, 'POST', '/api/tools/install', async (c) => {
    const { res, ip } = c;
    // idempotence : même source que GET /api/mcp (config.toml de vibe)
    const already = listMcpServers().find((s) => s.name === INSTALL_NAME);
    if (already) {
      // §40 — déjà installé : on purge quand même le cache de descripteurs vibe (TTL 24 h)
      // pour que les outils vcwx_* ajoutés depuis soient visibles à la prochaine session
      const purged = purgeMcpDescriptorCache(ctx);
      auditCall(ctx, ip, 'tools.install', INSTALL_NAME, `already_installed, cachePurged:${purged}`);
      sendJson(res, 200, { ok: true, installed: false, alreadyInstalled: true, status: 'already_installed', cachePurged: purged, message: 'Le pont « vibecodeweb-tools » est déjà installé dans vibe ; le cache de descripteurs MCP est purgé (les nouveaux outils vcw_* natifs / vcwx_* personnalisés apparaîtront à la prochaine session).', server: already });
      return;
    }
    // spawn args tableau uniquement (§5.9) : node <abs>/src/mcp-tools-server.js
    // + env pour que le pont retrouve tools.json et homeDir même si vibe les perd
    const homeDir = (ctx.config && ctx.config.homeDir) || '';
    const cliArgs = [
      'mcp', 'add', INSTALL_NAME,
      '--transport', 'stdio',
      '--command', process.execPath,
    ];
    // P2.1 — le pont est lancé en invocation node DIRECTE (--command = binaire node) :
    // on passe --disable-warning=ExperimentalWarning en 1er --arg (avant le chemin du
    // script, sinon node le prendrait pour un argv du script) pour masquer l'avertissement
    // « SQLite is experimental » de node:sqlite côté pont MCP (Node >= 22.13).
    // P2.2b — « nodejs » (Debian) matche aussi (isNodeBinary : node/nodejs[.exe|.js]).
    if (isNodeBinary(process.execPath)) {
      cliArgs.push('--arg', '--disable-warning=ExperimentalWarning');
    }
    cliArgs.push('--arg', MCP_SERVER_PATH, '--env', `VIBECODEWEB_DATA_DIR=${dataDir(ctx)}`);
    if (homeDir) cliArgs.push('--env', `VIBECODEWEB_HOME_DIR=${homeDir}`);
    const r = await runVibe(ctx, cliArgs);
    if (r.code !== 0) {
      auditCall(ctx, ip, 'tools.install', INSTALL_NAME, 'error');
      const msg = firstLine(r.stderr || r.stdout || r.error || 'échec de vibe mcp add').slice(0, 300);
      throw new HttpError(400, 'bad_request', `vibe mcp add a échoué: ${msg}`);
    }
    const server = listMcpServers().find((s) => s.name === INSTALL_NAME) || null;
    const purged = purgeMcpDescriptorCache(ctx); // §40
    auditCall(ctx, ip, 'tools.install', INSTALL_NAME, `ok, cachePurged:${purged}`);
    sendJson(res, 200, { ok: true, installed: true, alreadyInstalled: false, status: 'installed', cachePurged: purged, message: 'Pont « vibecodeweb-tools » installé dans vibe (présent à la prochaine session).', server });
  }));

  // PUT /api/tools/:id → { tool } (champs partiels ; le name en conflit → 409)
  app.put('/api/tools/:id', wrap(ctx, 'PUT', '/api/tools/:id', async (c) => {
    const { res, params, body, ip } = c;
    const existing = getToolOrError(params);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    // on fusionne puis on revalide le tool complet (mêmes règles strictes que POST)
    const candidate = {
      name: body.name !== undefined ? body.name : existing.name,
      description: body.description !== undefined ? body.description : existing.description,
      type: body.type !== undefined ? body.type : existing.type,
      params: body.params !== undefined ? body.params : existing.params,
      enabled: body.enabled !== undefined ? body.enabled : existing.enabled,
      allowDashArgs: body.allowDashArgs !== undefined ? body.allowDashArgs : existing.allowDashArgs,
      http: body.http !== undefined ? body.http : existing.http,
      command: body.command !== undefined ? body.command : existing.command,
    };
    const v = validateNewTool(candidate, { dataDir: dd });
    const clash = store.findByName(v.name);
    if (clash && clash.id !== existing.id) {
      auditCall(ctx, ip, 'tools.update', `${existing.id}:${v.name}`, 'conflict');
      throw new HttpError(409, 'conflict', `un autre outil nommé « ${v.name} » existe déjà`);
    }
    const tool = { ...v, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString() };
    store.save(tool);
    auditCall(ctx, ip, 'tools.update', `${tool.id}:${tool.name}`, `type:${tool.type}`);
    sendJson(res, 200, { tool: publicTool(tool) });
  }));

  // DELETE /api/tools/:id → { ok:true }
  app.delete('/api/tools/:id', wrap(ctx, 'DELETE', '/api/tools/:id', async (c) => {
    const { res, params, ip } = c;
    const tool = getToolOrError(params);
    store.remove(tool.id);
    auditCall(ctx, ip, 'tools.delete', `${tool.id}:${tool.name}`, 'ok');
    sendJson(res, 200, { ok: true });
  }));

  // POST /api/tools/:id/toggle → body { enabled:boolean } → { tool }
  app.post('/api/tools/:id/toggle', wrap(ctx, 'POST', '/api/tools/:id/toggle', async (c) => {
    const { res, params, body, ip } = c;
    const tool = getToolOrError(params);
    if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
      throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    }
    tool.enabled = body.enabled;
    tool.updatedAt = new Date().toISOString();
    store.save(tool);
    auditCall(ctx, ip, 'tools.toggle', `${tool.id}:${tool.name}`, `enabled:${tool.enabled}`);
    sendJson(res, 200, { tool: publicTool(tool) });
  }));
}

export const __test = {
  RE_TOOL_NAME,
  RE_CMD_PLACEHOLDER,
  checkTemplateSafe,
  isNegativeNumber,
  buildArgv,
  isDangerousProgram,
  RE_DANGEROUS_PROGRAM,
  SAFE_PROGRAMS,
  isSafeProgram,
  isBlockedUrl,
  wordHitsDataDir,
  RE_SCHEME,
  DANGEROUS_OPTIONS,
  DANGEROUS_OPTION_FRAGMENTS,
  isDangerousOption,
  HTTP_METHODS,
  INSTALL_NAME,
  MCP_SERVER_PATH,
  validateNewTool,
  validateParamsSchema,
  validateHttpConfig,
  validateCommand,
  createToolsStore,
  listMcpServers,
  RE_NODE_BIN,
  isNodeBinary,
};
