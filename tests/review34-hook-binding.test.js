// Tests for WP-13/R3, from Codex's round 17 (2 Dec; findings 3 and 5): the review binding (WP-10/R14)
// misses a hook's effective contents.
//
// - A symlinked hook: the digest read the link's text, never the target, so changing what the target
//   holds (what git runs at the next commit) left the snapshot id and the recorded review as they were.
// - An unreadable hooks folder, or an unreadable hook: wl can't tell what is there, yet the entry
//   ("unreadable EACCES") was an ordinary value that matched itself, so the snapshot was not incomplete
//   and a review was recorded and counted.
// - A review recorded before R14 holds no record of git's config file and hooks (no on.git), and the
//   comparison was skipped for it: it kept covering the code after a hook was planted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, tmpDir, runWl } from './helpers.js';

const S = '34343434-bbbb-4bbb-8bbb-000000000034';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999935' };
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
  const repo = gitRepo('wl-r34h-');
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
const TREE = /Snapshot under review: tree `([0-9a-f]{40,64})`/;
/** The brief made in `cwd`, the snapshot id it tells the reviewer to name (null when it names none) and its tree. */
function brief(cwd) {
  const b = ok(wl(cwd, 'render', '--review', 'WP-1')).stdout;
  return { b, id: NAMED.exec(b)?.[1] ?? null, tree: TREE.exec(b)?.[1] ?? null };
}
const record = (cwd, ...extra) => wl(cwd, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', ...extra);
const ledgerFile = (repo) => path.join(repo, '.git', 'agent-ledger', 'ledger.json');
const reviews = (repo) => JSON.parse(fs.readFileSync(ledgerFile(repo), 'utf8')).packages[0].evidence?.filter((e) => e.how === 'independent') ?? [];
const line = (out, label) => out.split('\n').find((l) => l.trimStart().startsWith(label)) ?? '';
const hooksDir = (repo) => path.join(repo, '.git', 'hooks');
/** .git/hooks/pre-commit as a symlink to an executable file outside the repository (so the tree never changes); the target's path. */
function linkedHook(repo, body = '#!/bin/sh\nexit 0\n') {
  const target = path.join(tmpDir('wl-r34h-target-'), 'pre-commit.sh');
  fs.writeFileSync(target, body, { mode: 0o755 });
  fs.symlinkSync(target, path.join(hooksDir(repo), 'pre-commit'));
  return target;
}
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0; // root reads what chmod 000 hides

// ---------- a symlinked hook ----------

test("R3 a symlinked hook's target rewritten after the brief: the recording is refused, naming the hook, and close still needs a review", () => {
  const repo = packageOn();
  const target = linkedHook(repo);
  const { id } = brief(repo);
  assert.ok(id, 'the brief names a snapshot');
  fs.writeFileSync(target, '#!/bin/sh\necho planted during the review\n'); // the link's text is as it was
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, `the review was recorded though the hook git runs changed:\n${r.stdout}`);
  assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
  assert.match(r.stderr, /render the brief again \(wl render --review WP-1\)/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  assert.equal(wl(repo, 'close', 'WP-1').code, 1, 'close still needs a review');
  // and as it was when the brief was made, the review is recorded
  fs.writeFileSync(target, '#!/bin/sh\nexit 0\n');
  assert.equal(record(repo, '--snapshot', id).code, 0);
});

test("R3 a symlinked hook's target rewritten after the review was recorded makes it stale: close is refused, naming the hook; with the target as it was, the review covers the code again", () => {
  const repo = packageOn();
  const target = linkedHook(repo);
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id));
  fs.writeFileSync(target, '#!/bin/sh\necho planted after the review\n');
  assert.match(line(ok(wl(repo, 'status')).stdout, 'independent review:'), /stale.*\.git\/hooks\/pre-commit/);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, `closed on a review that never saw the hook git runs now:\n${r.stdout}`);
  assert.match(r.stdout, /\.git\/hooks\/pre-commit changed after it/, r.stdout);
  fs.writeFileSync(target, '#!/bin/sh\nexit 0\n');
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test("R3 a symlinked hook's target made executable after the brief (same contents, same link) is refused too: git runs it only then", () => {
  const repo = packageOn();
  const target = linkedHook(repo);
  fs.chmodSync(target, 0o644);
  const { id } = brief(repo);
  fs.chmodSync(target, 0o755);
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
});

test('R3 a symlinked hook repointed after the brief is refused, as before (the control: the link itself is still covered)', () => {
  const repo = packageOn();
  linkedHook(repo);
  const { id } = brief(repo);
  const other = path.join(tmpDir('wl-r34h-other-'), 'pre-commit.sh');
  fs.writeFileSync(other, '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // the same bytes elsewhere
  fs.rmSync(path.join(hooksDir(repo), 'pre-commit'));
  fs.symlinkSync(other, path.join(hooksDir(repo), 'pre-commit'));
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
});

// ---------- an unreadable hooks folder, an unreadable hook ----------

/** With `unreadable` (a path) at mode 000: no review can be recorded against the snapshot, the brief says so, and close is refused. */
function incompleteWhile(repo, unreadable, mode, named) {
  fs.chmodSync(unreadable, 0o000);
  try {
    const { b, id, tree } = brief(repo);
    // whatever id the brief names, or the tree alone where it names none: nothing can be recorded
    const r = record(repo, '--snapshot', id ?? tree);
    assert.equal(r.code, 1, `a review was recorded though wl can't read ${named}:\n${r.stdout}`);
    assert.match(r.stderr, /this snapshot can't be recorded/, r.stderr);
    assert.match(r.stderr, named, r.stderr);
    assert.equal(reviews(repo).length, 0, 'nothing recorded');
    assert.match(b, /No review can be recorded against this snapshot/, 'the brief says so');
    assert.equal(id, null, 'and names no snapshot to record');
    assert.equal(wl(repo, 'close', 'WP-1').code, 1, 'close still needs a review');
  } finally {
    fs.chmodSync(unreadable, mode);
  }
}

test("R3 an unreadable hooks folder marks the snapshot incomplete: the brief says no review can be recorded, the recording is refused, and readable again it is recorded", { skip: asRoot && 'root reads a folder at mode 000' }, () => {
  const repo = packageOn();
  incompleteWhile(repo, hooksDir(repo), 0o755, /\.git\/hooks/);
  const { id } = brief(repo);
  assert.ok(id, 'readable again, the brief names a snapshot');
  assert.equal(record(repo, '--snapshot', id).code, 0);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test('R3 an unreadable hook marks the snapshot incomplete: the brief says no review can be recorded, and the recording is refused, naming the hook', { skip: asRoot && 'root reads a file at mode 000' }, () => {
  const repo = packageOn();
  const hook = path.join(hooksDir(repo), 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  incompleteWhile(repo, hook, 0o755, /\.git\/hooks\/pre-commit/);
});

test("R3 a review recorded while the hooks folder was readable doesn't cover it once wl can't read it: close is refused", { skip: asRoot && 'root reads a folder at mode 000' }, () => {
  const repo = packageOn();
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id));
  fs.chmodSync(hooksDir(repo), 0o000);
  try {
    const r = wl(repo, 'close', 'WP-1');
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stdout, /\.git\/hooks/, r.stdout);
  } finally {
    fs.chmodSync(hooksDir(repo), 0o755);
  }
});

// ---------- a review from before R14 (no on.git) ----------

/** The recorded review made into one an older wl recorded: without its record of git's config file and hooks. */
function asBeforeR14(repo) {
  const L = JSON.parse(fs.readFileSync(ledgerFile(repo), 'utf8'));
  const e = L.packages[0].evidence.findLast((x) => x.how === 'independent');
  assert.ok(e.on.git, "today's review records git's config file and hooks");
  delete e.on.git;
  fs.writeFileSync(ledgerFile(repo), JSON.stringify(L, null, 2));
  assert.equal(reviews(repo).at(-1).on.git, undefined);
}

test("R3 a review recorded before R14 (no record of git's config file and hooks) doesn't cover the code once a hook is planted: status doesn't call it current and close is refused", () => {
  const repo = packageOn();
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id));
  asBeforeR14(repo);
  fs.writeFileSync(path.join(hooksDir(repo), 'pre-commit'), '#!/bin/sh\necho planted after the review\n', { mode: 0o755 });
  assert.doesNotMatch(line(ok(wl(repo, 'status')).stdout, 'independent review:'), /covers the code as it is/);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, `closed on a review that holds no record of the hooks, with a hook planted after it:\n${r.stdout}`);
  assert.match(r.stdout, /independent review/, r.stdout);
});

test("R3 nor once git's config file changed (core.hooksPath set after it)", () => {
  const repo = packageOn();
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id));
  asBeforeR14(repo);
  git(repo, 'config', 'core.hooksPath', path.join(repo, 'nowhere'));
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /independent review/, r.stdout);
});

test('R3 the fix for it is a fresh review: recorded on the code as it is (with its record of the hooks), the package closes', () => {
  const repo = packageOn();
  ok(record(repo, '--snapshot', brief(repo).id));
  asBeforeR14(repo);
  fs.writeFileSync(path.join(hooksDir(repo), 'pre-commit'), '#!/bin/sh\necho the builder\'s own hook\n', { mode: 0o755 });
  ok(record(repo, '--snapshot', brief(repo).id));
  assert.ok(reviews(repo).at(-1).on.git);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});
