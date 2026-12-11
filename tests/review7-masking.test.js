// Tests for WP-2/R14 (the masking review of b3c0526, 30 Nov). A check's output tail is masked in
// parts (lib/evidence.js maskedTail, cut where lib/mask.js maskCut allows), and it must hide every
// secret that masking the whole output hides. Two older ways it didn't:
// (1) rule 7's JSON-style value runs over a lone \r (it stops only at \n), but maskCut cut after a
//     \r, so the rest of the value came out in the next part with no key before it;
// (2) rules 3 to 5 (authorization, bearer, x-api-key) can swallow a key and its `=`, but maskCut
//     still paired quotes for that key, as if rule 6 would see it, and so cut inside a value.
// Also: a line runs to its \n (a \r no longer ends one), and masking's RangeError catch is tested.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as evidence from '../lib/evidence.js';
import { mask, MASKED } from '../lib/mask.js';
import { tmpDir } from './helpers.js';

const MB = 1024 * 1024;
const NO_TAIL = /^\[no tail kept: /;

/** A file holding `text`, and its maskedTail read `chunk` bytes at a time, all of it kept. */
function tailer(text) {
  const file = path.join(tmpDir(), 'out.log');
  fs.writeFileSync(file, text);
  return (chunk, opts = {}) => evidence.maskedTail(file, { chunk, keep: 1e7, ...opts });
}

/** Masked in parts of every size from one byte to the whole, the output equals masking it whole. */
function sameInParts(text, what) {
  const whole = mask(text, Infinity);
  const tail = tailer(text);
  for (let chunk = 1; chunk <= text.length + 1; chunk++) assert.equal(tail(chunk), whole, `${what}, read ${chunk} bytes at a time`);
  return whole;
}

test('R14 masking: a JSON-style value that runs over a lone \\r is masked the same in parts as whole', () => {
  for (const [what, text, secret] of [
    ['one \\r inside the value', '"token": "\rhunter2secret"\nok\n', 'hunter2secret'],
    ['words and a \\r', '"password": "abc def\rghi jkl"\nok\n', 'ghi jkl'],
    ['\\r\\n line endings around it', 'a\r\n"secret": "first\rhunter2"\r\nok\r\n', 'hunter2'],
  ]) {
    const whole = sameInParts(text, what);
    assert.ok(!whole.includes(secret), `${what}: whole-text masking hides ${secret}`);
  }
  // at wl's own read size (4 MiB): the value runs over 3,000 \r-pieces across the first read's end
  const file = path.join(tmpDir(), 'cr.log');
  const text = `${'ok\n'.repeat(1_350_000)}"password": "${`${'x'.repeat(100)}\r`.repeat(3000)}hunter2-the-rest-of-it"\ndone\n`;
  fs.writeFileSync(file, text);
  assert.ok(!mask(text, Infinity).includes('hunter2'), 'whole-text masking hides it');
  const tail = evidence.maskedTail(file);
  assert.doesNotMatch(tail, /hunter2/);
  assert.ok(tail.endsWith(`ok\n"password": "${MASKED}"\ndone\n`), JSON.stringify(tail.slice(-60)));
});

test('R14 masking: a key that the authorization, bearer or x-api-key rule swallows opens no quoted value', () => {
  for (const [what, text, secret] of [
    ['bearer', 'bearer abcdefghijklmnop_token="aaa password="hunter2\nmore"\nok\n', 'more'],
    ['authorization', 'Authorization: Bearer abcdefgh_token="aaa password="hunter2\nmore"\nok\n', 'more'],
    ['x-api-key', 'x-api-key: abcdefgh_token="aaa password="hunter2\nmore"\nok\n', 'more'],
  ]) {
    const whole = sameInParts(text, what);
    assert.ok(!whole.includes(secret), `${what}: whole-text masking hides "${secret}"`);
  }
});

test('R14 masking: a line runs to its \\n (a \\r doesn\'t end it), and one past the limit keeps no tail', () => {
  const long = `a\n${'x'.repeat(60)}\r${'x'.repeat(60)}\nb\n`; // 121 characters between the \n's
  const kept = `a\n${'x'.repeat(50)}\r${'x'.repeat(49)}\nb\n`; // 100
  for (const chunk of [7, 64, 4096]) {
    assert.match(tailer(long)(chunk, { lineMax: 100 }), NO_TAIL, `chunk ${chunk}: a \\r inside doesn't split the line`);
    assert.equal(tailer(kept)(chunk, { lineMax: 100 }), kept, `chunk ${chunk}: a line of 100 with a \\r in it is kept`);
  }
  // the reviewer's shape at full size: a JSON-style value of 4.5 M characters over short \r-lines,
  // each after a key word, so no cut is possible: the line limit keeps no tail, before masking runs
  const file = path.join(tmpDir(), 'big.log');
  fs.writeFileSync(file, `start\n"token": "${`${'x'.repeat(1000)} token\r`.repeat(4500)}hunter2"\ndone\n`);
  assert.match(evidence.maskedTail(file), /^\[no tail kept: a line of the output runs past \d+ characters/);
});

test('R14 masking: a RangeError while masking or cutting keeps no tail, and any other error is not swallowed', () => {
  const file = path.join(tmpDir(), 'out.log');
  fs.writeFileSync(file, 'one\ntwo token=hunter2\nthree\n');
  const thrower = (E) => () => { throw new E('boom'); };
  const FAILED = /^\[no tail kept: masking \d+ characters of the output failed \(boom\)\]$/;
  assert.match(evidence.maskedTail(file, { maskText: thrower(RangeError) }), FAILED, 'masking');
  assert.match(evidence.maskedTail(file, { cutText: thrower(RangeError), chunk: 4 }), FAILED, 'cutting');
  assert.throws(() => evidence.maskedTail(file, { maskText: thrower(TypeError) }), TypeError);
  assert.throws(() => evidence.maskedTail(file, { cutText: thrower(TypeError), chunk: 4 }), TypeError);
  // the real thing: a JSON-style value of 4.5 M characters on one line, with the line limit lifted;
  // masking runs out of regexp stack here, and wherever it doesn't, the value is hidden
  fs.writeFileSync(file, `start\n"token": "${'x'.repeat(4.5 * MB)}hunter2"\ndone\n`);
  const tail = evidence.maskedTail(file, { lineMax: Infinity });
  assert.ok(NO_TAIL.test(tail) || !tail.includes('hunter2'), tail.slice(0, 200));
});
