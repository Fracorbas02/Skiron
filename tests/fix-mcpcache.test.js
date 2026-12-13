// tests/fix-mcpcache.test.js — cache de descripteurs MCP de vibe (~/.vibe/logs/mcp-descriptors) :
// vibe garde 24 h la liste d'outils de chaque serveur MCP, avec une clé calculée sur la CONFIG du
// serveur (pas son code). Après un ajout d'outil (vcw_notes_*) ou une description réécrite, l'agent
// ne voyait pas les nouveaux outils. Au boot, Skiron purge le cache de « vibecodeweb-tools »
// UNIQUEMENT s'il ne correspond plus aux outils natifs (purgeStaleMcpDescriptorCache).
// Node stdlib uniquement ; VIBE_HOME temporaire (jamais le vrai ~/.vibe).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { purgeStaleMcpDescriptorCache } from '../src/features/tools.js';
import { NATIVE_TOOLS } from '../src/mcp-tools-server.js';

const silent = { logger: { info() {}, warn() {} } };
const descriptorsOf = (tools) => tools.map((t) => ({ remoteName: t.name, description: t.description, inputSchema: t.inputSchema, outputSchema: null, annotations: null, meta: null }));

function withVibeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-mcpcache-'));
  const prev = process.env.VIBE_HOME;
  process.env.VIBE_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.VIBE_HOME; else process.env.VIBE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dir = path.join(home, '.vibe', 'logs', 'mcp-descriptors', 'unified', 'v2');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('boot — cache sans les outils de notes → purgé ; cache à jour et cache d’un autre serveur → gardés', (t) => {
  const dir = withVibeHome(t);
  const stale = path.join(dir, 'stale.json');
  fs.writeFileSync(stale, JSON.stringify({ sourceName: 'vibecodeweb-tools', descriptors: descriptorsOf(NATIVE_TOOLS.filter((x) => !x.name.startsWith('vcw_notes_'))) }));
  const other = path.join(dir, 'other.json');
  fs.writeFileSync(other, JSON.stringify({ sourceName: 'graphify', descriptors: [{ remoteName: 'query_graph' }] }));
  assert.equal(purgeStaleMcpDescriptorCache(silent), 1);
  assert.ok(!fs.existsSync(stale), 'cache périmé supprimé');
  assert.ok(fs.existsSync(other), 'cache d’un autre serveur MCP conservé');

  const fresh = path.join(dir, 'fresh.json');
  fs.writeFileSync(fresh, JSON.stringify({ sourceName: 'vibecodeweb-tools', descriptors: descriptorsOf(NATIVE_TOOLS) }));
  assert.equal(purgeStaleMcpDescriptorCache(silent), 0);
  assert.ok(fs.existsSync(fresh), 'cache à jour conservé (pas de redécouverte inutile)');
});

test('boot — description ou schéma réécrit → cache purgé', (t) => {
  const dir = withVibeHome(t);
  const desc = descriptorsOf(NATIVE_TOOLS);
  desc.find((d) => d.remoteName === 'vcw_memory').description = 'ancienne description';
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ sourceName: 'vibecodeweb-tools', descriptors: desc }));
  const schema = descriptorsOf(NATIVE_TOOLS);
  schema.find((d) => d.remoteName === 'vcw_memory_read').inputSchema = { type: 'object', properties: {}, required: ['profile'] };
  fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ sourceName: 'vibecodeweb-tools', descriptors: schema }));
  fs.writeFileSync(path.join(dir, 'c.json'), '{ illisible');
  assert.equal(purgeStaleMcpDescriptorCache(silent), 2);
  assert.ok(fs.existsSync(path.join(dir, 'c.json')), 'fichier illisible ignoré, jamais supprimé');
});
