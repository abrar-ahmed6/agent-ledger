// Tests for WP-5/R19, from Codex's round-16 probes (1 Dec) of R5's registry of trusted ledgers:
// (a) Outside git the walk up stopped at the nearest .agent-ledger. An untrusted one between the
//     session's folder and a trusted ledger hid the trusted one, so the session ran on a fresh
//     ledger, or none. Its open work in the trusted ledger no longer held the Stop. wl now passes
//     over untrusted ledgers to the nearest trusted one.
// (b) Trust was by path alone. A ledger folder at a trusted path that other users could write, or
//     whose ledger.json they could, was still read. A trusted ledger must also be this account's
//     and writable by it alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, runWl } from './helpers.js';

const S = 'sess-r19-owner-0001';
const env = { CLAUDE_CODE_SESSION_ID: S };

function must(r, what) {
  assert.equal(r.code, 0, `${what} exited ${r.code}: ${r.stdout}${r.stderr}`);
  return r;
}

/** A ledger another account made (under its own registry), copied to at/.agent-ledger: untrusted here. */
function foreign(at, title) {
  const src = tmpDir('wl-r19-src-');
  const other = { WL_STATE_DIR: tmpDir('wl-r19-other-state-'), CLAUDE_CODE_SESSION_ID: 'sess-r19-other-01' };
  must(runWl(['new', title], { cwd: src, env: other }), 'wl new (the other account)');
  fs.cpSync(path.join(src, '.agent-ledger'), path.join(at, '.agent-ledger'), { recursive: true });
}

const hook = (event, cwd, fields = {}) => runWl(['hook', event], {
  cwd, env: { ...env, CLAUDE_CODE_SESSION_ATTENDED: '1' }, input: JSON.stringify({ session_id: S, cwd, ...fields }),
});
const stop = (cwd) => hook('stop', cwd, { hook_event_name: 'Stop', stop_hook_active: false });
const blocks = (r) => /"decision"\s*:\s*"block"/.test(r.stdout);

/** A trusted ledger (wl made it here) at root, holding this session's package with an open requirement. */
function trustedWork() {
  const root = tmpDir('wl-r19-root-');
  must(runWl(['new', 'The real work'], { cwd: root, env }), 'wl new');
  must(runWl(['req', 'WP-1', 'An open requirement'], { cwd: root, env }), 'wl req');
  assert.ok(blocks(stop(root)), 'the open requirement holds the Stop at the root');
  return root;
}

test('WP-5/R19: an untrusted ledger between a folder and a trusted ledger above it does not hide the trusted one', () => {
  const root = trustedWork();
  const mid = path.join(root, 'vendor');
  const deep = path.join(mid, 'pkg');
  fs.mkdirSync(deep, { recursive: true });
  foreign(mid, 'PLANTED-MIDDLE-r19');
  for (const [where, cwd] of [['below the untrusted ledger', deep], ["in the untrusted ledger's own folder", mid]]) {
    const st = must(runWl(['status'], { cwd, env }), `wl status ${where}`);
    assert.match(st.stdout, /The real work/, `${where}: the trusted ledger above is used`);
    assert.doesNotMatch(st.stdout + st.stderr, /PLANTED-MIDDLE-r19/, `${where}: the untrusted ledger is never read`);
    assert.ok(st.stderr.includes(path.join(mid, '.agent-ledger')), `${where}: wl names the ledger it passed over: ${st.stderr}`);
    assert.ok(blocks(stop(cwd)), `${where}: the session's open work still holds the Stop`);
  }
  assert.equal(fs.existsSync(path.join(deep, '.agent-ledger')), false, 'no fresh ledger was made below it');
});

test('WP-5/R19: a trusted ledger that other users can write (its folder or its ledger.json) is not used', () => {
  const root = trustedWork();
  const dir = path.join(root, '.agent-ledger');
  const file = path.join(dir, 'ledger.json');
  for (const [what, target, mode] of [['its folder', dir, 0o777], ['its ledger.json', file, 0o666]]) {
    const before = fs.statSync(target).mode & 0o777;
    fs.chmodSync(target, mode);
    try {
      const st = runWl(['status'], { cwd: root, env });
      assert.notEqual(st.code, 0, `${what} writable by others: wl status refuses (${st.stdout})`);
      assert.match(st.stderr, /other users can write/, `${what}: says why: ${st.stderr}`);
      assert.doesNotMatch(st.stdout, /The real work/, `${what}: the ledger is not read`);
      const start = hook('session-start', root, { hook_event_name: 'SessionStart', source: 'startup' });
      assert.equal(start.code, 0);
      assert.match(start.stdout, /not used/, `${what}: the session start says so: ${start.stdout}`);
      assert.doesNotMatch(start.stdout, /The real work/);
      const trust = runWl(['trust', dir], { cwd: root, env: {} });
      assert.notEqual(trust.code, 0, `${what}: wl trust doesn't make it usable while others can write it: ${trust.stdout}`);
      assert.match(trust.stderr, /other users can write/);
    } finally {
      fs.chmodSync(target, before);
    }
    assert.match(must(runWl(['status'], { cwd: root, env }), `wl status once ${what} is ours alone again`).stdout, /The real work/);
  }
});
