// Tests first for WP-5/R47: Codex round 47 (docs/reviews/2026-12-02/round47-codex-*.md) found new gaps in
// what WP-5/R46 added, the shell reading of hook commands and the refusal of an explicit target holding files
// of its own. The owner chose "Remove both, one round (Recommended)" (A-115): drop that code rather than
// patch it. Each fails on wl before WP-5/R47, on its assertion:
//   1. only the plain form passes: a hook command is a double-quoted "${CLAUDE_PLUGIN_ROOT}/<path>", optionally
//      followed by plain words, each after a single space; <path> holds no ", \, $ or backquote and no ..
//      segment (a space is fine); a plain word is letters, digits and ._:=@%+,/-; the program is an
//      executable regular file in the copy. Every other form (a redirection attached to the program, env or
//      an assignment before it, a second command, node running a file of the plugin, and more) is refused,
//      naming the command and the form, by --check, by a sync with nothing to change, and by a rebuild;
//      our own hooks.json, and a quoted path holding a space, pass;
//   2. the sync takes no target: any argument other than --check (Plugin, ./plugin's own path, a link to
//      it, a new or an existing folder) is refused, with nothing written and nothing removed; a sync and
//      --check with no argument work on ./plugin as before.
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, readJson, tmpDir } from './helpers.js';

// ---------- repositories and syncs ----------

/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r47-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
  fs.rmSync(path.join(dir, 'plugin', 'evals', 'results'), { recursive: true, force: true });
  return fs.realpathSync(dir);
}
function setVersion(repo, version) {
  const pkg = readJson(path.join(repo, 'package.json'));
  pkg.version = version;
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
}
const sync = (repo, ...args) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs'), ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
/** A file's text, or the code of the error reading it gives (ENOENT for one that is gone). */
const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return e.code; } };
/** Everything under `dir`, relative to it, without following links: each folder with its mode, each file with its mode and bytes, each link with where it points. */
function tree(dir) {
  const out = {};
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      const st = fs.lstatSync(path.join(dir, r));
      if (st.isSymbolicLink()) out[r] = `link ${fs.readlinkSync(path.join(dir, r))}`;
      else if (st.isDirectory()) { out[r] = `folder ${(st.mode & 0o777).toString(8)}`; walk(r); }
      else out[r] = `${(st.mode & 0o777).toString(8)} ${fs.readFileSync(path.join(dir, r)).toString('base64')}`;
    }
  };
  walk('');
  return out;
}
/** What a lib/version.js says its version is. */
const constantOf = (file) => /^export const VERSION = '([^'\n]*)';$/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null;
/** Every version a synced repository holds: they agree once it is synced. */
const versionsOf = (repo) => ({
  'package.json': readJson(path.join(repo, 'package.json')).version,
  'lib/version.js': constantOf(path.join(repo, 'lib', 'version.js')),
  'plugin/lib/version.js': constantOf(path.join(repo, 'plugin', 'lib', 'version.js')),
  'plugin/package.json': readJson(path.join(repo, 'plugin', 'package.json')).version,
  'plugin/.claude-plugin/plugin.json': readJson(path.join(repo, 'plugin', '.claude-plugin', 'plugin.json')).version,
  'the marketplace entry': readJson(path.join(repo, '.claude-plugin', 'marketplace.json')).plugins.find((p) => p.source === './plugin').version,
});
/** The folders a sync leaves in the sources' root besides the plugin: builds and old copies, named *.tmp. */
const leftovers = (repo) => fs.readdirSync(repo).filter((n) => /plugin/.test(n) && /\.tmp$/.test(n));
/** plugin/hooks/hooks.json in `repo`, changed by `edit(o)`. */
function editHooks(repo, edit) {
  const file = path.join(repo, 'plugin', 'hooks', 'hooks.json');
  const o = readJson(file);
  edit(o);
  fs.writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`);
}
const hook = (command) => ({ hooks: [{ type: 'command', command, timeout: 10 }] });
const R = '${CLAUDE_PLUGIN_ROOT}';

// ---------- 1. only the plain form passes ----------

test('WP-5/R47 (1) only the plain form passes: "${CLAUDE_PLUGIN_ROOT}/<path>" and plain words; every other form is refused, naming the command and the form, by --check, a sync with nothing to change, and a rebuild', () => {
  const repo = sourcesAt();
  const v0 = readJson(path.join(repo, 'package.json')).version;
  // our own hooks.json passes: --check, a sync with nothing to change, and a rebuild
  assert.equal(sync(repo, '--check').code, 0);
  assert.equal(sync(repo).code, 0);
  setVersion(repo, '9.8.7');
  const ours = sync(repo);
  assert.equal(ours.code, 0, `our own hooks.json passes a rebuild:\n${ours.out}`);
  setVersion(repo, v0);
  assert.equal(sync(repo).code, 0);
  // a quoted path holding a space, followed by plain words, passes; its program must be executable
  fs.writeFileSync(path.join(repo, 'bin', 'stop guard'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(repo, 'bin', 'stop guard'), 0o755);
  editHooks(repo, (o) => { o.hooks.SubagentStop = [hook(`"${R}/bin/stop guard" --quiet a.b:c=d@e%f+g,h/i-j`)]; });
  const spaced = sync(repo);
  assert.equal(spaced.code, 0, `a quoted path holding a space, then plain words:\n${spaced.out}`);
  assert.equal(sync(repo, '--check').code, 0);
  fs.chmodSync(path.join(repo, 'bin', 'stop guard'), 0o644);
  const off = sync(repo);
  assert.equal(off.code, 1, off.out);
  assert.match(off.out, /bin\/stop guard[^\n]*not executable/, off.out);
  fs.chmodSync(path.join(repo, 'bin', 'stop guard'), 0o755);
  assert.equal(sync(repo).code, 0);
  // every other form is refused, naming the command and the form, three ways; nothing is written
  fs.writeFileSync(path.join(repo, 'plugin', 'x.mjs'), 'export {};\n'); // so `node "${R}/x.mjs"` names a file that is there
  const refused = [
    ['a redirection attached to the program', `"${R}/bin/wl-stop-guard">/dev/null`],
    ['env before the program', `env "${R}/bin/wl-stop-guard"`],
    ['an assignment before the program', `RUN=1 "${R}/bin/wl-stop-guard"`],
    ['a second command', `true && "${R}/bin/wl-stop-guard"`],
    ['node running a file of the plugin', `node "${R}/x.mjs"`],
    ['the program unquoted', `${R}/bin/wl hook prompt`],
    ['a .. segment in the path', `"${R}/../plugin/bin/wl" hook prompt`],
    ['two spaces between words', `"${R}/bin/wl"  hook prompt`],
    ['a word that is not plain', `"${R}/bin/wl" hook $HOME`],
  ];
  for (const [form, command] of refused) {
    editHooks(repo, (o) => { o.hooks.SubagentStop = [hook(command)]; });
    const named = (r, how) => {
      const said = `${form}, ${how}: ${command}\nexit ${r.code}:\n${r.out}`;
      assert.equal(r.code, 1, `refused: ${said}`);
      assert.ok(r.out.includes(command), `naming the command: ${said}`);
      assert.match(r.out, /plain form/i, `and the form: ${said}`);
    };
    named(sync(repo, '--check'), '--check');
    named(sync(repo), 'a sync with nothing to change');
    setVersion(repo, '9.8.7');
    const plugin = tree(path.join(repo, 'plugin'));
    const constant = textOf(path.join(repo, 'lib', 'version.js'));
    named(sync(repo), 'a rebuild');
    assert.deepEqual(tree(path.join(repo, 'plugin')), plugin, `a refused rebuild writes nothing into plugin/: ${form}`);
    assert.equal(textOf(path.join(repo, 'lib', 'version.js')), constant, `nor lib/version.js: ${form}`);
    setVersion(repo, v0);
  }
});

// ---------- 2. the sync takes no target ----------

test('WP-5/R47 (2) the sync takes no target: any argument other than --check, Plugin included, is refused with nothing written and nothing removed; a sync and --check with no argument work on ./plugin as before', () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7'); // so a sync has work to do
  const plugin = path.join(repo, 'plugin');
  const before = tree(plugin);
  const generated = () => [textOf(path.join(repo, 'lib', 'version.js')), textOf(path.join(repo, '.claude-plugin', 'marketplace.json'))];
  const generated0 = generated();
  const fresh = path.join(tmpDir('wl-r47-alt-'), 'copy');
  const existing = tmpDir('wl-r47-existing-');
  fs.writeFileSync(path.join(existing, 'NOTES.md'), 'mine\n');
  const existingBefore = tree(existing);
  const link = path.join(tmpDir('wl-r47-link-'), 'wl-plugin');
  fs.symlinkSync(plugin, link);
  for (const args of [[fresh], ['Plugin'], ['plugin'], [plugin], [link], [existing], ['--check', fresh], ['--check', 'Plugin'], ['--force']]) {
    const r = sync(repo, ...args);
    const said = `sync-plugin.mjs ${args.join(' ')}: exit ${r.code}\n${r.out}`;
    assert.equal(r.code, 1, `refused: ${said}`);
    assert.deepEqual(tree(plugin), before, `plugin/ is as it was: ${said}`);
    assert.deepEqual(generated(), generated0, `so are lib/version.js and the marketplace: ${said}`);
    assert.equal(fs.existsSync(fresh), false, `nothing is made: ${said}`);
    assert.deepEqual(tree(existing), existingBefore, `nothing is changed: ${said}`);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), `the link is left as it is: ${said}`);
    assert.deepEqual(leftovers(repo), [], `nothing is left beside plugin/: ${said}`);
  }
  // with no argument: ./plugin, as before
  const r = sync(repo);
  assert.equal(r.code, 0, r.out);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
  assert.deepEqual([...new Set(Object.values(versionsOf(repo)))], ['9.8.7']);
});
