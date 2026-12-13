// tests/fix-memblock.test.js — l'agent sait utiliser sa mémoire sans qu'on le lui demande :
//   - outils mémoire du pont MCP : `profile` facultatif (défaut = profil du run, VCW_RUN_PROFILE),
//     toujours scopé (un autre profil reste refusé) ;
//   - descriptions des outils orientées modèle : consigne proactive, quoi retenir / ne pas retenir,
//     sans références internes (P4.x, F6/S6, settings.v9…) — elles sont envoyées au modèle à chaque
//     appel et survivent à une compaction de l'historique.
// Le bloc mémoire du 1er message (runopts.buildMemoryBlock) est testé dans v9.runopts.test.js,
// son injection au 1er message seulement dans fix-p4b.test.js (headless) et v9.runopts (ACP).
// Node stdlib uniquement ; répertoires temporaires ; aucun vrai run vibe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function mkBase(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-memblock-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const d of ['data', 'home/profiles/neo/memory', 'home/profiles/trinity/memory', 'vibehome']) {
    fs.mkdirSync(path.join(base, d), { recursive: true });
  }
  for (const p of ['neo', 'trinity']) {
    fs.writeFileSync(path.join(base, 'home/profiles', p, 'profile.toml'), `name = "${p}"\ndisplay_name = "${p}"\n`);
  }
  return base;
}

// lance le pont MCP avec une suite de requêtes JSON-RPC, renvoie les réponses par id
function mcp(base, calls, runEnv = {}) {
  const msgs = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    ...calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: c.method || 'tools/call', params: c.params })),
  ];
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/mcp-tools-server.js')], {
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: base,
      VIBE_HOME: path.join(base, 'vibehome'),
      VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
      VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
      ...runEnv,
    },
  });
  const out = {};
  for (const line of String(r.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j.id !== undefined) out[j.id] = j; } catch { /* log */ }
  }
  return out;
}
const textOf = (resp) => (resp && resp.result && resp.result.content && resp.result.content[0] && resp.result.content[0].text) || '';
const isErr = (resp) => !!(resp && resp.result && resp.result.isError);

test('vcw_memory sans `profile` en contexte de run → écrit dans le profil du run ; autre profil toujours refusé', (t) => {
  const base = mkBase(t);
  const runEnv = { VCW_RUN_PROFILE: 'neo', VCW_RUN_SOURCE: 'web' };
  const res = mcp(base, [
    { params: { name: 'vcw_memory', arguments: { text: 'Le serveur de prod est zorglub-42' } } },
    { params: { name: 'vcw_memory', arguments: { kind: 'user', text: 'Préfère les réponses courtes' } } },
    { params: { name: 'vcw_memory_read', arguments: {} } },
    { params: { name: 'vcw_memory', arguments: { profile: 'trinity', text: 'intrusion' } } },
    { params: { name: 'vcw_memory_write', arguments: { content: 'via l’ancien nom' } } },
  ], runEnv);
  assert.ok(!isErr(res[1]), 'add sans profile accepté : ' + textOf(res[1]));
  assert.ok(!isErr(res[2]), 'add kind=user sans profile accepté : ' + textOf(res[2]));
  const mem = fs.readFileSync(path.join(base, 'home/profiles/neo/memory/MEMORY.md'), 'utf8');
  const usr = fs.readFileSync(path.join(base, 'home/profiles/neo/memory/USER.md'), 'utf8');
  assert.ok(mem.includes('zorglub-42'), 'écrit dans MEMORY.md du profil du run');
  assert.ok(usr.includes('réponses courtes'), 'écrit dans USER.md du profil du run');
  assert.ok(!isErr(res[3]) && JSON.parse(textOf(res[3])).profile === 'neo', 'vcw_memory_read sans profile = profil du run');
  assert.ok(isErr(res[4]) && /refusée/.test(textOf(res[4])), 'écriture vers un autre profil toujours refusée (F6/S6)');
  assert.ok(!fs.existsSync(path.join(base, 'home/profiles/trinity/memory/MEMORY.md')), 'rien écrit chez trinity');
  assert.ok(!isErr(res[5]), 'alias vcw_memory_write sans profile accepté : ' + textOf(res[5]));
  assert.ok(fs.readFileSync(path.join(base, 'home/profiles/neo/memory/MEMORY.md'), 'utf8').includes('ancien nom'));
});

test('vcw_memory sans `profile` et sans contexte de run → refus explicite (pas de profil implicite)', (t) => {
  const base = mkBase(t);
  const res = mcp(base, [{ params: { name: 'vcw_memory', arguments: { text: 'x' } } }]);
  assert.ok(isErr(res[1]), 'refusé hors run');
  assert.match(textOf(res[1]), /profile invalide/);
});

test('descriptions des outils mémoire : orientées modèle (proactif, quoi retenir), sans jargon interne', (t) => {
  const base = mkBase(t);
  const res = mcp(base, [{ method: 'tools/list', params: {} }]);
  const tools = (res[1] && res[1].result && res[1].result.tools) || [];
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
  const mem = byName.vcw_memory;
  assert.ok(mem, 'vcw_memory listé');
  assert.match(mem.description, /DE TOI-MÊME, sans attendre qu\\?'on te le demande/);
  assert.match(mem.description, /préférence ou une correction/);
  assert.match(mem.description, /Ne mémorise pas/);
  assert.match(mem.description, /vcw_sessions_search/);
  assert.match(mem.description, /fusionne \(patch\) ou supprime \(remove\)/);
  assert.deepEqual(mem.inputSchema.required, []);
  for (const n of ['vcw_memory', 'vcw_memory_write', 'vcw_memory_read', 'vcw_soul_read']) {
    const d = byName[n] && byName[n].description;
    assert.ok(d, `${n} listé`);
    assert.ok(!/\bP\d\.\d|F\d\/S\d|S6c?\b|settings\.v9|memory_pending|cross-process|~\/\.vibecodeweb/.test(d), `${n} : pas de référence interne dans la description`);
    assert.deepEqual(byName[n].inputSchema.required.filter((r) => r === 'profile'), [], `${n} : profile facultatif`);
  }
});

test('remove tolérant à la casse / aux espaces (unicité conservée) + message de plafond actionnable', async (t) => {
  const { addEntry, removeEntry } = await import('../src/core/memory.js');
  const base = mkBase(t);
  const ctx = { config: { homeDir: path.join(base, 'home') } };
  const file = path.join(base, 'home/profiles/neo/memory/MEMORY.md');
  addEntry(ctx, 'neo', 'memory', '- [TEST] Entrée de test écrite le 2025-06-24');
  addEntry(ctx, 'neo', 'memory', '- [TEST] Correction horodatage de l’entrée précédente');
  addEntry(ctx, 'neo', 'memory', '- Le serveur de prod est zorglub-42');
  // cas réel : l'agent tape « entrée » en minuscule → trouvée quand même (une seule correspondance)
  removeEntry(ctx, 'neo', 'memory', { contains: 'entrée de test   écrite le 2025-06-24' });
  assert.ok(!fs.readFileSync(file, 'utf8').includes('2025-06-24'), 'entrée supprimée malgré la casse/les espaces');
  // ambigu même en tolérant → refus (rien supprimé)
  addEntry(ctx, 'neo', 'memory', '- ZORGLUB backup');
  // « Zorglub » : aucune correspondance exacte, 2 en ignorant la casse (zorglub-42, ZORGLUB) → ambigu
  assert.throws(() => removeEntry(ctx, 'neo', 'memory', { contains: 'Zorglub' }), /ambigu/);
  assert.ok(fs.readFileSync(file, 'utf8').includes('zorglub-42'), 'rien supprimé');
  // introuvable → refus
  assert.throws(() => removeEntry(ctx, 'neo', 'memory', { contains: 'n’existe pas' }), /aucune entrée/);
  // plafond : le message dit la place restante et quoi faire
  const saved = process.env.VIBECODEWEB_MEMORY_MAX_CHARS;
  process.env.VIBECODEWEB_MEMORY_MAX_CHARS = '200';
  t.after(() => { if (saved === undefined) delete process.env.VIBECODEWEB_MEMORY_MAX_CHARS; else process.env.VIBECODEWEB_MEMORY_MAX_CHARS = saved; });
  assert.throws(() => addEntry(ctx, 'neo', 'memory', 'x'.repeat(150)), (e) =>
    e.status === 413 && /fait \d+\/200 car\. \(il reste \d+ car\.\)/.test(e.message)
    && /Raccourcis l'entrée/.test(e.message) && /"remove"/.test(e.message) && !/MÊME TOUR/.test(e.message));
});
