// Tests first for WP-8/R7: a read-only ready-work view.
//   wl ready    lists what can start now: the open requirements whose blocked_by items are all
//               verified (an item that waits, is blocked, was started or is done is not listed).
//   wl status   shows, on each item that is not verified, what it holds up: its dependents
//               through blocked_by, in its own package (R2) and in others (WP-2/R1).
// wl ready writes nothing: the ledger's files are the same bytes after it.
//
// Each test fails on the code before the change: there is no wl ready ("unknown command"), and
// wl status marks only the dependent ("(after R1)"), never the item it depends on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitRepo, runWl } from './helpers.js';

const S = 'sess-r33-ready';
const wlIn = (repo, session = S) => (...args) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: session } });
const ok = (r, what) => { assert.equal(r.code, 0, `${what}: ${r.stderr}${r.stdout}`); return r.stdout; };

/** The refs wl ready lists: its indented lines that start with WP-n/Rn. */
const readyRefs = (text) => text.split('\n').map((l) => /^\s+(WP-\d+\/R\d+)\b/.exec(l)?.[1]).filter(Boolean);
/** The line of wl status for a requirement of the package headed `pkg`. */
function statusLine(text, pkg, req) {
  const lines = text.split('\n');
  const head = lines.findIndex((l) => l.startsWith(`${pkg} "`));
  assert.ok(head >= 0, `no ${pkg} in wl status:\n${text}`);
  for (const l of lines.slice(head + 1)) {
    if (!/^ {2}\S/.test(l)) break;
    if (l.startsWith(`  ${req} `)) return l;
  }
  return assert.fail(`no ${req} under ${pkg} in wl status:\n${text}`);
}
/** Every file under the ledger's directory, with a hash of its bytes. */
function ledgerFiles(repo) {
  const dir = path.join(repo, '.git', 'agent-ledger');
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

/**
 * WP-1: R1 open; R2 and R3 after R1; R4 waits on the owner; R5 blocked; R6 verified;
 *       R7 after R6 (verified); R8 after R5 (blocked); R9 being worked on; R10 done, not verified.
 * WP-2: R1 after WP-1/R1; R2 after WP-1/R6 (verified).
 */
function project() {
  const repo = gitRepo('wl-r33-r-');
  const wl = wlIn(repo);
  ok(wl('new', 'Settings page'), 'wl new');
  ok(wl('req', 'WP-1', 'Dark toggle in Settings'), 'R1');
  ok(wl('req', 'WP-1', 'Toggle remembers its state', '--blocked-by', 'R1'), 'R2');
  ok(wl('req', 'WP-1', 'Toggle has a shortcut', '--blocked-by', 'R1'), 'R3');
  ok(wl('req', 'WP-1', 'Accent colour picker'), 'R4');
  ok(wl('req', 'WP-1', 'Footer with the version'), 'R5');
  ok(wl('req', 'WP-1', 'Settings route exists'), 'R6');
  ok(wl('req', 'WP-1', 'Link to Settings in the menu', '--blocked-by', 'R6'), 'R7');
  ok(wl('req', 'WP-1', 'Footer links to the changelog', '--blocked-by', 'R5'), 'R8');
  ok(wl('req', 'WP-1', 'Settings page title'), 'R9');
  ok(wl('req', 'WP-1', 'Settings page icon'), 'R10');
  ok(wl('wait', 'WP-1/R4', 'Which accent colour: teal or amber?'), 'wait R4');
  ok(wl('block', 'WP-1/R5', 'the version file is missing', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun'), 'block R5');
  ok(wl('done', 'WP-1/R6'), 'done R6');
  ok(wl('verify', 'WP-1/R6', '--how', 'inspected', '--what', 'read the route table'), 'verify R6');
  ok(wl('start', 'WP-1/R9'), 'start R9');
  ok(wl('done', 'WP-1/R10'), 'done R10');
  ok(wl('new', 'Settings docs'), 'wl new 2');
  ok(wl('req', 'WP-2', 'Document the dark toggle', '--blocked-by', 'WP-1/R1'), 'WP-2/R1');
  ok(wl('req', 'WP-2', 'Document the Settings route', '--blocked-by', 'WP-1/R6'), 'WP-2/R2');
  return { repo, wl };
}

test('R7 wl ready lists the open requirements whose blocked_by items are all verified, and no item that waits, is blocked, was started or is done', () => {
  const { wl } = project();
  const r = wl('ready');
  assert.equal(r.code, 0, `${r.stderr}${r.stdout}`);
  assert.deepEqual(readyRefs(r.stdout).sort(), ['WP-1/R1', 'WP-1/R7', 'WP-2/R2'], r.stdout);
  // each line says what the item is
  assert.match(r.stdout, /^\s+WP-1\/R1\b.*Dark toggle in Settings/m);
  assert.match(r.stdout, /^\s+WP-2\/R2\b.*Document the Settings route/m);
});

test('R7 wl ready follows the ledger: verifying a prerequisite makes its dependents ready, here and in another package', () => {
  const { wl } = project();
  ok(wl('done', 'WP-1/R1'), 'done R1');
  // done is not verified: its dependents still wait
  assert.deepEqual(readyRefs(ok(wl('ready'), 'wl ready')).sort(), ['WP-1/R7', 'WP-2/R2']);
  ok(wl('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'), 'verify R1');
  assert.deepEqual(readyRefs(ok(wl('ready'), 'wl ready')).sort(), ['WP-1/R2', 'WP-1/R3', 'WP-1/R7', 'WP-2/R1', 'WP-2/R2']);
});

test('R7 wl ready says so when nothing can start, and still exits 0', () => {
  const repo = gitRepo('wl-r33-none-');
  const wl = wlIn(repo);
  ok(wl('new', 'One thing'), 'wl new');
  ok(wl('req', 'WP-1', 'First'), 'R1');
  ok(wl('req', 'WP-1', 'Second', '--blocked-by', 'R1'), 'R2');
  ok(wl('block', 'WP-1/R1', 'no access to the server', '--needs', 'the owner to fix it', '--tried', 'one retry, then a rerun'), 'block R1');
  const r = wl('ready');
  assert.equal(r.code, 0, `${r.stderr}${r.stdout}`);
  assert.deepEqual(readyRefs(r.stdout), []);
  assert.match(r.stdout, /nothing (is ready|can start)/i);
});

test('R7 wl ready writes nothing: every file of the ledger is the same bytes after it, and no file is added', () => {
  const { repo, wl } = project();
  const before = ledgerFiles(repo);
  assert.ok(before['ledger.json'], 'the ledger is where the test looks');
  const r = wl('ready');
  assert.equal(r.code, 0, `${r.stderr}${r.stdout}`);
  assert.deepEqual(ledgerFiles(repo), before);
  // nor from a session the ledger has never seen
  const other = wlIn(repo, 'sess-r33-ready-other')('ready');
  assert.equal(other.code, 0, `${other.stderr}${other.stdout}`);
  assert.deepEqual(ledgerFiles(repo), before);
});

test('R7 wl status shows what each open or blocked item holds up: its dependents through blocked_by, across packages', () => {
  const { wl } = project();
  const text = ok(wl('status'), 'wl status');
  // an open item, with dependents in its own package and in another
  assert.match(statusLine(text, 'WP-1', 'R1'), /holds up R2, R3, WP-2\/R1\b/);
  // a blocked item: its reason, and what it holds up
  const r5 = statusLine(text, 'WP-1', 'R5');
  assert.match(r5, /blocked: the version file is missing/);
  assert.match(r5, /holds up R8\b/);
  // a verified item holds nothing up, and an item nothing depends on says nothing
  assert.doesNotMatch(statusLine(text, 'WP-1', 'R6'), /holds up/);
  assert.doesNotMatch(statusLine(text, 'WP-1', 'R4'), /holds up/);
  // the dependent's own mark stays
  assert.match(statusLine(text, 'WP-1', 'R2'), /\(after R1\)/);
  // wl status --json carries the same, as full refs
  const j = JSON.parse(ok(wl('status', '--json'), 'wl status --json'));
  const reqs = j.packages.find((p) => p.id === 'WP-1').requirements;
  assert.deepEqual(reqs.find((x) => x.id === 'R1').holds_up, ['WP-1/R2', 'WP-1/R3', 'WP-2/R1']);
  assert.deepEqual(reqs.find((x) => x.id === 'R6').holds_up, []);
  // once R1 is verified it holds nothing up
  ok(wl('done', 'WP-1/R1'), 'done R1');
  ok(wl('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'), 'verify R1');
  assert.doesNotMatch(statusLine(ok(wl('status'), 'wl status'), 'WP-1', 'R1'), /holds up/);
});

test('R7 wl help lists wl ready', () => {
  const help = ok(wlIn(gitRepo('wl-r33-help-'))('help'), 'wl help');
  assert.match(help, /^\s+wl ready\b/m);
});
