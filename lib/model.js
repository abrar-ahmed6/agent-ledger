// The ledger model: asks, packages, requirements, the state machine, ids,
// ownership (owner.session + gen), the owner's-words check and the logs.
// Every function takes the ledger L and a context ctx = {session, pid, now, gen?}.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { WlError } from './errors.js';
import { timeoutFor } from './budget.js';
import { mask } from './mask.js';

export const REQ_FINAL = ['verified', 'deferred', 'cancelled'];
export const PKG_OPEN = ['active', 'queued', 'paused', 'handoff'];
export const ASK_OPEN = ['unsorted', 'approval', 'waiting'];
const DEDUPE_MS = 10 * 60 * 1000;
const LOG_MAX = 2000;

export const iso = (ms) => new Date(ms).toISOString();
export const short = (s) => (s ? String(s).slice(0, 8) : '?');

export function normText(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}
export function shaOf(text) {
  return crypto.createHash('sha256').update(normText(text)).digest('hex');
}
/**
 * Display text: the whole text is masked first, then clipped, so a cut can never leave
 * part of a secret the masking rules would no longer recognise (a quoted value can be
 * any length, so no fixed window before the cut is safe).
 */
export function clip(s, n = 80) {
  const t = mask(String(s ?? ''), Infinity).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// Log events quote user text (reasons, questions, titles), so they are masked too.
export function glog(L, ctx, event) {
  L.log.push({ at: iso(ctx.now), by: ctx.session, event: mask(event, 2000) });
  if (L.log.length > LOG_MAX) L.log.splice(0, L.log.length - LOG_MAX);
}
function plog(pkg, ctx, event) {
  pkg.log.push({ at: iso(ctx.now), by: ctx.session, event: mask(event, 2000) });
}

// ---------- sessions and processes ----------

export function touchSession(L, ctx, fields = {}) {
  if (!L.sessions[ctx.session]) {
    // gen: the order in which sessions appeared, which fences lineage transfers
    L.seq.session = (L.seq.session ?? 0) + 1;
    L.sessions[ctx.session] = { first: iso(ctx.now), pid: null, cwd: '', attended: false, gen: L.seq.session };
  }
  const s = L.sessions[ctx.session];
  s.last_seen = iso(ctx.now);
  if (ctx.pid) {
    if (s.pid !== ctx.pid) s.pid_start = fields.pidStart ?? null;
    s.pid = ctx.pid;
  }
  if (fields.pidStart && !s.pid_start) s.pid_start = fields.pidStart;
  for (const k of ['cwd', 'entrypoint']) if (fields[k]) s[k] = fields[k];
  if (fields.attended !== undefined) s.attended = !!fields.attended;
  return s;
}

/** Start time of a process, as `ps -o lstart=` prints it, or null. */
export function pidStart(pid) {
  if (!pid) return null;
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: timeoutFor(3000) });
  if (r.status !== 0) return null;
  return r.stdout.trim().replace(/\s+/g, ' ') || null;
}

/** False only when the process is provably gone (or its pid was reused). */
export function isAlive(pid, start) {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return false;
  }
  if (start) {
    const now = pidStart(pid);
    if (now && now !== start) return false;
  }
  return true;
}

// ---------- the owner's words ----------
//
// An approval (defer, cancel, pause, a claim, a contract change, accepting stale evidence, an
// audit acknowledgement) quotes the owner. What wl can be sure of it checks; the rest is shown
// back to the owner instead of proven: every accepted approval goes to L.approvals, and the
// Stop hook and wl status show it ("On your words this turn: cancelled WP-1/R2, ...").
// Checked:
// - the quote is a whole owner message, or a passage of at least 12 characters of one, that a
//   hook captured and the session's own transcript confirms (quotable(), a.confirmed);
// - that message was said no earlier than the turn its target was made in (the creator
//   session's last typed prompt before it, fixed when the target is made: target.turn), and
//   after whatever the operation needs newer words than (`after`, target.since);
// - the quote itself names no package or requirement other than its target (WP-3 also covers
//   its own requirements), and for defer, pause and cancel it does not say both to keep and to
//   drop work, nor only the other one.
// Sorting an ask never widens or narrows what its words approve. Every refusal says what to
// quote instead, or to ask the owner to say it again.

function normQuote(s) {
  return normText(s)
    .replace(/[“”«»„]/g, '"').replace(/[‘’‚]/g, "'")
    .replace(/^["'\s]+/, '').replace(/["'\s.!?…]+$/, '');
}

// What the owner actually wrote or chose, as captured by a hook process: the prompt hook
// ('hook'), the transcript sweep ('sweep'), the answer hook ('answer'), or a review-page
// record imported through `wl hook import`. A `wl add` row ('cli'), whatever its --source,
// and the question an agent asked never count. And only once the session's own transcript
// confirms it: a typed or queued event with that text (and its uuid), an answer by its
// tool_use_id, an import by its receipt in a hook-output event. Hook input alone is
// unauthenticated (anyone can pipe JSON into `wl hook prompt`), so it stays provisional.
const HOOK_CAPTURES = new Set(['hook', 'sweep', 'answer']);
export const OWNER_SOURCES = new Set(['prompt', 'queued', 'answer', 'review-page', 'in-app']);
function quotable(a) {
  if (!HOOK_CAPTURES.has(a.capture) || a.status === 'duplicate') return null;
  if (a.source === 'prompt' || a.source === 'queued') return a.text;
  if (a.source === 'answer') return a.answer !== undefined ? a.answer : a.text; // the chosen option, or the owner's free-text note
  if ((a.source === 'review-page' || a.source === 'in-app') && a.ref) return a.text;
  return null;
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
/** The text names `ref` (WP-3, WP-3/R2, A-12) as a whole token. */
export function names(text, ref) {
  return new RegExp(`(^|[^A-Za-z0-9])${esc(ref)}(?![0-9])`, 'i').test(String(text ?? ''));
}
// Package and requirement references: WP-3, WP-3/R2, or R2 on its own.
const REFS = /(?<![A-Za-z0-9/])(WP-\d+)(?:\/(R\d+))?(?![A-Za-z0-9])|(?<![A-Za-z0-9/])(R\d+)(?![A-Za-z0-9])/gi;
/** The references in `text` that are not the target (a package covers its own requirements). */
function otherRefs(text, pkg, req) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(REFS)) {
    if (m[1]) {
      const p = m[1].toUpperCase();
      const r = m[2]?.toUpperCase();
      if (p !== pkg?.id || (r && r !== req?.id)) out.add(r ? `${p}/${r}` : p);
    } else if (m[3].toUpperCase() !== req?.id) out.add(m[3].toUpperCase());
  }
  return [...out];
}

// What a quote says to do with the work: keep it for later, or drop it.
const KEEP_WORDS = 'defer(?:s|red|ring|ral)?|postpon(?:e|es|ed|ing)|paus(?:e|es|ed|ing)|later|keep(?:s|ing)?|kept|hold(?:s|ing)?|wait(?:s|ed|ing)?';
const DROP_WORDS = 'cancel(?:s|led|ed|ling|ing|lation)?|drop(?:s|ped|ping)?|abandon(?:s|ed|ing)?';
const KEEPS = new RegExp(`\\b(?:${KEEP_WORDS})\\b`, 'i');
const DROPS = new RegExp(`\\b(?:${DROP_WORDS})\\b`, 'i');
// an explicit negation of the operation: "do not cancel", "don't defer", "never pause",
// "under no circumstances cancel"
const NEGATION = String.raw`(?:under\s+no\s+circumstances|in\s+no\s+case|by\s+no\s+means|do\s+not|does\s+not|did\s+not|don't|doesn't|didn't|dont|never|not|no\s+need\s+to|should\s+not|shouldn't|must\s+not|mustn't|will\s+not|won't|cannot|can\s+not|can't|stop)`;
// "no cancelling", "no deferring": "no" right before the operation's -ing form negates it too
// (and only that form: "to no later than Friday" says nothing against deferring)
const KEEP_GERUNDS = 'deferring|pausing|postponing|keeping|holding|waiting';
const DROP_GERUNDS = 'cancell?ing|dropping|abandoning';
const negated = (words, gerunds) => new RegExp(String.raw`\b(?:${NEGATION}\s+(?:[\w']+\s+){0,2}?(?:${words})|no\s+(?:${gerunds}))\b`, 'i');
// words that leave a negation pointing past them, at what comes next: intensifiers and the like
// ("don't ever, ever cancel", "do not under any circumstances, cancel", "don't you dare, pause")
const ASIDE = String.raw`(?:ever|even|really|actually|just|please|kindly|yet|again|now|still|anymore|absolutely|seriously|honestly|simply|possibly|accidentally|you|dare|repeat|at\s+all|whatsoever|at\s+any\s+(?:point|time|cost)|under\s+any\s+circumstances?|in\s+any\s+(?:case|way|event)|for\s+any\s+reason|(?:at\s+least\s+)?for\s+now|at\s+least|this\s+(?:time|week|month|sprint|release)|today|tonight|tomorrow|i\s+(?:repeat|mean|beg\s+you))`;
// a negation set off before the operation: by a comma, a parenthesis, a spaced or long dash, or
// an ellipsis, right after it or after asides only ("do not, under any circumstances, cancel",
// "do not (ever) cancel", "do not... cancel", "please don't ever, ever cancel").
// A bare "no," is left out ("No, cancel it" answers something else, then instructs); a hyphen
// inside a word is no break ("a stop-gap").
const NEGATION_THEN_BREAK = new RegExp(String.raw`\b${NEGATION}(?:\s+${ASIDE})*\s*(?:,|\(|\s-\s|[—–]|\.{2,}|…)`, 'i');
// any negation in a stretch of the owner's words (a hyphen inside a word is none: "a stop-gap")
const NEGATION_WORD = new RegExp(String.raw`\b${NEGATION}\b(?!-)`, 'i');
// words that may open an instruction of its own before the operation ("just cancel", "so please defer")
const LEAD_IN = String.raw`(?:please|kindly|just|simply|so|then|and|but|now|ok|okay|yes|instead|rather|also|go\s+ahead\s+and|feel\s+free\s+to|you\s+(?:can|may|could)|we\s+(?:can|could)|let's|let\s+us)`;
const LEAD_INS_ONLY = new RegExp(String.raw`^(?:${LEAD_IN}(?:\s+${LEAD_IN})*)?$`, 'i');
// a line that ends on a negation, wrapped before the operation: "Please do not\ncancel WP-1/R1"
const NEGATION_AT_END = new RegExp(String.raw`\b${NEGATION}\s*$`, 'i');
const NEGATED_KEEP = negated(KEEP_WORDS, KEEP_GERUNDS);
const NEGATED_DROP = negated(DROP_WORDS, DROP_GERUNDS);
const opKind = (op) => (op === 'cancel' ? 'drop' : op === 'defer' || op === 'pause' ? 'keep' : null);
function opProblem(text, op) {
  const kind = opKind(op);
  if (!kind) return '';
  const s = String(text ?? '').replace(/[’‘]/g, "'");
  const no = (kind === 'drop' ? NEGATED_DROP : NEGATED_KEEP).exec(s)?.[0];
  if (no) return `says not to ${op} ("${no}")`;
  const keep = KEEPS.exec(s)?.[0];
  const drop = DROPS.exec(s)?.[0];
  if (keep && drop) return `says both to keep and to drop work ("${keep}", "${drop}"), so it does not say which`;
  if (kind === 'drop' && keep) return `says to keep the work for later ("${keep}"), not to cancel it`;
  if (kind === 'keep' && drop) return `says to drop the work ("${drop}"), not to ${op} it`;
  return '';
}

// Characters that continue a word or a reference: a passage may not start or end inside one, so
// "cancel wp-1/r1" is no passage of "cancel wp-1/r10", nor "ancel" of "cancel".
const WORDY = /[\p{L}\p{N}_/-]/u;
/** `w` sits in `t` at `i` on whole words and references (it starts and ends at a word's edge). */
function alignedAt(t, w, i) {
  const end = i + w.length;
  const before = i === 0 || !WORDY.test(t[i - 1]) || !WORDY.test(w[0]);
  const after = end === t.length || !WORDY.test(t[end]) || !WORDY.test(w[w.length - 1]);
  return before && after;
}
/** Where `w` occurs in `t` on whole words and references: 'aligned', 'cut' (only through a word), or ''. */
function passageIn(t, w) {
  if (!w) return '';
  let cut = false;
  for (let i = t.indexOf(w); i !== -1; i = t.indexOf(w, i + 1)) {
    if (alignedAt(t, w, i)) return 'aligned';
    cut = true;
  }
  return cut ? 'cut' : '';
}

// Where a clause starts or ends: sentence punctuation (an ellipsis is none), a line break, a
// comma, or a joining word. A sentence ends at . ! ? (not an ellipsis) or a line break.
const CLAUSE_BREAK = /(?<!\.)\.(?!\.)|[;:!?\n]|,\s|\s(?:and|but|then|also|while|so)\s/gi;
const SENTENCE_END = /(?<!\.)\.(?!\.)|[!?\n]/g;
// a message this short is shown to the owner whole with an approval made on its words; a longer
// one from the sentence or line before the quote to its end (a later retraction, a wrapped
// negation), up to this many characters
const SHOW_WHOLE = 600;
// normText, but a run of whitespace that holds a line break stays one line break: separate lines
// (bullets, one instruction per line) are separate clauses and sentences
const keepLines = (s) => String(s ?? '').normalize('NFKC').toLowerCase()
  .replace(/[“”«»„]/g, '"').replace(/[‘’‚]/g, "'")
  .replace(/\s+/g, (m) => (m.includes('\n') ? '\n' : ' ')).trim();
/**
 * The owner's message around a quoted passage (normalized, punctuation and line breaks kept):
 * the clause or clauses it sits in, its whole sentence, whether that sentence is a question, and
 * a negation set off by a comma earlier in the sentence ("Do not, under any circumstances, ...").
 * A passage the agent cut out of "Do not cancel WP-1/R1" or "Should we cancel WP-1/R1?" is
 * judged by what the owner said around it, not by the passage alone. null when it can't be placed.
 */
function clauseAround(text, w) {
  if (!w) return null;
  const t = keepLines(text);
  // the quote is normalized with spaces; in the message a space of it may be a line break
  const pat = new RegExp(esc(w).replace(/ /g, '[ \\n]'), 'g');
  let i = -1;
  let len = 0;
  for (const m of t.matchAll(pat)) {
    if (alignedAt(t, m[0], m.index)) { i = m.index; len = m[0].length; break; }
  }
  if (i === -1) return null;
  let start = 0;
  let end = t.length;
  for (const m of t.matchAll(CLAUSE_BREAK)) {
    if (m.index + m[0].length <= i) start = m.index + m[0].length; // a break wholly before the passage
    else if (m.index >= i + len) { end = m.index; break; } // the first break after it
  }
  let sStart = 0;
  for (const m of t.matchAll(SENTENCE_END)) {
    if (m.index < i) sStart = m.index + 1;
    else break;
  }
  const after = new RegExp(SENTENCE_END.source).exec(t.slice(i + len));
  const sEnd = after ? i + len + after.index + after[0].length : t.length;
  // the line before, when it ends on a negation the sentence wraps from ("Please do not\ncancel …")
  let from = sStart;
  let dangling = '';
  if (sStart > 0 && t[sStart - 1] === '\n') {
    const prevStart = t.lastIndexOf('\n', sStart - 2) + 1;
    const m = NEGATION_AT_END.exec(t.slice(prevStart, sStart - 1));
    if (m) { dangling = m[0].trim(); from = prevStart; }
  }
  const sentence = t.slice(from, sEnd).trim();
  // shown with the approval: the sentence or line before the passage's sentence, through the end
  let winStart = 0;
  for (const m of t.matchAll(SENTENCE_END)) {
    if (m.index < from - 1) winStart = m.index + 1;
    else break;
  }
  return {
    clause: t.slice(start, end).trim(),
    sentence,
    // the sentence before the quote's clause, the clause before the quote, and the quote itself
    pre: t.slice(sStart, start),
    lead: t.slice(start, i).trim(),
    passage: t.slice(i, i + len),
    question: after?.[0] === '?',
    interrupted: dangling || (NEGATION_THEN_BREAK.exec(t.slice(sStart, i))?.[0] ?? ''),
    // what the owner is shown with the approval: the whole message when it is short, else from the
    // sentence before the quote to the message's end (approvalText clips it at SHOW_WHOLE)
    // A run-on sentence before the quote is cut to its last 200 characters, so the quote's own
    // sentence always fits.
    shown: t.length <= SHOW_WHOLE ? t : (from - winStart > 200 ? `…${t.slice(from - 200).trimStart()}` : t.slice(winStart).trim()),
  };
}

/**
 * For defer, pause and cancel: a negation before the quote's operation that may say not to do it
 * ('' when there is none). In the quote's own clause, any negation before the operation word
 * counts, however far ("please don't you ever under any circumstances defer"); earlier in its
 * sentence, one counts unless the quote opens an instruction of its own: "Don't worry about the
 * tests, cancel WP-1/R2" approves, "I don't want you to ever, ever cancel WP-1/R1" does not.
 * When unsure, refuse, and say what to quote instead.
 */
function negationBefore(around, op, id) {
  const kind = opKind(op);
  if (!kind) return '';
  const word = (kind === 'drop' ? DROPS : KEEPS).exec(around.passage);
  const instead = 'so wl can\'t tell it approves this (quote words of theirs that say it as an instruction of its own)';
  const near = NEGATION_WORD.exec(`${around.lead} ${word ? around.passage.slice(0, word.index) : ''}`)?.[0];
  if (near) return `in ${id} the owner's words say "${near}" before it ("${clip(around.sentence, 70)}"), ${instead}`;
  const earlier = NEGATION_WORD.exec(around.pre)?.[0];
  if (earlier && !LEAD_INS_ONLY.test(around.lead)) return `in ${id} the owner's sentence says "${earlier}" before it, and the quote does not start an instruction of its own ("${clip(around.sentence, 70)}"), ${instead}`;
  return '';
}

const refOf = (target) => (target?.pkg ? (target.req ? `${target.pkg.id}/${target.req.id}` : target.pkg.id) : target?.ask ? target.ask.id : '');

/**
 * A passage of `text` that could be quoted for this target: a clause of 12 characters or more
 * that names no other package or requirement, says this operation (or neither), and that
 * masking leaves as it is. One that names the target is preferred.
 */
function passageFor(text, target, op) {
  const parts = String(text ?? '').split(/[.;:!?\n]+|,\s+|\s+(?:and|but|then|also|while)\s+/i)
    .map((s) => s.trim().replace(/^["'“‘(]+|["'”’)]+$/g, '').trim()).filter(Boolean);
  const fits = (s) => normQuote(s).length >= 12 && s.length <= 120 && mask(s) === s
    && (!target?.pkg || !otherRefs(s, target.pkg, target.req).length) && !opProblem(s, op);
  const ref = refOf(target);
  return parts.find((s) => fits(s) && ref && names(s, ref)) ?? parts.find(fits) ?? null;
}
function quoteInstead(hits, target, op) {
  for (const a of hits) {
    if (a.attribution === 'note-prefix') continue;
    const s = passageFor(quotable(a), target, op);
    if (s) return `quote only the part about ${refOf(target)}, for example --owner "${s}", or ask the owner to say it again`;
  }
  return `ask the owner to say it again${refOf(target) ? ` about ${refOf(target)} alone` : ''}`;
}

/** The creator session's last owner prompt or queued message at or before `ms`: [ask, time], or null. */
function promptBefore(L, ms, creator) {
  let best = null;
  for (const a of L.asks) {
    if (a.session !== creator || (a.source !== 'prompt' && a.source !== 'queued') || !HOOK_CAPTURES.has(a.capture) || a.status === 'duplicate') continue;
    const t = Date.parse(a.at);
    if (t <= ms && (!best || t > best[1])) best = [a, t];
  }
  return best;
}
/** The creator session's newest pending prompt marker (a note-prefixed prompt the hook recorded). */
function latestPendingPrompt(L, session) {
  const list = L.sessions?.[session]?.pending_prompts ?? [];
  for (let i = list.length - 1; i >= 0; i--) if (list[i]) return list[i];
  return null;
}
/** The turn a package or requirement is made in, fixed when it is made: {ask, at} of the creator's last prompt, or null. */
function turnNow(L, ctx) {
  const pending = latestPendingPrompt(L, ctx.session);
  const b = promptBefore(L, ctx.now, ctx.session);
  if (pending) {
    const pendingAt = Date.parse(pending.at) || 0;
    if (!pending.resolved) {
      if (!b || pendingAt >= b[1]) return { pending: pending.id, by: ctx.session };
    } else {
      const markerAt = pending.resolved.at ? Date.parse(pending.resolved.at) : NaN;
      if (!b) return { pending: pending.id, by: ctx.session };
      if (!Number.isFinite(markerAt)) {
        if (pendingAt >= b[1]) return { pending: pending.id, by: ctx.session };
      } else if (markerAt >= b[1]) return { pending: pending.id, by: ctx.session };
    }
  }
  return b ? { ask: b[0].id, at: b[0].at } : null;
}
/**
 * The earliest the owner's words about `thing` may have been said: the start of the turn it was
 * made in. That is its fixed turn, or a later prompt of that turn that the sweep found afterwards
 * (one the hook missed); with no prompt known before it, the moment it was made. A pending
 * note-prefixed turn marker is read from its transcript event first: unresolved or untimed
 * refuses time-dependent approval (WP-22/R1, round 52).
 */
function turnStart(L, thing, creator) {
  const created = Date.parse(thing.created);
  if (thing.turn?.pending) {
    const by = thing.turn.by ?? creator;
    const marker = (L.sessions?.[by]?.pending_prompts ?? []).find((p) => p && p.id === thing.turn.pending);
    if (!marker) return { error: "it was made in a turn whose boundary record is missing, so wl can't tell whether the words came after it" };
    if (!marker.resolved) {
      return { error: `it was made in a turn whose owner message has not been read yet (a note-prefixed prompt at ${marker.at}), so wl can't tell whether the words came after it: read that session's transcript first (wl sweep), or ask the owner to say it again` };
    }
    const at = marker.resolved.at ? Date.parse(marker.resolved.at) : NaN;
    if (!Number.isFinite(at)) {
      return { error: "the transcript recorded no time for the owner message of the turn it was made in, so wl can't tell whether the words came after it" };
    }
    const found = promptBefore(L, created, by);
    return { at: Math.max(at, found ? found[1] : -Infinity) };
  }
  const fixed = thing.turn ? Date.parse(thing.turn.at) : -Infinity;
  const found = promptBefore(L, created, creator);
  const t = Math.max(fixed, found ? found[1] : -Infinity);
  return { at: Number.isFinite(t) ? t : created };
}

const creatorOf = (pkg) => pkg.created_by ?? pkg.log?.[0]?.by ?? pkg.owner.session;
function reqCreator(pkg, req) {
  if (req.created_by) return req.created_by;
  const e = (pkg.log ?? []).find((x) => String(x.event).startsWith(`added ${req.id}`));
  return e?.by ?? creatorOf(pkg);
}

/**
 * An answer the hook recorded first and an older wl confirmed: that wl kept the hook's time, not
 * the time of the event that confirmed it, and reading the event again does not change the row.
 * Its time counts as unknown, for every row the older wl confirmed, whether or not its event is
 * ever read again. (Rows the current wl confirms carry event_at on their confirmation, and rows
 * the sweep records first, `via` sweep, always had their event's time.)
 */
const hookTimed = (a) => a.source === 'answer' && a.capture === 'answer' && !a.via && !!a.confirmed && !Object.hasOwn(a.confirmed, 'event_at');

/**
 * Why the message `a` was said too early for this approval ('' when it was not). Its time is its
 * own event's in the transcript; when the transcript recorded none (`at_unknown`), or an older wl
 * kept the hook's time on confirming it (hookTimed), nothing that depends on time can be approved
 * with it.
 */
function tooEarly(L, a, target, after) {
  const timed = target || (after !== null && after !== undefined);
  if (timed && a.at_unknown) return `the transcript records no time for ${a.id}, so wl can't tell whether it was said in time`;
  if (timed && hookTimed(a)) return `${a.id} was confirmed by an older wl, which kept the hook's time instead of its event's, so wl can't tell whether it was said in time`;
  const at = Date.parse(a.at);
  if (after !== null && after !== undefined && !(at > after)) return `it was said before that (${a.id} at ${a.at})`;
  if (!target) return '';
  if (target.ask) return at > Date.parse(target.ask.at) ? '' : `it was said before ${target.ask.id} (${a.id} at ${a.at})`;
  if (target.since !== undefined && target.since !== null && !(at > target.since)) {
    return `it was said before ${target.sinceWhat ?? 'that'} (${a.id} at ${a.at})`;
  }
  if (!target.pkg) return '';
  const { pkg, req } = target;
  const ref = refOf(target);
  const start = req ? turnStart(L, req, reqCreator(pkg, req)) : turnStart(L, pkg, creatorOf(pkg));
  if (start.error) return start.error;
  if (at < start.at) return `it was said before ${ref} existed (${a.id} at ${a.at}; ${ref} was made in a later turn, ${req ? req.created : pkg.created}): the owner's words must come with or after what they approve`;
  return '';
}

const APPROVALS_MAX = 500;
const DONE = {
  defer: 'deferred', cancel: 'cancelled', pause: 'paused', claim: 'claimed', contract: 'changed the contract of',
  'take-over': 'took over', 'audit-ack': 'acknowledged', 'accept-stale': 'accepted stale evidence in',
  review: 'recorded an independent review of', base: 'gave a base to',
  'escape-fix': 'closed without proof', // recorded by an older wl; an escape now closes only by proof (WP-13/R12)
};
/**
 * One approval as the owner reads it: "cancelled WP-1/R2, 'skip the CI part' (A-12)". With
 * `by`, the session that acted is named too (an approval made in a session this one replaced).
 */
export function approvalText(x, { by = false } = {}) {
  const answered = x.question ? `, your answer to "${clip(x.question, 50)}"` : '';
  const actor = by && x.session ? `, by session ${short(x.session)}` : '';
  const clause = x.clause ? ` in "${clip(String(x.clause).replace(/\n/g, ' / '), SHOW_WHOLE)}"` : '';
  const detail = x.detail ? ` [${clip(x.detail, 160)}]` : '';
  return `${DONE[x.op] ?? `${x.op ?? 'approved'}:`} ${x.target || '(no target)'}, '${clip(x.quote, 60)}'${clause}${detail} (${x.ask}${answered}${actor})`;
}

/** Keep every notice the owner has not been shown; past `max`, drop the oldest shown ones. */
export function trimShown(list, max) {
  let extra = list.length - max;
  if (extra <= 0) return list;
  return list.filter((x) => !(x.shown && extra-- > 0));
}

/**
 * Record what was decided without the owner's words, to be shown to them as such at the next Stop and
 * in wl status, as an approval is: a check changed on a reviewer's ref, an independent review the agent
 * reports. A reviewer's name and verdict are text the agent gives, so they prove nothing (spec audit,
 * V2.1 §55; WP-2/R10).
 */
export function recordUnworded(L, ctx, { op, target, quote, detail = '' }) {
  L.approvals ??= [];
  L.approvals.push({
    at: iso(ctx.now), session: ctx.session ?? null, op, target, ask: 'no owner words', unworded: true, quote: mask(quote),
    ...(detail ? { detail: mask(detail) } : {}),
  });
  L.approvals = trimShown(L.approvals, APPROVALS_MAX); // one not shown to the owner yet is never dropped
}

/**
 * Check the owner's words for an approval (see the section comment). When they are accepted for
 * an operation or a target, the approval is recorded in L.approvals as
 * {at, session, op, target, ask, quote}: `ctx` gives the time and the session, `what` names a
 * target that is not a package, requirement or ask. Returns {ask, source}; a refusal throws,
 * saying why and what to quote instead.
 */
export function checkOwnerWords(L, words, { target = null, after = null, op = null, ctx = null, what = null } = {}) {
  if (!words || !String(words).trim()) {
    throw new WlError(`this needs the owner's words, quoted: --owner "<their exact words>"`);
  }
  const w = normQuote(words);
  const q = `"${clip(words, 60)}"`;
  const hits = [];
  let partOf = null;
  let cutIn = null;
  for (let i = L.asks.length - 1; i >= 0; i--) {
    const a = L.asks[i];
    const own = quotable(a);
    if (own === null) continue;
    const t = normQuote(own);
    const where = t === w ? 'aligned' : passageIn(t, w);
    if (where === 'aligned' && (t === w || w.length >= 12)) hits.push(a);
    else if (where && w.length < 12 && !partOf) partOf = a;
    else if (where === 'cut' && !cutIn) cutIn = a;
  }
  if (!hits.length) {
    if (partOf) throw new WlError(`${q} is only part of ${partOf.id}: quote the whole message, or at least 12 characters of it on whole words and references (wl status --asks lists it)`);
    if (cutIn) throw new WlError(`${q} cuts through a word or a reference in ${cutIn.id} (for example WP-1/R1 out of WP-1/R10): quote whole words and whole references, or ask the owner to say it again (wl status --asks lists it)`);
    throw new WlError(`${q} is not in any captured owner message (a typed or queued message, an option they chose, or a review-page record imported by the hook; wl add rows never count). Quote them exactly (wl status --asks lists them); if they said it somewhere else, ask them to say it again here`);
  }
  // newest by the event time, not by array position: a delayed sweep can append an earlier event
  // after a later hook capture; ties keep the latest appended row as before
  if (hits.length > 1) {
    const order = new Map(L.asks.map((a, i) => [a, i]));
    const time = (a) => { const t = Date.parse(a.at); return Number.isFinite(t) ? t : 0; };
    hits.sort((x, y) => (time(y) - time(x)) || ((order.get(y) ?? 0) - (order.get(x) ?? 0)));
  }
  const confirmed = hits.filter((a) => a.confirmed);
  if (!confirmed.length) {
    throw new WlError(`${q} matches ${hits[0].id}, but ${hits[0].id} is not confirmed: no event in its session's transcript records it (hook input alone, which anyone can forge, or a transcript wl cannot read), so it can't authorise anything; ask the owner to say it again`);
  }
  const ref = refOf(target);
  // the quote itself: what it names and what it says to do (never the rest of the message)
  if (target?.pkg) {
    const others = otherRefs(words, target.pkg, target.req);
    if (others.length) throw new WlError(`${q} is not about ${ref}: it names ${others.join(', ')}; ${quoteInstead(confirmed, target, op)}`);
  }
  if (target?.ask && !names(words, target.ask.id)) {
    throw new WlError(`${q} does not name ${target.ask.id}: quote the owner's words that name it, or ask the owner to say it again ("take over ${target.ask.id}")`);
  }
  const bad = opProblem(words, op);
  if (bad) throw new WlError(`${q} ${ref ? `(for ${ref}) ` : ''}${bad}; ${quoteInstead(confirmed, target, op)}`);
  const why = [];
  for (const a of confirmed) {
    // a newer ambiguous note-prefix ask never falls back to an older matching approval
    if (a.attribution === 'note-prefix') {
      throw new WlError(`${q}: in ${a.id} the words were captured after a note-shaped prefix whose author wl can't verify (the app's notes and an owner who typed that shape arrive as the same blocks), so it is visible only and can't authorise this; ask the owner to say it again without the tag-shaped prefix`);
    }
    // what the owner said around the passage: a negation of the operation or a question in its
    // clause means these words don't approve it, whatever the passage alone says
    const around = clauseAround(quotable(a), w);
    let reason = '';
    if (!around) reason = `wl can't place the quote in ${a.id}`;
    else if (around.question && (op || target || what)) reason = `in ${a.id} it is part of a question ("${clip(around.sentence, 70)}"), not an instruction`;
    else if (around.interrupted && (op || target || what)) reason = `in ${a.id} the owner's sentence says "${around.interrupted.replace(/[,—–-]\s*$/, '').trim()}" before it ("${clip(around.sentence, 70)}"), so it does not approve this`;
    else if (op) {
      const said = opProblem(around.clause, op);
      reason = said ? `in ${a.id} the words around it ${said}` : negationBefore(around, op, a.id);
    }
    reason ||= tooEarly(L, a, target, after);
    if (!reason) {
      if (op || target || what) {
        L.approvals ??= [];
        L.approvals.push({
          at: iso(ctx?.now ?? Date.now()), session: ctx?.session ?? null, op: op ?? null, target: what ?? ref, ask: a.id, quote: mask(String(words)),
          ...(around.shown && around.shown.replace(/[.!?\s]+$/, '') !== w ? { clause: mask(around.shown) } : {}), // the owner's words around it, shown with the quote
          ...(a.source === 'answer' && a.question ? { question: a.question } : {}), // a short answer is read with its question
        });
        L.approvals = trimShown(L.approvals, APPROVALS_MAX); // an approval not yet shown to the owner is never dropped
      }
      return { ask: a.id, source: a.source };
    }
    why.push(`${a.id} has those words, but ${reason}`);
  }
  throw new WlError(`${q}: ${why[0]}; ask the owner to say it again`);
}

/** wl audit --ack: the owner has seen the recorded breaks (their words must come after the last one). */
export function ackAudit(L, ctx, { owner }) {
  const acked = L.audit?.acked ?? 0;
  const open = (L.audit?.breaks ?? []).filter((b) => b.kind !== 'start' && !(acked >= b.n));
  if (!open.length) return { noop: true };
  const last = open.at(-1);
  const w = checkOwnerWords(L, owner, { after: Date.parse(last.at), op: 'audit-ack', ctx, what: `the ledger edits through #${last.n}` });
  L.audit.acked = last.n;
  L.audit.acked_by = { ask: w.ask, quote: mask(owner), at: iso(ctx.now), session: ctx.session };
  glog(L, ctx, `audit: breaks through #${last.n} acknowledged (owner: "${clip(owner, 50)}", ${w.ask})`);
  return { through: last.n, ask: w.ask };
}

// ---------- asks ----------

export function getAsk(L, id) {
  const a = L.asks.find((x) => x.id.toLowerCase() === String(id).toLowerCase());
  if (!a) throw new WlError(`no ask ${id}`);
  return a;
}

const PAIR_MS = 24 * 60 * 60 * 1000;

/**
 * Capture an ask. `capture` says who saw it: the prompt hook ('hook', with `mark`, the
 * transcript size when the hook ran), the transcript sweep ('sweep', with the event
 * uuid), a CLI command ('cli') or the answer hook ('answer'). Separate events are never
 * merged by text alone, and nothing is merged while the relationship is uncertain; only
 * what ids prove is one event:
 * - the same event uuid;
 * - the same --ref for the same source and the same provenance (a `wl add` row never
 *   suppresses a hook import of that ref; it gives way to it), and for a hook import the same
 *   payload too (its receipt), held by a row the transcript confirmed or by one of this session:
 *   an edited record is the owner speaking again, and another session's provisional row never
 *   suppresses this one (the one whose receipt the transcript confirms supersedes open
 *   provisional rows, lib/sweep.js);
 * - a hook capture and the transcript's record of it: each typed or queued event pairs
 *   with the oldest unpaired hook capture of the same text in the session, one to one (a
 *   second hook capture at the same transcript position that no event claims is a second
 *   registration of one submission: the sweep marks it a duplicate);
 * - repeating the same `wl add` within 10 minutes (a command repeated is a no-op).
 */
const provenance = (capture) => (capture === 'cli' ? 'cli' : 'hook');

export function addAsk(L, ctx, { text, source, uuid, ref, status = 'unsorted', note = '', at, session, capture, answer, mark, create = true, confirmed = null, receipt = null, attribution = null }) {
  const sess = session ?? ctx.session;
  const atMs = at ?? ctx.now;
  const sha = shaOf(text);
  const how = capture ?? (uuid ? 'sweep' : source === 'prompt' ? 'hook' : source === 'answer' ? 'answer' : 'cli');
  if (uuid) {
    const byUuid = L.asks.find((a) => a.uuid === uuid);
    if (byUuid) {
      if (attribution && !byUuid.attribution) byUuid.attribution = attribution;
      return { ask: byUuid, dup: 'uuid' };
    }
  }
  let displaced = null;
  if (ref) {
    const same = L.asks.filter((a) => a.ref === ref && a.source === source);
    const samePayload = (a) => (receipt && a.receipt ? a.receipt === receipt : a.sha === sha) && (!!a.confirmed || a.session === sess);
    const byRef = same.find((a) => provenance(a.capture) === provenance(how) && (provenance(how) === 'cli' || samePayload(a)));
    if (byRef) return { ask: byRef, dup: 'ref' };
    // an agent-typed row with this ref gives way to the record the hook path imports
    if (provenance(how) === 'hook') displaced = same.find((a) => a.capture === 'cli' && ASK_OPEN.includes(a.status)) ?? null;
  }
  // a capture moved to a successor by lineage is still the one its own session's transcript records
  const mine = (a, ms) => (a.session === sess || a.moved_from === sess || a.adopted_from === sess) && a.sha === sha && Math.abs(Date.parse(a.at) - atMs) <= ms;
  const find = (pred, ms, oldestFirst = false) => {
    const n = L.asks.length;
    for (let k = 0; k < n; k++) {
      const a = L.asks[oldestFirst ? k : n - 1 - k];
      if (mine(a, ms) && pred(a)) return a;
    }
    return null;
  };
  let same = null;
  if (how === 'sweep' && (source === 'prompt' || source === 'queued')) {
    // A note-prefixed event is a distinct, uncertain submission: it never pairs with an ordinary
    // hook capture of the same text (even if that hook is pending because its own event is delayed).
    // Pairing it would discard attribution and could turn a refusal into authority.
    if (!attribution) {
      same = find((a) => a.capture === 'hook' && a.source === 'prompt' && !a.uuid && a.status !== 'duplicate' && !a.attribution, PAIR_MS, true);
      if (same) {
        same.uuid = uuid;
        // the session's transcript records this hook capture: it is the owner's, confirmed
        if (confirmed) { same.confirmed = confirmed; delete same.flag; }
      }
    }
  } else if (how === 'cli') {
    same = find((a) => a.capture === 'cli' && a.source === source, DEDUPE_MS);
  }
  if (same) return { ask: same, dup: 'text' };
  if (!create) return { ask: null, dup: null }; // pairing only: history never becomes a new ask
  L.seq.ask += 1;
  const ask = {
    id: `A-${L.seq.ask}`, at: iso(atMs), session: sess, source, capture: how, text: mask(text), sha,
    status, into: [], similar: [], note: mask(note),
  };
  if (uuid) ask.uuid = uuid;
  if (ref) ask.ref = ref;
  if (confirmed) ask.confirmed = confirmed;
  if (receipt) ask.receipt = receipt;
  if (attribution) ask.attribution = attribution;
  if (mark !== undefined && mark !== null) ask.mark = mark;
  if (answer !== undefined) ask.answer = mask(answer);
  L.asks.push(ask);
  glog(L, ctx, `captured ${ask.id} (${source}, ${status})`);
  if (displaced) {
    displaced.status = 'duplicate';
    displaced.dup_of = ask.id;
    glog(L, ctx, `${displaced.id} (wl add, ref ${clip(ref, 40)}) gives way to ${ask.id}, the record the hook imported`);
  }
  return { ask, dup: null };
}

/**
 * After a sweep: a hook capture that no transcript event claimed, at the same transcript
 * position and with the same text as one that an event did claim, is the same submission
 * delivered to a second hook registration.
 */
export function markDuplicateCaptures(L, ctx, session) {
  const marked = [];
  for (const x of L.asks) {
    if (x.session !== session || x.capture !== 'hook' || x.source !== 'prompt' || x.uuid || x.mark === undefined || x.mark === null) continue;
    if (!['unsorted', 'approval', 'ack'].includes(x.status)) continue;
    const y = L.asks.find((a) => a !== x && a.session === session && a.capture === 'hook' && a.uuid && a.sha === x.sha && a.mark === x.mark && a.status !== 'duplicate');
    if (!y) continue;
    x.status = 'duplicate';
    x.dup_of = y.id;
    marked.push(x.id);
    glog(L, ctx, `${x.id} is ${y.id} seen by a second hook registration (same transcript position, one event)`);
  }
  return marked;
}

function parseRef(ref) {
  const s = String(ref ?? '').trim();
  let m = s.match(/^(WP-\d+)\/(R\d+)$/i);
  if (m) return { pkg: m[1].toUpperCase(), req: m[2].toUpperCase() };
  m = s.match(/^(R\d+)$/i);
  if (m) return { pkg: null, req: m[1].toUpperCase() };
  m = s.match(/^(WP-\d+)$/i);
  if (m) return { pkg: m[1].toUpperCase(), req: null };
  return null;
}

/** Sort an ask: --into WP-3[/R2] (several allowed), --ack "why", or --wait "question". */
export function sortAsk(L, ctx, id, { into, ack, wait, owner, isAlive: alive = isAlive }) {
  const ask = getAsk(L, id);
  const modes = [into && into.length ? 'into' : null, ack !== undefined ? 'ack' : null, wait !== undefined ? 'wait' : null].filter(Boolean);
  if (modes.length !== 1) throw new WlError(`sort ${ask.id} with exactly one of --into WP-n[/Rn], --ack "<why>" or --wait "<question>"`);
  if (ask.session !== ctx.session) {
    // another session's ask: only from the same process (lineage), when that
    // session's process has ended, or with the owner's words
    const other = L.sessions[ask.session];
    const sameProcess = ctx.pid && other?.pid === ctx.pid;
    const ended = other?.pid && !alive(other.pid, other.pid_start);
    if (!sameProcess && !ended) {
      if (!owner) throw new WlError(`${ask.id} was captured in session ${short(ask.session)}, which may still be running; sort it there, or here with the owner's words naming it (--owner "<quote>")`);
      checkOwnerWords(L, owner, { target: { ask }, op: 'take-over', ctx });
    }
    glog(L, ctx, `took over ${ask.id} from session ${short(ask.session)}`);
    ask.session = ctx.session;
  }
  ask.sorted_at = iso(ctx.now);
  if (into && into.length) {
    const refs = [];
    for (const r of into) {
      const p = parseRef(r);
      if (!p || !p.pkg) throw new WlError(`--into takes WP-n or WP-n/Rn, not "${r}"`);
      const pkg = resolvePkg(L, ctx, p.pkg);
      assertOwner(L, pkg, ctx);
      // an ask sorted into finished or paused work would leave the gate without a successor
      if (['done', 'cancelled'].includes(pkg.state)) throw new WlError(`${pkg.id} is ${pkg.state}; an ask can't be sorted into it. Put the new work in a package: wl new "<title>" --from ${ask.id}`);
      if (pkg.state === 'paused') throw new WlError(`${pkg.id} is paused by the owner; resume it first (wl start ${pkg.id}) or sort ${ask.id} elsewhere`);
      if (p.req && !pkg.requirements.some((q) => q.id === p.req)) throw new WlError(`no ${p.req} in ${pkg.id}`);
      if (!pkg.asks.includes(ask.id)) pkg.asks.push(ask.id);
      refs.push(p.req ? `${pkg.id}/${p.req}` : pkg.id);
    }
    if (ask.status === 'sorted' && refs.every((r) => ask.into.includes(r))) return { ask, noop: true };
    ask.status = 'sorted';
    ask.into = [...new Set([...ask.into, ...refs])];
    ask.wait = null;
    ask.sorted_by = ctx.session;
    glog(L, ctx, `sorted ${ask.id} into ${refs.join(', ')}`);
    for (const r of refs) {
      const pkg = resolvePkg(L, ctx, r.split('/')[0]);
      plog(pkg, ctx, `ask ${ask.id} sorted into ${r}`);
    }
    return { ask, refs };
  }
  if (ack !== undefined) {
    if (!String(ack).trim()) throw new WlError(`--ack needs the reason: --ack "<why nothing needs doing>"`);
    if (ask.status === 'ack' && ask.note === mask(ack)) return { ask, noop: true };
    ask.status = 'ack';
    ask.note = mask(ack);
    ask.wait = null;
    ask.sorted_by = ctx.session;
    glog(L, ctx, `acknowledged ${ask.id}: ${clip(ack, 60)}`);
    return { ask };
  }
  if (!String(wait).trim()) throw new WlError(`--wait needs the question you are asking the owner`);
  ask.status = 'waiting';
  ask.wait = { question: mask(wait), on: 'owner', at: iso(ctx.now) };
  ask.sorted_by = ctx.session;
  glog(L, ctx, `${ask.id} waits on the owner: ${clip(wait, 60)}`);
  return { ask };
}

// ---------- packages ----------

export function resolvePkg(L, ctx, ref) {
  if (!ref) {
    const mine = L.packages.filter((p) => p.owner.session === ctx.session && p.state === 'active');
    if (mine.length === 1) return mine[0];
    throw new WlError(mine.length ? `you own ${mine.map((p) => p.id).join(', ')}; name one` : 'you own no active package; name one (wl status)');
  }
  const p = parseRef(ref);
  const id = p?.pkg ?? String(ref).toUpperCase();
  const pkg = L.packages.find((x) => x.id === id);
  if (!pkg) throw new WlError(`no package ${id}`);
  return pkg;
}

export function assertOwner(L, pkg, ctx) {
  if (pkg.owner.session !== ctx.session) {
    throw new WlError(`${pkg.id} belongs to session ${short(pkg.owner.session)}, not this one (${short(ctx.session)}). To take it over: wl claim ${pkg.id}`);
  }
  if (ctx.gen !== undefined && ctx.gen !== pkg.owner.gen) {
    throw new WlError(`${pkg.id} was claimed again (now gen ${pkg.owner.gen}) while this command ran; check wl status and re-run it`);
  }
}

function assertPkgOpen(pkg) {
  if (!PKG_OPEN.includes(pkg.state)) throw new WlError(`${pkg.id} is ${pkg.state}`);
}

// base: the HEAD commit when `wl new` ran, where the work starts (the review brief's range); left
// out when HEAD can't be read (outside git, or before the first commit). baseIgnored: the listed files
// git ignores, hashed from disk then (lib/evidence.js ignoredBase; WP-2/R25), the start of what git
// can't show; left out outside git
export function newPackage(L, ctx, { title, from = [], queued = false, why = '', consequential = false, base = null, baseIgnored = null }) {
  if (!title || !String(title).trim()) throw new WlError('wl new needs a title: wl new "<title>"');
  if (queued && !String(why).trim()) {
    throw new WlError(`--queued needs --why "<the owner's order, or 'current package first'>"`);
  }
  for (const a of from) getAsk(L, a);
  const norm = normText(title);
  const existing = L.packages.find((p) => p.owner.session === ctx.session && PKG_OPEN.includes(p.state) && normText(p.title) === norm);
  if (existing) {
    for (const a of from) sortAsk(L, ctx, a, { into: [existing.id] });
    return { pkg: existing, noop: true };
  }
  L.seq.wp += 1;
  const pkg = {
    id: `WP-${L.seq.wp}`, title: mask(title), state: queued ? 'queued' : 'active',
    owner: { session: ctx.session, gen: 1, since: iso(ctx.now) }, why_queued: queued ? mask(why) : '',
    created: iso(ctx.now), created_by: ctx.session, turn: turnNow(L, ctx),
    ...(/^[0-9a-f]{40,64}$/.test(base ?? '') ? { base } : {}), // a commit id, never masked (as a hand-off's head)
    ...(baseIgnored && typeof baseIgnored === 'object' ? { base_ignored: baseIgnored } : {}), // masked paths → hashes
    asks: [], consequential: !!consequential, requirements: [], evidence: [],
    handoff: null, next: '', log: [],
  };
  L.packages.push(pkg);
  plog(pkg, ctx, `created "${clip(title, 60)}"${queued ? ` (queued: ${clip(why, 60)})` : ''}${consequential ? ' (consequential)' : ''}`);
  glog(L, ctx, `created ${pkg.id}${queued ? ' (queued)' : ''}`);
  for (const a of from) sortAsk(L, ctx, a, { into: [pkg.id] });
  return { pkg };
}

export function pausePkg(L, ctx, ref, { owner }) {
  const pkg = resolvePkg(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  if (pkg.state === 'paused') return { pkg, noop: true };
  assertPkgOpen(pkg);
  const w = checkOwnerWords(L, owner, { target: { pkg }, op: 'pause', ctx });
  pkg.state = 'paused';
  pkg.owner_quote = mask(owner);
  pkg.owner_ref = w.ask;
  plog(pkg, ctx, `paused (owner: "${clip(owner, 60)}", ${w.ask})`);
  return { pkg };
}

export function resumePkg(L, ctx, ref) {
  const pkg = resolvePkg(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  if (pkg.state === 'active') return { pkg, noop: true };
  if (!['paused', 'queued', 'handoff'].includes(pkg.state)) throw new WlError(`${pkg.id} is ${pkg.state}; it can't be resumed`);
  const was = pkg.state;
  pkg.state = 'active';
  plog(pkg, ctx, `active again (was ${was})`);
  return { pkg };
}

export function cancelPkg(L, ctx, ref, { owner }) {
  const pkg = resolvePkg(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  if (pkg.state === 'cancelled') return { pkg, noop: true };
  assertPkgOpen(pkg);
  const w = checkOwnerWords(L, owner, { target: { pkg }, op: 'cancel', ctx });
  for (const r of pkg.requirements) {
    if (!REQ_FINAL.includes(r.state)) {
      r.state = 'cancelled';
      r.owner_quote = mask(owner);
      r.owner_ref = w.ask;
      r.wait = null;
    }
  }
  pkg.state = 'cancelled';
  plog(pkg, ctx, `cancelled (owner: "${clip(owner, 60)}", ${w.ask})`);
  return { pkg };
}

export function claimPkg(L, ctx, ref, { owner, isAlive: alive = isAlive } = {}) {
  const pkg = resolvePkg(L, ctx, ref);
  assertPkgOpen(pkg);
  if (pkg.owner.session === ctx.session) return { pkg, noop: true, why: 'already yours' };
  const prevId = pkg.owner.session;
  const prev = L.sessions[prevId];
  let why = null;
  let quote = null;
  if (pkg.state === 'handoff') why = 'hand-off';
  else if (ctx.pid && prev?.pid && prev.pid === ctx.pid) why = 'same process';
  else if (prev?.pid && !alive(prev.pid, prev.pid_start)) why = 'owner process ended';
  else if (owner) {
    quote = checkOwnerWords(L, owner, { target: { pkg }, op: 'claim', ctx });
    why = 'owner words';
  }
  if (!why) {
    throw new WlError(`${pkg.id} belongs to session ${short(prevId)}, whose process is still running (or unknown). Claim it only with the owner's words (wl claim ${pkg.id} --owner "<quote>"), or ask that session to hand it off (wl handoff ${pkg.id})`);
  }
  pkg.owner = { session: ctx.session, gen: (pkg.owner.gen ?? 1) + 1, since: iso(ctx.now), from: prevId };
  if (pkg.state === 'handoff') {
    pkg.state = 'active';
    if (pkg.handoff) Object.assign(pkg.handoff, { claimed_by: ctx.session, claimed_at: iso(ctx.now) });
  }
  plog(pkg, ctx, `claimed from ${short(prevId)} (${why}${quote ? `: "${clip(owner, 50)}", ${quote.ask}` : ''}), gen ${pkg.owner.gen}`);
  glog(L, ctx, `claimed ${pkg.id} from ${short(prevId)} (${why})`);
  return { pkg, why };
}

// A package an older wl made has no base, so where its repository lists its gate's own files
// (.wl-consequential) wl can't tell what it changed, and it counts as consequential (lib/evidence.js).
// The owner's words can give it one (WP-2/R10), checked as every quote is, and they must name the
// commit by its id, 7 to 24 hex characters: an id 32 or more long is masked as a secret when their
// message is captured, and otherwise the agent could pick any commit, HEAD included, and empty the
// diff. A base, once recorded, is not changed. `commit` is the full id git resolved the given one to.
export function setBase(L, ctx, ref, { commit, owner }) {
  const pkg = resolvePkg(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  assertPkgOpen(pkg);
  if (pkg.base) throw new WlError(`${pkg.id} already has a base (${String(pkg.base).slice(0, 12)}): a base, once recorded, is not changed`);
  if (!/^[0-9a-f]{40,64}$/.test(commit ?? '')) throw new WlError(`wl base needs a commit: wl base ${pkg.id} <commit> --owner "<their words>"`);
  if (!owner || !String(owner).trim()) throw new WlError(`giving ${pkg.id} a base needs the owner's words naming the commit: --owner "<their words>"`);
  const named = [...String(owner).matchAll(/(?<![0-9a-z])[0-9a-f]{7,24}(?![0-9a-z])/gi)].some((m) => commit.startsWith(m[0].toLowerCase()));
  if (!named) {
    throw new WlError(`"${clip(owner, 60)}" does not name the base ${commit.slice(0, 12)}: quote the owner's words that name it by its id, 7 to 24 hex characters (for example "${pkg.id}'s base is ${commit.slice(0, 7)}"), or ask them to say it`);
  }
  const w = checkOwnerWords(L, owner, { target: { pkg }, op: 'base', ctx });
  const shown = L.approvals?.at(-1);
  if (shown?.op === 'base' && shown.target === pkg.id) shown.detail = `base ${commit.slice(0, 12)}`;
  pkg.base = commit; // a commit id, never masked (as wl new's)
  pkg.base_by = { ask: w.ask, quote: mask(owner), at: iso(ctx.now), session: ctx.session };
  plog(pkg, ctx, `base set to ${commit.slice(0, 12)} (owner: "${clip(owner, 60)}", ${w.ask})`);
  return { pkg, ask: w.ask };
}

export function handoffPkg(L, ctx, ref, { next, branch = '', worktree = '', head = '' }) {
  const pkg = resolvePkg(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  if (!['active', 'handoff'].includes(pkg.state)) throw new WlError(`${pkg.id} is ${pkg.state}; only an active package can be handed off`);
  if (!next || !String(next).trim()) throw new WlError(`a hand-off is a contract: give the next action, --next "<what the next session does first>"`);
  pkg.state = 'handoff';
  pkg.handoff = {
    at: iso(ctx.now), by: ctx.session, next: mask(next), branch: mask(branch), worktree: mask(worktree),
    head: /^[0-9a-f]{40,64}$/.test(head) ? head : mask(head), // a commit id is not a secret; anything else is masked
    open: pkg.requirements.filter((r) => r.mandatory && !REQ_FINAL.includes(r.state)).map((r) => `${r.id} ${r.state}`),
  };
  plog(pkg, ctx, `handed off (next: ${clip(next, 60)}; ${branch || 'no branch'} ${head ? head.slice(0, 8) : ''})`);
  glog(L, ctx, `handed off ${pkg.id}`);
  return { pkg };
}

// ---------- requirements ----------

/** Checks that always pass are refused: they would be "tested" with nothing tested. */
export function isVacuousCheck(cmd) {
  const c = String(cmd ?? '').trim();
  if (!c) return true;
  if (/^(true|:|\/usr\/bin\/true|\/bin\/true|exit(\s+0)?|test\s+1|\[\s*1\s*\])$/.test(c)) return true;
  if (/^(echo|printf)\b[^|&;]*$/.test(c)) return true;
  if (/(\|\||;|&&)\s*(true|:|exit\s+0)\s*$/.test(c)) return true;
  if (/(\|\||;)\s*(echo|printf)\b[^|&;]*$/.test(c)) return true; // `tests; echo done` always exits 0
  return false;
}

export function validateCheck(check) {
  if (isVacuousCheck(check)) throw new WlError(`"${check}" is a vacuous check (it always passes); declare a command that tests the requirement`);
  if (mask(check) !== check) throw new WlError('the check looks like it contains a secret; read it from the environment or a script instead (a long token in an absolute path, such as a UUID folder name, counts too: use a relative path)');
}

// A check's terms (WP-2/R16; lib/evidence.js judges a run by them): --min-tests N, the tests its
// output must show, and --expect <regex>, a line its output must match. Part of the check's
// contract: declared with it (or first declared later), changed or removed (--min-tests 0,
// --expect "") only with the owner's words or a reviewer's ref, as the check is.
const EXPECT_MAX = 500;
const TERM = { check: 'check', accept: 'accept', min_tests: '--min-tests', expect: '--expect', not: '--not', keep: '--keep' };

/** --min-tests as given: a whole number of tests, null for none (0), or undefined when not given. */
export function parseMinTests(v) {
  if (v === undefined) return undefined;
  const s = String(v).trim();
  if (!/^\d{1,6}$/.test(s)) throw new WlError(`--min-tests takes a whole number of tests, not "${clip(s, 40)}" (--min-tests 0 removes it)`);
  return Number(s) || null;
}

/** --expect as given: a regular expression a line of the check's output must match, null for none (""), or undefined when not given. */
export function parseExpect(v) {
  if (v === undefined) return undefined;
  const s = String(v);
  if (!s) return null;
  if (s.length > EXPECT_MAX) throw new WlError(`--expect is a pattern for one line of the output, at most ${EXPECT_MAX} characters (this one has ${s.length})`);
  if (/[\r\n]/.test(s)) throw new WlError('--expect is matched against one line of the output at a time: give a pattern without a line break');
  try {
    new RegExp(s); // eslint-disable-line no-new
  } catch (e) {
    throw new WlError(`--expect "${clip(s, 60)}" is not a regular expression (${clip(e.message, 120)})`);
  }
  if (mask(s) !== s) throw new WlError('the --expect pattern looks like it contains a secret; match a part of the line that is not one');
  return s;
}

const NEEDS_CHECK = '--min-tests and --expect are terms of a check: give the check too, --check "<command>"';

export function resolveReq(L, ctx, ref) {
  const p = parseRef(ref);
  if (!p || !p.req) throw new WlError(`"${ref}" is not a requirement ref; use R2 or WP-3/R2`);
  let pkg;
  if (p.pkg) {
    pkg = resolvePkg(L, ctx, p.pkg);
  } else {
    const mine = L.packages.filter((x) => x.owner.session === ctx.session && PKG_OPEN.includes(x.state));
    const active = mine.filter((x) => x.state === 'active');
    const pool = active.length ? active : mine;
    if (pool.length === 0) throw new WlError(`you own no open package; use WP-n/${p.req}`);
    if (pool.length > 1) {
      throw new WlError(`${p.req} is ambiguous: you own ${pool.map((x) => x.id).join(', ')}; use ${pool.map((x) => `${x.id}/${p.req}`).join(' or ')}`);
    }
    pkg = pool[0];
  }
  const req = pkg.requirements.find((r) => r.id === p.req);
  if (!req) throw new WlError(`no ${p.req} in ${pkg.id} (it has ${pkg.requirements.map((r) => r.id).join(', ') || 'no requirements'})`);
  return { pkg, req, ref: `${pkg.id}/${req.id}` };
}

// checkDir: where the check was declared, relative to the worktree root; the check always runs there.
// minTests, expect: the check's terms, as given on the command line (see parseMinTests, parseExpect).
// not, keep: what the requirement must not touch and what it must keep (WP-8/R6), part of its contract.
// escape: the escape (E-n) this requirement's check is declared to fail on (WP-13/R12, see escapeTie).

/**
 * --escape as given with a check being declared: the id of an open escape that exists already, or
 * undefined when not given (WP-13/R12). The tie is recorded on the requirement (req.escape) with the
 * check, and is the only thing `wl escape E-n --fix WP-n/Rn` proves through: text that names an
 * escape ties nothing.
 */
function escapeTie(L, escape, declaring) {
  if (escape === undefined) return undefined;
  const id = String(escape ?? '').trim().toUpperCase();
  const how = 'wl req WP-n "<what must hold>" --check "<command>" --escape E-n';
  if (!ESCAPE_REF.test(id)) throw new WlError(`--escape takes an escape's id, E-n (wl stats lists them), not "${clip(escape, 40)}": ${how}`);
  if (!declaring) throw new WlError(`--escape goes with --check (or a new --expect or --min-tests for it), the check declared to fail on ${id}: the tie is recorded when the check is declared (${how})`);
  const e = getEscape(L, id);
  // one an older wl closed on words (a fix, never proven) can still gain its proof (WP-13/R15)
  if (e.fix && e.proven) throw new WlError(`${id} already has a fix ("${clip(e.fix, 60)}"); if the miss came back, record it again: wl escape "<what the owner found>"`);
  return id;
}

export function addReq(L, ctx, pkgRef, { text, optional = false, blockedBy = [], accept = '', check = '', checkDir = null, minTests, expect, not = '', keep = '', escape }) {
  if (!text || !String(text).trim()) throw new WlError('wl req needs the requirement text: wl req WP-n "<text>"');
  const pkg = resolvePkg(L, ctx, pkgRef);
  assertOwner(L, pkg, ctx);
  assertPkgOpen(pkg);
  const norm = normText(text);
  const same = pkg.requirements.find((r) => normText(r.text) === norm);
  const tie = escapeTie(L, escape, !!check);
  if (same && tie && same.escape !== tie) throw new WlError(`${pkg.id}/${same.id} already exists with that text, and is not tied to ${tie}: the tie is recorded when a check is declared, so declare the escape's own requirement, in other words, with its check and --escape ${tie}`);
  if (same) return { pkg, req: same, noop: true };
  const deps = [];
  for (const b of blockedBy) {
    const p = parseRef(b);
    const target = p?.req && (p.pkg ? L.packages.find((x) => x.id === p.pkg) : pkg)?.requirements.find((r) => r.id === p.req);
    if (!target) throw new WlError(`--blocked-by ${b}: no such requirement`);
    deps.push(p.pkg ? `${p.pkg}/${p.req}` : p.req);
  }
  if (check) validateCheck(check);
  const min = parseMinTests(minTests);
  const exp = parseExpect(expect);
  if ((min || exp) && !check) throw new WlError(NEEDS_CHECK);
  const lim = { not: mask(String(not ?? '').trim()), keep: mask(String(keep ?? '').trim()) };
  const n = pkg.requirements.reduce((m, r) => Math.max(m, Number(r.id.slice(1))), 0) + 1;
  const req = {
    id: `R${n}`, text: mask(text), mandatory: !optional, state: 'open', accept: mask(accept), check: check || '', check_dir: check ? checkDir : null,
    ...(min ? { min_tests: min } : {}), ...(exp ? { expect: exp } : {}),
    ...(lim.not ? { not: lim.not } : {}), ...(lim.keep ? { keep: lim.keep } : {}),
    // a declared check is due its baseline: one run now, on a snapshot (lib/evidence.js recordBaseline)
    ...(check ? { baseline: null } : {}),
    ...(tie ? { escape: tie } : {}),
    contract_v: 1, // the check and acceptance criteria; any change makes a new version
    blocked_by: deps, wait: null, evidence: [], reason: '', owner_quote: '', created: iso(ctx.now), created_by: ctx.session, turn: turnNow(L, ctx),
    contract_at: iso(ctx.now),
    started_at: null, done_at: null, verified_at: null,
  };
  pkg.requirements.push(req);
  const terms = `${min ? `, --min-tests ${min}` : ''}${exp ? `, --expect ${clip(exp, 30)}` : ''}`;
  plog(pkg, ctx, `added ${req.id}${optional ? ' (optional)' : ''}: ${clip(text, 60)}${check ? ` [check: ${clip(check, 40)}${terms}]` : ''}${tie ? ` [tied to ${tie}]` : ''}${deps.length ? ` [blocked by ${deps.join(', ')}]` : ''}`);
  return { pkg, req };
}

/** The fields that say what a pass of a requirement's check is. */
const CHECK_TERMS = ['check', 'min_tests', 'expect'];

export function setCheck(L, ctx, ref, { check, accept, owner, reviewer, checkDir = null, minTests, expect, not, keep, escape }) {
  const { pkg, req } = resolveReq(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  const changes = [];
  if (check !== undefined && check !== req.check) {
    validateCheck(check);
    changes.push(['check', req.check, check]);
  }
  if (accept !== undefined && mask(accept) !== req.accept) changes.push(['accept', req.accept, mask(accept)]);
  // the check's terms are part of its contract, changed by the same rule
  const min = parseMinTests(minTests);
  if (min !== undefined && min !== (req.min_tests ?? null)) changes.push(['min_tests', req.min_tests ?? null, min]);
  const exp = parseExpect(expect);
  if (exp !== undefined && exp !== (req.expect ?? null)) changes.push(['expect', req.expect ?? null, exp]);
  // what a pass is: the command, --expect and --min-tests. A change to any of them makes another check,
  // with its own baseline
  const termsChanged = changes.some(([k]) => CHECK_TERMS.includes(k));
  // the tie to an escape is recorded with terms declared now, never added to a check already there (WP-13/R12)
  const tie = escapeTie(L, escape, check !== undefined || min !== undefined || exp !== undefined);
  if (tie && req.escape !== tie) {
    if (req.escape) throw new WlError(`${pkg.id}/${req.id} is tied to ${req.escape}, and a requirement proves one escape: declare ${tie}'s own (wl req ${pkg.id} "<what must hold>" --check "<command>" --escape ${tie})`);
    if (!termsChanged) throw new WlError(`${pkg.id}/${req.id} already has that check, declared without the tie: the tie is recorded when a check is declared, so declare ${tie}'s own requirement (wl req ${pkg.id} "<what must hold>" --check "<command>" --escape ${tie})`);
  }
  // what it must not touch and what it must keep (WP-8/R6): contract fields, changed by the same rule ('' removes one)
  for (const [k, v] of [['not', not], ['keep', keep]]) {
    if (v === undefined) continue;
    const after = mask(String(v).trim());
    if (after !== (req[k] ?? '')) changes.push([k, req[k] ?? '', after || null]);
  }
  if ((min || exp) && !(check ?? req.check)) throw new WlError(NEEDS_CHECK);
  if (!changes.length) return { pkg, req, noop: true };
  const declared = changes.filter(([, before]) => before); // a value already declared: changing it changes the contract
  const contract = declared.length > 0;
  let who = 'first declaration';
  if (contract) {
    if (owner) {
      // words said after the contract they change was declared
      const since = Date.parse(req.contract_at ?? req.created);
      const w = checkOwnerWords(L, owner, { target: { pkg, req, since, sinceWhat: `${pkg.id}/${req.id}'s current contract was declared` }, op: 'contract', ctx });
      who = `owner: "${clip(owner, 50)}", ${w.ask}`;
    } else if (reviewer && String(reviewer).trim()) {
      who = `reviewer: ${clip(reviewer, 60)}`;
      // A reviewer's ref is any text the agent gives, so it proves nothing: the owner is shown
      // every check changed without their words, as an approval is (spec audit, V2.1 §55).
      recordUnworded(L, ctx, {
        op: 'contract', target: `${pkg.id}/${req.id}`, quote: `reviewer: ${String(reviewer)}`,
        detail: changes.map(([k, b, a]) => `${TERM[k]}: "${clip(b, 50)}" → "${clip(a, 50)}"`).join('; '),
      });
    } else {
      throw new WlError(`${req.id} already has a declared ${declared.map(([k]) => TERM[k]).join(' and ')}; changing it needs --owner "<the owner's words>" or --reviewer "<review ref>"`);
    }
  }
  if (changes.some(([k]) => k === 'check')) req.check_dir = checkDir;
  if (termsChanged) {
    req.baseline = null; // the old check's (or terms') baseline says nothing about the new one, which is due its own
  }
  for (const [k, before, after] of changes) {
    if (after === null) delete req[k];
    else req[k] = after;
    const said = after === null ? `removed (was "${clip(before, 40)}")` : `${before ? `changed from "${clip(before, 40)}" to` : 'declared as'} "${clip(after, 40)}"`;
    plog(pkg, ctx, `${req.id} ${TERM[k]} ${said} (${who})`);
  }
  if (tie && req.escape !== tie) {
    req.escape = tie;
    plog(pkg, ctx, `${req.id} tied to ${tie}: its check is declared to fail on that escape`);
  } else if (!tie && req.escape && termsChanged) {
    // the tie was recorded for the check it was declared with: one that replaces it, in its command
    // (WP-13/R15) or in what counts as a pass of it (--expect, --min-tests: WP-13/R16), declared
    // without --escape, proves nothing about that escape
    plog(pkg, ctx, `${req.id} no longer tied to ${req.escape}: its check was ${changes.some(([k]) => k === 'check') ? 'replaced' : 'changed'} without --escape ${req.escape}`);
    delete req.escape;
  }
  // a new contract never inherits an old pass: bump the version and reopen
  req.contract_v = (req.contract_v ?? 1) + 1;
  req.contract_at = iso(ctx.now);
  if (req.state === 'verified') {
    req.state = 'implemented';
    req.verified_at = null;
    plog(pkg, ctx, `${req.id} reopened: its contract changed (now v${req.contract_v}); verify it again`);
  }
  return { pkg, req };
}

const TRANSITIONS = {
  start: { to: 'doing', from: ['open', 'implemented', 'verified', 'blocked', 'waiting', 'deferred', 'cancelled'] },
  done: { to: 'implemented', from: ['open', 'doing', 'waiting', 'blocked'] },
};

export function transition(L, ctx, ref, action) {
  const t = TRANSITIONS[action];
  if (!t) throw new WlError(`unknown transition ${action}`);
  const { pkg, req } = resolveReq(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  assertPkgOpen(pkg);
  if (req.state === t.to) return { pkg, req, noop: true };
  if (!t.from.includes(req.state)) {
    if (action === 'done' && req.state === 'verified') throw new WlError(`${req.id} is already verified. To rework it: wl start ${req.id}`);
    throw new WlError(`${req.id} is ${req.state}; it can't be marked ${t.to}. To work on it again: wl start ${req.id}`);
  }
  const was = req.state;
  req.state = t.to;
  req.wait = null;
  if (action === 'start') req.started_at ??= iso(ctx.now);
  if (action === 'done') req.done_at = iso(ctx.now);
  plog(pkg, ctx, `${req.id} ${t.to}${was === 'verified' ? ' (reopened, was verified)' : ''}${was !== 'open' && was !== 'doing' && action === 'start' ? ` (was ${was})` : ''}`);
  return { pkg, req };
}

export function waitReq(L, ctx, ref, { question, on = 'owner', job = '' }) {
  if (!['owner', 'background'].includes(on)) throw new WlError('--on is owner or background');
  const what = String(question ?? '').trim() || String(job ?? '').trim();
  if (!what) throw new WlError(on === 'owner' ? 'wl wait needs the question you are asking: wl wait R2 "<question>"' : 'a background wait needs the job: wl wait R2 "<what runs>" --on background --job <task id>');
  // a package's independent review (WP-2/R10): the Stop holds a consequential package with nothing else
  // left until its review is recorded, and a wait on the review parks that, as a wait parks a
  // requirement (the same rules: lib/gate.js waitEnded). Recording the review ends it.
  if (/^WP-\d+$/i.test(String(ref ?? '').trim())) {
    const pkg = resolvePkg(L, ctx, ref);
    assertOwner(L, pkg, ctx);
    assertPkgOpen(pkg);
    pkg.review_wait = { question: mask(question ?? ''), on, job: mask(job ?? ''), at: iso(ctx.now) };
    plog(pkg, ctx, `independent review waiting on ${on}: ${clip(what, 60)}`);
    return { pkg, review: true };
  }
  const { pkg, req } = resolveReq(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  assertPkgOpen(pkg);
  if (REQ_FINAL.includes(req.state)) throw new WlError(`${req.id} is ${req.state}; there is nothing to wait for`);
  const prev = req.state === 'waiting' ? (req.wait?.prev ?? 'open') : req.state;
  req.wait = { question: mask(question ?? ''), on, job: mask(job ?? ''), at: iso(ctx.now), prev };
  req.state = 'waiting';
  plog(pkg, ctx, `${req.id} waiting on ${on}: ${clip(what, 60)}`);
  return { pkg, req };
}

/** The owner answered (or the job ended): back to what it was before the wait. */
export function endWait(L, ctx, pkg, req, why) {
  if (req.state !== 'waiting') return false;
  req.state = req.wait?.prev && req.wait.prev !== 'waiting' ? req.wait.prev : 'open';
  req.wait = null;
  plog(pkg, ctx, `${req.id} wait ended (${why}); now ${req.state}`);
  return true;
}

/**
 * A block carries a brief (idea #1 of the 17 Dec research): what stops it (the reason), the exact
 * action that would unblock it (`needs`) and what was already tried (`tried`). It ends at the
 * owner's next message, as a wait on the owner does, but has no 30-minute limit: time alone changes
 * nothing a block names, and the owner's message is what can (they did the action, or changed the
 * plan). The Stop then holds it until it is resumed or blocked again (lib/gate.js blockEnded).
 * A block recorded before the brief (no `block`) has no time to end from, and holds as it did.
 */
export function blockReq(L, ctx, ref, reason, { needs, tried } = {}) {
  const usage = 'wl block R2 "<what stops it>" --needs "<the exact action that unblocks it, and whose>" --tried "<what you already tried>"';
  const said = (v) => String(v ?? '').trim();
  // a brief says something: words, not "-" or "n/a", and three different things (review round 1)
  const thin = (v) => (said(v).match(/\p{L}/gu) ?? []).length < BRIEF_LETTERS;
  const same = (a, b) => normBrief(a) === normBrief(b);
  if (!said(reason)) throw new WlError(`wl block needs the reason: ${usage}`);
  if (!said(needs)) throw new WlError(`wl block needs --needs, the exact action that unblocks it: ${usage}`);
  if (!said(tried)) throw new WlError(`wl block needs --tried, what you already tried: ${usage}`);
  for (const [name, v] of [['the reason', reason], ['--needs', needs], ['--tried', tried]]) {
    if (thin(v)) throw new WlError(`wl block: ${name} "${clip(said(v), 40)}" says nothing; write it in words, ${BRIEF_LETTERS} letters or more: ${usage}`);
  }
  if (same(needs, reason)) throw new WlError('wl block: --needs repeats the reason; say the action that would unblock it, and whose');
  if (same(needs, tried)) throw new WlError('wl block: --needs and --tried say the same; --needs is what would unblock it, --tried what you already did');
  const { pkg, req } = resolveReq(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  assertPkgOpen(pkg);
  if (REQ_FINAL.includes(req.state)) throw new WlError(`${req.id} is ${req.state}; it can't be blocked`);
  // blocking it again is a check: it says something new (the reason, --needs or --tried), not the last brief once more
  const again = req.state === 'blocked' && same(reason, req.reason) && same(needs, req.block?.needs);
  if (again && req.block && same(tried, req.block.tried)) throw new WlError(`${req.id} is blocked already with that brief; to block it again, say what you tried since (or resume it: wl start ${req.id})`);
  req.state = 'blocked';
  req.reason = mask(reason);
  req.block = { needs: mask(needs), tried: mask(tried), at: iso(ctx.now) };
  req.wait = null;
  plog(pkg, ctx, again ? `${req.id} still blocked (checked again; tried: ${clip(tried, 60)})` : `${req.id} blocked: ${clip(reason, 60)}; needs: ${clip(needs, 60)}`);
  return { pkg, req, again };
}

// "no key" is a reason; "-", "n/a" and "12345678" are not
const BRIEF_LETTERS = 3;
/** A brief's words for comparing: case, spacing and punctuation don't make it say something else. */
const normBrief = (v) => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function finalWithOwner(L, ctx, ref, owner, to, from) {
  const { pkg, req } = resolveReq(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  if (req.state === to) return { pkg, req, noop: true };
  if (!from.includes(req.state)) throw new WlError(`${req.id} is ${req.state}; it can't be ${to}`);
  const w = checkOwnerWords(L, owner, { target: { pkg, req }, op: to === 'deferred' ? 'defer' : 'cancel', ctx });
  req.state = to;
  req.owner_quote = mask(owner);
  req.owner_ref = w.ask;
  req.wait = null;
  plog(pkg, ctx, `${req.id} ${to} (owner: "${clip(owner, 60)}", ${w.ask})`);
  return { pkg, req };
}

export function deferReq(L, ctx, ref, { owner }) {
  return finalWithOwner(L, ctx, ref, owner, 'deferred', ['open', 'doing', 'implemented', 'blocked', 'waiting']);
}

export function cancelReq(L, ctx, ref, { owner }) {
  return finalWithOwner(L, ctx, ref, owner, 'cancelled', ['open', 'doing', 'implemented', 'blocked', 'waiting', 'deferred']);
}

export function evidenceLabel(e) {
  if (!e) return '';
  if (e.how === 'tested') {
    const r = e.run ?? {};
    return `tested: ${clip(r.cmd, 50)} → exit ${r.exit}${r.ms !== undefined ? ` (${r.ms} ms)` : ''}${e.extra ? ' [extra, not the declared check]' : ''}`;
  }
  if (e.how === 'observed') return `observed: ${e.artifact?.path ?? '?'} (sha ${String(e.artifact?.sha ?? '').slice(0, 8)})${e.what ? ` ${clip(e.what, 40)}` : ''}`;
  if (e.how === 'inspected') return `inspected only: ${clip(e.what, 60)}`;
  if (e.how === 'independent') return `independent: ${clip(e.by_ref ?? e.by, 30)}: ${clip(e.what, 50)}`;
  return e.how;
}

/** Append evidence; when it satisfies the contract, the requirement is verified. */
export function recordVerified(L, ctx, ref, evidence, { satisfies }) {
  const { pkg, req } = resolveReq(L, ctx, ref);
  assertOwner(L, pkg, ctx);
  assertPkgOpen(pkg);
  if (['deferred', 'cancelled'].includes(req.state)) throw new WlError(`${req.id} is ${req.state}; start it first (wl start ${req.id})`);
  evidence.contract_v = req.contract_v ?? 1;
  req.evidence.push(evidence);
  if (satisfies) {
    if (!req.done_at) req.done_at = iso(ctx.now);
    // when it became verified: a re-run of the proof of a verified requirement refreshes verified_at,
    // not this, so the owner's catch-up (lib/render.js catchUp) doesn't list it as newly done (WP-5/R31)
    if (req.state !== 'verified') req.verified_since = iso(ctx.now);
    req.state = 'verified';
    req.verified_at = iso(ctx.now);
    req.wait = null;
    plog(pkg, ctx, `${req.id} verified (${evidenceLabel(evidence)})`);
  } else if (evidence.how === 'tested' && !evidence.extra && req.state === 'verified') {
    // the declared check failed on a re-run: it is no longer verified
    req.state = 'implemented';
    req.verified_at = null;
    plog(pkg, ctx, `${req.id} verification failed, back to implemented (${evidenceLabel(evidence)})`);
  } else {
    plog(pkg, ctx, `${req.id} evidence recorded, not verified (${evidenceLabel(evidence)})`);
  }
  return { pkg, req };
}

export { plog as pkgLog };

// ---------- lineage ----------

/** The sessions whose successor chain (same-process lineage) leads to `session`. */
export function predecessorsOf(L, session) {
  const out = [];
  for (const [id, s] of Object.entries(L.sessions)) {
    let x = s;
    const seen = new Set([id]);
    while (x?.successor && !seen.has(x.successor)) {
      if (x.successor === session) { out.push(id); break; }
      seen.add(x.successor);
      x = L.sessions[x.successor];
    }
  }
  return out;
}

/**
 * A late capture in a session this one replaced in the same process (a delayed hook, or a
 * message its transcript records late) belongs to this session: it moves here at this
 * session's next hook, so it is shown and gates where the work is. A predecessor resumed in
 * another process keeps its own asks.
 */
export function adoptLateAsks(L, ctx) {
  if (!ctx.pid) return [];
  const moved = [];
  for (const sid of predecessorsOf(L, ctx.session)) {
    if (L.sessions[sid]?.pid !== ctx.pid) continue;
    for (const a of L.asks) {
      if (a.session !== sid || !ASK_OPEN.includes(a.status)) continue;
      a.session = ctx.session;
      a.adopted_from = sid;
      moved.push(a.id);
    }
  }
  if (moved.length) glog(L, ctx, `took over late asks from the session this one replaced: ${moved.join(', ')}`);
  return moved;
}

/**
 * SessionStart with source clear, compact or resume: work owned by an earlier
 * session of the same Claude process moves to this session. Forks never inherit.
 */
export function lineageTransfer(L, ctx, source, { pidStart: start } = {}) {
  if (!['clear', 'compact', 'resume'].includes(source) || !ctx.pid) return [];
  const me = L.sessions[ctx.session];
  if (me?.successor) return []; // a superseded session never pulls work back by lineage
  const myGen = me?.gen ?? Infinity;
  const moved = [];
  for (const [sid, s] of Object.entries(L.sessions)) {
    if (sid === ctx.session || !s.pid || s.pid !== ctx.pid) continue;
    if ((s.gen ?? 0) >= myGen) continue; // work only moves forward, from an older session to a newer one
    if (s.pid_start && start && s.pid_start !== start) continue; // a reused pid
    for (const pkg of L.packages) {
      if (pkg.owner.session !== sid || !PKG_OPEN.includes(pkg.state)) continue;
      pkg.owner = { session: ctx.session, gen: (pkg.owner.gen ?? 1) + 1, since: iso(ctx.now), from: sid };
      plog(pkg, ctx, `lineage: ${short(sid)} → ${short(ctx.session)} (${source}, same process), gen ${pkg.owner.gen}`);
      moved.push(pkg.id);
    }
    for (const a of L.asks) {
      if (a.session === sid && ASK_OPEN.includes(a.status)) {
        a.session = ctx.session;
        a.moved_from = sid; // its transcript event is still in sid's transcript (addAsk pairs it there)
        moved.push(a.id);
      }
    }
    s.successor = ctx.session;
  }
  if (moved.length) glog(L, ctx, `lineage (${source}): took over ${moved.join(', ')}`);
  return moved;
}

// ---------- escapes ----------
//
// An escape is a miss the owner caught: something the ledger and its checks let through (a
// dropped ask, a false "done", a check that passed on broken work). Its fix names the check, rule
// or hook added so it can't recur; an escape without one is open (wl stats). Beside the gate's
// blocks, false blocks and yields, it answers the pilot's question: how often the ledger caught
// something, and how often the owner had to. Kept in L.escapes as E-n.

export const ESCAPE_REF = /^E-\d+$/i;

export function getEscape(L, id) {
  const ref = String(id ?? '').trim().toUpperCase();
  const e = (L.escapes ?? []).find((x) => x.id === ref);
  if (!e) throw new WlError(`no escape ${ref} (wl stats lists them)`);
  return e;
}

function fixWords(fix) {
  if (!String(fix ?? '').trim()) throw new WlError('--fix needs the requirement that proves the fix: --fix WP-n/Rn');
  return mask(String(fix).trim());
}

const PROOF_REF = /^WP-\d+\/R\d+$/i;
/**
 * Why words don't close an escape, and what does (WP-13/R12). Consent read from the owner's words
 * failed twice (rounds 17 and 18: "I refuse to close E-1." and "Close the terminal." both closed
 * one), so nothing said marks an escape fixed. What the owner may decide in words is the
 * requirement: wl defer and wl cancel take their quoted words, and the escape stays open.
 */
const proofOnly = (ref) => `an escape closes as fixed only by proof: wl escape ${ref} --fix WP-n/Rn, the requirement tied to it when its check was declared (wl req WP-n "<what must hold>" --check "<command>" --escape ${ref}), whose check failed before the fix and is verified now, on the current code. The owner's words don't mark an escape fixed. If they say its proof can wait or is not needed, that is theirs to say of the requirement, and the escape stays open: wl defer WP-n/Rn --owner "<their exact words>", or wl cancel WP-n/Rn --owner "<their exact words>"`;

/**
 * Record what stops escape `e` recurring (WP-5/R12, WP-13/R12). `fix` is a requirement, WP-n/Rn,
 * and `prove(L, ref, escapeId, escapeTime)` gives its red-then-green evidence or throws
 * (lib/evidence.js escapeProof: the requirement tied to the escape when its check was declared).
 * Nothing else closes one: a fix said in words, with the owner's words or without, is refused
 * (proofOnly). A fix, once recorded, stays: a miss that comes back is a new escape. Returns the
 * fields of the fix; nothing is changed before every check has passed.
 */
function fixFields(L, ctx, e, fix, { owner, prove }) {
  const f = fixWords(fix);
  const id = e?.id ?? null;
  if (owner !== undefined || !PROOF_REF.test(f)) throw new WlError(proofOnly(id ?? 'E-n'));
  if (!prove) throw new WlError(`${f.toUpperCase()} can't be checked here: wl needs the current code to prove a fix`);
  const proof = prove(L, f, id ?? '', Date.parse(e?.at ?? iso(ctx.now)));
  return { fix: proof.req, proof };
}

function applyFix(L, ctx, e, x) {
  if (e.fix && e.fix !== x.fix) e.fix_was = e.fix; // the words an older wl closed it on, kept beside its proof
  Object.assign(e, { fix: x.fix, proven: true, fixed_at: iso(ctx.now), fixed_by: ctx.session, proof: x.proof });
  glog(L, ctx, `escape ${e.id} fixed, proven by ${x.fix} (red → green)`);
}

function fixEscape(L, ctx, e, fix, opts) {
  // one closed on words by an older wl (a fix, never proven) takes its proof, and nothing else (WP-13/R15)
  if (e.fix && !(!e.proven && PROOF_REF.test(String(fix ?? '').trim()))) {
    const f = fixWords(fix);
    if (normText(e.fix) === normText(f)) return { escape: e, noop: true };
    throw new WlError(`${e.id} already has a fix ("${clip(e.fix, 60)}"); a fix, once recorded, stays. If the miss came back, record it again: wl escape "<what the owner found>"`);
  }
  applyFix(L, ctx, e, fixFields(L, ctx, e, fix, opts));
  return { escape: e, fixed: true };
}

/**
 * wl escape "<what the owner found>", or wl escape E-n --fix WP-n/Rn for its fix, made later (see
 * fixFields; --owner is refused, with what the owner's words can do instead). The
 * same words from the same session within 10 minutes are the same escape, so a repeated command
 * never counts twice. A refused fix records nothing.
 */
export function recordEscape(L, ctx, { what, fix, owner, prove }) {
  const w = String(what ?? '').trim();
  const opts = { owner, prove };
  if (ESCAPE_REF.test(w)) {
    const ref = w.toUpperCase();
    if (fix === undefined) throw new WlError(owner !== undefined ? proofOnly(ref) : `to record what stops ${ref} recurring: wl escape ${ref} --fix WP-n/Rn (the requirement tied to it when its check was declared: wl req WP-n "<what must hold>" --check "<command>" --escape ${ref})`);
    return fixEscape(L, ctx, getEscape(L, ref), fix, opts);
  }
  if (!w) throw new WlError('wl escape needs what the owner found: wl escape "<what the owner found>"');
  if (owner !== undefined && fix === undefined) throw new WlError(proofOnly('E-n'));
  L.escapes ??= [];
  const said = normText(mask(w));
  const again = L.escapes.findLast((e) => e.session === ctx.session && normText(e.what) === said && Math.abs(ctx.now - Date.parse(e.at)) <= DEDUPE_MS);
  if (again) return fix !== undefined ? fixEscape(L, ctx, again, fix, opts) : { escape: again, noop: true };
  const x = fix === undefined ? null : fixFields(L, ctx, null, fix, opts);
  const e = { id: `E-${(L.seq.escape ?? 0) + 1}`, at: iso(ctx.now), session: ctx.session, what: mask(w), fix: '' };
  L.escapes.push(e);
  try {
    if (x) applyFix(L, ctx, e, x);
  } catch (err) {
    L.escapes.pop(); // a refused fix records nothing
    throw err;
  }
  L.seq.escape = (L.seq.escape ?? 0) + 1;
  glog(L, ctx, `escape ${e.id} recorded${x ? ' with its fix' : ', open'}: ${clip(w, 80)}`);
  return { escape: e, created: true };
}
