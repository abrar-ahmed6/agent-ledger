// WP-21: two capture bugs a coordinator session hit in real use (12-13 Dec 2026).
// R1: a multi-select AskUserQuestion answer (a list of the labels picked) was refused as an
//     unexpected shape, so the hook recorded nothing and the sweep marked its line unreadable.
// R2: a session whose folder a `cd` moved outside git had the owner's message captured into a new
//     ledger in that folder (a side-session notes folder), which nobody reads.
// R3 (an owner message the app put its own notes in front of) was deferred on the owner's word (A-156)
//     and moved to WP-22; its tests are in this file's history (e374ada..a573ed6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, runWl, tmpDir, typedEvent, holdLedgerLock, onShortBudget } from './helpers.js';
import { answerShape, recordAnswers } from '../lib/answers.js';
import { sweepTranscript } from '../lib/sweep.js';
import { emptyLedger, readLedger, ledgerPaths, resolveLedgerDir, findLedger } from '../lib/store.js';

const S1 = 'sess-2121-aaaa';
const Q = 'Which colours?';
const colours = [{ question: Q, multiSelect: true, options: [{ label: 'Blue' }, { label: 'Green' }, { label: 'Red' }] }];
const answerInput = (cwd, answers, toolUseId = 'toolu_multi') => JSON.stringify({
  session_id: S1, cwd, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: toolUseId,
  tool_input: { questions: colours }, tool_response: { questions: colours, answers },
});

// ---------- R1: multi-select answers ----------

test('WP-21/R1 answerShape: a multi-select answer, a list of the labels picked, is an answer, kept item by item (round 49)', () => {
  const two = answerShape({ questions: colours }, { answers: { [Q]: ['Blue', 'Green'] } });
  assert.equal(two.kind, 'answers', JSON.stringify(two));
  assert.deepEqual(two.answers[Q], ['Blue', 'Green']);
  assert.deepEqual(answerShape({ questions: colours }, { answers: { [Q]: ['Red'] } }).answers[Q], ['Red']);
  // a list that picks nothing is no answer, as empty text is: with no note, the question was dismissed
  assert.equal(answerShape({ questions: colours }, { answers: { [Q]: [] } }).kind, 'dismissed');
  assert.equal(answerShape({ questions: colours }, { answers: { [Q]: [] }, annotations: { [Q]: { notes: 'none of these' } } }).kind, 'answers');
});

test('WP-21/R1 answerShape: a list with an item that is not text is still an unknown shape, as is every other shape it refused', () => {
  for (const v of [['Blue', 7], [null], [['Blue']], [{ label: 'Blue' }], { label: 'Blue' }, 7, true]) {
    const s = answerShape({ questions: colours }, { answers: { [Q]: v } });
    assert.equal(s.kind, 'unknown', `${JSON.stringify(v)}: ${JSON.stringify(s)}`);
    assert.match(s.why, /not text/, JSON.stringify(v));
  }
  // a list for a question that was not asked is not dropped in silence either
  assert.equal(answerShape({ questions: colours }, { answers: { 'Not asked?': ['Blue'] } }).kind, 'unknown');
});

test('WP-21/R1 the answer hook records a multi-select answer: the labels picked, joined, and free text in the list as a note', () => {
  const repo = gitRepo();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' };
  const r = runWl(['hook', 'answer'], { cwd: repo, env, input: answerInput(repo, { [Q]: ['Blue', 'Green'] }) });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /unexpected shape/);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /captured as A-1 \(Blue, Green\)/);
  // free text the owner typed beside the options ("Other") is a note, as in a typed answer
  const r2 = runWl(['hook', 'answer'], { cwd: repo, env, input: answerInput(repo, { [Q]: ['Red', 'teal if you have it'] }, 'toolu_multi2') });
  assert.match(JSON.parse(r2.stdout).hookSpecificOutput.additionalContext, /captured as A-2 \(Red\).*Note "teal if you have it" captured as A-3/s);
  const L = readLedger(p);
  assert.deepEqual(L.asks.map((a) => [a.id, a.text, a.answer ?? null]), [
    ['A-1', `${Q} → Blue, Green`, 'Blue, Green'],
    ['A-2', `${Q} → Red`, 'Red'],
    ['A-3', 'teal if you have it', null],
  ]);
  assert.doesNotMatch(fs.existsSync(p.errors) ? fs.readFileSync(p.errors, 'utf8') : '', /unexpected shape/);
});

test('WP-21/R1 a multi-select answer to the question a requirement waits on is recorded for that requirement', () => {
  const repo = gitRepo();
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999921' };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: S1, cwd: repo, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: S1 } });
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Restyle the chart; ask me which colours first.' });
  wl('new', 'Chart', '--from', 'A-1');
  wl('req', 'WP-1', 'series colours');
  assert.equal(wl('wait', 'R1', Q).code, 0);
  const r = runWl(['hook', 'answer'], { cwd: repo, env, input: answerInput(repo, { [Q]: ['Blue', 'Red'] }) });
  assert.doesNotMatch(r.stdout, /unexpected shape/);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /recorded for WP-1\/R1 as A-2 \(Blue, Red\)/);
});

test('WP-21/R1 the transcript sweep records a multi-select answer, confirms the hook\'s record of it, and marks no line unreadable', () => {
  const file = path.join(tmpDir(), 't.jsonl');
  fs.writeFileSync(file, '');
  const L = emptyLedger();
  const c = { session: S1, now: Date.parse('2026-12-13T03:00:00Z') };
  sweepTranscript(L, c, { file });
  // the hook's record of the answer, as the hook makes it from the list
  recordAnswers(L, c, { toolUseId: 'toolu_multi', questions: colours, answers: { [Q]: 'Blue, Green' } });
  fs.appendFileSync(file, `${JSON.stringify({
    type: 'user', uuid: 'u-multi', timestamp: '2026-12-13T03:00:01Z', isSidechain: false,
    toolUseResult: { questions: colours, answers: { [Q]: ['Blue', 'Green'] } },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_multi', content: 'x' }] },
  })}\n`);
  const r = sweepTranscript(L, { ...c, now: c.now + 2000 }, { file });
  assert.deepEqual(r.unreadable, []);
  assert.equal(L.asks.length, 1, 'one answer, one ask');
  assert.equal(L.asks[0].text, `${Q} → Blue, Green`);
  assert.equal(L.asks[0].confirmed?.via, 'transcript');
  // seen first in the transcript (no hook record), it is recorded there
  const L2 = emptyLedger();
  const file2 = path.join(tmpDir(), 't.jsonl');
  fs.writeFileSync(file2, '');
  sweepTranscript(L2, c, { file: file2 });
  fs.appendFileSync(file2, fs.readFileSync(file, 'utf8'));
  const r2 = sweepTranscript(L2, { ...c, now: c.now + 2000 }, { file: file2 });
  assert.deepEqual(r2.unreadable, []);
  assert.deepEqual(L2.asks.map((a) => [a.text, a.answer]), [[`${Q} → Blue, Green`, 'Blue, Green']]);
});

test('WP-21/R1 (round 49) free text in a multi-select answer stays one note: an option it names is not picked, so it can\'t approve the opposite', () => {
  const repo = gitRepo();
  const t = path.join(repo, '.t.jsonl');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.t.jsonl\n');
  fs.writeFileSync(t, '');
  const env = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S1, CLAUDE_PID: '999949' };
  const hook = (event, obj) => runWl(['hook', event], { cwd: repo, env: { ...env, WL_FORCE_ATTENDED: '1' }, input: JSON.stringify({ session_id: S1, cwd: repo, transcript_path: t, ...obj }) });
  const wl = (...args) => runWl(args, { cwd: repo, env });
  const ask = 'Restyle the app, and ask me what to do about the old settings screen.';
  hook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: ask });
  typedEvent(t, ask);
  wl('new', 'Restyle', '--from', 'A-1');
  wl('req', 'WP-1', 'the old settings screen');
  const Q49 = 'What should I do?';
  const questions = [{ question: Q49, multiSelect: true, options: [{ label: 'Add dark mode' }, { label: 'Cancel WP-1/R1' }, { label: 'Switch fonts' }] }];
  const answers = { [Q49]: ['Add dark mode', 'Do not, under any circumstances, cancel WP-1/R1'] };
  const r = hook('answer', { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_neg', tool_input: { questions }, tool_response: { questions, answers } });
  assert.equal(r.code, 0, r.stderr);
  // the host's record of the answer, which confirms it
  fs.appendFileSync(t, `${JSON.stringify({ type: 'user', uuid: 'u-neg', timestamp: new Date().toISOString(), isSidechain: false, toolUseResult: { questions, answers }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_neg', content: 'x' }] } })}\n`);
  const L = readLedger(ledgerPaths(resolveLedgerDir(repo, {})));
  assert.deepEqual(L.asks.filter((a) => a.source === 'answer').map((a) => [a.text, a.answer ?? null]), [
    [`${Q49} → Add dark mode`, 'Add dark mode'],
    ['Do not, under any circumstances, cancel WP-1/R1', null],
  ]);
  const c = wl('cancel', 'WP-1/R1', '--owner', 'Cancel WP-1/R1');
  assert.notEqual(c.code, 0, `the owner said not to cancel it, and it was cancelled: ${c.stdout}`);
  assert.notEqual(readLedger(ledgerPaths(resolveLedgerDir(repo, {}))).packages[0].requirements[0].state, 'cancelled');
});

// ---------- R2: a folder outside git, in a session whose project is a git checkout ----------

const S2 = 'sess-2122-bbbb';
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A session whose project is `project` (CLAUDE_PROJECT_DIR, as Claude Code sets it for hooks), its hooks run from `cwd`. */
function session(project, { session: sid = S2 } = {}) {
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999922', ...(project ? { CLAUDE_PROJECT_DIR: project } : {}) };
  const hook = (event, cwd, obj, more = {}) => runWl(['hook', event], { cwd, env: { ...env, ...more }, input: JSON.stringify({ session_id: sid, cwd, ...obj }) });
  return {
    prompt: (cwd, prompt) => hook('prompt', cwd, { hook_event_name: 'UserPromptSubmit', prompt }),
    stop: (cwd, more) => hook('stop', cwd, { hook_event_name: 'Stop', stop_hook_active: false }, more),
    hook,
  };
}
const asksIn = (dir) => readLedger(ledgerPaths(dir)).asks.map((a) => a.text);
const MOVED = /outside git, so wl used the ledger of the session's project/;

test('WP-21/R2 a hook whose folder is outside git, in a session whose project is a git checkout, records in the project\'s ledger, says so, and makes none in the folder', () => {
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const ledger = resolveLedgerDir(project, {});
  const s = session(project);
  const r = s.prompt(notes, 'Add the export button to the toolbar.');
  assert.equal(r.code, 0, r.stderr);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /captured A-1/);
  assert.match(ctx, new RegExp(`folder ${esc(notes)} is outside git, so wl used the ledger of the session's project, ${esc(project)} \\(CLAUDE_PROJECT_DIR\\): ${esc(ledger)}\\. Run wl commands from inside the project's checkout`));
  assert.equal(fs.existsSync(path.join(notes, '.agent-ledger')), false, 'no ledger was made in the folder');
  assert.deepEqual(asksIn(ledger), ['Add the export button to the toolbar.']);
  // only the ledger moves (A-146): the session record keeps the folder the session is in
  assert.equal(readLedger(ledgerPaths(ledger)).sessions[S2].cwd, notes);
  // an answer captured there goes the same way
  const a = s.hook('answer', notes, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_r2', tool_input: { questions: colours }, tool_response: { answers: { [Q]: 'Green' } } });
  assert.match(JSON.parse(a.stdout).hookSpecificOutput.additionalContext, MOVED);
  assert.deepEqual(asksIn(ledger), ['Add the export button to the toolbar.', `${Q} → Green`]);
  assert.equal(fs.existsSync(path.join(notes, '.agent-ledger')), false);
});

test('WP-21/R2 the Stop from that folder judges by the project\'s ledger: it holds on the ask captured there, and its reason says which ledger', () => {
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const s = session(project);
  s.prompt(notes, 'Rename the export menu.');
  const r = s.stop(notes);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block', r.stdout);
  assert.match(out.reason, /A-1/);
  assert.match(out.reason, MOVED);
  assert.equal(fs.existsSync(path.join(notes, '.agent-ledger')), false);
});

test('WP-21/R2 a trusted ledger in or above the folder does not take the ask from the project\'s ledger', () => {
  // the real case: the stray ledger an earlier capture made in the notes folder is trusted (wl made it)
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const sub = path.join(notes, 'sub');
  fs.mkdirSync(sub);
  session(null).prompt(notes, 'captured here before the fix');
  const stray = path.join(notes, '.agent-ledger');
  assert.deepEqual(asksIn(stray), ['captured here before the fix']);
  const s = session(project);
  assert.match(s.prompt(notes, 'Ship the export menu.').stdout, MOVED);
  assert.match(s.prompt(sub, 'And its docs.').stdout, MOVED);
  assert.deepEqual(asksIn(resolveLedgerDir(project, {})), ['Ship the export menu.', 'And its docs.']);
  assert.deepEqual(asksIn(stray), ['captured here before the fix'], 'nothing more went to the folder\'s ledger');
});

test('WP-21/R2 the ledger-folder guard from that folder protects the project\'s ledger', () => {
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const s = session(project);
  s.prompt(notes, 'Tidy the toolbar.');
  const file = path.join(resolveLedgerDir(project, {}), 'ledger.json');
  const r = s.hook('pre-tool-use', notes, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision, 'deny', r.stdout);
});

test('WP-21/R2 only the ledger moves (A-146): a worktree session\'s proofs are never compared with the main checkout\'s code', () => {
  // in the desktop app, a worktree session's CLAUDE_PROJECT_DIR is the main checkout
  const main = gitRepo();
  const wt = path.join(tmpDir('wl-wt-'), 'w');
  git(main, 'worktree', 'add', '-q', '-b', 'side', wt);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'on the side branch only\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-q', '-m', 'side work');
  const wl = (...args) => runWl(args, { cwd: wt, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S2 } });
  assert.equal(wl('new', 'Side work').code, 0);
  assert.equal(wl('req', 'WP-1', 'the feature file', '--check', 'test -f feature.txt').code, 0);
  wl('done', 'WP-1/R1');
  const v = wl('verify', 'WP-1/R1', '--run');
  assert.equal(v.code, 0, v.stdout + v.stderr);
  // the session moves to a folder outside git and stops: its proof was made on the worktree's code,
  // which wl can't see from there; it is held for that, never told the code changed
  const notes = tmpDir('wl-notes-');
  const r = session(main).stop(notes);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /code changed/);
  assert.match(JSON.parse(r.stdout).reason ?? '', /not a git checkout/, r.stdout);
  assert.equal(readLedger(ledgerPaths(resolveLedgerDir(main, {}))).sessions[S2].cwd, notes);
});

test('WP-21/R2 a project outside git, and a folder inside git, keep the ledger found from the folder', () => {
  // a project that is genuinely outside git: today's ledger, in the folder, and no note
  const plain = tmpDir('wl-plain-');
  const notes = tmpDir('wl-notes-');
  const r = session(plain).prompt(notes, 'Draft the changelog.');
  assert.doesNotMatch(r.stdout, MOVED);
  assert.deepEqual(asksIn(path.join(notes, '.agent-ledger')), ['Draft the changelog.']);
  assert.equal(fs.existsSync(path.join(plain, '.agent-ledger')), false);
  // a folder in another git checkout: that checkout's ledger, as before
  const project = gitRepo();
  const other = gitRepo();
  const r2 = session(project).prompt(other, 'Fix the other repo\'s README.');
  assert.doesNotMatch(r2.stdout, MOVED);
  assert.deepEqual(asksIn(resolveLedgerDir(other, {})), ['Fix the other repo\'s README.']);
  assert.equal(fs.existsSync(resolveLedgerDir(project, {})), false);
});

test('WP-21/R2 a project folder that is not there is an error, never a ledger made in the folder', () => {
  const notes = tmpDir('wl-notes-');
  const gone = path.join(tmpDir('wl-gone-'), 'project');
  const s = session(gone);
  const r = s.prompt(notes, 'Add the import button.');
  assert.equal(r.code, 0, r.stderr);
  // (the path is matched by its end: wl masks what looks like a secret in it, such as a UUID in a temp folder's name)
  assert.match(JSON.parse(r.stdout).systemMessage, /Ledger capture failed: the session's project folder \/.+\/project \(CLAUDE_PROJECT_DIR\) is not a directory/);
  // the Stop is held, not failed open: a non-zero exit, which bin/wl-stop-guard blocks
  const st = s.stop(notes);
  assert.equal(st.code, 1, st.stdout);
  assert.match(st.stderr, /CLAUDE_PROJECT_DIR/);
  assert.equal(fs.existsSync(path.join(notes, '.agent-ledger')), false, 'nothing was made in the folder');
});

test('WP-21/R2 (round 49) from a folder outside git, a package that changed the gate\'s own files is still held for its review', () => {
  const main = gitRepo();
  fs.writeFileSync(path.join(main, '.wl-consequential'), '/lib/\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'the gate list');
  const S3 = 'sess-2149-cccc';
  const wl = (...args) => runWl(args, { cwd: main, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S3 } });
  assert.equal(wl('new', 'Gate tweak').code, 0);
  wl('req', 'WP-1', 'tweak the gate');
  wl('done', 'WP-1/R1');
  const v = wl('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the change');
  assert.equal(v.code, 0, v.stdout + v.stderr);
  fs.mkdirSync(path.join(main, 'lib'));
  fs.writeFileSync(path.join(main, 'lib', 'gate.js'), 'export const x = 1;\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'a gate change');
  // its review is still to do; the session moves outside git and stops: wl can't see the code from there
  const notes = tmpDir('wl-notes-');
  const r = session(main, { session: S3 }).stop(notes);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout || '{}');
  assert.equal(out.decision, 'block', `the turn ended with the package's review not done: ${r.stdout}`);
  assert.match(out.reason, /WP-1/);
  assert.match(out.reason, /review/);
});

test('WP-21/R2 (round 49) the note also goes with wl hook import\'s context, and with a Stop held because the ledger is busy', () => {
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const s = session(project);
  const im = s.hook('import', notes, { hook_event_name: 'UserPromptSubmit', records: [{ source: 'review-page', ref: 'rp-49', text: 'Please rename the export button.' }] });
  assert.equal(im.code, 0, im.stderr);
  assert.match(JSON.parse(im.stdout).hookSpecificOutput.additionalContext, MOVED);
  assert.deepEqual(asksIn(resolveLedgerDir(project, {})), ['Please rename the export button.']);
  // another wl holds the project's ledger: the Stop is held, and says which ledger
  const free = holdLedgerLock(resolveLedgerDir(project, {}));
  try {
    const st = onShortBudget((busy) => s.stop(notes, { ...busy, WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1' }));
    assert.equal(st.code, 0, st.stderr);
    const out = JSON.parse(st.stdout);
    assert.equal(out.decision, 'block', st.stdout);
    assert.match(out.reason, /ledger busy/);
    assert.match(out.reason, MOVED);
  } finally { free(); }
});

test('WP-21/R2 (round 49) with the note, the prompt hook\'s context stays within its 800 characters, the note first', () => {
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const s = session(project);
  s.prompt(notes, 'Build the five settings panes; ask me about each one.');
  const wl = (...args) => runWl(args, { cwd: project, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S2 } });
  wl('new', 'Settings panes', '--from', 'A-1');
  for (let i = 1; i <= 5; i++) {
    wl('req', 'WP-1', `settings pane ${i}`);
    assert.equal(wl('wait', `WP-1/R${i}`, `For settings pane ${i}, should it keep the old layout or take the new one?`).code, 0);
  }
  const r = s.prompt(notes, 'Keep the new layout for all of them.');
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(ctx.length <= 800, `${ctx.length} characters: ${ctx}`);
  assert.match(ctx, /^wl: this session's folder .* is outside git, so wl used the ledger of the session's project/);
  assert.match(ctx, /captured A-2/);
});

test('WP-21/R2 findLedger: the project is asked only outside git, after an explicit ledger; wl\'s own commands pass none', () => {
  const project = gitRepo();
  const notes = tmpDir('wl-notes-');
  const env = {};
  assert.deepEqual(findLedger(notes, env, { project }), { dir: resolveLedgerDir(project, {}), project });
  // no project (wl's commands, run in a shell): the folder's own, as before
  assert.deepEqual(findLedger(notes, env), { dir: path.join(notes, '.agent-ledger') });
  // an explicit ledger (tests, evals) still wins
  assert.deepEqual(findLedger(notes, { WL_LEDGER_DIR: path.join(notes, 'L') }, { project }), { dir: path.join(notes, 'L') });
});

// ---------- round 50's findings (Codex GPT-6.3 Astra, verdict No) ----------

test('WP-21/R1 (round 50) an exact pick is never replaced by an option that differs from it only in letter case', () => {
  const QF = 'Which curl flag?';
  const flags = [{ question: QF, multiSelect: true, options: [{ label: '-I' }, { label: '-i' }, { label: '-v' }, { label: 'Foo' }, { label: 'FOO' }] }];
  const pick = (items, id) => {
    const L = emptyLedger();
    const shape = answerShape({ questions: flags }, { answers: { [QF]: items } });
    recordAnswers(L, { session: S1, now: Date.parse('2026-12-13T08:00:00Z') }, { toolUseId: id, questions: flags, answers: shape.answers });
    return L.asks.map((a) => [a.answer ?? null, a.text]);
  };
  assert.deepEqual(pick(['-I'], 'toolu_f1'), [['-I', `${QF} → -I`]]);
  assert.deepEqual(pick(['-i', '-I'], 'toolu_f2'), [['-i, -I', `${QF} → -i, -I`]]);
  // letter case aside only when it names one option; when it could be either, it decides nothing
  assert.deepEqual(pick(['-V'], 'toolu_f3'), [['-v', `${QF} → -v`]]);
  assert.deepEqual(pick(['foo'], 'toolu_f4'), [[null, 'foo']]);
});

test('WP-21/R2 (round 50) from a folder outside git, a package made before the first commit (no base) is still held for its review', () => {
  const main = tmpDir('wl-repo-');
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.invalid');
  git(main, 'config', 'user.name', 'wl test');
  git(main, 'config', 'commit.gpgsign', 'false');
  const S4 = 'sess-2150-dddd';
  const wl = (...args) => runWl(args, { cwd: main, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S4 } });
  assert.equal(wl('new', 'Gate tweak').code, 0); // no commit yet: no base
  fs.writeFileSync(path.join(main, '.wl-consequential'), '/lib/\n');
  fs.mkdirSync(path.join(main, 'lib'));
  fs.writeFileSync(path.join(main, 'lib', 'gate.js'), 'export const x = 1;\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'the gate and its list');
  wl('req', 'WP-1', 'tweak the gate');
  wl('done', 'WP-1/R1');
  assert.equal(wl('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the change').code, 0);
  const r = session(main, { session: S4 }).stop(tmpDir('wl-notes-'));
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout || '{}');
  assert.equal(out.decision, 'block', `the turn ended with the package's review not done: ${r.stdout}`);
  assert.match(out.reason, /WP-1/);
  assert.match(out.reason, /review/);
});

// ---------- round 51's findings (Codex GPT-6.3 Astra, verdict No) ----------

test('WP-21/R1 (round 51) an exact pick is never replaced by an option that differs from it only in spacing', () => {
  const QP = 'Which comment prefix?';
  const prefixes = [{ question: QP, multiSelect: true, options: [{ label: '# ' }, { label: '#' }, { label: '//' }] }];
  const pick = (items, id) => {
    const L = emptyLedger();
    const shape = answerShape({ questions: prefixes }, { answers: { [QP]: items } });
    recordAnswers(L, { session: S1, now: Date.parse('2026-12-13T13:20:00Z') }, { toolUseId: id, questions: prefixes, answers: shape.answers });
    return L.asks.map((a) => a.answer ?? null);
  };
  assert.deepEqual(pick(['#'], 'toolu_p1'), ['#']);
  assert.deepEqual(pick(['# '], 'toolu_p2'), ['# ']);
  assert.deepEqual(pick(['#', '# '], 'toolu_p3'), ['#, # ']);
  // spacing aside only where that leaves one label; ' #' could be either, so it decides nothing
  assert.deepEqual(pick([' //'], 'toolu_p4'), ['//']);
  assert.deepEqual(pick([' #'], 'toolu_p5'), [null]);
});

// ---------- round 52's finding on R1 (Codex GPT-6.3 Astra, verdict No) ----------

test('WP-21/R1 (round 52) free text that decides nothing is kept as the owner typed it, spacing included', () => {
  const QP = 'Which prefix?';
  const prefixes = [{ question: QP, multiSelect: true, options: [{ label: '#' }, { label: ' #' }, { label: '//' }] }];
  const L = emptyLedger();
  const shape = answerShape({ questions: prefixes }, { answers: { [QP]: ['  #'] } });
  recordAnswers(L, { session: S1, now: Date.parse('2026-12-13T13:50:00Z') }, { toolUseId: 'toolu_s1', questions: prefixes, answers: shape.answers });
  assert.deepEqual(L.asks.map((a) => [a.text, a.answer ?? null]), [['  #', null]]);
});
