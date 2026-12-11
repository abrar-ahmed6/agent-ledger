// Tests first for WP-5/R10: a ConfigChange log. Claude Code fires ConfigChange when a settings file, a
// managed policy file or a skill file changes during a session. What the hooks reference says
// (https://code.claude.com/docs/en/hooks#configchange, read 2 Dec 2026): besides the common fields
// (session_id, transcript_path, cwd, hook_event_name) the input carries `source` (user_settings,
// project_settings, local_settings, policy_settings or skills) and, optionally, `file_path`, the file
// that changed. Exit code 2 or a JSON `decision: "block"` keeps the change from applying to the
// running session; the host discards systemMessage and continue, and shows no message either way.
// So `wl hook config-change` is log only: exit 0, nothing printed, the ledger never written; one line
// in metrics.jsonl, {at, event: 'config-change', session, source, file_path, wl_hooks?}. For a
// settings file, wl_hooks says which of wl's hook commands are still there after the change; wl
// status says so, once, when a change in this session left them removed or switched off.
// Each test fails on the code before the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, gitRepo, hostTranscript, readJson, runWl, tmpDir } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';

const S1 = 'a28a28a2-1111-4aaa-8aaa-000000000128';
const S2 = 'b28b28b2-2222-4bbb-8bbb-000000000128';
const PID = '998128';
const NOTE = /^Hooks: /m;
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'InstructionsLoaded', 'ConfigChange', 'SubagentStop', 'PreToolUse', 'StopFailure'];

/** A settings file's content with wl's nine hooks (WP-13/R7: it held six, and the inventory knew no more) as this repository's .claude/settings.json wires them, less `without`. */
function wired({ without = [], extra = {} } = {}) {
  const cmd = (c, timeout = 10) => [{ hooks: [{ type: 'command', command: `"$CLAUDE_PROJECT_DIR"/bin/${c}`, timeout }] }];
  const hooks = {
    SessionStart: cmd('wl hook session-start'),
    UserPromptSubmit: cmd('wl hook prompt'),
    PostToolUse: [{ matcher: 'AskUserQuestion', ...cmd('wl hook answer')[0] }],
    Stop: cmd('wl-stop-guard', 30),
    InstructionsLoaded: cmd('wl hook instructions'),
    ConfigChange: cmd('wl hook config-change'),
    SubagentStop: cmd('wl hook subagent-stop'),
    PreToolUse: [{ matcher: 'Edit|Write|NotebookEdit', ...cmd('wl hook pre-tool-use')[0] }],
    StopFailure: cmd('wl hook stop-failure'),
  };
  for (const ev of without) delete hooks[ev];
  return { ...extra, hooks };
}

/** A project whose .claude/settings.json holds wl's hooks, a HOME of its own (no user settings), and helpers. */
function project() {
  const repo = gitRepo('wl-r10cc-');
  const home = tmpDir('wl-r10cc-home-');
  const settings = path.join(repo, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  const save = (obj, file = settings) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  save(wired());
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: PID, HOME: home };
  const hook = (event, obj, { session = S1, extra = {} } = {}) => runWl(['hook', event], {
    cwd: repo,
    env: { ...env, ...extra },
    input: typeof obj === 'string' ? obj : JSON.stringify({ session_id: session, transcript_path: hostTranscript(repo, session), cwd: repo, ...obj }),
  });
  /** What Claude Code sends when `file` changes during `session`. */
  const changed = (file = settings, { source = 'project_settings', session = S1, extra = {} } = {}) => hook('config-change', {
    hook_event_name: 'ConfigChange', source, ...(file ? { file_path: file } : {}),
  }, { session, extra });
  const start = (session = S1) => assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, { session }).code, 0);
  const status = (session = S1) => {
    const r = runWl(['status'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const records = () => readMetrics(p).filter((m) => m.event === 'config-change');
  return { repo, home, settings, save, p, hook, changed, start, status, records };
}

test('WP-5/R10 hook: a settings change is appended to metrics.jsonl with its time, session, source and file; it prints nothing, exits 0 and never writes the ledger', () => {
  const h = project();
  h.start();
  const ledger = fs.readFileSync(h.p.file);
  const t0 = Date.now();
  h.save(wired({ extra: { permissions: { allow: ['Bash(npm test)'] } } }));
  const r = h.changed();
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], 'log only: no decision, no message');
  // a skill file: logged, with nothing said about hooks; and a change the host names no file for
  const skill = path.join(h.repo, '.claude', 'skills', 'x', 'SKILL.md');
  const r2 = h.changed(skill, { source: 'skills', session: S2 });
  assert.deepEqual([r2.code, r2.stdout, r2.stderr], [0, '', '']);
  const r3 = h.changed(null, { source: 'policy_settings' });
  assert.deepEqual([r3.code, r3.stdout, r3.stderr], [0, '', '']);
  const got = h.records();
  assert.equal(got.length, 3, JSON.stringify(got));
  assert.deepEqual(got.map((m) => ({ session: m.session, source: m.source, file_path: m.file_path ?? null })), [
    { session: S1, source: 'project_settings', file_path: h.settings },
    { session: S2, source: 'skills', file_path: skill },
    { session: S1, source: 'policy_settings', file_path: null },
  ]);
  for (const m of got) {
    assert.equal(m.result, 'logged');
    assert.ok(Date.parse(m.at) >= t0 - 1000 && Date.parse(m.at) <= Date.now() + 1000, m.at);
  }
  assert.deepEqual(got[0].wl_hooks, { present: EVENTS, missing: [], off: false }, 'the settings file still holds wl\'s nine hooks');
  assert.equal(got[1].wl_hooks, undefined, 'a skill file holds no hooks: nothing noted');
  assert.equal(got[2].wl_hooks, undefined);
  assert.deepEqual(fs.readFileSync(h.p.file), ledger, 'the ledger was written');
  // input it can't use: still exit 0 and nothing printed (a block would keep the owner's change from applying)
  for (const bad of ['', 'not json', '[]']) {
    const x = h.hook('config-change', bad);
    assert.deepEqual([x.code, x.stdout, x.stderr], [0, '', ''], JSON.stringify(bad));
  }
  assert.doesNotMatch(JSON.stringify(h.records()), /"decision"/);
  assert.match(runWl(['stats'], { cwd: h.repo, env: { WL_CMD: 'wl', HOME: h.home } }).stdout, /config-change p50 \d+ p95 \d+ \(n=\d+\)/);
});

test('WP-5/R10 status: a settings change that removes wl\'s Stop hook is noted by wl status, once, in the session it happened in', () => {
  const h = project();
  h.start(S1);
  h.start(S2);
  assert.doesNotMatch(h.status(), NOTE, 'no change yet');
  h.save(wired({ without: ['Stop'] }));
  const r = h.changed();
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], 'the hook itself says nothing');
  assert.deepEqual(h.records().at(-1).wl_hooks.missing, ['Stop']);
  assert.doesNotMatch(h.status(S2), NOTE, 'another session: not its change');
  const st = h.status();
  assert.match(st, /^Hooks: .*\bStop\b/m, st);
  assert.ok(st.includes(path.join('.claude', 'settings.json')), `the note names the file: ${st}`);
  assert.equal((st.match(/^Hooks: /gm) ?? []).length, 1, st);
  assert.doesNotMatch(h.status(), NOTE, 'said once');
  // every wl hook taken out of the file, and hooks switched off: each is its own change, noted once
  h.save({ permissions: {} });
  h.changed();
  assert.deepEqual(h.records().at(-1).wl_hooks, { present: [], missing: EVENTS, off: false });
  assert.match(h.status(), /^Hooks: .*\bremoved\b/m);
  assert.doesNotMatch(h.status(), NOTE);
  h.save(wired({ extra: { disableAllHooks: true } }));
  h.changed();
  assert.match(h.status(), /^Hooks: .*disableAllHooks/m);
  assert.doesNotMatch(h.status(), NOTE);
  // put back: the last change left them in place, so nothing more is said
  h.save(wired());
  h.changed();
  assert.doesNotMatch(h.status(), NOTE);
});

test('WP-5/R10 status: a change that keeps wl\'s hooks adds no note, nor does one to a file they never lived in', () => {
  const h = project();
  h.start();
  h.save(wired({ extra: { permissions: { allow: ['Bash(ls)'] }, env: { A: '1' } } }));
  h.changed();
  assert.deepEqual(h.records().at(-1).wl_hooks, { present: EVENTS, missing: [], off: false });
  assert.doesNotMatch(h.status(), NOTE);
  // the user's settings change and hold none of wl's hooks: they are still in the project's file
  const user = path.join(h.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(user), { recursive: true });
  h.save({ model: 'opus' }, user);
  h.changed(user, { source: 'user_settings' });
  assert.deepEqual(h.records().at(-1).wl_hooks, { present: [], missing: [], off: false });
  assert.doesNotMatch(h.status(), NOTE);
  // hooks that come from the plugin (the host exports CLAUDE_PLUGIN_ROOT to a plugin's hooks) live in no settings file
  h.save({ permissions: {} });
  h.changed(h.settings, { extra: { CLAUDE_PLUGIN_ROOT: path.join(ROOT, 'plugin') } });
  assert.deepEqual(h.records().at(-1).wl_hooks.missing, []);
  assert.doesNotMatch(h.status(), NOTE);
});

test('WP-5/R10 wiring: ConfigChange runs wl hook config-change wherever the other hooks are wired', () => {
  assert.deepEqual(readJson(path.join(ROOT, 'tests', 'fixtures', 'project-settings.json')).hooks.ConfigChange,
    [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/bin/wl hook config-change', timeout: 10 }] }]);
  assert.deepEqual(readJson(path.join(ROOT, 'plugin', 'hooks', 'hooks.json')).hooks.ConfigChange,
    [{ hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/bin/wl" hook config-change', timeout: 10 }] }]);
  // another project: install.sh --project merges it with the others, once, and --uninstall takes it out
  const home = tmpDir('wl-r10cc-home-');
  const proj = gitRepo('wl-r10cc-proj-');
  const install = (...args) => spawnSync('bash', [path.join(ROOT, 'install.sh'), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, WL_INSTALL_SKIP_CLAUDE: '1' },
  });
  let r = install('--project', proj);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const file = path.join(proj, '.claude', 'settings.local.json');
  const want = [{ hooks: [{ type: 'command', command: `"${path.join(ROOT, 'bin', 'wl')}" hook config-change`, timeout: 10 }] }];
  assert.deepEqual(readJson(file).hooks.ConfigChange, want);
  assert.deepEqual(Object.keys(readJson(file).hooks).sort(), [...EVENTS].sort()); // the nine the installer wires are the nine the ConfigChange hook watches (WP-13/R7)
  r = install('--project', proj);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readJson(file).hooks.ConfigChange, want, 'idempotent');
  r = install('--uninstall', '--project', proj);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readJson(file).hooks, undefined, 'every wl hook removed, this one too');
  // wl help names it
  assert.match(runWl(['help'], { cwd: proj, env: { WL_CMD: 'wl' } }).stdout, /wl hook [^\n]*\bconfig-change\b/);
});
