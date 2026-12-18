#!/usr/bin/env node
/**
 * src/mcp-tools-server.js — pont MCP stdio de Skiron (addendum v4 §13.4).
 *
 * Serveur MCP autonome lancé PAR VIBE (enregistré via `vibe mcp add vibecodeweb-tools
 * --transport stdio --command <node> <abs>/src/mcp-tools-server.js`, voir
 * POST /api/tools/install dans src/features/tools.js).
 *
 * - Transport : stdio, NDJSON JSON-RPC — UN message JSON par ligne sur stdin,
 *   une réponse JSON par ligne sur stdout. stdout = canal MCP UNIQUEMENT
 *   (aucun log dessus) ; les diagnostics vont sur stderr.
 * - Lecture des outils : ${VIBECODEWEB_DATA_DIR}/tools.json
 *   (défaut <racine du projet>/data/tools.json) — relu à chaque requête pour
 *   prendre en compte les modifications faites via l'API web sans redémarrer.
 * - Méthodes : initialize, ping, notifications/* (ignorées, sans réponse),
 *   tools/list (outils custom enabled exposés sous « vcwx_<name> » — F4 : le préfixe « vcw_ »
 *   est réservé aux outils natifs, donc un glob '*vcw_*' ne matche plus les outils custom,
 *   y compris type=command ; inputSchema = params ; les outils natifs restent en « vcw_<name> »),
 *   tools/call {name, arguments} → exécution avec substitution {{param}} (un appel à l'ancien
 *   nom « vcw_<name> » d'un outil custom existant est résolu vers « vcwx_<name> » — alias
 *   déprécié, loggé sur stderr — migration douce F4) :
 *     - type http    → requête node http/https (url http(s) obligatoire, timeout 30 s,
 *                      body templatisé — JAMAIS les en-têtes : toute valeur de header
 *                      contenant « {{ » fait rejeter l'appel) ;
 *     - type command → exécution via substShell (règles S7d+S7e, source unique
 *                        src/core/shellsafe.js) :
 *                      - template SANS placeholder {{param}} → commande STATIQUE de l'auteur,
 *                        spawn('sh', ['-c', cmd]) comme aujourd'hui (aucune valeur substituée) ;
 *                      - template AVEC placeholder → REFUSÉ (isError, RIEN exécuté) s'il ne
 *                        contient, une fois les placeholders retirés, QUE des mots simples
 *                        (lettres, chiffres, _ @ % + = : , . / - et espaces) — pas de backslash,
 *                        $, quote, backtick, ; | & < > ( ) { } ~ * ? # ! tab newline — ET si son
 *                        PREMIER mot (le programme) n'est PAS un mot littéral sûr : aucun
 *                        placeholder dans ce premier mot, pas de programme dangereux
 *                        (RE_DANGEROUS_PROGRAM : interpréteurs awk sed python3.14 tclsh8.6…,
 *                        shells sh bash…, wrappers env xargs find timeout sudo sqlite3… — testés
 *                        sur la basename, casse-insensitive), pas de chemin (« ./evil », « /x ») ;
 *                        sinon il est exécuté EN ARGV, SANS SHELL :
 *                        buildArgv découpe le template sur les espaces, chaque mot (placeholder
 *                        remplacé par la valeur brute) devient UN élément d'argv, puis
 *                        spawn(cmd, args, { shell:false }) — la valeur n'est JAMAIS réinterprétée
 *                        (plus de RCE possible : « e\val {{q}} », « $0/$SHELL -c {{q}} »,
 *                        « trap {{q}} DEBUG; … », « source {{q}} », « > {{q}} », « | »/« ; »/« & »…,
 *                        « {{q}} {{r}} » avec q=awk, « awk {{q}} », « python3.14 -c {{q}} »,
 *                        « sqlite3 {{db}} {{q}} », « timeout {{t}} {{c}} », « tclsh8.6 {{q}} »,
 *                        « ./evil {{q}} » sont tous refusés) — même si le template vient d'un
 *                        tools.json édité à la main. cwd = homeDir (VIBECODEWEB_HOME_DIR ou
 *                        ~/.vibecodeweb), timeout 30 s, env fils assaini (sanitizedChildEnv :
 *                        BASH_ENV/LD_PRELOAD/IFS/… retirés, PATH épinglé). Refuse aussi un MOT
 *                        RÉSOLU commençant par « - » (règle testée sur le mot APRÈS substitution,
 *                        pas sur la valeur brute : « ls -{{q}} » avec q=l → option -l) — SAUF
 *                        nombre négatif (isNegativeNumber : -5, -3.14) ou si l'outil déclare
 *                        allowDashArgs:true ;
 *     - audit S7f (relecture de 6b00042 : 8 RCE résiduelles — git -c core.fsmonitor={{q}} /
 *       core.sshCommand / ext::, tar --to-command, script -c, flock/setsid, rsync -e,
 *       ncat --sh-exec, curl file://, cp vers tools.json) : la denylist de programmes est
 *       remplacée par une ALLOWLIST — en mode argv, le 1er mot (programme) doit être un mot
 *       LITTÉRAL dont la basename est dans SAFE_PROGRAMS (ls cat echo printf grep … tty) ;
 *       aucun placeholder dans un mot clé=valeur (git -c core.pager={{q}}, ssh -o …) ; tout
 *       mot RÉSOLU ressemblant à une URL passe le netguard (isBlockedUrl → isBlockedIp de
 *       core/netguard.js : file: et schémas non http(s) bloqués, IP/host privés ou internes
 *       bloqués pour http(s)) ; tout mot résolu pointant dans le DATA_DIR (wordHitsDataDir)
 *       est refusé (anti écrasement de tools.json) — refus à l'enregistrement (400) ET à
 *       l'exécution (isError, rien exécuté). Les templates SANS placeholder restent en
 *       shell:true (sh -c, écrits par l'admin authentifié uniquement, documenté dans tools/list).
 *     - audit S7g (relecture de 2105274 : « sort » dans l'allowlist = RCE via
 *       « sort --compress-program {{c}} {{f}} » forme espace et « sort -o {{o}} {{i}} » écriture
 *       arbitraire ; check dataDir seulement si le chemin existe ; netguard argv laisse passer
 *       « http://localhost./x » et « file:/etc/passwd ») : « sort » retiré de SAFE_PROGRAMS (audit
 *       des autres : tous read-only) ; denylist d'options dangereuses (isDangerousOption) sur tout
 *       mot du template commençant par « - » (-o/--output, --compress-program, --to-command,
 *       --exec, -e, -c, -t, … ou tout fragment output/compress/exec/eval/pager/editor/ssh/…) ;
 *       wordHitsDataDir en LEXICAL sans exigence d'existence (tout mot résolu dans le dataDir,
 *       même inexistant, est refusé) ; isBlockedUrl bloque tout schéma non http(s) même sans
 *       « // » (file:/etc/passwd, data:) et retire les points finaux du hostname
 *       (http://localhost./x). Toutes ces règles vivent dans src/core/shellsafe.js (source unique)
 *       et s'appliquent telles quelles ici via checkTemplateSafe/buildArgv.
 *   - Réponse tools/call : { result: { content: [{ type:'text', text }], isError? } },
 *     texte tronqué à 20000 car. ; isError:true en cas d'erreur (outil inconnu,
 *     URL invalide, réseau, timeout, exit != 0, HTTP >= 400).
 *
 * Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §13.4.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sanitizedChildEnv } from './core/config.js';
import { searchSessions, snippetAround, snippetForQuery, entryIndexText, foldText, entryText } from './core/search.js'; // P2.8 — recherche FTS5 (module pur, aucun import node:sqlite → aucun cycle avec le garde-fou boot) ; P2.res — entryIndexText/foldText pour le repli anti-fuite ; F15/B12 — entryText (gère text ET content) pour la réponse du sous-agent délégué
import { isBlockedIp, safeLookup } from './core/netguard.js'; // SSRF VULN-01 (définitions déplacées dans core/netguard.js)
import { fetchWebText, WebFetchError } from './core/webfetch.js'; // B4 CONTRACT-FEATURES — vcw_web_fetch : récupération web défensive en lecture seule (CWE-918)
import { withLockSync } from './core/lock.js'; // M9 — verrou cross-process partagé avec l'API web
import { readDoc, writeDoc, addEntry, patchEntry, removeEntry, maxCharsForKind, validateEntryContent, RE_KIND, MEMORY_KINDS } from './core/memory.js'; // v9 §48.1 + P4.1/P4.2/P4.3 — mémoire/persona des profils (entrées « § », plafonds, verrou, anti-injection) ; P4.5 : validateEntryContent à l'enfilage
import { addNote, getNote, updateNote, removeNote, searchNotes, NOTES_SEARCH_MAX } from './core/notes.js'; // notes de l'agent (state.db v6) : mémoire d'archive illimitée, outils vcw_notes_*
// P5.3/P5.4 — cron depuis le chat (parseur FR/EN, store partagé data/cron.json) + envoi de
// messages vers une room gateway (outbox data/gateway-outbox.json livrée par le serveur)
import { parseSchedule, parseScheduleText, parseCronExpr, nextRunFor, validateDelivery, validateTimezone } from './core/cron.js';
// P5.5 — PAS d'import de core/runopts.js ici : runopts.js importe NATIVE_TOOLS de CE fichier
// (cycle). Sanitizer de budget local, mêmes bornes que runopts.js (V9_BUDGET_MAX_PRICE_MAX=1000,
// V9_BUDGET_MAX_TOKENS_MAX=1e9) :
function sanitizeJobBudget(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  if (typeof v.maxPrice === 'number' && Number.isFinite(v.maxPrice) && v.maxPrice >= 0 && v.maxPrice <= 1000) out.maxPrice = v.maxPrice;
  if (typeof v.maxTokens === 'number' && Number.isFinite(v.maxTokens) && v.maxTokens >= 0 && v.maxTokens <= 1_000_000_000) out.maxTokens = v.maxTokens;
  return Object.keys(out).length > 0 ? out : null;
}
import { PAIRING_PLATFORMS, normalizePairingState, gateApplies, isApproved } from './core/pairing.js'; // P5.4 — gate « room approuvée » côté pont (miroir de gateway.js)
// v9 — self-improvement : vcw_skill_write ; P4.5 : validateSkillName/MAX_SKILL_CONTENT à l'enfilage
import { writeSkillFile, validateSkillName, MAX_SKILL_CONTENT } from './core/skillsmd.js';
// F4 (verify-p4) — AGENTS.md du contexte régénéré par le pont = MÊME construction que l'UI
// (contextAgentsMd de src/features/profiles.js, P4.4 : pointeur SANS contenu mémoire — le
// snapshot gelé injecté via le prompt au 1er run reste la seule injection). Import lecture seule :
// profiles.js n'importe jamais le pont (aucun cycle ; tools.js importe NATIVE_TOOLS ici, pas l'inverse).
import { contextAgentsMd } from './features/profiles.js';
// P2.9 — le pont travaille directement sur data/state.db (WAL + busy_timeout + tx() avec
// retry) : la concurrence multi-process avec le serveur est gérée par SQLite (corrige B1 :
// le fork écrit DANS la base, il n'est plus écrasé par un sessions.json écrit en parallèle).
// PAS d'import statique de core/db.js ici (voir le commentaire au niveau de initSessionsStore).
// Audit S7d/S7e/S7f/S7g — source UNIQUE de la règle shell-safe (checkTemplateSafe + buildArgv + argToString +
// isNegativeNumber + isDangerousProgram + RE_DANGEROUS_PROGRAM + RE_PLACEHOLDER + SAFE_PROGRAMS +
// isSafeProgram + isBlockedUrl + wordHitsDataDir + RE_SCHEME + DANGEROUS_OPTIONS +
// DANGEROUS_OPTION_FRAGMENTS + isDangerousOption), partagée avec src/features/tools.js (même règle
// à l'enregistrement et à l'exécution, même motif de placeholder)
import {
  RE_PLACEHOLDER,
  RE_DANGEROUS_PROGRAM,
  checkTemplateSafe,
  buildArgv,
  argToString,
  isNegativeNumber,
  isDangerousProgram,
  SAFE_PROGRAMS,
  isSafeProgram,
  isBlockedUrl,
  wordHitsDataDir,
  RE_SCHEME,
  DANGEROUS_OPTIONS,
  DANGEROUS_OPTION_FRAGMENTS,
  isDangerousOption,
} from './core/shellsafe.js';

// P2.2b — umask restrictif posé AU PREMIER OCTET du process : ce pont ouvre data/state.db et ses
// fichiers -wal/-shm (P2.9) ainsi que tools.json / kanban.json / les mémoires profils — tout
// fichier créé par ce process naît au plus en 0600/0700, même si l'umask système est permissif.
// La fenêtre de perms entre la création du fichier et le chmod 0600 est ainsi éliminée.
process.umask(0o077);

/* ================= Config ================= */

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.VIBECODEWEB_DATA_DIR
  ? path.resolve(process.env.VIBECODEWEB_DATA_DIR)
  : path.join(PROJECT_ROOT, 'data');
const TOOLS_FILE = path.join(DATA_DIR, 'tools.json');
// homeDir = cwd des outils command (même home applicative que le serveur web)
const HOME_DIR_RAW = path.resolve(
  process.env.VIBECODEWEB_HOME_DIR || path.join(os.homedir(), '.vibecodeweb')
);
try {
  fs.mkdirSync(HOME_DIR_RAW, { recursive: true });
} catch { /* ignore */ }
const HOME_DIR = fs.realpathSync(HOME_DIR_RAW);
// v9 §48.1 — contexte minimal pour les helpers purs de core/memory.js (qui ne lisent que
// ctx.config.homeDir) : permet de réutiliser readDoc/writeDoc (validation + atomique 0600)
const MEM_CTX = { config: { homeDir: HOME_DIR } };

/* ================= F6 (audit S6) — contexte du run courant =================
 * Le serveur pose ces variables d'env au spawn de vibe / vibe-acp (runContextEnv de
 * src/core/vibe-acp.js, utilisé par src/core/vibe.js et src/core/vibe-acp.js) ; elles sont
 * HÉRITÉES par ce pont MCP fils :
 *   - VCW_RUN_PROFILE : profil actif de la session du run (session.profile || session.agent) ;
 *   - VCW_RUN_SOURCE  : 'web' | 'gateway:<platform>[:<chatId>]' | 'cron:<jobId>' | autre source ;
 *   - VCW_RUN_CHAT    : roomId si la source est gateway ;
 *   - VCW_RUN_SESSION : id de la session du run (F15/B12 : parent_session_id de la session enfant
 *                       créée par vcw_delegate) ;
 *   - VCW_RUN_WORKDIR : workdir de la session du run (F15/B12 : cwd du sous-run délégué —
 *                       lecture seule par défaut, ou worktree git via `vibe --worktree` si le
 *                       workdir est un dépôt git).
 * Règles appliquées ici quand un contexte de run est présent (VCW_RUN_SOURCE défini) :
 *   - vcw_memory_write / vcw_soul_read / vcw_memory_read / vcw_profile_memory : le paramètre
 *     profile (name) est IGNORÉ et forcé à VCW_RUN_PROFILE ; une ÉCRITURE vers un autre profil →
 *     erreur explicite ; si le run n'a pas de profil actif (VCW_RUN_PROFILE vide) → écriture
 *     refusée (lecture seule) ;
 *     S6c : sans profil actif, une source NON « web » (gateway/cron/système/équipe…) ne peut plus
 *     LIRE la mémoire/SOUL d'AUCUN profil non plus — vcw_memory_read / vcw_soul_read /
 *     vcw_profile_memory → isError explicite (fail-closed, même règle que vcw_memory_search) ;
 *     ex. le mini-run autotitle (VCW_RUN_SOURCE='system:autotitle', pas de VCW_RUN_PROFILE) dont
 *     le prompt vient du contenu de la conversation : un expéditeur de room ne doit pas pouvoir
 *     lire les mémoires de tous les profils. Seule la source « web » (admin) garde l'accès
 *     complet en lecture sans profil actif ;
 *   - vcw_memory_search : la boucle sur les profils est restreinte à [VCW_RUN_PROFILE] ; sans
 *     profil actif, seule la source « web » (admin) garde l'accès complet — toute autre source
 *     (gateway/cron/système/équipe…) → aucun profil (fail-closed) ;
 *   - vcw_sessions_search / vcw_sessions_read / vcw_sessions_fork : 'gateway:<pf>:<chat>' → seules
 *     les sessions de la même room (même gateway + même chatId, via data/gateway.json) sont
 *     visibles/forkables ; 'cron:<jobId>' → sessions du même job ; 'web' → accès complet
 *     (comportement actuel) ; toute autre source (team…) → sessions de la même source uniquement.
 *     Fail-closed si la room est introuvable.
 *   - vcw_skill_write : en contexte de run non-web, soumis à la file de validation P4.5
 *     (memory_pending kind=skill) quand skills.writeApproval est actif pour la source (défaut true
 *     hors web) — l'empoisonnement persistant de skills (préchargées dans toutes les futures
 *     sessions) est réservé à la source web (admin) ou à une approbation explicite ;
 *   - vcw_delegate : en contexte de run, un agent différent de VCW_RUN_PROFILE est refusé
 *     explicitement (pas de sous-agent cross-profils depuis un chat/cron) ; F15/B12 : le
 *     sous-run travaille dans VCW_RUN_WORKDIR (workdir du parent), est enregistré comme
 *     session enfant (source « delegate », parentSessionId = VCW_RUN_SESSION) dans state.db,
 *     s'exécute HORS de la file sérialisée des messages (les autres outils répondent pendant),
 *     et sa réponse est extraite via entryText (text ET content).
 * Sans contexte de run (VCW_RUN_SOURCE absent : pont lancé hors run, ex. tests en standalone)
 * → comportement historique inchangé (workdir temporaire pour vcw_delegate). */
const RE_RUN_ID = /^[A-Za-z0-9_-]{1,64}$/; // même regex que RE_ID (redéfinie ici : évaluée au chargement)
const RE_RUN_PLATFORM = /^[a-z][a-z0-9-]{0,19}$/; // même forme que RE_SOURCE de core/runopts.js

function cleanRunEnvVal(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max);
}

const RUN_SOURCE_RAW = cleanRunEnvVal(process.env.VCW_RUN_SOURCE, 160);
const RUN_PROFILE_RAW = cleanRunEnvVal(process.env.VCW_RUN_PROFILE, 64);
const RUN_CHAT_RAW = cleanRunEnvVal(process.env.VCW_RUN_CHAT, 128);
const RUN_SESSION_RAW = cleanRunEnvVal(process.env.VCW_RUN_SESSION, 64);
const RUN_WORKDIR_RAW = cleanRunEnvVal(process.env.VCW_RUN_WORKDIR, 4096);
// marqueur de contexte de run : posé par le serveur à CHAQUE spawn de vibe/vibe-acp
const HAS_RUN_CTX = RUN_SOURCE_RAW !== '';
// profil actif du run (validé ; valeur invalide → '' → écritures refusées, fail-closed)
const RUN_PROFILE = RE_RUN_ID.test(RUN_PROFILE_RAW) ? RUN_PROFILE_RAW : '';
// F15/B12 — id de la session parente du run (posée par runContextEnv, vibe-acp.js/vibe.js) :
// sert de parent_session_id à la session enfant créée par vcw_delegate
const RUN_SESSION = RE_RUN_ID.test(RUN_SESSION_RAW) ? RUN_SESSION_RAW : '';
// F15/B12 — workdir de la session parente : cwd du sous-run vcw_delegate. Validation stricte :
// chemin absolu, caractères de contrôle retirés (fait par cleanRunEnvVal), existant et
// répertoire — sinon '' (repli sur le workdir temporaire historique). Le pont ne l'écrit
// JAMAIS (lecture seule) : seuls les artefacts du sous-run vont dans le tmp (--output-dir).
function resolveRunWorkdir(v) {
  if (!v || !path.isAbsolute(v)) return '';
  try {
    const st = fs.statSync(v);
    if (!st.isDirectory()) return '';
  } catch { return ''; }
  return path.resolve(v);
}
const RUN_WORKDIR = resolveRunWorkdir(RUN_WORKDIR_RAW);

function runSource() {
  if (!HAS_RUN_CTX) return { active: false, kind: 'none' };
  const s = RUN_SOURCE_RAW;
  if (s === 'web') return { active: true, kind: 'web' };
  if (s.startsWith('gateway:')) {
    const rest = s.slice('gateway:'.length);
    const ci = rest.indexOf(':');
    const platform = ci >= 0 ? rest.slice(0, ci) : rest;
    let chatId = ci >= 0 ? rest.slice(ci + 1) : '';
    if (RUN_CHAT_RAW) chatId = RUN_CHAT_RAW; // VCW_RUN_CHAT prioritaire sur la source
    return { active: true, kind: 'gateway', platform, chatId };
  }
  if (s.startsWith('cron:')) return { active: true, kind: 'cron', jobId: s.slice('cron:'.length) };
  return { active: true, kind: 'other', source: s };
}

/* ================= P4.5 — file de validation des écritures mémoire/skill (memory_pending) =================
 * Réglage par source dans settings.v9 (lu depuis data/settings.json À CHAQUE appel — éditable
 * à chaud, jamais mis en cache) :
 *   v9.memory.writeApproval : booléen (toutes sources) OU { <clé>: bool } où <clé> = kind de
 *                             source (web|gateway|cron|other) ou source brute (« gateway:telegram:123 ») ;
 *                             DÉFAUT : true pour gateway/cron (et toute source non-web),
 *                             false pour web (et pont standalone sans contexte de run) ;
 *   v9.skills.writeApproval : idem, pour vcw_skill_write.
 * La source du run est résolue D'ABORD depuis state.db (table sessions, ligne d'id
 * VCW_RUN_SESSION : colonne gateway → 'gateway', cron_job_id → 'cron', sinon colonne source,
 * ex. 'web'), sinon env de repli (VCW_RUN_SOURCE via runSource()).
 * Quand la source est soumise à validation : PAS d'écriture disque — insertion dans
 * memory_pending (UNE transaction) + réponse explicite « en attente d'approbation » à l'agent.
 * L'approbation (routes web features/memory.js ou commandes gateway « /memory approve ») rejoue
 * l'écriture via les mêmes helpers (core/memory.js / core/skillsmd.js). */
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function readSettingsV9() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.v9 && typeof raw.v9 === 'object' && !Array.isArray(raw.v9)) {
      return raw.v9;
    }
  } catch { /* absent/illisible → {} */ }
  return {};
}

// P4.5 — la section ('memory'|'skills') est-elle soumise à approbation pour cette source ?
// map = booléen (toutes sources) ou { clé: bool } (clé = kind de source ou source brute).
// Défaut : web/standalone → false (écriture directe) ; gateway/cron/autre → true (validation).
function writeApprovalFor(section, sourceKind, rawSource) {
  const sec = readSettingsV9()[section];
  const map = sec && typeof sec === 'object' && !Array.isArray(sec) ? sec.writeApproval : undefined;
  if (typeof map === 'boolean') return map;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const key of [String(sourceKind || ''), String(rawSource || '')]) {
      if (key && typeof map[key] === 'boolean') return map[key];
    }
  }
  const k = String(sourceKind || 'none');
  return !(k === 'web' || k === 'none'); // défaut : non-web → validation requise
}

// P4.5 — kind de source du run : ligne sessions de state.db (VCW_RUN_SESSION) d'abord,
// env de repli (runSource()) sinon. Retourne 'web'|'gateway'|'cron'|'other'|'none'.
async function runSourceKind() {
  await initSessionsStore();
  if (SESSIONS_MODE === 'db' && STATE_DB && RUN_SESSION) {
    try {
      const row = STATE_DB.prepare('SELECT source, gateway, cron_job_id AS cronJobId FROM sessions WHERE id = ?').get(RUN_SESSION);
      if (row) {
        if (row.gateway) return 'gateway';
        if (row.cronJobId) return 'cron';
        if (typeof row.source === 'string' && row.source) {
          const s = row.source;
          if (s === 'web' || s === 'gateway' || s === 'cron') return s;
          return 'other';
        }
      }
    } catch { /* repli env ci-dessous */ }
  }
  return runSource().kind;
}

// P4.5 — enfile l'écriture dans memory_pending (UNE tx) et retourne le texte « en attente
// d'approbation » (avec l'id). Si state.db est indisponible → isError fail-closed (rien d'écrit).
async function queuePendingWrite({ profile, kind, action, payload, sourceKind }) {
  await initSessionsStore();
  if (SESSIONS_MODE !== 'db' || !STATE_DB) {
    return {
      isError: true,
      text: `écriture soumise à validation (P4.5, source « ${sourceKind} ») mais data/state.db est indisponible — AUCUNE écriture effectuée (fail-closed) ; démarrez le serveur Skiron (la base) ou désactivez settings.v9.${kind === 'skill' ? 'skills' : 'memory'}.writeApproval pour cette source`,
    };
  }
  const id = 'mp-' + randomUUID();
  const source = (RUN_SOURCE_RAW || String(sourceKind || '')).slice(0, 160);
  STATE_DB.tx((tx) => {
    tx.prepare(
      'INSERT INTO memory_pending (id, profile, kind, action, payload, source, created_at, created_by) VALUES (?,?,?,?,?,?,?,?)'
    ).run(
      id,
      profile ? String(profile) : null,
      String(kind || ''),
      String(action || ''),
      JSON.stringify(payload || {}),
      source,
      new Date().toISOString(),
      String(RUN_SESSION || RUN_PROFILE || '').slice(0, 128),
    );
  });
  return {
    text:
      `Écriture soumise à validation (P4.5) — AUCUNE modification sur disque. ` +
      `File « memory_pending » : id=${id} (profil « ${profile || '-'} », kind=${kind}, action=${action}, source=${source}). ` +
      `Statut : EN ATTENTE D'APPROBATION — un approbateur doit valider (UI web : GET/POST /api/profiles/${profile || '-'}/memory/pending, ` +
      `ou depuis la gateway : « /memory approve ${id} » ; rejeter : « /memory reject ${id} »).`,
  };
}

/* ================= P2.9 — sessions dans state.db (source unique) =================
 * Au boot du pont (main), data/state.db est ouvert via openStateDb(DATA_DIR) (src/core/db.js :
 * WAL + busy_timeout + tx() avec retry sur SQLITE_BUSY) — le pont LIT ET ÉCRIT la base, la
 * concurrence multi-process avec le serveur est gérée par SQLite (corrige B1 : le fork part
 * DANS la base, il n'est plus écrasé par le serveur écrivant sessions.json en parallèle).
 *   - vcw_sessions_search : FTS5 sur entries_fts (P2.8 : bm25 + snippet, repli LIKE < 3 car.), scopé
 *     au périmètre du run (allowedSessionIds, S6) ;
 *   - vcw_sessions_read   : sessions + entries par id ;
 *   - vcw_sessions_fork   : insert de la session + copie des entries DANS UNE TRANSACTION
 *     (tx() : tout ou rien — un échec au milieu de la copie ne laisse aucune session orpheline).
 * En mode db, data/sessions.json n'est PLUS JAMAIS lu ni écrit.
 * Compat vieux déploiement : si state.db est ABSENT au boot → fallback LECTURE SEULE sur
 * data/sessions.json (warning sur stderr) ; le pont ne CRÉE PAS state.db dans ce cas (une base
 * vide écraserait la vue sur le JSON) et n'écrit JAMAIS de JSON (un fork en fallback → isError
 * explicite).
 * P2.2c — fail-closed : si state.db EXISTE mais que openStateDb échoue (base corrompue,
 * user_version futur, verrou…) → mode « db-error » : AUCUN fallback sur sessions.json (qui
 * serait une vue parallèle/périmée de la base) — lectures ET écritures renvoient isError avec
 * le message d'erreur. Tant que le mode n'est pas 'db' et que le fichier existe, on RÉESSAIE
 * d'ouvrir state.db à chaque appel (existsSync pas cher) : ex. pont booté avant la création de
 * la base, puis la base apparaît (démarrage du serveur) → l'appel suivant passe en mode 'db'. */
const STATE_DB_PATH = path.join(DATA_DIR, 'state.db'); // = STATE_DB_FILE de core/db.js
let STATE_DB = null;    // handle openStateDb (mode 'db') ou null
let SESSIONS_MODE = ''; // '' = non initialisé | 'db' | 'json-fallback' | 'db-error' (P2.2c, fail-closed)
let DB_ERROR_MSG = '';  // P2.2c — message d'erreur de openStateDb en mode 'db-error'
let _initP = null;      // promesse d'init en vol (initSessionsStore idempotente)
let _dbModuleP = null;  // cache du import dynamique de core/db.js

// P2.1/P2.5 — PAS d'import STATIQUE de core/db.js dans ce fichier : db.js importe node:sqlite
// en statique, et le graphe statique de server.js (runopts.js → mcp-tools-server.js pour
// NATIVE_TOOLS) ne doit PAS atteindre node:sqlite avant le garde-fou de server.js (sinon un
// Node sans sqlite mourrait sur l'import statique avant le message clair « Node >= 22.13 »).
// → import dynamique, mis en cache, déclenché uniquement quand le pont ouvre la base.
// (db.js n'importe ni runopts.js ni store.js ni ce fichier → aucun cycle non plus.)
function dbModule() {
  if (!_dbModuleP) _dbModuleP = import('./core/db.js');
  return _dbModuleP;
}

async function doInitSessionsStore() {
  if (fs.existsSync(STATE_DB_PATH)) {
    try {
      const { openStateDb } = await dbModule();
      STATE_DB = openStateDb(DATA_DIR);
      SESSIONS_MODE = 'db';
      DB_ERROR_MSG = '';
      log(`state.db présent → ouvert (${STATE_DB_PATH}) : sessions lues/écrites en base, WAL multi-process (P2.9)`);
      return;
    } catch (e) {
      // P2.2c — fail-closed : state.db EXISTE mais openStateDb a échoué (corrompu, user_version
      // futur…) → PAS de fallback sur sessions.json (vue parallèle/périmée interdite) → mode
      // 'db-error' : lectures/écritures → isError explicite (voir dbErrorResult). Le prochain
      // appel réessaiera d'ouvrir la base (tant que mode !== 'db' et que le fichier existe).
      STATE_DB = null;
      SESSIONS_MODE = 'db-error';
      DB_ERROR_MSG = String((e && e.message) || e);
      log(`state.db PRÉSENT mais openStateDb a échoué (${DB_ERROR_MSG.slice(0, 160)}) → mode db-error FAIL-CLOSED, aucun fallback sur sessions.json (P2.2c)`);
      return;
    }
  }
  // state.db ABSENT (vieux déploiement) → fallback LECTURE SEULE sur sessions.json
  STATE_DB = null;
  SESSIONS_MODE = 'json-fallback';
  log('state.db ABSENT (vieux déploiement) → fallback LECTURE SEULE sur sessions.json, aucune écriture JSON (P2.9)');
}

// Init idempotente (promesse partagée si une init est déjà en vol).
// - mode 'db' → résolu immédiatement (terminal).
// - mode 'json-fallback' tant que state.db reste ABSENT → résolu (terminal, existsSync pas cher).
// - sinon ('' non initialisé, 'db-error', ou 'json-fallback' avec state.db apparu entre-temps)
//   → (ré)init : on réessaie d'ouvrir state.db à CHAQUE appel tant que mode !== 'db' et que le
//   fichier existe (P2.2c) — ex. base créée/réparée après le boot du pont.
function initSessionsStore() {
  if (SESSIONS_MODE === 'db') return Promise.resolve();
  if (SESSIONS_MODE === 'json-fallback' && !fs.existsSync(STATE_DB_PATH)) return Promise.resolve();
  if (!_initP) {
    _initP = doInitSessionsStore()
      .catch((e) => {
        STATE_DB = null;
        SESSIONS_MODE = 'db-error';
        DB_ERROR_MSG = String((e && e.message) || e);
        log(`initSessionsStore a échoué (${DB_ERROR_MSG.slice(0, 160)}) → mode db-error FAIL-CLOSED, aucun fallback sur sessions.json (P2.2c)`);
      })
      .finally(() => { _initP = null; }); // init en vol partagée ; l'appel suivant retente si le mode n'est toujours pas 'db'
  }
  return _initP;
}

// P2.2c — résultat fail-closed des outils sessions quand state.db existe mais n'a pas pu être
// ouvert : isError avec le message d'erreur, JAMAIS de lecture de secours sur sessions.json.
function dbErrorResult(tool) {
  return {
    isError: true,
    text: `${tool} indisponible : data/state.db existe mais n'a pas pu être ouvert (${String(DB_ERROR_MSG).slice(0, 200)}) — lecture de secours sur sessions.json INTERDITE (fail-closed, P2.2c) ; réparez la base ou laissez le serveur la recréer, puis re-essayez`,
  };
}

function closeSessionsStore() {
  try { if (STATE_DB && typeof STATE_DB.close === 'function') STATE_DB.close(); } catch { /* ignore */ }
  STATE_DB = null;
}

// Fallback (vieux déploiement, LECTURE SEULE) : charge data/sessions.json — jamais écrit.
function loadSessionsJson() {
  const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sessions.json'), 'utf8'));
  return Array.isArray(raw) ? raw : raw && Array.isArray(raw.sessions) ? raw.sessions : [];
}

// Métadonnées des sessions (id/gateway/source/cronJobId) selon le mode actif — utilisées par
// allowedSessionIds (scoping S6) : SELECT en mode db, sessions.json en fallback.
async function listSessionMetas() {
  await initSessionsStore();
  if (SESSIONS_MODE === 'db') {
    return STATE_DB.prepare('SELECT id, gateway, source, cron_job_id AS cronJobId FROM sessions').all();
  }
  // P2.2c — mode 'db-error' (state.db existe mais illisible) → ensemble VIDE (fail-closed :
  // aucune session scoping depuis une vue JSON périmée) ; les outils sessions rendront de
  // toute façon isError via dbErrorResult.
  if (SESSIONS_MODE === 'db-error') return [];
  try { return loadSessionsJson(); } catch { return []; }
}

// Colonnes de la table sessions (mêmes que store.js) + helpers d'insert/lecture (mode db).
const SESSIONS_COLS = 'id, created_at, updated_at, title, kind, profile, gateway, source, cron_job_id, pinned, active_run_id, vibe_session_id, meta';
const SESSION_SELECT_SQL = `SELECT ${SESSIONS_COLS} FROM sessions WHERE id = ?`;
const SESSION_INSERT_SQL = `INSERT INTO sessions (${SESSIONS_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`;

// args d'insert d'une session (mêmes colonnes que store.js : meta = JSON de la session SANS entries)
function sessionInsertArgs(s) {
  const o = s && typeof s === 'object' ? s : {};
  const { entries, ...rest } = o;
  return [
    String(o.id),
    o.createdAt != null ? o.createdAt : null,
    o.updatedAt != null ? o.updatedAt : null,
    o.title != null ? String(o.title) : null,
    o.kind != null ? String(o.kind) : null,
    o.profile != null ? String(o.profile) : null,
    typeof o.gateway === 'string' && o.gateway ? o.gateway : null,
    typeof o.source === 'string' && o.source ? o.source : null,
    o.cronJobId != null ? String(o.cronJobId) : null,
    o.pinned ? 1 : 0,
    o.activeRunId != null ? String(o.activeRunId) : null,
    o.vibeSessionId != null ? String(o.vibeSessionId) : null,
    JSON.stringify(rest),
  ];
}

// ligne sessions → objet meta (sans entries) ; les colonnes surclassent le meta JSON
function rowToSession(row) {
  let s = {};
  try {
    const m = row && row.meta ? JSON.parse(row.meta) : null;
    if (m && typeof m === 'object' && !Array.isArray(m)) s = m;
  } catch { /* meta illisible : on repart de {} */ }
  s.id = row.id;
  if (row.title != null) s.title = row.title;
  if (row.kind != null) s.kind = row.kind;
  if (row.profile != null) s.profile = row.profile;
  if (row.gateway) s.gateway = row.gateway;
  return s;
}

/* Ensemble des ids de sessions lisibles pour ce run, ou null = accès complet (web / hors run).
 * Fail-closed : source gateway sans room retrouvée → ensemble vide.
 * P2.9 — la liste des sessions vient du mode actif (state.db en mode db, sessions.json en
 * fallback lecture seule) via listSessionMetas(). */
async function allowedSessionIds() {
  const src = runSource();
  if (!src.active || src.kind === 'web') return null;
  const sessions = await listSessionMetas();
  const ids = new Set();
  if (src.kind === 'gateway') {
    // sessions de la même room : data/gateway.json → <platform>.chats[<chatId>].sessionId
    if (RE_RUN_PLATFORM.test(src.platform) && src.chatId) {
      try {
        const gw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'gateway.json'), 'utf8'));
        const st = gw && typeof gw === 'object' ? gw[src.platform] : null;
        const chats = st && typeof st.chats === 'object' && !Array.isArray(st.chats) ? st.chats : null;
        if (chats) {
          for (const [roomId, m] of Object.entries(chats)) {
            if (roomId === src.chatId && m && typeof m.sessionId === 'string' && RE_RUN_ID.test(m.sessionId)) ids.add(m.sessionId);
          }
        }
      } catch { /* gateway.json absent/illisible → fail-closed : aucune session */ }
    }
    return ids;
  }
  if (src.kind === 'cron') {
    if (src.jobId && RE_RUN_ID.test(src.jobId)) {
      for (const s of sessions) {
        if (s && s.cronJobId === src.jobId && typeof s.id === 'string' && RE_RUN_ID.test(s.id)) ids.add(s.id);
      }
    }
    return ids;
  }
  // autre source (team…) → même source uniquement
  for (const s of sessions) {
    if (!s || typeof s.id !== 'string' || !RE_RUN_ID.test(s.id)) continue;
    const sSource =
      typeof s.gateway === 'string' && s.gateway ? s.gateway
      : typeof s.source === 'string' && s.source ? s.source
      : 'web';
    if (sSource === src.source) ids.add(s.id);
  }
  return ids;
}

/* S6c — fail-closed des lecteurs mémoire quand le run a un contexte MAIS pas de profil actif :
 * ex. le mini-run autotitle spawné avec VCW_RUN_SOURCE='system:autotitle' sans VCW_RUN_PROFILE,
 * dont le prompt est construit depuis le contenu de la conversation → un expéditeur de room
 * pourrait sinon lire les mémoires de TOUS les profils. Même règle que vcw_memory_search :
 * HAS_RUN_CTX && source !== 'web' && !RUN_PROFILE → { isError:true, message explicite }.
 * En source « web » sans profil → accès complet conservé (admin). Renvoie null si la lecture
 * est autorisée (hors run, ou web, ou profil actif présent). */
function noActiveProfileReadGuard(tool) {
  if (HAS_RUN_CTX && !RUN_PROFILE && runSource().kind !== 'web') {
    return {
      isError: true,
      text: `lecture refusée (${tool}) : ce run (source « ${RUN_SOURCE_RAW} ») n'a pas de profil actif (VCW_RUN_PROFILE non défini) — hors source « web », aucun profil n'est lisible (fail-closed, S6c)`,
    };
  }
  return null;
}

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'vibecodeweb-tools';
const SERVER_VERSION = '1.0.0';
const TIMEOUT_MS = 30_000; // timeout http et command (§13.4)
const KILL_GRACE_MS = 2_000;
const MAX_TEXT = 20_000; // troncature du texte de réponse (§13.4)
const MAX_CAPTURE = 4 * MAX_TEXT; // buffer brut avant troncature

// stderr UNIQUEMENT — jamais rien d'autre que le canal MCP sur stdout
const log = (...args) => {
  try {
    process.stderr.write(`[mcp-tools-server] ${args.map((a) => String(a)).join(' ')}\n`);
  } catch { /* ignore */ }
};

/* ================= Chargement des tools ================= */

function loadTools() {
  try {
    const raw = JSON.parse(fs.readFileSync(TOOLS_FILE, 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tools) ? raw.tools : [];
    return arr.filter((t) => t && typeof t === 'object' && typeof t.name === 'string');
  } catch (e) {
    log('tools.json illisible:', String(e && e.message ? e.message : e).slice(0, 120));
    return [];
  }
}

const enabledTools = () => loadTools().filter((t) => t.enabled !== false);

/* ================= Outils natifs vcw_* (mémoire / historique) =================
 * Exposés à vibe en plus des outils custom de tools.json (qui, eux, sont exposés sous le
 * préfixe « vcwx_<name> » — F4 — pour que le glob '*vcw_*' ne matche que les natifs ci-dessous).
 * Toujours résolus côté serveur :
 * - vcw_sessions_search : recherche plein texte dans l'historique des conversations —
 *   P2.9/P2.8 : dans data/state.db (entries_fts FTS5 bm25+snippet, repli LIKE < 3 car.), scopée au
 *   périmètre du run ; si state.db est ABSENT (vieux déploiement) → repli LECTURE SEULE sur
 *   data/sessions.json (warning stderr, jamais d'écriture JSON)
 * - vcw_sessions_read   : lit une session par id (sessions + entries en base, P2.9)
 * - vcw_sessions_fork   : fork (copie le transcript) — P2.9 : insert de la session + copie des
 *   entries DANS UNE TRANSACTION (tx()) sur state.db ; en repli JSON → refusé (isError)
 * - vcw_profile_memory  : lit la mémoire d'un profil (profiles/<nom>/memory/)
 * - vcw_profiles_list   : liste les profils disponibles
 * - vcw_memory_read / vcw_soul_read (v9 §48.1) : lisent MEMORY.md / USER.md / SOUL.md d'un profil ;
 *   vcw_memory (P4.2 : add|patch|remove sur les entrées « § » de MEMORY.md/USER.md, plafonds P4.1,
 *   verrou cross-process, contrôle anti-injection P4.3) ; vcw_memory_write reste accepté comme
 *   ALIAS de « vcw_memory » action=add (rétrocompat, documenté dans tools/list) et accepte un
 *   kind? optionnel (memory|user|soul, défaut memory)
 * Aucun secret n'est jamais loggé (stderr uniquement, sans contenu).
 *
 * F6 (audit S6 + S6b + S6c) — contexte du run : le serveur pose VCW_RUN_PROFILE / VCW_RUN_SOURCE /
 * VCW_RUN_CHAT au spawn de vibe (héritées par ce pont). En contexte de run, le paramètre
 * profile/name des outils mémoire/SOUL/vcw_profile_memory est forcé à VCW_RUN_PROFILE
 * (écriture vers un autre profil → erreur explicite ; run sans profil → lecture seule et,
 * hors source « web », lecteurs mémoire/SOUL fail-closed : isError, aucun profil lisible — S6c),
 * vcw_memory_search est restreint au profil actif, vcw_sessions_search/read/fork sont restreints
 * aux sessions de la même source/room (web = accès complet, comportement actuel),
 * vcw_skill_write est refusé hors source « web » (anti-empoisonnement persistant) et
 * vcw_delegate refuse tout agent différent de VCW_RUN_PROFILE.
 * tools/call résout les outils NATIFS vcw_* EN PREMIER (jamais de shadow par un outil custom,
 * l'alias « vcw_<name> » vers un nom natif est refusé — S4 résidu). */
const RE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const MAX_FILE_BYTES = 5 * 1024 * 1024; // B7 : plafond absolu de lecture d'un fichier (5 Mo)

// Lecture texte plafonnée : statSync D'ABORD, refuse tout fichier > 5 Mo avant de le lire,
// puis tronque à `max` caractères (les appels sur un dossier ou un fichier illisible → '').
function readTextSafe(file, max = MAX_TEXT) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return '';
    return fs.readFileSync(file, 'utf8').slice(0, max);
  } catch { return ''; }
}

// P2.8 — l'échappement LIKE (\, %, _) vit dans src/core/search.js (likeEscape, repli LIKE
// < 3 car. de searchSessions) : la requête est toujours passée en paramètre SQL, jamais concaténée.

// P2.res — repli JSON de vcw_sessions_search (vieux déploiement, state.db absent) :
// balayage en mémoire des sessions de sessions.json. ANTI-FUITE : le match et le snippet
// portent sur entryIndexText(entry) (texte affichable indexé, tronqué) + snippetAround —
// JAMAIS sur JSON.stringify(entry) brut (un secret dans un champ non indexé — detail, data,
// meta… — n'était ni trouvé ni exposé en clair dans le snippet).
export function fallbackSearchSessions(sessions, q, { limit = 20, before = 120, after = 240 } = {}) {
  // même moteur que la voie en mémoire de searchSessions (phrase exacte, puis tous les mots,
  // puis au moins un) ; forme des hits inchangée (pas de projectId)
  const r = searchSessions(Array.isArray(sessions) ? sessions : [], q, { limit, before, after });
  return { ...r, hits: r.hits.map(({ projectId: _p, ...h }) => h) };
}

// P2.res — dernières `maxEntries` entrées d'une session SANS charger tout le transcript :
// SELECT … ORDER BY seq DESC LIMIT ? puis reverse (évite de charger 100 000 lignes pour en
// copier 5 000). Retourne les lignes en ordre chronologique (seq croissant).
export function selectLastEntryRows(tx, sessionId, maxEntries) {
  const n = Math.max(0, Math.floor(Number(maxEntries)) || 0);
  return tx.prepare(
    'SELECT seq, entry_id, run_id, role, type, text, ts, data FROM entries WHERE session_id = ? ORDER BY seq DESC LIMIT ?'
  ).all(String(sessionId), n).reverse();
}

// précise au modèle comment les résultats ont été trouvés (requête à plusieurs mots)
function searchModeNote(mode) {
  if (mode === 'all-words') return ' — expression exacte, puis messages contenant tous les mots';
  if (mode === 'any-word') return ' — aucun message ne contient tous les mots : messages contenant au moins un mot, classés par pertinence';
  return '';
}

async function nativeSessionsSearch(args) {
  const q = String((args && args.q) || '').trim().toLowerCase();
  if (!q || q.length < 2) return { isError: true, text: 'paramètre q requis (>= 2 caractères)' };
  await initSessionsStore();
  // P2.2c — fail-closed : state.db existe mais n'a pas pu être ouvert → isError, JAMAIS de
  // lecture de secours sur sessions.json
  if (SESSIONS_MODE === 'db-error') return dbErrorResult('vcw_sessions_search');
  // F6 (S6) — en contexte de run non-web, la recherche est restreinte aux sessions autorisées
  // (même room gateway, même job cron, ou même source) ; null = accès complet (web / hors run)
  const allowed = await allowedSessionIds();
  if (SESSIONS_MODE === 'db') {
    // P2.8 — search en base par FTS5 (entries_fts trigram, bm25 + snippet, repli LIKE < 3 car.)
    // via searchSessions(STATE_DB, …) (src/core/search.js), scopé au périmètre du run
    // (sessionIds = allowedSessionIds, S6 — ensemble vide = fail-closed, aucun hit).
    // AUCUN accès à sessions.json ici.
    const total = Number(STATE_DB.prepare('SELECT COUNT(*) AS c FROM sessions').get().c) || 0;
    const scopedCount = allowed ? allowed.size : total;
    const result = searchSessions(STATE_DB, q, { limit: 20, sessionIds: allowed || undefined });
    // extrait affichable long (120/240 car.) depuis entries.text autour du match — le snippet
    // FTS (12 trigrammes) sert au highlight, ici on veut le contexte lisible complet
    const textStmt = STATE_DB.prepare('SELECT text FROM entries WHERE session_id = ? AND seq = ?');
    const hits = result.hits.map((h) => {
      let snippet = h.snippet;
      if (h.seq != null) {
        const row = textStmt.get(h.sessionId, h.seq);
        if (row && row.text != null) snippet = snippetForQuery(row.text, q);
      }
      return { ...h, snippet };
    });
    const scopeNote = allowed
      ? ` — accès restreint à votre source/room (${scopedCount}/${total} session(s) visibles, source « ${RUN_SOURCE_RAW} »)`
      : '';
    return {
      text: `Recherche « ${q} » dans ${scopedCount} session(s)${scopeNote} : ${hits.length} occurrence(s)${hits.length >= 20 ? ' (tronqué à 20)' : ''}${searchModeNote(result.mode)}\n\n` +
        hits.map((h) => `[${h.sessionId}${h.title ? ' — ' + h.title : ''}${h.profile ? ' — profil ' + h.profile : ''}] ${h.ts || ''}\n${h.snippet}`).join('\n\n'),
    };
  }
  // Fallback (vieux déploiement, state.db absent) — LECTURE SEULE sur sessions.json
  let sessions = [];
  try {
    sessions = loadSessionsJson();
  } catch { return { isError: true, text: 'sessions.json illisible' }; }
  const scoped = allowed ? sessions.filter((s) => s && allowed.has(String(s.id))) : sessions;
  // P2.res — repli en mémoire via fallbackSearchSessions : snippet depuis entryIndexText +
  // snippetAround, JAMAIS de JSON.stringify(entry) brut (anti-fuite, voir helper ci-dessous).
  const { hits, mode } = fallbackSearchSessions(scoped, q, { limit: 20 });
  const scopeNote = allowed
    ? ` — accès restreint à votre source/room (${scoped.length}/${sessions.length} session(s) visibles, source « ${RUN_SOURCE_RAW} »)`
    : '';
  return {
    text: `Recherche « ${q} » dans ${scoped.length} session(s)${scopeNote} : ${hits.length} occurrence(s)${hits.length >= 20 ? ' (tronqué à 20)' : ''}${searchModeNote(mode)}\n\n` +
      hits.map((h) => `[${h.sessionId}${h.title ? ' — ' + h.title : ''}${h.profile ? ' — profil ' + h.profile : ''}] ${h.ts || ''}\n${h.snippet}`).join('\n\n'),
  };
}

function nativeProfileMemory(args) {
  // S6c — fail-closed : run avec contexte mais SANS profil actif et source non-web → aucun
  // profil lisible (même règle que vcw_memory_search) ; web sans profil → accès complet (admin)
  const guard = noActiveProfileReadGuard('vcw_profile_memory');
  if (guard) return guard;
  let name = String((args && args.name) || '').trim();
  if (!RE_ID.test(name)) return { isError: true, text: 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)' };
  // F6 (S6b) — en contexte de run avec un profil actif, le paramètre name est IGNORÉ et forcé
  // à VCW_RUN_PROFILE (comme vcw_memory_read / vcw_soul_read) : on ne lit jamais la mémoire
  // d'un autre profil que celui du run courant
  if (HAS_RUN_CTX && RUN_PROFILE) name = RUN_PROFILE;
  const memDir = path.join(HOME_DIR, 'profiles', name, 'memory');
  if (!fs.existsSync(path.join(HOME_DIR, 'profiles', name, 'profile.toml'))) {
    return { isError: true, text: `profil « ${name} » introuvable` };
  }
  const mem = readTextSafe(path.join(memDir, 'MEMORY.md'));
  const user = readTextSafe(path.join(memDir, 'USER.md'));
  const sessions = readTextSafe(path.join(memDir, 'SESSIONS.md'));
  const soul = readTextSafe(path.join(HOME_DIR, 'profiles', name, 'SOUL.md'), 4000);
  return {
    text: `# Profil ${name}\n\n## SOUL.md (personnalité, extrait)\n${soul || '(vide)'}\n\n## MEMORY.md\n${mem || '(vide)'}\n\n## USER.md\n${user || '(vide)'}\n\n## SESSIONS.md (index auto des sessions)\n${sessions || '(vide)'}`,
  };
}

// Profil par défaut des outils mémoire : en contexte de run avec un profil actif, un paramètre
// `profile` absent vaut le profil du run (l'agent n'a pas à connaître sa clé de profil).
function profileArgOrRun(args) {
  const raw = String((args && args.profile) || '').trim();
  if (!raw && HAS_RUN_CTX && RUN_PROFILE) return RUN_PROFILE;
  return raw;
}

/* vcw_memory_read (v9 §48.1) : lit un document de mémoire/persona d'un profil.
 * kind ∈ memory|user|soul (défaut memory) → profiles/<name>/memory/MEMORY.md | memory/USER.md | SOUL.md.
 * Réponse : JSON { profile, kind, content }. */
function nativeMemoryRead(args) {
  // S6c — fail-closed : run avec contexte mais SANS profil actif et source non-web → aucun
  // profil lisible (même règle que vcw_memory_search) ; web sans profil → accès complet (admin)
  const guard = noActiveProfileReadGuard('vcw_memory_read');
  if (guard) return guard;
  let profile = profileArgOrRun(args);
  if (!RE_ID.test(profile)) return { isError: true, text: 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)' };
  // F6 (S6) — en contexte de run avec un profil actif, le paramètre profile est IGNORÉ et forcé
  // à VCW_RUN_PROFILE : on ne lit jamais la mémoire d'un autre profil que celui du run courant
  if (HAS_RUN_CTX && RUN_PROFILE) profile = RUN_PROFILE;
  const kind = args && args.kind !== undefined && args.kind !== null && args.kind !== '' ? String(args.kind) : 'memory';
  if (!RE_KIND.test(kind)) return { isError: true, text: `kind invalide (attendu ${MEMORY_KINDS.join('|')}, défaut memory)` };
  let content;
  try {
    content = readDoc(MEM_CTX, profile, kind); // helpers purs core/memory.js (realpath + préfixe)
  } catch (e) {
    return { isError: true, text: String((e && e.message) || e).slice(0, 200) };
  }
  if (content === null) return { isError: true, text: `profil « ${profile} » introuvable` };
  return { text: JSON.stringify({ profile, kind, content }) };
}

/* vcw_soul_read (v9 §48.1) : lit la persona (SOUL.md) d'un profil → JSON { profile, content }. */
function nativeSoulRead(args) {
  // S6c — fail-closed : run avec contexte mais SANS profil actif et source non-web → aucun
  // profil lisible (même règle que vcw_memory_search) ; web sans profil → accès complet (admin)
  const guard = noActiveProfileReadGuard('vcw_soul_read');
  if (guard) return guard;
  let profile = profileArgOrRun(args);
  if (!RE_ID.test(profile)) return { isError: true, text: 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)' };
  // F6 (S6) — idem : forcé au profil actif du run (jamais le SOUL d'un autre profil)
  if (HAS_RUN_CTX && RUN_PROFILE) profile = RUN_PROFILE;
  let content;
  try {
    content = readDoc(MEM_CTX, profile, 'soul');
  } catch (e) {
    return { isError: true, text: String((e && e.message) || e).slice(0, 200) };
  }
  if (content === null) return { isError: true, text: `profil « ${profile} » introuvable` };
  return { text: JSON.stringify({ profile, content }) };
}

/* vcw_memory (P4.2) + vcw_memory_write (v8, alias rétrocompatible de « vcw_memory » action=add) :
 * l'agent gère lui-même la mémoire persistante de son profil, PAR ENTRÉES « § » (P4.1) :
 *   - action "add"    → addEntry (core/memory.js) : refus des doublons exacts (409), refus si le
 *                       plafond du kind est dépassé (413 — consolider/supprimer DANS LE MÊME TOUR,
 *                       pas de compaction automatique), validation anti-injection (P4.3), écriture
 *                       sous verrou cross-process ;
 *   - action "patch"  → patchEntry { find, replace } : remplace une sous-chaîne UNIQUE dans UNE
 *                       entrée ; 0 ou 2+ correspondances → refus explicite ;
 *   - action "remove" → removeEntry { contains } : supprime l'entrée contenant une sous-chaîne
 *                       unique ; ambigu → refus explicite ;
 *   - kind "soul"     → add remplace SOUL.md entier (persona, writeDoc) + resynchronise le prompt
 *                       vibe si l'agent est sync (les entrées « § » ne concernent que memory|user).
 * kind "memory" (défaut) | "user" → memory/MEMORY.md | memory/USER.md + régénère context/AGENTS.md
 * (lu par vibe à la session suivante).
 * Scoping profil identique à vcw_memory_read (F6/S6) : en contexte de run (VCW_RUN_SOURCE posé),
 * une écriture vers un AUTRE profil que VCW_RUN_PROFILE est refusée explicitement ; sans profil
 * actif → écriture refusée (lecture seule) ; en source « web » sans profil → admin (accès complet).
 * Les écritures passent par core/memory.js (atomique tmp+rename 0600, verrou <file>.lock). */
const KIND_LABEL = { memory: 'MEMORY.md', user: 'USER.md', soul: 'SOUL.md' };

// Résout le profil autorisé pour une ÉCRITURE mémoire (scoping F6/S6, identique à vcw_memory_read :
// VCW_RUN_PROFILE en run ; web sans profil = admin). Retourne { profile } ou { error } (résultat isError).
function memoryWriteScope(rawProfile) {
  const name = profileArgOrRun({ profile: rawProfile });
  if (!RE_ID.test(name)) return { error: { isError: true, text: 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)' } };
  // F6 (S6) — écriture scopée au profil actif du run : en contexte de run, une écriture vers un
  // AUTRE profil est refusée explicitement ; sans profil actif → écriture refusée (lecture seule)
  if (HAS_RUN_CTX) {
    if (!RUN_PROFILE) {
      return { error: { isError: true, text: 'écriture mémoire refusée : ce run n\'a pas de profil actif (VCW_RUN_PROFILE non défini) — pont limité à la lecture seule (F6/S6)' } };
    }
    if (name !== RUN_PROFILE) {
      return { error: { isError: true, text: `écriture vers le profil « ${name} » refusée : seul le profil actif de ce run (« ${RUN_PROFILE} ») est modifiable (F6/S6)` } };
    }
  }
  return { profile: name };
}

// Effets de bord après écriture mémoire (identiques à l'historique v8/v9) :
// kind=soul → resync du prompt vibe (~/.vibe/prompts/<name>.md = SOUL.md) si l'agent est sync ;
// memory|user → régénère context/AGENTS.md.
// F4 (verify-p4) — aligné sur contextAgentsMd (src/features/profiles.js, P4.4) : AGENTS.md du
// contexte = POINTEUR sans contenu mémoire (ni MEMORY.md/USER.md/SESSIONS.md) — le snapshot
// gelé injecté dans le préfixe du prompt au 1er run de chaque session reste la SEULE injection
// (plus de double injection pont + snapshot).
function memoryPostWrite(kind, name) {
  const dir = path.join(HOME_DIR, 'profiles', name);
  if (kind === 'soul') {
    const agentToml = path.join(VIBE_HOME_DIR, '.vibe', 'agents', `${name}.toml`);
    if (fs.existsSync(agentToml)) {
      const promptsDir = path.join(VIBE_HOME_DIR, '.vibe', 'prompts');
      fs.mkdirSync(promptsDir, { recursive: true });
      const pf = path.join(promptsDir, `${name}.md`);
      const next = readTextSafe(path.join(dir, 'SOUL.md'));
      const tmp = `${pf}.tmp-${randomUUID()}`;
      fs.writeFileSync(tmp, next, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, pf);
    }
    return ' ; prompt vibe resynchronisé';
  }
  const toml = readTextSafe(path.join(dir, 'profile.toml'), 4000);
  const dm = /display_name\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(toml);
  const display = dm ? dm[1] : name;
  // F4 — même construction que profiles.js contextAgentsMd (P4.4) : pointeur, SANS la mémoire
  const agentsMd = contextAgentsMd({ name, displayName: display });
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'context', 'AGENTS.md'), agentsMd, { mode: 0o600 });
  return ' ; AGENTS.md régénéré (pointeur sans mémoire, P4.4 — snapshot gelé = seule injection)';
}

/* vcw_memory (P4.2) : action add|patch|remove sur les entrées « § » de MEMORY.md / USER.md. */
async function nativeMemory(args) {
  const action = String((args && args.action) || 'add');
  if (!['add', 'patch', 'remove'].includes(action)) {
    return { isError: true, text: `action invalide (attendu add|patch|remove, défaut add)` };
  }
  const kind = args && args.kind !== undefined && args.kind !== null && args.kind !== '' ? String(args.kind) : 'memory';
  if (!RE_KIND.test(kind)) return { isError: true, text: `kind invalide (attendu ${MEMORY_KINDS.join('|')}, défaut memory)` };
  // scoping profil identique à vcw_memory_read / vcw_memory_write (F6/S6)
  const scope = memoryWriteScope(args && args.profile);
  if (scope.error) return scope.error;
  const name = scope.profile;
  // P4.5 — file de validation : si la source du run est soumise à approbation
  // (settings.v9 memory.writeApproval, défaut true pour gateway/cron, false pour web) →
  // PAS d'écriture disque : la demande est insérée dans memory_pending (state.db) et un
  // statut explicite « en attente d'approbation » est retourné à l'agent. La source est lue
  // dans state.db (session VCW_RUN_SESSION) avec env de repli. Les règles complètes P4.2/P4.3
  // (doublon, plafond, ambiguïté, anti-injection) sont rejouées à l'APPROBATION par
  // applyPendingRow (features/memory.js) ; ici validation minimale à l'enfilage.
  const srcKind = await runSourceKind();
  if (writeApprovalFor('memory', srcKind, RUN_SOURCE_RAW)) {
    const payload = {};
    if (action === 'add') {
      const text = String((args && (args.text !== undefined ? args.text : args.content)) || '').trim();
      if (!text || text.length > 8000) return { isError: true, text: 'text requis (1..8000 caractères)' };
      try {
        validateEntryContent(text); // P4.3 — refus dès l'enfilage si contenu injecté
      } catch (e) {
        return { isError: true, text: String((e && e.message) || e).slice(0, 400) };
      }
      payload.text = text;
    } else if (action === 'patch') {
      if (!args || typeof args.find !== 'string' || typeof args.replace !== 'string') {
        return { isError: true, text: 'find et replace requis (chaînes)' };
      }
      try {
        validateEntryContent(args.replace); // P4.3 — refus dès l'enfilage si « replace » est injecté (F2)
      } catch (e) {
        return { isError: true, text: String((e && e.message) || e).slice(0, 400) };
      }
      payload.find = args.find;
      payload.replace = args.replace;
    } else { // remove
      if (!args || typeof args.contains !== 'string' || !String(args.contains).trim()) {
        return { isError: true, text: 'contains requis (chaîne non vide)' };
      }
      payload.contains = String(args.contains);
    }
    if (kind === 'soul' && action !== 'add') {
      return { isError: true, text: 'kind=soul : seule l\'action add est supportée (remplacement entier de SOUL.md)' };
    }
    return queuePendingWrite({ profile: name, kind, action, payload, sourceKind: srcKind });
  }
  try {
    if (action === 'add') {
      const text = String((args && (args.text !== undefined ? args.text : args.content)) || '').trim();
      if (!text || text.length > 8000) return { isError: true, text: 'text requis (1..8000 caractères)' };
      if (kind === 'soul') {
        // add sur soul = remplacement de la persona (document entier, writeDoc : lock + P4.3 + 0600)
        const w = await writeDoc(MEM_CTX, name, 'soul', text + '\n');
        if (!w) return { isError: true, text: `profil « ${name} » introuvable` };
        const extra = memoryPostWrite('soul', name);
        return { text: `Document « SOUL.md » du profil « ${name} » mis à jour (${w.bytes} octets, mode 0600)${extra}.` };
      }
      const r = addEntry(MEM_CTX, name, kind, text); // P4.2 : verrou + doublon + plafond + P4.3
      if (!r) return { isError: true, text: `profil « ${name} » introuvable` };
      const extra = memoryPostWrite(kind, name);
      return {
        text: `Entrée ajoutée à « ${KIND_LABEL[kind]} » du profil « ${name} » : « ${r.added.split('\n', 1)[0]} » (document : ${r.bytes} octets, ${r.entries} entrée(s), plafond ${maxCharsForKind(kind)} car.)${extra}.`,
      };
    }
    if (action === 'patch') {
      const r = patchEntry(MEM_CTX, name, kind, { find: args && args.find, replace: args && args.replace });
      if (!r) return { isError: true, text: `profil « ${name} » introuvable` };
      const extra = memoryPostWrite(kind, name);
      return { text: `Entrée patchée dans « ${KIND_LABEL[kind]} » du profil « ${name} » (document : ${r.bytes} octets)${extra}.` };
    }
    // action === 'remove'
    const r = removeEntry(MEM_CTX, name, kind, { contains: args && args.contains });
    if (!r) return { isError: true, text: `profil « ${name} » introuvable` };
    const extra = memoryPostWrite(kind, name);
    return { text: `Entrée supprimée de « ${KIND_LABEL[kind]} » du profil « ${name} » (document : ${r.bytes} octets)${extra}.` };
  } catch (e) {
    // erreurs duck-typées de core/memory.js (400/409/413 : injection, doublon, plafond, ambigu…)
    return { isError: true, text: String((e && e.message) || e).slice(0, 400) };
  }
}

/* vcw_memory_write (v8/v9) — ALIAS RÉTROCOMPATIBLE de « vcw_memory » action=add (documenté dans
 * tools/list) : { profile, content, kind? } → add (entrée « § ») pour memory|user, remplacement
 * de SOUL.md pour kind=soul. */
async function nativeMemoryWrite(args) {
  return nativeMemory({ ...(args || {}), action: 'add', text: args && args.content });
}

/* vcw_notes_* — notes de l'agent (src/core/notes.js, table notes de state.db) : mémoire d'archive
 * ILLIMITÉE et recherchable, par profil. Scoping identique à la mémoire (F6/S6) : en contexte de
 * run, toujours le profil du run (lecture forcée, écriture vers un autre profil refusée) ; sans
 * profil actif → écriture refusée, lecture refusée hors source web. Pas de file de validation
 * (contrairement à MEMORY/USER, une note n'est jamais injectée automatiquement dans le contexte) ;
 * contenu filtré (invisibles, secrets) par validateNoteContent. */
async function notesDb(tool) {
  await initSessionsStore();
  if (SESSIONS_MODE === 'db' && STATE_DB) return { db: STATE_DB };
  if (SESSIONS_MODE === 'db-error') return { error: dbErrorResult(tool) };
  return { error: { isError: true, text: `${tool} indisponible : data/state.db absent — démarrez le serveur Skiron une fois pour créer la base` } };
}

function notesReadProfile(args, tool) {
  const guard = noActiveProfileReadGuard(tool);
  if (guard) return { error: guard };
  let profile = profileArgOrRun(args);
  if (HAS_RUN_CTX && RUN_PROFILE) profile = RUN_PROFILE;
  if (!RE_ID.test(profile)) return { error: { isError: true, text: 'profile requis (aucun profil actif pour ce run)' } };
  return { profile };
}

function notesError(e) {
  return { isError: true, text: String((e && e.message) || e).slice(0, 400) };
}

const noteSummary = (n) => ({ id: n.id, title: n.title, tags: n.tags, updatedAt: n.updatedAt, chars: n.body.length });

async function nativeNotesAdd(args) {
  const scope = memoryWriteScope(args && args.profile);
  if (scope.error) return scope.error;
  const { db, error } = await notesDb('vcw_notes_add');
  if (error) return error;
  try {
    const n = addNote(db, { profile: scope.profile, title: args && args.title, body: args && args.body, tags: args && args.tags, sessionId: RUN_SESSION || undefined });
    return { text: JSON.stringify({ ok: true, note: noteSummary(n) }) };
  } catch (e) { return notesError(e); }
}

async function nativeNotesSearch(args) {
  const sc = notesReadProfile(args, 'vcw_notes_search');
  if (sc.error) return sc.error;
  const { db, error } = await notesDb('vcw_notes_search');
  if (error) return error;
  try {
    const limit = Number.isInteger(args && args.limit) ? args.limit : undefined;
    const r = searchNotes(db, { profile: sc.profile, q: args && args.q, tag: args && args.tag, limit });
    return { text: JSON.stringify({ profile: sc.profile, totalNotes: r.total, mode: r.mode, hits: r.hits }) };
  } catch (e) { return notesError(e); }
}

async function nativeNotesRead(args) {
  const sc = notesReadProfile(args, 'vcw_notes_read');
  if (sc.error) return sc.error;
  const { db, error } = await notesDb('vcw_notes_read');
  if (error) return error;
  try {
    const n = getNote(db, sc.profile, String((args && args.id) || ''));
    if (!n) return { isError: true, text: 'note introuvable (id inconnu pour ce profil) — retrouve-la avec vcw_notes_search' };
    return { text: JSON.stringify(n) };
  } catch (e) { return notesError(e); }
}

async function nativeNotesUpdate(args) {
  const scope = memoryWriteScope(args && args.profile);
  if (scope.error) return scope.error;
  const { db, error } = await notesDb('vcw_notes_update');
  if (error) return error;
  try {
    const n = updateNote(db, {
      profile: scope.profile,
      id: String((args && args.id) || ''),
      title: args && args.title,
      body: args && args.body,
      append: args && args.append,
      tags: args && args.tags,
    });
    if (!n) return { isError: true, text: 'note introuvable (id inconnu pour ce profil) — rien modifié' };
    return { text: JSON.stringify({ ok: true, note: noteSummary(n) }) };
  } catch (e) { return notesError(e); }
}

async function nativeNotesRemove(args) {
  const scope = memoryWriteScope(args && args.profile);
  if (scope.error) return scope.error;
  const { db, error } = await notesDb('vcw_notes_remove');
  if (error) return error;
  try {
    const ok = removeNote(db, scope.profile, String((args && args.id) || ''));
    if (!ok) return { isError: true, text: 'note introuvable (id inconnu pour ce profil) — rien supprimé' };
    return { text: JSON.stringify({ ok: true, removed: String(args.id) }) };
  } catch (e) { return notesError(e); }
}

function nativeProfilesList() {
  const root = path.join(HOME_DIR, 'profiles');
  let names = [];
  try { names = fs.readdirSync(root).filter((n) => RE_ID.test(n) && fs.statSync(path.join(root, n)).isDirectory()); }
  catch { return { text: 'Aucun profil (~/.vibecodeweb/profiles/ vide ou absent).' }; }
  const out = names.sort().map((n) => {
    const toml = readTextSafe(path.join(root, n, 'profile.toml'), 4000);
    const grab = (k) => {
      const m = new RegExp(`^${k}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'm').exec(toml);
      return m ? m[1] : '';
    };
    return `- ${n}${grab('display_name') ? ` (${grab('display_name')})` : ''}${grab('description') ? ' — ' + grab('description') : ''}`;
  });
  return { text: `Profils disponibles (${names.length}) :\n${out.join('\n')}` };
}

/* vcw_skills_list / vcw_skills_read : catalogue des skills (~/.vibe/skills, ~/.agents/skills).
 * vcw_cron_list : liste des tâches planifiées (data/cron.json) — lecture seule ici,
 * la création/modification se fait via l'API web /api/cron. */
const RE_SKILL_SEG = /^[A-Za-z0-9_.-]{1,80}$/;
const VIBE_HOME_DIR = process.env.VIBE_HOME || process.env.HOME || os.homedir();

function skillBases() {
  return [
    { base: path.join(VIBE_HOME_DIR, '.vibe', 'skills'), scope: '~/.vibe/skills' },
    { base: path.join(VIBE_HOME_DIR, '.agents', 'skills'), scope: '~/.agents/skills' },
  ];
}

function skillFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { name: '', description: '' };
  const get = (k) => {
    const r = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(m[1]);
    return r ? r[1].trim() : '';
  };
  return { name: get('name'), description: get('description') };
}

function nativeSkillsList() {
  const out = [];
  for (const { base, scope } of skillBases()) {
    let subs = [];
    try {
      subs = fs.readdirSync(base).filter((n) => RE_SKILL_SEG.test(n) && fs.statSync(path.join(base, n)).isDirectory());
    } catch { continue; }
    for (const sub of subs.sort()) {
      const file = path.join(base, sub, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const fm = skillFrontmatter(readTextSafe(file, 4000));
      out.push(`- ${fm.name || sub}${fm.description ? ` — ${fm.description}` : ''} (${scope})`);
    }
  }
  return { text: out.length ? `Skills disponibles (${out.length}) :\n${out.join('\n')}` : 'Aucune skill trouvée (~/.vibe/skills et ~/.agents/skills vides).' };
}

function nativeSkillRead(args) {
  const name = String((args && args.name) || '').trim();
  if (!RE_SKILL_SEG.test(name)) return { isError: true, text: 'name invalide (segment ^[A-Za-z0-9_.-]{1,80}$)' };
  for (const { base, scope } of skillBases()) {
    const root = path.resolve(base);
    const file = path.join(root, name, 'SKILL.md');
    let real;
    try { real = fs.realpathSync(file); } catch { continue; }
    if (real !== path.join(root, name) && !real.startsWith(root + path.sep)) continue; // hors racine
    if (!fs.existsSync(real)) continue;
    return { text: `# Skill ${name} (${scope})\n\n${readTextSafe(real)}` };
  }
  return { isError: true, text: `skill « ${name} » introuvable` };
}

/* v9 — self-improvement façon Hermes : l'agent écrit/met à jour LUI-MÊME une skill dans
 * ~/.vibe/skills/<name>/SKILL.md (la 1re base, inscriptible ; ~/.agents/skills reste read-only).
 * Écriture 0600 atomique via writeSkillFile (validation nom, taille, anti-symlink). */
async function nativeSkillWrite(args) {
  // F6 (S6b) + P4.5 — en contexte de run, une source NON « web » (gateway, cron, système,
  // équipe…) ne peut écrire de skill QUE via la file de validation : une skill écrite depuis un
  // chat/cron serait préchargée dans TOUTES les futures sessions (empoisonnement persistant
  // cross-profils). Par défaut (settings.v9 skills.writeApproval, défaut true hors web), la
  // demande est enfilée dans memory_pending (kind=skill, action=write_skill) — PAS d'écriture
  // disque, réponse « en attente d'approbation ». Si l'admin a désactivé la validation pour
  // cette source (writeApproval=false), retombe sur l'écriture directe ci-dessous (choix
  // explicite). Source web (admin) → écriture directe. Hors contexte de run (pont standalone)
  // → comportement historique (écriture directe).
  if (HAS_RUN_CTX) {
    const srcKind = await runSourceKind();
    if (srcKind !== 'web' && writeApprovalFor('skills', srcKind, RUN_SOURCE_RAW)) {
      const name = String((args && args.name) || '').trim();
      const description = String((args && args.description) || '').trim();
      const content = String((args && args.content) || '');
      const nameErr = validateSkillName(name);
      if (nameErr) return { isError: true, text: nameErr };
      if (!content.trim()) return { isError: true, text: 'content vide — rien à écrire' };
      if (content.length > MAX_SKILL_CONTENT) {
        return { isError: true, text: `content trop long (max ${MAX_SKILL_CONTENT} car.)` };
      }
      // F2 (verify-p4) — P4.3 à l'ENFILAGE : le contenu (et la description) de la skill sont validés
      // AVANT insertion dans memory_pending → un contenu injecté est refusé tout de suite
      // (aucune ligne pending créée ; rejoué aussi à l'approbation, applyPendingRow → 422).
      try {
        validateEntryContent(content);
        validateEntryContent(description);
      } catch (e) {
        return { isError: true, text: String((e && e.message) || e).slice(0, 400) };
      }
      return queuePendingWrite({
        profile: RUN_PROFILE || null,
        kind: 'skill',
        action: 'write_skill',
        payload: { name, description, content },
        sourceKind: srcKind,
      });
    }
  }
  const name = String((args && args.name) || '').trim();
  const description = String((args && args.description) || '').trim();
  const content = String((args && args.content) || '');
  if (!content.trim()) return { isError: true, text: 'content vide — rien à écrire' };
  const base = skillBases()[0].base;
  try {
    const r = writeSkillFile(base, { name, description, content });
    return { text: `Skill « ${name} » écrite (${r.bytes} octets) : ${r.path}` };
  } catch (e) {
    return { isError: true, text: String((e && e.message) || e) };
  }
}

function nativeCronList() {
  let jobs = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'cron.json'), 'utf8'));
    jobs = Array.isArray(raw) ? raw : raw && Array.isArray(raw.jobs) ? raw.jobs : [];
  } catch {
    return { text: 'Aucune tâche planifiée (data/cron.json absent ou vide).' };
  }
  if (!jobs.length) return { text: 'Aucune tâche planifiée.' };
  const fmtSched = (s) =>
    !s ? '(schedule invalide)'
    : s.kind === 'interval' ? `toutes les ${s.everySec} s`
    : `cron « ${s.expr} »`;
  const lines = jobs.map((j) => {
    const next = Number.isFinite(j.nextRunAt) ? new Date(j.nextRunAt).toISOString() : '—';
    const last = j.lastRunAt || '—';
    return (
      `- ${j.name} [${j.enabled ? 'ON' : 'OFF'}] id=${j.id}\n` +
      `  schedule: ${fmtSched(j.schedule)} | prochaine exécution: ${next} | dernière: ${last} (${j.lastStatus || 'jamais'}) | runs: ${j.runCount || 0}` +
      (j.sessionId ? ` | session: ${j.sessionId}` : '') +
      `\n  prompt: ${String(j.prompt || '').slice(0, 500)}`
    );
  });
  return { text: `Tâches planifiées (${jobs.length}) :\n\n${lines.join('\n\n')}` };
}

/* ================= P5.3 — cron depuis le chat (vcw_cron_create/update/pause/remove) =================
 * Le pont écrit DIRECTEMENT dans le store partagé data/cron.json, sous verrou cross-process
 * (<cron.json>.lock, withLockSync de core/lock.js — même mutex que features/cron.js) : le serveur
 * recharge le fichier quand son mtime change (reloadIfChanged) → le job créé depuis le chat est
 * visible au prochain tick et au prochain GET /api/cron. Schéma du job = celui de POST /api/cron.
 * - schedule : chaîne FR/EN (« tous les jours à 9h », « dans 30 min », « every day at 9am »…) ou
 *   expression cron (« 0 9 * * * ») ou objet { kind:'cron'|'interval'|'once', … } — parsé par le
 *   parseur pur de core/cron.js (parseScheduleText) ;
 * - delivery par défaut = la ROOM D'ORIGINE de la session du run (VCW_RUN_SESSION → ligne
 *   sessions en base → colonne gateway = plateforme, chatId via data/gateway.json) →
 *   { type:'gateway', platform, chatId } ; sans room gateway → { type:'session', sessionId } ;
 * - INTERDIT depuis une session cron (VCW_RUN_SOURCE='cron:<jobId>' ou cron_job_id posé sur la
 *   session) — pas de jobs qui créent des jobs — sauf settings.v9.cron.allowAgentScheduling=true
 *   (lu à chaque appel depuis data/settings.json, éditable à chaud) ;
 * - prompt validé (longueur + anti-injection light P4.3 via validateEntryContent). */
const CRON_FILE = path.join(DATA_DIR, 'cron.json');
const CRON_LOCK = CRON_FILE + '.lock';
const CRON_MAX_JOBS = 200; // même plafond que POST /api/cron
const CRON_MAX_PROMPT = 20_000; // idem features/cron.js
const RE_JOB_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u;

function loadCronJobs() {
  try {
    const raw = JSON.parse(fs.readFileSync(CRON_FILE, 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.jobs) ? raw.jobs : [];
    return arr.filter((j) => j && typeof j === 'object' && RE_ID.test(String(j.id || '')));
  } catch {
    return [];
  }
}

function saveCronJobs(jobs) {
  try { fs.mkdirSync(path.dirname(CRON_FILE), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${CRON_FILE}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ jobs }, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, CRON_FILE);
    try { fs.chmodSync(CRON_FILE, 0o600); } catch { /* ignore */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error(`persistance cron.json impossible: ${String((e && e.message) || e).slice(0, 120)}`);
  }
}

// read-modify-write de data/cron.json en exclusion mutuelle cross-process (avec le serveur web)
function mutateCron(fn) {
  return withLockSync(CRON_LOCK, fn);
}

// P5.3 — schedule pour le store : { kind:'cron', expr } | { kind:'interval', everySec } |
// { kind:'once', runAt } (le champ `parsed` — Sets — reste runtime-only, jamais persisté).
function scheduleForStore(s) {
  if (s.kind === 'cron') return { kind: 'cron', expr: s.expr };
  if (s.kind === 'interval') return { kind: 'interval', everySec: s.everySec };
  return { kind: 'once', runAt: s.runAt };
}

// Normalise l'argument `schedule` d'un outil vcw_cron_* : chaîne (texte FR/EN ou expr cron) ou
// objet. Retourne { schedule } (forme parseSchedule) ou { error }.
function normalizeScheduleArg(raw) {
  if (typeof raw === 'string') {
    const r = parseScheduleText(raw); // parseur pur FR/EN (core/cron.js)
    if (!r.ok) return { error: r.error };
    if (r.schedule.once) {
      if (r.schedule.runAt <= Date.now()) return { error: 'job ponctuel dans le passé (runAt <= maintenant)' };
      return { schedule: { kind: 'once', runAt: r.schedule.runAt } };
    }
    return { schedule: { kind: 'cron', expr: r.schedule.cron, parsed: parseCronExpr(r.schedule.cron) } };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    let s;
    try { s = parseSchedule(raw); } catch (e) { return { error: String((e && e.message) || e) }; }
    if (s.kind === 'once' && s.runAt <= Date.now()) return { error: 'job ponctuel dans le passé (runAt <= maintenant)' };
    return { schedule: s };
  }
  return { error: 'schedule requis (chaîne FR/EN, expression cron « 0 9 * * * », ou objet { kind, … })' };
}

// P5.3 — room gateway d'origine du run : VCW_RUN_SESSION → ligne sessions (colonne gateway) →
// chatId via data/gateway.json (chats[<chatId>].sessionId === VCW_RUN_SESSION) ; repli env
// VCW_RUN_SOURCE='gateway:<pf>:<chatId>' + VCW_RUN_CHAT. Retourne { platform, chatId } ou null.
async function originGatewayRoom() {
  await initSessionsStore();
  let platform = '';
  let chatId = RUN_CHAT_RAW;
  if (SESSIONS_MODE === 'db' && STATE_DB && RUN_SESSION) {
    try {
      const row = STATE_DB.prepare('SELECT gateway FROM sessions WHERE id = ?').get(RUN_SESSION);
      if (row && typeof row.gateway === 'string' && RE_RUN_PLATFORM.test(row.gateway)) platform = row.gateway;
    } catch { /* repli env */ }
  }
  if (!platform) {
    const src = runSource();
    if (src.kind === 'gateway' && RE_RUN_PLATFORM.test(src.platform)) platform = src.platform;
  }
  if (platform && !chatId && RUN_SESSION) {
    try {
      const gw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'gateway.json'), 'utf8'));
      const chats = gw && gw[platform] && typeof gw[platform].chats === 'object' && !Array.isArray(gw[platform].chats) ? gw[platform].chats : null;
      if (chats) {
        for (const [rid, m] of Object.entries(chats)) {
          if (m && m.sessionId === RUN_SESSION && RE_ID.test(rid)) { chatId = rid; break; }
        }
      }
    } catch { /* gateway.json absent/illisible → repli env ci-dessous */ }
  }
  if (platform && chatId && RE_RUN_PLATFORM.test(platform) && RE_ID.test(chatId)) return { platform, chatId };
  const src = runSource();
  if (src.kind === 'gateway' && src.platform && src.chatId) return { platform: src.platform, chatId: src.chatId };
  return null;
}

// P5.3 — le run courant est-il une session cron ? env VCW_RUN_SOURCE='cron:<jobId>' OU ligne
// sessions avec cron_job_id renseigné (VCW_RUN_SESSION).
async function isCronRun() {
  if (runSource().kind === 'cron') return true;
  await initSessionsStore();
  if (SESSIONS_MODE === 'db' && STATE_DB && RUN_SESSION) {
    try {
      const row = STATE_DB.prepare('SELECT cron_job_id AS cronJobId FROM sessions WHERE id = ?').get(RUN_SESSION);
      if (row && row.cronJobId) return true;
    } catch { /* ignore */ }
  }
  return false;
}

// settings.v9.cron.allowAgentScheduling (lu à chaque appel depuis data/settings.json — à chaud)
function allowAgentScheduling() {
  const v9 = readSettingsV9();
  const c = v9 && typeof v9.cron === 'object' && !Array.isArray(v9.cron) ? v9.cron : null;
  return !!(c && c.allowAgentScheduling === true);
}

// Valide le prompt d'un job cron (longueur + anti-injection light P4.3). Retourne null si OK,
// sinon le message d'erreur.
function validateCronPrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return 'prompt requis (chaîne non vide)';
  if (prompt.length > CRON_MAX_PROMPT) return `prompt trop long (> ${CRON_MAX_PROMPT} car.)`;
  try {
    validateEntryContent(prompt); // mêmes motifs que la mémoire (injection, secrets, invisibles)
  } catch (e) {
    return `prompt rejeté (anti-injection) : ${String((e && e.message) || e).slice(0, 200)}`;
  }
  return null;
}

// Résout la delivery d'un job créé depuis le chat : args.delivery explicite (validé) ou défaut =
// room d'origine gateway, sinon session courante. Retourne { delivery } ou { error }.
async function resolveCronDelivery(args) {
  if (args && args.delivery !== undefined && args.delivery !== null && args.delivery !== '') {
    let d;
    try {
      d = validateDelivery(args.delivery); // core/cron.js (whitelist plateformes, chatId RE_ID)
    } catch (e) {
      return { error: `delivery invalide : ${String((e && e.message) || e)}` };
    }
    if (d.type === 'session' && d.sessionId) {
      await initSessionsStore();
      const known = SESSIONS_MODE === 'db' && STATE_DB
        ? STATE_DB.prepare('SELECT id FROM sessions WHERE id = ?').get(d.sessionId)
        : null;
      if (!known) return { error: `delivery.sessionId inconnu : ${d.sessionId}` };
    }
    return { delivery: d };
  }
  const room = await originGatewayRoom();
  if (room) return { delivery: { type: 'gateway', platform: room.platform, chatId: room.chatId } };
  return { delivery: { type: 'session', sessionId: RUN_SESSION || null } };
}

function fmtScheduleText(s) {
  if (!s) return '(invalide)';
  if (s.kind === 'once') return `ponctuel runAt=${new Date(s.runAt).toISOString()}`;
  if (s.kind === 'interval') return `toutes les ${s.everySec} s`;
  return `cron « ${s.expr} »`;
}

function fmtDeliveryText(d) {
  if (!d) return 'session (auto)';
  if (d.type === 'gateway') return `room ${d.platform}:${d.chatId}`;
  return `session ${d.sessionId || '(auto)'}`;
}

async function nativeCronCreate(args) {
  // P5.3 — interdit depuis une session cron (pas de jobs qui créent des jobs), sauf réglage explicite
  if (await isCronRun() && !allowAgentScheduling()) {
    return {
      isError: true,
      text: `vcw_cron_create refusé : ce run est une session cron (${RUN_SOURCE_RAW || 'cron_job_id posé sur la session'}) — un job cron ne peut pas planifier d'autres jobs (anti-récursion). Réglage explicite possible : settings.v9.cron.allowAgentScheduling=true`,
    };
  }
  const name = String((args && args.name) || '').trim();
  if (!RE_JOB_NAME.test(name)) return { isError: true, text: 'name invalide (1..80 car., lettres/chiffres/_/espace/.-)' };
  const promptErr = validateCronPrompt(String((args && args.prompt) || ''));
  if (promptErr) return { isError: true, text: promptErr };
  const prompt = String(args.prompt);
  const sched = normalizeScheduleArg(args && args.schedule);
  if (sched.error) return { isError: true, text: `schedule invalide : ${sched.error}` };
  let tz = null;
  if (args && args.timezone !== undefined && args.timezone !== null && args.timezone !== '') {
    try { tz = validateTimezone(String(args.timezone)); } catch (e) { return { isError: true, text: `timezone invalide : ${String((e && e.message) || e)}` }; }
  }
  const del = await resolveCronDelivery(args);
  if (del.error) return { isError: true, text: del.error };
  // P5.5 — budget du job (verify-p5 F2) : maxPrice/maxTokens acceptés ici aussi (comme POST /api/cron)
  for (const k of ['maxPrice', 'maxTokens']) {
    const v = args && args[k];
    if (v !== undefined && v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      return { isError: true, text: `${k} invalide (nombre fini >= 0 ou null)` };
    }
  }
  const jb = sanitizeJobBudget({ maxPrice: args && args.maxPrice, maxTokens: args && args.maxTokens });
  const enabled = args && args.enabled !== undefined ? Boolean(args.enabled) : true;
  return mutateCron(() => {
    const jobs = loadCronJobs();
    if (jobs.length >= CRON_MAX_JOBS) return { isError: true, text: `trop de jobs cron (max ${CRON_MAX_JOBS})` };
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const job = {
      id: randomUUID(),
      name,
      prompt,
      schedule: scheduleForStore(sched.schedule),
      sessionId: null,
      deliver: null, // §24 legacy — la livraison v9 passe par `delivery`
      delivery: del.delivery,
      freshSession: true, // F16/B13
      timezone: tz,
      maxPrice: jb && jb.maxPrice !== undefined ? jb.maxPrice : null, // P5.5 — budget du job
      maxTokens: jb && jb.maxTokens !== undefined ? jb.maxTokens : null,
      enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
      nextRunAt: enabled ? nextRunFor(sched.schedule, now, tz) : null,
      lastRunAt: null,
      lastRunId: null,
      lastStatus: null,
      lastError: null,
      runCount: 0,
      history: [],
    };
    jobs.push(job);
    saveCronJobs(jobs);
    // audit-like sur stderr : ids uniquement, JAMAIS le prompt
    log(`vcw_cron_create: job ${job.id} « ${name} » créé (delivery=${fmtDeliveryText(del.delivery)}, schedule=${fmtScheduleText(sched.schedule)})`);
    return {
      text:
        `Job cron créé : id=${job.id} « ${name} »\n` +
        `schedule : ${fmtScheduleText(sched.schedule)}\n` +
        `prochaine exécution : ${job.nextRunAt ? new Date(job.nextRunAt).toISOString() : '— (désactivé)'}\n` +
        `livraison : ${fmtDeliveryText(del.delivery)}\n` +
        `enabled : ${job.enabled}`,
    };
  });
}

async function nativeCronUpdate(args) {
  if (await isCronRun() && !allowAgentScheduling()) {
    return { isError: true, text: 'vcw_cron_update refusé depuis une session cron (sauf settings.v9.cron.allowAgentScheduling=true)' };
  }
  const id = String((args && args.id) || '').trim();
  if (!RE_ID.test(id)) return { isError: true, text: 'id invalide (^[A-Za-z0-9_-]{1,64}$)' };
  return mutateCron(() => {
    const jobs = loadCronJobs();
    const job = jobs.find((j) => j && j.id === id);
    if (!job) return { isError: true, text: `job « ${id} » introuvable` };
    if (args.name !== undefined) {
      const name = String(args.name).trim();
      if (!RE_JOB_NAME.test(name)) return { isError: true, text: 'name invalide (1..80 car., lettres/chiffres/_/espace/.-)' };
      job.name = name;
    }
    if (args.prompt !== undefined) {
      const promptErr = validateCronPrompt(String(args.prompt));
      if (promptErr) return { isError: true, text: promptErr };
      job.prompt = String(args.prompt);
    }
    if (args.schedule !== undefined) {
      const sched = normalizeScheduleArg(args.schedule);
      if (sched.error) return { isError: true, text: `schedule invalide : ${sched.error}` };
      job.schedule = scheduleForStore(sched.schedule);
    }
    if (args.timezone !== undefined) {
      if (args.timezone === null || args.timezone === '') job.timezone = null;
      else {
        try { job.timezone = validateTimezone(String(args.timezone)); } catch (e) { return { isError: true, text: `timezone invalide : ${String((e && e.message) || e)}` }; }
      }
    }
    if (args.delivery !== undefined) {
      if (args.delivery === null || args.delivery === '') job.delivery = { type: 'session', sessionId: null };
      else {
        let d;
        try { d = validateDelivery(args.delivery); } catch (e) { return { isError: true, text: `delivery invalide : ${String((e && e.message) || e)}` }; }
        job.delivery = d;
      }
    }
    if (args.enabled !== undefined) job.enabled = Boolean(args.enabled);
    // P5.5 — budget du job (verify-p5 F2) : maxPrice/maxTokens modifiables ici aussi
    for (const k of ['maxPrice', 'maxTokens']) {
      const v = args[k];
      if (v !== undefined && v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
        return { isError: true, text: `${k} invalide (nombre fini >= 0 ou null pour effacer)` };
      }
    }
    if (args.maxPrice !== undefined) job.maxPrice = args.maxPrice === null ? null : (sanitizeJobBudget({ maxPrice: args.maxPrice }) || {}).maxPrice ?? null;
    if (args.maxTokens !== undefined) job.maxTokens = args.maxTokens === null ? null : (sanitizeJobBudget({ maxTokens: args.maxTokens }) || {}).maxTokens ?? null;
    job.updatedAt = new Date().toISOString();
    try {
      job.nextRunAt = job.enabled ? nextRunFor(parseSchedule(job.schedule), Date.now(), job.timezone || null) : null;
    } catch { job.nextRunAt = null; }
    saveCronJobs(jobs);
    log(`vcw_cron_update: job ${id} mis à jour (enabled=${job.enabled})`);
    return {
      text: `Job ${id} « ${job.name} » mis à jour : schedule=${fmtScheduleText(job.schedule)}, enabled=${job.enabled}, prochaine exécution=${job.nextRunAt ? new Date(job.nextRunAt).toISOString() : '—'}, livraison=${fmtDeliveryText(job.delivery)}`,
    };
  });
}

async function nativeCronPause(args) {
  if (await isCronRun() && !allowAgentScheduling()) {
    return { isError: true, text: 'vcw_cron_pause refusé depuis une session cron (sauf settings.v9.cron.allowAgentScheduling=true)' };
  }
  const id = String((args && args.id) || '').trim();
  if (!RE_ID.test(id)) return { isError: true, text: 'id invalide (^[A-Za-z0-9_-]{1,64}$)' };
  return mutateCron(() => {
    const jobs = loadCronJobs();
    const job = jobs.find((j) => j && j.id === id);
    if (!job) return { isError: true, text: `job « ${id} » introuvable` };
    job.enabled = false;
    job.nextRunAt = null;
    job.updatedAt = new Date().toISOString();
    saveCronJobs(jobs);
    log(`vcw_cron_pause: job ${id} désactivé`);
    return { text: `Job ${id} « ${job.name} » désactivé (pause). Reprendre : vcw_cron_update { id, enabled: true }.` };
  });
}

async function nativeCronRemove(args) {
  if (await isCronRun() && !allowAgentScheduling()) {
    return { isError: true, text: 'vcw_cron_remove refusé depuis une session cron (sauf settings.v9.cron.allowAgentScheduling=true)' };
  }
  const id = String((args && args.id) || '').trim();
  if (!RE_ID.test(id)) return { isError: true, text: 'id invalide (^[A-Za-z0-9_-]{1,64}$)' };
  return mutateCron(() => {
    const jobs = loadCronJobs();
    const i = jobs.findIndex((j) => j && j.id === id);
    if (i < 0) return { isError: true, text: `job « ${id} » introuvable` };
    const [job] = jobs.splice(i, 1);
    saveCronJobs(jobs);
    log(`vcw_cron_remove: job ${id} supprimé`);
    return { text: `Job ${id} « ${job.name} » supprimé.` };
  });
}

/* ================= P5.4 — vcw_send_message : envoi vers une room approuvée =================
 * Le pont (process fils) n'a NI le token serveur NI les tokens bot (denylist env) : il dépose le
 * message dans l'OUTBOX data/gateway-outbox.json (verrou cross-process <fichier>.lock) et le
 * SERVEUR le livre via sendToPlatform (export gateway.js §48.2 — gate de livraison S1d re-vérifié
 * à l'envoi, voir le poller d'outbox dans features/gateway.js).
 * - par défaut, seule la ROOM D'ORIGINE de la session du run est autorisée (même règle que la
 *   delivery cron) ; une autre room exige le réglage explicite settings.v9.sendMessage.allowAnyRoom=true ;
 * - la room doit être approuvée (miroir du gate gateway.js : allowlist H2
 *   VIBECODEWEB_GATEWAY_ALLOWED_CHATS + pairing.json gateApplies/isApproved, pairing désactivé
 *   si VIBECODEWEB_PAIRING=0) → sinon refus explicite ;
 * - plafond de messages PAR RUN (compteur in-memory par runId/session, défaut 10, max 100 ;
 *   réglable settings.v9.sendMessage.maxPerRun) → au-delà isError. */
const OUTBOX_FILE = path.join(DATA_DIR, 'gateway-outbox.json');
const OUTBOX_LOCK = OUTBOX_FILE + '.lock';
const SEND_MAX_PER_RUN = 10;
const SEND_TEXT_MAX = 20_000;
const OUTBOX_MAX_PENDING = 500;
const OUTBOX_KEEP_DONE = 100;
const sendCountByRun = new Map(); // runKey (sessionId | source) → nb d'envois de CE process pont

function loadOutbox() {
  try {
    const raw = JSON.parse(fs.readFileSync(OUTBOX_FILE, 'utf8'));
    const arr = raw && Array.isArray(raw.messages) ? raw.messages : [];
    return { messages: arr.filter((m) => m && typeof m === 'object' && typeof m.id === 'string') };
  } catch {
    return { messages: [] };
  }
}

function saveOutbox(ob) {
  try { fs.mkdirSync(path.dirname(OUTBOX_FILE), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${OUTBOX_FILE}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(ob, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, OUTBOX_FILE);
    try { fs.chmodSync(OUTBOX_FILE, 0o600); } catch { /* ignore */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error(`persistance gateway-outbox.json impossible: ${String((e && e.message) || e).slice(0, 120)}`);
  }
}

function sendMessageSettings() {
  const v9 = readSettingsV9();
  const sm = v9 && typeof v9.sendMessage === 'object' && !Array.isArray(v9.sendMessage) ? v9.sendMessage : null;
  return sm || {};
}

// Gate « room approuvée » côté pont (miroir de deliveryGateDenies, gateway.js, sans le userId) :
// retourne null si OK, sinon la raison du refus.
function roomSendGate(platform, chatId) {
  if (!PAIRING_PLATFORMS.includes(platform)) return 'platform-inconnue';
  // H2 — allowlist VIBECODEWEB_GATEWAY_ALLOWED_CHATS (même parsing CSV « platform:roomId,… »)
  const csv = String(process.env.VIBECODEWEB_GATEWAY_ALLOWED_CHATS || '').trim();
  if (csv) {
    const set = new Set();
    for (const part of csv.split(',')) {
      const e = part.trim();
      if (!e) continue;
      const sep = e.indexOf(':');
      if (sep > 0) set.add(`${e.slice(0, sep).trim().toLowerCase()}:${e.slice(sep + 1).trim()}`);
    }
    if (set.size > 0 && !set.has(`${platform}:${chatId}`)) return 'room-not-allowed';
  }
  // pairing : barrière active sauf VIBECODEWEB_PAIRING=0 (même règle que gateway.js)
  if (String(process.env.VIBECODEWEB_PAIRING || '') !== '0') {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'pairing.json'), 'utf8'));
      const st = normalizePairingState(raw);
      if (gateApplies(st, true) && !isApproved(st, platform, chatId)) return 'not-approved';
    } catch { /* pairing.json absent → barrière non initialisée : on laisse le gate serveur décider à la livraison */ }
  }
  return null;
}

async function nativeSendMessage(args) {
  const text = String((args && args.text) || '');
  if (!text.trim()) return { isError: true, text: 'text requis (chaîne non vide)' };
  if (text.length > SEND_TEXT_MAX) return { isError: true, text: `text trop long (> ${SEND_TEXT_MAX} car.)` };
  const platform = String((args && args.platform) || '').trim().toLowerCase();
  const chatId = String((args && args.chatId) || '').trim();
  const room = await originGatewayRoom();
  let target;
  if (platform || chatId) {
    if (!platform || !chatId) return { isError: true, text: 'platform et chatId sont requis tous les deux (ou aucun : la room d\'origine est utilisée)' };
    if (!RE_RUN_PLATFORM.test(platform)) return { isError: true, text: `platform invalide (${PAIRING_PLATFORMS.join('|')})` };
    if (!RE_ID.test(chatId)) return { isError: true, text: 'chatId invalide (^[A-Za-z0-9_-]{1,64}$)' };
    target = { platform, chatId };
  } else {
    if (!room) {
      return { isError: true, text: 'aucune room d\'origine gateway pour ce run (session web ?) — pour envoyer vers une room explicite, passez platform+chatId (soumis au réglage settings.v9.sendMessage.allowAnyRoom)' };
    }
    target = room;
  }
  const sm = sendMessageSettings();
  const allowAnyRoom = sm.allowAnyRoom === true;
  // limité par défaut à la room d'origine de la session
  const isOrigin = room && target.platform === room.platform && target.chatId === room.chatId;
  if (!isOrigin && !allowAnyRoom) {
    return {
      isError: true,
      text: `envoi refusé : room ${target.platform}:${target.chatId} ≠ room d'origine de cette session${room ? ` (${room.platform}:${room.chatId})` : ' (aucune)'} — une autre room exige le réglage explicite settings.v9.sendMessage.allowAnyRoom=true`,
    };
  }
  // room approuvée ?
  const why = roomSendGate(target.platform, target.chatId);
  if (why) {
    return { isError: true, text: `envoi refusé : room ${target.platform}:${target.chatId} non approuvée (${why}) — approuvez-la d'abord (pairing) ou ajustez l'allowlist VIBECODEWEB_GATEWAY_ALLOWED_CHATS` };
  }
  // plafond de messages par run (compteur in-memory par runKey = session/source de CE pont)
  const max = Number.isInteger(sm.maxPerRun) ? Math.min(100, Math.max(1, sm.maxPerRun)) : SEND_MAX_PER_RUN;
  const runKey = RUN_SESSION || RUN_SOURCE_RAW || 'noctx';
  const n = (sendCountByRun.get(runKey) || 0) + 1;
  if (n > max) return { isError: true, text: `plafond de messages atteint pour ce run (${max} max) — ce ${n}e envoi est refusé` };
  const msg = {
    id: 'gm-' + randomUUID(),
    platform: target.platform,
    chatId: target.chatId,
    text: text.slice(0, SEND_TEXT_MAX),
    sessionId: RUN_SESSION || null,
    source: RUN_SOURCE_RAW || null,
    createdAt: new Date().toISOString(),
    status: 'pending',
    attempts: 0,
  };
  try {
    withLockSync(OUTBOX_LOCK, () => {
      const ob = loadOutbox();
      ob.messages.push(msg);
      // ring buffer : 500 pending max, 100 dernières finalisées conservées
      const pending = ob.messages.filter((m) => m.status === 'pending' || m.status === 'sending');
      const done = ob.messages.filter((m) => m.status !== 'pending' && m.status !== 'sending');
      ob.messages = [...pending.slice(-OUTBOX_MAX_PENDING), ...done.slice(-OUTBOX_KEEP_DONE)];
      saveOutbox(ob);
    });
  } catch (e) {
    return { isError: true, text: `envoi impossible (outbox indisponible) : ${String((e && e.message) || e).slice(0, 160)}` };
  }
  sendCountByRun.set(runKey, n);
  // stderr : ids + room uniquement, JAMAIS le contenu du message
  log(`vcw_send_message: ${msg.id} enfilé vers ${target.platform}:${target.chatId} (run ${runKey}, ${n}/${max})`);
  return {
    text: `Message mis en file pour livraison vers ${target.platform}:${target.chatId} (id=${msg.id}, ${n}/${max} pour ce run) — le serveur le livre via sendToPlatform (gate de livraison re-vérifié à l'envoi).`,
  };
}

/* ================= Kanban façon Hermes (data/kanban.json) =================
 * L'agent pilote lui-même le tableau de tâches : lister, prendre la prochaine tâche (next),
 * la claim, la déplacer de statut, en créer. Écriture atomique 0600 (même fichier que l'API web
 * /api/kanban — dernier écrivain gagne, format partagé). */
const KANBAN_FILE = path.join(DATA_DIR, 'kanban.json');
const KANBAN_STATUSES = ['todo', 'in_progress', 'blocked', 'done'];
const RE_KID = /^[A-Za-z0-9_-]{1,64}$/;
// M9 — même fichier lock que l'API web (src/features/kanban.js) : chaque read-modify-write de
// kanban.json (load + mutation + save) s'exécute en exclusion mutuelle cross-process, sinon une
// écriture web entre notre load et notre save serait perdue (ou l'inverse).
const KANBAN_LOCK = KANBAN_FILE + '.lock';
function mutateKanban(fn) {
  return withLockSync(KANBAN_LOCK, fn);
}

function loadKanban() {
  try {
    const raw = JSON.parse(fs.readFileSync(KANBAN_FILE, 'utf8'));
    return {
      boards: Array.isArray(raw.boards) ? raw.boards.filter((b) => b && typeof b === 'object') : [],
      tasks: Array.isArray(raw.tasks) ? raw.tasks.filter((t) => t && typeof t === 'object') : [],
    };
  } catch {
    return { boards: [], tasks: [] };
  }
}

function saveKanban(data) {
  const tmp = `${KANBAN_FILE}.tmp-${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, KANBAN_FILE);
  try { fs.chmodSync(KANBAN_FILE, 0o600); } catch { /* ignore */ }
}

function kanbanBoardName(data, boardId) {
  const b = data.boards.find((x) => x && x.id === boardId);
  return b ? b.name : boardId;
}

function kanbanTaskLine(data, t) {
  const b = data.boards.find((x) => x && x.id === t.boardId);
  return `- [${t.status}] ${t.title} — id=${t.id} — board=${b ? b.name : t.boardId}${t.assignee ? ` — assignee=${t.assignee}` : ''} — créée ${t.createdAt || ''}`;
}

function nativeKanbanList(args) {
  const data = loadKanban();
  let tasks = data.tasks;
  const boardId = String((args && args.boardId) || '');
  const status = String((args && args.status) || '');
  if (boardId) tasks = tasks.filter((t) => t.boardId === boardId);
  if (status) {
    if (!KANBAN_STATUSES.includes(status)) return { isError: true, text: `status invalide (${KANBAN_STATUSES.join('|')})` };
    tasks = tasks.filter((t) => t.status === status);
  }
  if (!tasks.length) return { text: 'Aucune tâche.' };
  const boards = data.boards.map((b) => `- board ${b.name} (id=${b.id})`).join('\n');
  return { text: `Boards :\n${boards}\n\nTâches (${tasks.length}) :\n${tasks.map((t) => kanbanTaskLine(data, t)).join('\n')}` };
}

function nativeKanbanNext(args) {
  const data = loadKanban();
  const boardId = String((args && args.boardId) || '');
  let tasks = data.tasks.filter((t) => t.status === 'todo');
  if (boardId) tasks = tasks.filter((t) => t.boardId === boardId);
  if (!tasks.length) return { text: 'Aucune tâche « todo » en attente.' };
  tasks.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const t = tasks[0];
  return {
    text:
      `Prochaine tâche (${tasks.length} en attente) :\n\n` +
      `id: ${t.id}\nboard: ${kanbanBoardName(data, t.boardId)}\ntitre: ${t.title}\nstatut: ${t.status}\n` +
      `assignee: ${t.assignee || '(personne)'}\ncréée: ${t.createdAt}\n\ndescription:\n${String(t.description || '(vide)').slice(0, 4000)}`,
  };
}

function nativeKanbanAdd(args) {
  return mutateKanban(() => {
  const data = loadKanban();
  const title = String((args && args.title) || '').trim();
  if (!title || title.length > 200) return { isError: true, text: 'title requis (1..200 car.)' };
  const description = String((args && args.description) || '');
  if (description.length > 20000) return { isError: true, text: 'description trop longue (> 20000 car.)' };
  if (data.tasks.length >= 2000) return { isError: true, text: 'trop de tâches (max 2000)' };
  let board = null;
  const boardId = String((args && args.boardId) || '');
  if (boardId) {
    if (!RE_KID.test(boardId)) return { isError: true, text: 'boardId invalide' };
    board = data.boards.find((b) => b && b.id === boardId);
    if (!board) return { isError: true, text: `board « ${boardId} » inconnu` };
  } else {
    board = data.boards[0];
    if (!board) return { isError: true, text: 'aucun board (créez-en un via l’API web /api/kanban/boards)' };
  }
  const assignee = String((args && args.assignee) || '').trim();
  if (assignee && !RE_KID.test(assignee)) return { isError: true, text: 'assignee invalide' };
  const now = new Date().toISOString();
  const task = {
    id: randomUUID(),
    boardId: board.id,
    title: title.slice(0, 200),
    description,
    status: 'todo',
    assignee: assignee || null,
    createdAt: now,
    updatedAt: now,
    history: [{ ts: now, field: 'status', from: null, to: 'todo', by: 'agent' }],
  };
  data.tasks.push(task);
  saveKanban(data);
  return { text: `Tâche créée : ${task.title} (id=${task.id}, board=${board.name}, statut=todo)` };
  });
}

function kanbanFindTask(data, taskId) {
  const id = String(taskId || '');
  if (!RE_KID.test(id)) return { error: 'taskId invalide (^[A-Za-z0-9_-]{1,64}$)' };
  const t = data.tasks.find((x) => x && x.id === id);
  if (!t) return { error: `tâche « ${id} » inconnue` };
  return { task: t };
}

function nativeKanbanClaim(args) {
  return mutateKanban(() => {
  const data = loadKanban();
  const { task, error } = kanbanFindTask(data, args && args.taskId);
  if (error) return { isError: true, text: error };
  const assignee = String((args && args.assignee) || '').trim();
  if (!assignee || !RE_KID.test(assignee)) return { isError: true, text: 'assignee requis (^[A-Za-z0-9_-]{1,64}$)' };
  const from = task.status;
  task.status = 'in_progress';
  task.assignee = assignee;
  task.claimedAt = new Date().toISOString();
  task.updatedAt = new Date().toISOString();
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ ts: new Date().toISOString(), field: 'status', from, to: 'in_progress', by: assignee });
  task.history.push({ ts: new Date().toISOString(), field: 'assignee', from: null, to: assignee, by: assignee });
  saveKanban(data);
  return { text: `Tâche claim : « ${task.title} » (id=${task.id}) → in_progress, assignee=${assignee}` };
  });
}

function nativeKanbanMove(args) {
  return mutateKanban(() => {
  const data = loadKanban();
  const { task, error } = kanbanFindTask(data, args && args.taskId);
  if (error) return { isError: true, text: error };
  const to = String((args && args.status) || '');
  if (!KANBAN_STATUSES.includes(to)) return { isError: true, text: `status invalide (${KANBAN_STATUSES.join('|')})` };
  const note = String((args && args.note) || '').trim().slice(0, 2000);
  const from = task.status;
  if (from === to && !note) return { text: `Tâche « ${task.title} » déjà en ${to}.` };
  task.status = to;
  if (to === 'done') task.completedAt = new Date().toISOString();
  if (to !== 'done') task.completedAt = null;
  task.updatedAt = new Date().toISOString();
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ ts: new Date().toISOString(), field: 'status', from, to, by: 'agent' });
  if (note) task.history.push({ ts: new Date().toISOString(), field: 'note', from: null, to: note, by: 'agent' });
  saveKanban(data);
  return { text: `Tâche « ${task.title} » (id=${task.id}) : ${from} → ${to}${note ? ` — note: ${note.slice(0, 200)}` : ''}` };
  });
}

function nativeKanbanRead(args) {
  const data = loadKanban();
  const { task, error } = kanbanFindTask(data, args && args.taskId);
  if (error) return { isError: true, text: error };
  const hist = (task.history || []).map((h) => `  - ${h.ts} ${h.field}: ${h.from ?? '—'} → ${h.to ?? '—'} (par ${h.by || 'api'})`).join('\n');
  return {
    text:
      `Tâche ${task.id}\nboard: ${kanbanBoardName(data, task.boardId)}\ntitre: ${task.title}\nstatut: ${task.status}\n` +
      `assignee: ${task.assignee || '(personne)'}\ncréée: ${task.createdAt}\nmaj: ${task.updatedAt}\n\ndescription:\n${String(task.description || '(vide)').slice(0, 4000)}\n\nhistorique:\n${hist || '  (vide)'}`,
  };
}

/* vcw_delegate : délègue une sous-tâche à un run vibe ISOLÉ et retourne sa réponse finale —
 * façon Hermes « delegate ». F15/B12 :
 *   (a) workdir du PARENT : si VCW_RUN_WORKDIR est posé (contexte de run), le sous-run travaille
 *       DANS le workdir du parent — `--workdir <parent>` (le pont n'y écrit JAMAIS : lecture
 *       seule, les artefacts du sous-run vont dans le tmp via --output-dir), ou `vibe --worktree`
 *       (worktree git isolé sous $VIBE_HOME/worktrees, checkout parent intact) quand le workdir
 *       est un dépôt git ; hors contexte de run → workdir temporaire historique `vcw-delegate-*` ;
 *   (b) la réponse finale est extraite via entryText (gère `text` ET `content`, string ou blocs) ;
 *   (c) l'exécution sort de la file sérialisée du pont (main() : ASYNC_NATIVE_TOOLS) — les autres
 *       outils répondent pendant la délégation (jusqu'à 300 s) ;
 *   (d) le sous-run est enregistré comme SESSION ENFANT dans state.db (source « delegate »,
 *       parentSessionId = VCW_RUN_SESSION) avec son transcript → visible dans l'UI.
 * spawn en args tableau (jamais de shell), env assaini (+ VCW_RUN_SESSION / VCW_RUN_WORKDIR posés
 * pour le fils, afin que le pont MCP du sous-run hérite du même contexte de run), timeout
 * VIBECODEWEB_DELEGATE_TIMEOUT_SEC (défaut 300 s) puis SIGKILL, tmp nettoyé en finally.
 * La tâche n'est jamais logguée (longueur seulement). */
const DELEGATE_APPROVALS = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];

/* F15/B12(d) — enregistre la session enfant d'une délégation dans state.db (mode 'db' uniquement ;
 * json-fallback / db-error → null : la délégation continue, juste sans session visible).
 * Jamais bloquant : une erreur d'enregistrement ne tue pas la délégation. */
function createDelegateSession({ agent, model, maxTurns }) {
  if (SESSIONS_MODE !== 'db' || !STATE_DB) return null;
  try {
    const id = randomUUID();
    const now = new Date().toISOString();
    const s = {
      id,
      // titre sans contenu de la tâche (jamais logguée) : « delegate · <agent|profil> »
      title: ('delegate' + (agent || RUN_PROFILE ? ' · ' + (agent || RUN_PROFILE) : '')).slice(0, 120),
      titleAuto: false,
      kind: 'vibe',
      profile: RUN_PROFILE || agent || null,
      workdir: RUN_WORKDIR || null,
      model: model || null,
      agent: agent || '',
      source: 'delegate', // colonne source : session « delegate » (visible en web, hors périmètre run)
      createdAt: now,
      updatedAt: now,
      activeRunId: 'delegate-' + id,
      vibeSessionId: null,
      parentSessionId: RUN_SESSION || null, // pas de colonne dédiée → meta JSON
      delegate: { parentSessionId: RUN_SESSION || null, agent: agent || null, model: model || null, maxTurns, workdir: RUN_WORKDIR || null, startedAt: now },
    };
    STATE_DB.prepare(SESSION_INSERT_SQL).run(...sessionInsertArgs(s));
    return { id, startedAt: now };
  } catch (e) {
    log('vcw_delegate: session enfant non enregistrée:', String((e && e.message) || e).slice(0, 160));
    return null;
  }
}

/* F15/B12(d) — clôture la session enfant à la fin du sous-run : transcript dans entries +
 * active_run_id remis à null. Tout ou rien (tx), jamais bloquant. */
function finishDelegateSession(child, entries) {
  if (!child || SESSIONS_MODE !== 'db' || !STATE_DB) return;
  try {
    STATE_DB.tx((tx) => {
      const insE = tx.prepare('INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)');
      let seq = 1;
      for (const e of entries.slice(-2000)) { // plafond anti-fuite mémoire
        insE.run(
          child.id,
          seq++,
          e && e.id != null ? String(e.id) : randomUUID(), // entry_id NOT NULL (migration v2)
          e && e.runId != null ? String(e.runId) : null,
          e && e.role != null ? String(e.role) : null,
          e && e.type != null ? String(e.type) : null,
          entryText(e) || null,
          e && e.ts != null ? e.ts : Date.now(),
          JSON.stringify(e)
        );
      }
      tx.prepare('UPDATE sessions SET active_run_id = NULL, updated_at = ? WHERE id = ?').run(new Date().toISOString(), child.id);
    });
  } catch (e) {
    log('vcw_delegate: clôture de la session enfant échouée:', String((e && e.message) || e).slice(0, 160));
  }
}

async function nativeDelegate(args) {
  const task = String((args && args.task) || '').trim();
  if (!task || task.length > 20_000) {
    return { isError: true, text: 'task requis (1..20000 car.)' };
  }
  const agent = String((args && args.agent) || '').trim();
  if (agent && !RE_ID.test(agent)) {
    return { isError: true, text: 'agent invalide (^[A-Za-z0-9_-]{1,64}$)' };
  }
  // F6 (S6b) — en contexte de run, la délégation est scopée à l'agent/profil actif du run :
  // un agent différent de VCW_RUN_PROFILE est refusé explicitement (pas de sous-agent
  // cross-profils depuis un chat/cron/système/équipe)
  if (HAS_RUN_CTX && agent && agent !== RUN_PROFILE) {
    return {
      isError: true,
      text: `délégation vers l'agent « ${agent} » refusée : en contexte de run (source « ${RUN_SOURCE_RAW} »), seul l'agent actif du run (« ${RUN_PROFILE || 'aucun'} ») est autorisé — F6/S6`,
    };
  }
  const model = String((args && args.model) || '').trim();
  if (model && model.length > 100) {
    return { isError: true, text: 'model invalide (> 100 car.)' };
  }
  let maxTurns = Number.parseInt(String((args && args.maxTurns) || ''), 10);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) maxTurns = 25;
  if (maxTurns > 100) maxTurns = 100;
  const approval = String(process.env.VIBECODEWEB_DELEGATE_APPROVAL || 'smart-approve');
  if (!DELEGATE_APPROVALS.includes(approval)) {
    return { isError: true, text: `VIBECODEWEB_DELEGATE_APPROVAL invalide (${DELEGATE_APPROVALS.join('|')})` };
  }
  const timeoutSec = Number.parseInt(process.env.VIBECODEWEB_DELEGATE_TIMEOUT_SEC || '300', 10);
  const timeoutMs = (Number.isInteger(timeoutSec) && timeoutSec >= 10 && timeoutSec <= 3600 ? timeoutSec : 300) * 1000;

  // F15/B12(d) — session enfant « delegate » dans state.db (si le pont est en mode db)
  await initSessionsStore();
  const child = createDelegateSession({ agent, model, maxTurns });

  return new Promise((resolve) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-delegate-'));
    const vibeBin = process.env.VIBECODEWEB_VIBE_BIN || 'vibe';
    // F15/B12(a) — workdir du parent si contexte de run, sinon tmp historique. Si le workdir
    // parent est un dépôt git → `vibe --worktree` (worktree isolé ; le checkout parent est
    // lu mais jamais modifié par le sous-run).
    const useParent = RUN_WORKDIR !== '';
    const isGitRepo = useParent && fs.existsSync(path.join(RUN_WORKDIR, '.git'));
    const runArgs = [];
    if (useParent && isGitRepo) runArgs.push('--worktree');
    else runArgs.push('--workdir', useParent ? RUN_WORKDIR : tmp);
    runArgs.push(
      '-p', task,
      '--output', 'streaming',
      '--max-turns', String(maxTurns),
      '--approval-policy', approval,
      '--output-dir', path.join(tmp, 'runs') // artefacts du sous-run dans le tmp, JAMAIS dans le workdir parent
    );
    if (model) runArgs.push('--model', model);
    if (agent) runArgs.push('--agent', agent);

    // env fils : assaini + contexte du run transmis au sous-run (son pont MCP hérite du même
    // scoping F6) + VCW_RUN_SESSION = session enfant (délégations imbriquées) + VCW_RUN_WORKDIR
    const childEnv = sanitizedChildEnv();
    if (child) childEnv.VCW_RUN_SESSION = child.id;
    if (useParent) childEnv.VCW_RUN_WORKDIR = RUN_WORKDIR;

    const cleanup = () => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    };

    let proc;
    try {
      proc = spawn(vibeBin, runArgs, {
        env: childEnv,
        ...(useParent ? { cwd: RUN_WORKDIR } : {}), // --worktree : vibe détecte le dépôt depuis le cwd
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      cleanup();
      resolve({ isError: true, text: 'spawn vibe impossible: ' + String(e.message).slice(0, 120) });
      return;
    }
    let pending = '';
    let stderrBuf = '';
    const entries = [];
    let lastVibeSid = '';
    proc.stdout.on('data', (d) => {
      pending += d.toString('utf8');
      let i;
      while ((i = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, i).trim();
        pending = pending.slice(i + 1);
        if (!line) continue;
        let e;
        try { e = JSON.parse(line); } catch { /* ligne non JSON ignorée */ continue; }
        entries.push(e);
        // F15/B12(d) — vibeSessionId du sous-run retenu sur la session enfant (id validé, jamais un chemin)
        if (child && e && typeof e.sessionId === 'string' && RE_RUN_ID.test(e.sessionId) && e.sessionId !== lastVibeSid) {
          lastVibeSid = e.sessionId;
          try {
            STATE_DB.prepare('UPDATE sessions SET vibe_session_id = ?, updated_at = ? WHERE id = ?')
              .run(e.sessionId, new Date().toISOString(), child.id);
          } catch { /* ignore */ }
        }
      }
    });
    proc.stderr.on('data', (d) => { if (stderrBuf.length < 8000) stderrBuf += d.toString('utf8'); });
    const killer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    if (typeof killer.unref === 'function') killer.unref();
    let done = false; // error + close peuvent tous deux suivre un spawn manqué
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      finishDelegateSession(child, entries); // F15/B12(d) — transcript de la session enfant
      cleanup();
      fn();
    };
    proc.on('error', (e) => {
      finish(() => resolve({ isError: true, text: 'spawn vibe a échoué: ' + String(e.message).slice(0, 120) }));
    });
    proc.on('close', (code) => {
      if (pending.trim()) { // dernière ligne sans \n final : à parser AVANT la clôture de session
        try { entries.push(JSON.parse(pending.trim())); } catch { /* ignore */ }
      }
      finish(() => {
        // F15/B12(b) — dernière réponse assistant via entryText (gère text ET content)
        let last = '';
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (e && e.role === 'assistant') {
            const t = entryText(e);
            if (t.trim()) { last = t; break; }
          }
        }
        if (!last) { // repli : dernière entrée textuelle non user (format sans role)
          for (let i = entries.length - 1; i >= 0; i--) {
            const e = entries[i];
            if (e && e.role !== 'user' && e.role !== 'system') {
              const t = entryText(e);
              if (t.trim()) { last = t; break; }
            }
          }
        }
        const suffix = child ? `\n\n(session enfant « delegate » : ${child.id})` : '';
        if (code === 0 || code === 3) {
          resolve({ text: (last ? last.slice(0, MAX_TEXT) : '(sous-agent terminé sans réponse textuelle)') + suffix });
        } else {
          resolve({
            isError: true,
            text: `sous-agent terminé en erreur (exit ${code})${stderrBuf ? ' — ' + stderrBuf.slice(0, 300) : ''}${suffix}`,
          });
        }
      });
    });
  });
}

/* vcw_sessions_read : lit une session précise (métadonnées + dernières entrées textuelles).
 * vcw_memory_search : recherche plein texte dans la mémoire de tous les profils (memory/*.md). */
async function nativeSessionRead(args) {
  const id = String((args && args.sessionId) || '').trim();
  if (!RE_ID.test(id)) return { isError: true, text: 'sessionId invalide (^[A-Za-z0-9_-]{1,64}$)' };
  let maxEntries = Number.parseInt(String((args && args.maxEntries) || ''), 10);
  if (!Number.isInteger(maxEntries) || maxEntries < 1) maxEntries = 50;
  if (maxEntries > 500) maxEntries = 500;
  await initSessionsStore();
  // P2.2c — fail-closed : state.db existe mais n'a pas pu être ouvert → isError, JAMAIS de
  // lecture de secours sur sessions.json
  if (SESSIONS_MODE === 'db-error') return dbErrorResult('vcw_sessions_read');
  // F6 (S6) — en contexte de run non-web, une session hors du périmètre (autre room / autre job /
  // autre source) est refusée explicitement
  const allowed = await allowedSessionIds();
  if (allowed && !allowed.has(id)) {
    return { isError: true, text: `session « ${id} » hors du périmètre de ce run (source « ${RUN_SOURCE_RAW} » : même room/source uniquement — F6/S6)` };
  }
  if (SESSIONS_MODE === 'db') {
    // P2.9 — read en base : sessions + entries par id (aucun accès à sessions.json)
    const row = STATE_DB.prepare(SESSION_SELECT_SQL).get(id);
    if (!row) return { isError: true, text: `session « ${id} » introuvable` };
    const s = rowToSession(row);
    const total = Number(STATE_DB.prepare('SELECT COUNT(*) AS c FROM entries WHERE session_id = ?').get(id).c) || 0;
    const rows = STATE_DB.prepare('SELECT data FROM entries WHERE session_id = ? ORDER BY seq DESC LIMIT ?').all(id, maxEntries);
    const entries = rows
      .reverse()
      .map((r) => { try { return JSON.parse(r.data); } catch { return null; } })
      .filter(Boolean);
    const lines = entries
      .map((e) => {
        const role = e && e.role ? String(e.role) : String((e && e.type) || 'entry');
        const text = e && typeof e.text === 'string' ? e.text : e && typeof e.content === 'string' ? e.content : '';
        return text ? `[${role}] ${text.slice(0, 500)}` : null;
      })
      .filter(Boolean);
    return {
      text:
        `Session ${s.id} — « ${s.title || '(sans titre)'} » (kind=${s.kind || 'vibe'}, profil=${s.profile || '-'}, workdir=${s.workdir || '-'}, ${total} entrée(s) au total, dernières ${entries.length}) :\n\n` +
        (lines.join('\n') || '(aucune entrée textuelle)'),
    };
  }
  // Fallback (vieux déploiement, state.db absent) — LECTURE SEULE sur sessions.json
  let sessions = [];
  try {
    sessions = loadSessionsJson();
  } catch {
    return { isError: true, text: 'sessions.json illisible' };
  }
  const s = sessions.find((x) => x && x.id === id);
  if (!s) return { isError: true, text: `session « ${id} » introuvable` };
  const entries = (s.entries || []).slice(-maxEntries);
  const lines = entries
    .map((e) => {
      const role = e && e.role ? String(e.role) : String((e && e.type) || 'entry');
      const text = e && typeof e.text === 'string' ? e.text : e && typeof e.content === 'string' ? e.content : '';
      return text ? `[${role}] ${text.slice(0, 500)}` : null;
    })
    .filter(Boolean);
  return {
    text:
      `Session ${s.id} — « ${s.title || '(sans titre)'} » (kind=${s.kind || 'vibe'}, profil=${s.profile || '-'}, workdir=${s.workdir || '-'}, ${(s.entries || []).length} entrée(s) au total, dernières ${entries.length}) :\n\n` +
      (lines.join('\n') || '(aucune entrée textuelle)'),
  };
}

/* vcw_sessions_fork (v8 §31, P2.9) : fork d'une session — nouvelle session, transcript copié,
 * vibeSessionId remis à zéro. P2.9 : écrit DANS data/state.db — insert de la session + copie
 * des entries DANS UNE TRANSACTION (tx() : tout ou rien, retry SQLITE_BUSY géré par db.js), ce
 * qui corrige B1 (le fork n'est plus écrasé par le serveur écrivant en parallèle : WAL
 * multi-process). En fallback (state.db absent, vieux déploiement) → refusé (isError) :
 * lecture seule sur sessions.json, JAMAIS d'écriture JSON. */
async function nativeSessionFork(args) {
  const id = String((args && args.sessionId) || '').trim();
  if (!RE_ID.test(id)) return { isError: true, text: 'sessionId invalide (^[A-Za-z0-9_-]{1,64}$)' };
  const titleArg = args && typeof args.title === 'string' ? args.title.trim().slice(0, 200) : '';
  let maxEntries = Number.parseInt(String((args && args.maxEntries) || ''), 10);
  if (!Number.isInteger(maxEntries) || maxEntries < 0) maxEntries = 5000;
  if (maxEntries > 5000) maxEntries = 5000;
  await initSessionsStore();
  // P2.2c — fail-closed : state.db existe mais n'a pas pu être ouvert → isError (écriture comme
  // lecture), JAMAIS de repli sur sessions.json
  if (SESSIONS_MODE === 'db-error') return dbErrorResult('vcw_sessions_fork');
  // F6 (S6b) — même garde que vcw_sessions_read (allowedSessionIds) : en contexte de run non-web,
  // forker une session hors du périmètre (autre room / autre job / autre source) est refusé
  // explicitement avant toute écriture
  const allowed = await allowedSessionIds();
  if (allowed && !allowed.has(id)) {
    return { isError: true, text: `session « ${id} » hors du périmètre de ce run (source « ${RUN_SOURCE_RAW} » : même room/source uniquement — F6/S6)` };
  }
  if (SESSIONS_MODE !== 'db') {
    // P2.9 — vieux déploiement (state.db absent) : lecture seule, JAMAIS d'écriture JSON
    return {
      isError: true,
      text: `fork refusé : data/state.db est absent (vieux déploiement) — le pont est en lecture seule sur sessions.json et n'écrit jamais de JSON (P2.9) ; démarrez le serveur (qui crée state.db) puis re-essayez`,
    };
  }
  let out;
  try {
    out = STATE_DB.tx((tx) => { // UNE transaction : session + entries copiées, tout ou rien
      const row = tx.prepare(SESSION_SELECT_SQL).get(id);
      if (!row) return { error: `session « ${id} » introuvable` };
      if (allowed && !allowed.has(id)) { // re-vérifié dans la tx (course avec le scoping)
        return { error: `session « ${id} » hors du périmètre de ce run (source « ${RUN_SOURCE_RAW} » : même room/source uniquement — F6/S6)` };
      }
      const src = rowToSession(row);
      const now = new Date().toISOString();
      // P2.res — dernières maxEntries entrées de la source (ordre chrono) SANS charger tout le
      // transcript : SELECT … ORDER BY seq DESC LIMIT ? puis reverse (selectLastEntryRows)
      const srcEntries = selectLastEntryRows(tx, id, maxEntries);
      const forked = {
        id: randomUUID(),
        title: titleArg || `${(src.title || 'session').slice(0, 180)} (fork)`,
        titleAuto: false,
        workdir: src.workdir || HOME_DIR,
        model: src.model || null,
        agent: src.agent || '',
        profile: src.profile || null,
        projectId: src.projectId || null,
        promptId: src.promptId || null,
        mode: src.mode || null,
        approvalPolicy: src.approvalPolicy || null,
        kind: src.kind === 'mistral' ? 'mistral' : 'vibe',
        mistralAgentId: src.kind === 'mistral' ? src.mistralAgentId || null : null,
        vibeSessionId: null, // repart à neuf côté vibe
        createdAt: now,
        updatedAt: now,
        activeRunId: null,
        ...(src.gateway ? { gateway: src.gateway } : {}),
      };
      tx.prepare(SESSION_INSERT_SQL).run(...sessionInsertArgs(forked));
      // copie des entries (entry_id conservés, seq renumérotés 1..n) dans la MÊME tx
      const insE = tx.prepare('INSERT INTO entries (session_id, seq, entry_id, run_id, role, type, text, ts, data) VALUES (?,?,?,?,?,?,?,?,?)');
      let seq = 1;
      for (const r of srcEntries) {
        insE.run(forked.id, seq++, r.entry_id, r.run_id, r.role, r.type, r.text, r.ts, r.data);
      }
      return { forked, copied: srcEntries.length };
    });
  } catch (e) {
    return { isError: true, text: 'fork impossible en base: ' + String((e && e.message) || e).slice(0, 200) };
  }
  if (out.error) return { isError: true, text: out.error };
  return { text: `Session forké : ${out.forked.id} — « ${out.forked.title} » (${out.copied} entrée(s) copiée(s) depuis ${id}).` };
}

function nativeMemorySearch(args) {
  const q = String((args && args.q) || '').trim().toLowerCase();
  if (q.length < 2) return { isError: true, text: 'q requis (>= 2 caractères)' };
  const root = path.join(HOME_DIR, 'profiles');
  let profiles = [];
  try {
    profiles = fs.readdirSync(root).filter((n) => RE_ID.test(n) && fs.statSync(path.join(root, n)).isDirectory());
  } catch {
    return { text: 'Aucun profil (mémoire vide).' };
  }
  // F6 (S6b) — en contexte de run, la boucle sur les profils est restreinte au profil actif du
  // run ([VCW_RUN_PROFILE]) ; sans profil actif, seule la source « web » (admin) garde l'accès
  // complet — toute autre source (gateway/cron/système/équipe…) → aucun profil (fail-closed)
  if (HAS_RUN_CTX) {
    if (RUN_PROFILE) profiles = profiles.filter((n) => n === RUN_PROFILE);
    else if (runSource().kind !== 'web') profiles = [];
  }
  const hits = [];
  for (const name of profiles.sort()) {
    const memDir = path.join(root, name, 'memory');
    let files = [];
    try { files = fs.readdirSync(memDir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      const content = readTextSafe(path.join(memDir, f));
      const lower = content.toLowerCase();
      let i = lower.indexOf(q);
      let count = 0;
      while (i >= 0 && hits.length < 20 && count < 5) {
        hits.push({ profile: name, file: f, snippet: content.slice(Math.max(0, i - 100), i + 200) });
        count++;
        i = lower.indexOf(q, i + 1);
      }
      if (hits.length >= 20) break;
    }
    if (hits.length >= 20) break;
  }
  return {
    text: hits.length
      ? `Mémoire — « ${q} » : ${hits.length} occurrence(s)${hits.length >= 20 ? ' (tronqué)' : ''}\n\n` +
          hits.map((h) => `[${h.profile}/memory/${h.file}]\n${h.snippet}`).join('\n\n')
      : `Aucune occurrence de « ${q} » dans la mémoire des profils.`,
  };
}

// B4 (CONTRACT-FEATURES) — vcw_web_fetch : récupération/analyse de page web en LECTURE SEULE.
// Toute la logique défensive vit dans src/core/webfetch.js (https strict + port 443, allowlist
// WEBFETCH_ALLOWLIST fail-closed, DNS contrôlé via safeLookup + re-controle isBlockedIp AVANT
// connexion, épinglage anti-rebinding, max 3 redirections re-validées à chaque saut, timeout
// global strict, corps plafonné, rate-limit par domaine, User-Agent fixe, aucun identifiant
// envoyé). Ici : validation des arguments, mapping WebFetchError → isError, et log SOBRE
// (domaine + statut + longueurs uniquement — jamais l’URL complète ni le contenu).
async function nativeWebFetch(args) {
  const rawUrl = String((args && args.url) || '').trim();
  if (!rawUrl) return { isError: true, text: 'url requis (https uniquement)' };
  let maxBytes;
  let timeoutMs;
  if (args && args.maxBytes !== undefined && args.maxBytes !== null && args.maxBytes !== '') {
    maxBytes = Number(args.maxBytes);
    if (!Number.isFinite(maxBytes)) return { isError: true, text: 'maxBytes invalide (nombre attendu, ex. 262144)' };
  }
  if (args && args.timeoutMs !== undefined && args.timeoutMs !== null && args.timeoutMs !== '') {
    timeoutMs = Number(args.timeoutMs);
    if (!Number.isFinite(timeoutMs)) return { isError: true, text: 'timeoutMs invalide (nombre attendu, ex. 15000)' };
  }
  try {
    const r = await fetchWebText(rawUrl, { maxBytes, timeoutMs });
    // log sobre : domaine + statut + longueurs. Jamais l’URL (query potentiellement secrète),
    // jamais le contenu.
    let host = '';
    try { host = new URL(r.url).hostname; } catch { /* ignore */ }
    log(`vcw_web_fetch host=${String(host).slice(0, 120)} status=${r.statusCode} bytes=${r.bytesRead} chars=${r.text.length} redirects=${r.redirects}${r.truncated ? ' tronque' : ''}`);
    const head =
      `[HTTP ${r.statusCode}] ${r.url}\n` +
      `(type: ${r.contentType}${r.truncated ? `, corps tronqué à ${r.bytesRead} octets` : ''}${r.redirects ? `, ${r.redirects} redirection(s) suivie(s)` : ''})\n\n`;
    return { text: head + r.text };
  } catch (e) {
    if (e instanceof WebFetchError) {
      return { isError: true, text: `web_fetch refusé [${e.code}] : ${String(e.message).slice(0, 300)}` };
    }
    return { isError: true, text: `web_fetch erreur : ${String((e && e.message) || e).slice(0, 300)}` };
  }
}

const NATIVE_TOOLS = [
  {
    name: 'vcw_sessions_search',
    description: 'Cherche dans l\'historique de tes conversations passées (insensible aux majuscules et aux accents). Plusieurs mots : d\'abord les messages qui contiennent l\'expression exacte, puis ceux qui contiennent tous les mots dans n\'importe quel ordre, et à défaut ceux qui en contiennent au moins un. Renvoie la session, sa date et un extrait ; lis la conversation avec vcw_sessions_read. À utiliser pour retrouver une info discutée précédemment.',
    inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'texte à rechercher (>= 2 caractères)' } }, required: ['q'] },
    run: nativeSessionsSearch,
  },
  {
    name: 'vcw_profile_memory',
    description: 'Lit la mémoire d\'un profil d\'agent (SOUL.md + memory/MEMORY.md + memory/USER.md sous ~/.vibecodeweb/profiles/<nom>/). En contexte de run, name est forcé au profil actif du run ; sans profil actif et source non-web → refusé (fail-closed, F6/S6c).',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'nom du profil' } }, required: ['name'] },
    run: nativeProfileMemory,
  },
  {
    name: 'vcw_profiles_list',
    description: 'Liste les profils d\'agents disponibles sur ce serveur Skiron.',
    inputSchema: { type: 'object', properties: {} },
    run: nativeProfilesList,
  },
  {
    name: 'vcw_memory',
    description: 'Ta mémoire courte : quelques faits essentiels qui te suivent d\'une session à l\'autre (ils te sont montrés au début de chaque nouvelle session). Utilise-la DE TOI-MÊME, sans attendre qu\'on te le demande, dès que tu apprends quelque chose d\'utile pour la suite : une préférence ou une correction de l\'utilisateur, un fait stable sur son environnement (machines, chemins, conventions, outils), une décision, une leçon tirée d\'une erreur. Ne mémorise pas l\'avancement de la tâche en cours, ce qui est déjà dans le code ou les fichiers, ni le contenu des conversations (vcw_sessions_search les retrouve). kind "memory" (défaut) = l\'essentiel à retenir ; kind "user" = ce que tu sais de l\'utilisateur. action "add" (défaut) ajoute une entrée (text) : un fait court et autonome ; les doublons sont refusés. action "patch" corrige une entrée : find (texte unique à remplacer) → replace. action "remove" supprime l\'entrée qui contient le texte unique contains. La place est limitée : si l\'ajout est refusé pour cause de plafond, fusionne (patch) ou supprime (remove) des entrées puis réessaie. Sur certains canaux, l\'écriture est mise en attente de validation par un humain : la réponse te le dit. Le contenu qui ressemble à une injection de consignes ou à un secret (clé, token) est refusé. Pour un contenu long (rapport, veille, procédure), utilise plutôt vcw_notes_add, sans limite de taille globale, et garde ici une ligne qui y renvoie. kind "soul" remplace entièrement ta persona : seulement si l\'utilisateur le demande explicitement.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'patch', 'remove'], description: 'add (défaut) | patch | remove' },
        kind: { type: 'string', enum: MEMORY_KINDS, description: 'memory (défaut, l\'essentiel à retenir) | user (ce que tu sais de l\'utilisateur) | soul (persona, remplacement entier)' },
        text: { type: 'string', description: 'add : l\'entrée à ajouter, un fait court et autonome' },
        find: { type: 'string', description: 'patch : texte à remplacer (doit apparaître une seule fois)' },
        replace: { type: 'string', description: 'patch : nouveau texte (vide = effacer)' },
        contains: { type: 'string', description: 'remove : texte unique contenu dans l\'entrée à supprimer' },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil (le seul modifiable pendant un run)' },
      },
      required: [],
    },
    run: nativeMemory,
  },
  {
    name: 'vcw_memory_write',
    description: 'Ancien nom de vcw_memory action="add" (gardé pour compatibilité) : préfère vcw_memory, qui sait aussi corriger (patch) et supprimer (remove).',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
        content: { type: 'string', description: 'l\'entrée à ajouter (équivaut à vcw_memory action=add text=…)' },
        kind: { type: 'string', enum: MEMORY_KINDS, description: 'document cible : memory (MEMORY.md, défaut) | user (USER.md) | soul (SOUL.md, remplacement)' },
      },
      required: ['content'],
    },
    run: nativeMemoryWrite,
  },
  {
    name: 'vcw_memory_read',
    description: 'Relit ta mémoire telle qu\'elle est sur disque maintenant (y compris ce que tu as écrit pendant cette session) : kind "memory" (défaut, l\'essentiel à retenir), "user" (ce que tu sais de l\'utilisateur) ou "soul" (ta persona). Réponse JSON { profile, kind, content }.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: MEMORY_KINDS, description: 'memory (défaut) | user | soul' },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: [],
    },
    run: nativeMemoryRead,
  },
  {
    name: 'vcw_soul_read',
    description: 'Relit ta persona (SOUL.md). Réponse JSON { profile, content }.',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: [],
    },
    run: nativeSoulRead,
  },
  {
    name: 'vcw_notes_add',
    description: 'Crée une note dans ta base de notes : un espace SANS LIMITE de taille globale, qui persiste d\'une session à l\'autre et que tu retrouves avec vcw_notes_search. Utilise-le DE TOI-MÊME pour tout contenu long ou détaillé qui pourra resservir : rapport, veille, synthèse de recherche, procédure, résultats d\'analyse, décisions argumentées. Donne un titre parlant et des tags (ex. ["veille", "cyber"]) pour la retrouver. Les notes ne te sont pas montrées automatiquement : seule ta mémoire courte (vcw_memory) l\'est, garde-y au besoin une ligne qui renvoie à la note. Les secrets (clés, tokens) sont refusés.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'titre court et parlant (200 car. max)' },
        body: { type: 'string', description: 'contenu complet (markdown ; jusqu\'à ~1 million de caractères par note)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'facultatif : mots-clés pour classer et filtrer' },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: ['title', 'body'],
    },
    run: nativeNotesAdd,
  },
  {
    name: 'vcw_notes_search',
    description: 'Cherche dans ta base de notes (titre, contenu, tags), sans tenir compte des majuscules ni des accents. Tous les mots de q doivent apparaître ; à défaut, renvoie les notes qui en contiennent au moins un, classées par pertinence. Sans q : tes notes les plus récentes. Renvoie id, titre, tags et un extrait ; lis la note entière avec vcw_notes_read. Pense à chercher ici avant de refaire un travail déjà fait.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'mots-clés (vide = notes récentes)' },
        tag: { type: 'string', description: 'facultatif : ne garder que les notes portant ce tag' },
        limit: { type: 'integer', description: `nombre de résultats (défaut 10, max ${NOTES_SEARCH_MAX})` },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: [],
    },
    run: nativeNotesSearch,
  },
  {
    name: 'vcw_notes_read',
    description: 'Lit une note entière par son id (obtenu avec vcw_notes_search).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la note' },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: ['id'],
    },
    run: nativeNotesRead,
  },
  {
    name: 'vcw_notes_update',
    description: 'Modifie une note existante : append ajoute du texte à la fin (pour compléter un suivi), body remplace tout le contenu, title et tags remplacent le titre et les tags. Préfère compléter une note existante plutôt que d\'en créer une en double.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la note' },
        append: { type: 'string', description: 'texte ajouté à la fin' },
        body: { type: 'string', description: 'nouveau contenu complet (remplace)' },
        title: { type: 'string', description: 'nouveau titre' },
        tags: { type: 'array', items: { type: 'string' }, description: 'nouveaux tags (remplacent les anciens)' },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: ['id'],
    },
    run: nativeNotesUpdate,
  },
  {
    name: 'vcw_notes_remove',
    description: 'Supprime une note devenue fausse ou inutile.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id de la note' },
        profile: { type: 'string', description: 'facultatif : par défaut, ton profil' },
      },
      required: ['id'],
    },
    run: nativeNotesRemove,
  },
  {
    name: 'vcw_skills_list',
    description: 'Liste les skills disponibles (~/.vibe/skills, ~/.agents/skills) avec leur description.',
    inputSchema: { type: 'object', properties: {} },
    run: nativeSkillsList,
  },
  {
    name: 'vcw_skills_read',
    description: 'Lit le contenu complet (SKILL.md) d\'une skill par son nom.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'nom de la skill (dossier)' } }, required: ['name'] },
    run: nativeSkillRead,
  },
  {
    name: 'vcw_skill_write',
    description: 'Écrit ou met à jour une skill dans ~/.vibe/skills/<name>/SKILL.md (self-improvement façon Hermes : quand tu formalises une procédure réutilisable, écris-la ici). En contexte de run hors source web, l\'écriture est soumise à validation (P4.5 : file memory_pending, settings.v9 skills.writeApproval, défaut true hors web) — aucune écriture disque tant qu\'un approbateur ne valide (anti-empoisonnement persistant cross-profils — F6/S6). Source web (admin) : écriture directe.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'nom de la skill (dossier, ^[a-z0-9][a-z0-9-]{0,63}$)' },
        description: { type: 'string', description: 'frontmatter description (1 ligne)' },
        content: { type: 'string', description: 'corps markdown de la SKILL.md' },
      },
      required: ['name', 'content'],
    },
    run: nativeSkillWrite,
  },
  {
    name: 'vcw_cron_list',
    description: 'Liste les tâches planifiées (cron) de ce serveur Skiron : planning, prochaine exécution, dernier run, prompt.',
    inputSchema: { type: 'object', properties: {} },
    run: nativeCronList,
  },
  {
    name: 'vcw_cron_create',
    description: 'Crée une tâche planifiée (cron) depuis le chat (P5.3) : le prompt est exécuté périodiquement et le résultat est livré par défaut dans la room d\'origine de cette session. schedule accepte une expression cron (« 0 9 * * * ») ou du langage naturel FR/EN (« tous les jours à 9h », « en semaine à 9h30 », « toutes les 5 min », « dans 30 min » (job ponctuel), « every day at 9am », « weekdays at 9:00 », « every 5 minutes », « in 2 hours »…). Écrit data/cron.json sous verrou cross-process (vu aussi par l\'UI /api/cron). INTERDIT depuis une session cron (pas de jobs qui créent des jobs) sauf settings.v9.cron.allowAgentScheduling=true.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'nom du job (1..80 car.)' },
        prompt: { type: 'string', description: 'prompt exécuté à chaque run (1..20000 car., « {{now}} » = horodatage du run)' },
        schedule: { type: 'string', description: 'planification : expression cron 5 champs OU texte FR/EN (« tous les jours à 9h », « dans 30 min », « every day at 9am »…) — accepte aussi un objet { kind, expr|everySec|runAt }' },
        delivery: { type: 'object', description: 'livraison explicite { type:\'gateway\', platform, chatId } (défaut : room d\'origine de cette session) ou { type:\'session\', sessionId }' },
        timezone: { type: 'string', description: 'fuseau IANA du job (ex. Europe/Paris, défaut = heure du serveur)' },
        enabled: { type: 'boolean', description: 'actif dès la création (défaut true)' },
      },
      required: ['name', 'prompt', 'schedule'],
    },
    run: nativeCronCreate,
  },
  {
    name: 'vcw_cron_update',
    description: 'Met à jour une tâche planifiée (P5.3) : name/prompt/schedule/delivery/timezone/enabled partiels ; recalcule la prochaine exécution. schedule accepte la même forme que vcw_cron_create. Interdit depuis une session cron sauf allowAgentScheduling.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id du job' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        schedule: { type: 'string', description: 'texte FR/EN, expr cron, ou objet { kind, … }' },
        delivery: { type: 'object', description: '{ type:\'gateway\', platform, chatId } | { type:\'session\', sessionId } | null (reset défaut)' },
        timezone: { type: 'string', description: 'fuseau IANA ou null' },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
    },
    run: nativeCronUpdate,
  },
  {
    name: 'vcw_cron_pause',
    description: 'Désactive une tâche planifiée (P5.3) — reprendre avec vcw_cron_update { id, enabled: true }. Interdit depuis une session cron sauf allowAgentScheduling.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'id du job' } }, required: ['id'] },
    run: nativeCronPause,
  },
  {
    name: 'vcw_cron_remove',
    description: 'Supprime une tâche planifiée (P5.3). Interdit depuis une session cron sauf allowAgentScheduling.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'id du job' } }, required: ['id'] },
    run: nativeCronRemove,
  },
  {
    name: 'vcw_send_message',
    description: 'Envoie un message texte vers une room gateway (telegram|discord|slack|whatsapp) approuvée (P5.4) : par défaut UNIQUEMENT la room d\'origine de cette session (autre room → réglage settings.v9.sendMessage.allowAnyRoom=true), room approuvée requise (pairing/allowlist), plafond de 10 messages par run (settings.v9.sendMessage.maxPerRun). La livraison effective est faite par le serveur via sendToPlatform (gate re-vérifié à l\'envoi).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'contenu du message (1..20000 car.)' },
        platform: { type: 'string', description: 'plateforme cible (défaut : celle de la room d\'origine) — requis avec chatId si room explicite' },
        chatId: { type: 'string', description: 'id de la room cible (défaut : room d\'origine de cette session)' },
      },
      required: ['text'],
    },
    run: nativeSendMessage,
  },
  {
    name: 'vcw_kanban_list',
    description: 'Liste les tâches du kanban (façon Hermes) : boards + tâches, filtres optionnels boardId/status.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'id du board (optionnel)' },
        status: { type: 'string', enum: KANBAN_STATUSES, description: 'filtrer par statut (optionnel)' },
      },
    },
    run: nativeKanbanList,
  },
  {
    name: 'vcw_kanban_next',
    description: 'Prochaine tâche « todo » du kanban (la plus ancienne), avec sa description complète. À utiliser pour prendre du travail.',
    inputSchema: { type: 'object', properties: { boardId: { type: 'string', description: 'id du board (optionnel)' } } },
    run: nativeKanbanNext,
  },
  {
    name: 'vcw_kanban_add',
    description: 'Crée une tâche dans le kanban (statut todo).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'titre de la tâche (1..200 car.)' },
        description: { type: 'string', description: 'description détaillée (optionnelle)' },
        boardId: { type: 'string', description: 'id du board (défaut : premier board)' },
        assignee: { type: 'string', description: 'agent/profil assigné (optionnel)' },
      },
      required: ['title'],
    },
    run: nativeKanbanAdd,
  },
  {
    name: 'vcw_kanban_claim',
    description: 'Claim une tâche du kanban : passe en in_progress et assigne à assignee (ex. le nom de ton profil).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'id de la tâche' },
        assignee: { type: 'string', description: 'nom de l’agent qui prend la tâche' },
      },
      required: ['taskId', 'assignee'],
    },
    run: nativeKanbanClaim,
  },
  {
    name: 'vcw_kanban_move',
    description: 'Déplace une tâche du kanban vers un statut (todo|in_progress|blocked|done), avec note optionnelle (ajoutée à l’historique).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'id de la tâche' },
        status: { type: 'string', enum: KANBAN_STATUSES },
        note: { type: 'string', description: 'note de transition (optionnelle, ≤ 2000 car.)' },
      },
      required: ['taskId', 'status'],
    },
    run: nativeKanbanMove,
  },
  {
    name: 'vcw_kanban_read',
    description: 'Détail complet d’une tâche du kanban (description + historique).',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string', description: 'id de la tâche' } }, required: ['taskId'] },
    run: nativeKanbanRead,
  },
  {
    name: 'vcw_delegate',
    description: 'Délègue une sous-tâche à un sous-agent vibe (façon Hermes « delegate ») et retourne sa réponse finale. Le sous-agent travaille dans le workdir de la session courante (VCW_RUN_WORKDIR ; worktree git isolé via `vibe --worktree` si le workdir est un dépôt git), la délégation est enregistrée comme session enfant « delegate » visible dans l’UI (parent_session_id), et elle s’exécute en parallèle des autres outils (non bloquante). En contexte de run, agent doit être le profil actif du run (F6/S6).',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'consigne complète du sous-agent (1..20000 car.)' },
        agent: { type: 'string', description: 'agent vibe optionnel (nom ~/.vibe/agents/<nom>.toml)' },
        model: { type: 'string', description: 'modèle optionnel' },
        maxTurns: { type: 'integer', description: 'max-turns du sous-agent (défaut 25, max 100)' },
      },
      required: ['task'],
    },
    run: nativeDelegate,
  },
  {
    name: 'vcw_sessions_read',
    description: 'Lit une session précise (métadonnées + dernières entrées user/assistant) par son id, depuis data/state.db (P2.9). Complète vcw_sessions_search.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'id de la session' },
        maxEntries: { type: 'integer', description: 'nombre max d’entrées retournées (défaut 50, max 500)' },
      },
      required: ['sessionId'],
    },
    run: nativeSessionRead,
  },
  {
    name: 'vcw_sessions_fork',
    description: 'Fork une session (façon Hermes) : crée une NOUVELLE session avec le transcript copié (vibeSessionId remis à zéro), DANS data/state.db et dans UNE transaction (P2.9). Utile pour explorer une piste sans perdre la conversation en cours. En contexte de run non-web, seule une session du même périmètre (même room/source) peut être forkée (F6/S6). Si state.db est absent (vieux déploiement) → refusé : le pont est alors en lecture seule sur sessions.json et n\'écrit jamais de JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'id de la session à forker' },
        title: { type: 'string', description: 'titre du fork (défaut « <titre> (fork) »)' },
        maxEntries: { type: 'integer', description: 'nb max d’entrées copiées depuis la fin (défaut 5000, max 5000)' },
      },
      required: ['sessionId'],
    },
    run: nativeSessionFork,
  },
  {
    name: 'vcw_memory_search',
    description: 'Recherche plein texte dans la mémoire persistante des profils (~/.vibecodeweb/profiles/*/memory/*.md). En contexte de run, restreint au profil actif du run (F6/S6).',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string', description: 'texte à rechercher (>= 2 caractères)' } },
      required: ['q'],
    },
    run: nativeMemorySearch,
  },
  {
    name: 'vcw_web_fetch',
    description: 'Récupère une page web en LECTURE SEULE et renvoie son texte (HTML converti en texte lisible) — remplace le besoin de navigation automatisée. Contraintes de sécurité appliquées côté serveur (non contournables) : URL https UNIQUEMENT, port 443, domaine devant figurer dans l’allowlist WEBFETCH_ALLOWLIST du serveur (domaine exact ou sous-domaine ; sans allowlist configurée, tout est refusé) ; anti-SSRF : résolution DNS contrôlée, adresses internes/privées/loopback refusées AVANT connexion ; max 3 redirections, re-validées à chaque saut ; timeout global strict ; corps plafonné (maxBytes, défaut 256 Ko, max 1 Mo) ; rate-limit par domaine (défaut 1 requête par seconde et par domaine) ; User-Agent fixe, aucun identifiant jamais envoyé, contenu jamais loggué. Types de contenu : HTML et texte uniquement (images, PDF, binaires refusés). En cas de refus, le message indique le code (scheme_refused, allowlist_refused, allowlist_empty, ssrf_blocked, rate_limited, timeout, http_error…).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL https à lire (port 443 ; le domaine doit être allowlisté côté serveur)' },
        maxBytes: { type: 'integer', description: 'plafond du corps en octets (défaut 262144 = 256 Ko, borné 1024..1048576)' },
        timeoutMs: { type: 'integer', description: 'timeout global en ms, redirections comprises (défaut 15000, borné 1000..60000)' },
      },
      required: ['url'],
    },
    run: nativeWebFetch,
  },
];

// Exporté pour src/features/tools.js (S4 résidu) : denylist des noms réservés à la création/
// édition/import d'un outil custom (un custom ne doit JAMAIS porter le nom nu d'un natif ni le
// préfixe « vcw_ » — sinon shadow du natif via l'alias « vcw_<name> » du pont).
export { NATIVE_TOOLS };

/* ================= Substitution {{param}} ================= */

// S7d/S7e/S7f — note ajoutée à la description des outils type=command dans tools/list pour documenter
// la règle d'exécution auprès de l'agent vibe (whitelist + argv sans shell pour les templates
// avec placeholder ; sh -c réservé aux templates fixes sans placeholder écrits par l'admin).
const COMMAND_RULE_NOTE =
  '[commande : template avec {{param}} exécuté en argv SANS shell — mots simples uniquement ' +
  '(lettres, chiffres, _ @ % + = : , . / - et espaces ; pas de pipes, redirections, quotes, ' +
  'substitutions) ; le programme (1er mot) doit être un mot LITTÉRAL appartenant à l’ALLOWLIST des programmes sûrs ' +
  `(${SAFE_PROGRAMS.join(' ')}) : pas de {{param}} dans le 1er mot, pas de chemin (« ./x », « /x »), pas un ` +
  'interpréteur/relanceur ni outil réseau/écriture (sh, awk, sed, python3.14, tclsh8.6, timeout, env, xargs, find, ' +
  'sudo, sqlite3, git, curl, wget, cp, tar, rsync, ncat, script, flock, sort…) — utilisez un template STATIQUE sans ' +
  'placeholder pour les commandes avancées, ou un outil type:http pour le réseau ; aucun {{param}} dans un mot ' +
  'clé=valeur (git -c core.pager=…, core.fsmonitor=…, ssh -o …) ; toute option littérale dangereuse commençant ' +
  'par « - » est refusée (denylist S7g : -o/--output, --compress-program, --files0-from, --to-command, --exec, ' +
  '-e, -c, -t, --tempdir, --eval, --pager, --editor, --sshCommand, --fsmonitor, … ou tout fragment ' +
  'output/compress/to-command/exec/eval/pager/editor/ssh/fsmonitor/files0-from/temp/command) ; un mot résolu ' +
  'commençant par « schéma: » passe le netguard (tout schéma non http(s) interdit même sans « // » : file:/etc/passwd, ' +
  'data:… ; points finaux du hostname retirés : http://localhost./x bloqué ; IP/host privés ou internes bloqués) ; ' +
  'un mot résolu pointant dans le DATA_DIR est refusé (check lexical, même si le fichier n’existe pas encore) ; ' +
  'un mot résolu commençant par « - » est refusé (sauf allowDashArgs ou nombre négatif) ; template fixe sans ' +
  'placeholder → sh -c (réservé à l’admin authentifié)]';

// RE_PLACEHOLDER + argToString importés de src/core/shellsafe.js (motif unique partagé avec tools.js)

// Substitution « plain » (url, body, headers http) : la valeur est insérée telle quelle.
function substPlain(template, args) {
  return String(template).replace(RE_PLACEHOLDER, (m, key) => argToString(args, key));
}

// Règles S7d+S7e+S7f — WHITELIST + ALLOWLIST + exécution sans shell (remplace la blacklist S7c,
// contournable, puis la denylist de programmes S7e, insuffisante : relecture de 6b00042).
// checkTemplateSafe vit dans src/core/shellsafe.js (source unique, importée ci-dessus, même
// motif de placeholder RE_PLACEHOLDER que src/features/tools.js) et renvoie :
//   - { ok:true, shell:true }  → template SANS placeholder : commande STATIQUE de l'auteur,
//     exécutée via sh -c comme aujourd'hui (aucune valeur substituée) ;
//   - { ok:true, shell:false } → template AVEC placeholder conforme (whitelist de caractères
//     + PREMIER mot littéral de l'ALLOWLIST SAFE_PROGRAMS (S7f), pas de chemin, pas de mot
//     clé=valeur avec placeholder, URL/dataDir OK sur les mots littéraux) : exécuté EN ARGV,
//     SANS SHELL ;
//   - { ok:false, reason }     → RIEN n'est exécuté (isError) — défense en profondeur, même si
//     le template vient d'un tools.json édité à la main.
// En mode argv, buildArgv(tpl, args, { allowDashArgs, dataDir, cwd }) REJOUE tous les checks
// statiques puis résout les placeholders : chaque mot (placeholder remplacé par la valeur brute)
// devient UN élément d'argv ; puis sur chaque MOT RÉSOLU : règle « - » (word.startsWith('-') sur
// le mot final, pas sur la valeur brute — « ls -{{q}} » avec q=l → option -l refusée) sauf
// allowDashArgs ou nombre négatif (isNegativeNumber), S7f règle 3 (mot URL → netguard via
// isBlockedUrl/isBlockedIp) et S7f règle 5 (mot pointant dans le DATA_DIR → refusé).
// Si buildArgv renvoie { ok:false, reason } → on lève → callCommand → isError, RIEN exécuté.
// Retourne un PLAN { shell:boolean, cmd, args } consommé par callCommand :
//   - shell:false → { shell:false, cmd, args } (argv, spawn sans shell) ;
//   - shell:true  → { shell:true, cmd:tpl, args:[] } (sh -c, aucun placeholder donc aucune substitution).
function substShell(template, args, opts) {
  const allowDashArgs = !!(opts && opts.allowDashArgs);
  const tpl = String(template);
  // S7f — dataDir (DATA_DIR) + cwd fils (HOME_DIR) transmis aux règles 3/5 (URL netguard, protection dataDir)
  const ctxOpts = { dataDir: DATA_DIR, cwd: HOME_DIR };
  const chk = checkTemplateSafe(tpl, ctxOpts);
  if (!chk.ok) throw new Error(chk.reason);
  if (chk.shell === false) {
    // S7e/S7f — buildArgv fait TOUS les checks (1er mot littéral de l'ALLOWLIST, pas de clé=valeur
    // avec placeholder, règle « - » sur le mot résolu, URL → netguard, DATA_DIR) et construit
    // l'argv pur ; si !ok → RIEN n'est exécuté
    const built = buildArgv(tpl, args, { allowDashArgs, ...ctxOpts });
    if (!built.ok) throw new Error(built.reason);
    return { shell: false, cmd: built.cmd, args: built.args };
  }
  // pas de placeholder → commande statique de l'auteur, aucune substitution, sh -c comme avant
  return { shell: true, cmd: tpl, args: [] };
}

export { substShell, checkTemplateSafe, isNegativeNumber, buildArgv, argToString, isDangerousProgram, RE_DANGEROUS_PROGRAM, SAFE_PROGRAMS, isSafeProgram, isBlockedUrl, wordHitsDataDir, RE_SCHEME, DANGEROUS_OPTIONS, DANGEROUS_OPTION_FRAGMENTS, isDangerousOption };

const trunc = (s) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + `\n…[tronqué à ${MAX_TEXT} car.]` : s);

/* ================= Exécution type=http ================= */

// SSRF (CWE-918, VULN-01) — les définitions vivent dans src/core/netguard.js (source unique,
// partagée avec la gateway webhooks src/features/gateway.js). Réexport pour compatibilité.
export { isBlockedIp, safeLookup, ipv4ToLong, ipv6ToHextets } from './core/netguard.js';

function callHttp(tool, args) {
  return new Promise((resolve) => {
    let urlStr;
    try {
      urlStr = substPlain(tool.http.url, args);
      const u = new URL(urlStr);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error('protocole non http(s) refusé');
      }
    } catch (e) {
      resolve({ isError: true, text: trunc(`url invalide: ${String(e.message).slice(0, 300)}`) });
      return;
    }
    const u = new URL(urlStr);
    // B4 : une IP littérale peut court-circuiter le lookup custom (Node ne passe pas
    // les littéraux par dns.lookup) → contrôle direct de l'hôte AVANT la requête
    const hostLit = u.hostname.replace(/^\[(.*)\]$/, '$1'); // littéral [IPv6] → IPv6
    if (net.isIP(hostLit) !== 0 && isBlockedIp(hostLit)) {
      resolve({ isError: true, text: trunc(`SSRF bloqué : l'hôte « ${u.hostname.slice(0, 120)} » est une adresse interne non autorisée`) });
      return;
    }
    const method = String(tool.http.method || 'GET').toUpperCase();
    const headers = {};
    for (const [k, v] of Object.entries(tool.http.headers || {})) {
      const raw = String(v);
      // M13 : JAMAIS de substitution {{param}} dans une valeur d'en-tête HTTP — si le
      // template en contient une, l'appel est rejeté (un en-tête ne dépend pas des arguments).
      if (raw.includes('{{')) {
        resolve({
          isError: true,
          text: trunc(`en-tête « ${String(k).slice(0, 60)} » refusé : la substitution {{param}} est interdite dans les valeurs d'en-têtes HTTP`),
        });
        return;
      }
      headers[k] = raw;
    }
    let body;
    if (tool.http.body !== undefined) {
      body = substPlain(String(tool.http.body), args);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
        timeout: TIMEOUT_MS,
        lookup: safeLookup, // CWE-918 : refuse la connexion si le hostname résout vers une IP interne
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          if (size < MAX_CAPTURE) {
            chunks.push(c);
            size += c.length;
          }
        });
        res.on('end', () => {
          const text = trunc(Buffer.concat(chunks).toString('utf8'));
          const status = res.statusCode || 0;
          if (status >= 400) {
            resolve({ isError: true, text: trunc(`HTTP ${status} ${res.statusMessage || ''}\n\n${text}`) });
          } else {
            resolve({ isError: false, text });
          }
        });
        res.on('error', (e) => resolve({ isError: true, text: trunc(`erreur réponse HTTP: ${e.message}`) }));
      }
    );
    req.on('timeout', () => req.destroy(new Error(`timeout ${TIMEOUT_MS} ms dépassé`)));
    req.on('error', (e) => resolve({ isError: true, text: trunc(`erreur HTTP: ${String(e.message).slice(0, 300)}`) }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/* ================= Exécution type=command ================= */

function callCommand(tool, args) {
  return new Promise((resolve) => {
    let plan;
    try {
      // audit S7d+S7e : substShell applique checkTemplateSafe puis buildArgv (qui REJOUE tous
      // les checks : premier mot littéral sans placeholder, pas un programme dangereux
      // RE_DANGEROUS_PROGRAM, pas un chemin ; règle « - » sur le MOT RÉSOLU) et renvoie un PLAN
      // { shell, cmd, args } — s'il refuse ({ ok:false, reason } → throw) → isError, RIEN exécuté
      plan = substShell(tool.command, args, { allowDashArgs: tool.allowDashArgs === true });
    } catch (e) {
      resolve({ isError: true, text: trunc(`appel refusé: ${String((e && e.message) || e).slice(0, 300)}`) });
      return;
    }
    let child;
    try {
      const common = {
        cwd: HOME_DIR,
        // jamais de VIBECODEWEB_TOKEN (ni SHELL*/BASH_ENV/LD_PRELOAD/IFS/NODE_OPTIONS…) dans les
        // commandes exécutées ; S7e — PATH épinglé (anti PATH hijack)
        env: sanitizedChildEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      // S7d/S7e — template AVEC placeholder (shell:false) → exécution EN ARGV, SANS SHELL :
      // spawn(cmd, args, { shell:false }) — les valeurs ne passent JAMAIS par un interpréteur.
      // Template SANS placeholder (shell:true) → commande statique de l'auteur, sh -c comme avant.
      child = plan.shell
        ? spawn('sh', ['-c', plan.cmd], common)
        : spawn(plan.cmd, plan.args, { ...common, shell: false });
    } catch (e) {
      resolve({ isError: true, text: trunc(`spawn impossible: ${String(e.message).slice(0, 300)}`) });
      return;
    }
    let out = '';
    let err = '';
    let size = 0;
    let timedOut = false;
    child.stdout.on('data', (c) => {
      if (size < MAX_CAPTURE) {
        out += c.toString('utf8');
        size += c.length;
      }
    });
    child.stderr.on('data', (c) => {
      if (size < MAX_CAPTURE) {
        err += c.toString('utf8');
        size += c.length;
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const killer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }, TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ isError: true, text: trunc(`erreur spawn: ${String(e.message).slice(0, 300)}`) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = trunc(out + (err ? `\n[stderr]\n${err}` : ''));
      if (timedOut) resolve({ isError: true, text: trunc(`timeout ${TIMEOUT_MS} ms dépassé\n${text}`) });
      else if (code !== 0) resolve({ isError: true, text: trunc(`exit ${code}\n${text}`) });
      else resolve({ isError: false, text });
    });
  });
}

async function callTool(tool, args) {
  try {
    if (tool.type === 'http') return await callHttp(tool, args);
    if (tool.type === 'command') return await callCommand(tool, args);
    return { isError: true, text: `type d'outil inconnu: ${String(tool.type)}` };
  } catch (e) {
    return { isError: true, text: trunc(`erreur interne: ${String((e && e.message) || e).slice(0, 300)}`) };
  }
}

/* ================= Boucle JSON-RPC NDJSON ================= */

function send(obj) {
  // stdout = canal MCP uniquement : un seul JSON par ligne, rien d'autre
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleMessage(msg) {
  const { id, method, params } = msg || {};
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && id !== null;
  if (typeof method !== 'string') {
    if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request (method requis)' } });
    return;
  }
  // notifications/* → jamais de réponse
  if (method.startsWith('notifications/')) return;

  try {
    switch (method) {
      case 'initialize': {
        const pv = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
        if (!hasId) return;
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: pv,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
        return;
      }
      case 'ping': {
        if (!hasId) return;
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      case 'tools/list': {
        if (!hasId) return;
        const tools = [
          ...enabledTools().map((t) => ({
            // F4 (audit S4) — exposé sous « vcwx_<name> » : le glob '*vcw_*' ne matche plus les
            // outils custom (notamment type=command, exécutés sur le serveur). Le préfixe
            // « vcw_ » reste réservé aux outils natifs ci-dessous.
            name: `vcwx_${t.name}`,
            description:
              `[outil perso exposé sous « vcwx_${t.name} » — l'ancien nom « vcw_${t.name} » est déprécié mais fonctionne encore (alias)]` +
              (typeof t.description === 'string' ? ` ${t.description}` : '') +
              // S7d/S7e — documente la règle d'exécution des commandes dans tools/list
              (t.type === 'command' ? ` ${COMMAND_RULE_NOTE}` : ''),
            inputSchema:
              t.params && typeof t.params === 'object' && !Array.isArray(t.params)
                ? t.params
                : { type: 'object', properties: {} },
          })),
          ...NATIVE_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        ];
        send({ jsonrpc: '2.0', id, result: { tools } });
        return;
      }
      case 'tools/call': {
        if (!hasId) return;
        const name = params && typeof params.name === 'string' ? params.name : '';
        const args = params && params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
        // S4 (résidu verify-S4 finding 1) — les outils NATIFS vcw_* sont résolus EN PREMIER,
        // AVANT toute résolution custom/alias : un outil custom ne peut JAMAIS shadow un natif
        // (un custom nommé « sessions_search » n'est PAS atteint par « vcw_sessions_search »).
        const native = NATIVE_TOOLS.find((t) => t.name === name);
        if (native) {
          log(`tools/call ${name} (natif)`);
          const rn = (await native.run(args)) || {}; // await : certains natifs sont async (vcw_delegate)
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: String(rn.text || '').slice(0, MAX_TEXT) }],
              ...(rn.isError ? { isError: true } : {}),
            },
          });
          return;
        }
        // F4 (audit S4) — les outils custom sont exposés sous « vcwx_<name> » (préfixe « vcw_ »
        // réservé aux natifs). Migration douce : un appel à l'ancien nom « vcw_<name> » où
        // <name> est un outil custom existant est résolu vers « vcwx_<name> » et loggé déprécié.
        let tool = enabledTools().find((t) => `vcwx_${t.name}` === name);
        let aliasedFrom = '';
        if (!tool && name.startsWith('vcw_')) {
          const inner = name.slice(4);
          // S4 résidu — l'alias « vcw_<name> » → « vcwx_<name> » est REFUSÉ si « vcw_<name> » est
          // un nom natif (anti-shadow ; défensif : les natifs sont déjà résolus ci-dessus)
          if (NATIVE_TOOLS.some((t) => t.name === `vcw_${inner}`)) {
            log(`tools/call ${name} : alias refusé (« vcw_${inner} » est un outil natif — shadow interdit)`);
          } else {
            const aliased = enabledTools().find((t) => t.name === inner);
            if (aliased) {
              tool = aliased;
              aliasedFrom = name;
            }
          }
        }
        if (!tool) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `outil inconnu ou désactivé: ${name}` }],
              isError: true,
            },
          });
          return;
        }
        //Jamais de log du détail (command/url peuvent contenir des secrets) : id + nom seulement
        log(aliasedFrom ? `tools/call ${aliasedFrom} (alias déprécié → vcwx_${tool.name})` : `tools/call ${name}`);
        const r = await callTool(tool, args);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: r.text }],
            ...(r.isError ? { isError: true } : {}),
          },
        });
        return;
      }
      default: {
        if (hasId) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
      }
    }
  } catch (e) {
    log('erreur handler', method, String((e && e.message) || e).slice(0, 200));
    if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
  }
}

async function handleLine(line) {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error (ligne non JSON)' } });
    return;
  }
  await handleMessage(msg);
}

// Démarrage du serveur MCP uniquement quand le fichier est exécuté directement
// (spawn par vibe ou par les tests) — permet aussi de l'importer dans un test
// unitaire (substShell) sans ouvrir le canal stdio.
async function main() {
  // P2.9 — AU BOOT, ouvre data/state.db (openStateDb) si le fichier est présent : le pont lit
  // ET écrit la base (WAL gère la concurrence multi-process avec le serveur — corrige B1).
  // Si state.db est absent (vieux déploiement) → fallback lecture seule sur sessions.json
  // (warning stderr), jamais d'écriture JSON, et le pont ne crée pas la base.
  await initSessionsStore();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  // sérialise le traitement (tools/call est async) pour garder stdout NDJSON propre
  let queue = Promise.resolve();
  // F15/B12(c) — les appels natifs ASYNC longs (vcw_delegate : jusqu'à 300 s) sortent de la
  // file sérialisée : pendant une délégation, les autres tools/call continuent de répondre
  // immédiatement. Chaque réponse reste UN seul write stdout d'une ligne JSON complète →
  // le canal NDJSON reste propre (les write sont sérialisés dans l'ordre d'appel).
  const ASYNC_NATIVE_TOOLS = new Set(['vcw_delegate', 'vcw_web_fetch']); // vcw_web_fetch : I/O réseau bornée (≤ 60 s) — ne doit pas bloquer la file sérialisée
  const inflight = new Set(); // promesses des appels async en vol (aussi drainées à la fermeture)
  const isAsyncNativeCall = (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return false; }
    return Boolean(
      msg && msg.method === 'tools/call' &&
        msg.params && typeof msg.params.name === 'string' && ASYNC_NATIVE_TOOLS.has(msg.params.name)
    );
  };
  rl.on('line', (line) => {
    if (isAsyncNativeCall(line)) {
      const p = handleLine(line)
        .catch((e) => log('erreur appel async', String((e && e.message) || e).slice(0, 200)))
        .finally(() => { inflight.delete(p); });
      inflight.add(p); // HORS de la file : pas de queue.then(...)
      return;
    }
    queue = queue.then(() => handleLine(line)).catch((e) => log('erreur boucle', String((e && e.message) || e).slice(0, 200)));
  });
  // stdin fermé → on draine la file de traitement ET les appels async en vol, puis on quitte
  rl.on('close', () => {
    Promise.all([queue, ...inflight])
      .then(() => { closeSessionsStore(); process.exit(0); })
      .catch(() => { closeSessionsStore(); process.exit(0); });
  });

  log(`démarré (pid ${process.pid}) toolsFile=${TOOLS_FILE} homeDir=${HOME_DIR} sessionsMode=${SESSIONS_MODE}`);
}

function isMainModule() {
  try {
    const a1 = process.argv[1] ? path.resolve(process.argv[1]) : '';
    if (!a1) return false;
    const self = fileURLToPath(import.meta.url);
    if (a1 === self) return true;
    return fs.existsSync(a1) && fs.realpathSync(a1) === fs.realpathSync(self);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((e) => {
    log('erreur main', String((e && e.message) || e).slice(0, 200));
    process.exit(1);
  });
}
