// Regression tests for review round 1 (docs/review-codex-pilot-code.md).
// Each test reproduced its finding on the code before the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, git as spawnGit, confirmed, hostTranscript, typedEvent, inTime, onThisMac } from './helpers.js';
import { emptyLedger, resolveLedgerDir, ledgerPaths, readLedger } from '../lib/store.js';
import {
  addAsk, newPackage, addReq, transition, recordVerified, handoffPkg, claimPkg, sortAsk, pausePkg, blockReq, waitReq,
} from '../lib/model.js';
import { stopGate, notePrompt } from '../lib/gate.js';

// Every wait in these tests is bounded: a missing signal fails the test instead of hanging it.
async function waitFor(cond, what, ms = 60000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const S1 = 'sess-1111-aaaa';
const S2 = 'sess-2222-bbbb';
const T0 = Date.parse('2026-11-28T01:00:00Z');
const at = (min) => T0 + min * 60000;
const ctx = (session = S1, now = at(1), extra = {}) => ({ session, pid: 101, now, ...extra });
const ok = (L, id, c = ctx()) => {
  transition(L, c, id, 'done');
  recordVerified(L, c, id, { how: 'inspected', what: 'checked' }, { satisfies: true });
};

// ---------- P1 gate ----------

test('R1-P1 gate: an unclaimed hand-off stays gated until the claim commits', () => {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101 };
  notePrompt(L, ctx(S1, at(0)));
  addAsk(L, ctx(S1, at(0)), { text: 'Build the importer.', source: 'prompt', capture: 'hook' });
  newPackage(L, ctx(), { title: 'Importer', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'parse rows' });
  handoffPkg(L, ctx(S1, at(2)), 'WP-1', { next: 'finish parsing' });
  const d = stopGate(L, ctx(S1, at(3)), {});
  assert.equal(d.action, 'block', 'the handing session is still responsible');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R1']);
  assert.match(d.reason, /handed off, not claimed yet/);
  claimPkg(L, ctx(S2, at(4), { pid: 202 }), 'WP-1', {});
  assert.equal(stopGate(L, ctx(S1, at(5)), {}).action, 'allow', 'released once the claim commits');
  assert.equal(stopGate(L, ctx(S2, at(5)), {}).action, 'block', 'and now it gates the claimer');
});

// WP-10/R16: a wait on the owner ends at their next message in any session that has held the package
// since the wait began (the waiting session or a claimer), not only in the session that stops.
function waitThenHandOver({ answerAt = null } = {}) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101 };
  L.sessions[S2] = { pid: 202 };
  notePrompt(L, ctx(S2, at(0), { pid: 202 })); // the second session's last owner message is older than the wait
  notePrompt(L, ctx(S1, at(0)));
  addAsk(L, ctx(S1, at(0)), { text: 'Build the importer.', source: 'prompt', capture: 'hook' });
  newPackage(L, ctx(), { title: 'Importer', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'parse rows' });
  waitReq(L, ctx(S1, at(2)), 'R1', { question: 'Blue or green?' });
  if (answerAt !== null) notePrompt(L, ctx(S1, at(answerAt)));
  handoffPkg(L, ctx(S1, at(6)), 'WP-1', { next: 'finish parsing' });
  claimPkg(L, ctx(S2, at(7), { pid: 202 }), 'WP-1', {});
  return L;
}

test('R16 gate: a wait on the owner, answered in the session that asked, stays ended after a hand-off and claim', () => {
  const L = waitThenHandOver({ answerAt: 4 });
  const d = stopGate(L, ctx(S2, at(8), { pid: 202 }), {});
  assert.equal(d.action, 'block', `the owner wrote after the question, in the session that asked: ${d.systemMessage ?? ''}`);
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R1']);
  assert.match(d.reason, /WP-1\/R1 waiting \(wait expired: the owner has written since\)/);
});

test('R16 gate: an owner message in the first session after the claim ends the wait in the claimer too', () => {
  const L = waitThenHandOver();
  assert.equal(stopGate(L, ctx(S2, at(8), { pid: 202 }), {}).action, 'allow', 'nobody has written since the question: the wait holds in the claimer');
  notePrompt(L, ctx(S1, at(9)));
  const d = stopGate(L, ctx(S2, at(10), { pid: 202 }), {});
  assert.equal(d.action, 'block', `the owner wrote in a session that held the package since the wait: ${d.systemMessage ?? ''}`);
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-1/R1']);
});

test('R16 gate: a message from before the wait, or in a session that never held the package, does not end it', () => {
  const S3 = 'sess-3333-cccc';
  const L = waitThenHandOver();
  L.sessions[S3] = { pid: 303 };
  notePrompt(L, ctx(S3, at(9), { pid: 303 })); // an unrelated session: the owner is talking about something else
  const d = stopGate(L, ctx(S2, at(10), { pid: 202 }), {});
  assert.equal(d.action, 'allow');
  assert.deepEqual(d.exempt.filter((i) => i.kind === 'req').map((i) => `${i.ref} ${i.why}`), ['WP-1/R1 waiting on you']);
  // and the 30 minutes still end it
  assert.equal(stopGate(L, ctx(S2, at(33), { pid: 202 }), {}).action, 'block');
});

// WP-13/R5 (review round 17): the same rule through a dependency. Session A waits on the owner; session
// B holds a requirement that depends on the one that waits, in a package of its own. B never held A's
// package, so the owner writing in B answers nothing: B's dependent stays held, as A's wait does.
function waitWithDependentElsewhere() {
  const two = { pid: 202 };
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101 };
  L.sessions[S2] = two;
  notePrompt(L, ctx(S1, at(0)));
  notePrompt(L, ctx(S2, at(0), two));
  addAsk(L, ctx(S1, at(0)), { text: 'Build the importer.', source: 'prompt', capture: 'hook' });
  newPackage(L, ctx(), { title: 'Importer', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'parse rows' });
  newPackage(L, ctx(S2, at(1), two), { title: 'Loader' });
  addReq(L, ctx(S2, at(1), two), 'WP-2', { text: 'load the parsed rows', blockedBy: ['WP-1/R1'] });
  waitReq(L, ctx(S1, at(2)), 'WP-1/R1', { question: 'Blue or green?' });
  return L;
}
const heldInB = (d) => d.exempt.filter((i) => i.kind === 'req').map((i) => `${i.ref} ${i.why}`);

test('R16 gate, through a dependency: an owner message in a session that never held the waited-on package does not open that session\'s dependent', () => {
  const two = { pid: 202 };
  const L = waitWithDependentElsewhere();
  let d = stopGate(L, ctx(S2, at(3), two), {});
  assert.equal(d.action, 'allow', 'nobody has written since the question: the dependent is held');
  assert.deepEqual(heldInB(d), ['WP-2/R1 blocked by WP-1/R1']);

  notePrompt(L, ctx(S2, at(4), two)); // the owner writes only in B, about B's own work
  d = stopGate(L, ctx(S2, at(5), two), {});
  assert.deepEqual(d.open.map((i) => i.ref), [], `B never held WP-1, so the owner's message there does not end WP-1/R1's wait: ${d.reason ?? ''}`);
  assert.equal(d.action, 'allow');
  assert.deepEqual(heldInB(d), ['WP-2/R1 blocked by WP-1/R1']);
  // the two sessions agree: A's wait still holds too
  const a = stopGate(L, ctx(S1, at(5)), {});
  assert.equal(a.action, 'allow');
  assert.deepEqual(a.exempt.filter((i) => i.kind === 'req').map((i) => `${i.ref} ${i.why}`), ['WP-1/R1 waiting on you']);
});

test('R16 gate, through a dependency: the owner answering in the session that asked, or 30 minutes, still frees the dependent', () => {
  const two = { pid: 202 };
  const L = waitWithDependentElsewhere();
  notePrompt(L, ctx(S2, at(4), two));
  notePrompt(L, ctx(S1, at(6))); // the answer, where the question was asked
  const d = stopGate(L, ctx(S2, at(7), two), {});
  assert.equal(d.action, 'block', 'the wait is over, so the dependent is runnable work');
  assert.deepEqual(d.open.map((i) => i.ref), ['WP-2/R1']);
  assert.equal(stopGate(L, ctx(S1, at(7)), {}).action, 'block', 'and it is over in A as well');

  const late = waitWithDependentElsewhere();
  notePrompt(late, ctx(S2, at(4), two));
  const e = stopGate(late, ctx(S2, at(33), two), {});
  assert.equal(e.action, 'block', 'every wait ends after 30 minutes');
  assert.deepEqual(e.open.map((i) => i.ref), ['WP-2/R1']);
});

test('R1-P1 gate: an actionable ask cannot be sorted into a done, cancelled or paused package', () => {
  const L = emptyLedger();
  confirmed(addAsk(L, ctx(S1, at(0)), { text: 'Build it. Pause the docs pass for now.', source: 'prompt', capture: 'hook' }).ask);
  newPackage(L, ctx(), { title: 'Done one', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'a' });
  ok(L, 'WP-1/R1');
  L.packages[0].state = 'done';
  newPackage(L, ctx(), { title: 'Paused one' });
  addReq(L, ctx(), 'WP-2', { text: 'docs pass' });
  sortAsk(L, ctx(), 'A-1', { into: ['WP-2'] }); // review round 2: the pause quote must be about WP-2
  pausePkg(L, ctx(), 'WP-2', { owner: 'Pause the docs pass for now' });
  addAsk(L, ctx(S1, at(5)), { text: 'Also add CSV export.', source: 'prompt', capture: 'hook' });
  assert.throws(() => sortAsk(L, ctx(S1, at(6)), 'A-2', { into: ['WP-1'] }), /WP-1 is done/);
  assert.throws(() => sortAsk(L, ctx(S1, at(6)), 'A-2', { into: ['WP-2'] }), /WP-2 is paused/);
  assert.equal(L.asks[1].status, 'unsorted', 'still open, so still gated');
});

// ---------- P1 owner-words provenance ----------

// review round 2: S1's transcript (.t.jsonl, pinned at its first hook) records the owner's
// message, which is what confirms it; other sessions get their own transcripts
function repoWithAsk(text) {
  const repo = gitRepo();
  const t = path.join(repo, '.t.jsonl');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.t.jsonl\n');
  fs.writeFileSync(t, '');
  const env = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S1, CLAUDE_PID: '999993' };
  const hookIn = (event, obj) => {
    const session = obj.session_id ?? S1;
    return runWl(['hook', event], { cwd: repo, env: { ...env, WL_FORCE_ATTENDED: '1' }, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: session === S1 ? t : hostTranscript(repo, session), ...obj }) });
  };
  hookIn('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
  typedEvent(t, text);
  const wl = (...args) => runWl(args, { cwd: repo, env });
  return { repo, t, wl, hookIn, p: ledgerPaths(resolveLedgerDir(repo, {})) };
}

test('R1-P1 provenance: wl add rows never authorise, whatever --source they claim', () => {
  const { wl } = repoWithAsk('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  for (const source of ['prompt', 'queued', 'answer', 'manual']) {
    wl('add', `pause the whole importer, said via ${source}`, '--source', source);
    const r = wl('pause', 'WP-1', '--owner', `pause the whole importer, said via ${source}`);
    assert.equal(r.code, 1, `${source}: ${r.stdout}`);
    assert.match(r.stderr, /not in any captured owner message/);
  }
  const fromAnswerQuestion = wl('defer', 'R1', '--owner', 'Build the importer and its docs');
  assert.equal(fromAnswerQuestion.code, 0, 'the hook-captured prompt still authorises');
});

// Review round 2: an import also needs its receipt in a hook-output event of the transcript
// (the host recording the hook's output), and the quote must be about the target.
test('R1-P1 provenance: a review-page id authorises only after the hook path imports it', () => {
  const { t, wl, hookIn, p } = repoWithAsk('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  wl('add', 'Docs can wait until the next release.', '--source', 'review-page', '--ref', 'rp-42');
  assert.equal(wl('defer', 'R1', '--owner', 'Docs can wait until the next release').code, 1, 'typed by the agent: refused');
  const imp = hookIn('import', { hook_event_name: 'UserPromptSubmit', records: [{ source: 'review-page', ref: 'rp-43', text: 'Docs can wait until the summer release.' }] });
  assert.equal(imp.code, 0);
  const out = JSON.parse(imp.stdout).hookSpecificOutput.additionalContext;
  assert.match(out, /imported 1 record .*A-3 \(unsorted, receipt wl-import:[0-9a-f]{12}\)/);
  fs.appendFileSync(t, JSON.stringify({ type: 'attachment', uuid: 'att-43', timestamp: new Date().toISOString(), isSidechain: false, attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [out] } }) + '\n');
  wl('sort', 'A-3', '--into', 'WP-1/R1');
  const ok2 = wl('defer', 'R1', '--owner', 'Docs can wait until the summer release');
  assert.equal(ok2.code, 0, ok2.stderr);
  const a = readLedger(p).asks.find((x) => x.ref === 'rp-43');
  assert.equal(a.capture, 'hook');
  // importing the same record again is a no-op
  hookIn('import', { hook_event_name: 'UserPromptSubmit', records: [{ source: 'review-page', ref: 'rp-43', text: 'Docs can wait until the summer release.' }] });
  assert.equal(readLedger(p).asks.filter((x) => x.ref === 'rp-43').length, 1);
});

// ---------- P1 secrets ----------

test('R1-P1 secrets: a credential in an answer note never reaches the injected context', () => {
  const { repo, hookIn, p } = repoWithAsk('Set up the deploy.');
  const secret = 'abc123secretXYZ987';
  const r = hookIn('answer', {
    hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_s1',
    tool_input: { questions: [{ question: 'Which token=hunter2SECRETvalue should I use?', options: [{ label: 'The old one' }] }] },
    tool_response: { answers: { 'Which token=hunter2SECRETvalue should I use?': `use token=${secret} please` } },
  });
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stdout, new RegExp(secret));
  assert.doesNotMatch(r.stdout, /hunter2SECRETvalue/);
  assert.doesNotMatch(fs.readFileSync(p.file, 'utf8'), new RegExp(secret));
  void repo;
});

test('R1-P1 secrets: hand-off metadata is masked in the ledger, backups and start context', () => {
  const { repo, wl, hookIn, p } = repoWithAsk('Build the importer.');
  const tok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  spawnGit(repo, 'checkout', '-q', '-b', `feature/${tok}`);
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'parse rows');
  const h = wl('handoff', 'WP-1', '--next', 'finish parsing');
  assert.equal(h.code, 0, h.stderr);
  assert.doesNotMatch(h.stdout, new RegExp(tok));
  const L = readLedger(p);
  assert.doesNotMatch(JSON.stringify(L.packages[0].handoff), new RegExp(tok));
  assert.match(L.packages[0].handoff.head, /^[0-9a-f]{40}$/, 'a commit id is not a secret and stays');
  for (const b of fs.readdirSync(p.backups)) assert.doesNotMatch(fs.readFileSync(path.join(p.backups, b), 'utf8'), new RegExp(tok));
  const ctxOut = hookIn('session-start', { hook_event_name: 'SessionStart', source: 'startup', session_id: S2 });
  assert.doesNotMatch(ctxOut.stdout, new RegExp(tok));
});

test('R1-P1 secrets: text is redacted before it is clipped', () => {
  const L = emptyLedger();
  newPackage(L, ctx(), { title: 'Keys' });
  addReq(L, ctx(), 'WP-1', { text: 'rotate' });
  const token = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d'; // 40 chars: masked whole, but not if cut first
  blockReq(L, ctx(), 'R1', `${'x'.repeat(30)} ${token}`, { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const logged = L.packages[0].log.at(-1).event;
  assert.doesNotMatch(logged, /aB3dE5fG7hJ9kL1m/, logged);
  assert.match(logged, /«masked»/);
});

// ---------- P1 contract versioning ----------

test('R1-P1 contract: changing the check or acceptance reopens; close needs current-contract evidence', async () => {
  const { update } = await import('../lib/store.js');
  const { verifyRun, closePackage } = await import('../lib/evidence.js');
  const { setCheck } = await import('../lib/model.js');
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const c = () => ({ session: S1, pid: 101, now: Date.now() });
  update(p, (L) => {
    newPackage(L, c(), { title: 'Parser' });
    addReq(L, c(), 'WP-1', { text: 'a.txt exists', check: 'test -f a.txt' });
  });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  assert.equal(verifyRun(p, c(), 'R1', undefined, { cwd: repo }).verified, true);
  update(p, (L) => { setCheck(L, c(), 'R1', { check: 'grep -q zzz a.txt', reviewer: 'review round 1' }); });
  const R1 = readLedger(p).packages[0].requirements[0];
  assert.notEqual(R1.state, 'verified', 'a new contract does not inherit the old pass');
  assert.equal(R1.contract_v, 2);
  const c1 = closePackage(p, c(), 'WP-1', { cwd: repo });
  assert.equal(c1.closed, false);
  // acceptance criteria are part of the contract too
  fs.writeFileSync(path.join(repo, 'a.txt'), 'zzz');
  assert.equal(verifyRun(p, c(), 'R1', undefined, { cwd: repo }).verified, true);
  update(p, (L) => { setCheck(L, c(), 'R1', { accept: 'zzz appears twice', reviewer: 'review round 1' }); });
  assert.notEqual(readLedger(p).packages[0].requirements[0].state, 'verified');
  assert.equal(closePackage(p, c(), 'WP-1', { cwd: repo }).closed, false);
});

// ---------- P1 evidence binding ----------

async function evidenceSetup(where = 'git') {
  const { update } = await import('../lib/store.js');
  const ev = await import('../lib/evidence.js');
  const repo = where === 'git' ? gitRepo() : (await import('./helpers.js')).tmpDir();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const c = () => ({ session: S1, pid: 101, now: Date.now() });
  update(p, (L) => { newPackage(L, c(), { title: 'Bind' }); });
  return { repo, p, c, update, ...ev };
}

test('R1-P1 evidence: a missing check directory is refused, never run somewhere else', async () => {
  const { repo, p, c, update, verifyRun, checkDirFor } = await evidenceSetup();
  fs.mkdirSync(path.join(repo, 'app'));
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'marker', check: 'test -f marker.txt', checkDir: checkDirFor(path.join(repo, 'app')) }); });
  fs.writeFileSync(path.join(repo, 'marker.txt'), 'at the root, not in app/');
  fs.rmSync(path.join(repo, 'app'), { recursive: true });
  assert.throws(() => verifyRun(p, c(), 'R1', undefined, { cwd: repo }), /directory app is missing/);
  assert.notEqual(readLedger(p).packages[0].requirements[0].state, 'verified');
});

// Review round 2: checks run on a snapshot in a temporary worktree, so a check that writes
// files changes only its own copy; the evidence names the snapshot it ran on. (Round 1 had to
// refuse such a pass because the check ran in the real, mutable checkout.)
test('R1-P1 evidence: a tree that changed during the run is not verified', async () => {
  const { repo, p, c, update, verifyRun } = await evidenceSetup();
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'rewrites a tracked file', check: `node -e "require('fs').appendFileSync('README.md','changed by the check')"` }); });
  const r = verifyRun(p, c(), 'R1', undefined, { cwd: repo });
  assert.equal(r.exit, 0);
  assert.equal(r.verified, true, 'the snapshot it ran on is what the evidence names');
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# test repo\n', 'the real checkout was never touched');
});

test('R1-P1 evidence: an unknown tree is not verified, and close needs a known matching tree', async () => {
  const { repo, p, c, update, verifyRun, closePackage, CHECK_RUNNER } = await evidenceSetup('plain');
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'outside git', check: 'test -d .' }); });
  const r = verifyRun(p, c(), 'R1', undefined, { cwd: repo });
  assert.equal(r.exit, 0);
  assert.equal(r.verified, false);
  assert.match(r.why, /tree is unknown/);
  // tested evidence recorded with an unknown tree (as older versions did) can't close. The record
  // carries this wl's check runner, so the tree is what refuses it: with none recorded it is refused
  // before that, as another runner's (WP-14/R1, tests/review39-round21.test.js)
  update(p, (L) => {
    const R1 = L.packages[0].requirements[0];
    R1.evidence.push({ how: 'tested', satisfied: true, contract_v: R1.contract_v, run: { cmd: 'test -d .', exit: 0, tree: null, runner: CHECK_RUNNER } });
    R1.state = 'verified';
  });
  const cl = closePackage(p, c(), 'WP-1', { cwd: repo });
  assert.equal(cl.closed, false);
  assert.match(cl.problems.join('\n'), /unknown/);
});

// ---------- P1 lock takeover ----------

test('R1-P1 lock: a stalled live writer keeps its lock through the rename; no update is lost', async () => {
  const { spawn } = await import('node:child_process');
  const { update, tmpDirLocal } = { update: (await import('../lib/store.js')).update, tmpDirLocal: (await import('./helpers.js')).tmpDir };
  const dir = path.join(tmpDirLocal(), 'agent-ledger');
  const p = ledgerPaths(dir);
  update(p, (L) => { L.asks.push({ id: 'seed' }); });
  const marker = path.join(dir, '..', 'A-holds-the-lock');
  const storeUrl = new URL('../lib/store.js', import.meta.url).href;
  // writer A: passes its final checks, then stalls 1.5 s before renaming (a suspended process)
  const a = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { ledgerPaths, update } from ${JSON.stringify(storeUrl)};
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    update(ledgerPaths(${JSON.stringify(dir)}), (L) => { L.asks.push({ id: 'from-A' }); }, {
      beforeRename: () => { fs.writeFileSync(${JSON.stringify(marker)}, 'x'); sleep(1500); },
    });`], { stdio: 'inherit' });
  const exited = new Promise((r) => a.on('exit', r));
  try {
    await waitFor(() => fs.existsSync(marker), 'writer A to stall before its rename');
    // writer B: an impatient writer (300 ms stale age) must not take a live holder's lock
    update(p, (L) => { L.asks.push({ id: 'from-B' }); }, { staleMs: 300, waitMs: 10000 });
    await exited;
  } finally {
    a.kill('SIGKILL');
  }
  const ids = readLedger(p).asks.map((x) => x.id).sort();
  assert.deepEqual(ids, ['from-A', 'from-B', 'seed'], 'both committed updates survive');
});

// ---------- P2 hook deadline under contention ----------

test('R1-P2 deadline: under lock contention a hook reports the failure before the host timeout', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const { repo, p } = repoWithAsk('Something to capture first.');
  // a live process holds the lock and keeps it looking fresh
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs'), path = require('path');
    const lock = ${JSON.stringify(p.lock)};
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner'), JSON.stringify({ pid: process.pid, start: Math.round(performance.timeOrigin), token: 'holder' }));
    setInterval(() => { const t = new Date(); try { fs.utimesSync(lock, t, t); } catch {} }, 300);
    setInterval(() => { if (process.ppid !== ${process.pid}) process.exit(0); }, 500); // ended with the test file, if not before
    setTimeout(() => process.exit(0), 300000);`]);
  let r;
  let ms;
  let host;
  try {
    await waitFor(() => fs.existsSync(path.join(p.lock, 'owner')), 'the holder to take the lock');
    host = onThisMac(10000); // the host's hook timeout
    const t0 = Date.now();
    r = spawnSync(process.execPath, [new URL('../bin/wl', import.meta.url).pathname, 'hook', 'prompt'], {
      cwd: repo, encoding: 'utf8', timeout: host,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' },
      input: JSON.stringify({ session_id: S1, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'a message while the ledger is busy' }),
    });
    ms = Date.now() - t0;
  } finally {
    holder.kill('SIGKILL');
  }
  assert.equal(r.signal, null, `the host killed the hook after ${ms} ms`);
  assert.equal(r.status, 0);
  // (on a Mac at least twice as slow as a quiet one, the hook can reach its whole budget before its 5 s at the lock are up)
  const said = host >= 20000 ? /^Ledger capture failed: (the ledger is locked|out of time: the hook budget ended while waiting for the ledger lock)/ : /^Ledger capture failed: the ledger is locked/;
  assert.match(JSON.parse(r.stdout).systemMessage, said);
  assert.ok(ms < host - 1000, `${ms} ms of the host's ${host}`);
});

test('R1-P1 lock: a lock whose holder process has ended is broken at once, whatever its age', async () => {
  const { spawn } = await import('node:child_process');
  const { update, tmpDirLocal } = { update: (await import('../lib/store.js')).update, tmpDirLocal: (await import('./helpers.js')).tmpDir };
  const p = ledgerPaths(path.join(tmpDirLocal(), 'agent-ledger'));
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  const pid = child.pid;
  await new Promise((r) => { child.on('exit', r); child.kill('SIGKILL'); });
  fs.mkdirSync(p.lock, { recursive: true });
  fs.writeFileSync(path.join(p.lock, 'owner'), JSON.stringify({ pid, start: Date.now() - 1000, token: 'dead' }));
  const t0 = Date.now();
  update(p, (L) => { L.project = 'after a dead holder'; }, { waitMs: 60000 });
  const ms = Date.now() - t0;
  assert.ok(inTime(ms, 1500), `no waiting for an age limit: ${ms} ms`); // a hook waits 5 s for the lock
  assert.equal(readLedger(p).project, 'after a dead holder');
  assert.match(fs.readFileSync(p.errors, 'utf8'), /broke a stale lock \(holder process \d+ has ended/);
});

// ---------- P1 transcript replacement and parse failure ----------

const evLine = (uuid, ts, text, extra = {}) => JSON.stringify({ type: 'user', uuid, timestamp: ts, sessionId: S1, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: text }, ...extra }) + '\n';

async function sweepSetup() {
  const { update } = await import('../lib/store.js');
  const { sweepTranscript } = await import('../lib/sweep.js');
  const d = (await import('./helpers.js')).tmpDir();
  const file = path.join(d, 't.jsonl');
  const p = ledgerPaths(path.join(d, 'agent-ledger'));
  const now = Date.parse('2026-11-28T02:00:00Z');
  const sweep = (t = now) => update(p, (L) => sweepTranscript(L, { session: S1, pid: 1, now: t }, { file }));
  // history from before the hooks, then first contact at 02:00
  fs.writeFileSync(file, evLine('h-1', '2026-11-28T01:00:00Z', 'old history the ledger never imports'));
  sweep();
  fs.appendFileSync(file, evLine('u-1', '2026-11-28T02:01:00Z', 'first owner message after first contact'));
  sweep(now + 120000);
  return { file, p, sweep, now };
}
const texts = (p) => readLedger(p).asks.map((a) => a.text);
const replaceFile = (file, content) => { const tmp = file + '.new'; fs.writeFileSync(tmp, content); fs.renameSync(tmp, file); };

test('R1-P1 transcript: a larger replacement file is replayed, not read from the old offset', async () => {
  const { file, p, sweep, now } = await sweepSetup();
  // the new file (new inode) is longer; its new owner message sits inside the old offset range
  replaceFile(file, evLine('h-1', '2026-11-28T01:00:00Z', 'old history the ledger never imports')
    + evLine('u-1', '2026-11-28T02:01:00Z', 'first owner message after first contact')
    + evLine('u-2', '2026-11-28T02:02:00Z', 'a message the old offset would skip') + 'x'.repeat(10) + '\n');
  const r = sweep(now + 240000);
  assert.equal(r.replaced, true);
  assert.deepEqual(texts(p), ['first owner message after first contact', 'a message the old offset would skip']);
});

test('R1-P1 transcript: a shorter replacement is replayed with uuid dedupe and no backlog import', async () => {
  const { file, p, sweep, now } = await sweepSetup();
  replaceFile(file, evLine('h-1', '2026-11-28T01:00:00Z', 'old history the ledger never imports')
    + evLine('u-3', '2026-11-28T02:03:00Z', 'short but new'));
  const r = sweep(now + 300000);
  assert.equal(r.replaced, true);
  assert.deepEqual(texts(p), ['first owner message after first contact', 'short but new']);
  assert.ok(readLedger(p).log.some((e) => /transcript replaced/.test(e.event)));
});

test('R1-P1 transcript: an in-place rewrite of the same size is caught by the anchor hash', async () => {
  const { file, p, sweep, now } = await sweepSetup();
  const size = fs.statSync(file).size;
  const body = evLine('h-1', '2026-11-28T01:00:00Z', 'old history the ledger never imports') + evLine('u-4', '2026-11-28T02:04:00Z', 'rewritten in place');
  const padded = body.length <= size ? body.slice(0, -1) + ' '.repeat(size - body.length) + '\n' : body;
  fs.writeFileSync(file, padded); // same inode
  assert.equal(fs.statSync(file).size, size);
  const r = sweep(now + 360000);
  assert.equal(r.replaced, true);
  assert.ok(texts(p).includes('rewritten in place'));
});

test('R1-P1 transcript: a malformed owner line keeps a recovery point and is surfaced', async () => {
  const { file, p, sweep, now } = await sweepSetup();
  fs.appendFileSync(file, '{"type":"user","uuid":"bad-1","message":{"content":"half a json line\n');
  fs.appendFileSync(file, evLine('u-5', '2026-11-28T02:05:00Z', 'the next good line still arrives'));
  const r = sweep(now + 420000);
  assert.equal(r.unreadable.length, 1);
  const cur = readLedger(p).sweep[file];
  assert.equal(cur.unreadable.length, 1);
  assert.ok(cur.unreadable[0].offset > 0 && cur.unreadable[0].bytes > 0);
  assert.ok(texts(p).includes('the next good line still arrives'));
});

test('R1-P1 transcript: the stop hook surfaces unreadable owner lines to the owner', async () => {
  const { repo, hookIn } = repoWithAsk('Start.');
  const t = path.join(repo, '.t.jsonl');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.t.jsonl\n');
  fs.writeFileSync(t, '');
  hookIn('session-start', { hook_event_name: 'SessionStart', source: 'startup', transcript_path: t });
  fs.appendFileSync(t, '{"type":"user","uuid":"bad-2","origin":{"kind":"human"},"message":{"content":"broken\n');
  const r = hookIn('stop', { hook_event_name: 'Stop', stop_hook_active: false, transcript_path: t });
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /1 transcript line could not be read/);
});

test('R1-P1 transcript: a huge last line (over the anchor window) is not mistaken for a replacement', async () => {
  const { file, p, sweep, now } = await sweepSetup();
  const huge = JSON.stringify({ type: 'user', uuid: 't-big', toolUseResult: { stdout: 'y' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'z'.repeat(300 * 1024) }] } }) + '\n';
  fs.appendFileSync(file, huge);
  sweep(now + 500000);
  fs.appendFileSync(file, evLine('u-9', '2026-11-28T02:09:00Z', 'after the huge line'));
  const r = sweep(now + 600000);
  assert.equal(r.replaced, false);
  assert.ok(texts(p).includes('after the huge line'));
});

// ---------- P2 wait exemptions ----------

function waitSetup(n = 2) {
  const L = emptyLedger();
  notePrompt(L, ctx(S1, at(0)));
  newPackage(L, ctx(), { title: 'Waits' });
  for (let i = 1; i <= n; i++) addReq(L, ctx(), 'WP-1', { text: `part ${i}` });
  return L;
}

test('R1-P2 waits: a background task marked completed no longer holds the wait', async () => {
  const { waitReq } = await import('../lib/model.js');
  const L = waitSetup(1);
  waitReq(L, ctx(S1, at(2)), 'R1', { on: 'background', job: 'b-42' });
  const done = [{ id: 'b-42', type: 'shell', status: 'completed', description: 'npm test' }];
  const d = stopGate(L, ctx(S1, at(3)), { backgroundTasks: done });
  assert.equal(d.action, 'block');
  assert.match(d.reason, /job no longer running/);
});

test('R1-P2 waits: a running task does not extend a wait past the 30-minute deadline', async () => {
  const { waitReq } = await import('../lib/model.js');
  const L = waitSetup(1);
  waitReq(L, ctx(S1, at(2)), 'R1', { on: 'background', job: 'b-43' });
  const live = [{ id: 'b-43', type: 'shell', status: 'running', description: 'npm run build' }];
  assert.equal(stopGate(L, ctx(S1, at(20)), { backgroundTasks: live }).action, 'allow');
  const late = stopGate(L, ctx(S1, at(40)), { backgroundTasks: live });
  assert.equal(late.action, 'block');
  assert.match(late.reason, /wait expired/);
});

test('R1-P2 waits: a dependent is not exempt once its prerequisite wait has expired', async () => {
  const { waitReq } = await import('../lib/model.js');
  const L = waitSetup(1);
  addReq(L, ctx(), 'WP-1', { text: 'needs part 1', blockedBy: ['R1'] });
  waitReq(L, ctx(S1, at(2)), 'R1', { question: 'Blue or green?' });
  assert.equal(stopGate(L, ctx(S1, at(3)), {}).action, 'allow');
  notePrompt(L, ctx(S1, at(10))); // the owner wrote: the wait is over
  const d = stopGate(L, ctx(S1, at(11)), {});
  assert.deepEqual(d.open.map((i) => i.ref).sort(), ['WP-1/R1', 'WP-1/R2']);
});

// ---------- P2 equal-text merges ----------

test('R1-P2 merges: a typed repeat does not merge into an earlier queued ask', async () => {
  const { file, p, sweep, now } = await sweepSetup();
  fs.appendFileSync(file, JSON.stringify({ type: 'attachment', uuid: 'q-7', timestamp: '2026-11-28T02:06:00Z', isSidechain: false, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'run the tests again' } }) + '\n');
  sweep(now + 400000);
  fs.appendFileSync(file, evLine('u-8', '2026-11-28T02:08:00Z', 'run the tests again'));
  sweep(now + 500000);
  const asks = readLedger(p).asks.filter((a) => a.text === 'run the tests again');
  assert.deepEqual(asks.map((a) => a.uuid), ['q-7', 'u-8'], 'two events, two asks');
});

test('R1-P2 merges: separate submissions within seconds stay separate; one submission seen twice is one', () => {
  const { repo, hookIn, p } = repoWithAsk('first');
  const t = path.join(repo, '.t.jsonl');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.t.jsonl\n');
  fs.writeFileSync(t, '');
  const say = (text) => hookIn('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text, transcript_path: t, source: 'user' });
  say('yes');
  say('yes'); // the same submission delivered to a second registration: same transcript position
  fs.appendFileSync(t, evLine('e-1', new Date().toISOString(), 'yes') + JSON.stringify({ type: 'assistant', uuid: 'a-1', message: { content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  say('yes'); // a new submission seconds later: the transcript has moved on
  // review round 2: the second registration's capture stays a row, marked a duplicate once the
  // transcript shows one event at that position
  const yes = readLedger(p).asks.filter((a) => a.text === 'yes' && a.status !== 'duplicate');
  assert.equal(yes.length, 2);
});

test('R1-P2 merges: hook captures pair with their transcript events one to one, in order', async () => {
  const { update } = await import('../lib/store.js');
  const { sweepTranscript } = await import('../lib/sweep.js');
  const d = (await import('./helpers.js')).tmpDir();
  const file = path.join(d, 't.jsonl');
  const p = ledgerPaths(path.join(d, 'agent-ledger'));
  fs.writeFileSync(file, '');
  update(p, (L) => sweepTranscript(L, ctx(S1, at(0)), { file }));
  update(p, (L) => { addAsk(L, ctx(S1, at(1)), { text: 'yes', source: 'prompt', capture: 'hook', mark: 0 }); });
  update(p, (L) => { addAsk(L, ctx(S1, at(2)), { text: 'yes', source: 'prompt', capture: 'hook', mark: 400 }); });
  fs.appendFileSync(file, evLine('e-1', new Date(at(1)).toISOString(), 'yes') + evLine('e-2', new Date(at(2)).toISOString(), 'yes'));
  update(p, (L) => sweepTranscript(L, ctx(S1, at(3)), { file }));
  const L = readLedger(p);
  assert.deepEqual(L.asks.map((a) => [a.id, a.uuid]), [['A-1', 'e-1'], ['A-2', 'e-2']]);
});

test('R1-P2 capture: prompts the host marks as machine-injected are not owner asks', () => {
  const { hookIn, p } = repoWithAsk('A real owner message.');
  for (const source of ['system', 'loop_wakeup', 'schedule_wakeup', 'poll_event']) {
    hookIn('prompt', { hook_event_name: 'UserPromptSubmit', prompt: `injected by ${source}`, source });
  }
  hookIn('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'typed by the owner', source: 'user' });
  assert.deepEqual(readLedger(p).asks.map((a) => a.text), ['A real owner message.', 'typed by the owner']);
});

// ---------- P2 answer payloads ----------

const askInput = (tool_response, extra = {}) => ({
  hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_v1',
  tool_input: { questions: [{ question: 'Blue or green?', options: [{ label: 'Blue' }, { label: 'Green' }] }] },
  tool_response, ...extra,
});

test('R1-P2 answers: an unknown response shape is reported, never silently empty', () => {
  const { hookIn, p } = repoWithAsk('Pick a colour.');
  const r = hookIn('answer', askInput('Your questions have been answered somehow'));
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /unexpected shape/);
  assert.match(fs.readFileSync(p.errors, 'utf8'), /AskUserQuestion answer had an unexpected shape/);
});

test('R1-P2 answers: a dismissed question is recorded as dismissed, distinct from an unknown shape', () => {
  const { hookIn, p } = repoWithAsk('Pick a colour.');
  const r = hookIn('answer', askInput({ questions: [], answers: {} }));
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /dismissed the question/);
  assert.ok(readLedger(p).log.some((e) => /dismissed AskUserQuestion toolu_v1/.test(e.event)));
});

test('R1-P2 answers: the sweep reconciles an answer the hook missed, by tool-use id', () => {
  const { repo, hookIn, p } = repoWithAsk('Pick a colour.');
  const t = path.join(repo, '.t.jsonl');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.t.jsonl\n');
  fs.writeFileSync(t, '');
  hookIn('session-start', { hook_event_name: 'SessionStart', source: 'startup', transcript_path: t });
  const result = (id, answer) => JSON.stringify({
    type: 'user', uuid: `u-${id}`, timestamp: new Date().toISOString(), isSidechain: false, sourceToolAssistantUUID: 'a-x',
    toolUseResult: { questions: [{ question: 'Blue or green?', multiSelect: true, options: [{ label: 'Blue' }, { label: 'Green' }] }], answers: { 'Blue or green?': answer } },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `answered ${answer}` }] },
  }) + '\n';
  fs.appendFileSync(t, result('toolu_missed', ['Green', 'and make it a soft green']));
  // the hook did record this one: no duplicate
  hookIn('answer', askInput({ questions: [], answers: { 'Blue or green?': 'Blue' } }, { tool_use_id: 'toolu_seen' }));
  fs.appendFileSync(t, result('toolu_seen', 'Blue'));
  hookIn('stop', { hook_event_name: 'Stop', stop_hook_active: false, transcript_path: t });
  // review round 4: an answer's id names its question by a hash of its text, not its position
  // (#q<hash>), and an answer that no wait asked exactly is unsorted (here nothing waited)
  const answers = readLedger(p).asks.filter((a) => a.source === 'answer').map((a) => [a.uuid.replace(/#q[0-9a-f]{12}/, '#q…'), a.status, a.text]);
  assert.deepEqual(answers, [
    ['toolu_seen#q…', 'unsorted', 'Blue or green? → Blue'],
    ['toolu_missed#q…', 'unsorted', 'Blue or green? → Green'],
    ['toolu_missed#q…:note', 'unsorted', 'and make it a soft green'],
  ]);
});

// ---------- P2 force flags isolated to scratch dirs ----------

// Review round 2: "scratch" now means under a directory the test harness marked
// (lib/harness.js), never merely under TMPDIR; isScratchDir() is gone.
test('R1-P2 force flags: an inherited force flag outside a scratch dir is ignored', async () => {
  const { harnessRootOf } = await import('../lib/harness.js');
  const { HARNESS } = await import('./helpers.js');
  for (const flag of ['WL_FORCE_ATTENDED', 'EVAL_WL_FORCE_ATTENDED']) {
    // a real project is never under a marked harness dir: the flag must not turn capture on there
    const r = runWl(['hook', 'prompt'], {
      cwd: (await import('./helpers.js')).tmpDir(),
      env: { [flag]: '1', WL_LEDGER_DIR: '/nonexistent-wl-real-project/.git/agent-ledger', WL_CMD: 'wl' },
      input: JSON.stringify({ session_id: S1, hook_event_name: 'UserPromptSubmit', prompt: 'a scheduled run inherited the flag' }),
    });
    assert.deepEqual([r.code, r.stdout], [0, ''], flag);
  }
  assert.equal(harnessRootOf('/home/someone/project/.git/agent-ledger'), null);
  assert.equal(harnessRootOf(path.join(HARNESS, 'x', 'agent-ledger')), HARNESS);
});

// ---------- P2 lineage fencing ----------

test('R1-P2 lineage: a late resume of a superseded session does not take the work back', async () => {
  const { touchSession, lineageTransfer } = await import('../lib/model.js');
  const L = emptyLedger();
  const A = 'sess-aaaa-0001';
  const B = 'sess-bbbb-0002';
  touchSession(L, { session: A, pid: 101, now: at(0) }, { attended: true });
  addAsk(L, { session: A, pid: 101, now: at(0) }, { text: 'Build it.', source: 'prompt', capture: 'hook' });
  newPackage(L, { session: A, pid: 101, now: at(0) }, { title: 'Work', from: ['A-1'] });
  addReq(L, { session: A, pid: 101, now: at(0) }, 'WP-1', { text: 'part' });
  // /clear: B starts in the same process and takes the work
  touchSession(L, { session: B, pid: 101, now: at(1) }, { attended: true });
  assert.deepEqual(lineageTransfer(L, { session: B, pid: 101, now: at(1) }, 'clear'), ['WP-1']);
  // a delayed SessionStart(resume) for A arrives afterwards, same pid
  touchSession(L, { session: A, pid: 101, now: at(2) }, { attended: true });
  assert.deepEqual(lineageTransfer(L, { session: A, pid: 101, now: at(2) }, 'resume'), []);
  assert.equal(L.packages[0].owner.session, B, 'the newer session keeps the work');
  assert.ok(L.sessions[A].gen < L.sessions[B].gen);
});

// ---------- P3 stats ----------

test('R1-P3 stats: queued rows are not missed asks; premature stops are counted', async () => {
  const { statsText } = await import('../lib/render.js');
  const L = emptyLedger();
  addAsk(L, ctx(S1, at(0)), { text: 'typed, seen by the hook', source: 'prompt', capture: 'hook' });
  addAsk(L, ctx(S1, at(1)), { text: 'queued mid-turn', source: 'queued', uuid: 'q-1', capture: 'sweep' });
  addAsk(L, ctx(S1, at(2)), { text: 'typed, missed by the hook', source: 'prompt', uuid: 'u-2', capture: 'sweep' });
  L.counters.yields = 2;
  const metrics = [
    { event: 'stop', ms: 50, result: 'block' }, { event: 'stop', ms: 40, result: 'yield' },
    { event: 'stop', ms: 45, result: 'error' }, { event: 'prompt', ms: 30, result: 'ask:unsorted' },
  ];
  const text = statsText(L, metrics);
  assert.match(text, /Missed-ask candidates[^:]*: 1 \(A-3\)/);
  assert.match(text, /Premature stops: 3 \(2 yields with open items, 1 stop hook that failed open\)/);
});
