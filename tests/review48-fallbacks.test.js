// The silent-fallback audit of lib/ (a read-only audit, 3 Dec 2026; its findings F1 to F16), tests first.
//
// The rule (rules/engineering.md, bullet 2.4; 2.5 until A-130): when the real path fails, fail
// loudly, never substituting a made-up value, a default or a simpler path, or reading "couldn't tell" as "fine".
//
// WP-15/R7 (F1): lib/store.js gitCommonDir read every git failure but a timeout as "outside git"
//   (git missing, killed, or refusing the repository), so findLedger made and trusted
//   <cwd>/.agent-ledger, and the Stop judged that empty ledger.
// WP-15/R8 (F2): lib/evidence.js snapshot() read a failed first git call as "outside git", with no
//   error, so a package that changed a listed gate file needed no review.
// WP-15/R9 (F3): SubagentStop with no meta file and a transcript that can't be read let a
//   subagent with files left in its worktree go, recorded as `uncommitted: 0`.
// WP-15/R10 (F4 to F16): thirteen smaller places that read "couldn't tell" as "fine".
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, STATE_DIR, confirmed, git, gitRepo, holdLedgerLock, hostTranscript, runWl, tmpDir, typedEvent, onShortBudget } from './helpers.js';
import { chainTail, checkChain, emptyLedger, findLedger, ledgerPaths, readLatest, readLedger, readMetrics, resolveLedgerDir, revPath, update } from '../lib/store.js';
import { addAsk, addReq, newPackage, recordVerified, sortAsk, touchSession } from '../lib/model.js';
import { closePackage, consequentialState, gitTree, verifyRun } from '../lib/evidence.js';
import { reviewProblem } from '../lib/gate.js';
import { audit } from '../lib/audit.js';
import { sweepTranscript } from '../lib/sweep.js';

// ---------- shared fixtures ----------

const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0; // modes don't stop root: those tests are skipped
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` runs `body` (lines of sh), then the real git. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r48-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** A git killed by a signal when any argument is `arg` (a git that could not finish), else the real one. */
const killedOn = (arg) => gitThat(`for a in "$@"; do if [ "$a" = "${arg}" ]; then kill -9 $$; fi; done`);
/** A git killed by a signal for the subcommand `sub` only. */
const killedFor = (sub) => gitThat(`if [ "$1" = "${sub}" ]; then kill -9 $$; fi`);
/** A git that refuses the repository the way safe.directory does: exit 128. */
const dubious = () => gitThat('echo "fatal: detected dubious ownership in repository at \'$PWD\'" >&2\nexit 128');
/** A git that never answers. */
const hanging = () => gitThat('exec sleep 30');
/** A PATH with no git on it at all (spawn ENOENT). */
const noGit = () => tmpDir('wl-r48-nogit-');
const before = (dir) => `${dir}${path.delimiter}${process.env.PATH}`;

/** Run `fn` with this process's environment changed (the lib functions spawn git from it). */
function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const withPath = (PATH, fn) => withEnv({ PATH }, fn);

// attended as Claude Code says it, not by the test-only forcing (whose preflight is F15's subject)
const HOST = { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
const FORCED = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' };
let n = 0;
const sessionId = () => `48484848-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const ctxOf = (session, now = Date.now()) => ({ session, pid: null, now });
/** One hook, as the host sends it, through bin/wl. */
const hook = (cwd, event, obj, env = {}) => runWl(['hook', event], { cwd, env: { ...HOST, CLAUDE_CODE_SESSION_ID: String(obj?.session_id ?? ''), ...env }, input: typeof obj === 'string' ? obj : JSON.stringify(obj) });
const stopInput = (session, cwd, extra = {}) => ({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
const said = (r) => (r.stdout.trim() ? JSON.parse(r.stdout) : null);
/** The Stop held the turn (decision: block): its reason. */
const blocked = (r, what = 'the Stop') => {
  assert.equal(r.code, 0, `${what} exited ${r.code}: ${r.stderr}`);
  const o = said(r);
  assert.ok(o, `${what} printed nothing and exited 0: the turn was allowed`);
  assert.equal(o.decision, 'block', `${what} did not hold: ${r.stdout}`);
  return String(o.reason ?? '');
};
/** The Stop did not let the turn end: held (block), or failed loudly (exit 1, which bin/wl-stop-guard blocks: WP-13/R1). Since WP-15/R16 (b) a Stop whose ledger lookup failed is always the second: it has no ledger to count its holds beside, so it does not answer, and the guard counts. */
const notAllowed = (r, what = 'the Stop') => {
  const o = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  const held = r.code === 0 && o?.decision === 'block';
  const failed = r.code === 1 && /wl hook stop failed/.test(r.stderr);
  assert.ok(held || failed, `${what} let the turn end: exit ${r.code}, stdout ${JSON.stringify(r.stdout.slice(0, 300))}, stderr ${JSON.stringify(r.stderr.slice(0, 300))}`);
  return held ? String(o.reason ?? '') : r.stderr;
};
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const logOf = (p) => { try { return fs.readFileSync(p.errors, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };

/** A repository whose ledger holds one open requirement of `session`: {repo, p, session}. */
function repoWithOpenWork(prefix = 'wl-r48-') {
  const repo = gitRepo(prefix);
  const session = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    touchSession(L, ctxOf(session), { attended: true, cwd: repo });
    newPackage(L, ctxOf(session), { title: 'open work' });
    addReq(L, ctxOf(session), 'WP-1', { text: 'do the thing' });
  });
  return { repo, p, session };
}
const registry = () => { try { return fs.readFileSync(path.join(STATE_DIR, 'trusted-ledgers'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };

// ====================================================================================
// WP-15/R7 (F1). gitCommonDir: only git's own "not a repository" is outside git
// ====================================================================================

describe('WP-15/R7: a git that fails for any reason but "not a repository" is an error the hook holds on, never "outside git": no stray .agent-ledger is made or trusted', () => {
  for (const [what, path_] of [
    ['is killed by a signal', () => before(killedOn('rev-parse'))],
    ['refuses the repository (exit 128, dubious ownership)', () => before(dubious())],
    ['is not on PATH at all (spawn ENOENT)', () => noGit()],
  ]) {
    test(`R7 findLedger in a repository throws when git ${what}; it does not answer <cwd>/.agent-ledger`, () => {
      const repo = gitRepo('wl-r48-f1-');
      let got = null;
      let err = null;
      withPath(path_(), () => { try { got = findLedger(repo, { GIT_CEILING_DIRECTORIES: CEILING }); } catch (e) { err = e; } });
      assert.ok(err, `findLedger answered ${JSON.stringify(got)} with a git that ${what}`);
      assert.match(String(err.message), /git/);
    });
  }

  // WP-15/R14 (A-68, the owner: "Cut rare features"): this was "findLedger throws ... but a .git is
  // there". wl no longer looks for a .git itself, so git's own answer decides, and for an empty
  // .git folder git answers as it does outside any repository. A known limit of the cut
  test('R7 a folder whose .git is empty (git looks past it and says "not a git repository (or any of the parent directories)") is outside git, as git says: a known limit since WP-15/R14', () => {
    const dir = tmpDir('wl-r48-f1-damaged-');
    fs.mkdirSync(path.join(dir, '.git')); // an empty .git: no HEAD, no objects
    const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: dir, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    assert.equal(r.status, 128, 'the fixture: git refuses the damaged .git');
    assert.match(r.stderr, /not a git repository \(or any/, 'the fixture: in the words it uses outside any repository');
    assert.deepEqual(findLedger(dir, { GIT_CEILING_DIRECTORIES: CEILING }), { dir: path.join(dir, '.agent-ledger') });
  });

  for (const [what, gitDir] of [['killed by a signal at rev-parse', () => killedOn('rev-parse')], ['refusing the repository (exit 128)', dubious]]) {
    test(`R7 the audit's reproduction: a Stop with git ${what}, on a turn the owner did not type: held, saying why; no .agent-ledger is made in the checkout or registered`, () => {
      const { repo, session } = repoWithOpenWork('wl-r48-f1-stop-');
      const r = hook(repo, 'stop', stopInput(session, repo), { PATH: before(gitDir()) });
      const stray = path.join(repo, '.agent-ledger');
      assert.ok(!exists(stray), `a ledger was made at ${stray}`);
      assert.ok(!registry().includes(stray), 'the stray ledger was registered as trusted');
      assert.match(notAllowed(r), /git/);
    });
  }

  test('R7 the same on a turn the owner typed: the Stop holds on git, not on a stray ledger\'s own A-1', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f1-typed-');
    const transcript = hostTranscript(repo, session);
    typedEvent(transcript, 'please finish the thing');
    const r = hook(repo, 'stop', stopInput(session, repo, { transcript_path: transcript }), { PATH: before(killedOn('rev-parse')) });
    assert.ok(!exists(path.join(repo, '.agent-ledger')), 'a ledger was made in the checkout');
    const reason = notAllowed(r);
    assert.match(reason, /git/);
    assert.doesNotMatch(reason, /A-1 unsorted/, 'the Stop judged a fresh ledger, not the session\'s');
  });

  test('R7 control: with git working, findLedger answers <git common dir>/agent-ledger, and the Stop holds on the open requirement', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f1-ok-');
    assert.equal(findLedger(repo, { GIT_CEILING_DIRECTORIES: CEILING }).dir, path.join(repo, '.git', 'agent-ledger'));
    assert.match(blocked(hook(repo, 'stop', stopInput(session, repo))), /WP-1\/R1/);
    assert.ok(!exists(path.join(repo, '.agent-ledger')));
  });

  test('R7 control: outside any repository (git\'s own "not a git repository", no .git above), findLedger still answers <cwd>/.agent-ledger', () => {
    const dir = tmpDir('wl-r48-f1-outside-');
    const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: dir, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    assert.match(r.stderr, /not a git repository/, 'the fixture: outside git');
    assert.deepEqual(findLedger(dir, { GIT_CEILING_DIRECTORIES: CEILING }), { dir: path.join(dir, '.agent-ledger') });
  });

  test('R7 control: WP-1/R23 stands: a git that never answers still throws "did not answer in time"', () => {
    const repo = gitRepo('wl-r48-f1-hang-');
    withPath(before(hanging()), () => {
      assert.throws(() => findLedger(repo, { GIT_CEILING_DIRECTORIES: CEILING }), /git did not answer in time/);
    });
  });
});

// ====================================================================================
// WP-15/R8 (F2). snapshot(): a failed first git call is unknown, with its error
// ====================================================================================

/** A repository with a listed gate file committed, and its HEAD: the base of a package that changes the gate. */
function gateRepo(prefix) {
  const repo = gitRepo(prefix);
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'gate.js\n');
  fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = false;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'gate and its list');
  return { repo, base: git(repo, 'rev-parse', 'HEAD') };
}

describe('WP-15/R8: when snapshot()\'s first git call fails, the snapshot is unknown with its error, never "outside git"; a package is then held for its review', () => {
  const gatePackage = (base) => ({ id: 'WP-1', title: 'touches the gate', state: 'active', base, consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] });

  test('R8 the audit\'s reproduction: rev-parse --show-toplevel killed: gitTree gives no tree and says why, and consequentialState does not say "not a git checkout": the review is required', () => {
    const { repo, base } = gateRepo('wl-r48-f2-');
    fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = true; // the package changes the gate\n');
    const pkg = gatePackage(base);
    const { cur, st } = withPath(before(killedOn('--show-toplevel')), () => {
      const c = gitTree(repo, { exclude: [] });
      return { cur: c, st: consequentialState(pkg, c) };
    });
    assert.equal(cur.tree, null);
    assert.ok(cur.error, `the snapshot has no tree and no error (read as outside git): ${JSON.stringify(cur)}`);
    assert.notEqual(st.error, 'not a git checkout');
    assert.ok(st.consequential || st.unknown, `the package was judged not consequential: ${JSON.stringify(st)}`);
    assert.ok(reviewProblem(pkg, st), 'no review is required: the Stop allows and close closes');
  });

  test('R8 a git that refuses the repository (exit 128, dubious ownership): the snapshot is unknown with its error', () => {
    const { repo } = gateRepo('wl-r48-f2-dub-');
    const cur = withPath(before(dubious()), () => gitTree(repo, { exclude: [] }));
    assert.equal(cur.tree, null);
    assert.ok(cur.error, `no error: ${JSON.stringify(cur)}`);
  });

  test('R8 end to end: a Stop on a package with only its independent review left, with rev-parse --show-toplevel killed: held', () => {
    const { repo, base } = gateRepo('wl-r48-f2-stop-');
    const session = sessionId();
    const p = ledgerPaths(resolveLedgerDir(repo, {}));
    update(p, (L) => {
      const c = ctxOf(session);
      touchSession(L, c, { attended: true, cwd: repo });
      newPackage(L, c, { title: 'change the gate', base });
      addReq(L, c, 'WP-1', { text: 'the gate allows' });
      recordVerified(L, c, 'WP-1/R1', { how: 'inspected', by: session, at: new Date().toISOString(), satisfied: true, what: 'read gate.js' }, { satisfies: true });
    });
    fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = true;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'the change');
    assert.match(blocked(hook(repo, 'stop', stopInput(session, repo)), 'the fixture (git working)'), /independent review/);
    const r = hook(repo, 'stop', stopInput(session, repo), { PATH: before(killedOn('--show-toplevel')) });
    notAllowed(r, 'the Stop with the snapshot\'s first git call killed');
  });

  test('R8 control: with git working the snapshot has a tree and no error, and the changed gate needs its review', () => {
    const { repo, base } = gateRepo('wl-r48-f2-ok-');
    fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = true;\n');
    const cur = gitTree(repo, { exclude: [] });
    assert.match(cur.tree ?? '', /^[0-9a-f]{40}$/);
    assert.equal(cur.error, undefined);
    const st = consequentialState(gatePackage(base), cur);
    assert.deepEqual([st.consequential, st.paths, st.unknown], [true, ['gate.js'], null]);
  });

  test('R8 control: outside any repository (git said "not a git repository") the snapshot is still "outside git": no tree, no error, "not a git checkout"', () => {
    const dir = tmpDir('wl-r48-f2-outside-');
    const cur = gitTree(dir, { exclude: [] });
    assert.deepEqual([cur.tree, cur.head, cur.error], [null, null, undefined]);
    assert.equal(consequentialState(gatePackage(null), cur).error, 'not a git checkout');
  });
});

// ====================================================================================
// WP-15/R9 (F3) and WP-15/R10 (F4). SubagentStop: a transcript or meta file that can't be read
// ====================================================================================

const FENV = { ...FORCED, CLAUDE_PID: '998248' };
/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r48-sub-');
  const S = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const run = (event, obj) => runWl(['hook', event], { cwd: repo, env: FENV, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, ...obj }) });
  assert.equal(run('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, S, run, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
/**
 * A subagent of `h` with a linked worktree of its own and an uncommitted file in it (unless `clean`).
 * `transcript`: 'worktree' (readable, its last line names the worktree), 'parent' (readable, lagging:
 * it names only the parent's checkout), 'unreadable' (mode 000), 'directory', or 'missing' (not written).
 * `meta`: the meta file's text (a function of the worktree), or undefined for none; `metaMode`: its mode.
 */
function subagent(h, { transcript, meta, metaMode, clean = false }) {
  const id = `c48${String(++n).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r48-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  if (!clean) fs.writeFileSync(path.join(wt, 'left.txt'), 'x\n');
  const dir = path.join(path.dirname(hostTranscript(h.repo, h.S)), h.S, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agent-${id}.jsonl`);
  const line = (cwd) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: h.S, timestamp: new Date().toISOString(), cwd, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }) + '\n';
  if (transcript === 'worktree') fs.writeFileSync(file, line(h.repo) + line(wt));
  else if (transcript === 'parent') fs.writeFileSync(file, line(h.repo));
  else if (transcript === 'unreadable') { fs.writeFileSync(file, line(wt)); fs.chmodSync(file, 0o000); } else if (transcript === 'directory') fs.mkdirSync(file);
  else assert.equal(transcript, 'missing');
  if (meta) {
    const mf = file.replace(/\.jsonl$/, '.meta.json');
    fs.writeFileSync(mf, meta(wt));
    if (metaMode !== undefined) fs.chmodSync(mf, metaMode);
  }
  const input = { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: file, last_assistant_message: 'Done.' };
  return { id, wt, stop: ({ cwd } = {}) => h.run('subagent-stop', { ...input, ...(cwd ? { cwd } : {}) }) };
}
const META = (wt) => JSON.stringify({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
const silent = (r) => assert.deepEqual([r.code, r.stdout], [0, ''], `the subagent was held, or the hook said something: ${r.stdout}`);
/** Held once because its worktree could not be established (unknown, never "0 uncommitted"); the next stop goes through. */
function heldOnceAsUnknown(h, a) {
  const first = a.stop();
  assert.equal(first.code, 0, first.stderr);
  const lines = h.metrics(a.id);
  assert.notEqual(first.stdout, '', `the subagent was let go with a file left in ${a.wt}; the metric line: ${JSON.stringify(lines.at(-1))}`);
  assert.equal(JSON.parse(first.stdout).decision, 'block', first.stdout);
  assert.match(JSON.parse(first.stdout).reason, /wl/);
  const m = h.metrics(a.id).at(-1);
  assert.equal(m.result, 'block');
  assert.equal(m.uncommitted, null, `recorded as ${m.uncommitted} uncommitted files, though nothing was looked at`);
  assert.ok(typeof m.uncommitted_unknown === 'string' && m.uncommitted_unknown, 'no reason recorded (uncommitted_unknown)');
  silent(a.stop());
  assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
}

describe('WP-15/R9: SubagentStop with no meta file and a transcript that is missing, unreadable or a directory holds once as unknown, with the reason', () => {
  for (const [what, transcript, skip] of [
    ['is there but can\'t be read (mode 000)', 'unreadable', ROOT_USER],
    ['is a directory (EISDIR on read)', 'directory', false],
    ['is not written yet (ENOENT)', 'missing', false],
  ]) {
    test(`R9 the audit's reproduction: the transcript ${what}, no meta file, the hook's cwd the parent's checkout, a file left in the subagent's worktree: held once as unknown`, { skip }, () => {
      const h = parent();
      heldOnceAsUnknown(h, subagent(h, { transcript }));
    });
  }

  test('R9 control (the exception): the hook\'s cwd is itself the subagent\'s linked worktree: an unreadable transcript changes nothing, and it is held for its file, found by the cwd', { skip: ROOT_USER }, () => {
    const h = parent();
    const a = subagent(h, { transcript: 'unreadable' });
    const first = a.stop({ cwd: a.wt });
    assert.equal(first.code, 0, first.stderr);
    assert.match(JSON.parse(first.stdout).reason, /left\.txt/);
    silent(a.stop({ cwd: a.wt }));
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'cwd', 1], ['yield', 'cwd', 1]]);
  });

  test('R9 control (the exception): the same with a clean worktree: let go, nothing held as unknown', () => {
    const h = parent();
    const a = subagent(h, { transcript: 'missing', clean: true });
    silent(a.stop({ cwd: a.wt }));
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted, m.uncommitted_unknown ?? null]), [['silent', 'cwd', 0, null]]);
  });

  test('R9 control: a readable transcript whose last line names the worktree: held once for its file, found by the transcript', () => {
    const h = parent();
    const a = subagent(h, { transcript: 'worktree' });
    assert.match(JSON.parse(a.stop().stdout).reason, /left\.txt/);
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'transcript', 1], ['yield', 'transcript', 1]]);
  });

  test('R9 control: a readable transcript that names only the parent\'s checkout, no meta file, and no worktree of its own: let go as before', () => {
    const h = parent();
    const id = `c48${String(++n).padStart(13, '0')}`;
    const dir = path.join(path.dirname(hostTranscript(h.repo, h.S)), h.S, 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `agent-${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ isSidechain: true, agentId: id, sessionId: h.S, cwd: h.repo, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }) + '\n');
    silent(h.run('subagent-stop', { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: file, last_assistant_message: 'Done.' }));
    assert.deepEqual(h.metrics(id).map((m) => [m.result, m.uncommitted, m.uncommitted_unknown ?? null]), [['silent', 0, null]]);
  });
});

// ====================================================================================
// WP-15/R10 (F4 to F16)
// ====================================================================================

describe('WP-15/R10 F4: a meta file that exists but can\'t be read or parsed is unknown: held once, never the fallback\'s "0 uncommitted"', () => {
  test('R10 F4 the audit\'s reproduction: the meta file is cut short (not JSON yet), the transcript names only the parent\'s checkout, a file left in the worktree: held once as unknown', () => {
    const h = parent();
    heldOnceAsUnknown(h, subagent(h, { transcript: 'parent', meta: (wt) => META(wt).slice(0, 30) }));
  });

  test('R10 F4 the same with a meta file that is complete but can\'t be read (mode 000)', { skip: ROOT_USER }, () => {
    const h = parent();
    heldOnceAsUnknown(h, subagent(h, { transcript: 'parent', meta: META, metaMode: 0o000 }));
  });

  test('R10 F4 control: a complete, readable meta file decides: held once for the file, found by the meta file', () => {
    const h = parent();
    const a = subagent(h, { transcript: 'parent', meta: META });
    assert.match(JSON.parse(a.stop().stdout).reason, /left\.txt/);
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'meta', 1], ['yield', 'meta', 1]]);
  });
});

/** A ledger of its own in a temporary folder (no git, no hooks): one package, `commits` commits. */
function ledger(commits = 2) {
  const p = ledgerPaths(path.join(tmpDir('wl-r48-led-'), 'ledger'));
  const c = ctxOf('48484848-led');
  update(p, (L) => { touchSession(L, c, { attended: true }); newPackage(L, c, { title: 'open work' }); addReq(L, c, 'WP-1', { text: 'a' }); });
  for (let i = 1; i < commits; i++) update(p, (L) => { addReq(L, c, 'WP-1', { text: `more ${i}` }); });
  return p;
}
/** Run `fn` with `file` at `mode`, and put its mode back. */
function withMode(file, mode, fn) {
  const was = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, mode);
  try { return fn(); } finally { fs.chmodSync(file, was); }
}

describe('WP-15/R10 F5: revision files that can\'t be listed are an error, never "no revisions": the reader returns no empty ledger and a write commits no fresh rev 1', () => {
  test('R10 F5 the audit\'s reproduction: ledger.json gone and backups/ unreadable (mode 000): readLatest throws; it does not answer an empty ledger', { skip: ROOT_USER }, () => {
    const p = ledger();
    fs.rmSync(p.file);
    let got = null;
    let err = null;
    withMode(p.backups, 0o000, () => { try { got = readLatest(p); } catch (e) { err = e; } });
    assert.ok(err, `the reader answered rev ${got?.L.rev} with ${got?.L.packages.length} packages`);
  });

  test('R10 F5 ledger.json gone and backups a file (ENOTDIR): readLatest throws', () => {
    const p = ledger();
    fs.rmSync(p.file);
    fs.renameSync(p.backups, `${p.backups}.away`);
    fs.writeFileSync(p.backups, 'not a folder');
    assert.throws(() => readLatest(p));
  });

  test('R10 F5 the audit\'s second reproduction: ledger.json gone and backups/ searchable but not listable (mode 300): a write is refused, and the ledger is still rev 23 with its package afterwards', { skip: ROOT_USER }, () => {
    const p = ledger(23);
    assert.equal(readLatest(p).L.rev, 23, 'the fixture');
    fs.rmSync(p.file);
    let saw = null;
    let err = null;
    withMode(p.backups, 0o300, () => {
      try { saw = update(p, (L) => { touchSession(L, ctxOf('48484848-led'), { attended: true }); return { rev: L.rev, packages: L.packages.length }; }); } catch (e) { err = e; }
    });
    const now = readLatest(p).L;
    assert.ok(err, `the write saw ${JSON.stringify(saw)} (an empty ledger) and committed; the ledger is now rev ${now.rev} with ${now.packages.length} packages`);
    assert.deepEqual([now.rev, now.packages.length], [23, 1]);
  });

  test('R10 F5 checkChain reports a missing ledger when the chain has a tail: ledger.json and backups/ both gone, chain.jsonl at rev 2', () => {
    const p = ledger();
    fs.rmSync(p.file);
    fs.rmSync(p.backups, { recursive: true });
    assert.equal(chainTail(p)?.e?.rev, 2, 'the fixture: the chain records rev 2');
    const { breaks } = checkChain(p);
    assert.ok(breaks.length > 0, 'a ledger whose chain records commits is gone, and no break is reported');
  });

  test('R10 F5 control: ledger.json gone with backups readable: the reader recovers from the newest revision', () => {
    const p = ledger();
    fs.rmSync(p.file);
    const snap = readLatest(p);
    assert.deepEqual([snap.L.rev, snap.L.packages.length, snap.restored], [2, 1, true]);
  });

  test('R10 F5 control: a folder with no ledger at all (no backups: ENOENT, no chain) is still an empty ledger with no break, and a first write commits rev 1', () => {
    const p = ledgerPaths(path.join(tmpDir('wl-r48-led-'), 'ledger'));
    const snap = readLatest(p);
    assert.deepEqual([snap.L.rev, snap.raw], [0, null]);
    assert.deepEqual(checkChain(p, snap).breaks, []);
    update(p, (L) => { L.project = 'first'; });
    assert.equal(readLatest(p).L.rev, 1);
  });
});

describe('WP-15/R10 F6: wl audit reports backups it can\'t list and revisions it can\'t read; it does not say "intact" without checking them', () => {
  /** A ledger of three commits whose kept revision 1 was edited outside wl. */
  const tampered = () => {
    const p = ledger(3);
    const f = revPath(p, 1);
    fs.chmodSync(f, 0o600);
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(text.includes('"a"'), 'the fixture: revision 1 holds the requirement\'s text');
    fs.writeFileSync(f, text.replace('"a"', '"edited outside wl"'));
    return { p, f };
  };
  const notIntact = (a) => {
    assert.equal(a.ok, false, `wl audit says ok: ${a.text}`);
    assert.ok(a.problems.length > 0);
    assert.doesNotMatch(a.text, /; intact/);
    assert.doesNotMatch(a.text, /Nothing was changed outside wl/);
  };

  test('R10 F6 the audit\'s reproduction: an edited revision with backups/ not listable (mode 300: its files open by name): not "intact"', { skip: ROOT_USER }, () => {
    const { p } = tampered();
    notIntact(withMode(p.backups, 0o300, () => audit(p)));
  });

  test('R10 F6 an edited revision file that can\'t be read (mode 000): not "intact"', { skip: ROOT_USER }, () => {
    const { p, f } = tampered();
    notIntact(withMode(f, 0o000, () => audit(p)));
  });

  test('R10 F6 control: an untouched ledger is intact; an edited, readable revision is reported as before', () => {
    const clean = audit(ledger(3));
    assert.deepEqual([clean.ok, clean.problems], [true, []]);
    assert.match(clean.text, /; intact/);
    const a = audit(tampered().p);
    assert.equal(a.ok, false);
    assert.match(a.problems.join('\n'), /kept revisions that differ from their commits: rev 1/);
  });
});

/** A repository with a ledger and one started session (attended as the host says it): {repo, p, start()} where start runs a new session's start and returns its systemMessage. */
function project(prefix) {
  const repo = gitRepo(prefix);
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const start = () => {
    const S = sessionId();
    const r = hook(repo, 'session-start', { session_id: S, hook_event_name: 'SessionStart', cwd: repo, source: 'startup' });
    assert.equal(r.code, 0, r.stderr);
    return { S, message: String(said(r)?.systemMessage ?? '') };
  };
  const first = start();
  return { repo, p, start, S: first.S };
}
const YIELD = [{ at: '2026-12-03T01:00:00.000Z', session: 'ffffffff-earlier-turn', items: 'its work was not checked (the ledger was busy)' }];

describe('WP-15/R10 F7: a holds/yields.json that can\'t be read or parsed is reported, and its entries are never dropped', () => {
  const yieldsFile = (p) => path.join(p.dir, 'holds', 'yields.json');
  const put = (p, text, mode) => {
    fs.mkdirSync(path.dirname(yieldsFile(p)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(yieldsFile(p), text, { mode: 0o600 });
    if (mode !== undefined) fs.chmodSync(yieldsFile(p), mode);
  };

  for (const [what, text, mode, skip] of [
    ['cut short (not JSON)', JSON.stringify(YIELD).slice(0, -3), undefined, false],
    ['an object (another shape)', JSON.stringify({ version: 4, list: YIELD }), undefined, false],
    ['valid but unreadable (mode 000)', JSON.stringify(YIELD), 0o000, ROOT_USER],
  ]) {
    test(`R10 F7 the audit's reproduction: holds/yields.json ${what}: the session start tells the owner, and leaves the file`, { skip }, () => {
      const h = project('wl-r48-f7-');
      put(h.p, text, mode);
      const { message } = h.start();
      assert.match(message, /yields\.json/, `the owner was told nothing about the turns that file holds: ${JSON.stringify(message)}`);
      assert.ok(exists(yieldsFile(h.p)), 'the file was removed');
      if (mode === undefined) assert.equal(fs.readFileSync(yieldsFile(h.p), 'utf8'), text, 'the file was rewritten');
    });
  }

  test('R10 F7 a busy Stop the repeat guard lets through does not replace a holds/yields.json it could not parse: the earlier turn\'s entry is still in holds/', () => {
    const h = project('wl-r48-f7-busy-');
    const text = JSON.stringify(YIELD).slice(0, -3); // cut short: the earlier turn is in it, and it can't be parsed
    put(h.p, text);
    // busy: another wl holds the ledger's lock (WP-15/R14: a git that never answers no longer does it: that Stop can't find the ledger, keeps no count and leaves no yield)
    const free = holdLedgerLock(h.p.dir);
    let through = false;
    try {
      for (let i = 0; i < 10 && !through; i++) {
        const r = onShortBudget((busy) => hook(h.repo, 'stop', stopInput(h.S, h.repo, { stop_hook_active: i > 0 }), busy));
        assert.equal(r.code, 0, r.stderr);
        if (i === 0) assert.match(blocked(r, 'the fixture: the first Stop'), /ledger busy/);
        through = said(r)?.decision !== 'block';
      }
    } finally { free(); }
    assert.ok(through, 'the fixture: the repeat guard let a busy Stop through');
    const holds = path.dirname(yieldsFile(h.p));
    const kept = fs.readdirSync(holds).filter((f) => fs.readFileSync(path.join(holds, f), 'utf8').includes('ffffffff-earlier-turn'));
    assert.ok(kept.length > 0, `the earlier turn's entry is gone from holds/; yields.json now holds ${fs.readFileSync(yieldsFile(h.p), 'utf8')}`);
  });

  // WP-14/R15: this was "shown to the owner once and removed". An entry is now cleaned by the
  // session start after the one that first showed it, so a notice lost in delivery is repeated
  test('R10 F7 control: a valid holds/yields.json is shown to the owner while it is in the file, and removed by the session start after the first that showed it', () => {
    const h = project('wl-r48-f7-ok-');
    put(h.p, JSON.stringify(YIELD));
    const SHOWN = /a turn ended with work still open: its work was not checked \(the ledger was busy\) \(session ffffffff/;
    assert.match(h.start().message, SHOWN);
    assert.ok(exists(yieldsFile(h.p)), 'the first session start to show it removed the file');
    assert.match(h.start().message, SHOWN);
    assert.ok(!exists(yieldsFile(h.p)), 'the file was left');
    assert.doesNotMatch(h.start().message, /a turn ended with work still open|yields\.json/);
  });

  test('R10 F7 control: no holds/yields.json at all is no report', () => {
    const h = project('wl-r48-f7-none-');
    assert.doesNotMatch(h.start().message, /yields\.json/);
  });
});

describe('WP-15/R10 F8: a metrics file that can\'t be read is reported, not read as "no turn ended on an API error"', () => {
  const failure = () => JSON.stringify({ at: new Date().toISOString(), event: 'stop-failure', ms: 50, work_ms: 1, result: 'logged', session: 'nnnn-0', error: 'rate_limit' }) + '\n';

  test('R10 F8 the audit\'s reproduction: metrics.jsonl holds a stop-failure line and can\'t be read (mode 000): the session start says so', { skip: ROOT_USER }, () => {
    const h = project('wl-r48-f8-');
    fs.appendFileSync(h.p.metrics, failure());
    const { message } = withMode(h.p.metrics, 0o000, () => h.start());
    assert.match(message, /metrics/, `the owner was told nothing: ${JSON.stringify(message)}`);
  });

  test('R10 F8 control: the same file, readable: the owner is told a turn ended on an API error, and nothing about the file', () => {
    const h = project('wl-r48-f8-ok-');
    fs.appendFileSync(h.p.metrics, failure());
    const { message } = h.start();
    assert.match(message, /a turn ended on an API error \(rate_limit/);
    assert.doesNotMatch(message, /metrics/);
  });

  test('R10 F8 control: no metrics file at all (ENOENT) is no records and no report', () => {
    const h = project('wl-r48-f8-none-');
    fs.rmSync(h.p.metrics, { force: true });
    fs.rmSync(`${h.p.metrics}.1`, { force: true });
    assert.deepEqual(readMetrics(h.p), []);
    assert.doesNotMatch(h.start().message, /metrics/);
  });
});

describe('WP-15/R10 F9: a trust registry or token that can\'t be read is an error, not "not registered": the trusted ledger above is not passed over for a fresh one', () => {
  /** Outside git: <proj>/.agent-ledger, made and registered by wl in a state folder of its own, with open work of `session`; and <proj>/sub below it. */
  function trusted() {
    const proj = tmpDir('wl-r48-f9-');
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub);
    const state = tmpDir('wl-r48-f9-state-');
    const env = { WL_STATE_DIR: state, GIT_CEILING_DIRECTORIES: CEILING };
    const session = sessionId();
    const dir = path.join(proj, '.agent-ledger');
    withEnv({ WL_STATE_DIR: state }, () => update(ledgerPaths(dir), (L) => {
      touchSession(L, ctxOf(session), { attended: true, cwd: sub });
      newPackage(L, ctxOf(session), { title: 'work' });
      addReq(L, ctxOf(session), 'WP-1', { text: 'open' });
    }));
    assert.deepEqual(findLedger(sub, env), { dir }, 'the fixture: from sub/, the trusted ledger above is used');
    return { proj, sub, dir, env, session, registry: path.join(state, 'trusted-ledgers'), token: path.join(dir, 'trust-token') };
  }
  const found = (f, env) => { try { return { got: findLedger(f.sub, env ?? f.env) }; } catch (e) { return { err: e }; } };

  test('R10 F9 the audit\'s reproduction: the registry can\'t be read (mode 200): findLedger throws; it does not answer a fresh sub/.agent-ledger', { skip: ROOT_USER }, () => {
    const f = trusted();
    const { got, err } = withMode(f.registry, 0o200, () => found(f));
    assert.ok(err, `findLedger answered ${JSON.stringify(got)}`);
  });

  test('R10 F9 the same end to end: the Stop does not let the turn end on a fresh ledger, and makes none', { skip: ROOT_USER }, () => {
    const f = trusted();
    assert.match(blocked(hook(f.sub, 'stop', stopInput(f.session, f.sub), f.env), 'the fixture (registry readable)'), /WP-1\/R1/);
    const r = withMode(f.registry, 0o200, () => hook(f.sub, 'stop', stopInput(f.session, f.sub), f.env));
    assert.ok(!exists(path.join(f.sub, '.agent-ledger')), 'a fresh ledger was made at sub/.agent-ledger');
    notAllowed(r);
  });

  test('R10 F9 the ledger\'s trust-token can\'t be read (mode 000): findLedger throws; the ledger is not passed over as untrusted', { skip: ROOT_USER }, () => {
    const f = trusted();
    const { got, err } = withMode(f.token, 0o000, () => found(f));
    assert.ok(err, `findLedger answered ${JSON.stringify(got)}`);
  });

  test('R10 F9 control: no registry at all (ENOENT), and a ledger with no token (ENOENT), are "not registered" as before: passed over, saying why', () => {
    const f = trusted();
    const none = findLedger(f.sub, { ...f.env, WL_STATE_DIR: tmpDir('wl-r48-f9-empty-') });
    assert.deepEqual([none.dir, none.ignored], [path.join(f.sub, '.agent-ledger'), f.dir]);
    assert.match(none.why, /isn't trusted/);
    fs.rmSync(f.token);
    const noToken = findLedger(f.sub, f.env);
    assert.deepEqual([noToken.dir, noToken.ignored], [path.join(f.sub, '.agent-ledger'), f.dir]);
  });
});

describe('WP-15/R10 F10: a hand-run hook call in a transcript line that can\'t be parsed counts as unchecked', () => {
  /** A session's transcript after first contact, then `lines` appended and swept: the session's record. */
  const swept = (lines) => {
    const file = path.join(tmpDir('wl-r48-f10-'), 't.jsonl');
    fs.writeFileSync(file, '');
    const L = emptyLedger();
    const S = sessionId();
    L.sessions[S] = { first: new Date().toISOString(), attended: true };
    sweepTranscript(L, ctxOf(S), { file, classify: () => 'unsorted', deadline: Infinity }); // first contact: the cursor at the end
    fs.appendFileSync(file, lines(S).map((l) => `${l}\n`).join(''));
    sweepTranscript(L, ctxOf(S), { file, classify: () => 'unsorted', deadline: Infinity });
    return L.sessions[S];
  };
  const call = (S, id, command) => JSON.stringify({ type: 'assistant', uuid: `u-${id}`, sessionId: S, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const broken = (line) => line.replace('"name":"Bash",', '"name":"Bash",,'); // one stray comma: not JSON

  test('R10 F10 the audit\'s reproduction: one parseable hand-run hook and one in a line with a stray comma: the first is recorded, the second counted in tool_calls_unchecked', () => {
    const s = swept((S) => [call(S, 'toolu_good', 'wl hook stop < fake.json'), broken(call(S, 'toolu_bad', 'wl hook prompt < forged.json'))]);
    assert.deepEqual((s.manual_hooks ?? []).map((m) => [m.tool_use, m.event]), [['toolu_good', 'stop']]);
    assert.equal(s.tool_calls_unchecked ?? 0, 1, 'the call in the unparseable line was neither recorded nor counted');
  });

  test('R10 F10 control: parseable lines only: recorded, and nothing counted as unchecked', () => {
    const s = swept((S) => [call(S, 'toolu_good', 'wl hook stop < fake.json'), call(S, 'toolu_ls', 'ls -la')]);
    assert.deepEqual((s.manual_hooks ?? []).map((m) => m.tool_use), ['toolu_good']);
    assert.equal(s.tool_calls_unchecked ?? 0, 0);
  });

  test('R10 F10 control: an unparseable line that holds no hook call counts nothing', () => {
    const s = swept((S) => [broken(call(S, 'toolu_ls', 'ls -la'))]);
    assert.equal(s.tool_calls_unchecked ?? 0, 0);
  });
});

describe('WP-15/R10 F11: a hook-input cwd that isn\'t a directory is an error, never the hook process\'s own cwd', () => {
  /** Two repositories: B with open work of the session, whose cwd is B/build; A with nothing. */
  function two() {
    const A = gitRepo('wl-r48-f11-a-');
    const B = gitRepo('wl-r48-f11-b-');
    const build = path.join(B, 'build');
    fs.mkdirSync(build);
    const session = sessionId();
    update(ledgerPaths(resolveLedgerDir(B, {})), (L) => {
      touchSession(L, ctxOf(session), { attended: true, cwd: build });
      newPackage(L, ctxOf(session), { title: 'work in B' });
      addReq(L, ctxOf(session), 'WP-1', { text: 'open' });
    });
    return { A, build, session, ledgerA: path.join(A, '.git', 'agent-ledger', 'ledger.json') };
  }

  test('R10 F11 the audit\'s reproduction: input.cwd names B/build, since removed, and the hook runs in A: the Stop does not allow on A\'s ledger, and writes nothing to it', () => {
    const f = two();
    fs.rmSync(f.build, { recursive: true });
    const r = hook(f.A, 'stop', stopInput(f.session, f.build));
    assert.ok(!exists(f.ledgerA), 'the Stop judged, and wrote, the ledger of the checkout the hook process ran in');
    notAllowed(r);
  });

  test('R10 F11 the same for an input.cwd that is a file', () => {
    const f = two();
    fs.rmSync(f.build, { recursive: true });
    fs.writeFileSync(f.build, 'a file now');
    const r = hook(f.A, 'stop', stopInput(f.session, f.build));
    assert.ok(!exists(f.ledgerA), 'the Stop wrote the other checkout\'s ledger');
    notAllowed(r);
  });

  test('R10 F11 control: input.cwd is a directory: its ledger is judged, wherever the hook process runs', () => {
    const f = two();
    assert.match(blocked(hook(f.A, 'stop', stopInput(f.session, f.build))), /WP-1\/R1/);
    assert.ok(!exists(f.ledgerA));
  });

  test('R10 F11 control: an input with no cwd uses the hook process\'s cwd, as before', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f11-nocwd-');
    const input = stopInput(session, repo);
    delete input.cwd;
    assert.match(blocked(hook(repo, 'stop', input)), /WP-1\/R1/);
  });
});

describe('WP-15/R10 F12: a failed git rev-list counts as "the list changed" (opted in), never as unchanged', () => {
  const noBase = () => ({ id: 'WP-1', state: 'active', consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] }); // no base: an older wl's, or made outside git

  test('R10 F12 the audit\'s reproduction: a package with no base whose commit deleted .wl-consequential, with git rev-list killed: still opted in', () => {
    const { repo } = gateRepo('wl-r48-f12-');
    const pkg = noBase();
    fs.rmSync(path.join(repo, '.wl-consequential'));
    fs.writeFileSync(path.join(repo, 'gate.js'), 'export const allow = true;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'drop the list and change the gate');
    assert.equal(consequentialState(pkg, gitTree(repo)).optedIn, true, 'the fixture: with git working, the deleted list opts the package in');
    const st = withPath(before(killedFor('rev-list')), () => consequentialState(pkg, gitTree(repo)));
    assert.equal(st.optedIn, true, `read as "the list did not change": ${JSON.stringify({ consequential: st.consequential, unknown: st.unknown })}`);
  });

  test('R10 F12 control: with git working, a repository that never had a list is not opted in', () => {
    const repo = gitRepo('wl-r48-f12-none-');
    fs.writeFileSync(path.join(repo, 'x.js'), '1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'x');
    assert.equal(consequentialState(noBase(), gitTree(repo)).optedIn, false);
  });
});

describe('WP-15/R10 F13: a failed git var -l is said as a risk, not read as an empty config', () => {
  test('R10 F13 the audit\'s reproduction: core.autocrlf=true and git var killed: the snapshot names a risk (or is unknown); it does not say "no risks"', () => {
    const repo = gitRepo('wl-r48-f13-');
    git(repo, 'config', 'core.autocrlf', 'true');
    const t = withPath(before(killedFor('var')), () => gitTree(repo));
    assert.ok((t.risks ?? []).length > 0 || t.error, `no risk and no error: the raw-bytes check is skipped (${JSON.stringify({ tree: t.tree, risks: t.risks ?? [], bytes: t.bytes ?? null })})`);
  });

  test('R10 F13 control: with git working, core.autocrlf=true is the risk named, with the raw-bytes fingerprint; and nothing is said of git var', () => {
    const repo = gitRepo('wl-r48-f13-ok-');
    git(repo, 'config', 'core.autocrlf', 'true');
    const t = gitTree(repo);
    assert.ok(t.risks.includes('core.autocrlf=true'), JSON.stringify(t.risks));
    assert.match(t.bytes ?? '', /^[0-9a-f]+$/);
    assert.ok(!t.risks.some((r) => /git var/.test(r)), JSON.stringify(t.risks));
    assert.equal(t.error, undefined);
  });
});

describe('WP-15/R10 F14: PreToolUse input that isn\'t JSON still passes (failing open is documented), and is logged', () => {
  test('R10 F14 the audit\'s reproduction: pre-tool-use with input that is not JSON: no output, exit 0, and a line in errors.log', () => {
    const h = project('wl-r48-f14-');
    const was = logOf(h.p);
    const r = hook(h.repo, 'pre-tool-use', 'not json {');
    assert.deepEqual([r.code, r.stdout], [0, '']);
    const added = logOf(h.p).slice(was.length);
    assert.match(added, /pre-tool-use/, `errors.log gained nothing: ${JSON.stringify(added)}`);
  });

  test('R10 F14 control: a call that is JSON and no edit in a ledger folder passes with no output and no log line', () => {
    const h = project('wl-r48-f14-ok-');
    const was = logOf(h.p);
    const r = hook(h.repo, 'pre-tool-use', { session_id: h.S, hook_event_name: 'PreToolUse', cwd: h.repo, tool_name: 'Edit', tool_input: { file_path: path.join(h.repo, 'README.md') } });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.equal(logOf(h.p), was);
  });

  test('R10 F14 control: an edit inside the ledger folder is still denied', () => {
    const h = project('wl-r48-f14-deny-');
    const r = hook(h.repo, 'pre-tool-use', { session_id: h.S, hook_event_name: 'PreToolUse', cwd: h.repo, tool_name: 'Write', tool_input: { file_path: h.p.file } });
    assert.equal(said(r)?.hookSpecificOutput?.permissionDecision, 'deny', r.stdout);
  });
});

describe('WP-15/R10 F15: the forced-attended preflight holds on a git that does not answer, as the host-attended Stop does (WP-1/R23)', () => {
  const HANG = () => ({ PATH: before(hanging()), WL_HOOK_BUDGET_MS: '1500' });
  const forcedOnly = { ...FORCED, CLAUDE_CODE_SESSION_ATTENDED: '' };

  test('R10 F15 the audit\'s reproduction: a forced-attended Stop with a git that never answers: held; it does not print nothing and exit 0', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f15-');
    const r = hook(repo, 'stop', stopInput(session, repo), { ...forcedOnly, ...HANG() });
    assert.match(notAllowed(r), /git did not answer in time/);
  });

  // WP-15/R16 (b): this was "... is held as a busy ledger" (a block at exit 0, said as "ledger busy").
  // With no ledger found there is none to count beside: the Stop does not answer, and the guard holds
  test('R10 F15 control: the host-attended Stop with the same git is not let through either: it fails saying why (WP-15/R16), which the guard blocks', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f15-host-');
    assert.match(notAllowed(hook(repo, 'stop', stopInput(session, repo), HANG())), /git did not answer in time/);
  });

  test('R10 F15 control: forced-attended with git working: the Stop holds on the open requirement', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f15-ok-');
    assert.match(blocked(hook(repo, 'stop', stopInput(session, repo), forcedOnly)), /open item|WP-1\/R1/);
  });

  test('R10 F15 control: a session that is neither attended nor forced is still skipped silently, whatever git does', () => {
    const { repo, session } = repoWithOpenWork('wl-r48-f15-skip-');
    const r = hook(repo, 'stop', stopInput(session, repo), { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '', ...HANG() });
    assert.deepEqual([r.code, r.stdout], [0, '']);
  });
});

describe('WP-15/R10 F16: wl close --accept-stale refuses an evidence time it can\'t parse; it does not read it as 0 and widen the owner-words window', () => {
  const S1 = 'sess-4848-ffff';
  const MIN = 60 * 1000;
  const WORDS = 'close it even though the readme changed';
  /**
   * A package whose one requirement passed its check, then the README changed (stale), with the
   * owner's words about it (confirmed, sorted into WP-1) said `wordsAt` ms before (negative) or
   * after the check ran. `at`: what the evidence's time is then set to.
   */
  function stale({ wordsAt, at }) {
    const repo = gitRepo('wl-r48-f16-');
    const p = ledgerPaths(resolveLedgerDir(repo, {}));
    const t0 = Date.now() - 60 * MIN;
    const c = (now) => ({ session: S1, pid: 101, now });
    update(p, (L) => {
      confirmed(addAsk(L, c(t0), { text: 'Ship the parser.', source: 'prompt' }).ask);
      newPackage(L, c(t0), { title: 'Parser', from: ['A-1'] });
      addReq(L, c(t0), 'WP-1', { text: 'a.txt exists', check: 'test -f a.txt' });
    });
    const say = (now) => update(p, (L) => {
      const { ask } = addAsk(L, c(now), { text: WORDS, source: 'prompt' });
      confirmed(ask);
      sortAsk(L, c(now), ask.id, { into: ['WP-1'] });
    });
    if (wordsAt < 0) say(Date.now() + wordsAt);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
    assert.equal(verifyRun(p, c(Date.now()), 'R1', undefined, { cwd: repo }).verified, true); // its evidence is timed by the clock
    const ranAt = Date.parse(readLedger(p).packages[0].requirements[0].evidence.at(-1).at);
    assert.ok(Number.isFinite(ranAt), 'the fixture: the evidence has a time');
    if (wordsAt > 0) say(ranAt + wordsAt);
    fs.appendFileSync(path.join(repo, 'README.md'), 'more\n');
    if (at !== undefined) update(p, (L) => { L.packages[0].requirements[0].evidence.at(-1).at = at; });
    const close = () => closePackage(p, c(Date.now()), 'WP-1', { cwd: repo, acceptStale: 'readme only', owner: WORDS });
    return { p, close };
  }
  /** close did not close: it threw, or answered closed: false. */
  const refused = (f) => {
    let r = null;
    try { r = f.close(); } catch (e) { r = { closed: false, problems: [e.message] }; }
    assert.equal(r.closed, false, 'the package was closed on words said before its evidence');
    assert.equal(readLedger(f.p).packages[0].state === 'done', false);
    return r.problems.join('\n');
  };

  test('R10 F16 the reproduction: the stale evidence\'s time is not a time, and the owner\'s words were said before the check ran: --accept-stale is refused', () => {
    refused(stale({ wordsAt: -10 * MIN, at: 'not a time' }));
  });

  test('R10 F16 the same with no time at all on the evidence', () => {
    refused(stale({ wordsAt: -10 * MIN, at: null }));
  });

  test('R10 F16 control: a readable time, and words said before it: refused as before', () => {
    assert.match(refused(stale({ wordsAt: -10 * MIN })), /stale evidence was recorded|after/);
  });

  test('R10 F16 control: a readable time, and words said after it: closed', () => {
    const f = stale({ wordsAt: 10 * MIN });
    const r = f.close();
    assert.equal(r.closed, true, r.problems.join('\n'));
    assert.equal(readLedger(f.p).packages[0].state, 'done');
  });
});
