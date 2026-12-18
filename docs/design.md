# Design overview

How the work ledger is put together, in short. The code is the reference: `bin/wl` and everything it loads from `lib/`.

## Parts

- `bin/wl`: the command, and what every hook runs (`wl hook <event>`).
- `bin/wl-stop-guard`: what the Stop hook runs. It runs `wl hook stop` and passes its answer on. When `wl` itself can't answer, it holds the turn once, visibly, then lets it end with a message (it goes by Claude Code's `stop_hook_active`, and keeps no state): a broken `wl` can't end a turn silently, and can't trap a session.
- `lib/`: the ledger store, capture, the gate, evidence, and what `wl` prints.
- `plugin/`: the Claude Code plugin. `hooks/hooks.json` wires nine hooks to `bin/wl`. The `bin/`, `lib/`, `skills/` and `package.json` there are copies that `scripts/sync-plugin.mjs` makes, committed so an install from GitHub is self-contained; the tests fail while they differ from the sources. The script also writes `package.json`'s version into `lib/version.js` (the constant every copy of `wl` takes its version from), the plugin's manifest and its marketplace entry: one version number names a release, and every release raises it, since `claude plugin update` delivers nothing for a version it already has. `lib/semver.js` is the one parser of versions (SemVer 2.0.0) for the script and every copy.
- `skills/work-ledger/`: how the agent uses `wl`.
- `install.sh` and `scripts/settings-hooks.mjs`: the same hooks for one project, from a clone.

## The ledger

One JSON file. In a git repository it is `<git common dir>/agent-ledger/ledger.json`, shared by worktrees and never committed. Outside git it is the nearest `.agent-ledger/` that `wl` made under this account (or that the user trusted with `wl trust`), else `./.agent-ledger/`; a planted one is never used. Writes take a lock. Every change is appended to a hash chain (`chain.jsonl`), so `wl audit` can tell an edit made outside `wl`. The last 20 versions are kept in `backups/`.

## The loop

1. **Capture.** UserPromptSubmit records each message as an ask (A-n), with secrets masked. Messages typed while the agent works are read from the session's transcript at the Stop, and answers to AskUserQuestion arrive through PostToolUse.
2. **Sort.** The agent turns each ask into requirements of a package (`wl new`, `wl req`), acknowledges it with a reason, or waits on a question (`wl wait`).
3. **Gate.** The Stop hook refuses the end of a turn while an ask is unsorted, or a requirement in a package the session owns is open. A wait (until the user's next message, or 30 minutes), a blocker with its reason, a paused package or a hand-off lets the turn end, and the Stop names each one. After three blocks with no change the stop goes through with a message, and the open items are shown again at the next session start.
4. **Evidence.** `wl verify R --run` runs the requirement's declared check under `bash -o pipefail` on a snapshot of the code: HEAD when the checkout is clean, otherwise a snapshot commit of every change (made in a temporary index), checked out in a temporary worktree. The evidence names the snapshot's tree. `wl close` compares the current tree with it and refuses stale or missing evidence.
5. **The user's words.** Deferring, cancelling or pausing work needs `--owner "<words>"`: words from a message the user typed, about that item, without a "do not", and not a question. Every stop shows the user what was done on their words that turn.
6. **Review of the gate itself.** A package whose changes touch a file `.wl-consequential` lists needs an independent review, recorded on the code as it is, before `wl close` accepts it.

## Failing closed

Where the gate can't tell, it blocks rather than lets the turn end: a session transcript not read to its end, or a ledger in a newer format than this `wl`. A wrong block costs a moment; a wrong "done" loses work. The hooks act only in sessions Claude Code marks as attended, so headless runs (`claude -p`) are skipped, except the guard on the ledger's own folder (PreToolUse refuses an edit there), which runs in every session.

## Two copies of wl

The plugin runs its own copy of `wl`, and a clone can put another on PATH. Two versions against one ledger can disagree, so every hook that updates its session's record writes the copy running it there (its version, check runner, ledger format and folder), and each `wl` command in an attended shell compares itself with that copy. Another version: a notice that names the copy to run. Another check runner or ledger format, or a record that can't be compared: commands that record are refused, and commands that only read still run. Nothing is spawned or waited for, and PATH isn't read. `wl version` prints a copy's version, check runner and ledger format; `docs/onboarding.md`, step 3, says how to update each kind of install.

## Where to look next

- `wl help`: every command.
- `skills/work-ledger/`: a minimal router and its `reference/` pages: the rules the agent follows.
- `tests/`: the behaviour. Most files are named after the review round whose findings they reproduce.
