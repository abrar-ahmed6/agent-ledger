// Tests first for WP-2/R22: the snapshot's temporary index (lib/evidence.js diskTree) is a copy of
// the real index, and the copy's newer mtime switches off git's same-second ("racily clean") check.
// A file rewritten at the same size, in the same second as the index was last written, then keeps
// its old content in the snapshot, while git status (which reads the real index) shows the change.
// The R10 builder saw it in 4 of 30 rounds against the clock; here the mtimes are set, so it is
// deterministic. Git trusts an entry whose cached stat (mtime, size, inode, and ctime unless
// core.trustCtime is off) still matches the file; ctime can't be set, so each repo turns it off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as evidence from '../lib/evidence.js';
import { git, gitRepo, runWl } from './helpers.js';

const S = 'sess-wp2-r22';
const second = (file) => Math.floor(fs.statSync(file).mtimeMs / 1000);
/** git status --porcelain as a reader of the real index sees it, without refreshing that index. */
const statusOf = (repo) => spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).stdout.trim();

/**
 * A repo whose a.txt ("m 1") and index were both last written in the whole second T, an hour ago:
 * its index entry is racily clean. rewrite() then writes "m 2" (the same size) into it in that
 * same second, so the entry's cached stat still matches and only the same-second check catches it.
 */
function racyRepo() {
  const repo = gitRepo();
  for (const [k, v] of [['core.trustctime', 'false'], ['core.checkStat', 'default'], ['core.fsmonitor', 'false']]) git(repo, 'config', k, v);
  const T = Math.floor(Date.now() / 1000) - 3600;
  const file = path.join(repo, 'a.txt');
  const index = path.join(repo, '.git', 'index');
  fs.writeFileSync(file, 'm 1\n');
  fs.utimesSync(file, T, T);
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'a');
  fs.utimesSync(index, T, T);
  const rewrite = () => { fs.writeFileSync(file, 'm 2\n'); fs.utimesSync(file, T, T); };
  return { repo, T, index, rewrite };
}

test('WP-2/R22 a file rewritten at the same size, in the second the index was last written, is snapshotted as it is on disk, as git status shows it', () => {
  const { repo, T, index, rewrite } = racyRepo();
  rewrite();
  assert.equal(statusOf(repo), 'M a.txt', 'git status, through the real index, sees the change');
  const snap = evidence.snapshot(repo, { commit: false });
  assert.equal(snap.error, undefined, snap.error);
  assert.equal(snap.dirty, true);
  assert.equal(git(repo, 'cat-file', '-p', `${snap.tree}:a.txt`), 'm 2', 'the snapshot holds a.txt as it is on disk, not the index\'s copy');
  assert.notEqual(snap.tree, git(repo, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(second(index), T, 'the real index is left as it was');
  assert.equal(statusOf(repo), 'M a.txt');
});

test('WP-2/R22 wl close refuses, and wl verify fails, on that rewrite: the check ran on the old content', () => {
  const { repo, T, index, rewrite } = racyRepo();
  const wl = (...args) => runWl(args, { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: S } });
  assert.equal(wl('new', 'Racy rewrite').code, 0);
  assert.equal(wl('req', 'WP-1', 'a.txt says m 1', '--check', "grep -qx 'm 1' a.txt").code, 0);
  const v1 = wl('verify', 'R1', '--run');
  assert.equal(v1.code, 0, `${v1.stdout}${v1.stderr}`);
  assert.equal(second(index), T, 'wl left the real index as it was, so its entry for a.txt is still racily clean');
  rewrite();
  assert.equal(statusOf(repo), 'M a.txt');
  const close = wl('close', 'WP-1');
  assert.equal(close.code, 1, `closed on a file its check now fails:\n${close.stdout}`);
  assert.match(close.stdout, /R1: stale/);
  const v2 = wl('verify', 'R1', '--run');
  assert.equal(v2.code, 1, `the check passed on the index's copy of a.txt, not the file:\n${v2.stdout}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].requirements[0].evidence.at(-1).run.exit, 1);
});
