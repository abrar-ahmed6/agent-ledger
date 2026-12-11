// The check runner's version guard (WP-14/R1, R3): what tests/review39-round21.test.js and
// tests/review40-round22.test.js share. Not a test file.
//
// CHECK_RUNNER (lib/evidence.js) is the version of the code that runs a check and decides its
// result. RUNNER_PARTS names that code, declaration by declaration, and RUNNER_HASH holds its hash
// per version. A change to any of it fails review39 until CHECK_RUNNER is bumped and the map
// edited, and an edit to this file is flagged at verify and close ("existing tests changed").
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVIDENCE_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'evidence.js');
// A part written 'store.js:<name>' is a top-level declaration of lib/store.js that lib/evidence.js
// imports (round 30, WP-14/R13 (a)): read from that file as it is on disk, and hashed with the rest.
export const STORE_JS = path.join(path.dirname(EVIDENCE_JS), 'store.js');
const IMPORTED = /^store\.js:(.+)$/;

// Every top-level declaration of lib/evidence.js that decides what a check's run is recorded as:
export const RUNNER_PARTS = [
  // how the command runs: the shell, its flags, its output, the time limit; and what its end is
  // recorded as (the exit code, 124 for a timeout, 128 + n for a signal, 1 when it could not start)
  'SHELL', 'RUN_TIMEOUT_MS', 'runCheck',
  // pass or fail, from a run: its exit, zero tests, --min-tests, --expect
  'runVerdict', 'ranZero', 'shortfall',
  // reading the output: every line of it, up to a size and a line length
  'outputFacts', 'eachLine', 'cleanLine', 'ANSI', 'MASK_CHUNK', 'MASK_MAX',
  // --expect matching
  'expectReader', 'EXPECT_LINE_MAX',
  // test counting: the runners' summaries, and the files node:test reports as tests
  'testCounter', 'SUMMARY_MAX', 'ranIn', 'fileName', 'isTestPath', 'TEST_DIR', 'TEST_FILE', 'SCRIPT', 'NODE_TEST_NAME',
  'NODE_TEST', 'TAP_RESULT', 'TAP_EMPTY_PLAN', 'TAP_PLAN', 'TAP_SUBTEST', 'TAP_SUITE', 'SPEC_RESULT', 'SPEC_SUITE',
  'XCTEST', 'SWIFT_TESTING', 'SWIFTPM_NONE', 'JEST', 'JEST_NONE', 'VITEST', 'VITEST_NONE',
  // Round 22 (WP-14/R3): the way from a check's declared terms to its verdict, which the list
  // stopped short of. Ten additions:
  // the terms (--min-tests, --expect) as the requirement holds them, handed to the baseline and to the check
  'termsOf',
  // the two that start a check with those terms, and the run on the snapshot that hands them to runCheck
  'recordBaseline', 'verifyRun', 'runOnSnapshot',
  // a baseline's record: the terms it was judged by, and passed or not
  'judgedBy', 'baselineFrom',
  // why a run of zero tests is no pass (wl verify takes a pass from an empty reason)
  'zeroWhy',
  // whether a recorded baseline is the current check's, by its terms, and red or passing; and the runner a record names
  'baselineOf', 'baselineKind', 'runnerOf',
  // Round 23 (WP-14/R5): where the command runs and what it sees, which the list ruled out as
  // "which code the check sees". Either can flip a verdict on the same tree (the same command
  // passes in one directory and fails in another; a check passes only through a linked
  // dependency), so they are the runner's. Twenty-four additions:
  // the directory a check is recorded and run in, and the test both runs make that it is there
  'checkDirFor', 'isDir',
  // the snapshot's checkout the check runs in: no hooks, never sparse, its bytes compared with the
  // checkout's, node_modules linked in from the checkout
  'inSnapshot', 'linkNodeModules', 'rawEntries', 'bytesDiffer',
  // the snapshot of the code itself, and the fingerprint a pass is bound to and judged stale by
  'snapshot', 'gitTree', 'diskTree', 'statusEntries', 'indexFlags', 'isAttrFile', 'byteRisks', 'convertingAttrs', 'BYTE_ATTRS',
  'unreadLine', 'UNREAD', 'SNAP_ID', 'C_LOCALE',
  // git as all of those call it: its environment, its time limit, and what a failure is taken as
  'gitRaw', 'gitOut', 'gitTry', 'GIT_TIMEOUT_MS', 'configEnv',
  // WP-15/R8 (3 Dec 2026): the snapshot's first git call, and what its failure is taken as: outside
  // git only when git said so, unknown with the error otherwise. One addition:
  'whereIs',
  // WP-15/R11: checkDirFor's own first git call, through whereIs: null outside git, a throw when git did not say
  'topOf',
  // Round 30 (WP-14/R13 (a)): what whereIs imports to decide "outside git" or "git did not say",
  // which decides whether a check's directory lookup and its snapshot throw, are unknown or go on.
  // From lib/store.js. Since runner 5 (WP-15/R14, the owner's cut A-68) it is git's own words
  // alone, so one part: dotGitAbove and ceilings (round 30), physical and dirsUp (round 31) were
  // wl's own look for a .git where git gave no answer; nothing in the runner names them now.
  'store.js:saysOutsideGit',
];

// Not listed, on purpose, each with why. Every top-level declaration of lib/evidence.js that a
// listed part names is either listed too or named here (review40 checks it): a new helper on the
// path can't be missed without someone deciding which it is.
const AFTER = 'what is kept and shown of a run, after its result';
const WORDS = 'words for a message or the log: no result is read from them';
const EDITS = 'the "existing tests changed" flag: shown, and it decides nothing';
// Round 23 (WP-14/R5) audited this list: whatever can change where or how the command runs, or
// what it sees, moved to RUNNER_PARTS (checkDirFor, isDir, snapshot, inSnapshot, gitTree were
// here as "which code and directory the check sees"). What stays is kept or shown after a
// result, is the version or a clock, or is words.
export const NOT_RUNNER = {
  maskedTail: AFTER,
  toolVersions: AFTER,
  outsideSnapshot: 'what a check could use beside its snapshot, recorded with the evidence and shown: it is made after the checkout is prepared and changes nothing in it',
  submodulesIn: 'the submodule paths outsideSnapshot records: read from the checkout, shown, and nothing is done with them',
  CHECK_RUNNER: 'the version itself: RUNNER_HASH is keyed by it',
  NO_COUNT: 'the words of a note; that no count was recognised is tests.ran being null',
  fresh: 'the clock a record is stamped with',
  sha: WORDS,
  baselineWords: WORDS,
  emptyFilesText: WORDS,
  editsStart: EDITS,
  sameStart: EDITS,
  testEdits: EDITS,
};
// Outside lib/evidence.js, and so outside the hash: lib/model.js (setCheck and addReq store the
// terms and bump the contract version when they change; recordVerified turns the verdict into the
// requirement's state), lib/cli.js (the flags, and the call of checkDirFor that hands wl req the
// directory to record: the helper is hashed, its caller there is one line), lib/budget.js
// (timeoutFor, which only shortens a git call inside a hook: a check never runs in one),
// lib/mask.js, and lib/store.js's gitFailure (the words of a failed git call, for the message).
// lib/store.js's saysOutsideGit is in the hash since round 30 (with dotGitAbove, ceilings, physical
// and dirsUp until runner 5 stopped calling them). The guard runs from the terms as the requirement
// holds them, and from the directory and the snapshot the check runs in, to evidence.satisfied and
// baseline.passed.

// version → sha256 of those declarations (the failing test prints the new one). Which of two
// things to do when it fails:
// - the edit can change a verdict (how a check runs, what its end is recorded as, how its output
//   is read, what its terms are, pass or fail): bump CHECK_RUNNER in lib/evidence.js and add the new
//   version's hash here. Every earlier pass is then stale once, and runs again.
// - the edit can't change a verdict (a message, a comment, a rename, something verifyRun or
//   recordBaseline does beside the check): keep the version and replace its hash here, and say in
//   the commit why no verdict can change. verifyRun and recordBaseline are hashed whole, so this
//   is the usual case for them.
// Round 22 replaced 2's hash without a bump: the runner's code did not change, the list grew.
// So did round 23, for the same reason (and verifyRun and recordBaseline gained a first line that
// refuses a ledger in a newer format before anything runs: beside the check, no verdict changes).
// WP-15/R8 and R10 (the silent-fallback audit, 3 Dec 2026) replaced 2's hash without a bump too.
// What changed in the hashed code, and why no recorded pass can change:
// - snapshot: its first git call goes through whereIs (new, listed); gitTry also returns
//   spawnSync's result. Where git answers, the snapshot is the same, byte for byte. Where that first
//   call fails, the snapshot was "outside git" (no tree) and is now "unknown, with the error" (no
//   tree either): a pass recorded then had no tree, and close never credited one without a tree.
// - byteRisks: a failed `git var -l` is a risk of its own, so the raw bytes are compared. Where
//   git var answers, the risks are the same; where it failed, a pass is now refused or bound to
//   the raw bytes as well: stricter, on a path where git was failing.
// No pass made with a working git is judged differently, so nothing has to run again.
// WP-15/R11 replaced it once more, for the same reason: checkDirFor asks through topOf (new,
// listed), which throws where git did not say which checkout the directory is in. It answered
// null there, which verifyRun and recordBaseline took as the checkout's root. Where git answers,
// the directory is the same. Where it failed, the check now does not run at all: a throw can't
// turn a result green, and no pass is recorded by it.
// Round 30 (WP-14/R13 (a), findings N4 and N6) did not accept that: version 2's results changed on
// failure paths. A failed directory lookup once ran the check at the checkout's root and now
// throws, and the same command can exit 1 at the root and 0 in its directory; a failed `git var -l`
// once skipped the byte comparison and now requires it. A red made by the old 2 and a green made
// by the new 2 on the same tree were credited as a pair. So the runner is 3: every pass and
// baseline made by 2 is stale once and runs again. 3's hash also covers the imported logic that
// decides those failure paths (store.js saysOutsideGit, dotGitAbove, ceilings). 2's entry stays as
// the record of the last hash it had, over the list as it was then (without the three imports).
// 3's hash was finalized before any evidence was recorded under 3: it includes dotGitAbove walking
// the physical path as well as the lexical one (WP-15/R12 (b), round 30's N5), the one fix of that
// round inside the runner's parts. Any later change to a part is a bump to 4.
// Round 31 (WP-15/R13) is that bump: the runner is 4, in one commit with every change to a part.
// - dotGitAbove walks the physical path only, through dirsUp and physical (new, listed): a cwd
//   written link/.. is the parent of the link's target, as the OS takes it, where 3 took the
//   link's own folder. With git giving no answer, "outside git" and "git did not say" can swap
//   for such a cwd, and with them whether a check's directory lookup throws or its snapshot is
//   unknown.
// - snapshot: a read of HEAD that fails otherwise than git's quiet "no commit yet" (exit 1) makes
//   the snapshot unknown, with the error, before the tree is read and again after it. 3 took any
//   failure as no commit yet and went on to a tree with no HEAD.
// Both change what a run is recorded as on a failure path, so every pass and baseline made by 3
// is stale once and runs again. No part may change after this commit without a bump to 5.
// A-68 (WP-15/R14, the owner: "Cut rare features") is that bump: the runner is 5, in one commit
// with every change to a part.
// - snapshot: a read of HEAD that exits 1 and says something on stderr ("cannot read HEAD:
//   Permission denied") is a failure, and the snapshot unknown. Only git's quiet exit 1 is "no
//   commit yet". 4 took every exit 1 as no commit yet and went on to a tree with no HEAD
//   (round 32's P1: a review waived).
// - saysOutsideGit, and whereIs which calls it: "outside git" is git's own "not a git repository
//   (or any of the parent directories)" and nothing else. A git that is missing or was killed is
//   an error wherever it happens (4 took it as outside git where it found no .git above), and so
//   is a .git naming a repository that is not there. wl no longer looks for a .git itself:
//   dotGitAbove, ceilings, physical and dirsUp left the list (4's entry is the hash over the list
//   with them).
// Both change what a run is recorded as on a failure path, so every pass and baseline made by 4
// is stale once and runs again. No part may change after this commit without a bump to 6.
// Round 33 (WP-15/R16 (a)) is that bump: the runner is 6, in one commit with every change to a part.
// One part changes:
// - saysOutsideGit: "outside git" is exit 128 with git's whole discovery line, "fatal: not a git
//   repository (or any of the parent directories): .git", as all git said, and never with GIT_DIR
//   set in the environment (git does not look then). 5 looked for the phrase anywhere in what git
//   said, so a GIT_DIR naming a path that holds the phrase ("fatal: not a git repository:
//   '<path>'", a failed lookup) read as outside git: a check's directory lookup went on where it
//   now throws, and its snapshot was "outside git" where it is now unknown, with the error
//   (round 33's P1: a review waived). whereIs, which calls it, is as it was.
// It changes what a run is recorded as on a failure path, so every pass and baseline made by 5 is
// stale once and runs again. No part may change after this commit without a bump to 7.
// Round 34 (WP-15/R17, the owner's A-72) is that bump: the runner is 7, in one commit with every
// change to a part. Two parts change:
// - whereIs: it hands saysOutsideGit what git wrote to stderr, not gitTry's trimmed copy. 6 trimmed
//   it first, so git's discovery line with padding (a blank line after it, a space before it),
//   which the exact matcher refuses, read as outside git on this path: a check's directory lookup
//   went on where it now throws, and its snapshot was "outside git" where it is now unknown, with
//   the error (round 34's P1: a review waived). gitTry is as it was, and so is every other caller.
// - saysOutsideGit: never with GIT_COMMON_DIR or GIT_OBJECT_DIRECTORY set in the environment, as
//   with GIT_DIR. With either naming what is not there, git 2.55 refuses the .git it found and
//   says its whole discovery line in an intact checkout (measured; GIT_WORK_TREE says something
//   else, a failed lookup already): 6 took that as outside git (round 34's other P1).
// Both change what a run is recorded as on a failure path, so every pass and baseline made by 6 is
// stale once and runs again. No part may change after this commit without a bump to 8.
export const RUNNER_HASH = {
  2: '28e2eaecfc7f0e4f69128727f971713858f07e2fd1da737c64f975b44f6fcce7',
  3: '23b7b0de95f438580c5116b01259d3adb78643c9138bc74da67f77b99680013f',
  4: '19644ccb63dc57f185aeb71d5664e542645fe041e15ca1656c7e13b349903d62',
  5: 'bb381f55250a6122ecb2f550600b311c47e6d88d1266b3d2a978516b8e97d410',
  6: '44bb5663a83be2916c6fc4aa722c2d6fb382785b732a4d41d608181e6a8a40b7',
  7: '87ed2bb6f32ec826a938bea065266541d1673bf4965b9fc8a3907ad6f93e5dee',
};

const DECLARED = /^(?:export )?(?:async )?(?:function\*?|const|let|class) ([A-Za-z_$][\w$]*)/;

/** The names lib/evidence.js declares at its top level, in the file's order. */
export function declared(src) {
  return src.split('\n').map((l) => DECLARED.exec(l)?.[1]).filter(Boolean);
}

/** The source of the top-level `function` or `const` called `name` in `src`: its first line to its closing line. */
export function declaration(src, name) {
  const from = IMPORTED.exec(name);
  if (from) return declaration(fs.readFileSync(STORE_JS, 'utf8'), from[1]);
  const lines = src.split('\n');
  const i = lines.findIndex((l) => new RegExp(`^(?:export )?(?:function|const) ${name}\\b`).test(l));
  assert.notEqual(i, -1, `lib/evidence.js has no top-level ${name}: a renamed or removed part of the check runner needs RUNNER_PARTS, RUNNER_HASH and CHECK_RUNNER looked at`);
  let j = i;
  if (/^\s/.test(lines[i + 1] ?? '') || /^[}\])]/.test(lines[i + 1] ?? '')) {
    j = i + 1;
    while (j < lines.length - 1 && !/^[}\])]/.test(lines[j])) j++;
  }
  return lines.slice(i, j + 1).join('\n');
}

/** The hash of `parts` as `src` declares them. */
export const runnerHash = (src, parts = RUNNER_PARTS) => crypto.createHash('sha256').update(parts.map((n) => declaration(src, n)).join('\n')).digest('hex');

/** The other top-level declarations of `src` that the declaration of `name` names in its code (comments left out). */
export function namedIn(src, name, all = declared(src)) {
  const code = declaration(src, name).replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|\s)\/\/.*$/, '')).join('\n');
  // not a property of something else (`o.name`), but a spread is the name itself (`...name`)
  return all.filter((n) => n !== name && new RegExp(`(?<![\\w$])(?<!(?<!\\.\\.)\\.)${n.replace(/\$/g, '\\$')}(?![\\w$])`).test(code));
}
