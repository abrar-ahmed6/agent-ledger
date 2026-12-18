// Hook handlers: SessionStart, UserPromptSubmit, PostToolUse(AskUserQuestion)
// and Stop; InstructionsLoaded, ConfigChange and StopFailure (log only); SubagentStop
// and PreToolUse (WP-8/R2). Each reads the hook JSON, updates the ledger in one write and
// returns the exact stdout. All of them fail open, visibly, when the ledger itself
// fails; but a Stop never allows while owner events may be unread (a transcript that
// can't be read, or was not read to its end): that holds the stop as an open item.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import {
  resolveLedgerDir, findLedger, ignoredText, refusedText, firstTime, ledgerPaths, update, readLedger, appendError, appendMetric, readMetrics, WlError, chainNotice, tamperMessage,
  newerFormat, newerFormatSaid, confirmFormat, coded, withLockAt, LEDGER_VERSION,
} from './store.js';
import { setDeadline, timeoutFor } from './budget.js';
import { mask } from './mask.js';
import {
  addAsk, touchSession, lineageTransfer, adoptLateAsks, predecessorsOf, pidStart, clip, glog, short, PKG_OPEN, OWNER_SOURCES,
} from './model.js';
import { isSystemText } from './sweep.js';
import { classify, similarItems } from './classify.js';
import { stopGate, notePrompt, collectItems, guardStep, reviewDue } from './gate.js';
import { answerShape, recordAnswers } from './answers.js';
import { gitTree, staleEvidence } from './evidence.js';
import * as evidence from './evidence.js';
import { sessionContext } from './render.js';
import { harnessRootOf, realish, within } from './harness.js';
import { pinTranscript, readerFor, checkTranscriptPath } from './transcripts.js';
import { reconcileSession, flagUnconfirmed } from './reconcile.js';
import { report } from './report.js';
import { copyRecord } from './copies.js';

export const PROMPT_CONTEXT_MAX = 800;
// Hooks get 10 s from the host (Stop 30 s). One budget, counted from process start, covers
// everything a hook does (finding the ledger, the preflight, git and ps, the lock wait and
// every commit retry), so a slow or contended run still ends in a visible "Ledger capture
// failed" instead of a kill. WL_HOOK_BUDGET_MS can only shorten it (tests).
export const HOOK_BUDGET_MS = 7000;
export const HOOK_LOCK = { waitMs: 5000 };
let hookOp = { op: 'hook', actor: 'unknown' };
const write = (p, fn) => update(p, fn, { ...HOOK_LOCK, ...hookOp });

// ---------- one rule before any write (WP-14/R8) ----------
//
// Every hook confirms the ledger's format with the full reader right before it writes anything:
// its line in metrics.jsonl, an errors.log entry, a file in holds/, report.json, the ledger itself.
// The check before the handler (newerFormat, a look at each file's first bytes) only ever refuses
// early; it never permits a write, because it can't see what the reader resolves (a top-level
// `version` or `rev` written again further on), and a newer wl can commit while the handler runs.
// - The ledger itself: update() reads it whole under its lock and refuses a newer format there.
//   (It takes the lock before that read, on the look alone: a second full read before the lock
//   would double the prompt hook's cost. The lock is released, and nothing is committed.)
// - Everything else: confirmFormat (lib/store.js), through mayWrite or directly. It costs a hook
//   that has read the ledger nothing more (the reader's answer stands while the files are the ones
//   it read). A hook that only logs (InstructionsLoaded, ConfigChange, StopFailure) reads the
//   ledger once for it: those are rare, and the read is the price of the rule.
// - The one write made on a newer ledger is the Stop's own count of its holds (heldStop, WP-14/R6).
// - Not covered: the notices said once (firstTime) are kept in this account's state folder, not
//   beside the ledger, and say nothing in the ledger's format.
/** Whether this hook may write beside the ledger now: false on a ledger the reader resolves in a newer format. */
function mayWrite(p) {
  try { confirmFormat(p); return true; } catch (e) { return e?.code !== 'WL_NEWER_FORMAT'; }
}
/** An errors.log entry, where the ledger's format allows one. */
function logError(p, context, err) {
  if (mayWrite(p)) appendError(p, context, err);
}

export function hookBudget(env) {
  const asked = Number.parseInt(env.WL_HOOK_BUDGET_MS, 10);
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, HOOK_BUDGET_MS) : HOOK_BUDGET_MS;
}

const forced = (env) => env.WL_FORCE_ATTENDED === '1' || env.EVAL_WL_FORCE_ATTENDED === '1';
// Orca's native Claude chat is a live human-facing structured chat, but Claude Code's
// SDK/structured mode overwrites CLAUDE_CODE_SESSION_ATTENDED=0 even when a launch env sets 1
// (WP-23/A-166/A-167; live probe 17 Dec 2026: ENTRYPOINT=orca, CLAUDECODE=1). Orca sets
// CLAUDE_CODE_ENTRYPOINT=orca for its structured chats, but a headless `claude -p` started from a
// chat's Bash inherits that env and would otherwise count as attended (rounds 56-57 P2). Orca
// launches each native structured chat directly from `orca-provider-exec`; a nested child's parent
// is a shell instead. So the env must match AND the Claude process's immediate parent executable
// must be Orca's host (its executable path/name only, never its arguments: a shell command line can
// mention that name). CLI terminals, claude -p and other hosts keep the normal rule. On a host
// without ps (or a parent it can't read) this fails closed: an Orca chat isn't captured rather than
// a child trusted.
const isOrcaHost = (exe) => path.basename(String(exe || '').trim()) === 'orca-provider-exec';
function parentCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  const pp = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 });
  const ppid = Number.parseInt(pp.stdout, 10);
  if (Number.isInteger(ppid) && ppid > 0) {
    const pc = spawnSync('ps', ['-o', 'comm=', '-p', String(ppid)], { encoding: 'utf8', timeout: 1000 });
    const exe = (pc.stdout || '').trim();
    if (exe) return exe;
  }
  // Some sandboxes deny ps. lsof still gives the parent pid and its executable path.
  const l = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-F', 'pR'], { encoding: 'utf8', timeout: 1000 });
  const m = (l.stdout || '').match(/^R(\d+)$/m);
  if (!m) return '';
  const lt = spawnSync('lsof', ['-a', '-p', m[1], '-d', 'txt', '-F', 'n'], { encoding: 'utf8', timeout: 1000 });
  return ((lt.stdout || '').match(/^n(.+)$/m) || [])[1]?.trim() || '';
}
const orcaChat = (env, parent = parentCommand) => {
  if (env.CLAUDE_CODE_ENTRYPOINT !== 'orca' || env.CLAUDECODE !== '1') return false;
  const pid = Number.parseInt(env.CLAUDE_PID, 10);
  return Number.isInteger(pid) && pid > 0 && isOrcaHost(parent(pid));
};
const hostAttended = (env) => env.CLAUDE_CODE_SESSION_ATTENDED === '1' || orcaChat(env);

/**
 * Attended sessions only. WL_FORCE_ATTENDED (tests) and EVAL_WL_FORCE_ATTENDED (claude
 * plugin eval passes only EVAL_* variables) count only for a ledger under a directory a
 * test harness created and marked (lib/harness.js), so an unattended run that inherits a
 * flag never captures a real project. Living under TMPDIR is not enough.
 */
export function attended(env, ledgerDir) {
  if (hostAttended(env)) return true;
  return forced(env) && !!ledgerDir && harnessRootOf(ledgerDir) !== null;
}

const hookOut = (event, text, systemMessage) => {
  const o = {};
  if (text) o.hookSpecificOutput = { hookEventName: event, additionalContext: text };
  if (systemMessage) o.systemMessage = systemMessage;
  return Object.keys(o).length ? JSON.stringify(o) : '';
};

/** What the owner sees when transcript lines could not be read (they may hold a lost message). */
function unreadableNote(sw) {
  const n = sw?.unreadable?.length ?? 0;
  if (!n) return '';
  return `wl: ${n} transcript line${n === 1 ? '' : 's'} could not be read, so an owner message may be missing (byte ${sw.unreadable.map((u) => u.offset).join(', ')}); wl status lists ${n === 1 ? 'it' : 'them'}`;
}
const joinNotes = (...xs) => xs.filter(Boolean).join(' · ');

function hookCtx(input, env) {
  return {
    session: String(input.session_id || env.CLAUDE_CODE_SESSION_ID || 'unknown'),
    pid: Number.parseInt(env.CLAUDE_PID, 10) || null,
    now: Date.now(),
  };
}

/**
 * Record the session and check its transcript pin (and its same-process predecessors' pins).
 * Returns {rec, pred, adopted}: the session record, each predecessor's sweep ({session, sw}),
 * and the late asks moved here from them. `light`: a hook that doesn't gate (lib/reconcile.js).
 */
function touch(L, ctx, input, env, p, pstart, { light = false } = {}) {
  if (!L.project && input.cwd) L.project = input.cwd;
  const s = L.sessions[ctx.session];
  let start = pstart;
  if (start === undefined && ctx.pid && (!s || s.pid !== ctx.pid || (!s.pid_start && s.pid_checked !== ctx.pid))) start = pidStart(ctx.pid);
  const rec = touchSession(L, ctx, {
    attended: true, cwd: input.cwd, entrypoint: env.CLAUDE_CODE_ENTRYPOINT, pidStart: start ?? null,
  });
  if (ctx.pid) rec.pid_checked = ctx.pid; // ps is asked once per process, even when it finds nothing
  // the copy of wl running this hook, which a wl command in this session compares itself with
  // (WP-5/R38, lib/copies.js): written in this update, nothing spawned and nothing waited for, and
  // no file read (its version is lib/version.js's constant, loaded with the code: WP-5/R39)
  rec.copy = copyRecord({ runner: evidence.CHECK_RUNNER, format: LEDGER_VERSION });
  // the transcript owner messages are confirmed against: pinned at the session's first hook,
  // canonicalised and checked against the roots again now
  pinTranscript(rec, input.transcript_path, env, p.dir, { sweep: L.sweep, session: ctx.session });
  // late captures in a session this one replaced come here; its transcript is read first, so an
  // owner message only that transcript records (no hook saw it) is adopted, and gates, here too
  const pred = [];
  const preds = ctx.pid ? predecessorsOf(L, ctx.session).filter((sid) => L.sessions[sid]?.pid === ctx.pid) : [];
  // this session's own waits count when a predecessor's late message is read: it may be their answer
  const waiting = preds.length ? waitingOnOwner(L, ctx) : false;
  for (const sid of preds) {
    pinTranscript(L.sessions[sid], null, env, p.dir, { sweep: L.sweep, session: sid });
    const hasWaiting = waiting || waitingOnOwner(L, { ...ctx, session: sid });
    pred.push({ session: sid, sw: reconcileSession(L, ctx, { session: sid, hasWaiting, light }) });
  }
  const adopted = adoptLateAsks(L, ctx);
  // an owner message adopted from the session this one replaced ends this session's waits too
  const latest = adopted.length ? Math.max(0, ...L.asks.filter((a) => adopted.includes(a.id) && OWNER_SOURCES.has(a.source)).map((a) => Date.parse(a.at) || 0)) : 0;
  if (latest) notePrompt(L, { ...ctx, now: latest });
  return { rec, pred, adopted };
}

/** The size of the session's pinned transcript: where a submission sits in it. */
function pinnedSize(L, ctx) {
  const s = L.sessions[ctx.session];
  const f = s?.transcript_real ?? s?.transcript;
  if (!f) return null;
  try { return fs.statSync(f).size; } catch { return null; }
}

/**
 * What holds the stop while owner events may be unread, as open items for stopGate: a
 * transcript (this session's, or a same-process predecessor's) that can't be read, is missing,
 * was not checked or read to its end, or was still growing; a line in it wl could not read (each
 * kept until a later read resolves it or `wl sweep --clear` clears it); and a host that names
 * another readable transcript for this session than the pinned one (`named`, this Stop's input).
 */
function unreadItems(L, ctx, sweeps, { named = null, env = {}, ledgerDir = null, growing = false } = {}) {
  const items = [];
  const why = [];
  // where each read that stopped short of the end got to: the repeat guard sees a hold whose
  // reading moves on as changed (lib/gate.js). Only the read position counts: the transcript
  // grows between every two stops (the agent's own replies), which is no progress
  const progress = [];
  let repin = false;
  for (const { session, sw } of sweeps) {
    const whose = session === ctx.session ? "this session's transcript" : `the transcript of session ${short(session)}, which this one replaced`;
    const s = L.sessions[session];
    // hooks that never named a transcript are not the host's (it always sends transcript_path): nothing to read
    if (sw.unpinned && !s?.transcript && !s?.transcript_rejected) continue;
    if (sw.unpinned) {
      why.push(`${whose} can't be read (${sw.problem || 'it is not pinned'})`);
      repin = true;
    } else if (sw.missing) {
      why.push(`${whose} (${s?.transcript_real ?? s?.transcript ?? '?'}) does not exist`);
      repin = true;
    } else if (sw.unchecked) why.push(`${whose} could not be checked in time (the hook's budget ran out while hashing what was read before), so nothing new in it was read`);
    else if (sw.pending) why.push(`${whose} was not read to its end (${sw.left} bytes left)`);
    const reader = readerFor(L, session);
    if (reader && (sw.unchecked || sw.pending || growing)) progress.push(`${short(session)}@${L.sweep[reader.key]?.offset ?? 'none'}`);
    for (const u of (reader ? L.sweep[reader.key]?.unreadable : null) ?? []) {
      if (u.cleared || u.resolved) continue;
      items.push({
        ref: `transcript@${u.offset}`, state: 'unreadable',
        why: `${whose}: the line at byte ${u.offset} could not be read ("${clip(u.excerpt, 100)}"), and it may be an owner message`,
        fix: `if it is one, record it (wl add "<its words>") and sort it; then clear the line: wl sweep --clear ${u.offset} --why "<what it was>"`,
      });
    }
  }
  if (named && ctx.session) {
    // the host names another file for this session than the pinned one, and that file can be read: which is the session's?
    const s = L.sessions[ctx.session];
    const pinnedAs = s?.transcript_real ?? s?.transcript;
    const real = realish(named);
    if (pinnedAs && real !== pinnedAs && fs.existsSync(real) && checkTranscriptPath(named, env, ledgerDir).ok) {
      why.push(`the host now names another transcript for this session (${real}) than the pinned one (${pinnedAs})`);
      repin = true;
    }
  }
  const onlyGrowing = growing && !why.length;
  if (growing) why.push("this session's transcript kept growing while this Stop read it");
  if (why.length) {
    const fix = repin ? 'wl sweep --repin (pins the transcript the hooks name now, or says why it can\'t), then stop again'
      : onlyGrowing ? 'stop again' : 'wl sweep (reads it to the end), then stop again';
    items.unshift({ ref: 'transcript', state: 'unread', why: `${why.join('; ')}, so owner messages may be unread`, fix, ...(progress.length ? { progress: progress.join(',') } : {}) });
  }
  return items;
}

/** This session's (or a predecessor's) pinned transcript has grown since its sweep last looked at it. */
function grewSince(L, sessions) {
  for (const sid of sessions) {
    const reader = readerFor(L, sid);
    const cur = reader ? L.sweep[reader.key] : null;
    if (!cur || cur.size === undefined) continue;
    let size;
    try { size = fs.statSync(reader.file).size; } catch { continue; }
    if (size !== cur.size) return true;
  }
  return false;
}
const mergeSweep = (a, b) => ({ ...b, captured: [...(a.captured ?? []), ...(b.captured ?? [])], unreadable: [...(a.unreadable ?? []), ...(b.unreadable ?? [])] });

function waitingOnOwner(L, ctx, backgroundTasks) {
  return collectItems(L, ctx.session, { now: ctx.now, backgroundTasks }).exempt.some((i) => i.why === 'waiting on you');
}

/**
 * Sweep the session's pinned transcript; new owner messages also count as a new prompt (they end
 * waits). `light` for hooks that don't gate: a big transcript is left to the Stop. `inTurn` false
 * for hooks that run between turns (lib/reconcile.js): the turn in progress is new only inside one.
 */
function reconcile(L, ctx, hasWaiting, { light = false, inTurn = true } = {}) {
  return reconcileSession(L, ctx, { hasWaiting, light, inTurn });
}
const LIGHT = { light: true };
// the prompt hook: the new prompt is in its input, not yet in the transcript, so the transcript's
// last prompt belongs to a turn that has ended
const AT_PROMPT = { light: true, inTurn: false };

function hasTested(L) {
  return L.packages.some((p) => PKG_OPEN.includes(p.state) && p.requirements.some((r) => r.state === 'verified' && r.evidence.some((e) => e.how === 'tested' && e.satisfied)));
}

/** A hook's JSON output with `note` put first in its systemMessage. */
function withNote(stdout, note) {
  let o = {};
  try { o = stdout ? JSON.parse(stdout) : {}; } catch { return stdout; }
  o.systemMessage = o.systemMessage ? `${note} · ${o.systemMessage}` : note;
  return JSON.stringify(o);
}

/** The session's project folder, as Claude Code gives it to hooks (CLAUDE_PROJECT_DIR), for findLedger (WP-21/R2). */
const hookLedgerOpts = (env) => ({ project: typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR ? env.CLAUDE_PROJECT_DIR : null });
// the events whose output adds context for Claude, by wl's name for the hook
const CONTEXT_EVENTS = { 'session-start': 'SessionStart', prompt: 'UserPromptSubmit', answer: 'PostToolUse' };
const CONTEXT_HOSTS = Object.values(CONTEXT_EVENTS);
/**
 * A hook's output, after it succeeded or failed, with the line saying that the session's folder `dir`
 * is outside git, so the hook used its project's ledger (WP-21/R2), where Claude reads it: first in
 * the context a SessionStart, UserPromptSubmit or PostToolUse hook adds (wl hook import's included:
 * the host event its output names), within the prompt hook's PROMPT_CONTEXT_MAX; or in the reason a
 * Stop blocks with. Claude's wl commands run in its folder, so it is told to run them from its own
 * checkout: the project folder may be another one (a worktree session's is the main checkout).
 * Other output is left as it is.
 */
function withProjectLedger(stdout, event, { dir, found, wl }) {
  let o = {};
  try { o = stdout ? JSON.parse(stdout) : {}; } catch { return stdout; }
  const note = `wl: this session's folder ${dir} is outside git, so wl used the ledger of the session's project, ${found.project} (CLAUDE_PROJECT_DIR): ${found.dir}. Run ${wl} commands from inside the project's checkout this session works in: from this folder, wl looks for a ledger here instead.`;
  const host = [o.hookSpecificOutput?.hookEventName, CONTEXT_EVENTS[event]].find((h) => CONTEXT_HOSTS.includes(h));
  if (event === 'stop' && o.decision === 'block') o.reason = `${o.reason}\n\n${note}`;
  else if (host) {
    const text = [note, o.hookSpecificOutput?.additionalContext].filter(Boolean).join('\n\n');
    o.hookSpecificOutput = { ...o.hookSpecificOutput, hookEventName: host, additionalContext: event === 'prompt' && text.length > PROMPT_CONTEXT_MAX ? `${text.slice(0, PROMPT_CONTEXT_MAX - 1)}…` : text };
  } else return stdout;
  return JSON.stringify(o);
}

/** The session start's one line for an untrusted .agent-ledger in the session's folder (WP-5/R5). */
function refusedStart(dir, wl, why = "wl did not create it under this account, and it isn't trusted") {
  const fix = why.startsWith('wl did not create') ? `If it is the owner's, they can run "${wl} trust ${dir}" in their own terminal.` : why.startsWith('other users can write') ? `If it is the owner's, they can make it theirs alone (chmod -R go-w ${dir}) after checking what it holds.` : 'If it should be the owner\'s, its owner has to sort it out.';
  const line = `wl: the ledger at ${dir} was not used: ${why}, so this session has no work ledger here (it may have been planted: its packages are not shown, its checks never run). ${fix}`;
  return hookOut('SessionStart', line, line);
}

function sessionStartHook(input, { env, p, wl, ignored = null, ignoredWhy }) {
  const ctx = hookCtx(input, env);
  // an untrusted .agent-ledger above the session's folder that was passed over (WP-5/R5)
  const passed = ignored ? ignoredText(ignored, p.dir, wl, ignoredWhy) : '';
  const source = input.source || 'startup';
  const pstart = ctx.pid ? pidStart(ctx.pid) : null;
  const current = hasTested(readLedger(p)) ? gitTree(input.cwd, { exclude: [p.dir] }) : null;
  let heldShown = []; // the keys of holds/yields.json this session start may clean: shown by an earlier one
  const { text, note } = write(p, (L) => {
    // turns that died on an API error which no session start has shown yet (WP-8/R2). What was
    // shown is kept by key, not as a time (WP-14/R15): a failure that turns up later with an
    // earlier time (its file could be read again, or a rotation moved it between the two reads) is
    // still new. The keys kept are those of the failures the files hold now, the newest
    // FAILURE_KEYS_MAX; with a file unread, the earlier keys stay too. A ledger from before holds a
    // time: what it had shown by then counts as shown
    const { list: logged, unread: metricsUnread } = stopFailures(p);
    const shown = new Set(L.stop_failures_shown ?? logged.filter((m) => m.at <= String(L.stop_failures_seen ?? '')).map(failureKey));
    delete L.stop_failures_seen;
    const failed = logged.filter((m) => !shown.has(failureKey(m)));
    const keys = [...new Set([...(metricsUnread ? shown : []), ...logged.map(failureKey)])].slice(-FAILURE_KEYS_MAX);
    if (keys.length) L.stop_failures_shown = keys;
    else delete L.stop_failures_shown;
    // a metrics file that can't be read is said, not shown as "no turn ended on an API error" (WP-15/R10)
    const failedNote = [stopFailureNote(failed, wl), metricsUnread ? `wl: ${metricsUnread}, so turns that ended on an API error (where the Stop gate does not run) can't be shown: make it readable.` : ''].filter(Boolean).join(' ');
    const { rec } = touch(L, ctx, input, env, p, pstart);
    // what the sessions this one replaces still hold in their transcripts is read before their work
    // moves (the same sessions lineageTransfer takes from: this process, older, not a reused pid)
    if (['clear', 'compact', 'resume'].includes(source) && ctx.pid && !rec.successor) {
      for (const [sid, s] of Object.entries(L.sessions)) {
        if (sid === ctx.session || s.pid !== ctx.pid || s.successor || (s.gen ?? 0) >= (rec.gen ?? Infinity)) continue;
        if (s.pid_start && pstart && s.pid_start !== pstart) continue;
        reconcileSession(L, ctx, { session: sid });
      }
    }
    const moved = lineageTransfer(L, ctx, source, { pidStart: pstart });
    const sw = reconcile(L, ctx, waitingOnOwner(L, ctx), { inTurn: false }); // a session start is between turns
    const unpinned = !rec.transcript || rec.transcript_rejected ? `wl: this session's transcript ${rec.transcript_rejected ? `was not accepted (${rec.transcript_rejected})` : 'is not known'}, so its messages are captured but can't authorise a deferral, cancellation, pause or override.` : '';
    const stale = current ? staleEvidence(L, current) : [];
    // a break in the hash chain (this commit records any it found) is shown to the owner
    const tamper = chainNotice(p, L, { live: false });
    const ctxText = sessionContext(L, ctx.session, { moved, source, stale, now: ctx.now, wl });
    // turns the repeat guard let end while the ledger couldn't be used (heldStop) join them here
    // a file that can't be read or parsed is said and left as it is, never taken as "none" (WP-15/R10)
    const heldRead = readHeldYields(p);
    const heldNote = heldRead.bad ? `wl: ${heldYieldsFile(p)} ${heldRead.bad}: it may hold turns that ended with work still open and were never checked (${wl} status shows what is open). It was left as it is: look at it, then remove it.` : '';
    // The file's entries, one per key, at most YIELDS_TAKEN_MAX at a time (WP-14/R15). Each is
    // counted once: the ledger keeps the keys it has counted while they are in the file. And each
    // is shown at every session start while it is in the file: this one cleans only what an
    // earlier one had already shown (below), so a notice lost on its way to the owner is shown
    // again, never lost
    const held = [...new Map(heldRead.list.map((y) => [yieldKey(y), y])).entries()];
    const taken = held.slice(0, YIELDS_TAKEN_MAX);
    const had = new Set(L.yields_taken ?? []);
    heldShown = taken.map(([key]) => key).filter((key) => had.has(key));
    if (!heldRead.bad) {
      L.counters.yields += taken.length - heldShown.length;
      if (taken.length) L.yields_taken = taken.map(([key]) => key);
      else delete L.yields_taken;
    }
    // turns the repeat guard let end with work open (lib/gate.js: kept in the ledger, shown once),
    // then the file's
    const yielded = [...(L.yields_unshown ?? []), ...taken.map(([, y]) => y)].map((y) => `${y.items} (session ${String(y.session).slice(0, 8)}, ${y.at})`);
    const more = held.length - taken.length;
    // the owner reads this line: at most YIELDS_LISTED turns by name, the rest as a count (each is
    // still counted, and its work is still open)
    const unlisted = yielded.length - YIELDS_LISTED;
    const yieldNote = yielded.length ? `wl: a turn ended with work still open: ${yielded.slice(0, YIELDS_LISTED).join('; ')}${unlisted > 0 ? `; ${unlisted} more` : ''}${more > 0 ? `; ${more} more held for the next session start` : ''}. It's still open (${wl} status).` : '';
    if (L.yields_unshown?.length) L.yields_unshown = [];
    const body = [ctxText, tamper, failedNote].filter(Boolean).join('\n');
    return {
      text: passed ? `${passed}${body ? `\n${body}` : ''}` : body,
      note: joinNotes(passed, yieldNote, heldNote, failedNote, tamperMessage(L, wl), unreadableNote(sw), unpinned),
    };
  });
  if (heldShown.length) {
    // drop those from the file, keeping the rest and any a Stop added meanwhile. The format is
    // confirmed after the read, right before the write (WP-14/R11), under the file's lock
    // (replaceHeldYields)
    const clean = new Set(heldShown);
    try { replaceHeldYields(p, (list) => list.filter((y) => !clean.has(yieldKey(y)))); } catch (e) {
      // not written: a newer format is the newer wl's to write; anything else is logged, and the file left
      if (e?.code !== 'WL_NEWER_FORMAT') logError(p, 'session-start: holds/yields.json', e);
    }
  }
  return { stdout: hookOut('SessionStart', text, note), kind: text ? 'context' : 'silent' };
}

// Hook context is written as facts about the project, not as commands: the hooks reference says text
// framed as out-of-band system commands can trigger Claude's prompt-injection defenses, so Claude
// shows it to the owner instead of using it (read 17 Dec 2026).
function promptContext({ ask, dup, waiting, swept, paused = [], adopted = [] }, wl) {
  const parts = [];
  if (adopted.length) parts.push(`wl: moved here from the session this one replaced (same process): ${adopted.join(', ')}; the Stop gate counts ${adopted.length === 1 ? 'it' : 'them'} as open until sorted (${wl} sort A-n --into WP-n[/Rn] | --ack "<why>").`);
  if (ask && !dup && ask.status === 'unsorted') {
    parts.push(`wl: captured ${ask.id} (unsorted). The Stop gate counts it as open until it is sorted, with ${wl} sort ${ask.id} --into WP-n[/Rn], ${wl} new "<title>" --from ${ask.id} or ${wl} sort ${ask.id} --ack "<why>".`);
  } else if (ask && !dup && ask.status === 'approval') {
    parts.push(`wl: ${ask.id} reads as an approval. What it approves is recorded with ${wl} sort ${ask.id} --into WP-n/Rn (or --ack "<why>").`);
  } else if (ask && dup && ['unsorted', 'approval'].includes(ask.status)) {
    parts.push(`wl: this message is already captured as ${ask.id} (${ask.status}); the Stop gate counts it as open until it is sorted.`);
  }
  if (waiting.length) {
    parts.push(`This may answer ${waiting.map((w) => `${w.ref} ("${clip(w.question || w.text, 80)}")`).join(', ')}: ${waiting.length === 1 ? 'that wait has' : 'those waits have'} ended.`);
  }
  if (ask && !dup && ask.similar?.length) {
    parts.push(`Similar earlier: ${ask.similar.map((h) => `${h.ref} (${h.status})`).join('; ')}. This may repeat undelivered work or a regression.`);
  }
  if (paused.length) parts.push(`Paused by the owner: ${paused.map((x) => `${x.id} "${clip(x.title, 50)}" (${x.open} open)`).join(', ')}. ${wl} start ${paused[0].id} resumes it.`);
  if (swept.length) parts.push(`Also captured from the transcript: ${swept.map((a) => `${a.id} (${a.source}, ${a.status})`).join(', ')}.`);
  if (!parts.length) return '';
  let text = parts.join(' ');
  if (!text.startsWith('wl:')) text = `wl: ${text}`;
  return text.length > PROMPT_CONTEXT_MAX ? text.slice(0, PROMPT_CONTEXT_MAX - 1) + '…' : text;
}

function promptHook(input, { env, p, wl }) {
  const ctx = hookCtx(input, env);
  // the host says who authored the prompt; machine-injected turns are not the owner's words
  const injected = ['system', 'loop_wakeup', 'schedule_wakeup', 'poll_event'].includes(input.source);
  const text = !injected && typeof input.prompt === 'string' ? input.prompt : '';
  // only the owner's own message advances the owner clock (it ends waits); a wake-up or a
  // notification the host injects as a prompt is not the owner writing
  const notePrefixed = !injected && !!text.trim() && text.trimStart().startsWith('<system-reminder>');
  const fromOwner = !!text.trim() && !isSystemText(text);
  let swNote = '';
  const res = write(p, (L) => {
    const { adopted } = touch(L, ctx, input, env, p, undefined, LIGHT);
    const mark = pinnedSize(L, ctx); // where this submission sits in the transcript: one submission, one position
    // A note-prefixed prompt arrives here as one flattened string: the notes cannot be told from
    // the owner's words safely. Record only the turn boundary (never the notes text); the Stop's
    // transcript read captures the owner's blocks (WP-22/R1). A marker needs a way to meet its
    // transcript event: its prompt_id, or the byte mark; without either there is nothing to read.
    if (notePrefixed) {
      const promptId = typeof input.prompt_id === 'string' && input.prompt_id.trim() ? input.prompt_id.trim() : null;
      const sess = L.sessions[ctx.session];
      if (sess && (promptId !== null || mark !== null)) {
        const sha = crypto.createHash('sha256').update(text).digest('hex');
        sess.pending_prompts ??= [];
        const dup = sess.pending_prompts.find((x) => x && x.sha === sha
          && ((promptId !== null && x.prompt_id === promptId) || (promptId === null && x.prompt_id === null && x.mark === mark)));
        if (!dup) sess.pending_prompts.push({ id: crypto.randomUUID(), at: new Date(ctx.now).toISOString(), mark, prompt_id: promptId, sha, resolved: null });
      }
    }
    const waiting = fromOwner ? notePrompt(L, ctx) : [];
    const hasWaiting = fromOwner ? waiting.length > 0 : waitingOnOwner(L, ctx);
    let ask = null;
    let dup = null;
    if (fromOwner) {
      ({ ask, dup } = addAsk(L, ctx, { text, source: 'prompt', status: classify(text, { hasWaiting }), capture: 'hook', mark }));
      if (!dup) ask.similar = similarItems(L, text, { excludeId: ask.id });
    }
    const sw = reconcile(L, ctx, hasWaiting, AT_PROMPT);
    swNote = unreadableNote(sw);
    // a paused package may be resumed by this message: an approval, or one that resembles its work
    let paused = [];
    const pausedMine = L.packages.filter((x) => x.owner.session === ctx.session && x.state === 'paused');
    if (ask && !dup && pausedMine.length) {
      paused = ask.status === 'approval' ? pausedMine : pausedMine.filter((x) => (ask.similar ?? []).some((h) => h.ref.startsWith(`${x.id}/`)));
    }
    return {
      ask, dup, waiting, swept: sw.captured, adopted,
      paused: paused.map((x) => ({ id: x.id, title: x.title, open: x.requirements.filter((r) => r.mandatory && !['verified', 'deferred', 'cancelled'].includes(r.state)).length })),
    };
  });
  const out = promptContext(res, wl);
  return { stdout: hookOut('UserPromptSubmit', out, swNote), kind: res.ask && !res.dup ? `ask:${res.ask.status}` : 'silent' };
}

function answerHook(input, { env, p }) {
  if (input.tool_name !== 'AskUserQuestion') return { stdout: '', kind: 'ignored' };
  const ctx = hookCtx(input, env);
  const shape = answerShape(input.tool_input, input.tool_response);
  if (shape.kind === 'unknown') {
    // never an empty answer in silence: say so, and let the transcript sweep reconcile it by id
    logError(p, 'hook answer', `AskUserQuestion answer had an unexpected shape (${shape.why}); tool use ${input.tool_use_id ?? '?'}`);
    write(p, (L) => { touch(L, ctx, input, env, p, undefined, LIGHT); glog(L, ctx, `AskUserQuestion ${input.tool_use_id ?? '?'}: unexpected answer shape (${shape.why})`); });
    return { stdout: JSON.stringify({ systemMessage: `wl: the AskUserQuestion answer had an unexpected shape (${shape.why}), so it was not recorded; the Stop hook will look for it in the transcript (tool use ${input.tool_use_id ?? '?'}).` }), kind: 'error' };
  }
  if (shape.kind === 'dismissed') {
    write(p, (L) => { touch(L, ctx, input, env, p, undefined, LIGHT); glog(L, ctx, `the owner dismissed AskUserQuestion ${input.tool_use_id ?? '?'}`); });
    return { stdout: hookOut('PostToolUse', 'wl: the owner dismissed the question without answering; any wait you recorded stands until their next message.'), kind: 'dismissed' };
  }
  const noId = !input.tool_use_id;
  if (noId) logError(p, 'hook answer', 'AskUserQuestion result had no tool_use_id; recorded under a fallback id');
  const parts = write(p, (L) => {
    touch(L, ctx, input, env, p, undefined, LIGHT);
    if (noId) glog(L, ctx, 'AskUserQuestion result without a tool_use_id: recorded under a fallback id');
    return recordAnswers(L, ctx, { toolUseId: input.tool_use_id, questions: shape.questions, answers: shape.answers, annotations: shape.annotations });
  });
  const text = parts.length ? `wl: ${parts.join(' ')}` : '';
  const note = noId ? 'wl: the AskUserQuestion result had no tool_use_id, so it was recorded under a fallback id; the transcript sweep may record it once more.' : '';
  return { stdout: hookOut('PostToolUse', text, note), kind: text ? 'answer' : 'silent' };
}

// lib/store.js's refusal to write a ledger in a newer format than its own
const NEWER_FORMAT = /format v?(\d+), written by a newer wl/;

/** The file a Stop that can't use the ledger keeps the repeat guard's count in, beside the ledger. */
const holdFile = (p, session) => path.join(p.dir, 'holds', `${String(session).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

/**
 * A Stop that can't use the ledger (it is busy, or in a newer format than this wl may write)
 * holds instead of failing open: nothing could be recorded, so owner work may be unaccounted for.
 * The gate's repeat guard (guardStep) still applies, so a condition that persists can't loop
 * forever: its count is kept in holds/<session>.json beside the ledger, and an unchanged hold is
 * let through, visibly, as the gate lets any unchanged block through. Where even that file can't
 * be written, the stop chain itself counts: held once, then let through. Any other failure of the
 * Stop exits non-zero (runHook), which bin/wl-stop-guard blocks like a crash (WP-13/R1). So does a
 * Stop whose ledger could not be found (WP-15/R16): it has no ledger to count beside, so `p` is
 * always one here.
 */
function heldStop(p, input, key, reason, { newer = false } = {}) {
  const active = !!input?.stop_hook_active;
  const file = holdFile(p, input?.session_id ?? 'unknown');
  let g = {};
  try { g = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { g = {}; }
  if (!active) g.chain = 0;
  const why = guardStep(g, crypto.createHash('sha256').update(key).digest('hex').slice(0, 16), active);
  let counted = true;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...g, at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { counted = false; }
  const through = why || (!counted && active ? 'wl could not keep count of these holds' : '');
  if (through) {
    // a yield beside a ledger in a newer format is not noted: holds/yields.json is read into the
    // ledger at the next session start, so it is the ledger's, and the newer wl's to write (WP-14/R9).
    // Only this Stop's own repeat count (above) is kept there
    // The ledger can also become newer while this Stop reads: the format is confirmed right before
    // that write, after the reads (WP-14/R10), and a newer one answers as the newer-format Stop does
    if (!newer) {
      try { noteHeldYield(p, input?.session_id ?? 'unknown', 'the ledger was busy'); } catch (e) {
        if (e?.code !== 'WL_NEWER_FORMAT') throw e;
        return { stdout: JSON.stringify({ systemMessage: `${newerFormatReason(stopFailure(e)?.version ?? '?')} (${through}; nothing was recorded.)` }), kind: 'yield' };
      }
    }
    return { stdout: JSON.stringify({ systemMessage: `${reason} (${through}; nothing was recorded.)` }), kind: 'yield' };
  }
  return { stdout: JSON.stringify({ decision: 'block', reason, systemMessage: reason }), kind: 'block' };
}

/**
 * A turn the repeat guard let end while the ledger couldn't be used is kept beside the ledger
 * (holds/yields.json), since nothing could be written to it; the next session start moves it into
 * the ledger's count and shows it to the owner, and the one after that cleans it (sessionStartHook).
 */
const heldYieldsFile = (p) => path.join(p.dir, 'holds', 'yields.json');
/** What makes a yield the same one: taken into the ledger once by it, and dropped from the file by it. */
const yieldKey = (y) => `${y?.at}|${y?.session}|${y?.items}`;
const YIELDS_LISTED = 10; // the turns the session start's message names; the rest are counted
const YIELDS_TAKEN_MAX = 500; // the yields one session start shows, and the keys the ledger keeps of them (the rest: said, and next time)
/**
 * The file's entries: {list, bad}. No file is no entries. A file that is there and can't be read,
 * or does not hold a list as wl writes it, is `bad` (why), with no entries: it may hold turns
 * nobody checked, so it is never read as "none", and never written over (WP-15/R10).
 */
function readHeldYields(p) {
  let raw;
  try { raw = fs.readFileSync(heldYieldsFile(p), 'utf8'); } catch (e) {
    return e?.code === 'ENOENT' ? { list: [], bad: '' } : { list: [], bad: `can't be read (${e?.code ?? 'unknown error'})` };
  }
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? { list, bad: '' } : { list: [], bad: 'does not hold a list of turns, as wl writes it' };
  } catch { return { list: [], bad: 'is not valid JSON (cut short, or edited)' }; }
}
/**
 * Replace holds/yields.json by `next(its entries)` (none left: the file is removed). It is ledger
 * data: the next session start reads it into the ledger. So:
 * - all of it runs holding holds/yields.lock (WP-14/R13): one writer at a time reads the file,
 *   changes it and replaces it. A lock not taken in about a second is no write (thrown, logged).
 *   A writer that ignores the lock is another wl version's, which the format check is for;
 * - the format is confirmed strictly (WP-14/R12), and nothing is read between that confirmation
 *   and the rename or the removal (WP-14/R14): a newer format (WL_NEWER_FORMAT), or any failure
 *   to confirm, is thrown and nothing is written;
 * - a write is a temporary file renamed into place;
 * - a file that can't be read or parsed is never written over (thrown).
 */
function replaceHeldYields(p, next) {
  return withLockAt(p, path.join(p.dir, 'holds', 'yields.lock'), () => {
    const file = heldYieldsFile(p);
    const read = readHeldYields(p);
    if (read.bad) throw new WlError(`${file} ${read.bad}; it was left as it is, and nothing was added to it`);
    const out = next(read.list);
    const tmp = out.length ? `${file}.${process.pid}.tmp` : null;
    if (tmp) fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    try { confirmFormat(p, { strict: true }); } catch (e) {
      if (tmp) fs.rmSync(tmp, { force: true });
      throw e;
    }
    if (tmp) fs.renameSync(tmp, file);
    else try { fs.unlinkSync(file); } catch (e) { if (e?.code !== 'ENOENT') throw e; } // one call: rmSync looks at the file first
  });
}
function noteHeldYield(p, session, why) {
  if (!p) return; // no ledger directory found: the Stop's own message is all the owner sees
  const entry = { at: new Date().toISOString(), session, items: `its work was not checked (${why})` };
  try { replaceHeldYields(p, (list) => [...list, entry]); } catch (e) {
    if (e?.code === 'WL_NEWER_FORMAT') throw e; // thrown to the caller, nothing written (WP-14/R10)
    // not written (the format could not be confirmed, the file can't be read, or it kept changing):
    // logged, and the Stop's own message already showed the yield
    logError(p, 'stop: holds/yields.json', e);
  }
}

/** A ledger in a newer format than this wl knows: held (heldStop), saying what fixes it. */
const newerFormatReason = (version) => `wl: ${newerFormatSaid(version)}; update wl or stop older sessions. Until then nothing is recorded, so tell the owner before you stop.`;
function newerFormatStop(p, input, version) {
  return heldStop(p, input, `format-${version}`, newerFormatReason(version), { newer: true });
}

const CONTEXT_EVENT = { 'session-start': 'SessionStart', prompt: 'UserPromptSubmit', answer: 'PostToolUse' };
/**
 * Any hook on a ledger in a newer format than this wl knows (WP-14/R5), before its handler: nothing
 * is read from the ledger, no git runs and nothing is written: no metric line and no errors.log
 * entry either (WP-14/R6; the Stop's own count of its holds, holds/, is the one exception: an
 * unchanged hold is let through by it). The Stop holds (newerFormatStop);
 * a log-only hook stays silent; every other hook says why it records nothing, to the owner and,
 * where the event carries context, to Claude. A subagent's stop holds nothing: whose worktree is
 * whose is read from the ledger's sessions, which this wl can't judge. The ledger-folder guard is
 * not asked (runHook): it reads no ledger, and the folder is the ledger's in any format.
 */
function newerFormatHook(event, p, input, version) {
  if (event === 'stop') return newerFormatStop(p, input, version);
  if (QUIET.has(event)) return { stdout: '', kind: 'newer-format' };
  const lost = event === 'prompt' ? ' This message was not captured: tell the owner.' : event === 'subagent-stop' ? ' This subagent\'s worktree was not looked at.' : '';
  const text = `wl: ${newerFormatSaid(version)}; update wl (every installed copy, before any new session) or stop older sessions. Until then nothing is recorded.${lost}`;
  return { stdout: CONTEXT_EVENT[event] ? hookOut(CONTEXT_EVENT[event], text, text) : JSON.stringify({ systemMessage: text }), kind: 'newer-format' };
}

// lib/store.js and lib/budget.js on a ledger another writer holds, a hook out of time, or a git
// that did not answer in time when the ledger was looked for (where wl can't be sure, it blocks)
const BUSY = /the ledger is locked|out of time: the [\w ]*budget ended|could not commit the ledger after|git did not answer in time/;
const BUSY_CODES = new Set(['WL_BUSY', 'WL_OUT_OF_TIME', 'WL_COMMIT_RETRIES', 'WL_CANT_TELL']); // WL_CANT_TELL (WP-15/R7): the ledger could not be found or trusted; held the same way

/**
 * How a Stop treats a failure: {kind: 'newer', version} for a ledger in a newer format,
 * {kind: 'busy'} for a ledger another writer holds, a hook out of time, or a git that did not
 * answer in time when the ledger was looked for (wl can't be sure, so it holds), or null for
 * anything else (a genuine failure, which stays visible and fails open). Matched by the error's
 * code (lib/store.js, lib/budget.js); the words are only a fallback for an error raised without
 * one (the git timeout has none).
 */
export function stopFailure(err) {
  if (!(err instanceof WlError)) return null;
  const msg = String(err.message ?? '');
  if (err.code === 'WL_NEWER_FORMAT' || NEWER_FORMAT.test(msg)) {
    const m = NEWER_FORMAT.exec(msg);
    return { kind: 'newer', version: m ? Number(m[1]) : null };
  }
  if (BUSY_CODES.has(err.code) || BUSY.test(msg)) return { kind: 'busy' };
  return null;
}
/** The ledger was busy (or the hook ran out of time for it): held (heldStop), not failed open. */
function busyStop(p, input, err) {
  // its count is a write in holds/: on a ledger that became newer meanwhile, the newer-format hold answers (WP-14/R8)
  try { if (p) confirmFormat(p); } catch (e) {
    if (e?.code === 'WL_NEWER_FORMAT') return newerFormatStop(p, input, stopFailure(e)?.version ?? '?');
  }
  const reason = err.code === 'WL_CANT_TELL'
    ? `wl: ${clip(mask(err.message), 400)}. Nothing was recorded and this turn was not checked: fix that or tell the owner, then stop again.`
    : `wl: ledger busy: ${clip(mask(err.message), 200)}. Nothing was recorded, so stop again (in a moment).`;
  return heldStop(p, input, 'busy', reason);
}

/**
 * close's evidence predicate (lib/evidence.js evidenceProblem): why a requirement marked verified
 * would not satisfy close on the tree `current` ('' when it would), so the Stop holds what close
 * refuses. Where that export is not there yet, the same checks close made inline.
 */
function evidenceProblemOf(req, current) {
  if (typeof evidence.evidenceProblem === 'function') return evidence.evidenceProblem(req, current);
  if (req.state !== 'verified') return '';
  const ev = evidence.satisfiedEvidence(req);
  if (!ev) return `no evidence for its current contract (v${req.contract_v ?? 1})`;
  if (ev.how !== 'tested') return '';
  if (!ev.run?.tree) return 'its passing check ran on an unknown tree; verify it again in a git checkout';
  if (!current?.tree) return `this checkout's tree is unknown (${current?.error ?? 'not a git checkout'})`;
  if (ev.run.tree !== current.tree) return 'stale: the code changed since its check ran';
  return '';
}
/** This session's open packages hold a requirement verified by a passing check: the Stop needs the tree. */
function testedHere(L, session) {
  return L.packages.some((pk) => pk.owner.session === session && PKG_OPEN.includes(pk.state)
    && pk.requirements.some((r) => r.mandatory && r.state === 'verified' && evidence.satisfiedEvidence(r)?.how === 'tested'));
}

function stopHook(input, { env, p, wl, moved = false }) {
  const ctx = hookCtx(input, env);
  const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : undefined;
  // the session's scheduled wakeups (CronCreate); older hosts send none
  const crons = Array.isArray(input.session_crons) ? input.session_crons : undefined;
  // the tree close would compare against, read once: before the lock when a passing check or a review is
  // at stake then, else under it if one turns out to be (the ledger can change while the Stop waits: WP-2/R26)
  const L0 = readLedger(p);
  const due = reviewDue(L0, ctx.session);
  // `moved`: this folder is outside git and the ledger is its git project's, so a package due for its review
  // can't be judged here, and is held for it (WP-21/R2)
  const reads = evidence.stopStates(due, input.cwd, { exclude: [p.dir], current: testedHere(L0, ctx.session) || due.length ? gitTree(input.cwd, { exclude: [p.dir] }) : null, gitLedger: moved });
  const evidenceProblem = (r) => evidenceProblemOf(r, reads.current() ?? (evidence.satisfiedEvidence(r)?.how === 'tested' ? reads.tree() : null));
  // a consequential package with nothing left but its independent review (WP-2/R10): its state, read before
  // the lock for the packages due then, and settled under it (reads.settle, below; R26)
  const consequential = reads.consequential;
  const d = write(p, (L) => {
    const { pred } = touch(L, ctx, input, env, p);
    const sessions = [ctx.session, ...pred.map((x) => x.session)];
    let sw = reconcile(L, ctx, waitingOnOwner(L, ctx, tasks));
    // owner bytes that arrived while this Stop read are read too (within the budget); the size and
    // the end of each file are checked again until they hold still, and once more before allowing
    const readAgain = () => {
      sw = mergeSweep(sw, reconcile(L, ctx, waitingOnOwner(L, ctx, tasks)));
      for (const x of pred) x.sw = mergeSweep(x.sw, reconcileSession(L, ctx, { session: x.session }));
      adoptLateAsks(L, ctx);
    };
    for (let i = 0; i < 2 && grewSince(L, sessions); i++) readAgain();
    // a hook capture the transcript has passed without recording it: shown, and never authoritative
    const flagged = flagUnconfirmed(L, ctx);
    const flagNote = flagged.length ? `wl: ${flagged.map((a) => a.id).join(', ')} ${flagged.length === 1 ? 'was' : 'were'} captured by a hook, but ${flagged[0].receipt ? 'no hook-output event in this session\'s transcript carries the receipt' : 'no matching owner message is in this session\'s transcript'}, so ${flagged.length === 1 ? 'it' : 'they'} can't authorise anything (forged hook input, or a lost transcript write; wl status --asks)` : '';
    // the review states the gate judges by, settled on the ledger as it is under the lock (WP-2/R26)
    reads.settle(L, ctx.session);
    // never an allow while owner events may be unread
    const decide = (growing) => {
      const unread = unreadItems(L, ctx, [{ session: ctx.session, sw }, ...pred], { named: input.transcript_path, env, ledgerDir: p.dir, growing });
      return stopGate(L, ctx, { stopHookActive: !!input.stop_hook_active, backgroundTasks: tasks, sessionCrons: crons, wl, mark: pinnedSize(L, ctx), unread, evidenceProblem, consequential });
    };
    let r = decide(grewSince(L, sessions));
    for (let i = 0; i < 2 && r.action !== 'block' && grewSince(L, sessions); i++) {
      // the file grew while the gate decided: what arrived is read, and the gate decides again
      readAgain();
      const again = decide(i === 1 && grewSince(L, sessions));
      r = { ...again, systemMessage: joinNotes(r.systemMessage, again.systemMessage) };
    }
    return { action: r.action, reason: r.reason, systemMessage: joinNotes(r.systemMessage, unreadableNote(sw), flagNote) };
  });
  // the ledger is usable again: a count kept for holds while it was not starts over
  if (mayWrite(p)) try { fs.rmSync(holdFile(p, ctx.session), { force: true }); } catch { /* none */ }
  writeReport(p, input, env);
  if (d.action === 'block') return { stdout: JSON.stringify({ decision: 'block', reason: d.reason, ...(d.systemMessage ? { systemMessage: d.systemMessage } : {}) }), kind: 'block' };
  if (d.systemMessage) return { stdout: JSON.stringify({ systemMessage: d.systemMessage }), kind: d.action };
  return { stdout: '', kind: 'allow' };
}

/**
 * The eval's graders read report.json (lib/report.js), wl's own account of what is verified on
 * the current contract and tree, written at every stop when EVAL_WL_REPORT (or WL_REPORT) is
 * set, and only for a ledger under a marked test harness (the eval scaffold marks its sandbox).
 */
function writeReport(p, input, env) {
  if (env.EVAL_WL_REPORT !== '1' && env.WL_REPORT !== '1') return;
  if (!harnessRootOf(p.dir)) return;
  try {
    const L = readLedger(p);
    const current = gitTree(input.cwd, { exclude: [p.dir] });
    confirmFormat(p); // git ran since the read (WP-14/R8)
    fs.writeFileSync(path.join(p.dir, 'report.json'), JSON.stringify(report(L, current), null, 2) + '\n', { mode: 0o600 });
  } catch (e) { logError(p, 'report', e); }
}

const IMPORT_SOURCES = new Set(['review-page', 'in-app']);

/**
 * wl hook import: records from the owner's other channels (the review page, in-app
 * feedback), piped in by a project's own hook script as
 * {session_id, cwd, hook_event_name, records: [{source, ref, text}]}. Each needs a
 * stable ref; a record imported here is hook-captured, so its words can authorise once the
 * transcript records this hook's output with its receipt. A record already captured in this
 * session and not confirmed yet (for example by the agent running this command itself) has
 * its receipt printed again, so the host's record of a real hook's output still confirms it.
 */
function importHook(input, { env, p, wl }) {
  const ctx = hookCtx(input, env);
  const records = Array.isArray(input.records) ? input.records : null;
  if (!records) throw new WlError('wl hook import needs "records": [{source, ref, text}]');
  const res = write(p, (L) => {
    touch(L, ctx, input, env, p, undefined, LIGHT);
    const mark = pinnedSize(L, ctx);
    const got = [];
    const again = [];
    const bad = [];
    for (const r of records) {
      if (!r || !IMPORT_SOURCES.has(r.source) || !r.ref || typeof r.text !== 'string' || !r.text.trim()) { bad.push(r?.ref ?? '?'); continue; }
      // confirmed only when the host records this hook's output (with the receipt) in the transcript
      const receipt = `wl-import:${crypto.createHash('sha256').update(`${r.source}\0${r.ref}\0${r.text}`).digest('hex').slice(0, 12)}`;
      const { ask, dup } = addAsk(L, ctx, { text: r.text, source: r.source, ref: String(r.ref), status: 'unsorted', capture: 'hook', receipt, mark });
      if (!dup) {
        // when the owner wrote it: the record's own time, if it carries a valid one that is not in
        // the future. Documented limit: a record without one counts as said when it was imported,
        // so an old record imported late reads as new; the importer should send each record's time.
        const own = typeof r.at === 'string' ? Date.parse(r.at) : NaN;
        if (Number.isFinite(own) && own <= ctx.now) ask.at = new Date(own).toISOString();
        ask.similar = similarItems(L, ask.text, { excludeId: ask.id });
        got.push(ask);
      } else if (!ask.confirmed && ask.receipt && ask.session === ctx.session) {
        again.push(ask);
      }
    }
    return { got, again, bad };
  });
  const parts = [];
  if (res.got.length) parts.push(`wl: imported ${res.got.length} record${res.got.length === 1 ? '' : 's'} from the owner's other channels as ${res.got.map((a) => `${a.id} (${a.status}, receipt ${a.receipt})`).join(', ')}; the Stop gate counts ${res.got.length === 1 ? 'it' : 'them'} as open until sorted (${wl} sort A-n …).`);
  if (res.again.length) parts.push(`${res.got.length ? '' : 'wl: '}already captured, not yet confirmed: ${res.again.map((a) => `${a.id} (${a.status}, receipt ${a.receipt})`).join(', ')}.`);
  if (res.bad.length) parts.push(`${res.bad.length} record${res.bad.length === 1 ? '' : 's'} skipped: each needs source review-page|in-app, a ref and text.`);
  const text = parts.join(' ');
  if (!text) return { stdout: '', kind: 'silent' };
  const ev = input.hook_event_name;
  const stdout = ['UserPromptSubmit', 'SessionStart', 'PostToolUse'].includes(ev) ? hookOut(ev, text) : JSON.stringify({ systemMessage: text });
  return { stdout, kind: 'import' };
}

// ---------- InstructionsLoaded: which instruction files loaded (WP-4/R9) ----------
//
// Claude Code fires InstructionsLoaded for each CLAUDE.md or .claude/rules/*.md file it loads into a
// session's context (at session start; later, when the agent reaches a nested CLAUDE.md or a rule's
// `paths:` match; again after a compaction) and for each file one imports, with the file's path
// (file_path) and why it loaded (load_reason). It can't block, and the host discards its output (the
// hooks reference, read 30 Nov 2026). So this hook only logs: runHook writes its record as the run's
// line in metrics.jsonl, {at, event: 'instructions', ms, work_ms, result, session, file_path,
// load_reason}. It never reads, locks or writes the ledger, prints nothing, and a failure goes to
// errors.log only. Since v2.1.346 the host also fires it when Claude reads an AGENTS.md directly
// (the hooks reference, read 17 Dec 2026); before, only for one that a CLAUDE.md imports or that
// CLAUDE.md links to. rulesNotLoaded counts such a record like any other: by the file it names, links
// followed.

const PATH_MAX = 4096; // a longer file_path is recorded cut

function instructionsHook(input, { env }) {
  const file = typeof input.file_path === 'string' ? input.file_path : '';
  if (!file) throw new WlError('the InstructionsLoaded input has no file_path');
  const reason = typeof input.load_reason === 'string' ? input.load_reason.slice(0, 40) : null;
  return { stdout: '', kind: 'logged', metric: { session: hookCtx(input, env).session, file_path: file.slice(0, PATH_MAX), load_reason: reason } };
}

const RULES_FILE = path.join('rules', 'engineering.md');
/** A file's real path, or the path itself (resolved) where it can't be read. */
function realOr(file) {
  try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}
/** Where a link points, followed to its end (its first hop, when that end is missing); null for a file that is not a link. */
function linkTarget(file) {
  try { if (!fs.lstatSync(file).isSymbolicLink()) return null; } catch { return null; }
  try { return fs.realpathSync(file); } catch { /* a broken link */ }
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)); } catch { return null; }
}
/** The checkouts of the repository at `dir`, as `git worktree list` names them (real paths); none outside git. */
function checkoutsOf(dir) {
  const list = (z) => spawnSync('git', ['worktree', 'list', '--porcelain', ...(z ? ['-z'] : [])], {
    cwd: dir, encoding: 'utf8', timeout: timeoutFor(10000), stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  let r = list(true);
  let sep = '\0';
  if (r.status !== 0) { r = list(false); sep = '\n'; } // a git older than 2.36 has no -z
  if (r.status !== 0 || !r.stdout) return [];
  return r.stdout.split(sep).filter((f) => f.startsWith('worktree ')).map((f) => realOr(f.slice('worktree '.length)));
}

/**
 * wl status's note on the owner's rules (WP-4/R9): {files}, the rules named for the note, when this
 * session's InstructionsLoaded records show none of them loaded; null when there is nothing to say.
 * The rules: rules/engineering.md at the root of the checkout wl runs in, and the file that a
 * CLAUDE.md or AGENTS.md link there, or ~/.claude/CLAUDE.md (what install.sh --user links), points to.
 * A record counts when the file it names, links followed, is one of them, or is the
 * rules/engineering.md at the root of another of this repository's checkouts, as `git worktree list`
 * names them (a subagent in its own worktree runs wl under its parent session's id, whose records name
 * the parent checkout's copy). Any other rules/engineering.md (another project's, a copy nested in a
 * checkout) doesn't count (WP-4/R12). Nothing is said for a session the hooks never saw (wl status
 * from a terminal runs as "manual"), nor where no such file exists. A session that started before the
 * hook was wired has no records, so it gets the note too.
 */
export function rulesNotLoaded(L, p, session, { cwd = process.cwd(), env = process.env } = {}) {
  if (!session || !L.sessions?.[session]?.attended) return null;
  try {
    const root = realOr(evidence.gitHead(cwd).worktree);
    const home = env.HOME ? realOr(env.HOME) : null;
    const want = new Set();
    if (fs.existsSync(path.join(root, RULES_FILE))) want.add(realOr(path.join(root, RULES_FILE)));
    const links = [path.join(root, 'CLAUDE.md'), path.join(root, 'AGENTS.md'), path.join(root, '.claude', 'CLAUDE.md')];
    if (home) links.push(path.join(home, '.claude', 'CLAUDE.md'));
    for (const f of links) {
      const t = linkTarget(f);
      if (t) want.add(t);
    }
    if (!want.size) return null;
    // what a record may name: those files, and the copy at the root of each of this repository's checkouts
    const counts = new Set(want);
    for (const wt of checkoutsOf(root)) counts.add(realOr(path.join(wt, RULES_FILE)));
    const records = readMetrics(p);
    if (records.unread) throw new WlError(records.unread); // the record may be in the part that can't be read: no note
    for (const m of records) {
      if (m?.event !== 'instructions' || m.session !== session || typeof m.file_path !== 'string' || !m.file_path) continue;
      if (counts.has(realOr(m.file_path))) return null;
    }
    const name = (f) => {
      if (f.startsWith(root + path.sep)) return path.relative(root, f);
      if (home && f.startsWith(home + path.sep)) return `~/${path.relative(home, f)}`;
      return f;
    };
    return { files: [...want].map(name) };
  } catch (e) {
    logError(p, 'status: rules note', e); // a note never breaks wl status
    return null;
  }
}

// ---------- ConfigChange: a log of settings changes (WP-5/R10) ----------
//
// Claude Code fires ConfigChange when a settings file, a managed policy file or a skill file changes
// during a session, with `source` (user_settings, project_settings, local_settings, policy_settings,
// skills) and, optionally, `file_path` (https://code.claude.com/docs/en/hooks#configchange, read
// 2 Dec 2026). Exit code 2 or `decision: "block"` would keep the change from applying, and the host
// discards any message. So this hook only logs: runHook writes its record as the run's line in
// metrics.jsonl, {at, event: 'config-change', ms, work_ms, result, session, source, file_path,
// wl_hooks?}. It never reads, locks or writes the ledger, prints nothing, and a failure goes to
// errors.log only.
// wl_hooks, for a settings file: {present, missing, off}. `present`: wl's hook events found in the
// changed file. `missing`: those found in none of the session's user, project and local settings
// files (the event gives no before-state, so one file can't say whether wl's hooks lived in it; none
// when the hooks come from the plugin, which the host marks with CLAUDE_PLUGIN_ROOT). `off`: the
// changed file sets disableAllHooks. Not seen: hooks that only a managed policy or --settings supplies.
// An event that filters by tool counts only while its matchers still cover the tools wl needs it for
// (WL_TOOLS, WP-13/R14): a PreToolUse group narrowed to `Read` keeps wl's command and no longer runs it
// for an edit. The tools may be spread over several groups and several settings files.

const WL_HOOKS = {
  SessionStart: 'session-start', UserPromptSubmit: 'prompt', PostToolUse: 'answer', Stop: 'stop', InstructionsLoaded: 'instructions', ConfigChange: 'config-change',
  SubagentStop: 'subagent-stop', PreToolUse: 'pre-tool-use', StopFailure: 'stop-failure', // the nine that scripts/settings-hooks.mjs wires
};
// the tools each of those must run for: the ledger-folder guard on the editing tools, the owner's answers
const WL_TOOLS = { PreToolUse: ['Edit', 'Write', 'NotebookEdit'], PostToolUse: ['AskUserQuestion'] };
const SETTINGS_SOURCES = ['user_settings', 'project_settings', 'local_settings'];
const SETTINGS_MAX = 4 * 1024 * 1024; // a larger settings file is not read

/** A settings file as an object; {} when it is missing, too large, or not a JSON object. */
function readSettings(file) {
  try {
    if (fs.statSync(file).size > SETTINGS_MAX) return {};
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch { return {}; }
}
/**
 * Whether a hook group's `matcher` runs it for `tool`, as the host reads one
 * (https://code.claude.com/docs/en/hooks, "Matcher patterns", read 2 Dec 2026): omitted, "" or "*"
 * matches every tool; one of only letters, digits, _, -, spaces, commas and | is an exact name or a
 * list of them; anything else is a JavaScript regular expression, unanchored. One wl can't read
 * (not a string, not a regular expression) matches nothing.
 */
function matcherCovers(matcher, tool) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  if (typeof matcher !== 'string') return false;
  if (/^[A-Za-z0-9_\- ,|]*$/.test(matcher)) return matcher.split(/[|,]/).some((m) => m.trim() === tool);
  try { return new RegExp(matcher).test(tool); } catch { return false; }
}
/** What `ev` must cover: its tools as 'PreToolUse:Edit', or the event alone where it filters by none. */
const needsOf = (ev) => (WL_TOOLS[ev] ? WL_TOOLS[ev].map((t) => `${ev}:${t}`) : [ev]);
/**
 * What settings object `s` wires to a wl command (wl hook <event>; for Stop, the guard too): each of wl's
 * hook events, and for one that filters by tool each tool its groups' matchers cover ('PreToolUse:Edit').
 */
function wlCoverIn(s) {
  const hooks = s.hooks && typeof s.hooks === 'object' ? s.hooks : {};
  const out = new Set();
  for (const ev of Object.keys(WL_HOOKS)) {
    const re = new RegExp(`\\bwl["']?\\s+hook\\s+${WL_HOOKS[ev]}(?![\\w-])${ev === 'Stop' ? '|\\bwl-stop-guard\\b' : ''}`);
    for (const g of Array.isArray(hooks[ev]) ? hooks[ev] : []) {
      if (!(Array.isArray(g?.hooks) ? g.hooks : []).some((x) => typeof x?.command === 'string' && re.test(x.command))) continue;
      if (!WL_TOOLS[ev]) out.add(ev);
      else for (const t of WL_TOOLS[ev]) if (matcherCovers(g.matcher, t)) out.add(`${ev}:${t}`);
    }
  }
  return out;
}
/** wl's hook events that `cover` (wlCoverIn, of one file or of several together) wires in full. */
const wlEventsOf = (cover) => Object.keys(WL_HOOKS).filter((ev) => needsOf(ev).every((k) => cover.has(k)));

function configChangeHook(input, { env }) {
  const source = typeof input.source === 'string' ? input.source.slice(0, 40) : null;
  const file = typeof input.file_path === 'string' && input.file_path ? input.file_path.slice(0, PATH_MAX) : null;
  const metric = { session: hookCtx(input, env).session, source, ...(file ? { file_path: file } : {}) };
  if (file && SETTINGS_SOURCES.includes(source)) {
    const changed = readSettings(file);
    const cover = wlCoverIn(changed);
    const present = wlEventsOf(cover);
    // the session's other settings files: the project's beside a project file, else under the project folder
    const claudeDir = source === 'user_settings' ? path.join(env.CLAUDE_PROJECT_DIR || input.cwd, '.claude') : path.dirname(file);
    const userDir = env.CLAUDE_CONFIG_DIR || (env.HOME ? path.join(env.HOME, '.claude') : null);
    const others = [path.join(claudeDir, 'settings.json'), path.join(claudeDir, 'settings.local.json'), ...(userDir ? [path.join(userDir, 'settings.json')] : [])]
      .filter((f) => path.resolve(f) !== path.resolve(file));
    // across the session's files: each tool may be covered in another one
    for (const f of others) for (const k of wlCoverIn(readSettings(f))) cover.add(k);
    const found = new Set(wlEventsOf(cover));
    const missing = env.CLAUDE_PLUGIN_ROOT ? [] : Object.keys(WL_HOOKS).filter((ev) => !found.has(ev));
    metric.wl_hooks = { present, missing, off: changed.disableAllHooks === true };
  }
  return { stdout: '', kind: 'logged', metric };
}

/**
 * wl status's note on a settings change (WP-5/R10): {file, at, missing, off} when the last settings
 * change recorded in this session left wl's hooks removed or switched off, the first time it is asked
 * about that change; null otherwise. A later change that leaves them in place ends it.
 */
export function hooksChanged(p, session, env = process.env) {
  if (!session) return null;
  try {
    let last = null;
    for (const m of readMetrics(p)) {
      if (m?.event === 'config-change' && m.session === session && m.wl_hooks && typeof m.wl_hooks === 'object') last = m;
    }
    if (!last) return null;
    const missing = Array.isArray(last.wl_hooks.missing) ? last.wl_hooks.missing.filter((x) => Object.hasOwn(WL_HOOKS, x)) : [];
    const off = last.wl_hooks.off === true;
    if (!missing.length && !off) return null;
    if (!firstTime(['hooks-changed', session, String(last.at), p.dir], env)) return null;
    return { file: String(last.file_path ?? ''), at: String(last.at ?? ''), missing, off, all: missing.length === Object.keys(WL_HOOKS).length };
  } catch (e) {
    logError(p, 'status: hooks note', e); // a note never breaks wl status
    return null;
  }
}

// ---------- SubagentStop: a subagent's uncommitted files (WP-8/R2, WP-10/R18) ----------
//
// Claude Code fires SubagentStop when a subagent has finished responding, with stop_hook_active,
// agent_id, agent_type, agent_transcript_path (the subagent's own transcript, in the session's
// subagents/ folder) and last_assistant_message; `decision: "block"` with a `reason` keeps the
// subagent running, with the reason as its next instruction
// (https://code.claude.com/docs/en/hooks#subagentstop, read 2 Dec 2026). The Stop gate never sees a
// subagent, so this hook holds one for one thing: uncommitted files left in its own worktree.
// Once: the reference states no continuation cap for SubagentStop and onFailure has no effect on
// it, so wl keeps its own count (holds/subagents.json beside the ledger) and the next stop in a row
// goes through whatever the host says of stop_hook_active. Where that count can't be kept, nothing
// is blocked. It never writes the ledger.
// - The worktree: the reference doesn't say whether cwd is the subagent's worktree. Seen on
//   v2.1.330 (undocumented): agent-<id>.meta.json beside the transcript carries {worktreePath,
//   spawnedWithWorktree}, and each transcript line carries the subagent's cwd. Those are tried
//   first, then cwd. Only a linked worktree counts, and (unless the meta file names it) only one
//   that is not the parent session's own: a subagent sharing its parent's checkout is never held
//   for the owner's or the parent's files. The run's metric line records cwd_is_worktree.
// - The report is recorded on the metric line and nothing is held for it (the owner cut the
//   empty-report block: A-50), and nothing waits for it. Since v2.1.271 a subagent with the
//   SubagentHandback tool delivers its report in that call, and last_assistant_message is only
//   its closing text, so the read of the transcript looks for the call too; a transcript that
//   "is written asynchronously and may lag" can make a late report read as empty, and one that
//   can't be read leaves it unknown.
// - One more look for the worktree (WP-10/R22). The transcript's lag can hide the worktree too:
//   with no meta file yet, the hook's cwd the parent's checkout, and the worktree's cwd not in
//   the transcript at the first read, the dirty worktree was let go (the wait for a report used
//   to give a second read by accident). So when the meta file is missing, no worktree was found
//   and the transcript could be read, the hook waits once, WORKTREE_WAIT_MS at most and never
//   past the hook's budget, reads the transcript and the meta file once more, then decides. A
//   meta file that is there is the host's own record, whether or not it names a worktree and
//   whether or not it can be parsed yet: no wait. No transcript to read: no wait.
//   The cost falls on a subagent that has neither a meta file nor a worktree: one wait per stop.
//   The metric line records worktree_wait_ms (0 where nothing was waited for).
// - Whether the meta file is there is decided by the read of it (ENOENT is absent), never asked
//   separately (WP-10/R24).
// - What the hook can't establish in time holds the subagent once (WP-10/R26). Two things can stay
//   unknown: the subagent's own worktree, when a rev-parse gave no answer (it did not answer in
//   time, was killed, or could not start), and that worktree's files, when git status did not
//   answer in time or failed. Either was let go before, the first with `uncommitted: 0` on the
//   metric line. Now the subagent is held once, told that wl couldn't check its worktree for
//   uncommitted files in time and to check git status itself, commit and finish again; the second
//   stop goes through as for any hold, and the metric line records uncommitted: null and
//   uncommitted_unknown with why. A subagent known to have no worktree of its own is never held:
//   its meta file says spawnedWithWorktree false, or every rev-parse answered and none found a
//   linked worktree that is not its parent's. A rev-parse that exits non-zero has answered (not a
//   git checkout), except in the worktree the meta file names (WP-10/R28, below). One that could
//   not start (no git on PATH) is unknown; wl needs git to find its ledger, so in practice that
//   case never reaches this hook.
//   This replaced the time round 24 reserved for git after the wait, and the skipped second look
//   with its metric field: with unknown held, how the budget is split decides nothing. The wait is
//   scaled to what is left of the budget (timeoutFor), every git call after it too, and a call
//   that then gets too little time is unknown like any other.
// - A rev-parse that fails in the worktree the meta file names is unknown too (WP-10/R28): the host
//   said that folder is the subagent's worktree, so git exiting non-zero there (128, or anything
//   else) establishes nothing about its files, and was recorded as `uncommitted: 0`. Held once,
//   with git's failure as the reason. Where no meta file names a worktree, a non-zero exit stays
//   an answer: the folder is not a checkout, so the subagent has no worktree there.
// - Two guards keep a hold from repeating (WP-10/R28). The first guard is the host's own flag:
//   the stop that follows a block arrives with stop_hook_active true, and the hook yields on it.
//   The holds file (holds/subagents.json) is the second guard, for a host that does not send the
//   flag. A hold that can't be saved (holds/ unwritable) still holds the first stop: it was let
//   through silently before, and the warning was lost. That case then depends on stop_hook_active
//   alone: a host that neither sends the flag nor leaves holds/ writable would be held at every
//   stop while its worktree stays dirty or unknown.
// - A newer-format refusal from the reader passes through (WP-14/R7): the parent lookup reads the
//   ledger, and a newer wl can commit between the check before the handler and that read. The
//   hook's newer-format path then answers (newerFormatHook): nothing held, nothing written.
// - The format is confirmed again after the git calls, right before the hook holds or writes
//   (WP-14/R8): a worktree the meta file names is found without the ledger being read at all, and
//   on either path a newer wl can commit during git status. Refused there, the hook answers as
//   for any newer ledger: nothing held, no hold saved, no metric line.
// - A worktree the meta file names whose directory can't be checked is unknown too (WP-10/R30):
//   statSync failing with EACCES or on a link that loops, or a path that is not a directory, was
//   taken as "no worktree" and recorded as `uncommitted: 0`. Held once, with that as the reason.
//   A named directory that no longer exists (ENOENT) is no worktree, and never held: a removed worktree holds nothing to commit.
//   Where no meta file names the folder, one that can't be looked at stays no worktree, as before.
// - Claude Code's internal agents (prompt suggestions, /btw) arrive with an empty agent_type when
//   the session runs without --agent: never held.

const SUBAGENT_TAIL = 4 * 1024 * 1024; // the end of the transcript that is read
const WORKTREE_WAIT_MS = 300; // the one wait before a second look for the worktree (see above)
const GIT_CALL_MS = 5000; // one git call of this hook: at most this, and never past the hook's budget (timeoutFor)
const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };
const FILES_NAMED = 5;
const HOLDS_KEPT = 200;
const subagentHoldsFile = (p) => path.join(p.dir, 'holds', 'subagents.json');
const blank = (s) => typeof s !== 'string' || !s.trim();

/** The end of a subagent's transcript: {handback, cwd} (the last SubagentHandback message, the last cwd a line names); {failed: why} when there is none to read, or it can't be read. */
function agentTranscript(file) {
  if (typeof file !== 'string' || !file) return { failed: 'the host named no transcript of yours' };
  let raw;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, SUBAGENT_TAIL);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      raw = buf.toString('utf8');
      if (len < size) raw = raw.slice(raw.indexOf('\n') + 1); // a line cut at the start
    } finally { fs.closeSync(fd); }
  } catch (e) { return { failed: e?.code === 'ENOENT' ? 'your transcript is not written yet' : `your transcript can't be read (${e?.code ?? 'unknown error'})` }; }
  let handback = null;
  let cwd = null;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (typeof e?.cwd === 'string' && e.cwd) cwd = e.cwd;
    if (e?.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content) {
      if (b?.type === 'tool_use' && b.name === 'SubagentHandback') handback = typeof b.input?.message === 'string' ? b.input.message : '';
    }
  }
  return { handback, cwd };
}

/** What the subagent delivered, from one read of its transcript: 'handback', 'message' (its final message), 'empty', or 'unknown' (no transcript to say); the transcript's cwd; whether it could be read, and why not. */
function reportOf(input) {
  const t = agentTranscript(input.agent_transcript_path);
  const read = !t.failed;
  if (!blank(input.last_assistant_message)) return { report: 'message', cwd: read ? t.cwd : null, read, why: t.failed ?? '' };
  if (!read) return { report: 'unknown', cwd: null, read: false, why: t.failed };
  return { report: blank(t.handback) ? 'empty' : 'handback', cwd: t.cwd, read: true, why: '' };
}

/**
 * The agent's meta file (agent-<id>.meta.json, beside its transcript), by one read of it:
 * {absent, meta}. It is absent when that read says ENOENT (or no transcript path names where it
 * would be), and only then; a file that is there and can't be read or parsed yet is there, with
 * meta null. Nothing asks a second time whether it is there: a file made between a read and such
 * a question was taken as there and never read (WP-10/R24).
 * `unknown`: why a file that is there says nothing (it can't be read, or is not JSON): what it
 * would name is not known, which is never "it names none" (WP-15/R10).
 */
function metaFileOf(input) {
  if (typeof input.agent_transcript_path !== 'string' || !input.agent_transcript_path) return { absent: true, meta: null, unknown: '' };
  let raw;
  try { raw = fs.readFileSync(input.agent_transcript_path.replace(/\.jsonl$/, '') + '.meta.json', 'utf8'); } catch (e) {
    return e?.code === 'ENOENT' ? { absent: true, meta: null, unknown: '' } : { absent: false, meta: null, unknown: `your meta file can't be read (${e?.code ?? 'unknown error'})` };
  }
  try { return { absent: false, meta: JSON.parse(raw), unknown: '' }; } catch { return { absent: false, meta: null, unknown: 'your meta file is not JSON (cut short, or not written yet)' }; }
}

/**
 * One git call of this hook: {out, why, answered}. out is null when git did not say, and why tells
 * which: it did not answer in time, or it failed. answered: git ran to its own end, whatever it
 * said (a non-zero exit is an answer; a timeout, a signal or a git that could not start is none).
 */
function gitSaid(dir, args) {
  const r = spawnSync('git', args, {
    cwd: dir, encoding: 'utf8', timeout: timeoutFor(GIT_CALL_MS), stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (r.status === 0) return { out: r.stdout, why: '', answered: true };
  if (r.error?.code === 'ETIMEDOUT') return { out: null, why: `git ${args[0]} did not answer in time`, answered: false };
  return { out: null, why: `git ${args[0]} failed (${r.error?.code ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`)})`, answered: Number.isInteger(r.status) };
}
/** Why the folder the meta file names can't be checked: '' when it can, null when it is gone (ENOENT). */
function namedDirProblem(dir) {
  try {
    return fs.statSync(dir).isDirectory() ? '' : 'the worktree path the host named is not a directory';
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    return `the worktree folder the host named can't be looked at: ${e?.code === 'ENOTDIR' ? 'part of its path is not a directory (ENOTDIR)' : e?.code ?? 'unknown error'}`;
  }
}
/**
 * The checkout that holds `dir`: {top, linked} (linked: a worktree added to a repository, not its
 * main checkout); null outside git, as git itself answered; {unknown: why} when git gave no answer
 * (WP-10/R26: never taken as "outside git"). `named`: the host named `dir` as a worktree (the meta
 * file), so a git that fails there, with any exit, is no answer either (WP-10/R28), and nor is a
 * folder that can't be looked at (WP-10/R30). A named folder that is gone is {gone: true}: an
 * answer of its own (WP-10/R31), never the null of a lookup that found no checkout.
 */
function checkoutOf(dir, { named = false } = {}) {
  if (typeof dir !== 'string' || !dir) return null;
  if (named) {
    // the folder the host named (WP-10/R30): gone (ENOENT) is no worktree, since a removed worktree
    // holds nothing to commit; any other failure to look at it, or a path that is no directory,
    // establishes nothing about its files
    const why = namedDirProblem(dir);
    if (why === null) return { gone: true };
    if (why) return { unknown: why };
  } else if (!isDir(dir)) return null;
  const { out, why, answered } = gitSaid(dir, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
  if (!answered || (named && out === null)) return { unknown: why };
  const [top, gitDir, common] = (out ?? '').split('\n');
  if (!top || !gitDir || !common) return null;
  return { top: realOr(top), linked: realOr(gitDir) !== realOr(path.resolve(dir, common)) };
}

/**
 * The subagent's own worktree: {top, from}; null when it is known to have none; {unknown: why} when
 * a git that gave no answer leaves that open (WP-10/R26). `meta`: its meta file's content, as
 * metaFileOf read it (null for none). A meta file that says spawnedWithWorktree false is the
 * host's word that it has none: a worktree found all the same still counts, an unknown does not.
 * A meta file that names the worktree decides (WP-10/R31): that folder is the subagent's worktree,
 * can't be checked (unknown), or is no worktree (gone, or no linked worktree). The transcript's
 * and the hook's cwd are asked only when no meta file names one: they could name another checkout,
 * and the subagent would be held for that one's files. `cwdFirst` (the meta file is there and
 * can't be read: WP-15/R13): the hook's own cwd is asked before the transcript's, since only a
 * worktree found by the cwd stands then (subagentStopHook).
 */
function ownWorktree(input, p, transcriptCwd, meta, { cwdFirst = false } = {}) {
  // it names one only with a path to name (WP-10/R32): an empty worktreePath, or one that is no string, names none
  if (meta?.spawnedWithWorktree === true && typeof meta.worktreePath === 'string' && meta.worktreePath) {
    const c = checkoutOf(meta.worktreePath, { named: true });
    if (c?.unknown) return c; // can't tell
    if (c?.linked) return { top: c.top, from: 'meta' };
    return null; // no worktree: the named folder is gone (c.gone), or is no linked worktree. No fallback
  }
  let parent = null; // the parent session's checkout, as its own hooks recorded it
  try { parent = checkoutOf(readLedger(p).sessions?.[String(input.session_id)]?.cwd); } catch (e) {
    if (e?.code === 'WL_NEWER_FORMAT') throw e; // the hook's newer-format path answers, and writes nothing (WP-14/R7)
    /* anything else: not known */
  }
  let unknown = null;
  const asked = [[transcriptCwd, 'transcript'], [input.cwd, 'cwd']];
  for (const [dir, from] of cwdFirst ? asked.reverse() : asked) {
    const c = checkoutOf(dir);
    if (c?.unknown) unknown ??= c;
    else if (c?.linked && parent?.unknown) unknown ??= parent; // a linked worktree, and whether it is the parent's own is not known
    else if (c?.linked && c.top !== (parent?.top ?? null)) return { top: c.top, from };
  }
  return meta?.spawnedWithWorktree === false ? null : unknown;
}

/** The uncommitted and untracked paths in a checkout, as git status names them: {files}, or {files: null, why} when git can't say (never taken as none: WP-10/R24). */
function uncommittedIn(top) {
  const { out, why } = gitSaid(top, ['status', '--porcelain', '-z']);
  if (out === null) return { files: null, why };
  const files = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    files.push(e.slice(3));
    if (/[RC]/.test(e.slice(0, 2))) i += 1; // a rename or copy: its source follows
  }
  return { files, why: '' };
}

function readSubagentHolds(p) {
  try { const o = JSON.parse(fs.readFileSync(subagentHoldsFile(p), 'utf8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}
function writeSubagentHolds(p, holds) {
  const file = subagentHoldsFile(p);
  try {
    const kept = Object.entries(holds).sort((a, b) => String(b[1]).localeCompare(String(a[1]))).slice(0, HOLDS_KEPT);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept)), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

function subagentStopHook(input, { env, p }) {
  const id = typeof input.agent_id === 'string' ? input.agent_id.slice(0, 80) : '';
  const type = typeof input.agent_type === 'string' ? input.agent_type.slice(0, 80) : '';
  const metric = { session: hookCtx(input, env).session, agent_id: id, agent_type: type };
  if (!id || !type) return { stdout: '', kind: 'silent', metric }; // an internal agent, or input that names none
  // one look: the transcript and the meta file, each read once, and the worktree they name
  const look = () => {
    const said = reportOf(input);
    const meta = metaFileOf(input);
    return { said, meta, own: ownWorktree(input, p, said.cwd, meta.meta, { cwdFirst: !!meta.unknown }) };
  };
  let { said, meta, own } = look();
  let waited = 0;
  // What leaves "it has no worktree of its own" open, '' when nothing does (WP-15/R9, R10): no
  // worktree was found, the host's meta file neither names one nor says there is none, and that
  // meta file can't be read or parsed, or the transcript (missing, unreadable, a directory, or
  // not named at all) could not say where the subagent worked. A hook cwd that is itself a linked
  // worktree, not the parent's, was found above, and needs neither file.
  const open = () => {
    const m = meta.meta;
    // a meta file that is there and says nothing could name the worktree (WP-15/R12): one found by
    // the transcript is then another checkout's, perhaps a clean one. Only the hook's own cwd stands
    if (meta.unknown && own?.from !== 'cwd') return meta.unknown;
    if (own || m?.spawnedWithWorktree === false) return '';
    if (m?.spawnedWithWorktree === true && typeof m.worktreePath === 'string' && m.worktreePath) return ''; // it named one, and that decided
    return meta.unknown || (said.read ? '' : said.why);
  };
  if (!own && said.read && meta.absent) {
    // the transcript and the meta file may lag behind the worktree: one more look at both, after one
    // wait, scaled like every git call after it to what is left of the budget. Whatever that leaves
    // too little time to establish is unknown, and held (below): nothing is skipped silently
    waited = timeoutFor(WORKTREE_WAIT_MS);
    pause(waited);
    ({ said, meta, own } = look());
  }
  // open (after the second look, where one was made; a file that is there and can't be read is not
  // read again, and nothing waits for it: WP-10/R22, R24): unknown, held once with the reason, never "0 uncommitted"
  if (open()) own = { unknown: `${open()}, so wl can't tell whether you have a worktree of your own` };
  const { report } = said;
  // what could not be established (WP-10/R26): the subagent's own worktree, when git gave no answer,
  // or that worktree's files, when git status did not answer or failed. Unknown, never clean
  const top = own?.top ?? null;
  const status = own?.unknown ? { files: null, why: own.unknown } : top ? uncommittedIn(top) : { files: [], why: '' };
  const files = status.files ?? [];
  const unknown = status.files ? '' : status.why;
  const here = top ? checkoutOf(input.cwd) : null;
  Object.assign(metric, {
    report, worktree_from: own?.from ?? null, uncommitted: status.files ? files.length : null,
    ...(unknown ? { uncommitted_unknown: unknown } : {}),
    worktree_wait_ms: waited,
    cwd_is_worktree: top && !here?.unknown ? here?.top === top : null, // the open question, answered by each real run
  });
  const holds = readSubagentHolds(p);
  // every git call and every read is done: the ledger's format, by the reader, before anything is
  // decided (WP-14/R8), and again immediately before each write of the holds file (WP-14/R9: a
  // newer format published during the read above went unseen). The metric line has its own
  // confirmation, right before it is appended (runHook)
  confirmFormat(p);
  const save = () => { confirmFormat(p); return writeSubagentHolds(p, holds); };
  const held = Object.hasOwn(holds, id);
  const hold = files.length > 0 || !!unknown;
  if (!hold || input.stop_hook_active || held) {
    if (held) { delete holds[id]; save(); }
    return { stdout: '', kind: hold ? 'yield' : 'silent', metric };
  }
  holds[id] = new Date().toISOString();
  save(); // not saved (holds/ unwritable): held all the same; stop_hook_active lets the next stop through (WP-10/R28)
  if (unknown) {
    const reason = `wl: before you finish: wl couldn't check ${top ? `your worktree ${top}` : 'your worktree'} for uncommitted files in time (${unknown}). Check git status yourself, commit what is yours on your branch, and finish again. This holds you once: the next stop goes through.`;
    return { stdout: JSON.stringify({ decision: 'block', reason }), kind: 'block', metric };
  }
  const named = files.slice(0, FILES_NAMED).map((f) => clip(f, 120)).join(', ');
  const reason = `wl: before you finish, your worktree ${top} has ${files.length} uncommitted file${files.length === 1 ? '' : 's'}: ${named}${files.length > FILES_NAMED ? ` (and ${files.length - FILES_NAMED} more)` : ''}. Commit them on your branch, or remove what isn't needed. This holds you once: if it is wrong, say so in your report and finish again.`;
  return { stdout: JSON.stringify({ decision: 'block', reason }), kind: 'block', metric };
}

// ---------- PreToolUse: Claude's own edits in the ledger folder (WP-8/R2) ----------
//
// Claude Code fires PreToolUse before a tool call, with tool_name and tool_input; for Write and Edit
// "tool_input.file_path is always absolute". `hookSpecificOutput.permissionDecision: "deny"` prevents
// the call, with permissionDecisionReason shown to Claude; exit 0 with no output is no decision
// (https://code.claude.com/docs/en/hooks#pretooluse, read 2 Dec 2026). The ledger is written only
// by wl; an edit outside it was detected (chain.jsonl, wl audit), not prevented. This hook denies
// Claude's own Edit, Write and NotebookEdit on a path inside the session's ledger folder, links
// followed, and on the persistence paths below, and nothing else: no rule on Bash (WP-8/R12 waits on the owner), so a shell can still
// write there and detection stays the backstop. A call it lets through prints nothing and costs
// no git call and no write (preToolCandidate, before anything else); a failure prints nothing.
// The same tools are also refused on persistence paths (persistencePath): .git/hooks/, .git/config, .claude/hooks/,
// .git/config.worktree, .claude/settings.json and settings.local.json (also in CLAUDE_CONFIG_DIR), .vscode/settings.json, tasks.json, launch.json and extensions.json,
// node_modules/.bin/. A change there runs later, outside any sandbox. Narrow on
// purpose: no other file, tests included, is refused (docs/research/filtered-2026-11.md:66 rejected a hook on test
// edits). It needs no ledger, and WL_ALLOW_PERSISTENCE_EDITS=1 in the session's environment turns it off.
// The reference gives `onFailure: "block"` for PreToolUse; the wiring leaves it off: a wl that
// can't start would block every edit in every project, the one that repairs wl included.

const FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const LEDGER_NAMES = new Set(['agent-ledger', '.agent-ledger']);
/** The path a file tool would write, as written (made absolute, `..` folded): links not followed; null for any other call. */
function toolFile(input, cwd) {
  if (!input || typeof input !== 'object' || !FILE_TOOLS.has(input.tool_name)) return null;
  const ti = input.tool_input;
  const file = ti && typeof ti === 'object' ? (typeof ti.file_path === 'string' ? ti.file_path : ti.notebook_path) : null;
  if (typeof file !== 'string' || !file) return null;
  return path.resolve(typeof input.cwd === 'string' && input.cwd ? input.cwd : cwd, file);
}
/** The path a file tool would write, links followed; null for any other call. */
function toolTarget(input, cwd) {
  const file = toolFile(input, cwd);
  return file ? realish(file) : null;
}
/**
 * The persistence path `target` is, else null (see the header above). Parts are compared lower-cased:
 * a Mac's disk usually ignores case, so `.GIT/Hooks` is the same folder there (on a case-sensitive disk
 * this only over-denies).
 */
function persistencePath(target, configDir = null) {
  const parts = target.split(path.sep).map((x) => x.toLowerCase());
  const n = parts.length;
  const last = parts[n - 1];
  for (let i = 0; i < n - 1; i++) {
    if (parts[i] === '.git' && parts[i + 1] === 'hooks') return '.git/hooks/';
    if (parts[i] === '.claude' && parts[i + 1] === 'hooks') return '.claude/hooks/';
    if (parts[i] === 'node_modules' && parts[i + 1] === '.bin') return 'node_modules/.bin/';
  }
  const dir = n >= 2 ? parts[n - 2] : '';
  if (dir === '.git' && last === 'config') return '.git/config'; // core.hooksPath, core.fsmonitor and the like run programs
  if (last === 'config.worktree') return 'config.worktree'; // the same keys, per linked worktree (extensions.worktreeConfig)
  // a CLAUDE_CONFIG_DIR that is not named .claude: its settings are the user settings (as configChangeHook reads it)
  if (configDir && ['settings.json', 'settings.local.json'].includes(last) && path.dirname(target).toLowerCase() === configDir.toLowerCase()) return `${last} in CLAUDE_CONFIG_DIR`;
  if (dir === '.claude' && (last === 'settings.json' || last === 'settings.local.json')) return `.claude/${last}`;
  if (dir === '.vscode' && ['settings.json', 'tasks.json', 'launch.json', 'extensions.json'].includes(last)) return `.vscode/${last}`;
  return null;
}
const ALLOW_PERSISTENCE = 'WL_ALLOW_PERSISTENCE_EDITS';
function persistenceDeny(target, rule) {
  const reason = `wl: ${target} is a persistence path (${rule}): a change there runs later, outside any sandbox (a git hook or config on the next git command, a settings hook, task or formatter when the editor or Claude Code next starts, a binary on the next npm script). Claude's own edits there are refused, in a project's files and in ~/.claude alike. Ask the owner to make the change, or to start this session with ${ALLOW_PERSISTENCE}=1 in its environment if the agent should make it.`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}
/**
 * True for a call that may be an edit inside a ledger folder (the rest of the hook decides). {deny: stdout} for
 * an edit of a persistence path: refused from the path alone, with no ledger looked for; the path as written and
 * the path with links followed are both asked, since an editor reads the first and a link (node_modules/.bin/x)
 * hides it from the second. False for any other call. {unread: why} for input that can't be read as a call: let
 * through too (see above), and logged (WP-15/R10).
 */
function preToolCandidate(raw, env, cwd) {
  try {
    const file = toolFile(JSON.parse(raw), cwd);
    if (!file) return false;
    const target = realish(file);
    if (env[ALLOW_PERSISTENCE] !== '1') {
      const cfg = env.CLAUDE_CONFIG_DIR ? realish(path.resolve(env.CLAUDE_CONFIG_DIR)) : null;
      const shown = persistencePath(file, cfg) ? file : persistencePath(target, cfg) ? target : null;
      if (shown) return { deny: persistenceDeny(shown, persistencePath(shown, cfg)) };
    }
    if (env.WL_LEDGER_DIR || env.EVAL_WL_LEDGER_DIR) return true; // a ledger under another name (tests, evals)
    return target.split(path.sep).some((part) => LEDGER_NAMES.has(part));
  } catch (e) { return { unread: e?.message ?? String(e) }; }
}
/** The errors.log line for a PreToolUse input that could not be read: only beside a ledger that exists (the line must not make the folder: WP-8/R13). */
function logUnreadToolCall(why, env, cwd) {
  try {
    const p = ledgerPaths(resolveLedgerDir(cwd, env, hookLedgerOpts(env)));
    if (isDir(p.dir)) logError(p, 'hook pre-tool-use', new WlError(`the hook input could not be read as a tool call (${clip(mask(why), 200)}), so the call was let through unchecked`));
  } catch { /* the guard never fails a tool call */ }
}

function preToolUseHook(input, { env, p, wl }) {
  const target = toolTarget(input, input.cwd);
  if (!target || !within(target, p.dir)) return { stdout: '', kind: 'silent', noMetric: true };
  const reason = `wl: ${p.dir} is the work ledger's folder, and only wl writes it (an edit from outside is recorded as tampering). Make the change through wl: ${wl} help lists the commands.`;
  return {
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }),
    kind: 'deny',
    noMetric: !isDir(p.dir), // no ledger made yet: still denied, but the deny's line must not create the folder (WP-8/R13)
    metric: { session: hookCtx(input, env).session, tool: input.tool_name, file_path: target.slice(0, PATH_MAX), ...(typeof input.agent_id === 'string' ? { agent_id: input.agent_id.slice(0, 80) } : {}) },
  };
}

// ---------- StopFailure: a turn that died on an API error (WP-8/R2) ----------
//
// Claude Code fires StopFailure instead of Stop when a turn ends on an API error, with `error`
// (rate_limit, server_error, ...), optional error_details and last_assistant_message (the error
// text); it ignores the hook's output and exit code
// (https://code.claude.com/docs/en/hooks#stopfailure, read 2 Dec 2026). The Stop gate never runs on
// such a turn, so open work ends unseen. This hook only logs: runHook writes its record as the
// run's line in metrics.jsonl, {at, event: 'stop-failure', ms, work_ms, result, session, error,
// error_details?}. It never reads or writes the ledger and prints nothing. The next session start
// in the project shows the turns logged that none has shown yet (stopFailures), once.

function stopFailureHook(input, { env }) {
  if (input.hook_event_name !== 'StopFailure') throw new WlError('the input is not a StopFailure event');
  const error = typeof input.error === 'string' && input.error.trim() ? clip(input.error, 40) : 'unknown';
  const details = typeof input.error_details === 'string' && input.error_details.trim() ? clip(input.error_details, 200) : null;
  return { stdout: '', kind: 'logged', metric: { session: hookCtx(input, env).session, error, ...(details ? { error_details: details } : {}) } };
}

const FAILURES_SHOWN = 5;
const FAILURE_KEYS_MAX = 500; // the keys of shown failures the ledger keeps
/** What makes a logged stop failure the same one: shown once by it. */
const failureKey = (m) => `${m.at}|${m.session}|${m.error}`;
/** The turns that died on an API error, oldest first: the stop-failure lines of the metrics files, and what of those could not be read. */
function stopFailures(p) {
  try {
    const all = readMetrics(p);
    if (all.unread) logError(p, 'session-start: stop failures', all.unread);
    // what could be read is shown, and "can't be read" is said, not shown as none (WP-15/R10, R12)
    return { list: all.filter((m) => m?.event === 'stop-failure' && m.result === 'logged' && typeof m.at === 'string'), unread: all.unread ? clip(mask(all.unread), 240) : '' };
  } catch (e) {
    logError(p, 'session-start: stop failures', e); // a note never breaks the session start
    return { list: [], unread: clip(mask(e?.message ?? String(e)), 240) }; // and "can't be read" is said, not shown as none (WP-15/R10)
  }
}
function stopFailureNote(list, wl) {
  if (!list.length) return '';
  const one = (m) => `${clip(m.error ?? 'unknown', 40)}, session ${String(m.session ?? '?').slice(0, 8)}, ${m.at}`;
  const shown = list.slice(-FAILURES_SHOWN).map(one).join('; ');
  const more = list.length > FAILURES_SHOWN ? `; and ${list.length - FAILURES_SHOWN} earlier` : '';
  return `wl: ${list.length === 1 ? 'a turn' : `${list.length} turns`} ended on an API error (${shown}${more}), where the Stop gate does not run: work may have been left open (${wl} status).`;
}

const HANDLERS = { 'session-start': sessionStartHook, prompt: promptHook, answer: answerHook, stop: stopHook, import: importHook, instructions: instructionsHook, 'config-change': configChangeHook,
  'subagent-stop': subagentStopHook, 'pre-tool-use': preToolUseHook, 'stop-failure': stopFailureHook,
};
export const HOOK_EVENTS = Object.keys(HANDLERS);
// hooks that never print, a failure included: the host discards the output (InstructionsLoaded), or
// the hook is log only and must never steer or block (ConfigChange, StopFailure), or a message
// on a file edit would be noise (PreToolUse)
const QUIET = new Set(['instructions', 'config-change', 'pre-tool-use', 'stop-failure']);

function isDir(d) {
  try { return fs.statSync(d).isDirectory(); } catch { return false; }
}
/**
 * Run one hook. Unattended sessions are skipped, except by the ledger-folder guard
 * (pre-tool-use). Any failure is logged to
 * errors.log and reported as a systemMessage; the exit code is always 0, so a
 * ledger problem never traps a session. A Stop blocks only through the gate, or
 * once on a ledger in a newer format than this wl can write (newerFormatStop).
 */
export function runHook(event, raw, env, { cwd = process.cwd(), wl = 'wl', readError = null } = {}) {
  setDeadline(Math.round(performance.timeOrigin) + hookBudget(env), 'hook');
  // a tool call that can't be an edit in a ledger folder ends here: nothing found, read or written
  if (event === 'pre-tool-use') {
    const candidate = preToolCandidate(raw, env, cwd);
    if (candidate?.unread) logUnreadToolCall(candidate.unread, env, cwd);
    if (candidate?.deny) return { stdout: candidate.deny, code: 0 }; // no ledger and no metric line: the path alone decides
    if (candidate !== true) return { stdout: '', code: 0 };
  }
  // the ledger-folder guard runs for every session, attended or not (WP-8/R13): a headless run can
  // write there too, and the guard captures nothing. Every other hook skips an unattended session.
  const guard = event === 'pre-tool-use';
  if (!guard && !hostAttended(env) && !forced(env)) {
    // an interactive session that is not marked attended would be skipped silently: say so once
    if (event === 'session-start' && ['claude-desktop', 'cli', 'orca'].includes(env.CLAUDE_CODE_ENTRYPOINT)) {
      return { stdout: JSON.stringify({ systemMessage: 'wl: this session is not marked attended (CLAUDE_CODE_SESSION_ATTENDED is not set), so the work ledger is not capturing it.' }), code: 0 };
    }
    return { stdout: '', code: 0 };
  }
  let preDir = null; // where this hook writes, found once (the preflight and the handler share it)
  if (!guard && !hostAttended(env)) {
    // forced: only for a harness-marked ledger; find where this hook would write before doing anything
    let dir = cwd;
    try { const j = JSON.parse(raw || '{}'); if (typeof j?.cwd === 'string' && isDir(j.cwd)) dir = j.cwd; } catch { /* reported below if it proceeds */ }
    let found = null; // a refused ledger has no dir: not a test ledger either
    let failed = null;
    try { found = findLedger(dir, env, hookLedgerOpts(env)); } catch (e) { failed = e; }
    // The ledger could not be found (git did not answer): that is not "no test ledger" (WP-15/R10).
    // Whether this is a test run is then asked of the folder itself; if it is, the hook goes on and
    // reports the failure as any attended hook does (the Stop holds: WP-1/R23).
    if (!attended(env, failed ? dir : found?.dir ?? null)) return { stdout: '', code: 0 };
    preDir = { dir, found, failed };
  }
  const t0 = performance.now();
  let p = null;
  let stdout = '';
  let stderr = '';
  let code = 0;
  let kind = 'error';
  let input = null;
  let looked = false; // the ledger of the folder the input names was looked for
  let record = null; // what a log-only hook adds to its metric line (InstructionsLoaded)
  let noMetric = false; // a PreToolUse call let through leaves no line
  let moved = null; // {dir, found}: the hook's folder is outside git, and it uses its project's ledger (WP-21/R2)
  try {
    const handler = HANDLERS[event];
    if (!handler) throw new WlError(`unknown hook event "${event}" (expected ${HOOK_EVENTS.join(', ')})`);
    if (readError || raw === null || raw === undefined) throw new WlError(`could not read the hook input (${readError?.message ?? 'no stdin'})`);
    if (!String(raw).trim()) throw new WlError('the hook input was empty');
    try {
      input = JSON.parse(raw);
    } catch (e) {
      throw new WlError(`the hook input is not JSON (${e.message})`);
    }
    if (!input || typeof input !== 'object') throw new WlError('the hook input is not a JSON object');
    // a cwd the host names that is no directory (removed since) is an error, never the folder this
    // process happens to run in: that one may be another checkout, with another ledger (WP-15/R10)
    if (typeof input.cwd === 'string' && input.cwd && !isDir(input.cwd)) {
      throw Object.assign(coded('WL_CANT_TELL', `the hook input names the folder ${clip(input.cwd, 200)}, which is not a directory (removed, or never one), so wl can't tell which ledger this session uses; the folder the hook ran in was not used in its place`), { noLedger: true });
    }
    const dir = typeof input.cwd === 'string' && input.cwd ? input.cwd : cwd;
    looked = true;
    if (preDir?.dir === dir && preDir.failed) throw preDir.failed;
    const found = preDir?.dir === dir ? preDir.found : findLedger(dir, env, hookLedgerOpts(env));
    if (found.project) moved = { dir, found };
    // an untrusted .agent-ledger in the session's folder (WP-5/R5): no ledger, nothing read or
    // written; the session start says so, the other hooks capture nothing and the Stop allows,
    // saying once per session that the gate is off, and why (WP-5/R27)
    const sid = String(input.session_id || env.CLAUDE_CODE_SESSION_ID || 'unknown');
    if (found.refused) {
      if (event === 'session-start') return { stdout: refusedStart(found.refused, wl, found.why), code: 0 };
      const once = event === 'stop' && firstTime(['stop-off', sid, found.refused, found.why], env);
      return { stdout: once ? JSON.stringify({ systemMessage: `wl: the Stop gate is off for this session: ${refusedText(found.refused, wl, found.why)}` }) : '', code: 0 };
    }
    p = ledgerPaths(found.dir);
    hookOp = { op: `hook ${event}`, actor: sid };
    // a ledger in a newer format: asked before the handler does anything (WP-14/R5; see newerFormatHook),
    // of the ledger the reader resolves (WP-14/R6), and the refusal writes nothing, its metric line included
    const newer = guard ? null : newerFormat(p);
    // with the project's ledger (WP-21/R2), only the ledger moves (the owner's A-146): the hook keeps
    // the session's own folder, since CLAUDE_PROJECT_DIR may be another checkout than the one the
    // session works in (in the desktop app, a worktree session's is the main checkout)
    if (newer !== null) { ({ stdout, kind } = newerFormatHook(event, p, input, newer)); noMetric = true; } else ({ stdout, kind, metric: record = null, noMetric = false } = handler({ ...input, cwd: dir }, { env, p, wl, ignored: found.ignored, ignoredWhy: found.why, moved: !!found.project }));
    // a Stop that passed over a ledger it can't use says so once per session, so the owner sees
    // the gate looks at another ledger (WP-5/R27)
    if (event === 'stop' && found.ignored && firstTime(['stop-passed', sid, found.ignored, found.dir, found.why], env)) stdout = withNote(stdout, ignoredText(found.ignored, found.dir, wl, found.why));
  } catch (err) {
    // A hook whose ledger lookup failed writes nothing anywhere (WP-15/R14): no errors.log entry, no
    // hold count, no metric line. It says why, and the Stop holds. No ledger is looked for another
    // way: not on disk, and not from this process's own folder, which may be another project's.
    // Only a hook that failed before it had a folder to ask (input that can't be read) asks its own
    if (!p && !looked && !err?.noLedger) {
      try { p = ledgerPaths(resolveLedgerDir(cwd, env, hookLedgerOpts(env))); } catch { /* not found: nothing is written */ }
    }
    // a newer wl wrote the ledger while this hook ran, and lib/store.js refused it (its reader, or its
    // write): as the check before the handler, said in the same words, and nothing written (WP-14/R6).
    // The Stop is held, not failed open
    let refused = p && !guard ? stopFailure(err) : null;
    // any other failure: its errors.log entry is a write, so the reader is asked first (WP-14/R8),
    // and a ledger it resolves as newer answers as the refusal above. The ledger-folder guard only
    // leaves the entry out: it reads no ledger, and its answer does not depend on one
    if (p && !guard && refused?.kind !== 'newer') {
      try { confirmFormat(p); } catch (e) { if (stopFailure(e)?.kind === 'newer') refused = stopFailure(e); }
    }
    const newer = refused?.kind === 'newer';
    if (p && !newer) logError(p, `hook ${event}`, err);
    const failed = event === 'stop' ? stopFailure(err) : null;
    if (newer) {
      ({ stdout, kind } = newerFormatHook(event, p, input, refused.version ?? newerFormat(p) ?? '?'));
      noMetric = true;
    } else if (QUIET.has(event)) {
      stdout = ''; // logged above; nothing printed
    } else if (failed?.kind === 'busy' && p) {
      ({ stdout, kind } = busyStop(p, input, err));
    } else if (failed?.kind === 'busy') {
      // The ledger could not be found (WP-15/R16): there is none to keep a count beside, and the
      // host's stop_hook_active may come from an earlier, unrelated block, so it says nothing
      // about this failure. The Stop does not answer, every time: a non-zero exit with why first
      // on stderr, which bin/wl-stop-guard blocks. A git that never recovers holds each turn once:
      // the guard keeps no count (WP-14/R18) and lets the turn end, visibly, on the Stop that follows
      // its block (stop_hook_active). Nothing is written after a failed lookup, and never in a project
      stdout = '';
      stderr = `wl hook stop failed: ${clip(mask(err?.message ?? String(err)), 400)}. Nothing was recorded and this turn was not checked: fix that or tell the owner, then stop again.\n`;
      code = 1;
      kind = 'error';
    } else {
      const said = `Ledger capture failed: ${clip(mask(err?.message ?? String(err)), 200)} (${p ? `see ${p.errors}` : 'the ledger could not be found, so nothing was logged'})`;
      // a Stop that could not check the turn is not an answer (WP-13/R1): a non-zero exit with the
      // failure on stderr, which bin/wl-stop-guard blocks like a crash. Printed as a JSON
      // object with exit 0, the guard handed it on and the turn ended unchecked.
      if (event === 'stop') { stdout = ''; stderr = `wl hook stop failed: ${said}\n`; code = 1; } else stdout = JSON.stringify({ systemMessage: said });
      kind = 'error';
    }
  }
  // said whether the hook succeeded or failed: a Stop held on a busy ledger names the ledger too
  if (moved) stdout = withProjectLedger(stdout, event, { ...moved, wl });
  // the run's line is a write too: left out on a ledger the reader resolves as newer (WP-14/R8)
  if (p && !noMetric && mayWrite(p)) {
    appendMetric(p, { at: new Date().toISOString(), event, ms: Math.round(performance.now()), work_ms: Math.round(performance.now() - t0), result: kind, ...record });
  }
  return { stdout, stderr, code };
}
