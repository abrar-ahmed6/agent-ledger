// The Stop gate, walked: every sequence of the events below, up to depth 6, over one package with
// two requirements (R2 depends on R1) and one owner ask (WP-10/R4, a trial), and a second package
// that the second session holds from the start, whose one requirement depends on the first
// package's R1 (WP-13/R5: a dependency across packages and sessions; that requirement gets no
// events of its own, so it is open whenever nothing live holds R1).
//
// The events: the owner writes (in either session); start, done and verify (R1, R2); wait on the owner, wait on a
// background job and block (R1, which R2 depends on; R2 too with WL_WALK_WIDE=1); the job ends;
// 31 minutes pass; the code is edited; hand-off; claim (by the other session); Stop and Stop
// continued, for each of the two sessions. They drive the real functions (lib/model.js, lib/gate.js,
// lib/evidence.js): nothing here decides what the gate decides. "verify" records a real passing run
// of the declared check (wl verify --run, made once per checkout) through recordVerified.
//
// After every Stop the walk asserts:
//   1. an allow means no mandatory item is open without a live exemption;
//   2. with everything verified, the Stop allows exactly what wl close accepts (the real
//      closePackage, on a real checkout; it is not pure, so it runs once per distinct package);
//   3. a yield comes only after three blocks of an unchanged state (in this stop chain, or
//      reported earlier this turn);
//   4. every Stop chain ends: no state is blocked a fourth time in one chain;
//   5. no wait exempts past 30 minutes, past its job, or (a wait on the owner) past their next
//      message in any session that has held the package since the wait began (the waiting session
//      or a claimer: WP-10/R16), itself or through a dependent; and a message in a session that
//      has not held that package ends it for nobody, a dependent in that session's own package
//      included (WP-13/R5);
//   6. (the converse of 1) a block holds only what is really open. A blocked requirement is
//      exempt until the owner's next message in a session that has held the package since the
//      block, as a wait on the owner, with no 30-minute limit.
// Rules 1, 5 and 6 are judged by a small oracle below, written from the gate's documented rules
// (skills/work-ledger/reference/gate.md), not by collectItems.
//
// Pruning. Sequences that reach an equal state are walked once (breadth first, so the first visit
// has the most depth left); the count of sequences they stand for is reported. Two states are
// equal when these agree:
//   - the asks, packages, gate records, sessions and approvals of the ledger, except what no
//     decision of the gate, of close or of an event's function reads: the ledger's log (emptied
//     after every event), gate.last_stop (read only with a transcript mark, which the walk never
//     passes), gate.note_hash and the stamps that only messages read (created, since, contract_at,
//     started_at, done_at, verified_at, verified_since, sorted_at, when an ask or a proof was
//     recorded), the hand-off's record and the owner's generation (written, not read here), the
//     reason of a block that is over, and all but the newest evidence record of a requirement
//     (every record here satisfies the one contract, so close and the gate read the newest);
//   - a package's log, reduced to what the gate reads of it (WP-10/R16): which sessions wrote to
//     it since each wait on the owner began;
//   - every other timestamp (a wait's start, the last owner message, the gate's turn), reduced to
//     what the gate compares it with: older than 30 minutes or not, and before, at or after each
//     session's last owner message. Events are 10 s apart and only the clock event crosses 30
//     minutes, so no later event tells two such timestamps apart;
//   - the job (running or ended), the checkout (as verified, or edited), and the walk's own count
//     of the stop chain and note of which sessions have held the package since each wait on the
//     owner began.
// A continued Stop is walked only after a block (the host sets stop_hook_active only then), and a
// session stops only once it has held the package.
//
// Beyond depth 6: rules 3 and 4 need chains longer than six events (seven Stops with work between
// them), so the last test continues from the states of depth 0 and 1 with a fresh Stop and then a
// cycle of one, two or three agent events, a continued Stop after each, under the same six rules.
//
// Not reached: a package with no requirements or none mandatory (the fixture has two), and a
// transcript hold (the walk passes no `unread`).
//
// WL_WALK_DEPTH changes the depth (default 6); WL_WALK_WIDE=1 adds the wait and block events on R2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { gitRepo, git } from './helpers.js';
import { emptyLedger, resolveLedgerDir, ledgerPaths, update, readLedger } from '../lib/store.js';
import {
  addAsk, newPackage, addReq, transition, recordVerified, waitReq, blockReq, claimPkg, handoffPkg, iso, REQ_FINAL,
} from '../lib/model.js';
import { verifyRun, closePackage, evidenceProblem, gitTree } from '../lib/evidence.js';
import { stopGate, notePrompt, WAIT_MS, SAME_STATE_BLOCKS } from '../lib/gate.js';
import { WlError } from '../lib/errors.js';

const DEPTH = Number(process.env.WL_WALK_DEPTH) || 6;
const S1 = 'sess-1111-aaaa';
const S2 = 'sess-2222-bbbb';
const SESSIONS = [S1, S2];
const PID = { [S1]: 101, [S2]: 202 };
const NAME = { [S1]: 'first session', [S2]: 'second session' };
const T0 = Date.parse('2026-11-28T01:00:00Z');
const STEP = 10 * 1000;
const JOB = 'b-42';
const CHECK = 'test -f README.md';
const REQS = ['R1', 'R2'];
// the requirements that get the wait and block events: R1, which R2 depends on (both with WL_WALK_WIDE=1)
const HELD = process.env.WL_WALK_WIDE ? REQS : ['R1'];

// ---------- the world: a real checkout, a real ledger beside it, real proofs ----------

function fixture() {
  const L = emptyLedger();
  for (const s of SESSIONS) L.sessions[s] = { pid: PID[s] };
  const c = { session: S1, pid: PID[S1], now: T0 };
  notePrompt(L, c);
  addAsk(L, c, { text: 'Build the importer: parse the rows, then load them.', source: 'prompt' });
  newPackage(L, c, { title: 'Importer', from: ['A-1'] });
  addReq(L, c, 'WP-1', { text: 'parse the rows', check: CHECK });
  addReq(L, c, 'WP-1', { text: 'load the rows', check: CHECK, blockedBy: ['R1'] });
  // the second session's own package: its requirement waits for the first package's R1
  const c2 = { session: S2, pid: PID[S2], now: T0 };
  notePrompt(L, c2);
  newPackage(L, c2, { title: 'Loader notes' });
  addReq(L, c2, 'WP-2', { text: 'describe how the parsed rows load', blockedBy: ['WP-1/R1'] });
  return L;
}

const OWN = new Set(['version', 'rev', 'chain', 'audit']); // the store's own fields: never seeded

/** The real runs' records are frozen and shared between states (clone leaves them be); a state's key names them. */
const RUNS = new Map();
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}
function clone(o) {
  if (!o || typeof o !== 'object' || Object.isFrozen(o)) return o;
  if (Array.isArray(o)) return o.map(clone);
  const c = {};
  for (const k of Object.keys(o)) c[k] = clone(o[k]);
  return c;
}

let W = null;
/**
 * Two git checkouts of one project (A as first committed, B with an edit), one real ledger, the tree
 * of each checkout as close reads it, and a real passing run of each requirement's check on each.
 */
function world() {
  if (W) return W;
  const repos = { A: gitRepo('wl-walk-a-'), B: gitRepo('wl-walk-b-') };
  fs.appendFileSync(path.join(repos.B, 'README.md'), 'edited after the check\n');
  git(repos.B, 'commit', '-q', '-am', 'the edit');
  const p = ledgerPaths(resolveLedgerDir(repos.A, {}));
  const seed = (L) => update(p, (D) => { for (const k of Object.keys(L)) if (!OWN.has(k)) D[k] = structuredClone(L[k]); });
  const base = fixture();
  const trees = {};
  const proofs = {};
  for (const t of ['A', 'B']) {
    seed(base);
    trees[t] = gitTree(repos[t], { exclude: [p.dir] });
    assert.ok(trees[t].tree, `the tree of checkout ${t} is known`);
    for (const r of REQS) {
      const v = verifyRun(p, { session: S1, pid: PID[S1], now: Date.now() }, `WP-1/${r}`, undefined, { cwd: repos[t] });
      assert.equal(v.verified, true, `${r}'s check passes on checkout ${t}: ${v.why}`);
    }
    const D = readLedger(p);
    proofs[t] = Object.fromEntries(REQS.map((r) => [r, deepFreeze(D.packages[0].requirements.find((q) => q.id === r).evidence.at(-1))]));
    for (const r of REQS) RUNS.set(proofs[t][r].run, `run of ${r}'s check on checkout ${t}`);
  }
  assert.notEqual(trees.A.tree, trees.B.tree);
  const closes = new Map();
  /** Whether wl close accepts the package as it stands in `st`: the real closePackage, once per distinct package and checkout. */
  const closeAccepts = (st) => {
    const k = `${st.env.tree}${canon(st.L.packages, st)}`;
    if (!closes.has(k)) {
      seed(st.L);
      const s = st.L.packages[0].owner.session;
      const r = closePackage(p, { session: s, pid: PID[s], now: Date.now() }, 'WP-1', { cwd: repos[st.env.tree] });
      closes.set(k, { closed: r.closed, problems: r.problems });
    }
    return closes.get(k);
  };
  W = { base, trees, proofs, closeAccepts, closes };
  return W;
}

// ---------- states ----------

const tracker = () => ({ chain: {}, yielded: [], last: null, prompt: null, here: false });

function initial() {
  const w = world();
  // tr.held: for each requirement waiting on the owner or blocked, the sessions that have held the package since its wait began
  const st = { L: clone(w.base), env: { now: T0 + STEP, job: 'running', tree: 'A' }, tr: { [S1]: tracker(), [S2]: tracker(), held: {} }, path: [] };
  for (const s of SESSIONS) Object.assign(st.tr[s], { prompt: iso(T0), here: true }); // each holds a package from the start
  return st;
}

const DROP = new Set([
  'last_stop', 'note_hash',
  'created', 'since', 'contract_at', 'started_at', 'done_at', 'verified_at', 'verified_since', 'sorted_at', 'handoff', 'gen', 'from',
]);
const MS = new Map();
const msOf = (t) => {
  let v = MS.get(t);
  if (v === undefined) MS.set(t, v = Date.parse(t));
  return v;
};
const isStamp = (v) => v.length === 24 && v.charCodeAt(4) === 45 && v.charCodeAt(10) === 84 && v.charCodeAt(23) === 90; // 2026-11-28T01:00:00.000Z

/** `value` as text, without what no decision reads, every timestamp reduced to what the gate compares it with (see the header). */
function canon(value, st) {
  const now = st.env.now;
  const lp = SESSIONS.map((s) => (st.tr[s].prompt ? msOf(st.tr[s].prompt) : null));
  const stamp = (t) => {
    const ms = msOf(t);
    let out = now - ms >= WAIT_MS ? 'to' : 'ty';
    for (const x of lp) out += x === null ? '-' : ms < x ? '<' : ms === x ? '=' : '>';
    return out;
  };
  const ser = (v, k) => {
    if (v === null || v === undefined) return 'n';
    if (typeof v === 'string') return isStamp(v) ? stamp(v) : v.includes('"') ? JSON.stringify(v) : `"${v}"`;
    if (typeof v !== 'object') return String(v);
    if (Array.isArray(v)) {
      if (k === 'evidence') return `[${v.length ? ser(v.at(-1)) : ''}]`; // the newest record only
      const parts = v.map((x) => ser(x));
      return `[${(k === 'yielded' ? parts.sort() : parts).join(',')}]`;
    }
    if (k === 'run' && RUNS.has(v)) return RUNS.get(v);
    const keys = k === 'seen' || k === 'chain' ? Object.keys(v).sort() : Object.keys(v);
    let out = '{';
    for (const key of keys) {
      if (DROP.has(key) || v[key] === undefined) continue;
      if (key === 'at' && !('on' in v) && !('needs' in v)) continue; // when an ask or a proof was recorded; a wait's and a block's `at` stay
      if (key === 'reason' && v.state !== 'blocked') continue; // a past block's reason
      if (key === 'log') { // a package's: who wrote to it since each wait on the owner began
        const waits = [...v.requirements.map((r) => r.wait), ...v.requirements.map((r) => (r.state === 'blocked' ? r.block : null)), v.review_wait].filter((x) => x?.at && x.on !== 'background').map((x) => msOf(x.at));
        out += `log:[${[...new Set(waits.length ? v.log.map((e) => `${e.by}${waits.map((a) => (msOf(e.at) >= a ? '+' : '-')).join('')}`) : [])].sort().join(',')}],`;
        continue;
      }
      out += `${key}:${ser(v[key], key)},`;
    }
    return `${out}}`;
  };
  return ser(value);
}

/** A state's key: its canonical text, hashed (kept short: the walk holds every key). */
const keyOf = (st) => crypto.createHash('sha1').update(canon({ a: st.L.asks, p: st.L.packages, g: st.L.gate, s: st.L.sessions, ap: st.L.approvals ?? [], job: st.env.job, tree: st.env.tree, tr: st.tr }, st)).digest('base64');

// ---------- the oracle: what is open, from the gate's documented rules ----------

function waitLive(req, st) {
  const wait = req.wait;
  if (!wait?.at) return false;
  const at = Date.parse(wait.at);
  if (st.env.now - at >= WAIT_MS) return false; // every wait ends after 30 minutes
  if (wait.on === 'background') return st.env.job === 'running'; // and with its job; the owner writing doesn't end it
  // a wait on the owner ends at their next message in any session that has held the package since it
  // began, and in no other: whichever session stops, and whether the wait is asked about for itself or
  // for a requirement that depends on it (tr.held is by requirement id: only WP-1's requirements wait)
  return !(st.tr.held[req.id] ?? []).some((s) => st.tr[s].prompt && at <= Date.parse(st.tr[s].prompt));
}

/** A block holds until the owner's next message in a session that has held the package since, with no time limit; one with no time (an older ledger's) always holds. */
function blockLive(req, st) {
  const at = Date.parse(req.block?.at);
  if (!Number.isFinite(at)) return true;
  return !(st.tr.held[req.id] ?? []).some((s) => st.tr[s].prompt && at <= Date.parse(st.tr[s].prompt));
}

/** The requirement `dep` names, from `pkg`: R1 in the same package, or WP-n/Rn in any session's. */
function depOf(st, pkg, dep) {
  const [a, b] = dep.includes('/') ? dep.split('/') : [pkg.id, dep];
  const p = st.L.packages.find((x) => x.id === a);
  const r = p?.requirements.find((q) => q.id === b);
  return r ? { p, r, ref: `${a}/${b}` } : null;
}

function heldBy(pkg, req, st, seen = new Set()) {
  for (const dep of req.blocked_by ?? []) {
    const t = depOf(st, pkg, dep);
    if (!t || seen.has(t.ref)) continue;
    seen.add(t.ref);
    if (t.r.state === 'blocked' && blockLive(t.r, st)) return t.ref;
    if (t.r.state === 'waiting' && waitLive(t.r, st)) return t.ref;
    if (!REQ_FINAL.includes(t.r.state)) {
      const deeper = heldBy(t.p, t.r, st, seen);
      if (deeper) return deeper;
    }
  }
  return null;
}

/** 'final', 'exempt' or 'open' for one mandatory requirement of a package the session owns. */
function standing(pkg, req, st) {
  if (req.state === 'verified') return evidenceProblem(req, world().trees[st.env.tree]) ? 'open' : 'final';
  if (REQ_FINAL.includes(req.state)) return 'final';
  if (req.state === 'blocked') return blockLive(req, st) ? 'exempt' : 'open';
  if (req.state === 'waiting') return waitLive(req, st) ? 'exempt' : 'open';
  return heldBy(pkg, req, st) ? 'exempt' : 'open';
}

// ---------- the Stop, and the rules ----------

const sigOf = (open) => open.map((i) => `${i.ref}:${i.state}${i.expired ? ':x' : ''}${i.stale ? ':s' : ''}`).sort().join('|');

function stopAndCheck(st, session, active, out) {
  const w = world();
  const tasks = [{ id: JOB, type: 'shell', status: st.env.job === 'running' ? 'running' : 'completed', description: 'npm test' }];
  const d = stopGate(st.L, { session, pid: PID[session], now: st.env.now }, {
    stopHookActive: active, backgroundTasks: tasks, evidenceProblem: (r) => evidenceProblem(r, w.trees[st.env.tree]),
  });
  out.stops += 1;
  out.actions[d.action] = (out.actions[d.action] ?? 0) + 1;
  const fail = (rule, detail) => out.violations.push({ rule, source: out.source, path: st.path.join(' > '), detail });
  const mine = st.L.packages.filter((pk) => pk.owner.session === session && ['active', 'handoff'].includes(pk.state));
  const stand = new Map();
  for (const pk of mine) for (const r of pk.requirements) if (r.mandatory) stand.set(`${pk.id}/${r.id}`, { pk, r, is: standing(pk, r, st) });
  const really = [...stand].filter(([, x]) => x.is === 'open').map(([ref]) => ref).sort();
  const said = d.open.map((i) => i.ref).sort();
  const describe = () => [...stand].map(([ref, x]) => `${ref} ${x.r.state}${x.r.wait ? ` (wait on ${x.r.wait.on})` : ''}: ${x.is}`).join('; ');

  if (d.action === 'allow') {
    // 1: nothing mandatory is open without a live exemption
    if (really.length) fail(1, `allowed with ${really.join(', ')} open and not exempt [${describe()}]`);
  } else if (d.open.some((i) => i.kind !== 'req') || said.join() !== really.join()) {
    // 6: a block or a yield names exactly what is open
    fail(6, `${d.action} on ${said.join(', ') || 'nothing'}, but what is open is ${really.join(', ') || 'nothing'} [${describe()}]`);
  }
  // 2: with everything in WP-1 verified, the Stop and close agree about it (the session that holds
  // WP-1 may hold WP-2 as well, whose requirement is never verified: the Stop holds that one, and
  // nothing of WP-1, exactly when close accepts WP-1)
  const first = mine.find((pk) => pk.id === 'WP-1');
  if (first && first.requirements.every((r) => !r.mandatory || r.state === 'verified')) {
    const c = w.closeAccepts(st);
    const holds = d.open.filter((i) => i.ref === 'WP-1' || i.ref.startsWith('WP-1/')).map((i) => i.ref);
    if (!holds.length && !c.closed) fail(2, `the Stop holds nothing of WP-1 with everything in it verified, but close refuses: ${c.problems.join('; ')}`);
    if (holds.length && c.closed) fail(2, `${d.action} on ${holds.join(', ')}, but close accepts`);
  }
  // 5: every exemption is live
  for (const i of d.exempt) {
    if (i.kind !== 'req') continue;
    const x = stand.get(i.ref);
    if (!x) fail(5, `${i.ref} is exempt but is not this session's`);
    else if (x.is !== 'exempt') fail(5, `${i.ref} is exempt (${i.why}) but ${x.r.state === 'waiting' ? 'its wait has ended' : 'nothing live holds it'} [${describe()}]`);
  }
  // 3 and 4: the walk's own count of the stop chain
  const t = st.tr[session];
  const sig = sigOf(d.open);
  if (!active) t.chain = {};
  if (d.action === 'block') {
    t.chain[sig] = (t.chain[sig] ?? 0) + 1;
    if (t.chain[sig] > SAME_STATE_BLOCKS) fail(4, `the state ${sig} was blocked ${t.chain[sig]} times in one stop chain: the chain need not end`);
  } else if (d.action === 'yield') {
    if (!t.yielded.includes(sig) && (t.chain[sig] ?? 0) < SAME_STATE_BLOCKS) fail(3, `yielded on ${sig} after ${t.chain[sig] ?? 0} blocks of it in this chain (${Object.values(t.chain).reduce((a, b) => a + b, 0)} blocks in all)`);
    if (!t.yielded.includes(sig)) t.yielded.push(sig);
  }
  t.last = d.action;
  return d;
}

// ---------- the events ----------

const ownerOf = (st) => st.L.packages[0].owner.session;
const cx = (st, s) => ({ session: s, pid: PID[s], now: st.env.now });
const perReq = (name, fn, reqs = REQS) => reqs.map((r) => ({ name: `${name} ${r}`, agent: true, run: (st) => { fn(st, cx(st, ownerOf(st)), `WP-1/${r}`, r); } }));
const stops = (s) => [
  { name: `Stop, ${NAME[s]}`, stop: true, run: (st, out) => { if (!st.tr[s].here) return false; stopAndCheck(st, s, false, out); } },
  { name: `Stop continued, ${NAME[s]}`, stop: true, run: (st, out) => { if (st.tr[s].last !== 'block') return false; stopAndCheck(st, s, true, out); } },
];

const EVENTS = [
  // the owner writes, in one session or the other (whichever holds the package)
  ...SESSIONS.map((s) => ({ name: `owner prompt, ${NAME[s]}`, run: (st) => { notePrompt(st.L, cx(st, s)); Object.assign(st.tr[s], { chain: {}, yielded: [], prompt: iso(st.env.now) }); } })),
  ...perReq('start', (st, c, ref) => transition(st.L, c, ref, 'start')),
  ...perReq('done', (st, c, ref) => transition(st.L, c, ref, 'done')),
  // the declared check passes on the checkout as it is: a real run's record, recorded as wl verify --run records it
  ...perReq('verify', (st, c, ref, r) => recordVerified(st.L, c, ref, { ...world().proofs[st.env.tree][r], by: c.session, at: iso(c.now) }, { satisfies: true })),
  ...perReq('wait on the owner', (st, c, ref, r) => { waitReq(st.L, c, ref, { question: 'Blue or green?' }); st.tr.held[r] = [c.session]; }, HELD),
  ...perReq('wait on the job', (st, c, ref) => waitReq(st.L, c, ref, { on: 'background', job: JOB }), HELD),
  // blocking again must say what was tried since (lib/model.js blockReq): the walk alternates between two attempts
  ...perReq('block', (st, c, ref, r) => {
    const last = st.L.packages[0].requirements.find((q) => q.id === r)?.block?.tried;
    blockReq(st.L, c, ref, 'needs the signing key', { needs: 'the owner to add the key', tried: last === 'the keychain' ? 'the CI secret' : 'the keychain' });
    st.tr.held[r] = [c.session];
  }, HELD),
  { name: 'the job ends', run: (st) => { if (st.env.job !== 'running') return false; st.env.job = 'ended'; } },
  { name: '31 minutes pass', dt: 31 * 60 * 1000, run: () => {} },
  { name: 'the code is edited', run: (st) => { if (st.env.tree !== 'A') return false; st.env.tree = 'B'; } },
  { name: 'hand-off', run: (st) => { handoffPkg(st.L, cx(st, ownerOf(st)), 'WP-1', { next: 'finish the importer' }); } },
  // the other session claims (its owner's process is alive: only a hand-off lets it)
  { name: 'claim', run: (st) => { const s = ownerOf(st) === S1 ? S2 : S1; const r = claimPkg(st.L, cx(st, s), 'WP-1', { isAlive: () => true }); if (r.noop) return false; st.tr[s].here = true; for (const h of Object.values(st.tr.held)) if (!h.includes(s)) h.push(s); } },
  ...stops(S1),
  ...stops(S2),
];
const AGENT = EVENTS.filter((e) => e.agent);

/** The state after `ev`, or null when the event can't happen there (the real function refuses it). */
function step(st, ev, out) {
  const n = { L: clone(st.L), env: { ...st.env }, tr: clone(st.tr), path: [...st.path, ev.name] };
  n.env.now += ev.dt ?? STEP;
  try {
    if (ev.run(n, out) === false) return null;
  } catch (e) {
    if (e instanceof WlError) return null;
    throw e;
  }
  // the ledger's log is written, never read by a decision: emptied, so that a state stays small
  n.L.log.length = 0;
  if (n.L.yields_unshown) n.L.yields_unshown.length = 0;
  // the walk's note of a wait's holders lasts as long as the wait on the owner does
  for (const r of n.L.packages[0].requirements) if (!(r.state === 'waiting' && r.wait?.on === 'owner') && r.state !== 'blocked') delete n.tr.held[r.id];
  return n;
}

// ---------- the walk ----------

const newOut = (source) => ({ source, stops: 0, actions: {}, violations: [] });

/** The processor time this process has used since `from`, in ms: what the walk costs, however busy the machine is. */
const cpuSince = (from) => { const { user, system } = process.cpuUsage(from); return Math.round((user + system) / 1000); };

let WALK = null;
function walk() {
  if (WALK) return WALK;
  const from = process.cpuUsage();
  const out = newOut('walk');
  const root = initial();
  root.id = 0;
  const ids = new Map([[keyOf(root), 0]]);
  const succ = [];
  const levels = [[root]];
  let transitions = 0;
  let last = 0; // states first met at the last depth: counted, not kept (nothing is walked from them)
  for (let d = 0; d < DEPTH; d++) {
    const next = [];
    for (const st of levels[d]) {
      const to = [];
      for (const ev of EVENTS) {
        const n = step(st, ev, out);
        if (!n) continue;
        transitions += 1;
        const k = keyOf(n);
        let id = ids.get(k);
        if (id === undefined) {
          id = ids.size;
          ids.set(k, id);
          n.id = id;
          if (d + 1 < DEPTH) next.push(n);
          else last += 1;
        }
        to.push(id);
      }
      succ[st.id] = to;
    }
    levels.push(next);
  }
  // how many sequences the walked states stand for: paths of 1..DEPTH events through the state graph
  const memo = new Map();
  const paths = (id, rem) => {
    if (rem === 0) return 1;
    const k = id * 16 + rem;
    if (!memo.has(k)) memo.set(k, 1 + succ[id].reduce((a, s) => a + paths(s, rem - 1), 0));
    return memo.get(k);
  };
  WALK = { out, levels, sizes: levels.map((l, d) => (d === DEPTH ? last : l.length)), states: ids.size, transitions, sequences: paths(0, DEPTH) - 1, ms: cpuSince(from), closes: world().closes.size };
  return WALK;
}

const show = (vs) => vs.slice(0, 5).map((v) => `\n  [rule ${v.rule}] ${v.path}\n    ${v.detail}`).join('') + (vs.length > 5 ? `\n  ...and ${vs.length - 5} more` : '');
const none = (vs, what) => assert.equal(vs.length, 0, `${what}: ${vs.length} violation${vs.length === 1 ? '' : 's'}${show(vs)}`);
const ofRule = (n) => walk().out.violations.filter((v) => v.rule === n);

test(`gate walk: every sequence of ${EVENTS.length} events to depth ${DEPTH}, in under 60 s of processor time`, (t) => {
  const w = walk();
  t.diagnostic(`${w.sequences} sequences, as ${w.states} distinct states and ${w.transitions} transitions; ${w.out.stops} Stops checked (${Object.entries(w.out.actions).map(([a, n]) => `${n} ${a}`).join(', ')}); ${w.closes} real closes; ${w.ms} ms of processor time`);
  t.diagnostic(`new states by depth: ${w.sizes.join(', ')}`);
  assert.ok(w.out.stops > 1000, 'the walk reached Stops');
  for (const a of ['allow', 'block', 'yield']) assert.ok(w.out.actions[a] > 0, `the walk saw a ${a}`);
  assert.ok(w.closes > 0, 'the walk asked close');
  assert.ok(w.ms < 60000, `the walk took ${w.ms} ms of processor time`);
});

test('gate walk, rule 1: an allow means no mandatory item is open without a live exemption', () => none(ofRule(1), 'rule 1'));
test('gate walk, rule 2: with everything verified, the Stop allows exactly what wl close accepts', () => none(ofRule(2), 'rule 2'));
test('gate walk, rule 3: a yield comes only after three blocks of an unchanged state', () => none(ofRule(3), 'rule 3'));
test('gate walk, rule 4: every Stop chain ends (no state is blocked a fourth time in one chain)', () => none(ofRule(4), 'rule 4'));
test('gate walk, rule 5: no wait exempts past 30 minutes, its job or the owner\'s next message in a session that held the package', () => none(ofRule(5), 'rule 5'));
test('gate walk, rule 6: a block holds only what is really open', () => none(ofRule(6), 'rule 6'));

// Chains longer than the walk: from every state of depth 0 and 1, a fresh Stop, then a cycle of one,
// two or three agent events with a continued Stop after each, until the chain ends.
const CHAIN_STOPS = 13;
test('gate walk, long chains: a Stop chain with work between its Stops keeps rules 1 to 6, and ends', (t) => {
  const w = walk();
  const t0 = Date.now();
  const out = newOut('chain');
  const cycles = [];
  for (const a of AGENT) {
    cycles.push([a]);
    for (const b of AGENT) {
      cycles.push([a, b]);
      for (const c of AGENT) cycles.push([a, b, c]);
    }
  }
  const fresh = (s) => EVENTS.find((e) => e.name === `Stop, ${NAME[s]}`);
  const cont = (s) => EVENTS.find((e) => e.name === `Stop continued, ${NAME[s]}`);
  let chains = 0;
  for (const start of [...w.levels[0], ...w.levels[1]]) {
    const s = ownerOf(start);
    const first = step(start, fresh(s), out);
    if (!first || first.tr[s].last !== 'block') continue;
    for (const cycle of cycles) {
      let st = first;
      let ended = false;
      chains += 1;
      for (let i = 0; i < CHAIN_STOPS && !ended; i++) {
        const worked = step(st, cycle[i % cycle.length], out);
        if (!worked) break; // the real function refuses the event here: not a chain that can happen
        const stopped = step(worked, cont(ownerOf(worked)), out);
        if (!stopped) break; // the package changed hands
        st = stopped;
        ended = st.tr[ownerOf(st)].last !== 'block';
        if (!ended && i === CHAIN_STOPS - 1) out.violations.push({ rule: 4, source: 'chain', path: st.path.join(' > '), detail: `still blocking after ${CHAIN_STOPS + 1} Stops` });
      }
    }
  }
  t.diagnostic(`${chains} chains, ${out.stops} Stops checked (${Object.entries(out.actions).map(([a, n]) => `${n} ${a}`).join(', ')}); ${Date.now() - t0} ms`);
  assert.ok(out.actions.yield > 0, 'the chains reached a yield');
  none(out.violations, 'long chains');
});
