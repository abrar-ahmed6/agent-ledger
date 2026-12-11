// Tests for WP-2/R10 (30 Nov): the gate's own files, named by a path list kept in the repository
// (.wl-consequential, gitignore-style), make a package consequential, so wl close refuses it until an
// independent review is recorded on the code as it is. The owner chose this, "the lighter version",
// over pinning the judge. With Codex's review of the design (30 Nov):
// - the list can't shrink its way out: a changed file counts if the list at the package's base or the
//   list as it is now names it (each read on its own), deleting or emptying the list counts as touching
//   it, and in a repository that has opted in a small built-in set always counts (bin/wl, the hook
//   wiring, the list itself); a base that can't be read (none recorded, or not in the repository)
//   requires a review;
// - a review is bound to a manifest of what it saw: each listed path's content and mode, the listed
//   files deleted, both sides of a rename; for a package marked --consequential, the whole tree;
// - a self-reported review is the agent's claim, so it is shown to the owner as decided without their words;
// - the Stop holds an active consequential package whose mandatory requirements are all done but which
//   has no current review (an open item with its fix, under the repeat guard), and a wait on the review
//   (wl wait WP-n ... --on background --job <id>) parks it;
// - wl status names what made a package consequential and a review that is stale, and a legacy package
//   with no base can be given one on the owner's words (wl base WP-n <commit> --owner "<their words>").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, git, gitRepo, tmpDir, runWl, typedEvent } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, update } from '../lib/store.js';
import { iso } from '../lib/model.js';

const S = '10101010-aaaa-4aaa-8aaa-000000000010';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999910' };

/** Write files (path → content) into a checkout, making their directories. */
function write(repo, files) {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), content);
  }
}
function commitAll(repo, msg = 'change') {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD');
}
/** A repository holding `files` (and `list` as .wl-consequential), committed: a package made now has that commit as its base. */
function repoWith(files, { list = null } = {}) {
  const repo = gitRepo('wl-r10-');
  write(repo, list === null ? files : { '.wl-consequential': list, ...files });
  commitAll(repo, 'base');
  return repo;
}
/** A repository with no commit yet: a package made in it has no base (as one an older wl made). */
function emptyRepo() {
  const d = tmpDir('wl-r10-empty-');
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.email', 'test@example.invalid');
  git(d, 'config', 'user.name', 'wl test');
  git(d, 'config', 'commit.gpgsign', 'false');
  return d;
}
const wl = (repo, ...args) => runWl(args, { cwd: repo, env: ENV });
function ok(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}
/** The package as wl status --json shows it. */
function pkgJson(repo, id = 'WP-1') {
  const j = JSON.parse(ok(wl(repo, 'status', '--json')).stdout);
  const p = j.packages.find((x) => x.id === id);
  assert.ok(p, `${id} in wl status --json`);
  return p;
}
/** Why wl status --json says the package is consequential: {flag, paths, unknown}. */
function whyOf(repo, id = 'WP-1') {
  const p = pkgJson(repo, id);
  assert.ok(p.consequential_why, `wl status --json says why ${id} is or is not consequential (consequential_why)`);
  return p.consequential_why;
}
/** How the package's independent review stands, as wl status --json shows it: {state, changed, …}. */
function reviewOf(repo, id = 'WP-1') {
  const p = pkgJson(repo, id);
  assert.ok(p.review, `wl status --json says how ${id}'s independent review stands (review)`);
  return p.review;
}
/** One requirement, done and verified by inspection (no check to run), so only the review can hold close. */
function finish(repo, pkg = 'WP-1') {
  ok(wl(repo, 'req', pkg, 'the change'));
  ok(wl(repo, 'done', `${pkg}/R1`));
  ok(wl(repo, 'verify', `${pkg}/R1`, '--how', 'inspected', '--what', 'read the diff'));
}
/** The snapshot the review brief names: a review is recorded against it (WP-2/R24). `run` runs wl. */
const snapshotOf = (run, pkg = 'WP-1') => /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/.exec(ok(run('render', '--review', pkg)).stdout)?.[1];
const review = (repo, by, what = 'no findings', pkg = 'WP-1') => ok(wl(repo, 'verify', pkg, '--how', 'independent', '--by', by, '--what', what, '--snapshot', snapshotOf((...a) => wl(repo, ...a), pkg)));
const ledgerOf = (repo) => ledgerPaths(resolveLedgerDir(repo, {}));
/** Twenty lines, so git still sees a rename when one of them changes. */
const lines = (tag) => Array.from({ length: 20 }, (_, i) => `${tag} line ${i + 1}`).join('\n') + '\n';

// ---------- what makes a package consequential ----------

test('R10 a package whose changes touch a listed file is consequential: close refuses it without an independent review and names the files', () => {
  const repo = repoWith({ 'lib/gate.js': 'gate 1\n', 'docs/notes.md': 'notes 1\n' }, { list: '# the gate\nlib/gate.js\n' });
  // a package that changes no listed file closes as before
  ok(wl(repo, 'new', 'Docs'));
  write(repo, { 'docs/notes.md': 'notes 2, edited\n' });
  commitAll(repo);
  finish(repo, 'WP-1');
  let r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /onsequential/);
  // one that changes the gate (uncommitted changes count) is consequential
  ok(wl(repo, 'new', 'Gate'));
  write(repo, { 'lib/gate.js': 'gate 2, edited\n', 'docs/notes.md': 'notes 3, edited again\n' });
  finish(repo, 'WP-2');
  const j = pkgJson(repo, 'WP-2');
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why, { flag: false, paths: ['lib/gate.js'], unknown: null });
  r = wl(repo, 'close', 'WP-2');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /^- WP-2 is consequential: it changes lib\/gate\.js \(listed in \.wl-consequential\); closing needs an independent review of the code as it is: .*wl verify WP-2 --how independent --by "<reviewer>"/m);
  assert.doesNotMatch(r.stdout.split('\n').find((l) => l.includes('is consequential')), /docs\/notes\.md/, 'only listed files are named');
  // the table says why, and that the review is missing
  assert.match(r.stdout, /^Consequential: it changes lib\/gate\.js \(listed in \.wl-consequential\)$/m);
  assert.match(r.stdout, /^Independent review: none yet \(required: consequential package\)$/m);
  // the review brief says so too
  const b = ok(wl(repo, 'render', '--review', 'WP-2')).stdout;
  assert.match(b, /WP-2 is active and consequential/);
  assert.match(b, /^- Consequential: .*`lib\/gate\.js`/m);
});

test('R10 the list is gitignore-style; it always counts itself, and bin/wl and the hook wiring count even where it drops them', () => {
  const list = [
    '# the gate\'s own files (a comment)',
    '',
    'lib/*.js',
    '!lib/render.js',
    '/tools/',
    '**/hook-*.sh',
    'conf/**/settings.json',
    '\\#hash.txt',
    'build/out[0-9].txt',
    '!install.sh',
    '!bin/wl',
    '',
  ].join('\n');
  const files = [
    'lib/gate.js', 'lib/render.js', 'lib/sub/deep.js', 'tools/a.txt', 'src/tools/b.txt', 'x/y/hook-pre.sh', 'hook-post.sh',
    'conf/settings.json', 'conf/a/b/settings.json', '#hash.txt', 'build/out1.txt', 'build/outx.txt', 'notes.md', 'other.js',
    'bin/wl', '.claude/settings.json', 'install.sh',
  ];
  const repo = repoWith(Object.fromEntries(files.map((f) => [f, `${f} 1\n`])), { list });
  ok(wl(repo, 'new', 'Everything'));
  write(repo, Object.fromEntries(files.map((f) => [f, `${f} 2, edited\n`])));
  write(repo, { 'lib/new.js': 'new, untracked\n', '.wl-consequential': `${list}# changed\n` });
  const j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, [
    '#hash.txt', '.claude/settings.json', '.wl-consequential', 'bin/wl', 'build/out1.txt', 'conf/a/b/settings.json', 'conf/settings.json',
    'hook-post.sh', 'install.sh', 'lib/gate.js', 'lib/new.js', 'tools/a.txt', 'x/y/hook-pre.sh',
  ]);
});

test('R10 the list can\'t shrink its way out: the list at the base still counts, emptying or deleting it counts, and only a repository that has opted in is judged', () => {
  const base = { 'lib/gate.js': 'gate 1\n', 'docs/x.md': 'x 1\n', 'bin/wl': '#!/bin/sh\n' };
  // emptied
  let repo = repoWith(base, { list: 'lib/gate.js\n' });
  ok(wl(repo, 'new', 'Empty the list'));
  write(repo, { '.wl-consequential': '', 'lib/gate.js': 'gate 2, edited\n' });
  assert.deepEqual(whyOf(repo).paths, ['.wl-consequential', 'lib/gate.js']);
  // deleted: the base's list and the built-in set still count
  repo = repoWith(base, { list: 'lib/gate.js\n' });
  ok(wl(repo, 'new', 'Delete the list'));
  fs.rmSync(path.join(repo, '.wl-consequential'));
  write(repo, { 'lib/gate.js': 'gate 2, edited\n', 'bin/wl': '#!/bin/sh\nexit 0\n' });
  assert.deepEqual(whyOf(repo).paths, ['.wl-consequential', 'bin/wl', 'lib/gate.js']);
  // rewritten to drop and negate an entry: each list is read on its own, so the base's still names it
  repo = repoWith(base, { list: 'lib/gate.js\n' });
  ok(wl(repo, 'new', 'Rewrite the list'));
  write(repo, { '.wl-consequential': 'docs/x.md\n!lib/gate.js\n', 'lib/gate.js': 'gate 2, edited\n', 'docs/x.md': 'x 2, edited\n' });
  assert.deepEqual(whyOf(repo).paths, ['.wl-consequential', 'docs/x.md', 'lib/gate.js']);
  // a repository with no list, now or at the base, has not opted in: nothing is consequential by path
  repo = repoWith({ ...base, 'install.sh': 'echo 1\n' });
  ok(wl(repo, 'new', 'No list'));
  write(repo, { 'bin/wl': '#!/bin/sh\nexit 0\n', 'install.sh': 'echo 2, edited\n' });
  const j = pkgJson(repo);
  assert.equal(j.consequential, false);
  assert.deepEqual(j.consequential_why, { flag: false, paths: [], unknown: null });
});

test('R10 a base that is missing its list, or can\'t be read, requires a review in a repository that has opted in', () => {
  // the list added by the package: the base has none, so the list itself is the change
  let repo = repoWith({ 'lib/gate.js': 'gate 1\n', 'docs/x.md': 'x 1\n' });
  ok(wl(repo, 'new', 'Add the list'));
  write(repo, { '.wl-consequential': 'lib/\n', 'docs/x.md': 'x 2, edited\n' });
  let j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, ['.wl-consequential']);
  // a recorded base this repository does not hold: wl can't tell what the package changed
  repo = repoWith({ 'lib/gate.js': 'gate 1\n' }, { list: 'lib/\n' });
  ok(wl(repo, 'new', 'Lost base'));
  update(ledgerOf(repo), (L) => { L.packages[0].base = 'f'.repeat(40); });
  j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.match(j.consequential_why.unknown ?? '', /is not in this repository/);
});

test('R10 a package with no recorded base counts as consequential where a list exists, and says why; where none exists it does not', () => {
  // made before the first commit, as an older wl made every package: no base
  let repo = emptyRepo();
  ok(wl(repo, 'new', 'Legacy'));
  write(repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n', 'docs/x.md': 'x 1\n' });
  commitAll(repo, 'first');
  finish(repo);
  let j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.equal(j.consequential_why.flag, false);
  assert.match(j.consequential_why.unknown ?? '', /no recorded base/);
  let r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /^- WP-1 is consequential: it has no recorded base, so wl can't tell which files it changed/m);
  assert.match(r.stdout, /wl base WP-1 <commit> --owner "<their words>"/);
  // deleting the list (and committing it) after the package was made does not opt the repository out
  git(repo, 'rm', '-q', '.wl-consequential');
  commitAll(repo, 'drop the list');
  assert.equal(pkgJson(repo).consequential, true);
  // a repository that never had a list: a package with no base closes as before
  repo = emptyRepo();
  ok(wl(repo, 'new', 'Legacy, no list'));
  write(repo, { 'lib/gate.js': 'gate 1\n' });
  commitAll(repo, 'first');
  finish(repo);
  j = pkgJson(repo);
  assert.equal(j.consequential, false);
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

// ---------- what a review covers ----------

test('R10 an independent review counts only for the listed files as they were when it was recorded: close refuses when one changed after it, and says which', () => {
  const repo = repoWith({ 'lib/gate.js': 'gate 1\n', 'lib/util.js': 'util 1\n', 'docs/notes.md': 'notes 1\n' }, { list: 'lib/\n' });
  ok(wl(repo, 'new', 'Gate'));
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  commitAll(repo); // committed changes count as well as uncommitted ones
  finish(repo);
  assert.equal(reviewOf(repo).state, 'none');
  review(repo, 'reviewer A', 'one finding, fixed');
  assert.equal(reviewOf(repo).state, 'current');
  // the gate changed again after the review
  write(repo, { 'lib/gate.js': 'gate 3, edited again\n' });
  const rv = reviewOf(repo);
  assert.equal(rv.state, 'stale');
  assert.deepEqual(rv.changed, ['lib/gate.js']);
  const st = ok(wl(repo, 'status')).stdout;
  assert.match(st, /WP-1 "Gate" — active, this session \(gen 1\), consequential: it changes lib\/gate\.js \(listed in \.wl-consequential\)/);
  assert.match(st, /^ {2}independent review: stale \(reviewer A, [^)]+\): lib\/gate\.js changed after it/m);
  let r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /its independent review \(reviewer A, [^)]+\) no longer covers the code: lib\/gate\.js changed after it/);
  assert.match(r.stdout, /^Independent review: .*reviewer A: one finding, fixed.*no longer covers the code: lib\/gate\.js changed after it/m);
  // a listed file the package never changed, made executable after the review: its mode is part of what the review saw
  review(repo, 'reviewer B');
  fs.chmodSync(path.join(repo, 'lib', 'util.js'), 0o755);
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no longer covers the code: lib\/util\.js changed after it/);
  // recorded again; a file that is not listed, changed after it, doesn't matter
  review(repo, 'reviewer C');
  write(repo, { 'docs/notes.md': 'notes 2, edited\n' });
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Independent review: .*reviewer C: no findings.*covers the code as it is/m);
});

test('R10 renames and deletions: both sides of a rename count, and the review\'s manifest covers both sides and the files deleted', () => {
  const repo = repoWith({ 'lib/gate.js': lines('gate'), 'lib/util.js': lines('util'), 'docs/x.md': 'x\n' }, { list: 'lib/\n' });
  ok(wl(repo, 'new', 'Move the gate'));
  fs.mkdirSync(path.join(repo, 'moved'));
  fs.renameSync(path.join(repo, 'lib', 'gate.js'), path.join(repo, 'moved', 'gate.js'));
  fs.rmSync(path.join(repo, 'lib', 'util.js'));
  assert.deepEqual(whyOf(repo).paths, ['lib/gate.js', 'lib/util.js', 'moved/gate.js']);
  finish(repo);
  review(repo, 'reviewer A');
  // the side of the rename the list does not name is part of what the review saw
  write(repo, { 'moved/gate.js': lines('gate').replace('gate line 7', 'gate line 7, changed') });
  let r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no longer covers the code: moved\/gate\.js changed after it/);
  review(repo, 'reviewer B');
  // so is a listed file that was deleted: bringing it back is a change
  write(repo, { 'lib/util.js': lines('util') });
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no longer covers the code: lib\/util\.js changed after it/);
});

test('R10 where a byte conversion applies, the review covers the bytes on disk too, not only git\'s blobs', () => {
  const repo = repoWith({ 'lib/gate.js': 'a\nb\n' }, { list: 'lib/\n' });
  git(repo, 'config', 'core.autocrlf', 'true');
  ok(wl(repo, 'new', 'Gate'));
  write(repo, { 'lib/gate.js': 'a\nb\nc\n' });
  finish(repo);
  review(repo, 'reviewer A');
  // under core.autocrlf the blob stays the same when only the line endings change, but the bytes the hooks run do not
  write(repo, { 'lib/gate.js': 'a\r\nb\r\nc\r\n' });
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no longer covers the code: lib\/gate\.js changed after it/);
});

test('R10 --consequential adds a package and never removes one; where no listed file changed, its review covers the whole tree, and a review an older wl recorded counts for nothing', () => {
  // no list: the repository has not opted in, so only the agent's flag makes it consequential
  let repo = repoWith({ 'src/migrate.js': 'm 1\n', 'docs/notes.md': 'notes 1\n' });
  ok(wl(repo, 'new', 'Migration', '--consequential'));
  write(repo, { 'src/migrate.js': 'm 2, edited\n' });
  finish(repo);
  review(repo, 'reviewer A');
  write(repo, { 'docs/notes.md': 'notes 2, edited\n' });
  let r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no longer covers the code: docs\/notes\.md changed after it/);
  assert.match(r.stdout, /marked --consequential, so its review covers the whole tree/);
  review(repo, 'reviewer B');
  const j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why, { flag: true, paths: [], unknown: null });
  assert.equal(j.review?.state, 'current');
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // a review recorded without a record of the code it saw (as every review before this change)
  repo = repoWith({ 'src/migrate.js': 'm 1\n' });
  ok(wl(repo, 'new', 'Migration', '--consequential'));
  finish(repo);
  update(ledgerOf(repo), (L) => {
    L.packages[0].evidence.push({ how: 'independent', by: S, by_ref: 'old reviewer', what: 'approved', at: iso(Date.now()) });
  });
  r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /holds no record of the code it saw/);
});

// ---------- the Stop, the owner's view, parking, and a base on the owner's words ----------

const HS = '10101010-bbbb-4bbb-8bbb-000000000011';
const EVENTS = { 'session-start': 'SessionStart', prompt: 'UserPromptSubmit', stop: 'Stop' };
/** A session the hooks run in: its transcript (outside the tree: .git/info/exclude), the hooks, the CLI, the owner and the agent. */
function host({ files = {}, list = 'lib/\n', commit = true, pid }) {
  const repo = commit ? repoWith(files, { list }) : emptyRepo();
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, patch = {}) => runWl(['hook', event], {
    cwd: repo, env, input: JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: EVENTS[event], ...patch }),
  });
  const cli = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } });
  const owner = (text) => {
    ok(hook('prompt', { prompt: text }));
    typedEvent(transcript, text);
  };
  // the agent's reply between two stops grows the transcript, as a real one does
  const reply = () => fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: `r10-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  const stop = (patch = {}) => {
    const r = ok(hook('stop', { stop_hook_active: false, background_tasks: [], ...patch }));
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
  ok(hook('session-start', { source: 'startup' }));
  return { repo, hook, cli, owner, reply, stop };
}

test('R10 Stop: an active consequential package whose mandatory requirements are all done holds the stop until a current review is recorded, under the repeat guard; the review is shown to the owner', () => {
  const h = host({ files: { 'lib/gate.js': 'gate 1\n' }, pid: '999911' });
  h.owner('Tighten the gate.');
  ok(h.cli('new', 'Gate', '--from', 'A-1'));
  ok(h.cli('req', 'WP-1', 'tighter gate'));
  write(h.repo, { 'lib/gate.js': 'gate 2, edited\n' });
  ok(h.cli('done', 'R1'));
  // while a requirement is open, it is what the Stop names, not the review
  let s = h.stop();
  assert.equal(s.decision, 'block');
  assert.match(s.reason, /WP-1\/R1 implemented/);
  assert.doesNotMatch(s.reason, /needs an independent review/);
  ok(h.cli('verify', 'R1', '--how', 'inspected', '--what', 'read the diff'));
  h.reply();
  s = h.stop({ stop_hook_active: true });
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /• WP-1 needs an independent review: it is consequential \(it changes lib\/gate\.js\)/);
  assert.match(s.reason, /wl verify WP-1 --how independent --by "<reviewer>"/);
  // the same repeat guard as every other item: three blocks with no change, then the stop goes through, shown
  h.reply();
  assert.equal(h.stop({ stop_hook_active: true }).decision, 'block');
  h.reply();
  assert.equal(h.stop({ stop_hook_active: true }).decision, 'block');
  h.reply();
  s = h.stop({ stop_hook_active: true });
  assert.equal(s.decision, undefined);
  assert.match(s.systemMessage ?? '', /Stopped with open items: WP-1 \(.*The gate blocked 3 times with no change/);
  // the review is the agent's own claim: shown to the owner as decided without their words
  ok(h.cli('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', snapshotOf(h.cli)));
  assert.match(ok(h.cli('status')).stdout, /recorded an independent review of WP-1, 'reviewer: codex'.*\[not shown yet\]/);
  h.reply();
  s = h.stop({ stop_hook_active: true });
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', /wl: Decided without your words this turn: recorded an independent review of WP-1, 'reviewer: codex'/);
});

test('R10 Stop: a wait on the review job parks the review item while the job runs; it comes back when the job ends', () => {
  const h = host({ files: { 'lib/gate.js': 'gate 1\n' }, pid: '999912' });
  h.owner('Tighten the gate.');
  ok(h.cli('new', 'Gate', '--from', 'A-1'));
  ok(h.cli('req', 'WP-1', 'tighter gate'));
  write(h.repo, { 'lib/gate.js': 'gate 2, edited\n' });
  ok(h.cli('done', 'R1'));
  ok(h.cli('verify', 'R1', '--how', 'inspected', '--what', 'read the diff'));
  assert.equal(h.stop().decision, 'block');
  ok(h.cli('wait', 'WP-1', 'codex reviews WP-1', '--on', 'background', '--job', 'task-r10'));
  h.reply();
  let s = h.stop({ stop_hook_active: true, background_tasks: [{ id: 'task-r10', status: 'running', description: 'codex reviews WP-1' }] });
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', /waiting on task-r10: WP-1's independent review/);
  // the job ended without a review recorded: the item is open again
  h.reply();
  s = h.stop({ stop_hook_active: true, background_tasks: [] });
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /WP-1 needs an independent review/);
  ok(h.cli('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', snapshotOf(h.cli)));
  h.reply();
  assert.equal(h.stop({ stop_hook_active: true }).decision, undefined);
});

test('R10 a legacy package with no base can be given one on the owner\'s words, checked as other quotes are, and the words must name it', () => {
  const h = host({ commit: false, pid: '999913' });
  h.owner('Start the legacy work.');
  ok(h.cli('new', 'Legacy', '--from', 'A-1')); // no commit yet, so no base
  write(h.repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n', 'docs/x.md': 'x 1\n' });
  const base = commitAll(h.repo, 'first');
  write(h.repo, { 'docs/x.md': 'x 2, edited\n' }); // the work since then touches no listed file
  ok(h.cli('req', 'WP-1', 'the docs'));
  ok(h.cli('done', 'R1'));
  ok(h.cli('verify', 'R1', '--how', 'inspected', '--what', 'read them'));
  assert.equal(pkgJson(h.repo).consequential, true, 'no base, and a list exists');
  const id = base.slice(0, 10);
  // the owner's words are needed, and they must name the base
  let r = h.cli('base', 'WP-1', id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /owner's words/);
  h.owner('Give WP-1 a base.');
  r = h.cli('base', 'WP-1', id, '--owner', 'Give WP-1 a base');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /does not name the base/);
  h.owner(`WP-1's base is ${id}.`);
  ok(h.cli('base', 'WP-1', id, '--owner', `WP-1's base is ${id}`));
  const j = pkgJson(h.repo);
  assert.equal(j.consequential, false, JSON.stringify(j.consequential_why));
  assert.equal(j.consequential_why.unknown, null);
  // shown to the owner as done on their words; and a base, once there, is not changed
  assert.match(ok(h.cli('status')).stdout, new RegExp(`gave a base to WP-1, 'WP-1's base is ${id}'`));
  r = h.cli('base', 'WP-1', id, '--owner', `WP-1's base is ${id}`);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /already has a base/);
  ok(h.cli('close', 'WP-1'));
});

// ---------- agent-ledger's own list, and the docs ----------

/** The files bin/wl loads (its static imports, transitively), relative to the repository root. */
function importClosure(entry) {
  const seen = new Set();
  const todo = [entry];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) todo.push(path.resolve(path.dirname(f), m[1]));
  }
  return [...seen].map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
}

test('R10 agent-ledger lists wl\'s own judge in .wl-consequential: every file bin/wl loads, the hook wiring and its scripts, and nothing that only documents or tests it', () => {
  const listFile = path.join(ROOT, '.wl-consequential');
  assert.ok(fs.existsSync(listFile), '.wl-consequential at the root of agent-ledger');
  const list = fs.readFileSync(listFile, 'utf8');
  // every tracked path of agent-ledger, in a scratch repository with the real list; then every one of them changed
  const tracked = git(ROOT, 'ls-files', '-z').split('\0').filter((f) => f && f !== '.wl-consequential');
  const repo = gitRepo('wl-r10-agent-ledger-');
  write(repo, { ...Object.fromEntries(tracked.map((f) => [f, 'x\n'])), '.wl-consequential': list });
  commitAll(repo, 'agent-ledger, as paths');
  ok(wl(repo, 'new', 'Everything'));
  write(repo, { ...Object.fromEntries(tracked.map((f) => [f, 'y, edited\n'])), '.wl-consequential': `${list}\n# changed\n` });
  const listed = new Set(pkgJson(repo).consequential_why.paths);
  const judge = importClosure(path.join(ROOT, 'bin', 'wl'));
  assert.ok(judge.includes('lib/gate.js') && judge.includes('lib/cli.js'), judge.join(', '));
  for (const f of [...judge, 'package.json', 'install.sh', 'scripts/settings-hooks.mjs', 'plugin/hooks/hooks.json', '.wl-consequential']) {
    assert.ok(listed.has(f), `${f} is listed`);
  }
  for (const f of listed) assert.doesNotMatch(f, /^(?:docs|tests|rules|skills)\/|^(?:README|AGENTS|CLAUDE)\.md$/, `${f} only documents or tests the gate`);
});

test('R10 the skill and the README each say it in a line', () => {
  for (const f of ['skills/work-ledger/SKILL.md', 'README.md']) {
    const said = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').filter((l) => l.includes('.wl-consequential'));
    assert.ok(said.length >= 1, `${f} names .wl-consequential`);
    assert.ok(said.some((l) => /independent review/.test(l)), `${f}: ${said.join(' | ')}`);
  }
});
