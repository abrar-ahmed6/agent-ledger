// Tests first for WP-5/R41: Codex round 42's two P2s in normal use (docs/reviews/2026-12-02/
// round42-codex-*.md, the union in round42-codex-verdict.json), the first round under the owner's
// stopping rule (A-108, docs/review-rules.md). The owner's choice, "Fix them, one round": "Both are
// small: a sync removes only temporary files whose own process has ended, so two syncs at once can't
// break each other, and the refusal keeps the folder's recovery advice."
//   1. two syncs at once from one checkout don't break each other: a sync of these sources takes an
//      exclusive lock first (a folder, .sync-plugin.lock.tmp, holding its pid, made with mkdir), so a
//      second one waits for the first; a lock whose process has ended is taken over, and a live one is
//      waited on with a bound, after which the sync exits 1 saying another sync (pid N) is running
//      (install.sh --user, which runs the sync, stops with it); and a sync removes a temporary file of
//      lib/version.js only when the process that wrote it has ended;
//   2. after a multi-session rollback (another session upgraded the shared ledger, then this folder's
//      wl rolled back, so the recorded copy's own format is below the ledger's too), the refusal of a
//      command that records keeps the folder's advice the comparison gives, as wl ready says it.
//
// WP-5/R42 (round 43, the owner's "Drop the lock") took the lock out: a sync now writes each file
// through a temporary file of its own and a rename, and never empties a folder, so two syncs at once
// write the same complete files with no lock, wait or timeout (tests/version-skew-r43.test.js has its
// tests). The four tests of (1) were rewritten to that, each keeping its "WP-5/R41 (1)" and saying in
// the rest of its name what it now checks: two syncs at once both finish, neither waiting; temporary
// files of either name are kept while their process runs and removed once it has ended; and a lock
// folder WP-5/R41 left, whether its process has ended or still runs, holds nothing up (install.sh
// --user, which syncs first, included). The test of (2) stands as written.
// WP-5/R43 (round 44, "Build beside, then swap"): a sync builds a whole copy beside the plugin and
// switches to it, so the temporary files left in the copy go with the copy it replaces; the test of
// temporary files now finds them kept or removed beside the sources' generated files, and none left in
// the copy (tests/version-skew-r44.test.js has the tests of R43).
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them.
// A sync made to stop just before its rename comes from a preload given through NODE_OPTIONS. A record a
// hook of this version would not write is written with lib/store.js's own writer, and a ledger in a
// newer format is this one with its version changed.
//
// Each test failed on wl before WP-5/R41.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CEILING, ROOT, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, readJson, tmpDir, onThisMac } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '41414141-aaaa-4aaa-8aaa-000000000041';
const HERE = fs.realpathSync(ROOT);
const BIN = path.join(ROOT, 'bin', 'wl');
const LOCK = '.sync-plugin.lock.tmp'; // in the sources' folder

// ---------- PATH, repositories and syncs ----------

function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
const NODE_DIR = tmpDir('wl-r41-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r41-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return fs.realpathSync(dir);
}
/** A checkout of this repository at `dir`: the sources, and what install.sh needs. */
function checkoutAt(dir = tmpDir('wl-r41-checkout-')) {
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
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr };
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
/** A pid whose process has ended: a node run to its end and reaped. */
function endedPid() {
  const r = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.throws(() => process.kill(r.pid, 0), { code: 'ESRCH' }, `pid ${r.pid} has ended`);
  return r.pid;
}
/** A lock folder in `repo`, as a sync of pid `pid` holds it. */
function lockHeldBy(repo, pid) {
  fs.mkdirSync(path.join(repo, LOCK));
  fs.writeFileSync(path.join(repo, LOCK, 'pid'), `${pid}\n`);
}
/** A `claude` that records its calls and does nothing else, first on PATH. */
function fakeClaude() {
  const dir = tmpDir('wl-r41-claude-');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/bash\necho "$*" >> "${log}"\n`);
  fs.chmodSync(path.join(dir, 'claude'), 0o755);
  return { dir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}

// PAUSE: where it renames a file onto R41_PAUSE_AT, the process says so (R41_READY) and waits for R41_GO
// (at most 30 s) before it renames: the moment between a sync's temporary write and its rename, held open.
const PAUSE = path.join(tmpDir('wl-r41-preload-'), 'pause.cjs');
fs.writeFileSync(PAUSE, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const target = process.env.R41_PAUSE_AT ? path.resolve(process.env.R41_PAUSE_AT) : null;
if (target) {
  const renameSync = fs.renameSync;
  fs.renameSync = function (from, to, ...rest) {
    if (typeof to === 'string' && path.resolve(to) === target) {
      fs.writeFileSync(process.env.R41_READY, String(process.pid));
      const end = Date.now() + 30000;
      while (!fs.existsSync(process.env.R41_GO) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return renameSync.call(this, from, to, ...rest);
  };
}
syncBuiltinESMExports();
`);

// ---------- the session and its commands ----------

function project() {
  const repo = gitRepo('wl-r41-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
/** A wl command of the copy `bin` as the agent's shell runs it in this session: attended, with its session id. */
function command(bin, s, args) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: s.repo,
    env: {
      PATH: pathOf(), HOME: tmpDir('wl-r41-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR,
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

// ---------- 1. two syncs at once ----------

test('WP-5/R41 (1) two syncs at once from one checkout both finish, neither waiting for the other, and the plugin copy matches its sources', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const marks = tmpDir('wl-r41-marks-');
  const ready = path.join(marks, 'ready');
  const go = path.join(marks, 'go');
  const first = started(repo, { NODE_OPTIONS: `--require "${PAUSE}"`, R41_PAUSE_AT: path.join(repo, 'lib', 'version.js'), R41_READY: ready, R41_GO: go });
  await until(() => fs.existsSync(ready) || first.done, 30000, 'the first sync reaches its rename');
  assert.ok(fs.existsSync(ready), `the first sync stopped before its rename: ${first.out()}`);
  const second = started(repo);
  await until(() => second.done, 30000, 'the second sync runs to its end while the first is held');
  fs.writeFileSync(go, '');
  const [a, b] = await Promise.all([first.exit, second.exit]);
  assert.equal(a.code, 0, `the first sync finished:\n${a.out}`);
  assert.equal(b.code, 0, `the second sync finished:\n${b.out}`);
  assert.doesNotMatch(b.out, /wait|another sync/i, `the second did not wait for the first:\n${b.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, `the plugin copy matches its sources:\n${check.out}`);
  assert.ok(!fs.existsSync(path.join(repo, LOCK)), 'and no lock folder was made');
});

test("WP-5/R41 (1) a sync keeps a temporary file whose process is still running, of either name (its own or an older sync's), and removes one whose process has ended", () => {
  const repo = sourcesAt();
  const live = process.pid;
  const ended = endedPid();
  const dirs = [path.join(repo, 'lib'), path.join(repo, 'plugin', 'lib')];
  // an older sync's (WP-5/R40, R41) and this sync's own (WP-5/R42)
  const names = (pid) => [`version.js.tmp-${pid}`, `.answers.js.sync-plugin-${pid}.tmp`];
  for (const dir of dirs) for (const pid of [live, ended]) for (const n of names(pid)) fs.writeFileSync(path.join(dir, n), "export const VERSION = '0.0.1';\n");
  const r = sync(repo);
  assert.equal(r.code, 0, r.out);
  // beside the sources' generated files: kept while their process runs, removed, and said, once it has ended
  const lib = path.join(repo, 'lib');
  for (const n of names(live)) assert.ok(fs.existsSync(path.join(lib, n)), `lib/${n}, the file of a running process (pid ${live}), is kept:\n${r.out}`);
  for (const n of names(ended)) assert.ok(!fs.existsSync(path.join(lib, n)), `lib/${n}, the file of an ended process (pid ${ended}), is removed:\n${r.out}`);
  for (const n of names(ended)) assert.ok(r.out.includes(n), `it says what it removed (${n}):\n${r.out}`);
  // in the copy, none is left: since WP-5/R43 a sync builds a whole copy and switches to it, and the
  // copy it replaces, with whatever was left in it, is removed
  const all = [...names(live), ...names(ended)];
  assert.deepEqual(fs.readdirSync(path.join(repo, 'plugin', 'lib')).filter((n) => all.includes(n)), [], `plugin/lib holds none of them:\n${r.out}`);
});

test('WP-5/R41 (1) a lock folder that an ended sync of WP-5/R41 left is no lock: the sync runs at once, and leaves the folder as it was', () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const ended = endedPid();
  lockHeldBy(repo, ended);
  const t0 = Date.now();
  const r = sync(repo);
  const ms = Date.now() - t0;
  assert.equal(r.code, 0, r.out);
  assert.ok(ms < onThisMac(10000), `at once: ${ms} ms`);
  assert.doesNotMatch(r.out, /lock|wait/i, `it says nothing of a lock:\n${r.out}`);
  assert.equal(fs.readFileSync(path.join(repo, LOCK, 'pid'), 'utf8'), `${ended}\n`, 'the folder is left as it was');
  assert.match(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), /'9\.8\.7'/);
  assert.equal(sync(repo, '--check').code, 0);
});

test('WP-5/R41 (1) a lock folder a running process holds holds nothing up: the sync runs at once and finishes, and so does install.sh --user, which syncs first', () => {
  const repo = checkoutAt();
  setVersion(repo, '9.8.7');
  lockHeldBy(repo, process.pid);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs')], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `the sync runs: ${r.stdout}${r.stderr}`);
  assert.ok(ms < onThisMac(10000), `at once: ${ms} ms`);
  assert.match(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), /'9\.8\.7'/);
  assert.equal(fs.readFileSync(path.join(repo, LOCK, 'pid'), 'utf8'), `${process.pid}\n`, 'the folder is left as it was');
  // install.sh --user syncs first, then links the rules and enables the plugin, all of it
  setVersion(repo, '9.8.8');
  const claude = fakeClaude();
  const home = tmpDir('wl-r41-home-');
  const i = spawnSync('bash', [path.join(repo, 'install.sh'), '--user'], { encoding: 'utf8', timeout: 60000, env: { PATH: pathOf(claude.dir), HOME: home } });
  assert.equal(i.status, 0, `install.sh finishes: ${i.stdout}${i.stderr}`);
  assert.match(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), /'9\.8\.8'/, 'having synced');
  assert.equal(fs.realpathSync(path.join(home, '.claude', 'CLAUDE.md')), path.join(repo, 'rules', 'engineering.md'));
  assert.equal(fs.realpathSync(path.join(home, '.local', 'bin', 'wl')), path.join(repo, 'bin', 'wl'));
  assert.match(claude.calls(), /plugin marketplace add/, 'and enabled the plugin');
});

// ---------- 2. the refusal keeps the folder's advice ----------

test("WP-5/R41 (2) after a multi-session rollback, the refusal of a command that records keeps the folder's advice that wl ready gives", () => {
  // this session's hooks last ran this folder's wl at another version, format 3; another session
  // upgraded the shared ledger to format 4; then this folder's wl rolled back, still at format 3
  const s = project();
  seed(s, (rec) => { rec.copy = { version: '0.2.1', runner: CHECK_RUNNER, format: LEDGER_VERSION, root: HERE }; });
  formatOf(s, LEDGER_VERSION + 1);
  const ready = command(BIN, s, ['ready']);
  assert.equal(ready.code, 0, ready.stderr);
  const advice = /(?:Restore|Update) the [^]*?each kind of install\./.exec(notice(ready));
  assert.ok(advice, `wl ready gives the folder's advice:\n${ready.stderr}`);
  assert.ok(advice[0].includes(HERE), `naming the folder: ${advice[0]}`);
  const w = command(BIN, s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}${w.stderr}`);
  assert.match(w.stderr, /newer/);
  assert.ok(w.stderr.includes(advice[0]), `the refusal keeps the advice wl ready gives:\n${advice[0]}\n---\n${w.stderr}`);
});
