import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, confirmed } from './helpers.js';
import { emptyLedger, resolveLedgerDir, ledgerPaths, update, readLedger } from '../lib/store.js';
import {
  addAsk, newPackage, addReq, transition, recordVerified, waitReq, blockReq, lineageTransfer, claimPkg,
  handoffPkg, pausePkg, sortAsk,
} from '../lib/model.js';
import { verifyRun, verifyObserved } from '../lib/evidence.js';
import { stopGate, collectItems, notePrompt } from '../lib/gate.js';

const S1 = 'sess-1111-aaaa';
const S2 = 'sess-2222-bbbb';
const T0 = Date.parse('2026-11-28T01:00:00Z');
const at = (min) => T0 + min * 60000;
const ctx = (session = S1, now = at(1), extra = {}) => ({ session, pid: 101, now, ...extra });
const ok = (L, id) => {
  transition(L, ctx(), id, 'done');
  recordVerified(L, ctx(), id, { how: 'inspected', what: 'checked' }, { satisfies: true });
};
const stop = (L, opts = {}) => stopGate(L, ctx(opts.session ?? S1, opts.now ?? at(2)), { stopHookActive: false, ...opts });

/** Owner prompt at minute m, then a package with n mandatory requirements. */
function fivePart(n = 5) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101 };
  notePrompt(L, ctx(S1, at(0)));
  addAsk(L, ctx(S1, at(0)), { text: 'Do the five parts.', source: 'prompt' });
  newPackage(L, ctx(), { title: 'Five parts', from: ['A-1'] });
  for (let i = 1; i <= n; i++) addReq(L, ctx(), 'WP-1', { text: `part ${i}` });
  return L;
}

test('two of five cannot finish', () => {
  const L = fivePart();
  ok(L, 'R1');
  ok(L, 'R2');
  const d = stop(L);
  assert.equal(d.action, 'block');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R3', 'WP-1/R4', 'WP-1/R5']);
  assert.match(d.reason, /3 open items/);
  assert.match(d.reason, /WP-1\/R3 open: "part 3" → do it, then wl verify WP-1\/R3/);
  assert.match(d.reason, /wl block <ref> "<reason>"/);
  assert.match(d.reason, /wl wait <ref> "<question>"/);
  assert.equal(L.counters.blocks, 1);
  assert.ok(L.log.some((e) => /^gate\.block WP-1\/R3,WP-1\/R4,WP-1\/R5$/.test(e.event)));
  for (const id of ['R3', 'R4', 'R5']) ok(L, id);
  const d2 = stop(L, { stopHookActive: true });
  assert.equal(d2.action, 'allow');
  assert.equal(d2.systemMessage, undefined);
});

test('new prompt keeps old obligations', () => {
  const L = fivePart(2);
  ok(L, 'R1');
  // turn 1: the agent keeps stopping without progress; the gate yields visibly
  assert.equal(stop(L, { now: at(2) }).action, 'block');
  assert.equal(stop(L, { now: at(3), stopHookActive: true }).action, 'block');
  assert.equal(stop(L, { now: at(3.5), stopHookActive: true }).action, 'block'); // three ignored blocks (owner, 29 Nov)
  const y = stop(L, { now: at(4), stopHookActive: true });
  assert.equal(y.action, 'yield');
  assert.match(y.systemMessage, /Stopped with open items: WP-1\/R2 \(open\)/);
  // turn 2: a new, unrelated prompt; the old requirement still blocks, next to the new ask
  notePrompt(L, ctx(S1, at(10)));
  addAsk(L, ctx(S1, at(10)), { text: 'Now look at the settings screen.', source: 'prompt' });
  const d = stop(L, { now: at(11) });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.open.map((i) => i.ref).sort(), ['A-2', 'WP-1/R2']);
});

test('fresh session and /clear recover open work', () => {
  const L = fivePart(3);
  ok(L, 'R1');
  // /clear: a new session id in the same process takes the work over
  lineageTransfer(L, ctx(S2, at(5), { pid: 101 }), 'clear');
  const afterClear = stop(L, { session: S2, now: at(6) });
  assert.equal(afterClear.action, 'block');
  assert.deepEqual(afterClear.open.map((i) => i.ref), ['WP-1/R2', 'WP-1/R3']);
  assert.equal(stop(L, { session: S1, now: at(6) }).action, 'allow', 'the old id no longer owns it');
  // a fresh session in a new process sees it but is not gated until it claims
  const S3 = 'sess-3333-cccc';
  L.sessions[S2] = { pid: 4242424 }; // a process that no longer exists
  const seen = collectItems(L, S3, { now: at(7) });
  assert.deepEqual(seen.open, []);
  claimPkg(L, ctx(S3, at(7), { pid: 303 }), 'WP-1', { isAlive: () => false });
  const d = stop(L, { session: S3, now: at(8) });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R2', 'WP-1/R3']);
});

test('missing evidence cannot verify', () => {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    notePrompt(L, ctx(S1, at(0)));
    newPackage(L, ctx(), { title: 'Shot' });
    addReq(L, ctx(), 'WP-1', { text: 'screenshot of the settings screen' });
    transition(L, ctx(), 'R1', 'done');
  });
  // "done" without evidence is still open at the stop
  const d = update(p, (L) => stop(L));
  assert.equal(d.action, 'block');
  assert.match(d.reason, /WP-1\/R1 implemented: .* → verify it: wl verify WP-1\/R1/);
  // an artifact that does not exist cannot verify it
  assert.throws(() => verifyObserved(p, ctx(S1, Date.now()), 'R1', { where: 'nope.png', what: 'x', cwd: repo }), /no file/);
  assert.equal(readLedger(p).packages[0].requirements[0].state, 'implemented');
  assert.equal(update(p, (L) => stop(L)).action, 'block');
});

test('real blocker does not loop', () => {
  const L = fivePart(1);
  const d1 = stop(L, { now: at(2) });
  const d2 = stop(L, { now: at(2.1), stopHookActive: true });
  const d2b = stop(L, { now: at(2.15), stopHookActive: true });
  const d3 = stop(L, { now: at(2.2), stopHookActive: true });
  // three ignored blocks, then the turn may end, shown to the owner (owner, 29 Nov)
  assert.deepEqual([d1.action, d2.action, d2b.action, d3.action], ['block', 'block', 'block', 'yield']);
  assert.match(d3.systemMessage, /WP-1\/R1/);
  assert.equal(L.counters.yields, 1);
  assert.ok(L.log.some((e) => /^gate\.yield WP-1\/R1/.test(e.event)));
  // woken again later in the same turn (background task): no new blocks for the same state
  const d4 = stop(L, { now: at(5) });
  assert.equal(d4.action, 'yield');
  assert.match(d4.systemMessage, /still open/);
  // recording the blocker releases the stop at once, and the owner is told
  blockReq(L, ctx(S1, at(6)), 'R1', 'needs the App Store key the owner holds', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const d5 = stop(L, { now: at(6) });
  assert.equal(d5.action, 'allow');
  assert.match(d5.systemMessage, /blocked: WP-1\/R1/);
  // a long chain of blocks while the agent makes progress keeps blocking: only an unchanged block
  // ignored three times lets the turn end (owner, 29 Nov). Claude Code's own cap (8 continuations
  // in a row) resets whenever the agent calls a tool, so it doesn't end a turn that is progressing.
  const M = fivePart(8);
  const actions = [];
  for (let i = 1; i <= 8; i++) {
    actions.push(stop(M, { now: at(2 + i / 10), stopHookActive: i > 1 }).action);
    if (i < 8) ok(M, `R${i}`);
  }
  assert.deepEqual(actions, Array(8).fill('block'));
});

test('failing test is not verified', () => {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    notePrompt(L, ctx(S1, at(0)));
    newPackage(L, ctx(), { title: 'Tests' });
    addReq(L, ctx(), 'WP-1', { text: 'the suite passes', check: 'node -e "process.exit(1)"' });
  });
  const r = verifyRun(p, ctx(S1, Date.now()), 'R1', undefined, { cwd: repo });
  assert.equal(r.exit, 1);
  assert.equal(r.verified, false);
  const d = update(p, (L) => stop(L, { now: Date.now() }));
  assert.equal(d.action, 'block');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R1']);
});

test('wait on R4 does not release independent R5', () => {
  const L = fivePart(5);
  for (const id of ['R1', 'R2', 'R3']) ok(L, id);
  waitReq(L, ctx(S1, at(2)), 'R4', { question: 'Blue or green?' });
  const d = stop(L, { now: at(3) });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R5']);
  assert.deepEqual(d.exempt.map((i) => i.ref), ['WP-1/R4']);
  ok(L, 'R5');
  const d2 = stop(L, { now: at(4), stopHookActive: true });
  assert.equal(d2.action, 'allow');
  assert.match(d2.systemMessage, /waiting on you: WP-1\/R4 "Blue or green\?"/);
});

test('blocked_by R4 exempts R6', () => {
  const L = fivePart(5);
  addReq(L, ctx(), 'WP-1', { text: 'part 6 needs part 4', blockedBy: ['R4'] });
  for (const id of ['R1', 'R2', 'R3']) ok(L, id);
  waitReq(L, ctx(S1, at(2)), 'R4', { question: 'Which API version?' });
  const d = stop(L, { now: at(3) });
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R5'], 'R5 is independent and runnable');
  assert.deepEqual(d.exempt.map((i) => i.ref).sort(), ['WP-1/R4', 'WP-1/R6']);
  assert.match(d.exempt.find((i) => i.ref === 'WP-1/R6').why, /blocked by WP-1\/R4/);
  // a blocked dependency exempts too, transitively
  addReq(L, ctx(), 'WP-1', { text: 'part 7 needs part 6', blockedBy: ['R6'] });
  ok(L, 'R5');
  const d2 = stop(L, { now: at(3.5) });
  assert.equal(d2.action, 'allow');
  assert.deepEqual(d2.exempt.map((i) => i.ref).sort(), ['WP-1/R4', 'WP-1/R6', 'WP-1/R7']);
});

test('expired wait blocks again', () => {
  const L = fivePart(1);
  waitReq(L, ctx(S1, at(2)), 'R1', { question: 'Blue or green?' });
  assert.equal(stop(L, { now: at(3) }).action, 'allow');
  // 30 minutes later, no new prompt: expired
  const late = stop(L, { now: at(33) });
  assert.equal(late.action, 'block');
  assert.match(late.reason, /WP-1\/R1 waiting \(wait expired\)/);
  // a fresh wait, then the owner replies: expired at the next prompt
  waitReq(L, ctx(S1, at(40)), 'R1', { question: 'Blue or green, final?' });
  assert.equal(stop(L, { now: at(41) }).action, 'allow');
  const waiting = notePrompt(L, ctx(S1, at(45)));
  assert.deepEqual(waiting.map((w) => w.ref), ['WP-1/R1'], 'the prompt hook can ask "does this answer R1?"');
  const d = stop(L, { now: at(46) });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R1']);
});

// Review round 1 (P2): a running job no longer extends a wait past 30 minutes (design v3:
// "a wait lasts until the next prompt or 30 minutes"); the earlier test asserted it did.
test('a background wait holds while its job is in flight, and ends when it is not', () => {
  const L = fivePart(1);
  waitReq(L, ctx(S1, at(2)), 'R1', { question: '', on: 'background', job: 'b7gif2eu2' });
  const live = [{ id: 'b7gif2eu2', type: 'shell', status: 'running', description: 'npm run build' }];
  assert.equal(stop(L, { now: at(25), backgroundTasks: live }).action, 'allow', 'in flight, within 30 min');
  const d = stop(L, { now: at(51), backgroundTasks: [] });
  assert.equal(d.action, 'block');
  assert.match(d.reason, /job no longer running/);
});

test('queued packages do not gate but are named; paused packages are exempt; hand-offs gate until claimed', () => {
  const L = fivePart(1);
  ok(L, 'R1');
  newPackage(L, ctx(S1, at(1.5)), { title: 'Docs pass', queued: true, why: "owner's order: after the parser" });
  addAsk(L, ctx(S1, at(1.6)), { text: 'one more thing: rename the button', source: 'prompt' });
  const d = stop(L);
  assert.deepEqual(d.open.map((i) => i.ref), ['A-2']);
  assert.match(d.reason, /Queued this turn without starting: WP-2 "Docs pass" \(why: owner's order: after the parser\)/);
  // paused by the owner
  const P = fivePart(1);
  // review round 2: the pause quote must be confirmed and about WP-1 (sorted into it)
  confirmed(addAsk(P, ctx(S1, at(0.5)), { text: 'pause this until Monday', source: 'prompt' }).ask);
  sortAsk(P, ctx(), 'A-2', { into: ['WP-1'] });
  pausePkg(P, ctx(), 'WP-1', { owner: 'pause this until Monday' });
  assert.equal(stop(P).action, 'allow');
  // Review round 1 (P1): an unclaimed hand-off stays gated in the handing session until a
  // claim commits (design v3 §1). This replaces the earlier "never blocks" behaviour. A wait
  // on the handed-off item is the legitimate way to stop meanwhile, and it is named.
  const H = fivePart(1);
  handoffPkg(H, ctx(S1, at(2)), 'WP-1', { next: 'finish R1' });
  const h1 = stop(H, { now: at(3) });
  assert.equal(h1.action, 'block');
  assert.match(h1.reason, /WP-1\/R1 open: "part 1" → handed off, not claimed yet/);
  waitReq(H, ctx(S1, at(4)), 'WP-1/R1', { question: 'Please open the new session and run wl claim WP-1' });
  const h2 = stop(H, { now: at(5) });
  assert.equal(h2.action, 'allow');
  assert.match(h2.systemMessage, /handed off, not claimed yet: WP-1/);
});

test('an allowed stop names what this turn queued, acknowledged or paused', () => {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101 };
  notePrompt(L, ctx(S1, at(0)));
  addAsk(L, ctx(S1, at(0)), { text: 'Here is the API doc for later, and pause the importer for now.', source: 'prompt' });
  newPackage(L, ctx(S1, at(1)), { title: 'Docs pass', queued: true, why: 'current package first' });
  sortAsk(L, ctx(S1, at(1)), 'A-1', { ack: 'reference material, nothing to do yet' });
  const d = stop(L, { now: at(2) });
  assert.equal(d.action, 'allow');
  assert.match(d.systemMessage, /queued: WP-1 "Docs pass" \(why: current package first\)/);
  assert.match(d.systemMessage, /acknowledged without work: A-1 "Here is the API doc for later, and paus…" \(reference material, nothing to do yet\)/);
  // the same note is not repeated at the next stop in this turn
  assert.equal(stop(L, { now: at(3) }).systemMessage, undefined);
  // a paused package shows its open count and the owner's words
  const P = fivePart(2);
  // review round 2: the pause quote must be confirmed and about WP-1 (sorted into it)
  confirmed(addAsk(P, ctx(S1, at(0.5)), { text: 'pause this until Monday', source: 'prompt' }).ask);
  sortAsk(P, ctx(), 'A-2', { into: ['WP-1'] });
  pausePkg(P, ctx(), 'WP-1', { owner: 'pause this until Monday' });
  assert.match(stop(P).systemMessage, /paused: WP-1 \(2 open; owner: "pause this until Monday"\)/);
});

test("a package holding the owner's asks needs a mandatory requirement", () => {
  const L = emptyLedger();
  notePrompt(L, ctx(S1, at(0)));
  addAsk(L, ctx(S1, at(0)), { text: 'Add the export button.', source: 'prompt' });
  newPackage(L, ctx(), { title: 'Export', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'export button', optional: true });
  const d = stop(L);
  assert.equal(d.action, 'block');
  assert.match(d.reason, /WP-1 has only optional requirements: "Export" → its asks \(A-1\) need at least one mandatory requirement/);
  // a package of the agent's own ideas (no asks) may be all optional
  newPackage(L, ctx(), { title: 'Ideas' });
  addReq(L, ctx(), 'WP-2', { text: 'maybe a dark icon', optional: true });
  addReq(L, ctx(), 'WP-1', { text: 'export button works' });
  ok(L, 'WP-1/R2');
  assert.equal(stop(L, { now: at(3) }).action, 'allow');
});

test('the same stop seen twice within a second (hooks registered twice) is answered once', () => {
  const L = fivePart(1);
  const a = stop(L, { now: at(2), mark: 1234 });
  const b = stop(L, { now: at(2) + 300, mark: 1234 });
  assert.equal(a.action, 'block');
  assert.equal(b.action, 'block');
  assert.equal(b.duplicate, true);
  assert.equal(L.counters.blocks, 1, 'counted once');
  // a real second stop follows the agent's reply, so the transcript has grown
  const c = stop(L, { now: at(2) + 600, mark: 2000, stopHookActive: true });
  assert.equal(c.duplicate, undefined);
  assert.equal(L.counters.blocks, 2);
});

test('an empty package gates until it has requirements; output is capped at 8 items', () => {
  const L = emptyLedger();
  notePrompt(L, ctx(S1, at(0)));
  newPackage(L, ctx(), { title: 'Empty' });
  const d = stop(L);
  assert.equal(d.action, 'block');
  assert.match(d.reason, /WP-1 has no requirements → wl req WP-1 "<text>"/);
  const M = fivePart(12);
  const dm = stop(M);
  assert.equal(dm.open.length, 12);
  assert.equal((dm.reason.match(/^• /gm) ?? []).length, 8);
  assert.match(dm.reason, /…and 4 more \(wl status\)/);
});

test('unsorted and approval asks block; acknowledgements do not', () => {
  const L = emptyLedger();
  notePrompt(L, ctx(S1, at(0)));
  addAsk(L, ctx(S1, at(0)), { text: 'thanks', source: 'prompt', status: 'ack' });
  assert.equal(stop(L).action, 'allow');
  addAsk(L, ctx(S1, at(1)), { text: 'yes go ahead', source: 'prompt', status: 'approval' });
  const d = stop(L);
  assert.equal(d.action, 'block');
  assert.match(d.reason, /A-2 approval: "yes go ahead" → record what it approves: wl sort A-2 --into WP-n\/Rn/);
  // another session's asks never gate this one
  assert.equal(stop(L, { session: S2 }).action, 'allow');
});
