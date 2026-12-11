// Tests first for WP-13/R1 (Codex round 17, P1, both runs): a Stop handler failure ends the turn unchecked.
// bin/wl-stop-guard blocks when wl crashes, hangs or prints something that is not a JSON object
// (WP-3/R2, tests/review24-stop-guard.test.js). But a failure inside the Stop handler is caught by
// runHook (lib/hooks.js), which answers exit 0 with {"systemMessage":"Ledger capture failed: …"} and no
// decision: a valid JSON object from a child that exited 0. The guard forwards it as wl's own answer,
// and the turn ends with the gate never having looked at the ledger.
// It must block like a crash. Since WP-14/R18 (the owner's A-100) that is one hold per turn, by the
// host's stop_hook_active: held with it unset (a block every time, as each such Stop starts a turn),
// let through with a message with it set (the Stop that follows a hold). Until then it was a count per
// session: three blocks, then let through.
//
// Reproduced as the two runs did, on a real ledger file: one that is corrupt, and one that can't be
// read (EACCES). The guard is the real bin/wl-stop-guard, running the real bin/wl beside it; the ledger
// lives under the harness, and the guard writes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, TEST_TMP, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { ledgerPaths, resolveLedgerDir } from '../lib/store.js';

const GUARD = path.join(ROOT, 'bin', 'wl-stop-guard');
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' };

/** A repository whose session has open work in its ledger: an owner message not sorted yet. */
function project(session, pid) {
  const repo = gitRepo('wl-r34-stop-');
  const transcript = hostTranscript(repo, session);
  const env = { ...ENV, CLAUDE_PID: pid };
  const input = (obj) => JSON.stringify({ session_id: session, transcript_path: transcript, cwd: repo, ...obj });
  const hook = (event, obj) => {
    const r = runWl(['hook', event], { cwd: repo, env, input: input(obj) });
    assert.equal(r.code, 0, r.stderr);
    return r;
  };
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Add the export button and its test.' });
  typedEvent(transcript, 'Add the export button and its test.', { sessionId: session });
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const state = path.join(tmpDir('wl-r34-state-'), 'wl');
  /** The Stop as Claude Code runs it: the guard's file itself, the hook's JSON on stdin, stop_hook_active as given. */
  const guard = (active = false) => {
    const r = spawnSync(GUARD, [], {
      cwd: repo, encoding: 'utf8', timeout: 60000, input: input({ hook_event_name: 'Stop', stop_hook_active: active }),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: state, ...env },
    });
    assert.equal(r.error, undefined, `the guard ran: ${r.error?.message}`);
    assert.equal(r.status, 0, `the guard always exits 0: ${r.stderr}`);
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
  return { repo, p, guard };
}

/**
 * Failed Stops through the guard, blocked like a crash (WP-14/R18): four with stop_hook_active unset
 * are held every time; one with it set (the Stop after a hold) is let through with a message.
 */
function likeACrash(h, what) {
  const seen = [h.guard(), h.guard(), h.guard(), h.guard(), h.guard(true)];
  assert.deepEqual(seen.map((o) => o.decision ?? 'let through'), ['block', 'block', 'block', 'block', 'let through'],
    `${what}: the Stop is held every time with the flag unset, and let through with it set: ${JSON.stringify(seen)}`);
  for (const o of seen.slice(0, 4)) {
    assert.match(o.reason, /not checked/, `${what}: the reason says the turn was not checked`);
    assert.match(o.reason, /tell the owner/, what);
  }
  assert.equal(seen[4].reason, undefined);
  assert.match(seen[4].systemMessage, /not checked/, `${what}: the owner is told the turn ended unchecked`);
  return seen;
}

test('WP-13/R1 a corrupt ledger: the Stop handler\'s failure is blocked by the guard like a crash, not forwarded as wl\'s answer', () => {
  const h = project('c34c34c3-1111-4aaa-8aaa-000000000134', '998341');
  // the ledger is fine and the session's ask is not sorted: wl itself blocks, and the guard hands that on
  const open = h.guard();
  assert.equal(open.decision, 'block', JSON.stringify(open));
  assert.match(open.reason, /A-1/);
  fs.writeFileSync(h.p.file, '{"version": 1, "asks": [ this is not JSON');
  const seen = likeACrash(h, 'corrupt ledger');
  assert.doesNotMatch(seen[0].reason, /A-1/, 'the ledger could not be read: nothing in it is named');
});

test('WP-13/R1 a ledger that can\'t be read (EACCES): blocked by the guard like a crash too', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return t.skip('root reads a file whatever its mode');
  const h = project('d34d34d3-2222-4bbb-8bbb-000000000134', '998342');
  fs.chmodSync(h.p.file, 0o000);
  t.after(() => fs.chmodSync(h.p.file, 0o600));
  assert.throws(() => fs.readFileSync(h.p.file), { code: 'EACCES' }, 'the fixture: the ledger read fails with EACCES');
  const seen = likeACrash(h, 'EACCES');
  assert.match(seen[0].reason, /EACCES|permission denied/i, 'the failure itself is in the reason');
});

test('WP-13/R1 once the ledger can be read again, the guard hands on wl\'s answer, and a later failure is held again, once per turn (no count: WP-14/R18)', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return t.skip('root reads a file whatever its mode');
  const h = project('e34e34e3-3333-4ccc-8ccc-000000000134', '998343');
  fs.chmodSync(h.p.file, 0o000);
  t.after(() => fs.chmodSync(h.p.file, 0o600));
  const a = h.guard();
  const b = h.guard(true);
  assert.deepEqual([a.decision, b.decision ?? 'let through'], ['block', 'let through'], JSON.stringify([a, b]));
  assert.match(a.reason, /not checked/);
  fs.chmodSync(h.p.file, 0o600); // repaired
  const back = h.guard();
  assert.equal(back.decision, 'block', JSON.stringify(back));
  assert.match(back.reason, /A-1/, 'wl answers again: its own block, for the ask not sorted');
  fs.chmodSync(h.p.file, 0o000);
  assert.deepEqual([h.guard(), h.guard(true), h.guard()].map((o) => o.decision ?? 'let through'), ['block', 'let through', 'block'], 'held again after the good run, once per turn');
});
