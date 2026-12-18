// WP-13/R15 (review round 19, on WP-13/R12, R13, R14 and R9): six findings, tests first.
//
// 1. P1 (N1). A check replaced without --escape kept the old check's tie (req.escape), so a
//    red-to-green check of something else closed the escape: `wl req WP-1/R1 --check 'test -f
//    export.ready' --reviewer 'review ref'` after `--check 'test -f split.fixed' --escape E-1`.
// 2. P2 (N2). R14 took every cron as pending for 30 minutes after its minute. The scheduler is late
//    by a part of the job's period only: a recurring job counts as pending for min(30 minutes, half
//    its period), a one-shot not at all. At 09:12 the 09:00 run of `0,20,40 9 * * *` has fired, and
//    a 09:13 one-shot is next; at 09:08 the 09:00 run of `*/10 * * * *` has, and a 09:09 one-shot is.
// 3. P2 (N3). The probe's EXIT trap turned tracing off with a traced `set +x`: a PS4 that runs a
//    command (to another descriptor) still ran for the trap's own lines and added
//    "trace:__wl_tools" to the check's captured output, where --expect reads it.
// 4. P2 (N4). An escape an older wl closed on words (`fix` set, `proven: false`) could not gain
//    proof: --escape refused it as already fixed.
// 5. P2. The phone view listed a wait on the owner that had run out its 30 minutes as "waiting on
//    you", the same as one that still holds, while the gate says "wait expired".
// 6. P3 (N5). The hook digest left out a symbolic link's own permission bits (lstat).
//
// Each test but those marked "control" fails on the code before the change.
//
// WP-13/R16 (round 20) changed two of these:
// - 2: a one-shot that is still listed has not fired (it is deleted when it does, and one due during
//   a turn waits for the turn to end), so it is pending after its minute too. The test that said
//   the opposite now says that.
// - 3: the probe is out of the check's shell (the versions are asked from wl's environment after the
//   check: run.tools.from). The tests stay: whatever PS4 does, the check's output is its own.
//
// WP-14/R2 (round 21) took the ranking of part 2 out: the Stop's payload has no firing state, so
// the line lists the crons and names no next one. The tests of part 2 keep their times and crons,
// and now expect the same list at each of them.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent, wakeupsLine, WAKEUP_LINE } from './helpers.js';
import { emptyLedger } from '../lib/store.js';
import { newPackage, addReq, addAsk, sortAsk, blockReq, waitReq } from '../lib/model.js';
import { stopGate, notePrompt, waitEnded, WAIT_MS } from '../lib/gate.js';
import { statusText, sessionContext } from '../lib/render.js';
import { runCheck } from '../lib/evidence.js';

const S = '36363636-aaaa-4aaa-8aaa-000000000036';
const PID = '999961';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID };
const setup = () => ({ repo: gitRepo('wl-review36-') });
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
const ledgerFile = (s) => path.join(s.repo, '.git', 'agent-ledger', 'ledger.json');
const ledger = (s) => JSON.parse(fs.readFileSync(ledgerFile(s), 'utf8'));
const reqOf = (s, n) => ledger(s).packages[0].requirements.find((r) => r.id === `R${n}`);
const status = (s) => JSON.parse(ok(wl(s, 'status', '--json')).stdout);
const escape = (s, id) => status(s).escapes.find((e) => e.id === id);
const RED = /^Baseline: red/m;

// ---------- 1. a replaced check does not inherit the escape tie (N1) ----------

/** E-1 (asks lost in a split), and WP-1/R1 tied to it by its check, `test -f split.fixed`, red when declared. */
function tiedRequirement(s) {
  ownerSays(s, 'You dropped the second ask of my message again. Fix that, and get the export ready.');
  ok(wl(s, 'escape', 'The second ask of a message was dropped.'));
  ok(wl(s, 'new', 'Split asks', '--from', 'A-1'));
  assert.match(ok(wl(s, 'req', 'WP-1', 'A message with two asks gives two rows', '--check', 'test -f split.fixed', '--escape', 'E-1')).stdout, RED);
  assert.equal(reqOf(s, 1).escape, 'E-1', 'the fixture: tied');
}

describe('WP-13/R15 a replaced check and the escape tie', () => {
  test('R15 the round-19 probe: the check replaced with --reviewer and no --escape is no longer tied, and its red-to-green pass does not close E-1', () => {
    const s = setup();
    tiedRequirement(s);
    const r = ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f export.ready', '--reviewer', 'review ref'));
    assert.match(r.stdout, RED, 'the replacement gets its own baseline');
    assert.doesNotMatch(r.stdout, /tied to E-1/, r.stdout);
    assert.equal(reqOf(s, 1).escape, undefined, 'the tie went with the check it was declared for');
    assert.match(ledger(s).packages[0].log.map((e) => e.event).join('\n'), /R1\b[^\n]*no longer tied to E-1/, 'the package log says the tie is gone');
    // the replacement, red then green on the current code: all the proof asks for but the tie
    commit(s, 'export.ready', 'yes\n', 'the export');
    ok(wl(s, 'done', 'R1'));
    assert.match(ok(wl(s, 'verify', 'R1', '--run')).stdout, /red → green/);
    const no = refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /^wl: WP-1\/R1 does not prove the fix of E-1: /);
    assert.match(no.stderr, /not tied to E-1/);
    const e = escape(s, 'E-1');
    assert.deepEqual([e.open, e.fix, e.proven], [true, null, null], 'E-1 stays open');
  });

  test('R15 the same with the owner\'s words for the change: the tie is cleared', () => {
    const s = setup();
    tiedRequirement(s);
    ownerSays(s, 'For WP-1/R1 check that the export is ready instead.');
    ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f export.ready', '--owner', 'For WP-1/R1 check that the export is ready instead'));
    assert.equal(reqOf(s, 1).escape, undefined);
  });

  test('R15 control: a check replaced with --escape E-1 given again stays tied, and proves E-1 once red then green', () => {
    const s = setup();
    tiedRequirement(s);
    const r = ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f split.done', '--reviewer', 'review ref', '--escape', 'E-1'));
    assert.match(r.stdout, RED);
    assert.equal(reqOf(s, 1).escape, 'E-1');
    commit(s, 'split.done', 'yes\n', 'the fix');
    ok(wl(s, 'done', 'R1'));
    ok(wl(s, 'verify', 'R1', '--run'));
    assert.match(ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1')).stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/);
    assert.equal(escape(s, 'E-1').proof.check, 'test -f split.done');
  });

  test('R15 after the tie is cleared, the escape\'s check can be declared on the requirement again with --escape', () => {
    const s = setup();
    tiedRequirement(s);
    ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f export.ready', '--reviewer', 'review ref'));
    assert.equal(reqOf(s, 1).escape, undefined);
    ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f split.fixed', '--reviewer', 'review ref 2', '--escape', 'E-1'));
    assert.equal(reqOf(s, 1).escape, 'E-1');
  });

  test('R15 control: a change that leaves the check alone (--accept) keeps the tie', () => {
    const s = setup();
    tiedRequirement(s);
    ok(wl(s, 'req', 'WP-1/R1', '--accept', 'two rows in wl status'));
    assert.equal(reqOf(s, 1).escape, 'E-1');
  });
});

// ---------- 2. a cron's period changes nothing in the line (it was: how long a cron counts as pending after its minute, N2) ----------

const S1 = '36363636-cccc-4ccc-8ccc-000000000036';
/** The wakeup line of the allow note for a session that leaves blocked work at `now` with `crons` listed. */
function wakeupAt(now, crons) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 536 };
  const c = (ms) => ({ session: S1, pid: 536, now: ms });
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

describe('WP-13/R15 and R16, as WP-14/R2 left them: the wakeup line lists a recurring job and a one-shot alike, fired or not', () => {
  const every20 = loop('eeee0001', '0,20,40 9 * * *', 'the 20-minute loop');
  const every10 = loop('eeee0002', '*/10 * * * *', 'the 10-minute loop');
  const daily0907 = loop('eeee0003', '7 9 * * *', 'the daily self-check');
  const at10 = loop('eeee0004', '0 10 * * *', 'the 10:00 run');

  test('R15 run A: at 09:12 "0,20,40 9 * * *" and a 09:13 one-shot are both listed (R15 named the one-shot as next)', () => {
    const r0913 = once('ffff0001', '13 9 * * *', 'the 09:13 reminder');
    assert.equal(wakeupAt(local(9, 12), [every20, r0913]), 'wakeups scheduled (2, in no order): eeee0001 "0,20,40 9 * * *" (recurring), ffff0001 "13 9 * * *" at 09:13 (one-shot)');
    listsBoth(local(9, 12), [every20, r0913]);
  });

  test('R15 run B: at 09:08 "*/10 * * * *" and a 09:09 one-shot are both listed', () => {
    listsBoth(local(9, 8), [every10, once('ffff0002', '9 9 * * *', 'the 09:09 reminder')]);
  });

  test('R15 half a recurring job\'s period after its minute, and a minute later, the line is the same list', () => {
    const r0909 = once('ffff0003', '9 9 * * *', 'the 09:09 reminder');
    listsBoth(local(9, 5), [every10, r0909], 'five minutes after 09:00');
    listsBoth(local(9, 6), [every10, r0909]);
    const r0915 = once('ffff0004', '15 9 * * *', 'the 09:15 reminder');
    listsBoth(local(9, 10), [every20, r0915], 'ten minutes after 09:00');
    listsBoth(local(9, 11), [every20, r0915]);
  });

  test('R15 an uneven schedule, "0,40 9 * * *", is listed with its expression 25 minutes after 09:00', () => {
    const uneven = loop('eeee0005', '0,40 9 * * *', 'the uneven loop');
    const r0930 = once('ffff0005', '30 9 * * *', 'the 09:30 reminder');
    listsBoth(local(9, 25), [uneven, r0930]);
  });

  test('R16 a one-shot still listed after its minute is listed, as one-shot, beside the 10:00 run (R15 said fired, R16 said next)', () => {
    const r0907 = once('ffff0006', '7 9 * * *', 'the 09:07 reminder');
    assert.equal(wakeupAt(local(9, 8), [r0907, at10]), 'wakeups scheduled (2, in no order): ffff0006 "7 9 * * *" at 09:07 (one-shot), eeee0004 "0 10 * * *" daily at 10:00 (recurring)');
    listsBoth(local(9, 8), [r0907, at10]);
    listsBoth(local(9, 7, 30), [r0907, at10], 'within its own minute: it has begun, and is still listed');
    listsBoth(local(9, 36), [r0907, at10]);
  });

  test('R15 control: within half its period, and within and after a daily job\'s 30 minutes, the line is the same list', () => {
    const r0909 = once('ffff0007', '9 9 * * *', 'the 09:09 reminder');
    listsBoth(local(9, 4), [every10, r0909], 'four minutes after 09:00');
    listsBoth(local(9, 9, 30), [every20, r0909], 'nine and a half minutes after 09:00');
    listsBoth(local(9, 8), [daily0907, at10]);
    listsBoth(local(9, 36), [daily0907, at10], '29 minutes after 09:07');
    listsBoth(local(9, 38), [daily0907, at10], '31 minutes after');
    const hourly = loop('eeee0006', '7 * * * *', 'the hourly run');
    const r0940 = once('ffff0008', '40 9 * * *', 'the 09:40 reminder');
    listsBoth(local(9, 36), [hourly, r0940]);
    listsBoth(local(9, 38), [hourly, r0940]);
  });

  test('R15 control: before a one-shot\'s minute the line is the same list', () => {
    const r0913 = once('ffff0009', '13 9 * * *', 'the 09:13 reminder');
    listsBoth(local(9, 12), [r0913, at10]);
    listsBoth(local(9, 1), [every20, r0913], 'a minute after the loop\'s 09:00 run');
  });
});

// ---------- 3. the probe adds nothing to the output, whatever PS4 does (N3) ----------

// run B's check, as given
const TRACED = 'exec 4>&1; PS4=\'$(printf "trace:%s\\n" "${FUNCNAME[0]:-main}" >&4)+ \'; set -x; printf \'actual check output\\n\'';
const BASH = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
/** What `cmd` prints (stdout and stderr together, as wl captures them) when bash runs it with no probe around it. */
function plain(cmd, cwd) {
  const f = path.join(tmpDir('wl-r36-plain-'), 'out.log');
  const fd = fs.openSync(f, 'w');
  let r;
  try { r = spawnSync(BASH, ['-o', 'pipefail', '-c', cmd], { cwd, stdio: ['ignore', fd, fd] }); } finally { fs.closeSync(fd); }
  return { exit: r.status, out: fs.readFileSync(f, 'utf8') };
}

describe("WP-13/R15, R16 the version probe (from wl's environment, after the check) and a PS4 that writes", () => {
  test('R15 the fixture: run B\'s check is the one in the report, and plain bash prints one marker for it', () => {
    assert.equal(TRACED, `exec 4>&1; PS4='$(printf "trace:%s\\n" "\${FUNCNAME[0]:-main}" >&4)+ '; set -x; printf 'actual check output\\n'`);
    const p = plain(TRACED, tmpDir('wl-r36-cwd-'));
    assert.equal(p.exit, 0);
    assert.deepEqual(p.out.split('\n').filter((l) => l.startsWith('trace:')), ['trace:main']);
    assert.match(p.out, /^actual check output$/m);
  });

  test('R15 run B: the captured output of the check is what plain bash prints, with nothing of the probe added', () => {
    const cwd = tmpDir('wl-r36-cwd-');
    const run = runCheck(TRACED, cwd);
    const p = plain(TRACED, cwd);
    assert.equal(run.exit, 0);
    assert.doesNotMatch(run.out_tail, /__wl_/, run.out_tail);
    assert.deepEqual(run.out_tail.split('\n').filter((l) => l.startsWith('trace:')), ['trace:main'], run.out_tail);
    assert.equal(run.out_tail, p.out, 'byte for byte');
    assert.match(run.tools?.node ?? '', /^v\d+\./, 'the probes still ran');
    assert.match(run.tools?.git ?? '', /^\d+\.\d+/);
    assert.equal(run.tools.from, "wl's environment", 'after the check, outside its shell (WP-13/R16)');
  });

  test('R15 --expect \'^trace:__wl_tools$\' is not met: wl verify --run does not verify on a line the probe wrote', () => {
    const repo = gitRepo('wl-r36x-');
    const w = (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: 'sess-r36-ps4' } });
    assert.equal(w('new', 'Tracing').code, 0);
    // run B's check with a command that tests something after it (wl refuses a check that can only pass)
    const d = w('req', 'WP-1', 'the README has its title', '--check', `${TRACED}; grep -q "test repo" README.md`, '--expect', '^trace:__wl_tools$');
    assert.equal(d.code, 0, d.stderr);
    const v = w('verify', 'R1', '--run');
    assert.match(v.stdout, /NOT verified/, `verified on a line wl's own probe wrote:\n${v.stdout}`);
    const req = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].requirements[0];
    assert.notEqual(req.state, 'verified');
    assert.equal(req.evidence.at(-1).run.exit, 0, 'the command itself passed: only the expected line is missing');
    assert.equal(req.evidence.at(-1).run.expect?.line ?? null, null, 'no line of the output matched');
  });

  test('R15 the same PS4 with a failing last command, and with set -e: the exit code and the output are still the check\'s own', () => {
    const cwd = tmpDir('wl-r36-cwd-');
    for (const cmd of [`${TRACED}; false`, TRACED.replace('set -x', 'set -ex').concat('; test -f nothing.here; echo not reached')]) {
      const run = runCheck(cmd, cwd);
      const p = plain(cmd, cwd);
      assert.equal(p.exit, 1, 'the fixture');
      assert.equal(run.exit, 1, cmd);
      assert.equal(run.out_tail, p.out, cmd);
      assert.match(run.tools?.node ?? '', /^v\d+\./);
    }
  });

  test('R15 control: a PS4 that writes to the check\'s own stderr adds nothing', () => {
    const cwd = tmpDir('wl-r36-cwd-');
    const cmd = 'PS4=\'$(echo "ps4:${FUNCNAME[0]:-main}" >&2)+ \'; set -x; echo done';
    const run = runCheck(cmd, cwd);
    assert.equal(run.out_tail, plain(cmd, cwd).out);
    assert.doesNotMatch(run.out_tail, /__wl_/);
  });

  test('R15 control: ordinary tracing (R14) and no tracing give the check\'s own output too', () => {
    const cwd = tmpDir('wl-r36-cwd-');
    for (const cmd of ['set -x; echo traced', 'echo quiet; exit 3']) {
      const run = runCheck(cmd, cwd);
      const p = plain(cmd, cwd);
      assert.equal(run.exit, p.exit);
      assert.equal(run.out_tail, p.out, cmd);
    }
  });
});

// ---------- 4. a legacy unproven escape can gain proof (N4) ----------

/** E-1 as an older wl left it, closed on words: `fix` set and `proven: false`; written into the ledger file. */
function legacyEscape(s, extra = {}) {
  ownerSays(s, 'A message was lost after the restart. Fix it.');
  ok(wl(s, 'new', 'Restart', '--from', 'A-1'));
  const L = ledger(s);
  const at = new Date(Date.now() - 3600 * 1000).toISOString();
  L.escapes = [{ id: 'E-1', at, session: S, what: 'A message was lost after a restart.', fix: 'a reworded rule', proven: false, owner_quote: 'close it', owner_ref: 'A-1', fixed_at: at, fixed_by: S, ...extra }];
  L.seq.escape = 1;
  fs.writeFileSync(ledgerFile(s), JSON.stringify(L, null, 2) + '\n');
  const e = escape(s, 'E-1');
  assert.deepEqual([e.fix, e.proven], [extra.fix ?? 'a reworded rule', extra.proven ?? false], 'the fixture: wl reads the record');
}
/** wl stats on the escapes: [open, proven, unproven]. */
function stats(s) {
  const m = /\d+ escapes? \([^;]*; (none open|(\d+) open: no fix recorded); (\d+) proven, (\d+) unproven\)/.exec(ok(wl(s, 'stats')).stdout);
  assert.ok(m, 'wl stats counts the escapes');
  return [Number(m[2] ?? 0), Number(m[3]), Number(m[4])];
}

describe('WP-13/R15 a legacy escape closed on words', () => {
  test('R15 --escape ties a check to an escape that has a fix in words and proven: false, and the requirement then proves it', () => {
    const s = setup();
    legacyEscape(s);
    const r = ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'E-1'));
    assert.match(r.stdout, RED);
    assert.equal(reqOf(s, 1).escape, 'E-1');
    // tied is not proven: nothing changes until the check is red then green
    refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'), /it is not verified/);
    assert.deepEqual([escape(s, 'E-1').fix, escape(s, 'E-1').proven], ['a reworded rule', false]);
    commit(s, 'work.done', 'yes\n', 'the work');
    ok(wl(s, 'done', 'R1'));
    assert.match(ok(wl(s, 'verify', 'R1', '--run')).stdout, /red → green/);
    assert.match(ok(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1')).stdout, /^E-1 fixed, proven by WP-1\/R1: red → green/);
    const e = escape(s, 'E-1');
    assert.deepEqual([e.open, e.proven, e.req, e.fix], [false, true, 'WP-1/R1', 'WP-1/R1']);
    assert.equal(e.proof.check, 'test -f work.done');
    assert.deepEqual([e.proof.red.exit, e.proof.green.exit], [1, 0]);
    assert.deepEqual(stats(s), [0, 1, 0], 'wl stats: proven, no longer unproven');
  });

  test('R15 a check replaced on an existing requirement can be tied to the legacy escape too (wl req WP-n/Rn --check … --escape)', () => {
    const s = setup();
    legacyEscape(s);
    ok(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f other.done'));
    ok(wl(s, 'req', 'WP-1/R1', '--check', 'test -f work.done', '--reviewer', 'review ref', '--escape', 'E-1'));
    assert.equal(reqOf(s, 1).escape, 'E-1');
  });

  test('R15 control: a legacy escape still takes no second fix in words, and no requirement that is not tied to it', () => {
    const s = setup();
    legacyEscape(s);
    refused(wl(s, 'escape', 'E-1', '--fix', 'another rewording'), /already has a fix/);
    ok(wl(s, 'req', 'WP-1', 'The export has a header row (E-1)', '--check', 'test -f work.done'));
    commit(s, 'work.done', 'yes\n', 'the work');
    ok(wl(s, 'done', 'R1'));
    ok(wl(s, 'verify', 'R1', '--run'));
    refused(wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1'));
    assert.deepEqual([escape(s, 'E-1').fix, escape(s, 'E-1').proven], ['a reworded rule', false]);
    assert.deepEqual(stats(s), [0, 0, 1]);
  });

  test('R15 control: a proven escape is not tied again: --escape refuses it as fixed', () => {
    const s = setup();
    legacyEscape(s, { fix: 'WP-9/R9', proven: true });
    refused(wl(s, 'req', 'WP-1', 'A message survives a restart', '--check', 'test -f work.done', '--escape', 'E-1'), /E-1 already has a fix/);
    assert.equal(ledger(s).packages[0].requirements.length, 0);
  });
});

// ---------- 5. the phone view marks a wait that ran out on time alone ----------

const S5 = '36363636-dddd-4ddd-8ddd-000000000036';
const T0 = Date.parse('2026-12-02T09:00:00.000Z');
const MIN = 60000;
const c5 = (ms) => ({ session: S5, pid: 537, now: ms });
const Q_REQ = 'Which accent colour: teal or amber?';
const Q_ASK = 'Which name for the tab: Developer or Labs?';
const Q_REVIEW = 'Which reviewer: Codex or Gemini?';
const EXPIRED = '(expired, re-ask)';
/** The lines of the "Needs you" group ([] when there is none). */
function needs(text) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^Needs you\b/.test(l));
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
/** A session whose owner asked at T0, with the three kinds of wait on them begun at T0 + 2 minutes. */
function waiting() {
  const L = emptyLedger();
  L.sessions[S5] = { pid: 537 };
  notePrompt(L, c5(T0));
  addAsk(L, c5(T0), { text: 'Build the settings page: an accent colour.', source: 'prompt' });
  addAsk(L, c5(T0), { text: 'Rename the Advanced tab.', source: 'prompt' });
  newPackage(L, c5(T0 + MIN), { title: 'Settings page', from: ['A-1'] });
  addReq(L, c5(T0 + MIN), 'WP-1', { text: 'Accent colour picker' });
  const at = T0 + 2 * MIN;
  waitReq(L, c5(at), 'R1', { question: Q_REQ });
  waitReq(L, c5(at), 'WP-1', { question: Q_REVIEW });
  sortAsk(L, c5(at), 'A-2', { wait: Q_ASK });
  return { L, at };
}
const WAITS = [['a requirement\'s', /^WP-1\/R1 /, Q_REQ], ['an ask\'s', /^A-2 /, Q_ASK], ['a review\'s', /^WP-1 review /, Q_REVIEW]];

describe('WP-13/R15 the phone view and a wait that ran out', () => {
  test('R15 the fixture: 31 minutes on, with no word from the owner, the gate takes each wait as expired on time alone', () => {
    const { L, at } = waiting();
    const req = L.packages[0].requirements[0];
    const w = { now: at + 31 * MIN, lastPromptAt: T0, backgroundTasks: [], sessionCrons: [] };
    assert.equal(WAIT_MS, 30 * MIN);
    assert.equal(waitEnded(req.wait, w), 'wait expired');
    assert.equal(waitEnded(L.packages[0].review_wait, w), 'wait expired');
    assert.equal(waitEnded(L.asks.find((a) => a.id === 'A-2').wait, w), 'wait expired');
    assert.equal(waitEnded(req.wait, { ...w, now: at + 29 * MIN }), '');
  });

  for (const [whose, line, q] of WAITS) {
    test(`R15 ${whose} wait on the owner, 31 minutes old and unanswered, stays under "Needs you" with its question, labelled "${EXPIRED}"`, () => {
      const { L, at } = waiting();
      for (const [what, text] of views(L, at + 31 * MIN)) {
        const mine = needs(text).filter((l) => line.test(l));
        assert.equal(mine.length, 1, `${what}: one line for it under "Needs you":\n${text}`);
        assert.ok(mine[0].includes(q), `${what}: its question is still shown: ${mine[0]}`);
        assert.ok(mine[0].includes(EXPIRED), `${what}: nothing says the wait expired: ${mine[0]}`);
      }
    });
  }

  test('R15 at exactly 30 minutes the wait has expired (as the gate has it), a second before it has not', () => {
    const { L, at } = waiting();
    for (const [what, text] of views(L, at + WAIT_MS)) assert.equal(needs(text).filter((l) => l.includes(EXPIRED)).length, 3, `${what}:\n${text}`);
    for (const [what, text] of views(L, at + WAIT_MS - 1000)) assert.equal(needs(text).filter((l) => l.includes(EXPIRED)).length, 0, `${what}:\n${text}`);
  });

  test('R15 control: a wait that still holds is listed as before, with no label', () => {
    const { L, at } = waiting();
    for (const [what, text] of views(L, at + 29 * MIN)) {
      const n = needs(text);
      for (const [, line, q] of WAITS) assert.ok(n.some((l) => line.test(l) && /waiting on you: /.test(l) && l.includes(q)), `${what}:\n${text}`);
      assert.doesNotMatch(n.join('\n'), /expired/, `${what}:\n${text}`);
    }
  });

  test('R15 control: a wait the owner has answered is not "expired, re-ask", however old: it is the agent\'s to resume (R9)', () => {
    const { L, at } = waiting();
    notePrompt(L, c5(at + 5 * MIN));
    for (const [what, text] of views(L, at + 45 * MIN)) {
      assert.doesNotMatch(text, /expired, re-ask/, `${what}:\n${text}`);
      assert.ok(!needs(text).some((l) => l.includes(Q_REQ) || l.includes(Q_ASK) || l.includes(Q_REVIEW)), `${what}:\n${text}`);
    }
  });
});

// ---------- 6. the hook digest holds a symbolic link's own permission bits (N5) ----------

const wlIn = (cwd, ...args) => runWl(args, { cwd, env: { ...ENV, CLAUDE_PID: '999962' } });
/** A repository whose list names lib/, with a package that changes lib/gate.js (so it is consequential), done but for its review. */
function packageOn() {
  const repo = gitRepo('wl-r36h-');
  const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  write('.wl-consequential', 'lib/\n');
  write('lib/gate.js', 'gate 1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  ok(wlIn(repo, 'new', 'Gate'));
  ok(wlIn(repo, 'req', 'WP-1', 'the change'));
  write('lib/gate.js', 'gate 2, edited\n');
  ok(wlIn(repo, 'done', 'WP-1/R1'));
  ok(wlIn(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  return repo;
}
const NAMED = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/;
function briefId(cwd) {
  const id = NAMED.exec(ok(wlIn(cwd, 'render', '--review', 'WP-1')).stdout)?.[1] ?? null;
  assert.ok(id, 'the brief names a snapshot');
  return id;
}
const record = (cwd, ...extra) => wlIn(cwd, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', ...extra);
const reviews = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].evidence?.filter((e) => e.how === 'independent') ?? [];
/** .git/hooks/pre-commit as a symlink to a file outside the repository, the link itself at `mode` (lchmod: macOS and the BSDs); its path, or null where a link's mode can't be set. */
function linkedHook(repo, mode) {
  const target = path.join(tmpDir('wl-r36h-target-'), 'pre-commit.sh');
  fs.writeFileSync(target, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(target, 0o755);
  const link = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.symlinkSync(target, link);
  return lchmod(link, mode) ? { link, target } : null;
}
function lchmod(link, mode) {
  if (typeof fs.lchmodSync !== 'function') return false;
  try { fs.lchmodSync(link, mode); } catch { return false; }
  return (fs.lstatSync(link).mode & 0o7777) === mode;
}
const NO_LCHMOD = 'this platform cannot set a symbolic link\'s own mode (no lchmod)';

describe('WP-13/R15 a symlinked hook\'s own mode', () => {
  for (const [before, after] of [[0o777, 0o750], [0o777, 0o700], [0o755, 0o700]]) {
    test(`R15 the link's own mode going from 0${before.toString(8)} to 0${after.toString(8)}, its text and target as they were, changes the snapshot id, and a review of the old one is refused`, (t) => {
      const repo = packageOn();
      const h = linkedHook(repo, before);
      if (!h) return t.skip(NO_LCHMOD);
      const id = briefId(repo);
      const targetMode = fs.statSync(h.target).mode;
      assert.ok(lchmod(h.link, after));
      assert.equal(fs.statSync(h.target).mode, targetMode, 'the fixture: the target is untouched');
      assert.notEqual(briefId(repo), id, 'two link modes, one snapshot id');
      const r = record(repo, '--snapshot', id);
      assert.equal(r.code, 1, `the review was recorded though the link's permissions changed:\n${r.stdout}`);
      assert.match(r.stderr, /\.git\/hooks\/pre-commit/, r.stderr);
      assert.equal(reviews(repo).length, 0, 'nothing recorded');
      // and as it was when the brief was made, the id is the same again and the review is recorded
      assert.ok(lchmod(h.link, before));
      assert.equal(briefId(repo), id);
      assert.equal(record(repo, '--snapshot', id).code, 0);
      return undefined;
    });
  }

  test('R15 the link\'s own mode changed after the review was recorded makes it stale: close is refused, naming the hook', (t) => {
    const repo = packageOn();
    const h = linkedHook(repo, 0o755);
    if (!h) return t.skip(NO_LCHMOD);
    ok(record(repo, '--snapshot', briefId(repo)));
    assert.ok(lchmod(h.link, 0o700));
    const r = wlIn(repo, 'close', 'WP-1');
    assert.equal(r.code, 1, `closed on a review made before the link's permissions changed:\n${r.stdout}`);
    assert.match(r.stdout, /\.git\/hooks\/pre-commit changed after it/, r.stdout);
    assert.ok(lchmod(h.link, 0o755));
    assert.equal(ok(wlIn(repo, 'close', 'WP-1')).code, 0);
    return undefined;
  });

  test('R15 control: a link whose own mode is as the brief saw it is recorded', (t) => {
    const repo = packageOn();
    const h = linkedHook(repo, 0o750);
    if (!h) return t.skip(NO_LCHMOD);
    const id = briefId(repo);
    assert.ok(lchmod(h.link, 0o750)); // set again, to the same bits
    assert.equal(briefId(repo), id);
    ok(record(repo, '--snapshot', id));
    assert.equal(reviews(repo).length, 1);
    return undefined;
  });
});
