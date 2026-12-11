// One time budget for a whole hook run: resolving the ledger, the preflight, every git and
// ps call, the lock wait and every commit retry draw on the same deadline, so a contended or
// slow run reports its failure before the host's timeout kills it. Retries never get a
// fresh budget. CLI commands have no deadline (Infinity).
import { WlError } from './errors.js';

let deadline = Infinity;
let label = '';

/** Set the deadline (epoch ms) for this process; `what` names the budget in messages. */
export function setDeadline(at, what = '') {
  deadline = at;
  label = what;
}
export function getDeadline() { return deadline; }
/** Move the deadline later (never earlier), the budget's name kept: a sweep that ran past it gets its commit (WP-5/R25). */
export function extendDeadline(at) { if (at > deadline) deadline = at; }

/** A timeout for one subprocess or wait: at most `maxMs`, never past the deadline (at least 1 ms). */
export function timeoutFor(maxMs, at = deadline) {
  const left = at - Date.now();
  return Math.max(1, Math.min(maxMs, left));
}

/** Throw when the deadline has passed (a WlError with code WL_OUT_OF_TIME: callers match the code, not the words). */
export function checkBudget(what, at = deadline) {
  if (Date.now() > at) {
    const e = new WlError(`out of time: the ${label || 'run'} budget ended while ${what}`);
    e.code = 'WL_OUT_OF_TIME';
    throw e;
  }
}
