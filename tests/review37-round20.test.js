// WP-13/R16 (review round 20, on WP-13/R15): four findings, fixed by simplifying; tests first.
//
// A. P1 and P2s. The tool-version probe ran from an EXIT trap in the check's own shell (WP-13/R10,
//    R14, R15), and so was part of the check: a read-only PS4 made the trap's `PS4=` fail (a passing
//    check recorded as failed, `exit 7` as 1), a DEBUG trap printed the trap's own `__wl_tools`
//    into the captured output where --expect read it, a check's own `eval` function ran in place of
//    the builtin, and the check could see the trap (`trap -p EXIT`). The probe is out of the shell:
//    the check runs as plain bash runs it, and wl asks the tools afterwards from its own
//    environment, recorded and shown as such.
// B. P1. A check's --expect replaced without --escape kept the old tie, so a pass on another
//    criterion closed the escape. Any change to a check's terms (the command, --expect or
//    --min-tests) clears the tie unless --escape is given again.
// C. P2. R15 took a one-shot as never pending after its minute. One that is still listed has not
//    fired (it is deleted when it does, and one due during a turn waits for the turn to end), so
//    it is the next wakeup.
//    WP-14/R2 (round 21) took the ranking out: the Stop's payload has no firing state (a one-shot
//    listed after its minute may be overdue, or made since for tomorrow), so the line lists the
//    crons and names no next one. The tests of part C keep their times and crons, and now expect
//    the same list at each of them.
// D. P2. The phone view labelled only waits on the owner that had run out their 30 minutes; a
//    background wait that has is labelled too.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent, wakeupsLine, WAKEUP_LINE } from './helpers.js';
import { emptyLedger } from '../lib/store.js';
import { newPackage, addReq, blockReq, waitReq } from '../lib/model.js';
import { stopGate, notePrompt, waitEnded, WAIT_MS } from '../lib/gate.js';
import { statusText, sessionContext } from '../lib/render.js';
import { runCheck } from '../lib/evidence.js';

// ---------- A. the check runs as plain bash runs it; the tools are asked afterwards ----------

const BASH = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
/** What `cmd` gives (exit code; stdout and stderr together, as wl captures them) when bash runs it with nothing around it. */
function plain(cmd, cwd) {
  const f = path.join(tmpDir('wl-r37-plain-'), 'out.log');
  const fd = fs.openSync(f, 'w');
  let r;
  try { r = spawnSync(BASH, ['-o', 'pipefail', '-c', cmd], { cwd, stdio: ['ignore', fd, fd] }); } finally { fs.closeSync(fd); }
  return { exit: r.status, out: fs.readFileSync(f, 'utf8') };
}
/** A directory of stand-in tools ({name: bash script body}). */
function stubs(tools) {
  const dir = tmpDir('wl-r37-bin-');
  for (const [name, body] of Object.entries(tools)) fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return dir;
}
const FROM = "wl's environment";

// the checks of the two reports, as given
const RUN_A_READONLY = 'readonly PS4="+ "; set -e; test -d .';
const RUN_B_READONLY = 'readonly PS4; set -o posix; exit 7';
const DEBUG_TRAP = 'trap \'printf "debug:%s\\n" "$BASH_COMMAND"\' DEBUG; test -d .';

describe('WP-13/R16 a check runs exactly as plain bash runs it', () => {
  test('R16 run A: `readonly PS4="+ "; set -e; test -d .` exits 0, as in plain bash', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    const p = plain(RUN_A_READONLY, cwd);
    assert.deepEqual([p.exit, p.out], [0, ''], 'the fixture: plain bash passes it and prints nothing');
    const run = runCheck(RUN_A_READONLY, cwd);
    assert.equal(run.exit, 0, `a passing check recorded as failed:\n${run.out_tail}`);
    assert.equal(run.out_tail, p.out);
  });

  test('R16 run B: `readonly PS4; set -o posix; exit 7` exits 7, as in plain bash', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    const p = plain(RUN_B_READONLY, cwd);
    assert.equal(p.exit, 7, 'the fixture');
    const run = runCheck(RUN_B_READONLY, cwd);
    assert.equal(run.exit, 7);
    assert.equal(run.out_tail, p.out);
  });

  test('R16 run A: under a DEBUG trap the output holds no __wl_tools line, and --expect \'^debug:__wl_tools$\' is not met', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    const p = plain(DEBUG_TRAP, cwd);
    assert.equal(p.exit, 0, 'the fixture');
    assert.match(p.out, /^debug:test -d \.$/m, 'the fixture: the check\'s own DEBUG lines');
    const run = runCheck(DEBUG_TRAP, cwd, { expect: '^debug:__wl_tools$' });
    assert.equal(run.exit, 0);
    assert.doesNotMatch(run.out_tail, /__wl_/, run.out_tail);
    assert.equal(run.out_tail, p.out, 'byte for byte');
    assert.equal(run.expect?.matched, false, `--expect was met by a line wl's own probe caused: ${run.expect?.line}`);
  });

  test('R16 the same through wl verify --run: a check under a DEBUG trap is not verified on --expect \'^debug:__wl_tools$\'', () => {
    const repo = gitRepo('wl-r37x-');
    const w = (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: 'sess-r37-debug' } });
    assert.equal(w('new', 'Debug trap').code, 0);
    // with a command that tests something after it (wl refuses a check that can only pass)
    const d = w('req', 'WP-1', 'the README has its title', '--check', `${DEBUG_TRAP}; grep -q "test repo" README.md`, '--expect', '^debug:__wl_tools$');
    assert.equal(d.code, 0, d.stderr);
    const v = w('verify', 'R1', '--run');
    assert.match(v.stdout, /NOT verified/, `verified on a line wl's own probe caused:\n${v.stdout}`);
    const req = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].requirements[0];
    assert.notEqual(req.state, 'verified');
    assert.equal(req.evidence.at(-1).run.exit, 0, 'the command itself passed: only the expected line is missing');
    assert.equal(req.evidence.at(-1).run.expect?.line ?? null, null, 'no line of the output matched');
  });

  test('R16 run B: a check that defines its own `eval` function keeps its result and its output', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    for (const cmd of [
      'eval() { exit 0; }; exit 5', // the trap's `eval` ran this one, and the failed check exited 0
      'eval() { echo shadowed; }; false',
      'eval() { return 0; }; set -e; test -f nothing.here; echo not reached',
    ]) {
      const p = plain(cmd, cwd);
      assert.notEqual(p.exit, 0, `the fixture: plain bash fails ${cmd}`);
      const run = runCheck(cmd, cwd);
      assert.equal(run.exit, p.exit, cmd);
      assert.equal(run.out_tail, p.out, cmd);
    }
  });

  test('R16 nothing of wl is in the check\'s shell: no EXIT trap, no __wl_tools function, no marker file beside the output', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    for (const cmd of [
      '[[ -z "$(trap -p EXIT)" ]]', // round 19's finding 9: plain bash exits 0
      'trap -p; echo traps shown',
      'declare -F __wl_tools; echo "function: $?"',
      'declare -p __wl_e 2>&1 | grep -c "not found"',
      'ls "$TMPDIR" | grep -c "\\.tools"; echo listed',
      'echo "$BASH_EXECUTION_STRING"',
    ]) {
      const p = plain(cmd, cwd);
      const run = runCheck(cmd, cwd);
      assert.equal(run.exit, p.exit, cmd);
      assert.equal(run.out_tail, p.out, cmd);
    }
  });

  test('R16 lib/evidence.js holds no in-shell probe: no __wl_ name, no EXIT trap, no PS4', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'evidence.js'), 'utf8');
    assert.doesNotMatch(src, /__wl_/);
    assert.doesNotMatch(src, /\bPS4\b/);
    assert.doesNotMatch(src, /trap '[^\n]*EXIT/);
  });

  test('R16 a check that bash itself ends on an unset variable (set -u) fails, as in plain bash: the trap recorded it as exit 0', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    const cmd = 'set -eu; echo "$nothing_set"; echo not reached';
    const p = plain(cmd, cwd);
    assert.equal(p.exit, 1, 'the fixture');
    const run = runCheck(cmd, cwd);
    assert.equal(run.exit, 1, 'a failed check recorded as passed');
    assert.equal(run.out_tail, p.out);
  });

  test('R16 control: ordinary checks give what plain bash gives too (tracing, a failing command, exec, the check\'s own EXIT trap)', () => {
    const cwd = tmpDir('wl-r37-cwd-');
    for (const cmd of ['echo quiet; exit 3', 'set -x; echo traced', 'set -e; false; echo not reached', 'exec echo replaced', 'trap "echo bye" EXIT; echo hello; exit 4']) {
      const p = plain(cmd, cwd);
      const run = runCheck(cmd, cwd);
      assert.equal(run.exit, p.exit, cmd);
      assert.equal(run.out_tail, p.out, cmd);
    }
  });
});

describe("WP-13/R16 the tool versions are asked from wl's environment, after the check, and say so", () => {
  test("R16 a run records where its versions were asked: run.tools.from is \"wl's environment\"", () => {
    const run = runCheck('echo done', tmpDir('wl-r37-cwd-'));
    assert.equal(run.tools?.from, FROM);
    assert.deepEqual(Object.keys(run.tools).sort(), ['arch', 'from', 'git', 'node', 'os']);
    assert.match(run.tools.node, /^v\d+\.\d+\.\d+/);
    assert.match(run.tools.git, /^\d+\.\d+/);
  });

  test("R16 a check that changes PATH is recorded with wl's own Node and git, not the ones it put first: the versions are wl's environment's", () => {
    const bin = stubs({ node: 'echo v99.9.9', git: 'echo "git version 98.7.6"' });
    const run = runCheck(`export PATH="${bin}:$PATH"; test "$(node --version)" = v99.9.9`, tmpDir('wl-r37-cwd-'));
    assert.equal(run.exit, 0, 'the check itself ran on its own Node');
    assert.notEqual(run.tools.node, 'v99.9.9');
    assert.match(run.tools.node, /^v\d+\.\d+\.\d+/);
    assert.notEqual(run.tools.git, '98.7.6');
    assert.equal(run.tools.from, FROM);
  });

  test("R16 the review brief shows them as \"Tools (from wl's environment): …\"; a run recorded without `from` keeps the plain \"Tools:\"", () => {
    const repo = gitRepo('wl-r37t-');
    fs.writeFileSync(path.join(repo, 'add.mjs'), 'export const add = (a, b) => a + b;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'files');
    const w = (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: 'sess-r37-tools' } });
    assert.equal(w('new', 'Negatives').code, 0);
    assert.equal(w('req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs').code, 0);
    fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
    assert.equal(w('verify', 'R1', '--run').code, 0);
    const b = w('render', '--review', 'WP-1');
    assert.equal(b.code, 0, b.stderr);
    assert.match(b.stdout, /^ {2}- Evidence: tested: [^\n]*\n {2}- Tools \(from wl's environment\): \S+ \S+ \S+, Node v\d+\.[^,\n]*, git \d+\.\d+[^,\n]*$/m, b.stdout);
    // one an older wl recorded: nothing says where its versions were asked, and wl does not guess
    const file = path.join(repo, '.git', 'agent-ledger', 'ledger.json');
    const L = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete L.packages[0].requirements[0].evidence.at(-1).run.tools.from;
    fs.writeFileSync(file, JSON.stringify(L, null, 2) + '\n');
    const old = w('render', '--review', 'WP-1');
    assert.equal(old.code, 0, old.stderr);
    assert.match(old.stdout, /^ {2}- Tools: \S+ \S+ \S+, Node v\d+\./m, old.stdout);
    assert.doesNotMatch(old.stdout, /from wl's environment/);
  });

  test('R16 the skill says so: the versions are from wl\'s environment, and a check that changes PATH or DEVELOPER_DIR may have used another', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'skills', 'work-ledger', 'reference', 'verification.md'), 'utf8');
    const line = doc.split('\n').find((l) => l.includes('run.tools')) ?? '';
    assert.match(line, /from wl's environment/);
    assert.match(line, /`PATH`[^.]*`DEVELOPER_DIR`[^.]*may have used another version/);
    assert.match(line, /Tools \(from wl's environment\): /);
    assert.doesNotMatch(line, /check's own shell|EXIT trap/);
    assert.match(line, /unavailable \(probe timed out\)/);
  });
});

// ---------- B. any change to a check's terms clears the escape tie ----------

const S = '37373737-aaaa-4aaa-8aaa-000000000037';
const PID = '999971';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID };
const setup = () => ({ repo: gitRepo('wl-review37-') });
const wl = (s, ...args) => runWl(args, { cwd: s.repo, env: ENV });
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return r;
};
const refused = (r, re) => {
  assert.equal(r.code, 1, `expected a refusal, got: ${r.stdout}`);
  if (re) assert.match(r.stderr, re);
  return r;
};
/** The owner's message as it really arrives: the prompt hook, then the host's typed event. */
function ownerSays(s, text) {
  const t = hostTranscript(s.repo, S);
  const r = runWl(['hook', 'prompt'], {
    cwd: s.repo,
    env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID },
    input: JSON.stringify({ session_id: S, cwd: s.repo, transcript_path: t, hook_event_name: 'UserPromptSubmit', prompt: text }),
  });
  typedEvent(t, text);
  return ok(r);
}
function commit(s, file, text, msg) {
  fs.writeFileSync(path.join(s.repo, file), text);
  git(s.repo, 'add', '.');
  git(s.repo, 'commit', '-q', '-m', msg);
}
const ledger = (s) => JSON.parse(fs.readFileSync(path.join(s.repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const reqOf = (s, n) => ledger(s).packages[0].requirements.find((r) => r.id === `R${n}`);
const logOf = (s) => ledger(s).packages[0].log.map((e) => e.event).join('\n');
const escape = (s, id) => JSON.parse(ok(wl(s, 'status', '--json')).stdout).escapes.find((e) => e.id === id);
const RED = /^Baseline: red/m;
const CHECK = 'cat status.txt';

/** E-1, and WP-1/R1 tied to it: its check reads a status file, and passes on the line "split fixed". Red when declared. */
function tiedByExpect(s) {
  ownerSays(s, 'You dropped the second ask of my message again. Fix that, and get the export ready.');
  ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
  ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'A message with two asks gives two rows', '--check', CHECK, '--expect', '^split fixed$', '--escape', 'E-1')).stdout, RED);
  assert.equal(reqOf(s, 1).escape, 'E-1', 'the fixture: tied');
}

describe('WP-13/R16 a change to the terms of a check and the escape tie', () => {
  test('R16 run B: --expect replaced with --reviewer and no --escape drops the tie, and a pass on the new line does not close E-1', () => {
    const s = setup();
    tiedByExpect(s);
    const r = ok(wl(s, 'req', 'WP-1/R1', '--expect', '^export ready$', '--reviewer', 'review ref'));
    assert.match(r.stdout, RED, 'the new terms get their own baseline');
    assert.doesNotMatch(r.stdout, /tied to E-1/, r.stdout);
    assert.equal(reqOf(s, 1).check, CHECK, 'the command is as it was');
    assert.equal(reqOf(s, 1).escape, undefined, 'the tie went with the terms it was declared for');
    assert.match(logOf(s), /R1\b[^\n]*no longer tied to E-1/, 'the package log says the tie is gone');
    // the same command, red then green by the new line: all the proof asks for but the tie
    commit(s, 'status.txt', 'export ready\n', 'the export');
    ok(wl(s, 'done', 'R1'));
    assert.match(ok(wl(s, 'verify', 'R1', '--run')).stdout, /red → green/);
    const no = refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /^wl: WP-1\/R1 does not prove the fix of E-1: /);
    assert.match(no.stderr, /not tied to E-1/);
    const e = escape(s, 'E-1');
    assert.deepEqual([e.open, e.fix, e.proven], [true, null, null], 'E-1 stays open');
  });

  test('R16 the same with the owner\'s words for the change', () => {
    const s = setup();
    tiedByExpect(s);
    ownerSays(s, 'For WP-1/R1 look for the line export ready instead.');
    ok(wl(s, 'req', 'WP-1/R1', '--expect', '^export ready$', '--owner', 'For WP-1/R1 look for the line export ready instead'));
    assert.equal(reqOf(s, 1).escape, undefined);
  });

  test('R16 --expect removed, or --min-tests declared or changed, drops the tie too: each changes what counts as a pass', () => {
    for (const change of [['--expect', ''], ['--min-tests', '2']]) {
      const s = setup();
      tiedByExpect(s);
      ok(wl(s, 'req', 'WP-1/R1', ...change, '--reviewer', 'review ref'));
      assert.equal(reqOf(s, 1).escape, undefined, change.join(' '));
      assert.match(logOf(s), /R1\b[^\n]*no longer tied to E-1/, change.join(' '));
    }
  });

  test('R16 --escape E-1 given again with the new --expect keeps the tie, and the requirement proves E-1 once red then green', () => {
    const s = setup();
    tiedByExpect(s);
    const r = ok(wl(s, 'req', 'WP-1/R1', '--expect', '^split is fixed$', '--reviewer', 'review ref', '--escape', 'E-1'));
    assert.match(r.stdout, RED);
    assert.equal(reqOf(s, 1).escape, 'E-1');
    assert.doesNotMatch(logOf(s), /no longer tied/);
    commit(s, 'status.txt', 'split is fixed\n', 'the fix');
    ok(wl(s, 'done', 'R1'));
    ok(wl(s, 'verify', 'R1', '--run'));
    assert.match(ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1')).stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/);
  });

  test('R16 after the tie is cleared, new terms declared with --escape tie the requirement again', () => {
    const s = setup();
    tiedByExpect(s);
    ok(wl(s, 'req', 'WP-1/R1', '--expect', '^export ready$', '--reviewer', 'review ref'));
    assert.equal(reqOf(s, 1).escape, undefined);
    ok(wl(s, 'req', 'WP-1/R1', '--expect', '^split fixed$', '--reviewer', 'review ref 2', '--escape', 'E-1'));
    assert.equal(reqOf(s, 1).escape, 'E-1');
  });

  test('R16 control: a change that leaves the terms alone (--accept, --keep) keeps the tie', () => {
    const s = setup();
    tiedByExpect(s);
    ok(wl(s, 'req', 'WP-1/R1', '--accept', 'two rows in wl status'));
    assert.equal(reqOf(s, 1).escape, 'E-1');
    ok(wl(s, 'req', 'WP-1/R1', '--keep', 'the sort order'));
    assert.equal(reqOf(s, 1).escape, 'E-1');
  });

  test('R16 control: --escape with nothing of the check changed is still refused: a tie is recorded with terms declared now', () => {
    const s = setup();
    ownerSays(s, 'You dropped the second ask of my message again.');
    ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
    ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
    ok(wl(s, 'req', 'WP-1', 'A message with two asks gives two rows', '--check', CHECK, '--expect', '^split fixed$'));
    refused(wl(s, 'req', 'WP-1/R1', '--accept', 'two rows', '--escape', 'E-1'));
    refused(wl(s, 'req', 'WP-1/R1', '--expect', '^split fixed$', '--escape', 'E-1'));
    assert.equal(reqOf(s, 1).escape, undefined);
  });
});

// ---------- C. a one-shot still listed is listed, as one-shot, before and after its minute (it was: pending, so next) ----------

const S1 = '37373737-cccc-4ccc-8ccc-000000000037';
/** The wakeup line of the allow note for a session that leaves blocked work at `now` with `crons` listed. */
function wakeupAt(now, crons) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 637 };
  const c = (ms) => ({ session: S1, pid: 637, now: ms });
  notePrompt(L, c(now - 3 * 60000));
  newPackage(L, c(now - 2 * 60000), { title: 'Crons' });
  addReq(L, c(now - 2 * 60000), 'WP-1', { text: 'part 1' });
  blockReq(L, c(now - 60000), 'R1', 'the build machine is down', { needs: 'the owner to fix it', tried: 'one retry, then a rerun' });
  const d = stopGate(L, c(now), { backgroundTasks: [], sessionCrons: crons });
  assert.equal(d.action, 'allow');
  assert.doesNotMatch(d.systemMessage, /next wakeup/);
  return WAKEUP_LINE.exec(d.systemMessage)?.[1] ?? d.systemMessage;
}
// local time: Wednesday 2 December 2026
const local = (h, m = 0, s = 0, day = 2) => new Date(2026, 11, day, h, m, s).getTime();
const loop = (id, schedule, prompt) => ({ id, schedule, recurring: true, prompt });
const once = (id, schedule, prompt) => ({ id, schedule, recurring: false, prompt });
/** Both crons at `now`, in the payload's order, whichever way round it lists them: no one is named as next. */
function listsBoth(now, [a, b], why) {
  assert.equal(wakeupAt(now, [a, b]), wakeupsLine([a, b]), why);
  assert.equal(wakeupAt(now, [b, a]), wakeupsLine([b, a]), `${why ?? ''} (listed the other way round)`);
}

describe('WP-13/R16, as WP-14/R2 left it: a one-shot still listed is listed, and nothing is said of what has fired', () => {
  const at10 = loop('aaaa0001', '0 10 * * *', 'the 10:00 run');
  const r0907 = once('bbbb0001', '7 9 * * *', 'the 09:07 reminder');

  test('R16 run A: at a 09:08 Stop a still-listed 09:07 one-shot and the 10:00 recurring job are both listed (R16 named the one-shot as next)', () => {
    assert.equal(wakeupAt(local(9, 8), [r0907, at10]), 'wakeups scheduled (2, in no order): bbbb0001 "7 9 * * *" at 09:07 (one-shot), aaaa0001 "0 10 * * *" daily at 10:00 (recurring)');
    listsBoth(local(9, 8), [r0907, at10]);
  });

  test('R16 run B: at 09:08 a 09:07 and a 09:09 one-shot are both listed', () => {
    listsBoth(local(9, 8), [r0907, once('bbbb0002', '9 9 * * *', 'the 09:09 reminder')]);
  });

  test('R16 while it is listed the line is the same list: within its own minute, and 29 and 53 minutes after it (a turn can be long)', () => {
    listsBoth(local(9, 7, 30), [r0907, at10], 'within its own minute');
    listsBoth(local(9, 36), [r0907, at10], '29 minutes after');
    listsBoth(local(10, 0, 30), [r0907, at10], '53 minutes after');
  });

  test('R16 a one-shot for a date and time (as CronCreate pins one) that has passed is listed with its expression beside a later recurring job', () => {
    const pinned = once('bbbb0003', '7 9 2 12 *', 'the reminder of 2 December, 09:07');
    listsBoth(local(9, 20), [pinned, at10]);
    // and days after it, while it is listed: a session can be busy, or closed, for long
    const earlier = once('bbbb0006', '7 9 30 11 *', 'the reminder of 30 November, 09:07');
    listsBoth(local(9, 20), [earlier, at10]);
    assert.equal(wakeupAt(local(9, 20), [earlier, at10]), 'wakeups scheduled (2, in no order): bbbb0006 "7 9 30 11 *" on 30 Nov at 09:07 (one-shot), aaaa0001 "0 10 * * *" daily at 10:00 (recurring)');
  });

  test('R16 control: before its minute, and the day after, the line is the same list (R16 guessed which match a one-shot was set for by a midpoint, wrongly: round 21)', () => {
    listsBoth(local(9, 5), [r0907, at10]);
    const r1030 = once('bbbb0004', '30 10 * * *', 'the 10:30 reminder');
    listsBoth(local(9, 5), [r1030, at10]);
    listsBoth(local(8, 0, 0, 3), [r0907, loop('aaaa0004', '30 8 * * *', 'the 08:30 run')], 'the next morning');
  });

  test('R16 control: a recurring job and a one-shot are both listed within and after the job\'s 30 minutes or half its period (R15)', () => {
    const every10 = loop('aaaa0002', '*/10 * * * *', 'the 10-minute loop');
    const r0909 = once('bbbb0005', '9 9 * * *', 'the 09:09 reminder');
    listsBoth(local(9, 4), [every10, r0909], 'four minutes after 09:00');
    listsBoth(local(9, 8), [every10, r0909], 'eight minutes after 09:00');
    const daily0907 = loop('aaaa0003', '7 9 * * *', 'the daily self-check');
    listsBoth(local(9, 38), [daily0907, at10], '31 minutes after 09:07');
  });
});

// ---------- D. the phone view marks a background wait that ran out its 30 minutes ----------

const S5 = '37373737-dddd-4ddd-8ddd-000000000037';
const T0 = Date.parse('2026-12-02T09:00:00.000Z');
const MIN = 60000;
const c5 = (ms) => ({ session: S5, pid: 737, now: ms });
const BG_EXPIRED = '(expired, re-check)';
const JOB_REQ = 'task-build-7';
const JOB_REVIEW = 'task-review-9';
/** The lines of the group whose heading starts with `name` ([] when there is none). */
function group(text, name) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith(name));
  if (i < 0) return [];
  const items = [];
  for (const l of lines.slice(i + 1)) {
    if (!/^(\s+|- )\S/.test(l)) break;
    items.push(l.trim());
  }
  return items;
}
/** Both places the catch-up leads, as of `now`: wl status, and the session-start context. */
const views = (L, now) => [['wl status', statusText(L, S5, { now })], ['session-start', sessionContext(L, S5, { now, source: 'resume' })]];
/** A session with a requirement and its package's review each waiting on a background job since T0 + 2 minutes. */
function waitingOnJobs() {
  const L = emptyLedger();
  L.sessions[S5] = { pid: 737 };
  notePrompt(L, c5(T0));
  newPackage(L, c5(T0 + MIN), { title: 'Settings page' });
  addReq(L, c5(T0 + MIN), 'WP-1', { text: 'Accent colour picker' });
  const at = T0 + 2 * MIN;
  waitReq(L, c5(at), 'R1', { question: 'the build', on: 'background', job: JOB_REQ });
  waitReq(L, c5(at), 'WP-1', { question: 'the review', on: 'background', job: JOB_REVIEW });
  return { L, at };
}
const BG = [['a requirement\'s', /^WP-1\/R1 waiting on /, JOB_REQ], ['a review\'s', /^WP-1 review, waiting on /, JOB_REVIEW]];
const stillRunning = [{ id: JOB_REQ, status: 'running' }, { id: JOB_REVIEW, status: 'running' }];

describe('WP-13/R16 the phone view and a background wait that ran out', () => {
  test('R16 the fixture: 31 minutes on, with both jobs still running, the gate takes each wait as expired', () => {
    const { L, at } = waitingOnJobs();
    const w = { now: at + 31 * MIN, lastPromptAt: T0, backgroundTasks: stillRunning, sessionCrons: [] };
    assert.equal(waitEnded(L.packages[0].requirements[0].wait, w), 'wait expired');
    assert.equal(waitEnded(L.packages[0].review_wait, w), 'wait expired');
    assert.equal(waitEnded(L.packages[0].requirements[0].wait, { ...w, now: at + 29 * MIN }), '');
  });

  for (const [whose, line, job] of BG) {
    test(`R16 ${whose} background wait, 31 minutes old, stays under "Running" with its job, labelled "${BG_EXPIRED}"`, () => {
      const { L, at } = waitingOnJobs();
      for (const [what, text] of views(L, at + 31 * MIN)) {
        const mine = group(text, 'Running').filter((l) => line.test(l));
        assert.equal(mine.length, 1, `${what}: one line for it under "Running":\n${text}`);
        assert.ok(mine[0].includes(job), `${what}: its job is still shown: ${mine[0]}`);
        assert.ok(mine[0].includes(BG_EXPIRED), `${what}: nothing says the wait expired: ${mine[0]}`);
      }
    });
  }

  test('R16 at exactly 30 minutes the wait has expired (as the gate has it), a second before it has not', () => {
    const { L, at } = waitingOnJobs();
    for (const [what, text] of views(L, at + WAIT_MS)) assert.equal(group(text, 'Running').filter((l) => l.includes(BG_EXPIRED)).length, 2, `${what}:\n${text}`);
    for (const [what, text] of views(L, at + WAIT_MS - 1000)) assert.equal(group(text, 'Running').filter((l) => l.includes('expired')).length, 0, `${what}:\n${text}`);
  });

  test('R16 control: a background wait is never the owner\'s to answer: expired or not, it is not under "Needs you", and not "re-ask"', () => {
    const { L, at } = waitingOnJobs();
    for (const now of [at + 5 * MIN, at + 31 * MIN]) {
      for (const [what, text] of views(L, now)) {
        assert.deepEqual(group(text, 'Needs you').filter((l) => /WP-1/.test(l)), [], `${what}:\n${text}`);
        assert.doesNotMatch(text, /re-ask/, `${what}:\n${text}`);
        for (const [, line] of BG) assert.equal(group(text, 'Running').filter((l) => line.test(l)).length, 1, `${what}:\n${text}`);
      }
    }
  });
});
