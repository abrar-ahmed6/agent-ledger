// Tests for WP-5/R29: the Stop hook's command is bin/wl-stop-guard now (WP-3/R2), which runs `wl hook stop`
// inside it. So an agent that runs the guard by hand in a Bash command runs the Stop hook itself, as surely as
// with `wl hook stop`, and the sweep must record it (sessions[].manual_hooks, event stop). The detector knew
// only `wl hook <event>`: its pre-filter (HOOK_CALL) never let a line that names the guard through to the
// parser, and the parser (HOOK_RUN) had no word for it. The guard counts at command position, under any
// path; a command that only mentions the file (cat, ls, grep, git add, a quoted echo) is not a call.
// These run through the sweep, as the Stop runs it on the host's transcript (modelled on review14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r29-guard-handrun';

/** A repo whose session has a host transcript; stop() runs the Stop, which sweeps it; manual() is what it recorded. */
function hostRepo(pid) {
  const repo = gitRepo('wl-r29-');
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
/** The commands that were not recorded as a hand-run Stop hook, each with what was recorded instead. */
function missed(commands, flagged) {
  return Object.keys(commands).filter((id) => flagged[id] !== 'stop').map((id) => `${JSON.stringify(commands[id])} → ${flagged[id] ?? 'nothing'}`);
}

test('R29 a hand-run wl-stop-guard is recorded as a hand-run wl hook stop: at command position, under any path, behind node, a pipe or an assignment', () => {
  const commands = {
    redirect_in: 'bin/wl-stop-guard < in.json',
    project_dir: '"$CLAUDE_PROJECT_DIR"/bin/wl-stop-guard',
    node: 'node bin/wl-stop-guard',
    pipe: 'echo {} | ./bin/wl-stop-guard',
    assignment_abs: 'X=1 /abs/path/bin/wl-stop-guard',
  };
  const flagged = swept(commands, '999291');
  assert.deepEqual(missed(commands, flagged), [], 'not recorded as a hand-run Stop hook');
});

test('R29 the guard is recorded as the installers write it and where a command starts: a wholly quoted path, the bare name, a later line, after &&, in a shell\'s -c script, in a substitution, behind env', () => {
  const commands = {
    quoted_whole: '"/home/x/agent-ledger/bin/wl-stop-guard"', // install.sh's form
    plugin_root: '"${CLAUDE_PLUGIN_ROOT}/bin/wl-stop-guard" < in.json', // the plugin's form
    bare: 'wl-stop-guard',
    next_line: 'cd x\nbin/wl-stop-guard',
    and: 'cd x && bin/wl-stop-guard <in.json',
    bash_c: "bash -c 'echo {} | bin/wl-stop-guard'",
    subst: 'echo "$(bin/wl-stop-guard < in.json)"',
    env: 'env WL_STATE_DIR=/tmp/s node ./bin/wl-stop-guard',
    // and wl itself in the shape the installers write the other hooks: a closing quote after the name
    wl_quoted: '"$CLAUDE_PROJECT_DIR/bin/wl" hook stop',
    wl_quoted_single: "echo {} | '/home/x/agent-ledger/bin/wl' hook stop",
  };
  const flagged = swept(commands, '999292');
  assert.deepEqual(missed(commands, flagged), [], 'not recorded as a hand-run Stop hook');
});

test('R29 a command that only mentions wl-stop-guard is not recorded: cat, ls, grep, git add, a quoted echo, a syntax check, a look-alike name', () => {
  const commands = {
    cat: 'cat bin/wl-stop-guard',
    ls: 'ls bin/wl-stop-guard',
    grep: 'grep -n guard bin/wl-stop-guard',
    git_add: 'git add bin/wl-stop-guard',
    echo_double: 'echo "run bin/wl-stop-guard by hand"',
    echo_single: "echo 'bin/wl-stop-guard < in.json'",
    commit: "git commit -m 'the Stop hook runs bin/wl-stop-guard; wl-stop-guard blocks'",
    node_check: 'node --check bin/wl-stop-guard',
    heredoc_doc: "cat >> notes.md <<'EOF'\nThe Stop hook runs `bin/wl-stop-guard`.\nEOF",
    comment: 'true # bin/wl-stop-guard',
    lookalike: 'bin/wl-stop-guard.bak < in.json',
    lookalike_dash: './wl-stop-guard-old',
    wl_quoted_argument: 'echo "$CLAUDE_PROJECT_DIR/bin/wl" hook stop', // the quoted wl as an argument, not the command
  };
  const flagged = swept(commands, '999293');
  assert.deepEqual(Object.keys(flagged).filter((id) => id in commands), [], `recorded as hand-run hooks: ${Object.keys(flagged).map((id) => JSON.stringify(commands[id])).join(', ')}`);
});

// the pre-filter is the first gate: a transcript line that names the guard and no `wl hook <event>` must
// reach the parser, alone in a transcript too (no other line opens the way for it)
test('R29 a transcript whose only hand-run hook is the guard gets it recorded, and a real wl hook call beside a guard run and a mention still is', () => {
  const alone = swept({ only: 'bin/wl-stop-guard < in.json' }, '999294');
  assert.deepEqual(alone, { only: 'stop' });
  const both = swept({ guard: 'echo {} | bin/wl-stop-guard', hook: 'echo {} | bin/wl hook prompt', mention: 'cat bin/wl-stop-guard' }, '999295');
  assert.deepEqual(both, { guard: 'stop', hook: 'prompt' });
});
