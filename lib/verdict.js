// A reviewer's verdict as a file (WP-5/R6): schemas/review-verdict.schema.json describes it, so
// `codex exec --output-schema` and `claude -p --json-schema` can produce it; this is wl's own check
// of such a file, with no dependency. Keep the two in step (tests/review29-review-schema.test.js).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WlError } from './errors.js';

export const VERDICTS = ['Yes', 'No'];
export const SEVERITIES = ['P1', 'P2', 'P3'];
const TOP = ['verdict', 'tree', 'findings'];
const FINDING = ['severity', 'file', 'line', 'summary', 'repro'];
const MAX_BYTES = 4 * 1024 * 1024;
const WHYS_SHOWN = 5;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => { const s = JSON.stringify(v) ?? String(v); return s.length > 40 ? `${s.slice(0, 39)}…` : s; };
const oneOf = (list) => `${list.slice(0, -1).map((x) => `"${x}"`).join(', ')} or "${list.at(-1)}"`;

/** Why `v` (parsed JSON) is not a verdict the schema allows: a list of reasons, empty when it is one. */
export function verdictProblems(v) {
  if (!isObject(v)) return ['it must be a JSON object with verdict, tree and findings'];
  const why = [];
  const extra = (obj, known, at) => { for (const k of Object.keys(obj)) if (!known.includes(k)) why.push(`${at}${show(k)} is not in the schema`); };
  const text = (obj, k, at, { blank = false } = {}) => {
    if (!Object.hasOwn(obj, k)) why.push(`${at}${k} is missing`);
    else if (typeof obj[k] !== 'string') why.push(`${at}${k} must be text (it is ${show(obj[k])})`);
    else if (!blank && !obj[k].trim()) why.push(`${at}${k} is empty`);
  };
  const among = (obj, k, at, list) => {
    if (!Object.hasOwn(obj, k)) why.push(`${at}${k} is missing`);
    else if (!list.includes(obj[k])) why.push(`${at}${k} must be ${oneOf(list)} (it is ${show(obj[k])})`);
  };
  among(v, 'verdict', '', VERDICTS);
  text(v, 'tree', '');
  if (!Object.hasOwn(v, 'findings')) why.push('findings is missing');
  else if (!Array.isArray(v.findings)) why.push('findings must be a list (empty for none)');
  else {
    v.findings.forEach((f, i) => {
      const at = `findings[${i}].`;
      if (!isObject(f)) { why.push(`findings[${i}] must be an object`); return; }
      among(f, 'severity', at, SEVERITIES);
      text(f, 'file', at);
      if (!Object.hasOwn(f, 'line')) why.push(`${at}line is missing`);
      else if (f.line !== null && !Number.isInteger(f.line)) why.push(`${at}line must be a whole number or null (it is ${show(f.line)})`);
      text(f, 'summary', at);
      text(f, 'repro', at, { blank: true });
      extra(f, FINDING, at);
    });
  }
  extra(v, TOP, '');
  return why;
}

/**
 * The verdict file at `where` (relative to `cwd`), read and checked: {verdict, tree, findings: {P1, P2, P3},
 * artifact: {path, sha}}. Throws, saying why, where there is no such file or it is not a verdict.
 */
export function readVerdict(where, cwd = process.cwd()) {
  const file = path.resolve(cwd, String(where));
  let buf;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new WlError(`the verdict file ${file} is not a file`);
    if (st.size > MAX_BYTES) throw new WlError(`the verdict file ${file} is over ${MAX_BYTES / 1024 / 1024} MiB: not a verdict`);
    buf = fs.readFileSync(file);
  } catch (e) {
    if (e instanceof WlError) throw e;
    throw new WlError(`no verdict file at ${file}${e?.code && e.code !== 'ENOENT' ? ` that wl can read (${e.code})` : ''}`);
  }
  const hint = 'schemas/review-verdict.schema.json describes it';
  let v;
  try { v = JSON.parse(buf.toString('utf8')); } catch (e) {
    throw new WlError(`the verdict file ${file} is not JSON (${String(e.message).slice(0, 100)}); ${hint}`);
  }
  const why = verdictProblems(v);
  if (why.length) {
    const more = why.length > WHYS_SHOWN ? `; and ${why.length - WHYS_SHOWN} more` : '';
    throw new WlError(`the verdict file ${file} is not a valid verdict: ${why.slice(0, WHYS_SHOWN).join('; ')}${more} (${hint})`);
  }
  const findings = Object.fromEntries(SEVERITIES.map((s) => [s, v.findings.filter((f) => f.severity === s).length]));
  return { verdict: v.verdict, tree: v.tree.trim(), findings, artifact: { path: file, sha: crypto.createHash('sha256').update(buf).digest('hex') } };
}

/** Counts by severity as text: "1 P1, 2 P2, 0 P3". */
export const findingsText = (f) => SEVERITIES.map((s) => `${f?.[s] ?? 0} ${s}`).join(', ');
