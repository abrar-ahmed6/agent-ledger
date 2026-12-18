// Reconcile a session with its own transcript: sweep the transcript pinned at that session's
// first hook (never one named by later input), capture what no hook saw, confirm the hook
// captures the transcript records, and let new owner messages end earlier waits. The hooks
// call it on every event; a CLI command that quotes the owner calls confirmPending() first,
// so words the owner typed this turn confirm without waiting for the Stop hook.
import fs from 'node:fs';
import { sweepTranscript } from './sweep.js';
import { classify, similarItems } from './classify.js';
import { collectItems, notePrompt } from './gate.js';
import { glog, iso } from './model.js';
import { readerFor, pinProblem } from './transcripts.js';

const EMPTY = { captured: [], unreadable: [], first: false, replaced: false, missing: false, pending: false, left: 0, latestHumanAt: null };
// A hook that makes no allow-or-block decision (prompt, answer, import) reads a transcript only
// up to this size: checking what was read before costs a pass over the whole file, and the Stop,
// which gates, reads it in full anyway (or holds).
export const LIGHT_MAX = 16 * 1024 * 1024;

function waitingOnOwner(L, session, now) {
  return collectItems(L, session, { now }).exempt.some((i) => i.why === 'waiting on you');
}

/**
 * When wl began capturing in this project: the first time any session was seen in this ledger.
 * Owner messages from before that are not captured (they predate wl here).
 */
export function ledgerSince(L, fallback) {
  let t = Infinity;
  for (const s of Object.values(L.sessions ?? {})) {
    const f = Date.parse(s.first);
    if (Number.isFinite(f) && f < t) t = f;
  }
  return Number.isFinite(t) ? t : fallback;
}

/**
 * Sweep `session`'s pinned transcript (ctx.session by default). Returns the sweep's result;
 * when the transcript can't be read, {unpinned: true, problem} says why. The cursor follows the
 * session when its key changes (an older version's name for the file, a re-pin). A session's
 * first read (no cursor) never starts at the end of its file, so even when its first hook is the
 * Stop, a complete current ask is read: the file is read from its start, and its events from
 * before the watermark are history. The watermark is the later of when wl began in this project
 * (ledgerSince) and the session's own start, which the session filter on event ids already
 * enforces: hooks going live in an older session read nothing it said before wl existed.
 * Except the turn in progress (`inTurn`: a read of the session's own transcript inside a turn or
 * at its end, the default): from its prompt on, nothing is history, so a first Stop on an empty
 * ledger, or after a wl command made the ledger mid-turn, still reads the ask that turn answers.
 * A session start and the prompt hook are between turns (the new prompt is not in the
 * transcript yet), and so is a session this one replaced: they pass inTurn false.
 * `light` (hooks that don't gate): a transcript over LIGHT_MAX is not read at all, and its cursor
 * is left as it is, so the next full read (the Stop, wl sweep, a command quoting the owner)
 * starts where the last one ended; with no cursor yet, that read starts at the session's start.
 * Nothing is skipped and nothing is allowed through: only the Stop decides. Returns
 * {deferred: true} then.
 */
export function reconcileSession(L, ctx, { session = ctx.session, hasWaiting, light = false, inTurn = session === ctx.session } = {}) {
  const reader = readerFor(L, session);
  if (!reader) return { ...EMPTY, unpinned: true, problem: pinProblem(L, session) };
  const s = L.sessions[session];
  if (!L.sweep[reader.key]) {
    const from = reader.legacy.find((k) => L.sweep[k] && L.sweep[k].session === session);
    if (from) {
      L.sweep[reader.key] = L.sweep[from];
      delete L.sweep[from];
      glog(L, ctx, `transcript cursor of ${session} moved from ${from} to ${reader.key}`);
    }
  }
  if (light) {
    let size = 0;
    try { size = fs.statSync(reader.file).size; } catch { /* missing: read below, which says so */ }
    if (size > LIGHT_MAX) {
      if (!L.sweep[reader.key]) s.transcript_late = true;
      return { ...EMPTY, deferred: true };
    }
  }
  const backlogFrom = !L.sweep[reader.key] ? iso(ledgerSince(L, ctx.now)) : null;
  s.sweep_key = reader.key;
  delete s.transcript_late;
  const sctx = session === ctx.session ? ctx : { ...ctx, session };
  const waiting = hasWaiting ?? waitingOnOwner(L, session, ctx.now);
  const sw = sweepTranscript(L, sctx, { file: reader.file, key: reader.key, belongs: reader.belongs, classify: (t) => classify(t, { hasWaiting: waiting }), backlogFrom, current: inTurn });
  // first contact ran out of time: when it is made, read from the session's start, so nothing is skipped
  if (sw.unchecked && !L.sweep[reader.key]) s.transcript_late = true;
  let latest = 0;
  for (const a of sw.captured) {
    a.similar = similarItems(L, a.text, { excludeId: a.id });
    if (a.source === 'prompt' || a.source === 'queued' || a.source === 'answer') latest = Math.max(latest, Date.parse(a.at) || 0);
  }
  if (latest) notePrompt(L, { ...sctx, now: latest });
  return sw;
}

/** The sessions that created the package/requirement a ref names (for time-dependent owner words). */
function creatorSessionsOf(L, ref, ctx) {
  const out = new Set();
  const id = String(ref ?? '').trim().toUpperCase();
  const m = /^(WP-\d+)(?:\/(R\d+))?$/.exec(id);
  if (m) {
    const pkg = L.packages.find((p) => p.id === m[1]);
    if (pkg) {
      out.add(pkg.created_by ?? pkg.owner?.session ?? pkg.log?.[0]?.by);
      const req = m[2] ? pkg.requirements.find((r) => r.id === m[2]) : null;
      if (req?.created_by) out.add(req.created_by);
    }
  } else if (/^R\d+$/.test(id)) {
    const mine = L.packages.find((p) => p.owner?.session === ctx.session && p.requirements.some((r) => r.id === id));
    const cands = mine ? [mine] : L.packages.filter((p) => p.requirements.some((r) => r.id === id));
    for (const pkg of cands) {
      const req = pkg.requirements.find((r) => r.id === id);
      out.add(req?.created_by ?? pkg.created_by ?? pkg.owner?.session);
      out.add(pkg.created_by);
    }
  }
  out.delete(undefined);
  out.delete(null);
  return [...out];
}

/**
 * Before owner words are checked: reconcile every session that holds an unconfirmed owner
 * capture or an unresolved pending prompt marker, and the creator session(s) of the named
 * target (the ref the owner words are about), so a note-prefixed turn read only from the
 * transcript still bounds the approval (WP-22/R1, round 52).
 */
export function confirmPending(L, ctx, { refs = [] } = {}) {
  const sessions = new Set([ctx.session]);
  for (const a of L.asks) {
    if (!a.confirmed && (a.capture === 'hook' || a.capture === 'answer') && a.status !== 'duplicate') sessions.add(a.session);
  }
  // a note-prefixed prompt whose owner words the hook could not capture yet marks a turn boundary
  // that must be reconciled before any owner words are checked against work made in that turn
  for (const [sid, s] of Object.entries(L.sessions ?? {})) {
    if ((s?.pending_prompts ?? []).some((p) => p && !p.resolved)) sessions.add(sid);
  }
  for (const ref of refs) for (const sid of creatorSessionsOf(L, ref, ctx)) sessions.add(sid);
  let n = 0;
  for (const s of sessions) {
    const r = reconcileSession(L, ctx, { session: s });
    n += r.captured.length;
  }
  if (n) glog(L, ctx, `reconciled ${n} owner message${n === 1 ? '' : 's'} from the transcripts before checking the owner's words`);
}

/**
 * At Stop: a hook capture the transcript has passed without recording it is flagged once. It
 * stays an open ask (it still gates), but it can't authorise anything.
 */
export function flagUnconfirmed(L, ctx) {
  const reader = readerFor(L, ctx.session);
  const cur = reader ? L.sweep[reader.key] : null;
  if (!cur) return [];
  const flagged = [];
  for (const a of L.asks) {
    if (a.session !== ctx.session || a.confirmed || a.flag || a.status === 'duplicate') continue;
    if (a.capture !== 'hook' || (a.source !== 'prompt' && !a.receipt)) continue;
    // a capture moved here by lineage sits in its own session's transcript, not this one: its mark is not ours
    if (a.moved_from || a.adopted_from) continue;
    // the host writes a real prompt's event at or right after the hook's position, long before
    // the stop: once the transcript has grown past that position, a capture it never paired is not the owner's
    if (a.mark === undefined || a.mark === null || !(cur.offset > a.mark)) continue;
    a.flag = a.receipt ? 'no hook-output event in the transcript carries its receipt' : 'no matching owner message in the transcript';
    glog(L, ctx, `${a.id} flagged: ${a.flag} (it can't authorise anything)`);
    flagged.push(a);
  }
  return flagged;
}
