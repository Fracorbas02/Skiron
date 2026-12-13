// src/core/config.js — lecture des variables d'environnement (contrat §7 + addendum v2 §11)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readVibeConfig, defaultVibeConfigPath } from './vibeconfig.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Env assaini pour les processus enfants (vibe, pont MCP, commandes d'install) :
// les secrets ne doivent JAMAIS fuiter dans un process spawned (lisibles via
// /proc/<pid>/environ — CWE-526) : token web + clés API Mistral.
// S7e — de plus : les variables qui transforment un fils en interpréteur de code injecté
// (BASH_ENV, ENV, LD_PRELOAD, LD_LIBRARY_PATH, IFS, PS4, NODE_OPTIONS, PYTHONPATH, …) sont
// TOUJOURS retirées, et le PATH des fils est ÉPINGLÉ (CHILD_PATH_DEFAULT, sauf
// VIBECODEWEB_CHILD_PATH explicite) pour bloquer le PATH hijack (faux binaire prioritaire).
// S7i — de plus : PAGER, EDITOR, VISUAL, GREP_OPTIONS et LS_COLORS sont TOUJOURS retirés
// (paginateur/éditeur exécutés par les outils système, options grep injectées) ; TERM est gardé
// (inerte sans tty).
// Le CLI vibe s'authentifie via sa propre config (~/.vibe/config.toml) ;
// VIBECODEWEB_DATA_DIR / VIBECODEWEB_HOME_DIR sont conservés (le pont MCP en a besoin).

// M4 — denylist explicite : ces noms sont TOUJOURS retirés (ils gagnent sur l'allowlist)
const ENV_DENYLIST = new Set([
  'VIBECODEWEB_TOKEN',
  'MISTRAL_API_KEY', // VULN-03 — la clé du compte Mistral ne quitte jamais le serveur
  'VIBECODEWEB_MISTRAL_API_KEY',
  'TELEGRAM_BOT_TOKEN', // addendum v8 §18 — gateway Telegram : le token bot ne fuite jamais dans un process fils
  'DISCORD_BOT_TOKEN', // addendum v8 §20 — gateway Discord : idem
  'SLACK_BOT_TOKEN', // addendum v8 §21 — gateway Slack : idem
  'WHATSAPP_ACCESS_TOKEN', // addendum v8 §22 — gateway WhatsApp (Graph API) : idem
  'WHATSAPP_VERIFY_TOKEN', // secret du handshake webhook Meta
  'WHATSAPP_WEBHOOK_SECRET', // secret dans le path du webhook
  'VIBECODEWEB_WHATSAPP_APP_SECRET', // App Secret Meta (HMAC X-Hub-Signature-256, lu par gateway.js) — jamais dans l'env des fils
  // S7e — variables qui transforment un process fils en interpréteur de code injecté ou
  // hijackent sa résolution de binaires/librairies : TOUJOURS retirées (elles gagnent sur
  // toute allowlist, y compris NODE_*) — un fils qui en hériterait exécuterait du code de
  // l'attaquant (LD_PRELOAD=/tmp/evil.so, BASH_ENV=/tmp/evil.sh exécuté par sh/bash à chaque
  // démarrage, NODE_OPTIONS=--require /tmp/evil.js, IFS/PS4 qui reparamètrent le shell…)
  'ENV', 'BASH_ENV', // lus et exécutés par sh/bash à chaque démarrage
  'LD_PRELOAD', 'LD_LIBRARY_PATH', // hijack du dynamic linker (faux .so / faux lib)
  'IFS', 'PS4', // reparamètrent le parsing du shell fils
  'CDPATH', 'GLOBIGNORE',
  'PYTHONSTARTUP', 'PYTHONPATH', // code/imports python injectés
  'RUBYOPT', // options ruby (-r…)
  'PERL5OPT', 'PERL5LIB', // options/lib perl (-e…)
  'NODE_OPTIONS', // options node (--require/--import de code arbitraire)
  // S7i — variables qui reparamètrent le comportement des fils (paginateur/éditeur exécutés par
  // les outils système, options grep injectées, thème ls évalué…) : PAGER/EDITOR/VISUAL sont lus
  // par man/git/… et exécutés comme commandes, GREP_OPTIONS injecte des options à chaque grep fils,
  // LS_COLORS est évalué par ls. TERM est GARDÉ (inerte sans tty).
  'PAGER', 'EDITOR', 'VISUAL', 'GREP_OPTIONS', 'LS_COLORS',
]);

// M4 — filtre générique : TOUTE variable d'env dont le NOM matche ce motif est retirée
// de l'env fils (sauf allowlist explicite) — un nom inconnu aujourd'hui peut contenir un
// secret demain (CWE-526)
const RE_ENV_NAME_SENSITIVE = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE/i;

// S7d — SHELL et TOUTE variable SHELL* sont TOUJOURS retirés de l'env des fils (ils gagnent
// sur toute allowlist) : un shell fils qui hériterait de SHELL (ex. SHELL=/tmp/evil) verrait
// « $SHELL -c … » de l'audit S7 réinterpréter cette valeur comme un binaire à exécuter.
const RE_ENV_NAME_SHELL = /^SHELL/;

// S7e — PATH ÉPINGLÉ pour tous les process fils : /usr/local/bin:/usr/bin:/bin. Un PATH hérité
// du process (ou d'un .env) peut contenir un répertoire prioritaire avec un FAUX binaire
// (« ls », « sh », « awk »…) → PATH hijack prouvé par la relecture de e910608. Exception
// explicite et documentée : VIBECODEWEB_CHILD_PATH défini par l'opérateur (ex. quand le binaire
// vibe est installé hors de ces répertoires, ex. ~/.local/bin — sinon passer un chemin absolu
// via VIBECODEWEB_VIBE_BIN).
export const CHILD_PATH_DEFAULT = '/usr/local/bin:/usr/bin:/bin';

// M4 — allowlist explicite des noms "sûrs" conservés même s'ils matchent le filtre.
// CWE-526 — le filtre « nom sensible » gagne TOUJOURS sur l'allowlist VIBECODEWEB_* :
// une variable nommée VIBECODEWEB_*_KEY/TOKEN/SECRET/… ne doit jamais partir vers un fils
// (ex. VIBECODEWEB_WHATSAPP_APP_SECRET, cf. denylist ci-dessus).
function envNameAllowed(k) {
  if (k === 'PATH' || k === 'HOME' || k === 'LANG' || k === 'TERM' || k === 'VIBE_HOME') return true;
  if (/^LC_[A-Z0-9_]+$/i.test(k)) return true; // LC_ALL, LC_CTYPE, …
  // NB : NODE_OPTIONS est dans la denylist S7e (toujours retiré) ; NODE_PATH et autres NODE_*
  // non sensibles restent autorisés ici
  if (/^NODE_[A-Z0-9_]*$/i.test(k) && !ENV_DENYLIST.has(k)) return true; // NODE_PATH, …
  if (/^VIBECODEWEB_[A-Z0-9_]*$/i.test(k) && !RE_ENV_NAME_SENSITIVE.test(k)) return true; // VIBECODEWEB_* non sensibles (sauf denylist explicite ci-dessus)
  return false;
}

export function sanitizedChildEnv() {
  const e = { ...process.env };
  for (const k of ENV_DENYLIST) delete e[k];
  // filtre générique sur les noms restants
  for (const k of Object.keys(e)) {
    if (ENV_DENYLIST.has(k)) { delete e[k]; continue; } // défense en profondeur
    if (RE_ENV_NAME_SHELL.test(k)) { delete e[k]; continue; } // S7d — jamais de SHELL/SHELL* chez les fils
    if (!RE_ENV_NAME_SENSITIVE.test(k)) continue;
    if (envNameAllowed(k)) continue;
    delete e[k];
  }
  // S7e — PATH épinglé pour les fils (après les filtres : la valeur héritée est toujours
  // remplacée) — un PATH contenant un faux binaire prioritaire est un vecteur prouvé
  // (PATH hijack). VIBECODEWEB_CHILD_PATH est l'échappatoire explicite de l'opérateur.
  e.PATH = process.env.VIBECODEWEB_CHILD_PATH || CHILD_PATH_DEFAULT;
  return e;
}

// Résout un binaire donné par son nom nu (« vibe », « vibe-acp ») en chemin ABSOLU, au démarrage,
// avec le PATH du process serveur (celui de l'opérateur). Nécessaire depuis l'épinglage du PATH des
// fils (S7e, CHILD_PATH_DEFAULT) : spawn() cherche un nom nu dans le PATH de l'env du FILS, qui ne
// contient plus ~/.local/bin (installation standard de vibe via « uv tool ») → « spawn vibe ENOENT ».
// Un chemin contenant « / » est rendu tel quel (absolutisé) ; introuvable → nom nu inchangé (le spawn
// échouera avec ENOENT, signalé au boot). Le PATH des fils, lui, reste épinglé.
export function resolveExecutable(bin, searchPath) {
  const b = String(bin || '');
  if (!b) return b;
  if (b.includes('/')) return path.resolve(b);
  for (const dir of String(searchPath || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue; // jamais d'entrée relative (« . ») dans la recherche
    const cand = path.join(dir, b);
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* absent / non exécutable : dossier suivant */ }
  }
  return b;
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// B14 — entier STRICT : « 8787abc », « 80.5 » ou « 0x50 » sont refusés (pas de parseInt partiel)
function parseIntEnv(name, raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === '') return fallback;
  const s = String(raw).trim();
  if (!/^[+-]?\d+$/.test(s)) {
    throw new Error(`${name} invalide (entier strict attendu, reçu "${raw}")`);
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} invalide (entier entre ${min} et ${max} attendu, reçu "${raw}")`);
  }
  return n;
}

function parseBoolEnv(raw, fallback = false) {
  if (raw === undefined || raw === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(raw).toLowerCase());
}

// Charge <racine>/.env si présent (zéro dépendance) : lignes K=V, commentaires '#',
// guillemets simples/doubles retirés. Les variables DÉJÀ définies dans l'environnement
// du process gardent la priorité et ne sont jamais écrasées (ex. export dans le shell,
// systemd, /etc/vibecodeweb/env). Valeurs jamais loggées.
function loadDotEnv(env) {
  const dotEnvPath = path.join(PROJECT_ROOT, '.env');
  let raw;
  try {
    raw = fs.readFileSync(dotEnvPath, 'utf8');
  } catch {
    return; // pas de .env : on compte sur l'environnement du process
  }
  // B17 — un .env lisible par group/other fait fuiter ses secrets à tout compte local du
  // système : warning (le contenu du fichier n'est jamais loggé)
  try {
    const st = fs.statSync(dotEnvPath);
    if ((st.mode & 0o077) !== 0) {
      console.warn(
        `[config] ATTENTION — ${dotEnvPath} est lisible par group/other ` +
          `(mode ${(st.mode & 0o777).toString(8)}) : « chmod 600 .env » recommandé (le fichier contient des secrets).`
      );
    }
  } catch { /* stat impossible : on continue */ }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if (v.length >= 2 &&
        ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    if (k && env[k] === undefined) env[k] = v;
  }
}

export function loadConfig(env = process.env) {
  loadDotEnv(env); // .env local en appoint — l'env du process reste prioritaire
  // §5.1 — refus de démarrer sans token >= 16 caractères
  const token = env.VIBECODEWEB_TOKEN ?? '';
  if (typeof token !== 'string' || token.length < 16) {
    const err = new Error(
      'VIBECODEWEB_TOKEN requis et >= 16 caractères — démarrage refusé. ' +
      'Exportez-le (voir .env.example) ; ne le committez jamais.'
    );
    err.code = 'MISSING_TOKEN';
    throw err;
  }
  // I4 — entropie du token : >= 16 car. exigé ci-dessus, mais < 8 caractères DISTINCTS
  // = token prévisible (ex. « aaaaaaaaaaaaaaaa ») → warning fort au boot (jamais loggé)
  const tokenDistinct = new Set(token).size;
  if (tokenDistinct < 8) {
    console.error(
      `[config] WARNING FORT — VIBECODEWEB_TOKEN : entropie très faible ` +
        `(${tokenDistinct} caractère(s) distinct(s) sur ${token.length}, seuil 8). ` +
        'Token prévisible : régénérez-le (ex. « openssl rand -base64 32 ») et redémarrez.'
    );
  }

  const host = env.VIBECODEWEB_HOST || '127.0.0.1';
  // B14 — PORT = entier strict 1–65535 (Number.isInteger via parseIntEnv), sinon erreur
  const port = parseIntEnv('VIBECODEWEB_PORT', env.VIBECODEWEB_PORT, 8787, { min: 1, max: 65535 });

  // Home dédiée (addendum §11.2, style ~/.hermes) : créée au boot, realpath, ajoutée en tête des racines autorisées
  const homeDirRaw = path.resolve(env.VIBECODEWEB_HOME_DIR || path.join(os.homedir(), '.vibecodeweb'));
  fs.mkdirSync(homeDirRaw, { recursive: true, mode: 0o700 }); // B16 — home dédiée en 0700
  try { fs.chmodSync(homeDirRaw, 0o700); } catch { /* resserrage impossible : on continue */ }
  const homeDir = fs.realpathSync(homeDirRaw);

  // Racines autorisées pour les workdir : séparées par ':', résolues en realpath. Défaut $HOME + homeDir en tête.
  const allowedRaw = (env.VIBECODEWEB_ALLOWED_DIRS || os.homedir() || '/')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedDirs = [...new Set([homeDir, ...allowedRaw.map((p) => realpathSafe(path.resolve(p)))])];
  if (allowedDirs.length === 0) throw new Error('VIBECODEWEB_ALLOWED_DIRS ne doit pas être vide');

  // B15 — process en root (euid 0) avec « / » dans les racines autorisées (défaut quand HOME=/)
  // = tout le système de fichiers est un workdir autorisé pour les agents : warning critique
  if (
    typeof process.geteuid === 'function' &&
    process.geteuid() === 0 &&
    allowedDirs.some((d) => d === '/')
  ) {
    console.error(
      '[config] CRITIQUE — démarrage en ROOT (euid 0) avec « / » dans VIBECODEWEB_ALLOWED_DIRS : ' +
        'tout répertoire du système est autorisé comme workdir. Lancez le service sous un utilisateur ' +
        'dédié et restreignez VIBECODEWEB_ALLOWED_DIRS.'
    );
  }

  // dataDir : créé si absent (0700), puis résolu en realpath
  const dataDirRaw = path.resolve(env.VIBECODEWEB_DATA_DIR || './data');
  fs.mkdirSync(dataDirRaw, { recursive: true, mode: 0o700 }); // B16 — dataDir (logs/audit) en 0700
  try { fs.chmodSync(dataDirRaw, 0o700); } catch { /* resserrage impossible : on continue */ }
  const dataDir = fs.realpathSync(dataDirRaw);

  // binaires vibe résolus en chemin absolu avec le PATH du serveur (le PATH des fils est épinglé)
  const vibeBin = resolveExecutable(env.VIBECODEWEB_VIBE_BIN || 'vibe', env.PATH);
  const acpBin = resolveExecutable(env.VIBECODEWEB_VIBE_ACP_BIN || 'vibe-acp', env.PATH);
  if (!vibeBin.includes('/')) {
    console.warn(
      `[config] binaire « ${vibeBin} » introuvable dans le PATH du serveur : les runs échoueront ` +
        '(spawn ENOENT). Installez vibe ou indiquez son chemin absolu dans VIBECODEWEB_VIBE_BIN.'
    );
  }

  // Modèle par défaut (addendum §11.1) : env > active_model de la config vibe > repli
  const vibeConfigPath = defaultVibeConfigPath(env);
  const vibeCfg = readVibeConfig(vibeConfigPath);
  const defaultModel = env.VIBECODEWEB_DEFAULT_MODEL || vibeCfg.activeModel || 'mistral-large-latest';

  // Addendum v3 §12.4 — agents managés Mistral (Studio Agents API)
  // Clé : MISTRAL_API_KEY ou VIBECODEWEB_MISTRAL_API_KEY (la 1re définie gagne). Jamais loggée.
  // Le serveur démarre SANS clé : les routes /api/mistral/* renvoient alors configured:false / 503.
  const mistralApiKey = env.MISTRAL_API_KEY || env.VIBECODEWEB_MISTRAL_API_KEY || '';
  const mistralBaseRaw = env.VIBECODEWEB_MISTRAL_API_BASE || 'https://api.mistral.ai';
  let mistralBase = String(mistralBaseRaw).trim().replace(/\/+$/, '');
  try {
    const u = new URL(mistralBase);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('protocole');
    mistralBase = u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
  } catch {
    throw new Error(`VIBECODEWEB_MISTRAL_API_BASE invalide (URL http(s) attendue, reçu "${mistralBaseRaw}")`);
  }

  // Pont vibe : 'auto' (défaut : ACP si vibe-acp dispo, sinon headless) | 'acp' | 'headless'
  const vibeModeRaw = String(env.VIBECODEWEB_VIBE_MODE || 'auto').toLowerCase();
  if (!['auto', 'acp', 'headless'].includes(vibeModeRaw)) {
    throw new Error('VIBECODEWEB_VIBE_MODE invalide (attendu auto|acp|headless)');
  }

  return {
    mistral: { apiKey: mistralApiKey, base: mistralBase },
    token,
    host,
    port,
    allowedDirs,
    homeDir,
    dataDir,
    runsDir: path.join(dataDir, 'runs'),
    vibeBin,
    acpBin,
    vibeMode: vibeModeRaw,
    vibeConfigPath,
    models: vibeCfg.models,
    defaultModel,
    defaultAgent: env.VIBECODEWEB_DEFAULT_AGENT || '',
    defaultApproval: env.VIBECODEWEB_DEFAULT_APPROVAL || 'smart-approve',
    maxTurns: parseIntEnv('VIBECODEWEB_MAX_TURNS', env.VIBECODEWEB_MAX_TURNS, 25),
    // S7d — plafond dur du timeout d'un run : max 86400 s (24 h), quoi qu'écrive l'env
    runTimeoutSec: parseIntEnv('VIBECODEWEB_RUN_TIMEOUT_SEC', env.VIBECODEWEB_RUN_TIMEOUT_SEC, 900, { max: 86400 }),
    trustProxy: parseBoolEnv(env.VIBECODEWEB_TRUST_PROXY, false),
    sessionTtlSec: parseIntEnv('VIBECODEWEB_SESSION_TTL_SEC', env.VIBECODEWEB_SESSION_TTL_SEC, 43200),
    publicDir: path.join(PROJECT_ROOT, 'public'),
    featuresDir: path.join(PROJECT_ROOT, 'src', 'features'),
    projectRoot: PROJECT_ROOT,
  };
}
