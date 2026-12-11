#!/usr/bin/env node
// sync-plugin.mjs
// sync-plugin.mjs --check
// Copies bin/, lib/, skills/ and package.json into ./plugin so it is self-contained: claude plugin
// eval loads the plugin directory on its own, and an install from GitHub copies only that directory
// into Claude Code's plugin cache. The copies in ./plugin are committed for that install (WP-5/R4);
// they are generated, never edited.
// It takes no target (WP-5/R47, the owner's A-115, "Remove both, one round"): it builds ./plugin only,
// and any argument but --check, alone, is refused before anything is read or written. A copy of the
// plugin elsewhere is made by copying ./plugin's files.
// One version number (WP-5/R35): package.json's "version" is written into lib/version.js, the
// constant every copy of wl takes its version from (WP-5/R39: `wl version` prints it and the hooks
// record it, so no hook reads a file for it), into the plugin's manifest (.claude-plugin/plugin.json)
// and into its entry in .claude-plugin/marketplace.json; the plugin's package.json and
// its lib/version.js are copies. lib/version.js is generated, never edited. Claude Code keys its
// plugin cache by this version, and `claude plugin update` copies nothing while it is unchanged, so
// every release changes it. A package.json with no version, or one outside SemVer 2.0.0's grammar
// (semver.org: no leading zeros, no empty identifiers; WP-5/R36; lib/semver.js, the one parser every
// copy of wl uses too), is refused before anything is written or checked, even when every file agrees
// on it. Both JSON files are written as JSON.stringify(…, null, 2). A refusal goes to stderr:
// install.sh sends a sync's output to /dev/null.
// Build beside, then swap (WP-5/R43, the owner's choice after Codex round 44). A sync builds the whole
// new copy in a folder beside ./plugin (.plugin.sync-<pid>-<rand>.tmp): bin/, lib/ (with
// the generated lib/version.js), skills/ and package.json from the sources, each file with its source's
// mode (bin/wl and bin/wl-stop-guard always executable), and what the plugin alone holds (its manifest,
// with the version, its hooks, its evals, local eval results included, and every folder of these, empty
// ones too: WP-5/R44) carried over from the current plugin/, as they have no other source: read once,
// into memory (each file's bytes and mode, and the folders), and the build is made and checked from that
// read (WP-5/R45). A source
// folder that is missing or can't be listed refuses the sync, naming it, so it never empties a copy. It
// then checks the build before anything else changes: its hooks are in the plain form, and the entry
// points they run are regular files with the execute bit (a folder's search bit is no command; the same
// check runs in --check, and before a sync with nothing to change ends: WP-5/R44), the versions inside
// it agree with package.json's, read again, and it matches the sources as --check judges them, read
// again. The plain form (WP-5/R47, the owner's A-115): hooks.json is parsed as JSON, only its "command"
// strings are hook commands (WP-5/R46), and each must be "${CLAUDE_PLUGIN_ROOT}/<path>", double-quoted,
// where <path> holds no ", \, $, backquote or control character and no empty or .. segment (a space is
// fine), then nothing, or plain words, each after one space (letters, digits and ._:=@%+,/-). The
// program is <path>. Any other form (a redirection, a wrapper such as env, an assignment, a second
// command, node given a file of the plugin, an unquoted path) is refused, naming the command and the
// form: no shell syntax is read. A build
// that fails the check is removed, the sync exits 1 saying why, and nothing else is written. Then the
// sources' generated files (lib/version.js, the marketplace entry) are written, each through a
// temporary file of its own beside it (.<name>.sync-plugin-<pid>.tmp, fsynced) and a rename, and the
// copy is switched: plugin/ renamed aside (.plugin.old-<pid>-<rand>.tmp), the build renamed into
// its place, the old copy removed. A hook so sees the complete old copy or the complete new one, and
// nothing is patched or pruned in place. A plugin/ that already matches its sources is left as it is:
// nothing is built or switched (the sources' generated files are still written where they differ).
// What a sync is made from besides the sources' files (package.json's version, the marketplace as this
// sync would write it, and the plugin's own files, its manifest as this sync would write it) is
// fingerprinted from the very reads the sync builds and writes from, taken right after it reads the
// version (WP-5/R45), and compared again just before each rename: each generated file's, once its
// temporary file is written and fsynced, and the switch's, on each attempt (WP-5/R44). A newer version
// refuses at once. A difference, or a file that can't be read, is read again for up to about 2 s, with
// short pauses, where it may be found again in place: another sync of the same sources moves plugin/
// aside and removes the copy it moved, but changes nothing plugin/ holds (WP-5/R45). Where the
// difference stays (an edit to the marketplace or to the plugin's own files), the sync removes its
// temporary file and its build, refuses, and says to run the sync again. A generated file it already
// renamed into place stays as it is: it carries package.json's version, which the comparison just
// before its rename confirmed, and another sync may rely on it (WP-5/R45). Another sync publishing the
// same version changes none of it.
// Two syncs at once: each builds its own copy. Where another sync is between its two renames,
// plugin/ is missing: this sync then reads what the plugin alone holds from the copy that sync moved
// aside, puts its own copy in place, and the other, finding the place taken, moves that aside in turn
// and puts its own in; for at most about 2 s, after which it says so and stops, leaving a complete
// copy in place. A refusal during a switch removes the copies this sync moved aside only where a complete
// copy (its manifest, and the entry points hooks.json runs, runnable files) stands in plugin/'s
// place; where nothing stands there, the copy it moved aside last goes back; where something incomplete
// stands there, made by another process between the two renames, the sync refuses at once, keeps the
// complete copy beside it, and names it with the command that restores it (WP-5/R45). A sync killed
// between the two renames of its switch leaves plugin/ missing, its
// old copy beside it: the next sync renames the newest copy that an ended sync moved aside back into
// place, says so, and goes on (WP-5/R44). It then removes the builds, old copies and temporary files a
// sync left once its process has ended, and keeps a running one's (WP-5/R41); --check names them.
// --check changes nothing: it exits 1 and lists every file that a sync would add, change (its bytes or
// its mode) or remove, with the version a manifest, the marketplace entry or a lib/version.js says where
// that is what differs, and every entry point that can't be run; the sources' lib/version.js, and what a
// sync left beside the sources or beside plugin/, are checked first. tests/plugin-package.test.js runs it
// on ./plugin, so a change to the sources fails the tests until the plugin is synced.
// One sync at a time (WP-5/R46: the owner's A-114, "One sync at a time (Recommended)"): two syncs at once
// stop counting as normal use for this developer tool, as this Mac's hooks run the sources, not the copy,
// and what ships is checked byte for byte against the sources by --check, in the tests and CI. So do
// writes into plugin/ by another writer during a sync. What Codex round 46 found there is recorded, not
// prevented: a sync whose final comparison runs while another publishes a newer version, or syncs a
// changed source, can still put its older copy in place over the other's; and a file another writer
// adds to plugin/ after a sync's final comparison has listed its folder is lost with the old copy.
// --check catches the first, a copy that is stale against its sources: in the tests and CI, and in
// install.sh and scripts/eval.sh, which run it right after their sync and stop, installing or
// evaluating nothing, when the copy doesn't match. It can't catch the second: a file another writer
// added, which the switch removed with the old copy, leaves no trace in what --check compares (Codex
// round 47's P3).
// Known limits, rare faults recorded as such under the owner's A-108:
// - between the two renames of a switch, a split second (and again on each retry while another sync
//   switches), plugin/ is missing: a hook starting then finds no plugin;
// - a reader that resolved paths in the old copy just before it is removed, or a hook whose loading of
//   its modules spans the switch, can still read some files from each copy;
// - a change made at the exact moment between the last comparison and its rename is not seen;
// - the sources' bin/, lib/ and skills/ changing after the check (the check refuses a build that no
//   longer matches them), or two syncs of different sources at once, leave one whole copy, of one
//   revision, that may be behind the sources until the next sync;
// - a pid the system has given to another process keeps an ended sync's leftovers until it ends;
// - something another process makes in plugin/'s place in the split second between the two renames of a
//   switch (a folder, say) makes that sync refuse, keeping the complete copy beside it; a later sync, or
//   --check, that finds plugin/ without its manifest beside a complete copy that an ended sync moved
//   aside refuses too, naming that copy and the command that restores it (which moves what stands in
//   plugin/'s place to plugin.incomplete-<pid>, the user's to keep or delete). Nothing is merged on its
//   own (WP-5/R45, the owner's choice).
// Transitional: a sync still running the code from before WP-5/R43 (which wrote files into the plugin
// in place) during an update could write into the copy this sync moved aside, or into the new one,
// until the next sync. This is moot where WP-5/R43 already runs, and the public copy starts after it.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isSemVer } from '../lib/semver.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugin');
const args = process.argv.slice(2);
// no target (WP-5/R47, the owner's A-115): nothing, or --check alone; anything else is refused before
// anything is read or written
if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
  console.error(`sync-plugin.mjs takes no target or other argument (given: ${args.join(' ')}): it builds ./plugin from its sources, and --check checks ./plugin; run it with no argument, or with --check alone: nothing was done`);
  process.exit(1);
}
const checkOnly = args[0] === '--check';

const DIRS = ['bin', 'lib', 'skills'];
const COPIES = [...DIRS, 'package.json']; // what the copy takes from the sources
const RUN = ['bin/wl', 'bin/wl-stop-guard']; // what the hooks run: executable in the copy (the guard: WP-3/R2)
const MANIFEST = path.join('.claude-plugin', 'plugin.json'); // in the plugin
const HOOKS = path.join('hooks', 'hooks.json'); // in the plugin: names its entry points
const MARKET = path.join(ROOT, '.claude-plugin', 'marketplace.json'); // lists ./plugin
const CONSTANT = path.join('lib', 'version.js'); // the version every copy of wl takes, in the sources and in the plugin
// the temporary file of a generated source file's write (WP-5/R42), and an older sync's (WP-5/R40, R41)
const TEMP = /^\..+\.sync-plugin-(\d+)\.tmp$/;
const OLDER_TEMP = /^version\.js\.tmp-(\d+)$/;
const tempPid = (name) => {
  const m = TEMP.exec(name) ?? OLDER_TEMP.exec(name);
  return m ? Number(m[1]) : null;
};
// a build and a copy moved aside, beside plugin/: .plugin.sync-<pid>-<rand>.tmp, .plugin.old-<pid>-<rand>.tmp
const side = (kind) => path.join(path.dirname(PLUGIN), `.${path.basename(PLUGIN)}.${kind}-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`);
const SWITCH_MS = 2000; // how long a switch keeps trying while another sync switches plugin/
// how long a read of what the plugin alone holds, or a comparison, is tried again while another sync of
// the same sources moves the copy around (WP-5/R45), and the pause between tries
const SETTLE_MS = 2000;
const SETTLE_PAUSE_MS = 25;

class Refusal extends Error {}
/** Whether process `pid` is running: kill(pid, 0) fails with ESRCH only for one that has ended (EPERM: another user's, running). */
function running(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms) => Atomics.wait(sleeper, 0, 0, ms);
const shown = (file) => (path.relative(ROOT, file).startsWith('..') ? file : path.relative(ROOT, file));
const oct = (mode) => mode.toString(8);
const jsonText = (o) => `${JSON.stringify(o, null, 2)}\n`;
const refuse = (why) => { throw new Refusal(why); };
function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { refuse(`${shown(file)} can't be read (${e.code ?? e.message})`); }
  try { return JSON.parse(raw); } catch (e) { refuse(`${shown(file)} is not valid JSON (${e.message})`); }
  return null; // not reached: refuse throws
}

/** package.json's version: the plugin's one version number. */
function version() {
  const v = readJson(path.join(ROOT, 'package.json'))?.version;
  if (typeof v !== 'string' || !v) refuse('package.json has no version, the one version number of wl and its plugin');
  if (!isSemVer(v)) refuse(`package.json's version "${v}" is not SemVer 2.0.0 (no leading zeros, no empty identifiers), as Claude Code compares plugin versions by it`);
  return v;
}
/** lib/version.js as a sync writes it: package.json's version, as the constant every copy of wl imports. */
function constantText(v) {
  return `// Generated by scripts/sync-plugin.mjs from package.json's "version": do not edit. Change package.json's
// version, then run node scripts/sync-plugin.mjs; node scripts/sync-plugin.mjs --check fails while this
// file differs. Every copy of wl takes its version from here (wl version, the hooks' record of their
// copy), so no hook reads a file for it (WP-5/R39).
export const VERSION = '${v}';
`;
}
/**
 * `text` into `file` through a temporary file of this process beside it, written and fsynced, then
 * `beforeRename()` (which may refuse), then renamed over it, so a reader finds the old file or the new
 * one (WP-5/R40). A failure removes the temporary file and is thrown.
 */
function writeAtomically(file, text, beforeRename = () => {}) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.sync-plugin-${process.pid}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w', 0o644);
    try {
      fs.writeFileSync(fd, text);
      fs.fchmodSync(fd, 0o644);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    beforeRename();
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
/**
 * A generated source file (lib/version.js, the marketplace), written only where it differs, atomically,
 * with `unchanged()` (what the sync was made from, compared again) just before its rename (WP-5/R44).
 * Once renamed into place it stays, whatever comes next: it carries package.json's version, which that
 * comparison has just confirmed, and another sync may rely on it (WP-5/R45). Returns whether it wrote.
 */
function putSource(file, text, unchanged) {
  let had = null;
  try { had = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (had === text) return false;
  writeAtomically(file, text, unchanged);
  return true;
}
/**
 * The line --check prints for a lib/version.js whose version differs from package.json's; null when
 * its version is not what differs (or it can't be read: then it "differs").
 */
function constantSaid(file, v) {
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const has = /^export const VERSION = '([^'\n]*)';$/m.exec(src)?.[1];
  return has === v ? null : `version: ${shown(file)} says ${has ?? 'none'}, package.json says ${v}`;
}
/** `o` with its version set: in place where it has one, else after its name. */
function withVersion(o, v) {
  if ('version' in o) return { ...o, version: v };
  const { name, ...rest } = o;
  return name === undefined ? { version: v, ...rest } : { name, version: v, ...rest };
}
/** The marketplace entry that lists ./plugin. */
const ours = (p) => typeof p?.source === 'string' && path.resolve(ROOT, p.source) === PLUGIN;
/** What the marketplace holds after a sync: its one entry for ./plugin, with the version, read from the file as it is now. */
function marketText(v) {
  const o = readJson(MARKET);
  const n = Array.isArray(o?.plugins) ? o.plugins.filter(ours).length : 0;
  if (n !== 1) refuse(`${shown(MARKET)} has ${n} entries for ./plugin, where it needs one`);
  return jsonText({ ...o, plugins: o.plugins.map((p) => (ours(p) ? withVersion(p, v) : p)) });
}
/**
 * The line --check prints for a manifest (or, `entry`, the marketplace) whose version differs from
 * package.json's; null when its version is not what differs (or it can't be read: then it "differs").
 */
function versionSaid(file, v, { entry = false } = {}) {
  let o;
  try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const has = entry ? (Array.isArray(o?.plugins) ? o.plugins.find(ours) : undefined)?.version : o?.version;
  return has === v ? null : `version: ${shown(file)}${entry ? "'s entry for ./plugin" : ''} says ${has ?? 'none'}, package.json says ${v}`;
}

/**
 * Every file under base/dir, relative to base, following links, a sync's temporary files apart; and,
 * given `folders`, every folder walked into it, `dir` included. A folder that is missing or can't be
 * listed, or a file that can't be read, refuses the sync, naming it: a source folder that looks empty
 * would empty the copy (WP-5/R43).
 */
function sourceFiles(base, dir, whose, folders = null) {
  const out = [];
  const walk = (rel) => {
    let names;
    try { names = fs.readdirSync(path.join(base, rel)); } catch (e) {
      refuse(e.code === 'ENOENT' ? `${whose} have no ${rel}/` : `${whose}' ${rel}/ can't be listed (${e.code ?? e.message})`);
    }
    if (folders) folders.push(rel);
    for (const name of names) {
      if (tempPid(name) !== null) continue;
      const r = path.join(rel, name);
      let st;
      try { st = fs.statSync(path.join(base, r)); } catch (e) { refuse(`${whose}' ${r} can't be read (${e.code ?? e.message})`); }
      if (st.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk(dir);
  return out;
}
/**
 * Where what `place` holds is read from: `place`, or, while a sync is between the two renames of its
 * switch, the complete copy it moved aside (said once a place); null where neither is there.
 */
const switchingSaid = new Set();
function readableFrom(place) {
  if (fs.existsSync(place)) return place;
  const aside = sideFolders(place).filter((s) => s.kind === 'old' && running(s.pid)).sort((a, b) => b.mtime - a.mtime)[0];
  if (!aside) return null;
  if (!switchingSaid.has(place)) {
    console.log(`${shown(place)} is being switched by another sync (pid ${aside.pid}): what the plugin alone holds is read from the copy it moved aside, ${shown(aside.path)}`);
    switchingSaid.add(place);
  }
  return aside.path;
}
/**
 * What the plugin alone holds, read now into memory (WP-5/R45): `files`, relative path → {bytes, mode},
 * and `folders`, every folder walked into (empty ones included): everything in ./plugin but the copies of
 * bin/, lib/, skills/ and package.json. Read from ./plugin, or from the copy a running sync moved aside.
 * One attempt: a file or folder that can't be read refuses, naming it, and settled() reads again.
 */
function readOwn() {
  const files = new Map();
  const folders = [];
  const take = (from, rel) => {
    const f = path.join(from, rel);
    let st;
    let bytes;
    try { st = fs.statSync(f); bytes = fs.readFileSync(f); } catch (e) { refuse(`${shown(f)} can't be read (${e.code ?? e.message})`); }
    files.set(rel, { bytes, mode: st.mode & 0o777 });
  };
  const walk = (from, dir) => { for (const rel of sourceFiles(from, dir, `the plugin's own files in ${shown(from)}`, folders)) take(from, rel); };
  const everything = (from, keep) => {
    let names;
    try { names = fs.readdirSync(from); } catch (e) { refuse(`${shown(from)} can't be listed (${e.code ?? e.message})`); }
    for (const n of names) {
      if (!keep(n) || tempPid(n) !== null) continue;
      let st;
      try { st = fs.statSync(path.join(from, n)); } catch (e) { refuse(`${shown(path.join(from, n))} can't be read (${e.code ?? e.message})`); }
      if (st.isDirectory()) walk(from, n);
      else take(from, n);
    }
  };
  const plugin = readableFrom(PLUGIN);
  if (!plugin) refuse(`${shown(PLUGIN)} is missing, and no sync that is switching it has moved a copy aside to read its own files from`);
  everything(plugin, (n) => !COPIES.includes(n));
  // a copy moved aside is removed only once its sync has put its new copy in place: where that place is
  // filled again after a read of the copy, the read may have met its removal, and it is made again
  if (plugin !== PLUGIN && fs.existsSync(PLUGIN)) refuse(`${shown(PLUGIN)} was switched by another sync while this sync read the copy it moved aside`);
  if (!files.has(MANIFEST)) refuse(`${shown(path.join(plugin, MANIFEST))} can't be read (ENOENT)`);
  return { files, folders, manifest: path.join(plugin, MANIFEST) };
}
/** `read()`, tried again after a short pause while it refuses, for up to SETTLE_MS: another sync may be moving the copy (WP-5/R45). */
function settled(read) {
  const end = Date.now() + SETTLE_MS;
  for (;;) {
    try { return read(); } catch (e) {
      if (!(e instanceof Refusal) || Date.now() >= end) throw e;
    }
    pause(SETTLE_PAUSE_MS);
  }
}
/** The plugin's manifest as this sync writes it: package.json's version set, read from the bytes of `own`. */
function manifestText(own, v) {
  let o;
  try { o = JSON.parse(own.files.get(MANIFEST).bytes.toString('utf8')); } catch (e) { refuse(`${shown(own.manifest)} is not valid JSON (${e.message})`); }
  return jsonText(withVersion(o, v));
}

/**
 * What a sync puts into the copy: relative path → {src} (a file copied, with its mode), {text} (a file
 * written) or {bytes, mode} (what the plugin alone holds, as `own` read it), and, as `folders`, the
 * plugin's own folders, made even where empty. The sources are read as they are now; a source folder
 * missing or unlistable refuses.
 */
function expected(v, own) {
  const want = new Map();
  for (const d of DIRS) for (const f of sourceFiles(ROOT, d, 'the sources')) want.set(f, { src: path.join(ROOT, f) });
  want.set(CONSTANT, { text: constantText(v) }); // as generated, not as the sources' copy may have drifted
  want.set('package.json', { src: path.join(ROOT, 'package.json') });
  for (const [rel, file] of own.files) want.set(rel, file);
  want.set(MANIFEST, { text: manifestText(own, v) });
  want.folders = own.folders;
  return want;
}
const bytesOf = (w) => w.bytes ?? (w.text === undefined ? fs.readFileSync(w.src) : Buffer.from(w.text));
/** The mode a file of the copy has: an executable for what the hooks run, else its source's. */
const modeOf = (rel, w) => (RUN.includes(rel) ? 0o755 : w.mode ?? (w.text === undefined ? fs.statSync(w.src).mode & 0o777 : 0o644));

/**
 * What a sync is made from besides the sources' files (WP-5/R44), from reads already made: `version`
 * (package.json's); `market`, the marketplace as this sync would write it (the version applied to the
 * file as it was read); and `own`, what the plugin alone holds, by bytes and mode, the
 * manifest as this sync would write it, and its folders. Another sync publishing the same version
 * changes none of it; an edit, or a new version, does.
 */
function fingerprintOf(version, own, market, v) {
  const digest = (parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex'); };
  const ownParts = [];
  for (const rel of [...own.files.keys()].sort()) {
    if (rel === MANIFEST) { ownParts.push(`${rel}\n${manifestText(own, v)}`); continue; }
    const { bytes, mode } = own.files.get(rel);
    ownParts.push(`${rel} ${oct(mode)} ${bytes.length}\n`, bytes);
  }
  for (const rel of [...own.folders].sort()) ownParts.push(`folder ${rel}\n`);
  return {
    version,
    marketplace: digest([market]),
    "the plugin's own files": digest(ownParts),
  };
}
/** The same, everything read again now: one attempt. */
const fingerprintNow = (v) => fingerprintOf(version(), readOwn(), marketText(v), v);

/** The files in dir/sub as they are named there (a sync's temporary files listed apart), or a line for one that can't be listed. */
function filesIn(dir, sub) {
  const files = [];
  const temps = [];
  const problems = [];
  const walk = (rel) => {
    let entries;
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') problems.push(`can't be listed: ${rel}/ (${e.code ?? e.message})`);
      return;
    }
    for (const entry of entries) {
      const r = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(r);
      else if (tempPid(entry.name) !== null) temps.push({ file: path.join(dir, r), pid: tempPid(entry.name) });
      else files.push(r);
    }
  };
  walk(sub);
  return { files, temps, problems };
}
/** A sync's temporary file, build or copy moved aside, in a --check: whose process runs, or has ended. */
const leftSaid = ({ file, pid }) => (running(pid) ? `being written by a running sync (pid ${pid}): ${shown(file)}` : `left by an interrupted sync (pid ${pid} has ended): ${shown(file)}`);
/**
 * How the copy in `dir` differs from `want`, as --check lists it: [] where it matches. A file is compared
 * by its bytes and its mode, and by its name as the folder holds it (a rename of case alone is a
 * difference on a filesystem that ignores case); a file the sources don't have is one a sync would remove.
 */
function differences(dir, want, v) {
  const problems = [];
  const listed = new Set();
  for (const d of DIRS) { // the folders whose every file comes from the sources: one not in `want` is one a sync would remove
    const found = filesIn(dir, d);
    problems.push(...found.problems, ...found.temps.map(leftSaid));
    for (const rel of found.files) {
      listed.add(rel);
      if (!want.has(rel)) problems.push(`not in the sources: ${rel}`);
    }
  }
  for (const [rel, w] of want) {
    const f = path.join(dir, rel);
    let st;
    try { st = fs.statSync(f); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') { problems.push(`missing: ${rel}`); continue; }
      throw e;
    }
    if (DIRS.includes(rel.split(path.sep)[0]) && !listed.has(rel)) { problems.push(`missing: ${rel} (the copy names it otherwise)`); continue; }
    if (!st.isFile()) { problems.push(`not a file: ${rel}`); continue; }
    if (!fs.readFileSync(f).equals(bytesOf(w))) { problems.push((rel === MANIFEST && versionSaid(f, v)) || (rel === CONSTANT && constantSaid(f, v)) || `differs: ${rel}`); continue; }
    const mode = st.mode & 0o777;
    const should = modeOf(rel, w);
    if (mode !== should) problems.push(RUN.includes(rel) && !(mode & 0o100) ? `not executable: ${rel}` : `mode: ${rel} is ${oct(mode)}, its source's is ${oct(should)}`);
  }
  return problems;
}
/** Every "command" string in the parsed hooks.json `o`, at any depth. */
function hookCommands(o, out = []) {
  if (Array.isArray(o)) for (const x of o) hookCommands(x, out);
  else if (o && typeof o === 'object') {
    for (const [k, x] of Object.entries(o)) {
      if (k === 'command' && typeof x === 'string') out.push(x);
      else hookCommands(x, out);
    }
  }
  return out;
}
/** How a hook command in the plain form begins: its program's path, double-quoted, under ${CLAUDE_PLUGIN_ROOT}/. */
const PLAIN_START = '"${CLAUDE_PLUGIN_ROOT}/';
/** A plain word: what may follow the program, each after one space. */
const PLAIN_WORD = /^[A-Za-z0-9._:=@%+,/-]+$/;
/**
 * The program of a hook command in the plain form this plugin's hooks use (WP-5/R47, the owner's A-115):
 * "${CLAUDE_PLUGIN_ROOT}/<path>", double-quoted, where <path> holds no ", \, $, backquote or control
 * character and no empty or .. segment (a space is fine), then nothing, or plain words, each after one
 * space. Its <path>, or null for any other form. No shell syntax is read: a command in another form is
 * refused, not interpreted.
 */
function plainProgram(command) {
  if (!command.startsWith(PLAIN_START)) return null;
  const close = command.indexOf('"', PLAIN_START.length);
  if (close < 0) return null;
  const rel = command.slice(PLAIN_START.length, close);
  // eslint-disable-next-line no-control-regex
  if (/["\\$`\u0000-\u001f\u007f]/.test(rel) || rel.split('/').some((s) => s === '' || s === '..')) return null;
  const rest = command.slice(close + 1);
  if (rest !== '' && !(rest.startsWith(' ') && rest.slice(1).split(' ').every((w) => PLAIN_WORD.test(w)))) return null;
  return rel;
}
/**
 * What is wrong with the hooks in the copy at `dir`: hooks/hooks.json parsed as JSON, and each of its
 * "command" strings (a ${CLAUDE_PLUGIN_ROOT}/ path anywhere else, in a description, say, is no command:
 * WP-5/R46) in the plain form, or refused, naming the command and the form (WP-5/R47, A-115); the
 * program of each, an entry point, a regular file with the execute bit, as a folder's search bit runs
 * nothing. One check, run on a build before its switch, by --check, and before a sync with nothing to
 * change ends (WP-5/R44). [] where all are well.
 */
function entryProblems(dir) {
  let hooks;
  try { hooks = JSON.parse(fs.readFileSync(path.join(dir, HOOKS), 'utf8')); } catch (e) { return [`${HOOKS} can't be read to name the entry points (${e.code ?? e.message})`]; }
  const problems = [];
  const programs = new Set();
  for (const command of hookCommands(hooks)) {
    const rel = plainProgram(command);
    if (rel === null) problems.push(`the command \`${command}\` in ${HOOKS} is not in the plain form, "\${CLAUDE_PLUGIN_ROOT}/<path>" (no ", \\, $, backquote or .. in <path>) then plain words, each after one space (letters, digits and ._:=@%+,/-): the one form a sync accepts`);
    else programs.add(rel);
  }
  for (const rel of programs) {
    let st;
    try { st = fs.statSync(path.join(dir, rel)); } catch { problems.push(`entry point ${rel}, which ${HOOKS} runs, is missing`); continue; }
    if (!st.isFile()) problems.push(`entry point ${rel}, which ${HOOKS} runs, is ${st.isDirectory() ? 'a folder' : 'not a file'}`);
    else if (!(st.mode & 0o100)) problems.push(`entry point ${rel}, which ${HOOKS} runs, is not executable`);
  }
  return problems;
}
/** The builds and copies moved aside beside `place`: {path, kind, pid, mtime}. */
function sideFolders(place) {
  let names;
  try { names = fs.readdirSync(path.dirname(place)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const pattern = new RegExp(`^\\.${path.basename(place).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(sync|old)-(\\d+)-[0-9a-z]+\\.tmp$`);
  return names.flatMap((n) => {
    const m = pattern.exec(n);
    if (!m) return [];
    const p = path.join(path.dirname(place), n);
    let mtime = 0;
    try { mtime = fs.statSync(p).mtimeMs; } catch { return []; } // removed meanwhile
    return [{ path: p, kind: m[1], pid: Number(m[2]), mtime }];
  });
}
/** A sync's temporary files beside the sources' generated files. */
function sourceTemps() {
  return [path.join(ROOT, 'lib'), path.dirname(MARKET)].flatMap((dir) => {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.filter((n) => tempPid(n) !== null).map((n) => ({ file: path.join(dir, n), pid: tempPid(n) }));
  });
}
/**
 * plugin/ missing, with a copy that a sync now ended moved aside (killed between the two renames of
 * its switch): the newest copy moved aside put back into place, and said (WP-5/R44). Where the newest
 * belongs to a running sync, that sync is switching now, and it is left to it.
 */
function restoreIfKilled() {
  if (fs.existsSync(PLUGIN)) return;
  const newest = sideFolders(PLUGIN).filter((s) => s.kind === 'old' && complete(s.path)).sort((a, b) => b.mtime - a.mtime)[0];
  if (!newest || running(newest.pid)) return;
  try { fs.renameSync(newest.path, PLUGIN); } catch (e) {
    if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST' || e.code === 'ENOENT') return; // another sync put a copy in place, or took this one, meanwhile
    throw e;
  }
  console.log(`restored ${shown(PLUGIN)} from the copy an interrupted sync (pid ${newest.pid}) moved aside, ${shown(newest.path)}`);
}
/** Whether `dir` holds a complete copy: its manifest a file, and the entry points hooks.json runs runnable files. */
function complete(dir) {
  try { if (!fs.statSync(path.join(dir, MANIFEST)).isFile()) return false; } catch { return false; }
  return entryProblems(dir).length === 0;
}
/** `p` quoted for a POSIX shell. */
const quoted = (p) => `'${p.replace(/'/g, "'\\''")}'`;
/**
 * The refusal for something incomplete standing in plugin/'s place, beside the complete copy `copy`
 * (WP-5/R45): it names the copy and the command that restores it, which moves what stands there aside,
 * to the user to keep or delete.
 */
function replacedSaid(copy) {
  const away = `${PLUGIN}.incomplete-${process.pid}`;
  return `${shown(PLUGIN)} holds something incomplete (no ${MANIFEST}, or an entry point that can't run), made by another process while a sync switched it; the complete copy it replaced is beside it, ${shown(copy)}. Restore it with \`mv ${quoted(PLUGIN)} ${quoted(away)} && mv ${quoted(copy)} ${quoted(PLUGIN)}\`, then run the sync again: ${shown(away)} then holds what was made in its place, yours to keep or delete`;
}
/**
 * A plugin/ without its manifest beside a complete copy that a sync now ended moved aside (something was
 * made in its place between the two renames of that sync's switch): refused, naming the newest such copy
 * and the command that restores it. Nothing is merged on its own (WP-5/R45, a known limit).
 */
function refuseIfReplaced() {
  if (!fs.existsSync(PLUGIN)) return;
  try { if (fs.statSync(path.join(PLUGIN, MANIFEST)).isFile()) return; } catch { /* no manifest: look beside it */ }
  const copy = sideFolders(PLUGIN).filter((s) => s.kind === 'old' && !running(s.pid) && complete(s.path)).sort((a, b) => b.mtime - a.mtime)[0];
  if (copy) refuse(replacedSaid(copy.path));
}

/** The new copy, built in a folder beside plugin/ from `want`: each file with its mode, and the plugin's own folders, empty ones too. */
function build(want) {
  const dir = side('sync');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  for (const [rel, w] of want) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (w.src !== undefined) fs.copyFileSync(w.src, f);
    else fs.writeFileSync(f, w.bytes ?? w.text);
    fs.chmodSync(f, modeOf(rel, w));
  }
  for (const rel of want.folders ?? []) fs.mkdirSync(path.join(dir, rel), { recursive: true });
  return dir;
}
/**
 * The build checked before anything else changes (WP-5/R43): the sources read again (package.json's
 * version, and every file), the build compared as --check would with them and with `own`, the read of
 * what the plugin alone holds that it was made from (WP-5/R45), its entry points runnable files, and the
 * versions inside it agreeing. Refuses on the first that fails.
 */
function checkBuild(dir, v, own) {
  const now = version();
  if (now !== v) refuse(`the sources changed while this sync built its copy: package.json's version is now ${now}, and the copy was built for ${v}; run the sync again`);
  const problems = differences(dir, expected(now, own), now);
  if (problems.length) refuse(`the copy built doesn't match the sources (they changed while it was built?): ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}; run the sync again`);
  const entries = entryProblems(dir);
  if (entries.length) refuse(`the copy built can't be used: ${entries.join('; ')}`);
  const versions = {
    [CONSTANT]: /^export const VERSION = '([^'\n]*)';$/m.exec(fs.readFileSync(path.join(dir, CONSTANT), 'utf8'))?.[1],
    'package.json': JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version,
    [MANIFEST]: JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')).version,
  };
  const off = Object.entries(versions).filter(([, has]) => has !== now);
  if (off.length) refuse(`the versions in the copy built disagree with package.json's ${now}: ${off.map(([f, has]) => `${f} says ${has}`).join(', ')}`);
}
/**
 * plugin/ switched to the build: `unchanged()` (what the sync was made from, compared again) just
 * before each attempt, plugin/ renamed aside, the build renamed into its place, the old copy removed.
 * Where another sync puts its copy in place between the two renames, that is moved aside in turn and this
 * one put in, for at most SWITCH_MS; then this sync stops, saying so. Where something incomplete takes
 * the place instead, the sync refuses at once (WP-5/R45). A refusal removes the copies this sync moved
 * aside only where a complete copy stands in plugin/'s place; where nothing stands there, the one it
 * moved aside last goes back; where something incomplete does, they stay, and the refusal names the
 * newest with the command that restores it.
 */
function switchTo(build, unchanged) {
  const aside = [];
  const end = Date.now() + SWITCH_MS;
  try {
    for (;;) {
      unchanged();
      const old = side('old');
      try { fs.renameSync(PLUGIN, old); aside.push(old); } catch (e) { if (e.code !== 'ENOENT') throw e; } // missing: another sync is between its renames
      try {
        fs.renameSync(build, PLUGIN);
        break;
      } catch (e) {
        if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e;
        // the place was taken meanwhile: by another sync's copy, which is complete, or by something incomplete
        if (!complete(PLUGIN)) refuse(aside.length ? replacedSaid(aside[aside.length - 1]) : `${shown(PLUGIN)} holds something incomplete, made by another process while another sync switched it; this sync moved no copy aside`);
        if (Date.now() >= end) refuse(`another sync kept switching ${shown(PLUGIN)} for ${SWITCH_MS / 1000} s, so this sync's copy was not put in place (${e.code}); ${shown(PLUGIN)} holds a complete copy`);
        pause(20);
      }
    }
  } catch (e) {
    if (!fs.existsSync(PLUGIN) && aside.length) {
      try { fs.renameSync(aside[aside.length - 1], PLUGIN); aside.pop(); } catch (err) { if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err; } // taken meanwhile: judged below
    }
    if (complete(PLUGIN)) for (const o of aside) fs.rmSync(o, { recursive: true, force: true });
    throw e;
  }
  for (const o of aside) fs.rmSync(o, { recursive: true, force: true });
  if (aside.length > 1) console.log(`another sync put its copy in place while this one switched; it was moved aside, and this copy put in`);
}

let built = null;
try {
  // a plugin/ that a sync killed between its two renames left missing: put back first (WP-5/R44); one
  // that something incomplete replaced then: refused, naming the copy and how to restore it (WP-5/R45)
  if (!checkOnly) restoreIfKilled();
  refuseIfReplaced();
  // the version first; then what the sync is made from besides the sources' files, read once (what the
  // plugin alone holds, read again while another sync moves it, and the marketplace), and the start
  // fingerprint, of these very reads (WP-5/R45); then everything a sync would put in the copy. A refusal
  // leaves every file as it was
  const v = version();
  const own = settled(readOwn);
  const market = marketText(v);
  const start = fingerprintOf(v, own, market, v);
  const want = expected(v, own);

  if (checkOnly) {
    // the sources' lib/version.js first: every copy of wl made from them takes its version there; and
    // what a sync left beside the sources' generated files
    const source = path.join(ROOT, CONSTANT);
    const sourceProblems = [];
    if (!fs.existsSync(source)) sourceProblems.push(`missing: ${shown(source)}`);
    else if (!fs.readFileSync(source).equals(Buffer.from(want.get(CONSTANT).text))) sourceProblems.push(constantSaid(source, v) || `differs: ${shown(source)}`);
    sourceProblems.push(...sourceTemps().map(leftSaid));
    if (sourceProblems.length) {
      console.log(`${shown(source)} in the sources, and what is beside it (run node scripts/sync-plugin.mjs):`);
      for (const p of sourceProblems) console.log(`  ${p}`);
    }
    const problems = differences(PLUGIN, want, v);
    problems.push(...entryProblems(PLUGIN));
    if (!fs.readFileSync(MARKET).equals(Buffer.from(market))) problems.push(versionSaid(MARKET, v, { entry: true }) || `differs: ${shown(MARKET)}`);
    problems.push(...sideFolders(PLUGIN).map((s) => leftSaid({ file: s.path, pid: s.pid })));
    if (problems.length) {
      console.log(`${path.relative(ROOT, PLUGIN) || '.'} is out of date with its sources (run node scripts/sync-plugin.mjs):`);
      for (const p of problems) console.log(`  ${p}`);
    }
    if (problems.length || sourceProblems.length) process.exit(1);
    console.log(`${path.relative(ROOT, PLUGIN) || '.'} matches its sources (version ${v})`);
    process.exit(0);
  }

  // what the sync is made from, besides the sources' files: compared again just before each rename
  // (WP-5/R44). A newer version refuses at once; a difference, or a file that can't be read, is read
  // again for up to SETTLE_MS, as another sync of the same sources moves plugin/ around (WP-5/R45)
  const unchanged = () => {
    const end = Date.now() + SETTLE_MS;
    for (;;) {
      let now = null;
      let why;
      try { now = fingerprintNow(v); } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        why = e.message;
      }
      if (now) {
        if (now.version !== start.version) refuse(`package.json's version changed while this sync ran (it was made for ${start.version}, it is now ${now.version}); run the sync again`);
        const moved = Object.keys(start).filter((k) => k !== 'version' && now[k] !== start[k]);
        if (!moved.length) return;
        why = `${moved.join(' and ')} changed while this sync ran`;
      }
      if (Date.now() >= end) refuse(`${why}; run the sync again`);
      pause(SETTLE_PAUSE_MS);
    }
  };
  // what an interrupted sync left, removed first, and said: only once its process has ended (WP-5/R41).
  // A running one's (another sync, now) is kept
  const left = [...sourceTemps(), ...sideFolders(PLUGIN).map((s) => ({ file: s.path, pid: s.pid }))];
  for (const { file, pid } of left) {
    if (running(pid)) {
      console.log(`kept ${shown(file)}: its sync (pid ${pid}) is still running`);
    } else {
      fs.rmSync(file, { recursive: true, force: true });
      console.log(`removed ${shown(file)}, left by an interrupted sync (pid ${pid} has ended)`);
    }
  }
  if (differences(PLUGIN, want, v).length === 0) {
    // the copy matches its sources already: nothing to build or switch, once its entry points can run
    const entries = entryProblems(PLUGIN);
    if (entries.length) refuse(`${shown(PLUGIN)} matches its sources but can't be used: ${entries.join('; ')}`);
    if (putSource(path.join(ROOT, CONSTANT), want.get(CONSTANT).text, unchanged)) console.log(`${CONSTANT} written (version ${v}): commit it with package.json`);
    putSource(MARKET, market, unchanged);
    console.log(`${shown(PLUGIN)} matches its sources (version ${v}): nothing to switch`);
    process.exit(0);
  }
  built = build(want);
  checkBuild(built, v, own);
  // the sources' generated files, then the switch
  if (putSource(path.join(ROOT, CONSTANT), want.get(CONSTANT).text, unchanged)) console.log(`${CONSTANT} written (version ${v}): commit it with package.json`);
  putSource(MARKET, market, unchanged);
  switchTo(built, unchanged);
  built = null;
  console.log(`plugin synced to ${PLUGIN} (version ${v})`);
} catch (e) {
  if (built) fs.rmSync(built, { recursive: true, force: true });
  if (!(e instanceof Refusal)) throw e;
  console.error(`${e.message}: nothing was ${checkOnly ? 'checked' : 'synced'}`);
  process.exit(1);
}
