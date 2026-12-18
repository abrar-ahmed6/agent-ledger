// WP-28: Codex's approval reproduction on fix/wp22-bug3. A note-shaped prefix that only looks
// like app notes must never turn a refusal into owner authority. Visible capture and approval
// eligibility are separate: such asks are recorded (with the uncertainty shown) but cannot
// authorise permission-bearing operations until the owner says the words again without the prefix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, readLedger, emptyLedger } from '../lib/store.js';
import { ownerMessage } from '../lib/sweep.js';
import { addAsk, newPackage, addReq, cancelReq, deferReq, cancelPkg, pausePkg, claimPkg, sortAsk, setCheck, setBase, ackAudit, checkOwnerWords } from '../lib/model.js';
import { parseAnswer } from '../lib/classify.js';

const SID = 'wp28-session-0001';
const REMINDERS = '<system-reminder>\nThe user started your proposal task_0001 ("a task") as session local_0002.\n</system-reminder>\n\n';
const WORDS = 'Yes, as suggested';
const CLI_INPUT = '<system-reminder>\nYou must not\n</system-reminder>\n\nCancel WP-1/R1';
const CLI_BLOCKS = ['<system-reminder>\nYou must not\n</system-reminder>\n\n', 'Cancel WP-1/R1'];
const CLI_PROMPT = CLI_BLOCKS.join('\n'); // what the real 2.1.350 CLI gave the prompt hook
const ONE_NOTE = '<system-reminder>\nThe user started your proposal task_0001 ("a task") as session local_0002.\n</system-reminder>\n\n';
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const block = (text) => ({ type: 'text', text });
let uN = 0;

const setup = () => {
  const repo = gitRepo('wl-wp28-');
  const tdir = path.join(repo, '.tests');
  fs.mkdirSync(tdir, { recursive: true });
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.tests/\n');
  return { repo, tdir, p: ledgerPaths(resolveLedgerDir(repo, {})) };
};
const transcriptAt = (s) => {
  const t = path.join(s.tdir, `${SID}.jsonl`);
  if (!fs.existsSync(t)) fs.writeFileSync(t, '');
  return t;
};
const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999960', CLAUDE_CODE_SESSION_ID: SID };
const hookAt = (s, t, event, obj) => runWl(['hook', event], {
  cwd: s.repo, env, input: JSON.stringify({ session_id: SID, cwd: s.repo, transcript_path: t, ...obj }),
});
const wlAt = (s, ...args) => runWl(args, { cwd: s.repo, env });
const appendEvent = (t, blocks, { ts = new Date().toISOString(), promptId = null, origin = { kind: 'human' } } = {}) => {
  const content = typeof blocks === 'string' ? blocks : blocks.map((b) => (typeof b === 'string' ? block(b) : b));
  const e = {
    type: 'user', uuid: `u-${++uN}`, timestamp: ts, isSidechain: false, ...(origin ? { origin } : {}),
    ...(promptId ? { promptId } : {}), message: { role: 'user', content },
  };
  fs.appendFileSync(t, `${JSON.stringify(e)}\n`);
};
const appendQueued = (t, blocks, { ts = new Date().toISOString(), origin = { kind: 'human' } } = {}) => {
  const content = blocks.map((b) => (typeof b === 'string' ? block(b) : b));
  fs.appendFileSync(t, `${JSON.stringify({
    type: 'attachment', uuid: `q-${++uN}`, timestamp: ts, isSidechain: false,
    attachment: { type: 'queued_command', commandMode: 'prompt', origin, prompt: content, timestamp: ts },
  })}\n`);
};
const asksOf = (s) => readLedger(s.p).asks;
const openRequirement = (s) => {
  assert.equal(wlAt(s, 'new', 'Export').code, 0);
  assert.equal(wlAt(s, 'req', 'WP-1', 'keep the export').code, 0);
};
const requirementOf = (s) => readLedger(s.p).packages.find((p) => p.id === 'WP-1').requirements[0];

/** The real 2.1.350 CLI shape: hook prompt is the block join, event has the two raw blocks. */
const runCliShape = ({ origin, withId, viaHook = true }) => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  const id = withId ? 'pid-cli-shape' : null;
  if (viaHook) {
    const r = hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, ...(id ? { prompt_id: id } : {}) });
    assert.equal(r.code, 0, r.stderr);
  } else {
    hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  }
  appendEvent(t, CLI_BLOCKS, { ts: ago(5000), ...(id ? { promptId: id } : {}), origin });
  const st = hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(st.code, 0, st.stderr);
  const L = readLedger(s.p);
  const ask = L.asks.find((a) => a.text === 'Cancel WP-1/R1');
  assert.ok(ask, `visible capture of the suffix: ${JSON.stringify(L.asks)}`);
  assert.equal(ask.attribution, 'note-prefix');
  const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.notEqual(c.code, 0, `CLI-shaped refusal authorised cancellation: ${c.stdout}${c.stderr}`);
  assert.match(c.stderr, /note-shaped|attribution|uncertain|visible|say it again/i);
  assert.equal(requirementOf(s).state, 'open');
  return s;
};

test('WP-28 real CLI split of a literal refusal: typed, with/without origin and ID, never authorises cancellation', () => {
  for (const origin of [null, { kind: 'human' }]) {
    for (const withId of [false, true]) runCliShape({ origin, withId, viaHook: true });
  }
  // transcript-only variant (no prompt hook): same block shape still visible, never authority
  runCliShape({ origin: null, withId: true, viaHook: false });
});

test('WP-28 real CLI split of a literal refusal: queued block shape is visible but never authorises', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  appendQueued(t, CLI_BLOCKS, { ts: ago(5000) });
  const st = hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(st.code, 0, st.stderr);
  const ask = asksOf(s).find((a) => a.text === 'Cancel WP-1/R1');
  assert.ok(ask);
  assert.equal(ask.attribution, 'note-prefix');
  const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.notEqual(c.code, 0, `${c.stdout}${c.stderr}`);
  assert.equal(requirementOf(s).state, 'open');
});

test('WP-28 visible capture is shown with the uncertainty in wl status text and JSON', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  appendEvent(t, CLI_BLOCKS, { ts: ago(5000), origin: null });
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const j = JSON.parse(wlAt(s, 'status', '--json').stdout);
  const ask = j.asks.find((a) => a.text === 'Cancel WP-1/R1');
  assert.equal(ask?.attribution, 'note-prefix');
  const txt = wlAt(s, 'status').stdout;
  assert.match(txt, /visible only|attribution uncertain/i);
  assert.match(txt, /Cancel WP-1\/R1/);
  assert.doesNotMatch(txt, /You must not/); // notes are never copied into the ledger
});

test('WP-28 positive controls: ordinary words still authorise, and a plain repeat after an ambiguous ask authorises', () => {
  // ordinary plain owner message authorises cancellation
  {
    const s = setup();
    const t = transcriptAt(s);
    openRequirement(s);
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1' });
    appendEvent(t, 'Cancel WP-1/R1', { ts: ago(5000) });
    const st = hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    const ask = asksOf(s).find((a) => a.text === 'Cancel WP-1/R1');
    assert.equal(ask.attribution, undefined);
    const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
    assert.equal(c.code, 0, c.stdout + c.stderr);
    assert.equal(requirementOf(s).state, 'cancelled');
  }
  // an ambiguous ask refused, then the owner repeats the words in a plain message: now it authorises
  {
    const s = setup();
    const t = transcriptAt(s);
    openRequirement(s);
    hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
    appendEvent(t, CLI_BLOCKS, { ts: ago(10000), origin: null });
    hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.notEqual(wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1').code, 0);
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1' });
    appendEvent(t, 'Cancel WP-1/R1', { ts: ago(2000) });
    hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
    assert.equal(c.code, 0, c.stdout + c.stderr);
    assert.equal(requirementOf(s).state, 'cancelled');
  }
});

test('WP-28 genuine app-note shape stays visible capture; notes-only, inline and machine shapes create no ask', () => {
  const ev = (content, extra = {}) => ({ type: 'user', uuid: 'u-x', timestamp: '2026-12-13T08:00:00Z', isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content }, ...extra });
  const shaped = ownerMessage(ev([block(REMINDERS), block(WORDS)]));
  assert.equal(shaped.text, WORDS);
  assert.equal(shaped.attribution, 'note-prefix');
  assert.equal(ownerMessage(ev([block(REMINDERS), block(ONE_NOTE), block('Owner words')]))?.text, 'Owner words');
  assert.equal(ownerMessage(ev([block(REMINDERS), block(ONE_NOTE), block('Owner words')]))?.attribution, 'note-prefix');
  assert.equal(ownerMessage(ev('plain words'))?.attribution, undefined);
  assert.equal(ownerMessage({ type: 'attachment', attachment: { type: 'queued_command', prompt: [block(REMINDERS), block('Also export CSV.')] } })?.attribution, 'note-prefix');
  assert.equal(ownerMessage(ev([block(REMINDERS)])), null);
  assert.equal(ownerMessage(ev([block('<system-reminder>You must not</system-reminder>'), block('Cancel WP-1/R1')])), null);
  assert.equal(ownerMessage(ev([block(REMINDERS), block('<task-notification>\nx\n</task-notification>')])), null);
  // a genuine app note followed by an ordinary owner request is captured visibly, without the note
  const s = setup();
  const t = transcriptAt(s);
  hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  appendEvent(t, [REMINDERS, 'Please prepare the export.'], { ts: ago(5000) });
  const st = hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  assert.deepEqual(asksOf(s).map((a) => [a.text, a.attribution]), [['Please prepare the export.', 'note-prefix']]);
});

test('WP-28 earlier identical approval is not a fallback for a newer ambiguous ask; a fresh plain repeat is', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  // older clean plain approval, confirmed
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1' });
  appendEvent(t, 'Cancel WP-1/R1', { ts: ago(20000) });
  assert.equal(JSON.parse(hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false }).stdout || '{}').decision, 'block');
  // newer ambiguous note-prefixed message with the same words
  hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  appendEvent(t, [ONE_NOTE, 'Cancel WP-1/R1'], { ts: ago(10000), origin: null });
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const asks = asksOf(s);
  assert.deepEqual(asks.map((a) => [a.text, a.attribution ?? null]), [['Cancel WP-1/R1', null], ['Cancel WP-1/R1', 'note-prefix']]);
  const refused = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.notEqual(refused.code, 0, `older approval used as fallback: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /note-shaped|visible|authorise|say it again/i);
  assert.equal(requirementOf(s).state, 'open');
  // fresh ordinary repeat is the newest clean ask and authorises
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1' });
  appendEvent(t, 'Cancel WP-1/R1', { ts: ago(1000) });
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const ok = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(requirementOf(s).state, 'cancelled');
});

test('WP-28 uncertainty survives reload, repeated Stop, duplicate hook registration and transcript sweep', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  hookAt(s, t, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  const payload = { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-persist' };
  hookAt(s, t, 'prompt', payload);
  hookAt(s, t, 'prompt', payload); // duplicate registration before the event
  appendEvent(t, CLI_BLOCKS, { ts: ago(5000), promptId: 'pid-persist', origin: null });
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const first = readLedger(s.p).asks.filter((a) => a.text === 'Cancel WP-1/R1');
  assert.equal(first.length, 1);
  assert.equal(first[0].attribution, 'note-prefix');
  // reload from disk (a new process reads the ledger) and repeat Stop: same single ask, attribution kept
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const reread = readLedger(s.p).asks.filter((a) => a.text === 'Cancel WP-1/R1');
  assert.equal(reread.length, 1);
  assert.equal(reread[0].attribution, 'note-prefix');
  assert.notEqual(wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1').code, 0);
});

test('WP-28 reconciliation before an owner-word CLI command keeps the captured ask visible-only', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s); // WP-1/R1, open
  assert.equal(wlAt(s, 'new', 'Other').code, 0); // WP-2 for the allowed owner-word command
  // an ordinary owner message that will authorise pausing WP-2
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Pause WP-2.' });
  appendEvent(t, 'Pause WP-2.', { ts: new Date().toISOString() });
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(wlAt(s, 'sort', 'A-1', '--ack', 'noted').code, 0);
  // a note-prefixed prompt with a pending marker and a transcript event, not yet swept by Stop
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-reconcile' });
  appendEvent(t, CLI_BLOCKS, { ts: new Date().toISOString(), promptId: 'pid-reconcile', origin: null });
  // the CLI command's --owner reconciles the creator session (A) before checking the words
  const paused = wlAt(s, 'pause', 'WP-2', '--owner', 'Pause WP-2.');
  assert.equal(paused.code, 0, paused.stdout + paused.stderr);
  const asks = asksOf(s);
  const ambiguous = asks.find((a) => a.text === 'Cancel WP-1/R1');
  assert.ok(ambiguous, 'reconciliation captured the visible ask');
  assert.equal(ambiguous.attribution, 'note-prefix');
  const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.notEqual(c.code, 0, `${c.stdout}${c.stderr}`);
  assert.equal(requirementOf(s).state, 'open');
});

test('WP-28 mixed-turn handoff before Stop refuses the ordinary previous approval with and without IDs', () => {
  for (const withId of [false, true]) {
    const s = setup();
    const t = transcriptAt(s);
    openRequirement(s);
    const id1 = withId ? 'pid-turn-1' : null;
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel the export.', ...(id1 ? { prompt_id: id1 } : {}) });
    appendEvent(t, 'Cancel the export.', { ts: ago(20000), ...(id1 ? { promptId: id1 } : {}) });
    assert.equal(wlAt(s, 'sort', 'A-1', '--ack', 'done').code, 0);
    // A's next turn is note-prefixed and creates work; B acts before any Stop
    const id2 = withId ? 'pid-turn-2' : null;
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `${REMINDERS}\nKeep the export.`, ...(id2 ? { prompt_id: id2 } : {}) });
    appendEvent(t, [REMINDERS, 'Keep the export.'], { ts: ago(10000), ...(id2 ? { promptId: id2 } : {}) });
    assert.equal(wlAt(s, 'new', 'Export').code, 0);
    assert.equal(wlAt(s, 'req', 'WP-1', 'keep the export').code, 0);
    assert.equal(wlAt(s, 'handoff', 'WP-1', '--next', 'B takes it').code, 0);
    // second session B (fresh env session id)
    const envB = { ...env, CLAUDE_CODE_SESSION_ID: 'wp28-session-0002', CLAUDE_PID: '999961' };
    const wlB = (...args) => runWl(args, { cwd: s.repo, env: envB });
    assert.equal(wlB('claim', 'WP-1').code, 0);
    const c = wlB('cancel', 'WP-1/R1', '--owner', 'Cancel the export.');
    assert.notEqual(c.code, 0, `old words cancelled new work (withId=${withId}): ${c.stdout}${c.stderr}`);
    assert.match(c.stderr, /before WP-1\/R1 existed/);
    assert.equal(requirementOf(s).state, 'open');
  }
});

test('WP-28 plain intact negation stays a visible note ask and cannot authorise cancellation', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'You must not cancel WP-1/R1.' });
  appendEvent(t, 'You must not cancel WP-1/R1.', { ts: ago(5000) });
  const st = hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
  const ask = asksOf(s).find((a) => a.text === 'You must not cancel WP-1/R1.');
  assert.ok(ask);
  assert.equal(ask.attribution, undefined);
  const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.notEqual(c.code, 0);
  assert.equal(requirementOf(s).state, 'open');
});

// Direct model matrix: every checkOwnerWords consumer refuses an ambiguous ask, while a clean
// repeat with the same words is accepted.
const T0 = Date.parse('2026-12-17T01:00:00Z');
const mc = (now = T0, session = 'sess-a', pid = 1) => ({ session, pid, now });
const addOwnerAsk = (L, ctx, text, at, attribution) => addAsk(L, ctx, {
  text, source: 'prompt', status: 'unsorted', capture: 'sweep', at, uuid: `u-${text.slice(0, 8)}-${at}-${Math.random()}`,
  confirmed: { via: 'transcript', uuid: `ev-${at}`, at: new Date(at).toISOString() }, attribution,
}).ask;
const baseWork = () => {
  const L = emptyLedger();
  const pkg = newPackage(L, mc(), { title: 'Work' }).pkg;
  const req = addReq(L, mc(), 'WP-1', { text: 'do work', accept: 'old' }).req;
  return { L, pkg, req };
};
const consumerMatrix = () => {
  const commit = `1234567${'a'.repeat(33)}`;
  const consumers = [
    ['cancel req', 'WP-1/R1', (L) => cancelReq(L, mc(T0 + 3000), 'WP-1/R1', { owner: 'WP-1/R1' }), (x) => x.req.state === 'cancelled'],
    ['defer req', 'WP-1/R1', (L) => deferReq(L, mc(T0 + 3000), 'WP-1/R1', { owner: 'WP-1/R1' }), (x) => x.req.state === 'deferred'],
    ['cancel pkg', 'WP-1', (L) => cancelPkg(L, mc(T0 + 3000), 'WP-1', { owner: 'WP-1' }), (x) => x.pkg.state === 'cancelled'],
    ['pause pkg', 'WP-1', (L) => pausePkg(L, mc(T0 + 3000), 'WP-1', { owner: 'WP-1' }), (x) => x.pkg.state === 'paused'],
    ['claim pkg', 'WP-1', (L) => claimPkg(L, mc(T0 + 3000, 'sess-b', 2), 'WP-1', { owner: 'WP-1', isAlive: () => true }), (x) => x.pkg.owner.session === 'sess-b'],
    ['contract change', 'WP-1/R1', (L) => setCheck(L, mc(T0 + 3000), 'WP-1/R1', { accept: 'new', owner: 'WP-1/R1' }), (x) => x.req.accept === 'new'],
    ['base', 'WP-1 base 1234567', (L) => setBase(L, mc(T0 + 3000), 'WP-1', { commit, owner: 'WP-1 base 1234567' }), (x) => x.pkg.base === commit],
  ];
  for (const [name, text, run, check] of consumers) {
    const a = baseWork();
    addOwnerAsk(a.L, mc(T0 + 1000), text, T0 + 1000, 'note-prefix');
    assert.throws(() => run(a.L), /note-shaped|visible|authorise/i, `${name}: ambiguous words were accepted`);
    const freshWork = baseWork();
    addOwnerAsk(freshWork.L, mc(T0 + 1000), text, T0 + 1000, 'note-prefix');
    addOwnerAsk(freshWork.L, mc(T0 + 2000), text, T0 + 2000, undefined);
    run(freshWork.L);
    assert.equal(check(freshWork), true, `${name}: clean repeat did not succeed`);
  }
  // takeover of another session's ask
  {
    const L = emptyLedger();
    const target = addOwnerAsk(L, mc(), 'Their request', T0, undefined);
    target.session = 'sess-a';
    addOwnerAsk(L, mc(T0 + 1000), `take over ${target.id} please`, T0 + 1000, 'note-prefix');
    newPackage(L, mc(T0 + 1500, 'sess-b', 2), { title: 'Mine' });
    assert.throws(() => sortAsk(L, mc(T0 + 3000, 'sess-b', 2), target.id, { into: ['WP-1'], owner: `take over ${target.id} please` }), /note-shaped|visible|authorise/i);
    addOwnerAsk(L, mc(T0 + 2000), `take over ${target.id} please`, T0 + 2000, undefined);
    const sorted = sortAsk(L, mc(T0 + 3000, 'sess-b', 2), target.id, { into: ['WP-1'], owner: `take over ${target.id} please` });
    assert.equal(sorted.ask.session, 'sess-b');
  }
  // audit acknowledgement
  {
    const text = 'I have seen the audit edits';
    const L = emptyLedger();
    L.audit = { breaks: [{ n: 1, kind: 'edit', at: new Date(T0).toISOString() }], acked: 0 };
    addOwnerAsk(L, mc(T0 + 1000), text, T0 + 1000, 'note-prefix');
    assert.throws(() => ackAudit(L, mc(T0 + 3000), { owner: text }), /note-shaped|visible|authorise/i);
    addOwnerAsk(L, mc(T0 + 2000), text, T0 + 2000, undefined);
    ackAudit(L, mc(T0 + 3000), { owner: text });
    assert.equal(L.audit.acked, 1);
  }
  // stale evidence acceptance (the checkOwnerWords call close makes)
  {
    const a = baseWork();
    addOwnerAsk(a.L, mc(T0 + 1000), 'WP-1', T0 + 1000, 'note-prefix');
    assert.throws(() => checkOwnerWords(a.L, 'WP-1', { target: { pkg: a.pkg, since: T0 }, op: 'accept-stale', ctx: mc(T0 + 3000) }), /note-shaped|visible|authorise/i);
    addOwnerAsk(a.L, mc(T0 + 2000), 'WP-1', T0 + 2000, undefined);
    assert.ok(checkOwnerWords(a.L, 'WP-1', { target: { pkg: a.pkg, since: T0 }, op: 'accept-stale', ctx: mc(T0 + 3000) }).ask);
  }
};
test('WP-28 all checkOwnerWords permission consumers refuse ambiguous asks and accept clean repeats', consumerMatrix);

test('WP-28 typed answers preserve refusals, comma labels, label lists, case ambiguity and the mixed-text limitation', () => {
  const refusal = 'Do not, under any circumstances, cancel WP-1/R1';
  assert.deepEqual(parseAnswer(refusal, ['Cancel WP-1/R1', 'Keep WP-1/R1']), { picked: [], note: refusal });
  assert.deepEqual(parseAnswer('Green, teal,Red', ['Blue', 'Green, teal', 'Red']), { picked: ['Green, teal', 'Red'], note: '' });
  assert.deepEqual(parseAnswer('Yes, run them once (Recommended)', ['Yes, run them once (Recommended)', 'No, skip it']), { picked: ['Yes, run them once (Recommended)'], note: '' });
  assert.deepEqual(parseAnswer('FOO', ['Foo', 'FOO']), { picked: ['FOO'], note: '' });
  assert.deepEqual(parseAnswer('foo', ['Foo', 'FOO']), { picked: [], note: 'foo' });
  const mixed = 'Blue, Green, teal, and make it glossy';
  assert.deepEqual(parseAnswer(mixed, ['Blue', 'Green, teal', 'Red']), { picked: [], note: mixed });
});

test('WP-28 a prior unconfirmed plain hook stays separate from a note-prefixed typed or queued event', () => {
  for (const kind of ['typed', 'queued']) {
    const s = setup();
    const t = transcriptAt(s);
    openRequirement(s);
    // unconfirmed ordinary hook of the same text, no transcript event
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1', prompt_id: 'pid-plain' });
    if (kind === 'typed') {
      hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-note' });
      appendEvent(t, CLI_BLOCKS, { ts: ago(5000), promptId: 'pid-note', origin: null });
    } else {
      appendQueued(t, CLI_BLOCKS, { ts: ago(5000), origin: null });
    }
    const st = hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(st.code, 0, st.stderr);
    const rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
    assert.equal(rows.length, 2, `${kind}: ${JSON.stringify(rows)}`);
    const plain = rows.find((a) => a.capture === 'hook');
    const noted = rows.find((a) => a.capture === 'sweep');
    assert.equal(plain?.uuid, undefined);
    assert.equal(plain?.confirmed, undefined);
    assert.equal(plain?.attribution, undefined);
    assert.equal(noted?.attribution, 'note-prefix');
    assert.ok(noted?.confirmed);
    if (kind === 'queued') assert.equal(noted?.source, 'queued');
    const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
    assert.notEqual(c.code, 0, `${kind}: ${c.stdout}${c.stderr}`);
    assert.match(c.stderr, /note-shaped|visible|authorise/i);
    assert.equal(requirementOf(s).state, 'open');
  }
});

test('WP-28 reversed hooks, unswept events and delayed reconciliation preserve both records and the warning', () => {
  // note hook first, then plain hook, then the note event: separation still holds
  {
    const s = setup();
    const t = transcriptAt(s);
    openRequirement(s);
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-rev' });
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1', prompt_id: 'pid-plain-rev' });
    appendEvent(t, CLI_BLOCKS, { ts: ago(5000), promptId: 'pid-rev', origin: null });
    hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    const rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
    assert.equal(rows.length, 2, JSON.stringify(rows));
    assert.equal(rows.find((a) => a.capture === 'hook')?.confirmed, undefined);
    assert.equal(rows.find((a) => a.capture === 'sweep')?.attribution, 'note-prefix');
    assert.notEqual(wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1').code, 0);
  }
  // prefixed event already on disk and unswept: a new plain hook reconciles it but must not absorb it
  {
    const s = setup();
    const t = transcriptAt(s);
    openRequirement(s);
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-unswept' });
    appendEvent(t, CLI_BLOCKS, { ts: ago(10000), promptId: 'pid-unswept', origin: null });
    hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1', prompt_id: 'pid-clean' });
    let rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
    assert.equal(rows.length, 2, JSON.stringify(rows));
    assert.equal(rows.find((a) => a.attribution === 'note-prefix')?.capture, 'sweep');
    assert.ok(rows.some((a) => a.capture === 'hook' && !a.confirmed && !a.attribution));
    assert.notEqual(wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1').code, 0);
    // its transcript event confirms the clean repeat; it succeeds while the earlier warning stays
    appendEvent(t, 'Cancel WP-1/R1', { ts: ago(5000), promptId: 'pid-clean' });
    hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
    rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
    assert.ok(rows.some((a) => a.attribution === 'note-prefix'), 'warning preserved');
    const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
    assert.equal(c.code, 0, c.stdout + c.stderr);
  }
});

test('WP-28 delayed events keep chronology: an earlier ambiguous ask appended later never blocks a later clean repeat', () => {
  // both hooks happen before either transcript event is flushed: the earlier note event is swept
  // after the later clean hook row exists, so the ambiguous ask is appended later in the array
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-early-note' });
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1', prompt_id: 'pid-late-clean' });
  appendEvent(t, CLI_BLOCKS, { ts: ago(20000), promptId: 'pid-early-note', origin: null });
  appendEvent(t, 'Cancel WP-1/R1', { ts: ago(5000), promptId: 'pid-late-clean' });
  let rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
  assert.equal(rows.length, 1, 'only the clean hook exists before the delayed events are swept');
  const cleanHook = rows[0];
  assert.equal(cleanHook.capture, 'hook');
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
  assert.equal(rows.length, 2, JSON.stringify(rows));
  const noteSweep = rows.find((a) => a.attribution === 'note-prefix');
  assert.ok(cleanHook && noteSweep);
  const orderIds = asksOf(s).map((a) => a.id);
  assert.ok(orderIds.indexOf(cleanHook.id) < orderIds.indexOf(noteSweep.id), `earlier event was appended after the clean hook: ${JSON.stringify(orderIds)}`);
  assert.ok(Date.parse(noteSweep.at) < Date.parse(asksOf(s).find((a) => a.id === cleanHook.id).at));
  const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.equal(c.code, 0, c.stdout + c.stderr);
  assert.equal(requirementOf(s).state, 'cancelled');
  rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
  assert.ok(rows.some((a) => a.attribution === 'note-prefix'), 'warning preserved');
  assert.ok(rows.some((a) => a.capture === 'hook' && a.confirmed && !a.attribution));
});

test('WP-28 clean repeat in event order succeeds while the earlier note-prefixed warning is preserved', () => {
  const s = setup();
  const t = transcriptAt(s);
  openRequirement(s);
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: CLI_PROMPT, prompt_id: 'pid-first-note' });
  appendEvent(t, CLI_BLOCKS, { ts: ago(20000), promptId: 'pid-first-note', origin: null });
  hookAt(s, t, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Cancel WP-1/R1', prompt_id: 'pid-first-clean' });
  appendEvent(t, 'Cancel WP-1/R1', { ts: ago(10000), promptId: 'pid-first-clean' });
  hookAt(s, t, 'stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const rows = asksOf(s).filter((a) => a.text === 'Cancel WP-1/R1');
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.equal(rows.find((a) => a.capture === 'sweep')?.attribution, 'note-prefix');
  assert.equal(rows.find((a) => a.capture === 'hook')?.attribution, undefined);
  const c = wlAt(s, 'cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.equal(c.code, 0, c.stdout + c.stderr);
  assert.ok(asksOf(s).some((a) => a.attribution === 'note-prefix'), 'earlier warning preserved');
});
