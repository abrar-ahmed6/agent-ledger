// Round 34 (Codex, both runs), the two one-line findings the owner asked fixed before the final
// round (A-72, "Fix 2, one final round"), tests first. WP-15/R17, two points:
//
// (a) P1: gitTry trims what git wrote to stderr, and whereIs handed that trimmed text to the exact
//     matcher (store.js saysOutsideGit). So git's discovery line with padding (a blank line after
//     it, a space before it), which the matcher refuses when it sees it, read as "outside git" on
//     the snapshot's path: the snapshot was "not a git checkout", the package not consequential,
//     and a review waived; checkDirFor answered null where it throws. The matcher sees git's
//     stderr as git wrote it, on that path too: padding is a failed lookup.
// (b) P1: with GIT_COMMON_DIR set in the environment to a path that is no repository's, and
//     GIT_DIR unset, real git (2.55) answers its whole discovery line in an intact checkout: it
//     found the .git and refused it for the variable. That is no answer from looking, as with
//     GIT_DIR: any failure with GIT_COMMON_DIR set is a failed lookup. So it is with
//     GIT_OBJECT_DIRECTORY, which git 2.55 was measured to treat the same way (a path that is not
//     there: the whole line, in an intact checkout). GIT_WORK_TREE was measured too and does not
//     reproduce: git says something else ("Invalid path", "not a valid path"), which was a failed
//     lookup already.
//
// Each test but those marked "control" fails on the code before the fix (check runner 6).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, git, gitRepo, runWl, tmpDir } from './helpers.js';
import * as store from '../lib/store.js';
import { checkDirFor, consequentialState, gitTree } from '../lib/evidence.js';
import { reviewProblem } from '../lib/gate.js';

const { findLedger, saysOutsideGit } = store;

// ---------- shared fixtures ----------

const LINE = 'fatal: not a git repository (or any of the parent directories): .git';
const HOST = { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
const ENV = { GIT_CEILING_DIRECTORIES: CEILING };
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const found = (cwd, env = ENV) => { try { return { got: findLedger(cwd, env) }; } catch (e) { return { err: e }; } };
/** Run `fn` with `vars` set in this process's environment, as git and wl's own git calls see it. */
function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, Object.hasOwn(process.env, k) ? process.env[k] : undefined]));
  Object.assign(process.env, vars);
  try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
/** What git itself answers the lookup wl makes, in `cwd`, with `env` over this process's. */
const askGit = (cwd, env = {}, args = ['rev-parse', '--path-format=absolute', '--git-common-dir']) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', ...env } });
const gatePackage = (base) => ({ id: 'WP-1', title: 'adds the gate and its list', state: 'active', base, consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] });
/** What the gate makes of the package in `cwd` now: the snapshot, the state it gives, and whether a review is required. */
function judged(cwd) {
  const pkg = gatePackage(null);
  const cur = gitTree(cwd, { exclude: [] });
  const st = consequentialState(pkg, cur);
  return { cur, st, review: reviewProblem(pkg, st) };
}
/** The snapshot is unknown, with why, and the review required. */
function assertHeld(cwd, what) {
  const { cur, st, review } = judged(cwd);
  assert.deepEqual([cur.tree, !!cur.error], [null, true], `${what}: the snapshot read as outside git: ${JSON.stringify(cur)}`);
  assert.ok(st.consequential && st.unknown, `${what}: the package was judged not consequential: ${JSON.stringify(st)}`);
  assert.ok(review, `${what}: no review is required: the Stop allows and close closes`);
}

const REAL_GIT = (() => {
  for (const d of String(process.env.PATH ?? '').split(path.delimiter)) {
    const f = path.join(d || '.', 'git');
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  throw new Error('no git on PATH');
})();
/**
 * A PATH whose git is the real one, but for `rev-parse --show-toplevel` (the snapshot's and
 * checkDirFor's first call): that exits 128 having written $WL_R56_SAID to stderr, byte for byte.
 * The ledger's own lookup (--git-common-dir) reaches the real git.
 */
function paddingGit() {
  const bin = tmpDir('wl-r56-git-');
  const sh = `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--show-toplevel" ]; then printf '%s' "$WL_R56_SAID" >&2; exit 128; fi\ndone\nexec '${REAL_GIT}' "$@"\n`;
  fs.writeFileSync(path.join(bin, 'git'), sh, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}
/** Run `fn` where git's answer to the snapshot's first call is exit 128 with `said` on stderr. */
const withSaid = (said, fn) => withEnv({ PATH: paddingGit(), WL_R56_SAID: said }, fn);

const PADDED = {
  'a blank line after it (Codex\'s reproduction)': `${LINE}\n\n`,
  'a space before it': ` ${LINE}\n`,
  'a blank line before it': `\n${LINE}\n`,
  'a tab before it': `\t${LINE}\n`,
  'spaces after it': `${LINE}  \n`,
  'two blank lines after it, and no line break of its own left': `${LINE}\n\n\n`,
};

// ====================================================================================
// WP-15/R17 (a). the exact matcher sees git's stderr untrimmed on the snapshot's path
// ====================================================================================

describe('WP-15/R17 (a) the exact matcher sees what git wrote to stderr untrimmed, on the snapshot\'s path as on the ledger\'s: git\'s discovery line with padding is a failed lookup, never "outside git"', () => {
  test('R17 (a) Codex\'s reproduction (P1): in an intact checkout the snapshot\'s first git call exits 128 with the line and padding, the ledger\'s own lookup working: the snapshot is unknown and the review required', () => {
    const repo = gitRepo('wl-r56-pad-');
    assert.equal(judged(repo).review, null, 'the fixture: with git working, nothing here needs a review');
    for (const [what, said] of Object.entries(PADDED)) {
      withSaid(said, () => {
        const r = askGit(repo, {}, ['rev-parse', '--show-toplevel']);
        assert.deepEqual([r.status, r.stdout, r.stderr], [128, '', said], 'the fixture: the first call of the snapshot fails with the padded line, byte for byte');
        assert.equal(saysOutsideGit(r), false, 'the fixture: the matcher itself refuses the padded line when it sees it');
        assert.deepEqual(found(repo).got, { dir: path.join(repo, '.git', 'agent-ledger') }, 'the fixture: the ledger\'s own lookup reaches the real git');
        assertHeld(repo, what);
      });
    }
  });

  test('R17 (a) the same for a check\'s directory: checkDirFor throws on the padded line (git did not say which checkout), where it answered null, which a check takes as "outside git"', () => {
    const repo = gitRepo('wl-r56-pad-dir-');
    assert.equal(checkDirFor(repo), '', 'the fixture: with git working, the checkout\'s root');
    for (const [what, said] of Object.entries(PADDED)) {
      withSaid(said, () => {
        let got;
        try { got = { answered: checkDirFor(repo) }; } catch (e) { got = { threw: e.message }; }
        assert.match(String(got.threw), /git could not say which checkout/, `${what}: checkDirFor answered ${JSON.stringify(got.answered)}`);
      });
    }
  });

  test('R17 (a) the reason given names git\'s line, so the owner sees what git said', () => {
    const repo = gitRepo('wl-r56-pad-why-');
    withSaid(`${LINE}\n\n`, () => {
      const cur = gitTree(repo, { exclude: [] });
      assert.match(String(cur.error), /git rev-parse failed: exit 128: fatal: not a git repository/, JSON.stringify(cur));
    });
  });

  test('R17 (a) control: the same call answering the line unpadded (with its line break, and without) is "outside git", as it was: no error, and "not a git checkout"', () => {
    const repo = gitRepo('wl-r56-unpadded-');
    for (const said of [`${LINE}\n`, LINE]) {
      withSaid(said, () => {
        const { cur, st } = judged(repo);
        assert.deepEqual([cur.tree, cur.error], [null, undefined], JSON.stringify(said));
        assert.equal(st.error, 'not a git checkout');
        assert.equal(checkDirFor(repo), null);
      });
    }
  });

  test('R17 (a) control: outside any repository the real git says exactly that line, and the snapshot is "outside git"; in a checkout it answers, and the snapshot has a tree', () => {
    const plain = tmpDir('wl-r56-outside-');
    const r = askGit(plain, {}, ['rev-parse', '--show-toplevel']);
    assert.deepEqual([r.status, r.stdout, r.stderr], [128, '', `${LINE}\n`], 'git\'s own answer from looking, byte for byte');
    const out = judged(plain);
    assert.deepEqual([out.cur.tree, out.cur.error], [null, undefined]);
    assert.equal(out.st.error, 'not a git checkout');
    assert.equal(checkDirFor(plain), null);
    const repo = gitRepo('wl-r56-inside-');
    const cur = gitTree(repo, { exclude: [] });
    assert.match(String(cur.tree), /^[0-9a-f]{40,64}$/);
    assert.equal(cur.error, undefined);
  });

  test('R17 (a) control: gitTry\'s other callers read what git said as they did: a checkout with no commit yet (git\'s quiet exit 1) has a tree and no HEAD, and another failure of the first call is an error with git\'s last line', () => {
    const fresh = tmpDir('wl-r56-fresh-');
    git(fresh, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(fresh, 'a.txt'), 'a\n');
    const cur = gitTree(fresh, { exclude: [] });
    assert.deepEqual([cur.head, cur.error], [null, undefined], JSON.stringify(cur));
    assert.match(String(cur.tree), /^[0-9a-f]{40,64}$/);
    const repo = gitRepo('wl-r56-other-');
    withSaid('\nfatal: detected dubious ownership in repository at \'/x\'\n\n', () => {
      const c = gitTree(repo, { exclude: [] });
      assert.equal(c.tree, null);
      assert.match(String(c.error), /^git rev-parse failed: exit 128: fatal: detected dubious ownership in repository at '\/x'$/);
    });
  });
});

// ====================================================================================
// WP-15/R17 (b). GIT_COMMON_DIR (and GIT_OBJECT_DIRECTORY) set in the environment: a failed lookup
// ====================================================================================

const NOT_THERE = '/nonexistent/wl-r56';
/** The variables with which real git answers its whole discovery line in an intact checkout, GIT_DIR unset, and the values measured. */
const REFUSING = [
  ['GIT_COMMON_DIR', NOT_THERE],
  ['GIT_COMMON_DIR', ''],
  ['GIT_OBJECT_DIRECTORY', NOT_THERE],
];

describe('WP-15/R17 (b) a git failure with GIT_COMMON_DIR set in the environment is a failed lookup, as with GIT_DIR (and so with GIT_OBJECT_DIRECTORY, measured the same): git\'s discovery line is then no answer from looking', () => {
  test('R17 (b) Codex\'s reproduction (P1): GIT_COMMON_DIR names no repository, GIT_DIR unset, in an intact checkout: git says its whole discovery line, findLedger throws (WL_CANT_TELL) and makes no ledger', () => {
    assert.equal(process.env.GIT_DIR, undefined, 'the fixture: GIT_DIR is not set here');
    for (const [name, value] of REFUSING.filter(([n]) => n === 'GIT_COMMON_DIR')) {
      const repo = gitRepo('wl-r56-common-');
      withEnv({ [name]: value }, () => {
        for (const args of [undefined, ['rev-parse', '--show-toplevel']]) {
          const r = askGit(repo, {}, args);
          assert.deepEqual([r.status, r.stdout, r.stderr], [128, '', `${LINE}\n`], `the fixture: git's whole discovery line, in a checkout that is intact (${name}=${JSON.stringify(value)})`);
        }
        const f = found(repo);
        assert.equal(f.err?.code, 'WL_CANT_TELL', `${name}=${JSON.stringify(value)}: findLedger answered ${JSON.stringify(f.got)}: the checkout read as outside git`);
        assert.match(f.err.message, /git could not say/);
      });
      assert.ok(!exists(path.join(repo, '.agent-ledger')), 'a ledger was made on a guess');
    }
  });

  test('R17 (b) Codex\'s reproduction, the review: with GIT_COMMON_DIR so, the snapshot is unknown, with why, the package consequential and the review required; a check\'s directory lookup throws', () => {
    for (const [name, value] of REFUSING.filter(([n]) => n === 'GIT_COMMON_DIR')) {
      const repo = gitRepo('wl-r56-common-review-');
      assert.equal(judged(repo).review, null, 'the fixture: with git working, nothing here needs a review');
      withEnv({ [name]: value }, () => {
        assertHeld(repo, `${name}=${JSON.stringify(value)}`);
        assert.throws(() => checkDirFor(repo), /git could not say which checkout/);
      });
    }
  });

  test('R17 (b) the same with GIT_OBJECT_DIRECTORY naming a folder that is not there (measured on git 2.55: the whole discovery line, in an intact checkout)', () => {
    const repo = gitRepo('wl-r56-objects-');
    withEnv({ GIT_OBJECT_DIRECTORY: NOT_THERE }, () => {
      for (const args of [undefined, ['rev-parse', '--show-toplevel']]) {
        const r = askGit(repo, {}, args);
        assert.deepEqual([r.status, r.stdout, r.stderr], [128, '', `${LINE}\n`], 'the fixture: git\'s whole discovery line, in a checkout that is intact');
      }
      assertHeld(repo, 'GIT_OBJECT_DIRECTORY');
      const f = found(repo);
      assert.equal(f.err?.code, 'WL_CANT_TELL', `findLedger answered ${JSON.stringify(f.got)}: the checkout read as outside git`);
      assert.throws(() => checkDirFor(repo), /git could not say which checkout/);
    });
    assert.ok(!exists(path.join(repo, '.agent-ledger')), 'a ledger was made on a guess');
  });

  test('R17 (b) wl itself in an intact checkout with one of them set so: it fails saying git could not say, and makes no ledger in the checkout; so does the Stop', () => {
    for (const [name, value] of REFUSING) {
      const repo = gitRepo('wl-r56-cli-');
      const env = { ...HOST, [name]: value };
      const r = runWl(['new', 'a package'], { cwd: repo, env });
      assert.notEqual(r.code, 0, `${name}=${JSON.stringify(value)}: wl new went on: ${r.stdout}`);
      assert.match(r.stderr, /git could not say/);
      const input = { session_id: '56565656-eeee-4eee-8eee-000000000001', hook_event_name: 'Stop', cwd: repo, stop_hook_active: false, background_tasks: [], session_crons: [] };
      const stop = runWl(['hook', 'stop'], { cwd: repo, env, input: JSON.stringify(input) });
      assert.match(`${stop.stdout}${stop.stderr}`, /git could not say/, `${name}: the Stop took the checkout as outside git`);
      assert.ok(!exists(path.join(repo, '.agent-ledger')), `${name}: a ledger was made on a guess`);
    }
  });

  test('R17 (b) saysOutsideGit: the whole line at exit 128 is no answer with GIT_COMMON_DIR or GIT_OBJECT_DIRECTORY in the environment, whatever they hold; it is one with neither, and with GIT_WORK_TREE', () => {
    const r = { status: 128, stderr: `${LINE}\n` };
    for (const name of ['GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
      for (const value of [NOT_THERE, '.git', '']) assert.equal(saysOutsideGit(r, { [name]: value }), false, `the whole line with ${name}=${JSON.stringify(value)} read as outside git`);
      withEnv({ [name]: NOT_THERE }, () => assert.equal(saysOutsideGit(r), false, `${name}: the environment asked is this process's, which wl's git calls run with`));
    }
    assert.equal(saysOutsideGit(r, {}), true, 'control: with none of them set, git\'s answer from looking');
    assert.equal(saysOutsideGit(r, { GIT_WORK_TREE: '/somewhere', GIT_INDEX_FILE: '/x', GIT_CEILING_DIRECTORIES: '/y' }), true, 'control: variables that do not make git refuse a repository it found');
  });

  test('R17 (b) control: with none of them set, outside any repository git says exactly that line, findLedger answers <cwd>/.agent-ledger and the snapshot is "outside git"', () => {
    for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) assert.equal(process.env[name], undefined, `the fixture: ${name} is not set here`);
    const plain = tmpDir('wl-r56-unset-');
    const r = askGit(plain);
    assert.deepEqual([r.status, r.stdout, r.stderr], [128, '', `${LINE}\n`]);
    assert.deepEqual(findLedger(plain, ENV), { dir: path.join(plain, '.agent-ledger') });
    const { cur, st } = judged(plain);
    assert.deepEqual([cur.tree, cur.error], [null, undefined]);
    assert.equal(st.error, 'not a git checkout');
  });

  test('R17 (b) control: GIT_COMMON_DIR and GIT_OBJECT_DIRECTORY naming what is there, in the checkout: git answers, the ledger is the repository\'s and the snapshot has a tree', () => {
    const repo = gitRepo('wl-r56-set-ok-');
    const dotGit = path.join(repo, '.git');
    for (const vars of [{ GIT_COMMON_DIR: dotGit }, { GIT_OBJECT_DIRECTORY: path.join(dotGit, 'objects') }]) {
      withEnv(vars, () => {
        assert.deepEqual(findLedger(repo, ENV), { dir: path.join(dotGit, 'agent-ledger') }, JSON.stringify(vars));
        const cur = gitTree(repo, { exclude: [] });
        assert.match(String(cur.tree), /^[0-9a-f]{40,64}$/, JSON.stringify(cur));
        assert.equal(cur.error, undefined);
      });
    }
  });

  test('R17 (b) control: GIT_WORK_TREE naming a folder that is not there, or nothing, in an intact checkout: git says something else than its discovery line, which is a failed lookup as it was', () => {
    const repo = gitRepo('wl-r56-worktree-');
    for (const value of [`${NOT_THERE}/tree`, '']) {
      withEnv({ GIT_WORK_TREE: value }, () => {
        const r = askGit(repo);
        assert.equal(r.status, 128);
        assert.doesNotMatch(r.stderr, /not a git repository/, 'the fixture: not git\'s discovery answer');
        assert.equal(found(repo).err?.code, 'WL_CANT_TELL');
        assert.equal(gitTree(repo, { exclude: [] }).tree, null);
      });
    }
    assert.ok(!exists(path.join(repo, '.agent-ledger')));
  });

  test('R17 (b) control: GIT_WORK_TREE set, outside any repository: git looked and says its discovery line, so the folder is outside git, as it was', () => {
    const plain = tmpDir('wl-r56-worktree-plain-');
    withEnv({ GIT_WORK_TREE: plain }, () => {
      const r = askGit(plain);
      assert.deepEqual([r.status, r.stderr], [128, `${LINE}\n`]);
      assert.deepEqual(findLedger(plain, ENV), { dir: path.join(plain, '.agent-ledger') });
    });
  });
});
