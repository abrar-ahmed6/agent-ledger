// WP-14 (review round 21: Codex 0.172.0 and 0.171.0-alpha.13, 2 Dec), tests first.
//
// R1. P1: a change of check runner can flip a result on a tree that stays the same. WP-13/R16 took
//     the version probe out of the check's shell, so `readonly PS4="+ "; set -e; test -d .` went
//     from exit 1 to exit 0 with no change to the project. A red baseline from the old runner plus
//     a green run from the new one was credited as red → green and proved an escape; and a false
//     pass of the old runner (round 20's N1) was still credited on the matching tree.
//     Every baseline and every `wl verify --run` result now records the version of the check
//     runner that made it (CHECK_RUNNER, beside runCheck in lib/evidence.js: 1 the in-shell probe,
//     2 plain bash since WP-13/R16; a record with none is unknown). An escape proof needs the red
//     baseline and the green run from the same runner, this wl's. A tested pass from another
//     runner, or with none recorded, is stale: it runs again.
//     The version is guarded here: RUNNER_PARTS (tests/runner-guard.js) names the code that runs a
//     check and decides its result, and RUNNER_HASH holds its hash per version. A change to that
//     code fails this file until CHECK_RUNNER is bumped and the map edited, and an edit to that
//     file is flagged at verify and close ("existing tests changed").
//
// R2. P2 and P3: the next-wakeup line ranked the crons by what it inferred had fired. The Stop
//     payload has the expression and the recurring flag, and no firing state, so every rule since
//     round 17 was wrong somewhere, and the one-shot lookback cost a second for 50 dense crons.
//     The line now lists the crons that will wake the session (id, expression, recurring or
//     one-shot; five, then "and N more"), in the order the host listed them. It names no next one
//     and reads no clock. A session with none is still told so (rule 8.3).
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, CEILING, HARNESS, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent, cpuTime } from './helpers.js';
import { emptyLedger, ledgerPaths, resolveLedgerDir, update, LEDGER_VERSION } from '../lib/store.js';
import { newPackage, addReq, blockReq, recordEscape } from '../lib/model.js';
import * as evidence from '../lib/evidence.js';
import { stopGate, notePrompt } from '../lib/gate.js';
import { EVIDENCE_JS, RUNNER_HASH, runnerHash } from './runner-guard.js';

// ====================================================================================
// R1. the check runner's version
// ====================================================================================

// ---------- the guard: the code that runs a check and decides its result ----------

// RUNNER_PARTS (the code that runs a check and decides its result) and RUNNER_HASH (its hash per
// version) live in tests/runner-guard.js since round 22, which tests/review40-round22.test.js
// shares: to change how checks run, bump CHECK_RUNNER in lib/evidence.js and add the new version's
// hash there (the failing test prints it).

describe('WP-14/R1 the check runner has a version, and its code is pinned to it', () => {
  test('R1 CHECK_RUNNER is 7 (2 was plain bash, since WP-13/R16; 3 since round 30, WP-14/R13: version 2 results changed on failure paths; 4 since round 31, WP-15/R13: the physical path, and a failed read of HEAD; 5 since A-68, WP-15/R14: a HEAD read that fails with a diagnostic, and outside git only on git\'s own word; 6 since round 33, WP-15/R16: only on git\'s whole discovery line, and never with GIT_DIR set; 7 since round 34, WP-15/R17: the line as git wrote it, on the snapshot\'s path too, and never with GIT_COMMON_DIR or GIT_OBJECT_DIRECTORY set), and the runner\'s code has the hash recorded for it', () => {
    assert.equal(evidence.CHECK_RUNNER, 7, 'lib/evidence.js exports CHECK_RUNNER beside runCheck');
    const now = runnerHash(fs.readFileSync(EVIDENCE_JS, 'utf8'));
    assert.equal(RUNNER_HASH[evidence.CHECK_RUNNER], now, `the code that runs checks or decides their result changed (or CHECK_RUNNER was bumped without its hash). A changed runner can flip a result on unchanged code. If the edit can change a verdict (how a check runs, how its output is read, its terms, pass or fail): bump CHECK_RUNNER in lib/evidence.js and add  ${evidence.CHECK_RUNNER + 1}: '${now}'  to RUNNER_HASH in tests/runner-guard.js; every earlier pass then runs again once. If it can't (a message, a comment, a rename, something verifyRun or recordBaseline does beside the check): keep the version, replace its hash with  ${evidence.CHECK_RUNNER}: '${now}'  there, and say in the commit why no verdict can change`);
  });

  test('R1 the guard sees a change inside the runner, and not one outside it', () => {
    const src = fs.readFileSync(EVIDENCE_JS, 'utf8');
    const base = runnerHash(src);
    assert.ok(src.includes("['-o', 'pipefail', '-c', cmd]"), 'runCheck starts bash -o pipefail -c <cmd>');
    assert.notEqual(runnerHash(src.replace("['-o', 'pipefail', '-c', cmd]", "['-c', cmd]")), base, 'another way to start the shell');
    assert.notEqual(runnerHash(src.replace('else if (timedOut) exit = 124;', 'else if (timedOut) exit = 0;')), base, 'another exit for a timeout');
    assert.notEqual(runnerHash(src.replace("if (t?.ran === 0) return 'the check ran zero tests';", '')), base, 'zero tests no longer a failure');
    assert.notEqual(runnerHash(src.replace('const SUMMARY_MAX = 1000;', 'const SUMMARY_MAX = 10;')), base, 'another limit on a summary line');
    assert.equal(runnerHash(`// a comment\n${src}\nexport function somethingElse() {\n  return 1;\n}\n`), base, 'code outside the listed parts');
  });

  test('R1 runCheck records the runner in its result', () => {
    const run = evidence.runCheck('test -d .', tmpDir('wl-r39-run-'));
    assert.equal(run.exit, 0);
    assert.equal(run.runner, 7);
  });
});

// ---------- fixtures: a real ledger, made through wl ----------

const S = '39393939-aaaa-4aaa-8aaa-000000000039';
const PID = '999391';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID };
const wl = (s, ...args) => runWl(args, { cwd: s.repo, env: ENV });
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return r;
};
const refused = (r, re) => {
  assert.equal(r.code, 1, `expected a refusal, got: ${r.stdout}`);
  if (re) assert.match(r.stderr, re);
  return r;
};
function setup() {
  const repo = gitRepo('wl-r39-');
  const transcript = hostTranscript(repo, S);
  const hook = (event, name, patch = {}) => runWl(['hook', event], {
    cwd: repo, env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID },
    input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: transcript, hook_event_name: name, ...patch }),
  });
  ok(hook('session-start', 'SessionStart', { source: 'startup' }));
  return { repo, transcript, hook, p: ledgerPaths(resolveLedgerDir(repo, {})) };
}
/** The owner's message as it really arrives: the prompt hook, then the host's typed event. */
function ownerSays(s, text) {
  ok(s.hook('prompt', 'UserPromptSubmit', { prompt: text }));
  typedEvent(s.transcript, text);
}
function commit(s, file, text, msg) {
  fs.writeFileSync(path.join(s.repo, file), text);
  git(s.repo, 'add', '.');
  git(s.repo, 'commit', '-q', '-m', msg);
}
const ledger = (s) => JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
const reqOf = (L, n = 1) => L.packages[0].requirements.find((r) => r.id === `R${n}`);
const passOf = (L, n = 1) => reqOf(L, n).evidence.findLast((e) => e.how === 'tested' && e.satisfied);
const current = (s) => evidence.gitTree(s.repo, { exclude: [s.p.dir] });
/** Change the ledger as wl writes it (under its lock, in its chain): what a record made by another wl looks like. */
const rewrite = (s, fn) => update(s.p, (L) => { fn(L); return null; }, { op: 'test fixture', actor: S });
/** The Stop, as the host calls it: {decision?, reason?, systemMessage?}. */
function stop(s, patch = {}) {
  fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: `r39-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  const r = ok(s.hook('stop', 'Stop', { stop_hook_active: false, background_tasks: [], ...patch }));
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}
const RED = /^Baseline: red/m;
const OTHER_RUNNER = /another check runner/;

/** E-1, and WP-1/R1 tied to it: its check red when declared, then the fix lands and the check passes. All by this wl. */
function redThenGreen(s) {
  ownerSays(s, 'A message was lost after the restart. Fix it.');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'E-1')).stdout, RED);
  commit(s, 'work.done', 'yes\n', 'the fix');
  ok(wl(s, 'done', 'R1'));
  return ok(wl(s, 'verify', 'R1', '--run'));
}

// ---------- every baseline and every verify --run result records the runner ----------

describe('WP-14/R1 the runner is recorded with every baseline and every wl verify --run result', () => {
  test('R1 a baseline (red, passing, and the one made by a declaring run) and a pass and a failed run all carry it', () => {
    const s = setup();
    ownerSays(s, 'Fix the restart, and keep the README.');
    ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
    ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done'));
    ok(wl(s, 'req', 'WP-1', 'The README stays', '--check', 'test -f README.md'));
    ok(wl(s, 'req', 'WP-1', 'The notes exist'));
    let L = ledger(s);
    assert.deepEqual([reqOf(L, 1).baseline.passed, reqOf(L, 1).baseline.runner], [false, 7], 'a red baseline');
    assert.deepEqual([reqOf(L, 2).baseline.passed, reqOf(L, 2).baseline.runner], [true, 7], 'a passing baseline');
    // a failed run, then a pass; and a first run that declares its check
    assert.equal(wl(s, 'verify', 'R1', '--run').code, 1);
    commit(s, 'work.done', 'yes\n', 'the fix');
    ok(wl(s, 'verify', 'R1', '--run'));
    wl(s, 'verify', 'R3', '--run', 'test -f notes.md');
    L = ledger(s);
    assert.deepEqual(reqOf(L, 1).evidence.filter((e) => e.how === 'tested').map((e) => [e.satisfied, e.run.runner]), [[false, 7], [true, 7]]);
    assert.equal(reqOf(L, 3).baseline.runner, 7, 'the baseline of a declaring run');
    assert.equal(reqOf(L, 3).evidence.at(-1).run.runner, 7);
  });
});

// ---------- Codex's first reproduction: an old red baseline and a current green run ----------

describe('WP-14/R1 a red baseline from another runner and a green run from this one prove no escape', () => {
  // the check of round 21's finding: exit 1 under the in-shell probe (its `PS4=` hit the read-only
  // variable), exit 0 in plain bash, on any tree
  const FLIPPED = 'readonly PS4="+ "; set -e; test -d .';

  /** E-1 and WP-1/R1 tied to it with FLIPPED as its check, the baseline as the old runner recorded it (`runner`: 1, or none). */
  function oldRedBaseline(s, runner) {
    ownerSays(s, 'A message was lost after the restart. Fix it.');
    ok(wl(s, 'escape', 'A message was lost after a restart.'));
    ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
    ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', FLIPPED, '--escape', 'E-1'));
    rewrite(s, (L) => {
      const b = reqOf(L).baseline;
      Object.assign(b, { exit: 1, passed: false });
      if (runner === undefined) delete b.runner; else b.runner = runner;
    });
    assert.equal(evidence.baselineKind(reqOf(ledger(s))), 'red', 'the fixture: red when declared, by the old runner');
  }

  for (const [runner, said] of [[undefined, /baseline[^.;]*no check runner (?:was )?recorded/], [1, /baseline[^.;]*check runner 1\b/]]) {
    const which = runner === undefined ? 'no runner recorded (an older wl)' : 'runner 1 (the in-shell probe)';
    test(`R1 the round-21 reproduction, baseline with ${which}: the same tree, a real green run after the upgrade, and wl escape --fix is refused, naming both versions`, () => {
      const s = setup();
      oldRedBaseline(s, runner);
      const tree = current(s).tree;
      // the project does not change: only the runner did
      ok(wl(s, 'done', 'R1'));
      const v = ok(wl(s, 'verify', 'R1', '--run'));
      assert.equal(current(s).tree, tree, 'the tree is the one the baseline ran on');
      // verify claims no red → green
      assert.doesNotMatch(v.stdout, /red → green/, v.stdout);
      assert.match(v.stdout, /red baseline came from another (?:check )?runner/, v.stdout);
      assert.match(v.stdout, /shows nothing about this change/, v.stdout);
      // and the escape is not proven
      const r = refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
      assert.ok(r.stderr.startsWith('wl: WP-1/R1 does not prove the fix of E-1: '), r.stderr);
      assert.match(r.stderr, said, r.stderr);
      assert.match(r.stderr, /pass[^.;]*check runner 7\b/, r.stderr);
      const e = JSON.parse(ok(wl(s, 'status', '--json')).stdout).escapes.find((x) => x.id === 'E-1');
      assert.deepEqual([e.open, e.proven], [true, null], 'E-1 stays open');
      assert.equal(passOf(ledger(s)).run.runner, 7, 'the green run is recorded as this runner\'s');
      // the same in memory, as Codex ran it: recordEscape with escapeProof
      const L = ledger(s);
      const prove = (L2, ref, id, since) => evidence.escapeProof(L2, ref, current(s), id, since);
      assert.throws(() => recordEscape(L, { session: S, pid: Number(PID), now: Date.now() }, { what: 'E-1', fix: 'WP-1/R1', prove }), /does not prove the fix of E-1/);
      assert.ok(!L.escapes[0].proven);
      const notes = evidence.verifyNotes(reqOf(L), passOf(L)).join('\n');
      assert.doesNotMatch(notes, /red → green/);
    });
  }

  test('R1 a pass from another runner after a red baseline of this one proves nothing either, and the close table does not call it red → green', () => {
    const s = setup();
    redThenGreen(s);
    rewrite(s, (L) => { delete passOf(L).run.runner; });
    const r = refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
    assert.match(r.stderr, /does not prove the fix of E-1/);
    assert.match(r.stderr, /check runner/);
    const L = ledger(s);
    assert.doesNotMatch(evidence.passProof(L.packages[0], reqOf(L), passOf(L), s.repo), /^red → green/);
  });

  test('R1 a fresh red-to-green, both by this runner, still proves the escape, and the proof names the runner', () => {
    const s = setup();
    const v = redThenGreen(s);
    assert.match(v.stdout, /red → green/);
    const L = ledger(s);
    assert.deepEqual([reqOf(L).baseline.runner, passOf(L).run.runner], [7, 7]);
    const r = ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
    assert.match(r.stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/);
    const e = ledger(s).escapes[0];
    assert.equal(e.proven, true);
    assert.deepEqual([e.proof.red.exit, e.proof.green.exit, e.proof.red.runner, e.proof.green.runner], [1, 0, 7, 7]);
  });
});

// ---------- an escape closed as proven before stays closed ----------

describe('WP-14/R1 an escape already proven is a historical record: it is not judged again by runner', () => {
  test('R1 an escape an older wl proved (no runner in its proof, its baseline or its pass) stays fixed and proven, and is shown as such', () => {
    const s = setup();
    redThenGreen(s);
    ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
    // as the older wl recorded all of it
    rewrite(s, (L) => {
      const e = L.escapes[0];
      delete e.proof.red.runner;
      delete e.proof.green.runner;
      delete reqOf(L).baseline.runner;
      delete passOf(L).run.runner;
      delete passOf(L).baseline_runner;
    });
    const st = JSON.parse(ok(wl(s, 'status', '--json')).stdout);
    const e = st.escapes.find((x) => x.id === 'E-1');
    assert.deepEqual([e.open, e.proven, e.req], [false, true, 'WP-1/R1'], 'still fixed, still proven');
    assert.doesNotMatch(ok(wl(s, 'status')).stdout, /^Escapes \(/m, 'wl status lists it neither as open nor as unproven');
    // the requirement's own pass is stale like any other from another runner; that reopens nothing of the escape
    assert.match(evidence.evidenceProblem(reqOf(ledger(s)), current(s)), OTHER_RUNNER);
    ok(wl(s, 'verify', 'R1', '--run'));
    const after = JSON.parse(ok(wl(s, 'status', '--json')).stdout).escapes.find((x) => x.id === 'E-1');
    assert.deepEqual([after.open, after.proven], [false, true]);
    assert.equal(ledger(s).escapes[0].proof.red.runner, undefined, 'its proof is left as it was recorded');
  });
});

// ---------- Codex's second reproduction: an old pass on the matching tree ----------

describe('WP-14/R1 a tested pass from another runner, or with none recorded, is stale on the matching tree', () => {
  // round 20's N1: under the in-shell probe a DEBUG trap printed the probe's own name, which --expect matched
  const N1 = 'trap \'echo "debug:$BASH_COMMAND"\' DEBUG; test -d .';
  const N1_EXPECT = '^debug:__wl_tools$';

  test('R1 the round-21 reproduction: N1\'s old false pass is not credited on its own tree, though a fresh run fails its --expect', () => {
    const s = setup();
    ownerSays(s, 'Check the folder.');
    ok(wl(s, 'new', 'Folder', '--from', 'A-1'));
    ok(wl(s, 'req', 'WP-1', 'The folder is there', '--check', 'test -d .'));
    ok(wl(s, 'done', 'R1'));
    ok(wl(s, 'verify', 'R1', '--run'));
    const now = current(s);
    // the record the old wl left: the check and its --expect, a pass that matched the probe's own line, no runner
    const req = reqOf(ledger(s));
    Object.assign(req, { check: N1, expect: N1_EXPECT });
    const ev = passOf({ packages: [{ requirements: [req] }] });
    assert.equal(ev.run.tree, now.tree, 'the pass is on the tree the checkout holds');
    Object.assign(ev.run, { cmd: N1, expect: { pattern: N1_EXPECT, matched: true, line: 'debug:__wl_tools' } });
    delete ev.run.runner;
    const why = evidence.evidenceProblem(req, now);
    assert.match(why, OTHER_RUNNER, `"${why}"`);
    assert.match(why, /run it again/);
    // control: this runner fails the criterion on the same code
    const fresh = evidence.runCheck(N1, s.repo, { expect: N1_EXPECT });
    assert.match(evidence.shortfall(fresh), /no output line matched/);
  });

  test('R1 a pass by runner 1, by a runner not recorded, and by a later runner than this wl\'s are each stale; this runner\'s is current', () => {
    const s = setup();
    redThenGreen(s);
    const now = current(s);
    const withRunner = (runner) => {
      const req = reqOf(ledger(s));
      const ev = req.evidence.findLast((e) => e.how === 'tested' && e.satisfied);
      if (runner === undefined) delete ev.run.runner; else ev.run.runner = runner;
      return evidence.evidenceProblem(req, now);
    };
    assert.equal(withRunner(7), '', 'this runner, this tree: credited');
    assert.match(withRunner(1), OTHER_RUNNER);
    assert.match(withRunner(1), /check runner 1\b[^.;]*\b7\b/, 'it names both versions');
    assert.match(withRunner(undefined), OTHER_RUNNER);
    assert.match(withRunner(undefined), /run it again/);
    // a pass by a newer runner than this wl knows: the wl that judges is the older one, and running the check again with it changes nothing
    assert.match(withRunner(8), OTHER_RUNNER);
    assert.match(withRunner(8), /check runner 8\b/);
    assert.match(withRunner(8), /this wl is older/);
    // observed and inspected evidence ran no check: nothing to go stale
    const L = ledger(s);
    for (const pkg of L.packages) for (const r of pkg.requirements) for (const e of r.evidence) delete e.run?.runner;
    assert.deepEqual(evidence.staleEvidence(L, now).map((x) => x.ref), ['WP-1/R1']);
  });

  test('R1 through wl: the old pass holds the Stop and close once, it runs again, and then both let it through', () => {
    const s = setup();
    redThenGreen(s);
    const held = (out) => /WP-1\/R1[^·]*check runner/.test(`${out.reason ?? ''}`);
    assert.ok(!held(stop(s)), 'a pass by this wl is credited by this wl\'s Stop');
    rewrite(s, (L) => { delete passOf(L).run.runner; });
    const st = stop(s);
    assert.equal(st.decision, 'block', JSON.stringify(st));
    assert.match(st.reason, OTHER_RUNNER);
    const closed = wl(s, 'close', 'WP-1');
    assert.equal(closed.code, 1, closed.stdout);
    assert.match(closed.stdout + closed.stderr, OTHER_RUNNER);
    // once: the run again is this runner's, and nothing holds it after
    ok(wl(s, 'verify', 'R1', '--run'));
    assert.ok(!held(stop(s, { stop_hook_active: true })), 'after the check ran again');
    const again = wl(s, 'close', 'WP-1');
    assert.doesNotMatch(again.stdout + again.stderr, /check runner/);
  });
});

// ---------- the wl the Stop runs, and the wl that verifies ----------
//
// WP-2/R10 was built as the lighter version (A-9): the gate's files are consequential by path, and
// no launcher pins the Stop to a commit. The Stop still runs a copy of wl that can be older or
// newer than the one that verifies: the plugin's copy (plugin/, synced by scripts/sync-plugin.mjs,
// copied into Claude Code's plugin cache at install) against the checkout's bin/wl. So:
// - a Stop at this version credits a pass of this version (above, "through wl");
// - merged first, the copy updated after: the older Stop does not know the field. Until round 22 it
//   credited the pass as it did before, and so also an unversioned pass this wl holds as stale: two
//   judges that disagreed (0.172.0's P1). Since WP-14/R3 this wl writes ledger format 3, which the
//   older wl refuses: its Stop holds and credits nothing until the copy is updated (here, with the
//   real code of the commit before this change; tests/review40-round22.test.js has the rest);
// - the copy updated first: the pass has no runner or an older one, the Stop holds it and says to
//   run it again; if the wl that verifies is still the older one, a run again changes nothing, and
//   the message says which side is older (above, "this wl is older", and below).

const BEFORE = '2faac1bb16e819a7900ff0579b2fa5da7cf2529f'; // master before WP-14: no CHECK_RUNNER

describe('WP-14/R1 the wl that judges and the wl that verifies may differ by a version, in either order', () => {
  test('R1 merged first, the Stop\'s copy updated after: the Stop of the commit before this change refuses the ledger this wl wrote, and holds (WP-14/R3: it credited the pass until round 22)', (t) => {
    if (spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${BEFORE}^{commit}`]).status !== 0) {
      t.skip(`this checkout does not hold ${BEFORE.slice(0, 12)} (a shallow clone), so the older wl can't be run`);
      return;
    }
    const s = setup();
    redThenGreen(s);
    assert.equal(passOf(ledger(s)).run.runner, 7, 'the pass carries this wl\'s runner');
    // the older wl: bin/, lib/ and package.json as they were
    const old = tmpDir('wl-r39-old-');
    const tar = spawnSync('git', ['-C', ROOT, 'archive', BEFORE, 'bin', 'lib', 'package.json'], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(tar.status, 0, String(tar.stderr));
    assert.equal(spawnSync('tar', ['-x', '-C', old], { input: tar.stdout }).status, 0);
    fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: 'r39-old', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
    const r = spawnSync(process.execPath, [path.join(old, 'bin', 'wl'), 'hook', 'stop'], {
      cwd: s.repo, encoding: 'utf8', timeout: 60000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR, WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID },
      input: JSON.stringify({ session_id: S, cwd: s.repo, transcript_path: s.transcript, hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] }),
    });
    assert.equal(r.status, 0, r.stderr);
    // the ledger is in a format the older wl does not know: it judges nothing, and holds the stop
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block', r.stdout);
    assert.match(out.reason, new RegExp(`this ledger is format ${LEDGER_VERSION - 1}, newer than this wl \\(it knows formats up to 2\\)`));
    assert.doesNotMatch(r.stdout, /WP-1\/R1/, 'it says nothing of the pass, for or against');
  });

  test('R1 the Stop\'s copy updated first: a run again by the older wl leaves the pass without this runner, and the message says which wl to update', () => {
    const s = setup();
    redThenGreen(s);
    // what the older wl on PATH records, again and again: no runner
    rewrite(s, (L) => { delete passOf(L).run.runner; });
    const st = stop(s);
    assert.equal(st.decision, 'block', JSON.stringify(st));
    assert.match(st.reason, /run it again/);
    assert.match(st.reason, /wl version/, 'it says how to see which wl ran it');
    // and wl says its runner, so the two copies can be compared
    assert.match(ok(wl(s, 'version')).stdout, /check runner 7\b/);
  });
});

// ====================================================================================
// R2. the wakeup line lists, and ranks nothing
// ====================================================================================

const S2 = '39393939-cccc-4ccc-8ccc-000000000039';
/** The allow note's wakeup line for a session that leaves blocked work at `now` with `crons` listed, and the processor time the Stop decision took. */
function stopWith(now, crons) {
  const L = emptyLedger();
  L.sessions[S2] = { pid: 639 };
  const c = (ms) => ({ session: S2, pid: 639, now: ms });
  notePrompt(L, c(now - 3 * 60000));
  newPackage(L, c(now - 2 * 60000), { title: 'Crons' });
  addReq(L, c(now - 2 * 60000), 'WP-1', { text: 'part 1' });
  blockReq(L, c(now - 60000), 'R1', 'the build machine is down', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const [d, ms] = cpuTime(() => stopGate(L, c(now), { backgroundTasks: [], sessionCrons: crons }));
  assert.equal(d.action, 'allow');
  assert.match(d.systemMessage, /blocked: WP-1\/R1/);
  return { line: d.systemMessage.split(' · ').filter((part) => /wakeup/.test(part)).join(' · '), ms, note: d.systemMessage };
}
const lineAt = (now, crons) => stopWith(now, crons).line;
// local time: Wednesday 2 December 2026
const local = (h, m = 0, s = 0, day = 2) => new Date(2026, 11, day, h, m, s).getTime();
const loop = (id, schedule, prompt) => ({ id, schedule, recurring: true, prompt });
const once = (id, schedule, prompt) => ({ id, schedule, recurring: false, prompt });
const NONE = 'no wakeup is scheduled in this session';
/** No claim of order: no "next", "first", "then", "before", "after" or "soonest" in the line. */
const ORDER_WORDS = /\b(?:next|first|then|before|after|soonest|earliest|upcoming|following)\b/i;

describe('WP-14/R2 the wakeup line lists the crons and claims no order', () => {
  const midnight = loop('aaaa0001', '0 0 * * *', 'the midnight run');
  const tomorrow9 = once('bbbb0001', '0 9 * * *', 'tomorrow\'s 09:00 reminder');
  const r0907 = once('bbbb0002', '7 9 * * *', 'the 09:07 reminder');
  const at2230 = loop('aaaa0002', '30 22 * * *', 'the 22:30 run');
  const at10 = loop('aaaa0003', '0 10 * * *', 'the 10:00 run');
  const every5 = loop('aaaa0004', '*/5 * * * *', 'the five-minute loop');
  const r0901 = once('bbbb0003', '1 9 * * *', 'the 09:01 reminder');

  /** Both listed, as the host listed them, whatever the time; and the line holds no word of order. */
  function listsBoth(now, [a, b], text) {
    const line = lineAt(now, [a, b]);
    assert.equal(line, text, `at ${new Date(now).toTimeString().slice(0, 8)}`);
    assert.doesNotMatch(line, ORDER_WORDS);
    // the other way round in the payload is the other way round in the line: wl adds no order of its own
    const back = lineAt(now, [b, a]);
    assert.ok(back.indexOf(b.id) < back.indexOf(a.id) && back.indexOf(b.id) !== -1, back);
    assert.doesNotMatch(back, ORDER_WORDS);
  }

  test('R2 round 21, 0.172.0 P2: at 19:00 a one-shot "0 9 * * *" made that evening and a recurring "0 0 * * *" are both listed (the gate named tomorrow\'s reminder as next)', () => {
    listsBoth(local(19), [tomorrow9, midnight], 'wakeups scheduled (2, in no order): bbbb0001 "0 9 * * *" at 09:00 (one-shot), aaaa0001 "0 0 * * *" daily at 00:00 (recurring)');
  });

  test('R2 round 21, 0.172.0 P2 and alpha.13 N4: at 22:00 a still-listed 09:07 one-shot and a 22:30 recurring job are both listed (the gate named 22:30, and dropped the overdue one)', () => {
    listsBoth(local(22), [r0907, at2230], 'wakeups scheduled (2, in no order): bbbb0002 "7 9 * * *" at 09:07 (one-shot), aaaa0002 "30 22 * * *" daily at 22:30 (recurring)');
  });

  test('R2 round 21, alpha.13 P2: at 09:08:30 a "7 9 * * *" one-shot made after 09:07 and a 10:00 recurring job are both listed (the gate named the 09:07 reminder, due tomorrow)', () => {
    listsBoth(local(9, 8, 30), [r0907, at10], 'wakeups scheduled (2, in no order): bbbb0002 "7 9 * * *" at 09:07 (one-shot), aaaa0003 "0 10 * * *" daily at 10:00 (recurring)');
  });

  test('R2 round 21, N4 as it stood: at 09:00:20 a recurring "*/5 * * * *" and a 09:01 one-shot are both listed (the gate ranked the loop first, fired or not)', () => {
    listsBoth(local(9, 0, 20), [every5, r0901], 'wakeups scheduled (2, in no order): aaaa0004 "*/5 * * * *" every 5 minutes (recurring), bbbb0003 "1 9 * * *" at 09:01 (one-shot)');
  });

  test('R2 the line does not depend on the time: the same crons give the same line at every hour of two days', () => {
    const crons = [tomorrow9, midnight, r0907, at2230, every5];
    const lines = new Set();
    for (let h = 0; h < 48; h++) lines.add(lineAt(local(0, 7, 30) + h * 3600000, crons));
    assert.equal(lines.size, 1, [...lines].join('\n'));
  });

  test('R2 one cron: its id, its expression, and recurring or one-shot; a flag the host did not send is not guessed', () => {
    assert.equal(lineAt(local(9), [at10]), 'wakeup scheduled: aaaa0003 "0 10 * * *" daily at 10:00 (recurring)');
    assert.equal(lineAt(local(9), [r0907]), 'wakeup scheduled: bbbb0002 "7 9 * * *" at 09:07 (one-shot)');
    assert.equal(lineAt(local(9), [{ id: 'cccc0001', schedule: '0 10 * * *', prompt: 'no flag' }]), 'wakeup scheduled: cccc0001 "0 10 * * *" at 10:00');
    // a schedule wl could never read is shown as the host gave it; one with none says so
    assert.equal(lineAt(local(9), [loop('cccc0002', 'every morning', 'in words')]), 'wakeup scheduled: cccc0002 "every morning" (recurring)');
    assert.equal(lineAt(local(9), [{ id: 'cccc0003', recurring: false, prompt: 'no schedule' }]), 'wakeup scheduled: cccc0003 (no schedule given) (one-shot)');
  });

  test('R2 at most five are listed, then "and N more"', () => {
    const six = [1, 2, 3, 4, 5, 6].map((n) => loop(`dddd000${n}`, `${n} 9 * * *`, `run ${n}`));
    const five = six.slice(0, 5).map((c, i) => `${c.id} "${c.schedule}" daily at 09:0${i + 1} (recurring)`).join(', ');
    assert.equal(lineAt(local(8), six.slice(0, 5)), `wakeups scheduled (5, in no order): ${five}`);
    assert.equal(lineAt(local(8), six), `wakeups scheduled (6, in no order): ${five}, and 1 more`);
  });

  test('R2 round 21, P3: 50 listed one-shots "* * * * *" cost a Stop under 50 ms (the lookback took about a second)', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => once(`eeee${String(i).padStart(4, '0')}`, '* * * * *', `reminder ${i}`));
    stopWith(local(9), [at10]); // loaded and warm
    const runs = [1, 2, 3].map(() => stopWith(local(9, 8), fifty));
    const best = Math.min(...runs.map((r) => r.ms));
    assert.ok(best < 50, `the best of three took ${best.toFixed(1)} ms`);
    assert.ok(runs[0].line.startsWith('wakeups scheduled (50, in no order): eeee0000 "* * * * *" (one-shot), '), runs[0].line);
    assert.ok(runs[0].line.endsWith(', and 45 more'), runs[0].line);
  });

  test('R2 lib/gate.js walks no schedule: no cron field parser, no next firing, no lookback', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'gate.js'), 'utf8');
    for (const gone of ['nextFire', 'cronField', 'CRON_FIELDS', 'CRON_OFFSET_MS', 'next wakeup']) assert.ok(!src.includes(gone), `lib/gate.js still has ${gone}`);
  });

  test('R2 control: a session with no cron says so, and a host that sends no session_crons gets no line (rule 8.3)', () => {
    assert.equal(lineAt(local(9), []), NONE);
    assert.equal(lineAt(local(9), [null, 'x', 7, { id: '' }]), NONE, 'entries without an id are not wakeups');
    assert.equal(lineAt(local(9), undefined), '');
  });

  test('R2 through the hook: a session with crons lists them in the allow note, one without says so', () => {
    const s = setup();
    ownerSays(s, 'Fix the nightly build.');
    ok(wl(s, 'new', 'Nightly', '--from', 'A-1'));
    ok(wl(s, 'req', 'WP-1', 'the nightly build is green'));
    ok(wl(s, 'block', 'R1', 'the build machine is down', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun'));
    const withCrons = stop(s, { session_crons: [r0907, at10] });
    assert.equal(withCrons.decision, undefined, JSON.stringify(withCrons));
    assert.ok(withCrons.systemMessage.includes('wakeups scheduled (2, in no order): bbbb0002 "7 9 * * *" at 09:07 (one-shot), aaaa0003 "0 10 * * *" daily at 10:00 (recurring)'), withCrons.systemMessage);
    assert.ok(!withCrons.systemMessage.includes('the 09:07 reminder'), 'a prompt is not shown');
    const without = stop(s, { session_crons: [] });
    assert.ok(without.systemMessage.includes(NONE), without.systemMessage);
  });
});
