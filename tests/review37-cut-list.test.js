// Tests first for WP-10/R18: the owner's answer A-50 ("Yes, cut those") to candidates 1 and 5 of
// docs/research/cut-list-2026-12.md.
//
// (A) SubagentStop no longer holds a subagent for an empty report: 15 blocks in one day, none shown
//     to have helped, and the wait for a late transcript made it the slowest hook (p95 1,474 ms).
//     What stays: the uncommitted-files check in the subagent's own linked worktree, held once.
// (B) Four pairs of prose-only bullets of rules/engineering.md are merged: 1.6 with 4.4; 4.1 and 4.2
//     (4.3 becomes 4.2); 5.1 with 5.3 (5.4 becomes 5.3); 8.2 with 8.3. Four bullets fewer, every
//     sentence kept, and docs/rule-enforcers.md has one row for each bullet under its new number.
// (C) The cut list records the result.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, git, gitRepo, hostTranscript, runWl, tmpDir } from './helpers.js';
import { ledgerPaths, readMetrics, resolveLedgerDir } from '../lib/store.js';

const S1 = 'c37c37c3-1111-4aaa-8aaa-000000000137';
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998137' };
const SILENT = [0, '', ''];
const out3 = (r) => [r.code, r.stdout, r.stderr];
const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');

/** A repository with a ledger and a started session, and what the host sends its hooks. */
function project() {
  const repo = gitRepo('wl-r37c-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = (event, obj, { cwd = repo } = {}) => runWl(['hook', event], {
    cwd, env: ENV, input: JSON.stringify({ session_id: S1, transcript_path: hostTranscript(repo, S1), cwd, ...obj }),
  });
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  const metrics = (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id);
  return { repo, p, hook, metrics };
}

let agentN = 0;
/** A subagent with its own linked worktree, as the host records it; `lines` writes what it said. */
function subagent(h, lines) {
  const id = `c37${String(++agentN).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r37c-wt-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  const dir = path.join(path.dirname(hostTranscript(h.repo, S1)), S1, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `agent-${id}.jsonl`);
  const line = (o) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: S1, timestamp: new Date().toISOString(), cwd: wt, ...o }) + '\n';
  const text = (t) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  const handback = (message) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'SubagentHandback', input: { message } }] } });
  fs.writeFileSync(transcript, line({ type: 'user', message: { role: 'user', content: 'Build it.' } }) + lines({ text, handback }));
  fs.writeFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true }));
  const stop = ({ last = '', active = false, type = 'workflow-subagent' } = {}) => h.hook('subagent-stop', {
    hook_event_name: 'SubagentStop', stop_hook_active: active, agent_id: id, agent_type: type, agent_transcript_path: transcript, last_assistant_message: last,
  }, { cwd: wt });
  return { id, wt, stop };
}
const blocked = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'the hook said nothing: the subagent was let go');
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block', r.stdout);
  return o.reason;
};
const holds = (h) => { try { return JSON.parse(fs.readFileSync(path.join(h.p.dir, 'holds', 'subagents.json'), 'utf8')); } catch { return {}; } };

describe('WP-10/R18 (A): SubagentStop no longer holds a subagent for an empty report', () => {
  test('an empty report with a clean worktree is never blocked: no final text, a blank one, or an empty SubagentHandback message', () => {
    const h = project();
    const cases = [
      ['no handback call and a blank final message', ({ text }) => text('  \n'), ' \n '],
      ['no handback call and no final text at all', ({ text }) => text(''), ''],
      ['a SubagentHandback call whose message is empty', ({ handback }) => handback(''), ''],
      ['a SubagentHandback call whose message is blanks', ({ text, handback }) => text('Working.') + handback(' \n\t'), ''],
    ];
    for (const [what, lines, last] of cases) {
      const a = subagent(h, lines);
      // however often it stops: silent each time, so nothing counts a hold for it either
      for (let i = 0; i < 3; i++) assert.deepEqual(out3(a.stop({ last })), SILENT, `${what}, stop ${i + 1}`);
      assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.report, m.uncommitted]), Array(3).fill(['silent', 'empty', 0]), what);
      assert.ok(!Object.hasOwn(holds(h), a.id), `${what}: a hold was recorded`);
    }
  });

  test('uncommitted files still block exactly once, for the files alone, when the report is empty too; the second stop goes through', () => {
    const h = project();
    const a = subagent(h, ({ text }) => text(''));
    fs.writeFileSync(path.join(a.wt, 'left.txt'), 'x\n');
    const reason = blocked(a.stop());
    assert.match(reason, /uncommitted/);
    assert.match(reason, /left\.txt/);
    assert.ok(reason.includes(a.wt), reason);
    assert.match(reason, /[Cc]ommit/);
    assert.doesNotMatch(reason, /empty|SubagentHandback|[Dd]eliver/, 'the block still speaks of an empty report');
    assert.ok(Object.hasOwn(holds(h), a.id), 'the hold is counted');
    // the second stop in a row goes through, the file still there
    assert.deepEqual(out3(a.stop()), SILENT);
    assert.ok(!Object.hasOwn(holds(h), a.id), 'the count is cleared');
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.report, m.uncommitted]), [['block', 'empty', 1], ['yield', 'empty', 1]]);
    // a report delivered and a file left: the same single block (unchanged behaviour)
    const b = subagent(h, ({ handback }) => handback('Done: the check passed.'));
    fs.writeFileSync(path.join(b.wt, 'left.txt'), 'x\n');
    assert.match(blocked(b.stop()), /left\.txt/);
    assert.deepEqual(out3(b.stop()), SILENT);
    // a host that says a stop hook already continued it, and an internal agent: never held
    const c = subagent(h, ({ text }) => text(''));
    fs.writeFileSync(path.join(c.wt, 'left.txt'), 'x\n');
    assert.deepEqual(out3(c.stop({ active: true })), SILENT);
    const d = subagent(h, ({ text }) => text(''));
    fs.writeFileSync(path.join(d.wt, 'left.txt'), 'x\n');
    assert.deepEqual(out3(d.stop({ type: '' })), SILENT);
  });

  test('the hook no longer waits for a late report: an empty report costs about what a delivered one does', () => {
    // Measured by the hook itself (work_ms on its metric line), so node's start-up is left out. The
    // old code re-read the transcript for 1200 ms before it called a report empty. The best of
    // three runs each way is compared with a 600 ms margin: the machine runs loaded.
    const h = project();
    const empty = subagent(h, ({ text }) => text(''));
    const full = subagent(h, ({ handback }) => handback('Done: the check passed.'));
    for (let i = 0; i < 3; i++) { empty.stop(); full.stop(); }
    const best = (a) => Math.min(...h.metrics(a.id).map((m) => m.work_ms));
    assert.equal(h.metrics(empty.id).length, 3);
    assert.equal(h.metrics(full.id).length, 3);
    assert.ok(best(empty) < best(full) + 600, `an empty report took ${best(empty)} ms at best, a delivered one ${best(full)} ms`);
    // and nothing in the hooks waits for a report any more. (Until round 22 this also said that
    // lib/hooks.js holds no Atomics.wait at all. WP-10/R22 brings one bounded wait back, for the
    // worktree and never for the report: at most 300 ms, only when the agent's meta file is missing
    // and no worktree was found. tests/review40-round22.test.js measures that a stop with a meta
    // file, as both subagents here have, waits for nothing.)
    const src = read('lib', 'hooks.js');
    assert.doesNotMatch(src, /REPORT_WAIT_MS/);
  });

  test('nothing that describes the hook still names an empty-report block', () => {
    const gate = read('skills', 'work-ledger', 'reference', 'gate.md');
    const line = gate.split('\n').find((l) => l.includes('SubagentStop'));
    assert.ok(line, 'gate.md describes the SubagentStop hold');
    assert.match(line, /uncommitted files/);
    assert.match(line, /second stop in a row goes through/);
    assert.doesNotMatch(line, /empty/);
    assert.doesNotMatch(line, /deliver the report/);
    for (const rel of [['lib', 'hooks.js'], ['scripts', 'settings-hooks.mjs'], ['skills', 'work-ledger', 'reference', 'gate.md'], ['README.md']]) {
      assert.doesNotMatch(read(...rel), /or (its final report is empty|empty report)|final report is empty|report that isn't empty/, rel.join('/'));
    }
  });
});

// ---------- (B) the merged bullets ----------

const RULES = read('rules', 'engineering.md');
/** The bullets of each section, in order: [[text, …], …]. */
function sections(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (l.startsWith('## ')) out.push([]);
    else if (l.startsWith('- ') && out.length) out.at(-1).push(l.slice(2));
  }
  return out;
}
const SECTIONS = sections(RULES);
const bullet = (n) => { const [s, b] = n.split('.').map(Number); return SECTIONS[s - 1]?.[b - 1] ?? ''; };
const NUMBERS = SECTIONS.flatMap((bs, s) => bs.map((_, b) => `${s + 1}.${b + 1}`));

// Each merged bullet: its new number, and every sentence of the bullets it was made of, word for word.
// Since the owner's "Audit and trim" (A-128, WP-18/R1) these are the trimmed sentences: the same
// rules in fewer words, without the wl command syntax that wl's own messages give. Two changed in
// substance on purpose: 5.1 states the goal of its old list of passes instead of the list, and 5.3
// is the three-round rule again, in the terms of Anthropic's code-review guidance (a bug's class, no
// repeated finding, then only the new diff), with the owner's stopping rule (A-108). The review
// decisions for this repository alone (A-114, A-121, A-122) moved to its own rules, in .claude/rules/.
// Since the owner's pasted rules (A-130, the third pass: consolidate, 800 words or fewer) the bullets
// are renumbered and these are their consolidated sentences: A-50's 1.6 is 1.3 and its 8.2 is 8.1;
// 5.1 carries the paste's stop conditions, and 5.3 its two review rounds by default, with "a further
// full round needs the owner" for WP-2/R17's "a fourth"; the review procedure behind 5.3 (a bug's
// class, no repeated finding, known limits) moved to docs/review-rules.md, pinned below. A-130's own
// merges are here too: 1.1 (the old 1.1 and 1.2), 2.1 (2.1 and 2.4), 6.1 (6.1 and 6.3), 7.1 (7.1 to 7.4).
const MERGED = {
  '1.1': [
    'Every owner message is an ask, kept in the work ledger (`wl`).',
    'Finish all you accept; a file of leftovers isn\'t finishing.',
  ],
  '1.3': [
    'A new prompt never erases old obligations.',
    'Work in the owner\'s order; nothing counts as shipped until the owner has answered.',
  ],
  '2.1': [
    'Claim only what you saw, and report failures as they happened: confidence is not evidence, nor agreement between models proof.',
  ],
  '4.1': [
    'Ask when it\'s the owner\'s call: unclear intent, conflicting requirements, real alternatives, taste, large trade-offs, or anything irreversible, financial or security-related.',
    'Look first, don\'t re-ask, and bring options, your recommendation and what continues meanwhile.',
  ],
  '4.2': [
    'Decide routine engineering yourself; give your own opinion and better options, not just agreement.',
  ],
  '5.1': [
    'Set acceptance criteria first and scale effort to the change; no passes or docs for show.',
    'Stop when they are met, checks pass and material findings are resolved, or a blocker needs the owner.',
  ],
  '5.3': [
    'Fix only material findings that a failing check reproduces in normal use, or that you accept with a stated reason, then rerun affected checks.',
    'Two review rounds by default, re-reviewing only the new diff; continue only while material correctness or safety issues remain, and a further full round needs the owner.',
    'Procedure: agent-ledger\'s `docs/review-rules.md`.',
  ],
  '6.1': [
    'Delegate only what needs its own context.',
    'Builders get their own worktree, build paths and files, and their evidence counts only after re-verification on the integrated code; research and review agents are read-only, writing only to the scratchpad or their own worktree, never into the checkout.',
    'Helpers never `git stash`, start paid runs or stop others\' processes.', // 17 Dec: each happened
  ],
  '7.1': [
    'State lives in files (the ledger, the status file, decisions in the docs), not conversation memory or a temp folder.',
    'Read the status file after a start, `/clear` or compaction; update it before context runs low or you hand over.',
  ],
  '8.1': [
    'Report what is verified (with evidence), remains, is blocked (and why) or waits on the owner, review findings, residual risks and the next action.',
    'Never present partial work or a placeholder as complete, invent percentages, or imply work continues after you stop unless a running mechanism does it.',
  ],
};

describe('WP-10/R18 (B): four pairs of prose-only bullets merged in rules/engineering.md', () => {
  test('bullets per section: 3, 4, 4, 2, 3, 5, 2, 1 since A-130 (6, 5, 4, 2, 3, 5, 4, 2 after A-50: four fewer than before, as 4 had four, 5 had four, 8 had three)', () => {
    assert.deepEqual(SECTIONS.map((s) => s.length), [3, 4, 4, 2, 3, 5, 2, 1]);
    assert.equal(NUMBERS.length, 24);
  });

  test('each merged bullet holds every sentence of the bullets it was made of, word for word, and nothing else', () => {
    for (const [n, sentences] of Object.entries(MERGED)) {
      const b = bullet(n);
      for (const s of sentences) assert.ok(b.includes(s), `${n} lost: ${s}\n  it reads: ${b}`);
      // the smallest connecting edit: the sentences, in their order, with spaces between
      assert.equal(b, sentences.join(' '), n);
    }
    // each moved sentence is in the file once: nothing was left behind in its old place
    for (const s of Object.values(MERGED).flat()) assert.equal(RULES.split(s).length - 1, 1, s);
  });

});
