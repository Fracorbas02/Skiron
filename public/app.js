/*
 * Skiron — frontend v4 (style Hermes), vanilla JS ES2022, zéro dépendance, zéro script inline.
 * Addendum v4 §13 (prime sur §12) :
 *   - §13.1 markdown : fonction PURE renderMarkdownToHtml(text) — escapeHtml d'abord, extraction
 *     des fences ``` (placeholders), rendu bloc (titres/listes/tableaux/quote/hr), rendu inline
 *     PARTOUT (cellules de tableau comprises), ordre inline : code spans d'abord, puis images,
 *     liens http(s) seuls, **gras**, *italique*, ~~barré~~ ; réinjection des blocs de code avec
 *     highlight sur code échappé tokenisé. Testée unitairement en node (marqueurs VCW-MD-*).
 *   - §13.2 flux de pensée sobre : chaque entrée non-message = UNE ligne compacte (icône, label,
 *     état ⟳/✓/✗, chevron, × dismiss persisté localStorage vcw-dismissed), clic = déplie les
 *     détails inline (input JSON pretty, output tronqué), mise à jour live par id conservée.
 *   - §13.4/§13.5 section « Outils personnalisés » dans Réglages : CRUD vcw_*, toggle, exporter
 *     JSON, importer JSON, « (Ré)installer dans vibe » (POST /api/tools/install).
 *   - §13.3 note « contexte auto : <homeDir>/agents/<nom> » sous les agents locaux.
 *   - Addendum v8 §18/§20 (frontend) : panneau « Gateway » multi-plateformes dans Réglages
 *     (GET /api/gateway/status → boucle sur les plateformes exposées, telegram/discord… ;
 *     POST …/:platform/toggle, GET/POST/DELETE …/:platform/chats, POST …/:platform/test) ;
 *     « + Synchroniser un dépôt » dans la section Skills de #/agents
 *     (POST /api/skills/sync) ; « Importer une session » à côté de la recherche des
 *     conversations (POST /api/sessions/import, contenu du fichier envoyé UNIQUEMENT là).
 *   - Addendum v8 §19 (frontend) : vue « Kanban » (#/kanban) — sélecteur de board (+/modifier/
 *     supprimer), tableau 4 colonnes (todo/in_progress/blocked/done), modales board / tâche /
 *     détail, déplacements avec note facultative (POST …/move) ; boards + tâches rafraîchis
 *     à l’affichage de la vue et après chaque mutation.
 * Conservé de v3 : équipes multi-agents, agents managés Mistral, MCP dans Réglages, hash routing.
 *
 * Règles de sécurité appliquées ici :
 *  - UN SEUL innerHTML dans tout le fichier : renderMarkdown(), qui n'assigne QUE la sortie de
 *    renderMarkdownToHtml — chaîne où chaque caractère du texte source a d'abord été échappé
 *    (escapeHtml) et où les blocs de code passent par highlightCode (code échappé tokenisé).
 *    Partout ailleurs : createElement + textContent.
 *  - Aucun gestionnaire d'événements inline : addEventListener uniquement (délégation comprise).
 *  - Toute requête mutante part avec le header X-Requested-With: vibecodeweb ; un 401 bascule
 *    sur l'écran de login (le jeton n'est jamais stocké côté client : cookie HttpOnly).
 *  - Liens/images : URL accepté uniquement si la RegExp garantit ^https?:// (rel="noopener").
 */
'use strict';

/* ---------- utilitaires DOM ---------- */
const byId = (id) => document.getElementById(id);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

/* ---------- §46 apparence des agents : couleur + image de profil ----------
 * Couleur effective = couleur choisie dans le profil (profile.color), sinon une couleur stable
 * tirée du nom (palette ci-dessous). Image = GET /api/profiles/<nom>/avatar?v=<avatarRev>.
 * Les variables CSS sont posées via element.style.setProperty (CSSOM, compatible CSP). */
const AGENT_PALETTE = ['#ff7a2f', '#f5a524', '#22c55e', '#14b8a6', '#38bdf8', '#6366f1', '#a855f7', '#ec4899', '#ef4444', '#94a3b8'];
function hashName(str) {
  let h = 0;
  for (const ch of String(str)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h;
}
function profileFor(name) {
  return name ? ((state.profiles || []).find((p) => p.name === name) || null) : null;
}
function agentLook(key, prof) {
  const p = prof || profileFor(key);
  const color = (p && p.color) || AGENT_PALETTE[hashName(key || '?') % AGENT_PALETTE.length];
  const avatarUrl = p && p.hasAvatar ? '/api/profiles/' + encodeURIComponent(p.name) + '/avatar?v=' + (p.avatarRev || 0) : null;
  return { color, avatarUrl };
}
function onColor(hex) {
  const n = parseInt(String(hex).slice(1), 16) || 0;
  const l = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return l > 0.55 ? '#16181d' : '#ffffff';
}
function setAgentVars(node, color) {
  node.style.setProperty('--agent', color);
  node.style.setProperty('--agent-on', onColor(color));
}
function paintAvatar(span, look, letter) {
  span.replaceChildren();
  span.dataset.letter = letter;
  span.classList.add('agent-av');
  setAgentVars(span, look.color);
  if (look.avatarUrl) {
    const img = el('img', 'avatar-img');
    img.alt = '';
    img.src = look.avatarUrl;
    img.addEventListener('error', () => { span.classList.remove('has-img'); span.replaceChildren(document.createTextNode(letter)); });
    span.appendChild(img);
    span.classList.add('has-img');
  } else {
    span.classList.remove('has-img');
    span.textContent = letter;
  }
}

function safeJson(v) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function truncate(s, max) {
  const str = String(s);
  if (str.length <= max) return str;
  return str.slice(0, max) + '\n… (tronqué, ' + str.length + ' caractères au total)';
}

function fmtTs(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? String(ts) : d.toLocaleString('fr-FR');
}
function fmtTime(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}
function fmtRel(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const s = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (s < 10) return 'à l’instant';
  if (s < 60) return 'il y a ' + s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return 'il y a ' + m + ' min';
  const h = Math.floor(m / 60);
  if (h < 24) return 'il y a ' + h + ' h';
  const j = Math.floor(h / 24);
  if (j < 30) return 'il y a ' + j + ' j';
  return d.toLocaleDateString('fr-FR');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }
}

/* ---------- état global ---------- */
const state = {
  meta: null,            // GET /api/meta
  chatSticky: true,      // v9 — scroll « sticky » : on ne ramène en bas que si l'utilisateur y est déjà
  teamSticky: true,      // v9 — idem pour le transcript d'équipe
  pendingImages: [],      // v9 vision — images en attente d'envoi (Ctrl+V / picker) : {name, mimeType, dataUrl, dataBase64}
  settings: null,        // GET /api/settings
  agents: [],            // GET /api/agents (locaux)
  profiles: [],          // GET /api/profiles (profils façon Hermes)
  formColor: '',         // §46 couleur choisie dans le formulaire d'agent ('' = automatique)
  skills: [],            // GET /api/skills (skills ~/.vibe/skills)
  mcp: [],
  tools: [],             // GET /api/tools (outils personnalisés, addendum v4 §13.4)
  gateway: null,         // GET /api/gateway/status → { <platform>:{configured,enabled,polling,chats,lastUpdateId|lastMessageId} } (v8 §18/§20)
  gatewayChats: {},      // platform → GET /api/gateway/<platform>/chats → chats:[{chatId,sessionId,title,createdAt}] (null = erreur)
  gatewayChatErrors: {}, // platform → message d’erreur du GET …/chats
  cronJobs: [],          // GET /api/cron (tâches planifiées façon Hermes, addendum v8)
  taskRunSessions: {},   // jobId -> sessionId du dernier run manuel (POST /api/cron/:id/run → 202)
  kanbanBoards: [],      // GET /api/kanban → boards + taskCounts (kanban façon Hermes, addendum v8 §19)
  kanbanBoardId: null,   // board affiché dans la vue #/kanban
  kanbanBoard: null,     // détail du board courant (GET /api/kanban/boards/:id)
  kanbanTasks: [],       // tâches du board courant
  teams: [],             // GET /api/teams
  projects: [],          // GET /api/projects
  currentProjectId: null,
  currentProject: null,  // détail complet du projet ouvert (GET /api/projects/:id)
  projectMode: null,     // id du projet dans lequel on est « entré » (espace de chat scoping projet), ou null
  folded: new Set(),     // ids de dossiers de la sidebar PROJETS repliés (par défaut tous repliés sauf projectMode)
  projectsAll: false,    // « Afficher plus » : tous les projets de la sidebar (sinon max 5)
  convProjectId: null,   // projet ciblé par le bouton « + » d'un dossier (modale nouvelle conversation)
  mistralStatus: null,   // GET /api/mistral/status
  mistralAgents: [],     // GET /api/mistral/agents
  connectors: [],        // GET /api/mistral/connectors
  sessions: [],
  sessionFilter: '',
  sessionSearch: null,   // résultat actif de GET /api/sessions/search {q,totalSessions,hits} (null = filtre local)
  searchTimer: 0,        // debounce de la recherche serveur (~300 ms)
  searchSeq: 0,          // anti-course : seul le dernier GET lancé peut appliquer son résultat
  currentSessionId: null,
  currentSession: null,  // session courante complète (badges + nom de l'assistant)
  streamFor: null,
  es: null,              // EventSource session courante
  rendered: new Set(),   // clés d'entrées déjà rendues (anti-doublon SSE/reconnexion)
  thoughtEls: new Map(), // clé d’entrée -> ligne de pensée (mise à jour live par id)
  msgEls: new Map(),     // id de message (user/assistant) -> nœud bulle (mise à jour live des deltas)
  busy: false,
  typingEl: null,
  currentAgent: null,
  currentTeamId: null,
  currentTeam: null,     // équipe courante complète (GET /api/teams/:id) — réglages de l'en-tête + autocomplétion @membre
  teamEs: null,
  teamKeys: new Set(),   // dédup des team-entry SSE
  lastTeamMember: null,  // memberIndex du dernier orateur rendu (séparateur de tour)
  teamDetail: false,     // chat d'équipe « sobre » : false = on n'affiche que la réponse + la box
                         // « dernière action » ; true = on rend aussi les lignes pensée/outils
  subs: [],              // subagents de la session courante [{id,title,running,…}]
  subEntries: new Map(), // subId -> Map<entryId, {type,text|name,…}> (lecture seule, dédup par id)
  subPanelOpen: false,
  subModalId: null,  // subagent ouvert dans la modale de détail
  subModalSub: null, // snapshot des métadonnées du subagent de la modale
  pairing: null,     // GET /api/pairing → { config, pending, approved } (v9 §48.2)
  memProfile: '',    // profil sélectionné dans la vue Mémoire (v9 §48.1)
  memKind: 'memory', // onglet actif : memory|user|soul
  memDocs: null,     // { memory, user, soul } du profil courant (GET …/memory)
  analytics: null,  // GET /api/analytics/summary → { days, totals } (v9 §48.6)
  usageDashboard: null, // U3 — GET /api/analytics/usage?days=&group= (×3 ventilations) → { days, groups, totals }
  usageGauge: null, // U3 — jauge de contexte live du chat : { visible, live, runId, contextUsed, contextSize, tokensTotal, costUsd } | null
  settingsV9: null,  // cache local de settings.v9 (GET /api/settings ne l’expose pas encore côté serveur)
};
let selectToken = 0;

/* ---------- helper API (contrat §4 + addendum §11/§12) ---------- */
async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new Error('Serveur inaccessible');
    err.status = 0;
    throw err;
  }
  if (res.status === 401) {
    showLogin();
    const err = new Error('Non authentifié');
    err.status = 401;
    throw err;
  }
  const raw = await res.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = null; }
  }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || ('HTTP ' + res.status);
    const err = new Error(String(msg));
    err.status = res.status;
    err.code = data && data.error;
    throw err;
  }
  return data;
}

/* ---------- bannière ---------- */
let bannerTimer = 0;
function banner(text, isError) {
  const b = byId('banner');
  b.textContent = text;
  b.className = 'banner ' + (isError ? 'error' : 'info');
  b.hidden = false;
  if (bannerTimer) clearTimeout(bannerTimer);
  if (!isError) bannerTimer = setTimeout(() => { b.hidden = true; }, 8000);
}

/* ---------- login / logout ---------- */
function showLogin(msg) {
  closeStream();
  closeTeamStream();
  hideCtxGauge(); // U3 — jauge de contexte réinitialisée à la déconnexion / session expirée
  byId('app').hidden = true;
  byId('login-view').hidden = false;
  const err = byId('login-error');
  if (msg) { err.textContent = msg; err.hidden = false; }
}
function showApp() {
  byId('login-view').hidden = true;
  byId('app').hidden = false;
  // B3 push : push.js rafraîchit l'état du bouton notifications après connexion / boot authentifié.
  window.dispatchEvent(new Event('skiron:auth'));
}

async function onLogin(ev) {
  ev.preventDefault();
  const input = byId('login-token');
  const err = byId('login-error');
  const token = input.value;
  if (!token) return;
  byId('login-submit').disabled = true;
  err.hidden = true;
  try {
    await api('/api/login', { method: 'POST', body: { token } });
    input.value = '';
    showApp();
    await bootData();
    route();
  } catch (e) {
    err.textContent =
      e.status === 401 ? 'Jeton invalide.' :
      e.status === 429 ? 'Trop de tentatives, réessayez dans une minute.' :
      e.message;
    err.hidden = false;
  } finally {
    byId('login-submit').disabled = false;
  }
}

async function onLogout() {
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  state.currentSessionId = null;
  state.streamFor = null;
  state.sessions = [];
  if (state.searchTimer) { clearTimeout(state.searchTimer); state.searchTimer = 0; }
  state.searchSeq++;
  state.sessionSearch = null;
  state.teams = [];
  state.projectMode = null;
  state.folded = new Set();
  state.projectsAll = false;
  state.convProjectId = null;
  clearApprovalCards(); // P5.6
  closeStream();
  closeTeamStream();
  showLogin();
  byId('login-token').focus();
}

/* ---------- chargement meta + settings + agents + teams + mistral ---------- */
function effSettings() {
  const m = state.meta || {};
  const s = state.settings || {};
  return {
    model: s.defaultModel || m.defaultModel || '',
    agent: s.defaultAgent !== undefined && s.defaultAgent !== null ? s.defaultAgent : (m.defaultAgent || ''),
    approval: s.defaultApprovalPolicy || m.defaultApprovalPolicy || '',
  };
}

function modelList() {
  const m = state.meta || {};
  if (Array.isArray(m.models) && m.models.length) return m.models;
  return m.defaultModel ? [m.defaultModel] : [];
}

function updateModelBadge() {
  const eff = effSettings();
  const m = state.meta || {};
  const b = byId('model-badge');
  b.textContent = eff.agent ? eff.model + ' · @' + eff.agent : (eff.model || '—');
  let tip = 'Modèle actif : ' + (eff.model || '—');
  if (eff.agent) tip += '\nAgent : @' + eff.agent;
  if (eff.approval) tip += '\nApprobation : ' + eff.approval;
  if (m.homeDir) tip += '\nDossier : ' + m.homeDir;
  b.title = tip;
}

function fillSelect(sel, options, selectedValue) {
  sel.replaceChildren();
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    if (o.value === selectedValue) opt.selected = true;
    sel.appendChild(opt);
  }
}

function fillModelSelect(sel, withDefault) {
  const eff = effSettings();
  const opts = [];
  if (withDefault) opts.push({ value: '', label: 'Par défaut (' + (eff.model || '—') + ')' });
  for (const mod of modelList()) opts.push({ value: mod, label: mod });
  fillSelect(sel, opts, withDefault ? '' : (eff.model || modelList()[0] || ''));
}

/* ---------- P0-6 : sélecteur de modèle dans le header du chat ----------
 * Permet de changer le modèle d'une session existante en cours de conversation via
 * PATCH /api/sessions/:id/model. Le select est rempli avec modelList() + une option
 * « Par défaut (X) » (value='' → modèle par défaut résolu côté client au moment du PATCH).
 * Visibilité : masqué si aucune session, en mode équipe (currentTeamId) ou pour une session
 * kind='mistral' (modèle fixé par l'agent managé). Désactivé pendant un run actif. */
function fillChatModelSelect() {
  const sel = byId('chat-model-select');
  if (!sel) return;
  const eff = effSettings();
  const opts = [{ value: '', label: 'Par défaut (' + (eff.model || '—') + ')' }];
  for (const mod of modelList()) opts.push({ value: mod, label: mod });
  const s = state.currentSession;
  fillSelect(sel, opts, s && s.model ? s.model : '');
  syncChatModelSelect();
}

function syncChatModelSelect() {
  const sel = byId('chat-model-select');
  if (!sel) return;
  const s = state.currentSession;
  const hidden = !s || !!state.currentTeamId || s.kind === 'mistral';
  sel.hidden = hidden;
  sel.disabled = hidden || state.busy;
  if (!hidden && s) sel.value = s.model || '';
}

async function onChatModelChange() {
  const sel = byId('chat-model-select');
  const id = state.currentSessionId;
  const s = state.currentSession;
  if (!sel || !id || !s) return;
  const requested = sel.value; // '' = « Par défaut »
  const model = requested || effSettings().model; // modèle résolu (jamais vide si un défaut existe)
  const prev = s.model || effSettings().model;    // modèle effectif actuel
  if (!model) { banner('Aucun modèle disponible.', true); syncChatModelSelect(); return; }
  if (model === prev) { syncChatModelSelect(); return; } // pas de changement effectif
  sel.disabled = true;
  try {
    await api('/api/sessions/' + encodeURIComponent(id) + '/model', {
      method: 'PATCH',
      body: { model },
    });
    s.model = model;
    const inList = (state.sessions || []).find((x) => x.id === id);
    if (inList) inList.model = model;
    renderChatBadges();
    banner('Modèle de la conversation : ' + model + '.', false);
  } catch (e) {
    if (e.status !== 401) banner('Changement de modèle : ' + e.message, true);
  } finally {
    syncChatModelSelect(); // revert en cas d'erreur, réactive sinon
  }
}

function fillAgentSelect(sel, withDefault) {
  const eff = effSettings();
  const opts = [];
  opts.push(withDefault
    ? { value: '', label: 'Par défaut (' + (eff.agent || 'aucun') + ')' }
    : { value: '', label: 'Aucun agent' });
  for (const a of state.agents) {
    opts.push({ value: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name });
  }
  fillSelect(sel, opts, withDefault ? '' : (eff.agent || ''));
}

function fillApprovalSelect(sel) {
  const m = state.meta || {};
  const eff = effSettings();
  const policies = Array.isArray(m.approvalPolicies) && m.approvalPolicies.length
    ? m.approvalPolicies
    : ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
  const opts = policies.map((p) => ({ value: p, label: p }));
  fillSelect(sel, opts, eff.approval || policies[0] || '');
}

function fillAllSelects() {
  fillModelSelect(byId('set-model'), false);
  fillAgentSelect(byId('set-agent'), false);
  fillApprovalSelect(byId('set-approval'));
  fillModelSelect(byId('ma-model'), false); // formulaire agent managé Mistral
  fillChatModelSelect(); // P0-6 : sélecteur de modèle dans le header du chat
}

async function loadAgents() {
  const data = await api('/api/agents');
  state.agents = (data && data.agents) || [];
  renderAgentRail();
}

async function refreshSettings() {
  try {
    state.settings = await api('/api/settings');
  } catch (e) {
    if (e.status === 401) throw e;
    state.settings = null;
  }
  updateModelBadge();
  fillAllSelects();
  fillProfileSelects(['set-profile'], (state.settings && state.settings.defaultProfile) || '');
}

async function loadTeams() {
  try {
    const data = await api('/api/teams');
    state.teams = (data && data.teams) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.teams = []; // backend sans route /api/teams (v3 non déployé) : liste vide
  }
  renderProjectSidebar(); // les dossiers PROJETS dépendent aussi des équipes
}

async function loadMistralStatus() {
  try {
    state.mistralStatus = await api('/api/mistral/status');
  } catch (e) {
    if (e.status === 401) throw e;
    state.mistralStatus = null;
  }
}

// Charge agents managés + connecteurs si la clé est configurée (utile au boot pour le
// sélecteur de membres d'équipe, sans attendre d'ouvrir la vue Agents).
async function loadMistralAgentsQuiet() {
  if (!state.mistralStatus || !state.mistralStatus.configured) return;
  try {
    const d = await api('/api/mistral/agents');
    state.mistralAgents = (d && d.agents) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.mistralAgents = [];
  }
  try {
    const c = await api('/api/mistral/connectors');
    state.connectors = (c && c.connectors) || [];
  } catch { state.connectors = []; }
  renderAgentRail();
}

async function bootData() {
  state.meta = await api('/api/meta');
  try { await loadAgents(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await refreshSettings(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await loadTeams(); } catch { /* 401 géré par api() */ }
  try { await loadProjects(); } catch { /* 401 géré par api() */ }
  try { await loadMistralStatus(); } catch { /* idem */ }
  try { await loadMistralAgentsQuiet(); } catch { /* 401 géré par api() */ }
  try { await loadProfiles(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await loadSkills(); } catch { /* 401 géré par api() */ }
  fillAllSelects();
  updateModelBadge();
  renderProjectSidebar();
  updateNewSessionBtn();
  renderAgentRail();
  renderAgentContextNote();
}

/* ---------- routeur de hachage ---------- */
const ROUTES = ['#/chat', '#/teams', '#/agents', '#/tasks', '#/kanban', '#/pairing', '#/memory', '#/analytics', '#/settings', '#/audit'];
const VIEW_IDS = {
  '#/chat': 'chat-view',
  '#/teams': 'view-teams',
  '#/agents': 'view-agents',
  '#/tasks': 'view-tasks',
  '#/kanban': 'view-kanban',
  '#/pairing': 'view-pairing',   // v9 §48.7
  '#/memory': 'view-memory',     // v9 §48.7
  '#/analytics': 'view-analytics', // v9 §48.7
  '#/settings': 'view-settings',
  '#/audit': 'view-audit',
};
function route() {
  let h = location.hash;
  if (!ROUTES.includes(h)) {
    h = '#/chat';
    history.replaceState(null, '', h);
  }
  for (const a of $$('#nav a[data-route]')) {
    a.classList.toggle('active', a.dataset.route === h);
  }
  for (const r of ROUTES) byId(VIEW_IDS[r]).hidden = r !== h;
  const loaders = {
    '#/chat': loadChatView,
    '#/teams': loadTeamsView,
    '#/agents': loadAgentsView,
    '#/tasks': loadTasksView,
    '#/kanban': loadKanbanView,
    '#/pairing': loadPairingView,     // v9 §48.7
    '#/memory': loadMemoryView,       // v9 §48.7
    '#/analytics': loadAnalyticsView, // v9 §48.7
    '#/settings': loadSettingsView,
    '#/audit': loadAuditView,
  };
  loaders[h]();
}

/* ---------- bascule Chat / Bots (sidebar) ----------
 * Remplace les anciens onglets Projets/Agents/Réglages du bandeau : Chat et Bots sont un
 * bouton à deux états en tête de la sidebar. Le mode est COLLANT (indépendant du hash) une
 * fois l'app démarrée : seuls les deux boutons le changent. Ça permet p. ex. d'ouvrir un chat
 * 1:1 avec un agent depuis la sidebar Bots (navigation vers #/chat pour afficher le fil) SANS
 * faire replier la sidebar sur son contenu Chat — on reste visuellement dans « Bots ».
 * Projets reste atteignable depuis l'intérieur de la sidebar Chat (dossiers de projet,
 * déjà existants) ; Agents et Réglages sont reliés entre eux (lien dans Réglages, bouton
 * retour dans Agents) plutôt que présents dans le bandeau. */
function syncSidebarMode(mode) {
  const sb = byId('sidebar');
  if (sb) sb.classList.toggle('mode-bots', mode === 'bots');
  for (const b of $$('.mode-opt')) {
    const on = b.dataset.mode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
}

function setSidebarMode(mode) {
  syncSidebarMode(mode);
  if (mode === 'bots') {
    if (location.hash !== '#/teams') location.hash = '#/teams';
    else loadTeamsView();
  } else {
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
  }
}

// Ouvre directement une salle (équipe) depuis la sidebar Bots : même garde anti-course
// que goToProjectSettings (pendingTeamId consommé par loadTeamsView), pour ne pas se faire
// écraser par le showProjectListView() de fin de loadTeamsView si le hash n'était pas déjà #/teams.
let pendingTeamId = null;
function goToTeamRoom(id) {
  if (!id) return;
  pendingTeamId = id;
  if (location.hash !== '#/teams') location.hash = '#/teams';
  else loadTeamsView();
}

function renderBotsSidebar() {
  const ul = byId('rooms-list');
  if (!ul) return;
  ul.replaceChildren();
  const sorted = [...state.teams].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  if (!sorted.length) {
    ul.appendChild(el('li', 'empty', 'Aucune salle — créez un chat de groupe avec le « + ».'));
    return;
  }
  for (const t of sorted) {
    const li = el('li');
    const btn = el('button', 'session-item room-item' + (t.id === state.currentTeamId ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.id = t.id;
    // §47 : point de statut + titre, puis une ligne de méta discrète (projet · date) — plus de pilules
    const status = t.status || 'idle';
    const statusLabel = TEAM_STATUS_LABEL[status] || status;
    const proj = t.projectId ? (t.projectName || projectNameOf(t.projectId)) : 'Hors projet';
    const row = el('span', 'room-row');
    const dot = el('span', 'status-dot st-' + status);
    dot.setAttribute('aria-label', statusLabel);
    row.appendChild(dot);
    row.appendChild(el('span', 's-title', t.name || 'Équipe'));
    btn.appendChild(row);
    btn.appendChild(el('span', 's-sub', proj + ' · ' + fmtRel(t.updatedAt || t.createdAt)));
    btn.title = (t.name || 'Équipe') + '\nStatut : ' + statusLabel + '\nProjet : ' + proj;
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

function onRoomsListClick(ev) {
  const item = ev.target.closest('button.room-item');
  if (item) goToTeamRoom(item.dataset.id);
}

/* ---------- sessions : liste latérale (recherche + date relative + ✕) ---------- */
async function loadSessions(selectId) {
  const data = await api('/api/sessions');
  state.sessions = (data && data.sessions) || [];
  renderProjectSidebar(); // les dossiers PROJETS dépendent des sessions
  let want = selectId || state.currentSessionId;
  if (!want && state.sessions.length) {
    // scoping projet : pré-sélectionner la plus récente DU PROJET (sans forcer si une session
    // courante existe déjà, même hors projet — on la laisse telle quelle)
    const convs = state.sessions.filter((s) => !s.curator); // jamais une tâche de fond
    const pool = state.projectMode
      ? convs.filter((s) => s.projectId === state.projectMode)
      : convs;
    const src = pool.length ? pool : convs;
    want = [...src].sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0].id;
  }
  renderSessionList();
  if (want && state.streamFor !== want) await selectSession(want);
}

/* ---------- tâches de fond (curation automatique de la mémoire d'un profil) ----------
 * Les sessions dédiées au curator (champ curator) ne sont pas des conversations : elles sont
 * listées à part, ouvertes en lecture seule (bandeau explicatif, pas de composer), et leur
 * lancement / leur fin est signalé par un bandeau sur la conversation qui les a déclenchées
 * (event SSE 'background-task'). */
function renderBackgroundTasks() {
  const sec = byId('bg-section');
  const ul = byId('bg-list');
  if (!sec || !ul) return;
  const tasks = (state.sessions || []).filter((s) => s && s.curator)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  sec.hidden = tasks.length === 0;
  ul.replaceChildren();
  for (const s of tasks) {
    const li = el('li');
    const btn = el('button', 'session-item' + (s.id === state.currentSessionId ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.id = s.id;
    btn.title = 'Tâche de fond : curation automatique de la mémoire du profil « ' + s.curator + ' »';
    btn.appendChild(el('span', 's-title', 'Mémoire de ' + s.curator));
    const meta = el('span', 's-meta');
    if (s.activeRunId) meta.appendChild(el('span', 'badge run', '● curation en cours'));
    else meta.appendChild(el('span', 's-date', 'dernière curation ' + fmtRel(s.updatedAt || s.createdAt)));
    btn.appendChild(meta);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

async function refreshSessionsQuiet() {
  try {
    const data = await api('/api/sessions');
    state.sessions = (data && data.sessions) || [];
    renderSessionList();
  } catch { /* silencieux */ }
}

function onBackgroundTask(d) {
  if (!d || d.kind !== 'memory-curator') return;
  const who = '« ' + String(d.profile || '') + ' »';
  if (d.state === 'running') {
    banner('Tâche de fond : curation de la mémoire de ' + who + ' en cours (l’agent relit l’activité récente et range sa mémoire). Suivi dans « Tâches de fond ».');
  } else if (d.state === 'done') {
    banner('Curation de la mémoire de ' + who + ' terminée' + (d.summary ? ' : ' + d.summary : '.'));
  } else {
    banner('Curation de la mémoire de ' + who + (d.state === 'stopped' ? ' arrêtée.' : ' en échec — voir « Tâches de fond ».'), d.state !== 'stopped');
  }
  refreshSessionsQuiet();
}

function projectNameOf(pid) {
  const p = (state.projects || []).find((x) => x.id === pid);
  return (p && p.name) || pid || '';
}

function renderSessionList() {
  // Recherche serveur active (q >= 2 caractères) : la liste affichée est celle des hits,
  // sinon c'est le filtre local habituel sur state.sessions.
  if (state.sessionSearch) {
    renderSessionSearchResults(state.sessionSearch);
    return;
  }
  renderSearchCount();
  renderBackgroundTasks();
  const ul = byId('session-list');
  ul.replaceChildren();
  const q = state.sessionFilter.trim().toLowerCase();
  const sorted = [...state.sessions].sort((a, b) =>
    // §37 — conversations épinglées d'abord, puis date de mise à jour décroissante
    (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const visible = sorted.filter((s) => {
    // les conversations de projet restent dans leur dossier de la sidebar PROJETS :
    // #session-list = conversations SANS projet + celles du projectMode courant
    if (s.projectId && s.projectId !== state.projectMode) return false;
    if (s.curator) return false; // tâche de fond : section dédiée (renderBackgroundTasks)
    return !q || String(s.title || '').toLowerCase().includes(q) || String(s.id).includes(q);
  });
  if (!visible.length) {
    const msg = state.sessions.length ? 'Aucun résultat.' : 'Aucune session.';
    ul.appendChild(el('li', 'empty', msg));
    return;
  }
  for (const s of visible) {
    const li = el('li');
    const btn = el('button', 'session-item' + (s.id === state.currentSessionId ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.id = s.id;
    btn.appendChild(el('span', 's-title', (s.pinned ? '◆ ' : '') + (s.title || 'Session sans titre'))); // §37 (étoile monochrome)
    const meta = el('span', 's-meta');
    meta.appendChild(el('span', 's-date', fmtRel(s.updatedAt || s.createdAt)));
    if (s.kind === 'mistral') meta.appendChild(el('span', 'badge mistral', 'mistral · ' + (s.mistralAgentId || '')));
    if (s.activeRunId) meta.appendChild(el('span', 'badge run', '● run en cours'));
    btn.appendChild(meta);
    li.appendChild(btn);
    // §37 — épingler/désépingler
    const pin = el('button', 'del', s.pinned ? '◆' : '◇'); // monochrome
    pin.type = 'button';
    pin.dataset.id = s.id;
    pin.dataset.pin = s.pinned ? '1' : '0';
    pin.title = s.pinned ? 'Désépingler la session' : 'Épingler la session';
    li.appendChild(pin);
    const del = el('button', 'del', '✕');
    del.type = 'button';
    del.dataset.id = s.id;
    del.title = 'Supprimer la session';
    li.appendChild(del);
    ul.appendChild(li);
  }
}

/* ---------- recherche plein texte SERVEUR des conversations (GET /api/sessions/search) ----------
 * Complément du filtre local : dès que la saisie fait >= 2 caractères, debounce ~300 ms puis
 * GET /api/sessions/search?q=<texte> → la liste affichée est remplacée par les hits
 * ({ q, totalSessions, hits:[{ sessionId, title, kind, profile, projectId, ts, snippet }] },
 * max 20). Clic sur un hit = même pattern que la liste (button.session-item + dataset.id,
 * donc délégation onSessionListClick inchangée). < 2 caractères → retour au filtre local.
 * 400/erreur API → on retombe sur le filtre local sans casser l'UI. */
function renderSearchCount() {
  const box = byId('session-search-count');
  if (!box) return;
  const r = state.sessionSearch;
  if (!r) { box.hidden = true; box.textContent = ''; return; }
  const n = Array.isArray(r.hits) ? r.hits.length : 0;
  const total = Number(r.totalSessions) || 0;
  box.textContent = n + ' résultat' + (n > 1 ? 's' : '') + ' dans ' + total +
    ' session' + (total > 1 ? 's' : '');
  box.hidden = false;
}

function renderSessionSearchResults(result) {
  renderSearchCount();
  const ul = byId('session-list');
  ul.replaceChildren();
  const hits = Array.isArray(result.hits) ? result.hits : [];
  if (!hits.length) {
    ul.appendChild(el('li', 'empty', 'Aucun résultat pour « ' + (result.q || '') + ' ».'));
    return;
  }
  for (const h of hits) {
    const li = el('li');
    const btn = el('button', 'session-item' + (h.sessionId === state.currentSessionId ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.id = h.sessionId;
    btn.appendChild(el('span', 's-title', h.title || 'Session sans titre'));
    const meta = el('span', 's-meta');
    if (h.ts) meta.appendChild(el('span', 's-date', fmtRel(h.ts)));
    if (h.kind === 'mistral') meta.appendChild(el('span', 'badge mistral', 'mistral'));
    if (h.profile) meta.appendChild(el('span', 'badge mistral', 'profil · ' + h.profile));
    if (h.projectId) meta.appendChild(el('span', 'badge conv-team', 'projet : ' + projectNameOf(h.projectId)));
    btn.appendChild(meta);
    const snip = String(h.snippet || '').replace(/\s+/g, ' ').trim();
    if (snip) btn.appendChild(el('span', 's-snippet', snip.length > 180 ? snip.slice(0, 180) + '…' : snip));
    li.appendChild(btn);
    const del = el('button', 'del', '✕');
    del.type = 'button';
    del.dataset.id = h.sessionId;
    del.title = 'Supprimer la session';
    li.appendChild(del);
    ul.appendChild(li);
  }
}

async function runSessionSearch(q) {
  const seq = ++state.searchSeq;
  try {
    const data = await api('/api/sessions/search?q=' + encodeURIComponent(q));
    if (seq !== state.searchSeq) return; // une recherche plus récente est en cours
    if (byId('session-search').value.trim() !== q) return; // le champ a changé entre-temps
    state.sessionSearch = (data && Array.isArray(data.hits))
      ? data
      : { q, totalSessions: 0, hits: [] };
    renderSessionList();
  } catch (e) {
    if (e.status === 401) return; // api() a déjà basculé sur l'écran de login
    if (seq !== state.searchSeq) return;
    // 400 / erreur API : on garde le filtre local, l'UI ne casse pas
    state.sessionSearch = null;
    renderSessionList();
  }
}

function onSessionSearch() {
  const raw = byId('session-search').value;
  state.sessionFilter = raw;
  const q = raw.trim();
  if (state.searchTimer) { clearTimeout(state.searchTimer); state.searchTimer = 0; }
  if (q.length >= 2) {
    // debounce ~300 ms avant le GET serveur ; la liste affichée est remplacée par les hits
    state.searchTimer = setTimeout(() => {
      state.searchTimer = 0;
      runSessionSearch(q);
    }, 300);
  } else {
    state.searchSeq++; // invalide une éventuelle réponse serveur encore en vol
    state.sessionSearch = null; // < 2 caractères : retour au filtre local habituel
    renderSessionList();
  }
}

/* ---------- import d'une session exportée (JSON, addendum v8 §18.2) ----------
 * Le contenu du fichier n'est envoyé QUE vers POST /api/sessions/import (via api(), donc avec
 * le header X-Requested-With), jamais ailleurs. Réponse 201 { session } → on recharge la liste
 * et on sélectionne la session importée (même pattern que la création de chat : loadSessions(id)
 * puis navigation #/chat). */
async function onSessionImportFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = ''; // permet de re-sélectionner le même fichier
  if (!file) return;
  let parsed;
  try { parsed = JSON.parse(await readFileAsText(file)); }
  catch { banner('« ' + file.name + ' » : JSON invalide, import annulé.', true); return; }
  try {
    const data = await api('/api/sessions/import', { method: 'POST', body: parsed });
    const s = (data && data.session) || {};
    banner('Session importée' + (s.title ? ' : « ' + s.title + ' »' : '') + '.', false);
    await loadSessions(s.id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
  } catch (e) {
    if (e.status !== 401) banner('Import : ' + e.message, true);
  }
}

/* ---------- rail Agents (sidebar) : clic = ouvrir un chat avec cet agent ---------- */
function agentRailItems() {
  const items = [];
  // Profils d'abord (home dédiée + personnalité), puis agents vibe restants, puis managés Mistral
  for (const p of state.profiles || []) {
    const label = p.displayName ? p.displayName + ' (' + p.name + ')' : p.name;
    if (p.kind === 'mistral') {
      if (p.mistralAgentId) items.push({ kind: 'mistral', profile: p.name, agentId: p.mistralAgentId, label });
    } else {
      items.push({ kind: 'vibe', profile: p.name, agent: p.name, label });
    }
  }
  for (const a of state.agents) {
    if ((state.profiles || []).some((p) => p.name === a.name)) continue;
    items.push({ kind: 'vibe', agent: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name });
  }
  for (const a of state.mistralAgents) {
    if ((state.profiles || []).some((p) => p.mistralAgentId === a.id)) continue;
    items.push({ kind: 'mistral', agentId: a.id, label: a.name || a.id });
  }
  return items;
}

function buildAgentRailLi(it) {
  const li = el('li');
  const btn = el('button', 'session-item agent-item kind-' + it.kind);
  btn.type = 'button';
  btn.title = 'Reprendre le dernier chat avec ' + it.label + (it.kind === 'mistral' ? ' (agent managé Mistral)' : ' (agent local vibe)');
  if (it.profile) btn.dataset.profile = it.profile;
  if (it.kind === 'vibe') btn.dataset.agent = it.agent;
  else btn.dataset.agentId = it.agentId;
  const look = agentLook(it.profile || it.agent || it.agentId, it.profile ? profileFor(it.profile) : null);
  if (look.avatarUrl) {
    const av = el('span', 'avatar avatar-xs');
    paintAvatar(av, look, String(it.label || '?').slice(0, 1).toUpperCase());
    btn.appendChild(av);
  } else {
    const dot = el('span', 'a-dot');
    setAgentVars(dot, look.color);
    btn.appendChild(dot);
  }
  btn.appendChild(el('span', 'a-name', it.label));
  li.appendChild(btn);
  const nw = el('button', 'agent-new', '+');
  nw.type = 'button';
  nw.title = 'Nouveau chat avec ' + it.label;
  if (it.profile) nw.dataset.profile = it.profile;
  if (it.kind === 'vibe') nw.dataset.agent = it.agent;
  else nw.dataset.agentId = it.agentId;
  li.appendChild(nw);
  return li;
}

// Rendu dans la liste « Chat » (#agent-rail) ET sa jumelle « Bots » (#agent-rail-bots, chat
// 1:1 rapide depuis la sidebar Bots) — mêmes items, mêmes classes, deux conteneurs distincts.
function renderAgentRail() {
  const items = agentRailItems();
  for (const id of ['agent-rail', 'agent-rail-bots']) {
    const ul = byId(id);
    if (!ul) continue;
    ul.replaceChildren();
    if (!items.length) {
      ul.appendChild(el('li', 'empty', 'Aucun agent — créez-en un dans la vue Agents.'));
      continue;
    }
    for (const it of items) ul.appendChild(buildAgentRailLi(it));
  }
}

async function onAgentRailClick(ev) {
  const nw = ev.target.closest('button.agent-new');
  const btn = ev.target.closest('button.agent-item');
  if (!btn && !nw) return;
  const elBtn = nw || btn;
  const forceNew = Boolean(nw);
  const profile = elBtn.dataset.profile || '';
  // Par défaut : reprendre la dernière conversation existante avec cet agent/profil
  if (!forceNew) {
    const match = profile
      ? (s) => s.profile === profile
      : elBtn.dataset.agentId
        ? (s) => s.kind === 'mistral' && s.mistralAgentId === elBtn.dataset.agentId
        : (s) => s.kind !== 'mistral' && s.agent === elBtn.dataset.agent;
    const existing = [...state.sessions].filter(match)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
    if (existing) {
      await loadSessions(existing.id);
      if (location.hash !== '#/chat') location.hash = '#/chat';
      else route();
      return;
    }
  }
  try {
    let data;
    let label;
    if (profile) {
      data = await api('/api/profiles/' + encodeURIComponent(profile) + '/chat', { method: 'POST', body: {} });
      const p = (state.profiles || []).find((x) => x.name === profile);
      label = (p && (p.displayName || p.name)) || profile;
    } else if (elBtn.dataset.agentId) {
      const a = (state.mistralAgents || []).find((x) => x.id === elBtn.dataset.agentId) || { id: elBtn.dataset.agentId };
      label = a.name || a.id;
      data = await api('/api/sessions', {
        method: 'POST',
        body: { kind: 'mistral', mistralAgentId: a.id, title: label },
      });
    } else {
      label = '@' + elBtn.dataset.agent;
      data = await api('/api/sessions', { method: 'POST', body: { agent: elBtn.dataset.agent, title: label } });
    }
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    banner('Nouveau chat avec ' + label + '.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function updateNewSessionBtn() {
  const btn = byId('new-session-btn');
  if (btn) btn.textContent = state.projectMode ? '+ Nouvelle conversation' : '+ Nouveau chat';
}

async function onNewSession() {
  // En scoping projet, « + Nouvelle conversation » ouvre la modale à 3 choix
  // (POST /api/projects/:id/conversations) au lieu de POST /api/sessions.
  if (state.projectMode) { openConvModal(); return; }
  const btn = byId('new-session-btn');
  btn.disabled = true;
  try {
    // Un clic, aucun champ : workdir = homeDir (~/.vibecodeweb) côté serveur, titre auto au 1er message.
    const data = await api('/api/sessions', { method: 'POST', body: {} });
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- scoping projet (espace de chat d'un projet) ---------- */

// Entre dans le projet : l'UI chat devient scoping projet (liste filtrée, badge, bouton renommé).
async function enterProjectChat(id) {
  state.projectMode = id;
  state.folded.delete(id); // déplier le dossier du projet courant
  // fix §16.3 : pas de session hors projet conservée — loadChatView() prendra la plus
  // récente DU projet (pool projet)
  state.currentSessionId = null;
  renderProjectSidebar();
  updateNewSessionBtn();
  renderSessionList();
  renderChatBadges();
  if (location.hash !== '#/chat') location.hash = '#/chat';
  else await loadChatView();
}

// Quitte le scoping projet : retour à la liste de toutes les conversations.
function exitProjectMode() {
  state.projectMode = null;
  state.folded.clear(); // tous les dossiers replient (règle par défaut : repliés hors projectMode)
  renderProjectSidebar();
  updateNewSessionBtn();
  renderSessionList();
  renderChatBadges();
}

// Demande explicite d'ouvrir les réglages d'un projet (badge ▪ du chat) :
// consommée une fois par loadTeamsView (qui sinon affiche la liste des projets).
let pendingProjectDetailId = null;
function goToProjectSettings(id) {
  if (!id) return;
  pendingProjectDetailId = id;
  if (location.hash !== '#/teams') location.hash = '#/teams';
  else loadTeamsView();
}

/* ---------- modale « Nouvelle conversation » (projet) ---------- */

function openConvModal() {
  const modal = byId('conv-modal');
  if (!modal) return;
  const pid = state.convProjectId || state.projectMode; // « + » d'un dossier > scoping courant
  const p = (state.projects || []).find((x) => x.id === pid) || state.currentProject || {};
  const members = (Array.isArray(p.members) && p.members.length)
    ? p.members
    : (state.profiles || []).map((x) => x.name);
  const opts = members.map((m) => {
    const prof = (state.profiles || []).find((x) => x.name === m);
    return { value: m, label: ((prof && (prof.displayName || prof.name)) || m) };
  });
  fillSelect(byId('conv-agent'), opts, (opts[0] && opts[0].value) || '');
  byId('conv-form').reset();
  onConvTypeChange();
  modal.hidden = false;
  const first = byId('conv-first');
  if (first) first.focus();
}

function closeConvModal() {
  const modal = byId('conv-modal');
  if (modal) modal.hidden = true;
}

/* ---------- modale « Nouvelle salle d'équipe » (bouton « + » de la section Salles (équipes)
 * de la sidebar Bots) : chat de groupe HORS projet — POST /api/teams sans projectId,
 * donc aucun projectContext injecté (seuls le roster + la consigne de la salle le sont). */

function openRoomModal() {
  const modal = byId('room-modal');
  if (!modal) return;
  byId('room-form').reset();
  fillProjectMembers('room-members', []);
  // lien projet OPTIONNEL : défaut « Aucun » = salle hors projet, raccordée aux profils seuls
  const popts = [{ value: '', label: 'Aucun — salle hors projet' }];
  for (const p of (state.projects || [])) popts.push({ value: p.id, label: p.name || p.id });
  fillSelect(byId('room-project'), popts, '');
  modal.hidden = false;
  const name = byId('room-name');
  if (name) name.focus();
}

function closeRoomModal() {
  const modal = byId('room-modal');
  if (modal) modal.hidden = true;
}

async function onRoomSubmit(ev) {
  ev.preventDefault();
  const name = byId('room-name').value.trim();
  if (!name) { banner('Le nom de la salle est requis.', true); return; }
  const agents = checkedProfileMembers('room-members');
  if (!agents.length) { banner('Sélectionnez au moins un agent.', true); return; }
  // « task » est requis par l'API : consigne par défaut = discussion libre
  let task = byId('room-task').value.trim();
  if (!task) task = 'Discussion libre entre les membres de cette salle — aucune tâche imposée, échangez sur ce que vous voulez.';
  // projectId envoyé UNIQUEMENT si un projet est explicitement choisi (défaut : hors projet)
  const projectId = (byId('room-project').value || '').trim();
  // réglages de la salle envoyés à la création (défauts : 6 tours, 25 étapes par tour)
  const maxRounds = Number(byId('room-max-rounds').value);
  const memberMaxTurns = Number(byId('room-member-max-turns').value);
  try {
    const data = await api('/api/teams', {
      method: 'POST',
      body: {
        name,
        task,
        members: agents.map((agent) => ({ kind: 'vibe', agent })),
        maxRounds: Number.isInteger(maxRounds) ? maxRounds : 6,
        memberMaxTurns: Number.isInteger(memberMaxTurns) ? memberMaxTurns : 25,
        ...(projectId ? { projectId } : {}),
      },
    });
    closeRoomModal();
    await loadTeams(); // réaffiche aussi la sidebar Bots (renderProjectSidebar → renderBotsSidebar)
    if (data && data.team) goToTeamRoom(data.team.id);
    banner(projectId ? 'Salle créée et liée au projet choisi.' : 'Salle créée hors projet — discutez avec votre groupe d’agents.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- modale « Nouveau projet » (bouton « + » de la section Projets de la sidebar) ----------
 * #project-modal est placée dans #app APRÈS #layout (sœur des vues) : visible quel que soit
 * le hash. Le form#project-form y a été déplacé (ids inchangés) ; son submit reste câblé sur
 * onProjectSubmit dans wireEvents(). closeProjectModal() est aussi appelable depuis le bloc C
 * (onProjectSubmit, après succès). */
function openProjectModal() {
  const modal = byId('project-modal');
  if (!modal) return;
  const form = byId('project-form');
  if (form) form.reset();
  if (typeof fillProjectMembers === 'function') fillProjectMembers('project-members', []);
  if (typeof fillProfileSelects === 'function') {
    fillProfileSelects(['project-default-profile'], (state.settings && state.settings.defaultProfile) || '');
  }
  modal.hidden = false;
  const name = byId('project-name');
  if (name) name.focus();
}

function closeProjectModal() {
  const modal = byId('project-modal');
  if (modal) modal.hidden = true;
}

/* ---------- modale « Nouvel agent » (bouton « + » #agent-add-btn de la section Agents de la
 * sidebar Chat — PAS dans .sidebar-bots) : POST /api/profiles {name, displayName, description}
 * (§16.2.4). La modale #agent-modal est placée après #layout (pattern #project-modal). */
function openAgentModal() {
  const modal = byId('agent-modal');
  if (!modal) return;
  const form = byId('agent-modal-form');
  if (form) form.reset();
  modal.hidden = false;
  const name = byId('agent-new-name');
  if (name) name.focus();
}

function closeAgentModal() {
  const modal = byId('agent-modal');
  if (modal) modal.hidden = true;
}

async function onAgentModalSubmit(ev) {
  ev.preventDefault();
  const name = byId('agent-new-name').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    banner('Nom invalide : ^[A-Za-z0-9_-]{1,64}$ requis.', true);
    return;
  }
  const body = {
    name,
    displayName: byId('agent-new-display').value.trim() || name,
    description: byId('agent-new-description').value.trim(),
  };
  try {
    await api('/api/profiles', { method: 'POST', body });
    closeAgentModal();
    await loadAgents();
    try { await loadProfiles(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
    if (location.hash !== '#/agents') location.hash = '#/agents';
    else route();
    banner('Agent « ' + name + ' » créé.', false);
  } catch (e) {
    if (e.status === 409) banner('Un profil ou agent « ' + name + ' » existe déjà.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

function onConvTypeChange() {
  const checked = document.querySelector('input[name="conv-type"]:checked');
  const isAgent = !!checked && checked.value === 'agent';
  const lab = byId('conv-agent-label');
  const sel = byId('conv-agent');
  if (lab) lab.hidden = !isAgent;
  if (sel) sel.hidden = !isAgent;
}

async function onConvSubmit(ev) {
  ev.preventDefault();
  const id = state.convProjectId || state.projectMode;
  if (!id) return;
  const checked = document.querySelector('input[name="conv-type"]:checked');
  const type = (checked && checked.value) || 'default';
  const body = { type };
  if (type === 'agent') body.agent = byId('conv-agent').value;
  const firstRaw = byId('conv-first').value;
  if (firstRaw.trim()) body.firstMessage = firstRaw;
  try {
    const data = await api('/api/projects/' + encodeURIComponent(id) + '/conversations',
      { method: 'POST', body });
    closeConvModal();
    state.convProjectId = null; // consommé : retour au scoping projectMode
    if (data && data.session) {
      await loadSessions(data.session.id);
      if (state.currentSessionId !== data.session.id) await selectSession(data.session.id);
      if (location.hash !== '#/chat') location.hash = '#/chat';
      else route();
      if (data.firstMessage) {
        const input = byId('composer-input');
        input.value = data.firstMessage;
        autoResize();
      }
      banner('Conversation créée dans le projet.', false);
    } else if (data && data.team) {
      if (location.hash !== '#/teams') location.hash = '#/teams';
      openTeam(data.team.id);
      banner('Équipe créée dans le projet.', false);
    }
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* §37 — épingler/désépingler une conversation (PATCH {pinned}) puis recharger la sidebar
 * (les épinglées remontent en haut de la liste) */
async function togglePinSession(id, pinned) {
  try {
    await api('/api/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: { pinned } });
    await loadSessions(state.currentSessionId || undefined);
    banner(pinned ? 'Conversation épinglée.' : 'Conversation désépinglée.', false);
  } catch (e) {
    if (e.status !== 401) banner('Épinglage : ' + e.message, true);
  }
}

async function deleteSession(id) {
  if (!confirm('Supprimer cette session et tout son historique ?')) return;
  try {
    await api('/api/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
    if (state.currentSessionId === id) {
      state.currentSessionId = null;
      state.currentSession = null;
      closeStream();
      state.streamFor = null;
      state.typingEl = null;
      state.rendered = new Set();
      state.thoughtEls = new Map();
      state.msgEls = new Map();
      clearApprovalCards(); // P5.6
      byId('chat-log').replaceChildren(el('p', 'empty', 'Créez un chat ou sélectionnez-en une.'));
      byId('session-title').textContent = 'Aucune conversation sélectionnée';
      renderChatBadges();
      setBusy(false);
    }
    await loadSessions();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

// Barre de scoping projet : visible seulement en projectMode, séparée des badges de session
// (boutons statiques, câblés une fois dans wireEvents — ne la recrée pas à chaque rendu).
function renderProjectBar() {
  const bar = byId('project-bar');
  if (!bar) return;
  bar.hidden = !state.projectMode;
  if (state.projectMode) byId('project-bar-name').textContent = projectNameOf(state.projectMode);
}

/* badges de la conversation courante (kind, agent, modèle, approbation, workdir) */
function sessionLook(s) {
  if (!s) return null;
  let prof = profileFor(s.profile) || profileFor(s.agent);
  if (!prof && s.kind === 'mistral' && s.mistralAgentId) {
    prof = (state.profiles || []).find((p) => p.mistralAgentId === s.mistralAgentId) || null;
  }
  const key = (prof && prof.name) || s.agent || (s.kind === 'mistral' ? s.mistralAgentId : null);
  return key ? agentLook(key, prof) : null; // session vibe « nue » : thème par défaut
}
// §46 : la vue chat prend la couleur de l'agent (accent, citations, liens, bouton d'envoi…)
function applyChatTheme() {
  const view = byId('chat-view');
  if (!view) return;
  const look = sessionLook(state.currentSession);
  if (look) {
    view.classList.add('agent-themed');
    setAgentVars(view, look.color);
  } else {
    view.classList.remove('agent-themed');
    view.style.removeProperty('--agent');
    view.style.removeProperty('--agent-on');
  }
  for (const av of $$('#chat-log .msg.assistant .avatar')) {
    if (look) paintAvatar(av, look, av.dataset.letter || av.textContent || '?');
  }
}

function renderChatBadges() {
  renderProjectBar();
  applyChatTheme();
  syncChatModelSelect(); // P0-6 : visibility/état du sélecteur de modèle du header
  const box = byId('chat-badges');
  if (!box) return;
  box.replaceChildren();
  const s = state.currentSession;
  if (!s) return;
  // §45 : une ligne de méta discrète (« Neo · mistral-large · smart-approve ») au lieu d'une
  // rangée de badges ; le détail complet (moteur, profil, dossier) est dans l'infobulle.
  const parts = [];
  const tip = [];
  if (s.kind === 'mistral') {
    const a = (state.mistralAgents || []).find((x) => x.id === s.mistralAgentId);
    parts.push((a && a.name) || s.mistralAgentId || 'Agent Mistral');
    tip.push('Moteur : agent managé Mistral');
  } else {
    if (s.agent) parts.push(s.agent);
    tip.push('Moteur : vibe (local)');
    if (s.agent) tip.push('Agent : @' + s.agent);
  }
  if (s.profile) {
    if (!parts.some((x) => x.toLowerCase() === String(s.profile).toLowerCase())) parts.push(s.profile);
    tip.push('Profil : ' + s.profile);
  }
  if (s.curator) { parts.unshift('tâche de fond'); tip.unshift('Tâche de fond : curation automatique de la mémoire'); }
  if (s.model) { parts.push(s.model); tip.push('Modèle : ' + s.model); }
  if (s.approvalPolicy) { parts.push(s.approvalPolicy); tip.push('Approbation : ' + s.approvalPolicy); }
  if (s.workdir) tip.push('Dossier : ' + s.workdir);
  parts.forEach((txt, i) => {
    if (i) box.appendChild(el('span', 'chat-meta-sep', '·'));
    box.appendChild(el('span', 'chat-meta-item' + (i === 0 && (s.agent || s.kind === 'mistral') ? ' who' : ''), txt));
  });
  box.title = tip.join('\n');
}

async function selectSession(id) {
  const t = ++selectToken;
  state.currentSessionId = id;
  closeStream();
  state.streamFor = null;
  let data;
  try {
    data = await api('/api/sessions/' + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    return;
  }
  if (t !== selectToken) return;
  const s = (data && data.session) || {};
  state.currentSession = s;
  state.streamFor = id;
  byId('session-title').textContent = s.title || (s.kind === 'mistral' ? 'Agent managé ' + (s.mistralAgentId || '') : 'Chat sans titre');
  renderChatBadges();
  const log = byId('chat-log');
  log.replaceChildren();
  state.rendered = new Set();
  state.thoughtEls = new Map();
  state.msgEls = new Map();
  state.typingEl = null;
  clearApprovalCards(); // P5.6 — les cartes d'approbation appartiennent à la session courante
  const entries = Array.isArray(s.entries) ? s.entries : [];
  byId('composer').hidden = !!s.curator; // tâche de fond : lecture seule
  if (s.curator) {
    log.appendChild(el('p', 'empty', 'Tâche de fond, pas une conversation : curation automatique de la mémoire du profil « ' +
      s.curator + ' ». Après un certain nombre de réponses de ce profil (10 par défaut, réglage settings.v9.memory.nudgeInterval ; 0 = désactivé), ' +
      'un agent relit l’activité récente et range sa mémoire courte et ses notes. Ci-dessous, le déroulé de ses passages.'));
  } else if (!entries.length) {
    log.appendChild(el('p', 'empty', 'Aucun message pour l’instant — envoyez un message ci-dessous.'));
  }
  for (const entry of entries) renderEntry(entry);
  state.chatSticky = true;
  scrollChat(true);
  setBusy(!!s.activeRunId);
  initCtxGauge(s); // U3 — état initial de la jauge de contexte (GET usage/runs?limit=1 si run actif)
  renderSessionList();
  state.subs = [];
  state.subEntries = new Map();
  state.subPanelOpen = false;
  closeSubagentModal();
  byId('subagent-panel').hidden = true;
  renderSubagentBar();
  loadSubagents();
  openStream(id);
}

async function refreshSessionQuiet() {
  const id = state.currentSessionId;
  if (!id) return;
  const t = selectToken;
  try {
    const data = await api('/api/sessions/' + encodeURIComponent(id));
    if (t !== selectToken || state.currentSessionId !== id) return;
    const s = (data && data.session) || {};
    state.currentSession = s;
    byId('session-title').textContent = s.title || 'Chat sans titre';
    renderChatBadges();
    for (const entry of s.entries || []) renderEntry(entry);
    setBusy(!!s.activeRunId);
    initCtxGauge(s); // U3 — resync de la jauge (reconnexion SSE / fin de run)
  } catch (e) {
    // status 0 = fetch levé (serveur injoignable) : resync impossible, le run en cours a pu
    // être interrompu → on libère le composer + bannière (§16.2.2). Si le serveur répond
    // encore, c'est le chemin succès ci-dessus qui gère setBusy (jamais false si activeRunId).
    if (e && e.status === 0 && t === selectToken && state.currentSessionId === id) {
      setBusy(false);
      banner('Serveur inaccessible — le run en cours a pu être interrompu.', true);
    }
    /* sinon : 401 → écran de login via api(), autre erreur silencieuse ici */
  }
}

/* ---------- flux SSE session (§4.1) ---------- */
function closeStream() {
  if (state.es) {
    try { state.es.close(); } catch { /* ignore */ }
    state.es = null;
  }
}

function openStream(id) {
  closeStream();
  const es = new EventSource('/api/sessions/' + encodeURIComponent(id) + '/stream');
  state.es = es;

  es.addEventListener('hello', () => { /* accusé de réception : {sessionId} */ });

  // à l'ouverture (et à chaque reconnexion) : les demandes d'autorisation déjà en attente sur
  // cette session sont affichées — sinon une demande émise pendant qu'on regardait une autre
  // session restait invisible jusqu'à son expiration.
  es.onopen = () => { refreshSessionQuiet(); loadPendingApprovals(id); };

  es.addEventListener('entry', (ev) => {
    let entry = null;
    try { entry = JSON.parse(ev.data); } catch { return; }
    renderEntry(entry);
  });

  es.addEventListener('status', (ev) => {
    let st = null;
    try { st = JSON.parse(ev.data); } catch { return; }
    if (!st || !st.state) return;
    if (st.state === 'running') { setBusy(true); showCtxGaugeRun(st.runId); return; } // U3 — jauge visible pendant le run
    if (st.state === 'done' || st.state === 'error' || st.state === 'stopped') {
      setBusy(false);
      hideCtxGauge(); // U3 — jauge masquée hors run actif
      if (st.state === 'error') {
        banner('Run terminé en erreur' + (st.exitCode != null ? ' (code ' + st.exitCode + ')' : '') + '.', true);
      } else if (st.state === 'stopped') {
        banner('Run interrompu.', false);
      }
      refreshSessionQuiet().then(() => renderSelfImproveSummary(st.runId));
      loadSessions().catch(() => { /* 401 géré */ });
    }
  });

  es.addEventListener('error', (ev) => {
    if (ev && ev.data) {
      let d = null;
      try { d = JSON.parse(ev.data); } catch { d = null; }
      banner((d && d.message) || 'Erreur de flux.', true);
    } else {
      // pas de ev.data : connexion perdue, EventSource se reconnecte tout seul → resync
      // de activeRunId depuis le serveur (§16.2.2)
      banner('Connexion au flux perdue, reconnexion…', false);
      refreshSessionQuiet();
    }
  });

  // U3 (CONTRACT-USAGE.md) — jauge de contexte live : événement 'usage' (bloc U1) écouté sur le
  // MÊME canal SSE que 'entry'/'status'. Constaté dans src/core/vibe-acp.js : émis à CHAQUE
  // notification ACP usage_update pendant le run (handleUsageUpdate) ET une dernière fois dans
  // finish() AVANT le broadcast 'status' terminal → la jauge se met à jour à chaque événement.
  es.addEventListener('usage', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    onUsageEvent(d);
  });

  // subagents (sessions filles) : liste + entrées live, lecture seule
  es.addEventListener('subagents', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    state.subs = (d && d.subs) || [];
    renderSubagentBar();
    if (state.subPanelOpen) renderSubagentPanel();
  });
  es.addEventListener('subagent-entry', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    if (!d || !d.subId || !d.entry) return;
    subEntryPut(d.subId, d.entry);
    if (state.subPanelOpen) renderSubagentPanel();
    if (state.subModalId === d.subId) renderSubagentModal();
  });

  // P5.6 — approbations interactives : à chaque demande de permission de l'agent, une carte
  // NON BLOQUANTE (jamais de modale) est empilée en haut du transcript (voir section dédiée
  // ci-dessous : addApprovalCard / decideApproval / resolveApprovalCard).
  es.addEventListener('background-task', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    onBackgroundTask(d);
  });
  es.addEventListener('permission-request', (ev) => {
    let a = null;
    try { a = JSON.parse(ev.data); } catch { return; }
    addApprovalCard(a);
  });
  es.addEventListener('permission-resolved', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    resolveApprovalCard(d);
  });
}

/* ---------- P5.6 — cartes d'approbation du chat (permission-request / permission-resolved) ----------
 * Le serveur (registre ctx.approvals) diffuse sur le stream SSE de la session :
 *   - event 'permission-request'  data = { id, sessionId, runId, toolTitle, options, source, room, createdAt }
 *   - event 'permission-resolved' data = { id, decision, by, … }  (decision ∈ 'allow_once' | 'cancelled')
 * Chaque demande ouverte = UNE carte empilée en haut du transcript (plusieurs demandes simultanées
 * = plusieurs cartes). Décision par POST /api/sessions/:id/approvals/:id { decision } via le helper
 * api() (cookie + X-Requested-With). Erreur 409/404 (déjà décidé / inconnu / expiré) → carte retirée
 * + toast (banner). La carte disparaît à 'permission-resolved', résultat affiché brièvement.
 * XSS : toolTitle/options/labels rendus UNIQUEMENT via textContent — aucun innerHTML ici
 * (le seul innerHTML du fichier reste renderMarkdown, sur texte échappé). */
const APPROVAL_TIMEOUT_MS = 300_000; // contrat P5.6 : timeout serveur 300 s (countdown depuis createdAt)
const approvalCards = new Map(); // approvalId -> { root, timer, removeTimer, deadline, sessionId, buttons, result, decided }

function approvalsBox() {
  // conteneur créé à la volée, inséré juste au-dessus du transcript (#chat-log)
  let box = byId('approvals-box');
  if (!box) {
    box = el('div');
    box.id = 'approvals-box';
    // styles inline (style.css non modifié par cette tâche) : même largeur que la barre des
    // sous-agents, en haut de la colonne de chat
    box.style.setProperty('flex', '0 0 auto');
    box.style.setProperty('width', 'min(var(--chat-w), calc(100% - 64px))');
    box.style.setProperty('margin', '0 auto');
    box.style.setProperty('padding', '10px 0 0');
    box.style.setProperty('display', 'flex');
    box.style.setProperty('flex-direction', 'column');
    box.style.setProperty('gap', '8px');
    const log = byId('chat-log');
    if (log && log.parentNode) log.parentNode.insertBefore(box, log);
    else document.getElementById('chat-view').appendChild(box);
  }
  return box;
}

function approvalDeadline(a) {
  // createdAt peut être un epoch ms (number) ou une date ISO (string) ; repli = maintenant
  const c = a && a.createdAt !== undefined && a.createdAt !== null ? a.createdAt : null;
  const t = typeof c === 'number' ? c : (typeof c === 'string' ? Date.parse(c) : NaN);
  return (Number.isFinite(t) ? t : Date.now()) + APPROVAL_TIMEOUT_MS;
}

function fmtCountdown(msLeft) {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function addApprovalCard(a) {
  if (!a || typeof a !== 'object' || a.id === undefined || a.id === null) return;
  const id = String(a.id);
  const old = approvalCards.get(id);
  if (old) removeApprovalCard(id); // re-émission (reconnexion SSE) : on remplace la carte
  const box = approvalsBox();
  const card = {
    id,
    sessionId: a.sessionId != null ? String(a.sessionId) : state.currentSessionId,
    deadline: approvalDeadline(a),
    timer: 0,
    removeTimer: 0,
    decided: false,
    root: null, cd: null, buttons: [], result: null,
  };
  const root = el('div', 'approval-card');
  root.dataset.approvalId = id;
  root.style.setProperty('border', '1px solid var(--accent-line)');
  root.style.setProperty('background', 'var(--raised)');
  root.style.setProperty('color', 'var(--fg)');
  root.style.setProperty('border-radius', 'var(--r-sm)');
  root.style.setProperty('padding', '10px 12px');
  root.style.setProperty('box-shadow', 'var(--shadow)');

  // ligne d'en-tête : titre de l'outil (textContent uniquement) + countdown du timeout
  const head = el('div');
  head.style.setProperty('display', 'flex');
  head.style.setProperty('align-items', 'center');
  head.style.setProperty('gap', '8px');
  const title = el('strong', null, '◆ ' + String(a.toolTitle || 'Outil demandé')); // §44 : symboles monochromes uniquement (zéro emoji)
  title.style.setProperty('margin-right', 'auto');
  title.style.setProperty('overflow-wrap', 'anywhere');
  const cd = el('span', 'badge', fmtCountdown(card.deadline - Date.now()));
  cd.style.setProperty('color', 'var(--warn)');
  cd.style.setProperty('background', 'var(--warn-soft)');
  cd.title = 'Temps restant avant refus automatique (timeout 300 s, contrat P5.6)';
  head.appendChild(title);
  head.appendChild(cd);
  root.appendChild(head);

  // options proposées par l'agent (labels en textContent uniquement)
  const opts = Array.isArray(a.options) ? a.options : [];
  if (opts.length) {
    const list = el('div');
    list.style.setProperty('margin', '6px 0 0');
    for (const o of opts) {
      const label = (o && typeof o === 'object') ? (o.label != null ? o.label : o.optionId) : o;
      list.appendChild(el('div', 'small dim', '• ' + String(label == null ? '' : label)));
    }
    root.appendChild(list);
  }

  // boutons de décision (jamais de modale : la carte ne bloque pas l'UI)
  const row = el('div', 'btn-row tight');
  const bAllow = el('button', 'btn-mini primary', 'Approuver une fois');
  bAllow.type = 'button';
  bAllow.title = "Décision 'allow_once' (une seule fois)";
  const bDeny = el('button', 'btn-mini danger', 'Refuser');
  bDeny.type = 'button';
  bDeny.title = "Décision 'cancelled' (refus)";
  bAllow.addEventListener('click', () => decideApproval(id, 'allow_once'));
  bDeny.addEventListener('click', () => decideApproval(id, 'cancelled'));
  row.appendChild(bAllow);
  row.appendChild(bDeny);
  root.appendChild(row);

  // ligne de résultat (affichée à la résolution)
  const result = el('div', 'small approval-result');
  result.hidden = true;
  root.appendChild(result);

  card.root = root;
  card.cd = cd;
  card.buttons = [bAllow, bDeny];
  card.result = result;
  card.timer = setInterval(() => {
    const left = card.deadline - Date.now();
    cd.textContent = fmtCountdown(left);
    if (left <= 0) {
      cd.textContent = '0:00';
      clearInterval(card.timer);
      card.timer = 0;
    }
  }, 500);
  approvalCards.set(id, card);
  box.appendChild(root); // les demandes simultanées s'empilent (une carte par demande)
  box.hidden = false;
}

async function decideApproval(id, decision) {
  const card = approvalCards.get(id);
  if (!card || card.decided) return;
  card.decided = true;
  for (const b of card.buttons) b.disabled = true;
  const sid = card.sessionId || state.currentSessionId;
  try {
    await api('/api/sessions/' + encodeURIComponent(sid) + '/approvals/' + encodeURIComponent(id), {
      method: 'POST',
      body: { decision }, // 'allow_once' | 'cancelled'
    });
    // 200 : décision prise côté serveur ; le flux SSE 'permission-resolved' suit (résolution
    // affichée puis carte retirée par resolveApprovalCard)
    showApprovalResult(card, decision === 'allow_once' ? 'Décision envoyée : approuvé une fois…' : 'Décision envoyée : refus…', null);
  } catch (e) {
    // 409 (déjà décidé) / 404 (inconnu ou expiré) / autre erreur : carte retirée + toast
    removeApprovalCard(id);
    if (e && e.status !== 401) banner('Approbation non prise en compte (' + (e.status || 'erreur') + ') : ' + e.message, true);
  }
}

function showApprovalResult(card, text, ok) {
  if (!card || !card.result) return;
  card.result.textContent = text; // textContent uniquement
  card.result.hidden = false;
  if (ok !== null && ok !== undefined) {
    card.result.style.setProperty('color', ok ? 'var(--ok)' : 'var(--ko)');
    card.result.style.setProperty('font-weight', '600');
  }
}

function resolveApprovalCard(d) {
  if (!d || typeof d !== 'object') return;
  const id = String(d.id != null ? d.id : d.approvalId);
  const card = approvalCards.get(id);
  if (!card) return; // déjà retirée (ex. décision locale) : idempotent
  const allow = d.decision === 'allow_once';
  showApprovalResult(card, (allow ? '✓ Approuvé une fois' : '✗ Refusé') + (d.by ? ' (par ' + String(d.by) + ')' : ''), allow);
  for (const b of card.buttons) b.disabled = true;
  if (card.removeTimer) clearTimeout(card.removeTimer);
  // le résultat reste affiché brièvement, puis la carte disparaît
  card.removeTimer = setTimeout(() => removeApprovalCard(id), 2500);
}

function removeApprovalCard(id) {
  const card = approvalCards.get(String(id));
  if (!card) return;
  if (card.timer) clearInterval(card.timer);
  if (card.removeTimer) clearTimeout(card.removeTimer);
  if (card.root) card.root.remove();
  approvalCards.delete(String(id));
  const box = byId('approvals-box');
  if (box && approvalCards.size === 0) box.hidden = true;
}

async function loadPendingApprovals(sessionId) {
  let data = null;
  try {
    data = await api('/api/sessions/' + encodeURIComponent(sessionId) + '/approvals');
  } catch { return; } // silencieux : le flux SSE reste la source des nouvelles demandes
  if (state.currentSessionId !== sessionId) return; // session changée entre-temps
  const list = data && Array.isArray(data.approvals) ? data.approvals : [];
  for (const a of list) {
    if (a && a.id != null && !approvalCards.has(String(a.id))) addApprovalCard(a);
  }
}

function clearApprovalCards() {
  for (const id of [...approvalCards.keys()]) removeApprovalCard(id);
}

function subEntryPut(subId, entry) {
  let m = state.subEntries.get(subId);
  if (!m) { m = new Map(); state.subEntries.set(subId, m); }
  m.set(entry.id || ('k' + m.size), entry); // id présent → écrase l'ancienne version
  if (m.size > 300) m.delete(m.keys().next().value);
}

function subEntriesOf(sub) {
  const m = state.subEntries.get(sub.id);
  if (m && m.size) return [...m.values()];
  return Array.isArray(sub.entries) ? sub.entries : [];
}

/* ---------- barre des sous-agents (au-dessus du composer, lecture seule) ---------- */
function renderSubagentBar() {
  const bar = byId('subagent-bar');
  if (!bar) return;
  const running = (state.subs || []).filter((s) => s.running).length;
  const total = (state.subs || []).length;
  bar.hidden = total === 0;
  byId('subagent-count').textContent = String(running || total);
  const toggle = byId('subagent-toggle');
  toggle.childNodes[0].textContent = '⚙ ';
  toggle.childNodes[2].textContent = running > 0
    ? ' sous-agent(s) en cours '
    : ' sous-agent(s) (terminés) ';
  if (!running && !state.subPanelOpen) byId('subagent-panel').hidden = true;
}

function subEntryLine(e) {
  if (e.type === 'tool') return '± ' + (e.name || 'outil') + (e.status ? ' (' + e.status + ')' : '');
  if (e.type === 'reasoning') return '… ' + String(e.text || '').slice(0, 160);
  if (e.type === 'user') return '○ ' + String(e.text || '').slice(0, 160);
  return String(e.text || '').slice(0, 200);
}

function renderSubagentPanel() {
  const panel = byId('subagent-panel');
  if (!panel) return;
  panel.replaceChildren();
  for (const sub of state.subs || []) {
    const card = el('div', 'subagent-card');
    // en-tête cliquable : mission (preview) + statut + id → ouvre la modale de détail
    const head = el('button', 'subagent-head');
    head.type = 'button';
    head.title = 'Voir le détail complet';
    head.addEventListener('click', () => openSubagentModal(sub.id, sub));
    head.appendChild(el('span', 'sa-title', sub.title || 'sous-agent'));
    head.appendChild(el('span', 'badge ' + (sub.running ? 'run' : 'ok'), sub.running ? 'en cours' : 'terminé'));
    head.appendChild(el('span', 'sa-id', String(sub.id || '').slice(0, 12)));
    head.appendChild(el('span', 'sa-chev', '▸'));
    card.appendChild(head);
    if (sub.workdir) card.appendChild(el('div', 'sa-workdir', sub.workdir));
    const entries = subEntriesOf(sub);
    if (entries.length) {
      card.appendChild(el('div', 'sa-last', 'Dernière action : ' + subEntryLine(entries[entries.length - 1])));
    }
    panel.appendChild(card);
  }
}

/* ---------- modale de détail d'un sous-agent (vue globale, lecture seule) ---------- */
async function openSubagentModal(subId, subSnapshot) {
  state.subModalId = subId;
  state.subModalSub = subSnapshot || null;
  byId('subagent-modal').hidden = false;
  renderSubagentModal();
  // charge l'intégralité du journal du subagent (pas seulement les dernières entrées)
  const id = state.currentSessionId;
  if (!id) return;
  try {
    const d = await api('/api/sessions/' + encodeURIComponent(id) + '/subagents?sub=' + encodeURIComponent(subId) + '&maxEntries=2000');
    const sub = d && Array.isArray(d.subs) && d.subs[0];
    if (sub) {
      state.subModalSub = sub;
      if (Array.isArray(sub.entries)) for (const e of sub.entries) subEntryPut(subId, e);
    }
    renderSubagentModal();
  } catch { /* 401 géré par api() */ }
}

function closeSubagentModal() {
  state.subModalId = null;
  state.subModalSub = null;
  const m = byId('subagent-modal');
  if (m) m.hidden = true;
}

function renderSubagentModal() {
  const subId = state.subModalId;
  if (!subId) return;
  const sub = (state.subs || []).find((s) => s.id === subId) || state.subModalSub || { id: subId };
  byId('subagent-modal-title').textContent = sub.title || ('sous-agent ' + String(sub.id || '').slice(0, 12));
  const meta = byId('subagent-modal-meta');
  meta.replaceChildren();
  meta.appendChild(el('span', null, (sub.running ? '● en cours' : '● terminé') + ' · ' + String(sub.id || '')));
  if (sub.workdir) meta.appendChild(el('span', null, sub.workdir));
  if (sub.startTime) meta.appendChild(el('span', null, 'début : ' + sub.startTime));
  if (sub.endTime) meta.appendChild(el('span', null, 'fin : ' + sub.endTime));
  const body = byId('subagent-modal-body');
  body.replaceChildren();
  const entries = subEntriesOf(sub);
  body.appendChild(el('div', 'se-head', entries.length + ' entrée(s) — lecture seule'));
  const frag = document.createDocumentFragment();
  for (const e of entries.slice(-500)) {
    const kind = e.type || 'assistant';
    const wrap = el('div', 'se-wrap ' + kind);
    if (kind === 'assistant' || kind === 'user') {
      // markdown interprété via renderMarkdown (unique innerHTML, texte échappé avant tout)
      wrap.appendChild(el('div', 'se-label', kind === 'user' ? '○ user' : '● assistant'));
      const md = el('div', 'md');
      renderMarkdown(md, String(e.text || ''));
      wrap.appendChild(md);
    } else if (kind === 'tool') {
      wrap.appendChild(el('div', 'se', '± ' + (e.name || 'outil') + (e.status ? ' (' + e.status + ')' : '')));
    } else {
      wrap.appendChild(el('div', 'se', '… ' + String(e.text || '')));
    }
    frag.appendChild(wrap);
  }
  body.appendChild(frag);
  body.scrollTop = body.scrollHeight;
}

function onSubagentToggle() {
  state.subPanelOpen = !state.subPanelOpen;
  byId('subagent-panel').hidden = !state.subPanelOpen;
  byId('subagent-chev').textContent = state.subPanelOpen ? '▾' : '▸';
  if (state.subPanelOpen) renderSubagentPanel();
}

async function loadSubagents() {
  const id = state.currentSessionId;
  if (!id) {
    state.subs = [];
    state.subEntries = new Map();
    renderSubagentBar();
    return;
  }
  try {
    const d = await api('/api/sessions/' + encodeURIComponent(id) + '/subagents');
    state.subs = (d && d.subs) || [];
    state.subEntries = new Map();
    for (const sub of state.subs) {
      if (Array.isArray(sub.entries)) for (const e of sub.entries) subEntryPut(sub.id, e);
    }
    renderSubagentBar();
    if (state.subPanelOpen) renderSubagentPanel();
  } catch { /* 401 géré par api() */ }
}

/* ---------- markdown riche SÛR — fonction pure renderMarkdownToHtml (§13.1) ----------
 * ORDRE (contrat §13.1) :
 *   1. escapeHtml sur TOUT le texte source ;
 *   2. extraction des blocs de code (fences trois backticks) → placeholders \u0000CB<n>\u0000 ;
 *   3. rendu bloc : titres #, listes (+ tâches - [ ]), tableaux |…| (cellules rendues EN
 *      INLINE à l'étape 4), blockquote >, hr ;
 *   4. rendu inline PARTOUT, y compris dans les cellules de tableau — ordre inline :
 *      code spans `...` EN PREMIER (contenu protégé), puis images, liens (http(s) seuls),
 *      **gras** / __gras__, *italique* / _italique_, ~~barré~~ ;
 *   5. réinjection des blocs de code avec highlight : highlightCode tokenise du code DÉJÀ
 *      échappé et entoure chaque token d'un <span class="tok-*"> (jamais de ré-échappement).
 * La chaîne retournée ne contient de balises brutes que celles produites ici : chaque
 * caractère du texte source est passé par escapeHtml AVANT tout traitement.
 * Les tests unitaires node extraient cette section entre les marqueurs VCW-MD-START/END.
 */
/* ==== VCW-MD-START ==== */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* Highlight syntaxique léger par regex — ENTRÉE DÉJÀ ÉCHAPPÉE (escapeHtml en amont, car
 * l'extraction des fences a lieu APRÈS l'échappement) : on ne rééchappe JAMAIS ici, on ne
 * fait qu'entourer les tokens de <span class="tok-*">. C'est le seul endroit où du HTML
 * est fabriqué à partir de contenu de code : innerHTML UNIQUEMENT sur code échappé tokenisé. */
const CODE_TOKEN_RE = /(\/\/[^\n]*|#[^\n]*|<!--[\s\S]*?-->|&lt;!--[\s\S]*?--&gt;|\/\*[\s\S]*?\*\/)|(&quot;(?:[^&]|&(?!quot;))*?&quot;|&#39;(?:[^&]|&(?!#39;))*?&#39;|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b(const|let|var|function|return|if|else|for|while|do|switch|case|default|break|continue|class|extends|new|delete|typeof|instanceof|in|of|import|from|export|await|async|try|catch|finally|throw|yield|static|def|print|echo|with|as|pass|lambda|global|nonlocal)\b|([A-Za-z_$][\w$]*)(?=\s*\()/g;

function highlightCode(escapedCode) {
  // escapedCode : code DÉJÀ échappé par escapeHtml — on ne rééchappe pas, on tokenise.
  let out = '';
  let last = 0;
  let m;
  const re = new RegExp(CODE_TOKEN_RE.source, 'g');
  while ((m = re.exec(escapedCode)) !== null) {
    if (m.index > last) out += escapedCode.slice(last, m.index);
    const t = m[0];
    let cls = null;
    if (m[1] !== undefined) cls = 'tok-c';
    else if (m[2] !== undefined) cls = 'tok-s';
    else if (m[3] !== undefined) cls = 'tok-n';
    else if (m[4] !== undefined) cls = 'tok-k';
    else if (m[5] !== undefined) cls = 'tok-f';
    out += cls ? '<span class="' + cls + '">' + t + '</span>' : t;
    last = m.index + t.length;
    if (m[0].length === 0) re.lastIndex++; // anti-boucle nulle
  }
  if (last < escapedCode.length) out += escapedCode.slice(last);
  return out;
}

/* Rendu inline sur texte DÉJÀ échappé. Ordre des alternatives = priorité §13.1 :
 * code spans d'abord, puis images, liens (la RegExp exige ^https?://), **gras**, __gras__,
 * *italique*, _italique_ (hors mot), ~~barré~~, et EN DERNIER les mentions @handle (§15.2 :
 * lookbehind pour ne pas matcher l'@ d'un email a@b — les alternatives précédentes, situées
 * plus à gauche, consomment déjà les code spans/liens qui pourraient contenir un @).
 * Les contenus gras/italique/barré sont rendus en inline RÉCURSIVEMENT (jamais rééchappés) :
 * `**gras + `code`**` fonctionne. */
const INLINE_RE = /(`[^`\n]+`)|(!\[[^\]\n]*\]\((https?:\/\/[^\s)]+)\))|(\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^\n]+?)\*\*)|(__([^\n]+?)__)|(\*([^*\n]+?)\*)|((?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_]))|(~~([^\n]+?)~~)|(?<![A-Za-z0-9_@])@([A-Za-z0-9_-]{1,64})/g;

function renderInlineHtml(s) {
  let out = '';
  let last = 0;
  let m;
  // regex LOCALE par appel : la récursion (gras/italique/barré) ne doit pas partagé lastIndex
  const re = new RegExp(INLINE_RE.source, 'g');
  while ((m = re.exec(s)) !== null) {
    out += s.slice(last, m.index);
    if (m[1] !== undefined) {
      out += '<code class="inline-code">' + m[1].slice(1, -1) + '</code>';
    } else if (m[2] !== undefined) {
      out += '<img class="md-img" src="' + m[3] + '" alt="' + m[2].slice(2, m[2].indexOf(']')) + '">';
    } else if (m[4] !== undefined) {
      out += '<a class="md-link" href="' + m[6] + '" target="_blank" rel="noopener noreferrer">' + m[5] + '</a>';
    } else if (m[7] !== undefined) {
      out += '<strong>' + renderInlineHtml(m[8]) + '</strong>';
    } else if (m[9] !== undefined) {
      out += '<strong>' + renderInlineHtml(m[10]) + '</strong>';
    } else if (m[11] !== undefined) {
      out += '<em>' + renderInlineHtml(m[12]) + '</em>';
    } else if (m[13] !== undefined) {
      out += '<em>' + renderInlineHtml(m[14]) + '</em>';
    } else if (m[15] !== undefined) {
      out += '<del>' + renderInlineHtml(m[16]) + '</del>';
    } else if (m[17] !== undefined) {
      // mention @handle (§15.2) — EN DERNIER dans INLINE_RE ; m[17] ne contient que
      // [A-Za-z0-9_-] (texte déjà échappé) donc injection impossible ici.
      out += '<span class="mention">@' + m[17] + '</span>';
    }
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  out += s.slice(last);
  return out;
}

/* ----- parsing des tableaux | a | b | ----- */
function isTableLine(l) {
  const t = l.trim();
  return t.startsWith('|') && t.indexOf('|', 1) !== -1;
}
function parseRow(l) {
  return l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}
function isTableSeparator(l) {
  if (!isTableLine(l)) return false;
  const cells = parseRow(l);
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}
function alignOf(cell) {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  return 'left';
}

function renderListItemHtml(content) {
  const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
  if (task) {
    const done = task[1].toLowerCase() === 'x';
    return '<li class="task' + (done ? ' done' : '') + '"><input type="checkbox" disabled' +
      (done ? ' checked' : '') + '><span>' + renderInlineHtml(task[2]) + '</span></li>';
  }
  return '<li>' + renderInlineHtml(content) + '</li>';
}

/* Rendu bloc sur texte DÉJÀ échappé, ligne par ligne. Les placeholders \u0000CB<n>\u0000
 * (blocs de code extraits) sont émis tels quels comme blocs bruts et réinjectés à la fin. */
function renderBlocksHtml(escaped) {
  const lines = escaped.split('\n');
  let out = '';
  let i = 0;
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    out += '<p class="md-p">' + renderInlineHtml(para.join('\n')) + '</p>';
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = /^\s*\u0000CB(\d+)\u0000\s*$/.exec(line)) !== null) {
      flushPara();
      out += '\u0000CB' + m[1] + '\u0000';
      i++;
      continue;
    }
    if ((m = /^(#{1,6})\s+(.+?)\s*$/.exec(line)) !== null) {
      flushPara();
      const lvl = m[1].length;
      out += '<h' + lvl + ' class="md-h">' + renderInlineHtml(m[2]) + '</h' + lvl + '>';
      i++;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara();
      out += '<hr class="md-hr">';
      i++;
      continue;
    }
    if (i + 1 < lines.length && isTableLine(line) && isTableSeparator(lines[i + 1])) {
      flushPara();
      const aligns = parseRow(lines[i + 1]).map(alignOf);
      const attr = (ci) => (aligns[ci] && aligns[ci] !== 'left' ? ' class="md-ta-' + aligns[ci] + '"' : '');
      out += '<table class="md-table"><thead><tr>';
      parseRow(line).forEach((c, ci) => { out += '<th' + attr(ci) + '>' + renderInlineHtml(c) + '</th>'; });
      out += '</tr></thead><tbody>';
      i += 2;
      while (i < lines.length && isTableLine(lines[i]) && !isTableSeparator(lines[i])) {
        out += '<tr>';
        parseRow(lines[i]).forEach((c, ci) => { out += '<td' + attr(ci) + '>' + renderInlineHtml(c) + '</td>'; });
        out += '</tr>';
        i++;
      }
      out += '</tbody></table>';
      continue;
    }
    // NB : le texte est DÉJÀ échappé ici, donc « > » de la quote apparaît comme « &gt; »
    if (/^\s*&gt;\s?/.test(line)) {
      flushPara();
      const q = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*&gt;\s?/, ''));
        i++;
      }
      out += '<blockquote class="md-quote">' + renderBlocksHtml(q.join('\n')) + '</blockquote>';
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      flushPara();
      out += '<ul class="md-list">';
      while (i < lines.length) {
        const lm = /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (!lm) break;
        out += renderListItemHtml(lm[1]);
        i++;
      }
      out += '</ul>';
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushPara();
      out += '<ol class="md-list">';
      while (i < lines.length) {
        const lm = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]);
        if (!lm) break;
        out += renderListItemHtml(lm[1]);
        i++;
      }
      out += '</ol>';
      continue;
    }
    if (!line.trim()) { flushPara(); i++; continue; }
    para.push(line);
    i++;
  }
  flushPara();
  return out;
}

/* Extraction des blocs de code ``` sur le texte DÉJÀ échappé → placeholders. */
function extractCodeBlocks(escapedText) {
  const lines = escapedText.split('\n');
  const blocks = [];
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) {
      const lang = lines[i].replace(/^\s*```/, '').trim(); // déjà échappé
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++; // fence fermante
      blocks.push({ code: codeLines.join('\n'), lang });
      out.push('\u0000CB' + (blocks.length - 1) + '\u0000');
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return { text: out.join('\n'), blocks };
}

/* Bloc de code complet (en-tête langue + bouton Copier + <pre> highlighté).
 * lang et code sont DÉJÀ échappés (extraction post-escapeHtml) — on ne rééchappe pas. */
function codeBlockHtml(block) {
  return '<div class="code-block"><div class="code-head"><span class="code-lang">' + (block.lang || 'texte') + '</span>' +
    '<button type="button" class="copy-btn">Copier</button></div>' +
    '<pre class="code-pre"><code>' + highlightCode(block.code.replace(/\n$/, '')) + '</code></pre></div>';
}

/* FONCTION PURE TESTABLE EN NODE (contrat §13.1) : texte brut → HTML sûr.
 * Ordre : escapeHtml → extraction fences (placeholders) → blocs → inline partout
 * (cellules de tableau comprises) → réinjection des blocs de code (highlight sur code
 * échappé tokenisé). */
function renderMarkdownToHtml(raw) {
  const text = escapeHtml(String(raw == null ? '' : raw)); // 1) échappement AVANT TOUT
  const ex = extractCodeBlocks(text);                       // 2) fences → placeholders
  let html = renderBlocksHtml(ex.text);                     // 3) blocs + 4) inline partout
  for (let k = 0; k < ex.blocks.length; k++) {              // 5) réinjection des blocs de code
    html = html.split('\u0000CB' + k + '\u0000').join(codeBlockHtml(ex.blocks[k]));
  }
  if (!html) html = '<p class="md-p dim">(vide)</p>';
  return html;
}
/* ==== VCW-MD-END ==== */

/* Rendu markdown dans un conteneur DOM — UNIQUE innerHTML du fichier : la chaîne assignée
 * est produite par renderMarkdownToHtml, où chaque caractère du texte source a d'abord été
 * échappé (escapeHtml) et où les blocs de code ne passent que par highlightCode (code échappé
 * tokenisé). Aucune donnée utilisateur non échappée n'atteint jamais innerHTML (§12.2/§13.1).
 * Le bouton « Copier » des blocs de code est géré par délégation (onLogClick). */
function renderMarkdown(container, raw) {
  container.innerHTML = renderMarkdownToHtml(raw);
}

/* ---------- rendu des entrées vibe (§12.1) ---------- */
function classifyEntry(e) {
  if (!e || typeof e !== 'object') return 'other';
  const type = String(e.type || '').toLowerCase();
  const role = String(e.role || '').toLowerCase();
  if (type === 'effect') return 'effect';
  if (role === 'user' || type === 'user' || type === 'user_message' || type === 'prompt') return 'user';
  if (type.includes('reason') || type.includes('think')) return 'reasoning';
  if (type.includes('tool')) return 'tool';
  if (role === 'assistant' || type === 'message' || type.includes('assistant') ||
      type.includes('text') || type.includes('delta')) return 'assistant';
  return 'other';
}

function extractText(e) {
  const c = e.text ?? e.content ?? e.message ?? e.delta ?? e.reasoning ?? '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (typeof b === 'string') return b;
      if (b && typeof b === 'object') {
        if (typeof b.text === 'string') return b.text;            // {type:'text', text}
        if (typeof b.content === 'string') return b.content;
        if (typeof b.reasoning === 'string') return b.reasoning;
        return safeJson(b);
      }
      return String(b);
    }).filter(Boolean).join('\n');
  }
  if (c && typeof c === 'object') {
    if (typeof c.text === 'string') return c.text;
    return safeJson(c);
  }
  return String(c);
}

function entryTs(e) {
  return e.ts || e.timestamp || e.time || e.createdAt || null;
}

function msgActions(text, ts) {
  const row = el('div', 'msg-actions');
  const cp = el('button', 'msg-act', 'Copier');
  cp.type = 'button';
  cp.addEventListener('click', async () => {
    const ok = await copyText(text);
    cp.textContent = ok ? 'Copié ✓' : 'Échec';
    setTimeout(() => { cp.textContent = 'Copier'; }, 1500);
  });
  row.appendChild(cp);
  if (ts) {
    const tm = el('span', 'msg-act time', fmtTime(ts));
    tm.title = fmtTs(ts);
    row.appendChild(tm);
  }
  return row;
}

function assistantName() {
  const s = state.currentSession || {};
  if (s.kind === 'mistral') {
    const a = (state.mistralAgents || []).find((x) => x.id === s.mistralAgentId);
    return (a && a.name) || 'Agent Mistral';
  }
  if (s.agent) return '@' + s.agent;
  return 'Vibe';
}

function buildMessage(entry, kind) {
  const text = extractText(entry);
  const name = kind === 'user' ? 'Vous' : assistantName();
  const wrap = el('div', 'msg ' + kind);
  const head = el('div', 'msg-head');
  const av = el('span', 'avatar ' + kind, kind === 'user' ? 'V' : name.replace(/^@/, '').slice(0, 1).toUpperCase());
  av.dataset.letter = av.textContent;
  if (kind !== 'user') {
    const look = sessionLook(state.currentSession);
    if (look) paintAvatar(av, look, av.dataset.letter);
  }
  head.appendChild(av);
  head.appendChild(el('span', 'role', name));
  const ts = entryTs(entry);
  if (ts) head.appendChild(el('span', 'msg-time', fmtTime(ts)));
  wrap.appendChild(head);
  const body = el('div', 'msg-body');
  renderMarkdown(body, text);
  wrap.appendChild(body);
  // v9 vision — vignettes des images jointes à un message user
  if (kind === 'user' && Array.isArray(entry.images) && entry.images.length) {
    wrap.appendChild(buildMsgImages(entry.images));
  }
  wrap.appendChild(msgActions(text, ts));
  return wrap;
}

/* v9 vision — galerie de vignettes d'un message (images servies par /api/sessions/:id/files/:name).
 * F14 (audit B9) : le serveur renomme chaque image collée en nom UNIQUE (jamais d'écrasement :
 * « image.png » → « image-2.png »…), et c'est CE nom final, annoté dans l'entrée par le
 * serveur, qui est utilisé ici pour l'URL de la vignette — jamais le nom d'origine du presse-papiers. */
function buildMsgImages(images) {
  const gal = el('div', 'msg-images');
  for (const im of images) {
    if (!im || !im.name || !state.currentSessionId) continue;
    const img = el('img', 'msg-img');
    img.src = '/api/sessions/' + encodeURIComponent(state.currentSessionId) + '/files/' + encodeURIComponent(im.name);
    img.alt = im.name;
    img.loading = 'lazy';
    gal.appendChild(img);
  }
  return gal;
}

/* v9 — mise à jour en place d'un message existant (deltas de streaming) : seul le .msg-body
 * est re-rendu, le nœud n'est pas recréé → plus de clignotement. */
function updateMessageInPlace(node, entry) {
  const body = node.querySelector('.msg-body');
  if (body) renderMarkdown(body, extractText(entry));
  // v9 vision — refresh des vignettes si l'entrée annotée en porte
  if (Array.isArray(entry.images) && entry.images.length) {
    let gal = node.querySelector('.msg-images');
    if (!gal) {
      gal = buildMsgImages(entry.images);
      const actions = node.querySelector('.msg-actions');
      node.insertBefore(gal, actions || null);
    } else {
      gal.replaceChildren();
      for (const child of buildMsgImages(entry.images).childNodes) gal.appendChild(child);
    }
  }
  const ts = entryTs(entry);
  const timeEl = node.querySelector('.msg-time');
  if (ts && timeEl) timeEl.textContent = fmtTime(ts);
}

/* ---------- flux de pensée sobre (§13.2) ----------
 * Chaque entrée NON-message (effect, reasoning, tool, callback ou type inconnu) = UNE ligne
 * compacte : icône + label court + état (⟳ animé / ✓ / ✗) + chevron + bouton × (dismiss
 * persisté en localStorage "vcw-dismissed"). Clic sur la ligne → déplie les détails inline
 * (input en JSON pretty, output stdout/stderr tronqué). Mise à jour live par id conservée
 * (running → completed). Plus de grosses cartes séparées. */
const DISMISS_KEY = 'vcw-dismissed';
function getDismissed() {
  try {
    const arr = JSON.parse(localStorage.getItem(DISMISS_KEY) || '[]');
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}
function addDismissed(key) {
  const s = getDismissed();
  s.add(key);
  try { localStorage.setItem(DISMISS_KEY, JSON.stringify(Array.from(s))); } catch { /* quota */ }
}

function thoughtIcon(e, kind) {
  if (kind === 'reasoning') return '…';
  if (kind === 'tool') return '±';
  if (kind === 'other') return '□';
  const k = String(((e.detail && (e.detail.kind || e.detail.toolName)) || e.title || '')).toLowerCase();
  if (/bash|shell|cmd|exec|terminal|run/.test(k)) return '❯';
  if (/file|read|write|edit|fs|path|glob/.test(k)) return '≡';
  if (/web|http|fetch|url|browse|scrap/.test(k)) return '@';
  if (/search|grep|find|lookup/.test(k)) return '?';
  if (/mcp|connector|plugin|tool/.test(k)) return '↔';
  if (/git/.test(k)) return '*';
  if (/image|img|vision/.test(k)) return '▫';
  return '⚙';
}

/* v9 — auto-amélioration façon Hermes : un appel d'outil vcw_memory_write / vcw_soul_write /
 * vcw_skill_write est signalé dans le transcript par un label dédié + la classe .selfimprove
 * (ligne accentuée ✦), et un bandeau « Self-improvement review » récapitule le run en fin de
 * transcript (renderSelfImproveSummary, appelé sur le statut terminal du run). */
function renderSelfImproveSummary(runId) {
  const log = byId('chat-log');
  if (!log || !state.currentSession) return;
  const key = 'si-summary:' + (runId || 'norun');
  if (state.rendered.has(key)) return;
  const labels = [];
  const seen = new Set();
  for (const e of state.currentSession.entries || []) {
    if (classifyEntry(e) !== 'tool') continue;
    const si = selfImproveLabel(e);
    if (si && !seen.has(si)) { seen.add(si); labels.push(si); }
  }
  if (!labels.length) return;
  state.rendered.add(key);
  const line = el('div', 'thought selfimprove selfimprove-summary');
  line.dataset.key = key;
  line.appendChild(el('span', 'thought-icon', '✦'));
  line.appendChild(el('span', 'thought-text', 'Self-improvement review — ' + labels.join(' · ')));
  log.appendChild(line);
  scrollChat();
}
const SELF_IMPROVE_TOOLS = {
  vcw_memory_write: (a) => 'Mémoire mise à jour' + (a && a.profile ? ' — profil ' + a.profile : '') + (a && a.kind && a.kind !== 'memory' ? ' (' + a.kind + ')' : ''),
  vcw_soul_write: (a) => 'Personnalité (SOUL) mise à jour' + (a && a.profile ? ' — profil ' + a.profile : ''),
  vcw_skill_write: (a) => 'Skill écrite' + (a && a.name ? ' — ' + a.name : ''),
};
function toolNameOf(e) {
  const raw = String(
    e.name || e.toolName ||
    (e.tool && typeof e.tool === 'object' && e.tool.name) ||
    (e.function && typeof e.function === 'object' && e.function.name) || '',
  );
  // v9 — les outils MCP arrivent préfixés « mcp_<serveur>.<outil> » (ex. mcp_vibecodeweb_tools.vcw_memory_write)
  return raw.replace(/^mcp_[A-Za-z0-9_-]+[._]/, '');
}
function toolArgsOf(e) {
  if (e.arguments && typeof e.arguments === 'object') return e.arguments;
  if (e.args && typeof e.args === 'object') return e.args;
  if (e.input && typeof e.input === 'object') return e.input;
  return {};
}
function selfImproveLabel(e) {
  const fn = SELF_IMPROVE_TOOLS[toolNameOf(e)];
  return fn ? fn(toolArgsOf(e)) : null;
}

function thoughtLabel(e, kind) {
  if (kind === 'reasoning') return 'Raisonnement';
  if (kind === 'tool') {
    const si = selfImproveLabel(e);
    if (si) return si;
    const name = e.name || e.toolName ||
      (e.tool && typeof e.tool === 'object' && e.tool.name) ||
      (e.function && typeof e.function === 'object' && e.function.name) || '';
    let label = 'Outil' + (name ? ' : ' + name : '');
    // édition de fichier → « — <fichier> (+a −d) » dans le label replié
    const diff = extractFileDiff(e);
    if (diff) {
      const stats = diffLines(diff.oldStr, diff.newStr, 0);
      label += ' — ' + diff.path.split('/').pop() + (stats ? ` (+${stats.adds} −${stats.dels})` : '');
    }
    return label;
  }
  const d = e.detail || {};
  const disp = d.display || {};
  const verb = disp.settledVerb || disp.verb || '';
  const msg = disp.settledMessage || disp.message || disp.summary || e.title || d.toolName || e.type || 'effet';
  return String(verb ? verb + ' ' + msg : msg).trim() || 'effet';
}

function thoughtStatusOf(e, kind) {
  if (kind === 'effect') return (e.state || {}).status;
  // tool : statut ACP (pending/in_progress/completed/failed) prioritaire, sinon error/completed
  if (kind === 'tool') {
    if (e.status) return String(e.status);
    return (e.error !== undefined || e.isError === true) ? 'error' : 'completed';
  }
  return '';
}

function setThoughtState(stEl, status) {
  const s = String(status || '').toLowerCase();
  stEl.className = 'thought-state';
  if (s === 'running' || s === 'pending' || s === 'in_progress') {
    stEl.classList.add('run');
    stEl.textContent = '⟳';
    stEl.title = 'en cours…';
  } else if (s === 'completed' || s === 'done' || s === 'success' || s === 'ok') {
    stEl.classList.add('ok');
    stEl.textContent = '✓';
    stEl.title = 'terminé';
  } else if (s === 'error' || s === 'failed' || s === 'cancelled' || s === 'canceled') {
    stEl.classList.add('ko');
    stEl.textContent = '✗';
    stEl.title = 'erreur';
  } else {
    stEl.textContent = '•';
    stEl.title = s || 'état inconnu';
  }
}

/* ---------- diff inline des éditions de fichiers (outils edit/write_file/…) ---------- */
function parseMaybeJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

// Extrait {path, oldStr, newStr, isWrite} d'une entrée tool d'édition de fichier, sinon null.
// Sources, par priorité : 1) part ACP {type:'diff', path, oldText?, newText?} dans content ;
// 2) input/args/arguments (objet ou string JSON, clés snake_case OU camelCase) ;
// 3) output d'écriture {filePath, content, previousContent?}
function extractFileDiff(e) {
  if (!e || typeof e !== 'object') return null;
  const pick = (o) => {
    if (!o || typeof o !== 'object') return null;
    const path = o.file_path || o.filePath || o.path || o.filename || o.fileName;
    if (typeof path !== 'string' || !path) return null;
    const oldV = o.old_string !== undefined ? o.old_string : o.oldString !== undefined ? o.oldString
      : o.oldText !== undefined ? o.oldText : o.previousContent;
    const newV = o.new_string !== undefined ? o.new_string : o.newString !== undefined ? o.newString
      : o.newText !== undefined ? o.newText : o.new_content !== undefined ? o.new_content : o.content;
    const name = String(e.name || e.toolName || '');
    const looksEdit = /edit|write|patch|apply|str_replace|replace/i.test(name) ||
      oldV !== undefined || newV !== undefined;
    if (!looksEdit) return null;
    if (typeof newV !== 'string' && typeof oldV !== 'string') return null;
    return {
      path,
      oldStr: typeof oldV === 'string' ? oldV : '',
      newStr: typeof newV === 'string' ? newV : '',
      isWrite: oldV === undefined,
    };
  };
  if (Array.isArray(e.content)) {
    for (const p of e.content) {
      if (p && p.type === 'diff' && typeof p.path === 'string' && p.path) {
        return {
          path: p.path,
          oldStr: typeof p.oldText === 'string' ? p.oldText : '',
          newStr: typeof p.newText === 'string' ? p.newText : '',
          isWrite: p.oldText === undefined,
        };
      }
    }
    // part content avec arguments_json embarqué
    for (const p of e.content) {
      const aj = p && (p.arguments_json || p.argumentsJson);
      if (aj !== undefined) {
        const r = pick(parseMaybeJson(aj));
        if (r) return r;
      }
    }
  }
  for (const v of [e.input, e.args, e.arguments]) {
    const r = pick(parseMaybeJson(v));
    if (r) return r;
  }
  const out = parseMaybeJson(e.output);
  if (out && typeof out === 'object') {
    const r = pick(out.result && typeof out.result === 'object' ? out.result : out);
    if (r) return r;
    if (typeof out.filePath === 'string' && typeof out.content === 'string') {
      return {
        path: out.filePath,
        oldStr: typeof out.previousContent === 'string' ? out.previousContent : '',
        newStr: out.content,
        isWrite: !out.previousContent,
      };
    }
  }
  return null;
}

// Mini-diff ligne par ligne (prefix/suffix communs), retourne null si trop gros
function diffLines(oldStr, newStr, maxLines = 400) {
  // split en lignes ; une chaîne vide = 0 ligne, un "\n" final ne crée pas de ligne fantôme
  const splitLines = (s) => {
    if (s === '') return [];
    const ls = String(s).split('\n');
    if (ls.length && ls[ls.length - 1] === '') ls.pop();
    return ls;
  };
  const a = splitLines(oldStr);
  const b = splitLines(newStr);
  if (a.length + b.length > 8000) return null;
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const raw = [];
  for (let i = 0; i < pre; i++) raw.push({ t: 'ctx', text: a[i] });
  for (const l of midA) raw.push({ t: 'del', text: l });
  for (const l of midB) raw.push({ t: 'add', text: l });
  for (let i = a.length - suf; i < a.length; i++) raw.push({ t: 'ctx', text: a[i] });
  // compresse les runs de contexte > 6 lignes (garde 3 au début et 3 à la fin du run)
  const lines = [];
  let run = [];
  const flushRun = () => {
    if (run.length > 6) {
      for (const l of run.slice(0, 3)) lines.push(l);
      lines.push({ t: 'skip', text: '… ' + (run.length - 6) + ' lignes identiques …' });
      for (const l of run.slice(-3)) lines.push(l);
    } else {
      for (const l of run) lines.push(l);
    }
    run = [];
  };
  for (const l of raw) {
    if (l.t === 'ctx') run.push(l);
    else { flushRun(); lines.push(l); }
  }
  flushRun();
  return { lines: lines.slice(0, maxLines), adds: midB.length, dels: midA.length, truncated: lines.length > maxLines };
}

function renderFileDiff(container, diff, stats) {
  const det = el('details', 'file-diff');
  det.open = true;
  const base = diff.path.split('/').pop();
  const sum = el('summary', null, '✎ ' + base + '  (+' + stats.adds + ' −' + stats.dels + ')' + (stats.truncated ? ' …' : ''));
  sum.title = diff.path;
  det.appendChild(sum);
  const box = el('div', 'diff');
  for (const l of stats.lines) {
    const prefix = l.t === 'add' ? '+ ' : l.t === 'del' ? '− ' : l.t === 'skip' ? '' : '  ';
    box.appendChild(el('div', 'diff-line ' + l.t, prefix + l.text));
  }
  det.appendChild(box);
  container.appendChild(det);
}

function fillThoughtBody(body, e, kind) {
  body.replaceChildren();
  if (kind === 'reasoning') {
    const md = el('div', 'thought-md');
    renderMarkdown(md, extractText(e));
    body.appendChild(md);
    return;
  }
  const addPre = (label, content, cls) => {
    body.appendChild(el('div', 'thought-label', label));
    const pre = el('pre', 'thought-io ' + (cls || ''));
    pre.appendChild(el('code', null, content));
    body.appendChild(pre);
  };
  if (kind === 'effect') {
    const d = e.detail || {};
    const st = e.state || {};
    if (d.input !== undefined) addPre('Entrée', truncate(safeJson(d.input), 4000));
    const out = st.output !== undefined ? st.output : e.output;
    if (out !== undefined) {
      let txt;
      if (out && typeof out === 'object') {
        const parts = [];
        if (out.stdout !== undefined) parts.push('--- stdout ---\n' + truncate(String(out.stdout), 2000));
        if (out.stderr !== undefined) parts.push('--- stderr ---\n' + truncate(String(out.stderr), 2000));
        if (out.result !== undefined) parts.push('--- result ---\n' + truncate(safeJson(out.result), 2000));
        txt = parts.length ? parts.join('\n') : truncate(safeJson(out), 4000);
      } else {
        txt = truncate(String(out), 4000);
      }
      addPre('Sortie', txt);
    }
    const err = st.error !== undefined ? st.error : e.error;
    if (err !== undefined && err !== null) addPre('Erreur', truncate(typeof err === 'string' ? err : safeJson(err), 2000), 'err');
    if (!body.firstChild) addPre('Détail', truncate(safeJson(e), 6000));
    return;
  }
  // tool / other (« Entrée : callback »…) : JSON pretty des champs pertinents
  const payload = {};
  for (const k of ['name', 'toolName', 'input', 'args', 'arguments', 'result', 'output', 'response', 'content', 'error']) {
    if (e[k] !== undefined) payload[k] = e[k];
  }
  // édition de fichier → diff inline repliable, puis le brut en <details>
  if (kind === 'tool') {
    const diff = extractFileDiff(e);
    const stats = diff ? diffLines(diff.oldStr, diff.newStr) : null;
    if (diff && stats) {
      renderFileDiff(body, diff, stats);
      const raw = el('details', 'file-diff-raw');
      raw.appendChild(el('summary', null, 'Détail brut'));
      const pre = el('pre', 'thought-io');
      pre.appendChild(el('code', null, truncate(safeJson(payload), 6000)));
      raw.appendChild(pre);
      body.appendChild(raw);
      return;
    }
  }
  addPre('Détail', truncate(Object.keys(payload).length ? safeJson(payload) : safeJson(e), 6000));
}

function buildThoughtLine(e, kind, key) {
  const root = el('div', 'thought kind-' + kind);
  root.dataset.key = key;
  root.appendChild(el('span', 'thought-icon', thoughtIcon(e, kind)));
  const label = el('button', 'thought-text', thoughtLabel(e, kind));
  label.type = 'button';
  label.title = 'Cliquer pour déplier/replier les détails';
  root.appendChild(label);
  const chevron = el('span', 'thought-chevron', '▸');
  root.appendChild(chevron);
  const stateEl = el('span', 'thought-state');
  setThoughtState(stateEl, thoughtStatusOf(e, kind));
  root.appendChild(stateEl);
  const x = el('button', 'thought-x', '×');
  x.type = 'button';
  x.title = 'Masquer cette ligne (mémo localStorage)';
  root.appendChild(x);
  const body = el('div', 'thought-body');
  body.hidden = true;
  fillThoughtBody(body, e, kind);
  root.appendChild(body);
  return { root, label, chevron, stateEl, body };
}

function updateThoughtLine(parts, e, kind) {
  parts.label.textContent = thoughtLabel(e, kind);
  setThoughtState(parts.stateEl, thoughtStatusOf(e, kind));
  if (!parts.body.hidden) fillThoughtBody(parts.body, e, kind); // détail mis à jour live s'il est déplié
}

/* Clic délégué sur le journal de chat : bouton Copier des blocs de code, × dismiss des
 * lignes de pensée, dépliage/repliage des lignes de pensée. */
function onChatLogClick(ev) {
  const cb = ev.target.closest('.copy-btn');
  if (cb) {
    const block = cb.closest('.code-block');
    const codeEl = block && block.querySelector('pre code');
    copyText(codeEl ? codeEl.textContent : '').then((ok) => {
      cb.textContent = ok ? 'Copié ✓' : 'Échec';
      cb.classList.toggle('ok', ok);
      setTimeout(() => { cb.textContent = 'Copier'; cb.classList.remove('ok'); }, 1600);
    });
    return;
  }
  const x = ev.target.closest('.thought-x');
  if (x) {
    const root = x.closest('.thought');
    if (root && root.dataset.key) {
      addDismissed(root.dataset.key);
      state.thoughtEls.delete(root.dataset.key);
      state.rendered.delete(root.dataset.key);
      root.remove();
    }
    return;
  }
  const th = ev.target.closest('.thought');
  if (th) {
    const body = th.querySelector('.thought-body');
    const chev = th.querySelector('.thought-chevron');
    if (body) {
      body.hidden = !body.hidden;
      if (chev) chev.textContent = body.hidden ? '▸' : '▾';
      th.classList.toggle('open', !body.hidden);
    }
  }
}

/* v9 — scroll « sticky » : pendant le streaming, remonter dans l'historique ne doit plus être
 * écrasé à chaque entrée. On ne force le bas que si l'utilisateur y est déjà (ou force=true :
 * ouverture de session, propre envoi, clic sur le bouton ↓). */
const SCROLL_STICKY_PX = 48;
function chatLog() { return byId('chat-log'); }
function isChatAtBottom(log) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < SCROLL_STICKY_PX;
}
function scrollChat(force) {
  const log = chatLog();
  if (log && (force || state.chatSticky)) log.scrollTop = log.scrollHeight;
  updateScrollBtn();
}
function updateScrollBtn() {
  const btn = byId('scroll-bottom-btn');
  const log = chatLog();
  if (!btn || !log) return;
  btn.hidden = state.chatSticky || log.scrollHeight <= log.clientHeight + SCROLL_STICKY_PX;
}
function scrollTeam(force) {
  const tr = byId('team-transcript');
  if (tr && (force || state.teamSticky)) tr.scrollTop = tr.scrollHeight;
}

function renderEntry(entry) {
  if (!entry || typeof entry !== 'object') return;
  const log = byId('chat-log');
  if (!log) return;
  const kind = classifyEntry(entry);
  const key = entry.id != null ? 'id:' + entry.id : 'json:' + safeJson(entry);
  if (getDismissed().has(key)) return; // ligne masquée via × (persisté localStorage vcw-dismissed)
  // ligne de pensée déjà rendue → mise à jour live par id (running → completed, output…)
  if (kind !== 'user' && kind !== 'assistant' && state.thoughtEls.has(key)) {
    updateThoughtLine(state.thoughtEls.get(key), entry, kind);
    return;
  }
  // message déjà rendu avec le même id → mise à jour live du contenu (deltas)
  if ((kind === 'user' || kind === 'assistant') && entry.id != null && state.msgEls.has(key)) {
    // v9 — mise à jour EN PLACE (plus de replaceWith : re-rendre tout le nœud à chaque delta
    // faisait clignoter le message pendant le streaming)
    updateMessageInPlace(state.msgEls.get(key), entry);
    scrollChat();
    return;
  }
  if (state.rendered.has(key)) return;
  state.rendered.add(key);
  let node;
  if (kind === 'user') { node = buildMessage(entry, 'user'); if (entry.id != null) state.msgEls.set(key, node); }
  else if (kind === 'assistant') { node = buildMessage(entry, 'assistant'); if (entry.id != null) state.msgEls.set(key, node); }
  else {
    // effect / reasoning / tool / autre → UNE ligne compacte de flux de pensée (§13.2)
    const parts = buildThoughtLine(entry, kind, key);
    // v9 — action d'auto-amélioration (mémoire/SOUL/skill) : ligne accentuée + icône ✦
    const si = kind === 'tool' ? selfImproveLabel(entry) : null;
    if (si) {
      parts.root.classList.add('selfimprove');
      const ic = parts.root.querySelector('.thought-icon');
      if (ic) ic.textContent = '✦';
    }
    node = parts.root;
    state.thoughtEls.set(key, parts);
  }
  log.appendChild(node);
  scrollChat();
}

/* ---------- composer ---------- */
function autoResize() {
  const ta = byId('composer-input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 220) + 'px';
}

function setBusy(busy) {
  state.busy = busy;
  byId('composer-send').disabled = busy;
  byId('composer-stop').hidden = !busy;
  syncChatModelSelect(); // P0-6 : désactive le sélecteur de modèle pendant un run
  const log = byId('chat-log');
  if (busy) {
    if (!state.typingEl && log) {
      state.typingEl = el('div', 'msg assistant typing');
      state.typingEl.appendChild(el('span', 'role', assistantName()));
      state.typingEl.appendChild(el('span', 'typing-dots', '● ● ●'));
      log.appendChild(state.typingEl);
      scrollChat();
    }
  } else if (state.typingEl) {
    state.typingEl.remove();
    state.typingEl = null;
  }
}

/* ----- pièces jointes du composer (§16.2.3) : upload dans le workdir de la session ----- */
const ATTACH_MAX_CHARS = 400000; // 400 000 car. max par fichier (contrat route /attachments, bloc D)
const ATTACH_NAME_RE = /^[A-Za-z0-9_.-]{1,80}$/; // même validation que la route /attachments
// readFileAsText(file) est déclarée plus bas dans le fichier (section projets) et réutilisée ici

function openFilePicker() {
  byId('composer-file').click();
}

function attachmentNames() {
  return $$('#composer-attachments .attachment-chip')
    .map((c) => c.dataset.name)
    .filter(Boolean);
}

function addAttachmentChip(name) {
  const box = byId('composer-attachments');
  if (!box) return;
  for (const chip of Array.from(box.children)) {
    if (chip.dataset && chip.dataset.name === name) chip.remove(); // même nom → remplacé
  }
  const chip = el('span', 'attachment-chip');
  chip.dataset.name = name;
  chip.appendChild(el('span', 'attachment-name', name));
  const x = el('button', 'attachment-remove', '✕');
  x.type = 'button';
  x.dataset.name = name;
  x.title = 'Retirer « ' + name + ' » du message';
  x.setAttribute('aria-label', 'Retirer la pièce jointe ' + name);
  chip.appendChild(x);
  box.appendChild(chip);
  box.hidden = false;
}

function removeAttachmentChip(name) {
  const box = byId('composer-attachments');
  if (!box) return;
  for (const chip of Array.from(box.children)) {
    if (chip.dataset && chip.dataset.name === name) chip.remove();
  }
  if (!box.children.length) box.hidden = true;
}

function clearAttachments() {
  const box = byId('composer-attachments');
  if (!box) return;
  box.replaceChildren();
  box.hidden = true;
}

// change de #composer-file : lecture texte (≤ 400 000 car.) → POST /attachments → chip
/* v9 vision — images collées (Ctrl+V) ou choisies via le picker : aperçu en chip sous le
 * composer, envoyées en base64 avec le message (blocs ImageContentBlock côté ACP vibe-acp). */
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAX_IMAGE_BYTES = 7864320; // 10 MiB encodés * 3/4 = plafond décodé de vibe-acp (MAX_IMAGE_BYTES)
const MAX_IMAGES_PER_MSG = 8;   // = MAX_IMAGES_PER_MESSAGE de vibe-acp

/* v9 — assainit le nom d'une image collée (ex. « Capture d'écran du 2026-12-04 17-13-41.png » macOS) :
 * accents retirés, caractères hors [A-Za-z0-9_.-] → '-', extension forcée depuis le mime,
 * dédupliqué contre les images déjà en attente.
 * F14 (audit B9) : ce dédup n'est qu'heuristique (lot en attente) — le serveur attribue de toute
 * façon un nom unique à chaque image reçue (jamais d'écrasement), c'est ce nom final qui est
 * persisté dans l'entrée et utilisé pour la vignette. */
function sanitizeImageName(name, mimeType) {
  const ext = IMAGE_EXT[mimeType] || 'png';
  let base = String(name || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // accents combinants retirés (U+0300–U+036F)
    .split('/').pop()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .replace(/\.[^.]+$/, '')
    .slice(0, 72);
  if (!base) base = 'image';
  const taken = new Set(state.pendingImages.map((i) => i.name));
  let candidate = base + '.' + ext;
  let n = 2;
  while (taken.has(candidate)) candidate = base + '-' + n++ + '.' + ext;
  return candidate;
}

function addPendingImage(file) {
  if (!file) return;
  if (!IMAGE_MIMES.includes(file.type)) { banner('Image ignorée : png, jpeg, webp ou gif uniquement.', true); return; }
  if (file.size > MAX_IMAGE_BYTES) { banner('Image trop lourde (max ~7,5 MiB décodés).', true); return; }
  if (state.pendingImages.length >= MAX_IMAGES_PER_MSG) { banner('Max ' + MAX_IMAGES_PER_MSG + ' images par message.', true); return; }
  const name = sanitizeImageName(file.name, file.type);
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || '');
    const dataBase64 = dataUrl.split(',')[1] || '';
    if (!dataBase64) { banner('Lecture de l’image impossible.', true); return; }
    state.pendingImages.push({ name, mimeType: file.type, dataUrl, dataBase64 });
    renderImageChips();
  };
  reader.onerror = () => banner('Lecture de l’image impossible.', true);
  reader.readAsDataURL(file);
}

function onComposerPaste(ev) {
  const cd = ev.clipboardData;
  if (!cd) return;
  // v9.2 — Chrome expose la même image collée à la fois dans items (kind=file) ET dans files :
  // on ne lit JAMAIS les deux (sinon chaque image apparaîtrait en double). Si items contient
  // des images, on s'y tient (toutes les images collées y sont, une entrée par image) ;
  // sinon on se rabat sur files (Firefox). Pas de dédup par contenu : plusieurs images
  // distinctes peuvent partager name/size/lastModified (presse-papiers) et seraient
  // télescopées à tort.
  const fromItems = Array.from(cd.items || [])
    .filter((it) => it.kind === 'file' && /^image\//.test(it.type))
    .map((it) => it.getAsFile())
    .filter(Boolean);
  const imgs = fromItems.length
    ? fromItems
    : Array.from(cd.files || []).filter((f) => /^image\//.test(f.type));
  if (!imgs.length) return; // collage de texte : comportement natif
  ev.preventDefault();
  for (const f of imgs) addPendingImage(f);
}

function renderImageChips() {
  const box = byId('composer-images');
  if (!box) return;
  box.replaceChildren();
  for (const im of state.pendingImages) {
    const chip = el('span', 'attachment-chip img-chip');
    chip.dataset.name = im.name;
    const img = el('img', 'attach-thumb');
    img.src = im.dataUrl;
    img.alt = im.name;
    const label = el('span', 'attach-name', im.name);
    const rm = el('button', 'attachment-remove', '×');
    rm.type = 'button';
    rm.title = 'Retirer cette image';
    chip.appendChild(img);
    chip.appendChild(label);
    chip.appendChild(rm);
    box.appendChild(chip);
  }
  box.hidden = state.pendingImages.length === 0;
}

async function onComposerFiles(ev) {
  const input = ev.target;
  const files = Array.from(input.files || []);
  input.value = ''; // permet de re-sélectionner le même fichier
  if (!files.length) return;
  const id = state.currentSessionId;
  if (!id) { banner('Créez d’abord un chat (« + Nouveau chat ») avant de joindre un fichier.', true); return; }
  for (const file of files) {
    if (!ATTACH_NAME_RE.test(file.name)) {
      banner('« ' + file.name + ' » ignoré : nom non autorisé (^[A-Za-z0-9_.-]{1,80}$).', true);
      continue;
    }
    if (/^image\//.test(file.type || '')) { addPendingImage(file); continue; } // v9 vision
    if (file.size > ATTACH_MAX_CHARS || /^(audio|video)\//.test(file.type || '')) {
      banner('« ' + file.name + ' » ignoré : fichier texte ≤ 400 000 car. ou image uniquement.', true);
      continue;
    }
    let content;
    try {
      content = await readFileAsText(file);
    } catch {
      banner('« ' + file.name + ' » ignoré : lecture impossible.', true);
      continue;
    }
    if (content.length > ATTACH_MAX_CHARS) {
      banner('« ' + file.name + ' » ignoré : plus de 400 000 car. une fois lu.', true);
      continue;
    }
    try {
      await api('/api/sessions/' + encodeURIComponent(id) + '/attachments', {
        method: 'POST',
        body: { name: file.name, content },
      });
      addAttachmentChip(file.name);
    } catch (e) {
      if (e.status !== 401) banner('Envoi de « ' + file.name + ' » échoué : ' + e.message, true);
    }
  }
}

async function onSend(ev) {
  ev.preventDefault();
  const id = state.currentSessionId;
  if (!id) { banner('Créez d’abord un chat (« + Nouveau chat »).', true); return; }
  const input = byId('composer-input');
  let text = input.value.trim();
  const attachList = attachmentNames();
  if (attachList.length) {
    text += '\n\n[Pièces jointes déposées dans le workdir de la session : ' + attachList.join(', ') + ']';
  }
  if (!text && !state.pendingImages.length) return;
  if (state.busy) { banner('Un run est déjà en cours sur cette conversation (bouton ■).', true); return; }
  try {
    await api('/api/sessions/' + encodeURIComponent(id) + '/messages', {
      method: 'POST',
      body: {
        text,
        // v9 vision — images collées/choisies : envoyées en base64 avec le message
        images: state.pendingImages.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 })),
      },
    });
    state.chatSticky = true; // v9 — notre propre envoi épingle le scroll en bas
    scrollChat(true);
    input.value = '';
    autoResize();
    state.pendingImages = []; // v9 vision — chips images vidées après envoi réussi
    renderImageChips();
    clearAttachments(); // chips vidées après envoi réussi (§16.2.3)
    setBusy(true);
    refreshSessionQuiet();
    loadSessions().catch(() => { /* 401 géré */ });
  } catch (e) {
    if (e.status === 409) banner('Un run est déjà actif sur cette session.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

async function onStop() {
  const id = state.currentSessionId;
  if (!id) return;
  try {
    await api('/api/sessions/' + encodeURIComponent(id) + '/stop', { method: 'POST', body: {} });
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function onComposerKeydown(ev) {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    byId('composer').requestSubmit();
  }
}

function onSessionListClick(ev) {
  const del = ev.target.closest('button.del');
  if (del) {
    ev.preventDefault();
    // §37 — bouton épingler (dataset.pin présent) vs supprimer (✕)
    if (del.dataset.pin !== undefined) { togglePinSession(del.dataset.id, del.dataset.pin !== '1'); return; }
    deleteSession(del.dataset.id);
    return;
  }
  const item = ev.target.closest('button.session-item');
  if (item && item.dataset.id !== state.currentSessionId) {
    selectSession(item.dataset.id);
    // fix nav (§16.2.1) : un clic sur une discussion depuis une autre page (ex. #/settings)
    // doit ramener sur la vue chat
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
  }
}

async function loadChatView() {
  try { await loadSessions(state.currentSessionId || undefined); }
  catch (e) { if (e.status !== 401) banner(e.message, true); }
}

/* ---------- équipes multi-agents (§12.5) ---------- */
const TEAM_STATUS_LABEL = {
  idle: 'prête', running: 'en cours', done: 'terminée',
  stopped: 'interrompue', error: 'erreur',
};

function setTeamStatusBadge(st) {
  const b = byId('team-status');
  if (!b) return;
  const s = String(st || 'idle');
  b.className = 'badge st-' + s;
  b.textContent = TEAM_STATUS_LABEL[s] || s;
}

function memberLabel(m, idx) {
  return m.label || m.name || m.agent || m.agentId || ('Membre ' + (idx + 1));
}

// handle @ d'un membre (miroir du backend §15.2) : kind 'vibe' → agent ; 'mistral' → name || agentId
function teamMemberHandle(m) {
  return m.kind === 'vibe' ? m.agent : (m.name || m.agentId);
}

// Équipe AUTO du projet (addendum v7 §16.3) : créée par POST /api/projects (team.auto = true,
// team.projectId = pid) — c'est le « chat du projet ».
function teamAutoOf(pid) {
  return (state.teams || []).find((t) => t && t.projectId === pid && t.auto) || null;
}

// Sidebar « PROJETS » : les projets sont des DOSSIERS dépliables ; chaque dossier contient
// les conversations du projet (tag « chat ») et ses équipes (tag « équipe »), triées par
// updatedAt desc. Par défaut tous les dossiers sont repliés, sauf celui du projectMode courant.
function renderProjectSidebar() {
  renderBotsSidebar(); // sidebar Bots : dépend aussi de state.teams, tenue à jour en même temps
  const ul = byId('project-list');
  if (!ul) return;
  ul.replaceChildren();
  if (!state.projects.length) {
    ul.appendChild(el('li', 'empty', 'Aucun projet.'));
    return;
  }
  const byDate = (a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
  const sorted = [...state.projects].sort(byDate);
  const limit = state.projectsAll ? sorted.length : Math.min(5, sorted.length); // max 5 projets sauf « Afficher plus »
  for (const p of sorted.slice(0, limit)) {
    const isFolded = state.folded.has(p.id) || p.id !== state.projectMode; // défaut : replié hors projectMode
    // enfants du dossier : sessions (chat) + équipes du projet, triées par updatedAt desc
    const children = [
      ...state.sessions
        .filter((s) => s.projectId === p.id)
        .map((s) => ({ kind: 'session', id: s.id, title: s.title || 'Conversation sans titre', ts: s.updatedAt || s.createdAt })),
      ...state.teams
        .filter((t) => t.projectId === p.id)
        .map((t) => ({ kind: 'team', id: t.id, title: t.name || 'Équipe', ts: t.updatedAt || t.createdAt })),
    ].sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
    const li = el('li', 'folder');
    const head = el('button', 'session-item folder-head' + (p.id === state.projectMode ? ' active' : ''));
    head.type = 'button';
    head.dataset.id = p.id;
    head.dataset.action = 'toggle-or-open';
    head.title = (p.id === state.projectMode ? 'Replier « ' : 'Ouvrir « ') + p.name + ' » (espace de chat du projet)';
    head.appendChild(el('span', 'fold-chev' + (isFolded ? ' folded' : '')));
    head.appendChild(el('span', 's-title', p.name));
    head.appendChild(el('span', 's-date', children.length + ' conv.'));
    const nw = el('button', 'folder-new', '+');
    nw.type = 'button';
    nw.dataset.action = 'new-conv';
    nw.dataset.id = p.id;
    nw.title = 'Nouvelle conversation dans « ' + p.name + ' »';
    head.appendChild(nw);
    li.appendChild(head);
    const kids = el('ul', 'folder-children');
    kids.hidden = isFolded;
    if (!children.length) {
      kids.appendChild(el('li', 'empty', 'Aucune conversation.'));
    }
    for (const c of children) {
      const cli = el('li');
      const btn = el('button', 'session-item child' + (c.kind === 'session' && c.id === state.currentSessionId ? ' active' : ''));
      btn.type = 'button';
      btn.dataset.kind = c.kind;
      btn.dataset.id = c.id;
      btn.appendChild(el('span', 's-title', c.title));
      btn.appendChild(el('span', 'badge ' + (c.kind === 'team' ? 'conv-team' : 'conv-chat'), c.kind === 'team' ? 'équipe' : 'chat'));
      btn.appendChild(el('span', 's-date', fmtRel(c.ts)));
      cli.appendChild(btn);
      kids.appendChild(cli);
    }
    li.appendChild(kids);
    ul.appendChild(li);
  }
  if (sorted.length > limit) {
    const li = el('li');
    const more = el('button', 'session-item side-more', 'Afficher plus (' + (sorted.length - limit) + ')');
    more.type = 'button';
    more.dataset.action = 'more-projects';
    li.appendChild(more);
    ul.appendChild(li);
  }
}

function onProjectSidebarClick(ev) {
  // « Afficher plus » : déplie la liste des projets au-delà de 5
  const moreBtn = ev.target.closest('button.side-more');
  if (moreBtn) {
    state.projectsAll = true;
    renderProjectSidebar();
    return;
  }
  // « + » d'un dossier : nouvelle conversation ciblée sur ce projet (sans y entrer)
  const newBtn = ev.target.closest('button.folder-new');
  if (newBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    state.convProjectId = newBtn.dataset.id;
    openConvModal();
    return;
  }
  // enfant d'un dossier : équipe → openTeam ; chat → rescope propre sur le projet + selectSession
  const child = ev.target.closest('button.session-item.child');
  if (child) {
    const folder = child.closest('li.folder');
    const head = folder && folder.querySelector('.folder-head');
    const pid = (head && head.dataset.id)
      || (state.sessions.find((s) => s.id === child.dataset.id) || {}).projectId
      || (state.teams.find((t) => t.id === child.dataset.id) || {}).projectId
      || null;
    if (child.dataset.kind === 'team') { goToTeamRoom(child.dataset.id); return; }
    const sid = child.dataset.id;
    (async () => {
      if (pid) {
        // fix §16.3 : on ne garde JAMAIS une session courante hors projet — currentSessionId = null
        // force loadChatView() à sélectionner la plus récente DU projet (pool projet)
        state.projectMode = pid;
        state.folded.delete(pid);
        state.currentSessionId = null;
        renderProjectSidebar();
        updateNewSessionBtn();
        renderChatBadges();
        if (location.hash !== '#/chat') location.hash = '#/chat';
        else await loadChatView(); // sélectionne la plus récente du projet
      }
      await selectSession(sid);
      renderSessionList();
    })();
    return;
  }
  // en-tête de dossier : projectMode===pid → simple toggle du pli ; sinon on entre + déplie.
  // addendum v7 §16.3 : si le projet a une équipe auto, le « chat du projet » = cette team →
  // on ouvre la salle d'équipe (et on pose projectMode pour la barre projet) au lieu de enterProjectChat.
  const head = ev.target.closest('button.folder-head');
  if (head) {
    const pid = head.dataset.id;
    if (state.projectMode === pid) {
      if (state.folded.has(pid)) state.folded.delete(pid);
      else state.folded.add(pid);
      renderProjectSidebar();
    } else {
      const ta = teamAutoOf(pid);
      if (ta) {
        state.projectMode = pid; // barre projet
        state.folded.delete(pid);
        renderProjectSidebar();
        renderChatBadges();
        goToTeamRoom(ta.id); // navigue vers #/teams puis openTeam(ta.id)
      } else {
        enterProjectChat(pid); // déplie le dossier (folded.delete) + scoping projet
      }
    }
  }
}

async function deleteTeam(id) {
  if (!confirm('Supprimer ce projet et son transcript ?')) return;
  try {
    await api('/api/teams/' + encodeURIComponent(id), { method: 'DELETE' });
    if (state.currentTeamId === id) {
      state.currentTeamId = null;
      closeTeamStream();
      showTeamListView();
    }
    await loadTeams();
    renderProjectSidebar();
    banner('Projet supprimé.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function showTeamListView() {
  // la « liste » de la vue Projets est désormais la liste des projets ;
  // #team-view ne sert plus que pour les conversations « équipe » d'un projet.
  byId('project-list-view').hidden = false;
  byId('project-view').hidden = true;
  byId('team-view').hidden = true;
}
function showTeamDetailView() {
  byId('project-list-view').hidden = true;
  byId('project-view').hidden = true;
  byId('team-view').hidden = false;
}
function showProjectListView() {
  showTeamListView();
}
function showProjectDetailView() {
  byId('project-list-view').hidden = true;
  byId('project-view').hidden = false;
  byId('team-view').hidden = true;
}

async function openTeam(id) {
  let data;
  try {
    data = await api('/api/teams/' + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    return;
  }
  const t = (data && data.team) || {};
  state.currentTeamId = id;
  state.currentTeam = t; // §39 — utilisé par l'autocomplétion @membre du composer équipe
  showTeamDetailView();
  byId('team-view-title').textContent = t.name || 'Projet';
  byId('team-view-project').textContent = t.projectId
    ? 'Projet lié : ' + (t.projectName || projectNameOf(t.projectId)) + ' (son AGENTS.md est injecté à chaque tour)'
    : 'Salle hors projet — raccordée à vos profils, aucun contexte de projet injecté.';
  byId('team-view-task').textContent = t.task || '';
  byId('team-view-deliverable').textContent = t.deliverable ? 'Livrable attendu : ' + t.deliverable : '';
  setTeamStatusBadge(t.status || 'idle');
  fillTeamSettings(t); // valeurs courantes des réglages (maxRounds, memberMaxTurns)
  const mv = byId('team-members-view');
  mv.replaceChildren();
  (t.members || []).forEach((m, i) => {
    // badge membre cliquable (§15.2) : data-member-index + data-handle="@…" (clic → @handle dans le composer)
    const b = el('span', 'badge member-' + (i % 8), memberLabel(m, i));
    b.dataset.memberIndex = String(i);
    b.dataset.handle = '@' + teamMemberHandle(m);
    b.title = 'Cliquer pour mentionner @' + teamMemberHandle(m);
    mv.appendChild(b);
  });
  clearTeamWorking(); // reset de l'indicateur « écrit… » et des badges working à l'ouverture
  state.teamSticky = true;
  rerenderTeamTranscript();
  scrollTeam(true);
  updateTeamRunButtons(t.status);
  renderProjectSidebar();
  openTeamStream(id);
}

/* ---------- réglages de la salle (en-tête #team-view) ----------
 * « Tours de parole » (maxRounds, entier 1..20) et « Étapes par tour » (memberMaxTurns, entier
 * 1..100, défaut affiché 25) : enregistrés par PATCH /api/teams/:id (contrat §2.7) au « change »
 * de l'input. Modifiables pendant un run : la nouvelle valeur s'applique au prochain tour. */
const TEAM_SETTINGS_DEFAULT = { maxRounds: 6, memberMaxTurns: 25 };

// Remplit les deux inputs de l'en-tête depuis la team (défauts si champ absent côté team)
function fillTeamSettings(t) {
  const rounds = byId('team-max-rounds');
  const turns = byId('team-member-max-turns');
  if (rounds) rounds.value = Number.isInteger(t && t.maxRounds) ? t.maxRounds : TEAM_SETTINGS_DEFAULT.maxRounds;
  if (turns) turns.value = Number.isInteger(t && t.memberMaxTurns) ? t.memberMaxTurns : TEAM_SETTINGS_DEFAULT.memberMaxTurns;
}

// change sur #team-max-rounds / #team-member-max-turns → PATCH /api/teams/:id { maxRounds?|memberMaxTurns? }
async function onTeamSettingChange(ev) {
  const input = ev && ev.target;
  const id = state.currentTeamId;
  if (!id || !input || !input.id) return;
  const value = Number(input.value);
  const body = {};
  if (input.id === 'team-max-rounds') body.maxRounds = value;
  else if (input.id === 'team-member-max-turns') body.memberMaxTurns = value;
  else return;
  if (!Number.isInteger(value)) { // champ vide ou non numérique : on restaure la valeur courante
    banner('Valeur invalide : un nombre entier est attendu.', true);
    fillTeamSettings(state.currentTeam || {});
    return;
  }
  try {
    const data = await api('/api/teams/' + encodeURIComponent(id), { method: 'PATCH', body });
    const t = (data && data.team) || null;
    if (t) {
      state.currentTeam = t;
      fillTeamSettings(t); // recadre l'affichage sur la valeur acceptée par le serveur
      banner('Réglage enregistré — s’applique au prochain tour.', false);
    }
  } catch (e) {
    if (e.status === 401) return; // géré par api() (écran de login)
    banner(e.message, true); // ex. 400 bad_request (hors bornes 1..20 / 1..100) ou 404
    fillTeamSettings(state.currentTeam || {}); // restaure la valeur courante de la team
  }
}

/* Re-rendu complet du transcript de la salle courante (ouverture de la salle, bascule
 * « Détails ») : les entrées sont rejouées depuis state.currentTeam.transcript. */
function rerenderTeamTranscript() {
  const tr = byId('team-transcript');
  if (!tr) return;
  tr.replaceChildren();
  state.teamKeys = new Set();
  state.lastTeamMember = null;
  teamThoughtEls.clear(); // lignes de pensée live des membres (team-member-entry)
  teamMsgEls.clear();     // messages assistant partiels cumulés par id (team-member-entry)
  const t = state.currentTeam || {};
  for (const te of t.transcript || []) renderTeamEntry(te);
  scrollTeam();
}

// Bascule « Détails » : re-rendu du transcript pour appliquer le mode aux entrées passées
// (notamment le champ « partial » des tours interrompus, visible uniquement en mode Détails)
async function onTeamDetailToggle() {
  state.teamDetail = !state.teamDetail;
  const b = byId('team-detail-toggle');
  if (b) {
    b.setAttribute('aria-pressed', String(state.teamDetail));
    b.classList.toggle('active', state.teamDetail);
  }
  const id = state.currentTeamId;
  if (id) {
    try {
      const data = await api('/api/teams/' + encodeURIComponent(id));
      const t = (data && data.team) || null;
      if (t) state.currentTeam = t;
    } catch { /* 401 géré par api() */ }
  }
  rerenderTeamTranscript();
}

function updateTeamRunButtons(status) {
  const running = status === 'running';
  byId('team-run-btn').hidden = running;
  byId('team-stop-btn').hidden = !running;
}

async function refreshTeamQuiet() {
  const id = state.currentTeamId;
  if (!id) return;
  try {
    const data = await api('/api/teams/' + encodeURIComponent(id));
    const t = (data && data.team) || {};
    state.currentTeam = t; // source du re-rendu du transcript (bascule « Détails »)
    setTeamStatusBadge(t.status || 'idle');
    updateTeamRunButtons(t.status);
    for (const te of t.transcript || []) renderTeamEntry(te);
    renderProjectSidebar();
  } catch { /* 401 géré */ }
}

function renderTeamEntry(te) {
  const tr = byId('team-transcript');
  if (!tr || !te) return;
  const key = [te.ts, te.memberIndex, te.label, String(te.text || '').length].join('|');
  if (state.teamKeys.has(key)) return;
  state.teamKeys.add(key);
  // séparateur de tour : quand l'orateur change, une ligne discrète structure la conversation
  if (state.lastTeamMember !== null && state.lastTeamMember !== te.memberIndex) {
    const isNextYou = te.memberIndex === -1;
    tr.appendChild(el('div', 'team-turn-sep',
      isNextYou ? '— Vous intervenez —' : '— @' + String(te.label || 'membre') + ' prend la parole —'));
  }
  state.lastTeamMember = te.memberIndex;
  // memberIndex === -1 : message humain (POST /api/teams/:id/messages), pas un membre coloré
  const isYou = te.memberIndex === -1;
  const idx = isYou ? 0 : (te.memberIndex | 0) % 8;
  const wrap = el('div', isYou ? 'team-msg you' : 'team-msg m' + idx);
  // tour interrompu → style atténué + libellé ; entrée en erreur → style d'erreur
  if (te.interrupted) wrap.classList.add('interrupted');
  if (te.error) wrap.classList.add('error');
  const head = el('div', 'msg-head');
  if (!isYou) head.appendChild(teamAvatar(wrap, idx, te.label));
  head.appendChild(el('span', 'role', te.label || ('Membre ' + (te.memberIndex + 1))));
  if (te.interrupted) head.appendChild(el('span', 'entry-flag', 'interrompu'));
  if (te.ts) head.appendChild(el('span', 'msg-time', fmtTime(te.ts)));
  wrap.appendChild(head);
  const body = el('div', 'msg-body');
  renderMarkdown(body, te.text || '');
  wrap.appendChild(body);
  // narration d'un tour interrompu (« partial ») : visible seulement en mode « Détails »
  if (te.interrupted && te.partial && state.teamDetail) {
    wrap.appendChild(el('div', 'team-partial', String(te.partial)));
  }
  // mentions de l'entrée : « → @joe » (comme « neo asked joe » chez Hermes) — côté backend,
  // `mentions` vaut désormais `handoff` pour les entrées d'agent : le rendu est inchangé
  if (Array.isArray(te.mentions) && te.mentions.length) {
    wrap.appendChild(el('div', 'team-mention-line', '→ ' + te.mentions.map((m) => '@' + m).join(' ')));
  }
  // §39 anti-doublon live/final : si l'entrée finale a un entryId correspondant à une bulle
  // live streamée (team-member-entry), on REMPLACE la bulle live par ce rendu final
  // (même position dans le transcript) au lieu d'ajouter la réponse une deuxième fois
  if (te.entryId) {
    let replaced = false;
    for (const [k, node] of Array.from(teamMsgEls.entries())) {
      if (k.endsWith(':' + te.entryId)) {
        teamMsgEls.delete(k);
        state.teamKeys.delete(k);
        node.replaceWith(wrap);
        replaced = true;
      }
    }
    if (replaced) {
      scrollTeam();
      return;
    }
  }
  tr.appendChild(wrap);
  scrollTeam();
}

/* ---------- réflexion en continu des membres (team-member-entry, addendum v7 §16.3) ----------
 * Pendant un run, le backend diffuse chaque entrée NDJSON parsée du membre en cours
 * (event SSE team-member-entry {runId, memberIndex, label, entry}). On la rend dans
 * #team-transcript comme une ligne de pensée du membre (buildThoughtLine, dédup via
 * state.teamKeys, clé 'tm:<runId>:<entry.id|json>') ; les entrées assistant/message
 * partielles sont cumulées par id (Map) comme renderEntry. L'entrée finale du tour
 * (team-entry) reste rendue telle quelle par renderTeamEntry. */
const teamThoughtEls = new Map(); // clé tm:… -> parts (buildThoughtLine) — mise à jour live
const teamMsgEls = new Map();     // clé tm:… -> nœud .team-msg (message assistant partiel)

// §46 : avatar + teinte d'un membre d'équipe d'après son profil (couleur / image)
function teamMemberLook(idx) {
  const t = state.currentTeam;
  const m = t && Array.isArray(t.members) ? t.members[idx] : null;
  if (!m) return null;
  const name = m.profile || m.agent;
  let prof = profileFor(name);
  if (!prof && m.agentId) prof = (state.profiles || []).find((p) => p.mistralAgentId === m.agentId) || null;
  const key = (prof && prof.name) || name || m.agentId || m.name;
  return key ? agentLook(key, prof) : null;
}
function teamAvatar(wrap, idx, label) {
  const letter = String(label || '?').replace(/^@/, '').slice(0, 1).toUpperCase();
  const av = el('span', 'avatar member-' + idx, letter);
  const look = teamMemberLook(idx);
  if (look) {
    paintAvatar(av, look, letter);
    wrap.classList.add('agent-tinted');
    setAgentVars(wrap, look.color);
  }
  return av;
}

// Bulle message (assistant partiel) d'un membre, dans sa couleur .team-msg.mN
function buildTeamMemberMsg(idx, label, entry) {
  const wrap = el('div', 'team-msg m' + idx + ' team-live');
  const head = el('div', 'msg-head');
  head.appendChild(teamAvatar(wrap, idx, label));
  head.appendChild(el('span', 'role', label || 'Membre'));
  const ts = entryTs(entry);
  if (ts) head.appendChild(el('span', 'msg-time', fmtTime(ts)));
  wrap.appendChild(head);
  const body = el('div', 'msg-body');
  renderMarkdown(body, extractText(entry)); // renderMarkdown = seul innerHTML autorisé
  wrap.appendChild(body);
  return wrap;
}

function renderTeamMemberEntry(runId, memberIndex, label, entry) {
  const tr = byId('team-transcript');
  if (!tr || !entry || typeof entry !== 'object') return;
  const kind = classifyEntry(entry);
  const key = 'tm:' + runId + ':' + (entry.id != null ? String(entry.id) : safeJson(entry));
  if (getDismissed().has(key)) return; // masquée via × (persisté localStorage)
  const idx = (typeof memberIndex === 'number' && memberIndex >= 0 ? memberIndex : 0) % 8;
  if (kind === 'assistant') {
    // message assistant (éventuellement partiel) : cumulé par id comme renderEntry
    const old = teamMsgEls.get(key);
    if (old) {
      // v9 — mise à jour en place (anti-clignotement), comme renderEntry
      const body = old.querySelector('.msg-body');
      if (body) renderMarkdown(body, extractText(entry));
    } else {
      if (state.teamKeys.has(key)) return;
      state.teamKeys.add(key);
      const node = buildTeamMemberMsg(idx, label, entry);
      teamMsgEls.set(key, node);
      tr.appendChild(node);
    }
    scrollTeam();
    return;
  }
  // Entrées non-assistant (reasoning, tool_call, effect…) : par défaut, PAS de ligne dans le
  // transcript — on met à jour la box « dernière action » (#team-lastaction) pour voir que le
  // membre travaille. Si le toggle « Détails » est actif, on retombe sur l'ancien rendu
  // (ligne de pensée dépliable dans le transcript).
  if (kind === 'user') return; // écho user live : le message humain est rendu via team-entry
  if (!state.teamDetail) {
    updateTeamLastAction(idx, label, entry, kind, key);
    return;
  }
  // toute autre entrée (reasoning, tool_call, effect, écho user…) → ligne de pensée du membre
  if (state.teamKeys.has(key)) {
    const parts = teamThoughtEls.get(key);
    if (parts) updateThoughtLine(parts, entry, kind); // mise à jour live (running → completed)
    return;
  }
  state.teamKeys.add(key);
  const parts = buildThoughtLine(entry, kind, key);
  teamThoughtEls.set(key, parts);
  const wrap = el('div', 'team-msg m' + idx + ' team-live');
  const head = el('div', 'msg-head');
  head.appendChild(teamAvatar(wrap, idx, label));
  head.appendChild(el('span', 'role', label || 'Membre'));
  wrap.appendChild(head);
  wrap.appendChild(parts.root);
  tr.appendChild(wrap);
  scrollTeam();
}

/* ---------- box « dernière action » du chat d'équipe (mode sobre) ----------
 * Remplace les lignes de pensée dans le transcript quand « Détails » est off :
 * affiche badge membre + icône + libellé de la dernière tâche + statut (⟳/✓/✗),
 * mise à jour live si c'est la même entrée (running → completed). */
function updateTeamLastAction(idx, label, entry, kind, key) {
  const box = byId('team-lastaction');
  if (!box) return;
  if (box.dataset.key === key) {
    const lb = box.querySelector('.la-text');
    if (lb) lb.textContent = thoughtLabel(entry, kind);
    const st = box.querySelector('.la-state');
    if (st) setThoughtState(st, thoughtStatusOf(entry, kind));
    return;
  }
  box.dataset.key = key;
  box.replaceChildren();
  box.appendChild(el('span', 'badge member-' + idx, label || 'Membre'));
  box.appendChild(el('span', 'la-icon', thoughtIcon(entry, kind)));
  box.appendChild(el('span', 'la-text', thoughtLabel(entry, kind)));
  const st = el('span', 'thought-state la-state');
  setThoughtState(st, thoughtStatusOf(entry, kind));
  box.appendChild(st);
  box.hidden = false;
}

/* ---------- indicateur de travail membre + « écrit… » (addendum v6 §15.2) ----------
 * team-member-start → badge du membre en .working (texte ⟳) + #team-typing « <label> écrit… » ;
 * team-member-end → on retire tout. État tenu en local (dataset.label) : state reste read-only. */
function setTeamMemberWorking(memberIndex, on, label, turn, maxRounds) {
  const mv = byId('team-members-view');
  if (mv && typeof memberIndex === 'number' && memberIndex >= 0) {
    const b = mv.querySelector('.badge[data-member-index="' + memberIndex + '"]');
    if (b) b.classList.toggle('working', on); // le nom reste affiché, seul le style pulse change
  }
  const tt = byId('team-typing');
  if (tt) {
    if (on) {
      const round = Number.isInteger(turn) && Number.isInteger(maxRounds) && maxRounds > 0
        ? 'Tour ' + turn + '/' + maxRounds + ' · '
        : '';
      tt.textContent = round + (label || 'Un membre') + ' écrit…';
      tt.hidden = false;
    } else {
      tt.hidden = true;
      tt.textContent = '';
    }
  }
}

function clearTeamWorking() {
  const mv = byId('team-members-view');
  if (mv) {
    for (const b of mv.querySelectorAll('.badge.working')) b.classList.remove('working');
  }
  const tt = byId('team-typing');
  if (tt) { tt.hidden = true; tt.textContent = ''; }
  const la = byId('team-lastaction');
  if (la) { la.hidden = true; la.dataset.key = ''; la.replaceChildren(); }
}

function closeTeamStream() {
  if (state.teamEs) {
    try { state.teamEs.close(); } catch { /* ignore */ }
    state.teamEs = null;
  }
}

function openTeamStream(id) {
  closeTeamStream();
  const es = new EventSource('/api/teams/' + encodeURIComponent(id) + '/stream');
  state.teamEs = es;
  es.addEventListener('hello', () => { refreshTeamQuiet(); });
  es.addEventListener('team-entry', (ev) => {
    let te = null;
    try { te = JSON.parse(ev.data); } catch { return; }
    renderTeamEntry(te); // les @handle du texte sont rendus .mention par renderMarkdown (§15.2)
  });
  // addendum v7 §16.3 — réflexion en continu : entrées NDJSON live du membre en cours de parole
  es.addEventListener('team-member-entry', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    if (!d || !d.entry) return;
    renderTeamMemberEntry(d.runId, d.memberIndex, d.label, d.entry);
  });
  es.addEventListener('team-member-start', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    setTeamMemberWorking(d && d.memberIndex, true, d && d.label, d && d.turn, d && d.maxRounds);
  });
  es.addEventListener('team-member-end', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    setTeamMemberWorking(d && d.memberIndex, false);
  });
  es.addEventListener('status', (ev) => {
    let st = null;
    try { st = JSON.parse(ev.data); } catch { return; }
    if (!st || !st.state) return;
    setTeamStatusBadge(st.state);
    updateTeamRunButtons(st.state);
    if (st.state !== 'running') {
      clearTeamWorking(); // plus aucun membre ne travaille
      refreshTeamQuiet();
      loadTeams().then(() => { renderProjectSidebar(); }).catch(() => {});
      if (st.state === 'error') banner('Exécution du projet terminée en erreur.', true);
      else if (st.state === 'stopped') banner('Exécution du projet interrompue.', false);
    }
  });
  es.addEventListener('error', (ev) => {
    if (ev && ev.data) {
      let d = null;
      try { d = JSON.parse(ev.data); } catch { d = null; }
      banner((d && d.message) || 'Erreur de flux projet.', true);
    }
  });
}

async function onTeamRun() {
  const id = state.currentTeamId;
  if (!id) return;
  try {
    await api('/api/teams/' + encodeURIComponent(id) + '/run', { method: 'POST', body: {} });
    setTeamStatusBadge('running');
    updateTeamRunButtons('running');
    banner('Projet lancé.', false);
  } catch (e) {
    if (e.status === 409) banner('Un run est déjà actif sur ce projet.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

async function onTeamStop() {
  const id = state.currentTeamId;
  if (!id) return;
  try {
    await api('/api/teams/' + encodeURIComponent(id) + '/stop', { method: 'POST', body: {} });
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

// Envoyer un message dans la conversation d'équipe (§14.2) : ajoute une entrée « Vous » au
// transcript côté serveur et relance l'équipe si elle était à l'arrêt — l'entrée et la suite
// arrivent par le flux SSE déjà ouvert (openTeamStream), pas de rendu optimiste nécessaire.
/* §39 — pièces jointes du composer équipe : fichiers texte ≤ 400 Ko, envoyés avec le message
 * (la route /api/teams/:id/messages les écrit dans le workdir de la salle et taggue le texte) */
const teamPendingFiles = []; // File[] en attente d'envoi

function renderTeamAttachChips() {
  const box = byId('team-composer-attachments');
  if (!box) return;
  box.replaceChildren();
  for (const f of teamPendingFiles) {
    const chip = el('span', 'attachment-chip');
    chip.dataset.name = f.name;
    chip.appendChild(el('span', 'attachment-name', f.name));
    const x = el('button', 'attachment-remove', '✕');
    x.type = 'button';
    x.dataset.name = f.name;
    x.title = 'Retirer « ' + f.name + ' »';
    x.setAttribute('aria-label', 'Retirer la pièce jointe ' + f.name);
    chip.appendChild(x);
    box.appendChild(chip);
  }
  box.hidden = teamPendingFiles.length === 0;
}

function onTeamAttachClick() {
  byId('team-attach-file').click();
}

function onTeamAttachFiles(ev) {
  const input = ev.target;
  const files = Array.from(input.files || []);
  input.value = '';
  for (const file of files) {
    if (!ATTACH_NAME_RE.test(file.name)) {
      banner('« ' + file.name + ' » ignoré : nom non autorisé (^[A-Za-z0-9_.-]{1,80}$).', true);
      continue;
    }
    if (file.size > ATTACH_MAX_CHARS || /^(image|audio|video)\//.test(file.type || '')) {
      banner('« ' + file.name + ' » ignoré : fichier texte ≤ 400 000 car. uniquement.', true);
      continue;
    }
    if (teamPendingFiles.some((f) => f.name === file.name)) teamPendingFiles.splice(teamPendingFiles.findIndex((f) => f.name === file.name), 1);
    teamPendingFiles.push(file);
  }
  renderTeamAttachChips();
}

function onTeamAttachRemove(ev) {
  const x = ev.target.closest('.attachment-remove');
  if (!x) return;
  const i = teamPendingFiles.findIndex((f) => f.name === x.dataset.name);
  if (i >= 0) teamPendingFiles.splice(i, 1);
  renderTeamAttachChips();
}

async function onTeamSend(ev) {
  ev.preventDefault();
  const id = state.currentTeamId;
  if (!id) return;
  const input = byId('team-composer-input');
  const text = input.value.trim();
  if (!text && teamPendingFiles.length === 0) return;
  hideTeamMentionPop();
  input.value = '';
  // §39 — lit les pièces jointes en texte et les joint au body
  let attachments;
  if (teamPendingFiles.length) {
    attachments = [];
    for (const f of teamPendingFiles) {
      try {
        const content = await readFileAsText(f);
        if (content.length > ATTACH_MAX_CHARS) {
          banner('« ' + f.name + ' » ignoré : plus de 400 000 car. une fois lu.', true);
          continue;
        }
        attachments.push({ name: f.name, content });
      } catch {
        banner('« ' + f.name + ' » ignoré : lecture impossible.', true);
      }
    }
    teamPendingFiles.length = 0;
    renderTeamAttachChips();
  }
  const body = { text: text || '(pièce(s) jointe(s))' };
  if (attachments && attachments.length) body.attachments = attachments;
  try {
    await api('/api/teams/' + encodeURIComponent(id) + '/messages', { method: 'POST', body });
  } catch (e) {
    input.value = text; // échec : on ne perd pas le message tapé
    if (e.status !== 401) banner(e.message, true);
  }
}

function onTeamComposerKeydown(ev) {
  // §39 — autocomplétion @membre : navigation clavier dans la popup
  const pop = byId('team-mention-pop');
  if (pop && !pop.hidden) {
    const items = Array.from(pop.querySelectorAll('button[data-handle]'));
    if (!items.length) { hideTeamMentionPop(); }
    else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const cur = items.findIndex((b) => b.classList.contains('active'));
      const next = ev.key === 'ArrowDown' ? (cur + 1) % items.length : (cur - 1 + items.length) % items.length;
      items.forEach((b, i) => b.classList.toggle('active', i === next));
      return;
    } else if (ev.key === 'Enter' || ev.key === 'Tab') {
      ev.preventDefault();
      const active = items.find((b) => b.classList.contains('active')) || items[0];
      if (active) insertTeamMention(active.dataset.handle);
      return;
    } else if (ev.key === 'Escape') {
      hideTeamMentionPop();
      return;
    }
  }
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    byId('team-composer').requestSubmit();
  }
}

/* §39 — autocomplétion @membre dans le composer équipe : détecte « @partiel » en fin de saisie,
 * propose les handles des membres de la salle courante, clic ou clavier insère « @handle » */
let teamMentionState = { start: -1, items: [] };

function teamMentionCandidates() {
  const t = state.currentTeam;
  if (!t || !Array.isArray(t.members)) return [];
  return t.members.map((m, i) => ({ handle: teamMemberHandle(m), label: memberLabel(m, i) })).filter((x) => x.handle);
}

function insertTeamMention(handle) {
  const input = byId('team-composer-input');
  if (!input || !handle) return;
  const v = input.value;
  const upto = teamMentionState.start >= 0 ? teamMentionState.start : v.length;
  const before = v.slice(0, upto).replace(/@([A-Za-z0-9_-]*)$/, '');
  input.value = before + '@' + handle + ' ' + v.slice(upto).replace(/^@([A-Za-z0-9_-]*)/, '');
  hideTeamMentionPop();
  input.focus();
}

function hideTeamMentionPop() {
  const pop = byId('team-mention-pop');
  if (pop) pop.hidden = true;
  teamMentionState = { start: -1, items: [] };
}

function onTeamComposerInput() {
  const input = byId('team-composer-input');
  const pop = byId('team-mention-pop');
  if (!input || !pop) return;
  const m = /@([A-Za-z0-9_-]{0,24})$/.exec(input.value);
  if (!m) { hideTeamMentionPop(); return; }
  const partial = m[1].toLowerCase();
  const start = input.value.length - m[0].length;
  const cands = teamMentionCandidates().filter((c) => c.handle.toLowerCase().startsWith(partial));
  if (!cands.length) { hideTeamMentionPop(); return; }
  teamMentionState = { start, items: cands };
  pop.replaceChildren();
  cands.slice(0, 8).forEach((c, i) => {
    const b = el('button', null);
    b.type = 'button';
    b.dataset.handle = c.handle;
    b.setAttribute('role', 'option');
    if (i === 0) b.classList.add('active');
    b.appendChild(el('span', 'mention-handle', '@' + c.handle));
    b.appendChild(el('span', 'mention-desc', c.label));
    b.addEventListener('mousedown', (ev) => { ev.preventDefault(); insertTeamMention(c.handle); });
    pop.appendChild(b);
  });
  pop.hidden = false;
}

/* Clic sur un badge membre de #team-members-view (§15.2, délégation top-level de cette section) :
 * insère « @handle » dans #team-composer-input et rend le focus au composer. */
byId('team-members-view').addEventListener('click', (ev) => {
  const b = ev.target.closest('.badge[data-handle]');
  if (!b) return;
  const input = byId('team-composer-input');
  if (!input || !b.dataset.handle) return;
  const v = input.value;
  input.value = (v && !/\s$/.test(v) ? v + ' ' : v) + b.dataset.handle + ' ';
  input.focus();
});

async function loadTeamsView() {
  try {
    await loadTeams();
    try { await loadMistralAgentsQuiet(); } catch { /* 401 géré par api() */ }
    await loadProjects();
    renderProjectSidebar();
    renderProjectCards();
    fillProjectMembers('project-members', []);
    fillProfileSelects(['project-default-profile', 'set-profile'], (state.settings && state.settings.defaultProfile) || '');
    // Accès direct à une salle depuis la sidebar Bots (priorité sur pendingProjectDetailId)
    if (pendingTeamId) {
      const tid = pendingTeamId;
      pendingTeamId = null;
      if (state.teams.some((t) => t.id === tid)) { await openTeam(tid); return; }
    }
    // Demande explicite d'ouvrir les réglages d'un projet (badge ▪ du chat) :
    if (pendingProjectDetailId) {
      const pid = pendingProjectDetailId;
      pendingProjectDetailId = null;
      if (state.projects.some((p) => p.id === pid)) { await openProject(pid); return; }
    }
    // Sinon : toujours afficher la LISTE des projets (pas de réouverture auto du projet/team courant).
    showProjectListView();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- projets (dossiers ~/.vibecodeweb/projects/<id>/ : contexte + conversations) ---------- */

async function loadProjects() {
  try {
    const data = await api('/api/projects');
    state.projects = (data && data.projects) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.projects = [];
  }
}

function renderProjectCards() {
  const box = byId('project-cards');
  if (!box) return;
  box.replaceChildren();
  if (!state.projects.length) {
    box.appendChild(el('p', 'empty', 'Aucun projet pour l’instant — créez-en un via le « + » de la sidebar (mode Chat).'));
    return;
  }
  for (const p of [...state.projects].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))) {
    // §47 : carte cliquable (= Ouvrir), titre + objectif, pied « membres · date » + actions discrètes
    const card = el('div', 'card project-card');
    card.dataset.action = 'open';
    card.dataset.id = p.id;
    card.title = 'Ouvrir « ' + p.name + ' »';
    const head = el('div', 'project-card-head');
    const mark = el('span', 'project-mark', String(p.name || '?').slice(0, 1).toUpperCase());
    setAgentVars(mark, AGENT_PALETTE[hashName(p.id || p.name) % AGENT_PALETTE.length]);
    head.appendChild(mark);
    const ttl = el('div', 'project-card-title');
    ttl.appendChild(el('strong', null, p.name));
    const nMembers = (p.members || []).length;
    ttl.appendChild(el('span', 'dim small', nMembers + ' membre' + (nMembers > 1 ? 's' : '') + ' · modifié ' + fmtRel(p.updatedAt || p.createdAt)));
    head.appendChild(ttl);
    card.appendChild(head);
    if (p.objective) card.appendChild(el('p', 'project-card-obj', truncate(p.objective, 160)));
    else if (p.description) card.appendChild(el('p', 'project-card-obj', truncate(p.description, 160)));
    const btns = el('div', 'btn-row project-card-actions');
    const open = el('button', 'primary btn-mini', 'Ouvrir');
    open.type = 'button';
    open.dataset.action = 'open';
    open.dataset.id = p.id;
    open.title = 'Ouvrir la page du projet (discussions, contexte, fichiers)';
    const settings = el('button', 'btn-ghost btn-mini', 'Contexte');
    settings.type = 'button';
    settings.dataset.action = 'settings';
    settings.dataset.id = p.id;
    settings.title = 'Ouvrir la page du projet directement sur l’onglet contexte (AGENTS.md, membres…)';
    const del = el('button', 'btn-ghost btn-mini danger-ghost', 'Supprimer');
    del.type = 'button';
    del.dataset.action = 'delete';
    del.dataset.id = p.id;
    btns.appendChild(open);
    btns.appendChild(settings);
    btns.appendChild(del);
    card.appendChild(btns);
    box.appendChild(card);
  }
}

function onProjectListClick(ev) {
  // bouton d'abord (closest), sinon la carte elle-même (data-action="open")
  const b = ev.target.closest('[data-action]');
  if (!b) return;
  if (b.dataset.action === 'open') openProject(b.dataset.id);                 // page du projet (onglet discussions)
  else if (b.dataset.action === 'settings') openProject(b.dataset.id, 'context'); // page du projet, onglet contexte
  else if (b.dataset.action === 'delete') deleteProject(b.dataset.id);
}

function fillProjectMembers(boxId, selected = []) {
  const box = byId(boxId);
  if (!box) return;
  box.replaceChildren();
  const profiles = state.profiles || [];
  if (!profiles.length) {
    box.appendChild(el('p', 'empty', 'Aucun profil — créez d’abord un agent (vue Agents, profil auto-sync).'));
    return;
  }
  const sel = new Set(selected || []);
  for (const p of profiles) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.agent = p.name;
    cb.checked = sel.has(p.name);
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode((p.displayName ? p.displayName + ' (' + p.name + ')' : p.name)));
    box.appendChild(lab);
  }
}

function checkedProfileMembers(boxId) {
  const box = byId(boxId);
  if (!box) return [];
  return Array.from(box.querySelectorAll('input[type="checkbox"][data-agent]:checked'))
    .map((cb) => cb.dataset.agent);
}

// Remplit les <select> de profils ('' = « Aucun » + un option par profil de state.profiles).
function fillProfileSelects(selectIds, current = '') {
  const opts = [{ value: '', label: 'Aucun' }];
  for (const p of state.profiles || []) {
    opts.push({ value: p.name, label: p.displayName || p.name });
  }
  for (const id of selectIds || []) {
    const sel = byId(id);
    if (sel) fillSelect(sel, opts, current || '');
  }
}

async function onProjectSubmit(ev) {
  ev.preventDefault();
  const name = byId('project-name').value.trim();
  if (!name) { banner('Le nom du projet est requis.', true); return; }
  const body = {
    name,
    description: byId('project-description').value.trim(),
    objective: byId('project-objective').value.trim(),
    deliverable: byId('project-deliverable').value.trim(),
    members: checkedProfileMembers('project-members'),
    defaultProfile: byId('project-default-profile').value,
  };
  try {
    const data = await api('/api/projects', { method: 'POST', body });
    ev.target.reset();
    if (typeof closeProjectModal === 'function') closeProjectModal(); // modale « Nouveau projet » (bloc A)
    fillProjectMembers('project-members', []);
    await loadProjects();
    await loadTeams(); // addendum v7 §16.3 : la réponse contient la team auto créée → state.teams
    renderProjectCards();
    renderProjectSidebar();
    banner('Projet créé.', false);
    const p = data && data.project;
    if (p && p.id) openProject(p.id);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function openProject(id, tab = 'convs') {
  let data;
  try {
    data = await api('/api/projects/' + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    return;
  }
  const p = (data && data.project) || {};
  state.currentProjectId = id;
  state.currentProject = p;
  byId('project-view-title').textContent = p.name || 'Projet';
  byId('project-view-desc').textContent = p.description || '';
  byId('project-edit-name').value = p.name || '';
  byId('project-edit-description').value = p.description || '';
  byId('project-edit-objective').value = p.objective || '';
  byId('project-edit-deliverable').value = p.deliverable || '';
  fillProjectMembers('project-edit-members', p.members || []);
  fillProfileSelects(['project-edit-default-profile'], p.defaultProfile || '');
  byId('project-ctx-agents').value = p.agentsMd || '';
  byId('project-ctx-todo').value = p.todo || '';
  byId('project-ctx-done').value = p.done || '';
  // rafraîchir la liste des sessions (sans rien sélectionner) pour alimenter les conversations du projet
  try {
    const sd = await api('/api/sessions');
    state.sessions = (sd && sd.sessions) || [];
    renderSessionList();
    renderProjectSidebar();
  } catch { /* 401 géré par api() */ }
  renderProjectConvList();
  switchProjectTab(tab); // onglet demandé ('convs' par défaut)
  try { await loadProjectFiles(); } catch { /* 401 géré par api() */ }
  showProjectDetailView();
}

async function onProjectSave() {
  const id = state.currentProjectId;
  if (!id) return;
  const name = byId('project-edit-name').value.trim();
  if (!name) { banner('Le nom du projet est requis.', true); return; }
  const body = {
    name,
    description: byId('project-edit-description').value.trim(),
    objective: byId('project-edit-objective').value.trim(),
    deliverable: byId('project-edit-deliverable').value.trim(),
    members: checkedProfileMembers('project-edit-members'),
    defaultProfile: byId('project-edit-default-profile').value,
    agentsMd: byId('project-ctx-agents').value,
    todo: byId('project-ctx-todo').value,
    done: byId('project-ctx-done').value,
  };
  try {
    await api('/api/projects/' + encodeURIComponent(id), { method: 'PUT', body });
    banner('Projet enregistré.', false);
    await loadProjects();
    renderProjectCards();
    renderProjectSidebar();
    if (state.projectMode === id) renderChatBadges(); // le nom du projet peut avoir changé
    openProject(id); // re-charger le détail
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteProject(id) {
  if (!confirm('Supprimer ce projet et son dossier ?')) return;
  try {
    await api('/api/projects/' + encodeURIComponent(id), { method: 'DELETE' });
    if (state.currentProjectId === id) {
      state.currentProjectId = null;
      state.currentProject = null;
      showProjectListView();
    }
    if (state.projectMode === id) exitProjectMode(); // on était scoping ce projet
    await loadProjects();
    renderProjectCards();
    renderProjectSidebar();
    banner('Projet supprimé.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

// Conversations (sessions) + équipes du projet ouvert en réglages.
function renderProjectConvList() {
  const box = byId('project-conv-list');
  if (!box) return;
  box.replaceChildren();
  const id = state.currentProjectId;
  if (!id) return;
  const convs = [...state.sessions]
    .filter((s) => s.projectId === id)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const teams = [...state.teams]
    .filter((t) => t.projectId === id)
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  if (!convs.length && !teams.length) {
    box.appendChild(el('p', 'empty',
      'Aucune conversation dans ce projet — ouvrez-le dans le chat et créez-en une (« + Nouvelle conversation »).'));
    return;
  }
  for (const s of convs) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, s.title || 'Conversation sans titre'));
    let badgeCls = 'badge pt-default';
    let badgeTxt = 'par défaut';
    if (s.mode === 'agent') { badgeCls = 'badge pt-agent'; badgeTxt = 'agent · ' + (s.agent || s.profile || ''); }
    else if (s.mode === 'team') { badgeCls = 'badge pt-team'; badgeTxt = 'équipe'; }
    head.appendChild(el('span', badgeCls, badgeTxt));
    head.appendChild(el('span', 'dim small', fmtRel(s.updatedAt || s.createdAt)));
    if (Array.isArray(s.entries) && s.entries.length) {
      head.appendChild(el('span', 'dim small', s.entries.length + ' msg'));
    }
    const btns = el('div', 'btn-row');
    const open = el('button', 'primary', 'Ouvrir');
    open.type = 'button';
    open.addEventListener('click', async () => {
      if (state.projectMode !== id) state.currentSessionId = null; // fix §16.3 : pas de session hors projet conservée
      await enterProjectChat(id);
      await selectSession(s.id);
      renderSessionList();
    });
    btns.appendChild(open);
    head.appendChild(btns);
    card.appendChild(head);
    box.appendChild(card);
  }
  for (const t of teams) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, t.name || 'Équipe'));
    head.appendChild(el('span', 'badge pt-team', 'équipe'));
    head.appendChild(el('span', 'badge st-' + (t.status || 'idle'), TEAM_STATUS_LABEL[t.status] || t.status || 'idle'));
    head.appendChild(el('span', 'dim small', fmtRel(t.updatedAt || t.createdAt)));
    const tr = Array.isArray(t.transcript) ? t.transcript : [];
    if (tr.length) head.appendChild(el('span', 'dim small', tr.length + ' msg'));
    const btns = el('div', 'btn-row');
    const open = el('button', 'primary', 'Ouvrir');
    open.type = 'button';
    open.addEventListener('click', () => goToTeamRoom(t.id)); // navigue vers #/teams puis openTeam(t.id)
    btns.appendChild(open);
    head.appendChild(btns);
    card.appendChild(head);
    // dernier message du transcript si dispo, sinon la tâche de l'équipe
    const last = tr.length ? tr[tr.length - 1] : null;
    const line = last && typeof last.text === 'string'
      ? ((last.label ? last.label + ' : ' : '') + last.text)
      : (t.task || '');
    card.appendChild(el('p', 'dim', truncate(line, 160)));
    box.appendChild(card);
  }
}

/* ---------- page projet : onglets (discussions / contexte / fichiers) + fichiers du dossier ---------- */

const PROJECT_TABS = { convs: 'project-tab-convs', context: 'project-tab-context', files: 'project-tab-files' };
const MAX_PROJECT_UPLOAD_BYTES = 400 * 1024; // 400 Ko, comme le backend (POST /files)

// Bascule d'onglet de la page projet ('convs' par défaut).
function switchProjectTab(tab) {
  const wanted = Object.prototype.hasOwnProperty.call(PROJECT_TABS, tab) ? tab : 'convs';
  const bar = byId('project-tabs');
  if (bar) {
    for (const b of bar.querySelectorAll('button[data-tab]')) {
      const on = b.dataset.tab === wanted;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
  }
  for (const [key, panelId] of Object.entries(PROJECT_TABS)) {
    const panel = byId(panelId);
    if (panel) panel.hidden = key !== wanted;
  }
  if (wanted === 'files') loadProjectFiles();
}

function onProjectTabsClick(ev) {
  const b = ev.target.closest('button[data-tab]');
  if (b && b.dataset.tab) switchProjectTab(b.dataset.tab);
}

function fmtSize(n) {
  if (typeof n !== 'number' || !isFinite(n) || n < 0) return '';
  if (n < 1024) return n + ' o';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' Ko';
  return (n / (1024 * 1024)).toFixed(2) + ' Mo';
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error || new Error('lecture du fichier impossible'));
    r.readAsText(file);
  });
}

// GET /api/projects/:id/files → rend la liste dans #project-file-list.
async function loadProjectFiles() {
  const box = byId('project-file-list');
  if (!box) return;
  const id = state.currentProjectId;
  if (!id) { box.replaceChildren(); return; }
  try {
    const data = await api('/api/projects/' + encodeURIComponent(id) + '/files');
    renderProjectFileList((data && data.files) || []);
  } catch (e) {
    if (e.status === 401) throw e;
    box.replaceChildren();
    box.appendChild(el('p', 'empty', 'Fichiers indisponibles : ' + e.message));
  }
}

function renderProjectFileList(files) {
  const box = byId('project-file-list');
  if (!box) return;
  box.replaceChildren();
  if (!files.length) {
    box.appendChild(el('p', 'empty', 'Aucun fichier dans ce projet pour l’instant.'));
    return;
  }
  for (const f of files) {
    const row = el('div', 'file-row');
    row.appendChild(el('span', 'file-name', f.name));
    row.appendChild(el('span', 'dim small file-meta',
      fmtSize(f.size) + (f.reserved ? ' · réservé' : '') + (f.mtime ? ' · ' + fmtRel(f.mtime) : '')));
    const btns = el('span', 'btn-row tight');
    const prev = el('button', 'btn-mini', 'Prévisualiser');
    prev.type = 'button';
    prev.dataset.action = 'preview';
    prev.dataset.name = f.name;
    const del = el('button', 'btn-mini danger', 'Supprimer');
    del.type = 'button';
    del.dataset.action = 'delete';
    del.dataset.name = f.name;
    if (f.name === 'project.json') { del.disabled = true; del.title = 'project.json est réservé (interdit à la suppression)'; }
    btns.appendChild(prev);
    btns.appendChild(del);
    row.appendChild(btns);
    box.appendChild(row);
  }
}

// Upload : chaque fichier sélectionné (≤ 400 Ko, texte) → POST /api/projects/:id/files.
async function onProjectFileUpload(ev) {
  const input = ev.target;
  const id = state.currentProjectId;
  const files = Array.from(input.files || []);
  input.value = ''; // permet de re-sélectionner le même fichier
  if (!id || !files.length) return;
  for (const f of files) {
    if (f.size > MAX_PROJECT_UPLOAD_BYTES) {
      banner('« ' + f.name + ' » trop volumineux (max 400 Ko).', true);
      continue;
    }
    try {
      const content = await readFileAsText(f);
      await api('/api/projects/' + encodeURIComponent(id) + '/files', {
        method: 'POST',
        body: { name: f.name, content },
      });
      banner('Fichier « ' + f.name + ' » uploadé.', false);
    } catch (e) {
      if (e.status === 401) throw e;
      banner('Échec de l’upload de « ' + f.name + ' » : ' + e.message, true);
    }
  }
  await loadProjectFiles();
}

// Délégation : prévisualiser (GET file?path=) / supprimer (DELETE file?path=).
async function onProjectFileListClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  const id = state.currentProjectId;
  const name = b.dataset.name;
  if (!id || !name) return;
  const url = '/api/projects/' + encodeURIComponent(id) + '/file?path=' + encodeURIComponent(name);
  if (b.dataset.action === 'preview') {
    try {
      const data = await api(url);
      const pre = byId('project-file-preview');
      if (pre) {
        pre.textContent = (data && data.content) || '';
        pre.dataset.for = name;
        pre.hidden = false;
      }
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
  } else if (b.dataset.action === 'delete') {
    if (!confirm('Supprimer « ' + name + ' » du projet ?')) return;
    try {
      await api(url, { method: 'DELETE' });
      banner('Fichier « ' + name + ' » supprimé.', false);
      const pre = byId('project-file-preview');
      if (pre && pre.dataset.for === name) { pre.textContent = ''; pre.hidden = true; delete pre.dataset.for; }
      await loadProjectFiles();
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
  }
}

// Listeners top-level de CETTE section (jamais dans wireEvents — contrat §15.4)
const projectTabsBar = byId('project-tabs');
if (projectTabsBar) projectTabsBar.addEventListener('click', onProjectTabsClick);
const projectEnterChatBtn = byId('project-enter-chat');
if (projectEnterChatBtn) projectEnterChatBtn.addEventListener('click', () => {
  const pid = state.currentProjectId;
  if (!pid) return;
  // addendum v7 §16.3 : le « chat du projet » = l'équipe auto du projet si elle existe
  const ta = teamAutoOf(pid);
  if (ta) {
    state.projectMode = pid; // barre projet
    renderChatBadges();
    goToTeamRoom(ta.id); // openTeam(ta.id) via loadTeamsView
  } else {
    enterProjectChat(pid);
  }
});
const projectFileUploadInput = byId('project-file-upload');
if (projectFileUploadInput) projectFileUploadInput.addEventListener('change', onProjectFileUpload);
const projectFileListBox = byId('project-file-list');
if (projectFileListBox) projectFileListBox.addEventListener('click', onProjectFileListClick);

/* ---------- vue agents : formulaire structuré (les agents locaux = des profils) ---------- */
const AGENT_TOOL_CHOICES = [
  'bash', 'read_file', 'write_file', 'edit', 'grep', 'glob', 'web_search', 'web_fetch',
  'skill', 'task', 'run_typescript', 'ask_user_question',
  'process.start', 'process.output', 'process.list',
];

function renderAgentContextNote() {
  const p = byId('agent-context-note');
  if (!p) return;
  const home = (state.meta && state.meta.homeDir) || '~/.vibecodeweb';
  p.replaceChildren();
  p.appendChild(document.createTextNode('Les agents locaux sont des '));
  p.appendChild(el('strong', null, 'profils'));
  p.appendChild(document.createTextNode(' : home '));
  p.appendChild(el('code', null, home + '/profiles/<nom>/'));
  p.appendChild(document.createTextNode(', TOML généré dans '));
  p.appendChild(el('code', null, '~/.vibe/agents/<nom>.toml'));
  p.appendChild(document.createTextNode('. Modifiez-les ici en champs simples, dont la personnalité (SOUL.md) via le champ « Prompt système » (sync auto vers ~/.vibe/prompts/<nom>.md).'));
}

async function loadAgentsView() {
  try {
    await loadAgents();
    try { await loadProfiles(); } catch (e) { if (e.status !== 401) throw e; }
    try { await loadSkills(); } catch { /* 401 géré */ }
    fillAllSelects();
    fillAgentFormSelects();
    renderAgentList();
    renderAgentContextNote();
    renderAgentTools([]);
    renderSkillList(); // gestionnaire de skills (addendum v8) dans la vue Agents
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
  await loadMistralSection();
}

function agentItems() {
  // profils d'abord, puis agents TOML non couverts par un profil
  const items = [];
  for (const p of state.profiles || []) {
    items.push({ name: p.name, label: p.displayName ? p.displayName + ' (' + p.name + ')' : p.name, profile: true, description: p.description });
  }
  for (const a of state.agents) {
    if ((state.profiles || []).some((p) => p.name === a.name)) continue;
    items.push({ name: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name, profile: false, description: a.description });
  }
  return items;
}

function renderAgentList() {
  const list = byId('agent-list');
  list.replaceChildren();
  const items = agentItems();
  if (!items.length) {
    list.appendChild(el('li', 'empty', 'Aucun agent — créez-en un.'));
    return;
  }
  for (const it of items) {
    const li = el('li');
    const btn = el('button', 'session-item agent-item' + (state.currentAgent === it.name ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.name = it.name;
    const av = el('span', 'avatar avatar-xs');
    paintAvatar(av, agentLook(it.name), String(it.name || '?').slice(0, 1).toUpperCase());
    btn.appendChild(av);
    btn.appendChild(el('span', 'a-name', it.label));
    btn.appendChild(el('span', 'badge ' + (it.profile ? 'mistral' : 'vibe'), it.profile ? 'profil' : 'toml'));
    if (it.description) btn.title = it.description;
    li.appendChild(btn);
    list.appendChild(li);
  }
}

/* mini-parseur TOML light : remplit le formulaire depuis un agent TOML non-profil */
function parseAgentTomlLight(toml) {
  const get = (k) => {
    const m = new RegExp('^' + k + '\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"', 'm').exec(toml);
    return m ? m[1] : '';
  };
  const getList = (k) => {
    const m = new RegExp('^' + k + '\\s*=\\s*\\[([\\s\\S]*?)\\]', 'm').exec(toml);
    return m ? (m[1].match(/"([^"]+)"/g) || []).map((s) => s.slice(1, -1)) : [];
  };
  return {
    displayName: get('display_name'),
    description: get('description'),
    model: get('active_model'),
    approvalPolicy: get('approval_policy'),
    skills: getList('enabled_skills'),
    tools: getList('enabled_tools'),
  };
}

function buildAgentToml(f) {
  const q = (s) => JSON.stringify(String(s));
  const lines = [
    '# Agent vibe — généré depuis l’UI Skiron (vue Agents)',
    'agent_type = "agent"',
    'display_name = ' + q(f.displayName || f.name),
    'description = ' + q(f.description || ''),
  ];
  if (f.model) lines.push('active_model = ' + q(f.model));
  if (f.approvalPolicy) lines.push('approval_policy = ' + q(f.approvalPolicy));
  lines.push('enabled_skills = [' + (f.skills || []).map(q).join(', ') + ']');
  lines.push('enabled_tools = [' + (f.tools || []).map(q).join(', ') + ']');
  return lines.join('\n') + '\n';
}

function renderAgentSkills() {
  const box = byId('agent-skills');
  if (!box) return;
  box.replaceChildren();
  for (const s of state.skills || []) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = s.name;
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(s.name));
    lab.title = s.description || s.path || '';
    box.appendChild(lab);
  }
}

function fillAgentFormSelects() {
  fillModelSelect(byId('agent-model'), false);
  fillApprovalSelect(byId('agent-approval'));
  renderAgentSkills();
}

function setChecks(boxId, val) {
  for (const cb of Array.from(byId(boxId).querySelectorAll('input[type="checkbox"]'))) cb.checked = val;
}

function renderAgentTools(checked) {
  const box = byId('agent-tools');
  if (!box) return;
  box.replaceChildren();
  const set = new Set(checked || []);
  for (const t of AGENT_TOOL_CHOICES) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = t;
    cb.checked = set.has(t);
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(t));
    box.appendChild(lab);
  }
}

function collectAgentForm() {
  const name = byId('agent-name').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new Error('Nom invalide (1 à 64 caractères : lettres, chiffres, _ , -).');
  }
  const checked = Array.from(byId('agent-tools').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value);
  const extra = byId('agent-tools-extra').value.trim().split(/\s+/).filter(Boolean);
  return {
    name,
    displayName: byId('agent-display').value.trim(),
    description: byId('agent-description').value.trim(),
    model: byId('agent-model').value,
    approvalPolicy: byId('agent-approval').value,
    skills: Array.from(byId('agent-skills').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value),
    tools: [...new Set([...checked, ...extra])],
    color: state.formColor || '',
    soul: byId('agent-soul').value, // SOUL.md → sync auto vers ~/.vibe/prompts/<name>.md (backend)
  };
}

function fillAgentForm(f) {
  byId('agent-name').value = f.name || '';
  byId('agent-name').disabled = Boolean(f.name && state.currentAgent === f.name);
  byId('agent-display').value = f.displayName || '';
  byId('agent-description').value = f.description || '';
  byId('agent-model').value = f.model || (modelList()[0] || '');
  byId('agent-approval').value = f.approvalPolicy || ((state.meta && state.meta.defaultApprovalPolicy) || 'smart-approve');
  for (const cb of Array.from(byId('agent-skills').querySelectorAll('input[type="checkbox"]'))) {
    cb.checked = (f.skills || []).includes(cb.value);
  }
  renderAgentTools(f.tools || []);
  const known = new Set(AGENT_TOOL_CHOICES);
  byId('agent-tools-extra').value = (f.tools || []).filter((t) => !known.has(t)).join(' ');
  byId('agent-soul').value = f.soul || ''; // vide à la création → SOUL par défaut côté serveur
  byId('agent-toml-preview').textContent = buildAgentToml({ ...f, name: f.name || byId('agent-name').value.trim() });
  state.formColor = f.color || '';
  renderAgentLook();
}

async function onAgentListClick(ev) {
  const btn = ev.target.closest('button.agent-item');
  if (!btn) return;
  const name = btn.dataset.name;
  try {
    state.currentAgent = name;
    const prof = (state.profiles || []).find((p) => p.name === name);
    if (prof) {
      const d = await api('/api/profiles/' + encodeURIComponent(name));
      const p = d.profile;
      fillAgentForm({ name, displayName: p.displayName, description: p.description, model: p.model, approvalPolicy: p.approvalPolicy, skills: p.skills, tools: p.tools, soul: p.soul, color: p.color });
      byId('agent-profile-note').textContent = 'Géré par le profil « ' + name + ' » (home ~/.vibecodeweb/profiles/' + name + '/). Enregistrement → met à jour le profil + le TOML vibe + le SOUL.md.';
    } else {
      const d = await api('/api/agents/' + encodeURIComponent(name)); // GET → { name, toml, soul, hasProfile }
      fillAgentForm({ name: d.name, soul: d.soul, ...parseAgentTomlLight(d.toml || '') });
      byId('agent-profile-note').textContent = 'Agent TOML simple. Enregistrement → réécrit ~/.vibe/agents/' + name + '.toml (le champ SOUL sync ~/.vibe/prompts/' + name + '.md).';
    }
    renderAgentList();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function onAgentNew() {
  state.currentAgent = null;
  byId('agent-name').disabled = false;
  fillAgentForm({
    name: '', displayName: '', description: '',
    model: modelList()[0] || '',
    approvalPolicy: (state.meta && state.meta.defaultApprovalPolicy) || 'smart-approve',
    skills: [],
    tools: ['bash', 'read_file', 'write_file', 'edit', 'grep', 'skill', 'task'],
  });
  byId('agent-profile-note').textContent = 'Un nouvel agent est créé comme profil (home dédiée, SOUL.md par défaut avec règle de mémoire, synchro TOML vibe).';
  byId('agent-name').focus();
  renderAgentList();
}

async function onAgentSave() {
  let f;
  try { f = collectAgentForm(); } catch (e) { banner(e.message, true); return; }
  try {
    const prof = (state.profiles || []).find((p) => p.name === f.name);
    const isNew = !prof && !state.agents.some((a) => a.name === f.name);
    if (prof) {
      await api('/api/profiles/' + encodeURIComponent(f.name), {
        method: 'PUT',
        body: { displayName: f.displayName, description: f.description, model: f.model, approvalPolicy: f.approvalPolicy, skills: f.skills, tools: f.tools, soul: f.soul, color: f.color },
      });
      banner('Profil « ' + f.name + ' » mis à jour (TOML vibe + SOUL.md resynchronisés).', false);
    } else if (isNew) {
      await api('/api/profiles', {
        method: 'POST',
        body: { name: f.name, displayName: f.displayName || f.name, description: f.description, kind: 'vibe', model: f.model, approvalPolicy: f.approvalPolicy, skills: f.skills, tools: f.tools, soul: f.soul, color: f.color },
      });
      banner('Agent « ' + f.name + ' » créé comme profil.', false);
    } else {
      // PUT /api/agents/:name accepte { toml, soul? } et auto-sync le profil (SOUL.md → ~/.vibe/prompts/<name>.md)
      await api('/api/agents/' + encodeURIComponent(f.name), {
        method: 'PUT',
        body: { toml: buildAgentToml(f), soul: byId('agent-soul').value },
      });
      banner('Agent « ' + f.name + ' » enregistré (TOML + SOUL.md).', false);
    }
    state.currentAgent = f.name;
    await loadAgents();
    await loadProfiles();
    // agent TOML simple : le profil est créé par l'auto-sync → on y pose la couleur ensuite
    const synced = profileFor(f.name);
    if (synced && (synced.color || '') !== (f.color || '')) {
      await api('/api/profiles/' + encodeURIComponent(f.name), { method: 'PUT', body: { color: f.color || '' } });
      await loadProfiles();
    }
    renderAgentLook();
    fillAllSelects();
    fillAgentFormSelects();
    renderAgentList();
    renderAgentRail();
    if (byId('project-members')) fillProjectMembers('project-members');
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onAgentDelete() {
  const name = byId('agent-name').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    banner('Sélectionnez d’abord un agent à supprimer.', true);
    return;
  }
  if (!confirm('Supprimer l’agent « ' + name + ' » ?')) return;
  try {
    const prof = (state.profiles || []).find((p) => p.name === name);
    if (prof) {
      const rm = confirm('Supprimer aussi le TOML/prompt vibe générés (~/.vibe/agents/' + name + '.toml, ~/.vibe/prompts/' + name + '.md) ?');
      await api('/api/profiles/' + encodeURIComponent(name), { method: 'DELETE', body: { removeVibeAgent: rm } });
    } else {
      await api('/api/agents/' + encodeURIComponent(name), { method: 'DELETE' });
    }
    state.currentAgent = null;
    fillAgentForm({ name: '', skills: [], tools: [] });
    await loadAgents();
    await loadProfiles();
    fillAllSelects();
    renderAgentList();
    renderAgentRail();
    if (byId('project-members')) fillProjectMembers('project-members');
    banner('Agent supprimé.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- profils d'agents (home dédiée façon Hermes : profiles/<nom>/) ---------- */

async function loadProfiles() {
  const data = await api('/api/profiles');
  state.profiles = (data && data.profiles) || [];
  renderAgentRail();
  applyChatTheme();
  // couvre l'ordre de chargement : les sélecteurs de profils (projets + réglages)
  fillProfileSelects(['project-default-profile', 'project-edit-default-profile', 'set-profile'],
    (state.settings && state.settings.defaultProfile) || '');
}

async function loadSkills() {
  const data = await api('/api/skills');
  state.skills = (data && data.skills) || [];
}

async function chatWithProfile(name, forceNew) {
  try {
    let data;
    if (!forceNew) {
      const existing = [...state.sessions].filter((s) => s.profile === name)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
      if (existing) data = { session: existing };
    }
    if (!data) {
      data = await api('/api/profiles/' + encodeURIComponent(name) + '/chat', { method: 'POST', body: {} });
    }
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    const p = (state.profiles || []).find((x) => x.name === name);
    banner('Chat avec le profil « ' + ((p && p.displayName) || name) + ' ».', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ----- agents managés Mistral (§12.4) ----- */
async function loadMistralSection() {
  const statusEl = byId('mistral-status');
  try {
    state.mistralStatus = await api('/api/mistral/status');
  } catch (e) {
    if (e.status === 401) { renderMistralStatus(); return; }
    state.mistralStatus = null;
  }
  renderMistralStatus();
  if (state.mistralStatus && state.mistralStatus.configured) {
    try {
      const d = await api('/api/mistral/agents');
      state.mistralAgents = (d && d.agents) || [];
    } catch (e) {
      if (e.status !== 401) banner('Agents Mistral : ' + e.message, true);
      state.mistralAgents = [];
    }
    try {
      const c = await api('/api/mistral/connectors');
      state.connectors = (c && c.connectors) || [];
    } catch { state.connectors = []; }
    renderMistralAgents();
    fillConnectors();
    if (byId('project-members')) fillProjectMembers('project-members');
    renderAgentRail();
  }
}

function renderMistralStatus() {
  const s = byId('mistral-status');
  s.replaceChildren();
  const st = state.mistralStatus;
  if (!st) {
    s.appendChild(el('span', 'badge ko', 'indisponible'));
    s.appendChild(document.createTextNode(' API Mistral injoignable (backend v3 requis).'));
    return;
  }
  if (st.configured) {
    s.appendChild(el('span', 'badge ok', 'configuré'));
    s.appendChild(document.createTextNode(' API Mistral prête (base : ' + (st.base || '—') + ').'));
  } else {
    s.appendChild(el('span', 'badge ko', 'non configuré'));
    s.appendChild(document.createTextNode(' Définissez MISTRAL_API_KEY (ou VIBECODEWEB_MISTRAL_API_KEY) côté serveur pour activer les agents managés.'));
  }
}

function renderMistralAgents() {
  const box = byId('mistral-agent-list');
  box.replaceChildren();
  if (!state.mistralAgents.length) {
    box.appendChild(el('p', 'empty', 'Aucun agent managé.'));
    return;
  }
  for (const a of state.mistralAgents) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, a.name || a.id));
    head.appendChild(el('span', 'badge mistral', a.id || ''));
    if (a.model) head.appendChild(el('span', 'badge model', a.model));
    const btns = el('div', 'btn-row');
    const chat = el('button', 'primary', 'Discuter');
    chat.type = 'button';
    chat.addEventListener('click', () => chatWithMistralAgent(a));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer l’agent managé « ' + (a.name || a.id) + ' » côté Mistral ?')) return;
      try {
        await api('/api/mistral/agents/' + encodeURIComponent(a.id), { method: 'DELETE' });
        banner('Agent managé supprimé.', false);
        await loadMistralSection();
      } catch (e) {
        if (e.status !== 401) banner(e.message, true);
      }
    });
    btns.appendChild(chat);
    btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    if (a.description) card.appendChild(el('p', 'dim', a.description));
    box.appendChild(card);
  }
}

function fillConnectors() {
  const sel = byId('ma-connectors');
  sel.replaceChildren();
  for (const c of state.connectors) {
    const opt = document.createElement('option');
    opt.value = c.id || c.name;
    opt.textContent = (c.name || c.id) + (c.id && c.name ? ' (' + c.id + ')' : '');
    sel.appendChild(opt);
  }
}

async function chatWithMistralAgent(a) {
  try {
    // §12.4 : session kind "mistral" → chat avec l'agent managé, puis sélection dans le chat
    const data = await api('/api/sessions', {
      method: 'POST',
      body: { kind: 'mistral', mistralAgentId: a.id, title: a.name || a.id },
    });
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    banner('Session ouverte avec l’agent managé « ' + (a.name || a.id) + ' ».', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onMistralSubmit(ev) {
  ev.preventDefault();
  const body = {
    name: byId('ma-name').value.trim(),
    model: byId('ma-model').value,
  };
  if (!body.name) { banner('Le nom est requis.', true); return; }
  if (!body.model) { banner('Choisissez un modèle.', true); return; }
  const desc = byId('ma-description').value.trim();
  if (desc) body.description = desc;
  const instr = byId('ma-instructions').value.trim();
  if (instr) body.instructions = instr;
  const connectorIds = Array.from(byId('ma-connectors').selectedOptions).map((o) => o.value);
  if (connectorIds.length) body.connectorIds = connectorIds;
  const builtinTools = Array.from(byId('ma-tools').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value);
  if (builtinTools.length) body.builtinTools = builtinTools;
  try {
    await api('/api/mistral/agents', { method: 'POST', body });
    ev.target.reset();
    banner('Agent managé créé.', false);
    await loadMistralSection();
  } catch (e) {
    if (e.status === 503 || e.code === 'no_mistral_key') banner('Clé Mistral absente côté serveur (503 no_mistral_key).', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- vue réglages : settings + MCP + méta + audit ---------- */
async function onSettingsSubmit(ev) {
  ev.preventDefault();
  const body = {
    defaultAgent: byId('set-agent').value,
    defaultProfile: byId('set-profile').value, // '' = aucun profil par défaut
    defaultApprovalPolicy: byId('set-approval').value,
  };
  const model = byId('set-model').value;
  if (model) body.defaultModel = model;
  try {
    await api('/api/settings', { method: 'PUT', body });
    await refreshSettings();
    try { state.meta = await api('/api/meta'); } catch (e) { if (e.status === 401) throw e; }
    updateModelBadge();
    renderMeta();
    banner('Réglages enregistrés.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function loadMcpList() {
  try {
    const data = await api('/api/mcp');
    state.mcp = (data && data.servers) || [];
    renderMcpList();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function maskEnv(env) {
  return Object.keys(env || {}).map((k) => k + '=•••').join(', ');
}
function maskHeaders(arr) {
  return (arr || []).map((l) => {
    const s = String(l);
    const i = s.indexOf('=');
    return i > 0 ? s.slice(0, i + 1) + '•••' : s + '=•••';
  }).join(', ');
}

function renderMcpList() {
  const list = byId('mcp-list');
  list.replaceChildren();
  if (!state.mcp.length) {
    list.appendChild(el('p', 'empty', 'Aucun serveur MCP configuré.'));
    return;
  }
  for (const s of state.mcp) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, s.name));
    head.appendChild(el('span', 'badge', s.transport || 'stdio'));
    if (s.enabled === false) head.appendChild(el('span', 'badge off', 'désactivé'));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer le serveur MCP « ' + s.name + ' » ?')) return;
      try {
        await api('/api/mcp/' + encodeURIComponent(s.name), { method: 'DELETE' });
        await loadMcpList();
        banner('Serveur MCP supprimé.', false);
      } catch (e) {
        if (e.status !== 401) banner(e.message, true);
      }
    });
    head.appendChild(del);
    card.appendChild(head);
    const lines = [];
    if (s.url) lines.push('url : ' + s.url);
    if (s.command) lines.push('commande : ' + s.command + (Array.isArray(s.args) && s.args.length ? ' ' + s.args.join(' ') : ''));
    if (s.env && Object.keys(s.env).length) lines.push('env : ' + maskEnv(s.env));
    const hdrs = Array.isArray(s.headers) ? s.headers
      : (s.headers && typeof s.headers === 'object' ? Object.entries(s.headers).map(([k, v]) => k + '=' + v) : []);
    if (hdrs.length) lines.push('headers : ' + maskHeaders(hdrs));
    if (s.apiKeyEnv) lines.push('apiKeyEnv : ' + s.apiKeyEnv);
    card.appendChild(el('pre', 'kv', lines.join('\n') || '(aucun détail)'));
    list.appendChild(card);
  }
}

function parseKvLines(raw) {
  const out = {};
  for (const line of String(raw).split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}
function parseLines(raw) {
  return String(raw).split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}

async function onMcpSubmit(ev) {
  ev.preventDefault();
  const body = {
    name: byId('mcp-name').value.trim(),
    transport: byId('mcp-transport').value,
  };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(body.name)) {
    banner('Nom invalide (1 à 64 caractères : lettres, chiffres, _ , -).', true);
    return;
  }
  if (!['stdio', 'http', 'streamable-http'].includes(body.transport)) {
    banner('Transport invalide.', true);
    return;
  }
  const url = byId('mcp-url').value.trim();
  if (url) body.url = url;
  const command = byId('mcp-command').value.trim();
  if (command) body.command = command;
  const argsRaw = byId('mcp-args').value.trim();
  if (argsRaw) body.args = argsRaw.split(/\s+/).filter(Boolean);
  const env = parseKvLines(byId('mcp-env').value);
  if (Object.keys(env).length) body.env = env;
  const headers = parseLines(byId('mcp-headers').value);
  if (headers.length) body.header = headers;
  const apiKeyEnv = byId('mcp-apikeyenv').value.trim();
  if (apiKeyEnv) body.apiKeyEnv = apiKeyEnv;
  try {
    await api('/api/mcp', { method: 'POST', body });
    ev.target.reset();
    await loadMcpList();
    banner('Serveur MCP ajouté.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function renderMeta() {
  const m = state.meta || {};
  const eff = effSettings();
  const box = byId('meta-view');
  box.replaceChildren();
  const dl = el('dl', 'kv-list');
  const add = (k, v) => {
    dl.appendChild(el('dt', null, k));
    dl.appendChild(el('dd', null, v == null || v === '' ? '—' : String(v)));
  };
  add('Version Skiron', m.version);
  add('Version de vibe', m.vibeVersion);
  // B10 (§43) : /api/meta n'expose plus homeDir (cartographie du FS) — « — » si absent
  add('Dossier home (workdir auto)', m.homeDir || '—');
  add('Modèle effectif', eff.model);
  add('Agent effectif', eff.agent || 'aucun');
  add('Approbation effective', eff.approval);
  add('Tours max par run', m.maxTurns);
  add('Timeout d’un run (s)', m.runTimeoutSec);
  box.appendChild(dl);
  const pol = el('div', 'badge-row');
  pol.appendChild(el('span', 'dim', 'Politiques d’approbation : '));
  for (const p of m.approvalPolicies || []) pol.appendChild(el('span', 'badge', p));
  box.appendChild(pol);
  const dirs = el('div', 'badge-row');
  dirs.appendChild(el('span', 'dim', 'Répertoires autorisés : '));
  // B10 (§43) : allowedDirs n'est plus exposé par /api/meta
  if (Array.isArray(m.allowedDirs) && m.allowedDirs.length) {
    for (const d of m.allowedDirs) dirs.appendChild(el('span', 'badge dir', d));
  } else {
    dirs.appendChild(el('span', 'dim', 'non exposés par le serveur (renforcé §43)'));
  }
  box.appendChild(dirs);
  const models = el('div', 'badge-row');
  models.appendChild(el('span', 'dim', 'Modèles disponibles : '));
  for (const md of modelList()) models.appendChild(el('span', 'badge model', md));
  box.appendChild(models);
}

function renderAudit(entries, containerId) {
  const box = byId(containerId || 'audit-list');
  if (!box) return;
  box.replaceChildren();
  if (!entries.length) {
    box.appendChild(el('p', 'empty', 'Aucune entrée d’audit.'));
    return;
  }
  const table = el('table', 'audit');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of ['Date', 'IP', 'Action', 'Cible', 'Statut']) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = el('tbody');
  for (const e of entries) {
    const tr = el('tr');
    tr.appendChild(el('td', null, fmtTs(e.ts)));
    tr.appendChild(el('td', null, e.ip || '—'));
    tr.appendChild(el('td', null, e.action || '—'));
    tr.appendChild(el('td', null, e.target || '—'));
    const s = String(e.status || '');
    const ko = /error|fail|denied|unauthorized|forbidden|conflict|rate|too_large|^4\d\d|^5\d\d|^ko/i.test(s);
    const td = el('td');
    td.appendChild(el('span', 'badge ' + (ko ? 'ko' : 'ok'), s));
    tr.appendChild(td);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  box.appendChild(table);
}

/* ---------- §42 : Réglages en page flottante avec sidebar de catégories ----------
 * Ajouter une catégorie plus tard = 1 bloc <section class="settings-cat" data-cat="…"> dans
 * #settings-content (index.html) + 1 entrée ici. Les ids existants du contrat §8 sont
 * inchangés. La dernière catégorie ouverte est persistée (localStorage). */
// icônes = symboles monochromes uniquement (pas d'emoji) — choix de l'utilisateur
// §45 : icônes en SVG (tracés), construites via createElementNS — les glyphes Unicode
// s'affichaient en points minuscules selon les polices installées.
const SETTINGS_CATS = [
  { id: 'general', label: 'Général', icon: ['M4 6.5h9', 'M17 6.5h3', 'M4 12h3', 'M11 12h9', 'M4 17.5h11', 'M19 17.5h1', 'M13 6.5a2 2 0 1 0 4 0a2 2 0 1 0-4 0', 'M7 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0', 'M15 17.5a2 2 0 1 0 4 0a2 2 0 1 0-4 0'] },
  { id: 'mcp', label: 'Connecteurs MCP', icon: ['M9 3v5', 'M15 3v5', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v4'] },
  { id: 'gateway', label: 'Gateway messagerie', icon: ['M21 3 10 14', 'M21 3l-6.5 18-4.5-7-7-4.5z'] },
  { id: 'backup', label: 'Sauvegarde', icon: ['M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4', 'M12 3v12', 'M7.5 10.5 12 15l4.5-4.5'] },
  { id: 'tools', label: 'Outils personnalisés', icon: ['M14.7 6.3a4 4 0 0 0-5.4 5.4l-5.8 5.8a1.8 1.8 0 0 0 2.5 2.5l5.8-5.8a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z'] },
  { id: 'v9', label: 'v9 (agentique)', icon: ['M12 3v2.5', 'M12 18.5V21', 'M3 12h2.5', 'M18.5 12H21', 'M5.6 5.6l1.8 1.8', 'M16.6 16.6l1.8 1.8', 'M5.6 18.4l1.8-1.8', 'M16.6 7.4l1.8-1.8', 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z'] },
  { id: 'server', label: 'Serveur & audit', icon: ['M4 4.5h16v6H4z', 'M4 13.5h16v6H4z', 'M8 7.5h.01', 'M8 16.5h.01'] },
];
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgIcon(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}
const SETTINGS_CAT_KEY = 'vcw.settingsCat';

function settingsActivate(catId) {
  const cat = SETTINGS_CATS.find((c) => c.id === catId) ? catId : SETTINGS_CATS[0].id;
  for (const b of $$('#settings-nav button[data-cat]')) {
    b.classList.toggle('active', b.dataset.cat === cat);
  }
  for (const s of $$('#settings-content .settings-cat')) {
    s.classList.toggle('active', s.dataset.cat === cat);
  }
  try { localStorage.setItem(SETTINGS_CAT_KEY, cat); } catch { /* ignore */ }
}

function renderSettingsNav() {
  const nav = byId('settings-nav');
  if (!nav || nav.dataset.built === '1') return;
  nav.dataset.built = '1';
  nav.replaceChildren();
  for (const c of SETTINGS_CATS) {
    const b = el('button', null);
    b.type = 'button';
    b.dataset.cat = c.id;
    b.setAttribute('role', 'tab');
    const ic = el('span', 'nav-icon');
    ic.appendChild(svgIcon(c.icon));
    b.appendChild(ic);
    b.appendChild(el('span', null, c.label));
    b.addEventListener('click', () => settingsActivate(c.id));
    nav.appendChild(b);
  }
  let saved = null;
  try { saved = localStorage.getItem(SETTINGS_CAT_KEY); } catch { /* ignore */ }
  settingsActivate(saved || SETTINGS_CATS[0].id);
}

function closeSettings() {
  location.hash = '#/chat'; // retour à la vue chat (comportement attendu après fermeture)
}

async function loadSettingsView() {
  renderSettingsNav();
  try {
    state.meta = await api('/api/meta');
    await refreshSettings();
    renderMeta();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
  await loadMcpList();
  try { await loadGateway(); } catch { /* 401 → écran de login via api() */ }
  try { await loadTools(); } catch { /* 401 → écran de login via api() */ }
  // aperçu seulement : page dédiée #/audit pour la liste complète (sinon « le bordel »)
  try {
    const data = await api('/api/audit?limit=20');
    renderAudit((data && data.entries) || [], 'audit-list');
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
  fillV9Form(); // v9 §48.7 — catégorie « v9 » (options de run par source)
}

async function loadAuditView() {
  try {
    const data = await api('/api/audit?limit=1000');
    renderAudit((data && data.entries) || [], 'audit-list-full');
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- panneau « Gateway » multi-plateformes (vue Réglages, addendum v8 §18/§20) ----------
 * Contrat API (src/features/gateway.js, routes génériques par plateforme) :
 *   GET    /api/gateway/status                     → { telegram:{ configured, enabled, polling, chats, lastUpdateId }, discord:{ …, lastMessageId } }
 *   POST   /api/gateway/:platform/toggle {enabled} → { <platform>:{…} } (503 not_configured si <PLATFORM>_BOT_TOKEN absent)
 *   GET    /api/gateway/:platform/chats            → { chats:[{ chatId, sessionId, title, createdAt }] }
 *   POST   /api/gateway/:platform/chats {chatId, sessionId?, label?} → 201 { chat }
 *   DELETE /api/gateway/:platform/chats/:chatId    → { ok:true } (unlink ; la session est conservée)
 *   POST   /api/gateway/:platform/test {chatId, text, label?} → 202 { enqueued:true, queueDepth }
 * Toutes les mutations passent par api() (header X-Requested-With). Le panneau est rendu en
 * boucle sur les clés de /api/gateway/status : UN sous-panneau par plateforme (ids dynamiques
 * « gateway-…-<platform> »), dans le conteneur englobant id="gateway-panel" (contrat test). */
const RE_GW_CHAT_ID = {
  telegram: /^-?\d{1,19}$/, // même validation que RE_TG_CHAT_ID côté serveur
  discord: /^\d{1,20}$/,    // snowflake Discord (RE_DC_ROOM_ID côté serveur)
};
const RE_GW_CHAT_ID_FALLBACK = /^[^\s]{1,64}$/; // plateforme future : non vide, sans espace (le serveur revalide)
const GW_PLATFORM_META = {
  telegram: {
    label: 'Telegram', icon: '→', // monochrome
    chatIdLabel: 'Chat ID Telegram', chatIdPlaceholder: '-1001234567890',
    chatIdHint: 'entier Telegram attendu, ex. -1001234567890',
    sessionHint: 'id d’une session existante (sinon session « telegram: … » créée)',
  },
  discord: {
    label: 'Discord', icon: '●', // monochrome
    chatIdLabel: 'ID de salon Discord', chatIdPlaceholder: '123456789012345678',
    chatIdHint: 'snowflake Discord attendu (chiffres uniquement), ex. 123456789012345678',
    sessionHint: 'id d’une session existante (sinon session « discord: … » créée)',
  },
};
const gwPanels = new Map(); // platform → { root, dl, note, btn, list } (sous-panneaux construits à la volée)

function gwMeta(p) {
  return GW_PLATFORM_META[p] || {
    label: p.charAt(0).toUpperCase() + p.slice(1), icon: '@', // monochrome (fallback plateforme)
    chatIdLabel: 'ID de room', chatIdPlaceholder: '…',
    chatIdHint: 'identifiant de room attendu par ' + p,
    sessionHint: 'id d’une session existante (sinon session « ' + p + ': … » créée)',
  };
}
function gwChatIdOk(p, chatId) {
  return (RE_GW_CHAT_ID[p] || RE_GW_CHAT_ID_FALLBACK).test(chatId);
}
function gwCursorKey(t) {
  // telegram → lastUpdateId, discord → lastMessageId : toute clé /^last[A-Z]/ convient
  return Object.keys(t).find((k) => /^last[A-Z]/.test(k)) || null;
}

async function loadGateway() {
  try {
    const data = await api('/api/gateway/status');
    state.gateway = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch (e) {
    if (e.status === 401) throw e;
    state.gateway = null; // route absente (backend sans gateway) : panneau inactif, note affichée
  }
  state.gatewayChats = {};
  state.gatewayChatErrors = {};
  ensureGatewayPanels(); // squelette : un sous-panneau par plateforme (ou note « route absente »)
  if (!state.gateway) return;
  for (const p of Object.keys(state.gateway)) renderGatewayStatus(p);
  await Promise.all(Object.keys(state.gateway).map((p) => loadGatewayChats(p)));
}

function ensureGatewayPanels() {
  const root = byId('gateway-panel');
  if (!root) return;
  const platforms = state.gateway ? Object.keys(state.gateway) : [];
  for (const [p, refs] of Array.from(gwPanels)) { // sous-panneaux des plateformes disparues
    if (!platforms.includes(p)) { refs.root.remove(); gwPanels.delete(p); }
  }
  if (!platforms.length) {
    gwPanels.clear();
    root.replaceChildren();
    root.appendChild(el('p', 'banner error', state.gateway === null
      ? 'Route /api/gateway indisponible pour l’instant (backend sans passerelle) — panneau inactif.'
      : 'Aucune plateforme de passerelle exposée par /api/gateway/status.'));
    return;
  }
  for (const p of platforms) {
    if (!gwPanels.has(p)) root.appendChild(buildGatewayPlatformPanel(p));
  }
}

function buildGatewayPlatformPanel(p) {
  const meta = gwMeta(p);
  const root = el('section', 'panel gateway-platform');
  root.id = 'gateway-panel-' + p;
  root.dataset.platform = p;
  root.appendChild(el('h3', null, meta.icon + ' Passerelle ' + meta.label));
  const desc = el('p', 'dim small');
  desc.appendChild(document.createTextNode(
    'Le serveur interroge l’API ' + meta.label + ' en polling (aucun webhook entrant) : chaque room est mappée vers une session Skiron, un message entrant lance un run vibe et la dernière réponse assistant est renvoyée à la room. Configuré via '));
  desc.appendChild(el('code', null, p.toUpperCase() + '_BOT_TOKEN'));
  desc.appendChild(document.createTextNode(' côté serveur (jamais affiché ici).'));
  root.appendChild(desc);

  const dl = el('dl', 'kv-list gateway-status');
  dl.id = 'gateway-status-' + p;
  root.appendChild(dl);
  const note = el('p', 'banner error gateway-note');
  note.id = 'gateway-note-' + p;
  note.hidden = true;
  root.appendChild(note);
  const btnRow = el('div', 'btn-row');
  const btn = el('button', 'primary', 'Activer');
  btn.type = 'button';
  btn.id = 'gateway-toggle-btn-' + p;
  btn.dataset.gwAction = 'toggle';
  btn.dataset.platform = p;
  btnRow.appendChild(btn);
  root.appendChild(btnRow);

  root.appendChild(el('h3', null, 'Rooms mappées'));
  const list = el('div', 'card-list gateway-chat-list');
  list.id = 'gateway-chat-list-' + p;
  root.appendChild(list);

  const linkForm = el('form');
  linkForm.id = 'gateway-link-form-' + p;
  linkForm.dataset.gwForm = 'link';
  linkForm.dataset.platform = p;
  linkForm.appendChild(el('h3', null, 'Lier une room'));
  const gridL = el('div', 'form-grid');
  const lblChatL = el('label', null, meta.chatIdLabel);
  lblChatL.htmlFor = 'gateway-link-chatid-' + p;
  const chatL = el('input');
  chatL.type = 'text'; chatL.id = 'gateway-link-chatid-' + p; chatL.name = 'chatId';
  chatL.required = true; chatL.maxLength = 20; chatL.placeholder = meta.chatIdPlaceholder;
  const lblSess = el('label', null, 'Session liée (optionnel)');
  lblSess.htmlFor = 'gateway-link-session-' + p;
  const sessL = el('input');
  sessL.type = 'text'; sessL.id = 'gateway-link-session-' + p; sessL.name = 'sessionId';
  sessL.maxLength = 64; sessL.placeholder = meta.sessionHint;
  gridL.appendChild(lblChatL); gridL.appendChild(chatL);
  gridL.appendChild(lblSess); gridL.appendChild(sessL);
  linkForm.appendChild(gridL);
  const rowL = el('div', 'btn-row');
  const subL = el('button', 'primary', 'Lier la room');
  subL.type = 'submit';
  rowL.appendChild(subL);
  linkForm.appendChild(rowL);
  root.appendChild(linkForm);

  const testForm = el('form');
  testForm.id = 'gateway-test-form-' + p;
  testForm.dataset.gwForm = 'test';
  testForm.dataset.platform = p;
  testForm.appendChild(el('h3', null, 'Tester un message'));
  const gridT = el('div', 'form-grid');
  const lblChatT = el('label', null, meta.chatIdLabel);
  lblChatT.htmlFor = 'gateway-test-chatid-' + p;
  const chatT = el('input');
  chatT.type = 'text'; chatT.id = 'gateway-test-chatid-' + p; chatT.name = 'chatId';
  chatT.required = true; chatT.maxLength = 20; chatT.placeholder = meta.chatIdPlaceholder;
  const lblText = el('label', null, 'Texte');
  lblText.htmlFor = 'gateway-test-text-' + p;
  const textT = el('textarea');
  textT.id = 'gateway-test-text-' + p; textT.name = 'text';
  textT.rows = 3; textT.maxLength = 20000; textT.required = true;
  textT.placeholder = 'Message simulé, comme s’il venait de ' + meta.label + '…';
  gridT.appendChild(lblChatT); gridT.appendChild(chatT);
  gridT.appendChild(lblText); gridT.appendChild(textT);
  testForm.appendChild(gridT);
  const rowT = el('div', 'btn-row');
  const subT = el('button', null, 'Envoyer le test');
  subT.type = 'submit';
  rowT.appendChild(subT);
  testForm.appendChild(rowT);
  root.appendChild(testForm);

  gwPanels.set(p, { root, dl, note, btn, list });
  return root;
}

function renderGatewayStatus(p) {
  const refs = gwPanels.get(p);
  const t = state.gateway && state.gateway[p];
  if (!refs || !t) return;
  const { dl, note, btn } = refs;
  dl.replaceChildren();
  const addRow = (k) => {
    dl.appendChild(el('dt', null, k));
    const dd = el('dd');
    dl.appendChild(dd);
    return dd;
  };
  addRow('Configuration').textContent = t.configured ? 'configurée' : 'non configurée';
  const ddEtat = addRow('État');
  ddEtat.appendChild(el('span', 'badge ' + (t.enabled ? 'ok' : 'off'), t.enabled ? 'activée' : 'désactivée'));
  if (t.polling) ddEtat.appendChild(el('span', 'badge run', 'polling actif'));
  addRow('Rooms mappées').textContent = String(t.chats == null ? 0 : t.chats);
  const ck = gwCursorKey(t);
  addRow(ck || 'cursor').textContent = ck && t[ck] != null ? String(t[ck]) : '—';
  note.hidden = !!t.configured;
  if (!t.configured) note.textContent = p.toUpperCase() + '_BOT_TOKEN non défini côté serveur — la passerelle ' + p + ' est inactive.';
  btn.disabled = !t.configured;
  btn.textContent = t.enabled ? 'Désactiver' : 'Activer';
  btn.classList.toggle('danger', !!t.enabled);
  btn.classList.toggle('primary', !t.enabled);
}

async function loadGatewayChats(p) {
  try {
    const data = await api('/api/gateway/' + encodeURIComponent(p) + '/chats');
    state.gatewayChats[p] = (data && data.chats) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.gatewayChats[p] = null;
    state.gatewayChatErrors[p] = e.message;
  }
  renderGatewayChats(p);
}

function renderGatewayChats(p) {
  const refs = gwPanels.get(p);
  if (!refs) return;
  const list = refs.list;
  const chats = state.gatewayChats[p];
  list.replaceChildren();
  if (chats == null) {
    list.appendChild(el('p', 'empty', 'Rooms indisponibles — ' + (state.gatewayChatErrors[p] || 'chargement…') + '.'));
    return;
  }
  if (!chats.length) {
    list.appendChild(el('p', 'empty', 'Aucune room ' + p + ' mappée — liez-en une ci-dessous.'));
    return;
  }
  for (const c of chats) {
    const card = el('div', 'card gateway-chat-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, c.title || ('room ' + c.chatId)));
    head.appendChild(el('span', 'badge dir', String(c.chatId)));
    if (c.profile) head.appendChild(el('span', 'badge mistral', 'profil · ' + c.profile)); // v8 §30
    const btns = el('div', 'btn-row');
    const open = el('button', 'btn-mini', 'Ouvrir');
    open.type = 'button';
    open.dataset.gwAction = 'open';
    open.dataset.platform = p;
    open.dataset.chatid = c.chatId;
    open.dataset.sessionid = c.sessionId || '';
    open.title = 'Ouvrir la session liée dans le chat (' + (c.sessionId || '—') + ')';
    const unlink = el('button', 'btn-mini danger', 'Dissocier');
    unlink.type = 'button';
    unlink.dataset.gwAction = 'unlink';
    unlink.dataset.platform = p;
    unlink.dataset.chatid = c.chatId;
    unlink.title = 'Dissocier cette room (la session liée est conservée)';
    btns.appendChild(open);
    btns.appendChild(unlink);
    head.appendChild(btns);
    card.appendChild(head);
    card.appendChild(el('p', 'dim small',
      'session : ' + (c.sessionId || '—') + (c.createdAt ? ' · créé ' + fmtRel(c.createdAt) : '')));
    list.appendChild(card);
  }
}

/* Délégation sur #gateway-panel : les sous-panneaux sont rendus à la volée (plateformes futures comprises). */
async function onGatewayClick(ev) {
  const b = ev.target.closest('button[data-gw-action]');
  if (!b || !b.dataset.platform) return;
  const p = b.dataset.platform;
  if (b.dataset.gwAction === 'toggle') return onGatewayToggle(p);
  const chatId = b.dataset.chatid;
  if (b.dataset.gwAction === 'open') {
    const sid = b.dataset.sessionid;
    if (!sid) { banner('Cette room n’est liée à aucune session.', true); return; }
    try {
      // même pattern qu’un clic sur la sidebar / qu’une création de chat
      await loadSessions(sid);
      if (location.hash !== '#/chat') location.hash = '#/chat';
      else route();
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
    return;
  }
  if (b.dataset.gwAction === 'unlink') {
    if (!confirm('Dissocier la room ' + chatId + ' (' + p + ') ? La session liée est conservée.')) return;
    try {
      await api('/api/gateway/' + encodeURIComponent(p) + '/chats/' + encodeURIComponent(chatId), { method: 'DELETE' });
      banner('Room ' + chatId + ' dissociée sur ' + p + ' (session conservée).', false);
      await loadGateway(); // rafraîchit tous les panneaux (compteur de rooms + listes)
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
  }
}

function onGatewaySubmit(ev) {
  const form = ev.target.closest('form[data-gw-form]');
  if (!form || !form.dataset.platform) return;
  ev.preventDefault();
  const p = form.dataset.platform;
  if (form.dataset.gwForm === 'link') onGatewayLinkSubmit(p, form);
  else if (form.dataset.gwForm === 'test') onGatewayTestSubmit(p, form);
}

async function onGatewayToggle(p) {
  const t = state.gateway && state.gateway[p];
  if (!t || !t.configured) {
    banner('Passerelle ' + p + ' non configurée : ' + p.toUpperCase() + '_BOT_TOKEN non défini côté serveur.', true);
    return;
  }
  try {
    const data = await api('/api/gateway/' + encodeURIComponent(p) + '/toggle', { method: 'POST', body: { enabled: !t.enabled } });
    if (data && data[p]) state.gateway[p] = data[p];
    banner('Passerelle ' + gwMeta(p).label + ' ' + (state.gateway[p] && state.gateway[p].enabled ? 'activée.' : 'désactivée.'), false);
  } catch (e) {
    if (e.status === 503 || e.code === 'not_configured') banner('Passerelle ' + p + ' non configurée : ' + p.toUpperCase() + '_BOT_TOKEN non défini côté serveur.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
  renderGatewayStatus(p); // rafraîchit le sous-panneau (bouton Activer/Désactiver, badges)
}

function gwFormValue(form, name) {
  const input = form.querySelector('[name="' + name + '"]');
  return input ? input.value : '';
}

async function onGatewayLinkSubmit(p, form) {
  const chatId = gwFormValue(form, 'chatId').trim();
  const sessionId = gwFormValue(form, 'sessionId').trim();
  if (!gwChatIdOk(p, chatId)) {
    banner('chatId invalide pour ' + p + ' (' + gwMeta(p).chatIdHint + ').', true);
    return;
  }
  const body = { chatId };
  if (sessionId) body.sessionId = sessionId; // vide → le serveur crée la session « <platform>: … »
  try {
    const data = await api('/api/gateway/' + encodeURIComponent(p) + '/chats', { method: 'POST', body });
    form.reset();
    banner('Room ' + chatId + ' liée sur ' + p +
      (data && data.chat && data.chat.sessionId ? ' à la session ' + data.chat.sessionId : '') + '.', false);
    await loadGateway();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onGatewayTestSubmit(p, form) {
  const chatId = gwFormValue(form, 'chatId').trim();
  const text = gwFormValue(form, 'text');
  if (!gwChatIdOk(p, chatId)) {
    banner('chatId invalide pour ' + p + ' (' + gwMeta(p).chatIdHint + ').', true);
    return;
  }
  if (!text.trim() || text.length > 20000) {
    banner('Texte requis (1…20 000 caractères).', true);
    return;
  }
  try {
    const data = await api('/api/gateway/' + encodeURIComponent(p) + '/test', { method: 'POST', body: { chatId, text } });
    form.reset();
    const depth = data && data.queueDepth != null ? ' (file : ' + data.queueDepth + ' message(s))' : '';
    banner('Message de test mis en file sur la room ' + chatId + ' (' + p + ')' + depth + '.', false);
    await loadGateway();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- outils personnalisés vcw_* (addendum v4 §13.4/§13.5) ----------
 * Persistés côté serveur dans data/tools.json, exposés à vibe via le pont MCP stdio
 * « vibecodeweb-tools » (POST /api/tools/install). Backend v4 requis : si la route
 * /api/tools n'existe pas encore (404), la section affiche une note sobre. */
async function loadTools() {
  const box = byId('tool-list');
  try {
    const data = await api('/api/tools');
    state.tools = (data && data.tools) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.tools = [];
    if (box) {
      box.replaceChildren();
      box.appendChild(el('p', 'empty',
        'Route /api/tools indisponible pour l’instant (backend v4 requis) — ' + e.message + '.'));
    }
    return;
  }
  renderToolList();
}

function headersToLines(h) {
  if (!h) return [];
  if (Array.isArray(h)) return h.map(String);
  if (typeof h === 'object') return Object.entries(h).map(([k, v]) => k + '=' + v);
  return [String(h)];
}

function renderToolList() {
  const box = byId('tool-list');
  if (!box) return;
  box.replaceChildren();
  if (!state.tools.length) {
    box.appendChild(el('p', 'empty', 'Aucun outil personnalisé — créez-en un ou importez un JSON.'));
    return;
  }
  for (const t of state.tools) {
    const card = el('div', 'card tool-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, 'vcwx_' + t.name)); // F4 — exposé sous vcwx_<name> (alias vcw_<name> toujours accepté côté pont)
    head.appendChild(el('span', 'badge', t.type || ''));
    head.appendChild(el('span', 'badge ' + (t.enabled === false ? 'off' : 'ok'), t.enabled === false ? 'désactivé' : 'activé'));
    const btns = el('div', 'btn-row');
    const tg = el('button', null, t.enabled === false ? 'Activer' : 'Désactiver');
    tg.type = 'button';
    tg.addEventListener('click', () => toggleTool(t));
    const edit = el('button', null, 'Éditer');
    edit.type = 'button';
    edit.addEventListener('click', () => editTool(t));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', () => deleteTool(t));
    btns.appendChild(tg);
    btns.appendChild(edit);
    btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    if (t.description) card.appendChild(el('p', 'dim', t.description));
    const lines = [];
    if (t.type === 'http' && t.http) {
      lines.push((t.http.method || 'GET') + ' ' + (t.http.url || ''));
      const hl = headersToLines(t.http.headers);
      if (hl.length) lines.push('headers : ' + maskHeaders(hl)); // valeurs masquées (peuvent contenir des clés)
      if (t.http.body) lines.push('body : ' + truncate(String(t.http.body), 300));
    }
    if (t.type === 'command' && t.command) lines.push('commande : ' + truncate(String(t.command), 300));
    lines.push('params : ' + truncate(safeJson(t.params || {}), 300));
    if (t.id) lines.push('id : ' + t.id);
    card.appendChild(el('pre', 'kv', lines.join('\n') || '(aucun détail)'));
    box.appendChild(card);
  }
}

function syncToolTypeBlocks() {
  const type = byId('tool-type').value;
  byId('tool-http-block').hidden = type !== 'http';
  byId('tool-command-block').hidden = type !== 'command';
  byId('tool-cmd-warning').hidden = type !== 'command'; // avertissement sécurité §13.4
}

function toolFormReset() {
  const f = byId('tool-form');
  f.reset();
  byId('tool-id').value = '';
  byId('tool-form-title').textContent = 'Nouvel outil personnalisé';
  byId('tool-params').value = '{\n  "type": "object",\n  "properties": {}\n}';
  f.hidden = true;
  syncToolTypeBlocks();
}

function onToolNew() {
  toolFormReset();
  byId('tool-form').hidden = false;
  byId('tool-name').focus();
}

function editTool(t) {
  byId('tool-id').value = t.id || '';
  byId('tool-form-title').textContent = 'Éditer vcwx_' + t.name;
  byId('tool-name').value = t.name || '';
  byId('tool-description').value = t.description || '';
  byId('tool-type').value = t.type === 'command' ? 'command' : 'http';
  byId('tool-params').value = safeJson(t.params || { type: 'object', properties: {} });
  const h = t.http || {};
  byId('tool-method').value = h.method || 'POST';
  byId('tool-url').value = h.url || '';
  byId('tool-headers').value = headersToLines(h.headers).join('\n');
  byId('tool-body').value = h.body || '';
  byId('tool-command').value = t.command || '';
  syncToolTypeBlocks();
  byId('tool-form').hidden = false;
  byId('tool-name').focus();
}

function collectToolBody() {
  const name = byId('tool-name').value.trim();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new Error('Nom invalide : attendu ^[a-z][a-z0-9_]{1,63}$ (ex. ma_tache). L’outil sera exposé sous vcwx_<nom>.');
  }
  const type = byId('tool-type').value;
  if (type !== 'http' && type !== 'command') throw new Error('Type invalide (http | command).');
  let params;
  try { params = JSON.parse(byId('tool-params').value || '{}'); }
  catch { throw new Error('Params : JSON invalide.'); }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('Params : un objet JSON schema est requis.');
  }
  const desc = byId('tool-description').value.trim();
  if (!desc) throw new Error('Description requise (obligatoire côté serveur, <= 2000 car.).');
  const body = { name, description: desc, type, params };
  if (type === 'http') {
    const method = byId('tool-method').value;
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('Méthode HTTP invalide.');
    const url = byId('tool-url').value.trim();
    if (!/^https?:\/\/.+/i.test(url)) throw new Error('URL requise, http(s) uniquement.');
    const headers = parseKvLines(byId('tool-headers').value);
    body.http = { method, url };
    if (Object.keys(headers).length) body.http.headers = headers;
    const b = byId('tool-body').value;
    if (b.trim()) body.http.body = b;
  } else {
    const command = byId('tool-command').value.trim();
    if (!command) throw new Error('Commande requise pour un outil de type command (template {{param}}).');
    body.command = command;
  }
  return body;
}

async function onToolSubmit(ev) {
  ev.preventDefault();
  let body;
  try { body = collectToolBody(); } catch (e) { banner(e.message, true); return; }
  const id = byId('tool-id').value;
  try {
    if (id) await api('/api/tools/' + encodeURIComponent(id), { method: 'PUT', body });
    else await api('/api/tools', { method: 'POST', body });
    banner(id ? 'Outil vcwx_' + body.name + ' mis à jour.' : 'Outil vcwx_' + body.name + ' créé.', false);
    toolFormReset();
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function toggleTool(t) {
  try {
    await api('/api/tools/' + encodeURIComponent(t.id) + '/toggle', {
      method: 'POST',
      body: { enabled: t.enabled === false },
    });
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteTool(t) {
  if (!confirm('Supprimer l’outil vcwx_' + t.name + ' ?')) return;
  try {
    await api('/api/tools/' + encodeURIComponent(t.id), { method: 'DELETE' });
    banner('Outil vcwx_' + t.name + ' supprimé.', false);
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onToolExport() {
  // GET /api/tools/export → JSON téléchargeable (Content-Disposition côté serveur)
  try {
    const res = await fetch('/api/tools/export', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const d = await res.json(); msg = d.message || d.error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'vibecodeweb-tools.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    banner('Export JSON téléchargé (' + blob.size + ' octets).', false);
  } catch (e) {
    if (e.status !== 401) banner('Export : ' + e.message, true);
  }
}

async function onToolImportFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  let parsed;
  try { parsed = JSON.parse(await file.text()); }
  catch { banner('Fichier JSON invalide.', true); return; }
  const tools = Array.isArray(parsed) ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray(parsed.tools) ? parsed.tools : null);
  if (!tools) { banner('Format attendu : { "tools": [ … ] } (ou directement un tableau).', true); return; }
  try {
    const data = await api('/api/tools/import', { method: 'POST', body: { tools } });
    const n = data && data.imported != null ? ' — ' + data.imported + ' importé(s)' : '';
    banner('Import envoyé (' + tools.length + ' outil(s)' + n + ').', false);
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner('Import : ' + e.message, true);
  }
}

async function onToolInstall() {
  // POST /api/tools/install → enregistre le pont MCP stdio « vibecodeweb-tools » dans vibe
  const st = byId('tool-install-status');
  st.textContent = 'installation en cours…';
  try {
    const data = await api('/api/tools/install', { method: 'POST', body: {} });
    st.textContent = data && (data.message || data.status) ? String(data.message || data.status) : safeJson(data);
    banner('Pont MCP « vibecodeweb-tools » installé dans vibe.', false);
  } catch (e) {
    st.textContent = '';
    if (e.status !== 401) banner('Install : ' + e.message, true);
  }
}

/* ---------- vue Tâches (cron façon Hermes, addendum v8) ----------
 * Contrat API : GET /api/cron → { jobs:[job] } ; job = { id, name, prompt,
 * schedule:{kind:'interval',everySec}|{kind:'cron',expr}, sessionId, workdir, agent, profile,
 * model, approvalPolicy, enabled, createdAt, updatedAt, nextRunAt (ms), nextRunAtIso,
 * lastRunAt, lastRunId, lastStatus, lastError, runCount }.
 * Mutations : POST /api/cron (201 {job}), PUT /api/cron/:id (champs partiels),
 * DELETE /api/cron/:id, POST /api/cron/:id/toggle → {job}, POST /api/cron/:id/run → 202
 * {runId, sessionId, job} (409 si run déjà actif sur la session cible). */
async function loadTasks() {
  const box = byId('task-list');
  try {
    const data = await api('/api/cron');
    state.cronJobs = (data && data.jobs) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.cronJobs = [];
    if (box) {
      box.replaceChildren();
      box.appendChild(el('p', 'empty',
        'Route /api/cron indisponible pour l’instant (backend v8 requis) — ' + e.message + '.'));
    }
    return;
  }
  renderTaskList();
}

async function loadTasksView() {
  try { await loadTasks(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
}

function fmtEverySec(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return String(sec) + ' s';
  if (n % 86400 === 0) return (n / 86400) + ' j';
  if (n % 3600 === 0) return (n / 3600) + ' h';
  if (n % 60 === 0) return (n / 60) + ' min';
  return n + ' s';
}

function scheduleLabel(s) {
  if (!s || typeof s !== 'object') return 'planning inconnu';
  if (s.kind === 'interval') return 'intervalle · toutes les ' + fmtEverySec(s.everySec);
  if (s.kind === 'cron') return 'cron · « ' + String(s.expr || '') + ' »';
  return String(s.kind || '');
}

const CRON_STATUS_LABEL = { running: 'en cours', error: 'erreur', done: 'terminé', stopped: 'interrompu' };

function renderTaskList() {
  const box = byId('task-list');
  if (!box) return;
  box.replaceChildren();
  if (!state.cronJobs.length) {
    box.appendChild(el('p', 'empty', 'Aucune tâche planifiée — créez-en une avec « + Nouvelle tâche ».'));
    return;
  }
  const sorted = [...state.cronJobs].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  for (const job of sorted) renderTaskCard(job);
}

function renderTaskCard(job) {
  const box = byId('task-list');
  if (!box || !job) return;
  const card = el('div', 'card task-card');
  card.dataset.id = job.id;
  const head = el('div', 'card-head');
  head.appendChild(el('strong', null, job.name || job.id));
  head.appendChild(el('span', 'badge ' + (job.enabled ? 'ok' : 'off'), job.enabled ? 'active' : 'désactivée'));
  head.appendChild(el('span', 'badge', scheduleLabel(job.schedule)));
  if (job.lastStatus) {
    head.appendChild(el('span', 'badge st-' + job.lastStatus, CRON_STATUS_LABEL[job.lastStatus] || job.lastStatus));
  }
  const btns = el('div', 'btn-row');
  const tg = el('button', null, job.enabled ? 'Désactiver' : 'Activer');
  tg.type = 'button';
  tg.dataset.action = 'toggle';
  tg.dataset.id = job.id;
  const run = el('button', null, '▶ Exécuter');
  run.type = 'button';
  run.dataset.action = 'run';
  run.dataset.id = job.id;
  btns.appendChild(tg);
  btns.appendChild(run);
  const sessionId = job.sessionId || state.taskRunSessions[job.id];
  if (sessionId) {
    const ses = el('button', null, 'Ouvrir la session');
    ses.type = 'button';
    ses.dataset.action = 'session';
    ses.dataset.id = job.id;
    ses.dataset.session = sessionId;
    ses.title = 'Ouvrir la session de livraison ' + sessionId + ' dans le chat';
    btns.appendChild(ses);
  }
  const edit = el('button', null, 'Modifier');
  edit.type = 'button';
  edit.dataset.action = 'edit';
  edit.dataset.id = job.id;
  const del = el('button', 'danger', 'Supprimer');
  del.type = 'button';
  del.dataset.action = 'delete';
  del.dataset.id = job.id;
  const execsBtn = el('button', null, 'Exécutions');
  execsBtn.type = 'button';
  execsBtn.dataset.action = 'execs'; // v9 §48.3 — historique GET /api/cron/:id/executions?limit=50
  execsBtn.dataset.id = job.id;
  execsBtn.title = 'Historique des exécutions de ce job (horodatage, statut, durée)';
  btns.appendChild(edit);
  btns.appendChild(del);
  btns.appendChild(execsBtn);
  head.appendChild(btns);
  card.appendChild(head);

  const meta = el('div', 'task-meta');
  meta.appendChild(el('span', null, 'prochaine exécution : ' + (job.nextRunAtIso
    ? fmtTs(job.nextRunAtIso) + (job.nextRunAt ? ' (' + fmtRel(job.nextRunAt) + ')' : '')
    : '—')));
  meta.appendChild(el('span', null, 'dernier run : ' + (job.lastRunAt
    ? fmtTs(job.lastRunAt) + (job.lastStatus ? ' · ' + (CRON_STATUS_LABEL[job.lastStatus] || job.lastStatus) : '')
    : 'jamais')));
  meta.appendChild(el('span', null, 'runs : ' + (job.runCount || 0)));
  card.appendChild(meta);
  if (job.lastError) card.appendChild(el('p', 'dim small', 'dernière erreur : ' + job.lastError));

  const adv = [];
  if (job.agent) adv.push('agent @' + job.agent);
  if (job.profile) adv.push('profil ' + job.profile);
  if (job.model) adv.push('modèle ' + job.model);
  if (job.approvalPolicy) adv.push('approbation ' + job.approvalPolicy);
  if (job.workdir) adv.push('workdir ' + job.workdir);
  if (job.sessionId) adv.push('session ' + job.sessionId);
  if (adv.length) card.appendChild(el('p', 'dim small', adv.join(' · ')));

  const det = el('details', 'task-prompt');
  det.appendChild(el('summary', null, 'Prompt'));
  det.appendChild(el('pre', 'kv', job.prompt || ''));
  card.appendChild(det);

  // v9 §48.3 — conteneur de l’historique des exécutions (rempli à la demande par renderCronExecs)
  const execsBox = el('div', 'task-execs');
  execsBox.dataset.execsBox = job.id;
  execsBox.hidden = true;
  card.appendChild(execsBox);

  box.appendChild(card);
}

async function onTaskListClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  const id = b.dataset.id;
  const job = state.cronJobs.find((j) => j.id === id);
  if (!job) return;
  const action = b.dataset.action;
  try {
    if (action === 'toggle') {
      await api('/api/cron/' + encodeURIComponent(id) + '/toggle', { method: 'POST', body: {} });
    } else if (action === 'run') {
      const data = await api('/api/cron/' + encodeURIComponent(id) + '/run', { method: 'POST', body: {} });
      if (data && data.sessionId) state.taskRunSessions[id] = data.sessionId;
      banner('Run lancé pour « ' + (job.name || id) + ' »' +
        (data && data.runId ? ' (run ' + String(data.runId).slice(0, 8) + '…)' : '') + '.', false);
    } else if (action === 'session') {
      // même pattern que partout ailleurs : selectSession via loadSessions(sid) puis hash #/chat
      const sid = b.dataset.session;
      if (sid) {
        await loadSessions(sid);
        if (location.hash !== '#/chat') location.hash = '#/chat';
        else route();
      }
      return;
    } else if (action === 'edit') {
      openTaskModal(job);
      return;
    } else if (action === 'execs') {
      // v9 §48.3 — déplie/replie l’historique des exécutions du job (GET executions?limit=50)
      const card = b.closest('.task-card');
      const boxEl = card && card.querySelector('.task-execs');
      if (!boxEl) return;
      boxEl.hidden = !boxEl.hidden;
      if (!boxEl.hidden) await renderCronExecs(id, boxEl);
      return;
    } else if (action === 'delete') {
      if (!confirm('Supprimer la tâche « ' + (job.name || id) + ' » ?')) return;
      await api('/api/cron/' + encodeURIComponent(id), { method: 'DELETE' });
      banner('Tâche supprimée.', false);
    }
    await loadTasks(); // rafraîchit la liste après chaque mutation
  } catch (e) {
    if (e.status === 409) banner('Un run est déjà actif sur la session cible de ce job.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

/* ----- modale tâche (création / édition) ----- */

function onTaskSchedChange() {
  const checked = document.querySelector('input[name="task-sched"]:checked');
  const kind = checked ? checked.value : 'interval';
  byId('task-every-wrap').hidden = kind !== 'interval';
  byId('task-expr-wrap').hidden = kind !== 'cron';
}

/* v8 §24 — livraison du résultat à une room gateway (deliver: { platform, roomId } | null).
 * roomId : même validation que le backend (src/features/cron.js validateJobFields). */
const RE_TASK_DELIVER_ROOM = /^[A-Za-z0-9_.:-]{1,64}$/;

// active/désactive les deux champs de livraison selon la case à cocher
function onTaskDeliverChange() {
  const on = byId('task-deliver-on').checked;
  byId('task-deliver-platform').disabled = !on;
  byId('task-deliver-room').disabled = !on;
}

// plateformes exposées par GET /api/gateway/status → options de #task-deliver-platform
// (clés du statut = plateformes, « (aucune) » = pas de livraison) ; selected = platform du job en édition
async function fillTaskDeliverPlatforms(selected) {
  let platforms = [];
  try {
    const data = await api('/api/gateway/status');
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      state.gateway = data;
      platforms = Object.keys(data);
    }
  } catch (e) {
    if (e.status === 401) throw e;
    platforms = []; // route absente (backend sans gateway) : seule « (aucune) » est proposée
  }
  if (selected && !platforms.includes(selected)) platforms.unshift(selected); // job édité hors plateformes courantes
  const opts = [{ value: '', label: '(aucune)' }];
  for (const p of platforms) {
    const meta = gwMeta(p);
    opts.push({ value: p, label: meta.label + ' (' + p + ')' });
  }
  fillSelect(byId('task-deliver-platform'), opts, selected || '');
}

// select approbation façon /api/meta + option « Par défaut » (les autres selects avancés
// utilisent fillAgentSelect/fillProfileSelects/fillModelSelect qui ont déjà une option vide)
function fillTaskApprovalSelect(selected) {
  const m = state.meta || {};
  const policies = Array.isArray(m.approvalPolicies) && m.approvalPolicies.length
    ? m.approvalPolicies
    : ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
  const opts = [{ value: '', label: 'Par défaut' }]
    .concat(policies.map((p) => ({ value: p, label: p })));
  fillSelect(byId('task-approval'), opts, selected || '');
}

function openTaskModal(job) {
  const modal = byId('task-modal');
  if (!modal) return;
  const form = byId('task-form');
  if (form) form.reset();
  byId('task-id').value = job ? job.id : '';
  byId('task-modal-title').textContent = job ? 'Modifier « ' + (job.name || job.id) + ' »' : 'Nouvelle tâche';
  byId('task-submit').textContent = job ? 'Enregistrer' : 'Créer la tâche';
  fillAgentSelect(byId('task-agent'), true);
  fillProfileSelects(['task-profile'], '');
  fillModelSelect(byId('task-model'), true);
  fillTaskApprovalSelect('');
  if (job) {
    byId('task-name').value = job.name || '';
    byId('task-prompt').value = job.prompt || '';
    const sched = job.schedule || { kind: 'interval', everySec: 3600 };
    const radio = document.querySelector('input[name="task-sched"][value="' + (sched.kind === 'cron' ? 'cron' : 'interval') + '"]');
    if (radio) radio.checked = true;
    byId('task-every').value = sched.kind === 'interval' ? String(sched.everySec || 3600) : '3600';
    byId('task-expr').value = sched.kind === 'cron' ? String(sched.expr || '') : '';
    byId('task-session').value = job.sessionId || '';
    byId('task-agent').value = job.agent || '';
    byId('task-profile').value = job.profile || '';
    byId('task-model').value = job.model || '';
    byId('task-approval').value = job.approvalPolicy || '';
  }
  // v8 §24 — pré-remplissage de la livraison : case cochée si job.deliver non null
  const deliver = job && job.deliver && typeof job.deliver === 'object' ? job.deliver : null;
  byId('task-deliver-on').checked = !!deliver;
  byId('task-deliver-room').value = deliver ? String(deliver.roomId || '') : '';
  fillTaskDeliverPlatforms(deliver ? String(deliver.platform || '') : '')
    .catch((e) => { if (e.status !== 401) banner(e.message, true); });
  onTaskDeliverChange();
  onTaskSchedChange();
  modal.hidden = false;
  byId('task-name').focus();
}

function closeTaskModal() {
  const m = byId('task-modal');
  if (m) m.hidden = true;
}

function collectTaskBody(isEdit) {
  const name = byId('task-name').value.trim();
  if (!name) throw new Error('Le nom est requis (1..80 caractères).');
  const prompt = byId('task-prompt').value;
  if (!prompt.trim()) throw new Error('Le prompt est requis.');
  if (prompt.length > 20000) throw new Error('Prompt trop long (> 20 000 car.).');
  const checked = document.querySelector('input[name="task-sched"]:checked');
  const kind = checked ? checked.value : 'interval';
  let schedule;
  if (kind === 'interval') {
    const raw = byId('task-every').value;
    const n = Number(raw);
    if (raw === '' || !Number.isInteger(n) || n < 30 || n > 31536000) {
      throw new Error('Intervalle invalide : entier 30..31536000 secondes attendu.');
    }
    schedule = { kind: 'interval', everySec: n };
  } else {
    const expr = byId('task-expr').value.trim().replace(/\s+/g, ' ');
    if (expr.split(' ').length !== 5) {
      throw new Error('Expression cron invalide : 5 champs attendus (ex. « 0 9 * * 1-5 »).');
    }
    schedule = { kind: 'cron', expr };
  }
  const body = { name, prompt, schedule };
  if (!isEdit) body.enabled = true;
  // champs avancés optionnels : vide → null (désassocie côté serveur)
  body.sessionId = byId('task-session').value.trim() || null;
  body.agent = byId('task-agent').value || null;
  body.profile = byId('task-profile').value || null;
  body.model = byId('task-model').value || null;
  body.approvalPolicy = byId('task-approval').value || null;
  // v8 §24 — livraison du résultat : { platform, roomId } si la case est cochée et les deux
  // champs remplis, sinon null (retire la livraison en édition)
  let deliver = null;
  if (byId('task-deliver-on').checked) {
    const platform = byId('task-deliver-platform').value;
    const roomId = byId('task-deliver-room').value.trim();
    if (roomId && !RE_TASK_DELIVER_ROOM.test(roomId)) {
      throw new Error('roomId invalide : 1..64 car. [A-Za-z0-9_.:-] attendus (chatId / channelId / wa_id).');
    }
    if (platform && roomId) deliver = { platform, roomId };
  }
  body.deliver = deliver;
  return body;
}

async function onTaskSubmit(ev) {
  ev.preventDefault();
  const id = byId('task-id').value;
  let body;
  try { body = collectTaskBody(Boolean(id)); } catch (e) { banner(e.message, true); return; }
  try {
    if (id) await api('/api/cron/' + encodeURIComponent(id), { method: 'PUT', body });
    else await api('/api/cron', { method: 'POST', body });
    closeTaskModal();
    banner(id ? 'Tâche « ' + body.name + ' » mise à jour.' : 'Tâche « ' + body.name + ' » créée.', false);
    await loadTasks();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- gestionnaire de skills (vue Agents, addendum v8) ----------
 * Contrat API : GET /api/skills → { skills:[{name,description,path,scope}] } ;
 * GET /api/skills/:name → { skill:{name,description,path,scope,writable,content,mtime} } ;
 * POST /api/skills {name,description?,content} → 201 (409 doublon, 400 name invalide) ;
 * PUT /api/skills/:name {description?,content?} (403 si !writable) ;
 * DELETE /api/skills/:name (403 si !writable). */
const RE_SKILL_NAME_CLIENT = /^[a-z0-9][a-z0-9-]{0,63}$/;

// writable connu via le détail (GET /api/skills/:name) ; sinon dérivé du scope
// (les deux bases du backend : ~/.vibe/skills inscriptible, ~/.agents/skills lecture seule)
function skillIsWritable(s) {
  if (!s) return false;
  if (s.writable !== undefined) return !!s.writable;
  return s.scope === '~/.vibe/skills';
}

// Parse light du SKILL.md (miroir de parseSkillMd côté serveur) : frontmatter + corps,
// pour pré-remplir la modale d'édition (le PUT renvoie le corps, le frontmatter est regénéré).
function parseSkillMdLight(raw) {
  const text = String(raw ?? '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { name: '', description: '', body: text };
  const fm = m[1];
  const grab = (key) => {
    const r = new RegExp('^' + key + ':\\s*(.*)$', 'm').exec(fm);
    return r ? r[1].trim() : '';
  };
  return { name: grab('name'), description: grab('description'), body: text.slice(m[0].length) };
}

function renderSkillList() {
  const box = byId('skill-list');
  if (!box) return;
  box.replaceChildren();
  const skills = [...(state.skills || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  if (!skills.length) {
    box.appendChild(el('p', 'empty', 'Aucune skill — créez-en une avec « + Nouvelle skill ».'));
    return;
  }
  for (const s of skills) {
    const card = el('div', 'card skill-card');
    card.dataset.name = s.name;
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, s.name));
    head.appendChild(el('span', 'badge', s.scope || ''));
    const writable = skillIsWritable(s);
    head.appendChild(el('span', 'badge ' + (writable ? 'ok' : 'off'), writable ? 'inscriptible' : 'lecture seule'));
    const btns = el('div', 'btn-row');
    const view = el('button', null, 'Voir');
    view.type = 'button';
    view.dataset.action = 'view';
    view.dataset.name = s.name;
    btns.appendChild(view);
    if (writable) {
      const edit = el('button', null, 'Modifier');
      edit.type = 'button';
      edit.dataset.action = 'edit';
      edit.dataset.name = s.name;
      const del = el('button', 'danger', 'Supprimer');
      del.type = 'button';
      del.dataset.action = 'delete';
      del.dataset.name = s.name;
      btns.appendChild(edit);
      btns.appendChild(del);
    }
    // v9 §48.4 — versions + rollback (GET /api/skills/:name/versions, POST …/rollback)
    const vers = el('button', null, 'Versions');
    vers.type = 'button';
    vers.dataset.action = 'versions';
    vers.dataset.name = s.name;
    vers.title = 'Versions enregistrées de cette skill (rollback possible)';
    btns.appendChild(vers);
    head.appendChild(btns);
    card.appendChild(head);
    if (s.description) card.appendChild(el('p', 'dim', truncate(s.description, 200)));
    const detail = el('div', 'skill-detail');
    detail.hidden = true;
    card.appendChild(detail);
    box.appendChild(card);
  }
}

async function refreshSkills() {
  try { await loadSkills(); } catch (e) { if (e.status === 401) throw e; }
  renderSkillList();
  renderAgentSkills(); // recoche aussi les cases « Skills » du formulaire d’agent
}

async function onSkillListClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  const name = b.dataset.name;
  const action = b.dataset.action;
  if (!name) return;
  if (action === 'versions') {
    // v9 §48.4 — déplie/replie la liste des versions de la skill dans la carte
    const card = b.closest('.skill-card');
    if (!card) return;
    let box = card.querySelector('.skill-versions');
    if (box && !box.hidden) { box.hidden = true; box.replaceChildren(); return; }
    if (!box) {
      box = el('div', 'skill-versions');
      box.hidden = true;
      card.appendChild(box);
    }
    box.replaceChildren();
    box.appendChild(el('p', 'dim small', 'chargement des versions…'));
    box.hidden = false;
    try {
      const data = await api('/api/skills/' + encodeURIComponent(name) + '/versions');
      renderSkillVersions(name, box, (data && data.versions) || []);
    } catch (e) {
      box.replaceChildren();
      if (e.status !== 401) box.appendChild(el('p', 'empty', 'Versions : ' + e.message));
    }
    return;
  }
  if (action === 'rollback') {
    // v9 §48.4 — POST /api/skills/:name/rollback { version } (l’état courant est versionné d’abord)
    const version = String(b.dataset.version || '');
    if (!confirm('Restaurer la skill « ' + name + ' » à la version ' + version + ' ? L’état courant est d’abord versionné.')) return;
    try {
      await api('/api/skills/' + encodeURIComponent(name) + '/rollback', { method: 'POST', body: { version } });
      banner('Skill « ' + name + ' » restaurée à la version ' + version + '.', false);
      await refreshSkills();
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
    return;
  }
  if (action === 'view') {
    const card = b.closest('.skill-card');
    const detail = card && card.querySelector('.skill-detail');
    if (!detail) return;
    if (!detail.hidden) { detail.hidden = true; detail.replaceChildren(); return; } // replier
    try {
      const data = await api('/api/skills/' + encodeURIComponent(name));
      const s = (data && data.skill) || {};
      detail.replaceChildren();
      detail.appendChild(el('p', 'dim small',
        (s.path || '') + (s.mtime ? ' · modifié ' + fmtRel(s.mtime) : '') +
        ' · ' + (skillIsWritable(s) ? 'inscriptible' : 'lecture seule')));
      detail.appendChild(el('pre', 'kv skill-content', s.content || ''));
      detail.hidden = false;
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
    return;
  }
  if (action === 'edit') {
    try {
      // détail d’abord : PUT interdit si !writable (403) → on bloque avant la modale
      const data = await api('/api/skills/' + encodeURIComponent(name));
      const s = (data && data.skill) || {};
      if (!skillIsWritable(s)) {
        banner('Skill « ' + name + ' » en lecture seule (scope ' + (s.scope || '?') + ') — modification interdite.', true);
        return;
      }
      openSkillModal(s);
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
    return;
  }
  if (action === 'delete') {
    if (!confirm('Supprimer la skill « ' + name + ' » (dossier entier « ' + name + '/ ») ?')) return;
    try {
      await api('/api/skills/' + encodeURIComponent(name), { method: 'DELETE' });
      banner('Skill « ' + name + ' » supprimée.', false);
      await refreshSkills();
    } catch (e) {
      if (e.status === 403) banner('Skill « ' + name + ' » en lecture seule : ' + e.message, true);
      else if (e.status !== 401) banner(e.message, true);
    }
  }
}

function openSkillModal(skill) {
  const modal = byId('skill-modal');
  if (!modal) return;
  const form = byId('skill-form');
  if (form) form.reset();
  byId('skill-id').value = skill ? skill.name : '';
  byId('skill-modal-title').textContent = skill ? 'Modifier « ' + skill.name + ' »' : 'Nouvelle skill';
  byId('skill-submit').textContent = skill ? 'Enregistrer' : 'Créer la skill';
  const nameInput = byId('skill-name');
  nameInput.disabled = Boolean(skill); // le nom est la clé : non modifiable en édition
  nameInput.value = skill ? skill.name : '';
  // GET renvoie le SKILL.md brut (frontmatter inclus) ; le PUT attend le corps seul
  const parsed = skill ? parseSkillMdLight(skill.content) : { description: '', body: '' };
  byId('skill-description').value = (skill && skill.description) || parsed.description || '';
  byId('skill-content').value = skill ? parsed.body : '';
  modal.hidden = false;
  nameInput.focus();
}

function closeSkillModal() {
  const m = byId('skill-modal');
  if (m) m.hidden = true;
}

async function onSkillSubmit(ev) {
  ev.preventDefault();
  const editing = byId('skill-id').value;
  const name = byId('skill-name').value.trim();
  if (!RE_SKILL_NAME_CLIENT.test(name)) {
    banner('Nom invalide : ^[a-z0-9][a-z0-9-]{0,63}$ requis (ex. ma-skill).', true);
    return;
  }
  const description = byId('skill-description').value.trim();
  const content = byId('skill-content').value;
  if (!content.trim()) { banner('Le contenu (corps markdown) est requis.', true); return; }
  try {
    if (editing) {
      await api('/api/skills/' + encodeURIComponent(editing), { method: 'PUT', body: { description, content } });
      banner('Skill « ' + editing + ' » mise à jour.', false);
    } else {
      await api('/api/skills', { method: 'POST', body: { name, description, content } });
      banner('Skill « ' + name + ' » créée.', false);
    }
    closeSkillModal();
    await refreshSkills();
  } catch (e) {
    if (e.status === 409) banner('Une skill « ' + name + ' » existe déjà.', true);
    else if (e.status === 403) banner('Skill en lecture seule : ' + e.message, true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- sync d'un dépôt de skills (POST /api/skills/sync, addendum v8 §18) ----------
 * Contrat : POST /api/skills/sync { url } → 201 { synced, skipped, names } ;
 * 400 url invalide (https: ou file:, sans credentials), 502 si git clone échoue. */
function openSkillSyncModal() {
  const modal = byId('skill-sync-modal');
  if (!modal) return;
  byId('skill-sync-form').reset();
  modal.hidden = false;
  byId('skill-sync-url').focus();
}

function closeSkillSyncModal() {
  const m = byId('skill-sync-modal');
  if (m) m.hidden = true;
}

async function onSkillSyncSubmit(ev) {
  ev.preventDefault();
  const url = byId('skill-sync-url').value.trim();
  if (!url) { banner('URL du dépôt requise.', true); return; }
  const btn = byId('skill-sync-submit');
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/skills/sync', { method: 'POST', body: { url } });
    const synced = (data && data.synced) || 0;
    const skipped = (data && data.skipped) || 0;
    const names = (data && Array.isArray(data.names)) ? data.names : [];
    closeSkillSyncModal();
    banner(synced + ' skill(s) synchronisée(s)' +
      (names.length ? ' : ' + names.join(', ') : '') +
      (skipped ? ' — ' + skipped + ' ignorée(s) (nom déjà existant)' : '') + '.', false);
    await refreshSkills();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true); // 400 / 502 : message de l'API
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------- export de la session courante (JSON / MD, addendum v8) ----------
 * GET /api/sessions/:id/export?format=json|md → pièce jointe (Content-Disposition).
 * GET : pas de header X-Requested-With requis ; fetch en connect-src 'self', téléchargement
 * via blob + <a download> (même pattern que onToolExport). */
async function onSessionExport(format) {
  const id = state.currentSessionId;
  if (!id) { banner('Sélectionnez d’abord une conversation à exporter.', true); return; }
  const fmt = format === 'md' ? 'md' : 'json';
  try {
    const res = await fetch('/api/sessions/' + encodeURIComponent(id) + '/export?format=' + fmt,
      { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const d = await res.json(); msg = d.message || d.error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = m ? m[1] : ('session-' + id + '.' + fmt);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    banner('Export ' + (fmt === 'md' ? 'Markdown' : 'JSON') + ' téléchargé (' + blob.size + ' octets).', false);
  } catch (e) {
    if (e.status !== 401) banner('Export : ' + e.message, true);
  }
}

/* ---------- fork de la session courante (v8 §31, façon Hermes) ----------
 * POST /api/sessions/:id/fork → 201 {session} (transcript copié, vibeSessionId remis à zéro),
 * puis on recharge la liste et on ouvre le fork. */
async function onSessionFork() {
  const id = state.currentSessionId;
  if (!id) { banner('Sélectionnez d’abord une conversation à forker.', true); return; }
  try {
    const data = await api('/api/sessions/' + encodeURIComponent(id) + '/fork', { method: 'POST', body: {} });
    await loadSessions(data.session.id);
    if (state.currentSessionId !== data.session.id) await selectSession(data.session.id);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    banner('Conversation forké : « ' + (data.session.title || 'sans titre') + ' » (' + (data.session.entries || []).length + ' entrée(s) copiée(s)).', false);
  } catch (e) {
    if (e.status !== 401) banner('Fork : ' + e.message, true);
  }
}

/* ---------- panneau « Sauvegarde » (vue Réglages, backend v8 §23 src/features/backup.js) ----------
 * GET  /api/backup/export  → pièce jointe JSON (Content-Disposition attachment
 *     filename="vibecodeweb-backup-….json") : fetch credentials same-origin → blob → <a download>
 *     (même pattern que onSessionExport / onToolExport).
 * POST /api/backup/restore  body = bundle JSON (≤ 64 MiB) → 200 { ok, restored:{ dataFiles, sessions,
 *     teams, projects, profiles, skills, vibeAgents }, restartRequired:true } ; 400 → message de l'API
 *     en bannière. Toute mutation passe par api() (header X-Requested-With). */
// Plafond du bundle côté serveur : maxBody de la route (src/features/backup.js) — ne PAS remettre 1 MiB ici.
const MAX_BACKUP_BUNDLE_BYTES = 64 * 1024 * 1024; // 64 MiB
async function onBackupExport() {
  try {
    const res = await fetch('/api/backup/export', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const d = await res.json(); msg = d.message || d.error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = m ? m[1] : 'vibecodeweb-backup.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    banner('Sauvegarde exportée (' + blob.size + ' octets).', false);
  } catch (e) {
    if (e.status !== 401) banner('Export de sauvegarde : ' + e.message, true);
  }
}

function onBackupRestoreClick() {
  byId('backup-restore-file').click();
}

async function onBackupRestoreFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  if (file.size > MAX_BACKUP_BUNDLE_BYTES) { banner('Bundle trop volumineux : 64 MiB maximum.', true); return; }
  if (!confirm('Restaurer « ' + file.name + ' » ? L’état du serveur (sessions, équipes, projets, réglages, profils, skills, agents vibe…) sera écrasé par le contenu du bundle.')) return;
  let parsed;
  try { parsed = JSON.parse(await file.text()); }
  catch { banner('Fichier JSON invalide.', true); return; }
  try {
    const data = await api('/api/backup/restore', { method: 'POST', body: parsed });
    const r = (data && data.restored) || {};
    const labels = [
      ['sessions', 'session(s)'], ['teams', 'équipe(s)'], ['projects', 'projet(s)'],
      ['profiles', 'profil(s)'], ['skills', 'skill(s)'], ['vibeAgents', 'agent(s) vibe'],
      ['dataFiles', 'fichier(s) de données'],
    ];
    const parts = [];
    for (const [key, label] of labels) if (r[key]) parts.push(r[key] + ' ' + label);
    banner('Sauvegarde restaurée' + (parts.length ? ' : ' + parts.join(', ') : '') +
      '. ⚠ Redémarrage du serveur conseillé pour appliquer l’intégralité du bundle.', false);
  } catch (e) {
    if (e.status !== 401) banner('Restauration : ' + e.message, true); // 400 : message de l'API
  }
}

/* ---------- vue Kanban (façon Hermes, addendum v8 §19) ----------
 * Contrat API (src/features/kanban.js) :
 *   GET    /api/kanban                        → { boards:[{ id, name, projectId, createdAt, updatedAt, taskCounts:{todo,in_progress,blocked,done} }] }
 *   POST   /api/kanban/boards                 → 201 { board }   body { name, projectId? }
 *   GET    /api/kanban/boards/:id             → { board, tasks:[…] }
 *   PUT    /api/kanban/boards/:id             → { board }       body { name?, projectId? }
 *   DELETE /api/kanban/boards/:id             → { ok:true }     (400 « dernier board » si unique)
 *   GET    /api/kanban/tasks?boardId=&status=&assignee= → { tasks:[{ id, boardId, title, description, status, assignee, createdAt, updatedAt, history:[{ts,field,from,to,by}] }] }
 *   POST   /api/kanban/tasks                  → 201 { task }    body { boardId?, title, description?, assignee? }
 *   GET    /api/kanban/tasks/:id              → { task }
 *   PUT    /api/kanban/tasks/:id              → { task }        body { title?, description?, assignee? }
 *   POST   /api/kanban/tasks/:id/move         → { task }        body { status, note?, by? } (status ∈ todo|in_progress|blocked|done)
 *   DELETE /api/kanban/tasks/:id              → { ok:true }
 * Toutes les mutations passent par api() (header X-Requested-With). */
const KANBAN_STATUSES = [
  { key: 'todo', label: 'À faire' },
  { key: 'in_progress', label: 'En cours' },
  { key: 'blocked', label: 'Bloquée' },
  { key: 'done', label: 'Terminée' },
];
const KANBAN_STATUS_LABEL = Object.fromEntries(KANBAN_STATUSES.map((s) => [s.key, s.label]));
// boutons de déplacement proposés sur chaque carte : [data-action, libellé, statut cible]
const KANBAN_MOVES = [
  ['start', '▶ Commencer', 'in_progress'],
  ['done', '✓ Terminer', 'done'],
  ['block', '⚠ Bloquer', 'blocked'],
  ['todo', '↩ À faire', 'todo'],
];

// « by » des moves : profil par défaut si connu dans state, sinon agent effectif, sinon 'ui'
function kanbanBy() {
  const re = /^[A-Za-z0-9_-]{1,64}$/; // même forme que RE_ID (attendu par le backend)
  const p = (state.settings && state.settings.defaultProfile) || '';
  if (re.test(p)) return p;
  const a = effSettings().agent || '';
  if (re.test(a)) return a;
  return 'ui';
}

async function loadKanbanView() {
  try { await loadProjects(); } catch (e) { if (e.status !== 401) banner(e.message, true); } // sélecteur « projet » de la modale board
  try { await loadKanbanBoards(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
}

// GET /api/kanban → boards + taskCounts ; sélectionne le board courant (ou le 1er) puis charge ses tâches.
async function loadKanbanBoards() {
  const data = await api('/api/kanban');
  state.kanbanBoards = (data && data.boards) || [];
  if (!state.kanbanBoardId || !state.kanbanBoards.some((b) => b.id === state.kanbanBoardId)) {
    state.kanbanBoardId = state.kanbanBoards.length ? state.kanbanBoards[0].id : null;
  }
  renderKanbanBoardSelect();
  await loadKanbanBoard();
}

// GET /api/kanban/boards/:id → { board, tasks } du board courant.
async function loadKanbanBoard() {
  const id = state.kanbanBoardId;
  if (!id) {
    state.kanbanBoard = null;
    state.kanbanTasks = [];
    renderKanbanBoard();
    return;
  }
  const data = await api('/api/kanban/boards/' + encodeURIComponent(id));
  state.kanbanBoard = (data && data.board) || null;
  state.kanbanTasks = (data && data.tasks) || [];
  renderKanbanBoard();
}

function renderKanbanBoardSelect() {
  const sel = byId('kanban-board-select');
  const opts = state.kanbanBoards.map((b) => {
    const c = b.taskCounts || {};
    const counts = (c.todo || 0) + '/' + (c.in_progress || 0) + '/' + (c.blocked || 0) + '/' + (c.done || 0);
    const proj = b.projectId ? ' · ▪ ' + projectNameOf(b.projectId) : '';
    return { value: b.id, label: (b.name || b.id) + '  (' + counts + ')' + proj };
  });
  fillSelect(sel, opts, state.kanbanBoardId || '');
  const has = Boolean(state.kanbanBoardId);
  byId('kanban-board-edit').disabled = !has;
  byId('kanban-board-delete').disabled = !has;
  byId('kanban-task-add').disabled = !has;
}

function renderKanbanBoard() {
  const wrap = byId('kanban-board');
  const empty = byId('kanban-empty');
  const board = state.kanbanBoard;
  if (!board) {
    wrap.hidden = true;
    empty.hidden = false;
    byId('kanban-board-title').textContent = '';
    return;
  }
  empty.hidden = true;
  wrap.hidden = false;
  byId('kanban-board-title').textContent =
    board.name + (board.projectId ? ' — projet : ' + projectNameOf(board.projectId) : '');
  for (const st of KANBAN_STATUSES) {
    const col = byId('kanban-col-' + st.key);
    if (!col) continue;
    col.replaceChildren();
    const tasks = state.kanbanTasks
      .filter((t) => t.status === st.key)
      .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
    byId('kanban-count-' + st.key).textContent = String(tasks.length);
    if (!tasks.length) {
      col.appendChild(el('p', 'empty', '—'));
      continue;
    }
    for (const t of tasks) col.appendChild(renderKanbanCard(t));
  }
}

// Une ligne d'historique {ts, field, from, to, by} — partagée carte <details> + modale « Voir ».
function kanbanHistoryLine(h) {
  const li = el('li');
  let label;
  if (h.field === 'status') label = (h.from || '—') + ' → ' + (h.to || '—');
  else if (h.field === 'note') label = 'note : ' + truncate(String(h.to || ''), 160);
  else label = h.field + ((h.from != null || h.to != null) ? ' : ' + (h.from == null ? '—' : h.from) + ' → ' + (h.to == null ? '—' : h.to) : '');
  li.textContent = fmtTs(h.ts) + ' · ' + label + (h.by ? ' · par ' + h.by : '');
  return li;
}

function renderKanbanCard(task) {
  const card = el('div', 'kanban-card');
  card.dataset.id = task.id;
  const head = el('div', 'kanban-card-head');
  head.appendChild(el('strong', null, task.title || '(sans titre)'));
  if (task.assignee) head.appendChild(el('span', 'badge vibe', '@' + task.assignee));
  card.appendChild(head);
  card.appendChild(el('div', 'kanban-card-meta dim small',
    'maj ' + fmtRel(task.updatedAt || task.createdAt) + ' · créée ' + fmtRel(task.createdAt)));
  if (task.description) {
    const det = el('details', 'kanban-card-desc');
    det.appendChild(el('summary', null, 'Description'));
    det.appendChild(el('p', 'kanban-desc-text', task.description));
    card.appendChild(det);
  }
  if (Array.isArray(task.history) && task.history.length) {
    const det = el('details', 'kanban-card-history');
    det.appendChild(el('summary', null, 'Historique (' + task.history.length + ')'));
    const ul = el('ul', 'kanban-history');
    for (const h of [...task.history].reverse()) ul.appendChild(kanbanHistoryLine(h));
    det.appendChild(ul);
    card.appendChild(det);
  }
  const btns = el('div', 'btn-row kanban-card-actions');
  for (const [action, label, status] of KANBAN_MOVES) {
    const b = el('button', 'btn-mini', label);
    b.type = 'button';
    b.dataset.action = action;
    b.dataset.id = task.id;
    b.dataset.status = status;
    b.title = 'Déplacer vers « ' + (KANBAN_STATUS_LABEL[status] || status) + ' » (note facultative)';
    btns.appendChild(b);
  }
  const view = el('button', 'btn-mini', 'Voir');
  view.type = 'button';
  view.dataset.action = 'view';
  view.dataset.id = task.id;
  view.title = 'Détail complet (GET /api/kanban/tasks/:id)';
  const edit = el('button', 'btn-mini', 'Modifier');
  edit.type = 'button';
  edit.dataset.action = 'edit';
  edit.dataset.id = task.id;
  const del = el('button', 'btn-mini danger', 'Supprimer');
  del.type = 'button';
  del.dataset.action = 'delete';
  del.dataset.id = task.id;
  btns.appendChild(view);
  btns.appendChild(edit);
  btns.appendChild(del);
  card.appendChild(btns);
  return card;
}

/* ----- barre de sélection du board ----- */

async function onKanbanBoardSelect() {
  state.kanbanBoardId = byId('kanban-board-select').value || null;
  try { await loadKanbanBoard(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
}

/* ----- modale board (création / modification) ----- */

function openKanbanBoardModal(board) {
  const modal = byId('kanban-board-modal');
  if (!modal) return;
  const form = byId('kanban-board-form');
  if (form) form.reset();
  byId('kanban-board-id').value = board ? board.id : '';
  byId('kanban-board-modal-title').textContent = board ? 'Modifier « ' + (board.name || board.id) + ' »' : 'Nouveau board';
  byId('kanban-board-submit').textContent = board ? 'Enregistrer' : 'Créer le board';
  byId('kanban-board-name').value = board ? (board.name || '') : '';
  // projets existants (state.projects, comme la modale salle/projet) — « Aucun » = hors projet
  const popts = [{ value: '', label: 'Aucun — hors projet' }];
  for (const p of (state.projects || [])) popts.push({ value: p.id, label: p.name || p.id });
  fillSelect(byId('kanban-board-project'), popts, (board && board.projectId) || '');
  modal.hidden = false;
  byId('kanban-board-name').focus();
}

function closeKanbanBoardModal() {
  const m = byId('kanban-board-modal');
  if (m) m.hidden = true;
}

async function onKanbanBoardSubmit(ev) {
  ev.preventDefault();
  const id = byId('kanban-board-id').value;
  const name = byId('kanban-board-name').value.trim();
  if (!name) { banner('Le nom du board est requis.', true); return; }
  const projectId = byId('kanban-board-project').value || '';
  const body = { name };
  if (projectId) body.projectId = projectId;
  else if (id) body.projectId = null; // PUT : null désassocie le projet (accepté par le backend)
  try {
    let data;
    if (id) {
      data = await api('/api/kanban/boards/' + encodeURIComponent(id), { method: 'PUT', body });
      banner('Board « ' + name + ' » mis à jour.', false);
    } else {
      data = await api('/api/kanban/boards', { method: 'POST', body });
      if (data && data.board && data.board.id) state.kanbanBoardId = data.board.id; // sélectionne le nouveau
      banner('Board « ' + name + ' » créé.', false);
    }
    closeKanbanBoardModal();
    await loadKanbanBoards(); // rafraîchit le sélecteur + le tableau
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onKanbanBoardDelete() {
  const id = state.kanbanBoardId;
  if (!id) return;
  const board = state.kanbanBoard || state.kanbanBoards.find((b) => b.id === id) || {};
  if (!confirm('Supprimer le board « ' + (board.name || id) + ' » et toutes ses tâches ?')) return;
  try {
    await api('/api/kanban/boards/' + encodeURIComponent(id), { method: 'DELETE' });
    banner('Board « ' + (board.name || id) + ' » supprimé.', false);
    state.kanbanBoardId = null; // loadKanbanBoards retombe sur le premier board restant
    await loadKanbanBoards();
  } catch (e) {
    if (e.status === 400 && /dernier board/i.test(e.message)) banner('Impossible de supprimer le dernier board.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

/* ----- modale tâche (création / modification) ----- */

function openKanbanTaskModal(task) {
  const modal = byId('kanban-task-modal');
  if (!modal) return;
  const form = byId('kanban-task-form');
  if (form) form.reset();
  byId('kanban-task-id').value = task ? task.id : '';
  byId('kanban-task-modal-title').textContent = task ? 'Modifier la tâche' : 'Nouvelle tâche';
  byId('kanban-task-submit').textContent = task ? 'Enregistrer' : 'Créer la tâche';
  byId('kanban-task-title').value = task ? (task.title || '') : '';
  byId('kanban-task-description').value = task ? (task.description || '') : '';
  fillProfileSelects(['kanban-task-assignee'], (task && task.assignee) || ''); // '' = « Aucun »
  modal.hidden = false;
  byId('kanban-task-title').focus();
}

function closeKanbanTaskModal() {
  const m = byId('kanban-task-modal');
  if (m) m.hidden = true;
}

async function onKanbanTaskSubmit(ev) {
  ev.preventDefault();
  const id = byId('kanban-task-id').value;
  const title = byId('kanban-task-title').value.trim();
  if (!title) { banner('Le titre est requis.', true); return; }
  const description = byId('kanban-task-description').value;
  const assignee = byId('kanban-task-assignee').value || null;
  try {
    if (id) {
      await api('/api/kanban/tasks/' + encodeURIComponent(id), {
        method: 'PUT',
        body: { title, description, assignee }, // assignee null = désassigner (accepté par le backend)
      });
      banner('Tâche « ' + title + ' » mise à jour.', false);
    } else {
      const body = { title, description };
      if (state.kanbanBoardId) body.boardId = state.kanbanBoardId; // board courant (omission = board par défaut)
      if (assignee) body.assignee = assignee;
      await api('/api/kanban/tasks', { method: 'POST', body });
      banner('Tâche « ' + title + ' » créée.', false);
    }
    closeKanbanTaskModal();
    await loadKanbanBoards(); // compteurs + colonnes rafraîchis
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ----- modale détail « Voir » (GET /api/kanban/tasks/:id) ----- */

async function openKanbanTaskView(id) {
  const modal = byId('kanban-view-modal');
  if (!modal) return;
  modal.hidden = false;
  renderKanbanTaskView(null); // « chargement… »
  try {
    const data = await api('/api/kanban/tasks/' + encodeURIComponent(id));
    renderKanbanTaskView((data && data.task) || null);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function closeKanbanTaskView() {
  const m = byId('kanban-view-modal');
  if (m) m.hidden = true;
}

function renderKanbanTaskView(task) {
  byId('kanban-view-title').textContent = task ? (task.title || 'Tâche') : 'Chargement…';
  const meta = byId('kanban-view-meta');
  meta.replaceChildren();
  const desc = byId('kanban-view-desc');
  const hist = byId('kanban-view-history');
  hist.replaceChildren();
  if (!task) { desc.textContent = ''; return; }
  meta.appendChild(el('span', 'badge kb-' + task.status, KANBAN_STATUS_LABEL[task.status] || task.status));
  if (task.assignee) meta.appendChild(el('span', 'badge vibe', '@' + task.assignee));
  const board = state.kanbanBoards.find((b) => b.id === task.boardId);
  meta.appendChild(el('span', 'badge dir', 'board : ' + ((board && board.name) || task.boardId || '—')));
  meta.appendChild(el('span', 'dim small', 'créée ' + fmtTs(task.createdAt) + ' · maj ' + fmtTs(task.updatedAt)));
  desc.textContent = task.description || 'Aucune description.';
  if (Array.isArray(task.history) && task.history.length) {
    const ul = el('ul', 'kanban-history');
    for (const h of [...task.history].reverse()) ul.appendChild(kanbanHistoryLine(h));
    hist.appendChild(ul);
  } else {
    hist.appendChild(el('p', 'empty', 'Aucun historique.'));
  }
}

/* ----- actions des cartes (délégation sur #kanban-board, data-action) ----- */

async function kanbanMoveTask(id, status) {
  const note = prompt('Note facultative pour ce déplacement (vide = aucune note) :');
  if (note === null) return; // prompt annulé : aucun move
  const body = { status, by: kanbanBy() };
  if (note.trim()) body.note = note.trim().slice(0, 2000);
  try {
    await api('/api/kanban/tasks/' + encodeURIComponent(id) + '/move', { method: 'POST', body });
    banner('Tâche déplacée vers « ' + (KANBAN_STATUS_LABEL[status] || status) + ' ».', false);
    await loadKanbanBoards(); // rafraîchit compteurs + colonnes après la mutation
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onKanbanBoardClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  const id = b.dataset.id;
  const action = b.dataset.action;
  if (!id || !action) return;
  if (KANBAN_MOVES.some((m) => m[0] === action)) {
    await kanbanMoveTask(id, b.dataset.status);
    return;
  }
  if (action === 'view') { await openKanbanTaskView(id); return; }
  if (action === 'edit') {
    const task = state.kanbanTasks.find((t) => t.id === id);
    if (task) openKanbanTaskModal(task);
    return;
  }
  if (action === 'delete') {
    const task = state.kanbanTasks.find((t) => t.id === id);
    if (!confirm('Supprimer la tâche « ' + ((task && task.title) || id) + ' » ?')) return;
    try {
      await api('/api/kanban/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
      banner('Tâche supprimée.', false);
      await loadKanbanBoards();
    } catch (e) {
      if (e.status !== 401) banner(e.message, true);
    }
  }
}

/* ---------- v9 §48.7 — vue Appairage (pairing gateway, backend §48.2) ----------
 * Contrat API (src/features/gateway.js) :
 *   GET    /api/pairing → { config:{allowAllUsers,pairingRequired,dmOnly},
 *                           pending:[{id,platform,chatId,label,userId,firstSeenAt,code}],
 *                           approved:[{platform,chatId,label,approvedAt,by}] }
 *   PATCH  /api/pairing/config {allowAllUsers?,pairingRequired?,dmOnly?} → {config}
 *   POST   /api/pairing/approve {platform,chatId} → {approved} (+ message de bienvenue au chat)
 *   POST   /api/pairing/reject  {platform,chatId} → {ok:true}
 *   DELETE /api/pairing/approved/:platform/:chatId → {ok:true}
 * Le code du pending est affiché ici (UI admin) ; il n’est jamais journalisé côté serveur. */
async function loadPairing() {
  const data = await api('/api/pairing');
  state.pairing = data || null;
  renderPairing();
}

function loadPairingView() {
  loadPairing().catch((e) => { if (e.status !== 401) banner(e.message, true); });
}

const PAIR_CFG_KEYS = {
  'pair-cfg-allow-all': 'allowAllUsers',
  'pair-cfg-pairing-required': 'pairingRequired',
  'pair-cfg-dm-only': 'dmOnly',
};

function renderPairing() {
  const p = state.pairing || {};
  const cfg = p.config || {};
  for (const [id, key] of Object.entries(PAIR_CFG_KEYS)) {
    const cb = byId(id);
    if (cb) cb.checked = Boolean(cfg[key]);
  }
  const pending = Array.isArray(p.pending) ? p.pending : [];
  const approved = Array.isArray(p.approved) ? p.approved : [];
  byId('pair-pending-count').textContent = String(pending.length);
  byId('pair-approved-count').textContent = String(approved.length);
  byId('pair-status').textContent = 'à jour ' + fmtTime(Date.now());
  renderPairingPending(pending);
  renderPairingApproved(approved);
}

function renderPairingPending(pending) {
  const box = byId('pair-pending-list');
  box.replaceChildren();
  if (!pending.length) {
    box.appendChild(el('p', 'empty', 'Aucune demande en attente.'));
    return;
  }
  for (const d of pending) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, String(d.label || d.chatId || d.id || '?')));
    head.appendChild(el('span', 'badge', String(d.platform || '')));
    head.appendChild(el('span', 'badge dir', String(d.chatId || '')));
    head.appendChild(el('span', 'badge pair-code', 'code ' + String(d.code || '')));
    const btns = el('div', 'btn-row');
    const ok = el('button', 'primary', 'Approuver');
    ok.type = 'button';
    ok.dataset.action = 'approve';
    ok.dataset.platform = String(d.platform || '');
    ok.dataset.chatid = String(d.chatId || '');
    const ko = el('button', 'danger', 'Refuser');
    ko.type = 'button';
    ko.dataset.action = 'reject';
    ko.dataset.platform = String(d.platform || '');
    ko.dataset.chatid = String(d.chatId || '');
    btns.appendChild(ok);
    btns.appendChild(ko);
    head.appendChild(btns);
    card.appendChild(head);
    const meta = [];
    if (d.userId) meta.push('user ' + String(d.userId));
    if (d.firstSeenAt) meta.push('vu le ' + fmtTs(d.firstSeenAt));
    card.appendChild(el('p', 'dim small', meta.join(' · ') || '—'));
    box.appendChild(card);
  }
}

function renderPairingApproved(approved) {
  const box = byId('pair-approved-list');
  box.replaceChildren();
  if (!approved.length) {
    box.appendChild(el('p', 'empty', 'Aucun chat approuvé.'));
    return;
  }
  for (const a of approved) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, String(a.label || a.chatId || '?')));
    head.appendChild(el('span', 'badge ok', String(a.platform || '')));
    head.appendChild(el('span', 'badge dir', String(a.chatId || '')));
    const btns = el('div', 'btn-row');
    const rev = el('button', 'danger', 'Révoquer');
    rev.type = 'button';
    rev.dataset.action = 'revoke';
    rev.dataset.platform = String(a.platform || '');
    rev.dataset.chatid = String(a.chatId || '');
    btns.appendChild(rev);
    head.appendChild(btns);
    card.appendChild(head);
    const meta = [];
    if (a.approvedAt) meta.push('approuvé le ' + fmtTs(a.approvedAt));
    if (a.by) meta.push('par ' + String(a.by));
    card.appendChild(el('p', 'dim small', meta.join(' · ') || '—'));
    box.appendChild(card);
  }
}

async function onPairingClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  const action = b.dataset.action;
  if (action !== 'approve' && action !== 'reject' && action !== 'revoke') return;
  const platform = String(b.dataset.platform || '');
  const chatId = String(b.dataset.chatid || '');
  if (!platform || !chatId) return;
  try {
    if (action === 'approve') {
      await api('/api/pairing/approve', { method: 'POST', body: { platform, chatId } });
      banner('Chat ' + platform + ' : ' + chatId + ' approuvé (message de bienvenue envoyé).', false);
    } else if (action === 'reject') {
      await api('/api/pairing/reject', { method: 'POST', body: { platform, chatId } });
      banner('Demande ' + platform + ' : ' + chatId + ' refusée.', false);
    } else if (action === 'revoke') {
      if (!confirm('Révoquer l’approbation de ' + platform + ' : ' + chatId + ' ?')) return;
      await api('/api/pairing/approved/' + encodeURIComponent(platform) + '/' + encodeURIComponent(chatId), { method: 'DELETE' });
      banner('Approbation de ' + platform + ' : ' + chatId + ' révoquée.', false);
    }
    await loadPairing();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onPairingConfigChange(ev) {
  const t = ev.target;
  if (!t || !t.id || !PAIR_CFG_KEYS[t.id]) return;
  const key = PAIR_CFG_KEYS[t.id];
  try {
    const data = await api('/api/pairing/config', { method: 'PATCH', body: { [key]: t.checked } });
    if (state.pairing) state.pairing.config = (data && data.config) || state.pairing.config;
    byId('pair-status').textContent = 'enregistré ' + fmtTime(Date.now());
    banner('Configuration pairing enregistrée (' + key + ' = ' + t.checked + ').', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    renderPairing(); // restaure l’état connu du serveur
  }
}

/* ---------- v9 §48.7 — vue Mémoire (MEMORY/USER/SOUL + curator, backend §48.1) ----------
 * Contrat API (src/features/memory.js) :
 *   GET  /api/profiles → { profiles:[{name, displayName?, …}] }
 *   GET  /api/profiles/:name/memory        → { memory, user, soul }
 *   GET  /api/profiles/:name/memory/:kind  → { kind, content } (kind ∈ memory|user|soul)
 *   PUT  /api/profiles/:name/memory/:kind    body {content} → { kind, bytes }
 *   POST /api/profiles/:name/memory/curate   → 202 { sessionId, runId } (session « Curator <name> ») */
const MEM_KINDS = ['memory', 'user', 'soul'];

async function loadMemoryView() {
  try { await loadProfiles(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  fillMemProfileSelect();
  if (!state.memProfile && state.profiles.length) state.memProfile = state.profiles[0].name;
  if (state.memProfile) byId('mem-profile').value = state.memProfile;
  try { await loadMemDocs(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
}

function fillMemProfileSelect() {
  const opts = (state.profiles || []).map((p) => ({
    value: p.name,
    label: p.displayName ? p.displayName + ' (' + p.name + ')' : p.name,
  }));
  fillSelect(byId('mem-profile'), opts, state.memProfile || (opts[0] && opts[0].value) || '');
}

async function loadMemDocs() {
  const name = state.memProfile;
  byId('mem-status').textContent = '';
  if (!name) {
    state.memDocs = null;
    byId('mem-content').value = '';
    return;
  }
  const data = await api('/api/profiles/' + encodeURIComponent(name) + '/memory');
  state.memDocs = data || null;
  renderMemTabs();
  byId('mem-content').value = String((state.memDocs && state.memDocs[state.memKind]) || '');
  byId('mem-status').textContent = 'profil « ' + name + ' » — à jour ' + fmtTime(Date.now());
}

function renderMemTabs() {
  for (const b of $$('#mem-tabs button[data-kind]')) {
    const on = b.dataset.kind === state.memKind;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
}

function onMemProfileChange() {
  state.memProfile = byId('mem-profile').value;
  loadMemDocs().catch((e) => { if (e.status !== 401) banner(e.message, true); });
}

function onMemTabClick(ev) {
  const b = ev.target.closest('#mem-tabs button[data-kind]');
  if (!b) return;
  state.memKind = b.dataset.kind;
  renderMemTabs();
  byId('mem-content').value = String((state.memDocs && state.memDocs[state.memKind]) || '');
}

async function onMemSave() {
  const name = state.memProfile;
  if (!name) { banner('Sélectionnez d’abord un profil.', true); return; }
  const content = byId('mem-content').value;
  try {
    const data = await api('/api/profiles/' + encodeURIComponent(name) + '/memory/' + state.memKind, {
      method: 'PUT',
      body: { content },
    });
    if (state.memDocs) state.memDocs[state.memKind] = content;
    byId('mem-status').textContent = 'enregistré (' + ((data && data.bytes) || 0) + ' octets) ' + fmtTime(Date.now());
    banner('Document « ' + state.memKind + ' » du profil « ' + name + ' » enregistré.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onMemCurator() {
  const name = state.memProfile;
  if (!name) { banner('Sélectionnez d’abord un profil.', true); return; }
  const st = byId('mem-curator-status');
  st.textContent = 'lancement du curator…';
  try {
    const data = await api('/api/profiles/' + encodeURIComponent(name) + '/memory/curate', { method: 'POST', body: {} });
    const sid = data && data.sessionId;
    st.textContent = 'session ' + String(sid || '') +
      (data && data.runId ? ' · run ' + String(data.runId).slice(0, 8) + '…' : '');
    banner('Curator lancé pour « ' + name + ' » — ouverture de la session de curation.', false);
    if (sid) {
      await loadSessions(sid);
      if (location.hash !== '#/chat') location.hash = '#/chat';
      else route();
    }
  } catch (e) {
    st.textContent = '';
    if (e.status === 409) banner('Un run est déjà actif sur la session de curation.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- v9 §48.7 — vue Analytics (summary + logs, backend §48.6) ----------
 * Contrat API (src/features/analytics.js) :
 *   GET /api/analytics/summary?days=7 → { days:[{date,sessions,runs,tokens:{input,output,cacheRead,cacheWrite,reasoning}}], totals:{days,sessions,runs,tokens} }
 *   GET /api/logs?file=audit.log&limit=20 → { entries:[{ts,ip,action,target,status}] } (whitelist audit.log) */
async function loadAnalyticsView() {
  try { await loadAnalytics(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
}

async function loadAnalytics() {
  const days = Number(byId('ana-days').value) || 7;
  const data = await api('/api/analytics/summary?days=' + days);
  state.analytics = data || null;
  renderAnalytics();
  // U3 — dashboard usage (routes U2, table usage_runs) sur la même fenêtre : 3 ventilations
  // chargées en parallèle ; erreur isolée (le summary ci-dessus reste affiché).
  loadUsageDashboard(days).catch((e) => { if (e.status !== 401) banner('Usage : ' + e.message, true); });
  try {
    const logs = await api('/api/logs?file=audit.log&limit=20');
    renderAudit((logs && logs.entries) || [], 'ana-logs');
  } catch (e) {
    if (e.status !== 401) banner('Logs : ' + e.message, true);
  }
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1000000) return (v / 1000000).toFixed(2) + ' M';
  if (v >= 1000) return (v / 1000).toFixed(1) + ' k';
  return String(v);
}

const TOKEN_BUCKETS_UI = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];

function renderAnalytics() {
  const a = state.analytics || {};
  const totals = a.totals || {};
  const tk = totals.tokens || {};
  const totalTok = TOKEN_BUCKETS_UI.reduce((s, k) => s + (Number(tk[k]) || 0), 0);
  const box = byId('ana-totals');
  box.replaceChildren();
  const stats = [
    ['Jours', String(totals.days != null ? totals.days : (Array.isArray(a.days) ? a.days.length : 0))],
    ['Sessions', String(totals.sessions || 0)],
    ['Runs', String(totals.runs || 0)],
    ['Tokens total', fmtTokens(totalTok)],
    ['Entrée', fmtTokens(tk.input)],
    ['Sortie', fmtTokens(tk.output)],
    ['Cache read', fmtTokens(tk.cacheRead)],
    ['Cache write', fmtTokens(tk.cacheWrite)],
    ['Raisonnement', fmtTokens(tk.reasoning)],
  ];
  for (const pair of stats) {
    const c = el('div', 'stat');
    c.appendChild(el('div', 'stat-k', pair[0]));
    c.appendChild(el('div', 'stat-v', pair[1]));
    box.appendChild(c);
  }
  const tb = byId('ana-days-body');
  tb.replaceChildren();
  byId('ana-days-table').dataset.days = String(state.analytics && state.analytics.totals && state.analytics.totals.days != null ? state.analytics.totals.days : '');
  const days = Array.isArray(a.days) ? a.days : [];
  if (!days.length) {
    const tr = el('tr');
    const td = el('td', null, 'Aucune donnée sur la fenêtre.');
    td.colSpan = 9;
    tr.appendChild(td);
    tb.appendChild(tr);
    return;
  }
  for (const d of days) {
    const t = d.tokens || {};
    const tot = TOKEN_BUCKETS_UI.reduce((s, k) => s + (Number(t[k]) || 0), 0);
    const tr = el('tr');
    tr.appendChild(el('td', null, String(d.date || '')));
    tr.appendChild(el('td', null, String(d.sessions || 0)));
    tr.appendChild(el('td', null, String(d.runs || 0)));
    tr.appendChild(el('td', null, fmtTokens(t.input)));
    tr.appendChild(el('td', null, fmtTokens(t.output)));
    tr.appendChild(el('td', null, fmtTokens(t.cacheRead)));
    tr.appendChild(el('td', null, fmtTokens(t.cacheWrite)));
    tr.appendChild(el('td', null, fmtTokens(t.reasoning)));
    tr.appendChild(el('td', null, fmtTokens(tot)));
    tb.appendChild(tr);
  }
}

/* ---------- U3 (CONTRACT-USAGE.md) — dashboard usage + jauge de contexte live ----------
 * Consomme les interfaces U1/U2 en LECTURE SEULE (aucun fichier backend modifié) :
 *   GET /api/analytics/usage?days=<d>&group=profile|agent|model
 *     → { days:[{date,runs,tokens:{input,output,cacheRead,cacheWrite,reasoning,total},costUsd}],
 *         groups:[{key,runs,sessions,tokens:{…},costUsd}], totals:{runs,sessions,tokens:{…},costUsd} }
 *     (clé NULL côté API → « inconnus », affichée telle quelle ; groups triés par clé)
 *   GET /api/analytics/usage/runs?session=<id>&limit=1 → { session, runs:[{ run_id, …,
 *     tokens:{…}, costUsd, context:{used,size} }] } (état initial de la jauge)
 *   SSE 'usage' (canal session existant) → { sessionId, runId, context:{used,size},
 *     run:{tokens:{…},costUsd}, ts } — null = inconnu.
 * Règles (§1 CONTRACT-USAGE.md) : nombres et ids UNIQUEMENT dans le DOM (jamais de contenu de
 * message/prompt/secret) ; coût USD arrondi à L'AFFICHAGE uniquement (4 décimales max, fmtUsd —
 * jamais au stockage) ; createElement/textContent partout (aucune injection HTML ajoutée) ;
 * libellés FR ; barres CSS vanilla (largeur posée en CSSOM via style.width, compatible CSP
 * style-src 'self'). */

// nombre fini tel quel, sinon null (null = inconnu — jamais de NaN/Infinity ni de 0 par défaut
// dans le DOM : Number(null) === 0, d'où le typeof strict). Sémantique alignée sur usageNum (U2).
function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// entier avec séparateur de milliers (espace, style FR) — déterministe (pas de toLocaleString)
function fmtInt(v) {
  const n = Math.round(Number(v) || 0);
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

// Coût USD : arrondi à l'AFFICHAGE uniquement, 4 décimales max (ex. 0.30000000000000004 → « 0.3 »).
function fmtUsd(v) {
  const n = numOrNull(v);
  if (n === null) return '—';
  const r = Math.round(n * 10000) / 10000;
  if (r === 0) return '0';
  return r.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

// libellé « X $ » pour les cartes de stats ('—' si inconnu)
function usdLabel(v) {
  const n = numOrNull(v);
  return n === null ? '—' : fmtUsd(n) + ' $';
}

// largeur de barre CSS (0..100, 1 décimale) relative au max de la série — pure, testable
function usageBarPct(value, max) {
  const v = numOrNull(value);
  const m = numOrNull(max);
  if (v === null || m === null || m <= 0 || v <= 0) return 0;
  return Math.min(100, Math.round((v / m) * 1000) / 10);
}

/* Jauge de contexte — formatage PUR (aucun DOM) : extrait tel quel par tests/feat-usage-ui.test.js
 * (vm) pour tests unitaires + intégration SSE. Entrée : { contextUsed, contextSize, tokensTotal,
 * costUsd } (number|null). Sortie : libellés FR, nombres uniquement.
 * Si contextSize est null/inconnu (ou <= 0) → tokens affichés SANS pourcentage (pas de division
 * par zéro). */
function formatCtxGauge(g) {
  const used = numOrNull(g && g.contextUsed);
  const size = numOrNull(g && g.contextSize);
  const total = numOrNull(g && g.tokensTotal);
  const cost = numOrNull(g && g.costUsd);
  let context;
  if (used === null) {
    context = 'Contexte : —';
  } else if (size === null || size <= 0) {
    context = 'Contexte : ' + fmtInt(used) + ' tokens';
  } else {
    const pct = Math.round((used / size) * 1000) / 10;
    context = 'Contexte : ' + fmtInt(used) + ' / ' + fmtInt(size) + ' tokens (' + pct + ' %)';
  }
  const run = 'Run : ' + (total === null ? '—' : fmtInt(total) + ' tokens') +
    ' · coût ' + (cost === null ? '—' : fmtUsd(cost) + ' $');
  return { context: context, run: run };
}

function renderCtxGauge() {
  const box = byId('ctx-gauge');
  if (!box) return;
  const g = state.usageGauge;
  if (!g || !g.visible) { box.hidden = true; return; }
  const f = formatCtxGauge(g);
  byId('ctx-gauge-context').textContent = f.context;
  byId('ctx-gauge-run').textContent = f.run;
  box.hidden = false;
}

function hideCtxGauge() {
  state.usageGauge = null;
  renderCtxGauge();
}

// Normalisation PURE d'un payload SSE 'usage' → état de jauge (aucun DOM) : extraite telle quelle
// par tests/feat-usage-ui.test.js (vm) pour tester le vrai code UI sur les events réellement reçus.
function usageEventToGauge(d) {
  if (!d || typeof d !== 'object') return null;
  const ctx = d.context && typeof d.context === 'object' ? d.context : {};
  const run = d.run && typeof d.run === 'object' ? d.run : {};
  const tk = run.tokens && typeof run.tokens === 'object' ? run.tokens : {};
  return {
    visible: true,
    live: true, // du live SSE : plus récent que tout état persisté relu par initCtxGauge
    runId: typeof d.runId === 'string' ? d.runId : null,
    contextUsed: numOrNull(ctx.used),
    contextSize: numOrNull(ctx.size),
    tokensTotal: numOrNull(tk.total),
    costUsd: numOrNull(run.costUsd),
  };
}

// SSE 'usage' reçu sur le canal de la session courante → jauge mise à jour À CHAQUE événement
// (émis à chaque usage_update pendant le run, puis une dernière fois en fin de run — vibe-acp.js).
function onUsageEvent(d) {
  if (!d || typeof d !== 'object') return;
  if (d.sessionId !== state.currentSessionId) return; // canal session : ignorer les autres sessions
  const g = usageEventToGauge(d);
  if (!g) return;
  state.usageGauge = g;
  renderCtxGauge();
}

// Un run démarre (SSE 'status' running) → jauge visible, en attente du 1er événement 'usage'.
function showCtxGaugeRun(runId) {
  const rid = typeof runId === 'string' ? runId : null;
  if (state.usageGauge && state.usageGauge.visible && state.usageGauge.runId === rid) return;
  state.usageGauge = {
    visible: true, live: false, runId: rid,
    contextUsed: null, contextSize: null, tokensTotal: null, costUsd: null,
  };
  renderCtxGauge();
}

// Recopie une ligne run (forme U2 de GET …/usage/runs) dans l'état de la jauge.
function applyUsageRowToGauge(g, r) {
  if (!g || !r || typeof r !== 'object') return;
  const ctx = r.context && typeof r.context === 'object' ? r.context : {};
  const tk = r.tokens && typeof r.tokens === 'object' ? r.tokens : {};
  g.contextUsed = numOrNull(ctx.used);
  g.contextSize = numOrNull(ctx.size);
  g.tokensTotal = numOrNull(tk.total);
  g.costUsd = numOrNull(r.costUsd);
}

// État initial de la jauge à l'ouverture / resync d'une session : MASQUÉE hors run actif ; si un
// run est actif, dernier état persisté via GET /api/analytics/usage/runs?session=<id>&limit=1.
// Anti-course : la ligne relue ne s'applique que si aucun événement 'usage' live n'est arrivé
// entre-temps (g.live) et si elle concerne bien le run actif.
function initCtxGauge(s) {
  if (!s || !s.activeRunId || state.currentSessionId !== s.id) { hideCtxGauge(); return; }
  // visible ; showCtxGaugeRun réinitialise l'état si le run a changé (no-op si même runId) —
  // évite d'afficher les données de la session précédente en changeant de conversation.
  showCtxGaugeRun(s.activeRunId);
  const gid = s.id;
  const grunId = state.usageGauge ? state.usageGauge.runId : null;
  api('/api/analytics/usage/runs?session=' + encodeURIComponent(gid) + '&limit=1').then((data) => {
    const g = state.usageGauge;
    if (state.currentSessionId !== gid || !g || !g.visible || g.live) return;
    const r = data && Array.isArray(data.runs) ? data.runs[0] : null;
    if (!r) return;
    if (grunId && r.run_id && r.run_id !== grunId) return; // la ligne lue n'est pas le run actif
    applyUsageRowToGauge(g, r);
    renderCtxGauge();
  }).catch(() => { /* 401 géré par api() ; 404/réseau : le live SSE prendra le relais */ });
}

/* ----- dashboard usage (vue #/analytics) ----- */

// Charge les 3 ventilations U2 en parallèle sur la fenêtre `days` et rend le dashboard.
async function loadUsageDashboard(days) {
  const d = Number(days) || 7;
  const results = await Promise.all([
    api('/api/analytics/usage?days=' + d + '&group=profile'),
    api('/api/analytics/usage?days=' + d + '&group=agent'),
    api('/api/analytics/usage?days=' + d + '&group=model'),
  ]);
  state.usageDashboard = {
    days: d,
    profile: results[0] || null,
    agent: results[1] || null,
    model: results[2] || null,
  };
  renderUsageDashboard();
}

function renderUsageDashboard() {
  const totalsBox = byId('ana-usage-totals');
  const profileBox = byId('ana-usage-profile');
  const agentBox = byId('ana-usage-agent');
  const modelBox = byId('ana-usage-model');
  const daysBox = byId('ana-usage-days');
  if (!totalsBox || !profileBox || !agentBox || !modelBox || !daysBox) return;
  totalsBox.replaceChildren();
  profileBox.replaceChildren();
  agentBox.replaceChildren();
  modelBox.replaceChildren();
  daysBox.replaceChildren();
  const ud = state.usageDashboard;
  if (!ud) return;
  // les totaux et la série par jour sont identiques quelle que soit la ventilation (même fenêtre)
  const src = ud.profile || ud.agent || ud.model || {};
  renderUsageTotals(totalsBox, src.totals || {});
  renderUsageGroups(profileBox, (ud.profile && ud.profile.groups) || [], 'Profil');
  renderUsageGroups(agentBox, (ud.agent && ud.agent.groups) || [], 'Agent TOML');
  renderUsageGroups(modelBox, (ud.model && ud.model.groups) || [], 'Modèle');
  renderUsageDays(daysBox, src.days || []);
}

function renderUsageTotals(box, totals) {
  const tk = totals.tokens || {};
  const stats = [
    ['Runs', String(totals.runs || 0)],
    ['Sessions', String(totals.sessions || 0)],
    ['Tokens total', fmtTokens(tk.total)],
    ['Entrée', fmtTokens(tk.input)],
    ['Sortie', fmtTokens(tk.output)],
    ['Cache read', fmtTokens(tk.cacheRead)],
    ['Cache write', fmtTokens(tk.cacheWrite)],
    ['Raisonnement', fmtTokens(tk.reasoning)],
    ['Coût USD', usdLabel(totals.costUsd)],
  ];
  for (const pair of stats) {
    const c = el('div', 'stat');
    c.appendChild(el('div', 'stat-k', pair[0]));
    c.appendChild(el('div', 'stat-v', pair[1]));
    box.appendChild(c);
  }
}

// Barre CSS vanilla : conteneur + remplissage dont la largeur est posée en CSSOM (style.width) —
// compatible CSP style-src 'self' (aucun attribut style dans le HTML, aucune injection HTML).
function usageBar(pct) {
  const bar = el('div', 'usage-bar');
  bar.title = String(pct) + ' %';
  const fill = el('div', 'usage-bar-fill');
  fill.style.width = String(pct) + '%';
  bar.appendChild(fill);
  return bar;
}

// Table de ventilation (profil / agent TOML / modèle) + barres relatives au plus gros groupe.
// La clé est affichée TELLE QUELLE (« inconnus » pour une clé NULL côté API).
function renderUsageGroups(box, groups, labelKey) {
  if (!Array.isArray(groups) || !groups.length) {
    box.appendChild(el('p', 'empty', 'Aucune donnée sur la fenêtre.'));
    return;
  }
  const maxTotal = groups.reduce((m, g) => Math.max(m, numOrNull(g && g.tokens && g.tokens.total) || 0), 0);
  const table = el('table', 'audit usage-table');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of [labelKey, 'Runs', 'Sessions', 'Tokens', 'Coût USD', 'Répartition']) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = el('tbody');
  for (const g of groups) {
    const tk = (g && g.tokens) || {};
    const total = numOrNull(tk.total);
    const tr = el('tr');
    tr.appendChild(el('td', null, String((g && g.key) || 'inconnus')));
    tr.appendChild(el('td', null, String((g && g.runs) || 0)));
    tr.appendChild(el('td', null, String((g && g.sessions) || 0)));
    tr.appendChild(el('td', null, total === null ? '—' : fmtTokens(total)));
    tr.appendChild(el('td', null, fmtUsd(g && g.costUsd)));
    const tdBar = el('td');
    tdBar.appendChild(usageBar(usageBarPct(total, maxTotal)));
    tr.appendChild(tdBar);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  box.appendChild(table);
}

// Historique = série par jour (forme U2 : tous les jours de la fenêtre, zéros inclus) + barres
// relatives au jour le plus chargé.
function renderUsageDays(box, days) {
  if (!Array.isArray(days) || !days.length) {
    box.appendChild(el('p', 'empty', 'Aucune donnée sur la fenêtre.'));
    return;
  }
  const maxTotal = days.reduce((m, d) => Math.max(m, numOrNull(d && d.tokens && d.tokens.total) || 0), 0);
  const table = el('table', 'audit usage-table');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of ['Date', 'Runs', 'Tokens', 'Coût USD', 'Répartition']) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = el('tbody');
  for (const d of days) {
    const tk = (d && d.tokens) || {};
    const total = numOrNull(tk.total);
    const tr = el('tr');
    tr.appendChild(el('td', null, String((d && d.date) || '')));
    tr.appendChild(el('td', null, String((d && d.runs) || 0)));
    tr.appendChild(el('td', null, total === null ? '—' : fmtTokens(total)));
    tr.appendChild(el('td', null, fmtUsd(d && d.costUsd)));
    const tdBar = el('td');
    tdBar.appendChild(usageBar(usageBarPct(total, maxTotal)));
    tr.appendChild(tdBar);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  box.appendChild(table);
}

/* ---------- v9 §48.3 — historique des exécutions cron (dans la vue Tâches) ----------
 * GET /api/cron/:id/executions?limit=50 → { executions:[{id,jobId,sessionId,runId,manual,
 * startedAt,endedAt,durationMs,status:'done'|'error'|'stopped'|null,error?}] } (récent d’abord). */
const EXEC_STATUS_LABEL = { done: 'terminé', error: 'erreur', stopped: 'interrompu', running: 'en cours' };

async function renderCronExecs(jobId, box) {
  box.replaceChildren();
  box.appendChild(el('p', 'dim small', 'chargement de l’historique…'));
  try {
    const data = await api('/api/cron/' + encodeURIComponent(jobId) + '/executions?limit=50');
    const execs = (data && data.executions) || [];
    box.replaceChildren();
    if (!execs.length) {
      box.appendChild(el('p', 'empty', 'Aucune exécution enregistrée pour ce job.'));
      return;
    }
    const table = el('table', 'audit exec-table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['Début', 'Fin', 'Statut', 'Durée', 'Déclenchement', 'Erreur']) hr.appendChild(el('th', null, h));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tb = el('tbody');
    for (const x of execs) {
      const tr = el('tr');
      tr.appendChild(el('td', null, fmtTs(x.startedAt)));
      tr.appendChild(el('td', null, x.endedAt ? fmtTs(x.endedAt) : '—'));
      const st = x.status || 'running';
      const td = el('td');
      td.appendChild(el('span', 'badge st-' + st, EXEC_STATUS_LABEL[st] || st));
      tr.appendChild(td);
      tr.appendChild(el('td', null, x.durationMs != null ? (Number(x.durationMs) / 1000).toFixed(1) + ' s' : '—'));
      tr.appendChild(el('td', null, x.manual ? 'manuel' : 'planifié'));
      tr.appendChild(el('td', null, x.error ? truncate(String(x.error), 120) : '—'));
      tb.appendChild(tr);
    }
    table.appendChild(tb);
    box.appendChild(table);
  } catch (e) {
    box.replaceChildren();
    if (e.status !== 401) box.appendChild(el('p', 'empty', 'Erreur : ' + e.message));
  }
}

/* ---------- v9 §48.4 — skills : install (source) + catalogue skills.sh + versions/rollback ----------
 *   POST /api/skills/install {source}        → 201 { skill:{name,path}, versioned, version? }
 *   GET  /api/skills/catalog?q=            → { results:[{name,description?,source?}] } (502 catalog_unreachable)
 *   GET  /api/skills/:name/versions           → { versions:[{id,createdAt,files:[...]}] }
 *   POST /api/skills/:name/rollback {version} → { skill:{name,path}, restored } */
async function onSkillInstall(source) {
  const src = String(source || '').trim();
  if (!src) { banner('Indiquez une source : URL git https:, URL raw de SKILL.md, ou skills.sh:id.', true); return; }
  try {
    const data = await api('/api/skills/install', { method: 'POST', body: { source: src } });
    const s = (data && data.skill) || {};
    banner('Skill « ' + (s.name || '?') + ' » installée' +
      (data && data.versioned ? ' (état précédent versionné : ' + (data.version || '') + ')' : '') + '.', false);
    await refreshSkills();
  } catch (e) {
    if (e.status !== 401) banner('Install : ' + e.message, true);
  }
}

async function onSkillCatalog() {
  const q = byId('skill-catalog-q').value.trim();
  const box = byId('skill-catalog-results');
  box.replaceChildren();
  box.appendChild(el('p', 'dim small', 'recherche dans le catalogue…'));
  try {
    const data = await api('/api/skills/catalog?q=' + encodeURIComponent(q));
    const results = (data && data.results) || [];
    box.replaceChildren();
    if (!results.length) {
      box.appendChild(el('p', 'empty', 'Aucun résultat pour « ' + q + ' ».'));
      return;
    }
    for (const r of results) {
      const card = el('div', 'card');
      const head = el('div', 'card-head');
      head.appendChild(el('strong', null, String(r.name || '')));
      const inst = el('button', 'btn-mini primary', 'Installer');
      inst.type = 'button';
      inst.dataset.action = 'install-catalog';
      inst.dataset.source = String(r.source || ('skills.sh:' + String(r.name || '')));
      head.appendChild(inst);
      card.appendChild(head);
      if (r.description) card.appendChild(el('p', 'dim', truncate(String(r.description), 200)));
      if (r.source) card.appendChild(el('p', 'dim small', 'source : ' + String(r.source)));
      box.appendChild(card);
    }
  } catch (e) {
    box.replaceChildren();
    if (e.status !== 401) box.appendChild(el('p', 'empty', 'Catalogue : ' + e.message));
  }
}

function onSkillCatalogResultsClick(ev) {
  const b = ev.target.closest('button[data-action="install-catalog"]');
  if (b) onSkillInstall(b.dataset.source);
}

function renderSkillVersions(name, box, versions) {
  box.replaceChildren();
  if (!versions.length) {
    box.appendChild(el('p', 'dim small',
      'Aucune version enregistrée pour « ' + name + ' » — une version est créée à chaque install/rollback qui écrase un dossier existant.'));
    return;
  }
  box.appendChild(el('p', 'dim small', versions.length + ' version(s) de « ' + name + ' » — restaurer = rollback (l’état courant est d’abord versionné).'));
  for (const v of versions) {
    const row = el('div', 'version-row');
    row.appendChild(el('span', 'badge dir', String(v.id || '')));
    if (v.createdAt) row.appendChild(el('span', 'dim small', fmtTs(v.createdAt)));
    const files = Array.isArray(v.files) ? v.files : [];
    row.appendChild(el('span', 'dim small', files.length + ' fichier(s)' +
      (files.length ? ' : ' + files.slice(0, 6).join(', ') + (files.length > 6 ? '…' : '') : '')));
    const rb = el('button', 'btn-mini', 'Restaurer');
    rb.type = 'button';
    rb.dataset.action = 'rollback';
    rb.dataset.name = name;
    rb.dataset.version = String(v.id || '');
    row.appendChild(rb);
    box.appendChild(row);
  }
}

/* ---------- v9 §48.5/§48.7 — catégorie Réglages « v9 » (options de run par source) ----------
 * Persistance : PUT /api/settings { v9:{ platformApprovals:{source:policy},
 * platformToolsets:{source:[globs]}, injectSoul:bool } } — la clé v9 est normalisée côté serveur
 * (store.saveSettings → sanitizeV9, whitelists + plafonds). GET /api/settings ne renvoie pas
 * encore la clé v9 : le formulaire retombe sur le cache local (localStorage vcw.settingsV9). */
const V9_SOURCES = ['web', 'telegram', 'discord', 'slack', 'whatsapp', 'cron'];
const V9_CACHE_KEY = 'vcw.settingsV9';

function currentV9() {
  const fromServer = state.settings && state.settings.v9;
  if (fromServer && typeof fromServer === 'object' && !Array.isArray(fromServer)) return fromServer;
  if (state.settingsV9 && typeof state.settingsV9 === 'object') return state.settingsV9;
  try {
    const raw = localStorage.getItem(V9_CACHE_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object' && !Array.isArray(p)) return p;
    }
  } catch { /* ignore */ }
  return {};
}

function fillV9Form() {
  const v9 = currentV9();
  const pa = (v9 && v9.platformApprovals) || {};
  const ts = (v9 && v9.platformToolsets) || {};
  const m = state.meta || {};
  const policies = Array.isArray(m.approvalPolicies) && m.approvalPolicies.length
    ? m.approvalPolicies
    : ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
  for (const s of V9_SOURCES) {
    const sel = byId('v9-approval-' + s);
    if (sel) {
      fillSelect(sel, [{ value: '', label: 'Par défaut' }].concat(policies.map((p) => ({ value: p, label: p }))), pa[s] || '');
    }
    const inp = byId('v9-toolset-' + s);
    if (inp) inp.value = Array.isArray(ts[s]) ? ts[s].join(', ') : '';
  }
  byId('v9-inject-soul').checked = !v9 || v9.injectSoul !== false;
}

async function onV9Submit(ev) {
  ev.preventDefault();
  const v9 = {
    platformApprovals: {},
    platformToolsets: {},
    injectSoul: byId('v9-inject-soul').checked,
  };
  for (const s of V9_SOURCES) {
    const pol = byId('v9-approval-' + s).value;
    if (pol) v9.platformApprovals[s] = pol;
    const csv = byId('v9-toolset-' + s).value.trim();
    if (csv) v9.platformToolsets[s] = csv.split(',').map((g) => g.trim()).filter(Boolean);
  }
  const st = byId('v9-status');
  st.textContent = 'enregistrement…';
  try {
    await api('/api/settings', { method: 'PUT', body: { v9 } });
    state.settingsV9 = v9;
    try { localStorage.setItem(V9_CACHE_KEY, JSON.stringify(v9)); } catch { /* ignore */ }
    await refreshSettings();
    fillV9Form();
    st.textContent = 'enregistré ' + fmtTime(Date.now());
    banner('Réglages v9 enregistrés (clé « v9 » des réglages serveur).', false);
  } catch (e) {
    st.textContent = '';
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- wiring ---------- */
function wireEvents() {
  window.addEventListener('hashchange', route);
  byId('login-form').addEventListener('submit', onLogin);
  byId('logout-btn').addEventListener('click', onLogout);
  byId('new-session-btn').addEventListener('click', onNewSession);
  byId('session-search').addEventListener('input', onSessionSearch);
  byId('session-import-file').addEventListener('change', onSessionImportFile);
  byId('session-list').addEventListener('click', onSessionListClick);
  byId('bg-list').addEventListener('click', onSessionListClick); // tâches de fond : même navigation
  const projectSidebarList = byId('project-list');
  if (projectSidebarList) projectSidebarList.addEventListener('click', onProjectSidebarClick);
  byId('agent-rail').addEventListener('click', onAgentRailClick);
  byId('agent-rail-bots').addEventListener('click', onAgentRailClick); // jumelle Bots (chat 1:1 rapide)
  // bascule Chat / Bots (sidebar) + salles d'équipes + roue Réglages + lien Agents ↔ Réglages
  byId('mode-chat-btn').addEventListener('click', () => setSidebarMode('chat'));
  byId('mode-bots-btn').addEventListener('click', () => setSidebarMode('bots'));
  byId('rooms-list').addEventListener('click', onRoomsListClick);
  byId('settings-btn').addEventListener('click', () => {
    if (location.hash !== '#/settings') location.hash = '#/settings';
    else route();
  });
  const gotoAgents = byId('settings-goto-agents');
  if (gotoAgents) gotoAgents.addEventListener('click', () => {
    if (location.hash !== '#/agents') location.hash = '#/agents';
    else route();
  });
  const agentsBack = byId('agents-back');
  if (agentsBack) agentsBack.addEventListener('click', () => {
    if (location.hash !== '#/settings') location.hash = '#/settings';
    else route();
  });
  const gotoAudit = byId('settings-goto-audit');
  if (gotoAudit) gotoAudit.addEventListener('click', () => {
    if (location.hash !== '#/audit') location.hash = '#/audit';
    else route();
  });
  const auditBack = byId('audit-back');
  if (auditBack) auditBack.addEventListener('click', () => {
    if (location.hash !== '#/settings') location.hash = '#/settings';
    else route();
  });
  // barre de scoping projet (chat) : lien contexte + quitter le projet
  const pbCtx = byId('project-bar-context');
  if (pbCtx) pbCtx.addEventListener('click', () => { if (state.projectMode) goToProjectSettings(state.projectMode); });
  const pbExit = byId('project-bar-exit');
  if (pbExit) pbExit.addEventListener('click', exitProjectMode);
  byId('subagent-toggle').addEventListener('click', onSubagentToggle);
  byId('subagent-modal-close').addEventListener('click', closeSubagentModal);
  byId('subagent-modal-backdrop').addEventListener('click', closeSubagentModal);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (state.subModalId) closeSubagentModal();
    const convModal = byId('conv-modal');
    if (convModal && !convModal.hidden) closeConvModal();
    const roomModal = byId('room-modal');
    if (roomModal && !roomModal.hidden) closeRoomModal();
    const projectModal = byId('project-modal');
    if (projectModal && !projectModal.hidden) closeProjectModal();
    const agentModal = byId('agent-modal');
    if (agentModal && !agentModal.hidden) closeAgentModal();
    const taskModal = byId('task-modal');
    if (taskModal && !taskModal.hidden) closeTaskModal();
    const skillModal = byId('skill-modal');
    if (skillModal && !skillModal.hidden) closeSkillModal();
    const skillSyncModal = byId('skill-sync-modal');
    if (skillSyncModal && !skillSyncModal.hidden) closeSkillSyncModal();
    const kbBoardModal = byId('kanban-board-modal');
    if (kbBoardModal && !kbBoardModal.hidden) closeKanbanBoardModal();
    const kbTaskModal = byId('kanban-task-modal');
    if (kbTaskModal && !kbTaskModal.hidden) closeKanbanTaskModal();
    const kbViewModal = byId('kanban-view-modal');
    if (kbViewModal && !kbViewModal.hidden) closeKanbanTaskView();
  });
  byId('composer').addEventListener('submit', onSend);
  // v9 — scroll sticky du chat + bouton « retour en bas »
  byId('chat-log').addEventListener('scroll', () => {
    state.chatSticky = isChatAtBottom(chatLog());
    updateScrollBtn();
  });
  byId('scroll-bottom-btn').addEventListener('click', () => {
    state.chatSticky = true;
    scrollChat(true);
  });
  byId('composer-stop').addEventListener('click', onStop);
  byId('composer-input').addEventListener('keydown', onComposerKeydown);
  byId('composer-input').addEventListener('input', autoResize);
  // v9 vision — Ctrl+V image : sur toute la vue chat (textarea OU journal), le collage de
  // texte reste natif (on n'intercepte que les items image)
  byId('chat-view').addEventListener('paste', onComposerPaste);
  byId('composer-images').addEventListener('click', (ev) => {
    const rm = ev.target.closest('button.attachment-remove');
    if (rm && rm.closest('.img-chip')) {
      const name = rm.closest('.img-chip').dataset.name;
      state.pendingImages = state.pendingImages.filter((i) => i.name !== name);
      renderImageChips();
    }
  });
  // pièces jointes du composer (§16.2.3)
  byId('composer-attach').addEventListener('click', openFilePicker);
  byId('composer-file').addEventListener('change', onComposerFiles);
  byId('composer-attachments').addEventListener('click', (ev) => {
    const rm = ev.target.closest('button.attachment-remove');
    // retiré du message uniquement : le fichier reste dans le workdir de la session
    if (rm && rm.dataset.name) removeAttachmentChip(rm.dataset.name);
  });
  // délégation : Copier des blocs de code + lignes de pensée (déplier / × dismiss) §13.1/§13.2
  byId('chat-log').addEventListener('click', onChatLogClick);
  byId('subagent-modal-body').addEventListener('click', onChatLogClick); // bouton Copier des blocs de code dans la modale
  byId('team-transcript').addEventListener('click', onChatLogClick);
  byId('team-transcript').addEventListener('scroll', () => {
    state.teamSticky = isChatAtBottom(byId('team-transcript'));
  });
  byId('team-back').addEventListener('click', () => { state.currentTeamId = null; closeTeamStream(); showTeamListView(); renderProjectSidebar(); });
  byId('team-detail-toggle').addEventListener('click', onTeamDetailToggle);
  // réglages de la salle (en-tête) : enregistrés par PATCH /api/teams/:id au « change »
  byId('team-max-rounds').addEventListener('change', onTeamSettingChange);
  byId('team-member-max-turns').addEventListener('change', onTeamSettingChange);
  byId('team-run-btn').addEventListener('click', onTeamRun);
  byId('team-stop-btn').addEventListener('click', onTeamStop);
  byId('team-delete-btn').addEventListener('click', () => { if (state.currentTeamId) deleteTeam(state.currentTeamId); });
  byId('team-composer').addEventListener('submit', onTeamSend);
  byId('team-composer-input').addEventListener('keydown', onTeamComposerKeydown);
  // §39 — pièces jointes + autocomplétion @membre du composer équipe
  byId('team-composer-input').addEventListener('input', onTeamComposerInput);
  byId('team-composer-input').addEventListener('blur', () => setTimeout(hideTeamMentionPop, 150));
  byId('team-attach-btn').addEventListener('click', onTeamAttachClick);
  byId('team-attach-file').addEventListener('change', onTeamAttachFiles);
  byId('team-composer-attachments').addEventListener('click', onTeamAttachRemove);
  // §42 — réglages en page flottante : fermeture (bouton, backdrop, Échap)
  byId('settings-close').addEventListener('click', closeSettings);
  byId('settings-float-backdrop').addEventListener('click', closeSettings);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !byId('view-settings').hidden) closeSettings();
  });
  // projets (liste + réglages + conversations)
  const projectForm = byId('project-form');
  if (projectForm) projectForm.addEventListener('submit', onProjectSubmit);
  const projectBack = byId('project-back');
  if (projectBack) projectBack.addEventListener('click', () => {
    state.currentProjectId = null;
    state.currentProject = null;
    showProjectListView();
  });
  const projectSave = byId('project-save');
  if (projectSave) projectSave.addEventListener('click', onProjectSave);
  const projectDeleteBtn = byId('project-delete');
  if (projectDeleteBtn) projectDeleteBtn.addEventListener('click', () => { if (state.currentProjectId) deleteProject(state.currentProjectId); });
  const projectCards = byId('project-cards');
  if (projectCards) projectCards.addEventListener('click', onProjectListClick);
  // modale « Nouvelle conversation » (scoping projet)
  const convForm = byId('conv-form');
  if (convForm) {
    convForm.addEventListener('submit', onConvSubmit);
    convForm.addEventListener('change', (ev) => {
      if (ev.target && ev.target.name === 'conv-type') onConvTypeChange();
    });
  }
  const convClose = byId('conv-modal-close');
  if (convClose) convClose.addEventListener('click', closeConvModal);
  const convBackdrop = byId('conv-modal-backdrop');
  if (convBackdrop) convBackdrop.addEventListener('click', closeConvModal);
  const convCancel = byId('conv-cancel');
  if (convCancel) convCancel.addEventListener('click', closeConvModal);
  // modale « Nouvelle salle d'équipe » (bouton « + » de la section Salles (équipes), sidebar Bots)
  const roomAddBtn = byId('room-add-btn');
  if (roomAddBtn) roomAddBtn.addEventListener('click', openRoomModal);
  const roomForm = byId('room-form');
  if (roomForm) roomForm.addEventListener('submit', onRoomSubmit);
  const roomClose = byId('room-modal-close');
  if (roomClose) roomClose.addEventListener('click', closeRoomModal);
  const roomBackdrop = byId('room-modal-backdrop');
  if (roomBackdrop) roomBackdrop.addEventListener('click', closeRoomModal);
  const roomCancel = byId('room-cancel');
  if (roomCancel) roomCancel.addEventListener('click', closeRoomModal);
  // modale « Nouveau projet » (bouton « + » de la section Projets de la sidebar) — le submit
  // de #project-form reste câblé plus haut sur onProjectSubmit (géré par le bloc C)
  const projectAddBtn = byId('project-add-btn');
  if (projectAddBtn) projectAddBtn.addEventListener('click', openProjectModal);
  const projectModalClose = byId('project-modal-close');
  if (projectModalClose) projectModalClose.addEventListener('click', closeProjectModal);
  const projectModalBackdrop = byId('project-modal-backdrop');
  if (projectModalBackdrop) projectModalBackdrop.addEventListener('click', closeProjectModal);
  // modale « Nouvel agent » (bouton « + » #agent-add-btn de la section Agents, sidebar Chat)
  const agentAddBtn = byId('agent-add-btn');
  if (agentAddBtn) agentAddBtn.addEventListener('click', openAgentModal);
  const agentModalForm = byId('agent-modal-form');
  if (agentModalForm) agentModalForm.addEventListener('submit', onAgentModalSubmit);
  const agentModalClose = byId('agent-modal-close');
  if (agentModalClose) agentModalClose.addEventListener('click', closeAgentModal);
  const agentModalBackdrop = byId('agent-modal-backdrop');
  if (agentModalBackdrop) agentModalBackdrop.addEventListener('click', closeAgentModal);
  const agentModalCancel = byId('agent-modal-cancel');
  if (agentModalCancel) agentModalCancel.addEventListener('click', closeAgentModal);
  byId('agent-list').addEventListener('click', onAgentListClick);
  byId('agent-new').addEventListener('click', onAgentNew);
  byId('agent-save').addEventListener('click', onAgentSave);
  byId('agent-delete').addEventListener('click', onAgentDelete);
  // boutons tout cocher / tout décocher (skills + outils)
  byId('agent-skills-all').addEventListener('click', () => setChecks('agent-skills', true));
  byId('agent-skills-none').addEventListener('click', () => setChecks('agent-skills', false));
  byId('agent-tools-all').addEventListener('click', () => setChecks('agent-tools', true));
  byId('agent-tools-none').addEventListener('click', () => setChecks('agent-tools', false));
  byId('mistral-form').addEventListener('submit', onMistralSubmit);
  byId('settings-form').addEventListener('submit', onSettingsSubmit);
  byId('mcp-form').addEventListener('submit', onMcpSubmit);
  // panneau « Gateway » multi-plateformes (vue Réglages, addendum v8 §18/§20) : délégation sur le
  // conteneur #gateway-panel, les sous-panneaux par plateforme étant rendus à la volée
  const gwRoot = byId('gateway-panel');
  if (gwRoot) {
    gwRoot.addEventListener('click', onGatewayClick);
    gwRoot.addEventListener('submit', onGatewaySubmit);
  }
  // panneau « Sauvegarde » (vue Réglages, backend v8 §23) : export (GET pièce jointe) + restore (POST bundle)
  byId('backup-export-btn').addEventListener('click', onBackupExport);
  byId('backup-restore-btn').addEventListener('click', onBackupRestoreClick);
  byId('backup-restore-file').addEventListener('change', onBackupRestoreFile);
  // §13.4/§13.5 — outils personnalisés
  byId('tool-new').addEventListener('click', onToolNew);
  byId('tool-export').addEventListener('click', onToolExport);
  byId('tool-import-file').addEventListener('change', onToolImportFile);
  byId('tool-install').addEventListener('click', onToolInstall);
  byId('tool-form').addEventListener('submit', onToolSubmit);
  byId('tool-cancel').addEventListener('click', toolFormReset);
  byId('tool-type').addEventListener('change', syncToolTypeBlocks);
  // onglets de la top bar (#nav) : le mode de la sidebar suit le hash (même règle que boot :
  // #/teams → bots, sinon chat) ; la navigation elle-même est gérée par le hashchange → route()
  const nav = byId('nav');
  if (nav) nav.addEventListener('click', (ev) => {
    const a = ev.target.closest('a[data-route]');
    if (a) syncSidebarMode(a.dataset.route === '#/teams' ? 'bots' : 'chat');
  });
  // export de la session courante (JSON / MD, pièce jointe) + fork — boutons du header de la vue chat
  byId('export-json-btn').addEventListener('click', () => onSessionExport('json'));
  byId('export-md-btn').addEventListener('click', () => onSessionExport('md'));
  byId('fork-btn').addEventListener('click', onSessionFork);
  // P0-6 : changement de modèle de la conversation courante (PATCH /api/sessions/:id/model)
  byId('chat-model-select').addEventListener('change', onChatModelChange);
  // vue Tâches (cron) : liste + modale création/édition
  byId('task-new').addEventListener('click', () => openTaskModal(null));
  byId('task-list').addEventListener('click', onTaskListClick);
  const taskForm = byId('task-form');
  if (taskForm) {
    taskForm.addEventListener('submit', onTaskSubmit);
    taskForm.addEventListener('change', (ev) => {
      if (!ev.target) return;
      if (ev.target.name === 'task-sched') onTaskSchedChange();
      if (ev.target.id === 'task-deliver-on') onTaskDeliverChange();
    });
  }
  byId('task-modal-close').addEventListener('click', closeTaskModal);
  byId('task-modal-backdrop').addEventListener('click', closeTaskModal);
  byId('task-cancel').addEventListener('click', closeTaskModal);
  // gestionnaire de skills (vue Agents) : liste + modale création/édition
  byId('skill-new').addEventListener('click', () => openSkillModal(null));
  byId('skill-list').addEventListener('click', onSkillListClick);
  const skillForm = byId('skill-form');
  if (skillForm) skillForm.addEventListener('submit', onSkillSubmit);
  byId('skill-modal-close').addEventListener('click', closeSkillModal);
  byId('skill-modal-backdrop').addEventListener('click', closeSkillModal);
  byId('skill-cancel').addEventListener('click', closeSkillModal);
  // modale « Synchroniser un dépôt de skills » (POST /api/skills/sync)
  byId('skill-sync-btn').addEventListener('click', openSkillSyncModal);
  byId('skill-sync-form').addEventListener('submit', onSkillSyncSubmit);
  byId('skill-sync-modal-close').addEventListener('click', closeSkillSyncModal);
  byId('skill-sync-modal-backdrop').addEventListener('click', closeSkillSyncModal);
  byId('skill-sync-cancel').addEventListener('click', closeSkillSyncModal);
  // v9 §48.4 — skills : install depuis une source + recherche catalogue skills.sh
  byId('skill-install-btn').addEventListener('click', () => onSkillInstall(byId('skill-install-source').value));
  byId('skill-install-source').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); onSkillInstall(byId('skill-install-source').value); }
  });
  byId('skill-catalog-btn').addEventListener('click', onSkillCatalog);
  byId('skill-catalog-q').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); onSkillCatalog(); }
  });
  byId('skill-catalog-results').addEventListener('click', onSkillCatalogResultsClick);
  // v9 §48.7 — vue Appairage (pairing) : délégation clic (approve/reject/revoke) + change (config)
  const pairingView = byId('view-pairing');
  if (pairingView) {
    pairingView.addEventListener('click', onPairingClick);
    pairingView.addEventListener('change', onPairingConfigChange);
  }
  byId('pair-refresh').addEventListener('click', () => {
    loadPairing().catch((e) => { if (e.status !== 401) banner(e.message, true); });
  });
  // v9 §48.7 — vue Mémoire
  byId('mem-profile').addEventListener('change', onMemProfileChange);
  byId('mem-refresh').addEventListener('click', () => {
    loadMemDocs().catch((e) => { if (e.status !== 401) banner(e.message, true); });
  });
  byId('mem-tabs').addEventListener('click', onMemTabClick);
  byId('mem-save').addEventListener('click', onMemSave);
  byId('mem-curator').addEventListener('click', onMemCurator);
  // v9 §48.7 — vue Analytics
  byId('ana-refresh').addEventListener('click', () => {
    loadAnalytics().catch((e) => { if (e.status !== 401) banner(e.message, true); });
  });
  byId('ana-days').addEventListener('change', () => {
    loadAnalytics().catch((e) => { if (e.status !== 401) banner(e.message, true); });
  });
  // v9 §48.5 — catégorie Réglages « v9 » (options de run par source)
  const v9Form = byId('v9-form');
  if (v9Form) v9Form.addEventListener('submit', onV9Submit);
  // vue Kanban (addendum v8 §19) : barre de sélection du board, délégation des cartes, 3 modales
  byId('kanban-board-select').addEventListener('change', onKanbanBoardSelect);
  byId('kanban-board-add').addEventListener('click', () => openKanbanBoardModal(null));
  byId('kanban-board-edit').addEventListener('click', () => {
    const b = state.kanbanBoards.find((x) => x.id === state.kanbanBoardId) || state.kanbanBoard;
    if (b) openKanbanBoardModal(b);
  });
  byId('kanban-board-delete').addEventListener('click', onKanbanBoardDelete);
  byId('kanban-task-add').addEventListener('click', () => {
    if (!state.kanbanBoardId) { banner('Créez d’abord un board (« + Board »).', true); return; }
    openKanbanTaskModal(null);
  });
  byId('kanban-board').addEventListener('click', onKanbanBoardClick); // cartes : data-action start/done/block/todo/view/edit/delete
  const kbBoardForm = byId('kanban-board-form');
  if (kbBoardForm) kbBoardForm.addEventListener('submit', onKanbanBoardSubmit);
  byId('kanban-board-modal-close').addEventListener('click', closeKanbanBoardModal);
  byId('kanban-board-modal-backdrop').addEventListener('click', closeKanbanBoardModal);
  byId('kanban-board-cancel').addEventListener('click', closeKanbanBoardModal);
  const kbTaskForm = byId('kanban-task-form');
  if (kbTaskForm) kbTaskForm.addEventListener('submit', onKanbanTaskSubmit);
  byId('kanban-task-modal-close').addEventListener('click', closeKanbanTaskModal);
  byId('kanban-task-modal-backdrop').addEventListener('click', closeKanbanTaskModal);
  byId('kanban-task-cancel').addEventListener('click', closeKanbanTaskModal);
  byId('kanban-view-modal-close').addEventListener('click', closeKanbanTaskView);
  byId('kanban-view-modal-backdrop').addEventListener('click', closeKanbanTaskView);
}

/* ---------- §46 bloc « Apparence » du formulaire d'agent ---------- */
function renderAgentLook() {
  const name = (byId('agent-name') && byId('agent-name').value.trim()) || state.currentAgent || '';
  const prof = profileFor(name);
  const look = agentLook(name || '?', prof ? { ...prof, color: state.formColor } : { color: state.formColor });
  const prev = byId('agent-avatar-preview');
  if (prev) paintAvatar(prev, look, String((byId('agent-display') && byId('agent-display').value.trim()) || name || '?').slice(0, 1).toUpperCase());
  const box = byId('agent-color-swatches');
  if (box) {
    box.replaceChildren();
    const mk = (value, title) => {
      const b = el('button', 'swatch' + (value ? '' : ' swatch-auto') + ((state.formColor || '') === value ? ' active' : ''));
      b.type = 'button';
      b.title = title;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String((state.formColor || '') === value));
      if (value) setAgentVars(b, value);
      b.addEventListener('click', () => { state.formColor = value; renderAgentLook(); });
      return b;
    };
    box.appendChild(mk('', 'Automatique (couleur dérivée du nom)'));
    for (const c of AGENT_PALETTE) box.appendChild(mk(c, c));
    const custom = el('input', 'swatch-custom');
    custom.type = 'color';
    custom.title = 'Couleur personnalisée';
    custom.value = state.formColor || look.color;
    if (state.formColor && !AGENT_PALETTE.includes(state.formColor)) custom.classList.add('active');
    custom.addEventListener('change', () => { state.formColor = custom.value.toLowerCase(); renderAgentLook(); });
    box.appendChild(custom);
  }
  const rm = byId('agent-avatar-remove');
  if (rm) rm.hidden = !(prof && prof.hasAvatar);
  const note = byId('agent-look-note');
  if (note) {
    note.textContent = prof
      ? 'La couleur s’applique à l’enregistrement ; l’image est envoyée tout de suite (recadrée en 256 × 256).'
      : 'Enregistrez d’abord l’agent pour pouvoir lui donner une image.';
  }
}

// lit le fichier, le recadre au carré 256 px sur un canvas → data URL compacte (webp, sinon jpeg/png)
function imageFileToAvatar(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = () => reject(new Error('lecture du fichier impossible'));
    fr.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('image illisible'));
      img.onload = () => {
        const S = 256;
        const cv = document.createElement('canvas');
        cv.width = S; cv.height = S;
        const g = cv.getContext('2d');
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        g.drawImage(img, sx, sy, side, side, 0, 0, S, S);
        let url = cv.toDataURL('image/webp', 0.88);
        if (!url.startsWith('data:image/webp')) url = cv.toDataURL('image/png');
        if (url.length > 170000) url = cv.toDataURL('image/jpeg', 0.85);
        resolve(url);
      };
      img.src = String(fr.result);
    };
    fr.readAsDataURL(file);
  });
}

async function afterAvatarChange() {
  await loadProfiles();
  renderAgentList();
  renderAgentLook();
}

async function onAgentAvatarFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  const name = state.currentAgent;
  if (!name || !profileFor(name)) { banner('Enregistrez d’abord l’agent, puis choisissez son image.', true); return; }
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { banner('Format non pris en charge (PNG, JPEG, WebP ou GIF).', true); return; }
  try {
    const dataUrl = await imageFileToAvatar(file);
    await api('/api/profiles/' + encodeURIComponent(name) + '/avatar', { method: 'PUT', body: { dataUrl } });
    await afterAvatarChange();
    banner('Image de « ' + name + ' » mise à jour.', false);
  } catch (e) {
    if (e.status !== 401) banner('Image : ' + e.message, true);
  }
}

async function onAgentAvatarRemove() {
  const name = state.currentAgent;
  if (!name || !profileFor(name)) return;
  try {
    await api('/api/profiles/' + encodeURIComponent(name) + '/avatar', { method: 'DELETE' });
    await afterAvatarChange();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- §45 « Atelier » : thème clair / sombre + bandeau-toast refermable ----------
 * Thème : attribut data-theme sur <html> (« light » | « dark »), persisté en localStorage ;
 * sans choix explicite, la préférence système (prefers-color-scheme) s'applique via le CSS. */
const THEME_KEY = 'vcw.theme';
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
function currentTheme() {
  const t = document.documentElement.dataset.theme;
  if (t) return t;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
function wireAtelier() {
  try { applyTheme(localStorage.getItem(THEME_KEY)); } catch { /* ignore */ }
  const tb = byId('theme-btn');
  if (tb) tb.addEventListener('click', () => {
    const next = currentTheme() === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  });
  // §46 apparence de l'agent
  byId('agent-avatar-file').addEventListener('change', onAgentAvatarFile);
  byId('agent-avatar-remove').addEventListener('click', onAgentAvatarRemove);
  byId('agent-name').addEventListener('input', renderAgentLook);
  byId('agent-display').addEventListener('input', renderAgentLook);
  // le bandeau est un toast flottant : un clic le referme (les erreurs ne s'effacent pas seules)
  const b = byId('banner');
  if (b) {
    b.title = 'Cliquer pour fermer';
    b.addEventListener('click', () => { b.hidden = true; });
  }
}

/* ---------- démarrage ---------- */
async function boot() {
  try {
    state.meta = await api('/api/meta'); // 401 → showLogin() dans api()
  } catch (e) {
    showLogin(e.status === 0 ? 'Impossible de joindre le serveur Skiron.' : '');
    return;
  }
  showApp();
  await bootData();
  route();
  // B3 push — lien profond depuis une notification : /?session=<id>#/chat ouvre la conversation.
  // (query AVANT le hash : route() ne lit que location.hash ; on consomme puis on nettoie l'URL)
  const deepSession = new URLSearchParams(location.search).get('session');
  if (deepSession && /^[A-Za-z0-9_-]{1,64}$/.test(deepSession) && location.hash === '#/chat') {
    history.replaceState(null, '', '#/chat');
    selectSession(deepSession);
  }
  // mode sticky (§ bascule Chat/Bots) : un seul alignement initial sur le hash de démarrage
  // (lien profond / rechargement sur #/teams) — ensuite seuls les boutons le changent.
  syncSidebarMode(location.hash === '#/teams' ? 'bots' : 'chat');
}

wireAtelier();
wireEvents();
boot();

// B3 push — module notifications chargé à la demande (index.html garde un seul <script src="/app.js">,
// CSP script-src 'self' inchangée : import dynamique same-origin).
import('./push.js').catch((e) => console.warn('push.js non chargé :', e && e.message));
