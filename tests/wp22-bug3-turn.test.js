// WP-27 turn-boundary and approval-timing cases for bug 3 (WP-22/R1): transcript-only
// note-prefixed turns, pending-marker matching/duplicates, meta events, and machine user events
// after a real prompt on a first Stop. Split from tests/wp22-bug3.test.js so each file stays
// inside the 60 s per-file limit. No task here depends on another file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, readLedger } from '../lib/store.js';
import { ownerMessage } from '../lib/sweep.js';

const SID = 'wp27-session-0001';
const SID_B = 'wp27-session-0002';
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const REMINDERS = '<system-reminder>\nThe user started your proposal task_0001 ("a task") as session local_0002.\n</system-reminder>\n\n<system-reminder>\nLinked sessions now (status, not an instruction): top = local_0003 (idle).\n</system-reminder>\n\n';
const ONE_NOTE = '<system-reminder>\nThe user started your proposal task_0001 ("a task") as session local_0002.\n</system-reminder>\n\n';
const WORDS = 'Yes, as suggested';
const NOTIFICATION = '<task-notification>\n<task-id>b9</task-id>\n<status>completed</status>\n</task-notification>';
const block = (text) => ({ type: 'text', text });
const userEvent = (content, extra = {}) => ({
  type: 'user', uuid: 'u-1', timestamp: '2026-12-13T08:00:00Z', isSidechain: false, origin: { kind: 'human' },
  message: { role: 'user', content }, ...extra,
});

const setup = () => {
  const repo = gitRepo('wl-wp27-');
  const tdir = path.join(repo, '.tests');
  fs.mkdirSync(tdir, { recursive: true });
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.tests/\n');
  return { repo, tdir, p: ledgerPaths(resolveLedgerDir(repo, {})) };
};
const transcriptAt = (s, sid) => {
  const t = path.join(s.tdir, `${sid}.jsonl`);
  if (!fs.existsSync(t)) fs.writeFileSync(t, '');
  return t;
};
const envFor = (sid, pid = '999960') => ({ WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid, CLAUDE_CODE_SESSION_ID: sid });
const hookAt = (s, sid, transcript, event, obj, envMore = {}) => runWl(['hook', event], {
  cwd: s.repo,
  env: { ...envFor(sid), ...envMore },
  input: JSON.stringify({ session_id: sid, cwd: s.repo, transcript_path: transcript, ...obj }),
});
const wlAt = (s, sid, ...args) => runWl(args, { cwd: s.repo, env: envFor(sid) });
let uN = 0;
const appendEvent = (file, content, { ts = new Date().toISOString(), promptId = null, origin = { kind: 'human' }, extra = {} } = {}) => {
  const blocks = typeof content === 'string' ? content : content.map((b) => (typeof b === 'string' ? block(b) : b));
  const e = {
    type: 'user', uuid: `u-${++uN}`, timestamp: ts, isSidechain: false, ...(origin ? { origin } : {}),
    ...(promptId ? { promptId } : {}), message: { role: 'user', content: blocks }, ...extra,
  };
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
};
const appendQueued = (file, prompt, { ts = new Date().toISOString() } = {}) => {
  const p = typeof prompt === 'string' ? prompt : prompt.map((b) => (typeof b === 'string' ? block(b) : b));
  fs.appendFileSync(file, `${JSON.stringify({
    type: 'attachment', uuid: `q-${++uN}`, timestamp: ts, isSidechain: false,
    attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: p, timestamp: ts },
  })}\n`);
};
const asksOf = (s) => readLedger(s.p).asks;

test('WP-22/R1 (round 52) a transcript-only note-prefixed turn (no prompt hook) still blocks the previous turn\'s words', () => {
  const s = setup();
  const sidA = SID;
  const sidB = SID_B;
  const tA = transcriptAt(s, sidA);
  const tB = transcriptAt(s, sidB);
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel the export.' });
  appendEvent(tA, 'Cancel the export.', { ts: ago(30000) });
  hookAt(s, sidA, tA, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(wlAt(s, sidA, 'sort', 'A-1', '--ack', 'done').code, 0);
  // turn 2 reaches the transcript only: no prompt hook ran for it
  appendEvent(tA, [REMINDERS, 'Keep the export.'], { ts: ago(10000) });
  assert.equal(wlAt(s, sidA, 'new', 'Export').code, 0);
  assert.equal(wlAt(s, sidA, 'req', 'WP-1', 'keep the export').code, 0);
  assert.equal(wlAt(s, sidA, 'handoff', 'WP-1', '--next', 'B takes it').code, 0);
  assert.equal(wlAt(s, sidB, 'claim', 'WP-1').code, 0);
  const c = wlAt(s, sidB, 'cancel', 'WP-1/R1', '--owner', 'Cancel the export.');
  assert.notEqual(c.code, 0, `old words cancelled a transcript-only new turn: ${c.stdout}${c.stderr}`);
  assert.match(c.stderr, /before WP-1\/R1 existed/);
  assert.equal(readLedger(s.p).packages.find((x) => x.id === 'WP-1').requirements[0].state, 'open');
  // the failed command rolls the reconciliation back with the ledger write; the refusal is the proof
});

test('WP-22/R1 (round 52) a requirement added in a later transcript-only note-prefixed turn blocks old words too', () => {
  const s = setup();
  const sidA = SID;
  const sidB = SID_B;
  const tA = transcriptAt(s, sidA);
  const tB = transcriptAt(s, sidB);
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel the export.' });
  appendEvent(tA, 'Cancel the export.', { ts: ago(30000) });
  hookAt(s, sidA, tA, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  wlAt(s, sidA, 'sort', 'A-1', '--ack', 'done');
  assert.equal(wlAt(s, sidA, 'new', 'Export').code, 0); // package made in turn 1
  appendEvent(tA, [REMINDERS, 'Keep the export.'], { ts: ago(10000) }); // turn 2 only in the transcript
  assert.equal(wlAt(s, sidA, 'req', 'WP-1', 'keep the export').code, 0);
  assert.equal(wlAt(s, sidA, 'handoff', 'WP-1', '--next', 'B takes it').code, 0);
  assert.equal(wlAt(s, sidB, 'claim', 'WP-1').code, 0);
  const c = wlAt(s, sidB, 'cancel', 'WP-1/R1', '--owner', 'Cancel the export.');
  assert.notEqual(c.code, 0, `old words cancelled a requirement made in a later turn: ${c.stdout}${c.stderr}`);
  assert.match(c.stderr, /before WP-1\/R1 existed/);
  assert.equal(readLedger(s.p).packages.find((x) => x.id === 'WP-1').requirements[0].state, 'open');
});

test('WP-22/R1 (round 52) a notes-only turn still blocks earlier words for work made in it', () => {
  const s = setup();
  const sidA = SID;
  const sidB = SID_B;
  const tA = transcriptAt(s, sidA);
  const tB = transcriptAt(s, sidB);
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel the export.' });
  appendEvent(tA, 'Cancel the export.', { ts: ago(20000) });
  hookAt(s, sidA, tA, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(wlAt(s, sidA, 'sort', 'A-1', '--ack', 'done').code, 0);
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: REMINDERS });
  appendEvent(tA, [REMINDERS], { ts: ago(10000) });
  assert.equal(wlAt(s, sidA, 'new', 'Export').code, 0);
  assert.equal(wlAt(s, sidA, 'req', 'WP-1', 'keep the export').code, 0);
  assert.equal(wlAt(s, sidA, 'handoff', 'WP-1', '--next', 'B takes it').code, 0);
  assert.equal(wlAt(s, sidB, 'claim', 'WP-1').code, 0);
  const c = wlAt(s, sidB, 'cancel', 'WP-1/R1', '--owner', 'Cancel the export.');
  assert.notEqual(c.code, 0, `old words cancelled work made in a notes-only turn: ${c.stdout}${c.stderr}`);
  assert.match(c.stderr, /before WP-1\/R1 existed/);
  assert.equal(readLedger(s.p).packages.find((x) => x.id === 'WP-1').requirements[0].state, 'open');
});

// ---------- pending markers: matching, duplicates, ordering, incomplete read ----------

test('WP-22/R1 a note-prefixed prompt whose transcript event was written before the hook is still captured', () => {
  for (const sessionStart of [false, true]) {
    const s = setup();
    const sid = SID;
    const t = transcriptAt(s, sid);
    if (sessionStart) hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
    const ts = new Date().toISOString();
    appendEvent(t, [REMINDERS, WORDS], { ts });
    const r = hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}` });
    assert.equal(r.code, 0, r.stderr);
    const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    assert.deepEqual(asksOf(s).map((a) => [a.text, a.source, a.confirmed?.via ?? null]), [[WORDS, 'prompt', 'transcript']]);
    const L = readLedger(s.p);
    const marker = L.sessions[sid].pending_prompts?.[0];
    assert.ok(marker?.resolved, `marker unresolved (sessionStart=${sessionStart}): ${JSON.stringify(marker)}`);
  }
});

test('WP-22/R1 a note-prefixed prompt hook records a marker with no text and does not end a wait', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  assert.equal(wlAt(s, sid, 'new', 'Export').code, 0);
  assert.equal(wlAt(s, sid, 'req', 'WP-1', 'do the export').code, 0);
  assert.equal(wlAt(s, sid, 'wait', 'R1', 'Which export?').code, 0);
  const r = hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}`, prompt_id: 'pid-field' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  const L = readLedger(s.p);
  assert.deepEqual(L.asks, []);
  assert.equal(L.packages[0].requirements[0].state, 'waiting');
  const m = L.sessions[sid].pending_prompts?.[0];
  assert.ok(m && m.id && m.at && typeof m.mark === 'number' && m.prompt_id === 'pid-field' && m.sha && m.resolved === null);
  assert.doesNotMatch(JSON.stringify(m), /system-reminder|Yes, as suggested/);
  const metrics = fs.readFileSync(s.p.metrics, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert.equal(metrics.filter((x) => x.event === 'prompt').at(-1).result, 'silent');
});

test('WP-22/R1 pending markers match with a prompt_id on either side, by position when the other lacks one', () => {
  // marker has prompt_id; transcript event has none
  {
    const s = setup();
    const sid = SID;
    const t = transcriptAt(s, sid);
    hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
    hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}`, prompt_id: 'pid-hook' });
    appendEvent(t, [REMINDERS, WORDS]);
    const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    assert.ok(readLedger(s.p).sessions[sid].pending_prompts[0].resolved, 'marker resolved by position');
  }
  // marker has no prompt_id; transcript event has promptId
  {
    const s = setup();
    const sid = SID;
    const t = transcriptAt(s, sid);
    hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
    hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}` });
    appendEvent(t, [REMINDERS, WORDS], { promptId: 'pid-event' });
    const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    assert.ok(readLedger(s.p).sessions[sid].pending_prompts[0].resolved, 'marker resolved by position');
  }
  // contradictory ids do not match by position: the marker stays unresolved (fail closed)
  {
    const s = setup();
    const sid = SID;
    const t = transcriptAt(s, sid);
    hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
    hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}`, prompt_id: 'pid-hook' });
    appendEvent(t, [REMINDERS, WORDS], { promptId: 'pid-other' });
    hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(readLedger(s.p).sessions[sid].pending_prompts[0].resolved, null);
  }
});

test('WP-22/R1 duplicate hook registrations create one marker, before and after its event is resolved', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  appendEvent(t, [REMINDERS, WORDS], { promptId: 'pid-dup' });
  const payload = { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}`, prompt_id: 'pid-dup' };
  hookAt(s, sid, t, 'prompt', payload); // resolves/captures the event already in the transcript
  hookAt(s, sid, t, 'prompt', payload); // duplicate registration after resolution
  const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  const L = readLedger(s.p);
  assert.equal(L.sessions[sid].pending_prompts?.length, 1, JSON.stringify(L.sessions[sid].pending_prompts));
  assert.equal(asksOf(s).filter((a) => a.text === WORDS).length, 1);
});

test('WP-22/R1 two distinct prompts hooked before the transcript flushes pair FIFO with their events', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\nFirst words.` });
  hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\nSecond words.` });
  appendEvent(t, [REMINDERS, 'First words.'], { ts: '2026-12-13T08:00:01Z' });
  appendEvent(t, [REMINDERS, 'Second words.'], { ts: '2026-12-13T08:00:02Z' });
  const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  const p = readLedger(s.p).sessions[sid].pending_prompts;
  assert.deepEqual(p.map((x) => x.resolved?.at), ['2026-12-13T08:00:01Z', '2026-12-13T08:00:02Z']);
  assert.deepEqual(asksOf(s).map((a) => a.text), ['First words.', 'Second words.']);
});

test('WP-22/R1 a marker resolves from a meta transcript event by prompt_id, and a prompt without a position or id records no marker', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}`, prompt_id: 'pid-meta' });
  appendEvent(t, [REMINDERS], { promptId: 'pid-meta', extra: { isMeta: true } });
  const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, undefined, st.stdout);
  const L = readLedger(s.p);
  assert.equal(L.sessions[sid].pending_prompts[0].resolved?.at != null, true, JSON.stringify(L.sessions[sid].pending_prompts));
  assert.deepEqual(L.asks, []);
  // no transcript path, no prompt_id: no marker is recorded (nothing could ever resolve it)
  const s2 = setup();
  const sid2 = SID;
  const r = runWl(['hook', 'prompt'], {
    cwd: s2.repo,
    env: envFor(sid2),
    input: JSON.stringify({ session_id: sid2, cwd: s2.repo, hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}` }),
  });
  assert.equal(r.code, 0, r.stderr);
  const L2 = readLedger(s2.p);
  assert.equal(L2.sessions[sid2].pending_prompts, undefined);
  assert.deepEqual(L2.asks, []);
});

test('WP-22/R1 first Stop keeps a real prompt when machine user events follow it in the replay', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  const now = Date.now();
  appendEvent(t, 'Keep the export.', { ts: new Date(now - 10000).toISOString() });
  appendEvent(t, '[Request interrupted by user]', { ts: new Date(now - 5000).toISOString(), origin: null });
  appendEvent(t, '<command-name>/compact</command-name>', { ts: new Date(now - 4000).toISOString(), origin: null });
  appendEvent(t, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>', { ts: new Date(now - 3000).toISOString(), origin: { kind: 'task-notification' } });
  appendEvent(t, [ONE_NOTE.replace(/\n\n$/, '')], { ts: new Date(now - 2000).toISOString(), origin: null });
  const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  assert.deepEqual(asksOf(s).map((a) => [a.text, a.source]), [['Keep the export.', 'prompt']]);
});

test('WP-22/R1 (round 52) a later sweep-only prompt bounds work made in a pending note-prefixed turn', () => {
  const s = setup();
  const sidA = SID;
  const sidB = SID_B;
  const tA = transcriptAt(s, sidA);
  const tB = transcriptAt(s, sidB);
  // an ordinary earlier approval, so the refusal below can only be the timing bound
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel the export.' });
  appendEvent(tA, 'Cancel the export.', { ts: ago(30000) });
  hookAt(s, sidA, tA, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(wlAt(s, sidA, 'sort', 'A-1', '--ack', 'done').code, 0);
  // the note-prefixed turn creates a pending marker
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\nPrepare the export.` });
  appendEvent(tA, [REMINDERS, 'Prepare the export.'], { ts: ago(20000) });
  // a later owner prompt only in the transcript, with no prompt hook
  appendEvent(tA, 'Actually keep the export, do not cancel anything.', { ts: ago(10000) });
  assert.equal(wlAt(s, sidA, 'new', 'Export').code, 0);
  assert.equal(wlAt(s, sidA, 'req', 'WP-1', 'keep the export').code, 0);
  assert.equal(wlAt(s, sidA, 'handoff', 'WP-1', '--next', 'B takes it').code, 0);
  assert.equal(wlAt(s, sidB, 'claim', 'WP-1').code, 0);
  const c = wlAt(s, sidB, 'cancel', 'WP-1/R1', '--owner', 'Cancel the export.');
  assert.notEqual(c.code, 0, `older pending-turn words cancelled work after a later prompt: ${c.stdout}${c.stderr}`);
  assert.match(c.stderr, /before WP-1\/R1 existed/);
  assert.equal(readLedger(s.p).packages.find((x) => x.id === 'WP-1').requirements[0].state, 'open');
});

test('WP-22/R1 positional marker matching never binds to an older or machine event', () => {
  // old owner prompt in the transcript, then a note-prefixed hook without a prompt_id
  {
    const s = setup();
    const sid = SID;
    const t = transcriptAt(s, sid);
    appendEvent(t, 'Cancel the export.', { ts: ago(30000) });
    const r = hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\nKeep the export.` });
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /captured A-1/);
    assert.deepEqual(asksOf(s), []);
    const m0 = readLedger(s.p).sessions[sid].pending_prompts[0];
    assert.equal(m0.resolved, null, 'the hook must not bind its marker to the older line ending at its mark');
    appendEvent(t, [REMINDERS, 'Keep the export.'], { ts: ago(10000) });
    const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    assert.ok(readLedger(s.p).sessions[sid].pending_prompts.at(-1).resolved);
    assert.deepEqual(asksOf(s).map((a) => [a.text, a.source]), [['Keep the export.', 'prompt']]);
  }
  // a machine user event at the marker's position must not resolve it; the next owner event does
  {
    const s = setup();
    const sid = SID;
    const t = transcriptAt(s, sid);
    appendEvent(t, '<task-notification>\n<task-id>m1</task-id>\n</task-notification>', { ts: ago(30000), origin: { kind: 'task-notification' } });
    const r = hookAt(s, sid, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\nKeep the export.` });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readLedger(s.p).sessions[sid].pending_prompts[0].resolved, null);
    appendEvent(t, [REMINDERS, 'Keep the export.'], { ts: ago(10000) });
    const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    assert.ok(readLedger(s.p).sessions[sid].pending_prompts[0].resolved);
    assert.deepEqual(asksOf(s).map((a) => [a.text, a.source]), [['Keep the export.', 'prompt']]);
  }
});

test('WP-22/R1 a legacy provenance-less dropped prompt still starts its first-Stop turn boundary', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  const now = Date.now();
  appendEvent(t, `${REMINDERS}Keep the export.`, { ts: new Date(now - 1000).toISOString(), origin: null });
  appendQueued(t, 'Also export CSV.', { ts: new Date(now).toISOString() });
  const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  assert.deepEqual(asksOf(s).map((a) => [a.text, a.source]), [['Also export CSV.', 'queued']]);
});

test('WP-22/R1 a later queued owner message bounds work made after it', () => {
  const s = setup();
  const sidA = SID;
  const sidB = SID_B;
  const tA = transcriptAt(s, sidA);
  const tB = transcriptAt(s, sidB);
  hookAt(s, sidA, tA, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel the export.' });
  appendEvent(tA, 'Cancel the export.', { ts: ago(30000) });
  hookAt(s, sidA, tA, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(wlAt(s, sidA, 'sort', 'A-1', '--ack', 'done').code, 0);
  appendQueued(tA, [REMINDERS, 'Keep the export.'], { ts: ago(10000) });
  hookAt(s, sidA, tA, 'stop', { hook_event_name: 'Stop', stop_hook_active: false }); // captures the queued ask
  assert.equal(wlAt(s, sidA, 'new', 'Export').code, 0);
  assert.equal(wlAt(s, sidA, 'req', 'WP-1', 'keep the export').code, 0);
  assert.equal(wlAt(s, sidA, 'handoff', 'WP-1', '--next', 'B takes it').code, 0);
  assert.equal(wlAt(s, sidB, 'claim', 'WP-1').code, 0);
  const c = wlAt(s, sidB, 'cancel', 'WP-1/R1', '--owner', 'Cancel the export.');
  assert.notEqual(c.code, 0, `older typed words cancelled work after a queued owner message: ${c.stdout}${c.stderr}`);
  assert.match(c.stderr, /before WP-1\/R1 existed/);
});

test('WP-22/R1 duplicate hook registrations before the event is written still make one marker', () => {
  const s = setup();
  const sid = SID;
  const t = transcriptAt(s, sid);
  hookAt(s, sid, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  const payload = { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\n${WORDS}` };
  hookAt(s, sid, t, 'prompt', payload);
  hookAt(s, sid, t, 'prompt', payload);
  appendEvent(t, [REMINDERS, WORDS], { ts: ago(5000) });
  const st = hookAt(s, sid, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  const L = readLedger(s.p);
  assert.equal(L.sessions[sid].pending_prompts?.length, 1, JSON.stringify(L.sessions[sid].pending_prompts));
  assert.equal(asksOf(s).filter((a) => a.text === WORDS).length, 1);
});
