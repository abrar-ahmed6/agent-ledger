// Regression tests for the round-5 follow-ups made after both builders' merges:
// the Stop recognises a busy or newer-format ledger by its error code (the words are only a
// fallback), `wl audit --json` carries the transcript signals, and a JSON secret whose value has
// spaces is masked. Each test failed on the code before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WlError } from '../lib/errors.js';
import { stopFailure } from '../lib/hooks.js';
import { mask, MASKED } from '../lib/mask.js';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, onShortBudget } from './helpers.js';

const coded = (code, message) => Object.assign(new WlError(message), { code });

test('R5 follow-up: the Stop knows a busy or newer-format ledger by its code, whatever the words', () => {
  assert.deepEqual(stopFailure(coded('WL_BUSY', 'reworded: someone else has the lock')), { kind: 'busy' });
  assert.deepEqual(stopFailure(coded('WL_OUT_OF_TIME', 'reworded: no time left')), { kind: 'busy' });
  assert.deepEqual(stopFailure(coded('WL_COMMIT_RETRIES', 'reworded: gave up')), { kind: 'busy' });
  assert.deepEqual(stopFailure(coded('WL_NEWER_FORMAT', 'reworded: too new')), { kind: 'newer', version: null });
  assert.deepEqual(stopFailure(coded('WL_NEWER_FORMAT', 'the work ledger x is format v7, written by a newer wl')), { kind: 'newer', version: 7 });
  // the words still work for an error raised without a code
  assert.deepEqual(stopFailure(new WlError('the ledger is locked (x); try again in a moment')), { kind: 'busy' });
  assert.deepEqual(stopFailure(new WlError('ledger.json is format v3, written by a newer wl')), { kind: 'newer', version: 3 });
  // anything else is a genuine failure, which stays visible and fails open
  assert.equal(stopFailure(new WlError('something else broke')), null);
  assert.equal(stopFailure(new Error('not a WlError')), null);
});

test('R5 follow-up: wl audit --json carries the transcript signals (manual wl hook calls)', () => {
  const repo = gitRepo();
  const wl = (args) => runWl(args, { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: 'sess-r5-followups' } });
  const made = wl(['new', 'Audit signals']);
  assert.equal(made.code, 0, made.stderr);
  const file = path.join(repo, '.git', 'agent-ledger', 'ledger.json');
  const L = JSON.parse(fs.readFileSync(file, 'utf8'));
  const text = wl(['audit']);
  const json = wl(['audit', '--json']);
  assert.equal(json.code, text.code);
  const out = JSON.parse(json.stdout);
  assert.ok(Object.hasOwn(out, 'signals'), `audit --json has no signals field: ${Object.keys(out).join(', ')}`);
  assert.ok(Array.isArray(out.signals));
  assert.ok(L.sessions);
});

test('R5 follow-up: a JSON secret whose value has spaces is masked whole', () => {
  const cases = [
    '{"password": "correct horse battery staple"}',
    '{"api_key":"abc def ghi jkl"}',
    '{"client_secret" : "two words"}',
  ];
  for (const c of cases) {
    const out = mask(c);
    assert.ok(out.includes(MASKED), `not masked: ${c} -> ${out}`);
    for (const word of ['horse', 'battery', 'staple', 'def', 'ghi', 'jkl', 'words']) {
      if (c.includes(word)) assert.ok(!out.includes(word), `"${word}" survived: ${c} -> ${out}`);
    }
  }
});

// ---------- the fresh Claude reviewer's findings (29 Nov) ----------
import { emptyLedger } from '../lib/store.js';
import { addAsk, newPackage, addReq, deferReq, cancelReq, pausePkg, touchSession, approvalText } from '../lib/model.js';
import { confirmed } from './helpers.js';

const RS = 'sess-review-1111';
const RT0 = Date.parse('2026-11-29T13:00:00Z');
const rat = (ms) => ({ session: RS, pid: 1, now: RT0 + ms });
function parts(...said) {
  const L = emptyLedger();
  touchSession(L, rat(0));
  confirmed(addAsk(L, rat(0), { text: 'Make the two deliverables.', source: 'prompt', capture: 'hook' }).ask);
  newPackage(L, rat(10), { title: 'Two deliverables', from: ['A-1'] });
  addReq(L, rat(20), 'WP-1', { text: 'first deliverable' });
  addReq(L, rat(30), 'WP-1', { text: 'second deliverable' });
  said.forEach((text, i) => confirmed(addAsk(L, rat(100 + i), { text, source: 'prompt', capture: 'hook' }).ask));
  return { L, c: rat(200), R: (n) => L.packages[0].requirements[n - 1] };
}

test('review P1-A: a quote that leaves out the owner\'s negation, or comes from a question, approves nothing', () => {
  const { L, c, R } = parts(
    'Do not cancel WP-1/R1, cancel WP-1/R2 instead.',
    "Don't defer the second deliverable.",
    'Never pause WP-1 while the demo runs.',
    'Should we cancel WP-1/R1? No, not yet.',
    'I never said to cancel WP-1/R1.',
  );
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), /says not to cancel|question/);
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'defer the second deliverable' }), /says not to defer/);
  assert.throws(() => pausePkg(L, c, 'WP-1', { owner: 'pause WP-1 while the demo runs' }), /says not to pause/);
  assert.deepEqual([R(1).state, R(2).state, L.packages[0].state], ['open', 'open', 'active']);
  // the same words where the owner did say it still approve, and the notice shows the clause
  const ok = parts('Keep R1 for now; cancel WP-1/R2, we do not need it.');
  cancelReq(ok.L, ok.c, 'WP-1/R2', { owner: 'cancel WP-1/R2' });
  assert.equal(ok.R(2).state, 'cancelled');
  const shown = approvalText(ok.L.approvals.at(-1));
  assert.match(shown, /cancelled WP-1\/R2/);
});

test('review P1-A: a quote from a question is refused even when the operation word matches', () => {
  const { L, c, R } = parts('Should we cancel WP-1/R1 or keep going with it?');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), /question/);
  assert.equal(R(1).state, 'open');
});

test('review P1-B: wl close refuses a package with no requirements, or owner asks with only optional ones', () => {
  const repo = gitRepo();
  const wl = (...args) => runWl(args, { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: 'sess-review-p1b' } });
  assert.equal(wl('add', 'Add a dark mode to the settings screen.').code, 0);
  assert.equal(wl('new', 'Dark mode', '--from', 'A-1').code, 0);
  const empty = wl('close', 'WP-1');
  assert.notEqual(empty.code, 0, `closed an empty package: ${empty.stdout}`);
  assert.match(empty.stdout + empty.stderr, /no requirements/);
  assert.equal(wl('req', 'WP-1', 'a nice-to-have tweak', '--optional').code, 0);
  const optional = wl('close', 'WP-1');
  assert.notEqual(optional.code, 0, `closed with only optional requirements: ${optional.stdout}`);
  assert.match(optional.stdout + optional.stderr, /mandatory requirement/);
  const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  assert.notEqual(L.packages[0].state, 'done');
});

import { spawn } from 'node:child_process';
import { ledgerPaths } from '../lib/store.js';
import { hostTranscript, typedEvent } from './helpers.js';

const waitUntil = async (cond, what, ms = 60000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

test('review P2-A: a busy-ledger Stop the repeat guard lets through is shown to the owner at the next session start', async () => {
  const repo = gitRepo();
  const S = 'sess-review-p2a';
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999981' };
  const hook = (event, obj = {}, extra = {}) => runWl(['hook', event], { cwd: repo, env: { ...env, ...extra }, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer.' });
  typedEvent(t, 'Build the importer.', { sessionId: S });
  const p = ledgerPaths(path.join(repo, '.git', 'agent-ledger'));
  const store = new URL('../lib/store.js', import.meta.url).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e',
    `const { update, ledgerPaths } = await import(${JSON.stringify(store)}); update(ledgerPaths(${JSON.stringify(p.dir)}), () => { for (let i = 0; i < 600 && process.ppid === ${process.pid}; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); });`]);
  const exited = new Promise((resolve) => holder.on('exit', resolve));
  try {
    await waitUntil(() => fs.existsSync(p.lock), 'the other writer to take the lock');
    const stop = (active) => JSON.parse(onShortBudget((busy) => hook('stop', { hook_event_name: 'Stop', stop_hook_active: active }, busy)).stdout || '{}');
    for (let i = 0; i < 3; i++) assert.equal(stop(i > 0).decision, 'block');
    const y = stop(true);
    assert.equal(y.decision, undefined, JSON.stringify(y));
  } finally {
    holder.kill('SIGKILL');
  }
  await exited; // its lock is now a dead holder's, which wl recovers
  const next = JSON.parse(hook('session-start', { hook_event_name: 'SessionStart', source: 'resume' }).stdout || '{}');
  assert.match(next.systemMessage ?? '', /a turn ended with work still open: .*ledger was busy/);
  const L = JSON.parse(fs.readFileSync(p.file, 'utf8'));
  assert.ok((L.counters?.yields ?? 0) >= 1, 'counted as a yield in wl stats');
});

test('review P3: a JSON or YAML secret runs to the closing quote of its own kind (an apostrophe inside is part of it)', () => {
  for (const c of [`{"password": "it's-a-long-secret-value"}`, `{"password": "correct horse's battery staple"}`, `password: 'say "hi" twice please'`]) {
    const out = mask(c);
    assert.ok(out.includes(MASKED), `not masked: ${c} -> ${out}`);
    for (const word of ['secret-value', 'battery', 'staple', 'twice']) if (c.includes(word)) assert.ok(!out.includes(word), `"${word}" survived: ${c} -> ${out}`);
  }
});

test('review P3: an imported record keeps its own time when it carries one (one without counts as said when imported: a documented limit)', () => {
  const repo = gitRepo();
  const S = 'sess-review-import';
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999982' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  const r = hook('import', { records: [
    { source: 'review-page', ref: 'card-1', text: 'Cancel the CSV export, we do not need it.' },
    { source: 'review-page', ref: 'card-2', text: 'Keep the JSON export.', at: '2026-11-20T10:00:00Z' },
  ] });
  assert.equal(r.code, 0, r.stderr);
  const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  const a1 = L.asks.find((a) => a.ref === 'card-1');
  const a2 = L.asks.find((a) => a.ref === 'card-2');
  assert.notEqual(a1.at_unknown, true, 'an import without its own time keeps the import time (review-page approvals still work)');
  assert.equal(a2.at, '2026-11-20T10:00:00.000Z', 'the record\'s own time is kept');
  assert.notEqual(a2.at_unknown, true);
});

// ---------- the reviewer's re-check (29 Nov, evening) ----------
import { stopGate } from '../lib/gate.js';

test('re-check P1: a negation set off by commas, or "no …ing", still refuses; the notice shows the owner\'s sentence', () => {
  const { L, c, R } = parts(
    'Do not, under any circumstances, cancel WP-1/R1.',
    "Please don't, at least for now, cancel WP-1/R1.",
    'No cancelling WP-1/R1 this week.',
  );
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), /says not to cancel|before it/);
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancelling WP-1/R1 this week' }), /says not to cancel|before it/);
  assert.equal(R(1).state, 'open');
  // "don't worry, …" is no negation of the operation, and the notice shows the whole sentence
  const ok = parts("Don't worry about the tests, cancel WP-1/R2 for now.");
  cancelReq(ok.L, ok.c, 'WP-1/R2', { owner: 'cancel WP-1/R2 for now' });
  assert.equal(ok.R(2).state, 'cancelled');
  assert.match(approvalText(ok.L.approvals.at(-1)), /in "don't worry about the tests, cancel wp-1\/r2 for now\."/);
});

test('re-check P2: separate lines are separate clauses and sentences (bullets and line-by-line instructions approve)', () => {
  const a = parts('Cancel WP-1/R2\nWhat about the docs?');
  cancelReq(a.L, a.c, 'WP-1/R2', { owner: 'Cancel WP-1/R2' });
  assert.equal(a.R(2).state, 'cancelled', 'a question on the next line is not this one');
  const b = parts("Don't cancel WP-1/R1\nCancel WP-1/R2");
  cancelReq(b.L, b.c, 'WP-1/R2', { owner: 'Cancel WP-1/R2' });
  assert.equal(b.R(2).state, 'cancelled', "R1's negation is on another line");
  assert.throws(() => cancelReq(b.L, b.c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), /says not to cancel/);
  const d = parts('- cancel WP-1/R2\n- defer WP-1/R1');
  cancelReq(d.L, d.c, 'WP-1/R2', { owner: 'cancel WP-1/R2' });
  deferReq(d.L, d.c, 'WP-1/R1', { owner: 'defer WP-1/R1' });
  assert.deepEqual([d.R(1).state, d.R(2).state], ['deferred', 'cancelled']);
});

test('re-check P3: a state that comes back three times in one stop chain lets the turn end, even when it alternates', () => {
  const { L, c } = parts();
  const unread = { why: 'this session\'s transcript was not read to its end (10 bytes left), so owner messages may be unread', fix: 'wl sweep, then stop again' };
  const actions = [];
  for (let i = 0; i < 8; i++) {
    const d = stopGate(L, { ...c, now: c.now + i * 10 }, { stopHookActive: i > 0, ...(i % 2 ? { unread } : {}) });
    actions.push(d.action);
    if (d.action === 'yield') break;
  }
  // A, B, A, B, A, B: each state blocked three times; the seventh stop (A again) is let through
  assert.deepEqual(actions, ['block', 'block', 'block', 'block', 'block', 'block', 'yield']);
});

// ---------- the reviewer's final pass (29 Nov, late) ----------
test('final P1: a negation on the line before a wrapped sentence, or before an ellipsis, refuses', () => {
  const { L, c, R } = parts('Please do not\ncancel WP-1/R1 yet.', 'Do not... cancel WP-1/R1.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1 yet' }), /says not to cancel|before it/);
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), /says not to cancel|before it/);
  assert.equal(R(1).state, 'open');
});

test('final P2: "Do not (under any circumstances) …" and "Under no circumstances …" refuse', () => {
  const { L, c, R } = parts('Do not (under any circumstances) cancel WP-1/R1.', 'Under no circumstances cancel WP-1/R1.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), /says not to cancel|before it/);
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Under no circumstances cancel WP-1/R1' }), /says not to cancel|before it/);
  assert.equal(R(1).state, 'open');
});

test('final over-refusals: "no later than" and "stop-gap" are no negations; a short message is shown whole in the notice', () => {
  const a = parts('Defer WP-1/R1 to no later than Friday.');
  deferReq(a.L, a.c, 'WP-1/R1', { owner: 'Defer WP-1/R1 to no later than Friday' });
  assert.equal(a.R(1).state, 'deferred');
  const b = parts('Use a stop-gap for now and cancel WP-1/R2.');
  cancelReq(b.L, b.c, 'WP-1/R2', { owner: 'cancel WP-1/R2' });
  assert.equal(b.R(2).state, 'cancelled');
  assert.match(approvalText(b.L.approvals.at(-1)), /in "use a stop-gap for now and cancel wp-1\/r2\."/);
  // bullets still split; a short two-line message is shown whole
  const d = parts('Thanks!\n- cancel WP-1/R2');
  cancelReq(d.L, d.c, 'WP-1/R2', { owner: 'cancel WP-1/R2' });
  assert.match(approvalText(d.L.approvals.at(-1)), /thanks!/);
});

test('last pass: in a long message the notice shows the line before the quote and what follows it (a later retraction, a wrapped negation)', () => {
  const filler = 'Here is some context about the release plan, the demo on Friday, the docs we still owe, and the CI runner we do not have yet, so please read all of it before acting. ';
  const long = filler.repeat(4); // over 600 characters: the window, not the whole message
  const a = parts(`${long}Cancel WP-1/R1. Actually no, keep it, we need it for the demo.`);
  cancelReq(a.L, a.c, 'WP-1/R1', { owner: 'Cancel WP-1/R1' });
  assert.match(approvalText(a.L.approvals.at(-1)), /actually no, keep it/);
  const b = parts(`${long}We must not ever\ncancel WP-1/R2 before the release.`);
  cancelReq(b.L, b.c, 'WP-1/R2', { owner: 'cancel WP-1/R2 before the release' });
  assert.match(approvalText(b.L.approvals.at(-1)), /we must not ever/);
});

test('last pass P3: a run-on sentence before the quote never pushes the quote\'s own sentence out of the notice', () => {
  const runOn = `${'and then we talked about the plan and the demo and the docs '.repeat(12)}and that was all. `;
  const a = parts(`${runOn}Cancel WP-1/R1 now, it is not needed.`);
  cancelReq(a.L, a.c, 'WP-1/R1', { owner: 'Cancel WP-1/R1 now' });
  assert.match(approvalText(a.L.approvals.at(-1)), /cancel wp-1\/r1 now, it is not needed/);
});

// ---------- V2.0 §16: recovery after compaction ----------
test('V2.0 §16: after compaction the SessionStart hook re-shows this session\'s open work', () => {
  const repo = gitRepo();
  const S = 'sess-compact-1';
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999983' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S } });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Add a dark mode toggle.' });
  typedEvent(t, 'Add a dark mode toggle.', { sessionId: S });
  assert.equal(wl('new', 'Dark mode', '--from', 'A-1').code, 0);
  assert.equal(wl('req', 'WP-1', 'Toggle in Settings').code, 0);
  const out = hook('session-start', { hook_event_name: 'SessionStart', source: 'compact' });
  const ctx = JSON.parse(out.stdout || '{}').hookSpecificOutput?.additionalContext ?? '';
  assert.match(ctx, /WP-1 "Dark mode"/, out.stdout);
  assert.match(ctx, /R1 open "Toggle in Settings"/, out.stdout);
});

// ---------- spec audit (30 Nov): §55, a check changed without the owner's words ----------
test('audit §55: a check changed on a reviewer\'s ref (no owner words) is shown to the owner like an approval', () => {
  const repo = gitRepo();
  const S = 'sess-audit-55';
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999984' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S } });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Add the CSV export.' });
  typedEvent(t, 'Add the CSV export.', { sessionId: S });
  assert.equal(wl('new', 'Export', '--from', 'A-1').code, 0);
  assert.equal(wl('req', 'WP-1', 'CSV export', '--check', 'test -f export.csv').code, 0);
  const r = wl('req', 'WP-1/R1', '--check', 'test -f README.md', '--reviewer', 'self-review');
  assert.equal(r.code, 0, r.stderr);
  assert.match(wl('status').stdout, /changed the contract of WP-1\/R1, 'reviewer: self-review'.*check: "test -f export\.csv" → "test -f README\.md"/s);
  const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  assert.equal(L.approvals?.at(-1)?.op, 'contract');
});

test('audit §9: a requirement made optional in a package that holds owner asks is shown at Stop; a check changed without owner words is labelled so', () => {
  const repo = gitRepo();
  const S = 'sess-audit-9';
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999985' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S } });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Add the CSV and JSON exports.' });
  typedEvent(t, 'Add the CSV and JSON exports.', { sessionId: S });
  assert.equal(wl('new', 'Exports', '--from', 'A-1').code, 0);
  assert.equal(wl('req', 'WP-1', 'CSV export', '--check', 'test -f README.md').code, 0);
  assert.equal(wl('req', 'WP-1', 'JSON export', '--optional').code, 0);
  assert.equal(wl('req', 'WP-1/R1', '--check', 'test -s README.md', '--reviewer', 'self').code, 0);
  assert.equal(wl('done', 'R1').code, 0);
  assert.equal(wl('verify', 'R1', '--run').code, 0);
  const out = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout || '{}');
  const msg = `${out.systemMessage ?? ''} ${out.reason ?? ''}`;
  assert.match(msg, /optional: WP-1\/R2 "JSON export"/, msg);
  assert.match(msg, /Decided without your words this turn: changed the contract of WP-1\/R1/, msg);
  assert.doesNotMatch(msg, /On your words this turn: changed the contract/, msg);
});

// ---------- pilot finding (30 Nov): background waits ended by the owner's messages ----------
import { waitEnded } from '../lib/gate.js';

test('pilot: a background wait holds while its job runs, even after the owner writes; an owner wait still ends then', () => {
  const at = Date.parse('2026-11-30T03:00:00Z');
  const now = at + 10 * 60 * 1000;
  const lastPromptAt = at + 5 * 60 * 1000; // the owner wrote after both waits began
  const bg = { at: new Date(at).toISOString(), on: 'background', job: 'job-123' };
  const owner = { at: new Date(at).toISOString(), on: 'owner' };
  assert.equal(waitEnded(bg, { now, lastPromptAt, backgroundTasks: [{ id: 'job-123' }] }), '', 'holds while the job runs');
  assert.equal(waitEnded(bg, { now, lastPromptAt, backgroundTasks: [] }), 'job no longer running');
  assert.equal(waitEnded(bg, { now, lastPromptAt }), '', 'job list unknown: the 30-minute rule, not the owner message');
  assert.equal(waitEnded(bg, { now: at + 31 * 60 * 1000, lastPromptAt }), 'wait expired');
  assert.equal(waitEnded(bg, { now: at + 31 * 60 * 1000, lastPromptAt, backgroundTasks: [{ id: 'job-123' }] }), 'wait expired', 'a running job never extends a wait past 30 minutes (R1-P2)');
  assert.equal(waitEnded(owner, { now, lastPromptAt }), 'wait expired: the owner has written since');
});
