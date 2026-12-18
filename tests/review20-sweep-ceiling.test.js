// Tests for WP-5/R25 (Codex's round 16f): once R24's hard ceiling stopped a sweep, the ledger commit still
// checked the 7 s deadline and failed, so the next Stop started again from the old cursor (no progress); a
// ledger from before the cap kept 45,000 unshown hand-run hook records, and one transcript line with 60,000
// tool-use blocks was processed past the ceiling; and a redirection's file was taken for the command word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, WL, HARNESS, TEST_TMP, gitRepo, runWl, hostTranscript, typedEvent, tmpDir, cpuProbe, inTime, onShortBudget } from './helpers.js';
import { update, ledgerPaths, resolveLedgerDir } from '../lib/store.js';

const S = 'sess-r25-sweep-ceiling';
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';

// one sweep in a fresh process whose deadline is 7 s after it started (so its ceiling is 14 s after),
// committed with the ledger; with `skew`, the clock jumps that far ahead after `after` readings, mid-sweep
const SWEEP = `
const [store, model, recon, budget, dir, file, session, skew, after] = process.argv.slice(1);
const realNow = Date.now;
let calls = 0;
let ahead = 0;
Date.now = () => { calls += 1; if (Number(skew) && calls === Number(after)) ahead = Number(skew); return realNow() + ahead; };
const { update, ledgerPaths, readLedger } = await import(store);
const { touchSession } = await import(model);
const { reconcileSession } = await import(recon);
const { setDeadline } = await import(budget);
setDeadline(realNow() - process.uptime() * 1000 + 7000, 'test');
const p = ledgerPaths(dir);
let error = null;
try {
  update(p, (L) => {
    if (!L.sessions[session]) {
      touchSession(L, { session, pid: 1, now: Date.now() });
      Object.assign(L.sessions[session], { transcript: file, transcript_real: file, transcript_at: new Date().toISOString() });
    }
    reconcileSession(L, { session, pid: 1, now: Date.now() }, { session });
  });
} catch (e) { error = e.code ?? e.message; }
const cur = Object.values(readLedger(p).sweep ?? {})[0];
console.log(JSON.stringify({ error, offset: cur?.offset ?? null }));
`;

test('R25 a sweep the ceiling stopped is committed: the next Stop goes on from where it ended, not from the old cursor', () => {
  const dir = tmpDir('wl-r25-ledger-');
  const file = path.join(tmpDir('wl-r25-t-'), 'transcript.jsonl');
  fs.writeFileSync(file, Array.from({ length: 100000 }, (_, k) => JSON.stringify({ type: 'progress', uuid: `p-${k}`, sessionId: S, n: k }) + '\n').join(''));
  const size = fs.statSync(file).size;
  const url = (f) => pathToFileURL(path.join(ROOT, 'lib', f)).href;
  const run = (skew, after) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', SWEEP, url('store.js'), url('model.js'), url('reconcile.js'), url('budget.js'), dir, file, S, String(skew), String(after)], { encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  };
  // the first sweep: the clock jumps to 14.1 s after 20,000 readings, past the ceiling
  const first = run(14100, 20000);
  assert.equal(first.error, null, `the sweep the ceiling stopped wasn't committed: ${first.error}`);
  assert.ok(first.offset > 0 && first.offset < size, `it stops mid-file at the ceiling: offset ${first.offset} of ${size}`);
  // the next one, on time, goes on from there to the end
  const second = run(0, 0);
  assert.equal(second.error, null, second.error);
  assert.equal(second.offset, size, 'the next sweep read to the end from where the first ended');
});

test('R25 a ledger from before the cap (45,000 unshown records) and a line of 60,000 tool-use blocks sweep under the ceiling; the counts say "about N more"', (t) => {
  const repo = gitRepo('wl-r25-');
  const tr = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999252' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: tr, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(tr, 'Write the docs.', { sessionId: S });
  // an older wl's records: 45,000 unshown, never trimmed
  update(ledgerPaths(resolveLedgerDir(repo, {})), (L) => {
    L.sessions[S].manual_hooks = Array.from({ length: 45000 }, (_, k) => ({ at: new Date().toISOString(), tool_use: `old-${k}`, event: 'stop', command: 'wl hook stop' }));
  }, { op: 'test', actor: S });
  const blocks = Array.from({ length: 60000 }, (_, k) => ({ type: 'tool_use', id: `blk-${k}`, name: 'Bash', input: { command: 'wl hook stop' } }));
  fs.appendFileSync(tr, JSON.stringify({ type: 'assistant', uuid: 'as-blocks', timestamp: new Date().toISOString(), sessionId: S, message: { role: 'assistant', content: blocks } }) + '\n');
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const probe = cpuProbe();
  let t0;
  const r = onShortBudget((budget) => {
    t0 = Date.now();
    return spawnSync(process.execPath, [...probe.args, WL, 'hook', 'stop'], {
      cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...base, ...env, ...probe.env, ...budget },
      input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: tr, hook_event_name: 'Stop', stop_hook_active: false }),
    });
  }, 3000);
  const wall = Date.now() - t0;
  const took = probe.ms();
  t.diagnostic(`the Stop took ${Math.round(took)} ms of processor time`);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`.slice(0, 600));
  assert.ok(took < 6000, `the Stop worked on past its 6 s ceiling: ${took} ms of processor time`);
  assert.ok(inTime(wall, 6000), `the Stop ran past its 6 s ceiling: ${wall} ms, ${Math.round(took)} of them working`);
  const s = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).sessions[S];
  assert.ok(s.manual_hooks.filter((x) => !x.shown).length <= 50, `${s.manual_hooks.length} records kept`);
  assert.ok((s.manual_hooks_dropped ?? 0) >= 45000 - 50, `the older records weren't counted: ${s.manual_hooks_dropped}`);
  assert.match(r.stdout, /about \d+ more/, 'the Stop says "about N more"');
  assert.match(runWl(['status'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S } }).stdout, /about \d+ more/, 'wl status says "about N more"');
});

test('R25 a redirection takes the next word as its file: A=$(pwd)\'x y\'< bin/wl hook stop is no call; wl hook stop < /dev/null and echo {} | wl hook prompt > /dev/null are', () => {
  const repo = gitRepo('wl-r25r-');
  const tr = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999253' };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: tr, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(tr, 'Write the docs.', { sessionId: S });
  fs.appendFileSync(tr, bashLine('redirected_file', "A=$(pwd)'x y'< bin/wl hook stop") + bashLine('stdin', 'wl hook stop < /dev/null') + bashLine('stdout', 'echo {} | wl hook prompt > /dev/null'));
  assert.equal(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).code, 0);
  const got = Object.fromEntries((JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).sessions[S].manual_hooks ?? []).map((x) => [x.tool_use, x.event]));
  assert.deepEqual([got.redirected_file, got.stdin, got.stdout], [undefined, 'stop', 'prompt']);
});
