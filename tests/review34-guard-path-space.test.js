// Tests first for WP-13/R8 (Codex round 17, P2, both runs): a quoted guard path with a space is missed.
// The sweep records a hand-run Stop hook (WP-5/R29): `wl hook stop`, or bin/wl-stop-guard, at command
// position under any path. The installers write the command as a quoted absolute path
// (scripts/settings-hooks.mjs: "<dir>/bin/wl-stop-guard", "<dir>/bin/wl" hook <event>), and a project
// folder can have a space in its name. HOOK_RUN (lib/sweep.js) lets the path before the name be
// non-space characters only, so "/tmp/project with space/bin/wl-stop-guard" is no call to it.
// These run through the sweep, as the Stop runs it on the host's transcript (modelled on review25).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r34-guard-space';

/** A repo whose session has a host transcript; stop() runs the Stop, which sweeps it; manual() is what it recorded. */
function hostRepo(pid) {
  const repo = gitRepo('wl-r34-space-');
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Check the Stop hook.' });
  typedEvent(t, 'Check the Stop hook.', { sessionId: S });
  const stop = () => hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
  const manual = () => {
    const L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
    return Object.fromEntries((L.sessions[S]?.manual_hooks ?? []).map((x) => [x.tool_use, x.event]));
  };
  return { t, stop, manual };
}
/** The host's record of a Bash call the agent made. */
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';
/** Each command as a Bash call in the transcript, then the Stop: {tool use id: event} of those recorded as hand-run hooks. */
function swept(commands, pid) {
  const { t, stop, manual } = hostRepo(pid);
  for (const [id, command] of Object.entries(commands)) fs.appendFileSync(t, bashLine(id, command));
  const s = stop();
  assert.equal(s.code, 0, s.stderr);
  return manual();
}
const missed = (commands, flagged) => Object.keys(commands).filter((id) => flagged[id] !== 'stop').map((id) => `${JSON.stringify(commands[id])} → ${flagged[id] ?? 'nothing'}`);

test('WP-13/R8 a quoted guard path with a space in it is recorded as a hand-run Stop hook', () => {
  const commands = {
    reported: '"/tmp/project with space/bin/wl-stop-guard"', // the finding's own command
    redirect: '"/home/x/My Projects/agent-ledger/bin/wl-stop-guard" < in.json',
    single: "'/tmp/project with space/bin/wl-stop-guard'",
    pipe: 'echo {} | "/tmp/project with space/bin/wl-stop-guard"',
    and: 'cd /tmp && "/tmp/project with space/bin/wl-stop-guard" < in.json',
    node: 'node "/tmp/project with space/bin/wl-stop-guard"',
    assignment: 'WL_STATE_DIR=/tmp/s "/tmp/two  spaces here/bin/wl-stop-guard"',
    project_dir: '"$CLAUDE_PROJECT_DIR/sub dir/bin/wl-stop-guard"',
  };
  const flagged = swept(commands, '998801');
  assert.deepEqual(missed(commands, flagged), [], 'not recorded as a hand-run Stop hook');
});

test('WP-13/R8 the installer\'s own lines for a project folder with a space: the guard, and wl hook stop beside it', () => {
  // what scripts/settings-hooks.mjs writes for <dir>/bin/wl: `"<dir>/bin/wl-stop-guard"` and `"<dir>/bin/wl" hook <event>`
  const wl = '/home/x/Client Work/agent-ledger/bin/wl';
  const commands = {
    guard: `"${path.join(path.dirname(wl), 'wl-stop-guard')}"`,
    wl_stop: `"${wl}" hook stop`,
    wl_stop_piped: `echo {} | "${wl}" hook stop`,
  };
  const flagged = swept(commands, '998802');
  assert.deepEqual(missed(commands, flagged), [], 'not recorded as a hand-run Stop hook');
});

test('WP-13/R8 a quoted path with a space that only mentions the guard is still not a call', () => {
  const commands = {
    cat: 'cat "/tmp/project with space/bin/wl-stop-guard"',
    ls: "ls -l '/tmp/project with space/bin/wl-stop-guard'",
    echo: 'echo "run /tmp/project with space/bin/wl-stop-guard by hand"',
    grep: 'grep -n guard "/tmp/project with space/bin/wl-stop-guard"',
    node_check: 'node --check "/tmp/project with space/bin/wl-stop-guard"',
    argument: 'cp "/tmp/project with space/bin/wl-stop-guard" /tmp/copy',
    quoted_words: '"see the wl-stop-guard"',
    lookalike: '"/tmp/project with space/bin/wl-stop-guard-old"',
    commit: 'git commit -m "the Stop hook runs /tmp/my project/bin/wl-stop-guard"',
  };
  const flagged = swept(commands, '998803');
  assert.deepEqual(Object.keys(commands).filter((id) => flagged[id]).map((id) => `${JSON.stringify(commands[id])} → ${flagged[id]}`), [], 'recorded as a hand-run hook');
});
