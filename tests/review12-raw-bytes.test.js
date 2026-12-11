// Tests for WP-2/R27 (Codex's round 9, P1): "The brief and recording can bind to different raw bytes."
// With core.autocrlf=true, git stores the LF and CRLF versions of bin/wl as one blob ("git hash-object
// --stdin --path=bin/wl returned the same hash for LF and CRLF shebangs"), so the snapshot a review brief
// named, a tree, could not tell them apart: an id from before a CRLF rewrite was accepted, and recording
// then credited the rewritten bytes as reviewed. Now, wherever a byte conversion applies, the snapshot id
// carries a hash of the listed files' bytes on disk, so the brief and the record bind to the same bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, gitRepo, runWl } from './helpers.js';
import { gitTree } from '../lib/evidence.js';

const S = '27272727-aaaa-4aaa-8aaa-000000000027';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999927' };
const wl = (repo, ...args) => runWl(args, { cwd: repo, env: ENV });
function ok(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}
const write = (repo, f, content) => fs.writeFileSync(path.join(repo, f), content);
const LF = '#!/usr/bin/env node\nmain(2)\n';
const CRLF = '#!/usr/bin/env node\r\nmain(2)\r\n';

/** A repository with bin/wl (in the built-in set) committed with LF, core.autocrlf=true, and a package whose only change is bin/wl, done but for its review. */
function gateRepo() {
  const repo = gitRepo('wl-r27-');
  fs.mkdirSync(path.join(repo, 'bin'));
  write(repo, 'bin/wl', '#!/usr/bin/env node\nmain()\n');
  write(repo, '.wl-consequential', 'lib/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'config', 'core.autocrlf', 'true');
  ok(wl(repo, 'new', 'Entry point'));
  write(repo, 'bin/wl', LF);
  ok(wl(repo, 'req', 'WP-1', 'the entry point'));
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  return repo;
}
/** The brief, and the snapshot it asks the verdict to name. */
function brief(repo) {
  const b = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  const id = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/.exec(b)?.[1];
  assert.ok(id, `the brief names the snapshot under review:\n${b}`);
  return { b, id };
}
const record = (repo, id) => wl(repo, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id);
const reviews = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].evidence.filter((e) => e.how === 'independent');

test('R27 under core.autocrlf, a CRLF rewrite of bin/wl that keeps git\'s blob changes the snapshot: the earlier brief\'s id is refused at recording, and a new brief\'s is recorded', () => {
  const repo = gateRepo();
  const before = brief(repo);
  assert.match(before.id, /\+[0-9a-f]{24}$/, "the snapshot carries a hash of the listed files' bytes on disk");
  const tree = gitTree(repo).tree;
  // the same text with CRLF: one blob to git, as Codex saw with git hash-object --stdin --path=bin/wl
  const hash = (text) => spawnSync('git', ['hash-object', '--stdin', '--path=bin/wl'], { cwd: repo, input: text, encoding: 'utf8' }).stdout.trim();
  assert.equal(hash(CRLF), hash(LF));
  write(repo, 'bin/wl', CRLF);
  assert.equal(gitTree(repo).tree, tree, "git's tree doesn't show the change");
  const r = record(repo, before.id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /the bytes on disk of a listed file changed since the brief, in a way git's tree doesn't show \(core\.autocrlf=true\): it covers [^;]*bin\/wl/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
  // a brief of the code as it is now names other bytes, and the review is recorded against them
  const after = brief(repo);
  assert.notEqual(after.id, before.id);
  ok(record(repo, after.id));
  assert.equal(ok(wl(repo, 'close', 'WP-1')).code, 0);
});

test('R27 the brief says its snapshot covers the listed files\' bytes on disk where a byte conversion applies, and names the setting', () => {
  const repo = gateRepo();
  const { b } = brief(repo);
  assert.match(b, /^- A byte conversion applies here \(core\.autocrlf=true\), so the snapshot also covers the listed files' bytes on disk\.$/m);
});
