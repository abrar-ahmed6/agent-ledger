import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyLedger } from '../lib/store.js';
import { addAsk, newPackage, addReq, transition, recordVerified } from '../lib/model.js';
import { classify, similarItems, parseAnswer, contentWords } from '../lib/classify.js';
import { recordAnswers } from '../lib/answers.js';

const S = 'sess-1111-aaaa';
const ctx = () => ({ session: S, pid: 1, now: Date.parse('2026-11-28T01:00:00Z') });

test('"thanks" is an acknowledgement only when nothing is waiting', () => {
  assert.equal(classify('thanks', { hasWaiting: false }), 'ack');
  assert.equal(classify('Thanks!', { hasWaiting: false }), 'ack');
  assert.equal(classify('ok thank you so much 🙏', { hasWaiting: false }), 'ack');
  assert.equal(classify('great work', { hasWaiting: false }), 'ack');
  assert.equal(classify('thanks', { hasWaiting: true }), 'unsorted');
  assert.equal(classify('ok', { hasWaiting: true }), 'unsorted');
});

test('"yes go ahead" is an approval, never auto-sorted', () => {
  for (const t of ['yes go ahead', 'Yes, go ahead.', 'do it', 'go for it', 'ship it', 'LGTM', 'yes please', 'sounds good, do it', 'proceed', 'continue']) {
    assert.equal(classify(t, { hasWaiting: false }), 'approval', t);
    assert.equal(classify(t, { hasWaiting: true }), 'approval', t);
  }
});

test('questions and short instructions are never acknowledgements', () => {
  for (const t of ['Is it done?', 'is that all?', 'yes?', 'ok?', 'is it done', 'work now', 'look now', 'done']) {
    assert.equal(classify(t, { hasWaiting: false }), 'unsorted', t);
  }
  assert.equal(classify('looks good, thanks', { hasWaiting: false }), 'ack');
});

test('anything else is unsorted', () => {
  assert.equal(classify('no', { hasWaiting: false }), 'unsorted');
  assert.equal(classify("don't do that", { hasWaiting: false }), 'unsorted');
  assert.equal(classify('ok thanks, and please also fix the crash on launch', { hasWaiting: false }), 'unsorted');
  assert.equal(classify('yes, and also add a test for the empty case', { hasWaiting: false }), 'unsorted');
  assert.equal(classify('Add a dark mode toggle', { hasWaiting: false }), 'unsorted');
});

function ledgerWithHistory() {
  const L = emptyLedger();
  addAsk(L, ctx(), { text: 'Existing players should skip the onboarding name step when they reinstall the app.', source: 'prompt' });
  newPackage(L, ctx(), { title: 'Onboarding', from: ['A-1'] });
  addReq(L, ctx(), 'WP-1', { text: 'Returning players skip the name step on reinstall' });
  transition(L, ctx(), 'R1', 'done');
  recordVerified(L, ctx(), 'R1', { how: 'inspected', what: 'x' }, { satisfies: true });
  addAsk(L, ctx(), { text: 'Change the appearance pill shadow so it is softer in light mode', source: 'prompt' });
  return L;
}

test('a paraphrased repeat is found, with the status of what it repeats', () => {
  const L = ledgerWithHistory();
  const hits = similarItems(L, 'Please fix onboarding so existing players skip the name step after a reinstall');
  assert.deepEqual(hits.map((h) => h.ref), ['A-1', 'WP-1/R1'], JSON.stringify(hits));
  assert.equal(hits[0].status, 'sorted → WP-1 (active)');
  assert.equal(hits[1].status, 'verified');
  assert.ok(hits.every((h) => h.shared >= 4 && h.score >= 0.5));
});

test('an unrelated message is not flagged', () => {
  const L = ledgerWithHistory();
  assert.deepEqual(similarItems(L, 'Make the app icon a bit more vibrant in dark mode'), []);
  assert.deepEqual(similarItems(L, 'thanks'), []);
  // the ask itself is never its own repeat
  assert.deepEqual(similarItems(L, L.asks[1].text, { excludeId: 'A-2' }), []);
});

test('content words drop stop words and fold simple endings', () => {
  const w = contentWords('Please make sure the players are skipping the fixed onboarding steps');
  assert.ok(w.has('player') && w.has('skip') && w.has('fix') && w.has('onboard') && w.has('step'), [...w].join(','));
  assert.ok(!w.has('please') && !w.has('the') && !w.has('make'));
});

test('answers: typed text is split on the offered labels only when the whole text is labels', () => {
  const labels = ['Blue', 'Green, teal', 'Red'];
  // backlog 11: leftover free text is never searched for labels (a typed Other note stays whole)
  assert.deepEqual(parseAnswer('Blue, Green, teal, and make it glossy', labels), { picked: [], note: 'Blue, Green, teal, and make it glossy' });
  assert.deepEqual(parseAnswer('Red', labels), { picked: ['Red'], note: '' });
  assert.deepEqual(parseAnswer('Green, teal,Red', labels), { picked: ['Green, teal', 'Red'], note: '' });
  assert.deepEqual(parseAnswer("let's talk about it first", labels), { picked: [], note: "let's talk about it first" });
  assert.deepEqual(parseAnswer('', labels), { picked: [], note: '' });
});

test('typed answer (backlog 11): a refusal naming an option is a note, never the option it rejects', () => {
  const labels = ['Cancel WP-1/R1', 'Keep WP-1/R1'];
  const text = 'Do not, under any circumstances, cancel WP-1/R1';
  assert.deepEqual(parseAnswer(text, labels), { picked: [], note: text });
  // spacing-sensitive labels: exact bytes win and unmatched spaces stay whole in the note
  assert.deepEqual(parseAnswer(' #', ['#', ' #']), { picked: [' #'], note: '' });
  assert.deepEqual(parseAnswer('  #', ['#', ' #']), { picked: [], note: '  #' });
  // exact labels, labels with commas, unique case matching and ambiguous case
  assert.deepEqual(parseAnswer('Yes, run them once (Recommended)', ['Yes, run them once (Recommended)', 'No, skip it']), { picked: ['Yes, run them once (Recommended)'], note: '' });
  assert.deepEqual(parseAnswer('blue', ['Blue', 'Red']), { picked: ['Blue'], note: '' });
  assert.deepEqual(parseAnswer('FOO', ['Foo', 'FOO']), { picked: ['FOO'], note: '' });
  assert.deepEqual(parseAnswer('foo', ['Foo', 'FOO']), { picked: [], note: 'foo' });
  // an exact partition wins over a single case-folded label
  assert.deepEqual(parseAnswer('A, B', ['A', 'B', 'a, b']), { picked: ['A', 'B'], note: '' });
  // two equally valid complete splits: no selection can be inferred, so the whole text is the note
  const split = ['Red, Blue', 'Green', 'Red', 'Blue, Green'];
  assert.deepEqual(parseAnswer('Red, Blue, Green', split), { picked: [], note: 'Red, Blue, Green' });
  assert.deepEqual(parseAnswer('red, blue, green', split), { picked: [], note: 'red, blue, green' });
  // a unique byte-exact whole label still wins over any split
  assert.deepEqual(parseAnswer('Red, Blue, Green', ['Red, Blue, Green', ...split]), { picked: ['Red, Blue, Green'], note: '' });
});

test('typed answer end to end: a typed refusal does not become the option it rejects', () => {
  const L = emptyLedger();
  const c = { session: S, now: Date.parse('2026-12-13T09:00:00Z') };
  const Q = 'What should I do?';
  const questions = [{ question: Q, options: [{ label: 'Cancel WP-1/R1' }, { label: 'Keep WP-1/R1' }] }];
  const text = 'Do not, under any circumstances, cancel WP-1/R1';
  recordAnswers(L, c, { toolUseId: 'toolu_typed', questions, answers: { [Q]: text } });
  assert.deepEqual(L.asks.map((a) => [a.source, a.text, a.answer ?? null]), [['answer', text, null]]);
  // a typed offered label with a comma still picks it
  const Q2 = 'Which run?';
  const q2 = [{ question: Q2, options: [{ label: 'Yes, run them once (Recommended)' }, { label: 'No, skip it' }] }];
  const L2 = emptyLedger();
  recordAnswers(L2, c, { toolUseId: 'toolu_typed2', questions: q2, answers: { [Q2]: 'Yes, run them once (Recommended)' } });
  assert.deepEqual(L2.asks.map((a) => [a.answer ?? null, a.text]), [['Yes, run them once (Recommended)', `${Q2} → Yes, run them once (Recommended)`]]);
  // an ambiguous complete split is a note, never a guessed option selection
  const Q3 = 'Which split?';
  const q3 = [{ question: Q3, options: [{ label: 'Red, Blue' }, { label: 'Green' }, { label: 'Red' }, { label: 'Blue, Green' }] }];
  const L3 = emptyLedger();
  recordAnswers(L3, c, { toolUseId: 'toolu_typed3', questions: q3, answers: { [Q3]: 'Red, Blue, Green' } });
  assert.deepEqual(L3.asks.map((a) => [a.source, a.answer ?? null, a.text]), [['answer', null, 'Red, Blue, Green']]);
});
