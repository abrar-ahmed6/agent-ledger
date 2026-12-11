import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitRepo, runWl, tmpDir, hostTranscript, typedEvent } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, readLedger } from '../lib/store.js';

const S1 = '11111111-aaaa-4aaa-8aaa-000000000001';
const S2 = '22222222-bbbb-4bbb-8bbb-000000000002';

function setup() {
  const repo = gitRepo();
  return { repo, p: ledgerPaths(resolveLedgerDir(repo, {})) };
}
const wl = (s, args, env = {}) => runWl(args, { cwd: s.repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S1, CLAUDE_PID: '999993', ...env } });

test('CLI flow: from a captured ask to a closed package, through bin/wl', () => {
  const s = setup();
  let r = wl(s, ['add', 'Ship the parser with tests, and nice error messages.', '--source', 'manual']);
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'A-1 captured (manual, unsorted).']);
  r = wl(s, ['new', 'Parser', '--from', 'A-1']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^WP-1 "Parser" created \(active, owned by this session\)\. A-1 sorted into it\./);
  r = wl(s, ['req', 'WP-1', 'parses numbers', '--check', 'node -e "process.exit(0)"', '--accept', 'numbers round-trip']);
  // WP-2/R2: a check declared here runs once, now, and its baseline is the second line
  assert.equal(r.stdout.split('\n')[0], 'WP-1/R1 added: parses numbers [check: node -e "process.exit(0)"]');
  assert.match(r.stdout, /\nBaseline: already passing \(exit 0, /);
  r = wl(s, ['req', 'WP-1', 'error messages name the line']);
  assert.equal(r.stdout.trim(), 'WP-1/R2 added: error messages name the line');
  r = wl(s, ['req', 'WP-1', 'benchmarks', '--optional']);
  assert.equal(r.stdout.trim(), 'WP-1/R3 added (optional): benchmarks');

  r = wl(s, ['status']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /WP-1 "Parser" — active, this session/);
  assert.match(r.stdout, /R1 open +parses numbers/);
  assert.match(r.stdout, /R3 open \(optional\) +benchmarks/);

  assert.equal(wl(s, ['start', 'R1']).stdout.trim(), 'WP-1/R1 doing.');
  assert.equal(wl(s, ['start', 'R1']).stdout.trim(), 'WP-1/R1 is already doing (no change).');
  assert.match(wl(s, ['done', 'R1']).stdout, /^WP-1\/R1 implemented\. Verify it: wl verify WP-1\/R1 --run/);
  r = wl(s, ['verify', 'R1', '--run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^WP-1\/R1 verified: node -e "process\.exit\(0\)" exited 0 in \d+ ms, on snapshot [0-9a-f]{12} of the code\./);
  r = wl(s, ['verify', 'R2', '--how', 'inspected', '--what', 'read three error messages']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /WP-1\/R2 verified \(inspected only, not tested\)/);

  r = wl(s, ['close', 'WP-1']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^WP-1 closed\./);
  assert.match(r.stdout, /\| R1 \| verified \| tested: node -e "process\.exit\(0\)" → exit 0 \(\d+ ms\), exit code only, tree current \|/);
  assert.match(r.stdout, /\| R2 \| verified \| inspected only: read three error messages \|/);
  assert.match(r.stdout, /\| R3 \(optional\) \| open \|/);

  const j = JSON.parse(wl(s, ['status', '--json', '--all']).stdout);
  assert.equal(j.packages[0].id, 'WP-1');
  assert.equal(j.packages[0].state, 'done');
  assert.equal(j.session, S1);
  const md = wl(s, ['render', '--md']).stdout;
  assert.match(md, /^# Work ledger/);
  assert.match(md, /## WP-1 "Parser" \(done\)/);
  const L = readLedger(s.p);
  assert.equal(L.sessions[S1].pid, 999993, 'the CLI records the caller process');
});

// the owner's message, captured the way it really arrives: through the prompt hook
// review round 2: the host also records the typed event in the session's transcript, which is
// what confirms the words (hook input alone never authorises)
const ownerSays = (s, text, pid = '999993') => {
  const t = hostTranscript(s.repo, S1);
  const r = runWl(['hook', 'prompt'], {
    cwd: s.repo,
    env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: pid },
    input: JSON.stringify({ session_id: S1, cwd: s.repo, transcript_path: t, hook_event_name: 'UserPromptSubmit', prompt: text }),
  });
  typedEvent(t, text);
  return r;
};

test('CLI: refusals exit 1 with the fix on stderr', () => {
  const s = setup();
  ownerSays(s, 'Build it. Skip the docs for now.');
  wl(s, ['new', 'Thing', '--from', 'A-1']);
  wl(s, ['req', 'WP-1', 'docs']);
  let r = wl(s, ['done', 'R9']);
  assert.deepEqual([r.code, r.stdout], [1, '']);
  assert.match(r.stderr, /^wl: no R9 in WP-1/);
  r = wl(s, ['defer', 'R1']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /owner's words/);
  r = wl(s, ['defer', 'R1', '--owner', 'Skip the docs for now']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /WP-1\/R1 deferred \(owner: "Skip the docs for now", A-1\)/);
  r = wl(s, ['req', 'WP-1', 'more'], { CLAUDE_CODE_SESSION_ID: S2, CLAUDE_PID: '999994' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /belongs to session 11111111.*wl claim WP-1/);
  r = wl(s, ['claim', 'WP-1'], { CLAUDE_CODE_SESSION_ID: S2, CLAUDE_PID: '999993' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /WP-1 claimed from session 11111111 \(same process\)/);
  r = wl(s, ['bogus']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown command "bogus"/);
});

test("CLI: words an agent typed itself never count as the owner's", () => {
  const s = setup();
  ownerSays(s, 'Build the importer and its docs.');
  wl(s, ['new', 'Importer', '--from', 'A-1']);
  wl(s, ['req', 'WP-1', 'docs']);
  wl(s, ['add', 'skip the docs for this release', '--source', 'manual']);
  const r = wl(s, ['defer', 'R1', '--owner', 'skip the docs for this release']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not in any captured owner message/);
  // Review round 1 (P1): a review-page record typed in with wl add no longer counts either;
  // it counts only when the hook path imports it (wl hook import, tested in review1.test.js)
  wl(s, ['add', 'Docs can wait until the next release.', '--source', 'review-page', '--ref', 'rp-42']);
  const no = wl(s, ['defer', 'R1', '--owner', 'Docs can wait until the next release']);
  assert.equal(no.code, 1);
  // another session cannot silence this session's ask while its process runs
  // (the test runner's own pid stands in for a live Claude process)
  ownerSays(s, 'Also add a progress bar to the importer.', String(process.pid));
  const other = wl(s, ['sort', 'A-4', '--ack', 'not needed'], { CLAUDE_CODE_SESSION_ID: S2, CLAUDE_PID: '999995' });
  assert.equal(other.code, 1);
  assert.match(other.stderr, /captured in session 11111111/);
});

test('CLI: a check runs where it was declared, not at the repo root (the eval sandbox case)', () => {
  const s = setup();
  const work = path.join(s.repo, 'cwd'); // like the eval: the repo root is one level above the work dir
  fs.mkdirSync(path.join(work, 'notes'), { recursive: true });
  const at = (dir, args) => runWl(args, { cwd: dir, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S1, CLAUDE_PID: '999993' } });
  at(work, ['new', 'Notes']);
  at(work, ['req', 'WP-1', 'alpha note', '--check', 'grep -qx alpha notes/alpha.txt']);
  fs.writeFileSync(path.join(work, 'notes', 'alpha.txt'), 'alpha\n');
  const r = at(work, ['verify', 'R1', '--run']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // the same check run from the repo root still means the work dir
  const again = at(s.repo, ['verify', 'R1', '--run']);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  const L = readLedger(s.p);
  assert.equal(L.packages[0].requirements[0].check_dir, 'cwd');
  assert.equal(L.packages[0].requirements[0].evidence.at(-1).run.dir, work);
  // a check declared by the first --run from the work dir is bound the same way
  at(work, ['req', 'WP-1', 'bravo note']);
  fs.writeFileSync(path.join(work, 'notes', 'bravo.txt'), 'bravo\n');
  assert.equal(at(work, ['verify', 'R2', '--run', 'grep -qx bravo notes/bravo.txt']).code, 0);
  assert.equal(at(s.repo, ['verify', 'R2', '--run']).code, 0);
});

test('CLI: a failing check exits 1 and is not verified', () => {
  const s = setup();
  wl(s, ['new', 'Tests']);
  wl(s, ['req', 'WP-1', 'suite passes', '--check', 'node -e "console.log(\'2 failing\'); process.exit(3)"']);
  const r = wl(s, ['verify', 'R1', '--run']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /^WP-1\/R1 NOT verified: .* exited 3 in \d+ ms\./);
  assert.match(r.stdout, /2 failing/);
  assert.equal(readLedger(s.p).packages[0].requirements[0].state, 'open');
  const x = wl(s, ['verify', 'R1', '--run', 'true']);
  assert.equal(x.code, 1);
  assert.match(x.stdout, /recorded as extra evidence; it is not the declared check/);
});

test('CLI: feedback, stats, help, and running outside git', () => {
  const s = setup();
  let r = wl(s, ['feedback', 'false-block', 'it blocked while I was waiting on a build']);
  assert.equal(r.code, 0);
  assert.match(wl(s, ['stats']).stdout, /Gate: 0 blocks, 0 yields, 1 false-block reports/);
  r = wl(s, ['help']);
  assert.equal(r.code, 0);
  for (const c of ['status', 'new', 'req', 'sort', 'add', 'start', 'done', 'verify', 'wait', 'block', 'defer', 'cancel', 'pause', 'claim', 'handoff', 'close', 'render', 'stats', 'feedback', 'hook']) {
    assert.match(r.stdout, new RegExp(`\\bwl ${c}\\b`), c);
  }
  const d = tmpDir();
  const o = runWl(['add', 'outside git'], { cwd: d, env: { WL_CMD: 'wl' } });
  assert.equal(o.code, 0);
  assert.ok(fs.existsSync(path.join(d, '.agent-ledger', 'ledger.json')));
});
