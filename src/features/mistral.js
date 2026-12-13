/**
 * src/features/mistral.js — Bloc « features » de Skiron (addendum v3 §12.4).
 *
 * Agents managés Mistral (Studio Agents API beta), proxyés UNIQUEMENT vers config.mistral.base
 * (VIBECODEWEB_MISTRAL_API_BASE, défaut https://api.mistral.ai — surchargeable pour un mock de test) :
 *   - GET    /api/mistral/status            → { configured, base }
 *   - GET    /api/mistral/connectors        → proxy GET  {base}/v1/connectors      → { configured, connectors:[...] }
 *   - GET    /api/mistral/agents            → proxy GET  {base}/v1/agents          → { configured, agents:[{id:"ag_…",...}] }
 *   - POST   /api/mistral/agents            → body {name, description?, model, instructions?, connectorIds?, builtinTools?}
 *                                             tools = [...builtin→{type}, ...connectors→{type:"connector",connectorId}]
 *                                             → POST {base}/v1/agents → 201 { agent }
 *   - DELETE /api/mistral/agents/:id        → DELETE {base}/v1/agents/:id → { ok:true }
 *
 * Sans clé (MISTRAL_API_KEY / VIBECODEWEB_MISTRAL_API_KEY) : les GET renvoient configured:false,
 * les mutations lèvent 503 { error:"no_mistral_key" }. La clé n'est JAMAIS loggée ni incluse
 * dans une erreur. Appels en node:http/https uniquement (pas de fetch), timeout 120 s,
 * header Authorization: Bearer <clé>. Erreurs amont → même status + {error, message}.
 *
 * Pont « run » pour les sessions kind=mistral (créé par server.js via createMistralBridge et
 * exposé dans ctx.mistral) : POST /api/sessions/:id/messages → POST {base}/v1/agents/completions
 * { agent_id, messages:[transcript], stream:true } → parse SSE chat-completions
 * (data: {choices:[{delta:{content, role}, tool_calls?}]} puis [DONE]) → entrées normalisées
 * {type:"message", role, content:[{type:"text",text}]} (+ reasoning si présent) persistées via
 * store.upsertEntry (state.db = source unique, dédup par id) et broadcastées sur le hub SSE de la
 * session (§4.1), puis status done.
 * Un seul run actif par session (409), stop = destroy de la requête → status stopped.
 * F16/B13 — la fin d'un run émet aussi `onRunFinished(fn(session, state))` (même contrat que le
 * pont vibe, core/vibe.js), exposé sur l'objet pont : les consommateurs (ex. cron) finalisent
 * ainsi aussi les runs des sessions kind=mistral (avant : lastStatus restait bloqué à 'running').
 * P5.5 (audit ligne 335) — budgets : le budget effectif du run (resolveRunBudget, core/runopts.js :
 * job/explicite > platformBudgets[source] > v9.budgets) est résolu au startRun ; `max_tokens`
 * est posé dans la requête POST /v1/agents/completions quand un plafond de tokens est résolu
 * (> 0). L'API n'ayant pas d'équivalent de max_price, maxPrice est ignoré ici (documenté).
 *
 * Réutilise le kit de mcp.js (wrap, auditCall, sendJson, HttpError, RE_ID).
 * Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §12.4.
 */

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import {
  HttpError,
  RE_ID,
  wrap,
  auditCall,
  sendJson,
} from './mcp.js';
import { saveSessionMeta } from '../core/store.js'; // P2.res — copie locale supprimée : helper partagé (P2.2c, meta-only)
import { resolveRunBudget } from '../core/runopts.js'; // P5.5 — budget effectif du run (job > platformBudgets[source] > v9.budgets) ; aucun cycle (runopts n'atteint pas features/)

/* ================= Constantes ================= */

export const RE_AGENT_ID = /^ag_[A-Za-z0-9_-]+$/; // ids d'agents managés ^ag_…$ (§12.4)
export const BUILTIN_TOOLS = ['web_search', 'code_interpreter', 'image_generation'];
const API_TIMEOUT_MS = 120_000; // §12.4 — timeout 120 s
const MAX_CAPTURE = 512 * 1024;

/* ================= Config Mistral ================= */

export function mistralCfg(ctx) {
  const c = (ctx && ctx.config && ctx.config.mistral) || null;
  if (c && typeof c.base === 'string') {
    return { apiKey: typeof c.apiKey === 'string' ? c.apiKey : '', base: c.base };
  }
  // repli env (tests unitaires hors server.js)
  return {
    apiKey: process.env.MISTRAL_API_KEY || process.env.VIBECODEWEB_MISTRAL_API_KEY || '',
    base: (process.env.VIBECODEWEB_MISTRAL_API_BASE || 'https://api.mistral.ai').replace(/\/+$/, ''),
  };
}

const configured = (ctx) => Boolean(mistralCfg(ctx).apiKey);

/* ================= Client HTTP minimal (node:http/https, AUCUN fetch) ================= */

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readAll(res, limit = MAX_CAPTURE) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

/**
 * Requête HTTP(S) vers la base Mistral. Ne loggue jamais les headers (la clé y est).
 * Retourne { req, res } (flux), avec deadline absolue timeoutMs → req.destroy.
 */
function openRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = API_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch {
      reject(new HttpError(502, 'bad_base_url', `base API invalide: ${String(urlStr).slice(0, 120)}`));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new HttpError(502, 'bad_base_url', `protocole non supporté: ${u.protocol}`));
      return;
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => resolve({ req, res })
    );
    const timer = setTimeout(() => {
      try {
        req.destroy(new Error(`timeout API Mistral après ${Math.round(timeoutMs / 1000)} s`));
      } catch { /* ignore */ }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('close', () => clearTimeout(timer));
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    if (body != null) req.write(body);
    req.end();
  });
}

/** Appel JSON simple (routes proxy). Lève HttpError(503) sans clé. */
async function callApi(ctx, method, apiPath, payload) {
  const { apiKey, base } = mistralCfg(ctx);
  if (!apiKey) throw new HttpError(503, 'no_mistral_key', 'MISTRAL_API_KEY non configurée — agents managés Mistral indisponibles');
  const body = payload != null ? JSON.stringify(payload) : null;
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
  if (body != null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  let reqRes;
  try {
    reqRes = await openRequest(`${base}${apiPath}`, { method, headers, body, timeoutMs: API_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'upstream_unreachable', `API Mistral injoignable: ${String(err && err.message || err).slice(0, 160)}`);
  }
  const text = await readAll(reqRes.res);
  return { status: reqRes.res.statusCode || 0, body: text };
}

/** Erreur amont → même status + {error, message}, sans jamais fuiter la clé. */
function upstreamHttpError(status, bodyText) {
  const parsed = safeJson(bodyText);
  let code = 'upstream_error';
  let message = '';
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.error === 'string') code = parsed.error;
    else if (parsed.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.code === 'string') code = parsed.error.code;
      else if (typeof parsed.error.type === 'string') code = parsed.error.type;
      if (typeof parsed.error.message === 'string') message = parsed.error.message;
    }
    if (!message && typeof parsed.message === 'string') message = parsed.message;
  }
  if (!message) message = String(bodyText || '').slice(0, 200) || `HTTP ${status}`;
  const st = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502;
  return new HttpError(st, String(code).slice(0, 64), String(message).slice(0, 300));
}

/* ================= Pont run (sessions kind=mistral) ================= */

/** Transcript {role, content} reconstruit depuis session.entries (role user/assistant). */
export function buildTranscript(session) {
  const out = [];
  for (const e of (session && session.entries) || []) {
    if (!e || e.type !== 'message' || !e.role) continue;
    let text = '';
    if (typeof e.text === 'string') text = e.text;
    else if (typeof e.content === 'string') text = e.content;
    else if (Array.isArray(e.content)) {
      text = e.content
        .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('');
    }
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.role === e.role) last.content += text; // fusion des deltas même rôle
    else out.push({ role: String(e.role), content: text });
  }
  return out;
}

export function createMistralBridge({ config, store, logger, sse, audit }) {
  const runs = new Map(); // runId -> { runId, sessionId, stopRequested, req, ip }
  // F16/B13 — hooks de fin de run, même contrat que le pont vibe (core/vibe.js) :
  // onRunFinished(fn(session, state)) ; émis dans finish() (state = done|error|stopped), pour que
  // les consommateurs (ex. cron) finalisent aussi les runs des sessions kind=mistral.
  const hooks = [];
  const emit = (session, state) => {
    for (const h of hooks) {
      try { h(session, state); } catch (e) {
        if (logger) logger.warn('hook runFinished (mistral):', String((e && e.message) || e).slice(0, 150));
      }
    }
  };

  const isConfigured = () => Boolean(config.mistral && config.mistral.apiKey);
  const hasActiveRun = (session) => Boolean(session && session.activeRunId && runs.has(session.activeRunId));

  // P2.10b — persiste une entry via le store (state.db = source unique) : upsertEntry = UNE
  // transaction, dédup par entry.id (update in place, seq conservé) ; le cache d'identité du store
  // reflète l'écriture (l'objet session canonique est mis à jour aussi).
  function pushEntry(session, runId, entry) {
    entry.id = entry.id || crypto.randomUUID();
    entry.sessionId = session.id;
    entry.turnId = runId;
    store.upsertEntry(session.id, entry, { runId });
    if (Array.isArray(session.entries) && !session.entries.includes(entry)) session.entries.push(entry); // vue locale si hors cache
    if (sse) sse.broadcast(session.id, 'entry', entry);
  }

  /* ---------- P2.res — persistance différée (debounce) du streaming ----------
   * Même contrat que le pont ACP (P2.6, src/core/vibe-acp.js) : chaque delta SSE met à jour
   * l'entrée EN MÉMOIRE + broadcast SSE immédiatement, mais l'écriture en base est DIFFÉRÉE.
   * store.upsertEntry sur l'entrée cumulée (id stable) déclenche le trigger FTS5 entries_au
   * (delete + insert de tout le texte de l'entrée, qui CROÎT à chaque delta) : persister à
   * chaque delta est O(n²) en réindexation FTS. Les entrées sont donc empilées dans un
   * pending par session (dédup par id, dernier gagne) et écrites via store.upsertEntry à
   * chaque flush — un flush par session toutes les FLUSH_MS ms, plus un flush final garanti
   * dans finish(). Conséquence crash : au plus ~FLUSH_MS de texte streamé perdu. */
  const FLUSH_MS = 1000;
  const pendings = new Map(); // sessionId -> { dirty: Map(key -> { entry, runId }), timer, seq, session }

  function pendingFor(session) {
    const id = String(session.id);
    let p = pendings.get(id);
    if (!p) {
      p = { dirty: new Map(), timer: null, seq: 0, session };
      pendings.set(id, p);
    }
    p.session = session; // objet le plus récent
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

  // Flush d'une session : toutes les entrées pendantes → store.upsertEntry (une tx par entrée,
  // dédup par id). Appelé par le timer (toutes les FLUSH_MS ms) et par finish() (flush final).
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
        if (logger) logger.warn('flush entrée mistral échoué (' + id + '):', String((e && e.message) || e).slice(0, 200));
      }
    }
    if (p.dirty.size === 0 && !p.timer) pendings.delete(id);
  }

  function finish(run, state, errMsg) {
    runs.delete(run.runId);
    // P2.res — flush final garanti : les entrées streamées encore pendantes partent en base
    // AVANT la mise à jour de meta (fin normale, stop, erreur…)
    flushSession(run.sessionId);
    const session = store.getSession(run.sessionId);
    if (session) {
      session.activeRunId = null;
      session.updatedAt = new Date().toISOString();
      saveSessionMeta(store, session); // P2.res — helper importé de store.js (meta-only)
    }
    if (sse) {
      sse.broadcast(run.sessionId, 'status', { runId: run.runId, state, ...(errMsg ? { message: errMsg } : {}) });
      if (state === 'error' && errMsg) sse.broadcast(run.sessionId, 'error', { runId: run.runId, message: errMsg });
    }
    if (audit) audit(run.ip, 'run.finish', `${run.sessionId}/${run.runId}`, state);
    if (logger) {
      if (state === 'error') logger.warn('run mistral terminé en erreur', run.runId, String(errMsg || '').slice(0, 200));
      else logger.info('run mistral terminé', run.runId, 'state=', state);
    }
    // F16/B13 — hook de fin de run (même contrat que le pont vibe) : émis APRÈS la persistance
    // de meta, avec la session canonique (null si supprimée entre-temps → les hooks gardent)
    emit(session || null, state);
  }

  /** Parse le flux SSE chat-completions → entrées normalisées poussées + broadcastées. */
  function parseSseStream(res, session, runId) {
    return new Promise((resolve, reject) => {
      let buf = '';
      let dataLines = [];
      let settled = false;
      const fail = (e) => {
        if (!settled) {
          settled = true;
          reject(e);
        }
      };
      // Accumulation des deltas dans UNE entrée par run (id stable) → broadcast de l'entrée
      // mise à jour ; le front fusionne par id (state.msgEls). Évite N bulles par réponse.
      let assistantEntry = null;
      let reasoningEntry = null;
      const appendAssistant = (text) => {
        if (!assistantEntry) {
          assistantEntry = {
            id: `msg-${runId}`,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            sessionId: session.id,
            turnId: runId,
          };
        }
        assistantEntry.content[0].text += text;
        // P2.res — persisté au prochain flush (markEntry, debounce 1 s + flush final dans
        // finish()) : un upsertEntry par delta serait une réindexation FTS O(n²) (le texte de
        // l'entrée croît à chaque chunk). Un kill -9 ne perd qu'au plus ~1 s de texte.
        markEntry(session, assistantEntry, runId);
        if (Array.isArray(session.entries) && !session.entries.includes(assistantEntry)) session.entries.push(assistantEntry);
        if (sse) sse.broadcast(session.id, 'entry', assistantEntry);
      };
      const appendReasoning = (text) => {
        if (!reasoningEntry) {
          reasoningEntry = { id: `reasoning-${runId}`, type: 'reasoning', role: 'assistant', text: '', sessionId: session.id, turnId: runId };
        }
        reasoningEntry.text += text;
        markEntry(session, reasoningEntry, runId); // P2.res — flush différé (debounce), comme appendAssistant
        if (Array.isArray(session.entries) && !session.entries.includes(reasoningEntry)) session.entries.push(reasoningEntry);
        if (sse) sse.broadcast(session.id, 'entry', reasoningEntry);
      };
      const dispatch = () => {
        if (!dataLines.length) return;
        const data = dataLines.join('\n');
        dataLines = [];
        if (data === '[DONE]') {
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        const obj = safeJson(data);
        if (!obj || !Array.isArray(obj.choices)) return;
        for (const ch of obj.choices) {
          const delta = ch && ch.delta ? ch.delta : null;
          if (!delta) continue;
          if (typeof delta.content === 'string' && delta.content) {
            appendAssistant(delta.content);
          } else if (Array.isArray(delta.content) && delta.content.length) {
            const text = delta.content
              .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
              .map((c) => c.text)
              .join('');
            if (text) appendAssistant(text);
          }
          if (typeof delta.reasoning === 'string' && delta.reasoning) {
            appendReasoning(delta.reasoning);
          }
        }
      };
      res.on('data', (chunk) => {
        if (settled) return;
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          if (line === '') {
            dispatch();
            continue;
          }
          if (line.startsWith(':')) continue; // commentaire / heartbeat
          const c = line.indexOf(':');
          const field = c === -1 ? line : line.slice(0, c);
          let value = c === -1 ? '' : line.slice(c + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'data') dataLines.push(value);
        }
      });
      res.on('end', () => {
        if (buf.trim()) {
          // dernière ligne sans \n final
          const line = buf.trim();
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        dispatch();
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('flux SSE interrompu')));
    });
  }

  /**
   * Démarre un run mistral sur une session kind=mistral (sync, retourne runId).
   * Lève HttpError 503 no_mistral_key sans clé ; err.code='conflict' si run actif.
   */
  function startRun(session, text, opts = {}) {
    if (!isConfigured()) {
      throw new HttpError(503, 'no_mistral_key', 'MISTRAL_API_KEY non configurée — les sessions kind=mistral sont indisponibles');
    }
    if (hasActiveRun(session)) {
      const e = new Error('un run est déjà actif sur cette session');
      e.code = 'conflict';
      throw e;
    }
    const runId = crypto.randomUUID();
    const run = { runId, sessionId: session.id, stopRequested: false, req: null, ip: opts.ip || '-' };
    runs.set(runId, run);
    session.activeRunId = runId;
    session.updatedAt = new Date().toISOString();
    saveSessionMeta(store, session); // P2.10b — meta-only (les entries sont persistées via upsertEntry/flush)

    // transcript depuis les entrées existantes (lu VIA LE STORE) + nouveau message user
    const prevEntries = typeof store.getEntries === 'function' ? store.getEntries(session.id) : (session.entries || []);
    const messages = buildTranscript({ ...session, entries: prevEntries });
    messages.push({ role: 'user', content: text });

    // entrée user normalisée, poussée + broadcastée
    pushEntry(session, runId, { type: 'message', role: 'user', content: [{ type: 'text', text }] });

    const { apiKey, base } = config.mistral;
    // P5.5 — budget effectif du run (résolu comme les ponts vibe : explicite/job
    // opts.maxPrice/maxTokens, ex. job cron > platformBudgets[kind de source] > v9.budgets
    // global ; 0 = pas de budget). L'API Agents completions accepte `max_tokens` dans la
    // requête → posé quand un plafond de tokens est résolu (> 0). PAS d'équivalent de
    // max_price (plafond de coût en $) côté API → maxPrice IGNORÉ ici (documenté) ; pas
    // d'arrêt serveur sur usage non plus (le stream SSE chat-completions n'expose pas de
    // total_cost exploitable) — le plafond de tokens est appliqué par l'API elle-même.
    const runBudget = resolveRunBudget({
      session,
      settings: typeof store.getSettings === 'function' ? store.getSettings() : {},
      source: session.gateway || session.source || 'web',
      gateway: opts.gateway,
      budget: { maxPrice: opts.maxPrice, maxTokens: opts.maxTokens },
    });
    const payloadObj = { agent_id: session.mistralAgentId, messages, stream: true };
    if (runBudget.maxTokens != null && runBudget.maxTokens > 0) {
      payloadObj.max_tokens = Math.trunc(runBudget.maxTokens);
    }
    const payload = JSON.stringify(payloadObj);

    void (async () => {
      let state = 'done';
      let errMsg = null;
      try {
        const { req, res } = await openRequest(`${base}/v1/agents/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: payload,
          timeoutMs: API_TIMEOUT_MS,
        });
        run.req = req;
        if (run.stopRequested) {
          state = 'stopped';
          try { req.destroy(); } catch { /* ignore */ }
          return; // finish() émet status stopped
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const errBody = await readAll(res);
          const ue = upstreamHttpError(res.statusCode, errBody);
          const e = new Error(ue.message);
          e.upstream = { status: ue.status, code: ue.code, message: ue.message };
          throw e;
        }
        const ct = String(res.headers['content-type'] || '');
        if (ct.includes('text/event-stream')) {
          await parseSseStream(res, session, runId);
        } else {
          // repli non-stream : réponse JSON chat-completion classique
          const bodyText = await readAll(res);
          const parsed = safeJson(bodyText);
          const msg = parsed && Array.isArray(parsed.choices) && parsed.choices[0] ? parsed.choices[0].message : null;
          if (msg) {
            if (typeof msg.content === 'string' && msg.content) {
              pushEntry(session, runId, { type: 'message', role: msg.role || 'assistant', content: [{ type: 'text', text: msg.content }] });
            } else if (Array.isArray(msg.content)) {
              pushEntry(session, runId, { type: 'message', role: msg.role || 'assistant', content: msg.content.map((c) => ({ ...c })) });
            }
            if (typeof msg.reasoning === 'string' && msg.reasoning) {
              pushEntry(session, runId, { type: 'reasoning', role: 'assistant', text: msg.reasoning });
            }
          }
        }
      } catch (err) {
        if (run.stopRequested) state = 'stopped';
        else {
          state = 'error';
          errMsg = err && err.upstream ? err.upstream.message : String((err && err.message) || err).slice(0, 300);
        }
      } finally {
        finish(run, state, errMsg);
      }
    })();

    return runId;
  }

  /** stop : flag + destroy de la requête en cours → status stopped. */
  function stopSession(session) {
    if (!hasActiveRun(session)) return false;
    const run = runs.get(session.activeRunId);
    run.stopRequested = true;
    try {
      if (run.req) run.req.destroy();
    } catch { /* ignore */ }
    return true;
  }

  /** Completion non-stream (membres d'équipe kind=mistral) → { text, raw }. */
  async function complete(agentId, messages) {
    if (!isConfigured()) {
      throw new HttpError(503, 'no_mistral_key', 'MISTRAL_API_KEY non configurée — membres d\'équipe mistral indisponibles');
    }
    if (typeof agentId !== 'string' || !RE_AGENT_ID.test(agentId)) {
      throw new HttpError(400, 'bad_request', 'agentId invalide (attendu ^ag_[A-Za-z0-9_-]+$)');
    }
    const { apiKey, base } = config.mistral;
    const body = JSON.stringify({ agent_id: agentId, messages, stream: false });
    let reqRes;
    try {
      reqRes = await openRequest(`${base}/v1/agents/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        timeoutMs: API_TIMEOUT_MS,
      });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'upstream_unreachable', `API Mistral injoignable: ${String(err && err.message || err).slice(0, 160)}`);
    }
    const text = await readAll(reqRes.res);
    if (reqRes.res.statusCode < 200 || reqRes.res.statusCode >= 300) throw upstreamHttpError(reqRes.res.statusCode, text);
    const parsed = safeJson(text);
    const msg = parsed && Array.isArray(parsed.choices) && parsed.choices[0] ? parsed.choices[0].message : null;
    let out = '';
    if (msg) {
      if (typeof msg.content === 'string') out = msg.content;
      else if (Array.isArray(msg.content)) {
        out = msg.content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
      }
    }
    return { text: out, raw: parsed };
  }

  return {
    configured: isConfigured,
    hasActiveRun,
    startRun,
    stopSession,
    complete,
    // F16/B13 — même interface que le pont vibe : onRunFinished(fn(session, state))
    onRunFinished(fn) {
      if (typeof fn === 'function') hooks.push(fn);
    },
  };
}

/* ================= Validation POST /api/mistral/agents ================= */

export function validateAgentPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  const out = {};
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 200) {
    throw new HttpError(400, 'bad_request', 'name requis (chaîne non vide, <= 200 car.)');
  }
  out.name = body.name.trim();
  if (typeof body.model !== 'string' || !body.model.trim() || body.model.trim().length > 200) {
    throw new HttpError(400, 'bad_request', 'model requis (chaîne non vide, ex "mistral-large-latest")');
  }
  out.model = body.model.trim();
  for (const k of ['description', 'instructions']) {
    if (body[k] !== undefined && body[k] !== null) {
      if (typeof body[k] !== 'string' || body[k].length > 20000) {
        throw new HttpError(400, 'bad_request', `${k} doit être une chaîne (<= 20000 car.)`);
      }
      out[k] = body[k];
    }
  }
  let connectorIds = [];
  if (body.connectorIds !== undefined && body.connectorIds !== null) {
    if (!Array.isArray(body.connectorIds) || body.connectorIds.some((x) => typeof x !== 'string' || !RE_ID.test(x))) {
      throw new HttpError(400, 'bad_request', `connectorIds doit être un tableau d'id valides (^[A-Za-z0-9_-]{1,64}$)`);
    }
    connectorIds = [...new Set(body.connectorIds)];
  }
  let builtinTools = [];
  if (body.builtinTools !== undefined && body.builtinTools !== null) {
    if (!Array.isArray(body.builtinTools) || body.builtinTools.some((t) => !BUILTIN_TOOLS.includes(t))) {
      throw new HttpError(400, 'bad_request', `builtinTools invalide (attendu parmi ${BUILTIN_TOOLS.join(' | ')})`);
    }
    builtinTools = [...new Set(body.builtinTools)];
  }
  out.tools = [
    ...builtinTools.map((t) => ({ type: t })),
    ...connectorIds.map((id) => ({ type: 'connector', connectorId: id })),
  ];
  return out;
}

/* ================= Routes ================= */

export function register(ctx) {
  const { app } = ctx;

  // GET /api/mistral/status → { configured, base } (toujours 200, jamais la clé)
  app.get('/api/mistral/status', wrap(ctx, 'GET', '/api/mistral/status', async (c) => {
    const { res, ip } = c;
    const { apiKey, base } = mistralCfg(ctx);
    auditCall(ctx, ip, 'mistral.status', '-', 'ok');
    sendJson(res, 200, { configured: Boolean(apiKey), base });
  }));

  // GET /api/mistral/connectors → proxy GET {base}/v1/connectors
  app.get('/api/mistral/connectors', wrap(ctx, 'GET', '/api/mistral/connectors', async (c) => {
    const { res, ip } = c;
    const { apiKey } = mistralCfg(ctx);
    if (!apiKey) {
      auditCall(ctx, ip, 'mistral.connectors', '-', 'no_key');
      sendJson(res, 200, { configured: false, connectors: [] });
      return;
    }
    const r = await callApi(ctx, 'GET', '/v1/connectors');
    if (r.status < 200 || r.status >= 300) {
      auditCall(ctx, ip, 'mistral.connectors', '-', `error:${r.status}`);
      throw upstreamHttpError(r.status, r.body);
    }
    const parsed = safeJson(r.body) || {};
    const connectors = Array.isArray(parsed.connectors) ? parsed.connectors : Array.isArray(parsed.data) ? parsed.data : [];
    auditCall(ctx, ip, 'mistral.connectors', `${connectors.length}`, 'ok');
    sendJson(res, 200, { configured: true, connectors });
  }));

  // GET /api/mistral/agents → proxy GET {base}/v1/agents → { agents:[...] }
  app.get('/api/mistral/agents', wrap(ctx, 'GET', '/api/mistral/agents', async (c) => {
    const { res, ip } = c;
    const { apiKey } = mistralCfg(ctx);
    if (!apiKey) {
      auditCall(ctx, ip, 'mistral.agents.list', '-', 'no_key');
      sendJson(res, 200, { configured: false, agents: [] });
      return;
    }
    const r = await callApi(ctx, 'GET', '/v1/agents');
    if (r.status < 200 || r.status >= 300) {
      auditCall(ctx, ip, 'mistral.agents.list', '-', `error:${r.status}`);
      throw upstreamHttpError(r.status, r.body);
    }
    const parsed = safeJson(r.body) || {};
    const agents = Array.isArray(parsed.agents) ? parsed.agents : Array.isArray(parsed.data) ? parsed.data : [];
    auditCall(ctx, ip, 'mistral.agents.list', `${agents.length}`, 'ok');
    sendJson(res, 200, { configured: true, agents });
  }));

  // POST /api/mistral/agents → 201 { agent }
  app.post('/api/mistral/agents', wrap(ctx, 'POST', '/api/mistral/agents', async (c) => {
    const { res, body, ip } = c;
    const { apiKey } = mistralCfg(ctx);
    if (!apiKey) {
      auditCall(ctx, ip, 'mistral.agents.create', '-', 'no_key');
      throw new HttpError(503, 'no_mistral_key', 'MISTRAL_API_KEY non configurée — création d\'agent managé indisponible');
    }
    const payload = validateAgentPayload(body); // 400 si invalide
    const r = await callApi(ctx, 'POST', '/v1/agents', payload);
    if (r.status < 200 || r.status >= 300) {
      auditCall(ctx, ip, 'mistral.agents.create', payload.name, `error:${r.status}`);
      throw upstreamHttpError(r.status, r.body);
    }
    const agent = safeJson(r.body) || {};
    auditCall(ctx, ip, 'mistral.agents.create', String(agent.id || payload.name), 'ok');
    sendJson(res, r.status, { configured: true, agent });
  }));

  // DELETE /api/mistral/agents/:id → { ok:true }
  app.delete('/api/mistral/agents/:id', wrap(ctx, 'DELETE', '/api/mistral/agents/:id', async (c) => {
    const { res, params, ip } = c;
    const id = params.id;
    if (typeof id !== 'string' || !RE_ID.test(id)) {
      throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    }
    const { apiKey } = mistralCfg(ctx);
    if (!apiKey) {
      auditCall(ctx, ip, 'mistral.agents.delete', id, 'no_key');
      throw new HttpError(503, 'no_mistral_key', 'MISTRAL_API_KEY non configurée — suppression d\'agent managé indisponible');
    }
    const r = await callApi(ctx, 'DELETE', `/v1/agents/${encodeURIComponent(id)}`);
    if (r.status < 200 || r.status >= 300) {
      auditCall(ctx, ip, 'mistral.agents.delete', id, `error:${r.status}`);
      throw upstreamHttpError(r.status, r.body);
    }
    auditCall(ctx, ip, 'mistral.agents.delete', id, 'ok');
    sendJson(res, 200, { ok: true });
  }));
}

export const __test = {
  mistralCfg,
  buildTranscript,
  validateAgentPayload,
  upstreamHttpError,
  RE_AGENT_ID,
  BUILTIN_TOOLS,
};
