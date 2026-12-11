# Capture and sorting

Steps 1 and 2 of the loop in `../SKILL.md`: sort each ask, then do the work.

1. Sort the ask.
   - New work: `wl new "Dark mode" --from A-3`, then one `wl req WP-1 "<requirement>" --check "<command>"` per thing the owner asked for. Split compound asks and keep their words. A package that holds owner asks needs at least one mandatory requirement before `wl close`. A check that looks like it holds a secret is refused, and so is a long token in an absolute path (a UUID folder name): use a relative path.
   - Declare the check before the work. `wl req … --check` runs it once, then, on a snapshot of the code: red, or already passing. If it couldn't run, the same `wl req` runs it again, until `wl verify` has run the check.
   - Where exit 0 alone could prove nothing, add `--min-tests N` (its output must show at least N tests) or `--expect "<regex>"` (a line of its output must match). A pass short of them isn't verified. They are part of the check: changing one needs the owner's words or a reviewer's ref.
   - Part of a package you own: `wl sort A-4 --into WP-1` (and `wl req` if it brings a new requirement) or `--into WP-1/R2`.
   - Nothing to do (thanks, an FYI): `wl sort A-5 --ack "<why>"`.
   - Unclear: `wl sort A-6 --wait "<your question>"`, then ask it.
   - Approvals ("yes go ahead") are never auto-sorted: record what they approve, `wl sort A-8 --into WP-1/R2`.
2. Work: `wl start R2` (optional), then `wl done R2` once it is implemented.
