// Tests first for WP-1/R23: a Stop whose git does not answer in time when it looks for the ledger
// was let through, with "Ledger capture failed". Where wl can't be sure, it blocks (the owner's
// rule): such a Stop holds as a busy ledger does, saying why.
// Since WP-15/R14 (A-68, the owner: "Cut rare features") a hook whose ledger lookup failed writes
// nothing anywhere: no hold count beside a ledger found another way, no errors.log entry, no metric
// line, no yield for the next session start. Since WP-15/R16 (b) (round 33) the stop chain does not
// count either: the host's stop_hook_active may come from an earlier, unrelated block. The Stop does
// not answer, every time (exit 1, why on stderr); bin/wl-stop-guard blocks that and counts it, and
// its own limit is what lets a git that never recovers through (tests/review55-round33.test.js).
// (Before WP-15/R14 the ledger was found on disk for those writes: three holds, and the yield shown
// at the next session start; before WP-15/R16: held once, then let through.) Deterministic: the git here never answers, and
// the hook's budget is short, so its timeout comes quickly however loaded the machine is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, hostTranscript, runWl, tmpDir } from './helpers.js';

const S = 'sess-r23-timeout';

test('WP-1/R23 a Stop whose git does not answer in time is never let through, and never "Ledger capture failed"; with no ledger found it writes nothing (WP-15/R14) and does not answer, with stop_hook_active or without (WP-15/R16): exit 1 saying why, for the guard to hold', () => {
  const repo = gitRepo();
  const t = hostTranscript(repo, S);
  // an attended session as Claude Code runs it (no test-only forcing, so no preflight)
  const env = { CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999501' };
  const hook = (event, obj, extra = {}) => runWl(['hook', event], { cwd: repo, env: { ...env, ...extra }, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  // the session starts normally: its ledger exists
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  assert.ok(fs.existsSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json')));
  // then git stops answering in time: a git that never answers, and a short hook budget
  const bin = path.join(tmpDir('wl-hang-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const hang = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, WL_HOOK_BUDGET_MS: '1500' };
  const ledger = path.join(repo, '.git', 'agent-ledger');
  const holding = () => Object.fromEntries(fs.readdirSync(ledger, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name)).sort().map((f) => [f, fs.readFileSync(f, 'utf8')]));
  const was = holding();
  for (const active of [false, true, true]) {
    const r = hook('stop', { hook_event_name: 'Stop', stop_hook_active: active }, hang);
    assert.deepEqual([r.code, r.stdout], [1, ''], `stop_hook_active ${active}: the Stop answered, so the turn can end: ${r.stdout}`);
    assert.match(r.stderr, /^wl hook stop failed: git did not answer in time/);
    assert.match(r.stderr, /[Nn]othing was recorded/);
    assert.doesNotMatch(r.stderr, /Ledger capture failed/);
  }
  assert.deepEqual(holding(), was, 'a Stop whose ledger lookup failed wrote beside the ledger');
});
