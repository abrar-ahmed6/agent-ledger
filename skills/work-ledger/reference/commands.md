# Other commands

`wl status` (`--json`, `--all`, `--asks`; its text leads with three groups for the owner's phone, each at most five lines and left out when empty: Needs you, Done since you last looked (since the owner's last message), Running; each item that is not verified shows what it holds up, its dependents through `--blocked-by`, as `holds up R2, WP-2/R1`; it also lists what was done on the owner's words, re-pinned or unread transcripts, unreadable lines and flagged hook calls, and an `Evals:` line when `rules/engineering.md`, the hook wiring (`.claude/settings.json`, `plugin/hooks/hooks.json`) or the skill (`skills/work-ledger/`) changed after the last recorded eval run, the newest `docs/evals/*.json` by the commit that added or last changed it: it names the changed files and the evals to re-run, `scripts/e2e-multiturn.mjs` and `scripts/eval.sh`), `wl ready` (read-only: what can start now, the open requirements of active packages whose `--blocked-by` items are all verified; a deferred or cancelled prerequisite releases nothing), `wl req WP-n "<text>" --not "<what it must not touch>" --keep "<what it must keep>"` (contract fields, shown in the review brief and the close table; changing a declared one needs `--owner` or `--reviewer`, as changing a check does, and `""` removes it), `wl sweep [--repin | --clear <byte> --why "<what it was>"]`, `wl add "<text>" --source review-page --ref <id>` for asks from other channels (an imported revision of a record counts only once its own receipt is in the transcript; until then it is an ask like any other), `wl render --md`, `wl render --review WP-n`, `wl escape`, `wl stats` (missed asks, blocks and yields, escapes, the review yield: independent reviews, and for those recorded with a verdict file, Yes and No and the findings by severity; hook latency), `wl help`.

## Example
```
wl new "Settings dark mode" --from A-7
wl req WP-3 "Toggle in Settings" --check "npm test -- settings"
wl req WP-3 "Release note"
wl done R1 && wl verify R1 --run
wl verify R2 --how inspected --what "the release note names the toggle"
wl close WP-3
```
