// wl audit: verify the hash chain end to end and explain every break: when it happened,
// what the ledger looked like before and after, and how to acknowledge it once the owner
// has seen it. It also lists the transcript signals: hook calls the session transcripts show
// the agent made itself.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readChain, entryHash, checkChain, readLatest, revPath } from './store.js';
import { clip } from './model.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** The kept revisions' numbers: {revs}, or {revs: [], unlisted: why} when backups/ is there and can't be listed (WP-15/R10: never "none kept"). */
function revFiles(p) {
  try {
    return { revs: fs.readdirSync(p.backups).map((n) => /^ledger\.(\d+)\.json$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b) };
  } catch (e) {
    return e.code === 'ENOENT' ? { revs: [] } : { revs: [], unlisted: e.code ?? e.message };
  }
}

/** The full check. Returns {ok, problems: [..], breaks: [..], entries, text}. */
export function audit(p, { signals = [] } = {}) {
  const snap = readLatest(p, { newer: true });
  const L = snap.L;
  const { entries, bad } = readChain(p);
  const problems = [];
  if (bad.length) problems.push(`chain lines that cannot be read: ${bad.join(', ')} (the chain file was cut or edited)`);
  let links = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (entryHash(e) !== e.h) problems.push(`chain entry #${e.n} does not match its own hash (edited outside wl)`);
    if (i > 0 && e.prev !== entries[i - 1].h) problems.push(`chain entry #${e.n} does not follow #${entries[i - 1].n} (entries were removed, reordered or inserted)`);
    else links++;
  }
  const live = checkChain(p, snap).breaks.filter((b) => b.kind !== 'start');
  for (const b of live) problems.push(`now: ${b.detail}${b.changes?.length ? `. Changed: ${b.changes.join('; ')}` : ''}`);
  // every kept revision must match the commit that wrote it
  const sealed = new Map(entries.filter((e) => e.op !== 'detect').map((e) => [e.rev, e.state]));
  const mismatched = [];
  const unread = [];
  const kept = revFiles(p);
  if (kept.unlisted) problems.push(`the kept revisions in ${p.backups} can't be listed (${kept.unlisted}), so none of them was checked against its commit`);
  for (const rev of kept.revs) {
    const state = sealed.get(rev);
    if (state === undefined) continue; // older than the chain, or rotated out
    let raw;
    try { raw = fs.readFileSync(revPath(p, rev)); } catch (e) {
      if (e.code !== 'ENOENT') unread.push(`rev ${rev} (${e.code ?? e.message})`); // pruned since the listing: nothing to check
      continue;
    }
    if (sha256(raw) !== state) mismatched.push(rev);
  }
  if (unread.length) problems.push(`kept revisions that can't be read, so not checked against their commits: ${unread.join(', ')}`);
  if (mismatched.length) problems.push(`kept revisions that differ from their commits: ${mismatched.map((r) => `rev ${r}`).join(', ')} (edited outside wl)`);
  const recorded = (L.audit?.breaks ?? []).filter((b) => b.kind !== 'start');
  const acked = L.audit?.acked ?? 0;
  const open = recorded.filter((b) => !(acked >= b.n));
  const lines = [];
  lines.push(`Ledger: ${p.file} (rev ${L.rev})`);
  lines.push(`Hash chain: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} in ${path.basename(p.chain)}${fs.existsSync(p.chainOld) ? ` and ${path.basename(p.chainOld)}` : ''}; ${problems.length || open.length ? 'BROKEN' : 'intact'}`);
  if (problems.length) {
    lines.push('', 'Problems found now:');
    for (const x of problems) lines.push(`  - ${x}`);
  }
  if (recorded.length) {
    lines.push('', 'Recorded breaks (newest first):');
    for (const b of [...recorded].reverse()) {
      const e = entries.find((x) => x.n === b.n);
      const kind = b.kind === 'unlogged' ? 'interrupted write, or a direct edit made to look like one' : 'external edit';
      lines.push(`  #${b.n} found ${b.at} by ${String(e?.actor ?? '?').slice(0, 8)} (${kind}${acked >= b.n ? ', acknowledged' : ''}): ${clip(b.detail, 240)}`);
      if (b.changes?.length) lines.push(`      what the edit changed: ${b.changes.join('; ')}`);
      if (e?.copy) lines.push(`      the edited file as found: ${path.join(p.dir, e.copy)}`);
    }
  }
  // the hook calls the agent made itself, as the sessions' transcripts show them (the sweep
  // records them in sessions[].manual_hooks): a signal, not proof; what they piped in is not the owner's
  const manual = Object.entries(L.sessions ?? {}).flatMap(([session, s]) => (s?.manual_hooks ?? []).map((m) => ({
    at: m.at, session, event: m.event, tool_use: m.tool_use ?? null, what: `ran wl hook ${m.event} itself (${m.command})`,
  })));
  const all = [...signals, ...manual].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (all.length) {
    lines.push('', 'Transcript signals (what the session transcripts show the agent did; not proof either way):');
    for (const s of all.slice(-10)) lines.push(`  - ${s.at} session ${String(s.session).slice(0, 8)}: ${clip(s.what, 160)}`);
    if (manual.length) lines.push('    A hook run by hand is not the owner: what it piped in is not their words.');
  }
  if (open.length) lines.push('', `After checking the breaks with the owner: wl audit --ack --owner "<their words, said after the break>"`);
  else if (!problems.length) lines.push('', all.length ? 'Nothing was changed outside wl, but see the transcript signals above.' : 'Nothing was changed outside wl.');
  return { ok: !problems.length && !open.length, problems, breaks: recorded, open, entries: entries.length, links, signals: all, text: lines.join('\n') };
}
