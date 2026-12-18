// AskUserQuestion answers: what the owner chose becomes a decision on the item that was
// waiting for it when the answer pairs with that wait exactly; anything else, and free text,
// becomes an unsorted ask. Used by the PostToolUse hook and by the transcript sweep, which
// reconciles answers by their tool-use id and question text.
import crypto from 'node:crypto';
import { mask } from './mask.js';
import { addAsk, endWait, pkgLog, iso, clip, glog, normText, shaOf, PKG_OPEN } from './model.js';
import { parseAnswer, contentWords } from './classify.js';

/**
 * The item a question answers: the one wait on the owner in this session whose question is
 * exactly this one (`exact: true`); or, when several waits ask exactly it, none of them decides
 * (`exact: false`, `all`: every one of them, so each gates again); or else the wait that
 * overlaps it most (`exact: false`); or null. `all` always lists the waits the answer ends.
 */
export function matchWait(L, ctx, question) {
  const cands = [];
  for (const a of L.asks) {
    if (a.session === ctx.session && a.status === 'waiting') cands.push({ kind: 'ask', ask: a, ref: a.id, q: a.wait?.question ?? '' });
  }
  for (const pkg of L.packages) {
    if (pkg.owner.session !== ctx.session || !PKG_OPEN.includes(pkg.state)) continue;
    for (const r of pkg.requirements) {
      if (r.state === 'waiting' && r.wait?.on !== 'background') cands.push({ kind: 'req', pkg, req: r, ref: `${pkg.id}/${r.id}`, q: r.wait?.question ?? '' });
    }
  }
  if (!cands.length) return null;
  const nq = normText(question);
  const exacts = cands.filter((c) => normText(c.q) === nq);
  if (exacts.length === 1) return { ...exacts[0], exact: true, all: exacts };
  if (exacts.length > 1) return { ...exacts[0], exact: false, ambiguous: true, all: exacts };
  const A = contentWords(question);
  let best = null;
  let bestScore = 0;
  for (const c of cands) {
    const B = contentWords(c.q);
    let shared = 0;
    for (const w of A) if (B.has(w)) shared++;
    const score = shared ? shared / (A.size + B.size - shared) : 0;
    if (score > bestScore) { best = c; bestScore = score; }
  }
  if (best && (bestScore >= 0.3 || (cands.length === 1 && bestScore > 0))) return { ...best, exact: false, all: [best] };
  return null;
}

/**
 * What a PostToolUse(AskUserQuestion) payload is: {kind: 'answers', ...} when it carries
 * answers, {kind: 'dismissed'} when the owner gave none, {kind: 'unknown', why} otherwise.
 * A multi-select question's answer is a list of text: the labels picked, and any free text typed
 * beside them, kept item by item (WP-21/R1; recordAnswers reads it). Anything else not plainly text
 * keyed by an asked question is unknown, never a dismissal.
 */
export function answerShape(toolInput, toolResponse) {
  const questions = toolInput?.questions;
  if (!Array.isArray(questions) || !questions.length) return { kind: 'unknown', why: 'no questions in tool_input' };
  const r = toolResponse;
  if (typeof r === 'string') {
    return /declin|cancel|dismiss|reject|skipp/i.test(r) ? { kind: 'dismissed' } : { kind: 'unknown', why: 'a text response instead of answers' };
  }
  if (!r || typeof r !== 'object') return { kind: 'unknown', why: 'no tool_response' };
  if (r.cancelled || r.declined || r.rejected || r.dismissed) return { kind: 'dismissed' };
  if (!r.answers || typeof r.answers !== 'object' || Array.isArray(r.answers)) return { kind: 'unknown', why: 'no answers object' };
  const entries = Object.entries(r.answers);
  const odd = entries.find(([, v]) => v !== null && v !== undefined && typeof v !== 'string' && !(Array.isArray(v) && v.every((x) => typeof x === 'string')));
  if (odd) return { kind: 'unknown', why: `an answer is ${Array.isArray(odd[1]) ? 'a list with an item that is not text' : `a ${typeof odd[1]}, not text`}` };
  const ann = r.annotations;
  if (ann !== undefined && ann !== null && (typeof ann !== 'object' || Array.isArray(ann))) return { kind: 'unknown', why: 'annotations is not an object' };
  const asked = new Set(questions.map((q) => String(q?.question ?? '')));
  const given = entries.filter(([, v]) => (Array.isArray(v) ? v.some((x) => x.trim()) : typeof v === 'string' && v.trim()));
  const notes = Object.entries(ann ?? {}).filter(([, a]) => a && a.notes !== undefined && a.notes !== null);
  if (notes.some(([, a]) => typeof a.notes !== 'string')) return { kind: 'unknown', why: 'a note is not text' };
  const stray = [...given, ...notes].filter(([k]) => !asked.has(k));
  if (stray.length) return { kind: 'unknown', why: `answers for a question that was not asked ("${clip(stray[0][0], 40)}")` };
  if (!given.length && !notes.some(([, a]) => a.notes.trim())) return { kind: 'dismissed' };
  return { kind: 'answers', questions, answers: r.answers, annotations: ann ?? {} };
}

/**
 * What a multi-select answer, a list of text, picked: each item that is an offered label is that
 * label; any other item is free text the owner typed, kept whole as the note and never searched for
 * labels, so "Do not, under any circumstances, cancel WP-1/R1" picks no "Cancel WP-1/R1" (WP-21/R1,
 * round 49). The label equal to the item, byte for byte, wins; spacing and letter case are set aside
 * only where that leaves one label, so "-I" never becomes "-i" nor "#" "# ", and an item that could be
 * either decides nothing (rounds 50 and 51). A typed answer is read by parseAnswer instead.
 */
function pickedItems(items, labels) {
  const picked = [];
  const rest = [];
  for (const x of items) {
    const exact = labels.find((l) => l === x);
    const near = exact === undefined ? labels.filter((l) => l.trim().toLowerCase() === x.trim().toLowerCase()) : [];
    const lab = exact ?? (new Set(near).size === 1 ? near[0] : null);
    if (lab === null) rest.push(x); // as the owner typed it: spacing can be the point (round 52)
    else if (!picked.includes(lab)) picked.push(lab);
  }
  return { picked, note: rest.join(', ') };
}

/**
 * The base of an answer's id. Without a tool-use id the sweep uses the transcript event's uuid;
 * the hook uses a fallback id scoped to the session and the moment (reported by the hook), so
 * separate answers never collide.
 */
export function answerBase({ toolUseId, eventId, ctx }) {
  if (toolUseId) return String(toolUseId);
  if (eventId) return `event:${eventId}`;
  return `noid:${ctx.session}:${ctx.now}`;
}

/** The question part of an answer's id: the same text gives the same key, in any order. */
const questionKey = (question) => `q${crypto.createHash('sha256').update(normText(question)).digest('hex').slice(0, 12)}`;

/** The decision an answer makes, once it is confirmed: on the item it was waiting for (ask.decides). */
function decide(L, ctx, ask, question) {
  const d = ask.decides;
  if (!d || ask.decided) return;
  ask.decided = iso(ctx.now);
  const into = (ref) => { ask.into = [...new Set([...(ask.into ?? []), ref])]; };
  if (d.kind === 'ask') {
    const w = L.asks.find((x) => x.id === d.ref);
    if (w) w.note = mask(`answered: ${ask.answer}`);
    into(d.ref);
    return;
  }
  const [pid, rid] = d.ref.split('/');
  const pkg = L.packages.find((x) => x.id === pid);
  const req = rid ? pkg?.requirements.find((r) => r.id === rid) : null;
  if (!pkg || (rid && !req)) return;
  if (req) {
    (req.decisions ??= []).push({ at: iso(ctx.now), question: mask(question), answer: ask.answer, ask: ask.id });
    pkgLog(pkg, ctx, `decision on ${req.id}: "${clip(question, 60)}" → ${clip(ask.answer, 60)} (${ask.id})`);
  } else {
    pkgLog(pkg, ctx, `decision: "${clip(question, 60)}" → ${clip(ask.answer, 60)} (${ask.id})`);
  }
  into(d.ref);
  if (!pkg.asks.includes(ask.id)) pkg.asks.push(ask.id);
}

/**
 * Record the answers of one AskUserQuestion call.
 * - Each answer is paired with its question by the question's text (position only tells
 *   identical texts apart): its id is `${base}#q<hash of the text>` (`.2`, `.3` for the same text
 *   again; `:note` and `:notes` for free text), so the hook's row and the transcript's are one
 *   ask whatever order each lists the questions in.
 * - A first sighting ends the wait it answers at once, so that item gates again.
 * - Only an exact pairing decides: the call asks that question once, and a wait's question is
 *   exactly it. The decision (recorded on the item, with the ask bound to it) waits until the
 *   transcript confirms the answer; confirmed content replaces a different provisional row, and
 *   the target is worked out again from the confirmed question, never kept from the row.
 * - Anything that does not pair exactly decides nothing: it is an unsorted ask, for the agent.
 * - A confirmed answer that differs from one already confirmed is recorded as another unsorted
 *   ask: nothing the transcript records is dropped.
 * - A new row's time is the answer's own: `at`, the transcript event's timestamp (the sweep), or
 *   the hook's moment, which is the answer's. A transcript event with no timestamp gives a row
 *   whose time is unknown (`at_unknown`): it can approve nothing that depends on time. A row the
 *   hook recorded takes its event's time once the transcript confirms it (or none, when the event
 *   has none): the owner's event decides, never when wl happened to see it. One an older wl
 *   confirmed kept the hook's time; reading its event again changes nothing, and lib/model.js
 *   treats its time as unknown instead.
 * Returns the lines the hook shows the agent.
 */
export function recordAnswers(L, ctx, { toolUseId, eventId, questions, answers, annotations = {}, via = 'hook', at = null }) {
  const said = [];
  const base = answerBase({ toolUseId, eventId, ctx });
  // the transcript's tool result names this tool use: what it records is the owner's answer
  const seen = via === 'sweep' ? { via: 'transcript', tool_use_id: toolUseId ?? null, uuid: eventId ?? null, at: iso(ctx.now) } : null;
  const when = Number.isFinite(at) ? at : undefined; // never the sweep's own time
  const timed = (row) => { if (seen && when === undefined) row.at_unknown = true; return row; };
  const texts = questions.map((q) => String(q?.question ?? ''));
  const count = new Map();
  for (const t of texts) count.set(normText(t), (count.get(normText(t)) ?? 0) + 1);
  const occurrence = new Map();

  // the row this answer already has: by id, or (the sweep) the hook's fallback-id row of the same answer
  const existing = (id, suffix, text) => L.asks.find((a) => a.uuid === id || a.twin_of === id)
    ?? (seen ? L.asks.find((a) => a.session === ctx.session && a.source === 'answer' && !a.twin_of && !a.confirmed
      && String(a.uuid ?? '').startsWith('noid:') && a.uuid.endsWith(suffix) && a.text === mask(text)) : null);
  const confirm = (row, text, answer) => {
    if (row.text !== mask(text)) {
      row.superseded = { text: row.text, ...(row.answer !== undefined ? { answer: row.answer } : {}), at: iso(ctx.now) };
      row.text = mask(text);
      row.sha = shaOf(text);
      if (answer !== undefined) row.answer = mask(answer);
    }
    // the time of the event that confirms it, not the hook's (an old answer can't look recent);
    // `event_at` on the confirmation says it was timed so (an older wl's confirmation was not:
    // lib/model.js tooEarly treats such a row's time as unknown)
    row.confirmed = { ...seen, event_at: when !== undefined ? iso(when) : null };
    delete row.flag;
    if (when !== undefined) { row.at = iso(when); delete row.at_unknown; } else row.at_unknown = true;
  };
  const conflict = (row, id, text, answer, question) => {
    const cid = `${id}~${shaOf(text).slice(0, 12)}`;
    if (L.asks.some((a) => a.uuid === cid)) return;
    const c = timed(addAsk(L, ctx, {
      text, source: 'answer', status: 'unsorted', uuid: cid, capture: 'answer', answer, confirmed: seen, at: when,
      note: `the transcript also records this answer to "${clip(question, 80)}", which ${row.id} answered differently`,
    }).ask);
    Object.assign(c, { question: mask(question), conflicts_with: row.id, via: 'sweep' });
    glog(L, ctx, `${c.id} conflicts with ${row.id}: the transcript records two answers to one question`);
    said.push(`The transcript records another answer to "${clip(question, 80)}" than ${row.id}: captured as ${c.id} (${clip(answer ?? text, 80)}), unsorted; sort it before you stop.`);
  };

  /** The option(s) the owner picked for `question` (the k-th question of that text in the call). */
  const pickedAnswer = (question, id, suffix, chosen, alone) => {
    const nq = normText(question);
    const text = `${question} → ${chosen}`;
    let row = existing(id, suffix, text);
    if (row) {
      if (!seen || row.status === 'duplicate') return; // the hook again: the first record stands
      if (row.uuid !== id && !row.twin_of) row.twin_of = id;
      if (row.confirmed) {
        if (row.text !== mask(text)) conflict(row, id, text, chosen, question);
        return;
      }
      confirm(row, text, chosen);
      // what it decides is worked out again from the confirmed question, against what its first sighting ended
      const matching = alone ? (row.ended ?? []).filter((x) => normText(x.question) === nq) : [];
      const e = matching.length === 1 ? matching[0] : null; // exactly one wait asked it, or nothing is decided
      if (e) {
        row.decides = { kind: e.kind, ref: e.ref };
        decide(L, ctx, row, question);
      } else if (row.decides && !row.decided) {
        row.decides = null;
        if (row.status === 'sorted' && !row.sorted_by) row.status = 'unsorted';
      }
      return;
    }
    row = timed(addAsk(L, ctx, { text, source: 'answer', status: 'unsorted', uuid: id, capture: 'answer', answer: chosen, confirmed: seen, at: when }).ask);
    row.question = mask(question);
    if (seen) row.via = 'sweep';
    // at once: what was waiting for this answer gates again
    const m = matchWait(L, ctx, question);
    if (m) {
      // every wait it may answer ends at once (each gates again); only one can be decided, below
      row.ended = m.all.map((x) => ({ kind: x.kind, ref: x.ref, question: mask(x.q) }));
      for (const x of m.all) {
        if (x.kind === 'req') endWait(L, ctx, x.pkg, x.req, `answered: ${chosen}`);
        else { x.ask.status = 'unsorted'; x.ask.wait = null; }
      }
    }
    const exact = !!m?.exact && alone;
    if (exact) {
      row.status = 'sorted';
      row.decides = { kind: m.kind, ref: m.ref };
      if (seen) decide(L, ctx, row, question); // a first sighting in the transcript is confirmed already
    }
    if (exact && m.kind === 'req') {
      said.push(`Answer to "${clip(question, 80)}" recorded for ${m.ref} as ${row.id} (${clip(chosen, 80)}); ${m.ref} is ${m.req.state} again: finish it before you stop.`);
    } else if (exact) {
      said.push(`Answer to "${clip(question, 80)}" recorded as ${row.id} (${clip(chosen, 80)}); ${m.ref} was waiting on it: sort ${m.ref} now.`);
    } else if (m?.ambiguous) {
      const refs = m.all.map((x) => x.ref);
      said.push(`Answer to "${clip(question, 80)}" captured as ${row.id} (${clip(chosen, 80)}), unsorted: it may answer ${refs.join(' or ')} (each waited on this question, so wl can't tell which); their waits have ended. Sort ${row.id} into the one it answers (wl sort ${row.id} --into …) and finish ${refs.join(' and ')} before you stop.`);
    } else if (m) {
      said.push(`Answer to "${clip(question, 80)}" captured as ${row.id} (${clip(chosen, 80)}), unsorted: it may answer ${m.ref}, whose wait has ended, but ${alone ? 'that wait asked another question' : 'the call asked this question twice'}; sort ${row.id}${m.kind === 'req' ? ` (wl sort ${row.id} --into ${m.ref})` : ''} and finish ${m.ref} before you stop.`);
    } else {
      said.push(`Answer to "${clip(question, 80)}" captured as ${row.id} (${clip(chosen, 80)}), unsorted: no wait asked exactly this, so sort it before you stop.`);
    }
  };

  texts.forEach((question, i) => {
    const nq = normText(question);
    const k = (occurrence.get(nq) ?? 0) + 1;
    occurrence.set(nq, k);
    const alone = count.get(nq) === 1; // answers are keyed by question text: the same text twice can't be told apart
    const ans = answers[question];
    const extra = annotations?.[question]?.notes;
    const items = Array.isArray(ans) ? ans.filter((x) => typeof x === 'string' && x.trim()) : null; // a multi-select answer
    if (!(items ? items.length : typeof ans === 'string' && ans.trim()) && !(typeof extra === 'string' && extra.trim())) return;
    const labels = (questions[i]?.options ?? []).map((o) => o?.label).filter((l) => typeof l === 'string');
    const { picked, note } = items ? pickedItems(items, labels) : parseAnswer(typeof ans === 'string' ? ans : '', labels);
    const suffix = `#${questionKey(question)}${k > 1 ? `.${k}` : ''}`;
    const id = `${base}${suffix}`;
    if (picked.length) pickedAnswer(question, id, suffix, picked.join(', '), alone);
    for (const [kind, raw] of [['note', note], ['notes', extra]]) {
      if (!raw || !String(raw).trim()) continue;
      const text = String(raw);
      const nid = `${id}:${kind}`;
      let na = existing(nid, `${suffix}:${kind}`, text);
      if (na) {
        if (!seen || na.status === 'duplicate') continue;
        if (na.uuid !== nid && !na.twin_of) na.twin_of = nid;
        if (na.confirmed) { if (na.text !== mask(text)) conflict(na, nid, text, undefined, question); } else confirm(na, text);
        continue;
      }
      na = timed(addAsk(L, ctx, { text, source: 'answer', status: 'unsorted', note: `answer to: ${clip(question, 100)}`, uuid: nid, capture: 'answer', confirmed: seen, at: when }).ask);
      na.question = mask(question);
      if (seen) na.via = 'sweep';
      said.push(`Note "${clip(text, 80)}" captured as ${na.id} (unsorted): sort it before you stop.`);
    }
  });
  return said;
}
