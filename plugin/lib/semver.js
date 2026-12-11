// SemVer 2.0.0 (semver.org), one parser for every copy of wl (lib/copies.js) and for
// scripts/sync-plugin.mjs, so a version the sync refuses is one a copy of wl refuses too (WP-5/R39). It
// imports nothing: the sync loads it before lib/version.js, which the sync itself writes.

/** SemVer 2.0.0's grammar, as semver.org gives it: no leading zeros, no empty identifiers. */
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** Whether `v` is a version: a string in SemVer 2.0.0's grammar. */
export const isSemVer = (v) => typeof v === 'string' && SEMVER.test(v);

/** Two numeric identifiers (no leading zeros): by length, then digit by digit, so a long one is never rounded. */
const byNumber = (a, b) => (a.length !== b.length ? Math.sign(a.length - b.length) : a === b ? 0 : a < b ? -1 : 1);

/** Two pre-release strings by SemVer's section 11. */
function byPreRelease(a, b) {
  const x = a.split('.');
  const y = b.split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const nx = /^\d+$/.test(x[i]);
    const ny = /^\d+$/.test(y[i]);
    if (nx && ny) {
      const c = byNumber(x[i], y[i]);
      if (c) return c;
    } else if (nx !== ny) {
      return nx ? -1 : 1; // a numeric identifier ranks below an alphanumeric one
    } else if (x[i] !== y[i]) {
      return x[i] < y[i] ? -1 : 1; // ASCII order
    }
  }
  return Math.sign(x.length - y.length); // a shorter set ranks lower when all else is equal
}

/** Two versions by SemVer's precedence: -1, 0 or 1; null when either is outside its grammar. Build metadata is not compared. */
export function compareVersions(a, b) {
  if (!isSemVer(a) || !isSemVer(b)) return null;
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  for (let i = 1; i <= 3; i++) {
    const c = byNumber(x[i], y[i]);
    if (c) return c;
  }
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1; // a release is newer than its pre-releases
  if (y[4] === undefined) return -1;
  return byPreRelease(x[4], y[4]);
}
