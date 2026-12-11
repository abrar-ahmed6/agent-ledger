// WP-5/R12: an escape's fix must be shown failing on the escape. Until now `wl escape E-n --fix
// "<free text>"` closed an escape on the agent's say-so. Now:
// - `--fix WP-n/Rn` closes it only when that requirement has a declared check whose baseline was
//   red (it failed before the fix) and which is verified now, on the current code; the escape
//   records the requirement and the red-then-green evidence; the baseline must be no earlier
//   than the escape (a check that went red then green before it was passing when the owner
//   caught the miss);
// - a fix that is not a check (a rule's wording) may close with free text only on the owner's
//   words (`--owner`, checked as every owner quote is), and is shown as unproven in wl stats and
//   wl status;
// - free text without the owner's words is refused, naming both ways;
// - wl stats counts the fixed escapes as proven or unproven.
// Each test failed on the code before the change.
//
// WP-13/R4 (review round 17) tightened all of it, and tests/review34-escape-consent.test.js holds
// that: the requirement must be the escape's own (its text names E-n), the free-text way needs a
// check recorded red in that requirement, and the owner's words must say to close it. So the
// requirements here name E-1, the free-text tests declare its red check first, and the test that
// closed E-1 on a report of the miss ("You missed the release note again.") now expects a refusal.
//
// WP-13/R12 (review round 18) changed two of those again, and tests/review35-escape-proof-only.test.js
// holds it: the owner's words no longer close an escape at all (so the two tests of the free-text way
// now expect a refusal that points to wl defer and wl cancel), and the requirement that proves a fix
// is the one tied to the escape when its check was declared (--escape E-1), not one whose text names
// it. A tie needs the escape to exist, so a check can no longer be tied to an escape it predates: the
// test of that now shows such a requirement refused for having no tie, and that none can be added to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, hostTranscript, runWl, typedEvent } from './helpers.js';

const S = '27272727-aaaa-4aaa-8aaa-000000000027';
const PID = '999927';

function setup() {
  return { repo: gitRepo('wl-review27-') };
}
const wl = (s, ...args) => runWl(args, { cwd: s.repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID } });
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return r;
};
const refused = (r, re) => {
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, re);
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
const escapes = (s) => JSON.parse(ok(wl(s, 'status', '--json')).stdout).escapes;
const escape = (s, id) => escapes(s).find((e) => e.id === id);

/** A package whose R1 has a check that is red when declared (relaunch.fixed is missing), tied to E-1 unless `tie` is false. */
function redReq(s, tie = true) {
  ownerSays(s, 'The toggle resets after a relaunch. Fix it.');
  ok(wl(s, 'new', 'Toggle persists', '--from', 'A-1'));
  const r = ok(wl(s, 'req', 'WP-1', 'E-1: the toggle survives a relaunch', '--check', 'test -f relaunch.fixed', ...(tie ? ['--escape', 'E-1'] : [])));
  assert.match(r.stdout, /^Baseline: red/m);
}
/** The fix lands and R1's check passes on it: red → green. */
function goGreen(s) {
  commit(s, 'relaunch.fixed', 'yes\n', 'persist the toggle');
  ok(wl(s, 'done', 'R1'));
  assert.match(ok(wl(s, 'verify', 'R1', '--run')).stdout, /red → green/);
}

test('R12: --fix WP-n/Rn closes an escape when the requirement\'s check was red before the fix and is verified on the current code; the escape records the requirement and the red-then-green evidence', () => {
  const s = setup();
  ok(wl(s, 'escape', 'The toggle reset after a relaunch, and R1 had passed.'));
  redReq(s);
  goGreen(s);
  const head = git(s.repo, 'rev-parse', 'HEAD');

  const r = ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
  assert.match(r.stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/);
  assert.match(r.stdout, /It is no longer open\.$/m);

  const e = escape(s, 'E-1');
  assert.equal(e.open, false);
  assert.equal(e.proven, true);
  assert.equal(e.req, 'WP-1/R1');
  assert.equal(e.proof.check, 'test -f relaunch.fixed');
  // red: the baseline, recorded when the check was declared, before the fix
  assert.equal(e.proof.red.exit, 1);
  assert.ok(!Number.isNaN(Date.parse(e.proof.red.at)));
  assert.match(e.proof.red.tree, /^[0-9a-f]{40,64}$/);
  // green: the pass that verified it, on the code as it is now
  assert.equal(e.proof.green.exit, 0);
  assert.equal(e.proof.green.head, head);
  assert.match(e.proof.green.tree, /^[0-9a-f]{40,64}$/);
  assert.notEqual(e.proof.green.tree, e.proof.red.tree);
  assert.ok(Date.parse(e.proof.green.at) >= Date.parse(e.proof.red.at));

  // the same fix again changes nothing; another one is refused (a fix, once recorded, stays)
  assert.match(ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1')).stdout, /^E-1 already has that fix \(no change\)\.$/m);

  const st = ok(wl(s, 'stats')).stdout;
  assert.match(st, /, 1 escape \(what the owner caught that the ledger missed; none open; 1 proven, 0 unproven\)$/m);
  assert.match(st, /^ {2}E-1 \d{4}-\d\d-\d\d \d\d:\d\d fixed, proven: "The toggle reset after a relaunch, and R1 had passed\." → WP-1\/R1: red → green \(exit 1 when its check was declared, exit 0 on tree [0-9a-f]{12}\)$/m);
});

test('R12: a requirement that does not show the fix failing first, or is not verified on the current code, does not close the escape', () => {
  const s = setup();
  ok(wl(s, 'escape', 'The toggle reset after a relaunch, and R1 had passed.'));
  redReq(s);
  const open = () => assert.equal(escape(s, 'E-1').open, true);

  // red when declared, but not verified yet
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /^wl: WP-1\/R1 does not prove the fix of E-1: it is not verified \(it is open\)/);
  open();

  goGreen(s);
  // a check that already passed when it was declared: a regression guard proves nothing about the fix
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: the README is there', '--check', 'test -f README.md', '--escape', 'E-1')).stdout, /^Baseline: already passing/m);
  ok(wl(s, 'done', 'R2'));
  ok(wl(s, 'verify', 'R2', '--run'));
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R2'), /^wl: WP-1\/R2 does not prove the fix of E-1: its check already passed when it was declared/);
  open();

  // no declared check at all (inspected only): nothing was tied to the escape, whatever its text says (WP-13/R12)
  ok(wl(s, 'req', 'WP-1', 'E-1: the rule says so'));
  ok(wl(s, 'verify', 'R3', '--how', 'inspected', '--what', 'read the rule'));
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R3'), /^wl: WP-1\/R3 does not prove the fix of E-1: it is not tied to E-1/);
  open();

  // a requirement that does not exist
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R9'), /^wl: no R9 in WP-1/);
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-7/R1'), /^wl: no package WP-7/);
  open();

  // red → green, but the code changed since the check ran: not verified now
  commit(s, 'later.js', 'export const later = 1;\n', 'something else');
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /^wl: WP-1\/R1 does not prove the fix of E-1: stale: the code changed since its check ran/);
  open();
  assert.equal(escapes(s).length, 1);

  // run again on the current code, and it closes
  ok(wl(s, 'verify', 'R1', '--run'));
  ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
  assert.equal(escape(s, 'E-1').proven, true);
});

test('R12: a check that went red then green before the escape was recorded does not prove its fix: it was passing when the owner caught the miss', () => {
  const s = setup();
  // a tie needs the escape to exist (WP-13/R12), so a check from before it carries none
  ownerSays(s, 'The toggle resets after a relaunch. Fix it.');
  ok(wl(s, 'new', 'Toggle persists', '--from', 'A-1'));
  refused(wl(s, 'req', 'WP-1', 'E-1: the toggle survives a relaunch', '--check', 'test -f relaunch.fixed', '--escape', 'E-1'), /^wl: no escape E-1/);
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: the toggle survives a relaunch', '--check', 'test -f relaunch.fixed')).stdout, /^Baseline: red/m);
  goGreen(s);
  // red → green, verified on the current code, but all of it before the miss was caught
  ok(wl(s, 'escape', 'The toggle reset after a relaunch, and R1 had passed.'));
  const r = refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /^wl: WP-1\/R1 does not prove the fix of E-1: it is not tied to E-1/);
  assert.match(r.stderr, /wl req WP-1 "<what must hold>" --check "<command>" --escape E-1/);
  assert.equal(escape(s, 'E-1').open, true);
  // and the tie can't be added to the check it already has: it is recorded when a check is declared
  refused(wl(s, 'req', 'WP-1/R1', '--check', 'test -f relaunch.fixed', '--escape', 'E-1'), /already has that check, declared without the tie/);
  refused(wl(s, 'req', 'WP-1/R1', '--escape', 'E-1'), /--escape goes with --check/);
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /it is not tied to E-1/);
  // nor can a new escape be recorded with a proof at once: nothing is tied to it yet
  refused(wl(s, 'escape', 'The toggle also reset after an update.', '--fix', 'wp-1/r1'), /does not prove the fix: a new escape has no requirement tied to it yet/);
  assert.equal(escapes(s).length, 1);

  // a check declared after the escape and tied to it, failing on it, then passing: that proves it
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: the toggle survives a relaunch, checked after one', '--check', 'test -f relaunch.checked', '--escape', 'E-1')).stdout, /^Baseline: red/m);
  commit(s, 'relaunch.checked', 'yes\n', 'check after a relaunch');
  ok(wl(s, 'done', 'R2'));
  ok(wl(s, 'verify', 'R2', '--run'));
  ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R2'));
  assert.deepEqual([escape(s, 'E-1').proven, escape(s, 'E-1').req], [true, 'WP-1/R2']);
});

test('R12: a check declared later on an existing requirement can carry the tie (wl req WP-n/Rn --check … --escape E-n), and proves the escape once red then green', () => {
  const s = setup();
  ownerSays(s, 'The toggle resets after a relaunch. Fix it.');
  ok(wl(s, 'escape', 'The toggle reset after a relaunch, and R1 had passed.'));
  ok(wl(s, 'new', 'Toggle persists', '--from', 'A-1'));
  ok(wl(s, 'req', 'WP-1', 'The toggle survives a relaunch'));
  const r = ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f relaunch.fixed', '--escape', 'E-1'));
  assert.match(r.stdout, /tied to E-1/);
  assert.match(r.stdout, /^Baseline: red/m);
  goGreen(s);
  ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
  assert.deepEqual([escape(s, 'E-1').proven, escape(s, 'E-1').req], [true, 'WP-1/R1']);
  // a fixed escape takes no new tie
  refused(wl(s, 'req', 'WP-1', 'The toggle survives an update', '--check', 'test -f update.fixed', '--escape', 'E-1'), /^wl: E-1 already has a fix/);
});

test('R12: free text never closes an escape, with the owner\'s words or without: the refusal names the proof and points to wl defer and wl cancel (WP-13/R12)', () => {
  const s = setup();
  ownerSays(s, 'You skipped my second ask again.');
  ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
  ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: a message with two asks gives two rows', '--check', 'test -f split.fixed', '--escape', 'E-1')).stdout, /^Baseline: red/m);

  ownerSays(s, 'A reworded rule is enough for that one, close it.');
  for (const args of [
    ['escape', 'E-1', '--fix', 'the rule now says to split every message'],
    ['escape', 'A new miss.', '--fix', 'reworded rule 1'],
    ['escape', 'E-1', '--fix', 'the rule now says to split every message', '--owner', 'A reworded rule is enough for that one'],
    ['escape', 'E-1', '--fix', 'the rule now says to split every message', '--owner', 'a wording fix is fine here'],
    ['escape', 'E-1', '--fix', 'WP-1/R1', '--owner', 'A reworded rule is enough for that one'],
  ]) {
    const r = refused(wl(s, ...args), /^wl: an escape closes as fixed only by proof/);
    assert.match(r.stderr, /--fix WP-n\/Rn/);
    assert.match(r.stderr, /wl defer WP-n\/Rn --owner "<their exact words>"/);
    assert.match(r.stderr, /wl cancel WP-n\/Rn --owner "<their exact words>"/);
    assert.doesNotMatch(r.stderr, /--fix "<what was changed>"/);
  }
  assert.deepEqual(escapes(s).map((e) => [e.id, e.open, e.owner]), [['E-1', true, null]]);

  const st = ok(wl(s, 'stats')).stdout;
  assert.match(st, /, 1 escape \(what the owner caught that the ledger missed; 1 open: no fix recorded; 0 proven, 0 unproven\)$/m);
  assert.match(st, /^ {2}E-1 \d{4}-\d\d-\d\d \d\d:\d\d open: "The second ask of a message was dropped\." → wl escape E-1 --fix WP-n\/Rn$/m);
  const status = ok(wl(s, 'status')).stdout;
  assert.match(status, /^ {2}E-1 open: "The second ask of a message was dropped\." → wl escape E-1 --fix WP-n\/Rn$/m);
  assert.doesNotMatch(status, /closed without proof/);

  // help names the proof and the tie, and no longer the owner's-words way
  const help = ok(wl(s, 'help')).stdout;
  assert.match(help, /wl escape E-n --fix WP-n\/Rn/);
  assert.match(help, /--check "<command>" --escape E-n/);
  assert.doesNotMatch(help, /--fix "<what was changed>"/);
});

test('R12: an escape an older wl closed with free text and no owner\'s words counts as unproven', async () => {
  const { statsData } = await import('../lib/render.js');
  const { emptyLedger } = await import('../lib/store.js');
  const L = emptyLedger();
  L.escapes = [
    { id: 'E-1', at: '2026-11-30T09:00:00.000Z', session: S, what: 'old miss', fix: 'a check was added', fixed_at: '2026-11-30T09:05:00.000Z', fixed_by: S },
    { id: 'E-2', at: '2026-11-30T09:10:00.000Z', session: S, what: 'open miss', fix: '' },
    { id: 'E-3', at: '2026-11-30T09:20:00.000Z', session: S, what: 'proven miss', fix: 'WP-1/R1', proven: true, proof: { req: 'WP-1/R1', check: 'x', red: { exit: 1 }, green: { exit: 0, tree: 'a'.repeat(40) } } },
  ];
  assert.deepEqual(statsData(L, []).escapes, { total: 3, open: ['E-2'], proven: ['E-3'], unproven: ['E-1'] });
});
