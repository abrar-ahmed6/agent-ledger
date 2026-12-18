// Tests for WP-13/R10, from Codex's round 17 (2 Dec; findings 14 and 16).
//
// Tool versions (WP-8/R10): the versions were probed by wl after the check, in wl's own environment,
// so a check that chose its tools itself (export PATH=…, export DEVELOPER_DIR=…) was recorded with
// the versions it did not use. Round 17 moved the probes into the check's own shell (an EXIT trap).
// WP-13/R16 (round 20) took them out again: a probe in the check's shell is part of the check, and
// rounds 18 to 20 each found a check it changed. They are asked from wl's environment, after the
// check, and the record says so (run.tools.from, "Tools (from wl's environment): …"): a check that
// changes PATH or DEVELOPER_DIR may have used another version, and the skill says that. The tests
// below pin that behaviour.
//
// CI and test config (WP-8/R8): close reused the comparison recorded with a pass whenever it began
// where the comparison begins now. One recorded before R8 holds the test files and no CI comparison
// (no `config`), so a requirement verified before the upgrade closed without the flag. Close
// compares again where the recorded comparison holds none.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as evidence from '../lib/evidence.js';
import { git, gitRepo, runWl, tmpDir, onThisMac } from './helpers.js';

const S = 'sess-r34-env';
const ledgerFile = (repo) => path.join(repo, '.git', 'agent-ledger', 'ledger.json');
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(ledgerFile(repo), 'utf8'));
const lastEvidence = (repo) => ledgerOf(repo).packages[0].requirements[0].evidence.at(-1);
const lastRun = (repo) => lastEvidence(repo).run;
const write = (repo, p, content) => {
  fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
  fs.writeFileSync(path.join(repo, p), content);
};
/** A directory of stand-in tools ({name: bash script body}). */
function stubs(tools) {
  const dir = tmpDir('wl-r34e-bin-');
  for (const [name, body] of Object.entries(tools)) fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return dir;
}
/** wl in `repo`; `bin`: a directory first on wl's own PATH. */
const wlIn = (repo, bin = null) => (args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, ...(bin ? { PATH: `${bin}${path.delimiter}${process.env.PATH}` } : {}) } });
const FILES = {
  'add.mjs': 'export const add = (a, b) => a + b;\n',
  'tests/add.test.mjs': "import { test } from 'node:test';\ntest('adds', () => {});\n",
  '.github/workflows/ci.yml': 'on: push\njobs:\n  test:\n    steps:\n      - run: npm test\n',
};
/**
 * The fixture repo. `tools` ({name: bash script body}): stand-in tools for the check itself, committed
 * in stub-bin/ so the tree wl runs the check on holds them. A check reaches them as STUB_PATH: relative
 * to where it runs, because wl refuses to store a check with a long token in an absolute path, and the
 * test temp root's name may hold one (a UUID, WP-2/R19).
 */
function repoWith(tools = {}) {
  const repo = gitRepo('wl-r34e-');
  for (const [p, content] of Object.entries(FILES)) write(repo, p, content);
  for (const [name, body] of Object.entries(tools)) {
    write(repo, `stub-bin/${name}`, `#!/bin/bash\n${body}\n`);
    fs.chmodSync(path.join(repo, 'stub-bin', name), 0o755);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  return repo;
}
const work = (repo) => fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');

const FROM = "wl's environment";
/** The check's own first step: the repo's stub tools first on its PATH, by a path with no temp folder name in it. */
const STUB_PATH = 'export PATH="$PWD/stub-bin:$PATH"';

describe("WP-13/R10, R16 tool versions: from wl's environment, and labelled so", () => {
  test("R16 a check that puts another Node first on its PATH passes on it, and is recorded with the Node on wl's PATH, labelled as from wl's environment", () => {
    const repo = repoWith({ node: 'echo v99.9.9' });
    const wl = wlIn(repo); // wl's own PATH holds the real Node only
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', `${STUB_PATH} && test "$(node --version)" = v99.9.9 && grep -q negative add.mjs`]).code, 0);
    work(repo);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr); // the check itself ran on v99.9.9, and passed
    assert.match(lastRun(repo).tools?.node, /^v\d+\.\d+\.\d+/);
    assert.notEqual(lastRun(repo).tools.node, 'v99.9.9', "the version recorded is wl's environment's");
    assert.equal(lastRun(repo).tools.from, FROM, 'and the record says whose it is');
    assert.match(lastRun(repo).tools.git, /^\d+\.\d+/);
    const b = wl(['render', '--review', 'WP-1']);
    assert.match(b.stdout, /^ {2}- Tools \(from wl's environment\): /m, b.stdout);
  });

  test("R16 a failed check is recorded with the versions of wl's environment too, and its own exit code", () => {
    const repo = repoWith({ node: 'echo v99.9.9', git: 'echo "git version 98.7.6"' });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', `${STUB_PATH}; grep -q negative add.mjs`]).code, 0);
    const v = wl(['verify', 'R1', '--run']); // still red
    assert.match(v.stdout, /NOT verified/);
    assert.equal(lastRun(repo).exit, 1, "the check's own exit code is kept");
    assert.match(lastRun(repo).tools?.node, /^v\d+\.\d+\.\d+/);
    assert.notEqual(lastRun(repo).tools.node, 'v99.9.9');
    assert.notEqual(lastRun(repo).tools.git, '98.7.6');
    assert.equal(lastRun(repo).tools.from, FROM);
  });

  test("R16 Xcode is the one wl's environment selects: a check that exports DEVELOPER_DIR, or sets it for one command, is recorded with wl's default, labelled", () => {
    const repo = repoWith();
    // one xcodebuild, as on a Mac with two Xcodes: it answers for the one DEVELOPER_DIR selects
    // (the checks read all it prints: under pipefail, grep -q leaving early can end it with SIGPIPE, 141)
    const bin = stubs({
      xcodebuild: 'if [ "$DEVELOPER_DIR" = /Applications/Xcode-beta.app/Contents/Developer ]; then echo "Xcode 98.0"; echo "Build version 98B1"; else echo "Xcode 99.1"; echo "Build version 99Z1"; fi',
    });
    const wl = wlIn(repo, bin);
    assert.equal(wl(['new', 'Builds']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'it builds', '--check', 'export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer && xcodebuild -version | grep "Xcode 98.0" >/dev/null']).code, 0);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr); // the check itself saw Xcode 98.0
    assert.equal(lastRun(repo).tools?.xcode, 'Xcode 99.1 (99Z1)', "wl's environment's Xcode");
    assert.equal(lastRun(repo).tools.from, FROM);
    // round 19's finding 8: the variable set for one command only. The same answer, and the same label
    wl(['verify', 'R1', '--run', 'DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer xcodebuild -version | grep "Xcode 98.0" >/dev/null']);
    assert.equal(lastRun(repo).exit, 0);
    assert.equal(lastRun(repo).tools.xcode, 'Xcode 99.1 (99Z1)');
    assert.equal(lastRun(repo).tools.from, FROM);
    // the control: a check that selects nothing used the one recorded
    wl(['verify', 'R1', '--run', 'xcodebuild -version | grep "Xcode 99.1" >/dev/null']);
    assert.equal(lastRun(repo).exit, 0);
    assert.equal(lastRun(repo).tools.xcode, 'Xcode 99.1 (99Z1)');
  });

  test("R10 what the check prints stays what wl records of it: no version line is added to its output tail, and its exit code and test count are its own", () => {
    const repo = repoWith({ node: 'echo v99.9.9' });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', `${STUB_PATH}; echo "# tests 3"; echo "# pass 3"; echo the last line; exit 7`]).code, 0);
    wl(['verify', 'R1', '--run']);
    const run = lastRun(repo);
    assert.equal(run.exit, 7);
    assert.match(run.out_tail, /the last line\s*$/, run.out_tail);
    assert.doesNotMatch(run.out_tail, /v99\.9\.9|git version/, run.out_tail);
    assert.equal(run.tools?.from, FROM);
  });

  // ---------- a hung probe never fails a passed check (the conductor's addition, 2 Dec) ----------

  test("R10 a version probe that hangs is ended after its own 10 s and recorded as unavailable (probe timed out): the passing check stays passed, and its time is its own", () => {
    const repo = repoWith();
    const wl = wlIn(repo, stubs({ xcodebuild: 'exec sleep 300' }));
    assert.equal(wl(['new', 'Builds']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'it builds', '--check', 'echo xcodebuild would run here; grep -q negative add.mjs']).code, 0);
    work(repo);
    const began = Date.now();
    const v = wl(['verify', 'R1', '--run']);
    const took = Date.now() - began;
    assert.equal(v.code, 0, v.stdout + v.stderr);
    assert.doesNotMatch(v.stdout, /NOT verified/);
    const run = lastRun(repo);
    assert.equal(run.exit, 0);
    assert.equal(run.timed_out, undefined);
    assert.equal(run.tools.xcode, 'unavailable (probe timed out)');
    assert.match(run.tools.node, /^v\d+\./, 'the probes before it answered');
    assert.equal(run.tools.from, FROM);
    assert.ok(run.ms < 9000, `run.ms is the check's own time, not the probe's: ${run.ms} ms`);
    assert.ok(took < onThisMac(40000), `the probe was ended at its limit, not waited for: ${took} ms`);
    assert.equal(lastEvidence(repo).run.out_tail.includes('probe'), false);
  });

  test("R16 the probes come after the check and outside its limit: a check near wl's limit keeps its exit code and time, and the hanging probe is timed out on its own 10 s", (t) => {
    const bin = stubs({ xcodebuild: 'exec sleep 300' });
    const dir = tmpDir('wl-r34e-run-');
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`; // wl's own environment: where the probes are asked
    t.after(() => { process.env.PATH = before; });
    const began = Date.now();
    const run = evidence.runCheck('echo xcodebuild would run here; exit 3', dir, { timeoutMs: 8000 });
    const took = Date.now() - began;
    assert.equal(run.exit, 3, "the command's own exit code, not 124");
    assert.equal(run.timed_out, undefined);
    assert.equal(run.error, undefined);
    assert.ok(run.ms < 8000, `${run.ms} ms`);
    assert.equal(run.tools.xcode, 'unavailable (probe timed out)');
    assert.equal(run.tools.from, FROM);
    assert.ok(took >= 9000 && took < onThisMac(20000), `the probe had its own 10 s, whatever the check's limit: ${took} ms`);
    // the control: a command that itself outlasts the limit is timed out, as before
    const slow = evidence.runCheck('sleep 30', dir, { timeoutMs: 1000 });
    assert.equal(slow.exit, 124);
    assert.equal(slow.timed_out, true);
  });
});

describe('WP-13/R10 CI changes on evidence from before R8', () => {
  const FLAG = 'CI or test config changed since WP-1 was created';
  /** The pass just recorded, made into one an older wl recorded: its comparison holds the test files and no CI comparison. */
  function asBeforeR8(repo) {
    const L = ledgerOf(repo);
    const ev = L.packages[0].requirements[0].evidence.at(-1);
    assert.ok(ev.test_edits, 'the pass holds a comparison');
    assert.ok(Array.isArray(ev.test_edits.config), "today's comparison holds the CI files");
    delete ev.test_edits.config;
    delete ev.test_edits.config_count;
    fs.writeFileSync(ledgerFile(repo), JSON.stringify(L, null, 2));
    assert.equal('config' in lastEvidence(repo).test_edits, false);
  }
  function verified(repo, change) {
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    change();
    work(repo);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    return wl;
  }
  const row = (out) => out.split('\n').filter((l) => l.startsWith('| R1 ')).join('\n');

  test('R10 close compares the CI and test config again for a pass recorded before R8: a workflow changed since wl new is flagged in the close table, on the same tree', () => {
    const repo = repoWith();
    const wl = verified(repo, () => fs.appendFileSync(path.join(repo, '.github/workflows/ci.yml'), '        continue-on-error: true\n'));
    asBeforeR8(repo);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, `shown, never blocking\n${close.stdout}`);
    assert.match(row(close.stdout), new RegExp(`; ${FLAG}: \\.github/workflows/ci\\.yml \\|`), close.stdout);
  });

  test('R10 with test edits recorded before R8: both flags are shown at close, the tests first', () => {
    const repo = repoWith();
    const wl = verified(repo, () => {
      fs.appendFileSync(path.join(repo, 'tests/add.test.mjs'), '// changed\n');
      git(repo, 'rm', '-q', '.github/workflows/ci.yml');
    });
    asBeforeR8(repo);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(row(close.stdout), new RegExp(`; existing tests changed since WP-1 was created: tests/add\\.test\\.mjs; ${FLAG}: \\.github/workflows/ci\\.yml \\(deleted\\) \\|`), close.stdout);
  });

  test('R10 the control: a pass recorded before R8 with no CI or test config changed closes with no flag', () => {
    const repo = repoWith();
    const wl = verified(repo, () => {});
    asBeforeR8(repo);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.doesNotMatch(row(close.stdout), /config changed/);
  });
});
