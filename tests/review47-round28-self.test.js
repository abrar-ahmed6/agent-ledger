// Round 28, the coordinator's review of its fixes (119e27c, 3 Dec), tests first.
//
// WP-14/R11, on the newer-format refusal (WP-14/R10):
// - (a): the session start takes the yields kept in holds/yields.json into the ledger, then reads
//   the file again to drop them from it. It confirmed the format before that second read, not
//   after it: a newer format published during the read went unseen by the file's rewrite. (The
//   commit before it is made at this wl's own format, and stands.)
// - (b): where update()'s full read fails after a lock recovery, the look at the header decides
//   (R10 (b)). That look can fail too (EIO on the first bytes): the recovery's note was then
//   dropped, and the look's error replaced the full read's. A look that fails shows no format to
//   refuse: the note is logged, and the full read's error stands, as on acquire()'s busy path.
//
// Each test but those marked "control" fails on the code before the change.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { gitRepo, hostTranscript, runWl, tmpDir } from './helpers.js';
import { ledgerPaths, readLedger, resolveLedgerDir, revPath, update, LEDGER_VERSION } from '../lib/store.js';

const S = '47474747-dddd-4ddd-8ddd-000000000047';
const ENV = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '998247' };
const NEXT = LEDGER_VERSION + 1;
const headOf = (file) => { const L = JSON.parse(fs.readFileSync(file, 'utf8')); return { version: L.version, rev: L.rev }; };
const isNewer = (e) => e?.code === 'WL_NEWER_FORMAT';
const logOf = (p) => { try { return fs.readFileSync(p.errors, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

// ====================================================================================
// WP-14/R11 (a). the session start's rewrite of holds/yields.json
// ====================================================================================

const KEPT = { at: '2026-12-03T01:00:00.000Z', session: 'an-earlier-session', items: 'its work was not checked (the ledger was busy)' };
const LATER = { at: '2026-12-03T02:00:00.000Z', session: 'a-stop-meanwhile', items: 'its work was not checked (the ledger was busy)' };

/**
 * A session start that has a yield to take from holds/yields.json, timed on its second read of that
 * file. The file is a FIFO. Its writer answers the first read (inside the ledger update) with one
 * kept yield, waits for that update's commit (ledger.json at the next revision), opens the file
 * again, which waits for the hook's second read, runs `during` (lines of sh), and then answers with
 * that yield and one a Stop added meanwhile. Returns the ledger, the file, and the committed revision.
 */
async function sessionStartTimedOnYieldsReread(during) {
  const repo = gitRepo('wl-r47-start-');
  const p = ledgerPaths(resolveLedgerDir(repo, {}));
  const hook = () => runWl(['hook', 'session-start'], { cwd: repo, env: ENV, input: JSON.stringify({ session_id: S, transcript_path: hostTranscript(repo, S), cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }) });
  assert.equal(hook().code, 0);
  // WP-14/R15: a session start cleans only what an earlier one has shown. The kept yield is one of
  // those: its key is in the ledger, as the session start that first showed it left it
  update(p, (L) => { L.yields_taken = [`${KEPT.at}|${KEPT.session}|${KEPT.items}`]; });
  const was = headOf(p.file);
  assert.equal(was.version, LEDGER_VERSION - 1);
  const yields = path.join(p.dir, 'holds', 'yields.json');
  fs.mkdirSync(path.dirname(yields), { recursive: true, mode: 0o700 });
  assert.equal(spawnSync('mkfifo', [yields]).status, 0, 'the fixture: mkfifo');
  const stage = tmpDir('wl-r47-stage-');
  fs.writeFileSync(path.join(stage, 'first'), JSON.stringify([KEPT]));
  fs.writeFileSync(path.join(stage, 'second'), JSON.stringify([KEPT, LATER]));
  const landed = path.join(stage, 'landed');
  const writer = spawn('/bin/sh', ['-c', [
    `cat "${path.join(stage, 'first')}" > "${yields}"`,
    `until grep -q '^  "rev": ${was.rev + 1},$' "${p.file}" 2>/dev/null; do sleep 0.05; done`,
    `exec 3> "${yields}"`,
    ...during({ p, rev: was.rev + 1, tmp: path.join(p.dir, 'r47.tmp') }),
    `: > "${landed}"`,
    `cat "${path.join(stage, 'second')}" >&3`,
  ].join('\n')], { stdio: 'ignore' });
  const done = new Promise((resolve) => writer.on('exit', resolve));
  let r;
  try { r = hook(); } finally {
    if (!fs.existsSync(landed)) writer.kill('SIGKILL'); // the hook never read the file a second time
    await done;
  }
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(landed), 'the fixture: the session start read holds/yields.json a second time, after its commit');
  assert.match(JSON.parse(r.stdout).systemMessage ?? '', /its work was not checked \(the ledger was busy\) \(session an-earli/, 'the fixture: the kept yield is shown while it is in the file');
  return { p, yields, rev: was.rev + 1 };
}

describe('WP-14/R11 (a): the session start confirms the format after its second read of holds/yields.json, right before it rewrites the file', () => {
  test(`R11 (a) the reproduction: format ${NEXT} is published while the session start reads holds/yields.json again: the file is not rewritten`, async () => {
    // as a commit does: the next revision, then ledger.json, each renamed into place
    const { p, yields, rev } = await sessionStartTimedOnYieldsReread(({ p: q, rev: n, tmp }) => [
      `sed -e 's/^  "version": ${LEDGER_VERSION - 1},$/  "version": ${NEXT},/' -e 's/^  "rev": ${n},$/  "rev": ${n + 1},/' "${q.file}" > "${tmp}.src"`,
      `cp "${tmp}.src" "${tmp}" && mv "${tmp}" "${revPath(q, n + 1)}"`,
      `mv "${tmp}.src" "${q.file}"`,
    ]);
    assert.deepEqual(headOf(p.file), { version: NEXT, rev: rev + 1 }, `the fixture: format ${NEXT} was published`);
    assert.throws(() => readLedger(p), isNewer, 'the fixture: the reader refuses the ledger as published');
    assert.ok(fs.lstatSync(yields).isFIFO(), `holds/yields.json was rewritten beside a ledger this wl refuses: ${fs.lstatSync(yields).isFIFO() ? '' : fs.readFileSync(yields, 'utf8')}`);
  });

  test('R11 (a) control: the same timing with nothing published: the file is rewritten without the yield taken, keeping the one a Stop added meanwhile', async () => {
    const { p, yields, rev } = await sessionStartTimedOnYieldsReread(() => []);
    assert.deepEqual(headOf(p.file), { version: LEDGER_VERSION - 1, rev }, 'the fixture: the ledger is as the session start committed it');
    assert.ok(fs.lstatSync(yields).isFile(), 'holds/yields.json was not rewritten');
    assert.deepEqual(JSON.parse(fs.readFileSync(yields, 'utf8')), [LATER]);
  });
});

// ====================================================================================
// WP-14/R11 (b). a look at the header that fails too
// ====================================================================================

/**
 * One update() on a ledger (format 3 throughout) whose lock has no readable holder and is old, so
 * the update recovers it. From the moment the recovery claims the lock's entry, a whole-file read
 * of ledger.json fails with EIO, and with `peek` a read of its first bytes through a descriptor
 * does too. For `outcome` 'busy' a live holder takes the lock just then. Returns the log before and
 * after, the error the update ended with, and the errors the fixture raised.
 */
function recovery({ outcome, peek }) {
  const p = ledgerPaths(path.join(tmpDir('wl-r47-led-'), 'ledger'));
  for (let i = 0; i < 2; i++) update(p, (L) => { L.project = `commit ${i + 1}`; });
  fs.mkdirSync(p.lock, { recursive: true });
  fs.writeFileSync(path.join(p.lock, 'owner'), 'dead-writer');
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(p.lock, old, old);
  const before = logOf(p);
  const real = { rename: fs.renameSync, read: fs.readFileSync, open: fs.openSync, readFd: fs.readSync, close: fs.closeSync };
  const eio = (what) => Object.assign(new Error(`EIO: i/o error, read (${what})`), { code: 'EIO', errno: -5, syscall: 'read' });
  const raised = { full: [], peek: [] };
  const fds = new Set(); // descriptors open on ledger.json
  let armed = false;
  fs.renameSync = (from, to) => {
    real.rename(from, to);
    if (armed || from !== path.join(p.lock, 'owner')) return;
    armed = true;
    if (outcome === 'busy') {
      // a holder that is alive (this process's pid, with no start time recorded: never judged dead)
      const token = 'r47-live-holder';
      fs.writeFileSync(path.join(p.lock, `owner.${token}`), JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
    }
  };
  fs.readFileSync = (f, ...rest) => {
    if (armed && f === p.file) { const e = eio('the full read'); raised.full.push(e); throw e; }
    return real.read(f, ...rest);
  };
  fs.openSync = (f, ...rest) => { const fd = real.open(f, ...rest); if (f === p.file) fds.add(fd); return fd; };
  fs.closeSync = (fd) => { fds.delete(fd); return real.close(fd); };
  fs.readSync = (fd, ...rest) => {
    if (armed && peek && fds.has(fd)) { const e = eio('the first bytes'); raised.peek.push(e); throw e; }
    return real.readFd(fd, ...rest);
  };
  let err = null;
  try { update(p, (L) => { L.project = 'never committed'; }, { waitMs: outcome === 'busy' ? 300 : 5000 }); } catch (e) { err = e; } finally {
    fs.renameSync = real.rename;
    fs.readFileSync = real.read;
    fs.openSync = real.open;
    fs.closeSync = real.close;
    fs.readSync = real.readFd;
  }
  assert.ok(armed, 'the fixture: the update recovered the stale lock');
  assert.ok(raised.full.length > 0, 'the fixture: the full read failed with EIO');
  assert.equal(headOf(p.file).version, LEDGER_VERSION - 1, 'the fixture: the ledger is in this wl\'s own format');
  return { before, after: logOf(p), err, raised };
}
const NOTE = /\[lock\] broke a stale lock \(no holder recorded; holder unknown\)/g;
const notesIn = (log) => (log ?? '').match(NOTE)?.length ?? 0;

describe('WP-14/R11 (b): where lock recovery\'s full read fails and the look at the header fails too, there is no format to refuse: the note is logged, and the full read\'s error stands', () => {
  test('R11 (b) the reproduction, lock acquired: the full read fails with EIO and so does the read of the first bytes: errors.log gains the note once, and the update ends with the full read\'s error', () => {
    const r = recovery({ outcome: 'acquired', peek: true });
    assert.ok(r.raised.peek.length > 0, 'the fixture: the read of the first bytes failed with EIO');
    assert.equal(r.before, null);
    assert.equal(notesIn(r.after), 1, `the recovery's note is not in errors.log once: ${r.after}`);
    assert.ok(r.raised.full.includes(r.err), `the update ended with another error than the full read's: ${r.err?.message}`);
  });

  test('R11 (b) control, lock acquired: the full read fails with EIO and the first bytes can be read: the note is logged once, and the update ends with the full read\'s error', () => {
    const r = recovery({ outcome: 'acquired', peek: false });
    assert.equal(r.raised.peek.length, 0);
    assert.equal(notesIn(r.after), 1, r.after);
    assert.ok(r.raised.full.includes(r.err), r.err?.message);
  });

  test('R11 (b) control, lock busy: both reads fail with EIO: the note is logged once, and the update ends busy', () => {
    const r = recovery({ outcome: 'busy', peek: true });
    assert.ok(r.raised.peek.length > 0, 'the fixture: the read of the first bytes failed with EIO');
    assert.equal(notesIn(r.after), 1, r.after);
    assert.equal(r.err?.code, 'WL_BUSY', r.err?.message);
  });
});
