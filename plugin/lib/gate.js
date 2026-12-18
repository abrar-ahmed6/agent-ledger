// The completion gate: which items keep a session from ending its turn, the
// legitimate exemptions, the repeat guard, and the Stop hook's output (which also shows
// the owner what was done on their words this turn).
import crypto from 'node:crypto';
import { iso, clip, glog, short, approvalText, predecessorsOf, PKG_OPEN, REQ_FINAL } from './model.js';

export const WAIT_MS = 30 * 60 * 1000;
export const MAX_ITEMS = 8;
// blocks for one unchanged state before yielding: three ignored blocks, then the turn may end,
// shown to the owner then and once at the next session start (the owner's decision, 29 Nov)
export const SAME_STATE_BLOCKS = 3;

function gateState(L, session) {
  return (L.gate[session] ??= { last_prompt_at: null, turn: null, hash: '', same: 0, chain: 0, yielded: [], note_hash: '' });
}

const LIVE_STATUS = new Set(['running', 'pending', 'in_progress', 'queued', 'started', 'active', 'backgrounded']);

/** The session's scheduled wakeups the Stop input lists (session_crons: {id, schedule, recurring, prompt}); entries without an id are dropped. */
const cronsOf = (crons) => (Array.isArray(crons) ? crons.filter((c) => c && typeof c.id === 'string' && c.id) : []);

/** A job is live while it is a running background task, or a scheduled wakeup still listed (a one-shot is listed until it fires). */
function jobLive(job, tasks, crons) {
  const j = String(job).trim();
  return tasks.some((t) => t && LIVE_STATUS.has(String(t.status ?? 'running').toLowerCase())
    && (t.id === j || (t.id && j.includes(t.id)) || (t.description && t.description.includes(j))))
    || cronsOf(crons).some((c) => c.id === j || j.includes(c.id));
}

// how many scheduled wakeups the Stop's note lists by name
const WAKEUPS_SHOWN = 5;

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']; // cron's 0 to 7: both ends are Sunday
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LENGTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** A field that is one plain number from `lo` to `hi` (one or two digits), or null. */
const plainNumber = (s, lo, hi) => (/^\d{1,2}$/.test(s) && Number(s) >= lo && Number(s) <= hi ? Number(s) : null);
const twoDigits = (n) => String(n).padStart(2, '0');

/**
 * A cron expression's schedule in words, where its five fields have one of five plain forms
 * (WP-14/R4); '' for any other, which is then shown as its expression alone. Nothing is guessed:
 * no list, range or step is read but a step of minutes over every hour and day.
 *   *\/N * * * *   every N minutes (N divides 60: any other step restarts at each hour, so it is not "every N")
 *   M * * * *      hourly at :MM
 *   M H * * *      daily at HH:MM
 *   M H * * D      weekly on Mon at HH:MM (D from 0 to 7)
 *   M H D Mo *     on 2 Dec at HH:MM (a day that month has): the form CronCreate pins a one-shot to
 * "every", "hourly", "daily" and "weekly" are said only of a job the host calls recurring
 * (`repeats`). A one-shot fires once, and of a job with no flag wl does not know, so those are
 * worded by their time alone, which is true either way ("at :07 past the hour", "at 09:07", "on Mon
 * at 09:00"); a step of minutes names no time, and gets no words then. The words restate the
 * expression: they read no clock and say nothing of which cron fires next (WP-14/R2).
 */
function scheduleWords(schedule, repeats) {
  const fields = typeof schedule === 'string' ? schedule.trim().split(/\s+/) : [];
  if (fields.length !== 5) return '';
  const [minute, hour, day, month, weekday] = fields;
  const any = (...xs) => xs.every((x) => x === '*');
  const step = /^\*\/(\d{1,2})$/.exec(minute);
  if (step) {
    const n = Number(step[1]);
    if (!repeats || !any(hour, day, month, weekday) || n < 1 || n >= 60 || 60 % n !== 0) return '';
    return n === 1 ? 'every minute' : `every ${n} minutes`;
  }
  const mm = plainNumber(minute, 0, 59);
  if (mm === null) return '';
  if (any(hour, day, month, weekday)) return repeats ? `hourly at :${twoDigits(mm)}` : `at :${twoDigits(mm)} past the hour`;
  const hh = plainNumber(hour, 0, 23);
  if (hh === null) return '';
  const at = `at ${twoDigits(hh)}:${twoDigits(mm)}`;
  if (any(day, month, weekday)) return repeats ? `daily ${at}` : at;
  if (any(day, month)) {
    const d = plainNumber(weekday, 0, 7);
    return d === null ? '' : `${repeats ? 'weekly ' : ''}on ${DAY_NAMES[d]} ${at}`;
  }
  if (weekday !== '*') return ''; // a date and a weekday together: cron fires on either
  const [dd, mo] = [plainNumber(day, 1, 31), plainNumber(month, 1, 12)];
  if (dd === null || mo === null || dd > MONTH_LENGTHS[mo - 1]) return '';
  return `on ${dd} ${MONTH_NAMES[mo - 1]} ${at}`;
}

/**
 * For a stop allowed with work left: the session's scheduled wakeups, or that it has none (rule
 * 8.3: never imply that work continues). '' when the host sent no session_crons (older hosts).
 * Shown, never a reason to allow or block.
 * It lists them as the host did: each with its id, its schedule as given, and "recurring" or
 * "one-shot" where the host said which; WAKEUPS_SHOWN at most, then how many more. It names no
 * next one and reads no clock (WP-14/R2): the payload has the expression and the flag and nothing
 * of what has fired, so a schedule can't say which cron comes next (a one-shot listed after its
 * minute is overdue, or was made since for tomorrow), and every rule that guessed (WP-13/R6, R14,
 * R15, R16) was wrong for some history. No prompt is shown.
 * Beside the expression it says the schedule in words where the expression has one of five plain
 * forms (scheduleWords, WP-14/R4): what the expression says, never when it fires next.
 */
function wakeupLine(crons) {
  if (!Array.isArray(crons)) return '';
  const live = cronsOf(crons);
  if (!live.length) return 'no wakeup is scheduled in this session';
  const said = (c) => {
    const words = scheduleWords(c.schedule, c.recurring === true);
    return `"${clip(c.schedule, 40)}"${words ? ` ${words}` : ''}`;
  };
  const one = (c) => `${clip(c.id, 20)} ${typeof c.schedule === 'string' && c.schedule.trim() ? said(c) : '(no schedule given)'}${c.recurring === true ? ' (recurring)' : c.recurring === false ? ' (one-shot)' : ''}`;
  const shown = live.slice(0, WAKEUPS_SHOWN).map(one).join(', ');
  if (live.length === 1) return `wakeup scheduled: ${shown}`;
  return `wakeups scheduled (${live.length}, in no order): ${shown}${live.length > WAKEUPS_SHOWN ? `, and ${live.length - WAKEUPS_SHOWN} more` : ''}`;
}

/**
 * Why a wait no longer holds, or '' while it does. Every wait ends after 30 minutes (a running
 * job never extends it: R1-P2). A wait on the owner also ends at their next message (`lastPromptAt`:
 * for a package's wait, in any session that has held the package since it began, see heldSince). A
 * background wait does not (the owner writing doesn't finish the job, a pilot finding of
 * 30 Nov); it ends as soon as its job is no longer running (a completed task is not a running one;
 * a scheduled wakeup listed in `sessionCrons` is one).
 */
export function waitEnded(wait, { now, lastPromptAt, backgroundTasks, sessionCrons }) {
  if (!wait?.at) return 'no wait recorded';
  const at = Date.parse(wait.at);
  if (wait.on === 'background') {
    if (wait.job && Array.isArray(backgroundTasks) && !jobLive(wait.job, backgroundTasks, sessionCrons)) return 'job no longer running';
    return now - at < WAIT_MS ? '' : 'wait expired';
  }
  if (lastPromptAt && at <= lastPromptAt) return 'wait expired: the owner has written since';
  return now - at < WAIT_MS ? '' : 'wait expired';
}

/**
 * Why requirement `r`'s block has ended ('' while it holds): the owner has written since it was
 * recorded, or answered a question (AskUserQuestion, an `answer` ask, timed by its event), in a
 * session that held the package since, as for a wait on the owner, with no 30-minute limit
 * (lib/model.js blockReq). A block from before the brief has no time and holds.
 */
export function blockEnded(L, pkg, r, w) {
  const at = Date.parse(r.block?.at);
  if (!Number.isFinite(at)) return '';
  const { lastPromptAt } = heldSince(L, pkg, { at: r.block.at, on: 'owner' }, w);
  if (lastPromptAt && at <= lastPromptAt) return 'the owner has written since it was blocked';
  const held = holders(pkg, at);
  const answered = L.asks.some((a) => a.source === 'answer' && !a.at_unknown && held.has(a.session) && Date.parse(a.at) >= at);
  return answered ? 'the owner has answered since it was blocked' : '';
}

/**
 * `w` for a wait on the owner in `pkg`: their last message counts from every session that has held
 * the package since the wait began, not only from the session that stops (WP-10/R16). A wait that
 * the owner's message ended in the session that asked stays ended after a hand-off and claim, and
 * a message in the first session after the claim ends it in the claimer too. Who held it is in the
 * package's own log: every entry is written by the session that held the package then (the wait's
 * own entry by the one that asked, a claim's by the claimer), with the owner of now.
 * The stopping session's own last message (`w.lastPromptAt`) counts only when that session is one
 * of them: asked for a dependency in another session's package, a session that never held it has
 * heard no answer to its question (WP-13/R5).
 */
function heldSince(L, pkg, wait, w) {
  const at = Date.parse(wait?.at);
  if (!Number.isFinite(at) || wait.on === 'background') return w;
  const held = holders(pkg, at);
  let last = held.has(w.session) ? w.lastPromptAt ?? null : null;
  for (const s of held) {
    const t = Date.parse(L.gate[s]?.last_prompt_at);
    if (t > (last ?? -Infinity)) last = t;
  }
  return last === (w.lastPromptAt ?? null) ? w : { ...w, lastPromptAt: last };
}

/** The sessions that have held `pkg` since `at`: its owner, and every session that wrote to its log since (see heldSince). */
function holders(pkg, at) {
  const held = new Set([pkg.owner.session]);
  for (const e of pkg.log ?? []) if (e.by && Date.parse(e.at) >= at) held.add(e.by);
  return held;
}

function findReq(L, pkg, ref) {
  const [a, b] = ref.includes('/') ? ref.split('/') : [pkg.id, ref];
  const p = a === pkg.id ? pkg : L.packages.find((x) => x.id === a);
  const r = p?.requirements.find((q) => q.id === b);
  return r ? { pkg: p, req: r, ref: `${p.id}/${r.id}` } : null;
}

/**
 * The first blocked item, or item with a wait that still holds, that this requirement
 * depends on, transitively. A prerequisite whose wait has ended holds nothing back.
 */
function heldDependency(L, pkg, req, w, seen = new Set()) {
  for (const dep of req.blocked_by ?? []) {
    const t = findReq(L, pkg, dep);
    if (!t || seen.has(t.ref)) continue;
    seen.add(t.ref);
    if (t.req.state === 'blocked' && !blockEnded(L, t.pkg, t.req, w)) return t.ref;
    if (t.req.state === 'waiting' && !waitEnded(t.req.wait, heldSince(L, t.pkg, t.req.wait, w))) return t.ref;
    if (!REQ_FINAL.includes(t.req.state)) {
      const deeper = heldDependency(L, t.pkg, t.req, w, seen);
      if (deeper) return deeper;
    }
  }
  return null;
}

function verifyHint(ref, r) {
  return r.check ? `wl verify ${ref} --run` : `wl verify ${ref} --run "<check>" (or --how observed|inspected)`;
}

/**
 * The session's open items (they block the stop) and exempt items (legitimate
 * reasons not to finish now: an unexpired wait, a blocker or a dependency on
 * one, a pause, a fresh hand-off). Other sessions' work never gates.
 * `evidenceProblem(req)` (the Stop passes close's predicate, lib/evidence.js) says why a
 * requirement marked verified would not satisfy close now ('' when it would): such a
 * requirement is open, to be verified again or reopened, as close would refuse it.
 */
/**
 * Why a package can't be finished as it stands, at package level (null when it can): it has no
 * requirements, or it holds owner asks and no mandatory requirement (only the owner's words make
 * everything optional: wl cancel WP-n --owner). The Stop gate and wl close (lib/evidence.js)
 * both use this, so close never finishes what the gate still counts as open.
 */
export function packageProblem(pkg) {
  if (pkg.requirements.length === 0) {
    return { state: 'empty', why: `${pkg.id} has no requirements`, fix: `wl req ${pkg.id} "<text>"` };
  }
  if (pkg.asks.length && !pkg.requirements.some((r) => r.mandatory)) {
    return {
      state: 'no-mandatory',
      why: `${pkg.id} holds owner asks (${pkg.asks.join(', ')}) but no mandatory requirement`,
      fix: `its asks (${pkg.asks.join(', ')}) need at least one mandatory requirement: wl req ${pkg.id} "<text>" (only the owner's words can drop them)`,
    };
  }
  return null;
}

// ---------- the independent review a consequential package needs (WP-2/R10) ----------
//
// lib/evidence.js consequentialState reads from git why a package is consequential (the agent's
// --consequential, the gate's own files it changes, or a base wl can't read in a repository that lists
// them) and the manifest of the code as it is. Whether one of the package's independent reviews covers
// that code is decided here, purely, so that close and the Stop judge by one rule, as with packageProblem.

const stampOf = (s) => `${String(s ?? '').slice(0, 16).replace('T', ' ')} UTC`;

/** Paths in a few words: "a, b, c, d, e, and 2 more". */
export function fileList(paths, n = 5) {
  const shown = paths.slice(0, n).join(', ');
  return paths.length > n ? `${shown}, and ${paths.length - n} more` : shown;
}

/**
 * Why `pkg` is consequential, in a few words: "marked --consequential", "it changes lib/gate.js
 * (listed in .wl-consequential)", or why wl can't tell what it changed. With no `state`, only the
 * agent's flag is known. `short` leaves out the list's name.
 */
export function consequentialWhy(pkg, state, { short = false } = {}) {
  const parts = [];
  if (state ? state.flag : pkg.consequential) parts.push('marked --consequential');
  if (state?.paths?.length) parts.push(`it changes ${fileList(state.paths)}${short ? '' : ' (listed in .wl-consequential)'}`);
  if (state?.unknown) parts.push(state.unknown);
  return parts.join('; ');
}

/** The keys whose values differ between two manifests' maps, sorted. */
function differ(a = {}, b = {}) {
  return [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => (a ?? {})[k] !== (b ?? {})[k]).sort();
}

/**
 * Why the independent review `e` doesn't cover the code `state` describes: {text, short, changed}, or
 * null when it does. A review covers the listed files as they were when it was recorded (their modes
 * and blobs, the listed files deleted, both sides of a rename, and the bytes on disk where a byte
 * conversion applies); a package marked --consequential binds it to the whole tree. Either way it also
 * covers git's config file and hooks as they were (WP-10/R14).
 */
function reviewGap(pkg, e, state) {
  const on = e.on;
  const plain = (text) => ({ text, short: text, changed: [] });
  if (!on) return plain("holds no record of the code it saw (an older wl recorded it), so it can't show it covers the code as it is");
  if (on.unknown) return plain(`holds no record of the code it saw (${on.unknown})`);
  const m = state.manifest;
  if (!m) return plain(`can't be matched to the code (${state.error || "the code's tree is unknown"})`);
  // a manifest without all it should hold (a listed file git ignores that git couldn't list, or wl can't read) covers nothing (WP-2/R28)
  if (state.incomplete) return plain(`can't be matched to the code (${state.incomplete})`);
  const since = (changed, why = '') => ({ text: `no longer covers the code: ${fileList(changed)} changed after it${why}`, short: `${fileList(changed)} changed after it${why}`, changed });
  if (state.flag && on.tree !== m.tree) {
    const whole = ` (${pkg.id} is marked --consequential, so its review covers the whole tree)`;
    const changed = state.treeChanges?.[on.tree];
    if (changed?.length) return since(changed, whole);
    return plain(`no longer covers the code: the code changed after it (tree ${String(on.tree).slice(0, 12)} then, ${String(m.tree).slice(0, 12)} now)${whole}`);
  }
  if (state.paths?.length || state.unknown) {
    const changed = differ(on.files, m.files);
    if (m.raw || on.raw) {
      if (!m.raw) return plain(`was recorded while ${(on.byte_risks ?? ['a byte conversion']).join('; ')} applied, which no longer holds, so the bytes on disk can't be compared`);
      if (!on.raw) return plain(`was recorded with no record of the bytes on disk, and ${(m.risks ?? ['a byte conversion']).join('; ')} can make them differ from git's`);
      for (const k of differ(on.raw, m.raw)) if (!changed.includes(k)) changed.push(k);
      changed.sort();
    }
    if (changed.length) return since(changed);
  }
  // git's config file and hooks (WP-10/R14). A review from before holds no record of them, so it can't
  // show they are as its reviewer saw them: it covers nothing (WP-13/R3)
  if (!on.git) return plain("holds no record of git's config file and hooks as its reviewer saw them (an older wl recorded it), so it can't show it covers them as they are");
  const changed = differ(on.git, m.git);
  if (changed.length) return since(changed);
  return null;
}

/** A review recorded with a verdict file that says No (WP-5/R6): recorded and counted, never the review a package needs. */
const saidNo = (e) => e?.verdict?.verdict === 'No';
/** One whose verdict file said Yes while listing a P1 or a P2: the record holds no resolution of a finding, so it stands (WP-13/R2). */
const standing = (e) => e?.verdict?.verdict === 'Yes' && (e.verdict.findings?.P1 ?? 0) + (e.verdict.findings?.P2 ?? 0) > 0;
/** Whether a review's verdict file keeps it from being the review a package needs: a No, or a Yes with a P1 or P2 standing. */
export const verdictHolds = (e) => saidNo(e) || standing(e);
const countsOf = (f) => ['P1', 'P2', 'P3'].map((s) => `${f?.[s] ?? 0} ${s}`).join(', ');

/**
 * The independent review of `pkg` that decides for the code `state` describes, whatever it said; or null.
 * Among those whose record matches that code: the newest verdict file where it doesn't count (a later
 * review recorded without one is the agent's word, and never takes its place: WP-13/R2), else the newest.
 */
function matchingReview(pkg, state) {
  const all = (pkg.evidence ?? []).filter((e) => e.how === 'independent' && !reviewGap(pkg, e, state));
  const verdict = all.findLast((e) => e.verdict);
  return (verdict && verdictHolds(verdict) ? verdict : all.at(-1)) ?? null;
}

/**
 * The independent review of `pkg` that covers the code `state` describes, or null: the newest one recorded
 * on that code, unless a verdict file there doesn't count: a No, or a Yes that lists a P1 or a P2 (a Yes
 * with neither counts, and so does a review recorded without a verdict file where no such verdict stands).
 */
export function coveringReview(pkg, state) {
  const e = matchingReview(pkg, state);
  return e && !verdictHolds(e) ? e : null;
}

/**
 * Whether `pkg`, consequential as `state` says (lib/evidence.js consequentialState), lacks an independent
 * review of the code as it is: null when it isn't consequential or a review covers that code, else
 * {state: 'none' | 'stale' | 'no', why, fix, text, changed, gap?, short?, who?, review?}. `text` is close's
 * refusal; the Stop makes an item of it (collectItems).
 */
export function reviewProblem(pkg, state) {
  if (!state?.consequential || coveringReview(pkg, state)) return null;
  const why = consequentialWhy(pkg, state);
  const base = !pkg.base && state.unknown ? ` (or the owner's words giving it a base: wl base ${pkg.id} <commit> --owner "<their words>")` : '';
  const fix = `wl render --review ${pkg.id} for a fresh reviewer, then wl verify ${pkg.id} --how independent --by "<reviewer>" --what "<findings and how they were resolved>" --snapshot <the tree the brief names>${base}`;
  const last = (pkg.evidence ?? []).findLast((e) => e.how === 'independent');
  if (!last) return { state: 'none', why, fix, changed: [], text: `${pkg.id} is consequential: ${why}; closing needs an independent review of the code as it is: ${fix}` };
  // the verdict file that decides for the code as it is said No, or said Yes with a P1 or P2 standing: it is
  // recorded, and doesn't count (WP-5/R6, WP-13/R2)
  const no = matchingReview(pkg, state);
  if (no) {
    const said = saidNo(no) ? `said No in its verdict file (${countsOf(no.verdict.findings)})` : `said Yes in its verdict file with a P1 or P2 standing (${countsOf(no.verdict.findings)})`;
    const whoNo = `${clip(no.by_ref ?? no.by, 40)}, ${stampOf(no.at)}`;
    return {
      state: 'no', why, fix, changed: [], gap: `${said}, so it doesn't count`, short: said, who: whoNo, review: no,
      text: `${pkg.id} is consequential: ${why}; its independent review (${whoNo}) ${said}, so it doesn't count; fix what it found, then record a review that says Yes, with no P1 or P2, of the code as it is: ${fix}`,
    };
  }
  const gap = reviewGap(pkg, last, state);
  const who = `${clip(last.by_ref ?? last.by, 40)}, ${stampOf(last.at)}`;
  return {
    state: 'stale', why, fix, changed: gap.changed, gap: gap.text, short: gap.short, who, review: last,
    text: `${pkg.id} is consequential: ${why}; its independent review (${who}) ${gap.text}; record a review of the code as it is: ${fix}`,
  };
}

/** Nothing is left in this active package but, perhaps, its independent review. */
const dueForReview = (pkg) => pkg.state === 'active' && !packageProblem(pkg) && pkg.requirements.every((r) => !r.mandatory || REQ_FINAL.includes(r.state));

/** This session's active packages with nothing left but, perhaps, an independent review: the Stop reads their consequential state from git before it decides (lib/hooks.js). */
export function reviewDue(L, session) {
  return L.packages.filter((pkg) => pkg.owner.session === session && dueForReview(pkg));
}

/**
 * `consequential(pkg)` (the Stop passes it: lib/evidence.js consequentialState on the code as it is, for
 * the packages reviewDue named) gives a package's state: one with nothing left but an independent review
 * it lacks is open, with its fix, unless a wait on the review (wl wait WP-n) holds.
 */
export function collectItems(L, session, { now, backgroundTasks, sessionCrons, lastPromptAt, evidenceProblem = null, consequential = null } = {}) {
  const g = L.gate[session];
  const lp = lastPromptAt !== undefined ? lastPromptAt : g?.last_prompt_at ? Date.parse(g.last_prompt_at) : null;
  const w = { now, session, lastPromptAt: lp, backgroundTasks, sessionCrons };
  const open = [];
  const exempt = [];
  for (const a of L.asks) {
    if (a.session !== session) continue;
    const base = { ref: a.id, kind: 'ask', state: a.status, text: a.text };
    if (a.status === 'unsorted') {
      open.push({ ...base, fix: `wl sort ${a.id} --into WP-n[/Rn] | wl new "<title>" --from ${a.id} | wl sort ${a.id} --ack "<why>"` });
    } else if (a.status === 'approval') {
      open.push({ ...base, fix: `record what it approves: wl sort ${a.id} --into WP-n/Rn (or --ack "<why>")` });
    } else if (a.status === 'waiting') {
      const ended = waitEnded(a.wait, w);
      if (ended) open.push({ ...base, expired: ended, fix: `sort it now: wl sort ${a.id} --into WP-n[/Rn] | --ack "<why>" (or ask again: --wait "<question>")` });
      else exempt.push({ ...base, why: 'waiting on you', question: a.wait?.question });
    }
  }
  for (const pkg of L.packages) {
    if (pkg.owner.session !== session || !PKG_OPEN.includes(pkg.state) || pkg.state === 'queued') continue;
    if (pkg.state === 'paused') {
      exempt.push({ ref: pkg.id, kind: 'pkg', state: 'paused', text: pkg.title, why: 'paused by the owner' });
      continue;
    }
    // A hand-off stays this session's until another session's claim commits (design v3 §1):
    // its open requirements gate here like an active package's. Named in the allow note too.
    const handedOff = pkg.state === 'handoff';
    if (handedOff) exempt.push({ ref: pkg.id, kind: 'pkg', state: 'handoff', text: pkg.title, why: 'handed off, not claimed yet', since: pkg.handoff?.at });
    const pp = packageProblem(pkg);
    if (pp) {
      open.push({ ref: pkg.id, kind: 'pkg', state: pp.state, text: pkg.title, ...(pp.state === 'no-mandatory' ? { asks: pkg.asks } : {}), fix: pp.fix });
      if (pp.state === 'empty') continue;
    }
    for (const r of pkg.requirements) {
      if (!r.mandatory) continue;
      const ref = `${pkg.id}/${r.id}`;
      const base = { ref, kind: 'req', state: r.state, text: r.text };
      if (r.state === 'verified') {
        const stale = evidenceProblem ? evidenceProblem(r) : '';
        if (stale) open.push({ ...base, stale, fix: `reverify (wl verify ${ref} --run) or reopen (wl start ${ref})` });
        continue;
      }
      if (REQ_FINAL.includes(r.state)) continue;
      if (r.state === 'blocked') {
        const ended = blockEnded(L, pkg, r, w);
        if (!ended) exempt.push({ ...base, why: r.reason, needs: r.block?.needs, tried: r.block?.tried });
        else open.push({ ...base, expired: ended, needs: r.block.needs, fix: `check whether it still needs: "${clip(r.block.needs, 100)}". Resume it (wl start ${ref}), or block it again with what you tried since (wl block ${ref} "<reason>" --needs "<action>" --tried "<what you tried since>")` });
        continue;
      }
      if (r.state === 'waiting') {
        const ended = waitEnded(r.wait, heldSince(L, pkg, r.wait, w));
        if (!ended) {
          exempt.push({ ...base, why: r.wait?.on === 'background' ? `waiting on ${r.wait.job || 'background work'}` : 'waiting on you', question: r.wait?.question, on: r.wait?.on });
        } else {
          open.push({ ...base, expired: ended, fix: `resume it (wl start ${ref}) and finish it, or ask again: wl wait ${ref} "<question>"` });
        }
        continue;
      }
      const held = heldDependency(L, pkg, r, w);
      if (held) {
        exempt.push({ ...base, why: `blocked by ${held}` });
        continue;
      }
      if (handedOff) open.push({ ...base, fix: `handed off, not claimed yet: it stays yours until another session runs wl claim ${pkg.id}; finish it, wait on it (wl wait ${ref} "<what you wait for>"), or take it back (wl start ${pkg.id})` });
      else if (r.state === 'implemented') open.push({ ...base, fix: `verify it: ${verifyHint(ref, r)}` });
      else open.push({ ...base, fix: `do it, then ${verifyHint(ref, r)}` });
    }
    // nothing left but the independent review a consequential package needs (WP-2/R10)
    const st = consequential && dueForReview(pkg) ? consequential(pkg) : null;
    const rp = st ? reviewProblem(pkg, st) : null;
    if (rp) {
      const why = `it is consequential (${consequentialWhy(pkg, st, { short: true })})${rp.state !== 'none' ? `, and its review (${rp.who}) ${rp.gap}` : ''}`;
      const base = { ref: pkg.id, kind: 'review', state: rp.state === 'stale' ? 'review stale' : rp.state === 'no' ? 'review says No' : 'review', text: pkg.title, why };
      const rw = pkg.review_wait;
      const ended = rw ? waitEnded(rw, heldSince(L, pkg, rw, w)) : '';
      if (rw && !ended) exempt.push({ ...base, state: 'waiting', why: rw.on === 'background' ? `waiting on ${rw.job || 'background work'}` : 'waiting on you', question: rw.question, on: rw.on });
      else open.push({ ...base, ...(ended ? { expired: ended } : {}), fix: `${rp.fix}; while a review runs: wl wait ${pkg.id} "<what runs>" --on background --job <task id>` });
    }
  }
  return { open, exempt };
}

function itemsHash(items) {
  // a transcript hold's read position (`progress`) is part of its state: a Stop that read further is a change
  const key = items.map((i) => `${i.ref}:${i.state}${i.expired ? ':x' : ''}${i.stale ? ':s' : ''}${i.progress !== undefined ? `@${i.progress}` : ''}`).sort().join('|');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function brief(items, n = MAX_ITEMS) {
  const s = items.slice(0, n).map((i) => `${i.ref} (${i.expired ? (i.state === 'blocked' ? 'block to check again' : 'expired wait') : i.stale ? 'evidence not current' : i.state})`).join(', ');
  return items.length > n ? `${s}, …and ${items.length - n} more` : s;
}

function itemLine(i, wl) {
  const label = i.kind === 'pkg' && i.state === 'no-mandatory' ? `${i.ref} has only optional requirements: "${clip(i.text, 60)}"`
    : i.kind === 'pkg' ? `${i.ref} has no requirements`
    : i.kind === 'handoff' ? `${i.ref} handed off: "${clip(i.text, 60)}"`
    : i.kind === 'review' ? `${i.ref} needs an independent review${i.expired ? ` (its wait ended: ${i.expired})` : ''}: ${clip(i.why, 300)}`
    : i.kind === 'transcript' ? clip(i.text, 400)
      : `${i.ref} ${i.state}${i.expired ? ` (${i.expired})` : ''}${i.stale ? ` (${clip(i.stale, 160)})` : ''}: "${clip(i.text, 70)}"`;
  return `• ${label} → ${i.fix.replace(/\bwl /g, `${wl} `)}`;
}

function openCount(pkg) {
  return pkg ? pkg.requirements.filter((r) => r.mandatory && !REQ_FINAL.includes(r.state)).length : 0;
}

/**
 * What the owner should see when a stop is allowed with work not finished:
 * waits, blockers, paused and handed-off packages, and what this turn queued
 * or acknowledged without doing. Nothing here blocks; nothing is silent.
 */
function allowNote(L, ctx, exempt, lastPromptAt, sessionCrons) {
  const parts = [];
  for (const i of exempt) {
    if (i.kind === 'review') parts.push(i.why === 'waiting on you' ? `waiting on you: ${i.ref}'s independent review "${clip(i.question || i.text, 60)}"` : `${i.why}: ${i.ref}'s independent review`);
    else if (i.why === 'waiting on you') parts.push(`waiting on you: ${i.ref} "${clip(i.question || i.text, 60)}"`);
    else if (i.kind === 'req' && i.state === 'waiting') parts.push(`${i.why}: ${i.ref}`);
    else if (i.state === 'blocked') parts.push(`blocked: ${i.ref} (${clip(i.why, 60)}${i.needs ? `; needs: ${clip(i.needs, 80)}; tried: ${clip(i.tried, 60)}` : ''})`);
    else if (i.state === 'handoff') parts.push(`handed off, not claimed yet: ${i.ref} (${openCount(L.packages.find((p) => p.id === i.ref))} open)`);
    else if (i.state === 'paused') {
      const pkg = L.packages.find((p) => p.id === i.ref);
      parts.push(`paused: ${i.ref} (${openCount(pkg)} open${pkg?.owner_quote ? `; owner: "${clip(pkg.owner_quote, 50)}"` : ''})`);
    }
  }
  const lp = lastPromptAt ?? 0;
  for (const p of L.packages) {
    if (p.owner.session === ctx.session && p.state === 'queued' && Date.parse(p.created) > lp) parts.push(`queued: ${p.id} "${clip(p.title, 40)}" (why: ${clip(p.why_queued, 50)})`);
  }
  for (const a of L.asks) {
    if (a.session === ctx.session && a.status === 'ack' && a.sorted_by === ctx.session && a.sorted_at && Date.parse(a.sorted_at) > lp) {
      parts.push(`acknowledged without work: ${a.id} "${clip(a.text, 40)}" (${clip(a.note, 50)})`);
    }
  }
  // a requirement made optional this turn in a package that holds owner asks: the agent's call, shown
  for (const p of L.packages) {
    if (p.owner.session !== ctx.session || !(p.asks ?? []).length) continue;
    for (const r of p.requirements) {
      if (!r.mandatory && r.created && Date.parse(r.created) > lp) parts.push(`optional: ${p.id}/${r.id} "${clip(r.text, 40)}"`);
    }
  }
  // a pass this turn that proves less than it looks (lib/evidence.js, frozen in its evidence at
  // verify): a check that passed before the work, or one that passed after existing tests were
  // changed. Shown, never blocking: a requirement can be met already, and a test change can be right
  for (const p of L.packages) {
    if (p.owner.session !== ctx.session) continue;
    for (const r of p.requirements) {
      if (r.state !== 'verified' || !(Date.parse(r.verified_at) > lp)) continue;
      const ev = r.evidence.findLast((e) => e.satisfied && (e.contract_v ?? 1) === (r.contract_v ?? 1));
      if (ev?.how !== 'tested') continue;
      if (ev.baseline === 'passing') parts.push(`${p.id}/${r.id} "${clip(r.text, 40)}" is a regression guard: it passed before the work, so it doesn't prove the change`);
      const te = ev.test_edits;
      if (te?.files?.length) {
        const shown = te.files.slice(0, 5).map((f) => (te.deleted?.includes(f) ? `${f} (deleted)` : f));
        const more = (te.count ?? te.files.length) - shown.length;
        // since the package's base where wl new recorded one, else since the check's baseline (lib/evidence.js)
        const since = te.from === 'base' ? `${p.id} was created` : 'the check was declared';
        parts.push(`${p.id}/${r.id}: existing tests changed since ${since}: ${clip(shown.join(', '), 300)}${more > 0 ? `, and ${more} more` : ''}`);
      } else if (te?.unknown) parts.push(`${p.id}/${r.id}: ${clip(te.unknown, 200)}`);
    }
  }
  // work is left waiting, blocked, paused or handed off: whether anything is scheduled to pick it up
  const wake = exempt.length ? wakeupLine(sessionCrons) : '';
  if (wake) parts.push(wake);
  return parts.length ? `wl: ${parts.join(' · ')}` : '';
}

/**
 * A new owner message in this session: record its time (which ends earlier
 * waits) and return the items that were waiting on the owner just before,
 * for the "does this answer R4?" hint.
 */
export function notePrompt(L, ctx) {
  const g = gateState(L, ctx.session);
  const before = collectItems(L, ctx.session, { now: ctx.now });
  const waiting = before.exempt.filter((i) => i.why === 'waiting on you');
  if (!g.last_prompt_at || Date.parse(g.last_prompt_at) < ctx.now) g.last_prompt_at = iso(ctx.now);
  return waiting;
}

/**
 * What was done on the owner's words since the last Stop that showed it, for the owner to see
 * (approvals are shown, not proven): "On your words this turn: cancelled WP-1/R2, 'skip the CI
 * part' (A-12)". That covers this session and the sessions it replaced (after /clear or
 * compaction their notices come here, naming the session that acted). Each is shown once.
 */
function approvalsNote(L, ctx) {
  const parts = [];
  const sessions = new Set([ctx.session, ...predecessorsOf(L, ctx.session)]);
  const fresh = (L.approvals ?? []).filter((a) => sessions.has(a.session) && !a.shown);
  for (const a of fresh) a.shown = iso(ctx.now);
  // what the owner's quoted words approved, and apart from it what was decided without them
  // (a check changed on a reviewer's ref): neither is proven, both are shown
  const worded = fresh.filter((a) => !a.unworded);
  const unworded = fresh.filter((a) => a.unworded);
  if (worded.length) parts.push(`wl: On your words this turn: ${worded.map((a) => approvalText(a, { by: a.session !== ctx.session })).join('; ')}. If that is not what you meant, say so.`);
  if (unworded.length) parts.push(`wl: Decided without your words this turn: ${unworded.map((a) => approvalText(a, { by: a.session !== ctx.session })).join('; ')}. If any of that is wrong, say so.`);
  for (const sid of sessions) {
    const s = L.sessions[sid];
    const whose = sid === ctx.session ? "this session's transcript" : `the transcript of session ${short(sid)}, which this one replaced,`;
    // a transcript re-pinned by wl sweep --repin changes what confirms the owner's words: shown too
    const repins = (s?.transcript_repins ?? []).filter((x) => !x.shown);
    for (const x of repins) x.shown = iso(ctx.now);
    if (repins.length) parts.push(`wl: ${whose} was re-pinned (wl sweep --repin): ${repins.map((x) => `${x.from ?? 'none'} → ${x.to} (${clip(x.why, 80)})`).join('; ')}`);
    // a transcript line wl could not read, let go with a reason (wl sweep --clear): the owner sees why
    const cleared = (s?.cleared_lines ?? []).filter((x) => !x.shown);
    for (const x of cleared) x.shown = iso(ctx.now);
    if (cleared.length) parts.push(`wl: ${sid === ctx.session ? 'this session' : `session ${short(sid)}, which this one replaced,`} cleared ${cleared.map((x) => `the unreadable transcript line at byte ${x.offset} ("${clip(x.excerpt, 60)}"): ${clip(x.why, 100)}`).join('; ')} (wl sweep --clear)`);
    // hooks the agent ran by hand (its transcript records the calls): what they piped in is not the owner's
    const manual = (s?.manual_hooks ?? []).filter((x) => !x.shown);
    for (const x of manual) x.shown = iso(ctx.now);
    // past the 50 kept, the rest were counted (WP-5/R24): those not yet shown are said once
    const more = (s?.manual_hooks_dropped ?? 0) - (s?.manual_hooks_dropped_shown ?? 0);
    if (s && more > 0) s.manual_hooks_dropped_shown = s.manual_hooks_dropped;
    // tool calls a sweep ran out of time to check (WP-5/R26): said once, as unchecked, never as hook calls
    const unchecked = (s?.tool_calls_unchecked ?? 0) - (s?.tool_calls_unchecked_shown ?? 0);
    if (s && unchecked > 0) {
      s.tool_calls_unchecked_shown = s.tool_calls_unchecked;
      parts.push(`wl: in ${whose} ${unchecked} tool calls in one line that mention wl hook weren't checked (time ran out, or the line can't be parsed): whether any ran a hook by hand isn't known (wl status)`);
    }
    if (manual.length || more > 0) parts.push(`wl: ${sid === ctx.session ? 'this session' : `session ${short(sid)}, which this one replaced,`} ran ${[...new Set(manual.map((x) => `wl hook ${x.event}`))].join(', ') || 'wl hook'} itself (${manual.map((x) => x.tool_use ?? '?').join(', ')}${more > 0 ? `, and about ${more} more` : ''}): hook input it piped in is not the owner's and can't authorise anything (wl status)`);
  }
  return parts.join(' · ');
}

/**
 * The Stop decision. Mutates L.gate[session], L.counters and the log.
 * `unread` (from the Stop hook: one or a list of {ref, state, why, fix, progress?}) are open items
 * of their own: owner events may be unread, so the stop is held (with the repeat guard) until they
 * are read. `progress` says how far a read that stopped short got: while it moves on, the hold has
 * changed, so the guard keeps blocking; three blocks with it where it was let the stop through.
 * `consequential(pkg)` (from the Stop hook, for the packages reviewDue names) gives a package's
 * consequential state: one with nothing left but the independent review it needs is an item (WP-2/R10).
 * Returns {action: 'allow'|'block'|'yield', reason?, systemMessage?, open, exempt}.
 */
export const DUPLICATE_STOP_MS = 1000;

export function stopGate(L, ctx, { stopHookActive = false, backgroundTasks, sessionCrons, wl = 'wl', mark = null, unread = null, evidenceProblem = null, consequential = null } = {}) {
  const g = gateState(L, ctx.session);
  const { open, exempt } = collectItems(L, ctx.session, { now: ctx.now, backgroundTasks, sessionCrons, evidenceProblem, consequential });
  const holds = [].concat(unread ?? []).map((u) => ({ ref: u.ref ?? 'transcript', kind: 'transcript', state: u.state ?? 'unread', text: u.why, fix: u.fix, ...(u.progress !== undefined ? { progress: String(u.progress) } : {}) }));
  open.unshift(...holds);
  const hash = itemsHash(open);
  // The same Stop event seen twice (hooks registered at two scopes) is answered once.
  // `mark` is the transcript size: a real second stop always follows a reply that grew it.
  const last = g.last_stop;
  if (mark !== null && last && last.mark === mark && ctx.now - last.at < DUPLICATE_STOP_MS && last.active === !!stopHookActive && last.hash === hash) {
    return { ...last.result, open, exempt, duplicate: true };
  }
  const decide = () => {
    const turn = g.last_prompt_at ?? 'none';
    if (g.turn !== turn) Object.assign(g, { turn, hash: '', same: 0, chain: 0, seen: {}, yielded: [], note_hash: '' });
    if (!stopHookActive) g.chain = 0;
    if (open.length === 0) return allowDecision();
    return blockOrYield();
  };
  const allowDecision = () => {
    Object.assign(g, { hash: '', same: 0, chain: 0 });
    const note = allowNote(L, ctx, exempt, g.last_prompt_at ? Date.parse(g.last_prompt_at) : null, sessionCrons);
    const nh = note ? crypto.createHash('sha256').update(note).digest('hex').slice(0, 16) : '';
    if (note && nh !== g.note_hash) {
      g.note_hash = nh;
      return { action: 'allow', systemMessage: note };
    }
    return { action: 'allow' };
  };
  const blockOrYield = () => blockDecision(L, ctx, g, open, hash, stopHookActive, wl);
  let result = decide();
  // a stop let through with open items says the same about wakeups as an allow note does
  const wake = result.action === 'yield' ? wakeupLine(sessionCrons) : '';
  if (wake) result = { ...result, systemMessage: `${result.systemMessage} · ${wake}` };
  const shown = approvalsNote(L, ctx);
  if (shown) result = { ...result, systemMessage: [shown, result.systemMessage].filter(Boolean).join(' · ') };
  g.last_stop = { at: ctx.now, active: !!stopHookActive, hash, mark, result };
  return { ...result, open, exempt };
}

/**
 * The repeat guard's count, for one more block of the state `hash`: '' to block, or why the stop
 * is let through (unchanged SAME_STATE_BLOCKS times in a stop chain; a state that changes keeps
 * blocking). It updates `g` ({hash, same, chain}); the caller resets g.chain when a new stop chain
 * starts. The gate keeps `g` in the ledger; a Stop that can't use the ledger keeps it beside it
 * (lib/hooks.js), so every hold goes through this one guard.
 */
export function guardStep(g, hash, stopHookActive) {
  // every state blocked in this stop chain, counted whether it came back in a row or not: a flaky
  // check that flips a requirement back and forth repeats states without repeating the last one
  if (!stopHookActive || !g.seen || typeof g.seen !== 'object') g.seen = {};
  g.same = stopHookActive && hash === g.hash ? (g.same ?? 0) + 1 : 0;
  g.hash = hash;
  if ((g.seen[hash] ?? 0) >= SAME_STATE_BLOCKS) return `The gate blocked ${SAME_STATE_BLOCKS} times with no change, so it let this stop through`;
  g.seen[hash] = (g.seen[hash] ?? 0) + 1;
  // Only an unchanged block lets a turn end (the owner's decision, 29 Nov): while the agent makes
  // progress the gate keeps blocking. The chain is still counted (wl stats); Claude Code's own cap
  // (8 continuations in a row, reset by every tool call) is the host's backstop, not the gate's.
  g.chain = (g.chain ?? 0) + 1;
  return '';
}

function blockDecision(L, ctx, g, open, hash, stopHookActive, wl) {
  const yieldWith = (why) => {
    if (!g.yielded.includes(hash)) g.yielded.push(hash);
    L.counters.yields += 1;
    glog(L, ctx, `gate.yield ${open.map((i) => i.ref).join(',')} (${why})`);
    // kept until a session start shows it to the owner (lib/hooks.js); never trimmed while unshown
    (L.yields_unshown ??= []).push({ at: iso(ctx.now), session: ctx.session, items: brief(open) });
    return {
      action: 'yield',
      systemMessage: `wl: Stopped with open items: ${brief(open)}. ${why}; they are still open (${wl} status).`,
    };
  };
  if (g.yielded.includes(hash)) return yieldWith('Already reported this turn with no change, so the gate let this stop through');
  const why = guardStep(g, hash, stopHookActive);
  if (why) return yieldWith(why);
  L.counters.blocks += 1;
  glog(L, ctx, `gate.block ${open.map((i) => i.ref).join(',')}`);
  const lines = [`wl: this session still has ${open.length} open item${open.length === 1 ? '' : 's'}. Finish them, or record why they can't be finished yet, then stop.`];
  // ended blocks share one line, so a message that ends several asks for one look, not a line each
  const ended = open.filter((i) => i.kind === 'req' && i.state === 'blocked' && i.expired);
  const rest = open.filter((i) => !ended.includes(i));
  const shown = rest.slice(0, ended.length ? MAX_ITEMS - 1 : MAX_ITEMS);
  for (const i of shown) lines.push(itemLine(i, wl));
  if (ended.length) {
    const cause = (i) => i.expired.replace(/ since it was blocked$/, ' since');
    const causes = [...new Set(ended.map(cause))];
    const head = causes.length === 1 ? `(${causes[0]})` : '(the causes differ)';
    const each = (i) => `${i.ref}${causes.length === 1 ? '' : ` (${cause(i)})`} needs "${clip(i.needs, 60)}"`;
    lines.push(`• ${ended.length === 1 ? 'a block' : `${ended.length} blocks`} to check again ${head}: ${ended.map(each).join('; ')} → for each, if it is done resume it (${wl} start <ref>), else block it again with what you tried since (${wl} block <ref> "<reason>" --needs "<action>" --tried "<what you tried since>")`);
  }
  if (rest.length > shown.length) lines.push(`…and ${rest.length - shown.length} more (${wl} status)`);
  lines.push(`Stuck on one? ${wl} block <ref> "<reason>" --needs "<action>" --tried "<what you tried>". Need the owner? ${wl} wait <ref> "<question>", then ask it.`);
  const lp = g.last_prompt_at ? Date.parse(g.last_prompt_at) : 0;
  const queued = L.packages.filter((p) => p.owner.session === ctx.session && p.state === 'queued' && Date.parse(p.created) > lp);
  if (queued.length) lines.push(`Queued this turn without starting: ${queued.map((p) => `${p.id} "${clip(p.title, 50)}" (why: ${clip(p.why_queued, 60)})`).join('; ')}.`);
  return { action: 'block', reason: lines.join('\n') };
}
