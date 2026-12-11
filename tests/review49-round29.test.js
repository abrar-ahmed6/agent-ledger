// Review round 29 (Codex, 3 Dec 2026): three findings on the gate's writes beside the ledger, tests first.
//
// WP-14/R12:
// (a) lib/store.js confirmFormat: the remembered answer stood when backups/ could not be listed
//     (revNumbers answered [] for any error), so a newer-format revision N+1, readable by its path,
//     went unseen by the confirmation while a fresh read refuses it. The answer stands only after
//     a listing that succeeded; on any other error the ledger is read in full.
// (b) holds/yields.json is ledger data (the next session start reads it into the ledger), but a
//     confirmation that failed with an error other than "newer format" (EIO) still let it be
//     written: by the busy Stop's noteHeldYield, and by the session start's removal. Any
//     confirmation error means no write there. (errors.log and metrics.jsonl keep their leniency.)
// (c) a lost update: the session start, and the Stop, read holds/yields.json, confirm the format,
//     and then write what they computed from that read: an entry another Stop added in between is
//     erased. The file is replaced only while it is still the one read; else read again, a few
//     times, then no write (logged).
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { gitRepo, holdLedgerLock, runWl, tmpDir } from './helpers.js';
import { confirmFormat, ledgerPaths, readLatest, readLedger, resolveLedgerDir, revPath, update, LEDGER_VERSION } from '../lib/store.js';

const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0; // modes don't stop root
const NEXT = LEDGER_VERSION + 1;
const HEADER = /^(\{\s*"version"\s*:\s*)(\d+)(\s*,\s*"rev"\s*:\s*)(\d+)/;
const headOf = (file) => { const L = JSON.parse(fs.readFileSync(file, 'utf8')); return { version: L.version, rev: L.rev }; };
/** A ledger file's text with another format and revision in its header: what a wl one format ahead would publish. */
const stamped = (raw, version, rev) => {
  assert.match(raw, HEADER, 'the fixture: the file starts with wl\'s header');
  return raw.replace(HEADER, `$1${version}$3${rev}`);
};
const isNewer = (e) => e?.code === 'WL_NEWER_FORMAT';
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };

// ====================================================================================
// WP-14/R12 (a). the remembered answer stands only after a listing that succeeded
// ====================================================================================

/** A ledger of its own in a temporary folder, with two commits by this process: the reader's answer is remembered at its newest revision. */
function remembered() {
  const p = ledgerPaths(path.join(tmpDir('wl-r49-led-'), 'ledger'));
  update(p, (L) => { L.project = 'commit 1'; });
  update(p, (L) => { L.project = 'commit 2'; });
  confirmFormat(p);
  return { p, ...headOf(p.file), raw: fs.readFileSync(p.file, 'utf8') };
}
/** Run `fn` counting this process's whole-file reads of the ledger (ledger.json and the revision files). */
function countingFullReads(p, fn) {
  const real = fs.readFileSync;
  const reads = [];
  fs.readFileSync = (f, ...rest) => {
    const got = real(f, ...rest);
    if (typeof f === 'string' && (f === p.file || path.dirname(f) === p.backups)) reads.push(path.relative(p.dir, f));
    return got;
  };
  try { fn(); } finally { fs.readFileSync = real; }
  return reads;
}
/** Run `fn` with listings of `dir` failing with `code`. */
function unlistable(dir, code, fn) {
  const real = fs.readdirSync;
  fs.readdirSync = (d, ...rest) => {
    if (d === dir) throw Object.assign(new Error(`${code}: mocked, scandir '${d}'`), { code, errno: -1, syscall: 'scandir', path: d });
    return real(d, ...rest);
  };
  try { return fn(); } finally { fs.readdirSync = real; }
}
function withMode(file, mode, fn) {
  const was = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, mode);
  try { return fn(); } finally { fs.chmodSync(file, was); }
}

describe('WP-14/R12 (a): confirmFormat\'s remembered answer stands only after backups/ was listed; where the listing fails, the ledger is read in full', () => {
  /** The remembered answer at format LEDGER_VERSION, rev N, ledger.json unchanged, and a readable format-NEXT revision N+1 published. */
  const withNextPublished = () => {
    const f = remembered();
    fs.writeFileSync(revPath(f.p, f.rev + 1), stamped(f.raw, NEXT, f.rev + 1));
    return f;
  };
  const confirmed = (p) => { try { confirmFormat(p); return null; } catch (e) { return e; } };

  test(`R12 (a) Codex's reproduction: a format ${NEXT} revision N+1 is published and backups/ is traversable but not listable (mode 300): the confirmation refuses, as a fresh read does`, { skip: ROOT_USER }, () => {
    const { p } = withNextPublished();
    const { said, fresh } = withMode(p.backups, 0o300, () => {
      const s = confirmed(p);
      let r = null;
      try { readLatest(p); } catch (e) { r = e; }
      return { said: s, fresh: r };
    });
    assert.ok(isNewer(fresh), `the fixture: a fresh read follows N+1 by its path and refuses it (${fresh?.message ?? 'no refusal'})`);
    assert.ok(isNewer(said), `the confirmation let a write through on a ledger the reader refuses (${said?.message ?? 'no refusal'})`);
  });

  for (const code of ['EACCES', 'EIO']) {
    test(`R12 (a) the same with the listing failing by a mocked ${code}`, () => {
      const { p } = withNextPublished();
      const said = unlistable(p.backups, code, () => confirmed(p));
      assert.ok(isNewer(said), `the confirmation let a write through (${said?.message ?? 'no refusal'})`);
    });
  }

  test('R12 (a) with nothing published and the listing failing, the remembered answer does not stand: the ledger is read in full, and confirmed', () => {
    const { p } = remembered();
    let said;
    const reads = countingFullReads(p, () => { said = unlistable(p.backups, 'EACCES', () => confirmed(p)); });
    assert.equal(said, null, `the confirmation refused a ledger in this wl's own format: ${said?.message}`);
    assert.ok(reads.includes('ledger.json'), `the remembered answer stood though backups/ could not be listed (full reads: ${JSON.stringify(reads)})`);
  });

  test('R12 (a) control: with backups/ listable and nothing changed, the remembered answer stands: no full read', () => {
    const { p } = remembered();
    assert.deepEqual(countingFullReads(p, () => { confirmFormat(p); confirmFormat(p); }), []);
  });

  test(`R12 (a) control: with backups/ listable, the format ${NEXT} revision N+1 is seen and refused (WP-14/R10)`, () => {
    const { p } = withNextPublished();
    assert.ok(isNewer(confirmed(p)));
  });
});

// ====================================================================================
// WP-14/R12 (b) and (c). holds/yields.json: no write on a failed confirmation, and no lost update
// ====================================================================================

// What happens inside the hook's own process, between its read of holds/yields.json and its write,
// is set up by a module loaded into it (node --import): it wraps node:fs, the object lib/ calls.
// Its orders come in R49_FAULT (JSON):
//   yields, ledger, backups: the paths; marks: a file it appends a line to for each thing it did.
//   eio: 'after-yields-read' (the busy Stop), 'after-commit' (the session start: armed by the
//     first read of yields.json after the hook's commit renamed ledger.json into place), or
//     'always'. Once armed, the disk fails under the ledger: a stat of ledger.json or a revision
//     fails with EIO (so the reader's remembered answer can't stand), a whole-file read of one does,
//     and so does a read of their first bytes (readSync on a descriptor opened on one).
//   inject: N. After a read of yields.json, the next look at ledger.json (stat, open or read: the
//     confirmation) is when "another Stop" adds an entry to yields.json, by temp-and-rename, as wl
//     writes it; at most N times, each a new entry (session "injected-<k>").
//     Round 31 (WP-14/R14 (a)): that Stop takes holds/yields.lock, as wl's own writers do since
//     round 30. Where this hook holds it, the entry waits and is written once the hook has let go
//     (at the process's end). A writer that ignores the lock is another wl version's (E1).
const PRELOAD = path.join(tmpDir('wl-r49-preload-'), 'fault.mjs');
fs.writeFileSync(PRELOAD, `
import fs from 'node:fs';
import path from 'node:path';
const cfg = JSON.parse(process.env.R49_FAULT || 'null');
if (cfg) {
  const real = { readFileSync: fs.readFileSync, openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync, statSync: fs.statSync, lstatSync: fs.lstatSync, renameSync: fs.renameSync, writeFileSync: fs.writeFileSync, appendFileSync: fs.appendFileSync, mkdirSync: fs.mkdirSync, rmdirSync: fs.rmdirSync };
  const mark = (what) => real.appendFileSync(cfg.marks, what + '\\n');
  const isLedgerFile = (f) => typeof f === 'string' && (f === cfg.ledger || path.dirname(f) === cfg.backups);
  const eio = (f, syscall) => Object.assign(new Error('EIO: i/o error, ' + syscall + " '" + f + "'"), { code: 'EIO', errno: -5, syscall, path: f });
  let committed = false; // this process renamed ledger.json into place
  let failing = cfg.eio === 'always'; // looks at and reads of the ledger fail with EIO
  let armed = false;     // yields.json was read: the next look at ledger.json is the confirmation
  let injected = 0;
  const fds = new Map();
  const lock = path.join(path.dirname(cfg.yields), 'yields.lock');
  const take = () => { try { real.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 }); real.mkdirSync(lock); return true; } catch { return false; } };
  let waiting = 0; // entries that found the lock held
  process.on('exit', () => { while (waiting > 0 && take()) { waiting -= 1; add(); real.rmdirSync(lock); } });
  const inject = () => {
    if (!armed || !(injected + waiting < (cfg.inject ?? 0))) return;
    armed = false;
    if (!take()) { waiting += 1; return; }
    add();
    real.rmdirSync(lock);
  };
  const add = () => {
    injected += 1;
    let list = [];
    try { const got = JSON.parse(real.readFileSync(cfg.yields, 'utf8')); if (Array.isArray(got)) list = got; } catch { /* none yet */ }
    list.push({ at: new Date().toISOString(), session: 'injected-' + injected, items: 'its work was not checked (the ledger was busy)' });
    real.mkdirSync(path.dirname(cfg.yields), { recursive: true, mode: 0o700 });
    const tmp = cfg.yields + '.other-stop.tmp';
    real.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 });
    real.renameSync(tmp, cfg.yields);
    mark('injected-' + injected);
  };
  const look = (f) => { if (f === cfg.ledger) inject(); };
  fs.readFileSync = (f, ...rest) => {
    if (f === cfg.yields) {
      try { return real.readFileSync(f, ...rest); } finally {
        armed = true;
        if (cfg.eio === 'after-yields-read' || (cfg.eio === 'after-commit' && committed)) failing = true;
      }
    }
    look(f);
    if (failing && isLedgerFile(f)) { mark('eio read ' + path.basename(f)); throw eio(f, 'read'); }
    return real.readFileSync(f, ...rest);
  };
  fs.openSync = (f, ...rest) => {
    look(f);
    const fd = real.openSync(f, ...rest);
    if (isLedgerFile(f)) fds.set(fd, f);
    return fd;
  };
  fs.readSync = (fd, ...rest) => {
    if (failing && fds.has(fd)) { mark('eio first bytes ' + path.basename(fds.get(fd))); throw eio(fds.get(fd), 'read'); }
    return real.readSync(fd, ...rest);
  };
  fs.closeSync = (fd) => { fds.delete(fd); return real.closeSync(fd); };
  const stat = (name) => (f, ...rest) => {
    look(f);
    if (failing && isLedgerFile(f)) { mark('eio stat ' + path.basename(f)); throw eio(f, 'stat'); }
    return real[name](f, ...rest);
  };
  fs.statSync = stat('statSync');
  fs.lstatSync = stat('lstatSync');
  fs.renameSync = (from, to) => { const r = real.renameSync(from, to); if (to === cfg.ledger) committed = true; return r; };
}
`);

const HOST = { WL_FORCE_ATTENDED: '', CLAUDE_CODE_SESSION_ATTENDED: '1', WL_CMD: 'wl' };
let n = 0;
const sessionId = () => `49494949-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const said = (r) => (r.stdout.trim() ? JSON.parse(r.stdout) : null);
const A = { at: '2026-12-03T01:00:00.000Z', session: 'aaaaaaaa-earlier-turn', items: 'its work was not checked (the ledger was busy)' };

/**
 * A repository with a ledger and a started session (attended as the host says it). `hook(event,
 * obj, {fault, env})` runs one hook through bin/wl, with `fault` (see PRELOAD) loaded into it;
 * `marks()` lists what the fault did.
 */
function project() {
  const repo = gitRepo('wl-r49-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const yields = path.join(p.dir, 'holds', 'yields.json');
  const marksFile = path.join(tmpDir('wl-r49-marks-'), 'marks');
  fs.writeFileSync(marksFile, '');
  const hook = (event, obj, { fault = null, env = {} } = {}) => runWl(['hook', event], {
    cwd: repo,
    env: {
      ...HOST, CLAUDE_CODE_SESSION_ID: String(obj.session_id),
      // the module is loaded into every hook of these tests, with orders or without: a control runs through the same wrappers
      NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`,
      R49_FAULT: JSON.stringify({ ...(fault ?? {}), yields, ledger: p.file, backups: p.backups, marks: marksFile }),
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
  const log = () => { try { return fs.readFileSync(p.errors, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
  return { repo, p, S, yields, hook, start, put, listed, marks, log };
}
/**
 * A busy Stop of `h`'s session at the point the repeat guard lets it through: the ledger can't be
 * used in time (another wl holds its lock, a short hook budget; WP-15/R14: a git that never answers no longer does it: that Stop can't find the ledger, keeps no count and leaves no yield). The Stops before it are held as
 * busy; `fault` is loaded into each, and only the one let through reads holds/yields.json.
 * Returns the last Stop's result.
 */
function busyStopLetThrough(h, fault) {
  assert.ok(path.isAbsolute(REAL_GIT), 'no git found on PATH');
  const free = holdLedgerLock(h.p.dir);
  const env = { WL_HOOK_BUDGET_MS: '1500' };
  let last = null;
  try {
    for (let i = 0; i < 10; i++) {
      last = h.hook('stop', { session_id: h.S, hook_event_name: 'Stop', stop_hook_active: i > 0, background_tasks: [], session_crons: [] }, { fault, env });
      assert.equal(last.code, 0, last.stderr);
      if (i === 0) assert.match(String(said(last)?.reason ?? ''), /ledger busy/, 'the fixture: the first Stop is held as busy');
      if (said(last)?.decision !== 'block') return last;
    }
  } finally { free(); }
  assert.fail('the fixture: the repeat guard never let a busy Stop through');
  return last;
}
const OWN = (h) => [h.S, 'its work was not checked (the ledger was busy)'];
const entries = (list) => list.map((y) => [y.session, y.items]);

describe('WP-14/R12 (b): a confirmation that fails with any error means no write to holds/yields.json (it is ledger data); errors.log and metrics.jsonl keep their leniency', () => {
  test('R12 (b) Codex\'s reproduction: the busy Stop at its repeat limit, with EIO on the full read and on the first bytes from its read of holds/yields.json on: holds/yields.json is not written', () => {
    const h = project();
    const last = busyStopLetThrough(h, { eio: 'after-yields-read' });
    assert.ok(h.marks().some((m) => m.startsWith('eio ')), `the fixture: a read of the ledger failed with EIO during the confirmation (${JSON.stringify(h.marks())})`);
    assert.ok(!exists(h.yields), `holds/yields.json was written though the ledger's format could not be confirmed: ${exists(h.yields) ? fs.readFileSync(h.yields, 'utf8') : ''}`);
    assert.doesNotMatch(last.stdout, /"decision"/, `the Stop the repeat guard let through was held: ${last.stdout}`);
    assert.match(String(said(last)?.systemMessage ?? ''), /wl/, 'the Stop that was let through said nothing');
  });

  test('R12 (b) the same with an earlier turn\'s entry in the file: it is left as it was', () => {
    const h = project();
    h.put([A]);
    const was = fs.readFileSync(h.yields, 'utf8');
    busyStopLetThrough(h, { eio: 'after-yields-read' });
    assert.ok(h.marks().some((m) => m.startsWith('eio ')), 'the fixture: a read of the ledger failed with EIO');
    assert.equal(fs.readFileSync(h.yields, 'utf8'), was, 'holds/yields.json was rewritten');
  });

  test('R12 (b) the session start\'s removal under the same failure (EIO from its read of holds/yields.json after its commit on): the file is not written', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    const was = fs.readFileSync(h.yields, 'utf8');
    const { message } = h.start({ fault: { eio: 'after-commit' } });
    assert.ok(h.marks().some((m) => m.startsWith('eio ')), `the fixture: a read of the ledger failed with EIO during the confirmation (${JSON.stringify(h.marks())})`);
    assert.match(message, /a turn ended with work still open/, 'the fixture: the session start showed the entry');
    assert.ok(exists(h.yields), 'holds/yields.json was removed though the ledger\'s format could not be confirmed');
    assert.equal(fs.readFileSync(h.yields, 'utf8'), was, 'holds/yields.json was rewritten');
  });

  test('R12 (b) control: the busy Stop at its repeat limit with no failure writes its yield to holds/yields.json', () => {
    const h = project();
    const last = busyStopLetThrough(h, null);
    assert.deepEqual(h.marks(), []);
    assert.doesNotMatch(last.stdout, /"decision"/);
    assert.deepEqual(entries(h.listed()), [OWN(h)]);
  });

  test('R12 (b) control: the session start with no failure shows the entry, and the one after it removes the file (WP-14/R15: cleaned one session start late)', () => {
    const h = project();
    h.put([A]);
    for (const left of [true, false]) {
      assert.match(h.start().message, /a turn ended with work still open: its work was not checked \(the ledger was busy\) \(session aaaaaaaa/);
      assert.equal(exists(h.yields), left, left ? 'the first session start to show the entry removed the file' : 'holds/yields.json was left');
    }
    assert.deepEqual(h.marks(), []);
  });

  test('R12 (b) control: the leniency stays for errors.log: a hook that fails while the ledger can\'t be read still logs its failure', () => {
    const h = project();
    const r = h.hook('stop', { session_id: h.S, hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], session_crons: [] }, { fault: { eio: 'always' } });
    assert.ok(h.marks().some((m) => m.startsWith('eio ')), 'the fixture: the ledger could not be read');
    assert.equal(r.code, 1, `the fixture: the Stop failed loudly (stdout ${r.stdout})`);
    assert.match(h.log(), /\[hook stop\][^\n]*EIO/, 'the failed hook\'s error was not logged');
  });
});

describe('WP-14/R12 (c): holds/yields.json is replaced only while it is still the file that was read: an entry another Stop adds between the read and the write is never erased', () => {
  const injectedIn = (h) => h.marks().filter((m) => m.startsWith('injected-'));

  test('R12 (c) Codex\'s reproduction: the session start reads entry A, and another Stop adds entries during its confirmations: every one of them is still in holds/yields.json, and A is not', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    const { message } = h.start({ fault: { inject: 2 } });
    const added = injectedIn(h);
    assert.ok(added.length >= 1, 'the fixture: an entry was added between the session start\'s read and its write');
    assert.match(message, /a turn ended with work still open/, 'the fixture: A was shown');
    const left = h.listed().map((y) => y.session);
    assert.deepEqual(added.filter((s) => !left.includes(s)), [], `entries added by another Stop were erased; holds/yields.json holds ${JSON.stringify(left)}`);
    assert.ok(!left.includes(A.session), 'A, shown by an earlier session start, was left in the file');
  });

  test('R12 (c) the busy Stop the repeat guard lets through, with entries added during its confirmations: they are still in holds/yields.json, beside its own', () => {
    const h = project();
    busyStopLetThrough(h, { inject: 2 });
    const added = injectedIn(h);
    assert.ok(added.length >= 1, 'the fixture: an entry was added between the Stop\'s read and its write');
    const left = h.listed().map((y) => y.session);
    assert.deepEqual(added.filter((s) => !left.includes(s)), [], `entries added by another Stop were erased; holds/yields.json holds ${JSON.stringify(left)}`);
    assert.ok(left.includes(h.S), 'the Stop\'s own yield is not in the file');
  });

  // Round 31 (WP-14/R14 (a)): this was "a file that changes at every confirmation: the session start
  // gives up with no write, logged". Under the lock the file can't change at a confirmation, and
  // the retries are gone with the fingerprint check
  test('R12 (c) writers that arrive while the lock is held wait, and none is erased: A is removed, and each of their entries is in the file', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    h.start({ fault: { inject: 50 } });
    const added = injectedIn(h);
    assert.ok(added.length >= 2, `the fixture: one entry before the session start took the lock, one that waited for it (${added.length} entries added)`);
    const left = h.listed().map((y) => y.session);
    assert.deepEqual(added.filter((s) => !left.includes(s)), [], `entries added by another Stop were erased; holds/yields.json holds ${JSON.stringify(left)}`);
    assert.ok(!left.includes(A.session), 'A, already in the ledger, was left in the file');
  });

  test('R12 (c) control: with nothing added in between, the session start removes what it took, and a later Stop\'s yield is the file\'s only entry', () => {
    const h = project();
    h.put([A]);
    h.start(); // WP-14/R15: shown once already, so the session start below is the one that cleans it
    h.start({ fault: { inject: 0 } });
    assert.deepEqual(injectedIn(h), []);
    assert.ok(!exists(h.yields));
    busyStopLetThrough(h, { inject: 0 });
    assert.deepEqual(entries(h.listed()), [OWN(h)]);
  });

  test('R12 (c) control: an entry added before the session start reads the file is shown with the rest, and the file removed by the session start after it (WP-14/R15)', () => {
    const h = project();
    h.put([A, { ...A, session: 'bbbbbbbb-earlier-turn' }]);
    for (const left of [true, false]) {
      const { message } = h.start({ fault: { inject: 0 } });
      assert.match(message, /session aaaaaaaa.*session bbbbbbbb/);
      assert.equal(exists(h.yields), left);
    }
    assert.equal((readLedger(h.p).yields_unshown ?? []).length, 0);
  });
});
