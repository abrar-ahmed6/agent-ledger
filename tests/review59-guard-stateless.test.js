// Tests first for WP-14/R18 (the owner's A-100, 11 Dec 2026: "Drop the count, one round"): bin/wl-stop-guard
// keeps no state at all. When wl answers, its answer goes out byte for byte, with no file I/O. When wl
// can't answer, the guard holds once per turn by the host's stop_hook_active (unset: held; set: let
// through), always with a visible message, and writes, reads and removes nothing. A-100 replaces
// WP-3/R2's limit of three holds with one hold per turn. (wl's own repeat rule, three ignored blocks
// before a turn may end, is unchanged.) The one known limit: a turn that wl itself already blocked
// (the flag set by wl's own block, for open work) gets no hold of the guard's.
//
// Codex round 37 (docs/reviews/2026-12-02/round37-codex-verdict.json) found seven rare cases in
// WP-14/R17's per-session count, each in its storage or its sweep:
//   1. a count of six left by a failed clean-up let the next streak through with no hold;
//   2. a malformed count file (any string as its time) decided a Stop;
//   3. the clean-up after wl answered ran before the answer went out, so a stalled removal could
//      push a valid block past the host's 30 s;
//   4. a second write to a place that had kept the count could fail and drop it, and the turn was
//      let through by stop_hook_active;
//   5. after a clock jump of more than a week, another session's sweep could delete an in-flight
//      temp file, and the turn was let through;
//   6. the sweep looked at every count file before the block went out, so thousands of them could
//      push a block past 30 s;
//   7. the sweep could delete a count renamed into place since it looked.
// With no count, none can happen. Each is written below as the property that now holds.
//
// The guard is the shipped file, beside a stand-in bin/wl, run as the host runs it, with a HOME,
// state folder, XDG_STATE_HOME and temp folder of its own. What a real process can't do to its own
// files on demand (slow or failing storage, a clock jump, a spawn that throws) is done inside the
// guard's process by a preload (node --require), which also records every file call that names one
// of those four places. Old count files (R17's per session, R16's stop-guard.json and its lock) are
// planted where a test says so, to show they are never read, kept or cleaned.
//
// Each test but those marked "control" fails on the guard before WP-14/R18.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CEILING, HARNESS, ROOT, tmpDir, onThisMac } from './helpers.js';

// ---------- shared fixtures ----------

const GUARD = path.join(ROOT, 'bin', 'wl-stop-guard');
const DAY = 24 * 60 * 60 * 1000;
const ACTIVE = { stop_hook_active: true };
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
let n = 0;
const sessionId = () => `59595959-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

// What earlier guards kept, to plant: R17's file per session (<place>/stop-guard/<sha-256 of the
// session key>.json, {n, at}), and R16's one stop-guard.json with its stop-guard.lock.
const SUB = 'stop-guard';
const countFile = (place, session) => path.join(place, SUB, `${sha(`s:${session}`)}.json`);
function plantCount(place, session, count, { at = new Date().toISOString(), ageDays = 0 } = {}) {
  const file = countFile(place, session);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ n: count, at }), { mode: 0o600 });
  if (ageDays) { const then = new Date(Date.now() - ageDays * DAY); fs.utimesSync(file, then, then); }
  return file;
}
function plantOld(place, session, count, lockPid) {
  fs.mkdirSync(place, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(place, 'stop-guard.json'), JSON.stringify({ [`s:${session}`]: { n: count, at: new Date().toISOString() } }), { mode: 0o600 });
  const lock = path.join(place, 'stop-guard.lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, `owner.${'ef'.repeat(8)}`), JSON.stringify({ pid: lockPid, at: new Date().toISOString() }), { mode: 0o600 });
}
/** Every entry under `dir`, with its mode and time, and a file's text: what "left as it was" compares. */
function holding(dir) {
  const out = {};
  const walk = (d, rel) => {
    let names;
    try { names = fs.readdirSync(d).sort(); } catch { return; }
    for (const name of names) {
      const f = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(f);
      const mode = (st.mode & 0o777).toString(8);
      if (st.isSymbolicLink()) out[r] = `-> ${fs.readlinkSync(f)}`;
      else if (st.isDirectory()) { out[`${r}/`] = `${mode} ${st.mtimeMs}`; walk(f, r); }
      else out[r] = `${mode} ${st.mtimeMs} ${fs.readFileSync(f, 'utf8')}`;
    }
  };
  walk(dir, '');
  return out;
}

// A stand-in for fs (and the clock, and spawn) inside the guard's own process, loaded before it
// (node --require); the guard's file is the shipped one, unchanged. For each file call that names a
// path under one of the folders in R59_WATCH (the HOME, state folder, XDG_STATE_HOME and temp folder
// the guard is given):
// - R59_LOG=<file>: the call's name and path are added to that file;
// - R59_SLOW=<call>:<ms>,…: the call waits that long first (slow storage);
// - R59_FAIL=<call>,…: the call fails with ENOSPC (a full disk).
// And R59_CLOCK_MS: Date.now() runs that far ahead; R59_SPAWN_THROW: child_process.spawn throws.
const PRELOAD = path.join(tmpDir('wl-r59-preload-'), 'storage.cjs');
fs.writeFileSync(PRELOAD, String.raw`
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const env = process.env;
const watched = (env.R59_WATCH || '').split(':').filter(Boolean);
const under = (f) => typeof f === 'string' && watched.some((d) => f === d || f.startsWith(d + path.sep));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const slow = Object.fromEntries((env.R59_SLOW || '').split(',').filter(Boolean).map((x) => [x.split(':')[0], Number(x.split(':')[1])]));
const failing = new Set((env.R59_FAIL || '').split(',').filter(Boolean));
const append = fs.appendFileSync;
const calls = ['lstatSync', 'statSync', 'existsSync', 'accessSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'openSync', 'mkdirSync', 'mkdtempSync', 'readdirSync', 'opendirSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'copyFileSync', 'utimesSync', 'chmodSync', 'realpathSync', 'symlinkSync', 'linkSync'];
for (const name of calls) {
  const real = fs[name];
  if (typeof real !== 'function') continue;
  const wrapped = function (...args) {
    const hit = args.slice(0, 2).find(under);
    if (hit) {
      if (env.R59_LOG) append(env.R59_LOG, name + ' ' + hit + '\n');
      if (slow[name]) pause(slow[name]);
      if (failing.has(name)) throw Object.assign(new Error('ENOSPC: no space left on device, ' + name + " '" + hit + "' (injected by the test)"), { code: 'ENOSPC', errno: -28, syscall: name, path: hit });
    }
    return real.apply(this, args);
  };
  if (real.native) wrapped.native = real.native;
  fs[name] = wrapped;
}
if (env.R59_CLOCK_MS) { const now = Date.now; Date.now = () => now() + Number(env.R59_CLOCK_MS); }
if (env.R59_SPAWN_THROW) cp.spawn = function () { throw new Error('spawn failed (injected by the test)'); };
syncBuiltinESMExports();
`);

// A stand-in bin/wl: fails as a wl that can't run does (exit 1, an error on stderr). With R59_WL_OK
// it answers with nothing, with R59_WL_SAY it prints that, and R59_WL_ERR goes to its stderr first;
// with R59_WL_HANG it never ends. R59_WL_STARTED and R59_ANSWERED get the time it started, and the
// time it answered or failed.
const STAND_IN = String.raw`#!/usr/bin/env node
const e = process.env;
const fs = process.getBuiltinModule('node:fs');
if (e.R59_WL_STARTED) fs.writeFileSync(e.R59_WL_STARTED, String(Date.now()));
if (e.R59_WL_HANG) {
  setTimeout(() => {}, 120000);
} else {
  if (e.R59_ANSWERED) fs.writeFileSync(e.R59_ANSWERED, String(Date.now()));
  if (e.R59_WL_ERR) process.stderr.write(e.R59_WL_ERR);
  if (e.R59_WL_OK || e.R59_WL_SAY) {
    if (e.R59_WL_SAY) process.stdout.write(e.R59_WL_SAY, () => process.exit(0)); else process.exit(0);
  } else {
    process.stderr.write('Error: stand-in wl is broken\n    at somewhere\n', () => process.exit(1));
  }
}
`;
/** The shipped guard beside the stand-in bin/wl, with a HOME, state folder, XDG_STATE_HOME and temp folder of its own. */
function standIn() {
  const dir = tmpDir('wl-r59-guard-');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'wl'), STAND_IN, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  const guard = path.join(dir, 'bin', 'wl-stop-guard');
  fs.copyFileSync(GUARD, guard);
  fs.chmodSync(guard, 0o755);
  return { guard, cwd: dir, home: tmpDir('wl-r59-home-'), state: path.join(tmpDir('wl-r59-state-'), 'wl'), xdg: tmpDir('wl-r59-xdg-'), tmp: tmpDir('wl-r59-tmp-') };
}
/** The places an earlier guard kept counts in, for this fixture. */
const tempPlace = (f) => path.join(f.tmp, `wl-stop-guard-${process.getuid?.() ?? 'user'}`);
/** The folders the guard is given, each watched: the state folder's parent, as the guard would make the state folder itself. */
const given = (f) => [f.home, path.dirname(f.state), f.xdg, f.tmp];
const guardEnv = (f, env) => ({
  PATH: process.env.PATH, HOME: f.home, TMPDIR: f.tmp, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS,
  WL_STATE_DIR: f.state, XDG_STATE_HOME: f.xdg, R59_WATCH: given(f).join(':'), ...env,
});
const stopInput = (session, cwd, extra = {}) => JSON.stringify({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
/** The Stop as the host runs it: {status, stdout, stderr, out (what it printed, parsed), ms (the guard's whole run)}. */
function run(f, session, extra = {}, env = {}) {
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--require', PRELOAD, f.guard], { cwd: f.cwd, encoding: 'utf8', timeout: 60000, env: guardEnv(f, env), input: stopInput(session, f.cwd, extra) });
  const ended = Date.now();
  assert.equal(r.error, undefined, `the guard ran: ${r.error?.message}`);
  assert.equal(r.status, 0, `the guard always exits 0: ${r.stderr}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: r.stdout.trim() ? JSON.parse(r.stdout) : {}, ms: ended - started, ended };
}
const stop = (f, session, extra = {}, env = {}) => run(f, session, extra, env).out;
const decisions = (outs) => outs.map((o) => o.decision ?? 'let through');
/** A file for the stand-in wl to write a time into. */
const timeFile = (name) => path.join(tmpDir('wl-r59-time-'), name);
const timeIn = (file) => Number(fs.readFileSync(file, 'utf8'));

// ====================================================================================
// the guard keeps no state
// ====================================================================================

describe('WP-14/R18 the guard keeps no state: when wl can\'t answer it holds once per turn by stop_hook_active, visibly, and reads, writes and removes nothing', () => {
  test('R18 no file or folder is made anywhere: with a temp HOME, WL_STATE_DIR, XDG_STATE_HOME and TMPDIR, after holds, a release and wl\'s answers, each folder holds what it held before', () => {
    const configs = {
      'WL_STATE_DIR set': {},
      'XDG_STATE_HOME set, no WL_STATE_DIR': { WL_STATE_DIR: undefined },
      'neither (HOME/.local/state)': { WL_STATE_DIR: undefined, XDG_STATE_HOME: undefined },
    };
    for (const [what, env] of Object.entries(configs)) {
      const f = standIn();
      const s = sessionId();
      const was = given(f).map(holding);
      stop(f, s, {}, env);
      stop(f, s, ACTIVE, env);
      stop(f, s, {}, { ...env, R59_WL_OK: '1' });
      stop(f, s, {}, { ...env, R59_WL_SAY: '{"decision":"block","reason":"R1 is open"}' });
      stop(f, s, {}, env);
      stop(f, s, ACTIVE, env);
      assert.deepEqual(given(f).map(holding), was, `${what}: the guard made, changed or removed something in HOME, the state folder, XDG_STATE_HOME or the temp folder`);
    }
  });

  test('R18 the guard looks in none of those places: no file call names HOME, the state folder, XDG_STATE_HOME or the temp folder (each call recorded by a preload in the guard\'s process)', () => {
    const f = standIn();
    const s = sessionId();
    const log = path.join(tmpDir('wl-r59-log-'), 'calls');
    fs.writeFileSync(log, '');
    const env = { R59_LOG: log };
    stop(f, s, {}, env);
    stop(f, s, ACTIVE, env);
    stop(f, s, {}, { ...env, R59_WL_OK: '1' });
    stop(f, s, {}, { ...env, R59_WL_SAY: '{"decision":"block","reason":"R1 is open"}' });
    assert.equal(fs.readFileSync(log, 'utf8'), '', 'the guard looked in a place it keeps nothing in');
  });

  test('R18 held with stop_hook_active unset, visibly (the reason and message it gave before); let through with it set, visibly: wl\'s Stop hook is broken, the guard let the turn end because a Stop hook already blocked once in this turn, this turn\'s work was not checked, and how to fix it', () => {
    const f = standIn();
    const held = stop(f, sessionId());
    assert.equal(held.decision, 'block', JSON.stringify(held));
    assert.match(held.reason, /^wl's Stop hook could not run, so this turn was not checked: bin\/wl exited with code 1: Error: stand-in wl is broken/);
    assert.match(held.reason, /help` shows the error\) or tell the owner that the work ledger is broken\. Don't end the turn as if it had been checked\.$/);
    assert.equal(held.systemMessage, 'wl: the Stop hook is broken (bin/wl exited with code 1: Error: stand-in wl is broken).');
    const through = stop(f, sessionId(), ACTIVE); // a session's first failed Stop, the flag set by an earlier block
    assert.equal(through.decision, undefined, `the turn is held: ${JSON.stringify(through)}`);
    assert.equal(through.reason, undefined);
    for (const said of [/^wl: the Stop hook is broken \(bin\/wl exited with code 1: Error: stand-in wl is broken\)\./, /let the turn end: a Stop hook already blocked once in this turn\. /, /This turn's work was not checked\./, /Fix wl: `node ".*\/bin\/wl" help` shows the error\.$/]) {
      assert.match(through.systemMessage, said);
    }
  });

  test('R18 one hold per turn: a failed Stop with the flag unset is held, the next (the flag set by that hold) is let through, and the next turn (the flag unset again) is held again', () => {
    const f = standIn();
    const s = sessionId();
    const outs = [stop(f, s), stop(f, s, ACTIVE), stop(f, s), stop(f, s, ACTIVE), stop(f, s, ACTIVE)];
    assert.deepEqual(decisions(outs), ['block', 'let through', 'block', 'let through', 'let through'], JSON.stringify(outs).slice(0, 900));
  });

  test('R18 wl\'s answer goes out byte for byte (a block, a note, nothing), its stderr with it, and nothing is read or written: the session\'s old count files stay as they were', () => {
    const f = standIn();
    const s = sessionId();
    plantCount(f.state, s, 2);
    plantCount(tempPlace(f), s, 2);
    plantOld(f.state, s, 2, process.pid);
    const was = given(f).map(holding);
    for (const said of ['{"decision":"block","reason":"R1 is open \\u2014 verify it","systemMessage":"1 open · ünïcode"}\n', '  {"systemMessage":"wl: nothing open"}  ', '']) {
      const r = run(f, s, ACTIVE, said ? { R59_WL_SAY: said, R59_WL_ERR: 'wl: a line on stderr\n' } : { R59_WL_OK: '1', R59_WL_ERR: 'wl: a line on stderr\n' });
      assert.equal(r.stdout, said, 'wl\'s answer, unchanged');
      assert.equal(r.stderr, 'wl: a line on stderr\n', 'wl\'s stderr, passed on');
    }
    assert.deepEqual(given(f).map(holding), was, 'the guard touched a count file after wl answered');
  });

  test('R18 the timings: a wl that hangs is blocked at the guard\'s own limit, and nothing after the limit waits (each file call into the four places slowed to 1 s by a preload changes nothing)', () => {
    const f = standIn();
    const started = timeFile('started');
    const slow = 'lstatSync:1000,statSync:1000,existsSync:1000,readFileSync:1000,writeFileSync:1000,mkdirSync:1000,readdirSync:1000,renameSync:1000,unlinkSync:1000';
    const r = run(f, sessionId(), {}, { R59_WL_HANG: '1', R59_WL_STARTED: started, WL_STOP_GUARD_TIMEOUT_MS: '1500', R59_SLOW: slow });
    assert.equal(r.out.decision, 'block', JSON.stringify(r.out));
    assert.match(r.out.reason, /did not finish in 1\.5 s/);
    const after = r.ended - timeIn(started);
    assert.ok(after < 1500 + 2500, `the block came ${after} ms after wl started, with the guard's limit at 1500 ms: something after the limit waited`);
  });

  test('R18 control (L1): the guard\'s own failure (spawn throwing, by a preload) blocks with the flag unset and lets the turn end with it set, visibly, as it did before', () => {
    const f = standIn();
    const held = stop(f, sessionId(), {}, { R59_SPAWN_THROW: '1' });
    assert.equal(held.decision, 'block', JSON.stringify(held));
    assert.match(held.reason, /^wl-stop-guard itself failed: spawn failed \(injected by the test\)\. This turn was not checked/);
    assert.match(held.systemMessage, /the Stop hook is broken \(wl-stop-guard itself failed/);
    const through = stop(f, sessionId(), ACTIVE, { R59_SPAWN_THROW: '1' });
    assert.equal(through.decision, undefined, JSON.stringify(through));
    assert.match(through.systemMessage, /wl-stop-guard itself failed: spawn failed/);
    assert.match(through.systemMessage, /It let the turn end: a Stop hook already blocked once in this turn\. This turn's work was not checked\./);
  });

  test('R18 the guard\'s code keeps nothing: it names no state folder (WL_STATE_DIR, XDG_STATE_HOME, .local), no temp folder (tmpdir), no count (createHash), and no call that looks for, lists, writes or removes a file', () => {
    const code = fs.readFileSync(GUARD, 'utf8').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
    for (const word of ['WL_STATE_DIR', 'XDG_STATE_HOME', '.local', 'tmpdir', 'createHash', 'lstatSync', 'statSync', 'readFileSync', 'readdirSync', 'writeFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'openSync']) {
      assert.ok(!code.includes(word), `the guard's code still has ${word}`);
    }
  });
});

// ====================================================================================
// round 37's seven cases, as the properties that now hold
// ====================================================================================

describe('WP-14/R18 round 37\'s seven cases can\'t happen: there is no count to read, keep, clear or sweep', () => {
  test('R18 round 37 #1: a stale count of six can\'t release a fresh streak, since no count is read (six planted in the state folder, the temp folder cleared): the first failed Stop with the flag unset is held, and the file is left as it was', () => {
    const f = standIn();
    const s = sessionId();
    plantCount(f.state, s, 6);
    const was = given(f).map(holding);
    const first = stop(f, s);
    assert.equal(first.decision, 'block', `a stale count let a fresh streak's first failed Stop through: ${JSON.stringify(first)}`);
    assert.deepEqual(given(f).map(holding), was);
  });

  test('R18 round 37 #2: a malformed count file can\'t decide a Stop, since none is read: {"n":6,"at":""} in the state folder, and {"n":3,"at":"bad timestamp"} with the temp folder a file', () => {
    {
      const f = standIn();
      const s = sessionId();
      plantCount(f.state, s, 6, { at: '' });
      assert.equal(stop(f, s).decision, 'block', 'a count of six with an empty time let the first failed Stop through');
    }
    {
      const f = standIn();
      const s = sessionId();
      plantCount(f.state, s, 3, { at: 'bad timestamp' });
      f.tmp = path.join(tmpDir('wl-r59-notmp-'), 'a-file');
      fs.writeFileSync(f.tmp, '');
      assert.equal(stop(f, s).decision, 'block', 'a count of three with a bad time let the first failed Stop through');
    }
  });

  test('R18 round 37 #3: after wl answers no storage is touched, so a removal that stalls (26 s each, by a preload) can\'t delay wl\'s block: it goes out within 2.5 s of wl\'s answer', () => {
    const f = standIn();
    const s = sessionId();
    plantCount(f.state, s, 2);
    plantCount(tempPlace(f), s, 2);
    const answered = timeFile('answered');
    const block = '{"decision":"block","reason":"R1 is open: verify it"}\n';
    const r = run(f, s, ACTIVE, { R59_WL_SAY: block, R59_ANSWERED: answered, R59_SLOW: 'unlinkSync:26000,renameSync:26000,writeFileSync:26000' });
    assert.equal(r.stdout, block, 'wl\'s answer, unchanged');
    const after = r.ended - timeIn(answered);
    assert.ok(after < onThisMac(2500), `wl's block went out ${after} ms after wl gave it: storage work after wl answers can push it past the host's 30 s`);
  });

  test('R18 round 37 #4: no write is made, so none can fail and drop a count: with every write into the four places failing (ENOSPC, by a preload), the decisions are the flag\'s alone, the same as with storage working', () => {
    for (const [what, env] of [['storage working', {}], ['every write failing', { R59_FAIL: 'writeFileSync,mkdirSync,renameSync,openSync,appendFileSync' }]]) {
      const f = standIn();
      const s = sessionId();
      const outs = [stop(f, s, {}, env), stop(f, s, ACTIVE, env), stop(f, sessionId(), ACTIVE, env)];
      assert.deepEqual(decisions(outs), ['block', 'let through', 'let through'], `${what}: ${JSON.stringify(outs).slice(0, 600)}`);
    }
  });

  test('R18 round 37 #5: a clock jump changes nothing (8 days ahead, by a preload): there is no sweep and no temp file to lose, so other sessions\' fresh count files and an in-flight temp file stay as they were, and the Stop is held', () => {
    const f = standIn();
    const s = sessionId();
    for (const place of [f.state, tempPlace(f)]) {
      plantCount(place, sessionId(), 2);
      fs.writeFileSync(`${plantCount(place, sessionId(), 1)}.${'ab'.repeat(8)}.tmp`, JSON.stringify({ n: 2, at: new Date().toISOString() }), { mode: 0o600 });
    }
    const was = given(f).map(holding);
    const r = run(f, s, {}, { R59_CLOCK_MS: String(8 * DAY) });
    assert.equal(r.out.decision, 'block');
    assert.deepEqual(given(f).map(holding), was, 'a file was removed or changed after the clock jumped');
  });

  test('R18 round 37 #6: thousands of count files can\'t delay a block, since none is looked at (2,000 planted, each look at one slowed to 5 ms by a preload): the block goes out within 2.5 s of wl\'s failure', () => {
    const f = standIn();
    const sub = path.join(f.state, SUB);
    fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(sub, `${sha(`other ${i}`)}.json`), JSON.stringify({ n: 1, at: new Date().toISOString() }), { mode: 0o600 });
    const failed = timeFile('failed');
    const r = run(f, sessionId(), {}, { R59_ANSWERED: failed, R59_SLOW: 'lstatSync:5,statSync:5,readFileSync:5' });
    assert.equal(r.out.decision, 'block');
    const after = r.ended - timeIn(failed);
    assert.ok(after < onThisMac(2500), `the block went out ${after} ms after wl failed: storage work before the block can push it past the host's 30 s`);
  });

  test('R18 round 37 #7: nothing is ever deleted: count files a week old and fresh ones, of other sessions and the session\'s own, stay through holds, a release and wl\'s answer', () => {
    const f = standIn();
    const s = sessionId();
    for (const place of [f.state, tempPlace(f)]) {
      for (let i = 0; i < 6; i++) plantCount(place, sessionId(), 1, { ageDays: 8 });
      plantCount(place, sessionId(), 2);
      plantCount(place, s, 1, { ageDays: 8 });
    }
    const was = given(f).map(holding);
    stop(f, s);
    stop(f, s, ACTIVE);
    stop(f, s, {}, { R59_WL_OK: '1' });
    stop(f, s);
    assert.deepEqual(given(f).map(holding), was, 'a count file was removed or changed');
  });

  test('R18 old count files and locks are ignored: R16\'s stop-guard.json and stop-guard.lock (its holder running) and R17\'s per-session files (three in the state folder, six in the temp folder): the first failed Stop with the flag unset is held, the next with it set let through, and every planted file stays as it was', () => {
    const f = standIn();
    const s = sessionId();
    plantOld(f.state, s, 3, process.pid);
    plantCount(f.state, s, 3);
    plantCount(tempPlace(f), s, 6);
    const was = given(f).map(holding);
    assert.deepEqual(decisions([stop(f, s), stop(f, s, ACTIVE)]), ['block', 'let through']);
    assert.deepEqual(given(f).map(holding), was, 'an old count file or lock was read into the decision, changed or removed');
    assert.ok(exists(path.join(f.state, 'stop-guard.lock')));
  });
});
