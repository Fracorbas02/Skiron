#!/usr/bin/env node
/**
 * bin/vcw.js — CLI terminal de Skiron (façon « hermes » CLI), zéro dépendance, Node >= 20.
 *
 * Parle à l'API HTTP du serveur Skiron (qui pilote lui-même le backend vibe CLI) :
 *   VIBECODEWEB_URL    défaut http://127.0.0.1:8787
 *   VIBECODEWEB_TOKEN  requis (Bearer) — jamais affiché ni loggué
 *
 * Commandes :
 *   vcw health
 *   vcw sessions [--json]                       liste des sessions (sans entries)
 *   vcw sessions search <q...> [--json]        recherche plein texte
 *   vcw sessions read <id> [--entries N] [--json]
 *   vcw sessions export <id> <fichier> [--md]  export JSON (défaut) ou markdown
 *   vcw sessions fork <id> [--title <titre>] [--json]   fork (nouvelle session, transcript copié)
 *   vcw run <texte...> [--agent A] [--model M] [--workdir W] [--json]
 *                                               nouvelle session + message + streaming SSE jusqu'à la fin du run
 *   vcw cron list [--json] | show <id> | add <nom> <prompt...> (--every <sec> | --cron "expr") [--json]
 *            | run <id> | toggle <id> | rm <id>
 *   vcw kanban list [--status S] [--json] | next [--json] | add <titre...> | claim <id> <assignee>
 *              | move <id> <status> [note...] | read <id> [--json]
 *   vcw skills list [--json] | read <nom> [--json] | sync <url>
 *   vcw gateway status [--json]
 *   vcw gateway send <platform> <chatId> <texte...>   push direct vers une room (sans run, v8 §32)
 *   vcw gateway chats <platform> [--json] | link <platform> <chatId> [sessionId] [--label X]
 *              | unlink <platform> <chatId> | on|off <platform> | test <platform> <chatId> <texte...>
 *   vcw backup export <fichier>
 *
 * Sortie lisible par défaut, `--json` = JSON brut. Exit 0 OK, 2 usage/token, 1 erreur API.
 */

import fs from 'node:fs';
import path from 'node:path';

// P2.2b — umask restrictif posé AU PREMIER OCTET du process : tout fichier créé ensuite par la
// CLI (exports de transcripts, cache…) naît au plus en 0600/0700, même si l'umask système est
// permissif. La CLI manipule le token Bearer et exporte des conversations : la fenêtre de perms
// entre la création d'un fichier et son chmod est éliminée (idem -wal/-shm côté pont MCP).
process.umask(0o077);

const args = process.argv.slice(2);
const BASE = String(process.env.VIBECODEWEB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = String(process.env.VIBECODEWEB_TOKEN || '');

// M11 — http en clair autorisé UNIQUEMENT en loopback (le token Bearer partirait sinon
// en clair sur le réseau) : hors loopback, https est requis → refus explicite.
{
  let baseUrl;
  try {
    baseUrl = new URL(BASE);
  } catch {
    console.error('vcw: VIBECODEWEB_URL invalide (URL illisible).');
    process.exit(2);
  }
  if (baseUrl.protocol === 'http:') {
    const host = baseUrl.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase(); // [::1] → ::1
    const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    if (!loopback) {
      console.error(`vcw: VIBECODEWEB_URL en http:// avec hôte non loopback (« ${host} ») — https requis hors loopback. Refus.`);
      process.exit(2);
    }
  }
}

const JSON_FLAG = args.includes('--json');
const cleanArgs = args.filter((a) => a !== '--json');

function usage() {
  console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 24).join('\n').replace(/^ \* ?/gm, ''));
  process.exit(2);
}

if (!TOKEN) {
  console.error('vcw: VIBECODEWEB_TOKEN requis (variable d\'env).');
  process.exit(2);
}

async function api(method, p, body) {
  const headers = { Accept: 'application/json', Authorization: `Bearer ${TOKEN}` };
  // I5 — jamais de fetch sans timeout : 30 s max, sinon la CLI resterait bloquée indéfiniment
  const init = { method, headers, signal: AbortSignal.timeout(30_000) };
  if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb'; // anti-CSRF (contrat §4), même sans body (DELETE)
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(BASE + p, init);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* pièce jointe ou texte */ }
  if (!r.ok) {
    const code = json && json.error ? json.error : `HTTP ${r.status}`;
    const msg = json && json.message ? json.message : text.slice(0, 200);
    const e = new Error(`${code}: ${msg}`);
    e.status = r.status;
    throw e;
  }
  return { json, text, headers: r.headers };
}

function out(data) {
  if (JSON_FLAG) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (typeof data === 'string') console.log(data);
  else console.log(JSON.stringify(data, null, 2));
}

const fmtDate = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 19) : '-');

/* ---------- sessions ---------- */

async function cmdSessions(rest) {
  const sub = rest[0] || 'list';
  if (sub === 'list') {
    const { json } = await api('GET', '/api/sessions');
    if (JSON_FLAG) return out(json.sessions);
    for (const s of json.sessions) {
      console.log(`${s.id}  ${fmtDate(s.updatedAt)}  ${s.title || '(sans titre)'}  [${s.kind || 'vibe'}${s.profile ? ', profil ' + s.profile : ''}${s.gateway ? ', gw ' + s.gateway : ''}]`);
    }
    return;
  }
  if (sub === 'search') {
    const q = rest.slice(1).join(' ').trim();
    if (!q) throw new Error('usage: vcw sessions search <q...>');
    const { json } = await api('GET', `/api/sessions/search?q=${encodeURIComponent(q)}`);
    if (JSON_FLAG) return out(json);
    console.log(`${json.hits.length} occurrence(s) de « ${json.q} » dans ${json.totalSessions} session(s) :`);
    for (const h of json.hits) console.log(`- ${h.sessionId} ${h.title || ''} : ${h.snippet.replace(/\s+/g, ' ').slice(0, 160)}`);
    return;
  }
  if (sub === 'read') {
    const id = rest[1];
    if (!id) throw new Error('usage: vcw sessions read <id> [--entries N]');
    let entries = 200;
    const ei = rest.indexOf('--entries');
    if (ei >= 0 && rest[ei + 1]) entries = Number.parseInt(rest[ei + 1], 10);
    const { json } = await api('GET', `/api/sessions/${encodeURIComponent(id)}`);
    if (JSON_FLAG) return out(json.session);
    const s = json.session;
    console.log(`# ${s.title || '(sans titre)'} — ${s.id}`);
    console.log(`kind=${s.kind || 'vibe'} profil=${s.profile || '-'} agent=${s.agent || '-'} modèle=${s.model || '-'} workdir=${s.workdir} gw=${s.gateway || '-'}`);
    console.log(`créée ${fmtDate(s.createdAt)} — mise à jour ${fmtDate(s.updatedAt)} — ${s.entries.length} entrée(s)`);
    for (const e of s.entries.slice(-entries)) {
      const role = e.role || e.type || 'entry';
      const text = typeof e.text === 'string' ? e.text : typeof e.content === 'string' ? e.content : '';
      if (text) console.log(`\n[${role}] ${text}`);
    }
    return;
  }
  if (sub === 'export') {
    const id = rest[1];
    const file = rest[2];
    if (!id || !file) throw new Error('usage: vcw sessions export <id> <fichier> [--md]');
    const format = rest.includes('--md') ? 'md' : 'json';
    const r = await fetch(`${BASE}/api/sessions/${encodeURIComponent(id)}/export?format=${format}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(30_000), // I5
    });
    if (!r.ok) throw new Error(`export: HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    // M10 — un export contient le transcript complet : écrit en 0600, resserré si le fichier existait
    const dest = path.resolve(file);
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    fs.chmodSync(dest, 0o600);
    console.log(`exporté vers ${dest} (${buf.length} octets, format ${format})`);
    return;
  }
  if (sub === 'fork') {
    // v8 §31 — fork d'une session (façon Hermes) : nouvelle session, transcript copié
    const id = rest[1];
    if (!id) throw new Error('usage: vcw sessions fork <id> [--title <titre>] [--json]');
    const body = {};
    const ti = rest.indexOf('--title');
    if (ti >= 0 && rest[ti + 1]) body.title = rest[ti + 1];
    const { json } = await api('POST', `/api/sessions/${encodeURIComponent(id)}/fork`, body); // lève déjà si HTTP != 2xx
    if (JSON_FLAG) return out(json.session);
    console.log(`fork créé : ${json.session.id}  ${json.session.title || '(sans titre)'}  (${json.session.entries.length} entrée(s) copiée(s))`);
    return;
  }
  throw new Error(`sous-commande sessions inconnue: ${sub}`);
}

/* ---------- run : nouvelle session + message + streaming SSE ---------- */

async function cmdRun(rest) {
  const text = rest.join(' ').trim();
  if (!text) throw new Error('usage: vcw run <texte...>');
  const opt = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const body = { title: null };
  if (opt('--agent')) body.agent = opt('--agent');
  if (opt('--model')) body.model = opt('--model');
  if (opt('--workdir')) body.workdir = opt('--workdir');
  const s = await api('POST', '/api/sessions', body);
  const sid = s.json.session.id;
  const m = await api('POST', `/api/sessions/${sid}/messages`, { text });
  const runId = m.json.runId;
  if (JSON_FLAG) {
    out({ sessionId: sid, runId });
  } else {
    console.error(`session ${sid} — run ${runId}…`);
  }
  // streaming SSE jusqu'à la fin du run — timeout LONG (10 min) : un run peut durer bien plus
  // que 30 s, le 30 s d'I5 ne s'applique qu'aux requêtes courtes, pas au stream
  const r = await fetch(`${BASE}/api/sessions/${sid}/stream`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(600_000),
  });
  if (!r.ok || !r.body) throw new Error(`stream: HTTP ${r.status}`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let lastAssistant = '';
  let done = false;
  while (!done) {
    const { value, done: d } = await reader.read();
    if (d) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const rawEvent = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      let data = '';
      for (const line of rawEvent.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (event === 'entry') {
        try {
          const e = JSON.parse(data);
          if (e && e.role === 'assistant' && typeof e.text === 'string' && e.text) lastAssistant = e.text;
        } catch { /* ignore */ }
      } else if (event === 'status') {
        try {
          const st = JSON.parse(data);
          if (st.state === 'done' || st.state === 'error' || st.state === 'stopped') done = true;
        } catch { /* ignore */ }
      }
    }
  }
  // ferme le stream SSE (sinon la socket ouverte bloque la sortie du process)
  try { await reader.cancel(); } catch { /* ignore */ }
  if (JSON_FLAG) out({ sessionId: sid, runId, answer: lastAssistant });
  else console.log(lastAssistant || '(pas de réponse textuelle)');
}

/* ---------- cron ---------- */

async function cmdCron(rest) {
  const sub = rest[0] || 'list';
  if (sub === 'list') {
    const { json } = await api('GET', '/api/cron');
    if (JSON_FLAG) return out(json.jobs);
    for (const j of json.jobs) {
      const sched = j.schedule.kind === 'interval' ? `toutes les ${j.schedule.everySec}s` : `cron « ${j.schedule.expr} »`;
      console.log(`${j.id}  ${j.enabled ? 'ON ' : 'OFF'}  ${j.name}  ${sched}  next=${j.nextRunAtIso || '-'}  runs=${j.runCount || 0}${j.lastStatus ? '  dernier=' + j.lastStatus : ''}`);
    }
    return;
  }
  if (sub === 'show') {
    const { json } = await api('GET', `/api/cron/${encodeURIComponent(rest[1])}`);
    return out(JSON_FLAG ? json.job : `${json.job.name}\n${JSON.stringify(json.job, null, 2)}`);
  }
  if (sub === 'add') {
    const name = rest[1];
    const everyI = rest.indexOf('--every');
    const cronI = rest.indexOf('--cron');
    if (!name) throw new Error('usage: vcw cron add <nom> <prompt...> (--every <sec> | --cron "expr")');
    // reconstruit le prompt sans les flags --every/--cron
    const parts = rest.slice(2);
    const keep = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '--every' || parts[i] === '--cron') { i++; continue; }
      keep.push(parts[i]);
    }
    const prompt = keep.join(' ').trim();
    if (!prompt) throw new Error('prompt requis');
    let schedule;
    if (everyI >= 0) schedule = { kind: 'interval', everySec: Number.parseInt(rest[everyI + 1], 10) };
    else if (cronI >= 0) schedule = { kind: 'cron', expr: rest[cronI + 1] };
    else throw new Error('--every <sec> ou --cron "expr" requis');
    const { json } = await api('POST', '/api/cron', { name, prompt, schedule });
    if (JSON_FLAG) return out(json.job);
    console.log(`job créé: ${json.job.id} (${json.job.name})`);
    return;
  }
  if (sub === 'run' || sub === 'toggle' || sub === 'rm') {
    const id = rest[1];
    if (!id) throw new Error(`usage: vcw cron ${sub} <id>`);
    if (sub === 'rm') {
      await api('DELETE', `/api/cron/${encodeURIComponent(id)}`);
      console.log('job supprimé');
      return;
    }
    const { json } = await api('POST', `/api/cron/${encodeURIComponent(id)}/${sub === 'run' ? 'run' : 'toggle'}`, sub === 'toggle' ? {} : {});
    if (JSON_FLAG) return out(sub === 'run' ? json : json.job);
    console.log(sub === 'run' ? `run lancé: ${json.runId} (session ${json.sessionId})` : `job ${json.job.enabled ? 'activé' : 'désactivé'}`);
    return;
  }
  throw new Error(`sous-commande cron inconnue: ${sub}`);
}

/* ---------- kanban ---------- */

async function cmdKanban(rest) {
  const sub = rest[0] || 'list';
  if (sub === 'list') {
    const si = rest.indexOf('--status');
    const q = si >= 0 ? `?status=${encodeURIComponent(rest[si + 1])}` : '';
    const { json } = await api('GET', `/api/kanban/tasks${q}`);
    if (JSON_FLAG) return out(json.tasks);
    for (const t of json.tasks) console.log(`${t.status.padEnd(12)} ${t.id}  ${t.title}${t.assignee ? '  → ' + t.assignee : ''}`);
    return;
  }
  if (sub === 'next') {
    const { json } = await api('GET', '/api/kanban/tasks?status=todo');
    if (!json.tasks.length) {
      if (JSON_FLAG) return out(null);
      console.log('aucune tâche todo');
      return;
    }
    json.tasks.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const t = json.tasks[0];
    if (JSON_FLAG) return out(t);
    console.log(`${t.id}  ${t.title}\n${t.description || ''}`);
    return;
  }
  if (sub === 'add') {
    const title = rest.slice(1).join(' ').trim();
    if (!title) throw new Error('usage: vcw kanban add <titre...>');
    const { json } = await api('POST', '/api/kanban/tasks', { title });
    if (JSON_FLAG) return out(json.task);
    console.log(`tâche créée: ${json.task.id} (${json.task.title})`);
    return;
  }
  if (sub === 'claim' || sub === 'move') {
    const id = rest[1];
    if (sub === 'claim' && (!id || !rest[2])) throw new Error('usage: vcw kanban claim <id> <assignee>');
    if (sub === 'move' && (!id || !rest[2])) throw new Error('usage: vcw kanban move <id> <status> [note...]');
    if (sub === 'claim') {
      const { json } = await api('POST', `/api/kanban/tasks/${encodeURIComponent(id)}/move`, { status: 'in_progress', by: rest[2] });
      const up = await api('PUT', `/api/kanban/tasks/${encodeURIComponent(id)}`, { assignee: rest[2] });
      if (JSON_FLAG) return out(up.json.task);
      console.log(`tâche ${id} claim par ${rest[2]} (in_progress)`);
      return;
    }
    const note = rest.slice(3).join(' ');
    const { json } = await api('POST', `/api/kanban/tasks/${encodeURIComponent(id)}/move`, { status: rest[2], note: note || undefined });
    if (JSON_FLAG) return out(json.task);
    console.log(`tâche ${id} → ${json.task.status}`);
    return;
  }
  if (sub === 'read') {
    const { json } = await api('GET', `/api/kanban/tasks/${encodeURIComponent(rest[1])}`);
    if (JSON_FLAG) return out(json.task);
    const t = json.task;
    console.log(`${t.id}  [${t.status}]  ${t.title}${t.assignee ? '  → ' + t.assignee : ''}\n${t.description || ''}\n\nhistorique:`);
    for (const h of t.history || []) console.log(`  ${fmtDate(h.ts)}  ${h.field}: ${h.from ?? '—'} → ${h.to ?? '—'} (par ${h.by || 'api'})`);
    return;
  }
  throw new Error(`sous-commande kanban inconnue: ${sub}`);
}

/* ---------- skills / gateway / backup ---------- */

async function cmdSkills(rest) {
  const sub = rest[0] || 'list';
  if (sub === 'list') {
    const { json } = await api('GET', '/api/skills');
    if (JSON_FLAG) return out(json.skills);
    for (const s of json.skills) console.log(`${s.name}  (${s.scope})${s.description ? ' — ' + s.description : ''}`);
    return;
  }
  if (sub === 'read') {
    const { json } = await api('GET', `/api/skills/${encodeURIComponent(rest[1])}`);
    if (JSON_FLAG) return out(json.skill);
    console.log(`# ${json.skill.name} (${json.skill.scope}${json.skill.writable ? '' : ', lecture seule'})\n\n${json.skill.content}`);
    return;
  }
  if (sub === 'sync') {
    const { json } = await api('POST', '/api/skills/sync', { url: rest[1] });
    console.log(`sync: ${json.synced} skill(s) copiée(s), ${json.skipped} ignorée(s)${json.names.length ? ' : ' + json.names.join(', ') : ''}`);
    return;
  }
  throw new Error(`sous-commande skills inconnue: ${sub}`);
}

/* ---------- main ---------- */

async function main() {
  const cmd = cleanArgs[0];
  const rest = cleanArgs.slice(1);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') usage();
  switch (cmd) {
    case 'health': {
      const { json } = await api('GET', '/api/health');
      return out(json);
    }
    case 'meta': {
      const { json } = await api('GET', '/api/meta');
      return out(json);
    }
    case 'sessions':
      return cmdSessions(rest);
    case 'run':
      return cmdRun(rest);
    case 'cron':
      return cmdCron(rest);
    case 'kanban':
      return cmdKanban(rest);
    case 'skills':
      return cmdSkills(rest);
    case 'gateway': {
      // v8 §32 — vcw gateway send <platform> <chatId> <texte...> : push direct vers une room (sans run)
      if (rest[0] === 'send') {
        const platform = rest[1];
        const chatId = rest[2];
        const text = rest.slice(3).join(' ').trim();
        if (!platform || !chatId || !text) throw new Error('usage: vcw gateway send <platform> <chatId> <texte...>');
        await api('POST', `/api/gateway/${encodeURIComponent(platform)}/send`, { chatId, text });
        if (JSON_FLAG) return out({ ok: true });
        console.log(`envoyé sur ${platform}:${chatId} (${text.length} car.)`);
        return;
      }
      // v8 §36 — gestion des rooms / du polling
      if (rest[0] === 'chats') {
        const platform = rest[1];
        if (!platform) throw new Error('usage: vcw gateway chats <platform> [--json]');
        const { json } = await api('GET', `/api/gateway/${encodeURIComponent(platform)}/chats`);
        if (JSON_FLAG) return out(json);
        if (!json.chats.length) { console.log(`aucune room ${platform} mappée`); return; }
        for (const c of json.chats) {
          console.log(`${c.chatId}  ${c.title || ''}  session=${c.sessionId}${c.profile ? '  profil=' + c.profile : ''}${c.createdAt ? '  (' + fmtDate(c.createdAt) + ')' : ''}`);
        }
        return;
      }
      if (rest[0] === 'link') {
        const platform = rest[1];
        const chatId = rest[2];
        const sessionId = rest[3] && !rest[3].startsWith('--') ? rest[3] : undefined;
        const li = rest.indexOf('--label');
        const label = li >= 0 ? rest[li + 1] : undefined;
        if (!platform || !chatId) throw new Error('usage: vcw gateway link <platform> <chatId> [sessionId] [--label <label>]');
        const { json } = await api('POST', `/api/gateway/${encodeURIComponent(platform)}/chats`, { chatId, sessionId, label });
        if (JSON_FLAG) return out(json);
        console.log(`room ${chatId} liée sur ${platform} → session ${json.chat.sessionId}`);
        return;
      }
      if (rest[0] === 'unlink') {
        const platform = rest[1];
        const chatId = rest[2];
        if (!platform || !chatId) throw new Error('usage: vcw gateway unlink <platform> <chatId>');
        await api('DELETE', `/api/gateway/${encodeURIComponent(platform)}/chats/${encodeURIComponent(chatId)}`);
        if (JSON_FLAG) return out({ ok: true });
        console.log(`room ${chatId} dissociée sur ${platform}`);
        return;
      }
      if (rest[0] === 'on' || rest[0] === 'off') {
        const platform = rest[1];
        if (!platform) throw new Error(`usage: vcw gateway ${rest[0]} <platform>`);
        const { json } = await api('POST', `/api/gateway/${encodeURIComponent(platform)}/toggle`, { enabled: rest[0] === 'on' });
        if (JSON_FLAG) return out(json);
        console.log(`${platform}: ${rest[0] === 'on' ? 'polling ON' : 'polling OFF'}`);
        return;
      }
      if (rest[0] === 'test') {
        const platform = rest[1];
        const chatId = rest[2];
        const text = rest.slice(3).join(' ').trim();
        if (!platform || !chatId || !text) throw new Error('usage: vcw gateway test <platform> <chatId> <texte...>');
        const { json } = await api('POST', `/api/gateway/${encodeURIComponent(platform)}/test`, { chatId, text });
        if (JSON_FLAG) return out(json);
        console.log(`message de test enfilé sur ${platform}:${chatId} (queue=${json.queueDepth})`);
        return;
      }
      const { json } = await api('GET', '/api/gateway/status');
      if (JSON_FLAG) return out(json);
      for (const [p, st] of Object.entries(json)) {
        console.log(`${p}: ${st.configured ? 'configurée' : 'non configurée'} ${st.enabled ? 'ON' : 'OFF'} rooms=${st.chats}`);
      }
      return;
    }
    case 'backup': {
      if (rest[0] !== 'export' || !rest[1]) throw new Error('usage: vcw backup export <fichier>');
      const r = await fetch(`${BASE}/api/backup/export`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(30_000), // I5
      });
      if (!r.ok) throw new Error(`export: HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      // M10 — le backup contient toutes les données du serveur : écrit en 0600, resserré si existant
      const dest = path.resolve(rest[1]);
      fs.writeFileSync(dest, buf, { mode: 0o600 });
      fs.chmodSync(dest, 0o600);
      console.log(`backup exporté vers ${dest} (${buf.length} octets)`);
      return;
    }
    default:
      usage();
  }
}

main()
  .then(() => {
    // exit explicite : un fetch/SSE non terminé garderait la boucle d'événements ouverte
    setTimeout(() => process.exit(0), 50).unref();
  })
  .catch((e) => {
    console.error(`vcw: ${e.message}`);
    process.exit(1);
  });
