// Tests first for WP-1/R24: the check of what a cursor read goes on where the last check stopped
// (WP-1/R18), so after one short sweep checked segment 0, a line rewritten in segment 0 was never
// checked again: the next sweep checked segment 1, cleared the pending state, read no ask and let
// the Stop allow. A segment checked before the file last changed must be checked again before the
// pending state clears.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { emptyLedger } from '../lib/store.js';
import { touchSession, short } from '../lib/model.js';
import { sweepTranscript } from '../lib/sweep.js';
import { stopGate } from '../lib/gate.js';
import { asYoungAsAHook, tmpDir } from './helpers.js';

asYoungAsAHook();

const S = 'sess-r24-1111';

test('WP-1/R24 a line rewritten in a segment an earlier short sweep checked is found by the next sweep: its owner ask is read, and the Stop does not allow', () => {
  const f = path.join(tmpDir('wl-r24-'), 'transcript.jsonl');
  const filler = (i) => `${JSON.stringify({ type: 'assistant', uuid: `f-${i}`, sessionId: S, message: { content: 'x'.repeat(1000) } })}\n`;
  const lines = Array.from({ length: 19000 }, (_, i) => filler(i)); // ~20 MB: two whole 8 MiB segments and a tail
  fs.writeFileSync(f, lines.join(''));
  const L = emptyLedger();
  touchSession(L, { session: S, pid: 1, now: Date.now() - 3600 * 1000 });
  const ctx = () => ({ session: S, pid: 1, now: Date.now() });
  const append = (uuid) => fs.appendFileSync(f, `${JSON.stringify({ type: 'assistant', uuid, sessionId: S, message: { content: 'ok' } })}\n`);
  sweepTranscript(L, ctx(), { file: f }); // first contact, with time: the cursor at the end, its digests made
  // a short sweep after an append checks segment 0 and leaves segment 1 for later
  append('a-1');
  const a = sweepTranscript(L, ctx(), { file: f, deadline: Date.now() });
  assert.equal(a.pending, true, 'segment 1 is not checked yet');
  // then line 100 (inside segment 0) is rewritten, at the same length, into an owner ask, and a line is appended
  const at = lines.slice(0, 100).join('').length;
  const owner = (pad) => `${JSON.stringify({ type: 'user', uuid: 'r24-inserted', timestamp: new Date().toISOString(), sessionId: S, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: `Delete the old exports too.${' '.repeat(pad)}` } })}\n`;
  const line = owner(lines[100].length - owner(0).length);
  assert.equal(line.length, lines[100].length);
  const fd = fs.openSync(f, 'r+');
  fs.writeSync(fd, Buffer.from(line), 0, line.length, at);
  fs.closeSync(fd);
  append('a-2');
  const b = sweepTranscript(L, ctx(), { file: f, deadline: Date.now() });
  const seen = JSON.stringify({ replaced: b.replaced, pending: b.pending, asks: L.asks.map((x) => x.text.trim()) });
  assert.ok(L.asks.some((x) => x.text.startsWith('Delete the old exports too.')), `the rewritten line's owner ask: ${seen}`);
  // and the Stop holds (the hold the Stop hook gives the gate while the read is pending, lib/hooks.js)
  const unread = b.pending ? { ref: 'transcript', state: 'unread', why: "this session's transcript was not read to its end", fix: 'wl sweep (reads it to the end), then stop again', progress: `${short(S)}@${L.sweep[f].offset}` } : null;
  assert.equal(stopGate(L, ctx(), { mark: fs.statSync(f).size, unread }).action, 'block', seen);
});

// Round 10 (Codex on a542cefc). P1: a rewrite that keeps the size and the modification time (only
// the change time moves) let the round go on and the Stop allow with no ask. P2: restarting the
// round on every change kept a growing transcript pending at every short Stop.

/**
 * A transcript of `n` filler lines (19000: ~20 MB, two whole 8 MiB segments) read once with time
 * (`mtime`, whole seconds: its modification time before that read, so it can be put back exactly).
 */
function readOnce(session, n = 19000, { mtime } = {}) {
  const f = path.join(tmpDir('wl-r24-r10-'), 'transcript.jsonl');
  const filler = (i) => `${JSON.stringify({ type: 'assistant', uuid: `f-${i}`, sessionId: session, message: { content: 'x'.repeat(1000) } })}\n`;
  const lines = Array.from({ length: n }, (_, i) => filler(i));
  fs.writeFileSync(f, lines.join(''));
  if (mtime !== undefined) fs.utimesSync(f, mtime, mtime);
  const L = emptyLedger();
  touchSession(L, { session, pid: 1, now: Date.now() - 3600 * 1000 });
  const ctx = () => ({ session, pid: 1, now: Date.now() });
  const append = (uuid) => fs.appendFileSync(f, `${JSON.stringify({ type: 'assistant', uuid, sessionId: session, message: { content: 'ok' } })}\n`);
  const sweep = (deadline) => sweepTranscript(L, ctx(), { file: f, ...(deadline === undefined ? {} : { deadline }) });
  sweep(); // first contact, with time: the cursor at the end, its digests made
  // line `i` (100: in segment 0) rewritten at the same length into an owner ask
  const rewrite = (i = 100) => {
    const owner = (pad) => `${JSON.stringify({ type: 'user', uuid: `r24-r10-${session}`, timestamp: new Date().toISOString(), sessionId: session, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: `Delete the old exports too.${' '.repeat(pad)}` } })}\n`;
    const line = owner(lines[i].length - owner(0).length);
    assert.equal(line.length, lines[i].length);
    const fd = fs.openSync(f, 'r+');
    fs.writeSync(fd, Buffer.from(line), 0, line.length, lines.slice(0, i).join('').length);
    fs.closeSync(fd);
  };
  // the Stop on what the sweep left (the hold the Stop hook gives the gate while it is pending)
  const stop = (b) => {
    const unread = b.pending ? { ref: 'transcript', state: 'unread', why: "this session's transcript was not read to its end", fix: 'wl sweep (reads it to the end), then stop again', progress: `${short(session)}@${L.sweep[f].offset}` } : null;
    return stopGate(L, ctx(), { mark: fs.statSync(f).size, unread }).action;
  };
  const asked = () => L.asks.some((x) => x.text.startsWith('Delete the old exports too.'));
  const seen = (b) => JSON.stringify({ replaced: b.replaced, pending: b.pending, round: L.sweep[f].round ?? null, asks: L.asks.map((x) => x.text.trim()) });
  return { f, L, append, sweep, rewrite, stop, asked, seen };
}

test('WP-1/R24 round 10: a line rewritten in place after a short check, its size and modification time kept (only its change time moves), is found: its owner ask is read and the Stop does not allow', () => {
  const { f, append, sweep, rewrite, stop, asked, seen } = readOnce('sess-r24-r10-p1');
  // a short sweep after an append checks segment 0; the modification time is a whole second, so it can be put back exactly
  append('a-1');
  const T = Math.floor(Date.now() / 1000) - 60;
  fs.utimesSync(f, T, T);
  assert.equal(sweep(Date.now()).pending, true, 'segment 1 is not checked yet');
  const before = fs.statSync(f);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // past a coarse clock's tick, so the change time moves
  rewrite(); // nothing appended
  fs.utimesSync(f, T, T);
  const after = fs.statSync(f);
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs], 'the size and modification time the last sweep saw');
  assert.notEqual(after.ctimeMs, before.ctimeMs, 'only the change time moved');
  const b = sweep(Date.now());
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b)}`);
  assert.equal(stop(b), 'block', seen(b));
});

test('WP-1/R24 round 10: ordinary appends between short sweeps let the round finish: with two whole segments the hold clears on the second short sweep, and is never kept two sweeps in a row', () => {
  const { append, sweep } = readOnce('sess-r24-r10-p2');
  const pending = [];
  for (let i = 0; i < 5; i++) {
    append(`a-${i}`); // a line before each short sweep, as a working session writes
    pending.push(sweep(Date.now()).pending);
  }
  assert.equal(pending.indexOf(false), 1, `pending after each of five short sweeps: ${pending.join(', ')}`);
  assert.ok(!pending.some((p, i) => p && pending[i + 1]), `pending after each of five short sweeps: ${pending.join(', ')}`);
});

test('WP-1/R24 round 10: once short sweeps took a round past two segments, a sweep with time after an append checks every segment that round checked again: a line rewritten in segment 0 is found', () => {
  const { f, L, append, sweep, rewrite, stop, asked, seen } = readOnce('sess-r24-r10-time', 24000); // ~26 MB: three whole segments
  append('a-1');
  sweep(Date.now());
  append('a-2');
  const b0 = sweep(Date.now());
  assert.equal(L.sweep[f].round?.at, 2, `two short sweeps with an append before each check segments 0 and 1: ${seen(b0)}`);
  rewrite();
  append('a-3');
  const b = sweep(); // with time
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b)}`);
  assert.equal(stop(b), 'block', seen(b));
});

// Round 11 (Codex on a656df50). P1: a round whose short sweeps checked a segment before a later
// change (a rewrite there with an append) ended, the Stop allowed, and nothing looked again, not
// even an unlimited sweep of the unchanged transcript. P1: a cursor an older wl kept, with no
// change time, took one in on its first sweep without checking what it had read.

/** Two short sweeps with an append before each check segments 0 and 1 of three; then a third, as Codex ran it. */
function threeShort(session, { rewriteFirst }) {
  const r = readOnce(session, 24000); // ~26 MB: three whole segments
  r.append('a-1');
  r.sweep(Date.now());
  r.append('a-2');
  r.sweep(Date.now());
  if (rewriteFirst) r.rewrite(); // segment 0, checked by the first short sweep
  r.append('a-3');
  return { ...r, b3: r.sweep(Date.now()) };
}

test('WP-1/R24 round 11: a round that checked segment 0 before the last change does not let the Stop allow when it ends: two short sweeps check segments 0 and 1, segment 0 is rewritten and a line appended, the third short sweep holds, and a later unlimited sweep of the unchanged transcript reads the ask', () => {
  const { sweep, stop, asked, seen, b3 } = threeShort('sess-r24-r11-a', { rewriteFirst: true });
  assert.equal(stop(b3), 'block', `the third short sweep: ${seen(b3)}`);
  const b = sweep(); // unlimited, as wl sweep; nothing changed since
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b)}`);
  assert.equal(stop(b), 'block', seen(b));
});

test('WP-1/R24 round 11: after such a round the next short sweep checks again from segment 0 with no change needed: the rewritten line is found', () => {
  const { sweep, stop, asked, seen, b3 } = threeShort('sess-r24-r11-b', { rewriteFirst: true });
  const b = sweep(Date.now()); // short, nothing changed since the third
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b3)} then ${seen(b)}`);
  assert.equal(stop(b), 'block', seen(b));
});

test('WP-1/R24 round 11: with no rewrite, the third short sweep holds too, and once the transcript stops growing three short sweeps check every segment again and the hold clears', () => {
  const { sweep, b3 } = threeShort('sess-r24-r11-c', { rewriteFirst: false });
  const pending = [b3.pending];
  for (let i = 0; i < 3; i++) pending.push(sweep(Date.now()).pending);
  assert.equal(pending[0], true, `pending after the third short sweep, then after three with no change: ${pending.join(', ')}`);
  assert.equal(pending[3], false, `pending after the third short sweep, then after three with no change: ${pending.join(', ')}`);
});

test('WP-1/R24 round 11: a cursor an older wl kept, with no change time, checks what it read before it takes one: a line rewritten at the same size with the modification time put back is read by the next unlimited sweep', () => {
  const T = Math.floor(Date.now() / 1000) - 60;
  const { f, L, sweep, rewrite, stop, asked, seen } = readOnce('sess-r24-r11-d', 19000, { mtime: T });
  delete L.sweep[f].ctime; // as an older wl kept it
  rewrite();
  fs.utimesSync(f, T, T);
  assert.deepEqual([fs.statSync(f).size, fs.statSync(f).mtimeMs], [L.sweep[f].size, L.sweep[f].mtime], 'the size and modification time the cursor holds');
  const b1 = sweep();
  const b2 = sweep();
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b1)} then ${seen(b2)}`);
  assert.equal(stop(b2), 'block', seen(b2));
});

test('WP-1/R24 round 11: so does a short sweep: a cursor with no change time checks again from segment 0 and holds the Stop until a line rewritten in segment 1 is found', () => {
  const T = Math.floor(Date.now() / 1000) - 60;
  const { f, L, sweep, rewrite, stop, asked, seen } = readOnce('sess-r24-r11-e', 19000, { mtime: T });
  delete L.sweep[f].ctime;
  rewrite(10000); // segment 1
  fs.utimesSync(f, T, T);
  const b1 = sweep(Date.now());
  assert.equal(stop(b1), 'block', `the first short sweep: ${seen(b1)}`);
  const b2 = sweep(Date.now());
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b1)} then ${seen(b2)}`);
  assert.equal(stop(b2), 'block', seen(b2));
});

test('WP-1/R24 round 11: an unlimited sweep (wl sweep) checks every segment even when the file looks unchanged: a rewrite the cursor took in unchecked (its size and times as the file has them) is found', () => {
  const T = Math.floor(Date.now() / 1000) - 60;
  const { f, L, sweep, rewrite, stop, asked, seen } = readOnce('sess-r24-r11-f', 19000, { mtime: T });
  rewrite();
  fs.utimesSync(f, T, T);
  L.sweep[f].ctime = fs.statSync(f).ctimeMs; // as if a sweep had taken the change in without checking it
  const b = sweep();
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b)}`);
  assert.equal(stop(b), 'block', seen(b));
});

// Round 12 (Codex on f24baa3e). P1: a round an older wl saved has a change time and no `dirty`
// (it never kept one), so the new code trusted its earlier checks: the first short sweep checked
// the last segment, ended the round, read no ask and let the Stop allow.

test('WP-1/R24 round 12: a round an older wl saved (no `dirty`) starts again from segment 0: segment 0, rewritten after that round checked it, is read by the first short sweep, and the Stop does not allow', () => {
  const { f, L, append, sweep, rewrite, stop, asked, seen } = readOnce('sess-r24-r12', 32000); // ~35 MB: four whole segments
  for (const i of [1, 2, 3]) {
    append(`a-${i}`);
    sweep(Date.now());
  }
  const cur = L.sweep[f];
  assert.deepEqual([cur.segs.length, cur.round?.at], [4, 3], `three short sweeps with an append before each take the round to segment 3: ${JSON.stringify(cur.round)}`);
  // as 405581d left it in Codex's probe: segment 0 rewritten after the round checked it, the round
  // at 3 with no `dirty`, and the file's size and times as that wl's last sweep recorded them
  rewrite();
  const st = fs.statSync(f);
  cur.round = { at: 3 };
  Object.assign(cur, { size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs });
  const b = sweep(Date.now());
  assert.ok(asked(), `the rewritten line's owner ask: ${seen(b)}`);
  assert.equal(stop(b), 'block', seen(b));
});
