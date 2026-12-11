// Tests first for WP-5/R35 (A-98, the public plugin release): version skew between the copy of wl
// the hooks run and the wl on PATH. docs/publishing-plan.md, item 5: a published plugin puts a
// second copy of wl on every machine that also has a checkout (or an older plugin version in Claude
// Code's cache), and two versions against one ledger disagree, about which passes count and about a
// ledger format the older one doesn't know (round 23, WP-14/R5).
//
// The design (the conductor's brief for WP-5/R35):
//   (a) one version number, package.json's "version". `wl version` reports it beside the check
//       runner, the ledger format and the path. scripts/sync-plugin.mjs writes it into
//       plugin/package.json, plugin/.claude-plugin/plugin.json and the marketplace entry, and
//       --check fails, naming the file, when any of them differs;
//   (b) a copy that differs from the one running the hooks says so, naming both copies, their
//       versions and which is older;
//   (c) one step to upgrade both. For a checkout user every copy is the checkout's: the project's
//       hooks run its bin/wl, Claude Code reads the plugin in place from its plugin/ folder (a
//       marketplace added from a local folder), and ~/.local/bin/wl links to its bin/wl, so updating
//       the checkout moves them together. For a plugin user the plugin's copy runs the hooks, and
//       `claude plugin update` moves it;
//   (d) where the comparison can't be made, that is said, with why, never that the copies match.
// (b), (c) and (d) were first a comparison, at the session start, of the hooks' copy with the wl a
// shell would find on PATH. WP-5/R38 (the owner's A-102, after Codex round 39) replaced it: the hooks
// record their copy in the session's ledger record, and each wl command, run in an attended Claude Code
// shell (CLAUDE_CODE_SESSION_ATTENDED=1), compares itself with that record. The tests of (b), (c) and
// (d) were rewritten to that, their names' "WP-5/R35 (x)" kept and the rest saying what they now check
// (tests/version-skew-r39.test.js has the tests of R38 itself). WP-5/R39 (round 40) moved where a copy
// takes its version from package.json to lib/version.js, which sync-plugin.mjs writes from it: a copy's
// version is set in both, and the tests of a version that can't be said give the constant none
// (tests/version-skew-r40.test.js has the tests of R39 itself).
//
// Every copy of wl here is made from this checkout's files (bin, lib, skills and package.json, as
// sync-plugin.mjs copies them), with its version, check runner or ledger format changed where a test
// says so. PATH is built for each run: a folder holding `node`, the entries of this process's PATH that
// hold no wl, and a wl where a test puts one, so the machine's own wl never takes part.
//
// Each test failed on wl before WP-5/R35.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, readJson, tmpDir } from './helpers.js';
import { CHECK_RUNNER } from '../lib/evidence.js';
import { LEDGER_VERSION, ledgerPaths, resolveLedgerDir, update } from '../lib/store.js';

const SESSION = '35353535-aaaa-4aaa-8aaa-000000000035';
const VERSION = readJson(path.join(ROOT, 'package.json')).version;
// where wl says it is: the real path (Node runs a script from its real path; on macOS /tmp is a link)
const HERE = fs.realpathSync(ROOT);
const UID = typeof process.getuid === 'function' ? process.getuid() : null;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- PATH ----------

/** Whether `dir` holds an entry named wl (a link to nothing too). */
function holdsWl(dir) {
  try { fs.lstatSync(path.join(dir, 'wl')); return true; } catch { return false; }
}
/** This process's PATH without any entry that holds a wl: git and the system tools stay. */
const QUIET_PATH = String(process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !holdsWl(d));
/** A folder holding `node`, this one: install.sh looks for it on PATH. */
const NODE_DIR = tmpDir('wl-r35-node-');
fs.symlinkSync(process.execPath, path.join(NODE_DIR, 'node'));
/** PATH: `dirs` first, then node, then the entries that hold no wl. */
const pathOf = (...dirs) => [...dirs, NODE_DIR, ...QUIET_PATH].join(path.delimiter);
/** A folder holding one entry, wl, a link to `target`. */
function wlLink(target) {
  const d = tmpDir('wl-r35-bin-');
  fs.symlinkSync(target, path.join(d, 'wl'));
  return d;
}
/** A link to the folder `target`, named bin. */
function linkedDir(target) {
  const d = path.join(tmpDir('wl-r35-dirlink-'), 'bin');
  fs.symlinkSync(target, d);
  return d;
}

// ---------- copies of wl ----------

const RUNNER_LINE = (n) => `export const CHECK_RUNNER = ${n};`;
const FORMAT_LINE = (n) => `export const LEDGER_VERSION = ${n};`;
function edit(file, from, to) {
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(src.includes(from), `${file} no longer has: ${from}`);
  fs.writeFileSync(file, src.replace(from, to));
}
/** Set package.json's version in `root` (null: no version at all). */
function setVersion(root, version) {
  const file = path.join(root, 'package.json');
  const pkg = readJson(file);
  if (version === null) delete pkg.version;
  else pkg.version = version;
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}
/** Set the version a copy of wl takes, its lib/version.js, as sync-plugin.mjs writes it (null: none) (WP-5/R39). */
function setConstant(root, version) {
  const file = path.join(root, 'lib', 'version.js');
  const src = fs.readFileSync(file, 'utf8');
  const line = /^export const VERSION = .*;$/m;
  assert.match(src, line, `${file} holds the version`);
  fs.writeFileSync(file, src.replace(line, () => `export const VERSION = ${version === null ? 'null' : `'${version}'`};`));
}
/**
 * A copy of this checkout's wl at `dir`, as sync-plugin.mjs makes one (bin, lib, skills and
 * package.json), its version (in package.json and lib/version.js, as a sync leaves them), check
 * runner or ledger format changed when given. `plugin` adds the
 * plugin's manifest and hooks; `checkout` makes the folder a git checkout.
 */
function copyAt(dir, { version, runner, format, plugin = false, checkout = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['bin', 'lib', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true, dereference: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  if (plugin) for (const d of ['.claude-plugin', 'hooks']) fs.cpSync(path.join(ROOT, 'plugin', d), path.join(dir, d), { recursive: true });
  if (version !== undefined) {
    setVersion(dir, version);
    setConstant(dir, version);
  }
  if (runner !== undefined) edit(path.join(dir, 'lib', 'evidence.js'), RUNNER_LINE(CHECK_RUNNER), RUNNER_LINE(runner));
  if (format !== undefined) edit(path.join(dir, 'lib', 'store.js'), FORMAT_LINE(LEDGER_VERSION), FORMAT_LINE(format));
  if (checkout) git(dir, 'init', '-q');
  return dir;
}
/** This repository's sources and its plugin at `dir`: what scripts/sync-plugin.mjs syncs and checks. */
function sourcesAt(dir = tmpDir('wl-r35-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return dir;
}
/** A checkout of this repository at `dir`: the sources, and what install.sh needs. */
function checkoutAt(dir = tmpDir('wl-r35-checkout-')) {
  sourcesAt(dir);
  fs.copyFileSync(path.join(ROOT, 'install.sh'), path.join(dir, 'install.sh'));
  fs.chmodSync(path.join(dir, 'install.sh'), 0o755);
  fs.copyFileSync(path.join(ROOT, 'scripts', 'settings-hooks.mjs'), path.join(dir, 'scripts', 'settings-hooks.mjs'));
  fs.mkdirSync(path.join(dir, 'rules'));
  fs.copyFileSync(path.join(ROOT, 'rules', 'engineering.md'), path.join(dir, 'rules', 'engineering.md'));
  git(dir, 'init', '-q');
  return dir;
}
const sync = (repo, ...args) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs'), ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const versionOf = (bin) => spawnSync(process.execPath, [bin, 'version'], { cwd: tmpDir('wl-r35-cwd-'), encoding: 'utf8', timeout: 60000 });
/** install.sh of `checkout` on the temporary HOME `home`, with no `claude` calls (as tests/install.test.js runs it). */
function install(checkout, home, ...args) {
  const r = spawnSync('bash', [path.join(checkout, 'install.sh'), ...args], {
    encoding: 'utf8', timeout: 60000, env: { PATH: pathOf(), HOME: home, WL_INSTALL_SKIP_CLAUDE: '1' },
  });
  assert.equal(r.status, 0, `install.sh ${args.join(' ')}: ${r.stdout}${r.stderr}`);
}

// ---------- the session, its hooks and its commands ----------

const BIN = path.join(ROOT, 'bin', 'wl');
/** A project: a git repository, with the session's transcript where the hooks are told it is. */
function project() {
  const repo = gitRepo('wl-r35-');
  return { repo, transcript: hostTranscript(repo, SESSION) };
}
/**
 * An attended session start of the copy `bin`, the hooks' copy, as Claude Code runs it (with
 * CLAUDE_PLUGIN_ROOT for a plugin's hooks). Since WP-5/R38 it records that copy in the session's ledger
 * record, and says nothing of PATH. Its raw output.
 */
function start(bin, s, { PATH = pathOf(), home = tmpDir('wl-r35-home-'), pluginRoot = null } = {}) {
  const env = {
    PATH, HOME: home, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR, CLAUDE_PID: '999935',
    CLAUDE_CODE_SESSION_ATTENDED: '1', ...(pluginRoot ? { CLAUDE_PLUGIN_ROOT: pluginRoot } : {}),
  };
  const r = spawnSync(process.execPath, [bin, 'hook', 'session-start'], {
    cwd: s.repo, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ session_id: SESSION, transcript_path: s.transcript, cwd: s.repo, hook_event_name: 'SessionStart', source: 'startup' }),
  });
  assert.equal(r.status, 0, `a session start always exits 0: ${r.stderr}`);
  return r.stdout;
}
/**
 * A wl command of the copy `bin`, run in this session as the agent's shell runs it (attended, with its
 * session id), or, `forced`, as a test harness runs it.
 */
function command(bin, s, args, { PATH = pathOf(), home = tmpDir('wl-r35-home-'), forced = false } = {}) {
  const env = {
    PATH, HOME: home, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR, CLAUDE_CODE_SESSION_ID: SESSION,
    ...(forced ? { WL_FORCE_ATTENDED: '1' } : { CLAUDE_CODE_SESSION_ATTENDED: '1' }),
  };
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: s.repo, env, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
/** The copy this session's ledger record names. */
const recordOf = (s) => readJson(path.join(s.repo, '.git', 'agent-ledger', 'ledger.json')).sessions[SESSION]?.copy;
/** What a command said of the copies, on stderr. */
const notice = (r) => r.stderr.split('\n').filter((l) => /hooks run|can't tell/.test(l)).join('\n');
/** The command said each of `facts` of the copies (a string, said as it is, or a pattern). */
function says(r, ...facts) {
  const n = notice(r);
  for (const f of facts) assert.match(n, f instanceof RegExp ? f : new RegExp(esc(f)), `it says ${f}:\n${n || r.stderr || '(nothing)'}`);
}
function quiet(r, what) {
  assert.equal(notice(r), '', `${what}: nothing said of the copies:\n${r.stderr}`);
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

// ---------- (a) one version number ----------

test("WP-5/R35 (a) wl version reports package.json's version, the check runner, the ledger format and the path, for the checkout and for its plugin copy", () => {
  for (const root of [HERE, path.join(HERE, 'plugin')]) {
    const r = versionOf(path.join(root, 'bin', 'wl'));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `wl ${VERSION}: check runner ${CHECK_RUNNER}, ledger format ${LEDGER_VERSION}, at ${root}\n`);
  }
});

test("WP-5/R35 (a) the plugin's package.json, its manifest and its marketplace entry carry package.json's version", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+/, 'package.json has a version');
  assert.equal(readJson(path.join(ROOT, 'plugin', 'package.json')).version, VERSION);
  assert.equal(readJson(path.join(ROOT, 'plugin', '.claude-plugin', 'plugin.json')).version, VERSION);
  const entry = readJson(path.join(ROOT, '.claude-plugin', 'marketplace.json')).plugins.find((p) => p.source === './plugin');
  assert.ok(entry, 'the marketplace lists ./plugin');
  assert.equal(entry.version, VERSION, 'the marketplace entry carries the version (its format has one)');
});

test("WP-5/R35 (a) sync-plugin.mjs writes package.json's version into the plugin and the marketplace, and --check names each place that differs", () => {
  const repo = sourcesAt();
  const manifest = path.join(repo, 'plugin', '.claude-plugin', 'plugin.json');
  const market = path.join(repo, '.claude-plugin', 'marketplace.json');
  const fresh = sync(repo, '--check');
  assert.equal(fresh.code, 0, `a copy of the sources matches: ${fresh.out}`);
  // a new version in package.json, not synced: every place that still says the old one is named
  setVersion(repo, '9.8.7');
  const drift = sync(repo, '--check');
  assert.equal(drift.code, 1, drift.out);
  for (const f of ['package.json', 'plugin.json', 'marketplace.json']) assert.match(drift.out, new RegExp(esc(f)), `--check names ${f}:\n${drift.out}`);
  // synced: the version is everywhere, and both copies of wl report it
  const synced = sync(repo);
  assert.equal(synced.code, 0, synced.out);
  assert.equal(sync(repo, '--check').code, 0, 'synced, the plugin matches its sources');
  assert.equal(readJson(path.join(repo, 'plugin', 'package.json')).version, '9.8.7');
  assert.equal(readJson(manifest).version, '9.8.7');
  assert.equal(readJson(market).plugins.find((p) => p.source === './plugin').version, '9.8.7');
  for (const root of [repo, path.join(repo, 'plugin')]) assert.match(versionOf(path.join(root, 'bin', 'wl')).stdout, /^wl 9\.8\.7: /, root);
  // one place drifts alone: it is the one named
  for (const [file, set] of [
    [manifest, (o) => { o.version = '9.8.6'; }],
    [market, (o) => { o.plugins.find((p) => p.source === './plugin').version = '9.8.6'; }],
  ]) {
    const was = fs.readFileSync(file, 'utf8');
    const o = JSON.parse(was);
    set(o);
    fs.writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`);
    const one = sync(repo, '--check');
    assert.equal(one.code, 1, `${file}: ${one.out}`);
    assert.match(one.out, new RegExp(esc(path.basename(file))), one.out);
    assert.match(one.out, /9\.8\.6/, `it says what the file has: ${one.out}`);
    fs.writeFileSync(file, was);
  }
});

test('WP-5/R35 (d) with no version in package.json, sync-plugin.mjs and --check fail and say so, writing nothing, and wl version says the version is unknown', () => {
  const repo = sourcesAt();
  const manifest = path.join(repo, 'plugin', '.claude-plugin', 'plugin.json');
  const before = fs.readFileSync(manifest, 'utf8');
  setVersion(repo, null);
  for (const args of [['--check'], []]) {
    const r = sync(repo, ...args);
    assert.equal(r.code, 1, `${args[0] ?? 'a sync'}: ${r.out}`);
    assert.match(r.out, /package\.json[^\n]*no version|no version[^\n]*package\.json/, `${args[0] ?? 'a sync'}: ${r.out}`);
  }
  assert.equal(fs.readFileSync(manifest, 'utf8'), before, 'nothing was written without a version');
  assert.equal(fs.readFileSync(path.join(repo, 'lib', 'version.js'), 'utf8'), fs.readFileSync(path.join(ROOT, 'lib', 'version.js'), 'utf8'), 'nor lib/version.js');
  // wl version takes its version from lib/version.js, which a sync writes from package.json and so
  // never without one (WP-5/R39): a copy whose constant holds none says the version is unknown
  setConstant(repo, null);
  const v = versionOf(path.join(repo, 'bin', 'wl'));
  assert.equal(v.status, 1, `wl version fails when it can't say its version: ${v.stdout}`);
  assert.match(v.stdout + v.stderr, /version unknown/);
  assert.match(v.stderr, new RegExp(esc(path.join(repo, 'lib', 'version.js'))));
});

// ---------- (b) and (d): a command compared with this session's recorded hooks copy (WP-5/R38) ----------

test("WP-5/R35 (b) a command of a copy at another version, check runner or ledger format than the one this session's hooks recorded says so, naming both copies, their versions and which is older", () => {
  // the hooks' copy is behind in version
  const s = project();
  const old = copyAt(tmpDir('wl-r35-old-'), { version: '0.0.1', checkout: true });
  start(path.join(old, 'bin', 'wl'), s);
  const r = command(BIN, s, ['status']);
  assert.equal(r.code, 0, r.stderr);
  says(r, HERE, VERSION, `check runner ${CHECK_RUNNER}`, old, '0.0.1', /The copy the hooks run is older/, `Run ${old}/bin/wl in place of wl`);
  // an earlier check runner in the hooks: what this command would record is not judged alike, so it is refused
  const s2 = project();
  const runner = copyAt(tmpDir('wl-r35-runner-'), { runner: CHECK_RUNNER - 1 });
  start(path.join(runner, 'bin', 'wl'), s2);
  const w = command(BIN, s2, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}`);
  says(w, runner, `check runner ${CHECK_RUNNER - 1}`, /The copy the hooks run is older/, /refused/);
  // an earlier ledger format in the hooks: the same
  const s3 = project();
  const format = copyAt(tmpDir('wl-r35-format-'), { format: LEDGER_VERSION - 1 });
  start(path.join(format, 'bin', 'wl'), s3);
  const f = command(BIN, s3, ['status']);
  assert.equal(f.code, 0, `a command that reads runs: ${f.stderr}`);
  says(f, format, `ledger format ${LEDGER_VERSION - 1}`, /The copy the hooks run is older/);
});

test("WP-5/R35 (b) a command in an attended session whose hooks recorded no copy can't tell, and refuses to record; one in a shell that isn't attended, as a test harness runs it, is not compared", () => {
  const s = project();
  seed(s, () => {});
  const w = command(BIN, s, ['new', 'Not recorded']);
  assert.equal(w.code, 1, `refused: ${w.stdout}`);
  says(w, /can't tell/, /names no copy/, /fails closed/);
  const r = command(BIN, s, ['status']);
  assert.equal(r.code, 0, r.stderr);
  says(r, /can't tell/);
  // a harness that forces attendance runs no attended shell: nothing is compared
  const forced = command(BIN, s, ['new', 'Recorded by a forced harness'], { forced: true });
  assert.equal(forced.code, 0, forced.stderr);
  quiet(forced, 'a forced harness');
});

test("WP-5/R35 (b) the same copy, run through a link or a linked folder, or a copy at the same version, check runner and ledger format (a checkout's plugin folder, a cached plugin): a command says nothing", () => {
  const s = project();
  start(BIN, s);
  assert.equal(recordOf(s)?.root, HERE, 'the hooks recorded this copy');
  quiet(command(path.join(wlLink(BIN), 'wl'), s, ['status']), 'through a link');
  quiet(command(path.join(linkedDir(path.join(ROOT, 'bin')), 'wl'), s, ['status']), 'through a linked folder');
  // the checkout's plugin folder runs the hooks: another folder, the same numbers
  const s2 = project();
  start(path.join(ROOT, 'plugin', 'bin', 'wl'), s2, { pluginRoot: path.join(ROOT, 'plugin') });
  assert.equal(recordOf(s2)?.root, path.join(HERE, 'plugin'));
  quiet(command(BIN, s2, ['status']), "the checkout's plugin folder");
  // a plugin in Claude Code's cache at this version
  const s3 = project();
  const cached = copyAt(path.join(tmpDir('wl-r35-home-'), '.claude', 'plugins', 'cache', 'agent-ledger', 'agent-ledger', VERSION), { plugin: true });
  start(path.join(cached, 'bin', 'wl'), s3, { pluginRoot: cached });
  quiet(command(BIN, s3, ['status']), 'a cached plugin at this version');
});

test("WP-5/R35 (b)(d) a recorded copy that can't be read, or a command whose own version can't be read: it says it can't tell, and why, never that the copies match", () => {
  for (const [what, copy, why] of [
    ['a copy whose folder is not a path', { version: VERSION, runner: CHECK_RUNNER, format: LEDGER_VERSION, root: 'agent-ledger' }, /names no folder/],
    ['a copy whose ledger format is not a number', { version: VERSION, runner: CHECK_RUNNER, format: 'three', root: HERE }, /names no ledger format/],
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
  // the command's own copy has no version (its lib/version.js holds none: WP-5/R39); the hooks' copy is this checkout's
  const s = project();
  start(BIN, s);
  const own = copyAt(tmpDir('wl-r35-own-'), { version: null });
  const r = command(path.join(own, 'bin', 'wl'), s, ['status']);
  assert.equal(r.code, 0, r.stderr);
  says(r, /can't tell/, path.join(own, 'lib', 'version.js'), HERE);
});

// ---------- (c) one step to upgrade both ----------

test('WP-5/R35 (c) a checkout user on a temporary HOME: every copy install.sh sets up is the checkout\'s, and updating the checkout moves them together', () => {
  const home = tmpDir('wl-r35-home-');
  const co = checkoutAt();
  const s = project();
  install(co, home, '--user');
  install(co, home, '--project', s.repo);
  const onPath = path.join(home, '.local', 'bin');
  assert.equal(fs.realpathSync(path.join(onPath, 'wl')), path.join(co, 'bin', 'wl'), "install.sh links ~/.local/bin/wl to the checkout's bin/wl");
  const hooked = readJson(path.join(s.repo, '.claude', 'settings.local.json')).hooks.SessionStart.flatMap((g) => g.hooks).map((h) => h.command);
  assert.ok(hooked.includes(`"${co}/bin/wl" hook session-start`), `the project's hooks run the checkout's bin/wl: ${hooked}`);
  const PATH = pathOf(onPath);
  // the project's hooks run the checkout's bin/wl; the plugin's run its plugin/ folder, which Claude
  // Code reads in place for a marketplace added from a local folder (install.sh --user adds the
  // checkout). Each records its copy, and wl as the agent runs it (~/.local/bin/wl) says nothing
  const copies = () => {
    for (const [bin, pluginRoot] of [[path.join(co, 'bin', 'wl'), null], [path.join(co, 'plugin', 'bin', 'wl'), path.join(co, 'plugin')]]) {
      const run = project();
      start(bin, run, { PATH, home, pluginRoot });
      assert.equal(recordOf(run)?.root, pluginRoot ?? co, `${bin}'s hooks record their copy`);
      quiet(command(path.join(onPath, 'wl'), run, ['status'], { PATH, home }), `${path.join(onPath, 'wl')} in the session ${bin} runs the hooks of`);
    }
    return [path.join(onPath, 'wl'), path.join(co, 'plugin', 'bin', 'wl')].map((b) => versionOf(b).stdout.replace(/, at .*\n$/, ''));
  };
  assert.deepEqual(copies(), Array(2).fill(`wl ${VERSION}: check runner ${CHECK_RUNNER}, ledger format ${LEDGER_VERSION}`));
  // the one step: the checkout is updated. A pull brings the sources and the plugin/ copy together
  // (sync-plugin.mjs keeps them in step in every commit); here, a new version and check runner
  setVersion(co, '9.9.9');
  edit(path.join(co, 'lib', 'evidence.js'), RUNNER_LINE(CHECK_RUNNER), RUNNER_LINE(CHECK_RUNNER + 1));
  const synced = sync(co);
  assert.equal(synced.code, 0, synced.out);
  assert.deepEqual(copies(), Array(2).fill(`wl 9.9.9: check runner ${CHECK_RUNNER + 1}, ledger format ${LEDGER_VERSION}`));
  // uninstalled for the user, the link is gone; the project's hooks still run, and record, the checkout's wl
  install(co, home, '--uninstall', '--user');
  assert.equal(holdsWl(onPath), false, 'the uninstall removed ~/.local/bin/wl');
  const after = project();
  start(path.join(co, 'bin', 'wl'), after, { PATH, home });
  assert.equal(recordOf(after)?.version, '9.9.9');
});

test("WP-5/R35 (c) a plugin user on a temporary HOME: the cached plugin's hooks record it; a checkout's newer wl run in that session says the hooks' copy is older and names it to run, with no plugin command guessed; after the update, a new session's record matches it", () => {
  const home = tmpDir('wl-r35-home-');
  const cache = path.join(home, '.claude', 'plugins', 'cache', 'agent-ledger', 'agent-ledger');
  const v1 = copyAt(path.join(cache, '0.0.1'), { version: '0.0.1', plugin: true });
  const s1 = project();
  start(path.join(v1, 'bin', 'wl'), s1, { home, pluginRoot: v1 });
  assert.equal(recordOf(s1)?.root, v1);
  // the plugin's own wl, which Claude Code puts on the agent's PATH, says nothing
  quiet(command(path.join(v1, 'bin', 'wl'), s1, ['status'], { home }), "the plugin's own wl");
  // a checkout's newer wl, run in that session
  const co = copyAt(tmpDir('wl-r35-co-'), { checkout: true });
  const r = command(path.join(co, 'bin', 'wl'), s1, ['status'], { home });
  says(r, v1, '0.0.1', co, VERSION, /The copy the hooks run is older/, `Run ${v1}/bin/wl in place of wl`, 'docs/onboarding.md step 3');
  assert.doesNotMatch(notice(r), /claude plugin update/, 'no plugin command is guessed from a path');
  // the update puts the new version beside the old one in the cache, and a new session runs it
  const v2 = copyAt(path.join(cache, VERSION), { plugin: true });
  const s2 = project();
  start(path.join(v2, 'bin', 'wl'), s2, { home, pluginRoot: v2 });
  quiet(command(path.join(co, 'bin', 'wl'), s2, ['status'], { home }), 'the updated plugin and the checkout, at one version');
});
