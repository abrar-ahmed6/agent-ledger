// The PreToolUse guard also refuses Claude's own Edit, Write and NotebookEdit on the paths that run
// later outside any sandbox: .git/hooks/, .git/config and config.worktree, .claude/hooks/,
// .claude/settings.json and settings.local.json (also in CLAUDE_CONFIG_DIR), .vscode/settings.json,
// tasks.json, launch.json and extensions.json, node_modules/.bin/ (lib/hooks.js, persistencePath).
// The path as written and the one with links followed are both matched; a link's real target is not
// itself protected. Narrow on purpose: other files, test files included, are not refused
// (docs/research/filtered-2026-11.md:66). It needs no ledger, writes nothing, fails open like the
// ledger-folder guard, and WL_ALLOW_PERSISTENCE_EDITS=1 turns it off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl } from './helpers.js';

const S = 'c33c33c3-3333-4ccc-8ccc-000000000133';
const BASE = { WL_CMD: 'wl', CLAUDE_PID: '998133' };
const pre = (cwd, env, tool, input) => runWl(['hook', 'pre-tool-use'], { cwd, env, input: JSON.stringify({ session_id: S, cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'toolu_33' }) });
const denied = (r, rule) => {
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(o.permissionDecision, 'deny');
  assert.ok(o.permissionDecisionReason.includes(`(${rule})`), o.permissionDecisionReason);
  assert.match(o.permissionDecisionReason, /WL_ALLOW_PERSISTENCE_EDITS=1/, 'says how the owner allows it');
};

test('persistence paths: Edit, Write and NotebookEdit are denied, naming the path and how the owner allows it, attended or not, with no ledger made', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-'));
  const cases = [
    ['Write', '.git/hooks/pre-commit', '.git/hooks/'],
    ['Edit', '.git/hooks/sub/x', '.git/hooks/'],
    ['Write', '.claude/settings.json', '.claude/settings.json'],
    ['Edit', '.claude/settings.local.json', '.claude/settings.local.json'],
    ['Write', '.vscode/settings.json', '.vscode/settings.json'],
    ['Write', '.vscode/tasks.json', '.vscode/tasks.json'],
    ['Write', '.vscode/launch.json', '.vscode/launch.json'],
    ['Write', '.vscode/extensions.json', '.vscode/extensions.json'],
    ['Edit', '.git/config', '.git/config'],
    ['Write', '.git/worktrees/wt/config.worktree', 'config.worktree'],
    ['Write', '.claude/hooks/guard.sh', '.claude/hooks/'],
    ['Write', 'node_modules/.bin/eslint', 'node_modules/.bin/'],
    ['Write', 'packages/a/node_modules/.bin/tsc', 'node_modules/.bin/'],
    ['Write', 'sub/.claude/settings.json', '.claude/settings.json'],
    ['Write', '.GIT/Hooks/post-merge', '.git/hooks/'], // the disk ignores case
  ];
  for (const env of [{ ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' }, { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '0' }, { ...BASE }]) {
    for (const [tool, rel, rule] of cases) {
      const r = pre(repo, env, tool, { file_path: path.join(repo, rel), content: 'x', old_string: 'a', new_string: 'b' });
      denied(r, rule);
      assert.ok(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason.includes(path.join(repo, rel)), 'names the path');
    }
    denied(pre(repo, env, 'Write', { file_path: '.vscode/tasks.json', content: '{}' }), '.vscode/tasks.json'); // relative to cwd
    denied(pre(repo, env, 'NotebookEdit', { notebook_path: path.join(repo, '.vscode', 'settings.json'), new_source: '' }), '.vscode/settings.json');
  }
  assert.equal(fs.existsSync(path.join(repo, '.git', 'agent-ledger')), false, 'a deny made no ledger');
});

test('persistence paths: everything else is let through silently (narrow: tests, other settings, similar names, reads, Bash), and WL_ALLOW_PERSISTENCE_EDITS=1 turns the deny off', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-ok-'));
  const env = { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' };
  for (const [tool, rel] of [
    ['Write', 'tests/foo.test.js'], ['Edit', 'src/a.js'], ['Write', '.git/info/exclude'], ['Write', 'sub/config'], ['Write', '.git/hooks.md'],
    ['Write', '.claude/rules/x.md'], ['Write', '.claude/settings.json.bak'], ['Write', 'settings.json'],
    ['Write', '.vscode/snippets.code-snippets'], ['Write', 'node_modules/pkg/index.js'], ['Write', 'bin/.bin'], ['Write', 'docs/hooks/x.md'],
  ]) {
    const r = pre(repo, env, tool, { file_path: path.join(repo, rel), content: 'x' });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], `${tool} ${rel}`);
  }
  for (const [tool, input] of [['Read', { file_path: path.join(repo, '.claude/settings.json') }], ['Bash', { command: 'echo x > .git/hooks/pre-commit' }]]) {
    const r = pre(repo, env, tool, input);
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], `${tool}: no rule on reads or commands`);
  }
  const r = pre(repo, { ...env, WL_ALLOW_PERSISTENCE_EDITS: '1' }, 'Write', { file_path: path.join(repo, '.git', 'hooks', 'pre-commit'), content: 'x' });
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], 'allowed by the owner');
});

test('persistence paths: fails open: input that can not be read as a call is let through, as for the ledger guard', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-open-'));
  for (const bad of ['', 'not json', '[]', '{"tool_name":"Write","tool_input":{"file_path":42}}']) {
    const r = runWl(['hook', 'pre-tool-use'], { cwd: repo, env: { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' }, input: bad });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], JSON.stringify(bad));
  }
});

test('persistence paths: a link does not hide the path: the path as written is matched as well as the real one', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-link-'));
  const env = { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' };
  // the usual npm layout: node_modules/.bin/tsc is a link to a real file elsewhere
  fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules', 'typescript', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '#!/bin/sh\n');
  fs.symlinkSync('../typescript/bin/tsc', path.join(repo, 'node_modules', '.bin', 'tsc'));
  denied(pre(repo, env, 'Write', { file_path: path.join(repo, 'node_modules', '.bin', 'tsc'), content: 'x' }), 'node_modules/.bin/');
  // the real file itself is not a persistence path
  const real = pre(repo, env, 'Write', { file_path: path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), content: 'x' });
  assert.deepEqual([real.code, real.stdout, real.stderr], [0, '', '']);
  // a settings file, and a whole folder, linked into dotfiles
  const dots = fs.realpathSync(fs.mkdtempSync(path.join(repo, 'dots-')));
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(dots, 'claude-settings'), '{}');
  fs.symlinkSync(path.join(dots, 'claude-settings'), path.join(repo, '.claude', 'settings.json'));
  denied(pre(repo, env, 'Edit', { file_path: path.join(repo, '.claude', 'settings.json'), old_string: 'a', new_string: 'b' }), '.claude/settings.json');
  fs.symlinkSync(dots, path.join(repo, '.vscode'));
  denied(pre(repo, env, 'Write', { file_path: path.join(repo, '.vscode', 'tasks.json'), content: '{}' }), '.vscode/tasks.json');
});

test('persistence paths: the custom-ledger variables (tests, evals) do not switch the deny off', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-env-'));
  for (const v of ['WL_LEDGER_DIR', 'EVAL_WL_LEDGER_DIR']) {
    const env = { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1', [v]: path.join(repo, 'elsewhere') };
    denied(pre(repo, env, 'Write', { file_path: path.join(repo, '.vscode', 'tasks.json'), content: '{}' }), '.vscode/tasks.json');
    const ok = pre(repo, env, 'Write', { file_path: path.join(repo, 'src', 'a.js'), content: 'x' });
    assert.deepEqual([ok.code, ok.stdout, ok.stderr], [0, '', ''], v);
  }
});

test('persistence paths: a CLAUDE_CONFIG_DIR not named .claude has its settings protected too', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-cfg-'));
  const cfg = fs.realpathSync(fs.mkdtempSync(path.join(repo, 'cfg-')));
  const env = { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_CONFIG_DIR: cfg };
  denied(pre(repo, env, 'Edit', { file_path: path.join(cfg, 'settings.json'), old_string: 'a', new_string: 'b' }), 'settings.json in CLAUDE_CONFIG_DIR');
  const other = pre(repo, env, 'Write', { file_path: path.join(cfg, 'notes.md'), content: 'x' });
  assert.deepEqual([other.code, other.stdout, other.stderr], [0, '', ''], 'only the settings files');
  const elsewhere = pre(repo, { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' }, 'Write', { file_path: path.join(cfg, 'settings.json'), content: '{}' });
  assert.deepEqual([elsewhere.code, elsewhere.stdout, elsewhere.stderr], [0, '', ''], 'without the variable it is just a file');
});

test('persistence paths: the real target of a .bin link is not protected (the guard stops planting or replacing entries, not edits to package files)', () => {
  const repo = fs.realpathSync(gitRepo('wl-r33-target-'));
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  const r = pre(repo, { ...BASE, CLAUDE_CODE_SESSION_ATTENDED: '1' }, 'Write', { file_path: path.join(repo, 'node_modules', 'pkg', 'cli.js'), content: 'x' });
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
});
