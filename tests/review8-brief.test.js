// Tests for WP-2/R20 (the second round of the WP-2 review, 30 Nov): the review brief shows the
// agent's last message before each of the owner's asks. (1) Entries Claude Code writes itself are
// not the agent's words: after a restart it wrote "No response requested." with the model
// "<synthetic>", and the brief quoted that before A-6; an API error message is the same. The brief
// now reads back past them. (2) The quote carries the agent's own account of the work, which the
// brief otherwise leaves out, so its label and the brief's header say it is context, not evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

/** A host session whose transcript the hooks read, as in tests/review7-evidence.test.js. */
function hostSession(pid) {
  const repo = gitRepo('wl-r8-host-');
  const session = `sess-r8-host-${pid}`;
  const t = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => {
    hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
    typedEvent(t, text, { sessionId: session });
  };
  let n = 0;
  /** An assistant event with `text`; `message` and `extra` add to the event's message and to the event. */
  const agent = (text, { message = {}, extra = {} } = {}) => {
    const uuid = `r8-agent-${pid}-${++n}`;
    fs.appendFileSync(t, JSON.stringify({
      type: 'assistant', uuid, timestamp: new Date().toISOString(), isSidechain: false, sessionId: session,
      message: { id: `msg-r8-${pid}-${n}`, role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }], ...message }, ...extra,
    }) + '\n');
    return uuid;
  };
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, wl, owner, agent };
}

const label = (id) => `The agent's last message before ${id} (the agent's words, not the owner's; context for what the owner replied to, not evidence; secrets masked):`;

test('R20 brief: an entry Claude Code wrote itself (the model <synthetic>, or an API error) is not the agent\'s message; the brief reads back past it', () => {
  const h = hostSession('998081');
  h.owner('Plan the importer first.');
  h.agent('Here is the plan: read the CSV, skip bad rows. Shall I start?');
  // what Claude Code wrote after a restart, and an API error it recorded: neither is the model's words
  h.agent('No response requested.', { message: { model: '<synthetic>' }, extra: { madeBy: 'other' } });
  h.agent('API Error: Connection error.', { extra: { isApiErrorMessage: true } });
  h.owner('please continue');
  h.agent('No response requested.', { message: { model: '<synthetic>' }, extra: { madeBy: 'other' } });
  h.owner('and keep it short'); // only a synthetic entry since the owner's last message: nothing to show
  assert.equal(h.wl('sweep').code, 0);
  assert.equal(h.wl('new', 'Importer', '--from', 'A-1,A-2,A-3').code, 0);
  assert.equal(h.wl('req', 'WP-1', 'imports CSV').code, 0);
  const r = h.wl('render', '--review', 'WP-1');
  assert.equal(r.code, 0, r.stderr);
  const b = r.stdout;
  assert.ok(b.includes(`> please continue\n\n${label('A-2')}\n\n\`\`\`text\nHere is the plan: read the CSV, skip bad rows. Shall I start?\n\`\`\`\n`), b);
  assert.doesNotMatch(b, /No response requested|API Error/);
  assert.ok(!b.includes('last message before A-3'), b);
});

test('R20 brief: the quote is labelled as context for what the owner replied to, not evidence, and the header says so', () => {
  const h = hostSession('998082');
  h.owner('Add the exporter.');
  h.agent('Done: 19 items are verified by checks that actually ran. Shall I also add the importer?');
  h.owner('Yes, add it too.');
  assert.equal(h.wl('sweep').code, 0);
  assert.equal(h.wl('new', 'Exporter', '--from', 'A-1,A-2').code, 0);
  assert.equal(h.wl('req', 'WP-1', 'exports CSV').code, 0);
  const b = h.wl('render', '--review', 'WP-1').stdout;
  assert.ok(b.includes(label('A-2')), b);
  assert.match(b, /The builder's own account of the work is left out on purpose; its words appear only as its last message before each of the owner's asks, marked as its words: context for what the owner replied to, not evidence\./);
  assert.doesNotMatch(b, /appear only as the message an ask answered/);
});
