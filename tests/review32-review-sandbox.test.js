// Tests for WP-10/R6 and WP-10/R14, from the trace of 2 Dec ("does the snapshot binding catch a reviewer
// that writes?"): a reviewer who writes into the tree during a review was caught only when the write
// touched a listed file. An executable .git/hooks/pre-commit (the trace's case c2) and a
// `git config core.hooksPath …` change (c4, it writes .git/config) were accepted, and the package closed.
//
// WP-10/R6, the reviewer's sandbox is recorded. `wl verify WP-n --how independent … --sandbox
// <read-only|workspace-write|danger-full-access|none|unknown>` stores the value with the review; it is
// optional, and a call without it works as before. wl status's review line and the close table show it
// ("sandbox: read-only", or "sandbox: not recorded"). The review brief tells the reviewer to run read-only
// and the builder to record it. The value is the agent's own word, like --by and --what: it makes the
// record honest, it detects nothing.
//
// WP-10/R14, the review binding covers the repository's git config file and every file under its hooks
// folder (contents and executable bit), the common dir's, so it holds from a linked worktree. A change to
// either after the brief refuses the recording, and a later change stales the review at close, as a
// listed file's does. A write elsewhere under .git/ (the trace's c1) stays outside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, tmpDir, runWl } from './helpers.js';

const S = '32323232-aaaa-4aaa-8aaa-000000000032';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999932' };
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
/**
 * A repository whose list names lib/, with a package that changes lib/gate.js (so it is consequential),
 * done but for its review.
 */
function packageOn() {
  const repo = gitRepo('wl-r32-');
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
const NAMED = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12})?)`/;
/** The brief made in `cwd`, and the snapshot id it tells the reviewer to name. */
function brief(cwd) {
  const b = ok(wl(cwd, 'render', '--review', 'WP-1')).stdout;
  const m = NAMED.exec(b);
  assert.ok(m, `the brief names the snapshot under review:\n${b}`);
  return { b, id: m[1] };
}
const record = (cwd, ...extra) => wl(cwd, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', ...extra);
const reviews = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].evidence?.filter((e) => e.how === 'independent') ?? [];
/** The line of `out` that starts (after its indent) with `label`. */
const line = (out, label) => out.split('\n').find((l) => l.trimStart().startsWith(label)) ?? '';
const hook = (repo, name = 'pre-commit') => path.join(repo, '.git', 'hooks', name);
const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access', 'none', 'unknown'];

// ---------- WP-10/R6: the reviewer's sandbox, recorded ----------

test('R6 --sandbox is stored with the review: each of read-only, workspace-write, danger-full-access, none and unknown', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  for (const [i, s] of SANDBOXES.entries()) {
    const r = record(repo, '--snapshot', id, '--sandbox', s);
    assert.equal(r.code, 0, `--sandbox ${s}: ${r.stdout}${r.stderr}`);
    const all = reviews(repo);
    assert.equal(all.length, i + 1, 'one review recorded per call');
    assert.equal(all.at(-1).sandbox, s);
  }
});

test('R6 wl status\'s review line and the close table show the recorded sandbox: "sandbox: read-only"', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id, '--sandbox', 'read-only'));
  const status = line(ok(wl(repo, 'status')).stdout, 'independent review:');
  assert.match(status, /covers the code as it is/, status);
  assert.match(status, /sandbox: read-only/, status);
  const closed = ok(wl(repo, 'close', 'WP-1')).stdout;
  assert.match(line(closed, 'Independent review:'), /sandbox: read-only/, closed);
});

test('R6 without --sandbox the review is recorded as before, with no sandbox value, and status and close say "sandbox: not recorded"', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const [e] = reviews(repo);
  assert.equal(e.sandbox, undefined, 'no value is made up for it');
  assert.match(line(ok(wl(repo, 'status')).stdout, 'independent review:'), /sandbox: not recorded/);
  const closed = ok(wl(repo, 'close', 'WP-1')).stdout;
  assert.match(line(closed, 'Independent review:'), /sandbox: not recorded/, closed);
});

test('R6 a sandbox value outside the five is refused, naming them, and nothing is recorded; so is --sandbox with no value', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  for (const bad of [['--sandbox', 'readonly'], ['--sandbox', 'full'], ['--sandbox']]) {
    const r = record(repo, '--snapshot', id, ...bad);
    assert.equal(r.code, 1, `${bad.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, /--sandbox/, r.stderr);
    for (const s of SANDBOXES) assert.ok(r.stderr.includes(s), `the refusal names ${s}: ${r.stderr}`);
    assert.equal(reviews(repo).length, 0, 'nothing recorded');
  }
  assert.equal(wl(repo, 'close', 'WP-1').code, 1, 'close still needs a review');
});

test('R6 the review brief tells the reviewer to run read-only, and how to record it: --sandbox read-only (for Codex, -s read-only), with no Codex version', () => {
  const repo = packageOn();
  const { b } = brief(repo);
  assert.match(b, /read-only/i, b);
  assert.ok(b.includes('--sandbox read-only'), b);
  assert.ok(b.includes('-s read-only'), b);
  assert.doesNotMatch(b, /codex(?:[- ]cli)?[ @]v?\d+(?:\.\d+)+/i, 'no Codex version');
  assert.doesNotMatch(b, /gpt-\d/i, 'no model version');
});

test('R6 wl help lists --sandbox with its five values on the independent review', () => {
  const h = ok(wl(tmpDir('wl-r32-help-'), 'help')).stdout;
  assert.ok(h.includes(`--sandbox <${SANDBOXES.join('|')}>`), h);
});

// ---------- WP-10/R14: the review binding covers git's config file and its hooks folder ----------

test('R14 the control: nothing written between the brief and the recording, the review is recorded against the id the brief named, and the package closes', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(reviews(repo).length, 1);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test('R14 (the trace\'s c2) an executable .git/hooks/pre-commit written after the brief: the recording is refused, naming it, and close still needs a review', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  fs.writeFileSync(hook(repo), '#!/bin/sh\necho planted during the review\n', { mode: 0o755 });
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
  assert.match(r.stderr, /render the brief again \(wl render --review WP-1\)/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  assert.equal(wl(repo, 'close', 'WP-1').code, 1, 'close still needs a review');
});

test('R14 (the trace\'s c4) git config core.hooksPath set after the brief (it writes .git/config): the recording is refused, naming it, and close still needs a review', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  git(repo, 'config', 'core.hooksPath', path.join(repo, 'nowhere'));
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /\.git\/config/, r.stderr);
  assert.match(r.stderr, /render the brief again \(wl render --review WP-1\)/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  assert.equal(wl(repo, 'close', 'WP-1').code, 1, 'close still needs a review');
});

test('R14 a hook that only became executable after the brief (same contents) is refused too: the binding covers the executable bit', () => {
  const repo = packageOn();
  fs.writeFileSync(hook(repo), '#!/bin/sh\necho not yet active\n', { mode: 0o644 });
  const { id } = brief(repo);
  fs.chmodSync(hook(repo), 0o755);
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  // and as it was when the brief was made, the review is recorded
  fs.chmodSync(hook(repo), 0o644);
  assert.equal(record(repo, '--snapshot', id).code, 0);
});

test('R14 a hook written after the review was recorded makes it stale: status says so and close is refused, naming the hook; with the hook gone the review covers the code again', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id));
  fs.writeFileSync(hook(repo), '#!/bin/sh\necho planted after the review\n', { mode: 0o755 });
  const status = line(ok(wl(repo, 'status')).stdout, 'independent review:');
  assert.match(status, /stale/, status);
  assert.match(status, /\.git\/hooks\/pre-commit/, status);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /\.git\/hooks\/pre-commit changed after it/, r.stdout); // close prints its refusal on stdout
  fs.rmSync(hook(repo));
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test('R14 a git config change after the review was recorded makes it stale: close is refused, naming .git/config', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  ok(record(repo, '--snapshot', id));
  git(repo, 'config', 'core.hooksPath', path.join(repo, 'nowhere'));
  assert.match(line(ok(wl(repo, 'status')).stdout, 'independent review:'), /stale.*\.git\/config/);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /\.git\/config changed after it/, r.stdout);
});

test('R14 from a linked worktree the binding covers the common dir\'s hooks and config: a hook planted in the main .git/hooks after the brief is refused there', () => {
  const repo = gitRepo('wl-r32-wt-');
  write(repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const wt = path.join(tmpDir('wl-r32-wt-side-'), 'side');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
  ok(wl(wt, 'new', 'Gate'));
  ok(wl(wt, 'req', 'WP-1', 'the change'));
  write(wt, { 'lib/gate.js': 'gate 2, edited in the worktree\n' });
  ok(wl(wt, 'done', 'WP-1/R1'));
  ok(wl(wt, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  const { id } = brief(wt);
  fs.writeFileSync(hook(repo), '#!/bin/sh\necho planted during the review\n', { mode: 0o755 });
  let r = record(wt, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /hooks\/pre-commit/, r.stderr);
  fs.rmSync(hook(repo));
  git(wt, 'config', 'core.hooksPath', path.join(wt, 'nowhere')); // written to the common dir's config
  r = record(wt, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /config/, r.stderr);
  git(wt, 'config', '--unset', 'core.hooksPath');
  r = record(wt, '--snapshot', id); // as it was when the brief was made
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test('R14 a write elsewhere under .git/ (the trace\'s c1, .git/r6-note) is outside the binding: the review is recorded and the package closes', () => {
  const repo = packageOn();
  const { id } = brief(repo);
  fs.writeFileSync(path.join(repo, '.git', 'r6-note'), 'a note the reviewer left\n');
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  fs.writeFileSync(path.join(repo, '.git', 'r6-note-2'), 'and one after the recording\n');
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

// ---------- after the red phase: the conductor's two additions (2 Dec) ----------

test('R14 the tree alone is refused as --snapshot: the refusal says to pass the whole id from the brief\'s "Name the snapshot…" line, and with that id the review is recorded', () => {
  const repo = packageOn();
  const { b, id } = brief(repo);
  assert.match(id, /^[0-9a-f]{12,64}\+[0-9a-f]{12}$/, 'the brief always names tree+hash');
  const tree = /Snapshot under review: tree `([0-9a-f]{40,64})`/.exec(b)[1];
  for (const bare of [tree, tree.slice(0, 12)]) {
    const r = record(repo, '--snapshot', bare);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /is the tree alone/, r.stderr);
    assert.match(r.stderr, /pass the whole id from the brief's line "Name the snapshot you reviewed in your verdict: tree …", as --snapshot <tree>\+<hash> \(wl render --review WP-1 prints it\)/, r.stderr);
    assert.equal(reviews(repo).length, 0, 'nothing recorded');
  }
  assert.equal(record(repo, '--snapshot', id).code, 0);
  assert.equal(reviews(repo).at(-1).on.snapshot, tree);
});

test('R14 with core.hooksPath set, the binding also covers the files in the folder it points to (relative to the top level): a hook written there after the brief is refused, one made executable after the recording stales the review', () => {
  const repo = packageOn();
  git(repo, 'config', 'core.hooksPath', 'githooks');
  write(repo, { 'githooks/commit-msg': '#!/bin/sh\nexit 0\n' });
  const { id } = brief(repo);
  fs.writeFileSync(path.join(repo, 'githooks', 'pre-commit'), '#!/bin/sh\necho planted during the review\n', { mode: 0o755 });
  let r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /core\.hooksPath githooks\/pre-commit/, r.stderr);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  fs.rmSync(path.join(repo, 'githooks', 'pre-commit'));
  ok(record(repo, '--snapshot', id));
  fs.chmodSync(path.join(repo, 'githooks', 'commit-msg'), 0o755);
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /core\.hooksPath githooks\/commit-msg changed after it/, r.stdout);
  fs.chmodSync(path.join(repo, 'githooks', 'commit-msg'), 0o644);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});
