# Failure recovery: transient or structural

When a command, check or tool fails, classify the failure before trying again. Read the actual output first, and report that output, never the result you expected (rule 2).

## Transient: the environment, not the code
Signs: a timeout or cancellation with no failing assertion, a network error, a busy lock, a rate limit, a high load average. The same step passes alone, or on a quiet machine.

- Retry with a bound: at most two more tries, and change one condition each time (run the one file alone, wait for the load to drop, raise a time limit that only exists to catch hangs).
- Never weaken the declared check to get a pass (rule 2). A narrower run is a diagnosis; the declared check still has to pass.
- Still failing after the bound: `wl block R "<what failed, under what conditions, what passes alone>" --needs "<what would let it run>" --tried "<the attempts>"`, finish the independent work, and say when to re-run it.
- If the retry is a long job, `wl wait R "<what runs>" --on background --job <task id>` holds that item while it runs.

This repository's example: with another session's simulators holding the load average in the hundreds, whole test files were cancelled at Node's per-file time limit with no failing assertion. Each passed when run alone, and the suite passed at low load. The requirement that needed the whole suite was blocked on load and re-run when the machine was quiet. It was not marked verified from the single-file runs.

## Structural: the code, the design or the setup
Signs: a real failing assertion, the same error on every run, a missing dependency, tool or fixture, a design that can't meet the requirement.

- Stop retrying. An identical re-run proves nothing new.
- Find the root cause (rule 3): reproduce it in the smallest case, read the code, fix the cause and not the symptom.
- Try to disprove the cause before you fix it. Write it as one sentence, name what you would see if it were wrong, and look for that: undo only the suspected cause and see the failure go, or recreate only that cause and see it appear. Name the next likeliest cause and what rules it out. A cause that only fits the evidence is a guess; say so.
- For a costly or repeated failure, give a fresh agent the failure, the claimed cause and the evidence, with one task: show that the cause is wrong. It reads and runs checks, and changes nothing. Fix only after its answer.
- If your own change broke something that worked, go back to the last good state with git: `git diff` to see the change, `git revert` or a new commit to undo it. Never `git reset --hard`, force-push or delete untracked files without the owner's explicit permission (rule 6). Uncommitted work that isn't yours stays.
- A missing dependency or fixture: install or create it only if that is inside the task; otherwise block with what is missing.
- If the fix needs a decision (a different design, a changed requirement, anything irreversible): `wl wait R "<question>"`, then ask it in the same words.

## Two copies of wl: "written by a newer wl"
The hooks can run another copy of `wl` than the one on your PATH (the installed plugin's, against the checkout's). `wl version` prints each copy's check runner and ledger format.

- The ledger is format 3 since the check runner (`wl version`: `check runner 2, ledger format 3`): every baseline and run records its check runner, and a pass from another runner, or with none recorded, is stale and runs again. A `wl` from before that knows formats up to 2 and would still credit such a pass, so it refuses a format 3 ledger: its Stop holds (`this ledger is format 3, newer than this wl`), its other hooks say `Ledger capture failed: … written by a newer wl`, and its commands record nothing. From the version after that, a `wl` refuses a ledger in a newer format before it runs a check or does any other work (an older one refused only at its write, so its `wl verify --run` ran the command first): every hook says `this ledger is format N, newer than this wl` and records nothing, a subagent's stop holds nothing, and `wl status` still reads and says so. The refusal looks at the ledger wl would actually read, not at `ledger.json` alone: a newer-format revision it would roll forward to after an interrupted commit, or recover from `backups/` when `ledger.json` is missing, is refused the same way. A hook that refuses writes nothing, not a line in `metrics.jsonl` either (the Stop keeps only its own count of the hold, under `holds/`). Update every installed copy in the same step as the checkout, before any new session: never two versions against one ledger. The fix is to update the older copy (`claude plugin update agent-ledger@agent-ledger` and a new session for the plugin's; `git pull` for a checkout's), never to edit the ledger. To go back to an older wl instead, stop the newer wl's sessions first and restore a ledger the older wl wrote (the ledger folder's `backups/` holds every revision); a format 3 ledger can't be handed back to it.
- Format 4 since block briefs: a block carries `--needs` and `--tried` and ends at the owner's next message. A `wl` from before would exempt a block for good, so it refuses a format 4 ledger the same way; update every copy together.
- A ledger becomes format 3 at the newer wl's next write, not before. A command that only reads or is refused (`wl status`, a refused `wl close`) writes nothing, so until the first write an older copy still reads the ledger and judges it by its own rules, an unversioned pass included. After an update, don't take an older Stop's silence as a pass: run `wl status` with the new copy.

## When you can't tell
Run the failing step once more, alone. A pass means transient; the same failure means structural. Mixed results (flaky) are a structural fault in the test or the code: find the race.

## Three attempts
Rule 3 counts every attempt at the same problem, retries included. After three failures, change strategy: fresh context, another tool or model, a new reproduction, or the owner. Then record the state honestly: `wl block` when no one can proceed, `wl wait` when the owner can unblock it. Neither state is a failure to hide; an item left "doing" while you loop is.
