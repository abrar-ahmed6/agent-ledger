// Tests for three items of Fable's later list, on the review and status code.
//
// WP-5/R6, review verdicts as a schema. schemas/review-verdict.schema.json describes a reviewer's verdict
// (Yes or No, the tree it names, findings with a severity P1 to P3, file, line, summary and repro), so
// `codex exec --output-schema` and `claude -p --json-schema` can produce it. `wl verify WP-n --how
// independent --verdict-file <json>` reads and validates such a file and records the verdict, the tree
// and the counts by severity with the review; --by, --what and --snapshot work as before. `wl stats`
// shows the review yield. An invalid file is refused, saying why.
//
// WP-5/R7, review rules read from the package base. `wl render --review WP-n` quotes docs/review-rules.md
// as it was at the package's base commit; if it changed since, the brief says so and still shows the
// base version, so a package can't soften its own review rules. With no base, or no file at the base,
// the brief says so.
//
// WP-5/R8, evals re-run when rules, hooks or the skill change. `wl status` notes when rules/engineering.md,
// the hook wiring (.claude/settings.json, plugin/hooks/hooks.json) or the skill (skills/work-ledger/)
// differ from what they were at the last recorded eval run (the newest docs/evals/*.json, by the commit
// that added or last changed it), naming the files and the evals to re-run. `wl escape E-n --fix …`
// reminds the agent to add an eval case for the escape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, tmpDir, runWl, hostTranscript, typedEvent, ROOT } from './helpers.js';

const S = '29292929-aaaa-4aaa-8aaa-000000000029';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999929' };
const wl = (repo, ...args) => runWl(args, { cwd: repo, env: ENV });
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
function commitAll(repo, msg = 'change') {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD');
}
/** One requirement, done and verified by inspection. */
function finish(repo, pkg = 'WP-1') {
  ok(wl(repo, 'req', pkg, 'the change'));
  ok(wl(repo, 'done', `${pkg}/R1`));
  ok(wl(repo, 'verify', `${pkg}/R1`, '--how', 'inspected', '--what', 'read the diff'));
}
const SNAPSHOT = /Snapshot under review: tree `([0-9a-f]{40,64})`/;
const NAMED = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}\+[0-9a-f]{12,24})`/; // the whole id, with the hash of git's config file and hooks (WP-10/R14)
/** The brief of `pkg`, and the snapshot it names. */
function brief(repo, pkg = 'WP-1') {
  const b = ok(wl(repo, 'render', '--review', pkg)).stdout;
  const m = SNAPSHOT.exec(b);
  assert.ok(m, `the brief names the snapshot under review:\n${b}`);
  return { b, tree: m[1], id: NAMED.exec(b)?.[1] };
}
const ledger = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const reviews = (repo, i = 0) => ledger(repo).packages[i].evidence?.filter((e) => e.how === 'independent') ?? [];
const finding = (severity, extra = {}) => ({ severity, file: 'lib/gate.js', line: 12, summary: `a ${severity} finding`, repro: 'node --test tests/gate.test.js', ...extra });
/** A verdict file outside the repository (so writing it doesn't change the code under review); its path. */
function verdictFile(obj) {
  const f = path.join(tmpDir('wl-r6-verdict-'), 'verdict.json');
  fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
  return f;
}
/** A repository with a gate file changed in a package that is done but for its review. */
function reviewable() {
  const repo = gitRepo('wl-r6-');
  write(repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n' });
  commitAll(repo, 'base');
  ok(wl(repo, 'new', 'Gate'));
  write(repo, { 'lib/gate.js': 'gate 2\n' });
  finish(repo);
  return repo;
}
const record = (repo, pkg, ...extra) => wl(repo, 'verify', pkg, '--how', 'independent', '--by', 'codex', '--what', 'findings accepted with their reasons', ...extra);

// ---------- R6 ----------

test('R6 schemas/review-verdict.schema.json describes a verdict: Yes or No, the tree named, findings with severity P1 to P3, file, line, summary and repro', () => {
  const file = path.join(ROOT, 'schemas', 'review-verdict.schema.json');
  assert.ok(fs.existsSync(file), 'schemas/review-verdict.schema.json exists');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.type, 'object');
  assert.deepEqual(s.properties.verdict.enum, ['Yes', 'No']);
  assert.equal(s.properties.tree.type, 'string');
  assert.equal(s.properties.findings.type, 'array');
  const item = s.properties.findings.items;
  assert.deepEqual(item.properties.severity.enum, ['P1', 'P2', 'P3']);
  assert.deepEqual(Object.keys(item.properties).sort(), ['file', 'line', 'repro', 'severity', 'summary']);
  // what `codex exec --output-schema` needs of a schema: every property required, no others allowed
  assert.deepEqual([...s.required].sort(), ['findings', 'tree', 'verdict']);
  assert.equal(s.additionalProperties, false);
  assert.deepEqual([...item.required].sort(), ['file', 'line', 'repro', 'severity', 'summary']);
  assert.equal(item.additionalProperties, false);
});

test('R6 wl verify --how independent --verdict-file records the verdict, the tree and the counts by severity with the review; --by, --what and --snapshot work as before', () => {
  const repo = reviewable();
  const { tree, id } = brief(repo);
  // the tree the verdict names is the snapshot the reviewer saw: no --snapshot needed beside it
  const file = verdictFile({ verdict: 'Yes', tree: id, findings: [finding('P2'), finding('P3', { line: null }), finding('P2')] });
  const r = ok(record(repo, 'WP-1', '--verdict-file', file));
  assert.match(r.stdout, /^WP-1 independent review of snapshot [0-9a-f]{12} recorded\./);
  assert.match(r.stdout, /verdict Yes/i);
  assert.match(r.stdout, /0 P1, 2 P2, 1 P3/);
  const [e] = reviews(repo);
  assert.equal(e.by_ref, 'codex');
  assert.equal(e.what, 'findings accepted with their reasons');
  assert.equal(e.verdict.verdict, 'Yes');
  assert.equal(e.verdict.tree, tree);
  assert.deepEqual(e.verdict.findings, { P1: 0, P2: 2, P3: 1 });
  assert.equal(e.on.tree, tree, 'the review is bound to the code as before');
  // --snapshot beside it still works when both name the same tree, and is refused when they differ
  const again = ok(record(repo, 'WP-1', '--verdict-file', file, '--snapshot', id));
  assert.match(again.stdout, /recorded/);
  assert.equal(reviews(repo).length, 2);
  const other = git(repo, 'rev-parse', 'HEAD^{tree}');
  const no = record(repo, 'WP-1', '--verdict-file', file, '--snapshot', other);
  assert.equal(no.code, 1, no.stdout);
  assert.match(no.stderr, /--snapshot .* (?:and|but) the verdict file names? /);
  assert.equal(reviews(repo).length, 2, 'nothing recorded');
  // without a verdict file nothing changes: --snapshot is needed, and no verdict is recorded
  const plain = record(repo, 'WP-1');
  assert.equal(plain.code, 1);
  assert.match(plain.stderr, /--snapshot <tree id>/);
  ok(record(repo, 'WP-1', '--snapshot', id));
  assert.equal(reviews(repo).at(-1).verdict, undefined);
});

test('R6 wl stats shows the review yield: reviews, verdicts, and findings by severity', () => {
  const repo = reviewable();
  assert.match(ok(wl(repo, 'stats')).stdout, /^Reviews: 0 independent reviews recorded$/m);
  const { tree, id } = brief(repo);
  ok(record(repo, 'WP-1', '--verdict-file', verdictFile({ verdict: 'No', tree: id, findings: [finding('P1'), finding('P2'), finding('P2')] })));
  ok(record(repo, 'WP-1', '--verdict-file', verdictFile({ verdict: 'Yes', tree: id, findings: [finding('P3')] })));
  ok(record(repo, 'WP-1', '--snapshot', id)); // one with no verdict file
  assert.match(ok(wl(repo, 'stats')).stdout, /^Reviews: 3 independent reviews recorded, 2 with a verdict file \(1 Yes, 1 No\); findings: 1 P1, 2 P2, 1 P3$/m);
});

test('R6 an invalid verdict file is refused, saying why, and nothing is recorded', () => {
  const repo = reviewable();
  const { tree, id } = brief(repo);
  const good = { verdict: 'Yes', tree: id, findings: [finding('P2')] };
  const cases = [
    ['not JSON', '{"verdict": "Yes", ', /is not JSON/],
    ['not an object', '[]', /must be a JSON object/],
    ['a verdict that is neither Yes nor No', { ...good, verdict: 'Maybe' }, /verdict must be "Yes" or "No" \(it is "Maybe"\)/],
    ['no tree', { verdict: 'Yes', findings: [] }, /tree is missing/],
    ['findings that are no list', { ...good, findings: 'none' }, /findings must be a list/],
    ['a severity that is not P1, P2 or P3', { ...good, findings: [finding('P2'), finding('P4')] }, /findings\[1\]\.severity must be "P1", "P2" or "P3" \(it is "P4"\)/],
    ['a finding with no repro', { ...good, findings: [{ severity: 'P1', file: 'lib/gate.js', line: 3, summary: 'x' }] }, /findings\[0\]\.repro is missing/],
    ['a line that is no number', { ...good, findings: [finding('P1', { line: 'twelve' })] }, /findings\[0\]\.line must be a whole number or null/],
    ['a property the schema does not have', { ...good, approved: true }, /"approved" is not in the schema/],
  ];
  for (const [name, content, why] of cases) {
    const r = record(repo, 'WP-1', '--verdict-file', verdictFile(content));
    assert.equal(r.code, 1, `${name}: ${r.stdout}`);
    assert.match(r.stderr, /verdict file/, name);
    assert.match(r.stderr, why, name);
  }
  const missing = record(repo, 'WP-1', '--verdict-file', path.join(tmpDir('wl-r6-none-'), 'nothing.json'));
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no verdict file at /);
  // a valid file that names another tree than the code as it is: the snapshot rule refuses it, as --snapshot's
  write(repo, { 'lib/gate.js': 'gate 3, after the review\n' });
  const stale = record(repo, 'WP-1', '--verdict-file', verdictFile(good));
  assert.equal(stale.code, 1, stale.stdout);
  assert.match(stale.stderr, /the code changed since the brief named tree/);
  assert.equal(reviews(repo).length, 0, 'nothing recorded');
});

test("R6 a review recorded with a verdict file saying No doesn't satisfy wl close or the Stop's review hold, nor does a review with no verdict file after it; a Yes with no P1 or P2 does", () => {
  // the hooks run in this session: its transcript is outside the tree
  const repo = gitRepo('wl-r6-no-');
  write(repo, { '.wl-consequential': 'lib/\n', 'lib/gate.js': 'gate 1\n' });
  commitAll(repo, 'base');
  const transcript = path.join(repo, '.transcript.jsonl');
  fs.writeFileSync(transcript, '');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.transcript.jsonl\n');
  const HS = '29292929-bbbb-4bbb-8bbb-000000000029';
  const env = { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999930' };
  const hook = (event, name, patch = {}) => ok(runWl(['hook', event], { cwd: repo, env, input: JSON.stringify({ session_id: HS, transcript_path: transcript, cwd: repo, hook_event_name: name, ...patch }) }));
  const cli = (...args) => runWl(args, { cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: HS } });
  const reply = () => fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: `r6-${Math.random()}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  const stop = () => {
    reply();
    const r = hook('stop', 'Stop', { stop_hook_active: true, background_tasks: [] });
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
  const rec = (...extra) => cli('verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'see the verdict', ...extra);
  const review = () => JSON.parse(ok(cli('status', '--json')).stdout).packages[0].review;
  hook('session-start', 'SessionStart', { source: 'startup' });
  ok(cli('new', 'Gate'));
  ok(cli('req', 'WP-1', 'the change'));
  write(repo, { 'lib/gate.js': 'gate 2\n' });
  ok(cli('done', 'WP-1/R1'));
  ok(cli('verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
  const tree = NAMED.exec(ok(cli('render', '--review', 'WP-1')).stdout)[1];

  // a No: recorded, said plainly, and not the review the package needs
  let r = ok(rec('--verdict-file', verdictFile({ verdict: 'No', tree, findings: [finding('P1'), finding('P2')] })));
  assert.match(r.stdout, /verdict No, with 1 P1, 1 P2, 0 P3\. A No doesn't count as the review wl close needs/);
  assert.equal(review().state, 'no');
  assert.match(ok(cli('status')).stdout, /it said No \(codex, [^)]*\): said No in its verdict file \(1 P1, 1 P2, 0 P3\)/);
  r = cli('close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout + r.stderr, /its independent review \(codex, [^)]*\) said No in its verdict file \(1 P1, 1 P2, 0 P3\), so it doesn't count/);
  let s = stop();
  assert.equal(s.decision, 'block', JSON.stringify(s));
  assert.match(s.reason, /WP-1 needs an independent review: .*said No in its verdict file/);

  // a later Yes on the same code counts; and a No after it takes that away again: the newest review of the code decides
  ok(rec('--verdict-file', verdictFile({ verdict: 'Yes', tree, findings: [finding('P3')] })));
  assert.equal(review().state, 'current');
  assert.equal(stop().decision, undefined);
  ok(rec('--verdict-file', verdictFile({ verdict: 'No', tree, findings: [finding('P1')] })));
  assert.equal(review().state, 'no');
  // a review with no verdict file is the agent's word: it doesn't take the place of that No on the same code
  // (WP-13/R2; tests/review34-verdict-standing.test.js), and a Yes with no P1 or P2 does
  ok(rec('--snapshot', tree));
  assert.equal(review().state, 'no');
  assert.equal(cli('close', 'WP-1').code, 1);
  assert.equal(stop().decision, 'block');
  ok(rec('--verdict-file', verdictFile({ verdict: 'Yes', tree, findings: [finding('P3')] })));
  assert.equal(review().state, 'current');
  r = ok(cli('close', 'WP-1'));
  assert.match(r.stdout, /closed/i);
});

// ---------- R7 ----------

const RULES_V1 = '# Review rules\n\n- Read-only: change no file.\n- Report P1 and P2 problems, with a failing command.\n';
/** The "## Review rules" section of a brief: from its heading to the next one. */
function rulesSection(b) {
  const at = b.indexOf('\n## Review rules');
  assert.ok(at >= 0, `a "## Review rules" section in:\n${b}`);
  const end = b.indexOf('\n## ', at + 1);
  return b.slice(at + 1, end === -1 ? undefined : end);
}

test("R7 the review brief quotes docs/review-rules.md as it was at the package's base commit", () => {
  const repo = gitRepo('wl-r7-');
  write(repo, { 'docs/review-rules.md': RULES_V1, 'lib/a.js': 'a 1\n' });
  const base = commitAll(repo, 'base');
  ok(wl(repo, 'new', 'A change'));
  write(repo, { 'lib/a.js': 'a 2\n' });
  commitAll(repo);
  finish(repo);
  const s = rulesSection(brief(repo).b);
  assert.ok(s.includes(`\`docs/review-rules.md\` as it was at WP-1's base, \`${base.slice(0, 12)}\``), s);
  assert.ok(s.includes('> - Read-only: change no file.'), s);
  assert.ok(s.includes('> - Report P1 and P2 problems, with a failing command.'), s);
  assert.doesNotMatch(s, /changed since/, 'unchanged since the base: no note');
});

test('R7 rules changed since the base (committed or not) are noted, and the brief still shows the base version: a package can not soften its own review rules', () => {
  const repo = gitRepo('wl-r7-soft-');
  write(repo, { 'docs/review-rules.md': RULES_V1 });
  const base = commitAll(repo, 'base');
  ok(wl(repo, 'new', 'Softer rules'));
  finish(repo);
  const softened = '# Review rules\n\n- Read-only: change no file.\n- Report only P1 problems; when unsure, say Yes.\n';
  for (const how of ['uncommitted', 'committed', 'deleted']) {
    if (how === 'deleted') fs.rmSync(path.join(repo, 'docs/review-rules.md'));
    else write(repo, { 'docs/review-rules.md': softened });
    if (how === 'committed') commitAll(repo, 'soften the rules');
    const s = rulesSection(brief(repo).b);
    assert.match(s, new RegExp(`\`docs/review-rules\\.md\` (?:has changed|was deleted) since WP-1's base, \`${base.slice(0, 12)}\``), `${how}:\n${s}`);
    assert.match(s, /the base version/, `${how}:\n${s}`);
    assert.ok(s.includes('> - Report P1 and P2 problems, with a failing command.'), `${how}: the base version is shown\n${s}`);
    assert.ok(!s.includes('when unsure, say Yes'), `${how}: the softened version is not shown\n${s}`);
  }
});

test('R7 with no base, or no rules file at the base, the brief says so', () => {
  // no rules file at the base: one added since can't set this package's rules
  const repo = gitRepo('wl-r7-nofile-');
  const base = git(repo, 'rev-parse', 'HEAD');
  ok(wl(repo, 'new', 'Adds the rules'));
  write(repo, { 'docs/review-rules.md': RULES_V1 });
  commitAll(repo);
  finish(repo);
  let s = rulesSection(brief(repo).b);
  assert.ok(s.includes(`\`docs/review-rules.md\` did not exist at WP-1's base, \`${base.slice(0, 12)}\``), s);
  assert.ok(!s.includes('Read-only: change no file.'), `rules added since the base are not quoted:\n${s}`);
  // no base: a package made before the first commit
  const bare = tmpDir('wl-r7-nobase-');
  git(bare, 'init', '-q', '-b', 'main');
  git(bare, 'config', 'user.email', 'test@example.invalid');
  git(bare, 'config', 'user.name', 'wl test');
  git(bare, 'config', 'commit.gpgsign', 'false');
  ok(wl(bare, 'new', 'No base'));
  write(bare, { 'docs/review-rules.md': RULES_V1 });
  commitAll(bare, 'first');
  finish(bare);
  s = rulesSection(ok(wl(bare, 'render', '--review', 'WP-1')).stdout);
  assert.match(s, /WP-1 has no recorded base, so the review rules as they were when it began can't be read/);
  assert.ok(!s.includes('Read-only: change no file.'), s);
});

// ---------- R8 ----------

const EVALS = /^Evals:/m;
/** A repository like agent-ledger: the rules, the hook wiring, the skill and one recorded eval run, committed. */
function evalRepo() {
  const repo = gitRepo('wl-r8-');
  write(repo, {
    'rules/engineering.md': '# Engineering rules\n',
    '.claude/settings.json': '{}\n',
    'plugin/hooks/hooks.json': '{}\n',
    'skills/work-ledger/SKILL.md': '# Work ledger\n',
    'skills/work-ledger/reference/gate.md': '# Gate\n',
    'docs/evals/multiturn-1.json': '{"kind":"wl-multiturn-ab"}\n',
    'lib/a.js': 'a 1\n',
  });
  commitAll(repo, 'base, with an eval run');
  return repo;
}
const status = (repo) => ok(wl(repo, 'status')).stdout;

test('R8 wl status notes when the rules, the hook wiring or the skill changed after the last recorded eval run, naming the files and the evals to re-run', () => {
  const repo = evalRepo();
  const evalCommit = git(repo, 'rev-parse', 'HEAD');
  assert.doesNotMatch(status(repo), EVALS, 'nothing changed since the eval run');
  // a change elsewhere is not the evals' business
  write(repo, { 'lib/a.js': 'a 2\n', 'docs/notes.md': 'notes\n' });
  commitAll(repo);
  assert.doesNotMatch(status(repo), EVALS);
  // the rules (committed), a skill file (not committed) and the plugin's hook wiring (committed)
  write(repo, { 'rules/engineering.md': '# Engineering rules\n\n- A new rule.\n', 'plugin/hooks/hooks.json': '{"hooks":{}}\n' });
  commitAll(repo, 'rules and hooks');
  write(repo, { 'skills/work-ledger/reference/gate.md': '# Gate\n\nMore.\n' });
  let out = status(repo);
  const line = out.split('\n').find((l) => EVALS.test(l));
  assert.ok(line, `an "Evals:" line in:\n${out}`);
  assert.ok(line.includes('plugin/hooks/hooks.json, rules/engineering.md, skills/work-ledger/reference/gate.md'), line);
  assert.match(line, /changed after the last recorded eval run/);
  assert.ok(line.includes(`docs/evals/multiturn-1.json, commit ${evalCommit.slice(0, 12)}`), line);
  assert.ok(line.includes('scripts/e2e-multiturn.mjs') && line.includes('scripts/eval.sh'), `the evals to re-run: ${line}`);
  assert.doesNotMatch(line, /\.claude\/settings\.json|SKILL\.md/, 'only the files that changed');
  // --json carries it too
  const j = JSON.parse(ok(wl(repo, 'status', '--json')).stdout);
  assert.deepEqual(j.evals_stale.files, ['plugin/hooks/hooks.json', 'rules/engineering.md', 'skills/work-ledger/reference/gate.md']);
  assert.equal(j.evals_stale.eval, 'docs/evals/multiturn-1.json');
  // a newer eval run, recorded on the code as it is, clears the note
  write(repo, { 'docs/evals/multiturn-2.json': '{"kind":"wl-multiturn-ab"}\n' });
  commitAll(repo, 'eval re-run');
  assert.doesNotMatch(status(repo), EVALS);
  assert.equal(JSON.parse(ok(wl(repo, 'status', '--json')).stdout).evals_stale, null);
  // and the hook settings after that one: measured from the newest run, not the first
  write(repo, { '.claude/settings.json': '{"hooks":{}}\n' });
  out = status(repo);
  const again = out.split('\n').find((l) => EVALS.test(l));
  assert.ok(again && again.includes('.claude/settings.json') && again.includes('docs/evals/multiturn-2.json'), out);
  assert.doesNotMatch(again, /rules\/engineering\.md/, 'what the newer run covered is not named again');
});

test('R8 a project with no recorded eval run gets no note', () => {
  const repo = gitRepo('wl-r8-none-');
  write(repo, { 'rules/engineering.md': '# Engineering rules\n', '.claude/settings.json': '{}\n' });
  commitAll(repo);
  write(repo, { 'rules/engineering.md': '# Engineering rules, changed\n' });
  assert.doesNotMatch(status(repo), EVALS);
});

test('R8 wl escape E-n --fix reminds the agent to add an eval case for the escape', () => {
  const repo = gitRepo('wl-r8-escape-');
  // an escape's fix is the requirement tied to it, red before the fix and verified after (WP-5/R12,
  // WP-13/R12): the reminder comes with that; a fix said in words is refused, and gives none
  const OK = 'A reworded rule is enough for these, close them.';
  const t = hostTranscript(repo, S);
  ok(runWl(['hook', 'prompt'], {
    cwd: repo, env: { WL_CMD: 'wl', WL_FORCE_ATTENDED: '1', CLAUDE_PID: ENV.CLAUDE_PID },
    input: JSON.stringify({ session_id: S, cwd: repo, transcript_path: t, hook_event_name: 'UserPromptSubmit', prompt: OK }),
  }));
  typedEvent(t, OK);
  const land = (file, req) => {
    fs.writeFileSync(path.join(repo, file), 'yes\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', file);
    ok(wl(repo, 'done', req));
    assert.match(ok(wl(repo, 'verify', req, '--run')).stdout, /red → green/);
  };
  const open = ok(wl(repo, 'escape', 'a requirement was marked done with its check failing'));
  assert.doesNotMatch(open.stdout, /eval case/, 'no fix yet: nothing to add a case for');
  // the escape's own requirement, tied to it, with a check recorded red
  ok(wl(repo, 'new', 'Escapes', '--from', 'A-1'));
  assert.match(ok(wl(repo, 'req', 'WP-1', 'wl done refuses while the declared check last failed', '--check', 'test -f e1.fixed', '--escape', 'E-1')).stdout, /^Baseline: red/m);
  // a fix said in words is refused, on the owner's words too: no reminder
  const refused = wl(repo, 'escape', 'E-1', '--fix', 'wl done refuses while the declared check last failed', '--owner', OK);
  assert.equal(refused.code, 1, refused.stdout);
  assert.doesNotMatch(refused.stdout + refused.stderr, /eval case/);
  land('e1.fixed', 'R1');
  const fixed = ok(wl(repo, 'escape', 'E-1', '--fix', 'WP-1/R1'));
  assert.match(fixed.stdout, /^E-1 fixed, /);
  assert.match(fixed.stdout, /add an eval case for E-1/i);
  assert.match(fixed.stdout, /plugin\/evals\//);
  // a second escape, fixed the same way: the same reminder
  ok(wl(repo, 'escape', 'an ask was dropped after a restart'));
  assert.match(ok(wl(repo, 'req', 'WP-1', 'the sweep reads the replaced session', '--check', 'test -f e2.fixed', '--escape', 'E-2')).stdout, /^Baseline: red/m);
  land('e2.fixed', 'R2');
  const both = ok(wl(repo, 'escape', 'E-2', '--fix', 'WP-1/R2'));
  assert.match(both.stdout, /add an eval case for E-2/i);
});
