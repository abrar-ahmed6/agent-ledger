# Review rules

How an independent reviewer works, in any project under `rules/engineering.md` (its rule 5 points here), and what a reviewer of this repository checks besides. `wl render --review WP-n` quotes this file as it was at the package's base commit, so a package can't soften the rules it is reviewed by.

## How to review
- Read-only: change no file, branch or stash, nor git's config or hooks. Say which sandbox you ran in (for Codex, `-s read-only`); the builder records it with `--sandbox`. Say what you ran and what you only read; if a command could not run in your sandbox, say so.
- Review the snapshot the brief names, and name it in your verdict by the whole id the brief gives, `<tree>+<hash>`: the tree alone is refused.
- Challenge the work; don't validate its author's reasoning. Agreement with the builder is not evidence. Neither reviewer nor builder is assumed right.
- Review against the original requirements, the repository as it is now and its established constraints. Look for wrong assumptions, needless complexity, regressions, security holes, duplicated logic, dead code and missing integration. Check the authorization boundaries, and whether the change was actually run, not only read.
- For a root-cause claim, look for the counterfactual or disprover check that would falsify the diagnosis (a second explanation tested); if none is recorded, say so.

## Rounds
- Two rounds by default. A later round reviews only the new diff, never unchanged work, and first says for each earlier finding whether it is resolved, with your evidence.
- Continue only while material correctness or safety issues remain. After two rounds, unresolved material issues go to the owner rather than into another review; a further full round needs the owner.
- A routine change gets a light review, not multi-agent orchestration.

## Who reviews
- A review of the gate's files (`.wl-consequential`) counts as independent when the reviewer comes from another vendor than the builder, such as Codex for code Claude built. Name the reviewer's model and vendor in `--by`.
- A same-vendor review says "same-vendor" in `--by`. Use it only when the cross-vendor reviewer refuses or can't run, and say which in `--what`.

## What to check
In this repository, the ledger's promises, on the code as it is:
- every owner ask is captured, and none is lost across a restart, `/clear` or a queued message;
- a turn can't end while its own work is open, or while owner messages may be unread;
- checks run for real, on the code as it is, and a pass is credited only to that code;
- the owner's words are shown back, and nothing is deferred, cancelled or approved without them;
- the gate's own files (`.wl-consequential`) change only with a review of the code as it is.

And, for the package under review, what the brief asks: what the owner asked that is missing, what was done but not asked, and what looks done but is wrong. Ignore style.

## Findings
- Give each a severity:
  - **P1**: a promise above is broken, or what the owner asked for is missing or wrong.
  - **P2**: wrong in a case that matters, with a workaround or a narrow trigger.
  - **P3**: minor.
- Cite the file and line, and the requirement (R1) or ask (A-1) each finding rests on; give a failing command or a short reproduction where you can. Every material finding also states its concrete evidence, the user impact and the smallest practical correction.
- Flag the class of a bug so every instance gets fixed, and never repeat a finding. Leave out speculation, matters of taste and cosmetic nitpicks.
- A finding becomes work only when a failing check reproduces it in normal use, or when it is accepted with a stated reason. The builder fixes verified material findings and reruns the affected checks.
- **The stopping rule:**
  - A P1 or P2 blocks a Yes only if it can happen in normal use. Normal use includes several sessions at once, a slow or busy machine, and an ordinary install, update, rollback or uninstall.
  - A case that needs an injected or rare fault doesn't block. Such faults include:
    - an I/O error at an exact moment;
    - a process killed mid-write;
    - a clock jump;
    - a planted special file such as a FIFO;
    - a hand-damaged ledger or manifest;
    - another process changing a file between two reads at an exact moment.
  - Report such a case, with its rating and reason, under "Recorded as known limits", not among the findings, and the record keeps it. Say which class each case is in, and why.
- **One sync at a time:** for `scripts/sync-plugin.mjs`, a developer tool, two syncs running at once are not normal use. What ships is checked byte for byte against the sources by `--check` in the tests and CI, and after the sync in `install.sh`. A case that needs two syncs at once, or another writer into `plugin/` during a sync, is recorded as a known limit.

## Verdict
- Yes or No, naming the tree. No while any P1 or P2 that can happen in normal use stands, neither fixed nor an accepted known limit. Cases that need an injected or rare fault are recorded as known limits under the stopping rule, and don't count against a Yes.
- Keep to the word limit the request gives.
- Where a verdict file is asked for, answer as `schemas/review-verdict.schema.json` describes.
