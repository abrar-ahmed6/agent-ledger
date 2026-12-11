// Tests for WP-2/R29 (found while fixing R28 in round 11): git status and git add go past an untracked
// directory they can't open with a warning and exit status 0, so wl's snapshot was the tree without it, as if
// it weren't there: a check was credited, and close and the Stop let it through. Now a warning from git that a
// path couldn't be opened, accessed or read leaves the snapshot's tree unknown, with git's line as the reason;
// git's notes on line endings (LF will be replaced by CRLF) still leave it known.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, gitRepo, runWl, tmpDir, typedEvent } from './helpers.js';

const HS = '29292929-cccc-4ccc-8ccc-000000000029';
function ok(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}

test('R29 an untracked directory git can\'t open leaves the snapshot\'s tree unknown: close and the Stop refuse, and a check run then isn\'t credited, with git\'s line as the reason', { skip: process.getuid?.() === 0 && 'root reads any directory' }, () => {
  const repo = gitRepo('wl-r29-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999929' };
  const input = (event, patch = {}) => JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: event, ...patch });
  const hook = (name, event, patch) => runWl(['hook', name], { cwd: repo, env, input: input(event, patch) });
  const cli = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } });
  ok(hook('session-start', 'SessionStart', { source: 'startup' }));
  ok(hook('prompt', 'UserPromptSubmit', { prompt: 'Tighten the gate.' }));
  typedEvent(transcript, 'Tighten the gate.');
  ok(cli('new', 'Gate', '--from', 'A-1'));
  ok(cli('req', 'WP-1', 'tighter gate', '--check', 'grep -q tighter lib/gate.js'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, tighter\n');
  ok(cli('done', 'R1'));
  ok(cli('verify', 'R1', '--run')); // credited, on the code as it is
  // then an untracked directory nobody can open
  const hidden = path.join(repo, 'lib', 'new');
  fs.mkdirSync(hidden);
  fs.writeFileSync(path.join(hidden, 'hook.js'), 'more code\n');
  fs.chmodSync(hidden, 0o000);
  try {
    const warned = /could not open directory 'lib\/new\/': Permission denied/;
    const c = cli('close', 'WP-1');
    assert.equal(c.code, 1, `closed on a snapshot without lib/new:\n${c.stdout}`);
    assert.match(c.stdout, warned);
    const s = hook('stop', 'Stop', { stop_hook_active: false, background_tasks: [] });
    assert.equal(s.code, 0, s.stderr);
    const out = s.stdout.trim() ? JSON.parse(s.stdout) : {};
    assert.equal(out.decision, 'block', `the Stop let the turn end:\n${s.stdout}`);
    assert.match(out.reason, warned);
    const v = cli('verify', 'R1', '--run');
    assert.equal(v.code, 1, `credited on a snapshot without lib/new:\n${v.stdout}`);
    assert.match(v.stdout, /NOT verified: .*the snapshot of the code could not be made \(.*could not open directory 'lib\/new\/': Permission denied/);
  } finally {
    fs.chmodSync(hidden, 0o755);
  }
});

// git add (on wl's temporary index) can say it went past a path where git status said nothing (the path
// turned unreadable in between, say): that leaves the tree unknown too. A git on PATH says these lines before
// running the real git's add, so the bytes are what git checks out. wl's git add runs with core.safecrlf=false,
// so git notes no line endings for it (Codex's round 13); a line that says no path went unread leaves the tree
// known, and any line that does is judged as it is, a note's wording or not.
test('R29 git add going past a path it can\'t read (a warning, exit status 0) leaves the snapshot\'s tree unknown; it runs with core.safecrlf=false, and a line that says no such thing leaves the tree known: the check is credited', () => {
  const repo = gitRepo('wl-r29a-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const env = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: '29292929-cccc-4ccc-8ccc-000000000229', CLAUDE_PID: '999949' };
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const saying = (lines, also = ':') => {
    const shim = tmpDir('wl-r29a-shim-');
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\nif [ "$1" = add ]; then ${also}; printf '%s\\n' ${lines.map((l) => `'${l.replace(/'/g, "'\\''")}'`).join(' ')} >&2; fi\nexec ${realGit} "$@"\n`, { mode: 0o755 });
    return (...args) => runWl(args, { cwd: repo, env: { ...env, PATH: `${shim}${path.delimiter}${process.env.PATH}` } });
  };
  const run = (...args) => runWl(args, { cwd: repo, env });
  ok(run('new', 'Gate'));
  ok(run('req', 'WP-1', 'tighter gate', '--check', 'grep -q tighter lib/gate.js'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, tighter\n'); // uncommitted: the snapshot goes through git add
  ok(run('done', 'R1'));
  const v = saying(["warning: could not open directory 'lib/new/': Permission denied"])('verify', 'R1', '--run');
  assert.equal(v.code, 1, `credited on a snapshot git add made without a path:\n${v.stdout}`);
  assert.match(v.stdout, /the snapshot of the code could not be made \(git add couldn't read everything: warning: could not open directory 'lib\/new\/': Permission denied\)/);
  // git prints no notes for wl now, so a line worded like one that holds a phrase of a read failure counts
  const worded = saying(['warning: LF will be replaced by CRLF in lib/Permission denied.js.']);
  assert.equal(worded('verify', 'R1', '--run').code, 1, 'a line holding "Permission denied" is judged as it is');
  // and git add got core.safecrlf=false; lines that say no path went unread leave the tree known
  const seen = path.join(tmpDir('wl-r29a-seen-'), 'safecrlf');
  const plain = saying([
    "warning: in the working copy of 'lib/gate.js', LF will be replaced by CRLF the next time Git touches it",
    'The file will have its original line endings in your working directory',
  ], `${realGit} config core.safecrlf > '${seen}'`);
  const n = plain('verify', 'R1', '--run');
  assert.equal(n.code, 0, `lines that say no path went unread left the tree unknown:\n${n.stdout}`);
  assert.match(n.stdout, /WP-1\/R1 verified: .* on snapshot [0-9a-f]{12} of the code/);
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), 'false', "wl's git add ran with core.safecrlf=false");
  ok(plain('close', 'WP-1'));
});

// A guard: git notes, as it adds a file whose line endings a checkout would change, "warning: in the working
// copy of '<path>', LF will be replaced by CRLF the next time Git touches it". That says nothing about what
// wl's snapshot holds, so the tree stays known. (wl verify --run on such a file is refused anyway, by the
// check that the snapshot's checkout holds this checkout's bytes: a checkout would write CRLF there. So the
// guard records what binds to the tree without a checkout: an independent review of the snapshot.)
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: '29292929-cccc-4ccc-8ccc-000000000129', CLAUDE_PID: '999939' };
const SNAPSHOT = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/;

test('R29 guard: git\'s notes on line endings leave the snapshot\'s tree known: an independent review of it is recorded, and close succeeds', () => {
  const repo = gitRepo('wl-r29g-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt text eol=crlf\n');
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const run = (...args) => runWl(args, { cwd: repo, env: ENV });
  ok(run('new', 'Gate'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, edited\n');
  fs.writeFileSync(path.join(repo, 'lib', 'notes.txt'), 'one\ntwo\n'); // LF, where a checkout writes CRLF
  // git add, as the snapshot runs it (on a copy of the index), notes it
  const idx = path.join(tmpDir('wl-r29g-idx-'), 'index');
  fs.copyFileSync(path.join(repo, '.git', 'index'), idx);
  const add = spawnSync('git', ['add', '-A', '--', '.'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: idx, LC_ALL: 'C' } });
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stderr, /warning: in the working copy of 'lib\/notes\.txt', LF will be replaced by CRLF the next time Git touches it/);
  ok(run('req', 'WP-1', 'the change'));
  ok(run('done', 'WP-1/R1'));
  ok(run('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  const why = JSON.parse(ok(run('status', '--json')).stdout).packages[0].consequential_why;
  assert.equal(why.unknown, null, 'the code as it is can be read');
  assert.deepEqual(why.paths, ['lib/gate.js', 'lib/notes.txt']);
  const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
  assert.ok(id, 'the brief names a snapshot');
  ok(run('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id));
  ok(run('close', 'WP-1'));
});

// Codex's round 12: git puts a path in its notes verbatim, so a note can span lines; split first, the note
// for "notes<newline>Permission denied.txt" left a line that looked like a read failure. A note is now
// recognized whole, its path and all, before git's lines are judged
test('R29 a line-ending note for a file whose name holds a newline and "Permission denied" leaves the snapshot\'s tree known: a review of it is recorded, and close succeeds', () => {
  const repo = gitRepo('wl-r29n-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt text eol=crlf\n');
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const run = (...args) => runWl(args, { cwd: repo, env: ENV });
  ok(run('new', 'Gate'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, edited\n');
  fs.writeFileSync(path.join(repo, 'lib', 'notes\nPermission denied.txt'), 'one\ntwo\n'); // LF, where a checkout writes CRLF
  const idx = path.join(tmpDir('wl-r29n-idx-'), 'index');
  fs.copyFileSync(path.join(repo, '.git', 'index'), idx);
  const add = spawnSync('git', ['add', '-A', '--', '.'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: idx, LC_ALL: 'C' } });
  assert.equal(add.status, 0, add.stderr);
  assert.ok(add.stderr.includes("warning: in the working copy of 'lib/notes\nPermission denied.txt', LF will be replaced by CRLF the next time Git touches it\n"), add.stderr);
  ok(run('req', 'WP-1', 'the change'));
  ok(run('done', 'WP-1/R1'));
  ok(run('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  assert.equal(JSON.parse(ok(run('status', '--json')).stdout).packages[0].consequential_why.unknown, null, 'the code as it is can be read');
  const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
  assert.ok(id, 'the brief names a snapshot');
  ok(run('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id));
  ok(run('close', 'WP-1'));
});

// and the other way: a directory git can't open whose name holds a newline and a note on line endings still
// leaves the tree unknown: git's warning starts its own message, so no note can take it in
test('R29 guard: an untracked directory git can\'t open whose name holds a newline and a line-ending note still leaves the snapshot\'s tree unknown, with git\'s line as the reason', { skip: process.getuid?.() === 0 && 'root reads any directory' }, () => {
  const repo = gitRepo('wl-r29d-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const run = (...args) => runWl(args, { cwd: repo, env: ENV });
  ok(run('new', 'Gate'));
  ok(run('req', 'WP-1', 'tighter gate', '--check', 'grep -q tighter lib/gate.js'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, tighter\n');
  ok(run('done', 'R1'));
  const hidden = path.join(repo, 'lib', "x\nwarning: in the working copy of 'y', LF will be replaced by CRLF the next time Git touches it");
  fs.mkdirSync(hidden);
  fs.writeFileSync(path.join(hidden, 'hook.js'), 'more code\n');
  fs.chmodSync(hidden, 0o000);
  try {
    const v = run('verify', 'R1', '--run');
    assert.equal(v.code, 1, `credited on a snapshot without that directory:\n${v.stdout}`);
    assert.match(v.stdout, /the snapshot of the code could not be made \(git status couldn't read everything: warning: could not open directory 'lib\/x/);
  } finally {
    fs.chmodSync(hidden, 0o755);
  }
});

// Codex's round 13: a file named "notes<newline>warning: LF will be replaced by CRLF in Permission denied.txt"
// put a line in git's note that starts like a message of git's own, and so was judged as one. The cause is
// gone: the snapshot's git status and git add run with core.safecrlf=false, so git prints no notes on line
// endings for wl at all (the bytes it stores are the same), and what it does print is judged as it is
test('R29 a line-ending note whose file name holds a newline and a line like one of git\'s own messages leaves the snapshot\'s tree known: git prints no such note for wl, a review is recorded, and close succeeds', () => {
  const repo = gitRepo('wl-r29w-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt text eol=crlf\n');
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const run = (...args) => runWl(args, { cwd: repo, env: ENV });
  ok(run('new', 'Gate'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, edited\n');
  const name = 'lib/notes\nwarning: LF will be replaced by CRLF in Permission denied.txt';
  fs.writeFileSync(path.join(repo, name), 'one\ntwo\n'); // LF, where a checkout writes CRLF
  // git add on a copy of the index: by git's defaults it notes the file, the name's second line and all; with
  // core.safecrlf=false it says nothing
  const addWith = (...config) => {
    const idx = path.join(tmpDir('wl-r29w-idx-'), 'index');
    fs.copyFileSync(path.join(repo, '.git', 'index'), idx);
    return spawnSync('git', [...config, 'add', '-A', '--', '.'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: idx, LC_ALL: 'C' } });
  };
  const noted = addWith();
  assert.equal(noted.status, 0, noted.stderr);
  assert.ok(noted.stderr.includes(`warning: in the working copy of '${name}', LF will be replaced by CRLF the next time Git touches it\n`), noted.stderr);
  const quiet = addWith('-c', 'core.safecrlf=false');
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stderr, '');
  ok(run('req', 'WP-1', 'the change'));
  ok(run('done', 'WP-1/R1'));
  ok(run('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  assert.equal(JSON.parse(ok(run('status', '--json')).stdout).packages[0].consequential_why.unknown, null, 'the code as it is can be read');
  const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
  assert.ok(id, 'the brief names a snapshot');
  ok(run('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id));
  ok(run('close', 'WP-1'));
});

// Codex's round 14: a parent git's -c (wl run from a git hook or alias, say) reaches wl's git calls through
// GIT_CONFIG_PARAMETERS, which outranks the GIT_CONFIG_COUNT entries wl set its config through, so an
// inherited core.safecrlf=warn brought the notes back. wl's config entries now go where git puts a -c: after
// what came in, in GIT_CONFIG_PARAMETERS, so they win; the rest of what came in stays.
const WARN = "'core.safecrlf'='warn'"; // as git ≥ 2.31 passes a parent's -c core.safecrlf=warn

test('R29 an inherited core.safecrlf=warn (a parent git\'s -c, in GIT_CONFIG_PARAMETERS) doesn\'t bring the notes back: wl\'s core.safecrlf=false wins, and the file Codex named still leaves the snapshot known', () => {
  const repo = gitRepo('wl-r29p-');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt text eol=crlf\n');
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const run = (...args) => runWl(args, { cwd: repo, env: { ...ENV, GIT_CONFIG_PARAMETERS: WARN } });
  ok(run('new', 'Gate'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, edited\n');
  const name = 'lib/notes\nwarning: LF will be replaced by CRLF in Permission denied.txt';
  fs.writeFileSync(path.join(repo, name), 'one\ntwo\n'); // LF, where a checkout writes CRLF
  // git add on a copy of the index, under the inherited warn: an entry in GIT_CONFIG_COUNT loses to it (the
  // note is printed); one after it in GIT_CONFIG_PARAMETERS wins (nothing is)
  const addWith = (env) => {
    const idx = path.join(tmpDir('wl-r29p-idx-'), 'index');
    fs.copyFileSync(path.join(repo, '.git', 'index'), idx);
    return spawnSync('git', ['add', '-A', '--', '.'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: idx, LC_ALL: 'C', ...env } });
  };
  const counted = addWith({ GIT_CONFIG_PARAMETERS: WARN, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.safecrlf', GIT_CONFIG_VALUE_0: 'false' });
  assert.ok(counted.stderr.includes(`warning: in the working copy of '${name}', LF will be replaced by CRLF`), counted.stderr);
  const after = addWith({ GIT_CONFIG_PARAMETERS: `${WARN} 'core.safecrlf=false'` });
  assert.equal(after.status, 0, after.stderr);
  assert.equal(after.stderr, '');
  ok(run('req', 'WP-1', 'the change'));
  ok(run('done', 'WP-1/R1'));
  ok(run('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  assert.equal(JSON.parse(ok(run('status', '--json')).stdout).packages[0].consequential_why.unknown, null, 'the code as it is can be read');
  const id = SNAPSHOT.exec(ok(run('render', '--review', 'WP-1')).stdout)?.[1];
  assert.ok(id, 'the brief names a snapshot');
  ok(run('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id));
  ok(run('close', 'WP-1'));
});

// the same mechanism set the snapshot checkout's core.hooksPath=/dev/null (lib/evidence.js inSnapshot: no hook
// may add files the snapshot doesn't have): an inherited core.hooksPath outranked it, and a post-checkout hook
// ran in the snapshot's checkout. It wins now too
test('R29 an inherited core.hooksPath (a parent git\'s -c) doesn\'t make the snapshot\'s checkout run hooks: wl\'s core.hooksPath=/dev/null wins, and the check is credited', () => {
  const repo = gitRepo('wl-r29h-');
  const hooks = tmpDir('wl-r29h-hooks-');
  const marker = path.join(tmpDir('wl-r29h-marker-'), 'hook-ran');
  fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\necho ran > hooked.txt\necho ran > '${marker}'\n`, { mode: 0o755 });
  const run = (...args) => runWl(args, { cwd: repo, env: { ...ENV, GIT_CONFIG_PARAMETERS: `'core.hooksPath'='${hooks}'` } });
  ok(run('new', 'Hooks'));
  ok(run('req', 'WP-1', 'no hook ran in the snapshot', '--check', 'test ! -e hooked.txt'));
  fs.writeFileSync(path.join(repo, 'notes.md'), 'a change\n');
  ok(run('done', 'R1'));
  const v = run('verify', 'R1', '--run');
  assert.equal(fs.existsSync(marker), false, 'a post-checkout hook ran in the snapshot\'s checkout');
  assert.equal(v.code, 0, `the check failed in the snapshot's checkout:\n${v.stdout}`);
  assert.match(v.stdout, /WP-1\/R1 verified: .* on snapshot [0-9a-f]{12} of the code/);
});
