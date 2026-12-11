// Tests for WP-2/R25 (Codex's round 8, P1): "An explicitly listed hook settings file is invisible to
// both gates." .claude/settings.local.json (in the built-in set) is usually gitignored, and the snapshot
// leaves out what git ignores, so editing it alone left a package non-consequential, and no review's
// manifest held it. Now a listed path git ignores counts, hashed from disk: against its hash when wl new
// made the package (none recorded: wl can't tell, so it counts), in the review's manifest, and in the
// snapshot the review brief names (WP-2/R24), since a reviewer can't see it in git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitRepo, runWl } from './helpers.js';
import { resolveLedgerDir, ledgerPaths, update } from '../lib/store.js';

const S = '25252525-aaaa-4aaa-8aaa-000000000025';
const ENV = { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, CLAUDE_PID: '999925' };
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
/** A repository holding `files` (and `list` as .wl-consequential) committed, then `ignored` written (files its .gitignore leaves out). */
function repoWith(files, { list = 'lib/\n', ignored = {} } = {}) {
  const repo = gitRepo('wl-r25-');
  write(repo, list === null ? files : { '.wl-consequential': list, ...files });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  write(repo, ignored);
  assert.equal(git(repo, 'status', '--porcelain'), '', 'the ignored files are ignored');
  return repo;
}
function pkgJson(repo) {
  const p = JSON.parse(ok(wl(repo, 'status', '--json')).stdout).packages[0];
  assert.ok(p?.consequential_why, 'wl status --json says why the package is or is not consequential');
  return p;
}
function finish(repo) {
  ok(wl(repo, 'req', 'WP-1', 'the change'));
  ok(wl(repo, 'done', 'WP-1/R1'));
  ok(wl(repo, 'verify', 'WP-1/R1', '--how', 'inspected', '--what', 'read the diff'));
}
const SNAPSHOT = /Name the snapshot you reviewed in your verdict: tree `([0-9a-f]{12,64}(?:\+[0-9a-f]{12,24})?)`/;
/** The brief, and the snapshot it asks the verdict to name. */
function brief(repo) {
  const b = ok(wl(repo, 'render', '--review', 'WP-1')).stdout;
  const m = SNAPSHOT.exec(b);
  assert.ok(m, `the brief names the snapshot under review:\n${b}`);
  return { b, id: m[1] };
}
const record = (repo, id) => wl(repo, 'verify', 'WP-1', '--how', 'independent', '--by', 'codex', '--what', 'no findings', '--snapshot', id);
const SETTINGS = '.claude/settings.local.json';
const GITIGNORE = { '.gitignore': `${SETTINGS}\n` };

test('R25 a listed file git ignores counts, hashed from disk: changing only .claude/settings.local.json makes the package consequential, and close says so; without a list it changes nothing', () => {
  let repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }, { ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Settings'));
  finish(repo);
  write(repo, { [SETTINGS]: '{"hooks":{},"disableAllHooks":true}\n' }); // the only change
  const j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, [SETTINGS]);
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /^- WP-1 is consequential: it changes \.claude\/settings\.local\.json \(listed in \.wl-consequential\)/m);
  // a repository that has not opted in: the same change is nobody's gate
  repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }, { list: null, ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Settings'));
  write(repo, { [SETTINGS]: '{"hooks":{},"disableAllHooks":true}\n' });
  assert.equal(pkgJson(repo).consequential, false);
});

test('R25 a listed file git ignores that appears after the package was made counts; one that stays as it was does not', () => {
  let repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }, { ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Unchanged'));
  write(repo, { 'docs/notes.md': 'notes, edited\n' });
  let j = pkgJson(repo);
  assert.equal(j.consequential, false, JSON.stringify(j.consequential_why));
  repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }); // no settings file when the package is made
  ok(wl(repo, 'new', 'Appears'));
  write(repo, { [SETTINGS]: '{"hooks":{"Stop":[]}}\n' });
  j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, [SETTINGS]);
});

test('R25 a path the list names, and one its pattern matches, that git ignores count too', () => {
  const ignored = { 'conf/hooks.local': 'a\n', 'hooks/a.hookrc': 'b\n', 'x.hookrc': 'c\n' };
  const repo = repoWith({ '.gitignore': 'conf/hooks.local\n*.hookrc\n', 'lib/gate.js': 'gate 1\n' }, { list: 'lib/\nconf/hooks.local\nhooks/*.hookrc\n', ignored });
  ok(wl(repo, 'new', 'Local hooks'));
  write(repo, { 'conf/hooks.local': 'a, edited\n', 'hooks/a.hookrc': 'b, edited\n', 'x.hookrc': 'c, edited\n' });
  assert.deepEqual(pkgJson(repo).consequential_why.paths, ['conf/hooks.local', 'hooks/a.hookrc'], 'x.hookrc is ignored but not listed');
});

test('R25 the review covers the listed files git ignores, hashed from disk: one changed after the review means it no longer covers the code', () => {
  const repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }, { ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Settings'));
  finish(repo);
  write(repo, { [SETTINGS]: '{"hooks":{},"env":{"X":"1"}}\n' });
  ok(record(repo, brief(repo).id));
  write(repo, { [SETTINGS]: '{"hooks":{},"env":{"X":"2"}}\n' });
  const r = wl(repo, 'close', 'WP-1');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no longer covers the code: \.claude\/settings\.local\.json changed after it/);
});

test('R25 the brief names the listed files git ignores, and its snapshot includes them: one changed between the brief and the recording is refused', () => {
  const repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }, { ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Settings'));
  finish(repo);
  write(repo, { [SETTINGS]: '{"hooks":{},"env":{"X":"1"}}\n' });
  const { b, id } = brief(repo);
  assert.match(b, /^- Listed files git ignores, not in the tree \(read them on disk\): `\.claude\/settings\.local\.json`\.$/m);
  assert.match(id, /\+[0-9a-f]{24}$/, 'the snapshot carries what the files git ignores held (and, after it, git\'s config file and hooks: WP-10/R14)');
  write(repo, { [SETTINGS]: '{"hooks":{},"env":{"X":"2"}}\n' });
  let r = record(repo, id);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /a listed file git ignores changed since the brief: \.claude\/settings\.local\.json/);
  r = record(repo, id.split('+')[0]); // the tree alone says nothing of them (its own refusal since WP-10/R14)
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /is the tree alone, .*and the listed files no tree shows, are as the reviewer saw them: pass the whole id/);
  ok(record(repo, brief(repo).id));
});

test('R25 a package made before wl hashed the files git ignores counts one that exists: wl can\'t tell whether it changed it', () => {
  const repo = repoWith({ ...GITIGNORE, 'lib/gate.js': 'gate 1\n' }, { ignored: { [SETTINGS]: '{"hooks":{}}\n' } });
  ok(wl(repo, 'new', 'Older'));
  update(ledgerPaths(resolveLedgerDir(repo, {})), (L) => { delete L.packages[0].base_ignored; }); // as an older wl made it
  const j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.match(j.consequential_why.unknown ?? '', /git ignores \.claude\/settings\.local\.json, and wl recorded no hash of it when WP-1 was made/);
});

// Codex's round 9: git status reports an ignored directory as one entry, so the files in it that a list's
// pattern names were never seen; and a file wl hashed when the package was made, gone since, dropped out of
// the comparison, since only what exists now (and the literal paths) was looked at.
test('R25 a file inside a directory git ignores counts where a list\'s pattern names it', () => {
  const repo = repoWith({ '.gitignore': 'lib/local-only/\n', 'lib/gate.js': 'gate 1\n' }, { ignored: { 'lib/local-only/hook.js': 'hook 1\n' } });
  ok(wl(repo, 'new', 'Local hook'));
  write(repo, { 'lib/local-only/hook.js': 'hook 2, edited\n' });
  const j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, ['lib/local-only/hook.js']);
});

test('R25 a file git ignores that wl hashed when the package was made, and that is gone since, counts', () => {
  const ignored = { 'lib/local-only/hook.js': 'hook 1\n', 'hooks/a.hookrc': 'a 1\n' };
  const repo = repoWith({ '.gitignore': 'lib/local-only/\n*.hookrc\n', 'lib/gate.js': 'gate 1\n' }, { list: 'lib/\nhooks/*.hookrc\n', ignored });
  ok(wl(repo, 'new', 'Gone'));
  fs.rmSync(path.join(repo, 'lib', 'local-only'), { recursive: true });
  fs.rmSync(path.join(repo, 'hooks', 'a.hookrc'));
  const j = pkgJson(repo);
  assert.equal(j.consequential, true);
  assert.deepEqual(j.consequential_why.paths, ['hooks/a.hookrc', 'lib/local-only/hook.js']);
});

test('R25 Codex\'s probe: a hash wl new recorded, for a file that is not there now, counts where git reports nothing ignored', async () => {
  const { consequentialState, gitTree } = await import('../lib/evidence.js');
  const repo = repoWith({ 'lib/gate.js': 'gate 1\n' });
  const head = git(repo, 'rev-parse', 'HEAD');
  const pkg = { id: 'WP-1', base: head, created: new Date().toISOString(), consequential: false, evidence: [], base_ignored: { 'lib/local-only/hook.js': '- old' } };
  const state = consequentialState(pkg, { ...gitTree(repo), ignored: [] });
  assert.equal(state.consequential, true, JSON.stringify(state));
  assert.deepEqual(state.paths, ['lib/local-only/hook.js']);
});
