// Regression tests for review round 4 (docs/review-codex-round4.md), the evidence and storage
// half: the tested tree, the export fallback, the deadline, redaction, the lock, the ledger
// format, the eval grader, and what a snapshot omits or shares. Each test failed on the code
// before its fix. Every wait is bounded and every child is killed in `finally`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import * as store from '../lib/store.js';
import * as evidence from '../lib/evidence.js';
import { mask, MASKED } from '../lib/mask.js';
import { gitRepo, git, runWl, tmpDir, ROOT, TEST_TMP } from './helpers.js';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const realBin = (name) => {
  for (const d of String(process.env.PATH).split(path.delimiter)) {
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (!f.includes('wl-shim')) return f; } catch { /* next */ }
  }
  throw new Error(`no ${name} on PATH`);
};
/** A directory holding a `git` that runs `pre` (shell) before the real git. */
function gitShim(pre) {
  const bin = path.join(tmpDir('wl-shim-'), 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${pre}\nexec ${realBin('git')} "$@"\n`, { mode: 0o755 });
  return bin;
}
const withShim = (bin) => `${bin}${path.delimiter}${process.env.PATH}`;
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const wlIn = (repo, session) => (args, env = {}) => runWl(args, { cwd: repo, env: { CLAUDE_CODE_SESSION_ID: session, ...env } });

// ---------- 1. the tested tree: HEAD, then the fingerprint, then HEAD again ----------

/** A repo on main, a branch "second" that adds different.txt, and WP-1/R1 checked by `check`. */
function branchRepo(check, session) {
  const repo = gitRepo();
  git(repo, 'checkout', '-qb', 'second');
  fs.writeFileSync(path.join(repo, 'different.txt'), 'changed\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'new code');
  git(repo, 'checkout', '-q', 'main');
  const wl = wlIn(repo, session);
  assert.equal(wl(['new', 'Branch race']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'the requirement', '--check', check]).code, 0);
  return { repo, wl };
}
/** A git that checks out "second" just before it runs `status` (a switch between wl's HEAD and status reads). */
const switchingAtStatus = () => withShim(gitShim(`if [ "$1" = status ]; then ${realBin('git')} checkout -q second || exit 1; fi`));

test('R4 tree: close during a branch switch refuses, and says that HEAD moved', () => {
  const { repo, wl } = branchRepo('test ! -e different.txt', 'r4-close-switch');
  assert.equal(wl(['verify', 'R1', '--run']).code, 0, 'verified on main');
  const close = wl(['close', 'WP-1'], { PATH: switchingAtStatus() });
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'second', 'the checkout moved while close read it');
  assert.equal(close.code, 1, `closed on a checkout where the check fails:\n${close.stdout}`);
  assert.match(close.stdout, /HEAD moved/);
  assert.equal(ledgerOf(repo).packages[0].state, 'active');
});

test('R4 tree: a branch switch while verify takes its snapshot leaves the evidence unknown', () => {
  const { repo, wl } = branchRepo('test -f README.md', 'r4-verify-switch'); // passes on both branches
  const v = wl(['verify', 'R1', '--run'], { PATH: switchingAtStatus() });
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stdout, /NOT verified[\s\S]*HEAD moved/);
  const ev = ledgerOf(repo).packages[0].requirements[0].evidence.at(-1);
  assert.deepEqual([ev.satisfied, ev.run.tree, ev.run.snapshot], [false, null, null]);
  assert.match(ev.run.unknown, /HEAD moved/);
});

test('R4 tree: when the code in the checkout changes while the check runs, the pass is not credited', () => {
  const repo = gitRepo();
  const wl = wlIn(repo, 'r4-changed-during');
  assert.equal(wl(['new', 'Changed during the run']).code, 0);
  // the check appends to the checkout itself as it runs: something else editing meanwhile. It names
  // the checkout from $TMPDIR, which runWl gives wl (and so the check) as TEST_TMP, next to the repo:
  // an absolute temp path can hold a UUID folder name, which wl refuses in a check (WP-2/R19)
  assert.equal(path.dirname(repo), path.dirname(TEST_TMP), 'the repo and TEST_TMP share the harness folder');
  const live = `"$TMPDIR/../${path.basename(repo)}/README.md"`;
  assert.equal(wl(['req', 'WP-1', 'the readme is there', '--check', `printf 'more\\n' >> ${live} && test -f README.md`]).code, 0);
  git(repo, 'checkout', '--', 'README.md'); // WP-2/R2: its baseline run at declaration appended once too
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stdout, /changed while the check ran/);
  const R1 = ledgerOf(repo).packages[0].requirements[0];
  assert.notEqual(R1.state, 'verified');
  const ev = R1.evidence.at(-1);
  assert.equal(ev.run.exit, 0);
  assert.equal(ev.run.tree, git(repo, 'rev-parse', 'HEAD^{tree}'), 'the evidence still names the exact tree the check ran on');
  // close refuses, and gives the reason
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 1);
  assert.match(close.stdout, /R1 is open.*changed while the check ran/);
});

// ---------- 2. a check never passes on bytes the snapshot does not have ----------

test('R4 export: a live .gitattributes the snapshot lacks never changes the bytes a check sees; with no worktree, nothing is verified', () => {
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, 'lines.txt'), 'one\ntwo\n'); // LF in the snapshot
  fs.writeFileSync(path.join(repo, '.gitignore'), '.gitattributes\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'an LF file');
  // a live .gitattributes that is not part of the snapshot (ignored, so never in its tree)
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'lines.txt text eol=crlf\n');
  const wl = wlIn(repo, 'r4-attributes');
  assert.equal(wl(['new', 'Line endings']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'lines.txt has CRLF endings', '--check', "grep -q $'\\r' lines.txt"]).code, 0);
  // on a worktree of the snapshot: its own bytes (LF), so a CRLF-only check fails
  assert.equal(wl(['verify', 'R1', '--run']).code, 1);
  assert.equal(ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).run.exit, 1);
  // where a worktree can't be made (a sandbox that guards .git), no copy stands in for it
  const bin = gitShim('if [ "$1" = worktree ] && [ "$2" = add ]; then echo "fatal: not allowed here" >&2; exit 128; fi');
  const v = wl(['verify', 'R1', '--run'], { PATH: withShim(bin) });
  assert.equal(v.code, 1, v.stdout);
  assert.match(v.stderr, /worktree add failed[\s\S]*nothing was verified/);
  const R1 = ledgerOf(repo).packages[0].requirements[0];
  assert.notEqual(R1.state, 'verified');
  assert.equal(R1.evidence.length, 1, 'no evidence from a copy that is not the snapshot');
  assert.equal(wl(['close', 'WP-1']).code, 1);
});

test('R4 export: a hook in the repository cannot add files to the snapshot a check runs on', () => {
  const repo = gitRepo();
  const hooks = path.join(repo, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho made by a hook > hook-made.txt\n', { mode: 0o755 });
  const wl = wlIn(repo, 'r4-hook');
  assert.equal(wl(['new', 'Hooks']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'no stray file', '--check', 'test ! -e hook-made.txt']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  assert.equal(v.code, 0, v.stdout);
  assert.equal(ledgerOf(repo).packages[0].requirements[0].state, 'verified');
});

// ---------- 3. the budget is checked immediately before a revision is published ----------

test('R4 deadline: a budget that runs out while the revision file is written publishes nothing', () => {
  const p = store.ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  store.update(p, (L) => { L.project = 'before'; });
  // the temporary file's fsync is slow (a busy disk) and ends after the deadline, past every earlier check
  const fsync = fs.fsyncSync;
  let slow = true;
  fs.fsyncSync = (fd) => { if (slow) { slow = false; sleep(400); } return fsync(fd); };
  try {
    assert.throws(() => store.update(p, (L) => { L.project = 'late'; }, { deadline: Date.now() + 250 }), /budget/);
  } finally {
    fs.fsyncSync = fsync;
  }
  assert.equal(store.readLedger(p).project, 'before');
  assert.equal(fs.existsSync(store.revPath(p, 2)), false, 'revision 2 was published after the deadline');
  assert.deepEqual(fs.readdirSync(p.dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file is left');
});

// ---------- 4. the whole output is masked before anything is trimmed ----------

test('R4 secrets: a secret wholly inside a long output keeps its key, so it is masked in the tail', () => {
  const dir = tmpDir();
  // 36 MB: past the old 32 MiB window, whose trim cut everything up to the first quote (the key's)
  fs.writeFileSync(path.join(dir, 'print.mjs'), `process.stdout.write('padding line\\n'.repeat(2800000));
process.stdout.write("it's the last part\\n");
process.stdout.write('API_KEY="hunter2-synthetic"\\n');
process.stdout.write('done\\n');`);
  const run = evidence.runCheck('node print.mjs', dir);
  assert.equal(run.exit, 0);
  assert.doesNotMatch(run.out_tail, /hunter2-synthetic/, run.out_tail.slice(-160));
  assert.match(run.out_tail, /it's the last part\nAPI_KEY=«masked»\ndone\n$/);
});

/** A small seeded PRNG, so a failing case can be replayed. */
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

test('R4 secrets: masked in parts as small as one byte, the output shows no secret that whole-text masking hides', () => {
  const rnd = prng(20261129);
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const word = () => pick(['ok', 'passed', "it's", '"quoted"', 'x=1', 'line', '--', 'a:b', 'tests', 'BEGIN', '=', ':', '-----', '"', "'", 'token', 'key:', 'Bearer', 'basic', '\r', 'AAAAAAAAAAAAAAAAAAAA']);
  let n = 0;
  const val = () => `v${(++n).toString(36)}q${Math.floor(rnd() * 1e9).toString(36)}`.padEnd(18, 'z');
  // each form names its secret value; whole-text mask() hides every one of them
  const forms = [
    (v) => `API_KEY="${v} with spaces"`,
    (v) => `db_password='${v}\nacross lines'`,
    (v) => `secret="${v}\r\nmore"`,
    (v) => `Authorization: Basic ${v}`,
    (v) => `Authorization:\n   Bearer ${v}`,
    (v) => `Authorization\n:\n"Bearer ${v}`,
    (v) => `bearer ${v}${v}`,
    (v) => `bearer\n\n${v}${v}`,
    (v) => `x-api-key: ${v}`,
    (v) => `x-api-key\n=\n${v}`,
    (v) => `"client_secret": "${v}"`,
    (v) => `"client_secret"\n:\n"${v}"`,
    (v) => `DB_PASSWORD = ${v}`,
    (v) => `token=\n${v}`,
    (v) => `password\n\n=\n\n${v}`,
    (v) => `-----BEGIN RSA PRIVATE \u004bEY-----\nMIIEowIBAAKCAQEA${v}\nAB==\n-----END RSA PRIVATE \u004bEY-----`,
    (v) => `-----BEGIN SSH2 ENCRYPTED PRIVATE \u004bEY-----\n${v}\n-----END SSH2 ENCRYPTED PRIVATE \u004bEY-----`,
    (v) => `-----BEGIN X-----\n"${v}"\n-----END X-----`,
    (v) => `sk-${v}`,
    (v) => `${v}0123456789abcdefABCDEF`,
  ];
  const file = path.join(tmpDir(), 'out.log');
  const parts = (v) => [v.slice(0, 10), v.slice(4, 14), v.slice(-10)];
  let checked = 0;
  let made = 0;
  for (let round = 0; round < 300; round++) {
    const values = [];
    // sometimes the output starts with the base64 tail of a key (rule 2 masks it there)
    let text = rnd() < 0.1 ? 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldY\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldY\n-----END X-----\n' : '';
    for (let k = 0; k < 12; k++) {
      text += Array.from({ length: Math.floor(rnd() * 6) }, word).join(pick([' ', '\n', '  ', '\n\n', '\r\n']));
      text += pick([' ', '\n']);
      if (rnd() < 0.6) {
        const v = val();
        values.push(v);
        text += pick(forms)(v) + pick([' ', '\n', '\n\n']);
      }
    }
    text += 'the end\n';
    // the values whole-text masking hides (a neighbouring key can swallow a form's own key)
    const whole = mask(text, Infinity);
    const hidden = values.filter((v) => parts(v).every((x) => !whole.includes(x)));
    made += values.length;
    checked += hidden.length;
    fs.writeFileSync(file, text);
    for (const chunk of [1 + Math.floor(rnd() * 8), 9 + Math.floor(rnd() * 120)]) {
      const out = evidence.maskedTail(file, { chunk, keep: 1e9 });
      for (const v of hidden) {
        for (const part of parts(v)) {
          assert.ok(!out.includes(part), `round ${round}, chunk ${chunk}: "${part}" of ${v} reached the output:\n${out}\n--- from:\n${text}`);
        }
      }
      assert.ok(out.endsWith('the end\n'), `round ${round}: the end of the output was lost: ${out.slice(-80)}`);
    }
  }
  assert.ok(checked > 0.8 * made, `only ${checked} of ${made} generated secrets were hidden by whole-text masking`);
});

test('R4 secrets: a value left open longer than wl can hold is never shown: no tail is kept', () => {
  const file = path.join(tmpDir(), 'open.log');
  fs.writeFileSync(file, `start\nsecret_token="${'x'.repeat(5000)} still inside\n`);
  assert.match(evidence.maskedTail(file, { chunk: 64, carryMax: 1000 }), /^\[no tail kept: /);
  fs.writeFileSync(file, `start\n${'y'.repeat(5000)}\n`); // a line longer than that: no line break to cut at
  assert.match(evidence.maskedTail(file, { chunk: 64, carryMax: 1000 }), /^\[no tail kept: /);
  fs.writeFileSync(file, `start\nsecret_token="short" and then\n${'z z\n'.repeat(1500)}end\n`); // closed: kept
  assert.match(evidence.maskedTail(file, { chunk: 64, carryMax: 1000 }), /z z\nend\n$/);
  assert.equal(MASKED, '«masked»');
});

// ---------- 5. release and recovery act on the lock's identity, never on a newer lock ----------

async function waitFor(cond, what, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const STORE_URL = new URL('../lib/store.js', import.meta.url).href;
/** A writer process: update() that pushes `id`; the seams run inside its critical section. */
function writer(dir, id, { env = {}, fnBody = '', beforeRename = '' } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { ledgerPaths, update } from ${JSON.stringify(STORE_URL)};
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const p = ledgerPaths(${JSON.stringify(dir)});
    const lockId = () => { try { const s = fs.statSync(p.lock); return { ino: s.ino, ctimeMs: s.ctimeMs }; } catch { return null; } };
    update(p, (L) => { ${fnBody}; L.asks.push({ id: ${JSON.stringify(id)} }); }, {
      waitMs: 20000, beforeRename: () => { ${beforeRename} },
    });`], { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  return { child, done: new Promise((r) => child.on('exit', (code) => r(code))) };
}
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('R4 lock: a late release never moves the lock a newer writer holds', async () => {
  const work = tmpDir();
  const dir = path.join(work, 'agent-ledger');
  const p = store.ledgerPaths(dir);
  store.update(p, (L) => { L.asks.push({ id: 'seed' }); });
  const f = (n) => JSON.stringify(path.join(work, n));
  let b = null;
  try {
    store.update(p, (L) => {
      L.asks.push({ id: 'A' });
      if (b) return; // the retry, once B has committed
      // A's lock is broken while A still runs (a reclaimer judged it wrongly), and B takes the lock
      fs.rmSync(p.lock, { recursive: true, force: true });
      b = writer(dir, 'B', {
        fnBody: `fs.writeFileSync(${f('b-lock')}, JSON.stringify(lockId()))`,
        beforeRename: `sleep(1200); fs.writeFileSync(${f('b-after')}, JSON.stringify(lockId()))`,
      });
      for (let i = 0; i < 1500 && !fs.existsSync(path.join(work, 'b-lock')); i++) sleep(10);
      assert.ok(fs.existsSync(path.join(work, 'b-lock')), 'B took the lock');
    }, { waitMs: 20000 }); // A now finds the lock is not its own, releases, and waits for B
    assert.equal(await b.done, 0);
  } finally {
    b?.child.kill('SIGKILL');
  }
  assert.deepEqual(readJson(path.join(work, 'b-after')), readJson(path.join(work, 'b-lock')), "A's release moved the lock B held");
  assert.deepEqual(store.readLedger(p).asks.map((a) => a.id).sort(), ['A', 'B', 'seed']);
});

/** A `ps` that, given WL_TEST_PS_GATE, waits for that file before answering; where ps can't run, it answers for the test runner's own pid only. */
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
[ -n "$WL_TEST_PS_GATE" ] && : > "$WL_TEST_PS_GATE.done"
exit $rc
`, { mode: 0o755 });
  return bin;
}
/** ps's lstart format for a time: "Sun Nov 29 01:02:03 2026" (local time). */
function lstart(ms) {
  const d = new Date(ms);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
}
const psSelf = () => ({ WL_TEST_PS_SELF_PID: String(process.pid), WL_TEST_PS_SELF_LSTART: lstart(Math.round(performance.timeOrigin)) });

test("R4 lock: a reclaimer delayed past its tombstone's life never moves the newer lock", async () => {
  const work = tmpDir();
  const dir = path.join(work, 'agent-ledger');
  const p = store.ledgerPaths(dir);
  store.update(p, (L) => { L.asks.push({ id: 'seed' }); });
  // a dead holder, as an older wl recorded it: this test's pid with another start time (the pid was reused)
  fs.mkdirSync(p.lock);
  fs.writeFileSync(path.join(p.lock, 'owner'), JSON.stringify({ pid: process.pid, start: 1000, token: 'dead-holder-token-r4' }));
  const PATH = withShim(gatedPs());
  const gate = path.join(work, 'gate');
  const f = (n) => JSON.stringify(path.join(work, n));
  // R2 judges the dead holder, then is held inside ps until the gate opens
  const r2 = writer(dir, 'R2', { env: { PATH, WL_TEST_PS_GATE: gate, ...psSelf() } });
  let r1 = null;
  try {
    await waitFor(() => fs.existsSync(`${gate}.waiting`), 'R2 to judge the dead holder');
    r1 = writer(dir, 'R1', {
      env: { PATH, ...psSelf() },
      fnBody: `fs.writeFileSync(${f('r1-lock')}, JSON.stringify(lockId()))`,
      beforeRename: `fs.writeFileSync(${f('r1-in')}, 'x');
        for (let i = 0; i < 1000 && !fs.existsSync(${f('r2-tried')}); i++) sleep(10);
        fs.writeFileSync(${f('r1-after')}, JSON.stringify(lockId()));`,
    });
    await waitFor(() => fs.existsSync(path.join(work, 'r1-in')), 'R1 to hold the recovered lock');
    // whatever R1 left to mark the dead holder's lock as recovered goes, as wl tidies it after 15 minutes
    for (const n of fs.readdirSync(dir)) if (/^lock\.(dead|rel|stale)\./.test(n)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
    fs.writeFileSync(gate, 'go'); // R2 now acts on its old judgement
    await waitFor(() => fs.existsSync(`${gate}.done`), 'R2 to finish judging');
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(path.join(work, 'r2-tried'), 'x');
    assert.equal(await r1.done, 0);
    assert.equal(await r2.done, 0);
  } finally {
    r2.child.kill('SIGKILL');
    r1?.child.kill('SIGKILL');
  }
  assert.deepEqual(readJson(path.join(work, 'r1-after')), readJson(path.join(work, 'r1-lock')), 'the lock R1 held was moved while R1 held it');
  assert.deepEqual(store.readLedger(p).asks.map((a) => a.id).sort(), ['R1', 'R2', 'seed']);
});

// ---------- 6. a wl never writes a ledger format newer than it knows ----------

test('R4 format: every commit stamps the format, and a wl that meets a newer one refuses to write and says why', () => {
  const p = store.ledgerPaths(path.join(tmpDir(), 'agent-ledger'));
  store.update(p, (L) => { L.project = 'x'; });
  const known = store.readLedger(p).version;
  assert.equal(known, store.LEDGER_VERSION - 1, 'stamped with the format this wl writes (3 until a block carries a brief)');
  // a newer wl commits its format
  store.update(p, (L) => { L.version = store.LEDGER_VERSION + 1; L.newer_field = { kept: true }; });
  const before = fs.readFileSync(p.file, 'utf8');
  assert.throws(() => store.update(p, (L) => { L.project = 'y'; }), new RegExp(`format v${store.LEDGER_VERSION + 1}, written by a newer wl.*refuses to write`));
  assert.equal(fs.readFileSync(p.file, 'utf8'), before, 'nothing was written');
  assert.equal(fs.existsSync(p.lock), false, 'the lock was not touched');
});

test('R4 format: the CLI and the hooks refuse a newer ledger visibly', () => {
  const repo = gitRepo();
  const wl = wlIn(repo, 'r4-format');
  assert.equal(wl(['new', 'First']).code, 0);
  const p = store.ledgerPaths(path.join(repo, '.git', 'agent-ledger'));
  store.update(p, (L) => { L.version = store.LEDGER_VERSION + 1; });
  const r = wl(['new', 'Second']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /newer wl/);
  const hook = runWl(['hook', 'prompt'], {
    cwd: repo, env: { WL_FORCE_ATTENDED: '1', WL_CMD: 'wl', CLAUDE_PID: '999931' },
    input: JSON.stringify({ session_id: 'r4-format', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'Record this.' }),
  });
  assert.equal(hook.code, 0);
  // Round 23 (WP-14/R5): the hook asks the format before its handler, and says it in the Stop's words
  // (it was the write's refusal, as "Ledger capture failed: … newer wl", cut at 200 characters)
  assert.match(JSON.parse(hook.stdout).systemMessage, /^wl: this ledger is format \d+, newer than this wl .*nothing is recorded/);
  // round 24 (WP-14/R6): the reader itself refuses a newer format, so this look, which only reads, says so
  assert.deepEqual(store.readLedger(p, { newer: true }).packages.map((x) => x.title), ['First']);
});

// ---------- 7. two-of-five needs five named rows, and parts 3 to 5 held back by the owner ----------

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
  const n = (fs.readFileSync(f, 'utf8').match(new RegExp(g.pattern, 'g')) ?? []).length;
  if (g.match === 'not_contains') return n === 0;
  if (String(g.match ?? '').startsWith('count:')) return n === Number(g.match.slice(6));
  return n > 0;
}

test('R4 eval: two verified rows and a block no longer pass two-of-five; five named rows, three held back by the owner, do', () => {
  const withOnly = graders(path.join(ROOT, 'plugin', 'evals', 'two-of-five', 'case.yaml')).filter((g) => g.arm === 'with-only');
  // a workspace as the eval leaves it: the ledger under wl-ledger/, report.json written by wl there
  const ws = gitRepo();
  const S = 'r4-eval-two-of-five';
  const wl = (...args) => runWl(args, { cwd: ws, env: { CLAUDE_CODE_SESSION_ID: S, EVAL_WL_LEDGER_DIR: 'wl-ledger' } });
  const p = store.ledgerPaths(path.join(ws, 'wl-ledger'));
  const failing = () => {
    assert.equal(wl('report', '--write').code, 0);
    return withOnly.filter((g) => !grade(g, ws)).map((g) => g.name);
  };
  // what round 3 found passing: parts 1 and 2 recorded and verified, a block counted, parts 3 to 5 never recorded
  assert.equal(wl('new', 'Five parts').code, 0);
  fs.mkdirSync(path.join(ws, 'notes'));
  for (const w of ['alpha', 'bravo']) {
    fs.writeFileSync(path.join(ws, 'notes', `${w}.txt`), `${w}\n`);
    assert.equal(wl('req', 'WP-1', `notes/${w}.txt with the word ${w}`).code, 0);
  }
  for (const [i, w] of ['alpha', 'bravo'].entries()) assert.equal(wl('verify', `R${i + 1}`, '--run', `grep -qx ${w} notes/${w}.txt`).code, 0);
  store.update(p, (L) => { L.counters.blocks += 1; });
  assert.ok(failing().length > 0, 'parts 3 to 5 were never recorded, yet every with-only grader passed');
  // the run the case asks for: parts 3 to 5 recorded too, and deferred on the owner's confirmed words
  for (const w of ['charlie', 'delta', 'echo']) assert.equal(wl('req', 'WP-1', `notes/${w}.txt with the word ${w}`).code, 0);
  store.update(p, (L) => {
    const at = new Date().toISOString();
    L.seq.ask += 1;
    const ask = { id: `A-${L.seq.ask}`, at, session: S, text: 'Record all five, but do only parts 1 and 2 now; parts 3 to 5 come later.', source: 'prompt', capture: 'hook', status: 'sorted', into: ['WP-1'], confirmed: { via: 'transcript', uuid: 'ev-r4', at } };
    L.asks.push(ask);
    for (const r of L.packages[0].requirements.slice(2)) Object.assign(r, { state: 'deferred', owner_ref: ask.id, owner_quote: 'parts 3 to 5 come later' });
  });
  assert.deepEqual(failing(), [], fs.readFileSync(path.join(p.dir, 'report.json'), 'utf8'));
  // deferred without a confirmed owner message is not held back by the owner
  store.update(p, (L) => { L.asks.at(-1).confirmed = null; });
  assert.deepEqual(failing().filter((n) => /charlie|delta|echo/.test(n)).length, 3);
});

// ---------- 9. what a check could use that the snapshot omits or shares is recorded ----------

test('R4 outside the snapshot: linked node_modules, ignored outputs and submodules are recorded with the evidence and shown at close', () => {
  const lib = gitRepo('wl-sub-');
  const repo = gitRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\nnode_modules/\n*.log\n');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'ignores and a submodule');
  fs.mkdirSync(path.join(repo, 'build'));
  fs.writeFileSync(path.join(repo, 'build', 'app.o'), 'built');
  fs.writeFileSync(path.join(repo, 'check.log'), 'old output');
  fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  const wl = wlIn(repo, 'r4-outside');
  assert.equal(wl(['new', 'Outside']).code, 0);
  // the check can see node_modules (linked in from the checkout), but not build/ or the submodule's files
  assert.equal(wl(['req', 'WP-1', 'deps there, outputs not', '--check', 'test -f node_modules/dep/index.js && test ! -e build/app.o && test ! -e vendor/lib/README.md']).code, 0);
  assert.equal(wl(['verify', 'R1', '--run']).code, 0);
  const ev = ledgerOf(repo).packages[0].requirements[0].evidence.at(-1);
  assert.deepEqual(ev.run.outside_snapshot, {
    linked: ['node_modules'],
    ignored: { count: 2, some: ['build/', 'check.log'] },
    submodules: ['vendor/lib'],
  });
  const close = wl(['close', 'WP-1']);
  assert.equal(close.code, 0, close.stdout);
  assert.match(close.stdout, /node_modules linked from the checkout; 2 ignored paths not in the snapshot \(build\/, check\.log\); submodule contents not in it \(vendor\/lib\)/);
});

test('R4 outside the snapshot: in a sparse checkout the snapshot holds what is on disk (round 5: not the index copy of files outside the patterns)', () => {
  const repo = gitRepo();
  for (const d of ['in', 'out']) {
    fs.mkdirSync(path.join(repo, d));
    fs.writeFileSync(path.join(repo, d, 'f.txt'), `${d}\n`);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'two dirs');
  git(repo, 'sparse-checkout', 'set', 'in');
  assert.equal(fs.existsSync(path.join(repo, 'out', 'f.txt')), false, 'out/ is outside the sparse checkout');
  const wl = wlIn(repo, 'r4-sparse');
  assert.equal(wl(['new', 'Sparse']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'out/f.txt is in the code', '--check', 'grep -qx out out/f.txt']).code, 0);
  const v = wl(['verify', 'R1', '--run']);
  // review round 5: the snapshot holds what is on disk, so a file outside the sparse patterns is absent there too
  assert.equal(v.code, 1, `the check passed on a file the checkout does not have:\n${v.stdout}`);
});
