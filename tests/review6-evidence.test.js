// Tests for WP-2 (spec audit v2, gap 2: evidence integrity). A "passing" check could prove
// nothing: it might already pass before any work, run zero tests, or pass because the tests
// were edited. Each test failed on the code before its change.
//   R2: a check's baseline, run once when it is declared: red → green, or a regression guard.
//   R3: a test runner's summary that shows zero tests ran never counts as a pass.
//   R4: existing test files modified or deleted since the work began are flagged: since the
//       package's base (review round 7), or since the check was declared where it has none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as store from '../lib/store.js';
import * as evidence from '../lib/evidence.js';
import { newPackage, addReq } from '../lib/model.js';
import { gitRepo, git, runWl, tmpDir, hostTranscript, typedEvent, TEST_TMP } from './helpers.js';

const S = 'sess-r6-evidence';
const ctx = () => ({ session: S, pid: 106, now: Date.now() });
const wlIn = (repo, session = S, extra = {}) => (args, env = {}) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: session, ...extra, ...env } });
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const reqOf = (repo, i = 0) => ledgerOf(repo).packages[0].requirements[i];
/**
 * A check that counts its own runs (in a file outside the repo), then runs `then`. The file is
 * named relative to $TMPDIR, which runWl gives wl (and so the check) as TEST_TMP: an absolute temp
 * path can hold a long token, a UUID folder name, which wl refuses in a check as a possible secret.
 */
function counted(then) {
  const dir = fs.mkdtempSync(path.join(TEST_TMP, 'wl-count-'));
  const file = path.join(dir, 'runs');
  return { check: `printf x >> "$TMPDIR/${path.basename(dir)}/runs" && ${then}`, runs: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0) };
}
const GUARD = "regression guard: it passed before the work, so it doesn't prove the change";
const realBin = (name) => {
  for (const d of String(process.env.PATH).split(path.delimiter)) {
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (!f.includes('wl-shim')) return f; } catch { /* next */ }
  }
  throw new Error(`no ${name} on PATH`);
};
/** PATH with a `git` that runs `pre` (shell) before the real git. */
function gitShim(pre) {
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${pre}\nexec ${realBin('git')} "$@"\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}
const NO_WORKTREE = 'if [ "$1" = worktree ] && [ "$2" = add ]; then echo "fatal: not allowed here" >&2; exit 128; fi';

/** A session the hooks capture (attended, with a transcript the owner's words are typed into). */
function hostSession(pid) {
  const repo = gitRepo();
  const session = `sess-r6-host-${pid}`;
  const t = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => {
    hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
    typedEvent(t, text, { sessionId: session });
  };
  const stop = (obj = {}) => {
    const out = JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: false, ...obj }).stdout || '{}');
    return { ...out, text: `${out.systemMessage ?? ''} ${out.reason ?? ''}` };
  };
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, wl, owner, stop };
}

// ---------- R2: red-first checks ----------

test('R2 baseline: wl req --check runs the check once, on a snapshot, and records it red; verify and the close table show red → green', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  const c = counted('test -f feature.txt');
  assert.equal(wl(['new', 'Feature']).code, 0);
  const r = wl(['req', 'WP-1', 'the feature file', '--check', c.check]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(c.runs(), 1, 'run once, when it was declared');
  assert.match(r.stdout, /^WP-1\/R1 added: the feature file \[check: .*\]\nBaseline: red \(exit 1, \d+ ms, on snapshot [0-9a-f]{12}\): the check fails before the work/);
  const b = reqOf(repo).baseline;
  assert.deepEqual([b.cmd, b.exit, b.passed], [c.check, 1, false]);
  assert.equal(b.head, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(b.tree, git(repo, 'rev-parse', 'HEAD^{tree}'), 'it ran on a snapshot of the code as it was');
  assert.deepEqual(reqOf(repo).evidence, [], 'a baseline is not evidence');

  fs.writeFileSync(path.join(repo, 'feature.txt'), 'on\n');
  assert.equal(wl(['done', 'R1']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout + v.stderr);
  assert.equal(c.runs(), 2);
  assert.match(v.stdout, /\nred → green: the check failed when it was declared \(exit 1\), and passes now/);
  assert.equal(reqOf(repo).evidence.at(-1).baseline, 'red');
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.match(close.stdout, /\| R1 \| verified \| tested: .*, tree current \| red → green \(exit 1 when declared\)/);
});

test('R2 baseline: a check that already passes is a regression guard at declaration, at verify and in the close table, and close is not blocked', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Guard']).code, 0);
  const r = wl(['req', 'WP-1', 'the readme is there', '--check', 'test -f README.md']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`\\nBaseline: already passing \\(exit 0, .*\\), so a pass is labelled "${GUARD}"`));
  assert.equal(reqOf(repo).baseline.passed, true);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, new RegExp(`\\n${GUARD}; no test count recognised\\.`));
  assert.equal(reqOf(repo).evidence.at(-1).baseline, 'passing');
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, `a requirement can be met already: shown, not blocked\n${close.stdout}`);
  assert.match(close.stdout, new RegExp(`\\| R1 \\| verified \\| tested: [^|]*\\| ${GUARD}`));
});

test('R2 baseline: the first wl verify --run "<cmd>" declares the check, and that one run is its baseline', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Declared at verify']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the feature file']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the readme']).code, 0);
  const red = counted('test -f feature.txt');
  assert.equal(wl(['verify', 'R1', '--run', red.check]).code, 1);
  assert.equal(red.runs(), 1, 'no second run: the declaring run is the baseline');
  assert.deepEqual([reqOf(repo).baseline.cmd, reqOf(repo).baseline.passed], [red.check, false]);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'on\n');
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, /\nred → green: /);
  // declared by a passing run after the work: it can't have failed first
  const late = counted('test -f README.md');
  const g = wl(['verify', 'R2', '--run', late.check]);
  assert.equal(g.code, 0, g.stdout);
  assert.equal(late.runs(), 1);
  assert.equal(reqOf(repo, 1).baseline.passed, true);
  assert.match(g.stdout, new RegExp(`\\n${GUARD} \\(this run declared the check`));
});

test('R2 baseline: wl req WP-n/Rn --check declares or changes a check and runs the new one once; a change to --accept alone runs nothing', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Changed check']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the export']).code, 0);
  const first = wl(['req', 'WP-1/R1', '--check', 'test -f export.csv']);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /\nBaseline: red \(/);
  assert.deepEqual([reqOf(repo).baseline.cmd, reqOf(repo).baseline.passed], ['test -f export.csv', false]);
  // a change (on a reviewer's ref): the old check's baseline goes, the new check gets its own
  const c = counted('test -f README.md');
  const changed = wl(['req', 'WP-1/R1', '--check', c.check, '--reviewer', 'self-review']);
  assert.equal(changed.code, 0, changed.stderr);
  assert.equal(c.runs(), 1);
  assert.match(changed.stdout, /\nBaseline: already passing \(/);
  assert.deepEqual([reqOf(repo).baseline.cmd, reqOf(repo).baseline.passed], [c.check, true]);
  // the acceptance criteria are not the check: its baseline stands
  const accept = wl(['req', 'WP-1/R1', '--accept', 'the file opens in a spreadsheet']);
  assert.equal(accept.code, 0, accept.stderr);
  assert.equal(c.runs(), 1, 'nothing ran');
  assert.doesNotMatch(accept.stdout, /Baseline/);
  assert.equal(reqOf(repo).baseline.cmd, c.check);
});

test('R2 baseline: a requirement whose check was declared before baselines says "no baseline recorded" at verify and in the close table', () => {
  const repo = gitRepo();
  const p = store.ledgerPaths(store.resolveLedgerDir(repo, {}));
  store.update(p, (L) => {
    newPackage(L, ctx(), { title: 'Declared earlier' });
    addReq(L, ctx(), 'WP-1', { text: 'the readme is there', check: 'test -f README.md' });
    delete L.packages[0].requirements[0].baseline; // as an earlier wl recorded it
  });
  const wl = wlIn(repo);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, /\nno baseline recorded\b/);
  assert.equal(reqOf(repo).evidence.at(-1).baseline, 'none');
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.match(close.stdout, /\| R1 \| verified \| tested: [^|]*\| no baseline recorded/);
});

test('R2 baseline: where the check can\'t run on a snapshot, wl req still adds the requirement and says why; the same wl req records it later', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Sandboxed']).code, 0);
  const r = wl(['req', 'WP-1', 'the feature file', '--check', 'test -f feature.txt'], { PATH: gitShim(NO_WORKTREE) });
  assert.equal(r.code, 0, `the requirement is recorded either way:\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /^WP-1\/R1 added: .*\nBaseline: none recorded: .*worktree add failed/);
  assert.match(reqOf(repo).baseline.error, /worktree add failed/);
  assert.equal(reqOf(repo).check, 'test -f feature.txt');
  // the same command again, where git can add a worktree: no change, and the baseline is recorded
  const again = wl(['req', 'WP-1', 'the feature file', '--check', 'test -f feature.txt']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /already exists.*\(no change\)\.\nBaseline: red \(/);
  assert.deepEqual([reqOf(repo).baseline.error, reqOf(repo).baseline.passed], [undefined, false]);
  // once recorded, a repeat runs nothing
  assert.doesNotMatch(wl(['req', 'WP-1', 'the feature file']).stdout, /Baseline/);
});

test('R2 baseline: a regression guard verified this turn is named in the Stop note, once, and not in a later turn', () => {
  const { wl, owner, stop } = hostSession('999961');
  owner('Make sure the readme is there.');
  assert.equal(wl('new', 'Readme', '--from', 'A-1').code, 0);
  assert.equal(wl('req', 'WP-1', 'the readme is there', '--check', 'test -f README.md').code, 0);
  assert.equal(wl('verify', 'R1', '--run').code, 0);
  const s1 = stop();
  assert.equal(s1.decision, undefined, s1.text);
  assert.match(s1.text, new RegExp(`WP-1/R1 "the readme is there" is a ${GUARD}`));
  // the next turn: verified before it, so not named again
  owner('Thanks.');
  assert.equal(wl('sort', 'A-2', '--ack', 'thanks only').code, 0);
  const s2 = stop();
  assert.equal(s2.decision, undefined, s2.text);
  assert.doesNotMatch(s2.text, /regression guard/);
});

// ---------- R3: zero tests run never counts as a pass ----------

test('R3 test count: the summaries of node:test, XCTest, Swift Testing, SwiftPM, Jest and Vitest are read; zero only when every one says zero', () => {
  const count = (text) => evidence.testCount(text);
  // node:test (TAP, as it prints to a file or pipe; the spec reporter's ℹ lines too): passed tests ran
  assert.deepEqual(count('ok 1 - a\n1..1\n# tests 5\n# suites 0\n# pass 3\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 1\n# duration_ms 70.4\n'), { ran: 3, by: { 'node:test': 3 } });
  assert.deepEqual(count('# tests 0\n# suites 0\n# pass 0\n# fail 0\n'), { ran: 0, by: { 'node:test': 0 } });
  assert.equal(count('# tests 1\n# pass 0\n# fail 0\n# skipped 1\n').ran, 0, 'every test skipped: none ran');
  assert.equal(count('ℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\n').ran, 2);
  assert.equal(count('# tests 3\r\n# pass 3\r\n').ran, 3, 'CRLF line ends');
  assert.equal(count('    # tests 0\n    # pass 0\n'), null, "an indented summary is a subtest's, not the run's");
  // XCTest: a line per suite and one for all of them; skipped tests did not run
  const xc = (n, skipped) => `\t Executed ${n} test${n === 1 ? '' : 's'}, with ${skipped ? `${skipped} test${skipped === 1 ? '' : 's'} skipped and ` : ''}0 failures (0 unexpected) in 0.002 (0.002) seconds\n`;
  assert.deepEqual(count(xc(2, 1) + xc(2, 1) + xc(2, 1)), { ran: 1, by: { XCTest: 1 } });
  assert.equal(count(xc(0)).ran, 0);
  // Swift Testing; and swift test on a package with only XCTest tests, which prints both: tests ran
  assert.deepEqual(count('✔ Test run with 2 tests in 0 suites passed after 0.001 seconds.\n'), { ran: 2, by: { 'Swift Testing': 2 } });
  assert.deepEqual(count(`${xc(1)}${xc(1)}${xc(1)}◇ Test run started.\n✔ Test run with 0 tests in 0 suites passed after 0.001 seconds.\n`), { ran: 1, by: { XCTest: 1, 'Swift Testing': 0 } });
  assert.equal(count('✘ Test run with 3 tests failed after 0.004 seconds with 1 issue.\n').ran, 3);
  // swift test --filter that matches nothing prints no summary, only this
  assert.deepEqual(count('Build complete! (0.24 sec)\nwarning: No matching test cases were run\n'), { ran: 0, by: { 'swift test': 0 } });
  // Jest and Vitest: passed and failed tests ran; skipped and todo did not
  assert.deepEqual(count('Test Suites: 1 passed, 1 total\nTests:       1 skipped, 2 passed, 3 total\nSnapshots:   0 total\n'), { ran: 2, by: { Jest: 2 } });
  assert.equal(count('Tests:       3 skipped, 3 total\n').ran, 0);
  assert.equal(count('No tests found, exiting with code 0\nRun with `--passWithNoTests` to exit with code 0\n').ran, 0);
  assert.deepEqual(count(' Test Files  1 passed (1)\n      Tests  2 passed | 1 skipped (3)\n   Duration  300ms\n'), { ran: 2, by: { Vitest: 2 } });
  assert.equal(count('      Tests  3 skipped (3)\n').ran, 0);
  assert.equal(count('No test files found, exiting with code 0\n').ran, 0);
  assert.equal(count('\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m4 passed\x1b[39m\x1b[22m\x1b[90m (4)\x1b[39m\n').ran, 4, 'colour codes');
  // nothing it knows
  assert.equal(count('built in 3 s\nall good\n'), null);
  assert.equal(count(''), null);
});

test('R3 test count: the whole output file is read in parts, and every part size reads it as the whole text does', () => {
  const file = path.join(tmpDir('wl-count-file-'), 'out.log');
  const long = 'q'.repeat(2500); // longer than any summary line
  const texts = [
    'a\n# tests 7\n# suites 0\n# pass 7\n# fail 0\nend\n',
    'x\n# tests 4\n# pass 4', // no final line break
    '# tests 3\r\n# pass 3\r\n',
    'éé\n✔ Test run with 3 tests in 1 suite passed after 0.1 seconds.\nü\n', // characters of several bytes across a part's edge
    `${long}\n# tests 0\n# pass 0\n`,
    `${long}# tests 9\n# pass 9\nok\n`, // the end of a long line is output, not a summary
    'nothing here\n',
  ];
  for (const text of texts) {
    fs.writeFileSync(file, text);
    const whole = evidence.testCount(text) ?? { ran: null, note: 'no test count recognised' };
    for (let chunk = 1; chunk <= 12; chunk++) assert.deepEqual(evidence.testCountFile(file, { chunk }), whole, `${JSON.stringify(text.slice(0, 30))} in parts of ${chunk}`);
  }
  fs.writeFileSync(file, '# tests 2\n# pass 2\n');
  assert.deepEqual(evidence.testCountFile(file, { max: 4 }), { ran: null, note: 'no test count recognised (the output was 19 bytes, more than wl reads)' });
});

test('R3 zero tests: a check that exits 0 having run no test is not verified, close says why; its baseline counted as red, so a real pass shows red → green', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Parser']).code, 0);
  // node --test finds no test file yet: it exits 0 and says "# tests 0"
  const r = wl(['req', 'WP-1', 'the parser is tested', '--check', 'node --test']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\nBaseline: red \(the check ran zero tests: exit 0, /);
  assert.deepEqual([reqOf(repo).baseline.exit, reqOf(repo).baseline.passed, reqOf(repo).baseline.tests.ran], [0, false, 0]);
  assert.equal(wl(['done', 'R1']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stdout, /^WP-1\/R1 NOT verified: node --test exited 0 in \d+ ms, but the check ran zero tests\. It stays implemented\./);
  const ev = reqOf(repo).evidence.at(-1);
  assert.deepEqual([ev.satisfied, ev.run.exit, ev.run.tests.ran], [false, 0, 0]);
  const refused = wl(['close', 'WP-1']);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stdout, /- R1 is implemented .*its last check exited 0 but ran zero tests/);
  assert.match(refused.stdout, /\| R1 \| implemented \| tested: node --test → exit 0 \(\d+ ms\) \(does not verify: the check ran zero tests\) \|/);
  // a real test: it runs, and the pass counts
  fs.writeFileSync(path.join(repo, 'parse.test.mjs'), "import { test } from 'node:test';\ntest('parses 1', () => {});\n");
  const ok = wl(['verify', 'R1', '--run']);
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /\nred → green: the check failed when it was declared \(it ran zero tests\), and passes now; 1 test ran \(node:test\)\./);
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.match(close.stdout, /\| R1 \| verified \| tested: [^|]*\| red → green \(zero tests ran when declared\); 1 test ran \(node:test\) \|/);
});

test('R3 zero tests: a verified requirement whose check runs zero tests again goes back to implemented', () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, 'parse.test.mjs'), "import { test } from 'node:test';\ntest('parses 1', () => {});\n");
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Parser']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the parser is tested', '--check', 'node --test']).code, 0);
  assert.equal(wl(['verify', 'R1', '--run']).code, 0);
  assert.equal(reqOf(repo).state, 'verified');
  fs.rmSync(path.join(repo, 'parse.test.mjs'));
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stdout, /but the check ran zero tests/);
  assert.equal(reqOf(repo).state, 'implemented');
});

test('R3 test count: with no summary it knows, a pass counts as before and says "no test count recognised"', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Readme']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the readme is there', '--check', 'test -f README.md']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, new RegExp(`\\n${GUARD}; no test count recognised\\.`));
  assert.deepEqual(reqOf(repo).evidence.at(-1).run.tests, { ran: null, note: 'no test count recognised' });
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.match(close.stdout, new RegExp(`\\| R1 \\| verified \\| tested: [^|]*\\| ${GUARD}; no test count recognised \\|`));
});

// ---------- R4: edits to existing tests are flagged ----------

test('R4 test files: paths under tests/, __tests__/ or *UITests/, and *.test.*, *_test.*, *Tests.swift, *Test.swift', () => {
  for (const p of ['tests/a.js', 'tests/fixtures/rows.json', 'a/b/tests/c.py', 'src/__tests__/b.js', 'lib/parse.test.js', 'web/app.test.tsx', 'pkg/parse_test.go',
    'App/ParserTests.swift', 'App/ParserTest.swift', 'AppUITests/OnboardingFlow.swift', 'UITests/Helpers.swift', 'Tests/LibTests/Helpers.swift']) {
    assert.equal(evidence.isTestPath(p), true, p);
  }
  for (const p of ['lib/parse.js', 'src/testing.js', 'docs/tests.md', 'latest.js', 'App/Contest.swift', 'contest/x.js', 'testsuite/x.js', 'README.md', 'lib/test_utils.go']) {
    assert.equal(evidence.isTestPath(p), false, p);
  }
});

/** A repo with tests/a.test.mjs, tests/b.test.mjs and lib/x.js committed, and WP-1/R1 checked by `grep -q works lib/x.js` (red when declared). */
function testsRepo() {
  const repo = gitRepo();
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), "test('a', () => {});\n");
  fs.writeFileSync(path.join(repo, 'tests', 'b.test.mjs'), "test('b', () => {});\n");
  fs.writeFileSync(path.join(repo, 'lib', 'x.js'), 'export const x = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'tests and code');
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'X works']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'x works', '--check', 'grep -q works lib/x.js']).code, 0);
  fs.writeFileSync(path.join(repo, 'lib', 'x.js'), 'export const x = "works";\n'); // the work
  return { repo, wl, p: store.ledgerPaths(store.resolveLedgerDir(repo, {})) };
}

test('R4 edited tests: an existing test modified or deleted since the package was created is flagged at verify and in the close table, an added one is not, and close is not blocked', () => {
  const { repo, wl } = testsRepo();
  fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// loosened\n');
  fs.rmSync(path.join(repo, 'tests', 'b.test.mjs'));
  fs.writeFileSync(path.join(repo, 'tests', 'c.test.mjs'), "test('c', () => {});\n");
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, /\nexisting tests changed since WP-1 was created: tests\/a\.test\.mjs, tests\/b\.test\.mjs \(deleted\)\./);
  assert.doesNotMatch(v.stdout, /c\.test\.mjs/, 'a test added is not an edit');
  const ev = reqOf(repo).evidence.at(-1);
  assert.deepEqual([ev.test_edits.files, ev.test_edits.deleted, ev.test_edits.since], [['tests/a.test.mjs', 'tests/b.test.mjs'], ['tests/b.test.mjs'], reqOf(repo).baseline.tree]);
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, `shown, not blocked: the owner decides\n${close.stdout}`);
  assert.match(close.stdout, /\| R1 \| verified \| tested: [^|]*\| red → green \(exit 1 when declared\); no test count recognised; existing tests changed since WP-1 was created: tests\/a\.test\.mjs, tests\/b\.test\.mjs \(deleted\) \|/);
});

test('R4 edited tests: tests only added, or none touched, flag nothing', () => {
  const { repo, wl } = testsRepo();
  fs.writeFileSync(path.join(repo, 'tests', 'c.test.mjs'), "test('c', () => {});\n");
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.doesNotMatch(v.stdout, /existing tests/);
  assert.deepEqual(reqOf(repo).evidence.at(-1).test_edits.files, []);
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.doesNotMatch(close.stdout, /existing tests/);
});

test("R4 edited tests: close compares the package's base with the verified snapshot itself where the evidence holds no comparison", () => {
  const { repo, wl, p } = testsRepo();
  fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// loosened\n');
  assert.equal(wl(['verify', 'R1', '--run']).code, 0);
  store.update(p, (L) => { delete L.packages[0].requirements[0].evidence.at(-1).test_edits; }); // as recorded without one
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.match(close.stdout, /; existing tests changed since WP-1 was created: tests\/a\.test\.mjs \|/);
});

test('R4 edited tests: a base, or (with no base recorded) a baseline snapshot, git no longer holds is said, never guessed', () => {
  // the package's base, gone (a history rewritten, say)
  const a = testsRepo();
  store.update(a.p, (L) => { L.packages[0].base = 'f'.repeat(40); });
  const v = a.wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.match(v.stdout, /\nthe test files could not be compared with WP-1's base \(git rev-parse failed: [^\n]*\)\./);
  assert.match(reqOf(a.repo).evidence.at(-1).test_edits.unknown, /could not be compared/);
  assert.match(a.wl(['close', 'WP-1']).stdout, /; the test files could not be compared with WP-1's base/);
  // no base recorded, and the baseline snapshot pruned by git gc
  const b = testsRepo();
  store.update(b.p, (L) => { delete L.packages[0].base; L.packages[0].requirements[0].baseline.tree = 'f'.repeat(40); });
  const w = b.wl(['verify', 'R1', '--run']);
  assert.equal(w.code, 0, w.stdout);
  assert.match(w.stdout, /\nthe test files could not be compared with the baseline's \(git diff-tree failed: [^\n]*\)\./);
  assert.match(b.wl(['close', 'WP-1']).stdout, /; the test files could not be compared with the baseline's/);
});

test('R4 edited tests: a requirement verified this turn after existing tests changed is named in the Stop note', () => {
  const { repo, wl, owner, stop } = hostSession('999962');
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), "test('a', () => {});\n");
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'a test');
  owner('Make the feature file.');
  assert.equal(wl('new', 'Feature', '--from', 'A-1').code, 0);
  assert.equal(wl('req', 'WP-1', 'the feature file', '--check', 'test -f feature.txt').code, 0);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'on\n');
  fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// changed\n');
  assert.equal(wl('verify', 'R1', '--run').code, 0);
  const s = stop();
  assert.equal(s.decision, undefined, s.text);
  assert.match(s.text, /WP-1\/R1: existing tests changed since WP-1 was created: tests\/a\.test\.mjs/);
});
