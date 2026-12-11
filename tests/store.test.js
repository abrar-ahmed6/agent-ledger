import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpDir, gitRepo, git, ROOT } from './helpers.js';
import {
  resolveLedgerDir, ledgerPaths, update, readLedger, appendError, WlError,
} from '../lib/store.js';

test('resolution from a worktree reaches the main repo common dir', () => {
  const repo = gitRepo();
  const wt = path.join(path.dirname(repo), path.basename(repo) + '-wt');
  git(repo, 'worktree', 'add', '-q', wt, '-b', 'side');
  try {
    const fromMain = resolveLedgerDir(repo, {});
    const fromWt = resolveLedgerDir(wt, {});
    const sub = path.join(wt, 'deep', 'er');
    fs.mkdirSync(sub, { recursive: true });
    const fromSub = resolveLedgerDir(sub, {});
    const expected = path.join(fs.realpathSync(path.join(repo, '.git')), 'agent-ledger');
    assert.equal(fs.realpathSync(path.dirname(fromMain)) + '/agent-ledger', expected);
    assert.equal(fromWt, fromMain);
    assert.equal(fromSub, fromMain);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('outside git the ledger is <cwd>/.agent-ledger, found again from a subdirectory', () => {
  const d = tmpDir();
  assert.equal(resolveLedgerDir(d, {}), path.join(d, '.agent-ledger'));
  update(ledgerPaths(resolveLedgerDir(d, {})), (L) => { L.project = d; });
  const sub = path.join(d, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(resolveLedgerDir(sub, {}), path.join(d, '.agent-ledger'));
});

test('WL_LEDGER_DIR override: absolute, or relative found by walking up', () => {
  const d = tmpDir();
  assert.equal(resolveLedgerDir(d, { WL_LEDGER_DIR: '/x/y' }), '/x/y');
  assert.equal(resolveLedgerDir(d, { WL_LEDGER_DIR: '.wl-eval' }), path.join(d, '.wl-eval'));
  fs.mkdirSync(path.join(d, '.wl-eval'));
  fs.mkdirSync(path.join(d, 'sub'));
  assert.equal(resolveLedgerDir(path.join(d, 'sub'), { WL_LEDGER_DIR: '.wl-eval' }), path.join(d, '.wl-eval'));
  assert.equal(resolveLedgerDir(d, { EVAL_WL_LEDGER_DIR: '/y/z' }), '/y/z', 'the claude plugin eval alias');
});

test('update writes atomically, bumps rev, keeps 20 backups', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  for (let i = 0; i < 25; i++) update(p, (L) => { L.asks.push({ id: `A-${i + 1}` }); });
  const L = readLedger(p);
  assert.equal(L.rev, 25);
  assert.equal(L.asks.length, 25);
  const backups = fs.readdirSync(p.backups).filter((f) => f.endsWith('.json'));
  assert.equal(backups.length, 20);
  // review round 2: every commit publishes its own revision file (the compare-and-swap point,
  // and the verified copy the tamper check compares with), so the newest is the current
  // version, in a file of its own: an edit of ledger.json in place never reaches it
  const newest = backups.sort().at(-1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.backups, newest), 'utf8')).rev, 25);
  assert.notEqual(fs.statSync(path.join(p.backups, newest)).ino, fs.statSync(p.file).ino);
  assert.equal((fs.statSync(p.file).mode & 0o777), 0o600);
  assert.deepEqual(fs.readdirSync(p.dir).filter((f) => f.endsWith('.tmp')), []);
});

test('8 parallel child processes each add 25 asks: exactly 200', async () => {
  const dir = path.join(tmpDir(), 'agent-ledger');
  const script = `
    import { ledgerPaths, update } from ${JSON.stringify(path.join(ROOT, 'lib', 'store.js'))};
    const p = ledgerPaths(process.argv[1]);
    for (let i = 0; i < 25; i++) {
      update(p, (L) => { L.seq.ask += 1; L.asks.push({ id: 'A-' + L.seq.ask, w: process.argv[2] }); });
    }`;
  const runs = Array.from({ length: 8 }, (_, w) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script, dir, String(w)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (b) => { err += b; });
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${w} exit ${code}: ${err}`))));
  }));
  await Promise.all(runs);
  const L = readLedger(ledgerPaths(dir));
  assert.equal(L.asks.length, 200);
  assert.equal(L.seq.ask, 200);
  assert.equal(new Set(L.asks.map((a) => a.id)).size, 200);
  assert.equal(L.rev, 200);
});

test('a stale lock is broken; a fresh one is respected', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  fs.mkdirSync(p.lock, { recursive: true });
  fs.writeFileSync(path.join(p.lock, 'owner'), 'dead-writer');
  const old = (Date.now() - 20000) / 1000;
  fs.utimesSync(p.lock, old, old);
  update(p, (L) => { L.project = 'after-stale'; });
  assert.equal(readLedger(p).project, 'after-stale');
  assert.equal(fs.existsSync(p.lock), false, 'lock released');
  assert.match(fs.readFileSync(p.errors, 'utf8'), /broke a stale lock/);

  fs.mkdirSync(p.lock);
  fs.writeFileSync(path.join(p.lock, 'owner'), 'live-writer');
  assert.throws(() => update(p, (L) => { L.project = 'x'; }, { waitMs: 150 }), WlError);
  assert.equal(readLedger(p).project, 'after-stale');
  fs.rmSync(p.lock, { recursive: true });
});

test('a suspended writer that sees rev changed retries and keeps both updates', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  update(p, (L) => { L.asks.push({ id: 'A-1' }); });
  let calls = 0;
  update(p, (L) => {
    calls += 1;
    L.asks.push({ id: `mine-${calls}` });
  }, {
    // Simulate another writer that broke our lock while we were asleep and
    // committed in between our read and our commit (first attempt only).
    beforeCommit: (attempt) => {
      if (attempt > 0) return;
      const other = readLedger(p);
      other.asks.push({ id: 'theirs' });
      other.rev += 1;
      const tmp = p.file + '.other.tmp';
      fs.writeFileSync(tmp, JSON.stringify(other));
      fs.renameSync(tmp, p.file);
    },
  });
  const L = readLedger(p);
  assert.equal(calls, 2, 'fn re-applied on fresh data');
  assert.deepEqual(L.asks.map((a) => a.id), ['A-1', 'theirs', 'mine-2']);
  assert.equal(L.rev, 3);
});

test('a corrupt ledger is reported, not silently replaced', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  update(p, (L) => { L.project = 'ok'; });
  fs.writeFileSync(p.file, '{ not json');
  assert.throws(() => readLedger(p), /not valid JSON/);
  assert.throws(() => update(p, () => {}), /not valid JSON/);
  assert.equal(fs.readFileSync(p.file, 'utf8'), '{ not json');
});

test('errors.log masks secrets and rotates at 1 MB', () => {
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  appendError(p, 'test', new Error('failed with token=abc123secret'));
  const log = fs.readFileSync(p.errors, 'utf8');
  assert.match(log, /\[test\]/);
  assert.doesNotMatch(log, /abc123secret/);
  // each message is capped at 20k by mask(), so 60 of them pass 1 MB
  const big = 'x'.repeat(1024 * 64);
  for (let i = 0; i < 60; i++) appendError(p, 'fill', big);
  assert.ok(fs.existsSync(p.errors + '.1'), 'rotated');
  assert.ok(fs.statSync(p.errors).size < 1024 * 1024);
  assert.ok(fs.statSync(p.errors + '.1').size < 1024 * 1024 + 25000);
});
