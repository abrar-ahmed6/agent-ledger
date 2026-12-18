// Tests for WP-5/R24 (Codex's round 16e): 45,000 records of A=$(pwd)' wl hook stop ' took 11 s against a
// 7 s deadline: each was recorded as a hand-run hook (a quote right after an assignment's substitution
// continues the assignment word, so nothing runs), and recording was quadratic (a scan of the growing list
// and a copy of it on every record, unshown entries never trimmed), all inside a first chunk read with no
// deadline check. Recording now keeps at most 50 unshown entries and counts the rest. All through the sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WL, HARNESS, TEST_TMP, gitRepo, runWl, hostTranscript, typedEvent, cpuProbe, inTime, onShortBudget } from './helpers.js';

const S = 'sess-r24-sweep-hardening';
const bashLine = (id, command) => JSON.stringify({
  type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
}) + '\n';

/** A host transcript with `commands` as Bash calls; stop(budgetMs) runs the Stop: {code, cpu (ms of processor time), wall (ms), out}; session() is the ledger's session. */
function host(commands, pid) {
  const repo = gitRepo('wl-r24-');
  const t = hostTranscript(repo, S);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(t, 'Write the docs.', { sessionId: S });
  fs.appendFileSync(t, Object.entries(commands).map(([id, c]) => bashLine(id, c)).join(''));
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS };
  const stop = (budgetMs = null) => {
    const probe = cpuProbe();
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [...probe.args, WL, 'hook', 'stop'], {
      cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...base, ...env, ...probe.env, ...(budgetMs ? { WL_HOOK_BUDGET_MS: String(budgetMs) } : {}) },
      input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, hook_event_name: 'Stop', stop_hook_active: false }),
    });
    return { code: r.status, cpu: probe.ms(), wall: Date.now() - t0, out: `${r.stdout}${r.stderr}` };
  };
  const session = () => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).sessions[S];
  const status = () => runWl(['status'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S } }).stdout;
  return { stop, session, status };
}

test('R24 45,000 records of A=$(pwd)\' wl hook stop \' sweep within the Stop\'s budget: none is a call, and no Stop runs past its ceiling', (t) => {
  const commands = Object.fromEntries(Array.from({ length: 45000 }, (_, k) => [`quoted${k}`, "A=$(pwd)' wl hook stop '"]));
  const h = host(commands, '999241');
  const r = onShortBudget((b) => { const x = h.stop(Number(b.WL_HOOK_BUDGET_MS)); return { ...x, stdout: x.out, stderr: '' }; }, 3000);
  t.diagnostic(`the Stop took ${Math.round(r.cpu)} ms of processor time`);
  assert.equal(r.code, 0, r.out.slice(0, 600));
  assert.ok(r.cpu < 6000, `the Stop worked on past twice its 3 s budget: ${r.cpu} ms of processor time`);
  assert.ok(inTime(r.wall, 6000), `the Stop ran past twice its 3 s budget: ${r.wall} ms, ${Math.round(r.cpu)} of them working`);
  const recorded = (h.session().manual_hooks ?? []).filter((x) => x.tool_use?.startsWith('quoted'));
  assert.equal(recorded.length + (h.session().manual_hooks_dropped ?? 0), 0, 'recorded as hand-run hooks');
});

test('R24 2,000 hand-run hooks are kept as 50 entries and counted past them: the Stop says how many more, and wl status too', () => {
  const commands = Object.fromEntries(Array.from({ length: 2000 }, (_, k) => [`real${k}`, 'wl hook stop']));
  const h = host(commands, '999242');
  const r = h.stop();
  assert.equal(r.code, 0, r.out.slice(0, 600));
  const s = h.session();
  const kept = (s.manual_hooks ?? []).filter((x) => x.tool_use?.startsWith('real')).length;
  assert.ok(kept <= 50, `${kept} entries kept`);
  assert.equal(kept + (s.manual_hooks_dropped ?? 0), 2000, 'every hand-run hook kept or counted');
  assert.match(r.out, new RegExp(`and about ${2000 - kept} more`), `the Stop doesn't say how many more: ${r.out.slice(0, 400)}`);
  assert.match(h.status(), new RegExp(`${2000 - kept} more`), 'wl status doesn\'t say how many more');
});

test('R24 a quote right after an assignment\'s substitution continues the assignment word: the command word starts after the blanks', () => {
  const commands = { tail_quoted: "A=$(pwd)' wl hook prompt '; wl hook stop", backticks: 'A=`pwd` wl hook stop' };
  const h = host(commands, '999243');
  assert.equal(h.stop().code, 0);
  const got = Object.fromEntries((h.session().manual_hooks ?? []).map((x) => [x.tool_use, x.event]));
  assert.deepEqual([got.tail_quoted, got.backticks], ['stop', 'stop']);
});
