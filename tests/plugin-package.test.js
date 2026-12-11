// Tests for WP-5/R4 (A-11, from the publishing research). An install from GitHub gets only the
// files git publishes. Claude Code copies the plugin's directory (marketplace.json's source) into
// its cache and runs the hooks from there. plugin/bin, lib, skills and package.json were gitignored,
// built locally by scripts/sync-plugin.mjs. So such an install got hooks that call a bin/wl that
// isn't there. The copies are committed now. `sync-plugin.mjs --check` fails when they drift from
// bin/, lib/, skills/ and package.json, so a change to the sources can't ship a stale plugin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HARNESS, ROOT, TEST_TMP, gitRepo, hostTranscript, readJson, tmpDir } from './helpers.js';

const SYNC = path.join(ROOT, 'scripts', 'sync-plugin.mjs');
const SESSION = '55555555-eeee-4eee-8eee-000000000005';

/**
 * The files a commit of everything not ignored would publish under `dir`: tracked files still on
 * disk and untracked ones git doesn't ignore, read from disk, each with the mode git would record
 * for it (755 when executable, else 644). Bytes and modes come from the same files (Codex round
 * 16b, WP-5/R21). Under wl verify the checkout is the snapshot, so this is exactly the snapshot.
 */
function published(dir) {
  const ls = (...args) => {
    const r = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', ...args, '--', dir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\0').filter(Boolean);
  };
  const files = new Map();
  for (const file of [...ls('--cached'), ...ls('--others', '--exclude-standard')]) {
    let st;
    try { st = fs.lstatSync(path.join(ROOT, file)); } catch { continue; } // deleted on disk: not published
    assert.ok(st.isFile(), `${file} is a regular file (the plugin holds no links)`);
    files.set(file, st.mode & 0o111 ? 0o755 : 0o644);
  }
  return files;
}

/** What Claude Code installs from a GitHub copy: the marketplace's plugin source, copied into its cache. */
function installFromPublished() {
  const mk = readJson(path.join(ROOT, '.claude-plugin', 'marketplace.json'));
  const src = mk.plugins[0].source.replace(/^\.\//, '').replace(/\/$/, '');
  const cache = path.join(tmpDir('wl-plugin-cache-'), mk.plugins[0].name);
  for (const [file, mode] of published(src)) {
    const to = path.join(cache, path.relative(src, file));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), to);
    fs.chmodSync(to, mode);
  }
  return cache;
}

test('WP-5/R4: a plugin installed from what git publishes has every file its hooks run, and they run', () => {
  const cache = installFromPublished();
  const hooks = readJson(path.join(cache, 'hooks', 'hooks.json')).hooks;
  const commands = Object.values(hooks).flat().flatMap((h) => h.hooks.map((x) => x.command));
  assert.ok(commands.length >= 5, `${commands.length} hook commands`);
  for (const c of commands) {
    const m = /^"\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/.exec(c);
    assert.ok(m, `the hook runs a file inside the plugin: ${c}`);
    const file = path.join(cache, m[1]);
    assert.ok(fs.existsSync(file), `${m[1]} is in the installed plugin (${c})`);
    assert.ok(fs.statSync(file).mode & 0o100, `${m[1]} is executable in a clone`);
  }
  for (const f of ['package.json', 'skills/work-ledger/SKILL.md']) assert.ok(fs.existsSync(path.join(cache, f)), `${f} is in the installed plugin`);

  // The copy runs on its own, in a project: a prompt is captured, and the Stop holds the turn for it.
  const repo = gitRepo();
  const transcript = hostTranscript(repo, SESSION);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS,
    CLAUDE_PLUGIN_ROOT: cache, WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999991',
  };
  const hook = (sub, payload) => spawnSync(path.join(cache, 'bin', 'wl'), ['hook', sub], {
    cwd: repo, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: repo, permission_mode: 'default', ...payload }),
  });
  const prompt = hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Add a footer to the landing page.' });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /captured A-1/);
  const stop = hook('stop', { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], session_crons: [] });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(JSON.parse(stop.stdout).decision, 'block', stop.stdout);
});

test('WP-5/R4: the committed plugin copies match their sources, and --check names a copy that drifted', () => {
  // run from a scratch folder, so an older sync-plugin.mjs that takes --check for a target writes nothing here
  const cwd = tmpDir('wl-sync-cwd-');
  const check = (sync = SYNC) => spawnSync(process.execPath, [sync, '--check'], { cwd, encoding: 'utf8' });
  const live = check();
  assert.equal(live.status, 0, `plugin/ differs from its sources; run node scripts/sync-plugin.mjs\n${live.stdout}${live.stderr}`);
  assert.equal(fs.readdirSync(cwd).length, 0, '--check writes nothing');

  // a copy of the sources and their plugin elsewhere passes, then fails once a copied file is edited, one
  // is removed, or one is added. The copy is made by copying the files: the sync takes no target since
  // WP-5/R47 (the owner's A-115)
  const sourcesCopy = () => {
    const dir = tmpDir('wl-sync-copy-');
    for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(SYNC, path.join(dir, 'scripts', 'sync-plugin.mjs'));
    return dir;
  };
  const out = sourcesCopy();
  const checkIn = (dir) => check(path.join(dir, 'scripts', 'sync-plugin.mjs'));
  assert.equal(checkIn(out).status, 0, 'a fresh copy matches');
  fs.appendFileSync(path.join(out, 'plugin', 'lib', 'gate.js'), '\n// edited in the copy\n');
  fs.rmSync(path.join(out, 'plugin', 'skills', 'work-ledger', 'SKILL.md'));
  fs.writeFileSync(path.join(out, 'plugin', 'lib', 'stray.js'), 'export {};\n');
  const drifted = checkIn(out);
  assert.equal(drifted.status, 1, drifted.stdout + drifted.stderr);
  for (const f of ['lib/gate.js', 'skills/work-ledger/SKILL.md', 'lib/stray.js']) assert.match(drifted.stdout + drifted.stderr, new RegExp(f.replaceAll('.', '\\.')), f);
  // bin/wl must stay executable
  const again = sourcesCopy();
  fs.chmodSync(path.join(again, 'plugin', 'bin', 'wl'), 0o644);
  const mode = checkIn(again);
  assert.equal(mode.status, 1, mode.stdout + mode.stderr);
  assert.match(mode.stdout + mode.stderr, /bin\/wl/);
});
