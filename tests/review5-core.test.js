// Regression tests for review round 5 (docs/review-codex-round5.md) on the ledger's core: Stop
// with owner bytes unaccounted for, holds under contention and for a newer format, the gate and
// close's evidence predicate, quote boundaries and negation, event times, ambiguous waits,
// out-of-order import receipts, and approvals across lineage. Each test failed on the code
// before its fix. Helpers live in this file (tests/helpers.js is shared).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { emptyLedger, ledgerPaths, LEDGER_VERSION } from '../lib/store.js';
import { addAsk, newPackage, addReq, deferReq, cancelReq, pausePkg, touchSession, waitReq } from '../lib/model.js';
import { recordAnswers } from '../lib/answers.js';
import { sweepTranscript } from '../lib/sweep.js';
import { collectItems, stopGate } from '../lib/gate.js';
import { statusText } from '../lib/render.js';
import { confirmed, gitRepo, runWl, hostTranscript, typedEvent, tmpDir, onShortBudget } from './helpers.js';

const S1 = 'sess-r5-1111';
const T0 = Date.parse('2026-11-29T12:00:00Z');
const at = (ms, session = S1, pid = 1) => ({ session, pid, now: T0 + ms });

/** WP-1 with R1 and R2, made in the turn of the owner's first message; then the owner says `said`. */
function twoParts(...said) {
  const L = emptyLedger();
  touchSession(L, at(0));
  confirmed(addAsk(L, at(0), { text: 'Make the two deliverables.', source: 'prompt', capture: 'hook' }).ask);
  newPackage(L, at(10), { title: 'Two deliverables', from: ['A-1'] });
  addReq(L, at(20), 'WP-1', { text: 'first deliverable' });
  addReq(L, at(30), 'WP-1', { text: 'second deliverable' });
  said.forEach((text, i) => confirmed(addAsk(L, at(100 + i), { text, source: 'prompt', capture: 'hook' }).ask));
  return { L, c: at(200), R: (n) => L.packages[0].requirements[n - 1] };
}

/**
 * A repo whose session has a host transcript, as Claude Code writes it: owner(text) runs the
 * prompt hook and then records the typed event; hook() and wl() run bin/wl as the host and the
 * agent do; stop() runs the Stop hook.
 */
function hostRepo({ session = S1, pid = '999951' } = {}) {
  const repo = gitRepo();
  const t = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}, sess = session, tp = t, extraEnv = {}) => runWl(['hook', event], { cwd: repo, env: { ...env, ...extraEnv }, input: JSON.stringify({ session_id: sess, cwd: repo, transcript_path: tp, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => { const r = hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text }); typedEvent(t, text, { sessionId: session }); return r; };
  const stop = (extra = {}, extraEnv = {}) => JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false, ...extra }, session, t, extraEnv).stdout || '{}');
  const ledgerFile = path.join(repo, '.git', 'agent-ledger', 'ledger.json');
  const ledger = () => JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, t, env, hook, wl, owner, stop, ledger, ledgerFile };
}

// ---------- P1-4: a quote keeps whole words and references, and never says the opposite ----------

test('R5 quotes: a passage must not cut through a reference or a word ("Cancel WP-1/R10" never yields "Cancel WP-1/R1")', () => {
  const { L, c, R } = twoParts('Cancel WP-1/R10 when it exists.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Cancel WP-1/R1' }), /cuts through a word or a reference/);
  assert.equal(R(1).state, 'open');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'ancel WP-1/R10 when it' }), /cuts through a word or a reference/);
  // a passage on whole words still counts
  const { L: L2, c: c2, R: R2 } = twoParts('Cancel WP-1/R1 now, we have enough.');
  cancelReq(L2, c2, 'WP-1/R1', { owner: 'Cancel WP-1/R1 now' });
  assert.equal(R2(1).state, 'cancelled');
});

test('R5 quotes: words that negate the operation never approve it ("do not cancel", "don\'t defer", "never pause")', () => {
  const { L, c, R } = twoParts('Do not cancel WP-1/R1, it is still needed.', "Don't defer the second deliverable.", 'Never pause WP-1 while the demo runs.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Do not cancel WP-1/R1, it is still needed' }), /says not to cancel/);
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: "Don't defer the second deliverable" }), /says not to defer/);
  assert.throws(() => pausePkg(L, c, 'WP-1', { owner: 'Never pause WP-1 while the demo runs' }), /says not to pause/);
  assert.deepEqual([R(1).state, R(2).state, L.packages[0].state], ['open', 'open', 'active']);
  // and the refusal never suggests the negated clause as the words to quote
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Do not cancel WP-1/R1, it is still needed' }), (e) => !/--owner "Do not cancel/.test(e.message));
});

// ---------- P1-6: an answer decides only for exactly one eligible wait ----------

const outputOpts = (question) => [{ question, options: [{ label: 'Grid' }, { label: 'List' }] }];

test('R5 answers: one answer never decides between two identical waits; both gate again and it stays unsorted', () => {
  for (const via of ['sweep', 'hook then sweep']) {
    const { L, R } = twoParts();
    waitReq(L, at(40), 'WP-1/R1', { question: 'Which output?' });
    waitReq(L, at(41), 'WP-1/R2', { question: 'Which output?' });
    const answer = (ms, sweep) => recordAnswers(L, at(ms), { toolUseId: 'toolu_amb', eventId: 'ev-amb', at: T0 + ms, questions: outputOpts('Which output?'), answers: { 'Which output?': 'Grid' }, ...(sweep ? { via: 'sweep' } : {}) });
    const said = via === 'sweep' ? answer(50, true) : (answer(50, false), answer(60, true));
    assert.deepEqual([R(1).decisions ?? [], R(2).decisions ?? []], [[], []], via);
    assert.deepEqual([R(1).state, R(2).state], ['open', 'open'], `${via}: both waits end, so each gates again`);
    assert.deepEqual(L.asks.filter((a) => a.source === 'answer').map((a) => a.status), ['unsorted'], via);
    if (via === 'sweep') assert.match(said.join(' '), /WP-1\/R1 or WP-1\/R2/);
  }
});

// ---------- P1-5: an event's time is its own timestamp in the transcript ----------

test("R5 time: an answer read late keeps its own event time, so it can't approve work founded after it", () => {
  const { L, R } = twoParts();
  // turn 2 at +1000 founds R3
  confirmed(addAsk(L, at(1000), { text: 'Also add a third deliverable.', source: 'prompt', capture: 'hook' }).ask);
  addReq(L, at(1010), 'WP-1', { text: 'third deliverable' });
  // an answer the owner gave at +500, before turn 2, reaches the ledger only now, read by the sweep
  const q = [{ question: 'What about the old plan?', options: [{ label: 'Cancel it' }, { label: 'Keep it' }] }];
  recordAnswers(L, at(5000), { toolUseId: 'toolu_late', eventId: 'ev-late', at: T0 + 500, questions: q, answers: { 'What about the old plan?': 'Cancel it' }, via: 'sweep' });
  assert.equal(L.asks.find((a) => a.uuid?.startsWith('toolu_late#')).at, new Date(T0 + 500).toISOString());
  assert.throws(() => cancelReq(L, at(6000), 'WP-1/R3', { owner: 'Cancel it' }), /before WP-1\/R3 existed/);
  assert.equal(L.packages[0].requirements[2].state, 'open');
  cancelReq(L, at(6000), 'WP-1/R1', { owner: 'Cancel it' }); // made before the answer: it may (shown to the owner)
  assert.equal(R(1).state, 'cancelled');
});

test("R5 time: an owner event the transcript records with no time can't approve anything that depends on time", () => {
  const { L, R } = twoParts();
  const f = path.join(tmpDir(), 'notime.jsonl');
  fs.writeFileSync(f, '');
  sweepTranscript(L, at(300), { file: f });
  fs.appendFileSync(f, JSON.stringify({ type: 'attachment', uuid: 'q-notime', isSidechain: false, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'Cancel the second deliverable now.' } }) + '\n');
  sweepTranscript(L, at(400), { file: f });
  const a = L.asks.find((x) => x.uuid === 'q-notime');
  assert.equal(a?.at_unknown, true);
  assert.throws(() => cancelReq(L, at(500), 'WP-1/R2', { owner: 'Cancel the second deliverable now' }), /records no time for A-\d+/);
  assert.equal(R(2).state, 'open');
});

// ---------- P1-7: each import revision waits for its own receipt ----------

/** The host's record of a hook's output, which is what confirms an import's receipt. */
const hookOutputLine = (text, ms) => JSON.stringify({ type: 'attachment', uuid: `att-${ms}`, timestamp: new Date(T0 + ms).toISOString(), isSidechain: false, attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [text] } }) + '\n';

test('R5 imports: revisions whose receipts arrive out of order each stay an ask until their own receipt, and both gate', () => {
  const L = emptyLedger();
  touchSession(L, at(0));
  const base = { source: 'review-page', ref: 'rp-5', capture: 'hook' };
  const csv = addAsk(L, at(0), { ...base, text: 'Export the rows as CSV.', receipt: 'wl-import:aaaaaaaaaaaa' }).ask;
  const json = addAsk(L, at(10), { ...base, text: 'Export the rows as JSON too.', receipt: 'wl-import:bbbbbbbbbbbb' }).ask;
  const f = path.join(tmpDir(), 'imports.jsonl');
  fs.writeFileSync(f, '');
  sweepTranscript(L, at(20), { file: f });
  fs.appendFileSync(f, hookOutputLine('wl: imported A-2 (unsorted, receipt wl-import:bbbbbbbbbbbb)', 30)); // the second revision's receipt first
  sweepTranscript(L, at(40), { file: f });
  assert.ok(json.confirmed);
  assert.deepEqual([csv.status, csv.confirmed ?? null], ['unsorted', null], 'a distinct payload stays provisional, never superseded');
  fs.appendFileSync(f, hookOutputLine('wl: imported A-1 (unsorted, receipt wl-import:aaaaaaaaaaaa)', 50));
  sweepTranscript(L, at(60), { file: f });
  assert.ok(csv.confirmed);
  assert.deepEqual(collectItems(L, S1, { now: T0 + 70 }).open.map((i) => i.ref).sort(), [csv.id, json.id].sort());
  // a row an older version superseded reopens when its own receipt proves it genuine, and gates
  const old = addAsk(L, at(70), { ...base, text: 'Export the rows as XML.', receipt: 'wl-import:cccccccccccc' }).ask;
  Object.assign(old, { status: 'duplicate', dup_of: json.id });
  fs.appendFileSync(f, hookOutputLine('wl: imported A-3 (unsorted, receipt wl-import:cccccccccccc)', 80));
  sweepTranscript(L, at(90), { file: f });
  assert.deepEqual([old.status, old.dup_of ?? null, !!old.confirmed], ['unsorted', null, true]);
  assert.ok(collectItems(L, S1, { now: T0 + 100 }).open.some((i) => i.ref === old.id));
});

// ---------- P1-1: Stop never allows with owner bytes unaccounted for ----------

/** A message the owner queued while the agent worked: only the transcript records it. */
const queuedLine = (text, sessionId, ts = new Date().toISOString()) => JSON.stringify({ type: 'attachment', uuid: `q-${Math.random()}`, timestamp: ts, sessionId, isSidechain: false, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: text } }) + '\n';

test('R5 unread: a malformed owner-looking line holds the Stop until it is read or cleared, and the clearing is shown', () => {
  const { t, wl, stop } = hostRepo({ pid: '999956' });
  fs.appendFileSync(t, '{"type":"user","uuid":"bad-1","sessionId":"' + S1 + '","origin":{"kind":"human"},"message":{"content":"Also export the rows as CS\n');
  const held = stop();
  assert.equal(held.decision, 'block', JSON.stringify(held));
  assert.match(held.reason, /the line at byte \d+ could not be read/);
  const offset = Number(/--clear (\d+)/.exec(held.reason)?.[1]);
  assert.ok(Number.isInteger(offset), held.reason);
  assert.equal(stop({ stop_hook_active: true }).decision, 'block', 'it is kept until it is dealt with');
  assert.notEqual(wl('sweep', '--clear', String(offset)).code, 0, 'clearing needs the reason');
  const r = wl('sweep', '--clear', String(offset), '--why', 'it asked for a CSV export: recorded as A-2');
  assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
  const after = stop();
  assert.equal(after.decision, undefined, JSON.stringify(after));
  assert.match(after.systemMessage ?? '', /cleared .*byte \d+.*recorded as A-2/);
});

test('R5 unread: an owner line still being written, longer than a chunk, holds the Stop', () => {
  const { t, stop } = hostRepo({ pid: '999957' });
  fs.appendFileSync(t, `{"type":"user","uuid":"long-1","sessionId":"${S1}","origin":{"kind":"human"},"message":{"content":"${'x'.repeat(33 * 1024 * 1024)}`);
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out).slice(0, 300));
  assert.match(out.reason, /not read to its end/);
});

test('R5 unread: an ask appended after the Stop sampled the size is read before it allows, or the stop holds', () => {
  const { repo, t, env } = hostRepo({ pid: '999958' });
  // the hook process appends an owner ask just after its first fstat of the transcript returns
  const seam = path.join(tmpDir('wl-seam-'), 'append-after-fstat.mjs');
  fs.writeFileSync(seam, `import fs from 'node:fs';
const file = process.env.SEAM_FILE; const line = process.env.SEAM_LINE; const orig = fs.fstatSync; let done = false;
fs.fstatSync = function (fd, ...rest) {
  const st = orig.call(this, fd, ...rest);
  if (!done && file) { try { if (orig(fs.openSync(file, 'r')).ino === st.ino) { done = true; fs.appendFileSync(file, line); } } catch {} }
  return st;
};\n`);
  const r = runWl(['hook', 'stop'], {
    cwd: repo,
    env: { ...env, NODE_OPTIONS: `--import=${new URL(`file://${seam}`).href}`, SEAM_FILE: t, SEAM_LINE: queuedLine('Also export the rows as CSV.', S1) },
    input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }),
  });
  assert.match(fs.readFileSync(t, 'utf8'), /Also export the rows as CSV/, `the seam appended the ask inside the hook: ${r.stderr}`);
  const out = JSON.parse(r.stdout || '{}');
  assert.equal(out.decision, 'block', `${r.stdout}${r.stderr}`);
  assert.match(out.reason, /Also export the rows as CSV/);
});

test('R5 unread: when the Stop is the first hook that works, a complete current ask is not skipped', () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S1);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999960' };
  // the ledger exists already (another session made it); this session's earlier hooks never ran
  assert.equal(runWl(['new', 'Earlier work'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: 'sess-r5-other' } }).code, 0);
  typedEvent(t, 'Ship the parser today.', { sessionId: S1 });
  const out = JSON.parse(runWl(['hook', 'stop'], { cwd: repo, env, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }) }).stdout || '{}');
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /Ship the parser today/);
});

test('R5 unread (guard): hooks going live in an older session never flood it with what was said before wl existed', () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S1);
  for (let i = 0; i < 5; i++) typedEvent(t, `an old request ${i}`, { sessionId: S1, timestamp: `2026-01-0${i + 1}T10:00:00.000Z` });
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999961' };
  const out = JSON.parse(runWl(['hook', 'stop'], { cwd: repo, env, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }) }).stdout || '{}');
  // the last prompt is the one the turn this Stop ends answers, so it is new (WP-1/R18); the four
  // before it were said before wl existed, and stay history
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).asks.map((a) => a.text), ['an old request 4']);
});

test('R5 unread: a Stop whose host names another readable transcript holds until wl sweep --repin pins it', () => {
  const { t, hook, wl } = hostRepo({ pid: '999962' });
  const other = path.join(path.dirname(t), 'another-file.jsonl');
  fs.writeFileSync(other, queuedLine('Also export the rows as CSV.', S1));
  const out = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }, S1, other).stdout || '{}');
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /names another transcript.*wl sweep --repin/s);
  const r = wl('sweep', '--repin');
  assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /re-pinned .*another-file\.jsonl/);
  const next = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: true }, S1, other).stdout || '{}');
  assert.match(next.reason ?? '', /Also export the rows as CSV/, JSON.stringify(next));
});

// ---------- P1-2: a Stop that can't use the ledger holds, through the same repeat guard ----------

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, what, ms = 60000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleepMs(20);
  }
}

test('R5 holds: a Stop that gets no ledger lock in its budget holds ("ledger busy; stop again"), through the repeat guard', async () => {
  const { repo, owner, hook, t } = hostRepo({ pid: '999954' });
  owner('Build the importer.');
  const p = ledgerPaths(path.join(repo, '.git', 'agent-ledger'));
  // another wl holds the ledger for a while
  const store = new URL('../lib/store.js', import.meta.url).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e',
    `const { update, ledgerPaths } = await import(${JSON.stringify(store)}); update(ledgerPaths(${JSON.stringify(p.dir)}), () => { for (let i = 0; i < 600 && process.ppid === ${process.pid}; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); });`]);
  try {
    await waitFor(() => fs.existsSync(p.lock), 'the other writer to take the lock');
    const stop = (active = false) => JSON.parse(onShortBudget((busy) => hook('stop', { hook_event_name: 'Stop', stop_hook_active: active }, S1, t, busy)).stdout || '{}');
    const b1 = stop();
    assert.equal(b1.decision, 'block', JSON.stringify(b1));
    assert.match(b1.reason, /ledger busy.*stop again/);
    assert.doesNotMatch(JSON.stringify(b1), /Ledger capture failed/);
    assert.equal(stop(true).decision, 'block');
    assert.equal(stop(true).decision, 'block');
    const y = stop(true); // unchanged three times: the repeat guard lets it through, visibly
    assert.equal(y.decision, undefined, JSON.stringify(y));
    assert.match(y.systemMessage ?? '', /ledger busy.*blocked 3 times with no change/);
  } finally {
    holder.kill('SIGKILL');
  }
});

test('R5 holds: a ledger in a newer format holds within the same stop chain too, until the repeat guard lets it through', () => {
  const { owner, stop, ledgerFile } = hostRepo({ pid: '999955' });
  owner('Build the importer.');
  const L = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  fs.writeFileSync(ledgerFile, JSON.stringify({ ...L, version: LEDGER_VERSION + 1 }, null, 2) + '\n');
  const before = fs.readFileSync(ledgerFile, 'utf8');
  assert.equal(stop().decision, 'block');
  assert.equal(stop({ stop_hook_active: true }).decision, 'block', 'held within the stop chain');
  assert.equal(stop({ stop_hook_active: true }).decision, 'block', 'held a third time');
  const y = stop({ stop_hook_active: true });
  assert.equal(y.decision, undefined);
  assert.match(y.systemMessage ?? '', /newer than this wl.*blocked 3 times with no change/);
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before, 'nothing written');
});

// ---------- P1-3: the gate holds what close refuses ----------

test('R5 gate: a requirement marked verified whose evidence close refuses holds the Stop, with reverify or reopen', () => {
  const { repo, wl, owner, stop } = hostRepo({ pid: '999953' });
  owner('Ship the parser.');
  wl('new', 'Parser', '--from', 'A-1');
  wl('req', 'WP-1', 'readme exists', '--check', 'test -f README.md');
  const v = wl('verify', 'R1', '--run');
  assert.equal(v.code, 0, `${v.stdout}${v.stderr}`);
  assert.equal(stop().decision, undefined, 'verified on the current tree: nothing holds the stop');
  fs.appendFileSync(path.join(repo, 'README.md'), 'edited after the check\n');
  assert.equal(wl('close', 'WP-1').code, 1, 'close refuses the stale pass');
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /WP-1\/R1 verified.*stale.*wl verify WP-1\/R1 --run.*wl start WP-1\/R1/s);
  // verified again on the code as it is: the stop is allowed
  assert.equal(wl('verify', 'R1', '--run').code, 0);
  assert.equal(stop({ stop_hook_active: true }).decision, undefined);
});

// ---------- P2: what was done on the owner's words reaches them, across /clear, and is never dropped ----------

test("R5 notices: an approval made before /clear reaches the successor's next Stop, with its original actor", () => {
  const { repo, wl, owner, hook } = hostRepo({ pid: '999952' });
  owner('Build the importer: parse rows, and a CI job for it.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'parse rows');
  wl('req', 'WP-1', 'CI job');
  owner('Skip the CI part, we have no runner yet.');
  assert.equal(wl('cancel', 'R2', '--owner', 'Skip the CI part').code, 0);
  // /clear before any Stop of the first session showed it
  const B = 'sess-r5-next';
  const tB = hostTranscript(repo, B);
  hook('session-start', { hook_event_name: 'SessionStart', source: 'clear' }, B, tB);
  const out = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }, B, tB).stdout || '{}');
  assert.match(out.systemMessage ?? '', /On your words this turn: cancelled WP-1\/R2, 'Skip the CI part' in "skip the ci part, we have no runner yet\." \(A-2, by session sess-r5-/, JSON.stringify(out));
});

test('R5 notices: unshown approvals are never dropped by the cap, and wl status lists every one of them', () => {
  const { L, c } = twoParts('Leave the second deliverable for the next release.');
  const old = (i) => ({ at: new Date(T0 + i).toISOString(), session: S1, op: 'defer', target: `WP-9/R${i}`, ask: 'A-1', quote: `old approval ${i}` });
  L.approvals = Array.from({ length: 500 }, (_, i) => old(i)); // none shown yet
  deferReq(L, c, 'WP-1/R2', { owner: 'Leave the second deliverable for the next release' });
  assert.equal(L.approvals.length, 501, 'nothing unshown is dropped');
  assert.equal(L.approvals[0].quote, 'old approval 0');
  // shown ones may go once there are too many
  for (const x of L.approvals.slice(0, 495)) x.shown = 'yes';
  const status = statusText(L, S1, { now: c.now });
  for (const i of [495, 496, 497, 498, 499]) assert.match(status, new RegExp(`WP-9/R${i}, 'old approval ${i}'`));
  assert.match(status, /deferred WP-1\/R2/);
  // the Stop shows them all at once
  const shown = stopGate(L, c, {});
  assert.match(shown.systemMessage ?? '', /deferred WP-9\/R495.*deferred WP-1\/R2/s);
});
