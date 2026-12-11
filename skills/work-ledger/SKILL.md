---
name: work-ledger
description: How to use the work ledger (wl) - sort the owner's asks, track requirements, verify with --run, wait or block honestly, hand off and close. Use whenever wl or the Stop gate comes up.
---

# Work ledger (wl)

The ledger holds the owner's asks and the packages of requirements they became. Hooks capture every owner message and refuse the end of a turn while this session's own work is open, or while owner messages may be unread. `wl` keeps it true. Inside agent-ledger the command is `bin/wl`; elsewhere `wl`, or the path the hook messages print.

## When to use it
- A message arrives (the prompt hook says "captured A-n"): sort it before you stop.
- You start, finish or verify a requirement.
- You need the owner, or you can't proceed.
- A session starts, resumes, or is handed work.
- You finish a package.

## The loop: one or two commands per step
1. Sort the ask: `wl new "<title>" --from A-3` and one `wl req WP-1 "<requirement>" --check "<command>"` per thing asked; or `wl sort A-4 --into WP-1[/R2]`, `--ack "<why>"`, `--wait "<question>"`. Declare the check before the work.
2. Work: `wl start R2` (optional), then `wl done R2` once it is implemented.
3. Verify: `wl verify R2 --run` runs the declared check; exit 0 means verified, anything else does not. `--min-tests N` and `--expect "<regex>"` are part of the check.
4. Close: `wl close WP-1`. Paste its table into your report.

States: open → doing → implemented → verified, or blocked (`wl block R4 "<reason>"`), waiting (`wl wait R4 "<question>"`), deferred, cancelled (the last two only with `--owner "<their exact words>"`).

## Details: read the one the step needs
- `reference/capture-and-sorting.md`: sorting asks, splitting them into requirements, declaring checks, approvals.
- `reference/verification.md`: `--run`, observed and inspected evidence, what a pass proves, test counts, changed tests, what `wl close` refuses.
- `reference/review-and-escapes.md`: `wl render --review`, recording a verdict, `wl escape`. A package marked `--consequential`, or touching a file `.wl-consequential` lists, needs an independent review before `wl close`.
- `reference/states-and-owner-words.md`: waits and AskUserQuestion, blocks, and every rule on quoting the owner for defer, cancel, pause and claim.
- `reference/gate.md`: what the Stop hook holds, each hold's fix (`wl sweep`), the repeat guard, `wl feedback false-block`, never running `wl hook` yourself, untrusted ledgers.
- `reference/handoff-and-recovery.md`: `/clear` and compaction, `wl claim`, `wl handoff`.
- `reference/failure-recovery.md`: a failed command or check: transient (bounded retry, then block) or structural (stop, root cause, restore or ask).
- `reference/closing-message.md`: your closing message to the owner, in the order they read on a phone: needs you, done, running.
- `reference/commands.md`: `wl status`, `wl sweep`, `wl add`, `wl render`, `wl stats`, `wl help`.

## Hand-back template
A builder subagent's final report carries these four parts, in this order:
- **Done, with evidence**: each requirement, the command that proved it, and its result (exit code, test count).
- **Open**: anything not done, blocked or unverified, said plainly. "Nothing open" if so.
- **Files changed**: every path, with the commits.
- **Risks**, and anything outside the brief: what you saw, what you touched, what you left.

The conductor's brief to a builder requires this template, because an open item lost in a summary is a missed requirement. The conductor re-verifies on the integrated code (rule 6) before `wl verify`.

## Example
```
wl new "Settings dark mode" --from A-7
wl req WP-3 "Toggle in Settings" --check "npm test -- settings"
wl req WP-3 "Release note"
wl done R1 && wl verify R1 --run
wl verify R2 --how inspected --what "the release note names the toggle"
wl close WP-3
```
