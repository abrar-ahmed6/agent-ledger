// Transcript sweep: read only the new bytes of a session's JSONL transcript
// and capture the owner's messages (typed prompts and messages queued while
// the agent works) that no hook saw. The cursor is committed in the same
// ledger write as the rows it produced.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { addAsk, glog, iso, clip, markDuplicateCaptures, trimShown } from './model.js';
import { recordAnswers, answerShape } from './answers.js';
import { getDeadline, extendDeadline } from './budget.js';

const MAX_CHUNK = 32 * 1024 * 1024;
const RESERVE_MS = 1500; // of a hook's budget, kept for its commit: a sweep stops reading before it

// Text the app injects as a "user" message that the owner never typed.
const SYSTEM_PREFIXES = [
  '<system-reminder>', '<command-name>', '<command-message>', '<command-args>',
  '<local-command-stdout>', '<local-command-stderr>', '<local-command-caveat>',
  '<task-notification>', '<cross-session-message', '<agent-message', '<user-prompt-submit-hook>',
  '[Request interrupted', 'Caveat: The messages below', 'Another Claude session sent a message',
  'This session is being continued from a previous conversation', 'Stop hook feedback:',
  '[Image: ', 'Base directory for this skill:', 'Your response above was cut off',
];

export function isSystemText(text) {
  const s = String(text).trimStart();
  return SYSTEM_PREFIXES.some((p) => s.startsWith(p));
}

const NOTE_OPEN = '<system-reminder>';
const NOTE_CLOSE = '</system-reminder>';
/**
 * A text block that is wholly the app's own notes, in the shape the desktop app writes:
 * `<system-reminder>` on its own line and `</system-reminder>` on its own line (WP-22/R1).
 * A single-line tag-wrapped block is not that shape: it stays text, so an owner message like
 * `<system-reminder>must not</system-reminder>` followed by more blocks is dropped whole as
 * master drops it, never cut or read as a note (round 52's stated limit 12).
 */
const notesBlock = (t) => /^<system-reminder>\r?\n(?:[\s\S]*\r?\n)?<\/system-reminder>\s*$/.test(t.trim());
/**
 * The owner's words in a human message's text blocks: leading app note blocks are dropped whole,
 * and the blocks after them are kept whole, but only when none of them starts with a note tag;
 * otherwise the joined text is returned so `isSystemText` decides as master does. Tags inside a
 * block are never parsed, so owner words that quote them are never cut and a note's own text can
 * never pass for the owner's (the owner's A-154; WP-22/R1). `prefixed` says leading blocks were
 * removed: that shape can also be an owner typing the literal tags (Claude Code 2.1.350 splits
 * it into blocks), so attribution is uncertain and the ask is visible only, not approval authority.
 */
function ownerWords(parts) {
  let i = 0;
  while (i < parts.length && notesBlock(parts[i])) i += 1;
  const rest = parts.slice(i);
  if (!i || !rest.length || rest.some((t) => t.trimStart().startsWith(NOTE_OPEN))) return { text: parts.join('\n'), prefixed: false };
  return { text: rest.join('\n').trimStart(), prefixed: true };
}
function textParts(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return null;
  if (content.some((b) => b?.type === 'tool_result')) return null;
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text);
}

/** The owner's words in a transcript event, or null. */
export function ownerMessage(e) {
  if (!e || typeof e !== 'object' || e.isSidechain) return null;
  if (e.type === 'user') {
    if (e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly) return null;
    if (e.toolUseResult !== undefined) return null;
    if (e.origin && e.origin.kind !== 'human') return null;
    const parts = textParts(e.message?.content);
    const words = parts === null ? null : ownerWords(parts);
    const text = words?.text ?? null;
    if (!text || !text.trim() || isSystemText(text)) return null;
    return { text, source: 'prompt', uuid: e.uuid, at: Date.parse(e.timestamp) || null, ...(words.prefixed ? { attribution: 'note-prefix' } : {}) };
  }
  if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
    const a = e.attachment;
    if (a.commandMode && a.commandMode !== 'prompt') return null;
    if (a.origin && a.origin.kind !== 'human') return null;
    const parts = textParts(a.prompt);
    const words = parts === null ? null : ownerWords(parts);
    const text = words?.text ?? null;
    if (!text || !text.trim() || isSystemText(text)) return null;
    return { text, source: 'queued', uuid: e.uuid, at: Date.parse(e.timestamp) || Date.parse(a.timestamp) || null, ...(words.prefixed ? { attribution: 'note-prefix' } : {}) };
  }
  return null;
}

/**
 * A type:"user" message that starts a new owner turn, independent of whether its text can be
 * captured (notes-only, one-piece notes+words and excluded shapes still start a turn; WP-22/R1).
 * Provenance decides when the host records it (origin.kind;"human", or older turnOrigin:"human");
 * a legacy event with neither counts only when it is a capturable owner message, so
 * machine/interrupt lines cannot erase a real turn.
 */
function ownerPromptEvent(e, parts) {
  if (!e || e.type !== 'user' || e.isSidechain || e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly) return false;
  if (e.toolUseResult !== undefined) return false;
  const p = parts ?? textParts(e.message?.content);
  if (p === null) return false;
  if (e.origin) return e.origin.kind === 'human';
  if (e.turnOrigin) return e.turnOrigin === 'human';
  const w = ownerWords(p).text;
  if (w.trim() && !isSystemText(w)) return true;
  // a legacy host with no provenance can still have a note-prefixed owner message; a notes-only
  // system reminder (every text block a complete note) is not a turn boundary
  if (w.trimStart().startsWith(NOTE_OPEN)) return !(p.length > 0 && p.every((t) => notesBlock(t)));
  return false;
}

// An AskUserQuestion result: a tool result that carries the owner's answers.
function mayBeAnswer(line) {
  return line.includes('"toolUseResult":') && line.includes('"answers":') && line.includes('"questions":') && !line.includes('"isSidechain":true');
}

// Cheap pre-filter on the raw line, so big tool results are never parsed.
function mayBeOwner(line) {
  if (line.includes('"toolUseResult":') || line.includes('"isMeta":true') || line.includes('"isSidechain":true')) return false;
  return line.includes('"type":"user"') || line.includes('"queued_command"');
}

const ANCHOR_MAX = 256 * 1024;
const UNREADABLE_KEPT = 20;
const HEAD_MAX = 4096; // the start of the file: a rewrite that keeps the cursor's line still changes it
const SCAN_BLOCK = 1024 * 1024;
const LAST_LINE_LOOKBACK = 1024 * 1024;

const sha16 = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

/** The hash of the complete line that ends exactly at `offset` (the cursor's anchor), or null. */
function anchorAt(fd, offset) {
  if (offset <= 0) return null;
  const len = Math.min(offset, ANCHOR_MAX);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, offset - len);
  if (buf[len - 1] !== 0x0a) return null; // the cursor is not at a line end: no anchor
  const prev = buf.lastIndexOf(0x0a, len - 2);
  return sha16(buf.subarray(prev + 1));
}

function headHash(fd, len) {
  if (!len) return null;
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, 0);
  return sha16(buf.subarray(0, n));
}

/** Where the last complete line ends (so a line still being written is read once it is whole). */
function lastLineEnd(fd, size) {
  let end = size;
  while (end > 0 && size - end < LAST_LINE_LOOKBACK) {
    const len = Math.min(64 * 1024, end);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, end - len);
    const nl = buf.lastIndexOf(0x0a);
    if (nl !== -1) return end - len + nl + 1;
    end -= len;
  }
  return end === 0 ? 0 : size; // a partial line over 1 MiB long is tool output, not an owner message
}

// A hook run by the agent itself: the host records the agent's own tool call in the transcript,
// so a Bash command that invokes `wl hook <event>` (or the Stop hook's guard) there is certain to be a manual call (hook
// input it pipes in is not the owner's). A command that only mentions it (grep, echo) is not a
// call: only a command segment that starts with wl (any path, after env assignments) counts.
// HOOK_CALL picks the transcript lines worth reading, as JSON writes them: there a newline or tab
// before wl is "\n" or "\t" (a backslash and a letter), so no word boundary precedes it, which hid
// a call on a line of its own (WP-5/R18), and a backslash (wl\ hook\ stop, in a -c script) is "\\";
// it may pick more than it should, hookInvocation decides.
// The Stop hook's command is bin/wl-stop-guard (WP-3/R2), which runs wl hook stop inside it: run by hand, at
// command position and under any path, it is a hand-run wl hook stop (WP-5/R29). And the name may end a
// quoted path, as the installers write it ("$CLAUDE_PROJECT_DIR/bin/wl" hook stop, "…/bin/wl-stop-guard"):
// a closing quote after it, which JSON writes as \".
// A quoted path may hold spaces (a project folder named "Client Work"): inside the quotes anything but the
// quote may come before the last slash (WP-13/R8).
const HOOK_CALL = /(?:\b|\\[nrt])wl(?:-stop-guard\b|(?:\\?["'])?(?:\s|\\[nrt\\])+hook(?:\s|\\[nrt\\])+(?:session-start|prompt|answer|subagent-stop|stop-failure|stop|import|instructions|config-change|pre-tool-use)\b)/;
const HOOK_RUN = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:(?:\S*\/)?node\s+)?(?:\S*\/|"[^"]*\/|'[^']*\/|["'])?(?:wl["']?\s+hook\s+(session-start|prompt|answer|subagent-stop|stop-failure|stop|import|instructions|config-change|pre-tool-use)\b|wl-stop-guard["']?(?=[\s<>&;|)]|$))/;
/** The hook event a command segment runs by hand, or null: wl hook <event>, or the Stop hook's guard (stop). */
const hookRun = (s) => { const m = HOOK_RUN.exec(s); return m ? m[1] ?? 'stop' : null; };
const SPLIT_ALL = /\|\||&&|[;|\n]|\$\(|`/; // the old split, everywhere: the fallback
const SHELLS = /^(?:\S*\/)?(?:ba|z|da|k|mk|a)?sh$/; // a heredoc, or a -c argument, given to one of these is a script
// the reserved words a command can follow in a segment (if wl hook stop; then …; while …; do …; ! …; time …)
const LEADING_WORDS = /^(?:(?:if|then|else|elif|while|until|do|time|!)\s+)+/;
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
// the wrappers a shell counts behind at command position (WP-5/R20, R22), with their options that take a
// value; a Map, so no name (constructor, __proto__) reaches a prototype's property
const WRAPPERS = new Map(Object.entries({
  env: ['-u', '-C', '-S'], sudo: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T'], nice: ['-n'], nohup: [],
  time: ['-f', '-o'], timeout: ['-k', '-s'], exec: ['-a'], command: [], builtin: [],
  xargs: ['-I', '-i', '-n', '-P', '-d', '-L', '-l', '-s', '-E', '-e', '-a'],
}));
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const BLANK = /[ \t\n]/; // bash's blanks: a U+00A0, say, is part of a word
// The parser's safety nets (WP-5/R22): it never does worse than the old split. Any exception, a run past
// a step budget (20 steps a character, and 10,000), or nesting past NEST_MAX (substitutions, heredoc
// bodies, -c scripts) falls back to the old split for that command. Past the depth cap, the old split may
// record a quoted mention (printf '%s' "<17 nested $(…)>; wl hook stop;"), the old behaviour on rare input,
// accepted as the conservative side (Codex's round 16d); and so, once the sweep's shared counter (below)
// runs out, may the old split for the rest of it (24 printf strings of 250,000 characters record 4: Codex's
// round 16e). And one counter caps the steps of a whole sweep
// (SWEEP_STEPS, nested -c re-parses included; sweepTranscript resets it): once spent, the rest of the
// sweep is split the old way, so many heavy commands can't add up past the Stop's budget (WP-5/R23).
const NEST_MAX = 16;
const PARSE_LIMIT = new Error('the command is past what the parser reads');
const SWEEP_STEPS = 5000000;
let sweepSteps = SWEEP_STEPS;
let steps = 0;
const step = () => { if (--steps < 0) throw PARSE_LIMIT; };
const nest = (depth) => { if (depth > NEST_MAX) throw PARSE_LIMIT; };
// A longer command is split the old way: linear, everywhere. That records a quoted mention padded past it
// (echo '<256 KiB>; wl hook stop;'), the old behaviour on rare input, accepted as the conservative side
// (Codex's round 16c).
const PARSE_MAX = 256 * 1024;
const splitAll = (t) => t.split(SPLIT_ALL).map((x) => ({ text: x, kind: 'cmd', src: x, start: 0 }));

function hookInvocation(command, depth = 0) {
  const text = String(command);
  const old = () => {
    for (const t of text.split(SPLIT_ALL)) { const event = hookRun(t.trim()); if (event) return event; }
    return null;
  };
  if (depth === 0) {
    if (text.length > PARSE_MAX || sweepSteps <= 0) return old();
    const allowed = Math.min(20 * text.length + 10000, sweepSteps);
    steps = allowed;
    try { return hookInvocation(text, 1); } catch { return old(); } finally { sweepSteps -= allowed - Math.max(steps, 0); } // nothing escapes the sweep
  }
  nest(depth);
  for (const seg of commandSegments(text) ?? splitAll(text)) {
    if (seg.kind === 'cont') continue; // the rest of a command after a substitution: no command starts there
    // after an assignment's substitution (A=`pwd` wl hook stop): the rest of its value, then the command word
    const lead = seg.kind === 'assign' && !BLANK.test(seg.text[0] ?? ' ') ? readWordAt(seg.src, seg.start).end - seg.start : 0;
    const s = seg.text.slice(lead).trim();
    const event = hookRun(seg.kind === 'prose' ? s : s.replace(LEADING_REDIRECTS, '').trimStart().replace(LEADING_WORDS, ''));
    if (event) return event;
    // a shell's -c argument is a script: read it as one (bash -c 'echo $(wl hook stop)'), whatever its quoting
    if (seg.kind === 'prose') continue;
    const script = scriptArgument(seg.src, seg.start + lead);
    const inner = script !== null ? hookInvocation(script, depth + 1) : null;
    if (inner) return inner;
  }
  return null;
}

/** Past a backtick substitution whose opening backtick is at src[i - 1]: the index after its closing one. */
function skipTick(src, i) {
  while (i < src.length && src[i] !== '`') { step(); i += src[i] === '\\' ? 2 : 1; }
  return Math.min(i + 1, src.length);
}
/** Past a $( substitution whose $( ends at src[i - 1] (quotes, nesting and parentheses in it): the index after its ). */
function skipSubst(src, i, depth = 1) {
  nest(depth);
  let parens = 1;
  while (i < src.length) {
    step();
    const c = src[i];
    if (c === '\\') i += 2;
    else if (c === "'") { const e = src.indexOf("'", i + 1); i = e < 0 ? src.length : e + 1; }
    else if (c === '"') i = readDouble(src, i + 1, depth).end;
    else if (c === '`') i = skipTick(src, i + 1);
    else if (c === '$' && src[i + 1] === '(') i = skipSubst(src, i + 2, depth + 1);
    else if (c === '(') { parens++; i++; } else if (c === ')') { if (--parens === 0) return i + 1; i++; } else i++;
  }
  return src.length;
}
/** A double-quoted string whose opening quote is at src[i - 1], as the shell unquotes it ($( and backticks kept whole): {value, end}. */
function readDouble(src, i, depth = 0) {
  let v = '';
  while (i < src.length && src[i] !== '"') {
    step();
    const c = src[i];
    if (c === '\\' && i + 1 < src.length && '$`"\\\n'.includes(src[i + 1])) { v += src[i + 1]; i += 2; } else if (c === '$' && src[i + 1] === '(') { const e = skipSubst(src, i + 2, depth + 1); v += src.slice(i, e); i = e; } else if (c === '`') { const e = skipTick(src, i + 1); v += src.slice(i, e); i = e; } else { v += c; i++; }
  }
  return { value: v, end: i + 1 };
}
// a redirection operator: it takes the next word as its file, so neither is the command (WP-5/R25)
const REDIRECT = /^(?:\d+|&)?(?:<<<|<<-?|<>|>>|>\||>&|<&|&>>|&>|<|>)/;
// its file is read as the shell reads a word: a backslash keeps the next character in it (>foo\ bin/wl: WP-5/R26)
const LEADING_REDIRECTS = /^(?:[ \t]*(?:\d+|&)?(?:<<<|<<-?|<>|>>|>\||>&|<&|&>>|&>|<|>)[ \t]*(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\[\s\S]|[^ \t\n;&|()<>'"\\])+)+/;
/** One word of a command at src[i…], past blanks and redirections (their files too), as the shell unquotes it: {value, end}, or null at the command's end. */
function readWord(src, i) {
  const n = src.length;
  for (;;) {
    step();
    while (i < n && (src[i] === ' ' || src[i] === '\t')) i++;
    const r = i < n ? REDIRECT.exec(src.slice(i, i + 6)) : null;
    if (r) {
      i += r[0].length;
      while (i < n && (src[i] === ' ' || src[i] === '\t')) i++;
      const file = readWordAt(src, i);
      if (file.end === i) return null; // no file: the command ends here
      i = file.end;
      continue;
    }
    if (i >= n || /[;&|()\n]/.test(src[i])) return null;
    const w = readWordAt(src, i);
    return w.end > i ? w : null; // no progress: the command ends here
  }
}
/** The word that starts exactly at src[i] (it may be empty), unquoted: {value, end}; it ends at a blank, a separator or a redirection. */
function readWordAt(src, i) {
  const n = src.length;
  let v = '';
  while (i < n && !/[ \t\n;&|()<>]/.test(src[i])) {
    step();
    const c = src[i];
    if (c === "'") { const e = src.indexOf("'", i + 1); const end = e < 0 ? n : e; v += src.slice(i + 1, end); i = end + 1; } else if (c === '$' && src[i + 1] === "'") {
      i += 2;
      while (i < n && src[i] !== "'") {
        step();
        if (src[i] === '\\' && i + 1 < n) { const x = src[i + 1]; v += x === 'n' ? '\n' : x === 't' ? '\t' : x; i += 2; } else v += src[i++];
      }
      i++;
    } else if (c === '"') { const r = readDouble(src, i + 1); v += r.value; i = r.end; } else if (c === '\\') { v += src[i + 1] ?? ''; i += 2; } else if (c === '$' && src[i + 1] === '(') { const e = skipSubst(src, i + 2); v += src.slice(i, e); i = e; } else if (c === '`') { const e = skipTick(src, i + 1); v += src.slice(i, e); i = e; } else { v += c; i++; }
  }
  return { value: v, end: i };
}

/**
 * The command word of a simple command, its words from next() (null at the end): past assignments and
 * reserved words, and past the wrappers it runs behind (env, sudo, nice, nohup, time, timeout, exec,
 * command, builtin, xargs, find -exec) with their options; or null.
 */
function commandWord(next) {
  let w = next();
  while (w !== null && (RESERVED.has(w) || ASSIGNMENT.test(w))) w = next();
  while (w !== null) {
    step();
    const base = w.replace(/^.*\//, '');
    if (base === 'find') { // its -exec runs a command
      while (w !== null && !/^-(?:exec|execdir|ok|okdir)$/.test(w)) { step(); w = next(); }
      w = next();
      continue;
    }
    const opts = WRAPPERS.get(base);
    if (!opts) return w;
    if (base === 'builtin') return null; // runs only a builtin, never a shell
    w = next();
    while (w !== null && (w.startsWith('-') || (base === 'env' && ASSIGNMENT.test(w)))) {
      step();
      if (base === 'command' && /^-[A-Za-z]*[vV]/.test(w)) return null; // command -v / -V only looks it up
      if (opts.includes(w)) next(); // its value
      w = next();
    }
    if (base === 'timeout' && w !== null) w = next(); // the duration
  }
  return null;
}

/**
 * The script the command at src[start…] hands a shell with -c, unquoted, or null (WP-5/R20). The shell
 * counts at command position only (commandWord), never as an argument (echo bash -c …). Flags may be
 * combined (-c, -lc, -ec); -o takes a value.
 */
function scriptArgument(src, start) {
  let i = start;
  const next = () => {
    const r = readWord(src, i);
    if (!r) return null;
    i = r.end;
    return r.value;
  };
  const shell = commandWord(next);
  if (shell === null || !SHELLS.test(shell)) return null;
  for (let w = next(); w !== null; w = next()) {
    step();
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) return next();
    if (/^[-+][oO]$/.test(w)) { next(); continue; } // an option that takes a value (-o pipefail)
    if (!/^[-+]/.test(w) || w === '-' || w === '--') return null; // a script file: no -c here
  }
  return null;
}

/**
 * The segments of a Bash command a call can start, read conservatively in one pass (WP-5/R18, R20, R22):
 * {text, kind, src, start}. kind 'cmd' starts a command; 'prose' is text no shell runs as commands (a line
 * of a heredoc body fed to anything but a shell, a comment), checked for a call at its start only; 'cont'
 * is the rest of a command after a substitution, or text in double quotes around one, where no command
 * starts. src and start, where it began, are for reading a -c argument whole. Outside quotes it splits at
 * ||, &&, ;, |, newlines, ( and ) and a { that opens a group; at $( and backticks where the shell runs
 * them: unquoted, in double quotes, in an unquoted heredoc body; not inside single quotes ('…', $'…') nor
 * in a heredoc body whose delimiter is quoted. A quoted string is one word. A body fed to a shell (behind
 * wrappers too) is read as a script. `state` 'body' reads an unquoted heredoc body fed to a non-shell:
 * prose, its lines checked at their start, its $( and backticks read as commands. null where the quoting
 * can't be read (unbalanced quotes, a substitution that doesn't close, a heredoc with no closing line):
 * the caller then splits everywhere.
 */
function commandSegments(text, initial = 'plain', depth = 1) {
  nest(depth);
  const segs = [];
  let cur = '';
  let start = 0;
  let kind = 'cmd';
  let at = initial; // the state the current character is read in
  let after = null; // a substitution just closed: 'cont', what follows continues a command; 'assign', it was an assignment's value
  const ASSIGN_TAIL = /^[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*=[^ \t\n]*[ \t]+)*[A-Za-z_][A-Za-z0-9_]*=[^ \t\n]*$/;
  // whether a substitution opening here is in an assignment's value, before the command word (WP-5/R23)
  const inAssignment = () => {
    if (state !== 'plain') return false;
    if (!cur) return after === 'assign';
    if (kind !== 'cmd' && kind !== 'assign') return false;
    const rest = kind === 'assign' ? cur.replace(/^[^ \t\n]*/, '') : cur;
    return rest === '' ? kind === 'assign' : ASSIGN_TAIL.test(rest);
  };
  const closeKind = (f) => (f.outer === 'plain' && f.assign ? 'assign' : 'cont');
  let filled = false; // the segment holds more than blanks (no re-trimming of a growing segment)
  let feeds = null; // whether the segment's command is a shell, once a heredoc asks
  let i = 0;
  const add = (s) => {
    if (!cur) {
      start = i;
      kind = after ?? (at === 'plain' ? 'cmd' : at === 'comment' || at === 'body' ? 'prose' : 'cont');
      after = null;
    }
    cur += s;
    if (!filled && /[^ \t\n]/.test(s)) filled = true;
  };
  const cut = () => {
    if (cur) segs.push({ text: cur, kind, src: text, start }); // an empty one holds nothing to check
    cur = '';
    filled = false;
    feeds = null;
    after = null; // past a separator a command starts (a substitution's close sets it again after its cut)
  };
  const frames = []; // the $( and backtick substitutions open: {tick, outer: the state around it, depth}
  let state = initial; // plain | single | ansi ($'…') | double | comment | body
  let pending = []; // heredocs whose bodies start on the next line: {delim, quoted, dash, shell}
  const n = text.length;
  while (i < n) {
    step();
    const c = text[i];
    const top = frames.at(-1);
    at = state;
    if (state === 'single' || state === 'ansi') { // nothing runs inside: separators and newlines included
      if (state === 'ansi' && c === '\\') { add(text.slice(i, i + 2)); i += 2; continue; }
      if (c === "'") state = 'plain';
      add(c);
      i++;
      continue;
    }
    if (state === 'comment' && c !== '\n') { add(c); i++; continue; } // runs nothing, splits nothing
    if (c === '\n' && state === 'body') { cut(); i++; continue; } // each line of prose starts a segment
    if (c === '\n' && state !== 'double') { // a newline outside quotes ends the line: the heredocs on it begin
      cut();
      i++;
      state = 'plain';
      for (const h of pending) {
        const body = [];
        let ended = false;
        while (i < n) {
          step();
          const nl = text.indexOf('\n', i);
          const line = text.slice(i, nl < 0 ? n : nl);
          i = nl < 0 ? n : nl + 1;
          if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delim) { ended = true; break; }
          body.push(line);
        }
        if (!ended) return null;
        const src = body.join('\n');
        let parts;
        if (!h.shell && h.quoted) parts = body.map((line) => ({ text: line, kind: 'prose', src: line, start: 0 }));
        else if (!h.shell) parts = commandSegments(src, 'body', depth + 1);
        else if (h.quoted) parts = commandSegments(src, 'plain', depth + 1);
        else { // run by a shell after the outer shell expands it: read as a script and as an expanded body
          const a = commandSegments(src, 'plain', depth + 1);
          const b = a && commandSegments(src, 'body', depth + 1);
          parts = a && b ? a.concat(b) : null;
        }
        for (const p of parts ?? splitAll(src)) segs.push(p);
      }
      pending = [];
      continue;
    }
    // plain, double or body: a substitution runs in all three
    if (c === '\\') {
      const next = text[i + 1];
      const escapes = state === 'plain' || (next !== undefined && '$`"\\\n'.includes(next));
      add(escapes ? text.slice(i, i + 2) : c);
      i += escapes ? 2 : 1;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      const assign = inAssignment();
      cut();
      frames.push({ tick: false, outer: state, depth: 0, assign });
      nest(frames.length);
      state = 'plain';
      i += 2;
      continue;
    }
    if (c === '`') {
      if (top?.tick) {
        cut();
        frames.pop();
        state = top.outer;
        after = closeKind(top);
      } else {
        const assign = inAssignment();
        cut();
        frames.push({ tick: true, outer: state, depth: 0, assign });
        nest(frames.length);
        state = 'plain';
      }
      i++;
      continue;
    }
    if (state === 'double' || state === 'body') { // separators and newlines are text here
      if (state === 'double' && c === '"') state = 'plain';
      add(c);
      i++;
      continue;
    }
    // plain
    if ((c === '|' || c === '&') && text[i + 1] === c) { cut(); i += 2; continue; }
    if (c === ';' || c === '|') { cut(); i++; continue; }
    if (c === ')') { // a subshell ends, or the $( substitution it closes
      cut();
      if (top && !top.tick) {
        if (top.depth > 0) top.depth--;
        else { frames.pop(); state = top.outer; after = closeKind(top); }
      }
      i++;
      continue;
    }
    if (c === '(') { cut(); if (top && !top.tick) top.depth++; i++; continue; } // a subshell starts (or <( ))
    if (c === '{' && !filled && BLANK.test(text[i + 1] ?? '')) { cut(); i++; continue; } // a group starts
    if (c === "'") state = 'single';
    else if (c === '"') state = 'double';
    else if (c === '$' && text[i + 1] === "'") { state = 'ansi'; add("$'"); i += 2; continue; }
    else if (c === '#' && (i === 0 || /[ \t\n;|&(]/.test(text[i - 1]))) { cut(); state = 'comment'; at = 'comment'; }
    else if (c === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') { add('<<<'); i += 3; continue; } // a here-string
      let j = i + 2;
      const dash = text[j] === '-';
      if (dash) j++;
      while (text[j] === ' ' || text[j] === '\t') j++;
      let delim = '';
      let quoted = false;
      while (j < n && !/[ \t\n;|&<>()]/.test(text[j])) {
        step();
        const ch = text[j];
        if (ch === "'" || ch === '"') {
          const end = text.indexOf(ch, j + 1);
          if (end < 0) return null;
          delim += text.slice(j + 1, end);
          quoted = true;
          j = end + 1;
        } else if (ch === '\\') {
          if (j + 1 >= n) return null;
          delim += text[j + 1];
          quoted = true;
          j += 2;
        } else {
          delim += ch;
          j++;
        }
      }
      if (delim) {
        if (feeds === null) { // behind wrappers too: env bash <<'EOF' feeds a shell
          let k = 0; // its words read the shell's way: env FOO='a bash b' cat is cat
          const w = commandWord(() => {
            const r = readWord(cur, k);
            if (!r) return null;
            k = r.end;
            return r.value;
          });
          feeds = w !== null && SHELLS.test(w);
        }
        pending.push({ delim, quoted, dash, shell: feeds });
        add(text.slice(i, j));
        i = j;
        continue;
      }
      add('<<');
      i += 2;
      continue;
    }
    add(c);
    i++;
  }
  if (state !== 'plain' && state !== 'comment' && state !== 'body') return null;
  if (frames.length || pending.length) return null;
  cut();
  return segs;
}

// at most this many unshown hand-run hooks are kept; past it the oldest are dropped and counted
// (manual_hooks_dropped), so the owner sees "and N more" (WP-5/R24: recording 45,000 was quadratic)
const MANUAL_KEPT = 50;
const COMMIT_BY_MS = 20000; // a sweep's ceiling and its commit end by this long after process start (WP-5/R25)
function noteManualHooks(L, ctx, line, belongs, seen, ceiling = Infinity) {
  const s = L.sessions[ctx.session];
  let e;
  try { e = JSON.parse(line); } catch {
    // the caller passes only lines that hold a tool call and mention wl hook: one that can't be
    // parsed may hold a hand-run hook, so it counts as unchecked, never as none (WP-15/R10)
    if (s) s.tool_calls_unchecked = (s.tool_calls_unchecked ?? 0) + 1;
    return;
  }
  if (!e || e.type !== 'assistant' || e.isSidechain || (belongs && !belongs(e))) return;
  if (!s) return;
  const blocks = Array.isArray(e.message?.content) ? e.message.content : [];
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    // one line can hold many blocks (60,000: Codex's round 16f): the ceiling is checked every 1,000, and
    // past it the blocks left that look like hook calls are counted as unchecked, not read: a look-alike
    // is no call (echo 'wl hook stop'), so they never count as hand-run hooks (WP-5/R25, R26)
    if (k % 1000 === 999 && Date.now() > ceiling) {
      let left = 0;
      for (const x of blocks.slice(k)) if (x?.type === 'tool_use' && typeof x.input?.command === 'string' && HOOK_CALL.test(x.input.command)) left += 1;
      if (left) s.tool_calls_unchecked = (s.tool_calls_unchecked ?? 0) + left;
      break;
    }
    const event = b?.type === 'tool_use' && typeof b.input?.command === 'string' ? hookInvocation(b.input.command) : null;
    if (!event) continue;
    const id = b.id ?? e.uuid ?? null;
    s.manual_hooks ??= [];
    if (id && seen.has(id)) continue; // a Set of the ones recorded, built once a sweep: no scan of the list
    if (id) seen.add(id);
    s.manual_hooks.push({ at: e.timestamp ?? iso(ctx.now), tool_use: id, event, command: clip(b.input.command, 160) });
    if (s.manual_hooks.length > 20) s.manual_hooks = trimShown(s.manual_hooks, 20); // shown ones first, as before
    let unshown = 0;
    for (const x of s.manual_hooks) if (!x.shown) unshown += 1;
    if (unshown > MANUAL_KEPT) { // the oldest unshown one goes, counted
      s.manual_hooks.splice(s.manual_hooks.findIndex((x) => !x.shown), 1);
      s.manual_hooks_dropped = (s.manual_hooks_dropped ?? 0) + 1;
      continue;
    }
    glog(L, ctx, `the agent ran wl hook ${event} itself (tool use ${id ?? '?'}): what it piped in is not the owner's`);
  }
}

/** The start of a line that may be an owner event: a user message (not a tool result) or a queued one. */
function looksOwner(head) {
  if (head.includes('"queued_command"')) return true;
  return head.includes('"type":"user"') && !head.includes('"toolUseResult"') && !head.includes('"tool_result"');
}
/** A last line still being written (no newline yet) that may be an owner event. */
function tailMayBeOwner(fd, from, size) {
  const len = Math.min(HEAD_MAX, size - from);
  if (len <= 0) return false;
  const buf = Buffer.alloc(len);
  return looksOwner(buf.subarray(0, fs.readSync(fd, buf, 0, len, from)).toString('utf8'));
}

/** The absolute position of the first newline at or after `from`, or -1 before `size`. */
function findNewline(fd, from, size) {
  const buf = Buffer.alloc(SCAN_BLOCK);
  for (let pos = from; pos < size; pos += SCAN_BLOCK) {
    const n = fs.readSync(fd, buf, 0, Math.min(SCAN_BLOCK, size - pos), pos);
    const nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl !== -1) return pos + nl;
  }
  return -1;
}

/**
 * An import's receipt (wl-import:<hash>, printed by `wl hook import`) in an event the host
 * wrote for a hook's output confirms that import. The same receipt inside a tool result, an
 * assistant message or a sidechain is what an agent running the command itself would leave,
 * and confirms nothing. A receipt confirms its own payload only: another revision of the same
 * record stays as it is (provisional until its own receipt arrives, and still an ask that
 * gates). A row an older version marked a duplicate of another revision reopens when its own
 * receipt proves it genuine.
 */
function confirmReceipts(L, ctx, line, belongs) {
  let e;
  try { e = JSON.parse(line); } catch { return; }
  if (!e || e.isSidechain || e.toolUseResult !== undefined || (belongs && !belongs(e))) return;
  const content = Array.isArray(e.message?.content) ? e.message.content : [];
  if (content.some((b) => b?.type === 'tool_result' || b?.type === 'tool_use')) return;
  const hookOutput = (e.type === 'attachment' && /hook/i.test(String(e.attachment?.type ?? '')))
    || (e.type === 'user' && e.isMeta && /<user-prompt-submit-hook>|hook/i.test(JSON.stringify(e.message?.content ?? '')))
    || (e.type === 'system' && /hook/i.test(String(e.subtype ?? '')));
  if (!hookOutput) return;
  for (const m of line.matchAll(/wl-import:([0-9a-f]{12})/g)) {
    const a = L.asks.find((x) => x.receipt === `wl-import:${m[1]}` && !x.confirmed && x.session === ctx.session);
    if (a) {
      a.confirmed = { via: 'transcript', uuid: e.uuid ?? null, receipt: a.receipt, at: iso(ctx.now) };
      delete a.flag;
      glog(L, ctx, `${a.id} confirmed: its receipt is in a hook-output event of the transcript`);
      if (a.status === 'duplicate' && a.dup_of && L.asks.some((x) => x.id === a.dup_of && x.ref === a.ref && x.receipt !== a.receipt)) {
        // superseded by another revision of the record, and genuine after all: an ask again, and it gates
        glog(L, ctx, `${a.id} (ref ${clip(a.ref, 40)}) reopened: its own receipt proves it genuine, not a stand-in for ${a.dup_of}`);
        a.status = 'unsorted';
        delete a.dup_of;
      }
    }
  }
}

// What a cursor has read is kept as digests of segments SEG bytes long (`segs`) and of the
// unfinished last one (`tail`), so checking it again can go on where the last check stopped
// (`round`) rather than read from byte zero every time. Each check covers at least MIN_CHECK of
// it however little time is left (one segment, and on a file that grew the last one it checked
// again: small beside the chunk a read always takes). A sweep with no budget checks all of it.
const SEG = 8 * 1024 * 1024;
const MIN_CHECK = SEG;
const EMPTY_DIGEST = sha16(Buffer.alloc(0));
/** The 16-hex digest of a hash state so far, which goes on. */
const peek = (h) => h.copy().digest('hex').slice(0, 16);

function newCursor(ctx, fields) {
  return { offset: 0, last_uuid: null, session: ctx.session, at: iso(ctx.now), first_at: iso(ctx.now), anchor: null, dev: null, ino: null, unreadable: [], segs: [], tail: EMPTY_DIGEST, ...fields };
}

/** Feed the file's bytes [from, to) to each hash state in `hs`, block by block. */
function feedRange(hs, fd, from, to) {
  const buf = Buffer.alloc(Math.max(1, Math.min(SCAN_BLOCK, to - from)));
  for (let pos = from; pos < to;) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - pos), pos);
    if (n <= 0) break;
    for (const h of hs) h.update(buf.subarray(0, n));
    pos += n;
  }
}

/** The digest of whole segment `k` as the file holds it now. */
function segDigest(fd, k) {
  const h = crypto.createHash('sha256');
  feedRange([h], fd, k * SEG, (k + 1) * SEG);
  return h.digest('hex').slice(0, 16);
}

/**
 * The segment digests of the file's first `to` bytes in one pass, with the hash states of the
 * unfinished last segment (`tail`) and of all of it (`all`): {segs, tail, all}; null when the
 * budget (`deadline`) ran out first (MIN_CHECK of it is always done).
 */
function segmentsOf(fd, to, deadline) {
  const all = crypto.createHash('sha256');
  const segs = [];
  let pos = 0;
  for (; pos + SEG <= to; pos += SEG) {
    if (pos >= MIN_CHECK && Date.now() + RESERVE_MS > deadline) return null;
    const h = crypto.createHash('sha256');
    feedRange([h, all], fd, pos, pos + SEG);
    segs.push(h.digest('hex').slice(0, 16));
  }
  const tail = crypto.createHash('sha256');
  feedRange([tail, all], fd, pos, to);
  return { segs, tail, all };
}

/**
 * What the next sweep compares against: identity, size, modification and change times, and the
 * first block. (The digests of what was read, `segs` and `tail`, are kept as it is read.)
 */
function remember(cur, fd, st) {
  cur.dev = st.dev;
  cur.ino = st.ino;
  cur.size = st.size;
  cur.mtime = st.mtimeMs;
  cur.ctime = st.ctimeMs; // a write can put the modification time back, not the change time
  cur.head_len = Math.min(HEAD_MAX, st.size);
  cur.head = headHash(fd, cur.head_len);
}

/**
 * Sweep `file` from its cursor inside an update(). First contact sets the cursor to the end
 * of the last complete line (no backlog import); a missing file starts at 0. The cursor
 * records the file's identity (dev, inode), the hash of its first block, its size,
 * modification and change times, the hash of the line it ends on, and digests of every byte before it (per
 * segment, `segs`, and of the unfinished last one, `tail`).
 * A new identity, a shorter file, a changed first block or anchor line, a same-size file with
 * a new modification or change time, or (whenever the file changed) bytes before the cursor that are no
 * longer the ones read means the file was replaced or rewritten: it is replayed from the start
 * with event-uuid dedupe. During a replay (persisted until it reaches the replacement's end) events from
 * before first contact are history: they never become new asks (they may still pair with a
 * hook capture). A line longer than a chunk is stepped
 * over (reported if it looked like an owner message), never a stall. A malformed candidate
 * line is skipped with a recovery point kept and reported.
 * `backlogFrom` (an ISO time) replaces the first contact for a session that has been read before
 * or was pinned late: the file is read from its start, and events from before that time are
 * history, so nothing it holds since the session began goes unread. With `current` (a read made
 * inside a turn, or at its end), the turn in progress is never history: while it reads that part,
 * the cursor keeps where this session's last typed owner prompt from before the floor lies, and
 * where the owner's words after it lie (`turn.held`: offsets only, so it keeps its place across
 * sweeps that run out of time); once the read is past that part, they are taken as new.
 * A sweep reads to the end of the file, chunk by chunk. Inside a hook it stops once less than
 * RESERVE_MS of the hook's budget (`deadline`) is left, so the hook can still commit; it then
 * returns pending (with the bytes left), and so it does when the last line, still being
 * written, may be an owner event. The Stop hook holds the stop on a pending sweep (run
 * `wl sweep`, which has no budget, then stop again).
 * The check of the part already read goes on where the last check stopped (`round`): the
 * unfinished last segment every time, then whole segments, at least MIN_CHECK of them however
 * little time is left. It is done only once every segment is checked since the file last changed:
 * a file that only grew keeps its round once the segments it checked are checked again from the
 * last one back (that one always, the rest while time is left), and those left out are checked
 * again from segment 0 when the round reaches its end; any other change starts the round again.
 * A sweep with no budget (wl sweep) checks all of it every time, and the first sweep of a cursor
 * an older wl kept with no change time, or of a round it saved (no `dirty`), starts the round
 * again. It does not stop the read, so a short sweep still reads a growing file's
 * current ask; while it is not done, the sweep returns pending (the Stop holds), and a change it
 * finds later replays the file. A cursor an older wl kept (one digest of all it read) is checked
 * in full once; out of time before that, nothing past it is read and the sweep returns pending
 * with `unchecked`, and so does a first contact whose digests could not be made in time.
 * Returns {captured, first, backlog, replaced, missing, pending, unchecked, left, unreadable, latestHumanAt}.
 */
export function sweepTranscript(L, ctx, { file, key = file, belongs = null, classify, maxChunk = MAX_CHUNK, backlogFrom = null, current = false, deadline = getDeadline() }) {
  const out = { captured: [], first: false, backlog: false, replaced: false, reset: false, missing: false, pending: false, left: 0, unreadable: [], latestHumanAt: null };
  if (!file) return out;
  sweepSteps = SWEEP_STEPS; // the hook parser's steps for this sweep, all its commands together (WP-5/R23)
  const mine = L.sessions[ctx.session];
  if ((mine?.manual_hooks?.length ?? 0) > MANUAL_KEPT + 20) { // a ledger from before the cap (WP-5/R25): trimmed once, linearly
    const unshown = mine.manual_hooks.filter((x) => !x.shown);
    const kept = unshown.slice(-MANUAL_KEPT);
    mine.manual_hooks_dropped = (mine.manual_hooks_dropped ?? 0) + unshown.length - kept.length;
    mine.manual_hooks = [...mine.manual_hooks.filter((x) => x.shown).slice(-20), ...kept];
  }
  const seenHooks = new Set((L.sessions[ctx.session]?.manual_hooks ?? []).map((x) => x.tool_use).filter(Boolean));
  // a hard ceiling, checked line by line even in the first chunk (which is read whole, so a short Stop still
  // gets on): twice the budget, counted from process start as the hook's budget is (14 s of a Stop's 7,
  // against the host's 30) (WP-5/R24)
  const started = Date.now() - process.uptime() * 1000;
  const ceiling = deadline === Infinity ? Infinity : Math.min(deadline + Math.max(0, deadline - started), started + COMMIT_BY_MS - RESERVE_MS);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    out.missing = true;
    if (!L.sweep[key]) L.sweep[key] = newCursor(ctx, {});
    return out;
  }
  // an owner-looking line wl could not read: kept (it holds the Stop) until a later read of the
  // file resolves it, or `wl sweep --clear` clears it with a reason; only dealt-with ones are trimmed
  const unreadable = (cur, rec, why) => {
    out.unreadable.push(rec);
    const list = [...cur.unreadable, rec];
    let extra = list.length - UNREADABLE_KEPT;
    cur.unreadable = list.filter((u) => !(extra > 0 && (u.resolved || u.cleared) && extra-- > 0));
    glog(L, ctx, `${why}: ${file}`);
  };
  // Pending prompt markers (a note-prefixed prompt the hook could not capture in one piece):
  // resolved when the transcript event for that prompt is read, even when its words are excluded
  // or the event is meta/sidechain/tool-shaped and skipped for capture (WP-22/R1).
  const pendingPrompts = () => L.sessions?.[ctx.session]?.pending_prompts ?? [];
  const hasPendingPrompt = () => pendingPrompts().some((p) => p && !p.resolved);
  const promptEventHashes = (parts) => {
    const out = new Set();
    if (!parts?.length) return out;
    for (const s of [parts.join('\n'), parts.join(''), parts.join('\n\n')]) out.add(crypto.createHash('sha256').update(s).digest('hex'));
    return out;
  };
  const resolvePendingEvent = (e, lineStart, lineEnd) => {
    const list = pendingPrompts();
    if (!list.length) return false;
    if (!list.some((p) => p && !p.resolved)) return false;
    if (!e || e.type !== 'user' || e.isSidechain || e.isCompactSummary || e.isVisibleInTranscriptOnly) return false;
    if (e.toolUseResult !== undefined) return false;
    const content = e.message?.content;
    if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result')) return false;
    const ts = typeof e.timestamp === 'string' ? e.timestamp : null;
    const outcome = ownerMessage(e) ? 'owner' : 'none';
    const identity = (p) => `${p.prompt_id ?? ''}:${p.sha ?? ''}:${p.mark ?? ''}`;
    const resolveGroup = (group) => {
      const keys = new Set(group.map(identity));
      const all = list.filter((p) => p && !p.resolved && keys.has(identity(p)));
      for (const p of all) p.resolved = { at: ts, uuid: e.uuid ?? null, outcome };
      return all.length > 0;
    };
    let matches = [];
    if (e.promptId) for (const p of list) if (p && !p.resolved && p.prompt_id && p.prompt_id === e.promptId) matches.push(p);
    if (matches.length) return resolveGroup(matches);
    if (!e.isMeta) {
      const parts = textParts(content);
      if (!ownerPromptEvent(e, parts)) return false;
      const hashes = promptEventHashes(parts);
      const eligible = list.filter((p) => p && !p.resolved && typeof p.mark === 'number' && p.sha && hashes.has(p.sha)
        && p.mark <= lineEnd
        && !(p.prompt_id && e.promptId && p.prompt_id !== e.promptId));
      if (!eligible.length) return false;
      // the event whose line contains (or starts at) the marker's byte position; duplicates resolve
      // together, and distinct prompts hooked before a flush pair FIFO by their own text hash
      const inLine = eligible.filter((p) => lineStart <= p.mark && p.mark <= lineEnd);
      const pool = inLine.length ? inLine : eligible;
      const groups = new Map();
      for (const p of pool) {
        const k = identity(p);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(p);
      }
      return resolveGroup(groups.values().next().value);
    }
    return false;
  };
  try {
    const st = fs.fstatSync(fd);
    let cur = L.sweep[key];
    if (!cur && backlogFrom) {
      // inside a turn, its own prompt and what follows are new whatever their time: when wl begins
      // at this very read (an empty ledger), or a wl command began it mid-turn, the floor is later
      // than the turn's prompt, which a first Stop must not lose (`turn`, below)
      // (inside a turn, a last line still being written is no history either: the part before the
      // floor ends with the last complete line)
      L.sweep[key] = cur = newCursor(ctx, { first_at: backlogFrom, replay: { floor_at: backlogFrom, until: current ? lastLineEnd(fd, st.size) : st.size }, ...(current ? { turn: { held: [] } } : {}) });
      glog(L, ctx, `transcript read from its start (a session read before, or pinned late; events before ${backlogFrom} are history${current ? ', except the turn in progress' : ''}): ${file}`);
      out.backlog = true;
    }
    if (!cur) {
      const offset = lastLineEnd(fd, st.size);
      const s = segmentsOf(fd, offset, deadline);
      if (!s) {
        // out of time before what lies before the cursor was hashed: no cursor yet (reconcile.js
        // then reads this file from the session's start), and the Stop holds
        Object.assign(out, { pending: true, unchecked: true, left: st.size });
        return out;
      }
      L.sweep[key] = cur = newCursor(ctx, { offset, anchor: anchorAt(fd, offset), segs: s.segs, tail: peek(s.tail) });
      remember(cur, fd, st);
      out.first = true;
      return out;
    }
    cur.at = iso(ctx.now);
    cur.first_at ??= L.sessions[ctx.session]?.first ?? cur.at;
    cur.unreadable ??= [];
    // outside a replay the byte position decides what is new (an event may carry an earlier time)
    const floorAt = (lineStart) => (cur.replay && lineStart < cur.replay.until ? Date.parse(cur.replay.floor_at) || 0 : 0);
    // the owner's AskUserQuestion answers in a tool result: recorded with their own event's time
    const takeAnswer = (e, r, ts, lineStart, bytes) => {
      const shape = answerShape({ questions: r.questions }, r);
      if (shape.kind === 'unknown') {
        // never skipped in silence: it may be the owner's answer
        unreadable(cur, { offset: lineStart, bytes, at: iso(ctx.now), excerpt: `AskUserQuestion result with an unexpected shape (${shape.why})` }, `AskUserQuestion result at byte ${lineStart} has an unexpected shape (${shape.why})`);
        return;
      }
      if (shape.kind !== 'answers') return;
      const toolUseId = (Array.isArray(e.message?.content) ? e.message.content : []).find((b) => b?.type === 'tool_result')?.tool_use_id ?? e.sourceToolUseID;
      const before = L.asks.length;
      // the answer's time is its own event's timestamp, never this sweep's
      recordAnswers(L, ctx, { toolUseId, eventId: e.uuid, at: ts || null, questions: shape.questions, answers: shape.answers, annotations: shape.annotations, via: 'sweep' });
      out.captured.push(...L.asks.slice(before));
    };
    // a typed or queued owner message: a new ask, or (history) only the record of a hook capture
    const takeOwner = (m, history) => {
      if (!history && m.at && (!out.latestHumanAt || m.at > out.latestHumanAt)) out.latestHumanAt = m.at;
      const status = classify ? classify(m.text, m) : 'unsorted';
      // history never becomes a new ask; it may still be the transcript's record of a hook capture
      const confirmed = { via: 'transcript', uuid: m.uuid ?? null, at: iso(ctx.now) };
      const { ask, dup } = addAsk(L, ctx, { text: m.text, source: m.source, uuid: m.uuid, at: m.at ?? ctx.now, status, capture: 'sweep', create: !history, confirmed, attribution: m.attribution });
      if (ask && !dup) {
        // an event the transcript records with no time: its time is not this sweep's, it is unknown
        if (!m.at) ask.at_unknown = true;
        out.captured.push(ask);
      } else if (ask && dup === 'text' && ask.uuid === m.uuid) {
        // a hook capture this event confirms: its time is the event's, or unknown when it has none
        if (m.at) { ask.at = iso(m.at); delete ask.at_unknown; } else ask.at_unknown = true;
      }
    };
    // the turn in progress (a read inside a turn): while the part before the floor is read, where
    // this session's last typed prompt from before the floor lies, and the owner's words after it
    const inTurnPart = (lineStart) => !!(cur.turn && cur.replay && lineStart < cur.replay.until);
    const holdForTurn = (lineStart, bytes, answer) => {
      if (inTurnPart(lineStart) && cur.turn.held.length) cur.turn.held.push({ at: lineStart, len: bytes, ...(answer ? { answer: true } : {}) });
    };
    // past that part: that prompt began the turn in progress, so it and what followed are new after
    // all; they are read again from the file by their offsets (the cursor keeps no text). A read
    // that stops short of the end of that part (out of time) takes what it holds so far too, and
    // keeps looking (`keep`): no ask waits on a later read, and one taken twice is one ask (event
    // ids); at worst an older turn's prompt is taken once, which errs on the side of blocking
    const takeTurn = ({ keep = false } = {}) => {
      const held = cur.turn?.held ?? [];
      const before = out.captured.length;
      if (!keep) delete cur.turn;
      for (const h of held) {
        const b = Buffer.alloc(h.len);
        fs.readSync(fd, b, 0, h.len, h.at);
        let e;
        try { e = JSON.parse(b.toString('utf8')); } catch { continue; }
        if (belongs && !belongs(e)) continue;
        if (h.answer) {
          if (e.toolUseResult) takeAnswer(e, e.toolUseResult, Date.parse(e.timestamp) || 0, h.at, h.len);
          continue;
        }
        const m = ownerMessage(e);
        resolvePendingEvent(e, h.at, h.at + h.len + 1);
        if (m) takeOwner(m, false);
      }
      if (held.length && (!keep || out.captured.length > before)) glog(L, ctx, `the turn in progress began before the floor, at byte ${held[0].at}${keep ? ' (so far: the read stopped short)' : ''}: its ${held.length} owner event${held.length === 1 ? '' : 's'} read as new: ${file}`);
    };
    const known = cur.ino !== null && cur.ino !== undefined;
    let why = '';
    let reread = ''; // why the file is read again from its start once what is new is read (below)
    let seg = null; // the hash state of the unfinished last segment read, [seg.at, seg.end): the read goes on with it
    // the same size with a time that moved: written in place (a write can put the modification time
    // back, not the change time; a change of mode or links moves it too, and costs a read again)
    const moved = cur.size === st.size && (cur.mtime && st.mtimeMs !== cur.mtime ? 'modification' : cur.ctime !== undefined && st.ctimeMs !== cur.ctime ? 'change' : '');
    // what was read checked again from its start, changed or not: by a sweep with no budget (wl
    // sweep: all of it, every time), and for a cursor an older wl kept with no change time, before
    // what it read counts as checked (the one it takes in now is the one later changes are seen by)
    const full = deadline === Infinity || cur.ctime === undefined;
    if (known && (cur.ino !== st.ino || cur.dev !== st.dev)) why = 'a new file at this path';
    else if (st.size < cur.offset) why = `shorter than the cursor (${st.size} < ${cur.offset})`;
    else if (cur.head && cur.head_len && headHash(fd, cur.head_len) !== cur.head) why = 'the start of the file changed';
    else if (cur.anchor && anchorAt(fd, cur.offset) !== cur.anchor) why = 'the line at the cursor changed';
    else if (moved) why = `rewritten in place (same size, new ${moved} time)`;
    else if (cur.offset > 0 && (full || cur.offset < st.size || st.size !== cur.size || st.mtimeMs !== cur.mtime || cur.round)) {
      // what was read before, checked again (a rewrite can keep the first block and the anchor line
      // and still change what lies between)
      if (!Array.isArray(cur.segs)) {
        // a cursor an older wl kept, with one digest of all it read: checked in full once more, its
        // segments made on the way. Out of time before that, it is not started again next time:
        // what is new is read now (the current ask with it), and then the file is read again from
        // its start, as a replaced file is (event ids dedupe; what came before first contact stays
        // history), its digests made as it goes: a read that keeps its place, so short Stops get through it
        const s = segmentsOf(fd, cur.offset, deadline);
        if (!s) reread = 'a cursor an older wl kept, out of time to check it in one go';
        else if (cur.prefix !== undefined && cur.prefix_at === cur.offset && peek(s.all) !== cur.prefix) why = 'the part already read changed';
        else {
          cur.segs = s.segs;
          seg = { at: s.segs.length * SEG, end: cur.offset, h: s.tail };
          delete cur.prefix;
          delete cur.prefix_at;
        }
      } else {
        // its unfinished last segment every time, and its whole segments in turn, from where the last
        // check stopped (`round`): at least MIN_CHECK of them, more while time is left. What is not
        // checked again yet holds the Stop (pending, below) but does not stop the read, so a short
        // Stop still reads the current ask; a change found later replays the file (event ids dedupe)
        const at = cur.segs.length * SEG;
        const t = crypto.createHash('sha256');
        feedRange([t], fd, at, cur.offset);
        if (peek(t) !== (cur.tail ?? EMPTY_DIGEST)) why = 'the part already read changed';
        else {
          seg = { at, end: cur.offset, h: t };
          // a check counts only for the file as it was when it was made, so the round is done, and
          // the Stop's hold clears, only once every segment is checked since the file last changed
          // (WP-1/R24: a rewrite between two checks can't slip through, nor stand once the round
          // ends). A file that only grew (the size is larger; the first block, the line at the cursor
          // and the unfinished last segment are as they were) keeps the round going: the segments it
          // checked are checked again from the last one back, that one always (so a short Stop still
          // ends a two-segment file's round), the rest while time is left; those it had no time for
          // (`dirty`) are checked again from segment 0 once the round reaches its end. Any other
          // change starts the round again, and so does a full check (`full`). Every round saved
          // says whether it is dirty; one that doesn't was saved by an older wl, which kept no such
          // record, so what it checked counts for nothing and it starts again from segment 0 too
          const older = cur.round && typeof cur.round.dirty !== 'boolean';
          if (full || older || (cur.round && !(st.size >= cur.size))) cur.round = { at: 0, dirty: false };
          else if (cur.round && st.size > cur.size) {
            let j = cur.round.at - 1;
            for (let first = true; j >= 0 && (first || Date.now() + RESERVE_MS <= deadline); j -= 1, first = false) {
              if (segDigest(fd, j) !== cur.segs[j]) { why = 'the part already read changed'; break; }
            }
            cur.round.dirty = !why && j >= 0;
          }
          cur.round ??= { at: 0, dirty: false };
          let k = cur.round.at;
          for (let done = 0; !why && (done < MIN_CHECK || Date.now() + RESERVE_MS <= deadline);) {
            if (k >= cur.segs.length) {
              if (!cur.round.dirty) break;
              k = 0; // some were checked before the file last changed: again from segment 0
              cur.round.dirty = false;
              continue;
            }
            if (segDigest(fd, k) !== cur.segs[k]) { why = 'the part already read changed'; break; }
            k += 1;
            done += SEG;
          }
          if (!why) {
            if (k >= cur.segs.length && cur.round.dirty) { k = 0; cur.round.dirty = false; }
            if (k >= cur.segs.length) delete cur.round;
            else cur.round.at = k;
          }
        }
      }
    }
    if (why) {
      glog(L, ctx, `transcript replaced (${why}); replaying it from the start with event dedupe: ${file}`);
      cur.offset = 0;
      cur.last_uuid = null;
      cur.long_line = null;
      // the old digests describe the old file
      cur.segs = [];
      cur.tail = EMPTY_DIGEST;
      delete cur.round;
      delete cur.prefix;
      delete cur.prefix_at;
      seg = null;
      // the lines it could not read are read again: what is still unreadable is recorded anew
      for (const u of cur.unreadable) if (!u.cleared && !u.resolved) u.resolved = `the transcript was read again from its start (${why})`;
      // what was history at first contact stays history on every chunk, until the replay
      // reaches the end the replacement had when it was found (persisted across sweeps)
      cur.replay = { floor_at: cur.first_at, until: st.size };
      if (cur.turn) cur.turn.held = []; // offsets in the old file: the turn is looked for again in this one
      out.replaced = true;
      out.reset = true;
    }
    // the digests of what is read, kept as it is read: the bytes from the cursor on go to `seg`, and
    // each segment it fills is sealed into cur.segs (a cursor at 0 starts them afresh)
    if (cur.offset === 0) {
      cur.segs = [];
      delete cur.round;
      delete cur.prefix;
      delete cur.prefix_at;
      seg ??= { at: 0, end: 0, h: crypto.createHash('sha256') };
    }
    const segFeed = (bytes) => {
      if (!Array.isArray(cur.segs)) return; // an older wl's cursor being read again from its start (reread): its digests come then
      if (!seg) {
        // no check made this sweep: the unfinished last segment's state, from the file
        const at = cur.segs.length * SEG;
        const h = crypto.createHash('sha256');
        feedRange([h], fd, at, cur.offset);
        seg = { at, end: cur.offset, h };
      }
      for (let off = 0; off < bytes.length;) {
        const take = Math.min(bytes.length - off, seg.at + SEG - seg.end);
        seg.h.update(bytes.subarray(off, off + take));
        off += take;
        seg.end += take;
        if (seg.end === seg.at + SEG) {
          cur.segs.push(seg.h.digest('hex').slice(0, 16));
          seg = { at: seg.end, end: seg.end, h: crypto.createHash('sha256') };
        }
      }
    };
    const segFeedRange = (from, to) => {
      const buf = Buffer.alloc(Math.max(1, Math.min(SCAN_BLOCK, to - from)));
      for (let p = from; p < to;) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - p), p);
        if (n <= 0) break;
        segFeed(buf.subarray(0, n));
        p += n;
      }
    };
    // read to the end of the file; a hook stops while it still has time to commit, and says what is left
    let chunks = 0;
    let readBytes = 0; // the bytes of whole lines read in this sweep
    while (cur.offset < st.size) {
      if (chunks > 0 && Date.now() + RESERVE_MS > deadline) { out.pending = true; break; }
      chunks += 1;
      const len = Math.min(st.size - cur.offset, maxChunk);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, cur.offset);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl === -1) {
        if (len < maxChunk) break; // only a partial line so far
        // one line longer than a whole chunk: find its end and step over it
        const from = cur.long_line?.start === cur.offset ? cur.long_line.scanned : cur.offset + len;
        const end = findNewline(fd, from, st.size);
        const head = buf.subarray(0, Math.min(HEAD_MAX, len)).toString('utf8');
        if (end === -1) {
          // still being written: an owner message this long is not read yet, so the Stop holds on it
          cur.long_line = { start: cur.offset, scanned: st.size };
          if (looksOwner(head)) out.pending = true;
          break;
        }
        if (looksOwner(head)) {
          unreadable(cur, { offset: cur.offset, bytes: end + 1 - cur.offset, at: iso(ctx.now), excerpt: `a line of ${end + 1 - cur.offset} bytes, too long to read` }, `transcript line at byte ${cur.offset} is too long to read`);
        }
        segFeedRange(cur.offset, end + 1);
        cur.offset = end + 1;
        cur.last_uuid = null;
        cur.long_line = null;
        cur.anchor = anchorAt(fd, cur.offset);
        continue;
      }
      let pos = 0;
      let lastLine = null;
      let stopped = false;
      while (pos <= lastNl) {
        // past a first chunk's worth (which a sweep always reads), the deadline is checked line by line,
        // not only between chunks (Codex's round 16d); past it, the sweep stops after the last whole line,
        // its cursor saved there, and the next sweep goes on from it. The first chunk's heavy lines are
        // bounded by the parser's step budget for the sweep (SWEEP_STEPS)
        if (readBytes > 0 && ((readBytes >= maxChunk && Date.now() + RESERVE_MS > deadline) || Date.now() > ceiling)) { stopped = true; break; }
        const nl = buf.indexOf(0x0a, pos);
        readBytes += nl + 1 - pos;
        const lineBuf = buf.subarray(pos, nl);
        const lineStart = cur.offset + pos;
        lastLine = buf.subarray(pos, nl + 1);
        pos = nl + 1;
        if (cur.turn && !inTurnPart(lineStart)) takeTurn(); // before what came after that part, in order
        if (!lineBuf.length) continue;
        const line = lineBuf.toString('utf8');
        if (line.includes('wl-import:')) confirmReceipts(L, ctx, line, belongs);
        if (line.includes('"tool_use"') && HOOK_CALL.test(line)) noteManualHooks(L, ctx, line, belongs, seenHooks, ceiling);
        const answerLine = mayBeAnswer(line);
        const ownerLine = !answerLine && mayBeOwner(line);
        const pendingLine = !answerLine && !ownerLine && line.includes('"type":"user"') && hasPendingPrompt();
        if (!answerLine && !ownerLine && !pendingLine) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          unreadable(cur, { offset: lineStart, bytes: lineBuf.length, at: iso(ctx.now), excerpt: clip(line, 120) }, `transcript line at byte ${lineStart} could not be read (${lineBuf.length} bytes)`);
          continue;
        }
        if (belongs && !belongs(e)) continue; // another session's event in a shared transcript
        const lineEnd = lineStart + lineBuf.length + 1;
        if (pendingLine) { resolvePendingEvent(e, lineStart, lineEnd); continue; }
        if (answerLine) {
          const r = e.toolUseResult;
          const ts = Date.parse(e.timestamp) || 0;
          if (r && Array.isArray(r.questions) && r.answers && typeof r.answers === 'object') {
            if (ts && ts < floorAt(lineStart)) holdForTurn(lineStart, lineBuf.length, true); // history, unless it is the turn's
            else takeAnswer(e, r, ts, lineStart, lineBuf.length);
          }
          continue;
        }
        const m = ownerMessage(e);
        const markerMatched = resolvePendingEvent(e, lineStart, lineEnd);
        const rawHistory = m ? !!(m.at && m.at < floorAt(lineStart)) : false;
        if (inTurnPart(lineStart)) {
          // a later typed prompt starts a later turn, even when its text is dropped: one from
          // before the floor may be the turn's start (held), one after it is new anyway (then
          // nothing before it is the turn's). Replacing held also stops an earlier turn being
          // imported, and seeding it holds the queued events after a dropped prompt (WP-22/R1).
          const parts = e.type === 'user' ? textParts(e.message?.content) : null;
          if (ownerPromptEvent(e, parts)) {
            const ts = Date.parse(e.timestamp) || 0;
            const hist = m ? rawHistory : (!ts ? true : ts < floorAt(lineStart));
            cur.turn.held = hist ? [{ at: lineStart, len: lineBuf.length }] : [];
          } else if (m && rawHistory) holdForTurn(lineStart, lineBuf.length, false);
        }
        if (!m) continue;
        // an owner prompt event matched by its pending marker is the prompt of this turn, never
        // history, even when its event was written before the hook's floor (WP-22/R1)
        const history = markerMatched && m.source === 'prompt' ? false : rawHistory;
        takeOwner(m, history);
      }
      const u = lastLine && lastLine.toString('utf8').match(/"uuid":"([^"]+)"/);
      if (u) cur.last_uuid = u[1];
      const done = stopped ? pos : lastNl + 1; // the bytes of the whole lines read
      segFeed(buf.subarray(0, done));
      cur.offset += done;
      // hash exactly what anchorAt() will read back: the line, or its last ANCHOR_MAX bytes
      if (lastLine) cur.anchor = sha16(lastLine.length > ANCHOR_MAX ? lastLine.subarray(lastLine.length - ANCHOR_MAX) : lastLine);
      if (stopped) { out.pending = true; break; }
    }
    // a sweep that ran past its deadline (the ceiling, or a long first chunk) still commits what it read,
    // or the next Stop would start again from the old cursor (Codex's round 16f): the run's deadline moves
    // on by the reserve, never past COMMIT_BY_MS from process start, well inside the host's 30 s
    if (deadline !== Infinity && Date.now() + RESERVE_MS > getDeadline()) extendDeadline(Math.min(Date.now() + RESERVE_MS, started + COMMIT_BY_MS));
    if (reread) {
      // what is new was read above; now the whole file is read again from its start, as when it was
      // replaced, making its digests on the way, across as many sweeps as it takes (the Stop holds)
      glog(L, ctx, `transcript read again from its start once what is new was read (${reread}); event ids dedupe: ${file}`);
      cur.offset = 0;
      cur.last_uuid = null;
      cur.long_line = null;
      cur.anchor = null;
      cur.segs = [];
      cur.tail = EMPTY_DIGEST;
      delete cur.round;
      delete cur.prefix;
      delete cur.prefix_at;
      for (const u of cur.unreadable) if (!u.cleared && !u.resolved) u.resolved = `the transcript was read again from its start (${reread})`;
      cur.replay = { floor_at: cur.first_at, until: st.size };
      if (cur.turn) cur.turn.held = [];
      seg = null;
      out.pending = true;
    }
    if (cur.offset < st.size) {
      // what is left: lines this sweep had no time for, or a last line still being written that may be the owner's
      out.left = st.size - cur.offset;
      if (!out.pending && !cur.long_line) out.pending = tailMayBeOwner(fd, cur.offset, st.size);
    }
    if (cur.round) {
      // what was read before and is not checked again yet: the Stop holds until it is (wl sweep, with
      // no budget, checks it all)
      out.pending = true;
      out.left += (cur.round.dirty ? cur.segs.length : cur.segs.length - cur.round.at) * SEG;
    }
    if (seg) cur.tail = peek(seg.h);
    if (out.pending) cur.pending = { at: iso(ctx.now), left: out.left };
    else delete cur.pending;
    if (cur.turn && cur.replay && cur.offset >= cur.replay.until) takeTurn(); // the read ended right where that part does
    else if (cur.turn && out.pending) takeTurn({ keep: true }); // out of time inside that part
    if (cur.replay && cur.offset >= cur.replay.until) cur.replay = null;
    markDuplicateCaptures(L, ctx, ctx.session);
    remember(cur, fd, st);
    return out;
  } finally {
    fs.closeSync(fd);
  }
}
