// Tests first for WP-5/R46: Codex round 46 (docs/reviews/2026-12-02/round46-codex-*.md) on WP-5/R45, under
// the owner's A-114, "One sync at a time (Recommended)": two syncs at once, or another writer in plugin/
// during a sync, stop counting as normal use; what ships is checked against the sources by --check, which
// install.sh and eval.sh run after their sync. Each fails on wl before WP-5/R46, on its assertion:
//   1. install.sh --user (a) and eval.sh (b) run `node scripts/sync-plugin.mjs --check` after their sync,
//      and on a mismatch stop with a non-zero exit, installing or evaluating nothing (a source changed
//      between the sync and the check, through a hold point);
//   2. the entry check reads only the commands: hooks.json parsed as JSON, its "command" strings; a
//      ${CLAUDE_PLUGIN_ROOT}/ path anywhere else (the description) doesn't count; a quoted path that holds
//      a space is read whole, an unquoted one ends at whitespace;
//   3. an explicit target holding files of its own (anything at its top level but bin/, lib/, skills/,
//      package.json, .claude-plugin/ and hooks/) is refused, with nothing changed, naming them; a new
//      target, or one holding only what a sync made, rebuilds as before; ./plugin under another name is
//      still ./plugin;
//   4. a command's first word is its program, which must be executable; a later ${CLAUDE_PLUGIN_ROOT}/
//      word is an argument (node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"), which must be a regular file but
//      need not be executable; a missing argument is named.
// Since WP-5/R47 (the owner's A-115, "Remove both, one round"), 2, 3 and 4 check the contract that replaced
// the shell reading and the explicit targets: only the plain form passes, each other form is refused
// naming the command, and the sync takes no target, each one refused with nothing changed.
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them.
// install.sh and eval.sh run with a stand-in for claude, first on a PATH of the test's own, that records
// how it is called and runs nothing; the test checks first that the stand-in is what they find. HOME is a
// folder of the test's own. A sync is held at a chosen change by a preload given through NODE_OPTIONS, as
// in tests/version-skew-r46.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, readJson, tmpDir } from './helpers.js';

// ---------- repositories and syncs ----------

/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them, with install.sh, eval.sh and what they use. */
function sourcesAt(dir = tmpDir('wl-r46-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin', 'rules']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  // eval.sh and eval-passk.mjs only where this repository has them (the public export leaves them out)
  for (const f of ['sync-plugin.mjs', 'eval.sh', 'eval-passk.mjs', 'settings-hooks.mjs']) if (fs.existsSync(path.join(ROOT, 'scripts', f))) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  fs.copyFileSync(path.join(ROOT, 'install.sh'), path.join(dir, 'install.sh'));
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
/** Wait until `cond()` holds, for at most `ms`. */
async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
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

// ---------- the preload and the stand-in for claude ----------

const PRELOADS = tmpDir('wl-r46-preload-');
// HOLD (as in tests/version-skew-r46.test.js): a process given R46_HOLDS (a JSON list of hold points) and
// R46_MARKS (a folder) stops at each point in turn: it writes ready-<i> and waits for go-<i> (at most
// 30 s). A point counts changes (a folder made, a file opened for writing, written, copied, renamed,
// removed, or its mode changed) whose path is in `within` and holds `match`, and stops right after the
// `after`-th (1 by default).
const HOLD = path.join(PRELOADS, 'hold.cjs');
fs.writeFileSync(HOLD, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const holds = process.env.R46_HOLDS ? JSON.parse(process.env.R46_HOLDS) : null;
if (holds) {
  const marks = process.env.R46_MARKS;
  const write = fs.writeFileSync;
  const exists = fs.existsSync;
  let stage = 0;
  let n = 0;
  const resolved = (p) => { try { return path.resolve(String(p)); } catch { return ''; } };
  const counts = (h, p) => {
    const r = resolved(p);
    if (h.within) {
      const w = path.resolve(h.within);
      if (!(r === w || r.startsWith(w + path.sep))) return false;
    }
    return !h.match || r.includes(h.match);
  };
  const seen = (name, p) => {
    const h = holds[stage];
    if (!h || !counts(h, p) || ++n !== (h.after || 1)) return;
    const i = stage;
    stage += 1;
    n = 0;
    write(path.join(marks, 'ready-' + i), process.pid + ' ' + name + ' ' + p + '\n');
    const end = Date.now() + 30000;
    while (!exists(path.join(marks, 'go-' + i)) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  };
  const writes = (flags) => (typeof flags === 'number' ? (flags & 3) !== 0 : flags !== undefined && !/^(r|rs|sr)$/.test(String(flags)));
  const wrap = (name, where, when = () => true) => {
    const orig = fs[name];
    fs[name] = function (...args) {
      const r = orig.apply(this, args);
      if (when(...args)) seen(name, where(...args));
      return r;
    };
  };
  wrap('mkdirSync', (p) => p);
  wrap('openSync', (p) => p, (p, flags) => typeof p === 'string' && writes(flags));
  wrap('writeFileSync', (p) => p, (p) => typeof p === 'string');
  wrap('copyFileSync', (s, d) => d);
  wrap('cpSync', (s, d) => d);
  wrap('renameSync', (f, t) => t);
  wrap('rmSync', (p) => p);
  wrap('unlinkSync', (p) => p);
  wrap('rmdirSync', (p) => p);
  wrap('chmodSync', (p) => p);
}
syncBuiltinESMExports();
`);
/**
 * A stand-in for claude, alone on a PATH with node and the system's tools: it appends the folder it runs in
 * and its arguments, one a line, to `calls`, and runs nothing. HOME is a folder of the test's own.
 */
function standIn() {
  const bin = tmpDir('wl-r46-bin-');
  const calls = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n{ echo "-- $(pwd -P)"; printf '%s\\n' "$@"; } >> '${calls}'\n`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const env = { HOME: tmpDir('wl-r46-home-'), PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter) };
  const found = spawnSync('/bin/sh', ['-c', 'command -v claude'], { env, encoding: 'utf8' }).stdout.trim();
  assert.equal(found, path.join(bin, 'claude'), 'what the scripts run as claude is the stand-in');
  return { env, calls: () => textOf(calls) };
}
/** `script` (install.sh or eval.sh) run by bash in `repo` with `env`, its syncs held at `holds` in turn: as the R45 tests' held(). */
function heldScript(repo, script, args, env, holds) {
  const marks = tmpDir('wl-r46-marks-');
  const child = spawn('/bin/bash', [path.join(repo, script), ...args], {
    cwd: repo, env: { ...env, NODE_OPTIONS: `--require "${HOLD}"`, R46_HOLDS: JSON.stringify(holds), R46_MARKS: marks },
  });
  let out = '';
  const run = { done: false, out: () => out };
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  run.exit = new Promise((resolve) => child.on('close', (code) => { run.done = true; resolve({ code, out }); }));
  const ready = (i) => fs.existsSync(path.join(marks, `ready-${i}`));
  run.at = async (i, what) => {
    await until(() => ready(i) || run.done, 30000, what);
    assert.ok(ready(i), `${what}: it was not held there, it ended:\n${out}`);
  };
  run.go = (i) => fs.writeFileSync(path.join(marks, `go-${i}`), '');
  run.release = () => { for (let i = 0; i < holds.length; i++) run.go(i); };
  return run;
}
/** Right after the sync renamed its build into plugin/'s place: the switch done, the sync about to end. */
const SWITCHED = (repo) => ({ within: repo, match: path.join(repo, 'plugin') });

// ---------- 1. install.sh and eval.sh check after their sync ----------

/** Runs `script` with its sync held once switched, changes a source meanwhile, and returns what it did. */
async function withSourceChangedAfterItsSync(repo, script, args, env) {
  setVersion(repo, '9.8.7'); // so the sync rebuilds and switches
  const run = heldScript(repo, script, args, env, [SWITCHED(repo)]);
  try {
    await run.at(0, `${script}'s sync puts its copy in place`);
    fs.appendFileSync(path.join(repo, 'lib', 'errors.js'), '\n// a source changed after the sync built its copy\n');
    run.go(0);
    return await run.exit;
  } finally {
    run.release();
    await run.exit;
  }
}

test('WP-5/R46 (1a) install.sh --user runs `sync-plugin.mjs --check` after its sync, and on a mismatch stops with a non-zero exit, installing nothing', async () => {
  const repo = sourcesAt();
  const { env, calls } = standIn();
  const r = await withSourceChangedAfterItsSync(repo, 'install.sh', ['--user'], env);
  const made = ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.local/bin/wl'].filter((f) => { try { fs.lstatSync(path.join(env.HOME, f)); return true; } catch { return false; } });
  const said = `install.sh --user, exit ${r.code}:\n${r.out}\nclaude was called: ${calls()}\nlinks made in HOME: ${JSON.stringify(made)}`;
  assert.notEqual(r.code, 0, `install.sh stops: the plugin no longer matches its sources once its sync ended:\n${said}`);
  assert.match(r.out, /lib\/errors\.js/, `it says what --check found:\n${said}`);
  assert.equal(calls(), 'ENOENT', `claude is never called: nothing is installed:\n${said}`);
  assert.deepEqual(made, [], `nothing is linked:\n${said}`);
});

test('WP-5/R46 (1b) eval.sh runs `sync-plugin.mjs --check` after its sync, and on a mismatch stops with a non-zero exit, evaluating nothing', { skip: fs.existsSync(path.join(ROOT, 'scripts', 'eval.sh')) ? false : 'scripts/eval.sh is not in this repository (the public export leaves it out)' }, async () => {
  const repo = sourcesAt();
  const { env, calls } = standIn();
  const r = await withSourceChangedAfterItsSync(repo, path.join('scripts', 'eval.sh'), [], env);
  const said = `eval.sh, exit ${r.code}:\n${r.out}\nclaude was called: ${calls()}\neval-results/ made: ${fs.existsSync(path.join(repo, 'eval-results'))}`;
  assert.notEqual(r.code, 0, `eval.sh stops: the plugin no longer matches its sources once its sync ended:\n${said}`);
  assert.match(r.out, /lib\/errors\.js/, `it says what --check found:\n${said}`);
  assert.equal(calls(), 'ENOENT', `claude is never called: nothing is evaluated:\n${said}`);
  assert.equal(fs.existsSync(path.join(repo, 'eval-results')), false, `no results folder is made:\n${said}`);
});

// ---------- 2. the entry check reads only the commands ----------

/** plugin/hooks/hooks.json in `repo`, changed by `edit(o)`. */
function editHooks(repo, edit) {
  const file = path.join(repo, 'plugin', 'hooks', 'hooks.json');
  const o = readJson(file);
  edit(o);
  fs.writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`);
}
const hook = (command) => ({ hooks: [{ type: 'command', command, timeout: 10 }] });

test('WP-5/R46 (2) the entry check reads only the commands: a path in the description does not count, a quoted path holding a space is read whole, an unquoted one ends at whitespace', () => {
  const repo = sourcesAt();
  // a ${CLAUDE_PLUGIN_ROOT}/ path in prose: not a command, so not an entry point
  editHooks(repo, (o) => { o.description = 'The commands live in ${CLAUDE_PLUGIN_ROOT}/bin; see ${CLAUDE_PLUGIN_ROOT}/docs/overview.md'; });
  const prose = sync(repo, '--check');
  assert.equal(prose.code, 0, `a path in hooks.json's description is no entry point (--check):\n${prose.out}`);
  const noop = sync(repo);
  assert.equal(noop.code, 0, `nor for a sync with nothing to change:\n${noop.out}`);
  // a command whose quoted path holds a space, runnable: read whole, and fine
  fs.writeFileSync(path.join(repo, 'bin', 'stop guard'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(repo, 'bin', 'stop guard'), 0o755);
  // (both in the plain form: since WP-5/R47, A-115, an unquoted program is refused, so `bin/wl version` is quoted here)
  editHooks(repo, (o) => {
    o.hooks.SubagentStop = [hook('"${CLAUDE_PLUGIN_ROOT}/bin/stop guard" --quiet'), hook('"${CLAUDE_PLUGIN_ROOT}/bin/wl" version')];
  });
  const spaced = sync(repo);
  assert.equal(spaced.code, 0, `a quoted command path holding a space is read whole: bin/stop guard is there and runnable:\n${spaced.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
  // the same path, not runnable: named whole
  fs.chmodSync(path.join(repo, 'bin', 'stop guard'), 0o644);
  const off = sync(repo);
  assert.equal(off.code, 1, `a command that can't run is refused:\n${off.out}`);
  assert.match(off.out, /bin\/stop guard[^\n]*not executable/, `naming bin/stop guard whole:\n${off.out}`);
  // unquoted: not the plain form (A-115, WP-5/R47), refused, naming the command, with no shell reading
  fs.chmodSync(path.join(repo, 'bin', 'stop guard'), 0o755);
  const unquoted = '${CLAUDE_PLUGIN_ROOT}/bin/stop guard';
  editHooks(repo, (o) => { o.hooks.SubagentStop = [hook(unquoted)]; });
  const bare = sync(repo);
  assert.equal(bare.code, 1, `an unquoted command path is refused:\n${bare.out}`);
  assert.ok(bare.out.includes(unquoted) && /plain form/i.test(bare.out), `naming the command and the form:\n${bare.out}`);
});

// ---------- 3. an explicit target holding files of its own ----------

test('WP-5/R46 (3) an explicit target holding files of its own is refused, with nothing changed, naming them; a new target, or one holding only what a sync made, rebuilds as before; ./plugin under another name is ./plugin', () => {
  // A-115 (WP-5/R47): the sync takes no target. A new target, one holding only what a sync made, one
  // holding files of its own and a link to ./plugin are each refused, by a sync and by --check, naming
  // the argument, with nothing changed; only a sync with no target rebuilds ./plugin
  const repo = sourcesAt();
  setVersion(repo, '9.8.7'); // so a sync has work to do
  const constant = textOf(path.join(repo, 'lib', 'version.js'));
  const plugin = tree(path.join(repo, 'plugin'));
  const unchanged = (said) => {
    assert.equal(textOf(path.join(repo, 'lib', 'version.js')), constant, `lib/version.js is as it was: ${said}`);
    assert.deepEqual(tree(path.join(repo, 'plugin')), plugin, `plugin/ is as it was: ${said}`);
  };
  // a new target: nothing made
  const alt = path.join(tmpDir('wl-r46-alt-'), 'copy');
  const fresh = sync(repo, alt);
  assert.equal(fresh.code, 1, `a new target is refused:\n${fresh.out}`);
  assert.ok(fresh.out.includes(alt), `naming it:\n${fresh.out}`);
  assert.equal(fs.existsSync(alt), false, `nothing is made:\n${fresh.out}`);
  unchanged(fresh.out);
  // one holding only what a sync made, and one also holding files of its own: refused, nothing changed
  const made = tmpDir('wl-r46-made-');
  for (const d of ['bin', 'lib', 'skills', '.claude-plugin', 'hooks']) fs.cpSync(path.join(repo, 'plugin', d), path.join(made, d), { recursive: true });
  fs.copyFileSync(path.join(repo, 'plugin', 'package.json'), path.join(made, 'package.json'));
  const own = tmpDir('wl-r46-own-');
  fs.cpSync(made, own, { recursive: true });
  fs.mkdirSync(path.join(own, 'results'));
  fs.writeFileSync(path.join(own, 'results', 'report.json'), '{"local": true}\n');
  fs.symlinkSync('results/report.json', path.join(own, 'latest.json'));
  fs.writeFileSync(path.join(own, 'NOTES.md'), 'release notes\n');
  for (const target of [made, own]) {
    const before = tree(target);
    for (const args of [[target], ['--check', target]]) {
      const r = sync(repo, ...args);
      assert.equal(r.code, 1, `refused: sync-plugin.mjs ${args.join(' ')}\n${r.out}`);
      assert.ok(r.out.includes(target), `naming it:\n${r.out}`);
      assert.deepEqual(tree(target), before, `the target is as it was:\n${r.out}`);
      unchanged(r.out);
    }
  }
  // ./plugin under another name: refused too, the link left as it is
  const link = path.join(tmpDir('wl-r46-link-'), 'wl-plugin');
  fs.symlinkSync(path.join(repo, 'plugin'), link);
  const viaLink = sync(repo, link);
  assert.equal(viaLink.code, 1, `a link to plugin/ is refused:\n${viaLink.out}`);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), viaLink.out);
  unchanged(viaLink.out);
  // with no target, ./plugin is rebuilt, its own files (evals/) and all
  const plain = sync(repo);
  assert.equal(plain.code, 0, plain.out);
  assert.ok(fs.existsSync(path.join(repo, 'plugin', 'evals', 'buried-asks', 'case.yaml')), plain.out);
  assert.equal(sync(repo, '--check').code, 0);
});

// ---------- 4. the program and its arguments ----------

test('WP-5/R46 (4) the entry check reads the first word of a command as its program, which must be executable, and a later ${CLAUDE_PLUGIN_ROOT}/ word as an argument, which must be a regular file but need not be executable; a missing argument is named', () => {
  // A-115 (WP-5/R47): only the plain form passes, "${CLAUDE_PLUGIN_ROOT}/<path>" then plain words. Its
  // program must still be executable; a ${CLAUDE_PLUGIN_ROOT}/ path anywhere after it, or a command led by
  // another program (node), is refused, naming the command, with no reading of arguments
  const repo = sourcesAt();
  fs.mkdirSync(path.join(repo, 'plugin', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'plugin', 'scripts', 'x.mjs'), 'export {};\n');
  fs.chmodSync(path.join(repo, 'plugin', 'scripts', 'x.mjs'), 0o644);
  // the first word, the program: has to be executable
  fs.writeFileSync(path.join(repo, 'plugin', 'scripts', 'run.sh'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(repo, 'plugin', 'scripts', 'run.sh'), 0o644);
  editHooks(repo, (o) => { o.hooks.SubagentStop = [hook('"${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" --quiet')]; });
  const program = sync(repo, '--check');
  assert.equal(program.code, 1, `a program that can't run fails --check:\n${program.out}`);
  assert.match(program.out, /scripts\/run\.sh[^\n]*not executable/, program.out);
  const refused = sync(repo);
  assert.equal(refused.code, 1, `and a sync with nothing to change refuses it:\n${refused.out}`);
  fs.chmodSync(path.join(repo, 'plugin', 'scripts', 'run.sh'), 0o755);
  assert.equal(sync(repo, '--check').code, 0, 'runnable, it passes');
  // a path after the program, node given a path, and node given a missing one: each refused, naming the command
  for (const command of [
    '"${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"',
    'node "${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs" --quiet',
    'node "${CLAUDE_PLUGIN_ROOT}/scripts/gone.mjs"',
  ]) {
    editHooks(repo, (o) => { o.hooks.SubagentStop = [hook(command)]; });
    for (const args of [['--check'], []]) {
      const r = sync(repo, ...args);
      assert.equal(r.code, 1, `refused (${args[0] ?? 'a sync with nothing to change'}): ${command}\n${r.out}`);
      assert.ok(r.out.includes(command) && /plain form/i.test(r.out), `naming the command and the form: ${command}\n${r.out}`);
    }
  }
});
