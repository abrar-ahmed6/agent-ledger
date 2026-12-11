// Secret masking. Every text that reaches the ledger, its backups, errors.log,
// injected context or a check-output tail goes through mask() first.

export const MASKED = '«masked»';
export const MAX_TEXT = 20000;

// A key that names a secret is the whole run of key characters ([A-Za-z0-9_.-]) that holds one
// of the words, taken from the run's start: a lookahead finds the word, then the run is matched.
// The patterns used to let a key start after any dot or dash inside a run and scan to the run's
// end from each such start, which took quadratic time (or worse) on a long run of dots, dashes or
// repeated keys (WP-2/R12). They match the same keys wherever a scan starts at a run's start or
// outside a run, as every scan in mask() and maskCut() does: a key always ends where its run ends
// (what must follow it, `=`, a space, a quote or the end of the word, is never a key character),
// so a key starting inside a run also matches from the run's start, which is tried first. An exec
// started inside a run (lastIndex set by hand) can differ: the old patterns found a key that starts
// there, the new ones don't (masking review, 30 Nov). KEY_VALUE and GAP_BEFORE_VALUE are
// exported for the tests that compare them with the old ones.

// key=value forms whose key names a secret, env style included: api_key=, NPM_TOKEN=,
// DB_PASSWORD=, AWS_SECRET_ACCESS_KEY=, client_secret=; a quoted value is masked whole, and
// one left open (output cut off inside it) is masked through the end of the text
export const KEY_VALUE = /((?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*?(?:api[_-]?key|apikey|token|secret|password|passwd|credential))[A-Za-z0-9_.-]+\s*=\s*)("[^"]*"|'[^']*'|"[^"]*$|'[^']*$|[^\s'"`,;&]+)/gi;

// Rules 3 to 5. Each replaces a value, and the value can swallow a key and its `=` that rule 6
// would otherwise see (`bearer abcdefghijklmnop_token="…`); unbroken() blanks what they replace.
// Authorization: Bearer|Basic|Token <value>
const AUTH_VALUE = /(\bauthorization\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s'"`,;]+/gi;
// A bare "Bearer <long token>"
const BEARER_VALUE = /(\bbearer\s+)[A-Za-z0-9\-._~+/]{16,}=*/gi;
// x-api-key: value (header style)
const X_API_KEY_VALUE = /(\bx-api-key\s*[:=]\s*["']?)[^\s'"`,;&]+/gi;

// Rule 2: the end of a PEM block whose BEGIN lies before the text (a window cut it off). It applies
// at the start of a text only, so mask() leaves it out for a part of an output that isn't the
// output's start (`atStart: false`), as masking the whole output would (WP-2/R21).
const PEM_TAIL_RULE = [/^(?:[A-Za-z0-9+/=]{16,}\r?\n)+-----END [A-Z0-9 ]+-----/g, () => MASKED];

// Order matters: whole blocks first, then key=value forms, then known
// prefixes, then the generic long-run rule («masked» has no digits, so it is
// never matched again).
const RULES = [
  // PEM blocks (keys and certificates), including an unterminated block.
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, () => MASKED],
  // rule 2 (PEM_TAIL_RULE, above): the end of a PEM block whose BEGIN lies before the text
  PEM_TAIL_RULE,
  // rules 3 to 5 (above): authorization header values, bare bearer tokens, x-api-key values
  [AUTH_VALUE, (_, a) => a + MASKED],
  [BEARER_VALUE, (_, a) => a + MASKED],
  [X_API_KEY_VALUE, (_, a) => a + MASKED],
  // key=value forms (KEY_VALUE, above)
  [KEY_VALUE, (_, a) => a + MASKED],
  // JSON / YAML forms with a quoted value: "api_key": "value". The value runs to the closing quote
  // of the kind that opened it, spaces and the other kind of quote included ("it's a secret"),
  // and never past a line break.
  [/(["']?\b(?:api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password)["']?\s*:\s*(["']))(?:(?!\2)[^\n]){6,}/gi, (_, a) => a + MASKED],
  // Known token prefixes.
  [/\b(?:sk-[A-Za-z0-9_\-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[abpr]-[A-Za-z0-9\-]{6,}|AKIA[0-9A-Z]{12,}|swi_[A-Za-z0-9_\-]{8,})/g, () => MASKED],
  // Any run of 32+ token characters that mixes letters and digits.
  [/(?<![A-Za-z0-9_\-])(?=[A-Za-z0-9_\-]*[A-Za-z])(?=[A-Za-z0-9_\-]*[0-9])[A-Za-z0-9_\-]{32,}(?![A-Za-z0-9_\-])/g, () => MASKED],
];

// ---------- masking a long text in parts ----------
//
// mask() must see each secret whole. A long text (a check's output) is masked in parts, each
// ending at a line break no rule's match can cross; the rest is carried into the next part.
// No rule matches a line break inside a word. A match crosses one only (a) in the whitespace
// before a value, after its key, `=`, `:` or scheme (rules 3 to 7: `\s*`, `\s+`), (b) inside a
// quoted value after a secret's key (rule 6, to the next quote of its kind), (c) inside a PEM
// block (rule 1, to its END or the end of the text), or (d) in the base64 lines rule 2 masks
// at the very start. So a part may end after a line break unless the last word before it is
// a key-like word or ends in `=` or `:`, or the break lies inside (b), (c) or (d). A line break
// here is a \n: rule 7's JSON-style value runs over a lone \r, so a \r alone is never a cut
// (masking review, 30 Nov).

const WS = /\s/; // what the rules' \s matches
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]+-----/g;
const PEM_END = /-----END [A-Z0-9 ]+-----/g;
const PEM_END_AT = /^-----END [A-Z0-9 ]+-----/;
// rule 2's base64 lines at the start of a text
const PEM_TAIL_LINES = /^(?:[A-Za-z0-9+/=]{16,}\r?\n)+/;
// a word after which a value may still follow, past whitespace and line breaks: it ends in `=`
// or `:`, or with a key or scheme word (rules 3 to 7), with an optional closing quote; the run of
// key characters it ends with holds the word (taken from the run's start, as KEY_VALUE does)
export const GAP_BEFORE_VALUE = /(?:[=:]|(?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*?(?:api[_-]?key|apikey|token|secret|password|passwd|credential|authorization|bearer|basic))[A-Za-z0-9_.-]+["']?)$/i;

/** [from, to) ranges of `text` no part may end inside (to is Infinity while still open), merged and in order. */
function unbroken(text, atStart) {
  const spans = [];
  if (atStart) {
    const lines = PEM_TAIL_LINES.exec(text);
    if (lines) {
      const rest = text.slice(lines[0].length);
      const end = PEM_END_AT.exec(rest);
      if (end) spans.push([0, lines[0].length + end[0].length]);
      else if (!rest.includes('\n')) spans.push([0, Infinity]); // its next line may yet be the END
    }
  }
  // the PEM blocks, as rule 1 finds them; rule 1 masks them before rule 6 looks for quotes
  const parts = [];
  let from = 0;
  let open = -1;
  for (let pos = 0; ;) {
    PEM_BEGIN.lastIndex = pos;
    const b = PEM_BEGIN.exec(text);
    if (!b) break;
    PEM_END.lastIndex = b.index + b[0].length;
    const e = PEM_END.exec(text);
    if (!e) { open = b.index; spans.push([open, Infinity]); break; }
    pos = e.index + e[0].length;
    spans.push([b.index, pos]);
    parts.push(text.slice(from, b.index), '#'.repeat(pos - b.index));
    from = pos;
  }
  parts.push(text.slice(from, open >= 0 ? open : text.length));
  let scan = parts.join('');
  // rule 6 sees the text after rules 2 to 5 have replaced theirs: rule 2's block at the start, and
  // the values of rules 3 to 5, which can swallow a key and its `=`. Blank them (same length, so
  // positions hold), or a quote is paired for a key rule 6 never sees, and a part is cut inside
  // the value rule 6 does see (masking review, 30 Nov).
  const head = spans.length && spans[0][0] === 0 && spans[0][1] !== Infinity ? spans[0][1] : 0;
  if (head) scan = '#'.repeat(Math.min(head, scan.length)) + scan.slice(head);
  for (const re of [AUTH_VALUE, BEARER_VALUE, X_API_KEY_VALUE]) scan = scan.replace(re, (m, a) => a + '#'.repeat(m.length - a.length));
  // rule 6's quoted values, as rule 6's own matches find them, left to right: a bare value can
  // swallow a key and its quote (`DB_PASSWORD=x_secret='…`), which then opens nothing (masking
  // review, second round). A quoted value closed in the text is a span; one still open runs on.
  const kv = new RegExp(KEY_VALUE.source, KEY_VALUE.flags);
  for (let m; (m = kv.exec(scan));) {
    const v = m[2];
    if (v[0] !== '"' && v[0] !== "'") continue;
    if (v.length < 2 || v.at(-1) !== v[0]) { spans.push([m.index, Infinity]); break; }
    spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const s of spans) {
    const last = merged.at(-1);
    if (last && s[0] < last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([...s]);
  }
  return merged;
}

/**
 * Where `text` can be cut, when more text may follow: masking text.slice(0, cut) on its own
 * hides every secret that masking the whole would hide in it, so text.slice(cut) is carried
 * over and masked with what follows. The cut is right after the last \n that no match can cross
 * (see above; a lone \r is never one); 0 when there is none. `atStart`: the text is the start of
 * the whole (rule 2 applies there).
 */
export function maskCut(text, { atStart = false } = {}) {
  const spans = unbroken(text, atStart);
  let limit = text.length;
  for (const [a, b] of spans) if (b === Infinity) limit = Math.min(limit, a);
  let k = spans.length - 1; // the last span that starts before the cut being tried
  let wordEnd = -1;
  let gap = false;
  for (let i = limit - 1; i >= 0; i--) {
    if (text[i] !== '\n') continue;
    const cut = i + 1;
    while (k >= 0 && spans[k][0] >= cut) k--;
    if (k >= 0 && cut < spans[k][1]) { i = spans[k][0]; continue; } // inside it: try before it
    if (wordEnd < 0 || i < wordEnd) {
      // the last word before this break (whitespace and other breaks between are a gap)
      let e = i;
      while (e > 0 && WS.test(text[e - 1])) e--;
      let s = e;
      while (s > 0 && !WS.test(text[s - 1])) s--;
      wordEnd = e;
      gap = e > s && GAP_BEFORE_VALUE.test(text.slice(s, e));
    }
    if (!gap) return cut;
  }
  return 0;
}

/**
 * Mask secrets, then cap the result at MAX_TEXT characters. `atStart: false`: the text is a part of
 * a longer output that isn't its start, so rule 2, which applies at the start only, is left out.
 */
export function mask(input, max = MAX_TEXT, { atStart = true } = {}) {
  if (input === undefined || input === null) return '';
  let text = typeof input === 'string' ? input : String(input);
  for (const rule of RULES) if (atStart || rule !== PEM_TAIL_RULE) text = text.replace(rule[0], rule[1]);
  if (text.length > max) {
    const over = text.length - max;
    const marker = `\n[…truncated ${over} chars]`;
    text = text.slice(0, max - marker.length) + marker;
  }
  return text;
}
