// Tests first for WP-5/R15: the catch-up format for the phone.
// The owner reads sessions on an iPhone through Remote Control and chose, on 2 Dec 2026, what comes
// first: "Needs me, done, running". So `wl status` and the session-start context lead with three short
// headed groups, in that order, before the per-package listing:
//   Needs you                     asks not sorted yet, approvals not recorded yet, items waiting on the owner
//   Done since you last looked    requirements verified and packages closed since the owner's last message
//   Running                       requirements being worked on, or waiting on background work
// An empty group is left out, and each shows five items at most, then "and N more".
//
// Each test fails on the code before the change: neither text has these headings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRepo, hostTranscript, runWl, typedEvent } from './helpers.js';
import { catchUp } from '../lib/render.js';

const S1 = 'a31a31a3-1111-4aaa-8aaa-000000000131';
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998131' };
const NEEDS = /^Needs you\b.*$/m;
const DONE = /^Done since you last looked\b.*$/m;
const RUNNING = /^Running\b.*$/m;

/** A repository with a ledger and one session: what the host sends its hooks, and the agent's wl. */
function project() {
  const repo = gitRepo('wl-r31-');
  const transcript = hostTranscript(repo, S1);
  const hook = (event, obj) => {
    const r = runWl(['hook', event], { cwd: repo, env: ENV, input: JSON.stringify({ session_id: S1, transcript_path: transcript, cwd: repo, ...obj }) });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : {};
  };
  /** The session-start context (what the agent is given), '' when the hook is silent. */
  const start = (source = 'startup') => hook('session-start', { hook_event_name: 'SessionStart', source }).hookSpecificOutput?.additionalContext ?? '';
  /** An owner message: the prompt hook, then the typed event the host records. */
  const owner = (text) => { hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text }); typedEvent(transcript, text); };
  const wl = (...args) => {
    const r = runWl(args, { cwd: repo, env: { ...ENV, CLAUDE_CODE_SESSION_ID: S1 } });
    assert.equal(r.code, 0, `wl ${args.join(' ')}: ${r.stderr}${r.stdout}`);
    return r.stdout;
  };
  const verified = (ref) => { wl('done', ref); wl('verify', ref, '--how', 'inspected', '--what', 'read the diff'); };
  return { repo, start, owner, wl, verified };
}

/** A group's lines under its heading: the indented or dashed lines that follow it. */
function group(text, heading) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => heading.test(l));
  if (i < 0) return null;
  const items = [];
  for (const l of lines.slice(i + 1)) {
    if (!/^(\s+|- )\S/.test(l)) break;
    items.push(l.trim());
  }
  return { at: text.search(heading), heading: lines[i], items };
}
function inOrder(text, what) {
  const [n, d, r] = [NEEDS, DONE, RUNNING].map((h) => group(text, h));
  assert.ok(n, `${what}: no "Needs you" group:\n${text}`);
  assert.ok(d, `${what}: no "Done since you last looked" group:\n${text}`);
  assert.ok(r, `${what}: no "Running" group:\n${text}`);
  assert.ok(n.at < d.at && d.at < r.at, `${what}: the groups are not in the order needs you, done, running:\n${text}`);
  return { n, d, r };
}

/** One of each: an unsorted ask and a wait on the owner, a verified requirement, one doing and one on a background job. */
function mixed() {
  const h = project();
  h.start();
  h.owner('Build the settings page: a dark toggle, an accent colour, a footer and its tests.');
  h.wl('new', 'Settings page', '--from', 'A-1');
  for (const t of ['Dark toggle in Settings', 'Accent colour picker', 'Footer with the version', 'Settings tests pass']) h.wl('req', 'WP-1', t);
  h.owner('Also rename the Advanced tab to Developer.');
  h.verified('R1');
  h.wl('wait', 'R2', 'Which accent colour: teal or amber?');
  h.wl('start', 'R3');
  h.wl('wait', 'R4', 'the settings test run', '--on', 'background', '--job', 'job-r31-tests');
  return h;
}

test('R15 wl status leads with Needs you, Done since you last looked, Running, in that order, above the package listing', () => {
  const h = mixed();
  const text = h.wl('status');
  const { n, d, r } = inOrder(text, 'wl status');
  assert.equal(n.at, 0, `wl status does not start with the first group:\n${text}`);
  // needs you: the ask not sorted yet, and the item waiting on the owner with its question
  assert.ok(n.items.some((l) => /A-2\b/.test(l) && /rename the Advanced tab/.test(l)), n.items.join('\n'));
  assert.ok(n.items.some((l) => /WP-1\/R2\b/.test(l) && /Which accent colour: teal or amber\?/.test(l)), n.items.join('\n'));
  // done: what was verified after the owner's last message, and the heading says that is the measure
  assert.match(d.heading, /since your last message/);
  assert.ok(d.items.some((l) => /WP-1\/R1\b/.test(l) && /Dark toggle/.test(l)), d.items.join('\n'));
  // running: the requirement being worked on, and the one waiting on a background job
  assert.ok(r.items.some((l) => /WP-1\/R3\b/.test(l) && /Footer/.test(l)), r.items.join('\n'));
  assert.ok(r.items.some((l) => /WP-1\/R4\b/.test(l) && /job-r31-tests/.test(l)), r.items.join('\n'));
  // an item waiting on the owner is not listed as running, nor one on a background job as needing the owner
  assert.ok(!r.items.some((l) => /WP-1\/R2\b/.test(l)) && !n.items.some((l) => /WP-1\/R4\b/.test(l)), text);
  // the detailed listing follows, as before
  const listing = text.indexOf('WP-1 "Settings page"');
  assert.ok(listing > r.at, `the package listing does not follow the groups:\n${text}`);
  assert.match(text.slice(listing), /R1 verified[\s\S]*R2 waiting[\s\S]*R3 doing[\s\S]*R4 waiting/);
  assert.match(text, /^Ledger: /m);
});

test('R15 the session-start context leads with the same three groups, in that order, above its listing', () => {
  const h = mixed();
  const text = h.start('resume');
  const { n, d, r } = inOrder(text, 'session-start');
  assert.ok(n.items.some((l) => /A-2\b/.test(l)), n.items.join('\n'));
  assert.ok(n.items.some((l) => /WP-1\/R2\b/.test(l) && /Which accent colour/.test(l)), n.items.join('\n'));
  assert.match(d.heading, /since your last message/);
  assert.ok(d.items.some((l) => /WP-1\/R1\b/.test(l)), d.items.join('\n'));
  assert.ok(r.items.some((l) => /WP-1\/R3\b/.test(l)), r.items.join('\n'));
  assert.ok(r.items.some((l) => /WP-1\/R4\b/.test(l) && /job-r31-tests/.test(l)), r.items.join('\n'));
  const listing = text.indexOf('This session (');
  assert.ok(listing > r.at, `the per-package listing does not follow the groups:\n${text}`);
  assert.match(text.slice(listing), /WP-1 "Settings page"/);
  assert.match(text, /\nHow: sort every ask/);
});

test('R15 an empty group is left out, in wl status and at session start', () => {
  const h = project();
  h.start();
  // nothing in the ledger: no group at all
  let text = h.wl('status');
  for (const g of [NEEDS, DONE, RUNNING]) assert.doesNotMatch(text, g);
  assert.match(text, /Nothing open\./);
  // one requirement being worked on, nothing for the owner and nothing done: Running alone
  h.owner('Build the importer.');
  h.wl('new', 'Importer', '--from', 'A-1');
  h.wl('req', 'WP-1', 'Read the CSV');
  h.wl('req', 'WP-1', 'Write the rows');
  h.wl('start', 'R1');
  for (const [what, t] of [['wl status', h.wl('status')], ['session-start', h.start('resume')]]) {
    assert.ok(group(t, RUNNING)?.items.some((l) => /WP-1\/R1\b/.test(l)), `${what}: no Running group with WP-1/R1:\n${t}`);
    assert.doesNotMatch(t, NEEDS, what);
    assert.doesNotMatch(t, DONE, what);
  }
  // it is verified and nothing runs: Done alone
  h.verified('R1');
  for (const [what, t] of [['wl status', h.wl('status')], ['session-start', h.start('resume')]]) {
    assert.ok(group(t, DONE)?.items.some((l) => /WP-1\/R1\b/.test(l)), `${what}: no Done group with WP-1/R1:\n${t}`);
    assert.doesNotMatch(t, NEEDS, what);
    assert.doesNotMatch(t, RUNNING, what);
  }
  // the owner writes again: what was done before that message is no longer new, and the message needs sorting
  h.owner('And skip rows that have no id.');
  for (const [what, t] of [['wl status', h.wl('status')], ['session-start', h.start('resume')]]) {
    assert.ok(group(t, NEEDS)?.items.some((l) => /A-2\b/.test(l)), `${what}: no Needs you group with A-2:\n${t}`);
    assert.doesNotMatch(t, DONE, what);
    assert.doesNotMatch(t, RUNNING, what);
  }
});

test('R15 Done since you last looked names a package closed since the owner\'s last message', () => {
  const h = project();
  h.start();
  h.owner('Fix the typo in the README.');
  h.wl('new', 'README typo', '--from', 'A-1');
  h.wl('req', 'WP-1', 'The typo is fixed');
  h.verified('R1');
  h.wl('close', 'WP-1');
  const text = h.wl('status');
  const d = group(text, DONE);
  assert.ok(d, `no Done group:\n${text}`);
  assert.ok(d.items.some((l) => /WP-1\b/.test(l) && /closed/.test(l) && /README typo/.test(l)), d.items.join('\n'));
  assert.doesNotMatch(text, NEEDS);
  assert.doesNotMatch(text, RUNNING);
});

test('R15 a blocked item goes under Needs you, with its reason, only when the reason names the owner', () => {
  const h = project();
  h.start();
  h.owner('Ship the exporter: the format, the upload and the docs.');
  h.wl('new', 'Exporter', '--from', 'A-1');
  for (const t of ['Export format chosen', 'Upload to the bucket', 'Exporter docs']) h.wl('req', 'WP-1', t);
  h.wl('block', 'R1', 'The Owner has not said which format: CSV or Parquet', '--needs', 'the owner to pick CSV or Parquet', '--tried', 'the spec and the old exporter');
  h.wl('block', 'R2', 'the bucket returns 503 on every upload', '--needs', 'the storage service to recover', '--tried', 'three uploads, an hour apart');
  for (const [what, text] of [['wl status', h.wl('status')], ['session-start', h.start('resume')]]) {
    const n = group(text, NEEDS);
    assert.ok(n, `${what}: no Needs you group:\n${text}`);
    assert.ok(n.items.some((l) => /WP-1\/R1\b/.test(l) && /blocked/.test(l) && /has not said which format/.test(l)), `${what}: ${n.items.join('\n')}`);
    assert.ok(!n.items.some((l) => /WP-1\/R2\b/.test(l)), `${what}: a block that does not name the owner is under Needs you:\n${n.items.join('\n')}`);
    assert.doesNotMatch(text, RUNNING, what);
    // the other block stays in the listing below
    assert.match(text.slice(n.at + n.heading.length), /R2 blocked/, what);
  }
});

test('R15 each group shows five items at most, then "and N more"', () => {
  const h = project();
  h.start();
  h.owner('Build the report: fourteen parts, listed in the plan.');
  h.wl('new', 'Report', '--from', 'A-1');
  for (let i = 1; i <= 14; i++) h.wl('req', 'WP-1', `Report part ${i}`);
  for (let i = 2; i <= 9; i++) h.owner(`Extra wish number ${i}: a different thing each time, part ${i * 7}.`); // A-2 … A-9 stay unsorted
  for (let i = 1; i <= 7; i++) h.verified(`R${i}`);
  for (let i = 8; i <= 14; i++) h.wl('start', `R${i}`);
  for (const [what, text] of [['wl status', h.wl('status')], ['session-start', h.start('resume')]]) {
    const { n, d, r } = inOrder(text, what);
    for (const [g, total, re] of [[n, 8, /\bA-\d+\b/], [d, 7, /WP-1\/R\d+\b/], [r, 7, /WP-1\/R\d+\b/]]) {
      assert.equal(g.items.length, 6, `${what}: ${g.heading}\n${g.items.join('\n')}`);
      assert.equal(g.items.slice(0, 5).filter((l) => re.test(l)).length, 5, `${what}: ${g.items.join('\n')}`);
      assert.match(g.items[5], new RegExp(`^and ${total - 5} more\\b`), `${what}: ${g.heading}`);
    }
  }
});

// ---------- WP-5/R31: a proof re-run is not news ----------
// On the live ledger "Done since you last looked" showed 81 items: every re-run of a proof after a
// commit refreshes the requirement's verified evidence (and verified_at), so re-verifications
// counted as newly done. A requirement is done since the owner's last message only if it BECAME
// verified since then: it was not verified, and then it was.

test('R31 a requirement verified before the owner\'s message and re-verified after it is not listed as done; one first verified after it is', () => {
  const h = project();
  h.start();
  h.owner('Build the exporter: the format and the upload.');
  h.wl('new', 'Exporter', '--from', 'A-1');
  h.wl('req', 'WP-1', 'Export format', '--check', 'test -f README.md');
  h.wl('req', 'WP-1', 'Upload', '--check', 'test -f README.md');
  h.wl('req', 'WP-1', 'Docs');
  h.wl('done', 'R1');
  h.wl('verify', 'R1', '--run');
  h.verified('R3');
  h.owner('Thanks. Carry on with the upload.');
  h.wl('sort', 'A-2', '--into', 'WP-1/R2');
  // the proofs run again after the owner's message: R1 and R3 were verified already
  h.wl('verify', 'R1', '--run');
  h.wl('verify', 'R3', '--how', 'inspected', '--what', 'read the diff again');
  h.wl('done', 'R2');
  h.wl('verify', 'R2', '--run');
  for (const [what, text] of [['wl status', h.wl('status')], ['session-start', h.start('resume')]]) {
    const d = group(text, DONE);
    assert.ok(d, `${what}: no Done group:\n${text}`);
    assert.ok(d.items.some((l) => /WP-1\/R2\b/.test(l)), `${what}: first verified after the message, not listed:\n${d.items.join('\n')}`);
    assert.ok(!d.items.some((l) => /WP-1\/R1\b/.test(l)), `${what}: a re-run of a proof is listed as done:\n${d.items.join('\n')}`);
    assert.ok(!d.items.some((l) => /WP-1\/R3\b/.test(l)), `${what}: a second inspection is listed as done:\n${d.items.join('\n')}`);
  }
  // reopened and verified again: it became verified after the message, so it is news
  h.wl('start', 'R1');
  h.wl('done', 'R1');
  h.wl('verify', 'R1', '--run');
  const d = group(h.wl('status'), DONE);
  assert.ok(d.items.some((l) => /WP-1\/R1\b/.test(l)), d.items.join('\n'));
  assert.ok(!d.items.some((l) => /WP-1\/R3\b/.test(l)), d.items.join('\n'));
});

test('R31 a ledger written before wl kept the time a requirement became verified: read from its evidence and the package log', () => {
  const T = (min) => new Date(Date.UTC(2026, 11, 2, 10, min)).toISOString();
  const pass = (min) => ({ how: 'tested', by: S1, at: T(min), satisfied: true, extra: false, contract_v: 1, run: { cmd: 'npm test', exit: 0 } });
  const fail = (min) => ({ how: 'tested', by: S1, at: T(min), satisfied: false, extra: false, contract_v: 1, run: { cmd: 'npm test', exit: 1 } });
  // as wl wrote it until now: verified_at is the time of the newest pass, whatever came before
  const req = (id, text, evidence) => ({ id, text, mandatory: true, state: 'verified', contract_v: 1, evidence, verified_at: evidence.at(-1).at, blocked_by: [] });
  const L = {
    asks: [{ id: 'A-1', source: 'prompt', session: S1, status: 'sorted', at: T(30), text: 'Carry on.' }],
    gate: {}, sessions: {},
    packages: [{
      id: 'WP-1', title: 'Legacy', state: 'active', owner: { session: S1, gen: 1 },
      log: [{ at: T(40), by: S1, event: 'R4 doing (reopened, was verified)' }],
      requirements: [
        req('R1', 'verified before, proof re-run after', [pass(10), pass(45)]),
        req('R2', 'first verified after', [pass(45)]),
        req('R3', 'verified before, failed after, passed again', [pass(10), fail(40), pass(45)]),
        req('R4', 'verified before, reopened after, verified again', [pass(10), pass(45)]),
        req('R5', 'failed before, first passed before, re-run after', [fail(5), pass(10), pass(50)]),
      ],
    }],
  };
  const done = catchUp(L, S1).find((g) => DONE.test(g[0]));
  assert.ok(done, 'no Done group');
  const listed = (id) => done.slice(1).some((l) => new RegExp(`WP-1/${id}\\b`).test(l));
  assert.deepEqual(['R1', 'R2', 'R3', 'R4', 'R5'].map(listed), [false, true, true, true, false], done.join('\n'));
});
