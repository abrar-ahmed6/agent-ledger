// Shared test helpers: temp dirs, git repos, running bin/wl.
//
// Every temp dir and fixture of a test process lives under one harness root:
//   $WL_TEST_TMP/wl-run-XXXX/   (WL_TEST_TMP defaults to os.tmpdir(); `npm run test:local`
//                                uses the gitignored .test-tmp/ in the repo)
// The root carries the test-harness marker (lib/harness.js). TMPDIR is pointed into the
// root too, so anything the code under test writes to os.tmpdir() stays inside it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { markHarness } from '../lib/harness.js';
import { findLedger } from '../lib/store.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WL = path.join(ROOT, 'bin', 'wl');
export const FIXTURES = path.join(ROOT, 'tests', 'fixtures');

export const TEST_BASE = path.resolve(process.env.WL_TEST_TMP || os.tmpdir());
fs.mkdirSync(TEST_BASE, { recursive: true });
export const HARNESS = fs.realpathSync(fs.mkdtempSync(path.join(TEST_BASE, 'wl-run-')));
markHarness(HARNESS, 'tests/helpers.js');
export const TEST_TMP = path.join(HARNESS, 'tmp');
fs.mkdirSync(TEST_TMP);
process.env.TMPDIR = TEST_TMP;
// git (and wl's own walk-up for .agent-ledger) never searches the harness root's parents, nor the
// temp base or above it, so a temp dir that is not a repo stays outside any repo, even when
// WL_TEST_TMP is inside one (npm run test:local). The base is a ceiling as well as the harness
// root because unmarkedDir makes its folders beside the harness root, not below it: with the
// harness root alone, wl run in one found the checkout around the base and wrote into its real
// ledger (2 Dec 2026).
export const CEILING = [...new Set([HARNESS, TEST_BASE, fs.realpathSync(TEST_BASE)])].join(path.delimiter);
process.env.GIT_CEILING_DIRECTORIES = CEILING;
// the per-user list of ledgers outside git that wl made or was told to trust (lib/store.js) is
// kept under the harness root by every test, here and in runWl: never in the real ~/.local/state
export const STATE_DIR = path.join(HARNESS, 'state');
process.env.WL_STATE_DIR = STATE_DIR;

const made = [HARNESS];
process.on('exit', () => {
  if (process.env.WL_KEEP_TMP) return;
  for (const d of made) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

export function tmpDir(prefix = 'wl-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(HARNESS, prefix)));
}

/**
 * A temp dir outside the harness root (no marker above it): it stands in for a real project.
 * Refused when wl, run there as the tests run it, would use a ledger that isn't the folder's own:
 * a test must never reach a real ledger, whatever WL_TEST_TMP is.
 */
export function unmarkedDir(prefix = 'wl-unmarked-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(TEST_BASE, prefix)));
  made.push(d);
  const found = findLedger(d, { GIT_CEILING_DIRECTORIES: CEILING, WL_STATE_DIR: STATE_DIR });
  if (found.dir !== path.join(d, '.agent-ledger')) {
    throw new Error(`unmarkedDir: wl run in ${d} would use the ledger ${found.dir ?? found.refused}, not the folder's own; the temp base ${TEST_BASE} must not let a test reach a ledger outside it`);
  }
  return d;
}

export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

export function gitRepo(prefix = 'wl-repo-', dir = null) {
  const d = dir ?? tmpDir(prefix);
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.email', 'test@example.invalid');
  git(d, 'config', 'user.name', 'wl test');
  git(d, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(d, 'README.md'), '# test repo\n');
  git(d, 'add', '.');
  git(d, 'commit', '-q', '-m', 'init');
  return d;
}

/** PATH without any directory whose `wl` is this repo's bin/wl (a machine may link it into ~/.local/bin). */
export function pathWithoutWl(p = process.env.PATH) {
  let self;
  try { self = fs.realpathSync(WL); } catch { return p; }
  return String(p ?? '').split(path.delimiter).filter((d) => {
    try { return fs.realpathSync(path.join(d, 'wl')) !== self; } catch { return true; }
  }).join(path.delimiter);
}

/** Run bin/wl with a clean, explicit environment. */
export function runWl(args, { cwd, env = {}, input } = {}) {
  // the harness root is the test transcript root (honoured only for a ledger under the marker)
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TEST_TMP, GIT_CEILING_DIRECTORIES: CEILING, WL_TRANSCRIPT_ROOT: HARNESS, WL_STATE_DIR: STATE_DIR };
  const r = spawnSync(process.execPath, [WL, ...args], {
    cwd, input, encoding: 'utf8', env: { ...base, ...env }, timeout: 60000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.signal };
}

/**
 * What the host does with an owner's message, for hook-level tests: the session's transcript
 * (under the harness, so it is a test transcript root) and the typed event it records after
 * the prompt hook. wl confirms an owner message only against that event.
 */
export function hostTranscript(repo, session) {
  const dir = path.join(repo, '.git', 'wl-test-transcripts');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${session}.jsonl`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, '');
  return file;
}
let typedN = 0;
export function typedEvent(file, text, extra = {}) {
  fs.appendFileSync(file, JSON.stringify({
    type: 'user', uuid: `typed-${process.pid}-${++typedN}`, timestamp: new Date().toISOString(), isSidechain: false,
    origin: { kind: 'human' }, message: { role: 'user', content: text }, ...extra,
  }) + '\n');
}

/**
 * Make the ledger in `dir` busy, as a live wl holding its lock does (the holder is this test
 * process), until the function returned is called. For a Stop that finds its ledger and can't
 * use it: since WP-15/R14 a Stop that can't even find it (a git that never answers) keeps no
 * count and leaves no yield, so that is no longer a way to make a busy Stop.
 */
export function holdLedgerLock(dir) {
  const lock = path.join(dir, 'lock');
  const token = `test-${process.pid}-${++typedN}`;
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, `owner.${token}`), JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
  return () => fs.rmSync(lock, { recursive: true, force: true });
}

/** For model-level tests: an in-memory ask that the session's transcript has confirmed. */
export function confirmed(ask) {
  ask.confirmed = { via: 'transcript', uuid: `test-${ask.id}`, at: ask.at };
  return ask;
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const CRON_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const CRON_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CRON_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/**
 * A cron expression's schedule in words, for the five forms the Stop words (WP-14/R4), else '':
 * every N minutes (a step of minutes that divides the hour), hourly at :MM, daily at HH:MM, weekly
 * on a day at HH:MM, on a date at HH:MM. "every", "hourly", "daily" and "weekly" are said only of a
 * job the host calls recurring (`recurring` true). A one-shot fires once, so it is worded by its
 * time alone ("at :07 past the hour", "at 09:07", "on Mon at 09:00"), and so is a job whose flag
 * the host did not send; a step of minutes says nothing of a job that fires once, and gets no words.
 * Written apart from lib/gate.js: what the tests expect of it.
 */
export function scheduleWords(expr, recurring) {
  const loops = recurring === true;
  const f = typeof expr === 'string' ? expr.trim().split(/\s+/) : [];
  if (f.length !== 5) return '';
  const n = (s, lo, hi) => (/^\d{1,2}$/.test(s) && Number(s) >= lo && Number(s) <= hi ? Number(s) : null);
  const two = (x) => String(x).padStart(2, '0');
  const [m, h, d, mo, w] = f;
  const rest = (...fields) => fields.every((x) => x === '*');
  const step = /^\*\/(\d{1,2})$/.exec(m);
  if (step) {
    const every = Number(step[1]);
    if (!loops || !rest(h, d, mo, w) || every < 1 || 60 % every !== 0 || every === 60) return '';
    return every === 1 ? 'every minute' : `every ${every} minutes`;
  }
  const mm = n(m, 0, 59);
  if (mm === null) return '';
  if (rest(h, d, mo, w)) return loops ? `hourly at :${two(mm)}` : `at :${two(mm)} past the hour`;
  const hh = n(h, 0, 23);
  if (hh === null) return '';
  const at = `at ${two(hh)}:${two(mm)}`;
  if (rest(d, mo, w)) return loops ? `daily ${at}` : at;
  if (rest(d, mo)) return n(w, 0, 7) === null ? '' : `${loops ? 'weekly ' : ''}on ${CRON_DAYS[n(w, 0, 7)]} ${at}`;
  if (w !== '*') return '';
  const [dd, mon] = [n(d, 1, 31), n(mo, 1, 12)];
  return dd === null || mon === null || dd > CRON_MONTH_DAYS[mon - 1] ? '' : `on ${dd} ${CRON_MONTHS[mon - 1]} ${at}`;
}

/**
 * The Stop's line about scheduled wakeups for the crons a payload lists (WP-14/R2, R4): each with
 * its id, its expression, the schedule in words where its form is a common one, and "recurring" or
 * "one-shot", in the payload's order, five at most; it names no next one. The old tests of the
 * ranking (WP-13/R6, R14, R15, R16) now expect this for their times and crons.
 */
export function wakeupsLine(crons) {
  if (!crons.length) return 'no wakeup is scheduled in this session';
  const words = (c) => (scheduleWords(c.schedule, c.recurring) ? ` ${scheduleWords(c.schedule, c.recurring)}` : '');
  const one = (c) => `${c.id} ${typeof c.schedule === 'string' ? `"${c.schedule}"${words(c)}` : '(no schedule given)'}${c.recurring === true ? ' (recurring)' : c.recurring === false ? ' (one-shot)' : ''}`;
  const shown = crons.slice(0, 5).map(one).join(', ');
  if (crons.length === 1) return `wakeup scheduled: ${shown}`;
  return `wakeups scheduled (${crons.length}, in no order): ${shown}${crons.length > 5 ? `, and ${crons.length - 5} more` : ''}`;
}
/** That line in a Stop's note. */
export const WAKEUP_LINE = /(wakeups? scheduled(?::| \().*|no wakeup is scheduled in this session)$/m;
