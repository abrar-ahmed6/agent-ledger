# The closing message: needs you, done, running

The owner reads sessions on a phone, so the first lines are what gets read. Your last message of a turn uses the order `wl status` and the session start lead with:

1. **Needs you**: each question, approval or decision that waits on the owner, with the question in the words of its `wl wait`, and anything blocked on them with the reason and what it needs (its `--needs`). Leave the heading out when there is nothing.
2. **Done**: what was verified or closed since their last message, each with its evidence in a few words (the check and its result, or "inspected only"). Say plainly what is not done or not verified.
3. **Running**: what is still being worked on or waits on background work, and what will finish it. Only what a running mechanism is really doing (rule 8).

Keep each group to about five short lines, then "and N more", with the detail below (the `wl close` table, files, commits). An empty group is left out; never pad one. `wl status` prints the same three groups from the ledger: take them from there instead of from memory. "Done" there is measured since the owner's last message.

This order is for messages the owner reads; a builder subagent's report to its conductor keeps the hand-back template below.

## Builder hand-back
A builder subagent's final report carries these four parts, in this order:
- **Done, with evidence**: each requirement, the command that proved it, and its result (exit code, test count).
- **Open**: anything not done, blocked or unverified, said plainly. "Nothing open" if so.
- **Files changed**: every path, with the commits.
- **Risks**, and anything outside the brief: what you saw, what you touched, what you left.

The conductor's brief to a builder requires this template, because an open item lost in a summary is a missed requirement. The conductor re-verifies on the integrated code (rule 6) before `wl verify`.
