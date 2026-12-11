// Tests first for WP-5/R43: Codex round 44 (docs/reviews/2026-12-02/round44-codex-*.md, the union in
// round44-codex-verdict.json) found the per-file sync of WP-5/R42 exposing two revisions at once (P1),
// and plain bugs in its patching and pruning (P2s, P3). The owner's choice, "Build beside, then swap":
// "Sync builds the whole new plugin copy in a folder beside it from the sources, checks that the entry
// points are there, then switches with a rename and removes the old copy. A hook sees either the
// complete old copy or the complete new one, and the plain bugs go too, since nothing is patched or
// pruned."
//   1. a reader during a sync sees one revision: an importer and the module it imports, both old or
//      both new;
//   2. a path that changes from a file to a folder, and back, syncs;
//   3. a rename that changes only a letter's case syncs on this filesystem (which ignores case);
//   4. a missing or unlistable source folder refuses the sync and leaves plugin/ as it was;
//   5. a change of mode alone syncs both ways, and --check names it;
//   6. two syncs at once both finish with a complete plugin/ that matches its sources, one of them held
//      between the two renames of its switch;
//   7. a version bump during a sync never leaves mixed versions.
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them. A
// sync held after a chosen change comes from a preload given through NODE_OPTIONS.
//
// Each test fails on wl before WP-5/R43.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, readJson, tmpDir } from './helpers.js';

// ---------- repositories and syncs ----------

/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r43-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return fs.realpathSync(dir);
}
function setVersion(repo, version) {
  const pkg = readJson(path.join(repo, 'package.json'));
  pkg.version = version;
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
}
const sync = (repo, ...args) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs'), ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
/** A sync started and left running: its exit (a promise of {code, out}), whether it has ended, and what it has said. */
function started(repo, env = {}) {
  const child = spawn(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs')], { cwd: repo, env: { ...process.env, ...env } });
  let out = '';
  const run = { done: false, out: () => out };
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  run.exit = new Promise((resolve) => child.on('close', (code) => { run.done = true; resolve({ code, out }); }));
  return run;
}
/** Wait until `cond()` holds, for at most `ms`. */
async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** Every file under `dir`, relative to it, with its mode and bytes. */
function snapshot(dir) {
  const out = {};
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      const st = fs.statSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else out[r] = `${(st.mode & 0o777).toString(8)} ${fs.readFileSync(path.join(dir, r)).toString('base64')}`;
    }
  };
  walk('');
  return out;
}
/** What a lib/version.js says its version is. */
const constantOf = (file) => /^export const VERSION = '([^'\n]*)';$/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null;
/** Every version a synced repository holds: they agree once it is synced. */
const versionsOf = (repo) => ({
  'package.json': readJson(path.join(repo, 'package.json')).version,
  'lib/version.js': constantOf(path.join(repo, 'lib', 'version.js')),
  'plugin/lib/version.js': constantOf(path.join(repo, 'plugin', 'lib', 'version.js')),
  'plugin/package.json': readJson(path.join(repo, 'plugin', 'package.json')).version,
  'plugin/.claude-plugin/plugin.json': readJson(path.join(repo, 'plugin', '.claude-plugin', 'plugin.json')).version,
  'the marketplace entry': readJson(path.join(repo, '.claude-plugin', 'marketplace.json')).plugins.find((p) => p.source === './plugin').version,
});
/** The folders a sync leaves in the sources' root besides the plugin: builds and old copies, named *.tmp. */
const leftovers = (repo) => fs.readdirSync(repo).filter((n) => /plugin/.test(n) && /\.tmp$/.test(n));

// PAUSE: after the R43_PAUSE_AFTER-th call (1 by default) that changes something, the process says so
// in R43_READY and waits for R43_GO (at most 30 s). A change counts where its path is in R43_PAUSE_IN
// and holds R43_PAUSE_MATCH when either is given, and where it is a rename from R43_PAUSE_RENAME_FROM
// when that is given. The calls: a folder made, a file opened for writing, written, copied, renamed,
// removed, or its mode changed.
const PAUSE = path.join(tmpDir('wl-r43-preload-'), 'pause.cjs');
fs.writeFileSync(PAUSE, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const ready = process.env.R43_READY;
if (ready) {
  const within = process.env.R43_PAUSE_IN ? path.resolve(process.env.R43_PAUSE_IN) : null;
  const match = process.env.R43_PAUSE_MATCH || null;
  const renameFrom = process.env.R43_PAUSE_RENAME_FROM ? path.resolve(process.env.R43_PAUSE_RENAME_FROM) : null;
  const after = Number(process.env.R43_PAUSE_AFTER || 1);
  const write = fs.writeFileSync;
  const exists = fs.existsSync;
  let n = 0;
  const resolved = (p) => { try { return path.resolve(String(p)); } catch { return ''; } };
  const counts = (name, p, from) => {
    if (renameFrom) return name === 'renameSync' && resolved(from) === renameFrom;
    const r = resolved(p);
    if (within && !(r === within || r.startsWith(within + path.sep))) return false;
    return !match || r.includes(match);
  };
  const changed = (name, p, from) => {
    if (!counts(name, p, from) || ++n !== after) return;
    write(ready, process.pid + ' ' + name + ' ' + p + '\n');
    const end = Date.now() + 30000;
    while (!exists(process.env.R43_GO) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  };
  const writes = (flags) => (typeof flags === 'number' ? (flags & 3) !== 0 : flags !== undefined && !/^(r|rs|sr)$/.test(String(flags)));
  const wrap = (name, where, when = () => true, from = () => undefined) => {
    const orig = fs[name];
    fs[name] = function (...args) {
      const r = orig.apply(this, args);
      if (when(...args)) changed(name, where(...args), from(...args));
      return r;
    };
  };
  wrap('mkdirSync', (p) => p);
  wrap('openSync', (p) => p, (p, flags) => typeof p === 'string' && writes(flags));
  wrap('writeFileSync', (p) => p, (p) => typeof p === 'string');
  wrap('copyFileSync', (s, d) => d);
  wrap('cpSync', (s, d) => d);
  wrap('renameSync', (f, t) => t, () => true, (f) => f);
  wrap('rmSync', (p) => p);
  wrap('unlinkSync', (p) => p);
  wrap('rmdirSync', (p) => p);
  wrap('chmodSync', (p) => p);
}
syncBuiltinESMExports();
`);
const paused = (marks, { within, match, renameFrom, after = 1 } = {}) => ({
  NODE_OPTIONS: `--require "${PAUSE}"`,
  R43_READY: path.join(marks, 'ready'),
  R43_GO: path.join(marks, 'go'),
  R43_PAUSE_AFTER: String(after),
  ...(within ? { R43_PAUSE_IN: within } : {}),
  ...(match ? { R43_PAUSE_MATCH: match } : {}),
  ...(renameFrom ? { R43_PAUSE_RENAME_FROM: renameFrom } : {}),
});

// ---------- 1. one revision at a time ----------

test('WP-5/R43 (1) a reader during a sync sees one revision of the plugin: an importer and the module it imports, both old or both new', async () => {
  const repo = sourcesAt();
  // the module gains an export, and its importer changes with it
  fs.appendFileSync(path.join(repo, 'lib', 'copies.js'), "\nexport const R43_REVISION = 'new';\n");
  fs.appendFileSync(path.join(repo, 'lib', 'cli.js'), "\n// changes with copies.js's R43_REVISION\n");
  const files = ['cli.js', 'copies.js'];
  const old = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(repo, 'plugin', 'lib', f), 'utf8')]));
  const fresh = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(repo, 'lib', f), 'utf8')]));
  const revision = (f) => {
    let s;
    try { s = fs.readFileSync(path.join(repo, 'plugin', 'lib', f), 'utf8'); } catch { return 'missing'; }
    return s === old[f] ? 'old' : s === fresh[f] ? 'new' : 'neither';
  };
  const marks = tmpDir('wl-r43-marks-');
  const run = started(repo, paused(marks, { within: repo, match: 'copies.js' }));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || run.done, 30000, 'the sync writes copies.js');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the sync was held at its first write of copies.js: ${run.out()}`);
  const seen = Object.fromEntries(files.map((f) => [f, revision(f)]));
  fs.writeFileSync(path.join(marks, 'go'), '');
  const done = await run.exit;
  assert.equal(done.code, 0, done.out);
  assert.equal(seen['cli.js'], seen['copies.js'], `mid-sync, plugin/lib/cli.js was ${seen['cli.js']} and copies.js ${seen['copies.js']}: one revision, or two`);
  assert.ok(['old', 'new'].includes(seen['cli.js']), `and a whole one: ${JSON.stringify(seen)}`);
  assert.deepEqual(Object.fromEntries(files.map((f) => [f, revision(f)])), { 'cli.js': 'new', 'copies.js': 'new' }, 'the new revision, once synced');
  assert.equal(sync(repo, '--check').code, 0);
});

// ---------- 2. a file that becomes a folder, and back ----------

test('WP-5/R43 (2) a path that changes from a file to a folder, and back, syncs', () => {
  const repo = sourcesAt();
  const src = path.join(repo, 'skills', 'work-ledger', 'extra');
  const copy = path.join(repo, 'plugin', 'skills', 'work-ledger', 'extra');
  fs.writeFileSync(src, 'a file\n');
  let r = sync(repo);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'a file\n');
  // the file becomes a folder
  fs.rmSync(src);
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'inner.md'), 'in a folder\n');
  r = sync(repo);
  assert.equal(r.code, 0, `the file became a folder: ${r.out}`);
  assert.equal(fs.readFileSync(path.join(copy, 'inner.md'), 'utf8'), 'in a folder\n');
  assert.equal(sync(repo, '--check').code, 0);
  // and the folder a file again
  fs.rmSync(src, { recursive: true });
  fs.writeFileSync(src, 'a file again\n');
  r = sync(repo);
  assert.equal(r.code, 0, `the folder became a file: ${r.out}`);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'a file again\n');
  assert.equal(sync(repo, '--check').code, 0);
});

// ---------- 3. a rename of case alone ----------

test("WP-5/R43 (3) a rename that changes only a letter's case syncs on this filesystem: the copy has the new name, once, and the file", () => {
  const repo = sourcesAt();
  const dir = path.join(repo, 'skills', 'work-ledger');
  const copyDir = path.join(repo, 'plugin', 'skills', 'work-ledger');
  fs.writeFileSync(path.join(dir, 'Notes.md'), 'notes\n');
  assert.equal(sync(repo).code, 0);
  assert.ok(fs.readdirSync(copyDir).includes('Notes.md'));
  // Notes.md becomes notes.md, through another name, as git does on a filesystem that ignores case
  fs.renameSync(path.join(dir, 'Notes.md'), path.join(dir, 'notes.md.case'));
  fs.renameSync(path.join(dir, 'notes.md.case'), path.join(dir, 'notes.md'));
  assert.deepEqual(fs.readdirSync(dir).filter((n) => /^notes\.md$/i.test(n)), ['notes.md'], 'the sources have the new name');
  const r = sync(repo);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readdirSync(copyDir).filter((n) => /^notes\.md$/i.test(n)), ['notes.md'], `the copy has the new name, once:\n${r.out}`);
  assert.equal(fs.readFileSync(path.join(copyDir, 'notes.md'), 'utf8'), 'notes\n', 'and the file');
  assert.equal(sync(repo, '--check').code, 0);
});

// ---------- 4. a source folder missing, or unlistable ----------

test('WP-5/R43 (4) a missing or unlistable source folder refuses the sync, saying why, and leaves plugin/ as it was', () => {
  for (const [what, folder, spoil, mend] of [
    ['a missing skills/', 'skills', (dir) => fs.rmSync(dir, { recursive: true }), () => {}],
    ['an unlistable bin/', 'bin', (dir) => fs.chmodSync(dir, 0o000), (dir) => fs.chmodSync(dir, 0o755)],
  ]) {
    const repo = sourcesAt();
    setVersion(repo, '9.8.7'); // so the sync has something to do
    const before = snapshot(path.join(repo, 'plugin'));
    const constant = fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8');
    spoil(path.join(repo, folder));
    try {
      const r = sync(repo);
      assert.equal(r.code, 1, `${what}: the sync refuses: ${r.out}`);
      assert.match(r.out, new RegExp(`${folder}/?\\b`), `${what}: it says why:\n${r.out}`);
      assert.deepEqual(snapshot(path.join(repo, 'plugin')), before, `${what}: plugin/ is as it was`);
      assert.equal(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), constant, `${what}: nothing else was written`);
    } finally {
      mend(path.join(repo, folder));
    }
  }
});

// ---------- 5. a change of mode alone ----------

test('WP-5/R43 (5) a change of mode alone syncs both ways, and --check names it', () => {
  const repo = sourcesAt();
  const src = path.join(repo, 'skills', 'work-ledger', 'SKILL.md');
  const copy = path.join(repo, 'plugin', 'skills', 'work-ledger', 'SKILL.md');
  for (const mode of [0o755, 0o644]) {
    fs.chmodSync(src, mode);
    const before = sync(repo, '--check');
    assert.equal(before.code, 1, `--check names a change of mode alone, to ${mode.toString(8)}: ${before.out}`);
    assert.match(before.out, /SKILL\.md/);
    const r = sync(repo);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.statSync(copy).mode & 0o777, mode, `the copy's mode is ${mode.toString(8)}`);
    assert.equal(sync(repo, '--check').code, 0);
  }
});

// ---------- 6. two syncs at once ----------

test('WP-5/R43 (6) two syncs at once both finish with a complete plugin/ that matches its sources: one held between the two renames of its switch while the other runs from start to end', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const marks = tmpDir('wl-r43-marks-');
  const first = started(repo, paused(marks, { renameFrom: path.join(repo, 'plugin') }));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || first.done, 30000, 'the first sync moves plugin/ aside');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the first sync switches plugin/ by renames, and was held between them: ${first.out()}`);
  const second = started(repo);
  await until(() => second.done, 30000, 'the second sync runs to its end while the first is held');
  fs.writeFileSync(path.join(marks, 'go'), '');
  const [a, b] = await Promise.all([first.exit, second.exit]);
  assert.equal(b.code, 0, `the second sync finished:\n${b.out}`);
  assert.equal(a.code, 0, `the first sync finished:\n${a.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, `plugin/ is complete and matches its sources:\n${check.out}`);
  assert.deepEqual(leftovers(repo), [], 'and no build or old copy is left');
});

// ---------- 7. a version bump during a sync ----------

test('WP-5/R43 (7) a version bump during a sync never leaves mixed versions: what is left agrees, and matches package.json', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const marks = tmpDir('wl-r43-marks-');
  const first = started(repo, paused(marks, { within: repo }));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || first.done, 30000, 'the first sync makes its first change');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the first sync was held after its first change: ${first.out()}`);
  setVersion(repo, '9.8.8');
  const second = started(repo);
  await until(() => second.done, 30000, 'the second sync runs to its end');
  fs.writeFileSync(path.join(marks, 'go'), '');
  const [a, b] = await Promise.all([first.exit, second.exit]);
  assert.equal(b.code, 0, `the second sync finished:\n${b.out}`);
  if (a.code !== 0) assert.match(a.out, /chang/i, `the first sync, if it refused, said the sources changed:\n${a.out}`);
  const versions = versionsOf(repo);
  assert.deepEqual([...new Set(Object.values(versions))], ['9.8.8'], `the versions agree, with package.json's: ${JSON.stringify(versions, null, 1)}`);
  assert.equal(sync(repo, '--check').code, 0);
  assert.deepEqual(leftovers(repo), [], 'and no build or old copy is left');
});
