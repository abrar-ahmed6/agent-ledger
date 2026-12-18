// The three known limits Codex round 35 rejected, which the owner asked fixed in one round (A-88,
// "Fix all three, one round"), tests first. WP-14/R16, three points:
//
// (a) K10 (P2, both runs): bin/wl-stop-guard changed its per-session count in stop-guard.json by
//     read, change, replace, with nothing held between. Session B read the file while A's count
//     was three; A was let through and cleared its count (or wl answered again, which clears it
//     too); B then replaced the file with what it had read, A's three included. A's next failed
//     Stop, the first of a fresh turn, was let through as "three blocks". The count is changed
//     under a lock of its own: a folder stop-guard.lock beside the file, holding one file
//     owner.<token> with {pid, at}, as lib/store.js's acquire has it. A lock whose holder has
//     ended is recovered at once; one older than any hook can run (35 s) whoever holds it. Where
//     the lock can't be had in time, the count can't be kept there: (c).
// (b) K11 (P2, both runs): on a filesystem that folds case (macOS), the walk (lib/store.js
//     ceilings, foldersUp) followed a ceiling entry's links with the OS's realpath, which answers
//     in the case on disk. git 2.55 follows the links itself and keeps every name as written, then
//     compares bytes with the folder it is in: an entry spelled in another case is no ceiling to
//     git. So with GIT_CEILING_DIRECTORIES naming this checkout's folder in another case, git found the checkout from
//     lib/, and a relative WL_LEDGER_DIR=docs resolved to lib/docs; outside git, a trusted ledger
//     in the folder above was passed by for a new one below. Measured on git 2.55.0, 11 Dec 2026
//     (the table below pins it): the same holds for a link whose target is written in another
//     case, and for a name in another Unicode form.
// (c) K5 (P2, alpha.13): where the guard could not keep its count (an unsafe state folder), it
//     let the turn end whenever stop_hook_active was set, which may come from an earlier,
//     unrelated block: the first failed lookup was let through. It keeps a count of its own in a
//     second place instead, a folder of this account's in the temp folder
//     (<os.tmpdir()>/wl-stop-guard-<uid>/stop-guard.json, checked and locked as the first), says
//     so in each hold, and lets the turn end after three holds counted there. Only where no count
//     can be kept in either place is it one block per turn by stop_hook_active, as before: a guard
//     with nowhere to count sees the flag and nothing else, so it either trusts it or holds the
//     session forever.
//
// Since WP-14/R18 (the owner's A-100, 11 Dec: "Drop the count, one round") the guard keeps no state:
// no count, no lock, no file. When wl can't answer it holds once per turn by stop_hook_active (unset:
// held; set: let through, visibly). So K10 can't happen: nothing is shared, and no file is written.
// K5's flag is now the rule, with its one known limit: a flag set by an earlier block in the same turn
// (wl's own, for open work) lets a failure through at once, visibly, and the next turn holds again.
// The tests of (a) and (c) protect those properties now, each under the start of its old name; (b),
// K11, is unchanged. (WP-14/R17's file per session came between; it is gone with the count.)
//
// Each test but those marked "control" fails on the code before the fix.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CEILING, ROOT, HARNESS, TEST_TMP, gitRepo, tmpDir, onThisMac } from './helpers.js';
import * as store from '../lib/store.js';
import { addReq, newPackage, touchSession } from '../lib/model.js';

const { findLedger, ledgerPaths, resolveLedgerDir, update } = store;

// ---------- shared fixtures ----------

const GUARD = path.join(ROOT, 'bin', 'wl-stop-guard');
const LOCK = 'stop-guard.lock'; // the lock the guard before WP-14/R17 changed its one counter file under
const UID = typeof process.getuid === 'function' ? process.getuid() : null;
const LINE = 'fatal: not a git repository (or any of the parent directories): .git';
const ACTIVE = { stop_hook_active: true };
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
let n = 0;
const sessionId = () => `57575757-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
/** Every file under `dir` with its text ({} when it is not there). */
function holding(dir) {
  if (!exists(dir) || !fs.statSync(dir).isDirectory()) return {};
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).sort();
  return Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
}

/**
 * The shipped guard beside a stand-in bin/wl: that one fails as a wl that can't run does, or (with
 * R57_WL_OK in its environment) answers with nothing, as a Stop with nothing to hold. With a state
 * folder and a temp folder of its own.
 */
function standIn() {
  const dir = tmpDir('wl-r57-guard-');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'wl'), "#!/usr/bin/env node\nif (process.env.R57_WL_OK) process.exit(0);\nprocess.stderr.write('Error: stand-in wl is broken\\n    at somewhere\\n'); process.exit(1);\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  fs.copyFileSync(GUARD, path.join(dir, 'bin', 'wl-stop-guard'));
  fs.chmodSync(path.join(dir, 'bin', 'wl-stop-guard'), 0o755);
  return { guard: path.join(dir, 'bin', 'wl-stop-guard'), cwd: dir, state: path.join(tmpDir('wl-r57-state-'), 'wl'), tmp: tmpDir('wl-r57-tmp-') };
}
const guardEnv = (f, env) => ({ PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: f.tmp, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: f.state, ...env });
const stopInput = (session, cwd, extra = {}) => JSON.stringify({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
const parsed = (status, stdout, stderr) => {
  assert.equal(status, 0, `the guard always exits 0: ${stderr}`);
  return stdout.trim() ? JSON.parse(stdout) : {};
};
/** The Stop as the host runs it, for `session`: what the guard printed, parsed ({} for nothing). */
function stop(f, session, extra = {}, env = {}) {
  const r = spawnSync(process.execPath, [f.guard], { cwd: f.cwd, encoding: 'utf8', timeout: 60000, env: guardEnv(f, env), input: stopInput(session, f.cwd, extra) });
  assert.equal(r.error, undefined, `the guard ran: ${r.error?.message}`);
  return parsed(r.status, r.stdout, r.stderr);
}
/** The same, not waited for: {done: a promise of what it printed, ended: whether it has}. */
function stopAsync(f, session, extra = {}, env = {}) {
  const child = spawn(process.execPath, [f.guard], { cwd: f.cwd, env: guardEnv(f, env), stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', (c) => out.push(c));
  child.stderr.on('data', (c) => err.push(c));
  const run = { ended: false };
  run.done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => { run.ended = true; try { resolve(parsed(code, Buffer.concat(out).toString(), Buffer.concat(err).toString())); } catch (e) { reject(e); } });
  });
  child.stdin.end(stopInput(session, f.cwd, extra));
  return run;
}
const decisions = (outs) => outs.map((o) => o.decision ?? 'let through');
/** Where WP-14/R17's guard kept a session's count (<place>/stop-guard/<hex sha-256 of the session key>.json): planted, to show it is never read. */
const countFile = (dir, session) => path.join(dir, 'stop-guard', `${crypto.createHash('sha256').update(`s:${session}`).digest('hex')}.json`);
/** The folder WP-14/R16's and R17's guards kept counts in, in the temp folder: made by none since WP-14/R18. */
const tempStore = (f) => path.join(f.tmp, `wl-stop-guard-${UID}`);
/** What the state folder's parent and the temp folder hold, folders included: what "nothing is written" compares. */
const written = (f) => [path.dirname(f.state), f.tmp].map((d) => (d.startsWith(HARNESS + path.sep) ? fs.readdirSync(d, { recursive: true }).sort() : null));
/** The lock the guard before WP-14/R17 changed its count under, as a guard held it: stop-guard.lock/owner.<token> with {pid, at}. */
function plantLock(f, pid, { ageMs = 0 } = {}) {
  fs.mkdirSync(f.state, { recursive: true, mode: 0o700 });
  const lock = path.join(f.state, LOCK);
  fs.mkdirSync(lock, { mode: 0o700 });
  const owner = path.join(lock, `owner.${'ab'.repeat(8)}`);
  fs.writeFileSync(owner, JSON.stringify({ pid, at: new Date(Date.now() - ageMs).toISOString() }), { mode: 0o600 });
  const then = new Date(Date.now() - ageMs);
  for (const p of [owner, lock]) fs.utimesSync(p, then, then);
  return lock;
}

// ====================================================================================
// WP-14/R16 (a). no session puts back another's cleared count: under a lock until WP-14/R17, a
// file per session in it, and since WP-14/R18 there is no count at all
// ====================================================================================

describe('WP-14/R16 (a) K10: no session can put back another\'s count, since WP-14/R18 because nothing is shared: the guard writes no file, and holds each turn once by stop_hook_active', () => {
  test('R16 (a) Codex\'s reproduction (P2), with no count since WP-14/R18: A is held, then let through by the flag while B\'s first failed Stop runs beside it; no file is written, so nothing can be put back, and A\'s next failed Stop, the first of a fresh turn, is held', async () => {
    const f = standIn();
    const [a, b] = [sessionId(), sessionId()];
    const was = written(f);
    assert.equal(stop(f, a).decision, 'block', 'the fixture: A\'s first failed Stop of a turn is held');
    const [aOut, bOut] = await Promise.all([stopAsync(f, a, ACTIVE).done, stopAsync(f, b).done]);
    assert.equal(aOut.decision, undefined, `A's next Stop, the flag set by that hold, is let through: ${JSON.stringify(aOut)}`);
    assert.match(aOut.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.equal(bOut.decision, 'block', 'B\'s own first failed Stop is held');
    assert.deepEqual(written(f), was, 'a file was written');
    const next = stop(f, a);
    assert.equal(next.decision, 'block', `A's fresh turn ended on its first failed Stop: ${JSON.stringify(next)}`);
  });

  test('R16 (a) the same where wl answered again in between: its answer is handed on as it came, nothing is written, and A\'s next failed Stop is held', async () => {
    const f = standIn();
    const [a, b] = [sessionId(), sessionId()];
    const was = written(f);
    assert.equal(stop(f, a).decision, 'block');
    const [aOut, bOut] = await Promise.all([stopAsync(f, a, ACTIVE, { R57_WL_OK: '1' }).done, stopAsync(f, b).done]);
    assert.deepEqual(aOut, {}, 'the fixture: wl answered (nothing to hold), handed on as it came');
    assert.equal(bOut.decision, 'block');
    assert.deepEqual(written(f), was, 'a file was written');
    assert.equal(stop(f, a).decision, 'block', 'A\'s turn ended on its first failed Stop after wl had answered');
  });

  test('R16 (a) six sessions fail at once: every one\'s first failed Stop is held and the next let through, twice over, and nothing is written', async () => {
    const f = standIn();
    const sessions = Array.from({ length: 6 }, sessionId);
    const was = written(f);
    for (const round of [1, 2]) {
      const held = await Promise.all(sessions.map((s) => stopAsync(f, s).done));
      assert.deepEqual(decisions(held), sessions.map(() => 'block'), `round ${round}: a first failed Stop was let through`);
      const through = await Promise.all(sessions.map((s) => stopAsync(f, s, ACTIVE).done));
      assert.deepEqual(decisions(through), sessions.map(() => 'let through'), `round ${round}: a Stop after a hold was held again`);
    }
    assert.deepEqual(written(f), was, 'a file was written');
  });

  // Until WP-14/R18, two guards for one session at once (E1, not done on this machine) could lose a
  // count. With no count there is nothing to lose: each goes by the flag it was given.
  test('R16 (a) one session\'s two failed Stops at once (two guards for one session, E1): both held with the flag unset, both let through with it set; with nothing kept, nothing can be lost or raced', async () => {
    const f = standIn();
    const s = sessionId();
    const was = written(f);
    assert.deepEqual(decisions(await Promise.all([stopAsync(f, s).done, stopAsync(f, s).done])), ['block', 'block']);
    assert.deepEqual(decisions(await Promise.all([stopAsync(f, s, ACTIVE).done, stopAsync(f, s, ACTIVE).done])), ['let through', 'let through']);
    assert.deepEqual(written(f), was, 'a file was written');
  });

  // Until WP-14/R17 a guard that ended holding the lock left it; in R17, one that ended mid-write left
  // a temp file. Neither is read now, and nothing waits on it.
  test('R16 (a) what an earlier guard left mid-write (a temp file beside the session\'s count, holding three) holds nothing up and is never read: the first failed Stop is held at once, and the file is left as it was', () => {
    const f = standIn();
    const s = sessionId();
    fs.mkdirSync(path.dirname(countFile(f.state, s)), { recursive: true, mode: 0o700 });
    const left = `${countFile(f.state, s)}.${'ab'.repeat(8)}.tmp`;
    fs.writeFileSync(left, JSON.stringify({ n: 3, at: new Date().toISOString() }), { mode: 0o600 });
    const was = holding(f.state);
    const started = Date.now();
    assert.equal(stop(f, s).decision, 'block');
    assert.ok(Date.now() - started < onThisMac(10000), 'the guard waited on what an earlier guard left');
    assert.deepEqual(holding(f.state), was, 'the leftover was read into a count, changed or removed');
  });

  test('R16 (a) the lock folder of the guard before WP-14/R17 (stop-guard.lock, a minute old, its holder running) holds nothing up: the first failed Stop is held at once, nothing is written beside it, and it is left as it was', () => {
    const f = standIn();
    const s = sessionId();
    const lock = plantLock(f, process.pid, { ageMs: 60000 });
    const was = [holding(f.state), fs.readdirSync(f.state)];
    const started = Date.now();
    assert.equal(stop(f, s).decision, 'block');
    assert.ok(Date.now() - started < onThisMac(10000), 'the guard waited on the old lock');
    assert.deepEqual([holding(f.state), fs.readdirSync(f.state)], was);
    assert.ok(exists(lock));
  });

  // Until WP-14/R18 a count that could not be changed was left alone and not what ended the turn;
  // now no count is read at all, so a count an earlier guard left decides nothing.
  test('R16 (a) a count left by an earlier guard (three, in a stop-guard folder made read-only) is left alone and is not what ends the turn: the first failed Stop is held, the next let through by the flag, and the file is not changed', { skip: UID === null || UID === 0 }, (t) => {
    const f = standIn();
    const s = sessionId();
    const sub = path.dirname(countFile(f.state, s));
    fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
    fs.writeFileSync(countFile(f.state, s), JSON.stringify({ n: 3, at: new Date().toISOString() }), { mode: 0o600 }); // as WP-14/R17's guard wrote it
    fs.chmodSync(sub, 0o500);
    t.after(() => fs.chmodSync(sub, 0o700));
    const was = holding(f.state);
    const outs = [stop(f, s), stop(f, s, ACTIVE)];
    assert.deepEqual(decisions(outs), ['block', 'let through'], JSON.stringify(outs).slice(0, 900));
    assert.match(outs[1].systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.match(outs[1].systemMessage, /not checked/);
    assert.deepEqual(holding(f.state), was, 'the old count was changed');
  });

  test('R16 (a) control: one session alone: held with the flag unset, let through with it set, saying the turn was not checked, and held again in the next turn; nothing is written, so no state folder is made', () => {
    const f = standIn();
    const s = sessionId();
    const outs = [stop(f, s), stop(f, s, ACTIVE), stop(f, s)];
    assert.deepEqual(decisions(outs), ['block', 'let through', 'block']);
    assert.match(outs[1].systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.match(outs[1].systemMessage, /not checked/);
    assert.ok(!exists(f.state), 'a state folder was made');
    assert.ok(!exists(tempStore(f)), 'a folder was made in the temp folder');
  });

  test('R16 (a) control: wl answering is handed on as it came, before and after failed Stops, and no state folder is made at all', () => {
    const f = standIn();
    const s = sessionId();
    assert.deepEqual(stop(f, s, {}, { R57_WL_OK: '1' }), {});
    assert.deepEqual(decisions([stop(f, s), stop(f, s, ACTIVE)]), ['block', 'let through']);
    assert.deepEqual(stop(f, s, ACTIVE, { R57_WL_OK: '1' }), {});
    assert.ok(!exists(f.state), 'a state folder was made');
    assert.ok(!exists(tempStore(f)), 'a folder was made in the temp folder');
  });
});

// ====================================================================================
// WP-14/R16 (b). a ceiling entry is compared as git compares it
// ====================================================================================

/** What git itself answers in `cwd`, with `env` over this process's. */
const askGit = (cwd, env = {}, args = ['rev-parse', '--show-toplevel']) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', ...env } });
/** GIT_CEILING_DIRECTORIES with `entry` before any empty entry, or after one. */
const ceilingWith = (entry, later) => [CEILING, ...(later ? [''] : []), entry].join(path.delimiter);
/** <a new folder>/Mid/proj, with a/b in it: a path whose names can be spelled in another case. */
function cased(prefix) {
  const base = tmpDir(prefix);
  const dir = path.join(base, 'Mid', 'proj');
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  return { base, dir, sub: path.join(dir, 'a', 'b') };
}
/** A repository and a plain folder with a ledger of its own that wl made (so it is trusted), each at <base>/Mid/proj. */
function pair() {
  const r = cased('wl-r57-ceil-repo-');
  gitRepo('', r.dir);
  const p = cased('wl-r57-ceil-plain-');
  const own = path.join(p.dir, '.agent-ledger');
  update(ledgerPaths(own), (L) => { L.project = 'the folder\'s own ledger'; });
  return { repo: r.dir, repoSub: r.sub, dir: p.dir, own, sub: p.sub };
}
/** Whether git, asked in <repo>/a/b with the ceiling, finds the repository above (true) or stops below it (false). */
function gitFinds(repo, ceiling) {
  const r = askGit(path.join(repo, 'a', 'b'), { GIT_CEILING_DIRECTORIES: ceiling });
  if (r.status === 0) { assert.equal(r.stdout.trim(), repo); return true; }
  assert.deepEqual([r.status, r.stderr], [128, `${LINE}\n`], 'git stopped at the ceiling: its answer from looking');
  return false;
}
const upper = (d) => d.replace(/proj$/, 'PROJ');
const midLower = (d) => d.replace('/Mid/proj', '/mid/proj');
// What this filesystem does with a name: asked of it, never assumed.
const PROBE = cased('wl-r57-fs-');
const FOLDS_CASE = exists(upper(PROBE.dir));
fs.mkdirSync(path.join(PROBE.base, 'é'));
const FOLDS_FORM = exists(path.join(PROBE.base, 'é'));

// Each form makes a ceiling entry from a folder `d` (<base>/Mid/proj, a real path), making what it
// needs beside it. `git`: what git 2.55.0 was measured to do with the entry before any empty entry
// (its links followed), and after one (as written). `was`: true where the walk did otherwise
// before the fix. `needs`: what the filesystem must do for the form to mean anything.
const link = (d, name, target) => { const l = path.join(path.dirname(path.dirname(d)), name); fs.symlinkSync(target, l); return l; };
const FORMS = {
  'the folder': { make: (d) => d, git: ['stops', 'stops'] },
  'its last name in another case': { make: upper, git: ['ignores', 'ignores'], was: [true, false], needs: 'case' },
  'a name above it in another case': { make: midLower, git: ['ignores', 'ignores'], was: [true, false], needs: 'case' },
  'another case and a trailing slash': { make: (d) => `${upper(d)}/`, git: ['ignores', 'ignores'], was: [true, false], needs: 'case' },
  'a link to it': { make: (d) => link(d, 'link', d), git: ['stops', 'ignores'] },
  'a link to it, the link\'s own name in another case': { make: (d) => { link(d, 'link', d); return path.join(path.dirname(path.dirname(d)), 'LINK'); }, git: ['stops', 'ignores'], needs: 'case' },
  'a link whose target is written in another case': { make: (d) => link(d, 'link', upper(d)), git: ['ignores', 'ignores'], was: [true, false], needs: 'case' },
  'a relative link whose target is written in another case': { make: (d) => link(d, 'link', 'mid/PROJ'), git: ['ignores', 'ignores'], was: [true, false], needs: 'case' },
  'a relative link to it': { make: (d) => link(d, 'link', 'Mid/proj'), git: ['stops', 'ignores'] },
  'a child in another case and ..': { make: (d) => `${d}/A/..`, git: ['stops', 'ignores'], needs: 'case' },
  'a child that is not there': { make: (d) => `${d}/nope`, git: ['ignores', 'ignores'] },
  'a child that is not there and ..': { make: (d) => `${d}/nope/..`, git: ['ignores', 'ignores'] },
};

describe('WP-14/R16 (b) K11: a GIT_CEILING_DIRECTORIES entry is compared as git compares it on this filesystem (its links followed with every name kept as written, then byte for byte), for the walk outside git and for a relative WL_LEDGER_DIR alike', () => {
  test('R16 (b) Codex\'s reproduction (P2), in a checkout: the ceiling names the checkout in another case, a relative WL_LEDGER_DIR=docs, from lib/: git finds the checkout, and findLedger finds its docs, not a new lib/docs', { skip: !FOLDS_CASE && 'this filesystem does not fold case' }, () => {
    const { dir: repo } = cased('wl-r57-codex-git-');
    gitRepo('', repo);
    for (const d of ['lib', 'docs']) fs.mkdirSync(path.join(repo, d));
    const lib = path.join(repo, 'lib');
    for (const entry of [upper(repo), midLower(repo)]) {
      const ceiling = ceilingWith(entry, false);
      assert.equal(askGit(lib, { GIT_CEILING_DIRECTORIES: ceiling }).stdout.trim(), repo, 'the fixture: git takes the entry as no ceiling and finds the checkout');
      assert.deepEqual(findLedger(lib, { GIT_CEILING_DIRECTORIES: ceiling, WL_LEDGER_DIR: 'docs' }), { dir: path.join(repo, 'docs') }, 'the walk stopped at an entry git ignores');
      assert.deepEqual(findLedger(lib, { GIT_CEILING_DIRECTORIES: ceiling }), { dir: path.join(repo, '.git', 'agent-ledger') }, 'control: the default lookup is git\'s own');
    }
  });

  test('R16 (b) Codex\'s reproduction (P2), outside git: a trusted ledger in the folder above, the ceiling naming that folder in another case: git takes it as no ceiling, and the ledger above is used, not a new one below', { skip: !FOLDS_CASE && 'this filesystem does not fold case' }, () => {
    const { repo, dir, own, sub } = pair();
    assert.equal(gitFinds(repo, ceilingWith(upper(repo), false)), true, 'the fixture: git goes above the entry');
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(upper(dir), false) }), { dir: own }, 'the walk stopped below the trusted ledger, and would make a new one in a/b');
  });

  for (const [name, form] of Object.entries(FORMS)) {
    [false, true].forEach((later, i) => {
      const control = !form.was?.[i];
      const skip = form.needs === 'case' && !FOLDS_CASE ? 'this filesystem does not fold case' : false;
      test(`R16 (b)${control ? ' control' : ''}: ${name}, ${later ? 'after an empty entry (as written)' : 'before any empty entry (links followed)'}: git ${form.git[i]} it, and so does the walk`, { skip }, () => {
        const { repo, dir, own, sub } = pair();
        const finds = gitFinds(repo, ceilingWith(form.make(repo), later));
        assert.equal(finds ? 'ignores' : 'stops', form.git[i], 'the git on PATH takes this entry otherwise than git 2.55.0 was measured to');
        const got = findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(form.make(dir), later) });
        assert.deepEqual(got, { dir: finds ? own : path.join(sub, '.agent-ledger') }, finds ? 'the walk stopped at an entry git ignores' : 'the walk went above an entry git stops at');
      });
    });
  }

  test('R16 (b) a name in another Unicode form (é as e and a combining accent, where the folder has one letter): git takes the entry as no ceiling, and so does the walk', { skip: !FOLDS_FORM && 'this filesystem keeps Unicode forms apart' }, () => {
    const at = (prefix) => { const d = path.join(tmpDir(prefix), 'café'); fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true }); return d; };
    const other = (d) => d.replace(/café$/, 'café');
    const repo = at('wl-r57-form-repo-');
    gitRepo('', repo);
    const dir = at('wl-r57-form-plain-');
    const own = path.join(dir, '.agent-ledger');
    update(ledgerPaths(own), (L) => { L.project = 'the folder\'s own ledger'; });
    const sub = path.join(dir, 'a', 'b');
    assert.equal(gitFinds(repo, ceilingWith(other(repo), false)), true, 'the git on PATH takes this entry otherwise than git 2.55.0 was measured to');
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(other(dir), false) }), { dir: own }, 'the walk stopped at an entry git ignores');
    assert.equal(gitFinds(repo, ceilingWith(repo, false)), false, 'control: the name as it is on disk is a ceiling to git');
    assert.deepEqual(findLedger(sub, { GIT_CEILING_DIRECTORIES: ceilingWith(dir, false) }), { dir: path.join(sub, '.agent-ledger') }, 'control: and to the walk');
  });

  test('R16 (b) control: the folder wl is run in, spelled in another case or reached through a link: git is in the folder as it is on disk, and so is the walk, so a ceiling written as on disk stops both', { skip: !FOLDS_CASE && 'this filesystem does not fold case' }, () => {
    const { repo, repoSub, dir, own, sub } = pair();
    const ways = (d) => ({ 'another case': path.join(upper(d), 'A', 'b'), 'a link': path.join(link(d, 'in', d), 'a', 'b') });
    const [inRepo, inDir] = [ways(repo), ways(dir)];
    const spelled = (d, s) => (d === repo ? inRepo : inDir)[s];
    for (const s of ['another case', 'a link']) {
      const none = askGit(spelled(repo, s), { GIT_CEILING_DIRECTORIES: CEILING });
      assert.equal(none.stdout.trim(), repo, `${s}: with no ceiling of its own, git finds the checkout, named as on disk`);
      const r = askGit(spelled(repo, s), { GIT_CEILING_DIRECTORIES: ceilingWith(repo, false) });
      assert.deepEqual([r.status, r.stderr], [128, `${LINE}\n`], `${s}: git stops at the ceiling`);
      assert.deepEqual(findLedger(spelled(dir, s), { GIT_CEILING_DIRECTORIES: ceilingWith(dir, false) }), { dir: path.join(sub, '.agent-ledger') }, `${s}: the walk went above the ceiling`);
      assert.deepEqual(findLedger(spelled(dir, s), { GIT_CEILING_DIRECTORIES: CEILING }), { dir: own }, `${s}: with no ceiling of its own, the ledger above is used`);
    }
    assert.ok(exists(repoSub));
  });
});

// ====================================================================================
// WP-14/R16 (c). where the count can't be kept: a second place until WP-14/R18; since then there
// is no count, and stop_hook_active is the rule, whatever the state folder is
// ====================================================================================

/** Ways the state folder can't be used (session `s`'s old count file, for one). Each: a fixture's state path made so. */
const UNSAFE = {
  'not a folder (/dev/null, Codex\'s probe)': (f) => { f.state = '/dev/null'; },
  'a symlink': (f) => { const real = tmpDir('wl-r57-real-'); fs.chmodSync(real, 0o700); f.watch = real; f.state = path.join(tmpDir('wl-r57-link-'), 'wl'); fs.symlinkSync(real, f.state); },
  'a folder others can write': (f) => { fs.mkdirSync(f.state); fs.chmodSync(f.state, 0o777); },
  'a folder the group can write': (f) => { fs.mkdirSync(f.state); fs.chmodSync(f.state, 0o770); },
  // the session's count file as WP-14/R17's guard kept it (before it, the one counter file of every session)
  'a counter file that is a symlink': (f, s) => { fs.mkdirSync(path.dirname(countFile(f.state, s)), { recursive: true, mode: 0o700 }); const t = path.join(tmpDir('wl-r57-target-'), 'elsewhere.json'); fs.writeFileSync(t, '{"keep":"me"}'); fs.symlinkSync(t, countFile(f.state, s)); f.watch = path.dirname(t); },
  'a folder that can\'t be written': (f) => { fs.mkdirSync(f.state, { mode: 0o700 }); fs.chmodSync(f.state, 0o500); },
};
function unsafeFixture(kind, s) {
  const f = standIn();
  UNSAFE[kind](f, s);
  return f;
}
const watched = (f) => [holding(f.state), f.watch ? holding(f.watch) : null];

describe('WP-14/R16 (c) K5, as WP-14/R18 has it: the guard goes by stop_hook_active alone, whatever the state folder is (held with it unset, let through with it set, visibly); a flag set by an earlier block in the same turn lets a failure through at once, the one known limit, and the next turn holds again', { skip: UID === null || UID === 0 }, () => {
  // Round 35's K5: the gate's own block set the flag, and the failed lookup after it was let through.
  // R16 held it; A-100 (WP-14/R18) accepts it as the one known limit, so this pins the limit.
  test('R16 (c) Codex\'s reproduction (P2), with the real wl, now WP-14/R18\'s one known limit: the gate blocks on open work; on the retry (stop_hook_active, from that block) git is missing and the state folder is /dev/null: the failed lookup is let through at once, visibly, saying the turn was not checked and why; the next turn\'s first failed lookup is held', () => {
    const repo = gitRepo('wl-r57-k5-');
    const session = sessionId();
    const ctx = { session, pid: null, now: Date.now() };
    update(ledgerPaths(resolveLedgerDir(repo, {})), (L) => {
      touchSession(L, ctx, { attended: true, cwd: repo });
      newPackage(L, ctx, { title: 'work here' });
      addReq(L, ctx, 'WP-1', { text: 'open' });
    });
    const f = { guard: GUARD, cwd: repo, state: path.join(tmpDir('wl-r57-state-'), 'wl'), tmp: tmpDir('wl-r57-tmp-') };
    const host = { CLAUDE_CODE_SESSION_ID: session, WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
    const first = stop(f, session, {}, host);
    assert.equal(first.decision, 'block', `the fixture: the gate's own block, on the open work: ${JSON.stringify(first)}`);
    assert.doesNotMatch(first.reason, /git could not say|could not run/);
    const broken = { ...host, PATH: tmpDir('wl-r57-nogit-'), WL_STATE_DIR: '/dev/null' };
    const retry = stop(f, session, ACTIVE, broken);
    assert.equal(retry.decision, undefined, `the known limit: a failed lookup after the gate's own block is let through at once: ${JSON.stringify(retry)}`);
    assert.match(retry.systemMessage, /git could not say/, 'saying why');
    assert.match(retry.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.match(retry.systemMessage, /not checked/);
    // the next turn: its first failed lookup is held, and the Stop after that hold let through
    const next = stop(f, session, {}, broken);
    assert.equal(next.decision, 'block', `the next turn's first failed lookup was let through: ${JSON.stringify(next)}`);
    assert.match(next.reason, /git could not say/);
    assert.match(next.reason, /not checked/);
    assert.equal(stop(f, session, ACTIVE, broken).decision, undefined);
  });

  for (const kind of Object.keys(UNSAFE)) {
    test(`R16 (c) the state folder is ${kind}: it plays no part since WP-14/R18: a failed Stop is held with the flag unset and let through with it set, visibly, saying the turn was not checked, turn after turn; nothing is written in or through the state folder, or in the temp folder`, () => {
      const s = sessionId();
      const f = unsafeFixture(kind, s);
      const was = [...watched(f), fs.readdirSync(f.tmp)];
      const outs = [stop(f, s), stop(f, s, ACTIVE), stop(f, s), stop(f, s, ACTIVE)];
      assert.deepEqual(decisions(outs), ['block', 'let through', 'block', 'let through'], JSON.stringify(outs).slice(0, 600));
      assert.match(outs[1].systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
      assert.match(outs[1].systemMessage, /not checked/);
      assert.deepEqual([...watched(f), fs.readdirSync(f.tmp)], was, 'something was written in or through the state folder, or in the temp folder');
    });
  }

  test('R16 (c) each such hold says why the turn was not checked and how to fix wl, and nothing of a count: none is kept anywhere since WP-14/R18', () => {
    const s = sessionId();
    const f = unsafeFixture('a folder others can write', s);
    const out = stop(f, s);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /this turn was not checked/);
    assert.match(out.reason, /help` shows the error/);
    assert.doesNotMatch(`${out.reason} ${out.systemMessage}`, /count/);
  });

  test('R16 (c) wl answering again is handed on as it came, and a later failure is held as the first of its turn: with no count since WP-14/R18, nothing carries over', () => {
    const s = sessionId();
    const f = unsafeFixture('a folder others can write', s);
    assert.deepEqual(decisions([stop(f, s), stop(f, s, ACTIVE)]), ['block', 'let through']);
    assert.deepEqual(stop(f, s, ACTIVE, { R57_WL_OK: '1' }), {});
    assert.deepEqual(decisions([stop(f, s), stop(f, s, ACTIVE), stop(f, s)]), ['block', 'let through', 'block']);
  });

  test('R16 (c) the count there is each session\'s own, and since WP-14/R18 there is none: one session\'s holds and let-throughs change nothing for another, whose first failed Stop is held', () => {
    const f = unsafeFixture('not a folder (/dev/null, Codex\'s probe)');
    const [a, b] = [sessionId(), sessionId()];
    assert.deepEqual(decisions([stop(f, a), stop(f, a, ACTIVE), stop(f, a), stop(f, a, ACTIVE)]), ['block', 'let through', 'block', 'let through']);
    assert.equal(stop(f, b).decision, 'block', 'B was let through on A\'s Stops');
  });

  test('R16 (c) control: the second place is checked as the first: a count of three planted in a temp folder of the guard\'s name that others can write is not believed, and nothing is written there', () => {
    const f = unsafeFixture('not a folder (/dev/null, Codex\'s probe)');
    const s = sessionId();
    fs.mkdirSync(path.dirname(countFile(tempStore(f), s)), { recursive: true });
    fs.writeFileSync(countFile(tempStore(f), s), JSON.stringify({ n: 3, at: new Date().toISOString() })); // as WP-14/R17's guard wrote it
    fs.chmodSync(tempStore(f), 0o777);
    const was = holding(tempStore(f));
    assert.equal(stop(f, s).decision, 'block', 'a planted count of three is not a let-through');
    assert.deepEqual(holding(tempStore(f)), was);
  });

  test('R16 (c) control, the one case left to stop_hook_active, every case since WP-14/R18: held without the flag, every time, and let through with it, visibly, whatever the state and temp folders are (both no folder here)', () => {
    const f = unsafeFixture('not a folder (/dev/null, Codex\'s probe)');
    f.tmp = path.join(tmpDir('wl-r57-notmp-'), 'a-file');
    fs.writeFileSync(f.tmp, '');
    const s = sessionId();
    assert.equal(stop(f, s).decision, 'block');
    assert.equal(stop(f, s).decision, 'block', 'a first Stop of a turn is held every time');
    const after = stop(f, s, ACTIVE);
    assert.equal(after.decision, undefined, `never trapped: ${JSON.stringify(after)}`);
    assert.match(after.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.match(after.systemMessage, /not checked/);
    assert.equal(fs.readFileSync(f.tmp, 'utf8'), '');
  });

  test('R16 (c) control: with the flag unset the first failed Stop is held, as it was, whatever the state folder is', () => {
    for (const kind of Object.keys(UNSAFE)) {
      const s = sessionId();
      const out = stop(unsafeFixture(kind, s), s);
      assert.equal(out.decision, 'block', kind);
      assert.match(out.reason, /stand-in wl is broken/);
    }
  });

  // Until WP-14/R18 a state folder that worked kept the count (in R17, with the temp folder beside
  // it); now no folder keeps anything.
  test('R16 (c) control: a state folder that works is not used either since WP-14/R18: the hold says nothing of a count, and nothing is made in the state folder or the temp folder', () => {
    const f = standIn();
    const s = sessionId();
    const out = stop(f, s);
    assert.equal(out.decision, 'block');
    assert.doesNotMatch(out.systemMessage, /count/);
    assert.ok(!exists(f.state), 'a state folder was made');
    assert.deepEqual(fs.readdirSync(f.tmp), [], 'something was made in the temp folder');
    assert.ok(TEST_TMP);
  });
});
