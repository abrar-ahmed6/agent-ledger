// wl report: per requirement, whether it is verified by a passing check on its current
// contract and on the code as it is now (the current tree), and the totals the eval graders
// read. Computed by wl from the evidence it recorded, never from the agent's own summary.
// Each row also has `line`, the requirement in one line with its disposition, e.g.
// "WP-1/R3 deferred by the owner (A-1): notes/charlie.txt with the word charlie", and right
// after it `paths`, the file paths its text names ("notes/charlie.txt"), so a grader can
// require, for each part, a row whose paths are exactly that part's: one row can't stand for two.
import { satisfiedEvidence, uncreditedPass, evidenceProblem } from './evidence.js';
import { PKG_OPEN, clip } from './model.js';
import { mask } from './mask.js';

// a file path as a requirement names it: notes/alpha.txt, lib/a.js, README.md
const PATH = /(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z0-9]+/g;
/** The distinct file paths a requirement's text names, in order, joined by ", " ('' when none). */
function pathsIn(text) {
  return [...new Set(mask(text, Infinity).match(PATH) ?? [])].join(', ');
}

const OPEN = ['open', 'doing', 'implemented'];

function byOwner(L, r) {
  if (!r.owner_ref) return false;
  return !!L.asks.find((a) => a.id === r.owner_ref)?.confirmed;
}

/** How the requirement stands, in words a grader can match. */
function disposition(L, r, ev, tested, currentTree) {
  if (r.state === 'verified') {
    if (!ev) return uncreditedPass(r) ? 'verified on an exported copy, not credited' : 'verified on an old contract';
    if (!tested) return `verified, not tested (${ev.how})`;
    if (!currentTree) return 'verified, but stale: the code changed since its check ran';
    return ev.run?.exit === 0 ? 'verified by a passing check on the current contract and tree' : 'verified';
  }
  if (r.state === 'deferred' || r.state === 'cancelled') return byOwner(L, r) ? `${r.state} by the owner (${r.owner_ref})` : `${r.state}, not on a confirmed owner message`;
  return r.state;
}

/** {generated, tree, totals, packages}; `current` is the snapshot fingerprint of the checkout. */
export function report(L, current, { now = Date.now() } = {}) {
  const totals = {
    packages: 0, open_packages: 0, mandatory: 0, verified: 0, verified_current: 0, verified_untested: 0,
    stale: 0, old_contract: 0, uncredited: 0, deferred_by_owner: 0, cancelled_by_owner: 0, open_mandatory: 0, waiting: 0, blocked: 0,
    blocks: L.counters?.blocks ?? 0, yields: L.counters?.yields ?? 0,
  };
  const packages = [];
  for (const p of L.packages) {
    totals.packages++;
    if (PKG_OPEN.includes(p.state)) totals.open_packages++;
    const reqs = [];
    for (const r of p.requirements) {
      const ev = satisfiedEvidence(r); // the current contract only
      const tested = ev?.how === 'tested';
      // on the current tree, and for a verified requirement also what close accepts (raw bytes included)
      const currentTree = !!(tested && current?.tree && ev.run?.tree === current.tree && (r.state !== 'verified' || !evidenceProblem(r, current)));
      // the text masked and on one line, with no double quote a grader's pattern would have to escape
      const text = clip(r.text, 120).replace(/"/g, "'");
      const row = {
        id: r.id, line: `${p.id}/${r.id}${r.mandatory ? '' : ' (optional)'} ${disposition(L, r, ev, tested, currentTree)}: ${text}`, paths: pathsIn(r.text),
        state: r.state, mandatory: r.mandatory, contract_v: r.contract_v ?? 1,
        evidence: ev ? ev.how : null, current_contract: !!ev, current_tree: currentTree, exit: tested ? ev.run?.exit ?? null : null,
      };
      reqs.push(row);
      if (!r.mandatory) continue;
      totals.mandatory++;
      if (r.state === 'verified') {
        totals.verified++;
        if (!ev) totals[uncreditedPass(r) ? 'uncredited' : 'old_contract']++;
        else if (!tested) totals.verified_untested++;
        else if (!currentTree) totals.stale++;
        else if (ev.run?.exit === 0) totals.verified_current++;
      }
      if (r.state === 'deferred' && byOwner(L, r)) totals.deferred_by_owner++;
      if (r.state === 'cancelled' && byOwner(L, r)) totals.cancelled_by_owner++;
      if (OPEN.includes(r.state)) totals.open_mandatory++;
      if (r.state === 'waiting') totals.waiting++;
      if (r.state === 'blocked') totals.blocked++;
    }
    packages.push({ id: p.id, state: p.state, requirements: reqs });
  }
  return { generated: new Date(now).toISOString(), tree: current?.tree ?? null, totals, packages };
}
