// WP-13/R4 (review round 17, on WP-5/R12): three ways an escape closed that it should not have.
// 1. The owner's refusal counted as consent. `wl escape E-1 --fix "<words>" --owner "Do not close
//    E-1 without proof"` closed E-1 and recorded those words as the approval; so did "Keep E-1 open
//    until the regression test passes", and so did a mere report of the miss.
// 2. The free-text way closed with no red check at all.
// 3. `--fix WP-n/Rn` took any red-to-green requirement, whatever it was about.
//
// WP-13/R12 (review round 18) replaced R4's answers to all three, and
// tests/review35-escape-proof-only.test.js holds the new rule. R4 read consent from the owner's
// vocabulary (a closing word, no negation, no condition), and "I refuse to close E-1." and "Close
// the terminal." still closed E-1; it tied a requirement to an escape by the text naming it, and
// "(see E-1)" on an export check proved a lost message. So:
// - no words close an escape: every case of parts 1 and 2 is refused, those that R4 accepted as
//   consent included (they were this file's "still close it" test);
// - a proof goes through the tie recorded with `wl req … --check … --escape E-n`, so part 3's
//   requirements are refused for having no tie, and the positive case declares it.
// The cases are kept as they were: each is a wording that must never close an escape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, hostTranscript, runWl, typedEvent } from './helpers.js';

const S = '34343434-aaaa-4aaa-8aaa-000000000034';
const PID = '999934';

const setup = () => ({ repo: gitRepo('wl-review34-') });
const wl = (s, ...args) => runWl(args, { cwd: s.repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID } });
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return r;
};
const refused = (r, re) => {
  assert.equal(r.code, 1, `expected a refusal, got: ${r.stdout}`);
  if (re) assert.match(r.stderr, re);
  return r;
};
/** The owner's message as it really arrives: the prompt hook, then the host's typed event. */
function ownerSays(s, text) {
  const t = hostTranscript(s.repo, S);
  const r = runWl(['hook', 'prompt'], {
    cwd: s.repo,
    env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID },
    input: JSON.stringify({ session_id: S, cwd: s.repo, transcript_path: t, hook_event_name: 'UserPromptSubmit', prompt: text }),
  });
  typedEvent(t, text);
  return ok(r);
}
function commit(s, file, text, msg) {
  fs.writeFileSync(path.join(s.repo, file), text);
  git(s.repo, 'add', '.');
  git(s.repo, 'commit', '-q', '-m', msg);
}
const status = (s) => JSON.parse(ok(wl(s, 'status', '--json')).stdout);
const escape = (s, id) => status(s).escapes.find((e) => e.id === id);
const closuresIn = (st) => st.approvals.filter((a) => a.op === 'escape-fix');
const WORDING = 'the rule now says to split every message';
const PROOF_ONLY = /^wl: an escape closes as fixed only by proof/;

/**
 * E-1, recorded on the owner's report, and its own requirement: WP-1/R1 is tied to E-1 and its
 * check is red when declared (the file the fix adds is missing). Nothing is fixed or verified yet.
 */
function escapeWithRedCheck(s) {
  ownerSays(s, 'You dropped the second ask of my message again. Fix that.');
  ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
  ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: a message with two asks gives two rows', '--check', 'test -f split.fixed', '--escape', 'E-1')).stdout, /^Baseline: red/m);
}
/** Nothing closed and no approval recorded. */
function stillOpen(s, why) {
  const st = status(s);
  assert.equal(st.escapes.find((e) => e.id === 'E-1').open, true, why);
  assert.deepEqual(closuresIn(st), [], `${why}: no closing is recorded on the owner's words`);
}

// ---------- 1. a refusal is never consent, and neither is anything else said ----------

test('R4: "Do not close E-1 without proof" does not close E-1, quoted whole or cut down to the part that sounds like consent', () => {
  const s = setup();
  escapeWithRedCheck(s);
  ownerSays(s, 'Do not close E-1 without proof.');
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', 'Do not close E-1 without proof'), PROOF_ONLY);
  stillOpen(s, 'the whole refusal');
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', 'close E-1 without proof'), PROOF_ONLY);
  stillOpen(s, 'the refusal, cut');
  assert.doesNotMatch(ok(wl(s, 'status')).stdout, /closed without proof/);
});

test('R4: "Keep E-1 open until the regression test passes" does not close E-1', () => {
  const s = setup();
  escapeWithRedCheck(s);
  ownerSays(s, 'Keep E-1 open until the regression test passes');
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', 'Keep E-1 open until the regression test passes'), PROOF_ONLY);
  stillOpen(s, 'keep it open');
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', 'until the regression test passes'), PROOF_ONLY);
  stillOpen(s, 'the tail of it');
});

test('R4, R12: no words close an escape: not ones that say no, say it on a condition, ask, name another escape or only report the miss, and not ones that say to close it', () => {
  const cases = [
    // [what the owner wrote, what the agent quotes of it]
    ['Leave E-1 open for now.', 'Leave E-1 open for now'],
    ['E-1 stays open, a wording is not enough.', 'a wording is not enough'],
    ['Never close an escape on a wording alone.', 'close an escape on a wording alone'],
    ["Please don't close E-1 yet.", "Please don't close E-1 yet"],
    ['I do not accept a reworded rule for E-1.', 'accept a reworded rule for E-1'],
    ['No closing E-1 on a wording.', 'No closing E-1 on a wording'],
    ['The wording is enough, but E-1 stays open.', 'The wording is enough'],
    ['Close E-1 only once the regression test passes.', 'Close E-1 only once the regression test passes'],
    ['You can close E-1 when the check is green.', 'You can close E-1'],
    ['Close E-1 unless the test still fails.', 'Close E-1 unless the test still fails'],
    ['Should we close E-1 on the wording alone?', 'close E-1 on the wording alone'],
    ['Close E-2, the reworded rule is enough there.', 'Close E-2, the reworded rule is enough there'],
    ['Close E-10 on the wording.', 'Close E-10 on the wording'],
    // a report of the miss, or of anything else
    ['You missed the release note again.', 'You missed the release note again.'],
    ['The second ask was dropped a third time today.', 'The second ask was dropped a third time today'],
    ['Thanks, that reads better now.', 'Thanks, that reads better now'],
    // round 18: a refusal and another subject that R4's vocabulary took for consent
    ['I refuse to close E-1.', 'I refuse to close E-1.'],
    ['Close the terminal.', 'Close the terminal.'],
    // what R4 accepted as consent (WP-13/R12: the owner's words no longer close an escape at all)
    ['A reworded rule is enough for E-1, close it.', 'A reworded rule is enough for E-1'],
    ['Close E-1 without proof, the wording is all there is.', 'Close E-1 without proof'],
    ["Don't worry about a test here. I accept the reworded rule for E-1.", 'I accept the reworded rule for E-1'],
    ['Fine. Close it on the wording.', 'Close it on the wording'],
  ];
  const s = setup();
  escapeWithRedCheck(s);
  for (const [said, quoted] of cases) {
    ownerSays(s, said);
    refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', quoted), PROOF_ONLY);
  }
  stillOpen(s, 'after every one of them');
  // the turn's own first message reported the miss
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', 'You dropped the second ask of my message again'), PROOF_ONLY);
  stillOpen(s, 'the report that started it');
  assert.doesNotMatch(ok(wl(s, 'status')).stdout, /closed without proof/);
});

// ---------- 2. the free-text way is gone, with a red check or without ----------

test('R4, R12: free text does not close an escape, whatever check is recorded red on it, and a new escape can\'t be recorded as fixed in words', () => {
  const s = setup();
  ownerSays(s, 'You dropped the second ask of my message again. Fix that.');
  ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
  ownerSays(s, 'A reworded rule is enough for E-1, close it.');
  const fix = () => wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', 'A reworded rule is enough for E-1');

  // no requirement at all
  const r = refused(fix(), PROOF_ONLY);
  assert.match(r.stderr, /wl req WP-n "<what must hold>" --check "<command>" --escape E-1/, 'it says how to declare the check that proves it');
  stillOpen(s, 'no requirement');

  // its own requirement, tied to it, with a check that failed when it was declared: still not on words
  ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: a message with two asks gives two rows', '--check', 'test -f split.fixed', '--escape', 'E-1')).stdout, /^Baseline: red/m);
  refused(fix(), PROOF_ONLY);
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING), PROOF_ONLY);
  stillOpen(s, 'a red check, and words');

  // a new escape recorded as fixed in words, in one command
  refused(wl(s, 'escape', 'The third ask was dropped too.', '--fix', WORDING, '--owner', 'A reworded rule is enough for E-1'), PROOF_ONLY);
  assert.deepEqual(status(s).escapes.map((e) => [e.id, e.open]), [['E-1', true]]);
  assert.deepEqual(closuresIn(status(s)), []);
});

// ---------- 3. a red-to-green proof is the escape's own requirement ----------

/** E-1 (a message lost after a restart) and a package with one requirement per entry (text, or [text, ...flags]), each red when declared, then green and verified. */
function provenRequirements(s, reqs) {
  ownerSays(s, 'A message was lost after the restart. Fix it, and add the export header.');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  ok(wl(s, 'new', 'Restart and export', '--from', 'A-1'));
  for (const [text, ...flags] of reqs.map((x) => [x].flat())) assert.match(ok(wl(s, 'req', 'WP-1', text, '--check', 'test -f work.done', ...flags)).stdout, /^Baseline: red/m);
  commit(s, 'work.done', 'yes\n', 'the work');
  reqs.forEach((_, i) => {
    ok(wl(s, 'done', `R${i + 1}`));
    assert.match(ok(wl(s, 'verify', `R${i + 1}`, '--run')).stdout, /red → green/);
  });
}

test('R4: a red-to-green requirement about something else does not prove an escape', () => {
  const texts = ['The export has a header row', 'E-2: the export has a footer row', 'E-10: the export has a title', 'The SE-1 export has a date (E-12)'];
  const s = setup();
  provenRequirements(s, texts);
  texts.forEach((text, i) => {
    const ref = `WP-1/R${i + 1}`;
    const r = refused(wl(s, 'escape', 'E-1', '--fix', ref));
    assert.ok(r.stderr.startsWith(`wl: ${ref} does not prove the fix of E-1: it is not tied to E-1`), `${text}: ${r.stderr}`);
    assert.match(r.stderr, /wl req WP-1 "<what must hold>" --check "<command>" --escape E-1/, 'it says how to declare the escape\'s own');
  });
  assert.equal(escape(s, 'E-1').open, true);
});

test('R4, R12: the escape\'s own requirement, tied to it when its check was declared, red then green on the current code, proves it', () => {
  for (const text of ['A message survives a restart (E-1)', 'e-1 and E-2: messages survive a restart', 'Messages survive a restart']) {
    const s = setup();
    provenRequirements(s, [[text, '--escape', 'E-1']]);
    const r = ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
    assert.match(r.stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/, text);
    const e = escape(s, 'E-1');
    assert.deepEqual([e.open, e.proven, e.req], [false, true, 'WP-1/R1'], text);
  }
});
