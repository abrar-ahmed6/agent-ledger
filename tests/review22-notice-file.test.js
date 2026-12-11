// Tests first for WP-5/R28 (Fable's re-check of WP-5/R27). 1: firstTime wrote notices.json
// through a temp file with a predictable name (notices.json.<pid>.tmp), not exclusively, so in a
// state folder others can write a symlink planted there was followed and any file of the user
// overwritten. 3: a ledger at a path with an old path-only entry was said to be "registered by an
// older wl", which a planted one isn't.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, runWl } from './helpers.js';
import { firstTime } from '../lib/store.js';

test('WP-5/R28 the once-per-session notice never writes through a planted link: in a state folder others can write it writes nothing, and in a safe one it still records once', () => {
  const state = tmpDir('wl-r28-open-');
  const victim = path.join(tmpDir('wl-r28-victim-'), 'victim.txt');
  fs.writeFileSync(victim, 'the user\'s own file\n');
  fs.symlinkSync(victim, path.join(state, `notices.json.${process.pid}.tmp`));
  fs.chmodSync(state, 0o777);
  try {
    firstTime(['stop-off', 'sess-r28', '/x/.agent-ledger', 'why'], { WL_STATE_DIR: state });
  } finally {
    fs.chmodSync(state, 0o700);
  }
  assert.equal(fs.readFileSync(victim, 'utf8'), 'the user\'s own file\n', 'the notice was written through the planted link');
  const safe = tmpDir('wl-r28-safe-');
  const parts = ['stop-off', 'sess-r28', '/y/.agent-ledger', 'why'];
  assert.deepEqual([firstTime(parts, { WL_STATE_DIR: safe }), firstTime(parts, { WL_STATE_DIR: safe })], [true, false], 'said once in a safe state folder');
});

test('WP-5/R28 a ledger at a path with an old path-only entry is not said to be one wl registered: wl trust only if it is yours, otherwise remove it', () => {
  const proj = tmpDir('wl-r28-old-');
  const src = tmpDir('wl-r28-src-');
  const state = tmpDir('wl-r28-state-');
  assert.equal(runWl(['new', 'Planted'], { cwd: src, env: { WL_STATE_DIR: tmpDir('wl-r28-other-'), CLAUDE_CODE_SESSION_ID: 'sess-r28-planter' } }).code, 0);
  fs.cpSync(path.join(src, '.agent-ledger'), path.join(proj, '.agent-ledger'), { recursive: true });
  fs.writeFileSync(path.join(state, 'trusted-ledgers'), `${fs.realpathSync(path.join(proj, '.agent-ledger'))}\n`, { mode: 0o600 }); // as R5 wrote it
  const r = runWl(['status'], { cwd: proj, env: { WL_STATE_DIR: state, CLAUDE_CODE_SESSION_ID: 'sess-r28' } });
  assert.notEqual(r.code, 0, r.stdout);
  assert.ok(!/was registered by an older wl/.test(r.stderr), `it claims wl registered this folder: ${r.stderr}`);
  assert.match(r.stderr, /only if it is yours/, r.stderr);
});
