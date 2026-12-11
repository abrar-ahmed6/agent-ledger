// Which transcript a session's owner messages are confirmed against. It is the one named by
// that session's first hook (normally its SessionStart), pinned under its real name and kept
// for the session's life, and it must sit under a known root: ~/.claude/projects (the real home
// from the user database, and $HOME's, for sandboxes such as claude plugin eval),
// $CLAUDE_CONFIG_DIR/projects, or, for a ledger under a marked test harness only,
// WL_TRANSCRIPT_ROOT inside that harness. Hook input that later names another file is ignored
// (and recorded): forged input can't bring its own transcript to confirm itself.
//
// The pin is canonicalised again (realpath) and its root checked again at every hook and every
// read. A pin that now resolves to another file, or no longer sits under its root, is not read.
// A pin an older version recorded under another name (a link, another spelling) is the same
// pin when its real name is the file its cursor was reading. A pin that can't be read holds the
// Stop (lib/hooks.js) until `wl sweep --repin` pins the transcript the session's hooks name now.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { harnessRootOf, within, realish } from './harness.js';
import { WlError } from './errors.js';

function realHome() {
  try { return os.userInfo().homedir; } catch { return null; }
}

/** The roots a transcript may live under, for this env and ledger: [{kind, dir}]. */
export function transcriptRoots(env, ledgerDir) {
  const roots = [];
  const add = (kind, dir) => { if (dir && path.isAbsolute(dir) && !roots.some((r) => r.dir === dir)) roots.push({ kind, dir }); };
  const home = realHome();
  if (home) add('home', path.join(home, '.claude', 'projects'));
  if (env.HOME) add('home-env', path.join(env.HOME, '.claude', 'projects'));
  if (env.CLAUDE_CONFIG_DIR) add('config-dir', path.join(env.CLAUDE_CONFIG_DIR, 'projects'));
  const test = env.WL_TRANSCRIPT_ROOT || env.EVAL_WL_TRANSCRIPT_ROOT;
  const harness = test && ledgerDir ? harnessRootOf(ledgerDir) : null;
  if (test && harness && within(test, harness)) add('test', path.resolve(test));
  return roots;
}

/** {ok, kind, dir, why} for a transcript path named by hook input (dir: the root it sits under). */
export function checkTranscriptPath(file, env, ledgerDir) {
  if (typeof file !== 'string' || !file) return { ok: false, why: 'no transcript_path' };
  if (!path.isAbsolute(file)) return { ok: false, why: `not an absolute path (${file})` };
  if (!file.endsWith('.jsonl')) return { ok: false, why: `not a .jsonl transcript (${path.basename(file)})` };
  const real = realish(file);
  if (!real.endsWith('.jsonl')) return { ok: false, why: `it resolves to ${real}, not a .jsonl transcript` };
  for (const r of transcriptRoots(env, ledgerDir)) {
    if (within(real, r.dir)) return { ok: true, kind: r.kind, dir: realish(r.dir) };
  }
  return { ok: false, why: `outside the known transcript roots (${path.dirname(real)})` };
}

function statOf(file) {
  try { return fs.statSync(file); } catch { return null; }
}

/** Check a pin again: canonical name, root, and (for an older version's alias) the file its cursor read. */
function revalidate(s, env, ledgerDir, sweep, session) {
  const canon = realish(s.transcript);
  const c = checkTranscriptPath(canon, env, ledgerDir);
  if (!c.ok) {
    s.transcript_rejected = `the pinned transcript is not accepted now: ${c.why}`;
    return;
  }
  if (s.transcript_real && canon !== s.transcript_real) {
    s.transcript_rejected = `the pinned transcript now resolves to another file (${canon}, not ${s.transcript_real}), so it is not read`;
    return;
  }
  if (!s.transcript_real && canon !== s.transcript) {
    // an older version pinned it under another name: the same pin only if it is the file its cursor read
    const cur = sweep?.[s.transcript] ?? (session ? sweep?.[`${s.transcript}#${session}`] : null);
    const st = statOf(canon);
    if (cur && cur.ino !== null && cur.ino !== undefined && st && (st.ino !== cur.ino || st.dev !== cur.dev)) {
      s.transcript_rejected = `the pinned transcript (recorded as ${s.transcript}) now resolves to another file (${canon}) than the one it was read from, so it is not read`;
      return;
    }
  }
  s.transcript_real = canon;
  s.transcript_root = c.kind;
  s.transcript_root_dir = c.dir;
  delete s.transcript_rejected;
}

/**
 * Pin the session's transcript at its first hook that names one, under its real name, and check
 * the pin again at every later hook (see the header). `opts.sweep` (L.sweep) and `opts.session`
 * let a pin an older version recorded under another name be checked against its cursor. Returns
 * the path that is read (or null), and records a rejected or conflicting path on the session.
 */
export function pinTranscript(s, file, env, ledgerDir, { sweep = null, session = null } = {}) {
  if (typeof file === 'string' && file) s.transcript_named = file; // the latest name the hooks gave (wl sweep --repin)
  if (s.transcript) {
    revalidate(s, env, ledgerDir, sweep, session);
    const real = s.transcript_real ?? s.transcript;
    if (file && realish(file) !== real && s.transcript_other !== file) s.transcript_other = file; // ignored, kept for the audit
    return s.transcript_rejected ? null : real;
  }
  if (!file) return null;
  const c = checkTranscriptPath(file, env, ledgerDir);
  if (!c.ok) {
    s.transcript_rejected = c.why;
    return null;
  }
  const real = realish(file);
  if (s.transcript_rejected) s.transcript_late = true; // pinned only after a refusal: what it holds already is read too
  Object.assign(s, { transcript: real, transcript_real: real, transcript_root: c.kind, transcript_root_dir: c.dir, transcript_at: new Date().toISOString() });
  delete s.transcript_rejected;
  return real;
}

/** Why a session's transcript can't be read now ('' when it can be). */
export function pinProblem(L, session) {
  const s = L.sessions[session];
  if (!s) return 'the ledger does not know this session';
  if (s.transcript_rejected) return s.transcript ? s.transcript_rejected : `its transcript was not accepted: ${s.transcript_rejected}`;
  if (!s.transcript) return 'no hook input has named its transcript';
  const real = s.transcript_real ?? s.transcript;
  const now = realish(s.transcript);
  if (now !== real) return s.transcript_real ? `the pinned transcript now resolves to another file (${now})` : `the pinned transcript was recorded by an older version as ${s.transcript} and has not been checked yet`;
  if (s.transcript_root_dir && !within(real, s.transcript_root_dir)) return `the pinned transcript is no longer under ${s.transcript_root_dir}`;
  return '';
}

/**
 * How a session reads its pinned transcript: by its real name, only while the pinned name still
 * resolves to the file that was pinned (checked at every read) under its root, and only the
 * events that belong to it. Each event goes to the session it names (its sessionId; one without
 * goes to the first pinner), also when the session is the file's only reader, so an alias, a
 * copied file or forged input can never hand one session's messages to another. When several
 * sessions pinned one file (a resume that keeps writing it, or forged input naming another
 * session's file), each keeps its own cursor; the one holding the file's own key keeps it.
 * `legacy` lists the keys this session's cursor may still be under (an older version's name for
 * the file, or the key it last used). Null when the transcript can't be read (pinProblem says why).
 */
export function readerFor(L, session) {
  const s = L.sessions[session];
  if (!s?.transcript || s.transcript_rejected) return null;
  const real = s.transcript_real ?? s.transcript;
  if (realish(s.transcript) !== real) return null;
  if (s.transcript_root_dir && !within(real, s.transcript_root_dir)) return null;
  const pinnedAs = (x) => (x.transcript && !x.transcript_rejected ? x.transcript_real ?? x.transcript : null);
  const pinners = Object.entries(L.sessions).filter(([, x]) => pinnedAs(x) === real)
    .sort((a, b) => String(a[1].transcript_at ?? a[1].first ?? '').localeCompare(String(b[1].transcript_at ?? b[1].first ?? '')))
    .map(([id]) => id);
  const holder = L.sweep?.[real]?.session;
  const first = holder && pinners.includes(holder) ? holder : (pinners[0] ?? session);
  const key = first === session ? real : `${real}#${session}`;
  const legacy = [s.sweep_key, s.transcript !== real ? s.transcript : null, s.transcript !== real ? `${s.transcript}#${session}` : null]
    .filter((k, i, all) => k && k !== key && all.indexOf(k) === i);
  return {
    file: real,
    key,
    legacy,
    belongs: (e) => (e.sessionId ? e.sessionId === session : first === session),
    shared: pinners.filter((x) => x !== session),
  };
}

/**
 * wl sweep --repin: when a session's pinned transcript can't be read (pinProblem, or the file is
 * gone), or its hooks now name another readable file, pin the transcript they name now instead,
 * after checking it sits under a known root. The
 * change is recorded on the session (transcript_repins) and shown to the owner (the next Stop,
 * wl status); the new file is then read from its start, with what was said before the session
 * began treated as history. Returns {session, from, to}, or null when the pin is fine.
 */
export function repinTranscript(L, ctx, session, env, ledgerDir) {
  const s = L.sessions[session];
  if (!s) return null;
  const reader = readerFor(L, session);
  const named = s.transcript_named ?? s.transcript;
  // the host names another readable file for this session than the pinned one: that one is pinned
  const elsewhere = named && reader && realish(named) !== reader.file && fs.existsSync(realish(named));
  if (reader && fs.existsSync(reader.file) && !elsewhere) return null;
  const why = elsewhere ? `the host now names ${realish(named)} for this session` : pinProblem(L, session) || 'the pinned transcript does not exist';
  if (!named) throw new WlError(`no hook input has named a transcript for session ${session}, so there is nothing to pin (its hooks were run by hand, or the host sent no transcript_path)`);
  const c = checkTranscriptPath(named, env, ledgerDir);
  if (!c.ok) throw new WlError(`can't pin ${named}: ${c.why}. A Claude Code transcript sits under ~/.claude/projects, or under $CLAUDE_CONFIG_DIR/projects when that is set: start Claude Code with CLAUDE_CONFIG_DIR set to the folder that holds this one, or tell the owner`);
  const real = realish(named);
  if (!fs.existsSync(real)) throw new WlError(`can't pin ${named}: ${real} does not exist`);
  const from = s.transcript_real ?? s.transcript ?? null;
  (s.transcript_repins ??= []).push({ at: new Date(ctx.now).toISOString(), from, to: real, why, by: ctx.session });
  Object.assign(s, { transcript: real, transcript_real: real, transcript_root: c.kind, transcript_root_dir: c.dir, transcript_at: new Date(ctx.now).toISOString(), transcript_late: true });
  delete s.transcript_rejected;
  delete s.transcript_other;
  return { session, from, to: real };
}
