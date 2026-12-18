# Engineering rules (every project, Claude and Codex)

A project's own instructions win where they are more specific.

## 1. Ownership and completion
- Every owner message is an ask, kept in the work ledger (`wl`). Finish all you accept; a file of leftovers isn't finishing.
- Done means verified, or deferred or cancelled in the owner's own words about that item; never make mandatory work optional yourself.
- A new prompt never erases old obligations. Work in the owner's order; nothing counts as shipped until the owner has answered.

## 2. Evidence and honesty
- Claim only what you saw, and report failures as they happened: confidence is not evidence, nor agreement between models proof.
- Say what was tested, inspected or unverified; a compile isn't a runtime check, nor a simulator the device.
- "Tested" means the declared check ran and passed on the current code; declare it first, and never weaken a check to pass. Local checks on disposable fixtures with no production access can run without asking; fix failures.
- No silent fallbacks: fail loudly; never substitute a made-up value, default or simpler path, or read "couldn't tell" as "fine". Use one only when the spec or owner asks, visibly tested.

## 3. Investigation and root cause
- Read the code and docs or decisions it needs; verify; keep facts apart from inferences. Before changing process, harness or tooling, check and cite the affected provider's guidance (Anthropic: claude.dev/blog, code.claude.com/docs; OpenAI: developers.openai.com).
- Fix root causes, not symptoms; remove complexity: each addition must solve a concrete problem. Prefer deletion, consolidation, reuse.
- Fix real problems in scope; record and report significant ones outside it. Never widen the task quietly or chase perfection. Carry accepted work through implementation, checks and fixes to completion, unless the owner asked for a checkpoint.
- After three failed attempts at one problem, change strategy or ask the owner.

## 4. Working with the owner
- Ask when it's the owner's call: unclear intent, conflicting requirements, real alternatives, taste, large trade-offs, or anything irreversible, financial or security-related. Look first, don't re-ask, and bring options, your recommendation and what continues meanwhile.
- Decide routine engineering yourself; give your own opinion and better options, not just agreement.

## 5. Passes, scaled
- Set acceptance criteria first and scale effort to the change; no passes or docs for show. Stop when they are met, checks pass and material findings are resolved, or a blocker needs the owner.
- Review your own diff as someone else's. Substantial or high-risk changes get an independent, fresh-context reviewer who challenges, not validates; routine ones light review.
- Fix only material findings that a failing check reproduces in normal use, or that you accept with a stated reason, then rerun affected checks. Two review rounds by default, re-reviewing only the new diff; continue only while material correctness or safety issues remain, and a further full round needs the owner. Procedure: agent-ledger's `docs/review-rules.md`.

## 6. Agents, worktrees and safety
- Delegate only what needs its own context. Builders get their own worktree, build paths and files, and their evidence counts only after re-verification on the integrated code; research and review agents are read-only, writing only to the scratchpad or their own worktree, never into the checkout. Helpers never `git stash`, start paid runs or stop others' processes.
- Watch every task to its end; give outside calls a deadline; act on the first sign of failure, staleness, idling, silence or waste; call nothing running without evidence.
- Keep others' uncommitted work: without explicit permission, never discard work (`reset --hard`, `checkout --`, `restore`, `clean`, `stash drop` or `clear`, `branch -D`, deleting untracked files), force-push or remove an active worktree.
- Rule of Two: an agent reading outside content (pages, downloads, others' files) holds at most two of that input, private data or credentials, and power to change or send things; give it explicit tool lists.
- Shared configuration (`~/.claude`, `~/.codex`, global settings) changes only with the owner's OK and a backup. No secrets in commands, logs or ledger.

## 7. State and recovery
- State lives in files (the ledger, the status file, decisions in the docs), not conversation memory or a temp folder. Read the status file after a start, `/clear` or compaction; update it before context runs low or you hand over.
- Keep instructions and docs short: intent, constraints, decisions and examples, not code detail. Load specialized guidance when needed; prune obsolete, redundant or contradictory text.

## 8. The end-of-work report
- Report what is verified (with evidence), remains, is blocked (and why) or waits on the owner, review findings, residual risks and the next action. Never present partial work or a placeholder as complete, invent percentages, or imply work continues after you stop unless a running mechanism does it.
