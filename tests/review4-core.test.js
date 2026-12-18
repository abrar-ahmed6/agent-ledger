// Regression tests for review round 4 (docs/review-codex-round4.md) on the ledger's core:
// approvals are shown back to the owner rather than proven, answers pair by question, imports,
// transcript pins, replays read to the end, predecessors, and manual hook calls. Each test failed
// on the code before its fix. Helpers live in this file (tests/helpers.js is shared).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { emptyLedger, update, ledgerPaths, resolveLedgerDir, LEDGER_VERSION } from '../lib/store.js';
import {
  addAsk, newPackage, addReq, deferReq, cancelReq, pausePkg, sortAsk, touchSession, lineageTransfer, waitReq, iso,
} from '../lib/model.js';
import { recordAnswers } from '../lib/answers.js';
import { sweepTranscript } from '../lib/sweep.js';
import { stopGate } from '../lib/gate.js';
import { outsideText } from '../lib/cli.js';
import { confirmed, gitRepo, runWl, hostTranscript, typedEvent, unmarkedDir, tmpDir, ROOT } from './helpers.js';

const S1 = 'sess-r4-1111';
const T0 = Date.parse('2026-11-29T09:00:00Z');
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
 * agent do.
 */
function hostRepo({ session = S1, pid = '999961' } = {}) {
  const repo = gitRepo();
  const t = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}, sess = session, tp = t) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: sess, cwd: repo, transcript_path: tp, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => { const r = hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text }); typedEvent(t, text, { sessionId: session }); return r; };
  const stop = (extra = {}) => JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false, ...extra }).stdout || '{}');
  const ledger = () => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, t, env, hook, wl, owner, stop, ledger };
}

// ---------- 1. approvals: what is certain is checked, the rest is shown to the owner ----------

// adapted from the two failing tests left in stash@{0} after round 3
test('R4 approvals: words that name WP-1/R1 cannot reach WP-1/R2 through sorting', () => {
  const { L, c, R } = twoParts('Defer WP-1/R1 and finish the second deliverable.');
  sortAsk(L, c, 'A-2', { into: ['WP-1/R2'] }); // the agent sorts it into the other requirement
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'Defer WP-1/R1' }), /not about WP-1\/R2: it names WP-1\/R1/);
  assert.equal(R(2).state, 'open');
});

test('R4 approvals: the operation is the one the quote says, about the requirement it names', () => {
  const { L, c, R } = twoParts('Defer WP-1/R1 and cancel WP-1/R2.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Defer WP-1/R1' }), /not to cancel/);
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Defer WP-1/R1 and cancel WP-1/R2' }), /not about WP-1\/R1: it names WP-1\/R2/);
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'Defer WP-1/R1 and cancel WP-1/R2' }), /not about WP-1\/R2: it names WP-1\/R1/);
  // the refusal says what to quote instead
  assert.throws(() => cancelReq(L, c, 'WP-1/R2', { owner: 'Defer WP-1/R1 and cancel WP-1/R2' }), /--owner "cancel WP-1\/R2"/);
  assert.deepEqual([R(1).state, R(2).state], ['open', 'open']);
  cancelReq(L, c, 'WP-1/R2', { owner: 'cancel WP-1/R2' });
  deferReq(L, c, 'WP-1/R1', { owner: 'Defer WP-1/R1' });
  assert.deepEqual([R(1).state, R(2).state], ['deferred', 'cancelled']);
});

test('R4 approvals: a quote that says both to keep and to drop work approves neither', () => {
  const { L, c, R } = twoParts('Defer or cancel the second deliverable, your call.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R2', { owner: 'Defer or cancel the second deliverable' }), /both to keep and to drop/);
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'Defer or cancel the second deliverable' }), /both to keep and to drop.*ask the owner to say it again/);
  assert.equal(R(2).state, 'open');
});

test('R4 approvals: sorting neither widens nor narrows; every accepted approval is recorded', () => {
  const { L, c, R } = twoParts('Leave the second deliverable for the next release.');
  sortAsk(L, c, 'A-2', { into: ['WP-1/R1'] }); // sorted into R1, while the words are about R2
  deferReq(L, c, 'WP-1/R2', { owner: 'Leave the second deliverable for the next release' });
  assert.equal(R(2).state, 'deferred');
  assert.deepEqual(L.approvals.map(({ at: when, session, op, target, ask, quote }) => ({ at: when, session, op, target, ask, quote })), [
    { at: iso(c.now), session: S1, op: 'defer', target: 'WP-1/R2', ask: 'A-2', quote: 'Leave the second deliverable for the next release' },
  ]);
});

test('R4 approvals: every refusal says what to quote instead, or to ask the owner again', () => {
  const { L, c } = twoParts('Cancel WP-1/R2, we no longer need it.');
  addAsk(L, at(150), { text: 'Defer the first deliverable until Monday.', source: 'prompt', capture: 'hook' }); // A-3: no transcript event
  const why = (fn) => { try { fn(); } catch (e) { return e.message; } return 'accepted'; };
  assert.match(why(() => deferReq(L, c, 'WP-1/R1', { owner: 'Defer the first deliverable until Monday' })), /not confirmed.*ask the owner to say it again/);
  assert.match(why(() => cancelReq(L, c, 'WP-1/R2', { owner: 'Cancel WP' })), /only part of A-2: quote the whole message, or at least 12 characters/);
  assert.match(why(() => cancelReq(L, c, 'WP-1/R2', { owner: 'we never said this' })), /not in any captured owner message.*ask them to say it again/);
  assert.match(why(() => deferReq(L, c, 'WP-1/R2', { owner: 'Cancel WP-1/R2, we no longer need it' })), /not to defer.*ask the owner to say it again/);
  // words said before the target existed
  addReq(L, at(300), 'WP-1', { text: 'third deliverable' });
  confirmed(addAsk(L, at(290), { text: 'Ship the third deliverable.', source: 'prompt', capture: 'hook' }).ask);
  assert.match(why(() => cancelReq(L, at(400), 'WP-1/R3', { owner: 'we no longer need it' })), /before WP-1\/R3 existed.*ask the owner to say it again/);
});

test('R4 approvals: the turn a target was made in is fixed when it is made', () => {
  const L = emptyLedger();
  const A = 'sess-r4-a';
  const B = 'sess-r4-b';
  touchSession(L, at(0, A, 7));
  confirmed(addAsk(L, at(0, A, 7), { text: 'Pause WP-1 until Monday.', source: 'prompt', capture: 'hook' }).ask); // an earlier turn
  confirmed(addAsk(L, at(100, A, 7), { text: 'Build the importer.', source: 'prompt', capture: 'hook' }).ask); // this turn, left unsorted
  newPackage(L, at(110, A, 7), { title: 'Importer' });
  addReq(L, at(120, A, 7), 'WP-1', { text: 'parse rows' });
  touchSession(L, at(200, B, 7));
  lineageTransfer(L, at(200, B, 7), 'clear'); // B takes over WP-1 and the open A-2
  assert.equal(L.asks[1].session, B);
  assert.throws(() => pausePkg(L, at(300, B, 7), 'WP-1', { owner: 'Pause WP-1 until Monday' }), /before WP-1 existed/);
  assert.equal(L.packages[0].state, 'active');
});

test("R4 approvals: the Stop message and wl status show what was done on the owner's words", () => {
  const { wl, owner, stop } = hostRepo();
  owner('Build the importer: parse rows, and a CI job for it.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'parse rows');
  wl('req', 'WP-1', 'CI job');
  owner('Skip the CI part, we have no runner yet.');
  const r = wl('cancel', 'R2', '--owner', 'Skip the CI part');
  assert.equal(r.code, 0, r.stderr);
  const first = stop();
  assert.match(first.systemMessage ?? '', /On your words this turn: cancelled WP-1\/R2, 'Skip the CI part' in "skip the ci part, we have no runner yet\." \(A-2\)/, JSON.stringify(first));
  assert.doesNotMatch(stop({ stop_hook_active: true }).systemMessage ?? '', /On your words/, 'shown once');
  assert.match(wl('status').stdout, /cancelled WP-1\/R2, 'Skip the CI part' in "skip the ci part, we have no runner yet\." \(A-2\)/);
  const js = JSON.parse(wl('status', '--json').stdout);
  assert.deepEqual(js.approvals.map(({ op, target, ask, quote, session }) => ({ op, target, ask, quote, session })), [
    { op: 'cancel', target: 'WP-1/R2', ask: 'A-2', quote: 'Skip the CI part', session: S1 },
  ]);
});

// ---------- 2. answers pair with their questions by text; only an exact pairing decides ----------

const deliverableQ = ['What about the first deliverable?', 'What about the second deliverable?'];
const keepOrCancel = (texts) => texts.map((question) => ({ question, options: [{ label: 'Keep it' }, { label: 'Cancel it' }] }));
const outputOpts = (question) => [{ question, options: [{ label: 'Grid' }, { label: 'List' }] }];
const answerRows = (L) => L.asks.filter((a) => a.source === 'answer');

/** WP-1/R1 waiting on `q1` (and R2 on `q2`, when given). */
function waiting(q1, q2 = null) {
  const { L, R } = twoParts();
  waitReq(L, at(40), 'WP-1/R1', { question: q1 });
  if (q2) waitReq(L, at(41), 'WP-1/R2', { question: q2 });
  return { L, R };
}

test('R4 answers: the hook and the transcript list the questions in other orders; each answer decides its own question', () => {
  const { L, R } = waiting(...deliverableQ);
  const answers = { [deliverableQ[0]]: 'Keep it', [deliverableQ[1]]: 'Cancel it' };
  recordAnswers(L, at(50), { toolUseId: 'toolu_two', questions: keepOrCancel(deliverableQ), answers }); // the hook
  assert.deepEqual([R(1).state, R(2).state], ['open', 'open'], 'both waits end at once');
  recordAnswers(L, at(60), { toolUseId: 'toolu_two', eventId: 'ev-two', questions: keepOrCancel([...deliverableQ].reverse()), answers, via: 'sweep' });
  assert.deepEqual([R(1).decisions?.map((d) => d.answer), R(2).decisions?.map((d) => d.answer)], [['Keep it'], ['Cancel it']]);
  const cancel = L.asks.find((a) => a.answer === 'Cancel it');
  assert.deepEqual([cancel.text, cancel.into, !!cancel.confirmed], [`${deliverableQ[1]} → Cancel it`, ['WP-1/R2'], true]);
  assert.equal(answerRows(L).length, 2, 'paired, not duplicated');
});

test("R4 answers: the confirmed question decides, never a provisional row's; an unpaired answer is unsorted", () => {
  const { L, R } = waiting('Which output?');
  recordAnswers(L, at(50), { toolUseId: 'toolu_x', questions: outputOpts('Which output?'), answers: { 'Which output?': 'Grid' } }); // hook input
  assert.equal(R(1).state, 'open', 'the wait ended: R1 gates again');
  // the transcript's record of that tool use asked another question
  recordAnswers(L, at(60), { toolUseId: 'toolu_x', eventId: 'ev-x', questions: outputOpts('Which output format?'), answers: { 'Which output format?': 'List' }, via: 'sweep' });
  assert.deepEqual(R(1).decisions ?? [], [], 'nothing decided on R1');
  assert.deepEqual(answerRows(L).map((a) => [a.text, a.status, !!a.confirmed]), [
    ['Which output? → Grid', 'sorted', false], // provisional: never confirmed, never decides
    ['Which output format? → List', 'unsorted', true], // confirmed, for the agent to sort
  ]);
});

test('R4 answers: a loose match ends the wait but decides nothing; so do identical questions in one call', () => {
  const { L, R } = waiting('Which output should the report use?');
  const said = recordAnswers(L, at(50), { toolUseId: 'toolu_l', questions: outputOpts('Which output?'), answers: { 'Which output?': 'Grid' } });
  assert.equal(R(1).state, 'open');
  assert.match(said.join(' '), /captured as A-2 \(Grid\), unsorted: it may answer WP-1\/R1/);
  recordAnswers(L, at(60), { toolUseId: 'toolu_l', eventId: 'ev-l', questions: outputOpts('Which output?'), answers: { 'Which output?': 'Grid' }, via: 'sweep' });
  assert.deepEqual(R(1).decisions ?? [], []);
  assert.deepEqual(answerRows(L).map((a) => [a.status, !!a.confirmed]), [['unsorted', true]]);
  // the same question twice in one call: the answers are keyed by text, so neither pairs exactly
  const { L: L2, R: R2 } = waiting('Which output?');
  const twice = [...outputOpts('Which output?'), ...outputOpts('Which output?')];
  recordAnswers(L2, at(70), { toolUseId: 'toolu_d', eventId: 'ev-d', questions: twice, answers: { 'Which output?': 'List' }, via: 'sweep' });
  assert.equal(R2(1).state, 'open');
  assert.deepEqual(R2(1).decisions ?? [], []);
  assert.deepEqual(answerRows(L2).map((a) => a.status), ['unsorted', 'unsorted']);
});

test('R4 answers: a confirmed answer that conflicts with one already confirmed is recorded, never dropped', () => {
  const { L, R } = waiting('Which output?');
  recordAnswers(L, at(50), { toolUseId: 'toolu_c', eventId: 'ev-1', questions: outputOpts('Which output?'), answers: { 'Which output?': 'Grid' }, via: 'sweep' });
  assert.deepEqual(R(1).decisions.map((d) => d.answer), ['Grid']);
  const said = recordAnswers(L, at(60), { toolUseId: 'toolu_c', eventId: 'ev-2', questions: outputOpts('Which output?'), answers: { 'Which output?': 'List' }, via: 'sweep' });
  const [first, second] = answerRows(L);
  assert.deepEqual([second?.answer, second?.status, !!second?.confirmed, second?.conflicts_with], ['List', 'unsorted', true, first.id]);
  assert.match(said.join(' '), /another answer to "Which output\?" than A-2/);
  assert.deepEqual(R(1).decisions.map((d) => d.answer), ['Grid'], 'the decision stands; the conflict is for the agent to sort');
  recordAnswers(L, at(70), { toolUseId: 'toolu_c', eventId: 'ev-2', questions: outputOpts('Which output?'), answers: { 'Which output?': 'List' }, via: 'sweep' });
  assert.equal(answerRows(L).length, 2, 'seen again, it is not recorded twice');
});

// ---------- 3. a provisional import never keeps the real one from being confirmed ----------

/** The host's record of a hook's output (it confirms an import's receipt). */
const hookOutputLine = (text) => JSON.stringify({ type: 'attachment', uuid: `att-${Math.random()}`, timestamp: new Date().toISOString(), isSidechain: false, attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [text] } }) + '\n';
/** What an agent running `wl hook import` itself leaves: the output in a tool result (confirms nothing). */
const toolResultLine = (text) => JSON.stringify({ type: 'user', uuid: `tr-${Math.random()}`, timestamp: new Date().toISOString(), isSidechain: false, toolUseResult: { stdout: text }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: text }] } }) + '\n';
const importText = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext ?? '';

test("R4 imports: the agent's own import of a record does not keep the real hook's import from confirming it", () => {
  const { t, hook, wl, owner } = hostRepo({ pid: '999962' });
  owner('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  const rec = { source: 'review-page', ref: 'rp-1', text: 'Docs can wait until the summer release.' };
  // the agent pipes the record into wl hook import itself: its output lands in a tool result
  fs.appendFileSync(t, toolResultLine(importText(hook('import', { hook_event_name: 'UserPromptSubmit', records: [rec] }))));
  // the project's own hook then imports the same record, and the host records that hook's output
  const real = importText(hook('import', { hook_event_name: 'UserPromptSubmit', records: [rec] }));
  assert.match(real, /wl-import:[0-9a-f]{12}/, 'the real hook output carries the receipt');
  fs.appendFileSync(t, hookOutputLine(real));
  const ok = wl('defer', 'R1', '--owner', 'Docs can wait until the summer release');
  assert.equal(ok.code, 0, ok.stderr);
});

test("R4 imports: another session's provisional row for the same record does not suppress this session's import", () => {
  const { repo, t, hook, wl, owner } = hostRepo({ pid: '999963' });
  owner('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  const rec = { source: 'review-page', ref: 'rp-2', text: 'Docs can wait until the summer release.' };
  hook('import', { hook_event_name: 'UserPromptSubmit', records: [rec] }, 'sess-r4-fake', hostTranscript(repo, 'sess-r4-fake'));
  const real = importText(hook('import', { hook_event_name: 'UserPromptSubmit', records: [rec] }));
  assert.match(real, /imported 1 record/);
  fs.appendFileSync(t, hookOutputLine(real));
  assert.equal(wl('defer', 'R1', '--owner', 'Docs can wait until the summer release').code, 0);
});

test('R4 imports: an edited record is the owner speaking again, even after the first version was confirmed', () => {
  const L = emptyLedger();
  const base = { source: 'review-page', ref: 'rp-3', capture: 'hook' };
  confirmed(addAsk(L, at(0), { ...base, text: 'Ship it on Friday.', receipt: 'wl-import:aaaaaaaaaaaa' }).ask);
  const edited = addAsk(L, at(10), { ...base, text: 'Ship it on Monday instead.', receipt: 'wl-import:bbbbbbbbbbbb' });
  assert.equal(edited.dup, null);
  assert.equal(edited.ask.text, 'Ship it on Monday instead.');
  assert.equal(addAsk(L, at(20), { ...base, text: 'Ship it on Monday instead.', receipt: 'wl-import:bbbbbbbbbbbb' }).dup, 'ref', 'the same payload again is one ask');
});

// ---------- 4. transcript pins: canonical at every read; a pin that can't be read holds the stop ----------

/** A message the owner queued while the agent worked: only the transcript records it. */
const queuedLine = (text, sessionId) => JSON.stringify({ type: 'attachment', uuid: `q-${Math.random()}`, timestamp: new Date().toISOString(), sessionId, isSidechain: false, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: text } }) + '\n';

test('R4 pins: a pin an older version made under another name is read by its real name, so Stop sees the new ask', () => {
  const { repo, t, stop } = hostRepo({ pid: '999965' });
  const alias = path.join(path.dirname(t), 'alias-of-session.jsonl');
  fs.symlinkSync(t, alias);
  // as round 2 recorded it: the pin and its cursor under the alias
  update(ledgerPaths(resolveLedgerDir(repo, {})), (L) => {
    const s = L.sessions[S1];
    s.transcript = alias;
    for (const k of ['transcript_real', 'transcript_root_dir', 'sweep_key', 'transcript_named']) delete s[k];
    L.sweep[alias] = L.sweep[t];
    delete L.sweep[t];
  });
  fs.appendFileSync(t, queuedLine('Also export the rows as CSV.', S1)); // no hook sees a queued message
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /Also export the rows as CSV/);
});

test("R4 pins: a transcript outside the known roots holds the stop, saying why and what fixes it", () => {
  const { hook } = hostRepo({ pid: '999966' });
  const outside = path.join(unmarkedDir(), 'session.jsonl');
  fs.writeFileSync(outside, '');
  const as = (event, obj) => JSON.parse(hook(event, obj, 'sess-r4-out', outside).stdout || '{}');
  as('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  const out = as('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /outside the known transcript roots/);
  assert.match(out.reason, /wl sweep --repin/);
});

test('R4 pins: a pin that now resolves to another file holds the stop until wl sweep --repin, which reads the new file', () => {
  const { t, wl, stop } = hostRepo({ pid: '999967' });
  // the transcript moves; its old name becomes a link to the moved copy, which then records an owner message
  const moved = path.join(path.dirname(t), 'moved.jsonl');
  fs.copyFileSync(t, moved);
  fs.rmSync(t);
  fs.symlinkSync(moved, t);
  fs.appendFileSync(moved, queuedLine('Also export the rows as CSV.', S1));
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /resolves to another file/);
  assert.match(out.reason, /wl sweep --repin/);
  const r = wl('sweep', '--repin');
  assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /re-pinned .*moved\.jsonl/);
  const after = stop({ stop_hook_active: true });
  assert.match(after.reason ?? '', /Also export the rows as CSV/, JSON.stringify(after));
  assert.match(after.systemMessage ?? '', /re-pinned/, 'the owner is told');
  assert.match(wl('status').stdout, /re-pinned .*moved\.jsonl/);
});

test('R4 pins: a pinned transcript that is missing at Stop holds the stop', () => {
  const { t, stop } = hostRepo({ pid: '999968' });
  fs.rmSync(t);
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /does not exist/);
});

// ---------- 5. a sweep reads to the end of the file, or the Stop holds until it has ----------

const ownerLine = (text, ms) => JSON.stringify({ type: 'user', uuid: `o-${ms}`, timestamp: new Date(T0 + ms).toISOString(), isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: text } }) + '\n';
const fillerLines = (n, size = 1000) => Array.from({ length: n }, (_, i) => JSON.stringify({ type: 'assistant', uuid: `f-${i}`, message: { content: 'x'.repeat(size) } }) + '\n').join('');
/** Rewrite one interior byte in place (inside a filler line's text, so the JSON stays valid). */
function touchByte(file, at) {
  const fd = fs.openSync(file, 'r+');
  try { fs.writeSync(fd, 'y', at); } finally { fs.closeSync(fd); }
}

test('R4 replay: a rewrite replay reads to the end of the file, so an ask appended after it is seen', () => {
  const f = path.join(tmpDir(), 'replay.jsonl');
  const L = emptyLedger();
  const chunk = 64 * 1024;
  fs.writeFileSync(f, fillerLines(300)); // ~300 KB: several chunks
  sweepTranscript(L, at(0, 'sess-replay'), { file: f, maxChunk: chunk }); // first contact
  touchByte(f, 5000); // past the 4 KB head, before the anchor line
  fs.appendFileSync(f, ownerLine('Also export the rows as CSV.', 50));
  const sw = sweepTranscript(L, at(100, 'sess-replay'), { file: f, maxChunk: chunk });
  assert.equal(sw.replaced, true);
  assert.deepEqual([sw.pending, L.asks.map((a) => a.text)], [false, ['Also export the rows as CSV.']]);
  assert.equal(L.sweep[f].offset, fs.statSync(f).size);
});

test('R4 replay: out of budget, the sweep says what is left and the Stop holds with wl sweep; the repeat guard still yields', () => {
  const f = path.join(tmpDir(), 'budget.jsonl');
  const L = emptyLedger();
  const chunk = 64 * 1024;
  fs.writeFileSync(f, fillerLines(10));
  sweepTranscript(L, at(0), { file: f, maxChunk: chunk });
  fs.appendFileSync(f, fillerLines(300) + ownerLine('Also export the rows as CSV.', 50));
  const sw = sweepTranscript(L, at(100), { file: f, maxChunk: chunk, deadline: Date.now() - 1 }); // the budget is spent
  assert.equal(sw.pending, true);
  assert.ok(sw.left > 0 && sw.left < fs.statSync(f).size, `left ${sw.left}`);
  assert.deepEqual(L.asks, [], 'one chunk read, the ask still ahead');
  const unread = { why: `this session's transcript was not read to its end (${sw.left} bytes left), so owner messages may be unread`, fix: 'wl sweep (reads it to the end), then stop again' };
  const b1 = stopGate(L, at(200), { unread });
  assert.equal(b1.action, 'block');
  assert.match(b1.reason, /not read to its end.*→ wl sweep/);
  assert.equal(stopGate(L, at(300), { unread, stopHookActive: true }).action, 'block');
  assert.equal(stopGate(L, at(350), { unread, stopHookActive: true }).action, 'block'); // three blocks (owner, 29 Nov)
  const y = stopGate(L, at(400), { unread, stopHookActive: true });
  assert.equal(y.action, 'yield', 'the repeat guard still lets a stuck stop through, visibly');
  assert.match(y.systemMessage, /Stopped with open items: transcript/);
  // with the budget back (wl sweep has none), the rest is read
  const rest = sweepTranscript(L, at(500), { file: f, maxChunk: chunk });
  assert.deepEqual([rest.pending, L.asks.map((a) => a.text)], [false, ['Also export the rows as CSV.']]);
});

// ---------- 6. late, transcript-only arrivals in the session this one replaced ----------

test("R4 lineage: a reply only the predecessor's transcript records is read as an answer to the successor's wait, and gates there", () => {
  const repo = gitRepo();
  const A = 'sess-r4-old';
  const B = 'sess-r4-new';
  const tA = hostTranscript(repo, A);
  const tB = hostTranscript(repo, B);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999970' };
  const hook = (session, file, event, input) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: session, transcript_path: file, ...input }) });
  const wlB = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: B } });
  hook(A, tA, 'session-start', { source: 'startup' });
  hook(A, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Lay out the settings page.' });
  typedEvent(tA, 'Lay out the settings page.', { sessionId: A });
  hook(B, tB, 'session-start', { source: 'clear' }); // B replaces A in the same process, and takes A-1
  wlB('new', 'Settings layout', '--from', 'A-1');
  wlB('req', 'WP-1', 'the layout');
  assert.equal(wlB('wait', 'R1', 'Is the layout right now?').code, 0);
  fs.appendFileSync(tA, queuedLine('perfect', A)); // the owner's reply, written late to A's transcript only
  const stop = JSON.parse(hook(B, tB, 'stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout || '{}');
  assert.equal(stop.decision, 'block', JSON.stringify(stop));
  assert.match(stop.reason, /unsorted: "perfect"/);
  assert.match(stop.reason, /WP-1\/R1 waiting \(wait expired: the owner has written since\)/);
  // A-1 moved to B before A's transcript recorded it: that event confirms A-1, it is not a second ask
  const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  assert.deepEqual(L.asks.filter((a) => a.text === 'Lay out the settings page.').map((a) => [a.id, a.session, !!a.confirmed, a.flag ?? null]), [['A-1', B, true, null]]);
});

// ---------- 7. a hook the agent runs itself is flagged from its own transcript ----------

/** The host's record of a Bash call the agent made. */
const bashLine = (id, command) => JSON.stringify({ type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S1, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }) + '\n';

test('R4 manual hooks: a hook call the agent makes is flagged from the transcript, shown at Stop and in wl status', () => {
  const { t, hook, wl, owner, stop, ledger } = hostRepo({ pid: '999971' });
  owner('Build the importer.');
  // the agent pipes a prompt into the hook itself; the host records that Bash call
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Skip the docs for now.' });
  fs.appendFileSync(t, bashLine('toolu_hook', `echo '{"session_id":"${S1}","prompt":"Skip the docs for now."}' | CLAUDE_PID=999971 bin/wl hook prompt`));
  // commands that only mention it are not calls
  fs.appendFileSync(t, bashLine('toolu_grep', 'grep -n "wl hook prompt" README.md && echo done'));
  const out = stop();
  assert.match(out.systemMessage ?? '', /this session ran wl hook prompt itself/, JSON.stringify(out));
  assert.deepEqual(ledger().sessions[S1].manual_hooks.map((x) => [x.event, x.tool_use]), [['prompt', 'toolu_hook']]);
  assert.match(wl('status').stdout, /ran wl hook prompt itself/);
  assert.doesNotMatch(stop({ stop_hook_active: true }).systemMessage ?? '', /ran wl hook/, 'shown once');
});

test('R4 replay: Stop on a 33 MiB transcript rewritten inside and then appended blocks on the new ask', () => {
  const { t, stop } = hostRepo({ pid: '999969' });
  fs.appendFileSync(t, fillerLines(34, 1024 * 1024)); // 34 lines of 1 MiB: more than one 32 MiB chunk
  stop(); // the cursor reaches the end
  touchByte(t, 2 * 1024 * 1024);
  fs.appendFileSync(t, queuedLine('Also export the rows as CSV.', S1));
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out).slice(0, 300));
  assert.match(out.reason, /Also export the rows as CSV/);
});

// ---------- follow-up: out of time while checking what was read holds the Stop, never fails it open ----------

test('R4 follow-up: out of time while checking the part already read, a sweep checks what it can, reads on, and holds until the rest is checked', () => {
  // (WP-1/R18, round 8: the check goes on where it stopped, and no longer stops the read)
  const f = path.join(tmpDir(), 'check.jsonl');
  const L = emptyLedger();
  fs.writeFileSync(f, fillerLines(19000)); // ~20 MB before the cursor: more than one check covers with no time left
  sweepTranscript(L, at(0), { file: f });
  const offset = L.sweep[f].offset;
  fs.appendFileSync(f, ownerLine('Also export the rows as CSV.', 50));
  const sw = sweepTranscript(L, at(100), { file: f, deadline: Date.now() }); // less than the reserve is left
  assert.equal(sw.pending, true, 'what was read is not all checked again yet, so the Stop holds');
  assert.ok(L.sweep[f].offset > offset, 'the read went on');
  assert.deepEqual(L.asks.map((a) => a.text), ['Also export the rows as CSV.'], 'the new ask is read');
  // with time (wl sweep has no budget) the rest is checked
  const rest = sweepTranscript(L, at(200), { file: f });
  assert.equal(rest.pending, false);
});

test('R4 follow-up: out of time at first contact, no cursor is made; out of time at Stop, the Stop holds instead of failing open', () => {
  const { repo, t, wl, stop, ledger } = hostRepo({ pid: '999972' });
  const L = emptyLedger();
  const f = path.join(tmpDir(), 'first.jsonl');
  fs.writeFileSync(f, fillerLines(19000)); // ~20 MB: more than one check covers with no time left
  const sw = sweepTranscript(L, at(0), { file: f, deadline: Date.now() });
  assert.deepEqual([sw.pending, sw.unchecked, L.sweep[f]], [true, true, undefined]);
  // end to end: the cursor passes 20 MB; then a Stop with less time left than the reserve (1 s of its 7) can't check
  // all of it again: it checks what it can, reads on (WP-1/R18, round 8), and holds instead of
  // failing open; wl sweep checks the rest
  fs.appendFileSync(t, fillerLines(19000));
  stop();
  fs.appendFileSync(t, queuedLine('Also export the rows as CSV.', S1));
  const late = { NODE_OPTIONS: `--import "${pathToFileURL(path.join(ROOT, 'tests', 'late-clock.js')).href}"`, WL_TEST_LATE_FILE: t, WL_TEST_LATE_MS: '6000' };
  const tight = runWl(['hook', 'stop'], { cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999972', ...late }, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }) });
  const held = JSON.parse(tight.stdout || '{}');
  assert.equal(held.decision, 'block', tight.stdout);
  assert.match(held.reason, /not read to its end.*→ wl sweep/s);
  assert.doesNotMatch(tight.stdout, /Ledger capture failed/);
  assert.ok(ledger().asks.some((a) => a.text === 'Also export the rows as CSV.'), 'the Stop read on to the new ask');
  const r = wl('sweep');
  assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /transcript read to its end/);
});

// ---------- follow-up: a ledger in a newer format holds the Stop; a crash still fails open ----------

test('R4 follow-up: a Stop that meets a ledger in a newer format holds with the reason and writes nothing', () => {
  const { repo, owner, stop } = hostRepo({ pid: '999975' });
  owner('Build the importer.');
  const file = path.join(repo, '.git', 'agent-ledger', 'ledger.json');
  // a newer wl wrote it (its format goes up, as d5ccb2a stamps v2)
  const L = JSON.parse(fs.readFileSync(file, 'utf8'));
  const newer = LEDGER_VERSION + 1;
  fs.writeFileSync(file, JSON.stringify({ ...L, version: newer }, null, 2) + '\n');
  const before = fs.readFileSync(file, 'utf8');
  const held = stop();
  assert.equal(held.decision, 'block', JSON.stringify(held));
  assert.match(held.reason, new RegExp(`this ledger is format ${newer}, newer than this wl.*update wl or stop older sessions`));
  assert.doesNotMatch(JSON.stringify(held), /Ledger capture failed/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'nothing written');
  // review round 5: held within the stop chain too, until the repeat guard lets it through
  // (tests/review5-core.test.js, R5 holds)
  const again = stop({ stop_hook_active: true });
  assert.equal(again.decision, 'block');
  assert.match(again.systemMessage ?? '', /newer than this wl/);
});

// ---------- follow-up: wl verify says what the check could use outside its snapshot ----------

test('R4 follow-up: wl verify prints what the check could use that the snapshot did not hold', () => {
  // verifyRun's `outside` (run.outside_snapshot, from the evidence branch)
  assert.equal(outsideText(null), '');
  assert.equal(outsideText({}), '');
  assert.equal(
    outsideText({ linked: ['node_modules'], ignored: { count: 4, some: ['build/', 'check.log', 'dist/', 'tmp/'] }, submodules: ['vendor/lib'] }),
    'The check could also use what the snapshot leaves out: node_modules linked from the checkout; 4 ignored paths not in the snapshot (build/, check.log, dist/, …); submodule contents not in it (vendor/lib).',
  );
  assert.equal(outsideText({ ignored: { count: 1, some: ['check.log'] } }), 'The check could also use what the snapshot leaves out: 1 ignored path not in the snapshot (check.log).');
});

// ---------- follow-up: hooks that don't gate leave a big transcript to the Stop ----------

test('R4 follow-up: a prompt hook on a big transcript leaves the read to the Stop, which still catches the queued ask', () => {
  const { t, hook, stop, ledger } = hostRepo({ pid: '999973' });
  fs.appendFileSync(t, fillerLines(17, 1024 * 1024)); // 17 MiB: over the limit for hooks that don't gate
  stop(); // the Stop reads it all
  const before = ledger().sweep[t].offset;
  fs.appendFileSync(t, queuedLine('Also export the rows as CSV.', S1));
  const r = hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Keep going with the parser.' });
  typedEvent(t, 'Keep going with the parser.', { sessionId: S1 });
  assert.doesNotMatch(r.stdout, /Also captured from the transcript/);
  assert.equal(ledger().sweep[t].offset, before, 'the prompt hook did not read (or hash) the big transcript');
  const out = stop();
  assert.equal(out.decision, 'block', JSON.stringify(out).slice(0, 300));
  assert.match(out.reason, /unsorted: "Also export the rows as CSV\."/);
  assert.match(out.reason, /unsorted: "Keep going with the parser\."/);
  assert.ok(ledger().asks.find((a) => a.text === 'Keep going with the parser.')?.confirmed, 'the typed prompt is confirmed at the Stop');
});

test('R4 follow-up (guard): when a prompt is the first hook on a big transcript, the Stop reads from where the session began', () => {
  const repo = gitRepo();
  const session = 'sess-r4-big-first';
  const t = hostTranscript(repo, session);
  fs.appendFileSync(t, fillerLines(17, 1024 * 1024));
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999974' };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, ...obj }) });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Start the parser.' });
  typedEvent(t, 'Start the parser.', { sessionId: session });
  fs.appendFileSync(t, queuedLine('Also export the rows as CSV.', session));
  const out = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout || '{}');
  assert.equal(out.decision, 'block', JSON.stringify(out).slice(0, 300));
  assert.match(out.reason, /unsorted: "Also export the rows as CSV\."/);
  assert.doesNotMatch(out.systemMessage ?? '', /flagged|no matching owner message/, 'the typed prompt pairs with its event');
});

test('R4 manual hooks: a hand-run wl hook instructions is flagged too, so it cannot forge a rules-loaded record unseen (WP-4/R11)', () => {
  const { t, owner, stop, ledger } = hostRepo({ pid: '999972' });
  owner('Build the importer.');
  // the agent runs the InstructionsLoaded hook itself, as if rules/engineering.md had loaded
  fs.appendFileSync(t, bashLine('toolu_instr', `echo '{"session_id":"${S1}","file_path":"rules/engineering.md","load_reason":"session_start"}' | CLAUDE_PID=999972 bin/wl hook instructions`));
  const out = stop();
  assert.match(out.systemMessage ?? '', /this session ran wl hook instructions itself/, JSON.stringify(out));
  assert.deepEqual(ledger().sessions[S1].manual_hooks.map((x) => [x.event, x.tool_use]), [['instructions', 'toolu_instr']]);
});
