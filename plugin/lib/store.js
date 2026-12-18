// Ledger storage: where the ledger lives (and, outside git, which ledgers this account may
// use); the lock (bound to its holder's process, and released or recovered only through the
// owner file named by its token, so never a newer lock); compare-and-swap commits (an
// exclusive revision file per rev); atomic rename; backups; the hash chain that makes an edit
// made outside wl visible; errors.log and hook metrics.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { mask } from './mask.js';
import { WlError } from './errors.js';
import { timeoutFor, checkBudget, getDeadline } from './budget.js';
import { summarizeChange } from './ledgerdiff.js';

export { WlError };
// The ledger's format, stamped on every commit. It goes up when an older wl could no longer
// write the ledger safely (v2: the lock is owner.<token>, released and recovered by name), and
// a wl refuses to write a format newer than its own, so hooks left running across an upgrade
// or a rollback stop, visibly, instead of writing what they don't understand. A wl from before
// v2 has no such check: stop its sessions before upgrading to v2.
// It also goes up when an older wl could no longer judge the ledger safely (v3: every baseline and
// run records its check runner, lib/evidence.js CHECK_RUNNER, and a pass from another runner or
// with none recorded is stale. A wl from before the check runner credits such a pass on a matching
// tree, so with a checkout updated before an installed copy two judges disagreed: WP-14/R3. It
// refuses v3 instead: its Stop holds, and it credits nothing). v4: a block carries a brief and ends
// at the owner's next message (lib/model.js blockReq, lib/gate.js blockEnded). A wl from before it
// exempts a block for good and takes one with no brief, and its re-block leaves the last brief's
// time behind, which the newer gate reads as ended: it refuses v4 instead (review round 1).
// A newer format is refused before it runs a check or does any other work, not only at the write
// (WP-14/R5): lib/cli.js asks at the start of every command that would act, lib/hooks.js at the
// start of every hook but the ledger-folder guard, and verifyRun and recordBaseline
// (lib/evidence.js) on their first line (refuseNewerFormat). Before that, wl verify --run checked
// a snapshot out and ran the declared command, and only then refused. Read-only commands
// (wl status) still read such a ledger, and say it is newer (newerFormat).
// A ledger is upgraded by this wl's next write, not before: a command that is refused or only
// reads (wl status, a refused wl close) leaves it as it was, and until then an older wl still
// reads and judges it by its own rules.
// Which ledger that refusal looks at (WP-14/R6): the one the reader resolves, not ledger.json
// alone. The reader rolls forward to a revision a commit published and did not finish copying to
// ledger.json, and recovers from the newest revision when ledger.json is missing; either can be in
// a newer format while ledger.json is not (or is gone), and wl verify --run then ran its check
// before the write refused. One rule covers every path: readLatest itself refuses a newer format
// in the ledger it resolved, unless its caller only reads ({newer: true}: wl status and the other
// read-only commands, which say the ledger is newer). The checks made before the work
// (newerFormat, refuseNewerFormat, and update before it takes the lock) resolve the same ledger
// from the first bytes of each file (resolvedVersion), so a command or a hook is refused before it
// does anything, without the ledger being parsed twice.
export const LEDGER_VERSION = 4;
/** Format 4 adds the block brief (`block` on a blocked requirement); a ledger with none is still format 3. */
const BRIEF_FORMAT = 4;
export const holdsBrief = (L) => (L.packages ?? []).some((p) => (p.requirements ?? []).some((r) => r.block));

// Errors a caller must tell apart (the Stop hook holds on each) carry a stable code, so that
// matching never depends on the wording: WL_BUSY (the lock is held by a live process),
// WL_OUT_OF_TIME (budget.js: the deadline passed), WL_COMMIT_RETRIES (every attempt lost its
// compare-and-swap), WL_NEWER_FORMAT (the ledger is in a newer format than this wl knows),
// WL_CANT_TELL (WP-15/R7: what wl needs to find or trust the ledger could not be established: git
// failed, a registry or token can't be read. Never read as "outside git" or "not registered").
export function coded(code, message) {
  const e = new WlError(message);
  e.code = code;
  return e;
}

/** Refuse a ledger written in a newer format than this wl knows. */
function refuseNewer(p, v) {
  if (Number.isInteger(v) && v > LEDGER_VERSION) {
    throw coded('WL_NEWER_FORMAT', `the work ledger ${p.file} is format v${v}, written by a newer wl; this wl knows formats up to v${LEDGER_VERSION}, so it refuses to write it (it could drop or misread what the newer format holds). Use the newer wl; for a rollback, stop the newer wl's sessions first and restore a ledger this wl wrote`);
  }
}

// A ledger file's own header, as wl writes it: `version`, then `rev`, its first two keys, at the
// start of the file (WP-14/R7). Anchored there, so a `version` or a `rev` nested in an object before
// the header (another tool's metadata) is never taken for the ledger's: such a file doesn't match,
// and is read whole. update() writes the two keys first on every commit, whatever order it read.
// One thing the first bytes can't show: the same top-level key written a second time further on
// (JSON.parse takes the last). wl never writes that, and the look is not made to see it: the reader
// is the authority, every path that acts reads the ledger through it before it does anything (wl
// verify --run reads the requirement before its check runs), and it refuses what it resolves.
// So the look decides one thing only (WP-14/R8): it may refuse early, before any work. It never permits a write.
// A hook that only logs reads no ledger of its own, and the look alone let it write on a ledger the
// reader refuses (a second top-level `version` or `rev` past these bytes). Every write of a hook
// is now preceded by the reader's own answer (confirmFormat, below).
const HEADER = /^\{\s*"version"\s*:\s*(\d+)\s*,\s*"rev"\s*:\s*(\d+)\s*[,}]/;
/**
 * A ledger file's format and revision from its first bytes: {version, rev}, both null where those
 * bytes are not wl's header (HEADER); null for no file.
 */
function peekHead(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n).toString('utf8');
    const m = HEADER.exec(head);
    return m ? { version: Number(m[1]), rev: Number(m[2]) } : { version: null, rev: null };
  } finally { fs.closeSync(fd); }
}
/**
 * The format of the ledger readLatest would resolve (WP-14/R6), read without the lock and without
 * parsing it; null when unknown. As readLatest: ledger.json, or the newest revision when it is
 * missing, rolled forward over each revision published after it. A newer format met on the way is
 * the answer at once. Where a file's first bytes are not wl's own header (another tool wrote it:
 * WP-14/R7), the ledger is read whole instead, by the reader itself, so the two can't disagree.
 */
function resolvedVersion(p) {
  let head = peekHead(p.file);
  if (!head) {
    const newest = revNumbers(p).at(-1);
    if (newest === undefined) return null;
    head = peekHead(revPath(p, newest));
  }
  while (head && head.version !== null) {
    if (head.version > LEDGER_VERSION) return head.version;
    if (head.rev === null) break;
    const next = peekHead(revPath(p, head.rev + 1));
    if (!next) return head.version;
    head = next;
  }
  try { return readLatest(p, { newer: true }).L.version ?? null; } catch { return null; } // not readable: the reader says so itself
}
/** The resolved ledger's format when it is newer than this wl knows, else null: for a command that only reads, to say so. */
export function newerFormat(p) {
  const v = resolvedVersion(p);
  return Number.isInteger(v) && v > LEDGER_VERSION ? v : null;
}
/** That, in the words every hook and wl status use. */
export const newerFormatSaid = (v) => `this ledger is format ${v}, newer than this wl (it knows formats up to ${LEDGER_VERSION})`;
/**
 * Throw WL_NEWER_FORMAT for a ledger in a newer format: called before any work on it, as update() does
 * before its write. `v` is the format a caller already read with newerFormat(), so the refusal names
 * that one value and the ledger is not read again (WP-5/R40); without it, the ledger is read here.
 */
export function refuseNewerFormat(p, v = resolvedVersion(p)) {
  refuseNewer(p, v);
}
// The ledger the full reader last resolved in this process: its folder, what ledger.json looked
// like then (fingerprint), the file its answer came from (ledger.json, or the revision file it
// rolled forward to or recovered from) and what that one looked like, and the revision and format
// the reader arrived at.
let resolved = null;
const sameFile = (file, print) => { try { return fingerprint(file) === print; } catch { return false; } };
/**
 * The one check before a hook writes anything beside or into the ledger (WP-14/R8): the format the
 * full reader resolves, refused (WL_NEWER_FORMAT) when it is newer than this wl knows. The look at
 * a file's first bytes is not asked: it can't see what the reader resolves.
 * A hook that has already read the ledger in this run is not made to parse it again: the reader's
 * answer stands while ledger.json is the file it read (the same inode, size and modification time,
 * as update() compares it for its commit), the file its answer came from is too (WP-14/R9: a
 * revision file it rolled forward to, replaced at its path), and no revision newer than the one it
 * resolved is in backups/, at any number (WP-14/R10: with ledger.json missing the reader takes the
 * newest, across a gap too; one listing of that folder). Anything else is read again, whole.
 * The remembered answer stands only after that listing succeeded (WP-14/R12): a backups/ that
 * can't be listed hides nothing from a read by path, so the ledger is then read in full.
 * A ledger the reader can't read at all (not JSON) has no format to refuse: unknown, not newer, so
 * the failure can still be logged. The first bytes may still refuse it.
 * `strict`, for a write of ledger data kept beside the ledger (holds/yields.json: WP-14/R12): a
 * format that could not be established is an error too, never "not newer". It is established only
 * by a full read that succeeded and gave an integer version (WP-14/R13): no look at the header.
 * And only by a version the resolved file stores itself, one a wl could have written (WP-14/R14):
 * the reader's own default for a file with no version field, or for no ledger at all, is no answer.
 */
export function confirmFormat(p, { strict = false } = {}) {
  const written = (v) => Number.isInteger(v) && v >= 1;
  const r = resolved;
  if (r && r.dir === p.dir && sameFile(p.file, r.main) && sameFile(r.from, r.print) && noNewerRevision(p, r.rev) && (!strict || written(r.stored))) return refuseNewer(p, r.version);
  let read = null;
  try { read = readLatest(p, { newer: true }); } catch (e) {
    if (strict) throw e;
  }
  if (strict && !written(read.stored)) throw new WlError(`the format of the work ledger ${p.file} could not be read: ${read.raw ? 'the file stores no version a wl writes' : 'there is no ledger yet'}`);
  return refuseNewer(p, read ? read.L.version : resolvedVersion(p));
}
/** True when backups/ was listed and holds no revision newer than `rev`; false when one is there, or the listing failed. */
function noNewerRevision(p, rev) {
  try { return !(revNumbers(p).at(-1) > rev); } catch { return false; }
}
export const BACKUPS_KEPT = 20;
export const LOCK_STALE_MS = 10000; // only for a lock with no readable holder (damaged, or an old version's)
const TIDY_AFTER_MS = 15 * 60 * 1000; // tombstones and abandoned candidates older than this go
const SELF_START = Math.round(performance.timeOrigin);
const ERRORS_MAX = 1024 * 1024;
const METRICS_MAX = 512 * 1024;
const CHAIN_MAX = 4 * 1024 * 1024;
const EDITED_KEPT = 5;
const MAX_ATTEMPTS = 6; // the first try plus 5 retries, all inside one deadline

const SKIP = Symbol('wl.noWrite');
/** Return noWrite(value) from an update fn when nothing changed. */
export function noWrite(value) { return { [SKIP]: true, value }; }

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** How a git call ended, for a message: the spawn error, the signal, or the exit code with git's last line. */
export function gitFailure(r) {
  const said = String(r.stderr ?? '').trim().split('\n').pop();
  return `${r.error?.code ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`)}${said ? `: ${said}` : ''}`;
}
/**
 * Whether a failed git call (spawnSync's result, run with LC_ALL=C and this process's environment,
 * its stderr kept) means its cwd is outside any repository (WP-15/R7, R14, R16). Only git's own
 * answer from looking does: exit 128, and all it said is the one line below. Anything else
 * is no answer: a git that is missing, was killed or did not answer in time, one that refused for
 * another reason (safe.directory's dubious ownership), a .git or a GIT_DIR that names a repository
 * which is not there ("not a git repository: '<path>'", whatever the path holds: git's phrase, a
 * line break and the whole line), or the line with anything before or after it. With GIT_DIR in
 * the environment git does not look at all, so no failure is its answer from looking. Nor is one
 * with GIT_COMMON_DIR or GIT_OBJECT_DIRECTORY there (WP-15/R17): git 2.55 refuses a .git it found
 * when either names what is not there, and says the same line, in an intact checkout. wl does not
 * look for a .git itself.
 */
export function saysOutsideGit(r, env = process.env) {
  return r.status === 128 && env.GIT_DIR === undefined && env.GIT_COMMON_DIR === undefined && env.GIT_OBJECT_DIRECTORY === undefined
    && String(r.stderr ?? '').replace(/\r?\n$/, '') === 'fatal: not a git repository (or any of the parent directories): .git';
}

export function gitCommonDir(cwd) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd, encoding: 'utf8', timeout: timeoutFor(5000), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' },
  });
  // a git that did not answer in time is not "outside git": never guess a ledger in the worktree
  if (r.error?.code === 'ETIMEDOUT') throw new WlError('git did not answer in time, so the ledger could not be found');
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  // nor is any other failure (WP-15/R7, R14): only git's own "not a repository"
  if (saysOutsideGit(r)) return null;
  throw coded('WL_CANT_TELL', `git could not say whether ${path.resolve(cwd)} is in a repository (git rev-parse: ${mask(r.status === 0 ? 'no answer' : gitFailure(r), 200)}), so the ledger could not be found, and none was made`);
}

/**
 * GIT_CEILING_DIRECTORIES as git documents it (WP-15/R14): absolute entries, each with its links
 * followed as git follows them (realAsGit; one git drops is dropped), until an empty entry: the
 * ones after it are taken as written, less one trailing slash, as git compares them (WP-15/R16):
 * one that is then not a folder's own path ("<dir>//", "<dir>/.") matches nothing, for git and here.
 */
function ceilings(env) {
  const stop = new Set();
  let literal = false;
  for (const c of String(env.GIT_CEILING_DIRECTORIES ?? '').split(path.delimiter)) {
    if (!c) literal = true;
    else if (!path.isAbsolute(c)) continue;
    else if (literal) { if (!c.endsWith('//')) stop.add(c === '/' ? c : c.replace(/\/$/, '')); }
    else { const real = realAsGit(c); if (real !== null) stop.add(real); }
  }
  return stop;
}
/**
 * An absolute path with its links followed as git follows a ceiling entry's (git 2.55's
 * strbuf_realpath; WP-14/R16 (b)): name by name, each asked of the filesystem and kept as written,
 * a link's target taken as the link has it, '.' and empty names dropped, '..' taking off the name
 * before it. Null where git drops the entry: a name that is not there (but the last one, which
 * need not be), one that can't be asked, or more than 32 links. Not the OS's realpath: that
 * answers in the case and Unicode form on disk, and git compares an entry with its folder byte for
 * byte, so on a filesystem that folds either, an entry spelled otherwise is no ceiling to git
 * (measured on git 2.55.0, 11 Dec 2026: tests/review57-k-limits.test.js pins it).
 */
function realAsGit(entry) {
  let rest = entry.split('/');
  let at = '/';
  for (let links = 0; rest.length;) {
    const name = rest.shift();
    if (name === '' || name === '.') continue;
    if (name === '..') { at = path.dirname(at); continue; }
    const next = at === '/' ? `/${name}` : `${at}/${name}`;
    let st = null;
    try { st = fs.lstatSync(next); } catch (e) {
      if (e.code !== 'ENOENT' || rest.some((r) => r !== '')) return null;
      at = next;
      continue;
    }
    if (!st.isSymbolicLink()) { at = next; continue; }
    if (++links > 32) return null;
    let target = null;
    try { target = fs.readlinkSync(next); } catch { return null; }
    if (target.startsWith('/')) at = '/';
    rest = [...target.split('/'), ...rest];
  }
  return at;
}
/**
 * The folder the OS puts a process started in `cwd` in (its own realpath: a link is followed
 * before a '..' after it, in the path and inside a link's target), and each folder above it,
 * nearest first, never above a ceiling.
 */
function foldersUp(cwd, env) {
  const stop = ceilings(env);
  const out = [];
  for (let d = fs.realpathSync.native(cwd); ;) {
    out.push(d);
    const parent = path.dirname(d);
    if (parent === d || stop.has(parent)) return out;
    d = parent;
  }
}

// Outside git a ledger is used only when wl created it under this account on this machine, or the
// owner trusted it in their own terminal (wl trust): a .agent-ledger planted in a parent folder (an
// archive unpacked in ~/Downloads, /tmp from another local user) would otherwise reach every
// session below it, its packages shown to the agent and its declared checks run (WP-5/R5). The
// registry is a file of real paths, one per line: `trusted-ledgers` in the per-user state folder,
// $WL_STATE_DIR, else $XDG_STATE_HOME/wl, else ~/.local/state/wl. wl adds a .agent-ledger it makes
// before making it; wl trust adds one made before this check, or moved. Ledgers inside git
// (<git common dir>/agent-ledger) and the WL_LEDGER_DIR / EVAL_WL_LEDGER_DIR overrides don't use
// it. Out of scope: a .git that came with an untrusted archive (git's own hooks are as dangerous
// there), and an agent that strips the variables wl trust looks for (lib/cli.js).
// Each entry is bound to the folder wl made (WP-5/R27): a line is `<sha256 of its token> <real
// path>`, the token a random file (trust-token, 0600) wl writes in the ledger when it makes or
// trusts it, so a ledger replaced or copied at a registered path is not trusted. A line with a
// path only (WP-5/R5) binds nothing: that ledger needs one wl trust. The registry is not used when
// it is a symlink or another user's, or when others can write it or its folder; a .agent-ledger
// that is a symlink is not trusted; a real path holding a line break is never registered. wl
// guards against planted files, not a hostile agent: one with a shell can write its own state.
const REGISTRY = 'trusted-ledgers';
const TOKEN = 'trust-token';
const LINE = /^([0-9a-f]{64}) (.+)$/;
const breakIn = (p) => /[\n\r]/.test(p);
const digestOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** The per-user state folder; the variables come from `env`, else from this process. */
export function stateDir(env = process.env) {
  const get = (k) => env[k] || process.env[k];
  if (get('WL_STATE_DIR')) return path.resolve(get('WL_STATE_DIR'));
  const xdg = get('XDG_STATE_HOME');
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'wl');
  return path.join(get('HOME') || os.homedir(), '.local', 'state', 'wl');
}
export const registryFile = (env = process.env) => path.join(stateDir(env), REGISTRY);

/**
 * Why the registry file `file` is not used ('' when it is): a registry another account could write
 * or swap would let it add ledgers (a symlink, another user's file, or one in a folder others can write).
 */
function unsafeRegistry(file) {
  let st = null;
  try { st = fs.lstatSync(file); } catch { /* none yet */ }
  if (st?.isSymbolicLink()) return 'it is a symlink';
  if (typeof process.getuid !== 'function') return '';
  if (st && st.uid !== process.getuid()) return 'it belongs to another user';
  if (st && (st.mode & 0o022)) return 'other users can write it';
  let ds;
  try { ds = fs.statSync(path.dirname(file)); } catch { return ''; } // no folder yet: made 0700
  if (ds.uid !== process.getuid()) return 'its folder belongs to another user';
  return ds.mode & 0o022 ? 'other users can write its folder' : '';
}

/** The registry's entries: real path → the token digests recorded for it (empty for a path-only line). */
function registered(env) {
  const out = new Map();
  const file = registryFile(env);
  if (unsafeRegistry(file)) return out;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return out; // no registry yet: nothing is registered
    // a registry that is there and can't be read says nothing: never "not registered" (WP-15/R10)
    throw coded('WL_CANT_TELL', `the registry of trusted ledgers ${file} can't be read (${e.code ?? e.message}), so wl can't tell which ledgers outside git are trusted: make it readable (chmod 600 ${file})`);
  }
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    const p = m ? m[2] : line;
    if (!p) continue;
    if (!out.has(p)) out.set(p, new Set());
    if (m) out.get(p).add(m[1]);
  }
  return out;
}

/**
 * The ledger folder's token: a regular file only this user can write; null otherwise (none there,
 * not a regular file, another user's). One that is there, this user's, and can't be read is an
 * error (WP-15/R10): what it binds can't be told, which is not "no token".
 */
function readToken(dir) {
  const f = path.join(dir, TOKEN);
  try {
    const st = fs.lstatSync(f);
    if (!st.isFile()) return null;
    if (typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o022))) return null;
    return fs.readFileSync(f, 'utf8').trim() || null;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw coded('WL_CANT_TELL', `the ledger's token ${f} can't be read (${e.code ?? e.message}), so wl can't tell whether ${dir} is the ledger it registered: make it readable (chmod 600 ${f})`);
  }
}

/** Write a new token into the ledger folder `dir` (never over another file). */
function writeToken(dir, token) {
  try {
    fs.writeFileSync(path.join(dir, TOKEN), `${token}\n`, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    throw new WlError(`could not write ${path.join(dir, TOKEN)} (${e.code === 'EEXIST' ? 'a file is there that is not a token only you can write' : e.message}): check it, remove it, and run wl trust again`);
  }
}

/**
 * The real path of `p`, its letters as the disk stores them (so a folder reached as /HOME/me is
 * the one registered as /home/me); for a path that doesn't exist yet, its nearest existing
 * ancestor's, plus the rest.
 */
function realPath(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...rest.reverse()); } catch { /* not there: go up */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur));
    cur = up;
  }
}

const NOT_MADE_HERE = "wl did not create it under this account, and it isn't trusted";
const REPLACED = "it isn't the folder registered at that path (its token doesn't match: replaced, or copied there)";
const NO_TOKEN = "its registry entry is from an older wl, which didn't bind it to a folder, so wl can't tell whether this is the folder it registered (WP-5/R27)";
const LINE_BREAK = "its real path holds a line break, which the registry (one path per line) can't hold safely";
const SYMLINK = 'it is a symlink (a link can point at another ledger)';

/**
 * Why a ledger folder whose path is trusted still can't be used: another account owns it, or
 * other users could write it or its ledger.json (WP-5/R19: trust is for the folder this account
 * made, not for whatever later sits at its path). '' when it is this account's alone.
 */
export function unsafeLedger(dir) {
  if (typeof process.getuid !== 'function') return '';
  for (const [f, name] of [[dir, 'it'], [path.join(dir, 'ledger.json'), 'its ledger.json']]) {
    let st;
    try { st = fs.statSync(f); } catch { continue; } // no ledger.json yet
    if (st.uid !== process.getuid()) return `${name} belongs to another user`;
    if (st.mode & 0o022) return `other users can write ${name}`;
  }
  return '';
}

/**
 * Why this account doesn't use the ledger folder `dir` ('' when it does): a symlink, a path the
 * registry can't hold, an unusable registry, not registered, not the folder registered (its token),
 * or not this account's alone.
 */
export function distrust(dir, env = process.env) {
  try { if (fs.lstatSync(dir).isSymbolicLink()) return SYMLINK; } catch { /* not there */ }
  const real = realPath(dir);
  if (breakIn(real)) return LINE_BREAK;
  const file = registryFile(env);
  const bad = unsafeRegistry(file);
  if (bad) return `the registry ${file} is not used: ${bad}`;
  const digests = registered(env).get(real);
  if (!digests) return NOT_MADE_HERE;
  const token = readToken(dir);
  if (!token || !digests.has(digestOf(token))) return digests.size ? REPLACED : NO_TOKEN;
  return unsafeLedger(dir);
}

/** True when this account's registry names the ledger folder `dir` (by its real path) and the folder is its alone. */
export function isTrusted(dir, env = process.env) {
  return !distrust(dir, env);
}

/**
 * Add the ledger folder `dir` to this account's registry: its real path and the digest of its
 * token, made when it has none (`dir` may not exist yet: wl registers a ledger before it makes it,
 * so one it can't register is never made, and returns the token for the caller to write).
 * Returns {real, added, token}: token when the folder doesn't exist yet.
 */
export function trustLedger(dir, env = process.env) {
  const real = realPath(dir);
  if (breakIn(real)) throw new WlError(`${JSON.stringify(real)} holds a line break, which the registry of trusted ledgers (one path per line) can't hold safely, so wl neither registers it nor makes a ledger there: rename the folder`);
  const file = registryFile(env);
  const bad = unsafeRegistry(file);
  if (bad) throw new WlError(`the registry of trusted ledgers ${file} is not used: ${bad}. Check what it lists, then make it a regular file in a folder only you can write (chmod 600 and chmod 700), or remove it`);
  const exists = isDir(dir);
  let token = exists ? readToken(dir) : null;
  if (!token && exists) {
    let there = false;
    try { fs.lstatSync(path.join(dir, TOKEN)); there = true; } catch { /* none: made below */ }
    if (there) throw new WlError(`${path.join(dir, TOKEN)} is not a token only you can write: check it, remove it, and run wl trust again`);
  }
  const fresh = !token;
  if (fresh) token = crypto.randomBytes(32).toString('hex');
  const digest = digestOf(token);
  if (registered(env).get(real)?.has(digest)) return { real, added: false, token: null };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${digest} ${real}\n`, { mode: 0o600 });
  } catch (e) {
    throw new WlError(`could not add ${real} to the registry of trusted ledgers ${file} (${e.message}), so the ledger is not made: set WL_STATE_DIR to a folder you can write`);
  }
  if (fresh && exists) writeToken(dir, token);
  return { real, added: true, token: fresh && !exists ? token : null };
}

/** Make the ledger folder; outside git (a .agent-ledger) it is registered first, then its token written (WP-5/R5, R27). */
function ensureLedgerDir(p) {
  if (isDir(p.dir)) return;
  const t = path.basename(p.dir) === '.agent-ledger' ? trustLedger(p.dir) : null;
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  if (t?.token) writeToken(p.dir, t.token);
}

/** What to do about a ledger folder `dir` this account doesn't use, for the reason `why`. */
function remedy(dir, why, wl) {
  if ([NOT_MADE_HERE, REPLACED, NO_TOKEN].includes(why)) return `Run "${wl} trust ${dir}" in your own terminal only if it is yours (made before this check, moved here, or registered by an older wl); otherwise remove it.`;
  if (why.startsWith('other users can write')) return `If it is yours, make it yours alone (chmod -R go-w ${dir}) after checking what it holds; if not, remove it.`;
  if (why === SYMLINK) return 'To use the ledger it points at, work in that ledger\'s own folder; otherwise remove the link.';
  if (why === LINE_BREAK) return 'Rename the folder so its path holds no line break.';
  if (why.startsWith('the registry ')) return 'Check what the registry lists, then make it a regular file in a folder only you can write (chmod 600 and chmod 700), or remove it.';
  return 'If it should be yours, ask its owner; if not, remove it.';
}

/** Why the .agent-ledger at cwd is not used, and what to do (`wl`: the command's name). */
export function refusedText(dir, wl = 'wl', why = NOT_MADE_HERE) {
  return `${dir} is not used: ${why}, so wl does not read it (it may have been planted: its packages are not shown, its checks never run). ${remedy(dir, why, wl)}`;
}

/** The line for an .agent-ledger at or above cwd that was passed over for `here` (the ledger used). */
export function ignoredText(dir, here, wl = 'wl', why = NOT_MADE_HERE) {
  return `wl: ignored ${dir}: ${why}, so this folder uses ${here}. ${remedy(dir, why, wl)}`;
}

/**
 * True the first time `parts` are asked about in this account's state folder (recorded then): a
 * notice said once per session (WP-5/R27). Best effort: where that can't be kept, every time.
 */
export function firstTime(parts, env = process.env) {
  const key = crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
  const file = path.join(stateDir(env), 'notices.json');
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { seen = {}; }
  if (seen[key]) return false;
  // in a state folder others could write (or swap), nothing is written: a link planted at the
  // temp name would be followed (WP-5/R28). The notice is then said again, as when it can't be kept
  if (unsafeRegistry(file)) return true;
  try {
    seen[key] = new Date().toISOString();
    const kept = Object.entries(seen).sort((a, b) => String(b[1]).localeCompare(String(a[1]))).slice(0, 200);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept)), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch { /* said again next time */ }
  return true;
}

/**
 * The ledger for cwd: {dir, ignored?, refused?, project?}.
 * - WL_LEDGER_DIR, or EVAL_WL_LEDGER_DIR (tests and evals only): absolute, or a relative name found
 *   by walking up from cwd (created at cwd if none exists yet). Every walk is from the folder
 *   the OS puts cwd in (foldersUp: WP-15/R14).
 * - In git: <git common dir>/agent-ledger, shared by every worktree.
 * - Outside git, for a session whose project folder (`project`: the hooks pass CLAUDE_PROJECT_DIR,
 *   which Claude Code sets for them; wl's commands pass none) is a git checkout: the project's
 *   ledger, with `project` (WP-21/R2). A session a `cd` moved out of its project still records
 *   there, never in a new ledger in the folder it moved to. A project folder that is not there, or
 *   that git can't answer for, is an error, never a ledger found from cwd instead. A project
 *   outside git: as below.
 * - Outside git, as git itself said (a git that can't answer is an error, never "outside"):
 *   the nearest .agent-ledger at or above cwd that this account uses (its registry
 *   names it, since wl made it or the owner trusted it, and it is this account's alone), else
 *   <cwd>/.agent-ledger (made, and registered, at the first write). Any other on the way is
 *   passed over (`ignored`: the nearest one's path, `why`), so one in between never hides a
 *   trusted ledger above it (WP-5/R19). With no ledger to use and an untrusted one at cwd itself,
 *   cwd is refused (`refused`: its path, `why`; `dir` null). An untrusted ledger is never read.
 */
export function findLedger(cwd = process.cwd(), env = process.env, { project = null } = {}) {
  const override = env.WL_LEDGER_DIR || env.EVAL_WL_LEDGER_DIR; // EVAL_*: what claude plugin eval passes through
  if (override) {
    if (path.isAbsolute(override)) return { dir: override };
    const up = foldersUp(cwd, env);
    return { dir: up.map((d) => path.join(d, override)).find(isDir) ?? path.join(up[0], override) };
  }
  const common = gitCommonDir(cwd);
  if (common) return { dir: path.join(common, 'agent-ledger') };
  if (project) {
    if (!path.isAbsolute(project) || !isDir(project)) {
      throw coded('WL_CANT_TELL', `the session's project folder ${project} (CLAUDE_PROJECT_DIR) is not ${path.isAbsolute(project) ? 'a directory' : 'an absolute path'}, so wl can't tell which ledger this session uses, and none was made`);
    }
    const home = gitCommonDir(project);
    if (home) return { dir: path.join(home, 'agent-ledger'), project };
  }
  const up = foldersUp(cwd, env);
  const here = path.join(up[0], '.agent-ledger');
  let passed = null; // the nearest ledger passed over: {dir, why}
  for (const d of up) {
    const cand = path.join(d, '.agent-ledger');
    if (!isDir(cand)) continue;
    const why = distrust(cand, env);
    if (!why) return passed ? { dir: cand, ignored: passed.dir, why: passed.why } : { dir: cand };
    passed ??= { dir: cand, why };
  }
  if (!passed) return { dir: here };
  if (passed.dir === here) return { dir: null, refused: here, why: passed.why };
  return { dir: here, ignored: passed.dir, why: passed.why };
}

/** The ledger directory for cwd (findLedger, with its options); a refused ledger throws, saying why. */
export function resolveLedgerDir(cwd = process.cwd(), env = process.env, opts = {}) {
  const r = findLedger(cwd, env, opts);
  if (r.refused) throw new WlError(refusedText(r.refused, 'wl', r.why));
  return r.dir;
}

export function ledgerPaths(dir) {
  return {
    dir,
    file: path.join(dir, 'ledger.json'),
    lock: path.join(dir, 'lock'),
    backups: path.join(dir, 'backups'),
    errors: path.join(dir, 'errors.log'),
    metrics: path.join(dir, 'metrics.jsonl'),
    chain: path.join(dir, 'chain.jsonl'),
    chainOld: path.join(dir, 'chain.1.jsonl'),
  };
}

/** The file that holds revision `rev` (every commit publishes one; the last 20 are kept). */
export function revPath(p, rev) {
  return path.join(p.backups, `ledger.${String(rev).padStart(9, '0')}.json`);
}

export function emptyLedger() {
  return {
    version: LEDGER_VERSION > BRIEF_FORMAT ? LEDGER_VERSION : BRIEF_FORMAT - 1,
    rev: 0,
    project: '',
    seq: { ask: 0, wp: 0, session: 0 },
    sessions: {},
    asks: [],
    packages: [],
    gate: {},
    sweep: {},
    log: [],
    counters: { blocks: 0, yields: 0 },
    feedback: [],
  };
}

function normalize(L) {
  const base = emptyLedger();
  for (const k of Object.keys(base)) if (L[k] === undefined) L[k] = base[k];
  for (const k of Object.keys(base.seq)) if (L.seq[k] === undefined) L.seq[k] = 0;
  for (const k of Object.keys(base.counters)) if (L.counters[k] === undefined) L.counters[k] = 0;
  return L;
}

/** The ledger in `raw`, and the version the file itself stores (`stored`: undefined when it has none, which normalize fills in). */
function parseLedger(raw, where, p) {
  try {
    const o = JSON.parse(raw);
    const stored = o?.version;
    return { L: normalize(o), stored };
  } catch (e) {
    throw new WlError(`${where} is not valid JSON (${e.message}). It was left as it is; the last good versions are in ${p.backups}`);
  }
}

function readIf(file) {
  try { return fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

/** The numbers of the revision files in backups/, ascending: [] only when there is no backups folder (ENOENT). A folder that can't be listed is an error, never "no revisions" (WP-15/R10). */
function revNumbers(p) {
  let names;
  try { names = fs.readdirSync(p.backups); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new WlError(`the kept revisions in ${p.backups} can't be listed (${e.code ?? e.message}), so wl can't tell what the ledger's newest revision is; nothing was written`);
  }
  return names.map((n) => /^ledger\.(\d+)\.json$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
}

/**
 * The newest committed ledger: ledger.json, rolled forward over any revision file a commit
 * published but did not finish copying to ledger.json (it died in between); when ledger.json
 * is missing, the newest revision file. Returns {L, raw, mainRaw, restored, stored}: `stored` is
 * the version the resolved file holds itself (undefined: no such field, or no ledger at all).
 * A ledger resolved in a newer format than this wl knows is refused (WL_NEWER_FORMAT), whichever
 * file it came from; only a caller that reads and never acts on it passes {newer: true} (WP-14/R6).
 */
export function readLatest(p, { newer = false } = {}) {
  resolved = null;
  // each file as it was just before it was read: one swapped in between is read again (confirmFormat)
  const printOf = (file) => { try { return fingerprint(file); } catch { return null; /* not known: nothing is remembered */ } };
  const main = printOf(p.file);
  const mainRaw = readIf(p.file);
  let raw = mainRaw;
  let L;
  let stored; // the version the resolved file stores itself (WP-14/R14)
  let restored = false;
  let from = p.file; // the file the answer comes from, and what it looked like
  let print = main;
  if (raw) {
    ({ L, stored } = parseLedger(raw, 'ledger.json', p));
  } else {
    const newest = revNumbers(p).at(-1);
    if (newest === undefined) return { L: emptyLedger(), raw: null, mainRaw: null, restored: false };
    from = revPath(p, newest);
    print = printOf(from);
    raw = fs.readFileSync(from);
    ({ L, stored } = parseLedger(raw, path.basename(from), p));
    restored = true;
  }
  for (;;) {
    const file = revPath(p, L.rev + 1);
    const was = printOf(file);
    const next = readIf(file);
    if (!next) break;
    raw = next;
    from = file;
    print = was;
    ({ L, stored } = parseLedger(next, path.basename(file), p));
  }
  // remembered with the file the reader resolved (WP-14/R9), ledger.json missing included ('none')
  if (main && print && Number.isInteger(L.rev)) resolved = { dir: p.dir, main, from, print, rev: L.rev, version: L.version, stored };
  if (!newer) refuseNewer(p, L.version);
  return { L, raw, mainRaw, restored, stored };
}

export function readLedger(p, opts) {
  return readLatest(p, opts).L;
}

export function fingerprint(file) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}`;
  } catch (e) {
    if (e.code === 'ENOENT') return 'none';
    throw e;
  }
}

const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
function sleep(ms) { Atomics.wait(SLEEPER, 0, 0, ms); }

// ---------- the lock ----------
//
// The lock is a directory `lock` holding one file, `owner.<token>`: the holder's pid, its
// process start time and the token. It is taken by renaming a complete candidate directory
// onto the name, which succeeds only while `lock` is absent or empty: so a lock never exists
// without its owner, and of two takers only one wins. The token in the file's name is the
// lock's identity. Release and recovery remove only the owner file they mean, by that name,
// and then the directory only if it is empty (rmdir): a late release or a late recovery can
// never move or remove a lock a newer writer holds, since that lock's file has another name.
// A recovery is claimed by renaming that file out of the lock (one rename wins; racing
// unlinks can all report success on APFS), so exactly one recoverer reports it.
// A lock is broken only because its holder's process is gone (kill -0 fails, or the pid now
// belongs to a process with another start time), or, with no readable holder (damaged), when
// it is old. An older wl's lock (one file named `owner`) is read and recovered the same way, by
// that name, once its contents are checked again. The commit itself is compare-and-swap, so no
// update is lost even if a misjudged holder and its successor overlap.

const OWNER = 'owner.';

function ownerIn(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && Number.isInteger(o.pid) ? o : null;
  } catch { return null; }
}

/** Who holds the lock: 'free' (none, or an empty one), {pid, start, token, name}, or {damaged: [entries]}. */
function readOwner(p) {
  let names;
  try {
    names = fs.readdirSync(p.lock);
  } catch (e) {
    if (e.code === 'ENOENT') return 'free';
    if (e.code === 'ENOTDIR') throw new WlError(`the ledger lock ${p.lock} is a file, not a directory; if no wl is running, remove it`);
    throw e;
  }
  if (!names.length) return 'free';
  if (names.length === 1 && (names[0] === 'owner' || names[0].startsWith(OWNER))) {
    const o = ownerIn(path.join(p.lock, names[0]));
    if (o && (names[0] === 'owner' || names[0] === OWNER + o.token)) return { ...o, name: names[0] };
  }
  return { damaged: names };
}

export function holderAlive({ pid, start }) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return false;
  }
  if (!start) return true;
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: timeoutFor(2000), env: { ...process.env, LC_ALL: 'C' } });
  if (r.status !== 0) return true; // can't tell: never break a possibly live holder
  const t = Date.parse(r.stdout.trim().replace(/\s+/g, ' '));
  return !Number.isFinite(t) || Math.abs(t - start) <= 2000; // ps has 1 s resolution
}

/**
 * Claim one entry of the lock, by its name, for this recoverer alone: it is moved out of the lock
 * to a name of this process's own, then removed. A rename has exactly one winner, which an
 * unlink does not (on APFS, processes racing to unlink one file can all be told they removed
 * it), so only the one that moved it may report the recovery. True only for that one.
 */
function claimEntry(p, name, tag) {
  const claimed = `${p.lock}.dead.${String(tag).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || 'x'}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try { fs.renameSync(path.join(p.lock, name), claimed); } catch { return false; } // gone: claimed by another, or released
  try { fs.rmSync(claimed, { recursive: true, force: true }); } catch { /* tidy() takes it later */ }
  return true;
}

/**
 * Recover a dead holder's lock: claim its owner file, by its name, then remove the lock if empty.
 * True only for the one recoverer. What it did goes to `notes`, not to errors.log: that is a write
 * beside the ledger, made only once the full read has confirmed its format (update(): WP-14/R9).
 */
function reclaim(p, judged, why, notes) {
  if (judged.name === 'owner') {
    // an older wl's file has no identity in its name: it must still be the one judged
    const now = ownerIn(path.join(p.lock, judged.name));
    if (now?.token !== judged.token || now?.pid !== judged.pid) return false;
  }
  if (!claimEntry(p, judged.name, judged.token)) return false;
  try { fs.rmdirSync(p.lock); } catch { /* not empty, or taken by now */ }
  notes.push(`broke a stale lock (${why}; holder pid ${judged.pid})`);
  return true;
}

/** A lock with no readable holder, old enough: whoever claims its first entry removes the rest and it. */
function reclaimDamaged(p, entries, why, notes) {
  if (!entries.length || !claimEntry(p, entries[0], 'damaged')) return false;
  for (const n of entries.slice(1)) claimEntry(p, n, 'damaged');
  try { fs.rmdirSync(p.lock); } catch { /* not empty, or taken by now */ }
  notes.push(`broke a stale lock (${why}; holder unknown)`);
  return true;
}

/** Leftovers: abandoned candidates, and the tombstones and set-asides of older wl versions. */
function tidy(p) {
  let names;
  try { names = fs.readdirSync(p.dir); } catch { return; }
  const cut = Date.now() - TIDY_AFTER_MS;
  for (const n of names) {
    if (!/^lock\.(dead|cand|rel|stale)\./.test(n)) continue;
    const f = path.join(p.dir, n);
    try { if (fs.statSync(f).mtimeMs < cut) fs.rmSync(f, { recursive: true, force: true }); } catch { /* gone */ }
  }
}

function acquire(p, { staleMs = LOCK_STALE_MS, waitMs = 15000, deadline = Infinity } = {}) {
  const token = crypto.randomUUID();
  const name = OWNER + token;
  const owner = JSON.stringify({ pid: process.pid, start: SELF_START, token, at: new Date().toISOString() });
  const until = Math.min(Date.now() + waitMs, deadline);
  const cand = `${p.lock}.cand.${token}`;
  const notes = []; // the locks this call recovered: logged by its caller, after the full read
  const makeCand = () => {
    fs.mkdirSync(cand, { recursive: true });
    fs.writeFileSync(path.join(cand, name), owner);
  };
  makeCand();
  let verdict = null; // cache the holder check for a second: ps costs a spawn
  let holder = null;
  try {
    for (;;) {
      try {
        fs.renameSync(cand, p.lock); // succeeds only onto no lock, or an empty one
        if (Math.random() < 0.05) tidy(p);
        return { token, name, owner, notes };
      } catch (e) {
        if (e.code === 'ENOENT') { makeCand(); continue; }
        if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e;
      }
      holder = readOwner(p);
      if (holder === 'free') continue;
      if (holder.damaged) {
        // no readable holder (damaged, or an older version mid-write): only age can tell
        let st = null;
        try { st = fs.statSync(p.lock); } catch { continue; }
        if (Date.now() - st.mtimeMs > staleMs) { reclaimDamaged(p, holder.damaged, 'no holder recorded', notes); continue; }
      } else if (holder.pid === process.pid && holder.start === SELF_START) {
        // update() is synchronous, so this process holds no lock now: it leaked one
        reclaim(p, holder, 'left by this process', notes); continue;
      } else {
        const key = `${holder.pid}:${holder.start}:${holder.token}`;
        if (!verdict || verdict.key !== key || Date.now() - verdict.at > 1000) verdict = { key, alive: holderAlive(holder), at: Date.now() };
        if (!verdict.alive) { reclaim(p, holder, `holder process ${holder.pid} has ended`, notes); verdict = null; continue; }
      }
      if (Date.now() > until) {
        const who = holder && !holder.damaged ? ` by process ${holder.pid}, still running` : '';
        if (Date.now() > deadline) checkBudget(`waiting for the ledger lock${who ? ` (held${who})` : ''}`, deadline);
        throw coded('WL_BUSY', `the ledger is locked${who} (${p.lock}); try again in a moment`);
      }
      sleep(5 + Math.floor(Math.random() * 20));
    }
  } catch (e) {
    // no lock taken, so no caller will read the ledger: a recovery made on the way is still logged,
    // by a full read of its own, unless that read says the format is newer (WP-14/R9); where the
    // read fails, the look at the header decides, as in confirmFormat (WP-14/R10)
    if (notes.length) {
      let version = null;
      try { version = readLatest(p, { newer: true }).L.version; } catch {
        try { version = resolvedVersion(p); } catch { /* unreadable: no format to refuse */ }
      }
      if (!(Number.isInteger(version) && version > LEDGER_VERSION)) for (const n of notes.splice(0)) appendError(p, 'lock', n);
    }
    throw e;
  } finally {
    try { fs.rmSync(cand, { recursive: true, force: true }); } catch { /* taken, or gone */ }
  }
}

/**
 * Run `fn` holding an exclusive lock of its own at `lock` (a directory beside the ledger's data, as
 * the ledger's own lock: one holder, a dead holder's lock recovered). For a file beside the ledger
 * that several hooks read, change and replace (holds/yields.json: WP-14/R13). Where the lock can't
 * be taken within `waitMs`, WL_BUSY is thrown and `fn` does not run.
 */
export function withLockAt(p, lock, fn, { waitMs = 1000 } = {}) {
  const q = { ...p, lock };
  const held = acquire(q, { waitMs });
  try { return fn(); } finally { release(q, held); }
}

function ownsLock(p, lock) {
  try { return fs.readFileSync(path.join(p.lock, lock.name), 'utf8') === lock.owner; } catch { return false; }
}

/** This lock's own owner file only, by its name, then the lock if empty: one that changed hands is never touched. */
function release(p, lock) {
  try { fs.unlinkSync(path.join(p.lock, lock.name)); } catch { return; }
  try { fs.rmdirSync(p.lock); } catch { /* taken by the next writer already */ }
}

// ---------- the hash chain ----------
//
// Every commit appends {n, rev, at, op, actor, prev, state, h} to chain.jsonl: `state` is the
// sha-256 of the ledger file that commit wrote, `prev` the previous entry's `h`, and `h` the
// hash of the entry itself; the ledger records the chain head it was built on. So the newest
// entry always seals the current file: a file edited outside wl no longer matches it, and
// the next commit (and `wl status`, at once) says so. The break is recorded in the chain and
// in the ledger's `audit` list, with what the edit changed, until the owner acknowledges it.

const ENTRY_KEYS = ['n', 'rev', 'at', 'op', 'actor', 'kind', 'detail', 'prev', 'state'];
export function entryHash(e) {
  return sha256(JSON.stringify(ENTRY_KEYS.map((k) => [k, e[k] ?? null])));
}

function lastLineOf(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return null;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const s = buf.toString('utf8');
    const lines = s.split('\n');
    const partial = !s.endsWith('\n');
    if (partial) lines.pop();
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      try { return { e: JSON.parse(lines[i]), partial }; } catch { return { e: null, partial: true }; }
    }
    return null;
  } finally { fs.closeSync(fd); }
}

/** The newest chain entry ({e, partial}), or null when there is no chain yet. */
export function chainTail(p) {
  return lastLineOf(p.chain) ?? lastLineOf(p.chainOld);
}

/** Every chain entry, oldest first, with unreadable lines reported. */
export function readChain(p) {
  const entries = [];
  const bad = [];
  for (const f of [p.chainOld, p.chain]) {
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
    raw.split('\n').forEach((line, i) => {
      if (!line) return;
      try { entries.push(JSON.parse(line)); } catch { bad.push(`${path.basename(f)} line ${i + 1}`); }
    });
  }
  return { entries, bad };
}

/** What breaks the chain's continuity from end to end (the checks wl audit makes), or [] when it is whole. */
export function chainGaps(p) {
  const { entries, bad } = readChain(p);
  const out = bad.map((b) => `a line that cannot be read: ${b}`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (entryHash(e) !== e.h) out.push(`entry #${e.n} does not match its own hash`);
    else if (i > 0 && e.prev !== entries[i - 1].h) out.push(`entry #${e.n} does not follow #${entries[i - 1].n}: entries were removed, reordered or inserted`);
  }
  return out;
}

function appendChain(p, e) {
  const entry = { ...e };
  entry.h = entryHash(entry);
  try { if (fs.statSync(p.chain).size >= CHAIN_MAX) fs.renameSync(p.chain, p.chainOld); } catch { /* none yet */ }
  let lead = '';
  try {
    const st = fs.statSync(p.chain);
    if (st.size) {
      const fd = fs.openSync(p.chain, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (b[0] !== 0x0a) lead = '\n'; // a torn last line stays a line of its own (wl audit reports it)
    }
  } catch { /* new file */ }
  fs.appendFileSync(p.chain, `${lead}${JSON.stringify(entry)}\n`, { mode: 0o600 });
  return entry;
}

/** A committed revision whose content is known to match its chain entry, parsed, or null. */
function verifiedRev(p, rev, state) {
  const raw = readIf(revPath(p, rev));
  if (!raw || sha256(raw) !== state) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * Compare what is on disk with the chain's newest entry. Returns {tail, breaks}: each break
 * is {kind: 'external-edit' | 'unlogged' | 'start', detail, changes, raw}.
 */
export function checkChain(p, snap = readLatest(p)) {
  const t = chainTail(p);
  const tail = t?.e ?? null;
  const breaks = [];
  if (!snap.raw) {
    // no ledger.json and no kept revision: a new ledger, unless the chain records commits (WP-15/R10)
    if (tail) breaks.push({ kind: 'external-edit', detail: `ledger.json and its kept revisions are gone, though the chain records rev ${tail.rev} (deleted outside wl)`, changes: [], raw: null });
    return { tail, breaks };
  }
  const H = sha256(snap.raw);
  if (!tail) {
    if (snap.L.chain) breaks.push({ kind: 'external-edit', detail: 'the chain file is missing or unreadable (deleted or edited outside wl)', changes: [], raw: snap.raw });
    else breaks.push({ kind: 'start', detail: `the chain starts at rev ${snap.L.rev} (a ledger written before the chain existed)`, changes: [], raw: snap.raw });
    return { tail, breaks };
  }
  if (H !== tail.state) {
    const good = verifiedRev(p, tail.rev, tail.state);
    if (snap.L.chain?.head === tail.h && snap.L.rev === tail.rev + 1) {
      breaks.push({ kind: 'unlogged', detail: `rev ${snap.L.rev} was written without its chain entry: an interrupted write, or an edit made to look like one`, changes: good ? summarizeChange(good, snap.L) : [], raw: snap.raw });
    } else {
      const changes = good ? summarizeChange(good, snap.L) : [];
      breaks.push({
        kind: 'external-edit',
        detail: `the ledger no longer matches its last commit (rev ${tail.rev}, ${tail.op} by ${String(tail.actor).slice(0, 8)} at ${tail.at})${good ? '' : '; no verified copy of that revision is left to compare with'}`,
        changes, raw: snap.raw,
      });
    }
  } else if (snap.mainRaw && !snap.mainRaw.equals(snap.raw)) {
    // the newest revision is sealed, but ledger.json is not it: one behind is an interrupted copy
    let mainL = null;
    try { mainL = JSON.parse(snap.mainRaw); } catch { /* reported below */ }
    const prev = readIf(revPath(p, snap.L.rev - 1));
    if (!(mainL?.rev === snap.L.rev - 1 && prev && prev.equals(snap.mainRaw))) {
      breaks.push({ kind: 'external-edit', detail: `ledger.json is not the newest commit (rev ${snap.L.rev}); it was replaced or edited outside wl`, changes: mainL ? summarizeChange(snap.L, mainL) : ['ledger.json is not valid JSON'], raw: snap.mainRaw });
    }
  }
  return { tail, breaks };
}

function keepEditedCopy(p, n, raw) {
  if (!raw) return null;
  try {
    fs.mkdirSync(p.backups, { recursive: true, mode: 0o700 });
    const f = path.join(p.backups, `edited.${String(n).padStart(9, '0')}.json`);
    fs.writeFileSync(f, raw, { mode: 0o600 });
    const old = fs.readdirSync(p.backups).filter((x) => /^edited\.\d+\.json$/.test(x)).sort();
    for (const x of old.slice(0, Math.max(0, old.length - EDITED_KEPT))) fs.rmSync(path.join(p.backups, x), { force: true });
    return path.relative(p.dir, f);
  } catch { return null; }
}

/** For the owner, at session start: the open breaks in one sentence ('' when there are none). */
export function tamperMessage(L, wl = 'wl') {
  const acked = L.audit?.acked ?? 0;
  const open = (L.audit?.breaks ?? []).filter((b) => b.kind !== 'start' && !(acked >= b.n));
  if (!open.length) return '';
  const last = open.at(-1);
  const what = last.kind === 'unlogged' ? 'written without its chain entry (an interrupted write, or a direct edit)' : 'edited outside wl';
  return `wl: the work ledger was ${what}${open.length > 1 ? ` (${open.length} times; last found ${last.at})` : ` (found ${last.at})`}${last.changes?.length ? `: ${last.changes.slice(0, 3).join('; ')}` : ''}. ${wl} audit shows what changed.`;
}

/**
 * The chain in one line, for wl status (live: the ledger against the chain's newest entry, and
 * the whole chain's continuity, as wl audit checks it) and the session-start context (recorded
 * breaks only); '' when it is whole.
 */
export function chainNotice(p, L, { live = true } = {}) {
  const open = (L.audit?.breaks ?? []).filter((b) => b.kind !== 'start' && !(L.audit.acked >= b.n));
  let now = null;
  if (live) {
    try {
      const snap = readLatest(p, { newer: true }); // wl status: it only reads
      const found = checkChain(p, snap).breaks.filter((b) => b.kind !== 'start');
      if (found.length) now = found[0];
      else {
        const gaps = chainGaps(p);
        if (gaps.length) now = { kind: 'chain', detail: `${gaps[0]}${gaps.length > 1 ? `; ${gaps.length - 1} more` : ''}`, changes: [] };
      }
    } catch (e) { now = { kind: 'external-edit', detail: e.message, changes: [] }; }
  }
  if (!open.length && !now) return '';
  const parts = [];
  if (now?.kind === 'chain') parts.push(`the hash chain was changed outside wl (${now.detail})`);
  else if (now) parts.push(`the ledger was changed outside wl since its last commit (${now.kind === 'unlogged' ? 'an interrupted write, or a direct edit' : 'a direct edit'}${now.changes?.length ? `: ${now.changes.slice(0, 3).join('; ')}` : ''})`);
  if (open.length) {
    const last = open.at(-1);
    parts.push(`${open.length} recorded break${open.length === 1 ? '' : 's'} in the hash chain, last at ${last.at} (${last.kind === 'unlogged' ? 'interrupted write or direct edit' : 'edited outside wl'}${last.changes?.length ? `: ${last.changes.slice(0, 3).join('; ')}` : ''})`);
  }
  return `Tamper evidence: ${parts.join('; ')}. Run wl audit to see what changed.`;
}

// ---------- commits ----------

function fsyncPath(p) {
  try {
    const fd = fs.openSync(p, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* not supported everywhere */ }
}

function writeTemp(dir, json) {
  const tmp = path.join(dir, `.ledger.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, json);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return tmp;
}

/**
 * Publish revision `rev`: an exclusive create (link), so only one writer can ever make it.
 * The link is the commit point, so the budget is checked immediately before it, after the
 * temporary file's write and fsync (which can take long): a run past its deadline publishes
 * nothing.
 */
function publish(p, json, rev, deadline) {
  fs.mkdirSync(p.backups, { recursive: true, mode: 0o700 });
  const tmp = writeTemp(p.dir, json);
  try {
    checkBudget('publishing the ledger', deadline);
    fs.linkSync(tmp, revPath(p, rev));
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fsyncPath(p.backups);
  return true;
}

/** ledger.json, for people and jq: its own copy (an edit in place never touches a revision file). */
function writeMain(p, json) {
  const tmp = writeTemp(p.dir, json);
  let print = null; // the file's own, taken before the rename (which keeps all three): never another writer's
  try { print = fingerprint(tmp); } catch { /* not known */ }
  fs.renameSync(tmp, p.file);
  fsyncPath(p.dir);
  return print;
}

/**
 * A ledger as wl writes it: two-space JSON whose first two keys are `version` and `rev`, the
 * header the quick look reads (HEADER, WP-14/R7). The header's text is built here, not left to key
 * order (WP-14/R8): JavaScript serializes integer-like keys ("0") before every other, wherever
 * they were added, so such a key of another tool's went before the header. Every other key keeps
 * its place, after it.
 */
function serialize(L) {
  const { version, rev, ...rest } = L;
  const body = JSON.stringify(rest, null, 2);
  return `{\n  "version": ${JSON.stringify(version)},\n  "rev": ${JSON.stringify(rev)}${body === '{}' ? '\n' : `,${body.slice(1, -1)}`}}\n`;
}

function pruneBackups(p) {
  let revs;
  try { revs = revNumbers(p); } catch (e) { appendError(p, 'prune', e); return; } // nothing pruned: logged, and the commit stands
  for (const n of revs.slice(0, Math.max(0, revs.length - BACKUPS_KEPT))) {
    try { fs.unlinkSync(revPath(p, n)); } catch { /* ignore */ }
  }
}

/**
 * Apply fn to the ledger under the lock and commit it with compare-and-swap: fn must leave
 * ledger.json as it was read (no write outside the lock) and the lock still ours, and the
 * new revision file must not exist yet; otherwise fn is re-applied to fresh data. All
 * attempts share one deadline (opts.deadline, and the hook budget), checked before every
 * attempt takes the lock, the first one too, and again immediately before the revision is
 * linked: a run past its budget commits nothing. fn must be pure apart from the ledger it
 * is given. opts.op and opts.actor label the chain entry.
 */
export function update(p, fn, opts = {}) {
  ensureLedgerDir(p);
  refuseNewer(p, resolvedVersion(p)); // before the lock too: a newer wl's lock is left alone
  const deadline = Math.min(opts.deadline ?? Infinity, getDeadline());
  let lastConflict = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    checkBudget(attempt > 0 ? `committing the ledger (attempt ${attempt + 1}: ${lastConflict})` : 'starting a ledger write', deadline);
    const lock = acquire(p, { ...opts, deadline });
    try {
      const before = fingerprint(p.file);
      // a stale lock this attempt broke is logged once the full read has confirmed the format: on a
      // newer one the line is dropped, as every write beside that ledger is (WP-14/R9)
      const noted = () => { for (const n of lock.notes.splice(0)) appendError(p, 'lock', n); };
      let snap;
      try { snap = readLatest(p); } catch (e) {
        if (e?.code === 'WL_NEWER_FORMAT') throw e;
        // a read that failed (EIO, or JSON this reader can't normalize) says nothing of the format:
        // the look at the header decides (WP-14/R10), and a newer one is refused, the note dropped
        // (a look that fails too shows no format to refuse: the note is logged, this error stands. WP-14/R11)
        let version = null;
        try { version = resolvedVersion(p); } catch { /* unreadable: no format to refuse */ }
        refuseNewer(p, version);
        noted();
        throw e;
      }
      const L = snap.L;
      refuseNewer(p, L.version);
      noted();
      const rev0 = L.rev;
      const now = new Date().toISOString();
      const { tail, breaks } = checkChain(p, snap);
      let n = tail?.n ?? 0;
      const found = breaks.map((b) => ({ ...b, n: ++n }));
      if (found.some((b) => b.kind !== 'start')) {
        L.audit ??= { breaks: [], acked: 0 };
        for (const b of found) {
          if (b.kind === 'start') continue;
          L.audit.breaks.push({ n: b.n, at: now, kind: b.kind, rev: L.rev, detail: mask(b.detail, 300), changes: b.changes.map((c) => mask(c, 120)) });
        }
        L.audit.breaks = L.audit.breaks.slice(-50);
      }
      const result = fn(L);
      if (result && result[SKIP]) return result.value;
      if (opts.beforeCommit) opts.beforeCommit(attempt);
      if (fingerprint(p.file) !== before || !ownsLock(p, lock)) {
        lastConflict = fingerprint(p.file) !== before ? 'the ledger changed under the lock' : 'the lock was taken over';
        continue;
      }
      L.rev = rev0 + 1;
      let prev = tail?.h ?? 'genesis';
      const entries = found.map((b) => {
        const e = { n: b.n, rev: rev0, at: now, op: 'detect', actor: opts.actor ?? 'wl', kind: b.kind, detail: mask(b.detail, 300), prev, state: b.raw ? sha256(b.raw) : tail?.state ?? null };
        e.h = entryHash(e);
        prev = e.h;
        return { e, raw: b.raw };
      });
      L.chain = { head: prev };
      // format 4 only when the ledger holds a brief: otherwise an older wl can still read what this one wrote
      const want = LEDGER_VERSION > BRIEF_FORMAT || holdsBrief(L) ? LEDGER_VERSION : BRIEF_FORMAT - 1; // a format past the brief's stamps itself
      if (!(L.version >= want)) L.version = want;
      // `version` and `rev` first, whatever order the file read had them in and whatever other keys
      // it holds (serialize)
      const json = serialize(L);
      if (opts.beforeRename) opts.beforeRename(attempt); // test seam: a writer stalled after its last check
      // read again: a sweep that ran past the deadline extends it for its commit (budget.js extendDeadline)
      const publishBy = Math.min(opts.deadline ?? Infinity, getDeadline());
      checkBudget('publishing the ledger', publishBy);
      if (!publish(p, json, L.rev, publishBy)) {
        lastConflict = `another writer committed rev ${L.rev} first`;
        continue;
      }
      for (const { e, raw } of entries) {
        if (e.kind !== 'start') e.copy = keepEditedCopy(p, e.n, raw);
        appendChain(p, e);
      }
      appendChain(p, { n: n + 1, rev: L.rev, at: now, op: opts.op ?? 'update', actor: opts.actor ?? 'wl', prev, state: sha256(json) });
      const main = writeMain(p, json);
      // what this commit wrote is what the reader would resolve: no second read to confirm it (confirmFormat)
      // (in the reader's own shape, WP-14/R10: the file resolved is ledger.json, as just written)
      resolved = main ? { dir: p.dir, main, from: p.file, print: main, rev: L.rev, version: L.version, stored: L.version } : null;
      pruneBackups(p);
      return result;
    } finally {
      release(p, lock);
    }
  }
  throw coded('WL_COMMIT_RETRIES', `could not commit the ledger after ${MAX_ATTEMPTS} attempts (${lastConflict})`);
}

function rotate(file, max) {
  try {
    if (fs.statSync(file).size >= max) fs.renameSync(file, file + '.1');
  } catch { /* missing: nothing to rotate */ }
}

export function appendError(p, context, err) {
  try {
    ensureLedgerDir(p);
    rotate(p.errors, ERRORS_MAX);
    const raw = typeof err === 'string' ? err : (err && (err.stack || err.message)) || String(err);
    const line = `${new Date().toISOString()} [${context}] ${mask(raw).replace(/\n/g, '\n    ')}\n`;
    fs.appendFileSync(p.errors, line, { mode: 0o600 });
  } catch { /* the log itself must never throw */ }
}

export function appendMetric(p, obj) {
  try {
    ensureLedgerDir(p);
    rotate(p.metrics, METRICS_MAX);
    fs.appendFileSync(p.metrics, JSON.stringify(obj) + '\n', { mode: 0o600 });
  } catch { /* metrics are best effort */ }
}

/**
 * The records of metrics.jsonl.1 and metrics.jsonl, oldest first. It reads what it can (WP-15/R12):
 * a file that is there and can't be read is not "no records" (WP-15/R10), and never hides the
 * other file's; it is named in `unread` on the returned list (a string; absent when all was read),
 * for the caller to say.
 */
export function readMetrics(p) {
  const out = [];
  const unread = [];
  for (const f of [p.metrics + '.1', p.metrics]) {
    let raw = '';
    try { raw = fs.readFileSync(f, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') continue; // none yet
      unread.push(`${f} can't be read (${e.code ?? e.message})`);
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* a line cut by a crash: skipped */ }
    }
  }
  if (unread.length) out.unread = unread.join('; ');
  return out;
}
