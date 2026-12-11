// WP-8/R8: CI and test config are flagged like edited test files.
// A check can pass because what runs it was changed: a workflow, the pre-push hook, a lint or
// test-runner config, or package.json's scripts. wl flags an existing one modified or deleted
// since the work began (the package's base, else the check's baseline), at verify and in the
// close table, next to "existing tests changed since …". Shown, never blocking.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as evidence from '../lib/evidence.js';
import { git, gitRepo, runWl } from './helpers.js';

const S = 'sess-r33-config';
const wlIn = (repo) => (args, env = {}) => runWl(args, { cwd: repo, env: { WL_CMD: 'wl', CLAUDE_CODE_SESSION_ID: S, ...env } });
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, '.git', 'agent-ledger', 'ledger.json'), 'utf8'));
const write = (repo, p, content) => {
  fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
  fs.writeFileSync(path.join(repo, p), content);
};
const PKG = (scripts, extra = {}) => `${JSON.stringify({ name: 'x', version: '1.0.0', ...extra, scripts }, null, 2)}\n`;
const FILES = {
  'add.mjs': 'export const add = (a, b) => a + b;\n',
  'tests/add.test.mjs': "import { test } from 'node:test';\ntest('adds', () => {});\n",
  '.github/workflows/ci.yml': 'on: push\njobs:\n  test:\n    steps:\n      - run: npm test\n',
  'scripts/pre-push': '#!/usr/bin/env bash\nnpm test\n',
  'eslint.config.js': 'export default [{ rules: { "no-unused-vars": "error" } }];\n',
  'package.json': PKG({ test: 'node --test', lint: 'eslint .' }),
};
function repoWith(files = FILES) {
  const repo = gitRepo('wl-r33c-');
  for (const [p, content] of Object.entries(files)) write(repo, p, content);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'files');
  return repo;
}
/** A package with one requirement whose check is red until add.mjs says "negative". */
function declared(repo) {
  const wl = wlIn(repo);
  assert.equal(wl(['new', 'Negatives']).code, 0);
  assert.equal(wl(['req', 'WP-1', 'add handles negatives', '--check', 'grep -q negative add.mjs']).code, 0);
  return wl;
}
const work = (repo) => fs.appendFileSync(path.join(repo, 'add.mjs'), '// negative numbers work too\n');
const FLAG = 'CI or test config changed since WP-1 was created';

describe('WP-8/R8', () => {
  test('R8 paths: workflows, scripts/pre-push, lint configs, test-runner configs and package.json are CI or test config', () => {
    assert.equal(typeof evidence.isCheckConfigPath, 'function', 'lib/evidence.js exports isCheckConfigPath');
    for (const p of ['.github/workflows/ci.yml', '.github/workflows/release/deploy.yaml', 'scripts/pre-push', 'package.json', 'packages/core/package.json',
      'eslint.config.js', 'eslint.config.mjs', '.eslintrc', '.eslintrc.json', 'web/.eslintrc.cjs', '.oxlintrc.json', 'biome.json', '.swiftlint.yml', '.prettierrc',
      'jest.config.js', 'vitest.config.ts', 'app/vitest.config.mts']) {
      assert.equal(evidence.isCheckConfigPath(p), true, p);
    }
    for (const p of ['src/workflows/ci.yml', '.github/CODEOWNERS', 'scripts/pre-push.md', 'scripts/build.mjs', 'lib/eslint.js', 'docs/package.json.md', 'package-lock.json', 'README.md', 'tests/add.test.mjs']) {
      assert.equal(evidence.isCheckConfigPath(p), false, p);
    }
  });

  test('R8 verify and close: a workflow, scripts/pre-push, a lint config and package.json scripts changed after wl new are flagged, and close is not blocked', () => {
    const repo = repoWith();
    const wl = declared(repo);
    fs.appendFileSync(path.join(repo, '.github/workflows/ci.yml'), '        continue-on-error: true\n');
    write(repo, 'scripts/pre-push', '#!/usr/bin/env bash\nexit 0\n');
    write(repo, 'eslint.config.js', 'export default [];\n');
    write(repo, 'package.json', PKG({ test: 'true', lint: 'eslint .' }));
    work(repo);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    const files = '\\.github/workflows/ci\\.yml, eslint\\.config\\.js, package\\.json \\(scripts\\), scripts/pre-push';
    assert.match(v.stdout, new RegExp(`\\n${FLAG}: ${files}\\.`));
    assert.doesNotMatch(v.stdout, /existing tests changed/);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, `shown, never blocking\n${close.stdout}`);
    assert.match(close.stdout, new RegExp(`\\| R1 \\| verified \\| tested: [^|]*\\| [^|]*; ${FLAG}: ${files} \\|`));
  });

  test('R8 committed edits count too, and a deleted workflow is named as deleted', () => {
    const repo = repoWith();
    const wl = declared(repo);
    git(repo, 'rm', '-q', '.github/workflows/ci.yml');
    git(repo, 'commit', '-qm', 'drop CI');
    work(repo);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    assert.match(v.stdout, new RegExp(`\\n${FLAG}: \\.github/workflows/ci\\.yml \\(deleted\\)\\.`));
  });

  test('R8 package.json: only its scripts count (a version or dependency change is not flagged), and a file added is not an edit', () => {
    const repo = repoWith();
    const wl = declared(repo);
    write(repo, 'package.json', PKG({ test: 'node --test', lint: 'eslint .' }, { version: '1.0.1', dependencies: { leftpad: '1.0.0' } }));
    write(repo, '.github/workflows/new.yml', 'on: push\n'); // added, as a test added is not an edit
    write(repo, 'vitest.config.ts', 'export default {};\n');
    work(repo);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    assert.doesNotMatch(v.stdout, /config changed/);
    // the comparison was made, and found nothing: an empty list, not a missing one
    assert.deepEqual(ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).test_edits.config, []);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.doesNotMatch(close.stdout.split('\n').filter((l) => l.startsWith('| R1 ')).join('\n'), /config changed/);
  });

  test('R8 with test edits: both flags are shown, the tests first, and the evidence keeps the config files', () => {
    const repo = repoWith();
    const wl = declared(repo);
    fs.appendFileSync(path.join(repo, 'tests/add.test.mjs'), '// changed\n');
    write(repo, 'package.json', PKG({ test: 'node --test', lint: 'true' }));
    work(repo);
    const v = wl(['verify', 'R1', '--run']);
    assert.equal(v.code, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /\nexisting tests changed since WP-1 was created: tests\/add\.test\.mjs\./);
    assert.match(v.stdout, new RegExp(`\\n${FLAG}: package\\.json \\(scripts\\)\\.`));
    const te = ledgerOf(repo).packages[0].requirements[0].evidence.at(-1).test_edits;
    assert.deepEqual(te.files, ['tests/add.test.mjs'], 'the test files stay what they were');
    assert.deepEqual(te.config, ['package.json (scripts)']);
    const close = wl(['close', 'WP-1']);
    assert.equal(close.code, 0, close.stdout);
    assert.match(close.stdout, new RegExp(`; existing tests changed since WP-1 was created: tests/add\\.test\\.mjs; ${FLAG}: package\\.json \\(scripts\\) \\|`));
  });
});
