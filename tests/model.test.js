import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { emptyLedger, WlError } from '../lib/store.js';
import { confirmed } from './helpers.js';
import {
  addAsk, sortAsk, newPackage, addReq, setCheck, transition, waitReq, blockReq, deferReq,
  cancelReq, pausePkg, resumePkg, cancelPkg, claimPkg, handoffPkg, recordVerified, resolveReq,
  resolvePkg, lineageTransfer, checkOwnerWords, isAlive,
} from '../lib/model.js';

const S1 = 'sess-1111-aaaa';
const S2 = 'sess-2222-bbbb';
const ctx = (session = S1, extra = {}) => ({ session, pid: 101, now: Date.parse('2026-11-28T01:00:00Z'), ...extra });

function seeded() {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101, first: '', last_seen: '', attended: true };
  const { ask } = addAsk(L, ctx(), { text: 'Build the pilot: store, mask, model. Skip the docs for now.', source: 'prompt' });
  confirmed(ask); // review round 2: as if the session's transcript recorded it
  return { L, ask };
}

test('ids: A-n, WP-n, Rn within a package', () => {
  const { L, ask } = seeded();
  assert.equal(ask.id, 'A-1');
  const p = newPackage(L, ctx(), { title: 'Pilot', from: ['A-1'] }).pkg;
  assert.equal(p.id, 'WP-1');
  assert.equal(addReq(L, ctx(), 'WP-1', { text: 'store' }).req.id, 'R1');
  assert.equal(addReq(L, ctx(), 'WP-1', { text: 'mask' }).req.id, 'R2');
  assert.equal(newPackage(L, ctx(), { title: 'Second' }).pkg.id, 'WP-2');
  assert.equal(addReq(L, ctx(), 'WP-2', { text: 'other' }).req.id, 'R1');
  assert.equal(L.asks[0].status, 'sorted');
  assert.deepEqual(L.asks[0].into, ['WP-1']);
});

test('full lifecycle with a log entry for every mutation', () => {
  const { L } = seeded();
  const pkg = newPackage(L, ctx(), { title: 'Pilot', from: ['A-1'] }).pkg;
  addReq(L, ctx(), 'WP-1', { text: 'store', check: 'node --test' });
  addReq(L, ctx(), 'WP-1', { text: 'mask', blockedBy: ['R1'] });
  addReq(L, ctx(), 'WP-1', { text: 'nice to have', optional: true });
  const n0 = pkg.log.length;
  transition(L, ctx(), 'WP-1/R1', 'start');
  assert.equal(pkg.requirements[0].state, 'doing');
  transition(L, ctx(), 'R1', 'done');
  assert.equal(pkg.requirements[0].state, 'implemented');
  assert.ok(pkg.requirements[0].done_at);
  recordVerified(L, ctx(), 'R1', { how: 'tested', by: S1, at: '', run: { cmd: 'node --test', exit: 0 } }, { satisfies: true });
  assert.equal(pkg.requirements[0].state, 'verified');
  blockReq(L, ctx(), 'R2', 'needs the API spec', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  assert.equal(pkg.requirements[1].state, 'blocked');
  assert.equal(pkg.requirements[1].reason, 'needs the API spec');
  transition(L, ctx(), 'R2', 'start');
  waitReq(L, ctx(), 'R2', { question: 'Which spec version?' });
  assert.equal(pkg.requirements[1].state, 'waiting');
  assert.equal(pkg.requirements[1].wait.prev, 'doing');
  transition(L, ctx(), 'R2', 'done');
  recordVerified(L, ctx(), 'R2', { how: 'inspected', by: S1, at: '', what: 'read it' }, { satisfies: true });
  assert.equal(pkg.requirements[1].state, 'verified');
  assert.equal(pkg.requirements[2].mandatory, false);
  assert.ok(pkg.log.length >= n0 + 7);
  for (const e of pkg.log) {
    assert.ok(e.at && e.by && e.event, `log entry complete: ${JSON.stringify(e)}`);
  }
});

test('idempotent repeats are no-ops', () => {
  const { L } = seeded();
  const a = newPackage(L, ctx(), { title: 'Pilot' });
  const b = newPackage(L, ctx(), { title: '  pilot ' });
  assert.equal(b.pkg.id, a.pkg.id);
  assert.equal(b.noop, true);
  assert.equal(L.packages.length, 1);
  const r1 = addReq(L, ctx(), 'WP-1', { text: 'Store module' });
  const r2 = addReq(L, ctx(), 'WP-1', { text: 'store  module' });
  assert.equal(r2.noop, true);
  assert.equal(r2.req.id, r1.req.id);
  transition(L, ctx(), 'R1', 'done');
  const logLen = a.pkg.log.length;
  const again = transition(L, ctx(), 'R1', 'done');
  assert.equal(again.noop, true);
  assert.equal(a.pkg.log.length, logLen);
  sortAsk(L, ctx(), 'A-1', { into: ['WP-1'] });
  assert.equal(sortAsk(L, ctx(), 'A-1', { into: ['WP-1'] }).noop, true);
  // the transcript's record of the hook-captured prompt pairs with it (one event, two sightings)
  const dup = addAsk(L, ctx(), { text: 'Build the pilot:   store, mask, model. Skip the docs for now.', source: 'prompt', uuid: 'u-9' });
  assert.equal(dup.dup, 'text');
  assert.equal(L.asks.length, 1);
  assert.equal(L.asks[0].uuid, 'u-9');
});

test('invalid transitions throw with a helpful message', () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot' });
  addReq(L, ctx(), 'WP-1', { text: 'store' });
  transition(L, ctx(), 'R1', 'done');
  recordVerified(L, ctx(), 'R1', { how: 'inspected', by: S1, what: 'x' }, { satisfies: true });
  assert.throws(() => transition(L, ctx(), 'R1', 'done'), /already verified.*wl start R1/s);
  assert.throws(() => blockReq(L, ctx(), 'R1', 'no access to it', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' }), /verified/);
  assert.throws(() => transition(L, ctx(), 'R9', 'start'), /no R9 in WP-1/);
  assert.throws(() => transition(L, ctx(), 'WP-7/R1', 'start'), /no package WP-7/);
  assert.throws(() => addReq(L, ctx(), 'WP-1', { text: '' }), /needs the requirement text/);
  assert.throws(() => addReq(L, ctx(), 'WP-1', { text: 'x', blockedBy: ['R5'] }), /blocked-by R5/);
  assert.throws(() => newPackage(L, ctx(), { title: 'Later', queued: true }), /--why/);
  assert.throws(() => addReq(L, ctx(), 'WP-1', { text: 'y', check: 'true' }), /vacuous/);
  // reopening a verified requirement is allowed and logged
  transition(L, ctx(), 'R1', 'start');
  assert.equal(L.packages[0].requirements[0].state, 'doing');
});

// Review round 2: the words must also be confirmed and bound to the target: A-1 founds WP-1,
// and the later asks are sorted into what they approve.
test("the owner's words are required for defer, cancel, pause and accept-stale, and must be real", () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'docs' });
  addReq(L, ctx(), 'WP-1', { text: 'extras' });
  assert.throws(() => deferReq(L, ctx(), 'R1', {}), /owner's words/);
  assert.throws(() => deferReq(L, ctx(), 'R1', { owner: 'the owner said it is fine to skip' }), /not in any captured owner message/);
  deferReq(L, ctx(), 'R1', { owner: 'Skip the docs for now' });
  const r1 = L.packages[0].requirements[0];
  assert.equal(r1.state, 'deferred');
  assert.equal(r1.owner_quote, 'Skip the docs for now');
  assert.equal(r1.owner_ref, 'A-1');
  assert.throws(() => cancelReq(L, ctx(), 'R2', {}), /owner's words/);
  assert.throws(() => pausePkg(L, ctx(), 'WP-1', {}), /owner's words/);
  assert.throws(() => checkOwnerWords(L, 'ok'), /not in any captured owner message/);
  confirmed(addAsk(L, ctx(), { text: 'pause it', source: 'prompt' }).ask);
  sortAsk(L, ctx(), 'A-2', { into: ['WP-1'] });
  pausePkg(L, ctx(), 'WP-1', { owner: 'pause it' });
  assert.equal(L.packages[0].state, 'paused');
  resumePkg(L, ctx(), 'WP-1');
  assert.equal(L.packages[0].state, 'active');
  confirmed(addAsk(L, ctx(), { text: 'drop the extras requirement entirely', source: 'prompt' }).ask);
  sortAsk(L, ctx(), 'A-3', { into: ['WP-1/R2'] });
  cancelReq(L, ctx(), 'R2', { owner: 'drop the extras requirement' });
  assert.equal(L.packages[0].requirements[1].state, 'cancelled');
  assert.equal(checkOwnerWords(L, 'Skip the docs for now').ask, 'A-1');
});

test('a non-owner mutation is refused', () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot' });
  addReq(L, ctx(), 'WP-1', { text: 'store' });
  assert.throws(() => transition(L, ctx(S2), 'WP-1/R1', 'done'), /belongs to session sess-111.*wl claim WP-1/s);
  assert.throws(() => addReq(L, ctx(S2), 'WP-1', { text: 'more' }), /belongs to session/);
  assert.throws(() => sortAsk(L, ctx(S2), 'A-1', { into: ['WP-1'] }), /belongs to session/);
  // the owner's mutation with a stale generation (claimed meanwhile) is refused too
  assert.throws(() => transition(L, ctx(S1, { gen: 5 }), 'WP-1/R1', 'done'), /claimed again/);
});

test('claim rules: hand-off, same process, dead process, owner words; otherwise refused', async () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot' });
  addReq(L, ctx(), 'WP-1', { text: 'store' });
  const alive = () => true;

  // otherwise refused: owner process alive, different pid, no words
  L.sessions[S2] = { pid: 202 };
  assert.throws(() => claimPkg(L, ctx(S2, { pid: 202 }), 'WP-1', { isAlive: alive }), /owner's words.*wl handoff WP-1/s);

  // same CLAUDE_PID lineage (/clear in the same process)
  const c1 = claimPkg(L, ctx(S2, { pid: 101 }), 'WP-1', { isAlive: alive });
  assert.equal(c1.why, 'same process');
  assert.equal(L.packages[0].owner.session, S2);
  assert.equal(L.packages[0].owner.gen, 2);

  // hand-off
  handoffPkg(L, ctx(S2, { pid: 202 }), 'WP-1', { next: 'finish R1', branch: 'main', head: 'abc' });
  assert.equal(L.packages[0].state, 'handoff');
  const c2 = claimPkg(L, ctx(S1, { pid: 303 }), 'WP-1', { isAlive: alive });
  assert.equal(c2.why, 'hand-off');
  assert.equal(L.packages[0].state, 'active');
  assert.equal(L.packages[0].owner.gen, 3);

  // a dead owner process: spawn a child, kill it, use its pid
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  const deadPid = child.pid;
  await new Promise((r) => { child.on('exit', r); child.kill('SIGKILL'); });
  L.sessions[S1].pid = deadPid;
  L.sessions[S1].pid_start = 'Sat Nov 28 01:00:00 2026';
  assert.equal(isAlive(deadPid, L.sessions[S1].pid_start), false);
  assert.equal(isAlive(process.pid, null), true);
  const c3 = claimPkg(L, ctx(S2, { pid: 202 }), 'WP-1', {});
  assert.equal(c3.why, 'owner process ended');

  // owner words
  L.sessions[S2].pid = process.pid;
  const S3 = 'sess-3333-cccc';
  // review round 2: the claiming words must name the package (they can't be sorted into one you don't own yet)
  confirmed(addAsk(L, ctx(S3), { text: 'session three takes over WP-1, the pilot', source: 'prompt' }).ask);
  const c4 = claimPkg(L, ctx(S3, { pid: 404 }), 'WP-1', { owner: 'session three takes over WP-1', isAlive: alive });
  assert.equal(c4.why, 'owner words');
  assert.equal(L.packages[0].owner.session, S3);
  assert.ok(L.packages[0].log.some((e) => /claimed from sess-222.*owner words/.test(e.event)));
  // claiming your own package is a no-op
  assert.equal(claimPkg(L, ctx(S3, { pid: 404 }), 'WP-1', {}).noop, true);
});

test('lineage: /clear in the same process moves packages and open asks', () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot' });
  addAsk(L, ctx(), { text: 'and add a status page', source: 'prompt' });
  const moved = lineageTransfer(L, ctx(S2, { pid: 101 }), 'clear');
  assert.deepEqual(moved.sort(), ['A-1', 'A-2', 'WP-1']);
  assert.equal(L.packages[0].owner.session, S2);
  assert.equal(L.asks[1].session, S2);
  // a fork never inherits
  const S3 = 'sess-3333-cccc';
  assert.deepEqual(lineageTransfer(L, ctx(S3, { pid: 101 }), 'fork'), []);
  // a different process does not inherit
  assert.deepEqual(lineageTransfer(L, ctx(S3, { pid: 999 }), 'resume'), []);
});

test('ref resolution: R2 alone needs exactly one active package', () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'A' });
  addReq(L, ctx(), 'WP-1', { text: 'a1' });
  assert.equal(resolveReq(L, ctx(), 'R1').pkg.id, 'WP-1');
  newPackage(L, ctx(), { title: 'B' });
  addReq(L, ctx(), 'WP-2', { text: 'b1' });
  assert.throws(() => resolveReq(L, ctx(), 'R1'), /ambiguous.*WP-1\/R1/s);
  assert.equal(resolveReq(L, ctx(), 'WP-2/R1').req.text, 'b1');
  assert.equal(resolvePkg(L, ctx(), 'WP-2').id, 'WP-2');
});

test('changing a declared check needs --owner or --reviewer and is logged', () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot' });
  addReq(L, ctx(), 'WP-1', { text: 'tests pass', check: 'node --test' });
  assert.throws(() => setCheck(L, ctx(), 'R1', { check: 'node --test tests/one.test.js' }), /--owner.*--reviewer/s);
  setCheck(L, ctx(), 'R1', { check: 'node --test tests/one.test.js', reviewer: 'reviewer report 28 Nov' });
  const r = L.packages[0].requirements[0];
  assert.equal(r.check, 'node --test tests/one.test.js');
  assert.ok(L.packages[0].log.some((e) => /check changed/.test(e.event) && /reviewer/.test(e.event)));
  assert.throws(() => setCheck(L, ctx(), 'R1', { check: 'echo ok', reviewer: 'x' }), /vacuous/);
});

test('package cancel needs owner words and cancels open requirements', () => {
  const { L } = seeded();
  newPackage(L, ctx(), { title: 'Pilot' });
  addReq(L, ctx(), 'WP-1', { text: 'a' });
  assert.throws(() => cancelPkg(L, ctx(), 'WP-1', {}), WlError);
  confirmed(addAsk(L, ctx(), { text: 'cancel the pilot', source: 'prompt' }).ask);
  sortAsk(L, ctx(), 'A-2', { into: ['WP-1'] }); // review round 2: bound to what it cancels
  cancelPkg(L, ctx(), 'WP-1', { owner: 'cancel the pilot' });
  assert.equal(L.packages[0].state, 'cancelled');
  assert.equal(L.packages[0].requirements[0].state, 'cancelled');
});
