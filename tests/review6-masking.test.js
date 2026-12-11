// Tests for WP-2/R12: masking a check's output never crashes, never hangs and never leaks.
// One output line longer than about 4 MB, with no line break, crashed maskedTail with a
// RangeError (V8's backtracking regexes ran out of stack on one construct that long), and
// wl verify exited 2. The key=value rule, and the two patterns maskCut shares with it, also
// took quadratic time or worse on a long run of dots, dashes or repeated keys. Each test
// failed on the code before its change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import * as evidence from '../lib/evidence.js';
import * as masking from '../lib/mask.js';
import { gitRepo, runWl, tmpDir } from './helpers.js';

const { mask, maskCut, MASKED } = masking;

const MB = 1024 * 1024;
const NO_TAIL = /^\[no tail kept: /;

test('R12 masking: an output line over 4 MB with no line break never crashes the tail, and nothing of it is kept', () => {
  const file = path.join(tmpDir(), 'out.log');
  const lines = [
    // the shapes that ran out of regexp stack: an open JSON-style value (from about 4.2 M
    // characters), a bearer token, a known prefix, a long mixed run, and a base64 run at the start
    ['an open JSON-style secret', `"token": "hunter2-${'s3cret'.repeat(0.75 * MB)}`],
    ['a bearer token', `Authorization: Bearer hunter2${'A'.repeat(6 * MB)}`],
    ['a known prefix', `sk-hunter2${'a'.repeat(6 * MB)}`],
    ['letters and digits', `hunter2${'a1'.repeat(3 * MB)}`],
    ['a run of letters', `hunter2${'a'.repeat(9 * MB)}`],
  ];
  for (const [what, line] of lines) {
    fs.writeFileSync(file, `start\n${line}\nafter it\nend\n`);
    let tail;
    assert.doesNotThrow(() => { tail = evidence.maskedTail(file); }, what);
    assert.match(tail, NO_TAIL, what);
    assert.doesNotMatch(tail, /hunter2|after it/, what);
  }
  // base64 lines at the very start of the output (rule 2's END may follow): none can be cut, and
  // over 5 M characters masking runs out of stack however short the lines are (on this V8; where it
  // doesn't, the tail must not show the lines, which may be a key block cut off at its start)
  fs.writeFileSync(file, `${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAx\n'.repeat(0.15 * MB)}end\n`);
  const b64 = evidence.maskedTail(file);
  assert.ok(NO_TAIL.test(b64) || !b64.includes('QUJDREVG'), b64.slice(0, 120));
});

test('R12 masking: the line limit counts characters between \\n breaks, across reads (a lone \\r is not one: R14)', () => {
  const file = path.join(tmpDir(), 'lines.log');
  const tail = (text, chunk) => { fs.writeFileSync(file, text); return evidence.maskedTail(file, { lineMax: 100, chunk, keep: 1e6 }); };
  for (const chunk of [7, 64, 4096]) {
    assert.equal(tail(`a\n${'x'.repeat(100)}\nb token=hunter2\n`, chunk), `a\n${'x'.repeat(100)}\nb token=${MASKED}\n`, `chunk ${chunk}: a line at the limit is kept`);
    assert.match(tail(`a\n${'x'.repeat(101)}\nb\n`, chunk), NO_TAIL, `chunk ${chunk}: one character over`);
    assert.match(tail(`a\n${'x'.repeat(101)}`, chunk), NO_TAIL, `chunk ${chunk}: over, at the end of the output`);
    assert.match(tail(`${'x'.repeat(60)}\r${'x'.repeat(60)}\n`, chunk), NO_TAIL, `chunk ${chunk}: a lone \\r doesn't end a line (rule 7's value runs over it)`);
  }
  // an open quoted value over many short lines is not a long line: it is masked whole, as before
  assert.equal(tail(`DB_PASSWORD="${'padding line\n'.repeat(400)}hunter2"\ndone\n`, 64), `DB_PASSWORD=${MASKED}\ndone\n`);
});

test('R12 masking: wl verify on a check that prints a 9 MB line verifies, and its evidence says no tail was kept', () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, 'long.mjs'), "process.stdout.write('first\\n' + 'a'.repeat(9 * 1024 * 1024) + '\\nlast\\n');\n");
  const wl = (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: 'sess-r12-long-line' } });
  assert.equal(wl('new', 'A long line').code, 0);
  const req = wl('req', 'WP-1', 'long.mjs prints its line', '--check', 'node long.mjs');
  assert.equal(req.code, 0, `${req.stdout}\n${req.stderr}`);
  const v = wl('verify', 'R1', '--run');
  assert.equal(v.code, 0, `${v.stdout}\n${v.stderr}`);
  const R1 = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].requirements[0];
  assert.equal(R1.state, 'verified');
  assert.equal(R1.baseline.exit, 0, 'the baseline run at declaration was recorded too');
  assert.match(R1.evidence.at(-1).run.out_tail, NO_TAIL);
});

test('R12 masking: masking takes linear time on long runs of dots, dashes and repeated keys', () => {
  // [what, run, whether the run ends in a word after which a value may follow (no cut after it)]
  const runs = [
    ['dots', '.'.repeat(MB), false],
    ['dashes', '-'.repeat(MB), false],
    ['a key after every dot', '.token'.repeat(MB / 6), true],
    ['a key repeated in one word', 'tokenx'.repeat(MB / 6), true],
    ['keys and dashes, then a stop', `${'token-'.repeat(MB / 6)}!`, false],
  ];
  const timed = (fn) => { const t0 = performance.now(); const out = fn(); return [out, performance.now() - t0]; };
  for (const [what, run, gap] of runs) {
    const [masked, ms] = timed(() => mask(run, Infinity));
    assert.equal(masked, run, `${what}: nothing in it is a secret`);
    assert.ok(ms < 5000, `${what}: mask took ${Math.round(ms)} ms`);
    // maskCut scans the same run with the open-quote and gap patterns
    const text = `start\n${run}\nmore`;
    const [cut, cutMs] = timed(() => maskCut(text));
    assert.equal(cut, gap ? 'start\n'.length : text.length - 'more'.length, what);
    assert.ok(cutMs < 5000, `${what}: maskCut took ${Math.round(cutMs)} ms`);
  }
  // the whole tail of such an output, kept and masked (each line is under the 1 MiB line limit)
  const file = path.join(tmpDir(), 'runs.log');
  fs.writeFileSync(file, `${runs.map(([, r]) => `${r.slice(-0.9 * MB)}\nshort line`).join('\n')}\nend token=hunter2\n`);
  const [tail, tailMs] = timed(() => evidence.maskedTail(file));
  assert.ok(tail.endsWith(`\nshort line\nend token=${MASKED}\n`), tail.slice(-80));
  assert.ok(tailMs < 10000, `maskedTail took ${Math.round(tailMs)} ms`);
});

// The patterns before R12: the same keys and values, but a key could start after any dot or dash
// inside a run, and each start scanned to the run's end, so a long run took quadratic time.
const OLD_KEY_VALUE = /((?<![A-Za-z0-9_])[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|passwd|credential)[A-Za-z0-9_.-]*\s*=\s*)("[^"]*"|'[^']*'|"[^"]*$|'[^']*$|[^\s'"`,;&]+)/gi;
const OLD_GAP_BEFORE_VALUE = /(?:[=:]|(?:api[_-]?key|apikey|token|secret|password|passwd|credential|authorization|bearer|basic)[A-Za-z0-9_.-]*["']?)$/i;

/** A small seeded PRNG, so a failing case can be replayed. */
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

// (The open-quote pattern was compared here too, until WP-2/R21 made maskCut pair quotes by
// rule 6's own matches instead, and the pattern went.)
test('R12 masking: the linear key=value and gap patterns match exactly what the old ones did', () => {
  const { KEY_VALUE, GAP_BEFORE_VALUE } = masking;
  assert.ok(KEY_VALUE instanceof RegExp && GAP_BEFORE_VALUE instanceof RegExp, 'lib/mask.js exports the two patterns');
  const rnd = prng(20261130);
  const pieces = ['a', 'Z', '0', '7', '_', '.', '-', '..', '-.', '=', ' = ', ' ', '\n', '\r\n', '\t', '"', "'", '`', ',', ';', '&', ':', '!', '«masked»',
    'token', 'TOKEN', 'Token', 'api_key', 'api-key', 'apikey', 'APIKEY', 'secret', 'password', 'passwd', 'credential', 'authorization', 'bearer', 'basic',
    'tok', 'en', 'api', 'key', 'pass', 'word', 'x', 'value1', 'my.', '.db', '-x-'];
  const pick = () => pieces[Math.floor(rnd() * pieces.length)];
  const fn = (_, a) => a + MASKED;
  const fresh = (re) => new RegExp(re.source, re.flags);
  let differed = 0;
  let matched = 0;
  for (let round = 0; round < 40000; round++) {
    const text = Array.from({ length: 1 + Math.floor(rnd() * 14) }, pick).join('');
    const want = text.replace(fresh(OLD_KEY_VALUE), fn);
    if (want !== text) matched++;
    assert.equal(text.replace(fresh(KEY_VALUE), fn), want, `key=value on ${JSON.stringify(text)}`);
    for (const word of text.split(/\s+/)) {
      if (GAP_BEFORE_VALUE.test(word) !== OLD_GAP_BEFORE_VALUE.test(word)) differed++;
      assert.equal(GAP_BEFORE_VALUE.test(word), OLD_GAP_BEFORE_VALUE.test(word), `gap on ${JSON.stringify(word)}`);
    }
  }
  assert.equal(differed, 0);
  assert.ok(matched > 2000, `only ${matched} texts held a key=value to mask`);
  // and mask() itself, on the forms the rule exists for
  assert.equal(mask('DB_PASSWORD=hunter2xyz npm start'), `DB_PASSWORD=${MASKED} npm start`);
  assert.equal(mask('my.app-token = "two words" next'), `my.app-token = ${MASKED} next`);
  assert.equal(mask('x.y-z.api_key=abc,rest'), `x.y-z.api_key=${MASKED},rest`);
});
