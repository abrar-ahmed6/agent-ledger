import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, readJson, tmpDir } from './helpers.js';

test('rules/engineering.md: at most 80 lines, the 8 design headings in order', () => {
  const text = fs.readFileSync(path.join(ROOT, 'rules', 'engineering.md'), 'utf8');
  const lines = text.trimEnd().split('\n');
  assert.ok(lines.length <= 80, `${lines.length} lines`);
  const heads = lines.filter((l) => l.startsWith('## ')).map((l) => l.replace(/^## \d+\. /, ''));
  assert.deepEqual(heads, [
    'Ownership and completion', 'Evidence and honesty', 'Investigation and root cause', 'Working with the owner',
    'Passes, scaled', 'Agents, worktrees and safety', 'State and recovery', 'The end-of-work report',
  ]);
  assert.doesNotMatch(text, /Simulator|SwiftUI/, 'no project specifics');
});

test('skills/work-ledger/SKILL.md: front matter with a description under 200 characters', () => {
  const text = fs.readFileSync(path.join(ROOT, 'skills', 'work-ledger', 'SKILL.md'), 'utf8');
  const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fm, 'front matter');
  assert.match(fm[1], /^name: work-ledger$/m);
  const desc = fm[1].match(/^description: (.+)$/m)[1];
  assert.ok(desc.length < 200, `${desc.length} chars`);
  for (const w of ['wl sort', 'wl verify', '--run', 'wl wait', 'wl block', 'wl close', 'waiting', 'verified']) assert.ok(text.includes(w), w);
});

test('plugin/: manifest and hooks; the sync script makes a self-contained copy that runs', () => {
  const manifest = readJson(path.join(ROOT, 'plugin', '.claude-plugin', 'plugin.json'));
  assert.equal(manifest.name, 'agent-ledger');
  const hooks = readJson(path.join(ROOT, 'plugin', 'hooks', 'hooks.json')).hooks;
  for (const [ev, sub] of [['SessionStart', 'session-start'], ['UserPromptSubmit', 'prompt'], ['PostToolUse', 'answer'], ['InstructionsLoaded', 'instructions'], ['ConfigChange', 'config-change']]) {
    assert.equal(hooks[ev][0].hooks[0].command, `"\${CLAUDE_PLUGIN_ROOT}/bin/wl" hook ${sub}`, ev);
  }
  // the Stop hook runs the guard beside bin/wl (WP-3/R2)
  assert.equal(hooks.Stop[0].hooks[0].command, '"${CLAUDE_PLUGIN_ROOT}/bin/wl-stop-guard"');
  assert.equal(hooks.PostToolUse[0].matcher, 'AskUserQuestion');
  assert.doesNotMatch(JSON.stringify(hooks), /WL_FORCE_ATTENDED/, 'the plugin never forces attendance itself');
  // the committed plugin/ copied elsewhere on its own (the sync takes no target since WP-5/R47, the owner's
  // A-115): it holds everything it runs
  const out = path.join(tmpDir('wl-plugin-'), 'plugin');
  fs.cpSync(path.join(ROOT, 'plugin'), out, { recursive: true });
  for (const f of ['bin/wl', 'lib/cli.js', 'lib/gate.js', 'package.json', 'skills/work-ledger/SKILL.md', '.claude-plugin/plugin.json', 'hooks/hooks.json']) {
    assert.ok(fs.existsSync(path.join(out, f)), f);
  }
  const help = spawnSync(path.join(out, 'bin', 'wl'), ['help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /the work ledger/);
  const mk = readJson(path.join(ROOT, '.claude-plugin', 'marketplace.json'));
  assert.equal(mk.plugins[0].source, './plugin');
});
