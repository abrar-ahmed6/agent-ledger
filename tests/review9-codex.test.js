// Tests first for Codex's review of master at fd81db1 (the diff since 9be2412): five P1s, one per
// requirement, WP-1/R18 to WP-1/R22. Each test's name starts with its requirement ("R18 " …), so a
// requirement's check runs only its own tests:
//   node --test --test-timeout=120000 --test-name-pattern='^R18 ' tests/review9-codex.test.js
// Every repo, ledger and transcript is a temporary one (tests/helpers.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { emptyLedger } from '../lib/store.js';
import { addAsk, newPackage, addReq, cancelReq, deferReq, pausePkg, touchSession, short } from '../lib/model.js';
import { recordAnswers } from '../lib/answers.js';
import { sweepTranscript } from '../lib/sweep.js';
import { reconcileSession } from '../lib/reconcile.js';
import { setDeadline } from '../lib/budget.js';
import { stopGate } from '../lib/gate.js';
import * as evidence from '../lib/evidence.js';
import { FIXTURES, asYoungAsAHook, confirmed, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';

asYoungAsAHook();

const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const hookEnv = (pid) => ({ WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid });

/** The Stop hook as the host runs it, for `session` with transcript `t`; its parsed output. */
function stopHook(repo, session, t, env, extra = {}) {
  const r = runWl(['hook', 'stop'], { cwd: repo, env, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false, ...extra }) });
  return JSON.parse(r.stdout || '{}');
}

/**
 * A repo whose session has a host transcript and started normally: owner(text) runs the prompt
 * hook and then records the typed event, as Claude Code does; hook() and wl() run bin/wl as the
 * host and the agent do; stop() runs the Stop hook. `env(repo)` adds variables to every hook.
 */
function host(session, pid, { env: more = () => ({}) } = {}) {
  const repo = gitRepo();
  const t = hostTranscript(repo, session);
  const env = { ...hookEnv(pid), ...more(repo) };
  const hook = (event, obj = {}, extraEnv = {}) => runWl(['hook', event], { cwd: repo, env: { ...env, ...extraEnv }, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => { const r = hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text }); typedEvent(t, text, { sessionId: session }); return r; };
  const stop = (extra = {}, extraEnv = {}) => JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false, ...extra }, extraEnv).stdout || '{}');
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, t, env, hook, wl, owner, stop, ledger: () => ledgerOf(repo) };
}

// Transcript events as Claude Code writes them.
const jsonl = (obj) => `${JSON.stringify(obj)}\n`;
const userEvent = (sessionId, uuid, timestamp, text) => jsonl({ type: 'user', uuid, timestamp, sessionId, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: text } });
const queuedEvent = (sessionId, uuid, timestamp, text) => jsonl({ type: 'attachment', uuid, timestamp, sessionId, isSidechain: false, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: text } });
const assistantEvent = (sessionId, uuid, timestamp, text) => jsonl({ type: 'assistant', uuid, timestamp, sessionId, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolUseEvent = (sessionId, uuid, timestamp, id) => jsonl({ type: 'assistant', uuid, timestamp, sessionId, isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } });
const toolResultEvent = (sessionId, uuid, timestamp, id) => jsonl({ type: 'user', uuid, timestamp, sessionId, isSidechain: false, toolUseResult: { stdout: 'ok' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const ago = (s) => new Date(Date.now() - s * 1000).toISOString();

// ---------- WP-1/R18: a first Stop never loses the ask of the turn it ends ----------

const S18 = 'sess-r18-1111';

test("R18 a first Stop on an empty ledger reads the turn it ends: its ask blocks (round 5's regression, without the earlier session)", () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S18);
  // no ledger yet, and none of this session's earlier hooks ran: the Stop is the first that works
  typedEvent(t, 'Ship the parser today.', { sessionId: S18 });
  const out = stopHook(repo, S18, t, hookEnv('999901'));
  assert.deepEqual(ledgerOf(repo).asks.map((a) => a.text), ['Ship the parser today.'], 'the turn\'s ask is captured');
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /Ship the parser today/);
});

test("R18 the reviewer's probe: transcript-start.jsonl at a first Stop on an empty ledger gives one ask and a block, with the cursor at the file's end", () => {
  const sid = 'f1e2d3c4-0000-4000-8000-000000000001'; // the fixture's own session
  const repo = gitRepo();
  const t = hostTranscript(repo, sid);
  fs.copyFileSync(path.join(FIXTURES, 'transcript-start.jsonl'), t);
  const out = stopHook(repo, sid, t, hookEnv('999902'));
  const L = ledgerOf(repo);
  assert.deepEqual(L.asks.map((a) => a.text), ['An old request from before the hooks were installed.'], 'the prompt of the turn this Stop ends');
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.deepEqual(Object.values(L.sweep).map((c) => c.offset), [fs.statSync(t).size]);
});

test('R18 only the turn a first Stop ends is new: what earlier turns said before wl existed stays history (never a flood)', () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S18);
  fs.writeFileSync(t, [
    userEvent(S18, 'u-old-1', '2026-01-05T10:00:00.000Z', 'An old request from January.'),
    assistantEvent(S18, 'a-old-1', '2026-01-05T10:00:05.000Z', 'Done.'),
    userEvent(S18, 'u-old-2', '2026-01-06T10:00:00.000Z', 'Another old request from January.'),
    assistantEvent(S18, 'a-old-2', '2026-01-06T10:00:05.000Z', 'Done too.'),
    // the turn this Stop ends: its prompt, the agent's work, and a message the owner queued meanwhile
    userEvent(S18, 'u-now', ago(40), 'Ship the parser today.'),
    toolUseEvent(S18, 'a-tool', ago(35), 'toolu_r18_tests'),
    toolResultEvent(S18, 'u-tool', ago(30), 'toolu_r18_tests'),
    queuedEvent(S18, 'q-now', ago(20), 'Also export the rows as CSV.'),
    assistantEvent(S18, 'a-now', ago(10), 'The parser ships today; the CSV export is next.'),
  ].join(''));
  const out = stopHook(repo, S18, t, hookEnv('999903'));
  assert.deepEqual(ledgerOf(repo).asks.map((a) => a.text), ['Ship the parser today.', 'Also export the rows as CSV.']);
  assert.equal(out.decision, 'block', JSON.stringify(out));
});

test("R18 a ledger first made mid-turn, by this session's own wl command, does not hide the turn's prompt from the first Stop", () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S18);
  const env = hookEnv('999904');
  typedEvent(t, 'Ship the parser today.', { sessionId: S18, timestamp: ago(5) });
  // no hook has run; the agent's first wl command makes the ledger and registers this session after the prompt
  const q = runWl(['new', 'Parser docs', '--queued', '--why', 'the owner wants the docs after the parser'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S18 } });
  assert.equal(q.code, 0, q.stderr);
  const out = stopHook(repo, S18, t, env);
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /Ship the parser today/);
});

test('R18 wl sweep, as the first read of the transcript inside a turn, keeps the ask that turn answers', () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S18);
  const env = hookEnv('999905');
  typedEvent(t, 'Ship the parser today.', { sessionId: S18, timestamp: ago(5) });
  // the first hook that works pins the transcript without reading this session's part of it (a dismissed question)
  const questions = [{ question: 'Which output?', options: [{ label: 'Grid' }, { label: 'List' }] }];
  const a = runWl(['hook', 'answer'], { cwd: repo, env, input: JSON.stringify({ session_id: S18, cwd: repo, transcript_path: t, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_r18_q', tool_input: { questions }, tool_response: { cancelled: true } }) });
  assert.equal(a.code, 0, a.stderr);
  assert.ok(ledgerOf(repo).sessions[S18]?.transcript, 'the answer hook pinned the transcript');
  const sw = runWl(['sweep'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S18 } });
  assert.equal(sw.code, 0, `${sw.stdout}${sw.stderr}`);
  assert.match(sw.stdout, /captured A-1 \(prompt, unsorted\)/);
  const out = stopHook(repo, S18, t, env);
  assert.equal(out.decision, 'block', JSON.stringify(out));
  assert.match(out.reason, /Ship the parser today/);
});

test("R18 round 7: a first read that runs short of time keeps its place, so the turn's ask is captured within a few stops and the guard never lets the hold through", () => {
  // the reviewer's probe: a 2.8 MB transcript whose turn prompt lies before its last MiB, and 1.4 s
  // left at each Stop (less than the reserve a hook keeps for its commit)
  const S = 'sess-r18-r7-1111';
  const f = path.join(tmpDir('wl-r18-r7-'), 'transcript.jsonl');
  const output = (i) => toolResultEvent(S, `u-out-${i}`, ago(50 - i), `toolu_r7_${i}`).replace('"content":"ok"', `"content":"${'z'.repeat(64 * 1024)}"`);
  const parts = [userEvent(S, 'u-older', ago(3600), 'An older request.'), assistantEvent(S, 'a-older', ago(3590), 'Done.')];
  for (let i = 0; i < 15; i++) parts.push(output(100 + i)); // about 1 MB before the prompt
  parts.push(userEvent(S, 'u-turn', ago(60), 'Ship the parser today.'));
  for (let i = 0; i < 28; i++) parts.push(output(i)); // about 1.8 MB after it
  parts.push(assistantEvent(S, 'a-turn', ago(1), 'The parser ships today.'));
  fs.writeFileSync(f, parts.join(''));
  assert.ok(fs.statSync(f).size > 2.7e6 && fs.statSync(f).size - fs.readFileSync(f, 'utf8').indexOf('u-turn') > 1024 * 1024, 'the prompt lies before the last MiB');
  const L = emptyLedger();
  touchSession(L, { session: S, pid: 1, now: Date.now() }); // wl begins now: the floor is after the turn's prompt
  Object.assign(L.sessions[S], { transcript: f, transcript_real: f, transcript_at: new Date().toISOString() });
  const actions = [];
  try {
    for (let i = 0; i < 4; i++) {
      const ctx = { session: S, pid: 1, now: Date.now() };
      setDeadline(Date.now() + 1400, 'test');
      const sw = reconcileSession(L, ctx, { session: S }); // the Stop's own read: inside the turn
      setDeadline(Infinity);
      // the hold the Stop hook gives the gate while the read is short (lib/hooks.js unreadItems)
      const cur = Object.values(L.sweep)[0];
      const unread = sw.pending || sw.unchecked ? { ref: 'transcript', state: 'unread', why: "this session's transcript was not read to its end", fix: 'wl sweep (reads it to the end), then stop again', progress: `${short(S)}@${cur?.offset ?? 'none'}` } : null;
      actions.push(stopGate(L, ctx, { stopHookActive: i > 0, mark: fs.statSync(f).size + i, unread }).action);
      if (L.asks.some((a) => a.text === 'Ship the parser today.')) break;
    }
  } finally {
    setDeadline(Infinity);
  }
  assert.deepEqual(L.asks.map((a) => a.text), ['Ship the parser today.'], `the turn's ask, within 4 stops (decisions: ${actions.join(', ')})`);
  assert.ok(!actions.includes('yield'), `the guard let the hold through: ${actions.join(', ')}`);
  assert.ok(Object.values(L.sweep)[0], 'a cursor keeps the read\'s place');
});

test('R18 round 7: a first read cut into several short attempts keeps its place and what it holds between them, and takes the turn it holds whenever it stops short', () => {
  // one 256 KiB chunk per attempt and no time left after it: the read needs many attempts
  const S = 'sess-r18-r7-2222';
  const f = path.join(tmpDir('wl-r18-r7b-'), 'transcript.jsonl');
  const output = (i) => toolResultEvent(S, `u-b-${i}`, ago(30), `toolu_r7b_${i}`).replace('"content":"ok"', `"content":"${'z'.repeat(200 * 1024)}"`);
  const parts = [userEvent(S, 'u-b-older', ago(9000), 'An older request.')];
  for (let i = 0; i < 4; i++) parts.push(output(i));
  parts.push(userEvent(S, 'u-b-turn', ago(60), 'Ship the parser today.'));
  for (let i = 4; i < 10; i++) parts.push(output(i)); // about 1.2 MB after the prompt: more than the last MiB
  fs.writeFileSync(f, parts.join(''));
  assert.ok(fs.statSync(f).size - fs.readFileSync(f, 'utf8').indexOf('u-b-turn') > 1024 * 1024, 'the prompt lies before the last MiB');
  const L = emptyLedger();
  const now = Date.now();
  touchSession(L, { session: S, pid: 1, now });
  const offsets = [];
  for (let i = 0; i < 12; i++) {
    sweepTranscript(L, { session: S, pid: 1, now: Date.now() }, { file: f, backlogFrom: new Date(now).toISOString(), current: true, maxChunk: 256 * 1024, deadline: Date.now() - 1 });
    offsets.push(L.sweep[f]?.offset);
    if (L.asks.some((a) => a.text === 'Ship the parser today.')) break;
  }
  assert.ok(L.asks.some((a) => a.text === 'Ship the parser today.'), `the turn's ask (offsets after each attempt: ${offsets.join(', ')})`);
  assert.ok(offsets.every((o, i) => o > 0 && (i === 0 || o > offsets[i - 1])), `the cursor kept its place and moved on each attempt: ${offsets.join(', ')}`);
});

test('R18 round 8: a growing transcript read past its first MiB is checked again where the last check stopped, so its current ask is captured before the guard lets the hold through', () => {
  // the reviewer's probe: a growing 35 MiB transcript, the default chunk size, 1.4 s left at each Stop
  const S = 'sess-r18-r8-1111';
  const f = path.join(tmpDir('wl-r18-r8-'), 'transcript.jsonl');
  const T0 = Date.now() - 3600 * 1000; // wl began an hour ago: every event here is newer, so it is all new
  const at = (s) => new Date(T0 + s * 1000).toISOString();
  const big = (i) => toolResultEvent(S, `u-r8-${i}`, at(100 + i), `toolu_r8_${i}`).replace('"content":"ok"', `"content":"${'z'.repeat(512 * 1024)}"`);
  const parts = [userEvent(S, 'u-r8-earlier', at(10), 'An earlier request.'), assistantEvent(S, 'a-r8-earlier', at(20), 'Done.')];
  for (let i = 0; i < 70; i++) parts.push(big(i)); // 35 MiB of tool output
  parts.push(userEvent(S, 'u-r8-turn', at(500), 'Ship the parser today.'), assistantEvent(S, 'a-r8-turn', at(510), 'Working on it.'));
  fs.writeFileSync(f, parts.join(''));
  assert.ok(fs.readFileSync(f, 'utf8').indexOf('u-r8-turn') > 32 * 1024 * 1024, 'the current ask lies past the first chunk');
  const L = emptyLedger();
  touchSession(L, { session: S, pid: 1, now: T0 });
  Object.assign(L.sessions[S], { transcript: f, transcript_real: f, transcript_at: new Date(T0).toISOString() });
  const actions = [];
  const offsets = [];
  try {
    for (let i = 0; i < 4; i++) {
      const ctx = { session: S, pid: 1, now: Date.now() };
      setDeadline(Date.now() + 1400, 'test');
      const sw = reconcileSession(L, ctx, { session: S }); // the Stop's own read
      setDeadline(Infinity);
      const cur = Object.values(L.sweep)[0];
      offsets.push(cur?.offset);
      // the hold the Stop hook gives the gate while the read is short (lib/hooks.js unreadItems)
      const unread = sw.pending || sw.unchecked ? { ref: 'transcript', state: 'unread', why: "this session's transcript was not read to its end", fix: 'wl sweep (reads it to the end), then stop again', progress: `${short(S)}@${cur?.offset ?? 'none'}` } : null;
      actions.push(stopGate(L, ctx, { stopHookActive: i > 0, mark: fs.statSync(f).size, unread }).action);
      if (L.asks.some((a) => a.text === 'Ship the parser today.')) break;
      fs.appendFileSync(f, assistantEvent(S, `a-r8-grow-${i}`, at(600 + i), 'Still working.')); // the transcript grows between Stops
    }
  } finally {
    setDeadline(Infinity);
  }
  assert.ok(L.asks.some((a) => a.text === 'An earlier request.'), 'the earlier turn\'s ask');
  assert.ok(L.asks.some((a) => a.text === 'Ship the parser today.'), `the current ask, before the guard lets the hold through (decisions: ${actions.join(', ')}; cursor after each Stop: ${offsets.join(', ')})`);
  assert.ok(!actions.includes('yield'), `the guard let the hold through: ${actions.join(', ')}`);
});

test('R18 round 9: a 16 MiB cursor an older wl kept (one digest of all it read): three short Stops read the current ask, and its one-time check is done, not started again from byte zero each time', () => {
  const S = 'sess-r18-r9-1111';
  const f = path.join(tmpDir('wl-r18-r9-'), 'transcript.jsonl');
  const T0 = Date.now() - 3600 * 1000;
  const at = (s) => new Date(T0 + s * 1000).toISOString();
  const big = (i) => toolResultEvent(S, `u-r9-${i}`, at(100 + i), `toolu_r9_${i}`).replace('"content":"ok"', `"content":"${'z'.repeat(512 * 1024)}"`);
  const parts = [userEvent(S, 'u-r9-earlier', at(10), 'An earlier request.')];
  for (let i = 0; i < 32; i++) parts.push(big(i)); // 16 MiB of tool output
  fs.writeFileSync(f, parts.join(''));
  const L = emptyLedger();
  touchSession(L, { session: S, pid: 1, now: T0 });
  const sweep = (deadline) => sweepTranscript(L, { session: S, pid: 1, now: Date.now() }, { file: f, ...(deadline ? { deadline } : {}) });
  sweep(); // the cursor at the end, then as an older wl kept it: one digest of all it read, no segments
  const cur = L.sweep[f];
  const all = crypto.createHash('sha256').update(fs.readFileSync(f).subarray(0, cur.offset)).digest('hex').slice(0, 16);
  for (const k of ['segs', 'tail', 'round']) delete cur[k];
  Object.assign(cur, { prefix: all, prefix_at: cur.offset });
  // the owner's current ask, then three short Stops (1.4 s left each), the transcript growing between them
  fs.appendFileSync(f, userEvent(S, 'u-r9-turn', at(500), 'Ship the parser today.'));
  for (let i = 0; i < 3; i++) {
    sweep(Date.now() + 1400);
    fs.appendFileSync(f, assistantEvent(S, `a-r9-${i}`, at(600 + i), 'Still working.'));
  }
  assert.deepEqual(L.asks.map((a) => a.text), ['Ship the parser today.'], 'the current ask, read once');
  assert.ok(Array.isArray(L.sweep[f].segs) && L.sweep[f].prefix === undefined, `the older cursor is checked and carried over within the three short Stops: ${JSON.stringify(Object.keys(L.sweep[f]))}`);
});

// ---------- WP-1/R19: the repeat guard lets a hold through only when it is unchanged ----------

const S19 = 'sess-r19-1111';
const T19 = Date.parse('2026-11-30T09:00:00Z');
const at19 = (ms) => ({ session: S19, pid: 1, now: T19 + ms });
/** The hold the Stop hook passes the gate while this session's transcript is not read to its end. */
const notReadToEnd = (left, readTo) => ({
  ref: 'transcript', state: 'unread', progress: `${S19.slice(0, 8)}@${readTo}`,
  why: `this session's transcript was not read to its end (${left} bytes left), so owner messages may be unread`,
  fix: 'wl sweep (reads it to the end), then stop again',
});

test("R19 the reviewer's probe: four stops whose transcript reading moves on (4096, 3072, 2048, 1024 bytes left) all block", () => {
  const L = emptyLedger();
  touchSession(L, at19(0));
  const actions = [4096, 3072, 2048, 1024].map((left, i) => {
    const mark = 10000 + i * 100; // the transcript grows between stops, and each Stop reads further
    return stopGate(L, at19(1000 + i * 2000), { stopHookActive: i > 0, mark, unread: notReadToEnd(left, mark - left) }).action;
  });
  assert.deepEqual(actions, ['block', 'block', 'block', 'block'], 'progress is a change');
  // the same hold with reading stuck where it was: three blocks, then the guard lets the stop through
  const stuck = emptyLedger();
  touchSession(stuck, at19(0));
  const still = [0, 1, 2, 3].map((i) => stopGate(stuck, at19(1000 + i * 2000), { stopHookActive: i > 0, mark: 10000 + i * 100, unread: notReadToEnd(4096 + i * 100, 5904) }).action);
  assert.deepEqual(still, ['block', 'block', 'block', 'yield']);
});

test('R19 a Stop whose transcript grows while it reads keeps holding while each read gets further, and lets the turn end once it is read', () => {
  // Deterministic on a loaded machine (a load of 500 failed it once: the fourth Stop's git call to
  // find the ledger timed out, so that hook skipped and never reached the gate). Each hook finds
  // its ledger without git (WL_LEDGER_DIR), and its clock runs 100 times slower from the process's
  // start, so its 7 s budget can't run out: every Stop reaches the gate, and only progress decides.
  const seams = tmpDir('wl-seam-');
  const clock = path.join(seams, 'slow-clock.mjs');
  fs.writeFileSync(clock, 'const t0 = Math.round(performance.timeOrigin); const real = Date.now.bind(Date);\nDate.now = () => t0 + Math.floor((real() - t0) / 100);\n');
  const steady = (repo) => ({ WL_LEDGER_DIR: path.join(repo, '.git', 'agent-ledger'), NODE_OPTIONS: `--import=${pathToFileURL(clock).href}` });
  const h = host(S19, '999911', { env: steady });
  // in the hook process, every look at the transcript's size is followed by another line from the host
  const seam = path.join(seams, 'grow-on-fstat.mjs');
  fs.writeFileSync(seam, `import fs from 'node:fs';
const file = process.env.SEAM_FILE; const sid = process.env.SEAM_SESSION; const orig = fs.fstatSync; let n = 0;
fs.fstatSync = function (fd, ...rest) {
  const st = orig.call(this, fd, ...rest);
  try {
    const f = fs.statSync(file);
    if (n < 12 && f.ino === st.ino && f.dev === st.dev) {
      n += 1;
      fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'grow-' + process.pid + '-' + n, sessionId: sid, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'still working' }] } }) + '\\n');
    }
  } catch {}
  return st;
};\n`);
  const growing = { NODE_OPTIONS: `--import=${pathToFileURL(clock).href} --import=${pathToFileURL(seam).href}`, SEAM_FILE: h.t, SEAM_SESSION: S19 };
  const actions = [];
  const outs = [];
  for (let i = 0; i < 4; i++) {
    const out = h.stop({ stop_hook_active: i > 0 }, growing);
    outs.push(out);
    actions.push(out.decision ?? 'allow');
    if (out.decision === 'block') assert.match(out.reason, /kept growing while this Stop read it/);
  }
  assert.deepEqual(actions, ['block', 'block', 'block', 'block'], `each Stop read further, so none was unchanged: ${JSON.stringify(outs).slice(0, 600)}`);
  // once nothing more arrives, the transcript is read to its end and the turn may end
  const done = h.stop({ stop_hook_active: true });
  assert.equal(done.decision, undefined, JSON.stringify(done));
});

// ---------- WP-1/R20: a negation in the quote's sentence refuses, even set off by more words ----------

const S20 = 'sess-r20-1111';
const T20 = Date.parse('2026-11-30T09:00:00Z');
const at20 = (ms) => ({ session: S20, pid: 1, now: T20 + ms });
/** WP-1 with R1 and R2, made in the turn of the owner's first message; then the owner says `said`. */
function said20(...said) {
  const L = emptyLedger();
  touchSession(L, at20(0));
  confirmed(addAsk(L, at20(0), { text: 'Make the two deliverables.', source: 'prompt', capture: 'hook' }).ask);
  newPackage(L, at20(10), { title: 'Two deliverables', from: ['A-1'] });
  addReq(L, at20(20), 'WP-1', { text: 'first deliverable' });
  addReq(L, at20(30), 'WP-1', { text: 'second deliverable' });
  said.forEach((text, i) => confirmed(addAsk(L, at20(100 + i), { text, source: 'prompt', capture: 'hook' }).ask));
  return { L, c: at20(200), R: (n) => L.packages[0].requirements[n - 1] };
}
const refusedSaying = (...res) => (e) => res.every((re) => re.test(e.message)) && !/--owner "cancel WP-1\/R1"/.test(e.message);

test("R20 the reviewer's case: \"cancel WP-1/R1\" cut out of \"Please don't ever, ever cancel WP-1/R1.\" cancels nothing, in the model and through wl cancel", () => {
  const { L, c, R } = said20("Please don't ever, ever cancel WP-1/R1.");
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), refusedSaying(/don't ever/, /ask the owner to say it again/));
  assert.equal(R(1).state, 'open');
  assert.deepEqual(L.approvals ?? [], []);
  // the same through the CLI, with the owner's message confirmed by the session's own transcript
  const h = host(S20, '999931');
  h.owner('Make the two deliverables.');
  assert.equal(h.wl('new', 'Two deliverables', '--from', 'A-1').code, 0);
  assert.equal(h.wl('req', 'WP-1', 'first deliverable').code, 0);
  h.owner("Please don't ever, ever cancel WP-1/R1.");
  const r = h.wl('cancel', 'WP-1/R1', '--owner', 'cancel WP-1/R1');
  assert.notEqual(r.code, 0, `cancelled on a negated instruction:\n${r.stdout}`);
  assert.match(r.stderr, /ask the owner to say it again/);
  assert.equal(h.ledger().packages[0].requirements[0].state, 'open');
});

test('R20 a negation set off by "ever", "under any circumstances" and the like refuses defer, pause and cancel', () => {
  const { L, c, R } = said20(
    'Do not under any circumstances, cancel WP-1/R1.',
    "Please don't ever, ever defer WP-1/R2.",
    "Don't you ever, ever pause WP-1 while the demo runs.",
  );
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), refusedSaying(/under any circumstances/, /ask the owner to say it again/));
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'defer WP-1/R2' }), refusedSaying(/ever/, /ask the owner to say it again/));
  assert.throws(() => pausePkg(L, c, 'WP-1', { owner: 'pause WP-1 while the demo runs' }), refusedSaying(/ever/, /ask the owner to say it again/));
  assert.deepEqual([R(1).state, R(2).state, L.packages[0].state], ['open', 'open', 'active']);
});

test("R20 a negation further from the operation in the quote's sentence leaves wl unsure, so it refuses; what negates something else still approves", () => {
  const { L, c, R } = said20(
    "I don't want you to ever, ever cancel WP-1/R1.",
    "Please don't you ever under any circumstances defer WP-1/R2.",
  );
  assert.throws(() => cancelReq(L, c, 'WP-1/R1', { owner: 'cancel WP-1/R1' }), refusedSaying(/ask the owner to say it again/));
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: 'defer WP-1/R2' }), refusedSaying(/ask the owner to say it again/));
  assert.throws(() => deferReq(L, c, 'WP-1/R2', { owner: "Please don't you ever under any circumstances defer WP-1/R2" }), refusedSaying(/ask the owner to say it again/));
  assert.deepEqual([R(1).state, R(2).state], ['open', 'open']);
  // a negation that is about something else, before an instruction of its own, is no refusal
  const ok = said20("Don't worry about the tests, cancel WP-1/R2 for now.", "We don't need the CSV export, cancel WP-1/R1.");
  cancelReq(ok.L, ok.c, 'WP-1/R2', { owner: 'cancel WP-1/R2 for now' });
  cancelReq(ok.L, ok.c, 'WP-1/R1', { owner: 'cancel WP-1/R1' });
  assert.deepEqual([ok.R(1).state, ok.R(2).state], ['cancelled', 'cancelled']);
});

// ---------- WP-1/R21: a confirmed owner message is timed by its own event in the transcript ----------

const S21 = 'sess-r21-1111';
const T21 = Date.parse('2026-11-30T09:00:00Z');
const at21 = (ms) => ({ session: S21, pid: 1, now: T21 + ms });
/** Turn 1 (A-1 at +0) founds WP-1 with R1 and R2; turn 2 (A-2 at +1000) founds R3 at +1010. */
function turns21() {
  const L = emptyLedger();
  touchSession(L, at21(0));
  confirmed(addAsk(L, at21(0), { text: 'Make the two deliverables.', source: 'prompt', capture: 'hook' }).ask);
  newPackage(L, at21(10), { title: 'Two deliverables', from: ['A-1'] });
  addReq(L, at21(20), 'WP-1', { text: 'first deliverable' });
  addReq(L, at21(30), 'WP-1', { text: 'second deliverable' });
  confirmed(addAsk(L, at21(1000), { text: 'Also add a third deliverable.', source: 'prompt', capture: 'hook' }).ask);
  addReq(L, at21(1010), 'WP-1', { text: 'third deliverable' });
  return { L, R: (n) => L.packages[0].requirements[n - 1] };
}
const Q21 = [{ question: 'What about the old plan?', options: [{ label: 'Cancel it' }, { label: 'Keep it' }] }];
const A21 = { 'What about the old plan?': 'Cancel it' };

test("R21 the reviewer's case: an answer the hook recorded after R3 was made, confirmed by a transcript event from before R3's turn, can't cancel R3", () => {
  const { L, R } = turns21();
  recordAnswers(L, at21(1050), { toolUseId: 'toolu_r21', questions: Q21, answers: A21 }); // the hook: provisional, after R3
  recordAnswers(L, at21(1100), { toolUseId: 'toolu_r21', eventId: 'ev-r21', at: T21 + 500, questions: Q21, answers: A21, via: 'sweep' });
  const row = L.asks.find((a) => a.source === 'answer');
  assert.ok(row.confirmed, 'the transcript confirmed it');
  assert.equal(row.at, new Date(T21 + 500).toISOString(), "its time is its own event's in the transcript, not the hook's");
  assert.throws(() => cancelReq(L, at21(2000), 'WP-1/R3', { owner: 'Cancel it' }), /before WP-1\/R3 existed/);
  assert.equal(R(3).state, 'open');
  cancelReq(L, at21(2000), 'WP-1/R1', { owner: 'Cancel it' }); // R1 was made before the answer: it may
  assert.equal(R(1).state, 'cancelled');
});

test('R21 an answer the hook recorded, confirmed by a transcript event with no time, approves nothing that depends on time', () => {
  const { L, R } = turns21();
  recordAnswers(L, at21(1050), { toolUseId: 'toolu_r21', questions: Q21, answers: A21 });
  recordAnswers(L, at21(1100), { toolUseId: 'toolu_r21', eventId: 'ev-r21', at: null, questions: Q21, answers: A21, via: 'sweep' });
  const row = L.asks.find((a) => a.source === 'answer');
  assert.ok(row.confirmed);
  assert.equal(row.at_unknown, true);
  assert.throws(() => cancelReq(L, at21(2000), 'WP-1/R3', { owner: 'Cancel it' }), /records no time for A-\d+/);
  assert.throws(() => cancelReq(L, at21(2000), 'WP-1/R1', { owner: 'Cancel it' }), /records no time for A-\d+/);
  assert.deepEqual([R(1).state, R(3).state], ['open', 'open']);
});

test('R21 a typed prompt the hook captured is timed by the transcript event that confirms it too, or by none when that event has none', () => {
  for (const when of ['before turn 2', 'no time']) {
    const { L, R } = turns21();
    const f = path.join(tmpDir(), 'pairing.jsonl');
    fs.writeFileSync(f, '');
    sweepTranscript(L, at21(1020), { file: f }); // first contact
    addAsk(L, at21(1050), { text: 'Cancel the third deliverable now.', source: 'prompt', capture: 'hook', mark: 0 });
    const ev = { type: 'user', uuid: `ev-${when.replace(/ /g, '-')}`, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: 'Cancel the third deliverable now.' } };
    if (when === 'before turn 2') ev.timestamp = new Date(T21 + 500).toISOString();
    fs.appendFileSync(f, jsonl(ev));
    sweepTranscript(L, at21(1100), { file: f });
    const a = L.asks.find((x) => x.text === 'Cancel the third deliverable now.');
    assert.ok(a.confirmed, `${when}: the transcript confirmed the hook's capture`);
    assert.throws(() => cancelReq(L, at21(2000), 'WP-1/R3', { owner: 'Cancel the third deliverable now' }), when === 'no time' ? /records no time for A-\d+/ : /before WP-1\/R3 existed/, when);
    assert.equal(R(3).state, 'open', when);
  }
});

test("R21 end to end: the answer hook runs after R2 is made in turn 2, the transcript's record of that answer is dated in turn 1, and wl cancel refuses", () => {
  const h = host(S21, '999941');
  h.owner('Make the two deliverables.');
  const said = Date.now(); // the answer's own time, as the transcript will record it: in turn 1
  assert.equal(h.wl('new', 'Deliverables', '--from', 'A-1').code, 0);
  assert.equal(h.wl('req', 'WP-1', 'first deliverable').code, 0);
  h.owner('Also add a second deliverable.');
  assert.equal(h.wl('req', 'WP-1', 'second deliverable').code, 0); // R2, made in turn 2
  const a = h.hook('answer', { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_r21_e2e', tool_input: { questions: Q21 }, tool_response: { questions: Q21, answers: A21 } });
  assert.equal(a.code, 0, a.stderr);
  fs.appendFileSync(h.t, jsonl({
    type: 'user', uuid: 'res-r21-e2e', timestamp: new Date(said).toISOString(), sessionId: S21, isSidechain: false, toolUseResult: { questions: Q21, answers: A21 },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r21_e2e', content: 'answered' }] },
  }));
  const r = h.wl('cancel', 'WP-1/R2', '--owner', 'Cancel it');
  assert.notEqual(r.code, 0, `cancelled on an answer from before R2's turn:\n${r.stdout}`);
  assert.match(r.stderr, /before WP-1\/R2 existed/);
  assert.equal(h.ledger().packages[0].requirements[1].state, 'open');
});

test('R21 round 7: an answer an older wl confirmed with the hook\'s time approves nothing that depends on time, also when its event is read again', () => {
  for (const replay of [false, true]) {
    const { L, R } = turns21();
    recordAnswers(L, at21(1050), { toolUseId: 'toolu_r21_old', questions: Q21, answers: A21 }); // the hook, after R3 was made
    const row = L.asks.find((a) => a.source === 'answer');
    // what fd81db1's sweep recorded on confirming it: the transcript's ids, and the hook's time kept
    row.confirmed = { via: 'transcript', tool_use_id: 'toolu_r21_old', uuid: 'ev-r21-old', at: new Date(T21 + 1100).toISOString() };
    // the original event, dated in turn 1, read again (a transcript replay on the current code)
    if (replay) recordAnswers(L, at21(1200), { toolUseId: 'toolu_r21_old', eventId: 'ev-r21-old', at: T21 + 500, questions: Q21, answers: A21, via: 'sweep' });
    assert.throws(() => cancelReq(L, at21(2000), 'WP-1/R3', { owner: 'Cancel it' }), /can't tell whether it was said in time|before WP-1\/R3 existed/, `replay ${replay}`);
    assert.equal(R(3).state, 'open', `replay ${replay}`);
  }
  // an answer the current code confirms, dated after R3's turn began, still approves R3
  const { L, R } = turns21();
  recordAnswers(L, at21(1050), { toolUseId: 'toolu_r21_new', questions: Q21, answers: A21 });
  recordAnswers(L, at21(1100), { toolUseId: 'toolu_r21_new', eventId: 'ev-r21-new', at: T21 + 1040, questions: Q21, answers: A21, via: 'sweep' });
  cancelReq(L, at21(2000), 'WP-1/R3', { owner: 'Cancel it' });
  assert.equal(R(3).state, 'cancelled');
});

// ---------- WP-1/R22: the fingerprint clears both index flags of a file that has both ----------

const S22 = 'sess-r22-1111';
const TITLE = "grep -qx '# test repo' README.md";

test('R22 an edit under assume-unchanged and skip-worktree together counts by its real bytes: in the snapshot, at close and at verify', () => {
  const repo = gitRepo();
  // a repo has other files too, so `git add -A` matches more than the flagged one and says nothing about it
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'notes\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'notes');
  const wl = (...args) => runWl(args, { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: S22 } });
  assert.equal(wl('new', 'Both flags').code, 0);
  assert.equal(wl('req', 'WP-1', 'the readme has its title', '--check', TITLE).code, 0);
  assert.equal(wl('verify', 'R1', '--run').code, 0);
  // both flags on one file, one per call: git ls-files -v tags it "s"
  git(repo, 'update-index', '--assume-unchanged', 'README.md');
  git(repo, 'update-index', '--skip-worktree', 'README.md');
  assert.equal(git(repo, 'ls-files', '-v', 'README.md'), 's README.md');
  fs.writeFileSync(path.join(repo, 'README.md'), 'broken\n');
  assert.equal(git(repo, 'status', '--porcelain'), '', 'git status shows nothing');
  const snap = evidence.snapshot(repo, { commit: false });
  assert.equal(snap.error, undefined, snap.error);
  assert.notEqual(snap.tree, git(repo, 'rev-parse', 'HEAD^{tree}'), 'the snapshot holds README.md as it is on disk');
  const close = wl('close', 'WP-1');
  assert.equal(close.code, 1, `closed on bytes the check fails:\n${close.stdout}`);
  assert.match(close.stdout, /R1: stale/);
  const v = wl('verify', 'R1', '--run');
  assert.equal(v.code, 1, `the check ran on the index's copy, not the file:\n${v.stdout}`);
  assert.equal(ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run.exit, 1);
  assert.equal(git(repo, 'ls-files', '-v', 'README.md'), 's README.md', 'the real index keeps both flags');
});
