#!/usr/bin/env bash
# install.sh --project DIR | --user | --uninstall (--project DIR | --user)
#
#   --project DIR  merge the wl hooks into DIR/.claude/settings.local.json
#   --user         sync the plugin's copies first and check them (scripts/sync-plugin.mjs, then its
#                  --check: if either fails, nothing else is done), then link ~/.claude/CLAUDE.md
#                  and ~/.codex/AGENTS.md to rules/engineering.md and enable the agent-ledger plugin at
#                  user scope
#   always         link ~/.local/bin/wl to bin/wl
#   --uninstall    reverse the same step (only removes what is ours)
#
# Idempotent. Anything it replaces is first copied to
# ~/.claude/backups/agent-ledger-<date>/ (listed in manifest.txt there).
# WL_INSTALL_SKIP_CLAUDE=1 skips the plugin's sync and the `claude plugin` calls (tests).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WL="$ROOT/bin/wl"
RULES="$ROOT/rules/engineering.md"
BACKUP="$HOME/.claude/backups/agent-ledger-$(date +%Y-%m-%d)"

usage() {
  echo "usage: install.sh --project DIR | --user | --uninstall (--project DIR | --user)" >&2
  exit 2
}
say() { echo "agent-ledger: $*"; }

relname() {
  case "$1" in
    "$HOME"/*) echo "home/${1#"$HOME"/}" ;;
    *) echo "abs$1" ;;
  esac
}

# Copy a file (or a link, as a link) into today's backup. A second, different
# version on the same day gets its own timestamped copy; nothing is overwritten.
backup() {
  local f="$1" dest
  [ -e "$f" ] || [ -L "$f" ] || return 0
  dest="$BACKUP/$(relname "$f")"
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    if [ ! -L "$f" ] && [ ! -L "$dest" ] && cmp -s "$f" "$dest"; then return 0; fi
    dest="$dest.$(date +%H%M%S).$$"
  fi
  mkdir -p "$(dirname "$dest")"
  cp -P "$f" "$dest"
  echo "$f -> $dest" >> "$BACKUP/manifest.txt"
  say "backed up $f"
}

link() {
  local target="$1" name="$2"
  if [ -L "$name" ] && [ "$(readlink "$name")" = "$target" ]; then return 0; fi
  backup "$name"
  mkdir -p "$(dirname "$name")"
  rm -f "$name"
  ln -s "$target" "$name"
  say "linked $name -> $target"
}

# The most recent backup of a path (by modification time, across all days), or nothing.
newest_backup() {
  node -e '
    const fs = require("fs"), path = require("path");
    const [home, rel] = process.argv.slice(1);
    const root = path.join(home, ".claude", "backups");
    let best = null;
    for (const d of fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n.startsWith("agent-ledger-")) : []) {
      const dir = path.join(root, d, path.dirname(rel)), base = path.basename(rel);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (f !== base && !f.startsWith(base + ".")) continue;
        const p = path.join(dir, f), t = fs.lstatSync(p, { bigint: true }).mtimeNs;
        if (!best || t > best.t) best = { p, t };
      }
    }
    if (best) process.stdout.write(best.p);
  ' "$HOME" "$1"
}

# Remove our link and put back the newest backup of what was there before.
unlink_ours() {
  local target="$1" name="$2" b
  if [ -L "$name" ] && [ "$(readlink "$name")" = "$target" ]; then
    rm -f "$name"
    say "removed $name"
    b="$(newest_backup "$(relname "$name")")"
    if [ -n "$b" ]; then
      cp -P "$b" "$name"
      say "restored $name from $b"
    fi
  fi
}

# The plugin's copies, synced before --user changes anything else (WP-5/R42): a sync that fails says
# why on stderr, and the install stops with nothing half applied. Then checked, right after (WP-5/R46,
# the owner's A-114: one sync at a time): a copy that doesn't match its sources (a source changed, or
# another sync ran, meanwhile) stops the install too, saying what differs. Skipped with the plugin step.
plugin_sync() {
  if [ "${WL_INSTALL_SKIP_CLAUDE:-}" = "1" ]; then
    return 0
  fi
  node "$ROOT/scripts/sync-plugin.mjs" > /dev/null
  local check
  if ! check="$(node "$ROOT/scripts/sync-plugin.mjs" --check 2>&1)"; then
    printf '%s\n' "$check" >&2
    echo "agent-ledger: the plugin doesn't match its sources after the sync (one sync at a time): nothing installed" >&2
    exit 1
  fi
}

plugin_step() {
  if [ "${WL_INSTALL_SKIP_CLAUDE:-}" = "1" ]; then
    say "plugin: skipped (WL_INSTALL_SKIP_CLAUDE=1)"
    return 0
  fi
  if [ "$1" = "enable" ]; then
    claude plugin marketplace add "$ROOT"
    claude plugin install agent-ledger@agent-ledger --scope user
  else
    claude plugin disable agent-ledger@agent-ledger --scope user || true
    claude plugin marketplace remove agent-ledger || true
  fi
}

MODE=install
TARGET=""
DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project) [ $# -ge 2 ] || usage; TARGET=project; DIR="$2"; shift 2 ;;
    --user) TARGET=user; shift ;;
    --uninstall) MODE=uninstall; shift ;;
    *) usage ;;
  esac
done
[ -n "$TARGET" ] || usage
command -v node > /dev/null || { echo "agent-ledger: node 22 or newer is needed on PATH" >&2; exit 1; }

if [ "$TARGET" = project ]; then
  [ -d "$DIR" ] || { echo "agent-ledger: no directory $DIR" >&2; exit 1; }
  DIR="$(cd "$DIR" && pwd -P)"
  SETTINGS="$DIR/.claude/settings.local.json"
fi

if [ "$MODE" = install ]; then
  if [ "$TARGET" = project ]; then
    backup "$SETTINGS"
    node "$ROOT/scripts/settings-hooks.mjs" add "$SETTINGS" "$WL"
    say "wl hooks in $SETTINGS"
  else
    plugin_sync
    link "$RULES" "$HOME/.claude/CLAUDE.md"
    link "$RULES" "$HOME/.codex/AGENTS.md"
    plugin_step enable
  fi
  link "$WL" "$HOME/.local/bin/wl"
else
  if [ "$TARGET" = project ]; then
    if [ -f "$SETTINGS" ]; then
      backup "$SETTINGS"
      node "$ROOT/scripts/settings-hooks.mjs" remove "$SETTINGS"
      say "wl hooks removed from $SETTINGS"
    fi
  else
    unlink_ours "$RULES" "$HOME/.claude/CLAUDE.md"
    unlink_ours "$RULES" "$HOME/.codex/AGENTS.md"
    plugin_step disable
  fi
  unlink_ours "$WL" "$HOME/.local/bin/wl"
fi
