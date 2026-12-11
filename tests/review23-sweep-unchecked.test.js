// Tests for WP-5/R26 (Codex's round 16g on the Stop's transcript reader, lib/sweep.js): past the sweep's
// hard ceiling, the tool-use blocks left in a line that only look like hook calls (a cheap pattern test)
// were counted into manual_hooks_dropped, so 60,000 blocks of echo 'wl hook stop' (mentions, no call) told
// the owner the session "ran wl hook itself ... and about 59001 more"; and a redirection's file name ended
// at an escaped space, so >foo\ bin/wl hook stop (the file "foo bin/wl", the command `hook stop`) was
// recorded as a wl hook stop call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, TEST_TMP, gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';
import { resolveLedgerDir } from '../lib/store.js';

const S = 'sess-r26-sweep-unchecked';
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));

// one sweep of the session's transcript in a fresh process whose deadline is 7 s after it started (its
// ceiling 14 s after), committed with the ledger. The clock jumps 14.1 s ahead at the first reading taken
// inside noteManualHooks: its ceiling check at block 999 of a line, so the ceiling trips before block 1,000
const SWEEP = `
const [store, recon, budget, dir, session] = process.argv.slice(1);
const realNow = Date.now;
let ahead = 0;
let jumped = 0;
Date.now = () => { if (!ahead && String(new Error().stack).includes('noteManualHooks')) { ahead = 14100; jumped += 1; } return realNow() + ahead; };
const { update, ledgerPaths } = await import(store);
const { reconcileSession } = await import(recon);
const { setDeadline } = await import(budget);
setDeadline(realNow() - process.uptime() * 1000 + 7000, 'test');
let error = null;
try {
  update(ledgerPaths(dir), (L) => { reconcileSession(L, { session, pid: 1, now: Date.now() }, { session }); });
} catch (e) { error = e.code ?? e.message; }
console.log(JSON.stringify({ error, jumped }));
`;

test('R26 past the ceiling, 59,001 blocks of echo \'wl hook stop\' in one line are counted as unchecked tool calls, never as hand-run hook calls: no "about N more" at the Stop or in wl status', () => {
  const repo = gitRepo('wl-r26-');
  const tr = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999261' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: tr, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(tr, 'Write the docs.', { sessionId: S });
  // Codex's line: 60,000 tool-use blocks that mention a hook call and run none
  const blocks = Array.from({ length: 60000 }, (_, k) => ({ type: 'tool_use', id: `blk-${k}`, name: 'Bash', input: { command: "echo 'wl hook stop'" } }));
  fs.appendFileSync(tr, JSON.stringify({ type: 'assistant', uuid: 'as-blocks', timestamp: new Date().toISOString(), sessionId: S, message: { role: 'assistant', content: blocks } }) + '\n');
  const url = (f) => pathToFileURL(path.join(ROOT, 'lib', f)).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', SWEEP, url('store.js'), url('reconcile.js'), url('budget.js'), resolveLedgerDir(repo, {}), S], { encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP } });
  assert.equal(r.status, 0, r.stderr);
  const ran = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(ran.error, null, `the sweep wasn't committed: ${ran.error}`);
  assert.equal(ran.jumped, 1, 'the clock jumped past the ceiling inside the line (the test reached the ceiling check)');
  const s = ledgerOf(repo).sessions[S];
  assert.deepEqual(s.manual_hooks ?? [], [], 'no hand-run hook call was recorded: none was made');
  assert.equal(s.manual_hooks_dropped ?? 0, 0, 'blocks nobody checked were counted as hand-run hook calls');
  assert.equal(s.tool_calls_unchecked, 59001, 'the blocks left past the ceiling are counted as unchecked');
  // what the owner is told: the Stop, then wl status
  const stop = hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const said = `${stop.stdout}${stop.stderr}`;
  assert.doesNotMatch(said, /about \d+ more/, `the Stop calls them hand-run hook calls: ${said.slice(0, 600)}`);
  assert.doesNotMatch(said, /ran wl hook[^·]* itself/, `the Stop says the session ran wl hook itself: ${said.slice(0, 600)}`);
  assert.match(said, /59001 tool calls in one line[^·]*weren't checked \(time ran out, or the line can't be parsed\)/, `the Stop doesn't say what wasn't checked: ${said.slice(0, 600)}`);
  const status = runWl(['status'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S } }).stdout;
  assert.doesNotMatch(status, /ran wl hook itself/, 'wl status calls them hand-run hook calls');
  assert.match(status, /59001 tool calls in one line[^\n]*weren't checked \(time ran out, or the line can't be parsed\)/, "wl status doesn't say what wasn't checked");
});

test('R26 a redirection\'s file name holds its escaped characters: >foo\\ bin/wl hook stop is no call (the file is "foo bin/wl"); wl hook stop >foo\\ bar is', () => {
  const repo = gitRepo('wl-r26r-');
  const tr = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999262' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: tr, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(tr, 'Write the docs.', { sessionId: S });
  fs.appendFileSync(tr, [
    bashLine('escaped_file', '>foo\\ bin/wl hook stop'),
    bashLine('escaped_file_spaced', '2>> foo\\ bin/wl hook stop'),
    bashLine('escaped_twice', '>a\\ b\\ bin/wl hook stop'),
    bashLine('escaped_after', 'wl hook stop >foo\\ bar'),
    bashLine('escaped_before', '>foo\\ bar wl hook prompt'),
  ].join(''));
  assert.equal(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).code, 0);
  const got = Object.fromEntries((ledgerOf(repo).sessions[S].manual_hooks ?? []).map((x) => [x.tool_use, x.event]));
  assert.deepEqual(
    [got.escaped_file, got.escaped_file_spaced, got.escaped_twice, got.escaped_after, got.escaped_before],
    [undefined, undefined, undefined, 'stop', 'prompt'],
  );
});
