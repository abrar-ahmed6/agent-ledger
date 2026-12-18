// Tests for WP-5/R36: Codex round 38's six P2 findings in WP-5/R35's comparison of the copies of wl,
// and in the version check of scripts/sync-plugin.mjs (docs/reviews/2026-12-02/round38-codex-*.md).
// Findings 5 and 6 stand as they were written:
//   5. sync-plugin.mjs takes SemVer 2.0.0's grammar only (01.2.3, 1.2.3-.., 1.2.3-alpha..1 refused);
//   6. which copy is older follows SemVer's section 11 for pre-releases.
// Findings 1 to 4 were about the session start's comparison of the hooks' copy with the wl a shell would
// find on PATH, which WP-5/R38 (the owner's A-102, after Codex round 39) removed: the hooks now record
// their copy in the session's ledger record, and each wl command, run in an attended Claude Code shell,
// compares itself with it (lib/copies.js). Their tests were rewritten to the new design, each keeping its
// "WP-5/R36 (n)" and saying in the rest of its name what it now checks:
//   1. no PATH lookup: the copy compared is the one running the command, whatever PATH holds;
//   2. a record that can't be read is can't tell, with why, never a match;
//   3. and 3b. nothing is spawned or waited for at the session start, even with a PATH copy whose reads
//      would take 11 s or never return (a FIFO nobody writes to): it ends with its own output and the
//      record, and its process exits;
//   4a. the recorded copy's wl to run, and the command a message spells, are quoted where a shell would
//      split them, and work as printed; 4b. no plugin update command is guessed from a path.
//
// The copies of wl are made from this checkout's files, as tests/version-skew.test.js makes them. A
// record this version's hooks would not write is written with lib/store.js's own writer. A read that
// takes 11 s comes from a preload given through NODE_OPTIONS.
// WP-5/R39 (round 40): a copy takes its version from lib/version.js, which sync-plugin.mjs writes from
// package.json, so a copy's version is set in both, and every version-bearing file of (5) includes the
// two lib/version.js; a recorded version that is not SemVer 2.0.0 is can't tell, so (2)'s version that
// is a number is said to be that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, readJson, tmpDir, onThisMac } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '36363636-aaaa-4aaa-8aaa-000000000036';
const VERSION = readJson(path.join(ROOT, 'package.json')).version;
const HERE = fs.realpathSync(ROOT);
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- PATH and copies, as tests/version-skew.test.js has them ----------

function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
const NODE_DIR = tmpDir('wl-r36-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
function wlLink(target) {
  const d = tmpDir('wl-r36-bin-');
  fs.symlinkSync(target, path.join(d, 'wl'));
  return d;
}
function setVersion(root, version) {
  const file = path.join(root, 'package.json');
  const pkg = readJson(file);
  pkg.version = version;
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}
/** Set the version a copy of wl takes, its lib/version.js, as sync-plugin.mjs writes it (WP-5/R39). */
function setConstant(root, version) {
  const file = path.join(root, 'lib', 'version.js');
  const src = fs.readFileSync(file, 'utf8');
  const line = /^export const VERSION = .*;$/m;
  assert.match(src, line, `${file} holds the version`);
  fs.writeFileSync(file, src.replace(line, () => `export const VERSION = '${version}';`));
}
/** A copy of this checkout's wl at `dir` (bin, lib, skills, package.json), at `version` (package.json's and lib/version.js's); `plugin` adds its manifest and hooks, `checkout` makes it a git checkout. */
function copyAt(dir, { version, plugin = false, checkout = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['bin', 'lib', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true, dereference: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  if (plugin) for (const d of ['.claude-plugin', 'hooks']) fs.cpSync(path.join(ROOT, 'plugin', d), path.join(dir, d), { recursive: true });
  if (version !== undefined) {
    setVersion(dir, version);
    setConstant(dir, version);
  }
  if (checkout) git(dir, 'init', '-q');
  return dir;
}
/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r36-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return dir;
}
const sync = (repo, ...args) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs'), ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

// ---------- the preload: a realpath that fails, a read that is slow ----------

const PRELOAD = path.join(tmpDir('wl-r36-preload-'), 'faults.cjs');
fs.writeFileSync(PRELOAD, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const env = process.env;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const named = (f, set) => { try { return typeof f === 'string' && set.has(path.resolve(f)); } catch { return false; } };
// R36_REALPATH_EIO: paths (':'-separated) whose real path can't be resolved; stat and the exec check still pass
const eio = new Set((env.R36_REALPATH_EIO || '').split(':').filter(Boolean).map((f) => path.resolve(f)));
if (eio.size) {
  const fail = (f) => Object.assign(new Error('EIO: i/o error, realpath ' + "'" + f + "'" + ' (injected by the test)'), { code: 'EIO', errno: -5, syscall: 'realpath', path: f });
  const sync = (real) => function (f, ...rest) { if (named(f, eio)) throw fail(f); return real.call(this, f, ...rest); };
  const cb = (real) => function (f, ...rest) { if (!named(f, eio)) return real.call(this, f, ...rest); const done = rest.pop(); process.nextTick(done, fail(f)); };
  const realSync = fs.realpathSync, realSyncNative = fs.realpathSync.native, realCb = fs.realpath, realCbNative = fs.realpath.native, realP = fs.promises.realpath;
  fs.realpathSync = sync(realSync);
  fs.realpathSync.native = sync(realSyncNative);
  fs.realpath = cb(realCb);
  fs.realpath.native = cb(realCbNative);
  fs.promises.realpath = async function (f, ...rest) { if (named(f, eio)) throw fail(f); return realP.call(this, f, ...rest); };
}
// R36_SLOW_FILE, R36_SLOW_MS: a file whose every read takes that long first
const slow = new Set(env.R36_SLOW_FILE ? [path.resolve(env.R36_SLOW_FILE)] : []);
const ms = Number(env.R36_SLOW_MS || 0);
if (slow.size && ms > 0) {
  const readSync = fs.readFileSync, readCb = fs.readFile, readP = fs.promises.readFile;
  fs.readFileSync = function (f, ...rest) { if (named(f, slow)) pause(ms); return readSync.call(this, f, ...rest); };
  fs.readFile = function (f, ...rest) { if (!named(f, slow)) return readCb.call(this, f, ...rest); setTimeout(() => readCb.call(fs, f, ...rest), ms); };
  fs.promises.readFile = async function (f, ...rest) { if (named(f, slow)) await new Promise((r) => setTimeout(r, ms)); return readP.call(this, f, ...rest); };
}
syncBuiltinESMExports();
`);

// ---------- the session, its hooks and its commands ----------

const BIN = path.join(ROOT, 'bin', 'wl');
function project() {
  const repo = gitRepo('wl-r36-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
/**
 * An attended session start of the copy `bin`, the hooks' copy, with `PATH`; `faults` go to the
 * preload. Its output (the agent's context, the owner's message, raw) and how long it took, in ms.
 */
function start(bin, s, { PATH = pathOf(), home = tmpDir('wl-r36-home-'), env = {}, faults = null } = {}) {
  const e = {
    PATH, HOME: home, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR, CLAUDE_PID: '999936',
    CLAUDE_CODE_SESSION_ATTENDED: '1', ...env, ...(faults ? { NODE_OPTIONS: `--require "${PRELOAD}"`, ...faults } : {}),
  };
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [bin, 'hook', 'session-start'], {
    cwd: s.repo, env: e, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ session_id: SESSION, transcript_path: s.transcript, cwd: s.repo, hook_event_name: 'SessionStart', source: 'startup' }),
  });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `a session start always exits 0: ${r.stderr}`);
  const out = r.stdout.trim() ? JSON.parse(r.stdout) : {};
  return { raw: r.stdout, context: out.hookSpecificOutput?.additionalContext ?? '', message: out.systemMessage ?? '', ms };
}
/** A wl command of the copy `bin` as the agent's shell runs it in this session: attended, with its session id. */
function command(bin, s, args, { PATH = pathOf(), env = {} } = {}) {
  const e = {
    PATH, HOME: tmpDir('wl-r36-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR,
    CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_CODE_SESSION_ID: SESSION, ...env,
  };
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: s.repo, env: e, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const recordOf = (s) => readJson(path.join(s.repo, '.git', 'agent-ledger', 'ledger.json')).sessions[SESSION]?.copy;
/** What a command said of the copies, on stderr. */
const notice = (r) => r.stderr.split('\n').filter((l) => /hooks run|can't tell/.test(l)).join('\n');
function says(r, ...facts) {
  const n = notice(r);
  for (const f of facts) assert.match(n, f instanceof RegExp ? f : new RegExp(esc(f)), `it says ${f}:\n${n || r.stderr || '(nothing)'}`);
}
/** Change this session's record as the ledger's own writer does (for records this version's hooks would not write). */
function seed(s, fn) {
  update(ledgerPaths(resolveLedgerDir(s.repo, { ...process.env, GIT_CEILING_DIRECTORIES: CEILING })), (L) => {
    const now = new Date().toISOString();
    L.sessions[SESSION] ??= { first: now, pid: null, cwd: s.repo, attended: true, gen: 1 };
    L.sessions[SESSION].last_seen = now;
    fn(L.sessions[SESSION]);
  });
}
/** A command printed, run through sh as the agent or the owner would paste it. */
function sh(cmd, env) {
  return spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 60000, env });
}

// ---------- 1. no PATH lookup ----------

test('WP-5/R36 (1) no PATH lookup: the copy compared is the one running the command, whatever PATH holds (relative, empty or linked entries to other copies)', () => {
  const hooksCopy = copyAt(tmpDir('wl-r36-hooks-'), { version: '0.0.1' });
  const other = copyAt(tmpDir('wl-r36-other-'), { version: '9.9.9' }); // what a PATH lookup would find
  const s = project();
  fs.mkdirSync(path.join(s.repo, 'rel', 'bin'), { recursive: true });
  fs.symlinkSync(path.join(other, 'bin', 'wl'), path.join(s.repo, 'rel', 'bin', 'wl'));
  fs.symlinkSync(path.join(other, 'bin', 'wl'), path.join(s.repo, 'wl'));
  const PATH = ['', path.join('rel', 'bin'), wlLink(path.join(other, 'bin', 'wl')), NODE_DIR, ...QUIET_PATH].join(path.delimiter);
  const r = start(path.join(hooksCopy, 'bin', 'wl'), s, { PATH });
  assert.equal(r.raw, '', `the session start says nothing of PATH: ${r.raw}`);
  const c = command(BIN, s, ['status'], { PATH });
  assert.equal(c.code, 0, c.stderr);
  says(c, HERE, VERSION, hooksCopy, '0.0.1');
  assert.doesNotMatch(notice(c), /9\.9\.9/, "the copies on PATH play no part");
});

// ---------- 2. a record that can't be read ----------

test("WP-5/R36 (2) a record that can't be read is can't tell, with why, never a match: a copy that is a list, one whose version is a number, one with no folder", () => {
  for (const [what, copy, why] of [
    ['a list', [VERSION, CHECK_RUNNER, LEDGER_VERSION, HERE], /not an object/],
    ['a version that is a number', { version: 2, runner: CHECK_RUNNER, format: LEDGER_VERSION, root: HERE }, /its version, 2, is not a SemVer 2\.0\.0 version/],
    ['no folder', { version: VERSION, runner: CHECK_RUNNER, format: LEDGER_VERSION, root: '' }, /names no folder/],
  ]) {
    const s = project();
    seed(s, (rec) => { rec.copy = copy; });
    const w = command(BIN, s, ['new', 'Not recorded']);
    assert.equal(w.code, 1, `${what}: refused: ${w.stdout}`);
    says(w, /can't tell/, why);
    const r = command(BIN, s, ['status']);
    assert.equal(r.code, 0, `${what}: ${r.stderr}`);
    says(r, /can't tell/, why);
  }
});

// ---------- 3. nothing spawned or waited for at the session start ----------

test('WP-5/R36 (3) nothing is spawned or waited for at the session start: a PATH copy whose reads would take 100 s does not slow it, and it records the copy', () => {
  const slow = copyAt(tmpDir('wl-r36-slow-'), { version: '0.0.1' });
  const s = project();
  const r = start(BIN, s, { PATH: pathOf(wlLink(path.join(slow, 'bin', 'wl'))), faults: { R36_SLOW_FILE: path.join(slow, 'package.json'), R36_SLOW_MS: '100000' } });
  assert.ok(r.ms < onThisMac(10000), `the session start ended in ${r.ms} ms`);
  assert.doesNotMatch(r.raw, /took longer|can't tell/, `nothing was compared: ${r.raw}`);
  assert.equal(recordOf(s)?.root, HERE, 'it recorded the copy running its hooks');
});

// ---------- 4a. paths quoted where a shell would split them ----------

test("WP-5/R36 (4a) the recorded copy's wl to run is printed quoted, and works as printed through a shell, for a folder with a space; so does the command a message spells", () => {
  const hooksCopy = copyAt(path.join(tmpDir('wl-r36-space-'), 'Hooks Copy'), { version: '0.0.1' });
  const s = project();
  start(path.join(hooksCopy, 'bin', 'wl'), s);
  const c = command(BIN, s, ['status']);
  const run = /Run (.+?) in place of wl/.exec(notice(c));
  assert.ok(run, `the notice names the recorded copy's wl to run: ${notice(c)}`);
  const ran = sh(`${run[1]} version`, { PATH: pathOf() });
  assert.equal(ran.status, 0, `as printed: ${run[1]} version\n${ran.stderr}`);
  assert.match(ran.stdout, new RegExp(`^wl 0\\.0\\.1: .* at ${esc(hooksCopy)}$`, 'm'));
  // a message of that copy, with no WL_CMD, spells the command as its own path, quoted
  const made = spawnSync(process.execPath, [path.join(hooksCopy, 'bin', 'wl'), 'new', 'Spelled by a copy in a folder with a space'], {
    cwd: s.repo, encoding: 'utf8', timeout: 60000, env: { PATH: pathOf(), HOME: tmpDir('wl-r36-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR },
  });
  assert.equal(made.status, 0, made.stderr);
  const spelled = /requirements: (.+?) req WP-/.exec(made.stdout);
  assert.ok(spelled, `wl new names how to add requirements: ${made.stdout}`);
  const again = sh(`${spelled[1]} version`, { PATH: pathOf() });
  assert.equal(again.status, 0, `as printed: ${spelled[1]} version\n${again.stderr}`);
  assert.match(again.stdout, /^wl 0\.0\.1: /);
});

// ---------- 4b. no plugin command guessed ----------

test("WP-5/R36 (4b) no plugin update command is guessed, wherever the hooks' copy lives (here a cache moved with CLAUDE_CODE_PLUGIN_CACHE_DIR): the notice names its wl to run and docs/onboarding.md step 3", () => {
  const moved = tmpDir('wl-r36-custom-cache-');
  const v1 = copyAt(path.join(moved, 'cache', 'my-market', 'agent-ledger', '0.0.1'), { version: '0.0.1', plugin: true });
  const s = project();
  start(path.join(v1, 'bin', 'wl'), s, { env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: moved, CLAUDE_PLUGIN_ROOT: v1 } });
  const c = command(BIN, s, ['status'], { env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: moved } });
  says(c, /The copy the hooks run is older/, `Run ${v1}/bin/wl in place of wl`, 'docs/onboarding.md step 3');
  assert.doesNotMatch(notice(c), /claude plugin update/, 'no plugin command is guessed from a path');
});

// ---------- 5. SemVer 2.0.0's grammar in sync-plugin.mjs ----------

/** Every version-bearing file of `repo` at `v`, as a sync that took it would leave them (they agree; lib/version.js in the sources and the plugin too, WP-5/R39). */
function versionEverywhere(repo, v) {
  setVersion(repo, v);
  for (const root of [repo, path.join(repo, 'plugin')]) setConstant(root, v);
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(repo, 'plugin', 'package.json'));
  const manifest = path.join(repo, 'plugin', '.claude-plugin', 'plugin.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ ...readJson(manifest), version: v }, null, 2)}\n`);
  const market = path.join(repo, '.claude-plugin', 'marketplace.json');
  const m = readJson(market);
  m.plugins = m.plugins.map((p) => (p.source === './plugin' ? { ...p, version: v } : p));
  fs.writeFileSync(market, `${JSON.stringify(m, null, 2)}\n`);
}

test("WP-5/R36 (5) sync-plugin.mjs takes SemVer 2.0.0's grammar: a leading zero or an empty identifier is refused, by a sync and by --check, even when every file agrees", () => {
  const repo = sourcesAt();
  // valid by the grammar (semver.org's own examples among them): taken
  for (const v of ['1.2.3', '1.0.0-alpha.1', '1.0.0-0A.is.legal', '1.0.0-x-y-z.--', '1.0.0-alpha+001', '1.0.0+21AF26D3----117B344092BD']) {
    versionEverywhere(repo, v);
    const r = sync(repo, '--check');
    assert.equal(r.code, 0, `${v} is valid SemVer: ${r.out}`);
  }
  // not valid: round 38's three, then the other forms of the same two faults
  for (const v of ['01.2.3', '1.2.3-..', '1.2.3-alpha..1', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-.alpha', '1.2.3+a..b']) {
    versionEverywhere(repo, v);
    const check = sync(repo, '--check');
    assert.equal(check.code, 1, `--check refuses ${v}, though every file says it: ${check.out}`);
    assert.match(check.out, new RegExp(`${esc(v)}[^\\n]*SemVer|SemVer[^\\n]*${esc(v)}`), `it says why: ${check.out}`);
  }
  for (const v of ['01.2.3', '1.2.3-..', '1.2.3-alpha..1']) {
    versionEverywhere(repo, v);
    const manifest = fs.readFileSync(path.join(repo, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8');
    const write = sync(repo);
    assert.equal(write.code, 1, `a sync refuses ${v}: ${write.out}`);
    assert.equal(fs.readFileSync(path.join(repo, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'), manifest, 'nothing was written');
  }
});

// ---------- 6. SemVer §11's pre-release precedence ----------

test("WP-5/R36 (6) which copy is older follows SemVer §11 for pre-releases: numeric identifiers rank below alphanumeric ones, ASCII order, and a shorter set ranks lower", () => {
  const cases = [
    // [the hooks' copy, the command's copy, which is older]
    ['0.2.0-2', '0.2.0-1a', 'hooks'], // round 38: a numeric identifier ranks below an alphanumeric one
    ['0.2.0-1a', '0.2.0-2', 'command'],
    ['1.0.0-10', '1.0.0-9a', 'hooks'],
    ['1.0.0-Alpha', '1.0.0-alpha', 'hooks'], // ASCII: 'A' (65) before 'a' (97)
    ['1.0.0-alpha', '1.0.0-alpha.1', 'hooks'], // a shorter set, all else equal
    ['1.0.0-rc.10', '1.0.0-rc.9', 'command'], // numeric identifiers compare as numbers
  ];
  for (const [hooksV, commandV, older] of cases) {
    const hooksCopy = copyAt(tmpDir('wl-r36-pre-hooks-'), { version: hooksV });
    const commandCopy = copyAt(tmpDir('wl-r36-pre-command-'), { version: commandV });
    const s = project();
    start(path.join(hooksCopy, 'bin', 'wl'), s);
    const c = command(path.join(commandCopy, 'bin', 'wl'), s, ['status']);
    const want = older === 'hooks' ? /The copy the hooks run is older/ : /This copy is older/;
    assert.match(notice(c), want, `the hooks at ${hooksV}, the command at ${commandV}: the ${older === 'hooks' ? "hooks' copy" : "command's copy"} is older:\n${notice(c)}`);
  }
});

// ---------- 3b. a read that never returns, in the kernel ----------

test("WP-5/R36 (3b) a PATH copy whose package.json is a FIFO nobody writes to: nothing looks there, so the session start ends with its own output and the record, and its process exits", () => {
  // Opening a FIFO for reading blocks in the kernel until a writer comes, and none does: no wait that
  // JavaScript can cut short. Since WP-5/R38 no wl on PATH is looked at, so nothing opens it.
  const stuck = copyAt(tmpDir('wl-r36-fifo-'), { version: '0.0.1', checkout: true });
  fs.rmSync(path.join(stuck, 'package.json'));
  const made = spawnSync('mkfifo', [path.join(stuck, 'package.json')], { encoding: 'utf8' });
  assert.equal(made.status, 0, `mkfifo: ${made.stderr}`);
  const s = project();
  const env = {
    PATH: pathOf(wlLink(path.join(stuck, 'bin', 'wl'))), HOME: tmpDir('wl-r36-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING,
    WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR, CLAUDE_PID: '999936', CLAUDE_CODE_SESSION_ATTENDED: '1',
  };
  const t0 = Date.now();
  // no transcript_path: the session start's own output is its note that this session's transcript is not known
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'wl'), 'hook', 'session-start'], {
    cwd: s.repo, env, encoding: 'utf8', timeout: 110000,
    input: JSON.stringify({ session_id: SESSION, cwd: s.repo, hook_event_name: 'SessionStart', source: 'startup' }),
  });
  const ms = Date.now() - t0;
  assert.equal(r.signal, null, `the hook's process exited on its own, not killed after ${ms} ms: ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(ms < onThisMac(10000), `the session start ended in ${ms} ms: past the host's 10 s, its output would be lost`);
  const message = JSON.parse(r.stdout).systemMessage ?? '';
  assert.match(message, /transcript is not known/, `the session start's own output is there: ${message}`);
  assert.doesNotMatch(r.stdout, /can't tell|took longer/, 'nothing was compared');
  assert.equal(recordOf(s)?.root, HERE, 'it recorded the copy running its hooks');
});
