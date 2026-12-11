// Tests for WP-2/R28 (Codex's round 10, P1): "Failed ignored-file enumeration still permits review credit.
// A valid 437 KB list expanded into enough pathspecs for Git spawning to fail with E2BIG. The ledger
// reported the enumeration failure, emitted a tree-only snapshot ID, accepted that ID in the recording
// validator, and treated the resulting manifest as covered." Now the pathspecs go to git in parts small
// enough for the OS, and where git can't list the files it ignores, no review can be recorded against the
// snapshot (the brief says so, wl verify refuses, saying why) and none covers the code at close.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, gitRepo, runWl, tmpDir } from './helpers.js';

const S = '28282828-aaaa-4aaa-8aaa-000000000028';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999928' };
const wl = (repo, ...args) => runWl(args, { cwd: repo, env: ENV });
function ok(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}
function write(repo, files) {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), content);
  }
}
/** A repository holding `files` and `list` (.wl-consequential), committed, then `ignored` written (files .gitignore leaves out). */
function repoWith(files, { list, ignored = {} }) {
  const repo = gitRepo('wl-r28-');
  write(repo, { '.wl-consequential': list, ...files });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  write(repo, ignored);
  return repo;
}
function finish(repo) {
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
}
const SNAPSHOT = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/;
const record = (run, id) => run('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id);
const SETTINGS = '.claude/settings.local.json';

test('R28 a large list does not break the listing of what git ignores: its pathspecs reach git without E2BIG, and a listed ignored file\'s change is seen', () => {
  const many = Array.from({ length: 20000 }, (_, i) => `lib/generated-${String(i).padStart(5, '0')}.js`).join('\n');
  const repo = repoWith({ '.gitignore': `${SETTINGS}\n`, 'lib/gate.js': 'gate 1\n' }, { list: `${many}\n`, ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  assert.ok(fs.statSync(path.join(repo, '.wl-consequential')).size > 400 * 1024, 'a list of over 400 KB');
  ok(wl(repo, 'new', 'Settings'));
  finish(repo);
  write(repo, { [SETTINGS]: '{"hooks":{},"disableAllHooks":true}\n' });
  const j = JSON.parse(ok(wl(repo, 'status', '--json')).stdout).packages[0];
  assert.equal(j.consequential_why.unknown, null, 'git listed what it ignores');
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, [SETTINGS]);
});

test('R28 where git can\'t list the files it ignores, no review can be recorded against the snapshot: the brief says so, wl verify refuses, and close finds no review covering the code', () => {
  const repo = repoWith({ 'lib/gate.js': 'gate 1\n' }, { list: 'lib/\n' });
  ok(wl(repo, 'new', 'Gate'));
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  finish(repo);
  // a review recorded while git lists what it ignores
  const run = (...args) => wl(repo, ...args);
  const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
  assert.ok(id);
  ok(record(run, id));
  // then a git that can't list the files it ignores (a shim fails git ls-files --ignored)
  const shim = tmpDir('wl-r28-shim-');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\nif [ "$1" = ls-files ]; then for a in "$@"; do if [ "$a" = --ignored ]; then echo "fatal: simulated failure" >&2; exit 128; fi; done; fi\nexec ${realGit} "$@"\n`, { mode: 0o755 });
  const broken = (...args) => runWl(args, { cwd: repo, env: { ...ENV, PATH: `${shim}${path.delimiter}${process.env.PATH}` } });
  const b = ok(broken('render', '--review', 'WP-1')).stdout;
  assert.match(b, /^- No review can be recorded against this snapshot: git couldn't list the files it ignores/m);
  let r = record(broken, id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /this snapshot can't be recorded: git couldn't list the files it ignores/);
  r = broken('close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /its independent review \([^)]+\) can't be matched to the code \(git couldn't list the files it ignores/);
  // with a git that lists them again, the review recorded before covers the code
  assert.equal(ok(run('close', 'WP-1')).code, 0);
});

// partial: a listed file git ignores whose bytes wl can't read was taken for one that isn't there
test('R28 a listed file git ignores that wl can\'t read leaves the snapshot partial too: wl can\'t tell what it holds, and wl verify refuses the snapshot, saying which file', { skip: process.getuid?.() === 0 && 'root reads any file' }, () => {
  const repo = repoWith({ '.gitignore': `${SETTINGS}\n`, 'lib/gate.js': 'gate 1\n' }, { list: 'lib/\n', ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Settings'));
  finish(repo);
  const run = (...args) => wl(repo, ...args);
  const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
  assert.ok(id);
  fs.chmodSync(path.join(repo, SETTINGS), 0o000);
  try {
    const j = JSON.parse(ok(run('status', '--json')).stdout).packages[0];
    assert.match(j.consequential_why.unknown ?? '', /wl can't read \.claude\/settings\.local\.json, which git ignores/);
    const r = record(run, id);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /this snapshot can't be recorded: wl can't read \.claude\/settings\.local\.json, which git ignores/);
  } finally {
    fs.chmodSync(path.join(repo, SETTINGS), 0o644);
  }
});

// Codex's round 11: git goes past a directory it can't open with a warning and exit status 0, so the files in
// it went unlisted, and the snapshot was recorded and credited; any warning on the listing leaves it incomplete
test('R28 a directory git can\'t open leaves the listing of what it ignores partial: git\'s warning is the reason, no review can be recorded, and close refuses; readable again, a review is recorded and covers the code', { skip: process.getuid?.() === 0 && 'root reads any directory' }, () => {
  const repo = repoWith({ '.gitignore': 'lib/cache/\n', 'lib/gate.js': 'gate 1\n' }, { list: 'lib/\n', ignored: { 'lib/cache/data.json': '{"a":1}\n' } });
  const cache = path.join(repo, 'lib', 'cache');
  fs.chmodSync(cache, 0o000);
  try {
    ok(wl(repo, 'new', 'Gate'));
    // the change, committed: the snapshot is HEAD's tree, so its id is known without a brief
    write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
    git(repo, 'add', 'lib/gate.js');
    git(repo, 'commit', '-q', '-m', 'the change');
    finish(repo);
    const run = (...args) => wl(repo, ...args);
    const warned = /git couldn't list the files it ignores \(warning: could not open directory 'lib\/cache\/'/;
    assert.match(JSON.parse(ok(run('status', '--json')).stdout).packages[0].consequential_why.unknown ?? '', warned);
    const brief = ok(run('render', '--review', 'WP-1')).stdout;
    assert.match(brief, /^- No review can be recorded against this snapshot: git couldn't list the files it ignores \(warning: could not open directory/m);
    assert.doesNotMatch(brief, /Name the snapshot you reviewed/);
    const r = record(run, git(repo, 'rev-parse', 'HEAD^{tree}'));
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /this snapshot can't be recorded: git couldn't list the files it ignores \(warning: could not open directory/);
    const c = run('close', 'WP-1');
    assert.equal(c.code, 1, c.stdout);
    assert.match(c.stdout, warned);
    // readable again, the listing is whole: a review of the snapshot then is recorded and covers the code
    fs.chmodSync(cache, 0o755);
    const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
    assert.ok(id);
    ok(record(run, id));
    ok(run('close', 'WP-1'));
  } finally {
    fs.chmodSync(cache, 0o755);
  }
});
