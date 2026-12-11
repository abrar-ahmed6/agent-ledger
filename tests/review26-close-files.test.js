// Tests for WP-5/R9: the close table (wl close WP-n) and the review brief (wl render --review WP-n) list
// the files the package changed since its base commit, each marked: a test file (isTestPath), a listed
// gate file (.wl-consequential), or other. The gate's files come first, then the tests, so the cap
// (30 paths, then "and N more") never hides one behind docs. A package with no recorded base says the
// changed files are unknown: never an empty list, which would read as "it changed nothing".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, tmpDir, runWl } from './helpers.js';

const S = '26262626-aaaa-4aaa-8aaa-000000000026';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999926' };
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
function commitAll(repo, msg = 'change') {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD');
}
/** One requirement, done and verified by inspection: the table is printed whether or not close is refused. */
function finish(repo, pkg = 'WP-1') {
  ok(wl(repo, 'req', pkg, 'the change'));
  ok(wl(repo, 'done', `${pkg}/R1`));
  ok(wl(repo, 'verify', `${pkg}/R1`, '--how', 'inspected', '--what', 'read the diff'));
}
/** The changed-files block in `out`: its heading, then the path lines and the "and N more" line that follow it. */
function block(out) {
  const all = out.split('\n');
  const at = all.findIndex((l) => /^(?:- )?Changed files/.test(l));
  assert.ok(at >= 0, `a "Changed files" line in:\n${out}`);
  const rest = [];
  for (const l of all.slice(at + 1)) {
    if (!/^\s*(?:- |and \d+ more)/.test(l)) break;
    rest.push(l.trim());
  }
  return { head: all[at], rest };
}

test('R9 the close table and the review brief list the files a package changed since its base, marked: gate file, test file, other', () => {
  const repo = gitRepo('wl-r9-files-');
  write(repo, { '.wl-consequential': 'lib/gate.js\n', 'lib/gate.js': 'gate 1\n', 'tests/gate.test.js': 'test 1\n', 'docs/notes.md': 'notes 1\n', 'docs/same.md': 'unchanged\n' });
  const base = commitAll(repo, 'base');
  ok(wl(repo, 'new', 'Gate'));
  // one committed, three uncommitted (one of them new): the code as it is counts
  write(repo, { 'lib/gate.js': 'gate 2\n' });
  commitAll(repo);
  write(repo, { 'tests/gate.test.js': 'test 2\n', 'docs/notes.md': 'notes 2\n', 'docs/new.md': 'new\n' });
  finish(repo);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, 'no review yet, so close refuses; the table is printed all the same');
  const b = block(r.stdout);
  assert.match(b.head, new RegExp(`^Changed files since base ${base.slice(0, 12)} \\(4: 1 gate file, 1 test file, 2 other\\):$`));
  assert.deepEqual(b.rest, [
    '- lib/gate.js (gate file, listed in .wl-consequential)',
    '- tests/gate.test.js (test file)',
    '- docs/new.md (other)',
    '- docs/notes.md (other)',
  ]);
  assert.doesNotMatch(r.stdout, /docs\/same\.md/, 'a file it did not change is not listed');
  // the review brief lists them too, under "The change"
  const brief = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  const c = block(brief.slice(brief.indexOf('## The change')));
  assert.match(c.head, new RegExp(`^- Changed files since base \`${base.slice(0, 12)}\` \\(4: 1 gate file, 1 test file, 2 other\\):$`));
  assert.deepEqual(c.rest, [
    '- `lib/gate.js` (gate file, listed in `.wl-consequential`)',
    '- `tests/gate.test.js` (test file)',
    '- `docs/new.md` (other)',
    '- `docs/notes.md` (other)',
  ]);
});

test('R9 a package that changed nothing says so, and one already closed keeps its list', () => {
  const repo = gitRepo('wl-r9-none-');
  const base = git(repo, 'rev-parse', 'HEAD');
  ok(wl(repo, 'new', 'Nothing yet'));
  finish(repo);
  let r = wl(repo, 'close', 'WP-1');
  assert.match(r.stdout, new RegExp(`^Changed files since base ${base.slice(0, 12)}: none$`, 'm'));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  ok(wl(repo, 'new', 'A doc'));
  write(repo, { 'docs/a.md': 'a\n' });
  commitAll(repo);
  finish(repo, 'WP-2');
  ok(wl(repo, 'close', 'WP-2'));
  // work after the close is not WP-2's
  write(repo, { 'docs/later.md': 'later\n' });
  commitAll(repo);
  r = ok(wl(repo, 'close', 'WP-2'));
  assert.match(r.stdout, /was already closed/);
  assert.deepEqual(block(r.stdout).rest, ['- docs/a.md (other)']);
});

test('R9 over 30 changed files are capped with "and N more", the gate and test files first', () => {
  const repo = gitRepo('wl-r9-cap-');
  write(repo, { '.wl-consequential': 'zz/gate.js\n', 'zz/gate.js': 'gate 1\n' });
  commitAll(repo, 'base');
  ok(wl(repo, 'new', 'Many'));
  const docs = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`docs/d${String(i + 1).padStart(2, '0')}.md`, `doc ${i + 1}\n`]));
  write(repo, { ...docs, 'zz/gate.js': 'gate 2\n', 'zz/tests/z.test.js': 'test\n' });
  commitAll(repo);
  finish(repo);
  const r = wl(repo, 'close', 'WP-1');
  const b = block(r.stdout);
  assert.match(b.head, /\(37: 1 gate file, 1 test file, 35 other\):$/);
  assert.equal(b.rest.length, 31, `30 paths and the "more" line:\n${b.rest.join('\n')}`);
  assert.equal(b.rest[0], '- zz/gate.js (gate file, listed in .wl-consequential)');
  assert.equal(b.rest[1], '- zz/tests/z.test.js (test file)');
  assert.equal(b.rest[29], '- docs/d28.md (other)');
  assert.equal(b.rest[30], 'and 7 more');
  assert.doesNotMatch(r.stdout, /docs\/d29\.md/);
  const brief = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  const c = block(brief.slice(brief.indexOf('## The change')));
  assert.equal(c.rest.length, 31);
  assert.equal(c.rest[30], 'and 7 more');
});

test('R9 a package with no recorded base says its changed files are unknown, never an empty list', () => {
  // a repository with no commit yet: a package made in it has no base (as one an older wl made)
  const repo = tmpDir('wl-r9-nobase-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'wl test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  ok(wl(repo, 'new', 'No base'));
  write(repo, { 'docs/a.md': 'a\n' });
  commitAll(repo, 'first');
  finish(repo);
  const r = wl(repo, 'close', 'WP-1');
  assert.match(r.stdout, /^Changed files: unknown \(WP-1 has no recorded base\)$/m);
  assert.doesNotMatch(r.stdout, /Changed files since|Changed files: none|Changed files:$/m);
  const brief = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  assert.match(brief, /^- Changed files: unknown \(WP-1 has no recorded base\)$/m);
});
