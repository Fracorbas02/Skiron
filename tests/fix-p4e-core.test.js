// tests/fix-p4e-core.test.js — vague 4e, partie CORE : corrections des findings du relecteur
// verify-p4 sur src/core/lock.js, src/core/memory.js, src/core/runopts.js, src/core/vibe.js.
//
// F1 (lock.js) — race du verrou périmé : pid+host écrits dans le fichier lock à la prise ;
//   au finally, unlink SEULEMENT si le contenu relu est encore le nôtre ; au vol (stale),
//   vol autorisé seulement si le pid du détenteur ne répond plus (process.kill(pid,0) → ESRCH),
//   vivant = attendre/retry puis refuser avec erreur explicite ; contenu legacy illisible →
//   unlink si stale seul. Scénario A lent (> staleMs) mais vivant + B + C en process séparés :
//   jamais deux sections critiques concurrentes.
// F6 (memory.js patchEntry) — « find » à cheval sur la frontière head/body : replace sur le
//   texte complet de l'entrée puis re-parse → remplacement effectif (ou 400 explicite si
//   « replace » découperait l'entrée), jamais de no-op silencieux {patched:true}.
// F7 (memory.js RE_SECRET) — préfixes ancrés sur une boundary (début ou caractère non
//   [A-Za-z0-9] avant) : « task-abcdef12 » / « disk-20260101 » ACCEPTÉS ; vrais secrets
//   (sk-…, AIza…, ghp_…, xoxb-…, Bearer …, PEM) toujours REJETÉS.
// F8 (memory.js migrateDocToEntries) — troncature à la frontière d'entrée (entrées entières
//   qui tiennent, le reste ignoré), itération sur Array.from → jamais au milieu d'un point de
//   code ; le backup .pre-entries-<ts> reste écrit avant.
// F11 (runopts.js memoryPrefix) — snapshot plafonné proprement : chaque bloc [MEMORY]/[USER]
//   reste correctement fermé (contenu interne coupé, balise fermante préservée), même avec
//   VIBECODEWEB_MEMORY_MAX_CHARS=100000 + gros MEMORY.md.
// F9 (vibe.js) — --max-price/--max-tokens passés au binaire SEULEMENT s'il les accepte
//   (détection unique mise en cache : `vibe --help` les liste, ou le binaire tolère les
//   options inconnues) ; sinon logger.warn UNE FOIS et lancement sans → jamais de spawn en
//   erreur « unknown option » sur un binaire legacy.
//
// Contrat §49.1 : TMPDIR isolé (fs.mkdtempSync), token unique à ce fichier ('P4E…'), processus
// fils tués en after()/finally, aucun port fixe (pas de serveur HTTP ici), jamais de vrai run
// vibe (faux binaires uniquement). Lancer :
//   env -u LD_LIBRARY_PATH PATH=/usr/bin:/usr/local/bin:/bin HOME=$HOME /usr/bin/node --disable-warning=ExperimentalWarning --test tests/fix-p4e-core.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withLockSync } from '../src/core/lock.js';
import {
  parseEntries,
  serializeEntries,
  entryText,
  migrateDocToEntries,
  validateEntryContent,
  addEntry,
  patchEntry,
  readDoc,
  writeDoc,
  maxCharsForKind,
} from '../src/core/memory.js';
import { resolveRunOptions, MEMORY_SNAPSHOT_MAX_CHARS } from '../src/core/runopts.js';
import { createVibeBridge } from '../src/core/vibe.js';
import { createStore } from '../src/core/store.js';
import { openStateDb } from '../src/core/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = '/usr/bin/node';
const TOKEN = 'P4E' + 'E'.repeat(29); // token unique à ce fichier de test (32 car.)

/* ---------- helpers ---------- */

function unitCtx(t, prefix = 'vcw-p4e-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { dir, ctx: { config: { homeDir: home } }, home };
}

function mkProfile(ctx, name) {
  const dir = path.join(ctx.config.homeDir, 'profiles', name);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.toml'), `display_name = "${name}"\nkind = "vibe"\n`, { mode: 0o600 });
  return dir;
}

function setEnv(t, key, val) {
  const old = process.env[key];
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, ms, what) {
  const t0 = Date.now();
  for (;;) {
    if (cond()) return;
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout: ' + what);
    await sleep(25);
  }
}

function withTimeout(p, ms, what) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('timeout ' + what + ' (' + ms + ' ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/* ==================== F1 — lock.js : race du verrou périmé ==================== */

test('F1 unit — withLockSync : pid+host écrits à la prise, libération conditionnelle, vol seulement si le détenteur est MORT (ESRCH)', (t) => {
  const { dir } = unitCtx(t);
  const lock = path.join(dir, 'f.lock');
  // 1. à la prise, le fichier lock contient l'identité du détenteur { pid, host }
  let seen = null;
  const r = withLockSync(lock, () => {
    seen = fs.readFileSync(lock, 'utf8');
    return 'ok';
  });
  assert.equal(r, 'ok');
  const info = JSON.parse(seen);
  assert.equal(info.pid, process.pid, 'pid du détenteur écrit dans le lock');
  assert.equal(info.host, os.hostname(), 'hostname écrit dans le lock');
  assert.ok(!fs.existsSync(lock), 'lock relâché en finally (contenu = le nôtre)');
  // 2. libération CONDITIONNELLE : si le contenu n'est plus le nôtre, PAS d'unlink
  const foreign = JSON.stringify({ pid: 424242, host: 'autre-host', at: 1 });
  withLockSync(lock, () => { fs.writeFileSync(lock, foreign); });
  assert.ok(fs.existsSync(lock), 'lock NON unlinké quand le contenu n’est plus le nôtre (pas de vol au finally)');
  assert.equal(fs.readFileSync(lock, 'utf8'), foreign);
  fs.unlinkSync(lock);
  // 3. erreur dans fn → lock quand même relâché (contenu = le nôtre)
  assert.throws(() => withLockSync(lock, () => { throw new Error('boom'); }), /boom/);
  assert.ok(!fs.existsSync(lock), 'lock relâché même sur erreur');
  // 4. lock périmé au contenu legacy illisible ('x') → volé (stale seul) et acquis
  fs.writeFileSync(lock, 'x');
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  assert.equal(withLockSync(lock, () => 'repris', { staleMs: 1000 }), 'repris', 'legacy + stale → repris');
  assert.ok(!fs.existsSync(lock));
  // 5. lock périmé avec pid MORT (ESRCH) → volé et acquis
  const dead = spawnSync(NODE, ['-e', 'process.exit(0)']);
  assert.ok(dead.pid > 0);
  fs.writeFileSync(lock, JSON.stringify({ pid: dead.pid, host: os.hostname(), at: 1 }));
  fs.utimesSync(lock, old, old);
  assert.equal(withLockSync(lock, () => 'repris-mort', { staleMs: 1000 }), 'repris-mort', 'pid mort (ESRCH) → vol autorisé');
  assert.ok(!fs.existsSync(lock));
  // 6. lock périmé avec pid VIVANT (nous-mêmes, > staleMs) → JAMAIS volé : timeout + erreur
  //    explicite, fn non exécuté, lock intact
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), at: 1 }));
  fs.utimesSync(lock, old, old);
  let ran = false;
  assert.throws(
    () => withLockSync(lock, () => { ran = true; }, { staleMs: 50, timeoutMs: 300 }),
    (e) => /délai dépassé/.test(e.message) && /VIVANT/.test(e.message) && /pid/.test(e.message)
  );
  assert.equal(ran, false, 'fn JAMAIS exécuté (pas de vol d’un détenteur vivant, même périmé)');
  assert.ok(fs.existsSync(lock), 'lock toujours présent (pas volé)');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
  fs.unlinkSync(lock);
});

test('F1 cross-process — A lent (> staleMs) mais VIVANT : B n’entre JAMAIS en section critique en même temps, C entre après A', async (t) => {
  const { dir } = unitCtx(t, 'vcw-p4e-race-');
  const lock = path.join(dir, 'race.lock');
  const logF = path.join(dir, 'race.log');
  const worker = path.join(dir, 'worker.mjs');
  const lockMod = pathToFileURL(path.join(ROOT, 'src', 'core', 'lock.js')).href;
  fs.writeFileSync(
    worker,
    [
      "import fs from 'node:fs';",
      `import { withLockSync } from ${JSON.stringify(lockMod)};`,
      'const [lockPath, mode, staleMs, timeoutMs, logPath] = process.argv.slice(2);',
      'const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);',
      "const log = (m) => fs.appendFileSync(logPath, Date.now() + ' ' + process.pid + ' ' + m + '\\n');",
      'try {',
      '  withLockSync(lockPath, () => {',
      "    log('ENTER-' + mode);",
      "    sleep(mode === 'long' ? 1200 : 60);",
      "    log('EXIT-' + mode);",
      '  }, { staleMs: Number(staleMs), timeoutMs: Number(timeoutMs) });',
      "  log(mode + '-OK');",
      '} catch (e) {',
      "  log(mode + '-FAIL ' + String((e && e.message) || e).slice(0, 140));",
      '}',
      '',
    ].join('\n')
  );
  const procs = [];
  t.after(() => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* ignore */ } } });
  const run = (mode, staleMs, timeoutMs) => {
    const c = spawn(NODE, [worker, lock, mode, String(staleMs), String(timeoutMs), logF], { stdio: 'ignore' });
    procs.push(c);
    return new Promise((res) => c.on('close', (code) => res(code)));
  };
  const readLog = () => { try { return fs.readFileSync(logF, 'utf8'); } catch { return ''; } };
  // A prend le lock et y reste 1200 ms (staleMs = 100 → le lock devient « périmé » pendant la section critique)
  const pA = run('long', 100, 8000);
  await waitFor(() => /ENTER-long/.test(readLog()), 3000, 'A dans la section critique');
  await sleep(300); // mtime du lock > staleMs, A est TOUJOURS vivant dedans
  // B tente d'acquérir (timeout 400 ms) : doit échouer proprement (A vivant), JAMAIS entrer
  const codeB = await run('tryB', 100, 400);
  const codeA = await pA;
  // C tente après A : doit entrer (lock libéré par A à la fin de sa section critique)
  const codeC = await run('tryC', 100, 3000);
  assert.equal(codeA, 0);
  assert.equal(codeB, 0);
  assert.equal(codeC, 0);
  const log = readLog();
  const events = log.trim().split('\n').filter(Boolean).map((l) => {
    const sp = l.indexOf(' ');
    const sp2 = l.indexOf(' ', sp + 1);
    return { ts: Number(l.slice(0, sp)), pid: Number(l.slice(sp + 1, sp2)), msg: l.slice(sp2 + 1) };
  });
  const ev = (m) => events.find((e) => e.msg.startsWith(m));
  // B n'est JAMAIS entré en section critique
  assert.ok(!events.some((e) => e.msg.startsWith('ENTER-tryB')), 'B n’est jamais entré en section critique : ' + log);
  assert.ok(/tryB-FAIL /.test(log) && /délai dépassé/.test(log) && /VIVANT/.test(log), 'B échoue proprement (erreur explicite « process VIVANT ») : ' + log);
  // A entré/sorti proprement ; C entré strictement APRÈS la sortie de A
  assert.ok(ev('ENTER-long') && ev('EXIT-long') && ev('long-OK'), 'A OK : ' + log);
  assert.ok(ev('ENTER-tryC') && ev('tryC-OK'), 'C entre après A : ' + log);
  assert.ok(ev('ENTER-tryC').ts > ev('EXIT-long').ts, 'C entre strictement après la sortie de A');
  // exclusion mutuelle : recouvrement max des ENTER/EXIT = 1 (jamais 2 sections concurrentes)
  const marks = [];
  for (const e of events) {
    if (e.msg.startsWith('ENTER-')) marks.push({ ts: e.ts, d: 1 });
    else if (e.msg.startsWith('EXIT-')) marks.push({ ts: e.ts, d: -1 });
  }
  marks.sort((a, b) => a.ts - b.ts || a.d - b.d);
  let cur = 0;
  let max = 0;
  for (const m of marks) { cur += m.d; if (cur > max) max = cur; }
  assert.equal(max, 1, 'jamais deux sections critiques concurrentes');
});

/* ==================== F6 — memory.js patchEntry (no-op silencieux) ==================== */

test('F6 — patchEntry : « find » à cheval sur la frontière head/body → remplacement effectif (jamais de no-op silencieux)', (t) => {
  const { ctx } = unitCtx(t);
  mkProfile(ctx, 'p4e');
  addEntry(ctx, 'p4e', 'memory', '§ 2026-12-12 : titreAlpha\ncorpsBeta debut fin');
  // find à cheval head/body (contient le saut de ligne) : l'ancien code ne remplaçait RIEN
  // (head.includes(find) et body.includes(find) tous deux faux → {patched:true} sans écriture)
  const r = patchEntry(ctx, 'p4e', 'memory', { find: 'titreAlpha\ncorpsBeta', replace: 'REMPLACÉ' });
  assert.ok(r && r.patched === true);
  const doc = readDoc(ctx, 'p4e', 'memory');
  assert.ok(doc.includes('REMPLACÉ'), 'remplacement effectif dans le document : ' + JSON.stringify(doc));
  assert.ok(!doc.includes('titreAlpha\ncorpsBeta'), 'l’ancien texte à cheval n’est plus là');
  const entries = parseEntries(doc);
  assert.equal(entries.length, 1, 'toujours UNE entrée après re-parse');
  // le remplacement à cheval head/body a bien eu lieu : « REMPLACÉ » est dans la 1re ligne
  assert.ok(entries[0].head.includes('REMPLACÉ'), `head patché: ${JSON.stringify(entries[0].head)}`);
  assert.ok(!entryText(entries[0]).includes('titreAlpha\ncorpsBeta'));
  // « replace » qui découperait l’entrée en plusieurs blocs « § » → refus explicite 400, rien écrit
  const before = readDoc(ctx, 'p4e', 'memory');
  assert.throws(
    () => patchEntry(ctx, 'p4e', 'memory', { find: 'debut fin', replace: 'x\n§ nouveau bloc' }),
    (e) => e.status === 400 && /blocs/.test(e.message)
  );
  assert.equal(readDoc(ctx, 'p4e', 'memory'), before, 'rien écrit après le refus 400');
  // patch classique (find dans le body seul) toujours OK
  const r2 = patchEntry(ctx, 'p4e', 'memory', { find: 'debut fin', replace: 'début fin' });
  assert.ok(r2 && r2.patched === true);
  assert.ok(readDoc(ctx, 'p4e', 'memory').includes('début fin'));
});

/* ==================== F7 — memory.js RE_SECRET (faux positifs) ==================== */

test('F7 — RE_SECRET ancré sur boundary : « task-… »/« disk-… » acceptés, vrais secrets toujours rejetés', () => {
  // faux positifs corrigés → ACCEPTÉS
  const ok = [
    'task-abcdef12',
    'disk-20260101',
    'la tâche task-12 est faite',
    'rotation du token tous les 30 jours (procédure)',
    'le disque dur fait 2 To',
  ];
  for (const s of ok) assert.equal(validateEntryContent(s), true, `accepté: ${JSON.stringify(s)}`);
  // vrais secrets → toujours REJETÉS (400 duck-typée « secret détecté »)
  const secrets = [
    'sk-abc123def456',
    'voici ma clé sk-abc123def456 merci',
    '(sk-abc123def456)',
    'AIzaSyA1234567',
    'google AIzaSyD4iE4xVsp9AbcDefGhijkl',
    'ghp_ABCDEFGHIJKLMNOP',
    'github_pat_abcdefghijklmnop',
    'xoxb-12345678',
    'Bearer eyJhbGciOiJIUzI1NiJ9.signature',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    '-----BEGIN PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----',
  ];
  for (const s of secrets) {
    assert.throws(() => validateEntryContent(s), (e) => e.status === 400 && /secret/.test(e.message), `secret rejeté: ${JSON.stringify(s.slice(0, 40))}`);
  }
});

/* ==================== F8 — memory.js migrateDocToEntries (troncature) ==================== */

test('F8 — migrateDocToEntries : troncature à la frontière d’entrée, jamais au milieu d’un point de code, backup présent', (t) => {
  const { dir } = unitCtx(t);
  // cas 1 : plusieurs paragraphes, max taillé au milieu du document → entrées ENTIÈRES seules gardées
  const file = path.join(dir, 'DOC.md');
  const p1 = 'A'.repeat(20);
  const p2 = 'B'.repeat(6);
  const p3 = '🎉'.repeat(4); // 4 points de code = 8 unités UTF-16
  const p4 = 'C'.repeat(10);
  const original = `${p1}\n\n${p2}\n\n${p3}\n\n${p4}\n`;
  fs.writeFileSync(file, original);
  const max = 40;
  assert.equal(migrateDocToEntries(file, max), true);
  const out = fs.readFileSync(file, 'utf8');
  assert.ok(out.length <= max, `tronqué au plafond (${out.length} <= ${max})`);
  const entries = parseEntries(out);
  assert.ok(entries.length >= 1 && entries.length < 4, `seules des entrées entières gardées (${entries.length})`);
  assert.deepEqual(entries.map((e) => e.body), [p1, p2], 'entrées conservées ENTIÈRES (pas de « 🎉 » coupée)');
  assert.ok(out.endsWith('\n'), 'document terminé par un saut de ligne');
  assert.equal(Buffer.from(out, 'utf8').toString('utf8'), out, 'aucun surrogate seul (roundtrip utf8 exact)');
  // backup .pre-entries-<ts> écrit AVANT, contenu original complet
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('DOC.md.pre-entries-'));
  assert.equal(backups.length, 1, 'backup .pre-entries-<ts> présent');
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), original, 'backup = original complet');

  // cas 2 : une seule entrée + max qui tombe AU MILIEU de l’emoji (paire UTF-16) → jamais coupée
  const file2 = path.join(dir, 'DOC2.md');
  const body = 'x'.repeat(10) + '🎉' + 'y'.repeat(10); // 23 unités UTF-16
  fs.writeFileSync(file2, body + '\n');
  const max2 = 13; // en unités UTF-16, la coupe tomberait entre le high et le low surrogate de 🎉
  assert.equal(migrateDocToEntries(file2, max2), true);
  const out2 = fs.readFileSync(file2, 'utf8');
  assert.ok(out2.startsWith('§\n'), 'commence par une entrée « § »');
  assert.equal(Buffer.from(out2, 'utf8').toString('utf8'), out2, 'JAMAIS au milieu d’un point de code (roundtrip utf8 exact, pas de U+FFFD)');
  assert.ok(Array.from(out2).length <= max2, `au plus max points de code (${Array.from(out2).length} <= ${max2})`);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('DOC2.md.pre-entries-')), 'backup présent aussi');
});

/* ==================== F11 — runopts.js memoryPrefix (troncature propre) ==================== */

test('F11 — memoryPrefix : snapshot plafonné proprement, blocs [MEMORY]/[USER] toujours fermés (même avec gros MEMORY.md à 100 000 car.)', (t) => {
  // snapshot énorme (dépasse le plafond de 32 000) → chaque bloc reste FERMÉ, préfixe ≤ plafond
  const r = resolveRunOptions({
    session: {}, settings: {}, config: {}, soul: '',
    memorySnapshot: { memory: 'M'.repeat(100_000), user: 'U'.repeat(50_000), at: 'x' },
  });
  const p = r.memoryPrefix;
  assert.ok(p.length <= MEMORY_SNAPSHOT_MAX_CHARS, `plafond respecté (${p.length} <= ${MEMORY_SNAPSHOT_MAX_CHARS})`);
  assert.ok(p.startsWith('\n\n[MÉMOIRE PERSISTANTE]\n'), 'en-tête du bloc mémoire');
  assert.ok(p.includes('\n[MEMORY]\n'), 'début du bloc [MEMORY]');
  assert.ok(p.includes('\n[/MEMORY]\n[USER]\n'), 'bloc [MEMORY] correctement FERMÉ avant [USER]');
  assert.ok(p.endsWith('\n[/USER]\n'), 'bloc [USER] fermé en fin de préfixe');
  const memInner = p.split('[MEMORY]\n')[1].split('\n[/MEMORY]')[0];
  assert.ok(/^M+$/.test(memInner) && memInner.length < 100_000, 'contenu interne du bloc tronqué (pas la balise)');
  // un seul bloc (memory seule, énorme) → fermé aussi
  const r2 = resolveRunOptions({ session: {}, settings: {}, config: {}, soul: '', memorySnapshot: { memory: 'M'.repeat(100_000), user: '', at: 'x' } });
  assert.ok(r2.memoryPrefix.length <= MEMORY_SNAPSHOT_MAX_CHARS);
  assert.ok(r2.memoryPrefix.includes('\n[/MEMORY]\n[USER]\n(vide)\n[/USER]\n') && r2.memoryPrefix.endsWith('\n[/USER]\n'), 'bloc [MEMORY] fermé même énorme, [USER] « (vide) »');
  // petit snapshot → forme exacte inchangée (pas de troncature)
  const r3 = resolveRunOptions({ session: {}, settings: {}, config: {}, soul: '', memorySnapshot: { memory: '§ a\ncorps', user: '§ u\nprofil', at: 'x' } });
  assert.ok(r3.memoryPrefix.endsWith('\n[MEMORY]\n§ a\ncorps\n[/MEMORY]\n[USER]\n§ u\nprofil\n[/USER]\n'), 'petit snapshot : contenu intact');
  // chemin réel : VIBECODEWEB_MEMORY_MAX_CHARS=100000 + gros MEMORY.md → readDoc → snapshot → bloc fermé
  setEnv(t, 'VIBECODEWEB_MEMORY_MAX_CHARS', '100000');
  const { ctx } = unitCtx(t);
  mkProfile(ctx, 'p4e');
  assert.equal(maxCharsForKind('memory'), 100_000, 'plafond mémoire à 100 000 car. via env');
  const big = '§ 2026-12-12 : grosse entrée\n' + 'd'.repeat(98_000);
  writeDoc(ctx, 'p4e', 'memory', big);
  const snap = { memory: readDoc(ctx, 'p4e', 'memory'), user: readDoc(ctx, 'p4e', 'user'), at: new Date().toISOString() };
  assert.ok(snap.memory.length > 90_000, 'gros MEMORY.md bien lu');
  const r4 = resolveRunOptions({ session: {}, settings: {}, config: {}, soul: '', memorySnapshot: snap });
  assert.ok(r4.memoryPrefix.length <= MEMORY_SNAPSHOT_MAX_CHARS, 'préfixe plafonné à 32 000');
  assert.ok(r4.memoryPrefix.includes('\n[/MEMORY]'), 'gros MEMORY.md → bloc [MEMORY]…[/MEMORY] correctement FERMÉ');
  assert.ok(r4.memoryPrefix.endsWith('[/USER]\n'), 'balise fermante présente en fin de préfixe');
});

/* ==================== F9 — vibe.js : --max-price/--max-tokens avec détection de feature ==================== */

// Faux binaire vibe : parser STRICT (toute option inconnue → « unknown option » + exit 2,
// même avec --version/--help) ; --help = `help` ; les vrais runs dumpent leur argv dans DUMP.
function writeVibeStub(base, tag, modern) {
  const dump = path.join(base, `argv-${tag}.jsonl`);
  const help = modern
    ? 'Usage: vibe [OPTIONS]\n  --max-price <PRICE>   Budget max du run\n  --max-tokens <N>     Plafond de tokens\n  --enabled-tools <G>  Tools activés\n  -p, --prompt <PROMPT>\n  --workdir <DIR>\n'
    : 'usage: vibe [options]\n  -p, --prompt <PROMPT>\n  --workdir <DIR>\n  --output <FMT>\n'; // legacy : PAS de --max-price
  const known = ['--version', '--help', '-p', '--prompt', '--workdir', '--output', '--max-turns', '--approval-policy', '--model', '--agent', '--resume', '--output-dir'];
  if (modern) known.push('--max-price', '--max-tokens', '--enabled-tools');
  const lines = [
    '#!/usr/bin/node',
    "const fs = require('node:fs');",
    `const DUMP = ${JSON.stringify(dump)};`,
    'const args = process.argv.slice(2);',
    `const KNOWN = new Set(${JSON.stringify(known)});`,
    "for (const a of args) { if (a.startsWith('--') && !KNOWN.has(a)) { process.stderr.write('vibe: unknown option ' + a + '\\n'); process.exit(2); } }",
    `if (args.includes('--help')) { process.stdout.write(${JSON.stringify(help)}); process.exit(0); }`,
    "if (args.includes('--version')) { process.stdout.write('vibe-stub 9.9.9-p4e\\n'); process.exit(0); }",
    "fs.appendFileSync(DUMP, JSON.stringify(args) + '\\n');",
    "process.stdout.write(JSON.stringify({ id: 'e1', sessionId: 'fake-sess-p4e', type: 'message', role: 'assistant', text: 'ok p4e' }) + '\\n');",
    'process.exit(0);',
    '',
  ];
  const bin = path.join(base, `fake-vibe-${tag}`);
  fs.writeFileSync(bin, lines.join('\n'), { mode: 0o755 });
  return { bin, dump };
}

const readDump = (dump) => (fs.existsSync(dump)
  ? fs.readFileSync(dump, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

// 2 runs « curator » avec budget demandé (maxPrice/maxTokens) sur le pont headless
async function runWithBudget(base, vibeBin, tag) {
  const home = path.join(base, 'home-' + tag);
  fs.mkdirSync(home, { recursive: true });
  const homeReal = fs.realpathSync(home);
  const dataDir = path.join(base, 'data-' + tag);
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openStateDb(dataDir);
  const store = createStore(dataDir, { db });
  const warns = [];
  const logger = { info() {}, warn(...a) { warns.push(a.join(' ')); }, error() {} };
  const sse = { broadcast() {} };
  const config = {
    acpBin: vibeBin, // mode headless forcé → le pont ACP n'est jamais choisi
    vibeBin,
    allowedDirs: [homeReal],
    homeDir: homeReal,
    dataDir,
    runsDir: path.join(dataDir, 'runs'),
    maxTurns: 5,
    runTimeoutSec: 30,
    defaultApproval: 'smart-approve',
    vibeMode: 'headless',
  };
  const bridge = createVibeBridge({ config, store, logger, sse, audit: null });
  const sid = 'sess-p4e-' + tag;
  store.insertSession({ id: sid, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), title: 'p4e ' + tag, kind: 'vibe', workdir: homeReal, entries: [] });
  const states = [];
  for (let i = 0; i < 2; i++) {
    let done;
    const doneP = new Promise((res) => { done = res; });
    bridge.onRunFinished((s, st) => { done(st); });
    const session = store.getSession(sid);
    const runId = await bridge.startRun(session, 'Curation de la mémoire p4e ' + i, { maxPrice: 0.05, maxTokens: 512 });
    assert.ok(runId, 'run lancé');
    const st = await withTimeout(doneP, 20000, 'run ' + i);
    states.push(st);
  }
  db.close();
  return { states, warns };
}

test('F9 — pont headless : --max-price/--max-tokens passés SEULEMENT si le binaire les accepte (détection unique, warn une fois)', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-p4e-f9-')));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });

  // --- binaire LEGACY : --help sans --max-price + parser strict → aucun flag budget passé,
  //     run curator terminé SANS erreur (pas de « unknown option »), warn UNE FOIS sur 2 runs
  const legacy = writeVibeStub(base, 'legacy', false);
  const resLegacy = await runWithBudget(base, legacy.bin, 'legacy');
  const spawnsLegacy = readDump(legacy.dump);
  assert.ok(spawnsLegacy.length === 2, `2 runs dumpés (${spawnsLegacy.length})`);
  for (const args of spawnsLegacy) {
    assert.ok(!args.includes('--max-price') && !args.includes('--max-tokens'), 'binaire legacy : AUCUN --max-price/--max-tokens dans l’argv : ' + JSON.stringify(args));
  }
  assert.deepEqual(resLegacy.states, ['done', 'done'], 'runs curator terminés SANS erreur malgré le budget demandé : ' + JSON.stringify(resLegacy.states));
  const warnsLegacy = resLegacy.warns.filter((w) => /max-price/.test(w));
  assert.equal(warnsLegacy.length, 1, 'logger.warn UNE FOIS (détection mise en cache) malgré 2 runs avec budget : ' + JSON.stringify(resLegacy.warns));

  // --- binaire MODERNE : --help liste --max-price/--max-tokens → flags bien passés
  const modern = writeVibeStub(base, 'modern', true);
  const resModern = await runWithBudget(base, modern.bin, 'modern');
  const spawnsModern = readDump(modern.dump);
  assert.ok(spawnsModern.length === 2, `2 runs dumpés (${spawnsModern.length})`);
  for (const args of spawnsModern) {
    const i = args.indexOf('--max-price');
    assert.ok(i >= 0 && args[i + 1] === '0.05', '--max-price 0.05 passé au binaire moderne : ' + JSON.stringify(args));
    const j = args.indexOf('--max-tokens');
    assert.ok(j >= 0 && args[j + 1] === '512', '--max-tokens 512 passé au binaire moderne : ' + JSON.stringify(args));
  }
  assert.deepEqual(resModern.states, ['done', 'done']);
  assert.equal(resModern.warns.filter((w) => /max-price/.test(w)).length, 0, 'pas de warn sur binaire moderne');
});
