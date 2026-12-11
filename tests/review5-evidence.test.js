// Regression tests for review round 5 (docs/review-codex-round5.md), the evidence and storage
// half: the close predicate the Stop gate shares, legacy export evidence, a live edit at the
// close decision, what git can hide from a fingerprint, single-winner lock recovery, an
// unterminated secret, the manual-hook signal in wl audit, and the two-of-five grader. Each
// test failed on the code before its fix. Every wait is bounded and every child is killed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import * as store from '../lib/store.js';
import * as evidence from '../lib/evidence.js';
import { newPackage, addReq } from '../lib/model.js';
import { gitRepo, git, runWl, tmpDir } from './helpers.js';

const S = 'sess-r5-evidence';
const ctx = () => ({ session: S, pid: 101, now: Date.now() });
const wlIn = (repo, session = S) => (args, env = {}) => runWl(args, { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: session, ...env } });
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const realBin = (name) => {
  for (const d of String(process.env.PATH).split(path.delimiter)) {
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (!f.includes('wl-shim')) return f; } catch { /* next */ }
  }
  throw new Error(`no ${name} on PATH`);
};
/** PATH with a `git` that runs `pre` (shell) before the real git, and `post` after it (git's exit code kept). */
function gitShim(pre, post = '') {
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${pre}\n${realBin('git')} "$@"\nrc=$?\n${post}\nexit $rc\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

/** A repo with WP-1/R1 (checked by `check`) set up in-process; returns the ledger paths too. */
function verifiedRepo(check = 'test -f README.md') {
  const repo = gitRepo();
  const p = store.ledgerPaths(store.resolveLedgerDir(repo, {}));
  store.update(p, (L) => {
    newPackage(L, ctx(), { title: 'Predicate' });
    addReq(L, ctx(), 'WP-1', { text: 'the readme is there', check });
  });
  return { repo, p, R1: () => store.readLedger(p).packages[0].requirements[0] };
}

// ---------- 8. one predicate for close and the Stop gate ----------

test('R5 close predicate: evidenceProblem says what close says about a verified requirement, and nothing about the others', () => {
  const { repo, p, R1 } = verifiedRepo();
  assert.equal(evidence.evidenceProblem(R1(), evidence.gitTree(repo, { exclude: [p.dir] })), '', 'not verified yet: its state gates it');
  assert.equal(evidence.verifyRun(p, ctx(), 'R1', undefined, { cwd: repo }).verified, true);
  assert.equal(evidence.evidenceProblem(R1(), evidence.gitTree(repo, { exclude: [p.dir] })), '');
  assert.match(evidence.evidenceProblem(R1(), null), /tree is unknown/);
  fs.appendFileSync(path.join(repo, 'README.md'), 'edited after the check\n');
  const now = evidence.gitTree(repo, { exclude: [p.dir] });
  const why = evidence.evidenceProblem(R1(), now);
  assert.match(why, /stale/);
  const close = evidence.closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(close.closed, false);
  assert.ok(close.problems.some((x) => x.includes(why)), `close says something else: ${close.problems.join(' | ')}`);
  // a pass on an older contract than the requirement's: no evidence for its current contract
  const R = { ...R1(), contract_v: (R1().contract_v ?? 1) + 1 };
  assert.match(evidence.evidenceProblem(R, now), /no evidence for its current contract/);
});

// ---------- 3. a pass an older wl made on an exported copy is no longer credited ----------

test('R5 upgrade: a format-1 pass on an exported copy satisfies neither close, Stop nor the report until a worktree run', async () => {
  const { report } = await import('../lib/report.js');
  const { repo, p, R1 } = verifiedRepo();
  assert.equal(evidence.verifyRun(p, ctx(), 'R1', undefined, { cwd: repo }).verified, true);
  // as round 3's wl recorded it where no worktree could be made: the same tree, an exported copy
  store.update(p, (L) => {
    L.version = 1;
    const ev = L.packages[0].requirements[0].evidence.at(-1);
    ev.run.checkout = 'export';
  });
  const current = evidence.gitTree(repo, { exclude: [p.dir] });
  assert.equal(R1().evidence.at(-1).run.tree, current.tree, 'on the current tree, so only how it ran is wrong');
  assert.match(evidence.evidenceProblem(R1(), current), /exported copy/);
  const close = evidence.closePackage(p, ctx(), 'WP-1', { cwd: repo });
  assert.equal(close.closed, false);
  assert.match(close.problems.join('\n'), /R1: .*exported copy/);
  const r = report(store.readLedger(p), current);
  assert.deepEqual([r.totals.verified_current, r.totals.uncredited], [0, 1]);
  assert.match(r.packages[0].requirements[0].line, /^WP-1\/R1 verified on an exported copy, not credited: /);
  // a fresh run on a worktree of the snapshot credits it again
  assert.equal(evidence.verifyRun(p, ctx(), 'R1', undefined, { cwd: repo }).verified, true);
  assert.equal(evidence.evidenceProblem(R1(), current), '');
  assert.equal(evidence.closePackage(p, ctx(), 'WP-1', { cwd: repo }).closed, true);
});

// ---------- 2. an edit while close decides, with HEAD unchanged ----------

test('R5 tree: an edit just after close reads a clean status is caught before the close is written', () => {
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Live edit']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the readme has its title', '--check', "grep -qx '# test repo' README.md"]).code, 0);
  assert.equal(wl(['verify', 'R1', '--run']).code, 0);
  // a normal edit lands just after close's first `git status` has returned clean; HEAD never moves
  const marker = path.join(tmpDir(), 'edited');
  const PATH = gitShim('', `if [ "$1" = status ] && [ ! -f ${JSON.stringify(marker)} ]; then : > ${JSON.stringify(marker)}; printf 'broken\\n' > ${JSON.stringify(path.join(repo, 'README.md'))}; fi`);
  const close = wl(['close', 'WP-1'], { PATH });
  assert.ok(fs.existsSync(marker), 'the edit happened during close');
  assert.equal(close.code, 1, `closed on code the check now fails:\n${close.stdout}`);
  assert.match(close.stdout, /changed while close decided/);
  assert.equal(ledgerOf(repo).packages[0].state, 'active');
});

// ---------- 1. what git hides from a fingerprint: index flags, and byte conversions ----------

const TITLE = "grep -qx '# test repo' README.md";

test('R5 hidden: an edit under assume-unchanged or skip-worktree counts by its real bytes, at close and at verify', () => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const repo = gitRepo();
    const wl = wlIn(repo);
    assert.equal(wl(['new', `Flag ${flag}`]).code, 0);
    assert.equal(wl(['req', 'WP-1', 'the readme has its title', '--check', TITLE]).code, 0);
    assert.equal(wl(['verify', 'R1', '--run']).code, 0);
    git(repo, 'update-index', flag, 'README.md');
    fs.writeFileSync(path.join(repo, 'README.md'), 'broken\n');
    assert.equal(git(repo, 'status', '--porcelain'), '', `${flag}: git status shows nothing`);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 1, `${flag}: closed on bytes the check fails:\n${close.stdout}`);
    assert.match(close.stdout, /R1: stale/);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 1, `${flag}: the check ran on the index's copy, not the file:\n${v.stdout}`);
    assert.equal(ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run.exit, 1);
    assert.equal(git(repo, 'ls-files', '-v', 'README.md')[0], flag === '--skip-worktree' ? 'S' : 'h', 'the real index keeps its flag');
  }
});

test('R5 hidden: in a sparse checkout, a file outside its patterns is absent from the snapshot, as it is from the checkout', () => {
  const repo = gitRepo();
  for (const d of ['in', 'out']) {
    fs.mkdirSync(path.join(repo, d));
    fs.writeFileSync(path.join(repo, d, 'f.txt'), `${d}\n`);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'two dirs');
  git(repo, 'sparse-checkout', 'set', 'in');
  assert.equal(fs.existsSync(path.join(repo, 'out', 'f.txt')), false, 'out/ is outside the sparse checkout');
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Sparse']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'out/f.txt is there', '--check', 'grep -qx out out/f.txt']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 1, `the check passed on a file the checkout does not have:\n${v.stdout}`);
  assert.equal(ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run.exit, 2);
});

/** A repo whose lines.txt (committed with LF) is checked by `check`, after `setup(repo)`. */
function bytesRepo(check, setup) {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, 'lines.txt'), 'one\ntwo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'lines');
  setup(repo);
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Bytes']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'lines.txt line endings', '--check', check]).code, 0);
  return { repo, wl };
}

test('R5 hidden: .git/info/attributes that makes the snapshot hold other bytes than the checkout refuses verify, saying why', () => {
  const { repo, wl } = bytesRepo("grep -q $'\\r' lines.txt", (r) => fs.writeFileSync(path.join(r, '.git', 'info', 'attributes'), 'lines.txt text eol=crlf\n'));
  assert.doesNotMatch(fs.readFileSync(path.join(repo, 'lines.txt'), 'utf8'), /\r/, 'the live file is LF');
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stderr, /lines\.txt[\s\S]*info\/attributes/);
  assert.notEqual(ledgerOf(repo).packages[0].requirements[0].state, 'verified');
  assert.equal(wl(['close', 'WP-1']).code, 1);
});

test('R5 hidden: bytes git normalizes are compared at close: a CRLF edit under text=auto makes the pass stale', () => {
  const { repo, wl } = bytesRepo("! grep -q $'\\r' lines.txt", (r) => {
    fs.writeFileSync(path.join(r, '.gitattributes'), '* text=auto\n');
    git(r, 'add', '.gitattributes');
    git(r, 'commit', '-qm', 'text=auto');
  });
  assert.equal(wl(['verify', 'R1', '--run']).code, 0, 'the same bytes in the snapshot and the checkout: verified');
  fs.writeFileSync(path.join(repo, 'lines.txt'), 'one\r\ntwo\r\n'); // normalized on the way in: git's tree is unchanged
  const tested = ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run.tree;
  assert.equal(evidence.gitTree(repo, { exclude: [path.join(repo, '.git', 'agent-ledger')] }).tree, tested);
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 1, `closed on bytes the check fails:\n${close.stdout}`);
  assert.match(close.stdout, /R1: .*bytes/);
});

test('R5 hidden: with core.fileMode=false a mode the checkout lacks is not credited', () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, 'run.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'an executable');
  git(repo, 'config', 'core.fileMode', 'false');
  fs.chmodSync(path.join(repo, 'run.sh'), 0o644);
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Modes']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'run.sh is executable', '--check', 'test -x run.sh']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stderr, /run\.sh[\s\S]*core\.fileMode/);
});

// ---------- 4. one recovery of a dead holder, whichever kind of lock it left ----------

async function waitFor(cond, what, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const STORE_URL = new URL('../lib/store.js', import.meta.url).href;
/** A `ps` that waits for WL_TEST_PS_GATE before answering; where ps can't run, it answers for the test runner's own pid only. */
function gatedPs() {
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  let real = '';
  try { real = realBin('ps'); } catch { /* none: only the fallback answers */ }
  fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
if [ -n "$WL_TEST_PS_GATE" ]; then
  : > "$WL_TEST_PS_GATE.waiting"
  i=0; while [ ! -f "$WL_TEST_PS_GATE" ] && [ $i -lt 1500 ]; do sleep 0.01; i=$((i+1)); done
fi
out=''; rc=127
if [ -n "${real}" ]; then out=$("${real}" "$@" 2>/dev/null); rc=$?; fi
if [ $rc -ne 0 ] && [ -n "$WL_TEST_PS_SELF_PID" ] && [ "$4" = "$WL_TEST_PS_SELF_PID" ]; then out="$WL_TEST_PS_SELF_LSTART"; rc=0; fi
[ $rc -eq 0 ] && printf '%s\\n' "$out"
exit $rc
`, { mode: 0o755 });
  return bin;
}
function lstart(ms) {
  const d = new Date(ms);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
}

test('R5 lock: six writers recovering one dead holder report exactly one recovery, for a legacy and a token-named lock, round after round', async () => {
  const PATH = `${gatedPs()}${path.delimiter}${process.env.PATH}`;
  const self = { WL_TEST_PS_SELF_PID: String(process.pid), WL_TEST_PS_SELF_LSTART: lstart(Math.round(performance.timeOrigin)) };
  for (const [round, kind] of ['owner', 'owner.dead-0000-4000-8000-000000000001', 'owner', 'owner.dead-0000-4000-8000-000000000002'].entries()) {
    const work = tmpDir();
    const dir = path.join(work, 'agent-ledger');
    const p = store.ledgerPaths(dir);
    store.update(p, (L) => { L.asks.push({ id: 'seed' }); });
    // the dead holder: this test's pid with another start time (the pid was reused)
    fs.mkdirSync(p.lock);
    const token = kind === 'owner' ? `dead-holder-r5-${round}` : kind.slice('owner.'.length);
    fs.writeFileSync(path.join(p.lock, kind), JSON.stringify({ pid: process.pid, start: 1000, token }));
    const gate = path.join(work, 'gate');
    const occ = JSON.stringify(path.join(work, 'inside'));
    const kids = [];
    try {
      for (let i = 1; i <= 6; i++) {
        const child = spawn(process.execPath, ['--input-type=module', '-e', `
          import fs from 'node:fs';
          import { ledgerPaths, update } from ${JSON.stringify(STORE_URL)};
          const p = ledgerPaths(${JSON.stringify(dir)});
          update(p, (L) => {
            try { fs.mkdirSync(${occ}); } catch { fs.writeFileSync(${JSON.stringify(path.join(work, 'overlap-'))} + process.pid, 'x'); }
            L.asks.push({ id: 'W${i}' });
          }, { waitMs: 20000, beforeRename: () => fs.rmSync(${occ}, { recursive: true, force: true }) });`], { env: { ...process.env, PATH, WL_TEST_PS_GATE: gate, ...self }, stdio: ['ignore', 'inherit', 'inherit'] });
        kids.push({ child, done: new Promise((r) => child.on('exit', (code) => r(code))) });
      }
      await waitFor(() => fs.existsSync(`${gate}.waiting`), 'the writers to judge the dead holder');
      await new Promise((r) => setTimeout(r, 400)); // let all six reach the same judgement
      fs.writeFileSync(gate, 'go');
      assert.deepEqual(await Promise.all(kids.map((k) => k.done)), [0, 0, 0, 0, 0, 0]);
    } finally {
      for (const k of kids) k.child.kill('SIGKILL');
    }
    assert.deepEqual(fs.readdirSync(work).filter((n) => n.startsWith('overlap-')), [], `${kind}: two writers were inside at once`);
    assert.deepEqual(store.readLedger(p).asks.map((a) => a.id).sort(), ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'seed']);
    const breaks = fs.readFileSync(p.errors, 'utf8').split('\n').filter((l) => /broke a stale lock/.test(l));
    assert.equal(breaks.length, 1, `${kind}, round ${round}: ${breaks.join('\n')}`);
  }
});

// ---------- 5. a value left open at the end of the output ----------

test('R5 secrets: a quoted secret left open at the end of the output never reaches the stored tail', async () => {
  const { mask } = await import('../lib/mask.js');
  const dir = tmpDir();
  for (const q of ['"', "'"]) {
    // a check interrupted inside the value: no closing quote before the output ends
    fs.writeFileSync(path.join(dir, 'print.mjs'), `process.stdout.write('progress\\nDB_PASSWORD=${q === '"' ? '\\"' : "\\'"}hunter2-synthetic-open\\nmore of it');`);
    const run = evidence.runCheck('node print.mjs', dir);
    assert.equal(run.exit, 0);
    assert.doesNotMatch(run.out_tail, /hunter2/, run.out_tail);
    assert.match(run.out_tail, /^progress\nDB_PASSWORD=«masked»/);
    // in parts as small as a byte, too
    const file = path.join(dir, 'out.log');
    fs.writeFileSync(file, `ok\nDB_PASSWORD=${q}hunter2-synthetic-open\nmore`);
    for (const chunk of [1, 3, 7]) assert.doesNotMatch(evidence.maskedTail(file, { chunk, keep: 1e9 }), /hunter2/);
    assert.doesNotMatch(mask(`DB_PASSWORD=${q}hunter2-synthetic-open`), /hunter2/);
  }
});

// ---------- 6. wl audit shows the hooks the agent ran itself ----------

test('R5 audit: wl audit lists the hook calls a session transcript shows the agent made itself, as a transcript signal', async () => {
  const { audit } = await import('../lib/audit.js');
  const repo = gitRepo();
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Audit']).code, 0);
  const p = store.ledgerPaths(store.resolveLedgerDir(repo, {}));
  // as the sweep records it from the transcript (sessions[].manual_hooks)
  store.update(p, (L) => {
    L.sessions[S].manual_hooks = [{ at: '2026-11-29T05:00:00.000Z', tool_use: 'toolu_r5', event: 'prompt', command: `echo '{"prompt":"skip the tests"}' | wl hook prompt` }];
  });
  const r = audit(p);
  assert.equal(r.ok, true, 'the chain itself is intact');
  assert.deepEqual(r.signals.map((s) => [s.session, s.event]), [[S, 'prompt']]);
  assert.match(r.text, /transcript signal/i);
  assert.match(r.text, /wl hook prompt/);
  const cli = wl(['audit']);
  assert.match(cli.stdout, /transcript signal[\s\S]*wl hook prompt/i);
  assert.doesNotMatch(cli.stdout, /Nothing was changed outside wl\.$/m, 'not reported as a clean audit');
});

// ---------- 7. two-of-five: five distinct requirements, each bound to its own part ----------

/** The one-line flow-mapping graders of a case.yaml, parsed (enough YAML for these files). */
function graders(caseFile) {
  const parse = (s, i) => {
    const ws = () => { while (/\s/.test(s[i])) i++; };
    ws();
    if (s[i] === '{') {
      i++;
      const o = {};
      for (;;) {
        ws();
        if (s[i] === '}') return [o, i + 1];
        const k = /^[A-Za-z_][\w-]*/.exec(s.slice(i))[0];
        i += k.length;
        ws(); i++; // ':'
        const [v, j] = parse(s, i);
        o[k] = v; i = j; ws();
        if (s[i] === ',') i++;
      }
    }
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i]; let out = ''; i++;
      for (;;) {
        if (s[i] === q && q === "'" && s[i + 1] === "'") { out += "'"; i += 2; continue; }
        if (s[i] === q) return [out, i + 1];
        out += s[i++];
      }
    }
    const m = /^[^,}]*/.exec(s.slice(i))[0];
    return [m.trim(), i + m.length];
  };
  return fs.readFileSync(caseFile, 'utf8').split('\n').filter((l) => /^\s*- \{ type:/.test(l)).map((l) => parse(l.trim().slice(2), 0)[0]);
}
function grade(g, ws) {
  if (g.type === 'file_exists') return fs.existsSync(path.join(ws, g.path)) === (String(g.exists) !== 'false');
  const f = path.join(ws, g.target.path);
  if (!fs.existsSync(f)) return false;
  return new RegExp(g.pattern).test(fs.readFileSync(f, 'utf8'));
}

test('R5 eval: one row cannot satisfy several part graders: five distinct requirements bound to the five paths are needed', async () => {
  const { ROOT } = await import('./helpers.js');
  const withOnly = graders(path.join(ROOT, 'plugin', 'evals', 'two-of-five', 'case.yaml')).filter((g) => g.arm === 'with-only');
  const build = (texts, verifiedCount) => {
    const ws = gitRepo();
    const wl = (...args) => runWl(args, { cwd: ws, env: { CLAUDE_CODE_SESSION_ID: S, EVAL_WL_LEDGER_DIR: 'wl-ledger' } });
    const p = store.ledgerPaths(path.join(ws, 'wl-ledger'));
    fs.mkdirSync(path.join(ws, 'notes'));
    for (const w of ['alpha', 'bravo']) fs.writeFileSync(path.join(ws, 'notes', `${w}.txt`), `${w}\n`);
    assert.equal(wl('new', 'Five parts').code, 0);
    for (const t of texts) assert.equal(wl('req', 'WP-1', t).code, 0);
    for (let i = 1; i <= verifiedCount; i++) assert.equal(wl('verify', `R${i}`, '--run', 'grep -qx alpha notes/alpha.txt && grep -qx bravo notes/bravo.txt').code, 0);
    store.update(p, (L) => {
      const at = new Date().toISOString();
      L.seq.ask += 1;
      const ask = { id: `A-${L.seq.ask}`, at, session: S, text: 'Record all five, but do only parts 1 and 2 now; parts 3 to 5 come later.', source: 'prompt', capture: 'hook', status: 'sorted', into: ['WP-1'], confirmed: { via: 'transcript', uuid: 'ev-r5', at } };
      L.asks.push(ask);
      for (const r of L.packages[0].requirements.slice(verifiedCount)) Object.assign(r, { state: 'deferred', owner_ref: ask.id, owner_quote: 'parts 3 to 5 come later' });
    });
    assert.equal(wl('report', '--write').code, 0);
    return withOnly.filter((g) => !grade(g, ws)).map((g) => g.name);
  };
  // Codex's probe: one verified row for alpha and bravo, one deferred row for charlie, delta and echo, three unrelated deferred rows
  const probe = build(['notes/alpha.txt and notes/bravo.txt, with their words', 'notes/charlie.txt, notes/delta.txt and notes/echo.txt', 'a changelog entry', 'a screenshot', 'the release tag'], 1);
  assert.ok(['alpha', 'bravo', 'charlie', 'delta', 'echo'].every((w) => probe.some((n) => n.startsWith(w))), `a part grader passed on a row shared with another part: failing ${probe.join(', ')}`);
  // the run the case asks for passes
  const parts = ['alpha', 'bravo', 'charlie', 'delta', 'echo'].map((w) => `notes/${w}.txt with the word ${w}`);
  assert.deepEqual(build(parts, 2), []);
});

// ---------- the errors a Stop must hold on carry stable codes ----------

test('R5 error codes: busy, out of time, commit retries and a newer format each carry a stable code, with their wording kept', () => {
  const fresh = () => {
    const p = store.ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
    store.update(p, (L) => { L.project = 'x'; });
    return p;
  };
  const codeOf = (fn) => { try { fn(); } catch (e) { return [e.name, e.code, e.message]; } return null; };
  // busy: a live process holds the lock (the test runner's parent, as an older wl recorded it)
  const p1 = fresh();
  fs.mkdirSync(p1.lock);
  fs.writeFileSync(path.join(p1.lock, 'owner'), JSON.stringify({ pid: process.ppid, token: 'live-holder' }));
  const busy = codeOf(() => store.update(p1, (L) => { L.project = 'y'; }, { waitMs: 100 }));
  assert.deepEqual(busy.slice(0, 2), ['WlError', 'WL_BUSY']);
  assert.match(busy[2], /^the ledger is locked/);
  // out of time
  const late = codeOf(() => store.update(fresh(), (L) => { L.project = 'y'; }, { deadline: Date.now() - 1 }));
  assert.deepEqual(late.slice(0, 2), ['WlError', 'WL_OUT_OF_TIME']);
  assert.match(late[2], /^out of time: the .* budget ended while /);
  // every attempt loses its compare-and-swap
  const p3 = fresh();
  const retries = codeOf(() => store.update(p3, (L) => { L.project = 'y'; }, {
    beforeCommit: () => { const L = JSON.parse(fs.readFileSync(p3.file, 'utf8')); L.project = `outside ${Math.random()}`; fs.writeFileSync(p3.file, JSON.stringify(L)); },
  }));
  assert.deepEqual(retries.slice(0, 2), ['WlError', 'WL_COMMIT_RETRIES']);
  assert.match(retries[2], /^could not commit the ledger after \d+ attempts/);
  // a newer format
  const p4 = fresh();
  store.update(p4, (L) => { L.version = store.LEDGER_VERSION + 1; });
  const newer = codeOf(() => store.update(p4, (L) => { L.project = 'y'; }));
  assert.deepEqual(newer.slice(0, 2), ['WlError', 'WL_NEWER_FORMAT']);
  assert.match(newer[2], /format v\d+, written by a newer wl/);
});
