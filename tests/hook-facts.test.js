// Hook facts from the full hooks reference (docs/research/external-2026-12-17.md, idea 2; read
// 17 Dec 2026). Hook context is written as facts, not commands ("text framed as out-of-band system
// commands can trigger Claude's prompt-injection defenses"), and each line that names an open ask
// keeps the command that sorts it. The session start's message, which the owner reads, names at
// most ten held turns and counts the rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, hostTranscript, runWl, typedEvent } from './helpers.js';
import { ledgerPaths, resolveLedgerDir } from '../lib/store.js';

const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999817' };
function project() {
  const repo = gitRepo('wl-hook-facts-');
  const hook = (event, session, input) => runWl(['hook', event], {
    cwd: repo, env: ENV, input: JSON.stringify({ cwd: repo, session_id: session, transcript_path: hostTranscript(repo, session), ...input }),
  });
  return { repo, hook, p: ledgerPaths(resolveLedgerDir(repo, {})) };
}
const context = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

test('hook facts: an ask moved from the session this one replaced is stated as open, with the command that sorts it', () => {
  const { repo, hook } = project();
  const A = 'sess-hf-old';
  const B = 'sess-hf-new';
  assert.equal(hook('session-start', A, { source: 'startup' }).code, 0);
  assert.equal(hook('session-start', B, { source: 'clear' }).code, 0); // /clear: B replaces A in the same process
  typedEvent(hostTranscript(repo, A), 'Record the late owner deliverable.', { sessionId: A }); // no hook saw it
  const r = hook('prompt', B, { hook_event_name: 'UserPromptSubmit', prompt: 'Carry on.' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(context(r), /^wl: moved here from the session this one replaced \(same process\): A-1; the Stop gate counts it as open until sorted \(wl sort A-n --into WP-n\[\/Rn\] \| --ack "<why>"\)\./);
});

test('hook facts: an imported record is stated as open, with the command that sorts it', () => {
  const { hook } = project();
  const r = hook('import', 'sess-hf-import', { hook_event_name: 'UserPromptSubmit', records: [{ source: 'review-page', ref: 'rp-1', text: 'The export button is too small.' }] });
  assert.equal(r.code, 0, r.stderr);
  assert.match(context(r), /^wl: imported 1 record from the owner's other channels as A-1 \(unsorted, receipt wl-import:[0-9a-f]{12}\); the Stop gate counts it as open until sorted \(wl sort A-n …\)\.$/);
});

test('hook facts: the session start names at most ten held turns and counts the rest', () => {
  const { hook, p } = project();
  assert.equal(hook('session-start', 'sess-hf-first', { source: 'startup' }).code, 0);
  const turns = Array.from({ length: 25 }, (_, i) => ({ at: `2026-12-03T01:00:${String(i).padStart(2, '0')}.000Z`, session: `ffffffff-turn-${i}`, items: `turn ${i} left work open` }));
  fs.mkdirSync(path.join(p.dir, 'holds'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(p.dir, 'holds', 'yields.json'), JSON.stringify(turns), { mode: 0o600 });
  const r = hook('session-start', 'sess-hf-next', { source: 'startup' });
  assert.equal(r.code, 0, r.stderr);
  const msg = JSON.parse(r.stdout).systemMessage;
  assert.match(msg, /a turn ended with work still open: turn 0 left work open .*turn 9 left work open \(session ffffffff, 2026-12-03T01:00:09\.000Z\); 15 more\. It's still open \(wl status\)\./);
  assert.doesNotMatch(msg, /turn 10 left/);
});
