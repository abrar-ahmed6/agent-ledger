// Tests first for WP-8/R13: the ledger-folder guard (PreToolUse, WP-8/R2) also runs in a session that
// is not marked attended.
//
// runHook skipped every hook when CLAUDE_CODE_SESSION_ATTENDED was not '1'. That is right for capture
// and the Stop gate (docs/design.md, "Every hook"), and the guard inherited it when it was added
// (926e876). Seen on the host on 2 Dec 2026 (docs/capabilities.md, the "Hook matchers" row): a headless
// `claude -p` run gets CLAUDE_CODE_SESSION_ATTENDED=0 in its hooks, and its Write into a ledger folder
// outside git went through with no deny. The guard protects the ledger from any Claude session, so it
// now runs whatever the flag says. Everything else about it stays: the fast path first, silence for a
// refused or untrusted ledger, no output on a failure, no metric line for a call it lets through. And
// every other hook still does nothing in an unattended session.
//
// Attended behaviour is unchanged and stays covered by tests/review30-new-hooks.test.js ('PreToolUse:
// denies an Edit, Write or NotebookEdit inside the ledger folder, and says nothing for a path anywhere
// else'), which runs the same calls with a session wl captures.
//
// The first three tests fail on the code before the change (the hook prints nothing where a deny is
// expected; the third also fails attended, where the deny's metric line made the ledger folder). The
// other three pass before and after: they hold what must not change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitRepo, runWl, tmpDir, unmarkedDir, ROOT } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';

const S = 'c32c32c3-3333-4ccc-8ccc-000000000132';
const BASE = { WL_CMD: 'wl', CLAUDE_PID: '998132' };
const ATTENDED = { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' };
/** The two ways a session is not attended: the host's '0' (a headless `claude -p` run), and no variable at all. */
const UNATTENDED = [['CLAUDE_CODE_SESSION_ATTENDED=0', { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '0' }], ['the variable unset', { ...BASE }]];
const SILENT = [0, '', ''];
const out3 = (r) => [r.code, r.stdout, r.stderr];

const hook = (event, cwd, env, obj) => runWl(['hook', event], { cwd, env, input: JSON.stringify({ session_id: S, cwd, ...obj }) });
const pre = (cwd, env, tool, input) => hook('pre-tool-use', cwd, env, { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'toolu_32' });
const must = (r, what) => { assert.equal(r.code, 0, `${what} exited ${r.code}: ${r.stdout}${r.stderr}`); return r; };

/** The usual deny (tests/review30-new-hooks.test.js): the decision, and a reason that names wl and the folder. */
const deny = (r, dir, what) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', `${what}: the hook said nothing, so the call goes through`);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(o), ['hookSpecificOutput'], r.stdout);
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /\bwl\b/);
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /only wl writes it/);
  assert.ok(o.hookSpecificOutput.permissionDecisionReason.includes(dir), o.hookSpecificOutput.permissionDecisionReason);
};

/** Every file under dir with its bytes: what a hook that "does nothing" must leave as it was. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) out[path.relative(dir, f)] = fs.readFileSync(f, 'latin1');
    }
  };
  walk(dir);
  return out;
}

/** A repository whose ledger an attended session start made (trusted: it is the git common directory's). */
function repoLedger() {
  const repo = gitRepo('wl-r32-');
  must(hook('session-start', repo, ATTENDED, { hook_event_name: 'SessionStart', source: 'startup' }), 'session-start');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  assert.ok(fs.existsSync(p.file), 'the session start made the ledger');
  return { repo, p };
}

/** A folder outside git whose .agent-ledger wl made (trusted: it is in this account's registry), with an open requirement. */
function plainLedger(root = tmpDir('wl-r32-plain-')) {
  const env = { CLAUDE_CODE_SESSION_ID: S };
  must(runWl(['new', 'The real work'], { cwd: root, env }), 'wl new');
  must(runWl(['req', 'WP-1', 'An open requirement'], { cwd: root, env }), 'wl req');
  return { root, p: ledgerPaths(path.join(root, '.agent-ledger')) };
}

test('WP-8/R13: an unattended session\'s Write or Edit into the trusted ledger folder is denied, with the usual reason (the flag 0, and unset)', () => {
  const h = repoLedger();
  const plain = plainLedger();
  const guardLines = () => readMetrics(h.p).filter((m) => m.event === 'pre-tool-use');
  for (const [what, env] of UNATTENDED) {
    const before = fs.readFileSync(h.p.file);
    const n = guardLines().length;
    deny(pre(h.repo, env, 'Write', { file_path: path.join(h.p.dir, 'ledger.json'), content: '{}' }), h.p.dir, `${what}, Write`);
    deny(pre(h.repo, env, 'Edit', { file_path: path.join('.git', 'agent-ledger', 'chain.jsonl'), old_string: 'a', new_string: 'b' }), h.p.dir, `${what}, Edit by a relative path`);
    deny(pre(h.repo, env, 'NotebookEdit', { notebook_path: path.join(h.p.dir, 'x.ipynb'), new_source: '' }), h.p.dir, `${what}, NotebookEdit`);
    assert.deepEqual(guardLines().slice(n).map((m) => [m.result, m.session, m.tool]), [['deny', S, 'Write'], ['deny', S, 'Edit'], ['deny', S, 'NotebookEdit']], `${what}: each deny is recorded, as in an attended session`);
    assert.deepEqual(fs.readFileSync(h.p.file), before, `${what}: the guard itself never writes the ledger (no session record for a session wl doesn't capture)`);
    // outside git, where the host's headless run wrote on 2 Dec: the folder's own .agent-ledger
    deny(pre(plain.root, env, 'Write', { file_path: path.join(plain.p.dir, 'ledger.json'), content: '{}' }), plain.p.dir, `${what}, outside git`);
    deny(pre(plain.root, env, 'Write', { file_path: path.join(plain.p.dir, 'holds', 'new.json'), content: '{}' }), plain.p.dir, `${what}, outside git, a new file`);
  }
});

test('WP-8/R13: the guard does not wait on a force flag either: an unattended session with one set is denied in a ledger no test harness made', () => {
  // the force flags let a hook run only for a ledger under a harness marker (lib/hooks.js, attended());
  // the guard needs no such permission, so a flag left in the environment must not turn it off
  const real = plainLedger(unmarkedDir('wl-r32-real-'));
  for (const flag of ['WL_FORCE_ATTENDED', 'EVAL_WL_FORCE_ATTENDED']) {
    deny(pre(real.root, { ...BASE, [flag]: '1', CLAUDE_CODE_SESSION_ATTENDED: '0' }, 'Write', { file_path: real.p.file, content: '{}' }), real.p.dir, flag);
  }
});

test('WP-8/R13: a deny where no ledger has been made yet creates nothing: the folder still does not exist afterwards', () => {
  // a write there could plant files where a ledger is made later, so it is still denied; but the
  // deny's metric line must not be what creates the folder (attended or not)
  for (const [what, env] of [...UNATTENDED, ['attended', ATTENDED]]) {
    const repo = gitRepo('wl-r32-fresh-');
    const dir = path.join(fs.realpathSync(repo), '.git', 'agent-ledger');
    assert.equal(fs.existsSync(dir), false, 'no ledger yet');
    deny(pre(repo, env, 'Write', { file_path: path.join(dir, 'x'), content: 'planted' }), dir, `${what}, Write`);
    deny(pre(repo, env, 'Edit', { file_path: path.join('.git', 'agent-ledger', 'ledger.json'), old_string: 'a', new_string: 'b' }), dir, `${what}, Edit by a relative path`);
    assert.equal(fs.existsSync(dir), false, `${what}: the deny made the ledger folder`);
    // outside git: the folder's own .agent-ledger, not made yet
    const plain = tmpDir('wl-r32-fresh-plain-');
    const pdir = path.join(plain, '.agent-ledger');
    // denied as in a repository: the decision itself, not only that nothing was made (WP-13/R16)
    deny(pre(plain, env, 'Write', { file_path: path.join(pdir, 'x'), content: 'planted' }), pdir, `${what}, outside git, Write`);
    deny(pre(plain, env, 'Edit', { file_path: path.join('.agent-ledger', 'ledger.json'), old_string: 'a', new_string: 'b' }), pdir, `${what}, outside git, Edit by a relative path`);
    assert.equal(fs.existsSync(pdir), false, `${what}: outside git, the hook made the ledger folder`);
  }
});

test('WP-8/R13: an unattended Write anywhere else stays silent and leaves no metric line', () => {
  const h = repoLedger();
  const plain = plainLedger();
  fs.mkdirSync(path.join(h.repo, 'docs', 'agent-ledger'), { recursive: true });
  for (const [what, env] of UNATTENDED) {
    const before = [snapshot(h.p.dir), snapshot(plain.p.dir)];
    for (const [tool, input] of [
      ['Write', { file_path: path.join(h.repo, 'lib', 'new.js'), content: '' }],
      ['Edit', { file_path: path.join(h.repo, 'README.md'), old_string: 'a', new_string: 'b' }],
      ['Write', { file_path: path.join(h.repo, '.git', 'info', 'exclude'), content: '' }],
      ['Write', { file_path: path.join(h.repo, '.git', 'agent-ledger.md'), content: '' }], // a name that only starts like it
      ['Write', { file_path: path.join(h.repo, 'docs', 'agent-ledger', 'notes.md'), content: '' }], // past the fast path, and still no ledger
      ['NotebookEdit', { notebook_path: path.join(h.repo, 'a.ipynb'), new_source: '' }],
      ['Read', { file_path: h.p.file }],
      ['Bash', { command: `cat ${h.p.file}` }],
      ['Edit', {}],
    ]) assert.deepEqual(out3(pre(h.repo, env, tool, input)), SILENT, `${what}: ${tool} ${JSON.stringify(input)}`);
    assert.deepEqual(out3(pre(plain.root, env, 'Write', { file_path: path.join(plain.root, 'notes.md'), content: '' })), SILENT, `${what}: outside git`);
    assert.deepEqual(out3(runWl(['hook', 'pre-tool-use'], { cwd: h.repo, env, input: '[]' })), SILENT, `${what}: "[]"`);
    assert.deepEqual([snapshot(h.p.dir), snapshot(plain.p.dir)], before, `${what}: a call that is let through costs no write (no metric line, no error line)`);
    // input that is not JSON is let through as silently, but no longer unrecorded (WP-15/R10, F14):
    // each leaves one errors.log entry, and nothing else changes
    for (const bad of ['', 'not json']) {
      const log = (dir) => snapshot(dir)['errors.log'] ?? '';
      const had = log(h.p.dir);
      assert.deepEqual(out3(runWl(['hook', 'pre-tool-use'], { cwd: h.repo, env, input: bad })), SILENT, `${what}: ${JSON.stringify(bad)}`);
      const added = log(h.p.dir).slice(had.length);
      assert.equal((added.match(/\[hook pre-tool-use\]/g) ?? []).length, 1, `${what}: ${JSON.stringify(bad)} left ${JSON.stringify(added.slice(0, 200))} in errors.log`);
    }
    const [repoNow, plainNow] = [snapshot(h.p.dir), snapshot(plain.p.dir)];
    delete repoNow['errors.log'];
    const [repoWas, plainWas] = before.map((x) => ({ ...x }));
    delete repoWas['errors.log'];
    assert.deepEqual([repoNow, plainNow], [repoWas, plainWas], `${what}: input that is not JSON changed more than errors.log`);
  }
});

test('WP-8/R13: an unattended Write into a ledger wl does not trust stays silent, and nothing in it is touched', () => {
  // a ledger another account made (under its own registry), copied here: untrusted (tests/review15-trusted-ledger.test.js)
  const src = tmpDir('wl-r32-src-');
  must(runWl(['new', 'PLANTED-r32'], { cwd: src, env: { WL_STATE_DIR: tmpDir('wl-r32-other-state-'), CLAUDE_CODE_SESSION_ID: 'sess-r32-other-01' } }), 'wl new (the other account)');
  const at = tmpDir('wl-r32-planted-');
  const dir = path.join(at, '.agent-ledger');
  fs.cpSync(path.join(src, '.agent-ledger'), dir, { recursive: true });
  const before = snapshot(dir);
  for (const [what, env] of [...UNATTENDED, ['attended', ATTENDED]]) {
    assert.deepEqual(out3(pre(at, env, 'Write', { file_path: path.join(dir, 'ledger.json'), content: '{}' })), SILENT, what);
    assert.deepEqual(snapshot(dir), before, `${what}: nothing written in it`);
  }
});

test('WP-8/R13: every other hook still does nothing in an unattended session: no capture, no block, no note', () => {
  const { root, p } = plainLedger();
  const stop = { hook_event_name: 'Stop', stop_hook_active: false };
  assert.match(hook('stop', root, ATTENDED, stop).stdout, /"decision"\s*:\s*"block"/, 'attended: the open requirement holds the Stop');
  const events = [
    ['session-start', { hook_event_name: 'SessionStart', source: 'startup' }],
    ['prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'please also fix the unattended thing (r32)' }],
    ['stop', stop],
    ['subagent-stop', { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: 'a32', agent_type: 'general-purpose', last_assistant_message: '' }],
    ['stop-failure', { hook_event_name: 'StopFailure', error: 'rate_limit' }],
  ];
  for (const [what, env] of UNATTENDED) {
    const before = snapshot(p.dir);
    for (const [event, obj] of events) assert.deepEqual(out3(hook(event, root, env, obj)), SILENT, `${what}: ${event}`);
    assert.deepEqual(snapshot(p.dir), before, `${what}: nothing captured, nothing logged`);
    assert.doesNotMatch(fs.readFileSync(p.file, 'utf8'), /unattended thing \(r32\)/, `${what}: the prompt was not captured`);
  }
});

// The leak of 2 Dec 2026: with WL_TEST_TMP inside a checkout (npm run test:local), the folder "no test
// harness made" above sat beside the harness root, below no git ceiling, so wl found the checkout's own
// repository and `wl new` wrote "The real work" into its real ledger. tests/helpers.js now makes the temp
// base a ceiling too, and unmarkedDir refuses a folder from which wl would reach a ledger that isn't its own.
test('the leak: with the temp base inside a checkout, this file passes and that checkout\'s ledger gains nothing', { skip: !!process.env.WL_R32_INNER }, () => {
  const checkout = gitRepo('wl-r32-checkout-');
  const r = spawnSync(process.execPath, ['--test', '--test-timeout=60000', path.join(ROOT, 'tests', 'review32-guard-unattended.test.js')], {
    cwd: checkout, encoding: 'utf8', timeout: 120000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, WL_TEST_TMP: path.join(checkout, '.test-tmp'), WL_R32_INNER: '1' },
  });
  assert.equal(r.status, 0, `the file fails with its temp base inside a checkout:\n${r.stdout.slice(-3000)}${r.stderr}`);
  const dir = path.join(checkout, '.git', 'agent-ledger');
  const made = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.deepEqual(made, [], `a test wrote into the ledger of the checkout its temp base is in: ${fs.existsSync(path.join(dir, 'ledger.json')) ? fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8').slice(0, 600) : made.join(', ')}`);
});
