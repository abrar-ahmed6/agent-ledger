// Tests for WP-13/R2, from Codex's round 17 (2 Dec; finding 2, both runs): a review with a standing P1 or
// P2 can count as the review a consequential package needs.
//
// A verdict file that says Yes and lists a P1 or a P2 passes validation (lib/verdict.js) and satisfies
// coveringReview (lib/gate.js): only an explicit No was kept from counting. And a later record with no
// verdict file, on the same code, displaced a matching No: the declared test (review29, "a review with no
// verdict file counts as it always did") closed on exactly that sequence, though the newest verdict there
// is said No.
//
// So: a Yes that lists a P1 or a P2 is recorded, as a No is, and doesn't count (a Yes with P3s only, or
// with none, does); and a review
// recorded without a verdict file never takes the place of a verdict that doesn't count on the same code.
// Only a verdict that counts does: a clean Yes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, tmpDir, runWl } from './helpers.js';

const S = '34343434-aaaa-4aaa-8aaa-000000000034';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999934' };
const wl = (cwd, ...args) => runWl(args, { cwd, env: ENV });
function ok(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}
function write(repo, files) {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), content);
  }
}
const NAMED = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}\+[0-9a-f]{12,24})`/;
/** A repository whose list names lib/, with a package that changes lib/gate.js, done but for its review; and the snapshot its brief names. */
function reviewable() {
  const repo = gitRepo('wl-r34v-');
  write(repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  ok(wl(repo, 'new', 'Gate'));
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  write(repo, { 'lib/gate.js': 'gate 2, edited\n' });
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  const m = NAMED.exec(ok(wl(repo, 'render', '--review', 'WP-1')).stdout);
  assert.ok(m, 'the brief names the snapshot under review');
  return { repo, id: m[1] };
}
const finding = (severity) => ({ severity, file: 'lib/gate.js', line: 12, summary: `a ${severity} finding`, repro: 'node --test tests/gate.test.js' });
/** A verdict file outside the repository (so writing it doesn't change the code under review); its path. */
function verdictFile(verdict, tree, severities) {
  const f = path.join(tmpDir('wl-r34v-verdict-'), 'verdict.json');
  fs.writeFileSync(f, JSON.stringify({ verdict, tree, findings: severities.map(finding) }, null, 2));
  return f;
}
const rec = (repo, ...extra) => wl(repo, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'see the verdict', ...extra);
const withVerdict = (repo, id, verdict, severities) => rec(repo, '--verdict-file', verdictFile(verdict, id, severities));
const review = (repo) => JSON.parse(ok(wl(repo, 'status', '--json')).stdout).packages[0].review;
const reviews = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8')).packages[0].evidence?.filter((e) => e.how === 'independent') ?? [];
/** The package still lacks its review: status doesn't call it current, and close is refused. */
function lacksReview(repo, what) {
  assert.notEqual(review(repo).state, 'current', `${what}: status must not show a review that covers the code`);
  const c = wl(repo, 'close', 'WP-1');
  assert.equal(c.code, 1, `${what}: close must be refused\n${c.stdout}`);
  assert.match(c.stdout + c.stderr, /independent review/, what);
}
for (const sev of ['P1', 'P2']) {
  test(`R2 a verdict that says Yes and lists a ${sev} doesn't count: status shows no covering review and close is refused`, () => {
    const { repo, id } = reviewable();
    // recorded, as a No is, and said not to count
    const r = ok(withVerdict(repo, id, 'Yes', [sev, 'P3']));
    assert.equal(reviews(repo).length, 1);
    lacksReview(repo, `a Yes with a ${sev}`);
    assert.match(r.stdout, /doesn't count as the review wl close needs/, r.stdout);
  });
}

test('R2 the control: a Yes with P3s only, or with no findings, counts, and the package closes', () => {
  for (const severities of [['P3', 'P3'], []]) {
    const { repo, id } = reviewable();
    ok(withVerdict(repo, id, 'Yes', severities));
    assert.equal(review(repo).state, 'current');
    ok(wl(repo, 'close', 'WP-1'));
  }
});

test("R2 a review recorded without a verdict file doesn't displace a No on the same code: close stays refused, and says the review said No", () => {
  const { repo, id } = reviewable();
  ok(withVerdict(repo, id, 'No', ['P1']));
  assert.equal(review(repo).state, 'no');
  ok(rec(repo, '--snapshot', id)); // nothing changed, no new verdict: the agent's word only
  assert.equal(reviews(repo).length, 2, 'both are recorded');
  assert.equal(review(repo).state, 'no', 'the No still stands');
  const c = wl(repo, 'close', 'WP-1');
  assert.equal(c.code, 1, c.stdout);
  assert.match(c.stdout + c.stderr, /said No in its verdict file \(1 P1, 0 P2, 0 P3\)/);
});

test("R2 nor does it displace a Yes that lists a P1: close stays refused", () => {
  const { repo, id } = reviewable();
  ok(withVerdict(repo, id, 'Yes', ['P1']));
  ok(rec(repo, '--snapshot', id));
  lacksReview(repo, 'a Yes with a P1, then a review with no verdict file');
});

test('R2 the control: a clean Yes after the No, on the same code, counts; and a review with no verdict file counts where no verdict on that code says otherwise', () => {
  const a = reviewable();
  ok(withVerdict(a.repo, a.id, 'No', ['P2']));
  ok(rec(a.repo, '--snapshot', a.id));
  ok(withVerdict(a.repo, a.id, 'Yes', ['P3']));
  assert.equal(review(a.repo).state, 'current');
  ok(wl(a.repo, 'close', 'WP-1'));
  const b = reviewable();
  ok(rec(b.repo, '--snapshot', b.id));
  assert.equal(review(b.repo).state, 'current');
  ok(wl(b.repo, 'close', 'WP-1'));
});

test("R2 a No on other code doesn't hold back a review with no verdict file of the code as it is", () => {
  const { repo, id } = reviewable();
  ok(withVerdict(repo, id, 'No', ['P1']));
  write(repo, { 'lib/gate.js': 'gate 3, the finding fixed\n' });
  const m = NAMED.exec(ok(wl(repo, 'render', '--review', 'WP-1')).stdout);
  ok(rec(repo, '--snapshot', m[1]));
  assert.equal(review(repo).state, 'current');
  ok(wl(repo, 'close', 'WP-1'));
});
