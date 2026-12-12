// src/core/search.js — recherche plein texte dans les sessions (façon Hermes « sessions search »).
// Fonction pure (testable) utilisée par GET /api/sessions/search (server.js) et le pont MCP.

export const SEARCH_MIN_Q = 2;
export const SEARCH_MAX_HITS = 20;

// sessions : liste des sessions (avec entries). q : texte recherché (>= 2 car., insensible à la casse).
// Retourne { q, totalSessions, hits:[{ sessionId, title, kind, profile, projectId, ts, snippet }] }.
export function searchSessions(sessions, q, { limit = SEARCH_MAX_HITS, before = 120, after = 240 } = {}) {
  const query = String(q ?? '').trim().toLowerCase();
  const list = Array.isArray(sessions) ? sessions : [];
  const hits = [];
  if (query.length < SEARCH_MIN_Q) return { q: query, totalSessions: list.length, hits };
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    for (const e of s.entries || []) {
      const blob = JSON.stringify(e);
      const i = blob.toLowerCase().indexOf(query);
      if (i < 0) continue;
      hits.push({
        sessionId: s.id,
        title: s.title || null,
        kind: s.kind || 'vibe',
        profile: s.profile || null,
        projectId: s.projectId || null,
        ts: e.ts || e.createdAt || null,
        snippet: blob.slice(Math.max(0, i - before), i + after),
      });
      if (hits.length >= limit) return { q: query, totalSessions: list.length, hits };
    }
  }
  return { q: query, totalSessions: list.length, hits };
}

// Extrait le texte affichable d'une entry de journal vibe (pour l'export markdown).
export function entryText(e) {
  if (!e || typeof e !== 'object') return '';
  if (typeof e.text === 'string' && e.text) return e.text;
  if (typeof e.content === 'string' && e.content) return e.content;
  if (Array.isArray(e.content)) {
    return e.content
      .map((c) => (c && typeof c === 'object' ? String(c.text || c.content || '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

// Rôle affichable d'une entry : user / assistant / autre (system, tool, reasoning…).
export function entryRole(e) {
  if (!e || typeof e !== 'object') return 'entry';
  if (e.role) return String(e.role);
  if (e.type === 'message' && e.role) return String(e.role);
  return String(e.type || 'entry');
}

/* ==================== P2.4 — texte indexé d'une entry (FTS5, src/core/db.js) ==================== */

// Rôle/type normalisé d'une entry, dans l'ensemble : user / assistant / reasoning / tool / effect /
// plan (repli 'entry'). Couvre les 4 formats de transcripts :
// - headless : lignes NDJSON de vibe (vibe.js handleLine), y compris les records
//   { op:'append_entry', entry:{…} } et { type:'projection_delta', payload:{ delta:[{ entry }] } } ;
// - ACP (vibe-acp.js pushEntry) : type user/assistant/reasoning/tool/plan/effect (+ role) ;
// - import (export JSON) : objets arbitraires ;
// - Mistral (src/features/mistral.js) : { type:'message', role, content:[…] } et reasoning.
export function entryIndexRole(e) {
  if (!e || typeof e !== 'object') return 'entry';
  // record headless : l'entry utile est imbriquée
  const src = (e.entry && typeof e.entry === 'object') ? e.entry : e;
  const role = String(src.role || e.role || '').toLowerCase();
  const type = String(src.type || e.type || '').toLowerCase();
  const id = String(src.id || e.id || '');
  if (role === 'user' || type === 'user' || id.startsWith('user')) return 'user';
  if (type.includes('reason') || type.includes('think') || role === 'reasoning' || id.startsWith('reasoning')) return 'reasoning';
  if (type.includes('tool') || role === 'tool' || id.startsWith('tool') || id.startsWith('acp-tool')) return 'tool';
  if (type === 'plan' || id.startsWith('plan')) return 'plan';
  if (type === 'effect' || id.startsWith('effect') || id.startsWith('acp-perm')) return 'effect';
  if (role === 'assistant' || type === 'assistant' || type === 'message') return 'assistant';
  return 'entry';
}

function shortStr(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max) + '…' : s;
}

const INDEX_TEXT_MAX = 100_000; // plafond de salubrité sur le texte principal (hors tool/reasoning)
const INDEX_TOOL_NAME_MAX = 200;
const INDEX_TOOL_OUT_MAX = 400; // « sortie courte » des tool calls (output / error / content tool_result)
const INDEX_REASONING_MAX = 400; // P2.2b — extrait de raisonnement indexé, JAMAIS le raisonnement complet

// Texte indexé d'une entry (colonne entries.text / entries_fts) : rôle normalisé en première
// ligne, puis entryText (réutilisé : text / content string / blocs content), le reasoning dédié
// (ACP), le nom de l'outil et sa sortie courte pour les tool calls, les étapes d'un plan et le
// détail lisible d'un effect. L'entry brute reste dans entries.data (JSON) — rien n'est perdu.
// P2.2b — anti-fuite d'index : le contenu d'un tool_result (content string ou array de blocs)
// est tronqué à 400 car. comme output/error, et tout reasoning (champ dédié ACP ou texte d'une
// entry reasoning) à 400 car. — on indexe un EXTRAIT (décision produit), jamais le raisonnement
// complet ni la sortie longue d'un outil : un secret placé au-delà de 400 car. n'est PAS foundable.
export function entryIndexText(e) {
  if (!e || typeof e !== 'object') return '';
  // projection_delta headless : indexe la concaténation des entries du delta
  if (e.type === 'projection_delta' && e.payload && Array.isArray(e.payload.delta)) {
    const inner = e.payload.delta
      .map((d) => entryIndexText(d && d.entry))
      .filter(Boolean)
      .join('\n');
    return inner ? entryIndexRole(e) + '\n' + inner : entryIndexRole(e);
  }
  const role = entryIndexRole(e);
  const src = (e.entry && typeof e.entry === 'object') ? e.entry : e; // record headless
  const parts = [role];
  const push = (v, max) => { const s = shortStr(v, max); if (s) parts.push(s); };
  // P2.2b — troncature tool_result / reasoning à 400 car. (voir constantes ci-dessus)
  const clip = role === 'tool' ? INDEX_TOOL_OUT_MAX : role === 'reasoning' ? INDEX_REASONING_MAX : INDEX_TEXT_MAX;
  push(entryText(src), clip); // text / content (string ou blocs [{text|content}]) — tronqué si tool/reasoning
  push(src.reasoning, INDEX_REASONING_MAX); // ACP : champ reasoning dédié (cumulé par run) — tronqué à 400 car.
  // tool calls : nom de l'outil + sortie courte (output / error), tronquées
  push(src.name || src.toolName || src.tool || src.title, INDEX_TOOL_NAME_MAX);
  push(src.output, INDEX_TOOL_OUT_MAX);
  push(src.error, INDEX_TOOL_OUT_MAX);
  // blocs content « tool_use » (Mistral) : le nom de l'outil n'est ni text ni content
  if (Array.isArray(src.content)) {
    for (const c of src.content) {
      if (!c || typeof c !== 'object') continue;
      if (String(c.type || '').includes('tool')) push(c.name || c.tool, INDEX_TOOL_NAME_MAX);
    }
  }
  // plan (ACP) : libellés des étapes
  if (Array.isArray(src.entries)) {
    for (const p of src.entries) {
      if (!p || typeof p !== 'object') continue;
      push(p.content || p.text || p.title, INDEX_TOOL_NAME_MAX);
    }
  }
  // effect (ACP) : message lisible du détail
  if (src.detail && typeof src.detail === 'object') {
    const d = src.detail.display && typeof src.detail.display === 'object' ? src.detail.display : src.detail;
    push(d.message || d.settledMessage || d.verb, INDEX_TOOL_NAME_MAX);
  }
  return parts.join('\n');
}

// Export markdown d'une session (transcript lisible).
export function sessionToMarkdown(s) {
  const lines = [];
  lines.push(`# ${s.title || 'Session sans titre'}`);
  lines.push('');
  lines.push(`- id : ${s.id}`);
  if (s.kind) lines.push(`- kind : ${s.kind}`);
  if (s.profile) lines.push(`- profil : ${s.profile}`);
  if (s.agent) lines.push(`- agent : ${s.agent}`);
  if (s.model) lines.push(`- modèle : ${s.model}`);
  if (s.workdir) lines.push(`- workdir : ${s.workdir}`);
  lines.push(`- créée : ${s.createdAt || ''}`);
  lines.push(`- mise à jour : ${s.updatedAt || ''}`);
  lines.push('');
  for (const e of s.entries || []) {
    const role = entryRole(e);
    if (role !== 'user' && role !== 'assistant') continue; // transcript : uniquement les échanges
    const text = entryText(e);
    if (!text) continue;
    const ts = e.ts || e.createdAt || '';
    lines.push(`## ${role === 'user' ? 'Utilisateur' : 'Assistant'}${ts ? ` — ${ts}` : ''}`);
    lines.push('');
    lines.push(text);
    lines.push('');
  }
  return lines.join('\n');
}
