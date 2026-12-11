// Tests for WP-4/R12 (Codex's round 8, a P2 on WP-4/R9): an unrelated instruction file must not hide
// wl status's missing-rules line. The R9 code counted any loaded file whose path ends in
// rules/engineering.md, so one InstructionsLoaded record for /other-project/rules/engineering.md hid
// the line for this checkout. A record now counts only when the file it names, links followed, is one
// of the files the line is about (rules/engineering.md at this checkout's root, the target of a
// CLAUDE.md or AGENTS.md link there or of ~/.claude/CLAUDE.md) or the rules/engineering.md at the root
// of one of this repository's own checkouts, as `git worktree list` names them (a subagent in its own
// worktree runs wl under its parent session's id). Failed on the code before the change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, hostTranscript, runWl, tmpDir } from './helpers.js';

const S1 = 'a12a12a1-1111-4aaa-8aaa-000000000112';
const S2 = 'b12b12b1-2222-4bbb-8bbb-000000000112';
const PID = '998112';
const NOTE = /^Rules: no record that rules\/engineering\.md loaded in this session\b/m;
const ANY_NOTE = /^Rules:/m;

/** A repository like agent-ledger (rules/engineering.md, CLAUDE.md linked to it, committed), a HOME of its own, and session S1. */
function setup() {
  const repo = gitRepo('wl-r12-');
  fs.mkdirSync(path.join(repo, 'rules'));
  fs.writeFileSync(path.join(repo, 'rules', 'engineering.md'), '# Engineering rules\n');
  fs.symlinkSync(path.join('rules', 'engineering.md'), path.join(repo, 'CLAUDE.md'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'rules');
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: PID, HOME: tmpDir('wl-r12-home-') };
  const hook = (event, obj, session) => runWl(['hook', event], {
    cwd: repo, env, input: JSON.stringify({ session_id: session, transcript_path: hostTranscript(repo, session), cwd: repo, ...obj }),
  });
  const start = (session) => assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, session).code, 0);
  /** Claude Code loading `file` into `session`, as it does when the agent reaches a directory with a CLAUDE.md. */
  const loaded = (file, session = S1) => {
    const r = hook('instructions', { hook_event_name: 'InstructionsLoaded', file_path: file, memory_type: 'Project', load_reason: 'nested_traversal' }, session);
    assert.deepEqual([r.code, r.stdout], [0, '']);
  };
  /** wl status as `session`'s agent runs it in `cwd`. */
  const status = (cwd = repo, session = S1) => {
    const r = runWl(['status'], { cwd, env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  start(S1);
  return { repo, start, loaded, status };
}

test("R12: a rules/engineering.md that isn't one of this repository's checkouts (another project's, a copy nested in this checkout) doesn't hide the missing-rules line", () => {
  const h = setup();
  assert.match(h.status(), NOTE);
  // another project's rules, under the same name: Codex's case
  const other = gitRepo('wl-r12-other-project-');
  fs.mkdirSync(path.join(other, 'rules'));
  fs.writeFileSync(path.join(other, 'rules', 'engineering.md'), "# Another project's rules\n");
  fs.symlinkSync(path.join('rules', 'engineering.md'), path.join(other, 'CLAUDE.md'));
  h.loaded(path.join(other, 'rules', 'engineering.md'));
  h.loaded(path.join(other, 'CLAUDE.md'));
  assert.match(h.status(), NOTE, "another project's rules/engineering.md is not this checkout's");
  // a directory that isn't a checkout at all
  const plain = tmpDir('wl-r12-plain-');
  fs.mkdirSync(path.join(plain, 'rules'));
  fs.writeFileSync(path.join(plain, 'rules', 'engineering.md'), '# a copy\n');
  h.loaded(path.join(plain, 'rules', 'engineering.md'));
  assert.match(h.status(), NOTE, 'a plain directory with a copy is not a checkout of this repository');
  // a copy nested inside this checkout (a fixture, a vendored kit): not the checkout's own rules
  fs.mkdirSync(path.join(h.repo, 'vendor', 'kit', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'vendor', 'kit', 'rules', 'engineering.md'), '# vendored\n');
  h.loaded(path.join(h.repo, 'vendor', 'kit', 'rules', 'engineering.md'));
  assert.match(h.status(), NOTE, 'only the rules/engineering.md at a checkout\'s root counts');
  // the checkout's own rules, loaded as its CLAUDE.md: the line goes
  h.loaded(path.join(h.repo, 'CLAUDE.md'));
  assert.doesNotMatch(h.status(), ANY_NOTE);
});

test("R12: the copy at the root of one of this repository's own checkouts (git worktree list) still counts, from either side", () => {
  const h = setup();
  const wt = path.join(tmpDir('wl-r12-wt-'), 'side');
  git(h.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
  assert.match(h.status(wt), NOTE, 'the worktree has the rules, and the session no record of them');
  // the session loaded the main checkout's rules; wl status in the worktree (a subagent's) counts them
  h.loaded(path.join(h.repo, 'CLAUDE.md'));
  assert.doesNotMatch(h.status(wt), ANY_NOTE);
  assert.doesNotMatch(h.status(), ANY_NOTE);
  // another session loaded the worktree's copy: wl status in the main checkout counts it
  h.start(S2);
  assert.match(h.status(h.repo, S2), NOTE);
  h.loaded(path.join(wt, 'CLAUDE.md'), S2);
  assert.doesNotMatch(h.status(h.repo, S2), ANY_NOTE);
});
