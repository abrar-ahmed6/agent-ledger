// Tests for WP-5/R22 (Codex's round 16c on the hook detector, lib/sweep.js): the parser must never do worse
// than the old linear split. A wrapper looked up as `constructor` threw TypeError; a -c argument of 12,000
// nested $( threw RangeError; a U+00A0 in a find command left readWord without progress (a hang); 400 nested
// unquoted bash heredocs took seconds per batch. And: command bash -c, env bash <<'EOF' were missed, and a
// -c inside a double-quoted printf argument was read as a call. All through the sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WL, HARNESS, TEST_TMP, gitRepo, runWl, hostTranscript, typedEvent, cpuProbe, inTime, onShortBudget } from './helpers.js';

const S = 'sess-r22-parser-safety';
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';

/** Each command as a Bash call in a host transcript, then the Stop (killed after `ms`): {code, out, cpu (ms of processor time), wall (ms, the longest Stop), stops, flagged: {id: event}}. */
function swept(commands, pid, ms = 60000) {
  const repo = gitRepo('wl-r22-');
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(t, 'Write the docs.', { sessionId: S });
  for (const [id, command] of Object.entries(commands)) fs.appendFileSync(t, bashLine(id, command));
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  // a Stop on a busy Mac may run out of its 7 s before the end: the next one goes on from there
  let r;
  let L;
  let stops = 0;
  let cpu = 0;
  let wall = 0;
  const shown = {}; // wl keeps only the last 20 of the records a Stop showed (and counts the ones it never did), so they are gathered Stop by Stop
  do {
    const probe = cpuProbe();
    let t0;
    r = onShortBudget((budget) => {
      t0 = Date.now();
      return spawnSync(process.execPath, [...probe.args, WL, 'hook', 'stop'], {
        cwd: repo, encoding: 'utf8', timeout: ms, env: { ...base, ...env, ...probe.env, ...budget },
        input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }),
      });
    }, 7000); // wl's own budget
    wall = Math.max(wall, Date.now() - t0);
    stops += 1;
    cpu += probe.ms();
    L = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
    for (const x of L.sessions[S]?.manual_hooks ?? []) if (x.shown) shown[x.tool_use] = x.event;
  } while (stops < 8 && r.status === 0 && /not read to its end|not checked to its end|→ wl sweep/.test(r.stdout));
  const flagged = { ...shown, ...Object.fromEntries((L.sessions[S]?.manual_hooks ?? []).map((x) => [x.tool_use, x.event])) };
  return { code: r.status, out: `${r.stdout}${r.stderr}`, cpu, wall, stops, flagged };
}
const finished = (r) => {
  assert.equal(r.code, 0, `the Stop didn't finish: ${r.out.slice(0, 600)}`);
  assert.doesNotMatch(r.out, /capture failed|RangeError|TypeError|Maximum call stack/i, r.out.slice(0, 600));
};

test('R22 nothing a command holds makes the parser throw: a wrapper named constructor, a -c argument of 12,000 nested $(; the call in it is found, and the sweep goes on', () => {
  const r = swept({
    ctor: "constructor -x 'wl hook stop'",
    nested: `bash -c "${'$(echo '.repeat(12000)}x${')'.repeat(12000)}; wl hook stop"`,
    after: 'wl hook prompt',
  }, '999221');
  finished(r);
  assert.equal(r.flagged.nested, 'stop');
  assert.equal(r.flagged.after, 'prompt');
});

test('R22 a U+00A0 in a word doesn\'t stall the parser: the Stop finishes in under 2 s of processor time, and the calls are found', () => {
  const r = swept({ nbsp: "find . -name draft copy -exec sh -c 'wl hook stop' \\;", after: 'wl hook prompt' }, '999222');
  finished(r);
  assert.ok(r.cpu < 2000, `the Stop took ${Math.round(r.cpu)} ms of processor time, in ${r.stops}`);
  assert.ok(inTime(r.wall, 2000), `the Stop took ${r.wall} ms, ${Math.round(r.cpu)} of them working`);
  assert.equal(r.flagged.after, 'prompt');
});

test('R22 50 commands of 400 nested unquoted bash heredocs sweep in under 2 s of processor time, and every call in them is found', (t) => {
  const nested = (k) => [...Array.from({ length: 400 }, (_, j) => `bash <<E${k}x${j}`), 'wl hook stop', ...Array.from({ length: 400 }, (_, j) => `E${k}x${399 - j}`)].join('\n');
  const commands = Object.fromEntries(Array.from({ length: 50 }, (_, k) => [`deep${k}`, nested(k)]));
  const r = swept(commands, '999223');
  t.diagnostic(`the Stop took ${Math.round(r.cpu)} ms of processor time, in ${r.stops}`);
  finished(r);
  assert.ok(r.cpu < 2000, `the Stop took ${Math.round(r.cpu)} ms of processor time, in ${r.stops}`);
  assert.ok(inTime(r.wall, 2000), `the Stop took ${r.wall} ms, ${Math.round(r.cpu)} of them working`);
  const missed = Object.keys(commands).filter((id) => r.flagged[id] !== 'stop');
  assert.deepEqual(missed, [], `${missed.length} of 50 not recorded`);
});

test('R22 command and builtin are wrappers, and a wrapper before a shell fed a heredoc still makes it a script: the calls are recorded', () => {
  const r = swept({
    command_c: "command bash -c 'printf x; wl hook stop'",
    env_heredoc: "env bash <<'EOF'\nprintf x; wl hook stop\nEOF",
  }, '999224');
  finished(r);
  assert.deepEqual([r.flagged.command_c, r.flagged.env_heredoc], ['stop', 'stop']);
});

test('R22 inside double quotes only what $( and backticks run is a command: a -c in a printed string is no call', () => {
  const r = swept({ printed: `printf '%s' "$(echo x) bash -c 'echo $(printf x); wl hook stop'"` }, '999225');
  finished(r);
  assert.equal(r.flagged.printed, undefined, 'recorded as a hand-run hook');
});
