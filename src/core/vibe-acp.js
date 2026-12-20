// src/core/vibe-acp.js — pont ACP (vibe-acp en stdio, NDJSON) : streaming token-par-token.
// Même interface que le pont headless (vibe.js) : getVersion/startRun/stopSession/hasActiveRun.
// Un process `vibe-acp` par run. Séquence : initialize → (session/new | session/load si resume)
// → set_mode (approval policy) → set_config_option (agent/model/max_turns) → session/prompt.
// Les notifications session/update (agent_message_chunk / agent_thought_chunk / tool_call*)
// sont converties en entrées du journal (texte CUMULÉ par id) et diffusées en SSE :
// le frontend met à jour la bulle/ligne live par id (msgEls/thoughtEls) → rendu token par token.
// P5.5 (audit ligne 335) — budgets : le budget effectif du run (resolveRunBudget, runopts.js :
// job/explicite > platformBudgets[source] > v9.budgets) est posé via set_config_option
// max_price/max_tokens en best-effort (catch → warn) ; EN PLUS, la surveillance serveur de
// l'usage remonté par le stream (usage_update : usage.total_cost / total_tokens) arrête le run
// côté serveur sur dépassement (état 'stopped' + entrée assistant explicite « run arrêté :
// budget dépassé (…) » livrée sur la gateway par le mécanisme existant, audit sans contenu).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizedChildEnv } from './config.js';
import { assertWorkdir, RE_ID } from './paths.js';
import { saveSessionMeta } from './store.js'; // P2.2c — saves meta-only (aucun resync d'entries ; store.js n'importe pas vibe-acp, aucun cycle)
import { parseToml } from '../features/mcp.js'; // parseur TOML du kit (même import que vibeconfig.js, aucun cycle)
import { resolveSessionRunOptions, resolveRunBudget, APPROVAL_POLICIES } from './runopts.js'; // addendum v9 §48.5 (B5) — options de run façon Hermes (module pur) ; APPROVAL_POLICIES = whitelist des policies connues (F2b) ; P5.5 — resolveRunBudget (budget effectif du run)
import { readDoc, maxCharsForKind } from './memory.js'; // P4.4 — lecture seule de MEMORY.md/USER.md d'un profil (aucun cycle : memory.js n'importe que paths.js)
import { readProfileSoul } from '../features/profiles.js'; // §48.5 — SOUL du profil de l'agent (lecture seule ; aucun cycle : profiles.js n'importe que mcp.js → core/config.js)
import { // U1 (CONTRACT-USAGE.md) — capture usage par run + contexte live ; module quasi-pur,
  usageDbOf, ensureUsageTable, upsertUsageRun, normalizeAcpUsageUpdate, normalizeAcpPromptUsage,
  diffSnapshots, buildUsagePayload,
} from './usage.js'; // (aucun cycle : usage.js n'importe que analytics.js + paths.js)

const STDERR_MAX = 64 * 1024;
const KILL_GRACE_MS = 5000;
const DETECT_TIMEOUT_MS = 8000;
const SUBAGENT_POLL_MS = 2000;
const NDJSON_MAX = 1024 * 1024; // M14 — plafond du buffer NDJSON en lecture (1 Mo)
// P2.6 — période du flush différé des entrées streamées, par session (voir createAcpBridge)
const FLUSH_MS = 1000;

/* ================= Subagents (sessions filles du harness unified) =================
 * Les subagents spawnés (task / tools.agents.spawn) ont leur propre session sous
 * ~/.vibe/logs/session/unified/<id>/ (souvent « child-<hex> »). Le lien parent est
 * porté par le FILS : listing-summary.json → entry.metadata.parent_session_id
 * (ou meta.json → parent_session_id) ; child_sessions du parent peut rester vide.
 * Statut running : listing-summary.json → entry.session.status.type === 'running',
 * ou présence du fichier CURRENT. Journal journal/*.jsonl, deux formats :
 *  - récent : {"type":"projection_delta","payload":{"delta":[{"entry":{id,type,text|content,detail}}]}}
 *    (entry.type : reasoning | message(role=assistant) | effect(outil) | user)
 *  - ancien : {"op":"append_entry","entry":{role,type,content}} */
const VIBE_HOME_DIR = process.env.VIBE_HOME || path.join(os.homedir(), '.vibe');
const UNIFIED_DIR = path.join(VIBE_HOME_DIR, 'logs', 'session', 'unified');

/* ================= addendum v7 §16.1.3 — skills préchargées au premier run d'une session =================
 * Au premier run (!session.vibeSessionId), on lit les skills activées de la session :
 *   - session.profile → <homeDir>/profiles/<profile>/profile.toml, champ `skills` (array TOML) ;
 *   - sinon session.agent → ~/.vibe/agents/<agent>.toml, champ `enabled_skills` (array TOML) ;
 * puis chaque ~/.vibe/skills/<name>/SKILL.md (repli ~/.agents/skills/<name>/SKILL.md).
 * Le prompt est préfixé d'un bloc « # Skills préchargées pour cette session » (max 10 skills,
 * ordre donné, contenu tronqué à 8 000 car. par skill). Le CONTENU n'est JAMAIS loggué
 * (seulement les noms + le nombre). Aucun skill trouvé → prompt inchangé.
 * Exporté : réutilisé par le pont headless (src/core/vibe.js). */
const SKILL_MAX_COUNT = 10;
const SKILL_MAX_CHARS = 8000;
const RE_SKILL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

function osHome() {
  return process.env.VIBE_HOME || process.env.HOME || os.homedir();
}

// Retourne [{ name, content }] (contenu tronqué, ordre donné, max 10) — [] si aucune skill.
export function loadSessionSkills(session, config) {
  let names = null;
  try {
    if (session.profile && RE_SKILL_NAME.test(String(session.profile))) {
      const file = path.join(config.homeDir, 'profiles', String(session.profile), 'profile.toml');
      const doc = parseToml(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(doc.skills)) names = doc.skills.map(String);
    } else if (session.agent && RE_SKILL_NAME.test(String(session.agent))) {
      const file = path.join(osHome(), '.vibe', 'agents', `${String(session.agent)}.toml`);
      const doc = parseToml(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(doc.enabled_skills)) names = doc.enabled_skills.map(String);
    }
  } catch {
    names = null; // profil/agent illisible ou TOML cassé → aucune skill
  }
  if (!names || names.length === 0) return [];
  const home = osHome();
  const bases = [path.join(home, '.vibe', 'skills'), path.join(home, '.agents', 'skills')].map((b) => {
    try { return fs.realpathSync(b); } catch { return null; }
  });
  const out = [];
  for (const raw of names.slice(0, SKILL_MAX_COUNT)) {
    const name = String(raw).trim();
    if (!RE_SKILL_NAME.test(name)) continue; // jamais de traversée via le nom de skill
    for (const base of bases) {
      if (!base) continue;
      const file = path.join(base, name, 'SKILL.md');
      let real;
      try { real = fs.realpathSync(file); } catch { continue; }
      if (real !== base && !real.startsWith(base + path.sep)) continue; // realpath + contrôle de préfixe
      let content;
      try { content = fs.readFileSync(real, 'utf8'); } catch { continue; }
      out.push({ name, content: content.slice(0, SKILL_MAX_CHARS) });
      break; // 1re source trouvée : ~/.vibe/skills d'abord, ~/.agents/skills en repli
    }
  }
  return out;
}

// Construit le bloc préfixe (null si aucune skill). Ne loggue que noms + count.
export function buildSkillsPrefix(session, config, logger) {
  const skills = loadSessionSkills(session, config);
  if (skills.length === 0) return null;
  const parts = ['# Skills préchargées pour cette session'];
  for (const sk of skills) parts.push(`## ${sk.name}\n\n${sk.content}`);
  const block = { text: parts.join('\n\n'), names: skills.map((s) => s.name), count: skills.length };
  if (logger) logger.info('skills préchargées:', block.names.join(','), `(count=${block.count})`); // JAMAIS le contenu
  return block;
}

// Prompt effectif : au premier run d'une session, préfixe le texte du bloc skills + séparateur.
// firstRun explicite (en mode ACP, session.vibeSessionId est déjà renseigné au moment du prompt).
/* v9 vision — construit le tableau `prompt` de session/prompt : bloc texte + un bloc
 * ImageContentBlock par image jointe ({type:'image', data:<base64>, mimeType, uri}),
 * exactement ce que vibe-acp projette en ImageAttachment (png/jpeg/gif/webp, ≤ 8, ≤ 10 MiB encodé). */
export function buildPromptBlocks(text, images) {
  const blocks = [{ type: 'text', text }];
  for (const im of Array.isArray(images) ? images : []) {
    if (im && typeof im.dataBase64 === 'string' && im.dataBase64 && typeof im.mimeType === 'string') {
      blocks.push({ type: 'image', data: im.dataBase64, mimeType: im.mimeType, uri: String(im.name || 'image') });
    }
  }
  return blocks;
}

export function applySkillsPrefix(session, config, text, firstRun, logger) {
  if (!firstRun) return text;
  const block = buildSkillsPrefix(session, config, logger);
  if (!block) return text;
  return `${block.text}\n\n---\n\n${text}`;
}

// Extrait le texte d'un content : string simple, string JSON de parts, array de blocs, {text}
function textFromContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') {
    try { return textFromContent(JSON.parse(content)); } catch { return content; }
  }
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b === 'object' && typeof b.text === 'string') ? b.text : '').filter(Boolean).join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function parseJsonMaybe(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

// Ancien format de journal : {"op":"append_entry","entry":{role,type,content}}
function entryFromRecord(rec) {
  const e = rec && rec.entry ? rec.entry : null;
  if (!e || typeof e !== 'object') return null;
  const text = textFromContent(e.content);
  const type = String(e.type || '');
  const role = String(e.role || '');
  if (type === 'reasoning' || type.includes('reason') || type.includes('think')) {
    return text ? { id: e.id || null, type: 'reasoning', text } : null;
  }
  if (type.includes('tool')) {
    return { id: e.id || null, type: 'tool', name: e.name || e.toolName || type, status: (e.state && e.state.status) || e.status || '' };
  }
  if (role === 'user' || type === 'user') return text ? { id: e.id || null, type: 'user', text } : null;
  if (role === 'assistant' || type === 'message' || type.includes('assistant') || type.includes('text')) {
    return text ? { id: e.id || null, type: 'assistant', text } : null;
  }
  return null;
}

// Format récent : {"type":"projection_delta","payload":{"delta":[{"entry":{…}}]}}
function entriesFromProjection(rec) {
  const p = rec && rec.payload;
  if (!p || !Array.isArray(p.delta)) return [];
  const out = [];
  for (const d of p.delta) {
    const e = d && d.entry;
    if (!e || typeof e !== 'object' || !e.id) continue;
    const id = String(e.id);
    const type = String(e.type || '');
    if (type === 'reasoning' || id.startsWith('reasoning')) {
      if (e.text) out.push({ id, type: 'reasoning', text: String(e.text) });
    } else if (type === 'effect' || id.startsWith('effect')) {
      const detail = parseJsonMaybe(e.detail) || {};
      const display = detail.display || {};
      const stDisplay = (detail.state && detail.state.display) || {};
      const name = display.settledMessage || display.message || display.verb || 'outil';
      const success = stDisplay.success;
      out.push({ id, type: 'tool', name: String(name), status: success === true ? 'ok' : success === false ? 'ko' : '' });
    } else if (type === 'user' || id.startsWith('user')) {
      const text = textFromContent(e.content != null ? e.content : e.text);
      if (text) out.push({ id, type: 'user', text });
    } else if (type === 'message' || e.role === 'assistant' || id.startsWith('assistant')) {
      const text = textFromContent(e.content != null ? e.content : e.text);
      if (text) out.push({ id, type: 'assistant', text });
    }
  }
  return out;
}

// Lit le journal d'une session unified, à partir d'un offset global en lignes.
// Dédoublonne par id d'entrée dans le lot (un même id peut être réémis, on garde le dernier).
export function readJournalEntries(subId, max = 50, fromLine = 0) {
  // M1 — subId sert dans des path.join : on ne lit que des ids ^[A-Za-z0-9_-]{1,64}$
  if (!subId || !RE_ID.test(String(subId))) return { entries: [], nextFrom: fromLine };
  const dir = path.join(UNIFIED_DIR, String(subId), 'journal');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort(); } catch { return { entries: [], nextFrom: fromLine }; }
  const byKey = new Map(); // clé = entry.id ou position, ordre d'insertion conservé
  let lines = 0;
  outer:
  for (const f of files) {
    let txt;
    try { txt = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
    const ls = txt.split('\n');
    for (const l of ls) {
      if (!l.trim()) continue;
      lines++;
      if (lines <= fromLine) continue;
      let rec;
      try { rec = JSON.parse(l); } catch { continue; }
      const batch = rec && rec.type === 'projection_delta' ? entriesFromProjection(rec)
        : rec && rec.op === 'append_entry' ? [entryFromRecord(rec)].filter(Boolean)
        : [];
      for (const e of batch) byKey.set(e.id || (f + '#' + lines), e);
      if (byKey.size >= max) break outer;
    }
  }
  return { entries: [...byKey.values()].slice(-max), nextFrom: lines };
}

// parent_session_id porté par une session fille (listing-summary.json prioritaire)
function readParentLink(id) {
  // M1 — id utilisé dans des path.join : uniquement ^[A-Za-z0-9_-]{1,64}$
  if (!id || !RE_ID.test(String(id))) return null;
  const sid = String(id);
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(UNIFIED_DIR, sid, 'listing-summary.json'), 'utf8'));
    const md = (ls.entry && ls.entry.metadata) || {};
    const sess = (ls.entry && ls.entry.session) || {};
    return md.parent_session_id || sess.parentSessionId || null;
  } catch { /* pas de listing-summary */ }
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(UNIFIED_DIR, sid, 'meta.json'), 'utf8'));
    return meta.parent_session_id || null;
  } catch { return null; }
}

// Infos d'un subagent : listing-summary.json (session.status, preview, metadata.cwd) + meta.json
function readSubInfo(id) {
  // M1 — id utilisé dans des path.join : uniquement ^[A-Za-z0-9_-]{1,64}$
  if (!id || !RE_ID.test(String(id))) return null;
  const sid = String(id);
  const dir = path.join(UNIFIED_DIR, sid);
  let sess = null;
  let md = null;
  let meta = null;
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(dir, 'listing-summary.json'), 'utf8'));
    sess = (ls.entry && ls.entry.session) || null;
    md = (ls.entry && ls.entry.metadata) || null;
  } catch { /* pas de listing-summary */ }
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { /* pas de meta */ }
  if (!sess && !meta) return null;
  let running;
  if (sess && sess.status && sess.status.type) running = sess.status.type === 'running';
  else running = fs.existsSync(path.join(dir, 'CURRENT'));
  if (meta && meta.end_time) running = false;
  const startMs = (sess && Number(sess.createdAt)) || (meta && Date.parse(meta.start_time)) || null;
  const endMs = (meta && Date.parse(meta.end_time)) || null;
  const preview = sess && typeof sess.preview === 'string' ? sess.preview.replace(/\s+/g, ' ').trim().slice(0, 90) : '';
  return {
    id,
    title: (sess && sess.title) || (meta && meta.title) || preview || null,
    running: Boolean(running),
    startTime: startMs ? new Date(startMs).toISOString() : (meta && meta.start_time) || null,
    endTime: endMs ? new Date(endMs).toISOString() : (meta && meta.end_time) || null,
    workdir: (md && md.cwd) || (meta && meta.environment && meta.environment.working_directory) || null,
  };
}

// Liste les sessions filles d'une session ACP (subagents), avec entrées récentes optionnelles.
// Le lien parent est lu côté fils (parent_session_id), child_sessions du parent en complément.
export function scanSubagents(parentSessionId, { withEntries = false, maxEntries = 50 } = {}) {
  // M1 — parentSessionId sert dans des path.join : on ne scanne que des ids ^[A-Za-z0-9_-]{1,64}$
  if (!parentSessionId || !RE_ID.test(String(parentSessionId))) return [];
  const parentId = String(parentSessionId);
  let dirs = [];
  try {
    dirs = fs.readdirSync(UNIFIED_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return []; }
  const seen = new Set();
  const subs = [];
  const push = (id) => {
    const sid = String(id || '');
    // M1 — child_sessions du meta.json est contrôlé par le fils : id validé avant tout path.join
    if (!RE_ID.test(sid) || seen.has(sid)) return;
    seen.add(sid);
    const sub = readSubInfo(sid);
    if (sub) subs.push(sub);
  };
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(UNIFIED_DIR, parentId, 'meta.json'), 'utf8'));
    for (const id of Array.isArray(meta.child_sessions) ? meta.child_sessions : []) push(id);
  } catch { /* parent sans meta */ }
  for (const id of dirs) {
    if (id === parentId || seen.has(id)) continue;
    if (readParentLink(id) === parentId) push(id);
  }
  subs.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
  if (withEntries) for (const sub of subs) sub.entries = readJournalEntries(sub.id, maxEntries).entries;
  return subs;
}

/* ================= F6 (audit S6) — contexte du run transmis via l'env du process =================
 * Au spawn de vibe-acp (et du pont headless, src/core/vibe.js), le serveur pose :
 *   - VCW_RUN_PROFILE : profil actif de la session du run (session.profile || session.agent) ;
 *   - VCW_RUN_SOURCE  : 'web' | 'gateway:<platform>[:<chatId>]' | 'cron:<jobId>' | <source> ;
 *   - VCW_RUN_CHAT    : roomId si la source est gateway ;
 *   - VCW_RUN_SESSION : id de la session du run (pour les sessions enfants, ex. vcw_delegate — F15) ;
 *   - VCW_RUN_WORKDIR : workdir de la session du run (cwd du sous-run délégué — F15/B12).
 * Le process vibe les hérite, et le pont MCP stdio qu'il spawn (src/mcp-tools-server.js) s'en sert
 * pour n'autoriser que le profil de la session courante (mémoire/SOUL) et restreindre
 * vcw_sessions_search/read aux sessions de la même source/room (web = accès complet). */
const RE_RUN_PLATFORM = /^[a-z][a-z0-9-]{0,19}$/; // même forme que RE_SOURCE (core/runopts.js)

function cleanRunEnvVal(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max);
}

// roomId de la session via <dataDir>/gateway.json (mapping chat → sessionId, comme roomForSession
// de src/features/gateway.js — lu ici en lecture seule pour ne pas créer de cycle d'imports)
function roomOfSession(dataDir, sessionId) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway.json'), 'utf8'));
    for (const [platform, st] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      const chats =
        st && typeof st === 'object' && st.chats && typeof st.chats === 'object' && !Array.isArray(st.chats) ? st.chats : {};
      for (const [roomId, m] of Object.entries(chats)) {
        if (m && m.sessionId === sessionId) return { platform, roomId };
      }
    }
  } catch { /* pas de gateway.json */ }
  return null;
}

/**
 * Env de contexte du run à poser au spawn de vibe / vibe-acp (héritée par le pont MCP fils).
 * @param {object} session session du run (champs lus : id, gateway, source, cronJobId, profile, agent)
 * @param {object} config  config serveur (champ lu : dataDir)
 * @param {object} opts    opts du startRun (gateway / cronJobId passés par gateway.js / cron.js
 *                         servent de renfort quand la session n'a pas les champs)
 * @returns {object} ex. { VCW_RUN_PROFILE: 'neo', VCW_RUN_SOURCE: 'gateway:telegram:123', VCW_RUN_CHAT: '123',
 *                          VCW_RUN_SESSION: '…', VCW_RUN_WORKDIR: '/abs/path' }
 *                   — VCW_RUN_SOURCE est TOUJOURS posé ('web' par défaut) : c'est le marqueur
 *                   "contexte de run" pour le pont (écritures mémoire scopées même en web).
 */
export function runContextEnv(session, config, opts = {}) {
  const sess = session || {};
  const env = {};
  // profil actif de la session (profil lié, sinon agent) — validé, jamais un chemin
  const profile = cleanRunEnvVal(sess.profile || sess.agent || '', 64);
  if (profile && RE_ID.test(profile)) env.VCW_RUN_PROFILE = profile;
  // F15/B12 — id de la session du run (sessions enfants « delegate » : parent_session_id) — id validé
  const sessId = cleanRunEnvVal(sess.id != null ? String(sess.id) : '', 64);
  if (sessId && RE_ID.test(sessId)) env.VCW_RUN_SESSION = sessId;
  // F15/B12 — workdir de la session (cwd du sous-run vcw_delegate) : chemin ABSOLU uniquement,
  // caractères de contrôle retirés, jamais résolu ici (le pont revalide l'existence)
  const wd = cleanRunEnvVal(typeof sess.workdir === 'string' ? sess.workdir : '', 4096);
  if (wd && path.isAbsolute(wd)) env.VCW_RUN_WORKDIR = wd;
  const gw = cleanRunEnvVal(
    typeof sess.gateway === 'string' && sess.gateway ? sess.gateway : typeof opts.gateway === 'string' ? opts.gateway : '',
    20
  );
  const cronJobId = cleanRunEnvVal(
    typeof sess.cronJobId === 'string' && sess.cronJobId ? sess.cronJobId : typeof opts.cronJobId === 'string' ? opts.cronJobId : '',
    64
  );
  let source;
  if (gw && RE_RUN_PLATFORM.test(gw)) {
    const room = roomOfSession((config && config.dataDir) || '', String(sess.id || ''));
    const chatId = room && room.platform === gw ? cleanRunEnvVal(room.roomId, 128) : '';
    source = 'gateway:' + gw + (chatId ? ':' + chatId : '');
    if (chatId) env.VCW_RUN_CHAT = chatId;
  } else if (cronJobId && RE_ID.test(cronJobId)) {
    source = 'cron:' + cronJobId;
  } else if (typeof sess.source === 'string' && RE_RUN_PLATFORM.test(sess.source)) {
    source = sess.source;
  } else {
    source = 'web';
  }
  env.VCW_RUN_SOURCE = cleanRunEnvVal(source, 160);
  return env;
}

// P5.6 — `approvals` (registre d'approbations de server.js, passé via le ctx du pont) :
// permet de soumettre une demande de permission à un humain (web SSE + gateway) au lieu de
// refuser immédiatement. Sans `approvals` (pont autonome headless) → comportement F2
// inchangé (cancelled).
export function createAcpBridge({ config, store, logger, sse, audit, emit, approvals }) {
  const runs = new Map(); // runId -> run

  // U1 — handle db pour la persistance usage (store.db = handle openStateDb ; null en mode
  // JSON pur → persistance usage skippée). Jamais de throw ici.
  const usageDb = usageDbOf(store);
  // U1 — écriture usage BEST-EFFORT : une erreur d'écriture usage ne doit JAMAIS faire échouer
  // un run → warn sans contenu (message d'erreur tronqué, jamais de contenu de message) + le
  // run continue.
  function usageSafe(what, fn) {
    if (!usageDb) return;
    try {
      fn(usageDb);
    } catch (e) {
      logger.warn('usage ' + what + ' échoué (best-effort, run inchangé):', String((e && e.message) || e).slice(0, 200));
    }
  }
  // U1 — ligne usage_runs complète depuis l'état usage du run (métadonnées FIGÉES au démarrage :
  // profile/agent/model lus sur la session au start, source = VCW_RUN_SOURCE).
  function usageRowFor(run, extra = {}) {
    const st = (run && run.usage) || {};
    return {
      runId: run.runId,
      sessionId: st.sessionId || run.sessionId,
      profile: st.profile ?? null,
      agent: st.agent ?? null,
      model: st.model ?? null,
      source: st.source || 'web',
      startedAt: st.startedAt || null,
      status: 'running',
      ...extra,
    };
  }

  /* ---------- P2.6 — persistance différée (debounce) du streaming ----------
   * pushEntry met à jour la session EN MÉMOIRE + broadcast SSE immédiatement, mais
   * l'écriture en base est DIFFÉRÉE : les entrées sont empilées dans un pending par
   * session (dédup par id, dernier gagne) et écrites via store.upsertEntry à chaque
   * flush — un flush par session toutes les FLUSH_MS ms, plus un flush final garanti
   * dans finish(). Plus de saveSession (resync complet du transcript) à chaque chunk.
   * Les mises à jour de meta (activeRunId, updatedAt, vibeSessionId) passent toujours
   * par saveSession, mais debouncées aussi (flag meta dans le pending, jamais par chunk).
   * Conséquence crash (kill -9) : au plus ~FLUSH_MS de texte streamé perdu, et la base
   * reste intègre (WAL, une tx par entrée). */
  const pendings = new Map(); // sessionId -> { dirty: Map(key -> { entry, runId }), meta, timer, seq, session }

  function pendingFor(session) {
    const id = String(session.id);
    let p = pendings.get(id);
    if (!p) {
      p = { dirty: new Map(), meta: false, timer: null, seq: 0, session };
      pendings.set(id, p);
    }
    p.session = session; // objet le plus récent (meta à persister)
    return p;
  }

  function scheduleFlush(sessionId) {
    const p = pendings.get(sessionId);
    if (!p || p.timer) return;
    p.timer = setTimeout(() => {
      p.timer = null;
      flushSession(sessionId);
    }, FLUSH_MS);
    if (typeof p.timer.unref === 'function') p.timer.unref();
  }

  // Entrée streamée : écrite en base au prochain flush (pas maintenant)
  function markEntry(session, entry, runId) {
    const p = pendingFor(session);
    const key = entry && entry.id != null ? 'id:' + String(entry.id) : 'n:' + (++p.seq);
    p.dirty.set(key, { entry, runId: runId != null ? String(runId) : null });
    scheduleFlush(String(session.id));
  }

  // Meta (activeRunId / updatedAt / vibeSessionId) : saveSession au prochain flush
  function markMeta(session) {
    const p = pendingFor(session);
    p.meta = true;
    scheduleFlush(String(session.id));
  }

  // Flush d'une session : toutes les entrées pendantes → store.upsertEntry (une tx par
  // entrée, dédup par id), puis la meta si pendante → saveSession d'un objet meta-only
  // (sans la clé entries : pas de resync complet). Appelé par le timer (toutes les
  // FLUSH_MS ms) et par finish() (flush final garanti).
  function flushSession(sessionId) {
    const id = String(sessionId);
    const p = pendings.get(id);
    if (!p) return;
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = null;
    }
    const dirty = [...p.dirty.values()];
    p.dirty.clear();
    for (const { entry, runId } of dirty) {
      try {
        store.upsertEntry(id, entry, { runId });
      } catch (e) {
        logger.warn('flush entrée ACP échoué (' + id + '):', String((e && e.message) || e).slice(0, 200));
      }
    }
    if (p.meta) {
      p.meta = false;
      const s = p.session || store.getSession(id);
      if (s) {
        const { entries, ...meta } = s; // meta-only : saveSession ne resync PAS les entrées
        try {
          store.saveSession(meta);
        } catch (e) {
          logger.warn('flush meta ACP échoué (' + id + '):', String((e && e.message) || e).slice(0, 200));
        }
      }
    }
    if (p.dirty.size === 0 && !p.meta && !p.timer) pendings.delete(id);
  }

  // addendum v9 §48.5 (B5) — options de run « façon Hermes » résolues pour chaque run.
  // readSoul lit le SOUL.md du profil de l'agent (readProfileSoul, lecture seule) ;
  // toute erreur → '' (un SOUL illisible ne bloque jamais le run).
  const readSoul = (name) => {
    try { return readProfileSoul({ config }, name); } catch { return ''; }
  };
  // P4.4 — snapshot mémoire GELÉ au premier run : pour une session ayant un profil
  // (session.profile || session.agent) et sans vibeSessionId (1er run, détecté ici avant
  // session/new), on lit UNE FOIS MEMORY.md + USER.md via readDoc (src/core/memory.js,
  // lecture seule) et on stocke le snapshot sur la session (champ memorySnapshot
  // { memory, user, at }, persisté via la colonne meta de state.db). Les runs suivants
  // RÉUTILISENT ce snapshot tel quel — JAMAIS relu depuis le disque. Fonctionne quel que
  // soit le workdir (web, gateway, cron) : l'injection passe par le préfixe du prompt
  // (runopts), pas par AGENTS.md du workdir.
  function ensureMemorySnapshot(session) {
    const sess = session || {};
    const profile =
      typeof sess.profile === 'string' && RE_ID.test(sess.profile) ? sess.profile
        : typeof sess.agent === 'string' && RE_ID.test(sess.agent) ? sess.agent
          : '';
    if (!profile) return;
    if (sess.memorySnapshot || sess.vibeSessionId) return; // snapshot déjà gelé, ou run pas premier
    let memory = '';
    let user = '';
    try {
      const m = readDoc({ config }, profile, 'memory');
      if (typeof m === 'string') memory = m; // null (profil inconnu) → ''
    } catch { /* profil illisible → mémoire vide, le run n'est pas bloqué */ }
    try {
      const u = readDoc({ config }, profile, 'user');
      if (typeof u === 'string') user = u;
    } catch { /* idem */ }
    // plafonds du moment, pour afficher la place utilisée dans le bloc mémoire (buildMemoryBlock)
    let limits;
    try { limits = { memory: maxCharsForKind('memory'), user: maxCharsForKind('user') }; } catch { limits = undefined; }
    sess.memorySnapshot = { memory, user, at: new Date().toISOString(), ...(limits ? { limits } : {}) };
    sess.updatedAt = new Date().toISOString();
    try { saveSessionMeta(store, sess); } catch { /* persisté au prochain flush meta de toute façon */ }
  }
  function runOptsFor(session, opts = {}) {
    ensureMemorySnapshot(session); // P4.4 — capture une fois au 1er run, puis snapshot gelé
    const runOpts = resolveSessionRunOptions({
      config, store, session, gateway: opts.gateway, readSoul,
      // source brute du run (VCW_RUN_SOURCE) : sert au mode d'écriture annoncé dans le bloc mémoire
      runSource: runContextEnv(session, config, opts).VCW_RUN_SOURCE,
    });
    // P5.5 — budget EFFECTIF du run, résolu ici : explicite/job (opts.maxPrice/maxTokens, ex.
    // job cron ou curator P4.6) > platformBudgets[kind de source] (settings.v9) > budgets
    // global (settings.v9.budgets) > rien. 0 = « pas de budget » → champ non résolu (null).
    runOpts.budget = resolveRunBudget({
      session,
      settings: store && typeof store.getSettings === 'function' ? store.getSettings() : {},
      source: runOpts.source,
      gateway: opts.gateway,
      budget: { maxPrice: opts.maxPrice, maxTokens: opts.maxTokens },
    });
    return runOpts;
  }

  // Détection au boot : `vibe-acp --version` exit 0 → ACP dispo
  function detect() {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(config.acpBin, ['--version'], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        return resolve(false);
      }
      let out = '';
      const to = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve(false);
      }, DETECT_TIMEOUT_MS);
      if (typeof to.unref === 'function') to.unref();
      child.stdout.on('data', (c) => { if (out.length < STDERR_MAX) out += c.toString('utf8'); }); // M14 — buffer plafonné
      child.stderr.on('data', () => {});
      child.on('error', () => { clearTimeout(to); resolve(false); });
      child.on('close', (code) => { clearTimeout(to); resolve(code === 0 && /vibe/i.test(out)); });
    });
  }

  function hasActiveRun(session) {
    return Boolean(session.activeRunId && runs.has(session.activeRunId));
  }

  // Poll les subagents de la session ACP du run + tail de leurs journaux → SSE
  function pollSubagents(session, run) {
    if (!run.acpSessionId) return;
    let subs;
    try { subs = scanSubagents(run.acpSessionId); } catch { return; }
    run.subs = subs;
    sse.broadcast(session.id, 'subagents', { subs });
    for (const sub of subs) {
      if (!sub.running) continue;
      let r;
      try { r = readJournalEntries(sub.id, 100, run.subLines[sub.id] || 0); } catch { continue; }
      run.subLines[sub.id] = r.nextFrom;
      for (const e of r.entries) {
        sse.broadcast(session.id, 'subagent-entry', { subId: sub.id, entry: e });
      }
    }
  }

  // Pousse/met à jour une entrée du journal (par id) : mise à jour EN MÉMOIRE + broadcast
  // SSE immédiats ; l'écriture en base est DIFFÉRÉE (P2.6 : markEntry → flush ≤ 1 s +
  // flush final dans finish()), via store.upsertEntry — jamais de saveSession par chunk.
  function pushEntry(session, entry, runId) {
    const arr = session.entries;
    const i = entry.id != null ? arr.findIndex((e) => e && e.id === entry.id) : -1;
    if (i >= 0) arr[i] = entry;
    else arr.push(entry);
    session.updatedAt = new Date().toISOString();
    markEntry(session, entry, runId);
    markMeta(session); // updatedAt : persisté au prochain flush (debouncé)
    sse.broadcast(session.id, 'entry', entry);
  }

  function stateFromStopReason(sr, run) {
    if (run.stopRequested || sr === 'cancelled') return 'stopped';
    if (sr === 'end_turn' || sr === 'max_turn_requests' || sr === undefined) return 'done';
    return 'error'; // refusal, max_tokens, inconnu
  }

  function finish(runId, state, err, code, signal, promptRes) {
    const run = runs.get(runId);
    if (!run || run.finished) return;
    run.finished = true;
    runs.delete(runId);
    if (run.timer) clearTimeout(run.timer);
    if (run.subTimer) clearInterval(run.subTimer);
    // Appels d'outils restés « en cours » (le fils n'a jamais envoyé leur tool_call_update final :
    // autorisation expirée, refus en cascade, run arrêté…) → passés en échec, sinon l'UI les
    // affiche indéfiniment en cours alors que plus rien ne tourne.
    const sLive = store.getSession(run.sessionId);
    if (sLive && Array.isArray(sLive.entries)) {
      const prefix = 'acp-tool-' + runId + '-';
      for (const e of sLive.entries.slice()) {
        if (!e || typeof e.id !== 'string' || !e.id.startsWith(prefix)) continue;
        if (e.status !== 'in_progress' && e.status !== 'pending') continue;
        pushEntry(sLive, { ...e, status: 'failed', error: 'interrompu : le run s\'est terminé sans résultat pour cet appel (autorisation non accordée ou appel abandonné)', ts: Date.now() }, runId);
      }
    }
    // Demandes d'autorisation encore ouvertes pour ce run : sans objet une fois le run fini
    // (cartes retirées de l'UI, aucune entrée « Permission refusée » tardive).
    if (approvals && typeof approvals.cancelRun === 'function') {
      try { approvals.cancelRun(runId); } catch { /* best-effort */ }
    }
    // P2.6 — flush final garanti : toutes les entrées streamées encore pendantes partent
    // en base (store.upsertEntry) AVANT la mise à jour de meta, quoi qu'il arrive
    // (fin normale, stop, erreur, kill du fils…)
    flushSession(run.sessionId);
    // scan final : les subagents passent à « terminé » côté UI dès la fin du run
    if (run.acpSessionId) {
      const s0 = store.getSession(run.sessionId);
      if (s0) { try { pollSubagents(s0, run); } catch { /* best-effort */ } }
    }
    const session = store.getSession(run.sessionId);
    if (session) {
      session.activeRunId = null;
      session.updatedAt = new Date().toISOString();
      // meta-only : les entrées viennent d'être flushées, pas de resync complet ici
      const { entries, ...meta } = session;
      store.saveSession(meta);
    }
    // U1 — finalise la ligne usage_runs du run (best-effort) + dernier event SSE 'usage'
    // AVANT le broadcast 'status' : tokens EXACTS du run depuis la réponse session/prompt
    // (Usage par tour = par run, un prompt par run) si le binaire la fournit, sinon dernier
    // delta calculé sur les usage_update ; coût = delta du cumul session ; contexte = dernier
    // état courant lu tel quel.
    if (run.usage) {
      usageSafe('finish', (db) => {
        ensureUsageTable(db);
        const promptTokens = promptRes ? normalizeAcpPromptUsage(promptRes.usage) : null;
        const tokens = promptTokens || (run.usage.delta && run.usage.delta.tokens) || null;
        const costUsd = run.usage.delta ? run.usage.delta.costUsd : null;
        const ctx = run.usage.context || { used: null, size: null };
        upsertUsageRun(db, usageRowFor(run, {
          status: state,
          finishedAt: new Date().toISOString(),
          tokensInput: tokens ? tokens.input : null,
          tokensOutput: tokens ? tokens.output : null,
          tokensCacheRead: tokens ? tokens.cacheRead : null,
          tokensCacheWrite: tokens ? tokens.cacheWrite : null,
          tokensReasoning: tokens ? tokens.reasoning : null,
          costUsd,
          contextUsed: ctx.used,
          contextSize: ctx.size,
        }));
        const payload = buildUsagePayload({
          sessionId: String(run.sessionId),
          runId,
          context: ctx,
          run: { tokens: tokens || {}, costUsd },
        });
        if (payload) sse.broadcast(run.sessionId, 'usage', payload);
      });
    }
    sse.broadcast(run.sessionId, 'status', {
      runId,
      state,
      ...(code !== null && code !== undefined ? { exitCode: code } : {}),
      ...(signal ? { signal } : {}),
      ...(err ? { message: String(err.message || err).slice(0, 300) } : {}),
    });
    if (typeof emit === 'function') emit(session, state); // hook fin de run (mémoire profil…)
    if (audit) audit(run.ip, 'run.finish', `${run.sessionId}/${runId}`, state);
    if (state === 'error') {
      logger.warn('run ACP terminé en erreur', runId, err ? String(err.message || err).slice(0, 300) : '', 'exit=', code, 'signal=', signal);
    } else {
      logger.info('run ACP terminé', runId, 'state=', state, promptRes ? 'stopReason=' + promptRes.stopReason : '');
    }
  }

  function startRun(session, text, opts = {}) {
    if (hasActiveRun(session)) {
      const e = new Error('un run est déjà actif sur cette session');
      e.code = 'conflict';
      throw e;
    }
    // M1 — vibeSessionId (reçu d'un run précédent / d'un restore) n'est JAMAIS un chemin :
    // on ne l'utilise (session/load, path.join des subagents) que s'il matche ^[A-Za-z0-9_-]{1,64}$
    if (session.vibeSessionId != null && session.vibeSessionId !== '' && !RE_ID.test(String(session.vibeSessionId))) {
      const e = new Error('vibeSessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      e.status = 400;
      e.code = 'bad_request';
      throw e;
    }
    // H1 — défense en profondeur : realpath(session.workdir) doit rester dans allowedDirs
    // avant chaque spawn, sinon on refuse le run (le store a pu être altéré hors UI)
    const workdirReal = assertWorkdir(config.allowedDirs, session.workdir);
    const runId = crypto.randomUUID();
    // addendum v9 §48.5 (B5) — options de run résolues pour cette session
    // (source = session.gateway || opts.gateway || session.source || 'web')
    const runOpts = runOptsFor(session, opts);
    logger.info(
      'run options',
      'source=' + runOpts.source,
      'policy=' + runOpts.approvalPolicy,
      'toolsets=' + runOpts.toolGlobs.length,
      'soul=' + (runOpts.promptPrefix ? runOpts.promptPrefix.length + ' car.' : 'non'),
      'memory=' + (runOpts.memoryPrefix ? runOpts.memoryPrefix.length + ' car.' : 'non'),
      'budget=' + (runOpts.budget && (runOpts.budget.maxPrice > 0 || runOpts.budget.maxTokens > 0) ? 'oui' : 'non') // P5.5 — montants jamais loggués ici
    ); // jamais de contenu (SOUL, mémoire, prompt, globs) loggué
    // §16.1.3 — premier run d'une session neuve : le prompt sera préfixé des skills préchargées
    // (capturé ici car session.vibeSessionId est renseigné juste après session/new)
    const firstRun = !session.vibeSessionId;
    const run = {
      child: null, sessionId: session.id, runId, acpSessionId: null,
      stopRequested: false, timedOut: false, finished: false, ndjsonOverflow: false,
      ip: opts.ip || '-', acc: new Map(), timer: null, notify: null,
      subTimer: null, subs: [], subLines: {}, runOpts, // §48.5
      budget: runOpts.budget, // P5.5 — budget effectif (job > source > global), surveillé via usage_update
      budgetExceeded: null, // P5.5 — { kind:'max-price'|'max-tokens', limit, value } si dépassé
      permSeq: 0, // F2b — compteur d'entrées permission_denied par run (ids uniques)
      usage: null, // U1 — état de capture usage du run (posé juste après saveSessionMeta ci-dessous)
    };
    runs.set(runId, run);
    session.activeRunId = runId;
    session.updatedAt = new Date().toISOString();
    // P2.2c — save META-ONLY (activeRunId/updatedAt, sans la clé entries) : l'objet canonique
    // porte le transcript en mémoire, un saveSession(session) ferait un resync complet O(n)
    // (DELETE FROM entries + réinsert) au démarrage de chaque run. Les entries passent par
    // upsertEntry (pushEntry/flush), jamais par un resync.
    saveSessionMeta(store, session);

    // U1 — capture usage : état du run + ligne usage_runs au DÉMARRAGE (best-effort).
    // Métadonnées figées depuis la session au démarrage : profile/agent/model tels quels,
    // source = VCW_RUN_SOURCE (runContextEnv — même valeur que celle passée à runOptsFor).
    run.usage = {
      base: null, last: null, delta: null, // cumul au démarrage / dernier snapshot / dernier delta
      context: { used: null, size: null }, // contexte courant (lu tel quel, jamais deltayé)
      sessionId: String(session.id),
      profile: typeof session.profile === 'string' && session.profile ? session.profile : null,
      agent: typeof session.agent === 'string' && session.agent ? session.agent : null,
      model: typeof session.model === 'string' && session.model ? session.model : null,
      source: runContextEnv(session, config, opts).VCW_RUN_SOURCE || 'web',
      startedAt: new Date().toISOString(),
    };
    usageSafe('start', (db) => {
      ensureUsageTable(db);
      upsertUsageRun(db, usageRowFor(run));
    });

    // entrée user persistée + diffusée (le prompt ACP n'émet pas de user_message_chunk)
    // v9 vision — images jointes annotées (métadonnées seulement, jamais le base64)
    const imgMeta = Array.isArray(opts.images) && opts.images.length
      ? opts.images.map(({ name, mimeType }) => ({ name, mimeType }))
      : undefined;
    pushEntry(session, { id: 'user-' + runId, type: 'user', role: 'user', text, ts: Date.now(), ...(imgMeta ? { images: imgMeta } : {}) }, runId);

    let stderrBuf = '';
    let child;
    try {
      // F6 (S6) + F15 (B12) — env de contexte du run posée au spawn (héritée par le pont MCP fils
      // du process vibe-acp) : VCW_RUN_PROFILE / VCW_RUN_SOURCE / VCW_RUN_CHAT / VCW_RUN_SESSION /
      // VCW_RUN_WORKDIR — après sanitizedChildEnv() pour que ces valeurs explicites priment
      child = spawn(config.acpBin, [], {
        cwd: workdirReal,
        env: { ...sanitizedChildEnv(), ...runContextEnv(session, config, opts) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(runId, 'error', err);
      throw err;
    }
    run.child = child;
    logger.info('spawn', config.acpBin, '(acp, cwd=' + workdirReal + ')');

    let nextId = 1;
    const pending = new Map();
    const send = (msg) => { try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch {} };
    const request = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: '2.0', id, method, params });
    });
    const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    run.notify = notify;

    let replaying = false;

    // F2b — policy de permission résolue SÛREMENT : chaque source n'est acceptée que si
    // c'est une string de la whitelist APPROVAL_POLICIES (même liste que runopts.js §48.5) ;
    // sinon on passe à la source suivante, et à défaut on retombe sur 'smart-approve'
    // (sûr : refus). Une valeur inconnue (store altéré, env non validé…) ne peut ainsi
    // JAMAIS passer pour « auto-approve » via un fallback.
    function permissionPolicy() {
      const sources = [
        run.runOpts && run.runOpts.approvalPolicy, // §48.5 — policy résolue du run (prioritaire)
        session.approvalPolicy, // repli brut — whitelisté ci-dessous
        config.defaultApproval, // repli env — whitelisté ci-dessous
      ];
      for (const s of sources) {
        if (typeof s === 'string' && APPROVAL_POLICIES.includes(s)) return s;
      }
      return 'smart-approve'; // valeur par défaut sûre
    }

    // Demande de permission de l'agent : selon la politique de la session.
    // P5.6 — si un registre d'approbations est disponible (ctx.approvals, server.js), la
    // demande est soumise à un humain (web SSE 'permission-request' + boutons gateway) :
    // la réponse ACP est résolue par decide() → 'allow_once' = selected (TOUJOURS le littéral
    // optionId:'allow_once') / 'cancelled' = refus + entrée permission_denied (code F2).
    async function handlePermission(msg) {
      const p = msg.params || {};
      const options = Array.isArray(p.options) ? p.options : [];
      // F2b + S2c — option « allow » acceptée UNIQUEMENT si strictement cohérente :
      // optionId === 'allow_once' ET (kind === undefined OU kind === 'allow_once').
      // Le sens ACP est dans `kind`, que le fils contrôle via params.options : un
      // {optionId:'allow_once', kind:'allow_always'} ne doit PAS passer pour un allow
      // (sinon allow_always serait effectif), ni {optionId:'allow_once', kind:'reject_once'}
      // (sémantique inversée), ni {optionId:'allow_always'|'YES'…, kind:'allow_once'}
      // (l'ancien code relayait alors cet optionId dans « selected »). Jamais un options[0]
      // arbitraire.
      const allow = options.find((o) => o && typeof o === 'object'
        && o.optionId === 'allow_once'
        && (o.kind === undefined || o.kind === 'allow_once'));
      const policy = permissionPolicy();
      // nom lisible de l'outil : titre envoyé par le fils, sinon le nom de l'appel déjà reçu
      // (tool_call du même toolCallId), sinon « outil »
      const tcIdRaw = p.toolCall && typeof p.toolCall.toolCallId === 'string' ? p.toolCall.toolCallId : '';
      const knownTool = tcIdRaw ? session.entries.find((e) => e && e.id === 'acp-tool-' + runId + '-' + tcIdRaw) : null;
      const toolTitle = (p.toolCall && typeof p.toolCall.title === 'string' && p.toolCall.title)
        || (knownTool && typeof knownTool.name === 'string' && knownTool.name) || '';
      // F2 (S2, critique) + F2b + S2c — SÛRETÉ PAR DÉFAUT : seule la policy EXPLICITE
      // « auto-approve » accepte automatiquement, et UNIQUEMENT sur une option strictement
      // cohérente — on émet alors TOUJOURS le LITTÉRAL optionId:'allow_once' (jamais un
      // optionId relayé venu du fils). Sans approbateur humain (ask, smart-approve,
      // accept-edits, valeur inconnue…) OU sans option cohérente, la demande est REFUSÉE
      // (« cancelled ») et une entrée « permission_denied » est persistée + diffusée
      // (SSE/UI) dans le transcript.
      if (policy === 'auto-approve' && allow) {
        reply(msg.id, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
        return;
      }
      // P5.6 — approbation interactive via le registre (si installé sur le ctx) : la demande
      // part en SSE ('permission-request') + gateway (onRequest) ; decide() résout la Promise.
      if (approvals && typeof approvals.request === 'function') {
        const room = roomOfSession((config && config.dataDir) || '', String(session.id || ''));
        let decision = 'cancelled';
        try {
          decision = await approvals.request({
            id: crypto.randomUUID(),
            sessionId: String(session.id || ''),
            runId,
            toolTitle,
            options,
            source: runOpts && runOpts.source,
            room: room ? { platform: room.platform, chatId: room.roomId } : null,
          });
        } catch (e) {
          logger.warn('approbation interactive indisponible:', String((e && e.message) || e).slice(0, 150));
          decision = 'cancelled'; // fail-closed
        }
        if (run.finished) return; // run terminé pendant l'attente : plus personne à qui répondre
        if (decision === 'allow_once') {
          // approuvé par un humain → selected, TOUJOURS le littéral 'allow_once'
          reply(msg.id, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
          return;
        }
        // 'cancelled' (refus humain ou timeout) → on tombe dans le refus F2 ci-dessous
      }
      reply(msg.id, { outcome: { outcome: 'cancelled' } });
      // F2b — id d'entrée STABLE et UNIQUE par run : « acp-perm-<runId>-<compteur> » (compteur
      // incrémental par run) → plus de collision/écrasement quand toolCallId manque ou se répète.
      // Le toolCallId du fils n'est repris que s'il est une string (garde de type), nettoyé et
      // tronqué — l'id n'est jamais dérivé d'une valeur non-string du fils.
      run.permSeq = (run.permSeq || 0) + 1;
      const rawTcId = p.toolCall && typeof p.toolCall.toolCallId === 'string' ? p.toolCall.toolCallId : '';
      const tcPart = rawTcId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
      pushEntry(session, {
        id: 'acp-perm-' + runId + '-' + run.permSeq + (tcPart ? '-' + tcPart : ''),
        type: 'effect',
        title: 'Permission refusée',
        detail: {
          kind: 'permission_denied',
          policy,
          message: toolTitle || 'outil',
        },
        state: { status: 'error' },
        ts: Date.now(),
      }, runId);
    }

    // P5.5 — surveillance serveur du budget : un événement usage_update remontant un coût /
    // un usage SUPÉRIEUR au budget effectif du run (run.budget) → arrêt du run côté serveur
    // (état final 'stopped' via stopRequested) + entrée assistant EXPLICITE poussée comme
    // DERNIÈRE entrée du run — livrée telle quelle sur la gateway par le mécanisme existant
    // (lastRunAssistantText, gateway.js + cron.js) : « run arrêté : budget dépassé (…) ».
    // Couvre le cas où set_config_option max_price/max_tokens a été ignoré par le binaire
    // (best-effort). Audit sans contenu (ids + kind uniquement).
    function checkBudgetUsage(u) {
      if (run.finished || run.budgetExceeded) return;
      const b = run.budget || {};
      const usage = (u && typeof u === 'object' && u.usage && typeof u.usage === 'object' && !Array.isArray(u.usage)) ? u.usage : u;
      if (!usage || typeof usage !== 'object') return;
      const cost = Number(usage.total_cost !== undefined ? usage.total_cost : usage.cost);
      const tokens = Number(usage.total_tokens !== undefined ? usage.total_tokens : usage.tokens);
      let ex = null;
      if (Number.isFinite(b.maxPrice) && b.maxPrice > 0 && Number.isFinite(cost) && cost > b.maxPrice) {
        ex = { kind: 'max-price', limit: b.maxPrice, value: cost };
      } else if (Number.isFinite(b.maxTokens) && b.maxTokens > 0 && Number.isFinite(tokens) && tokens > b.maxTokens) {
        ex = { kind: 'max-tokens', limit: b.maxTokens, value: tokens };
      }
      if (!ex) return;
      run.budgetExceeded = ex;
      const label = ex.kind === 'max-price' ? `max-price ${ex.limit} $` : `max-tokens ${ex.limit}`;
      pushEntry(session, {
        id: 'acp-budget-' + runId,
        type: 'assistant',
        role: 'assistant',
        text: `run arrêté : budget dépassé (${label})`,
        ts: Date.now(),
      }, runId);
      logger.warn('run ACP arrêté : budget dépassé', runId, ex.kind, 'limite=' + ex.limit, 'constaté=' + ex.value);
      if (audit) audit(run.ip, 'run.budget', `${run.sessionId}/${runId}`, ex.kind); // ids + kind, jamais de contenu
      // arrêt du run (même séquence que stopSession : cancel ACP + SIGTERM, escalade SIGKILL)
      run.stopRequested = true; // → état final 'stopped' (stateFromStopReason / close handler)
      try { if (run.acpSessionId && run.notify) run.notify('session/cancel', { sessionId: run.acpSessionId }); } catch {}
      try { if (run.child) run.child.kill('SIGTERM'); } catch {}
      const killer = setTimeout(() => {
        try { if (run.child) run.child.kill('SIGKILL'); } catch {}
      }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }

    // U1 — capture usage LIVE sur usage_update (appelée APRÈS checkBudgetUsage, qui reste
    // inchangé) : normalise le CUMUL session, mémorise le cumul au démarrage du run (1er
    // usage_update non replayé = base), calcule le DELTA du run (tokens/coût), persiste la
    // ligne usage_runs (best-effort) et broadcaste l'event SSE 'usage' (payload imposé :
    // nombres et ids uniquement, jamais de contenu). Le contexte used/size est lu TEL QUEL
    // (état courant de la fenêtre, pas un delta).
    function handleUsageUpdate(u) {
      usageSafe('update', (db) => {
        const st = run.usage;
        if (!st) return;
        const snap = normalizeAcpUsageUpdate(u);
        if (!snap) return;
        ensureUsageTable(db);
        if (!st.base) st.base = snap; // cumul au DÉMARRAGE du run
        st.last = snap;
        st.context = { used: snap.contextUsed, size: snap.contextSize };
        const delta = diffSnapshots(st.base, snap);
        st.delta = delta;
        upsertUsageRun(db, usageRowFor(run, {
          tokensInput: delta.tokens.input,
          tokensOutput: delta.tokens.output,
          tokensCacheRead: delta.tokens.cacheRead,
          tokensCacheWrite: delta.tokens.cacheWrite,
          tokensReasoning: delta.tokens.reasoning,
          costUsd: delta.costUsd,
          contextUsed: snap.contextUsed,
          contextSize: snap.contextSize,
        }));
        const payload = buildUsagePayload({
          sessionId: String(session.id),
          runId,
          context: st.context,
          run: { tokens: delta.tokens, costUsd: delta.costUsd },
        });
        if (payload) sse.broadcast(session.id, 'usage', payload);
      });
    }

    // Conversion des notifications session/update → entrées journal (texte cumulé par id)
    function handleUpdate(params) {
      if (replaying || !params || !params.update) return;
      const u = params.update;
      const su = u.sessionUpdate;
      const acc = run.acc;
      const now = Date.now();
      switch (su) {
        case 'agent_message_chunk': {
          const mid = u.messageId || 'msg';
          const next = (acc.get(mid) || '') + (u.content && u.content.text ? u.content.text : '');
          acc.set(mid, next);
          // F10 (B7) — id préfixé par le runId : sans messageId du fils, deux runs ne
          // s'écrasent plus (upsert par id) → « acp-msg-<runId>-<mid> »
          pushEntry(session, { id: 'acp-msg-' + runId + '-' + mid, type: 'assistant', role: 'assistant', text: next, ts: now }, runId);
          break;
        }
        case 'agent_thought_chunk': {
          // addendum v7 §16.1.4 — id STABLE par run + texte CUMULÉ via run.acc (clé fixe
          // 'reasoning') : UNE entrée reasoning par run, pas des fragments par messageId
          const key = 'reasoning';
          const next = (acc.get(key) || '') + (u.content && u.content.text ? u.content.text : '');
          acc.set(key, next);
          pushEntry(session, { id: 'acp-reasoning-' + runId, type: 'reasoning', reasoning: next, ts: now }, runId);
          break;
        }
        case 'tool_call': {
          // P2.res — id préfixé par le runId comme toutes les entrées ACP (F10) :
          // « acp-tool-<runId>-<toolCallId> » → deux runs avec le même toolCallId ne
          // s'écrasent plus (upsert par id).
          pushEntry(session, {
            id: 'acp-tool-' + runId + '-' + (u.toolCallId || crypto.randomUUID()),
            type: 'tool',
            name: u.title || u.name || 'outil',
            status: u.status || 'in_progress',
            input: u.rawInput,
            content: u.content,
            ts: now,
          }, runId);
          break;
        }
        case 'tool_call_update': {
          // addendum v7 §16.1.4 — id stable par toolCallId, entrée MISE À JOUR par id
          // (pushEntry fait l'upsert ; on fusionne les champs pour garder l'input initial)
          // P2.res — même préfixe runId que le tool_call : la fusion intra-run reste correcte
          // (même runId → même id), et deux runs ne fusionnent plus entre eux.
          const id = 'acp-tool-' + runId + '-' + u.toolCallId;
          const prev = session.entries.find((e) => e && e.id === id) || {};
          pushEntry(session, {
            ...prev,
            id,
            type: 'tool',
            name: u.title || prev.name || 'outil',
            status: u.status || prev.status,
            output: u.rawOutput !== undefined ? u.rawOutput : prev.output,
            content: u.content !== undefined ? u.content : prev.content,
            error: u.status === 'failed' ? String(u.rawOutput || 'failed') : undefined,
            ts: now,
          }, runId);
          break;
        }
        case 'plan':
          // F10 (B7) — id préfixé par le runId comme les autres entrées ACP
          pushEntry(session, { id: 'acp-plan-' + runId, type: 'plan', entries: u.entries || [], ts: now }, runId);
          break;
        case 'usage_update':
          checkBudgetUsage(u); // P5.5 — dépassement du budget → arrêt du run ('stopped')
          handleUsageUpdate(u); // U1 — capture usage live (best-effort ; ne modifie pas P5.5)
          break;
        case 'current_mode_update':
        case 'config_option_update':
        case 'available_commands_update':
        case 'session_info_update':
          break; // métadonnées : pas d'entrée journal
        default:
          pushEntry(session, { id: 'acp-' + su + '-' + runId + '-' + now, type: 'effect', detail: { kind: su, raw: u }, ts: now }, runId);
      }
    }

    // M14 — lecture NDJSON bufferisée avec plafond (1 Mo) : un fils compromis ne peut pas faire
    // grossir la mémoire du serveur avec une ligne sans fin → kill du fils + run en erreur
    let ndjsonBuf = '';
    const handleAcpLine = (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) {
            p.reject(Object.assign(new Error(msg.error.message || 'acp error'), { acpCode: msg.error.code, acpData: msg.error.data }));
          } else {
            p.resolve(msg.result);
          }
        }
        return;
      }
      if (!msg.method) return;
      if (msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          // P5.6 — handlePermission est async (await d'une approbation interactive) : toute
          // erreur inattendue retombe en refus fail-closed ('cancelled')
          handlePermission(msg).catch((e) => {
            logger.warn('handlePermission erreur:', String((e && e.message) || e).slice(0, 200));
            try { reply(msg.id, { outcome: { outcome: 'cancelled' } }); } catch {}
          });
        } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found', data: { method: msg.method } } });
        return;
      }
      if (msg.method === 'session/update') handleUpdate(msg.params);
    };
    child.stdout.on('data', (chunk) => {
      ndjsonBuf += chunk.toString('utf8');
      if (ndjsonBuf.length > NDJSON_MAX) {
        run.ndjsonOverflow = true;
        logger.warn('buffer NDJSON ACP > plafond (1 Mo), kill du fils', runId);
        ndjsonBuf = '';
        try { child.kill('SIGTERM'); } catch {}
        const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS);
        if (typeof killer.unref === 'function') killer.unref();
        return;
      }
      let idx;
      while ((idx = ndjsonBuf.indexOf('\n')) >= 0) {
        const line = ndjsonBuf.slice(0, idx);
        ndjsonBuf = ndjsonBuf.slice(idx + 1);
        if (line.trim()) handleAcpLine(line);
      }
    });
    child.stderr.on('data', (c) => { if (stderrBuf.length < STDERR_MAX) stderrBuf += c.toString('utf8'); });

    // Séquence principale (async)
    (async () => {
      try {
        const init = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'vibecodeweb', title: 'Skiron', version: '1.0.0' },
        });
        if (!init || init.protocolVersion !== 1) throw new Error('protocolVersion ACP non supportée par vibe-acp');

        let acpSessionId;
        if (session.vibeSessionId) {
          replaying = true;
          try {
            await request('session/load', { sessionId: session.vibeSessionId, cwd: workdirReal, mcpServers: [] });
          } catch (e) {
            // session laissée ouverte/parked par un process précédent (session_busy) :
            // session/resume sait rattacher une session parked
            replaying = false;
            logger.warn('session/load a échoué (' + String(e.message || e).slice(0, 120) + ') — tentative session/resume…');
            await request('session/resume', { sessionId: session.vibeSessionId, cwd: workdirReal });
          }
          replaying = false;
          acpSessionId = session.vibeSessionId;
        } else {
          const r = await request('session/new', { cwd: workdirReal, mcpServers: [] });
          acpSessionId = r.sessionId;
        }
        run.acpSessionId = acpSessionId;
        // M1 — on ne retiente/persiste que des ids sûrs : acpSessionId sert ensuite dans des
        // path.join (scanSubagents, journaux) et comme clé ; hors ^[A-Za-z0-9_-]{1,64}$ → run en erreur
        if (!RE_ID.test(String(acpSessionId || ''))) {
          throw new Error('sessionId retourné par vibe-acp invalide (hors ^[A-Za-z0-9_-]{1,64}$)');
        }
        // poll des subagents (sessions filles) pendant le run → SSE subagents/subagent-entry
        run.subTimer = setInterval(() => pollSubagents(session, run), SUBAGENT_POLL_MS);
        if (typeof run.subTimer.unref === 'function') run.subTimer.unref();
        if (!session.vibeSessionId) {
          session.vibeSessionId = acpSessionId;
          session.updatedAt = new Date().toISOString();
          // P2.6 — meta debouncée : persistée au prochain flush (markMeta), pas de
          // saveSession ici ; finish() la persistera de toute façon (flush final)
          markMeta(session);
        }

        // §48.5 — policy résolue du run (session > platformApprovals[source] > défaut)
        const modeId = runOpts.approvalPolicy;
        if (modeId) {
          await request('session/set_mode', { sessionId: acpSessionId, modeId }).catch((e) => logger.warn('set_mode', modeId, ':', e.message));
        }
        if (session.agent) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'agent', value: session.agent })
            .catch((e) => logger.warn('set_config_option agent', session.agent, ':', e.message));
        }
        // P0-5 — set_config_option model AUSSI sur session resumée : le protocole ACP le
        // supporte à tout moment, ce qui permet de changer de modèle en cours de conversation
        // (PATCH /api/sessions/:id/model). Best-effort : .catch() → warn, jamais bloquant.
        if (session.model) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'model', value: session.model })
            .catch((e) => logger.warn('set_config_option model', session.model, ':', e.message));
        }
        await request('session/set_config_option', { sessionId: acpSessionId, configId: 'max_turns', value: String(config.maxTurns) })
          .catch((e) => logger.warn('set_config_option max_turns:', e.message));
        // P5.5 + P4.6 — budget EFFECTIF du run (runOpts.budget : explicite/job opts.maxPrice/
        // maxTokens, ex. curator P4.6 ou job cron > platformBudgets[source] > v9.budgets global) :
        // set_config_option max_price/max_tokens en best-effort (ignoré si le binaire ne
        // connaît pas la clé — warn, jamais bloquant). 0 = pas de budget → rien envoyé (jamais
        // de max_price 0). Si l'option est ignorée par le binaire, la surveillance serveur de
        // l'usage (usage_update → checkBudgetUsage → arrêt 'stopped' sur dépassement) couvre.
        const effMaxPrice = Number(runOpts.budget && runOpts.budget.maxPrice);
        if (Number.isFinite(effMaxPrice) && effMaxPrice > 0) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'max_price', value: String(effMaxPrice) })
            .catch((e) => logger.warn('set_config_option max_price ignoré:', String(e.message || e).slice(0, 120)));
        }
        const effMaxTokens = Number(runOpts.budget && runOpts.budget.maxTokens);
        if (Number.isFinite(effMaxTokens) && effMaxTokens > 0) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'max_tokens', value: String(Math.trunc(effMaxTokens)) })
            .catch((e) => logger.warn('set_config_option max_tokens ignoré:', String(e.message || e).slice(0, 120)));
        }
        // §48.5 — toolsets par source : `vibe-acp` n'a pas de flag CLI (vibe-acp --help),
        // on passe par set_config_option 'enabled_tools' en best-effort (ignoré si le
        // binaire ne connaît pas cette clé — loggé en warn, jamais bloquant)
        if (runOpts.toolGlobs.length > 0) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'enabled_tools', value: runOpts.toolGlobs })
            .catch((e) => logger.warn('set_config_option enabled_tools ignoré:', String(e.message || e).slice(0, 120)));
        }

        // §16.1.3 + §48.5 — au premier session/prompt d'une session neuve, préfixe le prompt
        // du bloc skills ET du bloc SOUL (injecté au premier message du run uniquement)
        // ordre final = [SOUL] (identité) → bloc mémoire → message
        const textWithMem0 = (firstRun && runOpts.memoryPrefix) ? runOpts.memoryPrefix + text : text;
        // P4.4 — bloc mémoire (consignes + snapshot gelé [MEMORY]/[USER]) : injecté au PREMIER
        // message de la session uniquement, comme le SOUL (la session ACP rechargée garde ce
        // message dans son historique ; le réinjecter ajoutait une copie par tour)
        const textWithMemory = (firstRun && runOpts.promptPrefix) ? runOpts.promptPrefix + textWithMem0 : textWithMem0;
        // v9 vision — mentionne les images dans le texte + blocs image ACP (vibe-acp les projette)
        const imgMention = (Array.isArray(opts.images) && opts.images.length)
          ? '\n\n[Images jointes : ' + opts.images.map((i) => i.name).join(', ') + ']'
          : '';
        const promptText = applySkillsPrefix(session, config, textWithMemory + imgMention, firstRun, logger);
        const res = await request('session/prompt', { sessionId: acpSessionId, prompt: buildPromptBlocks(promptText, opts.images) });
        // fermeture propre : libère la session dans le catalogue (évite « Session is already open » au run suivant)
        try { await request('session/close', { sessionId: acpSessionId }); } catch {}
        try { child.stdin.end(); } catch {}
        finish(runId, stateFromStopReason(res && res.stopReason, run), null, null, null, res);
      } catch (err) {
        // idem en cas d'erreur : on tente de libérer la session avant de mourir
        try { if (run.acpSessionId) await request('session/close', { sessionId: run.acpSessionId }); } catch {}
        try { child.stdin.end(); } catch {}
        finish(runId, run.stopRequested ? 'stopped' : 'error', err, null, null, null);
      }
    })();

    // timeout : SIGTERM, 5 s, puis SIGKILL (comme le pont headless §5.11)
    const timer = setTimeout(() => {
      run.timedOut = true;
      logger.warn('run ACP timeout, SIGTERM', runId);
      try { child.kill('SIGTERM'); } catch {}
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }, config.runTimeoutSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    run.timer = timer;

    child.on('error', (err) => { finish(runId, 'error', err); });
    child.on('close', (code, signal) => {
      if (!run.finished) {
        // M14 — plafond NDJSON dépassé → état error explicite (avec le message)
        finish(
          runId,
          run.ndjsonOverflow ? 'error' : (run.stopRequested ? 'stopped' : (code === 0 ? 'done' : 'error')),
          run.ndjsonOverflow ? new Error('flux NDJSON trop volumineux (plafond 1 Mo dépassé)') : null,
          code, signal
        );
      }
    });

    return runId;
  }

  function stopSession(session) {
    if (!hasActiveRun(session)) return false;
    const run = runs.get(session.activeRunId);
    run.stopRequested = true;
    try { if (run.acpSessionId && run.notify) run.notify('session/cancel', { sessionId: run.acpSessionId }); } catch {}
    try { if (run.child) run.child.kill('SIGTERM'); } catch {}
    return true;
  }

  return { detect, startRun, stopSession, hasActiveRun };
}
