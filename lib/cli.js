// The wl command line. bin/wl calls main().
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findLedger, refusedText, ignoredText, trustLedger, unsafeLedger, registryFile, ledgerPaths, update, readLedger, readMetrics, appendError, WlError, chainNotice, LEDGER_VERSION,
  newerFormat, newerFormatSaid, refuseNewerFormat,
} from './store.js';
import { audit } from './audit.js';
import { confirmPending, reconcileSession } from './reconcile.js';
import { repinTranscript, readerFor } from './transcripts.js';
import { report } from './report.js';
import {
  addAsk, sortAsk, newPackage, addReq, setCheck, transition, waitReq, blockReq, deferReq, cancelReq,
  pausePkg, resumePkg, cancelPkg, claimPkg, handoffPkg, resolveReq, touchSession, glog, iso, clip, short,
  evidenceLabel, ackAudit, predecessorsOf, adoptLateAsks, PKG_OPEN, resolvePkg, recordEscape, setBase,
} from './model.js';
import { attemptsNote, verifyRun, verifyObserved, verifyInspected, verifyIndependent, closePackage, gitTree, gitHead, staleEvidence, checkDirFor, satisfiedEvidence, escapeProof, isProofRef, evalsStale, CHECK_RUNNER } from './evidence.js';
import { consequentialState, consequentialStates, resolveCommit, ignoredBase } from './evidence.js'; // WP-2/R10, R25: the gate's own files
import { fileList } from './gate.js';
import { statusText, statusJson, renderMd, statsText, reviewBrief, readyText } from './render.js';
import { runHook, rulesNotLoaded, hooksChanged } from './hooks.js';
import { findingsText } from './verdict.js';
import { mask } from './mask.js';
import { recordBaseline, baselineDue, baselineLine, verifyNotes, checkTerms } from './evidence.js'; // wl req's baseline and terms, wl verify's notes
import { thisCopy, versionLine, compareWithRecord, shellQuote } from './copies.js'; // wl version, and each command's comparison with its session's recorded copy (WP-5/R35, R38)

const BIN = fileURLToPath(new URL('../bin/wl', import.meta.url));

/**
 * How to spell the command in messages: WL_CMD when it is set, else this copy's own path, quoted where
 * a shell would split it. PATH is not looked at (WP-5/R38: no guess at which wl a shell would run; a
 * command of another copy compares itself with the session's recorded copy and says so).
 */
export function wlName(env = process.env) {
  return env.WL_CMD || shellQuote(BIN);
}

const VALUE = new Set(['from', 'why', 'blocked-by', 'accept', 'check', 'into', 'wait', 'source', 'ref', 'how', 'where', 'what', 'by', 'on', 'job', 'owner', 'reviewer', 'next', 'accept-stale', 'clear', 'review', 'fix', 'min-tests', 'expect', 'snapshot', 'verdict-file', 'not', 'keep', 'escape', 'needs', 'tried']);
const BOOL = new Set(['optional', 'queued', 'consequential', 'json', 'all', 'md', 'asks', 'help', 'write', 'repin']);
const OPTIONAL_VALUE = new Set(['run', 'ack', 'sandbox']); // a value when one follows, else true (wl audit --ack --owner …; a bare --sandbox is refused with its values)

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('--') || a.length === 2) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const k = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (eq !== -1) { flags[k] = a.slice(eq + 1); continue; }
    if (BOOL.has(k)) { flags[k] = true; continue; }
    if (OPTIONAL_VALUE.has(k)) {
      const n = argv[i + 1];
      if (n !== undefined && !n.startsWith('--')) { flags[k] = n; i++; } else flags[k] = true;
      continue;
    }
    if (VALUE.has(k)) {
      if (i + 1 >= argv.length) throw new WlError(`--${k} needs a value`);
      flags[k] = argv[++i];
      continue;
    }
    throw new WlError(`unknown option --${k} (wl help)`);
  }
  return { pos, flags };
}

const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

// What marks a shell an agent runs commands in: Claude Code's variables (in Bash as in its hooks;
// CLAUDE_CODE_SESSION_ATTENDED is what tells a hook call from a hook run by hand in a terminal),
// the test and eval harness's forced-attended flags, and Codex's sandboxed shell. An agent that
// strips them can still run wl trust: a limit the docs state.
const AGENT_ENV = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT',
  'WL_FORCE_ATTENDED', 'EVAL_WL_FORCE_ATTENDED', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED'];

/**
 * wl trust <dir>: add a ledger outside git that wl did not make here (made before this check, or
 * moved) to this account's registry. Only the owner does that, in their own terminal: inside an
 * agent session it refuses, so an agent told a ledger is foreign can't make it trusted.
 */
function trust(pos, { env, cwd, wl }) {
  const agent = AGENT_ENV.find((k) => env[k]);
  const named = pos[0] ? path.resolve(cwd, String(pos[0])) : '<folder>/.agent-ledger';
  if (agent) throw new WlError(`wl trust is for the owner, in their own terminal: this is an agent session (${agent} is set), so it refuses. Ask the owner to run "${wl} trust ${named}" in their own terminal if that ledger is theirs.`);
  need(pos[0], `wl trust needs a ledger folder: ${wl} trust <folder>/.agent-ledger`);
  const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
  let dir = named;
  if (path.basename(dir) !== '.agent-ledger' && isDir(path.join(dir, '.agent-ledger'))) dir = path.join(dir, '.agent-ledger');
  if (path.basename(dir) !== '.agent-ledger' || !isDir(dir)) throw new WlError(`${dir} is not a .agent-ledger folder: wl trust takes a ledger outside git, <folder>/.agent-ledger (one inside git needs no trust)`);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new WlError(`${dir} is a symlink: wl trusts a ledger folder itself, not a link to one (WP-5/R27); to use the ledger it points at, work in that folder`);
  // trust is for the folder this account made: one other users can write stays unused (WP-5/R19)
  const unsafe = unsafeLedger(dir);
  if (unsafe) throw new WlError(`${dir} can't be trusted while ${unsafe.replace(/^it /, 'the folder ')}: ${unsafe.startsWith('other users') ? `make it yours alone first (chmod -R go-w ${dir}), after checking what it holds` : 'only its owner can use it'}`);
  const { real, added } = trustLedger(dir, env);
  return added ? `Trusted ${real}: wl uses it from ${path.dirname(real)} and the folders below it (registry: ${registryFile(env)}).` : `${real} was already trusted (no change).`;
}

function cliCtx(env, p) {
  const pid = Number.parseInt(env.CLAUDE_PID, 10) || null;
  let session = env.CLAUDE_CODE_SESSION_ID || env.WL_SESSION || '';
  if (!session && pid) {
    // inside Claude without the session id: use the latest attended session of this process
    try {
      const L = readLedger(p, { newer: true });
      const cands = Object.entries(L.sessions).filter(([, s]) => s.pid === pid && !s.successor).sort((a, b) => String(b[1].last_seen).localeCompare(String(a[1].last_seen)));
      if (cands.length) session = cands[0][0];
    } catch { /* fall through */ }
  }
  if (!session && env.CLAUDECODE === '1') {
    process.stderr.write('wl: warning: no CLAUDE_CODE_SESSION_ID and no session of this process in the ledger; acting as "manual", so the Stop gate will not see this work. Set CLAUDE_CODE_SESSION_ID.\n');
  }
  return { session: session || 'manual', pid, now: Date.now() };
}

/**
 * What a check could use that its snapshot did not hold (verifyRun's `outside`, recorded as
 * run.outside_snapshot): node_modules linked in from the checkout, ignored paths, submodule
 * contents. '' when there is nothing.
 */
export function outsideText(o) {
  if (!o) return '';
  const parts = [];
  if (o.linked?.length) parts.push(`${o.linked.join(', ')} linked from the checkout`);
  if (o.ignored?.count) parts.push(`${o.ignored.count} ignored path${o.ignored.count === 1 ? '' : 's'} not in the snapshot (${(o.ignored.some ?? []).slice(0, 3).join(', ')}${o.ignored.count > 3 ? ', …' : ''})`);
  if (o.submodules?.length) parts.push(`submodule contents not in it (${o.submodules.slice(0, 3).join(', ')}${o.submodules.length > 3 ? ', …' : ''})`);
  return parts.length ? `The check could also use what the snapshot leaves out: ${parts.join('; ')}.` : '';
}

function verifyHint(wl, ref, check) {
  return check ? `${wl} verify ${ref} --run` : `${wl} verify ${ref} --run "<check>" | --how observed --where <file> --what "…" | --how inspected --what "…"`;
}

const HELP = (wl) => `wl: the work ledger. Owner asks become packages of requirements; the Stop hook
keeps a session from ending its turn while its own work is open.

  ${wl} status [--all] [--json] [--asks]       what is open: asks, packages, other sessions, stale evidence
  ${wl} new "<title>" [--from A-1,A-2] [--queued --why "<owner's order>"] [--consequential]
  ${wl} ready                                    what can start now: open requirements whose --blocked-by items are all verified (read-only)
  ${wl} req WP-n "<text>" [--optional] [--blocked-by R1] [--accept "<criteria>"] [--check "<command>" [--min-tests N] [--expect "<regex>"]]
                                                 a pass must also show at least N tests, and a line of output the regex matches
                                                 [--not "<what it must not touch>"] [--keep "<what it must keep>"]: shown in the review brief and the close table
  ${wl} req WP-n/Rn [--check "<command>"] [--min-tests N] [--expect "<regex>"] (--owner "<words>" | --reviewer "<ref>")   change a declared check
  ${wl} req WP-n/Rn [--not "<what>"] [--keep "<what>"] (--owner "<words>" | --reviewer "<ref>")   change a declared --not or --keep ("" removes it)
  ${wl} sort A-n --into WP-n[/Rn] | --ack "<why>" | --wait "<question>"
  ${wl} add "<text>" [--source manual] [--ref <id>]   an ask from another channel (never counts as the owner's words)
  ${wl} start Rn | WP-n                          doing (or a queued/paused package active again)
  ${wl} done Rn                                  implemented, not yet verified
  ${wl} verify Rn --run [cmd]                    runs the declared check (or declares it); exit 0 = verified
  ${wl} verify Rn --how observed --where <file> --what "…"   the file must be newer than the last done
  ${wl} verify Rn --how inspected --what "…"     allowed, always reported as "inspected only"
  ${wl} verify WP-n --how independent --by "<reviewer>" --what "<findings, resolved>" --snapshot <the tree the brief names>
                                                 [--verdict-file <json>]: the reviewer's verdict (schemas/review-verdict.schema.json);
                                                 its tree is the snapshot; a No, or a Yes listing a P1 or P2, is recorded but doesn't count for close
                                                 [--sandbox <read-only|workspace-write|danger-full-access|none|unknown>]: how the reviewer ran;
                                                 the snapshot is the whole id the brief names, <tree>+<hash>
  ${wl} wait Rn "<question>" [--on background --job <task id>]   until the owner's next message or 30 min
  ${wl} wait WP-n "<what runs>" --on background --job <task id>   a consequential package's review, while it runs (or "<question>")
  ${wl} block Rn "<reason>" --needs "<the exact action that unblocks it>" --tried "<what you tried>"   ends at the owner's next message
  ${wl} defer Rn --owner "<the owner's words>"   also: ${wl} cancel Rn|WP-n, ${wl} pause WP-n (same rule)
  ${wl} claim WP-n [--owner "<words>"]           hand-off, same process, ended process, or the owner's words
  ${wl} base WP-n <commit> --owner "<words>"     a base for a package an older wl made; the words name the commit
  ${wl} handoff WP-n --next "<what the next session does first>"
  ${wl} close WP-n [--accept-stale "<reason>" --owner "<words>"]   prints the reconciliation table
  ${wl} render [--md]                            markdown summary for status files or pages
  ${wl} render --review WP-n                     a brief for a fresh reviewer: the owner's asks verbatim, each contract and its evidence, the range,
                                                 and docs/review-rules.md as it was at the package's base
  ${wl} stats                                    missed asks, blocks, yields, false blocks, escapes, review yield, hook latency
  ${wl} report [--json] [--write]                what is verified on the current contract and tree (eval graders)
  ${wl} audit [--json]                           verify the hash chain; explain any edit made outside wl
  ${wl} audit --ack --owner "<words>"            acknowledge recorded breaks (words said after them)
  ${wl} sweep --clear <byte> --why "<what it was>"   let go of a transcript line wl could not read (shown to the owner)
  ${wl} sweep [--repin]                          read this session's transcript to its end (the Stop says when);
                                                 --repin pins the transcript the hooks name now, when the pin can't be read
  ${wl} feedback false-block "<why>"             report a block that should not have happened
  ${wl} version                                  this copy of wl: its version (lib/version.js, synced from package.json), its check runner (a pass is credited
                                                 only by a wl with the runner that made it), its ledger format, and where it is
  ${wl} escape "<what the owner found>"           a miss the owner caught; open until its fix is shown failing on it:
  ${wl} req WP-n "<text>" --check "<command>" --escape E-n   the check that fails on it, tied to it as it is declared
  ${wl} escape E-n --fix WP-n/Rn                  proven: that requirement is tied to E-n, its check was red before the fix and is verified now, on the current code
                                                 (nothing else closes one: the owner's words can defer or cancel the requirement, and the escape stays open)
                                                 (with a fix, wl reminds you to add an eval case for the escape)
  ${wl} trust <folder>/.agent-ledger             the owner, in their own terminal: use a ledger outside git that wl did not make
                                                 here (made before this check, or moved); refused inside an agent session
  ${wl} hook session-start|prompt|answer|stop|instructions|config-change   called by the hooks (reads the hook JSON on stdin)
  ${wl} hook subagent-stop|pre-tool-use|stop-failure   also called by the hooks: a subagent's delivery, edits in the ledger folder, a turn an API error ended
  ${wl} hook import                              a project hook pipes review-page/in-app records in (owner words)

Rn alone works when you own one active package; otherwise use WP-n/Rn.
The ledger is <git common dir>/agent-ledger in git. Outside git it is the nearest .agent-ledger at or
above this folder that wl made under this account or the owner trusted (listed in
$WL_STATE_DIR/trusted-ledgers, else $XDG_STATE_HOME/wl/trusted-ledgers, else
~/.local/state/wl/trusted-ledgers) and that only this account can write, else ./.agent-ledger.
Any other is passed over (refused when it is this folder's own and nothing above can be used), so a
planted ledger's packages are never shown, its checks never run, and it never hides a trusted one.
`;

/** With an escape's fix: the reminder to add an eval case for it, so the evals catch the miss if it comes back (WP-5/R8). */
const evalCase = (e) => `\nNow add an eval case for ${e.id}, so the evals catch it if it comes back: a case under plugin/evals/ (scripts/eval.sh runs them), or a step in scripts/e2e-multiturn.mjs.`;

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

export async function main(argv, { env = process.env, cwd = process.cwd(), stdin = readStdin } = {}) {
  const outLines = [];
  const print = (s) => outLines.push(s);
  const flush = () => { if (outLines.length) process.stdout.write(outLines.join('\n') + '\n'); };
  const wl = wlName(env);
  const [cmd, ...rest] = argv;
  if (cmd === 'hook') {
    const event = rest[0];
    let raw = null;
    let readError = null;
    try { raw = await stdin(); } catch (e) { readError = e; }
    const r = runHook(event, raw, env, { cwd, wl, readError });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    return r.code;
  }
  let p = null;
  try {
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
      process.stdout.write(HELP(wl));
      return 0;
    }
    // this copy of wl, with no ledger needed: the hooks may run another copy than the one on PATH (the
    // plugin's), and a pass is credited only by a wl with the check runner that made it (WP-14/R1).
    // Its version is package.json's, as scripts/sync-plugin.mjs writes it into lib/version.js (WP-5/R35,
    // R39: no file is read for it); one that is not a SemVer 2.0.0 version fails, saying why
    if (cmd === 'version' || cmd === '--version') {
      const c = thisCopy({ runner: CHECK_RUNNER, format: LEDGER_VERSION });
      print(versionLine(c));
      flush();
      if (!c.versionWhy) return 0;
      process.stderr.write(`wl: ${c.versionWhy}, so this copy's version is unknown\n`);
      return 1;
    }
    const { pos, flags } = parseArgs(rest);
    // before the ledger is looked for: it is how the owner makes a refused one usable
    if (cmd === 'trust') {
      print(trust(pos, { env, cwd, wl }));
      flush();
      return 0;
    }
    // outside git, a .agent-ledger this account didn't make or trust is never read (WP-5/R5)
    const found = findLedger(cwd, env);
    if (found.refused) throw new WlError(refusedText(found.refused, wl, found.why));
    if (found.ignored) process.stderr.write(`${ignoredText(found.ignored, found.dir, wl, found.why)}\n`);
    p = ledgerPaths(found.dir);
    // the ledger's format, read once (WP-5/R40): the refusal below names this value, and the comparison
    // and the line the refusal ends with are chosen by it, so another wl upgrading the ledger meanwhile
    // can't make them disagree
    const newer = COMMANDS[cmd] ? newerFormat(p) : null;
    const ctx = cliCtx(env, p);
    // This copy compared with the copy this session's hooks recorded (WP-5/R38, R39; lib/copies.js): only
    // in an attended Claude Code shell, for a session whose record in this ledger a hook wrote. It reads
    // the ledger in any format and writes nothing, so it comes before the newer-format refusal below,
    // which names the recorded copy. A ledger that can't be read is said here, and the command then
    // meets it itself.
    let c = null;
    if (env.CLAUDE_CODE_SESSION_ATTENDED === '1' && ctx.session !== 'manual') {
      try { c = compareWithRecord(readLedger(p, { newer: true }).sessions[ctx.session], { runner: CHECK_RUNNER, format: LEDGER_VERSION, ledger: newer }); } catch (e) {
        c = { notice: `can't tell whether this copy of wl is the one this session's hooks run: the ledger can't be read (${e?.message ?? e}). A command that records is refused, as the ledger fails closed.`, refuse: true, refusal: '' };
      }
    }
    // a ledger in a newer format than this wl knows (WP-14/R5): a command that would act is refused
    // here, before it runs a check or does any other work (lib/store.js refused only at the write, so
    // wl verify --run ran the command first). Where the session's record names a copy in another folder
    // that knows that format, the refusal ends with the comparison's recovery line: that copy's wl to
    // run, and docs/onboarding.md step 3 (WP-5/R39); where it names this copy's folder, the folder's
    // advice the comparison gives, as wl ready says it: the newer wl to restore there (WP-5/R40), or
    // one to update it to, whatever format the record names (WP-5/R41). One that only reads goes on,
    // and says the ledger is newer: wl status in its own output, the others on stderr.
    if (newer !== null) {
      if (!readsOnly(cmd, flags)) {
        try { refuseNewerFormat(p, newer); } catch (e) {
          if (e instanceof WlError && c?.refusal) e.message = `${e.message}. ${c.refusal}`;
          throw e;
        }
      }
      if (cmd !== 'status') process.stderr.write(`wl: ${newerSaid(newer)}\n`);
    }
    // A difference is said on stderr; a command that records is refused where the check runner or ledger
    // format differs, or the two can't be compared. One that only reads runs.
    if (c) {
      if (c.refuse && !readsOnly(cmd, flags)) throw new WlError(`refused: ${c.notice}`);
      if (c.notice) process.stderr.write(`wl: ${c.notice}\n`);
    }
    const mutate = (fn) => update(p, (L) => {
      touchSession(L, ctx, { cwd });
      if (!L.project) L.project = cwd;
      // words the owner typed this turn confirm against the transcript before they are checked
      if (typeof flags.owner === 'string' && flags.owner.trim()) confirmPending(L, ctx, { refs: typeof pos[0] === 'string' ? [pos[0]] : [] });
      return fn(L);
    }, { op: `cli ${cmd}`, actor: ctx.session });
    const code = COMMANDS[cmd]
      ? await COMMANDS[cmd]({ pos, flags, ctx, p, cwd, env, wl, print, mutate })
      : (() => { throw new WlError(`unknown command "${cmd}" (wl help)`); })();
    flush();
    return code ?? 0;
  } catch (err) {
    flush();
    if (err instanceof WlError) {
      process.stderr.write(`wl: ${err.message}\n`);
      return err.exitCode ?? 1;
    }
    if (p) appendError(p, `cli ${cmd}`, err);
    process.stderr.write(`wl: unexpected error: ${err?.message ?? err}${p ? ` (details in ${p.errors})` : ''}\n`);
    return 2;
  }
}

// The commands that only read the ledger; with these flags they write (a file in the ledger's
// folder, or the ledger itself), and count as acting.
const READS = { status: [], ready: [], render: [], audit: ['ack'], report: ['write'], stats: [] };
const readsOnly = (cmd, flags) => Object.hasOwn(READS, cmd) && !READS[cmd].some((f) => flags[f] !== undefined);
/** What a read-only command says of a ledger in a newer format. */
const newerSaid = (v) => `${newerFormatSaid(v)}: what is shown is read by this wl's rules and may leave out or misread what the newer format holds, and nothing can be recorded. Use the newer wl, or update wl (every installed copy, before any new session).`;

function need(v, msg) {
  if (v === undefined || v === null || v === true || !String(v).trim()) throw new WlError(msg);
  return String(v);
}

const COMMANDS = {
  status({ flags, ctx, p, cwd, env, wl, print }) {
    const L = readLedger(p, { newer: true });
    const tested = L.packages.some((pk) => PKG_OPEN.includes(pk.state) && pk.requirements.some((r) => r.evidence.some((e) => e.how === 'tested' && e.satisfied)));
    // why each open package is consequential, and how its review stands (WP-2/R10): the tree is read once
    const open = L.packages.filter((pk) => PKG_OPEN.includes(pk.state));
    const cs = consequentialStates(open, cwd, { exclude: [p.dir], current: tested ? gitTree(cwd, { exclude: [p.dir] }) : undefined });
    const stale = tested ? staleEvidence(L, cs.current) : [];
    const tamper = chainNotice(p, L);
    // the rules, the hook wiring or the skill changed after the last recorded eval run (WP-5/R8)
    const evals = evalsStale(cwd);
    // a ledger in a newer format is still read, and status says so first (WP-14/R5)
    const newer = Number.isInteger(L.version) && L.version > LEDGER_VERSION ? L.version : null; // of the ledger the reader resolved (WP-14/R6)
    if (flags.json) print(JSON.stringify({ ...statusJson(L, ctx.session, { all: !!flags.all, stale, ledgerPath: p.file, states: cs.states, evals }), tamper: tamper || null, ...(newer !== null ? { newer_format: newer } : {}) }, null, 2));
    else {
      if (newer !== null) print(`!! wl: ${newerSaid(newer)}\n`);
      // part of the metrics that can't be read (WP-15/R12): said, since a note below may be missing for it
      const unreadMetrics = readMetrics(p).unread;
      if (unreadMetrics) print(`!! wl: ${mask(unreadMetrics)}: what it recorded is not shown\n`);
      // one line when this session has no record that the owner's rules loaded (WP-4/R9)
      const rules = rulesNotLoaded(L, p, ctx.session, { cwd, env });
      print(statusText(L, ctx.session, { all: !!flags.all, stale, now: ctx.now, wl, ledgerPath: p.file, asks: !!flags.asks, tamper, states: cs.states, rules, evals, hooks: hooksChanged(p, ctx.session, env) }));
    }
  },

  // what can start now (WP-8/R7): read-only, it never writes the ledger
  ready({ ctx, p, wl, print }) {
    print(readyText(readLedger(p, { newer: true }), ctx.session, { wl }));
  },

  new({ pos, flags, ctx, cwd, wl, print, mutate }) {
    const title = need(pos[0], 'wl new needs a title: wl new "<title>"');
    const from = list(flags.from);
    const base = gitHead(cwd).head; // where the work starts, for the review brief's range (null outside git or before a first commit)
    const baseIgnored = ignoredBase(cwd); // the listed files git ignores, hashed now (WP-2/R25)
    const r = mutate((L) => newPackage(L, ctx, { title, from, queued: !!flags.queued, why: flags.why ?? '', consequential: !!flags.consequential, base, baseIgnored }));
    if (r.noop) {
      print(`${r.pkg.id} "${clip(r.pkg.title, 60)}" already exists (no change)${from.length ? `; ${from.join(', ')} sorted into it` : ''}.`);
      return;
    }
    print(`${r.pkg.id} "${clip(r.pkg.title, 60)}" created (${r.pkg.state}, owned by this session).${from.length ? ` ${from.join(', ')} sorted into it.` : ''} Add its requirements: ${wl} req ${r.pkg.id} "<text>"`);
  },

  req({ pos, flags, ctx, p, cwd, print, mutate }) {
    const target = need(pos[0], 'wl req needs a package: wl req WP-n "<text>"');
    // A check declared here runs once, now, on a snapshot of the code: its baseline (red, or
    // already passing). The requirement is recorded first, so a baseline that can't be made
    // never loses it; while none is recorded, the same wl req runs it again.
    const baseline = (r) => {
      if (!baselineDue(r.req)) return;
      let b;
      try {
        b = recordBaseline(p, ctx, `${r.pkg.id}/${r.req.id}`, { cwd });
      } catch (e) {
        if (!(e instanceof WlError)) appendError(p, 'cli req baseline', e);
        b = { recorded: false, why: e instanceof WlError ? e.message : `unexpected error (details in ${p.errors})` };
      }
      print(baselineLine(b));
      const tail = b.recorded && !b.baseline.error && !b.baseline.passed ? String(b.tail ?? '').trimEnd() : '';
      if (tail) print(`Its output ends (masked):\n${tail.split('\n').slice(-8).join('\n').slice(-600)}`);
    };
    // the check's terms (WP-2/R16), as given: lib/model.js parses and checks them
    const terms = { minTests: flags['min-tests'], expect: flags.expect };
    // what it must not touch and what it must keep (WP-8/R6), as given
    const limits = { not: flags.not, keep: flags.keep };
    const limitsSaid = (req) => `${req.not ? ` [must not touch: ${clip(req.not, 60)}]` : ''}${req.keep ? ` [must keep: ${clip(req.keep, 60)}]` : ''}`;
    const termsSaid = (req) => { const t = checkTerms(req); return t ? `; a pass must also show ${t}` : ''; };
    // the escape its check is declared to fail on (WP-13/R12)
    const tieSaid = (req) => (req.escape ? ` [tied to ${req.escape}: its check is the one that fails on it]` : '');
    if (target.includes('/') || /^R\d+$/i.test(target)) {
      if (flags.check === undefined && flags.accept === undefined && terms.minTests === undefined && terms.expect === undefined && limits.not === undefined && limits.keep === undefined && flags.escape === undefined) {
        throw new WlError('to change a requirement, give --check "<command>", --accept "<criteria>", --min-tests N, --expect "<regex>", --not "<what it must not touch>" and/or --keep "<what it must keep>"');
      }
      const checkDir = flags.check !== undefined ? checkDirFor(cwd) : null;
      const r = mutate((L) => setCheck(L, ctx, target, { check: flags.check, accept: flags.accept, owner: flags.owner, reviewer: flags.reviewer, checkDir, ...terms, ...limits, escape: flags.escape }));
      print(r.noop ? `${r.pkg.id}/${r.req.id}: no change.` : `${r.pkg.id}/${r.req.id} contract updated: check "${clip(r.req.check, 60)}"${mask(termsSaid(r.req))}${r.req.accept ? `, accept "${clip(r.req.accept, 60)}"` : ''}${limitsSaid(r.req)}${tieSaid(r.req)}.`);
      baseline(r);
      return;
    }
    const text = need(pos[1], 'wl req needs the requirement text: wl req WP-n "<text>"');
    const checkDir = flags.check ? checkDirFor(cwd) : null;
    const r = mutate((L) => addReq(L, ctx, target, { text, optional: !!flags.optional, blockedBy: list(flags['blocked-by']), accept: flags.accept ?? '', check: flags.check ?? '', checkDir, ...terms, not: limits.not ?? '', keep: limits.keep ?? '', escape: flags.escape }));
    if (r.noop) print(`${r.pkg.id}/${r.req.id} already exists: ${clip(r.req.text, 70)} (no change).`);
    else print(`${r.pkg.id}/${r.req.id} added${r.req.mandatory ? '' : ' (optional)'}: ${clip(r.req.text, 70)}${r.req.check ? ` [check: ${r.req.check}${mask(termsSaid(r.req))}]` : ''}${r.req.blocked_by.length ? ` [after ${r.req.blocked_by.join(', ')}]` : ''}${limitsSaid(r.req)}${tieSaid(r.req)}`);
    baseline(r);
  },

  sort({ pos, flags, ctx, print, mutate }) {
    const id = need(pos[0], 'wl sort needs an ask: wl sort A-n --into WP-n[/Rn] | --ack "<why>" | --wait "<question>"');
    const r = mutate((L) => sortAsk(L, ctx, id, { into: flags.into !== undefined ? list(flags.into) : undefined, ack: flags.ack === true ? '' : flags.ack, wait: flags.wait, owner: flags.owner }));
    if (r.noop) { print(`${r.ask.id} is already ${r.ask.status} (no change).`); return; }
    if (r.ask.status === 'sorted') print(`${r.ask.id} sorted into ${r.refs.join(', ')}.${r.refs.some((x) => !x.includes('/')) ? ' If it adds requirements, record them: wl req <WP> "<text>"' : ''}`);
    else if (r.ask.status === 'ack') print(`${r.ask.id} acknowledged: ${clip(r.ask.note, 80)}.`);
    else print(`${r.ask.id} waits on the owner: "${clip(r.ask.wait.question, 80)}". Ask it now; the wait ends at the owner's next message or after 30 minutes.`);
  },

  add({ pos, flags, ctx, print, mutate }) {
    const text = need(pos[0], 'wl add needs the text: wl add "<text>" [--source manual]');
    const source = flags.source && flags.source !== true ? String(flags.source) : 'manual';
    const r = mutate((L) => addAsk(L, ctx, { text, source, ref: flags.ref, status: 'unsorted', capture: 'cli' }));
    print(r.dup ? `${r.ask.id} already captured (${r.dup}; ${r.ask.status}).` : `${r.ask.id} captured (${source}, unsorted).`);
  },

  start({ pos, ctx, print, mutate }) {
    const ref = need(pos[0], 'wl start needs a requirement or package: wl start Rn | WP-n');
    if (/^WP-\d+$/i.test(ref)) {
      const r = mutate((L) => resumePkg(L, ctx, ref));
      print(r.noop ? `${r.pkg.id} is already active (no change).` : `${r.pkg.id} active.`);
      return;
    }
    const r = mutate((L) => transition(L, ctx, ref, 'start'));
    print(r.noop ? `${r.pkg.id}/${r.req.id} is already doing (no change).` : `${r.pkg.id}/${r.req.id} doing.`);
  },

  done({ pos, ctx, wl, print, mutate }) {
    const ref = need(pos[0], 'wl done needs a requirement: wl done Rn');
    const r = mutate((L) => transition(L, ctx, ref, 'done'));
    const full = `${r.pkg.id}/${r.req.id}`;
    print(r.noop ? `${full} is already implemented (no change). Verify it: ${verifyHint(wl, full, r.req.check)}` : `${full} implemented. Verify it: ${verifyHint(wl, full, r.req.check)}`);
  },

  verify({ pos, flags, ctx, p, cwd, wl, print }) {
    const ref = need(pos[0], 'wl verify needs a requirement: wl verify Rn --run [cmd] | --how observed|inspected');
    if (flags.run !== undefined) {
      const r = verifyRun(p, ctx, ref, typeof flags.run === 'string' ? flags.run : undefined, { cwd });
      const L = readLedger(p);
      const { req } = resolveReq(L, ctx, r.ref);
      const ran = req.evidence.at(-1).run.cmd;
      if (r.extra) {
        // another command never verifies, nor does it undo a pass of the declared check (WP-2/R15)
        const pass = req.state === 'verified' ? satisfiedEvidence(req) : null;
        const said = `${r.ref}: "${clip(ran, 60)}" exited ${r.exit}, recorded as extra evidence; it is not the declared check (${req.check})`;
        if (pass?.how === 'tested' && !pass.extra) {
          const here = req.evidence.at(-1).run.tree;
          const when = `${String(pass.at).slice(0, 16).replace('T', ' ')} UTC`;
          print(pass.run?.tree && pass.run.tree === here
            ? `${said}. ${r.ref} stays verified by its declared check (it passed at ${when}, on this code).`
            : `${said}. ${r.ref} stays verified by its declared check, but that pass ran on other code than this run: re-run the check before closing: ${wl} verify ${r.ref} --run`);
        } else {
          print(`${said}, so ${r.ref} is not verified. Run the check: ${wl} verify ${r.ref} --run`);
        }
      } else if (r.verified) {
        print(`${r.ref} verified: ${ran} exited 0 in ${r.ms} ms, on snapshot ${String(r.snapshot).slice(0, 12)} of the code.`);
      } else {
        print(`${r.ref} NOT verified: ${ran} exited ${r.exit} in ${r.ms} ms${r.timedOut ? ' (timed out)' : ''}${r.exit === 0 && r.why ? `, but ${r.why}` : ''}. It stays ${r.state}.`);
      }
      // what the pass proves: red → green, a regression guard, or no baseline recorded
      for (const line of verifyNotes(req, req.evidence.at(-1), { declared: r.declared })) print(mask(line));
      // what the check ran against besides the snapshot, so the agent knows what a pass covers
      const outside = outsideText(r.outside);
      if (outside) print(mask(outside));
      const tries = attemptsNote(req, r.ref);
      if (tries) print(tries);
      if (r.tail && (!r.verified || r.extra)) print(`Output (first and last of 2 KB, masked):\n${r.tail.trimEnd()}`);
      return r.verified ? 0 : 1;
    }
    const how = need(flags.how, 'say how: --run [cmd] | --how observed --where <file> --what "…" | --how inspected --what "…"');
    if (how === 'observed') {
      const r = verifyObserved(p, ctx, ref, { where: flags.where, what: flags.what, cwd });
      print(r.verified ? `${r.ref} verified (observed: ${clip(flags.where, 120)}, sha ${r.sha.slice(0, 8)}).` : r.message);
      return r.verified ? 0 : 1;
    }
    if (how === 'inspected') {
      const r = verifyInspected(p, ctx, ref, { what: flags.what });
      print(r.message);
      return r.verified ? 0 : 1;
    }
    if (how === 'independent') {
      const r = verifyIndependent(p, ctx, ref, { by: flags.by, what: flags.what, where: flags.where, snapshot: typeof flags.snapshot === 'string' ? flags.snapshot : undefined, verdictFile: flags['verdict-file'], sandbox: flags.sandbox, cwd });
      // what it covers (WP-2/R10): the listed files as they are, or the whole tree for a package marked --consequential
      const files = r.on.files ? Object.keys(r.on.files) : [];
      let covers;
      if (r.on.unknown) covers = `It holds no record of the code (${r.on.unknown}), so it can't count for a consequential package.`;
      else if (r.state.flag) covers = `It covers the whole tree as it is now (${String(r.on.tree).slice(0, 12)}), since ${r.ref} is marked --consequential: any change after this needs a new review.`;
      else if (r.state.consequential) covers = `It covers the ${files.length} listed file${files.length === 1 ? '' : 's'} as they are now (${fileList(files, 3)}): a change to any of them after this needs a new review.`;
      else covers = `Nothing in ${r.ref} is consequential now; it covers the ${files.length} listed file${files.length === 1 ? '' : 's'} as they are.`;
      // the reviewer's verdict file (WP-5/R6): what it said and found; a No is recorded and never the review a package needs
      const v = r.verdict;
      const said = v ? ` Its verdict file says ${v.verdict === 'Yes' ? 'verdict Yes' : 'verdict No'}, with ${findingsText(v.findings)}.` : '';
      let no = '';
      if (v?.verdict === 'No') no = ` A No doesn't count as the review ${wl} close needs: fix what it found, then have the new code reviewed.`;
      else if (v && v.findings.P1 + v.findings.P2 > 0) no = ` A Yes that lists a P1 or a P2 doesn't count as the review ${wl} close needs: fix what it found, then have the new code reviewed.`;
      print(`${r.ref} independent review of snapshot ${String(r.snapshot).slice(0, 12)} recorded.${said}${no} ${covers} It is shown to the owner as decided without their words.`);
      return 0;
    }
    throw new WlError(`--how is observed, inspected or independent (tested evidence comes from --run)`);
  },

  wait({ pos, flags, ctx, wl, print, mutate }) {
    const ref = need(pos[0], 'wl wait needs a requirement: wl wait Rn "<question>"');
    const on = flags.on && flags.on !== true ? String(flags.on) : 'owner';
    const r = mutate((L) => waitReq(L, ctx, ref, { question: pos[1] ?? '', on, job: flags.job ?? '' }));
    if (r.review) {
      // a wait on a package's independent review (WP-2/R10)
      const w = r.pkg.review_wait;
      if (on === 'owner') print(`${r.pkg.id}'s independent review waits on the owner: "${clip(w.question, 80)}". Ask it now; the wait ends at the owner's next message or after 30 minutes.`);
      else print(`${r.pkg.id}'s independent review waits on background work: ${clip(w.job || w.question, 80)}. The Stop doesn't hold for it while that job runs, up to 30 minutes; when it ends, record it: ${wl} verify ${r.pkg.id} --how independent --by "<reviewer>" --what "<findings, resolved>" --snapshot <the tree the brief names>`);
      return;
    }
    const full = `${r.pkg.id}/${r.req.id}`;
    if (on === 'owner') print(`${full} waiting on the owner: "${clip(r.req.wait.question, 80)}". Ask it now; the wait ends at the owner's next message or after 30 minutes.`);
    else print(`${full} waiting on background work: ${clip(r.req.wait.job || r.req.wait.question, 80)}. It holds while that job runs (or for 30 minutes if the job id is unknown).`);
  },

  block({ pos, flags, ctx, print, mutate }) {
    const ref = need(pos[0], 'wl block needs a requirement: wl block Rn "<reason>" --needs "<action>" --tried "<what you tried>"');
    const r = mutate((L) => blockReq(L, ctx, ref, pos[1], { needs: flags.needs, tried: flags.tried }));
    const full = `${r.pkg.id}/${r.req.id}`;
    print(r.again ? `${full} still blocked, checked again: it holds until the owner's next message.` : `${full} blocked: ${clip(r.req.reason, 80)}; needs: ${clip(r.req.block.needs, 80)}. It holds until the owner's next message; then check it again. Say so in your report, with what it needs.`);
  },

  defer({ pos, flags, ctx, print, mutate }) {
    const ref = need(pos[0], 'wl defer needs a requirement: wl defer Rn --owner "<words>"');
    const r = mutate((L) => deferReq(L, ctx, ref, { owner: flags.owner }));
    print(r.noop ? `${r.pkg.id}/${r.req.id} is already deferred (no change).` : `${r.pkg.id}/${r.req.id} deferred (owner: "${clip(r.req.owner_quote, 60)}", ${r.req.owner_ref}).`);
  },

  cancel({ pos, flags, ctx, print, mutate }) {
    const ref = need(pos[0], 'wl cancel needs a requirement or package: wl cancel Rn|WP-n --owner "<words>"');
    if (/^WP-\d+$/i.test(ref)) {
      const r = mutate((L) => cancelPkg(L, ctx, ref, { owner: flags.owner }));
      print(r.noop ? `${r.pkg.id} is already cancelled (no change).` : `${r.pkg.id} cancelled with its open requirements (owner: "${clip(flags.owner, 60)}").`);
      return;
    }
    const r = mutate((L) => cancelReq(L, ctx, ref, { owner: flags.owner }));
    print(r.noop ? `${r.pkg.id}/${r.req.id} is already cancelled (no change).` : `${r.pkg.id}/${r.req.id} cancelled (owner: "${clip(r.req.owner_quote, 60)}", ${r.req.owner_ref}).`);
  },

  pause({ pos, flags, ctx, print, mutate }) {
    const ref = need(pos[0], 'wl pause needs a package: wl pause WP-n --owner "<words>"');
    const r = mutate((L) => pausePkg(L, ctx, ref, { owner: flags.owner }));
    print(r.noop ? `${r.pkg.id} is already paused (no change).` : `${r.pkg.id} paused (owner: "${clip(flags.owner, 60)}"). Resume it with: wl start ${r.pkg.id}`);
  },

  // a base for a package an older wl made, on the owner's words naming the commit (WP-2/R10)
  base({ pos, flags, ctx, cwd, print, mutate }) {
    const ref = need(pos[0], 'wl base needs a package and a commit: wl base WP-n <commit> --owner "<their words>"');
    const given = need(pos[1], `wl base needs the commit: wl base ${ref} <commit> --owner "<their words>"`);
    const commit = resolveCommit(cwd, given);
    if (!commit) throw new WlError(`no commit ${clip(given, 40)} in this repository: give the id the owner named`);
    const r = mutate((L) => setBase(L, ctx, ref, { commit, owner: flags.owner }));
    print(`${r.pkg.id}'s base is now ${commit.slice(0, 12)} (owner: "${clip(flags.owner, 60)}", ${r.ask}): what it changed is read from there.`);
  },

  claim({ pos, flags, ctx, print, mutate }) {
    const ref = need(pos[0], 'wl claim needs a package: wl claim WP-n');
    const r = mutate((L) => claimPkg(L, ctx, ref, { owner: flags.owner }));
    print(r.noop ? `${r.pkg.id} is already this session's (no change).` : `${r.pkg.id} claimed from session ${short(r.pkg.owner.from)} (${r.why}). It is yours now (gen ${r.pkg.owner.gen}).`);
  },

  handoff({ pos, flags, ctx, cwd, wl, print, mutate }) {
    const ref = need(pos[0], 'wl handoff needs a package: wl handoff WP-n --next "<next action>"');
    const t = gitHead(cwd);
    const r = mutate((L) => handoffPkg(L, ctx, ref, { next: flags.next, branch: t.branch ?? '', worktree: t.worktree ?? cwd, head: t.head ?? '' }));
    print(`${r.pkg.id} handed off (next: ${clip(r.pkg.handoff.next, 80)}). The next session takes it with: ${wl} claim ${r.pkg.id}`);
  },

  close({ pos, flags, ctx, p, cwd, print }) {
    const ref = need(pos[0], 'wl close needs a package: wl close WP-n');
    const r = closePackage(p, ctx, ref, { acceptStale: flags['accept-stale'], owner: flags.owner, cwd });
    if (r.closed) {
      print(`${ref.toUpperCase()} ${r.already ? 'was already closed' : 'closed'}.`);
      print(r.table);
      return 0;
    }
    print(`${ref.toUpperCase()} not closed:`);
    for (const pr of r.problems) print(`- ${pr}`);
    print('');
    print(r.table);
    return 1;
  },

  render({ flags, ctx, p, cwd, print }) {
    const L = readLedger(p, { newer: true });
    if (flags.review !== undefined) {
      const pkg = resolvePkg(L, ctx, need(flags.review, 'wl render --review needs a package: wl render --review WP-n'));
      const current = gitTree(cwd, { exclude: [p.dir] });
      print(reviewBrief(L, pkg, { current, now: ctx.now, consequential: consequentialState(pkg, current) }).trimEnd());
      return;
    }
    const tested = L.packages.some((pk) => pk.requirements.some((r) => r.evidence.some((e) => e.how === 'tested')));
    const cs = consequentialStates(L.packages.filter((pk) => PKG_OPEN.includes(pk.state)), cwd, { exclude: [p.dir], current: tested ? gitTree(cwd, { exclude: [p.dir] }) : undefined });
    print(renderMd(L, { current: tested ? cs.current : null, now: ctx.now, states: cs.states }).trimEnd());
  },

  audit({ flags, ctx, p, print, mutate }) {
    if (flags.ack !== undefined) {
      const r = mutate((L) => ackAudit(L, ctx, { owner: flags.owner }));
      print(r.noop ? 'No open breaks to acknowledge.' : `Acknowledged breaks through #${r.through} (owner: "${clip(flags.owner, 60)}", ${r.ask}).`);
      return 0;
    }
    const L = readLedger(p, { newer: true });
    const r = audit(p, { signals: L.signals ?? [] });
    if (flags.json) print(JSON.stringify({ ok: r.ok, problems: r.problems, breaks: r.breaks, open: r.open, entries: r.entries, signals: r.signals ?? [] }, null, 2));
    else print(r.text);
    return r.ok ? 0 : 1;
  },

  report({ flags, p, cwd, print }) {
    const L = readLedger(p, { newer: flags.write === undefined });
    const r = report(L, gitTree(cwd, { exclude: [p.dir] }));
    if (flags.write) fs.writeFileSync(path.join(p.dir, 'report.json'), JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
    if (flags.json || flags.write) print(JSON.stringify(r, null, 2));
    else {
      const t = r.totals;
      print(`Mandatory requirements: ${t.mandatory}; verified ${t.verified} (${t.verified_current} by a passing check on the current contract and tree, ${t.stale} stale, ${t.old_contract} on an old contract, ${t.verified_untested} not tested); deferred by the owner ${t.deferred_by_owner}, cancelled by the owner ${t.cancelled_by_owner}; open ${t.open_mandatory}, waiting ${t.waiting}, blocked ${t.blocked}.`);
    }
    return 0;
  },

  stats({ p, wl, print }) {
    const metrics = readMetrics(p);
    // figures from part of the metrics say so, as wl status does (WP-15/R13)
    if (metrics.unread) print(`!! wl: ${mask(metrics.unread)}: the figures below leave out what it recorded\n`);
    print(statsText(readLedger(p, { newer: true }), metrics, { wl }));
  },

  // Read this session's transcript (and those of the sessions it replaced in this process) to
  // the end, with no hook budget: what the Stop asks for when a transcript was not read to its
  // end. --repin first pins the transcript the hooks name now wherever a pin can't be read.
  sweep({ flags, ctx, p, env, wl, print, mutate }) {
    const clear = flags.clear !== undefined ? Number(flags.clear) : null;
    if (clear !== null && !Number.isInteger(clear)) throw new WlError('--clear takes the byte the Stop names: wl sweep --clear <byte> --why "<what the line was>"');
    if (clear !== null && !(typeof flags.why === 'string' && flags.why.trim())) {
      throw new WlError(`clearing the line at byte ${clear} needs the reason, shown to the owner: --why "<what it was, and where you recorded it if it was the owner's>"`);
    }
    const r = mutate((L) => {
      const sessions = [ctx.session, ...(ctx.pid ? predecessorsOf(L, ctx.session).filter((sid) => L.sessions[sid]?.pid === ctx.pid) : [])];
      if (clear !== null) {
        // a line wl could not read is let go only with a reason, and the owner is shown it
        let done = null;
        for (const sid of sessions) {
          const reader = readerFor(L, sid);
          const u = (reader ? L.sweep[reader.key]?.unreadable : null)?.find((x) => x.offset === clear && !x.cleared && !x.resolved);
          if (!u) continue;
          u.cleared = { at: iso(ctx.now), by: ctx.session, why: mask(flags.why) };
          (L.sessions[sid].cleared_lines ??= []).push({ at: iso(ctx.now), offset: clear, file: reader.file, excerpt: u.excerpt, why: mask(flags.why), by: ctx.session });
          glog(L, ctx, `cleared the unreadable transcript line at byte ${clear} of ${reader.file}: ${clip(flags.why, 80)}`);
          done = sid;
          break;
        }
        if (!done) throw new WlError(`no transcript line wl could not read is open at byte ${clear} (wl status lists them)`);
      }
      const repinned = [];
      if (flags.repin) for (const sid of sessions) { const x = repinTranscript(L, ctx, sid, env, p.dir); if (x) repinned.push(x); }
      const read = sessions.map((sid) => ({ session: sid, sw: reconcileSession(L, ctx, { session: sid }) }));
      return { repinned, read, adopted: adoptLateAsks(L, ctx) };
    });
    for (const x of r.repinned) print(`${short(x.session)}: re-pinned its transcript to ${x.to}${x.from ? ` (was ${x.from})` : ''}; the owner sees this at the next stop and in ${wl} status.`);
    let unread = 0;
    for (const { session, sw } of r.read) {
      const who = session === ctx.session ? 'This session' : `Session ${short(session)} (replaced by this one)`;
      if (sw.unpinned || sw.missing) {
        unread++;
        print(`${who}: its transcript can't be read (${sw.unpinned ? sw.problem : 'the file does not exist'}).${flags.repin ? '' : ` Run ${wl} sweep --repin to pin the transcript the hooks name now.`}`);
        continue;
      }
      if (sw.pending) unread++;
      const got = sw.captured.length ? `captured ${sw.captured.map((a) => `${a.id} (${a.source}, ${a.status})`).join(', ')}` : 'nothing new';
      print(`${who}: transcript read ${sw.pending ? `in part, ${sw.left} bytes left: run ${wl} sweep again` : 'to its end'}; ${got}.`);
    }
    if (r.adopted.length) print(`Moved here from the session this one replaced: ${r.adopted.join(', ')}; sort ${r.adopted.length === 1 ? 'it' : 'them'} before you stop.`);
    return unread ? 1 : 0;
  },

  feedback({ pos, ctx, print, mutate }) {
    const kind = need(pos[0], 'wl feedback false-block "<why>"');
    if (kind !== 'false-block') throw new WlError('feedback kinds: false-block');
    const why = need(pos[1], 'say why: wl feedback false-block "<why>"');
    mutate((L) => {
      L.feedback.push({ at: iso(ctx.now), session: ctx.session, kind, why: mask(why, 2000) });
      glog(L, ctx, `feedback ${kind}: ${clip(why, 80)}`);
    });
    print('Recorded the false-block report. It shows in wl stats.');
  },

  // (a fix recorded: the reminder to add an eval case for the escape, WP-5/R8)
  // a miss the owner caught (WP-2/R6): open in wl stats until its fix is recorded. A fix is the
  // requirement tied to it (wl req … --check … --escape E-n) whose check was red before it and is
  // verified on the current code: WP-5/R12. Nothing else closes one, the owner's words included (WP-13/R12)
  escape({ pos, flags, ctx, p, cwd, wl, print, mutate }) {
    const what = need(pos[0], 'wl escape needs what the owner found: wl escape "<what the owner found>"');
    // the code as it is, read once, outside the ledger's lock: a proof is a pass on this tree
    const current = isProofRef(flags.fix) ? gitTree(cwd, { exclude: [p.dir] }) : null;
    const prove = (L, ref, id, since) => escapeProof(L, ref, current ?? gitTree(cwd, { exclude: [p.dir] }), id, since);
    const r = mutate((L) => recordEscape(L, ctx, { what, fix: flags.fix, owner: flags.owner, prove }));
    const e = r.escape;
    // one an older wl closed on the owner's words is still unproven, and said so
    const how = e.proven
      ? `proven by ${e.proof.req}: red → green (its check failed when it was declared, ${e.proof.red.why}, and passes on the current code, tree ${String(e.proof.green.tree).slice(0, 12)})`
      : `unproven (${e.owner_ref ? `on the owner's words, ${e.owner_ref}` : 'recorded before wl asked for proof'}): "${clip(e.fix, 80)}"`;
    if (r.noop) print(`${e.id} ${flags.fix !== undefined ? 'already has that fix' : 'is already recorded'} (no change).`);
    else if (!r.created) print(`${e.id} fixed, ${how}. It is no longer open.${evalCase(e)}`);
    else if (e.fix) print(`${e.id} recorded with its fix, ${how}: "${clip(e.what, 80)}".${evalCase(e)}`);
    else print(`${e.id} recorded, open: "${clip(e.what, 80)}". It counts as open in ${wl} stats until its fix is shown failing on it: declare the check that fails on it, tied to it (${wl} req WP-n "<what must hold>" --check "<command>" --escape ${e.id}), fix and verify it, then ${wl} escape ${e.id} --fix WP-n/Rn`);
  },
};

export { COMMANDS, evidenceLabel };
