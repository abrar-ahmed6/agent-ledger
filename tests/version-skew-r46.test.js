// Tests first for WP-5/R45: the review of WP-5/R44's sync (the reviewer's probes: two syncs at once left
// 38 of 150 rounds inconsistent, where WP-5/R43 left none), and the round-45 finding WP-5/R44 missed
// (docs/reviews/2026-12-02/round45-codex-0.172.0.md, P2; round45-codex-0.171.0-alpha.13.md, P1). Each
// fails on wl before WP-5/R45, on its assertion:
//   1. a concurrent sync of the same sources is no change: a sync whose comparison reads what the plugin
//      alone holds while another sync switches plugin/ (a: from the copy that sync moved aside, which it
//      removes as it finishes; b: from plugin/, which that sync moves aside) does not refuse for that;
//   2. a refusal doesn't undo another sync's work: a sync that published lib/version.js and then refuses
//      leaves it, and the marketplace, as another sync that relied on them left them;
//   3. an eval never writes into the copy a sync swaps: eval.sh sends the eval's results outside plugin/,
//      and a sync running while a results folder is made does not refuse (eval.sh runs alone since
//      WP-5/R46: one sync at a time, A-114);
//   4. a refusal in the switch keeps a complete copy: a sync held between its two renames while another
//      session runs `mkdir -p plugin/evals/results` leaves a complete copy; its refusal, and the next
//      sync's, name that copy and the command that restores it, and once that has run a sync leaves a
//      complete plugin/ that --check passes (no automatic merge: the owner's choice in WP-5/R45, which
//      made this test's first body, "the next sync leaves a complete plugin/", unpassable);
//   5. the start fingerprint comes before what it protects is read: on a sync with nothing else to change,
//      a marketplace edit made just after the sync reads the marketplace is not overwritten;
//   6. an explicit target keeps its own files across a rebuild, as WP-5/R42 did (a), and a target with
//      ./plugin's device and inode is ./plugin: a link to it (b), and, on a case-insensitive disk, the
//      spelling Plugin (c), keep plugin/'s evals and results. Since WP-5/R47 (the owner's A-115) the sync
//      takes no target: each is refused, with nothing written, so those files are kept as they are.
//
// The repositories are this checkout's sources and plugin, as tests/version-skew.test.js copies them. A
// sync is held at chosen points, in turn, by a preload given through NODE_OPTIONS (as in
// tests/version-skew-r45.test.js, here also at a file read): no test depends on two syncs racing.
// Test 3 runs scripts/eval.sh with a stand-in for claude, first on a PATH of the test's own, that records
// how eval.sh calls it and runs nothing; the test checks first that the stand-in is what eval.sh finds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, readJson, tmpDir } from './helpers.js';

// ---------- repositories and syncs ----------

/** This repository's sources and its plugin at `dir`, as scripts/sync-plugin.mjs syncs and checks them. */
function sourcesAt(dir = tmpDir('wl-r45-repo-')) {
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  for (const f of ['bin/wl', 'bin/wl-stop-guard', 'plugin/bin/wl', 'plugin/bin/wl-stop-guard']) fs.chmodSync(path.join(dir, f), 0o755);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'sync-plugin.mjs'), path.join(dir, 'scripts', 'sync-plugin.mjs'));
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
/** A file's text, or the code of the error reading it gives (ENOENT for one that is gone). */
const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return e.code; } };
/** Whether `dir` holds a whole plugin: its manifest, its hooks, and the two commands they run, executable. */
function whole(dir) {
  const file = (rel, run = false) => {
    try { const st = fs.statSync(path.join(dir, rel)); return st.isFile() && (!run || (st.mode & 0o100) !== 0); } catch { return false; }
  };
  return file('.claude-plugin/plugin.json') && file('hooks/hooks.json') && file('bin/wl', true) && file('bin/wl-stop-guard', true);
}

// ---------- the preload ----------

const PRELOADS = tmpDir('wl-r45-preload-');
// HOLD: a process given R45_HOLDS (a JSON list of hold points) and R45_MARKS (a folder) stops at each
// point in turn: it writes ready-<i> into the folder and waits for go-<i> (at most 30 s), then counts
// toward the next point. A point counts changes (a folder made, a file opened for writing, written,
// copied, renamed, removed, or its mode changed) or, with on: 'read', reads (fs.readFileSync); a call
// counts where its path is in `within` and holds `match`, when either is given; the process stops right
// after the `after`-th (1 by default).
const HOLD = path.join(PRELOADS, 'hold.cjs');
fs.writeFileSync(HOLD, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const holds = process.env.R45_HOLDS ? JSON.parse(process.env.R45_HOLDS) : null;
if (holds) {
  const marks = process.env.R45_MARKS;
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
  const seen = (on, name, p) => {
    const h = holds[stage];
    if (!h || (h.on || 'change') !== on || !counts(h, p) || ++n !== (h.after || 1)) return;
    const i = stage;
    stage += 1;
    n = 0;
    write(path.join(marks, 'ready-' + i), process.pid + ' ' + name + ' ' + p + '\n');
    const end = Date.now() + 30000;
    while (!exists(path.join(marks, 'go-' + i)) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  };
  const writes = (flags) => (typeof flags === 'number' ? (flags & 3) !== 0 : flags !== undefined && !/^(r|rs|sr)$/.test(String(flags)));
  const wrap = (name, on, where, when = () => true) => {
    const orig = fs[name];
    fs[name] = function (...args) {
      const r = orig.apply(this, args);
      if (when(...args)) seen(on, name, where(...args));
      return r;
    };
  };
  wrap('mkdirSync', 'change', (p) => p);
  wrap('openSync', 'change', (p) => p, (p, flags) => typeof p === 'string' && writes(flags));
  wrap('writeFileSync', 'change', (p) => p, (p) => typeof p === 'string');
  wrap('copyFileSync', 'change', (s, d) => d);
  wrap('cpSync', 'change', (s, d) => d);
  wrap('renameSync', 'change', (f, t) => t);
  wrap('rmSync', 'change', (p) => p);
  wrap('unlinkSync', 'change', (p) => p);
  wrap('rmdirSync', 'change', (p) => p);
  wrap('chmodSync', 'change', (p) => p);
  wrap('readFileSync', 'read', (p) => p, (p) => typeof p === 'string');
}
syncBuiltinESMExports();
`);
/**
 * A sync started and left running, held at each of `holds` in turn: its exit (a promise of {code, out}),
 * whether it has ended, what it has said; at(i) waits until it is held at point i, go(i) lets it go on,
 * release() lets it go on from every point (for a finally).
 */
function held(repo, holds, args = []) {
  const marks = tmpDir('wl-r45-marks-');
  const child = spawn(process.execPath, [path.join(repo, 'scripts', 'sync-plugin.mjs'), ...args], {
    cwd: repo, env: { ...process.env, NODE_OPTIONS: `--require "${HOLD}"`, R45_HOLDS: JSON.stringify(holds), R45_MARKS: marks },
  });
  let out = '';
  const run = { done: false, out: () => out };
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  run.exit = new Promise((resolve) => child.on('close', (code) => { run.done = true; resolve({ code, out }); }));
  const ready = (i) => fs.existsSync(path.join(marks, `ready-${i}`));
  run.at = async (i, what) => {
    await until(() => ready(i) || run.done, 30000, what);
    assert.ok(ready(i), `${what}: the sync was not held there, it ended:\n${out}`);
  };
  run.go = (i) => fs.writeFileSync(path.join(marks, `go-${i}`), '');
  run.release = () => { for (let i = 0; i < holds.length; i++) run.go(i); };
  return run;
}
// The hold points.
/** As it begins to publish: at the open of lib/version.js's temporary file, just before the comparison that precedes its rename. */
const PUBLISHING = (repo) => ({ within: path.join(repo, 'lib'), match: '.version.js.sync-plugin-' });
/** Right after it renamed lib/version.js's temporary file into place. */
const PUBLISHED_CONSTANT = (repo) => ({ within: path.join(repo, 'lib'), match: path.join(repo, 'lib', 'version.js') });
/** Between the two renames of its switch: right after it moved plugin/ aside. */
const MOVED_ASIDE = (repo) => ({ within: repo, match: '.plugin.old-' });
/** At its first read of a file in a copy of plugin/ that a sync moved aside. */
const READING_ASIDE = (repo) => ({ on: 'read', within: repo, match: '.plugin.old-' });
/** At its first read of a file in plugin/. */
const READING_PLUGIN = (repo) => ({ on: 'read', within: path.join(repo, 'plugin') });
/** At its first read of the marketplace. */
const READING_MARKET = (repo) => ({ on: 'read', within: path.join(repo, '.claude-plugin'), match: 'marketplace.json' });

// ---------- 1. a concurrent sync of the same sources ----------

test('WP-5/R45 (1a) a concurrent sync of the same sources is no change: a comparison reading the copy another sync moved aside, which that sync removes as it finishes its switch, does not refuse', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const a = held(repo, [PUBLISHING(repo), READING_ASIDE(repo)]);
  let b = null;
  let ra;
  let rb;
  try {
    await a.at(0, 'sync A begins to publish, just before a comparison');
    b = held(repo, [MOVED_ASIDE(repo)]);
    await b.at(0, 'sync B moves plugin/ aside, the first rename of its switch');
    a.go(0);
    await a.at(1, "sync A's comparison reads what the plugin alone holds from the copy B moved aside");
    b.go(0);
    rb = await b.exit; // B puts its copy in place and removes the one it moved aside
    a.go(1);
    ra = await a.exit;
  } finally {
    a.release();
    b?.release();
    await Promise.all([a.exit, b?.exit]);
  }
  assert.equal(rb.code, 0, `sync B finished its switch:\n${rb.out}`);
  assert.equal(ra.code, 0, `sync A does not refuse: B, a sync of the same sources, moved plugin/ around without changing what it holds:\n${ra.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
  assert.deepEqual([...new Set(Object.values(versionsOf(repo)))], ['9.8.7']);
  assert.deepEqual(leftovers(repo), [], 'no build or old copy is left');
});

test('WP-5/R45 (1b) a concurrent sync of the same sources is no change: a comparison reading plugin/ when another sync moves plugin/ aside does not refuse', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const a = held(repo, [PUBLISHING(repo), READING_PLUGIN(repo)]);
  let b = null;
  let ra;
  let rb;
  try {
    await a.at(0, 'sync A begins to publish, just before a comparison');
    a.go(0);
    await a.at(1, "sync A's comparison reads what the plugin alone holds in plugin/");
    b = held(repo, [MOVED_ASIDE(repo)]);
    await b.at(0, 'sync B moves plugin/ aside, the first rename of its switch');
    a.go(1);
    ra = await a.exit;
    b.go(0);
    rb = await b.exit; // not asserted: held mid-switch, past the 2 s it gives another sync's switch, it may stop, leaving A's copy
  } finally {
    a.release();
    b?.release();
    await Promise.all([a.exit, b?.exit]);
  }
  assert.equal(ra.code, 0, `sync A does not refuse: B, a sync of the same sources, moved plugin/ aside without changing what it holds:\n${ra.out}\n(sync B, exit ${rb.code}:\n${rb.out})`);
  assert.ok(whole(path.join(repo, 'plugin')), 'plugin/ is a whole copy');
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
  assert.deepEqual([...new Set(Object.values(versionsOf(repo)))], ['9.8.7']);
  assert.deepEqual(leftovers(repo), [], 'no build or old copy is left');
});

// ---------- 2. a refusal leaves another sync's work ----------

test("WP-5/R45 (2) a refusal doesn't undo another sync's work: a sync that published lib/version.js and then refuses leaves it, and the marketplace, as another sync that relied on them left them", async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  const hooks = path.join(repo, 'plugin', 'hooks', 'hooks.json');
  const a = held(repo, [PUBLISHED_CONSTANT(repo)]);
  let ra;
  let rb;
  try {
    await a.at(0, 'sync A renames lib/version.js into place');
    // another session edits the plugin's hooks (one of what the plugin alone holds), then syncs: B
    // publishes 9.8.7 relying on the lib/version.js A wrote, which it so leaves as it is
    const o = readJson(hooks);
    o.description = 'edited by another session';
    fs.writeFileSync(hooks, `${JSON.stringify(o, null, 2)}\n`);
    rb = sync(repo);
    a.go(0);
    ra = await a.exit;
  } finally {
    a.release();
    await a.exit;
  }
  assert.equal(rb.code, 0, `sync B, after the edit, publishes 9.8.7:\n${rb.out}`);
  assert.equal(ra.code, 1, `sync A refuses: what the plugin alone holds changed while it ran:\n${ra.out}`);
  assert.match(ra.out, /run the sync again/i, ra.out);
  const versions = versionsOf(repo);
  assert.deepEqual([...new Set(Object.values(versions))], ['9.8.7'], `lib/version.js and the marketplace still agree with package.json and plugin/: ${JSON.stringify(versions, null, 1)}\nsync A said:\n${ra.out}`);
  assert.equal(readJson(hooks).description, 'edited by another session', "plugin/ is B's, with the edit");
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
  assert.deepEqual(leftovers(repo), [], 'no build or old copy is left');
});

// ---------- 3. eval.sh's results outside plugin/ ----------

test("WP-5/R45 (3) an eval never writes into the copy a sync swaps: eval.sh sends the eval's results outside plugin/, and a sync running while eval.sh makes their folder does not refuse", { skip: fs.existsSync(path.join(ROOT, 'scripts', 'eval.sh')) ? false : 'scripts/eval.sh is not in this repository (the public export leaves it out)' }, async () => {
  const repo = sourcesAt();
  for (const f of ['eval.sh', 'eval-passk.mjs']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(repo, 'scripts', f));
  fs.rmSync(path.join(repo, 'plugin', 'evals', 'results'), { recursive: true, force: true }); // none in a fresh checkout
  // the stand-in for claude: it writes the folder it runs in and its arguments, one a line, and runs nothing
  const bin = tmpDir('wl-r45-bin-');
  const calls = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$(pwd -P)" "$@" > '${calls}'\n`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const env = { HOME: tmpDir('wl-r45-home-'), PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter) };
  const found = spawnSync('/bin/sh', ['-c', 'command -v claude'], { env, encoding: 'utf8' }).stdout.trim();
  assert.equal(found, path.join(bin, 'claude'), 'eval.sh can find only the stand-in for claude');
  // eval.sh runs alone: one sync at a time (A-114, WP-5/R46: eval.sh runs --check after its sync, and a
  // sync running meanwhile makes it stop, so it no longer runs beside a held sync here)
  const e = spawnSync('/bin/bash', [path.join(repo, 'scripts', 'eval.sh')], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  const madeInPlugin = fs.existsSync(path.join(repo, 'plugin', 'evals', 'results'));
  assert.equal(e.status, 0, `eval.sh ran, with the stand-in for claude:\n${e.stdout}${e.stderr}`);
  const [cwd, ...args] = fs.readFileSync(calls, 'utf8').split('\n').slice(0, -1);
  const given = (flag) => { const i = args.indexOf(flag); return i < 0 ? null : path.resolve(cwd, args[i + 1]); };
  const inPlugin = (p) => { const r = path.relative(path.join(repo, 'plugin'), p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  const said = `eval.sh ran: claude ${args.join(' ')}\n(in ${cwd}; it made plugin/evals/results: ${madeInPlugin})`;
  const outputDir = given('--output-dir');
  assert.ok(outputDir && !inPlugin(outputDir), `the eval's aggregate-result.json goes outside plugin/ (with no --output-dir, claude plugin eval writes it, and its report, into plugin/evals/results/<timestamp>/):\n${said}`);
  const report = given('--report');
  assert.ok(report && !inPlugin(report), `the eval's HTML report goes outside plugin/, named (claude plugin eval's help puts it in "the results dir" otherwise):\n${said}`);
  const json = given('--json');
  assert.ok(json && !inPlugin(json), `the result eval.sh keeps (--json) goes outside plugin/:\n${said}`);
  assert.equal(madeInPlugin, false, `eval.sh makes no folder in plugin/:\n${said}`);
  // a sync running while a results folder is made, as eval.sh makes one, does not refuse
  setVersion(repo, '9.8.7');
  const a = held(repo, [PUBLISHING(repo)]);
  let ra;
  try {
    await a.at(0, 'a sync begins to publish');
    fs.mkdirSync(path.join(path.dirname(outputDir), 'another-run'), { recursive: true });
    a.go(0);
    ra = await a.exit;
  } finally {
    a.release();
    await a.exit;
  }
  assert.equal(ra.code, 0, `a sync running while a results folder was made does not refuse:\n${ra.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
});

// ---------- 4. a refusal in the switch keeps a complete copy ----------

test('WP-5/R45 (4) a refusal in the switch keeps a complete copy: a sync held between its two renames while another session makes plugin/evals/results leaves a complete copy, and the next sync a complete plugin/', async () => {
  const repo = sourcesAt();
  setVersion(repo, '9.8.7');
  fs.rmSync(path.join(repo, 'plugin', 'evals', 'results'), { recursive: true, force: true });
  const a = held(repo, [MOVED_ASIDE(repo)]);
  let ra;
  try {
    await a.at(0, 'the sync moves plugin/ aside, the first rename of its switch');
    fs.mkdirSync(path.join(repo, 'plugin', 'evals', 'results'), { recursive: true }); // another session: mkdir -p plugin/evals/results
    a.go(0);
    ra = await a.exit;
  } finally {
    a.release();
    await a.exit;
  }
  // (i) a complete copy is still there
  const copies = ['plugin', ...leftovers(repo)].filter((n) => whole(path.join(repo, n)));
  assert.ok(copies.length > 0, `a complete copy is still there, as plugin/ or beside it (the sync ${ra.code === 0 ? 'finished' : 'refused'}):\n${ra.out}\nplugin/ holds ${JSON.stringify(fs.readdirSync(path.join(repo, 'plugin')))}; beside it: ${JSON.stringify(leftovers(repo))}`);
  // (ii) the refusal names that copy and the command that restores it, and so does the next sync (no
  // automatic merge: the owner's choice in WP-5/R45, a known limit)
  const restoreIn = (out) => /`(mv [^`]+)`/.exec(out)?.[1] ?? null;
  const copy = copies.find((n) => n !== 'plugin');
  assert.ok(copy, `the complete copy is the one moved aside, beside plugin/: ${JSON.stringify(copies)}`);
  assert.ok(ra.out.includes(copy) && restoreIn(ra.out), `the refusal names the copy, ${copy}, and the command that restores it:\n${ra.out}`);
  const next = sync(repo);
  assert.equal(next.code, 1, `the next sync refuses too:\n${next.out}`);
  assert.ok(next.out.includes(copy) && restoreIn(next.out), `naming the copy, ${copy}, and the command that restores it:\n${next.out}`);
  assert.match(next.out, /yours to keep or delete/, next.out);
  // (iii) once that command has run, a sync leaves a complete plugin/
  const restore = spawnSync('/bin/sh', ['-c', restoreIn(next.out)], { cwd: repo, encoding: 'utf8' });
  assert.equal(restore.status, 0, `the restore command runs: ${restoreIn(next.out)}\n${restore.stderr}`);
  const r = sync(repo);
  assert.equal(r.code, 0, `the sync after it leaves a complete plugin/:\n${r.out}`);
  assert.ok(whole(path.join(repo, 'plugin')), `plugin/ is a whole copy:\n${r.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
  assert.deepEqual([...new Set(Object.values(versionsOf(repo)))], ['9.8.7']);
  assert.deepEqual(leftovers(repo), [], 'no build or old copy is left (what was made in place of plugin/ is the user\'s to keep or delete)');
});

// ---------- 5. the start fingerprint first ----------

test('WP-5/R45 (5) the start fingerprint comes before what it protects is read: on a sync with nothing else to change, a marketplace edit made just after the sync reads the marketplace is not overwritten', async () => {
  const repo = sourcesAt();
  const market = path.join(repo, '.claude-plugin', 'marketplace.json');
  const m0 = readJson(market);
  m0.plugins.find((p) => p.source === './plugin').version = '0.1.9'; // so the sync, with nothing else to change, rewrites the marketplace
  fs.writeFileSync(market, `${JSON.stringify(m0, null, 2)}\n`);
  const before = sync(repo, '--check');
  assert.match(before.out, /marketplace\.json's entry for \.\/plugin says 0\.1\.9/, `only the marketplace differs:\n${before.out}`);
  assert.equal(before.out.split('\n').filter((l) => /^ {2}\S/.test(l)).length, 1, `only the marketplace differs:\n${before.out}`);
  const a = held(repo, [READING_MARKET(repo)]);
  let ra;
  try {
    await a.at(0, 'the sync reads the marketplace');
    const m = readJson(market);
    m.metadata = { ...(m.metadata ?? {}), description: 'edited while the sync ran' };
    fs.writeFileSync(market, `${JSON.stringify(m, null, 2)}\n`);
    a.go(0);
    ra = await a.exit;
  } finally {
    a.release();
    await a.exit;
  }
  assert.equal(readJson(market).metadata?.description, 'edited while the sync ran', `the edit is kept (the sync ${ra.code === 0 ? 'finished' : 'refused'}):\n${ra.out}`);
  if (ra.code !== 0) assert.match(ra.out, /chang|again/i, ra.out);
});

// ---------- 6. an explicit target ----------

test('WP-5/R45 (6a) an explicit target keeps its own files across a rebuild, as WP-5/R42 did: everything outside the copied folders and what ./plugin gives it', () => {
  // A-115 (WP-5/R47): the sync takes no target; one named is refused, with nothing written, so the
  // folder's own files are kept as they are
  const repo = sourcesAt();
  const alt = path.join(tmpDir('wl-r45-alt-'), 'copy');
  fs.mkdirSync(path.join(alt, 'results'), { recursive: true });
  fs.writeFileSync(path.join(alt, 'results', 'report.json'), '{"local": true}\n');
  fs.writeFileSync(path.join(alt, 'NOTES.md'), 'release notes\n');
  fs.mkdirSync(path.join(alt, 'scratch'));
  fs.appendFileSync(path.join(repo, 'lib', 'errors.js'), '\n// a source edit\n'); // so a sync would have work to do
  const r = sync(repo, alt);
  assert.equal(r.code, 1, `the sync refuses a target:\n${r.out}`);
  assert.deepEqual(fs.readdirSync(alt).sort(), ['NOTES.md', 'results', 'scratch'], `nothing is written into it:\n${r.out}`);
  assert.equal(textOf(path.join(alt, 'results', 'report.json')), '{"local": true}\n', `the target's results/report.json is kept:\n${r.out}`);
  assert.equal(textOf(path.join(alt, 'NOTES.md')), 'release notes\n', `the target's NOTES.md is kept:\n${r.out}`);
  assert.ok(fs.statSync(path.join(alt, 'scratch'), { throwIfNoEntry: false })?.isDirectory(), `the target's empty scratch/ is kept:\n${r.out}`);
});

test("WP-5/R45 (6b) a target with ./plugin's device and inode is ./plugin: a sync to a link to plugin/ syncs plugin/ itself, its evals and results kept, and leaves the link", () => {
  const repo = sourcesAt();
  fs.mkdirSync(path.join(repo, 'plugin', 'evals', 'results'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'plugin', 'evals', 'results', 'eval-1.json'), '{}\n');
  const evalCase = path.join(repo, 'plugin', 'evals', 'buried-asks', 'case.yaml');
  const caseText = textOf(evalCase);
  const link = path.join(tmpDir('wl-r45-link-'), 'wl-plugin');
  fs.symlinkSync(path.join(repo, 'plugin'), link);
  fs.appendFileSync(path.join(repo, 'lib', 'errors.js'), '\n// a source edit\n'); // so a sync has work to do
  // A-115 (WP-5/R47): the sync takes no target, a link to plugin/ included: refused, with nothing written
  const r = sync(repo, link);
  assert.equal(r.code, 1, `a sync to a link to plugin/ is refused:\n${r.out}`);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), `the link is still a link to plugin/:\n${r.out}`);
  assert.doesNotMatch(textOf(path.join(repo, 'plugin', 'lib', 'errors.js')), /a source edit/, `plugin/ is not synced through it:\n${r.out}`);
  // a sync with no argument syncs plugin/ itself, its evals and results kept
  const plain = sync(repo);
  assert.equal(plain.code, 0, plain.out);
  assert.match(textOf(path.join(repo, 'plugin', 'lib', 'errors.js')), /a source edit/, `plugin/ itself is synced:\n${plain.out}`);
  assert.equal(textOf(path.join(repo, 'plugin', 'evals', 'results', 'eval-1.json')), '{}\n', `plugin/evals/results is kept:\n${plain.out}`);
  assert.equal(textOf(evalCase), caseText, `plugin/'s eval cases are kept:\n${plain.out}`);
  const check = sync(repo, '--check');
  assert.equal(check.code, 0, check.out);
});

test("WP-5/R45 (6c) a target with ./plugin's device and inode is ./plugin: on a case-insensitive disk, a sync to Plugin keeps plugin/'s evals and results, and its name", () => {
  // A-115 (WP-5/R47): the sync takes no target, Plugin included: refused on any disk, with nothing
  // written or removed (it ran only where the disk ignores case before)
  const repo = sourcesAt();
  fs.mkdirSync(path.join(repo, 'plugin', 'evals', 'results'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'plugin', 'evals', 'results', 'eval-1.json'), '{}\n');
  const evalCase = path.join(repo, 'plugin', 'evals', 'buried-asks', 'case.yaml');
  const caseText = textOf(evalCase);
  fs.appendFileSync(path.join(repo, 'lib', 'errors.js'), '\n// a source edit\n'); // so a sync has work to do
  const r = sync(repo, 'Plugin');
  assert.equal(r.code, 1, `a sync to Plugin is refused:\n${r.out}`);
  assert.equal(textOf(path.join(repo, 'plugin', 'evals', 'results', 'eval-1.json')), '{}\n', `plugin/evals/results is kept:\n${r.out}`);
  assert.equal(textOf(evalCase), caseText, `plugin/'s eval cases are kept:\n${r.out}`);
  assert.deepEqual(fs.readdirSync(repo).filter((n) => /^plugin$/i.test(n)), ['plugin'], `plugin/ keeps its name:\n${r.out}`);
  assert.doesNotMatch(textOf(path.join(repo, 'plugin', 'lib', 'errors.js')), /a source edit/, `plugin/ is not synced through it:\n${r.out}`);
  assert.deepEqual(leftovers(repo), [], `nothing is left beside plugin/:\n${r.out}`);
});
