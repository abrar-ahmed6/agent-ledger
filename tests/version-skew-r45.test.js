// Tests first for WP-5/R44: Codex round 45 (docs/reviews/2026-12-02/round45-codex-*.md, the union in
// round45-codex-verdict.json) on WP-5/R43's build-beside-then-swap sync. Each fails on wl before
// WP-5/R44, on its assertion:
//   1. (P1) an entry point that is a folder (its search bit passes an execute test) is refused: by a
//      sync that would publish it, by a sync with nothing to change, and by --check;
//   2. (P1) the entry points hooks.json names are checked even when nothing changed: a missing command
//      fails --check and a sync with nothing to change;
//   3. (P2) no rollback: a sync that validated one version and is held as it begins to publish refuses
//      when another sync has published a newer version meanwhile, saying to run the sync again;
//   4. (P2) an edit to the marketplace made while a sync builds is kept, or the sync refuses;
//   5. (P2) an empty plugin/evals/results, which eval.sh makes before an eval, survives a rebuild;
//   6. (the class of 4, found here) an edit to the plugin's own files (its hooks, an eval case) made
//      while a sync runs is kept, or the sync refuses;
//   7. (a limit Codex recorded, which the header contradicted) a sync killed between the two renames of
//      its switch leaves plugin/ missing; the next sync restores it from the complete copy that sync
//      moved aside, says so, and syncs (the next sync now refuses).
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them. A
// sync held after a chosen change, and one killed right after it moves plugin/ aside, come from
// preloads given through NODE_OPTIONS (the hold points of tests/version-skew-r43.test.js and r44).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, readJson, tmpDir } from './helpers.js';

// ---------- repositories and syncs ----------

/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r44-repo-')) {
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
/** A folder of `mode` at `dir`, holding a README: what a command replaced by a folder looks like. */
function folderAt(dir, mode = 0o755) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  fs.chmodSync(dir, mode);
  fs.writeFileSync(path.join(dir, 'README'), 'not a command\n');
}

// ---------- the preloads ----------

const PRELOADS = tmpDir('wl-r44-preload-');
// PAUSE: after the R44_PAUSE_AFTER-th call (1 by default) that changes something, the process says so
// in R44_READY and waits for R44_GO (at most 30 s). A change counts where its path is in R44_PAUSE_IN
// and holds R44_PAUSE_MATCH when either is given. The calls: a folder made, a file opened for writing,
// written, copied, renamed, removed, or its mode changed.
const PAUSE = path.join(PRELOADS, 'pause.cjs');
fs.writeFileSync(PAUSE, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const ready = process.env.R44_READY;
if (ready) {
  const within = process.env.R44_PAUSE_IN ? path.resolve(process.env.R44_PAUSE_IN) : null;
  const match = process.env.R44_PAUSE_MATCH || null;
  const after = Number(process.env.R44_PAUSE_AFTER || 1);
  const write = fs.writeFileSync;
  const exists = fs.existsSync;
  let n = 0;
  const resolved = (p) => { try { return path.resolve(String(p)); } catch { return ''; } };
  const counts = (p) => {
    const r = resolved(p);
    if (within && !(r === within || r.startsWith(within + path.sep))) return false;
    return !match || r.includes(match);
  };
  const changed = (name, p) => {
    if (!counts(p) || ++n !== after) return;
    write(ready, process.pid + ' ' + name + ' ' + p + '\n');
    const end = Date.now() + 30000;
    while (!exists(process.env.R44_GO) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  };
  const writes = (flags) => (typeof flags === 'number' ? (flags & 3) !== 0 : flags !== undefined && !/^(r|rs|sr)$/.test(String(flags)));
  const wrap = (name, where, when = () => true) => {
    const orig = fs[name];
    fs[name] = function (...args) {
      const r = orig.apply(this, args);
      if (when(...args)) changed(name, where(...args));
      return r;
    };
  };
  wrap('mkdirSync', (p) => p);
  wrap('openSync', (p) => p, (p, flags) => typeof p === 'string' && writes(flags));
  wrap('writeFileSync', (p) => p, (p) => typeof p === 'string');
  wrap('copyFileSync', (s, d) => d);
  wrap('cpSync', (s, d) => d);
  wrap('renameSync', (f, t) => t);
  wrap('rmSync', (p) => p);
  wrap('unlinkSync', (p) => p);
  wrap('rmdirSync', (p) => p);
  wrap('chmodSync', (p) => p);
}
syncBuiltinESMExports();
`);
const paused = (marks, { within, match, after = 1 } = {}) => ({
  NODE_OPTIONS: `--require "${PAUSE}"`,
  R44_READY: path.join(marks, 'ready'),
  R44_GO: path.join(marks, 'go'),
  R44_PAUSE_AFTER: String(after),
  ...(within ? { R44_PAUSE_IN: within } : {}),
  ...(match ? { R44_PAUSE_MATCH: match } : {}),
});
/** Held once it has validated its copy, as it begins to publish: at the open of lib/version.js's temporary file. */
const publishing = (repo, marks) => paused(marks, { within: path.join(repo, 'lib'), match: '.version.js.sync-plugin-' });
// KILL: the process ends (SIGKILL) right after its first rename away from R44_KILL_AFTER_RENAME_FROM:
// a sync killed between the two renames of its switch.
const KILL = path.join(PRELOADS, 'kill.cjs');
fs.writeFileSync(KILL, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const from = process.env.R44_KILL_AFTER_RENAME_FROM ? path.resolve(process.env.R44_KILL_AFTER_RENAME_FROM) : null;
if (from) {
  const renameSync = fs.renameSync;
  fs.renameSync = function (f, t, ...rest) {
    const r = renameSync.call(this, f, t, ...rest);
    if (path.resolve(String(f)) === from) process.kill(process.pid, 'SIGKILL');
    return r;
  };
}
syncBuiltinESMExports();
`);

// ---------- 1. an entry point that is a folder ----------

test('WP-5/R44 (1) an entry point that is a folder is refused: by a sync that would publish it, by a sync with nothing to change, and by --check', () => {
  const repo = sourcesAt();
  // the sources' bin/wl-stop-guard, which hooks.json runs, becomes a 0755 folder holding a README
  folderAt(path.join(repo, 'bin', 'wl-stop-guard'));
  const before = snapshot(path.join(repo, 'plugin'));
  const r = sync(repo);
  assert.equal(r.code, 1, `a sync refuses to publish a folder for bin/wl-stop-guard: ${r.out}`);
  assert.match(r.out, /bin\/wl-stop-guard/, r.out);
  assert.deepEqual(snapshot(path.join(repo, 'plugin')), before, 'plugin/ is as it was');
  // the copy the same: nothing to change, and the entry point still a folder
  folderAt(path.join(repo, 'plugin', 'bin', 'wl-stop-guard'));
  const check = sync(repo, '--check');
  assert.equal(check.code, 1, `--check fails: ${check.out}`);
  assert.match(check.out, /bin\/wl-stop-guard/, check.out);
  const noop = sync(repo);
  assert.equal(noop.code, 1, `a sync with nothing to change refuses too: ${noop.out}`);
  assert.match(noop.out, /bin\/wl-stop-guard/, noop.out);
});

// ---------- 2. entry points checked with nothing to change ----------

test('WP-5/R44 (2) the entry points hooks.json names are checked even when nothing changed: a missing command fails --check and a sync with nothing to change', () => {
  const repo = sourcesAt();
  const hooks = path.join(repo, 'plugin', 'hooks', 'hooks.json');
  const o = readJson(hooks);
  o.hooks.Stop[0].hooks.push({ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/bin/wl-gone"', timeout: 10 });
  fs.writeFileSync(hooks, `${JSON.stringify(o, null, 2)}\n`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 1, `--check fails on a command hooks.json names and the copy lacks: ${check.out}`);
  assert.match(check.out, /bin\/wl-gone/, check.out);
  const r = sync(repo);
  assert.equal(r.code, 1, `so does a sync with nothing to change: ${r.out}`);
  assert.match(r.out, /bin\/wl-gone/, r.out);
});

// ---------- 3. no rollback ----------

test('WP-5/R44 (3) a sync that validated one version and is held as it begins to publish refuses once another has published a newer one: no rollback, and it says to run the sync again', async () => {
  const repo = sourcesAt();
  setVersion(repo, '0.2.1');
  const marks = tmpDir('wl-r44-marks-');
  const a = started(repo, publishing(repo, marks));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || a.done, 30000, 'the first sync validates its copy and begins to publish');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the first sync was held as it began to publish 0.2.1: ${a.out()}`);
  setVersion(repo, '0.2.2');
  const b = started(repo);
  await until(() => b.done, 30000, 'the second sync publishes 0.2.2');
  fs.writeFileSync(path.join(marks, 'go'), '');
  const [ra, rb] = await Promise.all([a.exit, b.exit]);
  assert.equal(rb.code, 0, `the second sync published 0.2.2:\n${rb.out}`);
  assert.equal(ra.code, 1, `the first sync, resumed, refuses rather than publish 0.2.1 over it:\n${ra.out}`);
  assert.match(ra.out, /run the sync again/i, ra.out);
  const versions = versionsOf(repo);
  assert.deepEqual([...new Set(Object.values(versions))], ['0.2.2'], `the plugin and the generated files stay at 0.2.2: ${JSON.stringify(versions, null, 1)}`);
  assert.equal(sync(repo, '--check').code, 0);
  assert.deepEqual(leftovers(repo), [], 'and no build or old copy is left');
});

// ---------- 4. the marketplace edited during a build ----------

test('WP-5/R44 (4) an edit to the marketplace made while a sync builds is kept, or the sync refuses: it is not overwritten by what the sync read at its start', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const market = path.join(repo, '.claude-plugin', 'marketplace.json');
  const marks = tmpDir('wl-r44-marks-');
  const a = started(repo, paused(marks, { within: repo, match: 'copies.js' }));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || a.done, 30000, 'the sync builds');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the sync was held mid-build: ${a.out()}`);
  const m = readJson(market);
  m.metadata = { ...(m.metadata ?? {}), description: 'edited while the sync built' };
  fs.writeFileSync(market, `${JSON.stringify(m, null, 2)}\n`);
  fs.writeFileSync(path.join(marks, 'go'), '');
  const ra = await a.exit;
  assert.equal(readJson(market).metadata?.description, 'edited while the sync built', `the edit is kept (the sync ${ra.code === 0 ? 'finished' : 'refused'}):\n${ra.out}`);
  if (ra.code !== 0) assert.match(ra.out, /chang|again/i, ra.out);
});

// ---------- 5. an empty plugin/evals/results ----------

test('WP-5/R44 (5) an empty plugin/evals/results, which eval.sh makes before an eval, survives a rebuild', () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7'); // so the sync rebuilds the copy
  const results = path.join(repo, 'plugin', 'evals', 'results');
  fs.mkdirSync(results, { recursive: true });
  const r = sync(repo);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(results) && fs.statSync(results).isDirectory(), `plugin/evals/results is still there:\n${r.out}`);
});

// ---------- 6. the plugin's own files edited during a sync ----------

test("WP-5/R44 (6) an edit to the plugin's own files (its hooks, an eval case) made while a sync runs is kept, or the sync refuses", async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const marks = tmpDir('wl-r44-marks-');
  const a = started(repo, publishing(repo, marks));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || a.done, 30000, 'the sync validates its copy and begins to publish');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the sync was held as it began to publish: ${a.out()}`);
  const hooks = path.join(repo, 'plugin', 'hooks', 'hooks.json');
  const o = readJson(hooks);
  o.description = 'edited while the sync ran';
  fs.writeFileSync(hooks, `${JSON.stringify(o, null, 2)}\n`);
  const evalCase = path.join(repo, 'plugin', 'evals', 'buried-asks', 'case.yaml');
  fs.appendFileSync(evalCase, '\n# edited while the sync ran\n');
  fs.writeFileSync(path.join(marks, 'go'), '');
  const ra = await a.exit;
  const said = `(the sync ${ra.code === 0 ? 'finished' : 'refused'}):\n${ra.out}`;
  assert.equal(readJson(hooks).description, 'edited while the sync ran', `the edit to the hooks is kept ${said}`);
  assert.match(fs.readFileSync(evalCase, 'utf8'), /edited while the sync ran/, `the edit to the eval case is kept ${said}`);
  if (ra.code !== 0) assert.match(ra.out, /chang|again/i, ra.out);
});

// ---------- 7. a sync killed between its two renames ----------

test('WP-5/R44 (7) a sync killed between the two renames of its switch leaves plugin/ missing; the next sync restores it from the complete copy that sync moved aside, says so, and syncs', () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const killed = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs')], {
    cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, NODE_OPTIONS: `--require "${KILL}"`, R44_KILL_AFTER_RENAME_FROM: path.join(repo, 'plugin') },
  });
  assert.equal(killed.signal, 'SIGKILL', `the sync was killed as it moved plugin/ aside: ${killed.stdout}${killed.stderr}`);
  assert.ok(!fs.existsSync(path.join(repo, 'plugin')), 'plugin/ is missing');
  assert.ok(leftovers(repo).some((n) => /\.old-/.test(n)), `the old copy is beside it: ${leftovers(repo)}`);
  const r = sync(repo);
  assert.equal(r.code, 0, `the next sync repairs it: ${r.out}`);
  assert.match(r.out, /restored/i, `saying it restored plugin/ from the copy left aside:\n${r.out}`);
  assert.equal(sync(repo, '--check').code, 0, 'plugin/ is complete and matches its sources');
  assert.deepEqual([...new Set(Object.values(versionsOf(repo)))], ['9.8.7']);
  assert.deepEqual(leftovers(repo), [], 'and nothing is left beside it');
});
