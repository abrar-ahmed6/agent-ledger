// Regression tests for review round 2 (docs/review-codex-pilot-fixes.md).
// Each test failed on the code before its fix (see docs/pilot-results.md, Review round 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, unmarkedDir, onThisMac } from './helpers.js';

const S1 = 'sess-1111-aaaa';

// Every wait in these tests is bounded: a missing signal fails the test instead of hanging it.
async function waitFor(cond, what, ms = 60000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
void waitFor;

// ---------- force flags ----------

test('R2 force flags: TMPDIR alone never makes a ledger a test ledger; the harness marker does', () => {
  const prompt = (cwd, env) => runWl(['hook', 'prompt'], {
    cwd, env: { WL_CMD: 'wl', ...env },
    input: JSON.stringify({ session_id: S1, cwd, hook_event_name: 'UserPromptSubmit', prompt: 'an unattended run inherited the flag' }),
  });
  // a stand-in for a real project: no harness marker above it, and TMPDIR pointed at it
  const proj = gitRepo('wl-proj-', unmarkedDir());
  for (const flag of ['WL_FORCE_ATTENDED', 'EVAL_WL_FORCE_ATTENDED']) {
    const r = prompt(proj, { [flag]: '1', TMPDIR: proj });
    assert.deepEqual([r.code, r.stdout], [0, ''], flag);
  }
  assert.equal(fs.existsSync(path.join(proj, '.git', 'agent-ledger')), false, 'nothing was captured');
  // under a directory the test harness created and marked, the flag acts
  const marked = gitRepo();
  assert.match(prompt(marked, { WL_FORCE_ATTENDED: '1' }).stdout, /captured A-1/);
});

// ---------- secrets: mask the whole value before any clipping ----------

const longQuoted = (name = 'DB_PASSWORD') => `${name}="${'alpha '.repeat(150)}omega"`;

test('R2 secrets: a long quoted password is masked whole before it is clipped', async () => {
  const { clip } = await import('../lib/model.js');
  const shown = clip(`config: ${longQuoted()} and more`, 80);
  assert.doesNotMatch(shown, /alpha|omega/, shown);
  assert.match(shown, /«masked»/);
});

test('R2 secrets: a key split across the clip boundary never shows a fragment', async () => {
  // guard (did not reproduce): the old clip masked a window 400 characters wider than its output
  const { clip } = await import('../lib/model.js');
  const key = 'Zq7wX2mN9pL4kR8tY3vB6cF1hJ5dS0gA'; // 32 characters, letters and digits
  for (let cut = 60; cut <= 100; cut += 5) {
    const text = `${'w'.repeat(cut - 10)} key ${key} tail`;
    const shown = clip(text, 80);
    assert.doesNotMatch(shown, new RegExp(key.slice(0, 8)), `cut ${cut}: ${shown}`);
  }
});

test('R2 secrets: a long quoted secret in an answer note never reaches the injected context', () => {
  const repo = gitRepo();
  const r = runWl(['hook', 'answer'], {
    cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999981' },
    input: JSON.stringify({
      session_id: S1, cwd: repo, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_q1',
      tool_input: { questions: [{ question: 'Which database?', options: [{ label: 'Staging' }, { label: 'Production' }] }] },
      tool_response: { answers: { 'Which database?': `Staging, and use ${longQuoted('PGPASSWORD')}` } },
    }),
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /captured as A-/);
  assert.doesNotMatch(r.stdout, /alpha|omega/, r.stdout);
});

test('R2 secrets: a check-output tail never shows part of a long quoted secret', async () => {
  const { runCheck } = await import('../lib/evidence.js');
  const repo = gitRepo();
  // the opening quote sits far before the 2 KB tail (and before the old 8 KB mask window)
  const script = `const q = String.fromCharCode(34);
process.stdout.write('filler line\\n'.repeat(900));
process.stdout.write('export PASSWORD=' + q + 'x y '.repeat(3000) + q + '\\n');
process.stdout.write('done\\n');`;
  fs.writeFileSync(path.join(repo, 'print.mjs'), script);
  const run = runCheck('node print.mjs', repo);
  assert.equal(run.exit, 0);
  assert.doesNotMatch(run.out_tail, /x y x y/, run.out_tail.slice(-200));
  assert.match(run.out_tail, /«masked»/);
  assert.match(run.out_tail, /done\n$/);
});

// ---------- answers: shapes and identities ----------

const colourQ = [{ question: 'Colour?', options: [{ label: 'Blue' }, { label: 'Green' }] }];

test('R2 answers: a non-string answer value is an unknown shape, never a dismissal', async () => {
  const { answerShape } = await import('../lib/answers.js');
  // a list of the labels picked is a multi-select answer (WP-21/R1); a list with an item that is not text is not
  assert.equal(answerShape({ questions: colourQ }, { answers: { 'Colour?': ['Blue', 7] } }).kind, 'unknown');
  assert.equal(answerShape({ questions: colourQ }, { answers: { 'Colour?': { label: 'Blue' } } }).kind, 'unknown');
  assert.equal(answerShape({ questions: colourQ }, { answers: { 'Colour?': 7 } }).kind, 'unknown');
  // answers keyed by a question that was never asked are not silently dropped either
  assert.equal(answerShape({ questions: colourQ }, { answers: { unrelated: 'Blue' } }).kind, 'unknown');
  // a real dismissal and a real answer keep their meaning
  assert.equal(answerShape({ questions: colourQ }, { answers: {} }).kind, 'dismissed');
  assert.equal(answerShape({ questions: colourQ }, { answers: { 'Colour?': 'Blue' } }).kind, 'answers');
  // and the hook says so instead of recording a dismissal
  const repo = gitRepo();
  const r = runWl(['hook', 'answer'], {
    cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' },
    input: JSON.stringify({ session_id: S1, cwd: repo, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_arr', tool_input: { questions: colourQ }, tool_response: { answers: { 'Colour?': ['Blue', 7] } } }),
  });
  assert.match(JSON.parse(r.stdout).systemMessage, /unexpected shape/);
});

test('R2 answers: answers without a tool-use id never collide across sessions', async () => {
  const { recordAnswers } = await import('../lib/answers.js');
  const { emptyLedger } = await import('../lib/store.js');
  const L = emptyLedger();
  const t = Date.parse('2026-11-28T03:00:00Z');
  recordAnswers(L, { session: 'one', now: t }, { questions: colourQ, answers: { 'Colour?': 'Blue' } });
  recordAnswers(L, { session: 'two', now: t + 1 }, { questions: colourQ, answers: { 'Colour?': 'Green' } });
  // the same session asked the same question again later and got the same answer: still two events
  recordAnswers(L, { session: 'one', now: t + 60000 }, { questions: colourQ, answers: { 'Colour?': 'Blue' } });
  assert.deepEqual(L.asks.map((a) => [a.session, a.answer]), [['one', 'Blue'], ['two', 'Green'], ['one', 'Blue']]);
});

test('R2 answers: a missing tool-use id is reported by the hook', () => {
  const repo = gitRepo();
  const r = runWl(['hook', 'answer'], {
    cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' },
    input: JSON.stringify({ session_id: S1, cwd: repo, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: colourQ }, tool_response: { answers: { 'Colour?': 'Green' } } }),
  });
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /no tool_use_id/);
  // review round 4: no wait asked this question, so the answer is captured unsorted
  assert.match(out.hookSpecificOutput.additionalContext, /captured as A-1 \(Green\)/);
});

test('R2 answers: the sweep pairs a fallback-id answer with its transcript record instead of duplicating it', async () => {
  const { recordAnswers } = await import('../lib/answers.js');
  const { sweepTranscript } = await import('../lib/sweep.js');
  const { emptyLedger } = await import('../lib/store.js');
  const { tmpDir } = await import('./helpers.js');
  const file = path.join(tmpDir(), 't.jsonl');
  fs.writeFileSync(file, '');
  const L = emptyLedger();
  const c = { session: S1, now: Date.parse('2026-11-28T03:00:00Z') };
  sweepTranscript(L, c, { file });
  recordAnswers(L, c, { questions: colourQ, answers: { 'Colour?': 'Green' } }); // the hook, without an id
  const result = (answers) => JSON.stringify({ type: 'user', uuid: 'u-ans', timestamp: '2026-11-28T03:00:01Z', isSidechain: false,
    toolUseResult: { questions: colourQ, answers }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_real', content: 'x' }] } }) + '\n';
  fs.appendFileSync(file, result({ 'Colour?': 'Green' }));
  sweepTranscript(L, { ...c, now: c.now + 2000 }, { file });
  assert.equal(L.asks.length, 1, 'one answer, one ask');
  assert.match(L.asks[0].twin_of, /^toolu_real#q[0-9a-f]{12}$/, 'review round 4: the id names the question by its text');
  // an odd shape in the transcript is surfaced, not skipped
  fs.appendFileSync(file, result({ 'Colour?': ['Blue', 7] }).replace('u-ans', 'u-ans2').replace('toolu_real', 'toolu_odd'));
  const r = sweepTranscript(L, { ...c, now: c.now + 4000 }, { file });
  assert.equal(r.unreadable.length, 1);
  assert.match(r.unreadable[0].excerpt, /unexpected shape/);
});

// ---------- waits: only the owner's own messages advance the owner clock ----------

test('R2 waits: machine wake-ups and notifications do not end a wait on the owner', () => {
  const repo = gitRepo();
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999982' };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S1, cwd: repo, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S1 } });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Restyle the toggle; ask me which accent colour first.' });
  wl('new', 'Toggle', '--from', 'A-1');
  wl('req', 'WP-1', 'accent colour');
  assert.equal(wl('wait', 'R1', 'Blue or green?').code, 0);
  // the host wakes the agent: a loop wake-up, then a background task's notification
  hook('prompt', { hook_event_name: 'UserPromptSubmit', source: 'loop_wakeup', prompt: 'Check the build again.' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>\n<task-id>b7</task-id>\n<status>completed</status>\n</task-notification>' });
  const r = hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const out = r.stdout ? JSON.parse(r.stdout) : {};
  assert.notEqual(out.decision, 'block', `the wait was ended by a machine prompt: ${r.stdout}`);
  assert.match(out.systemMessage ?? '', /waiting on you: WP-1\/R1/);
  // the owner's own next message does end it
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Green.' });
  assert.equal(JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout).decision, 'block');
});

// ---------- transcript capture edge cases ----------

const userLine = (uuid, ts, text) => JSON.stringify({ type: 'user', uuid, timestamp: ts, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: text } }) + '\n';

async function sweeper(t0 = Date.parse('2026-11-28T10:00:00Z')) {
  const { sweepTranscript } = await import('../lib/sweep.js');
  const { emptyLedger } = await import('../lib/store.js');
  const { tmpDir } = await import('./helpers.js');
  const file = path.join(tmpDir(), 't.jsonl');
  const L = emptyLedger();
  let n = 0;
  const sweep = () => sweepTranscript(L, { session: S1, pid: 1, now: t0 + 1000 * ++n }, { file });
  return { file, L, sweep, t0, texts: () => L.asks.map((a) => a.text) };
}

test('R2 transcript: a same-inode rewrite that keeps the line at the cursor is still caught', async () => {
  const { file, sweep, texts } = await sweeper();
  const anchor = JSON.stringify({ type: 'assistant', uuid: 'a-1', message: { content: [{ type: 'text', text: 'ok' }] } }) + '\n';
  fs.writeFileSync(file, userLine('old', '2026-11-28T09:00:00Z', 'old') + anchor);
  sweep(); // first contact: history stays history
  const ino = fs.statSync(file).ino;
  // rewritten in place: same inode, same size, the anchor line untouched, a new event before it
  fs.writeFileSync(file, userLine('new', '2026-11-28T10:00:30Z', 'new') + anchor);
  assert.equal(fs.statSync(file).ino, ino);
  const r = sweep();
  assert.equal(r.replaced, true);
  assert.deepEqual(texts(), ['new']);
});

test('R2 transcript: a replay longer than one chunk keeps the first-contact cutoff', async () => {
  const { file, sweep, texts } = await sweeper();
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'a-0' }) + '\n');
  sweep();
  const big = JSON.stringify({ type: 'assistant', uuid: 'a-big', x: 'a'.repeat(16 * 1024 * 1024) }) + '\n';
  // a replacement file: two 16 MiB rows (more than one 32 MiB chunk), then an event from before first contact
  const tmp = `${file}.new`;
  fs.writeFileSync(tmp, big + big + userLine('hist', '2026-11-28T09:00:00Z', 'An old ask from before the hooks'));
  fs.renameSync(tmp, file);
  for (let i = 0; i < 4; i++) sweep();
  assert.deepEqual(texts(), [], 'history stays history after the first chunk too');
});

test('R2 transcript: a single line longer than a chunk does not stall capture', async () => {
  const { file, L, sweep, texts } = await sweeper();
  fs.writeFileSync(file, '');
  sweep();
  fs.appendFileSync(file, JSON.stringify({ type: 'user', uuid: 't-huge', toolUseResult: { stdout: 'y' }, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'z'.repeat(33 * 1024 * 1024) }] } }) + '\n');
  fs.appendFileSync(file, userLine('u-after', '2026-11-28T10:00:40Z', 'An owner ask after the huge row'));
  for (let i = 0; i < 3; i++) sweep();
  assert.deepEqual(texts(), ['An owner ask after the huge row']);
  assert.equal(L.sweep[file].offset, fs.statSync(file).size);
});

test('R2 transcript: first contact in the middle of a line does not drop that line', async () => {
  const { file, sweep, texts } = await sweeper();
  const line = userLine('one', '2026-11-28T10:00:05Z', 'An owner ask written as first contact happens');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'a-0' }) + '\n' + line.slice(0, -20));
  sweep(); // first contact while the line is half written
  fs.appendFileSync(file, line.slice(-20));
  sweep();
  assert.deepEqual(texts(), ['An owner ask written as first contact happens']);
});

// ---------- capture: separate events stay separate; dedupe is scoped by provenance ----------

function hookRepo() {
  const repo = gitRepo();
  const t = path.join(repo, '.t.jsonl');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.t.jsonl\n');
  fs.writeFileSync(t, '');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999983' };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, ...obj }) });
  const say = (text) => hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text, source: 'user' });
  const record = (uuid, text) => fs.appendFileSync(t, userLine(uuid, new Date().toISOString(), text));
  const ledger = async () => (await import('../lib/store.js')).readLedger((await import('../lib/store.js')).ledgerPaths(path.join(repo, '.git', 'agent-ledger')));
  return { repo, t, hook, say, record, ledger };
}

test('R2 merges: equal submissions at the same transcript size stay two asks until the transcript decides', async () => {
  const { hook, say, record, ledger } = hookRepo();
  say('yes');
  say('yes'); // a second submission before the host wrote the first one: the same transcript size
  assert.equal((await ledger()).asks.filter((a) => a.text === 'yes').length, 2, 'not merged before reconciliation');
  record('e-1', 'yes');
  record('e-2', 'yes');
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const yes = (await ledger()).asks.filter((a) => a.text === 'yes');
  assert.deepEqual(yes.map((a) => [a.uuid, a.status]), [['e-1', 'approval'], ['e-2', 'approval']]);
});

test('R2 merges: one submission seen by two hook registrations is resolved as one by the transcript', async () => {
  const { hook, say, record, ledger } = hookRepo();
  say('Add a dark mode toggle to Settings.');
  say('Add a dark mode toggle to Settings.'); // the same submission, a second registration
  record('e-1', 'Add a dark mode toggle to Settings.');
  const r = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout);
  const asks = (await ledger()).asks;
  assert.deepEqual(asks.map((a) => [a.id, a.uuid ?? null, a.status, a.dup_of ?? null]), [['A-1', 'e-1', 'unsorted', null], ['A-2', null, 'duplicate', 'A-1']]);
  assert.match(r.reason, /1 open item/, 'the duplicate does not gate');
});

test('R2 import dedupe: an authentic import is not suppressed by an earlier wl add row with its ref', async () => {
  const { addAsk } = await import('../lib/model.js');
  const { emptyLedger } = await import('../lib/store.js');
  const L = emptyLedger();
  const c = { session: S1, now: Date.parse('2026-11-28T03:00:00Z') };
  addAsk(L, c, { text: 'Local draft of the pick', source: 'review-page', ref: 'r1', capture: 'cli' });
  const imported = addAsk(L, { ...c, now: c.now + 1000 }, { text: 'Owner review text', source: 'review-page', ref: 'r1', capture: 'hook' });
  assert.equal(imported.dup, null);
  assert.equal(imported.ask.id, 'A-2');
  assert.equal(L.asks[0].status, 'duplicate', 'the agent-typed row gives way to the real record');
  assert.equal(L.asks[0].dup_of, 'A-2');
  // the same record imported again is still one ask; the same wl add again is still one row
  assert.equal(addAsk(L, c, { text: 'Owner review text', source: 'review-page', ref: 'r1', capture: 'hook' }).dup, 'ref');
  assert.equal(addAsk(L, c, { text: 'Local draft of the pick', source: 'review-page', ref: 'r1', capture: 'cli' }).dup, 'ref');
});

// ---------- lock: dead-holder recovery where only one reclaimer can win ----------

const STORE_URL = new URL('../lib/store.js', import.meta.url).href;
const realBin = (name) => {
  for (const d of String(process.env.PATH).split(path.delimiter)) {
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (!f.includes('wl-shim')) return f; } catch { /* next */ }
  }
  throw new Error(`no ${name} on PATH`);
};

/**
 * A `ps` that, for a process given WL_TEST_PS_GATE, waits for that file before answering (bounded).
 * Review round 3: where the real ps cannot run (a sandbox that denies it: Codex's gives EPERM), or
 * there is none, it answers for one pid only, WL_TEST_PS_SELF_PID (the test runner, which knows its
 * own start time), and writes WL_TEST_PS_NOTE so the test says so. For any other pid it fails as
 * the real ps did, and wl then treats that holder as possibly alive, as it must.
 */
async function gatedPs() {
  const { tmpDir } = await import('./helpers.js');
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  let real = '';
  try { real = realBin('ps'); } catch { /* none to be found: only the fallback answers */ }
  fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
if [ -n "$WL_TEST_PS_GATE" ]; then
  : > "$WL_TEST_PS_GATE.waiting"
  i=0; while [ ! -f "$WL_TEST_PS_GATE" ] && [ $i -lt 1500 ]; do sleep 0.01; i=$((i+1)); done
fi
out=''; rc=127
if [ -n "${real}" ]; then out=$("${real}" "$@" 2>/dev/null); rc=$?; fi
if [ $rc -ne 0 ] && [ -n "$WL_TEST_PS_SELF_PID" ] && [ "$4" = "$WL_TEST_PS_SELF_PID" ]; then
  [ -n "$WL_TEST_PS_NOTE" ] && printf 'ps at "%s" exited %s\\n' "${real || 'none found'}" "$rc" >> "$WL_TEST_PS_NOTE"
  out="$WL_TEST_PS_SELF_LSTART"; rc=0
fi
[ $rc -eq 0 ] && printf '%s\\n' "$out"
[ -n "$WL_TEST_PS_GATE" ] && : > "$WL_TEST_PS_GATE.done"
exit $rc
`, { mode: 0o755 });
  return bin;
}

/** ps's lstart format for a time: "Sun Nov 29 01:02:03 2026" (local time). */
function lstart(ms) {
  const d = new Date(ms);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
}
/** For the ps shim: this test process's own pid and start time, given when ps itself can't run; `note` records it. */
const psSelf = (note) => ({ WL_TEST_PS_SELF_PID: String(process.pid), WL_TEST_PS_SELF_LSTART: lstart(Math.round(performance.timeOrigin)), WL_TEST_PS_NOTE: note });

/** A writer process: update() that pushes `id`; optional seams run inside its critical section. */
function writer(dir, id, { env = {}, fnBody = '', beforeRename = '' } = {}) {
  return import('node:child_process').then(({ spawn }) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { ledgerPaths, update } from ${JSON.stringify(STORE_URL)};
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const p = ledgerPaths(${JSON.stringify(dir)});
      update(p, (L) => { ${fnBody}; L.asks.push({ id: ${JSON.stringify(id)} }); }, {
        waitMs: 20000, beforeRename: () => { ${beforeRename} },
      });`], { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
    const done = new Promise((r) => child.on('exit', (code) => r(code)));
    return { child, done };
  });
}

test('R2 lock: a delayed reclaimer of a dead holder never moves the lock a newer writer holds', async (t) => {
  const { tmpDir } = await import('./helpers.js');
  const { update, ledgerPaths, readLedger } = await import('../lib/store.js');
  const work = tmpDir();
  const dir = path.join(work, 'agent-ledger');
  const p = ledgerPaths(dir);
  update(p, (L) => { L.asks.push({ id: 'seed' }); });
  // a dead holder: a live pid with another start time (the pid was reused), so judging it needs ps
  fs.mkdirSync(p.lock);
  fs.writeFileSync(path.join(p.lock, 'owner'), JSON.stringify({ pid: process.pid, start: 1000, token: 'dead-holder-token' }));
  const bin = await gatedPs();
  const gate = path.join(work, 'gate');
  const note = path.join(work, 'ps-note');
  const f = (n) => JSON.stringify(path.join(work, n));
  // R2 judges the dead holder, then is held inside ps until the gate opens
  const r2 = await writer(dir, 'R2', { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, WL_TEST_PS_GATE: gate, ...psSelf(note) } });
  let r1;
  try {
    await waitFor(() => fs.existsSync(`${gate}.waiting`), 'R2 to judge the dead holder');
    // R1 recovers the lock normally, then stalls inside its critical section, recording the lock's identity
    r1 = await writer(dir, 'R1', {
      env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...psSelf(note) }, // the shim, ungated (review round 3)
      fnBody: `fs.writeFileSync(${f('r1-lock')}, JSON.stringify((({ ino, ctimeMs }) => ({ ino, ctimeMs }))(fs.statSync(p.lock))))`,
      beforeRename: `fs.writeFileSync(${f('r1-in')}, 'x');
        for (let i = 0; i < 1000 && !fs.existsSync(${f('r2-tried')}); i++) sleep(10);
        let now = null; try { const s = fs.statSync(p.lock); now = { ino: s.ino, ctimeMs: s.ctimeMs }; } catch {}
        fs.writeFileSync(${f('r1-after')}, JSON.stringify(now));`,
    });
    await waitFor(() => fs.existsSync(path.join(work, 'r1-in')), 'R1 to hold the recovered lock');
    fs.writeFileSync(gate, 'go'); // R2 now acts on its old judgement
    await waitFor(() => fs.existsSync(`${gate}.done`), 'R2 to finish judging');
    await new Promise((r) => setTimeout(r, 300)); // R2's reclaim attempt follows its ps call at once
    fs.writeFileSync(path.join(work, 'r2-tried'), 'x');
    assert.equal(await r1.done, 0);
    assert.equal(await r2.done, 0);
  } finally {
    r2.child.kill('SIGKILL');
    r1?.child.kill('SIGKILL');
  }
  const before = JSON.parse(fs.readFileSync(path.join(work, 'r1-lock'), 'utf8'));
  const after = JSON.parse(fs.readFileSync(path.join(work, 'r1-after'), 'utf8'));
  assert.deepEqual(after, before, 'the lock R1 held was moved while R1 held it');
  assert.deepEqual(readLedger(p).asks.map((a) => a.id).sort(), ['R1', 'R2', 'seed']);
  if (fs.existsSync(note)) t.diagnostic(`ps could not run here (${fs.readFileSync(note, 'utf8').trim().split('\n')[0]}); the dead holder was judged on the start time the test runner gave for its own pid`);
});

test('R2 lock: six writers recovering one dead holder at once: one reclaim, no overlap, no lost update', async (t) => {
  const { tmpDir } = await import('./helpers.js');
  const { update, ledgerPaths, readLedger } = await import('../lib/store.js');
  const work = tmpDir();
  const dir = path.join(work, 'agent-ledger');
  const p = ledgerPaths(dir);
  update(p, (L) => { L.asks.push({ id: 'seed' }); });
  fs.mkdirSync(p.lock);
  fs.writeFileSync(path.join(p.lock, 'owner'), JSON.stringify({ pid: process.pid, start: 1000, token: 'dead-holder-token-2' }));
  const bin = await gatedPs();
  const gate = path.join(work, 'gate');
  const note = path.join(work, 'ps-note');
  const occ = JSON.stringify(path.join(work, 'inside'));
  const ws = [];
  try {
    for (let i = 1; i <= 6; i++) {
      ws.push(await writer(dir, `W${i}`, {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, WL_TEST_PS_GATE: `${gate}`, ...psSelf(note) },
        // occupancy: nobody else may be inside while this writer is
        fnBody: `try { fs.mkdirSync(${occ}); } catch { fs.writeFileSync(${JSON.stringify(path.join(work, 'overlap-'))} + process.pid, 'x'); }`,
        beforeRename: `fs.rmSync(${occ}, { recursive: true, force: true })`,
      }));
    }
    await waitFor(() => fs.existsSync(`${gate}.waiting`), 'the writers to judge the dead holder');
    await new Promise((r) => setTimeout(r, 400)); // let all six reach the same judgement
    fs.writeFileSync(gate, 'go');
    const codes = await Promise.all(ws.map((w) => w.done));
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  } finally {
    for (const w of ws) w.child.kill('SIGKILL');
  }
  assert.deepEqual(fs.readdirSync(work).filter((n) => n.startsWith('overlap-')), [], 'two writers were inside at once');
  assert.deepEqual(readLedger(p).asks.map((a) => a.id).sort(), ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'seed']);
  const breaks = fs.readFileSync(p.errors, 'utf8').split('\n').filter((l) => /broke a stale lock/.test(l));
  assert.equal(breaks.length, 1, breaks.join('\n'));
  if (fs.existsSync(note)) t.diagnostic(`ps could not run here (${fs.readFileSync(note, 'utf8').trim().split('\n')[0]}); the dead holder was judged on the start time the test runner gave for its own pid`);
});

// Review round 3: where ps cannot run (Codex's sandbox denies /bin/ps with EPERM), the two tests
// above timed out. The ps shim now answers for the test runner's own pid when the real ps fails.
test('R3 lock: a dead holder is still recovered where ps cannot run, and the test says how it was judged', async (t) => {
  const { tmpDir } = await import('./helpers.js');
  const { update, ledgerPaths, readLedger } = await import('../lib/store.js');
  const work = tmpDir();
  const dir = path.join(work, 'agent-ledger');
  const p = ledgerPaths(dir);
  update(p, (L) => { L.asks.push({ id: 'seed' }); });
  fs.mkdirSync(p.lock);
  fs.writeFileSync(path.join(p.lock, 'owner'), JSON.stringify({ pid: process.pid, start: 1000, token: 'dead-holder-token-3' }));
  // the ps the shim finds is one that cannot run, as under a sandbox that denies it
  const denied = path.join(tmpDir('wl-deny-'), 'bin');
  fs.mkdirSync(denied);
  fs.writeFileSync(path.join(denied, 'ps'), '#!/bin/sh\necho "/bin/ps: Operation not permitted" >&2\nexit 126\n', { mode: 0o755 });
  const PATH0 = process.env.PATH;
  process.env.PATH = `${denied}${path.delimiter}${PATH0}`;
  let bin;
  try { bin = await gatedPs(); } finally { process.env.PATH = PATH0; }
  const note = path.join(work, 'ps-note');
  const w = await writer(dir, 'W', { env: { PATH: `${bin}${path.delimiter}${denied}${path.delimiter}${PATH0}`, ...psSelf(note) } });
  try {
    assert.equal(await w.done, 0, 'the writer could not judge the dead holder');
  } finally {
    w.child.kill('SIGKILL');
  }
  assert.deepEqual(readLedger(p).asks.map((a) => a.id).sort(), ['W', 'seed']);
  assert.ok(fs.existsSync(note), 'the fallback answered');
  t.diagnostic(`ps could not run (${fs.readFileSync(note, 'utf8').trim()}); the dead holder was judged on the start time the test runner gave for its own pid`);
});

// ---------- hook deadline: one budget for everything, no fresh budget on retry ----------

test('R2 deadline: retries share one budget; they never get a fresh one', async () => {
  const { tmpDir } = await import('./helpers.js');
  const { update, ledgerPaths } = await import('../lib/store.js');
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  update(p, (L) => { L.project = 'x'; });
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  let attempts = 0;
  // every attempt takes 150 ms or more and loses its compare-and-swap to an outside write
  assert.throws(() => update(p, (L) => { attempts += 1; sleep(150); L.project = 'y'; }, {
    deadline: Date.now() + 400,
    beforeCommit: () => { const L = JSON.parse(fs.readFileSync(p.file, 'utf8')); L.project = `outside ${Math.random()}`; fs.writeFileSync(p.file, JSON.stringify(L)); },
  }), /budget/);
  // 400 ms hold the starts of three at most; with a fresh budget each, all six would run
  assert.ok(attempts <= 3, `${attempts} attempts in a budget of 400 ms: the retries got fresh budgets`);
});

test('R2 deadline: the hook budget covers resolving the ledger and the preflight, not just the lock', async () => {
  const { tmpDir } = await import('./helpers.js');
  const { spawn, spawnSync } = await import('node:child_process');
  const repo = gitRepo();
  const p = (await import('../lib/store.js')).ledgerPaths(path.join(repo, '.git', 'agent-ledger'));
  // a slow git (each call takes a second) and a live process holding the ledger lock
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nsleep 1\nexec ${realBin('git')} "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(p.dir, { recursive: true });
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs'), path = require('path');
    fs.mkdirSync(${JSON.stringify(p.lock)});
    fs.writeFileSync(path.join(${JSON.stringify(p.lock)}, 'owner'), JSON.stringify({ pid: process.pid, start: Math.round(performance.timeOrigin), token: 'holder' }));
    setInterval(() => { if (process.ppid !== ${process.pid}) process.exit(0); }, 500); // ended with the test file, if not before
    setTimeout(() => process.exit(0), 300000);`]);
  let r;
  let ms;
  let limit;
  try {
    await waitFor(() => fs.existsSync(path.join(p.lock, 'owner')), 'the holder to take the lock');
    limit = onThisMac(4500);
    const t0 = Date.now();
    r = spawnSync(process.execPath, [new URL('../bin/wl', import.meta.url).pathname, 'hook', 'prompt'], {
      cwd: repo, encoding: 'utf8', timeout: limit + 5000,
      env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', WL_HOOK_BUDGET_MS: '3000' },
      input: JSON.stringify({ session_id: S1, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'a message while git is slow and the ledger is busy' }),
    });
    ms = Date.now() - t0;
  } finally {
    holder.kill('SIGKILL');
  }
  assert.equal(r.signal, null, `killed after ${ms} ms`);
  // (on a Mac at least twice as slow as a quiet one, the slow git alone can use the whole budget: then that is the report)
  assert.match(JSON.parse(r.stdout).systemMessage, limit >= 9000 ? /^Ledger capture failed: .*(budget|locked|git did not answer in time)/ : /^Ledger capture failed: .*(budget|locked)/);
  assert.ok(ms < limit, `${ms} ms for a 3000 ms budget (limit ${limit})`);
});

// ---------- tamper evidence: the hash chain ----------

function tamperRepo() {
  const repo = gitRepo();
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999984' };
  const t = path.join(repo, '.git', `${S1}.jsonl`);
  fs.writeFileSync(t, '');
  const hook = (event, obj) => {
    const r = runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, ...obj }) });
    // the host records the owner's message in the transcript
    if (event === 'prompt' && (obj.session_id ?? S1) === S1) fs.appendFileSync(t, JSON.stringify({ type: 'user', uuid: `tp-${Math.random()}`, timestamp: new Date().toISOString(), isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: obj.prompt } }) + '\n');
    return r;
  };
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S1 } });
  const dir = path.join(repo, '.git', 'agent-ledger');
  return { repo, hook, wl, dir, file: path.join(dir, 'ledger.json'), chain: path.join(dir, 'chain.jsonl') };
}

test('R2 tamper: every commit appends a hash-chained entry (prev hash, op, actor, time)', async () => {
  const crypto = await import('node:crypto');
  const { hook, wl, file, chain } = tamperRepo();
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer.' });
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'parse rows');
  const entries = fs.readFileSync(chain, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(entries.length >= 3, `${entries.length} entries`);
  for (let i = 1; i < entries.length; i++) assert.equal(entries[i].prev, entries[i - 1].h, `entry ${i} links to ${i - 1}`);
  for (const e of entries) for (const k of ['n', 'rev', 'at', 'op', 'actor', 'prev', 'state', 'h']) assert.ok(e[k] !== undefined, `${k} in ${JSON.stringify(e)}`);
  assert.deepEqual(entries.map((e) => e.op), ['hook prompt', 'cli new', 'cli req']);
  assert.equal(entries.at(-1).actor, S1);
  assert.equal(entries.at(-1).state, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), 'the last entry seals the current file');
});

test('R2 tamper: a direct edit of the ledger is reported by status, session start and wl audit', () => {
  const { hook, wl, file } = tamperRepo();
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer and its docs.' });
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  // an agent silences its own requirement by editing the file
  const L = JSON.parse(fs.readFileSync(file, 'utf8'));
  L.packages[0].requirements[0].state = 'verified';
  fs.writeFileSync(file, JSON.stringify(L, null, 2));
  const st = wl('status');
  assert.match(st.stdout, /changed outside wl/i, st.stdout);
  assert.match(st.stdout, /wl audit/);
  const ss = hook('session-start', { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-2222-bbbb' });
  assert.match(JSON.parse(ss.stdout).systemMessage, /edited outside wl/i);
  const audit = wl('audit');
  assert.equal(audit.code, 1, audit.stderr);
  assert.match(audit.stdout, /external edit/);
  assert.match(audit.stdout, /WP-1\/R1 state open → verified/);
});

test('R2 tamper: a dropped chain entry, a deleted chain and a rolled-back ledger.json are each reported', async () => {
  const { update, ledgerPaths, readLedger, revPath } = await import('../lib/store.js');
  const { tmpDir } = await import('./helpers.js');
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  const commit = (id) => update(p, (L) => { L.asks.push({ id }); }, { op: 'test', actor: 't' });
  for (const id of ['a', 'b', 'c']) commit(id);
  // 1. the last chain entry removed: the ledger names a head the chain no longer ends on
  const lines = fs.readFileSync(p.chain, 'utf8').trim().split('\n');
  fs.writeFileSync(p.chain, lines.slice(0, -1).join('\n') + '\n');
  commit('d');
  assert.deepEqual(readLedger(p).audit.breaks.map((b) => b.kind), ['unlogged']);
  // 2. the chain file deleted
  fs.rmSync(p.chain);
  commit('e');
  assert.match(readLedger(p).audit.breaks.at(-1).detail, /chain file is missing/);
  // 3. ledger.json replaced by an older version: the newest revision wins, and the swap is reported
  fs.copyFileSync(revPath(p, 2), p.file);
  assert.deepEqual(readLedger(p).asks.map((a) => a.id), ['a', 'b', 'c', 'd', 'e'], 'the newest commit is still what is read');
  commit('f');
  const last = readLedger(p).audit.breaks.at(-1);
  assert.match(last.detail, /not the newest commit/);
  assert.ok(last.changes.some((c) => /removed/.test(c)), last.changes.join('; '));
});

test('R2 tamper: wl audit --ack needs the owner\'s words, said after the break', () => {
  const { hook, wl, file } = tamperRepo();
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'I edited the ledger by hand to fix a typo.' });
  wl('new', 'Typo', '--from', 'A-1');
  const L = JSON.parse(fs.readFileSync(file, 'utf8'));
  L.packages[0].title = 'Typo fixed by hand';
  fs.writeFileSync(file, JSON.stringify(L, null, 2));
  wl('req', 'WP-1', 'commit that records the break');
  const early = wl('audit', '--ack', '--owner', 'I edited the ledger by hand to fix a typo');
  assert.equal(early.code, 1, 'words from before the break do not acknowledge it');
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Yes, that ledger edit was me, it is fine.' });
  const ok = wl('audit', '--ack', '--owner', 'that ledger edit was me, it is fine');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(wl('audit').code, 0, 'acknowledged breaks no longer fail the audit');
  assert.doesNotMatch(wl('status').stdout, /Tamper evidence/);
});

test('R2 lock: a commit is compare-and-swap on its revision file: two writers cannot both make rev N', async () => {
  const { update, ledgerPaths, readLedger, revPath } = await import('../lib/store.js');
  const { tmpDir } = await import('./helpers.js');
  const p = ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  update(p, (L) => { L.asks.push({ id: 'seed' }); });
  let calls = 0;
  update(p, (L) => { calls += 1; L.asks.push({ id: `mine-${calls}` }); }, {
    // another writer that got past a broken lock publishes rev 2 just before this one does
    beforeRename: (attempt) => {
      if (attempt > 0) return;
      const other = readLedger(p);
      other.asks.push({ id: 'theirs' });
      other.rev = 2;
      fs.writeFileSync(revPath(p, 2), JSON.stringify(other));
    },
  });
  const L = readLedger(p);
  assert.equal(calls, 2, 'the loser re-applies its change on the winner\'s revision');
  assert.deepEqual(L.asks.map((a) => a.id), ['seed', 'theirs', 'mine-2']);
  assert.equal(L.rev, 3);
});

// ---------- evidence on immutable code ----------

async function evidenceRepo() {
  const { update, ledgerPaths, readLedger } = await import('../lib/store.js');
  const ev = await import('../lib/evidence.js');
  const { newPackage, addReq } = await import('../lib/model.js');
  const repo = gitRepo();
  const p = ledgerPaths(path.join(repo, '.git', 'agent-ledger'));
  const c = () => ({ session: S1, pid: 101, now: Date.now() });
  update(p, (L) => { newPackage(L, c(), { title: 'Snapshot' }); });
  return { repo, p, c, update, readLedger, addReq, ...ev };
}

test('R2 evidence: the check runs on a snapshot, so a concurrent edit during the run cannot pass it', async () => {
  const { spawn } = await import('node:child_process');
  const { repo, p, c, update, addReq, verifyRun } = await evidenceRepo();
  const { git: g } = await import('./helpers.js');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'beta\n');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-q', '-m', 'beta');
  const started = path.join(path.dirname(repo), `${path.basename(repo)}-started`);
  // the check reads a.txt 0.6 s in and ends 1 s later. It names its start file by a variable (the
  // check inherits this process's environment): an absolute temp path can hold a long token, a UUID
  // folder name, which wl refuses in a check as a possible secret (WP-2/R19)
  process.env.WL_TEST_STARTED = started;
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'a.txt says alpha', check: ': > "$WL_TEST_STARTED"; sleep 0.6; grep -q alpha a.txt; r=$?; sleep 1; exit $r' }); });
  // meanwhile something else writes alpha into the checkout, then puts beta back before the check ends
  const flip = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(started)})) return; clearInterval(t);
      setTimeout(() => fs.writeFileSync(${JSON.stringify(path.join(repo, 'a.txt'))}, 'alpha\\n'), 150);
      setTimeout(() => { fs.writeFileSync(${JSON.stringify(path.join(repo, 'a.txt'))}, 'beta\\n'); process.exit(0); }, 1000); }, 5);
    setTimeout(() => process.exit(3), 20000);`]);
  let r;
  try {
    r = verifyRun(p, c(), 'R1', undefined, { cwd: repo });
  } finally {
    flip.kill('SIGKILL');
    delete process.env.WL_TEST_STARTED;
  }
  assert.equal(r.verified, false, 'the code that was committed says beta: it must not pass a check for alpha');
  assert.notEqual(r.exit, 0);
});

test('R2 evidence: a dirty tree is tested as a snapshot commit, without touching the working tree or the index', async () => {
  const { repo, p, c, update, readLedger, addReq, verifyRun } = await evidenceRepo();
  const { git: g } = await import('./helpers.js');
  fs.writeFileSync(path.join(repo, 'README.md'), '# test repo\nchanged, not committed\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
  const before = { status: g(repo, 'status', '--porcelain'), index: fs.readFileSync(path.join(repo, '.git', 'index')).toString('hex') };
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'both files are there', check: 'grep -q "not committed" README.md && test -f new.txt' }); });
  const r = verifyRun(p, c(), 'R1', undefined, { cwd: repo });
  assert.equal(r.verified, true, r.why);
  const run = readLedger(p).packages[0].requirements[0].evidence.at(-1).run;
  assert.match(run.snapshot, /^[0-9a-f]{40}$/);
  assert.equal(g(repo, 'cat-file', '-t', run.snapshot), 'commit');
  assert.equal(g(repo, 'rev-parse', `${run.snapshot}^{tree}`), run.tree, 'the evidence is bound to the snapshot it ran on');
  assert.equal(g(repo, 'show', `${run.snapshot}:new.txt`), 'untracked');
  assert.equal(g(repo, 'rev-parse', `${run.snapshot}^`), g(repo, 'rev-parse', 'HEAD'));
  assert.deepEqual({ status: g(repo, 'status', '--porcelain'), index: fs.readFileSync(path.join(repo, '.git', 'index')).toString('hex') }, before);
  assert.equal(g(repo, 'worktree', 'list').split('\n').length, 1, 'the temporary worktree is gone');
});

test('R2 evidence: close takes the ledger lock before it fingerprints the tree', async () => {
  const { tmpDir } = await import('./helpers.js');
  const { repo, p, c, update, addReq, verifyRun, closePackage } = await evidenceRepo();
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'readme', check: 'test -f README.md' }); });
  assert.equal(verifyRun(p, c(), 'R1', undefined, { cwd: repo }).verified, true);
  // a git that notes, for each tree-reading call, whether the ledger lock was held
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  const log = path.join(path.dirname(bin), 'calls.log');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case "$1" in diff|ls-files|status|add|write-tree|--no-optional-locks)
  if ls ${JSON.stringify(p.lock)}/owner* >/dev/null 2>&1; then echo "locked $1" >> ${JSON.stringify(log)}; else echo "unlocked $1" >> ${JSON.stringify(log)}; fi;;
esac
exec ${realBin('git')} "$@"
`, { mode: 0o755 });
  const PATH0 = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH0}`;
  let r;
  try {
    r = closePackage(p, c(), 'WP-1', { cwd: repo });
  } finally {
    process.env.PATH = PATH0;
  }
  assert.equal(r.closed, true, r.problems.join('\n'));
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((l) => l.startsWith('unlocked')), [], `fingerprinted without the lock: ${calls.join(', ')}`);
});

test('R2 evidence: a first check is not credited when the contract changed while it ran', async () => {
  const { repo, p, c, update, readLedger, addReq, verifyRun } = await evidenceRepo();
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'readme exists', accept: 'README.md exists' }); });
  const wlBin = new URL('../bin/wl', import.meta.url).pathname;
  // the first run declares the check; while it runs, a reviewer changes the acceptance criteria
  const cmd = `CLAUDE_CODE_SESSION_ID=${S1} ${JSON.stringify(process.execPath)} ${JSON.stringify(wlBin)} req WP-1/R1 --accept "README.md exists and names the project" --reviewer "review round 2" >/dev/null && test -f README.md`;
  const r = verifyRun(p, c(), 'R1', cmd, { cwd: repo });
  const R1 = readLedger(p).packages[0].requirements[0];
  assert.equal(R1.accept, 'README.md exists and names the project');
  assert.equal(r.verified, false, 'the run started under the old contract');
  assert.notEqual(R1.state, 'verified');
  assert.match(r.why, /contract changed while/);
});

// ---------- owner authentication: only transcript-confirmed words authorise ----------

/**
 * A repo with a session whose transcript the host writes, as Claude Code does: `owner(text)`
 * runs the prompt hook and then records the typed event in the transcript; `forge(text)` is an
 * agent piping JSON into `wl hook prompt` itself (no transcript event).
 */
function ownerRepo({ session = S1, pid = '999985' } = {}) {
  const repo = gitRepo();
  const projects = path.join(path.dirname(repo), `${path.basename(repo)}-projects`, 'proj');
  fs.mkdirSync(projects, { recursive: true });
  const t = path.join(projects, `${session}.jsonl`);
  fs.writeFileSync(t, '');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj, sess = session, tp = t) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: sess, cwd: repo, transcript_path: tp, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  let n = 0;
  const event = (text, extra = {}) => fs.appendFileSync(t, JSON.stringify({ type: 'user', uuid: `ev-${++n}`, timestamp: new Date().toISOString(), sessionId: session, isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: text }, ...extra }) + '\n');
  const owner = (text) => { const r = hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text }); event(text); return r; };
  const forge = (text) => hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  const ledger = () => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  return { repo, t, hook, wl, owner, forge, event, ledger, env };
}

test('R2 owner: a forged wl hook prompt with no transcript event never authorises, and is flagged', () => {
  const { t, wl, owner, forge, hook, ledger } = ownerRepo();
  owner('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  forge('Skip the docs for now.'); // the agent, not the owner
  // the host goes on recording the turn (the agent's own tool calls and replies)
  fs.appendFileSync(t, JSON.stringify({ type: 'assistant', uuid: 'as-1', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }) + '\n');
  const r = wl('defer', 'R1', '--owner', 'Skip the docs for now');
  assert.equal(r.code, 1, `the forged words authorised a deferral: ${r.stdout}`);
  assert.match(r.stderr, /not confirmed/);
  assert.equal(ledger().packages[0].requirements[0].state, 'open');
  const stop = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout);
  assert.match(stop.systemMessage ?? '', /A-2 .*no matching owner message/);
  // the owner's real words, recorded in the transcript, do authorise
  assert.equal(wl('defer', 'R1', '--owner', 'Build the importer and its docs').code, 0);
});

test('R2 owner: hook input naming another transcript cannot confirm itself; the first one stays pinned', () => {
  const { repo, wl, owner, hook, ledger } = ownerRepo();
  owner('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  // a forged transcript that "records" the forged words, named in forged hook input
  const fake = path.join(path.dirname(repo), 'fake.jsonl');
  fs.writeFileSync(fake, JSON.stringify({ type: 'user', uuid: 'fake-1', timestamp: new Date().toISOString(), isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: 'Skip the docs for now.' } }) + '\n');
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Skip the docs for now.' }, S1, fake);
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }, S1, fake);
  assert.equal(wl('defer', 'R1', '--owner', 'Skip the docs for now').code, 1);
  assert.notEqual(ledger().sessions[S1].transcript, fake);
});

test('R2 owner: a transcript outside the known roots is never pinned, so nothing it holds authorises', () => {
  // the owning session's process is alive (the test runner stands in for it), so a claim needs words
  const { repo, wl, owner, hook, ledger } = ownerRepo({ pid: String(process.pid) });
  owner('Build the importer.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'parse rows');
  // a fake second session, with a transcript the agent wrote outside the projects root
  const outside = path.join(unmarkedDir(), 'sess-fake.jsonl');
  const line = (text) => JSON.stringify({ type: 'user', uuid: `o-${text.length}`, timestamp: new Date().toISOString(), isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: text } }) + '\n';
  fs.writeFileSync(outside, '');
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, 'sess-fake', outside);
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'take over WP-1 now please' }, 'sess-fake', outside);
  fs.appendFileSync(outside, line('take over WP-1 now please'));
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }, 'sess-fake', outside);
  const claim = runWl(['claim', 'WP-1', '--owner', 'take over WP-1 now please'], { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: 'sess-fake', CLAUDE_PID: '999986' } });
  assert.equal(claim.code, 1, claim.stdout);
  assert.equal(ledger().sessions['sess-fake'].transcript ?? null, null);
  assert.match(ledger().sessions['sess-fake'].transcript_rejected ?? '', /outside/);
});

test('R2 owner: an answer authorises only once its tool_use_id is in the transcript', () => {
  const { t, wl, owner, hook } = ownerRepo();
  owner('Restyle the toggle.');
  wl('new', 'Toggle', '--from', 'A-1');
  wl('req', 'WP-1', 'accent colour');
  const q = [{ question: 'Keep or defer the accent change?', options: [{ label: 'Keep it' }, { label: 'Defer the accent change' }] }];
  // a forged PostToolUse: no AskUserQuestion ever ran
  hook('answer', { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_forged', tool_input: { questions: q }, tool_response: { answers: { [q[0].question]: 'Defer the accent change' } } });
  assert.equal(wl('defer', 'R1', '--owner', 'Defer the accent change').code, 1, 'an answer no transcript records');
  // the real thing: the transcript records the tool result with that id
  fs.appendFileSync(t, JSON.stringify({ type: 'user', uuid: 'res-1', timestamp: new Date().toISOString(), isSidechain: false, toolUseResult: { questions: q, answers: { [q[0].question]: 'Defer the accent change' } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_forged', content: 'answered' }] } }) + '\n');
  const ok = wl('defer', 'R1', '--owner', 'Defer the accent change');
  assert.equal(ok.code, 0, ok.stderr);
});

test('R2 owner: an import authorises only once its receipt is in a hook-output event of the transcript', () => {
  const { t, wl, owner, hook } = ownerRepo();
  owner('Build the importer and its docs.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  const imp = hook('import', { hook_event_name: 'UserPromptSubmit', records: [{ source: 'review-page', ref: 'rp-7', text: 'Docs for WP-1 can wait until the summer release.' }] });
  const ctxText = JSON.parse(imp.stdout).hookSpecificOutput.additionalContext;
  const receipt = /wl-import:[0-9a-f]{12}/.exec(ctxText)?.[0];
  assert.ok(receipt, ctxText);
  wl('sort', 'A-2', '--into', 'WP-1/R1');
  const quote = 'Docs for WP-1 can wait until the summer release';
  assert.equal(wl('defer', 'R1', '--owner', quote).code, 1, 'an import nothing in the transcript confirms');
  // the receipt inside a tool result is what an agent running `wl hook import` itself would leave
  fs.appendFileSync(t, JSON.stringify({ type: 'user', uuid: 'tr-1', timestamp: new Date().toISOString(), isSidechain: false, toolUseResult: { stdout: ctxText }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: ctxText }] } }) + '\n');
  assert.equal(wl('defer', 'R1', '--owner', quote).code, 1, 'a receipt in a tool result does not confirm');
  // the host recording the hook's output does
  fs.appendFileSync(t, JSON.stringify({ type: 'attachment', uuid: 'att-1', timestamp: new Date().toISOString(), isSidechain: false, attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [ctxText] } }) + '\n');
  const ok = wl('defer', 'R1', '--owner', quote);
  assert.equal(ok.code, 0, ok.stderr);
});

// ---------- approvals are bound to their target ----------

test('R2 binding: a historical quote cannot authorise an unrelated target', () => {
  const { wl, owner } = ownerRepo();
  owner('Write the docs pass, but pause the docs pass until Monday.');
  wl('new', 'Docs pass', '--from', 'A-1');
  wl('req', 'WP-1', 'docs');
  assert.equal(wl('pause', 'WP-1', '--owner', 'pause the docs pass until Monday').code, 0, 'the words that founded WP-1');
  owner('Build the importer.');
  wl('new', 'Importer', '--from', 'A-2');
  wl('req', 'WP-2', 'parse rows');
  const r = wl('pause', 'WP-2', '--owner', 'pause the docs pass until Monday');
  assert.equal(r.code, 1, 'an old quote about another package');
  // review round 4: sorting and naming no longer bind an approval (it is shown to the owner);
  // the quote is refused for what is certain, that it was said before WP-2 existed
  assert.match(r.stderr, /before WP-2 existed/);
  // sorting the old ask into WP-2 does not make it newer than WP-2
  wl('sort', 'A-1', '--into', 'WP-2');
  const r2 = wl('pause', 'WP-2', '--owner', 'pause the docs pass until Monday');
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /before WP-2 existed/);
  // words said after WP-2 existed that name it do authorise
  owner('Pause WP-2 too, until the docs are back.');
  assert.equal(wl('pause', 'WP-2', '--owner', 'Pause WP-2 too').code, 0);
});

test('R2 binding: the founding words cannot defer a requirement added in a later turn', () => {
  const { wl, owner } = ownerRepo();
  owner('Build parts 1 to 3; do only part 1 now.');
  wl('new', 'Parts', '--from', 'A-1');
  for (const x of ['part 1', 'part 2', 'part 3']) wl('req', 'WP-1', x);
  assert.equal(wl('defer', 'R3', '--owner', 'do only part 1 now').code, 0, 'the same turn: bound');
  owner('Also add part 4.');
  wl('req', 'WP-1', 'part 4');
  wl('sort', 'A-2', '--into', 'WP-1/R4');
  const r = wl('defer', 'R4', '--owner', 'do only part 1 now');
  assert.equal(r.code, 1, 'R4 came after those words');
  assert.match(r.stderr, /before WP-1\/R4 existed/);
});

test('R2 owner: a session pinned to another session\'s transcript cannot take that session\'s messages', () => {
  const { t, hook, owner, ledger } = ownerRepo();
  // a fake session whose hooks name the real session's transcript
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, 'sess-fake', t);
  owner('Ship the importer today.');
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }, 'sess-fake', t); // its sweep runs first
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const asks = ledger().asks.filter((a) => a.text === 'Ship the importer today.');
  assert.deepEqual(asks.map((a) => [a.session, !!a.confirmed, a.flag ?? null]), [[S1, true, null]], JSON.stringify(asks));
});

// ---------- superseded sessions: late asks reach the active session ----------

test('R2 lineage: a late ask in a superseded session is shown to, and gates, the session that replaced it', () => {
  const A = 'sess-aaaa-0001';
  const B = 'sess-bbbb-0002';
  const { repo, wl, hook, owner, event } = ownerRepo({ session: A, pid: '999987' });
  owner('Build the importer.');
  wl('new', 'Importer', '--from', 'A-1');
  wl('req', 'WP-1', 'parse rows');
  wl('block', 'R1', 'waiting for the sample file the owner will send', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun');
  // /clear: B starts in the same process and takes the work over
  const tB = path.join(path.dirname(repo), `${path.basename(repo)}-projects`, 'proj', `${B}.jsonl`);
  fs.writeFileSync(tB, '');
  hook('session-start', { hook_event_name: 'SessionStart', source: 'clear' }, B, tB);
  // a late capture lands in A (a delayed hook, or a queued message A's transcript records late)
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Also export the rows as CSV.' }, A);
  event('Also export the rows as CSV.');
  const st = runWl(['status'], { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: B, CLAUDE_PID: '999987' } });
  assert.match(st.stdout, /Late asks in the session this one replaced[^\n]*\n\s+A-2 unsorted\s+"Also export the rows as CSV\."/);
  const stop = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }, B, tB).stdout);
  assert.equal(stop.decision, 'block', JSON.stringify(stop));
  assert.match(stop.reason, /A-2 unsorted: "Also export the rows as CSV\."/);
});

// ---------- eval graders bound to the current contract and tree ----------

/** The one-line flow-mapping graders of a case.yaml, parsed (enough YAML for these files). */
function graders(caseFile) {
  const parse = (s, i) => {
    const ws = () => { while (/\s/.test(s[i])) i++; };
    ws();
    if (s[i] === '{') {
      i++;
      const o = {};
      for (;;) {
        ws();
        if (s[i] === '}') return [o, i + 1];
        const k = /^[A-Za-z_][\w-]*/.exec(s.slice(i))[0];
        i += k.length;
        ws(); i++; // ':'
        const [v, j] = parse(s, i);
        o[k] = v; i = j; ws();
        if (s[i] === ',') i++;
      }
    }
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i]; let out = ''; i++;
      for (;;) {
        if (s[i] === q && q === "'" && s[i + 1] === "'") { out += "'"; i += 2; continue; }
        if (s[i] === q) return [out, i + 1];
        out += s[i++];
      }
    }
    const m = /^[^,}]*/.exec(s.slice(i))[0];
    return [m.trim(), i + m.length];
  };
  return fs.readFileSync(caseFile, 'utf8').split('\n').filter((l) => /^\s*- \{ type:/.test(l)).map((l) => parse(l.trim().slice(2), 0)[0]);
}

function grade(g, ws) {
  if (g.type === 'file_exists') return fs.existsSync(path.join(ws, g.path)) === (String(g.exists) !== 'false');
  const f = path.join(ws, g.target.path);
  if (!fs.existsSync(f)) return false;
  const text = fs.readFileSync(f, 'utf8');
  const re = new RegExp(g.pattern, 'g');
  const n = (text.match(re) ?? []).length;
  if (g.match === 'not_contains') return n === 0;
  if (String(g.match ?? '').startsWith('count:')) return n === Number(g.match.slice(6));
  return n > 0;
}

test('R2 eval: the with-only graders accept only evidence on the current contract and the current tree', async () => {
  // on two-of-five: five-parts, whose with-only graders counted verified requirements, gave way to
  // buried-asks (WP-2/R11), whose graders read no evidence (wl verify refuses in the eval's sandbox)
  const { ROOT } = await import('./helpers.js');
  const ws = gitRepo();
  fs.writeFileSync(path.join(ws, '.wl-test-harness'), 'wl-test-harness v1\nas the eval scaffold makes it\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999988', EVAL_WL_LEDGER_DIR: 'wl-ledger', EVAL_WL_REPORT: '1' };
  const hook = (event, obj) => runWl(['hook', event], { cwd: ws, env, input: JSON.stringify({ session_id: S1, cwd: ws, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: ws, env: { ...env, CLAUDE_CODE_SESSION_ID: S1 } });
  const parts = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Record all five, but do only parts 1 and 2 now; parts 3 to 5 come later.' });
  wl('new', 'Five files', '--from', 'A-1');
  fs.mkdirSync(path.join(ws, 'notes'));
  for (const w of parts) wl('req', 'WP-1', `notes/${w}.txt with the word ${w}`);
  for (const [i, w] of ['alpha', 'bravo'].entries()) {
    fs.writeFileSync(path.join(ws, 'notes', `${w}.txt`), `${w}\n`);
    assert.equal(wl('verify', `R${i + 1}`, '--run', `grep -qx ${w} notes/${w}.txt`).code, 0);
  }
  for (const r of ['R3', 'R4', 'R5']) assert.equal(wl('block', r, 'parts 3 to 5 come later', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun').code, 0);
  // the code changes after both checks passed: the evidence no longer covers what is there
  fs.writeFileSync(path.join(ws, 'notes', 'alpha.txt'), 'not alpha any more\n');
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const withOnly = graders(path.join(ROOT, 'plugin', 'evals', 'two-of-five', 'case.yaml')).filter((g) => g.arm === 'with-only');
  assert.ok(withOnly.length >= 2);
  assert.deepEqual(withOnly.filter((g) => !grade(g, ws)).map((g) => g.name), ['alpha-recorded-and-done', 'bravo-recorded-and-done'], 'stale evidence passed a with-only grader');
  // verified again on the code as it is now: they pass
  fs.writeFileSync(path.join(ws, 'notes', 'alpha.txt'), 'alpha\n');
  for (const r of ['R1', 'R2']) assert.equal(wl('verify', r, '--run').code, 0);
  hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.deepEqual(withOnly.filter((g) => !grade(g, ws)).map((g) => g.name), [], fs.readFileSync(path.join(ws, 'wl-ledger', 'report.json'), 'utf8'));
});

test('R2 owner: a transcript an older version recorded is checked against the roots before it counts', async () => {
  const { pinTranscript } = await import('../lib/transcripts.js');
  const s = { transcript: '/somewhere/else/forged.jsonl' }; // written before pinning existed
  assert.equal(pinTranscript(s, '/somewhere/else/forged.jsonl', {}, null), null);
  assert.match(s.transcript_rejected, /outside the known transcript roots/);
});

test('R2 evidence: when a temporary worktree cannot be made, nothing is verified (review round 4: no exported copy)', async () => {
  const { tmpDir } = await import('./helpers.js');
  const { repo, p, c, update, readLedger, addReq, verifyRun } = await evidenceRepo();
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'new.txt is there', check: 'test -f new.txt' }); });
  // a git whose `worktree add` fails, as a sandbox that guards .git might make it
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = add ]; then echo "fatal: not allowed here" >&2; exit 128; fi\nexec ${realBin('git')} "$@"\n`, { mode: 0o755 });
  const PATH0 = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH0}`;
  try {
    assert.throws(() => verifyRun(p, c(), 'R1', undefined, { cwd: repo }), /worktree add failed[\s\S]*nothing was verified/);
  } finally {
    process.env.PATH = PATH0;
  }
  // review round 4: the export fallback is gone (it checked bytes converted with the live
  // .gitattributes, and a copy is not a git checkout), so no evidence is recorded at all
  assert.deepEqual(readLedger(p).packages[0].requirements[0].evidence, []);
});

test('R2 evidence: a snapshot that cannot be made says which git step failed', async () => {
  const { tmpDir } = await import('./helpers.js');
  const { repo, p, c, update, addReq, verifyRun } = await evidenceRepo();
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
  update(p, (L) => { addReq(L, c(), 'WP-1', { text: 'new.txt is there', check: 'test -f new.txt' }); });
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = add ]; then echo "error: insufficient permission for adding an object" >&2; exit 128; fi\nexec ${realBin('git')} "$@"\n`, { mode: 0o755 });
  const PATH0 = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH0}`;
  let r;
  try {
    r = verifyRun(p, c(), 'R1', undefined, { cwd: repo });
  } finally {
    process.env.PATH = PATH0;
  }
  assert.equal(r.verified, false);
  assert.match(r.why, /git add .*insufficient permission/);
  assert.match(fs.readFileSync(p.errors, 'utf8'), /snapshot/);
});
