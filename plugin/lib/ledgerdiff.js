// What changed between two versions of the ledger, in a few words for the owner: used when
// the hash chain finds an edit made outside wl, so `wl audit` can say what the edit did.

const byId = (xs) => new Map((Array.isArray(xs) ? xs : []).filter((x) => x && x.id).map((x) => [x.id, x]));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Lines such as "A-3 status unsorted → ack" or "WP-1/R2 state open → verified". */
export function summarizeChange(a, b, max = 8) {
  const out = [];
  const A = byId(a?.asks);
  const B = byId(b?.asks);
  for (const [id, x] of B) {
    const y = A.get(id);
    if (!y) { out.push(`${id} added (${x.status})`); continue; }
    if (y.status !== x.status) out.push(`${id} status ${y.status} → ${x.status}`);
    if (y.text !== x.text) out.push(`${id} text changed`);
    if (y.session !== x.session) out.push(`${id} moved to another session`);
    if (!same(y.into, x.into)) out.push(`${id} sorted into ${(x.into ?? []).join(', ') || 'nothing'}`);
    if (!same(y.confirmed, x.confirmed)) out.push(`${id} confirmation changed`);
    if (y.capture !== x.capture || y.source !== x.source) out.push(`${id} provenance changed`);
  }
  for (const id of A.keys()) if (!B.has(id)) out.push(`${id} removed`);
  const P = byId(a?.packages);
  const Q = byId(b?.packages);
  for (const [id, x] of Q) {
    const y = P.get(id);
    if (!y) { out.push(`${id} added (${x.state})`); continue; }
    if (y.state !== x.state) out.push(`${id} state ${y.state} → ${x.state}`);
    if (!same(y.owner, x.owner)) out.push(`${id} owner changed`);
    const R = byId(y.requirements);
    const S = byId(x.requirements);
    for (const [rid, r] of S) {
      const q = R.get(rid);
      if (!q) { out.push(`${id}/${rid} added (${r.state})`); continue; }
      if (q.state !== r.state) out.push(`${id}/${rid} state ${q.state} → ${r.state}`);
      if (q.mandatory !== r.mandatory) out.push(`${id}/${rid} is ${r.mandatory ? 'mandatory' : 'optional'} now`);
      if (q.check !== r.check || q.accept !== r.accept || q.contract_v !== r.contract_v) out.push(`${id}/${rid} contract changed`);
      const qe = q.evidence?.length ?? 0;
      const re = r.evidence?.length ?? 0;
      if (qe !== re) out.push(`${id}/${rid} evidence ${qe} → ${re}`);
      else if (!same(q.evidence, r.evidence)) out.push(`${id}/${rid} evidence edited`);
      if (q.owner_quote !== r.owner_quote) out.push(`${id}/${rid} owner quote changed`);
    }
    for (const rid of R.keys()) if (!S.has(rid)) out.push(`${id}/${rid} removed`);
  }
  for (const id of P.keys()) if (!Q.has(id)) out.push(`${id} removed`);
  for (const k of ['sessions', 'gate', 'sweep', 'audit', 'counters', 'seq', 'feedback', 'signals', 'project', 'version']) {
    if (!same(a?.[k], b?.[k])) out.push(`${k} changed`);
  }
  if (a?.rev !== b?.rev) out.push(`rev ${a?.rev} → ${b?.rev}`);
  if (!out.length && !same(a?.log, b?.log)) out.push('only the log changed');
  if (!out.length && !same(a, b)) out.push('formatting or field order only');
  return out.length > max ? [...out.slice(0, max), `…and ${out.length - max} more`] : out;
}
