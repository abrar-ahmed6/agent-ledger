// Tests for WP-2's review round 7 (evidence integrity, reopened and new). Each requirement's
// tests are named with its id first, so its check selects them with --test-name-pattern='^Rn '.
//   R3: a check that runs zero tests never counts as a pass, also where node:test reports a test
//       file in which no test ran as one passing test (a name or skip pattern that matches nothing).
//   R4: edits to existing tests are flagged from the package's base (wl new), and test/, spec/,
//       *.spec.*, *_spec.* and test_*.py are test files too.
//   R5: the review brief says what each pass proves, and shows the agent's message an ask answered.
//   R15: wl verify --run "<another command>" on a verified requirement says it stays verified.
//   R16: --min-tests N and --expect <regex> on a declared check.
//   R18: tests/review6-evidence.test.js passes under a temp root whose folder name is a UUID.
// The tests run inside one suite with concurrency on: R18 waits on a child process, and the
// others (synchronous) run meanwhile, so the file stays well inside the suite's time limit.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as store from '../lib/store.js';
import * as evidence from '../lib/evidence.js';
import { ROOT, git, gitRepo, runWl, tmpDir, hostTranscript, typedEvent } from './helpers.js';

const S = 'sess-r7-evidence';
const wlIn = (repo, session = S) => (args, env = {}) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: session, ...env } });
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const reqOf = (repo, i = 0) => ledgerOf(repo).packages[0].requirements[i];
const pathsOf = (repo) => store.ledgerPaths(store.resolveLedgerDir(repo, {}));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const GUARD = "regression guard: it passed before the work, so it doesn't prove the change";

/** A repo with `files` ({path: content}) committed after its README. */
function repoWith(files) {
  const repo = gitRepo('wl-r7-');
  for (const [p, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), content);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  return repo;
}
/** A node:test file with one passing test per name. */
const nodeTests = (...names) => `import { test } from 'node:test';\n${names.map((n) => `test(${JSON.stringify(n)}, () => {});`).join('\n')}\n`;
/** node --test in `dir` as a check runs it: without the test-runner context this file's own run gives its process. */
function nodeTest(dir, args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', ...args], { cwd: dir, env, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
/** testCount of `text`, and testCountFile of it read in parts of 1 to 12 bytes, which must agree. */
function countBoth(text) {
  const whole = evidence.testCount(text);
  const file = path.join(tmpDir('wl-r7-count-'), 'out.log');
  fs.writeFileSync(file, text);
  for (let chunk = 1; chunk <= 12; chunk++) {
    assert.deepEqual(evidence.testCountFile(file, { chunk }), whole ?? { ran: null, note: 'no test count recognised' }, `in parts of ${chunk}`);
  }
  return whole;
}
const lines = (...l) => `${l.join('\n')}\n`;

// ---------- node v22.23.5's real output (captured on this Mac), for R3 ----------
const SUMMARY = (tag, tests, pass, suites = 0) => [`${tag} tests ${tests}`, `${tag} suites ${suites}`, `${tag} pass ${pass}`, `${tag} fail 0`, `${tag} cancelled 0`, `${tag} skipped 0`, `${tag} todo 0`, `${tag} duration_ms 76.378417`];
const tapFile = (n, name, ms = '71.5175') => [`# Subtest: ${name}`, `ok ${n} - ${name}`, '  ---', `  duration_ms: ${ms}`, "  type: 'test'", '  ...'];
// --test-name-pattern (or --test-skip-pattern) that matches no test of tests/c.test.mjs
const TAP_NO_MATCH = lines('TAP version 13', '1..0', ...tapFile(1, 'tests/c.test.mjs'), '1..1', ...SUMMARY('#', 1, 1));
const SPEC_NO_MATCH = lines('✔ tests/c.test.mjs (65.457542ms)', ...SUMMARY('ℹ', 1, 1));
// the same over two files, neither of which has a matching test
const TAP_TWO_NO_MATCH = lines('TAP version 13', '1..0', ...tapFile(1, 'tests/c.test.mjs'), '1..0', ...tapFile(2, 'tests/d.test.mjs'), '1..2', ...SUMMARY('#', 2, 2));
// two files, and only tests/d.test.mjs has a matching test ('gamma three')
const TAP_PARTIAL = lines('TAP version 13', '1..0', ...tapFile(1, 'tests/c.test.mjs'), ...tapFile(2, 'gamma three', '0.526708'), '1..2', ...SUMMARY('#', 2, 2));
const SPEC_PARTIAL = lines('✔ tests/c.test.mjs (70.14ms)', '✔ gamma three (0.526583ms)', ...SUMMARY('ℹ', 2, 2));
// node --test over e.test.mjs (a suite 'lib/x.js' holding 'inner one', and a test named 'lib/y.js'),
// g.test.mjs (logs, then one test) and h.test.mjs (logs, and never loads node:test)
const TAP_HELPER = lines(
  'TAP version 13', '# Subtest: lib/x.js', '    # Subtest: inner one', '    ok 1 - inner one', '      ---', '      duration_ms: 0.376208', "      type: 'test'", '      ...', '    1..1',
  'ok 1 - lib/x.js', '  ---', '  duration_ms: 0.970666', "  type: 'suite'", '  ...',
  ...tapFile(2, 'lib/y.js', '0.046792'), '# hello from g', ...tapFile(3, 'only real one', '0.583833'), '# h has no tests', ...tapFile(3, 'h.test.mjs', '64.6165'),
  '1..4', ...SUMMARY('#', 4, 4, 1),
);
const SPEC_HELPER = lines('▶ lib/x.js', '  ✔ inner one (0.38875ms)', '✔ lib/x.js (0.994917ms)', '✔ lib/y.js (0.04725ms)', 'hello from g', '✔ only real one (0.584583ms)', 'h has no tests', '✔ h.test.mjs (65.087084ms)', ...SUMMARY('ℹ', 4, 4, 1));
// a suite named like a test file, holding one test, and a test named like a module path
const TAP_SUITE = lines(
  'TAP version 13', '# Subtest: tests/x.test.mjs', '    # Subtest: inner', '    ok 1 - inner', '      ---', '      duration_ms: 0.326416', "      type: 'test'", '      ...', '    1..1',
  'ok 1 - tests/x.test.mjs', '  ---', '  duration_ms: 0.836083', "  type: 'suite'", '  ...', ...tapFile(2, 'lib/y.js', '0.04'), '1..2', ...SUMMARY('#', 2, 2, 1),
);
const SPEC_SUITE = lines('▶ tests/x.test.mjs', '  ✔ inner (0.342542ms)', '✔ tests/x.test.mjs (0.888083ms)', '✔ lib/y.js (0.040625ms)', ...SUMMARY('ℹ', 2, 2, 1));
// a file that timed out after one passing test: node reports the file as a failed test
const TAP_TIMEOUT = lines(
  'TAP version 13', ...tapFile(1, 'first', '404.799917'), '# Subtest: timeout2.test.mjs', 'not ok 1 - timeout2.test.mjs', '  ---', '  duration_ms: 504.226584', "  type: 'test'",
  "  failureType: 'testTimeoutFailure'", "  error: 'test timed out after 500ms'", "  code: 'ERR_TEST_FAILURE'", '  ...', '1..2',
  '# tests 2', '# suites 0', '# pass 1', '# fail 0', '# cancelled 1', '# skipped 0', '# todo 0', '# duration_ms 510.388458',
);

// ---------- R4 ----------
const ADD = 'export const add = (a, b) => a + b;\n';
const ADD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../add.mjs';\ntest('adds', () => { assert.equal(add(2, 2), 4); });\n";
const WEAK_TEST = "import { test } from 'node:test';\ntest('adds', () => {});\n";
const addRepo = () => repoWith({ 'add.mjs': ADD, 'tests/add.test.mjs': ADD_TEST });

// ---------- R5: a session the hooks capture, with a transcript the agent's messages are written to ----------
function hostSession(pid) {
  const repo = gitRepo('wl-r7-host-');
  const session = `sess-r7-host-${pid}`;
  const t = hostTranscript(repo, session);
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid };
  const hook = (event, obj = {}) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: session, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const owner = (text) => {
    hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
    typedEvent(t, text, { sessionId: session });
  };
  let n = 0;
  /** An assistant event: text, or content blocks. Returns its uuid. */
  const agent = (content, extra = {}) => {
    const uuid = `r7-agent-${pid}-${++n}`;
    fs.appendFileSync(t, JSON.stringify({
      type: 'assistant', uuid, timestamp: new Date().toISOString(), isSidechain: false, sessionId: session,
      message: { id: `msg-r7-${pid}-${n}`, role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content }, ...extra,
    }) + '\n');
    return uuid;
  };
  hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
  return { repo, session, t, wl, owner, agent };
}
const agentLabel = (id, clipped = false) => `The agent's last message before ${id} (the agent's words, not the owner's; context for what the owner replied to, not evidence; secrets masked${clipped ? '; its last 1,500 characters' : ''}):`; // the label as WP-2/R20 worded it

describe('WP-2 review round 7', { concurrency: true }, () => {
  // ---------- R18 (first: it waits on a child process while the tests below run) ----------

  test('R18 temp paths: tests/review6-evidence.test.js passes when the test temp root is a folder named by a UUID', async () => {
    const root = path.join(tmpDir('wl-r7-uuid-'), crypto.randomUUID());
    fs.mkdirSync(root);
    const log = path.join(tmpDir('wl-r7-uuid-log-'), 'review6-evidence.tap');
    const fd = fs.openSync(log, 'w');
    const env = { ...process.env, WL_TEST_TMP: root };
    delete env.NODE_TEST_CONTEXT;
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        const c = spawn(process.execPath, ['--test', '--test-timeout=120000', path.join('tests', 'review6-evidence.test.js')], { cwd: ROOT, env, stdio: ['ignore', fd, fd] });
        c.on('error', reject);
        c.on('exit', (status, signal) => resolve(status ?? signal));
      });
    } finally {
      fs.closeSync(fd);
    }
    const out = fs.readFileSync(log, 'utf8');
    const n = (k) => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(out)?.[1]);
    assert.equal(code, 0, out);
    assert.ok(n('tests') >= 18 && n('pass') === n('tests') && n('fail') === 0, out);
  });

  // ---------- R3: zero tests, where node reports a file as a test ----------

  test('R3 zero tests: node:test reports a test file in which no test ran as one passing test (TAP and spec); that counts as zero tests', () => {
    for (const [name, text] of [['TAP', TAP_NO_MATCH], ['spec', SPEC_NO_MATCH], ['TAP, two files', TAP_TWO_NO_MATCH]]) {
      const c = countBoth(text);
      assert.deepEqual([c?.ran, c?.by], [0, { 'node:test': 0 }], name);
    }
  });

  test('R3 zero tests: when several files run and only some have a test that ran, only the real tests count', () => {
    assert.equal(countBoth(TAP_PARTIAL).ran, 1, 'TAP');
    assert.equal(countBoth(SPEC_PARTIAL).ran, 1, 'spec');
    // a file that never loads node:test (a helper node --test found) is not a test either
    assert.equal(countBoth(TAP_HELPER).ran, 3, 'TAP, with a helper file');
    assert.equal(countBoth(SPEC_HELPER).ran, 3, 'spec, with a helper file');
    // a suite named like a test file and a test named like a module path are not files node reported
    assert.equal(countBoth(TAP_SUITE).ran, 2);
    assert.equal(countBoth(SPEC_SUITE).ran, 2);
    // a file node reports as failed (it timed out) is not taken off: the test that passed still ran
    assert.equal(countBoth(TAP_TIMEOUT).ran, 1);
  });

  test("R3 zero tests: this machine's node --test with a name or skip pattern that matches no test counts zero; with some files matching, only their tests", () => {
    const dir = tmpDir('wl-r7-node-');
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'c.test.mjs'), nodeTests('alpha one', 'beta two'));
    fs.writeFileSync(path.join(dir, 'tests', 'd.test.mjs'), nodeTests('gamma three'));
    for (const args of [
      ['--test-name-pattern=nomatch', 'tests/c.test.mjs'],
      ['--test-skip-pattern=.', 'tests/c.test.mjs'],
      ['--test-name-pattern=nomatch', 'tests/c.test.mjs', 'tests/d.test.mjs'],
      ['--test-reporter=spec', '--test-name-pattern=nomatch', 'tests/c.test.mjs'],
    ]) {
      const r = nodeTest(dir, args);
      assert.equal(r.code, 0, r.out);
      assert.equal(evidence.testCount(r.out)?.ran, 0, `node --test ${args.join(' ')}:\n${r.out}`);
    }
    for (const reporter of [[], ['--test-reporter=spec']]) {
      const r = nodeTest(dir, [...reporter, '--test-name-pattern=gamma', 'tests/c.test.mjs', 'tests/d.test.mjs']);
      assert.equal(evidence.testCount(r.out)?.ran, 1, r.out);
    }
    assert.equal(evidence.testCount(nodeTest(dir, ['tests/c.test.mjs', 'tests/d.test.mjs']).out)?.ran, 3);
  });

  test('R3 zero tests: wl verify of a node --test check whose name pattern matches no test is NOT verified (the R9 typo), and its baseline counted as red', () => {
    const repo = repoWith({ 'tests/c.test.mjs': nodeTests('alpha one', 'beta two'), 'tests/d.test.mjs': nodeTests('gamma three') });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Alpha']).code, 0);
    const typo = "node --test --test-name-pattern='alpha onez' tests/c.test.mjs";
    const r = wl(['req', 'WP-1', 'alpha is tested', '--check', typo]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /\nBaseline: red \(the check ran zero tests: exit 0, /);
    assert.equal(wl(['done', 'R1']).code, 0);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 1, v.stdout);
    assert.match(v.stdout, new RegExp(`^WP-1/R1 NOT verified: ${esc(typo)} exited 0 in \\d+ ms, but the check ran zero tests`));
    assert.deepEqual([reqOf(repo).state, reqOf(repo).evidence.at(-1).run.tests.ran], ['implemented', 0]);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 1, close.stdout);
    assert.match(close.stdout, /- R1 is implemented .*its last check exited 0 but ran zero tests/);
    // the pattern fixed, over both files: the matching test counts, the file without one does not
    const fixed = "node --test --test-name-pattern='alpha one' tests/c.test.mjs tests/d.test.mjs";
    assert.equal(wl(['req', 'WP-1/R1', '--check', fixed, '--reviewer', 'the pattern had a typo']).code, 0);
    const ok = wl(['verify', 'R1', '--run']);
    assert.equal(ok.code, 0, ok.stdout);
    assert.match(ok.stdout, /; 1 test ran \(node:test\)/);
  });

  // ---------- R4: test edits, from the package's base ----------

  test('R4 package base: a test weakened after wl new, before wl verify --run "<cmd>" declares the check, is flagged at verify and in the close table, and close is not blocked', () => {
    const repo = addRepo();
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Add works']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'add adds']).code, 0);
    fs.writeFileSync(path.join(repo, 'tests', 'add.test.mjs'), WEAK_TEST);
    const v = wl(['verify', 'R1', '--run', 'node --test tests/add.test.mjs']);
    assert.equal(v.code, 0, v.stdout);
    assert.match(v.stdout, /\nexisting tests changed since WP-1 was created: tests\/add\.test\.mjs\./);
    assert.deepEqual(reqOf(repo).evidence.at(-1).test_edits.files, ['tests/add.test.mjs']);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, `shown, never blocking\n${close.stdout}`);
    assert.match(close.stdout, /\| R1 \| verified \| tested: [^|]*\| [^|]*; existing tests changed since WP-1 was created: tests\/add\.test\.mjs \|/);
  });

  test('R4 package base: a test edited and committed after wl new, before wl req --check declares the check, is flagged', () => {
    const repo = addRepo();
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    fs.writeFileSync(path.join(repo, 'tests', 'add.test.mjs'), WEAK_TEST);
    git(repo, 'commit', '-qam', 'loosen the test');
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout);
    assert.match(v.stdout, /\nexisting tests changed since WP-1 was created: tests\/add\.test\.mjs\./);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(close.stdout, /; existing tests changed since WP-1 was created: tests\/add\.test\.mjs \|/);
  });

  test("R4 package base: with no base recorded, the comparison starts at the check's baseline", () => {
    const repo = addRepo();
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    store.update(pathsOf(repo), (L) => { delete L.packages[0].base; }); // made outside git, or by an older wl
    fs.appendFileSync(path.join(repo, 'tests', 'add.test.mjs'), '// changed before the check\n');
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout);
    assert.doesNotMatch(v.stdout, /existing tests changed/);
    fs.appendFileSync(path.join(repo, 'tests', 'add.test.mjs'), '// changed after the check\n');
    const w = wl(['verify', 'R1', '--run']);
    assert.equal(w.code, 0, w.stdout);
    assert.match(w.stdout, /\nexisting tests changed since the check was declared: tests\/add\.test\.mjs\./);
  });

  test('R4 package base: close compares from the base where a pass recorded its comparison from the baseline (as an older wl did)', () => {
    const repo = addRepo();
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Negatives']).code, 0);
    fs.writeFileSync(path.join(repo, 'tests', 'add.test.mjs'), WEAK_TEST);
    assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    assert.equal(wl(['verify', 'R1', '--run']).code, 0);
    store.update(pathsOf(repo), (L) => {
      const r = L.packages[0].requirements[0];
      r.evidence.at(-1).test_edits = { files: [], deleted: [], count: 0, since: r.baseline.tree }; // the baseline already held the edit
    });
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(close.stdout, /; existing tests changed since WP-1 was created: tests\/add\.test\.mjs \|/);
  });

  test("R4 test files: test/, spec/, *.spec.*, *_spec.* and test_*.py (pytest's) are test files too", () => {
    for (const p of ['test/parse.js', 'src/app.spec.ts', 'spec/models/user_spec.rb', 'test_parse.py', 'tests/test_parse.py', 'lib/parse_spec.js',
      'packages/core/test/helpers.mjs', 'spec/spec_helper.rb', 'app/test_utils.py']) {
      assert.equal(evidence.isTestPath(p), true, p);
    }
    for (const p of ['src/testing.js', 'latest.js', 'contest/x.js', 'testsuite/x.js', 'respec/x.js', 'inspect/x.js', 'special.js', 'lib/protest_x.py', 'docs/spec.md', 'src/attest.js']) {
      assert.equal(evidence.isTestPath(p), false, p);
    }
  });

  // ---------- R5: the review brief ----------

  test('R5 review brief: each pass says what it proves (red → green, regression guard, no baseline recorded), its test count, and the existing tests changed', () => {
    const repo = repoWith({ 'tests/a.test.mjs': nodeTests('a one') });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Brief']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'x is tested', '--check', 'node --test tests/x.test.mjs']).code, 0); // no such file yet: red
    assert.equal(wl(['req', 'WP-1', 'the readme is there', '--check', 'test -f README.md']).code, 0); // already passing
    assert.equal(wl(['req', 'WP-1', 'the notes file', '--check', 'test -f notes.md']).code, 0);
    store.update(pathsOf(repo), (L) => { delete L.packages[0].requirements[2].baseline; }); // declared before wl kept baselines
    fs.writeFileSync(path.join(repo, 'tests', 'x.test.mjs'), nodeTests('x one'));
    fs.writeFileSync(path.join(repo, 'notes.md'), 'notes\n');
    fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// changed\n');
    for (const r of ['R1', 'R2', 'R3']) assert.equal(wl(['verify', r, '--run']).code, 0, r);
    const b = wl(['render', '--review', 'WP-1']);
    assert.equal(b.code, 0, b.stderr);
    const edited = '; existing tests changed since [^:\\n]+: tests/a\\.test\\.mjs$';
    assert.match(b.stdout, new RegExp(`^ {2}- What the pass proves: red → green \\(exit 1 when declared\\); 1 test ran \\(node:test\\)${edited}`, 'm'));
    assert.match(b.stdout, new RegExp(`^ {2}- What the pass proves: ${esc(GUARD)}; no test count recognised${edited}`, 'm'));
    assert.match(b.stdout, new RegExp(`^ {2}- What the pass proves: no baseline recorded \\(its check was declared before wl kept baselines\\); no test count recognised${edited}`, 'm'));
    // the run itself is still said, as before
    assert.match(b.stdout, /^ {2}- Evidence: tested: exited 0 at .* UTC, on snapshot `[0-9a-f]{12}` \(uncommitted changes on `[0-9a-f]{12}`\), tree `[0-9a-f]{12}`; tree current$/m);
  });

  test("R5 review brief: an ask shows the agent's last message before it, masked, cut to its last 1,500 characters, and marked as the agent's words", () => {
    const h = hostSession('997071');
    h.owner('Plan the importer first.');
    h.agent('Here is the plan: read the CSV, skip bad rows, log them. The fixture key is api_key=abcd1234efgh5678ijkl, kept out of the log. Shall I start now?');
    h.agent('SUBAGENT-TEXT from a subagent', { isSidechain: true });
    h.agent([{ type: 'tool_use', id: 'toolu_r7_1', name: 'Bash', input: { command: 'ls' } }]);
    h.owner('Yes, start now');
    h.agent(`START-MARKER ${'x'.repeat(2000)} the last part: should the importer read Excel too? END-QUESTION`);
    h.owner('No, CSV only.');
    h.owner('And keep the log short.'); // right after another message of the owner's: it answers nothing the agent said
    assert.equal(h.wl('sweep').code, 0);
    assert.equal(h.wl('new', 'Importer', '--from', 'A-1,A-2,A-3,A-4').code, 0);
    assert.equal(h.wl('req', 'WP-1', 'imports CSV').code, 0);
    const r = h.wl('render', '--review', 'WP-1');
    assert.equal(r.code, 0, r.stderr);
    const b = r.stdout;
    // A-2 answered the plan: after the owner's words, fenced, masked
    assert.ok(b.includes(`> Yes, start now\n\n${agentLabel('A-2')}\n\n\`\`\`text\nHere is the plan: read the CSV, skip bad rows, log them. The fixture key is api_key=«masked», kept out of the log. Shall I start now?\n\`\`\`\n`), b);
    assert.doesNotMatch(b, /abcd1234efgh5678ijkl|SUBAGENT-TEXT/);
    // A-3: a long message, cut to its end
    const i = b.indexOf(`> No, CSV only.\n\n${agentLabel('A-3', true)}\n\n`);
    assert.ok(i > 0, b);
    assert.match(b.slice(i), /^[^\n]*\n\n[^\n]*\n\n```text\n…x+ the last part: should the importer read Excel too\? END-QUESTION\n```\n/);
    assert.doesNotMatch(b, /START-MARKER/);
    // nothing before the owner's first message, and nothing for one right after another of theirs
    assert.ok(!b.includes(agentLabel('A-1')) && !b.includes(agentLabel('A-4')), b);
  });

  test("R5 review brief: no agent message is shown where wl can't find it reliably: an ask added with wl add, or one whose transcript event does not hold its words", () => {
    const h = hostSession('997072');
    h.owner('Add the importer.');
    const agentEvent = h.agent('Shall I also add the exporter?');
    h.owner('Yes, add it too.');
    assert.equal(h.wl('sweep').code, 0);
    assert.equal(h.wl('add', 'From the review page: CSV only.').code, 0);
    assert.equal(h.wl('new', 'Importer', '--from', 'A-1,A-2,A-3').code, 0);
    // a record whose event id leads to an event that is not its words (the agent's own message)
    store.update(pathsOf(h.repo), (L) => { L.asks[1].uuid = agentEvent; });
    const b = h.wl('render', '--review', 'WP-1').stdout;
    assert.match(b, /^> Yes, add it too\.$/m);
    for (const id of ['A-1', 'A-2', 'A-3']) assert.ok(!b.includes(agentLabel(id)), `${id}:\n${b}`);
  });

  // ---------- R15: another command than the declared check ----------

  test('R15 another command: on a verified requirement, wl verify --run "<other command>" says it stays verified by its declared check', () => {
    const repo = gitRepo('wl-r7-');
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Readme']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'the readme is there', '--check', 'test -f README.md']).code, 0);
    assert.equal(wl(['verify', 'R1', '--run']).code, 0);
    const x = wl(['verify', 'R1', '--run', 'ls README.md']);
    assert.match(x.stdout, /^WP-1\/R1: "ls README\.md" exited 0, recorded as extra evidence; it is not the declared check \(test -f README\.md\)\. WP-1\/R1 stays verified by its declared check\b/);
    assert.doesNotMatch(x.stdout, /not verified/);
    assert.equal(reqOf(repo).state, 'verified');
    // the code changed since that pass: still marked verified, and the pass is for other code
    fs.writeFileSync(path.join(repo, 'more.txt'), 'more\n');
    const y = wl(['verify', 'R1', '--run', 'ls README.md']);
    assert.match(y.stdout, /WP-1\/R1 stays verified by its declared check, but that pass ran on other code than this run: re-run the check before closing: wl verify WP-1\/R1 --run/);
    assert.doesNotMatch(y.stdout, /not verified/);
  });

  test('R15 another command: on a requirement that is not verified, it still says so and how to run the check', () => {
    const repo = gitRepo('wl-r7-');
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Feature']).code, 0);
    assert.equal(wl(['req', 'WP-1', 'the feature file', '--check', 'test -f feature.txt']).code, 0);
    const x = wl(['verify', 'R1', '--run', 'ls README.md']);
    assert.equal(x.code, 1);
    assert.match(x.stdout, /^WP-1\/R1: "ls README\.md" exited 0, recorded as extra evidence; it is not the declared check \(test -f feature\.txt\), so WP-1\/R1 is not verified\. Run the check: wl verify WP-1\/R1 --run/);
  });

  // ---------- R16: --min-tests and --expect ----------

  test('R16 --min-tests: a pass with fewer tests than N, or with no test count recognised, is not verified, and says why', () => {
    const repo = repoWith({ 'tests/c.test.mjs': nodeTests('one', 'two') });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Counted']).code, 0);
    const r = wl(['req', 'WP-1', 'three tests', '--check', 'node --test tests/c.test.mjs', '--min-tests', '3']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(reqOf(repo).min_tests, 3);
    assert.match(r.stdout, /\nBaseline: red \(2 tests ran, fewer than the check's --min-tests 3: exit 0, /);
    assert.equal(wl(['done', 'R1']).code, 0);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 1, v.stdout);
    assert.match(v.stdout, /^WP-1\/R1 NOT verified: node --test tests\/c\.test\.mjs exited 0 in \d+ ms, but 2 tests ran, fewer than the check's --min-tests 3\. It stays implemented\./);
    fs.writeFileSync(path.join(repo, 'tests', 'c.test.mjs'), nodeTests('one', 'two', 'three'));
    const ok = wl(['verify', 'R1', '--run']);
    assert.equal(ok.code, 0, ok.stdout);
    assert.match(ok.stdout, /\nred → green: .*; 3 tests ran \(node:test\), at least 3 needed\./);
    // no test summary wl knows: not verified under --min-tests
    assert.equal(wl(['req', 'WP-1', 'the readme is there', '--check', 'test -f README.md', '--min-tests', '1']).code, 0);
    const none = wl(['verify', 'R2', '--run']);
    assert.equal(none.code, 1, none.stdout);
    assert.match(none.stdout, /^WP-1\/R2 NOT verified: test -f README\.md exited 0 in \d+ ms, but no test count was recognised, and the check has --min-tests 1\./);
  });

  test('R16 --expect: a line of the whole output must match, beyond the 2 KB tail too; the line is kept masked, the output never', () => {
    const filler = "for (let i = 0; i < 200; i++) console.log('filler line ' + i + ' of the output');\n";
    const repo = repoWith({ 'out.mjs': filler });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Marker']).code, 0);
    const r = wl(['req', 'WP-1', 'prints the marker', '--check', 'node out.mjs', '--expect', '^R16 marker ok']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(reqOf(repo).expect, '^R16 marker ok');
    assert.match(r.stdout, /\nBaseline: red \(no output line matched the check's --expect \/\^R16 marker ok\/: exit 0, /);
    assert.equal(wl(['done', 'R1']).code, 0);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 1, v.stdout);
    assert.match(v.stdout, /but no output line matched the check's --expect \/\^R16 marker ok\/\. It stays implemented\./);
    // the marker in the middle of 200 lines: outside both the beginning and the end that are kept
    const half = filler.replace('i < 200', 'i < 100');
    fs.writeFileSync(path.join(repo, 'out.mjs'), `${half}console.log('R16 marker ok api_key=abcd1234efgh5678ijkl');\n${half}`);
    const ok = wl(['verify', 'R1', '--run']);
    assert.equal(ok.code, 0, ok.stdout);
    const run = reqOf(repo).evidence.at(-1).run;
    assert.deepEqual(run.expect, { pattern: '^R16 marker ok', matched: true, line: 'R16 marker ok api_key=«masked»' });
    assert.match(run.out_tail, /bytes cut from the middle/);
    assert.doesNotMatch(run.out_tail, /R16 marker/);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'), /abcd1234efgh5678ijkl/);
  });

  test("R16 contract: --min-tests and --expect are part of the check: a first declaration needs no words, changing or removing one needs the owner's words or a reviewer's ref, shown to the owner", () => {
    const repo = repoWith({ 'tests/c.test.mjs': nodeTests('one', 'two', 'three') });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Contract']).code, 0);
    const declared = wl(['req', 'WP-1', 'two tests', '--check', 'node --test tests/c.test.mjs', '--min-tests', '2']);
    assert.equal(declared.code, 0, declared.stderr);
    const refused = wl(['req', 'WP-1/R1', '--min-tests', '3']);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /R1 already has a declared --min-tests; changing it needs --owner "<the owner's words>" or --reviewer "<review ref>"/);
    assert.equal(wl(['req', 'WP-1/R1', '--min-tests', '0']).code, 1, 'removing it is a change too');
    const changed = wl(['req', 'WP-1/R1', '--min-tests', '3', '--reviewer', 'review round 7']);
    assert.equal(changed.code, 0, changed.stderr);
    assert.equal(reqOf(repo).min_tests, 3);
    assert.match(wl(['status']).stdout, /changed the contract of WP-1\/R1, 'reviewer: review round 7' \[--min-tests: "2" → "3"\]/);
    // a first declaration with its check, through WP-n/Rn: no words needed
    assert.equal(wl(['req', 'WP-1', 'the pass line']).code, 0);
    const first = wl(['req', 'WP-1/R2', '--check', 'node --test tests/c.test.mjs', '--expect', '^# pass [1-9]']);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(reqOf(repo, 1).expect, '^# pass [1-9]');
    assert.match(wl(['req', 'WP-1/R2', '--expect', '^# pass 3$']).stderr, /R2 already has a declared --expect; changing it needs --owner/);
    // refused: a pattern that is not a regex, a count that is not a whole number, either without a check
    for (const args of [
      ['req', 'WP-1', 'bad pattern', '--check', 'node --test tests/c.test.mjs', '--expect', '('],
      ['req', 'WP-1', 'bad count', '--check', 'node --test tests/c.test.mjs', '--min-tests', 'two'],
      ['req', 'WP-1', 'no check', '--min-tests', '2'],
      ['req', 'WP-1', 'no check either', '--expect', 'ok'],
    ]) {
      const x = wl(args);
      assert.equal(x.code, 1, `${args.join(' ')}: ${x.stdout}`);
      assert.match(x.stderr, /--min-tests|--expect/, args.join(' '));
    }
  });

  test('R16 shown: wl status, its JSON, the close table, the review brief, wl help and the skill name --min-tests and --expect', () => {
    const repo = repoWith({ 'tests/c.test.mjs': nodeTests('one', 'two', 'three') });
    const wl = wlIn(repo);
    assert.equal(wl(['new', 'Shown']).code, 0);
    const declared = wl(['req', 'WP-1', 'three tests', '--check', 'node --test tests/c.test.mjs', '--min-tests', '3', '--expect', '^# pass [1-9]']);
    assert.equal(declared.code, 0, declared.stderr);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout);
    const terms = 'at least 3 tests and an output line matching /^# pass [1-9]/';
    assert.match(wl(['status']).stdout, new RegExp(`^ {2}R1 verified +three tests · tested: [^\\n]* · the check needs ${esc(terms)}$`, 'm'));
    const j = JSON.parse(wl(['status', '--json']).stdout).packages[0].requirements[0];
    assert.deepEqual([j.min_tests, j.expect], [3, '^# pass [1-9]']);
    const brief = wl(['render', '--review', 'WP-1']).stdout;
    assert.match(brief, new RegExp(`^ {2}- Check: \`node --test tests/c\\.test\\.mjs\`; a pass must also show at least 3 tests and an output line matching \`/\\^# pass \\[1-9\\]/\`$`, 'm'));
    const met = '3 tests ran (node:test), at least 3 needed; an output line matched /^# pass [1-9]/: "# pass 3"';
    assert.match(brief, new RegExp(`^ {2}- What the pass proves: ${esc(GUARD)}; ${esc(met)}$`, 'm'));
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(close.stdout, new RegExp(`\\| R1 \\| verified \\| tested: [^|]*\\| ${esc(GUARD)}; ${esc(met)} \\|`));
    const help = wl(['help']).stdout;
    assert.ok(help.includes('--min-tests N') && help.includes('--expect "<regex>"'), help);
    const skill = fs.readFileSync(path.join(ROOT, 'skills', 'work-ledger', 'SKILL.md'), 'utf8');
    assert.ok(skill.includes('--min-tests') && skill.includes('--expect'), 'the skill says what they do');
  });
});
