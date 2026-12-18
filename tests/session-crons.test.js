// WP-10/R5: the Stop reads `session_crons` (the session's scheduled wakeups, CronCreate) beside
// `background_tasks`. A background wait on a cron id holds while the cron is listed, and the allow
// note says whether a wakeup is scheduled when the session leaves work open, waiting or blocked.
// Show-only: nothing here blocks that didn't block before.
//
// WP-14/R2 (review round 21): the note lists the crons (id, expression, recurring or one-shot) in
// the payload's order and names no next one. The payload has no firing state, so each rule that
// ranked them (WP-13/R6, R14, R15, R16) was wrong for some history. The tests of the ranking below
// keep their times and crons, and now expect the same list at each of them.
//
// The payload shape is the one a real Stop sent (desktop app 2.1.330, attended, one live CronCreate
// job): session_crons: [{ id, schedule, recurring, prompt }]. The values here are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, typedEvent, wakeupsLine, WAKEUP_LINE } from './helpers.js';
import { emptyLedger } from '../lib/store.js';
import { newPackage, addReq, waitReq, blockReq } from '../lib/model.js';
import { stopGate, waitEnded, notePrompt } from '../lib/gate.js';

const CRON = { id: 'c0ffee12', schedule: '7 9 * * *', recurring: true, prompt: 'Check the nightly build and report what failed, then verify WP-1/R1 if it is green.' };
const ONCE = { id: 'beef0042', schedule: '30 14 3 12 *', recurring: false, prompt: 'Look at the review once.' };
// one cron listed: its id, its expression, and that it recurs (WP-14/R2; the prompt is not shown)
const SHOWN = 'wakeup scheduled: c0ffee12 "7 9 * * *" daily at 09:07 (recurring)';
const NONE = 'no wakeup is scheduled in this session';

// ---------- through the hook, as the host calls it ----------

const HS = '50505050-cccc-4ccc-8ccc-000000000005';
const EVENTS = { 'session-start': 'SessionStart', prompt: 'UserPromptSubmit', stop: 'Stop' };
function ok(r) {
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  return r;
}
/** A session the hooks run in: its transcript, the hooks, the CLI, the owner and the agent. */
function host(pid) {
  const repo = gitRepo('wl-crons-');
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, patch = {}) => runWl(['hook', event], {
    cwd: repo, env, input: JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: EVENTS[event], ...patch }),
  });
  const cli = (...args) => ok(runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } }));
  const owner = (text) => {
    ok(hook('prompt', { prompt: text }));
    typedEvent(transcript, text);
  };
  // the agent's reply between two stops grows the transcript, as a real one does
  const reply = () => fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: `cron-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  // `session_crons` is left out unless a test passes it: an older host sends none
  const stop = (patch = {}) => {
    const r = ok(hook('stop', { stop_hook_active: false, background_tasks: [], ...patch }));
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
  ok(hook('session-start', { source: 'startup' }));
  return { repo, cli, owner, reply, stop };
}
/** One package with one mandatory requirement, from one owner ask. */
function onePart(pid) {
  const h = host(pid);
  h.owner('Fix the nightly build.');
  h.cli('new', 'Nightly', '--from', 'A-1');
  h.cli('req', 'WP-1', 'the nightly build is green');
  return h;
}

test('Stop hook: a background wait on a cron id holds while the cron is in session_crons, and ends when it is gone', () => {
  const h = onePart('999951');
  h.cli('wait', 'R1', 'the morning run checks the build', '--on', 'background', '--job', CRON.id);
  let s = h.stop({ session_crons: [CRON] });
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', new RegExp(`waiting on ${CRON.id}: WP-1/R1`));
  // the cron is gone (deleted, or a one-shot that fired): the wait ends, as for a finished task
  h.reply();
  s = h.stop({ stop_hook_active: true, session_crons: [] });
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /WP-1\/R1 waiting \(job no longer running\)/);
});

test('Stop hook: a one-shot cron holds a wait until it fires', () => {
  const h = onePart('999952');
  h.cli('wait', 'R1', 'one look this afternoon', '--on', 'background', '--job', ONCE.id);
  const s = h.stop({ session_crons: [ONCE] });
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', new RegExp(`waiting on ${ONCE.id}: WP-1/R1`));
});

test('Stop hook: the allow note lists the scheduled wakeup when the session leaves blocked work', () => {
  const h = onePart('999953');
  h.cli('block', 'R1', 'the build machine is down', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun');
  const s = h.stop({ session_crons: [CRON] });
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', /blocked: WP-1\/R1/);
  assert.ok((s.systemMessage ?? '').includes(SHOWN), s.systemMessage);
  assert.ok(!(s.systemMessage ?? '').includes(CRON.prompt.slice(0, 20)), 'the prompt is not shown');
  assert.doesNotMatch(s.systemMessage ?? '', /next wakeup/);
});

test('Stop hook: the allow note says no wakeup is scheduled when session_crons is empty', () => {
  const h = onePart('999954');
  h.cli('block', 'R1', 'the build machine is down', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun');
  const s = h.stop({ session_crons: [] });
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', /blocked: WP-1\/R1/);
  assert.ok((s.systemMessage ?? '').includes(NONE), s.systemMessage);
});

test('Stop hook: the allow note says nothing about wakeups when the host sends no session_crons', () => {
  const h = onePart('999955');
  h.cli('block', 'R1', 'the build machine is down', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun');
  const s = h.stop();
  assert.equal(s.decision, undefined, JSON.stringify(s));
  assert.match(s.systemMessage ?? '', /blocked: WP-1\/R1/);
  assert.doesNotMatch(s.systemMessage ?? '', /wakeup/);
});

test('Stop hook: session_crons never blocks, and adds nothing when no work is left open', () => {
  // open work blocks as before, whatever is scheduled
  const h = onePart('999956');
  for (const crons of [[CRON], []]) {
    const s = h.stop({ session_crons: crons });
    assert.equal(s.decision, 'block', JSON.stringify(s));
    assert.doesNotMatch(s.reason, /wakeup/);
    h.reply();
  }
  // finished work: the stop is allowed and no wakeup line is shown, with a cron or without
  h.cli('done', 'R1');
  h.cli('verify', 'R1', '--how', 'inspected', '--what', 'read the build log');
  for (const crons of [[CRON], []]) {
    h.reply();
    const s = h.stop({ session_crons: crons });
    assert.equal(s.decision, undefined, JSON.stringify(s));
    assert.doesNotMatch(s.systemMessage ?? '', /wakeup/);
  }
  // a session with no ledger work at all
  const bare = host('999957');
  for (const crons of [[CRON], []]) assert.deepEqual(bare.stop({ session_crons: crons }), {});
});

// ---------- the gate itself ----------

const S1 = 'sess-5555-cccc';
const T0 = Date.parse('2026-12-02T01:00:00Z');
const at = (min) => T0 + min * 60000;
const ctx = (now = at(1)) => ({ session: S1, pid: 505, now });
function ledger(n = 1) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 505 };
  notePrompt(L, ctx(at(0)));
  newPackage(L, ctx(), { title: 'Crons' });
  for (let i = 1; i <= n; i++) addReq(L, ctx(), 'WP-1', { text: `part ${i}` });
  return L;
}

test('waitEnded: a job id found in sessionCrons is live; a cron never extends a wait past 30 minutes', () => {
  const t = Date.parse('2026-12-02T02:00:00Z');
  const bg = { at: new Date(t).toISOString(), on: 'background', job: CRON.id };
  const w = (o) => waitEnded(bg, { now: t + 60000, lastPromptAt: null, ...o });
  assert.equal(w({ backgroundTasks: [], sessionCrons: [CRON] }), '', 'holds while the cron is listed');
  assert.equal(w({ backgroundTasks: [], sessionCrons: [ONCE] }), 'job no longer running', 'another cron is not this job');
  assert.equal(w({ backgroundTasks: [], sessionCrons: [] }), 'job no longer running');
  assert.equal(w({ backgroundTasks: [] }), 'job no longer running', 'an older host: tasks alone decide, as before');
  assert.equal(w({ backgroundTasks: [{ id: CRON.id, status: 'running' }], sessionCrons: [] }), '', 'a running task still holds');
  assert.equal(w({ sessionCrons: [] }), '', 'no task list: the job is not known to have ended, as before');
  // a wait that names the cron in a sentence, as a task id may be named
  assert.equal(waitEnded({ ...bg, job: `cron ${CRON.id} (morning run)` }, { now: t + 60000, backgroundTasks: [], sessionCrons: [CRON] }), '');
  // malformed entries are not a live job, and don't throw
  assert.equal(w({ backgroundTasks: [], sessionCrons: [null, 'x', {}, { id: '' }] }), 'job no longer running');
  assert.equal(waitEnded(bg, { now: t + 31 * 60000, lastPromptAt: null, backgroundTasks: [], sessionCrons: [CRON] }), 'wait expired');
});

test('stopGate: a wait on a live cron allows the stop and lists the wakeup; without the cron it blocks as before', () => {
  const L = ledger();
  waitReq(L, ctx(at(2)), 'R1', { on: 'background', job: CRON.id });
  const d = stopGate(L, ctx(at(3)), { backgroundTasks: [], sessionCrons: [CRON] });
  assert.equal(d.action, 'allow');
  assert.ok(d.systemMessage.includes(`waiting on ${CRON.id}: WP-1/R1`), d.systemMessage);
  assert.ok(d.systemMessage.includes(SHOWN), d.systemMessage);
  const gone = stopGate(L, ctx(at(4)), { backgroundTasks: [], sessionCrons: [] });
  assert.equal(gone.action, 'block');
  assert.match(gone.reason, /job no longer running/);
  assert.doesNotMatch(gone.reason, /wakeup/);
});

// WP-13/R6 (review round 17): the note named the first cron listed, whichever fires next; R6 then
// worked out the one that fires next from each 5-field schedule and now. WP-14/R2 took that out:
// the note lists them as the payload does, at any time, and says they are in no order.
/** A ledger whose session leaves blocked work at `now`, so the allow note carries the wakeup line. */
function wakeupAt(now, crons) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 505 };
  const c = (ms) => ({ session: S1, pid: 505, now: ms });
  notePrompt(L, c(now - 3 * 60000));
  newPackage(L, c(now - 2 * 60000), { title: 'Crons' });
  addReq(L, c(now - 2 * 60000), 'WP-1', { text: 'part 1' });
  blockReq(L, c(now - 60000), 'R1', 'the build machine is down', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const d = stopGate(L, c(now), { backgroundTasks: [], sessionCrons: crons });
  assert.equal(d.action, 'allow');
  assert.doesNotMatch(d.systemMessage, /next wakeup/);
  return WAKEUP_LINE.exec(d.systemMessage)?.[1] ?? d.systemMessage;
}
// local time: Wednesday 2 December 2026
const local = (h, m = 0, s = 0, day = 2) => new Date(2026, 11, day, h, m, s).getTime();
const cron = (id, schedule, prompt, recurring = true) => ({ id, schedule, recurring, prompt });
/** The crons `list` at `now`: the same list, in the payload's order, whatever the time. */
const lists = (now, list, why) => assert.equal(wakeupAt(now, list), wakeupsLine(list), why);

test('stopGate: with several crons the note lists them all in the payload\'s order, at every time (it named the one that fires next: WP-13/R6, R14)', () => {
  const at13 = cron('aaaa0001', '0 13 * * *', 'the 13:00 run');
  const at10 = cron('aaaa0002', '0 10 * * *', 'the 10:00 run');
  assert.equal(wakeupAt(local(1), [at13, at10]), 'wakeups scheduled (2, in no order): aaaa0001 "0 13 * * *" daily at 13:00 (recurring), aaaa0002 "0 10 * * *" daily at 10:00 (recurring)');
  // the round-17 probes: 01:00 with 13:00 then 10:00; 08:00 with 18:00 then 08:01
  lists(local(1), [at13, at10]);
  const at18 = cron('aaaa0003', '0 18 * * *', 'the 18:00 run');
  const at0801 = cron('aaaa0004', '1 8 * * *', 'the 08:01 run');
  lists(local(8), [at18, at0801]);
  // the order listed is the order shown
  lists(local(1), [at10, at13]);
  lists(local(8), [at0801, at18]);
  // now decides nothing: between the two, after both
  lists(local(11), [at10, at13]);
  lists(local(14), [at13, at10]);
  // nor does a minute that has begun (WP-13/R14 took it as still to fire for 30 minutes)
  lists(local(10, 0, 30), [at10, at13]);
  lists(local(10, 31), [at10, at13]);
  // three listed
  lists(local(1), [at18, at13, at10]);
  // the pair the hook tests use: 09:07 every day, and once on 3 December at 14:30
  lists(local(3), [ONCE, CRON]);
  assert.equal(wakeupAt(local(10, 0, 0, 3), [CRON, ONCE]), 'wakeups scheduled (2, in no order): c0ffee12 "7 9 * * *" daily at 09:07 (recurring), beef0042 "30 14 3 12 *" on 3 Dec at 14:30 (one-shot)', 'on the 3rd, after 09:07');
});

test('stopGate: the schedule\'s expression is always shown, whatever its five fields say; five common forms get their words beside it (WP-14/R4), and lists, ranges and other steps get none', () => {
  const daily = cron('bbbb0001', '30 23 * * *', 'tonight');
  // 2 December 2026 is a Wednesday (3): a Monday cron is five days off, a Thursday one is tomorrow
  const monday = cron('bbbb0002', '0 9 * * 1', 'Monday morning');
  const thursday = cron('bbbb0003', '0 8 * * 4', 'Thursday morning');
  lists(local(9, 30), [monday, daily]);
  lists(local(23, 45), [monday, thursday]);
  // 0 and 7 are both Sunday (6 December)
  const sunday7 = cron('bbbb0004', '0 9 * * 7', 'Sunday, as 7');
  lists(local(9, 30), [monday, sunday7]);
  // a day of the month and a month
  const newYear = cron('bbbb0005', '0 0 1 1 *', 'the new year');
  const third = cron('bbbb0006', '0 10 3 12 *', 'once, on the 3rd', false);
  lists(local(9, 30), [newYear, third]);
  // a recurring job's date that has passed this year, and a one-shot for that date that is still listed
  // (WP-13/R16 took the one-shot as overdue, so next)
  const first = cron('bbbb0007', '0 10 1 12 *', 'every 1 December');
  lists(local(9, 30), [first, monday]);
  const firstOnce = cron('bbbb0013', '0 10 1 12 *', 'once, on the 1st', false);
  lists(local(9, 30), [firstOnce, monday]);
  assert.equal(wakeupAt(local(9, 30), [firstOnce, monday]), 'wakeups scheduled (2, in no order): bbbb0013 "0 10 1 12 *" on 1 Dec at 10:00 (one-shot), bbbb0002 "0 9 * * 1" weekly on Mon at 09:00 (recurring)');
  // steps, lists and ranges (WP-13/R15 took a recurring job as still to come for half its period)
  const quarter = cron('bbbb0008', '*/15 * * * *', 'every quarter of an hour');
  const ten = cron('bbbb0009', '10 9 * * *', 'ten past nine');
  lists(local(9, 7), [quarter, ten]);
  lists(local(9, 12), [ten, quarter]);
  const hourly = cron('bbbb0012', '45 * * * *', 'a quarter to, every hour');
  lists(local(9, 20), [hourly, ten]);
  lists(local(9, 41), [ten, hourly]);
  const listed = cron('bbbb0010', '0 6,12,20 * * *', 'three times a day');
  const office = cron('bbbb0011', '0 9-17 * * 1-5', 'on the hour, in office hours');
  lists(local(12, 30), [listed, office]);
  lists(local(17, 30), [office, listed]);
  assert.equal(wakeupAt(local(17, 30), [office, listed]), 'wakeups scheduled (2, in no order): bbbb0011 "0 9-17 * * 1-5" (recurring), bbbb0010 "0 6,12,20 * * *" (recurring)');
});

test('stopGate: a schedule that is no cron expression is listed like any other, in its place, with no words of wl\'s beside it', () => {
  const odd = cron('cccc0001', 'every morning', 'a schedule in words');
  const short = cron('cccc0002', '0 9 * *', 'four fields');
  const at13 = cron('cccc0003', '0 13 * * *', 'the 13:00 run');
  lists(local(1), [odd, short, at13]);
  assert.equal(wakeupAt(local(1), [odd, short]), 'wakeups scheduled (2, in no order): cccc0001 "every morning" (recurring), cccc0002 "0 9 * *" (recurring)');
  // an entry with no schedule, and none of the recurring flag: neither is made up
  assert.equal(wakeupAt(local(1), [{ id: 'cccc0004', prompt: 'no schedule at all' }, at13]), 'wakeups scheduled (2, in no order): cccc0004 (no schedule given), cccc0003 "0 13 * * *" daily at 13:00 (recurring)');
});

test('stopGate: a stop let through with open items (the repeat guard) says whether a wakeup is scheduled', () => {
  const run = (opts) => {
    const L = ledger();
    let d;
    for (let i = 0; i < 6 && (!d || d.action === 'block'); i++) d = stopGate(L, ctx(at(3 + i)), { stopHookActive: i > 0, backgroundTasks: [], ...opts });
    assert.equal(d.action, 'yield');
    assert.match(d.systemMessage, /Stopped with open items: WP-1\/R1/);
    return d.systemMessage;
  };
  assert.ok(run({ sessionCrons: [CRON] }).includes(SHOWN));
  assert.ok(run({ sessionCrons: [] }).includes(NONE));
  assert.doesNotMatch(run({}), /wakeup/);
});

test('stopGate: malformed session_crons entries are shown as nothing rather than thrown on', () => {
  const L = ledger();
  blockReq(L, ctx(at(2)), 'R1', 'the build machine is down', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const d = stopGate(L, ctx(at(3)), { backgroundTasks: [], sessionCrons: [null, 'x', 7] });
  assert.equal(d.action, 'allow');
  assert.ok(d.systemMessage.includes(NONE), d.systemMessage);
});
