// Controls for the silent-fallback fixes (WP-15/R7 to R10; the reproductions are in
// tests/review48-fallbacks.test.js), added with the owner's two clarifications of 3 Dec 2026:
//
// 1. wl must still work in a folder that is truly outside git on a machine without git. "Outside
//    git" is git's own "not a repository", or a git that can't answer (it is not on PATH, or was
//    killed) AND no .git, a file or a folder, at or above the folder. A git that can't answer with
//    a .git above is an error the hook holds on.
//    WITHDRAWN by the owner's A-68 ("Cut rare features", WP-15/R14): wl without git is no longer
//    supported. A git that can't answer is always an error; a folder is outside git only when git
//    itself says so. The first describe below pins that now (it pinned the opposite).
// 2. SubagentStop with no agent_transcript_path at all is a missing transcript: held once as
//    unknown, with the reason, unless the hook's cwd is a linked worktree that isn't the parent's.
//
// These pass on the fixed code. The two marked "(new behaviour)" fail before it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, git, gitRepo, hostTranscript, runWl, tmpDir, unmarkedDir } from './helpers.js';
import { findLedger, ledgerPaths, readMetrics, resolveLedgerDir, update } from '../lib/store.js';
import { addReq, newPackage, touchSession } from '../lib/model.js';
import { gitTree } from '../lib/evidence.js';

const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` runs `body` (lines of sh), then the real git. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r50-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
const before = (dir) => `${dir}${path.delimiter}${process.env.PATH}`;
function withPath(PATH, fn) {
  const old = process.env.PATH;
  process.env.PATH = PATH;
  try { return fn(); } finally { process.env.PATH = old; }
}
const ENV = { GIT_CEILING_DIRECTORIES: CEILING };
let n = 0;
const sessionId = () => `50505050-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;

describe('WP-15/R7 control, as WP-15/R14 changed it: a git that can\'t answer is an error wherever it is asked, with a .git above or without; outside git is git\'s own word only', () => {
  const cantTell = (fn) => { try { return { got: fn() }; } catch (e) { return { code: e.code }; } };

  test('R7 control (WP-15/R14): no git on PATH, in a folder with no .git above: findLedger throws, and answers no <cwd>/.agent-ledger', () => {
    const dir = tmpDir('wl-r50-nogit-');
    assert.deepEqual(withPath(tmpDir('wl-r50-emptybin-'), () => cantTell(() => findLedger(dir, ENV))), { code: 'WL_CANT_TELL' });
  });

  test('R7 control (WP-15/R14): wl itself does not work there without git: wl new fails saying why and makes no ledger; with git, it makes one', () => {
    const dir = tmpDir('wl-r50-nogit-cli-');
    // a PATH with node's own folder only would still find git where they share one: an empty folder, and node by its path (runWl)
    const env = { PATH: tmpDir('wl-r50-emptybin-') };
    const refused = runWl(['new', 'work outside git, on a machine without git'], { cwd: dir, env });
    assert.notEqual(refused.code, 0, refused.stdout);
    assert.match(refused.stderr, /git could not say/);
    assert.ok(!fs.existsSync(path.join(dir, '.agent-ledger')), 'a ledger was made without git\'s answer');
    const made = runWl(['new', 'work outside git'], { cwd: dir });
    assert.equal(made.code, 0, made.stderr);
    assert.ok(fs.existsSync(path.join(dir, '.agent-ledger', 'ledger.json')), 'no ledger was made');
    assert.match(runWl(['status'], { cwd: dir }).stdout, /work outside git/);
  });

  test('R7 control (WP-15/R14): a git killed by a signal, in a folder with no .git above: an error too', () => {
    const dir = tmpDir('wl-r50-killed-');
    assert.deepEqual(withPath(before(gitThat('kill -9 $$')), () => cantTell(() => findLedger(dir, ENV))), { code: 'WL_CANT_TELL' });
  });

  test('R7 control (WP-15/R14): the snapshot agrees: no git on PATH is unknown, with the error, never "outside git"', () => {
    const dir = tmpDir('wl-r50-nogit-snap-');
    const cur = withPath(tmpDir('wl-r50-emptybin-'), () => gitTree(dir, { exclude: [] }));
    assert.deepEqual([cur.tree, cur.head, typeof cur.error], [null, null, 'string']);
  });

  test('R7 control: a .git file above (a linked worktree\'s) counts as a .git: no git on PATH there is an error', () => {
    const repo = gitRepo('wl-r50-wt-');
    const wt = path.join(tmpDir('wl-r50-wt-tree-'), 'tree');
    git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    assert.ok(fs.statSync(path.join(wt, '.git')).isFile(), 'the fixture: a worktree\'s .git is a file');
    const sub = path.join(wt, 'sub');
    fs.mkdirSync(sub);
    assert.throws(() => withPath(tmpDir('wl-r50-emptybin-'), () => findLedger(sub, ENV)), /git could not say/);
  });

  test('R7 control: exit 128 with dubious ownership is an error even where no .git is found above (git refused; it did not say "not a repository")', () => {
    const dir = tmpDir('wl-r50-dubious-');
    const bin = gitThat('echo "fatal: detected dubious ownership in repository at \'$PWD\'" >&2\nexit 128');
    assert.throws(() => withPath(before(bin), () => findLedger(dir, ENV)), /git could not say/);
  });

  test('R7 control (WP-15/R14): wl looks at no .git itself: with a damaged .git above a GIT_CEILING_DIRECTORIES entry, git\'s answer decides (outside git), and without git it is an error', () => {
    const top = tmpDir('wl-r50-ceiling-');
    fs.mkdirSync(path.join(top, '.git')); // damaged, and above the ceiling
    const dir = path.join(top, 'a', 'b');
    fs.mkdirSync(dir, { recursive: true });
    const env = { GIT_CEILING_DIRECTORIES: [CEILING, path.join(top, 'a')].join(path.delimiter) };
    assert.deepEqual(findLedger(dir, env), { dir: path.join(dir, '.agent-ledger') });
    assert.deepEqual(withPath(tmpDir('wl-r50-emptybin-'), () => cantTell(() => findLedger(dir, env))), { code: 'WL_CANT_TELL' });
  });
});

const FENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998250' };
/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r50-sub-');
  const S = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const run = (event, obj) => runWl(['hook', event], { cwd: repo, env: FENV, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, ...obj }) });
  assert.equal(run('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, S, run, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
/** A subagent of `h` whose stop input names no transcript at all, with a linked worktree of its own. */
function subagentWithNoTranscriptPath(h, { dirty }) {
  const id = `c50${String(++n).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r50-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  if (dirty) fs.writeFileSync(path.join(wt, 'left.txt'), 'x\n');
  const input = { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: id, agent_type: 'workflow-subagent', last_assistant_message: 'Done.' };
  return { id, wt, stop: ({ cwd } = {}) => h.run('subagent-stop', { ...input, ...(cwd ? { cwd } : {}) }) };
}
const silent = (r) => assert.deepEqual([r.code, r.stdout], [0, ''], `the subagent was held, or the hook said something: ${r.stdout}`);

describe('WP-15/R9 control: a SubagentStop that names no transcript at all is a missing transcript: held once as unknown, unless the hook\'s cwd is the subagent\'s own linked worktree', () => {
  test('R9 (new behaviour): no agent_transcript_path, the hook\'s cwd the parent\'s checkout, a file left in the subagent\'s worktree: held once as unknown, with the reason; the next stop goes through', () => {
    const h = parent();
    const a = subagentWithNoTranscriptPath(h, { dirty: true });
    const first = a.stop();
    assert.equal(first.code, 0, first.stderr);
    assert.notEqual(first.stdout, '', 'the subagent was let go');
    const o = JSON.parse(first.stdout);
    assert.equal(o.decision, 'block');
    assert.match(o.reason, /no transcript/);
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.uncommitted, typeof m.uncommitted_unknown]), [['block', null, 'string'], ['yield', null, 'string']]);
  });

  test('R9 control: the same input where the hook\'s cwd is the subagent\'s own linked worktree: held for its file, found by the cwd', () => {
    const h = parent();
    const a = subagentWithNoTranscriptPath(h, { dirty: true });
    assert.match(JSON.parse(a.stop({ cwd: a.wt }).stdout).reason, /left\.txt/);
    silent(a.stop({ cwd: a.wt }));
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'cwd', 1], ['yield', 'cwd', 1]]);
  });

  test('R9 control: and with that worktree clean: let go, nothing held as unknown', () => {
    const h = parent();
    const a = subagentWithNoTranscriptPath(h, { dirty: false });
    silent(a.stop({ cwd: a.wt }));
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted, m.uncommitted_unknown ?? null]), [['silent', 'cwd', 0, null]]);
  });

  test('R9 control: an internal agent (an empty agent_type) is never held, with or without a transcript path', () => {
    const h = parent();
    silent(h.run('subagent-stop', { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: 'c50internal', agent_type: '', last_assistant_message: 'Done.' }));
  });
});

describe('WP-15/R10 control F15: the forced-attended preflight holds on a git that does not answer only for a test ledger; anywhere else a forced run is still skipped', () => {
  const hang = () => ({ PATH: before(gitThat('exec sleep 30')), WL_HOOK_BUDGET_MS: '1500' });
  const stop = (repo, session, env) => runWl(['hook', 'stop'], { cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: session, ...env }, input: JSON.stringify({ session_id: session, hook_event_name: 'Stop', cwd: repo, stop_hook_active: false, background_tasks: [], session_crons: [] }) });

  test('R10 F15 control: forced-attended in a checkout outside any test harness, with a git that never answers: nothing printed, exit 0, as before', () => {
    const repo = gitRepo('', unmarkedDir('wl-r50-unmarked-'));
    const r = stop(repo, sessionId(), hang());
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'agent-ledger')), 'a ledger folder was made in a checkout that is no test ledger');
  });

  test('R10 F15 (new behaviour): forced-attended under the test harness, the checkout has no ledger yet, and git never answers: held (the folder itself says it is a test run)', () => {
    const repo = gitRepo('wl-r50-f15-');
    const r = stop(repo, sessionId(), hang());
    // WP-15/R16 (b): a Stop whose ledger lookup failed does not answer (it was a block at exit 0):
    // exit 1 with why on stderr, which bin/wl-stop-guard blocks and counts
    assert.deepEqual([r.code, r.stdout], [1, ''], `the Stop printed ${JSON.stringify(r.stdout)}`);
    assert.match(r.stderr, /^wl hook stop failed: git did not answer in time/);
  });

  test('R10 F15 control: forced-attended under the test harness with git working: the Stop holds on the open requirement', () => {
    const repo = gitRepo('wl-r50-f15-ok-');
    const session = sessionId();
    update(ledgerPaths(resolveLedgerDir(repo, {})), (L) => {
      const c = { session, pid: null, now: Date.now() };
      touchSession(L, c, { attended: true, cwd: repo });
      newPackage(L, c, { title: 'open work' });
      addReq(L, c, 'WP-1', { text: 'do the thing' });
    });
    assert.match(JSON.parse(stop(repo, session, {}).stdout).reason, /WP-1\/R1/);
  });
});
