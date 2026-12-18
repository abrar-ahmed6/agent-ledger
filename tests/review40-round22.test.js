// Review round 22 (Codex 0.172.0 and 0.171.0-alpha.13, 2 Dec), tests first.
//
// WP-14/R3, on the check runner's version (WP-14/R1):
// (a) Both runs, P2: `wl close --accept-stale` with the owner's words waived a pass from another
//     check runner. judge put a runner mismatch in the bucket of changed code, and close waives that
//     bucket on the owner's word about the change ("even though the README changed"). A pass from
//     another runner, or with none recorded, now has a kind of its own that no waiver covers: it
//     runs again.
// (b) 0.172.0, P2: the version guard's hash missed code on the way from a check's declared terms to
//     its verdict. termsOf hands --min-tests and --expect to the baseline and to the check; with it
//     changed to drop --min-tests the hash still matched runner 2. RUNNER_PARTS
//     (tests/runner-guard.js) now holds every declaration on that way, and two rules keep it so:
//     what a listed part names is listed or named in NOT_RUNNER with why, and what calls the code
//     that runs a check or decides its result is listed. The runner itself does not change, so the
//     number stays 2 and its hash is the wider list's.
// (c) 0.172.0, P1: a wl from before the check runner credits an unversioned pass on a matching tree,
//     and this wl holds it as stale, so with the checkout updated before the installed copy two
//     judges disagreed. The ledger format goes to 3: this wl stamps it on its next write, and the
//     older wl refuses a format newer than its own (WL_NEWER_FORMAT), so its Stop holds and it
//     credits nothing. Run with the real wl of 618dbc7 (the merge before the check runner).
//
// WP-14/R4, on the wakeup line (WP-14/R2), both runs, P3: R2 said "schedule in words" and the line
//     showed the cron expression alone. It keeps each expression and adds the schedule in words
//     where its form is one of five: every N minutes, hourly at :MM, daily at HH:MM, weekly on a day
//     at HH:MM, on a date at HH:MM (the form CronCreate pins a one-shot to). Any other form shows
//     the expression alone: nothing is guessed. Still "in no order", five and then "and N more".
//     A one-shot fires once, so it never reads "every", "hourly", "daily" or "weekly": it is worded
//     by its time alone ("at 09:07", "at :07 past the hour", "on Mon at 09:00"), as is a cron whose
//     flag the host did not send; a step of minutes gets words only for a recurring job.
//
// WP-10/R22, on SubagentStop (WP-10/R18), both runs, P2: the cut of the wait for a report also cut
//     the second look at the transcript, which was the only chance to see a worktree whose cwd
//     reaches the transcript late while the agent's meta file is not there yet. With no meta file,
//     no worktree found and a transcript that could be read, the hook now reads the transcript once
//     more after a bounded wait (300 ms at most, never past the hook's budget), then decides. With a
//     meta file there is no wait, whether or not it names a worktree; with no transcript, none.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, CEILING, HARNESS, STATE_DIR, TEST_TMP, confirmed, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { emptyLedger, ledgerPaths, readLedger, readMetrics, resolveLedgerDir, update, LEDGER_VERSION } from '../lib/store.js';
import { addAsk, addReq, blockReq, newPackage, sortAsk } from '../lib/model.js';
import * as evidence from '../lib/evidence.js';
import { stopGate, notePrompt } from '../lib/gate.js';
import { EVIDENCE_JS, NOT_RUNNER, RUNNER_HASH, RUNNER_PARTS, declared, namedIn, runnerHash } from './runner-guard.js';

const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
const OTHER_RUNNER = /another check runner/;

// ====================================================================================
// WP-14/R3 (a). no waiver covers a pass from another check runner
// ====================================================================================

const SA = 'sess-4040-aaaa';
const ctxA = () => ({ session: SA, pid: 4040, now: Date.now() });

/** A repository and its ledger: WP-1 with R1 (and R2 with `two`), each verified by a pass of its check on the tree the checkout holds. */
function verifiedPackage({ two = false } = {}) {
  const repo = gitRepo('wl-r40-a-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    confirmed(addAsk(L, ctxA(), { text: 'Ship the parser.', source: 'prompt' }).ask);
    newPackage(L, ctxA(), { title: 'Parser', from: ['A-1'] });
    addReq(L, ctxA(), 'WP-1', { text: 'a.txt exists', check: 'test -f a.txt' });
    if (two) addReq(L, ctxA(), 'WP-1', { text: 'the README is there', check: 'test -f README.md' });
  });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  for (const r of two ? ['R1', 'R2'] : ['R1']) assert.equal(evidence.verifyRun(p, ctxA(), r, undefined, { cwd: repo }).verified, true);
  return { repo, p };
}
const pkgOf = (p) => readLedger(p).packages[0];
const reqA = (p, id = 'R1') => pkgOf(p).requirements.find((r) => r.id === id);
/** The pass of `id` as another wl recorded it: by `runner`, or with none (undefined). */
function passBy(p, runner, id = 'R1') {
  update(p, (L) => {
    const ev = L.packages[0].requirements.find((r) => r.id === id).evidence.findLast((e) => e.how === 'tested' && e.satisfied);
    if (runner === undefined) delete ev.run.runner; else ev.run.runner = runner;
    return null;
  });
}
/** The owner's words, confirmed, sorted into WP-1 and said now (after the evidence they are about). */
function ownerSaysA(p, text) {
  update(p, (L) => {
    const { ask } = addAsk(L, ctxA(), { text, source: 'prompt' });
    confirmed(ask);
    sortAsk(L, ctxA(), ask.id, { into: ['WP-1'] });
  });
}
const README_WORDS = 'Close WP-1 even though the README changed.';
const closeAccepting = (repo, p) => evidence.closePackage(p, ctxA(), 'WP-1', { cwd: repo, acceptStale: 'README only', owner: 'Close WP-1 even though the README changed' });
const acceptedLog = (p) => pkgOf(p).log.filter((e) => /accepted stale evidence/.test(e.event));

describe('WP-14/R3 (a): wl close --accept-stale never waives a pass from another check runner', () => {
  for (const [runner, which] of [[undefined, 'no runner recorded (an older wl)'], [1, 'runner 1 (the in-shell probe)'], [8, 'a later runner than this wl\'s']]) {
    test(`R3 the round-22 reproduction, a pass with ${which} on the matching tree: --accept-stale with the owner's words about the README does not close the package`, () => {
      const { repo, p } = verifiedPackage();
      passBy(p, runner);
      assert.equal(reqA(p).evidence.at(-1).run.tree, evidence.gitTree(repo, { exclude: [p.dir] }).tree, 'the pass is on the tree the checkout holds');
      // by default close refuses it (so it did before)
      const plain = evidence.closePackage(p, ctxA(), 'WP-1', { cwd: repo });
      assert.equal(plain.closed, false);
      assert.match(plain.problems.join('\n'), OTHER_RUNNER);
      // and the owner's words about another change waive nothing of it
      ownerSaysA(p, README_WORDS);
      const c = closeAccepting(repo, p);
      assert.equal(c.closed, false, 'the package was closed with no run of the check by this runner');
      const said = c.problems.join('\n');
      assert.match(said, /R1: stale: its check ran under another check runner/);
      assert.match(said, runner === 8 ? /update this copy/ : /run it again/);
      assert.match(said, /--accept-stale (?:covers|is for) changed code, (?:never|not) another check runner/);
      assert.equal(pkgOf(p).state, 'active');
      assert.deepEqual(acceptedLog(p), [], 'nothing was accepted on the owner\'s words');
      assert.match(c.table, /\| R1 \| verified \|.*stale: its check ran under another check runner/);
    });
  }

  test('R3 the way on is the run: after wl verify --run the same package closes, and without --accept-stale', () => {
    const { repo, p } = verifiedPackage();
    passBy(p, undefined);
    ownerSaysA(p, README_WORDS);
    assert.equal(closeAccepting(repo, p).closed, false);
    assert.equal(evidence.verifyRun(p, ctxA(), 'R1', undefined, { cwd: repo }).verified, true);
    assert.equal(reqA(p).evidence.at(-1).run.runner, evidence.CHECK_RUNNER);
    const c = evidence.closePackage(p, ctxA(), 'WP-1', { cwd: repo });
    assert.equal(c.closed, true, c.problems.join('\n'));
  });

  test('R3 changed code and another runner together: the waiver covers the changed code only, and the package closes once the other pass ran again', () => {
    const { repo, p } = verifiedPackage({ two: true });
    passBy(p, undefined, 'R1');
    // and the README changes after both checks: R2's pass is this runner's, on other code
    fs.appendFileSync(path.join(repo, 'README.md'), 'edited after the checks\n');
    ownerSaysA(p, README_WORDS);
    const c = closeAccepting(repo, p);
    assert.equal(c.closed, false);
    const said = c.problems.join('\n');
    assert.match(said, /R1: stale: its check ran under another check runner/);
    assert.doesNotMatch(said, /R2/, 'R2 is stale by the code alone, which the owner\'s words cover');
    assert.deepEqual(acceptedLog(p), [], 'nothing is accepted while the close is refused');
    // R1 runs again, on the code as it is; R2's pass stays on the earlier code, accepted on the owner's words
    assert.equal(evidence.verifyRun(p, ctxA(), 'R1', undefined, { cwd: repo }).verified, true);
    const again = closeAccepting(repo, p);
    assert.equal(again.closed, true, again.problems.join('\n'));
    const log = acceptedLog(p);
    assert.equal(log.length, 1);
    assert.match(log[0].event, /accepted stale evidence on R2: README only/);
  });

  test('R3 control: both kinds are still listed as stale (wl status, the Stop), each for its own reason', () => {
    const { repo, p } = verifiedPackage({ two: true });
    passBy(p, 1, 'R1');
    fs.appendFileSync(path.join(repo, 'README.md'), 'edited after the checks\n');
    const now = evidence.gitTree(repo, { exclude: [p.dir] });
    assert.deepEqual(evidence.staleEvidence(readLedger(p), now).map((x) => x.ref), ['WP-1/R1', 'WP-1/R2']);
    assert.match(evidence.evidenceProblem(reqA(p, 'R1'), now), OTHER_RUNNER);
    assert.match(evidence.evidenceProblem(reqA(p, 'R2'), now), /stale: the code changed since its check ran/);
    // and close names the kind for each: only one of them can be waived
    const c = evidence.closePackage(p, ctxA(), 'WP-1', { cwd: repo });
    assert.equal(c.problems.length, 2, c.problems.join('\n'));
    assert.match(c.problems.find((x) => x.startsWith('R1: ')), /stale: its check ran under another check runner/);
    assert.match(c.problems.find((x) => x.startsWith('R2: ')), /stale: the code changed since its check ran/);
  });

  test('R3 control: changed code alone is still waived by --accept-stale with the owner\'s words', () => {
    const { repo, p } = verifiedPackage();
    fs.appendFileSync(path.join(repo, 'README.md'), 'more\n');
    ownerSaysA(p, README_WORDS);
    const c = closeAccepting(repo, p);
    assert.equal(c.closed, true, c.problems.join('\n'));
    assert.equal(acceptedLog(p).length, 1);
  });
});

// ---------- through wl ----------

const S = '40404040-aaaa-4aaa-8aaa-000000000040';
const PID = '999401';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID };
const BASE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR };
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return r;
};
/** A wl to run: this checkout's, or the copy at `bin` (an older wl's bin/wl). */
function wlAt(bin) {
  const run = (args, { cwd, env = {}, input } = {}) => {
    if (!bin) return runWl(args, { cwd, env, input });
    const r = spawnSync(process.execPath, [bin, ...args], { cwd, input, encoding: 'utf8', env: { ...BASE_ENV, ...env }, timeout: 60000 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.signal };
  };
  return {
    cli: (s, ...args) => run(args, { cwd: s.repo, env: ENV }),
    hook: (s, event, name, patch = {}) => run(['hook', event], {
      cwd: s.repo, env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID },
      input: JSON.stringify({ session_id: S, cwd: s.repo, transcript_path: s.transcript, hook_event_name: name, ...patch }),
    }),
  };
}
const NEW = wlAt(null);
/** A repository with a session started by `by` (a wl: this one, or an older copy). */
function project(by = NEW) {
  const repo = gitRepo('wl-r40-');
  const s = { repo, transcript: hostTranscript(repo, S), p: ledgerPaths(resolveLedgerDir(repo, {})) };
  ok(by.hook(s, 'session-start', 'SessionStart', { source: 'startup' }));
  return s;
}
/** The owner's message as it really arrives: the prompt hook, then the host's typed event. */
function ownerSays(s, text, by = NEW) {
  ok(by.hook(s, 'prompt', 'UserPromptSubmit', { prompt: text }));
  typedEvent(s.transcript, text);
}
/** The Stop, as the host calls it. */
function stop(s, by = NEW, patch = {}) {
  fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: `r40-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  const r = ok(by.hook(s, 'stop', 'Stop', { stop_hook_active: false, background_tasks: [], ...patch }));
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}
const ledgerOf = (s) => JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
const r1 = (L) => L.packages[0].requirements.find((r) => r.id === 'R1');
const passOf = (L) => r1(L).evidence.findLast((e) => e.how === 'tested' && e.satisfied);
/** WP-1/R1, its check red when declared, then the fix lands and the check passes: all by `by`. */
function verifiedBy(s, by = NEW) {
  ownerSays(s, 'A message was lost after the restart. Fix it.', by);
  ok(by.cli(s, 'new', 'Restart', '--from', 'A-1'));
  ok(by.cli(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done'));
  fs.writeFileSync(path.join(s.repo, 'work.done'), 'yes\n');
  git(s.repo, 'add', '.');
  git(s.repo, 'commit', '-q', '-m', 'the fix');
  ok(by.cli(s, 'done', 'R1'));
  ok(by.cli(s, 'verify', 'R1', '--run'));
}

describe('WP-14/R3 (a) through wl: the owner\'s words at wl close', () => {
  test('R3 wl close WP-1 --accept-stale … --owner … is refused for a pass with no runner recorded, and says to run it again', () => {
    const s = project();
    verifiedBy(s);
    update(s.p, (L) => { delete passOf(L).run.runner; return null; }, { op: 'test fixture', actor: S });
    ownerSays(s, 'Close WP-1 even though the README changed.');
    ok(NEW.cli(s, 'sort', 'A-2', '--into', 'WP-1'));
    const r = NEW.cli(s, 'close', 'WP-1', '--accept-stale', 'README only', '--owner', 'Close WP-1 even though the README changed');
    assert.equal(r.code, 1, r.stdout);
    const said = r.stdout + r.stderr;
    assert.match(said, /R1: stale: its check ran under another check runner/);
    assert.match(said, /run it again/);
    assert.equal(ledgerOf(s).packages[0].state, 'active');
    assert.equal(stop(s).decision, 'block', 'the Stop holds it as close does');
    // run again, it closes with no waiver
    ok(NEW.cli(s, 'verify', 'R1', '--run'));
    ok(NEW.cli(s, 'close', 'WP-1'));
    assert.equal(ledgerOf(s).packages[0].state, 'done');
  });
});

// ====================================================================================
// WP-14/R3 (b). the guard covers the whole way from the declared terms to the verdict
// ====================================================================================

// the hash runner 2 had while RUNNER_PARTS stopped short of the terms (round 21)
const ROUND21_HASH = 'b03267df7e404bd433cc3b5f9d2eab0de78bbf0a68aa1e5c4a69f682a60a4dd8';

describe('WP-14/R3 (b): the runner hash covers every declaration from a check\'s declared terms to its verdict', () => {
  const src = fs.readFileSync(EVIDENCE_JS, 'utf8');
  const base = runnerHash(src);
  /** The guard sees `from` → `to` in lib/evidence.js. */
  const seen = (from, to, what) => {
    assert.ok(src.includes(from), `lib/evidence.js no longer has: ${from}`);
    assert.notEqual(runnerHash(src.replace(from, to)), base, `the hash is the same with ${what}`);
  };

  test('R3 the round-22 reproduction: termsOf no longer handing on --min-tests changes the hash', () => {
    seen('const termsOf = (req) => ({ minTests: req.min_tests ?? null, expect: req.expect ?? null });', 'const termsOf = (req) => ({ minTests: null, expect: req.expect ?? null });', 'termsOf dropping --min-tests');
    seen('const termsOf = (req) => ({ minTests: req.min_tests ?? null, expect: req.expect ?? null });', 'const termsOf = (req) => ({ minTests: req.min_tests ?? null, expect: null });', 'termsOf dropping --expect');
  });

  test('R3 so does every other step between the terms and the verdict', () => {
    // the terms on their way into the run
    seen('const r = runCheck(cmd, dir, { timeoutMs, ...terms });', 'const r = runCheck(cmd, dir, { timeoutMs });', 'the snapshot run dropping the terms');
    seen('const terms = !extra && !declare ? termsOf(req) : {};', 'const terms = {};', 'wl verify --run judging the declared check by no terms');
    seen('run = runCheck(cmd, dir, { timeoutMs, ...terms });', 'run = runCheck(cmd, dir, { timeoutMs });', 'the run outside git dropping the terms');
    seen('const terms = termsOf(req);', 'const terms = {};', 'the baseline judged by no terms');
    // the verdict, for a pass and for a baseline
    seen('const failed = runVerdict(run);', "const failed = run.exit === 0 ? '' : 'exit';", 'wl verify --run deciding by the exit alone');
    seen("else if (failed === 'zero') why = zeroWhy(run.tests);", '', 'a run of zero tests no longer refused');
    seen('else if (failed) why = shortfall(run);', '', 'a run short of its terms no longer refused');
    seen('const satisfies = !why;', 'const satisfies = true;', 'every run a pass');
    seen('passed: !runVerdict(run),', 'passed: run.exit === 0,', 'a baseline decided by the exit alone');
    seen("return `the check ran zero tests${empty ? ` (${empty})` : ''}`;", "return '';", 'no reason given for zero tests, which reads as a pass');
    // the terms a baseline records, and whether a baseline is the current check's
    seen('...(terms?.minTests ? { min_tests: terms.minTests } : {}),', '', 'a baseline that does not record its --min-tests');
    seen('if ((b.min_tests ?? null) !== (req.min_tests ?? null) || (b.expect?.pattern ?? null) !== (req.expect ?? null)) return null;', '', 'a baseline judged by other terms counted for these');
    seen("return b.passed ? 'passing' : 'red';", "return 'red';", 'every baseline red');
    seen('if (evidence.baseline !== \'none\') evidence.baseline_runner = runnerOf(baselineOf(rq));', '', 'a pass that does not record its baseline\'s runner');
  });

  test('R3 the additions are listed: the terms, both callers that run the check with them, the baseline\'s record and its reading', () => {
    for (const name of ['termsOf', 'judgedBy', 'baselineFrom', 'recordBaseline', 'runOnSnapshot', 'verifyRun', 'zeroWhy', 'baselineOf', 'baselineKind', 'runnerOf']) {
      assert.ok(RUNNER_PARTS.includes(name), `RUNNER_PARTS does not list ${name}`);
      assert.ok(!Object.hasOwn(NOT_RUNNER, name), `${name} is both listed and named as not part of the runner`);
    }
  });

  test('R3 rule 1: every declaration a listed part names is listed too, or named in NOT_RUNNER with why', () => {
    const all = declared(src);
    const listed = new Set(RUNNER_PARTS);
    const loose = [];
    for (const part of RUNNER_PARTS) {
      for (const name of namedIn(src, part, all)) if (!listed.has(name) && !Object.hasOwn(NOT_RUNNER, name)) loose.push(`${name} (named by ${part})`);
    }
    assert.deepEqual([...new Set(loose)], [], 'on the way to a verdict, and neither hashed nor ruled out');
    for (const [name, why] of Object.entries(NOT_RUNNER)) {
      assert.ok(all.includes(name), `NOT_RUNNER names ${name}, which lib/evidence.js does not declare`);
      assert.ok(!listed.has(name), `${name} is listed and ruled out`);
      assert.ok(typeof why === 'string' && why.length > 10, `NOT_RUNNER.${name} needs its reason`);
    }
  });

  test('R3 rule 2: whatever calls the code that runs a check, hands on its terms or decides its result is listed', () => {
    const all = declared(src);
    const core = ['runCheck', 'runOnSnapshot', 'runVerdict', 'termsOf', 'judgedBy', 'baselineFrom'];
    const callers = all.filter((name) => namedIn(src, name, all).some((n) => core.includes(n)));
    assert.deepEqual(callers.filter((name) => !RUNNER_PARTS.includes(name)), []);
    // the rule finds the two that start a check, so it is looking at something
    for (const name of ['verifyRun', 'recordBaseline']) assert.ok(callers.includes(name), `${name} calls into the runner`);
  });

  test('R3 the runner did not change in round 22 (2 kept its number, with the wider list\'s hash); round 30 made it 3 (WP-14/R13), round 31 made it 4 (WP-15/R13), A-68 made it 5 (WP-15/R14), round 33 made it 6 (WP-15/R16) and round 34 made it 7 (WP-15/R17), whose hash is the list\'s now', () => {
    assert.equal(evidence.CHECK_RUNNER, 7);
    assert.deepEqual(Object.keys(RUNNER_HASH), ['2', '3', '4', '5', '6', '7']);
    assert.notEqual(RUNNER_HASH[2], ROUND21_HASH, 'RUNNER_HASH[2] is still the hash of the list that stopped short of the terms');
    assert.equal(RUNNER_HASH[7], base);
  });

  test('R3 control: the parts the guard had are still in it, and code outside the path is still outside', () => {
    for (const name of ['SHELL', 'RUN_TIMEOUT_MS', 'runCheck', 'runVerdict', 'ranZero', 'shortfall', 'outputFacts', 'expectReader', 'testCounter']) assert.ok(RUNNER_PARTS.includes(name), name);
    assert.equal(runnerHash(`// a comment\n${src}\nexport function somethingElse() {\n  return 1;\n}\n`), base);
    assert.equal(runnerHash(src.replace('const EDITS_KEPT = 50;', 'const EDITS_KEPT = 5;')), base, 'the test-edits flag is shown, and decides nothing');
  });
});

// ====================================================================================
// WP-14/R3 (c). the ledger format is 3: an older wl refuses it
// ====================================================================================

const BEFORE_RUNNER = '618dbc7'; // the merge before WP-14: no check runner, ledger format 2
let oldWl; // {bin} | {skip}
/** The wl of BEFORE_RUNNER: its bin/, lib/ and package.json from git archive (once). */
function olderWl() {
  if (oldWl) return oldWl;
  if (spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${BEFORE_RUNNER}^{commit}`]).status !== 0) {
    return (oldWl = { skip: `this checkout does not hold ${BEFORE_RUNNER} (a shallow clone), so the older wl can't be run` });
  }
  const dir = tmpDir('wl-r40-old-');
  const tar = spawnSync('git', ['-C', ROOT, 'archive', BEFORE_RUNNER, 'bin', 'lib', 'package.json'], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(tar.status, 0, String(tar.stderr));
  assert.equal(spawnSync('tar', ['-x', '-C', dir], { input: tar.stdout }).status, 0);
  return (oldWl = { bin: path.join(dir, 'bin', 'wl') });
}
const HOLDS_R1 = /WP-1\/R1[^·]*(?:stale|not current|runner)/;

describe('WP-14/R3 (c): the ledger format is 3, and a wl from before the check runner refuses it', () => {
  test('R3 this wl writes format 3, and wl version says so beside the check runner', () => {
    assert.equal(LEDGER_VERSION, 4, 'format 3 since the check runner, 4 since block briefs');
    assert.equal(emptyLedger().version, 3, 'no briefed block: still format 3');
    const s = project();
    assert.equal(ledgerOf(s).version, 3);
    // since WP-5/R35 the line starts with this copy's version (package.json's): "wl 0.2.0: check runner …"
    assert.match(ok(NEW.cli(s, 'version')).stdout, /^wl \d+\.\d+\.\d+: check runner 7, ledger format 4, at /);
  });

  test('R3 the rollout window, with the real wl of 618dbc7: its unversioned pass on a matching tree is credited by its own Stop and stale to this wl; after this wl\'s next write its Stop holds, and it credits nothing', (t) => {
    const older = olderWl();
    if (older.skip) { t.skip(older.skip); return; }
    const OLD = wlAt(older.bin);
    // before the update: the ledger, the session and the pass are the older wl's
    const s = project(OLD);
    verifiedBy(s, OLD);
    let L = ledgerOf(s);
    assert.equal(L.version, 2, 'the older wl writes format 2');
    assert.equal(r1(L).state, 'verified');
    assert.equal(passOf(L).run.runner, undefined, 'its pass records no check runner');
    const now = evidence.gitTree(s.repo, { exclude: [s.p.dir] });
    assert.equal(passOf(L).run.tree, now.tree, 'on the tree the checkout holds');
    // control, the two judges of 0.172.0's P1 on that one record: the older Stop credits it, this wl does not
    assert.doesNotMatch(JSON.stringify(stop(s, OLD)), HOLDS_R1, 'the older Stop holds nothing against its own pass');
    assert.match(evidence.evidenceProblem(r1(ledgerOf(s)), now), OTHER_RUNNER);
    // the checkout is updated first: this wl's next write stamps the format
    ok(NEW.cli(s, 'req', 'WP-1', 'The notes are written', '--optional'));
    L = ledgerOf(s);
    assert.equal(L.version, 3, 'this wl upgrades the ledger on its next write');
    assert.equal(passOf(L).run.runner, undefined, 'the pass is as the older wl left it');
    // the installed copy is still the older wl: its Stop holds, and judges nothing
    const held = stop(s, OLD);
    assert.equal(held.decision, 'block', JSON.stringify(held));
    assert.match(held.reason, /this ledger is format 3, newer than this wl \(it knows formats up to 2\)/);
    assert.match(held.reason, /update wl/);
    assert.doesNotMatch(JSON.stringify(held), /WP-1\/R1/, 'it says nothing of the pass, for or against');
    // and it credits nothing: no close, no new pass, no escape proof on that ledger
    const before = fs.readFileSync(s.p.file, 'utf8');
    for (const args of [['close', 'WP-1'], ['verify', 'R1', '--run'], ['done', 'R1']]) {
      const r = OLD.cli(s, ...args);
      assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
      assert.match(r.stderr, /is format v3, written by a newer wl; this wl knows formats up to v2/, args.join(' '));
      // the rollback sentence stays true: an older wl can't write this ledger, so it needs one it wrote
      assert.match(r.stderr, /for a rollback, stop the newer wl's sessions first and restore a ledger this wl wrote/, args.join(' '));
    }
    assert.equal(fs.readFileSync(s.p.file, 'utf8'), before, 'the older wl wrote nothing');
    // its other hooks say why they capture nothing
    const start = ok(OLD.hook(s, 'session-start', 'SessionStart', { source: 'resume' }));
    assert.match(start.stdout, /is format v3/);
    // this wl goes on with the same ledger: the chain holds, the pass is stale once, and runs again
    const st = JSON.parse(ok(NEW.cli(s, 'status', '--json')).stdout);
    assert.ok(!st.tamper?.length, JSON.stringify(st.tamper));
    assert.deepEqual(st.stale.map((x) => x.ref), ['WP-1/R1']);
    assert.match(stop(s).reason, OTHER_RUNNER);
    ok(NEW.cli(s, 'verify', 'R1', '--run'));
    assert.equal(passOf(ledgerOf(s)).run.runner, 7);
    assert.doesNotMatch(JSON.stringify(stop(s, NEW, { stop_hook_active: true })), HOLDS_R1);
  });

  test('R3 the other order, the installed copy updated first: this wl\'s session start stamps the format, and the older wl on PATH can record nothing', (t) => {
    const older = olderWl();
    if (older.skip) { t.skip(older.skip); return; }
    const OLD = wlAt(older.bin);
    const s = project(OLD);
    ownerSays(s, 'Fix the restart.', OLD);
    assert.equal(ledgerOf(s).version, 2);
    ok(NEW.hook(s, 'session-start', 'SessionStart', { source: 'resume' }));
    assert.equal(ledgerOf(s).version, 3);
    const r = OLD.cli(s, 'new', 'Restart', '--from', 'A-1');
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /written by a newer wl/);
    assert.match(r.stderr, /Use the newer wl/);
  });

});

// ====================================================================================
// WP-14/R4. the wakeup line: the expression, and the schedule in words where its form is common
// ====================================================================================

const S2 = '40404040-cccc-4ccc-8ccc-000000000040';
/** The allow note's wakeup line for a session that leaves blocked work at `now` with `crons` listed. */
function lineAt(now, crons) {
  const L = emptyLedger();
  L.sessions[S2] = { pid: 640 };
  const c = (ms) => ({ session: S2, pid: 640, now: ms });
  notePrompt(L, c(now - 3 * 60000));
  newPackage(L, c(now - 2 * 60000), { title: 'Crons' });
  addReq(L, c(now - 2 * 60000), 'WP-1', { text: 'part 1' });
  blockReq(L, c(now - 60000), 'R1', 'the build machine is down', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const d = stopGate(L, c(now), { backgroundTasks: [], sessionCrons: crons });
  assert.equal(d.action, 'allow');
  return d.systemMessage.split(' · ').filter((part) => /wakeup/.test(part)).join(' · ');
}
// local time: Wednesday 2 December 2026
const local = (h, m = 0) => new Date(2026, 11, 2, h, m, 0).getTime();
const loop = (id, schedule) => ({ id, schedule, recurring: true, prompt: `the ${id} run` });
const once = (id, schedule) => ({ id, schedule, recurring: false, prompt: `the ${id} reminder` });
/** One cron's entry in the line, without its id. */
const entry = (cron) => {
  const line = lineAt(local(9), [{ ...cron, id: 'aaaa0001' }]);
  assert.ok(line.startsWith('wakeup scheduled: aaaa0001 '), line);
  return line.slice('wakeup scheduled: aaaa0001 '.length);
};
const ORDER_WORDS = /\b(?:next|first|then|before|after|soonest|earliest|upcoming|following)\b/i;

describe('WP-14/R4: the wakeup line gives the schedule in words where its form is common, and keeps the expression', () => {
  test('R4 */N * * * * is every N minutes', () => {
    assert.equal(entry(loop('x', '*/5 * * * *')), '"*/5 * * * *" every 5 minutes (recurring)');
    assert.equal(entry(loop('x', '*/15 * * * *')), '"*/15 * * * *" every 15 minutes (recurring)');
    assert.equal(entry(loop('x', '*/30 * * * *')), '"*/30 * * * *" every 30 minutes (recurring)');
    assert.equal(entry(loop('x', '*/1 * * * *')), '"*/1 * * * *" every minute (recurring)');
  });

  test('R4 M * * * * is hourly at :MM', () => {
    assert.equal(entry(loop('x', '7 * * * *')), '"7 * * * *" hourly at :07 (recurring)');
    assert.equal(entry(loop('x', '0 * * * *')), '"0 * * * *" hourly at :00 (recurring)');
    assert.equal(entry(loop('x', '59 * * * *')), '"59 * * * *" hourly at :59 (recurring)');
  });

  test('R4 M H * * * is daily at HH:MM', () => {
    assert.equal(entry(loop('x', '0 9 * * *')), '"0 9 * * *" daily at 09:00 (recurring)');
    assert.equal(entry(loop('x', '30 22 * * *')), '"30 22 * * *" daily at 22:30 (recurring)');
    assert.equal(entry(loop('x', '0 0 * * *')), '"0 0 * * *" daily at 00:00 (recurring)');
    assert.equal(entry(loop('x', '59 23 * * *')), '"59 23 * * *" daily at 23:59 (recurring)');
    assert.equal(entry(loop('x', '07 09 * * *')), '"07 09 * * *" daily at 09:07 (recurring)', 'two digits, as cron reads them');
  });

  test('R4 M H * * D is weekly on that day at HH:MM', () => {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    days.forEach((day, d) => assert.equal(entry(loop('x', `0 9 * * ${d}`)), `"0 9 * * ${d}" weekly on ${day} at 09:00 (recurring)`));
    assert.equal(entry(loop('x', '45 17 * * 5')), '"45 17 * * 5" weekly on Fri at 17:45 (recurring)');
  });

  test('R4 M H D Mo * is a date, the form CronCreate pins a one-shot to: "on 2 Dec at 21:41"', () => {
    assert.equal(entry(once('x', '41 21 2 12 *')), '"41 21 2 12 *" on 2 Dec at 21:41 (one-shot)');
    assert.equal(entry(once('x', '30 14 3 12 *')), '"30 14 3 12 *" on 3 Dec at 14:30 (one-shot)');
    assert.equal(entry(once('x', '0 0 1 1 *')), '"0 0 1 1 *" on 1 Jan at 00:00 (one-shot)');
    assert.equal(entry(once('x', '5 6 29 2 *')), '"5 6 29 2 *" on 29 Feb at 06:05 (one-shot)');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    months.forEach((mon, i) => assert.equal(entry(once('x', `0 12 15 ${i + 1} *`)), `"0 12 15 ${i + 1} *" on 15 ${mon} at 12:00 (one-shot)`));
  });

  test('R4 a one-shot fires once, so it never reads "daily", "hourly", "weekly" or "every": it is worded by its time alone, and so is a cron whose flag the host did not send', () => {
    assert.equal(entry(once('x', '7 9 * * *')), '"7 9 * * *" at 09:07 (one-shot)');
    assert.equal(entry(loop('x', '7 9 * * *')), '"7 9 * * *" daily at 09:07 (recurring)');
    assert.equal(entry(once('x', '7 * * * *')), '"7 * * * *" at :07 past the hour (one-shot)');
    assert.equal(entry(once('x', '0 9 * * 1')), '"0 9 * * 1" on Mon at 09:00 (one-shot)');
    assert.equal(entry(once('x', '*/5 * * * *')), '"*/5 * * * *" (one-shot)', 'a step says nothing of a job that fires once');
    // no flag: wl does not know that it repeats, and the time is true either way
    assert.equal(entry({ schedule: '7 9 * * *', prompt: 'no flag' }), '"7 9 * * *" at 09:07');
    assert.equal(entry({ schedule: '7 * * * *', prompt: 'no flag' }), '"7 * * * *" at :07 past the hour');
    assert.equal(entry({ schedule: '0 9 * * 1', prompt: 'no flag' }), '"0 9 * * 1" on Mon at 09:00');
    assert.equal(entry({ schedule: '*/5 * * * *', prompt: 'no flag' }), '"*/5 * * * *"');
    for (const cron of [once('x', '7 9 * * *'), once('x', '7 * * * *'), once('x', '0 9 * * 1'), once('x', '*/5 * * * *'), once('x', '41 21 2 12 *')]) assert.doesNotMatch(entry(cron), /daily|hourly|weekly|every/);
    assert.equal(entry(loop('x', '41 21 2 12 *')), '"41 21 2 12 *" on 2 Dec at 21:41 (recurring)');
    assert.equal(entry(loop('x', '  7   9 *  * * ')), '"7 9 * * *" daily at 09:07 (recurring)', 'fields are split on any run of spaces, as cron splits them');
  });

  test('R4 control: any other form shows the expression alone, and nothing is guessed', () => {
    const alone = [
      // a list, a range or a step anywhere but a plain minute step
      '0,30 9 * * *', '0 9-17 * * 1-5', '0 */2 * * *', '0 6,12,20 * * *', '*/5 9 * * *', '*/5 * * * 1', '0 9 * * 1,3', '0 9 */2 * *',
      // a step that does not divide the hour: "every 7 minutes" would be wrong from :56 to :00
      '*/7 * * * *', '*/45 * * * *', '*/60 * * * *', '*/0 * * * *', '*/90 * * * *',
      // every minute, a day of the month every month, a month alone, a date and a weekday together
      '* * * * *', '0 9 1 * *', '0 9 * 12 *', '0 9 3 12 1', '* 9 * * *',
      // out of range
      '60 * * * *', '0 24 * * *', '0 9 * * 8', '0 9 0 12 *', '0 9 32 1 *', '0 9 3 13 *', '0 9 3 0 *', '0 9 31 4 *', '0 9 30 2 *', '005 9 * * *',
      // not five plain fields
      '0 9 * *', '0 0 9 * * *', '@daily', 'every morning', '0 9 * * mon', '0 9 3 dec *', '-5 9 * * *', '5.5 9 * * *', '7 9 * * ?', '',
    ];
    for (const schedule of alone) {
      const want = schedule.trim() ? `"${schedule}" (recurring)` : '(no schedule given) (recurring)';
      assert.equal(entry(loop('x', schedule)), want, schedule);
    }
    assert.equal(entry({ recurring: false, prompt: 'no schedule' }), '(no schedule given) (one-shot)');
    assert.equal(entry({ schedule: 42, recurring: true }), '(no schedule given) (recurring)');
  });

  test('R4 the line keeps "in no order", the payload\'s order, and five then "and N more"', () => {
    const crons = [once('bbbb0001', '41 21 2 12 *'), loop('aaaa0002', '*/5 * * * *'), loop('aaaa0003', '0 9-17 * * 1-5'), loop('aaaa0004', '0 9 * * 1'), loop('aaaa0005', '7 * * * *'), loop('aaaa0006', '0 0 * * *'), once('bbbb0007', '0 9 * * *')];
    const five = 'bbbb0001 "41 21 2 12 *" on 2 Dec at 21:41 (one-shot), aaaa0002 "*/5 * * * *" every 5 minutes (recurring), aaaa0003 "0 9-17 * * 1-5" (recurring), aaaa0004 "0 9 * * 1" weekly on Mon at 09:00 (recurring), aaaa0005 "7 * * * *" hourly at :07 (recurring)';
    assert.equal(lineAt(local(9), crons.slice(0, 5)), `wakeups scheduled (5, in no order): ${five}`);
    assert.equal(lineAt(local(9), crons), `wakeups scheduled (7, in no order): ${five}, and 2 more`);
    assert.equal(lineAt(local(9), crons.slice(0, 2).reverse()), 'wakeups scheduled (2, in no order): aaaa0002 "*/5 * * * *" every 5 minutes (recurring), bbbb0001 "41 21 2 12 *" on 2 Dec at 21:41 (one-shot)');
    // the words say when each fires, never which comes next; and the line reads no clock
    const lines = new Set();
    for (let h = 0; h < 48; h++) lines.add(lineAt(local(0, 7) + h * 3600000, crons));
    assert.equal(lines.size, 1, [...lines].join('\n'));
    assert.doesNotMatch([...lines][0], ORDER_WORDS);
    assert.doesNotMatch([...lines][0], /\b(?:today|tomorrow|tonight|in \d+ (?:minutes?|hours?))\b/i, 'nothing relative to now');
  });

  test('R4 through the hook, and in the skill: the Stop\'s allow note words the schedules', () => {
    const s = project();
    ownerSays(s, 'Fix the nightly build.');
    ok(NEW.cli(s, 'new', 'Nightly', '--from', 'A-1'));
    ok(NEW.cli(s, 'req', 'WP-1', 'the nightly build is green'));
    ok(NEW.cli(s, 'block', 'R1', 'the build machine is down', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun'));
    const out = stop(s, NEW, { session_crons: [loop('c0ffee12', '7 9 * * *'), once('beef0042', '30 14 3 12 *')] });
    assert.equal(out.decision, undefined, JSON.stringify(out));
    const want = 'wakeups scheduled (2, in no order): c0ffee12 "7 9 * * *" daily at 09:07 (recurring), beef0042 "30 14 3 12 *" on 3 Dec at 14:30 (one-shot)';
    assert.ok(out.systemMessage.includes(want), out.systemMessage);
    // the skill shows that very line, and says which forms get words
    const states = read('skills', 'work-ledger', 'reference', 'states-and-owner-words.md');
    assert.ok(states.includes(`\`${want}\``), 'reference/states-and-owner-words.md shows the line as the Stop prints it');
    assert.ok(states.includes('every N minutes, hourly, daily, weekly on a day, or on a date'), 'it names the five forms');
    assert.ok(/[Aa]ny other (?:form|expression) is shown alone/.test(states), 'and says any other is shown alone');
  });
});

// ====================================================================================
// WP-10/R22. SubagentStop: one more look for the worktree, only where the meta file is missing
// ====================================================================================

// The hook runs in a process of its own, as it does for the host, with two things watched from
// inside it: every open of the agent's transcript (so the fixture can add a line between the first
// read and a second, exactly as a transcript that lags does), and every Atomics.wait (so "no wait"
// is counted, not timed). `ms` is the hook's own time, without node's start-up.
const PROBE = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const spec = JSON.parse(process.argv[2]);
const { runHook } = await import(pathToFileURL(spec.hooks).href);
const waits = [];
const wait = Atomics.wait;
Atomics.wait = (ta, i, v, ms) => { waits.push(ms); return wait(ta, i, v, ms); };
let opens = 0;
const open = fs.openSync;
fs.openSync = (file, ...rest) => {
  if (file === spec.transcript) {
    opens += 1;
    if (opens === 2 && spec.late) { const fd = open(file, 'a'); fs.writeSync(fd, spec.late); fs.closeSync(fd); }
  }
  return open(file, ...rest);
};
// what is left of the hook's budget from here (the budget runs from the start of the process)
if (spec.left) process.env.WL_HOOK_BUDGET_MS = String(Math.ceil(performance.now()) + spec.left);
const t0 = performance.now();
const r = runHook('subagent-stop', JSON.stringify(spec.input), process.env, { cwd: spec.input.cwd, wl: 'wl' });
process.stdout.write(JSON.stringify({ code: r.code, stdout: r.stdout, stderr: r.stderr ?? '', waits, opens, ms: performance.now() - t0 }));
`;
let probeFile;
const S3 = '40404040-dddd-4ddd-8ddd-000000000040';
const ENV3 = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998240' };

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r40-sub-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = (event, obj, { cwd = repo } = {}) => runWl(['hook', event], { cwd, env: ENV3, input: JSON.stringify({ session_id: S3, transcript_path: hostTranscript(repo, S3), cwd, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, hook, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
let agentN = 0;
/**
 * A subagent of `h` with a linked worktree of its own. `meta`: its meta file's content (an object,
 * or text), or undefined for none. `cwds`: the cwd of each transcript line there at the first read
 * ('parent' or 'worktree'), or null for no transcript file. `late`: the cwd of a line that reaches
 * the transcript after the first read. The hook's own cwd is `hookCwd`.
 */
function subagent(h, { meta, cwds = ['parent'], late = null, hookCwd = 'parent' } = {}) {
  const id = `c40${String(++agentN).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r40-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  const where = { parent: h.repo, worktree: wt };
  const dir = path.join(path.dirname(hostTranscript(h.repo, S3)), S3, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `agent-${id}.jsonl`);
  const line = (cwd, text) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: S3, timestamp: new Date().toISOString(), cwd: where[cwd], type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
  if (cwds) fs.writeFileSync(transcript, cwds.map((c, i) => line(c, `step ${i + 1}`)).join(''));
  if (meta !== undefined) fs.writeFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), typeof meta === 'string' ? meta : JSON.stringify(meta(wt)));
  const input = (patch = {}) => ({
    session_id: S3, transcript_path: hostTranscript(h.repo, S3), cwd: where[hookCwd], hook_event_name: 'SubagentStop', stop_hook_active: false,
    agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: transcript, last_assistant_message: 'Done.', ...patch,
  });
  /** One stop, in the probe: {code, stdout, waits, opens, ms}. */
  const stop = ({ left = 0, patch = {} } = {}) => {
    probeFile ??= (() => { const f = path.join(tmpDir('wl-r40-probe-'), 'probe.mjs'); fs.writeFileSync(f, PROBE); return f; })();
    const spec = { hooks: path.join(ROOT, 'lib', 'hooks.js'), transcript, late: late ? line(late, 'in the worktree now') : null, left, input: input(patch) };
    const r = spawnSync(process.execPath, [probeFile, JSON.stringify(spec)], { cwd: where[hookCwd], encoding: 'utf8', env: { ...BASE_ENV, ...ENV3 }, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  /** The same stop as the host sends it, through bin/wl. */
  const plain = () => h.hook('subagent-stop', input(), { cwd: where[hookCwd] });
  return { id, wt, transcript, stop, plain, dirty: (name = 'left.txt') => fs.writeFileSync(path.join(wt, name), 'x\n') };
}
const WITH_WORKTREE = (wt) => ({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
const NO_WORKTREE = () => ({ agentType: 'workflow-subagent', spawnedWithWorktree: false });
const blockedFor = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the subagent was let go');
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block', r.stdout);
  return o.reason;
};
const silent = (r) => assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
const WAIT_MAX = 300;

describe('WP-10/R22: SubagentStop looks once more for the worktree when the meta file is missing, and waits for nothing else', () => {
  test('R22 the reviewers\' fixture: no meta file, the hook\'s cwd is the parent checkout, and the worktree\'s cwd reaches the transcript after the first read: held once for the dirty file', () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent'], late: 'worktree' });
    a.dirty();
    const r = a.stop();
    const reason = blockedFor(r);
    assert.match(reason, /uncommitted/);
    assert.match(reason, /left\.txt/);
    assert.ok(reason.includes(a.wt), reason);
    // one more read, after one bounded wait
    assert.equal(r.opens, 2, 'the transcript is read once more');
    assert.equal(r.waits.length, 1, JSON.stringify(r.waits));
    assert.ok(r.waits[0] > 0 && r.waits[0] <= WAIT_MAX, `it waited ${r.waits[0]} ms`);
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted, m.worktree_wait_ms], ['block', 'transcript', 1, r.waits[0]]);
    // once: the second stop in a row goes through, the file still there
    const second = a.plain();
    assert.deepEqual([second.code, second.stdout], [0, '']);
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
  });

  test('R22 with a meta file there is no wait at all: one that names the worktree, one that names none, and one that can\'t be read', () => {
    const h = parent();
    // it names the worktree: held for the file, on the first read
    const named = subagent(h, { meta: WITH_WORKTREE, late: 'worktree' });
    named.dirty();
    const r1 = named.stop();
    assert.match(blockedFor(r1), /left\.txt/);
    assert.deepEqual([r1.opens, r1.waits], [1, []]);
    assert.deepEqual([h.metrics(named.id)[0].worktree_from, h.metrics(named.id)[0].worktree_wait_ms], ['meta', 0]);
    // it names none (a subagent in its parent's checkout): let go at once, though a later read would have shown a worktree.
    // One that is not JSON says nothing: still no wait and no second read, but it is held once as
    // unknown (WP-15/R10, F4: it was let go, recorded as 0 uncommitted files)
    for (const meta of [NO_WORKTREE, '{ "agentType": "workflow-sub']) {
      const none = subagent(h, { meta, late: 'worktree' });
      none.dirty();
      const before = fs.readFileSync(none.transcript, 'utf8');
      const r2 = none.stop();
      if (typeof meta === 'string') {
        const reason = blockedFor(r2);
        assert.match(reason, /meta file is not JSON/);
        assert.doesNotMatch(reason, /left\.txt/);
        assert.deepEqual([h.metrics(none.id)[0].uncommitted, typeof h.metrics(none.id)[0].uncommitted_unknown], [null, 'string']);
      } else silent(r2);
      assert.deepEqual([r2.opens, r2.waits], [1, []], typeof meta === 'string' ? 'a meta file that is not JSON' : 'a meta file that names no worktree');
      assert.equal(fs.readFileSync(none.transcript, 'utf8'), before, 'the transcript was not read again');
      assert.deepEqual([h.metrics(none.id)[0].worktree_from, h.metrics(none.id)[0].worktree_wait_ms], [null, 0]);
    }
  });

  test('R22 with no transcript there is no wait: a path that holds no file, and no path at all', () => {
    const h = parent();
    // no wait, as before; but a transcript that isn't there says nothing of a worktree, so the
    // subagent is held once as unknown (WP-15/R9, F3: it was let go, recorded as 0 uncommitted files)
    const gone = subagent(h, { cwds: null });
    gone.dirty();
    const r1 = gone.stop();
    assert.match(blockedFor(r1), /transcript is not written yet/);
    assert.deepEqual(r1.waits, []);
    assert.deepEqual([h.metrics(gone.id)[0].worktree_wait_ms, h.metrics(gone.id)[0].uncommitted], [0, null]);
    const none = subagent(h, { cwds: ['parent'], late: 'worktree' });
    none.dirty();
    const r2 = none.stop({ patch: { agent_transcript_path: undefined } });
    assert.match(blockedFor(r2), /named no transcript/);
    assert.deepEqual([r2.opens, r2.waits], [0, []]);
  });

  test('R22 control: no meta file and the worktree found at the first read (the transcript\'s cwd, or the hook\'s own): held with no wait', () => {
    const h = parent();
    const inTranscript = subagent(h, { cwds: ['parent', 'worktree'] });
    inTranscript.dirty();
    const r1 = inTranscript.stop();
    assert.match(blockedFor(r1), /left\.txt/);
    assert.deepEqual([r1.opens, r1.waits], [1, []]);
    const inCwd = subagent(h, { cwds: ['parent'], hookCwd: 'worktree' });
    inCwd.dirty();
    const r2 = inCwd.stop();
    assert.match(blockedFor(r2), /left\.txt/);
    assert.deepEqual([r2.opens, r2.waits], [1, []]);
    assert.equal(h.metrics(inCwd.id)[0].worktree_from, 'cwd');
  });

  test('R22 no meta file and no worktree at the second read either: one bounded wait, two reads, and never held for its parent\'s files', () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent'] });
    a.dirty();
    fs.writeFileSync(path.join(h.repo, 'the-owners.txt'), 'x\n');
    const r = a.stop();
    silent(r);
    assert.equal(r.opens, 2);
    assert.equal(r.waits.length, 1, JSON.stringify(r.waits));
    assert.ok(r.waits[0] > 0 && r.waits[0] <= WAIT_MAX, `it waited ${r.waits[0]} ms`);
    assert.deepEqual([h.metrics(a.id)[0].result, h.metrics(a.id)[0].worktree_from, h.metrics(a.id)[0].worktree_wait_ms], ['silent', null, r.waits[0]]);
    // a host that says a stop hook already continued it is still read the same way, and never held
    const b = subagent(h, { cwds: ['parent'], late: 'worktree' });
    b.dirty();
    silent(b.stop({ patch: { stop_hook_active: true } }));
  });

  // Round 23 (WP-10/R24): a wait that leaves git no time is not made at all, so with 200 ms left
  // there is one wait within them or none (tests/review41-round23.test.js holds what must follow).
  test('R22 the wait is the hook\'s budget\'s: with 200 ms of it left, the wait is shorter than that, or is not made', (t) => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent'] });
    const r = a.stop({ left: 200 });
    assert.equal(r.code, 0, r.stderr);
    // on a machine so loaded that the 200 ms are gone before the hook has found its ledger, there is nothing to measure
    if (/Ledger capture failed/.test(r.stdout)) { t.skip(`the hook ran out of its 200 ms before the wait: ${r.stdout}`); return; }
    assert.ok(r.waits.length <= 1, JSON.stringify(r));
    for (const ms of r.waits) assert.ok(ms >= 1 && ms <= 200, `with 200 ms left it asked to wait ${ms} ms`);
  });

  test('R22 measured: a stop with a meta file costs what it did, and the one case that waits costs at most the wait more', () => {
    // The hook's own time in the probe (node's start-up left out), the best of three each way: the
    // machine runs loaded. A wait of 300 ms in the meta case would show as 300 ms: the margin is 150.
    const h = parent();
    const best = (opts) => Math.min(...[1, 2, 3].map(() => subagent(h, opts).stop().ms));
    const withMeta = best({ meta: NO_WORKTREE });
    const withWorktree = best({ meta: WITH_WORKTREE });
    const noMeta = best({ cwds: ['parent'] });
    assert.ok(withMeta < withWorktree + 150, `a meta file that names no worktree: ${withMeta.toFixed(0)} ms, one that names it: ${withWorktree.toFixed(0)} ms`);
    assert.ok(noMeta > withMeta + 150, `no meta file and no worktree: ${noMeta.toFixed(0)} ms, which is no wait beside ${withMeta.toFixed(0)} ms with a meta file`);
    assert.ok(noMeta < withMeta + WAIT_MAX + 400, `no meta file and no worktree: ${noMeta.toFixed(0)} ms, far more than the wait beside ${withMeta.toFixed(0)} ms`);
  });

  test('R22 what describes the hook says so: the code\'s own note, and the skill', () => {
    const src = read('lib', 'hooks.js');
    assert.ok(src.includes('const WORKTREE_WAIT_MS = 300;'), 'lib/hooks.js names the wait: WORKTREE_WAIT_MS, 300');
    assert.ok(src.includes('timeoutFor(WORKTREE_WAIT_MS)'), 'and takes it from the hook\'s budget');
    assert.ok(!src.includes('REPORT_WAIT_MS'), 'nothing waits for a report');
    assert.ok(!/and never waited\s+(?:\/\/\s+)?for/.test(src), 'the note above the hook still says the transcript is never waited for');
    const line = read('skills', 'work-ledger', 'reference', 'gate.md').split('\n').find((l) => l.includes('SubagentStop'));
    assert.match(line, /meta file/);
    assert.match(line, /300 ms/);
  });
});
