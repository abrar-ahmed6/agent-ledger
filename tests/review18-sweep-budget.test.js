// Tests for WP-5/R23 (Codex's round 16d on the hook detector, lib/sweep.js): the time budget must hold for
// the whole sweep. 129 commands (33 MB), each `echo` + 250,000 x + `; wl hook stop; :` in 11 nested
// `command bash -c` layers, took over 7 s in one 32 MB chunk: the parser's step budget reset per command,
// nested -c re-parses multiplied the work, and the sweep checked its deadline only between chunks. Also:
// A=`pwd` wl hook stop was dropped; command -v / -V and builtin were taken to run a shell; and a quoted
// assignment's words were read as the heredoc's command word. All through the sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WL, HARNESS, TEST_TMP, gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r23-sweep-budget';
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';

/** A host transcript with `commands` as Bash calls; stop(budgetMs) runs the Stop: {code, took, out}; flagged(): {id: event}. */
function host(commands, pid) {
  const repo = gitRepo('wl-r23-');
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(t, 'Write the docs.', { sessionId: S });
  fs.appendFileSync(t, Object.entries(commands).map(([id, c]) => bashLine(id, c)).join(''));
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const stop = (budgetMs = null) => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [WL, 'hook', 'stop'], {
      cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...base, ...env, ...(budgetMs ? { WL_HOOK_BUDGET_MS: String(budgetMs) } : {}) },
      input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }),
    });
    return { code: r.status, took: Date.now() - t0, out: `${r.stdout}${r.stderr}` };
  };
  const dropped = () => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).sessions[S]?.manual_hooks_dropped ?? 0;
  const flagged = () => {
    const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
    return Object.fromEntries((L.sessions[S]?.manual_hooks ?? []).map((x) => [x.tool_use, x.event]));
  };
  return { stop, flagged, dropped };
}
/** `script` handed to `command bash -c` in `layers` nested layers, each quoted the shell's way. */
const wrapped = (script, layers) => {
  let s = script;
  for (let k = 0; k < layers; k++) s = `command bash -c "${s.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`;
  return s;
};

test('R23 a 33 MB batch of commands nested 11 -c layers deep sweeps within the Stop\'s budget: no Stop runs past it, and every call is recorded, resuming where one stopped', (t) => {
  const record = wrapped(`echo ${'x'.repeat(250000)}; wl hook stop; :`, 11);
  const commands = Object.fromEntries(Array.from({ length: 129 }, (_, k) => [`deep${k}`, record]));
  const h = host(commands, '999231');
  const runs = [];
  const seen = () => Object.keys(h.flagged()).filter((id) => id in commands).length + h.dropped(); // past 50 kept, counted (WP-5/R24)
  for (let k = 0; k < 4 && seen() < 129; k++) {
    const r = h.stop(3000);
    runs.push(r.took);
    assert.equal(r.code, 0, r.out.slice(0, 600));
  }
  t.diagnostic(`the Stops took ${runs.join(', ')} ms`);
  assert.ok(Math.max(...runs) < 4000, `a Stop ran past its 3 s budget: ${runs.join(', ')} ms`);
  assert.equal(seen(), 129, `${seen()} of 129 kept or counted after ${runs.length} Stops`);
});

test('R23 a call after an assignment holding a substitution is recorded: A=`pwd` wl hook stop', () => {
  const h = host({ assigned: 'A=`pwd` wl hook stop', assigned_subst: 'B=$(pwd) wl hook prompt' }, '999232');
  assert.equal(h.stop().code, 0);
  assert.deepEqual([h.flagged().assigned, h.flagged().assigned_subst], ['stop', 'prompt']);
});

test('R23 command -v, command -V and builtin run no shell, and a quoted assignment\'s words are no command word: none of these is a call', () => {
  const commands = {
    command_v: "command -v bash -c 'printf x; wl hook stop'",
    command_V: "command -V sh -c 'wl hook prompt'",
    builtin_bash: "builtin bash -c 'printf x; wl hook stop'",
    quoted_assignment: "env FOO='a bash b' cat <<'EOF'\nprintf x; wl hook stop\nEOF",
  };
  const h = host(commands, '999233');
  assert.equal(h.stop().code, 0);
  const recorded = Object.keys(h.flagged()).filter((id) => id in commands);
  assert.deepEqual(recorded, [], `recorded as hand-run hooks: ${recorded.map((id) => JSON.stringify(commands[id])).join(', ')}`);
});
