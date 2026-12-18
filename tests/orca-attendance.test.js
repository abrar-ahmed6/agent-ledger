// WP-29: Orca's native Claude chat reports CLAUDE_CODE_SESSION_ATTENDED=0 in its structured
// (SDK) mode, but sets CLAUDE_CODE_ENTRYPOINT=orca and CLAUDECODE=1. Live probe on Claude Code
// 2.1.350, 17 Dec 2026: ATTENDED=0 ENTRYPOINT=orca CLAUDECODE=1. A native Orca chat is a human
// interface, so these hooks must capture and gate it; other entrypoints and unattended runs
// keep the normal flag rule. A nested claude -p inherits the same env (round 56 P2), so the
// Claude process's immediate parent must be orca-provider-exec too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, readLedger } from '../lib/store.js';
import { attended } from '../lib/hooks.js';

const SID = 'orca-attendance-session-0001';
const ORCA = { CLAUDE_CODE_SESSION_ATTENDED: '0', CLAUDE_CODE_ENTRYPOINT: 'orca', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SID, CLAUDE_PID: '999970', WL_CMD: 'wl' };
// A fake ps on PATH so the parent-process check can be tested without depending on a live Orca.
function fakePs(command, commandLine = command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-orca-parent-'));
  const ps = path.join(dir, 'ps');
  fs.writeFileSync(ps,
    `#!/bin/sh\ncase "$*" in\n  *ppid=*) echo 4242 ;;\n  *comm=*) echo "${command}" ;;\n  *command=*) echo "${commandLine}" ;;\n  *) exit 0 ;;\nesac\n`, { mode: 0o755 });
  return dir;
}
const setup = () => {
  const repo = gitRepo('wl-orca-');
  const t = hostTranscript(repo, SID);
  return { repo, t, p: ledgerPaths(resolveLedgerDir(repo, {})) };
};
const hook = (s, event, obj, env = ORCA) => runWl(['hook', event], {
  cwd: s.repo, env,
  input: JSON.stringify({ session_id: SID, cwd: s.repo, transcript_path: s.t, ...obj }),
});

test('WP-29 Orca native Claude chat (entrypoint orca, CLAUDECODE=1, attended flag 0, parent orca-provider-exec) captures and gates', () => {
  const dir = fakePs('/Applications/Orca.app/Contents/MacOS/orca-provider-exec');
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    const env = { ...ORCA, PATH: process.env.PATH };
    assert.equal(attended(env, null), true);
    const s = setup();
    const ss = hook(s, 'session-start', { hook_event_name: 'SessionStart', source: 'startup' }, env);
    assert.equal(ss.code, 0, ss.stderr);
    const pr = hook(s, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Please prepare the export.' }, env);
    assert.equal(pr.code, 0, pr.stderr);
    assert.match(pr.stdout, /captured A-1/);
    typedEvent(s.t, 'Please prepare the export.');
    const st = hook(s, 'stop', { hook_event_name: 'Stop', stop_hook_active: false }, env);
    assert.equal(st.code, 0, st.stderr);
    assert.equal(JSON.parse(st.stdout || '{}').decision, 'block', st.stdout);
    const L = readLedger(s.p);
    assert.equal(L.sessions[SID].attended, true);
    assert.equal(L.sessions[SID].entrypoint, 'orca');
    assert.equal(L.asks[0].text, 'Please prepare the export.');
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WP-29 attended controls: missing CLAUDECODE, sdk-cli, an unset flag or a nested child still skip Orca capture', () => {
  assert.equal(attended({ ...ORCA, CLAUDECODE: undefined }, null), false);
  assert.equal(attended({ ...ORCA, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, null), false);
  assert.equal(attended({ ...ORCA, CLAUDE_CODE_SESSION_ATTENDED: '1' }, null), true);
  const nestedDir = fakePs('/bin/zsh', `/bin/zsh -c "claude -p 'check orca-provider-exec please'"`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${nestedDir}:${oldPath}`;
  const nested = { ...ORCA, PATH: process.env.PATH };
  // A nested claude -p inherits ENTRYPOINT=orca, CLAUDECODE=1 and ATTENDED=0, but its parent executable is a shell.
  assert.equal(attended(nested, null), false);
  try {
    const s = setup();
    for (const env of [
      { ...nested, CLAUDECODE: undefined },
      { ...nested, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' },
      { ...nested, CLAUDE_CODE_SESSION_ATTENDED: undefined, CLAUDE_CODE_ENTRYPOINT: 'cli' },
      nested,
    ]) {
      const r = hook(s, 'prompt', { hook_event_name: 'UserPromptSubmit', prompt: `unattended ${env.CLAUDE_CODE_ENTRYPOINT} ${env.CLAUDECODE || ''}` }, env);
      assert.equal(r.code, 0);
      assert.equal(r.stdout, '');
    }
    assert.equal(fs.existsSync(s.p.dir), false, 'no Orca-unattended hook wrote a ledger');
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(nestedDir, { recursive: true, force: true });
  }
});
