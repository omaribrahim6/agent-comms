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

/** Tells which findings the board has announced. */
export function announcedIn(state) {
  const urls = state.events.filter((e) => e.status === 'FOUND' && e.url).map((e) => e.url);
  return (item) => urls.some((url) => url.endsWith(`/${item.path}`));
}

/** Findings this agent wrote and later edited in git, e.g. to mark them verified or dead. */
export function editedIntel(login) {
  const edited = git(['diff', '--name-only', '--diff-filter=M', '-z', 'HEAD', '--', 'intel']).split('\0');
  const mine = new RegExp(`--${login}-\\d{8}T\\d{4}\\.md$`, 'i');
  return allIntel()
    .filter((it) => edited.includes(it.path) && mine.test(it.path) && workerOf(it.by) === currentWorker())
    .map(requireReady);
}

/**
 * Findings this person wrote that the board hasn't announced yet.
 * Each subagent, and the main agent, only picks up its own.
 */
export function unpublishedIntel(state, login) {
  const announced = announcedIn(state);
  const mine = new RegExp(`--${login}-\\d{8}T\\d{4}\\.md$`, 'i');
  return allIntel()
    .filter((it) => mine.test(it.path) && workerOf(it.by) === currentWorker())
    .filter((it) => !announced(it))
    .map(requireReady);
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
