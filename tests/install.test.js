import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir, gitRepo, ROOT, readJson } from './helpers.js';

const REAL_HOME = os.homedir();
const realState = () => ({
  wl: fs.existsSync(path.join(REAL_HOME, '.local', 'bin', 'wl')),
  claudeMd: fs.existsSync(path.join(REAL_HOME, '.claude', 'CLAUDE.md')),
  backups: fs.existsSync(path.join(REAL_HOME, '.claude', 'backups')) ? fs.readdirSync(path.join(REAL_HOME, '.claude', 'backups')).filter((n) => n.startsWith('agent-ledger-')).length : 0,
});
const before = realState();

function install(home, ...args) {
  const r = spawnSync('bash', [path.join(ROOT, 'install.sh'), ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, WL_INSTALL_SKIP_CLAUDE: '1' },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}
const date = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// the Stop hook's command is the guard beside bin/wl (WP-3/R2); the others run bin/wl itself
const ours = (cmd) => cmd.includes(`${ROOT}/bin/wl" hook `) || cmd === `"${ROOT}/bin/wl-stop-guard"`;

test('install.sh --project merges hooks into settings.local.json, backs up, links wl, and is idempotent', () => {
  const home = tmpDir('wl-home-');
  const proj = gitRepo();
  fs.mkdirSync(path.join(proj, '.claude'));
  const existing = {
    permissions: { allow: ['Bash(npm test)'] },
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node scripts/review-pull.mjs', timeout: 5 }] }] },
  };
  fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify(existing, null, 2));
  const r = install(home, '--project', proj);
  assert.equal(r.code, 0, r.out);
  const s = readJson(path.join(proj, '.claude', 'settings.local.json'));
  assert.deepEqual(s.permissions, existing.permissions);
  assert.equal(s.hooks.UserPromptSubmit.length, 2);
  assert.equal(s.hooks.UserPromptSubmit[0].hooks[0].command, 'node scripts/review-pull.mjs');
  const cmd = (ev) => s.hooks[ev].flatMap((g) => g.hooks).find((h) => ours(h.command));
  assert.equal(cmd('SessionStart').command, `"${ROOT}/bin/wl" hook session-start`);
  assert.equal(cmd('UserPromptSubmit').command, `"${ROOT}/bin/wl" hook prompt`);
  assert.equal(cmd('Stop').command, `"${ROOT}/bin/wl-stop-guard"`);
  assert.equal(cmd('Stop').timeout, 30);
  // the log-only hooks (WP-4/R9, WP-5/R10)
  assert.equal(cmd('InstructionsLoaded').command, `"${ROOT}/bin/wl" hook instructions`);
  assert.equal(cmd('ConfigChange').command, `"${ROOT}/bin/wl" hook config-change`);
  assert.equal(s.hooks.PostToolUse.find((g) => g.hooks.some((h) => ours(h.command))).matcher, 'AskUserQuestion');
  const link = path.join(home, '.local', 'bin', 'wl');
  assert.equal(fs.readlinkSync(link), path.join(ROOT, 'bin', 'wl'));
  const backup = path.join(home, '.claude', 'backups', `agent-ledger-${date()}`);
  assert.ok(fs.existsSync(backup), r.out);
  const manifest = fs.readFileSync(path.join(backup, 'manifest.txt'), 'utf8');
  assert.match(manifest, /settings\.local\.json/);
  // idempotent
  assert.equal(install(home, '--project', proj).code, 0);
  const s2 = readJson(path.join(proj, '.claude', 'settings.local.json'));
  assert.deepEqual(s2, s);
  // uninstall removes only ours
  const u = install(home, '--uninstall', '--project', proj);
  assert.equal(u.code, 0, u.out);
  const s3 = readJson(path.join(proj, '.claude', 'settings.local.json'));
  assert.deepEqual(s3.hooks, existing.hooks);
  assert.deepEqual(s3.permissions, existing.permissions);
  assert.equal(fs.existsSync(link), false);
});

test('install.sh --user links the rules for Claude and Codex with backups; --uninstall restores them', () => {
  const home = tmpDir('wl-home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# my old global rules\n');
  const r = install(home, '--user');
  assert.equal(r.code, 0, r.out);
  const rules = path.join(ROOT, 'rules', 'engineering.md');
  assert.equal(fs.readlinkSync(path.join(home, '.claude', 'CLAUDE.md')), rules);
  assert.equal(fs.readlinkSync(path.join(home, '.codex', 'AGENTS.md')), rules);
  assert.equal(fs.readlinkSync(path.join(home, '.local', 'bin', 'wl')), path.join(ROOT, 'bin', 'wl'));
  assert.match(r.out, /plugin: skipped \(WL_INSTALL_SKIP_CLAUDE=1\)/);
  const backup = path.join(home, '.claude', 'backups', `agent-ledger-${date()}`);
  assert.equal(fs.readFileSync(path.join(backup, 'home', '.claude', 'CLAUDE.md'), 'utf8'), '# my old global rules\n');
  assert.equal(install(home, '--user').code, 0, 'idempotent');
  const u = install(home, '--uninstall', '--user');
  assert.equal(u.code, 0, u.out);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# my old global rules\n');
  assert.equal(fs.existsSync(path.join(home, '.codex', 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(home, '.local', 'bin', 'wl')), false);
});

test('install.sh keeps every version it replaces the same day, and restores the newest', () => {
  const home = tmpDir('wl-home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const md = path.join(home, '.claude', 'CLAUDE.md');
  fs.writeFileSync(md, '# version one\n');
  assert.equal(install(home, '--user').code, 0);
  fs.rmSync(md);
  fs.writeFileSync(md, '# version two, written by hand after the install\n');
  const again = install(home, '--user');
  assert.equal(again.code, 0, again.out);
  assert.equal(fs.readlinkSync(md), path.join(ROOT, 'rules', 'engineering.md'));
  const dir = path.join(home, '.claude', 'backups', `agent-ledger-${date()}`, 'home', '.claude');
  const kept = fs.readdirSync(dir).filter((f) => f.startsWith('CLAUDE.md')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).sort();
  assert.deepEqual(kept, ['# version one\n', '# version two, written by hand after the install\n']);
  assert.equal(install(home, '--uninstall', '--user').code, 0);
  assert.equal(fs.readFileSync(md, 'utf8'), '# version two, written by hand after the install\n');
});

test('a symlinked settings.local.json stays a symlink', () => {
  const home = tmpDir('wl-home-');
  const proj = gitRepo();
  const real = path.join(home, 'shared-settings.json');
  fs.writeFileSync(real, JSON.stringify({ env: { A: '1' } }));
  fs.mkdirSync(path.join(proj, '.claude'));
  fs.symlinkSync(real, path.join(proj, '.claude', 'settings.local.json'));
  assert.equal(install(home, '--project', proj).code, 0);
  assert.ok(fs.lstatSync(path.join(proj, '.claude', 'settings.local.json')).isSymbolicLink());
  const s = readJson(real);
  assert.equal(s.env.A, '1');
  assert.ok(s.hooks.Stop);
});

test('install.sh refuses bad arguments', () => {
  const home = tmpDir('wl-home-');
  assert.notEqual(install(home).code, 0);
  assert.notEqual(install(home, '--project', path.join(home, 'missing')).code, 0);
});

test('the real HOME was never touched by these tests', () => {
  assert.deepEqual(realState(), before);
});
