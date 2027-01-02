// Findings ("intel"): one small markdown file per finding, organized by WHAT it is.
//   intel/<type>/<name>--<login>-<stamp>.md
// with a header between --- lines.
import fs from 'node:fs';
import path from 'node:path';
import { TASK_ID, groupOf, workerOf } from '../../dashboard/lib/state.js';
import { ROOT, config, currentWorker, die, git, rel } from './common.mjs';

const INTEL_DIR = path.join(ROOT, 'intel');
export const INTEL_STATUSES = ['verified', 'untested', 'dead'];
export const PLACEHOLDER = '_(fill in)_';
const ID = /^([a-z0-9][a-z0-9-]*):([A-Za-z0-9@._-]+)$/;

export function safeName(name) {
  return String(name).replace(/[^A-Za-z0-9@._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

export function intelPath(type, name, login, when) {
  return path.join(INTEL_DIR, type, `${name}--${login}-${when}.md`);
}

export function parseIntel(text) {
  const clean = text.replace(/\r/g, '');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(clean);
  const head = {};
  for (const line of m ? m[1].split('\n') : []) {
    const pair = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (pair) head[pair[1]] = pair[2].trim();
  }
  const list = (v) => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== 'none');
  return {
    id: head.id ?? '',
    type: ID.exec(head.id ?? '')?.[1] ?? '',
    from: list(head.from),
    leads_to: list(head.leads_to),
    found_in: head.found_in ?? '',
    status: head.status ?? '',
    by: head.by ?? '',
    text: clean,
  };
}

export function readIntel(file) {
  if (!fs.existsSync(file)) die(`no such file: ${file}`);
  return { file, path: rel(file), ...parseIntel(fs.readFileSync(file, 'utf8')) };
}

/** What stops a finding from being published (empty list = ready). */
export function problemsWith(item, { intelTypes } = config()) {
  const problems = [];
  if (!ID.test(item.id)) problems.push('id must look like type:name, e.g. endpoint:orders-v2');
  else if (!intelTypes.includes(item.type)) problems.push(`type "${item.type}" must be one of: ${intelTypes.join(', ')}`);
  if (!INTEL_STATUSES.includes(item.status)) problems.push(`status must be one of: ${INTEL_STATUSES.join(', ')}`);
  if (!TASK_ID.test(item.found_in)) problems.push('found_in must be the task id, e.g. backend/rate-limits');
  if (item.text.includes(PLACEHOLDER)) problems.push(`still has "${PLACEHOLDER}" placeholders (write "none" if there is nothing to say)`);
  if (/^(<{7}|>{7}) /m.test(item.text)) problems.push('still has conflict markers from git');
  return problems;
}

export function requireReady(item) {
  const problems = problemsWith(item);
  if (problems.length) die(`${item.path} is not ready:\n  - ${problems.join('\n  - ')}`);
  return item;
}

export function allIntel() {
  if (!fs.existsSync(INTEL_DIR)) return [];
  return fs
    .readdirSync(INTEL_DIR, { recursive: true })
    .filter((name) => name.endsWith('.md'))
    .map((name) => readIntel(path.join(INTEL_DIR, name)))
    .sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
}

/** Look up the first announcement, even while the file's header is being edited. */
export function announcedIn(state) {
  const posts = state.events.filter((e) => e.status === 'FOUND' && e.url);
  return (item) => posts.find((e) => e.url.endsWith(`/${item.path}`));
}

/** Each worker checks in its own drafts and edits. Only drafts need a FOUND post. */
export function checkpointIntel(state, login) {
  const announced = announcedIn(state);
  const edited = new Set(git(['diff', '--name-only', '--diff-filter=M', '-z', 'HEAD', '--', 'intel']).split('\0'));
  const mine = new RegExp(`--${login}-\\d{8}T\\d{4}\\.md$`, 'i');
  const worker = currentWorker();
  const findings = [];
  const updates = [];
  for (const it of allIntel()) {
    if (!mine.test(it.path)) continue;
    const post = announced(it);
    if (workerOf(post?.as ?? it.by) !== worker) continue;
    if (!post) findings.push(requireReady(it));
    else if (edited.has(it.path)) updates.push(requireReady(it));
  }
  return { findings, updates };
}

export function foundLine(as, item, url) {
  return `[${as}] ${item.found_in} | FOUND | ${item.id} | ${item.status} | ${url}`;
}

/** A Mermaid graph of how findings connect. */
export function intelGraph(items) {
  const nodes = new Map();
  const node = (label) => {
    if (!nodes.has(label)) nodes.set(label, `n${nodes.size + 1}`);
    return nodes.get(label);
  };
  const edges = new Set();
  for (const it of items) {
    const self = node(it.id);
    for (const source of it.from) edges.add(`  ${node(source)} --> ${self}`);
    for (const target of it.leads_to) edges.add(`  ${self} --> ${node(target)}`);
  }
  const labels = [...nodes].map(([label, id]) => `  ${id}["${label.replace(/"/g, "'")}"]`);
  return ['flowchart LR', ...labels, ...edges].join('\n');
}

export const line = (it) => {
  const links = [it.from.length && `from ${it.from.join(', ')}`, it.leads_to.length && `leads to ${it.leads_to.join(', ')}`];
  return `${it.id.padEnd(36)} ${it.status.padEnd(9)} ${groupOf(it.found_in).padEnd(10)} ${links.filter(Boolean).join(' · ')}\n  ${it.path}`;
};
