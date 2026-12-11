// The copies of wl (WP-5/R35, R36, R38, R39): the copy that runs a session's hooks, recorded in the
// session's ledger record, and the copy that runs a wl command in that session. A published plugin puts
// a second copy of wl beside a checkout's (or an older plugin version stays in Claude Code's cache), and
// two versions against one ledger disagree: about which passes count (the check runner) and about a
// ledger format the older one doesn't know (docs/publishing-plan.md, item 5).
//
// One version number: package.json's "version", SemVer 2.0.0. scripts/sync-plugin.mjs writes it into
// lib/version.js, the constant every copy of wl takes its version from, and into the plugin's
// package.json, its manifest and its marketplace entry; --check fails when any of them differs. No
// copy of wl reads package.json for its version (WP-5/R39). `wl version` prints this copy's version,
// check runner, ledger format and folder, and fails, saying why, when the constant is not a SemVer
// 2.0.0 version. lib/semver.js is the one parser of versions, for the sync and for every copy.
// lib/version.js is taken as a module namespace (`import * as`), so one that exports no VERSION (an
// empty file included), or a VERSION that is not a string, reads as "version unknown", the can't-tell
// path below, never a load failure (WP-5/R40). Two cases still break, and with them every wl command
// and hook of that copy, before any of its code runs: a lib/version.js that is not valid JavaScript
// (one cut off part way through a write, say), and a missing lib/version.js. The sync writes the file
// through a temporary file and a rename, which is what keeps an interrupted write from leaving either.
//
// The record (WP-5/R38, the owner's A-102: "Stop guessing from PATH"): every hook that updates its
// session's record (the session start, a prompt, an answer, the Stop; lib/hooks.js touch) writes the copy
// running it there, `copy: {version, runner, format, root}`: the version as lib/version.js holds it, the
// check runner and ledger format its code holds, the root by its real path. It rides the write the hook
// makes anyway, and no file is read for it: the version was package.json's, read inside the hook's
// ledger update, where a slow read could run the hook out of time (WP-5/R39). Nothing is spawned or
// waited for, and PATH is not looked at. So the record names the copy that ran the session's latest
// hook, the one its Stop judges with; a session that started before this version gets it at its next
// hook. A session a test or eval harness forces to count as attended records it too.
//
// The comparison (lib/cli.js, compareWithRecord): a wl command run in an attended Claude Code shell
// (CLAUDE_CODE_SESSION_ATTENDED=1, which Claude Code sets in the agent's shell) finds its session as wl
// does (CLAUDE_CODE_SESSION_ID, WL_SESSION, or this process's latest session), and compares itself
// with the copy recorded there, in a record a hook wrote. Every hook marks the record `attended: true`;
// a record only wl commands made (lib/model.js touchSession) is false, and is taken as no record: no
// hook of the session ran in this ledger (WP-5/R39).
// - the same version, check runner and ledger format, in this copy's folder or another: nothing said,
//   but for a record of this copy's own folder and a ledger newer than this copy knows (a newer wl
//   elsewhere wrote it), where this folder's advice is given all the same, as below (WP-5/R42);
// - this copy's folder with another check runner or ledger format: the record is from before the wl in
//   the folder changed in place (an update or a rollback). A command that records is refused, saying
//   so, until the session's next hook records the copy again; one that reads runs (WP-5/R39). Where the
//   ledger is in a newer format than this copy knows (a rollback after a newer wl wrote it), no hook
//   records the copy again, as the session's hooks run this folder's wl and refuse that ledger too: it
//   says to restore the newer wl in this folder instead (WP-5/R40);
// - this copy's folder with another version only: said, and the command runs (WP-5/R39);
// - another folder at another version, with the same check runner and ledger format: a notice on stderr
//   naming both copies and which is older (SemVer 2.0.0's precedence), and the recorded copy's wl to run
//   in its place, quoted where a shell would split it; the command runs;
// - another folder with another check runner or ledger format: a command that records is refused with
//   that notice (what it recorded would not be judged the same way by the Stop), one that only reads
//   runs with it;
// - a record that names no copy, or one that can't be read, which includes a version on either side
//   that is not SemVer 2.0.0 (none, null, malformed, or not a string: WP-5/R39): can't tell, with why;
//   a command that records is refused, as the ledger fails closed, one that reads runs.
// A ledger in a newer format than this copy knows refuses a command that records before any of this
// (lib/store.js, WP-14/R5). Where the record names a copy in another folder that knows that format,
// the refusal ends with the comparison's recovery line: that copy's wl to run, and docs/onboarding.md
// step 3 (WP-5/R39); where it names this copy's folder, the line is the folder's advice the
// comparison gives, as wl ready says it: to restore the newer wl in this folder (WP-5/R40), or to
// update it to one that knows the format, whatever format the record names (WP-5/R41: after another
// session upgraded the shared ledger, the record's own format is below it too), and whether or not the
// record's numbers differ from this copy's (WP-5/R42). The ledger's format
// is read once (lib/cli.js), and that one value
// is the format the refusal names, the one the line is chosen by, and the one the comparison is given,
// so another wl upgrading the ledger meanwhile can't make them disagree (WP-5/R40).
// The commands that only read are lib/cli.js's READS (status, ready, render, stats, audit without
// --ack, report without --write). `wl version` and `wl help` don't look at the ledger, and say nothing
// of the record. Which copy is older goes by SemVer's precedence (section 11: a numeric pre-release
// identifier ranks below an alphanumeric one, those compare in ASCII order, a shorter set ranks lower
// when all else is equal), then by check runner, then by ledger format.
//
// Limits:
// - No session, or an unattended shell (a terminal of the owner's, `claude -p`, an agent that strips
//   the variable): nothing is compared, and nothing said. Nor is a session with no record in this
//   ledger, or with only a record wl commands made: its hooks never ran here (V4: the comparison needs
//   Claude Code's attended mark).
// - A record that names no copy is can't tell, and refuses writes: a session whose hooks are run by a wl
//   older than this check, until those hooks are updated, or one whose hooks have not run since this
//   version came, until its next hook. So is a record whose version is null: the copy that ran its hooks
//   couldn't say its own (a lib/version.js with no version, or, for a hook of WP-5/R38, a package.json
//   it couldn't read), until that copy is fixed or updated.
// - A lib/version.js that is not valid JavaScript, or a missing one, stops every wl command and hook of
//   its copy at load, before anything here runs, so nothing is said or compared (WP-5/R40). The sync's
//   write through a temporary file and a rename keeps an interrupted sync from leaving one; a hand edit
//   or a deleted file is not caught.
// - A change in place between two hooks (the folder's wl updated or rolled back) refuses commands that
//   record until the session's next hook, even where the hooks would now run what the command runs: the
//   record can't show which code they will run.
// - V2. A session that started before a plugin update keeps running the older copy's hooks (Claude Code
//   keeps an older version's folder while a process uses it, until /reload-plugins or a restart). Its
//   record names that copy, so a newer command in it says so; nothing tells another session.
// - V3. Two copies at one version, check runner and ledger format can differ in other code (changes not
//   yet released under a new version, or code edited without a sync): they are not told apart.
// - V5. What this takes from Claude Code (the attended mark and the session id in the agent's shell, seen
//   in this Mac's sessions; a plugin's bin/ on the agent's PATH and its cache keyed by version, read in
//   Claude Code 2.1.326's code and docs) was not run as a plugin install here (docs/capabilities.md).
// - V6. A cached release takes new files only when its version changes (`claude plugin update` copies
//   nothing while it is unchanged): every release changes it. Nothing here compares a release with the
//   one before it.
// - The record names the copy that ran the session's latest hook. Were two copies to run one session's
//   hooks (a project's hooks and the plugin's, which the README says not to combine), it would name
//   whichever ran last.
// - Messages spell wl as WL_CMD, else this copy's full path (quoted): no PATH lookup decides it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// as a namespace: a VERSION it doesn't export reads as undefined, "version unknown", not a link error (WP-5/R40)
import * as constant from './version.js';
import { compareVersions, isSemVer } from './semver.js';

/** This copy's folder: the one that holds its bin/ and lib/. */
export const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Where this copy's version is: the constant scripts/sync-plugin.mjs writes from package.json. */
const VERSION_FILE = path.join(SELF_ROOT, 'lib', 'version.js');

/** A path as a shell reads it back: as it is when every character is safe, else in single quotes. */
export const shellQuote = (p) => (/^[A-Za-z0-9_./@%+=:,-]+$/.test(p) ? p : `'${String(p).replaceAll("'", "'\\''")}'`);
/** A value as a message quotes it: as JSON, cut at 80 characters (a damaged record can hold anything). */
function quoted(v) {
  let s;
  try { s = JSON.stringify(v) ?? String(v); } catch { s = String(v); } // a BigInt has no JSON
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

/**
 * This copy: its folder, its version as lib/version.js holds it (`versionWhy` says why that is not a
 * version, '' when it is one), and the check runner and ledger format its caller has loaded (`runner`,
 * `format`: lib/evidence.js and lib/store.js export them). No file is read.
 */
export function thisCopy({ runner, format }) {
  const version = constant.VERSION ?? null;
  const versionWhy = isSemVer(version) ? ''
    : version === null ? `${VERSION_FILE} holds no version`
      : `${VERSION_FILE} holds ${quoted(version)}, which is not a SemVer 2.0.0 version`;
  return { root: SELF_ROOT, version, versionWhy, runner, format };
}
/** `wl version`'s line: "wl 0.2.0: check runner 7, ledger format 3, at <folder>". */
export function versionLine(c) {
  return `wl ${c.versionWhy ? '(version unknown)' : c.version}: check runner ${c.runner}, ledger format ${c.format}, at ${c.root}`;
}
/** What a hook records of the copy running it, in its session's record: its version as the constant holds it. */
export function copyRecord(numbers) {
  const c = thisCopy(numbers);
  return { version: c.version, runner: c.runner, format: c.format, root: c.root };
}

/** A copy whose version is SemVer, in words: "wl 0.2.0 (check runner 7, ledger format 3) at <folder>". */
function said(c) {
  return `wl ${c.version} (check runner ${c.runner}, ledger format ${c.format}) at ${c.root}`;
}

/**
 * Which of two differing copies is older: 'self', 'other', or null when that can't be told. By version
 * (both are SemVer by then); where SemVer ranks them equal (build metadata), by check runner, then ledger
 * format.
 */
function olderOf(self, other) {
  const v = compareVersions(self.version, other.version);
  if (v) return v < 0 ? 'self' : 'other';
  if (other.runner !== self.runner) return other.runner > self.runner ? 'self' : 'other';
  if (other.format !== self.format) return other.format > self.format ? 'self' : 'other';
  return null;
}

/** What is wrong with a recorded copy, or '' when it is one a hook of this version writes. */
function unreadable(copy) {
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)) return 'it is not an object';
  if (!Number.isInteger(copy.runner)) return 'it names no check runner';
  if (!Number.isInteger(copy.format)) return 'it names no ledger format';
  if (typeof copy.root !== 'string' || !path.isAbsolute(copy.root)) return 'it names no folder';
  if (copy.version === null || copy.version === undefined) return "it names no version (the copy that ran its hooks couldn't say its own)";
  if (!isSemVer(copy.version)) return `its version, ${quoted(copy.version)}, is not a SemVer 2.0.0 version`;
  return '';
}

const UPDATE = 'docs/onboarding.md step 3 says how to update each kind of install';
const and = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/**
 * This copy compared with the copy recorded in the session's record `rec` (undefined when this ledger
 * has no record of the session): {notice, refuse, refusal}. `notice` is what to say ('' for nothing),
 * without the leading "wl: "; `refuse` says that a command that records must not run; `refusal` is the
 * line the refusal of a ledger in a newer format ends with, chosen with the format `numbers.ledger`:
 * for this copy's own folder, the folder's advice as the notice gives it, to restore the newer wl there
 * or to update it to one that knows the format, whatever format the record names (WP-5/R41); for
 * another folder, that copy's wl to run, where it knows the format; '' otherwise, and where the ledger
 * isn't newer. `numbers` are this copy's check runner and ledger format, and `ledger`, the ledger's
 * format where it is newer than this copy knows (null or absent where it isn't), as the caller read it
 * once. No file is read.
 */
export function compareWithRecord(rec, numbers) {
  const none = { notice: '', refuse: false, refusal: '' };
  // no record of the session here, or one only wl commands made (touchSession leaves attended false;
  // every hook sets it true): its hooks never ran in this ledger, so there is nothing to compare
  if (!rec || rec.attended !== true) return none;
  const ledger = numbers.ledger ?? null;
  const cantTell = (why, run = '', refusal = '') => ({
    notice: `can't tell whether this copy of wl is the one this session's hooks run: ${why}. A command that records is refused until the two can be compared, as the ledger fails closed; one that reads runs. ${run || `Update the copy the hooks run, or start a new session (${UPDATE}).`}`,
    refuse: true,
    refusal,
  });
  if (rec.copy === undefined) return cantTell("this session's record names no copy (its hooks are run by a wl older than this check, or have not run since it came)");
  const problem = unreadable(rec.copy);
  if (problem) return cantTell(`the copy this session's record names can't be read: ${problem}`);
  const hooks = rec.copy;
  const self = thisCopy(numbers);
  const here = hooks.root === self.root;
  const run = here ? '' : `Run ${shellQuote(path.join(hooks.root, 'bin', 'wl'))} in place of wl; ${UPDATE}.`;
  // another folder's copy, named to a refusal of the newer ledger only where it knows that format
  const runIfItKnows = !here && ledger !== null && hooks.format >= ledger ? run : '';
  if (self.versionWhy) return cantTell(`this copy's version is unknown (${self.versionWhy}); this session's hooks run ${said(hooks)}`, run, runIfItKnows);
  const runnerDiffers = hooks.runner !== self.runner;
  const formatDiffers = hooks.format !== self.format;
  const versionDiffers = hooks.version !== self.version;
  const same = !runnerDiffers && !formatDiffers && !versionDiffers;
  // the same copy, or the same numbers (V3): nothing to say, but for this copy's own folder and a ledger
  // newer than it knows, where the folder's advice is given all the same (WP-5/R42)
  if (same && !(here && ledger !== null)) return none;
  if (here) {
    // this copy's own folder: with other numbers, a hook recorded it before the wl there changed in place
    const was = [];
    const now = [];
    if (versionDiffers) { was.push(`version ${hooks.version}`); now.push(`version ${self.version}`); }
    if (runnerDiffers) { was.push(`check runner ${hooks.runner}`); now.push(`check runner ${self.runner}`); }
    if (formatDiffers) { was.push(`ledger format ${hooks.format}`); now.push(`ledger format ${self.format}`); }
    const before = same
      ? `this session's record names this copy, ${said(self)}`
      : `this session's record is from before the wl in this copy's folder changed in place (an update or a rollback): it names ${self.root} with ${and(was)}, and this copy, there now, has ${and(now)}`;
    if (ledger !== null) {
      // a ledger newer than this copy knows: the session's hooks run this folder's wl, and refuse it
      // too, so no hook records the copy again (WP-5/R40); what helps is a wl there that knows it.
      // The refusal of a command that records ends with the same advice, whatever format the record
      // names (WP-5/R41: after another session upgraded the ledger, the record's is below it too), and
      // where the record is this very copy (WP-5/R42: a newer wl elsewhere wrote the ledger)
      const restore = hooks.format >= ledger
        ? `Restore the newer wl in this folder (${self.root}): this session's record names it at wl ${hooks.version}, which knows format ${ledger}; ${UPDATE}.`
        : `Update the wl in this folder (${self.root}) to one that knows format ${ledger}; ${UPDATE}.`;
      const hooksToo = same
        ? "the session's hooks, which run this copy, refuse to write it too"
        : "the session's hooks, which run this folder's wl, refuse to write it too, so none of them records the copy again";
      return {
        notice: `${before}. This ledger is format ${ledger}, newer than this copy knows, and ${hooksToo}. ${restore} Until then a command that records is refused; one that reads runs.`,
        refuse: true,
        refusal: restore,
      };
    }
    const next = "The session's next hook (this turn's Stop, or the next prompt) records the copy again";
    if (!runnerDiffers && !formatDiffers) return { notice: `${before}. ${next}. The check runner and ledger format are the same, so the command runs.`, refuse: false, refusal: '' };
    return { notice: `${before}. ${next}; until then a command that records is refused, as what the session's hooks run can't be told from the record; one that reads runs.`, refuse: true, refusal: '' };
  }
  const both = `This is ${said(self)}; this session's hooks run ${said(hooks)}`;
  const older = olderOf(self, hooks);
  const which = older === 'self' ? 'This copy is older' : older === 'other' ? 'The copy the hooks run is older' : "Which is older can't be told from them";
  if (!runnerDiffers && !formatDiffers) {
    return { notice: `this copy of wl is not the one this session's hooks run. ${both}. They judge passes by one check runner and read one ledger format, but their code differs. ${which}. ${run}`, refuse: false, refusal: runIfItKnows };
  }
  const why = [];
  if (runnerDiffers) why.push('they judge passes by different check runners, so the Stop would hold what this copy records as stale');
  if (formatDiffers) why.push(`they read different ledger formats: the one that knows formats up to ${Math.min(self.format, hooks.format)} refuses the ledger once the other has written it in format ${Math.max(self.format, hooks.format)}`);
  return {
    notice: `this copy of wl is not the one this session's hooks run. ${both}. ${why.join('; and ')}. ${which}. A command that records is refused; one that reads runs. ${run}`,
    refuse: true,
    refusal: runIfItKnows,
  };
}
