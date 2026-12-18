// Rule 3.4 has an enforcer (a notice from the third failed run of a check, never a block) and a check's
// output keeps its beginning as well as its end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, confirmed, tmpDir } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, update, readLedger } from '../lib/store.js';
import { addAsk, newPackage, addReq, waitReq, blockReq } from '../lib/model.js';
import { verifyRun, failedAttempts, attemptsNote, maskedTail } from '../lib/evidence.js';
import { statusText } from '../lib/render.js';

const S1 = 'sess-1111-aaaa';
const ctx = () => ({ session: S1, pid: 101, now: Date.now() });

function setup(check) {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    confirmed(addAsk(L, ctx(), { text: 'Ship the parser.', source: 'prompt' }).ask);
    newPackage(L, ctx(), { title: 'Parser', from: ['A-1'] });
    addReq(L, ctx(), 'WP-1', { text: 'a.txt exists', check });
  });
  return { repo, p };
}
const req = (p) => readLedger(p).packages[0].requirements[0];

test('3.4: the notice appears at the third failed run, counts runs on any code, and a pass starts the count again', () => {
  const { repo, p } = setup('test -f a.txt');
  const say = () => attemptsNote(req(p), 'WP-1/R1');
  for (let i = 1; i <= 2; i++) {
    verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
    fs.writeFileSync(path.join(repo, `other${i}.txt`), 'new code each time\n'); // another tree for the next run
    assert.equal(say(), '', `after ${i}`);
  }
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  assert.equal(failedAttempts(req(p)), 3);
  assert.equal(say(), '3 failed attempts on WP-1/R1: change strategy or ask the owner');
  assert.match(statusText(readLedger(p), S1), /3 failed attempts on R1: change strategy or ask the owner/);
  verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  assert.match(say(), /^4 failed attempts/);
  // another command is extra evidence, not an attempt
  verifyRun(p, ctx(), 'R1', 'false', { cwd: repo });
  assert.equal(failedAttempts(req(p)), 4);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n');
  assert.equal(verifyRun(p, ctx(), 'R1', undefined, { cwd: repo }).verified, true);
  assert.equal(failedAttempts(req(p)), 0);
  assert.equal(say(), '');
});

test('13: long output keeps its beginning and its end with a mark of what was cut, within the same budget; short output is whole', () => {
  const file = path.join(tmpDir(), 'out.log');
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const out = maskedTail(file);
  assert.ok(Buffer.byteLength(out) <= 2048, `${Buffer.byteLength(out)} bytes`);
  assert.match(out, /^line 0\nline 1\n/);
  assert.match(out, /\n\[\.\.\. \d+ bytes cut from the middle \.\.\.\]\n/);
  assert.match(out, /line 1999\n$/);
  const cut = Number(/(\d+) bytes cut/.exec(out)[1]);
  const kept = Buffer.byteLength(out.replace(/\n\[\.\.\. \d+ bytes cut from the middle \.\.\.\]\n/, ''));
  assert.equal(cut + kept, fs.statSync(file).size, 'what is kept and what is cut add up to the output');
  fs.writeFileSync(file, 'short\n');
  assert.equal(maskedTail(file), 'short\n');
});

test('13: the kept beginning is masked too', () => {
  const file = path.join(tmpDir(), 'out.log');
  fs.writeFileSync(file, `tok${'en'}=abc123secret\n${'x\n'.repeat(5000)}end\n`);
  const out = maskedTail(file);
  assert.doesNotMatch(out, /abc123secret/);
  assert.match(out, /^token=«masked»\n/);
  assert.match(out, /cut from the middle/);
});

test('3.4: a run that exits 0 but is not credited is no failed attempt; nor does an uncredited exported-copy pass reset the count', () => {
  const { p } = setup('test -d .');
  const dir = tmpDir(); // not a git checkout: the pass is never bound to code, so never credited
  for (let i = 0; i < 3; i++) verifyRun(p, ctx(), 'R1', undefined, { cwd: dir });
  const R = req(p);
  assert.equal(R.evidence.filter((e) => e.how === 'tested' && !e.satisfied && e.run.exit === 0).length, 3, 'three uncredited passes recorded');
  assert.equal(failedAttempts(R), 0);
  assert.equal(attemptsNote(R), '');
  const ev = (satisfied, exit, extra = {}) => ({ how: 'tested', satisfied, run: { exit, ...extra } });
  const old = { contract_v: 1, evidence: [ev(false, 1), ev(false, 1), ev(true, 0, { checkout: 'export' }), ev(false, 1)] };
  assert.equal(failedAttempts(old), 3);
});

test('13: multi-byte output is cut on character boundaries: within 2 KB, no U+FFFD, and the cut count is exact', () => {
  const file = path.join(tmpDir(), 'out.log');
  for (const ch of ['é', '€', '😀']) {
    const text = `${ch.repeat(3000)}\n`;
    fs.writeFileSync(file, text);
    const out = maskedTail(file);
    assert.ok(Buffer.byteLength(out) <= 2048, `${ch}: ${Buffer.byteLength(out)} bytes`);
    assert.doesNotMatch(out, /�/, ch);
    const mark = /\n\[\.\.\. (\d+) bytes cut from the middle \.\.\.\]\n/.exec(out);
    assert.equal(Number(mark[1]) + Buffer.byteLength(out.replace(mark[0], '')), Buffer.byteLength(text), ch);
  }
});

test('3.4: the failed-attempts notice still shows when the item is waiting or blocked', () => {
  const { repo, p } = setup('test -f a.txt');
  for (let i = 0; i < 3; i++) verifyRun(p, ctx(), 'R1', undefined, { cwd: repo });
  const notice = /3 failed attempts on R1: change strategy or ask the owner/;
  assert.match(statusText(readLedger(p), S1), notice);
  update(p, (L) => waitReq(L, ctx(), 'R1', { question: 'Blue or green?' }));
  assert.equal(req(p).state, 'waiting');
  assert.match(statusText(readLedger(p), S1), /waiting on owner: Blue or green\?.*3 failed attempts/);
  update(p, (L) => blockReq(L, ctx(), 'R1', 'needs the signing key', { needs: 'the owner adds the signing key', tried: 'searched the keychain' }));
  assert.equal(req(p).state, 'blocked');
  assert.match(statusText(readLedger(p), S1), /blocked: needs the signing key.*3 failed attempts/);
});
