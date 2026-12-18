// Round 33 (Codex, both runs: one P1, four P2, one P3), the last fixes before the final round the
// owner allowed (A-68, "Cut rare features"), tests first. WP-15/R16, three points:
//
// (a) P1: "outside git" was read from git's phrase anywhere in what it said, so GIT_DIR set to a
//     path that holds the phrase ("fatal: not a git repository: '<path>'": a failed lookup) read
//     as outside git, and a review was waived. Outside git only on git's whole discovery line,
//     "fatal: not a git repository (or any of the parent directories): .git", as all git said.
//     Any other form is a failed lookup, and so is any failure with GIT_DIR set in the
//     environment (git does not look then).
// (b) P2: a Stop whose ledger lookup failed has no ledger to keep a count beside, and took the
//     host's stop_hook_active as "this failure already held once". The flag may come from an
//     earlier, unrelated block (the gate's own, on open work), so the first failed lookup let the
//     turn end. It holds every time, whatever the flag says: it does not answer, so
//     bin/wl-stop-guard blocks and counts it. A git that never recovers is let through by the
//     guard's own limit (three blocks in a row; its count in wl's state folder, never in a
//     project). Since WP-14/R18 (the owner's A-100) the guard keeps no count: it holds each turn
//     once by stop_hook_active. So the failed lookup after the gate's own block (the flag set by
//     that block) is let through at once, visibly: the guard's one known limit, which the first
//     test of (b) now pins. The next turn holds again.
// (c) P2: the walk outside git took a ceiling entry with every trailing slash stripped. git takes
//     an entry after an empty one as written, less one trailing slash, so "<dir>//" is no ceiling
//     to git, and was one to wl. The walk uses an entry only as git does.
//
// Each test but those marked "control" or "since commit A" fails on the code before the change.
// "Since commit A" tests pin what the runner bump (CHECK_RUNNER 6) already changed: saysOutsideGit
// is a runner part, so (a) landed with the bump, before this file.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, ROOT, TEST_TMP, HARNESS, git, gitRepo, holdLedgerLock, runWl, tmpDir, onShortBudget } from './helpers.js';
import * as store from '../lib/store.js';
import { addReq, newPackage, touchSession } from '../lib/model.js';
import { consequentialState, gitTree } from '../lib/evidence.js';
import { reviewProblem } from '../lib/gate.js';

const { findLedger, ledgerPaths, resolveLedgerDir, saysOutsideGit, update } = store;

// ---------- shared fixtures ----------

const GUARD = path.join(ROOT, 'bin', 'wl-stop-guard');
const OLD_COUNTS = 'stop-guard'; // where WP-14/R17's guard kept its counts in the state folder: made by none since WP-14/R18
const LINE = 'fatal: not a git repository (or any of the parent directories): .git';
const PHRASE = 'not a git repository (or any of the parent directories)';
const HOST = { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
const ENV = { GIT_CEILING_DIRECTORIES: CEILING };
let n = 0;
const sessionId = () => `55555555-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const ctxOf = (session, now = Date.now()) => ({ session, pid: null, now });
const stopInput = (session, cwd, extra = {}) => ({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
const said = (r) => (r.stdout.trim() ? JSON.parse(r.stdout) : null);
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
/** Every file under `dir` with its text ({} when it is not there). */
function holding(dir) {
  if (!exists(dir)) return {};
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).sort();
  return Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
}
const found = (cwd, env = ENV) => { try { return { got: findLedger(cwd, env) }; } catch (e) { return { err: e }; } };
/** A PATH with no git on it at all. */
const noGit = () => tmpDir('wl-r55-nogit-');
/** Run `fn` with GIT_DIR set in this process's environment, as git and wl's own git calls see it. */
function withGitDir(value, fn) {
  const had = Object.hasOwn(process.env, 'GIT_DIR');
  const old = process.env.GIT_DIR;
  process.env.GIT_DIR = value;
  try { return fn(); } finally { if (had) process.env.GIT_DIR = old; else delete process.env.GIT_DIR; }
}
/** What git itself answers the lookup wl makes, in `cwd`, with `env` over this process's. */
const askGit = (cwd, env = {}, args = ['rev-parse', '--path-format=absolute', '--git-common-dir']) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', ...env } });
/** A folder outside git whose own .agent-ledger wl made (so it is registered, and trusted). */
function plainWithLedger(prefix) {
  const dir = tmpDir(prefix);
  const own = path.join(dir, '.agent-ledger');
  update(ledgerPaths(own), (L) => { L.project = 'the folder\'s own ledger'; });
  return { dir, own };
}
const gatePackage = (base) => ({ id: 'WP-1', title: 'adds the gate and its list', state: 'active', base, consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] });

// ====================================================================================
// WP-15/R16 (a). outside git only on git's whole discovery line
// ====================================================================================

describe('WP-15/R16 (a) outside git only on git\'s exact discovery answer, the whole line "fatal: not a git repository (or any of the parent directories): .git"; any other form, a quoted path, or GIT_DIR set in the environment is a failed lookup', () => {
  test('R16 (a) since commit A: Codex\'s reproduction (P1): GIT_DIR names a path that holds git\'s phrase, in an intact checkout: git says "not a git repository: \'<path>\'", findLedger throws (WL_CANT_TELL), the snapshot is unknown and the review required', () => {
    const repo = gitRepo('wl-r55-p1-');
    const pkg = gatePackage(null);
    assert.equal(reviewProblem(pkg, consequentialState(pkg, gitTree(repo, { exclude: [] }))), null, 'the fixture: with git working, nothing here needs a review');
    const where = `/nonexistent/${PHRASE}`;
    withGitDir(where, () => {
      const r = askGit(repo);
      assert.deepEqual([r.status, r.stderr], [128, `fatal: not a git repository: '${where}'\n`], 'the fixture: git names the path it was given, quoted; it did not look');
      const f = found(repo);
      assert.equal(f.err?.code, 'WL_CANT_TELL', `findLedger answered ${JSON.stringify(f.got)}: the phrase inside the quoted path was read as git's answer from looking`);
      assert.match(f.err.message, /git could not say/);
      const cur = gitTree(repo, { exclude: [] });
      assert.deepEqual([cur.tree, !!cur.error], [null, true], `the snapshot read as outside git: ${JSON.stringify(cur)}`);
      const st = consequentialState(pkg, cur);
      assert.ok(st.consequential && st.unknown, `the package was judged not consequential: ${JSON.stringify(st)}`);
      assert.ok(reviewProblem(pkg, st), 'no review is required: the Stop allows and close closes');
    });
    assert.ok(!exists(path.join(repo, '.agent-ledger')), 'a ledger was made on a guess');
  });

  test('R16 (a) since commit A: GIT_DIR names a path that holds a line break and then the whole line: what git said ends in a quote, and is two lines: a failed lookup', () => {
    const repo = gitRepo('wl-r55-p1-nl-');
    withGitDir(`/nonexistent\n${LINE}`, () => {
      const r = askGit(repo);
      assert.equal(r.status, 128);
      assert.ok(r.stderr.split('\n').some((l) => l.startsWith(LINE)), `the fixture: a line of what git said starts with its discovery line: ${JSON.stringify(r.stderr)}`);
      assert.equal(found(repo).err?.code, 'WL_CANT_TELL');
      assert.equal(gitTree(repo, { exclude: [] }).tree, null);
    });
  });

  test('R16 (a) since commit A: GIT_DIR set in the environment, in a folder outside any repository (to a path that is not there, to ".git", to nothing): git does not look, so its failure is no answer: findLedger throws and makes no ledger', () => {
    for (const value of ['/nonexistent/repo.git', '.git', '']) {
      const plain = tmpDir('wl-r55-gitdir-plain-');
      withGitDir(value, () => {
        const r = askGit(plain);
        assert.deepEqual([r.status, r.stderr], [128, `fatal: not a git repository: '${value}'\n`], 'the fixture');
        const f = found(plain);
        assert.equal(f.err?.code, 'WL_CANT_TELL', `GIT_DIR=${JSON.stringify(value)}: findLedger answered ${JSON.stringify(f.got)}`);
      });
      assert.ok(!exists(path.join(plain, '.agent-ledger')));
    }
  });

  test('R16 (a) since commit A: wl itself with GIT_DIR set to a path that holds the phrase, outside any repository: it fails saying git could not say, and makes no ledger; so does the Stop', () => {
    const plain = tmpDir('wl-r55-gitdir-cli-');
    const env = { ...HOST, GIT_DIR: `/nonexistent/${PHRASE}` };
    const r = runWl(['new', 'a package'], { cwd: plain, env });
    assert.notEqual(r.code, 0, `wl new went on: ${r.stdout}`);
    assert.match(r.stderr, /git could not say/);
    const stop = runWl(['hook', 'stop'], { cwd: plain, env, input: JSON.stringify(stopInput(sessionId(), plain)) });
    assert.match(`${stop.stdout}${stop.stderr}`, /git could not say/, 'the Stop took the folder as outside git');
    assert.ok(!exists(path.join(plain, '.agent-ledger')), 'a ledger was made on a guess');
  });

  test('R16 (a) since commit A: saysOutsideGit takes exit 128 with the whole line as all git said, and nothing else', () => {
    const none = {}; // an environment with no GIT_DIR
    assert.equal(saysOutsideGit({ status: 128, stderr: `${LINE}\n` }, none), true, 'git\'s answer as it writes it');
    assert.equal(saysOutsideGit({ status: 128, stderr: LINE }, none), true, 'and with its line break taken off (the snapshot\'s call)');
    assert.equal(saysOutsideGit({ status: 128, stderr: Buffer.from(`${LINE}\n`) }, none), true, 'as bytes');
    const not = {
      'another exit': { status: 1, stderr: `${LINE}\n` },
      'a signal': { status: null, signal: 'SIGKILL', stderr: `${LINE}\n` },
      'the phrase in a quoted path': { status: 128, stderr: `fatal: not a git repository: '/x/${PHRASE}'\n` },
      'the phrase alone': { status: 128, stderr: `${PHRASE}\n` },
      'the line in other case': { status: 128, stderr: `${LINE.toUpperCase()}\n` },
      'the line with more after it on the line': { status: 128, stderr: `${LINE}'\n` },
      'the line after another line': { status: 128, stderr: `fatal: not a git repository: '/x\n${LINE}\n` },
      'the line before another line': { status: 128, stderr: `${LINE}\nfatal: something else\n` },
      'the line indented': { status: 128, stderr: ` ${LINE}\n` },
      'git\'s other discovery answer (a filesystem boundary)': { status: 128, stderr: 'fatal: not a git repository (or any parent up to mount point /mnt)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n' },
      'nothing': { status: 128, stderr: '' },
    };
    for (const [what, r] of Object.entries(not)) assert.equal(saysOutsideGit(r, none), false, `${what} read as outside git`);
    for (const GIT_DIR of ['/somewhere', '.git', '']) assert.equal(saysOutsideGit({ status: 128, stderr: `${LINE}\n` }, { GIT_DIR }), false, `the whole line with GIT_DIR=${JSON.stringify(GIT_DIR)} read as outside git`);
    withGitDir('/somewhere', () => assert.equal(saysOutsideGit({ status: 128, stderr: `${LINE}\n` }), false, 'the environment asked is this process\'s, which wl\'s git calls run with'));
  });

  test('R16 (a) control: outside any repository git says exactly that line and nothing more (the git on PATH here), findLedger answers <cwd>/.agent-ledger and the snapshot is "outside git"', () => {
    const plain = tmpDir('wl-r55-outside-');
    for (const args of [undefined, ['rev-parse', '--show-toplevel']]) {
      const r = askGit(plain, {}, args);
      assert.deepEqual([r.status, r.stdout, r.stderr], [128, '', `${LINE}\n`], 'git\'s own answer from looking, byte for byte');
    }
    assert.deepEqual(findLedger(plain, ENV), { dir: path.join(plain, '.agent-ledger') });
    const cur = gitTree(plain, { exclude: [] });
    assert.deepEqual([cur.tree, cur.error], [null, undefined]);
    assert.equal(consequentialState(gatePackage(null), cur).error, 'not a git checkout');
  });

  test('R16 (a) control: GIT_DIR set to a repository that is there: git answers, and the ledger is that repository\'s', () => {
    const repo = gitRepo('wl-r55-gitdir-ok-');
    const elsewhere = tmpDir('wl-r55-gitdir-from-');
    const dotGit = path.join(repo, '.git');
    withGitDir(dotGit, () => assert.deepEqual(findLedger(elsewhere, ENV), { dir: path.join(dotGit, 'agent-ledger') }));
  });
});

// ====================================================================================
// WP-15/R16 (b). a failed lookup holds the Stop every time, whatever stop_hook_active says
// ====================================================================================

/** A repository with a ledger holding open work of a session, and a state folder of its own for the guard's count. */
function repoWithWork() {
  const repo = gitRepo('wl-r55-stop-');
  const session = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    touchSession(L, ctxOf(session), { attended: true, cwd: repo });
    newPackage(L, ctxOf(session), { title: 'work here' });
    addReq(L, ctxOf(session), 'WP-1', { text: 'open' });
  });
  return { dir: repo, session, p, state: path.join(tmpDir('wl-r55-state-'), 'wl') };
}
/** A folder outside any repository, with no ledger, and a state folder of its own. */
const plainNoLedger = () => ({ dir: tmpDir('wl-r55-plain-'), session: sessionId(), p: null, state: path.join(tmpDir('wl-r55-state-'), 'wl') });
const hookEnv = (f, env) => ({ CLAUDE_CODE_SESSION_ID: f.session, ...HOST, WL_STATE_DIR: f.state, ...env });
/** `wl hook stop` itself, as the guard runs it. */
const hook = (f, extra = {}, env = {}) => runWl(['hook', 'stop'], { cwd: f.dir, env: hookEnv(f, env), input: JSON.stringify(stopInput(f.session, f.dir, extra)) });
/** The Stop as the host runs it: bin/wl-stop-guard, the hook's JSON on stdin. What it printed, parsed ({} for nothing). */
function stop(f, extra = {}, env = {}) {
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS };
  const r = spawnSync(process.execPath, [GUARD], { cwd: f.dir, encoding: 'utf8', timeout: 60000, env: { ...base, ...hookEnv(f, env) }, input: JSON.stringify(stopInput(f.session, f.dir, extra)) });
  assert.equal(r.status, 0, `the guard always exits 0: ${r.error?.message ?? r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}
const ACTIVE = { stop_hook_active: true };
const NO_GIT = () => ({ PATH: noGit() });

describe('WP-15/R16 (b) a Stop whose ledger lookup failed does not answer, every time, whatever stop_hook_active says; the guard holds each turn once by that flag (WP-14/R18), and nothing is written in a project', () => {
  // Round 33's P2: the gate's own block set the flag, and the failed lookup after it was let through.
  // WP-15/R16 held it. A-100 (WP-14/R18) accepts it as the guard's one known limit: the flag can come
  // from an earlier block in the same turn. This pins the limit, and that the next turn holds again.
  test('R16 (b) Codex\'s reproduction (P2), now WP-14/R18\'s one known limit: the gate blocks on open work; on the retry (stop_hook_active, from that block) git is missing: the failed lookup is let through at once, visibly, saying the turn was not checked and why; the next turn\'s first failed lookup is held', () => {
    const f = repoWithWork();
    const first = stop(f);
    assert.equal(first.decision, 'block', 'the fixture: the gate\'s own block, on the open work');
    assert.doesNotMatch(first.reason, /git could not say/);
    const retry = stop(f, ACTIVE, NO_GIT());
    assert.equal(retry.decision, undefined, `the known limit: the failed lookup after the gate's own block is let through at once: ${JSON.stringify(retry)}`);
    assert.match(retry.systemMessage, /git could not say/, 'saying why');
    assert.match(retry.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.match(retry.systemMessage, /not checked/);
    const next = stop(f, {}, NO_GIT());
    assert.equal(next.decision, 'block', `the next turn's first failed lookup was let through: ${JSON.stringify(next)}`);
    assert.match(next.reason, /git could not say/);
    assert.match(next.reason, /not checked/);
  });

  test('R16 (b) the same where there is no ledger at all (a folder outside any repository, git missing): with the flag already set on the first Stop, let through at once, visibly (the same limit); with it unset, held', () => {
    const f = plainNoLedger();
    const r = stop(f, ACTIVE, NO_GIT());
    assert.equal(r.decision, undefined, JSON.stringify(r));
    assert.match(r.systemMessage, /git could not say/);
    assert.match(r.systemMessage, /not checked/);
    const held = stop(f, {}, NO_GIT());
    assert.equal(held.decision, 'block', `the first failed lookup of a turn was let through: ${JSON.stringify(held)}`);
    assert.match(held.reason, /git could not say/);
    assert.ok(!exists(path.join(f.dir, '.agent-ledger')));
  });

  test('R16 (b) the hook itself does not answer for a turn it could not check, with the flag or without: a non-zero exit with why on stderr and nothing on stdout, which the guard blocks and counts', () => {
    for (const extra of [{}, ACTIVE]) {
      const f = repoWithWork();
      const was = holding(f.p.dir);
      const r = hook(f, extra, NO_GIT());
      assert.notEqual(r.code, 0, `stop_hook_active ${!!extra.stop_hook_active}: the hook answered (${r.stdout.trim()}), so the guard hands that on and counts nothing`);
      assert.equal(r.stdout, '');
      assert.match(r.stderr.split('\n')[0], /git could not say/, 'the first line, which the guard\'s reason carries');
      assert.deepEqual(holding(f.p.dir), was, 'the failed lookup wrote beside the ledger');
    }
  });

  test('R16 (b) a git that never recovers: each turn\'s first failed Stop is held and the next let through (one hold per turn, by stop_hook_active: WP-14/R18), saying the turn was not checked and why; nothing is written in the project or in wl\'s state folder', () => {
    const f = repoWithWork();
    const env = NO_GIT();
    const was = holding(f.dir);
    const outs = [stop(f, {}, env), stop(f, ACTIVE, env), stop(f, {}, env), stop(f, ACTIVE, env)];
    assert.deepEqual(outs.map((o) => o.decision ?? 'let through'), ['block', 'let through', 'block', 'let through'], JSON.stringify(outs).slice(0, 900));
    for (const o of [outs[0], outs[2]]) {
      assert.match(o.reason, /git could not say/);
      assert.match(o.reason, /not checked/);
    }
    for (const o of [outs[1], outs[3]]) {
      assert.match(o.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
      assert.match(o.systemMessage, /not checked/, 'the owner is told the turn was not checked');
      assert.match(o.systemMessage, /git could not say/, 'and why');
    }
    assert.ok(!exists(f.state), 'something was written in wl\'s state folder');
    assert.deepEqual(holding(f.dir), was, 'something was written in the project (the ledger\'s folder included)');
  });

  test('R16 (b) git answers again after a hold: the gate\'s own answer is handed on, and a later failure is held as the first of its turn (no count carries over since WP-14/R18)', () => {
    const f = repoWithWork();
    const env = NO_GIT();
    assert.deepEqual([stop(f, {}, env), stop(f, ACTIVE, env)].map((o) => o.decision ?? 'let through'), ['block', 'let through']);
    const back = stop(f, ACTIVE);
    assert.equal(back.decision, 'block', 'the gate\'s own block, on the open work');
    assert.doesNotMatch(back.reason, /git could not say|could not run/);
    assert.equal(stop(f, {}, env).decision, 'block');
    assert.ok(!exists(path.join(f.state, OLD_COUNTS)));
  });

  test('R16 (b) control: the first failed lookup without the flag is held (as it was), saying why', () => {
    const f = plainNoLedger();
    const r = stop(f, {}, NO_GIT());
    assert.equal(r.decision, 'block');
    assert.match(r.reason, /git could not say/);
  });

  test('R16 (b) control: with git working the guard hands on the gate\'s own answer, byte for byte, and keeps no count', () => {
    const f = repoWithWork();
    const viaGuard = stop(f);
    assert.equal(viaGuard.decision, 'block');
    assert.deepEqual(viaGuard, said(hook(f)), 'the same Stop, run without the guard');
    assert.ok(!exists(path.join(f.state, OLD_COUNTS)));
  });

  test('R16 (b) control: a ledger that was found and is busy (another writer holds it) is counted beside it, as it was: held once, and an unchanged hold is let through on the repeat', () => {
    const f = repoWithWork();
    const free = holdLedgerLock(f.p.dir);
    try {
      const busy = (extra) => JSON.parse(onShortBudget((env) => ({ stdout: JSON.stringify(stop(f, extra, env)), stderr: '' })).stdout);
      const first = busy({});
      assert.equal(first.decision, 'block', JSON.stringify(first));
      assert.match(first.reason, /ledger busy/);
      const outs = [];
      for (let i = 0; i < 4 && (outs.at(-1)?.decision ?? 'block') === 'block'; i++) outs.push(busy(ACTIVE));
      assert.equal(outs.at(-1).decision, undefined, `a busy ledger is still let through by its own count: ${JSON.stringify(outs).slice(0, 600)}`);
      assert.match(outs.at(-1).systemMessage, /ledger busy/);
      assert.ok(!exists(path.join(f.state, OLD_COUNTS)), 'the hook answered each time, so the guard counted nothing');
    } finally { free(); }
  });
});

// ====================================================================================
// WP-15/R16 (c). the walk outside git uses a ceiling entry only as git does
// ====================================================================================

// Each form is an entry made from a folder `d` (a real path, three levels above nothing special).
// `first`: the entry stands before any empty entry (git follows its links: real_pathdup); `later`:
// after an empty entry (git takes it as written, less one trailing slash). What git does with each
// is asked of the real git in a repository; the walk outside git must do the same in a plain folder.
const FORMS = {
  'the folder': (d) => d,
  'one trailing slash': (d) => `${d}/`,
  'two trailing slashes': (d) => `${d}//`,
  'three trailing slashes': (d) => `${d}///`,
  'a trailing /.': (d) => `${d}/.`,
  'a doubled slash inside': (d) => `${path.dirname(d)}//${path.basename(d)}`,
  'a doubled slash inside and one trailing slash': (d) => `${path.dirname(d)}//${path.basename(d)}/`,
  'a /./ inside': (d) => `${path.dirname(d)}/./${path.basename(d)}`,
  'a child and ..': (d) => `${d}/a/..`,
};
/** GIT_CEILING_DIRECTORIES with `entry` before any empty entry, or after one. */
const ceilingWith = (entry, later) => [CEILING, ...(later ? [''] : []), entry].join(path.delimiter);
/** Whether git, asked in <repo>/a/b with the ceiling, finds the repository above (true) or stops below it (false). */
function gitFinds(repo, ceiling) {
  const r = askGit(path.join(repo, 'a', 'b'), { GIT_CEILING_DIRECTORIES: ceiling }, ['rev-parse', '--show-toplevel']);
  if (r.status === 0) { assert.equal(r.stdout.trim(), repo); return true; }
  assert.deepEqual([r.status, r.stderr], [128, `${LINE}\n`], 'git stopped at the ceiling: its answer from looking');
  return false;
}
/** A repository and a plain folder with its own ledger, each with a/b in it. */
function pair() {
  const repo = gitRepo('wl-r55-ceil-repo-');
  const { dir, own } = plainWithLedger('wl-r55-ceil-plain-');
  for (const d of [repo, dir]) fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true });
  return { repo, dir, own, sub: path.join(dir, 'a', 'b') };
}
// what git 2.55 does with each, pinned so a git that differs is seen as that, not as a wl bug
const GIT_IGNORES_LATER = ['two trailing slashes', 'three trailing slashes', 'a trailing /.', 'a doubled slash inside', 'a doubled slash inside and one trailing slash', 'a /./ inside', 'a child and ..'];
// the forms the walk got wrong before the change: every trailing slash was stripped from a later entry
const WAS_WRONG = ['two trailing slashes', 'three trailing slashes'];

describe('WP-15/R16 (c) the walk outside git uses a GIT_CEILING_DIRECTORIES entry only as git does: an entry git ignores (one after an empty entry with more than one trailing slash, or not written as the folder\'s own path) is ignored', () => {
  test('R16 (c) Codex\'s reproduction (P2): GIT_CEILING_DIRECTORIES=":$repo//", a relative WL_LEDGER_DIR=docs, from $repo/lib: git finds the checkout, and findLedger finds $repo/docs, not a new lib/docs', () => {
    const repo = gitRepo('wl-r55-ceil-codex-');
    for (const d of ['lib', 'docs']) fs.mkdirSync(path.join(repo, d));
    const lib = path.join(repo, 'lib');
    const ceiling = `${path.delimiter}${repo}//`;
    assert.equal(askGit(lib, { GIT_CEILING_DIRECTORIES: ceiling }, ['rev-parse', '--show-toplevel']).stdout.trim(), repo, 'the fixture: git ignores the entry and finds the checkout');
    assert.deepEqual(findLedger(lib, { GIT_CEILING_DIRECTORIES: ceiling, WL_LEDGER_DIR: 'docs' }), { dir: path.join(repo, 'docs') }, 'the walk stopped at a ceiling git ignores');
  });

  test('R16 (c) the same for the walk for an existing .agent-ledger outside git: an entry "<dir>//" after an empty one is no ceiling, so the folder\'s own ledger above is used', () => {
    const { dir, own, sub } = pair();
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(`${dir}//`, true) }), { dir: own }, 'the walk stopped below the ledger, and would make a new one in a/b');
  });

  for (const [name, form] of Object.entries(FORMS)) {
    for (const later of [false, true]) {
      const ignored = later && GIT_IGNORES_LATER.includes(name);
      const control = !(later && WAS_WRONG.includes(name));
      test(`R16 (c)${control ? ' control' : ''}: ${name}, ${later ? 'after an empty entry (as written)' : 'before any empty entry (links followed)'}: git ${ignored ? 'ignores it' : 'stops at it'}, and so does the walk`, () => {
        const { repo, dir, own, sub } = pair();
        const finds = gitFinds(repo, ceilingWith(form(repo), later));
        assert.equal(finds, ignored, 'the git on PATH takes this entry otherwise than git 2.55 does');
        const got = findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(form(dir), later) });
        assert.deepEqual(got, { dir: finds ? own : path.join(sub, '.agent-ledger') }, finds ? 'the walk stopped at an entry git ignores' : 'the walk went above an entry git stops at');
      });
    }
  }

  test('R16 (c) control: an entry that names the cwd itself, or a folder below it, stops nothing, for git and for the walk', () => {
    const { repo, dir, own, sub } = pair();
    for (const later of [false, true]) {
      for (const below of [['a', 'b'], ['a', 'b', 'c']]) {
        assert.equal(gitFinds(repo, ceilingWith(path.join(repo, ...below), later)), true);
        assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(path.join(dir, ...below), later) }), { dir: own });
      }
    }
  });
});
