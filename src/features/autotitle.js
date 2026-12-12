/**
 * src/features/autotitle.js — Titre de session généré par LLM façon Hermes (auto-chargée).
 *
 * Quand une session est créée SANS titre utilisateur (champ `titleAuto: true`, posé par server.js),
 * le titre provisoire = 60 premiers caractères du 1er message (§11.3). À la fin du 1er run
 * (hook `vibe.onRunFinished`, state=done), un mini-run vibe isolé (workdir temporaire, max-turns 2,
 * spawn args tableau + env assaini, timeout 60 s, tmp nettoyé) résume la conversation en 3–8 mots
 * et le titre définitif est enregistré (`titleAuto=false`, persisté, audit = longueur seulement).
 * Un titre saisi manuellement (PATCH /api/sessions/:id) ou importé désactive la génération.
 *
 * Désactivable : VIBECODEWEB_AUTOTITLE=0. Zéro dépendance.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { auditCall } from './mcp.js';
import { sanitizedChildEnv } from '../core/config.js';
import { runContextEnv } from '../core/vibe-acp.js'; // F6 (S6b) — contexte de run posé au spawn (aucun cycle : vibe-acp.js n'importe ni autotitle ni features.js)

const TITLE_TIMEOUT_MS = 60_000;
const DELEGATE_APPROVALS = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
// P2.res — plafond de lecture du transcript pour l'extrait envoyé au mini-run :
// getEntries(id, { limit: 50 }) (les 50 dernières entrées), JAMAIS le transcript complet.
export const AUTOTITLE_ENTRIES_CAP = 50;

// mini-run vibe isolé → dernière réponse assistant (même contrat que vcw_delegate)
function summarizeTitle(ctx, session, task) {
  return new Promise((resolve) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-title-'));
    const approval = String(process.env.VIBECODEWEB_DELEGATE_APPROVAL || 'smart-approve');
    const runArgs = [
      '--workdir', tmp,
      '-p', task,
      '--output', 'streaming',
      '--max-turns', '2',
      '--approval-policy', DELEGATE_APPROVALS.includes(approval) ? approval : 'smart-approve',
      '--output-dir', path.join(tmp, 'runs'),
    ];
    // F6 (S6b) — contexte de run FAIL-CLOSED pour ce mini-run système : runContextEnv pose le
    // marqueur de contexte de run (VCW_RUN_SOURCE), puis la source est forcée à
    // « system:autotitle » et AUCUN profil n'est posé (pas de VCW_RUN_PROFILE) → le pont MCP
    // fils du vibe spawné retombe en lecture seule (écritures mémoire/skill refusées) et sans
    // session lisible (source « system:autotitle » = hors périmètre, fail-closed).
    const runEnv = runContextEnv({ id: session && session.id }, ctx.config, {});
    runEnv.VCW_RUN_SOURCE = 'system:autotitle';
    delete runEnv.VCW_RUN_PROFILE; // défensif : aucun profil pour un run système (lecture seule)
    const cleanup = () => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    };
    let child;
    try {
      child = spawn(ctx.config.vibeBin, runArgs, { env: { ...sanitizedChildEnv(), ...runEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      cleanup();
      resolve('');
      return;
    }
    let pending = '';
    const entries = [];
    child.stdout.on('data', (d) => {
      pending += d.toString('utf8');
      let i;
      while ((i = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, i).trim();
        pending = pending.slice(i + 1);
        if (!line) continue;
        try { entries.push(JSON.parse(line)); } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', () => {});
    const killer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, TITLE_TIMEOUT_MS);
    if (typeof killer.unref === 'function') killer.unref();
    child.on('error', () => {
      clearTimeout(killer);
      cleanup();
      resolve('');
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      if (pending.trim()) {
        try { entries.push(JSON.parse(pending.trim())); } catch { /* ignore */ }
      }
      let last = '';
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
          last = e.text.trim();
          break;
        }
      }
      cleanup();
      resolve(code === 0 || code === 3 ? last : '');
    });
  });
}

export function register(ctx) {
  if (String(process.env.VIBECODEWEB_AUTOTITLE || '1') === '0') return; // désactivé explicitement
  if (typeof ctx.vibe.onRunFinished !== 'function') return;
  const running = new Set(); // garde par session (un seul titre généré à la fois)

  ctx.vibe.onRunFinished((session, state) => {
    try {
      if (!session || state !== 'done' || !session.titleAuto || running.has(session.id)) return;
      // P2.10b — transcript lu VIA LE STORE (l'objet session du hook peut être meta-only en mode
      // db, state.db = source unique) : getEntries(id) d'abord, repli sur session.entries (mode JSON)
      const store = ctx.store;
      let entries = [];
      if (session.id != null && store && typeof store.getEntries === 'function') {
        entries = store.getEntries(session.id, { limit: AUTOTITLE_ENTRIES_CAP }); // P2.res — plafonné à 50 entrées
      }
      if (!entries.length && Array.isArray(session.entries)) entries = session.entries;
      const firstUser = entries.find((e) => e && e.role === 'user' && (e.text || e.content));
      const firstAssistant = [...entries].reverse().find((e) => e && e.role === 'assistant' && (e.text || e.content));
      const excerpt = [firstUser, firstAssistant]
        .filter(Boolean)
        .map((e) => String(e.text || e.content).slice(0, 500))
        .join('\n');
      if (!excerpt) return;
      running.add(session.id);
      (async () => {
        try {
          const task =
            'En 3 à 8 mots, donne un titre court pour cette conversation (français, sans ponctuation ' +
            'finale, sans guillemets, pas de préfixe) :\n\n' + excerpt;
          const title = (await summarizeTitle(ctx, session, task)).replace(/^["']|["']$/g, '').trim();
          if (title) {
            session.title = title.slice(0, 80);
            session.titleAuto = false;
            session.updatedAt = new Date().toISOString();
            // P2.10b — saveSession META-ONLY (sans la clé entries) : en mode db un resync complet
            // écraserait les ajouts concurrents faits via appendEntry/upsertEntry
            const { entries: _entries, ...meta } = session;
            ctx.store.saveSession(meta);
            auditCall(ctx, 'autotitle', session.id, `len:${title.length}`); // jamais le titre dans l'audit
          }
        } finally {
          running.delete(session.id);
        }
      })().catch(() => {
        running.delete(session.id);
      });
    } catch { /* ignore */ }
  });
}
