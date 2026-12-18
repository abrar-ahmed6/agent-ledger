// Evidence: `wl verify` (tested / observed / inspected / independent), the
// tree fingerprint it is bound to, staleness, and `wl close` with its
// reconciliation table.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { WlError, readLedger, update, noWrite, appendError, refuseNewerFormat, saysOutsideGit, gitFailure } from './store.js';
import { timeoutFor } from './budget.js';
import { confirmPending } from './reconcile.js';
import { readVerdict, findingsText } from './verdict.js';
import { packageProblem, reviewProblem, coveringReview, consequentialWhy, fileList, reviewDue } from './gate.js';
import { mask, maskCut } from './mask.js';
import {
  iso, clip, resolveReq, resolvePkg, assertOwner, recordVerified, setCheck, validateCheck,
  checkOwnerWords, evidenceLabel, pkgLog, glog, recordUnworded, PKG_OPEN, REQ_FINAL,
} from './model.js';

export const TAIL_BYTES = 2048;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const GIT_TIMEOUT_MS = 120 * 1000;
// pipefail: `npm test | tail -20` must fail when the tests fail
const SHELL = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
// the snapshot commit's identity: fixed, so it never depends on the user's git config
const SNAP_ID = { GIT_AUTHOR_NAME: 'wl', GIT_AUTHOR_EMAIL: 'wl@localhost', GIT_COMMITTER_NAME: 'wl', GIT_COMMITTER_EMAIL: 'wl@localhost' };

function gitRaw(cwd, args, env = null) {
  const r = spawnSync('git', args, {
    cwd, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutFor(GIT_TIMEOUT_MS),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(env ?? {}) }, // never refresh the real index as a side effect
  });
  if (r.status !== 0) return null;
  return r.stdout;
}
function gitOut(cwd, args, env = null) {
  const b = gitRaw(cwd, args, env);
  return b === null ? null : b.toString('utf8').trim();
}
/** Like gitRaw, but keeps what git said when it failed: {ok, out, err}, and all it wrote to stderr (`said`), failed or not. */
function gitTry(cwd, args, env = null) {
  const r = spawnSync('git', args, {
    cwd, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutFor(GIT_TIMEOUT_MS),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(env ?? {}) },
  });
  const said = String(r.stderr ?? '').trim();
  const err = `${r.error ? `${r.error.code ?? r.error.message} ` : ''}${said.split('\n').slice(-2).join(' ')}`.trim();
  return { ok: r.status === 0, out: r.stdout, err: err || `exit ${r.status}`, said, r };
}
/**
 * The first git call made in `cwd` (a rev-parse that names the checkout): {out} when git answered;
 * {outside: true} when `cwd` is outside any repository, as git itself said (store.js
 * saysOutsideGit); {error} for any other failure (WP-15/R8, R14): a git that is missing, was killed,
 * did not answer in time or refused the repository says nothing about where `cwd` is, so it is
 * never "outside git".
 */
function whereIs(cwd, args) {
  const t = gitTry(cwd, ['rev-parse', ...args], { LC_ALL: 'C' });
  const out = t.ok ? t.out.toString('utf8').trim() : '';
  if (out) return { out };
  // the matcher is exact, so it is handed what git wrote, not gitTry's trimmed `said` (WP-15/R17): the line with padding is no answer
  if (!t.ok && saysOutsideGit(t.r)) return { outside: true };
  return { error: mask(`git rev-parse failed: ${t.ok ? 'no answer' : gitFailure(t.r)}`, 300) };
}
/** The root of the checkout that holds `cwd`; null outside git, as git itself said. A git that did not say throws (WP-15/R11): its callers would take null as "outside git", or as the checkout's root. */
function topOf(cwd) {
  const w = whereIs(cwd, ['--show-toplevel']);
  if (w.error) throw new WlError(`git could not say which checkout ${path.resolve(cwd)} is in (${w.error}), so nothing was recorded: run it again once git answers`);
  return w.outside ? null : w.out;
}

/**
 * HEAD, branch and worktree root of the checkout at cwd (no tree). Outside git: no head, and the
 * folder itself. A git that did not say where cwd is throws (WP-15/R11): never "outside git".
 */
export function gitHead(cwd) {
  const top = topOf(cwd);
  if (!top) return { head: null, worktree: path.resolve(cwd), branch: null };
  return { head: gitOut(top, ['rev-parse', '--verify', '-q', 'HEAD']) || null, branch: gitOut(top, ['rev-parse', '--abbrev-ref', 'HEAD']) || null, worktree: top };
}

const sha = (s) => (s ? String(s).slice(0, 12) : 'none');

/**
 * Config entries for a git call ({key: value}), through git's environment as `git -c` passes them: appended
 * to GIT_CONFIG_PARAMETERS, after what the caller inherited there (a parent git's -c: wl run from a git hook
 * or alias), so these, the last, win; the rest of what came in stays. GIT_CONFIG_COUNT entries lost to an
 * inherited GIT_CONFIG_PARAMETERS (Codex's round 14: core.safecrlf=warn won over wl's false). Each entry is
 * quoted as git quotes one, 'key=value', a single quote in it as '\''; every git reads that form.
 */
function configEnv(entries, env = process.env) {
  const given = Object.entries(entries).map(([key, value]) => `'${`${key}=${value}`.replace(/'/g, "'\\''")}'`).join(' ');
  const inherited = String(env.GIT_CONFIG_PARAMETERS ?? '').trim();
  return { GIT_CONFIG_PARAMETERS: inherited ? `${inherited} ${given}` : given };
}

/** git status --porcelain=v1 -z: the changed paths, and the ignored ones (`!!`, with --ignored). */
function statusEntries(buf) {
  const fields = buf.toString('utf8').split('\0');
  const changed = [];
  const ignored = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f) continue;
    const xy = f.slice(0, 2);
    if (xy === '!!') ignored.push(f.slice(3));
    else {
      changed.push(f.slice(3));
      if (xy[0] === 'R' || xy[0] === 'C') i++; // a rename or copy: the next field is its source
    }
  }
  return { changed, ignored };
}

// ---------- what git can hide from a fingerprint ----------
//
// Index entries flagged assume-unchanged or skip-worktree hide their files from `git status`
// and `git add`: an edited or deleted file still looks committed. Their real bytes are counted
// instead: the temporary index the fingerprint is made with has those flags cleared, so add
// reads the files on disk. Byte conversions (eol and text attributes, filter and smudge
// drivers, ident, working-tree-encoding, core.autocrlf), and core.fileMode=false or
// core.symlinks=false, let a checkout's bytes or modes differ from what git's tree records, so
// two different checkouts can share a tree, and the snapshot's own checkout can differ from
// the files the agent has. Where any of these applies, wl reads the raw bytes too: verify
// refuses unless the snapshot's checkout holds the same bytes and modes as this checkout, and
// the evidence keeps a raw-bytes fingerprint that close compares.

const BYTE_ATTRS = new Set(['text', 'eol', 'crlf', 'filter', 'ident', 'working-tree-encoding']);
const isAttrFile = (p) => p === '.gitattributes' || p.endsWith('/.gitattributes');

/**
 * git ls-files -v -z: the entries flagged assume-unchanged (a lowercase tag) or skip-worktree (S),
 * and the .gitattributes files. -v lowercases the tag of any assume-unchanged entry, so an entry
 * with both flags is "s": it is in both lists, and both flags are cleared in the temporary index.
 */
function indexFlags(buf) {
  const out = { assume: [], skip: [], attributes: [] };
  for (const rec of buf.toString('utf8').split('\0')) {
    if (rec.length < 3) continue;
    const tag = rec[0];
    const p = rec.slice(2);
    if (tag === 'S' || tag === 's') out.skip.push(p);
    if (tag >= 'a' && tag <= 'z') out.assume.push(p);
    if (isAttrFile(p)) out.attributes.push(p);
  }
  return out;
}

/** The byte-changing attributes an attributes file sets (unset `-x` and unspecified `!x` change nothing). */
function convertingAttrs(content) {
  const found = new Set();
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // a pattern (or [attr]macro), then its attributes; a macro that sets one counts too
    for (const t of (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).slice(1)) {
      if (t.startsWith('-') || t.startsWith('!')) continue;
      const name = t.split('=')[0];
      if (BYTE_ATTRS.has(name)) found.add(name);
    }
  }
  return [...found];
}

/** What can make this checkout's bytes or modes differ from git's tree: one line each ([] when nothing can). */
function byteRisks(top, infoAttributes, attrFiles) {
  // a git var -l that failed hides core.autocrlf and the attributes files: said as a risk of its
  // own, so the raw bytes are read and compared, never taken as an empty config (WP-15/R10)
  const listed = gitOut(top, ['var', '-l']);
  const vars = listed ?? '';
  const last = (key) => {
    let v = null;
    for (const m of vars.matchAll(new RegExp(`^${key.replace(/\./g, '\\.')}=(.*)$`, 'gim'))) v = m[1].trim();
    return v;
  };
  const off = (v) => v !== null && /^(false|no|off|0)$/i.test(v);
  const risks = [];
  if (listed === null) risks.push('git var -l failed, so the settings that change bytes (core.autocrlf, the attributes files) are not known');
  const autocrlf = last('core.autocrlf');
  if (autocrlf !== null && !off(autocrlf)) risks.push(`core.autocrlf=${autocrlf}`);
  if (off(last('core.filemode'))) risks.push('core.fileMode=false');
  if (off(last('core.symlinks'))) risks.push('core.symlinks=false');
  const sources = [
    ...attrFiles.map((rel) => [rel, path.join(top, rel)]),
    ['.git/info/attributes', infoAttributes],
    [last('GIT_ATTR_GLOBAL'), last('GIT_ATTR_GLOBAL')],
    [last('GIT_ATTR_SYSTEM'), last('GIT_ATTR_SYSTEM')],
  ];
  for (const [label, file] of sources) {
    if (!file) continue;
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const attrs = convertingAttrs(content);
    if (attrs.length) risks.push(`${label} sets ${attrs.join(', ')}`);
  }
  return risks;
}

/** Each file of `tree` as it is under `dir`: its kind, exec bit and a hash of its raw bytes; and one hash of all. */
function rawEntries(dir, top, tree) {
  const ls = gitRaw(top, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  if (ls === null) return null;
  const entries = new Map();
  const all = crypto.createHash('sha256');
  for (const rec of ls.toString('utf8').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    if (rec.startsWith('160000')) continue; // a submodule: its contents are not checked out
    const p = rec.slice(tab + 1);
    const f = path.join(dir, p);
    let d;
    try {
      const st = fs.lstatSync(f);
      if (st.isSymbolicLink()) d = `link ${fs.readlinkSync(f)}`;
      else if (st.isFile()) d = `${st.mode & 0o100 ? 'x' : '-'} ${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`;
      else d = 'not a file';
    } catch { d = 'missing'; }
    entries.set(p, d);
    all.update(`${d}\t${p}\n`);
  }
  return { entries, hash: all.digest('hex') };
}

/** How `there` (the snapshot's checkout) differs from `here` (this checkout), in a few words, or ''. */
function bytesDiffer(here, there) {
  const out = [];
  for (const [p, d] of here) {
    const t = there.get(p);
    if (t === d) continue;
    const what = !t || t === 'missing' ? 'missing' : d[0] !== t[0] && d.slice(2) === t.slice(2) ? 'mode' : d.startsWith('link') || t.startsWith('link') ? 'kind' : 'bytes';
    out.push(`${p}: ${what}`);
  }
  return out.length ? `${out.slice(0, 3).join(', ')}${out.length > 3 ? `, and ${out.length - 3} more` : ''}` : '';
}

// git status and git add go past a path they can't open, access or read with a warning on stderr and exit
// status 0, leaving that path out (an untracked directory nobody can open, say): a snapshot made so is the
// tree without it, so it is unknown instead (WP-2/R29). Which of git's lines say so (matched in the C locale,
// so untranslated): "could not open directory" (a directory git can't list), "unable to access" (an ignore or
// attributes file it can't open), "Permission denied", and "unable to read". Any line that holds one counts.
// git's notes on line endings ("warning: in the working copy of '<path>', LF will be replaced by CRLF the next
// time Git touches it") put a path in verbatim, so a file's name could fake such a line, or a message's start
// (Codex's rounds 12 and 13); the snapshot's git status and git add run with core.safecrlf=false (snapshot,
// diskTree), so git prints no such notes at all (the bytes it stores are the same; where a conversion can
// change them, wl compares the bytes on disk: R27). What git prints besides is judged as it is: when unsure,
// block.
const UNREAD = [/could not open directory/, /unable to access/, /Permission denied/, /unable to read/];
const C_LOCALE = { LC_ALL: 'C' };

/** The first line git wrote to stderr (`said`) that says it couldn't open, access or read a path (above), or null. */
function unreadLine(said) {
  for (const raw of String(said ?? '').split('\n')) {
    const line = raw.trim();
    if (line && UNREAD.some((re) => re.test(line))) return line;
  }
  return null;
}

/** The tree of the files on disk (every tracked change and untracked, non-ignored file), through a temporary index. */
function diskTree(top, head, spec, flags) {
  const realIndex = gitOut(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const tmpIndex = path.join(os.tmpdir(), `wl-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  // not sparse: `git add` skips paths outside sparse-checkout patterns even with their skip-worktree
  // bit cleared, which would keep files the checkout does not have; and no notes on line endings (unreadLine)
  const env = { GIT_INDEX_FILE: tmpIndex, ...configEnv({ 'core.safecrlf': 'false', ...(flags.skip.length ? { 'core.sparseCheckout': 'false' } : {}) }) };
  try {
    // the real index's stat cache lets git hash only what changed. The copy keeps the second the
    // real index was written in: git reads again an entry whose file changed in that second or
    // later (racily clean), and a copy with a newer time would let a file rewritten at the same
    // size in that second keep its old content here while git status shows the change. The time
    // is read before the copy, so a write to the index meanwhile only makes the copy look older.
    if (realIndex && fs.existsSync(realIndex)) {
      try {
        const written = Math.floor(fs.statSync(realIndex).mtimeMs / 1000);
        fs.copyFileSync(realIndex, tmpIndex);
        fs.utimesSync(tmpIndex, written, written);
      } catch (e) {
        return { step: 'index copy', err: e.code ?? e.message };
      }
    } else if (head) { const rt = gitTry(top, ['read-tree', head], env); if (!rt.ok) return { step: 'read-tree', err: rt.err }; }
    // flagged entries are read from disk like any other (one flag per call: update-index takes one)
    for (const [flag, paths] of [['--no-assume-unchanged', flags.assume], ['--no-skip-worktree', flags.skip]]) {
      if (!paths.length) continue;
      const u = spawnSync('git', ['update-index', flag, '-z', '--stdin'], {
        cwd: top, input: paths.join('\0') + '\0', stdio: ['pipe', 'ignore', 'pipe'], timeout: timeoutFor(GIT_TIMEOUT_MS),
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env },
      });
      if (u.status !== 0) return { step: `update-index ${flag}`, err: String(u.stderr ?? '').trim().split('\n').pop() || `exit ${u.status}` };
    }
    const add = gitTry(top, ['add', '-A', ...spec], { ...env, ...C_LOCALE });
    if (!add.ok) return { step: 'add', err: add.err };
    const unread = unreadLine(add.said); // it went past a path it couldn't read (above)
    if (unread) return { step: 'add', err: unread, partial: true };
    const wt = gitTry(top, ['write-tree'], env);
    const tree = wt.ok ? wt.out.toString('utf8').trim() : '';
    return tree ? { tree } : { step: 'write-tree', err: wt.err };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(`${tmpIndex}.lock`, { force: true });
  }
}

/**
 * The code as it is on disk, frozen, without touching the working tree or the real index:
 * HEAD when the checkout is clean; otherwise every tracked change and untracked, non-ignored
 * file, written into a temporary index copied from the real one (`git stash create` would
 * leave untracked files out). Paths in `exclude` (a ledger inside the worktree) are left out.
 * `tree` is git's tree id of that state: the fingerprint evidence is bound to and close
 * compares. With `commit`, also a snapshot commit (parent HEAD) a check can run on.
 * HEAD is read before the fingerprint and again after it. If it moved in between (a branch
 * switch, a commit, a reset), the fingerprint could pair one commit with another's files, so
 * the tree is unknown and `error` says why; so it is when any git step fails, or when git status or
 * git add go past a path they can't open, access or read (see UNREAD above diskTree). Never a guess.
 * Files flagged assume-unchanged or skip-worktree count by their real bytes. Where something
 * can make a checkout's bytes differ from the tree (see above), `risks` says what and `bytes`
 * fingerprints the raw files too.
 * Returns {head, branch, worktree, tree, commit, dirty, error?, risks?, bytes?} (tree null when unknown).
 */
export function snapshot(cwd, { exclude = [], commit = true } = {}) {
  const w = whereIs(cwd, ['--show-toplevel', '--path-format=absolute', '--git-path', 'info/attributes']);
  if (w.outside) return { head: null, tree: null, commit: null, worktree: path.resolve(cwd), branch: null };
  // git did not say where this is (WP-15/R8): unknown, with the reason, as when any later step fails
  if (w.error) return { head: null, branch: null, worktree: path.resolve(cwd), tree: null, commit: null, incomplete: true, error: w.error };
  const [top, infoAttributes] = w.out.split('\n');
  // HEAD, or null where there is none yet: git's quiet exit 1, with nothing said. Any other failure
  // is no answer (WP-15/R13), an exit 1 with a diagnostic on stderr included (WP-15/R14: "cannot
  // read HEAD"): the snapshot is unknown, never "no commit yet"
  const readHead = () => {
    const t = gitTry(top, ['rev-parse', '--verify', '-q', 'HEAD']);
    return t.ok ? t.out.toString('utf8').trim() || null : t.r.status === 1 && !t.said ? null : { err: t.err };
  };
  const head = readHead();
  if (head?.err) return { head: null, branch: null, worktree: top, tree: null, commit: null, incomplete: true, error: mask(`git rev-parse HEAD failed: ${head.err}`, 300) };
  const branch = gitOut(top, ['rev-parse', '--abbrev-ref', 'HEAD']) || null;
  const base = { head, branch, worktree: top };
  // Claude Code's own config and transcripts are never "the code", even where a sandbox puts
  // HOME inside the worktree (claude plugin eval does): left out like the ledger
  const own = [process.env.CLAUDE_CONFIG_DIR, process.env.HOME && path.join(process.env.HOME, '.claude')].filter(Boolean);
  const excl = [...exclude, ...own].map((e) => path.relative(top, path.resolve(e))).filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r));
  const spec = ['--', '.', ...excl.map((r) => `:(exclude)${r}`)];
  const unknown = (error) => ({ ...base, tree: null, commit: null, incomplete: true, error: mask(error, 300) });
  const ls = gitTry(top, ['ls-files', '-v', '-z']);
  if (!ls.ok) return unknown(`git ls-files failed: ${ls.err}`);
  const flags = indexFlags(ls.out);
  const flagged = flags.assume.length + flags.skip.length;
  // what is ignored here is not in the snapshot (an ignored directory once, not its files)
  const st = gitTry(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', ...spec], { ...C_LOCALE, ...configEnv({ 'core.safecrlf': 'false' }) });
  if (!st.ok) return unknown(`git status failed: ${st.err}`);
  const unread = unreadLine(st.said); // it went past a path it couldn't read (see diskTree)
  if (unread) return unknown(`git status couldn't read everything: ${unread}`);
  const { changed, ignored } = statusEntries(st.out);
  base.ignored = ignored;
  // status can't see a flagged file's changes, so a flag alone sends it through the index
  let dirty = !head || changed.length > 0 || flagged > 0;
  let tree;
  if (!dirty) {
    tree = gitOut(top, ['rev-parse', `${head}^{tree}`]);
    if (!tree) return unknown(`git rev-parse failed: no tree for ${sha(head)}`);
  } else {
    const d = diskTree(top, head, spec, flags);
    if (!d.tree) return unknown(d.partial ? `git ${d.step} couldn't read everything: ${d.err}` : `git ${d.step} failed: ${d.err}`);
    tree = d.tree;
    if (head && !changed.length && tree === gitOut(top, ['rev-parse', `${head}^{tree}`])) dirty = false; // flagged, but as committed
  }
  const again = readHead();
  if (again?.err) return unknown(`git rev-parse HEAD failed: ${again.err}`);
  if (again !== head) return unknown(`HEAD moved from ${sha(head)} to ${sha(again)} while the tree was read, so the tree is unknown`);
  const out = { ...base, tree, dirty };
  if (flagged) out.flagged = flagged;
  const risks = byteRisks(top, infoAttributes, [...new Set([...flags.attributes, ...changed, ...ignored].filter(isAttrFile))]);
  let raw = null;
  if (risks.length) {
    raw = rawEntries(top, top, tree);
    if (!raw) return unknown('git ls-tree failed: the raw bytes could not be listed');
    out.risks = risks;
    out.bytes = raw.hash;
  }
  let result;
  if (!dirty) result = { ...out, commit: head };
  else if (!commit) result = { ...out, commit: null };
  else {
    const ct = gitTry(top, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'wl snapshot (the code a check ran on)'], SNAP_ID);
    const c = ct.ok ? ct.out.toString('utf8').trim() : '';
    result = c ? { ...out, commit: c } : { ...out, commit: null, error: mask(`git commit-tree failed: ${ct.err}`, 300) };
  }
  if (raw) Object.defineProperty(result, 'raw', { value: raw.entries }); // for verify's comparison; never recorded
  return result;
}

/** The fingerprint only (no snapshot commit): for staleness and close. */
export function gitTree(cwd, { exclude = [] } = {}) {
  return snapshot(cwd, { exclude, commit: false });
}

/** The caller's directory relative to its worktree root ('' at the root), or null outside git. A git that did not say where cwd is throws (WP-15/R11): null would be taken as the root, and a check run there. */
export function checkDirFor(cwd) {
  const top = topOf(cwd);
  if (!top) return null;
  let here = path.resolve(cwd);
  try { here = fs.realpathSync(here); } catch { /* keep it */ }
  const rel = path.relative(top, here);
  return rel.startsWith('..') ? null : rel;
}

function isDir(d) {
  try { return fs.statSync(d).isDirectory(); } catch { return false; }
}

/** Symlink node_modules from the checkout into the snapshot, at the root and on the way to `rel`. */
function linkNodeModules(top, wt, rel) {
  const parts = rel ? rel.split(path.sep) : [];
  const linked = [];
  for (let i = 0; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join(path.sep);
    const from = path.join(top, sub, 'node_modules');
    const to = path.join(wt, sub, 'node_modules');
    if (!fs.existsSync(from) || fs.existsSync(to) || !isDir(path.dirname(to))) continue;
    try { fs.symlinkSync(from, to, 'dir'); linked.push(path.join(sub, 'node_modules')); } catch { /* a check without it fails visibly */ }
  }
  return linked;
}

/** The submodules a checked-out tree declares (their contents are not checked out with it). */
function submodulesIn(wt) {
  let raw;
  try { raw = fs.readFileSync(path.join(wt, '.gitmodules'), 'utf8'); } catch { return []; }
  return [...raw.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]);
}

/**
 * What a check could use that is not part of the snapshot: node_modules linked in from the
 * checkout (shared and mutable), ignored paths in the checkout (build outputs, local config:
 * left out), and submodules (their contents are not checked out). Recorded with the evidence,
 * since neither can be made part of the snapshot cheaply; null when there is none.
 */
function outsideSnapshot(snap, linked, submodules) {
  const out = {};
  if (linked.length) out.linked = linked;
  const isLinked = (p) => linked.some((l) => p.replace(/\/$/, '') === l.split(path.sep).join('/'));
  const ignored = (snap.ignored ?? []).filter((p) => !isLinked(p));
  if (ignored.length) out.ignored = { count: ignored.length, some: ignored.slice(0, 5) };
  if (submodules.length) out.submodules = submodules;
  return Object.keys(out).length ? out : null;
}

/** The same, in a few words for the close table. */
function outsideNote(o) {
  if (!o) return '';
  const parts = [];
  if (o.linked) parts.push(`${o.linked.join(', ')} linked from the checkout`);
  if (o.ignored) parts.push(`${o.ignored.count} ignored path${o.ignored.count === 1 ? '' : 's'} not in the snapshot (${o.ignored.some.slice(0, 3).join(', ')}${o.ignored.count > 3 ? ', …' : ''})`);
  if (o.submodules) parts.push(`submodule contents not in it (${o.submodules.slice(0, 3).join(', ')}${o.submodules.length > 3 ? ', …' : ''})`);
  return `; ${parts.join('; ')}`;
}

/**
 * Check the snapshot out in a temporary worktree, run fn there, and always remove it. The
 * checkout takes its attributes from the snapshot itself (the live checkout's files never
 * reach it), runs no hooks (they could add files the snapshot does not have), and is never
 * sparse (a sparse checkout's worktree would leave out files the snapshot has). Where a
 * worktree can't be made (a sandbox that guards .git, say), nothing is verified: a plain copy
 * stands in for no checkout exactly (an earlier export fallback converted line endings with
 * the live .gitattributes, and a copy is not a git checkout for a check that runs git).
 * fn gets (dir, outside), what the check could use that is not the snapshot's.
 */
function inSnapshot(snap, rel, fn) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-snap-')));
  const wt = path.join(base, path.basename(snap.worktree));
  try {
    const added = gitTry(snap.worktree, ['worktree', 'add', '--detach', '--quiet', wt, snap.commit], configEnv({ 'core.hooksPath': '/dev/null', 'core.sparseCheckout': 'false' }));
    if (!added.ok) {
      throw new WlError(`could not check out the snapshot ${sha(snap.commit)} to run the check on (git worktree add failed: ${clip(added.err, 160)}); nothing was verified. wl runs a check only on a temporary worktree of the snapshot, so run it where git can add one`);
    }
    if (snap.raw) {
      // where something can convert bytes, the snapshot's checkout must hold this checkout's
      const there = rawEntries(wt, snap.worktree, snap.tree);
      const differ = there ? bytesDiffer(snap.raw, there.entries) : 'the checkout could not be read';
      if (differ) {
        throw new WlError(`the snapshot's checkout holds other bytes or modes than this checkout (${differ}), because ${snap.risks.join('; ')}: a check there would not test the files you have, so nothing was verified. Make the files match what git checks out (for example git add --renormalize ., or drop the setting), then verify again`);
      }
    }
    const linked = linkNodeModules(snap.worktree, wt, rel);
    return fn(wt, outsideSnapshot(snap, linked, submodulesIn(wt)));
  } finally {
    if (fs.existsSync(wt)) gitTry(snap.worktree, ['worktree', 'remove', '--force', wt]);
    fs.rmSync(base, { recursive: true, force: true });
    gitRaw(snap.worktree, ['worktree', 'prune']);
  }
}

// The output is masked whole, start to end, before its tail is cut: never a window of it, whose
// start could cut a key off its value. It is read in parts, each cut where no secret can run on
// into the next (maskCut), with the rest carried over. A part that can't be cut that soon (a
// quoted value or PEM block left open, or a word without a break) grows; past MASK_CARRY, or
// for an output past MASK_MAX, no tail is kept at all, rather than one that might show a secret.
// Nor for an output with a line longer than MASK_LINE (WP-2/R12): mask()'s regexes backtrack on
// V8's regexp stack, which runs out on one construct of about 4.2 M characters on one line (a
// JSON-style value left open; most rules at about 5.6 M) and throws a RangeError, so one long line
// crashed wl verify. Constructs over many short lines (quoted values, PEM blocks) don't use it up.
// A line runs to its \n: a lone \r doesn't end one, because rule 7's value runs over it (R14).
// Where masking throws a RangeError anyway (a base64 block of over 5 M characters at the very
// start, rule 2's case), no tail is kept either.
const MASK_CHUNK = 4 * 1024 * 1024;
const MASK_CARRY = 64 * 1024 * 1024;
const MASK_LINE = 1024 * 1024;
const MASK_MAX = 512 * 1024 * 1024;

/** The length of the line still open at the end of `s` (`open` characters of it came before s), or -1 once a line runs past `max`. */
function openLine(s, open, max) {
  let from = 0;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', from)) {
    if (open + i - from > max) return -1;
    open = 0;
    from = i + 1;
  }
  open += s.length - from;
  return open > max ? -1 : open;
}

/** The mark between the kept beginning and end of a long output. */
const cutMark = (n) => `\n[... ${n} bytes cut from the middle ...]\n`;

/**
 * `keep` bytes of `file`, masked as a whole: all of it, or its beginning (a quarter) and its end
 * with a mark between them saying how many masked bytes were cut. Or a note saying why none is kept.
 * `maskText` and `cutText` stand in for mask() and maskCut() in tests of the RangeError catch.
 */
export function maskedTail(file, { keep = TAIL_BYTES, chunk = MASK_CHUNK, carryMax = MASK_CARRY, lineMax = MASK_LINE, max = MASK_MAX, maskText = mask, cutText = maskCut } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > max) return `[no tail kept: the output was ${size} bytes, more than wl masks (${max})]`;
    const dec = new TextDecoder();
    const buf = Buffer.alloc(Math.max(1, Math.min(chunk, size)));
    const room = Math.min(keep, 1e8) + 8; // characters: each is at least one byte
    let out = '';
    let head = ''; // the first characters of the masked output, kept while `out` is cut back
    let total = 0; // bytes of the masked output
    let carry = '';
    let atStart = true;
    let line = 0; // characters of the output since its last \n
    for (let pos = 0; ;) {
      const n = pos < size ? fs.readSync(fd, buf, 0, buf.length, pos) : 0;
      pos += n;
      const end = n === 0 || pos >= size;
      const read = dec.decode(buf.subarray(0, n), { stream: !end });
      line = openLine(read, line, lineMax);
      if (line < 0) return `[no tail kept: a line of the output runs past ${lineMax} characters with no \\n, longer than wl masks]`;
      const text = carry + read;
      let cut;
      try {
        cut = end ? text.length : cutText(text, { atStart });
        const piece = maskText(text.slice(0, cut), Infinity, { atStart }); // rule 2 only at the output's start (R21)
        out += piece;
        total += Buffer.byteLength(piece);
        if (head.length < room) head = out.slice(0, room);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        return `[no tail kept: masking ${text.length} characters of the output failed (${mask(e.message, 120)})]`;
      }
      if (cut > 0) atStart = false;
      if (out.length > room) out = out.slice(-room);
      carry = text.slice(cut);
      if (end) break;
      if (carry.length > carryMax) return `[no tail kept: ${carry.length} characters of the output could not be split for masking (a quoted value or a key block left open, or a word without a break)]`;
    }
    if (total <= keep) return out;
    const avail = Math.max(0, keep - Buffer.byteLength(cutMark(total)));
    const front = Math.floor(avail / 4);
    const back = avail - front;
    // cut on character boundaries (a continuation byte is 10xxxxxx), so nothing decodes to U+FFFD
    const hb = Buffer.from(head, 'utf8');
    let hEnd = Math.min(front, hb.length);
    while (hEnd > 0 && hEnd < hb.length && (hb[hEnd] & 0xC0) === 0x80) hEnd--;
    const h = hb.subarray(0, hEnd);
    const t = Buffer.from(out, 'utf8');
    let eStart = Math.max(0, t.length - back);
    while (eStart < t.length && (t[eStart] & 0xC0) === 0x80) eStart++;
    const e = t.subarray(eStart);
    return h.toString('utf8') + cutMark(total - h.length - e.length) + e.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// ---------- what a check's output says about the tests it ran ----------
//
// A check can exit 0 having run no test at all: a name filter that matches nothing, a test target
// that finds no files, every test skipped. Where its output carries a test runner's summary, wl
// reads how many tests ran: node:test (`# tests N` … `# pass N` at the start of a line, or the spec
// reporter's `ℹ`), XCTest ("Executed N tests, with K tests skipped and …": the largest, which is the
// line for all suites), Swift Testing ("Test run with N tests"), swift test ("No matching test cases
// were run"), Jest ("Tests: … N passed …", "No tests found") and Vitest ("Tests  N passed (N)", "No
// test files found"). Tests that ran are passed and failed ones, never skipped or todo (Swift
// Testing's count includes skipped ones: its summary does not separate them). Only when every
// summary it recognises counts zero did the check run zero tests, which never verifies: one runner's
// zero beside another's tests is not zero (swift test prints Swift Testing's "0 tests" after
// XCTest's). With no summary it recognises, a pass counts as before, and its evidence says so.
//
// node:test runs each test file in a process of its own and, when a file reports no test (a
// --test-name-pattern or --test-skip-pattern that matches none of its tests, or a file that never
// calls test()), reports the file itself as one passing test named by its path, counted in
// `# tests` and `# pass` (WP-2/R3; seen on node v22.23.5): TAP `ok 1 - tests/c.test.mjs`, right
// after the file's own empty plan `1..0` when it loaded node:test; spec `✔ tests/c.test.mjs (65ms)`.
// No test of it ran, so such a result is taken off its summary's count: a passing top-level result
// (subtests are indented) that comes right after an empty plan, or whose name is a test file's path
// (no white space, a JS or TS extension, and a test file's name or directory: isTestPath, or node's
// own test-*, *-test and test.* names). A suite is never one (TAP's `type: 'suite'` after it; in
// spec, the end of a suite opened with `▶`), and a failed result is kept: a file that timed out or
// crashed, whose exit fails the check anyway. Kept as tests.empty_files: {count, some}.
// Not caught: spec output (it has no plan lines) for a file whose name looks like no test file,
// run with a pattern that matches none of its tests; its result counts as one test. Nor, in TAP
// or spec, a file that never loads node:test and isn't named like a test file (`node --test
// plain.mjs`): node runs such a file as one test whose exit decides it, so it counts as one, by
// node's own rule; a name pattern can't filter it (the WP-2 review's second round).

export const NO_COUNT = 'no test count recognised';
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const NODE_TEST = /^(?:#|ℹ) (tests|pass|fail) (\d+)$/;
const TAP_RESULT = /^(not )?ok \d+ - (.*?)( # (?:SKIP|TODO)\b.*)?$/;
const TAP_EMPTY_PLAN = /^1\.\.0$/;
const TAP_PLAN = /^1\.\.\d+$/;
const TAP_SUBTEST = /^# Subtest: /;
const TAP_SUITE = /^ {2}type: 'suite'$/;
const SPEC_RESULT = /^([✔✖]) (.*) \(\d+(?:\.\d+)?ms\)$/;
const SPEC_SUITE = /^▶ (.*)$/;
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const NODE_TEST_NAME = /(?:^|\/)(?:test|[^/]*-test|test-[^/]*)\.[^/.]+$/;
/** Whether a node:test result's name is a test file's path, as node names a file it reports as a test. */
const fileName = (name) => !/\s/.test(name) && SCRIPT.test(name) && (isTestPath(name) || NODE_TEST_NAME.test(name));
const XCTEST = /^\s*Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?\d+ failures?\b/;
const SWIFT_TESTING = /\bTest run with (\d+) tests?\b/;
const SWIFTPM_NONE = /\bNo matching test cases were run\b/;
const JEST = /^Tests:\s+(.*\b\d+ total)$/;
const JEST_NONE = /^No tests found, exiting with code \d+/;
const VITEST = /^\s*Tests\s+((?:\d+ (?:passed|failed|skipped|todo)(?: \| )?)+)\s*\(\d+\)$/;
const VITEST_NONE = /^No test files found, exiting with code \d+/;
const SUMMARY_MAX = 1000; // characters: a longer line is output, never a runner's summary
const ranIn = (s) => Number(/(\d+) passed/.exec(s)?.[1] ?? 0) + Number(/(\d+) failed/.exec(s)?.[1] ?? 0);

/** A line of output as a summary is read: colour codes out, and a line overwritten in place (\r) as its last part. */
function cleanLine(raw) {
  let l = raw.includes('\x1b') ? raw.replace(ANSI, '') : raw;
  l = l.replace(/\r+$/, '');
  return l.slice(l.lastIndexOf('\r') + 1).trimEnd();
}

/** Reads output line by line: line(text) for each, then result(): {ran, by: {runner: n}, empty_files?}, or null when no summary was recognised. */
function testCounter() {
  const by = new Map();
  const add = (runner, n) => by.set(runner, (by.get(runner) ?? 0) + n);
  let node = null; // the node:test summary being read: {tests, pass?, fail?, files}
  let files = []; // node:test results since the last summary that are files node reported for want of tests (see above)
  const empty = [];
  let emptyPlan = false; // TAP: a file's empty plan came, and no top-level result since
  let byName = false; // TAP: the last file in `files` was taken by its name, so its YAML may still say it was a suite
  const suites = []; // spec: the top-level suites opened (▶) and not closed yet
  const endNode = () => {
    if (node) {
      const all = node.pass !== undefined ? node.pass + (node.fail ?? 0) : node.tests;
      add('node:test', Math.max(0, all - node.files.length));
      empty.push(...node.files);
    }
    node = null;
  };
  return {
    line(raw) {
      if (raw.length > SUMMARY_MAX) return;
      const l = cleanLine(raw);
      let m = NODE_TEST.exec(l);
      if (m) {
        if (m[1] === 'tests') { endNode(); node = { tests: Number(m[2]), files }; files = []; } else if (node) node[m[1]] = Number(m[2]);
        emptyPlan = false;
        byName = false;
        return;
      }
      if (TAP_PLAN.test(l)) { emptyPlan = TAP_EMPTY_PLAN.test(l); byName = false; return; }
      if (TAP_SUBTEST.test(l)) return; // a result's header: between a file's empty plan and its result
      if ((m = TAP_RESULT.exec(l))) {
        const asFile = !m[1] && !m[3] && (emptyPlan || fileName(m[2]));
        if (asFile) files.push(m[2]);
        byName = asFile && !emptyPlan;
        emptyPlan = false;
        return;
      }
      if (byName && TAP_SUITE.test(l)) { files.pop(); byName = false; return; }
      if ((m = SPEC_SUITE.exec(l))) { suites.push(m[1]); return; }
      if ((m = SPEC_RESULT.exec(l))) {
        const open = suites.lastIndexOf(m[2]);
        if (open !== -1) suites.splice(open, 1); // the end of a suite, not a file
        else if (m[1] === '✔' && fileName(m[2])) files.push(m[2]);
        return;
      }
      if ((m = XCTEST.exec(l))) by.set('XCTest', Math.max(by.get('XCTest') ?? 0, Number(m[1]) - Number(m[2] ?? 0)));
      else if ((m = SWIFT_TESTING.exec(l))) add('Swift Testing', Number(m[1]));
      else if (SWIFTPM_NONE.test(l)) add('swift test', 0);
      else if ((m = JEST.exec(l))) add('Jest', ranIn(m[1]));
      else if (JEST_NONE.test(l)) add('Jest', 0);
      else if ((m = VITEST.exec(l))) add('Vitest', ranIn(m[1]));
      else if (VITEST_NONE.test(l)) add('Vitest', 0);
    },
    result() {
      endNode();
      if (!by.size) return null;
      const out = Object.fromEntries(by);
      const r = { ran: Object.values(out).reduce((a, b) => a + b, 0), by: out };
      if (empty.length) r.empty_files = { count: empty.length, some: empty.slice(0, 3).map((f) => mask(f, 300)) };
      return r;
    },
  };
}

/** How many tests a check's output says ran: {ran, by: {runner: n}}, or null when it holds no summary wl recognises. */
export function testCount(text) {
  const c = testCounter();
  for (const l of String(text ?? '').split('\n')) c.line(l);
  return c.result();
}

// ---------- a check's terms: --min-tests N and --expect <regex> (WP-2/R16) ----------
//
// Exit 0 alone can prove nothing (a filter that matches no test, a step that printed nothing).
// So a declared check can also require a test count (`--min-tests N`: the run's output shows a
// count wl recognises, and at least N tests ran) and an expected line (`--expect <regex>`: a
// line of its output matches). They are part of the check's contract (lib/model.js setCheck),
// and a pass that does not show them is not verified. The pattern is matched against each line
// of the whole output as wl reads summaries (colour codes out, a line overwritten in place as
// its last part), not only the kept 2 KB tail: an expected line a check prints early (a build
// step's, a test's name) would otherwise fail by its place alone. Lines over EXPECT_LINE_MAX
// characters are not matched, which bounds the cost of a pattern on one huge line. The first
// line that matches is kept with the evidence, masked and clipped; the output never is.

const EXPECT_LINE_MAX = 64 * 1024;

/** Each line of an open file, read in parts of `chunk` bytes, to fn(line); a line longer than `lineMax` characters is left out. */
function eachLine(fd, size, fn, { chunk, lineMax }) {
  const dec = new TextDecoder();
  const buf = Buffer.alloc(Math.max(1, Math.min(chunk, size)));
  let carry = '';
  let skip = false; // the rest of a line already too long
  for (let pos = 0; ;) {
    const n = pos < size ? fs.readSync(fd, buf, 0, buf.length, pos) : 0;
    pos += n;
    const end = n === 0 || pos >= size;
    const lines = (carry + dec.decode(buf.subarray(0, n), { stream: !end })).split('\n');
    carry = end ? '' : lines.pop();
    lines.forEach((l, i) => { if (!(i === 0 && skip)) fn(l); });
    if (lines.length) skip = false;
    if (carry.length > lineMax) { carry = ''; skip = true; }
    if (end) break;
  }
}

/** Reads lines for --expect: line(text) for each, then result(): {pattern, matched, line?, note?}. */
function expectReader(pattern) {
  let re = null;
  try { re = new RegExp(pattern); } catch { /* refused when declared: one that does not compile matches nothing */ }
  let line = null;
  let note = re ? '' : 'it is not a regular expression';
  return {
    line(raw) {
      if (line !== null || note || raw.length > EXPECT_LINE_MAX) return;
      const l = cleanLine(raw);
      try {
        if (re.test(l)) line = l;
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        note = 'matching it ran out of stack';
      }
    },
    result: () => (line !== null ? { pattern, matched: true, line: clip(line, 300) } : { pattern, matched: false, ...(note ? { note } : {}) }),
  };
}

/** What a check's whole output file says, read once in parts: its test count, and with `expect` the first line matching it: {tests, expect?}. */
export function outputFacts(file, { expect = null, chunk = MASK_CHUNK, max = MASK_MAX } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > max) {
      const over = `the output was ${size} bytes, more than wl reads`;
      return { tests: { ran: null, note: `${NO_COUNT} (${over})` }, ...(expect ? { expect: { pattern: expect, matched: false, note: over } } : {}) };
    }
    const c = testCounter();
    const x = expect ? expectReader(expect) : null;
    eachLine(fd, size, x ? (l) => { c.line(l); x.line(l); } : (l) => c.line(l), { chunk, lineMax: x ? EXPECT_LINE_MAX : SUMMARY_MAX });
    return { tests: c.result() ?? { ran: null, note: NO_COUNT }, ...(x ? { expect: x.result() } : {}) };
  } finally {
    fs.closeSync(fd);
  }
}

/** The test count of a check's whole output file, read in parts: {ran, by} or {ran: null, note}. */
export function testCountFile(file, opts = {}) {
  return outputFacts(file, opts).tests;
}

/** A requirement's check terms in a few words, 'at least 3 tests and an output line matching /re/' ('' for none); `quote` wraps the pattern. */
export function checkTerms(req, { quote = (s) => s } = {}) {
  const parts = [];
  if (req?.min_tests) parts.push(`at least ${req.min_tests} test${req.min_tests === 1 ? '' : 's'}`);
  if (req?.expect) parts.push(`an output line matching ${quote(`/${req.expect}/`)}`);
  return parts.join(' and ');
}

/**
 * Why a run that exited 0 still fails its check: it ran zero tests (R3), fewer than its
 * --min-tests or no count wl recognises under --min-tests, or no line of its output matched its
 * --expect (R16); '' when none of these. The run holds the terms it was judged by.
 */
export function shortfall(run) {
  if (run?.exit !== 0) return '';
  const t = run.tests;
  if (t?.ran === 0) return 'the check ran zero tests';
  if (run.min_tests) {
    if (t?.ran === null || t?.ran === undefined) return `no test count was recognised, and the check has --min-tests ${run.min_tests}`;
    if (t.ran < run.min_tests) return `${t.ran} test${t.ran === 1 ? '' : 's'} ran, fewer than the check's --min-tests ${run.min_tests}`;
  }
  if (run.expect && !run.expect.matched) return `no output line matched the check's --expect /${run.expect.pattern}/${run.expect.note ? ` (${run.expect.note})` : ''}`;
  return '';
}

/** What a pass shows of its --expect, in a few words ('' without one). */
const expectText = (x) => (x?.matched ? `an output line matched /${x.pattern}/: "${x.line}"` : '');

/** The files node:test counted as tests though no test in them ran (tests.empty_files), in a few words ('' for none). */
function emptyFilesText(e, { zero = false } = {}) {
  if (!e?.count) return '';
  const names = `${e.some.join(', ')}${e.count > e.some.length ? `, and ${e.count - e.some.length} more` : ''}`;
  if (zero) return e.count === 1 ? `node:test counted ${names} as a test, but no test in it ran` : `node:test counted ${e.count} files as tests, but no test in them ran: ${names}`;
  return e.count === 1 ? `not counting ${names}, in which no test ran` : `not counting ${e.count} files in which no test ran (${names})`;
}

/** What the output said about the tests that ran, in a few words ('' for a run recorded before wl read test counts); `min`: its --min-tests. */
function testsText(t, min = null) {
  if (!t) return '';
  if (t.ran === null || t.ran === undefined) return t.note ?? NO_COUNT;
  if (t.ran === 0) return 'the check ran zero tests';
  const by = Object.entries(t.by ?? {});
  const empty = emptyFilesText(t.empty_files);
  return `${t.ran} test${t.ran === 1 ? '' : 's'} ran (${by.length === 1 ? by[0][0] : by.map(([k, v]) => `${k} ${v}`).join(', ')})${min ? `, at least ${min} needed` : ''}${empty ? `, ${empty}` : ''}`;
}

/** Why a run of zero tests is not a pass, with the files node:test counted as tests ('the check ran zero tests (…)'). */
function zeroWhy(t) {
  const empty = emptyFilesText(t?.empty_files, { zero: true });
  return `the check ran zero tests${empty ? ` (${empty})` : ''}`;
}

/** A run that exited 0 but whose output shows zero tests ran: a failed check. */
const ranZero = (run) => run?.exit === 0 && run.tests?.ran === 0;

/**
 * Whether a run of a check passed, from the run alone: '' for a pass, else which rule failed it:
 * 'exit' (it did not exit 0), 'zero' (its output shows zero tests ran, R3) or 'short' (short of its
 * --min-tests or --expect, R16: shortfall says how). The one place a run's result is decided, for a
 * baseline and for wl verify --run alike (part of the check runner: CHECK_RUNNER).
 */
function runVerdict(run) {
  if (run.exit !== 0) return 'exit';
  if (ranZero(run)) return 'zero';
  if (shortfall(run)) return 'short';
  return '';
}

// ---------- the tools a run used (WP-8/R10) ----------
//
// A pass on one machine says little about another. Each run records run.tools: {os, arch, node,
// git, from}: the OS and its release, the architecture, and the Node and git on wl's PATH (not the
// Node wl runs on); and `xcode` when the command names xcodebuild, swift or xcrun as a word. A tool
// that can't say its version is recorded as 'unavailable (…)', never guessed. Shown under the
// evidence in the review brief (toolsText), not in the close table.
//
// They are asked by wl, from its own environment, in the check's directory, after the check has
// ended (WP-13/R16), and `from` says so. The check's shell holds nothing of wl: a probe run inside
// it (an EXIT trap, rounds 17 to 19) was part of the check, and changed the result of checks with a
// read-only variable, a DEBUG trap, their own `eval` or `set -u`. The price: a check that changes
// PATH or DEVELOPER_DIR may have used another version than the one recorded, which the label and
// the skill (reference/verification.md) say.

const TOOL_TIMEOUT_MS = 10 * 1000;
const XCODE_NAMED = /(?:^|[^\w.-])(?:xcodebuild|swift|xcrun)(?![\w.-])/;
const TOOLS_FROM = "wl's environment";
const PROBE_TIMED_OUT = 'unavailable (probe timed out)';

/** What `tool --version`-style `args` print in `cwd`, from wl's environment: {out} or {why}. Each call has its own limit. */
function toolSays(tool, args, cwd) {
  const r = spawnSync(tool, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: TOOL_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (r.status === 0 && String(r.stdout).trim()) return { out: String(r.stdout).trim() };
  if (r.error?.code === 'ETIMEDOUT') return { why: PROBE_TIMED_OUT };
  return { why: `unavailable (${r.error ? r.error.code ?? 'it could not be started' : r.status === 0 ? 'it printed nothing' : `${tool} ${args.join(' ')} exited ${r.status}`})` };
}

/** The versions of the tools wl's environment has for a run of `cmd` in `cwd` (run.tools, see above). */
function toolVersions(cmd, cwd) {
  const node = toolSays('node', ['--version'], cwd);
  const git = toolSays('git', ['--version'], cwd);
  const tools = {
    os: `${os.type()} ${os.release()}`, arch: os.arch(),
    node: node.out ? clip(node.out.split('\n')[0], 60) : node.why,
    git: git.out ? clip(git.out.split('\n')[0].replace(/^git version /, ''), 60) : git.why,
  };
  if (XCODE_NAMED.test(String(cmd))) {
    const x = toolSays('xcodebuild', ['-version'], cwd);
    const build = x.out ? /^Build version (\S+)/m.exec(x.out)?.[1] : null;
    tools.xcode = x.out ? clip(`${x.out.split('\n')[0]}${build ? ` (${build})` : ''}`, 80) : x.why;
  }
  tools.from = TOOLS_FROM;
  return tools;
}

/** Where run.tools were asked, for the brief's label: ' (from wl's environment)', or '' for a run recorded without it (an older wl: not known). */
export const toolsFrom = (run) => (run?.tools?.from ? ` (from ${mask(clip(run.tools.from, 40))})` : '');

/** run.tools in a few words, 'Darwin 27.0.0 arm64, Node v22.1.0, git 2.50.1, Xcode 26.0 (17A324)' ('' for a run recorded without them). */
export function toolsText(run) {
  const t = run?.tools;
  if (!t) return '';
  return [`${t.os} ${t.arch}`, `Node ${t.node}`, `git ${t.git}`, t.xcode ? (/^Xcode /.test(t.xcode) ? t.xcode : `Xcode ${t.xcode}`) : ''].filter(Boolean).map((s) => mask(clip(s, 120))).join(', ');
}

// ---------- the check runner's version (WP-14/R1) ----------
//
// How wl runs a check and decides its result can change the result on code that stays the same:
// WP-13/R16 took the version probe out of the check's shell, and a check with a read-only trace
// prompt and `set -e` went from exit 1 to exit 0. So a result is only comparable with one made the
// same way. Every baseline and every run records the runner that made it (`runner`):
//   1  the in-shell probe (run from a trap in the check's own shell; WP-13/R10 to R15). Never
//      written: those records carry no version, and a record with none is unknown.
//   2  plain bash, the tools asked afterwards from wl's environment (WP-13/R16).
// A red → green claim and an escape's proof need the baseline and the pass from the same runner,
// this wl's; a tested pass from another runner, or with none recorded, is stale and runs again
// (judge). An escape closed as proven before stays as it was recorded: a historical record, not
// judged again.
// Bump it with any change to how a check runs or how its result is decided.
// tests/runner-guard.js names that code (RUNNER_PARTS: every declaration here on the way from a
// check's declared terms to its verdict, WP-14/R3) and keeps its hash per version;
// tests/review39-round21.test.js fails until the number and the hash are changed together. An edit
// to that code that can't change a verdict (a message, a comment) keeps the number and updates the
// hash for it, with the reason in the commit.
export const CHECK_RUNNER = 7;

/** The check runner a baseline, a run or a proof's side records: a number, or null for none (an older wl). */
const runnerOf = (rec) => (Number.isInteger(rec?.runner) ? rec.runner : null);
/** A recorded runner in words: 'check runner 2', or 'no check runner recorded (an older wl)'. */
const runnerWords = (n) => (n === null ? 'no check runner recorded (an older wl)' : `check runner ${n}`);

/**
 * Why a tested pass made by `runner` is not this wl's to credit ('' when it is this runner's). Short:
 * the Stop shows 160 characters of it.
 */
function runnerProblem(runner) {
  if (runner === CHECK_RUNNER) return '';
  if (runner !== null && runner > CHECK_RUNNER) return `stale: its check ran under another check runner (check runner ${runner}): this wl is older, with ${CHECK_RUNNER}, so update this copy (see wl version), then run it again`;
  return `stale: its check ran under another check runner (${runner === null ? 'none recorded' : `check runner ${runner}`}, this wl's is ${CHECK_RUNNER}), so run it again; if it stays stale, compare wl version`;
}

/**
 * Run a command with bash -o pipefail in cwd; record exit, duration, a masked 2 KB output tail,
 * the test count, the terms it is judged by (`minTests`, and for `expect` the line that matched),
 * the versions of the tools it used (run.tools), and the check runner's version (run.runner).
 */
export function runCheck(cmd, cwd, { timeoutMs = RUN_TIMEOUT_MS, minTests = null, expect = null } = {}) {
  const out = path.join(os.tmpdir(), `wl-run-${process.pid}-${crypto.randomBytes(4).toString('hex')}.log`);
  const fd = fs.openSync(out, 'w', 0o600);
  const start = Date.now();
  let r;
  try {
    // the command as it is, and nothing else: whatever wl put around it would be part of the check (WP-13/R16)
    r = spawnSync(SHELL, ['-o', 'pipefail', '-c', cmd], { cwd, stdio: ['ignore', fd, fd], timeout: timeoutMs, killSignal: 'SIGKILL' });
  } finally {
    fs.closeSync(fd);
  }
  const end = Date.now();
  const timedOut = r.error?.code === 'ETIMEDOUT';
  let exit;
  if (typeof r.status === 'number') exit = r.status;
  else if (timedOut) exit = 124;
  else if (r.signal) exit = 128 + (os.constants.signals[r.signal] ?? 0);
  else exit = 1;
  let tail;
  let facts;
  try {
    tail = maskedTail(out);
    facts = outputFacts(out, { expect }); // the whole output: a summary or an expected line need not be in the tail
  } finally {
    fs.rmSync(out, { force: true });
  }
  const run = { cmd, exit, ms: end - start, start: iso(start), end: iso(end), out_tail: tail, tests: facts.tests, runner: CHECK_RUNNER };
  if (minTests) run.min_tests = minTests;
  if (facts.expect) run.expect = facts.expect;
  if (timedOut) run.timed_out = true;
  if (r.error && !timedOut) run.error = mask(String(r.error.message));
  // after the check, outside its time and its limit
  run.tools = toolVersions(cmd, cwd);
  return run;
}

function fresh(ctx, extra = {}) {
  return { ...ctx, now: Date.now(), ...extra };
}

/** Run cmd in `rel` of a temporary worktree of the snapshot (never somewhere else: it would attest to the wrong code), judged by `terms` ({minTests, expect}). */
function runOnSnapshot(snap, rel, cmd, timeoutMs, terms = {}) {
  const run = inSnapshot(snap, rel, (wt, outside) => {
    const dir = path.join(wt, rel);
    if (!isDir(dir)) throw new WlError(`the check's directory ${rel} is missing in this checkout (${snap.worktree}); restore it, or change the check with the owner's or a reviewer's OK`);
    const r = runCheck(cmd, dir, { timeoutMs, ...terms });
    r.checkout = 'worktree';
    if (outside) r.outside_snapshot = outside;
    return r;
  });
  run.dir = path.join(snap.worktree, rel);
  return run;
}

// ---------- the baseline: what the check said when it was declared ----------
//
// A check that already passes before the work proves nothing about the work. So when a check is
// declared (wl req … --check, wl req WP-n/Rn --check, or the first wl verify --run "<cmd>"), wl
// runs it once, right then, on a snapshot of the code, and keeps the result as the requirement's
// baseline: red (it failed) or already passing. A later pass after a red baseline shows as
// red → green; a pass of a check that already passed is labelled a regression guard. Neither
// blocks anything (a requirement can be met already): both are shown, at verify, in the close
// table, and at the Stop. A run that could not say (no snapshot, no worktree, timed out) is
// recorded as {error}, never as red: red → green is a claim about the work.
// req.baseline: undefined for a check declared before wl kept baselines; null while one is due
// (its run did not finish); {cmd, dir, error} when none could be made; else the result.

export const GUARD = "regression guard: it passed before the work, so it doesn't prove the change";

/** The requirement's baseline for its current check (cmd, directory and terms), or null. */
function baselineOf(req) {
  const b = req.baseline;
  if (!b || !req.check || b.cmd !== req.check || (b.dir ?? null) !== (req.check_dir ?? null)) return null;
  // a baseline judged by other terms (--min-tests, --expect) says nothing about these
  if ((b.min_tests ?? null) !== (req.min_tests ?? null) || (b.expect?.pattern ?? null) !== (req.expect ?? null)) return null;
  return b;
}

/** The terms the requirement's check is judged by, as runCheck takes them. */
const termsOf = (req) => ({ minTests: req.min_tests ?? null, expect: req.expect ?? null });

/** 'red' | 'passing' | 'none': the current check's baseline. */
export function baselineKind(req) {
  const b = baselineOf(req);
  if (!b || b.error) return 'none';
  return b.passed ? 'passing' : 'red';
}

/**
 * True when the current check, declared by this wl, has no baseline that ran (its run did not
 * finish, or could not be made), and has not run as the declared check yet: then running the
 * same wl req again records it. Once the check has run, a baseline would come after the work.
 */
export function baselineDue(req) {
  if (!req.check || req.baseline === undefined) return false;
  const b = baselineOf(req);
  if (b && !b.error) return false;
  const v = req.contract_v ?? 1;
  return !req.evidence.some((e) => e.how === 'tested' && !e.extra && e.run?.cmd === req.check && (e.contract_v ?? 1) === v);
}

/** A baseline's record of the terms its check was judged by (`terms` as termsOf gives them; `run` holds the --expect line that matched). */
const judgedBy = (terms, run) => ({
  ...(terms?.minTests ? { min_tests: terms.minTests } : {}),
  ...(terms?.expect ? { expect: run?.expect ?? { pattern: terms.expect } } : {}),
});

/** The baseline record of one run of the check on `snap` (an {error} one when the run says nothing about the code). */
function baselineFrom(run, snap, { cmd, dir, session, terms = null }) {
  const base = { at: run?.end ?? iso(Date.now()), by: session, cmd, dir, ...judgedBy(terms, run), runner: CHECK_RUNNER };
  if (!snap.commit) return { ...base, error: mask(snap.error ? `no snapshot of the code could be made (${snap.error})` : 'not a git checkout, so there is no snapshot to run it on', 300) };
  if (run.timed_out) return { ...base, error: `it timed out after ${Math.round(run.ms / 1000)} s, so it says nothing about the code`, head: snap.head, tree: snap.tree };
  if (run.error) return { ...base, error: mask(`it could not be started (${run.error})`, 300), head: snap.head, tree: snap.tree };
  // a run of zero tests (R3), or one short of its terms (R16), is a failed check, so it is red too
  return { ...base, exit: run.exit, ms: run.ms, passed: !runVerdict(run), tests: run.tests ?? null, head: snap.head, tree: snap.tree, snapshot: snap.commit, dirty: !!snap.dirty };
}

/** Why a red baseline was red, in a few words. */
const redWhy = (b) => (ranZero(b) ? 'it ran zero tests' : shortfall(b) || `exit ${b.exit}`);

/** The baseline in a few words, for the package log. */
function baselineWords(b) {
  if (b.error) return `none recorded: ${clip(b.error, 80)}`;
  return `${b.passed ? 'already passing' : `red, ${redWhy(b)}`} (exit ${b.exit}, on ${sha(b.snapshot)})`;
}

/** wl req's line for a baseline just recorded (`r` from recordBaseline). */
export function baselineLine(r) {
  if (!r?.recorded) return `Baseline: none recorded: ${r?.why ?? 'the check could not run'}.`;
  const b = r.baseline;
  if (b.error) return `Baseline: none recorded: ${b.error}. Running the same wl req again records it.`;
  const short = shortfall(b);
  const how = `${short ? `${short}: ` : ''}exit ${b.exit}, ${b.ms} ms, on snapshot ${sha(b.snapshot)}`;
  if (b.passed) return `Baseline: already passing (${how}), so a pass is labelled "${GUARD}".`;
  return `Baseline: red (${how}): the check fails before the work, so a pass after it shows red → green.`;
}

/**
 * Run the requirement's declared check once, now, on a snapshot of the code, and record the
 * result as its baseline (wl req … --check and wl req WP-n/Rn --check; the first wl verify --run
 * "<cmd>" records its own run instead). The check runs outside the lock, like wl verify, and its
 * result is recorded only while the requirement still has that check. A check that can't run on
 * a snapshot is recorded as {error}, with why. Returns {ref, recorded, baseline?, why?, tail?}.
 */
export function recordBaseline(p, ctx, ref, { cwd = process.cwd(), timeoutMs } = {}) {
  refuseNewerFormat(p); // a ledger in a newer format: nothing is read, checked out or run (WP-14/R5)
  const L0 = readLedger(p);
  const { pkg, req } = resolveReq(L0, ctx, ref);
  assertOwner(L0, pkg, ctx);
  const target = `${pkg.id}/${req.id}`;
  if (!req.check) return { ref: target, recorded: false, why: `${target} has no declared check` };
  const gen = pkg.owner.gen;
  const cmd = req.check;
  const dir = req.check_dir ?? null;
  const terms = termsOf(req);
  const rel = dir ?? checkDirFor(cwd) ?? '';
  const snap = snapshot(cwd, { exclude: [p.dir] });
  if (snap.error) appendError(p, 'baseline snapshot', `${snap.error} (in ${snap.worktree})`);
  let run = null;
  let failed = '';
  if (snap.commit) {
    try {
      run = runOnSnapshot(snap, rel, cmd, timeoutMs, terms);
    } catch (e) {
      if (!(e instanceof WlError)) throw e;
      failed = e.message;
    }
  }
  return update(p, (L) => {
    const c2 = fresh(ctx, { gen });
    const { pkg: pk, req: rq } = resolveReq(L, c2, target);
    assertOwner(L, pk, c2);
    // a check (or its terms) changed meanwhile is due a baseline of its own
    const now = termsOf(rq);
    if (rq.check !== cmd || (rq.check_dir ?? null) !== dir || now.minTests !== terms.minTests || now.expect !== terms.expect) {
      return noWrite({ ref: target, recorded: false, why: 'its check changed while the baseline ran' });
    }
    rq.baseline = failed
      ? { at: iso(c2.now), by: ctx.session, cmd, dir, ...judgedBy(terms), runner: CHECK_RUNNER, error: mask(`the check could not run on a snapshot of the code: ${failed}`, 400) }
      : baselineFrom(run, snap, { cmd, dir, session: ctx.session, terms });
    pkgLog(pk, c2, `${rq.id} baseline: ${baselineWords(rq.baseline)}`);
    return { ref: target, recorded: true, baseline: rq.baseline, tail: rq.baseline.error ? '' : run?.out_tail ?? '' };
  }, { op: 'cli req', actor: ctx.session });
}

// ---------- existing tests changed since the work began ----------
//
// A check can pass because its tests were changed to pass. At verify, and at close and in the
// review brief for evidence recorded without it, wl compares the test files where the work began
// with those of the snapshot the check ran on: an existing test file modified or deleted (not one
// added) is flagged at verify, in the close table, the review brief and the Stop note. Where the
// work began (WP-2/R4): the package's base, the HEAD `wl new` recorded ("existing tests changed
// since WP-1 was created: <files>"), so a test edited before its check was declared, or before the
// run that declares it (wl verify --run "<cmd>"), is flagged too; for a package with no base (made
// outside git or before a first commit, or by an older wl), the requirement's baseline snapshot
// ("existing tests changed since the check was declared: <files>"). Shown, never blocking: changing
// a test is sometimes right, and the owner decides. Test files: paths under a tests/, test/, Tests/
// (SwiftPM), __tests__/, spec/ or *UITests/ directory, and files named *.test.*, *_test.*, *.spec.*,
// *_spec.*, test_*.py (pytest's), *Tests.swift or *Test.swift. A base or baseline git no longer
// holds (a dirty baseline snapshot is an unreferenced commit, which git gc can prune) is said, never
// guessed. Kept as evidence.test_edits: {files, deleted, count, since, from, pkg?, base?} or
// {unknown, since, from, …}: `since` is the tree compared from, `from` 'base' (with the package and
// its base commit) or 'baseline'. A comparison an older wl recorded has no `from`: it started at
// the baseline, so close and the brief compare again from the base where there is one.

const TEST_DIR = /(?:^|\/)(?:tests|test|Tests|__tests__|spec|[^/]*UITests)\//;
const TEST_FILE = /(?:\.test\.[^/]+|_test\.[^/]+|\.spec\.[^/]+|_spec\.[^/]+|Tests?\.swift)$|(?:^|\/)test_[^/]*\.py$/;
const EDITS_KEPT = 50;
const COMMIT_ID = /^[0-9a-f]{40,64}$/;

// CI and test config (WP-8/R8): a check can also pass because what runs or judges it changed. The
// same comparison flags, as test_edits.config (and config_count), an existing one modified or
// deleted: a workflow or CI file (.github/workflows/, .gitlab-ci.yml, .circleci/), a git hook kept
// in the repository (scripts/pre-push, scripts/pre-commit, .husky/), a lint config, a test-runner
// config, and package.json where its "scripts" differ (shown as "package.json (scripts)"; a file
// wl can't parse counts as changed). "CI or test config changed since WP-1 was created: <files>",
// at verify, in the close table and the review brief. Shown, never blocking.
const CONFIG_DIR = /^(?:\.github\/workflows|\.circleci|\.husky)\//;
const CONFIG_PATH = /^(?:scripts\/pre-(?:push|commit)|\.gitlab-ci\.yml)$/;
const CONFIG_NAME = new RegExp(`^(?:${[
  'package\\.json',
  '\\.eslintrc(?:\\..+)?', 'eslint\\.config\\.[^.]+', '\\.eslintignore', '\\.oxlintrc\\.json', 'biome\\.jsonc?', '\\.prettierrc(?:\\..+)?', 'prettier\\.config\\.[^.]+',
  '\\.stylelintrc(?:\\..+)?', '\\.swiftlint\\.yml', '\\.swiftformat', '\\.rubocop\\.yml', '\\.?ruff\\.toml', '\\.flake8', '\\.pylintrc', '\\.golangci\\.ya?ml',
  'jest\\.config\\.[^.]+', 'vitest\\.(?:config|workspace)\\.[^.]+', 'playwright\\.config\\.[^.]+', '\\.mocharc(?:\\..+)?', 'karma\\.conf\\.[^.]+', 'pytest\\.ini', 'tox\\.ini',
].join('|')})$`);

/** Whether a repository path is CI or test config (see above); for package.json, only its scripts count (scriptsDiffer). */
export function isCheckConfigPath(p) {
  return CONFIG_DIR.test(p) || CONFIG_PATH.test(p) || CONFIG_NAME.test(p.slice(p.lastIndexOf('/') + 1));
}

/** Whether package.json at `p` has other "scripts" in tree `b` than in tree `a` (true where either can't be read or parsed). */
function scriptsDiffer(top, a, b, p) {
  const scripts = (tree) => {
    const raw = gitRaw(top, ['cat-file', 'blob', `${tree}:${p}`]);
    if (raw === null) return undefined;
    try { return JSON.stringify(JSON.parse(raw.toString('utf8'))?.scripts ?? null); } catch { return undefined; }
  };
  const [x, y] = [scripts(a), scripts(b)];
  return x === undefined || y === undefined || x !== y;
}

/** Whether a repository path is a test file (see above). */
export function isTestPath(p) {
  return TEST_DIR.test(p) || TEST_FILE.test(p);
}

/** Where the comparison of `req`'s test files starts: `pkg`'s base when wl new recorded one, else the check's baseline snapshot; null with neither. */
function editsStart(pkg, req) {
  if (COMMIT_ID.test(pkg?.base ?? '')) return { from: 'base', commit: pkg.base, pkg: pkg.id };
  const b = baselineOf(req);
  return b?.tree ? { from: 'baseline', tree: b.tree } : null;
}

/** Whether two starts are the same; and whether a recorded comparison `te` began at `start`. */
const sameStart = (a, b) => a.from === b.from && (a.from === 'base' ? a.commit === b.commit : a.tree === b.tree);
const startedAt = (te, start) => ((te.from ?? 'baseline') === 'base' ? start.from === 'base' && te.base === start.commit : start.from === 'baseline' && te.since === start.tree);

/** The test files that tree `tree` modified or deleted since `start` (editsStart), through git in `top`. */
function testEdits(top, start, tree) {
  const at = start.from === 'base' ? { from: 'base', pkg: start.pkg, base: start.commit } : { from: 'baseline' };
  const what = start.from === 'base' ? `${start.pkg}'s base` : "the baseline's";
  const unknown = (step, err, since) => ({ unknown: mask(`the test files could not be compared with ${what} (git ${step} failed: ${clip(err, 140)})`, 300), since, ...at });
  let since = start.tree;
  if (start.from === 'base') {
    const t = top ? gitTry(top, ['rev-parse', '--verify', `${start.commit}^{tree}`]) : { ok: false, err: 'not a git checkout' };
    since = t.ok ? t.out.toString('utf8').trim() : '';
    if (!since) return unknown('rev-parse', t.ok ? 'no tree' : t.err, start.commit);
  }
  if (since === tree) return { files: [], deleted: [], count: 0, config: [], config_count: 0, since, ...at };
  const r = top ? gitTry(top, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', since, tree]) : { ok: false, err: 'not a git checkout' };
  if (!r.ok) return unknown('diff-tree', r.err, since);
  const f = r.out.toString('utf8').split('\0');
  const files = [];
  const deleted = [];
  const config = [];
  for (let i = 0; i + 1 < f.length; i += 2) {
    const [status, p] = [f[i][0], f[i + 1]];
    if (!'MDT'.includes(status)) continue; // A: a test (or a config) added is not an edit
    if (isTestPath(p)) {
      files.push(mask(p, 400));
      if (status === 'D') deleted.push(mask(p, 400));
    } else if (isCheckConfigPath(p)) {
      if (status === 'D') config.push(`${mask(p, 400)} (deleted)`);
      else if (!/(?:^|\/)package\.json$/.test(p)) config.push(mask(p, 400));
      else if (status === 'T' || scriptsDiffer(top, since, tree, p)) config.push(`${mask(p, 400)} (scripts)`);
    }
  }
  const kept = files.slice(0, EDITS_KEPT);
  return { files: kept, deleted: deleted.filter((p) => kept.includes(p)), count: files.length, config: config.slice(0, EDITS_KEPT), config_count: config.length, since, ...at };
}

/**
 * The comparison for evidence `ev` of `req`'s current check: the one recorded with it where it
 * began where the comparison begins now and holds the CI and test config (one recorded before WP-8/R8
 * holds the test files only: WP-13/R10), else one made now from its snapshot (the recorded one, or
 * null, when there is no start or no tree to compare).
 */
function editsFor(pkg, req, ev, top) {
  const start = editsStart(pkg, req);
  const whole = (te) => !!te.unknown || Array.isArray(te.config) || !ev?.run?.tree;
  if (ev?.test_edits && (!start || (startedAt(ev.test_edits, start) && whole(ev.test_edits)))) return ev.test_edits;
  return start && ev?.run?.tree ? testEdits(top, start, ev.run.tree) : ev?.test_edits ?? null;
}

/** Since when a comparison counts, in a few words. */
const sinceText = (te) => (te.from === 'base' && te.pkg ? `${te.pkg} was created` : 'the check was declared');

/** The flag in a few words ('' when nothing was edited). */
function editsText(te) {
  if (te?.unknown) return te.unknown;
  if (!te?.files?.length) return '';
  const shown = te.files.slice(0, 5).map((p) => (te.deleted?.includes(p) ? `${p} (deleted)` : p));
  const more = (te.count ?? te.files.length) - shown.length;
  return `existing tests changed since ${sinceText(te)}: ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

/** The CI and test config flag in a few words (WP-8/R8; '' when none changed, or for a comparison recorded without it). */
function configText(te) {
  if (!te?.config?.length) return '';
  const shown = te.config.slice(0, 5);
  const more = (te.config_count ?? te.config.length) - shown.length;
  return `CI or test config changed since ${sinceText(te)}: ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

/** A pass that shows fewer tests than its check's baseline showed, in a few words (WP-8/R9; '' otherwise, or where either has no count). */
function fewerText(req, ev) {
  const was = baselineOf(req)?.tests?.ran;
  const ran = ev?.run?.tests?.ran;
  if (!(was > 0) || ran === null || ran === undefined || ran >= was) return '';
  return `fewer tests than its baseline showed (${ran} ran, ${was} when the check was declared)`;
}

/** A pass with no test count and no --expect line shows only that the command exited 0 (WP-8/R9): the close table's label for it. */
const exitOnly = (ev) => ev?.how === 'tested' && !ev.extra && (ev.run?.tests?.ran === null || ev.run?.tests?.ran === undefined) && !ev.run?.expect;

/** What the baseline says about a pass recorded as evidence `ev` (its kind is frozen in it at verify). */
function kindFor(req, ev) {
  return ev?.baseline ?? baselineKind(req);
}

/**
 * The runner of the baseline a pass was compared with: frozen in the evidence at verify
 * (baseline_runner; null for a baseline with none recorded), else unknown (null) for evidence an
 * older wl recorded.
 */
const baselineRunnerFor = (ev) => (Number.isInteger(ev?.baseline_runner) ? ev.baseline_runner : null);

/**
 * True when the red baseline and the pass `ev` were made by the same check runner, both recorded:
 * only then does red, then green, say something about the change between them (WP-14/R1).
 */
const sameRunner = (ev) => runnerOf(ev?.run) !== null && baselineRunnerFor(ev) === runnerOf(ev.run);

/** What a pass after a red baseline of another runner shows: nothing about the change. */
const otherRunnerNote = (ev) => `the red baseline came from another check runner (${runnerWords(baselineRunnerFor(ev))}; this run: ${runnerWords(runnerOf(ev?.run))}), so it shows nothing about this change`;

/** Why the current check has no baseline, in a few words ('' when it has one). */
function noBaselineWhy(req) {
  if (req.baseline === undefined) return ' (its check was declared before wl kept baselines)';
  const b = baselineOf(req);
  if (b?.error) return ` (${clip(b.error, 140)})`;
  return ' (its run when the check was declared did not finish)';
}

/** What a pass proves, in a few words for the close table's note ('' for evidence that is not tested). */
function proofNote(req, ev, edits = ev?.test_edits) {
  if (ev?.how !== 'tested') return '';
  const kind = kindFor(req, ev);
  const b = baselineOf(req);
  let base;
  if (kind === 'passing') base = GUARD;
  else if (kind === 'red' && !sameRunner(ev)) base = otherRunnerNote(ev);
  else if (kind === 'red') base = `red → green${b && !b.error ? ` (${ranZero(b) ? 'zero tests ran' : shortfall(b) || `exit ${b.exit}`} when declared)` : ''}`;
  else base = `no baseline recorded${noBaselineWhy(req)}`;
  return [base, testsText(ev.run?.tests, ev.run?.min_tests), fewerText(req, ev), expectText(ev.run?.expect), editsText(edits), configText(edits)].filter(Boolean).join('; ');
}

/**
 * What the pass `ev` of `req` (in `pkg`) proves, for the review brief: as the close table's note,
 * with the existing tests changed since the work began compared as close compares them (git in
 * `top`, the checkout's worktree). '' for evidence that is not a tested pass of the declared check.
 */
export function passProof(pkg, req, ev, top) {
  if (ev?.how !== 'tested' || ev.extra || !ev.satisfied) return '';
  return proofNote(req, ev, editsFor(pkg, req, ev, top));
}

/** What wl verify adds about the run just recorded (`ev`, of the declared check): one line each. */
export function verifyNotes(req, ev, { declared = false } = {}) {
  if (ev?.how !== 'tested' || ev.extra) return [];
  const lines = [];
  if (ev.satisfied) {
    const kind = kindFor(req, ev);
    const b = baselineOf(req);
    let line;
    if (kind === 'passing') line = `${GUARD}${declared ? ' (this run declared the check, after the work: a check declared before the work can fail first)' : ''}`;
    else if (kind === 'red' && !sameRunner(ev)) line = otherRunnerNote(ev);
    else if (kind === 'red') line = `red → green: the check failed when it was declared (${b ? redWhy(b) : 'exit ?'}), and passes now`;
    else line = `no baseline recorded${noBaselineWhy(req)}`;
    const tests = [testsText(ev.run?.tests, ev.run?.min_tests), fewerText(req, ev), expectText(ev.run?.expect)].filter(Boolean).join('; ');
    lines.push(`${line}${tests ? `; ${tests}` : ''}.`);
  }
  // pass or not, the check ran after existing tests, or CI or test config, changed: shown, for the owner to judge
  for (const flag of [editsText(ev.test_edits), configText(ev.test_edits)]) if (flag) lines.push(`${flag}.`);
  return lines;
}

/**
 * wl verify R --run [cmd]. With no command, runs the declared check. A different command is
 * recorded as extra evidence and never satisfies the check. With no declared check, the
 * first command declares it. The check runs outside the lock on a snapshot of the code
 * (HEAD, or a snapshot commit of the dirty tree) checked out in a temporary worktree, so
 * nothing that changes the checkout meanwhile can reach it, and the evidence names that
 * snapshot's tree. A pass is credited only when that tree is known (HEAD did not move while
 * it was read) and the checkout still holds it after the run; otherwise `run.unknown` says
 * why not, and close repeats it. The result is committed only if this session still owns the
 * package at the same generation and the contract is still the one the run started under
 * (compared under the lock, for a first, declaring run too).
 */
export function verifyRun(p, ctx, ref, cmdArg, { cwd = process.cwd(), timeoutMs } = {}) {
  refuseNewerFormat(p); // a ledger in a newer format: nothing is read, checked out or run (WP-14/R5)
  const L0 = readLedger(p);
  const { pkg, req } = resolveReq(L0, ctx, ref);
  assertOwner(L0, pkg, ctx);
  if (!PKG_OPEN.includes(pkg.state)) throw new WlError(`${pkg.id} is ${pkg.state}`);
  const gen = pkg.owner.gen;
  const contractV = req.contract_v ?? 1;
  const given = typeof cmdArg === 'string' && cmdArg.trim() ? cmdArg : null;
  let cmd;
  let extra = false;
  let declare = false;
  if (given) {
    cmd = given;
    if (req.check) extra = given.trim() !== req.check.trim();
    else declare = true;
  } else {
    if (!req.check) {
      throw new WlError(`${req.id} has no declared check. Run one to declare it: wl verify ${req.id} --run "<command>" (or record --how observed|inspected)`);
    }
    cmd = req.check;
  }
  if (declare) validateCheck(cmd);
  if (extra && mask(cmd) !== cmd) throw new WlError('the command looks like it contains a secret; read it from the environment instead');
  const snap = snapshot(cwd, { exclude: [p.dir] });
  const here = checkDirFor(cwd);
  // the declared check runs where it was declared; a new or extra command runs where this is
  const rel = !extra && !declare && req.check_dir !== null && req.check_dir !== undefined ? req.check_dir : here ?? '';
  const declaredDir = declare ? here : null;
  // the declared check is judged by its terms (--min-tests, --expect); another command, or the
  // run that declares the check, by none
  const terms = !extra && !declare ? termsOf(req) : {};
  let run;
  if (snap.commit) {
    run = runOnSnapshot(snap, rel, cmd, timeoutMs, terms);
  } else {
    if (snap.error) appendError(p, 'verify snapshot', `${snap.error} (in ${snap.worktree})`);
    // outside git (or a git step failed, or HEAD moved): run here; a pass is not bound to any code
    const dir = snap.worktree && rel ? path.join(snap.worktree, rel) : path.resolve(cwd);
    if (!isDir(dir)) throw new WlError(`the check's directory ${rel} is missing in this checkout (${snap.worktree}); restore it, or change the check with the owner's or a reviewer's OK`);
    run = runCheck(cmd, dir, { timeoutMs, ...terms });
    run.dir = dir;
    run.unknown = snap.error ? `the snapshot of the code could not be made (${snap.error})` : 'the tree is unknown (not a git checkout)';
  }
  if (snap.tree && snap.commit) {
    // the checkout must still hold the code the snapshot took: when it changed while the check
    // ran, the pass is bound to code that is no longer there, so it is not credited
    const after = gitTree(cwd, { exclude: [p.dir] });
    if (!after.tree) run.unknown = `the checkout's tree could not be read again after the check (${after.error ?? 'not a git checkout'})`;
    else if (after.tree !== snap.tree) run.unknown = `the code in the checkout changed while the check ran (tree ${sha(snap.tree)} before it, ${sha(after.tree)} after)`;
    else if (snap.bytes && after.bytes !== snap.bytes) run.unknown = `the bytes in the checkout changed while the check ran, in a way git's tree does not show (${snap.risks.join('; ')})`;
  }
  // existing tests changed since the work began (the package's base, else the check's baseline)
  // against this snapshot, compared outside the lock (again under it only if the start changed
  // meanwhile, as it does for a run that declares the check in a package with no base)
  const start0 = !extra ? editsStart(pkg, req) : null;
  const edits0 = start0 && snap.tree ? testEdits(snap.worktree, start0, snap.tree) : null;
  const target = `${pkg.id}/${req.id}`;
  return update(p, (L) => {
    const c2 = fresh(ctx, { gen });
    const { pkg: pk, req: rq } = resolveReq(L, c2, target);
    assertOwner(L, pk, c2);
    // the contract the run started under must still be the contract, declaring run or not
    const contractMoved = (rq.contract_v ?? 1) !== contractV;
    let declared = false;
    if (declare && !contractMoved) {
      if (rq.check && rq.check !== cmd) throw new WlError(`${rq.id} got a declared check while this ran (${rq.check}); run wl verify ${rq.id} --run`);
      setCheck(L, c2, target, { check: cmd, checkDir: declaredDir });
      // the run that declares the check is its baseline: it ran once, then, on the snapshot
      rq.baseline = baselineFrom(run, snap, { cmd, dir: declaredDir, session: ctx.session });
      pkgLog(pk, c2, `${rq.id} baseline: ${baselineWords(rq.baseline)} (the run that declared it)`);
      declared = true;
    }
    const isExtra = extra || contractMoved || (!declare && String(rq.check ?? '').trim() !== cmd.trim());
    const failed = runVerdict(run);
    let why = '';
    if (contractMoved) why = `the contract changed while the check ran (v${contractV} → v${rq.contract_v ?? 1}); run it again`;
    else if (isExtra) why = 'recorded as extra evidence, not the declared check';
    else if (failed === 'exit') why = `exited ${run.exit}`;
    else if (failed === 'zero') why = zeroWhy(run.tests); // its output's test summary says so: never a pass
    else if (failed) why = shortfall(run); // fewer tests than its --min-tests, or no line its --expect matches
    else if (!snap.tree || !snap.commit) why = `${run.unknown}, so the pass is not bound to any code`;
    else if (run.unknown) why = `${run.unknown}, so the pass is not credited; run it again`;
    const satisfies = !why;
    const evidence = {
      how: 'tested', by: ctx.session, at: run.end, satisfied: satisfies, extra: isExtra,
      run: { ...run, head: snap.head, tree: snap.tree, snapshot: snap.commit, dirty: !!snap.dirty, worktree: snap.worktree, branch: snap.branch, ...(snap.bytes ? { bytes: snap.bytes, byte_risks: snap.risks } : {}) },
    };
    if (contractMoved) evidence.ran_under_contract = contractV;
    // what this run of the declared check proves, frozen with it: red first, a regression guard, or
    // no baseline; and the existing tests changed since the work began
    if (!isExtra) {
      evidence.baseline = baselineKind(rq);
      // and the runner that made that baseline (null: none recorded): red → green needs the pass's own
      if (evidence.baseline !== 'none') evidence.baseline_runner = runnerOf(baselineOf(rq));
      const start = editsStart(pk, rq);
      if (start && snap.tree) evidence.test_edits = edits0 && sameStart(start0, start) ? edits0 : testEdits(snap.worktree, start, snap.tree);
    }
    recordVerified(L, c2, target, evidence, { satisfies });
    return {
      ref: target, exit: run.exit, ms: run.ms, verified: satisfies, extra: isExtra, tail: run.out_tail, why,
      declared, state: rq.state, timedOut: !!run.timed_out, snapshot: snap.commit, outside: run.outside_snapshot ?? null,
      baseline: evidence.baseline ?? null,
    };
  }, { op: 'cli verify', actor: ctx.session });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** wl verify R --how observed --where <file> --what "…": the file must be newer than the last done. */
export function verifyObserved(p, ctx, ref, { where, what, cwd = process.cwd() }) {
  if (!where) throw new WlError('observed evidence needs the artifact: --where <file> (a screenshot, recording or log)');
  if (!what || !String(what).trim()) throw new WlError('say what the artifact shows: --what "<what it shows>"');
  const file = path.resolve(cwd, where);
  let st;
  try { st = fs.statSync(file); } catch { throw new WlError(`no file at ${file}; observed evidence needs the artifact itself`); }
  if (!st.isFile()) throw new WlError(`${file} is not a file`);
  const sha = sha256File(file);
  const tree = gitTree(cwd, { exclude: [p.dir] });
  return update(p, (L) => {
    const c2 = fresh(ctx);
    const { pkg, req } = resolveReq(L, c2, ref);
    assertOwner(L, pkg, c2);
    const floorIso = req.done_at ?? req.started_at ?? req.created;
    if (!(st.mtimeMs > Date.parse(floorIso))) {
      throw new WlError(`${file} is older than ${req.id}'s last done (${floorIso}); capture it again after the change, then verify`);
    }
    const satisfies = !req.check;
    const evidence = {
      how: 'observed', by: ctx.session, at: iso(c2.now), satisfied: satisfies, what: mask(what),
      artifact: { path: file, sha, size: st.size, mtime: iso(st.mtimeMs) }, head: tree.head, tree: tree.tree,
    };
    recordVerified(L, c2, ref, evidence, { satisfies });
    return {
      ref: `${pkg.id}/${req.id}`, verified: satisfies, sha,
      message: satisfies ? '' : `${pkg.id}/${req.id} has a declared check (${req.check}); this is recorded, but only the check verifies it: wl verify ${pkg.id}/${req.id} --run`,
    };
  }, { op: 'cli verify', actor: ctx.session });
}

/** wl verify R --how inspected --what "…": allowed, always labelled "inspected only". */
export function verifyInspected(p, ctx, ref, { what }) {
  if (!what || !String(what).trim()) throw new WlError('say what you inspected: --what "<what you read or looked at>"');
  return update(p, (L) => {
    const c2 = fresh(ctx);
    const { pkg, req } = resolveReq(L, c2, ref);
    assertOwner(L, pkg, c2);
    const satisfies = !req.check;
    const evidence = { how: 'inspected', by: ctx.session, at: iso(c2.now), satisfied: satisfies, what: mask(what) };
    recordVerified(L, c2, ref, evidence, { satisfies });
    return {
      ref: `${pkg.id}/${req.id}`, verified: satisfies,
      message: satisfies ? `${pkg.id}/${req.id} verified (inspected only, not tested).` : `${pkg.id}/${req.id} has a declared check (${req.check}); this is recorded, but only the check verifies it: wl verify ${pkg.id}/${req.id} --run`,
    };
  }, { op: 'cli verify', actor: ctx.session });
}

// ---------- the gate's own files: consequential by path (WP-2/R10) ----------
//
// A repository names its gate's own files in .wl-consequential, at its root: gitignore-style patterns,
// one per line, # for comments. A package whose changes touch a listed file is consequential, so wl
// close, and the Stop once nothing else is left, need an independent review recorded on the code as it
// is (lib/gate.js reviewProblem). The owner chose this, "the lighter version", over pinning the judge.
// With Codex's review of the design (30 Nov):
// - a package's changes are the diff from its base (the HEAD wl new recorded) to the code as it is
//   (HEAD with every uncommitted change: the snapshot's tree), renames found, both sides counted;
// - a path is listed when the list at the base or the list now names it, each read on its own (a
//   negation in one can't take back what the other names), or when it is in the built-in set (bin/wl,
//   the hook wiring, the list itself), which counts in any repository that has opted in, whatever its
//   list says. So deleting, emptying or rewriting the list is itself a change to a listed file;
// - a repository has opted in when the base or the code as it is holds a list. Where the base can't be
//   read (none recorded, as by an older wl, or a commit this repository doesn't hold), a list in HEAD,
//   on disk, or changed by a commit since the package was made counts too, and the package is
//   consequential because wl can't tell what it changed: fail closed. So is one whose list can't be read;
// - the agent's --consequential adds a package, never removes one.
// An independent review records a manifest of what it saw (reviewRecord): every listed path in the
// code as it was, with its mode and blob; the listed files deleted since the base; both sides of a
// rename; where a byte conversion applies, the raw bytes on disk; and the whole tree, which a package
// marked --consequential is bound to.

export const LIST_FILE = '.wl-consequential';
/** They count in any repository that has opted in, whatever its list says: the entry point, the hook wiring, the list. */
export const BUILT_IN = new Set(['bin/wl', '.claude/settings.json', '.claude/settings.local.json', 'install.sh', LIST_FILE]);
const LIST_MAX = 1024 * 1024; // bytes: a longer list is not read, so what it names can't be told
const reEsc = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Where the bracket expression that starts at g[i] ("[") ends, or -1 when it doesn't close (then "[" is itself). */
function classEnd(g, i) {
  let j = i + 1;
  if (g[j] === '!' || g[j] === '^') j++;
  if (g[j] === ']') j++; // a "]" first is one of the characters
  for (; j < g.length; j++) {
    if (g[j] === '\\') j++;
    else if (g[j] === ']') return j;
  }
  return -1;
}

/** A bracket expression's characters as a regex class, which never matches "/". */
function classRe(body) {
  let s = body;
  const neg = s[0] === '!' || s[0] === '^';
  if (neg) s = s.slice(1);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    let c = s[i];
    if (c === '\\' && i + 1 < s.length) c = s[++i];
    else if (c === '-' && i > 0 && i < s.length - 1) { out += '-'; continue; } // a range
    out += /[A-Za-z0-9]/.test(c) ? c : `\\${c}`;
  }
  return neg ? `[^/${out}]` : `(?!/)[${out}]`;
}

/** A gitignore glob (without its leading or trailing "/") as the source of a regex for a whole path. */
function globRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '\\') {
      if (i + 1 < g.length) re += reEsc(g[++i]);
      continue;
    }
    if (c === '*') {
      if (g[i + 1] === '*' && (i === 0 || g[i - 1] === '/') && (i + 2 === g.length || g[i + 2] === '/')) {
        if (i + 2 === g.length) { re += '.*'; i += 1; } // "dir/**": everything in it
        else { re += '(?:.*/)?'; i += 2; } // "**/": no directory, or any number of them
        continue;
      }
      while (g[i + 1] === '*') i++; // any other run of asterisks is one asterisk
      re += '[^/]*';
      continue;
    }
    if (c === '?') { re += '[^/]'; continue; }
    if (c === '[') {
      const end = classEnd(g, i);
      if (end !== -1) { re += classRe(g.slice(i + 1, end)); i = end; continue; }
    }
    re += reEsc(c);
  }
  return re;
}

/** One line of a list as {re, negate, dirOnly}, or null for a blank line, a comment or a line that names nothing. Throws on a pattern no regex can hold. */
function listPattern(raw) {
  let s = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (!s || s.startsWith('#')) return null;
  let end = s.length;
  while (end > 0 && s[end - 1] === ' ' && s[end - 2] !== '\\') end--; // trailing spaces, unless escaped
  s = s.slice(0, end);
  const negate = s.startsWith('!');
  if (negate) s = s.slice(1);
  const dirOnly = /(?<!\\)\/$/.test(s);
  s = s.replace(/\/+$/, '');
  const anchored = s.includes('/'); // a "/" at the start or in the middle: relative to the root
  s = s.replace(/^\/+/, '');
  if (!s) return null;
  const src = globRe(s);
  // a file it names outright (no glob, no negation): one git ignores is looked for by name (WP-2/R25)
  const literal = !negate && !dirOnly && !/[*?[\\]/.test(s) ? s : null;
  // glob and anchored: to ask git for the ignored files it may name (ignoredListed)
  return { re: new RegExp(anchored ? `^${src}$` : `^(?:.*/)?${src}$`), negate, dirOnly, literal, glob: s, anchored };
}

/** A list's text compiled: {patterns, literals (the files it names outright), dirs (a cache of what it says of each directory)}, or {bad} with the first line it can't read. */
function compileList(text) {
  const patterns = [];
  for (const line of text.split('\n')) {
    let pt;
    try { pt = listPattern(line); } catch { return { bad: line }; }
    if (pt) patterns.push(pt);
  }
  return { patterns, literals: patterns.filter((pt) => pt.literal).map((pt) => pt.literal), dirs: new Map() };
}

/** The last pattern of `patterns` that matches `s` decides (false when none does). */
function lastMatch(patterns, s, isDir) {
  let v = false;
  for (const pt of patterns) if ((!pt.dirOnly || isDir) && pt.re.test(s)) v = !pt.negate;
  return v;
}

/** Whether a compiled list names path `p`, git's way: a directory it names names everything in it (nothing below can take that back); else the file's last match decides. */
function listsPath(list, p) {
  const parts = p.split('/');
  let dir = '';
  for (let i = 0; i < parts.length - 1; i++) {
    dir = dir ? `${dir}/${parts[i]}` : parts[i];
    let v = list.dirs.get(dir);
    if (v === undefined) {
      v = lastMatch(list.patterns, dir, true);
      list.dirs.set(dir, v);
    }
    if (v) return true;
  }
  return lastMatch(list.patterns, p, false);
}

/** The list in tree-ish `at` of the repository at `top`: {state: 'missing'} | {state: 'ok', list} | {state: 'unreadable', why}. */
function readList(top, at) {
  const ls = gitTry(top, ['ls-tree', '-z', at, '--', LIST_FILE]);
  if (!ls.ok) return { state: 'unreadable', why: `git ls-tree failed: ${clip(ls.err, 120)}` };
  const rec = ls.out.toString('utf8').split('\0').find(Boolean);
  if (!rec) return { state: 'missing' };
  const [mode, type, blob] = rec.slice(0, rec.indexOf('\t')).split(' ');
  if (type !== 'blob' || !['100644', '100755'].includes(mode)) return { state: 'unreadable', why: `it is not a file there (mode ${mode})` };
  const body = gitRaw(top, ['cat-file', 'blob', blob]);
  if (body === null) return { state: 'unreadable', why: `git cat-file failed for ${sha(blob)}` };
  if (body.length > LIST_MAX) return { state: 'unreadable', why: `it is over ${LIST_MAX} bytes` };
  const list = compileList(body.toString('utf8'));
  if (list.bad !== undefined) return { state: 'unreadable', why: `wl can't read its pattern "${clip(list.bad, 60)}"` };
  return { state: 'ok', list };
}

/** Every entry of tree `tree` (files, links, submodules): Map(path → "mode blob"), or null when git can't list it. */
function treeEntries(top, tree) {
  const ls = gitRaw(top, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  if (ls === null) return null;
  const out = new Map();
  for (const rec of ls.toString('utf8').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , blob] = rec.slice(0, tab).split(' ');
    out.set(rec.slice(tab + 1), `${mode} ${blob}`);
  }
  return out;
}

/** What changed from tree `a` to tree `b`, renames found: [{path, from?}] (`from`, a rename's old side), or null when git can't say. */
function treeDiff(top, a, b) {
  if (a === b) return [];
  const r = gitRaw(top, ['diff-tree', '-r', '-z', '-M', '--name-status', a, b]);
  if (r === null) return null;
  const f = r.toString('utf8').split('\0');
  const out = [];
  for (let i = 0; i < f.length;) {
    const st = f[i];
    if (!st) { i++; continue; }
    if (st[0] === 'R' || st[0] === 'C') { out.push({ from: f[i + 1], path: f[i + 2] }); i += 3; } else { out.push({ path: f[i + 1] }); i += 2; }
  }
  return out;
}

const LOCK_FILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Package\.resolved|Podfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|poetry\.lock|uv\.lock|go\.sum)$/;
const DOC_FILE = /(?:^docs\/|\.(?:md|mdx|txt|rst|adoc)$)/i;
const DEP_FILE = /(?:^|\/)(?:package\.json|Package\.swift|Podfile|Cargo\.toml|Gemfile|composer\.json|pyproject\.toml|requirements[^/]*\.txt|go\.mod)$/;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const DEPS_SHOWN = 8;

/** The packages package.json at `p` names in tree `tree`: a Map of name to version; empty where the tree has no such file; null where it can't be parsed. */
function packagesIn(top, tree, p) {
  const raw = gitRaw(top, ['cat-file', 'blob', `${tree}:${p}`]);
  if (raw === null) return new Map();
  try {
    const j = JSON.parse(raw.toString('utf8'));
    return new Map(DEP_FIELDS.flatMap((f) => Object.entries(j?.[f] ?? {}).map(([k, v]) => [k, String(v)])));
  } catch { return null; }
}

/** What a dependency file's change did: a package.json's packages added, removed and moved to another version (null when only other fields changed); any other file, that it changed. */
function depsChange(top, a, b, d) {
  if (!/(?:^|\/)package\.json$/.test(d.path)) return { file: d.path };
  const [x, y] = [packagesIn(top, a, d.from ?? d.path), packagesIn(top, b, d.path)];
  if (!x || !y) return { file: d.path };
  const added = [...y.keys()].filter((k) => !x.has(k));
  const removed = [...x.keys()].filter((k) => !y.has(k));
  const moved = [...y.keys()].filter((k) => x.has(k) && x.get(k) !== y.get(k));
  return added.length || removed.length || moved.length ? { file: d.path, added, removed, moved } : null;
}

/**
 * How big the change from tree `a` to tree `b` is: lines added and deleted in code, tests (isTestPath) and
 * docs, files new and deleted, and what it did to dependencies; null when git can't say. Lock files and
 * binary files are counted as files, never as lines, and a file that changed exactly as another did (a
 * committed copy) is counted once, so a generated copy doesn't double the size.
 */
function changeSize(top, a, b) {
  const size = { code: [0, 0], tests: [0, 0], docs: [0, 0], added: 0, deleted: 0, copies: 0, locks: 0, binary: 0, deps: [] };
  if (a === b) return size;
  const [raw, num] = [['--raw', '--no-abbrev'], ['--numstat']].map((how) => gitRaw(top, ['diff-tree', '-r', '-z', '-M', ...how, a, b])?.toString('utf8').split('\0'));
  if (!raw || !num) return null;
  const lines = new Map();
  for (let i = 0; i < num.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(num[i]);
    if (!m) continue;
    const p = m[3] || num[i += 2]; // a rename: no path here, then its old and its new path
    lines.set(p, m[1] === '-' ? null : [Number(m[1]), Number(m[2])]);
  }
  const seen = new Set();
  for (let i = 0; i < raw.length; i++) {
    const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(raw[i]);
    if (!m) continue;
    const from = m[3] === 'R' || m[3] === 'C' ? raw[++i] : undefined;
    const d = { from, path: raw[++i] };
    if (m[3] === 'A') size.added++;
    if (m[3] === 'D') size.deleted++;
    if (DEP_FILE.test(d.path)) { const c = depsChange(top, a, b, d); if (c) size.deps.push(c); }
    const n = lines.get(d.path);
    if (LOCK_FILE.test(d.path)) { size.locks++; continue; }
    if (!n) { size.binary += n === null ? 1 : 0; continue; }
    if (!n[0] && !n[1]) continue;
    const same = `${m[1]} ${m[2]}`;
    if (seen.has(same)) { size.copies++; continue; }
    seen.add(same);
    const into = isTestPath(d.path) ? size.tests : DOC_FILE.test(d.path) ? size.docs : size.code;
    into[0] += n[0];
    into[1] += n[1];
  }
  return size;
}

/** changedFiles()'s size as one line, for the close table and the review brief; '' where there is none to show. Shown, never blocking. */
export function sizeLine(ch, { code = (s) => s } = {}) {
  const s = ch?.size;
  if (!s || !ch.files?.length) return '';
  const sum = [0, 1].map((i) => s.code[i] + s.tests[i] + s.docs[i]);
  const net = sum[0] - sum[1];
  const pm = ([x, y]) => `+${x} -${y}`;
  const parts = ['code', 'tests', 'docs'].filter((k) => s[k][0] || s[k][1]).map((k) => `${k} ${pm(s[k])}`);
  const files = (n, what) => (n ? `${n} ${what}` : '');
  const names = (word, list) => (list?.length ? `${word} ${list.slice(0, DEPS_SHOWN).map((k) => code(pathKey(k))).join(', ')}${list.length > DEPS_SHOWN ? ` and ${list.length - DEPS_SHOWN} more` : ''}` : '');
  const deps = s.deps.map((d) => [names('added', d.added), names('removed', d.removed), names('new version of', d.moved)].filter(Boolean).join(', ') + (d.added ? ` (${code(pathKey(d.file))})` : `${code(pathKey(d.file))} changed`));
  const left = [files(s.copies, `identical cop${s.copies === 1 ? 'y' : 'ies'}`), files(s.locks, `lock file${s.locks === 1 ? '' : 's'}`), files(s.binary, `binary file${s.binary === 1 ? '' : 's'}`)].filter(Boolean);
  return [
    `Size: ${pm(sum)} lines, net ${net < 0 ? '' : '+'}${net}${parts.length ? ` (${parts.join(', ')})` : ''}`,
    [files(s.added, `new file${s.added === 1 ? '' : 's'}`), files(s.deleted, 'deleted')].filter(Boolean).join(', '),
    deps.length ? `dependencies: ${deps.join('; ')}` : '',
    left.length ? `lines not counted: ${left.join(', ')}` : '',
  ].filter(Boolean).join('; ');
}

/** Whether a commit in HEAD's history since `ms` (with a minute's margin) changed the list. */
function listChangedSince(top, ms) {
  if (!Number.isFinite(ms)) return true; // a time that can't be read: wl can't tell, so it counts as changed (WP-15/R11)
  const out = gitOut(top, ['rev-list', '-1', `--max-age=${Math.floor(ms / 1000) - 60}`, 'HEAD', '--', LIST_FILE]);
  // git could not say (a timeout included): counted as changed, so the package is opted in (WP-15/R10)
  return out === null ? true : !!out;
}

const pathKey = (p) => mask(p, Infinity); // a path as the ledger keeps it: masked, as every path it shows

// ---------- listed files git ignores (WP-2/R25) ----------
//
// A snapshot leaves out what git ignores, and .claude/settings.local.json, in the built-in set, usually
// is: so a listed file git ignores is hashed from disk. Which ones (ignoredListed): the ignored files a
// list names, as git ls-files --others --ignored lists them, one by one, also inside an ignored directory
// (git status shows such a directory as one entry, which hid them: Codex's round 9), and the files a list
// or the built-in set names outright that git doesn't record, present or not. wl new records their hashes
// as the package's start (pkg.base_ignored, by ignoredBase); consequentialState compares every file with a
// hash recorded there or found now (one gone since counts as changed; none recorded: wl can't tell, so it
// counts) and puts them in the review's manifest ("disk <hash>"); and the snapshot a brief names carries
// those that exist (snapshotId).

/**
 * A file on disk, hashed as wl hashes one git ignores: kind, exec bit and its bytes' hash; 'missing'; or
 * 'unreadable <code>' where it can't be read (permissions, say): what it holds can't be told (WP-2/R28).
 */
function diskDigest(top, p) {
  const f = path.join(top, p);
  try {
    const st = fs.lstatSync(f);
    if (st.isSymbolicLink()) return `link ${fs.readlinkSync(f)}`;
    if (st.isFile()) return `${st.mode & 0o100 ? 'x' : '-'} ${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`;
    return 'not a file';
  } catch (e) {
    return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'missing' : `unreadable ${e?.code ?? 'error'}`;
  }
}

/** A file's permission bits in full, as four octal digits: who may read, write and run it, and setuid, setgid and sticky. */
const modeBits = (st) => (st.mode & 0o7777).toString(8).padStart(4, '0');
/** A hook file's digest: all its permission bits and its bytes' hash, '<mode> <sha256>'. */
const modeDigest = (st, f) => `${modeBits(st)} ${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`;

/**
 * A hook, or git's config file, as git reads it (WP-13/R3): its kind, permission bits and bytes, and for a
 * symbolic link the link's text and what it leads to (the target's kind, permission bits and bytes: that is
 * what git runs), 'link <mode> <text> > <digest>', with the link's own permission bits (WP-13/R15). The permission bits are recorded in full (WP-13/R13): whether
 * git may run a hook is decided by the owner's, the group's and everyone's bits together, so 0444 to 0454
 * or 0750 to 0740 changes what runs, and the owner's execute bit alone (diskDigest's 'x' or '-') missed both.
 */
function effectiveDigest(dir, name) {
  const f = path.join(dir, name);
  let d;
  try {
    const st = fs.lstatSync(f);
    if (st.isSymbolicLink()) d = `link ${modeBits(st)} ${fs.readlinkSync(f)}`; // the link's own bits too (lstat: chmod -h changes them, WP-13/R15)
    else return st.isFile() ? modeDigest(st, f) : 'not a file';
  } catch (err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'missing' : `unreadable ${err?.code ?? 'error'}`;
  }
  let to;
  try {
    const st = fs.statSync(f); // through the link, however many
    to = st.isFile() ? modeDigest(st, f) : 'not a file';
  } catch (err) {
    to = err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'missing' : `unreadable ${err?.code ?? 'error'}`;
  }
  return `${d} > ${to}`;
}
/** Whether a digest of gitState says wl couldn't read the entry (a file, a link's target, or a folder). */
const unreadDigest = (d) => /(?:^| > )unreadable \S+$/.test(String(d));

/**
 * What a review is also bound to, though no tree or listed file shows it (WP-10/R14): the repository's git
 * config file and every file under its hooks folder, the common dir's (so a linked worktree reads the same
 * ones), and the files in the folder core.hooksPath points to when it is set (git resolves it against the
 * top level). A hook, or a config line naming one, runs at the builder's next commit: a reviewer that wrote
 * one changed what the code does. {'.git/config': digest, '.git/hooks/<file>': digest, …}, each as
 * effectiveDigest gives it (contents and all the permission bits, a link's target's too), or null where git can't
 * say where they are. A folder or file wl can't read is 'unreadable <code>' ('<folder>/' for a folder):
 * consequentialState makes the snapshot incomplete for it (WP-13/R3).
 * Not covered: config.worktree, and the global and system config.
 */
function gitState(top) {
  const where = gitOut(top, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-path', 'hooks']);
  const [common, hooks] = (where ?? '').split('\n');
  if (!common || !hooks) return null;
  const out = { '.git/config': effectiveDigest(common, 'config') };
  const walk = (dir, label, deep) => {
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') out[`${label}/`] = `unreadable ${e?.code ?? 'error'}`;
      return;
    }
    for (const d of names) {
      if (d.isDirectory()) { if (deep) walk(path.join(dir, d.name), `${label}/${d.name}`, deep); } else out[`${label}/${pathKey(d.name)}`] = effectiveDigest(dir, d.name);
    }
  };
  const own = path.join(common, 'hooks');
  walk(own, '.git/hooks', true);
  // core.hooksPath: the files git can run from there (the folder's own files; it may be a whole checkout)
  if (path.resolve(hooks) !== path.resolve(own)) {
    const rel = path.relative(top, hooks);
    walk(hooks, `core.hooksPath ${rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? pathKey(rel) : mask(hooks, 200)}`, false);
  }
  return out;
}

/** Whether git records `p`, or files under it, among `paths` (an iterable of the paths git records). */
function recordedIn(paths, p) {
  for (const x of paths) if (x === p || x.startsWith(`${p}/`)) return true;
  return false;
}

// git ls-files takes pathspecs only as arguments (it has no --pathspec-from-file), and a long list gives so
// many that one spawn of them all fails with E2BIG (Codex's round 10: a 437 KB list): they go in parts,
// each far below any system's limit on a command line.
const SPEC_PART_BYTES = 128 * 1024;

/**
 * The paths `git ls-files -z <args> -- <specs>` lists in the checkout at `top`, asked in parts (above):
 * {paths}, or {error} (what git, or the spawn, said) when any part fails: then the listing is partial,
 * and nothing is listed. A part fails where git exits with an error, and also where it says anything on
 * stderr: git goes past what it can't read (a directory it can't open: Codex's round 11) with a warning
 * and exit status 0, listing nothing from there, so whatever it says counts (when unsure, block). No
 * pathspec asks for nothing. The parts' union is the whole only for pathspecs that add (an :(exclude)
 * would apply to its own part alone), so `specs` holds no exclusion.
 */
function lsFilesIn(top, args, specs) {
  const paths = [];
  let part = [];
  let size = 0;
  const ask = () => {
    const r = gitTry(top, ['ls-files', '-z', ...args, '--', ...part]);
    part = [];
    size = 0;
    if (!r.ok) return r.err;
    const said = r.said.split('\n').map((l) => l.trim()).filter(Boolean);
    if (said.length) return said.length === 1 ? said[0] : `${said[0]}, and ${said.length - 1} more line${said.length === 2 ? '' : 's'} from git`;
    for (const p of r.out.toString('utf8').split('\0')) if (p) paths.push(p);
    return null;
  };
  for (const s of specs) {
    const n = Buffer.byteLength(s) + 1;
    if (part.length && size + n > SPEC_PART_BYTES) {
      const err = ask();
      if (err) return { error: err };
    }
    part.push(s);
    size += n;
  }
  const err = part.length ? ask() : null;
  return err ? { error: err } : { paths };
}

/**
 * The listed files git ignores, in the checkout at `top` (see above): the ignored files git lists, one by
 * one, that `listed` names (git is asked only where a pattern of `lists`, or the built-in set, can reach),
 * and the files the lists or the built-in set name outright that git doesn't record (`recorded(p)` false).
 * {files} sorted, or {error} (what git said) when git can't list them all.
 */
function ignoredListed(top, lists, listed, recorded) {
  const specs = new Set([...BUILT_IN].map((p) => `:(literal)${p}`));
  for (const l of lists) {
    for (const pt of l.patterns) {
      if (pt.negate) continue; // a negation only takes away: the filter below applies it
      const g = pt.anchored ? pt.glob : `**/${pt.glob}`;
      specs.add(`:(glob)${g}`);
      specs.add(`:(glob)${g}/**`); // a directory the pattern names: everything in it
    }
  }
  const r = lsFilesIn(top, ['--others', '--ignored', '--exclude-standard'], [...specs]);
  if (r.error) return { error: r.error };
  // git lists a nested repository (another checkout, under .claude/worktrees/ say) as its directory, and
  // doesn't go into it: it is no file of this checkout's
  const out = new Set(r.paths.filter((p) => !p.endsWith('/') && listed(p)));
  for (const p of new Set([...BUILT_IN, ...lists.flatMap((l) => l.literals)])) if (!recorded(p)) out.add(p);
  return { files: [...out].sort() };
}

/**
 * What a snapshot id carries besides the tree (WP-2/R25, R27): a hash of what git's tree can't show, the
 * listed files git ignores that exist (a reviewer reads those on disk) and, wherever a byte conversion
 * applies, the listed files' bytes on disk (core.autocrlf, say, stores LF and CRLF text as one blob). Of a
 * manifest: {mark: 12 hex, '' when it covers nothing; ignored and raw, the files it covers; risks}.
 */
function snapshotMark(m) {
  const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
  const ignored = Object.entries(m?.files ?? {}).filter(([, v]) => String(v).startsWith('disk ') && v !== 'disk missing').sort(byKey);
  const raw = Object.entries(m?.raw ?? {}).sort(byKey);
  // git's config file and hooks (WP-10/R14): the config first, then the hooks that aren't git's samples
  const rank = (k) => (k === '.git/config' ? 0 : k.endsWith('.sample') ? 2 : 1);
  const git = Object.entries(m?.git ?? {}).sort((a, b) => rank(a[0]) - rank(b[0]) || byKey(a, b));
  const out = { mark: '', listed: '', gitMark: '', ignored: ignored.map(([k]) => k), raw: raw.map(([k]) => k), git: git.map(([k]) => k), risks: m?.risks ?? [] };
  if (ignored.length || raw.length) {
    const h = crypto.createHash('sha256');
    for (const [k, v] of ignored) h.update(`ignored ${k}\t${v}\n`);
    for (const [k, v] of raw) h.update(`bytes ${k}\t${v}\n`);
    out.listed = h.digest('hex').slice(0, 12);
  }
  if (git.length) {
    const h = crypto.createHash('sha256');
    for (const [k, v] of git) h.update(`git ${k}\t${v}\n`);
    out.gitMark = h.digest('hex').slice(0, 12);
  }
  return { ...out, mark: out.listed + out.gitMark };
}

/**
 * The snapshot a review brief names (WP-2/R24, R25, R27): the tree of the code as it is, and "+" with a
 * hash of what the tree can't show (snapshotMark). {id, tree, mark, ignored, raw, risks}, or null where the
 * code's tree is unknown.
 */
export function snapshotId(state) {
  const m = state?.manifest;
  if (!m?.tree) return null;
  const sm = snapshotMark(m);
  return { id: sm.mark ? `${m.tree}+${sm.mark}` : m.tree, tree: m.tree, ...sm };
}

/**
 * The listed files git ignores as they are when wl new makes a package, hashed from disk, as its start
 * (WP-2/R25): {path: hash}, or null outside git. The lists: HEAD's (the package's base) and the built-in set.
 */
export function ignoredBase(cwd) {
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const list = gitOut(top, ['rev-parse', '--verify', '-q', 'HEAD']) ? readList(top, 'HEAD') : { state: 'missing' };
  const lists = list.state === 'ok' ? [list.list] : [];
  const listed = (p) => BUILT_IN.has(p) || lists.some((l) => listsPath(l, p));
  const literals = [...new Set([...BUILT_IN, ...lists.flatMap((l) => l.literals)])];
  // what git records of those (tracked, or untracked and not ignored): the snapshot holds it, so git sees it
  const ls = lsFilesIn(top, ['--cached', '--others', '--exclude-standard'], literals.map((p) => `:(literal)${p}`));
  if (ls.error) return null; // the start can't be told: no file it would hold has a hash, so each counts (consequentialState)
  const found = ignoredListed(top, lists, listed, (x) => recordedIn(ls.paths, x));
  if (found.error) return null;
  const out = {};
  for (const p of found.files) out[pathKey(p)] = diskDigest(top, p);
  return out;
}

/**
 * Why `pkg` is consequential on `current` (gitTree of the checkout: the code as it is), and the manifest
 * an independent review must match (see above; lib/gate.js reviewProblem judges by it): {consequential,
 * flag, paths (the listed files it changes, both sides of a rename, sorted), unknown (why wl can't tell
 * what it changed, or null), incomplete (why the manifest lacks what it should hold: a listed file git
 * ignores that git couldn't list or wl can't read; then no review matches it), optedIn, manifest: {tree,
 * head, base, files, raw?, risks?} | null, treeChanges (for a package marked --consequential: the files
 * changed since each of its reviews' trees), error?}.
 * Where git can't say, `error` says why and the manifest is null. `cache` holds what packages read on
 * the same `current` share.
 */
export function consequentialState(pkg, current, cache = {}, { gitLedger = false } = {}) {
  const flag = !!pkg?.consequential;
  const out = { consequential: flag, flag, paths: [], unknown: null, incomplete: null, optedIn: false, manifest: null, treeChanges: {} };
  // a git checkout: snapshot() gives a tree, or says why it has none (outside git it says neither)
  const top = current?.worktree && (current.tree || current.error) ? current.worktree : null;
  if (!top) {
    // outside git, a package in a git project's ledger (`gitLedger`: a hook outside git uses its project's,
    // WP-21/R2) can't be judged: which files it changed is unknown, so it is held for its review, never
    // "not consequential", base or no base (rounds 49 and 50). One in a ledger outside git has no list
    if (gitLedger) return { ...out, consequential: true, unknown: "wl can't tell which files it changed from this folder, which is outside git: go back into the project's checkout", error: 'not a git checkout' };
    return { ...out, error: 'not a git checkout' };
  }
  const tree = current.tree ?? null;
  if (tree && cache.tree !== tree) Object.assign(cache, { tree, list: readList(top, tree), entries: undefined });
  const nowList = tree ? cache.list : null;
  const base = COMMIT_ID.test(pkg.base ?? '') ? pkg.base : null;
  const baseTree = base ? gitOut(top, ['rev-parse', '--verify', '-q', `${base}^{tree}`]) : null;
  const baseList = baseTree ? readList(top, baseTree) : null;
  const has = (l) => !!l && l.state !== 'missing';
  const headList = () => (current.head ? readList(top, 'HEAD') : null);
  // No tree (WP-15/R12, R13): the snapshot could not be read whole, whichever git call failed and
  // HEAD known or not, so the list as it is now can't be read. The base's list and HEAD's say
  // nothing of that (a package can add the list itself, uncommitted): unknown, and held for its
  // review, never "no list, so no review"
  const optedIn = !tree || (baseTree
    ? has(baseList) || has(nowList)
    : has(nowList) || has(headList()) || fs.existsSync(path.join(top, LIST_FILE)) || (!!current.head && listChangedSince(top, Date.parse(pkg.created)))); // no HEAD: no history that could have changed it
  out.optedIn = optedIn;
  const unknown = [];
  const incomplete = []; // why the manifest can't hold all it should: then nothing can be matched to it (WP-2/R28)
  if (optedIn) {
    if (!base) unknown.push("it has no recorded base, so wl can't tell which files it changed");
    else if (!baseTree) unknown.push(`its base ${sha(base)} is not in this repository, so wl can't tell which files it changed`);
    else if (baseList.state === 'unreadable') unknown.push(`the list at its base can't be read (${baseList.why}), so wl can't tell what it named`);
    if (nowList?.state === 'unreadable') unknown.push(`the list can't be read (${nowList.why}), so wl can't tell what it names`);
    if (!tree) unknown.push(`the code's tree can't be read now (${clip(current.error || 'unknown', 120)}), so wl can't tell which files it changed`);
  }
  if (!tree) return { ...out, unknown: unknown.join('; ') || null, consequential: flag || unknown.length > 0, error: current.error || "the code's tree is unknown" };
  const files = {};
  if (optedIn) {
    const entries = cache.entries ??= treeEntries(top, tree);
    if (!entries) return { ...out, unknown: unknown.join('; ') || null, consequential: true, error: 'git ls-tree failed: the code as it is could not be listed' };
    const lists = [baseList, nowList].filter((l) => l?.state === 'ok').map((l) => l.list);
    const listed = (p) => BUILT_IN.has(p) || lists.some((l) => listsPath(l, p));
    for (const [p, v] of entries) if (listed(p)) files[pathKey(p)] = v;
    const paths = new Set();
    if (baseTree) {
      const diff = treeDiff(top, baseTree, tree);
      if (!diff) unknown.push("git can't compare its base with the code as it is, so wl can't tell which files it changed");
      else {
        for (const d of diff) {
          const sides = d.from ? [d.from, d.path] : [d.path];
          if (!sides.some(listed)) continue;
          // both sides of a rename, and a listed file deleted, are part of what a review sees
          for (const s of sides) {
            paths.add(pathKey(s));
            files[pathKey(s)] = entries.get(s) ?? 'deleted';
          }
        }
      }
    }
    // listed files git ignores (WP-2/R25), only a snapshot of the checkout knows: hashed from disk, against
    // the hashes wl new recorded; with none recorded, wl can't tell whether the package changed one
    if (Array.isArray(current.ignored)) {
      const recorded = (x) => entries.has(x) || recordedIn(entries.keys(), x);
      const found = ignoredListed(top, lists, listed, recorded);
      if (found.error) {
        // a listing that failed, or failed in part (git warned: a directory it can't open, say), leaves the
        // manifest without them: no review can be recorded on it or cover the code (WP-2/R28; Codex's rounds 10, 11)
        const why = `git couldn't list the files it ignores (${clip(mask(found.error, 300), 160)})`;
        incomplete.push(why);
        unknown.push(`${why}, so wl can't tell whether the package changed a listed one`);
      } else {
        // and every file wl new hashed that isn't found now (deleted, say), unless git records it now; one
        // whose name was masked can't be found on disk, so it counts as changed: fail closed
        const visit = new Set(found.files);
        for (const key of Object.keys(pkg.base_ignored ?? {})) if (!visit.has(key) && !recorded(key)) visit.add(key);
        const unrecorded = [];
        const unreadable = [];
        for (const p of [...visit].sort()) {
          const key = pathKey(p);
          const d = diskDigest(top, p);
          files[key] = `disk ${d}`;
          if (d.startsWith('unreadable')) { unreadable.push(key); continue; } // what it holds can't be told
          const was = pkg.base_ignored?.[key];
          if (was === undefined) { if (d !== 'missing') unrecorded.push(key); } else if (was !== d) paths.add(key);
        }
        if (unrecorded.length) {
          const it = unrecorded.length === 1 ? 'it' : 'them';
          unknown.push(`git ignores ${fileList(unrecorded)}, and wl recorded no hash of ${it} when ${pkg.id} was made, so wl can't tell whether it changed ${it}`);
        }
        if (unreadable.length) {
          const why = `wl can't read ${fileList(unreadable)}, which git ignores`;
          incomplete.push(why);
          unknown.push(`${why}, so wl can't tell whether the package changed ${unreadable.length === 1 ? 'it' : 'them'}`);
        }
      }
    }
    out.paths = [...paths].sort();
  }
  out.unknown = unknown.join('; ') || null;
  out.incomplete = incomplete.join('; ') || null;
  out.consequential = flag || out.paths.length > 0 || !!out.unknown;
  out.manifest = { tree, head: current.head ?? null, base, files };
  // git's config file and hooks (WP-10/R14); where git can't say where they are, no review matches
  const gs = Object.hasOwn(cache, 'git') && cache.gitTop === top ? cache.git : gitState(top);
  Object.assign(cache, { git: gs, gitTop: top });
  if (gs) {
    out.manifest.git = gs;
    // one wl can't read holds what wl can't tell: nothing can be matched to such a snapshot (WP-13/R3)
    const unread = Object.keys(gs).filter((k) => unreadDigest(gs[k])).sort();
    if (unread.length) out.incomplete = [out.incomplete, `wl can't read ${fileList(unread)}, among git's config file and hooks`].filter(Boolean).join('; ');
  } else out.incomplete = [out.incomplete, "git can't say where its config file and hooks are"].filter(Boolean).join('; ');
  // where a byte conversion applies, the bytes on disk can differ from git's blobs: those of the listed files count too
  if (current.risks?.length && current.raw instanceof Map) {
    const raw = {};
    for (const [p, v] of current.raw) if (Object.hasOwn(files, pathKey(p))) raw[pathKey(p)] = v;
    Object.assign(out.manifest, { raw, risks: current.risks });
  }
  // a package marked --consequential is bound to the whole tree: what changed since each review's
  if (flag) {
    for (const e of pkg.evidence ?? []) {
      const t = e.how === 'independent' ? e.on?.tree : null;
      if (!t || t === tree || Object.hasOwn(out.treeChanges, t)) continue;
      const d = treeDiff(top, t, tree);
      out.treeChanges[t] = d ? [...new Set(d.flatMap((x) => (x.from ? [x.from, x.path] : [x.path])).map(pathKey))].sort() : null;
    }
  }
  return out;
}

/**
 * The Stop's consequential states (WP-2/R10, R26): read before the ledger lock for the packages due then
 * (`pkgs`, on `current`, the tree read then, or one read here), and settled under the lock, before the gate
 * decides (settle(L, session)): those stand while every package due now has one, with the same base; once
 * a package turned due while the Stop waited for the lock (or its base changed), the tree is read again,
 * and every due package is judged on it, the code as it is under the lock (Codex's round 9: judging it on
 * the tree read before let a checkout changed meanwhile through), the packages due before too: git's tree
 * can be the one read before while what it doesn't show changed meanwhile (Codex's round 10: a listed file
 * git ignores), so no state read before stands then. current() is the tree the gate judges by; tree()
 * reads one where none was. Returns {settle, consequential(pkg), current(), tree()}.
 */
export function stopStates(pkgs, cwd, { exclude = [], current = null, gitLedger = false } = {}) {
  let before = current;
  let after = null;
  const cacheBefore = {};
  const early = new Map();
  if (pkgs.length) {
    before ??= gitTree(cwd, { exclude });
    for (const pkg of pkgs) early.set(pkg.id, { base: pkg.base ?? null, flag: !!pkg.consequential, state: consequentialState(pkg, before, cacheBefore, { gitLedger }) });
  }
  const readEarly = (pkg) => {
    const e = early.get(pkg.id);
    return e && e.base === (pkg.base ?? null) && e.flag === !!pkg.consequential ? e.state : null;
  };
  let settled = null;
  return {
    settle(L, session) {
      const due = reviewDue(L, session);
      settled = new Map();
      if (due.every(readEarly)) {
        for (const p of due) settled.set(p.id, readEarly(p));
        return;
      }
      after = gitTree(cwd, { exclude });
      // the cache holds only what the tree decides (it starts again on another tree); the files git ignores,
      // and the bytes on disk, are read again for each package
      for (const p of due) settled.set(p.id, consequentialState(p, after, cacheBefore, { gitLedger }));
    },
    consequential: (pkg) => (settled ? settled.get(pkg.id) : readEarly(pkg)) ?? null,
    current: () => after ?? before,
    tree: () => after ?? (before ??= gitTree(cwd, { exclude })),
  };
}

/** Whether a package of `pkgs` can be consequential by path here (a cheap look first: wl status and wl render read the tree only then). */
function mayHaveList(cwd, pkgs) {
  const w = whereIs(cwd, ['--show-toplevel']);
  if (w.outside) return false;
  if (w.error) return true; // git did not say: the full look decides, and says why it can't (WP-15/R8)
  const top = w.out;
  if (fs.existsSync(path.join(top, LIST_FILE))) return true;
  const revs = ['HEAD', ...new Set(pkgs.map((pk) => pk.base).filter((b) => COMMIT_ID.test(b ?? '')))];
  const r = spawnSync('git', ['cat-file', '--batch-check'], {
    cwd: top, input: revs.map((x) => `${x}:${LIST_FILE}`).join('\n') + '\n', encoding: 'utf8', timeout: timeoutFor(GIT_TIMEOUT_MS),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (r.status !== 0 || /^[0-9a-f]{40,64} /m.test(r.stdout ?? '')) return true;
  if (!pkgs.length) return false; // no package: nothing here can be consequential
  // (a package whose created time can't be read makes this NaN: counted as changed, above)
  return listChangedSince(top, Math.min(...pkgs.map((pk) => Date.parse(pk.created))));
}

/**
 * The consequential state of each of `pkgs` on the checkout at `cwd` (wl status, wl render):
 * {states: Map(id → state), current}. The tree is read once, and only where a package is marked
 * --consequential or a list can be there; `current` is it, when the caller has read it already.
 */
export function consequentialStates(pkgs, cwd, { exclude = [], current = undefined } = {}) {
  const states = new Map();
  if (!pkgs.length || !(pkgs.some((pk) => pk.consequential) || mayHaveList(cwd, pkgs))) {
    for (const pk of pkgs) states.set(pk.id, { consequential: false, flag: false, paths: [], unknown: null, optedIn: false, manifest: null, treeChanges: {} });
    return { states, current: current ?? null };
  }
  const cur = current ?? gitTree(cwd, { exclude });
  const cache = {};
  for (const pk of pkgs) states.set(pk.id, consequentialState(pk, cur, cache));
  return { states, current: cur };
}

/** What an independent review recorded on `state` covers: the manifest of the code as it was (and the snapshot the reviewer saw), or why there is none. */
function reviewRecord(state, snapshot) {
  if (!state.manifest) return { unknown: mask(state.error || "the code's tree is unknown", 300) };
  const { tree, head, base, files, raw, risks, git } = state.manifest;
  return { tree, head, base, files, ...(raw ? { raw, byte_risks: risks } : {}), ...(git ? { git } : {}), snapshot };
}

/** The keys whose values differ between two maps, sorted. */
const differing = (a = {}, b = {}) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
/** A manifest's entries git records (a file git ignores is hashed from disk, and can't be in a tree). */
const inGit = (files) => Object.fromEntries(Object.entries(files ?? {}).filter(([, v]) => !String(v).startsWith('disk ')));

/**
 * The snapshot a reviewer saw (WP-2/R24): `given`, the tree id wl render --review named (or a unique prefix
 * of 12 or more), resolved, and checked against the code as it is (`state`, on `current`). What a review
 * covers is what close holds it to (lib/gate.js reviewProblem): the whole tree for a package marked
 * --consequential, the listed files otherwise, as git records them (a file git ignores, and the bytes on
 * disk under a byte conversion, are in no tree: they bind when the review is recorded). Throws, saying
 * what changed, where the code a review would cover differs from what the reviewer saw. Returns its tree.
 */
function reviewedSnapshot(pkg, current, state, given, from = '--snapshot') {
  const g = String(given ?? '').trim().toLowerCase();
  const [t, m = ''] = g.split('+'); // the tree, and the hash of the listed files git ignores (WP-2/R25)
  const top = current?.worktree && (current.tree || current.error) ? current.worktree : null;
  const tree = top && /^[0-9a-f]{12,64}$/.test(t) && /^(?:[0-9a-f]{12}){0,2}$/.test(m) && g.split('+').length <= 2 ? gitOut(top, ['rev-parse', '--verify', '-q', `${t}^{tree}`]) : null;
  if (!tree) throw new WlError(`${from} ${/^[0-9a-f]+$/.test(t) ? t.slice(0, 12) : clip(g, 40)} names no tree in this repository: give the snapshot wl render --review ${pkg.id} named`);
  if (!state.manifest) throw new WlError(`the code as it is can't be read (${state.error || 'unknown'}), so it can't be matched to the snapshot ${tree.slice(0, 12)} the reviewer saw`);
  const ahead = `the code changed since the brief named tree ${tree.slice(0, 12)}`;
  const again = `; render the brief again (wl render --review ${pkg.id}) and have that reviewed`;
  // a manifest without all it should hold can't say what a review covers (WP-2/R28; Codex's round 10)
  if (state.incomplete) throw new WlError(`this snapshot can't be recorded: ${state.incomplete}, so wl can't tell what a review of it covers; once that is fixed, render the brief again (wl render --review ${pkg.id}) and have that reviewed`);
  if (state.flag) {
    if (tree !== state.manifest.tree) {
      const d = treeDiff(top, tree, state.manifest.tree);
      const changed = d ? [...new Set(d.flatMap((x) => (x.from ? [x.from, x.path] : [x.path])).map(pathKey))].sort() : [];
      throw new WlError(`${ahead}: ${changed.length ? `${fileList(changed)} changed after it` : 'it holds other files now'} (${pkg.id} is marked --consequential, so its review covers the whole tree)${again}`);
    }
  } else {
    const then = consequentialState(pkg, { worktree: top, tree, head: current.head ?? null });
    if (!then.manifest) throw new WlError(`the snapshot ${tree.slice(0, 12)} can't be read (${then.error || 'unknown'}), so it can't be matched to the code as it is${again}`);
    const changed = differing(inGit(then.manifest.files), inGit(state.manifest.files));
    if (changed.length) throw new WlError(`${ahead}: ${fileList(changed)} changed after it, so the review would cover code the reviewer never saw${again}`);
  }
  // what the brief's snapshot carried of what git's tree can't show (the listed files git ignores, and their
  // bytes on disk where a byte conversion applies) must be what is there now (WP-2/R25, R27)
  const sm = snapshotMark(state.manifest);
  // the tree alone says nothing of them: the reviewer passes the whole id the brief gave (WP-10/R14)
  if (!m && sm.mark) throw new WlError(`${from} ${tree.slice(0, 12)} is the tree alone, without the "+" and the hash after it, so it can't show that git's config file and hooks${sm.listed ? ', and the listed files no tree shows,' : ''} are as the reviewer saw them: pass the whole id from the brief's line "Name the snapshot you reviewed in your verdict: tree …", as ${from === '--snapshot' ? '--snapshot <tree>+<hash>' : 'the "tree" of the verdict file, <tree>+<hash>,'} (wl render --review ${pkg.id} prints it)`);
  // the listed part as before; the last 12 are git's config file and hooks
  if (m !== sm.mark && sm.gitMark && m.slice(0, -12) === sm.listed) {
    throw new WlError(`git's config file or a hook changed since the brief (a hook, or a config line naming one, runs at the next commit); the snapshot covers ${fileList(sm.git)}${again}`);
  }
  if (m !== sm.mark) {
    const risks = sm.risks.join('; ');
    let what;
    if (sm.raw.length && sm.ignored.length) what = `a listed file git ignores, or the bytes on disk of a listed file (${risks}), changed since the brief: it covers ${fileList([...sm.ignored, ...sm.raw])}`;
    else if (sm.raw.length) what = `the bytes on disk of a listed file changed since the brief, in a way git's tree doesn't show (${risks}): it covers ${fileList(sm.raw)}`;
    else if (sm.ignored.length) what = `a listed file git ignores changed since the brief: ${fileList(sm.ignored)}`;
    else what = "a listed file git ignores, or the bytes on disk of a listed file, changed since the brief: what it named isn't there now";
    throw new WlError(`${what}${again}`);
  }
  return tree;
}

/** The sandbox a reviewer ran in, as wl verify --how independent --sandbox records it (WP-10/R6): Codex's three, none, or unknown. */
export const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access', 'none', 'unknown'];

/** The full id of the commit `rev` names in the checkout at `cwd`, or null. */
export function resolveCommit(cwd, rev) {
  const r = String(rev ?? '').trim();
  if (!r || r.startsWith('-')) return null;
  const out = gitOut(cwd, ['rev-parse', '--verify', '-q', `${r}^{commit}`]);
  return COMMIT_ID.test(out ?? '') ? out : null;
}

/**
 * wl verify WP-n --how independent --by "<reviewer>" --what "<findings, resolved>" --snapshot <tree id>
 * [--where report]. The review is recorded only against the snapshot the reviewer saw, which the brief
 * named (WP-2/R24): refused where the code it covers has changed since. It is bound to the code as it is
 * (WP-2/R10): it records the manifest close compares (the listed files with their modes and blobs, and the
 * whole tree). Who reviewed and what they found are the agent's words, so the review is shown to the owner
 * as decided without their words. It ends a wait on the review (wl wait WP-n).
 * With --verdict-file <json> (WP-5/R6; lib/verdict.js checks it against schemas/review-verdict.schema.json),
 * the review also records the verdict (Yes or No), the tree it names and its findings counted by severity.
 * The tree it names is the snapshot, so --snapshot may be left out; given both, they must agree. A No is
 * recorded, and doesn't count as the review a consequential package needs (lib/gate.js coveringReview).
 */
export function verifyIndependent(p, ctx, pkgRef, { by, what, where, snapshot, verdictFile, sandbox, cwd = process.cwd() }) {
  if (!by || !String(by).trim()) throw new WlError('name the reviewer: --by "<reviewer subagent, Codex, …>"');
  // how the reviewer ran (WP-10/R6): optional, and the agent's own word, as --by is
  if (sandbox !== undefined && !SANDBOXES.includes(sandbox)) throw new WlError(`--sandbox says how the reviewer ran: one of ${SANDBOXES.join(', ')} (for Codex, the value of its -s flag; none when it ran with no sandbox, unknown when you can't tell)`);
  if (!what || !String(what).trim()) throw new WlError('say what the review found and how it was resolved: --what "…"');
  let artifact;
  if (where) {
    const file = path.resolve(cwd, where);
    if (!fs.existsSync(file)) throw new WlError(`no file at ${file}`);
    artifact = { path: file, sha: sha256File(file) };
  }
  // the reviewer's verdict as a file: read and checked before anything is recorded
  const verdict = verdictFile === undefined ? null : readVerdict(typeof verdictFile === 'string' ? verdictFile : '', cwd);
  let from = '--snapshot';
  if (verdict) {
    const given = String(snapshot ?? '').trim().toLowerCase();
    if (given) {
      const [t1, m1 = ''] = given.split('+');
      const [t2, m2 = ''] = verdict.tree.toLowerCase().split('+');
      if (!(t1.startsWith(t2) || t2.startsWith(t1)) || m1 !== m2) {
        throw new WlError(`--snapshot ${clip(given, 60)} and the verdict file name different snapshots (the file: tree ${clip(verdict.tree, 60)}); record the review against the tree the reviewer named`);
      }
    } else {
      snapshot = verdict.tree;
      from = "the verdict file's tree";
    }
  }
  // the code the review covers, read outside the lock (as verify reads its snapshot), and the snapshot the reviewer saw
  const L0 = readLedger(p);
  const pkg0 = resolvePkg(L0, ctx, pkgRef);
  assertOwner(L0, pkg0, ctx);
  if (!snapshot || !String(snapshot).trim()) throw new WlError(`name the snapshot the reviewer saw: --snapshot <tree id> (wl render --review ${pkg0.id} names it)`);
  const current = gitTree(cwd, { exclude: [p.dir] });
  const state = consequentialState(pkg0, current);
  const seen = reviewedSnapshot(pkg0, current, state, snapshot, from);
  return update(p, (L) => {
    const c2 = fresh(ctx);
    const pkg = resolvePkg(L, c2, pkgRef);
    assertOwner(L, pkg, c2);
    const e = { how: 'independent', by: ctx.session, by_ref: mask(by), what: mask(what), at: iso(c2.now), on: reviewRecord(state, seen) };
    if (sandbox) e.sandbox = sandbox;
    if (artifact) e.artifact = artifact;
    if (verdict) e.verdict = { verdict: verdict.verdict, tree: seen, findings: verdict.findings, file: verdict.artifact };
    (pkg.evidence ??= []).push(e);
    delete pkg.review_wait; // what it waited for is here
    recordUnworded(L, c2, { op: 'review', target: pkg.id, quote: `reviewer: ${by}`, detail: `findings: ${clip(what, 80)}; snapshot ${seen.slice(0, 12)}${verdict ? `; verdict file: ${verdict.verdict}, ${findingsText(verdict.findings)}` : ''}` });
    pkgLog(pkg, c2, `independent review recorded (${evidenceLabel(e)}; ${verdict ? `verdict ${verdict.verdict}, ${findingsText(verdict.findings)}; ` : ''}of snapshot ${sha(seen)}; ${e.on.unknown ? `no record of the code: ${clip(e.on.unknown, 80)}` : `on tree ${sha(e.on.tree)}, ${Object.keys(e.on.files).length} listed files`})`);
    return { ref: pkg.id, state, on: e.on, snapshot: seen, verdict: e.verdict ?? null };
  }, { op: 'cli verify', actor: ctx.session });
}

// A pass an older wl (format 1) made on an exported copy, where no worktree could be made: that
// copy could hold bytes the snapshot does not (attributes from the live checkout) and was not
// a git checkout, so the pass is kept in the record but never credited; a fresh run is needed.
const onExportedCopy = (e) => e.how === 'tested' && e.run?.checkout === 'export';
const EXPORT_WHY = "its pass ran on an exported copy (an older wl's fallback, not a checkout of the snapshot), which wl no longer credits; run wl verify --run again";

/** The latest evidence that verified the requirement under its current contract version (a pass on an exported copy never counts). */
export function satisfiedEvidence(req) {
  const v = req.contract_v ?? 1;
  for (let i = req.evidence.length - 1; i >= 0; i--) {
    const e = req.evidence[i];
    if (e.satisfied && (e.contract_v ?? 1) === v && !onExportedCopy(e)) return e;
  }
  return null;
}

export const ATTEMPTS_MAX = 3;

/**
 * Rule 3.4: the declared check's failed runs under the current contract since its last pass, on
 * whatever code each ran. Extra evidence (another command) is not an attempt at the check, nor is a
 * run that passed but was not credited (no checkout, the tree moved): the check did not fail.
 * A pass that is not credited (an exported copy's) does not start the count again.
 */
export function failedAttempts(req) {
  const v = req.contract_v ?? 1;
  let n = 0;
  for (const e of req.evidence) {
    if (e.how !== 'tested' || e.extra || (e.contract_v ?? 1) !== v) continue;
    if (e.satisfied) { if (!onExportedCopy(e)) n = 0; } else if (e.run?.exit !== 0 || !e.run.unknown) n++; // not a pass: the check failed, unless only wl could not credit it (run.unknown)
  }
  return n;
}

/** The line shown once the failed runs reach the rule's three (never a block); '' before then. */
export function attemptsNote(req, ref = req.id) {
  const n = failedAttempts(req);
  return n >= ATTEMPTS_MAX ? `${n} failed attempts on ${ref}: change strategy or ask the owner` : '';
}

/** The latest pass on the current contract that ran on an exported copy, so is not credited; or null. */
export function uncreditedPass(req) {
  const v = req.contract_v ?? 1;
  return req.evidence.findLast((e) => e.satisfied && (e.contract_v ?? 1) === v && onExportedCopy(e)) ?? null;
}

function freshness(ev, current) {
  if (!ev || ev.how !== 'tested') return '';
  if (runnerOf(ev.run) !== CHECK_RUNNER) return ', stale: its check ran under another check runner';
  if (!current?.tree || !ev.run?.tree) return ', tree unknown (not a git checkout)';
  return ev.run.tree === current.tree ? ', tree current' : ', stale: the code changed since the check ran here';
}

/**
 * How a requirement's evidence stands against `current`: {why: '' | reason, stale}. `stale` says
 * which kind of stale a pass is, and the kinds are not alike (WP-14/R3):
 * - 'code': the check ran on other code than the checkout holds. The pass was a real one of this
 *   runner; what is in doubt is whether the change since matters, which the owner can judge
 *   (wl close --accept-stale, with their words).
 * - 'runner': another check runner made the pass, or none was recorded. Whether it was a pass at
 *   all is in doubt, on the very same code, so there is nothing for the owner's words about a
 *   change to accept: no waiver covers it, and it runs again.
 */
function judge(req, current) {
  if (req.state !== 'verified') return { why: '' };
  const ev = satisfiedEvidence(req);
  if (!ev) return { why: uncreditedPass(req) ? EXPORT_WHY : `it is marked verified but has no evidence for its current contract (v${req.contract_v ?? 1}); verify it again` };
  if (ev.how !== 'tested') return { why: '' };
  // a pass another check runner made, or one with no runner recorded, can differ from this runner's
  // on the very same code (WP-14/R1): it is stale whatever the tree, and runs again
  const byRunner = runnerProblem(runnerOf(ev.run));
  if (byRunner) return { why: byRunner, stale: 'runner' };
  if (!ev.run?.tree) return { why: 'its passing check ran on an unknown tree; verify it again in a git checkout' };
  if (!current?.tree) return { why: `this checkout's tree is unknown (${current?.error ?? 'not a git checkout'}), so its tested evidence can't be matched to it` };
  if (ev.run.tree !== current.tree) return { why: `stale: the code changed since its check ran (tree ${sha(ev.run.tree)} then, ${sha(current.tree)} now)`, stale: 'code' };
  // the same tree can hold other bytes where something converts them: those are compared too
  if (current.risks?.length && !ev.run.bytes) return { why: `${current.risks.join('; ')} can make this checkout's bytes differ from git's tree, and its check ran before wl compared raw bytes; verify it again` };
  if (ev.run.bytes && !current.bytes) return { why: `its check ran while ${(ev.run.byte_risks ?? ['a byte conversion']).join('; ')} applied, and that no longer holds, so its raw bytes can't be compared; verify it again` };
  if (ev.run.bytes && ev.run.bytes !== current.bytes) return { why: `stale: the bytes in this checkout changed since its check ran, in a way git's tree does not show (${current.risks.join('; ')})`, stale: 'code' };
  return { why: '' };
}

/**
 * The close predicate, shared with the Stop gate: '' when `req`'s evidence satisfies close on
 * its current contract and on the checkout's current tree, otherwise why not, in one sentence
 * without the requirement's id. `current` is gitTree(cwd, { exclude: [p.dir] }) for the
 * checkout being judged; null, or no tree, is an unknown tree. A requirement that is not
 * verified gives '' (its state gates it, not its evidence), and so does evidence that is not
 * tested (observed or inspected). Pure: everything comes from req and current.
 */
export function evidenceProblem(req, current) {
  return judge(req, current).why;
}

/** Verified requirements whose passing check is stale against `current`: it ran on other code, or under another check runner. */
export function staleEvidence(L, current) {
  if (!current?.tree) return [];
  const out = [];
  for (const pkg of L.packages) {
    if (!PKG_OPEN.includes(pkg.state)) continue;
    for (const r of pkg.requirements) {
      if (judge(r, current).stale) out.push({ ref: `${pkg.id}/${r.id}`, owner: pkg.owner.session, label: evidenceLabel(satisfiedEvidence(r)) });
    }
  }
  return out;
}

// ---------- an escape's proof (WP-5/R12) ----------

const PROOF_REF = /^WP-(\d+)\/R(\d+)$/i;
/** True when `fix` (wl escape's --fix) names a requirement, WP-n/Rn in full, rather than saying a fix in words. */
export const isProofRef = (fix) => PROOF_REF.test(String(fix ?? '').trim());

/**
 * What shows the fix of an escape failing on it: requirement `ref` (WP-n/Rn, in any session's
 * package) has a declared check whose baseline was red (it failed when it was declared, before
 * the fix), and is verified now by a pass of that check on the code `current` describes
 * (gitTree(): the close and Stop predicate, so a pass on other code is stale). Returns
 * {req, check, red, green}, the baseline and the pass; throws, saying why, when the requirement
 * does not prove it. `escape` is the escape's id, for the message, and `since` the time it was
 * recorded (ms; now, for one being recorded): the baseline must be no earlier, for a check that
 * went red then green before the owner caught the miss was passing when they did, so it can't
 * have reproduced it. The requirement must be the one tied to the escape when its check was declared
 * (req.escape, from wl req … --check … --escape E-n: lib/model.js escapeTie). Text that names the
 * escape ties nothing: a red-to-green check of something else says nothing about this miss, whatever
 * its requirement's text mentions (WP-13/R12, after R4's rule by name let "(see E-1)" prove E-1).
 * The baseline and the pass must both be this wl's check runner's (CHECK_RUNNER, WP-14/R1): the
 * refusal names both. An escape proven before is not proved again here: its record stands.
 */
export function escapeProof(L, ref, current, escape = '', since = null) {
  const m = PROOF_REF.exec(String(ref ?? '').trim());
  if (!m) throw new WlError(`"${clip(ref, 40)}" is not a requirement ref: --fix WP-n/Rn`);
  const pkg = L.packages.find((x) => x.id === `WP-${Number(m[1])}`);
  if (!pkg) throw new WlError(`no package WP-${Number(m[1])}`);
  const req = pkg.requirements.find((r) => r.id === `R${Number(m[2])}`);
  if (!req) throw new WlError(`no R${Number(m[2])} in ${pkg.id} (it has ${pkg.requirements.map((r) => r.id).join(', ') || 'no requirements'})`);
  const id = `${pkg.id}/${req.id}`;
  const no = (why) => new WlError(`${id} does not prove the fix${escape ? ` of ${escape}` : ''}: ${why}`);
  if (!escape) throw no(`a new escape has no requirement tied to it yet; record it first (wl escape "<what the owner found>"), declare its check on it (wl req ${pkg.id} "<what must hold>" --check "<command>" --escape E-n), then fix and verify it`);
  if (req.escape !== String(escape).toUpperCase()) {
    throw no(`it is not tied to ${escape}${req.escape ? ` (it is tied to ${req.escape})` : ''}: the tie is recorded when the check is declared, and text that names an escape ties nothing; declare ${escape}'s own before the fix (wl req ${pkg.id} "<what must hold>" --check "<command>" --escape ${escape}), then fix and verify it`);
  }
  if (!req.check) throw no('it has no declared check, so nothing shows the fix failing on the escape');
  const kind = baselineKind(req);
  if (kind === 'passing') throw no('its check already passed when it was declared (a regression guard), so it does not show the fix failing on the escape; declare a check that fails before the fix');
  if (kind !== 'red') throw no(`no baseline recorded${noBaselineWhy(req)}, so nothing shows its check failing before the fix`);
  const b = baselineOf(req);
  if (since !== null && !(Date.parse(b.at) >= since)) {
    throw no(`its check predates ${escape || 'the escape'}: it was declared, and failed, at ${b.at}, before the owner caught the miss (${iso(since)}), so it was not failing on the escape; declare a check that fails on the escape, after recording it (wl req ${pkg.id} "<what must hold>" --check "<command>"), then fix and verify it`);
  }
  if (req.state !== 'verified') throw no(`it is not verified (it is ${req.state}); once its check passes: wl verify ${id} --run`);
  const ev = satisfiedEvidence(req);
  if (!ev || ev.how !== 'tested' || ev.extra || ev.run?.cmd !== req.check || kindFor(req, ev) !== 'red') {
    throw no(`it is verified, but not by a pass of its declared check after a red baseline; run it: wl verify ${id} --run`);
  }
  // red and green from one runner, this wl's: a change of runner alone can turn a check green (WP-14/R1)
  const [redBy, greenBy] = [runnerOf(b), runnerOf(ev.run)];
  if (redBy !== CHECK_RUNNER || greenBy !== CHECK_RUNNER || baselineRunnerFor(ev) !== CHECK_RUNNER) {
    throw no(`its red baseline was made with ${runnerWords(redBy)} and its pass with ${runnerWords(greenBy)}, and a proof needs both from this wl's check runner (${CHECK_RUNNER}): a change of runner can turn a check green on code that did not change, so the pair shows nothing about the fix. Declare a check that fails on the escape with this wl, before the fix (wl req ${pkg.id} "<what must hold>" --check "<command>" --escape ${escape}), then fix and verify it`);
  }
  const why = evidenceProblem(req, current);
  if (why) throw no(`${why}; run it on the current code: wl verify ${id} --run`);
  return {
    req: id, check: req.check,
    red: { at: b.at, exit: b.exit, why: redWhy(b), tree: b.tree ?? null, snapshot: b.snapshot ?? null, runner: redBy },
    green: { at: ev.at, exit: ev.run.exit, head: ev.run.head ?? null, tree: ev.run.tree, tests: ev.run.tests ?? null, runner: greenBy },
  };
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const stampOf = (s) => `${String(s ?? '').slice(0, 16).replace('T', ' ')} UTC`;

// ---------- evals re-run when the rules, the hooks or the skill change (WP-5/R8) ----------

/** What the evals measure: the owner's rules, the hook wiring, what the hooks run (WP-13/R7), and the skill. */
const EVAL_WATCH = ['rules/engineering.md', '.claude/settings.json', 'plugin/hooks/hooks.json', 'lib/hooks.js', 'bin/wl-stop-guard', 'skills/work-ledger'];
const EVAL_RUNS = ':(glob)docs/evals/*.json';
/** The evals to run again: the multi-turn A/B, and the plugin's eval suite. */
export const EVAL_SCRIPTS = ['scripts/e2e-multiturn.mjs', 'scripts/eval.sh'];

/**
 * Whether the rules, the hook wiring or the skill differ, in the checkout at `cwd` (uncommitted changes
 * count), from what they were at the last recorded eval run: {eval, commit, files} (the newest
 * docs/evals/*.json, the commit that added or last changed it, and the watched files that differ, sorted),
 * or null: nothing differs, no eval run is recorded, or git can't tell. An eval record not committed yet
 * is a run on the code as it is, so it counts as current.
 */
export function evalsStale(cwd) {
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!top || !fs.existsSync(path.join(top, 'docs', 'evals'))) return null;
  const pending = gitOut(top, ['status', '--porcelain', '--untracked-files=all', '--', EVAL_RUNS]);
  if (pending === null || pending) return null;
  const last = gitOut(top, ['log', '-1', '--diff-filter=AM', '--format=%H', '--name-only', '--', EVAL_RUNS]);
  const [commit, ...names] = String(last ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!COMMIT_ID.test(commit ?? '') || !names.length) return null;
  const list = (args) => {
    const out = gitRaw(top, args);
    return out === null ? null : out.toString('utf8').split('\0').filter(Boolean);
  };
  const differing = list(['diff', '--no-ext-diff', '--name-only', '-z', commit, '--', ...EVAL_WATCH]);
  const untracked = list(['ls-files', '--others', '--exclude-standard', '-z', '--', ...EVAL_WATCH]);
  if (!differing || !untracked) return null;
  const files = [...new Set([...differing, ...untracked])].sort();
  return files.length ? { eval: names.sort().at(-1), commit, files } : null;
}

// ---------- the review rules a package began under (WP-5/R7) ----------

export const REVIEW_RULES = 'docs/review-rules.md';
const RULES_MAX = 256 * 1024; // bytes: a longer file is not rules to quote

/**
 * The standing review rules (docs/review-rules.md) as they were at `pkg`'s base commit, for the review
 * brief: {base, text, changed: '' | 'changed' | 'deleted'} (`changed`: how the file in the checkout
 * `current` describes differs from the base's), or {none: why} with no base, no file at the base, or one
 * wl can't read. The base's version is the one quoted, so a package can't soften its own review rules.
 */
export function reviewRules(pkg, current) {
  if (!COMMIT_ID.test(pkg?.base ?? '')) return { none: `${pkg.id} has no recorded base, so the review rules as they were when it began can't be read` };
  const top = current?.worktree ?? null;
  if (!top || !gitOut(top, ['rev-parse', '--verify', '-q', `${pkg.base}^{commit}`])) return { none: `${pkg.id}'s base ${sha(pkg.base)} is not in this repository, so the review rules as they were at it can't be read` };
  const kind = gitOut(top, ['cat-file', '-t', `${pkg.base}:${REVIEW_RULES}`]);
  if (kind !== 'blob') return { base: pkg.base, missing: true };
  const then = gitRaw(top, ['cat-file', 'blob', `${pkg.base}:${REVIEW_RULES}`]);
  if (then === null) return { none: `git can't read ${REVIEW_RULES} at ${pkg.id}'s base ${sha(pkg.base)}` };
  if (then.length > RULES_MAX) return { none: `${REVIEW_RULES} at ${pkg.id}'s base ${sha(pkg.base)} is over ${RULES_MAX / 1024} KiB, so it is not quoted` };
  let now = null;
  try { now = fs.readFileSync(path.join(top, REVIEW_RULES)); } catch { /* not there now */ }
  return { base: pkg.base, text: then.toString('utf8'), changed: now === null ? 'deleted' : now.equals(then) ? '' : 'changed' };
}

// ---------- the files a package changed (WP-5/R9) ----------

const CHANGED_SHOWN = 30;
const CHANGED_KINDS = ['gate file', 'test file', 'other'];

/**
 * The files `pkg` changed since its base, on the code `current` describes (gitTree(): uncommitted changes
 * count): {base, files: [{path, kind}], size (changeSize)}, the gate's own files first (those `state`, its consequentialState,
 * says it changed: listed in .wl-consequential, a listed one git ignores too), then the test files
 * (isTestPath), then the rest; or {unknown: why} where wl can't tell: never an empty list then. Both sides
 * of a rename count.
 */
export function changedFiles(pkg, current, state = null) {
  if (!COMMIT_ID.test(pkg?.base ?? '')) return { unknown: `${pkg.id} has no recorded base` };
  const top = current?.worktree ?? null;
  const tree = current?.tree ?? null;
  if (!top || !tree) return { unknown: `the code's tree can't be read now${current?.error ? `: ${clip(current.error, 120)}` : ''}` };
  const baseTree = gitOut(top, ['rev-parse', '--verify', '-q', `${pkg.base}^{tree}`]);
  if (!baseTree) return { unknown: `its base ${sha(pkg.base)} is not in this repository` };
  const diff = treeDiff(top, baseTree, tree);
  if (!diff) return { unknown: "git can't compare its base with the code as it is" };
  const gate = new Set((state ?? consequentialState(pkg, { worktree: top, tree, head: current.head ?? null })).paths);
  const kind = (p) => (gate.has(p) ? 0 : isTestPath(p) ? 1 : 2);
  const paths = new Set([...gate, ...diff.flatMap((d) => (d.from ? [d.from, d.path] : [d.path])).map(pathKey)]);
  const files = [...paths].map((p) => ({ path: p, kind: kind(p) })).sort((a, b) => a.kind - b.kind || (a.path < b.path ? -1 : 1));
  return { base: pkg.base, files: files.map((f) => ({ path: f.path, kind: CHANGED_KINDS[f.kind] })), size: changeSize(top, baseTree, tree) };
}

/** changedFiles() as lines, for the close table and the review brief (`code` marks a path or a commit there; `indent`, the list's): at most 30 paths, then "and N more". */
export function changedLines(ch, { code = (s) => s, indent = '' } = {}) {
  if (ch.unknown) return [`Changed files: unknown (${ch.unknown})`];
  const since = `Changed files since base ${code(sha(ch.base))}`;
  if (!ch.files.length) return [`${since}: none`];
  const n = (k) => ch.files.filter((f) => f.kind === k).length;
  const counts = [`${n('gate file')} gate file${n('gate file') === 1 ? '' : 's'}`, `${n('test file')} test file${n('test file') === 1 ? '' : 's'}`, `${n('other')} other`];
  const lines = [`${since} (${ch.files.length}: ${counts.join(', ')}):`];
  for (const f of ch.files.slice(0, CHANGED_SHOWN)) lines.push(`${indent}- ${code(f.path)} (${f.kind}${f.kind === 'gate file' ? `, listed in ${code(LIST_FILE)}` : ''})`);
  if (ch.files.length > CHANGED_SHOWN) lines.push(`${indent}and ${ch.files.length - CHANGED_SHOWN} more`);
  return lines;
}

/**
 * The per-requirement reconciliation table: the final report for a package. `consequential` is its
 * state (consequentialState): why it is consequential and how its review stands; without it, only the
 * agent's --consequential is known. `changed` (changedFiles) is the files it changed: wl close lists them.
 */
export function reconciliation(pkg, current, { edits = null, consequential = null, changed = null } = {}) {
  const mand = pkg.requirements.filter((r) => r.mandatory);
  const count = (st) => mand.filter((r) => r.state === st).length;
  const openN = mand.filter((r) => !REQ_FINAL.includes(r.state)).length;
  const opt = pkg.requirements.length - mand.length;
  const lines = [];
  lines.push(`${pkg.id} "${cell(pkg.title)}" (${pkg.state}): ${mand.length} mandatory: ${count('verified')} verified, ${count('deferred')} deferred, ${count('cancelled')} cancelled, ${openN} not done${opt ? `; ${opt} optional` : ''}`);
  lines.push('| Req | State | Evidence | Note |');
  lines.push('|---|---|---|---|');
  for (const r of pkg.requirements) {
    const ev = satisfiedEvidence(r);
    const last = r.evidence.at(-1);
    let evText = '—';
    if (ev && r.state === 'verified') evText = evidenceLabel(ev) + (exitOnly(ev) ? ', exit code only' : '') + freshness(ev, current) + outsideNote(ev.run?.outside_snapshot);
    else if (last) {
      const short = last.how === 'tested' && !last.extra ? shortfall(last.run) : '';
      evText = `${evidenceLabel(last)} (does not verify${short ? `: ${short}` : ''})`;
    }
    let note = '';
    if (['deferred', 'cancelled'].includes(r.state) && r.owner_quote) note = `owner: "${clip(r.owner_quote, 60)}"${r.owner_ref ? ` (${r.owner_ref})` : ''}`;
    else if (r.state === 'blocked') note = `blocked: ${clip(r.reason, 60)}${r.block ? `; needs: ${clip(r.block.needs, 60)}; tried: ${clip(r.block.tried, 40)}` : ''}`;
    else if (r.state === 'waiting') note = `waiting on ${r.wait?.on}: ${clip(r.wait?.question || r.wait?.job, 60)}`;
    else if (r.state === 'verified' && ev) note = proofNote(r, ev, edits?.get(r.id) ?? ev.test_edits); // what the pass proves: shown, never blocking
    lines.push(`| ${r.id}${r.mandatory ? '' : ' (optional)'} | ${r.state} | ${cell(evText)} | ${cell(note)} |`);
  }
  // what a requirement must not touch and what it must keep (WP-8/R6)
  for (const r of pkg.requirements) {
    const limits = [r.not ? `must not touch: ${cell(r.not)}` : '', r.keep ? `must keep: ${cell(r.keep)}` : ''].filter(Boolean);
    if (limits.length) lines.push(`${r.id} ${limits.join('; ')}`);
  }
  const st = consequential;
  const cons = st ? st.consequential : !!pkg.consequential;
  if (cons) lines.push(`Consequential: ${cell(consequentialWhy(pkg, st))}`);
  const ind = (pkg.evidence ?? []).filter((e) => e.how === 'independent');
  if (ind.length) {
    // how the review stands against the code as it is (WP-2/R10): the one that covers it, or what changed since the last
    let standing = '';
    if (cons && st) {
      const ok = coveringReview(pkg, st);
      const rp = ok ? null : reviewProblem(pkg, st);
      standing = ok ? ` (${cell(ok.by_ref)}, ${stampOf(ok.at)}: covers the code as it is)` : ` (${cell(rp.who)}: ${cell(rp.gap)})`;
    }
    lines.push(`Independent review: ${ind.map((e) => `${cell(e.by_ref)}: ${cell(e.what)} (sandbox: ${e.sandbox ? cell(e.sandbox) : 'not recorded'})`).join('; ')}${standing}`);
  } else if (cons) lines.push('Independent review: none yet (required: consequential package)');
  if (pkg.asks.length) lines.push(`Asks: ${pkg.asks.join(', ')}`);
  if (changed) lines.push(...changedLines(changed, { code: cell }), ...[sizeLine(changed, { code: cell })].filter(Boolean));
  return lines.join('\n');
}

/**
 * wl close WP-n: every mandatory requirement verified, deferred or cancelled;
 * passing checks ran on this checkout's current tree (or --accept-stale with
 * the owner's words) and under this wl's check runner (which no words waive: such
 * a pass runs again); consequential packages have an independent review.
 * Returns {closed, problems, table}; the table is printed either way.
 */
export function closePackage(p, ctx, pkgRef, { acceptStale, owner, cwd = process.cwd() } = {}) {
  return update(p, (L) => {
    // fingerprinted under the lock: no verify can commit between this and the decision
    const current = gitTree(cwd, { exclude: [p.dir] });
    const c2 = fresh(ctx);
    const pkg = resolvePkg(L, c2, pkgRef);
    assertOwner(L, pkg, c2);
    // existing tests changed since the work began, compared here where a pass holds no comparison,
    // or one that began elsewhere (an older wl's, from the baseline, where the package has a base)
    const edits = new Map();
    for (const r of pkg.requirements) {
      const ev = r.state === 'verified' ? satisfiedEvidence(r) : null;
      const te = ev?.how === 'tested' ? editsFor(pkg, r, ev, current.worktree) : null;
      if (te && te !== ev.test_edits) edits.set(r.id, te);
    }
    // what makes it consequential (its flag, the gate's own files it changes, a base wl can't read) and
    // whether a review covers the code as it is (WP-2/R10): the predicate the Stop uses (lib/gate.js).
    // A package closed already was judged when it closed: its table isn't judged again on today's code.
    const cstate = pkg.state === 'done' ? null : consequentialState(pkg, current);
    // the files it changed since its base (WP-5/R9); one closed already, up to the tree it closed on
    const changedOn = (tree) => changedFiles(pkg, pkg.state === 'done' && pkg.closed?.tree ? { ...tree, tree: pkg.closed.tree, head: pkg.closed.head } : tree, cstate);
    const tableOn = (tree) => reconciliation(pkg, tree, { edits, consequential: cstate, changed: changedOn(tree) });
    if (pkg.state === 'done') return noWrite({ closed: true, already: true, problems: [], table: tableOn(current) });
    if (!PKG_OPEN.includes(pkg.state)) throw new WlError(`${pkg.id} is ${pkg.state}`);
    const problems = [];
    const stale = [];
    // what the Stop gate counts as open at package level, close refuses too (lib/gate.js)
    const pp = packageProblem(pkg);
    if (pp) problems.push(`${pp.why}: ${pp.fix}; or drop it with the owner's words (wl cancel ${pkg.id} --owner "<their words>")`);
    for (const r of pkg.requirements) {
      if (!r.mandatory) continue;
      if (!REQ_FINAL.includes(r.state)) {
        const fix = r.state === 'implemented' ? ` (not verified yet: wl verify ${r.id} ${r.check ? '--run' : '--run "<check>" | --how observed|inspected'})` : '';
        const last = r.evidence.at(-1);
        const unknown = last?.how === 'tested' && last.run?.exit === 0 && last.run.unknown ? `; its last check passed but was not credited: ${last.run.unknown}` : '';
        const short = last?.how === 'tested' && !last.extra ? shortfall(last.run) : '';
        const zero = short ? `; its last check exited 0 but ${ranZero(last.run) ? 'ran zero tests' : short}` : '';
        problems.push(`${r.id} is ${r.state}${fix}${zero || unknown}`);
        continue;
      }
      // the same predicate the Stop gate uses (evidenceProblem)
      const j = judge(r, current);
      // only a pass on other code is the owner's to accept; one from another check runner runs again,
      // whatever was said about a change (WP-14/R3)
      if (j.stale === 'code') stale.push({ id: r.id, why: j.why });
      else if (j.stale === 'runner') problems.push(`${r.id}: ${j.why}${acceptStale ? ` (--accept-stale is for changed code, not another check runner: wl verify ${r.id} --run)` : `; re-run wl verify ${r.id} --run`}`);
      else if (j.why) problems.push(`${r.id}: ${j.why}`);
    }
    const rp = reviewProblem(pkg, cstate);
    if (rp) problems.push(rp.text);
    let accepted = null;
    if (stale.length) {
      if (!acceptStale) {
        for (const { id, why } of stale) problems.push(`${id}: ${why}; re-run wl verify ${id} --run`);
      } else if (!owner) {
        problems.push(`--accept-stale needs the owner's words: --owner "<their exact words>"`);
      } else {
        // words about this package, said after the evidence they accept was recorded
        confirmPending(L, ctx, { refs: [pkg.id] });
        const times = stale.map(({ id }) => [id, Date.parse(satisfiedEvidence(pkg.requirements.find((r) => r.id === id))?.at)]);
        // a time that can't be read is unknown, never 0: the words must come after the evidence (WP-15/R10)
        const untimed = times.filter(([, t]) => !Number.isFinite(t)).map(([id]) => id);
        for (const id of untimed) problems.push(`${id}: its evidence has no readable time, so wl can't tell whether the owner's words came after it; --accept-stale does not cover it: re-run wl verify ${id} --run`);
        if (!untimed.length) accepted = checkOwnerWords(L, owner, { target: { pkg, since: Math.max(...times.map(([, t]) => t)), sinceWhat: 'the stale evidence was recorded' }, op: 'accept-stale', ctx: c2 });
      }
    }
    if (problems.length) return noWrite({ closed: false, problems, table: tableOn(current) });
    // Fingerprinted again after the decision and before the close is written: an edit made while
    // close decided (HEAD unchanged, the status already read clean) changes the tree, so close
    // refuses. Documented limit: an edit in the few milliseconds after this read and before the
    // commit is not seen. The ledger lock serializes wl's writers, not edits to the checkout, so
    // wl assumes one writer per checkout while close runs.
    const again = gitTree(cwd, { exclude: [p.dir] });
    // the raw bytes too: under a byte-changing setting, an edit to line endings alone keeps the tree
    if (again.tree !== current.tree || again.head !== current.head || (again.bytes ?? null) !== (current.bytes ?? null)) {
      return noWrite({
        closed: false,
        problems: [`the checkout changed while close decided (tree ${sha(current.tree)}, then ${sha(again.tree)}${again.error ? `: ${again.error}` : ''}); finish the edit, verify again if needed, and run wl close again`],
        table: tableOn(again),
      });
    }
    if (accepted) pkgLog(pkg, c2, `accepted stale evidence on ${stale.map(({ id }) => id).join(', ')}: ${clip(acceptStale, 60)} (owner: "${clip(owner, 50)}", ${accepted.ask})`);
    pkg.state = 'done';
    pkg.closed = { at: iso(c2.now), by: ctx.session, head: current.head, tree: current.tree, worktree: current.worktree };
    const table = tableOn(current);
    pkgLog(pkg, c2, 'closed');
    glog(L, c2, `closed ${pkg.id}`);
    return { closed: true, problems: [], table };
  }, { op: 'cli close', actor: ctx.session });
}
