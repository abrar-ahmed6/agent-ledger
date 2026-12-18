// Tests first for WP-5/R42: Codex round 43's four P2s in normal use (docs/reviews/2026-12-02/
// round43-codex-*.md, the union in round43-codex-verdict.json): the sync lock of WP-5/R41 had corners of
// its own. The owner's choice, "Drop the lock, one round": "Sync replaces each file atomically (write a
// temp file, then rename) and never empties a folder, so two syncs at once write the same complete files
// and need no lock, wait or timeout. install.sh syncs before anything else, and the rollback advice no
// longer depends on the numbers differing."
//   1. scripts/sync-plugin.mjs takes no lock and waits for nothing: every file it writes goes to a
//      temporary file of its own beside it and is renamed into place, and a folder is never emptied
//      first, so a sync held up anywhere loses nothing to another, and a reader during a sync finds
//      every file there, whole; its temporary files are named so an older sync's clean-up
//      (version.js.tmp-<pid>) can't take them;
//   2. install.sh --user syncs before it does anything else, so a sync that fails changes nothing;
//   3. a record of this very copy (the same version, check runner and ledger format) and a ledger newer
//      than it knows still get this folder's advice, in wl ready and in the refusal.
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them. A
// sync held after its Nth change in a folder, and the files a sync renames into place, come from
// preloads given through NODE_OPTIONS. A record a hook of this version would not write is written with
// lib/store.js's own writer, and a ledger in a newer format is this one with its version changed.
// WP-5/R43 (round 44, "Build beside, then swap") builds the new copy beside the plugin and switches to it
// by renames, so a sync makes no change inside plugin/lib before the switch: the reader test now holds
// the sync after its tenth change in the repository, mid-build, where it held it after its third in
// plugin/lib (tests/version-skew-r44.test.js has the tests of R43).
//
// Each test fails on wl before WP-5/R42.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CEILING, ROOT, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, readJson, tmpDir, onThisMac } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '42424242-aaaa-4aaa-8aaa-000000000042';
const VERSION = readJson(path.join(ROOT, 'package.json')).version;
const HERE = fs.realpathSync(ROOT);
const BIN = path.join(ROOT, 'bin', 'wl');
const OLDER_CLEAN_UP = /^version\.js\.tmp-\d+$/; // the temporary files WP-5/R40's and R41's syncs remove

// ---------- PATH, repositories and syncs ----------

function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
const NODE_DIR = tmpDir('wl-r42-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r42-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return fs.realpathSync(dir);
}
/** A checkout of this repository at `dir`: the sources, and what install.sh needs. */
function checkoutAt(dir = tmpDir('wl-r42-checkout-')) {
  sourcesAt(dir);
  fs.copyFileSync(path.join(ROOT, 'install.sh'), path.join(dir, 'install.sh'));
  fs.chmodSync(path.join(dir, 'install.sh'), 0o755);
  fs.copyFileSync(path.join(ROOT, 'scripts', 'settings-hooks.mjs'), path.join(dir, 'scripts', 'settings-hooks.mjs'));
  fs.mkdirSync(path.join(dir, 'rules'));
  fs.copyFileSync(path.join(ROOT, 'rules', 'engineering.md'), path.join(dir, 'rules', 'engineering.md'));
  git(dir, 'init', '-q');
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
/** A `claude` that records its calls and does nothing else, first on PATH. */
function fakeClaude() {
  const dir = tmpDir('wl-r42-claude-');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/bash\necho "$*" >> "${log}"\n`);
  fs.chmodSync(path.join(dir, 'claude'), 0o755);
  return { dir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}

// ---------- the preloads ----------

const PRELOADS = tmpDir('wl-r42-preload-');
// PAUSE: after the R42_PAUSE_AFTER-th call that changes something in R42_PAUSE_IN (a folder made, a file
// opened for writing, written, copied, renamed, removed or its mode changed), the process says so in
// R42_READY and waits for R42_GO (at most 30 s): a sync held up there.
const PAUSE = path.join(PRELOADS, 'pause.cjs');
fs.writeFileSync(PAUSE, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const within = process.env.R42_PAUSE_IN ? path.resolve(process.env.R42_PAUSE_IN) : null;
if (within) {
  const after = Number(process.env.R42_PAUSE_AFTER || 1);
  const write = fs.writeFileSync;
  const exists = fs.existsSync;
  let n = 0;
  const inside = (p) => { try { const r = path.resolve(String(p)); return r === within || r.startsWith(within + path.sep); } catch { return false; } };
  const changed = (what, p) => {
    if (!inside(p) || ++n !== after) return;
    write(process.env.R42_READY, process.pid + ' ' + what + ' ' + p + '\n');
    const end = Date.now() + 30000;
    while (!exists(process.env.R42_GO) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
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
const paused = (within, after, marks) => ({
  NODE_OPTIONS: `--require "${PAUSE}"`, R42_PAUSE_IN: within, R42_PAUSE_AFTER: String(after), R42_READY: path.join(marks, 'ready'), R42_GO: path.join(marks, 'go'),
});
// RENAMES: the path of every file renamed, one a line, in R42_RENAMES: the temporary files a sync renames into place.
const RENAMES = path.join(PRELOADS, 'renames.cjs');
fs.writeFileSync(RENAMES, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const log = process.env.R42_RENAMES;
if (log) {
  const renameSync = fs.renameSync;
  const append = fs.appendFileSync;
  fs.renameSync = function (from, to, ...rest) {
    append(log, path.resolve(String(from)) + '\n');
    return renameSync.call(this, from, to, ...rest);
  };
}
syncBuiltinESMExports();
`);

// ---------- the session and its commands ----------

function project() {
  const repo = gitRepo('wl-r42-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
/** A wl command of the copy `bin` as the agent's shell runs it in this session: attended, with its session id. */
function command(bin, s, args) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: s.repo,
    env: {
      PATH: pathOf(), HOME: tmpDir('wl-r42-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR,
      CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SESSION,
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const ledgerFile = (s) => path.join(s.repo, '.git', 'agent-ledger', 'ledger.json');
/** What a command said of the copies, on stderr. */
const notice = (r) => r.stderr.split('\n').filter((l) => /hooks run|can't tell|this session's record/.test(l)).join('\n');
/** This session's record, as a hook would leave it (attended), changed by `fn`, written with the ledger's own writer. */
function seed(s, fn) {
  update(ledgerPaths(resolveLedgerDir(s.repo, { ...process.env, GIT_CEILING_DIRECTORIES: CEILING })), (L) => {
    const now = new Date().toISOString();
    L.sessions[SESSION] ??= { first: now, pid: null, cwd: s.repo, attended: true, gen: 1 };
    L.sessions[SESSION].last_seen = now;
    fn(L.sessions[SESSION]);
  });
}
/** The ledger as a wl that knows format `v` leaves it: its header says `v` (wl's own writer refuses to). */
function formatOf(s, v) {
  const L = readJson(ledgerFile(s));
  L.version = v;
  fs.writeFileSync(ledgerFile(s), JSON.stringify(L, null, 2));
}

// ---------- 1. syncs: no lock, nothing lost, nothing seen empty ----------

test('WP-5/R42 (1) a slow sync loses nothing to another: one held after its first change while a second runs from start to end, both finish, and the plugin copy matches its sources', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const marks = tmpDir('wl-r42-marks-');
  const first = started(repo, paused(repo, 1, marks));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || first.done, 30000, 'the first sync makes its first change');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the first sync was held after its first change: ${first.out()}`);
  const second = started(repo);
  await until(() => second.done, 30000, 'the second sync runs to its end while the first is held');
  fs.writeFileSync(path.join(marks, 'go'), '');
  const [a, b] = await Promise.all([first.exit, second.exit]);
  assert.equal(b.code, 0, `the second sync finished:\n${b.out}`);
  assert.equal(a.code, 0, `the first sync, held up, finished too, having lost nothing:\n${a.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, `the plugin copy matches its sources:\n${check.out}`);
});

test('WP-5/R42 (1) no lock folder is made or waited on: none is there while a sync runs, and a folder an older sync held, with a running pid, holds nothing up', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const marks = tmpDir('wl-r42-marks-');
  const held = started(repo, paused(repo, 1, marks));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || held.done, 30000, 'the sync makes its first change');
  const locks = fs.readdirSync(repo).filter((n) => /lock/i.test(n));
  fs.writeFileSync(path.join(marks, 'go'), '');
  const done = await held.exit;
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(locks, [], 'no lock folder is made while a sync runs');
  // the folder a sync of WP-5/R41 held, its pid running: no lock to this sync, which neither waits nor touches it
  fs.mkdirSync(path.join(repo, '.sync-plugin.lock.tmp'));
  fs.writeFileSync(path.join(repo, '.sync-plugin.lock.tmp', 'pid'), `${process.pid}\n`);
  setVersion(repo, '9.8.8');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs')], { cwd: repo, encoding: 'utf8', timeout: 110000, env: { ...process.env, SYNC_PLUGIN_LOCK_WAIT_MS: '200000' } });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `the sync ran: ${r.stdout}${r.stderr}`);
  assert.ok(ms < onThisMac(10000), `without waiting: ${ms} ms`);
  assert.match(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), /'9\.8\.8'/);
  assert.equal(fs.readFileSync(path.join(repo, '.sync-plugin.lock.tmp', 'pid'), 'utf8'), `${process.pid}\n`, 'the folder is left as it was');
});

test("WP-5/R42 (1) a reader during a sync finds every file of the plugin's lib/ there, whole, the old file or the new: no folder is emptied first", async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  // five source files change, so the sync replaces six files in plugin/lib (with lib/version.js)
  for (const f of ['answers.js', 'audit.js', 'budget.js', 'classify.js', 'errors.js']) fs.appendFileSync(path.join(repo, 'lib', f), '\n// changed for this test\n');
  const files = fs.readdirSync(path.join(repo, 'lib')).filter((f) => f.endsWith('.js'));
  const old = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(repo, 'plugin', 'lib', f), 'utf8')]));
  // held mid-sync, after its tenth change in the repository: since WP-5/R43 that is in the copy it
  // builds beside plugin/, which a reader never sees until the switch (it was the third in plugin/lib)
  const marks = tmpDir('wl-r42-marks-');
  const run = started(repo, paused(repo, 10, marks));
  await until(() => fs.existsSync(path.join(marks, 'ready')) || run.done, 30000, 'the sync makes ten changes');
  assert.ok(fs.existsSync(path.join(marks, 'ready')), `the sync was held mid-sync, after ten changes: ${run.out()}`);
  const seen = Object.fromEntries(files.map((f) => {
    try { return [f, fs.readFileSync(path.join(repo, 'plugin', 'lib', f), 'utf8')]; } catch { return [f, null]; }
  }));
  fs.writeFileSync(path.join(marks, 'go'), '');
  const done = await run.exit;
  assert.equal(done.code, 0, done.out);
  for (const f of files) {
    const now = fs.readFileSync(path.join(repo, 'lib', f), 'utf8');
    assert.ok(seen[f] !== null, `plugin/lib/${f} was there mid-sync`);
    assert.ok(seen[f] === old[f] || seen[f] === now, `plugin/lib/${f} was whole mid-sync, the old file or the new`);
  }
  assert.equal(sync(repo, '--check').code, 0);
});

test("WP-5/R42 (1) the temporary files a sync renames into place are its own, named so an older sync's clean-up (version.js.tmp-<pid>) never matches them", () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const log = path.join(tmpDir('wl-r42-renames-'), 'renames.log');
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs')], {
    cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, NODE_OPTIONS: `--require "${RENAMES}"`, R42_RENAMES: log },
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  const paths = (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n').filter(Boolean);
  const temps = paths.map((p) => path.basename(p));
  assert.ok(temps.length > 0, 'the sync renames its files into place');
  assert.deepEqual(temps.filter((n) => OLDER_CLEAN_UP.test(n)), [], `none is named as an older sync's clean-up takes: ${temps.join(', ')}`);
  assert.equal(new Set(paths).size, paths.length, `each is its own, one for each file it writes: ${paths.join(', ')}`);
});

// ---------- 2. install.sh syncs first ----------

test('WP-5/R42 (2) install.sh --user syncs before anything else: when the sync fails, it says why and changes nothing (no rules link, no plugin, no wl link)', () => {
  const repo = checkoutAt();
  setVersion(repo, '01.2.3'); // a version the sync refuses
  const home = tmpDir('wl-r42-home-');
  const claude = fakeClaude();
  const i = spawnSync('bash', [path.join(repo, 'install.sh'), '--user'], { encoding: 'utf8', timeout: 60000, env: { PATH: pathOf(claude.dir), HOME: home } });
  assert.notEqual(i.status, 0, `install.sh stops: ${i.stdout}${i.stderr}`);
  assert.deepEqual(fs.readdirSync(home), [], `nothing was made in HOME:\n${i.stdout}${i.stderr}`);
  assert.equal(claude.calls(), '', 'claude was not called');
  assert.match(i.stderr, /01\.2\.3[^\n]*SemVer|SemVer[^\n]*01\.2\.3/, `it says why: ${i.stderr}`);
});

// ---------- 3. equal numbers still get the advice ----------

test("WP-5/R42 (3) a record of this very copy (the same version, check runner and ledger format) and a ledger newer than it knows: wl ready and the refusal both give this folder's advice", () => {
  const s = project();
  seed(s, (rec) => { rec.copy = { version: VERSION, runner: CHECK_RUNNER, format: LEDGER_VERSION, root: HERE }; });
  formatOf(s, LEDGER_VERSION + 1);
  const ready = command(BIN, s, ['ready']);
  assert.equal(ready.code, 0, ready.stderr);
  const advice = /(?:Restore|Update) the [^]*?each kind of install\./.exec(notice(ready));
  assert.ok(advice, `wl ready gives this folder's advice:\n${ready.stderr}`);
  assert.ok(advice[0].includes(HERE), `naming the folder: ${advice[0]}`);
  assert.match(advice[0], new RegExp(`format ${LEDGER_VERSION + 1}\\b`));
  const w = command(BIN, s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}${w.stderr}`);
  assert.match(w.stderr, /newer/);
  assert.ok(w.stderr.includes(advice[0]), `the refusal keeps the advice wl ready gives:\n${advice[0]}\n---\n${w.stderr}`);
});
