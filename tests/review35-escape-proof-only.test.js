// WP-13/R12 (review round 18, on WP-13/R4 and WP-5/R12): an escape closes as fixed only by proof.
//
// 1. Closing on the owner's words is gone. Consent read from vocabulary failed twice: after round 17's
//    fix, "I refuse to close E-1." and "Close the terminal." both closed E-1 and were recorded as the
//    owner's approval. No wording of `wl escape E-n --fix "<what was changed>" --owner "<words>"` marks
//    an escape fixed any more; wl points to `wl defer` and `wl cancel`, which take the owner's quoted
//    words for the requirement, and the escape stays open.
// 2. The proving requirement is tied to the escape when its check is declared:
//    `wl req WP-n "<text>" --check "<command>" --escape E-n`, for an escape that exists already.
//    `wl escape E-n --fix WP-n/Rn` proves only through that recorded tie, with the red-then-green
//    evidence. Text that names E-n ties nothing: round 17's rule let an export-header check prove a
//    lost-message escape once "(see E-1)" was appended to its requirement, and "(see E-1abc)" too.
//
// Each test but the two marked "control" fails on the code before the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, hostTranscript, runWl, typedEvent } from './helpers.js';

const S = '35353535-aaaa-4aaa-8aaa-000000000035';
const PID = '999951';

const setup = () => ({ repo: gitRepo('wl-review35-') });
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
const ledger = (s) => JSON.parse(fs.readFileSync(path.join(s.repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const reqOf = (s, n) => ledger(s).packages[0].requirements.find((r) => r.id === `R${n}`);
const WORDING = 'the rule now says to split every message';
const RED = /^Baseline: red/m;

/** Nothing closed and nothing recorded as done on the owner's words. */
function stillOpen(s, why, id = 'E-1') {
  const st = status(s);
  const e = st.escapes.find((x) => x.id === id);
  assert.deepEqual([e.open, e.fix, e.proven], [true, null, null], why);
  assert.deepEqual(st.approvals.filter((a) => a.op === 'escape-fix'), [], `${why}: no closing is recorded on the owner's words`);
}

/** E-1 on the owner's report, and WP-1/R1 whose text names it, its check red when declared: all that round 17's rule asked for. */
function escapeWithNamedRedCheck(s) {
  ownerSays(s, 'You dropped the second ask of my message again. Fix that.');
  ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
  ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'E-1: a message with two asks gives two rows', '--check', 'test -f split.fixed')).stdout, RED);
}

// ---------- 1. the owner's words never mark an escape fixed ----------

test('R12: "I refuse to close E-1." and "Close the terminal." do not close E-1 (round 18: both did)', () => {
  for (const [said, quoted] of [
    ['I refuse to close E-1.', 'I refuse to close E-1.'],
    ['I refuse to close E-1.', 'close E-1'],
    ['Close the terminal.', 'Close the terminal.'],
    ['Close the export window.', 'Close the export window'],
  ]) {
    const s = setup();
    escapeWithNamedRedCheck(s);
    ownerSays(s, said);
    refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', quoted));
    stillOpen(s, `"${said}", quoted as "${quoted}"`);
    assert.doesNotMatch(ok(wl(s, 'status')).stdout, /closed without proof/, said);
  }
});

test('R12: no words close an escape, not even ones that say to: the refusal points to wl defer and wl cancel with the owner\'s quoted words', () => {
  const s = setup();
  escapeWithNamedRedCheck(s);
  for (const [said, quoted] of [
    ['A reworded rule is enough for E-1, close it.', 'A reworded rule is enough for E-1'],
    ['Close E-1 without proof, the wording is all there is.', 'Close E-1 without proof'],
    ['I accept the reworded rule for E-1.', 'I accept the reworded rule for E-1'],
  ]) {
    ownerSays(s, said);
    const r = refused(wl(s, 'escape', 'E-1', '--fix', WORDING, '--owner', quoted), /only by proof/);
    assert.match(r.stderr, /wl escape E-1 --fix WP-n\/Rn/, 'it names the way that is left');
    assert.match(r.stderr, /wl defer\b[^\n]*--owner "<their exact words>"/, r.stderr);
    assert.match(r.stderr, /wl cancel\b[^\n]*--owner "<their exact words>"/, r.stderr);
    stillOpen(s, said);
  }
  // free text alone, and a new escape recorded with a fix in words: the same answer, nothing recorded
  refused(wl(s, 'escape', 'E-1', '--fix', WORDING), /only by proof/);
  refused(wl(s, 'escape', 'The third ask was dropped too.', '--fix', WORDING, '--owner', 'A reworded rule is enough for E-1'), /only by proof/);
  refused(wl(s, 'escape', 'The third ask was dropped too.', '--fix', WORDING), /only by proof/);
  assert.deepEqual(status(s).escapes.map((e) => [e.id, e.open]), [['E-1', true]]);
  stillOpen(s, 'after all of them');
});

test('R12: wl no longer offers the owner\'s-words way: not in wl help, not when an escape is recorded, not in the errors', () => {
  const s = setup();
  const offered = /--fix "<what was changed>"/;
  assert.doesNotMatch(ok(wl(s, 'help')).stdout, offered);
  assert.match(ok(wl(s, 'help')).stdout, /wl req WP-n "<text>" --check "<command>" --escape E-n/, 'help shows how a check is tied to an escape');
  const rec = ok(wl(s, 'escape', 'The second ask of a message was dropped.')).stdout;
  assert.doesNotMatch(rec, offered);
  assert.match(rec, /--escape E-1/, 'recording one says how to tie its check');
  assert.doesNotMatch(refused(wl(s, 'escape', 'E-1')).stderr, offered);
  assert.doesNotMatch(refused(wl(s, 'escape', 'E-1', '--fix', WORDING)).stderr, offered);
  assert.doesNotMatch(refused(wl(s, 'escape', 'something', '--owner', 'ok')).stderr, offered);
});

// ---------- 2. the proof is the requirement tied to the escape, not one whose text names it ----------

/**
 * E-1 (a message lost after a restart) and WP-1 with one requirement per entry of `reqs`, [text, ...flags]:
 * each check red when declared, then the work lands and each is verified, red → green.
 */
function provenRequirements(s, reqs) {
  ownerSays(s, 'A message was lost after the restart. Fix it, and add the export header.');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  ok(wl(s, 'new', 'Restart and export', '--from', 'A-1'));
  for (const [text, ...flags] of reqs) assert.match(ok(wl(s, 'req', 'WP-1', text, '--check', 'test -f work.done', ...flags)).stdout, RED, text);
  commit(s, 'work.done', 'yes\n', 'the work');
  reqs.forEach((_, i) => {
    ok(wl(s, 'done', `R${i + 1}`));
    assert.match(ok(wl(s, 'verify', `R${i + 1}`, '--run')).stdout, /red → green/);
  });
}

test('R12: a red-to-green requirement whose text names E-1, in any form, does not prove E-1 without the recorded tie', () => {
  const texts = ['E-1: unrelated export', 'The export has a header row (see E-1)', 'The export has a header row (see E-1abc)', 'e-1 and E-2: the export has a footer'];
  const s = setup();
  provenRequirements(s, texts.map((t) => [t]));
  texts.forEach((text, i) => {
    const ref = `WP-1/R${i + 1}`;
    const r = refused(wl(s, 'escape', 'E-1', '--fix', ref));
    assert.ok(r.stderr.startsWith(`wl: ${ref} does not prove the fix of E-1: `), `${text}: ${r.stderr}`);
    assert.match(r.stderr, /not tied to E-1/, text);
    assert.match(r.stderr, /wl req WP-1 "<what must hold>" --check "<command>" --escape E-1/, 'it says how to declare the tie');
  });
  stillOpen(s, 'text that names the escape');
});

test('R12: --escape E-n records the tie on the requirement when its check is declared, and only for an escape that exists', () => {
  const s = setup();
  ownerSays(s, 'A message was lost after the restart. Fix it.');
  ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
  // no such escape yet: nothing is added
  refused(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'E-1'), /no escape E-1/);
  assert.equal(ledger(s).packages[0].requirements.length, 0, 'a refused tie adds no requirement');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  // the tie goes with a declared check: there is nothing to tie without one
  refused(wl(s, 'req', 'WP-1', 'A message survives a restart', '--escape', 'E-1'), /--escape[^\n]*--check/);
  refused(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'the lost message'), /E-n/);
  refused(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'E-7'), /no escape E-7/);
  assert.equal(ledger(s).packages[0].requirements.length, 0);

  const r = ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'e-1'));
  assert.match(r.stdout, RED);
  assert.match(r.stdout, /E-1/, 'the confirmation names the escape it is tied to');
  assert.equal(reqOf(s, 1).escape, 'E-1');
  // a requirement declared without the flag carries no tie
  ok(wl(s, 'req', 'WP-1', 'E-1: the export has a header row', '--check', 'test -f work.done'));
  assert.equal(reqOf(s, 2).escape, undefined);
});

test('R12: the requirement tied to the escape, red then green on the current code, proves it, whatever its text says', () => {
  const s = setup();
  provenRequirements(s, [['A message survives a restart', '--escape', 'E-1']]);
  const r = ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
  assert.match(r.stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/);
  const e = escape(s, 'E-1');
  assert.deepEqual([e.open, e.proven, e.req, e.owner], [false, true, 'WP-1/R1', null]);
  assert.equal(e.proof.check, 'test -f work.done');
  assert.deepEqual([e.proof.red.exit, e.proof.green.exit], [1, 0]);
});

test('R12: a requirement tied to another escape does not prove this one, though its text names it', () => {
  const s = setup();
  ownerSays(s, 'A message was lost after the restart, and the export lost its header. Fix both.');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  ok(wl(s, 'escape', 'The export lost its header row.'));
  ok(wl(s, 'new', 'Restart and export', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'The export has a header row (and E-1 too)', '--check', 'test -f work.done', '--escape', 'E-2')).stdout, RED);
  commit(s, 'work.done', 'yes\n', 'the work');
  ok(wl(s, 'done', 'R1'));
  ok(wl(s, 'verify', 'R1', '--run'));
  const r = refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /^wl: WP-1\/R1 does not prove the fix of E-1: /);
  assert.match(r.stderr, /tied to E-2/);
  stillOpen(s, "another escape's requirement");
  // and it proves its own
  ok(wl(s, 'escape', 'E-2', '--fix', 'WP-1/R1'));
  assert.deepEqual([escape(s, 'E-2').proven, escape(s, 'E-2').req, escape(s, 'E-1').open], [true, 'WP-1/R1', true]);
});

test('R12: the tie alone proves nothing: its check must still have been red, and be verified on the current code', () => {
  const s = setup();
  ownerSays(s, 'A message was lost after the restart. Fix it.');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
  // tied, but already passing when declared: a regression guard
  assert.match(ok(wl(s, 'req', 'WP-1', 'The README is there', '--check', 'test -f README.md', '--escape', 'E-1')).stdout, /^Baseline: already passing/m);
  ok(wl(s, 'done', 'R1'));
  ok(wl(s, 'verify', 'R1', '--run'));
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /its check already passed when it was declared/);
  // tied and red, not verified yet
  assert.match(ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'E-1')).stdout, RED);
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R2'), /it is not verified/);
  stillOpen(s, 'tied, not proven');
  // verified, then the code changes: stale
  commit(s, 'work.done', 'yes\n', 'the work');
  ok(wl(s, 'done', 'R2'));
  ok(wl(s, 'verify', 'R2', '--run'));
  commit(s, 'later.js', 'export const later = 1;\n', 'something else');
  refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R2'), /stale: the code changed since its check ran/);
  stillOpen(s, 'tied, stale');
  ok(wl(s, 'verify', 'R2', '--run'));
  ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R2'));
  assert.equal(escape(s, 'E-1').proven, true);
});

// ---------- what must keep working ----------

test('R12 control: an escape is recorded open, and one an older wl closed on the owner\'s words is still shown as unproven', async () => {
  const s = setup();
  assert.match(ok(wl(s, 'escape', 'The second ask of a message was dropped.')).stdout, /^E-1 recorded, open: /);
  assert.equal(escape(s, 'E-1').open, true);
  const { statsData } = await import('../lib/render.js');
  const { emptyLedger } = await import('../lib/store.js');
  const L = emptyLedger();
  L.escapes = [
    { id: 'E-1', at: '2026-12-01T09:00:00.000Z', session: S, what: 'old miss', fix: 'a reworded rule', proven: false, owner_quote: 'close it', owner_ref: 'A-2', fixed_at: '2026-12-01T09:05:00.000Z', fixed_by: S },
    { id: 'E-2', at: '2026-12-01T09:10:00.000Z', session: S, what: 'open miss', fix: '' },
  ];
  assert.deepEqual(statsData(L, []).escapes, { total: 2, open: ['E-2'], proven: [], unproven: ['E-1'] });
});

test('R12 control: the owner\'s words still defer or cancel the requirement; the escape tied to it stays open', () => {
  const s = setup();
  ownerSays(s, 'A message was lost after the restart. Fix it.');
  ok(wl(s, 'escape', 'A message was lost after a restart.'));
  ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
  ok(wl(s, 'req', 'WP-1', 'A message survives a restart (E-1)', '--check', 'test -f work.done'));
  ownerSays(s, 'Defer WP-1/R1, we will prove it after the release.');
  ok(wl(s, 'defer', 'WP-1/R1', '--owner', 'Defer WP-1/R1, we will prove it after the release'));
  assert.equal(reqOf(s, 1).state, 'deferred');
  assert.equal(escape(s, 'E-1').open, true, 'deferring the proof does not mark the miss fixed');
});
