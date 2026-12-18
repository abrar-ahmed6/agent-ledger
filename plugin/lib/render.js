// Text for people and agents: wl status (text and JSON), the SessionStart
// context, wl render --md, the review brief (wl render --review) and wl stats.
import fs from 'node:fs';
import { clip, short, isAlive, predecessorsOf, approvalText, PKG_OPEN, REQ_FINAL, ASK_OPEN, OWNER_SOURCES, evidenceLabel, iso, shaOf } from './model.js';
import { satisfiedEvidence, attemptsNote, reconciliation, evidenceProblem, passProof, checkTerms, shortfall, toolsText, toolsFrom, snapshotId, changedFiles, changedLines, sizeLine, reviewRules, REVIEW_RULES, EVAL_SCRIPTS } from './evidence.js';
import { consequentialWhy, coveringReview, reviewProblem, WAIT_MS } from './gate.js';
import { askStatus, contentWords } from './classify.js';
import { mask } from './mask.js';
import { SEVERITIES, findingsText } from './verdict.js';
import { readerFor } from './transcripts.js';
import { ownerMessage } from './sweep.js';

const RECENT_ACK_MS = 24 * 60 * 60 * 1000;
const EVAL_FILES_SHOWN = 8;
const APPROVALS_SHOWN = 10;
/** In order: every notice not shown to the owner yet, plus the last `n` that were. */
function unshownAndRecent(list, n) {
  const recent = new Set(list.filter((x) => x.shown).slice(-n));
  return list.filter((x) => !x.shown || recent.has(x));
}
/** A path clipped from the left, so its file name stays readable. */
const tailOf = (s, n) => { const t = clip(s, Infinity); return t.length > n ? `…${t.slice(-(n - 1))}` : t; };

/** How far an ask's words can be trusted: flagged, unconfirmed (hook input only) or confirmed. */
export function askMark(a) {
  if (a.flag) return ` [can't authorise: ${a.flag}]`;
  if (a.attribution === 'note-prefix') return ' [visible only: note-shaped prefix, attribution uncertain; cannot authorise]';
  if (!a.confirmed && (a.capture === 'hook' || a.capture === 'answer')) return ' (unconfirmed)';
  return '';
}
/** Substantive asks acknowledged without a package in the last 24 hours: work parked in a note. */
export function recentAcks(L, now = Date.now()) {
  return L.asks.filter((a) => a.status === 'ack' && a.sorted_by && a.sorted_at && now - Date.parse(a.sorted_at) < RECENT_ACK_MS && contentWords(a.text).size >= 5);
}

export const CONTEXT_MAX = 3000;

export function ago(ms, now = Date.now()) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function sessionInfo(L, sid, now) {
  const s = L.sessions[sid];
  if (!s) return { seen: 'unknown', alive: null };
  return { seen: ago(Date.parse(s.last_seen), now), alive: s.pid ? isAlive(s.pid, s.pid_start) : null };
}

/** A block's brief after its reason (lib/model.js blockReq); a block from before the brief has none. */
const blockBrief = (r) => (r.block ? `; needs: ${clip(r.block.needs, 60)}; tried: ${clip(r.block.tried, 40)}` : '');

function reqSuffix(r) {
  const tries = attemptsNote(r);
  const more = tries ? ` · ${tries}` : '';
  if (r.state === 'waiting') return ` — waiting on ${r.wait?.on}: ${clip(r.wait?.question || r.wait?.job, 60)}${more}`;
  if (r.state === 'blocked') return ` — blocked: ${clip(r.reason, 60)}${blockBrief(r)}${more}`;
  if (['deferred', 'cancelled'].includes(r.state) && r.owner_quote) return ` — owner: "${clip(r.owner_quote, 50)}"`;
  const ev = satisfiedEvidence(r);
  if (r.state === 'verified' && ev) return ` · ${evidenceLabel(ev)}`;
  if (r.blocked_by?.length) return ` (after ${r.blocked_by.join(', ')})${more}`;
  return more;
}

/** Full ref of a blocked_by entry of a requirement in `pkg` ("R1" there, or "WP-2/R1"). */
const depRef = (pkg, b) => (b.includes('/') ? b : `${pkg.id}/${b}`);
/** What each requirement holds up (WP-8/R7): full ref → its dependents through blocked_by, as {pkg, req}. A verified item holds nothing up. */
export function holdsUp(L) {
  const state = new Map();
  for (const p of L.packages) for (const r of p.requirements) state.set(`${p.id}/${r.id}`, r.state);
  const out = new Map();
  for (const p of L.packages) {
    if (!PKG_OPEN.includes(p.state)) continue;
    for (const r of p.requirements) {
      if (REQ_FINAL.includes(r.state)) continue;
      for (const b of r.blocked_by ?? []) {
        const ref = depRef(p, b);
        if (state.get(ref) === 'verified') continue;
        if (!out.has(ref)) out.set(ref, []);
        out.get(ref).push({ pkg: p.id, req: r.id });
      }
    }
  }
  return out;
}
/** The dependents of `r` in `pkg`, as refs: short (R2) inside the package when `brief`, else full. */
function heldBy(held, pkg, r, { brief = false } = {}) {
  return (held.get(`${pkg.id}/${r.id}`) ?? []).map((d) => (brief && d.pkg === pkg.id ? d.req : `${d.pkg}/${d.req}`));
}

/**
 * wl ready (WP-8/R7): what can start now. The open requirements of active packages whose
 * blocked_by items are all verified; an item that waits, is blocked, was started or is done is
 * not open. This session's first; another session's are labelled.
 */
export function readyText(L, session, { wl = 'wl' } = {}) {
  const state = new Map();
  for (const p of L.packages) for (const r of p.requirements) state.set(`${p.id}/${r.id}`, r.state);
  const ready = [];
  let held = 0;
  for (const p of L.packages) {
    if (p.state !== 'active') continue;
    for (const r of p.requirements) {
      if (r.state !== 'open') continue;
      if ((r.blocked_by ?? []).every((b) => state.get(depRef(p, b)) === 'verified')) ready.push({ p, r });
      else held++;
    }
  }
  const after = held ? `${held} open item${held === 1 ? ' waits' : 's wait'} on a prerequisite that is not verified (${wl} status shows what holds them up).` : '';
  if (!ready.length) return `Nothing is ready to start${after ? `: ${after}` : ' (no open requirement in an active package).'}`;
  ready.sort((a, b) => (b.p.owner.session === session) - (a.p.owner.session === session));
  const out = [`Ready to start (${ready.length}):`];
  for (const { p, r } of ready) {
    out.push(`  ${p.id}/${r.id} ${clip(r.text, 70)}${r.mandatory ? '' : ' (optional)'}${p.owner.session === session ? '' : ` (session ${short(p.owner.session)})`}`);
  }
  if (after) out.push(after);
  return out.join('\n');
}

function openCount(pkg) {
  return pkg.requirements.filter((r) => r.mandatory && !REQ_FINAL.includes(r.state)).length;
}

/** A consequential package's wait on its review (wl wait WP-n), in a few words ('' for none). */
function reviewWaitText(w) {
  if (!w) return '';
  return `; waiting on ${w.on === 'background' ? clip(w.job || w.question, 40) : `you ("${clip(w.question, 50)}")`} since ${stamp(w.at)}`;
}

/** How a consequential package's independent review stands against the code as it is, for wl status (WP-2/R10). */
function reviewStanding(p, st, wl) {
  const ok = coveringReview(p, st);
  if (ok) return `covers the code as it is (${clip(ok.by_ref ?? ok.by, 40)}, ${stamp(ok.at)}; sandbox: ${ok.sandbox ? clip(ok.sandbox, 20) : 'not recorded'})`;
  const rp = reviewProblem(p, st);
  const how = `${wl} render --review ${p.id} for a fresh reviewer, then ${wl} verify ${p.id} --how independent --by "<reviewer>" --what "<findings, resolved>" --snapshot <the tree the brief names>`;
  const waiting = reviewWaitText(p.review_wait);
  if (rp.state === 'none') return `none yet${waiting} → ${how}`;
  if (rp.state === 'no') return `it said No (${rp.who}): ${rp.short}; fix what it found${waiting} → ${how}`;
  return `stale (${rp.who}): ${rp.short}${waiting} → ${how}`;
}

/** The same, for wl status --json: {state: 'none' | 'current' | 'stale' | 'no' | 'unknown', changed, by, at, wait}. */
function reviewJson(p, st) {
  const w = p.review_wait;
  const wait = w ? { on: w.on, question: w.question, job: w.job, at: w.at } : null;
  if (!st) return { state: 'unknown', changed: [], by: null, at: null, wait };
  const ok = coveringReview(p, st);
  if (ok) return { state: 'current', changed: [], by: ok.by_ref ?? ok.by, at: ok.at, wait };
  const rp = reviewProblem(p, st);
  return { state: rp.state, changed: rp.changed, by: rp.review?.by_ref ?? null, at: rp.review?.at ?? null, wait };
}

const ESCAPES_SHOWN = 10;

/** One escape after its id: open with what closes it, proven with its red → green, or unproven with whose words. */
function escapeLine(e, wl, fixed = '') {
  const said = `"${clip(e.what, 100)}"`;
  if (!e.fix) return `open: ${said} → ${wl} escape ${e.id} --fix WP-n/Rn`;
  if (e.proven) return `${fixed}proven: ${said} → ${e.proof?.req ?? e.fix}: red → green (exit ${e.proof?.red?.exit ?? '?'} when its check was declared, exit ${e.proof?.green?.exit ?? '?'} on tree ${String(e.proof?.green?.tree ?? '?').slice(0, 12)})`;
  return `${fixed}unproven: ${said} → fix: "${clip(e.fix, 100)}" (${e.owner_ref ? `on the owner's words, ${e.owner_ref}` : 'recorded before wl asked for proof'})`;
}

// ---------- the catch-up groups (WP-5/R15) ----------
//
// The owner reads sessions on a phone and chose what comes first: "Needs me, done, running". So
// wl status and the session-start context lead with three short groups, in that order, for the
// whole project (another session's item carries its short id). An empty group is left out, and
// each shows GROUP_MAX items, then "and N more". The detailed listing follows them.
const GROUP_MAX = 5;

/** When the owner last wrote, in ms (0: no owner message recorded): the measure of "since you last looked". */
function lastOwnerMessage(L) {
  const asked = L.asks.filter((a) => OWNER_SOURCES.has(a.source)).map((a) => Date.parse(a.at) || 0);
  const prompted = Object.values(L.gate ?? {}).map((g) => Date.parse(g?.last_prompt_at) || 0);
  return Math.max(0, ...asked, ...prompted);
}

/**
 * When a verified requirement became verified, in ms (WP-5/R31): a re-run of its proof refreshes
 * verified_at, and is no news to the owner. wl records the time (verified_since, lib/model.js
 * recordVerified). A ledger written before it did has none, so it is read from what the ledger
 * does hold: the first passing evidence for the contract as it is, after the last time the
 * requirement stopped being verified (its declared check failed, or the package log says it
 * was reopened).
 */
function becameVerified(p, r) {
  if (r.verified_since) return Date.parse(r.verified_since) || 0;
  const t = (x) => Date.parse(x) || 0;
  const v = r.contract_v ?? 1;
  const reopened = new RegExp(`^${r.id} (doing \\(reopened, was verified\\)|reopened:|verification failed)`);
  const lost = Math.max(0,
    ...(r.evidence ?? []).filter((e) => e.how === 'tested' && !e.extra && !e.satisfied).map((e) => t(e.at)),
    ...(p.log ?? []).filter((l) => reopened.test(String(l.event ?? ''))).map((l) => t(l.at)));
  const first = (r.evidence ?? []).find((e) => e.satisfied && (e.contract_v ?? 1) === v && t(e.at) >= lost);
  return first ? t(first.at) : t(r.verified_at);
}

/**
 * Whether the owner has written since a wait on them began (WP-13/R9), by the gate's rule (lib/gate.js
 * waitEnded, heldSince): a message in one of `sessions`, at or after the wait's time. The stored state
 * stays `waiting` until the agent resumes the item, so it alone can't say the question is still open.
 * A wait that only ran out its 30 minutes is not answered: it stays the owner's.
 */
function answeredSince(L, wait, sessions) {
  const at = Date.parse(wait?.at);
  if (!Number.isFinite(at) || wait.on === 'background') return false;
  return sessions.some((s) => at <= Date.parse(L.gate?.[s]?.last_prompt_at));
}
/** The sessions that have held `pkg` since `wait` began: its owner, and whoever wrote its log since then. */
function holdersSince(pkg, wait) {
  const at = Date.parse(wait?.at);
  return [...new Set([pkg.owner?.session, ...(pkg.log ?? []).filter((e) => e.by && Date.parse(e.at) >= at).map((e) => e.by)])].filter(Boolean);
}
const ENDED = 'wait ended (you wrote since)';
/**
 * For a wait that ran out its 30 minutes (lib/gate.js waitEnded, 'wait expired'): the gate no longer
 * holds on it, and the line says so. One on the owner, with no word from them, is still theirs: it
 * stays under "Needs you", and the agent is to ask again (WP-13/R15). A background one stays under
 * "Running": its job may still run, and the agent is to look at it again (WP-13/R16). '' while the
 * wait holds.
 */
const expiredMark = (wait, now) => (now - Date.parse(wait?.at) >= WAIT_MS ? (wait.on === 'background' ? ' (expired, re-check)' : ' (expired, re-ask)') : '');

/**
 * The three groups as blocks of lines: [heading, …items]. "Done" is measured since the owner's
 * last message (no "last looked" is stored), and its heading says so; with no owner message
 * recorded there is no "since", and the group is left out.
 */
export function catchUp(L, session, now = Date.now()) {
  const who = (sid) => (sid && sid !== session ? ` (session ${short(sid)})` : '');
  const needs = [];
  const running = [];
  const done = [];
  const blocked = [];
  const since = lastOwnerMessage(L);
  const after = (at) => since > 0 && (Date.parse(at) || 0) > since;
  for (const p of L.packages) {
    const w = who(p.owner?.session);
    if (p.closed?.at && !PKG_OPEN.includes(p.state)) {
      if (after(p.closed.at)) done.push(`${p.id} closed: "${clip(p.title, 50)}" (${p.requirements.filter((r) => r.state === 'verified').length} verified)${w}`);
      continue;
    }
    const open = PKG_OPEN.includes(p.state);
    const live = p.state === 'active' || p.state === 'handoff'; // nothing runs in a queued or paused package
    if (open && p.review_wait) {
      if (p.review_wait.on === 'background') running.push(`${p.id} review, waiting on ${clip(p.review_wait.job || p.review_wait.question || 'background work', 40)}${expiredMark(p.review_wait, now)}${w}`);
      else if (answeredSince(L, p.review_wait, holdersSince(p, p.review_wait))) { if (live) running.push(`${p.id} review, ${ENDED}, to resume${w}`); }
      else needs.push(`${p.id} review waiting on you${expiredMark(p.review_wait, now)}: "${clip(p.review_wait.question, 60)}"${w}`);
    }
    for (const r of p.requirements) {
      const ref = `${p.id}/${r.id}`;
      // done since then: it became verified since then (a re-run of an old proof doesn't count)
      if (r.state === 'verified' && since > 0 && becameVerified(p, r) > since) {
        const ev = satisfiedEvidence(r);
        done.push(`${ref} verified: ${clip(r.text, 50)}${ev ? ` · ${clip(evidenceLabel(ev), 30)}` : ''}${w}`);
      }
      if (!open) continue;
      if (r.state === 'waiting' && r.wait?.on === 'background') {
        if (live) running.push(`${ref} waiting on ${clip(r.wait.job || r.wait.question || 'background work', 40)}${expiredMark(r.wait, now)}: ${clip(r.text, 40)}${w}`);
      } else if (r.state === 'waiting' && answeredSince(L, r.wait, holdersSince(p, r.wait))) {
        // the owner has answered: the item is the agent's to resume, not a question still open
        if (live) running.push(`${ref} ${ENDED}, to resume: ${clip(r.text, 40)}${w}`);
      } else if (r.state === 'waiting') needs.push(`${ref} waiting on you${expiredMark(r.wait, now)}: "${clip(r.wait?.question || r.text, 60)}"${w}`);
      // a block whose reason or brief names the owner: an owner question becomes one once its wait has run out
      else if (r.state === 'blocked' && /owner/i.test(`${r.reason ?? ''} ${r.block?.needs ?? ''}`)) blocked.push(`${ref} blocked: ${clip(r.reason, 70)}${r.block ? `; needs: ${clip(r.block.needs, 60)}; tried: ${clip(r.block.tried, 40)}` : ''}${w}`);
      else if (r.state === 'doing' && live) running.push(`${ref} doing: ${clip(r.text, 60)}${w}`);
    }
  }
  const open = L.asks.filter((a) => ASK_OPEN.includes(a.status));
  for (const a of open.filter((x) => x.status === 'waiting')) {
    if (answeredSince(L, a.wait, [a.session])) running.push(`${a.id} ${ENDED}, to sort: "${clip(a.text, 50)}"${who(a.session)}`);
    else needs.push(`${a.id} waiting on you${expiredMark(a.wait, now)}: "${clip(a.wait?.question || a.text, 60)}"${who(a.session)}`);
  }
  needs.push(...blocked);
  for (const a of open.filter((x) => x.status === 'approval')) needs.push(`${a.id} your approval, not recorded yet: "${clip(a.text, 50)}"${who(a.session)}`);
  for (const a of open.filter((x) => x.status === 'unsorted')) needs.push(`${a.id} not sorted yet: "${clip(a.text, 60)}"${who(a.session)}`);
  const block = (heading, items) => (items.length ? [[`${heading}:`, ...items.slice(0, GROUP_MAX).map((i) => `  ${i}`), ...(items.length > GROUP_MAX ? [`  and ${items.length - GROUP_MAX} more`] : [])]] : []);
  return [
    ...block(`Needs you (${needs.length})`, needs),
    ...block(`Done since you last looked (since your last message, ${stamp(iso(since))}; ${done.length})`, done),
    ...block(`Running (${running.length})`, running),
  ];
}

/**
 * wl status: what is open, for this session and the others. `states` (lib/evidence.js
 * consequentialStates) says why each open package is consequential and how its review stands.
 * `rules` (lib/hooks.js rulesNotLoaded): the owner's rules, when this session has no record that they loaded.
 * `evals` (lib/evidence.js evalsStale): the rules, hook wiring or skill files changed after the last recorded eval run.
 */
export function statusText(L, session, { all = false, stale = [], now = Date.now(), wl = 'wl', ledgerPath = '', asks = false, tamper = '', states = null, rules = null, evals = null, hooks = null } = {}) {
  const out = [];
  // what the owner reads first on a phone: needs you, done, running (WP-5/R15)
  for (const g of catchUp(L, session, now)) out.push(...g, '');
  out.push(`Ledger: ${ledgerPath || '(this project)'} (rev ${L.rev})`);
  if (tamper) out.push(`!! ${tamper.replace(/\bwl audit\b/, `${wl} audit`)}`);
  out.push(`This session: ${short(session)}`);
  if (rules?.files?.length) {
    out.push(`Rules: no record that ${rules.files.slice(0, 3).map((f) => tailOf(f, 90)).join(' or ')} loaded in this session (wl's InstructionsLoaded hook logs each instruction file Claude Code loads).`);
  }
  // the rules, the hook wiring or the skill changed after the last recorded eval run (WP-5/R8)
  if (evals?.files?.length) {
    const shown = evals.files.slice(0, EVAL_FILES_SHOWN).map((f) => tailOf(f, 90)).join(', ');
    const more = evals.files.length > EVAL_FILES_SHOWN ? `, and ${evals.files.length - EVAL_FILES_SHOWN} more` : '';
    out.push(`Evals: re-run them: ${shown}${more} changed after the last recorded eval run (${tailOf(evals.eval, 90)}, commit ${String(evals.commit).slice(0, 12)}). Run ${EVAL_SCRIPTS.join(' and ')}, and record the result in docs/evals/.`);
  }
  if (hooks) {
    // a settings change in this session left wl's hooks removed or switched off (lib/hooks.js hooksChanged; said once)
    const what = hooks.off ? 'switched every hook off (disableAllHooks)'
      : hooks.all ? 'left wl\'s hooks removed from the session\'s settings'
        : `left wl's ${hooks.missing.join(', ')} hook${hooks.missing.length === 1 ? '' : 's'} out of the session's settings`;
    out.push(`Hooks: a settings change in this session (${tailOf(hooks.file, 90)}, ${hooks.at}) ${what}. Tell the owner (said once).`);
  }
  const mineAsks = L.asks.filter((a) => a.session === session && ASK_OPEN.includes(a.status));
  const before = new Set(predecessorsOf(L, session));
  const lateAsks = L.asks.filter((a) => before.has(a.session) && ASK_OPEN.includes(a.status));
  const otherAsks = L.asks.filter((a) => a.session !== session && !before.has(a.session) && ASK_OPEN.includes(a.status));
  if (lateAsks.length) {
    out.push('', 'Late asks in the session this one replaced (they move to this session at its next hook):');
    for (const a of lateAsks) out.push(`  ${a.id} ${a.status.padEnd(9)} "${clip(a.text, 70)}" (session ${short(a.session)}, ${ago(Date.parse(a.at), now)})${askMark(a)}`);
  }
  if (mineAsks.length) {
    out.push('', 'Open asks (this session):');
    for (const a of mineAsks) out.push(`  ${a.id} ${a.status.padEnd(9)} "${clip(a.text, 70)}" (${ago(Date.parse(a.at), now)})${askMark(a)}${a.wait ? ` — asked: ${clip(a.wait.question, 50)}` : ''}`);
  }
  if (otherAsks.length) {
    out.push('', 'Open asks (other sessions):');
    for (const a of otherAsks) out.push(`  ${a.id} ${a.status.padEnd(9)} "${clip(a.text, 60)}" (session ${short(a.session)}, ${ago(Date.parse(a.at), now)})${askMark(a)}`);
  }
  const pkgs = L.packages.filter((p) => all || PKG_OPEN.includes(p.state));
  const mine = pkgs.filter((p) => p.owner.session === session);
  const others = pkgs.filter((p) => p.owner.session !== session);
  const held = holdsUp(L); // what each item holds up, through blocked_by (WP-8/R7)
  const pkgBlock = (p, whose) => {
    // why it is consequential: the agent's flag, the gate's own files it changes, a base wl can't read (WP-2/R10)
    const st = states?.get(p.id) ?? null;
    const cons = st ? st.consequential : !!p.consequential;
    out.push('', `${p.id} "${clip(p.title, 60)}" — ${p.state}, ${whose}${cons ? `, consequential${st ? `: ${consequentialWhy(p, st)}` : ''}` : ''}${p.state === 'queued' ? ` (why: ${clip(p.why_queued, 60)})` : ''}`);
    for (const r of p.requirements) {
      const label = `${r.state}${r.mandatory ? '' : ' (optional)'}`;
      const terms = checkTerms(r); // --min-tests, --expect (WP-2/R16)
      const up = heldBy(held, p, r, { brief: true });
      out.push(`  ${r.id} ${label.padEnd(20)} ${clip(r.text, 70)}${reqSuffix(r)}${terms ? ` · the check needs ${mask(terms)}` : ''}${up.length ? ` · holds up ${up.join(', ')}` : ''}`);
    }
    if (!p.requirements.length) out.push(`  (no requirements yet: ${wl} req ${p.id} "<text>")`);
    if (cons && st) out.push(`  independent review: ${reviewStanding(p, st, wl)}`);
    if (p.state === 'handoff' && p.handoff) out.push(`  hand-off: next "${clip(p.handoff.next, 60)}"; ${p.handoff.branch ?? ''} ${String(p.handoff.head ?? '').slice(0, 8)} → ${wl} claim ${p.id}`);
  };
  for (const p of mine) pkgBlock(p, `this session (gen ${p.owner.gen})`);
  if (others.length) {
    out.push('', 'Other sessions:');
    for (const p of others) {
      const si = sessionInfo(L, p.owner.session, now);
      const proc = si.alive === false ? 'process ended' : si.alive ? 'process running' : 'process unknown';
      pkgBlock(p, `session ${short(p.owner.session)} (last seen ${si.seen}, ${proc}${PKG_OPEN.includes(p.state) ? ` → ${wl} claim ${p.id}` : ''})`);
    }
  }
  const acks = recentAcks(L, now);
  if (acks.length) {
    out.push('', 'Acknowledged without a package in the last 24 h (check nothing was parked here):');
    for (const a of acks) out.push(`  ${a.id} "${clip(a.text, 60)}" — ${clip(a.note, 70)} (session ${short(a.session)})`);
  }
  if (!mine.length && !others.length && !mineAsks.length && !otherAsks.length && !lateAsks.length && !acks.length) out.push('', 'Nothing open.');
  // every approval the owner has not been shown yet, and the last few that were
  const approvals = unshownAndRecent(L.approvals ?? [], APPROVALS_SHOWN);
  if (approvals.length) {
    const waiting = approvals.filter((a) => !a.shown).length;
    out.push('', `Done on the owner's words (shown, not proven: if one is not what the owner meant, they should say so${waiting ? `; ${waiting} not shown to the owner yet` : ''}):`);
    for (const a of approvals) out.push(`  ${String(a.at).slice(0, 16).replace('T', ' ')} ${approvalText(a)} (session ${short(a.session)})${a.shown ? '' : ' [not shown yet]'}`);
  }
  // what the owner caught that the ledger missed: the open ones, and those closed without proof (WP-5/R12)
  const loose = (L.escapes ?? []).filter((e) => !e.fix || !e.proven);
  if (loose.length) {
    const open = loose.filter((e) => !e.fix).length;
    out.push('', `Escapes (what the owner caught that the ledger missed): ${open} open, ${loose.length - open} unproven`);
    const fixedShown = loose.filter((e) => e.fix).slice(-ESCAPES_SHOWN);
    for (const e of loose) if (!e.fix || fixedShown.includes(e)) out.push(`  ${e.id} ${escapeLine(e, wl)}`);
  }
  const pending = Object.entries(L.sweep ?? {}).filter(([, c]) => c.pending);
  if (pending.length) {
    out.push('', 'Transcripts not read to their end (an owner message may be unread; the Stop holds until they are):');
    for (const [f, c] of pending) out.push(`  ${tailOf(f, 90)}: ${c.pending.unchecked ? 'not checked in time, ' : ''}${c.pending.left} bytes left (${c.pending.at}) → ${wl} sweep`);
  }
  // lines wl could not read: open ones hold the Stop; cleared ones say why they were let go
  const bad = Object.entries(L.sweep ?? {}).filter(([, c]) => c.unreadable?.some((u) => !u.resolved));
  if (bad.length) {
    out.push('', 'Transcript lines that could not be read (an owner message may be missing; the Stop holds until each is read again or cleared):');
    for (const [f, c] of bad) {
      const lines = c.unreadable.filter((u) => !u.resolved).map((u) => `byte ${u.offset} (${u.bytes} bytes) "${clip(u.excerpt, 50)}"${u.cleared ? ` [cleared: ${clip(u.cleared.why, 60)}]` : ` → ${wl} sweep --clear ${u.offset} --why "<what it was>"`}`);
      out.push(`  ${tailOf(f, 90)}: ${lines.join('; ')}`);
    }
  }
  const sharing = (id, x) => Object.entries(L.sessions).some(([j, y]) => j !== id && y.transcript === x.transcript);
  const notes = [];
  for (const [id, x] of Object.entries(L.sessions)) {
    if (x.transcript && sharing(id, x)) notes.push(`session ${short(id)} shares its transcript with another session; each takes only the events that name it`);
    if (x.transcript_rejected) notes.push(`session ${short(id)}: transcript not accepted (${clip(x.transcript_rejected, 80)}); its messages can't authorise anything`);
    if (x.transcript_other) notes.push(`session ${short(id)}: hook input named another transcript (${clip(x.transcript_other, 80)}); ignored`);
    if (x.transcript_root === 'home-env' || x.transcript_root === 'config-dir') notes.push(`session ${short(id)}: transcript under ${x.transcript_root === 'config-dir' ? 'CLAUDE_CONFIG_DIR' : 'HOME'}, not the real ~/.claude/projects`);
    for (const r of unshownAndRecent(x.transcript_repins ?? [], 3)) notes.push(`session ${short(id)}: transcript re-pinned to ${tailOf(r.to, 70)} (was ${tailOf(r.from ?? 'none', 50)}) at ${r.at} by wl sweep --repin, because ${clip(r.why, 80)}`);
    for (const m of unshownAndRecent(x.manual_hooks ?? [], 3)) notes.push(`session ${short(id)} ran wl hook ${m.event} itself at ${m.at} (${clip(m.command, 80)}); hook input it piped in is not the owner's`);
    // "about": the same bytes replayed under a new inode can count a dropped call twice (its id is no longer kept)
    if (x.tool_calls_unchecked) notes.push(`session ${short(id)}: ${x.tool_calls_unchecked} tool calls in one line that mention wl hook weren't checked (time ran out, or the line can't be parsed); whether any ran a hook by hand isn't known`);
    if (x.manual_hooks_dropped) notes.push(`session ${short(id)} ran wl hook itself about ${x.manual_hooks_dropped} more times, counted, not each kept`);
  }
  if (notes.length) {
    out.push('', "Transcripts to check (they decide which messages are confirmed as the owner's):");
    for (const n of notes) out.push(`  ${n}`);
  }
  if (stale.length) {
    out.push('', 'Stale evidence (the code changed since the check ran here, or another check runner made the pass):');
    for (const s of stale) out.push(`  ${s.ref}: ${s.label} → ${wl} verify ${s.ref} --run`);
  }
  if (asks) {
    out.push('', 'Recent owner messages:');
    for (const a of L.asks.slice(-20)) out.push(`  ${a.id} ${a.source.padEnd(7)} ${askStatus(L, a).padEnd(24)} "${clip(a.text, 90)}"${askMark(a)}`);
  }
  return out.join('\n');
}

export function statusJson(L, session, { all = false, stale = [], ledgerPath = '', states = null, evals = null } = {}) {
  const held = holdsUp(L);
  return {
    ledger: ledgerPath, rev: L.rev, session,
    asks: L.asks.filter((a) => ASK_OPEN.includes(a.status)).map((a) => ({ id: a.id, session: a.session, status: a.status, source: a.source, at: a.at, text: a.text, wait: a.wait ?? null, attribution: a.attribution ?? null })),
    packages: L.packages.filter((p) => all || PKG_OPEN.includes(p.state)).map((p) => {
      // consequential: the agent's flag, the gate's own files it changes (paths), or why wl can't tell (unknown); WP-2/R10
      const st = states?.get(p.id) ?? null;
      const cons = st ? st.consequential : !!p.consequential;
      return {
        id: p.id, title: p.title, state: p.state, owner: p.owner, mine: p.owner.session === session, consequential: cons,
        consequential_why: { flag: !!p.consequential, paths: st?.paths ?? [], unknown: st?.unknown ?? null },
        review: cons ? reviewJson(p, st) : null,
        requirements: p.requirements.map((r) => ({ id: r.id, text: r.text, mandatory: r.mandatory, state: r.state, check: r.check, min_tests: r.min_tests ?? null, expect: r.expect ?? null, not: r.not ?? null, keep: r.keep ?? null, blocked_by: r.blocked_by, holds_up: heldBy(held, p, r), wait: r.wait, reason: r.reason, block: r.state === 'blocked' ? r.block ?? null : null, evidence: r.evidence.length, verified_by: satisfiedEvidence(r)?.how ?? null })),
      };
    }),
    stale,
    // the rules, hook wiring or skill files changed after the last recorded eval run (WP-5/R8), or null
    evals_stale: evals?.files?.length ? { eval: evals.eval, commit: evals.commit, files: evals.files, rerun: EVAL_SCRIPTS } : null,
    // what was done on the owner's words, oldest first: shown to the owner, not proven
    approvals: (L.approvals ?? []).map(({ at, session: s, op, target, ask, quote, shown }) => ({ at, session: s, op, target, ask, quote, shown: shown ?? null })),
    // what the owner caught that the ledger missed (wl escape), oldest first: open until its fix is recorded
    // proven: its fix is a requirement whose check was red before it and verified after (WP-5/R12); unproven: words, on the owner's
    escapes: (L.escapes ?? []).map((e) => ({
      id: e.id, at: e.at, session: e.session, what: e.what, fix: e.fix || null, fixed_at: e.fixed_at ?? null, open: !e.fix,
      proven: e.fix ? !!e.proven : null, req: e.proof?.req ?? null, proof: e.proof ?? null,
      owner: e.owner_ref ? { ask: e.owner_ref, quote: e.owner_quote } : null,
    })),
  };
}

/** The SessionStart context: open work, at most 3,000 characters. Empty when nothing is open. */
export function sessionContext(L, session, { moved = [], source = 'startup', stale = [], now = Date.now(), wl = 'wl' } = {}) {
  const live = L.packages.filter((p) => PKG_OPEN.includes(p.state));
  const asks = L.asks.filter((a) => ASK_OPEN.includes(a.status));
  const acks = recentAcks(L, now);
  if (!live.length && !asks.length && !acks.length) return '';
  const sections = [];
  sections.push(`Work ledger (wl): open work in this project. Details: ${wl} status`);
  if (moved.length) sections.push(`Taken over from the previous session in this process (${source}): ${moved.join(', ')}.`);
  // the same three groups wl status leads with (WP-5/R15); the listing follows
  for (const g of catchUp(L, session, now)) sections.push(g.join('\n'));
  const mine = live.filter((p) => p.owner.session === session && p.state !== 'queued');
  const myAsks = asks.filter((a) => a.session === session);
  if (mine.length || myAsks.length) {
    const lines = [`This session (${short(session)}):`];
    for (const p of mine) {
      const reqs = p.requirements.filter((r) => !REQ_FINAL.includes(r.state));
      const shown = reqs.slice(0, 6).map((r) => `${r.id} ${r.state}${r.mandatory ? '' : ' (optional)'} "${clip(r.state === 'waiting' ? r.wait?.question || r.text : r.text, 50)}"`);
      lines.push(`- ${p.id} "${clip(p.title, 50)}" (${p.state}): ${shown.join('; ') || 'all requirements done; close it: ' + wl + ' close ' + p.id}${reqs.length > 6 ? `; …${reqs.length - 6} more` : ''}`);
    }
    if (myAsks.length) lines.push(`- Open asks: ${myAsks.slice(0, 6).map((a) => `${a.id} ${a.status} "${clip(a.text, 50)}"${askMark(a)}`).join('; ')}${myAsks.length > 6 ? `; …${myAsks.length - 6} more` : ''}`);
    sections.push(lines.join('\n'));
  }
  const others = live.filter((p) => p.owner.session !== session && p.state !== 'handoff' && p.state !== 'queued');
  if (others.length) {
    const lines = ['Other sessions:'];
    for (const p of others.slice(0, 6)) {
      const si = sessionInfo(L, p.owner.session, now);
      const proc = si.alive === false ? ', process ended' : si.alive ? ', process running' : '';
      lines.push(`- ${p.id} "${clip(p.title, 50)}" (${p.state}, ${openCount(p)} open): session ${short(p.owner.session)}, last seen ${si.seen}${proc} → ${wl} claim ${p.id}${si.alive === false ? '' : ' --owner "<their words>"'}`);
    }
    sections.push(lines.join('\n'));
  }
  const otherAsks = asks.filter((a) => a.session !== session);
  if (otherAsks.length) sections.push(`Open asks in other sessions: ${otherAsks.slice(0, 5).map((a) => `${a.id} "${clip(a.text, 40)}" (${short(a.session)})${askMark(a)}`).join('; ')}`);
  if (acks.length) sections.push(`Acknowledged without a package in the last 24 h (if any of it is still wanted, record it: ${wl} new "<title>" --from A-n): ${acks.slice(0, 5).map((a) => `${a.id} "${clip(a.text, 40)}" (${clip(a.note, 60)})`).join('; ')}`);
  const handoffs = live.filter((p) => p.state === 'handoff' && p.owner.session !== session);
  if (handoffs.length) {
    const lines = ['Hand-offs waiting for a claim:'];
    for (const p of handoffs) {
      const h = p.handoff ?? {};
      lines.push(`- ${p.id} "${clip(p.title, 50)}" from ${short(p.owner.session)}: next "${clip(h.next, 80)}"; ${h.branch || 'branch ?'}${h.head ? ` ${h.head.slice(0, 8)}` : ''}${h.worktree ? ` in ${h.worktree}` : ''}; open: ${(h.open ?? []).join(', ') || 'none'} → ${wl} claim ${p.id}`);
    }
    sections.push(lines.join('\n'));
  }
  const queued = live.filter((p) => p.state === 'queued');
  if (queued.length) sections.push(`Queued: ${queued.map((p) => `${p.id} "${clip(p.title, 40)}" (why: ${clip(p.why_queued, 40)})`).join('; ')}`);
  if (stale.length) sections.push(`Stale evidence: ${stale.map((s) => s.ref).join(', ')} (the code changed since the check ran, or another check runner made the pass; re-run ${wl} verify <ref> --run before closing)`);
  sections.push(`How: sort every ask (${wl} sort A-n --into WP-n[/Rn] | --ack "<why>"), finish and verify each requirement (${wl} verify Rn --run), and record a wait (${wl} wait) or a blocker (${wl} block) instead of stopping with open work. The Stop hook checks this.`);
  let text = sections.join('\n');
  if (text.length > CONTEXT_MAX) {
    const tail = `\n…(more: ${wl} status)`;
    text = text.slice(0, CONTEXT_MAX - tail.length) + tail;
  }
  return text;
}

/** wl render --md: every package with its reconciliation table (`states`: why each open one is consequential). */
export function renderMd(L, { current = null, now = Date.now(), states = null } = {}) {
  const out = ['# Work ledger', '', `Project: ${L.project || '(unknown)'}. Generated ${new Date(now).toISOString()}, rev ${L.rev}.`];
  const asks = L.asks.filter((a) => ASK_OPEN.includes(a.status));
  if (asks.length) {
    out.push('', '## Open asks', '');
    for (const a of asks) out.push(`- ${a.id} (${a.status}, session ${short(a.session)}): ${clip(a.text, 120)}${askMark(a)}`);
  }
  for (const p of L.packages) {
    out.push('', `## ${p.id} "${clip(p.title, 80)}" (${p.state})`, '');
    out.push(`Owner: session ${short(p.owner.session)} (gen ${p.owner.gen}).${p.state === 'queued' ? ` Queued: ${p.why_queued}.` : ''}`);
    out.push('', reconciliation(p, current, { consequential: states?.get(p.id) ?? null }));
  }
  return out.join('\n') + '\n';
}

// ---------- wl render --review WP-n: the brief for a fresh reviewer ----------
//
// A reviewer judges well whether a change does what the owner asked only from the owner's exact
// words and the acceptance criteria, not from the builder's account of its work (spec audit gap
// 6; the research passes of Nov 2026). So the brief holds the package's asks word for word
// (masked, as every view is), each requirement with its contract, state and evidence (and what a
// pass proves: WP-2/R5), and the commit range. It leaves out what the builder wrote about its own
// work: inspected and observed notes, the package log, the hand-off's next step, earlier review
// verdicts. The agent's words appear only where an ask answered them (below), marked as its words.

// ---------- what an ask answered: the agent's last message before it ----------
//
// An approval ("Yes, start now") means nothing without the proposal it answered (WP-2/R5). So for
// an ask the owner typed or queued, the brief shows the agent's last message before it, read from
// the transcript of the session that captured it: the ask's `uuid` names its event there, which
// must be an owner message holding the ask's own words (its text's hash), in a transcript wl
// reads (pinned, under a known root: readerFor). From that event back, the last assistant event of
// the session (no subagent's) with text is the agent's message, with the text of the same message
// just before it. Reading back stops at an owner message (the agent said nothing between, so
// nothing is shown), at a line that looks like an owner message but can't be read, at a line
// over LINE_MAX bytes, and after BACK_MAX bytes. The text is masked whole, then cut to its last
// AGENT_SHOWN characters (what came right before the owner spoke), and fenced, marked as the
// agent's words. Nothing is shown, rather than a guess, where any of this fails: an ask with no
// transcript event (a hook capture the transcript has not confirmed yet, a wl add row, an
// import), an answer (its question is in its own words), an ask taken over from another session
// (the ask then names the new session, whose transcript does not hold it), a flagged ask, a
// transcript that can't be read, or an event that is not the ask's words.

const AGENT_SHOWN = 1500;
const AGENT_MAX = 1024 * 1024; // characters: a longer message is not masked here, so it is not shown
const BACK_MAX = 32 * 1024 * 1024; // bytes read back from the ask's event
const SCAN_BLOCK = 1024 * 1024;
const LINE_MAX = 4 * 1024 * 1024; // bytes: the longest transcript line read whole

/** The offsets in the file of each of `needles` (Buffers), read in blocks: Map(index → [offset]). */
function findAll(fd, size, needles) {
  const over = Math.max(0, ...needles.map((b) => b.length - 1));
  const buf = Buffer.alloc(SCAN_BLOCK + over);
  const hits = new Map();
  for (let pos = 0; pos < size; pos += SCAN_BLOCK) {
    const view = buf.subarray(0, fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos));
    needles.forEach((b, k) => {
      // a hit that starts past the block is found again in the next one
      for (let i = view.indexOf(b); i !== -1 && i < SCAN_BLOCK; i = view.indexOf(b, i + 1)) {
        if (!hits.has(k)) hits.set(k, []);
        hits.get(k).push(pos + i);
      }
    });
  }
  return hits;
}

/** The line of the file that holds byte `at`: {start, text}; null when it is longer than LINE_MAX. Read 64 KB each way first: lines are short. */
function lineAt(fd, size, at) {
  let start = null;
  for (const len of [64 * 1024, LINE_MAX]) {
    const from = Math.max(0, at - len);
    const head = Buffer.alloc(at - from);
    fs.readSync(fd, head, 0, head.length, from);
    const nl = head.lastIndexOf(0x0a);
    if (nl !== -1 || from === 0) { start = nl === -1 ? from : from + nl + 1; break; }
  }
  if (start === null) return null;
  for (const want of [64 * 1024, LINE_MAX]) {
    const len = Math.min(size - start, want);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const end = buf.indexOf(0x0a);
    if (end !== -1 || start + len >= size) return { start, text: buf.subarray(0, end === -1 ? len : end).toString('utf8') };
  }
  return null;
}

/** The file's lines before byte `end` (a line start), last first, as Buffers; none further back than `limit` bytes or past a line longer than LINE_MAX. */
function* linesBack(fd, end, limit) {
  const floor = Math.max(0, end - limit);
  let pos = end;
  let carry = Buffer.alloc(0); // the end of a line whose start lies further back
  while (pos > floor) {
    const from = Math.max(floor, pos - SCAN_BLOCK);
    const buf = Buffer.alloc(pos - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    pos = from;
    let right = buf.length;
    for (let nl = buf.lastIndexOf(0x0a, right - 1); nl !== -1; nl = right > 0 ? buf.lastIndexOf(0x0a, right - 1) : -1) {
      const line = carry.length ? Buffer.concat([buf.subarray(nl + 1, right), carry]) : buf.subarray(nl + 1, right);
      carry = Buffer.alloc(0);
      if (line.length) yield line;
      right = nl;
    }
    carry = carry.length ? Buffer.concat([buf.subarray(0, right), carry]) : buf.subarray(0, right);
    if (carry.length > LINE_MAX) return;
  }
  if (floor === 0 && carry.length) yield carry;
}

/**
 * An assistant event Claude Code wrote itself, not the model: the model "<synthetic>" (as in the
 * "No response requested." it records after a restart) or an API error it recorded. Neither is the
 * agent's message (WP-2/R20, the second round of the WP-2 review).
 */
const notTheModel = (e) => e?.message?.model === '<synthetic>' || e?.isApiErrorMessage === true;

/** The text blocks of an assistant event, joined ('' for none). */
function agentText(e) {
  const c = e?.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/** The agent's last message before byte `start` (an owner event's line) in `reader`'s transcript, or null (see above). */
function agentTextBefore(fd, start, reader) {
  let mid; // the message id of the agent's last text (undefined: none found yet)
  const parts = [];
  for (const buf of linesBack(fd, start, BACK_MAX)) {
    const maybeAgent = buf.includes('"type":"assistant"');
    const maybeOwner = !maybeAgent && (buf.includes('"type":"user"') || buf.includes('"queued_command"'));
    if (!maybeAgent && !maybeOwner) {
      if (mid !== undefined) break;
      continue;
    }
    let e;
    try { e = JSON.parse(buf.toString('utf8')); } catch {
      if (mid !== undefined) break;
      if (maybeOwner) return null; // it may be an owner message: what came before it would be a guess
      continue;
    }
    if (!reader.belongs(e)) continue; // another session's event in a shared transcript
    if (e.type === 'assistant' && !e.isSidechain) {
      if (notTheModel(e)) continue; // Claude Code's own entry: the agent's message is further back
      const text = agentText(e);
      const id = e.message?.id ?? null;
      if (mid === undefined) {
        if (!text.trim()) continue; // a tool call or thinking: the text is further back
        mid = id;
        parts.unshift(text);
        if (id === null) break; // no message id: this event alone
      } else if (id === mid) {
        if (text.trim()) parts.unshift(text);
      } else break;
      continue;
    }
    if (mid !== undefined) break;
    if (ownerMessage(e)) return null; // the owner spoke before it, and the agent said nothing between
  }
  return parts.length ? parts.join('\n') : null;
}

/** A message as the brief shows it: masked whole, then cut to its last AGENT_SHOWN characters; null when it can't be masked here. */
function agentShown(text) {
  if (text.length > AGENT_MAX) return null;
  let t;
  try {
    t = mask(text, Infinity).replace(/\r\n?/g, '\n').trim();
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
  if (!t) return null;
  return t.length > AGENT_SHOWN ? { text: `…${t.slice(-AGENT_SHOWN)}`, clipped: true } : { text: t, clipped: false };
}

/** For each of `asks` whose event `reader`'s transcript holds: Map(ask id → {text, clipped}), the agent's message before it. */
function agentBeforeIn(reader, asks) {
  const found = new Map();
  let fd;
  try { fd = fs.openSync(reader.file, 'r'); } catch { return found; }
  try {
    const size = fs.fstatSync(fd).size;
    const hits = findAll(fd, size, asks.map((a) => Buffer.from(`"uuid":${JSON.stringify(a.uuid)}`)));
    asks.forEach((a, k) => {
      let start = null;
      for (const at of hits.get(k) ?? []) {
        const line = lineAt(fd, size, at);
        if (!line) continue;
        let e;
        try { e = JSON.parse(line.text); } catch { continue; }
        const m = e?.uuid === a.uuid && reader.belongs(e) ? ownerMessage(e) : null;
        if (m && shaOf(m.text) === a.sha) { start = line.start; break; }
      }
      if (start === null) return;
      const text = agentTextBefore(fd, start, reader);
      const shown = text ? agentShown(text) : null;
      if (shown) found.set(a.id, shown);
    });
  } finally {
    fs.closeSync(fd);
  }
  return found;
}

/** The agent's last message before each of `asks` that the transcripts show reliably: Map(ask id → {text, clipped}). */
export function agentMessages(L, asks) {
  const out = new Map();
  const bySession = new Map();
  for (const a of asks) {
    if (!a.uuid || !['prompt', 'queued'].includes(a.source) || a.flag || !a.sha) continue;
    for (const sid of new Set([a.session, a.moved_from, a.adopted_from].filter(Boolean))) {
      if (!bySession.has(sid)) bySession.set(sid, []);
      bySession.get(sid).push(a);
    }
  }
  for (const [sid, list] of bySession) {
    const todo = list.filter((a) => !out.has(a.id));
    const reader = todo.length ? readerFor(L, sid) : null;
    if (!reader) continue;
    for (const [id, shown] of agentBeforeIn(reader, todo)) out.set(id, shown);
  }
  return out;
}

const COMMIT = /^[0-9a-f]{40,64}$/;
const stamp = (s) => `${String(s).slice(0, 16).replace('T', ' ')} UTC`;
const sha12 = (s) => String(s ?? '').slice(0, 12);
/** Inline code that holds backticks too. */
function code(s) {
  const t = String(s ?? '');
  const n = Math.max(0, ...[...t.matchAll(/`+/g)].map((m) => m[0].length)) + 1;
  const f = '`'.repeat(n);
  return n > 1 ? `${f} ${t} ${f}` : `${f}${t}${f}`;
}
/** Text quoted line by line, word for word, secrets masked. */
const quoted = (s) => mask(String(s ?? ''), Infinity).replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  .split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');
const ORIGIN = { prompt: 'typed', queued: 'sent while the agent worked', answer: 'an answer to a question', 'review-page': 'from the review page', 'in-app': 'from the app' };
function origin(a) {
  if (a.capture === 'cli') return `added with \`wl add\` (${clip(a.source, 30)}), not captured from the owner`;
  return Object.hasOwn(ORIGIN, a.source) ? ORIGIN[a.source] : clip(a.source, 30);
}

/** What a requirement's evidence shows: how, when, on which commit and tree. Never the builder's notes. */
function briefEvidence(r, current) {
  const ok = r.state === 'verified' ? satisfiedEvidence(r) : null;
  const e = ok ?? r.evidence.at(-1);
  if (!e) return 'none';
  let s;
  if (e.how === 'tested') {
    const run = e.run ?? {};
    let on = 'code wl could not identify';
    if (run.snapshot && run.dirty) on = `snapshot ${code(sha12(run.snapshot))} (uncommitted changes${run.head ? ` on ${code(sha12(run.head))}` : ''})`;
    else if (run.snapshot) on = `commit ${code(sha12(run.snapshot))}`;
    const how = e.extra ? `tested with another command than the declared check, ${code(mask(run.cmd, Infinity))}` : 'tested';
    s = `${how}: exited ${run.exit} at ${stamp(run.end ?? e.at)}, on ${on}${run.tree ? `, tree ${code(sha12(run.tree))}` : ''}`;
    if (ok) s += `; ${evidenceProblem(r, current) || 'tree current'}`;
  } else if (e.how === 'observed') {
    s = `observed: ${code(clip(e.artifact?.path, 200))} (sha ${String(e.artifact?.sha ?? '').slice(0, 8)}), at ${stamp(e.at)}`;
  } else if (e.how === 'inspected') {
    s = `inspected only (no check ran), at ${stamp(e.at)}`;
  } else {
    s = `${clip(e.how, 30)}, at ${stamp(e.at)}`;
  }
  // a run that exited 0 and still fails its check says why: zero tests, too few, no expected line
  const short = !ok && e.how === 'tested' && !e.extra ? shortfall(e.run) : '';
  return ok ? s : `${s}; does not verify${short ? `: ${mask(short, Infinity)}` : ''}`;
}

function briefReq(pkg, r, current) {
  const lines = [`- **${r.id}** (${r.mandatory ? 'mandatory' : 'optional'}, ${r.state}): ${clip(r.text, Infinity)}`];
  if (['deferred', 'cancelled'].includes(r.state) && r.owner_quote) {
    lines.push(`  - ${r.state === 'deferred' ? 'Deferred' : 'Cancelled'} on the owner's words: "${clip(r.owner_quote, 300)}"${r.owner_ref ? ` (${r.owner_ref})` : ''}`);
  }
  lines.push(`  - Acceptance criteria: ${r.accept ? clip(r.accept, Infinity) : 'none declared'}`);
  const check = mask(r.check ?? '', Infinity);
  const where = r.check_dir ? ` (it runs in ${code(r.check_dir)})` : '';
  const terms = check ? checkTerms(r, { quote: (s) => code(mask(s, Infinity)) }) : ''; // WP-2/R16
  if (!check) lines.push('  - Check: none declared');
  else if (!check.includes('\n')) lines.push(`  - Check: ${code(check)}${where}${terms ? `; a pass must also show ${terms}` : ''}`);
  else {
    const fence = '`'.repeat(Math.max(2, ...[...check.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
    lines.push(`  - Check${where}:`, `    ${fence}sh`, ...check.split('\n').map((l) => `    ${l}`), `    ${fence}`);
    if (terms) lines.push(`  - A pass must also show ${terms}.`);
  }
  // what it must not touch and what it must keep (WP-8/R6), when declared
  if (r.not) lines.push(`  - Must not touch: ${clip(r.not, Infinity)}`);
  if (r.keep) lines.push(`  - Must keep: ${clip(r.keep, Infinity)}`);
  lines.push(`  - Evidence: ${briefEvidence(r, current)}`);
  // the tools the run used (WP-8/R10): here, with the evidence in detail, not in the close table
  const ran = (r.state === 'verified' ? satisfiedEvidence(r) : null) ?? r.evidence.at(-1);
  const tools = ran?.how === 'tested' ? toolsText(ran.run) : '';
  if (tools) lines.push(`  - Tools${toolsFrom(ran.run)}: ${tools}`);
  // what the pass proves (red → green, a regression guard, no baseline), its test count, and the
  // existing tests changed since the work began, as the close table says it (WP-2/R5)
  const ok = r.state === 'verified' ? satisfiedEvidence(r) : null;
  const proof = ok ? passProof(pkg, r, ok, current?.worktree ?? null) : '';
  if (proof) lines.push(`  - What the pass proves: ${mask(proof, Infinity)}`);
  return lines;
}

/** Why the package is consequential, for the brief: the gate's own files it changes, named as code (WP-2/R10). */
function briefWhy(pkg, st) {
  const parts = [];
  if (st ? st.flag : pkg.consequential) parts.push('marked `--consequential` by the builder, so a review covers the whole tree as it is');
  if (st?.paths?.length) {
    const shown = st.paths.slice(0, 20).map((f) => code(f)).join(', ');
    parts.push(`it changes the gate's own files, listed in \`.wl-consequential\`: ${shown}${st.paths.length > 20 ? `, and ${st.paths.length - 20} more` : ''}`);
  }
  if (st?.unknown) parts.push(mask(st.unknown, Infinity));
  return `${parts.join('; ')}.`;
}

/**
 * The review brief for `pkg`, in Markdown. `current` is gitTree() of the checkout the brief is
 * made in (its HEAD, branch and tree), or null; `pkg.base` is the HEAD `wl new` recorded.
 * `consequential` is its state (lib/evidence.js consequentialState); without it, only its flag is known.
 */
export function reviewBrief(L, pkg, { current = null, now = Date.now(), consequential = null } = {}) {
  const st = consequential;
  const cons = st ? st.consequential : !!pkg.consequential;
  // the snapshot under review (WP-2/R24): the code as it is, uncommitted changes included; the verdict
  // names it, and wl verify --how independent records the review only against it
  const tree = COMMIT.test(current?.tree ?? '') ? current.tree : null;
  // and the listed files git ignores, which a reviewer reads on disk: the snapshot carries a hash of them (WP-2/R25)
  const snap = st ? snapshotId(st) : null;
  const named = tree ? `${sha12(tree)}${snap?.mark ? `+${snap.mark}` : ''}` : '';
  const sections = [];
  sections.push([
    `# Review brief: ${pkg.id} "${clip(pkg.title, 80)}"`, '',
    `From the work ledger (wl) at ${stamp(iso(now))}; ${pkg.id} is ${pkg.state}${cons ? ' and consequential' : ''}. Below are the owner's own words, the requirements the builder made from them, and where the change is. The builder's own account of the work is left out on purpose; its words appear only as its last message before each of the owner's asks, marked as its words: context for what the owner replied to, not evidence.`,
  ]);
  // three headings (WP-4/R10, from Pocock's "spec" headings): omission is the failure the pilot saw
  sections.push([
    '## Your task', '',
    '- Judge only whether the change does what the owner asked.',
    '- Put each finding under one of these three headings, in this order:',
    "  - **Asked but missing**: what the owner asked for that is missing from this package (an omitted requirement), or that the change doesn't do at all.",
    "  - **Done but not asked**: what the change does, or a requirement asks for, that the owner didn't ask for.",
    "  - **Looks done but wrong**: each requirement that is not met though it looks done (implemented, verified, or with a passing check): the change doesn't do what the owner's words say, or its evidence doesn't show it.",
    "- Cite a requirement (R1) or an ask (A-1) for every finding; for an ask, quote the owner's words it rests on.",
    '- Ignore style.',
    // the reviewer's sandbox (WP-10/R6): told here, recorded by the builder; a write to git's config file or a hook is refused (WP-10/R14)
    `- Run read-only: change no file, branch, stash, git config or hook (Codex: ${code('-s read-only')}). Say how you ran; the builder records it (${code('--sandbox read-only')}).`,
    '- Under a heading with nothing to report, write "None".',
    // where wl can't see all the snapshot should hold, a review of it can't be recorded, so it names none (WP-2/R28)
    ...(tree && st?.incomplete ? [`- No review can be recorded against this snapshot: ${mask(st.incomplete, Infinity)}, so wl can't tell what a review of it covers; once that is fixed, the brief must be made again.`] : []),
    ...(tree && !st?.incomplete ? [`- Name the snapshot you reviewed in your verdict: tree ${code(named)}.`] : []),
  ]);
  // the standing review rules, as they were when the package began (WP-5/R7): the base's version, whatever the file says now
  const rules = reviewRules(pkg, current);
  const rulesLines = ['## Review rules', ''];
  if (rules.none) rulesLines.push(`None quoted: ${mask(rules.none, Infinity)}.`);
  else if (rules.missing) {
    rulesLines.push(`None quoted: ${code(REVIEW_RULES)} did not exist at ${pkg.id}'s base, ${code(sha12(rules.base))}; rules added since can't set this package's review.`);
  } else {
    if (rules.changed) {
      rulesLines.push(`Note: ${code(REVIEW_RULES)} ${rules.changed === 'deleted' ? 'was deleted' : 'has changed'} since ${pkg.id}'s base, ${code(sha12(rules.base))}. Below is the base version, the one this review goes by: a package can't change the rules it is reviewed by. If this package changed them, judge that change like any other (${code(`git diff ${sha12(rules.base)} -- ${REVIEW_RULES}`)}).`, '');
    } else {
      rulesLines.push(`The repository's standing rules for an independent review: ${code(REVIEW_RULES)} as it was at ${pkg.id}'s base, ${code(sha12(rules.base))}; the file is the same now.`, '');
    }
    rulesLines.push(rules.text.trim() ? quoted(rules.text) : '> (the file was empty)');
  }
  sections.push(rulesLines);
  const asks = L.asks.filter((a) => pkg.asks.includes(a.id));
  const askLines = ["## The owner's asks (word for word; secrets masked)"];
  if (!asks.length) askLines.push('', `None: no ask was sorted into ${pkg.id}, so there are no owner words to check it against.`);
  const answered = agentMessages(L, asks);
  for (const a of asks) {
    const dup = a.status === 'duplicate' && a.dup_of ? `, a duplicate of ${a.dup_of}` : '';
    askLines.push('', `${a.id} at ${a.at_unknown ? 'an unknown time' : stamp(a.at)}, ${origin(a)}${askMark(a)}${dup}:`, '', quoted(a.text));
    const said = answered.get(a.id);
    if (said) {
      const fence = '`'.repeat(Math.max(3, ...[...said.text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      const cut = said.clipped ? `; its last ${AGENT_SHOWN.toLocaleString('en-US')} characters` : '';
      askLines.push('', `The agent's last message before ${a.id} (the agent's words, not the owner's; context for what the owner replied to, not evidence; secrets masked${cut}):`, '', `${fence}text`, said.text, fence);
    }
  }
  sections.push(askLines);
  sections.push(['## Requirements', '', ...(pkg.requirements.length ? pkg.requirements.flatMap((r) => briefReq(pkg, r, current)) : ['None yet.'])]);
  const base = COMMIT.test(pkg.base ?? '') ? pkg.base : null;
  const head = COMMIT.test(current?.head ?? '') ? current.head : null;
  const change = ['## The change', ''];
  change.push(base ? `- Base: ${code(sha12(base))}, HEAD when ${pkg.id} was created (${stamp(pkg.created)}).` : `- Base: not recorded when ${pkg.id} was created.`);
  if (head) {
    const branch = current.branch && current.branch !== 'HEAD' ? ` on branch ${code(current.branch)}` : ' (detached)';
    change.push(`- HEAD now: ${code(sha12(head))}${branch}${current.dirty ? ', with uncommitted changes (not in the range)' : ''}.`);
  } else {
    change.push(current?.tree ? '- HEAD now: no commit yet.' : '- HEAD now: unknown (not a git checkout).');
  }
  if (base && head) change.push(`- Range: ${code(`git diff ${sha12(base)}..${sha12(head)}`)}${base === head ? ` (no commits since ${pkg.id} was created)` : ''}`);
  if (tree) {
    const see = base ? `${code(`git diff ${sha12(base)} ${sha12(tree)}`)} shows the whole change` : `${code(`git show ${sha12(tree)}:<path>`)} shows a file`;
    change.push(`- Snapshot under review: tree ${code(tree)}, the code when this brief was made (${current.dirty ? 'HEAD with its uncommitted changes' : "HEAD's tree"}); ${see}.`);
  }
  if (snap?.ignored.length) change.push(`- Listed files git ignores, not in the tree (read them on disk): ${snap.ignored.map((f) => code(f)).join(', ')}.`);
  // where git stores other bytes than the checkout's (WP-2/R27), the snapshot's hash covers those bytes too
  if (snap?.raw.length) change.push(`- A byte conversion applies here (${snap.risks.join('; ')}), so the snapshot also covers the listed files' bytes on disk.`);
  if (cons) change.push(`- Consequential: ${briefWhy(pkg, st)}`);
  // the files it changed since its base, marked (WP-5/R9): as the close table lists them
  const changed = changedFiles(pkg, current, st);
  const size = sizeLine(changed, { code });
  if (size) change.push(`- ${size}. Weigh it against what the asks need: code they don't need is a finding.`);
  const [first, ...more] = changedLines(changed, { code, indent: '  ' });
  change.push(`- ${first}`, ...more);
  sections.push(change);
  return sections.map((s) => s.join('\n')).join('\n\n') + '\n';
}

export function percentile(values, q) {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const idx = Math.min(v.length - 1, Math.max(0, Math.ceil(q * v.length) - 1));
  return v[idx];
}

/** Independent reviews recorded on every package: {total, withVerdict, yes, no, findings: {P1, P2, P3}} (findings: those in verdict files). */
function reviewYield(L) {
  const all = L.packages.flatMap((p) => (p.evidence ?? []).filter((e) => e.how === 'independent'));
  const filed = all.filter((e) => e.verdict);
  const findings = Object.fromEntries(SEVERITIES.map((sv) => [sv, filed.reduce((n, e) => n + (e.verdict.findings?.[sv] ?? 0), 0)]));
  return { total: all.length, withVerdict: filed.length, yes: filed.filter((e) => e.verdict.verdict === 'Yes').length, no: filed.filter((e) => e.verdict.verdict === 'No').length, findings };
}

export function statsData(L, metrics) {
  const by = (k) => L.asks.filter((a) => a.source === k).length;
  const hooks = {};
  for (const m of metrics) (hooks[m.event] ??= []).push(m.ms);
  const latency = Object.fromEntries(Object.entries(hooks).map(([k, v]) => [k, { n: v.length, p50: percentile(v, 0.5), p95: percentile(v, 0.95) }]));
  return {
    asks: { total: L.asks.length, prompt: by('prompt'), queued: by('queued'), answer: by('answer'), manual: L.asks.length - by('prompt') - by('queued') - by('answer'), autoAck: L.asks.filter((a) => a.status === 'ack' && !a.sorted_by).length },
    open: Object.fromEntries(ASK_OPEN.map((s) => [s, L.asks.filter((a) => a.status === s).length])),
    // missed by the prompt hook: a typed prompt (or an answer) that only the transcript sweep found.
    // Queued messages are found by the sweep by design and are not counted.
    missed: L.asks.filter((a) => (a.source === 'prompt' && a.capture === 'sweep') || a.via === 'sweep').map((a) => a.id),
    gate: { blocks: L.counters.blocks, yields: L.counters.yields, falseBlocks: L.feedback.filter((f) => f.kind === 'false-block').length },
    // a premature stop ended a turn with work open: the gate yielded, or the stop hook failed open
    premature: { yields: L.counters.yields, failedOpen: metrics.filter((m) => m.event === 'stop' && m.result === 'error').length },
    // misses the owner caught (wl escape); one with no fix recorded is open
    // a fixed one is proven (a requirement's check, red before the fix and verified after) or unproven (words)
    escapes: {
      total: (L.escapes ?? []).length,
      open: (L.escapes ?? []).filter((e) => !e.fix).map((e) => e.id),
      proven: (L.escapes ?? []).filter((e) => e.fix && e.proven).map((e) => e.id),
      unproven: (L.escapes ?? []).filter((e) => e.fix && !e.proven).map((e) => e.id),
    },
    // the review yield (WP-5/R6): independent reviews recorded, and what those with a verdict file said and found
    reviews: reviewYield(L),
    latency,
  };
}


/** wl stats: the pilot's metrics. */
export function statsText(L, metrics, { wl = 'wl' } = {}) {
  const d = statsData(L, metrics);
  const lines = [];
  lines.push(`Asks: ${d.asks.total} captured (prompt ${d.asks.prompt}, queued ${d.asks.queued}, answer ${d.asks.answer}, manual/other ${d.asks.manual}); open now: ${d.open.unsorted} unsorted, ${d.open.approval} approval, ${d.open.waiting} waiting; auto-acknowledged: ${d.asks.autoAck}`);
  lines.push(`Missed-ask candidates (typed prompts or answers only the transcript sweep found): ${d.missed.length}${d.missed.length ? ` (${d.missed.slice(-10).join(', ')})` : ''}`);
  const esc = d.escapes;
  lines.push(`Gate: ${d.gate.blocks} blocks, ${d.gate.yields} yields, ${d.gate.falseBlocks} false-block reports, ${esc.total} escape${esc.total === 1 ? '' : 's'} (what the owner caught that the ledger missed; ${esc.open.length ? `${esc.open.length} open: no fix recorded` : 'none open'}; ${esc.proven.length} proven, ${esc.unproven.length} unproven)`);
  const rv = d.reviews;
  lines.push(`Reviews: ${rv.total} independent review${rv.total === 1 ? '' : 's'} recorded${rv.withVerdict ? `, ${rv.withVerdict} with a verdict file (${rv.yes} Yes, ${rv.no} No); findings: ${findingsText(rv.findings)}` : ''}`);
  const pm = d.premature.yields + d.premature.failedOpen;
  lines.push(`Premature stops: ${pm} (${d.premature.yields} yield${d.premature.yields === 1 ? '' : 's'} with open items, ${d.premature.failedOpen} stop hook${d.premature.failedOpen === 1 ? '' : 's'} that failed open)`);
  const order = ['session-start', 'prompt', 'answer', 'stop', 'instructions', 'config-change', 'subagent-stop', 'pre-tool-use', 'stop-failure'];
  const lat = order.filter((k) => d.latency[k]).map((k) => `${k} p50 ${d.latency[k].p50} p95 ${d.latency[k].p95} (n=${d.latency[k].n})`);
  lines.push(`Hook latency (ms): ${lat.length ? lat.join('; ') : metrics.unread ? 'not known (the metrics could not be read)' : 'no hook runs recorded'}`);
  if (L.feedback.length) {
    lines.push('False-block reports:');
    for (const f of L.feedback.slice(-10)) lines.push(`  ${f.at} ${short(f.session)}: ${clip(f.why, 100)}`);
  }
  const escapes = L.escapes ?? [];
  if (escapes.length) {
    lines.push('Escapes (open: no fix recorded; proven: a check that failed before the fix passes now; unproven: a fix in words, on the owner\'s words):');
    escapes.forEach((e, i) => {
      if (e.fix && i < escapes.length - ESCAPES_SHOWN) return; // every open one, and the last few
      lines.push(`  ${e.id} ${String(e.at).slice(0, 16).replace('T', ' ')} ${escapeLine(e, wl, 'fixed, ')}`);
    });
  }
  return lines.join('\n');
}
