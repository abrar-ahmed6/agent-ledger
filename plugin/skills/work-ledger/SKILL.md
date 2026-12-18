---
name: work-ledger
description: Track owner asks and requirements in the work ledger (wl): sort, verify with checks, wait or block, close. Use when wl captures an ask or the Stop gate holds.
---

# Work ledger (wl)

The ledger holds the owner's asks and the requirements they became. Hooks capture owner messages and stop the end of a turn while this session's work is open, or while owner messages may be unread. `wl` keeps it true. Inside agent-ledger the command is `bin/wl`; elsewhere `wl`, or the path the hook messages print.

## The loop
1. Sort: `wl new "<title>" --from A-3` and one `wl req WP-1 "<requirement>" --check "<command>"` per requirement; or `wl sort A-4 --into WP-1[/R2]`, `--ack "<why>"`, `--wait "<question>"`. Declare the check before the work.
2. Work: `wl start R2` (optional), then `wl done R2` once implemented.
3. Verify: `wl verify R2 --run` runs the declared check; exit 0 means verified, anything else does not. `--min-tests N` and `--expect "<regex>"` are part of the check.
4. Close: `wl close WP-1`. Paste its table into your report.

States: open → doing → implemented → verified, or blocked (`wl block R4 "<reason>" --needs "<action>" --tried "<what you tried>"`), waiting (`wl wait R4 "<question>"`), deferred, cancelled. Only the owner's exact words allow defer, cancel or pause; see the reference below.

## Details: read the one the step needs
- `reference/capture-and-sorting.md`: sorting asks, splitting them into requirements, declaring checks, approvals.
- `reference/verification.md`: `--run`, observed and inspected evidence, what a pass proves, test counts, changed tests, what `wl close` refuses.
- `reference/review-and-escapes.md`: `wl render --review`, recording a verdict, `wl escape`. A package marked `--consequential`, or touching a file `.wl-consequential` lists, needs an independent review before `wl close`.
- `reference/states-and-owner-words.md`: waits and AskUserQuestion, blocks, and every rule on quoting the owner for defer, cancel, pause and claim.
- `reference/gate.md`: what the Stop hook holds, each hold's fix (`wl sweep`), the repeat guard, `wl feedback false-block`, never running `wl hook` yourself, untrusted ledgers.
- `reference/handoff-and-recovery.md`: `/clear` and compaction, `wl claim`, `wl handoff`.
- `reference/failure-recovery.md`: a failed command or check: transient (bounded retry, then block) or structural (stop, root cause, restore or ask).
- `reference/closing-message.md`: your closing message to the owner, and a builder subagent's hand-back template.
- `reference/commands.md`: `wl status`, `wl sweep`, `wl add`, `wl render`, `wl stats`, `wl help`, and a worked example.
