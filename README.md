# agent-ledger

*The ledger that won't let your coding agent forget what you asked.*

## The problem

Give a coding agent one message with five things in it, and sometimes it does two, says "done", and the other three are gone. Sometimes "fixed" means the test never ran. Sometimes it decides on its own to skip a part. Unless you watch every step, you find out later.

This Claude Code plugin keeps a ledger of what you asked, and holds the agent to it.

## What it does

- **Every message you send becomes an ask** (A-1, A-2, …), recorded by a hook, with secrets masked. Nothing depends on the agent remembering.
- **The agent can't end its turn with loose ends.** The Stop hook refuses while an ask is unsorted (not yet turned into work, answered, or openly parked) or while the session's own work is open, and lists what's missing.
- **"Done" means a check the ledger ran itself.** `wl verify R1 --run` runs the requirement's declared check on a snapshot of the exact code. A later change makes that proof stale, and `wl close` refuses stale or missing proof.
- **Only you can drop or postpone work.** The agent has to quote your own words. The ledger checks them (the right item, no "do not", not a question) and shows you what was done on them.
- **It fails closed.** When it can't be sure, it blocks: a wrong block costs a moment, a wrong "done" loses work.
- **It is tamper-evident.** The ledger's history is a hash chain; `wl audit` checks it and explains edits made outside `wl`.
- **The gate guards itself.** A change to a file `.wl-consequential` lists (the gate's own code and wiring) needs an independent review, recorded on the code as it is, before `wl close` accepts it.

## How it differs

Stop hooks that keep an agent working until a check passes are a known pattern, and there are task trackers made for agents. What's different here:

1. The asks are captured from every message automatically, not written down by the agent when it remembers to.
2. "Done" is a check the tool runs itself, on an exact snapshot; a later change makes it stale.
3. Dropping or postponing work needs your own words, quoted and checked, and every such change is shown back to you.
4. It fails closed.
5. Its history is hash-chained.
6. It was hardened in adversarial review rounds by two AI vendors, each fix starting from a failing test.

## Install

This repository is its own Claude Code plugin marketplace:

```
claude plugin marketplace add abrar-ahmed6/agent-ledger
claude plugin install agent-ledger@agent-ledger
```

Then start a new session. The hooks run in every session. In a git repository the ledger is `<git dir>/agent-ledger` (shared by worktrees, never committed); outside git it is `.agent-ledger/` in the folder.

To wire the hooks into one project instead, from a clone of this repository:

```
./install.sh --project /path/to/project
```

It merges the hooks into that project's `.claude/settings.local.json` (backed up first, under `~/.claude/backups/`) and links `~/.local/bin/wl` to the clone's `bin/wl`.

## Update

`claude plugin update agent-ledger@agent-ledger`, then end every open session and start new ones; for a clone, `git pull`. Update every copy in the same step: [docs/onboarding.md](docs/onboarding.md), step 3, says how for each kind of install.

## Uninstall

```
claude plugin uninstall agent-ledger@agent-ledger
claude plugin marketplace remove agent-ledger
```

For a project wired with install.sh, `./install.sh --uninstall --project /path/to/project` removes only its hooks and the `~/.local/bin/wl` link. Ledgers stay where they are: delete `<git dir>/agent-ledger` or `.agent-ledger/` to remove them.

## Requirements

- Claude Code, the only supported host. Codex has hooks too, but there is no port yet. Cursor and Grok Build read Claude Code's hooks, but by their documentation the Stop gate doesn't hold there (untested).
- Node 22 or newer on PATH. No other dependencies.
- git.
- macOS or Linux, and bash for install.sh. It was built and used on macOS. The CI workflow runs the tests on Linux. Windows is untested.

## Use

The agent does most of this itself: the plugin's skill, `work-ledger`, tells it how. What you'll see:

```
wl status                         # what is open
wl new "Dark mode" --from A-3     # a package of work from an ask
wl req WP-1 "Toggle in Settings" --check "npm test -- settings"
wl verify R1 --run                # runs the check on a snapshot of the code
wl close WP-1                     # the reconciliation table; refuses unproven work
wl audit                          # checks the hash chain
```

`wl help` lists every command. The hook messages print the path of the `wl` they run; `install.sh` links `~/.local/bin/wl`.

## Limits

- It trusts Claude Code's own records, the session transcripts. Someone with access to your machine could fake them: edits made outside the tool show up in `wl audit`, but it can't stop a determined forger.
- It checks your words only for what it can be sure of: the right item, no "do not", not a question. Everything else it shows you rather than proves.
- If the agent meets the same block three times with no change, the turn ends anyway; you're told then, and again at the next session start.
- When `wl` itself can't run (a broken install), the Stop guard holds the turn once, visibly, then lets it end; the next turn is held again. A turn that `wl` already blocked gets no hold from the guard.
- An agent with a shell can run `wl` itself. `wl` guards against planted files, not a hostile agent.
- The hooks act only in sessions Claude Code marks as attended: headless runs (`claude -p`) are skipped, except the guard on the ledger's own folder, which runs in every session.
- Version skew is detected, not prevented. The plugin runs its own copy of `wl`, and a clone's can be another version; two versions against one ledger can disagree. The hooks record the copy that runs them, and each `wl` command in the agent's shell compares itself with it: another version gets a notice that names the copy to run, and where the two would judge work differently, or can't be compared, commands that record are refused while reads still run. `wl version` prints a copy's version.
- The external review's latest result is under Review status, below.

## How it was reviewed

Claude agents built it, and other models attacked it: OpenAI's Codex, in review rounds that mostly looked at the changes since the round before, and fresh Claude reviewers that had no part in building it. Every fix started from a failing test that reproduced the finding; findings not fixed were recorded as known limits, the main ones listed above. Those tests are in `tests/`, most of them named after the round that found them. `npm test` runs the suite: Node's test runner, no dependencies.

### Review status

<!-- The latest external review result, and nothing else: update this paragraph after each Codex round. -->
As of 12 December 2026, OpenAI's Codex has reviewed the gate's own code in 48 rounds, usually with two model versions per round. It said Yes in round 15 and again in round 48; each round after 15 reviewed only the new changes. Every finding was reproduced by a failing test before it was fixed. From round 42, a stopping rule applied: a finding blocks only if it can happen in normal use, and cases that need an injected fault (a disk error at an exact moment, a killed process, a clock jump) are recorded as known limits. For the developer tool that builds the plugin copy, scripts/sync-plugin.mjs, two syncs running at once are outside normal use: run one at a time. Its `--check`, run by the tests and CI, compares the committed copy with its sources byte for byte.

## License

MIT: see [LICENSE](LICENSE).
