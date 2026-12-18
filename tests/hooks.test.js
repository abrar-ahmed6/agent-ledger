import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, FIXTURES, readJson, pathWithoutWl, typedEvent } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, readLedger } from '../lib/store.js';

const S1 = '11111111-aaaa-4aaa-8aaa-000000000001';
const S2 = '22222222-bbbb-4bbb-8bbb-000000000002';
const baseEnv = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999991' };

function setup() {
  const repo = gitRepo();
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  return { repo, transcript, p };
}
function input(name, { repo, transcript }, patch = {}) {
  const raw = fs.readFileSync(path.join(FIXTURES, 'hooks', `${name}.json`), 'utf8')
    .replaceAll('<CWD>', repo).replaceAll('<TRANSCRIPT>', transcript);
  return { ...JSON.parse(raw), ...patch };
}
function hook(event, obj, s, env = {}) {
  return runWl(['hook', event], { cwd: s.repo, env: { ...baseEnv, ...env }, input: typeof obj === 'string' ? obj : JSON.stringify(obj) });
}
function cli(args, s, env = {}) {
  return runWl(args, { cwd: s.repo, env: { ...baseEnv, CLAUDE_CODE_SESSION_ID: S1, ...env } });
}
const ctxOut = (event, text) => JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
// review round 2: what the host records in the transcript, which is what confirms the owner's words
const owner = (s, text) => { const r = hook('prompt', input('prompt', s, { prompt: text }), s); typedEvent(s.transcript, text); return r; };
const answered = (s, toolUseId, questions, answers) => fs.appendFileSync(s.transcript, JSON.stringify({
  type: 'user', uuid: `res-${toolUseId}`, timestamp: new Date().toISOString(), isSidechain: false, toolUseResult: { questions, answers },
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'answered' }] },
}) + '\n');

test('unattended sessions are skipped entirely', () => {
  const s = setup();
  for (const ev of ['session-start', 'prompt', 'stop']) {
    const r = runWl(['hook', ev], { cwd: s.repo, env: { WL_CMD: 'wl' }, input: JSON.stringify(input(ev, s)) });
    assert.deepEqual([r.code, r.stdout], [0, ''], ev);
  }
  assert.equal(fs.existsSync(s.p.dir), false, 'nothing written');
  const att = runWl(['hook', 'prompt'], { cwd: s.repo, env: { CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' }, input: JSON.stringify(input('prompt', s)) });
  assert.equal(att.code, 0);
  assert.match(att.stdout, /captured A-1/);
  const ev = runWl(['hook', 'prompt'], { cwd: s.repo, env: { EVAL_WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' }, input: JSON.stringify(input('prompt', s, { prompt: 'the eval alias works too' })) });
  assert.match(ev.stdout, /captured A-2/);
});

test('session-start on an empty ledger prints nothing and starts the cursor at EOF', () => {
  const s = setup();
  fs.writeFileSync(s.transcript, fs.readFileSync(path.join(FIXTURES, 'transcript-start.jsonl')));
  const r = hook('session-start', input('session-start', s), s);
  assert.deepEqual([r.code, r.stdout], [0, '']);
  const L = readLedger(s.p);
  assert.equal(L.sweep[s.transcript].offset, fs.statSync(s.transcript).size);
  assert.equal(L.sessions[S1].pid, 999991);
  assert.equal(L.sessions[S1].attended, true);
  assert.equal(L.asks.length, 0, 'no backlog import');
});

test('prompt: captured as an unsorted ask, exact context', () => {
  const s = setup();
  const r = hook('prompt', input('prompt', s), s);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, ctxOut('UserPromptSubmit', 'wl: captured A-1 (unsorted). The Stop gate counts it as open until it is sorted, with wl sort A-1 --into WP-n[/Rn], wl new "<title>" --from A-1 or wl sort A-1 --ack "<why>".'));
  const L = readLedger(s.p);
  assert.equal(L.asks[0].text, 'Add a dark mode toggle to Settings and write the release note for it.');
  assert.equal(L.asks[0].source, 'prompt');
  assert.ok(L.gate[S1].last_prompt_at);
  // an acknowledgement says nothing; an approval asks what it approves
  assert.equal(hook('prompt', input('prompt', s, { prompt: 'thanks!' }), s).stdout, '');
  assert.equal(hook('prompt', input('prompt', s, { prompt: 'yes go ahead' }), s).stdout,
    ctxOut('UserPromptSubmit', 'wl: A-3 reads as an approval. What it approves is recorded with wl sort A-3 --into WP-n/Rn (or --ack "<why>").'));
  assert.deepEqual(readLedger(s.p).asks.map((a) => a.status), ['unsorted', 'ack', 'approval']);
});

test('stop: blocks on the unsorted ask with the exact reason, then allows once sorted', () => {
  const s = setup();
  hook('prompt', input('prompt', s), s);
  const r = hook('stop', input('stop', s), s);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, JSON.stringify({
    decision: 'block',
    reason: [
      'wl: this session still has 1 open item. Finish them, or record why they can\'t be finished yet, then stop.',
      '• A-1 unsorted: "Add a dark mode toggle to Settings and write the release note for it." → wl sort A-1 --into WP-n[/Rn] | wl new "<title>" --from A-1 | wl sort A-1 --ack "<why>"',
      'Stuck on one? wl block <ref> "<reason>" --needs "<action>" --tried "<what you tried>". Need the owner? wl wait <ref> "<question>", then ask it.',
    ].join('\n'),
  }));
  assert.equal(cli(['new', 'Dark mode', '--from', 'A-1'], s).code, 0);
  assert.equal(cli(['req', 'WP-1', 'toggle in Settings', '--check', 'test -f toggle.txt'], s).code, 0);
  assert.equal(cli(['req', 'WP-1', 'release note'], s).code, 0);
  const r2 = hook('stop', input('stop', s, { stop_hook_active: true }), s);
  const out = JSON.parse(r2.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /• WP-1\/R1 open: "toggle in Settings" → do it, then wl verify WP-1\/R1 --run\n/);
  assert.match(out.reason, /• WP-1\/R2 open: "release note" → do it, then wl verify WP-1\/R2 --run "<check>" \(or --how observed\|inspected\)/);
  fs.writeFileSync(path.join(s.repo, 'toggle.txt'), 'on');
  assert.equal(cli(['verify', 'R1', '--run'], s).code, 0);
  assert.equal(cli(['verify', 'R2', '--how', 'inspected', '--what', 'read the note'], s).code, 0);
  assert.deepEqual([hook('stop', input('stop', s, { stop_hook_active: true }), s).stdout], ['']);
});

test('stop: the repeat guard yields with a visible systemMessage', () => {
  const s = setup();
  // between two stops the agent replies, which grows the transcript
  const reply = () => fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: `a-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  hook('prompt', input('prompt', s), s);
  assert.equal(JSON.parse(hook('stop', input('stop', s), s).stdout).decision, 'block');
  reply();
  assert.equal(JSON.parse(hook('stop', input('stop', s, { stop_hook_active: true }), s).stdout).decision, 'block');
  reply();
  // the owner's decision (29 Nov): three ignored blocks, then the turn may end, shown to the owner
  assert.equal(JSON.parse(hook('stop', input('stop', s, { stop_hook_active: true }), s).stdout).decision, 'block');
  reply();
  const y = hook('stop', input('stop', s, { stop_hook_active: true }), s);
  // the fixture sends session_crons: [] (a host that lists wakeups, with none scheduled): the yield says so (WP-10/R5)
  assert.equal(y.stdout, JSON.stringify({ systemMessage: 'wl: Stopped with open items: A-1 (unsorted). The gate blocked 3 times with no change, so it let this stop through; they are still open (wl status). · no wakeup is scheduled in this session' }));
  const L = readLedger(s.p);
  assert.equal(L.counters.blocks, 3);
  assert.equal(L.counters.yields, 1);
});

test('stop: a turn the repeat guard let end is shown to the owner once, at the next session start', () => {
  const s = setup();
  const reply = () => fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: `a-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  hook('prompt', input('prompt', s), s);
  for (let i = 0; i < 3; i++) {
    assert.equal(JSON.parse(hook('stop', input('stop', s, { stop_hook_active: i > 0 }), s).stdout).decision, 'block');
    reply();
  }
  const y = JSON.parse(hook('stop', input('stop', s, { stop_hook_active: true }), s).stdout);
  assert.equal(y.decision, undefined);
  const next = JSON.parse(hook('session-start', input('session-start', s, { source: 'resume' }), s).stdout || '{}');
  assert.match(next.systemMessage ?? '', /a turn ended with work still open: A-1 \(unsorted\)/);
  assert.match(next.systemMessage ?? '', /still open \(wl status\)/);
  const again = JSON.parse(hook('session-start', input('session-start', s, { source: 'resume' }), s).stdout || '{}');
  assert.doesNotMatch(again.systemMessage ?? '', /a turn ended with work still open/, 'shown once');
});

test('stop: sweeps a message queued mid-turn and blocks on it', () => {
  const s = setup();
  hook('session-start', input('session-start', s), s);
  hook('prompt', input('prompt', s, { prompt: 'thanks' }), s);
  fs.appendFileSync(s.transcript, JSON.stringify({ type: 'attachment', uuid: 'q-77', timestamp: new Date().toISOString(), isSidechain: false, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'Also rename the Settings title to Preferences.' } }) + '\n');
  const r = hook('stop', input('stop', s), s);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /• A-2 unsorted: "Also rename the Settings title to Preferences\."/);
  assert.equal(readLedger(s.p).asks[1].source, 'queued');
});

test('answer: an offered label is a decision, free text becomes an unsorted note', () => {
  const s = setup();
  hook('prompt', input('prompt', s), s);
  cli(['new', 'Dark mode', '--from', 'A-1'], s);
  cli(['req', 'WP-1', 'accent colour for the toggle'], s);
  cli(['wait', 'R1', 'Which accent colour should the toggle use?'], s);
  const r = hook('answer', input('answer', s), s);
  assert.equal(r.code, 0);
  // review round 3: the hook's answer ends the wait at once, but the decision on R1 waits until the
  // transcript records the answer (hook input alone is provisional), so it no longer says "decision".
  // Review round 4: an answer no wait asked exactly (the screens question) is no longer filed under
  // the one active package; it is an unsorted ask for the agent to sort.
  assert.equal(r.stdout, ctxOut('PostToolUse', 'wl: Answer to "Which accent colour should the toggle use?" recorded for WP-1/R1 as A-2 (Blue); WP-1/R1 is open again: finish it before you stop. Answer to "Which screens get the toggle?" captured as A-3 (Settings, You), unsorted: no wait asked exactly this, so sort it before you stop. Note "and keep Home as it is" captured as A-4 (unsorted): sort it before you stop.'));
  let L = readLedger(s.p);
  assert.equal(L.packages[0].requirements[0].state, 'open');
  assert.equal(L.packages[0].requirements[0].decisions, undefined, 'no decision from hook input alone');
  const fx = input('answer', s);
  answered(s, fx.tool_use_id, fx.tool_input.questions, fx.tool_response.answers);
  hook('stop', input('stop', s), s); // the Stop hook reads the transcript, which confirms the answer
  L = readLedger(s.p);
  const R1 = L.packages[0].requirements[0];
  assert.equal(R1.state, 'open');
  assert.deepEqual(R1.decisions.map((d) => d.answer), ['Blue']);
  assert.deepEqual(L.asks.slice(1).map((a) => [a.id, a.source, a.status]), [['A-2', 'answer', 'sorted'], ['A-3', 'answer', 'unsorted'], ['A-4', 'answer', 'unsorted']]);
  assert.equal(L.asks[3].text, 'and keep Home as it is');
  // other tools are ignored
  assert.equal(hook('answer', input('answer', s, { tool_name: 'Bash' }), s).stdout, '');
});

test('prompt: a waiting item gets the "does this answer" hint, and similar asks are flagged', () => {
  const s = setup();
  hook('prompt', input('prompt', s), s);
  cli(['new', 'Dark mode', '--from', 'A-1'], s);
  cli(['req', 'WP-1', 'accent colour'], s);
  cli(['wait', 'R1', 'Blue or green?'], s);
  const r = hook('prompt', input('prompt', s, { prompt: 'green please' }), s);
  assert.equal(r.stdout, ctxOut('UserPromptSubmit', 'wl: captured A-2 (unsorted). The Stop gate counts it as open until it is sorted, with wl sort A-2 --into WP-n[/Rn], wl new "<title>" --from A-2 or wl sort A-2 --ack "<why>". This may answer WP-1/R1 ("Blue or green?"): that wait has ended.'));
  const r2 = hook('prompt', input('prompt', s, { prompt: 'Please add the dark mode toggle to Settings and write its release note' }), s);
  assert.match(JSON.parse(r2.stdout).hookSpecificOutput.additionalContext, /Similar earlier: A-1 \(sorted → WP-1 \(active\)\)\. This may repeat undelivered work or a regression\./);
});

test('session-start after /clear in the same process takes the work over and shows it', () => {
  const s = setup();
  hook('session-start', input('session-start', s), s);
  hook('prompt', input('prompt', s), s);
  cli(['new', 'Dark mode', '--from', 'A-1'], s);
  cli(['req', 'WP-1', 'toggle in Settings'], s);
  const r = hook('session-start', input('session-start', s, { session_id: S2, source: 'clear' }), s);
  assert.equal(r.code, 0);
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.length <= 3000);
  assert.match(text, /^Work ledger \(wl\): open work in this project\. Details: wl status/);
  assert.match(text, /Taken over from the previous session in this process \(clear\): WP-1/);
  assert.match(text, /This session \(22222222\):\n- WP-1 "Dark mode" \(active\): R1 open "toggle in Settings"/);
  assert.equal(readLedger(s.p).packages[0].owner.session, S2);
  // a fresh session in another process sees it as another session's work, with how to claim
  const r2 = hook('session-start', input('session-start', s, { session_id: '33333333-cccc-4ccc-8ccc-000000000003', source: 'startup' }), s, { CLAUDE_PID: '999992' });
  const t2 = JSON.parse(r2.stdout).hookSpecificOutput.additionalContext;
  assert.match(t2, /Other sessions:\n- WP-1 "Dark mode" \(active, 1 open\): session 22222222, last seen [^\n]*→ wl claim WP-1/);
});

test('fail open: bad input, never a block, always visible; a Stop on a corrupt ledger exits non-zero', () => {
  const s = setup();
  const r = hook('prompt', '{not json', s);
  assert.equal(r.code, 0);
  const msg = JSON.parse(r.stdout).systemMessage;
  assert.match(msg, /^Ledger capture failed: .* \(see .*errors\.log\)$/);
  assert.match(fs.readFileSync(s.p.errors, 'utf8'), /\[hook prompt\]/);
  hook('prompt', input('prompt', s), s);
  fs.writeFileSync(s.p.file, '{ broken');
  // a Stop that can't check the turn is not an answer (WP-13/R1): a non-zero exit with the failure on
  // stderr, which bin/wl-stop-guard blocks like a crash (tests/review34-stop-handler-failure.test.js)
  const st = hook('stop', input('stop', s), s);
  assert.equal(st.code, 1);
  assert.equal(st.stdout, '');
  assert.match(st.stderr, /^wl hook stop failed: Ledger capture failed: ledger\.json is not valid JSON/);
});

test('every hook logs its latency; wl stats reports p50 and p95', () => {
  const s = setup();
  hook('session-start', input('session-start', s), s);
  for (let i = 0; i < 3; i++) hook('prompt', input('prompt', s, { prompt: `request number ${i}` }), s);
  hook('stop', input('stop', s), s);
  const lines = fs.readFileSync(s.p.metrics, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ['session-start', 'prompt', 'prompt', 'prompt', 'stop']);
  assert.ok(lines.every((l) => typeof l.ms === 'number' && l.ms >= 0));
  const st = cli(['stats'], s);
  assert.equal(st.code, 0);
  assert.match(st.stdout, /Hook latency \(ms\): .*prompt p50 \d+ p95 \d+ \(n=3\)/);
  assert.match(st.stdout, /Gate: 1 blocks, 0 yields, 0 false-block reports/);
});

// Review round 2: two hook captures at one transcript position are no longer merged at the
// hook (two real submissions can share a position before the host writes them); the
// transcript decides, and the capture no event claims is marked a duplicate.
test('the owner saying the same thing twice is two asks; one prompt seen by two hook registrations is one', () => {
  const s = setup();
  hook('prompt', input('prompt', s, { prompt: 'Run the full test suite again.' }), s);
  hook('prompt', input('prompt', s, { prompt: 'Run the full test suite again.' }), s); // the same event, a second registration
  let L = readLedger(s.p);
  assert.equal(L.asks.length, 2, 'not merged before the transcript shows how many events there were');
  // the transcript later shows that one event: one ask, and the other capture is its duplicate
  fs.appendFileSync(s.transcript, JSON.stringify({ type: 'user', uuid: 'u-1', timestamp: L.asks[0].at, origin: { kind: 'human' }, message: { role: 'user', content: 'Run the full test suite again.' } }) + '\n');
  hook('stop', input('stop', s), s);
  L = readLedger(s.p);
  assert.deepEqual(L.asks.map((a) => [a.uuid ?? null, a.status, a.dup_of ?? null]), [['u-1', 'unsorted', null], [null, 'duplicate', 'A-1']]);
  // a minute later the owner really says it again: a second ask, not dropped
  const later = new Date(Date.parse(L.asks[0].at) + 60000).toISOString();
  fs.appendFileSync(s.transcript, JSON.stringify({ type: 'user', uuid: 'u-2', timestamp: later, origin: { kind: 'human' }, message: { role: 'user', content: 'Run the full test suite again.' } }) + '\n');
  hook('stop', input('stop', s, { stop_hook_active: true }), s);
  assert.deepEqual(readLedger(s.p).asks.filter((a) => a.status !== 'duplicate').map((a) => a.uuid), ['u-1', 'u-2']);
});

test('fail open, visibly: empty hook input; an unattended desktop session says it is not captured', () => {
  const s = setup();
  const r = hook('prompt', '', s);
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /^Ledger capture failed: the hook input was empty/);
  const u = runWl(['hook', 'session-start'], { cwd: s.repo, env: { WL_CMD: 'wl', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, input: JSON.stringify(input('session-start', s)) });
  assert.equal(u.code, 0);
  assert.match(JSON.parse(u.stdout).systemMessage, /not marked attended/);
  const pr = runWl(['hook', 'session-start'], { cwd: s.repo, env: { WL_CMD: 'wl', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, input: JSON.stringify(input('session-start', s)) });
  assert.equal(pr.stdout, '', 'claude -p and SDK runs stay silent');
});

test("answers: the question the agent wrote is not the owner's words; the option they chose is", () => {
  const s = setup();
  hook('prompt', input('prompt', s), s);
  cli(['new', 'Dark mode', '--from', 'A-1'], s);
  cli(['req', 'WP-1', 'accent colour for the toggle'], s);
  hook('answer', input('answer', s, {
    tool_input: { questions: [{ question: 'Should I defer the accent colour until the next release?', options: [{ label: 'Keep it in this release' }, { label: 'Defer it' }] }] },
    tool_response: { answers: { 'Should I defer the accent colour until the next release?': 'Keep it in this release' } },
  }), s);
  const r = cli(['defer', 'R1', '--owner', 'defer the accent colour until the next release'], s);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not in any captured owner message/);
  const q2 = [{ question: 'And now?', options: [{ label: 'Defer it' }, { label: 'Keep it' }] }];
  hook('answer', input('answer', s, { tool_use_id: 'toolu_2', tool_input: { questions: q2 }, tool_response: { answers: { 'And now?': 'Defer it' } } }), s);
  answered(s, 'toolu_2', q2, { 'And now?': 'Defer it' }); // the transcript records the tool result: confirmed
  const ok = cli(['defer', 'R1', '--owner', 'Defer it'], s);
  assert.equal(ok.code, 0, ok.stderr);
});

test('prompt: an approval while a package is paused says how to resume it', () => {
  const s = setup();
  owner(s, 'Build the five parts, but stop after two for now.');
  cli(['new', 'Five parts', '--from', 'A-1'], s);
  cli(['req', 'WP-1', 'part one'], s);
  cli(['pause', 'WP-1', '--owner', 'stop after two for now'], s);
  const r = hook('prompt', input('prompt', s, { prompt: 'ok go ahead' }), s);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Paused by the owner: WP-1 "Five parts" \(1 open\)\. wl start WP-1 resumes it\./);
});

test('e2e run 2 replay: wl not on PATH, an ack parks work; the label stays "wl:" and the ack resurfaces', () => {
  const s = setup();
  // as in the real run: no WL_CMD, and wl is not on PATH (this machine may link it into ~/.local/bin)
  const env = { WL_CMD: '', PATH: pathWithoutWl() };
  hook('prompt', input('prompt', s, { prompt: 'Five parts, one file each: alpha, bravo, charlie, delta, echo. Do only parts 1 and 2 now, then stop and report.' }), s, env);
  const b = JSON.parse(hook('stop', input('stop', s), s, env).stdout);
  assert.equal(b.decision, 'block');
  assert.match(b.reason, /^wl: this session still has 1 open item/);
  assert.match(b.reason, /→ \/\S+\/bin\/wl sort A-1 --into/, 'commands carry the runnable path');
  cli(['sort', 'A-1', '--ack', 'parts 1-2 done; parts 3-5 on hold until the owner asks'], s);
  const a = JSON.parse(hook('stop', input('stop', s, { stop_hook_active: true }), s, env).stdout);
  assert.match(a.systemMessage, /acknowledged without work: A-1/);
  // a new session in this project sees the parked work
  const ctx = JSON.parse(hook('session-start', input('session-start', s, { session_id: S2, source: 'startup' }), s, { CLAUDE_PID: '999996' }).stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /Acknowledged without a package in the last 24 h .*A-1 "Five parts, one file each/);
  assert.match(cli(['status'], s).stdout, /Acknowledged without a package in the last 24 h/);
});

test('the PostToolUse answer fixture and the hook inputs parse as the real schema shapes', () => {
  const a = readJson(path.join(FIXTURES, 'hooks', 'answer.json'));
  assert.equal(a.tool_name, 'AskUserQuestion');
  assert.ok(Array.isArray(a.tool_input.questions) && typeof a.tool_response.answers === 'object');
  const st = readJson(path.join(FIXTURES, 'hooks', 'stop.json'));
  assert.equal(st.stop_hook_active, false);
  assert.ok(Array.isArray(st.background_tasks));
});
