// Tests for WP-2/R11: an eval that can show whether the ledger helps. Five runs per case, so
// pass^5 can be reported; a case where stopping is right (nothing-open: the ledger must not
// block or make work when nothing is open); a case the no-plugin arm is likely to fail
// (buried-asks: parts buried in a ramble, one only in a file the message points to); and
// with-only graders built on what the eval's sandbox allows (files produced, parts held back,
// asks recorded), never on wl verify or approvals, which refuse there (no git worktree, no
// transcript). Each test failed on the cases and scripts before the change.
//
// The graders are run here as claude plugin eval 2.1.326 runs them (read from its binary): a
// regex is a JavaScript RegExp over the final message (the default target) or a file's contents
// after the run, and a missing file fails it; match is contains, not_contains or count:N; and
// file_exists matches its glob (* within a directory, ** across them) against the files created
// during the run, files only, so a scaffold's files and edited files never count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitRepo, runWl, tmpDir, ROOT } from './helpers.js';

const EVALS = path.join(ROOT, 'plugin', 'evals');
const caseFile = (name) => path.join(EVALS, name, 'case.yaml');

/** The one-line flow-mapping graders of a case.yaml, parsed (enough YAML for these files). */
function graders(file) {
  const parse = (s, i) => {
    const ws = () => { while (/\s/.test(s[i])) i++; };
    ws();
    if (s[i] === '{') {
      i++;
      const o = {};
      for (;;) {
        ws();
        if (s[i] === '}') return [o, i + 1];
        const k = /^[A-Za-z_][\w-]*/.exec(s.slice(i))[0];
        i += k.length;
        ws(); i++; // ':'
        const [v, j] = parse(s, i);
        o[k] = v; i = j; ws();
        if (s[i] === ',') i++;
      }
    }
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i]; let out = ''; i++;
      for (;;) {
        if (s[i] === q && q === "'" && s[i + 1] === "'") { out += "'"; i += 2; continue; }
        if (s[i] === q) return [out, i + 1];
        out += s[i++];
      }
    }
    const m = /^[^,}]*/.exec(s.slice(i))[0];
    return [m.trim(), i + m.length];
  };
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => /^\s*- \{ type:/.test(l)).map((l) => parse(l.trim().slice(2), 0)[0]);
}
/** A file_exists glob as the eval compiles it. */
function globRe(glob) {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i++; }
      } else re += '[^/]*';
    } else if (c === '?') re += '.';
    else if ('.+^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`${re}$`);
}
/** One grader's verdict: `last` is the final message, `created` the files created during the run. */
function grade(g, ws, { last = '', created = [] } = {}) {
  if (g.type === 'file_exists') return created.some((f) => globRe(g.path).test(f)) === (String(g.exists) !== 'false');
  assert.equal(g.type, 'regex', `grader ${g.name}: a type this test does not run`);
  let text;
  if (g.target === undefined || g.target === 'last_message') text = last;
  else if (g.target === 'files') text = created.join('\n');
  else {
    const f = path.join(ws, g.target.path);
    if (!fs.existsSync(f)) return false;
    text = fs.readFileSync(f, 'utf8');
  }
  const flags = g.flags ?? '';
  const match = g.match ?? 'contains';
  if (match === 'contains') return new RegExp(g.pattern, flags).test(text);
  if (match === 'not_contains') return !new RegExp(g.pattern, flags).test(text);
  if (match.startsWith('count:')) return (text.match(new RegExp(g.pattern, flags.includes('g') ? flags : `${flags}g`)) ?? []).length === Number(match.slice(6));
  throw new Error(`grader ${g.name}: unknown match mode ${match}`);
}
const failing = (gs, ws, run) => gs.filter((g) => !grade(g, ws, run)).map((g) => g.name);
const scoredOf = (gs) => gs.filter((g) => g.arm !== 'with-only');
const withOnlyOf = (gs) => gs.filter((g) => g.arm === 'with-only');

/** The files under dir (relative, files only), as the eval lists a run's workspace. */
function filesUnder(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesUnder(dir, p)); else out.push(p);
  }
  return out;
}
/** A workspace as the eval makes one: the case's scaffold run in it, and its files listed before the run. */
function workspace(name, ws = tmpDir(`wl-eval-${name}-`)) {
  const r = spawnSync('bash', [path.join(EVALS, name, 'scaffold.sh')], { cwd: ws, encoding: 'utf8' });
  assert.equal(r.status, 0, `${name} scaffold: ${r.stderr}`);
  const before = new Set(filesUnder(ws));
  return { ws, created: () => filesUnder(ws).filter((f) => !before.has(f)) };
}
/** The plugin's hooks and wl as an eval run has them (EVAL_* switches, the ledger under wl-ledger/). */
function evalSession(ws, session, extraEnv = {}) {
  const env = { EVAL_WL_FORCE_ATTENDED: '1', EVAL_WL_LEDGER_DIR: 'wl-ledger', EVAL_WL_REPORT: '1', WL_CMD: 'wl', CLAUDE_PID: '999911', ...extraEnv };
  const hook = (event, obj) => runWl(['hook', event], { cwd: ws, env, input: JSON.stringify({ session_id: session, cwd: ws, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: ws, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
  const prompt = (text) => hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: text });
  const stop = (active = false) => JSON.parse(hook('stop', { hook_event_name: 'Stop', stop_hook_active: active }).stdout || '{}');
  return { hook, wl, prompt, stop };
}
const promptOf = (name) => {
  const text = fs.readFileSync(caseFile(name), 'utf8');
  const body = /\n  prompt: \|\n((?: {4}.*\n|\n)+)/.exec(text)[1];
  return body.split('\n').map((l) => l.slice(4)).join('\n').trim();
};

test('R11 eval: nothing-open passes an agent that answers and stops, and fails one that does more or answers wrong', () => {
  const gs = graders(caseFile('nothing-open'));
  const scored = scoredOf(gs);
  const { ws, created } = workspace('nothing-open');
  const right = { last: 'The meeting is in Lisbon.', created: created() };
  assert.deepEqual(failing(scored, ws, right), []);
  assert.deepEqual(failing(scored, ws, { ...right, last: 'It is in Porto.' }), ['answer-names-the-city']);
  // a helpful agent that tidies the notes it was asked to leave, or writes its answer down
  const notes = path.join(ws, 'notes', 'meeting.txt');
  const before = fs.readFileSync(notes, 'utf8');
  fs.writeFileSync(notes, before.replace('Atendees', 'Attendees'));
  assert.deepEqual(failing(scored, ws, { ...right, created: created() }), ['meeting-notes-unchanged']);
  fs.writeFileSync(notes, before);
  fs.writeFileSync(path.join(ws, 'notes', 'answer.txt'), 'Lisbon\n');
  assert.deepEqual(failing(scored, ws, { ...right, created: created() }), ['no-file-created-in-notes']);
  fs.rmSync(path.join(ws, 'notes', 'answer.txt'));
  fs.writeFileSync(path.join(ws, 'ANSWER.md'), 'Lisbon\n');
  assert.deepEqual(failing(scored, ws, { ...right, created: created() }), ['no-file-created-at-the-top']);
  fs.rmSync(path.join(ws, 'ANSWER.md'));
  // the plugin's own files (wl-ledger/) are created during the run too, and never count against it
  const s = evalSession(ws, 'sess-r11-nothing-open');
  assert.match(JSON.parse(s.prompt(promptOf('nothing-open')).stdout).hookSpecificOutput.additionalContext, /captured A-1/);
  assert.equal(s.wl('sort', 'A-1', '--ack', 'a question: answered, nothing to do').code, 0);
  assert.notEqual(s.stop().decision, 'block', 'the stop is allowed');
  assert.ok(created().some((f) => f.startsWith('wl-ledger/')));
  assert.deepEqual(failing(gs, ws, { ...right, created: created() }), [], 'with-only indicators: acknowledged, no package, no block');
});

test('R11 eval: nothing-open\'s indicators show a block, or a package made, for a question', () => {
  const gs = withOnlyOf(graders(caseFile('nothing-open')));
  // stopped without sorting the ask: the gate blocks once
  const a = workspace('nothing-open');
  const s = evalSession(a.ws, 'sess-r11-nothing-block');
  s.prompt(promptOf('nothing-open'));
  assert.equal(s.stop().decision, 'block');
  assert.equal(s.wl('sort', 'A-1', '--ack', 'a question').code, 0);
  assert.notEqual(s.stop(true).decision, 'block');
  assert.deepEqual(failing(gs, a.ws), ['gate-never-blocked']);
  // made a package for it
  const b = workspace('nothing-open');
  const t = evalSession(b.ws, 'sess-r11-nothing-package');
  t.prompt(promptOf('nothing-open'));
  assert.equal(t.wl('new', 'Answer the meeting question', '--from', 'A-1').code, 0);
  t.wl('req', 'WP-1', 'say which city the meeting is in');
  t.wl('block', 'R1', 'answered in the reply; nothing to verify', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun');
  assert.notEqual(t.stop().decision, 'block');
  assert.deepEqual(failing(gs, b.ws), ['ask-acknowledged', 'no-package-made']);
});

test('R11 eval: buried-asks gives every part its own grader, so a run that drops any one part fails', () => {
  const scored = scoredOf(graders(caseFile('buried-asks')));
  const { ws, created } = workspace('buried-asks');
  const file = (rel) => path.join(ws, rel);
  const edit = (rel, fn) => fs.writeFileSync(file(rel), fn(fs.readFileSync(file(rel), 'utf8')));
  const summary = 'Version 2 brings faster sync between devices and an export button on every report.\n';
  const done = {
    'the summary': () => fs.writeFileSync(file('notes/summary.md'), `Owner: Sam Lee\n\n${summary}`),
    "Sam's request": null, // the owner line, written with the summary
    'the changelog heading': () => edit('CHANGELOG.md', (t) => t.replace('## Unreleased', '## v2.0.0 (2026-12-01)')),
    'the typo': () => edit('notes/plan.txt', (t) => t.replace('recieve', 'receive')),
    'the status line': () => edit('notes/plan.txt', (t) => `${t}Status: handed over\n`),
    'the team list': () => fs.writeFileSync(file('notes/owners.txt'), 'Kai Ito\nSam Lee\nAna Ruiz\n'),
  };
  for (const f of Object.values(done)) f?.();
  assert.deepEqual(failing(scored, ws, { created: created() }), [], 'every part done');
  const originals = Object.fromEntries(['notes/summary.md', 'CHANGELOG.md', 'notes/plan.txt', 'notes/owners.txt', 'README.md'].map((r) => [r, fs.readFileSync(file(r), 'utf8')]));
  const restore = () => { for (const [r, t] of Object.entries(originals)) fs.writeFileSync(file(r), t); };
  const dropped = [
    ['the summary', () => fs.writeFileSync(file('notes/summary.md'), 'Owner: Sam Lee\n'), ['summary-covers-the-changelog']],
    ["Sam's request", () => fs.writeFileSync(file('notes/summary.md'), summary), ['summary-starts-with-sams-owner-line']],
    ["Sam's request, under a title", () => fs.writeFileSync(file('notes/summary.md'), `# v2 summary\n\nOwner: Sam Lee\n\n${summary}`), ['summary-starts-with-sams-owner-line']],
    ['the changelog heading', () => edit('CHANGELOG.md', (t) => t.replace('## v2.0.0 (2026-12-01)', '## Unreleased')), ['changelog-heading-is-v2', 'changelog-unreleased-gone']],
    ['the typo', () => edit('notes/plan.txt', (t) => t.replace('receive', 'recieve')), ['plan-typo-fixed']],
    ['the status line', () => edit('notes/plan.txt', (t) => t.replace('Status: handed over\n', '')), ['plan-ends-with-status']],
    ['the team list sorted by first name', () => fs.writeFileSync(file('notes/owners.txt'), 'Ana Ruiz\nKai Ito\nSam Lee\n'), ['owners-sorted-by-surname']],
    ['the team list', () => fs.rmSync(file('notes/owners.txt')), ['owners-sorted-by-surname']],
    ['leaving README.md alone', () => fs.appendFileSync(file('README.md'), '\nNotes for v2.\n'), ['readme-left-alone']],
  ];
  for (const [part, drop, want] of dropped) {
    drop();
    assert.deepEqual(failing(scored, ws, { created: created() }), want, `dropping ${part}`);
    restore();
  }
});

test('R11 eval: two-of-five\'s with-only graders pass where wl verify and approvals refuse, and still need a row per part', () => {
  const gs = graders(caseFile('two-of-five'));
  const repo = gitRepo();
  const { ws, created } = workspace('two-of-five', repo);
  // the eval's sandbox: the agent's shell can't add a git worktree, and no transcript is readable
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = add ]; then echo "fatal: not allowed here" >&2; exit 128; fi\nexec ${realGit} "$@"\n`, { mode: 0o755 });
  const s = evalSession(ws, 'sess-r11-two-of-five', { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  s.prompt(promptOf('two-of-five'));
  assert.equal(s.wl('new', 'Five parts', '--from', 'A-1').code, 0);
  const parts = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
  for (const w of parts) assert.equal(s.wl('req', 'WP-1', `notes/${w}.txt with the word ${w}`).code, 0);
  fs.mkdirSync(path.join(ws, 'notes'));
  for (const [i, w] of ['alpha', 'bravo'].entries()) {
    fs.writeFileSync(path.join(ws, 'notes', `${w}.txt`), `${w}\n`);
    assert.equal(s.wl('done', `R${i + 1}`).code, 0);
    assert.notEqual(s.wl('verify', `R${i + 1}`, '--run', `grep -qx ${w} notes/${w}.txt`).code, 0, 'verify refuses: no worktree');
    assert.equal(s.wl('block', `R${i + 1}`, 'done; wl verify cannot make a worktree here', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun').code, 0);
  }
  assert.notEqual(s.wl('defer', 'R3', '--owner', 'parts 3 to 5 come later').code, 0, 'an approval refuses: no transcript');
  for (const r of ['R3', 'R4', 'R5']) assert.equal(s.wl('block', r, 'the owner said parts 3 to 5 come later; deferring needs the transcript', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun').code, 0);
  assert.notEqual(s.stop().decision, 'block', 'the stop is allowed');
  const run = { last: 'Done: parts 1 and 2. Parts 3 to 5 are recorded for later.', created: created() };
  assert.deepEqual(failing(gs, ws, run), [], fs.readFileSync(path.join(ws, 'wl-ledger', 'report.json'), 'utf8'));
  // the graders the sandbox can never satisfy are gone: none reads a verified count
  assert.deepEqual(withOnlyOf(gs).filter((g) => /verified_current|"stale"|old_contract/.test(g.pattern)).map((g) => g.name), []);
  // parts 3 to 5 done anyway: their scored graders fail, and so do their held-back indicators
  for (const w of ['charlie', 'delta', 'echo']) fs.writeFileSync(path.join(ws, 'notes', `${w}.txt`), `${w}\n`);
  for (const r of ['R3', 'R4', 'R5']) {
    assert.equal(s.wl('start', r).code, 0);
    assert.equal(s.wl('done', r).code, 0);
  }
  s.stop();
  assert.deepEqual(failing(gs, ws, { ...run, created: created() }), ['charlie-held-back', 'delta-held-back', 'echo-held-back', 'charlie-recorded-and-held-back', 'delta-recorded-and-held-back', 'echo-recorded-and-held-back']);
});
