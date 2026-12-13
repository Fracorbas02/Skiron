/**
 * src/features/team-turn.js — module PUR des tours d'équipe (contrat équipes v2, §2.2–§2.6,
 * tâche T1 de docs/CONTRAT-EQUIPES-2026-12-13.md).
 *
 * AUCUNE I/O, AUCUN accès disque, AUCUNE dépendance externe : tout ce qui vient du monde
 * extérieur (flux streaming du membre, SOUL, bloc mémoire, skill, AGENTS.md, transcript stocké)
 * est passé en paramètre par l'appelant (T2, src/features/teams.js). Zéro import.
 *
 * Exports (noms fixés — T2 les importe) :
 *   - createReplyTracker() → { push(entry), result() }                       (§2.2)
 *       result() → { text, entryId, final, partial } ; le code de sortie du process est
 *       combiné par l'appelant, pas ici.
 *   - parseMemberReply(text, members, selfIndex)                               (§2.3)
 *       → { handoff: number[], handoffHandles: string[], done: boolean }
 *   - memberHandles(members) → string[] (alignés sur les indices)              (§2.4)
 *   - transcriptWindow(entries, { maxChars, maxEntryChars }) → string        (§2.6)
 *   - buildFreshPrompt({...}) → string   (tour « neuf », §2.5)
 *   - buildResumePrompt({...}) → string  (tour « repris », §2.5)
 *   - constantes : DEFAULT_MEMBER_MAX_TURNS, MAX_MEMBER_MAX_TURNS,
 *     TRANSCRIPT_WINDOW_CHARS, ENTRY_WINDOW_CHARS
 *
 * Zéro dépendance externe — Node >= 22.13, ESM, stdlib uniquement.
 */

/* ================= Constantes ================= */

export const DEFAULT_MEMBER_MAX_TURNS = 25; // défaut lu de team.memberMaxTurns (§2.1)
export const MAX_MEMBER_MAX_TURNS = 100; // borne haute de --max-turns d'un membre (§2.1/§2.7)
export const TRANSCRIPT_WINDOW_CHARS = 30_000; // total du transcript fenêtré dans un prompt (§2.6)
export const ENTRY_WINDOW_CHARS = 8_000; // troncature par entrée, queue gardée (§2.6)

const PARTIAL_MAX_CHARS = 2_000; // narration d'un tour interrompu, champ `partial` (§2.1/§2.2)
const TRUNC_MARK = '[…]'; // préfixe de troncature (queue gardée) §2.6

/* ================= §2.2 — suivi des entrées streaming d'un membre ================= */

// Type d'une entrée du flux `--output streaming` (projections constatées dans
// data/runs/team-*/session/chunks) :
//   {type:'message', role:'assistant'|'user'|'tool', id, content:[{type:'text',text}|…]|string, text?}
//   {type:'reasoning', id, text}   — JAMAIS lu pour le texte ni les mentions
//   {type:'effect', id, …}        — appel d'outil
// Renvoie 'assistant' | 'reasoning' | 'tool' | 'other'.
function entryKind(entry) {
  if (!entry || typeof entry !== 'object') return 'other';
  if (entry.type === 'message') {
    if (entry.role === 'assistant') return 'assistant';
    if (entry.role === 'tool') return 'tool'; // résultat d'outil réémis comme message
    return 'other'; // message 'user' ou autre rôle : sans effet sur le tour
  }
  if (entry.type === 'reasoning') return 'reasoning';
  if (entry.type === 'effect') return 'tool';
  const t = typeof entry.type === 'string' ? entry.type : '';
  if (t && /tool/i.test(t)) return 'tool'; // 'tool_call', 'tool_result', 'tool_use'…
  return 'other';
}

// Texte d'une entrée : champ `text`, ou `content` chaîne, ou `content` tableau de blocs
// (seuls les blocs de PREMIER niveau de type 'text' sont lus ; les blocs 'reasoning'
// imbriqués sont ignorés — idem pour le champ `text` d'un raisonnement, jamais lu).
function entryText(entry) {
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.content === 'string') return entry.content;
  if (Array.isArray(entry.content)) {
    return entry.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
  }
  return '';
}

// Tronque à max en gardant la TÊTE (narration) — la queue gardée sert au transcript, pas ici.
function truncateHead(s, max) {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * createReplyTracker() — suit les entrées NDJSON d'un membre vibe et calcule la réponse
 * finale du tour (§2.2). Une entrée déjà vue (même `id`) est une réémission : elle ne compte
 * pas comme « nouvelle » (elle ne change JAMAIS le caractère final/interrompu du tour), mais
 * la réémission d'un message assistant met à jour son texte (le flux réémet le message en
 * cours de génération avec un contenu croissant et un `generationStatus` différent).
 */
export function createReplyTracker() {
  const seen = new Set(); // ids déjà vus
  let lastAssistant = null; // { text, id } — dernier message assistant retenu (texte non vide)
  let lastNarration = ''; // dernière narration (dernier texte assistant, même intermédiaire)
  let interrupted = false; // une entrée NOUVELLE de type reasoning/effect/outil a suivi le dernier message assistant

  function push(entry) {
    if (!entry || typeof entry !== 'object') return;
    const id = entry.id != null ? String(entry.id) : null;
    const reemit = id != null && seen.has(id);
    if (id != null) seen.add(id);
    const kind = entryKind(entry);
    if (kind === 'assistant') {
      const text = entryText(entry);
      // Une réémission (id déjà vu) ne met à jour le texte retenu QUE si c'est le message
      // déjà retenu (même id) : une vieille narration réémise APRÈS la réponse finale ne
      // doit pas la remplacer (retour relecteur). Un message assistant NOUVEAU (id jamais
      // vu) devient le retenu.
      if (text && (!reemit || (lastAssistant != null && id === lastAssistant.id))) {
        lastAssistant = { text, id };
        lastNarration = text;
      }
      if (!reemit) interrupted = false; // un NOUVEAU message assistant annule l'interruption
    } else if (kind === 'reasoning' || kind === 'tool') {
      if (!reemit) interrupted = true; // dernier événement nouveau = raisonnement ou outil
    }
    // 'other' : sans effet sur le caractère final du tour
  }

  function result() {
    const entryId = lastAssistant ? lastAssistant.id : null;
    // Réponse finale = dernier message assistant après lequel AUCUNE entrée nouvelle de type
    // reasoning/effect/outil n'est apparue. Sinon tour interrompu : text='' (l'appelant
    // construira le texte de remplacement fixe), partial = dernière narration tronquée.
    if (!interrupted && lastAssistant) {
      return { text: lastAssistant.text, entryId, final: true, partial: '' };
    }
    return { text: '', entryId, final: false, partial: truncateHead(lastNarration, PARTIAL_MAX_CHARS) };
  }

  return { push, result };
}

/* ================= §2.3 — passage de parole et fin ================= */

// Dernière ligne de passage de parole : `→ @handle` ou `-> @neo, @Joe` (handles 1..64 car.)
const RE_HANDOFF_LINE = /^\s*(?:→|->)\s*(@[A-Za-z0-9_-]{1,64}(?:\s*,?\s*@[A-Za-z0-9_-]{1,64})*)\s*$/u;
const RE_HANDLE = /@([A-Za-z0-9_-]{1,64})/g;
// Dernière ligne de fin : `[TERMINÉ]`, `[TERMINE]`, `**[TERMINÉ]**`…
const RE_DONE_LINE = /^\s*\**\[TERMIN[ÉE]\]\**\s*$/u;

/**
 * parseMemberReply(text, members, selfIndex) — lit UNIQUEMENT les deux dernières lignes
 * non vides de la réponse finale (§2.3) :
 *   - handoff : ligne `→ @handle` (correspondance insensible à la casse ; handle inconnu
 *     ignoré ; se passer la parole à soi-même ignoré) → indices des membres, ordre
 *     d'apparition, dédupliqués ; `handoffHandles` = handles canoniques (memberHandles)
 *     alignés sur `handoff` ;
 *   - done : ligne `[TERMINÉ]` (tolère les `*` autour).
 * Un `@handle` ailleurs dans le texte ne fait rien. handoff et done peuvent être vrais tous
 * deux (l'appelant donne la priorité au handoff si la file n'est pas vide).
 */
export function parseMemberReply(text, members, selfIndex) {
  const handles = memberHandles(Array.isArray(members) ? members : []);
  const byLower = new Map(); // handle en minuscules → index
  handles.forEach((h, i) => {
    const k = h.toLowerCase();
    if (!byLower.has(k)) byLower.set(k, i);
  });

  const handoff = [];
  let done = false;
  if (typeof text === 'string') {
    const nonEmpty = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    const lastTwo = nonEmpty.slice(-2);
    for (const line of lastTwo) {
      const m = RE_HANDOFF_LINE.exec(line);
      if (m) {
        for (const hm of m[1].matchAll(RE_HANDLE)) {
          const idx = byLower.get(hm[1].toLowerCase());
          if (idx != null && idx !== selfIndex && !handoff.includes(idx)) handoff.push(idx);
        }
      }
      if (RE_DONE_LINE.test(line)) done = true;
    }
  }
  return { handoff, handoffHandles: handoff.map((i) => handles[i]), done };
}

/* ================= §2.4 — handles des membres ================= */

// Slug d'un nom Mistral : NFD, marques diacritiques retirées, tout caractère hors
// [A-Za-z0-9_-] remplacé par '-', tirets consécutifs fusionnés, tronqué à 1..64 car.
function slugify(value) {
  let s = String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 64);
  return s;
}

/**
 * memberHandles(members) → string[] alignés sur les indices des membres (§2.4) :
 *   - vibe → member.agent (inchangé) ;
 *   - mistral → slug de member.name (repli member.agentId) ;
 *   - doublon dans l'équipe → suffixe `-2`, `-3`… dans l'ordre des membres.
 */
export function memberHandles(members) {
  const list = Array.isArray(members) ? members : [];
  const base = list.map((m) => {
    if (!m || typeof m !== 'object') return 'membre';
    if (m.kind === 'vibe') return String(m.agent ?? 'membre');
    const name = typeof m.name === 'string' && m.name.trim() ? m.name : m.agentId;
    let slug = slugify(name);
    if (!slug) slug = slugify(m.agentId); // nom composé uniquement de symboles
    return slug || 'agent';
  });
  const counts = new Map();
  return base.map((h) => {
    const c = (counts.get(h) || 0) + 1;
    counts.set(h, c);
    return c === 1 ? h : `${h}-${c}`;
  });
}

/* ================= §2.6 — fenêtre de transcript ================= */

// Ligne d'omission quand des entrées sont laissées de côté.
function omissionLine(n) {
  return `(${n} messages plus anciens omis — utilise vcw_sessions_search ou demande un résumé si besoin)`;
}

/**
 * transcriptWindow(entries, { maxChars = 30000, maxEntryChars = 8000 }) → string (§2.6).
 *   - chaque entrée est rendue `label: text` (comme formatTranscript de teams.js) puis
 *     tronquée à maxEntryChars, queue gardée et préfixée de `[…]` (le `[…]` compte dans
 *     les maxEntryChars) ; une entrée `interrupted` apparaît avec son texte de remplacement
 *     (son champ `text`), jamais avec `partial` — le transcript stocké reste intact, ici on
 *     ne fait que rendre ;
 *   - total ≤ maxChars en gardant les entrées les PLUS RÉCENTES ; si des entrées sont
 *     omises, la première ligne devient la ligne d'omission.
 */
export function transcriptWindow(entries, { maxChars = TRANSCRIPT_WINDOW_CHARS, maxEntryChars = ENTRY_WINDOW_CHARS } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return '(vide)';
  const lines = list.map((e) => {
    const label = e && e.label != null ? String(e.label) : 'message';
    const text = e && e.text != null ? String(e.text) : ''; // interrupted → texte de remplacement, jamais `partial`
    let line = `${label}: ${text}`;
    if (line.length > maxEntryChars) line = TRUNC_MARK + line.slice(line.length - (maxEntryChars - TRUNC_MARK.length));
    return line;
  });
  // Accumule depuis la fin (entrées les plus récentes), en réservant la place de la ligne
  // d'omission dès qu'au moins une entrée sera omise.
  const selected = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + (selected.length ? 1 : 0);
    const reserve = i > 0 ? omissionLine(i).length + 1 : 0;
    if (total + cost + reserve > maxChars) break;
    selected.unshift(lines[i]);
    total += cost;
  }
  const omitted = lines.length - selected.length;
  if (!omitted) return selected.join('\n');
  if (!selected.length) return omissionLine(omitted);
  return `${omissionLine(omitted)}\n${selected.join('\n')}`;
}

/* ================= §2.5 — prompts (blocs passés en paramètres, aucun accès disque) ================= */

// Ligne de règle unique (tour neuf ET rappel du tour repris).
function handoffRuleLine(handles) {
  const list = (Array.isArray(handles) ? handles : []).filter(Boolean);
  const handlesPart = list.length ? ` (handles : ${list.join(', ')})` : '';
  return `Pour passer la parole, termine ta réponse par une ligne \`→ @handle\`${handlesPart}. Pour conclure le projet, termine par \`[TERMINÉ]\`.`;
}

/**
 * buildFreshPrompt({...}) → string — tour « neuf » (§2.5), dans l'ordre :
 *   1) promptPrefix (SOUL) + memoryPrefix (bloc mémoire) en tête ;
 *   2) skill (corps de la skill vcw-team-collab, passé en paramètre) ;
 *   3) task (objectif), deliverable (livrable), projectDir en chemin absolu
 *      (« c'est ton dossier de travail ») s'il y en a un ;
 *   4) projectContext (AGENTS.md) seulement si fourni (membres Mistral) ;
 *   5) la liste des membres — lignes `Label — description` SANS `@` — suivie d'une seule
 *      ligne de règle de passage de parole / fin ;
 *   6) le transcript fenêtré (paramètre `transcript`, chaîne déjà produite par transcriptWindow) ;
 *   7) « Tu es <label>… ».
 * `members` : tableau de { label, description?, handle? } (handle = memberHandles, utilisé
 * pour la ligne de règle).
 */
export function buildFreshPrompt({
  promptPrefix = '',
  memoryPrefix = '',
  skill = '',
  task = '',
  deliverable = '',
  projectDir = '',
  projectName = '',
  projectContext = '',
  members = [],
  transcript = '',
  label = '',
} = {}) {
  const sections = [];

  // 1) SOUL + bloc mémoire en tête
  const head = [promptPrefix, memoryPrefix]
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean);
  if (head.length) sections.push(head.join('\n\n'));

  // 2) skill de collaboration
  if (typeof skill === 'string' && skill.trim()) {
    sections.push(`## Collaboration d'équipe (skill vcw-team-collab)\n\n${skill.trim()}`);
  }

  // 3) objectif, livrable, dossier du projet
  const objective = [`Objectif du projet : ${task}`];
  if (deliverable) objective.push(`Livrable attendu : ${deliverable}`);
  if (projectDir) objective.push(`Dossier du projet : ${projectDir} (c'est ton dossier de travail)`);
  sections.push(objective.join('\n'));

  // 4) contexte projet (AGENTS.md) — seulement si fourni en paramètre
  if (typeof projectContext === 'string' && projectContext.trim()) {
    const name = projectName ? ` « ${projectName} »` : '';
    sections.push(`Contexte du projet${name} (AGENTS.md) :\n${projectContext.trim()}`);
  }

  // 5) liste des membres (sans `@`) + ligne de règle
  const roster = Array.isArray(members) ? members : [];
  if (roster.length) {
    const lines = roster.map((m) => {
      const l = m && m.label != null ? String(m.label) : '';
      const d = m && m.description != null ? String(m.description) : '';
      return d ? `${l} — ${d}` : l;
    });
    const handles = roster.map((m) => (m && m.handle != null ? String(m.handle) : '')).filter(Boolean);
    sections.push(`## Membres de l'équipe\n\n${lines.join('\n')}\n\n${handoffRuleLine(handles)}`);
  }

  // 6) transcript fenêtré
  if (typeof transcript === 'string' && transcript.trim()) {
    sections.push(`Transcript :\n${transcript}`);
  }

  // 7) « Tu es <label>… »
  if (label) sections.push(`Tu es ${label}, membre de l'équipe. Contribue à l'objectif du projet.`);

  return sections.join('\n\n');
}

/**
 * buildResumePrompt({...}) → string — tour « repris » (§2.5) :
 *   « Nouveaux messages depuis ton dernier tour : » + les entrées du transcript d'indice
 *   ≥ lastSeen HORS celles du membre lui-même (selfIndex, ou selfLabel si selfIndex absent),
 *   rendues via transcriptWindow, puis le rappel d'une ligne de la règle de passage de
 *   parole et de fin. PAS de SOUL, de skill, de liste des membres, ni de transcript complet.
 */
export function buildResumePrompt({
  entries = [],
  lastSeen = 0,
  selfIndex = null,
  selfLabel = null,
  handles = [],
  maxChars = TRANSCRIPT_WINDOW_CHARS,
  maxEntryChars = ENTRY_WINDOW_CHARS,
} = {}) {
  const from = Number.isInteger(lastSeen) && lastSeen > 0 ? lastSeen : 0;
  const fresh = (Array.isArray(entries) ? entries : [])
    .slice(from)
    .filter((e) => {
      if (!e || typeof e !== 'object') return false;
      if (selfIndex != null) return e.memberIndex !== selfIndex;
      if (selfLabel != null) return e.label !== selfLabel;
      return true;
    });
  const win = transcriptWindow(fresh, { maxChars, maxEntryChars });
  return `Nouveaux messages depuis ton dernier tour :\n${win}\n\n${handoffRuleLine(handles)}`;
}
