// Tests first for WP-3/R2 (approved by the owner on 1 Dec): a crashing Stop hook blocks instead of
// failing open. The Stop hook ran bin/wl directly. When wl itself can't run (a syntax error after a
// bad edit to lib/, a missing module, an uncaught exception), Claude Code takes the failed hook as
// non-blocking and the turn ends: the gate is off exactly when its own code is broken. Claude Code's
// onFailure: "block" has no effect on Stop, so the Stop hook runs a small guard, bin/wl-stop-guard,
// which runs bin/wl beside it and blocks when wl can't answer. It imports nothing from lib/.
//
// Nothing here touches the real bin/ or lib/: every broken wl is a copy (scripts/sync-plugin.mjs
// into a temp folder) or a stand-in script, and every state folder is under the harness
// (WL_STATE_DIR, TMPDIR).
//
// Since WP-14/R18 (the owner's A-100, 11 Dec, which replaces this requirement's limit of three
// holds with one hold per turn) the guard keeps no count and writes nothing: when wl can't answer,
// it blocks with stop_hook_active unset and lets the turn end, visibly, with it set. The tests below
// that counted three holds test that rule, and that nothing is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HARNESS, ROOT, STATE_DIR, TEST_TMP, gitRepo, hostTranscript, readJson, tmpDir, onThisMac } from './helpers.js';

const GUARD = path.join(ROOT, 'bin', 'wl-stop-guard');
const SYNC = path.join(ROOT, 'scripts', 'sync-plugin.mjs');
const COUNTS = 'stop-guard';
/** Where WP-14/R17's guard kept a session's count in a state folder: planted below, to show it is never read. */
const countFile = (state, session) => path.join(state, COUNTS, `${crypto.createHash('sha256').update(`s:${session}`).digest('hex')}.json`);
// what earlier guards kept in the real state folder: R17's count folder and R16's one file; no test here may touch them
const REAL_COUNTS = [path.join(os.homedir(), '.local', 'state', 'wl', COUNTS), path.join(os.homedir(), '.local', 'state', 'wl', 'stop-guard.json')];
const stamp = (f) => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return 'none'; } };
const realBefore = REAL_COUNTS.map(stamp);

/**
 * A self-contained copy of wl (bin/, lib/, package.json), as the plugin is: safe to break. Copied from
 * the committed plugin/, whose copies --check keeps equal to the sources (the sync takes no target since
 * WP-5/R47, the owner's A-115).
 */
function wlCopy() {
  const dir = tmpDir('wl-guard-copy-');
  for (const d of ['bin', 'lib', 'skills', '.claude-plugin', 'hooks']) fs.cpSync(path.join(ROOT, 'plugin', d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'plugin', 'package.json'), path.join(dir, 'package.json'));
  return dir;
}
/** This checkout's sources and plugin, with the sync, in a folder of their own: a sync and --check there change nothing here. */
function sourcesCopy() {
  const dir = tmpDir('wl-guard-sources-');
  for (const d of ['bin', 'lib', 'skills', 'plugin', '.claude-plugin']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(SYNC, path.join(dir, 'scripts', 'sync-plugin.mjs'));
  return dir;
}

/** A folder whose bin/wl is the given script (plain statements, so it runs as a module or not), with the guard beside it. */
function standIn(script, { module = true } = {}) {
  const dir = tmpDir('wl-guard-fake-');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'wl'), `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  if (module) fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  assert.ok(fs.existsSync(GUARD), 'bin/wl-stop-guard exists');
  fs.copyFileSync(GUARD, path.join(dir, 'bin', 'wl-stop-guard'));
  fs.chmodSync(path.join(dir, 'bin', 'wl-stop-guard'), 0o755);
  return dir;
}

const stateFor = () => path.join(tmpDir('wl-guard-state-'), 'wl');

/** Run dir's guard the way Claude Code runs a hook command: the file itself, the hook's JSON on stdin. */
function guard(dir, input, { state, env = {}, cwd = HARNESS } = {}) {
  const file = path.join(dir, 'bin', 'wl-stop-guard');
  assert.ok(fs.existsSync(file), 'bin/wl-stop-guard is beside bin/wl');
  const base = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS,
    WL_STATE_DIR: state ?? STATE_DIR,
  };
  const r = spawnSync(file, [], {
    cwd, encoding: 'utf8', timeout: 60000, env: { ...base, ...env },
    input: typeof input === 'string' ? input : JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false, cwd, ...input }),
  });
  assert.equal(r.error, undefined, `the guard ran: ${r.error?.message}`);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.signal };
}
const out = (r) => {
  assert.equal(r.code, 0, `the guard always exits 0: ${r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
};
const breakGate = (dir, text = "throw new Error('gate broken for the test');\n") => {
  const f = path.join(dir, 'lib', 'gate.js');
  fs.writeFileSync(f, text + fs.readFileSync(f, 'utf8'));
};
const CRASH = "process.stderr.write('Error: stand-in wl is broken\\n    at somewhere\\n'); process.exit(1);";

test('WP-3/R2 a wl that crashes on load makes the guard block, with the error\'s first line in the reason', () => {
  const dir = wlCopy();
  // the copy works first: a Stop outside any session of work is let through, silently or with a note
  const fine = guard(dir, { session_id: 'r2-a-fine' }, { state: stateFor() });
  assert.equal(out(fine).decision, undefined, fine.stdout);
  breakGate(dir);
  // the fail-open this closes: wl itself exits non-zero, which Claude Code does not take as a block
  const bare = spawnSync(process.execPath, [path.join(dir, 'bin', 'wl'), 'hook', 'stop'], { encoding: 'utf8', input: '{}', env: { PATH: process.env.PATH, HOME: process.env.HOME, WL_STATE_DIR: STATE_DIR } });
  assert.notEqual(bare.status, 0, 'the broken copy of wl crashes');
  const o = out(guard(dir, { session_id: 'r2-a' }, { state: stateFor() }));
  assert.equal(o.decision, 'block', JSON.stringify(o));
  assert.match(o.reason, /gate broken for the test/, 'the error itself');
  assert.match(o.reason, /lib\/gate\.js:1\b/, 'the first line of the error: where it is');
  assert.match(o.reason, /node .*bin\/wl"? help/, 'how to see the error');
  assert.match(o.reason, /tell the owner/);
  assert.ok(o.reason.length < 1500, `a short reason (${o.reason.length} characters)`);
});

test('WP-3/R2 a syntax error in lib/, and a missing module, block too', () => {
  const syntax = wlCopy();
  breakGate(syntax, 'export const = ;\n');
  const a = out(guard(syntax, { session_id: 'r2-syntax' }, { state: stateFor() }));
  assert.equal(a.decision, 'block', JSON.stringify(a));
  assert.match(a.reason, /SyntaxError/);
  assert.match(a.reason, /lib\/gate\.js/);
  const missing = wlCopy();
  fs.rmSync(path.join(missing, 'lib', 'gate.js'));
  const b = out(guard(missing, { session_id: 'r2-missing' }, { state: stateFor() }));
  assert.equal(b.decision, 'block', JSON.stringify(b));
  assert.match(b.reason, /Cannot find module|ERR_MODULE_NOT_FOUND/);
  // no wl at all beside the guard
  const none = wlCopy();
  fs.rmSync(path.join(none, 'bin', 'wl'));
  assert.equal(out(guard(none, { session_id: 'r2-none' }, { state: stateFor() })).decision, 'block');
});

test('WP-3/R2 a wl that is killed, that does not finish in time, or that prints something other than a JSON object, blocks', () => {
  const killed = standIn("process.kill(process.pid, 'SIGKILL'); setTimeout(() => {}, 30000);");
  const k = out(guard(killed, { session_id: 'r2-killed' }, { state: stateFor() }));
  assert.equal(k.decision, 'block', JSON.stringify(k));
  assert.match(k.reason, /SIGKILL/);

  const slow = standIn("process.stdout.write('{\"systemMessage\":\"too late\"}'); setTimeout(() => {}, 600000);");
  const t0 = Date.now();
  const s = out(guard(slow, { session_id: 'r2-slow' }, { state: stateFor(), env: { WL_STOP_GUARD_TIMEOUT_MS: '700' } }));
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /did not finish/);
  assert.ok(Date.now() - t0 < onThisMac(20000), 'the guard does not wait for a wl that hangs');
  // the test's shorter limit can't be used to lengthen the wait past the hook's own 30 s
  const src = fs.readFileSync(GUARD, 'utf8');
  assert.match(src, /25[_]?000/, 'the limit is 25 s, under the hook\'s 30 s');

  for (const [name, printed] of [['text', 'all good, nothing open'], ['array', '[]'], ['string', '"ok"'], ['null', 'null'], ['cut', '{"decision":"blo']]) {
    const dir = standIn(`process.stdout.write(${JSON.stringify(printed)});`);
    const o = out(guard(dir, { session_id: `r2-out-${name}` }, { state: stateFor() }));
    assert.equal(o.decision, 'block', `${name}: ${JSON.stringify(o)}`);
    assert.match(o.reason, /JSON/, name);
  }
});

// Until WP-14/R18: three crashing Stops blocked and the fourth was let through, a count per session.
test('WP-3/R2 a crashing Stop is held once per turn (A-100 replaces the limit of three: WP-14/R18): held with stop_hook_active unset, let through with it set, with a message, and held again in the next turn; every session alike, and nothing written', () => {
  const dir = standIn(CRASH);
  const state = stateFor();
  const run = (session, active = false) => out(guard(dir, { session_id: session, stop_hook_active: active }, { state }));
  const seen = [run('r2-b'), run('r2-b', true), run('r2-b'), run('r2-b', true)];
  assert.deepEqual(seen.map((o) => o.decision ?? 'let through'), ['block', 'let through', 'block', 'let through'], JSON.stringify(seen));
  for (const o of [seen[0], seen[2]]) assert.match(o.reason, /stand-in wl is broken/);
  for (const o of [seen[1], seen[3]]) {
    assert.match(o.systemMessage, /Stop hook is broken/);
    assert.match(o.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
    assert.match(o.systemMessage, /stand-in wl is broken/, 'the owner sees the error too');
    assert.equal(o.reason, undefined);
  }
  // every session alike: one session's Stops change nothing for another
  assert.equal(run('r2-b-other').decision, 'block');
  assert.equal(run('r2-b').decision, 'block');
  assert.equal(run('r2-b-other', true).decision, undefined);
  assert.ok(!fs.existsSync(state), 'a state folder was made');
});

// Until WP-14/R18: a good run reset the count, so three more blocks followed it.
test('WP-3/R2 a good run in between changes nothing: wl\'s answer is handed on, and the next failure is held as the first of its turn (no count: WP-14/R18)', () => {
  const dir = wlCopy();
  const gate = path.join(dir, 'lib', 'gate.js');
  const good = fs.readFileSync(gate, 'utf8');
  const state = stateFor();
  const run = (active = false) => out(guard(dir, { session_id: 'r2-reset', stop_hook_active: active }, { state }));
  breakGate(dir);
  assert.deepEqual([run(), run(true)].map((o) => o.decision ?? 'let through'), ['block', 'let through']);
  fs.writeFileSync(gate, good); // repaired
  assert.equal(run().decision, undefined, 'wl answers again');
  breakGate(dir);
  assert.deepEqual([run(), run(true), run()].map((o) => o.decision ?? 'let through'), ['block', 'let through', 'block'], 'held again after the good run');
});

// Until WP-14/R18: such input was counted under a fixed key, three blocks then through.
test('WP-3/R2 input that can\'t be parsed, and odd session ids, are held too: input with no flag to read is held, every time (the host always sends one); odd session ids go by the flag like any other; an old count file the guard never wrote is never read, never a crash', () => {
  const dir = standIn(CRASH);
  const state = stateFor();
  const decide = (input) => out(guard(dir, input, { state })).decision ?? 'let through';
  assert.deepEqual([decide('this is not JSON'), decide('this is not JSON'), decide('')], ['block', 'block', 'block'], 'input with no flag to read is a hold');
  fs.mkdirSync(path.join(state, COUNTS), { recursive: true, mode: 0o700 });
  fs.writeFileSync(countFile(state, 'r2-odd'), '[1, 2', { mode: 0o600 });
  for (const session_id of ['__proto__', 'constructor', { not: 'a string' }, 'r2-odd']) {
    assert.deepEqual([decide({ session_id }), decide({ session_id, stop_hook_active: true })], ['block', 'let through'], JSON.stringify(session_id));
  }
  assert.equal(fs.readFileSync(countFile(state, 'r2-odd'), 'utf8'), '[1, 2');
});

test('WP-3/R2 a working wl\'s block and allow pass through byte for byte, with its stdin and its stderr', () => {
  const block = '{"decision":"block","reason":"R1 is open \\u2014 verify it: `wl verify R1 --run`","systemMessage":"1 open · ünïcode"}\n';
  const dir = standIn(`
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const mode = JSON.parse(input).mode;
  process.stderr.write('wl stderr: ' + process.argv.slice(2).join(' ') + ' ' + input.length + '\\n');
  if (mode === 'block') process.stdout.write(${JSON.stringify(block)});
  if (mode === 'note') process.stdout.write('  {"systemMessage":"wl: nothing open"}  ');
  if (mode === 'echo') process.stdout.write(JSON.stringify({ systemMessage: input }));
});`);
  const state = stateFor();
  const b = guard(dir, { session_id: 'r2-c', mode: 'block' }, { state });
  assert.equal(b.code, 0);
  assert.equal(b.stdout, block, 'wl\'s block, unchanged');
  assert.match(b.stderr, /^wl stderr: hook stop \d+\n$/, 'wl was run as `wl hook stop`, and its stderr is passed on');
  const n = guard(dir, { session_id: 'r2-c', mode: 'note' }, { state });
  assert.equal(n.stdout, '  {"systemMessage":"wl: nothing open"}  ', 'wl\'s note, unchanged');
  const silent = guard(dir, { session_id: 'r2-c', mode: 'silent' }, { state });
  assert.equal(silent.stdout, '', 'a silent allow stays silent');
  assert.equal(silent.code, 0);
  // wl gets the hook's input exactly as the guard got it
  const raw = `{"session_id":"r2-c",  "mode":"echo", "text":"${'ü'.repeat(70000)}"}\n`;
  const e = guard(dir, raw, { state });
  assert.equal(JSON.parse(e.stdout).systemMessage, raw);
  // wl's own blocks are wl's: the guard does not count them (it would let the fourth through)
  for (let i = 0; i < 5; i++) assert.equal(guard(dir, { session_id: 'r2-c', mode: 'block' }, { state }).stdout, block);
  assert.ok(!fs.existsSync(path.join(state, COUNTS)), 'no count is written while wl answers');
});

test('WP-3/R2 the guard runs where no package.json says "module", and the real wl\'s block comes through it', () => {
  const plain = standIn(CRASH, { module: false });
  assert.equal(out(guard(plain, { session_id: 'r2-plain' }, { state: stateFor() })).decision, 'block');
  const ok = standIn('process.stdout.write(\'{"decision":"block","reason":"from wl"}\');', { module: false });
  assert.equal(guard(ok, { session_id: 'r2-plain' }, { state: stateFor() }).stdout, '{"decision":"block","reason":"from wl"}');

  // the real thing, from a copy: a prompt is captured, and the guard hands on the Stop's own block
  const dir = wlCopy();
  const repo = gitRepo();
  const session = '66666666-eeee-4eee-8eee-000000000024';
  const transcript = hostTranscript(repo, session);
  const state = stateFor();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: HARNESS, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: state, WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999924' };
  const payload = { session_id: session, transcript_path: transcript, cwd: repo, permission_mode: 'default' };
  const prompt = spawnSync(path.join(dir, 'bin', 'wl'), ['hook', 'prompt'], { cwd: repo, env, encoding: 'utf8', timeout: 60000, input: JSON.stringify({ ...payload, hook_event_name: 'UserPromptSubmit', prompt: 'Add a footer to the landing page.' }) });
  assert.match(prompt.stdout, /captured A-1/, prompt.stderr);
  const stop = out(guard(dir, { ...payload, background_tasks: [], session_crons: [] }, { state, env, cwd: repo }));
  assert.equal(stop.decision, 'block', JSON.stringify(stop));
  assert.match(stop.reason, /A-1/, 'wl\'s own reason');
  assert.doesNotMatch(stop.reason, /could not run|is broken/);
});

// Until WP-14/R18 the guard kept a count, so it had to keep it out of a state folder another account
// could reach. It writes nothing now, anywhere: these folders and planted files stay as they were.
test('WP-3/R2 nothing goes to a state folder that is a symlink, another\'s to write, or through a planted link: the guard writes nothing anywhere (WP-14/R18), and goes by stop_hook_active alone', { skip: typeof process.getuid !== 'function' }, () => {
  const dir = standIn(CRASH);
  const crash = (state, extra = {}) => out(guard(dir, { session_id: `r2-d-${path.basename(path.dirname(state))}`, ...extra }, { state }));

  // a symlinked state folder: nothing is written through it, and the flag decides
  const real = tmpDir('wl-guard-real-');
  fs.chmodSync(real, 0o700);
  const linked = path.join(tmpDir('wl-guard-link-'), 'wl');
  fs.symlinkSync(real, linked);
  assert.equal(crash(linked).decision, 'block', 'it still blocks');
  const after = crash(linked, { stop_hook_active: true });
  assert.equal(after.decision, undefined, JSON.stringify(after));
  assert.match(after.systemMessage, /Stop hook is broken/);
  assert.match(after.systemMessage, /let the turn end: a Stop hook already blocked once in this turn/);
  assert.deepEqual(fs.readdirSync(real), [], 'nothing went through the link');

  // a state folder others can write: nothing is written there
  const open = path.join(tmpDir('wl-guard-open-'), 'wl');
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  assert.equal(crash(open).decision, 'block');
  assert.deepEqual(fs.readdirSync(open), [], 'nothing written where others can write');
  fs.chmodSync(open, 0o770);
  assert.equal(crash(open).decision, 'block');
  assert.deepEqual(fs.readdirSync(open), [], 'nor where the group can');

  // a link planted as an old count file (WP-14/R17's): not followed, not replaced
  const state = stateFor();
  const linkedFile = countFile(state, `r2-d-${path.basename(path.dirname(state))}`);
  fs.mkdirSync(path.dirname(linkedFile), { recursive: true, mode: 0o700 });
  const target = path.join(tmpDir('wl-guard-target-'), 'elsewhere.json');
  fs.writeFileSync(target, '{"keep":"me"}');
  fs.symlinkSync(target, linkedFile);
  assert.equal(crash(state).decision, 'block');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"keep":"me"}');
  assert.ok(fs.lstatSync(linkedFile).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(path.dirname(linkedFile)), [path.basename(linkedFile)]);

  // an old count file others can write, holding three, is not believed (none is read): held, and left as it was
  const loose = stateFor();
  const looseFile = countFile(loose, `r2-d-${path.basename(path.dirname(loose))}`);
  fs.mkdirSync(path.dirname(looseFile), { recursive: true, mode: 0o700 });
  const three = JSON.stringify({ n: 3, at: new Date().toISOString() });
  fs.writeFileSync(looseFile, three);
  fs.chmodSync(looseFile, 0o666);
  assert.equal(crash(loose).decision, 'block', 'a planted count of three is not a let-through');
  assert.equal(fs.readFileSync(looseFile, 'utf8'), three);
});

// Until WP-14/R18 the guard kept its count in wl's state folder, found as lib/store.js finds it.
test('WP-3/R2 the state folder plays no part (WP-14/R18): with WL_STATE_DIR, $XDG_STATE_HOME or only HOME set, the guard holds, and nothing is made in any of them, or in the temp folder', () => {
  const dir = standIn(CRASH);
  const home = tmpDir('wl-guard-home-');
  const xdg = tmpDir('wl-guard-xdg-');
  const base = { PATH: process.env.PATH, HOME: home, TMPDIR: TEST_TMP };
  const run = (env) => {
    const r = spawnSync(path.join(dir, 'bin', 'wl-stop-guard'), [], { cwd: HARNESS, encoding: 'utf8', timeout: 60000, env: { ...base, ...env }, input: JSON.stringify({ session_id: 'r2-e' }) });
    assert.equal(JSON.parse(r.stdout).decision, 'block', r.stderr);
  };
  const named = path.join(tmpDir('wl-guard-named-'), 'state');
  run({ WL_STATE_DIR: named, XDG_STATE_HOME: xdg });
  run({ XDG_STATE_HOME: xdg });
  run({ XDG_STATE_HOME: 'relative/state' }); // not absolute: lib/store.js ignores it, and the guard reads none
  assert.ok(!fs.existsSync(named), 'something was made in WL_STATE_DIR');
  assert.deepEqual(fs.readdirSync(xdg), [], 'something was made in XDG_STATE_HOME');
  assert.deepEqual(fs.readdirSync(home), [], 'something was made in HOME');
  assert.ok(!fs.existsSync(path.join(TEST_TMP, `wl-stop-guard-${process.getuid?.() ?? 'user'}`)), 'a folder was made in the temp folder');
  assert.ok(!fs.existsSync(path.join(HARNESS, 'relative')));
});

test('WP-3/R2 the guard imports nothing from lib/: built-in modules only', () => {
  const src = fs.readFileSync(GUARD, 'utf8');
  const named = [...src.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)|\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2]);
  assert.ok(named.length > 0, 'it loads its modules by name');
  for (const m of named) assert.match(m, /^node:/, `${m} is a built-in module`);
  assert.doesNotMatch(src, /\.\.\/lib\//);
  assert.ok(fs.statSync(GUARD).mode & 0o100, 'executable');
});

test('WP-3/R2 the Stop hook runs the guard: this repository\'s settings, the plugin\'s hooks, and what install.sh writes', () => {
  const s = readJson(path.join(ROOT, 'tests', 'fixtures', 'project-settings.json'));
  assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/bin/wl-stop-guard', timeout: 30 }] }]);
  const p = readJson(path.join(ROOT, 'plugin', 'hooks', 'hooks.json')).hooks;
  assert.deepEqual(p.Stop, [{ hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/bin/wl-stop-guard"', timeout: 30 }] }]);
  // the other hooks are as they were
  assert.equal(s.hooks.UserPromptSubmit[0].hooks[0].command, '"$CLAUDE_PROJECT_DIR"/bin/wl hook prompt');
  assert.equal(p.UserPromptSubmit[0].hooks[0].command, '"${CLAUDE_PLUGIN_ROOT}/bin/wl" hook prompt');
  // the committed plugin copy has the guard, executable, and a sync makes it so: in a copy of the sources
  // and their plugin, as the sync takes no target since WP-5/R47 (the owner's A-115)
  assert.ok(fs.statSync(path.join(ROOT, 'plugin', 'bin', 'wl-stop-guard')).mode & 0o100, 'plugin/bin/wl-stop-guard is executable');
  const copy = wlCopy();
  assert.ok(fs.statSync(path.join(copy, 'bin', 'wl-stop-guard')).mode & 0o100);
  const sources = sourcesCopy();
  fs.chmodSync(path.join(sources, 'plugin', 'bin', 'wl-stop-guard'), 0o644);
  const check = spawnSync(process.execPath, [path.join(sources, 'scripts', 'sync-plugin.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 1, 'a guard that is not executable fails the plugin check');
  assert.match(check.stdout, /bin\/wl-stop-guard/);
  const fix = spawnSync(process.execPath, [path.join(sources, 'scripts', 'sync-plugin.mjs')], { encoding: 'utf8' });
  assert.equal(fix.status, 0, fix.stdout + fix.stderr);
  assert.ok(fs.statSync(path.join(sources, 'plugin', 'bin', 'wl-stop-guard')).mode & 0o100, 'a sync makes it executable again');

  // settings-hooks.mjs (install.sh --project): the Stop entry is the guard beside the given bin/wl;
  // a settings file from before the guard has its old Stop entry replaced, not kept beside the new one
  const file = path.join(tmpDir('wl-guard-settings-'), 'settings.local.json');
  const wl = '/somewhere/agent-ledger/bin/wl';
  const old = { type: 'command', command: `"${wl}" hook stop`, timeout: 30 };
  const other = { type: 'command', command: 'node scripts/my-own-stop.mjs', timeout: 5 };
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [old] }, { hooks: [other] }] } }));
  const hooksScript = path.join(ROOT, 'scripts', 'settings-hooks.mjs');
  const add = () => assert.equal(spawnSync(process.execPath, [hooksScript, 'add', file, wl], { encoding: 'utf8' }).status, 0);
  add();
  const stopCommands = () => (readJson(file).hooks?.Stop ?? []).flatMap((g) => g.hooks.map((h) => h.command));
  assert.deepEqual(stopCommands(), ['node scripts/my-own-stop.mjs', '"/somewhere/agent-ledger/bin/wl-stop-guard"']);
  assert.equal(readJson(file).hooks.Stop[1].hooks[0].timeout, 30);
  assert.equal(readJson(file).hooks.UserPromptSubmit[0].hooks[0].command, `"${wl}" hook prompt`);
  add(); // idempotent
  assert.deepEqual(stopCommands(), ['node scripts/my-own-stop.mjs', '"/somewhere/agent-ledger/bin/wl-stop-guard"']);
  assert.equal(spawnSync(process.execPath, [hooksScript, 'remove', file], { encoding: 'utf8' }).status, 0);
  assert.deepEqual(stopCommands(), ['node scripts/my-own-stop.mjs'], 'remove takes the guard out, and nothing else');
});

test('WP-3/R2 no test here wrote the real ~/.local/state: every counter went under the harness', () => {
  assert.ok(STATE_DIR.startsWith(HARNESS + path.sep));
  assert.equal(process.env.WL_STATE_DIR, STATE_DIR);
  assert.deepEqual(REAL_COUNTS.map(stamp), realBefore, `a test here changed ${REAL_COUNTS.join(' or ')}`);
});
