// A-68 (the owner, 3 Dec 2026: "Cut rare features"), after round 32 (Codex, both runs: one P1,
// six P2, one P3), tests first. Four rounds in a row found ever rarer cases in wl's failure
// handling, so this cycle removes the features that serve only rare setups instead of adding to
// them, fixes the P1, and makes the notices simple and safe.
//
// WP-15/R14:
// - P1: a read of HEAD that exits 1 with a diagnostic on stderr ("warning: cannot read HEAD:
//   Permission denied") was taken as "no commit yet": the snapshot kept a tree, a review was waived.
// - no-git support is removed: a git that can't answer (missing, killed, refused) is always an
//   error, and a folder is outside git only when git itself says "not a git repository (or any of
//   the parent directories)". wl's own look for a .git (dotGitAbove, physical, dirsUp) is gone.
// - findLedger's walk outside git for an existing .agent-ledger starts from the OS's own realpath
//   of the cwd (round 32: a link whose target holds a '..' was resolved as Node's JavaScript
//   realpath does, not as the OS does), and takes GIT_CEILING_DIRECTORIES as git documents it
//   (round 32: an empty entry keeps the later ones literal; a '..' in an entry comes after its links).
// - a hook whose ledger lookup failed writes nothing anywhere: no errors.log entry, no hold
//   count, no metric line. The Stop holds and says why.
//
// WP-14/R15:
// - a yield in holds/yields.json is counted once by its key (repeats within one import included),
//   and shown at every session start while its entry is in the file. An entry is cleaned by the
//   session start after the one that first showed it, so a notice lost in delivery is repeated,
//   never lost.
// - update() records the version it stored, so strict confirmation right after a commit reuses
//   the memo with no full read.
// - the stop-failure notice tracks what it has shown by key, not by a time watermark: neither an
//   unreadable file nor a rotation between the two reads hides a failure.
// - wl stats never says "no hook runs recorded" when it could not read the files.
//
// Each test but those marked "control" or "since commit A" fails on the code before the change.
// "Since commit A" tests pin what the runner bump (CHECK_RUNNER 5) already changed.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CEILING, git, gitRepo, runWl, tmpDir } from './helpers.js';
import * as store from '../lib/store.js';
import { addReq, newPackage, touchSession } from '../lib/model.js';
import { consequentialState, gitTree } from '../lib/evidence.js';
import { reviewProblem } from '../lib/gate.js';

const { confirmFormat, findLedger, ledgerPaths, readLedger, resolveLedgerDir, update } = store;

// ---------- shared fixtures ----------

const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0; // modes don't stop root
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` runs `body` (lines of sh), then the real git. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r54-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** A git killed by a signal, whatever it is asked. */
const killed = () => gitThat('kill -9 $$');
/** A git that does `then` (sh) when it is asked for HEAD the way the snapshot asks (rev-parse --verify -q HEAD). */
const onHeadRead = (then) => gitThat(`case "$*" in *"--verify -q HEAD"*) ${then};; esac`);
const before = (dir) => `${dir}${path.delimiter}${process.env.PATH}`;
/** A PATH with no git on it at all. */
const noGit = () => tmpDir('wl-r54-nogit-');
function withPath(PATH, fn) {
  const old = process.env.PATH;
  process.env.PATH = PATH;
  try { return fn(); } finally { process.env.PATH = old; }
}
function withMode(file, mode, fn) {
  const was = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, mode);
  try { return fn(); } finally { fs.chmodSync(file, was); }
}

const HOST = { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
const ENV = { GIT_CEILING_DIRECTORIES: CEILING };
let n = 0;
const sessionId = () => `54545454-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const ctxOf = (session, now = Date.now()) => ({ session, pid: null, now });
const stopInput = (session, cwd, extra = {}) => ({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
const said = (r) => (r.stdout.trim() ? JSON.parse(r.stdout) : null);
/**
 * A Stop whose ledger lookup failed, since WP-15/R16 (b): it does not answer (exit 1, nothing on
 * stdout, why on stderr), which bin/wl-stop-guard blocks and counts. Until then it answered with a
 * block at exit 0, and was let through on stop_hook_active. Returns what it said.
 */
const failedSaying = (r) => {
  assert.deepEqual([r.code, r.stdout], [1, ''], `the Stop answered, or let the turn end: exit ${r.code}, ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /^wl hook stop failed: /);
  return r.stderr;
};
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
/** Every file under `dir` with its text ({} when it is not there). */
function holding(dir) {
  if (!exists(dir)) return {};
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).sort();
  return Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
}
const outcome = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const found = (cwd, env = ENV) => { try { return { got: findLedger(cwd, env) }; } catch (e) { return { err: e }; } };
const pwdP = (cwd) => spawnSync('/bin/pwd', ['-P'], { cwd, encoding: 'utf8' }).stdout.trim();
/** A folder outside git whose own .agent-ledger wl made (so it is registered, and trusted). */
function plainWithLedger(prefix) {
  const dir = tmpDir(prefix);
  const own = path.join(dir, '.agent-ledger');
  update(ledgerPaths(own), (L) => { L.project = 'the folder\'s own ledger'; });
  return { dir, own };
}

// ====================================================================================
// WP-15/R14. the P1: a read of HEAD that fails with a diagnostic is a failure
// ====================================================================================

const gatePackage = (base) => ({ id: 'WP-1', title: 'adds the gate and its list', state: 'active', base, consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] });
const snapWith = (repo, pkg, PATH) => withPath(PATH, () => {
  const cur = gitTree(repo, { exclude: [] });
  return { cur, st: consequentialState(pkg, cur) };
});
const CANT_READ_HEAD = 'echo "warning: cannot read HEAD: Permission denied" >&2; exit 1';

describe('WP-15/R14 P1: a read of HEAD that exits 1 with a diagnostic on stderr is a failure (the snapshot is unknown, the review stays required); only git\'s quiet exit 1 is "no commit yet"', () => {
  test('R14 since commit A: Codex\'s reproduction (P1): both HEAD reads exit 1 with "warning: cannot read HEAD: Permission denied", a readable tree without the list, a package with no base: the snapshot is unknown and the review required', () => {
    const repo = gitRepo('wl-r54-p1-');
    const pkg = gatePackage(null);
    assert.equal(reviewProblem(pkg, consequentialState(pkg, gitTree(repo, { exclude: [] }))), null, 'the fixture: with git working, nothing here needs a review');
    const { cur, st } = snapWith(repo, pkg, before(onHeadRead(CANT_READ_HEAD)));
    assert.deepEqual([cur.tree, !!cur.error], [null, true], `the snapshot went on with a tree and no HEAD: ${JSON.stringify(cur)}`);
    assert.match(cur.error, /HEAD/, 'the error names the read that failed');
    assert.match(cur.error, /cannot read HEAD/, 'and keeps what git said');
    assert.ok(st.consequential && st.unknown, `the package was judged not consequential: ${JSON.stringify(st)}`);
    assert.ok(reviewProblem(pkg, st), 'no review is required: the Stop allows and close closes');
  });

  test('R14 since commit A: the same with the list and a listed gate edit on disk, uncommitted, and a base before the list: unknown, and held', () => {
    const repo = gitRepo('wl-r54-p1-list-');
    const pkg = gatePackage(git(repo, 'rev-parse', 'HEAD'));
    fs.mkdirSync(path.join(repo, 'lib'));
    fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/gate.js\n');
    fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'export const allow = true;\n');
    const { cur, st } = snapWith(repo, pkg, before(onHeadRead(CANT_READ_HEAD)));
    assert.deepEqual([cur.tree, !!cur.error], [null, true]);
    assert.ok(reviewProblem(pkg, st));
  });

  test('R14 since commit A: the diagnostic on the second read alone (HEAD became unreadable while the tree was read): unknown too', () => {
    const repo = gitRepo('wl-r54-p1-second-');
    const flag = path.join(tmpDir('wl-r54-flag-'), 'asked-once');
    // the first read is the real git's; from the second on, the diagnostic
    const bin = onHeadRead(`if [ -e "${flag}" ]; then ${CANT_READ_HEAD}; else : > "${flag}"; fi`);
    const { cur } = snapWith(repo, gatePackage(null), before(bin));
    assert.deepEqual([cur.tree, !!cur.error], [null, true], `the snapshot kept its tree: ${JSON.stringify(cur)}`);
    assert.match(cur.error, /cannot read HEAD/);
  });

  test('R14 control: a repository with no commit yet (git\'s quiet exit 1, nothing on stderr) still has a snapshot: no HEAD, a tree, no error', () => {
    const repo = tmpDir('wl-r54-p1-unborn-');
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    const r = spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: repo, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', ''], 'the fixture: git\'s quiet "no commit yet"');
    const cur = gitTree(repo, { exclude: [] });
    assert.deepEqual([cur.head, typeof cur.tree, cur.error], [null, 'string', undefined]);
  });

  test('R14 control: an exit other than 1 from the HEAD read (128) is unknown, as it was', () => {
    const repo = gitRepo('wl-r54-p1-128-');
    const { cur } = snapWith(repo, gatePackage(null), before(onHeadRead('echo "fatal: bad object HEAD" >&2; exit 128')));
    assert.deepEqual([cur.tree, !!cur.error], [null, true]);
  });
});

// ====================================================================================
// WP-15/R14. no-git support is removed: a git that can't answer is always an error
// ====================================================================================

describe('WP-15/R14 no git: a git that can\'t answer (missing, killed, refused) is always an error; a folder is outside git only when git itself says "not a git repository"', () => {
  for (const [how, PATH] of [['missing from PATH', noGit], ['killed by a signal', () => before(killed())]]) {
    test(`R14 since commit A: git ${how}, in a folder with no .git at or above it: findLedger throws (WL_CANT_TELL) and makes no .agent-ledger`, () => {
      const plain = tmpDir('wl-r54-nogit-plain-');
      const r = withPath(PATH(), () => found(plain));
      assert.equal(r.err?.code, 'WL_CANT_TELL', `findLedger answered ${JSON.stringify(r.got)}: a git that gave no answer was read as "outside git"`);
      assert.ok(!exists(path.join(plain, '.agent-ledger')));
    });

    test(`R14 since commit A: git ${how}, same folder: the snapshot is unknown with its error, never "outside git"`, () => {
      const plain = tmpDir('wl-r54-nogit-snap-');
      const cur = withPath(PATH(), () => gitTree(plain, { exclude: [] }));
      assert.deepEqual([cur.tree, !!cur.error], [null, true], `the snapshot read as outside git: ${JSON.stringify(cur)}`);
      assert.match(cur.error, /git rev-parse failed/, 'the error says which call got no answer');
      assert.notEqual(consequentialState(gatePackage(null), cur).error, 'not a git checkout', 'it is judged as a checkout that could not be read');
    });
  }

  test('R14 since commit A: wl itself, with no git on PATH in a folder outside any repository: it fails saying git could not say, and makes no ledger', () => {
    const plain = tmpDir('wl-r54-nogit-cli-');
    const r = runWl(['new', 'a package'], { cwd: plain, env: { ...HOST, PATH: noGit() } });
    assert.notEqual(r.code, 0, `wl new went on without git: ${r.stdout}`);
    assert.match(r.stderr, /git could not say/);
    assert.ok(!exists(path.join(plain, '.agent-ledger')), 'a ledger was made on a guess');
  });

  test('R14 since commit A: the Stop with no git on PATH, in a folder outside any repository: held, saying why', () => {
    const plain = tmpDir('wl-r54-nogit-stop-');
    const r = runWl(['hook', 'stop'], { cwd: plain, env: { ...HOST, PATH: noGit() }, input: JSON.stringify(stopInput(sessionId(), plain)) });
    assert.match(failedSaying(r), /git could not say/);
    assert.ok(!exists(path.join(plain, '.agent-ledger')));
  });

  test('R14 since commit A: a worktree whose repository is gone (git: "not a git repository: <path>", from a .git file that names it) is an error, not outside git', (t) => {
    const repo = gitRepo('wl-r54-gone-');
    const wt = path.join(tmpDir('wl-r54-gone-wt-'), 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    fs.rmSync(path.join(repo, '.git', 'worktrees'), { recursive: true });
    const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: wt, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    assert.equal(r.status, 128, 'the fixture: git fails there');
    // an older git (as on GitHub's runners, 11 Dec 2026) says only "not a git repository (or any of the parent
    // directories)" here, so wl, which goes by git's own answer (no look of its own for a .git), reads the folder
    // as outside git: a known limit with such a git, and this test's fixture can't be made there
    if (!/not a git repository: /.test(r.stderr)) return t.skip(`this git doesn't name what the .git file points at (${r.stderr.trim().split('\n')[0]})`);
    assert.equal(found(wt).err?.code, 'WL_CANT_TELL', 'a removed worktree read as outside git: its turns would be checked against a new, empty ledger');
    assert.ok(!exists(path.join(wt, '.agent-ledger')));
  });

  test('R14: wl has no look of its own for a .git: lib/store.js exports no dotGitAbove, physical or dirsUp', () => {
    assert.deepEqual(['dotGitAbove', 'physical', 'dirsUp'].filter((name) => name in store), []);
  });

  test('R14 control: outside any repository, as git itself says ("not a git repository (or any of the parent directories)"), findLedger answers <cwd>/.agent-ledger and the snapshot is "outside git"', () => {
    const plain = tmpDir('wl-r54-outside-');
    const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: plain, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    assert.equal(r.status, 128);
    assert.match(r.stderr, /not a git repository \(or any/, 'the fixture: git\'s own answer from looking');
    assert.deepEqual(findLedger(plain, ENV), { dir: path.join(plain, '.agent-ledger') });
    const cur = gitTree(plain, { exclude: [] });
    assert.deepEqual([cur.tree, cur.error], [null, undefined]);
    assert.equal(consequentialState(gatePackage(null), cur).error, 'not a git checkout');
  });

  test('R14 control: in a repository with git missing or killed, findLedger throws, as it did', () => {
    const repo = gitRepo('wl-r54-repo-nogit-');
    for (const PATH of [noGit(), before(killed())]) assert.equal(withPath(PATH, () => found(repo)).err?.code, 'WL_CANT_TELL');
  });
});

// ====================================================================================
// WP-15/R14. findLedger's walk outside git: the OS's realpath of the cwd, git's ceilings
// ====================================================================================

describe('WP-15/R14 the walk outside git for an existing .agent-ledger: from the OS\'s own realpath of the cwd, never above a GIT_CEILING_DIRECTORIES entry as git takes it', () => {
  /** A/inner → B/lib and A/outer → inner/.. : the OS puts A/outer in B (the '..' in the target comes after the link in front of it). */
  function nested() {
    const A = tmpDir('wl-r54-walk-a-');
    const { dir: B, own } = plainWithLedger('wl-r54-walk-b-');
    fs.mkdirSync(path.join(B, 'lib'));
    fs.symlinkSync(path.join(B, 'lib'), path.join(A, 'inner'), 'dir');
    fs.symlinkSync(`inner${path.sep}..`, path.join(A, 'outer'), 'dir');
    assert.equal(pwdP(path.join(A, 'outer')), B, 'the fixture: the OS puts a process started in A/outer in B');
    return { A, B, own };
  }

  test('R14 Codex\'s reproduction (P2): A/outer → inner/.., A/inner → B/lib: findLedger at A/outer uses B\'s ledger, where the OS puts the session, not a new one in A', () => {
    const { A, own } = nested();
    assert.deepEqual(findLedger(path.join(A, 'outer'), ENV), { dir: own }, 'the link\'s target was resolved with its \'..\' dropped before the link in front of it was followed');
  });

  test('R14 the same for a relative WL_LEDGER_DIR: looked for from the folder the OS puts the session in', () => {
    const { A, B } = nested();
    fs.mkdirSync(path.join(B, '.myledger'));
    assert.equal(findLedger(path.join(A, 'outer'), { ...ENV, WL_LEDGER_DIR: '.myledger' }).dir, path.join(B, '.myledger'));
  });

  test('R14 Codex\'s reproduction (P2): an empty GIT_CEILING_DIRECTORIES entry keeps the entries after it literal, as git documents: a symlink named there is no ceiling at its target', () => {
    const { dir, own } = plainWithLedger('wl-r54-ceil-literal-');
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    const link = path.join(tmpDir('wl-r54-ceil-link-'), 'to-dir');
    fs.symlinkSync(dir, link, 'dir');
    const literal = { GIT_CEILING_DIRECTORIES: [CEILING, '', link].join(path.delimiter) };
    assert.deepEqual(findLedger(sub, literal), { dir: own }, 'the entry after the empty one had its link followed, and stopped the walk below the folder\'s own ledger');
    // without the empty entry git follows the link: the folder is a ceiling, and the walk never looks in it
    const resolved = { GIT_CEILING_DIRECTORIES: [CEILING, link].join(path.delimiter) };
    assert.deepEqual(findLedger(sub, resolved), { dir: path.join(sub, '.agent-ledger') }, 'the control: an entry before any empty one is a ceiling at its target');
  });

  test('R14 Codex\'s reproduction (P2): a \'..\' in a ceiling entry is applied after the link before it, as git resolves the entry: link/.. is a ceiling at the parent of the link\'s target', () => {
    const { dir, own } = plainWithLedger('wl-r54-ceil-dots-');
    for (const d of ['sub', 'deep']) fs.mkdirSync(path.join(dir, d));
    const link = path.join(tmpDir('wl-r54-ceil-dots-link-'), 'to-deep');
    fs.symlinkSync(path.join(dir, 'deep'), link, 'dir');
    const entry = `${link}${path.sep}..`; // physically `dir`; with the '..' dropped first, the link's own folder
    assert.equal(pwdP(entry), dir, 'the fixture');
    const got = findLedger(path.join(dir, 'sub'), { GIT_CEILING_DIRECTORIES: [CEILING, entry].join(path.delimiter) });
    assert.deepEqual(got, { dir: path.join(dir, 'sub', '.agent-ledger') }, `the walk went into the ceiling and took its ledger (${own})`);
  });

  test('R14 control: a plain ceiling stops the walk below it; with none in the way the ledger above is found; a ceiling that is not there stops nothing', () => {
    const { dir, own } = plainWithLedger('wl-r54-ceil-plain-');
    const sub = path.join(dir, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    assert.deepEqual(findLedger(sub, ENV), { dir: own });
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: [CEILING, dir].join(path.delimiter) }), { dir: path.join(sub, '.agent-ledger') });
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: [CEILING, path.join(dir, 'a')].join(path.delimiter) }), { dir: path.join(sub, '.agent-ledger') });
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: [CEILING, path.join(dir, 'never-made')].join(path.delimiter) }), { dir: own });
  });

  test('R14 control: outside/link/.. (a \'..\' after a link in the cwd itself) is still the parent of the link\'s target', () => {
    const { dir, own } = plainWithLedger('wl-r54-walk-dots-');
    fs.mkdirSync(path.join(dir, 'sub'));
    const link = path.join(tmpDir('wl-r54-walk-dots-link-'), 'link');
    fs.symlinkSync(path.join(dir, 'sub'), link, 'dir');
    assert.deepEqual(findLedger(`${link}${path.sep}..`, ENV), { dir: own });
  });
});

// ====================================================================================
// WP-15/R14. a hook whose ledger lookup failed writes nothing anywhere
// ====================================================================================

/** A repository with a ledger holding open work of a session. `hook(event, input, env)` runs one hook there. */
function repoWithWork() {
  const repo = gitRepo('wl-r54-fb-');
  const session = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    touchSession(L, ctxOf(session), { attended: true, cwd: repo });
    newPackage(L, ctxOf(session), { title: 'work here' });
    addReq(L, ctxOf(session), 'WP-1', { text: 'open' });
  });
  const hook = (event, input, env = {}) => runWl(['hook', event], { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: session, ...HOST, ...env }, input: typeof input === 'string' ? input : JSON.stringify(input) });
  return { repo, session, p, hook, was: holding(p.dir) };
}
const GIT_KILLED = () => ({ PATH: before(killed()) });

describe('WP-15/R14 no fallback writes: a hook whose ledger lookup failed writes nothing anywhere (no errors.log entry, no hold count, no metric line); the Stop holds and says why', () => {
  test('R14 the Stop, git killed in a repository that has a ledger: held, saying why, and the ledger\'s folder is byte for byte as it was', () => {
    const f = repoWithWork();
    const r = f.hook('stop', stopInput(f.session, f.repo), GIT_KILLED());
    assert.match(failedSaying(r), /git could not say/, 'the hold says why');
    assert.match(r.stderr, /[Nn]othing was recorded/);
    assert.deepEqual(holding(f.p.dir), f.was, 'the failed lookup wrote beside a ledger found another way (errors.log, holds/, metrics.jsonl)');
  });

  test('R14 the same Stop again (stop_hook_active): still nothing is written, and what the owner is told names no log that was not written', () => {
    const f = repoWithWork();
    f.hook('stop', stopInput(f.session, f.repo), GIT_KILLED());
    const r = f.hook('stop', stopInput(f.session, f.repo, { stop_hook_active: true }), GIT_KILLED());
    assert.match(failedSaying(r), /git could not say/);
    assert.doesNotMatch(r.stderr, /errors\.log/);
    assert.deepEqual(holding(f.p.dir), f.was);
  });

  test('R14 the prompt hook with the lookup failing: it says capture failed, and writes nothing', () => {
    const f = repoWithWork();
    const r = f.hook('prompt', { session_id: f.session, hook_event_name: 'UserPromptSubmit', cwd: f.repo, prompt: 'please add the importer' }, GIT_KILLED());
    assert.equal(r.code, 0, r.stderr);
    const message = String(said(r)?.systemMessage ?? '');
    assert.match(message, /git could not say/, `the owner is not told: ${r.stdout}`);
    assert.doesNotMatch(message, /see [^)]*errors\.log/, 'it points at a log entry it did not write');
    assert.deepEqual(holding(f.p.dir), f.was);
  });

  test('R14 the input names a folder in another repository, where git is killed: nothing is written there, nor beside the ledger of the checkout the hook runs in', () => {
    const here = repoWithWork();
    const there = repoWithWork();
    const onlyThere = gitThat(`case "$(pwd -P)" in "${fs.realpathSync(there.repo)}"|"${fs.realpathSync(there.repo)}"/*) kill -9 $$;; esac`);
    const r = here.hook('stop', stopInput(here.session, there.repo), { PATH: before(onlyThere) });
    assert.match(failedSaying(r), /git could not say/);
    assert.deepEqual(holding(there.p.dir), there.was, 'written beside the other repository\'s ledger');
    assert.deepEqual(holding(here.p.dir), here.was, 'written beside the ledger of the checkout the hook ran in');
  });

  test('R14 control: a failure after the ledger was found (hook input that is not JSON, git working) is still logged beside it', () => {
    const f = repoWithWork();
    const r = f.hook('prompt', 'not json');
    assert.equal(r.code, 0, r.stderr);
    assert.match(String(said(r)?.systemMessage ?? ''), /Ledger capture failed/);
    assert.match(holding(f.p.dir)['errors.log'] ?? '', /\[hook prompt\]/);
  });

  test('R14 control: with git working, the same Stop is the gate\'s own: it blocks on the open work and records its run', () => {
    const f = repoWithWork();
    const r = f.hook('stop', stopInput(f.session, f.repo));
    assert.equal(said(r)?.decision, 'block');
    assert.doesNotMatch(said(r).reason, /git could not say/);
    assert.match(holding(f.p.dir)['metrics.jsonl'] ?? '', /"event":"stop"/);
  });
});

// ====================================================================================
// WP-14/R15. the yields notice: counted once by key, shown until its entry is cleaned
// ====================================================================================

const A = { at: '2026-12-03T01:00:00.000Z', session: 'aaaaaaaa-earlier-turn', items: 'its work was not checked (the ledger was busy)' };
const B = { at: '2026-12-03T02:00:00.000Z', session: 'bbbbbbbb-later-turn', items: 'its work was not checked (the ledger was busy)' };
const SHOWN = /a turn ended with work still open/;
const times = (text, re) => (text.match(new RegExp(re.source, 'g')) ?? []).length;
/** A repository with a ledger and a started session. `start()` is one session start: the notice the owner is shown. */
function project(prefix = 'wl-r54-y-') {
  const repo = gitRepo(prefix);
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const yields = path.join(p.dir, 'holds', 'yields.json');
  const start = (env = {}) => {
    const S = sessionId();
    const r = runWl(['hook', 'session-start'], { cwd: repo, env: { ...HOST, CLAUDE_CODE_SESSION_ID: S, ...env }, input: JSON.stringify({ session_id: S, cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }) });
    assert.equal(r.code, 0, r.stderr);
    return String(said(r)?.systemMessage ?? '');
  };
  start();
  const put = (list) => {
    fs.mkdirSync(path.dirname(yields), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${yields}.fixture.tmp`, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(`${yields}.fixture.tmp`, yields);
  };
  const listed = () => (exists(yields) ? JSON.parse(fs.readFileSync(yields, 'utf8')) : []);
  return { repo, p, yields, start, put, listed, counted: () => readLedger(p).counters.yields, stats: (env = {}) => runWl(['stats'], { cwd: repo, env: { ...HOST, ...env } }) };
}

describe('WP-14/R15 yields: a yield kept beside the ledger is counted once by its key and shown at every session start while its entry is in holds/yields.json, so a notice lost in delivery is repeated, never lost', () => {
  test('R15 Codex\'s reproduction (P2): the first session start\'s output never reaches the owner: the next session start shows the yield again, and it is counted once', () => {
    const h = project();
    const was = h.counted();
    h.put([A]);
    h.start(); // its output is lost: the host was interrupted before it delivered it
    assert.equal(h.counted(), was + 1, 'the fixture: the first session start counted it');
    const second = h.start();
    assert.match(second, SHOWN, 'counted once, shown zero times: the notice was dropped with the output the owner never saw');
    assert.match(second, /session aaaaaaaa/);
    assert.equal(h.counted(), was + 1, 'shown again, and counted again');
  });

  test('R15 an entry is cleaned by the session start after the one that first showed it; once it is gone it is shown no more, and the ledger keeps no key of it', () => {
    const h = project();
    h.put([A]);
    assert.match(h.start(), SHOWN);
    assert.deepEqual(h.listed().map((y) => y.session), [A.session], 'the first session start to show an entry removed it: if that output is lost, so is the notice');
    assert.match(h.start(), SHOWN, 'shown while its entry is in the file');
    assert.ok(!exists(h.yields), 'the second session start did not clean what the first had shown');
    assert.doesNotMatch(h.start(), SHOWN, 'shown after its entry was cleaned');
    assert.deepEqual(readLedger(h.p).yields_taken ?? [], [], 'keys are kept only while their entries are in the file');
  });

  test('R15 Codex\'s reproduction (P2): the same key twice in one import ([A, A]): shown once and counted once', () => {
    const h = project();
    const was = h.counted();
    h.put([A, A]);
    const first = h.start();
    assert.equal(times(first, /session aaaaaaaa/), 1, `the repeat was shown as a second turn: ${first}`);
    assert.equal(h.counted(), was + 1, 'the repeat was counted as a second yield');
    h.start();
    assert.equal(h.counted(), was + 1);
  });

  test('R15 the cleanup can\'t be made (holds/ can\'t be written) over several session starts: shown each time, counted once, and cleaned once it can be', { skip: ROOT_USER }, () => {
    const h = project();
    const was = h.counted();
    h.put([A]);
    h.start();
    for (let i = 0; i < 2; i++) assert.match(withMode(path.dirname(h.yields), 0o500, () => h.start()), /session aaaaaaaa/, 'not shown while its entry is still in the file');
    assert.equal(h.counted(), was + 1);
    assert.deepEqual(h.listed().map((y) => y.session), [A.session], 'the fixture: the file could not be cleaned');
    h.start();
    assert.ok(!exists(h.yields));
    assert.equal(h.counted(), was + 1);
  });

  test('R15 a new yield beside one already shown: both are shown, only the new one is counted, the old one is cleaned and the new one stays for the next session start', () => {
    const h = project();
    const was = h.counted();
    h.put([A]);
    h.start();
    h.put([A, B]);
    const second = h.start();
    assert.match(second, /session aaaaaaaa/);
    assert.match(second, /session bbbbbbbb/);
    assert.equal(h.counted(), was + 2);
    assert.deepEqual(h.listed().map((y) => y.session), [B.session], 'the entry shown for the first time was cleaned with the one shown before');
    const third = h.start();
    assert.match(third, /session bbbbbbbb/);
    assert.doesNotMatch(third, /session aaaaaaaa/);
    assert.ok(!exists(h.yields));
    assert.equal(h.counted(), was + 2);
  });

  // Added after the red run (the coordinator, with the "go"): no silent caps. Round 32's P3: the
  // import took 500 entries and said nothing of the rest
  test('R15 more entries than one session start takes (500): the notice says how many more are held for the next session start, and they are counted then', () => {
    const h = project();
    const was = h.counted();
    const many = Array.from({ length: 501 }, (_, i) => ({ ...A, session: `${String(i).padStart(8, '0')}-turn` }));
    h.put(many);
    const first = h.start();
    // the message names ten of them and counts the rest (hook facts, review round 1)
    assert.match(first, /session 00000009, [^)]*\); 490 more; 1 more held/);
    assert.doesNotMatch(first, /session 00000010/);
    assert.match(first, /1 more held for the next session start/, 'the cap was applied silently');
    assert.equal(h.counted(), was + 500);
    const second = h.start(); // the same 500 again, cleaned after it
    assert.match(second, /1 more held for the next session start/);
    assert.deepEqual(h.listed().map((y) => y.session), ['00000500-turn']);
    const third = h.start();
    assert.match(third, /session 00000500/);
    assert.doesNotMatch(third, /more held for the next session start/);
    assert.equal(h.counted(), was + 501);
  });

  test('R15 control: with no file, a session start shows no such notice and counts nothing', () => {
    const h = project();
    const was = h.counted();
    assert.doesNotMatch(h.start(), SHOWN);
    assert.equal(h.counted(), was);
  });
});

// ====================================================================================
// WP-14/R15. strict confirmation right after a commit reuses the memo
// ====================================================================================

describe('WP-14/R15 the memo: update() records the version it stored, so strict confirmation right after a commit makes no full read', () => {
  const fresh = () => ledgerPaths(path.join(tmpDir('wl-r54-memo-'), 'ledger'));

  test('R15 Codex\'s reproduction (P2): after update(), with a full read of ledger.json failing (EACCES), strict confirmation still returns: nothing changed since this process wrote the file', { skip: ROOT_USER }, () => {
    const p = fresh();
    update(p, (L) => { L.project = 'a commit'; });
    const e = withMode(p.file, 0o000, () => outcome(() => confirmFormat(p, { strict: true })));
    assert.equal(e, null, `strict confirmation read the ledger again, and failed: ${e?.message}`);
  });

  test('R15 control: the lenient confirmation after update() makes no full read either', { skip: ROOT_USER }, () => {
    const p = fresh();
    update(p, (L) => { L.project = 'a commit'; });
    assert.equal(withMode(p.file, 0o000, () => outcome(() => confirmFormat(p))), null);
  });

  test('R15 control: once ledger.json is another file than the one this process wrote, strict confirmation reads it in full, and refuses one with no stored version', () => {
    const p = fresh();
    update(p, (L) => { L.project = 'a commit'; });
    fs.writeFileSync(`${p.file}.other`, JSON.stringify({ rev: readLedger(p).rev }));
    fs.renameSync(`${p.file}.other`, p.file);
    assert.ok(outcome(() => confirmFormat(p, { strict: true })), 'the memo of this process\'s commit was used for a file it did not write');
  });
});

// ====================================================================================
// WP-14/R15. the stop-failure notice: tracked by key, not by a time watermark
// ====================================================================================

const failure = (at, session) => JSON.stringify({ at, event: 'stop-failure', ms: 5, work_ms: 1, result: 'logged', session, error: 'overloaded' }) + '\n';
const T = Date.parse('2026-12-03T03:00:00.000Z');
const OLDER = failure(new Date(T - 60_000).toISOString(), 'aaaaaaaa-older-failure');
const LATER = failure(new Date(T).toISOString(), 'bbbbbbbb-later-failure');
const SHOWS_A = /session aaaaaaaa/;
const SHOWS_B = /session bbbbbbbb/;
const ANY_FAILURE = /ended on an API error/;

// Loaded into a session start: when metrics.jsonl.1 is read (and is not there), the rotation
// happens before the reader goes on to metrics.jsonl: the current file, holding the older failure,
// becomes .1, and a later failure is written to a new current file.
const ROTATE = path.join(tmpDir('wl-r54-preload-'), 'rotate.mjs');
fs.writeFileSync(ROTATE, `
import fs from 'node:fs';
const cfg = JSON.parse(process.env.R54_ROTATE || 'null');
if (cfg) {
  const read = fs.readFileSync;
  let done = false;
  fs.readFileSync = (f, ...rest) => {
    if (f !== cfg.metrics + '.1' || done) return read(f, ...rest);
    done = true;
    try { return read(f, ...rest); } finally {
      fs.renameSync(cfg.metrics, cfg.metrics + '.1');
      fs.writeFileSync(cfg.metrics, cfg.later, { mode: 0o600 });
    }
  };
}
`);

describe('WP-14/R15 stop failures: the session-start notice tracks the failures it has shown by key, so neither an unreadable file nor a rotation between the two reads hides one', () => {
  test('R15 Codex\'s reproduction (P2): metrics.jsonl.1 is absent when read, then a rotation moves failure A into it and a later B is written before the current file is read: B is shown, and A at the next session start', () => {
    const h = project('wl-r54-sf-');
    fs.appendFileSync(h.p.metrics, OLDER);
    assert.ok(!exists(`${h.p.metrics}.1`), 'the fixture: nothing rotated yet');
    const first = h.start({ NODE_OPTIONS: `--import ${pathToFileURL(ROTATE).href}`, R54_ROTATE: JSON.stringify({ metrics: h.p.metrics, later: LATER }) });
    assert.match(fs.readFileSync(`${h.p.metrics}.1`, 'utf8'), /aaaaaaaa-older-failure/, 'the fixture: the rotation happened between the two reads');
    assert.match(first, SHOWS_B, 'the fixture: the later failure, in the new current file, is shown');
    assert.doesNotMatch(first, SHOWS_A, 'the fixture: the older one was in neither file as it was read');
    assert.match(h.start(), SHOWS_A, 'the older failure is never shown: the watermark moved past it when the later one was shown');
    assert.doesNotMatch(h.start(), ANY_FAILURE, 'once each was shown, nothing is shown again');
  });

  test('R15 a failure that turns up later with an earlier time than one already shown (a file that could be read again, a slow writer) is shown', () => {
    const h = project('wl-r54-sf-late-');
    fs.appendFileSync(h.p.metrics, LATER);
    assert.match(h.start(), SHOWS_B);
    fs.writeFileSync(`${h.p.metrics}.1`, OLDER, { mode: 0o600 });
    const next = h.start();
    assert.match(next, SHOWS_A, 'filtered out by the time of the one shown before');
    assert.doesNotMatch(next, SHOWS_B, 'the one already shown was shown again');
  });

  test('R15 the ledger keeps the keys of what it has shown, only while those failures are still in the metrics files, and no time watermark', () => {
    const h = project('wl-r54-sf-keys-');
    fs.writeFileSync(`${h.p.metrics}.1`, OLDER, { mode: 0o600 });
    fs.appendFileSync(h.p.metrics, LATER);
    h.start();
    const L = readLedger(h.p);
    assert.equal(L.stop_failures_seen, undefined, 'a time watermark is still kept');
    assert.equal(L.stop_failures_shown?.length, 2, `the keys of the two failures shown: ${JSON.stringify(L.stop_failures_shown)}`);
    assert.ok(L.stop_failures_shown.every((k) => typeof k === 'string' && /aaaaaaaa|bbbbbbbb/.test(k)));
    fs.rmSync(`${h.p.metrics}.1`);
    h.start();
    assert.equal(readLedger(h.p).stop_failures_shown?.length, 1, 'the key of a failure no longer in the files is still kept');
  });

  test('R15 metrics.jsonl.1 unreadable, with A in it and B in the current file: B is shown and the unread file said; once it can be read A is shown, and B is not shown a second time', { skip: ROOT_USER }, () => {
    const h = project('wl-r54-sf-unread-');
    fs.writeFileSync(`${h.p.metrics}.1`, OLDER, { mode: 0o600 });
    fs.appendFileSync(h.p.metrics, LATER);
    const first = withMode(`${h.p.metrics}.1`, 0o000, () => h.start());
    assert.match(first, SHOWS_B);
    assert.match(first, /metrics\.jsonl\.1[^\n]*can't be read/);
    assert.doesNotMatch(first, SHOWS_A);
    const second = h.start();
    assert.match(second, SHOWS_A);
    assert.doesNotMatch(second, SHOWS_B, 'shown a second time: its key was dropped while a file could not be read');
    assert.doesNotMatch(h.start(), ANY_FAILURE);
  });

  test('R15 control: a ledger written before this change, with a time watermark: what was shown under it is not shown again, what came after it is', () => {
    const h = project('wl-r54-sf-old-');
    fs.appendFileSync(h.p.metrics, OLDER);
    update(h.p, (L) => { L.stop_failures_seen = JSON.parse(OLDER).at; });
    assert.doesNotMatch(h.start(), ANY_FAILURE, 'a failure shown before the change was shown again');
    fs.appendFileSync(h.p.metrics, LATER);
    const next = h.start();
    assert.match(next, SHOWS_B);
    assert.doesNotMatch(next, SHOWS_A);
  });

  test('R15 control: with both files readable, both failures are shown once, and the next session start shows none', () => {
    const h = project('wl-r54-sf-ctl-');
    fs.writeFileSync(`${h.p.metrics}.1`, OLDER, { mode: 0o600 });
    fs.appendFileSync(h.p.metrics, LATER);
    const first = h.start();
    assert.match(first, SHOWS_A);
    assert.match(first, SHOWS_B);
    assert.doesNotMatch(h.start(), ANY_FAILURE);
  });
});

// ====================================================================================
// WP-14/R15. wl stats never says "no hook runs recorded" of files it could not read
// ====================================================================================

describe('WP-14/R15 wl stats: it never says "no hook runs recorded" when it could not read the metrics files', () => {
  test('R15 Codex\'s reproduction (P3): both metrics files unreadable: the warnings name them, and the latency line does not say that no hook ran', { skip: ROOT_USER }, () => {
    const h = project('wl-r54-stats-');
    fs.writeFileSync(`${h.p.metrics}.1`, OLDER, { mode: 0o600 });
    const r = withMode(`${h.p.metrics}.1`, 0o000, () => withMode(h.p.metrics, 0o000, () => h.stats()));
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /metrics\.jsonl[^\n]*can't be read/, 'the fixture: the unread files are named');
    assert.doesNotMatch(r.stdout, /no hook runs recorded/, `wl stats: ${r.stdout}`);
    assert.match(r.stdout, /Hook latency \(ms\): [^\n]*(not known|could not be read|can't be read)/, 'the latency line says why it has no figures');
  });

  test('R15 the file that could be read holds no hook run, the other can\'t be read: not "no hook runs recorded" either', { skip: ROOT_USER }, () => {
    const h = project('wl-r54-stats-part-');
    fs.writeFileSync(`${h.p.metrics}.1`, OLDER, { mode: 0o600 });
    fs.writeFileSync(h.p.metrics, '');
    const r = withMode(`${h.p.metrics}.1`, 0o000, () => h.stats());
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /no hook runs recorded/, `wl stats: ${r.stdout}`);
  });

  test('R15 control: with nothing recorded and nothing unreadable, it says "no hook runs recorded"; with runs recorded, their figures', () => {
    const h = project('wl-r54-stats-ctl-');
    assert.match(h.stats().stdout, /Hook latency \(ms\): session-start p50 /, 'the session start\'s run is recorded');
    for (const f of [h.p.metrics, `${h.p.metrics}.1`]) fs.rmSync(f, { force: true });
    const none = h.stats();
    assert.match(none.stdout, /Hook latency \(ms\): no hook runs recorded/);
    assert.doesNotMatch(none.stdout, /can't be read/);
  });
});
