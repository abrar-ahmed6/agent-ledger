// Review round 26 (Codex 0.172.0 and 0.171.0-alpha.13, 3 Dec), tests first. Both runs found the same four.
//
// WP-14/R8, on the newer-format refusal (WP-14/R6, R7), by one rule: every hook confirms the
// ledger's format with the full reader right before it writes anything (metrics.jsonl, holds/,
// errors.log, the ledger itself). The look at a file's first 256 bytes may refuse early; it never
// permits a write.
// - P2: a top-level `version` or `rev` written a second time, past the header, is the reader's to
//   resolve (JSON.parse takes the last), and the look can't see it. The hooks that only log
//   (InstructionsLoaded, ConfigChange, StopFailure) never read the ledger, so the look alone let
//   them append their metric line (and their errors.log entry) to a ledger the reader refuses.
// - P2: SubagentStop's meta-file path returns its worktree before the parent's checkout is read
//   from the ledger, so a newer wl's commit that landed during its git status went unseen: the
//   subagent was held, and holds/subagents.json and metrics.jsonl were written. The same window
//   is open after the parent read, on the transcript path.
// - P3: the writer put `version` and `rev` first by key order, and JavaScript serializes
//   integer-like keys ("0") before every other, so such a key went before the header. The writer
//   now builds the header text itself.
//
// WP-10/R30, on SubagentStop (WP-10/R26, R28):
// - P2: a worktree the meta file names whose directory can't be checked (statSync says EACCES or
//   ELOOP, or the path is not a directory) was taken as no worktree, and the stop went through
//   with `uncommitted: 0`. It is unknown: held once, with the reason. A named directory that no
//   longer exists (ENOENT) stays no worktree, never held: a removed worktree holds nothing to commit.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, CEILING, HARNESS, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { ledgerPaths, readLedger, readMetrics, resolveLedgerDir, LEDGER_VERSION } from '../lib/store.js';

const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
const BASE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR };

const S = '44444444-aaaa-4aaa-8aaa-000000000044';
const PID = '999441';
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
    run,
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
  const dir = tmpDir('wl-r44-newer-');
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
const revFileOf = (p, rev) => path.join(p.backups, `ledger.${String(rev).padStart(9, '0')}.json`);
const revFile = (s, rev) => revFileOf(s.p, rev);
const headOf = (file) => { const L = JSON.parse(fs.readFileSync(file, 'utf8')); return { version: L.version, rev: L.rev }; };
/** Every file under a ledger's folder, with a hash of what it holds. */
function folderOf(p) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(p.dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);
    }
  };
  walk(p.dir);
  return out;
}
/** A project of this wl's, with one package and one requirement. */
function project() {
  const repo = gitRepo('wl-r44-c-');
  const s = { repo, transcript: hostTranscript(repo, S), p: ledgerPaths(resolveLedgerDir(repo, {})) };
  ok(NEW.hook(s, 'session-start', 'SessionStart', { source: 'startup' }));
  ownerSays(s, 'Fix the restart.');
  ok(NEW.cli(s, 'new', 'Restart', '--from', 'A-1'));
  ok(NEW.cli(s, 'req', 'WP-1', 'A message survives a restart', '--optional'));
  assert.equal(headOf(s.p.file).version, LEDGER_VERSION - 1);
  return s;
}
/** That project after a wl one format ahead wrote it: format 4 in ledger.json and in its newest revision. */
function newerProject() {
  const s = project();
  const before = headOf(s.p.file);
  ok(newerWl().cli(s, 'req', 'WP-1', 'The notes are written', '--optional'));
  assert.deepEqual(headOf(s.p.file), { version: NEXT, rev: before.rev + 1 }, 'the wl one format ahead stamped the ledger');
  assert.deepEqual(headOf(revFile(s, before.rev + 1)), { version: NEXT, rev: before.rev + 1 });
  return s;
}
const SAYS_NEWER = `this ledger is format ${NEXT}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;
// the header as wl writes it: `version`, then `rev`, the file's first two keys
const HEADER = /^\{\s*"version"\s*:\s*(\d+)\s*,\s*"rev"\s*:\s*(\d+)\s*,/;
/** The format and revision a file's header shows: what a look at its first bytes can see. */
const shown = (raw) => { const m = HEADER.exec(raw.slice(0, 256)); return m ? { version: Number(m[1]), rev: Number(m[2]) } : null; };
const refusedByReader = (s, what) => assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT', `the fixture: the reader refuses ${what}`);

// ====================================================================================
// WP-14/R8. the hooks that only log, on a ledger whose header hides what the reader resolves
// ====================================================================================

/**
 * The reviewers' first reproduction: this wl's ledger (format 3) with a second top-level
 * `"version": 4` at its end, past the first 256 bytes. The header says 3; parsed, the last counts.
 */
function versionTwice() {
  const s = project();
  const raw = fs.readFileSync(s.p.file, 'utf8');
  const twice = raw.replace(/\n\}\n$/, `,\n  "version": ${NEXT}\n}\n`);
  assert.notEqual(twice, raw, 'the fixture changes the file');
  assert.ok(twice.lastIndexOf('"version"') > 256, 'the fixture: the second version is past the first 256 bytes');
  fs.writeFileSync(s.p.file, twice);
  assert.deepEqual(shown(twice), { version: LEDGER_VERSION - 1, rev: JSON.parse(raw).rev }, 'the fixture: the header still says this wl\'s format');
  assert.equal(JSON.parse(twice).version, NEXT, 'the fixture: parsed, the last one counts');
  refusedByReader(s, 'a format the header does not show');
  return s;
}
/**
 * The reviewers' second: a newer wl published revision N+1 in format 4, and ledger.json is still
 * revision N in format 3 (its copy was interrupted). ledger.json's header names a later revision,
 * N+5, whose successor does not exist, and its real `rev`, N, is written again at its end. A look
 * at the header asks for revision N+6 and finds none; the reader takes N, rolls forward to N+1,
 * and refuses it.
 */
function revTwice() {
  const s = newerProject();
  const { rev } = headOf(s.p.file);
  const mine = fs.readFileSync(revFile(s, rev - 1), 'utf8');
  assert.deepEqual(shown(mine), { version: LEDGER_VERSION - 1, rev: rev - 1 }, 'the fixture: the revision before the newer wl\'s is this wl\'s');
  const twice = mine.replace(/^(\{\s*"version"\s*:\s*\d+\s*,\s*"rev"\s*:\s*)\d+/, `$1${rev + 4}`).replace(/\n\}\n$/, `,\n  "rev": ${rev - 1}\n}\n`);
  fs.writeFileSync(s.p.file, twice);
  assert.deepEqual(shown(twice), { version: LEDGER_VERSION - 1, rev: rev + 4 }, 'the fixture: the header names a revision with no successor');
  assert.ok(!fs.existsSync(revFile(s, rev + 5)));
  assert.deepEqual(headOf(s.p.file), { version: LEDGER_VERSION - 1, rev: rev - 1 }, 'the fixture: parsed, ledger.json is the revision before the newer wl\'s');
  assert.equal(headOf(revFile(s, rev)).version, NEXT, 'the fixture: the revision after it is the newer format');
  refusedByReader(s, 'the revision it rolls forward to');
  return s;
}
const settingsOf = (s) => {
  const f = path.join(s.repo, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{}\n');
  return f;
};
// the three hooks that only log: [wl's event, the host's name, its input]
const LOG_ONLY = [
  ['instructions', 'InstructionsLoaded', () => ({ file_path: path.join(ROOT, 'CLAUDE.md'), load_reason: 'session_start' })],
  ['config-change', 'ConfigChange', (s) => ({ source: 'project_settings', file_path: settingsOf(s) })],
  ['stop-failure', 'StopFailure', () => ({ error: 'rate_limit', error_details: '429 Too Many Requests' })],
];

describe('WP-14/R8: a hook that only logs confirms the ledger\'s format with the reader before its line is written', () => {
  for (const [event, name, inputOf] of LOG_ONLY) {
    test(`R8 the reviewers' reproduction, ${name}: a format-${LEDGER_VERSION} header with a later top-level "version": ${NEXT}: nothing is written`, () => {
      const s = versionTwice();
      const input = inputOf(s);
      const before = folderOf(s.p);
      const had = readMetrics(s.p).length;
      assert.equal(ok(NEW.hook(s, event, name, input)).stdout, '');
      assert.equal(readMetrics(s.p).length, had, `the ${name} hook appended a metric line to a ledger the reader refuses: ${JSON.stringify(readMetrics(s.p).at(-1))}`);
      assert.deepEqual(folderOf(s.p), before, `the ${name} hook wrote in the ledger's folder`);
    });

    test(`R8 the reviewers' reproduction, ${name}: a \`rev\` written twice hides a published format-${NEXT} revision from the header: nothing is written`, () => {
      const s = revTwice();
      const input = inputOf(s);
      const before = folderOf(s.p);
      const had = readMetrics(s.p).length;
      assert.equal(ok(NEW.hook(s, event, name, input)).stdout, '');
      assert.equal(readMetrics(s.p).length, had, `the ${name} hook appended a metric line to a ledger the reader refuses: ${JSON.stringify(readMetrics(s.p).at(-1))}`);
      assert.deepEqual(folderOf(s.p), before, `the ${name} hook wrote in the ledger's folder`);
    });
  }

  test('R8 a log-only hook that fails writes no errors.log entry there either: InstructionsLoaded with no file_path, StopFailure under another event\'s name', () => {
    const s = versionTwice();
    const before = folderOf(s.p);
    assert.equal(ok(NEW.hook(s, 'instructions', 'InstructionsLoaded', { load_reason: 'session_start' })).stdout, '');
    assert.equal(ok(NEW.hook(s, 'stop-failure', 'Stop', { error: 'rate_limit' })).stdout, '');
    assert.ok(!fs.existsSync(s.p.errors), `errors.log was written on a ledger the reader refuses: ${fs.existsSync(s.p.errors) ? fs.readFileSync(s.p.errors, 'utf8').slice(0, 300) : ''}`);
    assert.deepEqual(folderOf(s.p), before, 'a failing hook wrote in the ledger\'s folder');
  });

  test('R8 control: on a ledger the reader accepts, each of the three leaves its one metric line, and a failing one its errors.log entry', () => {
    const s = project();
    for (const [event, name, inputOf] of LOG_ONLY) {
      const had = readMetrics(s.p).length;
      assert.equal(ok(NEW.hook(s, event, name, inputOf(s))).stdout, '');
      const lines = readMetrics(s.p).slice(had);
      assert.deepEqual(lines.map((m) => [m.event, m.result]), [[event, 'logged']], `${name}: ${JSON.stringify(lines)}`);
    }
    assert.ok(!fs.existsSync(s.p.errors));
    assert.equal(ok(NEW.hook(s, 'instructions', 'InstructionsLoaded', { load_reason: 'session_start' })).stdout, '');
    assert.match(fs.readFileSync(s.p.errors, 'utf8'), /\[hook instructions\].*no file_path/);
  });

  test('R8 control: the prompt hook on the same two ledgers captures nothing, says the ledger is newer, and leaves the folder as it was', () => {
    for (const s of [versionTwice(), revTwice()]) {
      const before = folderOf(s.p);
      const said = ok(NEW.hook(s, 'prompt', 'UserPromptSubmit', { prompt: 'Also fix the login.' })).stdout;
      assert.ok(said.includes(SAYS_NEWER), said);
      assert.doesNotMatch(said, /captured A-|Ledger capture failed/);
      assert.deepEqual(folderOf(s.p), before, 'the prompt hook wrote in the ledger\'s folder');
    }
  });

  test('R8 what the code says of it: one rule, in lib/hooks.js, and the look at the first bytes only ever refuses early', () => {
    const hooks = read('lib', 'hooks.js');
    assert.match(hooks, /WP-14\/R8/, 'lib/hooks.js names the rule');
    const store = read('lib', 'store.js');
    assert.match(store, /WP-14\/R8/, 'lib/store.js says what the look at the first bytes may decide');
    assert.match(store.split('\n').filter((l) => /^\s*(\/\/|\*|\/\*)/.test(l)).join('\n'), /never permits a write|only (?:ever )?refuses? early/i, 'the look may refuse early; it never permits a write');
  });
});

// ====================================================================================
// WP-14/R8. the writer builds the header text itself
// ====================================================================================

describe('WP-14/R8: the writer puts `version` and `rev` first whatever keys the ledger holds, integer-like ones included', () => {
  test('R8 the reviewers\' reproduction: a ledger with a top-level "0" key is written back with `version` and `rev` first, in ledger.json and in the revision', () => {
    const s = project();
    const L = JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
    // another tool's keys: JavaScript keeps integer-like keys before every other, in any object it builds
    const theirs = { 0: { note: 'another tool' }, 10: 'ten', 7: [1, 2] };
    fs.writeFileSync(s.p.file, JSON.stringify({ ...L, ...theirs }, null, 2) + '\n');
    assert.equal(shown(fs.readFileSync(s.p.file, 'utf8')), null, 'the fixture: the integer-like keys come before the header');
    ok(NEW.cli(s, 'req', 'WP-1', 'One more', '--optional'));
    for (const f of [s.p.file, revFile(s, L.rev + 1)]) {
      const raw = fs.readFileSync(f, 'utf8');
      assert.deepEqual(shown(raw), { version: LEDGER_VERSION - 1, rev: L.rev + 1 }, `${path.basename(f)}, written by wl, starts: ${JSON.stringify(raw.slice(0, 60))}`);
      // nothing of the ledger is lost by it, the other tool's keys included
      const back = JSON.parse(raw);
      for (const [k, v] of Object.entries(theirs)) assert.deepEqual(back[k], v, `${path.basename(f)}: key "${k}"`);
      assert.equal(back.packages[0].requirements.length, 2);
      assert.deepEqual([back.version, back.rev], [LEDGER_VERSION - 1, L.rev + 1]);
      assert.equal(raw.match(/^ {2}"(?:version|rev)":/gm).length, 2, `${path.basename(f)}: each of the two keys is written once`);
    }
    assert.equal(fs.readFileSync(s.p.file, 'utf8'), fs.readFileSync(revFile(s, L.rev + 1), 'utf8'), 'ledger.json is the revision\'s own bytes');
    // and wl keeps working on it
    ok(NEW.cli(s, 'req', 'WP-1', 'And another', '--optional'));
    assert.deepEqual(shown(fs.readFileSync(s.p.file, 'utf8')), { version: LEDGER_VERSION - 1, rev: L.rev + 2 });
    assert.deepEqual(readLedger(s.p)['0'], theirs[0]);
  });

  test('R8 control: an ordinary ledger is written as before: two-space JSON, `version` then `rev`, every other key in its place, one newline at the end', () => {
    const s = project();
    for (const f of [s.p.file, revFile(s, headOf(s.p.file).rev)]) {
      const raw = fs.readFileSync(f, 'utf8');
      const L = JSON.parse(raw);
      assert.deepEqual(Object.keys(L).slice(0, 2), ['version', 'rev'], path.basename(f));
      assert.equal(raw, JSON.stringify(L, null, 2) + '\n', `${path.basename(f)} is not the two-space JSON of what it holds`);
    }
  });
});

// ====================================================================================
// SubagentStop (WP-14/R8, WP-10/R30)
// ====================================================================================

const S3 = '44444444-dddd-4ddd-8ddd-000000000044';
const ENV3 = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998244' };

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r44-sub-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const startInput = (source) => JSON.stringify({ session_id: S3, transcript_path: hostTranscript(repo, S3), cwd: repo, hook_event_name: 'SessionStart', source });
  const hook = (event, obj, { env = {} } = {}) => runWl(['hook', event], { cwd: repo, env: { ...ENV3, ...env }, input: JSON.stringify({ session_id: S3, transcript_path: hostTranscript(repo, S3), cwd: repo, ...obj }) });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, hook, startInput, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
let agentN = 0;
/**
 * A subagent of `h` with a linked worktree of its own, the hook's cwd its parent's checkout.
 * `meta`: its meta file's content (a function of the worktree), or undefined for none.
 * `cwds`: where each transcript line says the subagent is ('parent', 'worktree', or a path).
 */
function subagent(h, { meta, cwds = ['parent'] } = {}) {
  const id = `c44${String(++agentN).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r44-wt-'), 'tree');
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
    hook_event_name: 'SubagentStop', stop_hook_active: false,
    agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: transcript, last_assistant_message: 'Done.',
  };
  /** One stop, as the host sends it, through bin/wl. `gitDir`: a directory put first on PATH. `active`: the host's stop_hook_active. */
  const stop = ({ gitDir = null, active = false } = {}) => h.hook('subagent-stop', { ...input, stop_hook_active: active }, { env: gitDir ? { PATH: `${gitDir}${path.delimiter}${process.env.PATH}` } : {} });
  return { id, wt, transcript, metaFile, stop, dirty: (name = 'left.txt') => fs.writeFileSync(path.join(wt, name), 'x\n') };
}
const WITH_WORKTREE = (wt) => ({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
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
 * "status" for git status; $here is the directory git was started in.
 */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r44-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nsub=\nfor a in "$@"; do\n  if [ "$a" = status ]; then sub=status; fi\ndone\nhere=$(pwd -P)\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}

describe('WP-14/R8: SubagentStop confirms the ledger\'s format after its git calls, right before it holds or writes', () => {
  /**
   * A parent whose ledger a wl one format ahead commits to while the hook's git status runs:
   * {h, a, gitDir, after, landed}. The ledger is this wl's (format 3). `gitDir`'s git, asked for
   * the status of the subagent's worktree, first publishes the newer wl's revision and its
   * ledger.json (its own bytes, taken from a real write and put back, each renamed into place),
   * then answers. `after` is the ledger's folder as that commit leaves it.
   */
  function commitDuringStatus(how) {
    const h = parent();
    const a = subagent(h, how);
    a.dirty();
    const was = headOf(h.p.file);
    assert.equal(was.version, LEDGER_VERSION - 1);
    const mine = fs.readFileSync(h.p.file);
    ok(newerWl().run(['hook', 'session-start'], { cwd: h.repo, env: ENV3, input: h.startInput('resume') }));
    const next = revFileOf(h.p, was.rev + 1);
    assert.deepEqual(headOf(h.p.file), { version: NEXT, rev: was.rev + 1 }, 'the wl one format ahead stamped the ledger');
    assert.deepEqual(headOf(next), { version: NEXT, rev: was.rev + 1 });
    const after = folderOf(h.p);
    const stage = tmpDir('wl-r44-stage-');
    fs.copyFileSync(next, path.join(stage, 'rev'));
    fs.copyFileSync(h.p.file, path.join(stage, 'main'));
    // back to the moment before that commit published anything
    fs.rmSync(next);
    fs.writeFileSync(h.p.file, mine);
    assert.doesNotThrow(() => readLedger(h.p), 'the fixture: before the commit lands, the ledger is this wl\'s');
    const tmp = path.join(h.p.dir, 'r44.tmp');
    const landed = path.join(stage, 'landed');
    const gitDir = gitThat([
      `if [ "$sub" = status ] && [ "$here" = "${a.wt}" ] && [ ! -e "${landed}" ]; then`,
      `  cp "${path.join(stage, 'rev')}" "${tmp}" && mv "${tmp}" "${next}"`,
      `  cp "${path.join(stage, 'main')}" "${tmp}" && mv "${tmp}" "${h.p.file}"`,
      `  : > "${landed}"`,
      'fi',
    ].join('\n'));
    return { h, a, gitDir, after, landed: () => fs.existsSync(landed) };
  }
  const notHeldNotWritten = ({ h, a, gitDir, after, landed }) => {
    const had = readMetrics(h.p).length;
    const r = a.stop({ gitDir });
    assert.ok(landed(), 'the fixture: the newer wl\'s commit landed during the hook\'s git status');
    assert.throws(() => readLedger(h.p), (e) => e.code === 'WL_NEWER_FORMAT', 'the fixture: the ledger is the newer format now');
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /"decision"/, `the subagent was held on a ledger this wl refuses: ${r.stdout}`);
    assert.ok(r.stdout.includes(SAYS_NEWER), `the hook does not say the ledger is newer: ${r.stdout}`);
    assert.match(r.stdout, /worktree was not looked at/);
    assert.ok(!fs.existsSync(path.join(h.p.dir, 'holds', 'subagents.json')), 'holds/subagents.json was written');
    assert.equal(readMetrics(h.p).length, had, `a metric line was appended: ${JSON.stringify(readMetrics(h.p).at(-1))}`);
    assert.deepEqual(folderOf(h.p), after, 'the hook wrote in the ledger\'s folder');
  };

  test(`R8 the reviewers' reproduction: the meta file names the worktree, and format ${NEXT} is published during its git status: the subagent is not held, and holds/ and metrics.jsonl are not written`, () => {
    notHeldNotWritten(commitDuringStatus({ meta: WITH_WORKTREE }));
  });

  test('R8 the same window after the parent lookup, on the transcript path: published during git status, nothing held, nothing written', () => {
    notHeldNotWritten(commitDuringStatus({ cwds: ['parent', 'worktree'] }));
  });

  test('R8 the same for a clean worktree, which would only leave its metric line: nothing is written', () => {
    const f = commitDuringStatus({ meta: WITH_WORKTREE });
    fs.rmSync(path.join(f.a.wt, 'left.txt'));
    notHeldNotWritten(f);
  });

  test('R8 control: with no commit landing, the same subagent is held for its file on the meta path, and the hold and the metric line are written', () => {
    const { h, a } = commitDuringStatus({ meta: WITH_WORKTREE });
    assert.match(blockedFor(a.stop()), /left\.txt/);
    assert.ok(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(h.p.dir, 'holds', 'subagents.json'), 'utf8')), a.id));
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'meta', 1]]);
  });
});

// ====================================================================================
// WP-10/R30. a worktree the meta file names whose directory can't be checked
// ====================================================================================

/** The reason a subagent is held with when wl could not check its worktree: what happened, and what to do. */
const couldNotCheck = (reason) => {
  assert.match(reason, /couldn't check/, reason);
  assert.match(reason, /uncommitted/, reason);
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
const statCode = (f) => { try { fs.statSync(f); return null; } catch (e) { return e.code; } };
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('WP-10/R30: a worktree the meta file names whose directory can\'t be checked is unknown, and holds once', () => {
  /** One held stop with `why` as its reason and in its metric line, then a second that goes through. */
  const heldOnce = (h, a, why) => {
    const reason = blockedFor(a.stop());
    couldNotCheck(reason);
    assert.match(reason, why, reason);
    const [m] = h.metrics(a.id);
    assert.equal(m.result, 'block', JSON.stringify(m));
    unknownOn(m, why);
    assert.equal(m.worktree_from, null, JSON.stringify(m));
    // once: the second stop in a row goes through
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
  };

  test('R30 the reviewers\' reproduction: the meta file names a worktree whose directory answers EACCES: held once with that as the reason, never `uncommitted: 0`', { skip: isRoot ? 'root can look into any folder' : false }, () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    const above = path.dirname(a.wt);
    fs.chmodSync(above, 0o000);
    try {
      assert.equal(statCode(a.wt), 'EACCES', 'the fixture: the named directory can\'t be looked at');
      heldOnce(h, a, /EACCES/);
    } finally { fs.chmodSync(above, 0o700); }
  });

  test('R30 the same for a link that loops (ELOOP)', () => {
    const h = parent();
    const loop = path.join(tmpDir('wl-r44-loop-'), 'tree');
    fs.symlinkSync(loop, loop);
    assert.equal(statCode(loop), 'ELOOP', 'the fixture: the named path is a link to itself');
    const a = subagent(h, { meta: () => WITH_WORKTREE(loop) });
    heldOnce(h, a, /ELOOP/);
  });

  test('R30 the same for a named path that is a file, and for one under a file (ENOTDIR): not a directory', () => {
    const h = parent();
    const file = path.join(tmpDir('wl-r44-file-'), 'tree');
    fs.writeFileSync(file, 'not a worktree\n');
    heldOnce(h, subagent(h, { meta: () => WITH_WORKTREE(file) }), /not a directory/i);
    assert.equal(statCode(path.join(file, 'tree')), 'ENOTDIR', 'the fixture: a path under a file');
    heldOnce(h, subagent(h, { meta: () => WITH_WORKTREE(path.join(file, 'tree')) }), /not a directory|ENOTDIR/i);
  });

  test('R30 control: a named directory that is gone (ENOENT) is no worktree: never held, and counted as no uncommitted files', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    fs.rmSync(a.wt, { recursive: true, force: true });
    assert.equal(statCode(a.wt), 'ENOENT', 'the fixture: the named directory was removed');
    silent(a.stop());
    silent(a.stop());
    const lines = h.metrics(a.id);
    assert.deepEqual(lines.map((m) => [m.result, m.worktree_from, m.uncommitted]), [['silent', null, 0], ['silent', null, 0]], JSON.stringify(lines));
    assert.ok(lines.every((m) => !Object.hasOwn(m, 'uncommitted_unknown')), JSON.stringify(lines));
    assert.ok(!fs.existsSync(path.join(h.p.dir, 'holds', 'subagents.json')), 'a hold was saved for a worktree that is gone');
  });

  test('R30 control: where no meta file names it, a transcript cwd that can\'t be looked at stays no worktree: nothing is held', { skip: isRoot ? 'root can look into any folder' : false }, () => {
    const h = parent();
    const a = subagent(h, { cwds: ['parent', 'worktree'] });
    a.dirty();
    const above = path.dirname(a.wt);
    fs.chmodSync(above, 0o000);
    try {
      silent(a.stop());
    } finally { fs.chmodSync(above, 0o700); }
    const [m] = h.metrics(a.id);
    assert.deepEqual([m.result, m.worktree_from, m.uncommitted], ['silent', null, 0], JSON.stringify(m));
  });

  test('R30 what the code says of it: why a named directory that is gone is not held', () => {
    const note = read('lib', 'hooks.js').split('\n').filter((l) => /^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.match(note, /WP-10\/R30/, 'lib/hooks.js names the requirement');
    assert.match(note, /ENOENT/, 'and the one answer that is not unknown');
    assert.match(note, /removed worktree holds nothing to commit/, 'and why: a removed worktree holds nothing to commit');
  });
});
