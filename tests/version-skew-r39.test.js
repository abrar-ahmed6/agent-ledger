// Tests first for WP-5/R38: the owner's A-102, "Simplify the check, one round", after Codex round 39
// (docs/reviews/2026-12-02/round39-codex-*.md) found five P2s in how the session start guessed, from
// PATH, which wl the agent's shell would run. The owner's card: "Stop guessing from PATH. The hooks
// write their copy's version and path into the session's ledger record, and every wl command compares
// itself with it. It says when they differ, and refuses to record evidence when the check runner or
// ledger format differs, naming the copy to run. No PATH lookup, child process or time budget is left,
// so these five go. One version number and the sync check stay."
//
// The design (the conductor's brief for WP-5/R38):
//   (c) the hooks record the copy running them in the session's ledger record: its version, check
//       runner, ledger format and real root, in the write they already make, nothing spawned and
//       nothing waited for;
//   (d) a wl command run in an attended session (CLAUDE_CODE_SESSION_ATTENDED=1, as Claude Code sets it
//       in the agent's shell) compares itself with this session's record:
//       - the same root, or the same version, check runner and ledger format: nothing said (V3);
//       - another version, the same runner and format: a notice on stderr naming both copies and which
//         is older, the recorded copy's wl to run (quoted where a shell would split it), and
//         docs/onboarding.md step 3; the command runs;
//       - another check runner or ledger format: a command that records is refused with that notice;
//         one that only reads runs with it;
//       - an attended session whose record names no copy, or names one that can't be read: can't tell,
//         with why; a command that records is refused (the ledger fails closed), one that reads runs;
//       - no session, or an unattended one: nothing to compare, nothing said;
//   and the session start no longer looks at PATH, spawns nothing for the copies and waits for nothing.
// Round 39's five are written as properties that now hold.
//
// The copies of wl are made from this checkout's files, as tests/version-skew.test.js makes them, their
// version, check runner or ledger format changed where a test says so. A record the hooks of this
// version would not write (no copy, a malformed one) is written by the test with lib/store.js's own
// writer. Faults a real process can't make on demand come from a preload given through NODE_OPTIONS.
// WP-5/R39 (round 40, tests/version-skew-r40.test.js) changed the design above in three places, none of
// which a test here depends on: the same root is compared like any other (a difference there is from
// before an in-place change), a record only wl commands made is not compared, and a version on either
// side that is not SemVer 2.0.0 is can't tell. A copy takes its version from lib/version.js, which
// copyAt sets with package.json's.
//
// Each test fails on wl before WP-5/R38.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, readJson, tmpDir, onShortBudget, onThisMac } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '38383838-aaaa-4aaa-8aaa-000000000038';
const VERSION = readJson(path.join(ROOT, 'package.json')).version;
const HERE = fs.realpathSync(ROOT);
const BIN = path.join(ROOT, 'bin', 'wl');
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- PATH and copies ----------

function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
const NODE_DIR = tmpDir('wl-r38-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
function wlLink(target) {
  const d = tmpDir('wl-r38-bin-');
  fs.symlinkSync(target, path.join(d, 'wl'));
  return d;
}
const RUNNER_LINE = (n) => `export const CHECK_RUNNER = ${n};`;
const FORMAT_LINE = (n) => `export const LEDGER_VERSION = ${n};`;
function edit(file, from, to) {
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(src.includes(from), `${file} no longer has: ${from}`);
  fs.writeFileSync(file, src.replace(from, to));
}
/**
 * A copy of this checkout's wl at `dir` (bin, lib, skills, package.json), its version (package.json's
 * and lib/version.js's, which the copy takes since WP-5/R39), check runner or ledger format changed when given.
 */
function copyAt(dir, { version, runner, format, plugin = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['bin', 'lib', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true, dereference: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  if (plugin) for (const d of ['.claude-plugin', 'hooks']) fs.cpSync(path.join(ROOT, 'plugin', d), path.join(dir, d), { recursive: true });
  if (version !== undefined) {
    const pkg = readJson(path.join(dir, 'package.json'));
    pkg.version = version;
    fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
    const constant = path.join(dir, 'lib', 'version.js');
    const line = /^export const VERSION = .*;$/m;
    assert.match(fs.readFileSync(constant, 'utf8'), line, `${constant} holds the version`);
    fs.writeFileSync(constant, fs.readFileSync(constant, 'utf8').replace(line, () => `export const VERSION = '${version}';`));
  }
  if (runner !== undefined) edit(path.join(dir, 'lib', 'evidence.js'), RUNNER_LINE(CHECK_RUNNER), RUNNER_LINE(runner));
  if (format !== undefined) edit(path.join(dir, 'lib', 'store.js'), FORMAT_LINE(LEDGER_VERSION), FORMAT_LINE(format));
  return dir;
}

// ---------- the preload: a slow realpath, an EIO at stat, a slow read, a log of what is spawned ----------

const PRELOAD = path.join(tmpDir('wl-r38-preload-'), 'faults.cjs');
fs.writeFileSync(PRELOAD, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const env = process.env;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const is = (f, want) => { try { return typeof f === 'string' && path.resolve(f) === want; } catch { return false; } };
const ms = Number(env.R38_SLOW_MS || 0);
if (env.R38_SLOW_REALPATH) {
  const want = path.resolve(env.R38_SLOW_REALPATH);
  const wrap = (real) => function (f, ...rest) { if (is(f, want)) pause(ms); return real.call(this, f, ...rest); };
  const native = fs.realpathSync.native;
  fs.realpathSync = wrap(fs.realpathSync);
  fs.realpathSync.native = wrap(native);
}
if (env.R38_EIO_STAT) {
  const want = path.resolve(env.R38_EIO_STAT);
  const fail = (f, call) => Object.assign(new Error('EIO: i/o error, ' + call + " '" + f + "' (injected by the test)"), { code: 'EIO', errno: -5, syscall: call, path: f });
  for (const name of ['statSync', 'accessSync']) {
    const real = fs[name];
    fs[name] = function (f, ...rest) { if (is(f, want)) throw fail(f, name); return real.call(this, f, ...rest); };
  }
}
if (env.R38_SLOW_FILE) {
  const want = path.resolve(env.R38_SLOW_FILE);
  const real = fs.readFileSync;
  fs.readFileSync = function (f, ...rest) { if (is(f, want)) pause(ms); return real.call(this, f, ...rest); };
}
if (env.R38_SPAWN_LOG) {
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    const real = cp[name];
    cp[name] = function (file, args, ...rest) { fs.appendFileSync(env.R38_SPAWN_LOG, JSON.stringify([name, file, Array.isArray(args) ? args : []]) + '\n'); return real.call(this, file, args, ...rest); };
  }
}
syncBuiltinESMExports();
`);

// ---------- the session start, and wl as the agent runs it ----------

function project() {
  const repo = gitRepo('wl-r38-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
const base = (s, extra = {}) => ({
  HOME: tmpDir('wl-r38-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR, ...extra,
});
/** An attended session start of the copy `bin` (the hooks' copy), with `PATH`. Its output, how long it took, and the ledger after it. */
function start(bin, s, { PATH = pathOf(), env = {}, faults = null } = {}) {
  const e = base(s, { PATH, CLAUDE_PID: '999938', CLAUDE_CODE_SESSION_ATTENDED: '1', ...env, ...(faults ? { NODE_OPTIONS: `--require "${PRELOAD}"`, ...faults } : {}) });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [bin, 'hook', 'session-start'], {
    cwd: s.repo, env: e, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ session_id: SESSION, transcript_path: s.transcript, cwd: s.repo, hook_event_name: 'SessionStart', source: 'startup' }),
  });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `a session start always exits 0: ${r.stderr}`);
  return { raw: r.stdout, stderr: r.stderr, ms };
}
/** wl as the agent's shell runs it in this attended session: the copy `bin`, this session's id, Claude Code's attended mark. */
function wl(bin, s, args, { PATH = pathOf(), attended = true, session = SESSION, env = {}, faults = null } = {}) {
  const e = base(s, {
    PATH, ...(attended ? { CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDECODE: '1' } : {}), ...(session ? { CLAUDE_CODE_SESSION_ID: session } : {}),
    ...env, ...(faults ? { NODE_OPTIONS: `--require "${PRELOAD}"`, ...faults } : {}),
  });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: s.repo, env: e, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 };
}
const ledgerOf = (s) => readJson(path.join(s.repo, '.git', 'agent-ledger', 'ledger.json'));
/** Change this session's record as the ledger's own writer does (for records this version's hooks would not write). */
function seed(s, fn) {
  const p = ledgerPaths(resolveLedgerDir(s.repo, { ...process.env, GIT_CEILING_DIRECTORIES: CEILING }));
  update(p, (L) => {
    const now = new Date().toISOString();
    L.sessions[SESSION] ??= { first: now, pid: null, cwd: s.repo, attended: true, gen: 1 };
    L.sessions[SESSION].last_seen = now;
    fn(L.sessions[SESSION]);
  });
}
/** The copy-comparison lines a command printed on stderr (they start "wl: " and speak of the copy the hooks run). */
const notice = (r) => r.stderr.split('\n').filter((l) => /hooks run|this session's hooks|can't tell/.test(l)).join('\n');
function quiet(r, what) {
  assert.equal(notice(r), '', `${what}: nothing said about the copies:\n${r.stderr}`);
}
function says(text, ...facts) {
  for (const f of facts) assert.match(text, f instanceof RegExp ? f : new RegExp(esc(f)), `says ${f}:\n${text || '(nothing)'}`);
}
const recorded = (dir) => readJson(path.join(dir, 'package.json')).version;

// ---------- (c) the record ----------

test('WP-5/R38 (c) the session start records the copy running its hooks in the session\'s ledger record: version, check runner, ledger format and real root; and it says nothing of PATH', () => {
  const s = project();
  // the hooks' copy run through a linked folder: its root is recorded by its real path
  const linked = path.join(tmpDir('wl-r38-linked-'), 'agent-ledger');
  fs.symlinkSync(ROOT, linked);
  const r = start(path.join(linked, 'bin', 'wl'), s, { PATH: pathOf() });
  const copy = ledgerOf(s).sessions[SESSION]?.copy;
  assert.ok(copy && typeof copy === 'object', `the session's record has the copy: ${JSON.stringify(ledgerOf(s).sessions[SESSION])}`);
  assert.equal(copy.version, VERSION);
  assert.equal(copy.runner, CHECK_RUNNER);
  assert.equal(copy.format, LEDGER_VERSION);
  assert.equal(copy.root, HERE, 'the real root, not the linked one');
  assert.equal(r.raw, '', `an empty ledger's session start says nothing, of PATH or of copies: ${r.raw}`);
  const metric = fs.readFileSync(path.join(s.repo, '.git', 'agent-ledger', 'metrics.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(metric.copies_ms, undefined, 'nothing was compared at the session start, so nothing is timed');
});

// ---------- (d) the comparison, at each command ----------

test('WP-5/R38 (d) a command of the same copy, or of a copy with the same version, check runner and ledger format: nothing said, and it records', () => {
  for (const [what, hooks] of [['the same copy', BIN], ['another copy at the same numbers', path.join(copyAt(tmpDir('wl-r38-same-')), 'bin', 'wl')]]) {
    const s = project();
    start(hooks, s);
    assert.ok(ledgerOf(s).sessions[SESSION]?.copy, `${what}: the record names the copy the hooks run`);
    quiet(wl(BIN, s, ['status']), `${what}: wl status`);
    const w = wl(BIN, s, ['new', 'Recorded by a matching copy']);
    assert.equal(w.code, 0, `${what}: ${w.stderr}`);
    quiet(w, `${what}: wl new`);
  }
});

test('WP-5/R38 (d) another version, the same check runner and ledger format: a notice naming both copies, which is older and the recorded wl to run, quoted; the command runs', () => {
  const s = project();
  const hooksCopy = copyAt(path.join(tmpDir('wl-r38-older-'), 'Hooks Copy'), { version: '0.0.1' });
  start(path.join(hooksCopy, 'bin', 'wl'), s);
  const w = wl(BIN, s, ['new', 'Recorded by a newer copy']);
  assert.equal(w.code, 0, `the command runs: ${w.stderr}`);
  const n = notice(w);
  says(n, HERE, VERSION, hooksCopy, '0.0.1', /older/, 'docs/onboarding.md step 3');
  assert.ok(ledgerOf(s).packages.some((p) => p.title === 'Recorded by a newer copy'), 'and it recorded');
  // the wl it names to run works as printed, through a shell
  const run = /Run (.+?) in place of wl/.exec(n);
  assert.ok(run, `it names the recorded copy's wl to run ("Run <it> in place of wl"): ${n}`);
  const ran = spawnSync('/bin/sh', ['-c', `${run[1]} version`], { encoding: 'utf8', env: { PATH: pathOf() } });
  assert.equal(ran.status, 0, `as printed: ${run[1]} version\n${ran.stderr}`);
  assert.match(ran.stdout, /^wl 0\.0\.1: /);
});

test('WP-5/R38 (d) another check runner or ledger format: a command that records is refused with that notice, one that reads runs with it; an unattended command, or one with no session, is not compared', () => {
  for (const [what, opts, word] of [['an earlier check runner', { runner: CHECK_RUNNER - 1 }, /check runner/], ['an earlier ledger format', { format: LEDGER_VERSION - 1 }, /ledger format/]]) {
    const s = project();
    const hooksCopy = copyAt(tmpDir('wl-r38-differ-'), opts);
    start(path.join(hooksCopy, 'bin', 'wl'), s);
    const w = wl(BIN, s, ['new', `Not to be recorded (${what})`]);
    assert.equal(w.code, 1, `${what}: a command that records is refused: ${w.stdout}${w.stderr}`);
    says(notice(w), /refus/, word, hooksCopy, 'docs/onboarding.md step 3');
    assert.ok(!ledgerOf(s).packages.some((p) => p.title.startsWith('Not to be recorded')), `${what}: nothing was recorded`);
    for (const args of [['status'], ['ready'], ['render']]) {
      const r = wl(BIN, s, args);
      assert.equal(r.code, 0, `${what}: wl ${args[0]} reads, and runs: ${r.stderr}`);
      says(notice(r), word, hooksCopy);
    }
    // no attended mark, or no session: nothing to compare, nothing said
    for (const [how, o] of [['unattended', { attended: false }], ['no session', { session: '' }]]) {
      const r = wl(BIN, s, ['new', `Recorded ${how} (${what})`], o);
      assert.equal(r.code, 0, `${what}, ${how}: ${r.stderr}`);
      quiet(r, `${what}, ${how}`);
    }
  }
});

test("WP-5/R38 (d) an attended session whose record names no copy, or one that can't be read: can't tell, with why; a command that records is refused, as the ledger fails closed; one that reads runs", () => {
  for (const [what, set, why] of [
    ['a record that names no copy', () => {}, /no copy|names no copy/],
    ['a copy that is not an object', (rec) => { rec.copy = 'wl 0.2.0'; }, /copy/],
    ['a copy with no check runner', (rec) => { rec.copy = { version: VERSION, format: LEDGER_VERSION, root: HERE }; }, /check runner/],
  ]) {
    const s = project();
    seed(s, set);
    const w = wl(BIN, s, ['new', `Not to be recorded (${what})`]);
    assert.equal(w.code, 1, `${what}: refused: ${w.stdout}${w.stderr}`);
    says(notice(w), /can't tell/, why, /refus/, /fails closed/);
    const r = wl(BIN, s, ['status']);
    assert.equal(r.code, 0, `${what}: wl status runs: ${r.stderr}`);
    says(notice(r), /can't tell/, why);
  }
});

// ---------- nothing of PATH, nothing spawned, nothing waited for ----------

test('WP-5/R38 the code has no PATH lookup, no child process and no --wl-compare; the session start spawns nothing for the copies', () => {
  const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  for (const f of ['lib/copies.js', 'lib/cli.js', 'lib/hooks.js']) {
    assert.doesNotMatch(src(f), /--wl-compare/, `${f} has no --wl-compare`);
    assert.doesNotMatch(src(f), /\bcopies_ms\b|\bCOPIES_MS\b|compareCopies|withCopiesLine/, `${f} has no session-start comparison`);
  }
  assert.doesNotMatch(src('lib/copies.js'), /child_process|\bspawn\(/, 'lib/copies.js spawns nothing');
  for (const f of ['lib/copies.js', 'lib/cli.js']) assert.doesNotMatch(src(f), /\benv\.PATH\b/, `${f} reads no PATH`);
  // and at run time: an attended session start spawns no node and nothing with --wl-compare
  const log = path.join(tmpDir('wl-r38-spawns-'), 'spawns.jsonl');
  fs.writeFileSync(log, '');
  start(BIN, project(), { PATH: pathOf(wlLink(path.join(copyAt(tmpDir('wl-r38-other-'), { version: '0.0.1' }), 'bin', 'wl'))), faults: { R38_SPAWN_LOG: log } });
  const spawned = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(spawned.filter(([, file, args]) => file === process.execPath || args.includes('--wl-compare')), [], `nothing of the copies is spawned: ${JSON.stringify(spawned)}`);
});

// ---------- round 39's five, as properties that now hold ----------

test('WP-5/R38 round 39 (1): an empty PATH entry, or .. after a link, changes nothing: the copy compared is the one running', () => {
  const s = project();
  const hooksCopy = copyAt(tmpDir('wl-r38-r1-'), { version: '0.0.1' });
  // a PATH a shell reads otherwise than path.resolve: an empty entry, and .. after a link to another folder
  const elsewhere = tmpDir('wl-r38-elsewhere-');
  const link = path.join(tmpDir('wl-r38-linkdir-'), 'away');
  fs.symlinkSync(elsewhere, link);
  const odd = ['', `${link}/../bin`, wlLink(BIN), NODE_DIR, ...QUIET_PATH].join(path.delimiter);
  const r = start(path.join(hooksCopy, 'bin', 'wl'), s, { PATH: odd });
  assert.doesNotMatch(r.raw, /wl on PATH/, `the session start does not look at PATH: ${r.raw}`);
  for (const PATH of [odd, pathOf()]) {
    const w = wl(BIN, s, ['status'], { PATH });
    says(notice(w), hooksCopy, '0.0.1', HERE);
  }
});

test('WP-5/R38 round 39 (2): a PATH entry whose real path would block holds neither a session start nor a command, as nothing looks there', () => {
  const s = project();
  const stuck = wlLink(path.join(copyAt(tmpDir('wl-r38-r2-'), { version: '0.0.1' }), 'bin', 'wl'));
  const faults = { R38_SLOW_REALPATH: path.join(stuck, 'wl'), R38_SLOW_MS: '100000' };
  const r = start(BIN, s, { PATH: pathOf(stuck), faults });
  assert.ok(r.ms < onThisMac(10000), `the session start ended in ${r.ms} ms: past the host's 10 s, its output would be lost`);
  assert.ok(ledgerOf(s).sessions[SESSION]?.copy, 'and it recorded the copy');
  const w = wl(BIN, s, ['status'], { PATH: pathOf(stuck), faults });
  assert.ok(w.ms < onThisMac(10000), `wl status took ${w.ms} ms`);
  assert.equal(w.code, 0, w.stderr);
});

test('WP-5/R38 round 39 (3): the session start waits on nothing before its ledger write, even on a short budget', () => {
  const s = project();
  // a PATH copy whose package.json takes 100 s to read, and a hook budget of 2 s
  const slow = copyAt(tmpDir('wl-r38-r3-'), { version: '0.0.1' });
  const r = onShortBudget((env) => {
    const x = start(BIN, s, {
      PATH: pathOf(wlLink(path.join(slow, 'bin', 'wl'))), env,
      faults: { R38_SLOW_FILE: path.join(slow, 'package.json'), R38_SLOW_MS: '100000' },
    });
    return { ...x, stdout: x.raw };
  }, 2000);
  assert.doesNotMatch(r.raw, /out of time|Ledger capture failed/, `the ledger write had its time: ${r.raw}`);
  assert.ok(ledgerOf(s).sessions[SESSION]?.copy, `the session start wrote its record: ${r.raw}`);
});

test('WP-5/R38 round 39 (4): a plugin in a folder that looks like Claude Code\'s cache gets no guessed plugin update: the notice names its wl to run', () => {
  const s = project();
  // a plugin read in place from a checkout whose path ends in cache/<x>/<y>/<z>
  const plugin = copyAt(path.join(tmpDir('wl-r38-r4-'), 'worktrees', 'cache', 'team', 'repo', 'plugin'), { version: '0.0.1', plugin: true });
  // round 38's comparison, with this checkout's newer wl on PATH, told this session to run claude plugin update repo@team
  const r = start(path.join(plugin, 'bin', 'wl'), s, { PATH: pathOf(wlLink(BIN)), env: { CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_CODE_PLUGIN_CACHE_DIR: tmpDir('wl-r38-cachedir-') } });
  assert.doesNotMatch(r.raw, /claude plugin update/, `the session start guesses no plugin update: ${r.raw}`);
  const w = wl(BIN, s, ['status']);
  const n = notice(w);
  says(n, plugin, '0.0.1', `${plugin}/bin/wl`);
  assert.doesNotMatch(n, /claude plugin update/, 'no plugin update is guessed from a path');
});

test('WP-5/R38 round 39 (5): an error at stat or the exec check on a PATH entry changes nothing: the copy compared is the one running', () => {
  const s = project();
  const hooksCopy = copyAt(tmpDir('wl-r38-r5-'), { version: '0.0.1' });
  start(path.join(hooksCopy, 'bin', 'wl'), s);
  const first = wlLink(path.join(copyAt(tmpDir('wl-r38-r5-first-')), 'bin', 'wl'));
  const w = wl(BIN, s, ['status'], { PATH: pathOf(first, path.join(ROOT, 'bin')), faults: { R38_EIO_STAT: path.join(first, 'wl') } });
  assert.equal(w.code, 0, w.stderr);
  says(notice(w), hooksCopy, '0.0.1', HERE);
});
