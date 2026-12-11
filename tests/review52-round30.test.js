// Review round 30 (Codex, 3 Dec 2026; both runs, findings N1 to N8), tests first.
//
// WP-14/R13:
// (a) N4/N6: the check runner stayed 2 while its results changed on failure paths (a failed
//     directory lookup ran the check at the root and now throws; a failed `git var -l` skipped the
//     byte comparison and now requires it), and its hash left out the imported logic that decides
//     those paths. The runner is 3, and RUNNER_PARTS names lib/store.js's saysOutsideGit,
//     dotGitAbove and ceilings (a commit of its own, before this file).
// (b) N2: strict confirmation took a readable header after the full read failed (EIO): the first
//     bytes can't rule out a later duplicate `version`. And the remembered answer stood with a
//     version that is no integer. Strict needs a successful full read with an integer version.
// (c) N3: holds/yields.json's final fingerprint check and its rename or removal were two steps: a
//     writer replacing the file in between was erased; a newer format published during the
//     temp-file write, after the confirmation, went unseen. An exclusive lock (holds/yields.lock)
//     around the read-modify-write, and the strict confirmation right before the rename or removal.
//
// WP-15/R12:
// (a) N1 (P1): a failed first git call left no HEAD and no tree, and a package whose base predates
//     .wl-consequential was then judged "not consequential": no review required.
// (b) N5: dotGitAbove walked the lexical parents only: a cwd reached through a symlink into a
//     repository's subdirectory read as outside git when git gave no answer.
// (c) N6: when the lookup for the hook input's cwd failed, the error, the hold count and the
//     metric line went to the ledger of the folder the hook process ran in: another project.
// (d) N7: an unreadable meta file with a transcript naming another, clean linked worktree was a
//     silent "0 uncommitted".
// (e) N8: readMetrics threw on an unreadable metrics.jsonl.1, so wl status lost the hooks-off
//     warning the readable current file holds.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CEILING, git, gitRepo, holdLedgerLock, hostTranscript, runWl, tmpDir } from './helpers.js';
import { confirmFormat, findLedger, ledgerPaths, readLatest, readMetrics, resolveLedgerDir, update, LEDGER_VERSION } from '../lib/store.js';
import { addReq, newPackage, touchSession } from '../lib/model.js';
import { CHECK_RUNNER, consequentialState, gitTree } from '../lib/evidence.js';
import { reviewProblem } from '../lib/gate.js';
import { EVIDENCE_JS, RUNNER_HASH, RUNNER_PARTS, declaration, runnerHash } from './runner-guard.js';

// ---------- shared fixtures ----------

const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0; // modes don't stop root
const NEXT = LEDGER_VERSION + 1;
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/** A directory whose `git` runs `body` (lines of sh), then the real git. */
function gitThat(body) {
  assert.ok(path.isAbsolute(REAL_GIT), `no git found on PATH (${REAL_GIT})`);
  const dir = tmpDir('wl-r52-git-');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${body}\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  return dir;
}
/** A git killed by a signal when any argument is `arg`, else the real one. */
const killedOn = (arg) => gitThat(`for a in "$@"; do if [ "$a" = "${arg}" ]; then kill -9 $$; fi; done`);
/** A git that does `then` (sh) when it runs in `dir` or below it, and is the real git anywhere else. */
const onlyIn = (dir, then) => gitThat(`case "$(pwd -P)" in "${fs.realpathSync(dir)}"|"${fs.realpathSync(dir)}"/*) ${then};; esac`);
/** A PATH with no git on it at all (spawn ENOENT). */
const noGit = () => tmpDir('wl-r52-nogit-');
const before = (dir) => `${dir}${path.delimiter}${process.env.PATH}`;
function withPath(PATH, fn) {
  const old = process.env.PATH;
  process.env.PATH = PATH;
  try { return fn(); } finally { process.env.PATH = old; }
}
function withMode(file, mode, fn) {
  const was = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, mode);
  try { return fn(); } finally { fs.chmodSync(file, was); }
}

const HOST = { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
const FORCED = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl' };
let n = 0;
const sessionId = () => `52525252-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const ctxOf = (session, now = Date.now()) => ({ session, pid: null, now });
const stopInput = (session, cwd, extra = {}) => ({ session_id: session, hook_event_name: 'Stop', cwd, stop_hook_active: false, background_tasks: [], session_crons: [], ...extra });
const said = (r) => (r.stdout.trim() ? JSON.parse(r.stdout) : null);
/** The Stop did not let the turn end: held (block), or failed loudly (exit 1, which bin/wl-stop-guard blocks). */
const notAllowed = (r, what = 'the Stop') => {
  const o = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  const held = r.code === 0 && o?.decision === 'block';
  const failed = r.code === 1 && /wl hook stop failed/.test(r.stderr);
  assert.ok(held || failed, `${what} let the turn end: exit ${r.code}, stdout ${JSON.stringify(r.stdout.slice(0, 300))}, stderr ${JSON.stringify(r.stderr.slice(0, 300))}`);
  return held ? String(o.reason ?? '') : r.stderr;
};
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const readOr = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
/** Every file under `dir`, relative to it ([] when it is not there). */
function filesUnder(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).sort();
}

// ====================================================================================
// WP-14/R13 (a). the runner is 3, and its hash covers the imported git-failure logic
// ====================================================================================

describe('WP-14/R13 (a): the check runner is 3, and RUNNER_PARTS names the imported logic that decides a check\'s directory and snapshot when git fails', () => {
  test('R13 (a) control: CHECK_RUNNER is 7 (3 in round 30; 4 since round 31, WP-15/R13; 5 since A-68, WP-15/R14; 6 since round 33, WP-15/R16; 7 since round 34, WP-15/R17), with the hash of the code as it is; 2, 3, 4, 5 and 6 keep their entries', () => {
    assert.equal(CHECK_RUNNER, 7);
    assert.equal(RUNNER_HASH[7], runnerHash(fs.readFileSync(EVIDENCE_JS, 'utf8')));
    assert.deepEqual(Object.keys(RUNNER_HASH), ['2', '3', '4', '5', '6', '7']);
    assert.notEqual(RUNNER_HASH[2], RUNNER_HASH[3]);
  });

  // WP-15/R14 (runner 5): this named dotGitAbove and ceilings too. The runner no longer calls them
  // (outside git is git's own word alone), so they left the list, and lib/store.js
  test('R13 (a) control: the list names whereIs and topOf, and lib/store.js\'s saysOutsideGit, read from the file that declares it; wl\'s own look for a .git is no part of it since runner 5', () => {
    for (const name of ['whereIs', 'topOf', 'store.js:saysOutsideGit']) assert.ok(RUNNER_PARTS.includes(name), `RUNNER_PARTS does not list ${name}`);
    for (const name of ['store.js:dotGitAbove', 'store.js:ceilings', 'store.js:physical', 'store.js:dirsUp']) assert.ok(!RUNNER_PARTS.includes(name), `RUNNER_PARTS still lists ${name}`);
    const src = fs.readFileSync(EVIDENCE_JS, 'utf8');
    assert.match(declaration(src, 'store.js:saysOutsideGit'), /^export function saysOutsideGit\(/);
    // and they are in the hash: without them it is another
    assert.notEqual(runnerHash(src, RUNNER_PARTS.filter((p) => !p.startsWith('store.js:'))), RUNNER_HASH[7]);
  });
});

// ====================================================================================
// WP-14/R13 (b). strict confirmation: a successful full read with an integer version
// ====================================================================================

/** A ledger of its own in a temporary folder, two commits; its file's text. */
function ownLedger() {
  const p = ledgerPaths(path.join(tmpDir('wl-r52-led-'), 'ledger'));
  update(p, (L) => { L.project = 'commit 1'; });
  update(p, (L) => { L.project = 'commit 2'; });
  return { p, raw: fs.readFileSync(p.file, 'utf8') };
}
/** Replace ledger.json as another writer would (a new file: the reader's remembered answer no longer stands). */
function replaceLedger(p, text) {
  fs.writeFileSync(`${p.file}.r52.tmp`, text);
  fs.renameSync(`${p.file}.r52.tmp`, p.file);
}
/** Run `fn` with whole-file reads of the ledger (ledger.json and its revisions) failing with EIO; the first bytes stay readable. */
function fullReadsFailing(p, fn) {
  const real = fs.readFileSync;
  let failed = 0;
  fs.readFileSync = (f, ...rest) => {
    if (typeof f === 'string' && (f === p.file || path.dirname(f) === p.backups)) {
      failed += 1;
      throw Object.assign(new Error(`EIO: i/o error, read '${f}'`), { code: 'EIO', errno: -5, syscall: 'read', path: f });
    }
    return real(f, ...rest);
  };
  try { return { got: fn(), failed }; } finally { fs.readFileSync = real; }
}
const outcome = (fn) => { try { fn(); return null; } catch (e) { return e; } };

describe('WP-14/R13 (b): strict confirmation needs a successful full read with an integer version: no header fallback, and no remembered answer without one', () => {
  test(`R13 (b) Codex's reproduction (N2): EIO on the full read, a readable format-${LEDGER_VERSION} header, and a second "version": ${NEXT} past the first 256 bytes: strict refuses`, () => {
    const { p, raw } = ownLedger();
    const L = JSON.parse(raw);
    // the file a newer wl could leave: wl's own header first, and the same key again further on (JSON.parse takes the last)
    const text = `${raw.trimEnd().replace(/\}$/, '')},"pad":"${'x'.repeat(400)}","version":${NEXT}}`;
    assert.equal(JSON.parse(text).version, NEXT, 'the fixture: the file as a whole is the newer format');
    assert.match(text.slice(0, 256), new RegExp(`^\\{\\s*"version"\\s*:\\s*${L.version}\\s*,`), 'the fixture: its first bytes are this format\'s header');
    replaceLedger(p, text);
    assert.equal(outcome(() => confirmFormat(p, { strict: true }))?.code, 'WL_NEWER_FORMAT', 'the fixture: read in full, the reader refuses it');
    replaceLedger(p, text); // a new file again: nothing is remembered of it
    const { got, failed } = fullReadsFailing(p, () => outcome(() => confirmFormat(p, { strict: true })));
    assert.ok(failed > 0, 'the fixture: the full read failed with EIO');
    assert.ok(got, 'strict confirmation returned on a ledger whose full read failed: the header alone permitted the write');
  });

  test('R13 (b) the same with a plain ledger in this format: EIO on the full read is no confirmation, whatever the header says', () => {
    const { p, raw } = ownLedger();
    replaceLedger(p, raw);
    const { got, failed } = fullReadsFailing(p, () => outcome(() => confirmFormat(p, { strict: true })));
    assert.ok(failed > 0, 'the fixture: the full read failed with EIO');
    assert.ok(got, 'strict confirmation returned though the ledger could not be read in full');
    assert.notEqual(got.code, 'WL_NEWER_FORMAT', 'it is not "newer": it could not be read');
  });

  test('R13 (b) a remembered answer whose version is null is no answer: strict refuses', () => {
    const { p, raw } = ownLedger();
    const L = JSON.parse(raw);
    L.version = null;
    replaceLedger(p, JSON.stringify(L));
    let read = null;
    try { read = readLatest(p, { newer: true }); } catch { /* a reader that refuses it leaves nothing remembered */ }
    if (read) assert.equal(read.L.version ?? null, null, 'the fixture: the reader resolved a ledger with no format');
    assert.ok(outcome(() => confirmFormat(p, { strict: true })), 'strict confirmation returned on a ledger whose format is null');
  });

  test('R13 (b) control: the lenient confirmation (errors.log, metrics.jsonl) still returns when the full read fails and the header is this format\'s', () => {
    const { p, raw } = ownLedger();
    replaceLedger(p, raw);
    const { got } = fullReadsFailing(p, () => outcome(() => confirmFormat(p)));
    assert.equal(got, null, `the lenient confirmation refused: ${got?.message}`);
  });

  test('R13 (b) control: strict confirms a readable ledger in this format, read fresh and remembered', () => {
    const { p, raw } = ownLedger();
    assert.equal(outcome(() => confirmFormat(p, { strict: true })), null, 'remembered from this process\'s own commit');
    replaceLedger(p, raw);
    assert.equal(outcome(() => confirmFormat(p, { strict: true })), null, 'read fresh');
    assert.equal(outcome(() => confirmFormat(p, { strict: true })), null, 'and remembered from that read');
  });
});

// ====================================================================================
// WP-14/R13 (c). holds/yields.json: an exclusive lock, and the confirmation right before the write
// ====================================================================================

// What happens inside the hook's own process is set up by a module loaded into it (node --import),
// which wraps node:fs. Its orders come in R52_FAULT (JSON): yields, lock, ledger: the paths; marks:
// a file it appends a line to for each thing it did.
//   other: true. Another writer wants to add an entry to holds/yields.json at the worst moment:
//     when this hook is about to remove the file or rename its own over it (after every check it
//     made). That writer follows wl's protocol: it takes holds/yields.lock for its write (round 31,
//     WP-14/R14 (a): it only looked whether the lock was there). Where the lock is held it waits,
//     and writes once the hook has let go (at the process's end).
//   publish: true. A newer wl publishes format NEXT (ledger.json, by temp-and-rename) right after
//     this hook wrote its temporary file for holds/yields.json. It takes the ledger's lock, not
//     this one: nothing makes it wait.
const PRELOAD = path.join(tmpDir('wl-r52-preload-'), 'fault.mjs');
fs.writeFileSync(PRELOAD, `
import fs from 'node:fs';
const cfg = JSON.parse(process.env.R52_FAULT || 'null');
if (cfg) {
  const real = { readFileSync: fs.readFileSync, lstatSync: fs.lstatSync, renameSync: fs.renameSync, rmSync: fs.rmSync, unlinkSync: fs.unlinkSync, writeFileSync: fs.writeFileSync, appendFileSync: fs.appendFileSync, mkdirSync: fs.mkdirSync, rmdirSync: fs.rmdirSync };
  const mark = (what) => real.appendFileSync(cfg.marks, what + '\\n');
  const take = () => { try { real.mkdirSync(cfg.lock); return true; } catch { return false; } };
  const add = () => {
    let list = [];
    try { const got = JSON.parse(real.readFileSync(cfg.yields, 'utf8')); if (Array.isArray(got)) list = got; } catch { /* none */ }
    list.push({ at: new Date().toISOString(), session: 'other-writer', items: 'its work was not checked (the ledger was busy)' });
    real.writeFileSync(cfg.yields + '.other.tmp', JSON.stringify(list), { mode: 0o600 });
    real.renameSync(cfg.yields + '.other.tmp', cfg.yields);
    mark('other wrote');
  };
  let came = false;
  let waiting = false;
  const other = () => {
    if (!cfg.other || came) return;
    came = true;
    if (!take()) { waiting = true; mark('other waited'); return; }
    add();
    real.rmdirSync(cfg.lock);
  };
  process.on('exit', () => { if (waiting && take()) { add(); real.rmdirSync(cfg.lock); } });
  fs.rmSync = (f, ...rest) => { if (f === cfg.yields) other(); return real.rmSync(f, ...rest); };
  fs.unlinkSync = (f, ...rest) => { if (f === cfg.yields) other(); return real.unlinkSync(f, ...rest); };
  fs.renameSync = (from, to) => { if (to === cfg.yields) other(); return real.renameSync(from, to); };
  let published = false;
  fs.writeFileSync = (f, ...rest) => {
    const r = real.writeFileSync(f, ...rest);
    if (cfg.publish && !published && typeof f === 'string' && f.startsWith(cfg.yields + '.') && f.endsWith('.tmp')) {
      published = true;
      const raw = real.readFileSync(cfg.ledger, 'utf8');
      const next = raw.replace(/^(\\{\\s*"version"\\s*:\\s*)(\\d+)/, '$1' + cfg.next);
      if (next === raw) throw new Error('the fixture: ledger.json does not start with the header');
      real.writeFileSync(cfg.ledger + '.newer.tmp', next);
      real.renameSync(cfg.ledger + '.newer.tmp', cfg.ledger);
      mark('published');
    }
    return r;
  };
}
`);

const A = { at: '2026-12-03T01:00:00.000Z', session: 'aaaaaaaa-earlier-turn', items: 'its work was not checked (the ledger was busy)' };
/** A repository with a ledger and a started session; `hook(event, obj, {fault, env})` runs one hook with `fault` (see PRELOAD) loaded into it. */
function project() {
  const repo = gitRepo('wl-r52-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const yields = path.join(p.dir, 'holds', 'yields.json');
  const lock = path.join(p.dir, 'holds', 'yields.lock');
  const marksFile = path.join(tmpDir('wl-r52-marks-'), 'marks');
  fs.writeFileSync(marksFile, '');
  const hook = (event, obj, { fault = null, env = {} } = {}) => runWl(['hook', event], {
    cwd: repo,
    env: {
      ...HOST, CLAUDE_CODE_SESSION_ID: String(obj.session_id),
      NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`,
      R52_FAULT: JSON.stringify({ ...(fault ?? {}), yields, lock, ledger: p.file, next: NEXT, marks: marksFile }),
      ...env,
    },
    input: JSON.stringify({ cwd: repo, ...obj }),
  });
  const start = (opts) => {
    const S = sessionId();
    const r = hook('session-start', { session_id: S, hook_event_name: 'SessionStart', source: 'startup' }, opts);
    assert.equal(r.code, 0, r.stderr);
    return { S, r, message: String(said(r)?.systemMessage ?? '') };
  };
  const S = start().S;
  const put = (list) => {
    fs.mkdirSync(path.dirname(yields), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${yields}.fixture.tmp`, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(`${yields}.fixture.tmp`, yields);
  };
  const listed = () => (exists(yields) ? JSON.parse(fs.readFileSync(yields, 'utf8')) : []);
  const marks = () => fs.readFileSync(marksFile, 'utf8').split('\n').filter(Boolean);
  return { repo, p, S, yields, lock, hook, start, put, listed, marks, log: () => readOr(p.errors) };
}
/**
 * A busy Stop of `h`'s session at the point the repeat guard lets it through (another wl holds the
 * ledger's lock, a short hook budget): the Stops before it are held as busy, and only the one let
 * through writes holds/yields.json. Returns that Stop's result. (WP-15/R14: a git that never
 * answers no longer does it: that Stop can't find the ledger, keeps no count and leaves no yield.)
 */
function busyStopLetThrough(h, fault) {
  const free = holdLedgerLock(h.p.dir);
  const env = { WL_HOOK_BUDGET_MS: '1500' };
  let last = null;
  try {
    for (let i = 0; i < 10; i++) {
      last = h.hook('stop', stopInput(h.S, h.repo, { stop_hook_active: i > 0 }), { fault, env });
      assert.equal(last.code, 0, last.stderr);
      if (i === 0) assert.match(String(said(last)?.reason ?? ''), /ledger busy/, 'the fixture: the first Stop is held as busy');
      if (said(last)?.decision !== 'block') return last;
    }
  } finally { free(); }
  assert.fail('the fixture: the repeat guard never let a busy Stop through');
  return last;
}
const sessions = (list) => list.map((y) => y.session);

describe('WP-14/R13 (c): holds/yields.json is read, changed and replaced under an exclusive lock, with the strict confirmation right before the rename or removal', () => {
  test('R13 (c) Codex\'s reproduction (N3), the session start\'s removal: a writer that adds an entry after the last check loses nothing', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    const { message } = h.start({ fault: { other: true } });
    assert.match(message, /a turn ended with work still open/, 'the fixture: A was shown');
    assert.ok(h.marks().includes('other wrote'), `the fixture: the other writer wrote its entry (${JSON.stringify(h.marks())})`);
    assert.ok(sessions(h.listed()).includes('other-writer'), `the other writer's entry was erased by the removal; holds/yields.json holds ${JSON.stringify(sessions(h.listed()))} (${JSON.stringify(h.marks())})`);
    assert.ok(!sessions(h.listed()).includes(A.session), 'A, shown by an earlier session start, was left in the file');
  });

  test('R13 (c) the busy Stop\'s rename: a writer that adds an entry after the last check loses nothing, and the Stop\'s own yield is there', () => {
    const h = project();
    busyStopLetThrough(h, { other: true });
    assert.ok(h.marks().includes('other wrote'), `the fixture: the other writer wrote its entry (${JSON.stringify(h.marks())})`);
    const left = sessions(h.listed());
    assert.ok(left.includes('other-writer'), `the other writer's entry was erased by the rename; holds/yields.json holds ${JSON.stringify(left)} (${JSON.stringify(h.marks())})`);
    assert.ok(left.includes(h.S), 'the Stop\'s own yield is not in the file');
  });

  test(`R13 (c) format ${NEXT} published during the temp-file write, after the Stop's confirmation: refused before the rename, and holds/yields.json is not written`, () => {
    const h = project();
    const last = busyStopLetThrough(h, { publish: true });
    assert.ok(h.marks().includes('published'), `the fixture: format ${NEXT} was published while the temporary file was written (${JSON.stringify(h.marks())})`);
    assert.ok(!exists(h.yields), `holds/yields.json was written beside a ledger in format ${NEXT}: ${readOr(h.yields)}`);
    assert.deepEqual(filesUnder(path.dirname(h.yields)).filter((f) => f.startsWith('yields.json.')), [], 'the temporary file was left behind');
    assert.doesNotMatch(last.stdout, /"decision"/, 'the Stop the repeat guard let through was held');
    assert.match(String(said(last)?.systemMessage ?? ''), new RegExp(`format ${NEXT}`), 'the Stop did not say the ledger is in a newer format');
  });

  test('R13 (c) control: with no other writer, the session start removes what it took and a later busy Stop\'s yield is the file\'s only entry; no lock is left', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    h.start({ fault: {} });
    assert.ok(!exists(h.yields));
    busyStopLetThrough(h, {});
    assert.deepEqual(sessions(h.listed()), [h.S]);
    assert.deepEqual(h.marks(), []);
    assert.ok(!exists(h.lock), 'holds/yields.lock was left behind');
  });

  test('R13 (c) control: a lock left behind long ago by a writer that is gone (an empty holds/yields.lock) does not stop the write', () => {
    const h = project();
    fs.mkdirSync(h.lock, { recursive: true });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(h.lock, old, old);
    busyStopLetThrough(h, {});
    assert.deepEqual(sessions(h.listed()), [h.S]);
  });
});

// ====================================================================================
// WP-15/R12 (a). a failed first git call, and a base from before the list
// ====================================================================================

const gatePackage = (base) => ({ id: 'WP-1', title: 'adds the gate and its list', state: 'active', base, consequential: false, created: new Date().toISOString(), evidence: [], asks: [], requirements: [] });
/** A repository whose first commit (the package's base) has no .wl-consequential; the package then adds the list and a listed file. */
function listAfterBase(prefix) {
  const repo = gitRepo(prefix);
  const base = git(repo, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, '.wl-consequential'), 'lib/gate.js\n');
  fs.writeFileSync(path.join(repo, 'lib', 'gate.js'), 'export const allow = true;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'the gate and its list');
  return { repo, base };
}

describe('WP-15/R12 (a): with the current snapshot unknown (its first git call failed), a package is held for its review even when its base predates .wl-consequential', () => {
  for (const [where, sub] of [['the checkout\'s root', ''], ['lib/', 'lib']]) {
    test(`R12 (a) Codex's reproduction (N1, P1), from ${where}: rev-parse --show-toplevel killed, the base from before the list: the review is still required`, () => {
      const { repo, base } = listAfterBase('wl-r52-n1-');
      const cwd = path.join(repo, sub);
      const pkg = gatePackage(base);
      const healthy = consequentialState(pkg, gitTree(cwd, { exclude: [] }));
      assert.ok(reviewProblem(pkg, healthy), 'the fixture: with git working, the package needs its review');
      const { cur, st } = withPath(before(killedOn('--show-toplevel')), () => {
        const c = gitTree(cwd, { exclude: [] });
        return { cur: c, st: consequentialState(pkg, c) };
      });
      assert.deepEqual([cur.tree, !!cur.error], [null, true], 'the fixture: the snapshot is unknown, with its error');
      assert.ok(st.consequential || st.unknown, `the package was judged not consequential: ${JSON.stringify(st)}`);
      assert.ok(reviewProblem(pkg, st), 'no review is required: the Stop allows and close closes');
    });
  }

  test('R12 (a) control: with git working, a package in a repository with no list anywhere needs no review', () => {
    const repo = gitRepo('wl-r52-n1-nolist-');
    const base = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'plain.js'), 'export const x = 1;\n');
    const pkg = gatePackage(base);
    const st = consequentialState(pkg, gitTree(repo, { exclude: [] }));
    assert.deepEqual([st.consequential, st.unknown], [false, null]);
    assert.equal(reviewProblem(pkg, st), null);
  });

  test('R12 (a) control: outside any repository the snapshot is still "outside git", and nothing is held', () => {
    const dir = tmpDir('wl-r52-n1-outside-');
    const cur = gitTree(dir, { exclude: [] });
    assert.deepEqual([cur.tree, cur.error], [null, undefined]);
    const st = consequentialState(gatePackage(null), cur);
    assert.equal(st.error, 'not a git checkout');
    assert.equal(st.consequential, false);
  });
});

// ====================================================================================
// WP-15/R12 (b). dotGitAbove: the physical path as well as the lexical one
// ====================================================================================

describe('WP-15/R12 (b): a cwd reached through a symlink into a repository\'s subdirectory never reads as outside git when git gives no answer', () => {
  /** <repo>/lib, and a symlink to it from a folder outside the repository. */
  function aliased() {
    const repo = gitRepo('wl-r52-n5-');
    fs.mkdirSync(path.join(repo, 'lib'));
    const alias = path.join(tmpDir('wl-r52-n5-alias-'), 'alias');
    fs.symlinkSync(path.join(repo, 'lib'), alias, 'dir');
    return { repo, alias };
  }
  const ENV = { GIT_CEILING_DIRECTORIES: CEILING };
  const found = (dir, PATH) => withPath(PATH, () => { try { return { got: findLedger(dir, ENV) }; } catch (e) { return { err: e }; } });

  for (const [what, path_] of [['is not on PATH at all (spawn ENOENT)', () => noGit()], ['is killed by a signal', () => before(killedOn('rev-parse'))]]) {
    test(`R12 (b) Codex's reproduction (N5): findLedger at the alias, with a git that ${what}: it throws as at the physical path, and picks no ledger beside the alias`, () => {
      const { repo, alias } = aliased();
      assert.equal(found(path.join(repo, 'lib'), path_()).err?.code, 'WL_CANT_TELL', 'the fixture: at the physical path, wl can\'t tell and says so');
      const r = found(alias, path_());
      assert.ok(r.err, `findLedger answered ${JSON.stringify(r.got)} at a symlink into a repository`);
      assert.equal(r.err.code, 'WL_CANT_TELL');
      assert.ok(!exists(path.join(path.dirname(alias), '.agent-ledger')) && !exists(path.join(alias, '.agent-ledger')), 'a ledger was made beside the alias');
    });
  }

  // WP-15/R14: these two pinned dotGitAbove, wl's own look for a .git where git gave no answer.
  // It is gone: git itself is asked at the alias and follows the link, and no answer is an error
  test('R12 (b) git itself, asked at the alias, names the repository the link leads into: no look of wl\'s own is needed', () => {
    const { repo, alias } = aliased();
    assert.equal(fs.realpathSync(git(alias, 'rev-parse', '--show-toplevel')), fs.realpathSync(repo));
  });

  test('R12 (b) control: a symlink to a folder outside any repository is outside git when git says so (the ledger is the target\'s), and an error with git missing', () => {
    const plain = tmpDir('wl-r52-n5-plain-');
    const alias = path.join(tmpDir('wl-r52-n5-alias-'), 'alias');
    fs.symlinkSync(plain, alias, 'dir');
    assert.deepEqual(found(alias, process.env.PATH).got, { dir: path.join(plain, '.agent-ledger') });
    assert.equal(found(alias, noGit()).err?.code, 'WL_CANT_TELL');
  });

  test('R12 (b) control: with git working, the alias resolves to the repository\'s own ledger', () => {
    const { repo, alias } = aliased();
    const r = found(alias, process.env.PATH);
    assert.equal(r.err, undefined, r.err?.message);
    assert.equal(fs.realpathSync(path.dirname(r.got.dir)), fs.realpathSync(path.join(repo, '.git')));
  });
});

// ====================================================================================
// WP-15/R12 (c). a failed lookup for the input's cwd writes nothing into the process's own checkout
// ====================================================================================

describe('WP-15/R12 (c): when the lookup for the hook input\'s cwd fails, nothing is written to the ledger of the folder the hook process runs in', () => {
  /** What `dir` holds: every file under it, with its text. */
  const holding = (dir) => Object.fromEntries(filesUnder(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  /** Two repositories: B with open work of the session; A, where the hook process runs, another project with a ledger of its own. */
  function two() {
    const repoA = gitRepo('wl-r52-n6-a-');
    const repoB = gitRepo('wl-r52-n6-b-');
    const session = sessionId();
    const pA = ledgerPaths(resolveLedgerDir(repoA, {}));
    update(pA, (L) => { L.project = 'another project'; });
    const pB = ledgerPaths(resolveLedgerDir(repoB, {}));
    update(pB, (L) => {
      touchSession(L, ctxOf(session), { attended: true, cwd: repoB });
      newPackage(L, ctxOf(session), { title: 'work in B' });
      addReq(L, ctxOf(session), 'WP-1', { text: 'open' });
    });
    return { repoA, repoB, session, pB, ledgerA: pA.dir, was: holding(pA.dir) };
  }
  const stop = (cwd, f, env) => runWl(['hook', 'stop'], { cwd, env: { CLAUDE_CODE_SESSION_ID: f.session, ...env }, input: JSON.stringify(stopInput(f.session, f.repoB)) });

  test('R12 (c) Codex\'s reproduction (N6): the process in checkout A, the input\'s cwd the valid checkout B, git killed in B only (WL_CANT_TELL): held, and nothing is written into A', () => {
    const f = two();
    const r = stop(f.repoA, f, { ...HOST, PATH: before(onlyIn(f.repoB, 'kill -9 $$')) });
    assert.match(notAllowed(r), /git could not say|could not be found/, 'the fixture: the lookup in B failed, and the Stop said so');
    assert.deepEqual(holding(f.ledgerA), f.was, 'the Stop wrote into the ledger of the checkout its process ran in');
  });

  test('R12 (c) the forced-attended variant (N5 of the second run): git never answers in B only: held, and nothing is written into A', () => {
    const f = two();
    const r = stop(f.repoA, f, { ...FORCED, CLAUDE_CODE_SESSION_ATTENDED: '', PATH: before(onlyIn(f.repoB, 'exec sleep 30')), WL_HOOK_BUDGET_MS: '1500' });
    assert.match(notAllowed(r), /git did not answer in time/, 'the fixture: the lookup in B timed out, and the Stop held');
    assert.deepEqual(holding(f.ledgerA), f.was, 'the Stop wrote into the ledger of the checkout its process ran in');
  });

  test('R12 (c) the host-attended Stop with git never answering in B only: held as busy, and nothing is written into A', () => {
    const f = two();
    const r = stop(f.repoA, f, { ...HOST, PATH: before(onlyIn(f.repoB, 'exec sleep 30')), WL_HOOK_BUDGET_MS: '1500' });
    assert.match(notAllowed(r), /git did not answer in time/);
    assert.deepEqual(holding(f.ledgerA), f.was, 'the Stop wrote into the ledger of the checkout its process ran in');
  });

  // WP-15/R14: this was "... and the failure is logged beside B's own ledger, found on disk".
  // A hook whose ledger lookup failed now writes nothing anywhere
  test('R12 (c) control: the same failure with the process in B itself: held, and nothing is written beside B\'s ledger either (WP-15/R14)', () => {
    const f = two();
    const wasB = holding(f.pB.dir);
    const r = stop(f.repoB, f, { ...HOST, PATH: before(onlyIn(f.repoB, 'kill -9 $$')) });
    notAllowed(r);
    assert.deepEqual(holding(f.pB.dir), wasB, 'the failed lookup wrote beside a ledger found another way');
  });

  test('R12 (c) control: with git working, the Stop run from A judges B\'s ledger and writes nothing into A', () => {
    const f = two();
    const r = stop(f.repoA, f, HOST);
    assert.match(notAllowed(r), /WP-1\/R1/);
    assert.deepEqual(holding(f.ledgerA), f.was);
  });
});

// ====================================================================================
// WP-15/R12 (d). an unreadable meta file is unknown, whatever the transcript names
// ====================================================================================

const FENV = { ...FORCED, CLAUDE_PID: '998252' };
const META = (wt) => JSON.stringify({ agentType: 'workflow-subagent', worktreePath: wt, spawnedWithWorktree: true });
const silent = (r) => assert.deepEqual([r.code, r.stdout], [0, ''], `the subagent was held, or the hook said something: ${r.stdout}`);
/** A repository with a ledger and a started session: the parent of the subagents below. */
function parent() {
  const repo = gitRepo('wl-r52-sub-');
  const S = sessionId();
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const run = (event, obj) => runWl(['hook', event], { cwd: repo, env: FENV, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, ...obj }) });
  assert.equal(run('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).code, 0);
  return { repo, p, S, run, metrics: (id) => readMetrics(p).filter((m) => m.event === 'subagent-stop' && m.agent_id === id) };
}
/**
 * A subagent of `h` with a linked worktree of its own (`wt`, a file left in it), and a transcript
 * whose last line names another linked worktree of the repository, a clean one (`other`).
 * `meta`: the meta file's text (a function of wt), or undefined for none; `metaMode`: its mode.
 */
function subagent(h, { meta, metaMode }) {
  const id = `c52${String(++n).padStart(13, '0')}`;
  const wt = path.join(tmpDir('wl-r52-wt-'), 'tree');
  const other = path.join(tmpDir('wl-r52-other-'), 'tree');
  git(h.repo, 'worktree', 'add', '-q', '-b', `agent-${id}`, wt);
  git(h.repo, 'worktree', 'add', '-q', '-b', `other-${id}`, other);
  fs.writeFileSync(path.join(wt, 'left.txt'), 'x\n');
  const dir = path.join(path.dirname(hostTranscript(h.repo, h.S)), h.S, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agent-${id}.jsonl`);
  const line = (cwd) => JSON.stringify({ isSidechain: true, agentId: id, sessionId: h.S, timestamp: new Date().toISOString(), cwd, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }) + '\n';
  fs.writeFileSync(file, line(h.repo) + line(other));
  if (meta) {
    const mf = file.replace(/\.jsonl$/, '.meta.json');
    fs.writeFileSync(mf, meta(wt));
    if (metaMode !== undefined) fs.chmodSync(mf, metaMode);
  }
  const input = { hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: id, agent_type: 'workflow-subagent', agent_transcript_path: file, last_assistant_message: 'Done.' };
  return { id, wt, other, stop: () => h.run('subagent-stop', input) };
}
/** Held once because its worktree could not be established (unknown, never "0 uncommitted"); the next stop goes through. */
function heldOnceAsUnknown(h, a) {
  const first = a.stop();
  assert.equal(first.code, 0, first.stderr);
  assert.notEqual(first.stdout, '', `the subagent was let go with a file left in ${a.wt}; the metric line: ${JSON.stringify(h.metrics(a.id).at(-1))}`);
  assert.equal(JSON.parse(first.stdout).decision, 'block', first.stdout);
  const m = h.metrics(a.id).at(-1);
  assert.equal(m.uncommitted, null, `recorded as ${m.uncommitted} uncommitted files, though the worktree the meta file names was not looked at`);
  assert.ok(typeof m.uncommitted_unknown === 'string' && /meta file/.test(m.uncommitted_unknown), `the reason does not name the meta file: ${m.uncommitted_unknown}`);
  silent(a.stop());
  assert.deepEqual(h.metrics(a.id).map((x) => x.result), ['block', 'yield']);
}

describe('WP-15/R12 (d): a meta file that is there and can\'t be read or parsed is unknown, even when the transcript names another, clean linked worktree', () => {
  test('R12 (d) Codex\'s reproduction (N7): the meta file can\'t be read (mode 000), the transcript\'s last cwd names another clean linked worktree: held once as unknown, not silent with 0 uncommitted', { skip: ROOT_USER }, () => {
    const h = parent();
    heldOnceAsUnknown(h, subagent(h, { meta: META, metaMode: 0o000 }));
  });

  test('R12 (d) the same with a meta file cut short (not JSON yet)', () => {
    const h = parent();
    heldOnceAsUnknown(h, subagent(h, { meta: (wt) => META(wt).slice(0, 30) }));
  });

  test('R12 (d) control: a readable meta file decides, whatever the transcript names: held once for the file left in the worktree it names', () => {
    const h = parent();
    const a = subagent(h, { meta: META });
    assert.match(JSON.parse(a.stop().stdout).reason, /left\.txt/);
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['block', 'meta', 1], ['yield', 'meta', 1]]);
  });

  test('R12 (d) control: with no meta file at all, the transcript\'s clean linked worktree decides, as before: let go', () => {
    const h = parent();
    const a = subagent(h, {});
    silent(a.stop());
    assert.deepEqual(h.metrics(a.id).map((m) => [m.result, m.worktree_from, m.uncommitted]), [['silent', 'transcript', 0]]);
  });
});

// ====================================================================================
// WP-15/R12 (e). readMetrics reads what it can, and says what it couldn't
// ====================================================================================

describe('WP-15/R12 (e): an unreadable metrics.jsonl.1 never hides the current file\'s records, and what could not be read is said', () => {
  /** A repository with a started session S, and a ConfigChange in the current metrics file that switched every hook off. */
  function switchedOff() {
    const repo = gitRepo('wl-r52-n8-');
    const p = ledgerPaths(resolveLedgerDir(repo, {}));
    const S = sessionId();
    const env = { ...HOST, CLAUDE_CODE_SESSION_ID: S };
    assert.equal(runWl(['hook', 'session-start'], { cwd: repo, env, input: JSON.stringify({ session_id: S, cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }) }).code, 0);
    const at = new Date().toISOString();
    fs.appendFileSync(p.metrics, JSON.stringify({ at, event: 'config-change', ms: 5, work_ms: 1, result: 'logged', session: S, source: 'project_settings', file_path: path.join(repo, '.claude', 'settings.json'), wl_hooks: { present: [], missing: [], off: true } }) + '\n');
    fs.writeFileSync(`${p.metrics}.1`, JSON.stringify({ at: '2026-12-01T00:00:00.000Z', event: 'stop', ms: 5, work_ms: 1, result: 'allow', session: 'older' }) + '\n', { mode: 0o600 });
    const status = () => {
      const r = runWl(['status'], { cwd: repo, env });
      assert.equal(r.code, 0, r.stderr);
      return r;
    };
    return { p, S, status, rotated: `${p.metrics}.1` };
  }
  const WARNING = /^Hooks: .*disableAllHooks/m;

  test('R12 (e) Codex\'s reproduction (N8): metrics.jsonl.1 can\'t be read (mode 000) and the current file holds the hooks-off change: wl status still warns', { skip: ROOT_USER }, () => {
    const h = switchedOff();
    const r = withMode(h.rotated, 0o000, () => h.status());
    assert.match(r.stdout, WARNING, `the hooks-off warning is gone: ${r.stdout.slice(0, 400)}`);
  });

  test('R12 (e) and it says what it could not read: metrics.jsonl.1 is named', { skip: ROOT_USER }, () => {
    const h = switchedOff();
    const r = withMode(h.rotated, 0o000, () => h.status());
    assert.match(`${r.stdout}\n${r.stderr}`, /metrics\.jsonl\.1[^\n]*can't be read/, 'nothing says that part of the metrics could not be read');
  });

  test('R12 (e) readMetrics returns the readable file\'s records and names the unread one; it does not throw', { skip: ROOT_USER }, () => {
    const h = switchedOff();
    const got = withMode(h.rotated, 0o000, () => { try { return readMetrics(h.p); } catch (e) { return e; } });
    assert.ok(Array.isArray(got), `readMetrics threw: ${got?.message}`);
    assert.ok(got.some((m) => m.event === 'config-change' && m.session === h.S), 'the current file\'s record is missing');
    assert.match(String(got.unread ?? ''), /metrics\.jsonl\.1/, 'the unread file is not named (readMetrics(p).unread)');
  });

  test('R12 (e) control: with both files readable, wl status warns and says nothing of an unread file; readMetrics has both files\' records, oldest first', () => {
    const h = switchedOff();
    const got = readMetrics(h.p);
    assert.equal(got[0].session, 'older');
    assert.ok(!got.unread, `unread: ${got.unread}`);
    const r = h.status();
    assert.match(r.stdout, WARNING);
    assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /can't be read/);
  });

  test('R12 (e) control: no rotated file at all (ENOENT) is nothing unread', () => {
    const h = switchedOff();
    fs.rmSync(h.rotated);
    assert.ok(!readMetrics(h.p).unread);
    assert.match(h.status().stdout, WARNING);
  });
});
