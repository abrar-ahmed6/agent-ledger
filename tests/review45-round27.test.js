// Review round 27 (Codex 0.171.0-alpha.13, 3 Dec), tests first.
//
// WP-10/R31, on SubagentStop (WP-10/R30):
// - P2: a worktree the meta file names whose directory is gone (statSync says ENOENT) came back as
//   the same null as a lookup that found nothing, so the fallback went on to the transcript's last
//   cwd and the hook's cwd. Where one of those named another dirty linked worktree, the subagent
//   was held for that checkout's files. When the meta file names the subagent's worktree, the meta
//   file decides: a named directory that is gone is no worktree, and wl never falls back. The
//   fallback applies only when no meta file names a worktree.
//
// WP-14/R9, on the newer-format refusal (WP-14/R8): four writes the one rule still let through.
// - P2 (a): the reader's remembered answer was checked against ledger.json and the next revision
//   only. Where it had rolled forward to a revision file, that file replaced at the same path by a
//   newer format went unseen: SubagentStop held, and wrote the hold and its metric line.
// - P2 (b): SubagentStop confirmed the format once, then read holds/subagents.json. A newer format
//   published during that read went unseen by the hold's write.
// - P2 (c): lock recovery wrote "[lock] broke a stale lock" to errors.log before the full read,
//   which then refused the ledger (a newer format the header does not show).
// - P2 (d): the Stop on a newer-format ledger, let through by the repeat guard, wrote
//   holds/yields.json (the next session start imports it into the ledger), beside its repeat count.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { git, gitRepo, holdLedgerLock, hostTranscript, runWl, tmpDir, onShortBudget } from './helpers.js';
import { ledgerPaths, readLedger, readMetrics, resolveLedgerDir, LEDGER_VERSION } from '../lib/store.js';

const S = '45454545-dddd-4ddd-8ddd-000000000045';
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998245' };

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r45-sub-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = (event, obj, { env = {} } = {}) => runWl(['hook', event], { cwd: repo, env: { ...ENV, ...env }, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, hook, holdsFile: path.join(p.dir, 'holds', 'subagents.json'), metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
let n = 0;
/** A linked worktree of `h`'s repository, on a branch of its own. */
function linkedWorktree(h, name) {
  const wt = path.join(tmpDir('wl-r45-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `${name}-${++n}`, wt);
  return wt;
}
/**
 * A subagent of `h` with a linked worktree of its own, the hook's cwd its parent's checkout.
 * `meta`: its meta file's content (a function of the worktree), or undefined for none.
 * `cwds`: where each transcript line says the subagent is ('parent', 'worktree', or a path).
 */
function subagent(h, { meta, cwds = ['parent'] } = {}) {
  const id = `c45${String(++n).padStart(13, '0')}`;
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
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('WP-10/R31: when the meta file names the subagent\'s worktree, the meta file decides: a named directory that is gone is no worktree, and nothing falls back', () => {
  /** A subagent whose meta-named worktree was removed, and another linked worktree of the same repository with a file left in it. */
  const goneAndAnother = (cwds) => {
    const h = parent();
    const other = linkedWorktree(h, 'other');
    dirty(other);
    const a = subagent(h, { meta: WITH_WORKTREE, cwds: cwds(other) });
    dirty(a.wt);
    fs.rmSync(a.wt, { recursive: true, force: true });
    assert.equal(statCode(a.wt), 'ENOENT', 'the fixture: the named directory was removed');
    assert.match(git(other, 'status', '--porcelain'), /left\.txt/, 'the fixture: the other worktree has an uncommitted file');
    return { h, a, other };
  };
  /** Two stops in a row go through, no worktree is recorded, and no hold is saved. */
  const holdsNothing = (h, a, stop) => {
    silent(stop());
    silent(stop());
    const lines = h.metrics(a.id);
    assert.deepEqual(lines.map((m) => [m.result, m.worktree_from, m.uncommitted]), [['silent', null, 0], ['silent', null, 0]], JSON.stringify(lines));
    assert.ok(lines.every((m) => !Object.hasOwn(m, 'uncommitted_unknown')), JSON.stringify(lines));
    assert.ok(!fs.existsSync(h.holdsFile), 'a hold was saved for a worktree that is gone');
  };

  test('R31 the reviewers\' reproduction: the meta-named directory is gone, and the transcript\'s last cwd is another dirty linked worktree: nothing is held, and no worktree is recorded', () => {
    const { h, a } = goneAndAnother((other) => ['parent', other]);
    holdsNothing(h, a, () => a.stop());
  });

  test('R31 the same where the hook\'s cwd is that other dirty linked worktree', () => {
    const { h, a, other } = goneAndAnother(() => ['parent']);
    holdsNothing(h, a, () => a.stop({ cwd: other }));
  });

  test('R31 control: with no meta file, the transcript\'s last cwd still finds the subagent\'s own worktree, and holds it once for its file', () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent', 'worktree'] });
    dirty(a.wt);
    const reason = blockedFor(a.stop());
    assert.match(reason, /left\.txt/, reason);
    assert.ok(reason.includes(fs.realpathSync(a.wt)), reason);
    assert.ok(Object.hasOwn(JSON.parse(fs.readFileSync(h.holdsFile, 'utf8')), a.id));
    // once: the second stop in a row goes through
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'transcript', 1], ['yield', 'transcript', 1]]);
  });

  test('R31 control: WP-10/R30 stands: a meta-named directory that answers EACCES is unknown, and holds once', { skip: isRoot ? 'root can look into any folder' : false }, () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    dirty(a.wt);
    const above = path.dirname(a.wt);
    fs.chmodSync(above, 0o000);
    try {
      assert.equal(statCode(a.wt), 'EACCES', 'the fixture: the named directory can\'t be looked at');
      const reason = blockedFor(a.stop());
      assert.match(reason, /couldn't check/, reason);
      assert.match(reason, /EACCES/, reason);
      assert.doesNotMatch(reason, /left\.txt/, 'the reason names a file wl never saw');
      silent(a.stop());
    } finally { fs.chmodSync(above, 0o700); }
    const lines = h.metrics(a.id);
    assert.deepEqual(lines.map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', null, null], ['yield', null, null]], JSON.stringify(lines));
    assert.match(lines[0].uncommitted_unknown, /EACCES/);
  });
});

// ====================================================================================
// WP-14/R9. four writes on a ledger the reader resolves as a newer format
// ====================================================================================

const NEXT = LEDGER_VERSION + 1;
const SAYS_NEWER = `this ledger is format ${NEXT}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;
const HEADER = /^(\{\s*"version"\s*:\s*)(\d+)(\s*,\s*"rev"\s*:\s*)(\d+)/;
const headOf = (file) => { const L = JSON.parse(fs.readFileSync(file, 'utf8')); return { version: L.version, rev: L.rev }; };
const revFileOf = (p, rev) => path.join(p.backups, `ledger.${String(rev).padStart(9, '0')}.json`);
/** A ledger file's text with another format and revision in its header: what a wl one format ahead would publish. */
const stamped = (raw, version, rev) => {
  assert.match(raw, HEADER, 'the fixture: the file starts with wl\'s header');
  return raw.replace(HEADER, `$1${version}$3${rev}`);
};
const refusedByReader = (p, what) => assert.throws(() => readLedger(p), (e) => e.code === 'WL_NEWER_FORMAT', `the fixture: the reader refuses ${what}`);
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` is the real one after `body` (lines of sh) ran. For the body: $sub is "status" for git status; $here is the directory git was started in. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r45-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nsub=\nfor a in "$@"; do\n  if [ "$a" = status ]; then sub=status; fi\ndone\nhere=$(pwd -P)\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** The stop was answered as on a newer-format ledger: said so, nobody held. */
const saidNewer = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /"decision"/, `the subagent was held on a ledger this wl refuses: ${r.stdout}`);
  assert.ok(r.stdout.includes(SAYS_NEWER), `the hook does not say the ledger is newer: ${r.stdout}`);
};

describe('WP-14/R9: no hook writes beside a ledger the reader resolves as a newer format: the four writes round 27 found', () => {
  test(`R9 (a) the reviewers' reproduction: the reader rolled forward to a revision file, and that file is replaced with format ${NEXT} during git status: the subagent is not held, and holds/ and metrics.jsonl are not written`, () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent', 'worktree'] }); // no meta file: the parent's checkout is read from the ledger before git status
    dirty(a.wt);
    // ledger.json at revision N, and revision N+1 published beside it (a commit that died before its copy)
    const was = headOf(h.p.file);
    const mine = fs.readFileSync(h.p.file);
    assert.equal(h.hook('session-start', { hook_event_name: 'SessionStart', source: 'resume' }).code, 0);
    const next = revFileOf(h.p, was.rev + 1);
    assert.deepEqual(headOf(next), { version: LEDGER_VERSION - 1, rev: was.rev + 1 }, 'the fixture: a commit published the next revision');
    fs.writeFileSync(h.p.file, mine);
    assert.deepEqual(headOf(h.p.file), was);
    assert.equal(readLedger(h.p).rev, was.rev + 1, 'the fixture: the reader rolls forward to the revision file');
    assert.ok(!fs.existsSync(revFileOf(h.p, was.rev + 2)));
    // during the hook's git status, that revision file is replaced, at its path, by format 4
    const stage = tmpDir('wl-r45-stage-');
    fs.writeFileSync(path.join(stage, 'rev'), stamped(fs.readFileSync(next, 'utf8'), NEXT, was.rev + 1));
    const tmp = path.join(h.p.dir, 'r45.tmp');
    const landed = path.join(stage, 'landed');
    const gitDir = gitThat([
      `if [ "$sub" = status ] && [ "$here" = "${fs.realpathSync(a.wt)}" ] && [ ! -e "${landed}" ]; then`,
      `  cp "${path.join(stage, 'rev')}" "${tmp}" && mv "${tmp}" "${next}"`,
      `  : > "${landed}"`,
      'fi',
    ].join('\n'));
    const had = readMetrics(h.p).length;
    const r = a.stop({ gitDir });
    assert.ok(fs.existsSync(landed), 'the fixture: the revision was replaced during the hook\'s git status');
    assert.deepEqual(headOf(h.p.file), was, 'the fixture: ledger.json was left as it was');
    assert.ok(!fs.existsSync(revFileOf(h.p, was.rev + 2)), 'the fixture: no later revision was published');
    refusedByReader(h.p, 'the revision it rolls forward to');
    saidNewer(r);
    assert.ok(!fs.existsSync(h.holdsFile), 'holds/subagents.json was written');
    assert.equal(readMetrics(h.p).length, had, `a metric line was appended: ${JSON.stringify(readMetrics(h.p).at(-1))}`);
  });

  test(`R9 (b) the reviewers' reproduction: format ${NEXT} is published while SubagentStop reads holds/subagents.json: the subagent is not held, and the holds file and metrics.jsonl are not written`, async () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    dirty(a.wt);
    const was = headOf(h.p.file);
    const next = revFileOf(h.p, was.rev + 1);
    const stage = tmpDir('wl-r45-stage-');
    fs.writeFileSync(path.join(stage, 'main'), stamped(fs.readFileSync(h.p.file, 'utf8'), NEXT, was.rev + 1));
    // holds/subagents.json is a FIFO: the hook's read of it waits for the writer below, which
    // opens it (so the hook is at that read, its format confirmed before), publishes format 4 as a
    // commit does (the revision, then ledger.json, each renamed into place), and only then answers
    fs.mkdirSync(path.dirname(h.holdsFile), { recursive: true, mode: 0o700 });
    assert.equal(spawnSync('mkfifo', [h.holdsFile]).status, 0, 'the fixture: mkfifo');
    const tmp = path.join(h.p.dir, 'r45.tmp');
    const landed = path.join(stage, 'landed');
    const writer = spawn('/bin/sh', ['-c', [
      `exec 3> "${h.holdsFile}"`,
      `cp "${path.join(stage, 'main')}" "${tmp}" && mv "${tmp}" "${next}"`,
      `cp "${path.join(stage, 'main')}" "${tmp}" && mv "${tmp}" "${h.p.file}"`,
      `: > "${landed}"`,
      'printf "{}" >&3',
    ].join('\n')], { stdio: 'ignore' });
    const done = new Promise((resolve) => writer.on('exit', resolve));
    const had = readMetrics(h.p).length;
    let r;
    try {
      r = a.stop();
    } finally {
      const t = setTimeout(() => writer.kill('SIGKILL'), 5000); // a hook that never read the file leaves the writer waiting
      await done;
      clearTimeout(t);
    }
    assert.ok(fs.existsSync(landed), 'the fixture: format 4 was published during the hook\'s read of holds/subagents.json');
    refusedByReader(h.p, 'the ledger as published');
    saidNewer(r);
    assert.ok(fs.lstatSync(h.holdsFile).isFIFO(), 'holds/subagents.json was written');
    assert.equal(readMetrics(h.p).length, had, `a metric line was appended: ${JSON.stringify(readMetrics(h.p).at(-1))}`);
  });

  test(`R9 (c) the reviewers' reproduction: a stale lock on a ledger whose full read is format ${NEXT}: the prompt hook says the ledger is newer, and errors.log is as it was`, () => {
    const h = parent();
    // a second top-level "version", past the first 256 bytes: the header says this wl's format; parsed, the last counts
    const raw = fs.readFileSync(h.p.file, 'utf8');
    const twice = raw.replace(/\n\}\n$/, `,\n  "version": ${NEXT}\n}\n`);
    assert.notEqual(twice, raw, 'the fixture changes the file');
    assert.ok(twice.lastIndexOf('"version"') > 256, 'the fixture: the second version is past the first 256 bytes');
    fs.writeFileSync(h.p.file, twice);
    assert.equal(Number(HEADER.exec(twice)[2]), LEDGER_VERSION - 1, 'the fixture: the header still says this wl\'s format');
    refusedByReader(h.p, 'a format the header does not show');
    // a lock with no readable holder, older than the stale limit
    fs.mkdirSync(h.p.lock, { recursive: true });
    fs.writeFileSync(path.join(h.p.lock, 'owner'), 'dead-writer');
    const old = (Date.now() - 60000) / 1000;
    fs.utimesSync(h.p.lock, old, old);
    const logOf = () => { try { return fs.readFileSync(h.p.errors, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
    const before = logOf();
    const r = h.hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Fix the restart.' });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(SAYS_NEWER), `the hook does not say the ledger is newer: ${r.stdout}`);
    assert.equal(logOf(), before, 'errors.log was written on a ledger this wl refuses');
    assert.equal(fs.readFileSync(h.p.file, 'utf8'), twice, 'ledger.json was written');
  });

  test('R9 (d) the reviewers\' reproduction: on a newer-format ledger, the Stop the repeat guard lets through writes its repeat count only, never holds/yields.json', () => {
    const h = parent();
    const { rev } = headOf(h.p.file);
    fs.writeFileSync(h.p.file, stamped(fs.readFileSync(h.p.file, 'utf8'), NEXT, rev));
    refusedByReader(h.p, 'the ledger');
    const stop = (active) => h.hook('stop', { hook_event_name: 'Stop', stop_hook_active: active });
    const first = stop(false);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).decision, 'block', first.stdout);
    let last = first;
    for (let i = 0; i < 8 && /"decision"/.test(last.stdout); i++) last = stop(true);
    assert.equal(last.code, 0, last.stderr);
    assert.doesNotMatch(last.stdout, /"decision"/, `the repeat guard never let the stop through: ${last.stdout}`);
    assert.ok(JSON.parse(last.stdout).systemMessage.includes(SAYS_NEWER), last.stdout);
    const holds = path.join(h.p.dir, 'holds');
    assert.ok(fs.existsSync(path.join(holds, `${S}.json`)), 'the fixture: the repeat count is kept beside the ledger');
    assert.deepEqual(fs.readdirSync(holds), [`${S}.json`], 'holds/ holds more than the repeat count');
  });

  test('R9 (d) control: on a ledger in this wl\'s own format that is busy, the Stop the repeat guard lets through still writes holds/yields.json, and the next session start shows it', () => {
    const h = parent();
    // the ledger can't be used in time: another wl holds its lock, and the hook budget is short
    // (WP-15/R14: a git that never answers no longer does it. That Stop can't find the ledger, and writes nothing)
    const free = holdLedgerLock(h.p.dir);
    const stop = (active) => onShortBudget((busy) => h.hook('stop', { hook_event_name: 'Stop', stop_hook_active: active }, { env: { ...busy, WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1' } }));
    const first = stop(false);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).decision, 'block', first.stdout);
    assert.match(JSON.parse(first.stdout).reason, /ledger busy/);
    let last = first;
    for (let i = 0; i < 8 && /"decision"/.test(last.stdout); i++) last = stop(true);
    free();
    assert.doesNotMatch(last.stdout, /"decision"/, `the repeat guard never let the stop through: ${last.stdout}`);
    const yields = JSON.parse(fs.readFileSync(path.join(h.p.dir, 'holds', 'yields.json'), 'utf8'));
    assert.deepEqual(yields.map((y) => [y.session, y.items]), [[S, 'its work was not checked (the ledger was busy)']]);
    const next = JSON.parse(h.hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).stdout || '{}');
    assert.match(next.systemMessage ?? '', /its work was not checked \(the ledger was busy\)/);
  });
});
