import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, FIXTURES } from './helpers.js';
import { ledgerPaths, update, readLedger, emptyLedger } from '../lib/store.js';
import { sweepTranscript, ownerMessage } from '../lib/sweep.js';

const S = 'f1e2d3c4-0000-4000-8000-000000000001';
const ctx = () => ({ session: S, pid: 1, now: Date.parse('2026-11-28T01:05:00Z') });

function setup() {
  const d = tmpDir();
  const transcript = path.join(d, `${S}.jsonl`);
  fs.copyFileSync(path.join(FIXTURES, 'transcript-start.jsonl'), transcript);
  const p = ledgerPaths(path.join(d, 'agent-ledger'));
  return { d, transcript, p };
}
const sweep = (p, transcript) => update(p, (L) => sweepTranscript(L, ctx(), { file: transcript }));

test('first contact sets the cursor to EOF and captures nothing', () => {
  const { transcript, p } = setup();
  const r = sweep(p, transcript);
  assert.equal(r.first, true);
  assert.deepEqual(r.captured, []);
  const L = readLedger(p);
  assert.equal(L.sweep[transcript].offset, fs.statSync(transcript).size);
  assert.equal(L.asks.length, 0);
});

// Review round 1 (P2): the queued message and the later typed event with the same text are
// now two asks: nothing in the transcript proves they are one event (the old test merged them).
test('typed, queued, tool_result, meta, sidechain, compact, peer and task events; a typed repeat stays separate', () => {
  const { transcript, p } = setup();
  sweep(p, transcript);
  fs.appendFileSync(transcript, fs.readFileSync(path.join(FIXTURES, 'transcript-events.jsonl')));
  const r = sweep(p, transcript);
  const texts = r.captured.map((a) => [a.source, a.text]);
  assert.deepEqual(texts, [
    ['prompt', 'Please add a dark mode toggle to Settings and keep the current colours as the default.'],
    ['queued', 'Also make the toggle remember its state across launches.'],
    ['prompt', 'Also make the toggle remember its state across launches.'],
    ['prompt', 'Then write the release note for it.'],
  ]);
  const L = readLedger(p);
  assert.equal(L.asks.length, 4, 'two events with the same text are two asks');
  assert.equal(L.asks[1].uuid, 'q-1');
  assert.equal(L.asks[0].at, '2026-11-28T01:00:00.000Z', 'asks carry the event time');
  assert.equal(L.sweep[transcript].offset, fs.statSync(transcript).size, 'cursor committed with the rows');
  assert.equal(L.sweep[transcript].last_uuid, 'u-peer-1');
  // sweeping again captures nothing new
  assert.deepEqual(sweep(p, transcript).captured, []);
  assert.equal(readLedger(p).asks.length, 4);
});

test('a partial last line is skipped until it is complete', () => {
  const { transcript, p } = setup();
  sweep(p, transcript);
  const line = JSON.stringify({ type: 'user', uuid: 'u-part-1', timestamp: '2026-11-28T01:06:00.000Z', sessionId: S, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: 'Ship it to TestFlight after the review.' } });
  const cut = 40;
  fs.appendFileSync(transcript, line.slice(0, cut));
  const before = fs.statSync(transcript).size;
  assert.deepEqual(sweep(p, transcript).captured, []);
  assert.equal(readLedger(p).sweep[transcript].offset, before - cut, 'cursor stays before the partial line');
  fs.appendFileSync(transcript, line.slice(cut) + '\n');
  const r = sweep(p, transcript);
  assert.deepEqual(r.captured.map((a) => a.text), ['Ship it to TestFlight after the review.']);
});

// Review round 1 (P3): this test used to expect the replacement's new event to be discarded
// (cursor reset to EOF). A replaced transcript is now replayed with event dedupe instead.
test('a replaced (shorter) transcript is replayed: new events captured, old ones not twice', () => {
  const { transcript, p } = setup();
  sweep(p, transcript);
  fs.appendFileSync(transcript, fs.readFileSync(path.join(FIXTURES, 'transcript-events.jsonl')));
  sweep(p, transcript);
  const before = readLedger(p).asks.length;
  fs.writeFileSync(transcript, '{"type":"user","uuid":"new-1","origin":{"kind":"human"},"message":{"role":"user","content":"x"}}\n');
  const r = sweep(p, transcript);
  assert.equal(r.replaced, true);
  assert.deepEqual(r.captured.map((a) => a.text), ['x']);
  const L = readLedger(p);
  assert.equal(L.asks.length, before + 1);
  assert.equal(L.sweep[transcript].offset, fs.statSync(transcript).size);
  assert.ok(L.log.some((e) => /transcript replaced \(shorter than the cursor/.test(e.event)));
});

test('a missing transcript is not an error, and its cursor starts at 0 when it appears', () => {
  const d = tmpDir();
  const transcript = path.join(d, 'later.jsonl');
  const L = emptyLedger();
  const r = sweepTranscript(L, ctx(), { file: transcript });
  assert.equal(r.missing, true);
  assert.equal(L.sweep[transcript].offset, 0);
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'n1', timestamp: '2026-11-28T01:00:00Z', origin: { kind: 'human' }, message: { role: 'user', content: 'first words in a new session' } }) + '\n');
  assert.deepEqual(sweepTranscript(L, ctx(), { file: transcript }).captured.map((a) => a.text), ['first words in a new session']);
});

test('ownerMessage filters by origin, meta flags and system markers', () => {
  assert.equal(ownerMessage({ type: 'user', origin: { kind: 'human' }, message: { content: '<task-notification>x' } }), null);
  assert.equal(ownerMessage({ type: 'user', message: { content: 'Stop hook feedback: blocked' } }), null);
  assert.equal(ownerMessage({ type: 'user', origin: { kind: 'human' }, message: { content: [{ type: 'image' }, { type: 'text', text: 'see this' }] } }).text, 'see this');
  assert.equal(ownerMessage({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'plain string prompt' } }).source, 'queued');
  assert.equal(ownerMessage({ type: 'attachment', attachment: { type: 'edited_text_file' } }), null);
  assert.equal(ownerMessage({ type: 'user', origin: { kind: 'human' }, message: { content: '   ' } }), null);
});

test('a classifier can set the status of swept asks', () => {
  const { transcript, p } = setup();
  sweep(p, transcript);
  fs.appendFileSync(transcript, fs.readFileSync(path.join(FIXTURES, 'transcript-events.jsonl')));
  const r = update(p, (L) => sweepTranscript(L, ctx(), { file: transcript, classify: (text) => (text.startsWith('Then') ? 'approval' : 'unsorted') }));
  // four asks since review round 1 (the typed repeat of the queued message stays separate)
  assert.deepEqual(r.captured.map((a) => a.status), ['unsorted', 'unsorted', 'unsorted', 'approval']);
});
