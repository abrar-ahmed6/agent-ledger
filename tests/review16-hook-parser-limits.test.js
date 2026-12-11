// Tests for WP-5/R20 (Codex's round 16b on R18's hand-run hook detector, lib/sweep.js): a quoted heredoc
// with about 130,000 blank lines threw RangeError (an unbounded array spread into push), so the sweep
// aborted and the Stop gave no gate decision; a command of 100,000 braces took about a second to parse
// (the growing segment was trimmed at every brace), so one chunk overran the Stop's budget; a -c argument
// was cut at a $( inside its double quotes; a shell named as an argument (echo bash -c ...) counted as a
// call; and a line of prose in a cat heredoc was split at its separators. All through the sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WL, HARNESS, TEST_TMP, gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r20-parser-limits';
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';

/** Each command as a Bash call in a host transcript, then the Stop (killed after `ms`): {code, ms, flagged: {id: event}}. */
function swept(commands, pid, ms = 60000) {
  const repo = gitRepo('wl-r20-');
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(t, 'Write the docs.', { sessionId: S });
  for (const [id, command] of Object.entries(commands)) fs.appendFileSync(t, bashLine(id, command));
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [WL, 'hook', 'stop'], {
    cwd: repo, encoding: 'utf8', timeout: ms, env: { ...base, ...env },
    input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }),
  });
  const took = Date.now() - t0;
  const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
  const flagged = Object.fromEntries((L.sessions[S]?.manual_hooks ?? []).map((x) => [x.tool_use, x.event]));
  return { code: r.status, out: `${r.stdout}${r.stderr}`, took, flagged, dropped: L.sessions[S]?.manual_hooks_dropped ?? 0 };
}

test('R20 a quoted heredoc fed to bash with 200,000 blank lines doesn\'t abort the sweep: the Stop decides, and the call after the blank lines is recorded', () => {
  const r = swept({ blank: `bash <<'EOF'\n${'\n'.repeat(200000)} wl hook stop\nEOF` }, '999201');
  assert.equal(r.code, 0, r.out.slice(0, 2000));
  assert.doesNotMatch(r.out, /RangeError|Maximum call stack|could not be captured/i, r.out.slice(0, 2000));
  assert.equal(r.flagged.blank, 'stop', `not recorded:\n${r.out.slice(0, 2000)}`);
});

test('R20 55 commands of 100,000 braces each (5.5 MB) sweep in under 2 s, and every call in them is recorded', (t) => {
  const commands = Object.fromEntries(Array.from({ length: 55 }, (_, k) => [`brace${k}`, `echo ${'{'.repeat(100000)}; wl hook stop`]));
  const r = swept(commands, '999202', 15000);
  t.diagnostic(`the Stop took ${r.took} ms`);
  assert.equal(r.code, 0, `the Stop didn't finish (killed after 15 s?): ${r.out.slice(0, 500)}`);
  assert.ok(r.took < 2000, `the Stop took ${r.took} ms`);
  // past 50 kept, hand-run hooks are counted (WP-5/R24): every call is kept or counted
  const kept = Object.keys(commands).filter((id) => r.flagged[id] === 'stop').length;
  assert.equal(kept + r.dropped, 55, `${kept} kept and ${r.dropped} counted of 55`);
});

test('R20 a -c argument is read whole, $( in its double quotes included, and a shell behind a known wrapper still counts', () => {
  const commands = {
    subst_in_c: 'bash -c "echo $(printf x); wl hook stop"',
    env_wrapper: "env X=1 bash -c 'wl hook prompt'",
    sudo_wrapper: "sudo -u root bash -c 'wl hook answer'",
    nice_wrapper: "nice -n 5 sh -c 'wl hook import'",
    timeout_wrapper: "timeout 5 bash -c 'wl hook instructions'",
    find_exec: "find . -name x -exec sh -c 'wl hook session-start' \\;",
    xargs_wrapper: "printf x | xargs -I{} sh -c 'wl hook stop'",
  };
  const want = { subst_in_c: 'stop', env_wrapper: 'prompt', sudo_wrapper: 'answer', nice_wrapper: 'import', timeout_wrapper: 'instructions', find_exec: 'session-start', xargs_wrapper: 'stop' };
  const r = swept(commands, '999203');
  const missed = Object.keys(want).filter((id) => r.flagged[id] !== want[id]);
  assert.deepEqual(missed, [], `not recorded: ${missed.map((id) => JSON.stringify(commands[id])).join(', ')}`);
});

test('R20 a shell named as an argument is no call, and a heredoc body fed to a non-shell is prose, not split at its separators', () => {
  const commands = {
    echo_shell: "echo bash -c 'wl hook stop'",
    printf_shell: "printf '%s\\n' sh -c 'wl hook prompt'",
    git_shell: "git log --grep bash -c 'wl hook stop'",
    prose_quoted: "cat <<'EOF'\nexample; wl hook stop\nEOF",
    prose_unquoted: 'cat <<EOF\nexample; wl hook stop && done\nEOF',
  };
  const r = swept(commands, '999204');
  const recorded = Object.keys(r.flagged).filter((id) => id in commands);
  assert.deepEqual(recorded, [], `recorded as hand-run hooks: ${recorded.map((id) => JSON.stringify(commands[id])).join(', ')}`);
});
