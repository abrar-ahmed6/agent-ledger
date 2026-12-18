// Review round 31 (Codex, 3 Dec 2026; both runs, nine findings), tests first. The third round in
// the same code, so each finding is reproduced with the adjacent cases of its class.
//
// WP-15/R13:
// (a) P1: a snapshot that failed after HEAD resolved (git ls-files or git status failing) left a
//     package whose base and HEAD predate .wl-consequential "not consequential": round 30's
//     condition needed no tree and no HEAD. Adjacent: a read of HEAD that fails otherwise than
//     "no commit yet" was taken as no commit yet (snapshot: the runner is 4 with that change).
// (b) the walks for a .git or a ledger took path.resolve(cwd), which drops a '..' before the
//     symlink in front of it is followed: outside/link/.. read as `outside`, where the OS (and
//     git) are in the parent of the link's target. And the failed-lookup fallback walked the
//     lexical path, so A/link, pointing into B, wrote into A. Adjacent: findLedger's own walk
//     outside git, and a relative WL_LEDGER_DIR.
// (c) with metrics.jsonl.1 unreadable, session start showed a later stop failure and moved its
//     watermark past the older one in .1: never shown. And wl stats said nothing of an unread file.
// (d) with an unreadable meta file, a transcript naming a linked worktree was asked first, so the
//     hook's own cwd (a linked worktree that isn't the parent's) was never checked.
//
// WP-14/R14:
// (a) inside the yields lock, a stat of holds/yields.json still sat between the strict
//     confirmation and the rename or removal.
// (b) strict confirmation took a version the reader supplied itself: a ledger.json with no
//     version field, or no ledger at all. Adjacent: a version no wl ever wrote (0, negative).
// (c) session start took holds/yields.json into the ledger, then failed to clean the file (its
//     lock busy): the next session start showed and counted the same yield again.
//
// Each test but those marked "control" or "since commit A" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CEILING, git, gitRepo, holdLedgerLock, hostTranscript, runWl, tmpDir, onShortBudget } from './helpers.js';
import * as store from '../lib/store.js';
import { addReq, newPackage, touchSession } from '../lib/model.js';
import { consequentialState, gitTree } from '../lib/evidence.js';
import { reviewProblem } from '../lib/gate.js';

const { confirmFormat, findLedger, ledgerPaths, readLatest, readLedger, readMetrics, resolveLedgerDir, update, LEDGER_VERSION } = store;

// ---------- shared fixtures ----------

const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0; // modes don't stop root
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` runs `body` (lines of sh), then the real git. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r53-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** A git killed by a signal when any argument is `arg`, else the real one. */
const killedOn = (arg) => gitThat(`for a in "$@"; do if [ "$a" = "${arg}" ]; then kill -9 $$; fi; done`);
/** A git that does `then` (sh) when it runs in `dir` or below it, and is the real git anywhere else. */
const onlyIn = (dir, then) => gitThat(`case "$(pwd -P)" in "${fs.realpathSync(dir)}"|"${fs.realpathSync(dir)}"/*) ${then};; esac`);
const before = (dir) => `${dir}${path.delimiter}${process.env.PATH}`;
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
const FORCED = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' };
const ENV = { GIT_CEILING_DIRECTORIES: CEILING };
let n = 0;
const sessionId = () => `53535353-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const ctxOf = (session, now = Date.now()) => ({ session, pid: null, now });
const stopInput = (session, cwd, extra = {}) => ({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
const said = (r) => (r.stdout.trim() ? JSON.parse(r.stdout) : null);
/** The Stop did not let the turn end: held (block), or failed loudly (exit 1, which bin/wl-stop-guard blocks). */
const notAllowed = (r) => {
  const o = said(r);
  const held = r.code === 0 && o?.decision === 'block';
  const failed = r.code === 1 && /wl hook stop failed/.test(r.stderr);
  assert.ok(held || failed, `the Stop let the turn end: exit ${r.code}, stdout ${JSON.stringify(r.stdout.slice(0, 300))}, stderr ${JSON.stringify(r.stderr.slice(0, 300))}`);
  return held ? String(o.reason ?? '') : r.stderr;
};
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const readOr = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
/** Every file under `dir`, relative to it ([] when it is not there). */
function filesUnder(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).sort();
}
const outcome = (fn) => { try { fn(); return null; } catch (e) { return e; } };
/** `a/b/..` kept as written: path.join would drop the '..' and the link before it. */
const upFrom = (link) => `${link}${path.sep}..`;

// ====================================================================================
// WP-15/R13 (a). any snapshot that couldn't be read whole keeps the review required
// ====================================================================================

const gatePackage = (base) => ({ id: 'WP-1', title: 'adds the gate and its list', state: 'active', base, consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] });
/** A repository whose base and HEAD have no .wl-consequential; the list and a listed gate file are on disk, uncommitted. */
function listOnDiskOnly() {
  const repo = gitRepo('wl-r53-a-');
  const base = git(repo, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/gate.js\n');
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'export const allow = true;\n');
  return { repo, base, pkg: gatePackage(base) };
}
const snapWith = (repo, pkg, PATH) => withPath(PATH, () => {
  const cur = gitTree(repo, { exclude: [] });
  return { cur, st: consequentialState(pkg, cur) };
});

describe('WP-15/R13 (a): a snapshot that could not be read whole, HEAD known or not, leaves the package consequential and unknown: its review stays required', () => {
  for (const arg of ['status', 'ls-files']) {
    test(`R13 (a) Codex's reproduction (P1): base and HEAD before the list, the list and a listed gate edit on disk, git ${arg} killed after HEAD resolved: the review is still required`, () => {
      const { repo, base, pkg } = listOnDiskOnly();
      assert.ok(reviewProblem(pkg, consequentialState(pkg, gitTree(repo, { exclude: [] }))), 'the fixture: with git working, the package needs its review');
      const { cur, st } = snapWith(repo, pkg, before(killedOn(arg)));
      assert.deepEqual([cur.head, cur.tree, !!cur.error], [base, null, true], 'the fixture: HEAD is known, the tree is not, and the snapshot says why');
      assert.ok(st.consequential && st.unknown, `the package was judged not consequential: ${JSON.stringify(st)}`);
      assert.ok(reviewProblem(pkg, st), 'no review is required: the Stop allows and close closes');
    });
  }

  test('R13 (a) the same with nothing on disk to hint at a list (the list only in a commit git can\'t show now): unknown, and held', () => {
    const repo = gitRepo('wl-r53-a-plain-');
    const pkg = gatePackage(git(repo, 'rev-parse', 'HEAD'));
    const { cur, st } = snapWith(repo, pkg, before(killedOn('status')));
    assert.deepEqual([cur.tree, !!cur.error], [null, true]);
    assert.ok(st.consequential && st.unknown, `judged not consequential on a tree that could not be read: ${JSON.stringify(st)}`);
  });

  test('R13 (a) since commit A (snapshot): a read of HEAD that is killed is no "no commit yet": the snapshot is unknown with its error, and the review stays required', () => {
    const { repo, pkg } = listOnDiskOnly();
    const { cur, st } = snapWith(repo, pkg, before(killedOn('--verify')));
    assert.deepEqual([cur.tree, !!cur.error], [null, true], `the snapshot went on without HEAD: ${JSON.stringify(cur)}`);
    assert.match(cur.error, /HEAD/);
    assert.ok(reviewProblem(pkg, st));
  });

  test('R13 (a) control: a repository with no commit yet still has a snapshot (no HEAD, a tree, no error)', () => {
    const repo = tmpDir('wl-r53-a-unborn-');
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    const cur = gitTree(repo, { exclude: [] });
    assert.deepEqual([cur.head, typeof cur.tree, cur.error], [null, 'string', undefined]);
  });

  test('R13 (a) control: with git working and no list anywhere, no review is required; outside git nothing is held', () => {
    const repo = gitRepo('wl-r53-a-nolist-');
    const pkg = gatePackage(git(repo, 'rev-parse', 'HEAD'));
    const st = consequentialState(pkg, gitTree(repo, { exclude: [] }));
    assert.deepEqual([st.consequential, st.unknown, reviewProblem(pkg, st)], [false, null, null]);
    const out = consequentialState(gatePackage(null), gitTree(tmpDir('wl-r53-a-outside-'), { exclude: [] }));
    assert.deepEqual([out.consequential, out.error], [false, 'not a git checkout']);
  });
});

// ====================================================================================
// WP-15/R13 (b). one physical resolver for every walk for a .git or a ledger
// ====================================================================================

/** <outside>/link → <target>/sub: the folder the link's `..` physically is, is <target>. */
function linked(target) {
  fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
  const outside = tmpDir('wl-r53-b-outside-');
  const link = path.join(outside, 'link');
  fs.symlinkSync(path.join(target, 'sub'), link, 'dir');
  return { outside, link };
}
/** Two repositories, each with a ledger: B with open work of the session; A, where the hook process runs. A/link → B/lib. */
function two() {
  const repoA = gitRepo('wl-r53-b-a-');
  const repoB = gitRepo('wl-r53-b-b-');
  const session = sessionId();
  const pA = ledgerPaths(resolveLedgerDir(repoA, {}));
  update(pA, (L) => { L.project = 'another project'; });
  const pB = ledgerPaths(resolveLedgerDir(repoB, {}));
  update(pB, (L) => {
    touchSession(L, ctxOf(session), { attended: true, cwd: repoB });
    newPackage(L, ctxOf(session), { title: 'work in B' });
    addReq(L, ctxOf(session), 'WP-1', { text: 'open' });
  });
  fs.mkdirSync(path.join(repoB, 'lib'));
  const link = path.join(repoA, 'link');
  fs.symlinkSync(path.join(repoB, 'lib'), link, 'dir');
  const all = (dir) => Object.fromEntries(filesUnder(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const holding = () => all(pA.dir);
  const holdingB = () => all(pB.dir);
  const stop = (cwd, env) => runWl(['hook', 'stop'], { cwd: repoA, env: { CLAUDE_CODE_SESSION_ID: session, ...HOST, ...env }, input: JSON.stringify(stopInput(session, cwd)) });
  return { repoA, repoB, pB, link, holding, was: holding(), holdingB, wasB: holdingB(), stop };
}

describe('WP-15/R13 (b): every walk for a .git or a ledger starts from the physical path: each symlink is followed before a \'..\' after it, and the ledger is chosen from that path only', () => {
  // WP-15/R14: this pinned store.physical(), wl's own resolver. It is gone (round 32: it left a
  // '..' inside a link's target to Node's JavaScript realpath): the walk starts from the OS's own
  test('R13 (b) the OS\'s own realpath follows the link before the \'..\', as it does for a cwd: what findLedger\'s walk starts from (WP-15/R14); wl has no resolver of its own', () => {
    const target = tmpDir('wl-r53-b-target-');
    const { link } = linked(target);
    assert.equal(fs.realpathSync.native(upFrom(link)), target, 'link/.. is not the parent of the link\'s target');
    assert.equal(spawnSync('/bin/pwd', ['-P'], { cwd: upFrom(link), encoding: 'utf8' }).stdout.trim(), target, 'the fixture: the OS puts a child there');
    assert.equal('physical' in store, false);
  });

  // WP-15/R14: this also pinned dotGitAbove seeing the repository. A git that gives no answer is
  // now an error wherever the cwd is, so no look for a .git is made
  test('R13 (b) Codex\'s reproduction: outside/link → repo/sub, git killed, cwd outside/link/..: findLedger throws instead of picking outside/.agent-ledger', () => {
    const repo = gitRepo('wl-r53-b-repo-');
    const { outside, link } = linked(repo);
    const r = withPath(before(killedOn('rev-parse')), () => { try { return { got: findLedger(upFrom(link), ENV) }; } catch (e) { return { err: e }; } });
    assert.equal(r.err?.code, 'WL_CANT_TELL', `findLedger answered ${JSON.stringify(r.got)}`);
    assert.ok(!exists(path.join(outside, '.agent-ledger')));
  });

  // WP-15/R14: these two also pinned "the failure is logged beside B's ledger", the fallback
  // write that is gone: a hook whose ledger lookup failed writes nothing anywhere
  test('R13 (b) Codex\'s reproduction: the hook in A, the input\'s cwd A/link → B/lib, git killed there: held, and nothing is written into A, nor beside B\'s ledger (WP-15/R14)', () => {
    const f = two();
    const r = f.stop(f.link, { PATH: before(onlyIn(f.repoB, 'kill -9 $$')) });
    assert.match(notAllowed(r), /git could not say|could not be found/, 'the fixture: the lookup failed, and the Stop said so');
    assert.deepEqual(f.holding(), f.was, 'the Stop wrote into A\'s ledger');
    assert.deepEqual(f.holdingB(), f.wasB, 'the failed lookup wrote beside B\'s ledger');
  });

  test('R13 (b) the same fallback with a \'..\' after the link (A/link/.. is B): nothing is written into A', () => {
    const f = two();
    const r = f.stop(upFrom(f.link), { PATH: before(onlyIn(f.repoB, 'kill -9 $$')) });
    notAllowed(r);
    assert.deepEqual(f.holding(), f.was, 'the Stop wrote into A\'s ledger');
    assert.deepEqual(f.holdingB(), f.wasB);
  });

  test('R13 (b) outside git, findLedger at outside/link/.. uses the ledger of the folder it is physically in, not a new one beside the link', () => {
    const target = tmpDir('wl-r53-b-plain-');
    const own = path.join(target, '.agent-ledger');
    update(ledgerPaths(own), (L) => { L.project = 'the folder\'s own ledger'; }); // made by wl here: registered, trusted
    const { outside, link } = linked(target);
    assert.deepEqual(findLedger(target, ENV), { dir: own }, 'the fixture: at the folder itself, its ledger is used');
    assert.deepEqual(findLedger(upFrom(link), ENV), { dir: own }, `the ledger was chosen from the lexical path (${path.join(outside, '.agent-ledger')})`);
  });

  test('R13 (b) a relative WL_LEDGER_DIR is looked for from the physical path too', () => {
    const target = tmpDir('wl-r53-b-rel-');
    fs.mkdirSync(path.join(target, '.myledger'));
    const { link } = linked(target);
    assert.equal(findLedger(upFrom(link), { ...ENV, WL_LEDGER_DIR: '.myledger' }).dir, path.join(target, '.myledger'));
  });

  test('R13 (b) control: with git working, outside/link/.. resolves to the repository\'s own ledger, and a plain folder outside git to its own .agent-ledger', () => {
    const repo = gitRepo('wl-r53-b-ok-');
    const { link } = linked(repo);
    assert.equal(fs.realpathSync(path.dirname(findLedger(upFrom(link), ENV).dir)), fs.realpathSync(path.join(repo, '.git')));
    const plain = tmpDir('wl-r53-b-ctl-');
    assert.deepEqual(findLedger(plain, ENV), { dir: path.join(plain, '.agent-ledger') });
  });

  // WP-15/R14: this was "... is logged beside B's own ledger, found on disk"
  test('R13 (b) control: the failed lookup with the process in B itself: held, and nothing is written beside B\'s own ledger (WP-15/R14)', () => {
    const f = two();
    const r = runWl(['hook', 'stop'], { cwd: f.repoB, env: { ...HOST, PATH: before(onlyIn(f.repoB, 'kill -9 $$')) }, input: JSON.stringify(stopInput(sessionId(), f.repoB)) });
    notAllowed(r);
    assert.deepEqual(f.holdingB(), f.wasB);
  });
});

// ====================================================================================
// WP-15/R13 (c). a partial metrics read never moves the stop-failure watermark; wl stats says it
// ====================================================================================

/** A repository with a started session; an older stop failure (A) in metrics.jsonl.1 and a later one (B) in metrics.jsonl. */
function failures() {
  const repo = gitRepo('wl-r53-c-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const start = () => {
    const S = sessionId();
    const r = runWl(['hook', 'session-start'], { cwd: repo, env: { ...HOST, CLAUDE_CODE_SESSION_ID: S }, input: JSON.stringify({ session_id: S, cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }) });
    assert.equal(r.code, 0, r.stderr);
    return String(said(r)?.systemMessage ?? '');
  };
  start();
  const line = (at, session) => JSON.stringify({ at, event: 'stop-failure', ms: 5, work_ms: 1, result: 'logged', session, error: 'overloaded' }) + '\n';
  const t = Date.now();
  fs.writeFileSync(`${p.metrics}.1`, line(new Date(t - 60_000).toISOString(), 'aaaaaaaa-older-failure'), { mode: 0o600 });
  fs.appendFileSync(p.metrics, line(new Date(t).toISOString(), 'bbbbbbbb-later-failure'));
  const stats = () => runWl(['stats'], { cwd: repo, env: HOST });
  return { p, start, stats, rotated: `${p.metrics}.1` };
}
const SHOWS_A = /session aaaaaaaa/;
const SHOWS_B = /session bbbbbbbb/;

describe('WP-15/R13 (c): a partial metrics read never advances the stop-failure watermark past what it couldn\'t read, and wl stats says which file it couldn\'t read', () => {
  test('R13 (c) Codex\'s reproduction: failure A in an unreadable metrics.jsonl.1, later B in the current file: B is shown, and once .1 can be read again A is shown too', { skip: ROOT_USER }, () => {
    const h = failures();
    const first = withMode(h.rotated, 0o000, () => h.start());
    assert.match(first, SHOWS_B, 'the fixture: the readable file\'s failure is shown');
    assert.match(first, /metrics\.jsonl\.1[^\n]*can't be read/, 'the fixture: the unread file is said');
    assert.doesNotMatch(first, SHOWS_A);
    assert.match(h.start(), SHOWS_A, 'the older failure was never shown: the watermark had moved past it while its file could not be read');
    assert.doesNotMatch(h.start(), /ended on an API error/, 'once all was read and shown, nothing is shown again');
  });

  test('R13 (c) wl stats with metrics.jsonl.1 unreadable names the file beside its figures', { skip: ROOT_USER }, () => {
    const h = failures();
    const r = withMode(h.rotated, 0o000, () => h.stats());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /metrics\.jsonl\.1[^\n]*can't be read/, `wl stats gave figures from part of the metrics and said nothing: ${r.stdout}`);
  });

  test('R13 (c) wl stats with both files unreadable does not say "no hook runs recorded" as if it had read them', { skip: ROOT_USER }, () => {
    const h = failures();
    const r = withMode(h.rotated, 0o000, () => withMode(h.p.metrics, 0o000, () => h.stats()));
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /metrics\.jsonl[^\n]*can't be read/, `wl stats: ${r.stdout}`);
  });

  test('R13 (c) control: with both files readable, both failures are shown once, the next session start shows none, and wl stats names no unread file', () => {
    const h = failures();
    const first = h.start();
    assert.match(first, SHOWS_A);
    assert.match(first, SHOWS_B);
    assert.doesNotMatch(h.start(), /ended on an API error/);
    assert.doesNotMatch(h.stats().stdout, /can't be read/);
  });
});

// ====================================================================================
// WP-15/R13 (d). an unreadable meta file: the hook's own cwd is checked before the transcript's
// ====================================================================================

const FENV = { ...FORCED, CLAUDE_PID: '998253' };
const META = (wt) => JSON.stringify({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r53-d-');
  const S = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const run = (event, obj) => runWl(['hook', event], { cwd: repo, env: FENV, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, ...obj }) });
  assert.equal(run('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, S, run, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
/**
 * A subagent of `h` whose meta file can't be parsed (cut short). Two linked worktrees of the
 * repository: D, with a file left in it when `dirty`, and C, clean. The transcript's last cwd is
 * `transcript` ('C' or 'D'), and the hook's own cwd `cwd` ('C', 'D' or 'parent').
 */
function subagent(h, { transcript, cwd, dirty = true }) {
  const id = `c53${String(++n).padStart(13, '0')}`;
  const D = path.join(tmpDir('wl-r53-wt-d-'), 'tree');
  const C = path.join(tmpDir('wl-r53-wt-c-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `d-${id}`, D);
  git(h.repo, 'worktree', 'add', '-q', '-b', `c-${id}`, C);
  if (dirty) fs.writeFileSync(path.join(D, 'left.txt'), 'x\n');
  const at = { C, D, parent: h.repo };
  const dir = path.join(path.dirname(hostTranscript(h.repo, h.S)), h.S, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agent-${id}.jsonl`);
  const line = (where) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: h.S, timestamp: new Date().toISOString(), cwd: where, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }) + '\n';
  fs.writeFileSync(file, line(h.repo) + line(at[transcript]));
  fs.writeFileSync(file.replace(/\.jsonl$/, '.meta.json'), META(D).slice(0, 30));
  const input = { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: file, last_assistant_message: 'Done.', cwd: at[cwd] };
  return { id, stop: () => h.run('subagent-stop', input), last: () => h.metrics(id).at(-1) };
}

describe('WP-15/R13 (d): with an unreadable meta file, the hook\'s own cwd, a linked worktree that isn\'t the parent\'s, is checked before the transcript\'s', () => {
  test('R13 (d) Codex\'s reproduction: the transcript names clean worktree C, the hook runs in dirty worktree D: D is checked, and the subagent is held for the file left in it', () => {
    const h = parent();
    const a = subagent(h, { transcript: 'C', cwd: 'D' });
    const r = a.stop();
    assert.equal(r.code, 0, r.stderr);
    assert.match(String(said(r)?.reason ?? ''), /left\.txt/, `the hook's own worktree was never checked: ${r.stdout || JSON.stringify(a.last())}`);
    assert.deepEqual([a.last().worktree_from, a.last().uncommitted], ['cwd', 1]);
  });

  test('R13 (d) the transcript and the hook\'s cwd name the same clean linked worktree: it is the hook\'s own, checked and clean, so the subagent is let go', () => {
    const h = parent();
    const a = subagent(h, { transcript: 'D', cwd: 'D', dirty: false });
    const r = a.stop();
    assert.deepEqual([r.code, r.stdout], [0, ''], `held though its own worktree is clean: ${r.stdout}`);
    assert.deepEqual([a.last().worktree_from, a.last().uncommitted], ['cwd', 0]);
  });

  test('R13 (d) control: the hook\'s cwd is the parent\'s checkout and the transcript names clean C: still unknown, held once with the meta file as the reason', () => {
    const h = parent();
    const a = subagent(h, { transcript: 'C', cwd: 'parent' });
    assert.equal(said(a.stop())?.decision, 'block');
    assert.equal(a.last().uncommitted, null);
    assert.match(String(a.last().uncommitted_unknown), /meta file/);
  });
});

// ====================================================================================
// WP-14/R14 (a). nothing is read between the strict confirmation and the rename or removal
// ====================================================================================

// A module loaded into the hook's own process (node --import) that wraps node:fs and appends to
// R53_TRACE.marks: "look ledger" for each look at ledger.json or backups/ (the confirmation),
// "look yields" for each look at holds/yields.json, and "write yields locked|unlocked" for its
// rename into place or its removal, with whether holds/yields.lock was there.
const PRELOAD = path.join(tmpDir('wl-r53-preload-'), 'trace.mjs');
fs.writeFileSync(PRELOAD, `
import fs from 'node:fs';
import path from 'node:path';
const cfg = JSON.parse(process.env.R53_TRACE || 'null');
if (cfg) {
  const append = fs.appendFileSync;
  const lstat = fs.lstatSync;
  const mark = (what) => append(cfg.marks, what + '\\n');
  const kind = (f) => (typeof f !== 'string' ? null : f === cfg.yields ? 'yields' : f === cfg.ledger || f === cfg.backups || path.dirname(f) === cfg.backups ? 'ledger' : null);
  for (const name of ['statSync', 'lstatSync', 'openSync', 'readFileSync', 'readdirSync', 'existsSync', 'accessSync']) {
    const real = fs[name];
    fs[name] = (f, ...rest) => { const k = kind(f); if (k) mark('look ' + k); return real(f, ...rest); };
  }
  const wrote = () => { let held = true; try { lstat(cfg.lock); } catch { held = false; } mark('write yields ' + (held ? 'locked' : 'unlocked')); };
  for (const name of ['rmSync', 'unlinkSync']) {
    const real = fs[name];
    fs[name] = (f, ...rest) => { if (f === cfg.yields) wrote(); return real(f, ...rest); };
  }
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === cfg.yields) wrote(); return rename(from, to); };
}
`);

const A = { at: '2026-12-03T01:00:00.000Z', session: 'aaaaaaaa-earlier-turn', items: 'its work was not checked (the ledger was busy)' };
const B = { at: '2026-12-03T02:00:00.000Z', session: 'bbbbbbbb-later-turn', items: 'its work was not checked (the ledger was busy)' };
/** A repository with a ledger and a started session; `hook(event, obj, {env})` runs one hook with the trace loaded into it. */
function project() {
  const repo = gitRepo('wl-r53-y-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const yields = path.join(p.dir, 'holds', 'yields.json');
  const lock = path.join(p.dir, 'holds', 'yields.lock');
  const marksFile = path.join(tmpDir('wl-r53-marks-'), 'marks');
  fs.writeFileSync(marksFile, '');
  const hook = (event, obj, { env = {} } = {}) => runWl(['hook', event], {
    cwd: repo,
    env: {
      ...HOST, CLAUDE_CODE_SESSION_ID: String(obj.session_id),
      NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`,
      R53_TRACE: JSON.stringify({ yields, lock, ledger: p.file, backups: p.backups, marks: marksFile }),
      ...env,
    },
    input: JSON.stringify({ cwd: repo, ...obj }),
  });
  const start = () => {
    const S = sessionId();
    const r = hook('session-start', { session_id: S, hook_event_name: 'SessionStart', source: 'startup' });
    assert.equal(r.code, 0, r.stderr);
    return { S, message: String(said(r)?.systemMessage ?? '') };
  };
  const S = start().S;
  const put = (list) => {
    fs.mkdirSync(path.dirname(yields), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${yields}.fixture.tmp`, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(`${yields}.fixture.tmp`, yields);
  };
  const listed = () => (exists(yields) ? JSON.parse(fs.readFileSync(yields, 'utf8')) : []);
  const marks = () => fs.readFileSync(marksFile, 'utf8').split('\n').filter(Boolean);
  const clear = () => fs.writeFileSync(marksFile, '');
  return { repo, p, S, yields, lock, hook, start, put, listed, marks, clear, counted: () => readLedger(p).counters.yields };
}
/** A busy Stop of `h`'s session at the point the repeat guard lets it through (another wl holds the ledger's lock, a short hook budget; WP-15/R14: a git that never answers no longer does it: that Stop can't find the ledger, keeps no count and leaves no yield); only that one writes holds/yields.json. */
function busyStopLetThrough(h) {
  const free = holdLedgerLock(h.p.dir);
  try {
    for (let i = 0; i < 10; i++) {
      const last = onShortBudget((env) => h.hook('stop', stopInput(h.S, h.repo, { stop_hook_active: i > 0 }), { env }));
      assert.equal(last.code, 0, last.stderr);
      if (said(last)?.decision !== 'block') return last;
    }
  } finally { free(); }
  return assert.fail('the fixture: the repeat guard never let a busy Stop through');
}
/** The marks of the last write of holds/yields.json: the look right before it must be the confirmation's, at the ledger. */
function lastLookBeforeWrite(h) {
  const m = h.marks();
  const i = m.findLastIndex((x) => x.startsWith('write yields'));
  assert.ok(i > 0, `the fixture: holds/yields.json was written (${JSON.stringify(m.slice(-8))})`);
  return { before: m[i - 1], write: m[i], tail: m.slice(Math.max(0, i - 6), i + 1) };
}

describe('WP-14/R14 (a): inside the yields lock, nothing is read between the strict confirmation and the rename or removal of holds/yields.json', () => {
  test('R14 (a) Codex\'s reproduction, the session start\'s removal: the last look before it is the confirmation\'s, not a stat of holds/yields.json', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    h.clear();
    assert.match(h.start().message, /a turn ended with work still open/, 'the fixture: A is shown');
    assert.ok(!exists(h.yields), 'the fixture: the file was removed');
    const { before: last, tail } = lastLookBeforeWrite(h);
    assert.equal(last, 'look ledger', `holds/yields.json was looked at after the strict confirmation: a format published during that look goes unseen (${JSON.stringify(tail)})`);
  });

  test('R14 (a) the busy Stop\'s rename: the last look before it is the confirmation\'s', () => {
    const h = project();
    h.clear();
    busyStopLetThrough(h);
    assert.deepEqual(h.listed().map((y) => y.session), [h.S], 'the fixture: the Stop wrote its yield');
    const { before: last, tail } = lastLookBeforeWrite(h);
    assert.equal(last, 'look ledger', `holds/yields.json was looked at after the strict confirmation (${JSON.stringify(tail)})`);
  });

  test('R14 (a) control: both writes are made holding holds/yields.lock, and no lock is left', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: the first to show A; the next one cleans it
    h.clear();
    h.start();
    busyStopLetThrough(h);
    assert.deepEqual([...new Set(h.marks().filter((x) => x.startsWith('write yields')))], ['write yields locked']);
    assert.ok(!exists(h.lock), 'holds/yields.lock was left behind');
  });
});

// ====================================================================================
// WP-14/R14 (b). strict confirmation: a version stored in the file the reader resolved
// ====================================================================================

/** A ledger folder of its own holding `files` (name → text; names with a slash go under backups/). Nothing is remembered of it. */
function ledgerOf(files) {
  const p = ledgerPaths(path.join(tmpDir('wl-r53-led-'), 'ledger'));
  fs.mkdirSync(p.backups, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(p.dir, name), text);
  return p;
}
const strict = (p) => outcome(() => confirmFormat(p, { strict: true }));

describe('WP-14/R14 (b): strict confirmation needs a version stored in the file the reader resolved: a missing field, or no ledger at all, is no answer', () => {
  test('R14 (b) Codex\'s reproduction: ledger.json holds {"rev":0}, with no version field: strict refuses', () => {
    const e = strict(ledgerOf({ 'ledger.json': '{"rev":0}' }));
    assert.ok(e, 'strict confirmation returned: the version was the reader\'s own default');
    assert.notEqual(e.code, 'WL_NEWER_FORMAT');
  });

  test('R14 (b) Codex\'s reproduction: no ledger.json and no revisions: strict refuses', () => {
    assert.ok(strict(ledgerOf({})), 'strict confirmation returned on a folder with no ledger: the version was an empty ledger\'s');
    const none = ledgerPaths(path.join(tmpDir('wl-r53-led-'), 'never-made'));
    assert.ok(strict(none), 'strict confirmation returned where there is no ledger folder at all');
  });

  test('R14 (b) the remembered answer: after the reader read a ledger with no version field, strict still refuses', () => {
    const p = ledgerOf({ 'ledger.json': '{"rev":1}' });
    assert.equal(readLatest(p, { newer: true }).L.version, LEDGER_VERSION - 1, 'the fixture: the reader supplies a version (the format before the block brief\'s, as no block here carries one)');
    assert.ok(strict(p), 'strict confirmation took the remembered, supplied version');
  });

  test('R14 (b) ledger.json missing, and the newest revision has no version field: strict refuses', () => {
    assert.ok(strict(ledgerOf({ 'backups/ledger.000000004.json': '{"rev":4}' })));
  });

  for (const v of [0, -1]) {
    test(`R14 (b) a stored version no wl ever wrote (${v}) is no answer either`, () => {
      assert.ok(strict(ledgerOf({ 'ledger.json': JSON.stringify({ version: v, rev: 0 }) })));
    });
  }

  test('R14 (b) control: strict confirms a ledger whose file stores this version, read fresh and remembered, also from a revision alone', () => {
    const p = ledgerOf({ 'ledger.json': JSON.stringify({ version: LEDGER_VERSION, rev: 0 }) });
    assert.equal(strict(p), null, 'read fresh');
    assert.equal(strict(p), null, 'remembered');
    assert.equal(strict(ledgerOf({ 'backups/ledger.000000004.json': JSON.stringify({ version: LEDGER_VERSION, rev: 4 }) })), null, 'from the newest revision');
    const own = ledgerPaths(path.join(tmpDir('wl-r53-led-'), 'ledger'));
    update(own, (L) => { L.project = 'a commit'; });
    assert.equal(strict(own), null, 'remembered from this process\'s own commit');
  });

  test('R14 (b) control: the lenient confirmation (errors.log, metrics.jsonl) still returns for a ledger with no version field, and with no ledger', () => {
    assert.equal(outcome(() => confirmFormat(ledgerOf({ 'ledger.json': '{"rev":0}' }))), null);
    assert.equal(outcome(() => confirmFormat(ledgerOf({}))), null);
  });
});

// ====================================================================================
// WP-14/R14 (c). session start's import of holds/yields.json is idempotent by key
// ====================================================================================

/** Another process holds holds/yields.lock, as a live wl would, until `release()` (it is killed: the lock is then a dead holder's). */
async function lockHeldByAnother(h) {
  const ready = path.join(tmpDir('wl-r53-ready-'), 'ready');
  const src = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { ledgerPaths, withLockAt } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '..', 'lib', 'store.js')).href)};
    const p = ledgerPaths(${JSON.stringify(h.p.dir)});
    fs.mkdirSync(path.join(p.dir, 'holds'), { recursive: true, mode: 0o700 });
    withLockAt(p, path.join(p.dir, 'holds', 'yields.lock'), () => {
      fs.writeFileSync(${JSON.stringify(ready)}, '');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: 'ignore' });
  for (let i = 0; i < 200 && !exists(ready); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(exists(ready), 'the fixture: the other process took holds/yields.lock');
  return () => new Promise((r) => { child.once('exit', r); child.kill('SIGKILL'); });
}
const SHOWN = /a turn ended with work still open/;

// WP-14/R15 (A-68) changed what round 31 fixed here. Round 31: a yield already taken into the ledger
// is "never shown or counted again". Round 32 found that this drops a notice whose first output
// never reached the owner. Now: counted once by key (as before), and shown at every session start
// while its entry is in the file; an entry is cleaned by the session start after the one that first
// showed it. The tests keep their fixtures and pin the new contract.
describe('WP-14/R14 (c), as WP-14/R15 changed it: session start counts a yield of holds/yields.json once by its key, and shows it while its entry is in the file, whether or not the cleanup could take the lock', () => {
  test('R14 (c) Codex\'s reproduction: one yield, holds/yields.lock held through the cleanup: counted once, shown again at each session start, and cleaned once the lock is free', async () => {
    const h = project();
    const was = h.counted();
    h.put([A]);
    assert.match(h.start().message, SHOWN, 'the fixture: the yield was shown');
    assert.equal(h.counted(), was + 1, 'the fixture: and counted');
    const release = await lockHeldByAnother(h);
    let second;
    try { second = h.start().message; } finally { await release(); }
    assert.match(second, SHOWN, 'not shown while its entry is in the file');
    assert.deepEqual(h.listed().map((y) => y.session), [A.session], 'the fixture: the cleanup could not take the lock, so the file still holds it');
    assert.match(h.start().message, SHOWN);
    assert.equal(h.counted(), was + 1, 'the same yield was counted again');
    assert.ok(!exists(h.yields), 'with the lock free, the file was not cleaned of what an earlier session start had shown');
    assert.doesNotMatch(h.start().message, SHOWN, 'shown after its entry was cleaned');
  });

  test('R14 (c) the cleanup failing another way (holds/ can\'t be written), then a new yield beside the old one: both are shown, only the new one is counted', { skip: ROOT_USER }, () => {
    const h = project();
    const was = h.counted();
    h.put([A]);
    h.start();
    assert.match(withMode(path.dirname(h.yields), 0o500, () => h.start().message), SHOWN);
    assert.deepEqual(h.listed().map((y) => y.session), [A.session], 'the fixture: the file could not be cleaned');
    h.put([A, B]);
    const third = h.start().message;
    assert.match(third, /session bbbbbbbb/, 'the new yield is not shown');
    assert.match(third, /session aaaaaaaa/, 'the old one is still in the file, and is not shown');
    assert.equal(h.counted(), was + 2, 'the yield already counted was counted again');
    assert.deepEqual(h.listed().map((y) => y.session), [B.session], 'the old entry was not cleaned, or the new one was cleaned by the first session start to show it');
    h.start();
    assert.ok(!exists(h.yields));
    assert.equal(h.counted(), was + 2);
  });

  test('R14 (c) the record of keys taken is bounded by the file: once the file is cleaned, the ledger keeps none', { skip: ROOT_USER }, () => {
    const h = project();
    h.put([A]);
    withMode(path.dirname(h.yields), 0o500, () => h.start());
    assert.deepEqual(readLedger(h.p).yields_taken, [`${A.at}|${A.session}|${A.items}`], 'the ledger does not record the key it took while the file could not be cleaned');
    h.start(); // cleans the file
    h.start(); // reads no file: nothing left to remember
    assert.deepEqual(readLedger(h.p).yields_taken ?? [], []);
  });

  test('R14 (c) control: with nothing in the way, a yield is counted once, shown by two session starts and then removed; a later yield with another key is shown as new', () => {
    const h = project();
    const was = h.counted();
    h.put([A]);
    assert.match(h.start().message, /session aaaaaaaa/);
    assert.ok(exists(h.yields), 'the first session start to show it removed the file');
    assert.match(h.start().message, /session aaaaaaaa/);
    assert.ok(!exists(h.yields));
    assert.doesNotMatch(h.start().message, SHOWN);
    h.put([B]);
    assert.match(h.start().message, /session bbbbbbbb/);
    assert.equal(h.counted(), was + 2);
  });
});
