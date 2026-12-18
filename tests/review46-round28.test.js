// Review round 28 (Codex 0.172.0, and the probes of 0.171.0-alpha.13, 3 Dec), tests first.
//
// WP-10/R32, on SubagentStop (WP-10/R31):
// - P2: a meta file with spawnedWithWorktree true and an empty worktreePath was taken as naming a
//   worktree (any string was), so the meta file decided, found no checkout at "", and the
//   transcript's and the hook's cwd were never asked: a subagent with files left in its linked
//   worktree was let go. A meta file names a worktree only when spawnedWithWorktree is true and
//   worktreePath is a non-empty string; anything else names none, and the fallback applies.
//
// WP-14/R10, on the newer-format refusal (WP-14/R9):
// - P3 (a): update() left the reader's remembered answer in the shape from before R9 (no resolved
//   file, no fingerprint of it), so the first confirmation after every commit read the ledger whole.
// - (a), alpha.13's N1: the remembered answer was checked against the next revision number only.
//   With ledger.json missing, the reader takes the newest revision file, whatever its number: one
//   arriving across a gap (N+2, no N+1) went unseen, and SubagentStop held and wrote its hold.
// - P2 (b): lock recovery logged "[lock] broke a stale lock" when its full read failed (EIO, or
//   JSON this reader can't normalize), though the file's header showed a newer format.
// - P2 (c): a busy Stop the repeat guard let through confirmed the format before its reads only: a
//   newer format published during its read of holds/yields.json went unseen by that file's write.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { git, gitRepo, holdLedgerLock, hostTranscript, runWl, tmpDir, onShortBudget } from './helpers.js';
import { confirmFormat, ledgerPaths, readLatest, readLedger, readMetrics, resolveLedgerDir, revPath, update, LEDGER_VERSION } from '../lib/store.js';

const S = '46464646-dddd-4ddd-8ddd-000000000046';
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998246' };

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r46-sub-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = (event, obj, { env = {} } = {}) => runWl(['hook', event], { cwd: repo, env: { ...ENV, ...env }, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, hook, holdsFile: path.join(p.dir, 'holds', 'subagents.json'), metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
let n = 0;
/** A linked worktree of `h`'s repository, on a branch of its own. */
function linkedWorktree(h, name) {
  const wt = path.join(tmpDir('wl-r46-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `${name}-${++n}`, wt);
  return wt;
}
/**
 * A subagent of `h` with a linked worktree of its own, the hook's cwd its parent's checkout.
 * `meta`: its meta file's content (a function of the worktree), or undefined for none.
 * `cwds`: where each transcript line says the subagent is ('parent', 'worktree', or a path).
 */
function subagent(h, { meta, cwds = ['parent'] } = {}) {
  const id = `c46${String(++n).padStart(13, '0')}`;
  const wt = linkedWorktree(h, `agent-${id}`);
  const where = { parent: h.repo, worktree: wt };
  const dir = path.join(path.dirname(hostTranscript(h.repo, S)), S, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `agent-${id}.jsonl`);
  const line = (cwd, text) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: S, timestamp: new Date().toISOString(), cwd: where[cwd] ?? cwd, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
  fs.writeFileSync(transcript, cwds.map((c, i) => line(c, `step ${i + 1}`)).join(''));
  if (meta) fs.writeFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify(meta(wt)));
  const input = {
    hook_event_name: 'SubagentStop', stop_hook_active: false,
    agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: transcript, last_assistant_message: 'Done.',
  };
  /** One stop, as the host sends it, through bin/wl. `cwd`: the hook's cwd, where it is not the parent's checkout. `gitDir`: a directory put first on PATH. */
  const stop = ({ cwd, gitDir = null } = {}) => h.hook('subagent-stop', { ...input, ...(cwd ? { cwd } : {}) }, { env: gitDir ? { PATH: `${gitDir}${path.delimiter}${process.env.PATH}` } : {} });
  return { id, wt, stop };
}
const WITH_WORKTREE = (wt) => ({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
const dirty = (wt, name = 'left.txt') => fs.writeFileSync(path.join(wt, name), 'x\n');
const blockedFor = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the subagent was let go');
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block', r.stdout);
  return o.reason;
};
const silent = (r) => assert.deepEqual([r.code, r.stdout], [0, ''], `the subagent was held, or the hook said something: ${r.stdout}`);
const statCode = (f) => { try { fs.statSync(f); return null; } catch (e) { return e.code; } };

// ====================================================================================
// WP-10/R32. a meta file that names no worktree leaves the fallback in place
// ====================================================================================

describe('WP-10/R32: a meta file names a worktree only when spawnedWithWorktree is true and worktreePath is a non-empty string; anything else names none, and the transcript and hook-cwd fallback applies', () => {
  /** Held once for the file left in its own worktree, found by `from`; the second stop in a row goes through. */
  const heldOnce = (h, a, stop, from) => {
    const reason = blockedFor(stop());
    assert.match(reason, /left\.txt/, reason);
    assert.ok(reason.includes(fs.realpathSync(a.wt)), reason);
    assert.ok(Object.hasOwn(JSON.parse(fs.readFileSync(h.holdsFile, 'utf8')), a.id));
    silent(stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', from, 1], ['yield', from, 1]]);
  };
  const EMPTY_PATH = () => ({ agentType: 'workflow-subagent', worktreePath: '', spawnedWithWorktree: true });

  test('R32 the reviewers\' reproduction: the meta file says spawnedWithWorktree true with an empty worktreePath, and the transcript\'s last cwd is the subagent\'s dirty linked worktree: held once for its file', () => {
    const h = parent();
    const a = subagent(h, { meta: EMPTY_PATH, cwds: ['parent', 'worktree'] });
    dirty(a.wt);
    heldOnce(h, a, () => a.stop(), 'transcript');
  });

  test('R32 the same where only the hook\'s cwd is that worktree', () => {
    const h = parent();
    const a = subagent(h, { meta: EMPTY_PATH });
    dirty(a.wt);
    heldOnce(h, a, () => a.stop({ cwd: a.wt }), 'cwd');
  });

  for (const [what, meta] of [
    ['no worktreePath at all', () => ({ agentType: 'workflow-subagent', spawnedWithWorktree: true })],
    ['a worktreePath that is null', () => ({ agentType: 'workflow-subagent', worktreePath: null, spawnedWithWorktree: true })],
    ['a worktreePath that is not a string (a number)', () => ({ agentType: 'workflow-subagent', worktreePath: 42, spawnedWithWorktree: true })],
  ]) {
    test(`R32 control: spawnedWithWorktree true with ${what} names no worktree either: the transcript's last cwd finds it, and holds once`, () => {
      const h = parent();
      const a = subagent(h, { meta, cwds: ['parent', 'worktree'] });
      dirty(a.wt);
      heldOnce(h, a, () => a.stop(), 'transcript');
    });
  }

  test('R32 control: WP-10/R31 stands: a meta file that names a directory that is gone decides, and nothing is held for another dirty linked worktree in the transcript', () => {
    const h = parent();
    const other = linkedWorktree(h, 'other');
    dirty(other);
    const a = subagent(h, { meta: WITH_WORKTREE, cwds: ['parent', other] });
    dirty(a.wt);
    fs.rmSync(a.wt, { recursive: true, force: true });
    assert.equal(statCode(a.wt), 'ENOENT', 'the fixture: the named directory was removed');
    assert.match(git(other, 'status', '--porcelain'), /left\.txt/, 'the fixture: the other worktree has an uncommitted file');
    silent(a.stop());
    silent(a.stop());
    const lines = h.metrics(a.id);
    assert.deepEqual(lines.map((m) => [m.result, m.worktree_from, m.uncommitted]), [['silent', null, 0], ['silent', null, 0]], JSON.stringify(lines));
    assert.ok(!fs.existsSync(h.holdsFile), 'a hold was saved for a worktree that is gone');
  });

  test('R32 control: a meta file that names the subagent\'s worktree still decides: held once for its file, found by the meta file, whatever the transcript says', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE, cwds: ['parent'] });
    dirty(a.wt);
    heldOnce(h, a, () => a.stop(), 'meta');
  });
});

// ====================================================================================
// WP-14/R10. the remembered answer, lock recovery's note, and the busy Stop's yield
// ====================================================================================

const NEXT = LEDGER_VERSION + 1;
const SAYS_NEWER = `this ledger is format ${NEXT}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;
const HEADER = /^(\{\s*"version"\s*:\s*)(\d+)(\s*,\s*"rev"\s*:\s*)(\d+)/;
const headOf = (file) => { const L = JSON.parse(fs.readFileSync(file, 'utf8')); return { version: L.version, rev: L.rev }; };
/** A ledger file's first bytes, as wl's own quick look reads them: {version, rev}. */
const headerOf = (file) => { const m = HEADER.exec(fs.readFileSync(file, 'utf8').slice(0, 256)); return m ? { version: Number(m[2]), rev: Number(m[4]) } : null; };
/** A ledger file's text with another format and revision in its header: what a wl one format ahead would publish. */
const stamped = (raw, version, rev) => {
  assert.match(raw, HEADER, 'the fixture: the file starts with wl\'s header');
  return raw.replace(HEADER, `$1${version}$3${rev}`);
};
const isNewer = (e) => e?.code === 'WL_NEWER_FORMAT';
const refusedByReader = (p, what) => assert.throws(() => readLedger(p), isNewer, `the fixture: the reader refuses ${what}`);
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` is the real one after `body` (lines of sh) ran. For the body: $sub is "status" for git status; $here is the directory git was started in. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r46-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nsub=\nfor a in "$@"; do\n  if [ "$a" = status ]; then sub=status; fi\ndone\nhere=$(pwd -P)\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
const logOf = (p) => { try { return fs.readFileSync(p.errors, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

/** A ledger of its own in a temporary folder (no git, no hooks), with `commits` commits made by this process. */
function ledger(commits = 2) {
  const p = ledgerPaths(path.join(tmpDir('wl-r46-led-'), 'ledger'));
  for (let i = 0; i < commits; i++) update(p, (L) => { L.project = `commit ${i + 1}`; });
  return p;
}
/**
 * Run `fn` counting this process's whole-file reads of the ledger (ledger.json and the revision
 * files): what the full reader does, and what a look at a file's first bytes (open, read 256
 * bytes) or a listing of backups/ never does.
 */
function countingFullReads(p, fn) {
  const real = fs.readFileSync;
  const reads = [];
  fs.readFileSync = (f, ...rest) => {
    const got = real(f, ...rest); // a file that is not there (the reader's look for the next revision) is no read
    if (typeof f === 'string' && (f === p.file || path.dirname(f) === p.backups)) reads.push(path.relative(p.dir, f));
    return got;
  };
  try { fn(); } finally { fs.readFileSync = real; }
  return reads;
}

describe('WP-14/R10 (a): the reader\'s remembered answer is kept by a commit in the shape a confirmation can use, and stands only while no revision newer than the one recorded exists', () => {
  test('R10 (a) the reviewers\' reproduction: a commit, then two confirmations with nothing changed, makes no full read of the ledger', () => {
    const p = ledger(1);
    update(p, (L) => { L.project = 'the commit before the confirmations'; });
    const reads = countingFullReads(p, () => { confirmFormat(p); confirmFormat(p); });
    assert.deepEqual(reads, [], 'the ledger was read whole after a commit that changed nothing since');
  });

  test('R10 (a) control: the counter sees a full read: with nothing remembered for this ledger, the first confirmation reads it whole and the second does not', () => {
    const p = ledger(2);
    const other = ledger(1); // the reader's answer is now another ledger's
    readLatest(other);
    const reads = countingFullReads(p, () => { confirmFormat(p); confirmFormat(p); });
    assert.deepEqual(reads, ['ledger.json']);
  });

  test(`R10 (a) control: after a commit, ledger.json replaced by format ${NEXT} is read again and refused`, () => {
    const p = ledger(1);
    update(p, (L) => { L.project = 'the commit before the replacement'; });
    const { rev } = headOf(p.file);
    const tmp = path.join(p.dir, 'r46.tmp');
    fs.writeFileSync(tmp, stamped(fs.readFileSync(p.file, 'utf8'), NEXT, rev));
    fs.renameSync(tmp, p.file);
    assert.throws(() => confirmFormat(p), isNewer);
  });

  test(`R10 (a) control: after a commit, the next revision published in format ${NEXT} is seen and refused`, () => {
    const p = ledger(1);
    update(p, (L) => { L.project = 'the commit before the next revision'; });
    const { rev } = headOf(p.file);
    fs.writeFileSync(revPath(p, rev + 1), stamped(fs.readFileSync(p.file, 'utf8'), NEXT, rev + 1));
    assert.throws(() => confirmFormat(p), isNewer);
  });

  test(`R10 (a) alpha.13's reproduction: with ledger.json missing, a format ${NEXT} revision arriving across a gap (N+2, no N+1) is not covered by the remembered answer: the confirmation refuses it`, () => {
    const p = ledger(2);
    const { rev } = headOf(p.file);
    const raw = fs.readFileSync(p.file, 'utf8');
    fs.rmSync(p.file);
    const snap = readLatest(p); // remembered: resolved from the newest revision file, N
    assert.deepEqual([snap.restored, snap.L.rev, snap.L.version], [true, rev, LEDGER_VERSION - 1], 'the fixture: the reader resolves revision N from backups/');
    confirmFormat(p); // and the answer stands while nothing changed
    fs.writeFileSync(revPath(p, rev + 2), stamped(raw, NEXT, rev + 2));
    assert.ok(!fs.existsSync(revPath(p, rev + 1)), 'the fixture: no revision N+1');
    assert.ok(!fs.existsSync(p.file), 'the fixture: ledger.json is still missing');
    let said = null;
    try { confirmFormat(p); } catch (e) { said = e; }
    refusedByReader(p, 'the newest revision, N+2');
    assert.ok(isNewer(said), `the confirmation let a write through on a ledger the reader refuses (${said?.message ?? 'no refusal'})`);
  });

  test(`R10 (a) the same through SubagentStop: ledger.json missing, and a format ${NEXT} revision N+2 arrives during git status: the subagent is not held, and holds/ and metrics.jsonl are not written`, () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent', 'worktree'] }); // no meta file: the parent's checkout is read from the ledger before git status
    dirty(a.wt);
    const was = headOf(h.p.file);
    const raw = fs.readFileSync(h.p.file, 'utf8');
    assert.deepEqual(headOf(revPath(h.p, was.rev)), was, 'the fixture: revision N is in backups/');
    fs.rmSync(h.p.file);
    assert.equal(readLedger(h.p).rev, was.rev, 'the fixture: the reader resolves revision N from backups/');
    const stage = tmpDir('wl-r46-stage-');
    fs.writeFileSync(path.join(stage, 'rev'), stamped(raw, NEXT, was.rev + 2));
    const tmp = path.join(h.p.dir, 'r46.tmp');
    const landed = path.join(stage, 'landed');
    const gitDir = gitThat([
      `if [ "$sub" = status ] && [ "$here" = "${fs.realpathSync(a.wt)}" ] && [ ! -e "${landed}" ]; then`,
      `  cp "${path.join(stage, 'rev')}" "${tmp}" && mv "${tmp}" "${revPath(h.p, was.rev + 2)}"`,
      `  : > "${landed}"`,
      'fi',
    ].join('\n'));
    const had = readMetrics(h.p).length;
    const r = a.stop({ gitDir });
    assert.ok(fs.existsSync(landed), 'the fixture: revision N+2 arrived during the hook\'s git status');
    assert.ok(!fs.existsSync(h.p.file), 'the fixture: ledger.json is still missing');
    assert.ok(!fs.existsSync(revPath(h.p, was.rev + 1)), 'the fixture: no revision N+1');
    refusedByReader(h.p, 'the newest revision, N+2');
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /"decision"/, `the subagent was held on a ledger this wl refuses: ${r.stdout}`);
    assert.ok(r.stdout.includes(SAYS_NEWER), `the hook does not say the ledger is newer: ${r.stdout}`);
    assert.ok(!fs.existsSync(h.holdsFile), 'holds/subagents.json was written');
    assert.equal(readMetrics(h.p).length, had, `a metric line was appended: ${JSON.stringify(readMetrics(h.p).at(-1))}`);
  });
});

/**
 * One update() on a ledger whose lock has no readable holder and is old, so the update recovers it.
 * The moment the recovery claims the lock's entry, `publish(p)` runs (what a newer wl commits just
 * then), and for `outcome` 'busy' a live holder takes the lock, so this update ends WL_BUSY without
 * it. `eio`: from then on, a whole-file read of ledger.json fails with EIO (its first bytes can
 * still be read). Returns the log before and after, the error the update ended with, and what happened.
 */
function recovery({ outcome, publish = () => {}, eio = false }) {
  const p = ledger(2);
  fs.mkdirSync(p.lock, { recursive: true });
  fs.writeFileSync(path.join(p.lock, 'owner'), 'dead-writer');
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(p.lock, old, old);
  const before = logOf(p);
  const real = { rename: fs.renameSync, read: fs.readFileSync };
  let claimed = false;
  let armed = false;
  let failed = 0;
  fs.renameSync = (from, to) => {
    real.rename(from, to);
    if (claimed || from !== path.join(p.lock, 'owner')) return;
    claimed = true;
    publish(p);
    armed = eio; // only now: the publishing above reads the file it replaces
    if (outcome === 'busy') {
      // a holder that is alive (this process's pid, with no start time recorded: never judged dead)
      const token = 'r46-live-holder';
      fs.writeFileSync(path.join(p.lock, `owner.${token}`), JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
    }
  };
  fs.readFileSync = (f, ...rest) => {
    if (armed && f === p.file) {
      failed++;
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' });
    }
    return real.read(f, ...rest);
  };
  let err = null;
  try { update(p, (L) => { L.project = 'never committed'; }, { waitMs: outcome === 'busy' ? 300 : 5000 }); } catch (e) { err = e; } finally {
    fs.renameSync = real.rename;
    fs.readFileSync = real.read;
  }
  assert.ok(claimed, 'the fixture: the update recovered the stale lock');
  assert.ok(err, 'the fixture: the update did not commit');
  if (outcome === 'busy') assert.equal(err.code, 'WL_BUSY', `the fixture: the update ended busy (${err.message})`);
  return { p, before, after: logOf(p), err, failed };
}
/** Format 4 as a commit publishes it: ledger.json replaced by rename, its header saying so. */
const publishNext = (change = (L) => L) => (p) => {
  const L = JSON.parse(fs.readFileSync(p.file, 'utf8'));
  const { version: _v, rev, ...rest } = L;
  const tmp = path.join(p.dir, 'r46.tmp');
  fs.writeFileSync(tmp, JSON.stringify(change({ version: NEXT, rev: rev + 1, ...rest }), null, 2) + '\n');
  fs.renameSync(tmp, p.file);
};

describe('WP-14/R10 (b): when lock recovery\'s full read fails, the look at the header decides: a newer format drops the note, anything else logs it', () => {
  for (const outcome of ['acquired', 'busy']) {
    test(`R10 (b) the reviewers' reproduction, lock ${outcome}: format ${NEXT} becomes current during the recovery and the full read fails with EIO: errors.log is as it was`, () => {
      const r = recovery({ outcome, publish: publishNext(), eio: true });
      assert.ok(r.failed > 0, 'the fixture: the full read failed with EIO');
      assert.equal(headerOf(r.p.file)?.version, NEXT, `the fixture: the header says format ${NEXT}`);
      assert.equal(r.after, r.before, 'errors.log was written beside a ledger whose header says it is newer');
      // with the lock taken, the update ends with the newer-format refusal, as confirmFormat's look at the header does
      if (outcome === 'acquired') assert.ok(isNewer(r.err), `the update did not end with the newer-format refusal (${r.err.code ?? 'no code'}: ${r.err.message})`);
    });

    test(`R10 (b) the reviewers' second reproduction, lock ${outcome}: format ${NEXT} becomes current as JSON this reader can't normalize (seq: null): errors.log is as it was`, () => {
      const r = recovery({ outcome, publish: publishNext((L) => ({ ...L, seq: null })) });
      assert.equal(headerOf(r.p.file)?.version, NEXT, `the fixture: the header says format ${NEXT}`);
      assert.throws(() => readLatest(r.p, { newer: true }), (e) => !isNewer(e), 'the fixture: the full read fails, and not as a newer format');
      assert.equal(r.after, r.before, 'errors.log was written beside a ledger whose header says it is newer');
      // with the lock taken, the update ends with the newer-format refusal, as confirmFormat's look at the header does
      if (outcome === 'acquired') assert.ok(isNewer(r.err), `the update did not end with the newer-format refusal (${r.err.code ?? 'no code'}: ${r.err.message})`);
    });

    test(`R10 (b) control, lock ${outcome}: the full read fails with EIO on a ledger whose header says this wl's own format: the recovery is logged`, () => {
      const r = recovery({ outcome, eio: true });
      if (outcome === 'acquired') assert.equal(r.err.code, 'EIO', r.err.message);
      assert.ok(r.failed > 0, 'the fixture: the full read failed with EIO');
      assert.equal(headerOf(r.p.file)?.version, LEDGER_VERSION - 1);
      assert.equal(r.before, null);
      assert.match(r.after ?? '', /\[lock\] broke a stale lock \(no holder recorded; holder unknown\)/);
      assert.equal((r.after.match(/\[lock\]/g) ?? []).length, 1, r.after);
    });
  }
});

/**
 * A busy Stop at the point the repeat guard lets it through, timed on its read of holds/yields.json.
 * The ledger can't be used in time (another wl holds its lock, a short hook budget), as in round
 * 27's control (WP-15/R14: a git that never answers no longer does it: that Stop can't find the ledger, keeps no count and leaves no yield). holds/yields.json is a FIFO: only the Stop that is let through reads it, and that
 * read waits for the writer below, which opens it, runs `during` (lines of sh), and then answers
 * with an empty list. Returns the last Stop's result and whether the writer ran.
 */
async function busyStopTimedOnYieldsRead(h, during) {
  const free = holdLedgerLock(h.p.dir);
  const yields = path.join(h.p.dir, 'holds', 'yields.json');
  fs.mkdirSync(path.dirname(yields), { recursive: true, mode: 0o700 });
  assert.equal(spawnSync('mkfifo', [yields]).status, 0, 'the fixture: mkfifo');
  const landed = path.join(tmpDir('wl-r46-stage-'), 'landed');
  const writer = spawn('/bin/sh', ['-c', [`exec 3> "${yields}"`, ...during, `: > "${landed}"`, 'printf "[]" >&3'].join('\n')], { stdio: 'ignore' });
  const done = new Promise((resolve) => writer.on('exit', resolve));
  let last = null;
  try {
    for (let i = 0; i < 10 && !fs.existsSync(landed); i++) {
      last = onShortBudget((busy) => h.hook('stop', { hook_event_name: 'Stop', stop_hook_active: i > 0 }, { env: { ...busy, WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1' } }));
      assert.equal(last.code, 0, last.stderr);
      if (i === 0) assert.match(JSON.parse(last.stdout).reason, /ledger busy/, 'the fixture: the first Stop is held as busy');
    }
  } finally {
    free();
    if (!fs.existsSync(landed)) writer.kill('SIGKILL'); // no Stop ever read the file: the writer is still waiting
    await done;
  }
  assert.ok(fs.existsSync(landed), 'the fixture: a Stop let through by the repeat guard read holds/yields.json');
  return { last, yields };
}

describe('WP-14/R10 (c): a busy Stop confirms the format immediately before it writes holds/yields.json, after its reads', () => {
  test(`R10 (c) the reviewers' reproduction: format ${NEXT} is published while the busy Stop reads holds/yields.json: the file is not written`, async () => {
    const h = parent();
    const was = headOf(h.p.file);
    const stage = tmpDir('wl-r46-stage-');
    fs.writeFileSync(path.join(stage, 'main'), stamped(fs.readFileSync(h.p.file, 'utf8'), NEXT, was.rev + 1));
    const tmp = path.join(h.p.dir, 'r46.tmp');
    // as a commit does: the revision, then ledger.json, each renamed into place
    const { last, yields } = await busyStopTimedOnYieldsRead(h, [
      `cp "${path.join(stage, 'main')}" "${tmp}" && mv "${tmp}" "${revPath(h.p, was.rev + 1)}"`,
      `cp "${path.join(stage, 'main')}" "${tmp}" && mv "${tmp}" "${h.p.file}"`,
    ]);
    refusedByReader(h.p, 'the ledger as published');
    assert.ok(fs.lstatSync(yields).isFIFO(), `holds/yields.json was written beside a ledger this wl refuses: ${fs.lstatSync(yields).isFIFO() ? '' : fs.readFileSync(yields, 'utf8')}`);
    assert.deepEqual(fs.readdirSync(path.dirname(yields)).sort(), [`${S}.json`, 'yields.json'], 'holds/ holds more than the repeat count and the untouched file');
    // the Stop the repeat guard let through is not held, and says the ledger is newer
    assert.doesNotMatch(last.stdout, /"decision"/, `the stop was held: ${last.stdout}`);
    assert.ok(JSON.parse(last.stdout).systemMessage.includes(SAYS_NEWER), last.stdout);
  });

  test('R10 (c) control: the same timing with nothing published: the busy Stop is let through and writes its yield to holds/yields.json', async () => {
    const h = parent();
    const was = headOf(h.p.file);
    const { last, yields } = await busyStopTimedOnYieldsRead(h, []);
    assert.deepEqual(headOf(h.p.file), was, 'the fixture: the ledger is as it was');
    assert.doesNotMatch(last.stdout, /"decision"/, `the repeat guard did not let the stop through: ${last.stdout}`);
    assert.ok(fs.lstatSync(yields).isFile(), 'holds/yields.json was not written');
    assert.deepEqual(JSON.parse(fs.readFileSync(yields, 'utf8')).map((y) => [y.session, y.items]), [[S, 'its work was not checked (the ledger was busy)']]);
  });
});
