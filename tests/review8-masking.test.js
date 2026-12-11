// Tests for WP-2/R21 (the masking review's second round, 30 Nov). The stored tail of a check's
// output is masked in parts, and must equal masking the whole output. Two older ways it didn't:
// (a) rule 6's own bare value can swallow a key and its `=` (`DB_PASSWORD=x_secret='…`), but
//     maskCut still paired a quote for that key, as if rule 6 would see it, and so allowed a cut
//     inside the value rule 6 does see; maskCut now pairs quotes as rule 6's own matches do;
// (b) rule 2 (base64 lines and an END line at the start of a text) ran at the start of every part,
//     but masking the whole runs it only at the output's start: in a later part it could swallow
//     an END line whose label a later rule needs, and it could run out of regexp stack on a long
//     run of base64 lines that masking the whole masks fine. Parts after the first skip it now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as evidence from '../lib/evidence.js';
import { mask, MASKED } from '../lib/mask.js';
import { tmpDir } from './helpers.js';

const NO_TAIL = /^\[no tail kept: /;

/** A file holding `text`, and its maskedTail read `chunk` bytes at a time, all of it kept. */
function tailer(text) {
  const file = path.join(tmpDir(), 'out.log');
  fs.writeFileSync(file, text);
  return (chunk) => evidence.maskedTail(file, { chunk, keep: 1e7 });
}

/** Masked in parts of every size from one byte to the whole, the output equals masking it whole. */
function sameInParts(text, what) {
  const whole = mask(text, Infinity);
  const tail = tailer(text);
  for (let chunk = 1; chunk <= text.length + 1; chunk++) assert.equal(tail(chunk), whole, `${what}, read ${chunk} bytes at a time`);
  return whole;
}

test("R21 masking: a key that rule 6's own bare value swallows opens no quoted value", () => {
  for (const [what, text] of [
    ['a closed quote', 'A_TOKEN=B_TOKEN="x C_TOKEN="hunter2\nmore"\nok\n'],
    ['a quote left open to the end', "DB_PASSWORD=x_secret='a\nother_password='hunter2\nmore\nend\n"],
  ]) {
    const whole = sameInParts(text, what);
    assert.ok(!whole.includes('more'), `${what}: whole-text masking hides it`);
  }
});

test('R21 masking: rule 2 masks base64 lines and an END line only at the start of the output, as whole masking does', () => {
  // in a later part, rule 2 swallowed the END line, and so the key its label holds
  const text = 'start\nQUJDREVGR0hJSktMTU5PUA==\n-----END SECRET-----=hunter2xyz token\n';
  const whole = sameInParts(text, 'an END line after base64 lines, past the start');
  assert.ok(whole.includes(`-----END SECRET-----=${MASKED} token`), whole);
  // at the very start, rule 2 still masks them
  const atStart = 'QUJDREVGR0hJSktMTU5PUA==\n-----END RSA PRIVATE KEY-----\nok\n';
  assert.equal(sameInParts(atStart, 'a key block cut off at the start'), `${MASKED}\nok\n`);
  // a long run of padded base64 lines after the start masks fine whole, and keeps its tail in parts
  const file = path.join(tmpDir(), 'b64.log');
  fs.writeFileSync(file, `start\n${'QUJDREVGR0hJSktMTU5PUFFS==\n'.repeat(250_000)}end token=hunter2\n`);
  const tail = evidence.maskedTail(file);
  assert.doesNotMatch(tail, NO_TAIL);
  assert.ok(tail.endsWith(`\nend token=${MASKED}\n`), JSON.stringify(tail.slice(-60)));
});

/** A small seeded PRNG, so a failing case can be replayed. */
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

test('R21 masking: on random texts, masked in parts at many read sizes, the output equals masking the whole', () => {
  const rnd = prng(20261130);
  const pieces = ['a', 'Z', '0', '_', '.', '-', '=', ' = ', ' ', '\n', '\r', '\r\n', '\t', '"', "'", '`', ',', ';', '&', ':', ': ', '#',
    'token', 'password', 'secret', 'api_key', 'DB_PASSWORD=', 'x_secret=', 'other_password=', 'x-api-key: ', 'Authorization: Bearer ',
    'bearer ', 'Basic ', '"token": "', '"password": \'', 'abcdefghijklmnop', 'hunter2', 's\u006b-abcdefgh1234', 'QUJDREVGR0hJSktMTU5PUA==\n',
    '-----BEGIN RSA PRIVATE \u004bEY-----', '-----END RSA PRIVATE \u004bEY-----', '-----END SECRET-----=', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7', 'more', 'ok\n'];
  const file = path.join(tmpDir(), 'fuzz.log');
  let differ = 0;
  const first = [];
  for (let round = 0; round < 3000; round++) {
    // a marker line last: a part that hides less than masking the whole shows it
    const text = `${Array.from({ length: 1 + Math.floor(rnd() * 24) }, () => pieces[Math.floor(rnd() * pieces.length)]).join('')}\nMARKER\n`;
    fs.writeFileSync(file, text);
    const whole = mask(text, Infinity);
    for (const chunk of [1, 2, 3, 5, 8, 13, 21, 34]) {
      if (evidence.maskedTail(file, { chunk, keep: 1e7 }) !== whole) {
        differ++;
        if (first.length < 3) first.push({ chunk, text });
        break;
      }
    }
  }
  assert.equal(differ, 0, JSON.stringify(first));
});
