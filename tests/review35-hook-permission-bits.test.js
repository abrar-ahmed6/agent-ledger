// WP-13/R13 (review round 18, on WP-13/R3 and WP-10/R14): the review binding recorded one permission
// bit of a hook, the owner's execute bit, for the hook file and for a symlinked hook's target. A
// change to any other bit left the snapshot id and a recorded review as they were: 0444 to 0454 (the
// group may now run a target another account owns), 0750 to 0740 (the group no longer may). Whether
// git runs a hook is decided by all of them, so the digest records the full permission bits.
//
// Each test but the one marked "control" fails on the code before the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, tmpDir, runWl } from './helpers.js';

const S = '35353535-bbbb-4bbb-8bbb-000000000035';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999952' };
const wl = (cwd, ...args) => runWl(args, { cwd, env: ENV });
function ok(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}
function write(repo, files) {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), content);
  }
}
/** A repository whose list names lib/, with a package that changes lib/gate.js (so it is consequential), done but for its review. */
function packageOn() {
  const repo = gitRepo('wl-r35h-');
  write(repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  ok(wl(repo, 'new', 'Gate'));
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  return repo;
}
const NAMED = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/;
/** The snapshot id the brief made in `cwd` tells the reviewer to name. */
function briefId(cwd) {
  const id = NAMED.exec(ok(wl(cwd, 'render', '--review', 'WP-1')).stdout)?.[1] ?? null;
  assert.ok(id, 'the brief names a snapshot');
  return id;
}
const record = (cwd, ...extra) => wl(cwd, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', ...extra);
const ledgerFile = (repo) => path.join(repo, '.git', 'agent-ledger', 'ledger.json');
const reviews = (repo) => JSON.parse(fs.readFileSync(ledgerFile(repo), 'utf8')).packages[0].evidence?.filter((e) => e.how === 'independent') ?? [];
const line = (out, label) => out.split('\n').find((l) => l.trimStart().startsWith(label)) ?? '';
const HOOK = '#!/bin/sh\nexit 0\n';
/** .git/hooks/pre-commit as a symlink to a file outside the repository (so the tree never changes), at `mode`; the target's path. */
function linkedHook(repo, mode) {
  const target = path.join(tmpDir('wl-r35h-target-'), 'pre-commit.sh');
  fs.writeFileSync(target, HOOK);
  fs.chmodSync(target, mode);
  fs.symlinkSync(target, path.join(repo, '.git', 'hooks', 'pre-commit'));
  return target;
}
/** .git/hooks/pre-commit as a file of its own, at `mode`; its path. */
function plainHook(repo, mode) {
  const f = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(f, HOOK);
  fs.chmodSync(f, mode);
  return f;
}
const oct = (m) => `0${m.toString(8)}`;
const modeOf = (f) => fs.statSync(f).mode & 0o7777;

// the round-18 probes first: neither changes the owner's execute bit, the one bit that was recorded
const CHANGES = [
  [0o444, 0o454, 'the group may now run it'],
  [0o750, 0o740, 'the group no longer may'],
  [0o644, 0o645, 'everyone else may now run it'],
  [0o755, 0o775, 'the group may now rewrite it'],
  [0o755, 0o4755, 'it now runs as its owner (setuid)'],
];

for (const [kind, plant] of [["a symlinked hook's target", linkedHook], ['a hook file', plainHook]]) {
  for (const [before, after, what] of CHANGES) {
    test(`R13 ${kind} going from ${oct(before)} to ${oct(after)} after the brief (${what}): the recording is refused, naming the hook`, (t) => {
      const repo = packageOn();
      const f = plant(repo, before);
      const id = briefId(repo);
      fs.chmodSync(f, after);
      if (modeOf(f) !== after) return t.skip(`this filesystem did not keep mode ${oct(after)}`);
      const r = record(repo, '--snapshot', id);
      assert.equal(r.code, 1, `the review was recorded though the hook's permissions changed (${oct(before)} to ${oct(after)}):\n${r.stdout}`);
      assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
      assert.equal(reviews(repo).length, 0, 'nothing recorded');
      // and as it was when the brief was made, the review is recorded
      fs.chmodSync(f, before);
      assert.equal(record(repo, '--snapshot', id).code, 0);
      return undefined;
    });
  }
}

test("R13 a symlinked hook's target going from 0444 to 0454 after the review was recorded makes it stale: close is refused, naming the hook", () => {
  const repo = packageOn();
  const target = linkedHook(repo, 0o444);
  ok(record(repo, '--snapshot', briefId(repo)));
  fs.chmodSync(target, 0o454);
  assert.match(line(ok(wl(repo, 'status')).stdout, 'independent review:'), /stale.*\.git\/hooks\/pre-commit/);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, `closed on a review made before the hook's permissions changed:\n${r.stdout}`);
  assert.match(r.stdout, /\.git\/hooks\/pre-commit changed after it/, r.stdout);
  fs.chmodSync(target, 0o444);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test("R13 the snapshot id itself differs between 0750 and 0740 on a symlinked hook's target (the collision Codex reproduced)", () => {
  const repo = packageOn();
  const target = linkedHook(repo, 0o750);
  const a = briefId(repo);
  fs.chmodSync(target, 0o740);
  const b = briefId(repo);
  assert.notEqual(a, b, 'two permission sets, one snapshot id');
  fs.chmodSync(target, 0o750);
  assert.equal(briefId(repo), a, 'and the same permissions give the same id again');
});

test('R13 control: a hook whose permissions and contents are as the brief saw them is recorded, symlinked or not', () => {
  for (const plant of [linkedHook, plainHook]) {
    const repo = packageOn();
    const f = plant(repo, 0o750);
    const id = briefId(repo);
    fs.chmodSync(f, 0o750); // set again, to the same bits
    assert.equal(briefId(repo), id);
    ok(record(repo, '--snapshot', id));
    assert.equal(reviews(repo).length, 1);
  }
});
