// WP-8/R10: tool versions in evidence.
// Each wl verify --run records the OS, the architecture, and the Node and git on wl's own PATH
// (what a check that leaves its PATH alone gets), in the evidence (run.tools); and Xcode's version
// when the command names xcodebuild, swift or xcrun. The review brief shows them with the evidence;
// the close table does not.
// WP-13/R16: they are asked from wl's environment, after the check, and recorded and shown as such
// (run.tools.from, "Tools (from wl's environment): …").
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitRepo, runWl, tmpDir } from './helpers.js';

const S = 'sess-r33-tools';
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const lastRun = (repo) => ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** A directory of stand-in tools ({name: bash script body}), to put first on a check's PATH. */
function stubs(tools) {
  const dir = tmpDir('wl-r33t-bin-');
  for (const [name, body] of Object.entries(tools)) fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return dir;
}
const wlIn = (repo, bin = null) => (args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, ...(bin ? { PATH: `${bin}${path.delimiter}${process.env.PATH}` } : {}) } });
function repoWith() {
  const repo = gitRepo('wl-r33t-');
  fs.writeFileSync(path.join(repo, 'add.mjs'), 'export const add = (a, b) => a + b;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  return repo;
}
const XCODE = 'echo "Xcode 99.1"; echo "Build version 99Z1"';

describe('WP-8/R10', () => {
  test('R10 a run records the OS, the architecture, and the Node and git versions; no Xcode for a command that names none of its tools', () => {
    const repo = repoWith();
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    const tools = lastRun(repo).tools;
    assert.ok(tools, 'run.tools is recorded');
    assert.equal(tools.os, `${os.type()} ${os.release()}`);
    assert.equal(tools.arch, os.arch());
    assert.match(tools.node, /^v\d+\.\d+\.\d+/);
    assert.match(tools.git, /^\d+\.\d+/);
    assert.equal(tools.from, "wl's environment", 'where they were asked (WP-13/R16)');
    assert.deepEqual(Object.keys(tools).sort(), ['arch', 'from', 'git', 'node', 'os']);
  });

  test("R10 Node is the one on wl's PATH (what a check there gets), not the one wl runs on; a failed run records the versions too", () => {
    const repo = repoWith();
    const wl = wlIn(repo, stubs({ node: 'echo v99.9.9' }));
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    const v = wl(['verify', 'R1', '--run']); // still red
    assert.match(v.stdout, /NOT verified/);
    assert.ok(lastRun(repo).tools, 'run.tools is recorded');
    assert.equal(lastRun(repo).tools.node, 'v99.9.9');
    assert.match(lastRun(repo).tools.git, /^\d+\.\d+/);
  });

  test("R10 Xcode's version is recorded when the command names xcodebuild, swift or xcrun, and only then", () => {
    const repo = repoWith();
    const wl = wlIn(repo, stubs({ xcodebuild: XCODE, swift: 'exit 0', xcrun: 'exit 0' }));
    assert.equal(wl(['new', 'Builds']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'it builds', '--check', 'swift build']).code, 0);
    assert.equal(wl(['verify', 'R1', '--run']).code, 0);
    assert.equal(lastRun(repo).tools?.xcode, 'Xcode 99.1 (99Z1)', 'swift');
    for (const cmd of ['xcodebuild -scheme App test', 'xcrun simctl list', 'cd . && /usr/bin/env swift test']) {
      wl(['verify', 'R1', '--run', cmd]); // another command: extra evidence, recorded with its run
      assert.equal(lastRun(repo).cmd, cmd);
      assert.equal(lastRun(repo).tools.xcode, 'Xcode 99.1 (99Z1)', cmd);
    }
    for (const cmd of ['echo swiftly', 'ls xcodebuild-logs || echo none', 'echo my-xcrun.txt']) {
      wl(['verify', 'R1', '--run', cmd]);
      assert.equal(lastRun(repo).cmd, cmd);
      assert.equal('xcode' in lastRun(repo).tools, false, cmd);
      assert.match(lastRun(repo).tools.git, /^\d+\.\d+/, cmd);
    }
  });

  test('R10 Xcode that cannot say its version is recorded as unavailable, never guessed', () => {
    const repo = repoWith();
    // as on a Mac with the command line tools only: xcodebuild is there and exits 1
    const wl = wlIn(repo, stubs({ xcodebuild: 'echo "xcode-select: error: tool xcodebuild requires Xcode" >&2; exit 1', swift: 'exit 0' }));
    assert.equal(wl(['new', 'Builds']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'it builds', '--check', 'swift build']).code, 0);
    assert.equal(wl(['verify', 'R1', '--run']).code, 0);
    assert.match(lastRun(repo).tools?.xcode ?? '', /^unavailable/);
  });

  test('R10 display: the review brief shows the versions under the evidence; the close table stays without them', () => {
    const repo = repoWith();
    const wl = wlIn(repo, stubs({ node: 'echo v99.9.9', xcodebuild: XCODE, swift: 'exit 0' }));
    assert.equal(wl(['new', 'Builds']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'it builds', '--check', 'swift build']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    for (const r of ['R1', 'R2']) assert.equal(wl(['verify', r, '--run']).code, 0, r);
    const b = wl(['render', '--review', 'WP-1']);
    assert.equal(b.code, 0, b.stderr);
    const base = `${esc(`${os.type()} ${os.release()} ${os.arch()}`)}, Node v99\\.9\\.9, git \\d+\\.\\d+[^,\\n]*`;
    assert.match(b.stdout, new RegExp(`^ {2}- Evidence: tested: [^\\n]*\\n {2}- Tools \\(from wl's environment\\): ${base}, Xcode 99\\.1 \\(99Z1\\)$`, 'm'));
    assert.match(b.stdout, new RegExp(`^ {2}- Evidence: tested: [^\\n]*\\n {2}- Tools \\(from wl's environment\\): ${base}$`, 'm'));
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(close.stdout, /\| R1 \| verified \| tested: /);
    assert.doesNotMatch(close.stdout, /Tools:|v99\.9\.9|Xcode 99/);
    assert.equal(close.stdout.includes(os.release()), false, 'no OS version in the close table');
  });

  test('R10 display: evidence with no run (inspected) shows no Tools line', () => {
    const repo = repoWith();
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Read']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'the diff reads well']).code, 0);
    assert.equal(wl(['verify', 'R1', '--how', 'inspected', '--what', 'read the diff']).code, 0);
    const b = wl(['render', '--review', 'WP-1']);
    assert.equal(b.code, 0, b.stderr);
    assert.match(b.stdout, /^ {2}- Evidence: inspected only/m);
    assert.doesNotMatch(b.stdout, /^ {2}- Tools\b/m);
  });
});
