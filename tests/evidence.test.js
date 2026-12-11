import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, git, confirmed } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, update, readLedger } from '../lib/store.js';
import { addAsk, newPackage, addReq, transition } from '../lib/model.js';
import {
  gitTree, verifyRun, verifyObserved, verifyInspected, verifyIndependent, closePackage, staleEvidence, snapshotId, consequentialState,
} from '../lib/evidence.js';

const S1 = 'sess-1111-aaaa';
const ctx = () => ({ session: S1, pid: 101, now: Date.now() });

function setup({ consequential = false } = {}) {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    // review round 2: an owner message authorises only once the transcript confirms it
    confirmed(addAsk(L, ctx(), { text: 'Ship the parser. Skip the benchmark for now.', source: 'prompt' }).ask);
    newPackage(L, ctx(), { title: 'Parser', from: ['A-1'], consequential });
    addReq(L, ctx(), 'WP-1', { text: 'a.txt exists', check: 'test -f a.txt' });
  });
  return { repo, p };
}
const req = (p, id = 'R1') => readLedger(p).packages[0].requirements.find((r) => r.id === id);

test('verify --run with no command runs the declared check and records where it ran', () => {
  const { repo, p } = setup();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  const r = verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  assert.equal(r.exit, 0);
  assert.equal(r.verified, true);
  const R1 = req(p);
  assert.equal(R1.state, 'verified');
  const ev = R1.evidence.at(-1);
  assert.equal(ev.how, 'tested');
  assert.equal(ev.satisfied, true);
  assert.equal(ev.run.cmd, 'test -f a.txt');
  assert.equal(ev.run.exit, 0);
  assert.equal(typeof ev.run.ms, 'number');
  assert.equal(ev.run.head, git(repo, 'rev-parse', 'HEAD'));
  // review round 2: the fingerprint is git's tree id of the code the check ran on (a snapshot)
  assert.match(ev.run.tree, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
  // a.txt is untracked, so the snapshot is a commit on top of HEAD holding it
  assert.equal(git(repo, 'rev-parse', `${ev.run.snapshot}^`), git(repo, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'rev-parse', `${ev.run.snapshot}^{tree}`), ev.run.tree);
  assert.equal(ev.run.worktree, repo);
  assert.equal(ev.by, S1);
  assert.ok(ev.run.start && ev.run.end);
  assert.equal(ev.run.tree, gitTree(repo).tree, 'tree matches the current checkout');
});

test('the output tail is masked and capped at 2 KB', () => {
  const { repo, p } = setup();
  // the secret is assembled at run time: a check that contains one is refused
  update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'noisy', check: `node -e "console.log('x'.repeat(5000)); console.log('tok' + 'en=abc' + '123secret')"` }); });
  verifyRun(p, ctx(), 'R2', undefined, { cwd: repo });
  const tail = req(p, 'R2').evidence.at(-1).run.out_tail;
  assert.ok(Buffer.byteLength(tail) <= 2048 + 16, `tail ${Buffer.byteLength(tail)} bytes`);
  assert.doesNotMatch(tail, /abc123secret/);
  assert.match(tail, /token=«masked»/);
});

test('failing test is not verified: exit != 0 never verifies, and a verified requirement drops back', () => {
  const { repo, p } = setup();
  const r1 = verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  assert.equal(r1.exit, 1);
  assert.equal(r1.verified, false);
  assert.notEqual(req(p).state, 'verified');
  assert.equal(req(p).evidence.at(-1).satisfied, false);

  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  assert.equal(verifyRun(p, ctx(), 'R1', undefined, { cwd: repo }).verified, true);
  fs.rmSync(path.join(repo, 'a.txt'));
  const r3 = verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  assert.equal(r3.verified, false);
  assert.equal(req(p).state, 'implemented', 'a failing re-run of the declared check un-verifies');
});

test('a failing command in a pipeline is not hidden by the pipe (pipefail)', () => {
  const { repo, p } = setup();
  update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'suite passes', check: 'node -e "process.exit(2)" | tail -5' }); });
  const r = verifyRun(p, ctx(), 'R2', undefined, { cwd: repo });
  assert.equal(r.exit, 2);
  assert.equal(r.verified, false);
  assert.throws(() => update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'x', check: 'npm test; echo done' }); }), /vacuous/);
  assert.throws(() => update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'y', check: 'npm test || echo failed' }); }), /vacuous/);
});

test('`true` as an extra command does not satisfy the declared check', () => {
  const { repo, p } = setup();
  const r = verifyRun(p, ctx(), 'R1', 'true', { cwd: repo });
  assert.equal(r.exit, 0);
  assert.equal(r.extra, true);
  assert.equal(r.verified, false);
  const R1 = req(p);
  assert.notEqual(R1.state, 'verified');
  assert.equal(R1.evidence.at(-1).extra, true);
  assert.equal(R1.check, 'test -f a.txt', 'the declared check is unchanged');
});

test('with no declared check, the first --run declares it (vacuous commands refused)', () => {
  const { repo, p } = setup();
  update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'readme has a title' }); });
  assert.throws(() => verifyRun(p, ctx(), 'R2', 'true', { cwd: repo }), /vacuous/);
  assert.throws(() => verifyRun(p, ctx(), 'R2', 'npm test || true', { cwd: repo }), /vacuous/);
  assert.throws(() => verifyRun(p, ctx(), 'R2', undefined, { cwd: repo }), /no declared check/);
  const r = verifyRun(p, ctx(), 'R2', 'grep -q "# test repo" README.md', { cwd: repo });
  assert.equal(r.verified, true);
  assert.equal(req(p, 'R2').check, 'grep -q "# test repo" README.md');
  assert.ok(readLedger(p).packages[0].log.some((e) => /R2 check declared as/.test(e.event)));
});

test('an edit after verify makes it stale and close is refused; accept-stale needs the owner', () => {
  const { repo, p } = setup();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  fs.appendFileSync(path.join(repo, 'README.md'), 'edited after the check\n');
  const st = staleEvidence(readLedger(p), gitTree(repo));
  assert.deepEqual(st.map((s) => s.ref), ['WP-1/R1']);
  const c1 = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(c1.closed, false);
  assert.match(c1.problems.join('\n'), /R1.*stale/);
  assert.match(c1.table, /\| R1 \| verified \|.*stale/);
  const c2 = closePackage(p, ctx(), 'WP-1', { cwd: repo, acceptStale: 'only the README changed' });
  assert.equal(c2.closed, false);
  assert.match(c2.problems.join('\n'), /owner's words/);
  assert.throws(() => closePackage(p, ctx(), 'WP-1', { cwd: repo, acceptStale: 'readme only', owner: 'invented approval' }), /not in any captured owner message/);
  // a new untracked file also changes the tree
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x');
  assert.notEqual(gitTree(repo).tree, req(p).evidence.at(-1).run.tree);
  // re-verifying in this checkout fixes it
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  const c3 = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(c3.closed, true, c3.problems.join('\n'));
  assert.equal(readLedger(p).packages[0].state, 'done');
});

test('accept-stale with the owner words closes and is logged', () => {
  const { repo, p } = setup();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  fs.appendFileSync(path.join(repo, 'README.md'), 'more\n');
  // review round 2: the words must be confirmed, about WP-1 (sorted into it) and said after the evidence
  update(p, (L) => {
    const { ask } = addAsk(L, ctx(), { text: 'close it even though the readme changed', source: 'prompt' });
    confirmed(ask);
    imported.sortAsk(L, ctx(), ask.id, { into: ['WP-1'] });
  });
  const c = closePackage(p, ctx(), 'WP-1', { cwd: repo, acceptStale: 'readme only', owner: 'close it even though the readme changed' });
  assert.equal(c.closed, true);
  assert.ok(readLedger(p).packages[0].log.some((e) => /accepted stale evidence.*readme only.*A-2/.test(e.event)));
});

test('an artifact older than done is refused; a newer one is hashed', () => {
  const { repo, p } = setup();
  update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'screenshot of the result' }); });
  const shot = path.join(repo, 'shot.png');
  fs.writeFileSync(shot, 'old pixels');
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(shot, old, old);
  update(p, (L) => { transition(L, ctx(), 'R2', 'done'); });
  assert.throws(() => verifyObserved(p, ctx(), 'R2', { where: 'shot.png', what: 'result screen', cwd: repo }), /older than.*done/);
  assert.throws(() => verifyObserved(p, ctx(), 'R2', { where: 'missing.png', what: 'x', cwd: repo }), /no file/);
  fs.writeFileSync(shot, 'new pixels');
  const later = (Date.now() + 2000) / 1000;
  fs.utimesSync(shot, later, later);
  const r = verifyObserved(p, ctx(), 'R2', { where: 'shot.png', what: 'result screen', cwd: repo });
  assert.equal(r.verified, true);
  const ev = req(p, 'R2').evidence.at(-1);
  assert.equal(ev.how, 'observed');
  assert.match(ev.artifact.sha, /^[0-9a-f]{64}$/);
  assert.equal(ev.artifact.path, shot);
});

test('inspected evidence is labelled, and neither observed nor inspected satisfies a declared check', () => {
  const { repo, p } = setup();
  update(p, (L) => { addReq(L, ctx(), 'WP-1', { text: 'wording reads well' }); });
  const r = verifyInspected(p, ctx(), 'R2', { what: 'read the copy on the page' });
  assert.equal(r.verified, true);
  const c = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.match(c.table, /\| R2 \| verified \| inspected only: read the copy on the page/);
  const r1 = verifyInspected(p, ctx(), 'R1', { what: 'looked at it' });
  assert.equal(r1.verified, false);
  assert.match(r1.message, /declared check/);
  assert.notEqual(req(p).state, 'verified');
});

test('consequential without independent review is refused', () => {
  const { repo, p } = setup({ consequential: true });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  const c1 = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(c1.closed, false);
  assert.match(c1.problems.join('\n'), /consequential.*independent/);
  verifyIndependent(p, ctx(), 'WP-1', { by: 'reviewer subagent', what: 'two findings, both fixed', snapshot: snapshotId(consequentialState(readLedger(p).packages[0], gitTree(repo))).id, cwd: repo });
  const c2 = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(c2.closed, true, c2.problems.join('\n'));
  assert.match(c2.table, /Independent review: reviewer subagent: two findings, both fixed/);
});

test('close refuses open mandatory items, ignores open optional ones, and prints the table', () => {
  const { repo, p } = setup();
  update(p, (L) => {
    addReq(L, ctx(), 'WP-1', { text: 'benchmark', optional: false });
    addReq(L, ctx(), 'WP-1', { text: 'nice extra', optional: true });
  });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\n');
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  const c1 = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(c1.closed, false);
  assert.match(c1.problems.join('\n'), /R2 is open/);
  assert.doesNotMatch(c1.problems.join('\n'), /R3/);
  update(p, (L) => {
    const { deferReq } = imported;
    deferReq(L, ctx(), 'R2', { owner: 'Skip the benchmark for now' });
  });
  const c2 = closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(c2.closed, true, c2.problems.join('\n'));
  assert.match(c2.table, /WP-1 "Parser"/);
  assert.match(c2.table, /\| R1 \| verified \| tested: test -f a.txt → exit 0/);
  assert.match(c2.table, /\| R2 \| deferred \|.*owner: "Skip the benchmark for now"/);
  assert.match(c2.table, /\| R3 \(optional\) \| open \|/);
});

test('a ledger inside the worktree (WL_LEDGER_DIR) does not change the tree', () => {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, { WL_LEDGER_DIR: '.wl-eval' }));
  const before = gitTree(repo, { exclude: [p.dir] }).tree;
  update(p, (L) => { L.project = 'x'; });
  assert.equal(gitTree(repo, { exclude: [p.dir] }).tree, before);
});

const imported = await import('../lib/model.js');
