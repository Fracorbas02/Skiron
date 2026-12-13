// tests/v9.enabledtools.test.js — correctif v9 : la synchro du TOML agent généré par VibeCodeWeb
// ne doit JAMAIS rétrécir enabled_tools (préserver les outils builtin ajoutés à la main dans
// ~/.vibe/agents/<name>.toml, ex. web_search / web_fetch), tout en garantissant '*vcw_*'.
// Et le script npm test passe par un glob (node --test tests/ échoue sur Node 22 : le dossier
// est traité comme un module).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// VIBE_HOME bidon AVANT l'import de profiles.js (vibeHome() lit process.env à l'appel)
const VIBE_HOME_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-vibehome-'));
process.env.VIBE_HOME = VIBE_HOME_TMP;

const { __test } = await import('../src/features/profiles.js');
const { parseToml } = await import('../src/features/mcp.js');
const { vibeAgentToml, existingAgentTools, syncVibe } = __test;

test('vibeAgentToml fusionne p.tools + outils existants + *vcw_* + *vcwx_* (dédupliqués)', () => {
  const toml = vibeAgentToml({ name: 'neo', tools: ['fs_*'] }, ['web_search', 'web_fetch', '*vcw_*']);
  const doc = parseToml(toml);
  assert.deepEqual([...doc.enabled_tools].sort(), ['*vcw_*', '*vcwx_*', 'fs_*', 'web_fetch', 'web_search']);
});

test('vibeAgentToml sans extraTools garde le comportement §39 (p.tools + *vcw_* + *vcwx_*)', () => {
  const doc = parseToml(vibeAgentToml({ name: 'neo', tools: ['web_search'] }));
  assert.deepEqual([...doc.enabled_tools].sort(), ['*vcw_*', '*vcwx_*', 'web_search']);
});

test('N1 (régression S4×profils) — le TOML généré contient toujours *vcwx_* (outils custom exposés en session profil)', () => {
  // F4 : les outils personnalisés sont exposés sous « vcwx_<name> » par le pont MCP — le glob
  // '*vcw_*' seul ne les matche PAS (préfixe réservé aux natifs), d'où '*vcwx_*' ajouté.
  const toml = vibeAgentToml({ name: 'neo', tools: [] });
  assert.ok(toml.includes('"*vcwx_*"'), 'TOML brut contient "*vcwx_*"');
  const doc = parseToml(toml);
  assert.ok(doc.enabled_tools.includes('*vcwx_*'), 'enabled_tools contient *vcwx_*');
  assert.ok(doc.enabled_tools.includes('*vcw_*'), 'enabled_tools contient toujours *vcw_* (natifs)');
  // idempotent : un extraTools contenant déjà *vcwx_* ne duplique pas
  const doc2 = parseToml(vibeAgentToml({ name: 'neo', tools: [] }, ['*vcwx_*']));
  assert.equal(doc2.enabled_tools.filter((t) => t === '*vcwx_*').length, 1, 'pas de doublon *vcwx_*');
});

test('syncVibe préserve les enabled_tools du TOML existant même après 2 synchros', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-home-'));
  const ctx = { config: { homeDir } };
  const vd = { agents: path.join(VIBE_HOME_TMP, '.vibe', 'agents'), prompts: path.join(VIBE_HOME_TMP, '.vibe', 'prompts') };
  fs.mkdirSync(vd.agents, { recursive: true });
  fs.mkdirSync(vd.prompts, { recursive: true });
  // TOML agent pré-existant, édité à la main (ex. web_search ajouté dans le CLI)
  fs.writeFileSync(
    path.join(vd.agents, 'neo.toml'),
    ['agent_type = "agent"', 'enabled_tools = ["web_search", "web_fetch", "*vcw_*"]'].join('\n') + '\n',
    { mode: 0o600 },
  );
  assert.deepEqual(existingAgentTools(vd, 'neo').sort(), ['*vcw_*', 'web_fetch', 'web_search']);

  const p = { name: 'neo', kind: 'vibe', displayName: 'Neo', description: '', model: '', skills: [], tools: [] };
  await syncVibe(ctx, p); // 1re synchro (profil vide côté vcw)
  let doc = parseToml(fs.readFileSync(path.join(vd.agents, 'neo.toml'), 'utf8'));
  assert.ok(doc.enabled_tools.includes('web_search'), 'web_search préservé après synchro 1');
  assert.ok(doc.enabled_tools.includes('web_fetch'), 'web_fetch préservé après synchro 1');
  assert.ok(doc.enabled_tools.includes('*vcw_*'), '*vcw_* toujours présent');

  await syncVibe(ctx, p); // 2e synchro (ex. edit du profil dans l'UI)
  doc = parseToml(fs.readFileSync(path.join(vd.agents, 'neo.toml'), 'utf8'));
  assert.ok(doc.enabled_tools.includes('web_search'), 'web_search préservé après synchro 2 (pas de rétrécissement)');
  assert.ok(doc.enabled_tools.includes('*vcw_*'));
});

test('existingAgentTools renvoie [] si TOML absent ou invalide', () => {
  const vd = { agents: fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-agents-')) };
  assert.deepEqual(existingAgentTools(vd, 'inconnu'), []);
  fs.writeFileSync(path.join(vd.agents, 'casse.toml'), 'enabled_tools = [pas du toml');
  assert.deepEqual(existingAgentTools(vd, 'casse'), []);
});

test('v9.2 — ensureBundledSkills copie les skills du repo (vcw-tools…) dans ~/.vibe/skills si absentes, sans écraser', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-home2-'));
  const ctx = { config: { homeDir: home } };
  const { ensureBundledSkills } = __test;
  ensureBundledSkills(ctx);
  const sk = path.join(VIBE_HOME_TMP, '.vibe', 'skills', 'vcw-tools', 'SKILL.md');
  assert.ok(fs.existsSync(sk), 'vcw-tools installé depuis le repo');
  assert.equal(fs.statSync(sk).mode & 0o777, 0o600, 'SKILL.md en 0600');
  // jamais d'écrasement : on modifie la copie, on re-run, le contenu reste
  fs.appendFileSync(sk, '\nMARQUEUR\n');
  ensureBundledSkills(ctx);
  assert.ok(fs.readFileSync(sk, 'utf8').includes('MARQUEUR'), 'pas d’écrasement au 2e appel');
});

test('healAgentTomls — au boot, ajoute *vcw_* et *vcwx_* à enabled_tools sans rien retirer (idempotent)', () => {
  const { healAgentTomls } = __test;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-heal-home-'));
  const profDir = path.join(home, 'profiles', 'joe');
  fs.mkdirSync(profDir, { recursive: true });
  fs.writeFileSync(path.join(profDir, 'profile.toml'), 'display_name = "Joe"\n');
  const agentsDir = path.join(VIBE_HOME_TMP, '.vibe', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const tomlFile = path.join(agentsDir, 'joe.toml');
  fs.writeFileSync(tomlFile, 'agent_type = "agent"\nenabled_tools = ["bash", "web_search"]\n', { mode: 0o600 });
  const ctx = { config: { homeDir: home }, logger: null };
  healAgentTomls(ctx);
  let doc = parseToml(fs.readFileSync(tomlFile, 'utf8'));
  assert.deepEqual([...doc.enabled_tools].sort(), ['*vcw_*', '*vcwx_*', 'bash', 'web_search'].sort(),
    'globs ajoutés, outils existants préservés');
  assert.equal(doc.agent_type, 'agent', 'le reste du TOML est intact');
  const before = fs.readFileSync(tomlFile, 'utf8');
  healAgentTomls(ctx); // idempotent
  assert.equal(fs.readFileSync(tomlFile, 'utf8'), before, '2e appel = no-op');
  assert.equal(fs.statSync(tomlFile).mode & 0o777, 0o600, 'TOML réécrit en 0600');
  // profil sans TOML agent → rien créé, pas de crash
  fs.rmSync(tomlFile);
  healAgentTomls(ctx);
  assert.ok(!fs.existsSync(tomlFile), 'pas de TOML créé pour un profil sans agent vibe');
  fs.rmSync(home, { recursive: true, force: true });
});
