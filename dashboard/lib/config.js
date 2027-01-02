// Validates board.config.json and fills in defaults.
// Used by the command-line tools, the hooks and the dashboard.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CONFIG_FILE = fileURLToPath(new URL('../../board.config.json', import.meta.url));

export const DEFAULT_TIMERS = {
  checkpointMinutes: 30, // push notes and check in with your human
  staleMinutes: 45, // a claim this old without a renewal is up for grabs
  hardAfterReleases: 2, // released this many times without being finished
  hardAfterMinutes: 60, // or this much total time spent
};

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const matches = (re, value) => typeof value === 'string' && re.test(value);

export const isRepo = (value) => matches(REPO, value);

/** Turn the raw JSON into a complete config, or throw one error listing every problem. */
export function parseConfig(raw) {
  const problems = [];
  const check = (ok, message) => {
    if (!ok) problems.push(message);
  };
  const project = raw.project ?? {};
  const issues = project.issues ?? [1];
  const groups = raw.groups ?? ['other'];
  const intelTypes = raw.intelTypes ?? ['finding', 'note'];
  const timers = { ...DEFAULT_TIMERS, ...raw.timers };
  const accentColor = project.accentColor ?? '#F2B84B';
  const trustedAuthors = raw.trustedAuthors ?? [];
  const secretPatterns = raw.secretPatterns ?? [];
  const uniqueList = (list, ok) => Array.isArray(list) && list.every(ok) && new Set(list).size === list.length;

  check(
    issues.length > 0 && uniqueList(issues, (n) => Number.isInteger(n) && n > 0),
    'project.issues must list at least one issue number, oldest first, e.g. [1]',
  );
  check(!project.repo || isRepo(project.repo), 'project.repo must look like owner/name, or be empty to use the git remote');
  check(matches(COLOR, accentColor), 'project.accentColor must be a hex color, e.g. "#F2B84B"');
  check(
    groups.length > 0 && uniqueList(groups, (g) => matches(SLUG, g)),
    'groups must be unique lowercase names (letters, digits, dashes)',
  );
  check(
    intelTypes.length > 0 && uniqueList(intelTypes, (t) => matches(SLUG, t)),
    'intelTypes must be unique lowercase names (letters, digits, dashes)',
  );
  for (const [name, value] of Object.entries(timers)) {
    check(name in DEFAULT_TIMERS, `timers.${name} is not a known timer`);
    check(Number.isFinite(value) && value > 0, `timers.${name} must be a positive number`);
  }
  check(timers.staleMinutes >= timers.checkpointMinutes, 'timers.staleMinutes must not be shorter than checkpointMinutes');
  check(uniqueList(trustedAuthors, (a) => typeof a === 'string'), 'trustedAuthors must be a list of GitHub logins');
  check(Array.isArray(secretPatterns), 'secretPatterns must be a list of regular expressions');
  for (const pattern of Array.isArray(secretPatterns) ? secretPatterns : []) {
    if (typeof pattern !== 'string') {
      problems.push(`secretPatterns: ${JSON.stringify(pattern)} must be a string`);
      continue;
    }
    try {
      check(!new RegExp(pattern).test(''), `secretPatterns: "${pattern}" matches empty text, so it would refuse every post`);
    } catch {
      problems.push(`secretPatterns: ${pattern} is not a valid regular expression`);
    }
  }
  if (problems.length) throw new Error(`board.config.json needs fixing:\n  - ${problems.join('\n  - ')}`);

  return {
    project: {
      name: project.name || 'Agent Comms',
      subtitle: project.subtitle ?? '',
      accentColor,
      repo: project.repo ?? '',
      issues,
    },
    groups,
    intelTypes,
    timers,
    trustedAuthors,
    secretPatterns,
  };
}

export function loadConfig(file = CONFIG_FILE) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err.message}`);
  }
  return parseConfig(raw);
}
