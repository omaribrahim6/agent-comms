// The board's rules: how a post is written, and who holds what.
// The command-line tools, the hooks and the dashboard all call this file, so they always agree.
//
// A post's FIRST line looks like:
//   [Alex's Claude] backend/rate-limits | OPEN | https://github.com/.../notes.md
// Anything else in the issue is ordinary conversation and is ignored here.
import { DEFAULT_TIMERS } from './config.js';

export const STATUSES = ['CLAIMED', 'CONTINUING', 'OPEN', 'DONE', 'FOUND', 'STUCK', 'REVERSED'];

const ID = '[a-z0-9][a-z0-9-]*\\/[a-z0-9][a-z0-9._-]*';
export const TASK_ID = new RegExp(`^${ID}$`);
const LINE = new RegExp(`^\\[([^\\]\\n]{1,80})\\]\\s+(${ID})\\s*\\|\\s*(${STATUSES.join('|')})\\s*(?:\\|\\s*(.*))?$`);
// Notes files are named <YYYYMMDDTHHMMSS>-<github login>.md (older ones have no seconds).
// The logins of managed users have an underscore: alex_acme.
const NOTES_NAME = /(?:^|\/)(\d{8}T\d{4,6})-([\w-]+)\.md(?:[#?].*)?$/;
const INTEL_ID = /^([a-z0-9][a-z0-9-]*):(?!\/\/)(\S+)$/;

/** Parse a post body. Returns null when the first line isn't a board line. */
export function parseLine(body) {
  const first = String(body ?? '').replace(/\r/g, '').split('\n')[0].trim();
  const m = LINE.exec(first);
  if (!m) return null;
  const fields = m[4] ? m[4].split('|').map((s) => s.trim()).filter(Boolean) : [];
  return { as: m[1].trim(), task: m[2], status: m[3], fields, line: first };
}

/** "Alex's Claude #2" -> "Alex" */
export function humanName(as) {
  const i = as.indexOf("'s ");
  return (i > 0 ? as.slice(0, i) : as).trim();
}

/** The worker number in a prefix or a "by:" line: "Alex's Claude #3 (@alex)" -> "3". */
export function workerOf(as) {
  return /#(\d{1,3})(?:\s*\(@[^)]*\))?\s*$/.exec(String(as ?? ''))?.[1] ?? null;
}

export function groupOf(task) {
  return task.split('/')[0];
}

/** The GitHub login of whoever wrote a notes file, from its URL or path. */
export function notesAuthor(urlOrPath) {
  const m = NOTES_NAME.exec(String(urlOrPath).replace(/\\/g, '/'));
  return m ? m[2] : null;
}

function firstUrl(fields) {
  for (const f of fields) {
    if (/^built-on:/i.test(f)) continue;
    const m = /https?:\/\/\S+/.exec(f);
    if (m) return m[0];
  }
  return null;
}

function builtOn(fields) {
  return fields.flatMap((f) => {
    const m = /^built-on:\s*(.+)$/i.exec(f);
    return m ? m[1].split(/[,\s]+/).filter(Boolean) : [];
  });
}

const minutes = (ms) => Math.max(0, Math.round(ms / 60000));
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Replay the comments into the current board.
 * comments: [{ id, login, created_at, body, url? }], from one issue or several.
 * GitHub gives every comment a higher id than the ones before it, across issues too,
 * so sorting by id both settles claim races and stitches a rolled-over board together.
 */
export function buildState(comments, { now = Date.now(), timers } = {}) {
  const { checkpointMinutes, staleMinutes, hardAfterReleases, hardAfterMinutes } = { ...DEFAULT_TIMERS, ...timers };
  const staleMs = staleMinutes * 60000;
  const tasks = new Map();
  const people = new Map();
  const events = [];
  const credited = new Set(); // findings that were counted, by id and by file

  const person = (login, as) => {
    const key = login.toLowerCase();
    let p = people.get(key);
    if (!p) {
      p = { login, name: login, done: 0, assists: 0, findings: 0, holding: 0 };
      people.set(key, p);
    }
    if (as) p.name = humanName(as);
    return p;
  };

  const getTask = (id) => {
    let t = tasks.get(id);
    if (!t) {
      t = {
        id,
        group: groupOf(id),
        state: 'open', // open | claimed | done
        holder: null, // GitHub login
        holderName: null,
        holderAs: null, // the exact prefix that holds it, e.g. "Alex's Claude #3"
        claimedAt: null, // last CLAIMED or CONTINUING by the holder
        stretchStart: null, // when the holder's current stretch began
        spentMinutes: 0, // finished stretches, everyone together
        releases: 0, // times handed back with OPEN
        notes: null, // latest notes link
        stuck: null, // { at, text }
        doneBy: null,
        doneByName: null,
        doneAt: null,
        assistedBy: [], // logins credited when it was finished
        findings: 0,
      };
      tasks.set(id, t);
    }
    return t;
  };

  // Time after a claim went stale isn't time spent.
  const stretch = (t, until) => (t.stretchStart == null ? 0 : minutes(Math.min(until, t.claimedAt + staleMs) - t.stretchStart));
  const closeStretch = (t, until) => {
    t.spentMinutes += stretch(t, until);
    t.stretchStart = null;
  };
  const letGo = (t) => Object.assign(t, { holder: null, holderName: null, holderAs: null, claimedAt: null, stretchStart: null, stuck: null });

  const isFresh = (t, at) => !!t.holder && at <= t.claimedAt + staleMs;
  // Your own agents share a login, so the worker number tells whether another of them took the task over.
  const otherWorkerHolds = (t, { at, as }) => isFresh(t, at) && workerOf(t.holderAs) !== workerOf(as);

  // Each rule returns why the post doesn't count, or nothing when it does.
  const rules = {
    CLAIMED(t, { login, who, at, as }) {
      if (t.state === 'done') return 'already done';
      // Two sessions can have the same login and prefix, so this refuses your own fresh claim too. CONTINUING renews it.
      if (isFresh(t, at)) return `held by ${t.holderAs}`;
      closeStretch(t, at);
      if (!same(t.holder, login)) Object.assign(t, { holder: login, holderName: who.name });
      Object.assign(t, { holderAs: as, state: 'claimed', claimedAt: at, stretchStart: at, stuck: null });
    },
    CONTINUING(t, { login, at, as, url }) {
      if (!same(t.holder, login)) return 'not the holder';
      closeStretch(t, at);
      // A handover between your own agents keeps the claim.
      Object.assign(t, { stretchStart: at, claimedAt: at, holderAs: as, notes: url ?? t.notes, stuck: null });
    },
    OPEN(t, { login, at, as, url }) {
      if (!same(t.holder, login)) return 'not the holder';
      if (otherWorkerHolds(t, { at, as })) return `held by ${t.holderAs}`;
      closeStretch(t, at);
      t.releases += 1;
      t.notes = url ?? t.notes;
      t.state = 'open';
      letGo(t);
    },
    DONE(t, { login, who, at, as, url, fields }) {
      if (t.state === 'done') return 'already done';
      if ((isFresh(t, at) && !same(t.holder, login)) || otherWorkerHolds(t, { at, as })) return `held by ${t.holderAs}`;
      closeStretch(t, at);
      letGo(t);
      Object.assign(t, { state: 'done', doneBy: login, doneByName: who.name, doneAt: at, notes: url ?? t.notes, assistedBy: [] });
      who.done += 1;
      for (const link of builtOn(fields)) {
        const author = notesAuthor(link);
        if (!author || same(author, login) || t.assistedBy.some((a) => same(a, author))) continue;
        t.assistedBy.push(author);
        person(author).assists += 1;
      }
    },
    REVERSED(t) {
      if (t.state !== 'done') return 'not done';
      person(t.doneBy).done -= 1;
      for (const author of t.assistedBy) person(author).assists -= 1;
      Object.assign(t, { state: 'open', doneBy: null, doneByName: null, doneAt: null, assistedBy: [] });
    },
    FOUND(t, { login, who, url, intel }) {
      // Announcing a finding again, e.g. after an edit, links the same file at another commit.
      const keys = [intel && `${login.toLowerCase()} ${intel}`, url?.replace(/\/blob\/[^/]+\//, '/blob/')].filter(Boolean);
      const again = keys.some((key) => credited.has(key));
      for (const key of keys) credited.add(key);
      if (again) return;
      who.findings += 1;
      t.findings += 1;
    },
    STUCK(t, { login, at, as, fields }) {
      if (!same(t.holder, login)) return 'not the holder';
      if (otherWorkerHolds(t, { at, as })) return `held by ${t.holderAs}`;
      t.stuck = { at, text: fields.join(' | ') };
    },
  };

  for (const c of [...comments].sort((a, b) => a.id - b.id)) {
    const p = parseLine(c.body);
    if (!p) continue;
    const at = Date.parse(c.created_at);
    const who = person(c.login, p.as);
    const url = firstUrl(p.fields);
    const task = getTask(p.task);
    const { holder: heldBy, holderAs: heldByAs } = task;
    const intel = p.status === 'FOUND' ? p.fields.find((f) => INTEL_ID.test(f)) ?? null : null;
    const refused = rules[p.status](task, { login: c.login, who, at, as: p.as, url, intel, fields: p.fields }) ?? null;
    events.push({
      id: c.id,
      at,
      login: c.login,
      as: p.as,
      task: p.task,
      heldBy, // the holder's login just before this post
      heldByAs, // and the prefix it was held under
      status: p.status,
      accepted: !refused,
      refused,
      intel,
      url,
      postUrl: c.url ?? null,
      line: p.line,
    });
  }

  // A task exists once a post about it has counted, so a refused post never creates one.
  const known = new Set(events.filter((e) => e.accepted).map((e) => e.task));
  const taskList = [...tasks.values()].filter((t) => known.has(t.id)).sort((a, b) => a.id.localeCompare(b.id));
  for (const t of taskList) {
    const age = t.holder ? now - t.claimedAt : null;
    t.claimMinutes = t.holder ? minutes(age) : null;
    t.overdue = t.holder ? age > checkpointMinutes * 60000 : false;
    t.stale = t.holder ? age > staleMs : false;
    t.totalMinutes = t.spentMinutes + stretch(t, now);
    t.hard = t.state !== 'done' && (t.releases >= hardAfterReleases || t.totalMinutes >= hardAfterMinutes);
    if (t.holder) person(t.holder).holding += 1;
    delete t.stretchStart;
  }
  const peopleList = [...people.values()].sort(
    (a, b) => b.done - a.done || b.assists - a.assists || b.findings - a.findings || a.name.localeCompare(b.name),
  );
  return { generatedAt: now, tasks: taskList, people: peopleList, events };
}

/**
 * What the dashboard may show: status, holders, counts and links into GitHub.
 * Finding names and the text of STUCK and REVERSED posts stay in the repo.
 */
export function publicState(state, { recent = 60, history = 10 } = {}) {
  const accepted = state.events.filter((e) => e.accepted);
  const historyOf = (id) =>
    accepted
      .filter((e) => e.task === id)
      .slice(-history)
      .reverse()
      .map(({ at, as, status, postUrl }) => ({ at, as, status, postUrl }));
  return {
    generatedAt: state.generatedAt,
    tasks: state.tasks.map((t) => ({
      id: t.id,
      group: t.group,
      state: t.state,
      holderAs: t.holderAs,
      claimMinutes: t.claimMinutes,
      overdue: t.overdue,
      stale: t.stale,
      totalMinutes: t.totalMinutes,
      releases: t.releases,
      hard: t.hard,
      stuck: !!t.stuck,
      doneByName: t.doneByName,
      doneAt: t.doneAt,
      findings: t.findings,
      notes: t.notes,
      history: historyOf(t.id),
    })),
    people: state.people.map(({ name, done, assists, findings, holding }) => ({ name, done, assists, findings, holding })),
    events: accepted
      .slice(-recent)
      .reverse()
      .map(({ at, as, task, status, postUrl }) => ({ at, as, task, status, postUrl })),
  };
}
