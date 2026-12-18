// Idea #1 of docs/research/external-2026-12-17.md: a block carries a brief (what stops it, the exact
// action that unblocks it, what was tried) and ends at the owner's next message, as a wait on the
// owner does, with no 30-minute limit. A block from before the brief still loads and holds as it did.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRepo, runWl } from './helpers.js';
import { emptyLedger, resolveLedgerDir, ledgerPaths, readLedger, update } from '../lib/store.js';
import { addAsk, newPackage, addReq, blockReq, transition } from '../lib/model.js';
import { stopGate, notePrompt } from '../lib/gate.js';
import { statusText, statusJson } from '../lib/render.js';
import { reconciliation } from '../lib/evidence.js';

const S1 = 'sess-1111-aaaa';
const T0 = Date.parse('2026-12-17T09:00:00Z');
const at = (min) => T0 + min * 60000;
const ctx = (now = at(1)) => ({ session: S1, pid: 101, now });
const BRIEF = { needs: 'the owner to add the App Store key to .env', tried: 'the key in the keychain (absent), the CI secret (read-only)' };

function ledger() {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 101 };
  notePrompt(L, ctx(at(0)));
  addAsk(L, ctx(at(0)), { text: 'Ship the build.', source: 'prompt' });
  newPackage(L, ctx(), { title: 'Ship', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'upload the build' });
  addReq(L, ctx(), 'WP-1', { text: 'announce it', blockedBy: ['R1'] });
  return L;
}

test('wl block refuses a block without its brief, and stores the brief', () => {
  const L = ledger();
  assert.throws(() => blockReq(L, ctx(), 'R1', 'no signing key'), /--needs, the exact action that unblocks it/);
  assert.throws(() => blockReq(L, ctx(), 'R1', 'no signing key', { needs: BRIEF.needs }), /--tried, what you already tried/);
  assert.throws(() => blockReq(L, ctx(), 'R1', '', BRIEF), /needs the reason/);
  const { req } = blockReq(L, ctx(), 'R1', 'no signing key', BRIEF);
  assert.equal(req.state, 'blocked');
  assert.deepEqual(req.block, { ...BRIEF, at: new Date(at(1)).toISOString() });
  const status = statusText(L, S1, { now: at(2) });
  assert.match(status, /R1 blocked .* — blocked: no signing key; needs: the owner to add the App Store key/);
  assert.match(status, /Needs you \(1\):\n {2}WP-1\/R1 blocked: no signing key; needs: the owner to add/, 'a brief that names the owner is the owner\'s to act on');
  assert.match(reconciliation(L.packages[0], null), /blocked: no signing key; needs: .*; tried: the key in the keychain/);
});

test('a block holds until the owner writes, then the Stop holds it to be checked again', () => {
  const L = ledger();
  blockReq(L, ctx(), 'R1', 'no signing key', BRIEF);
  let d = stopGate(L, ctx(at(45)), {});
  assert.equal(d.action, 'allow', 'no 30-minute limit: time alone changes nothing a block names');
  assert.match(d.systemMessage, /blocked: WP-1\/R1 \(no signing key; needs: the owner to add the App Store key/);
  // the owner writes: the block and the dependent it held are open again
  notePrompt(L, ctx(at(50)));
  d = stopGate(L, ctx(at(51)), {});
  assert.equal(d.action, 'block');
  assert.match(d.reason, /• a block to check again \(the owner has written since\): WP-1\/R1 needs "the owner to add the App Store key/);
  assert.match(d.reason, /WP-1\/R2 open/, 'an ended block holds its dependents no longer');
  // blocking it again says what was tried since: the last brief once more is refused
  assert.throws(() => blockReq(L, ctx(at(52)), 'R1', 'no signing key', BRIEF), /blocked already with that brief; to block it again, say what you tried since/);
  const again = blockReq(L, ctx(at(52)), 'R1', 'no signing key', { ...BRIEF, tried: 'asked for the key in the release channel' });
  assert.equal(again.again, true);
  assert.match(L.packages[0].log.at(-1).event, /R1 still blocked \(checked again; tried: asked for the key/);
  assert.equal(stopGate(L, ctx(at(53)), {}).action, 'allow');
  // resuming it is the other way out
  notePrompt(L, ctx(at(60)));
  transition(L, ctx(at(61)), 'R1', 'start');
  assert.equal(stopGate(L, ctx(at(62)), {}).action, 'block');
});

test('a block from before the brief still loads, shows and holds as it did', () => {
  const L = ledger();
  const r = L.packages[0].requirements[0];
  Object.assign(r, { state: 'blocked', reason: 'no signing key' }); // as an older wl wrote it: no `block`
  notePrompt(L, ctx(at(50)));
  const d = stopGate(L, ctx(at(51)), {});
  assert.equal(d.action, 'allow', 'with no time recorded there is nothing to end it from');
  assert.match(d.systemMessage, /blocked: WP-1\/R1 \(no signing key\)/);
  assert.match(statusText(L, S1, { now: at(52) }), /— blocked: no signing key · holds up R2\n/);
});

test('wl block through bin/wl takes --needs and --tried', () => {
  const repo = gitRepo();
  const env = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: '11111111-aaaa-4aaa-8aaa-000000000001', CLAUDE_PID: '999993' };
  const wl = (args) => runWl(args, { cwd: repo, env });
  wl(['add', 'Ship the build.', '--source', 'manual']);
  wl(['new', 'Ship', '--from', 'A-1']);
  wl(['req', 'WP-1', 'upload the build']);
  let r = wl(['block', 'R1', 'no signing key']);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--needs/);
  r = wl(['block', 'R1', 'no signing key', '--needs', BRIEF.needs, '--tried', BRIEF.tried]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^WP-1\/R1 blocked: no signing key; needs: the owner to add the App Store key to \.env\. It holds until the owner's next message/);
  const L = readLedger(ledgerPaths(resolveLedgerDir(repo, {})));
  assert.equal(L.packages[0].requirements[0].block.tried, BRIEF.tried);
});

test('a brief says something: no junk, no repeats', () => {
  const L = ledger();
  for (const [reason, brief, why] of [
    ['no signing key', { needs: '-', tried: '-' }, /--needs "-" says nothing/],
    ['no signing key', { needs: 'n/a', tried: 'a retry run' }, /--needs "n\/a" says nothing/],
    ['no signing key', { needs: BRIEF.needs, tried: '12345678' }, /--tried "12345678" says nothing/],
    ['--', BRIEF, /the reason "--" says nothing/],
    ['no signing key', { needs: 'No signing key!', tried: BRIEF.tried }, /--needs repeats the reason/],
    ['no signing key', { needs: BRIEF.needs, tried: 'The owner to add the App Store key to .env' }, /--needs and --tried say the same/],
  ]) assert.throws(() => blockReq(L, ctx(), 'R1', reason, brief), why);
  assert.equal(L.packages[0].requirements[0].state, 'open', 'nothing was recorded');
});

test('an answer to a question ends a block, as a typed message does', () => {
  const L = ledger();
  blockReq(L, ctx(), 'R1', 'no signing key', BRIEF);
  addAsk(L, ctx(at(10)), { text: 'Which key? → the new one', source: 'answer', at: at(10) });
  const d = stopGate(L, ctx(at(11)), {});
  assert.equal(d.action, 'block');
  assert.match(d.reason, /a block to check again \(the owner has answered since\): WP-1\/R1/);
});

test('several ended blocks are one line of the Stop, and wl status --json carries the brief', () => {
  const L = ledger();
  addReq(L, ctx(), 'WP-1', { text: 'sign the build' });
  blockReq(L, ctx(), 'R1', 'no signing key', BRIEF);
  blockReq(L, ctx(), 'R3', 'no provisioning profile', { needs: 'the owner to renew the profile', tried: 'the expired one, refused by Xcode' });
  notePrompt(L, ctx(at(50)));
  const d = stopGate(L, ctx(at(51)), {});
  const lines = d.reason.split('\n').filter((l) => /WP-1\/R1|WP-1\/R3/.test(l));
  assert.equal(lines.length, 1, d.reason);
  assert.match(lines[0], /^• 2 blocks to check again \(the owner has written since\): WP-1\/R1 needs "the owner to add the App Store key[^;]*; WP-1\/R3 needs "the owner to renew the profile"/);
  const json = statusJson(L, S1, {});
  assert.deepEqual(json.packages[0].requirements[0].block, { ...BRIEF, at: new Date(at(1)).toISOString() });
  assert.equal(json.packages[0].requirements[1].block, null);
});

test('ledger format 4 is written only when a block carries a brief; otherwise it stays 3, readable by an older wl', () => {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  update(p, (L) => {
    L.sessions[S1] = { pid: 101 };
    notePrompt(L, ctx(at(0)));
    addAsk(L, ctx(at(0)), { text: 'Ship the build.', source: 'prompt' });
    newPackage(L, ctx(), { title: 'Ship', from: ['A-1'] });
    addReq(L, ctx(), 'WP-1', { text: 'upload the build' });
  });
  assert.equal(readLedger(p).version, 3, 'no briefed block: format 3');
  update(p, (L) => { blockReq(L, ctx(), 'R1', 'no signing key', BRIEF); });
  assert.equal(readLedger(p).version, 4, 'a briefed block: format 4');
});

test('a short real reason is a reason, junk is not', () => {
  const L = ledger();
  assert.doesNotThrow(() => blockReq(L, ctx(), 'R1', 'no key', BRIEF));
  assert.throws(() => blockReq(ledger(), ctx(), 'R1', 'n/a', BRIEF), /the reason "n\/a" says nothing/);
});

test('blocking again is refused only when reason, --needs and --tried are all unchanged', () => {
  const L = ledger();
  blockReq(L, ctx(), 'R1', 'no signing key', BRIEF);
  notePrompt(L, ctx(at(50)));
  assert.throws(() => blockReq(L, ctx(at(52)), 'R1', 'no signing key', BRIEF), /blocked already with that brief/);
  assert.doesNotThrow(() => blockReq(L, ctx(at(52)), 'R1', 'the key expired', BRIEF), 'a new reason is new');
  assert.doesNotThrow(() => blockReq(L, ctx(at(53)), 'R1', 'the key expired', { ...BRIEF, needs: 'the owner to renew the key' }), 'a new --needs is new');
});

test('ended blocks with different causes each name theirs', () => {
  const L = ledger();
  addReq(L, ctx(), 'WP-1', { text: 'sign the build' });
  blockReq(L, ctx(), 'R1', 'no signing key', BRIEF);
  notePrompt(L, ctx(at(10)));
  blockReq(L, ctx(at(11)), 'R3', 'no provisioning profile', { needs: 'the owner to renew the profile', tried: 'the expired one, refused by Xcode' });
  addAsk(L, ctx(at(20)), { text: 'Which profile? → the new one', source: 'answer', at: at(20) });
  const d = stopGate(L, ctx(at(21)), {});
  const line = d.reason.split('\n').find((l) => /WP-1\/R1/.test(l));
  assert.match(line, /\(the causes differ\)/);
  assert.match(line, /WP-1\/R1 \(the owner has (written|answered) since\) needs/);
  assert.match(line, /WP-1\/R3 \(the owner has answered since\) needs/);
});
