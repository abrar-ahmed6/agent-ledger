// Tests for WP-5/R18: the sweep records a Bash command of the agent's that runs `wl hook <event>` itself
// (sessions[].manual_hooks, shown to the owner under "Transcripts to check"). It split commands on backticks
// and $( everywhere, also where the shell never runs them: inside single quotes, and in the body of a heredoc
// whose delimiter is quoted (<<'EOF', <<"EOF", <<\EOF). So docs written with cat <<'EOF' that mention
// `wl hook instructions` in a code span, or a single-quoted commit message, were recorded as the agent running
// the hook (three such entries from 30 Nov). A real call is still caught: a line of a heredoc body (a body
// fed to bash runs its lines), and backticks and $( where they run (double quotes, an unquoted body). These
// run through the sweep, as the Stop runs it on the host's transcript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r18-hook-mentions';

/** A repo whose session has a host transcript; stop() runs the Stop, which sweeps it; manual() is what it recorded. */
function hostRepo(pid) {
  const repo = gitRepo('wl-r18-');
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(t, 'Write the docs.', { sessionId: S });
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

test('R18 commands that only mention wl hook <event> where the shell never runs it are not recorded as hand-run hooks: a quoted heredoc\'s body, single quotes', () => {
  const commands = {
    heredoc_single: "cat >> notes.md <<'EOF'\n- a hand-run `wl hook instructions` is flagged\nEOF",
    heredoc_double: 'cat >> notes.md <<"EOF"\n- a hand-run `wl hook instructions` is flagged\nEOF',
    heredoc_backslash: 'cat >> notes.md <<\\EOF\n- a hand-run `wl hook instructions` is flagged\nEOF',
    heredoc_dash: "cat >> notes.md <<-'EOF'\n\t- a hand-run `wl hook instructions` is flagged\n\tEOF",
    python: "python3 - <<'EOF'\nprint(\"`wl hook stop`\")\nEOF",
    commit: "git commit -m 'flag a hand-run `wl hook instructions`'",
    echo_single: "echo 'see $(wl hook prompt)'",
  };
  const flagged = swept(commands, '999181');
  assert.deepEqual(Object.keys(flagged).filter((id) => id in commands), [], `recorded as hand-run hooks: ${Object.keys(flagged).map((id) => JSON.stringify(commands[id])).join(', ')}`);
});

test('R18 a real call of wl hook <event> is still recorded: a command or a line of one, a heredoc body\'s line, and backticks or $( where they run', () => {
  const commands = {
    plain: 'wl hook instructions',
    env_path: 'X=1 bin/wl hook stop',
    pipe: 'echo {} | wl hook prompt',
    and: 'cd x && wl hook session-start',
    bash_heredoc: "bash <<'EOF'\nwl hook instructions\nEOF",
    cat_unquoted: 'cat <<EOF\n`wl hook stop`\nEOF',
    dq_backticks: 'echo "`wl hook stop`"',
    dq_subst: 'echo "$(wl hook answer)"',
    // a call on a line of its own in a multi-line command, and a tab-indented one in a <<- body fed to bash
    next_line: 'cd x\nwl hook stop',
    bash_dash: "bash <<-'EOF'\n\twl hook stop\n\tEOF",
  };
  const want = {
    plain: 'instructions', env_path: 'stop', pipe: 'prompt', and: 'session-start', bash_heredoc: 'instructions',
    cat_unquoted: 'stop', dq_backticks: 'stop', dq_subst: 'answer', next_line: 'stop', bash_dash: 'stop',
  };
  const flagged = swept(commands, '999182');
  const missed = Object.keys(want).filter((id) => flagged[id] !== want[id]);
  assert.deepEqual(missed, [], `not recorded (or as another event): ${missed.map((id) => `${JSON.stringify(commands[id])} → ${flagged[id] ?? 'nothing'}`).join(', ')}`);
});

// The follow-up: with no split inside single quotes, a script handed to a shell with -c went unread
// (bash -c 'echo $(wl hook stop)' was caught before only by splitting there), and a subshell or a group
// never started a segment. A shell's -c script is read as a script now, whatever its quoting, and ( and {
// start a segment.
test('R18 a shell\'s -c script is read as a script, whatever its quoting, and a subshell or a group starts a segment: the calls in them are recorded', () => {
  const commands = {
    bash_c: "bash -c 'wl hook stop'",
    bash_c_subst: "bash -c 'echo $(wl hook stop)'",
    sh_c_double: 'sh -c "wl hook prompt"',
    bash_lc: "bash -lc 'cd x && wl hook instructions'",
    zsh_ec: 'zsh -ec "echo hi; wl hook answer"',
    dash_c_escaped: 'dash -c wl\\ hook\\ session-start',
    ksh_c_subst: 'ksh -c "echo \\$(wl hook stop)"',
    subshell: '(wl hook stop)',
    group: '{ wl hook stop; }',
    // and, beyond those: a shell's -c behind a wrapper (xargs), and a call after a reserved word
    xargs_sh: "printf x | xargs sh -c 'wl hook import'",
    if_then: 'if wl hook stop; then :; fi',
  };
  const want = {
    bash_c: 'stop', bash_c_subst: 'stop', sh_c_double: 'prompt', bash_lc: 'instructions', zsh_ec: 'answer',
    dash_c_escaped: 'session-start', ksh_c_subst: 'stop', subshell: 'stop', group: 'stop', xargs_sh: 'import', if_then: 'stop',
  };
  const flagged = swept(commands, '999183');
  const missed = Object.keys(want).filter((id) => flagged[id] !== want[id]);
  assert.deepEqual(missed, [], `not recorded (or as another event): ${missed.map((id) => `${JSON.stringify(commands[id])} → ${flagged[id] ?? 'nothing'}`).join(', ')}`);
});

// and mentions stay unflagged: a separator inside quotes no longer splits (a quoted string runs only as a
// shell's script, which is read whole now), and a comment runs nothing
test('R18 mentions stay unflagged: a single-quoted argument naming bash -c, a commit message from a quoted heredoc, prose in a doc\'s heredoc, separators in a quoted message, a comment', () => {
  const commands = {
    echo_quoted: "echo 'bash -c wl hook stop'",
    commit_heredoc: 'git commit -m "$(cat <<\'EOF\'\nflag a hand-run `wl hook stop` (and bash -c \'wl hook prompt\')\nEOF\n)"',
    doc_prose: "cat >> notes.md <<'EOF'\nRun bash -c 'wl hook stop' to see it flagged (wl hook stop).\nEOF",
    commit_separators: "git commit -m 'Docs: wl hook stop; wl hook prompt'",
    comment: 'true # see (wl hook stop) and $(wl hook answer)',
  };
  const flagged = swept(commands, '999184');
  assert.deepEqual(Object.keys(flagged).filter((id) => id in commands), [], `recorded as hand-run hooks: ${Object.keys(flagged).map((id) => JSON.stringify(commands[id])).join(', ')}`);
});
