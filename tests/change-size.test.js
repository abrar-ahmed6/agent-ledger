// The size of a package's change (phase 3, 18 Dec 2026): the close table and the review brief say how many
// lines the package added and deleted in code, tests and docs since its base, which files are new or gone,
// and what it did to dependencies. Shown, never blocking. Committed copies, lock files and binary files
// don't inflate the lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, runWl, tmpDir } from './helpers.js';

const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: '51515151-aaaa-4aaa-8aaa-000000000051', CLAUDE_PID: '999951' };
const wl = (repo, ...args) => runWl(args, { cwd: repo, env: ENV });
function ok(r) { assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`); return r; }
function write(repo, files) {
  for (const [f, content] of Object.entries(files)) {
    if (content === null) { fs.rmSync(path.join(repo, f)); continue; }
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), content);
  }
}
const rows = (n, word = 'line') => Array.from({ length: n }, (_, i) => `${word} ${i}\n`).join('');
/** A package begun on `before`, then changed to `after`; closed: {table, brief}. */
function change(before, after) {
  const repo = gitRepo('wl-size-');
  write(repo, before);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  ok(wl(repo, 'new', 'Change'));
  write(repo, after);
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  const brief = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  return { table: ok(wl(repo, 'close', 'WP-1')).stdout, brief };
}
const sizeOf = (out) => out.split('\n').find((l) => /^(?:- )?Size: /.test(l)) ?? '';

test('size: code, tests and docs are counted apart, with the net, new and deleted files, uncommitted changes included', () => {
  const { table, brief } = change(
    { 'src/a.js': rows(10), 'src/old.js': rows(4, 'old'), 'tests/a.test.js': rows(3, 't'), 'README.md': rows(2, 'doc') },
    { 'src/a.js': rows(12), 'src/old.js': null, 'src/new.js': rows(5, 'new'), 'tests/a.test.js': rows(6, 't'), 'README.md': rows(1, 'doc') },
  );
  assert.equal(sizeOf(table), 'Size: +10 -5 lines, net +5 (code +7 -4, tests +3 -0, docs +0 -1); 1 new file, 1 deleted');
  assert.equal(sizeOf(brief), `- ${sizeOf(table)}. Weigh it against what the asks need: code they don't need is a finding.`);
});

test('size: a change that deletes more than it adds shows a negative net', () => {
  const { table } = change({ 'src/a.js': rows(10) }, { 'src/a.js': rows(2) });
  assert.equal(sizeOf(table), 'Size: +0 -8 lines, net -8 (code +0 -8)');
});

test('size: packages added, removed and moved are named; a change to other package.json fields is not one', () => {
  const pkg = (o) => `${JSON.stringify(o, null, 1)}\n`;
  const { table } = change(
    { 'package.json': pkg({ name: 'x', dependencies: { gone: '1.0.0', kept: '1.0.0' } }), 'web/package.json': pkg({ name: 'w', scripts: { a: '1' } }), 'Package.swift': 'a\n' },
    { 'package.json': pkg({ name: 'x', dependencies: { kept: '2.0.0' }, devDependencies: { fresh: '1.0.0' } }), 'web/package.json': pkg({ name: 'w', scripts: { a: '2' } }), 'Package.swift': 'b\n' },
  );
  assert.match(sizeOf(table), /; dependencies: Package\.swift changed; added fresh, removed gone, new version of kept \(package\.json\)$/);
  assert.doesNotMatch(sizeOf(table), /web\/package\.json/);
});

test('size: a package.json that can\'t be parsed is named as changed, never left out', () => {
  const { table } = change({ 'package.json': '{"dependencies":{"a":"1"}}\n' }, { 'package.json': '{"dependencies":{"a":\n' });
  assert.match(sizeOf(table), /; dependencies: package\.json changed$/);
});

test('size: lock files, binary files and identical committed copies are named and not counted as lines', () => {
  const { table } = change(
    { 'lib/a.js': rows(3), 'copy/lib/a.js': rows(3), 'package-lock.json': '{}\n', 'pic.png': Buffer.from([0, 1, 2]) },
    { 'lib/a.js': rows(5), 'copy/lib/a.js': rows(5), 'package-lock.json': rows(900), 'pic.png': Buffer.from([0, 9, 9, 9]) },
  );
  assert.equal(sizeOf(table), 'Size: +2 -0 lines, net +2 (code +2 -0); lines not counted: 1 identical copy, 1 lock file, 1 binary file');
});

test('size: a rename counts only its changed lines; odd file names are read whole', () => {
  const { table } = change(
    { 'src/one.js': rows(30), 'src/a b\tc.js': rows(2) },
    { 'src/one.js': null, 'src/two.js': `${rows(30)}more\n`, 'src/a b\tc.js': rows(3) },
  );
  assert.equal(sizeOf(table), 'Size: +2 -0 lines, net +2 (code +2 -0)');
});

test('size: nothing changed, or a package with no recorded base: no size line, and close still works', () => {
  assert.equal(sizeOf(change({ 'a.txt': 'a\n' }, {}).table), '');
  const repo = tmpDir('wl-size-nobase-');
  git(repo, 'init', '-q', '-b', 'main');
  ok(wl(repo, 'new', 'No commit yet'));
  write(repo, { 'a.js': 'a\n' });
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read it'));
  const out = wl(repo, 'close', 'WP-1').stdout;
  assert.match(out, /Changed files: unknown/);
  assert.equal(sizeOf(out), '');
});
