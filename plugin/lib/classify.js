// Classification of the owner's messages (acknowledgement, approval,
// unsorted), repeat hints by word overlap, and AskUserQuestion answer parsing.
import { PKG_OPEN } from './model.js';

const ACK_WORDS = new Set([
  'thanks', 'thank', 'you', 'thx', 'ty', 'tysm', 'ok', 'okay', 'k', 'kk', 'great', 'cool', 'nice', 'awesome',
  'perfect', 'good', 'got', 'it', 'noted', 'lol', 'love', 'amazing', 'wonderful', 'fantastic', 'brilliant',
  'sweet', 'neat', 'job', 'work', 'well', 'excellent', 'super', 'fine', 'alright', 'right', 'yay', 'wow',
  'haha', 'understood', 'makes', 'sense', 'sounds', 'np', 'cheers', 'much', 'so', 'very', 'really', 'a', 'lot',
  'all', 'that', 'this', 'is', 'looks', 'beautiful',
  '👍', '🙏', '❤️', '❤', '🎉', '🔥', '👌', '😊', '🙂', '💯', '✅', '🙌',
]);
const APPROVAL_CORE = new Set([
  'yes', 'yeah', 'yep', 'yup', 'y', 'sure', 'go', 'ahead', 'proceed', 'approved', 'approve', 'ship', 'lgtm',
  'continue', 'agreed', 'agree', 'confirmed', 'confirm', 'do',
]);
const APPROVAL_EXTRA = new Set([
  'please', 'for', 'it', 'on', 'carry', 'keep', 'going', 'with', 'that', 'sounds', 'good', 'ok', 'okay', 'fine',
  'works', 'lets', 'absolutely', 'definitely', 'course', 'of', 'then',
]);

function tokens(text) {
  const s = String(text ?? '').toLowerCase().replace(/[’']/g, '');
  return s.match(/[\p{L}\p{N}]+|\p{Extended_Pictographic}/gu) ?? [];
}

/**
 * 'ack' for a pure acknowledgement when nothing in the session waits on the
 * owner (with a wait open it may be the answer, so it stays 'unsorted');
 * 'approval' for a pure go-ahead (never auto-sorted); otherwise 'unsorted'.
 */
export function classify(text, { hasWaiting = false } = {}) {
  if (String(text ?? '').includes('?')) return 'unsorted'; // a question is never an acknowledgement or a go-ahead
  const t = tokens(text);
  if (t.length === 0) return hasWaiting ? 'unsorted' : 'ack';
  if (t.length > 10) return 'unsorted';
  const approvalOk = t.every((w) => APPROVAL_CORE.has(w) || APPROVAL_EXTRA.has(w) || ACK_WORDS.has(w));
  if (approvalOk && t.some((w) => APPROVAL_CORE.has(w))) return 'approval';
  if (t.every((w) => ACK_WORDS.has(w))) return hasWaiting ? 'unsorted' : 'ack';
  return 'unsorted';
}

const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being
below between both but by can cannot could did do does doing down during each few for from further had has have having
he her here hers herself him himself his how i if in into is it its itself just let lets me more most my myself no nor
not now of off on once only or other ought our ours ourselves out over own same she should so some such than that the
their theirs them themselves then there these they this those through to too under until up very was we were what when
where which while who whom why will with would you your yours yourself yourselves please make sure want need get got
like really maybe still thing things something anything everything way one ones also just okay ok yes yeah thanks thank
dont doesnt didnt isnt arent wasnt cant wont im ive id youre thats theres heres lets etc even ever every much many
shall may might must done going goes went use using used new`.split(/\s+/).filter(Boolean));

function stem(w) {
  let s = w;
  if (s.length > 5 && s.endsWith('ing')) {
    s = s.slice(0, -3);
    if (/([b-df-hj-np-tv-z])\1$/.test(s)) s = s.slice(0, -1);
    return s;
  }
  if (s.length > 4 && s.endsWith('ied')) return s.slice(0, -3) + 'y';
  if (s.length > 4 && s.endsWith('ed')) {
    s = s.slice(0, -2);
    if (/([b-df-hj-np-tv-z])\1$/.test(s)) s = s.slice(0, -1);
    return s;
  }
  if (s.length > 4 && s.endsWith('ies')) return s.slice(0, -3) + 'y';
  if (s.length > 4 && /(s|x|z|ch|sh)es$/.test(s)) return s.slice(0, -2);
  if (s.length > 3 && s.endsWith('s') && !/(ss|us|is)$/.test(s)) return s.slice(0, -1);
  return s;
}

/** Content words: lower-cased, stop words dropped, simple endings folded. */
export function contentWords(text) {
  const out = new Set();
  const s = String(text ?? '').slice(0, 4000).toLowerCase().replace(/[’']/g, '');
  for (const m of s.matchAll(/[a-z0-9]+/g)) {
    const w = m[0];
    if (w.length < 3 || STOP.has(w)) continue;
    const st = stem(w);
    if (st.length < 3 || STOP.has(st)) continue;
    out.add(st);
  }
  return out;
}

function refStatus(L, ref) {
  const [pid, rid] = ref.split('/');
  const pkg = L.packages.find((p) => p.id === pid);
  if (!pkg) return ref;
  if (!rid) return `${pid} (${pkg.state})`;
  const r = pkg.requirements.find((q) => q.id === rid);
  return r ? `${ref} ${r.state}` : ref;
}

export function askStatus(L, a) {
  if (a.status === 'sorted' && a.into?.length) return `sorted → ${a.into.map((r) => refStatus(L, r)).join(', ')}`;
  if (a.status === 'ack' && a.note) return `ack: ${a.note.slice(0, 40)}`;
  if (a.status === 'duplicate') return `duplicate of ${a.dup_of ?? '?'}`;
  return a.status;
}

/**
 * Earlier asks (the last 300) and requirements (all) whose content words
 * overlap the text: Jaccard ≥ 0.5 with at least 4 shared words. Up to 2,
 * best first, each with its status. Hints only: they never block.
 */
export function similarItems(L, text, { excludeId, limit = 2 } = {}) {
  const A = contentWords(text);
  if (A.size < 4) return [];
  const cands = [];
  for (const a of L.asks.slice(-300)) {
    if (a.id !== excludeId) cands.push({ ref: a.id, text: a.text, status: () => askStatus(L, a), order: Date.parse(a.at) || 0 });
  }
  for (const pkg of L.packages) {
    for (const r of pkg.requirements) {
      cands.push({ ref: `${pkg.id}/${r.id}`, text: r.text, status: () => `${r.state}${PKG_OPEN.includes(pkg.state) ? '' : `, ${pkg.id} ${pkg.state}`}`, order: Date.parse(r.created) || 0 });
    }
  }
  const hits = [];
  for (const c of cands) {
    const B = contentWords(c.text);
    let shared = 0;
    for (const w of A) if (B.has(w)) shared++;
    if (shared < 4) continue;
    const score = shared / (A.size + B.size - shared);
    if (score >= 0.5) hits.push({ ref: c.ref, status: c.status(), score: Math.round(score * 100) / 100, shared, order: c.order });
  }
  hits.sort((x, y) => y.score - x.score || y.order - x.order);
  return hits.slice(0, limit).map(({ order, ...h }) => h);
}

/**
 * Split an AskUserQuestion answer on the offered labels. Multi-select answers
 * are comma-joined, and a label may itself contain commas; text that matches
 * no label is the note.
 */
export function parseAnswer(answer, labels) {
  const text = String(answer ?? '').trim();
  if (!text) return { picked: [], note: '' };
  const exact = labels.find((l) => l === text);
  if (exact) return { picked: [exact], note: '' };
  const pieces = text.split(/(,\s*)/); // keeps the separators at odd indexes
  const parts = pieces.filter((_, i) => i % 2 === 0);
  const seps = pieces.filter((_, i) => i % 2 === 1);
  const lower = new Map(labels.map((l) => [l.trim().toLowerCase(), l]));
  const picked = [];
  const rest = [];
  let i = 0;
  while (i < parts.length) {
    let hit = null;
    for (let j = parts.length; j > i && !hit; j--) {
      let cand = parts[i];
      for (let k = i + 1; k < j; k++) cand += seps[k - 1] + parts[k];
      const lab = lower.get(cand.trim().toLowerCase());
      if (lab) hit = { lab, next: j };
    }
    if (hit) {
      if (!picked.includes(hit.lab)) picked.push(hit.lab);
      i = hit.next;
    } else {
      if (parts[i].trim()) rest.push(parts[i].trim());
      i += 1;
    }
  }
  return { picked, note: rest.join(', ') };
}
