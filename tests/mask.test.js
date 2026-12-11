import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mask, MASKED, MAX_TEXT } from '../lib/mask.js';

test('x-api-key header value is masked', () => {
  assert.equal(mask('curl -H "x-api-key: abc123SECRETvalue" https://api.test'), `curl -H "x-api-key: ${MASKED}" https://api.test`);
});

test('?api_key= query value is masked and the rest of the URL kept', () => {
  assert.equal(mask('https://api.test/v1?api_key=AbC123xyz789&q=1'), `https://api.test/v1?api_key=${MASKED}&q=1`);
});

test('sk- keys are masked', () => {
  assert.equal(mask('key is s\u006b-ant-api03-abcdefghijklmnop, use it'), `key is ${MASKED}, use it`);
});

test('ghp_ tokens are masked', () => {
  const tok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  assert.equal(mask(`token ${tok} here`), `token ${MASKED} here`);
});

test('Authorization: Bearer value is masked', () => {
  assert.equal(
    mask('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.e30.Zm9v'),
    `Authorization: Bearer ${MASKED}`,
  );
});

test('PEM blocks are masked whole', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE \u004bEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAABG5vbmUAAAAEbm9uZQ==\n-----END OPENSSH PRIVATE \u004bEY-----';
  assert.equal(mask(`before\n${pem}\nafter`), `before\n${MASKED}\nafter`);
});

test('a 40-character mixed-case token is masked', () => {
  const tok = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d';
  assert.equal(tok.length, 40);
  assert.equal(mask(`here: ${tok}.`), `here: ${MASKED}.`);
});

test('other prefixes: gho_, xoxb-, AKIA, swi_', () => {
  const out = mask('gh\u006f_ABCDEFGHIJKLMNOPQRST xo\u0078b-1234-5678-abcdef A\u004bIAIOSFODNN7EXAMPLE swi_live_abcdefgh123');
  assert.equal(out, [MASKED, MASKED, MASKED, MASKED].join(' '));
});

test('token= and JSON-style secrets are masked', () => {
  assert.equal(mask('token=s3cr3tvalue&x=1'), `token=${MASKED}&x=1`);
  assert.equal(mask('{"api_key": "abcdef123456"}'), `{"api_key": "${MASKED}"}`);
});

test('env-style keys and quoted values are masked', () => {
  assert.equal(mask('DB_PASSWORD=hunter2xyz npm start'), `DB_PASSWORD=${MASKED} npm start`);
  assert.equal(mask('export NPM_TOKEN=abc123'), `export NPM_TOKEN=${MASKED}`);
  assert.equal(mask('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG'), `AWS_SECRET_ACCESS_KEY=${MASKED}`);
  assert.equal(mask('password="my secret phrase" next'), `password=${MASKED} next`);
  assert.equal(mask("client_secret='two words'"), `client_secret=${MASKED}`);
});

test('plain prose is left untouched', () => {
  const prose = 'Please fix the onboarding for existing players, keep commit 58e7681, and update the README. Thanks!';
  assert.equal(mask(prose), prose);
  const tricky = 'The token is the thing we discussed; task-runner and desk-lamp stay. Bearer of bad news.';
  assert.equal(mask(tricky), tricky);
});

test('text is capped at 20k characters, masked first', () => {
  const long = 'word '.repeat(5000) + 's\u006b-ant-api03-zzzzzzzzzzzz';
  const out = mask(long);
  assert.ok(out.length <= MAX_TEXT, `length ${out.length}`);
  assert.match(out, /truncated \d+ chars\]$/);
  const masked = mask('a '.repeat(9000) + 's\u006b-ant-api03-zzzzzzzzzzzz');
  assert.ok(masked.includes(MASKED));
  assert.ok(!masked.includes('zzzzzzzzzzzz'));
});

test('non-strings are handled', () => {
  assert.equal(mask(undefined), '');
  assert.equal(mask(null), '');
  assert.equal(mask(42), '42');
});

test('a PEM block whose BEGIN was cut off by a window is still masked (review round 2)', () => {
  const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nk3Jd8s0Pq1Lx2Yt7Rz8Wq4Vb5Nm6Ck9Jh3Gf2Dd1Ss0Aa9Zz8Xx7\n';
  const out = mask(`${body}-----END PRIVATE KEY-----\nnext line`);
  assert.equal(out, '«masked»\nnext line');
});
