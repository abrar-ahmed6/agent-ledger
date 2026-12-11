// WP-8/R9: a weak first check is labelled.
//   - A pass that shows fewer tests than its baseline showed is flagged, at verify and in the
//     close table: a check can go green because the failing tests were removed.
//   - A pass with no test count and no --expect proves only that the command exited 0: the close
//     table says "exit code only".
// Shown, never blocking.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, runWl } from './helpers.js';

const S = 'sess-r33-weak';
const wlIn = (repo) => (args, env = {}) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, ...env } });
function repoWith(files) {
  const repo = gitRepo('wl-r33w-');
  for (const [p, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), content);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  return repo;
}
/** A node:test file: one passing test per name, and one that fails per name in `failing`. */
const nodeTests = (names, failing = []) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n${[
  ...names.map((n) => `test(${JSON.stringify(n)}, () => {});`),
  ...failing.map((n) => `test(${JSON.stringify(n)}, () => { assert.fail('not built yet'); });`),
].join('\n')}\n`;
const rowOf = (table, id) => table.split('\n').find((l) => l.startsWith(`| ${id} `)) ?? '';
const FEWER = (ran, was) => new RegExp(`fewer tests than its baseline showed \\(${ran} ran, ${was} when the check was declared\\)`);

describe('WP-8/R9', () => {
  test('R9 fewer tests: a red check that goes green with fewer tests than its baseline ran is flagged at verify and in the close table, and close is not blocked', () => {
    const repo = repoWith({ 'tests/a.test.mjs': nodeTests(['one', 'two'], ['three']) });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Three']).code, 0);
    const req = wl(['req', 'WP-1', 'three works', '--check', 'node --test tests/a.test.mjs']);
    assert.equal(req.code, 0, req.stderr);
    assert.match(req.stdout, /Baseline: red/);
    fs.writeFileSync(path.join(repo, 'tests/a.test.mjs'), nodeTests(['one'])); // the failing test is gone, and another with it
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /R1 verified/);
    assert.match(v.stdout, FEWER(1, 3));
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, `shown, never blocking\n${close.stdout}`);
    assert.match(rowOf(close.stdout, 'R1'), FEWER(1, 3));
  });

  test('R9 fewer tests: a regression guard that passes with fewer tests than its baseline is flagged too', () => {
    const repo = repoWith({ 'tests/a.test.mjs': nodeTests(['one', 'two', 'three']) });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Guard']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'the suite passes', '--check', 'node --test tests/a.test.mjs']).code, 0);
    fs.writeFileSync(path.join(repo, 'tests/a.test.mjs'), nodeTests(['one', 'two']));
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /R1 verified/);
    assert.match(v.stdout, FEWER(2, 3));
    assert.match(rowOf(wl(['close', 'WP-1']).stdout, 'R1'), FEWER(2, 3));
  });

  test('R9 fewer tests: as many tests as the baseline, or more, is not flagged', () => {
    const repo = repoWith({ 'tests/a.test.mjs': nodeTests(['one', 'two'], ['three']) });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Three']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'three works', '--check', 'node --test tests/a.test.mjs']).code, 0);
    fs.writeFileSync(path.join(repo, 'tests/a.test.mjs'), nodeTests(['one', 'two', 'three']));
    const same = wl(['verify', 'R1', '--run']);
    assert.equal(same.code, 0, same.stdout + same.stderr);
    assert.match(same.stdout, /3 tests ran \(node:test\)/);
    assert.doesNotMatch(same.stdout, /fewer tests/);
    fs.writeFileSync(path.join(repo, 'tests/a.test.mjs'), nodeTests(['one', 'two', 'three', 'four']));
    const more = wl(['verify', 'R1', '--run']);
    assert.equal(more.code, 0, more.stdout + more.stderr);
    assert.doesNotMatch(more.stdout, /fewer tests/);
    const row = rowOf(wl(['close', 'WP-1']).stdout, 'R1');
    assert.match(row, /4 tests ran \(node:test\)/);
    assert.doesNotMatch(row, /fewer tests/);
  });

  test('R9 exit code only: a pass with no test count and no --expect says so in the close table; one with a count or an --expect line does not', () => {
    const repo = repoWith({ 'add.mjs': 'export const add = (a, b) => a + b;\n', 'tests/a.test.mjs': nodeTests(['one']) });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0); // exit code only
    assert.equal(wl(['req', 'WP-1', 'the suite passes', '--check', 'node --test tests/a.test.mjs']).code, 0); // a test count
    assert.equal(wl(['req', 'WP-1', 'add says negative', '--check', 'cat add.mjs', '--expect', 'negative numbers']).code, 0); // an expected line
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    for (const r of ['R1', 'R2', 'R3']) {
      const v = wl(['verify', r, '--run']);
      assert.equal(v.code, 0, `${r}\n${v.stdout}${v.stderr}`);
      assert.match(v.stdout, new RegExp(`${r} verified`));
    }
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(rowOf(close.stdout, 'R2'), /^\| R2 \| verified \| tested: /);
    assert.doesNotMatch(rowOf(close.stdout, 'R2'), /exit code only/);
    assert.match(rowOf(close.stdout, 'R3'), /^\| R3 \| verified \| tested: /);
    assert.doesNotMatch(rowOf(close.stdout, 'R3'), /exit code only/);
    assert.match(rowOf(close.stdout, 'R1'), /^\| R1 \| verified \| tested: .*exit code only/);
  });

  test('R9 exit code only: evidence that is not a run (inspected) is not labelled', () => {
    const repo = repoWith({ 'add.mjs': 'export const add = (a, b) => a + b;\n' });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Read']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'the diff reads well']).code, 0);
    assert.equal(wl(['verify', 'R1', '--how', 'inspected', '--what', 'read the diff']).code, 0);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(rowOf(close.stdout, 'R1'), /inspected only/);
    assert.doesNotMatch(rowOf(close.stdout, 'R1'), /exit code only/);
  });
});
