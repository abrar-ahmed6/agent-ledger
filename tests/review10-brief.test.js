// Tests for WP-4/R10 (docs/research/filtered-2026-11-b.md, do-now item 4, from Matt Pocock's "spec"
// headings): the review brief (wl render --review WP-n) asks the reviewer for findings under three
// headings, asked but missing, done but not asked, looks done but wrong, each finding citing the
// owner's words or a requirement. Omission is the failure the pilot saw: the WP-2 review found three
// omitted requirements. The rest of the brief stays as it was (tests/review6-review.test.js and
// tests/review8-brief.test.js hold it). Failed on the code before the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRepo, runWl } from './helpers.js';

const S = 'c0c0c0c0-1010-4ccc-8ccc-000000000110';
const HEADINGS = ['Asked but missing', 'Done but not asked', 'Looks done but wrong'];

test('R10: the brief\'s task asks for findings under three headings, in order (asked but missing, done but not asked, looks done but wrong), each citing the owner\'s words or a requirement', () => {
  const repo = gitRepo('wl-r10-brief-');
  const wl = (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S } });
  assert.equal(wl('add', 'Export the report as CSV, and email it to the team every Monday.').code, 0);
  assert.equal(wl('new', 'Report export', '--from', 'A-1').code, 0);
  assert.equal(wl('req', 'WP-1', 'CSV export', '--accept', 'the CSV opens in a spreadsheet').code, 0);
  const r = wl('render', '--review', 'WP-1');
  assert.equal(r.code, 0, r.stderr);
  const b = r.stdout;
  // the brief's sections, as they were
  assert.deepEqual(b.split('\n').filter((l) => /^#{1,2} /.test(l)), [
    '# Review brief: WP-1 "Report export"',
    '## Your task',
    '## Review rules', // WP-5/R7: the standing review rules as they were at the package's base
    "## The owner's asks (word for word; secrets masked)",
    '## Requirements',
    '## The change',
  ]);
  const task = b.slice(b.indexOf('## Your task'), b.indexOf("## The owner's asks"));
  // the three headings: in the task only, each once, in this order, each saying what goes under it
  const at = HEADINGS.map((h) => {
    assert.equal(b.split(h).length - 1, 1, `"${h}" once in the brief:\n${b}`);
    const line = task.split('\n').find((l) => l.includes(h));
    assert.ok(line, `"${h}" in the task:\n${task}`);
    assert.match(line, new RegExp(`^ +- \\*\\*${h}\\*\\*: \\S`), `"${h}" is a heading with what goes under it`);
    return task.indexOf(h);
  });
  assert.deepEqual([...at].sort((x, y) => x - y), at, 'in this order');
  assert.match(task, /^- Put each finding under one of these three headings, in this order:$/m);
  assert.match(task, /\*\*Asked but missing\*\*: [^\n]*missing from this package \(an omitted requirement\)/);
  assert.match(task, /\*\*Done but not asked\*\*: [^\n]*the owner didn't ask for/);
  assert.match(task, /\*\*Looks done but wrong\*\*: [^\n]*each requirement that is not met though it looks done/);
  // every finding cites the owner's words or a requirement
  assert.match(task, /^- Cite a requirement \(R1\) or an ask \(A-1\) for every finding; for an ask, quote the owner's words it rests on\.$/m);
  // the rest of the task, as it was, and a heading with nothing under it says so
  assert.match(task, /^- Judge only whether the change does what the owner asked\.$/m);
  assert.match(task, /^- Ignore style\.$/m);
  assert.match(task, /^- Under a heading with nothing to report, write "None"\.$/m);
  // the asks and requirements that follow are untouched
  assert.match(b, /^> Export the report as CSV, and email it to the team every Monday\.$/m);
  assert.match(b, /^- \*\*R1\*\* \(mandatory, open\): CSV export$/m);
  assert.match(b, /^ {2}- Acceptance criteria: the CSV opens in a spreadsheet$/m);
});
