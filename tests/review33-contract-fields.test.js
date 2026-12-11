// Tests first for WP-8/R6: contract fields for exclusions and constraints (V2.0 section 9).
// A requirement can say what it must not touch (--not) and what it must keep (--keep):
//   wl req WP-n "<text>" --not "<what it must not touch>" --keep "<what it must keep>"
// Both are part of its contract: the review brief (wl render --review) and the close table show
// them, and changing one that is already declared follows the rule for a declared check: it needs
// --owner "<the owner's words>" or --reviewer "<review ref>", and the owner is shown the change.
//
// Each test fails on the code before the change: wl req takes neither flag ("unknown option --not",
// "unknown option --keep"), so nothing is recorded or shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r33-contract';
const wlIn = (repo, session = S) => (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: session } });
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const reqOf = (repo, i = 0) => ledgerOf(repo).packages[0].requirements[i];
const ok = (r, what) => { assert.equal(r.code, 0, `${what}: ${r.stderr}${r.stdout}`); return r.stdout; };

const NOT = 'lib/gate.js and the hook wiring';
const KEEP = "the CLI's exit codes";

/** A package whose R1 declares both fields, and R2 neither. */
function declared() {
  const repo = gitRepo('wl-r33-c-');
  const wl = wlIn(repo);
  ok(wl('new', 'Exporter'), 'wl new');
  ok(wl('req', 'WP-1', 'CSV export of the report', '--accept', 'export.csv has a header row', '--not', NOT, '--keep', KEEP), 'wl req --not --keep');
  ok(wl('req', 'WP-1', 'a line in the changelog'), 'wl req');
  return { repo, wl };
}

/** A session the hooks capture: the owner's words are typed into its transcript, so they are confirmed. */
function hostSession(pid) {
  const repo = gitRepo('wl-r33-host-');
  const session = `sess-r33-host-${pid}`;
  const t = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => {
    hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
    typedEvent(t, text, { sessionId: session });
  };
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, wl, owner };
}

test('R6 wl req --not and --keep record what a requirement must not touch and what it must keep', () => {
  const { repo, wl } = declared();
  const r = reqOf(repo);
  assert.equal(r.text, 'CSV export of the report', 'the flags are not read as part of the text');
  assert.equal(r.not, NOT);
  assert.equal(r.keep, KEEP);
  const other = reqOf(repo, 1);
  assert.ok(!other.not && !other.keep, 'a requirement declared without them has neither');
  // wl status --json carries them, for an agent that reads the contract back
  const j = JSON.parse(ok(wl('status', '--json'), 'wl status --json'));
  const jr = j.packages.find((p) => p.id === 'WP-1').requirements.find((x) => x.id === 'R1');
  assert.equal(jr.not, NOT);
  assert.equal(jr.keep, KEEP);
  // wl help names both flags
  const help = ok(wl('help'), 'wl help');
  assert.match(help, /--not "<[^>]+>"/);
  assert.match(help, /--keep "<[^>]+>"/);
});

test('R6 the review brief shows both fields with the requirement they belong to, and nothing for a requirement without them', () => {
  const { wl } = declared();
  const brief = ok(wl('render', '--review', 'WP-1'), 'wl render --review');
  const r1 = brief.search(/^- \*\*R1\*\*/m);
  const r2 = brief.search(/^- \*\*R2\*\*/m);
  assert.ok(r1 >= 0 && r2 > r1, brief);
  const mine = brief.slice(r1, r2);
  assert.match(mine, /^ {2}- Must not touch: lib\/gate\.js and the hook wiring$/m, mine);
  assert.match(mine, /^ {2}- Must keep: the CLI's exit codes$/m, mine);
  assert.doesNotMatch(brief.slice(r2), /Must not touch|Must keep/, 'R2 declared neither');
});

test('R6 the close table shows both fields for the requirement that declared them', () => {
  const { wl } = declared();
  const r = wl('close', 'WP-1'); // not closed (R1 and R2 are open): the table is printed all the same
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /\| R1 \| open \|/, r.stdout);
  assert.match(r.stdout, /^.*\bR1\b.*must not touch: lib\/gate\.js and the hook wiring/m, r.stdout);
  assert.match(r.stdout, /^.*\bR1\b.*must keep: the CLI's exit codes/m, r.stdout);
  assert.doesNotMatch(r.stdout, /^.*\bR2\b.*must (not touch|keep)/m, 'R2 declared neither');
});

test("R6 changing a declared --not or --keep needs the owner's words or a reviewer's ref, as changing a check does; a first declaration needs neither", () => {
  const { repo, wl } = declared();
  const before = reqOf(repo);
  assert.equal(before.not, NOT, 'declared, so there is something to change');
  // refused without --owner or --reviewer: a change, and a removal
  const refused = wl('req', 'WP-1/R1', '--not', 'lib/gate.js only');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /R1 already has a declared --not; changing it needs --owner "<the owner's words>" or --reviewer "<review ref>"/);
  const refusedKeep = wl('req', 'WP-1/R1', '--keep', 'nothing');
  assert.equal(refusedKeep.code, 1, refusedKeep.stdout);
  assert.match(refusedKeep.stderr, /R1 already has a declared --keep; changing it needs --owner/);
  assert.equal(wl('req', 'WP-1/R1', '--not', '').code, 1, 'removing it is a change too');
  assert.deepEqual(reqOf(repo), before, 'a refused change leaves the requirement as it was');
  // with a reviewer's ref: changed, a new contract version, and the owner is shown it
  const changed = wl('req', 'WP-1/R1', '--not', 'lib/gate.js only', '--reviewer', 'review round 1');
  assert.equal(changed.code, 0, changed.stderr);
  const after = reqOf(repo);
  assert.equal(after.not, 'lib/gate.js only');
  assert.equal(after.keep, KEEP, 'the other field is untouched');
  assert.equal(after.contract_v, (before.contract_v ?? 1) + 1);
  assert.match(ok(wl('status'), 'wl status'), /changed the contract of WP-1\/R1, 'reviewer: review round 1' \[--not: "lib\/gate\.js and the hook wiring" → "lib\/gate\.js only"\]/);
  // the same value again: no change, no words needed
  const same = wl('req', 'WP-1/R1', '--not', 'lib/gate.js only');
  assert.equal(same.code, 0, same.stderr);
  assert.match(same.stdout, /no change/);
  // a first declaration on a requirement that has none: no words needed
  const first = wl('req', 'WP-1/R2', '--not', 'the published changelog entries', '--keep', 'the file format');
  assert.equal(first.code, 0, first.stderr);
  assert.equal(reqOf(repo, 1).not, 'the published changelog entries');
  assert.equal(reqOf(repo, 1).keep, 'the file format');
  assert.match(wl('req', 'WP-1/R2', '--keep', 'another format').stderr, /R2 already has a declared --keep; changing it needs --owner/);
});

test("R6 the owner's own words change a declared --keep, and words the owner never said do not", () => {
  const h = hostSession('998133');
  h.owner('Build the CSV exporter.');
  ok(h.wl('new', 'Exporter', '--from', 'A-1'), 'wl new');
  ok(h.wl('req', 'WP-1', 'CSV export of the report', '--keep', 'the old column order'), 'wl req --keep');
  assert.equal(reqOf(h.repo).keep, 'the old column order');
  const forged = h.wl('req', 'WP-1/R1', '--keep', 'the header row', '--owner', 'The column order may change now');
  assert.equal(forged.code, 1, forged.stdout);
  assert.match(forged.stderr, /is not in any captured owner message/);
  assert.equal(reqOf(h.repo).keep, 'the old column order');
  h.owner('For WP-1/R1 the column order may change, just keep the header row.');
  const said = h.wl('req', 'WP-1/R1', '--keep', 'the header row', '--owner', 'For WP-1/R1 the column order may change, just keep the header row.');
  assert.equal(said.code, 0, said.stderr);
  assert.equal(reqOf(h.repo).keep, 'the header row');
});
