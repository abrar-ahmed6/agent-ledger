// Tests first for WP-13/R9 (Codex round 17, P2, both runs): the phone view asks for an answer already given.
// The catch-up that leads wl status and the session-start context (WP-5/R15, lib/render.js catchUp)
// puts every requirement and ask whose stored state is `waiting` under "Needs you", with its question.
// The gate does not go by the stored state: a wait on the owner ends at their next message
// (lib/gate.js waitEnded, "wait expired: the owner has written since"), and the Stop then holds the
// agent to resume the item or ask again. So after the owner has answered, the gate says the wait is
// over while the phone still shows "waiting on you" with the question they answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRepo, hostTranscript, runWl, typedEvent } from './helpers.js';

const NEEDS = /^Needs you\b.*$/m;
const Q_REQ = 'Which accent colour: teal or amber?';
const Q_ASK = 'Which name for the tab: Developer or Labs?';

/** A repository with a ledger and one session: what the host sends its hooks, and the agent's wl. */
function project(session, pid) {
  const repo = gitRepo('wl-r34-phone-');
  const transcript = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj) => {
    const r = runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: session, transcript_path: transcript, cwd: repo, ...obj }) });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : {};
  };
  const start = (source = 'startup') => hook('session-start', { hook_event_name: 'SessionStart', source }).hookSpecificOutput?.additionalContext ?? '';
  const owner = (text) => { hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text }); typedEvent(transcript, text); };
  const stop = () => hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const wl = (...args) => {
    const r = runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
    assert.equal(r.code, 0, `wl ${args.join(' ')}: ${r.stderr}${r.stdout}`);
    return r.stdout;
  };
  return { start, owner, stop, wl };
}

/** The lines of the "Needs you" group ([] when there is none). */
function needs(text) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => NEEDS.test(l));
  if (i < 0) return [];
  const items = [];
  for (const l of lines.slice(i + 1)) {
    if (!/^(\s+|- )\S/.test(l)) break;
    items.push(l.trim());
  }
  return items;
}
/** Both places the catch-up leads: wl status, and the session-start context. */
const views = (h) => [['wl status', h.wl('status')], ['session-start', h.start('resume')]];

test('WP-13/R9 a requirement\'s question the owner has answered is no longer listed as waiting on them', () => {
  const h = project('f34f34f3-1111-4aaa-8aaa-000000000934', '998901');
  h.start();
  h.owner('Build the settings page: an accent colour and a footer.');
  h.wl('new', 'Settings page', '--from', 'A-1');
  h.wl('req', 'WP-1', 'Accent colour picker');
  h.wl('req', 'WP-1', 'Footer with the version');
  h.wl('wait', 'R1', Q_REQ);
  // while the wait holds, it is the owner's: listed with its question (as before)
  for (const [what, text] of views(h)) {
    assert.ok(needs(text).some((l) => /WP-1\/R1 waiting on you/.test(l) && l.includes(Q_REQ)), `${what}, before the answer:\n${text}`);
  }
  h.owner('Teal.');
  // the gate: the owner has written, the wait is over, and the Stop holds the agent to it
  const s = h.stop();
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /WP-1\/R1[^\n]*the owner has written since/, 'the fixture: the gate takes the wait as ended');
  for (const [what, text] of views(h)) {
    const n = needs(text);
    assert.deepEqual(n.filter((l) => /WP-1\/R1\b/.test(l) && /waiting on you/.test(l)), [], `${what}: the answered question is still asked:\n${text}`);
    assert.ok(!n.some((l) => l.includes(Q_REQ)), `${what}: the answered question is still shown under "Needs you":\n${text}`);
    assert.ok(n.some((l) => /A-2\b/.test(l) && /Teal/.test(l)), `${what}: the answer itself, not sorted yet, is what needs attention:\n${text}`);
    assert.match(text, /WP-1 "Settings page"[\s\S]*R1\b/, `${what}: the requirement is still in the listing`);
  }
});

test('WP-13/R9 an ask\'s question the owner has answered is no longer listed as waiting on them', () => {
  const h = project('f34f34f3-2222-4bbb-8bbb-000000000934', '998902');
  h.start();
  h.owner('Rename the Advanced tab.');
  h.wl('sort', 'A-1', '--wait', Q_ASK);
  for (const [what, text] of views(h)) {
    assert.ok(needs(text).some((l) => /A-1 waiting on you/.test(l) && l.includes(Q_ASK)), `${what}, before the answer:\n${text}`);
  }
  h.owner('Developer.');
  const s = h.stop();
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /A-1[^\n]*the owner has written since/, 'the fixture: the gate takes the wait as ended');
  for (const [what, text] of views(h)) {
    const n = needs(text);
    assert.deepEqual(n.filter((l) => /A-1 waiting on you/.test(l)), [], `${what}: the answered question is still asked:\n${text}`);
    assert.ok(!n.some((l) => l.includes(Q_ASK)), `${what}: the answered question is still shown under "Needs you":\n${text}`);
  }
});

test('WP-13/R9 a question asked again after the owner\'s message is waiting on them again', () => {
  const h = project('f34f34f3-3333-4ccc-8ccc-000000000934', '998903');
  h.start();
  h.owner('Build the settings page: an accent colour.');
  h.wl('new', 'Settings page', '--from', 'A-1');
  h.wl('req', 'WP-1', 'Accent colour picker');
  h.wl('wait', 'R1', Q_REQ);
  h.owner('What are the options again?');
  h.wl('sort', 'A-2', '--ack', 'answered in the question asked again');
  h.wl('wait', 'R1', 'Teal (#0aa) or amber (#fa0)?');
  for (const [what, text] of views(h)) {
    const n = needs(text);
    assert.ok(n.some((l) => /WP-1\/R1 waiting on you/.test(l) && /Teal \(#0aa\) or amber/.test(l)), `${what}: the new question:\n${text}`);
    assert.ok(!n.some((l) => l.includes(Q_REQ)), `${what}: the old one is gone:\n${text}`);
  }
});
