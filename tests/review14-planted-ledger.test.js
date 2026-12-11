// Tests first for WP-5/R5: a planted .agent-ledger outside git must never be used. Outside git wl
// walked up to the nearest .agent-ledger, so one planted in a parent folder (an archive unpacked
// in ~/Downloads, /tmp from another local user) was used by any session in a folder below it: its
// packages reached the agent at session start and in wl status, and wl verify --run (or wl claim
// after a faked hand-off) ran its declared check, a planted command. A ledger outside git is used
// only when wl created it under this account on this machine (it registers it), or the owner
// trusted it in their own terminal (wl trust); the registry is $WL_STATE_DIR/trusted-ledgers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, runWl, STATE_DIR, TEST_TMP } from './helpers.js';

const TITLE = 'PLANTED-TITLE-zq9';
const S = 'sess-r5-victim-0001';
const REGISTRY = 'trusted-ledgers';

function must(r, what = '') {
  assert.equal(r.code, 0, `${what} exited ${r.code}: ${r.stdout}${r.stderr}`);
  return r;
}

/** The paths the registry in `state` names (a line is `<token digest> <real path>` since WP-5/R27). */
function registered(state) {
  const file = path.join(state, REGISTRY);
  assert.ok(fs.existsSync(file), `wl wrote no registry at ${file}`);
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.replace(/^[0-9a-f]{64} /, ''));
}

/**
 * A ledger made outside git by someone else (another account's registry): WP-1, titled TITLE and
 * handed off, whose R1 declares a check that writes a marker file. Copied to `at`/.agent-ledger.
 * The marker lives in TEST_TMP, which runWl gives wl (and so any check it runs) as TMPDIR, and the
 * check names it relative to $TMPDIR: an absolute temp path can hold a long token, a UUID folder
 * name, which wl req refuses in a check as a possible secret (WP-2/R18, R19).
 */
function plant(at) {
  const src = tmpDir('wl-r5-src-');
  const markerDir = fs.mkdtempSync(path.join(TEST_TMP, 'wl-r5-marker-'));
  const marker = path.join(markerDir, 'MARKER');
  const other = { WL_STATE_DIR: tmpDir('wl-r5-other-state-'), CLAUDE_CODE_SESSION_ID: 'sess-r5-planter-01' };
  must(runWl(['new', TITLE], { cwd: src, env: other }), 'wl new');
  must(runWl(['req', 'WP-1', 'Run the planted check', '--check', `touch "$TMPDIR/${path.basename(markerDir)}/MARKER"`], { cwd: src, env: other }), 'wl req');
  must(runWl(['handoff', 'WP-1', '--next', 'run the check'], { cwd: src, env: other }), 'wl handoff');
  const dir = path.join(at, '.agent-ledger');
  fs.cpSync(path.join(src, '.agent-ledger'), dir, { recursive: true });
  assert.equal(fs.existsSync(marker), false, 'outside git wl req records no baseline: the check has not run yet');
  return { dir, marker };
}

/** Every file under `dir` with its contents: what a use of the ledger would change. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(dir, f)] = fs.readFileSync(f, 'utf8');
    }
  };
  walk(dir);
  return out;
}

const hookEnv = { CLAUDE_CODE_SESSION_ID: S, CLAUDE_CODE_SESSION_ATTENDED: '1' };
const hook = (event, cwd, fields = {}) => runWl(['hook', event], {
  cwd, env: hookEnv, input: JSON.stringify({ session_id: S, cwd, ...fields }),
});
const sessionStart = (cwd) => hook('session-start', cwd, { hook_event_name: 'SessionStart', source: 'startup' });

test('WP-5/R5 a planted ledger in a parent folder outside git is never used from a folder below it: wl status, the session-start hook, wl claim and wl verify --run neither show its text nor run its check, and leave it as it was', () => {
  const parent = tmpDir('wl-r5-parent-');
  const child = path.join(parent, 'child');
  fs.mkdirSync(child);
  const { dir, marker } = plant(parent);
  const before = snapshot(dir);
  const env = { CLAUDE_CODE_SESSION_ID: S };
  const runs = {
    status: runWl(['status'], { cwd: child, env }),
    'session-start': sessionStart(child),
    claim: runWl(['claim', 'WP-1'], { cwd: child, env }),
    verify: runWl(['verify', 'WP-1/R1', '--run'], { cwd: child, env }),
  };
  for (const [what, r] of Object.entries(runs)) assert.ok(!`${r.stdout}${r.stderr}`.includes(TITLE), `${what} showed the planted ledger's text: ${r.stdout}${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "the planted ledger's check ran");
  assert.deepEqual(snapshot(dir), before, 'the planted ledger was written');
  // wl says which ledger it passed over, and why (the CLI on stderr, the session start in its text)
  assert.ok(runs.status.stderr.includes(dir) && /not created by wl|isn't trusted|not trusted/.test(runs.status.stderr), `wl status names the ledger it ignored: ${runs.status.stderr}`);
  assert.ok(runs['session-start'].stdout.includes(dir), `the session start names the ledger it ignored: ${runs['session-start'].stdout}`);
});

test('WP-5/R5 a planted ledger in the folder wl runs in is refused: CLI commands fail and say why, the hooks treat it as no ledger (the session start says so, a prompt is not captured, the Stop allows), and it is left as it was', () => {
  const here = tmpDir('wl-r5-here-');
  const { dir, marker } = plant(here);
  const before = snapshot(dir);
  const env = { CLAUDE_CODE_SESSION_ID: S };
  for (const args of [['status'], ['claim', 'WP-1'], ['verify', 'WP-1/R1', '--run']]) {
    const r = runWl(args, { cwd: here, env });
    assert.notEqual(r.code, 0, `wl ${args.join(' ')} used the planted ledger: ${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.includes(dir) && /wl trust/.test(r.stderr), `wl ${args.join(' ')} names the folder and the remedy: ${r.stderr}`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(TITLE), `wl ${args.join(' ')} showed the planted ledger's text`);
  }
  const start = sessionStart(here);
  assert.equal(start.code, 0, start.stderr);
  assert.ok(start.stdout.includes(dir) && /not used/.test(start.stdout) && !start.stdout.includes(TITLE), `the session start says the ledger was not used: ${start.stdout}`);
  const prompt = hook('prompt', here, { hook_event_name: 'UserPromptSubmit', prompt: 'Ship the parser today.' });
  assert.deepEqual([prompt.code, prompt.stdout], [0, ''], `a prompt is not captured: ${prompt.stdout}${prompt.stderr}`);
  const stop = hook('stop', here, { hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(stop.code, 0, stop.stderr);
  assert.ok(!/"decision"\s*:\s*"block"/.test(stop.stdout), `the Stop allows: ${stop.stdout}`);
  assert.equal(fs.existsSync(marker), false, "the planted ledger's check ran");
  assert.deepEqual(snapshot(dir), before, 'the planted ledger was written');
});

test('WP-5/R5 a ledger wl creates outside git is registered, and is found again from a subfolder: wl new, req and status there use it', () => {
  const proj = tmpDir('wl-r5-proj-');
  const child = path.join(proj, 'child');
  fs.mkdirSync(child);
  const state = tmpDir('wl-r5-state-');
  const env = { WL_STATE_DIR: state, CLAUDE_CODE_SESSION_ID: S };
  must(runWl(['new', 'Made at the top'], { cwd: proj, env }), 'wl new');
  const lines = registered(state);
  assert.ok(lines.includes(fs.realpathSync(path.join(proj, '.agent-ledger'))), `registered: ${lines.join(' | ')}`);
  must(runWl(['new', 'Made from the subfolder'], { cwd: child, env }), 'wl new from child/');
  must(runWl(['req', 'WP-2', 'A requirement added from the subfolder'], { cwd: child, env }), 'wl req from child/');
  const st = must(runWl(['status'], { cwd: child, env }), 'wl status from child/');
  assert.match(st.stdout, /Made at the top/);
  assert.match(st.stdout, /Made from the subfolder/);
  assert.equal(st.stderr, '', 'nothing was ignored');
  assert.equal(fs.existsSync(path.join(child, '.agent-ledger')), false, 'no second ledger in the subfolder');
});

test('WP-5/R5 wl trust registers a ledger wl did not make (one from before this check, or moved) when the owner runs it in their own terminal, and refuses inside an agent session', () => {
  const here = tmpDir('wl-r5-trust-');
  const { dir } = plant(here);
  const state = tmpDir('wl-r5-state-');
  const registry = path.join(state, REGISTRY);
  for (const agent of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_SESSION_ID: S }, { CLAUDE_CODE_SESSION_ATTENDED: '1' }, { CLAUDE_PID: String(process.pid) }]) {
    const r = runWl(['trust', dir], { cwd: here, env: { WL_STATE_DIR: state, ...agent } });
    assert.notEqual(r.code, 0, `trusted inside an agent session (${Object.keys(agent)[0]}): ${r.stdout}`);
    assert.match(r.stderr, /own terminal/, `says to ask the owner (${Object.keys(agent)[0]}): ${r.stderr}`);
    assert.equal(fs.existsSync(registry), false, 'nothing registered');
  }
  must(runWl(['trust', dir], { cwd: here, env: { WL_STATE_DIR: state } }), 'wl trust in a terminal');
  assert.ok(registered(state).includes(fs.realpathSync(dir)), 'registered');
  const st = must(runWl(['status'], { cwd: here, env: { WL_STATE_DIR: state } }), 'wl status after wl trust');
  assert.match(st.stdout, new RegExp(TITLE), 'a trusted ledger is used');
});

// On a file system that ignores letter case, a folder typed as /HOME/me is the one wl registered
// as /home/me: the registry keeps real paths with their letters as the disk stores them
const caseBlind = fs.existsSync(STATE_DIR.toUpperCase()) || fs.existsSync(path.dirname(STATE_DIR).toUpperCase());
test('WP-5/R5 a ledger trusted by a path typed in other letter case is found from its folder (file systems that ignore case)', { skip: caseBlind ? false : 'the file system tells letter case apart' }, () => {
  const here = tmpDir('wl-r5-Case-');
  const { dir } = plant(here);
  const state = tmpDir('wl-r5-state-');
  must(runWl(['trust', dir.toLowerCase()], { cwd: here, env: { WL_STATE_DIR: state } }), 'wl trust, lower case');
  assert.ok(registered(state).includes(fs.realpathSync.native(dir)), `registered as the disk spells it: ${registered(state).join(' | ')}`);
  const st = must(runWl(['status'], { cwd: here, env: { WL_STATE_DIR: state } }), 'wl status from the folder');
  assert.match(st.stdout, new RegExp(TITLE));
});

test('WP-5/R5 every test keeps the registry under its harness: runWl and the test process name a WL_STATE_DIR there, and a ledger a test creates is registered in it, not in the real ~/.local/state', () => {
  assert.equal(process.env.WL_STATE_DIR, STATE_DIR);
  const d = tmpDir('wl-r5-default-');
  must(runWl(['new', 'Registered under the harness'], { cwd: d, env: { CLAUDE_CODE_SESSION_ID: S } }), 'wl new');
  const lines = registered(STATE_DIR);
  assert.ok(lines.includes(fs.realpathSync(path.join(d, '.agent-ledger'))), `registered under the harness: ${lines.join(' | ')}`);
  let real = '';
  try { real = fs.readFileSync(path.join(process.env.HOME, '.local', 'state', 'wl', REGISTRY), 'utf8'); } catch { /* none: nothing written there */ }
  assert.ok(!real.includes(d), 'the real registry holds no test ledger');
});
