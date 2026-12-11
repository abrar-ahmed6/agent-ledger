// WP-2: the review brief (`wl render --review WP-n`, R5) and escapes (`wl escape`, R6), from the
// spec audit's gap 6 (docs/spec-audit-v2.md) and the research passes (official training items
// 2-4, community items 6-7): a fresh reviewer judges intent well only from the owner's exact asks
// and the acceptance criteria, and the pilot's question needs a count of what the owner caught
// that the ledger missed. Each test failed on the code before its change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { confirmed, git, gitRepo, hostTranscript, runWl, tmpDir, typedEvent } from './helpers.js';
import { emptyLedger, ledgerPaths, readLedger, resolveLedgerDir } from '../lib/store.js';
import { addAsk, addReq, deferReq, handoffPkg, iso, newPackage, recordVerified, touchSession } from '../lib/model.js';
import { reviewBrief } from '../lib/render.js';

const S = '66666666-aaaa-4aaa-8aaa-000000000006';
const PID = '999966';
const T0 = Date.parse('2026-11-30T09:00:00Z');
const at = (ms) => ({ session: S, pid: 1, now: T0 + ms });

function setup(dir = null) {
  const repo = dir ?? gitRepo('wl-review6-');
  return { repo, p: ledgerPaths(resolveLedgerDir(repo, {})) };
}
const wl = (s, ...args) => runWl(args, { cwd: s.repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: PID } });
/** The owner's message as it really arrives: the prompt hook, then the host's typed event. */
function ownerSays(s, text) {
  const t = hostTranscript(s.repo, S);
  const r = runWl(['hook', 'prompt'], {
    cwd: s.repo,
    env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: PID },
    input: JSON.stringify({ session_id: S, cwd: s.repo, transcript_path: t, hook_event_name: 'UserPromptSubmit', prompt: text }),
  });
  typedEvent(t, text);
  return r;
}

// ---------- R5: wl render --review WP-n ----------

test('R5: wl render --review WP-n briefs a fresh reviewer: the owner\'s asks word for word, each contract, state and evidence, the range, the instructions', () => {
  const s = setup();
  const said = 'Add a dark mode toggle to Settings.\nIt must persist across launches; test it with s\u006b-live1234567890abcdefXYZ.';
  assert.equal(ownerSays(s, said).code, 0);
  assert.equal(ownerSays(s, 'Also write a release note.').code, 0);
  const base = git(s.repo, 'rev-parse', 'HEAD');
  assert.equal(wl(s, 'new', 'Dark mode', '--from', 'A-1,A-2').code, 0);
  assert.equal(wl(s, 'req', 'WP-1', 'Toggle in Settings', '--check', 'node -e "process.exit(0)"', '--accept', 'the choice persists across launches').code, 0);
  assert.equal(wl(s, 'req', 'WP-1', 'Release note', '--optional').code, 0);
  // the work, committed after the package was made
  fs.writeFileSync(path.join(s.repo, 'settings.js'), 'export const dark = true;\n');
  git(s.repo, 'add', '.');
  git(s.repo, 'commit', '-q', '-m', 'dark mode');
  const head = git(s.repo, 'rev-parse', 'HEAD');
  assert.equal(wl(s, 'done', 'R1').code, 0);
  assert.equal(wl(s, 'verify', 'R1', '--run').code, 0);
  assert.equal(wl(s, 'verify', 'R2', '--how', 'inspected', '--what', 'BUILDER-SUMMARY: the note reads well').code, 0);
  fs.writeFileSync(path.join(s.repo, 'notes.md'), 'not committed yet\n');

  const r = wl(s, 'render', '--review', 'WP-1');
  assert.equal(r.code, 0, r.stderr);
  const b = r.stdout;
  assert.match(b, /^# Review brief: WP-1 "Dark mode"/);
  // the owner's asks, word for word (masked), with their ids and times
  assert.match(b, /^A-1 at 2\d{3}-\d\d-\d\d \d\d:\d\d UTC, typed/m);
  assert.ok(b.includes('> Add a dark mode toggle to Settings.\n> It must persist across launches; test it with «masked».'), b);
  assert.doesNotMatch(b, /sk-live/);
  assert.match(b, /^A-2 at .* UTC, typed.*:\n\n> Also write a release note\.$/m);
  // each requirement: acceptance criteria, declared check, state and evidence (on which commit and tree)
  assert.match(b, /^- \*\*R1\*\* \(mandatory, verified\): Toggle in Settings$/m);
  assert.match(b, /^ {2}- Acceptance criteria: the choice persists across launches$/m);
  assert.match(b, /^ {2}- Check: `node -e "process\.exit\(0\)"`$/m);
  assert.match(b, new RegExp(`^  - Evidence: tested: exited 0 at .* UTC, on commit \`${head.slice(0, 12)}\`, tree \`[0-9a-f]{12}\`; stale: the code changed since its check ran`, 'm'));
  assert.match(b, /^- \*\*R2\*\* \(optional, verified\): Release note$/m);
  assert.match(b, /^ {2}- Acceptance criteria: none declared$/m);
  assert.match(b, /^ {2}- Check: none declared$/m);
  assert.match(b, /^ {2}- Evidence: inspected only \(no check ran\), at .* UTC$/m);
  // the builder's own account is left out
  assert.doesNotMatch(b, /BUILDER-SUMMARY|reads well/);
  // the range: the base when WP-1 was made, the HEAD now, and what the range leaves out
  assert.ok(b.includes(`- Base: \`${base.slice(0, 12)}\`, HEAD when WP-1 was created`), b);
  assert.ok(b.includes(`- HEAD now: \`${head.slice(0, 12)}\` on branch \`main\`, with uncommitted changes`), b);
  assert.ok(b.includes(`- Range: \`git diff ${base.slice(0, 12)}..${head.slice(0, 12)}\``), b);
  // the reviewer's instructions
  for (const re of [
    /Judge only whether the change does what the owner asked/,
    /missing from this package \(an omitted requirement\)/,
    /each requirement that is not met/,
    /Cite a requirement \(R1\) or an ask \(A-1\) for every finding/,
    /Ignore style/,
  ]) assert.match(b, re);

  // refusals, and the other render modes are unchanged
  const none = wl(s, 'render', '--review', 'WP-9');
  assert.deepEqual([none.code, none.stderr.trim()], [1, 'wl: no package WP-9']);
  const bare = wl(s, 'render', '--review');
  assert.deepEqual([bare.code, bare.stderr.trim()], [1, 'wl: --review needs a value']);
  assert.match(wl(s, 'render', '--md').stdout, /^# Work ledger/);
  assert.match(wl(s, 'help').stdout, /wl render .*--review WP-n/);
});

test('R5: wl new records the commit the work starts from; none before the first commit or outside git', () => {
  const s = setup();
  const head = git(s.repo, 'rev-parse', 'HEAD');
  assert.equal(wl(s, 'new', 'Based').code, 0);
  assert.equal(readLedger(s.p).packages[0].base, head);
  // HEAD can't be read before the first commit: no base, and the brief says so
  const empty = tmpDir('wl-review6-empty-');
  git(empty, 'init', '-q', '-b', 'main');
  const e = setup(empty);
  assert.equal(wl(e, 'new', 'No commit yet').code, 0);
  assert.equal(Object.hasOwn(readLedger(e.p).packages[0], 'base'), false);
  // outside git
  const d = setup(tmpDir('wl-review6-nogit-'));
  assert.equal(wl(d, 'new', 'Outside git').code, 0);
  assert.equal(Object.hasOwn(readLedger(d.p).packages[0], 'base'), false);
  const r = wl(d, 'render', '--review', 'WP-1');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^- Base: not recorded when WP-1 was created\.$/m);
  assert.match(r.stdout, /^- HEAD now: unknown \(not a git checkout\)\.$/m);
  assert.doesNotMatch(r.stdout, /Range:/);
});

test('R5: the brief masks as everywhere, says where each ask came from, and leaves out the builder\'s account', () => {
  const L = emptyLedger();
  touchSession(L, at(0));
  addAsk(L, at(0), { text: 'Make the importer.\n\nIt must skip bad rows.', source: 'prompt', capture: 'hook' });
  addAsk(L, at(60_000), { text: 'And log what it skipped.', source: 'queued', uuid: 'q-1', capture: 'sweep', confirmed: { via: 'transcript', uuid: 'q-1' } });
  addAsk(L, at(120_000), { text: 'From the review page: CSV only.', source: 'manual', capture: 'cli' });
  newPackage(L, at(180_000), { title: 'Importer', from: ['A-1', 'A-2', 'A-3'] });
  addReq(L, at(181_000), 'WP-1', { text: 'skips bad rows', check: 'npm test -- importer', accept: 'a bad row is counted, not imported' });
  addReq(L, at(182_000), 'WP-1', { text: 'logs skipped rows' });
  addReq(L, at(183_000), 'WP-1', { text: 'reads Excel files too' });
  confirmed(addAsk(L, at(240_000), { text: 'Leave Excel for later, CSV is enough now.', source: 'prompt', capture: 'hook' }).ask);
  deferReq(L, at(241_000), 'WP-1/R3', { owner: 'Leave Excel for later' });
  const commit = 'c'.repeat(40);
  recordVerified(L, at(300_000), 'WP-1/R1', {
    how: 'tested', by: S, at: iso(T0 + 300_000), satisfied: true, extra: false,
    run: { cmd: 'npm test -- importer', exit: 0, ms: 9, end: iso(T0 + 300_000), head: commit, tree: 'd'.repeat(40), snapshot: commit, dirty: false, runner: 7 }, // this wl's check runner (CHECK_RUNNER): one with none recorded reads as stale (WP-14/R1)
  }, { satisfies: true });
  recordVerified(L, at(301_000), 'WP-1/R2', { how: 'inspected', by: S, at: iso(T0 + 301_000), satisfied: true, what: 'BUILDER-INSPECTED the log lines' }, { satisfies: true });
  L.packages[0].evidence.push({ how: 'independent', by: S, by_ref: 'codex', what: 'REVIEWER-VERDICT approve', at: iso(T0 + 302_000) });
  handoffPkg(L, at(303_000), 'WP-1', { next: 'BUILDER-NEXT polish the log', branch: 'main', head: commit });
  // an older ledger can hold a secret unmasked: the brief masks it as every other view does
  L.asks[0].text += ' Use gh\u0070_abcdefghijklmnopqrstuvwxyz0123 for the fixtures.';

  const b = reviewBrief(L, L.packages[0], { current: { head: commit, branch: 'main', tree: 'd'.repeat(40), dirty: false }, now: T0 + 400_000 });
  assert.match(b, /^# Review brief: WP-1 "Importer"/);
  assert.ok(b.includes('A-1 at 2026-11-30 09:00 UTC, typed (unconfirmed):\n\n> Make the importer.\n>\n> It must skip bad rows. Use «masked» for the fixtures.\n'), b);
  assert.doesNotMatch(b, /ghp_/);
  assert.ok(b.includes('A-2 at 2026-11-30 09:01 UTC, sent while the agent worked:\n\n> And log what it skipped.\n'), b);
  assert.ok(b.includes('A-3 at 2026-11-30 09:02 UTC, added with `wl add` (manual), not captured from the owner:\n\n> From the review page: CSV only.\n'), b);
  assert.doesNotMatch(b, /^A-4/m, 'an ask not sorted into the package is not one of its asks');
  assert.match(b, /^- \*\*R1\*\* \(mandatory, verified\): skips bad rows$/m);
  assert.match(b, /^ {2}- Acceptance criteria: a bad row is counted, not imported$/m);
  assert.match(b, /^ {2}- Evidence: tested: exited 0 at 2026-11-30 09:05 UTC, on commit `cccccccccccc`, tree `dddddddddddd`; tree current$/m);
  assert.match(b, /^ {2}- Evidence: inspected only \(no check ran\), at 2026-11-30 09:05 UTC$/m);
  assert.match(b, /^- \*\*R3\*\* \(mandatory, deferred\): reads Excel files too$/m);
  assert.match(b, /^ {2}- Deferred on the owner's words: "Leave Excel for later" \(A-4\)$/m);
  assert.match(b, /^- Base: not recorded when WP-1 was created\.$/m);
  assert.match(b, /^- HEAD now: `cccccccccccc` on branch `main`\.$/m);
  // none of the builder's own account: what it inspected, its next step, a past review's verdict, the log
  assert.doesNotMatch(b, /BUILDER-|REVIEWER-|added R1|created "/);
  // short enough to paste into another model (3,200: the snapshot under review, WP-2/R24, adds two lines; the read-only line, WP-10/R6, one)
  assert.ok(b.length < 3200, `${b.length} characters:\n${b}`);
});

// ---------- R6: wl escape ----------

test('R6: wl escape records a miss the owner caught; without --fix it is open in wl stats until its fix is recorded', () => {
  const s = setup();
  // an escape closes only by proof (WP-5/R12, WP-13/R12): the requirement tied to it when its check was
  // declared, red before the fix and verified after. tests/review27-escape-proof.test.js and
  // tests/review35-escape-proof-only.test.js hold the rule; here, the command and what it prints
  const OK = 'A reworded rule is enough for these, close them.';
  assert.equal(ownerSays(s, OK).code, 0);
  const found = 'The toggle reset after a relaunch, and R1 had passed.';
  let r = wl(s, 'escape', found);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), `E-1 recorded, open: "${found}". It counts as open in wl stats until its fix is shown failing on it: declare the check that fails on it, tied to it (wl req WP-n "<what must hold>" --check "<command>" --escape E-1), fix and verify it, then wl escape E-1 --fix WP-n/Rn`);
  let st = wl(s, 'stats').stdout;
  assert.match(st, /^Gate: 0 blocks, 0 yields, 0 false-block reports, 1 escape \(what the owner caught that the ledger missed; 1 open: no fix recorded; 0 proven, 0 unproven\)$/m);
  assert.match(st, /^ {2}E-1 \d{4}-\d\d-\d\d \d\d:\d\d open: "The toggle reset after a relaunch, and R1 had passed\." → wl escape E-1 --fix WP-n\/Rn$/m);
  // with a fix in words, on the owner's words or not: refused, and nothing is recorded (WP-13/R12)
  r = wl(s, 'escape', 'WP-1 closed though no test ran', '--fix', 'wl verify refuses a run that ran no tests', '--owner', OK);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /^wl: an escape closes as fixed only by proof/);
  r = wl(s, 'escape', 'WP-1 closed though no test ran', '--fix', 'wl verify refuses a run that ran no tests');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /^wl: an escape closes as fixed only by proof/);
  // so: recorded open, its own requirement declared with a check that fails and tied to it, the fix, the pass
  assert.equal(wl(s, 'escape', 'WP-1 closed though no test ran').code, 0);
  assert.equal(wl(s, 'new', 'Escapes', '--from', 'A-1').code, 0);
  assert.match(wl(s, 'req', 'WP-1', 'the settings check relaunches the app', '--check', 'test -f e1.fixed', '--escape', 'E-1').stdout, /^Baseline: red/m);
  assert.match(wl(s, 'req', 'WP-1', 'wl verify refuses a run that ran no tests', '--check', 'test -f e2.fixed', '--escape', 'E-2').stdout, /^Baseline: red/m);
  const land = (file, req) => {
    fs.writeFileSync(path.join(s.repo, file), 'yes\n');
    git(s.repo, 'add', '.');
    git(s.repo, 'commit', '-q', '-m', file);
    assert.equal(wl(s, 'done', req).code, 0);
    assert.match(wl(s, 'verify', req, '--run').stdout, /red → green/);
  };
  land('e2.fixed', 'R2');
  r = wl(s, 'escape', 'E-2', '--fix', 'WP-1/R2');
  // with a fix, wl reminds the agent to add an eval case for the escape (WP-5/R8)
  const evalCase = (n) => `\nNow add an eval case for E-${n}, so the evals catch it if it comes back: a case under plugin/evals/ (scripts/eval.sh runs them), or a step in scripts/e2e-multiturn.mjs.`;
  const fixedBy = (n) => new RegExp(`^E-${n} fixed, proven by WP-1/R${n}: red → green \\(its check failed when it was declared, exit 1, and passes on the current code, tree [0-9a-f]{12}\\)\\. It is no longer open\\.$`);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout.trim().split('\n')[0], fixedBy(2));
  assert.ok(r.stdout.trimEnd().endsWith(evalCase(2)), r.stdout);
  st = wl(s, 'stats').stdout;
  assert.match(st, /, 2 escapes \(what the owner caught that the ledger missed; 1 open: no fix recorded; 1 proven, 0 unproven\)$/m);
  // the same command again is no change: a repeated command never counts twice
  r = wl(s, 'escape', found);
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'E-1 is already recorded (no change).']);
  // the fix, recorded later
  land('e1.fixed', 'R1');
  r = wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout.trim().split('\n')[0], fixedBy(1));
  assert.ok(r.stdout.trimEnd().endsWith(evalCase(1)), r.stdout);
  st = wl(s, 'stats').stdout;
  assert.match(st, /, 2 escapes \(what the owner caught that the ledger missed; none open; 2 proven, 0 unproven\)$/m);
  assert.match(st, /^ {2}E-1 .* fixed, proven: "The toggle reset after a relaunch, and R1 had passed\." → WP-1\/R1: red → green \(exit 1 when its check was declared, exit 0 on tree [0-9a-f]{12}\)$/m);
  // a fix, once recorded, stays: a miss that comes back is a new escape
  r = wl(s, 'escape', 'E-1', '--fix', 'WP-1/R2');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^wl: E-1 already has a fix \("WP-1\/R1"\); a fix, once recorded, stays/);
  r = wl(s, 'escape', 'E-1', '--fix', 'WP-1/R1');
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'E-1 already has that fix (no change).']);
  // refusals say what to do
  for (const [args, msg] of [
    [['escape'], /^wl: wl escape needs what the owner found: wl escape "<what the owner found>"$/],
    [['escape', 'E-1'], /^wl: to record what stops E-1 recurring: wl escape E-1 --fix WP-n\/Rn \(the requirement tied to it when its check was declared: wl req WP-n "<what must hold>" --check "<command>" --escape E-1\)$/],
    [['escape', 'E-9', '--fix', 'x'], /^wl: no escape E-9/],
    [['escape', 'something', '--fix'], /^wl: --fix needs a value$/],
    [['escape', 'something', '--fix', ' '], /^wl: --fix needs the requirement that proves the fix: --fix WP-n\/Rn$/],
    [['escape', 'something', '--owner', OK], /^wl: an escape closes as fixed only by proof/],
    [['escape', 'E-1', '--owner', OK], /^wl: an escape closes as fixed only by proof/],
  ]) {
    const x = wl(s, ...args);
    assert.equal(x.code, 1, args.join(' '));
    assert.match(x.stderr.trim(), msg);
  }
  // secrets are masked, as everywhere
  r = wl(s, 'escape', 'the log printed s\u006b-abcdefghijklmnop1234 in full');
  assert.ok(r.stdout.startsWith('E-3 recorded, open: "the log printed «masked» in full"'), r.stdout);
  assert.doesNotMatch(wl(s, 'stats').stdout + fs.readFileSync(s.p.file, 'utf8'), /s\u006b-abcdefghijklmnop1234/);
  // wl status --json includes the escapes
  const j = JSON.parse(wl(s, 'status', '--json').stdout);
  assert.deepEqual(j.escapes.map(({ id, what, fix, open }) => ({ id, what, fix, open })), [
    { id: 'E-1', what: found, fix: 'WP-1/R1', open: false },
    { id: 'E-2', what: 'WP-1 closed though no test ran', fix: 'WP-1/R2', open: false },
    { id: 'E-3', what: 'the log printed «masked» in full', fix: null, open: true },
  ]);
  assert.ok(j.escapes.every((e) => e.session === S && !Number.isNaN(Date.parse(e.at))));
  assert.deepEqual(j.escapes.map((e) => e.fixed_at === null), [false, false, true]);
  // the ledger's hash chain holds, and help lists the command
  assert.equal(wl(s, 'audit').code, 0);
  assert.match(wl(s, 'help').stdout, /^ {2}wl escape "<what the owner found>" /m);
});

test('R6: the same words are the same escape only from the same session within 10 minutes', async () => {
  const { recordEscape } = await import('../lib/model.js');
  const L = emptyLedger();
  const what = 'R2 passed but the screen was blank';
  assert.equal(recordEscape(L, at(0), { what }).escape.id, 'E-1');
  assert.equal(recordEscape(L, at(5 * 60_000), { what: '  r2 PASSED but the screen was blank ' }).noop, true);
  // a fix given with the same words fixes that escape (here a requirement, proven by the caller's check of it: WP-5/R12)
  const proof = { req: 'WP-1/R1', check: 'npm test', red: { exit: 1 }, green: { exit: 0 } };
  const f = recordEscape(L, at(6 * 60_000), { what, fix: 'wp-1/r1', prove: () => proof });
  assert.deepEqual([f.escape.id, f.escape.fix, f.escape.proven, f.fixed], ['E-1', 'WP-1/R1', true, true]);
  // and words fix nothing, with the owner's words or without (WP-13/R12)
  assert.throws(() => recordEscape(L, at(7 * 60_000), { what: 'another miss', fix: 'an observed check of the screen' }), /an escape closes as fixed only by proof/);
  assert.throws(() => recordEscape(L, at(7 * 60_000), { what: 'another miss', fix: 'an observed check of the screen', owner: 'close it' }), /an escape closes as fixed only by proof/);
  assert.equal(L.escapes.length, 1);
  // later, or from another session, it is another miss
  assert.equal(recordEscape(L, at(11 * 60_000), { what }).escape.id, 'E-2');
  assert.equal(recordEscape(L, { ...at(11 * 60_000), session: 'another-session' }, { what }).escape.id, 'E-3');
  assert.deepEqual(L.escapes.map((e) => [e.id, !!e.fix]), [['E-1', true], ['E-2', false], ['E-3', false]]);
  assert.equal(L.seq.escape, 3);
});
