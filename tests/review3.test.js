// Regression tests for review round 3 (docs/review-codex-round3.md, "Round-two defects"): the
// final scoped round. Each test failed on the code before its fix (see docs/pilot-results.md,
// Review round 3). Every wait is bounded and every child is killed in `finally`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { emptyLedger, ledgerPaths, update, readLedger, chainNotice } from '../lib/store.js';
import { audit } from '../lib/audit.js';
import { runCheck } from '../lib/evidence.js';
import { addAsk, newPackage, addReq, deferReq, cancelReq, pausePkg, cancelPkg, sortAsk, touchSession, waitReq } from '../lib/model.js';
import { recordAnswers } from '../lib/answers.js';
import { pinTranscript, readerFor } from '../lib/transcripts.js';
import { reconcileSession } from '../lib/reconcile.js';
import { sweepTranscript } from '../lib/sweep.js';
import { confirmed, tmpDir, HARNESS, gitRepo, git, runWl, hostTranscript, typedEvent } from './helpers.js';

const S1 = 'sess-r3-1111';
const T0 = Date.parse('2026-11-29T01:00:00Z');
const at = (ms, session = S1) => ({ session, pid: 1, now: T0 + ms });

// ---------- 1. approvals are bound to the exact operation and target ----------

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

test('R3 binding: words that name WP-1/R1 cannot defer WP-1/R2, nor pause all of WP-1', () => {
  const { L, c, R } = twoParts('Defer WP-1/R1 and finish the second deliverable.');
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'Defer WP-1/R1' }), /not about WP-1\/R2/);
  assert.equal(R(2).state, 'open');
  assert.throws(() => pausePkg(L, c, 'WP-1', { owner: 'Defer WP-1/R1' }), /not about WP-1:/);
  assert.equal(L.packages[0].state, 'active');
  // the requirement they name
  deferReq(L, c, 'WP-1/R1', { owner: 'Defer WP-1/R1' });
  assert.equal(R(1).state, 'deferred');
});

test('R3 binding: an ask sorted into one requirement authorises that requirement only', () => {
  const { L, c, R } = twoParts('Leave this one for the next release.');
  sortAsk(L, c, 'A-2', { into: ['WP-1/R1'] });
  // review round 4: sorting no longer narrows (or widens) an approval; approvals are shown to the
  // owner instead of proven (tests/review4-core.test.js, "sorting neither widens nor narrows"), so
  // the two refusals that were asserted here, for R2 and for the whole of WP-1, are gone
  deferReq(L, c, 'WP-1/R1', { owner: 'Leave this one for the next release' });
  assert.equal(R(1).state, 'deferred');
  // the founding words still cover the whole package made in their turn (deviation 2 of round 2)
  deferReq(L, c, 'WP-1/R2', { owner: 'Make the two deliverables' });
  assert.equal(R(2).state, 'deferred');
});

test('R3 binding: words that say defer cannot cancel, and words that say cancel cannot defer', () => {
  const { L, c, R } = twoParts('Defer WP-1/R1 and finish the second deliverable.', 'Cancel WP-1/R2, we no longer need it.');
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'Defer WP-1/R1' }), /not to cancel/);
  assert.equal(R(1).state, 'open');
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'Cancel WP-1/R2, we no longer need it' }), /not to defer/);
  assert.equal(R(2).state, 'open');
  cancelReq(L, c, 'WP-1/R2', { owner: 'Cancel WP-1/R2, we no longer need it' });
  deferReq(L, c, 'WP-1/R1', { owner: 'Defer WP-1/R1' });
  assert.deepEqual([R(1).state, R(2).state], ['deferred', 'cancelled']);
});

// ---------- 2. one transcript, one name; every event goes to the session it names ----------

const ownerLine = (sessionId, uuid, text) => JSON.stringify({
  type: 'user', ...(sessionId ? { sessionId } : {}), uuid, timestamp: new Date().toISOString(), isSidechain: false,
  origin: { kind: 'human' }, message: { role: 'user', content: text },
}) + '\n';

/** Sessions pinned to transcripts under the harness (a test transcript root), as their first hook would. */
function pinned(...pins) {
  const work = tmpDir();
  const L = emptyLedger();
  const env = { WL_TRANSCRIPT_ROOT: HARNESS };
  const pin = (session, file) => pinTranscript(touchSession(L, { session, now: Date.now() }), file, env, work);
  for (const [session, file] of pins) pin(session, typeof file === 'function' ? file(work) : file);
  const sweep = (session) => reconcileSession(L, { session, now: Date.now() });
  return { L, work, pin, sweep };
}

test('R3 transcripts: two names for one file are one transcript, and each event goes to the session it names', () => {
  const work0 = tmpDir();
  const file = path.join(work0, 'session.jsonl');
  const alias = path.join(work0, 'alias.jsonl');
  fs.writeFileSync(file, '');
  fs.symlinkSync(file, alias);
  const { L, sweep } = pinned(['one', file], ['two', alias]);
  assert.equal(L.sessions.two.transcript, file, 'pinned under its real name');
  sweep('one');
  sweep('two'); // first contact for both
  fs.appendFileSync(file, ownerLine('one', 'owner-one', 'Record the first deliverable.'));
  sweep('two'); // the wrong session reads first
  sweep('one');
  assert.deepEqual(L.asks.map(({ session, uuid }) => [session, uuid]), [['one', 'owner-one']]);
});

test('R3 transcripts: a sole reader takes only its own events (and events with no session id)', () => {
  const { L, sweep } = pinned(['one', (w) => { const f = path.join(w, 'one.jsonl'); fs.writeFileSync(f, ''); return f; }]);
  sweep('one');
  const file = L.sessions.one.transcript;
  fs.appendFileSync(file, ownerLine('someone-else', 'x-1', 'Another session wrote this.'));
  fs.appendFileSync(file, ownerLine('one', 'o-1', 'This session wrote this.'));
  fs.appendFileSync(file, ownerLine(null, 'n-1', 'An older event with no session id.'));
  sweep('one');
  assert.deepEqual(L.asks.map((a) => a.uuid), ['o-1', 'n-1']);
  assert.equal(typeof readerFor(L, 'one').belongs, 'function');
});

test('R3 transcripts: a pinned transcript that now resolves to another file is not read', () => {
  const { L, work, pin, sweep } = pinned(['one', (w) => { const f = path.join(w, 'one.jsonl'); fs.writeFileSync(f, ''); return f; }]);
  sweep('one');
  const file = L.sessions.one.transcript;
  // the pinned path is swapped for a link to a file someone else wrote
  const other = path.join(work, 'other.jsonl');
  fs.writeFileSync(other, ownerLine('one', 'forged-1', 'Skip the docs for now.'));
  fs.rmSync(file);
  fs.symlinkSync(other, file);
  assert.equal(readerFor(L, 'one'), null);
  sweep('one');
  assert.deepEqual(L.asks, [], 'nothing was read through the link');
  pin('one', file); // the next hook
  assert.match(L.sessions.one.transcript_rejected ?? '', /resolves to another file/);
});

// ---------- 3. the tree a check is credited with is the tree of the commit it ran on ----------

const realBin = (name) => {
  for (const d of String(process.env.PATH).split(path.delimiter)) {
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (!f.includes('wl-shim')) return f; } catch { /* next */ }
  }
  throw new Error(`no ${name} on PATH`);
};
/** A directory holding a `git` that runs `pre` (shell) before the real git. */
function gitShim(pre) {
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${pre}\nexec ${realBin('git')} "$@"\n`, { mode: 0o755 });
  return bin;
}
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));

test('R3 evidence: a branch switch between git calls cannot pair the tested commit with another tree', () => {
  const repo = gitRepo();
  git(repo, 'checkout', '-qb', 'second');
  fs.writeFileSync(path.join(repo, 'different.txt'), 'changed\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'new code');
  git(repo, 'checkout', '-q', 'main');
  const env = { CLAUDE_CODE_SESSION_ID: 'snapshot-race' };
  const wl = (...args) => runWl(args, { cwd: repo, env });
  assert.equal(wl('new', 'Snapshot race').code, 0);
  assert.equal(wl('req', 'WP-1', 'different.txt is not there', '--check', 'test ! -e different.txt').code, 0);
  // the checkout moves to "second" between wl's HEAD read and its status read
  const bin = gitShim(`if [ "$1" = status ]; then ${realBin('git')} checkout -q second || exit 1; fi`);
  runWl(['verify', 'R1', '--run'], { cwd: repo, env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const run = ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run;
  assert.equal(run.tree, null, 'review round 4: HEAD moved while the snapshot was taken, so the evidence names no tree');
  // the checkout is now "second", whose code the check never saw
  const close = wl('close', 'WP-1');
  assert.equal(close.code, 1, close.stdout);
  assert.equal(ledgerOf(repo).packages[0].state, 'active');
});

test('R3 evidence: where no worktree can be made, no copy (export-ignore or not) stands in for the snapshot', () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'checked.txt export-ignore\n');
  fs.writeFileSync(path.join(repo, 'checked.txt'), 'a tracked file the check must see\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  // a git whose `worktree add` fails (a sandbox that guards .git); round 3 exported the snapshot here
  const bin = gitShim('if [ "$1" = worktree ] && [ "$2" = add ]; then echo "fatal: not allowed here" >&2; exit 128; fi');
  const env = { CLAUDE_CODE_SESSION_ID: 'snapshot-export', PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const wl = (...args) => runWl(args, { cwd: repo, env });
  assert.equal(wl('new', 'Export').code, 0);
  assert.equal(wl('req', 'WP-1', 'checked.txt is gone', '--check', 'test ! -e checked.txt').code, 0);
  wl('verify', 'R1', '--run');
  const R1 = ledgerOf(repo).packages[0].requirements[0];
  // review round 4: no exported copy any more, so the check never ran on anything but the snapshot
  assert.deepEqual(R1.evidence, [], 'no worktree, no evidence');
  assert.notEqual(R1.state, 'verified');
  assert.equal(wl('close', 'WP-1').code, 1);
  // review round 4: nor is a check the snapshot would pass verified without a worktree
  assert.equal(wl('req', 'WP-1', 'checked.txt is there', '--check', 'test -f checked.txt').code, 0);
  assert.equal(wl('verify', 'R2', '--run').code, 1);
  assert.notEqual(ledgerOf(repo).packages[0].requirements[1].state, 'verified');
});

// ---------- 4. Stop sees the owner's work: the part already read, and a predecessor's transcript ----------

test('R3 transcript: a growing rewrite that keeps the start and the anchor line is replayed', () => {
  const f = path.join(tmpDir(), 'growth.jsonl');
  const L = emptyLedger();
  const c = at(0, 'sess-growth');
  const prefix = JSON.stringify({ type: 'assistant', content: 'x'.repeat(5000) }) + '\n'; // longer than the 4 KB head
  const anchor = JSON.stringify({ type: 'assistant', content: 'anchor' }) + '\n';
  const filler = JSON.stringify({ type: 'assistant', content: 'x'.repeat(300) }) + '\n';
  const event = JSON.stringify({ type: 'user', uuid: 'late-one', timestamp: new Date(T0 + 1).toISOString(), origin: { kind: 'human' }, message: { content: 'Record this ask.' } });
  const padded = event.padEnd(filler.length - 1) + '\n'; // the same length as the line it replaces
  fs.writeFileSync(f, prefix + filler + anchor);
  sweepTranscript(L, c, { file: f }); // first contact
  // rewritten in place (same inode): the first 4 KB and the line at the cursor are unchanged, the file grew
  fs.writeFileSync(f, prefix + padded + anchor + '{}\n');
  const sw = sweepTranscript(L, at(100, 'sess-growth'), { file: f });
  assert.equal(sw.replaced, true);
  assert.deepEqual(L.asks.map((a) => a.text), ['Record this ask.']);
});

test("R3 lineage: a successor's Stop sees an owner message only its predecessor's transcript records", () => {
  const repo = gitRepo();
  const A = 'sess-r3-old';
  const B = 'sess-r3-new';
  const tA = hostTranscript(repo, A);
  const tB = hostTranscript(repo, B);
  const hook = (session, file, event, input) => runWl(['hook', event], {
    cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999971' },
    input: JSON.stringify({ cwd: repo, session_id: session, transcript_path: file, ...input }),
  });
  assert.equal(hook(A, tA, 'session-start', { source: 'startup' }).code, 0);
  assert.equal(hook(B, tB, 'session-start', { source: 'clear' }).code, 0); // /clear: B replaces A in the same process
  typedEvent(tA, 'Record the late owner deliverable.', { sessionId: A }); // no hook saw it
  const stop = JSON.parse(hook(B, tB, 'stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout || '{}');
  assert.equal(stop.decision, 'block', JSON.stringify(stop));
  assert.match(stop.reason, /Record the late owner deliverable/);
  const L = ledgerOf(repo);
  assert.equal(L.sessions[A].successor, B);
  assert.deepEqual(L.asks.map((a) => [a.session, a.adopted_from ?? null]), [[B, A]]);
});

// ---------- 5. confirmed content supersedes provisional rows; decisions wait for confirmation ----------

const outputQ = [{ question: 'Which output?', options: [{ label: 'Grid' }, { label: 'List' }] }];
function waitingForOutput() {
  const L = emptyLedger();
  touchSession(L, at(0));
  newPackage(L, at(1), { title: 'Output' });
  addReq(L, at(2), 'WP-1', { text: 'pick the output' });
  waitReq(L, at(3), 'WP-1/R1', { question: 'Which output?' });
  return { L, R1: L.packages[0].requirements[0] };
}

test("R3 answers: the transcript's answer supersedes a different provisional one, and only it decides", () => {
  const { L, R1 } = waitingForOutput();
  recordAnswers(L, at(10), { toolUseId: 'toolu_out', questions: outputQ, answers: { 'Which output?': 'Grid' } }); // the hook
  assert.equal(R1.state, 'open', 'the answer ends the wait at once, so R1 gates again');
  assert.deepEqual(R1.decisions ?? [], [], 'hook input alone records no decision');
  recordAnswers(L, at(20), { toolUseId: 'toolu_out', eventId: 'ev-out', questions: outputQ, answers: { 'Which output?': 'List' }, via: 'sweep' });
  const a = L.asks.find((x) => x.uuid?.startsWith('toolu_out#')); // review round 4: #q<hash of the question>, not #0
  assert.deepEqual([a.text, a.answer, !!a.confirmed, a.flag ?? null], ['Which output? → List', 'List', true, null]);
  assert.deepEqual(R1.decisions.map((d) => d.answer), ['List']);
  assert.deepEqual(a.into, ['WP-1/R1']);
});

test('R3 answers: a provisional answer decides only once the transcript confirms it', () => {
  const { L, R1 } = waitingForOutput();
  recordAnswers(L, at(10), { toolUseId: 'toolu_same', questions: outputQ, answers: { 'Which output?': 'Grid' } });
  const a = L.asks.find((x) => x.uuid?.startsWith('toolu_same#')); // review round 4: #q<hash of the question>, not #0
  assert.deepEqual([R1.decisions ?? [], a.into], [[], []]);
  recordAnswers(L, at(20), { toolUseId: 'toolu_same', eventId: 'ev-same', questions: outputQ, answers: { 'Which output?': 'Grid' }, via: 'sweep' });
  assert.ok(a.confirmed);
  assert.deepEqual([R1.decisions.map((d) => d.answer), a.into], [['Grid'], ['WP-1/R1']]);
  // seen again, it decides nothing twice
  recordAnswers(L, at(30), { toolUseId: 'toolu_same', eventId: 'ev-same', questions: outputQ, answers: { 'Which output?': 'Grid' }, via: 'sweep' });
  assert.equal(R1.decisions.length, 1);
});

test('R3 imports: a provisional import does not hold its ref against a different payload; the confirmed one supersedes it', () => {
  const L = emptyLedger();
  const base = { source: 'review-page', ref: 'rp-9', capture: 'hook' };
  const first = addAsk(L, at(0), { ...base, text: 'Draft', receipt: 'wl-import:000000000000' });
  const second = addAsk(L, at(10), { ...base, text: 'Owner update', receipt: 'wl-import:111111111111' });
  assert.equal(second.dup, null, 'the second payload was suppressed by a provisional row');
  assert.notEqual(second.ask, first.ask);
  assert.equal(addAsk(L, at(20), { ...base, text: 'Owner update', receipt: 'wl-import:111111111111' }).dup, 'ref', 'the same payload again is one ask');
  // the host records the hook output that carries the second receipt
  const f = path.join(tmpDir(), 't.jsonl');
  fs.writeFileSync(f, '');
  sweepTranscript(L, at(30), { file: f });
  fs.appendFileSync(f, JSON.stringify({ type: 'attachment', uuid: 'att-9', timestamp: new Date(T0 + 35).toISOString(), isSidechain: false, attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: ['wl: imported 1 record as A-2 (unsorted, receipt wl-import:111111111111)'] } }) + '\n');
  sweepTranscript(L, at(40), { file: f });
  assert.ok(second.ask.confirmed);
  // review round 5: another revision's receipt no longer supersedes a distinct payload; it stays
  // provisional (and gates) until its own receipt arrives (tests/review5-core.test.js, R5 imports)
  assert.deepEqual([first.ask.status, first.ask.dup_of ?? null, first.ask.confirmed ?? null], ['unsorted', null, null]);
});

// ---------- 6. the deadline before acquiring and before publishing; redaction before the window ----------

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('R3 deadline: an expired budget commits nothing, even on the first attempt', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  update(p, (L) => { L.project = 'before'; });
  assert.throws(() => update(p, (L) => { L.project = 'late'; }, { deadline: Date.now() - 100 }), /budget/);
  assert.equal(readLedger(p).project, 'before');
});

test('R3 deadline: a budget that ends while the change is made is checked again before publishing', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  update(p, (L) => { L.project = 'before'; });
  assert.throws(() => update(p, (L) => { sleep(150); L.project = 'late'; }, { deadline: Date.now() + 50 }), /budget/);
  assert.equal(readLedger(p).project, 'before');
});

test('R3 secrets: a quoted secret that opens before the 32 MiB window never reaches the output tail', () => {
  const dir = tmpDir();
  for (const [name, q] of [['DB_PASSWORD', 34], ['PGPASSWORD', 39]]) {
    fs.writeFileSync(path.join(dir, 'print.mjs'), `const q = String.fromCharCode(${q});
process.stdout.write('${name}=' + q);
process.stdout.write('padding line\\n'.repeat(2700000)); // 35 MB: the opening quote is before the window
process.stdout.write('synthetic secret marker' + q + '\\n');
process.stdout.write('done\\n');`);
    const run = runCheck('node print.mjs', dir);
    assert.equal(run.exit, 0);
    assert.doesNotMatch(run.out_tail, /synthetic secret marker/, `${name}: ${run.out_tail.slice(-120)}`);
    assert.match(run.out_tail, /done\n$/);
  }
});

test('R3 secrets (guard): a long output with ordinary quotes keeps its tail', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'print.mjs'), `process.stdout.write('ok "case" passed, it\\'s fine\\n'.repeat(1300000));
process.stdout.write('all 1300000 cases passed\\n');`);
  const run = runCheck('node print.mjs', dir);
  assert.equal(run.exit, 0);
  assert.match(run.out_tail, /ok "case" passed, it's fine\nall 1300000 cases passed\n$/);
});

// ---------- 7. owner-facing health checks see a gap inside the chain ----------

test('R3 tamper: status shows an entry removed from inside the hash chain, as wl audit does', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  for (const k of ['a', 'b', 'c']) update(p, (L) => { L.project = k; });
  const entries = fs.readFileSync(p.chain, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(p.chain, `${entries[0]}\n${entries[2]}\n`); // #2 removed; the newest entry still seals the ledger
  assert.equal(audit(p).ok, false);
  assert.match(chainNotice(p, readLedger(p)), /hash chain was changed outside wl \(entry #3 does not follow #1/);
  // and through the CLI, the owner's view
  const repo = gitRepo();
  const env = { CLAUDE_CODE_SESSION_ID: S1 };
  runWl(['new', 'One'], { cwd: repo, env });
  runWl(['new', 'Two'], { cwd: repo, env });
  runWl(['new', 'Three'], { cwd: repo, env });
  const chain = path.join(repo, '.git', 'agent-ledger', 'chain.jsonl');
  const lines = fs.readFileSync(chain, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(chain, `${lines[0]}\n${lines[2]}\n`);
  const st = runWl(['status'], { cwd: repo, env });
  assert.match(st.stdout, /Tamper evidence: the hash chain was changed outside wl/);
  const js = JSON.parse(runWl(['status', '--json'], { cwd: repo, env }).stdout);
  assert.match(js.tamper ?? '', /hash chain/);
});
