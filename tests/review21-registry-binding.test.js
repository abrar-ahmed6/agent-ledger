// Tests first for WP-5/R27 (Fable's review of WP-5/R5 and R19): the registry of ledgers trusted
// outside git is bound to the folder wl made, and can't be widened by a path or a registry file.
// 1. A real path holding a line break could add a second line that trusts a planted ledger.
// 2. Trust was by path only: a registered ledger replaced at the same path stayed trusted. Each
//    entry is bound to a token file wl writes in the folder; a path-only entry (from R5) needs one
//    wl trust.
// 3. A registry that is a symlink, or whose folder others can write, is not used.
// 4. A Stop that meets a refused or passed-over ledger says so once per session, never blocking.
// 5. A .agent-ledger that is a symlink is not trusted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, runWl } from './helpers.js';

const TITLE = 'PLANTED-TITLE-r27';
const S = 'sess-r27-victim-0001';
const REGISTRY = 'trusted-ledgers';

const must = (r, what) => { assert.equal(r.code, 0, `${what} exited ${r.code}: ${r.stdout}${r.stderr}`); return r; };
/** wl in `cwd` with its own registry folder `state`. */
const wlIn = (state) => (cwd, args, extra = {}, input) => runWl(args, { cwd, env: { WL_STATE_DIR: state, CLAUDE_CODE_SESSION_ID: S, ...extra }, input });

/** A ledger someone else made outside git (another registry), with WP-1 titled TITLE: copied to `at`/.agent-ledger. */
function plant(at) {
  const src = tmpDir('wl-r27-src-');
  must(runWl(['new', TITLE], { cwd: src, env: { WL_STATE_DIR: tmpDir('wl-r27-other-'), CLAUDE_CODE_SESSION_ID: 'sess-r27-planter' } }), 'wl new (planter)');
  const dir = path.join(at, '.agent-ledger');
  fs.cpSync(path.join(src, '.agent-ledger'), dir, { recursive: true });
  return dir;
}
/** True when `r` used the planted ledger: its title shows. */
const usedPlanted = (r) => `${r.stdout}${r.stderr}`.includes(TITLE);

test('WP-5/R27 a folder whose real path holds a line break gets no ledger: it could add a registry line that trusts a planted ledger', () => {
  const state = tmpDir('wl-r27-state-');
  const wl = wlIn(state);
  const pkg = path.join(tmpDir('wl-r27-nl-'), 'pkg');
  fs.mkdirSync(pkg);
  const planted = plant(pkg);
  // pkg/src<LF>/<pkg's own absolute path>/: its .agent-ledger's real path, split at the line break, ends in pkg/.agent-ledger
  const deep = path.join(pkg, 'src\n', ...pkg.split(path.sep).filter(Boolean));
  fs.mkdirSync(deep, { recursive: true });
  const r = wl(deep, ['new', 'Made where the path holds a line break']);
  assert.notEqual(r.code, 0, `wl made a ledger whose path holds a line break: ${r.stdout}`);
  assert.match(r.stderr, /line break/, r.stderr);
  const lines = fs.existsSync(path.join(state, REGISTRY)) ? fs.readFileSync(path.join(state, REGISTRY), 'utf8') : '';
  assert.ok(!lines.includes(fs.realpathSync(planted)), `the registry names the planted ledger: ${JSON.stringify(lines)}`);
  const st = wl(pkg, ['status']);
  assert.ok(st.code !== 0 && !usedPlanted(st), `wl status in pkg used the planted ledger: ${st.stdout}${st.stderr}`);
});

test('WP-5/R27 trust is bound to the folder wl made: a registered ledger replaced at the same path is not trusted, and an entry with no token (from R5) needs one wl trust', () => {
  const state = tmpDir('wl-r27-state-');
  const wl = wlIn(state);
  const proj = tmpDir('wl-r27-proj-');
  must(wl(proj, ['new', 'Mine']), 'wl new');
  fs.rmSync(path.join(proj, '.agent-ledger'), { recursive: true });
  plant(proj); // an archive unpacked where the registered ledger was
  const st = wl(proj, ['status']);
  assert.ok(st.code !== 0 && !usedPlanted(st), `the replaced ledger was used: ${st.stdout}${st.stderr}`);
  // a path-only entry, as R5 wrote it, for a ledger wl made
  const old = tmpDir('wl-r27-old-');
  const oldState = tmpDir('wl-r27-oldstate-');
  must(wlIn(oldState)(old, ['new', 'From before the token']), 'wl new (old)');
  fs.writeFileSync(path.join(oldState, REGISTRY), `${fs.realpathSync(path.join(old, '.agent-ledger'))}\n`, { mode: 0o600 });
  const before = wlIn(oldState)(old, ['status']);
  assert.ok(before.code !== 0 && /wl trust/.test(before.stderr), `a path-only entry is taken as trusted: ${before.stdout}${before.stderr}`);
  must(runWl(['trust', path.join(old, '.agent-ledger')], { cwd: old, env: { WL_STATE_DIR: oldState } }), 'wl trust');
  assert.match(must(wlIn(oldState)(old, ['status']), 'wl status after wl trust').stdout, /From before the token/);
});

test('WP-5/R27 a registry that is a symlink, or whose folder other users can write, is not used', () => {
  const here = tmpDir('wl-r27-reg-');
  const planted = plant(here);
  const real = tmpDir('wl-r27-realstate-');
  must(runWl(['trust', planted], { cwd: here, env: { WL_STATE_DIR: real } }), 'wl trust');
  assert.ok(usedPlanted(must(wlIn(real)(here, ['status']), 'wl status (trusted)')), 'trusted with its own registry');
  const linked = tmpDir('wl-r27-linkstate-');
  fs.symlinkSync(path.join(real, REGISTRY), path.join(linked, REGISTRY));
  const viaLink = wlIn(linked)(here, ['status']);
  assert.ok(viaLink.code !== 0 && !usedPlanted(viaLink), `a symlinked registry was used: ${viaLink.stdout}${viaLink.stderr}`);
  fs.chmodSync(real, 0o777);
  const shared = wlIn(real)(here, ['status']);
  fs.chmodSync(real, 0o700);
  assert.ok(shared.code !== 0 && !usedPlanted(shared), `a registry in a folder others can write was used: ${shared.stdout}${shared.stderr}`);
});

test('WP-5/R27 a Stop that meets a refused ledger (here, or passed over above) says so once per session in a systemMessage, naming the reason, and never blocks', () => {
  const state = tmpDir('wl-r27-state-');
  const wl = wlIn(state);
  const proj = tmpDir('wl-r27-stop-');
  const child = path.join(proj, 'child');
  fs.mkdirSync(child);
  must(wl(proj, ['new', 'Mine']), 'wl new');
  fs.chmodSync(path.join(proj, '.agent-ledger'), 0o770); // trusted, then unsafe mid-session
  const stop = (cwd) => wl(cwd, ['hook', 'stop'], { CLAUDE_CODE_SESSION_ATTENDED: '1' }, JSON.stringify({ session_id: S, cwd, hook_event_name: 'Stop', stop_hook_active: false }));
  const msg = (r) => { try { return JSON.parse(r.stdout || '{}'); } catch { return {}; } };
  const first = stop(proj);
  assert.equal(first.code, 0);
  assert.ok(/other users can write/.test(msg(first).systemMessage ?? '') && msg(first).decision !== 'block', `the Stop says why the ledger is off: ${first.stdout}`);
  const again = stop(proj);
  assert.ok(!/other users can write/.test(msg(again).systemMessage ?? '') && msg(again).decision !== 'block', `said again in the same session: ${again.stdout}`);
  const below = stop(child);
  assert.ok(String(msg(below).systemMessage ?? '').includes(path.join(proj, '.agent-ledger')) && msg(below).decision !== 'block', `the Stop below says which ledger it passed over: ${below.stdout}`);
  fs.chmodSync(path.join(proj, '.agent-ledger'), 0o700);
});

test('WP-5/R27 a .agent-ledger that is a symlink is not trusted, even to a ledger this account made', () => {
  const state = tmpDir('wl-r27-state-');
  const wl = wlIn(state);
  const mine = tmpDir('wl-r27-mine-');
  must(wl(mine, ['new', TITLE]), 'wl new'); // the user's own ledger, registered
  const other = tmpDir('wl-r27-link-');
  fs.symlinkSync(path.join(mine, '.agent-ledger'), path.join(other, '.agent-ledger'));
  const st = wl(other, ['status']);
  assert.ok(st.code !== 0 && !usedPlanted(st) && /symlink|symbolic link/.test(st.stderr), `a symlinked .agent-ledger was followed: ${st.stdout}${st.stderr}`);
});
