// Tests first for WP-8/R2: the three hooks batch 3 shortlisted (docs/research/capabilities-2026-12-batch3.md).
// What the hooks reference says (https://code.claude.com/docs/en/hooks, read 2 Dec 2026):
//
// SubagentStop (#subagentstop) "runs when a Claude Code subagent has finished responding". Besides the
//   common fields (session_id, transcript_path, cwd, hook_event_name) the input carries stop_hook_active,
//   agent_id, agent_type, agent_transcript_path ("the subagent's own transcript stored in a nested
//   subagents/ folder") and last_assistant_message. `decision: "block"` with a `reason` "keeps the subagent
//   running and delivers reason to the subagent as its next instruction". On v2.1.271 or later a subagent
//   with the SubagentHandback tool "delivers its report through that tool before it stops", and
//   last_assistant_message is then its closing text, "not the delivered report". For Claude Code's internal
//   agents agent_type is the session's own agent name, "an empty string when the session runs without one".
//   onFailure has no effect on Stop and SubagentStop, and no continuation cap is stated for SubagentStop
//   (Stop's is 8), so wl counts its own holds: one, then the next stop in a row goes through.
//   Not in the reference: whether cwd is the subagent's worktree. Seen here (v2.1.330): each line of a
//   subagent's transcript carries its `cwd`, the worktree, and agent-<id>.meta.json beside the transcript
//   carries {worktreePath, spawnedWithWorktree}. The hook reads those, then cwd, and works either way.
//
// PreToolUse (#pretooluse) runs before a tool call; the matcher is the tool name. For Write and Edit
//   "tool_input.file_path is always absolute". `hookSpecificOutput.permissionDecision: "deny"` "prevents the
//   tool call" and permissionDecisionReason is "shown to Claude"; "exit code 0 with no output means the hook
//   has no decision to report". A timed-out or crashed hook doesn't block the call unless the hook sets
//   `onFailure: "block"` (v2.1.295 or later), which the reference gives for PreToolUse. wl leaves it off: a
//   wl that can't start would block every edit in every project, the one that repairs wl included.
//
// StopFailure (#stopfailure) "runs instead of Stop when the turn ends due to an API error. Claude Code
//   ignores the hook's output and exit code". The input carries `error` (rate_limit, server_error, ...),
//   optional error_details and optional last_assistant_message (the API error string).
//
// Each test fails on the code before the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, git, gitRepo, hostTranscript, readJson, runWl, tmpDir, typedEvent } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';

const S1 = 'a30a30a3-1111-4aaa-8aaa-000000000130';
const S2 = 'b30b30b3-2222-4bbb-8bbb-000000000130';
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998130' };
const SILENT = [0, '', ''];
const out3 = (r) => [r.code, r.stdout, r.stderr];

/** A repository with a ledger, a session, and what the host sends its hooks. */
function project(prefix = 'wl-r30-') {
  const repo = gitRepo(prefix);
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = (event, obj, { session = S1, cwd = repo, env = {} } = {}) => runWl(['hook', event], {
    cwd,
    env: { ...ENV, ...env },
    input: typeof obj === 'string' ? obj : JSON.stringify({ session_id: session, transcript_path: hostTranscript(repo, session), cwd, ...obj }),
  });
  const start = (session = S1, cwd = repo) => {
    const r = hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, { session, cwd });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : {};
  };
  const metrics = (event) => readMetrics(p).filter((m) => m.event === event);
  return { repo, p, hook, start, metrics };
}

let agentN = 0;
/**
 * A subagent as the host records it: its transcript in the session's subagents/ folder, the
 * meta file beside it, and the SubagentStop input. `worktree`: a linked worktree made for it.
 */
function subagent(h, { worktree = true, meta = true, lines = null, session = S1 } = {}) {
  const id = `a30${String(++agentN).padStart(13, '0')}`;
  let wt = null;
  if (worktree) {
    wt = path.join(tmpDir('wl-r30-wt-'), 'tree');
    git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  }
  const dir = path.join(path.dirname(hostTranscript(h.repo, session)), session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `agent-${id}.jsonl`);
  const line = (o) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: session, timestamp: new Date().toISOString(), cwd: wt ?? h.repo, ...o }) + '\n';
  const text = (t) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  const handback = (message) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'SubagentHandback', input: { message } }] } })
    + line({ type: 'user', message: { role: 'user', content: [{ tool_use_id: `toolu_${id}`, type: 'tool_result', content: [{ type: 'text', text: '{"success":true}' }] }] } });
  fs.writeFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'Build it.' } }) + (lines ? lines({ text, handback }) : handback('Done, with evidence: the check passed.')));
  if (meta) fs.writeFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'general-purpose', ...(wt ? { worktreePath: wt, spawnedWithWorktree: true, worktreeBranch: `agent-${id}` } : {}) }));
  /** The SubagentStop the host sends; `cwd`: what it names as the working directory. */
  const stop = ({ cwd = wt ?? h.repo, active = false, last = '', type = 'general-purpose', extra = {} } = {}) => h.hook('subagent-stop', {
    hook_event_name: 'SubagentStop', stop_hook_active: active, agent_id: id, agent_type: type, agent_transcript_path: transcript, last_assistant_message: last, ...extra,
  }, { session, cwd });
  return { id, wt, transcript, stop };
}
const blocked = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the subagent was let go');
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block', r.stdout);
  assert.equal(typeof o.reason, 'string');
  return o.reason;
};

test('SubagentStop: blocks once on uncommitted files in the subagent\'s worktree, naming them, and lets it go the second time in a row', () => {
  const h = project();
  h.start();
  const ledger = fs.readFileSync(h.p.file);
  const a = subagent(h);
  // nothing uncommitted and a report delivered: it ends, and nothing is printed
  assert.deepEqual(out3(a.stop()), SILENT);
  fs.writeFileSync(path.join(a.wt, 'README.md'), '# changed\n');
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(a.wt, `new-${i}.txt`), 'x\n');
  const reason = blocked(a.stop());
  assert.match(reason, /uncommitted/);
  assert.ok(reason.includes(a.wt), reason);
  assert.match(reason, /README\.md/);
  assert.equal((reason.match(/new-\d\.txt/g) ?? []).length, 4, `five files named at most: ${reason}`);
  assert.match(reason, /2 more/);
  assert.match(reason, /commit/i);
  // the second stop in a row goes through, whatever the host says of stop_hook_active: a broken check can't trap it
  assert.deepEqual(out3(a.stop()), SILENT);
  // and a host that says a stop hook already continued it is never blocked
  const b = subagent(h);
  fs.writeFileSync(path.join(b.wt, 'left.txt'), 'x\n');
  assert.deepEqual(out3(b.stop({ active: true })), SILENT);
  // committed after the block: clean, so nothing more to say
  const c = subagent(h);
  fs.writeFileSync(path.join(c.wt, 'work.txt'), 'x\n');
  blocked(c.stop());
  git(c.wt, 'add', '.');
  git(c.wt, 'commit', '-q', '-m', 'work');
  assert.deepEqual(out3(c.stop()), SILENT);
  // Claude Code's internal agents (an empty agent_type) are never held
  const d = subagent(h);
  fs.writeFileSync(path.join(d.wt, 'left.txt'), 'x\n');
  assert.deepEqual(out3(d.stop({ type: '' })), SILENT);
  // input it can't use: exit 0, never a block
  for (const bad of ['', 'not json', '[]']) {
    const x = h.hook('subagent-stop', bad);
    assert.equal(x.code, 0);
    assert.doesNotMatch(x.stdout, /"decision"/, JSON.stringify(bad));
  }
  // it is recorded, with what it found; the ledger is never written
  const got = h.metrics('subagent-stop').filter((m) => m.agent_id === a.id);
  assert.deepEqual(got.map((m) => m.result), ['silent', 'block', 'yield']);
  assert.equal(got[1].uncommitted, 7);
  assert.equal(got[1].cwd_is_worktree, true, 'whether the host named the worktree as cwd is recorded');
  assert.deepEqual(fs.readFileSync(h.p.file), ledger, 'the ledger was written');
});

test('SubagentStop: finds the subagent\'s worktree when cwd is the parent\'s checkout, and never holds a subagent for files that are not its own', () => {
  const h = project();
  h.start();
  // the owner's own uncommitted work in the main checkout
  fs.writeFileSync(path.join(h.repo, 'owner-wip.txt'), 'x\n');
  // cwd is the parent's checkout: the meta file beside the transcript names the worktree
  const a = subagent(h);
  fs.writeFileSync(path.join(a.wt, 'mine.txt'), 'x\n');
  let reason = blocked(a.stop({ cwd: h.repo }));
  assert.match(reason, /mine\.txt/);
  assert.doesNotMatch(reason, /owner-wip/);
  assert.equal(h.metrics('subagent-stop').at(-1).cwd_is_worktree, false);
  // no meta file: the cwd on the transcript's own lines names it
  const b = subagent(h, { meta: false });
  fs.writeFileSync(path.join(b.wt, 'mine-too.txt'), 'x\n');
  reason = blocked(b.stop({ cwd: h.repo }));
  assert.match(reason, /mine-too\.txt/);
  assert.doesNotMatch(reason, /owner-wip/);
  // a subagent with no worktree of its own (research, review) works in the parent's checkout:
  // the owner's uncommitted files there are not its to commit
  const c = subagent(h, { worktree: false });
  assert.deepEqual(out3(c.stop({ cwd: h.repo })), SILENT);
  const d = subagent(h, { worktree: false, meta: false });
  assert.deepEqual(out3(d.stop({ cwd: h.repo })), SILENT);
  // the same when the parent session itself runs in a linked worktree, and the subagent shares it
  const parent = path.join(tmpDir('wl-r30-parent-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', 'parent-session', parent);
  h.start(S2, parent);
  fs.writeFileSync(path.join(parent, 'parent-wip.txt'), 'x\n');
  const e = subagent(h, { worktree: false, meta: false, session: S2 });
  fs.writeFileSync(e.transcript, fs.readFileSync(e.transcript, 'utf8').replaceAll(JSON.stringify(h.repo), JSON.stringify(parent)));
  assert.deepEqual(out3(e.stop({ cwd: parent })), SILENT);
  // a worktree that is gone, or a cwd that is no folder: nothing to check, never a block
  const f = subagent(h);
  fs.rmSync(f.wt, { recursive: true, force: true });
  assert.deepEqual(out3(f.stop({ cwd: h.repo })), SILENT);
});

// A-50 (WP-10/R18) cut the empty-report block: 15 blocks in a day, none shown to help. The report is
// still read, once and without waiting, for the metric line; nothing is held for it.
test('SubagentStop: an empty final report is never blocked; the report is read from the SubagentHandback call in the subagent\'s transcript for the metric line only', () => {
  const h = project();
  h.start();
  const last = (x) => h.metrics('subagent-stop').filter((m) => m.agent_id === x.id).map((m) => [m.result, m.report]);
  // the report went through SubagentHandback: last_assistant_message is empty, and that is fine
  const a = subagent(h, { lines: ({ text, handback }) => text('Working.') + handback('Done: 3 tests pass. Open: nothing.') });
  assert.deepEqual(out3(a.stop({ last: '' })), SILENT);
  assert.deepEqual(last(a), [['silent', 'handback']]);
  // no handback call, and a final message of blanks: recorded as empty, never held
  const b = subagent(h, { lines: ({ text }) => text('  \n') });
  assert.deepEqual(out3(b.stop({ last: ' \n ' })), SILENT);
  assert.deepEqual(out3(b.stop({ last: '' })), SILENT);
  assert.deepEqual(last(b), [['silent', 'empty'], ['silent', 'empty']]);
  // a handback whose message is empty is an empty report too: the same
  const c = subagent(h, { lines: ({ handback }) => handback('   ') });
  assert.deepEqual(out3(c.stop()), SILENT);
  assert.deepEqual(last(c), [['silent', 'empty']]);
  // a subagent without the tool: its final message is the report
  const d = subagent(h, { lines: ({ text }) => text('Found three call sites.') });
  assert.deepEqual(out3(d.stop({ last: 'Found three call sites.' })), SILENT);
  assert.deepEqual(last(d), [['silent', 'message']]);
  // a transcript that can't be read says nothing about the report: not known is not empty
  const e = subagent(h);
  fs.rmSync(e.transcript);
  assert.deepEqual(out3(e.stop({ last: '' })), SILENT);
  assert.equal(h.metrics('subagent-stop').at(-1).report, 'unknown');
  // an empty report and an uncommitted file: one block, for the file alone
  const f = subagent(h, { lines: ({ text }) => text('') });
  fs.writeFileSync(path.join(f.wt, 'left.txt'), 'x\n');
  const reason = blocked(f.stop());
  assert.match(reason, /left\.txt/);
  assert.doesNotMatch(reason, /empty|SubagentHandback|[Dd]eliver/);
  assert.deepEqual(out3(f.stop()), SILENT);
  assert.deepEqual(last(f), [['block', 'empty'], ['yield', 'empty']]);
});

const deny = (r, dir) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the call goes through');
  const o = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(o), ['hookSpecificOutput'], r.stdout);
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /\bwl\b/);
  assert.ok(o.hookSpecificOutput.permissionDecisionReason.includes(dir), o.hookSpecificOutput.permissionDecisionReason);
};

test('PreToolUse: denies an Edit, Write or NotebookEdit inside the ledger folder, and says nothing for a path anywhere else (persistence paths: tests/persistence-paths.test.js)', () => {
  const h = project();
  h.start();
  const pre = (tool, input, opts) => h.hook('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'toolu_30' }, opts);
  const ledger = fs.readFileSync(h.p.file);
  deny(pre('Edit', { file_path: h.p.file, old_string: '"open"', new_string: '"verified"' }), h.p.dir);
  deny(pre('Write', { file_path: path.join(h.p.dir, 'metrics.jsonl'), content: '' }), h.p.dir);
  deny(pre('Write', { file_path: path.join(h.p.dir, 'holds', 'new.json'), content: '{}' }), h.p.dir);
  deny(pre('NotebookEdit', { notebook_path: path.join(h.p.dir, 'x.ipynb'), new_source: '' }), h.p.dir);
  // spelled another way: relative to cwd, through .., and through a link into the folder
  deny(pre('Edit', { file_path: path.join('.git', 'agent-ledger', 'ledger.json'), old_string: 'a', new_string: 'b' }), h.p.dir);
  deny(pre('Edit', { file_path: path.join(h.repo, 'src', '..', '.git', 'agent-ledger', 'chain.jsonl'), old_string: 'a', new_string: 'b' }), h.p.dir);
  fs.symlinkSync(h.p.dir, path.join(h.repo, 'notes'));
  deny(pre('Write', { file_path: path.join(h.repo, 'notes', 'ledger.json'), content: '{}' }), h.p.dir);
  // from a subagent's worktree: the same ledger (the git common directory's)
  const wt = path.join(tmpDir('wl-r30-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', 'agent-pre', wt);
  deny(pre('Edit', { file_path: h.p.file, old_string: 'a', new_string: 'b' }, { cwd: wt }), h.p.dir);
  assert.deepEqual(h.metrics('pre-tool-use').map((m) => m.result), Array(8).fill('deny'), 'each deny is recorded');
  assert.deepEqual(fs.readFileSync(h.p.file), ledger, 'the ledger was written');

  // anything else: exit 0 and no output, so the call goes on through the normal permission flow
  const n = h.metrics('pre-tool-use').length;
  fs.mkdirSync(path.join(h.repo, 'docs', 'agent-ledger'), { recursive: true });
  for (const [tool, input] of [
    ['Edit', { file_path: path.join(h.repo, 'README.md'), old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: path.join(h.repo, 'lib', 'new.js'), content: '' }],
    ['Write', { file_path: path.join(h.repo, '.git', 'agent-ledger.md'), content: '' }], // a name that only starts like it
    ['Write', { file_path: path.join(h.repo, 'docs', 'agent-ledger', 'notes.md'), content: '' }], // a folder of that name that is no ledger
    ['Write', { file_path: path.join(h.repo, '.git', 'info', 'exclude'), content: '' }],
    ['NotebookEdit', { notebook_path: path.join(h.repo, 'a.ipynb'), new_source: '' }],
    ['Read', { file_path: h.p.file }], // reading the ledger is fine
    ['Bash', { command: `cat ${h.p.file}` }], // no rule on commands (WP-8/R12 waits on the owner)
    ['Bash', { command: 'git reset --hard' }],
    ['Edit', {}],
    ['Edit', { file_path: 42 }],
    ['mcp__x__write', { file_path: h.p.file }],
  ]) assert.deepEqual(out3(pre(tool, input)), SILENT, `${tool} ${JSON.stringify(input)}`);
  for (const bad of ['', 'not json', '[]', JSON.stringify({ session_id: S1, cwd: h.repo, hook_event_name: 'PreToolUse' })]) {
    assert.deepEqual(out3(h.hook('pre-tool-use', bad)), SILENT, JSON.stringify(bad));
  }
  assert.equal(h.metrics('pre-tool-use').length, n, 'a call that is let through costs no write');
  // a session that is not marked attended is denied too (WP-8/R13): tests/review32-guard-unattended.test.js

  // outside git: the folder's .agent-ledger
  const plain = tmpDir('wl-r30-plain-');
  const run = (event, obj) => runWl(['hook', event], { cwd: plain, env: ENV, input: JSON.stringify({ session_id: S2, cwd: plain, ...obj }) });
  assert.equal(run('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  const dir = path.join(plain, '.agent-ledger');
  assert.ok(fs.existsSync(path.join(dir, 'ledger.json')));
  deny(run('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'ledger.json'), old_string: 'a', new_string: 'b' } }), dir);
  assert.deepEqual(out3(run('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(plain, 'notes.md'), old_string: 'a', new_string: 'b' } })), SILENT);
});

test('StopFailure: a turn that died on an API error is logged in metrics.jsonl and shown once, at the next session start in that project', () => {
  const h = project();
  assert.equal(h.start().systemMessage, undefined, 'nothing to show yet');
  const ledger = fs.readFileSync(h.p.file);
  const t0 = Date.now();
  const r = h.hook('stop-failure', { hook_event_name: 'StopFailure', error: 'rate_limit', error_details: '429 Too Many Requests', last_assistant_message: 'API Error: Rate limit reached' });
  assert.deepEqual(out3(r), SILENT, 'the host ignores its output: nothing printed');
  assert.deepEqual(fs.readFileSync(h.p.file), ledger, 'the ledger was written');
  const got = h.metrics('stop-failure');
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.equal(got[0].result, 'logged');
  assert.equal(got[0].session, S1);
  assert.equal(got[0].error, 'rate_limit');
  assert.equal(got[0].error_details, '429 Too Many Requests');
  assert.ok(Date.parse(got[0].at) >= t0 - 1000 && Date.parse(got[0].at) <= Date.now() + 1000, got[0].at);
  // another project's session start shows nothing of it
  assert.doesNotMatch(JSON.stringify(project('wl-r30-other-').start()), /rate_limit/);
  // the next session start here, in whichever session: the owner sees it, and Claude reads it
  const next = h.start(S2);
  assert.match(next.systemMessage, /API error/);
  assert.match(next.systemMessage, /rate_limit/);
  assert.ok(next.systemMessage.includes(S1.slice(0, 8)), next.systemMessage);
  assert.match(next.hookSpecificOutput.additionalContext, /API error \(rate_limit/);
  // once
  assert.doesNotMatch(JSON.stringify(h.start(S2)), /rate_limit/);
  assert.doesNotMatch(JSON.stringify(h.start(S1)), /rate_limit/);
  // two more, and input without an error name: each logged, shown together, once
  h.hook('stop-failure', { hook_event_name: 'StopFailure', error: 'server_error' }, { session: S2 });
  h.hook('stop-failure', { hook_event_name: 'StopFailure' }, { session: S2 });
  for (const bad of ['', 'not json', '[]']) assert.deepEqual(out3(h.hook('stop-failure', bad)), SILENT, JSON.stringify(bad));
  assert.deepEqual(h.metrics('stop-failure').filter((m) => m.result === 'logged').map((m) => m.error), ['rate_limit', 'server_error', 'unknown']);
  const again = h.start(S1);
  assert.match(again.systemMessage, /2 turns/);
  assert.match(again.systemMessage, /server_error/);
  assert.doesNotMatch(again.systemMessage, /rate_limit/);
  assert.doesNotMatch(JSON.stringify(h.start(S1)), /server_error/);
  assert.match(runWl(['stats'], { cwd: h.repo, env: { WL_CMD: 'wl' } }).stdout, /stop-failure p50 \d+ p95 \d+ \(n=\d+\)/);
});

const NINE = ['ConfigChange', 'InstructionsLoaded', 'PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStop', 'UserPromptSubmit'];

test('SubagentStop, PreToolUse and StopFailure wiring: settings, the plugin and the installer run them, beside every hook that was there', () => {
  const group = (command, { matcher, onFailure } = {}) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: 10, ...(onFailure ? { onFailure } : {}) }] }];
  const want = (cmd) => ({
    SubagentStop: group(cmd('subagent-stop')),
    // narrow: Claude's own file tools only. No onFailure: "block", though the reference gives it for PreToolUse: a wl
    // that can't start would block every edit in every project, the one that repairs wl included
    PreToolUse: group(cmd('pre-tool-use'), { matcher: 'Edit|Write|NotebookEdit' }),
    StopFailure: group(cmd('stop-failure')),
  });
  const settings = readJson(path.join(ROOT, 'tests', 'fixtures', 'project-settings.json')).hooks;
  const plugin = readJson(path.join(ROOT, 'plugin', 'hooks', 'hooks.json')).hooks;
  for (const [ev, g] of Object.entries(want((sub) => `"$CLAUDE_PROJECT_DIR"/bin/wl hook ${sub}`))) assert.deepEqual(settings[ev], g, ev);
  for (const [ev, g] of Object.entries(want((sub) => `"\${CLAUDE_PLUGIN_ROOT}/bin/wl" hook ${sub}`))) assert.deepEqual(plugin[ev], g, ev);
  assert.deepEqual(Object.keys(settings).sort(), NINE);
  assert.deepEqual(Object.keys(plugin).sort(), NINE);
  // no rule on Bash commands: that waits on the owner (WP-8/R12)
  assert.doesNotMatch(JSON.stringify([settings.PreToolUse, plugin.PreToolUse]), /Bash|git|onFailure/);

  // the installer's merge: added once beside a project's own hooks, and taken out again
  const file = path.join(tmpDir('wl-r30-settings-'), 'settings.local.json');
  const own = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node scripts/check-command.js' }] }] };
  fs.writeFileSync(file, JSON.stringify({ hooks: own }));
  const wl = path.join(ROOT, 'bin', 'wl');
  const merge = (op) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'settings-hooks.mjs'), op, file, wl], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return readJson(file).hooks;
  };
  let s = merge('add');
  assert.deepEqual(Object.keys(s).sort(), NINE);
  const mine = want((sub) => `"${wl}" hook ${sub}`);
  assert.deepEqual(s.SubagentStop, mine.SubagentStop);
  assert.deepEqual(s.StopFailure, mine.StopFailure);
  assert.deepEqual(s.PreToolUse, [...own.PreToolUse, ...mine.PreToolUse]);
  assert.deepEqual(merge('add'), s, 'idempotent');
  assert.deepEqual(merge('remove'), own, 'only the project\'s own hook is left');

  // wl help names the subcommands
  const help = runWl(['help'], { env: { WL_CMD: 'wl' } }).stdout;
  for (const sub of ['subagent-stop', 'pre-tool-use', 'stop-failure']) assert.ok(help.split('\n').some((l) => /^\s+wl hook /.test(l) && l.includes(sub)), `wl help: ${sub}`);

  // and an agent that runs one by hand is recorded under its own name (stop-failure is not "stop")
  const repo = gitRepo('wl-r30-sweep-');
  const t = hostTranscript(repo, S1);
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env: ENV, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, ...obj }) });
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Write the docs.' });
  typedEvent(t, 'Write the docs.', { sessionId: S1 });
  const commands = { sub: 'bin/wl hook subagent-stop < in.json', pre: 'echo "{}" | wl hook pre-tool-use', fail: 'node bin/wl hook stop-failure < in.json' };
  for (const [id, command] of Object.entries(commands)) {
    fs.appendFileSync(t, JSON.stringify({ type: 'assistant', uuid: `as-${id}`, timestamp: new Date().toISOString(), sessionId: S1, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }) + '\n');
  }
  assert.equal(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false }).code, 0);
  const L = readJson(ledgerPaths(resolveLedgerDir(repo, {})).file);
  assert.deepEqual(Object.fromEntries((L.sessions[S1]?.manual_hooks ?? []).map((x) => [x.tool_use, x.event])), { sub: 'subagent-stop', pre: 'pre-tool-use', fail: 'stop-failure' });
});
