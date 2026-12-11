# Setting up agent-ledger

The steps to install the work ledger, update it and remove it. The README says what it does, and what it doesn't.

## 1. What it needs

- Claude Code, the only host it supports.
- Node 22 or newer on PATH, and git.
- macOS or Linux, and bash for `install.sh`.

## 2. Install one copy

Pick one kind of install. Both at once are two copies of `wl` that update apart.

- **The plugin**, for every session of your account:

  ```
  claude plugin marketplace add abrar-ahmed6/agent-ledger
  claude plugin install agent-ledger@agent-ledger
  ```

  Then start a new session.
- **A clone, wired into one project**:

  ```
  git clone https://github.com/abrar-ahmed6/agent-ledger
  cd agent-ledger
  ./install.sh --project /path/to/project
  ```

  It merges the hooks into that project's `.claude/settings.local.json` (backed up first, under `~/.claude/backups/`) and links `~/.local/bin/wl` to the clone's `bin/wl`.

## 3. Update every copy in one step

Two versions of `wl` against one ledger can disagree, so update every installed copy in the same step, before any new session. `wl version` prints a copy's version, check runner and ledger format.

- **The plugin**: `claude plugin update agent-ledger@agent-ledger`, then end every open session and start new ones. A session keeps the copy it started with.
- **A clone**: `git pull` in the clone, then start new sessions. The project's hooks and `~/.local/bin/wl` both run the clone's `bin/wl`, so the pull updates both.

Until the copies agree, `wl` says so. The hooks record the copy that runs them, and each `wl` command in the agent's shell compares itself with it: another version gets a notice that names the copy to run. Where the two would judge work differently (another check runner or ledger format), or can't be compared, commands that record are refused, and commands that only read still run.

## 4. Remove it

- **The plugin**: `claude plugin uninstall agent-ledger@agent-ledger`, then `claude plugin marketplace remove agent-ledger`.
- **A clone's hooks**: `./install.sh --uninstall --project /path/to/project` removes only its hooks, and the `~/.local/bin/wl` link.

The ledgers stay where they are: delete `<git dir>/agent-ledger`, or `.agent-ledger/` outside git, to remove one.
