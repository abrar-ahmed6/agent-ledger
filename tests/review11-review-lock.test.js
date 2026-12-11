// Tests for WP-2/R26 (Codex's round 8, P2): "Stop can miss a review that becomes due while it acquires the
// ledger lock." stopHook read the consequential state before taking the ledger lock, and only for the
// packages that looked due then: one whose last mandatory requirement was verified while the Stop waited
// for the lock had no state under it, so its review item was missed and the stop let through. The race is
// made here for real: a process holds the ledger lock, the Stop reads the ledger and waits for the lock
// (its candidate directory, lock.cand.<token>, shows it waiting), and only then does the holder verify the
// requirement and let go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, WL, HARNESS, TEST_TMP, git, gitRepo, runWl, tmpDir, typedEvent } from './helpers.js';
import { resolveLedgerDir } from '../lib/store.js';

const HS = '26262626-bbbb-4bbb-8bbb-000000000026';

// takes the ledger lock, says so, holds it until told to, then verifies the requirement `ref` and lets go
const HOLDER = `
import fs from 'node:fs';
const [store, model, dir, locked, go, session, ref] = process.argv.slice(1);
const { ledgerPaths, update } = await import(store);
const { recordVerified } = await import(model);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
update(ledgerPaths(dir), (L) => {
  fs.writeFileSync(locked, String(process.pid));
  const until = Date.now() + 120000;
  while (!fs.existsSync(go)) { if (Date.now() > until) throw new Error('never told to go'); sleep(10); }
  recordVerified(L, { session, now: Date.now() }, ref, { how: 'inspected', by: session, at: new Date().toISOString(), satisfied: true, what: 'read the diff' }, { satisfies: true });
}, { op: 'test holder', actor: session });
`;

/** Wait, polling, until `cond()` holds. */
async function until(cond, what, ms = 120000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** A child process's exit code and output, once it ends. */
function ended(child) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

test('R26 a package whose last mandatory requirement is verified while the Stop waits for the ledger lock is held for its review', async () => {
  const repo = gitRepo('wl-r26-');
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999926' };
  const input = (event, patch = {}) => JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: event, ...patch });
  const hook = (name, event, patch) => runWl(['hook', name], { cwd: repo, env, input: input(event, patch) });
  const cli = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } });
  assert.equal(hook('session-start', 'SessionStart', { source: 'startup' }).code, 0);
  assert.equal(hook('prompt', 'UserPromptSubmit', { prompt: 'Tighten the gate.' }).code, 0);
  typedEvent(transcript, 'Tighten the gate.');
  assert.equal(cli('new', 'Gate', '--from', 'A-1').code, 0);
  assert.equal(cli('req', 'WP-1', 'tighter gate').code, 0);
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, tighter\n');
  assert.equal(cli('done', 'R1').code, 0); // implemented, not verified: the package isn't due for its review yet

  const dir = resolveLedgerDir(repo, {});
  const sync = tmpDir('wl-r26-sync-');
  const locked = path.join(sync, 'locked');
  const go = path.join(sync, 'go');
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const url = (f) => pathToFileURL(path.join(ROOT, 'lib', f)).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', HOLDER, url('store.js'), url('model.js'), dir, locked, go, HS, 'WP-1/R1'], { cwd: repo, env: base, stdio: ['ignore', 'pipe', 'pipe'] });
  const held = ended(holder);
  await until(() => fs.existsSync(locked), 'the holder to take the ledger lock');
  // the Stop starts while the lock is held: it reads the ledger (R1 not verified), then waits for the lock
  const stop = spawn(process.execPath, [WL, 'hook', 'stop'], { cwd: repo, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const stopped = ended(stop);
  stop.stdin.end(input('Stop', { stop_hook_active: false, background_tasks: [] }));
  await until(() => fs.readdirSync(dir).some((f) => f.startsWith('lock.cand.')), 'the Stop to wait for the ledger lock');
  fs.writeFileSync(go, ''); // the holder verifies R1, the last mandatory requirement, and lets go of the lock
  const [h, s] = await Promise.all([held, stopped]);
  assert.equal(h.code, 0, h.stderr);
  assert.equal(s.code, 0, s.stderr);
  const out = s.stdout.trim() ? JSON.parse(s.stdout) : {};
  assert.equal(out.decision, 'block', `the Stop let the turn end:\n${s.stdout}`);
  assert.match(out.reason, /• WP-1 needs an independent review: it is consequential \(it changes lib\/gate\.js\)/);
});

// Codex's round 9: with another package already due, the Stop read the tree before the lock; a package that
// became due while it waited was then judged on that tree, though the checkout had changed meanwhile.
test('R26 a package that becomes due while the Stop waits is judged on the code as it is under the lock, even where another package made the Stop read the tree before', async () => {
  const repo = gitRepo('wl-r26b-');
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  fs.writeFileSync(path.join(repo, 'notes.md'), 'notes 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999927' };
  const input = (event, patch = {}) => JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: event, ...patch });
  const hook = (name, event, patch) => runWl(['hook', name], { cwd: repo, env, input: input(event, patch) });
  const cli = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } });
  assert.equal(hook('session-start', 'SessionStart', { source: 'startup' }).code, 0);
  assert.equal(hook('prompt', 'UserPromptSubmit', { prompt: 'Update the notes, then tighten the gate.' }).code, 0);
  typedEvent(transcript, 'Update the notes, then tighten the gate.');
  // WP-1 touches no listed file and is done: it is due before the lock, so the Stop reads the tree then
  assert.equal(cli('new', 'Notes', '--from', 'A-1').code, 0);
  assert.equal(cli('req', 'WP-1', 'the notes').code, 0);
  fs.writeFileSync(path.join(repo, 'notes.md'), 'notes 2, updated\n');
  assert.equal(cli('done', 'WP-1/R1').code, 0);
  assert.equal(cli('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read them').code, 0);
  // WP-2 is implemented, not verified: not due yet
  assert.equal(cli('new', 'Gate').code, 0);
  assert.equal(cli('req', 'WP-2', 'tighter gate').code, 0);
  assert.equal(cli('done', 'WP-2/R1').code, 0);

  const dir = resolveLedgerDir(repo, {});
  const sync = tmpDir('wl-r26b-sync-');
  const locked = path.join(sync, 'locked');
  const go = path.join(sync, 'go');
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const url = (f) => pathToFileURL(path.join(ROOT, 'lib', f)).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', HOLDER, url('store.js'), url('model.js'), dir, locked, go, HS, 'WP-2/R1'], { cwd: repo, env: base, stdio: ['ignore', 'pipe', 'pipe'] });
  const held = ended(holder);
  await until(() => fs.existsSync(locked), 'the holder to take the ledger lock');
  const stop = spawn(process.execPath, [WL, 'hook', 'stop'], { cwd: repo, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const stopped = ended(stop);
  stop.stdin.end(input('Stop', { stop_hook_active: false, background_tasks: [] }));
  await until(() => fs.readdirSync(dir).some((f) => f.startsWith('lock.cand.')), 'the Stop to wait for the ledger lock');
  // the Stop has read the tree (for WP-1); now the gate changes, and WP-2's last requirement is verified
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 2, tighter\n');
  fs.writeFileSync(go, '');
  const [h, s] = await Promise.all([held, stopped]);
  assert.equal(h.code, 0, h.stderr);
  assert.equal(s.code, 0, s.stderr);
  const out = s.stdout.trim() ? JSON.parse(s.stdout) : {};
  assert.equal(out.decision, 'block', `the Stop let the turn end:\n${s.stdout}`);
  assert.match(out.reason, /• WP-2 needs an independent review: it is consequential \(it changes lib\/gate\.js\)/);
});

// Codex's round 10: with one package already due and another becoming due, .claude/settings.local.json (a
// listed file git ignores) changed between the Stop's two reads; git's tree, read again under the lock, was
// the one read before, so the state read before the lock stood for the package due then.
test('R26 once the Stop reads the code again under the lock, every due package is judged on it: a listed file git ignores that changed meanwhile counts, though git\'s tree is the same', async () => {
  const repo = gitRepo('wl-r26c-');
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/\n');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'gate 1\n');
  fs.writeFileSync(path.join(repo, 'notes.md'), 'notes 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n.claude/settings.local.json\n');
  const settings = path.join(repo, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, '{"hooks":{}}\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999936' };
  const input = (event, patch = {}) => JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: event, ...patch });
  const hook = (name, event, patch) => runWl(['hook', name], { cwd: repo, env, input: input(event, patch) });
  const cli = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } });
  assert.equal(hook('session-start', 'SessionStart', { source: 'startup' }).code, 0);
  assert.equal(hook('prompt', 'UserPromptSubmit', { prompt: 'Update the notes, then the plan.' }).code, 0);
  typedEvent(transcript, 'Update the notes, then the plan.');
  // WP-1 changes no listed file and is done: it is due before the lock, so the Stop reads its state then
  assert.equal(cli('new', 'Notes', '--from', 'A-1').code, 0);
  assert.equal(cli('req', 'WP-1', 'the notes').code, 0);
  fs.writeFileSync(path.join(repo, 'notes.md'), 'notes 2, updated\n');
  assert.equal(cli('done', 'WP-1/R1').code, 0);
  assert.equal(cli('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read them').code, 0);
  // WP-2 is implemented, not verified: not due yet
  assert.equal(cli('new', 'Plan').code, 0);
  assert.equal(cli('req', 'WP-2', 'the plan').code, 0);
  assert.equal(cli('done', 'WP-2/R1').code, 0);

  const dir = resolveLedgerDir(repo, {});
  const sync = tmpDir('wl-r26c-sync-');
  const locked = path.join(sync, 'locked');
  const go = path.join(sync, 'go');
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const url = (f) => pathToFileURL(path.join(ROOT, 'lib', f)).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', HOLDER, url('store.js'), url('model.js'), dir, locked, go, HS, 'WP-2/R1'], { cwd: repo, env: base, stdio: ['ignore', 'pipe', 'pipe'] });
  const held = ended(holder);
  await until(() => fs.existsSync(locked), 'the holder to take the ledger lock');
  const stop = spawn(process.execPath, [WL, 'hook', 'stop'], { cwd: repo, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const stopped = ended(stop);
  stop.stdin.end(input('Stop', { stop_hook_active: false, background_tasks: [] }));
  await until(() => fs.readdirSync(dir).some((f) => f.startsWith('lock.cand.')), 'the Stop to wait for the ledger lock');
  // the Stop has read WP-1's state; now the settings git ignores change (git's tree doesn't), and WP-2's last requirement is verified
  fs.writeFileSync(settings, '{"hooks":{},"disableAllHooks":true}\n');
  fs.writeFileSync(go, '');
  const [h, s] = await Promise.all([held, stopped]);
  assert.equal(h.code, 0, h.stderr);
  assert.equal(s.code, 0, s.stderr);
  const out = s.stdout.trim() ? JSON.parse(s.stdout) : {};
  assert.equal(out.decision, 'block', `the Stop let the turn end:\n${s.stdout}`);
  assert.match(out.reason, /• WP-2 needs an independent review: it is consequential \(it changes \.claude\/settings\.local\.json\)/);
  assert.match(out.reason, /• WP-1 needs an independent review: it is consequential \(it changes \.claude\/settings\.local\.json\)/);
});
