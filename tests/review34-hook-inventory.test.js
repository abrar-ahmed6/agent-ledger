// Tests first for WP-13/R7 (Codex round 17, two P2s, about what the notices know of wl's hooks).
//
// 1. The settings-change notice (WP-5/R10, lib/hooks.js WL_HOOKS) knows six hook events, and nine are
//    wired: PreToolUse, SubagentStop and StopFailure came later (WP-8/R2) and were never added. So a
//    settings change that removes only one of those gives wl_hooks.missing [] and wl status says nothing.
// 2. The eval-rerun notice (WP-5/R8, lib/evidence.js EVAL_WATCH) watches the rules, the hook wiring and
//    the skill, and not what the hooks do: a change to lib/hooks.js or to bin/wl-stop-guard, the Stop
//    hook's own command, leaves no "Evals:" line.
//
// The wired hooks are read from this repository's .claude/settings.json, so a tenth hook wired later
// fails here until the inventory knows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, git, gitRepo, hostTranscript, readJson, runWl, tmpDir } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';

const S1 = 'a34a34a3-1111-4aaa-8aaa-000000000734';
const NOTE = /^Hooks: .*$/m;
const WIRED = readJson(path.join(ROOT, 'tests', 'fixtures', 'project-settings.json')).hooks;
const EVENTS = Object.keys(WIRED);
const LATER = ['PreToolUse', 'SubagentStop', 'StopFailure'];

/** This repository's hook wiring, less `without`. */
const wired = (without = []) => ({ hooks: Object.fromEntries(Object.entries(WIRED).filter(([ev]) => !without.includes(ev))) });

/** A project whose .claude/settings.json holds wl's hooks as this repository wires them, and a HOME with no settings. */
function project(pid) {
  const repo = gitRepo('wl-r34-inv-');
  const home = tmpDir('wl-r34-inv-home-');
  const settings = path.join(repo, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  const save = (obj) => fs.writeFileSync(settings, JSON.stringify(obj, null, 2) + '\n');
  save(wired());
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid, HOME: home };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S1, transcript_path: hostTranscript(repo, S1), cwd: repo, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  /** Save the settings, tell wl as the host does, and give what it logged about wl's hooks. */
  const change = (obj) => {
    save(obj);
    const r = hook('config-change', { hook_event_name: 'ConfigChange', source: 'project_settings', file_path: settings });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], 'log only');
    return readMetrics(p).filter((m) => m.event === 'config-change').at(-1).wl_hooks;
  };
  const status = () => {
    const r = runWl(['status'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S1 } });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  return { change, status };
}

test('WP-13/R7 the fixture: nine hooks are wired, PreToolUse, SubagentStop and StopFailure among them', () => {
  assert.equal(EVENTS.length, 9, EVENTS.join(', '));
  for (const ev of LATER) assert.ok(EVENTS.includes(ev), ev);
  assert.deepEqual(Object.keys(readJson(path.join(ROOT, 'plugin', 'hooks', 'hooks.json')).hooks).sort(), [...EVENTS].sort(), 'the plugin wires the same nine');
});

test('WP-13/R7 a settings change that keeps all nine hooks: all nine are seen, none missing, no note', () => {
  const h = project('998741');
  const got = h.change({ ...wired(), permissions: { allow: ['Bash(ls)'] } });
  assert.deepEqual([...got.present].sort(), [...EVENTS].sort(), 'every wired hook is in the inventory');
  assert.deepEqual(got.missing, []);
  assert.doesNotMatch(h.status(), NOTE);
});

for (const ev of LATER) {
  test(`WP-13/R7 a settings change that removes only ${ev} is logged as missing it, and wl status says so once`, () => {
    const h = project(`99875${LATER.indexOf(ev)}`);
    const got = h.change(wired([ev]));
    assert.deepEqual(got.missing, [ev], JSON.stringify(got));
    assert.ok(!got.present.includes(ev));
    const st = h.status();
    assert.match(st, new RegExp(`^Hooks: .*\\b${ev}\\b`, 'm'), st);
    assert.doesNotMatch(h.status(), NOTE, 'said once');
  });
}

test('WP-13/R7 Stop and StopFailure are told apart: removing one does not report the other', () => {
  const h = project('998761');
  assert.deepEqual(h.change(wired(['Stop'])).missing, ['Stop']);
  const got = h.change(wired(['StopFailure', 'SubagentStop']));
  assert.deepEqual([...got.missing].sort(), ['StopFailure', 'SubagentStop'], JSON.stringify(got));
  assert.ok(got.present.includes('Stop'), 'the guard is still wired');
});

// ---------- the eval-rerun notice ----------

const EVALS = /^Evals:/m;
function write(repo, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
}
const commitAll = (repo, msg = 'change') => { git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', msg); };
/** A repository like agent-ledger: the rules, the hook wiring, the hooks' code, the skill and one recorded eval run, committed. */
function evalRepo() {
  const repo = gitRepo('wl-r34-evals-');
  write(repo, {
    'rules/engineering.md': '# Engineering rules\n',
    '.claude/settings.json': '{}\n',
    'plugin/hooks/hooks.json': '{}\n',
    'skills/work-ledger/SKILL.md': '# Work ledger\n',
    'docs/evals/multiturn-1.json': '{"kind":"wl-multiturn-ab"}\n',
    'lib/hooks.js': '// hooks 1\n',
    'lib/render.js': '// render 1\n',
    'bin/wl-stop-guard': '#!/usr/bin/env node\n// guard 1\n',
  });
  commitAll(repo, 'base, with an eval run');
  return repo;
}
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998771' };
const statusJson = (repo) => {
  const r = runWl(['status', '--json'], { cwd: repo, env: ENV });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const statusText = (repo) => runWl(['status'], { cwd: repo, env: ENV }).stdout;

test('WP-13/R7 a change to lib/hooks.js after the last recorded eval run gets the eval-rerun notice', () => {
  const repo = evalRepo();
  assert.equal(statusJson(repo).evals_stale, null, 'nothing changed since the eval run');
  write(repo, { 'lib/hooks.js': '// hooks 2: the Stop handler answers differently\n' });
  commitAll(repo, 'hooks');
  assert.deepEqual(statusJson(repo).evals_stale?.files, ['lib/hooks.js']);
  const line = statusText(repo).split('\n').find((l) => EVALS.test(l));
  assert.ok(line?.includes('lib/hooks.js') && line.includes('scripts/e2e-multiturn.mjs'), `an "Evals:" line naming the file and the evals to re-run: ${line}`);
});

test('WP-13/R7 a change to bin/wl-stop-guard gets it too, uncommitted or committed; other code still does not', () => {
  const repo = evalRepo();
  write(repo, { 'lib/render.js': '// render 2\n' });
  commitAll(repo, 'render');
  assert.equal(statusJson(repo).evals_stale, null, 'lib/render.js is not what the evals measure');
  write(repo, { 'bin/wl-stop-guard': '#!/usr/bin/env node\n// guard 2\n' });
  assert.deepEqual(statusJson(repo).evals_stale?.files, ['bin/wl-stop-guard'], 'not committed yet');
  commitAll(repo, 'guard');
  assert.deepEqual(statusJson(repo).evals_stale?.files, ['bin/wl-stop-guard']);
  // a newer eval run, recorded on the code as it is, clears the note
  write(repo, { 'docs/evals/multiturn-2.json': '{"kind":"wl-multiturn-ab"}\n' });
  commitAll(repo, 'eval re-run');
  assert.equal(statusJson(repo).evals_stale, null);
});
