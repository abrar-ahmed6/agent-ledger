// WP-13/R14 (review round 18): three P2s.
//
// 1. The next-wakeup line (WP-10/R5, WP-13/R6, lib/gate.js nextFire) took a cron's scheduled minute
//    as proof that it had fired. The scheduler fires a job up to 30 minutes after its minute (this
//    session's 09:07 job fires at about 09:37: docs/capabilities.md), so at 09:08 the 09:07 job is
//    still to come, and the line named a later job instead.
//    WP-14/R2 (round 21) took the ranking out: the Stop's payload has no firing state, so the line
//    lists the crons and names no next one. The tests of part 1 keep their times and crons, and now
//    expect the same list at each of them.
// 2. The settings-change notice (WP-5/R10, WP-13/R7, lib/hooks.js wlEventsIn) asked only whether an
//    event still runs a wl command. A PreToolUse matcher narrowed to `Read` keeps the command and no
//    longer runs it for Edit, Write and NotebookEdit, the tools the ledger-folder guard is there
//    for; the same for PostToolUse and AskUserQuestion, the owner's answers.
// 3. The version probes (WP-13/R10, lib/evidence.js withProbes) run from an EXIT trap in the check's
//    own shell. A check that turns tracing on (`set -x`) got the trap's own call traced into its
//    captured output ("+ __wl_tools"), which `--expect` and the recorded tail then read.
//    WP-13/R16 (round 20) took the probe out of the check's shell: the versions are asked from wl's
//    environment after the check (run.tools.from). The tests of part 3 stay as they are, since a
//    check that traces must still get nothing of wl in its output, and now also say where the
//    versions came from.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, git, gitRepo, hostTranscript, readJson, runWl, tmpDir, wakeupsLine, WAKEUP_LINE } from './helpers.js';
import { emptyLedger, ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';
import { newPackage, addReq, blockReq } from '../lib/model.js';
import { stopGate, notePrompt } from '../lib/gate.js';

// ---------- 1. a cron's minute, begun or not, changes nothing in the line (it was: pending for 30 minutes after it) ----------

const S1 = '35353535-cccc-4ccc-8ccc-000000000035';
/** The wakeup line of the allow note for a session that leaves blocked work at `now` with `crons` listed. */
function wakeupAt(now, crons) {
  const L = emptyLedger();
  L.sessions[S1] = { pid: 535 };
  const c = (ms) => ({ session: S1, pid: 535, now: ms });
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
const cron = (id, schedule, prompt, recurring = true) => ({ id, schedule, recurring, prompt });
/** The crons `list` at `now`: the same list, in the payload's order, whatever the time. */
const lists = (now, list, why) => assert.equal(wakeupAt(now, list), wakeupsLine(list), why);

describe('WP-13/R14, as WP-14/R2 left it: the wakeup line lists the crons, whatever minute has begun', () => {
  const at0907 = cron('dddd0001', '7 9 * * *', 'the daily self-check');
  const at10 = cron('dddd0002', '0 10 * * *', 'the 10:00 run');
  const at13 = cron('dddd0003', '0 13 * * *', 'the 13:00 run');

  test('R14 at 09:08 the 09:07 cron and the 10:00 one are both listed (R14 named 09:07 as next, R6 before it 10:00)', () => {
    assert.equal(wakeupAt(local(9, 8), [at0907, at10]), 'wakeups scheduled (2, in no order): dddd0001 "7 9 * * *" daily at 09:07 (recurring), dddd0002 "0 10 * * *" daily at 10:00 (recurring)');
    lists(local(9, 8), [at0907, at10]);
    lists(local(9, 8), [at10, at0907], 'as listed, the other way round');
    lists(local(9, 7, 30), [at10, at0907], 'within its own minute');
    lists(local(9, 36), [at10, at0907], '29 minutes after: about when this session\'s job really fires');
  });

  test('R14 the round-18 probe: at 10:00:30 the 10:00 cron and the 13:00 one are both listed', () => {
    lists(local(10, 0, 30), [at10, at13]);
    lists(local(10, 0, 30), [at13, at10]);
  });

  test('R14 a cron set for late in the evening and a morning one are both listed just after midnight', () => {
    const late = cron('dddd0004', '50 23 * * *', 'the late run');
    lists(local(0, 10, 0, 3), [at0907, late], '23:50 yesterday, 20 minutes ago');
    lists(local(0, 10, 0, 3), [late, at0907]);
  });

  test('R14 control: more than 30 minutes after a cron\'s minute, and before it, the line is the same list', () => {
    lists(local(9, 38), [at0907, at10]);
    lists(local(9, 50), [at10, at0907]);
    lists(local(11), [at10, at0907]);
    lists(local(0, 30, 0, 3), [at0907, cron('dddd0005', '50 23 * * *', 'the late run')], '40 minutes after 23:50');
    lists(local(1), [at13, at10]);
    lists(local(11), [at10, at13]);
  });
});

// ---------- 2. the settings-change notice reads the matchers ----------

const S2 = 'a35a35a3-2222-4aaa-8aaa-000000000735';
const NOTE = /^Hooks: .*$/m;
const WIRED = readJson(path.join(ROOT, 'tests', 'fixtures', 'project-settings.json')).hooks;
const EVENTS = Object.keys(WIRED);

/** This repository's hook wiring, with the matcher of `event`'s wl group set to `matcher` (undefined: the group has none). */
function wiredWith(event, matcher) {
  const hooks = structuredClone(WIRED);
  hooks[event] = hooks[event].map(({ matcher: _old, ...g }) => (matcher === undefined ? g : { matcher, ...g }));
  return { hooks };
}
/** A project whose .claude/settings.json holds wl's hooks as this repository wires them, and a HOME with no settings. */
function project(pid) {
  const repo = gitRepo('wl-r35-inv-');
  const home = tmpDir('wl-r35-inv-home-');
  const settings = path.join(repo, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  const save = (obj) => fs.writeFileSync(settings, JSON.stringify(obj, null, 2) + '\n');
  save({ hooks: WIRED });
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: pid, HOME: home };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S2, transcript_path: hostTranscript(repo, S2), cwd: repo, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  /** Save the settings, tell wl as the host does, and give what it logged about wl's hooks. */
  const change = (obj) => {
    save(obj);
    const r = hook('config-change', { hook_event_name: 'ConfigChange', source: 'project_settings', file_path: settings });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], 'log only');
    return readMetrics(p).filter((m) => m.event === 'config-change').at(-1).wl_hooks;
  };
  const status = () => {
    const r = runWl(['status'], { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S2 } });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  return { change, status, repo };
}

describe('WP-13/R14 the settings-change notice', () => {
  test('R14 the fixture: PreToolUse is wired for Edit, Write and NotebookEdit, PostToolUse for AskUserQuestion', () => {
    assert.deepEqual(WIRED.PreToolUse.map((g) => g.matcher), ['Edit|Write|NotebookEdit']);
    assert.deepEqual(WIRED.PostToolUse.map((g) => g.matcher), ['AskUserQuestion']);
  });

  test('R14 the round-18 probe: the PreToolUse matcher changed to Read, its command kept, is logged as missing PreToolUse, and wl status says so once', () => {
    const h = project('998841');
    const got = h.change(wiredWith('PreToolUse', 'Read'));
    assert.deepEqual(got.missing, ['PreToolUse'], JSON.stringify(got));
    assert.ok(!got.present.includes('PreToolUse'));
    const st = h.status();
    assert.match(st, /^Hooks: .*\bPreToolUse\b/m, st);
    assert.doesNotMatch(h.status(), NOTE, 'said once');
  });

  for (const m of ['Edit|Write', 'Write|NotebookEdit', 'Edit', 'Bash', 'Edit|Write|Notebook', 'MultiEdit|Rewrite|NotebookEditor']) {
    test(`R14 a PreToolUse matcher that leaves out one of Edit, Write and NotebookEdit ("${m}") is missing PreToolUse`, () => {
      const got = project('998842').change(wiredWith('PreToolUse', m));
      assert.deepEqual(got.missing, ['PreToolUse'], JSON.stringify(got));
    });
  }

  for (const m of ['Bash', 'Read|Edit', 'AskUser', 'AskUserQuestions']) {
    test(`R14 a PostToolUse matcher that no longer covers AskUserQuestion ("${m}") is missing PostToolUse`, () => {
      const h = project('998843');
      const got = h.change(wiredWith('PostToolUse', m));
      assert.deepEqual(got.missing, ['PostToolUse'], JSON.stringify(got));
      assert.match(h.status(), /^Hooks: .*\bPostToolUse\b/m);
    });
  }

  test('R14 the three tools covered by two groups of one file, or by two settings files, are covered', () => {
    const h = project('998844');
    const [g] = WIRED.PreToolUse;
    const split = structuredClone(WIRED);
    split.PreToolUse = [{ ...g, matcher: 'Edit|Write' }, { ...g, matcher: 'NotebookEdit' }];
    assert.deepEqual(h.change({ hooks: split }).missing, []);
    // Edit and Write in the project's file, NotebookEdit in the local one
    fs.writeFileSync(path.join(h.repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { PreToolUse: [{ ...g, matcher: 'NotebookEdit' }] } }));
    assert.deepEqual(h.change(wiredWith('PreToolUse', 'Edit|Write')).missing, []);
    assert.doesNotMatch(h.status(), NOTE);
  });

  test('R14 control: a matcher that still covers the tools is not missing, however it is written', () => {
    const h = project('998845');
    for (const m of ['Edit|Write|NotebookEdit', 'NotebookEdit|Write|Edit', 'Edit|Write|NotebookEdit|Bash', 'Edit|MultiEdit|Write|NotebookEdit', '*', '', '.*', undefined]) {
      const got = h.change(wiredWith('PreToolUse', m));
      assert.deepEqual(got.missing, [], `PreToolUse matcher ${JSON.stringify(m)}: ${JSON.stringify(got)}`);
      assert.deepEqual([...got.present].sort(), [...EVENTS].sort());
    }
    for (const m of ['AskUserQuestion', 'AskUserQuestion|ExitPlanMode', '*', '', undefined]) {
      assert.deepEqual(h.change(wiredWith('PostToolUse', m)).missing, [], `PostToolUse matcher ${JSON.stringify(m)}`);
    }
    assert.doesNotMatch(h.status(), NOTE);
  });
});

// ---------- 3. the version probe leaves no trace line ----------

const S3 = 'sess-r35-xtrace';
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const lastRun = (repo) => ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run;
function checkRepo() {
  const repo = gitRepo('wl-r35x-');
  fs.writeFileSync(path.join(repo, 'add.mjs'), 'export const add = (a, b) => a + b;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  const wl = (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S3 } });
  assert.equal(wl('new', 'Tracing').code, 0);
  return { repo, wl };
}

describe("WP-13/R14, R16 the version probe (from wl's environment, after the check) and a check under set -x", () => {
  test("R14 a check that turns tracing on gets no line of wl's probe in its recorded output", () => {
    const { repo, wl } = checkRepo();
    const d = wl('req', 'WP-1', 'add is exported', '--check', 'set -x; grep -c "export const add" add.mjs');
    assert.equal(d.code, 0, d.stderr);
    assert.equal(wl('verify', 'R1', '--run').code, 0);
    const run = lastRun(repo);
    assert.equal(run.exit, 0);
    assert.match(run.out_tail, /^\+ grep /m, "the check's own trace is its output, and stays");
    assert.doesNotMatch(run.out_tail, /__wl_/, run.out_tail);
    assert.match(run.out_tail, /^1\s*$/m, run.out_tail);
    assert.equal(run.out_tail.trimEnd().split('\n').at(-1), '1', `the check's own last line ends the tail: ${run.out_tail}`);
    assert.match(run.tools?.node ?? '', /^v\d+\./, 'the probes still ran');
    assert.equal(run.tools.from, "wl's environment", 'after the check, outside its shell (WP-13/R16)');
  });

  test("R14 --expect can't be met by the probe's own trace: a check that prints no such line does not show \"__wl_tools\"", () => {
    const { repo, wl } = checkRepo();
    const d = wl('req', 'WP-1', 'add is exported', '--check', 'set -x; grep -q "export const add" add.mjs', '--expect', '__wl_tools');
    assert.equal(d.code, 0, d.stderr);
    const v = wl('verify', 'R1', '--run');
    assert.match(v.stdout, /NOT verified/, `verified on a line wl's own probe wrote:\n${v.stdout}`);
    assert.notEqual(ledgerOf(repo).packages[0].requirements[0].state, 'verified');
    assert.equal(lastRun(repo).exit, 0, 'the command itself passed: only the expected line is missing');
  });

  test("R14 with set -eux and a failing command, the exit code and the tail are still the check's own", () => {
    const { repo, wl } = checkRepo();
    const d = wl('req', 'WP-1', 'subtract is exported', '--check', 'set -eux; echo before; grep -q "export const subtract" add.mjs');
    assert.equal(d.code, 0, d.stderr);
    wl('verify', 'R1', '--run');
    const run = lastRun(repo);
    assert.equal(run.exit, 1);
    assert.match(run.out_tail, /^before$/m);
    assert.doesNotMatch(run.out_tail, /__wl_/, run.out_tail);
    assert.match(run.tools?.git ?? '', /^\d+\.\d+/);
    assert.equal(run.tools.from, "wl's environment");
  });

  test('R14 control: without tracing nothing of the probe is in the output either, and the exit code is kept', () => {
    const { repo, wl } = checkRepo();
    const d = wl('req', 'WP-1', 'subtract is exported', '--check', 'echo the last line; grep -q "export const subtract" add.mjs || exit 3');
    assert.equal(d.code, 0, d.stderr);
    wl('verify', 'R1', '--run');
    const run = lastRun(repo);
    assert.equal(run.exit, 3);
    assert.doesNotMatch(run.out_tail, /__wl_/);
    assert.match(run.out_tail, /the last line\s*$/);
  });
});
