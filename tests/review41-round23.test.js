// Review round 23 (Codex 0.172.0 and 0.171.0-alpha.13, 3 Dec), tests first.
//
// WP-14/R5, on the check runner's version and the ledger format (WP-14/R3):
// (b) 0.172.0 (N3) and alpha.13 (D5), P2: the version guard's hash stopped short of where and on
//     what a check runs. With checkDirFor changed to return the root, or the node_modules link
//     skipped in the snapshot's checkout, the hash still matched runner 2, though either can flip a
//     verdict on the same tree. RUNNER_PARTS (tests/runner-guard.js) now holds checkDirFor and the
//     preparation of the snapshot a check runs in (snapshot, inSnapshot, the node_modules link, and
//     what they call), and NOT_RUNNER keeps only what is kept or shown after a result. One rule
//     keeps it so: everything the preparation names is listed, but for what is named here as only
//     kept or shown. The guard's own reading of "names" missed a name used by spread
//     (`...C_LOCALE`): it sees those now. The runner itself does not change: still 2, a wider hash.
// (c) 0.172.0 (N6), P2: this wl refused a ledger in a newer format only at its write, so
//     `wl verify R --run` checked a snapshot out and ran the declared command first. It now refuses
//     before it runs a check or does any other work: every command that would act, and every hook
//     but the ledger-folder guard (which reads no ledger). `wl status` still reads, and says the
//     ledger is newer. The newer format is made by a real copy of this wl whose format is one
//     higher: nothing is edited by hand, so the chain holds.
//     The mixed-version findings about older installed copies (0.172.0 D1, alpha.13 P1) are
//     accepted for this machine with its evidence (docs/evidence/), and the onboarding makes
//     updating every installed copy in the same step a hard step; the publishing plan lists
//     version skew as a release blocker.
//
// WP-10/R24, on SubagentStop's second look (WP-10/R22), both runs, P2:
//     - the wait could take all that was left of the hook's budget, leaving git 1 ms a call: the
//       late dirty worktree was read and then let go. The wait is skipped when the budget can't
//       cover it and git's own time after it, and the metric line says so;
//     - a git status that did not answer was taken as a clean worktree. It is unknown: the metric
//       line records `uncommitted: null` and why. Nothing is held for it, as before;
//     - whether the meta file exists was asked separately from reading it, so a meta file made
//       between the two ended the look with nothing read. It is decided by the read itself (ENOENT
//       is absent), and the second look reads the meta file again as well as the transcript.
//
// Each test but those marked "control" fails on the code before the change.
//
// Round 24 (WP-10/R26) changed what four of the WP-10/R24 tests below expect: an outcome the hook
// can't establish in time is no longer let go silently, it holds the subagent once with that as the
// reason, and the reserve (GIT_RESERVE_MS) and the skipped wait (worktree_wait_skipped) are gone.
// The four: "with 200 ms of the budget left", "a git status that does not answer in time", "so is a
// git status that fails", and "what describes the hook says so". tests/review42-round24.test.js
// holds round 24's own.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, CEILING, HARNESS, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir, LEDGER_VERSION } from '../lib/store.js';
import * as evidence from '../lib/evidence.js';
import { EVIDENCE_JS, NOT_RUNNER, RUNNER_HASH, RUNNER_PARTS, declared, declaration, namedIn, runnerHash } from './runner-guard.js';

const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
const BASE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR };

// ====================================================================================
// WP-14/R5 (b). the runner hash covers where a check runs and the snapshot it runs in
// ====================================================================================

// the hash runner 2 had while the list stopped short of the check's directory and its snapshot (round 22)
const ROUND22_HASH = '00f8703f5b53ded83dfee9c8da2c1f47cd4caab5b979de08887d9c7eb80ad3a0';
// where the preparation starts: the directory a check is recorded and run in, the snapshot of the
// code, its checkout, and the fingerprint a pass is bound to and judged stale by
const PREPARATION = ['checkDirFor', 'snapshot', 'inSnapshot', 'gitTree'];
// named by the preparation, and only kept or shown after a result: these stay out of the hash
const ONLY_SHOWN = ['sha', 'outsideSnapshot', 'submodulesIn'];

describe('WP-14/R5 (b): the runner hash covers the check\'s directory and the preparation of its snapshot', () => {
  const src = fs.readFileSync(EVIDENCE_JS, 'utf8');
  const base = runnerHash(src);
  const all = declared(src);
  /** The guard sees `from` → `to` in lib/evidence.js. */
  const seen = (from, to, what) => {
    assert.ok(src.includes(from), `lib/evidence.js no longer has: ${from}`);
    assert.notEqual(runnerHash(src.replace(from, to)), base, `the hash is the same with ${what}`);
  };
  /** Everything the declarations `from` name, and what those name, to the end. */
  const reach = (from) => {
    const got = new Set();
    const walk = (name) => {
      if (got.has(name)) return;
      got.add(name);
      for (const n of namedIn(src, name, all)) walk(n);
    };
    from.forEach(walk);
    return [...got];
  };

  test('R5 the round-23 reproductions: checkDirFor returning the root changes the hash, and so does skipping the node_modules link', () => {
    seen("return rel.startsWith('..') ? null : rel;", "return rel.startsWith('..') ? null : '';", 'checkDirFor returning the root for every directory');
    seen('const linked = linkNodeModules(snap.worktree, wt, rel);', 'const linked = [];', 'the snapshot\'s checkout made without the node_modules link');
  });

  test('R5 so does every other step that decides where the command runs or what it sees', () => {
    // the link itself, and where it is made
    seen("try { fs.symlinkSync(from, to, 'dir'); linked.push(path.join(sub, 'node_modules')); } catch { /* a check without it fails visibly */ }", '', 'linkNodeModules linking nothing');
    seen('for (let i = 0; i <= parts.length; i++) {', 'for (let i = 0; i < 1; i++) {', 'node_modules linked at the root only');
    // the snapshot's checkout: no hooks, never sparse, its bytes compared, always removed
    seen("configEnv({ 'core.hooksPath': '/dev/null', 'core.sparseCheckout': 'false' })", 'null', 'the snapshot checked out with the checkout\'s hooks and sparse rules');
    seen('const differ = there ? bytesDiffer(snap.raw, there.entries) : \'the checkout could not be read\';', 'const differ = \'\';', 'the snapshot\'s bytes no longer compared with the checkout\'s');
    // which code the snapshot holds
    seen("const spec = ['--', '.', ...excl.map((r) => `:(exclude)${r}`)];", "const spec = ['--', '.'];", 'the snapshot taking the ledger and Claude\'s own files as code');
    seen('let dirty = !head || changed.length > 0 || flagged > 0;', 'let dirty = false;', 'the snapshot always HEAD, whatever the checkout holds');
    seen('return snapshot(cwd, { exclude, commit: false });', 'return snapshot(cwd, { commit: false });', 'the fingerprint a pass is judged stale by taking the ledger as code');
    // the directory test both runs make before the command starts
    seen('try { return fs.statSync(d).isDirectory(); } catch { return false; }', 'return true;', 'a missing check directory taken as there');
  });

  test('R5 each declaration of the preparation is in the hash: a change anywhere in it changes the hash', () => {
    const out = [];
    for (const name of reach(PREPARATION).filter((n) => !ONLY_SHOWN.includes(n))) {
      const d = declaration(src, name);
      if (runnerHash(src.replace(d, `${d} // changed`)) === base) out.push(name);
    }
    assert.deepEqual(out, [], 'these can change where or how a check runs, or what it sees, and the hash does not see them');
  });

  test('R5 the rule that keeps it so: what the preparation names is listed, or is one of the few named as only kept or shown', () => {
    const listed = new Set(RUNNER_PARTS);
    const reached = reach(PREPARATION);
    // the walk is looking at something: the two the reviewers changed, the link, and git itself
    for (const name of ['checkDirFor', 'inSnapshot', 'linkNodeModules', 'isDir', 'snapshot', 'diskTree', 'gitTry', 'configEnv']) assert.ok(reached.includes(name), `the preparation no longer reaches ${name}`);
    assert.deepEqual(reached.filter((n) => !listed.has(n) && !ONLY_SHOWN.includes(n)), [], 'part of the preparation, and not in RUNNER_PARTS');
    for (const name of ONLY_SHOWN) {
      assert.ok(!listed.has(name) && Object.hasOwn(NOT_RUNNER, name), `${name} is only kept or shown: it belongs in NOT_RUNNER, with why`);
    }
  });

  test('R5 NOT_RUNNER was audited: nothing in it decides where or how the command runs or what it sees', () => {
    for (const name of ['checkDirFor', 'inSnapshot', 'snapshot', 'gitTree', 'isDir']) {
      assert.ok(!Object.hasOwn(NOT_RUNNER, name), `NOT_RUNNER still rules out ${name}`);
      assert.ok(RUNNER_PARTS.includes(name), `RUNNER_PARTS does not list ${name}`);
    }
    for (const [name, why] of Object.entries(NOT_RUNNER)) {
      assert.doesNotMatch(why, /which code|directory the check sees/, `NOT_RUNNER.${name} is ruled out as "${why}": what a check sees is the runner's`);
    }
    // what stays out, each with its reason: kept or shown after the result
    for (const name of ['maskedTail', 'toolVersions', ...ONLY_SHOWN]) assert.ok(Object.hasOwn(NOT_RUNNER, name), `${name} is no longer named as outside the runner`);
    // rule 1 of round 22 still holds over the wider list
    const loose = [];
    for (const part of RUNNER_PARTS) {
      for (const name of namedIn(src, part, all)) if (!RUNNER_PARTS.includes(name) && !Object.hasOwn(NOT_RUNNER, name)) loose.push(`${name} (named by ${part})`);
    }
    assert.deepEqual([...new Set(loose)], []);
  });

  test('R5 the guard reads a name used by spread as named: snapshot names C_LOCALE, which it hands to git status', () => {
    assert.ok(src.includes('{ ...C_LOCALE, ...configEnv('), 'lib/evidence.js no longer spreads C_LOCALE into git status\'s environment');
    assert.ok(namedIn(src, 'snapshot', all).includes('C_LOCALE'), 'namedIn does not see ...C_LOCALE in snapshot');
    // a property of that name on something else is still not the declaration
    const toy = 'const A = 1;\nconst B = { A: 2 };\nfunction f(o) {\n  return o.A + B.A;\n}\nfunction g(o) {\n  return { ...A, ...o };\n}\n';
    assert.deepEqual(namedIn(toy, 'f'), ['B']);
    assert.deepEqual(namedIn(toy, 'g'), ['A']);
  });

  test('R5 the runner did not change in round 23 (2 kept its number, with the wider list\'s hash); round 30 made it 3 (WP-14/R13), round 31 made it 4 (WP-15/R13), A-68 made it 5 (WP-15/R14), round 33 made it 6 (WP-15/R16) and round 34 made it 7 (WP-15/R17), whose hash is the list\'s now', () => {
    assert.equal(evidence.CHECK_RUNNER, 7);
    assert.deepEqual(Object.keys(RUNNER_HASH), ['2', '3', '4', '5', '6', '7']);
    assert.notEqual(RUNNER_HASH[2], ROUND22_HASH, 'RUNNER_HASH[2] is still the hash of the list that stopped short of the snapshot');
    assert.equal(RUNNER_HASH[7], base);
  });

  test('R5 control: the reproductions do flip a verdict on the same tree (a check declared in a subdirectory; a check that needs a linked dependency)', () => {
    const repo = gitRepo('wl-r41-b-');
    fs.mkdirSync(path.join(repo, 'pkg'));
    fs.writeFileSync(path.join(repo, 'pkg', 'only-here.txt'), 'x\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(path.join(repo, 'uses-dep.cjs'), "require('dep');\n");
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'a package');
    fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
    // where it runs: the directory checkDirFor names, relative to the worktree's root
    assert.equal(evidence.checkDirFor(path.join(repo, 'pkg')), 'pkg');
    assert.equal(evidence.checkDirFor(repo), '');
    const at = (dir) => spawnSync('/bin/sh', ['-c', 'test -f only-here.txt'], { cwd: path.join(repo, dir) }).status;
    assert.deepEqual([at('pkg'), at('')], [0, 1], 'the same command on the same tree: passes in pkg, fails at the root');
    // what it sees: the snapshot holds no node_modules (ignored), so the check passes by the link alone
    const s = { repo, transcript: hostTranscript(repo, S), p: ledgerPaths(resolveLedgerDir(repo, {})) };
    ok(NEW.hook(s, 'session-start', 'SessionStart', { source: 'startup' }));
    ownerSays(s, 'The package loads its dependency.');
    ok(NEW.cli(s, 'new', 'Dependency', '--from', 'A-1'));
    ok(NEW.cli(s, 'req', 'WP-1', 'It loads', '--check', 'node uses-dep.cjs'));
    ok(NEW.cli(s, 'done', 'R1'));
    ok(NEW.cli(s, 'verify', 'R1', '--run'));
    const pass = ledgerOf(s).packages[0].requirements[0].evidence.findLast((e) => e.how === 'tested');
    assert.equal(pass.satisfied, true);
    assert.deepEqual(pass.run.outside_snapshot?.linked, ['node_modules'], 'the pass used node_modules linked from the checkout');
  });
});

// ====================================================================================
// WP-14/R5 (c). a ledger in a newer format is refused before a check runs or anything else is done
// ====================================================================================

const S = '41414141-aaaa-4aaa-8aaa-000000000041';
const PID = '999411';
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
  const dir = tmpDir('wl-r41-newer-');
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
const ledgerOf = (s) => JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
const CHECK = 'touch "$WL_R41_MARK"';
/**
 * A project of this wl's: WP-1/R1, whose declared check would leave a marker file (outside the
 * repository), done and not yet verified; then a wl one format ahead writes the ledger. `s.marked()`
 * says whether a check ran since.
 */
function newerLedger() {
  const repo = gitRepo('wl-r41-c-');
  const mark = path.join(tmpDir('wl-r41-mark-'), 'the-check-ran');
  const s = { repo, transcript: hostTranscript(repo, S), p: ledgerPaths(resolveLedgerDir(repo, {})), env: { WL_R41_MARK: mark }, mark, marked: () => fs.existsSync(mark) };
  ok(NEW.hook(s, 'session-start', 'SessionStart', { source: 'startup' }));
  ownerSays(s, 'Fix the restart.');
  ok(NEW.cli(s, 'new', 'Restart', '--from', 'A-1'));
  ok(NEW.cli(s, 'req', 'WP-1', 'A message survives a restart', '--check', CHECK));
  // the marker works: declaring the check ran it once (its baseline)
  assert.ok(s.marked(), 'the check leaves its marker when it runs');
  fs.rmSync(mark);
  ok(NEW.cli(s, 'done', 'R1'));
  assert.equal(ledgerOf(s).version, LEDGER_VERSION - 1);
  ok(newerWl().cli(s, 'req', 'WP-1', 'The notes are written', '--optional'));
  assert.equal(ledgerOf(s).version, NEXT, 'the wl one format ahead stamped the ledger');
  assert.ok(!s.marked());
  s.bytes = () => fs.readFileSync(s.p.file, 'utf8');
  return s;
}
const REFUSED = new RegExp(`is format v${NEXT}, written by a newer wl; this wl knows formats up to v${LEDGER_VERSION}`);
const SAYS_NEWER = `this ledger is format ${NEXT}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;

describe('WP-14/R5 (c): a ledger in a newer format is refused before a check runs or any other work is done', () => {
  test('R5 wl verify R1 --run exits 1 with the reason, and the declared check never ran: no marker', () => {
    const s = newerLedger();
    const before = s.bytes();
    const r = NEW.cli(s, 'verify', 'R1', '--run');
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, REFUSED);
    assert.match(r.stderr, /Use the newer wl/);
    assert.ok(!s.marked(), 'the declared check ran before wl refused the ledger');
    assert.equal(s.bytes(), before);
  });

  test('R5 nor does another command given to wl verify --run', () => {
    const s = newerLedger();
    const r = NEW.cli(s, 'verify', 'R1', '--run', `${CHECK} && test -f README.md`);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, REFUSED);
    assert.ok(!s.marked(), 'the command ran before wl refused the ledger');
  });

  test('R5 in lib/evidence.js itself: verifyRun and recordBaseline throw WL_NEWER_FORMAT before a snapshot is checked out or the check runs', () => {
    const s = newerLedger();
    const ctx = { session: S, pid: Number(PID), now: Date.now() };
    const had = process.env.WL_R41_MARK;
    process.env.WL_R41_MARK = s.mark;
    try {
      for (const [what, run] of [
        ['verifyRun', () => evidence.verifyRun(s.p, ctx, 'R1', undefined, { cwd: s.repo })],
        ['recordBaseline', () => evidence.recordBaseline(s.p, ctx, 'WP-1/R1', { cwd: s.repo })],
      ]) {
        assert.throws(run, (e) => e.code === 'WL_NEWER_FORMAT', what);
        assert.ok(!s.marked(), `${what} ran the check before it refused the ledger`);
      }
    } finally {
      if (had === undefined) delete process.env.WL_R41_MARK; else process.env.WL_R41_MARK = had;
    }
  });

  test('R5 control: the commands that write first were refused already: done, req, close, new, verify --how', () => {
    const s = newerLedger();
    const before = s.bytes();
    for (const args of [
      ['done', 'R1'], ['req', 'WP-1/R1', '--check', `${CHECK} && test -f a`], ['req', 'WP-1', 'One more', '--check', CHECK], ['close', 'WP-1'],
      ['new', 'Another'], ['verify', 'R1', '--how', 'inspected', '--what', 'read it', '--where', 'README.md'],
    ]) {
      const r = NEW.cli(s, ...args);
      assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
      assert.match(r.stderr, REFUSED, args.join(' '));
      assert.doesNotMatch(r.stdout, /not closed|Baseline|added|recorded/, `${args.join(' ')} went on: ${r.stdout}`);
    }
    assert.ok(!s.marked(), 'a check ran');
    assert.equal(s.bytes(), before);
  });

  test('R5 wl status still reads, and says the ledger is newer than this wl: in its text, and in --json', () => {
    const s = newerLedger();
    const before = s.bytes();
    const text = ok(NEW.cli(s, 'status'));
    assert.ok(text.stdout.includes('WP-1'), text.stdout);
    assert.ok(text.stdout.includes(SAYS_NEWER), `wl status does not say the ledger is newer:\n${text.stdout}`);
    assert.match(text.stdout, /update wl/);
    const json = JSON.parse(ok(NEW.cli(s, 'status', '--json')).stdout);
    assert.equal(json.packages.length, 1);
    assert.equal(json.newer_format, NEXT);
    assert.equal(s.bytes(), before);
    // control: nothing is said of a ledger in this wl's own format
    const own = gitRepo('wl-r41-own-');
    const o = { repo: own, transcript: hostTranscript(own, S), p: ledgerPaths(resolveLedgerDir(own, {})) };
    ok(NEW.hook(o, 'session-start', 'SessionStart', { source: 'startup' }));
    assert.doesNotMatch(ok(NEW.cli(o, 'status')).stdout, /newer than this wl/);
    assert.equal(JSON.parse(ok(NEW.cli(o, 'status', '--json')).stdout).newer_format ?? null, null);
  });

  test('R5 the prompt hook and the session start say why they record nothing, in the Stop\'s words, and what to do', () => {
    const s = newerLedger();
    const before = s.bytes();
    for (const [event, name, patch] of [['prompt', 'UserPromptSubmit', { prompt: 'Also fix the login.' }], ['session-start', 'SessionStart', { source: 'resume' }]]) {
      const r = ok(NEW.hook(s, event, name, patch));
      assert.notEqual(r.stdout, '', `${event} said nothing`);
      const said = JSON.stringify(JSON.parse(r.stdout));
      assert.ok(said.includes(SAYS_NEWER), `${event}: ${r.stdout}`);
      assert.match(said, /update wl/, event);
      assert.match(said, /nothing is recorded/, event);
      assert.doesNotMatch(said, /captured A-/, event);
    }
    assert.equal(s.bytes(), before);
    assert.equal(ledgerOf(s).asks.length, 1, 'the ask was not captured, and the hook said so');
  });

  test('R5 a subagent\'s stop on that ledger holds nothing and says why: this wl reads no session from a ledger it can\'t judge', () => {
    const s = newerLedger();
    const wt = path.join(tmpDir('wl-r41-wt-'), 'tree');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'agent-r41', wt);
    fs.writeFileSync(path.join(wt, 'left.txt'), 'x\n');
    const r = ok(NEW.hook(s, 'subagent-stop', 'SubagentStop', { cwd: wt, stop_hook_active: false, agent_id: 'c41newer0000001', agent_type: 'workflow-subagent', last_assistant_message: 'Done.' }));
    assert.notEqual(r.stdout, '', 'the subagent\'s stop said nothing');
    const o = JSON.parse(r.stdout);
    assert.notEqual(o.decision, 'block', r.stdout);
    assert.ok(JSON.stringify(o).includes(SAYS_NEWER), r.stdout);
  });

  test('R5 control: the Stop holds with that reason, and the ledger-folder guard still denies an edit there', () => {
    const s = newerLedger();
    const before = s.bytes();
    fs.appendFileSync(s.transcript, JSON.stringify({ type: 'assistant', uuid: 'r41-stop', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
    const held = JSON.parse(ok(NEW.hook(s, 'stop', 'Stop', { stop_hook_active: false, background_tasks: [] })).stdout);
    assert.equal(held.decision, 'block', JSON.stringify(held));
    assert.ok(held.reason.includes(SAYS_NEWER), held.reason);
    assert.match(held.reason, /update wl/);
    const pre = JSON.parse(ok(NEW.hook(s, 'pre-tool-use', 'PreToolUse', { tool_name: 'Write', tool_input: { file_path: s.p.file, content: '{}' }, tool_use_id: 'toolu_41' })).stdout);
    assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(s.bytes(), before);
  });

  test('R5 what the code and the skill say of it: the format is checked before the work, and the recovery page says so', () => {
    assert.match(read('lib', 'store.js'), /before it runs a check/, 'lib/store.js says when the format is checked');
    const para = read('skills', 'work-ledger', 'reference', 'failure-recovery.md').split('\n').find((l) => /newer format|format 3/.test(l) && /before/.test(l));
    assert.ok(para, 'reference/failure-recovery.md says an older wl refuses a newer ledger before it does anything');
    assert.match(para, /runs? (?:no|a) check/);
  });
});

// ====================================================================================
// WP-14/R5, the acceptance: this machine's evidence, the onboarding's hard step, the release blocker
// ====================================================================================

// ====================================================================================
// WP-10/R24. SubagentStop: the second look never starves git, an unanswered git status is unknown,
// and the meta file is there or not by the read itself
// ====================================================================================

// The hook runs in a process of its own, as it does for the host, with these watched from inside:
// every open of the agent's transcript (a line can be added between the first read and a second),
// every read of its meta file (the file can be made just after a read that found none), and every
// Atomics.wait (a wait is counted, not timed). `ms` is the hook's own time, without node's start-up.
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
const S3 = '41414141-dddd-4ddd-8ddd-000000000041';
const ENV3 = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998241' };
const WAIT_MAX = 300;

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r41-sub-');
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
 * none. `cwds`: the cwd of each transcript line at the first read. `late`: the cwd of a line that
 * reaches the transcript after the first read.
 */
function subagent(h, { meta, metaLate, cwds = ['parent'], late = null } = {}) {
  const id = `c41${String(++agentN).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r41-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  const where = { parent: h.repo, worktree: wt };
  const dir = path.join(path.dirname(hostTranscript(h.repo, S3)), S3, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `agent-${id}.jsonl`);
  const metaFile = transcript.replace(/\.jsonl$/, '.meta.json');
  const line = (cwd, text) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: S3, timestamp: new Date().toISOString(), cwd: where[cwd], type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
  fs.writeFileSync(transcript, cwds.map((c, i) => line(c, `step ${i + 1}`)).join(''));
  if (meta) fs.writeFileSync(metaFile, JSON.stringify(meta(wt)));
  const input = {
    session_id: S3, transcript_path: hostTranscript(h.repo, S3), cwd: h.repo, hook_event_name: 'SubagentStop', stop_hook_active: false,
    agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: transcript, last_assistant_message: 'Done.',
  };
  /** One stop, in the probe: {code, stdout, waits, opens, metaReads, ms}. `gitDir`: a directory put first on PATH. */
  const stop = ({ left = 0, gitDir = null } = {}) => {
    probeFile ??= (() => { const f = path.join(tmpDir('wl-r41-probe-'), 'probe.mjs'); fs.writeFileSync(f, PROBE); return f; })();
    const spec = {
      hooks: path.join(ROOT, 'lib', 'hooks.js'), transcript, meta: metaFile, late: late ? line(late, 'in the worktree now') : null,
      metaAfterFirstRead: metaLate ? JSON.stringify(metaLate(wt)) : null, left, input,
    };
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
const blockedFor = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the subagent was let go');
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block', r.stdout);
  return o.reason;
};
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` is the real one, but for `git status`, which does `onStatus` (a line of sh). */
function gitWith(onStatus) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r41-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = status ]; then ${onStatus}; fi\ndone\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}

describe('WP-10/R24: SubagentStop\'s second look never leaves git short of time, and a git that did not answer is unknown, not clean', () => {
  test('R24 with 200 ms of the budget left and the dirty worktree reaching the transcript late: found within the budget, or held once because wl could not check in time (round 24: no longer let go with a skipped wait); never a silent clean', (t) => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent'], late: 'worktree' });
    a.dirty();
    const r = a.stop({ left: 200 });
    assert.equal(r.code, 0, r.stderr);
    // on a machine so loaded that the 200 ms are gone before the hook has found its ledger, there is nothing to measure
    if (/Ledger capture failed/.test(r.stdout)) { t.skip(`the hook ran out of its 200 ms before the wait: ${r.stdout}`); return; }
    const [m] = h.metrics(a.id);
    // held either way (WP-10/R26): for the file, or because the budget ended before wl could look
    const reason = blockedFor(r);
    assert.ok(r.waits.every((w) => w <= 200), JSON.stringify(r.waits));
    assert.equal(m.result, 'block', JSON.stringify(m));
    if (/left\.txt/.test(reason)) {
      // found: git had its time
      assert.deepEqual([m.worktree_from, m.uncommitted], ['transcript', 1]);
      return;
    }
    // not established in time: the reason says so, and the metric line says unknown and why
    assert.match(reason, /couldn't check/);
    assert.match(reason, /git status/);
    assert.equal(m.uncommitted, null, `the budget ended, and the metric line counts ${m.uncommitted} uncommitted files: ${JSON.stringify(m)}`);
    assert.match(String(m.uncommitted_unknown), /did not answer in time/);
    assert.ok(!Object.hasOwn(m, 'worktree_wait_skipped'), JSON.stringify(m));
  });

  test('R24 control: with the whole budget the second look is made as before, and the metric line names no skip', () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent'], late: 'worktree' });
    a.dirty();
    const r = a.stop();
    assert.match(blockedFor(r), /left\.txt/);
    assert.equal(r.waits.length, 1);
    assert.ok(r.waits[0] > 0 && r.waits[0] <= WAIT_MAX);
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted, m.worktree_wait_ms], ['block', 'transcript', 1, r.waits[0]]);
    assert.ok(!m.worktree_wait_skipped, JSON.stringify(m));
  });

  test('R24 the meta file made just after a read that found none: the hook looks once more, reads it again, and holds once for the dirty worktree it names', () => {
    const h = parent();
    // the transcript never names the worktree, and the hook's cwd is the parent's: only the meta file can
    const a = subagent(h, { metaLate: WITH_WORKTREE, cwds: ['parent'] });
    a.dirty();
    const r = a.stop();
    assert.ok(fs.existsSync(a.metaFile), 'the fixture made the meta file after the first read');
    const reason = blockedFor(r);
    assert.match(reason, /left\.txt/);
    assert.ok(reason.includes(a.wt), reason);
    assert.equal(r.waits.length, 1, JSON.stringify(r.waits));
    assert.ok(r.waits[0] > 0 && r.waits[0] <= WAIT_MAX, `it waited ${r.waits[0]} ms`);
    assert.equal(r.metaReads, 2, 'the meta file is read once more after the wait');
    assert.equal(r.opens, 2, 'and the transcript with it');
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted, m.worktree_wait_ms], ['block', 'meta', 1, r.waits[0]]);
    // once: the second stop in a row goes through, the file still there
    const second = a.plain();
    assert.deepEqual([second.code, second.stdout], [0, '']);
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
  });

  test('R24 the meta file is there or not by one read of it: nothing asks the file system a second time whether it exists', () => {
    const src = read('lib', 'hooks.js');
    assert.ok(!src.includes('function hasMetaFile'), 'lib/hooks.js still asks separately whether the meta file exists (hasMetaFile)');
    assert.ok(!/existsSync\([^)]*meta\.json/.test(src), 'lib/hooks.js still tests the meta file with existsSync');
    assert.match(src, /ENOENT/, 'the meta file is absent when its read says ENOENT');
  });

  test('R24 control: a meta file that is there is read once, and nothing waits, whether it names the worktree or can\'t be parsed', () => {
    const h = parent();
    const named = subagent(h, { meta: WITH_WORKTREE, late: 'worktree' });
    named.dirty();
    const r1 = named.stop();
    assert.match(blockedFor(r1), /left\.txt/);
    assert.deepEqual([r1.opens, r1.metaReads, r1.waits], [1, 1, []]);
    const broken = subagent(h, { late: 'worktree' });
    fs.writeFileSync(broken.metaFile, '{ "agentType": "workflow-sub'); // there, and not JSON yet
    broken.dirty();
    const r2 = broken.stop();
    // read once and nothing waits, as before; what it would name is unknown, so the subagent is held
    // once for that (WP-15/R10, F4: it was let go, recorded as 0 uncommitted files)
    assert.match(blockedFor(r2), /meta file is not JSON/);
    assert.deepEqual([r2.opens, r2.metaReads, r2.waits], [1, 1, []]);
  });

  test('R24 a git status that does not answer in time is unknown: the metric line says uncommitted null and why, never 0; the subagent is held once for it (round 24: no longer let go)', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    // git answers everything but status, which outlasts what is left of the hook's budget
    const r = a.stop({ left: 3000, gitDir: gitWith('exec sleep 30') });
    const reason = blockedFor(r);
    assert.match(reason, /couldn't check/);
    assert.doesNotMatch(reason, /left\.txt/);
    const [m] = h.metrics(a.id);
    assert.equal(m.worktree_from, 'meta', JSON.stringify(m));
    assert.equal(m.uncommitted, null, `git status timed out, and the metric line counts ${m.uncommitted} uncommitted files: ${JSON.stringify(m)}`);
    assert.equal(typeof m.uncommitted_unknown, 'string', JSON.stringify(m));
    assert.match(m.uncommitted_unknown, /did not answer in time|timed out/);
    assert.equal(m.result, 'block');
    // once (WP-10/R26): the next stop in a row goes through, git answering again or not
    const second = a.stop();
    assert.deepEqual([second.code, second.stdout], [0, '']);
    assert.deepEqual(h.metrics(a.id).map((x) => [x.result, x.uncommitted]), [['block', null], ['yield', 1]]);
  });

  test('R24 so is a git status that fails: unknown, with git\'s failure as the reason', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    const r = a.stop({ gitDir: gitWith('exit 3') });
    assert.match(blockedFor(r), /couldn't check/); // held once (WP-10/R26), where round 23 let it go
    const [m] = h.metrics(a.id);
    assert.equal(m.uncommitted, null, JSON.stringify(m));
    assert.match(String(m.uncommitted_unknown), /git status failed/);
    assert.doesNotMatch(String(m.uncommitted_unknown), /in time|timed out/);
  });

  test('R24 control: a clean worktree is still 0 uncommitted files, with no reason beside it', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    const r = a.stop();
    assert.deepEqual([r.code, r.stdout], [0, '']);
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted], ['silent', 'meta', 0]);
    assert.ok(!Object.hasOwn(m, 'uncommitted_unknown'), JSON.stringify(m));
  });

  test('R24 what describes the hook says so: the metric line\'s reason for an unknown worktree in the code, and the skill\'s line (round 24: the reserve is gone, unknown is held)', () => {
    const src = read('lib', 'hooks.js');
    assert.ok(!src.includes('GIT_RESERVE_MS'), 'lib/hooks.js still reserves time for git (GIT_RESERVE_MS): with unknown held it decides nothing');
    assert.ok(src.includes('uncommitted_unknown'), 'the metric line\'s reason for an unknown worktree');
    const line = read('skills', 'work-ledger', 'reference', 'gate.md').split('\n').find((l) => l.includes('SubagentStop'));
    assert.match(line, /unknown/);
    assert.match(line, /in time/);
  });
});
