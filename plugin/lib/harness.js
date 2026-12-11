// The test-harness marker. Test-only switches (the force flags, a test transcript root,
// the eval report) act only for a ledger that sits under a directory a test harness
// created and marked with this file: tests/helpers.js, scripts/e2e.mjs, scripts/bench-hooks.mjs
// and the eval cases' scaffold. Being under TMPDIR is not enough: TMPDIR is just a variable.
import fs from 'node:fs';
import path from 'node:path';

export const HARNESS_MARKER = '.wl-test-harness';
const MAGIC = 'wl-test-harness v1';

/** Mark `dir` as created by a test harness (`by` names it). */
export function markHarness(dir, by) {
  fs.writeFileSync(path.join(dir, HARNESS_MARKER), `${MAGIC}\ncreated by ${by} at ${new Date().toISOString()}\n`, { mode: 0o600 });
}

/** The realpath of the nearest existing ancestor of p, plus the rest (p may not exist yet). */
export function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* go up */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur));
    cur = up;
  }
}

function isMarker(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return false; // a symlink or a directory does not count
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(MAGIC.length);
      fs.readSync(fd, buf, 0, MAGIC.length, 0);
      return buf.toString('utf8') === MAGIC;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

/** The marked harness directory that contains `p` (or is it), or null. */
export function harnessRootOf(p) {
  if (!p) return null;
  let d = realish(p);
  for (;;) {
    if (isMarker(path.join(d, HARNESS_MARKER))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** True when `inner` is `outer` or inside it (both resolved). */
export function within(inner, outer) {
  const a = realish(inner);
  const b = realish(outer);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}
