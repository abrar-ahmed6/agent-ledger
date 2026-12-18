// Review round 25 (Codex 0.171.0-alpha.13, 3 Dec), tests first.
//
// WP-14/R7, on the newer-format refusal of round 24 (WP-14/R6):
// - P2 (a): the quick look at a ledger file's first bytes took `version` and `rev` from any depth.
//   A nested object before the real header (another tool's metadata) answered for the ledger: a
//   nested format 4 before a format-3 header made the look say 4 where the reader accepted 3, and
//   a nested format 3 before a format-4 header made it say 3, so a hook went on and wrote where
//   the reader would have refused. The look now reads only the ledger's own header, as wl writes
//   it: `version` and `rev` as its first two keys, anchored at the start of the file. Anything
//   else is read whole, by the reader, so the two can't disagree. wl's writer puts those two keys
//   first on every write, whatever order the file it read had them in (pinned here).
// - P2 (b): SubagentStop's lookup of its parent's checkout caught every error of the reader, a
//   newer-format refusal among them: with format 3 at the check before the handler and format 4
//   at that lookup, the hook went on, held the subagent, rewrote holds/subagents.json and left a
//   metric line. The refusal now passes through that lookup to the hook's own newer-format path,
//   which holds nothing and writes nothing.
//
// WP-10/R28, on SubagentStop (WP-10/R26):
// - P2 (a): a rev-parse that exits non-zero in the worktree the agent's meta file names was taken
//   as an answer ("not a checkout"), and the stop went through with `uncommitted: 0`. The host
//   named that worktree, so git failing there establishes nothing: unknown, held once, with git's
//   failure as the reason. A non-zero exit stays an answer only where no meta file names a worktree.
// - P2 (b): when the hold could not be saved (holds/ unwritable), the first stop was let through
//   silently, so the warning R26 requires was lost. The first stop now holds all the same: the
//   host's stop_hook_active on the next stop is what lets that one through (the hook yields on it
//   already), and the holds file is the second guard. This changes one test of round 24
//   (tests/review42-round24.test.js, "where the hold can't be counted").
//
// WP-10/R29, on the Gemini replay (WP-10/R27):
// - P2: the script removed every variable holding the key's value from its environment before it
//   looked at NODE_DEBUG, so a NODE_DEBUG that contained the key was gone by then and nothing
//   refused, though Node had read it at startup. The same order hid a proxy variable holding the
//   key from --run and --list-models. Both refusals now look at the environment as it was at start.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, CEILING, HARNESS, STATE_DIR, TEST_TMP, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { ledgerPaths, newerFormat, readLedger, readMetrics, resolveLedgerDir, LEDGER_VERSION } from '../lib/store.js';

const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
const BASE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR };

// ====================================================================================
// WP-14/R7 (a). the quick look reads the ledger's own header, and nothing nested
// ====================================================================================

const S = '43434343-aaaa-4aaa-8aaa-000000000043';
const PID = '999431';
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
  const dir = tmpDir('wl-r43-newer-');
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
const CHECK = 'touch "$WL_R43_MARK"';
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
/**
 * A project of this wl's: WP-1/R1, whose declared check would leave a marker file (outside the
 * repository), done and not yet verified. `s.marked()` says whether a check ran since.
 */
function project() {
  const repo = gitRepo('wl-r43-c-');
  const mark = path.join(tmpDir('wl-r43-mark-'), 'the-check-ran');
  const s = { repo, transcript: hostTranscript(repo, S), p: ledgerPaths(resolveLedgerDir(repo, {})), env: { WL_R43_MARK: mark }, mark, marked: () => fs.existsSync(mark) };
  ok(NEW.hook(s, 'session-start', 'SessionStart', { source: 'startup' }));
  ownerSays(s, 'Fix the restart.');
  ok(NEW.cli(s, 'new', 'Restart', '--from', 'A-1'));
  ok(NEW.cli(s, 'req', 'WP-1', 'A message survives a restart', '--check', CHECK));
  assert.ok(s.marked(), 'the check leaves its marker when it runs');
  fs.rmSync(mark);
  ok(NEW.cli(s, 'done', 'R1'));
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
  assert.ok(!s.marked());
  return s;
}
/**
 * ledger.json written again as another tool might: the same ledger, on one line, with an object of
 * that tool's own (`meta`) before the ledger's header. The reader reads the header; `meta` is in
 * the file's first bytes, where the quick look reads.
 */
function nestBefore(s, meta) {
  const L = JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
  const raw = JSON.stringify({ meta, ...L });
  fs.writeFileSync(s.p.file, raw);
  const at = (k) => raw.indexOf(`"${k}"`, raw.indexOf('}'));
  assert.ok(at('version') > 0 && at('rev') < 256, 'the fixture: the nested fields and the real header are both in the first 256 bytes');
  assert.deepEqual(headOf(s.p.file), { version: L.version, rev: L.rev }, 'the fixture: the ledger\'s own header is unchanged');
  return L;
}
const REFUSED = new RegExp(`is format v${NEXT}, written by a newer wl; this wl knows formats up to v${LEDGER_VERSION}`);
const SAYS_NEWER = `this ledger is format ${NEXT}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;
const INSTRUCTIONS = ['instructions', 'InstructionsLoaded', { file_path: path.join(ROOT, 'CLAUDE.md'), load_reason: 'session_start' }];
// the header as wl writes it: `version`, then `rev`, the file's first two keys
const HEADER = /^\{\s*"version"\s*:\s*\d+\s*,\s*"rev"\s*:\s*\d+\s*,/;

describe('WP-14/R7 (a): the quick look at a ledger\'s format reads its own top-level header, so it and the reader always agree', () => {
  test(`R7 the reviewer's reproduction: a nested format ${NEXT} before a format-${LEDGER_VERSION} header is not the ledger's format: the look says what the reader says, and wl works on it`, () => {
    const s = project();
    const L = nestBefore(s, { version: NEXT, rev: 1 });
    assert.equal(readLedger(s.p).version, LEDGER_VERSION - 1, 'the reader accepts it');
    assert.equal(newerFormat(s.p), null, 'the quick look took a nested field for the ledger\'s format');
    // so nothing is refused: the status doesn't call it newer, a hook leaves its metric line, the check runs
    assert.doesNotMatch(ok(NEW.cli(s, 'status')).stdout, /newer than this wl/);
    const had = readMetrics(s.p).length;
    assert.equal(ok(NEW.hook(s, ...INSTRUCTIONS)).stdout, '');
    assert.equal(readMetrics(s.p).length, had + 1, 'the InstructionsLoaded hook refused a ledger the reader accepts');
    const r = NEW.cli(s, 'verify', 'R1', '--run');
    assert.equal(r.code, 0, r.stderr);
    assert.ok(s.marked(), 'the declared check did not run');
    assert.ok(readLedger(s.p).rev > L.rev);
  });

  test(`R7 the reviewer's reproduction, the other way round: a nested format ${LEDGER_VERSION} before a format-${NEXT} header hides nothing: the look says ${NEXT}, and a hook writes nothing`, () => {
    const s = newerProject();
    const L = nestBefore(s, { version: LEDGER_VERSION - 1, rev: headOf(s.p.file).rev });
    assert.equal(L.version, NEXT);
    assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT', 'the reader refuses it');
    assert.equal(newerFormat(s.p), NEXT, 'the quick look took a nested field for the ledger\'s format');
    const before = folderOf(s.p);
    const had = readMetrics(s.p).length;
    assert.equal(ok(NEW.hook(s, ...INSTRUCTIONS)).stdout, '');
    assert.equal(readMetrics(s.p).length, had, `the InstructionsLoaded hook appended a metric line on a ledger the reader refuses: ${JSON.stringify(readMetrics(s.p).at(-1))}`);
    const said = ok(NEW.hook(s, 'prompt', 'UserPromptSubmit', { prompt: 'Also fix the login.' })).stdout;
    assert.ok(said.includes(SAYS_NEWER), said);
    assert.doesNotMatch(said, /captured A-|Ledger capture failed/);
    assert.deepEqual(folderOf(s.p), before, 'a hook wrote in the ledger\'s folder');
    assert.ok(ok(NEW.cli(s, 'status')).stdout.includes(SAYS_NEWER));
    const r = NEW.cli(s, 'verify', 'R1', '--run');
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, REFUSED);
    assert.ok(!s.marked());
  });

  test(`R7 a nested \`rev\` alone can't point the look past a revision published after ledger.json: a format-${NEXT} revision one after a format-${LEDGER_VERSION} ledger.json is still found`, () => {
    const s = newerProject();
    const { rev } = headOf(s.p.file);
    // the newer wl's commit, interrupted before it replaced ledger.json; then the other tool's rewrite
    fs.copyFileSync(revFile(s, rev - 1), s.p.file);
    nestBefore(s, { rev: rev + 5 });
    assert.deepEqual(headOf(s.p.file), { version: LEDGER_VERSION - 1, rev: rev - 1 });
    assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT', 'the reader rolls forward to the newer revision, and refuses it');
    assert.equal(newerFormat(s.p), NEXT, 'the quick look followed a nested rev, and missed the revision the reader rolls forward to');
    const before = folderOf(s.p);
    ok(NEW.hook(s, ...INSTRUCTIONS));
    assert.deepEqual(folderOf(s.p), before, 'the InstructionsLoaded hook wrote in the ledger\'s folder');
  });

  test('R7 the same in a revision file, read when ledger.json is missing: its nested fields are not its header', () => {
    const s = newerProject();
    const { rev } = headOf(s.p.file);
    const L = JSON.parse(fs.readFileSync(revFile(s, rev), 'utf8'));
    fs.writeFileSync(revFile(s, rev), JSON.stringify({ meta: { version: LEDGER_VERSION - 1, rev }, ...L }));
    fs.rmSync(s.p.file);
    assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT');
    assert.equal(newerFormat(s.p), NEXT);
  });

  test('R7 control: every file wl writes starts with its header, `version` then `rev`: ledger.json and each revision', () => {
    const s = project();
    const files = [s.p.file, ...fs.readdirSync(s.p.backups).filter((n) => /^ledger\.\d+\.json$/.test(n)).map((n) => path.join(s.p.backups, n))];
    assert.ok(files.length > 3, `the fixture has revisions: ${files.length}`);
    for (const f of files) {
      const raw = fs.readFileSync(f, 'utf8');
      assert.match(raw, HEADER, `${path.basename(f)} starts: ${raw.slice(0, 60)}`);
      assert.deepEqual(Object.keys(JSON.parse(raw)).slice(0, 2), ['version', 'rev'], path.basename(f));
    }
  });

  test('R7 and it keeps doing so: after another tool wrote ledger.json with its keys in another order, wl\'s next write puts `version` and `rev` first again', () => {
    const s = project();
    const { version, rev, ...rest } = JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
    fs.writeFileSync(s.p.file, JSON.stringify({ meta: { note: 'another tool' }, ...rest, version, rev }));
    assert.doesNotMatch(fs.readFileSync(s.p.file, 'utf8'), HEADER, 'the fixture: the header is not at the start');
    assert.equal(newerFormat(s.p), null);
    ok(NEW.cli(s, 'req', 'WP-1', 'One more', '--optional'));
    assert.deepEqual(headOf(s.p.file), { version: LEDGER_VERSION - 1, rev: rev + 1 });
    for (const f of [s.p.file, revFile(s, rev + 1)]) {
      const raw = fs.readFileSync(f, 'utf8');
      assert.match(raw, HEADER, `${path.basename(f)}, written by wl, starts: ${raw.slice(0, 60)}`);
    }
    // nothing of the ledger is lost by it, the other tool's own key included
    const L = JSON.parse(fs.readFileSync(s.p.file, 'utf8'));
    assert.deepEqual(L.meta, { note: 'another tool' });
    assert.equal(L.packages[0].requirements.length, 2);
  });

  // Not something the look is made to see (decided with the fix, 3 Dec): the reader is the
  // authority, and every path that acts reads the ledger through it before it does anything.
  test(`R7 a top-level "version": ${NEXT} written a second time after the header is the reader's to refuse: wl verify R1 --run exits 1 before the check runs`, () => {
    const s = project();
    const raw = fs.readFileSync(s.p.file, 'utf8');
    const twice = raw.replace(/\n\}\n$/, `,\n  "version": ${NEXT}\n}\n`);
    assert.notEqual(twice, raw, 'the fixture changes the file');
    assert.match(twice, HEADER, 'the fixture: the header still says this wl\'s format');
    fs.writeFileSync(s.p.file, twice);
    assert.equal(JSON.parse(twice).version, NEXT, 'the fixture: parsed, the last one counts');
    const r = NEW.cli(s, 'verify', 'R1', '--run');
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, REFUSED);
    assert.ok(!s.marked(), 'the declared check ran before wl refused the ledger');
    assert.throws(() => readLedger(s.p), (e) => e.code === 'WL_NEWER_FORMAT');
  });

  test('R7 what the code says of it: the look is anchored at the start of the file, and the reader is the authority', () => {
    const src = read('lib', 'store.js');
    assert.match(src, /WP-14\/R7/, 'lib/store.js says what the quick look reads');
    assert.match(src, /reader\n\/\/ is the authority/, 'and why it is not made to see a key written twice');
  });
});

// ====================================================================================
// SubagentStop, in a process of its own (WP-14/R7 b, WP-10/R28)
// ====================================================================================

// The hook runs as it does for the host, with these done from inside: a wait is counted, and a
// newer wl's commit can land at a chosen moment: when the quick look before the handler has read
// ledger.json and asks for the revision after it, which is not there yet (`spec.commit`: the
// revision file and the ledger.json to publish just after that look found none).
const PROBE = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const spec = JSON.parse(process.argv[2]);
const { runHook } = await import(pathToFileURL(spec.hooks).href);
const waits = [];
const wait = Atomics.wait;
Atomics.wait = (ta, i, v, ms) => { waits.push(ms); return wait(ta, i, v, ms); };
let committed = false;
const publish = () => {
  committed = true;
  for (const [file, b64] of spec.commit.files) {
    fs.writeFileSync(file + '.r43.tmp', Buffer.from(b64, 'base64'));
    fs.renameSync(file + '.r43.tmp', file);
  }
};
for (const name of ['openSync', 'readFileSync']) {
  const real = fs[name];
  fs[name] = (file, ...rest) => {
    if (!spec.commit || committed || file !== spec.commit.after) return real(file, ...rest);
    try { return real(file, ...rest); } catch (e) {
      if (e.code === 'ENOENT') publish();
      throw e;
    }
  };
}
if (spec.left) process.env.WL_HOOK_BUDGET_MS = String(Math.ceil(performance.now()) + spec.left);
const r = runHook('subagent-stop', JSON.stringify(spec.input), process.env, { cwd: spec.input.cwd, wl: 'wl' });
process.stdout.write(JSON.stringify({ code: r.code, stdout: r.stdout, stderr: r.stderr ?? '', waits, committed }));
`;
let probeFile;
const S3 = '43434343-dddd-4ddd-8ddd-000000000043';
const ENV3 = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998243' };

/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r43-sub-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const startInput = (source) => JSON.stringify({ session_id: S3, transcript_path: hostTranscript(repo, S3), cwd: repo, hook_event_name: 'SessionStart', source });
  const hook = (event, obj, { cwd = repo } = {}) => runWl(['hook', event], { cwd, env: ENV3, input: JSON.stringify({ session_id: S3, transcript_path: hostTranscript(repo, S3), cwd, ...obj }) });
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
  const id = `c43${String(++agentN).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r43-wt-'), 'tree');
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
  /**
   * One stop, in the probe: {code, stdout, waits, committed}. `gitDir`: a directory put first on
   * PATH. `active`: the host's stop_hook_active. `commit`: see PROBE.
   */
  const stop = ({ left = 0, gitDir = null, active = false, commit = null } = {}) => {
    probeFile ??= (() => { const f = path.join(tmpDir('wl-r43-probe-'), 'probe.mjs'); fs.writeFileSync(f, PROBE); return f; })();
    const spec = { hooks: path.join(ROOT, 'lib', 'hooks.js'), left, commit, input: { ...input, stop_hook_active: active } };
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
const silent = (r) => assert.deepEqual([r.code, r.stdout], [0, ''], 'the subagent was held, or the hook said something');
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/**
 * A directory whose `git` is the real one after `body` (lines of sh) ran. For the body: $sub is
 * "status" for git status; $top is 1 for this hook's own rev-parse (the one that asks
 * --show-toplevel); $here is the directory git was started in.
 */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r43-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nsub=; top=\nfor a in "$@"; do\n  if [ "$a" = status ]; then sub=status; fi\n  if [ "$a" = --show-toplevel ]; then top=1; fi\ndone\nhere=$(pwd -P)\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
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
/** holds/ made unwritable: a file where the folder would be. */
function noHolds(h) {
  fs.rmSync(path.join(h.p.dir, 'holds'), { recursive: true, force: true });
  fs.writeFileSync(path.join(h.p.dir, 'holds'), 'not a directory\n');
}

describe('WP-14/R7 (b): a newer-format refusal met inside SubagentStop passes through: nothing held, nothing written', () => {
  /**
   * A parent whose ledger a wl one format ahead is about to commit to: {h, a, commit, after}.
   * The ledger is this wl's (format 3); `commit` publishes the newer wl's revision and ledger.json
   * (its own bytes, taken from a real write and put back) at the moment the probe chooses; `after`
   * is the ledger's folder as that commit leaves it.
   */
  function midCommit() {
    const h = parent();
    const a = subagent(h, { cwds: ['parent', 'worktree'] });
    a.dirty();
    const was = headOf(h.p.file);
    assert.equal(was.version, LEDGER_VERSION - 1);
    const mine = fs.readFileSync(h.p.file);
    ok(newerWl().run(['hook', 'session-start'], { cwd: h.repo, env: ENV3, input: h.startInput('resume') }));
    const next = revFileOf(h.p, was.rev + 1);
    assert.deepEqual(headOf(h.p.file), { version: NEXT, rev: was.rev + 1 }, 'the wl one format ahead stamped the ledger');
    assert.deepEqual(headOf(next), { version: NEXT, rev: was.rev + 1 });
    const after = folderOf(h.p);
    const commit = { after: next, files: [[next, fs.readFileSync(next).toString('base64')], [h.p.file, fs.readFileSync(h.p.file).toString('base64')]] };
    // back to the moment before that commit published anything
    fs.rmSync(next);
    fs.writeFileSync(h.p.file, mine);
    assert.equal(newerFormat(h.p), null, 'the fixture: before the commit lands, the ledger is this wl\'s');
    return { h, a, commit, after };
  }

  test(`R7 the reviewer's reproduction: format ${LEDGER_VERSION} at the check before the handler, format ${NEXT} at the parent lookup: the subagent is not held, and holds/ and metrics.jsonl are not written`, () => {
    const { h, a, commit, after } = midCommit();
    const had = readMetrics(h.p).length;
    const r = a.stop({ commit });
    assert.ok(r.committed, 'the fixture: the newer wl\'s commit landed after the check before the handler');
    assert.equal(newerFormat(h.p), NEXT, 'the fixture: the ledger is the newer format now');
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /"decision"/, `the subagent was held on a ledger this wl refuses: ${r.stdout}`);
    assert.ok(r.stdout.includes(SAYS_NEWER), `the hook does not say the ledger is newer: ${r.stdout}`);
    assert.match(r.stdout, /worktree was not looked at/);
    assert.ok(!fs.existsSync(path.join(h.p.dir, 'holds', 'subagents.json')), 'holds/subagents.json was written');
    assert.equal(readMetrics(h.p).length, had, `a metric line was appended: ${JSON.stringify(readMetrics(h.p).at(-1))}`);
    assert.deepEqual(folderOf(h.p), after, 'the hook wrote in the ledger\'s folder');
  });

  test('R7 control: with no commit landing, the same subagent is held for its file, and the hold and the metric line are written', () => {
    const { h, a } = midCommit();
    const r = a.stop();
    assert.ok(!r.committed);
    assert.match(blockedFor(r), /left\.txt/);
    assert.ok(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(h.p.dir, 'holds', 'subagents.json'), 'utf8')), a.id));
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'transcript', 1]]);
  });
});

// ====================================================================================
// WP-10/R28. a failed rev-parse on the worktree the meta file names; a hold that can't be saved
// ====================================================================================

describe('WP-10/R28 (a): a rev-parse that fails on the worktree the meta file names is unknown, and holds once', () => {
  for (const exit of [128, 1]) {
    test(`R28 ${exit === 128 ? 'the reviewer\'s reproduction: ' : ''}the meta file names a worktree, and rev-parse there exits ${exit}: held once with that as the reason, never \`uncommitted: 0\``, () => {
      const h = parent();
      const a = subagent(h, { meta: WITH_WORKTREE });
      a.dirty();
      const r = a.stop({ gitDir: gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then exit ${exit}; fi`) });
      const reason = blockedFor(r);
      couldNotCheck(reason);
      assert.ok(reason.includes(`git rev-parse failed (exit ${exit})`), reason);
      assert.deepEqual(r.waits, [], 'a meta file is there: no wait');
      const [m] = h.metrics(a.id);
      assert.equal(m.result, 'block', JSON.stringify(m));
      unknownOn(m, new RegExp(`git rev-parse failed \\(exit ${exit}\\)`));
      // once: the second stop in a row goes through
      silent(a.plain());
      assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
    });
  }

  test('R28 control: where no meta file names a worktree, a rev-parse that exits non-zero is an answer (not a checkout): nothing is held', () => {
    const h = parent();
    const outside = tmpDir('wl-r43-nogit-');
    // the transcript names the linked worktree, and git fails there; and a folder outside git, where git itself exits 128
    for (const [cwds, gitDir] of [[['parent', 'worktree'], (a) => gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then exit 128; fi`)], [['parent', outside], () => null]]) {
      const a = subagent(h, { cwds });
      a.dirty();
      const r = a.stop({ gitDir: gitDir(a) });
      silent(r);
      const [m] = h.metrics(a.id);
      assert.deepEqual([m.result, m.worktree_from, m.uncommitted], ['silent', null, 0], JSON.stringify(m));
      assert.ok(!Object.hasOwn(m, 'uncommitted_unknown'), JSON.stringify(m));
    }
  });

  test('R28 control: a meta file that names a worktree whose rev-parse answers is read as before: clean goes through, dirty is held by name', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    silent(a.stop());
    a.dirty();
    assert.match(blockedFor(a.stop()), /left\.txt/);
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['silent', 'meta', 0], ['block', 'meta', 1]]);
  });
});

describe('WP-10/R28 (b): a hold that can\'t be saved still holds the first stop; the host\'s stop_hook_active lets the next one through', () => {
  test('R28 the reviewer\'s reproduction: holds/ is not writable and rev-parse does not answer: the first stop holds with the reason, and the next stop (stop_hook_active) goes through', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    noHolds(h);
    const r = a.stop({ left: 1500, gitDir: gitThat(`if [ -n "$top" ] && [ "$here" = "${a.wt}" ]; then exec sleep 30; fi`) });
    couldNotCheck(blockedFor(r));
    const [m] = h.metrics(a.id);
    assert.equal(m.result, 'block', JSON.stringify(m));
    unknownOn(m, /git rev-parse did not answer in time/);
    // the host marks the stop that follows a block: that is what lets it through, whatever git says now
    silent(a.stop({ active: true }));
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
    assert.equal(fs.readFileSync(path.join(h.p.dir, 'holds'), 'utf8'), 'not a directory\n', 'the fixture: nothing could be saved');
  });

  test('R28 the same for a worktree with uncommitted files: held by name on the first stop, let through on the next', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    noHolds(h);
    assert.match(blockedFor(a.stop()), /left\.txt/);
    silent(a.stop({ active: true }));
    assert.deepEqual(h.metrics(a.id).map((x) => [x.result, x.uncommitted]), [['block', 1], ['yield', 1]]);
  });

  test('R28 control: with holds/ writable, the saved hold lets the second stop through without the host\'s flag', () => {
    const h = parent();
    const a = subagent(h, { meta: WITH_WORKTREE });
    a.dirty();
    assert.match(blockedFor(a.stop()), /left\.txt/);
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
  });

  test('R28 what the code says of it: the host\'s flag is the first guard against a second block, the holds file the second', () => {
    const src = read('lib', 'hooks.js');
    assert.match(src, /WP-10\/R28/);
    const note = src.split('\n').filter((l) => l.startsWith('//')).join('\n');
    assert.match(note, /stop_hook_active[^]{0,400}first guard|first guard[^]{0,400}stop_hook_active/, 'the header comment says which guard is which');
  });
});
