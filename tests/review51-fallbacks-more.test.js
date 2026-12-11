// Three more silent fallbacks of the kind the audit found (WP-15/R11), noticed while fixing
// WP-15/R8, tests first. All in lib/evidence.js:
// - gitHead read a failed `git rev-parse --show-toplevel` as "outside git": {head: null}, no error.
//   wl new then recorded a package with no base, as one made outside git.
// - checkDirFor did the same: null, which its callers take as "the checkout's root". A check
//   declared in a subdirectory was recorded for, and run in, the root.
// - listChangedSince read a time it can't parse as "the list did not change": a package with no
//   base and an unreadable `created` was not opted in after a commit deleted .wl-consequential.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, gitRepo, runWl, tmpDir } from './helpers.js';
import { ledgerPaths, readLedger, resolveLedgerDir } from '../lib/store.js';
import { checkDirFor, consequentialState, gitHead, gitTree } from '../lib/evidence.js';

const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` is killed by a signal when any argument is `arg` (a git that could not finish), else the real one. */
function killedOn(arg) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r51-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "${arg}" ]; then kill -9 $$; fi; done\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** A git that refuses the repository the way safe.directory does: exit 128. */
function dubious() {
  const dir = tmpDir('wl-r51-git-');
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "fatal: detected dubious ownership in repository at \'$PWD\'" >&2\nexit 128\n', { mode: 0o755 });
  return dir;
}
const before = (dir) => `${dir}${path.delimiter}${process.env.PATH}`;
function withPath(PATH, fn) {
  const old = process.env.PATH;
  process.env.PATH = PATH;
  try { return fn(); } finally { process.env.PATH = old; }
}
/** What `fn` did: {got} or {err}. */
const tried = (fn) => { try { return { got: fn() }; } catch (e) { return { err: e }; } };
let n = 0;
const SESSION = () => ({ CLAUDE_CODE_SESSION_ID: `51515151-eeee-4eee-8eee-${String(++n).padStart(12, '0')}` });
const packagesOf = (repo) => readLedger(ledgerPaths(resolveLedgerDir(repo, {}))).packages;

describe('WP-15/R11 gitHead: a failed git rev-parse --show-toplevel is "can\'t tell", never "outside git"', () => {
  for (const [what, bin] of [['killed by a signal', () => killedOn('--show-toplevel')], ['refusing the repository (exit 128, dubious ownership)', dubious]]) {
    test(`R11 gitHead in a repository with git ${what}: it throws, or says why it has no head; it does not answer {head: null} with nothing else`, () => {
      const repo = gitRepo('wl-r51-head-');
      const { got, err } = withPath(before(bin()), () => tried(() => gitHead(repo)));
      assert.ok(err || got?.error, `gitHead answered ${JSON.stringify(got)}: read as outside git`);
      assert.match(String(err?.message ?? got.error), /git/);
    });
  }

  test('R11 wl new with rev-parse --show-toplevel killed: refused, saying why; no package is made with no base, as if outside git', () => {
    const repo = gitRepo('wl-r51-new-');
    const env = SESSION();
    assert.equal(runWl(['status'], { cwd: repo, env }).code, 0, 'the fixture: wl works here');
    const r = runWl(['new', 'work that starts at HEAD'], { cwd: repo, env: { ...env, PATH: before(killedOn('--show-toplevel')) } });
    const made = packagesOf(repo);
    assert.notEqual(r.code, 0, `wl new exited 0 and made ${JSON.stringify(made.map((pk) => ({ id: pk.id, base: pk.base ?? null })))}`);
    assert.match(r.stderr, /git/);
    assert.deepEqual(made, []);
  });

  test('R11 control: with git working, gitHead answers HEAD, the branch and the checkout\'s root, and wl new records HEAD as the package\'s base', () => {
    const repo = gitRepo('wl-r51-head-ok-');
    const head = git(repo, 'rev-parse', 'HEAD');
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    assert.deepEqual(gitHead(sub), { head, branch: 'main', worktree: repo });
    const r = runWl(['new', 'work that starts at HEAD'], { cwd: repo, env: SESSION() });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(packagesOf(repo).map((pk) => pk.base), [head]);
  });

  test('R11 control: outside any repository gitHead still answers "outside git": no head, no branch, the folder itself, and no error', () => {
    const dir = tmpDir('wl-r51-head-outside-');
    assert.deepEqual(gitHead(dir), { head: null, worktree: dir, branch: null });
  });
});

describe('WP-15/R11 checkDirFor: a failed git rev-parse --show-toplevel is "can\'t tell", never "outside git" (which its callers take as the checkout\'s root)', () => {
  /** A repository with a subdirectory that holds a.txt: `test -f a.txt` passes there and fails at the root. */
  const withSub = (prefix) => {
    const repo = gitRepo(prefix);
    const sub = path.join(repo, 'pkg');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'a.txt'), 'alpha\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'a subdirectory');
    return { repo, sub };
  };

  for (const [what, bin] of [['killed by a signal', () => killedOn('--show-toplevel')], ['refusing the repository (exit 128, dubious ownership)', dubious]]) {
    test(`R11 checkDirFor in a subdirectory with git ${what}: it throws; it does not answer null`, () => {
      const { sub } = withSub('wl-r51-dir-');
      const { got, err } = withPath(before(bin()), () => tried(() => checkDirFor(sub)));
      assert.ok(err, `checkDirFor answered ${JSON.stringify(got)}: read as outside git, and taken as the root`);
      assert.match(String(err.message), /git/);
    });
  }

  test('R11 wl req --check from a subdirectory with rev-parse --show-toplevel killed: refused, saying why; no requirement is recorded whose check would run at the root', () => {
    const { repo, sub } = withSub('wl-r51-req-');
    const env = SESSION();
    assert.equal(runWl(['new', 'a package'], { cwd: repo, env }).code, 0);
    const r = runWl(['req', 'WP-1', 'a.txt exists', '--check', 'test -f a.txt'], { cwd: sub, env: { ...env, PATH: before(killedOn('--show-toplevel')) } });
    const reqs = packagesOf(repo)[0].requirements;
    assert.notEqual(r.code, 0, `wl req exited 0 and recorded ${JSON.stringify(reqs.map((q) => ({ id: q.id, check_dir: q.check_dir ?? null })))}`);
    assert.match(r.stderr, /git/);
    assert.deepEqual(reqs, []);
  });

  test('R11 control: with git working, checkDirFor answers the directory relative to the root (\'\' at the root), and wl req records it', () => {
    const { repo, sub } = withSub('wl-r51-dir-ok-');
    assert.equal(checkDirFor(sub), 'pkg');
    assert.equal(checkDirFor(repo), '');
    const env = SESSION();
    assert.equal(runWl(['new', 'a package'], { cwd: repo, env }).code, 0);
    const r = runWl(['req', 'WP-1', 'a.txt exists', '--check', 'test -f a.txt'], { cwd: sub, env });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(packagesOf(repo)[0].requirements.map((q) => q.check_dir), ['pkg']);
  });

  test('R11 control: outside any repository checkDirFor still answers null', () => {
    assert.equal(checkDirFor(tmpDir('wl-r51-dir-outside-')), null);
  });
});

describe('WP-15/R11 listChangedSince: a package time that can\'t be parsed counts as "the list changed" (opted in), never as unchanged', () => {
  /** A repository whose last commit deleted .wl-consequential and changed the gate it listed. */
  const listDeleted = (prefix) => {
    const repo = gitRepo(prefix);
    fs.writeFileSync(path.join(repo, '.wl-consequential'), 'gate.js\n');
    fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = false;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'gate and its list');
    fs.rmSync(path.join(repo, '.wl-consequential'));
    fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = true;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'drop the list and change the gate');
    return repo;
  };
  const noBase = (created) => ({ id: 'WP-1', state: 'active', consequential: false, created, evidence: [], asks: [], requirements: [] }); // no base: an older wl's, or made outside git

  for (const [what, created] of [['is not a time', 'not a time'], ['is missing', undefined], ['is null', null]]) {
    test(`R11 a package with no base whose created time ${what}, after a commit deleted .wl-consequential: opted in`, () => {
      const repo = listDeleted('wl-r51-list-');
      const st = consequentialState(noBase(created), gitTree(repo));
      assert.equal(st.optedIn, true, `read as "the list did not change": ${JSON.stringify({ consequential: st.consequential, unknown: st.unknown })}`);
    });
  }

  test('R11 control: the same package with a readable created time from before the commit is opted in, as before', () => {
    const repo = listDeleted('wl-r51-list-ok-');
    assert.equal(consequentialState(noBase(new Date(Date.now() - 60 * 60 * 1000).toISOString()), gitTree(repo)).optedIn, true);
  });

  test('R11 control: a readable created time in a repository that never had a list is not opted in', () => {
    const repo = gitRepo('wl-r51-list-none-');
    fs.writeFileSync(path.join(repo, 'x.js'), '1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'x');
    assert.equal(consequentialState(noBase(new Date().toISOString()), gitTree(repo)).optedIn, false);
  });

  test('R11 control: a package made well after the list was deleted, with a readable time, is not opted in: the deletion is not its own', () => {
    const repo = listDeleted('wl-r51-list-later-');
    assert.equal(consequentialState(noBase(new Date(Date.now() + 60 * 60 * 1000).toISOString()), gitTree(repo)).optedIn, false);
  });
});
