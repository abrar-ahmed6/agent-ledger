#!/usr/bin/env node
// settings-hooks.mjs add|remove <settings.json> <path to bin/wl>
// Adds (or removes) the nine wl hooks in a Claude Code settings file, leaving
// every other setting and hook as it was. Re-running "add" changes nothing.
import fs from 'node:fs';
import path from 'node:path';

const [, , op, file, wl] = process.argv;
if (!['add', 'remove'].includes(op) || !file || (op === 'add' && !wl)) {
  console.error('usage: settings-hooks.mjs add|remove <settings.json> <path to bin/wl>');
  process.exit(2);
}
const EVENTS = [
  ['SessionStart', null, 'session-start', 10],
  ['UserPromptSubmit', null, 'prompt', 10],
  ['PostToolUse', 'AskUserQuestion', 'answer', 10],
  ['Stop', null, 'stop', 30],
  ['InstructionsLoaded', null, 'instructions', 10], // log only (WP-4/R9)
  ['ConfigChange', null, 'config-change', 10], // log only (WP-5/R10)
  ['SubagentStop', null, 'subagent-stop', 10], // a subagent's uncommitted files, held once (WP-8/R2; the empty-report hold was cut in WP-10/R18)
  ['PreToolUse', 'Edit|Write|NotebookEdit', 'pre-tool-use', 10], // denies an edit in the ledger folder or of a persistence path, nothing else; no onFailure (WP-8/R2)
  ['StopFailure', null, 'stop-failure', 10], // log only (WP-8/R2)
];
// The Stop hook runs the guard beside bin/wl, which runs `wl hook stop` and blocks when wl itself
// can't run (WP-3/R2). A Stop entry from before the guard (`wl hook stop`) is still ours: replaced.
const command = (sub) => (sub === 'stop' ? `"${path.join(path.dirname(wl), 'wl-stop-guard')}"` : `"${wl}" hook ${sub}`);
const ours = (h) => typeof h?.command === 'string'
  && (/\/bin\/wl"? hook (session-start|prompt|answer|stop|instructions|config-change|subagent-stop|pre-tool-use|stop-failure)\b/.test(h.command) || /\/bin\/wl-stop-guard"?\s*$/.test(h.command));

let s = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8');
  try {
    s = raw.trim() ? JSON.parse(raw) : {};
  } catch (e) {
    console.error(`${file} is not valid JSON (${e.message}); not changed`);
    process.exit(1);
  }
}
s.hooks ??= {};
for (const [ev, matcher, sub, timeout] of EVENTS) {
  const groups = (s.hooks[ev] ?? [])
    .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !ours(h)) }))
    .filter((g) => g.hooks.length > 0);
  if (op === 'add') {
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: command(sub), timeout }] });
  }
  if (groups.length) s.hooks[ev] = groups;
  else delete s.hooks[ev];
}
if (!Object.keys(s.hooks).length) delete s.hooks;
// write through a symlink rather than replacing it
let target = file;
try {
  if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
} catch { /* a new file */ }
fs.mkdirSync(path.dirname(target), { recursive: true });
const tmp = `${target}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
fs.renameSync(tmp, target);
