// Tests first for WP-5/R40: Codex round 41's three P2s in WP-5/R39's version check
// (docs/reviews/2026-12-02/round41-codex-*.md, the union in round41-codex-verdict.json). The owner's
// choice, "Fix them, one round": "Write lib/version.js atomically, and import it so a broken or missing
// value reads as 'version unknown' instead of crashing every hook. Give the right advice after a format
// rollback, and read the format once."
//   1. lib/version.js: an empty one, or one with no VERSION export, reads as "version unknown" (the
//      can't-tell path), never a load failure of wl or its hooks; a sync killed after it wrote the
//      file's temporary copy leaves the file whole, as it was, and the next sync finishes the job;
//   2. after a same-folder rollback of the ledger format, nothing promises that the session's next hook
//      refreshes its record, as that hook refuses the newer ledger too: reads and writes say to restore
//      the newer wl in this folder, and a newer copy in another folder is named, quoted, to run;
//   3. the newer-format refusal reads the ledger's format once: an upgrade between two reads can't make
//      the format it names and the copy it recommends disagree.
//
// The copies of wl are made from this checkout's files, as tests/version-skew.test.js makes them. A
// record a hook of this version would not write is written with lib/store.js's own writer, and a ledger
// in a newer format is this one with its version changed. A sync killed part way, and another wl
// upgrading the ledger in the middle of a command, come from preloads given through NODE_OPTIONS.
//
// Each test fails on wl before WP-5/R40.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, STATE_DIR, TEST_TMP, gitRepo, hostTranscript, readJson, tmpDir } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '40404040-aaaa-4aaa-8aaa-000000000040';
const HERE = fs.realpathSync(ROOT);
const BIN = path.join(ROOT, 'bin', 'wl');
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- PATH and copies ----------

function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
const NODE_DIR = tmpDir('wl-r40-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
/** A copy of this checkout's wl at `dir` (bin, lib, skills, package.json), its real path returned. */
function copyAt(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['bin', 'lib', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true, dereference: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  return fs.realpathSync(dir);
}
/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r40-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return fs.realpathSync(dir);
}
const sync = (repo, ...args) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs'), ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const versionOf = (bin) => spawnSync(process.execPath, [bin, 'version'], { cwd: tmpDir('wl-r40-cwd-'), encoding: 'utf8', timeout: 60000 });

// ---------- the preloads ----------

const PRELOADS = tmpDir('wl-r40-preload-');
// KILL: the process ends (SIGKILL) where it writes R40_KILL_AT: an in-place write is cut off a third of
// the way first, as a kill or a full disk leaves it; a rename onto it ends before it happens, so a
// temporary file written beside it is all that was written.
const KILL = path.join(PRELOADS, 'kill.cjs');
fs.writeFileSync(KILL, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const target = process.env.R40_KILL_AT ? path.resolve(process.env.R40_KILL_AT) : null;
if (target) {
  const is = (f) => { try { return typeof f === 'string' && path.resolve(f) === target; } catch { return false; } };
  const die = () => process.kill(process.pid, 'SIGKILL');
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = function (f, data, ...rest) {
    if (is(f)) {
      const bytes = Buffer.from(typeof data === 'string' ? data : String(data));
      writeFileSync.call(fs, f, bytes.subarray(0, Math.floor(bytes.length / 3)));
      die();
    }
    return writeFileSync.call(this, f, data, ...rest);
  };
  const copyFileSync = fs.copyFileSync;
  fs.copyFileSync = function (from, to, ...rest) {
    if (is(to)) { writeFileSync.call(fs, to, ''); die(); }
    return copyFileSync.call(this, from, to, ...rest);
  };
  const renameSync = fs.renameSync;
  fs.renameSync = function (from, to, ...rest) {
    if (is(to)) die();
    return renameSync.call(this, from, to, ...rest);
  };
}
syncBuiltinESMExports();
`);
// UPGRADE: right after the first look at R40_UPGRADE_LEDGER's header (an open of the file, then a read
// of it), another wl upgrades that ledger to format R40_UPGRADE_TO, as a newer copy's write would.
const UPGRADE = path.join(PRELOADS, 'upgrade.cjs');
fs.writeFileSync(UPGRADE, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const real = (f) => { try { return fs.realpathSync(f); } catch { return path.resolve(f); } };
const file = process.env.R40_UPGRADE_LEDGER ? real(process.env.R40_UPGRADE_LEDGER) : null;
const to = Number(process.env.R40_UPGRADE_TO || 0);
if (file && to) {
  const fds = new Set();
  let done = false;
  const openSync = fs.openSync;
  fs.openSync = function (f, ...rest) {
    const fd = openSync.call(this, f, ...rest);
    if (!done && typeof f === 'string' && real(f) === file) fds.add(fd);
    return fd;
  };
  const closeSync = fs.closeSync;
  fs.closeSync = function (fd, ...rest) { fds.delete(fd); return closeSync.call(this, fd, ...rest); };
  const readSync = fs.readSync;
  fs.readSync = function (fd, ...rest) {
    const n = readSync.call(this, fd, ...rest);
    if (!done && fds.has(fd)) {
      done = true;
      const L = JSON.parse(fs.readFileSync(file, 'utf8'));
      L.version = to;
      fs.writeFileSync(file, JSON.stringify(L, null, 2));
    }
    return n;
  };
}
syncBuiltinESMExports();
`);
const withPreload = (preload, faults) => ({ NODE_OPTIONS: `--require "${preload}"`, ...faults });

// ---------- the session, its hooks and its commands ----------

function project() {
  const repo = gitRepo('wl-r40-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
/** One of the copy `bin`'s hooks, attended, as Claude Code runs it: its output. */
function hook(bin, s, event, name, extra = {}) {
  const env = {
    PATH: pathOf(), HOME: tmpDir('wl-r40-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR,
    CLAUDE_PID: '999940', CLAUDE_CODE_SESSION_ATTENDED: '1',
  };
  const r = spawnSync(process.execPath, [bin, 'hook', event], {
    cwd: s.repo, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ session_id: SESSION, transcript_path: s.transcript, cwd: s.repo, hook_event_name: name, ...extra }),
  });
  assert.equal(r.status, 0, `the ${event} hook of ${bin} exits 0: ${r.stdout}${r.stderr}`);
  return { raw: r.stdout, stderr: r.stderr };
}
const start = (bin, s) => hook(bin, s, 'session-start', 'SessionStart', { source: 'startup' });
/** A wl command of the copy `bin` as the agent's shell runs it in this session: attended, with its session id. */
function command(bin, s, args, { env = {} } = {}) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd: s.repo,
    env: {
      PATH: pathOf(), HOME: tmpDir('wl-r40-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR,
      CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SESSION, ...env,
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const ledgerFile = (s) => path.join(s.repo, '.git', 'agent-ledger', 'ledger.json');
const ledgerOf = (s) => readJson(ledgerFile(s));
const recordOf = (s) => ledgerOf(s).sessions[SESSION];
/** What a command said of the copies, on stderr. */
const notice = (r) => r.stderr.split('\n').filter((l) => /hooks run|can't tell|this session's record/.test(l)).join('\n');
function says(r, ...facts) {
  const n = notice(r);
  for (const f of facts) assert.match(n, f instanceof RegExp ? f : new RegExp(esc(f)), `it says ${f}:\n${n || r.stderr || '(nothing)'}`);
}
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
  const L = ledgerOf(s);
  L.version = v;
  fs.writeFileSync(ledgerFile(s), JSON.stringify(L, null, 2));
}

// ---------- 1. lib/version.js that holds no version ----------

/** A copy whose lib/version.js is `text`: wl version, its hooks and the commands, in and out of its sessions. */
function versionUnknown(text, what) {
  const broken = copyAt(path.join(tmpDir('wl-r40-broken-'), 'Broken Copy'));
  fs.writeFileSync(path.join(broken, 'lib', 'version.js'), text);
  const bin = path.join(broken, 'bin', 'wl');
  const file = path.join(broken, 'lib', 'version.js');
  const v = versionOf(bin);
  assert.equal(v.stdout, `wl (version unknown): check runner ${CHECK_RUNNER}, ledger format ${LEDGER_VERSION}, at ${broken}\n`, `${what}: wl version says the version is unknown:\n${v.stdout}${v.stderr}`);
  assert.equal(v.status, 1, `${what}: and fails, saying why`);
  assert.ok(v.stderr.includes(file), `${what}: it names ${file}: ${v.stderr}`);
  assert.doesNotMatch(v.stderr, /SyntaxError|does not provide an export|ERR_/, `${what}: no load failure`);
  // the copy's hooks: the session start records the copy, its version unknown, and a prompt is captured
  const s = project();
  start(bin, s);
  assert.deepEqual(recordOf(s)?.copy, { version: null, runner: CHECK_RUNNER, format: LEDGER_VERSION, root: broken }, `${what}: the record`);
  const p = hook(bin, s, 'prompt', 'UserPromptSubmit', { prompt: 'Add a footer to the landing page.' });
  assert.match(p.raw, /captured A-1/, `${what}: the ask is captured: ${p.raw}`);
  // this checkout's wl in that session: can't tell, as the record names no version
  const w = command(BIN, s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `${what}: refused: ${w.stdout}${w.stderr}`);
  says(w, /can't tell/, /no version/);
  const r = command(BIN, s, ['status']);
  assert.equal(r.code, 0, `${what}: ${r.stderr}`);
  says(r, /can't tell/);
  // the copy's own commands, in a session whose hooks run this checkout: can't tell, naming the file
  const t = project();
  start(BIN, t);
  const own = command(bin, t, ['new', 'Not recorded']);
  assert.equal(own.code, 1, `${what}: refused: ${own.stdout}${own.stderr}`);
  says(own, /can't tell/, file);
  const ownRead = command(bin, t, ['status']);
  assert.equal(ownRead.code, 0, `${what}: ${ownRead.stderr}`);
  says(ownRead, /can't tell/);
  assert.ok(!ledgerOf(t).packages.some((pk) => pk.title === 'Not recorded') && !ledgerOf(s).packages.some((pk) => pk.title === 'Not recorded'), `${what}: nothing was recorded`);
}

test("WP-5/R40 (1) an empty lib/version.js reads as version unknown, never a load failure: wl version says so, naming the file; the copy's hooks record it and capture a prompt; a command it runs, or one run in its session, is can't tell", () => {
  versionUnknown('', 'an empty lib/version.js');
});

test("WP-5/R40 (1) a lib/version.js with no VERSION export reads as version unknown the same way: wl version, the copy's hooks, and the commands in and out of its sessions", () => {
  versionUnknown("// a constant under another name\nexport const VERISON = '0.2.0';\n", 'a lib/version.js with no VERSION export');
});

// ---------- 1. an interrupted sync ----------

test('WP-5/R40 (1) a sync killed after it wrote the temporary copy of lib/version.js leaves lib/version.js whole, as it was, and wl still loads it; the next sync finishes, and no temporary file is left', () => {
  const repo = sourcesAt();
  const constant = path.join(repo, 'lib', 'version.js');
  const before = fs.readFileSync(constant, 'utf8');
  const pkg = readJson(path.join(repo, 'package.json'));
  const was = pkg.version; // the release this checkout is, before the fixture raises it
  pkg.version = '9.8.7';
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  const killed = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs')], {
    cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, ...withPreload(KILL, { R40_KILL_AT: constant }) },
  });
  assert.equal(killed.signal, 'SIGKILL', `the sync was killed where it writes lib/version.js: ${killed.stdout}${killed.stderr}`);
  assert.equal(fs.readFileSync(constant, 'utf8'), before, 'lib/version.js is whole, as it was');
  const v = versionOf(path.join(repo, 'bin', 'wl'));
  assert.equal(v.status, 0, `wl still loads it: ${v.stderr}`);
  assert.ok(v.stdout.startsWith(`wl ${was}: `), `wl still reports the version it had: ${v.stdout}`);
  const again = sync(repo);
  assert.equal(again.code, 0, again.out);
  assert.match(fs.readFileSync(constant, 'utf8'), /^export const VERSION = '9\.8\.7';$/m);
  for (const dir of [path.join(repo, 'lib'), path.join(repo, 'plugin', 'lib')]) {
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('version.js') && n !== 'version.js'), [], `no temporary file is left in ${dir}`);
  }
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
});

// ---------- 2. the advice after a format rollback ----------

test("WP-5/R40 (2) after a same-folder rollback of the ledger format, nothing promises that the next hook refreshes the record: reads and writes say to restore the newer wl in this folder; a newer copy in another folder is named, quoted, to run", () => {
  const four = LEDGER_VERSION + 1;
  const s = project();
  seed(s, (rec) => { rec.copy = { version: '0.3.0', runner: CHECK_RUNNER, format: four, root: HERE }; });
  formatOf(s, four);
  const r = command(BIN, s, ['status']);
  assert.equal(r.code, 0, r.stderr);
  const n = notice(r);
  assert.doesNotMatch(n, /next hook[^.]*record/i, `no hook can refresh the record, as each refuses the format-${four} ledger too:\n${n}`);
  assert.match(n, /restore the newer wl in this folder/i, n);
  assert.ok(n.includes(HERE), `it names the folder: ${n}`);
  assert.match(n, new RegExp(`format ${four}\\b`), n);
  const w = command(BIN, s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}${w.stderr}`);
  assert.match(w.stderr, /newer/);
  assert.match(w.stderr, /restore the newer wl in this folder/i, w.stderr);
  assert.ok(w.stderr.includes(HERE), `the refusal names the folder: ${w.stderr}`);
  // the newer copy in another folder: named, quoted, to run, by a read and by the refusal
  const t = project();
  const other = path.join(tmpDir('wl-r40-newer-'), 'Format Four', 'agent-ledger');
  seed(t, (rec) => { rec.copy = { version: '0.3.0', runner: CHECK_RUNNER, format: four, root: other }; });
  formatOf(t, four);
  for (const args of [['status'], ['new', 'Not recorded']]) {
    const c = command(BIN, t, args);
    assert.ok(c.stderr.includes(`Run '${other}/bin/wl' in place of wl`), `wl ${args[0]} names the newer copy to run: ${c.stderr}`);
    assert.doesNotMatch(notice(c), /next hook[^.]*record/i);
  }
});

// ---------- 3. the format, read once ----------

test('WP-5/R40 (3) the newer-format refusal reads the ledger\'s format once: another wl upgrading the ledger between two reads can\'t make the format it names and the copy it recommends disagree', () => {
  const four = LEDGER_VERSION + 1;
  const five = LEDGER_VERSION + 2;
  const s = project();
  const knowsFour = path.join(tmpDir('wl-r40-four-'), 'agent-ledger');
  seed(s, (rec) => { rec.copy = { version: '0.3.0', runner: CHECK_RUNNER, format: four, root: knowsFour }; });
  formatOf(s, four);
  const w = command(BIN, s, ['new', 'Not recorded'], { env: withPreload(UPGRADE, { R40_UPGRADE_LEDGER: ledgerFile(s), R40_UPGRADE_TO: String(five) }) });
  assert.equal(w.code, 1, `refused: ${w.stdout}${w.stderr}`);
  assert.equal(ledgerOf(s).version, five, 'another wl upgraded the ledger during the command');
  const said = /is format v(\d+)/.exec(w.stderr);
  assert.ok(said, `the refusal names the ledger's format: ${w.stderr}`);
  const named = Number(said[1]);
  const recommended = w.stderr.includes(`Run ${knowsFour}/bin/wl in place of wl`);
  assert.equal(recommended, named <= four, `the refusal names format ${named}, and the copy that knows format ${four} is ${recommended ? '' : 'not '}recommended:\n${w.stderr}`);
});
