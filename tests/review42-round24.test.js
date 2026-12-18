// Review round 24 (Codex 0.172.0 and 0.171.0-alpha.13, 3 Dec), tests first.
//
// WP-14/R6, on the newer-format refusal of round 23 (WP-14/R5 c):
// - both runs, P2: the refusal looked at ledger.json alone, but the reader resolves more than that
//   file: it rolls forward to a revision a commit published and did not finish copying to
//   ledger.json, and it recovers from the newest revision when ledger.json is missing. With format
//   3 in ledger.json and a format-4 revision published after it, or ledger.json gone and the newest
//   revision format 4, `wl verify R --run` ran the declared check and refused only at its write.
//   The refusal now follows the ledger the reader resolves, before any work: the reader itself
//   refuses a resolved newer format unless its caller only reads (wl status still reads, and says
//   the ledger is newer), and the checks made before a command or a hook starts resolve the same
//   way.
// - 0.172.0, P3: a hook that refused a newer-format ledger still appended its line to
//   metrics.jsonl. It writes nothing now. (The Stop's own count of its holds, holds/, is what lets
//   an unchanged hold through, and stays; it too leaves no metric line.)
//
// WP-10/R26, on SubagentStop (WP-10/R24), both runs, P2, by simplifying:
// - the reserve was checked before the wait, and finding the worktree after the wait drew on the
//   same time, so git status could still be left short: unknown, and the dirty worktree let go;
// - a rev-parse that did not answer left the subagent's own worktree unknown, and the metric line
//   said `uncommitted: 0`.
//   Whatever the hook can't establish in time (the subagent's own worktree, or that worktree's git
//   status) now holds the subagent once, with that as the reason; the second stop goes through as
//   before, and the metric line records unknown and why. A subagent known to have no worktree of
//   its own (its meta file says so, or rev-parse answered and found no linked worktree) is never
//   held. With unknown held, the reserve no longer decides anything, and is gone.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, CEILING, HARNESS, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { ledgerPaths, newerFormat, readLedger, readMetrics, resolveLedgerDir, LEDGER_VERSION } from '../lib/store.js';
import * as evidence from '../lib/evidence.js';

const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
const BASE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR };

// ====================================================================================
// WP-14/R6. the newer-format refusal follows the ledger the reader resolves
// ====================================================================================

const S = '42424242-aaaa-4aaa-8aaa-000000000042';
const PID = '999421';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID };
const NEXT = LEDGER_VERSION + 1;
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return r;
};
/** A wl to run: this checkout's, or the copy at `bin`. */
function wlAt(bin) {
  const run = (args, { cwd, env = {}, input } = {}) => {
    if (!bin) return runWl(args, { cwd, env, input });
    const r = spawnSync(process.execPath, [bin, ...args], { cwd, input, encoding: 'utf8', env: { ...BASE_ENV, ...env }, timeout: 60000 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.signal };
  };
  return {
    cli: (s, ...args) => run(args, { cwd: s.repo, env: { ...ENV, ...(s.env ?? {}) } }),
    hook: (s, event, name, patch = {}) => run(['hook', event], {
      cwd: s.repo, env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID, ...(s.env ?? {}) },
      input: JSON.stringify({ session_id: S, cwd: s.repo, transcript_path: s.transcript, hook_event_name: name, ...patch }),
    }),
  };
}
const NEW = wlAt(null);
let newer;
/** A wl one format ahead of this one: a copy of this checkout's bin/ and lib/ whose LEDGER_VERSION is one higher. */
function newerWl() {
  if (newer) return newer;
  const dir = tmpDir('wl-r42-newer-');
  for (const d of ['bin', 'lib']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  const store = path.join(dir, 'lib', 'store.js');
  const now = `export const LEDGER_VERSION = ${LEDGER_VERSION};`;
  const src = fs.readFileSync(store, 'utf8');
  assert.ok(src.includes(now), `lib/store.js no longer has: ${now}`);
  fs.writeFileSync(store, src.replace(now, `export const LEDGER_VERSION = ${NEXT};`));
  newer = wlAt(path.join(dir, 'bin', 'wl'));
  assert.match(ok(newer.cli({ repo: dir }, 'version')).stdout, new RegExp(`ledger format ${NEXT},`));
  return newer;
}
function ownerSays(s, text, by = NEW) {
  ok(by.hook(s, 'prompt', 'UserPromptSubmit', { prompt: text }));
  typedEvent(s.transcript, text);
}
const CHECK = 'touch "$WL_R42_MARK"';
const revFile = (s, rev) => path.join(s.p.backups, `ledger.${String(rev).padStart(9, '0')}.json`);
const headOf = (file) => { const L = JSON.parse(fs.readFileSync(file, 'utf8')); return { version: L.version, rev: L.rev }; };
/** Every file under the ledger's folder, with a hash of what it holds. */
function folderOf(s) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(s.p.dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);
    }
  };
  walk(s.p.dir);
  return out;
}
/**
 * A project of this wl's: WP-1/R1, whose declared check would leave a marker file (outside the
 * repository), done and not yet verified. `s.marked()` says whether a check ran since.
 */
function project() {
  const repo = gitRepo('wl-r42-c-');
  const mark = path.join(tmpDir('wl-r42-mark-'), 'the-check-ran');
  const s = { repo, transcript: hostTranscript(repo, S), p: ledgerPaths(resolveLedgerDir(repo, {})), env: { WL_R42_MARK: mark }, mark, marked: () => fs.existsSync(mark) };
  ok(NEW.hook(s, 'session-start', 'SessionStart', { source: 'startup' }));
  ownerSays(s, 'Fix the restart.');
  ok(NEW.cli(s, 'new', 'Restart', '--from', 'A-1'));
  ok(NEW.cli(s, 'req', 'WP-1', 'A message survives a restart', '--check', CHECK));
  // the marker works: declaring the check ran it once (its baseline)
  assert.ok(s.marked(), 'the check leaves its marker when it runs');
  fs.rmSync(mark);
  ok(NEW.cli(s, 'done', 'R1'));
  assert.equal(headOf(s.p.file).version, LEDGER_VERSION - 1);
  return s;
}
/**
 * That project, after a wl one format ahead wrote it, in one of the states a reader resolves:
 * - 'main': the format-4 ledger in ledger.json (round 23's case);
 * - 'rolled': the newer wl's commit interrupted after it published its revision and before it
 *   replaced ledger.json: format 3 in ledger.json, the format-4 revision one after it;
 * - 'missing': ledger.json gone, the newest revision format 4;
 * - 'reordered': as 'rolled', and ledger.json rewritten by another tool (one line, `rev` last), so
 *   its first bytes no longer show its revision.
 * Nothing is edited by hand: every file is one a wl wrote, moved as an interrupted commit leaves it
 * (but for 'reordered', which is the same ledger, written out differently).
 */
function newerLedger(state = 'main') {
  const s = project();
  const before = headOf(s.p.file);
  ok(newerWl().cli(s, 'req', 'WP-1', 'The notes are written', '--optional'));
  assert.deepEqual(headOf(s.p.file), { version: NEXT, rev: before.rev + 1 }, 'the wl one format ahead stamped the ledger');
  assert.deepEqual(headOf(revFile(s, before.rev)), before, 'the revision before it is this wl\'s');
  assert.deepEqual(headOf(revFile(s, before.rev + 1)), { version: NEXT, rev: before.rev + 1 });
  if (state === 'rolled' || state === 'reordered') {
    fs.copyFileSync(revFile(s, before.rev), s.p.file);
    if (state === 'reordered') {
      const { version, rev, ...rest } = JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
      fs.writeFileSync(s.p.file, JSON.stringify({ ...rest, version, rev }));
      assert.doesNotMatch(fs.readFileSync(s.p.file, 'utf8').slice(0, 256), /"rev"/);
    }
    assert.deepEqual(headOf(s.p.file), before, 'ledger.json is this wl\'s own format, one revision behind');
  } else if (state === 'missing') {
    fs.rmSync(s.p.file);
  }
  assert.ok(!s.marked());
  return s;
}
const REFUSED = new RegExp(`is format v${NEXT}, written by a newer wl; this wl knows formats up to v${LEDGER_VERSION}`);
const SAYS_NEWER = `this ledger is format ${NEXT}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;
const RECOVERED = [
  ['rolled', `format ${LEDGER_VERSION} in ledger.json and a format-${NEXT} revision published after it (an interrupted commit)`],
  ['missing', `ledger.json missing and the newest revision format ${NEXT}`],
];

describe('WP-14/R6: the newer-format refusal applies to the ledger the reader resolves, before any work', () => {
  for (const [state, what] of RECOVERED) {
    test(`R6 the reviewers' reproduction, ${what}: wl verify R1 --run exits 1 with the reason, and the declared check never ran: no marker`, () => {
      const s = newerLedger(state);
      const before = folderOf(s);
      const r = NEW.cli(s, 'verify', 'R1', '--run');
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stderr, REFUSED);
      assert.ok(!s.marked(), 'the declared check ran before wl refused the ledger');
      assert.deepEqual(folderOf(s), before, 'something was written in the ledger\'s folder');
    });

    test(`R6 ${state}: nor does another command given to wl verify --run, nor a check declared by wl req (its baseline)`, () => {
      const s = newerLedger(state);
      for (const args of [['verify', 'R1', '--run', `${CHECK} && test -f README.md`], ['req', 'WP-1', 'One more', '--check', CHECK], ['req', 'WP-1/R1', '--check', `${CHECK} && test -f README.md`]]) {
        const r = NEW.cli(s, ...args);
        assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
        assert.match(r.stderr, REFUSED, args.join(' '));
        assert.ok(!s.marked(), `${args.join(' ')}: the command ran before wl refused the ledger`);
      }
    });

    test(`R6 ${state}: in lib/ itself: the reader refuses the ledger it resolved, and verifyRun and recordBaseline throw WL_NEWER_FORMAT before the check runs`, () => {
      const s = newerLedger(state);
      // one rule, in the reader: a caller that would act gets the refusal, one that only reads gets the ledger
      assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT', 'readLedger handed a caller that would act a ledger in a newer format');
      assert.equal(readLedger(s.p, { newer: true }).version, NEXT, 'a caller that only reads still gets it');
      assert.equal(newerFormat(s.p), NEXT, 'newerFormat looked at ledger.json, not at the ledger the reader resolves');
      const ctx = { session: S, pid: Number(PID), now: Date.now() };
      const had = process.env.WL_R42_MARK;
      process.env.WL_R42_MARK = s.mark;
      try {
        for (const [name, run] of [
          ['verifyRun', () => evidence.verifyRun(s.p, ctx, 'R1', undefined, { cwd: s.repo })],
          ['recordBaseline', () => evidence.recordBaseline(s.p, ctx, 'WP-1/R1', { cwd: s.repo })],
        ]) {
          assert.throws(run, (e) => e.code === 'WL_NEWER_FORMAT', name);
          assert.ok(!s.marked(), `${name} ran the check before it refused the ledger`);
        }
      } finally {
        if (had === undefined) delete process.env.WL_R42_MARK; else process.env.WL_R42_MARK = had;
      }
    });

    test(`R6 ${state}: wl status still reads, and says the ledger is newer than this wl, in its text and in --json; it writes nothing`, () => {
      const s = newerLedger(state);
      const before = folderOf(s);
      const text = ok(NEW.cli(s, 'status'));
      assert.ok(text.stdout.includes('WP-1'), text.stdout);
      assert.ok(text.stdout.includes('The notes are written'), `wl status does not show the resolved ledger:\n${text.stdout}`);
      assert.ok(text.stdout.includes(SAYS_NEWER), `wl status does not say the ledger is newer:\n${text.stdout}`);
      const json = JSON.parse(ok(NEW.cli(s, 'status', '--json')).stdout);
      assert.equal(json.packages[0].requirements.length, 2);
      assert.equal(json.newer_format, NEXT);
      assert.deepEqual(folderOf(s), before);
    });

    test(`R6 ${state}: every hook says the ledger is newer and writes nothing: the prompt is not captured, the Stop holds`, () => {
      const s = newerLedger(state);
      const before = folderOf(s);
      for (const [event, name, patch] of [['prompt', 'UserPromptSubmit', { prompt: 'Also fix the login.' }], ['session-start', 'SessionStart', { source: 'resume' }]]) {
        const r = ok(NEW.hook(s, event, name, patch));
        assert.notEqual(r.stdout, '', `${event} said nothing`);
        const said = JSON.stringify(JSON.parse(r.stdout));
        assert.ok(said.includes(SAYS_NEWER), `${event}: ${r.stdout}`);
        assert.doesNotMatch(said, /captured A-|Ledger capture failed/, event);
        assert.deepEqual(folderOf(s), before, `the ${event} hook wrote in the ledger's folder`);
      }
      fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: 'r42-stop', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
      const held = JSON.parse(ok(NEW.hook(s, 'stop', 'Stop', { stop_hook_active: false, background_tasks: [] })).stdout);
      assert.equal(held.decision, 'block', JSON.stringify(held));
      assert.ok(held.reason.includes(SAYS_NEWER), held.reason);
    });
  }

  test('R6 the reader\'s own refusal covers a ledger.json whose first bytes do not show its revision (rewritten by another tool): the check never runs, and a hook writes nothing', () => {
    const s = newerLedger('reordered');
    const before = folderOf(s);
    const r = NEW.cli(s, 'verify', 'R1', '--run');
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, REFUSED);
    assert.ok(!s.marked(), 'the declared check ran before wl refused the ledger');
    assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT');
    const said = ok(NEW.hook(s, 'prompt', 'UserPromptSubmit', { prompt: 'Also fix the login.' })).stdout;
    assert.ok(said.includes(SAYS_NEWER), said);
    assert.deepEqual(folderOf(s), before);
  });

  test('R6 control: in this wl\'s own format the reader still rolls forward over an interrupted commit, and recovers a missing ledger.json: the check runs and passes', () => {
    for (const state of ['rolled', 'missing']) {
      const s = project();
      const { rev } = headOf(s.p.file);
      if (state === 'rolled') fs.copyFileSync(revFile(s, rev - 1), s.p.file); else fs.rmSync(s.p.file);
      assert.equal(newerFormat(s.p), null, state);
      assert.equal(readLedger(s.p).rev, rev, state);
      const r = NEW.cli(s, 'verify', 'R1', '--run');
      assert.equal(r.code, 0, `${state}: ${r.stderr}`);
      assert.ok(s.marked(), `${state}: the check did not run`);
      assert.doesNotMatch(ok(NEW.cli(s, 'status')).stdout, /newer than this wl/, state);
    }
  });
});

describe('WP-14/R6: a hook that refuses a newer-format ledger writes nothing, metrics.jsonl included', () => {
  const SUB = { stop_hook_active: false, agent_id: 'c42newer0000001', agent_type: 'workflow-subagent', last_assistant_message: 'Done.' };
  const HOOKS = [
    ['prompt', 'UserPromptSubmit', { prompt: 'Also fix the login.' }],
    ['subagent-stop', 'SubagentStop', SUB],
    ['instructions', 'InstructionsLoaded', { file_path: path.join(ROOT, 'CLAUDE.md'), load_reason: 'session_start' }],
    ['session-start', 'SessionStart', { source: 'resume' }],
    ['config-change', 'ConfigChange', { source: 'project_settings', file_path: path.join(ROOT, '.claude', 'settings.json') }],
  ];

  test('R6 a refusing prompt, SubagentStop or InstructionsLoaded hook (and a session start, and a config change) appends no metric line, and changes no file in the ledger\'s folder', () => {
    const s = newerLedger('main');
    const before = folderOf(s);
    const lines = () => readMetrics(s.p).length;
    const had = lines();
    for (const [event, name, patch] of HOOKS) {
      const r = ok(NEW.hook(s, event, name, patch));
      assert.equal(lines(), had, `the ${event} hook appended a line to metrics.jsonl on a ledger it refused: ${JSON.stringify(readMetrics(s.p).at(-1))}`);
      assert.deepEqual(folderOf(s), before, `the ${event} hook wrote in the ledger's folder`);
      // and still says what it said: the log-only hooks nothing, the others that the ledger is newer
      if (['instructions', 'config-change'].includes(event)) assert.equal(r.stdout, '', event);
      else assert.ok(r.stdout.includes(SAYS_NEWER), `${event}: ${r.stdout}`);
    }
  });

  test('R6 the Stop on that ledger holds, keeps its own count of the hold (holds/) and nothing else: no metric line', () => {
    const s = newerLedger('main');
    const before = folderOf(s);
    const had = readMetrics(s.p).length;
    fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: 'r42-stop', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
    const held = JSON.parse(ok(NEW.hook(s, 'stop', 'Stop', { stop_hook_active: false, background_tasks: [] })).stdout);
    assert.equal(held.decision, 'block', JSON.stringify(held));
    assert.equal(readMetrics(s.p).length, had, `the Stop appended a line to metrics.jsonl on a ledger it refused: ${JSON.stringify(readMetrics(s.p).at(-1))}`);
    const after = folderOf(s);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]);
    assert.deepEqual(changed.filter((f) => !f.startsWith(`holds${path.sep}`)), [], 'the Stop wrote outside holds/');
  });

  test('R6 control: on a ledger in this wl\'s own format every hook still leaves its metric line', () => {
    const s = project();
    for (const [event, name, patch] of HOOKS) {
      const had = readMetrics(s.p).length;
      ok(NEW.hook(s, event, name, patch));
      assert.equal(readMetrics(s.p).length, had + 1, event);
      assert.equal(readMetrics(s.p).at(-1).event, event);
    }
  });

  test('R6 what the code and the skill say of it: the refusal follows the resolved ledger, and a refusing hook writes nothing', () => {
    assert.match(read('lib', 'store.js'), /WP-14\/R6/, 'lib/store.js says which ledger the refusal looks at');
    const para = read('skills', 'work-ledger', 'reference', 'failure-recovery.md').split('\n').find((l) => /newer format/.test(l) && /before it runs a check/.test(l));
    assert.ok(para, 'reference/failure-recovery.md no longer has its line on the newer format');
    assert.match(para, /interrupted|recover/, 'the recovery page says the refusal covers a ledger the reader rolled forward to or recovered');
    assert.match(para, /metrics/, 'and that a refusing hook leaves no metric line');
  });
});

// ====================================================================================
// WP-10/R26. SubagentStop holds once for what it could not establish in time
// ====================================================================================

// The hook runs in a process of its own, as it does for the host, with these watched from inside:
// every open of the agent's transcript, every read of its meta file (the file can be made just
// after a read that found none), and every Atomics.wait (a wait is counted, not timed).
const PROBE = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const spec = JSON.parse(process.argv[2]);
const { runHook } = await import(pathToFileURL(spec.hooks).href);
const waits = [];
const wait = Atomics.wait;
Atomics.wait = (ta, i, v, ms) => { waits.push(ms); return wait(ta, i, v, ms); };
let opens = 0;
const open = fs.openSync;
fs.openSync = (file, ...rest) => {
  if (file === spec.transcript) {
    opens += 1;
    if (opens === 2 && spec.late) { const fd = open(file, 'a'); fs.writeSync(fd, spec.late); fs.closeSync(fd); }
  }
  return open(file, ...rest);
};
let metaReads = 0;
const readFile = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (file !== spec.meta) return readFile(file, ...rest);
  metaReads += 1;
  try { return readFile(file, ...rest); } catch (e) {
    // the host writes the meta file just after this read found none
    if (metaReads === 1 && spec.metaAfterFirstRead && e.code === 'ENOENT') fs.writeFileSync(file, spec.metaAfterFirstRead);
    throw e;
  }
};
// what is left of the hook's budget from here (the budget runs from the start of the process)
if (spec.left) process.env.WL_HOOK_BUDGET_MS = String(Math.ceil(performance.now()) + spec.left);
const t0 = performance.now();
const r = runHook('subagent-stop', JSON.stringify(spec.input), process.env, { cwd: spec.input.cwd, wl: 'wl' });
process.stdout.write(JSON.stringify({ code: r.code, stdout: r.stdout, stderr: r.stderr ?? '', waits, opens, metaReads, ms: performance.now() - t0 }));
`;
let probeFile;
const S3 = '42424242-dddd-4ddd-8ddd-000000000042';
const ENV3 = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998242' };

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r42-sub-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = (event, obj, { cwd = repo } = {}) => runWl(['hook', event], { cwd, env: ENV3, input: JSON.stringify({ session_id: S3, transcript_path: hostTranscript(repo, S3), cwd, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, hook, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
let agentN = 0;
/**
 * A subagent of `h` with a linked worktree of its own, the hook's cwd its parent's checkout.
 * `meta`: its meta file's content there from the start (a function of the worktree), or undefined
 * for none. `metaLate`: the same, written just after the hook's first read of the meta file found
 * none. `cwds`: where each transcript line says the subagent is ('parent', 'worktree', or a path).
 */
function subagent(h, { meta, metaLate, cwds = ['parent'] } = {}) {
  const id = `c42${String(++agentN).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r42-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  const where = { parent: h.repo, worktree: wt };
  const dir = path.join(path.dirname(hostTranscript(h.repo, S3)), S3, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `agent-${id}.jsonl`);
  const metaFile = transcript.replace(/\.jsonl$/, '.meta.json');
  const line = (cwd, text) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: S3, timestamp: new Date().toISOString(), cwd: where[cwd] ?? cwd, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
  fs.writeFileSync(transcript, cwds.map((c, i) => line(c, `step ${i + 1}`)).join(''));
  if (meta) fs.writeFileSync(metaFile, JSON.stringify(meta(wt)));
  const input = {
    session_id: S3, transcript_path: hostTranscript(h.repo, S3), cwd: h.repo, hook_event_name: 'SubagentStop', stop_hook_active: false,
    agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: transcript, last_assistant_message: 'Done.',
  };
  /** One stop, in the probe: {code, stdout, waits, opens, metaReads, ms}. `gitDir`: a directory put first on PATH. `active`: the host's stop_hook_active. */
  const stop = ({ left = 0, gitDir = null, active = false } = {}) => {
    probeFile ??= (() => { const f = path.join(tmpDir('wl-r42-probe-'), 'probe.mjs'); fs.writeFileSync(f, PROBE); return f; })();
    const spec = { hooks: path.join(ROOT, 'lib', 'hooks.js'), transcript, meta: metaFile, late: null, metaAfterFirstRead: metaLate ? JSON.stringify(metaLate(wt)) : null, left, input: { ...input, stop_hook_active: active } };
    const env = { ...BASE_ENV, ...ENV3, ...(gitDir ? { PATH: `${gitDir}${path.delimiter}${process.env.PATH}` } : {}) };
    const r = spawnSync(process.execPath, [probeFile, JSON.stringify(spec)], { cwd: h.repo, encoding: 'utf8', env, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  /** The same stop as the host sends it, through bin/wl. */
  const plain = () => h.hook('subagent-stop', input);
  return { id, wt, transcript, metaFile, stop, plain, dirty: (name = 'left.txt') => fs.writeFileSync(path.join(wt, name), 'x\n') };
}
const WITH_WORKTREE = (wt) => ({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
const NO_WORKTREE = () => ({ agentType: 'workflow-subagent', spawnedWithWorktree: false });
const blockedFor = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the subagent was let go');
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block', r.stdout);
  return o.reason;
};
const silent = (r) => assert.deepEqual([r.code, r.stdout], [0, ''], 'the subagent was held, or the hook said something');
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/**
 * A directory whose `git` is the real one after `body` (lines of sh) ran. For the body: $sub is
 * "status" for git status; $top is 1 for this hook's own rev-parse (the one that asks
 * --show-toplevel: the search for the ledger asks another, and is never slowed); $here is the
 * directory git was started in.
 */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r42-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nsub=; top=\nfor a in "$@"; do\n  if [ "$a" = status ]; then sub=status; fi\n  if [ "$a" = --show-toplevel ]; then top=1; fi\ndone\nhere=$(pwd -P)\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** The reason a subagent is held with when wl could not check its worktree: what happened, and what to do. */
const couldNotCheck = (reason) => {
  assert.match(reason, /couldn't check/, reason);
  assert.match(reason, /uncommitted/, reason);
  assert.match(reason, /in time/, reason);
  assert.match(reason, /git status/, reason);
  assert.match(reason, /commit/i, reason);
  assert.match(reason, /finish again/, reason);
  assert.doesNotMatch(reason, /left\.txt/, 'the reason names a file wl never saw');
};
/** The metric line of a stop whose worktree could not be checked: unknown, and why. */
const unknownOn = (m, why) => {
  assert.equal(m.uncommitted, null, `the metric line counts ${m.uncommitted} uncommitted files where wl could not look: ${JSON.stringify(m)}`);
  assert.equal(typeof m.uncommitted_unknown, 'string', JSON.stringify(m));
  assert.match(m.uncommitted_unknown, why);
};

describe('WP-10/R26: what SubagentStop can\'t establish in time holds the subagent once, with that as the reason', () => {
  test('R26 the reviewers\' reproduction: the second look is allowed, finding the worktree after the wait is slow, and git status is left short: held once, unknown on the metric line, and the second stop goes through', () => {
    const h = parent();
    // no meta file at the first read; the host writes it just after, naming the worktree
    const a = subagent(h, { metaLate: WITH_WORKTREE, cwds: ['parent'] });
    a.dirty();
    // the lookup of that worktree takes 1.7 s, and git status would need longer than all that is left
    const slow = gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then sleep 1.7; fi\nif [ "$sub" = status ]; then exec sleep 30; fi`);
    const r = a.stop({ left: 6000, gitDir: slow });
    assert.equal(r.waits.length, 1, `the fixture is the allowed wait: ${JSON.stringify(r.waits)}`);
    assert.equal(r.metaReads, 2);
    couldNotCheck(blockedFor(r));
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from], ['block', 'meta'], JSON.stringify(m));
    unknownOn(m, /git status did not answer in time/);
    // once: the second stop in a row goes through, whatever the worktree holds
    silent(a.plain());
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
  });

  test('R26 the reviewers\' reproduction: a rev-parse that does not answer in time leaves the subagent\'s own worktree unknown: held once with that reason, never `uncommitted: 0`', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    const r = a.stop({ left: 1500, gitDir: gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then exec sleep 30; fi`) });
    const reason = blockedFor(r);
    couldNotCheck(reason);
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from], ['block', null], JSON.stringify(m));
    unknownOn(m, /git rev-parse did not answer in time/);
    // the second stop goes through, and a third (git answering) holds for the file, as a first stop does
    silent(a.plain());
    assert.match(blockedFor(a.stop()), /left\.txt/);
    assert.deepEqual(h.metrics(a.id).map((x) => [x.result, x.uncommitted]), [['block', null], ['yield', 1], ['block', 1]]);
  });

  test('R26 so does a rev-parse that fails without an answer (killed): unknown, with git\'s failure as the reason', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    const r = a.stop({ gitDir: gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then kill -KILL $$; fi`) });
    couldNotCheck(blockedFor(r));
    const [m] = h.metrics(a.id);
    assert.equal(m.result, 'block');
    unknownOn(m, /git rev-parse failed \(signal SIGKILL\)/);
    assert.doesNotMatch(m.uncommitted_unknown, /in time/);
  });

  test('R26 a worktree the transcript names, with no meta file: its rev-parse not answering is unknown too, and held once', () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent', 'worktree'] });
    a.dirty();
    const r = a.stop({ left: 1500, gitDir: gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then exec sleep 30; fi`) });
    couldNotCheck(blockedFor(r));
    assert.deepEqual(r.waits, [], 'unknown already: there is nothing a second look could add');
    unknownOn(h.metrics(a.id)[0], /git rev-parse did not answer in time/);
  });

  // Changed in round 25 (WP-10/R28 b): this test expected the first stop to go through silently
  // ("nothing is held: never a second block"), which lost the warning R26 requires. The first stop
  // holds now; what keeps it from a second block is the host's stop_hook_active on the next stop.
  test('R26, as WP-10/R28 changed it: where the hold can\'t be counted (holds/ is not writable), the first stop still holds; the host\'s stop_hook_active lets the next one through', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    fs.rmSync(path.join(h.p.dir, 'holds'), { recursive: true, force: true });
    fs.writeFileSync(path.join(h.p.dir, 'holds'), 'not a directory\n');
    const r = a.stop({ left: 1500, gitDir: gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then exec sleep 30; fi`) });
    couldNotCheck(blockedFor(r));
    const [m] = h.metrics(a.id);
    assert.equal(m.result, 'block');
    unknownOn(m, /git rev-parse did not answer in time/);
    silent(a.stop({ active: true }));
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
  });

  test('R26 control: a clean worktree goes through: 0 uncommitted files, no reason beside it, no hold kept', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    silent(a.stop());
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted], ['silent', 'meta', 0]);
    assert.ok(!Object.hasOwn(m, 'uncommitted_unknown'), JSON.stringify(m));
    // and a dirty one is still held for its files, by name
    a.dirty();
    assert.match(blockedFor(a.stop()), /left\.txt/);
  });

  test('R26 control: a subagent whose meta file says it has no worktree of its own is never held, though no rev-parse answers', () => {
    const h = parent();
    const a = subagent(h, { meta: NO_WORKTREE, cwds: ['parent', 'worktree'] });
    a.dirty();
    const r = a.stop({ left: 1500, gitDir: gitThat('if [ -n "$top" ]; then exec sleep 30; fi') });
    silent(r);
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted], ['silent', null, 0], JSON.stringify(m));
    assert.ok(!Object.hasOwn(m, 'uncommitted_unknown'), JSON.stringify(m));
    assert.ok(!fs.existsSync(path.join(h.p.dir, 'holds', 'subagents.json')), 'a hold was counted');
  });

  test('R26 control: nor is one for whom rev-parse answered and found no linked worktree: in its parent\'s checkout, or outside git', () => {
    const h = parent();
    const outside = tmpDir('wl-r42-nogit-');
    for (const cwds of [['parent'], ['parent', outside]]) {
      const a = subagent(h, { cwds });
      a.dirty(); // a worktree that is not this subagent's, as far as anything says
      const r = a.stop();
      silent(r);
      const [m] = h.metrics(a.id);
      assert.deepEqual([m.result, m.worktree_from, m.uncommitted], ['silent', null, 0], JSON.stringify(m));
      assert.ok(!Object.hasOwn(m, 'uncommitted_unknown'), JSON.stringify(m));
    }
  });

  test('R26 what describes the hook says so: no reserve in the code, and the skill\'s line says unknown is held once', () => {
    const src = read('lib', 'hooks.js');
    assert.ok(!src.includes('GIT_RESERVE_MS'), 'lib/hooks.js still reserves time for git: with unknown held, the reserve decides nothing');
    assert.ok(!src.includes('worktree_wait_skipped'), 'and still records a skipped wait');
    assert.match(src, /WP-10\/R26/);
    const line = read('skills', 'work-ledger', 'reference', 'gate.md').split('\n').find((l) => l.includes('SubagentStop'));
    assert.match(line, /unknown/);
    assert.match(line, /held once|holds? (?:it|the subagent) once/);
    assert.doesNotMatch(line, /nothing is held/);
    assert.doesNotMatch(line, /worktree_wait_skipped/);
  });
});
