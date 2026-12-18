// Tests for WP-4/R9 (docs/research/filtered-2026-11-b.md, do-now item 3; audit gap 1: WP-2/R1's
// evidence shows the link to the rules, not that they loaded): an InstructionsLoaded hook records
// which instruction files loaded, per session, in the ledger's metrics.jsonl. Log only: it prints
// nothing, never reads, locks or writes the ledger, and fails quietly. It is wired wherever the
// other hooks are. wl status adds one line when the current session has no record that
// rules/engineering.md (or the file a CLAUDE.md or AGENTS.md link points to) loaded.
// What the hooks reference says (code.claude.com/docs/en/hooks, read 30 Nov 2026): the event fires
// for each CLAUDE.md or .claude/rules/*.md file loaded into context (at session start, lazily later,
// again after a compaction) and for each file one imports, with file_path, memory_type and
// load_reason; it can't block, and the host discards its output. Since v2.1.346 it also fires when
// Claude reads an AGENTS.md directly (read 17 Dec 2026). Each test failed on the code before the change,
// except the AGENTS.md one, which pins what rulesNotLoaded already did.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, git, gitRepo, hostTranscript, readJson, runWl, tmpDir, onShortBudget } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';

const S1 = 'a9a9a9a9-1111-4aaa-8aaa-000000000109';
const S2 = 'b9b9b9b9-2222-4bbb-8bbb-000000000109';
const PID = '998109';
const NOTE = /^Rules: no record that rules\/engineering\.md loaded in this session\b/m;
const ANY_NOTE = /^Rules:/m;

/**
 * A project like agent-ledger (rules/engineering.md, with CLAUDE.md and AGENTS.md linked to it; none of
 * it when `rules` is false), a HOME of its own, and helpers for the hooks and the CLI.
 */
function project({ rules = true } = {}) {
  const repo = gitRepo('wl-r9-');
  if (rules) {
    fs.mkdirSync(path.join(repo, 'rules'));
    fs.writeFileSync(path.join(repo, 'rules', 'engineering.md'), '# Engineering rules\n');
    fs.symlinkSync(path.join('rules', 'engineering.md'), path.join(repo, 'CLAUDE.md'));
    fs.symlinkSync(path.join('rules', 'engineering.md'), path.join(repo, 'AGENTS.md'));
  }
  const home = tmpDir('wl-r9-home-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: PID, HOME: home };
  const hook = (event, obj, { session = S1, extra = {} } = {}) => runWl(['hook', event], {
    cwd: repo,
    env: { ...env, ...extra },
    input: typeof obj === 'string' ? obj : JSON.stringify({ session_id: session, transcript_path: hostTranscript(repo, session), cwd: repo, ...obj }),
  });
  /** What Claude Code sends when it loads an instruction file into `session`. */
  const loaded = (file, { session = S1, reason = 'session_start', extra = {}, ...fields } = {}) => hook('instructions', {
    hook_event_name: 'InstructionsLoaded', file_path: file, memory_type: 'Project', load_reason: reason, ...fields,
  }, { session, extra });
  const start = (session = S1) => hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, { session });
  /** The CLI as a session's agent runs it; `session` null is a terminal outside Claude Code. */
  const wl = (args, session = S1) => runWl(args, { cwd: repo, env: { ...env, ...(session ? { CLAUDE_CODE_SESSION_ID: session } : { CLAUDE_PID: '' }) } });
  const records = () => readMetrics(p).filter((m) => m.event === 'instructions');
  return { repo, home, p, hook, loaded, start, wl, records };
}

test('R9 hook: each instruction file Claude Code loads is appended to metrics.jsonl with its session, path, load reason and time; it prints nothing and never writes the ledger', () => {
  const h = project();
  assert.equal(h.start().code, 0);
  const ledger = fs.readFileSync(h.p.file);
  const t0 = Date.now();
  const claudeMd = path.join(h.repo, 'CLAUDE.md');
  const rulesMd = path.join(h.repo, 'rules', 'engineering.md');
  const r = h.loaded(claudeMd);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
  const r2 = h.loaded(rulesMd, { session: S2, reason: 'include', parent_file_path: claudeMd });
  assert.deepEqual([r2.code, r2.stdout, r2.stderr], [0, '', '']);
  const got = h.records();
  assert.equal(got.length, 2, JSON.stringify(got));
  const fields = (m) => ({ session: m.session, file_path: m.file_path, load_reason: m.load_reason });
  assert.deepEqual(got.map(fields), [
    { session: S1, file_path: claudeMd, load_reason: 'session_start' },
    { session: S2, file_path: rulesMd, load_reason: 'include' },
  ]);
  for (const m of got) {
    const at = Date.parse(m.at);
    assert.ok(Number.isFinite(at) && at >= t0 - 1000 && at <= Date.now() + 1000, `at: ${m.at}`);
  }
  // log only: the ledger is byte for byte what the session start left
  assert.deepEqual(fs.readFileSync(h.p.file), ledger);
  // its timing shows with the other hooks' (it has to stay as fast as they are)
  assert.match(h.wl(['stats']).stdout, /instructions p50 \d+ p95 \d+ \(n=2\)/);
});

test('R9 hook: it never takes the ledger lock, and input it can\'t use is only logged: no output, exit 0', () => {
  const h = project();
  assert.equal(h.start().code, 0);
  // another writer holds the ledger (a live process: this one), as a slow Stop or wl verify would
  const token = crypto.randomUUID();
  fs.mkdirSync(h.p.lock);
  fs.writeFileSync(path.join(h.p.lock, `owner.${token}`), JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
  const held = onShortBudget((extra) => h.hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Add a CSV export.' }, { extra }), 3000);
  assert.match(held.stdout, /Ledger capture failed: [^"]*lock/, 'the lock holds a hook that writes the ledger');
  // with the full budget: a hook that waited for the lock would give up after 5 s, and record nothing
  const claudeMd = path.join(h.repo, 'CLAUDE.md');
  const r = h.loaded(claudeMd);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
  assert.deepEqual(h.records().map((m) => m.file_path), [claudeMd], 'recorded while the ledger was held');
  fs.rmSync(h.p.lock, { recursive: true, force: true });
  // input it can't use: logged to errors.log, and nothing printed (where the other hooks say "Ledger capture failed")
  for (const bad of ['not json', '', JSON.stringify({ session_id: S1, cwd: h.repo, hook_event_name: 'InstructionsLoaded', load_reason: 'session_start' })]) {
    const x = h.hook('instructions', bad);
    assert.deepEqual([x.code, x.stdout, x.stderr], [0, '', ''], `input: ${bad}`);
  }
  assert.match(h.hook('prompt', 'not json').stdout, /Ledger capture failed/, 'the other hooks do say so');
  assert.deepEqual(h.records().filter((m) => m.file_path).map((m) => m.file_path), [claudeMd]);
  assert.equal((fs.readFileSync(h.p.errors, 'utf8').match(/\[hook instructions\]/g) ?? []).length, 3);
  // an unattended session (claude -p) records nothing
  const before = readMetrics(h.p).length;
  const input = JSON.stringify({ session_id: S1, cwd: h.repo, hook_event_name: 'InstructionsLoaded', file_path: claudeMd, load_reason: 'session_start' });
  const un = runWl(['hook', 'instructions'], { cwd: h.repo, env: { WL_CMD: 'wl', HOME: h.home }, input });
  assert.deepEqual([un.code, un.stdout], [0, '']);
  assert.equal(readMetrics(h.p).length, before);
});

test('R9 wiring: InstructionsLoaded runs wl hook instructions wherever the other hooks are wired', () => {
  // this repository's settings, and the plugin's (user scope)
  assert.deepEqual(readJson(path.join(ROOT, 'tests', 'fixtures', 'project-settings.json')).hooks.InstructionsLoaded,
    [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/bin/wl hook instructions', timeout: 10 }] }]);
  assert.deepEqual(readJson(path.join(ROOT, 'plugin', 'hooks', 'hooks.json')).hooks.InstructionsLoaded,
    [{ hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/bin/wl" hook instructions', timeout: 10 }] }]);
  // another project: install.sh --project merges it with the others, once, and --uninstall takes it out
  const home = tmpDir('wl-r9-home-');
  const proj = gitRepo('wl-r9-proj-');
  const install = (...args) => spawnSync('bash', [path.join(ROOT, 'install.sh'), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, WL_INSTALL_SKIP_CLAUDE: '1' },
  });
  let r = install('--project', proj);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const file = path.join(proj, '.claude', 'settings.local.json');
  const want = [{ hooks: [{ type: 'command', command: `"${path.join(ROOT, 'bin', 'wl')}" hook instructions`, timeout: 10 }] }];
  assert.deepEqual(readJson(file).hooks.InstructionsLoaded, want);
  assert.deepEqual(Object.keys(readJson(file).hooks).sort(), ['ConfigChange', 'InstructionsLoaded', 'PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStop', 'UserPromptSubmit']); // nine: WP-8/R2 added SubagentStop, PreToolUse and StopFailure (tests/review30-new-hooks.test.js pins their entries)
  r = install('--project', proj);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readJson(file).hooks.InstructionsLoaded, want, 'idempotent');
  r = install('--uninstall', '--project', proj);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readJson(file).hooks, undefined, 'every wl hook removed, this one too');
  // wl help names it
  assert.match(runWl(['help'], { cwd: proj, env: { WL_CMD: 'wl' } }).stdout, /wl hook [^\n]*\binstructions\b/);
});

test('R9 status: one line when this session has no record that rules/engineering.md loaded; none once it has; per session', () => {
  const h = project();
  assert.equal(h.start(S1).code, 0);
  assert.equal(h.start(S2).code, 0);
  let st = h.wl(['status']);
  assert.equal(st.code, 0, st.stderr);
  assert.match(st.stdout, NOTE);
  assert.equal(st.stdout.split('\n').filter((l) => ANY_NOTE.test(l)).length, 1, 'one line');
  // another instruction file is not the rules
  assert.equal(h.loaded(path.join(h.repo, 'docs', 'CLAUDE.md'), { reason: 'nested_traversal', trigger_file_path: path.join(h.repo, 'docs', 'a.md') }).code, 0);
  assert.match(h.wl(['status']).stdout, NOTE);
  // the rules, loaded as CLAUDE.md (a link to them, which the host reports as a CLAUDE.md load): the line goes, for this session only
  assert.equal(h.loaded(path.join(h.repo, 'CLAUDE.md')).code, 0);
  st = h.wl(['status']);
  assert.equal(st.code, 0, st.stderr);
  assert.doesNotMatch(st.stdout, ANY_NOTE);
  assert.match(h.wl(['status'], S2).stdout, NOTE);
  // the copy at the root of another of this repository's checkouts counts too (a subagent in its own
  // worktree runs wl under its parent session's id); a directory that isn't one of them doesn't (WP-4/R12)
  const rulesIn = (dir) => {
    fs.mkdirSync(path.join(dir, 'rules'));
    fs.writeFileSync(path.join(dir, 'rules', 'engineering.md'), '# Engineering rules\n');
    fs.symlinkSync(path.join('rules', 'engineering.md'), path.join(dir, 'CLAUDE.md'));
  };
  const other = tmpDir('wl-r9-checkout-');
  rulesIn(other);
  assert.equal(h.loaded(path.join(other, 'CLAUDE.md'), { session: S2 }).code, 0);
  assert.match(h.wl(['status'], S2).stdout, NOTE);
  const wt = path.join(tmpDir('wl-r9-worktree-'), 'side');
  git(h.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
  rulesIn(wt);
  assert.equal(h.loaded(path.join(wt, 'CLAUDE.md'), { session: S2 }).code, 0);
  assert.doesNotMatch(h.wl(['status'], S2).stdout, ANY_NOTE);
  // nothing to say outside a session the hooks saw: a terminal outside Claude Code (its commands record a
  // "manual" session, which no hook ever saw), a session the ledger doesn't know
  assert.equal(h.wl(['add', 'From the terminal: also export to JSON.'], null).code, 0);
  assert.doesNotMatch(h.wl(['status'], null).stdout, ANY_NOTE);
  assert.doesNotMatch(h.wl(['status'], 'c9c9c9c9-3333-4ccc-8ccc-000000000109').stdout, ANY_NOTE);
});

test('R9 status: the file a CLAUDE.md or AGENTS.md link points to (in the project, or ~/.claude/CLAUDE.md) counts as the rules; with no such file there is nothing to say', () => {
  // no rules/engineering.md and no links: no line, though nothing loaded
  const plain = project({ rules: false });
  assert.equal(plain.start().code, 0);
  assert.doesNotMatch(plain.wl(['status']).stdout, ANY_NOTE);
  // the user's ~/.claude/CLAUDE.md links to the rules elsewhere (what install.sh --user makes)
  const shared = path.join(plain.home, 'agent-ledger', 'rules');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'engineering.md'), '# Engineering rules\n');
  fs.mkdirSync(path.join(plain.home, '.claude'));
  fs.symlinkSync(path.join(shared, 'engineering.md'), path.join(plain.home, '.claude', 'CLAUDE.md'));
  assert.match(plain.wl(['status']).stdout, /^Rules: no record that ~\/agent-ledger\/rules\/engineering\.md loaded in this session\b/m);
  assert.equal(plain.loaded(path.join(plain.home, '.claude', 'CLAUDE.md'), { memory_type: 'User' }).code, 0);
  assert.doesNotMatch(plain.wl(['status']).stdout, ANY_NOTE);
  // a project whose AGENTS.md links to its own instructions, imported by a CLAUDE.md of its own
  const own = project({ rules: false });
  fs.mkdirSync(path.join(own.repo, 'docs'));
  fs.writeFileSync(path.join(own.repo, 'docs', 'agents.md'), '# How we work\n');
  fs.symlinkSync(path.join('docs', 'agents.md'), path.join(own.repo, 'AGENTS.md'));
  fs.writeFileSync(path.join(own.repo, 'CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(own.start().code, 0);
  assert.equal(own.loaded(path.join(own.repo, 'CLAUDE.md')).code, 0);
  assert.match(own.wl(['status']).stdout, /^Rules: no record that docs\/agents\.md loaded in this session\b/m);
  assert.equal(own.loaded(path.join(own.repo, 'AGENTS.md'), { reason: 'include', parent_file_path: path.join(own.repo, 'CLAUDE.md') }).code, 0);
  assert.doesNotMatch(own.wl(['status']).stdout, ANY_NOTE);
});

test('R9 status: an AGENTS.md that Claude reads directly (v2.1.346+ fires InstructionsLoaded for it) counts when it links to the rules', () => {
  const h = project();
  assert.equal(h.start().code, 0);
  assert.match(h.wl(['status']).stdout, NOTE);
  // the only record is the AGENTS.md read itself, no CLAUDE.md load
  assert.equal(h.loaded(path.join(h.repo, 'AGENTS.md')).code, 0);
  assert.doesNotMatch(h.wl(['status']).stdout, ANY_NOTE);
  // an AGENTS.md of its own (no link to the rules) is not the rules
  const own = project({ rules: false });
  fs.mkdirSync(path.join(own.repo, 'rules'));
  fs.writeFileSync(path.join(own.repo, 'rules', 'engineering.md'), '# Engineering rules\n');
  fs.writeFileSync(path.join(own.repo, 'AGENTS.md'), '# How we work\n');
  assert.equal(own.start().code, 0);
  assert.equal(own.loaded(path.join(own.repo, 'AGENTS.md')).code, 0);
  assert.match(own.wl(['status']).stdout, NOTE);
});
