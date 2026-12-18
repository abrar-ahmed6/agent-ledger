// Tests first for WP-5/R39: Codex round 40's five P2s in WP-5/R38's comparison of a wl command with the
// copy its session's hooks recorded (docs/reviews/2026-12-02/round40-codex-*.md, the union in
// round40-codex-verdict.json). The owner's A-104, "Fix them, one round": "compare only against records a
// hook wrote, check runner and format even for the same folder, name the copy to run when the format
// check refuses, refuse a malformed version, and take the version from a generated constant so the hook
// reads no file."
//   1. a record a wl command made (a ledger whose hooks never ran for the session) is not compared: no
//      hooks ran here, as with no record, so successive writes run and nothing is said;
//   2. the check runner and ledger format are compared whatever the folder: a record from before an
//      in-place change (an update or a rollback between a hook and a command) refuses commands that
//      record, saying the record is from before the change and the session's next hook refreshes it;
//      a version-only difference at the same folder is said, and the command runs;
//   3. refused by a ledger in a newer format, a command that records also names the recorded copy's wl
//      to run, quoted, and docs/onboarding.md step 3;
//   4. a recorded version, or this copy's own, outside SemVer 2.0.0's grammar is can't tell, and
//      commands that record are refused;
//   5. the version comes from a generated constant (lib/version.js, written by sync-plugin.mjs from
//      package.json, checked by --check, printed by wl version), so no hook reads a file for it.
//
// The copies of wl are made from this checkout's files, as tests/version-skew.test.js makes them; a
// copy's version is set in its package.json and, where the copy has one, its lib/version.js. A record a
// hook of this version would not write is written with lib/store.js's own writer. A read that takes 12 s
// comes from a preload given through NODE_OPTIONS.
//
// Each test fails on wl before WP-5/R39.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, STATE_DIR, TEST_TMP, gitRepo, hostTranscript, readJson, tmpDir, onThisMac } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '39393939-aaaa-4aaa-8aaa-000000000039';
const VERSION = readJson(path.join(ROOT, 'package.json')).version;
const HERE = fs.realpathSync(ROOT);
const BIN = path.join(ROOT, 'bin', 'wl');
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- PATH and copies ----------

function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
const NODE_DIR = tmpDir('wl-r39-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
const RUNNER_LINE = (n) => `export const CHECK_RUNNER = ${n};`;
const FORMAT_LINE = (n) => `export const LEDGER_VERSION = ${n};`;
function edit(file, from, to) {
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(src.includes(from), `${file} no longer has: ${from}`);
  fs.writeFileSync(file, src.split(from).join(to));
}
/** Set a copy's version: its package.json's, and its lib/version.js's where it has one. */
function setVersion(root, version) {
  const file = path.join(root, 'package.json');
  const pkg = readJson(file);
  pkg.version = version;
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  const constant = path.join(root, 'lib', 'version.js');
  if (fs.existsSync(constant)) {
    const src = fs.readFileSync(constant, 'utf8');
    const now = [`'${VERSION}'`, `"${VERSION}"`].find((q) => src.includes(q));
    assert.ok(now, `${constant} holds ${VERSION}`);
    fs.writeFileSync(constant, src.split(now).join(JSON.stringify(version)));
  }
}
/** A copy of this checkout's wl at `dir`, its version, check runner or ledger format changed when given. */
function copyAt(dir, { version, runner, format } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['bin', 'lib', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true, dereference: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  if (version !== undefined) setVersion(dir, version);
  if (runner !== undefined) edit(path.join(dir, 'lib', 'evidence.js'), RUNNER_LINE(CHECK_RUNNER), RUNNER_LINE(runner));
  if (format !== undefined) edit(path.join(dir, 'lib', 'store.js'), FORMAT_LINE(LEDGER_VERSION), FORMAT_LINE(format));
  return dir;
}
/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r39-repo-')) {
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
const versionOf = (bin) => spawnSync(process.execPath, [bin, 'version'], { cwd: tmpDir('wl-r39-cwd-'), encoding: 'utf8', timeout: 60000 });

// ---------- the preload: a read that takes long ----------

const PRELOAD = path.join(tmpDir('wl-r39-preload-'), 'slow.cjs');
fs.writeFileSync(PRELOAD, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const want = process.env.R39_SLOW_FILE ? path.resolve(process.env.R39_SLOW_FILE) : null;
const ms = Number(process.env.R39_SLOW_MS || 0);
if (want && ms > 0) {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const is = (f) => { try { return typeof f === 'string' && path.resolve(f) === want; } catch { return false; } };
  const readSync = fs.readFileSync;
  fs.readFileSync = function (f, ...rest) { if (is(f)) pause(); return readSync.call(this, f, ...rest); };
  const openSync = fs.openSync;
  fs.openSync = function (f, ...rest) { if (is(f)) pause(); return openSync.call(this, f, ...rest); };
}
syncBuiltinESMExports();
`);

// ---------- the session, its hooks and its commands ----------

function project() {
  const repo = gitRepo('wl-r39-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
/** One of the copy `bin`'s hooks, attended, as Claude Code runs it: its output and how long it took. */
function hook(bin, s, event, name, extra = {}, { faults = null } = {}) {
  const env = {
    PATH: pathOf(), HOME: tmpDir('wl-r39-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR,
    CLAUDE_PID: '999939', CLAUDE_CODE_SESSION_ATTENDED: '1', ...(faults ? { NODE_OPTIONS: `--require "${PRELOAD}"`, ...faults } : {}),
  };
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [bin, 'hook', event], {
    cwd: s.repo, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ session_id: SESSION, transcript_path: s.transcript, cwd: s.repo, hook_event_name: name, ...extra }),
  });
  assert.equal(r.status, 0, `a hook exits 0: ${r.stderr}`);
  return { raw: r.stdout, ms: Date.now() - t0 };
}
const start = (bin, s, opts) => hook(bin, s, 'session-start', 'SessionStart', { source: 'startup' }, opts);
/** A wl command of the copy `bin` as the agent's shell runs it in this session: attended, with its session id. */
function command(bin, s, args) {
  const env = {
    PATH: pathOf(), HOME: tmpDir('wl-r39-home-'), TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR,
    CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SESSION,
  };
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: s.repo, env, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const ledgerOf = (s) => readJson(path.join(s.repo, '.git', 'agent-ledger', 'ledger.json'));
const recordOf = (s) => ledgerOf(s).sessions[SESSION];
/** What a command said of the copies, on stderr. */
const notice = (r) => r.stderr.split('\n').filter((l) => /hooks run|can't tell|this session's record/.test(l)).join('\n');
function says(r, ...facts) {
  const n = notice(r);
  for (const f of facts) assert.match(n, f instanceof RegExp ? f : new RegExp(esc(f)), `it says ${f}:\n${n || r.stderr || '(nothing)'}`);
}
function quiet(r, what) {
  assert.equal(notice(r), '', `${what}: nothing said of the copies:\n${r.stderr}`);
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
function sh(cmd) {
  return spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 60000, env: { PATH: pathOf() } });
}

// ---------- 1. a record a command made ----------

test('WP-5/R39 (1) a record a wl command made (no hook ran for this session in this ledger) is not compared: successive commands that record run, and nothing is said', () => {
  const s = project();
  for (const args of [['new', 'First, which makes the record'], ['new', 'Second'], ['feedback', 'false-block', 'once'], ['feedback', 'false-block', 'twice']]) {
    const r = command(BIN, s, args);
    assert.equal(r.code, 0, `wl ${args.join(' ')}: ${r.stdout}${r.stderr}`);
    quiet(r, `wl ${args.join(' ')}`);
  }
  assert.equal(recordOf(s)?.attended, false, 'the record is the commands\', not a hook\'s');
});

// ---------- 2. the same folder, an in-place change ----------

test("WP-5/R39 (2) a record from before an in-place change of check runner or ledger format, at this very folder: a command that records is refused, saying the record is from before the change and the session's next hook refreshes it; one that reads runs", () => {
  for (const [what, copy, word] of [
    ['an earlier check runner', { version: VERSION, runner: CHECK_RUNNER - 1, format: LEDGER_VERSION, root: HERE }, /check runner/],
    ['an earlier ledger format', { version: VERSION, runner: CHECK_RUNNER, format: LEDGER_VERSION - 1, root: HERE }, /ledger format/],
  ]) {
    const s = project();
    seed(s, (rec) => { rec.copy = copy; });
    const w = command(BIN, s, ['new', `Not recorded (${what})`]);
    assert.equal(w.code, 1, `${what}: refused: ${w.stdout}${w.stderr}`);
    says(w, /refus/, word, /before/, /next hook/);
    assert.ok(!ledgerOf(s).packages.some((p) => p.title.startsWith('Not recorded')), `${what}: nothing was recorded`);
    const r = command(BIN, s, ['status']);
    assert.equal(r.code, 0, `${what}: ${r.stderr}`);
    says(r, word, /next hook/);
  }
});

test('WP-5/R39 (2) a version-only difference at this very folder is said, and the command runs', () => {
  const s = project();
  seed(s, (rec) => { rec.copy = { version: '0.0.1', runner: CHECK_RUNNER, format: LEDGER_VERSION, root: HERE }; });
  const w = command(BIN, s, ['new', 'Recorded across an in-place update']);
  assert.equal(w.code, 0, w.stderr);
  says(w, '0.0.1', VERSION, /next hook/);
  assert.ok(ledgerOf(s).packages.some((p) => p.title === 'Recorded across an in-place update'));
});

// ---------- 3. the newer-format refusal names the copy to run ----------

test('WP-5/R39 (3) refused by a ledger in a newer format, a command that records also names the recorded copy\'s wl to run, quoted, and docs/onboarding.md step 3', () => {
  const s = project();
  const newer = copyAt(path.join(tmpDir('wl-r39-newer-'), 'Format Four'), { format: LEDGER_VERSION + 1 });
  start(path.join(newer, 'bin', 'wl'), s);
  assert.equal(ledgerOf(s).version, LEDGER_VERSION + 1, 'the newer copy wrote its format');
  const w = command(BIN, s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}${w.stderr}`);
  assert.match(w.stderr, /newer/, 'the format refusal itself');
  assert.match(w.stderr, /docs\/onboarding\.md step 3/);
  const run = /Run (.+?) in place of wl/.exec(w.stderr);
  assert.ok(run, `the refusal names the recorded copy's wl to run: ${w.stderr}`);
  const ran = sh(`${run[1]} version`);
  assert.equal(ran.status, 0, `as printed: ${run[1]} version\n${ran.stderr}`);
  assert.match(ran.stdout, new RegExp(`ledger format ${LEDGER_VERSION + 1},`));
});

// ---------- 4. versions outside SemVer 2.0.0's grammar ----------

test("WP-5/R39 (4) a recorded version outside SemVer 2.0.0's grammar is can't tell: a command that records is refused, one that reads runs", () => {
  for (const version of ['definitely not SemVer', '01.2.3', '1.2.3-..']) {
    const s = project();
    seed(s, (rec) => { rec.copy = { version, runner: CHECK_RUNNER, format: LEDGER_VERSION, root: path.join(tmpDir('wl-r39-other-'), 'agent-ledger') }; });
    const w = command(BIN, s, ['new', 'Not recorded']);
    assert.equal(w.code, 1, `${version}: refused: ${w.stdout}${w.stderr}`);
    says(w, /can't tell/, /version/, new RegExp(esc(version)));
    const r = command(BIN, s, ['status']);
    assert.equal(r.code, 0, `${version}: ${r.stderr}`);
    says(r, /can't tell/);
  }
});

test("WP-5/R39 (4) this copy's own version outside SemVer 2.0.0's grammar is can't tell: a command that records is refused, one that reads runs", () => {
  const s = project();
  start(BIN, s);
  const bad = copyAt(tmpDir('wl-r39-bad-'), { version: '01.2.3' });
  const w = command(path.join(bad, 'bin', 'wl'), s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}${w.stderr}`);
  says(w, /can't tell/, /01\.2\.3/);
  const r = command(path.join(bad, 'bin', 'wl'), s, ['status']);
  assert.equal(r.code, 0, r.stderr);
  says(r, /can't tell/);
});

// ---------- 5. the version from a generated constant ----------

test('WP-5/R39 (5) the hook reads no file for its version: with its own package.json taking 100 s to read, a session start and a prompt record in time, with the version', () => {
  const hooksCopy = copyAt(tmpDir('wl-r39-slowpkg-'));
  const faults = { R39_SLOW_FILE: path.join(hooksCopy, 'package.json'), R39_SLOW_MS: '100000' };
  const s = project();
  const r = start(path.join(hooksCopy, 'bin', 'wl'), s, { faults });
  assert.ok(r.ms < onThisMac(10000), `the session start ended in ${r.ms} ms`);
  assert.doesNotMatch(r.raw, /out of time|Ledger capture failed/, r.raw);
  assert.equal(recordOf(s)?.copy?.version, VERSION, 'the record has the version');
  const p = hook(path.join(hooksCopy, 'bin', 'wl'), s, 'prompt', 'UserPromptSubmit', { prompt: 'Add a footer to the landing page.' }, { faults });
  assert.ok(p.ms < onThisMac(10000), `the prompt hook ended in ${p.ms} ms`);
  assert.match(p.raw, /captured A-1/, `the ask is recorded: ${p.raw}`);
});

test("WP-5/R39 (5) lib/version.js holds package.json's version: sync-plugin.mjs writes it, --check names it when it differs, and wl version prints it", async () => {
  const constant = path.join(ROOT, 'lib', 'version.js');
  assert.ok(fs.existsSync(constant), 'lib/version.js is there');
  assert.equal((await import(pathToFileURL(constant).href)).VERSION, VERSION, "lib/version.js holds package.json's version");
  assert.equal((await import(pathToFileURL(path.join(ROOT, 'plugin', 'lib', 'version.js')).href)).VERSION, VERSION, "so does the plugin's copy");
  const repo = sourcesAt();
  const pkg = readJson(path.join(repo, 'package.json'));
  pkg.version = '9.8.7';
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  const drift = sync(repo, '--check');
  assert.equal(drift.code, 1, drift.out);
  assert.match(drift.out, /lib\/version\.js/, `--check names lib/version.js: ${drift.out}`);
  const synced = sync(repo);
  assert.equal(synced.code, 0, synced.out);
  assert.equal(sync(repo, '--check').code, 0, 'synced, it matches');
  assert.match(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), /9\.8\.7/);
  for (const root of [repo, path.join(repo, 'plugin')]) assert.match(versionOf(path.join(root, 'bin', 'wl')).stdout, /^wl 9\.8\.7: /, root);
  // wl version takes the constant, not package.json
  const constantHere = path.join(repo, 'lib', 'version.js');
  fs.writeFileSync(constantHere, fs.readFileSync(constantHere, 'utf8').split('9.8.7').join('9.9.9'));
  assert.match(versionOf(path.join(repo, 'bin', 'wl')).stdout, /^wl 9\.9\.9: /, 'wl version prints the constant');
  const stale = sync(repo, '--check');
  assert.equal(stale.code, 1, `--check names a constant that differs from package.json: ${stale.out}`);
  assert.match(stale.out, /lib\/version\.js/);
});
