// Tests for WP-2/R24 (Codex's round 8, P1): "An independent review can be credited to code the
// reviewer never saw." The review brief gave a commit range that leaves out uncommitted changes, and
// wl verify --how independent bound the review to the checkout at recording time, so an edit between
// the review and its recording was covered without being reviewed. Now the brief names the snapshot
// under review (the tree of the code as it is, uncommitted changes included), and the review is
// recorded only against that snapshot: --snapshot <tree id>, refused when the code it covers differs.
// What it covers is R10's rule: the listed files for a package the list made consequential, the whole
// tree for one marked --consequential.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, runWl } from './helpers.js';
import { gitTree } from '../lib/evidence.js';

const S = '24242424-aaaa-4aaa-8aaa-000000000024';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999924' };
const wl = (repo, ...args) => runWl(args, { cwd: repo, env: ENV });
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
/** A repository holding `files` (and `list` as .wl-consequential), committed, with a package made on it and done but for its review. */
function packageOn(files, { list = 'lib/\n', flag = false } = {}) {
  const repo = gitRepo('wl-r24-');
  write(repo, list === null ? files : { '.wl-consequential': list, ...files });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  ok(wl(repo, 'new', 'Gate', ...(flag ? ['--consequential'] : [])));
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  return repo;
}
function finish(repo) {
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
}
const SNAPSHOT = /Snapshot under review: tree `([0-9a-f]{40,64})`/;
const NAMED = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}\+[0-9a-f]{12,24})`/; // the whole id, with the hash of git's config file and hooks (WP-10/R14)
/** The brief, and the snapshot it names. */
function brief(repo) {
  const b = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  const m = SNAPSHOT.exec(b);
  assert.ok(m, `the brief names the snapshot under review:\n${b}`);
  return { b, tree: m[1], id: NAMED.exec(b)?.[1] };
}
const record = (repo, ...extra) => wl(repo, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', ...extra);
const reviews = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].evidence.filter((e) => e.how === 'independent');

test('R24 the brief names the snapshot under review: the tree of the code as it is, uncommitted changes included, how to see them, and that the verdict names it', () => {
  const repo = packageOn({ 'lib/gate.js': 'gate 1\n', 'docs/notes.md': 'notes 1\n' });
  const base = git(repo, 'rev-parse', 'HEAD');
  write(repo, { 'lib/gate.js': 'gate 2, not committed\n' });
  finish(repo);
  const { b, tree } = brief(repo);
  assert.equal(tree, gitTree(repo).tree, 'the tree of HEAD with the uncommitted changes');
  assert.notEqual(tree, git(repo, 'rev-parse', 'HEAD^{tree}'));
  assert.deepEqual(git(repo, 'diff', '--name-only', base, tree).split('\n'), ['lib/gate.js'], 'the snapshot holds the uncommitted change');
  assert.ok(b.includes(`git diff ${base.slice(0, 12)} ${tree.slice(0, 12)}`), b);
  assert.match(b, new RegExp(`^- Name the snapshot you reviewed in your verdict: tree \`${tree.slice(0, 12)}\\+[0-9a-f]{12}\`\\.$`, 'm'));
});

test('R24 wl verify --how independent needs the snapshot the reviewer saw: refused without it, recorded against it while the code is as the brief named it', () => {
  const repo = packageOn({ 'lib/gate.js': 'gate 1\n' });
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  finish(repo);
  const { tree, id } = brief(repo);
  let r = record(repo);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /--snapshot <tree id> \(wl render --review WP-1 names it\)/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  r = record(repo, '--snapshot', id); // the id as the brief gives it: a unique prefix of 12 or more, and the hash
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(reviews(repo).at(-1).on.snapshot, tree);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test('R24 a listed file edited between the brief and the recording: refused, naming the file, and nothing is recorded', () => {
  const repo = packageOn({ 'lib/gate.js': 'gate 1\n' });
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  finish(repo);
  const { tree, id } = brief(repo);
  write(repo, { 'lib/gate.js': 'gate 3, edited after the brief\n' });
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, new RegExp(`the code changed since the brief named tree ${tree.slice(0, 12)}: lib/gate\\.js changed after it`));
  assert.match(r.stderr, /render the brief again \(wl render --review WP-1\)/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  assert.equal(wl(repo, 'close', 'WP-1').code, 1, 'close still needs a review');
});

test('R24 a file the list does not name, edited between the brief and the recording, is outside what the review covers: it is recorded', () => {
  const repo = packageOn({ 'lib/gate.js': 'gate 1\n', 'docs/notes.md': 'notes 1\n' });
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  finish(repo);
  const { tree, id } = brief(repo);
  write(repo, { 'docs/notes.md': 'notes 2, written while the review ran\n' });
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(reviews(repo).at(-1).on.snapshot, tree);
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test('R24 for a package marked --consequential, whose review covers the whole tree, any edit since the brief is refused', () => {
  const repo = packageOn({ 'src/migrate.js': 'm 1\n', 'docs/notes.md': 'notes 1\n' }, { list: null, flag: true });
  write(repo, { 'src/migrate.js': 'm 2, edited\n' });
  finish(repo);
  const { tree, id } = brief(repo);
  write(repo, { 'docs/notes.md': 'notes 2, written while the review ran\n' });
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /docs\/notes\.md changed after it \(WP-1 is marked --consequential, so its review covers the whole tree\)/);
  assert.equal(reviews(repo).length, 0);
});

test('R24 a snapshot id that names no tree here is refused', () => {
  const repo = packageOn({ 'lib/gate.js': 'gate 1\n' });
  finish(repo);
  const r = record(repo, '--snapshot', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /--snapshot deadbeefdead[0-9a-f]* names no tree in this repository/);
  assert.equal(reviews(repo).length, 0);
});

// Codex's round 9: a change to a listed file's bytes on disk that git's tree can't show (a byte conversion
// applies: here .gitattributes' text=auto, which stores CRLF and LF text as one blob) passed the snapshot
// check. The snapshot now covers those bytes too (WP-2/R27 builds it).
test('R24 a listed file\'s bytes on disk changed between the brief and the recording, where git\'s tree can\'t show it (a byte conversion applies), is refused', () => {
  const repo = packageOn({ '.gitattributes': '* text=auto\n', 'lib/gate.js': 'gate 1\nline two\n' });
  write(repo, { 'lib/gate.js': 'gate 2\nline two\n' });
  finish(repo);
  const b = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  const id = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/.exec(b)?.[1];
  assert.ok(id, b);
  const tree = gitTree(repo).tree;
  write(repo, { 'lib/gate.js': 'gate 2\r\nline two\r\n' }); // the same text with CRLF line endings
  assert.equal(gitTree(repo).tree, tree, "git's tree doesn't show the change");
  const r = record(repo, '--snapshot', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /the bytes on disk of a listed file changed since the brief, in a way git's tree doesn't show \([^)]*text[^)]*\): it covers [^;]*lib\/gate\.js/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
});
