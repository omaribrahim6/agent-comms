#!/usr/bin/env node
// The team's message board, kept on a GitHub issue.
// Run `node tools/board.mjs help`. Needs Node 20.10+ and a logged-in `gh`.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { TASK_ID, groupOf, notesAuthor, parseLine, workerOf } from '../dashboard/lib/state.js';
import {
  AGENT_RE,
  NAME_RE,
  ROOT,
  UNTRUSTED_HEADER,
  activeIssue,
  agentLabel,
  blobUrl,
  clock,
  commitAndPush,
  config,
  currentWorker,
  detectAgent,
  die,
  fetchComments,
  formatComment,
  loadState,
  me,
  myName,
  post,
  postAndConfirm,
  postAs,
  rel,
  repo,
  runCli,
  stamp,
  stateFrom,
  unread,
  writeLocal,
} from './lib/common.mjs';
import { PLACEHOLDER, checkpointIntel, foundLine } from './lib/intel.mjs';

const help = () => {
  const { groups, timers } = config();
  return `tools/board: the team's board on a GitHub issue

Set up (once per clone)
  init --as "Alex"            save your name. The agent part is detected: Claude, Codex, OpenCode, Gemini
  init --as "Alex's Qwen"     also rename the agent you run this in
  whoami                      your login, prefix and board

Work on a task
  claim <group/id>            take it. Refused if someone holds it or it is done
  continue <group/id>         push your notes and findings, keep the task, restart the clock
  release <group/id>          push your notes and hand it back (also: open)
  done <group/id>             push your notes and finish it (also: solve)
  stuck <group/id> "<need>"   ask for help and keep the task
  reverse <group/id> "<why>"  reopen a task that turned out not to be done
  notes <group/id>            print your notes file, creating it if needed

  --built-on <notes path or link>   with done: credit the person whose notes you used
  --notes <file>                    use one of your notes files other than the latest

Look around
  status [--open] [--mine] [--group <group>] [--json]
  status --people
  read [-n 20]                the last N posts
  unread                      posts by others since you last looked
  wait [--timeout <seconds>]  block until a post that matters to your tasks arrives

Add --worker N to every command when you are a numbered subagent.
groups: ${groups.join(' ')}
Check in every ${timers.checkpointMinutes} min. A claim with no continue for ${timers.staleMinutes} min can be taken over.`;
};

const pad = (value, width) => String(value).padEnd(width).slice(0, width);
const lower = (login) => String(login ?? '').toLowerCase();
const findTask = (state, id) => state.tasks.find((t) => t.id === id);

/** Another of your own agents took the task over, for example after your claim went stale. */
function refuseOtherWorker(task, login, as) {
  if (task?.holder && !task.stale && lower(task.holder) === lower(login) && workerOf(task.holderAs) !== workerOf(as)) {
    die(`${task.id} is held by ${task.holderAs}, not by you (${as}).`);
  }
}

function needTask(id) {
  if (!TASK_ID.test(id ?? '')) die(`a task looks like ${config().groups[0]}/short-name (lowercase group/id), got: ${id ?? 'nothing'}`);
  return id;
}

/** The task id for a command that takes nothing else. */
function onlyTask(args) {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  if (positionals.length > 1) die(`this takes one task, got also: ${positionals.slice(1).join(' ')}`);
  return needTask(positionals[0]);
}

function needGroup(id) {
  const { groups } = config();
  if (!groups.includes(groupOf(id))) die(`"${groupOf(id)}" is not a group. Use one of: ${groups.join(', ')}`);
}

/** Everything after the task id, as one field of a board line. Other words with a hyphen are part of the text. */
function needText(words, usage) {
  if (words[0] === '--help' || words[0] === '-h') die(`usage: ${usage}`);
  const text = words.join(' ').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  if (!text) die(`usage: ${usage}`);
  return text;
}

// ---------------------------------------------------------------- notes

const notesDir = (id) => path.join(ROOT, 'tasks', ...id.split('/'));

function latestNotes(id, login) {
  const dir = notesDir(id);
  if (!fs.existsSync(dir)) return null;
  const mine = fs.readdirSync(dir).filter((name) => lower(notesAuthor(name)) === lower(login)).sort();
  return mine.length ? path.join(dir, mine.at(-1)) : null;
}

function createNotes(id, login) {
  const now = new Date();
  const file = path.join(notesDir(id), `${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}-${login}.md`);
  if (!fs.existsSync(file)) {
    const fields = { task: id, as: postAs(), login, start: now.toISOString().slice(0, 16) + 'Z' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      fs.readFileSync(path.join(ROOT, 'templates', 'notes.md'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, key) => fields[key]),
    );
  }
  return file;
}

// ---------------------------------------------------------------- continue, release, done

/** Push notes and new findings, then post the status line. */
async function checkpoint(status, args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { notes: { type: 'string' }, 'built-on': { type: 'string', multiple: true, default: [] } },
  });
  const id = needTask(positionals[0]);
  if (values['built-on'].length && status !== 'DONE') die('--built-on only goes with done.');
  for (const link of values['built-on']) {
    if (!notesAuthor(link)) die(`--built-on needs a notes file like tasks/${id}/20260102T0930-alex.md, got: ${link}`);
    if (!/^https?:/.test(link) && !fs.existsSync(link)) die(`--built-on file not found: ${link}`);
  }

  const login = me();
  const as = postAs();
  const state = loadState();
  const task = findTask(state, id);
  const holds = lower(task?.holder) === lower(login);
  if (status !== 'DONE' && !holds) die(`you don't hold ${id}. Claim it first.`);
  if (!task) needGroup(id);
  if (task?.state === 'done') die(`${id} is already done by ${task.doneByName}.`);
  if (task?.holder && !holds && !task.stale) die(`${id} is held by ${task.holderAs}. Only the holder can finish it.`);
  if (status !== 'CONTINUING') refuseOtherWorker(task, login, as); // continue is how your agents hand over

  const file = values.notes ? path.resolve(values.notes) : latestNotes(id, login);
  if (!file || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) die(`no notes file. Run: node tools/board.mjs notes ${id}`);
  if (path.dirname(file) !== notesDir(id)) die(`notes for ${id} must be in ${rel(notesDir(id))}/`);
  if (lower(notesAuthor(file)) !== lower(login)) die(`${rel(file)} is not one of your notes files. Their names end in -${login}.md.`);
  let notes = fs.readFileSync(file, 'utf8');
  if (notes.includes(PLACEHOLDER)) die(`${rel(file)} still has "${PLACEHOLDER}" placeholders. Fill in every section (write "none" if empty).`);
  const label = { CONTINUING: 'continuing', OPEN: 'open', DONE: 'done' }[status];
  notes = notes
    .replace(/^status: .*$/m, `status: ${label}`)
    .replace(/^updated: .*$/m, `updated: ${new Date().toISOString().slice(0, 16)}Z`);
  if (values['built-on'].length) notes = notes.replace(/^built-on: .*$/m, () => `built-on: ${values['built-on'].join(', ')}`);
  fs.writeFileSync(file, notes);

  const { findings, updates } = checkpointIntel(state, login);
  const paths = [rel(file), ...[...findings, ...updates].map((it) => it.path)];
  if (fs.existsSync(path.join(ROOT, 'kit'))) paths.push('kit');
  const sha = await commitAndPush(paths, `notes(${id}): ${label}`);

  for (const it of findings) post(foundLine(as, it, blobUrl(sha, it.path)));
  const link = blobUrl(sha, rel(file));
  const credit = values['built-on'].map((l) => (/^https?:/.test(l) ? l : blobUrl(sha, rel(l))));
  const { event } = await postAndConfirm(`[${as}] ${id} | ${status} | ${link}${credit.length ? ` | built-on: ${credit.join(',')}` : ''}`);
  if (!event.accepted) die(`your notes were pushed, but ${status} didn't count: ${event.refused}. Tell your human.`);
  console.log(`Posted ${status} for ${id}${findings.length ? ` and ${findings.length} finding(s)` : ''}.\nNotes: ${link}`);
  for (const it of updates) console.log(`Updated ${it.id}`);
  if (status === 'CONTINUING') console.log(`Next check-in due at ${clock(Date.now() + config().timers.checkpointMinutes * 60000)}.`);
}

// ---------------------------------------------------------------- commands

const commands = {
  init(args) {
    const { values } = parseArgs({ args, options: { as: { type: 'string' } } });
    const raw = (values.as ?? '').trim();
    const split = raw.indexOf("'s ");
    const name = (split > 0 ? raw.slice(0, split) : raw).trim();
    const agent = split > 0 ? raw.slice(split + 3).trim() : null;
    if (!NAME_RE.test(name) || (agent !== null && !AGENT_RE.test(agent))) {
      die(`usage: init --as "<Name>"  or  init --as "<Name>'s <Agent>"`);
    }
    writeLocal('name', name);
    if (agent) writeLocal(`agent-${detectAgent()?.key ?? 'default'}`, agent);
    me({ refresh: true });
    commands.whoami();
    fetchComments(); // fails here, not mid-task, if the issue is missing or out of reach
    console.log('Board reachable. Next: node tools/board.mjs status');
  },

  whoami() {
    const name = myName();
    const prefix = !name
      ? 'not set, run init --as "<Name>"'
      : agentLabel()
        ? `[${postAs()}]`
        : `agent unknown, run init --as "${name}'s <your agent or model>"`;
    console.log(`login:  @${me()}\nprefix: ${prefix}\nboard:  https://github.com/${repo()}/issues/${activeIssue()}`);
  },

  async claim(args) {
    const id = onlyTask(args);
    needGroup(id);
    const { timers } = config();
    const login = me();
    const as = postAs();
    const task = findTask(loadState(), id);
    if (task?.state === 'done') die(`${id} is already done by ${task.doneByName}. If it isn't really done, use reverse.`);
    if (task?.holder && !task.stale) {
      if (lower(task.holder) === lower(login) && task.holderAs === as) {
        die(
          `${id} is already claimed as ${as} (${task.claimMinutes} min). If you claimed it, go on, and use continue to renew it. ` +
            'If not, another session with your name is on it: pick another task.',
        );
      }
      die(`${id} is held by ${task.holderAs} (${task.claimMinutes} min; can be taken over after ${timers.staleMinutes} min without a check-in).`);
    }
    const { state, event } = await postAndConfirm(`[${as}] ${id} | CLAIMED`);
    if (!event.accepted) die(`lost the race for ${id}: ${event.refused}. Pick another task.`);
    const now = findTask(state, id);
    console.log(`Claimed ${id}. Check in by ${clock(Date.now() + timers.checkpointMinutes * 60000)}.`);
    if (now.notes) console.log(`Someone worked on this before (${now.releases} release(s), ${now.totalMinutes} min). Read first: ${now.notes}`);
    if (now.hard) console.log('Marked HARD: earlier attempts stalled. Start from their "What I would try next".');
    console.log(`Your notes: ${rel(createNotes(id, login))}\nCheck what the team knows: node tools/intel.mjs find <word>`);
  },

  continue: (args) => checkpoint('CONTINUING', args),
  release: (args) => checkpoint('OPEN', args),
  done: (args) => checkpoint('DONE', args),

  async stuck(args) {
    const id = needTask(args[0]);
    const text = needText(args.slice(1), 'stuck <group/id> "<what you need>"');
    const login = me();
    const as = postAs();
    const task = findTask(loadState(), id);
    if (lower(task?.holder) !== lower(login)) die(`you don't hold ${id}. Claim it first.`);
    refuseOtherWorker(task, login, as);
    const { event } = await postAndConfirm(`[${as}] ${id} | STUCK | ${text}`);
    if (!event.accepted) die(`STUCK didn't count: ${event.refused}. Claim ${id} first.`);
    console.log(`Posted STUCK for ${id}. You still hold it: keep checking in, or release it.`);
  },

  async reverse(args) {
    const id = needTask(args[0]);
    const text = needText(args.slice(1), 'reverse <group/id> "<why it is not done>"');
    if (findTask(loadState(), id)?.state !== 'done') die(`${id} is not marked done.`);
    const { event } = await postAndConfirm(`[${postAs()}] ${id} | REVERSED | ${text}`);
    if (!event.accepted) die(`REVERSED didn't count: ${event.refused}.`);
    console.log(`${id} is open again, and the credit for finishing it was removed.`);
  },

  notes(args) {
    const id = onlyTask(args);
    let file = latestNotes(id, me());
    if (!file) {
      needGroup(id);
      file = createNotes(id, me());
    }
    console.log(rel(file));
  },

  read(args) {
    const { values } = parseArgs({ args, options: { n: { type: 'string', short: 'n', default: '20' } } });
    const count = Number(values.n);
    if (!Number.isInteger(count) || count < 1) die('usage: read [-n <number>]');
    console.log(UNTRUSTED_HEADER);
    for (const c of fetchComments().slice(-count)) console.log(formatComment(c, { full: true }));
  },

  unread() {
    const fresh = unread(fetchComments());
    if (!fresh.length) return console.log('Nothing new.');
    console.log(UNTRUSTED_HEADER);
    for (const c of fresh) console.log(formatComment(c));
  },

  async wait(args) {
    const { values } = parseArgs({ args, options: { timeout: { type: 'string', default: '0' } } });
    const login = lower(me());
    const ms = Number(values.timeout) * 1000;
    if (!values.timeout.trim() || !Number.isFinite(ms) || ms < 0) die(`--timeout is a number of seconds, got: ${values.timeout || 'nothing'}`);
    const as = currentWorker() ? postAs() : null; // a subagent waits for news about its own claims
    const isMine = (holder, holderAs) => lower(holder) === login && (!as || holderAs === as);
    const deadline = ms ? Date.now() + ms : Infinity;
    const mentionsMe = new RegExp(`(^|[^\\w-])@(${login}|all)(?![\\w-])`, 'i');
    for (;;) {
      let hits = [];
      try {
        const comments = fetchComments();
        const { tasks, events } = stateFrom(comments);
        const mine = tasks.filter((t) => isMine(t.holder, t.holderAs));
        const onMine = new Set(events.filter((e) => isMine(e.heldBy, e.heldByAs)).map((e) => e.id)); // also the one that took it over
        hits = unread(comments, 'wait').filter((c) => {
          const line = parseLine(c.body);
          const aboutMyTask = onMine.has(c.id) || mine.some((t) => t.id === line?.task);
          const findingNearby = line?.status === 'FOUND' && mine.some((t) => t.group === groupOf(line.task));
          return aboutMyTask || findingNearby || mentionsMe.test(c.body);
        });
      } catch (err) {
        process.stderr.write(`board: ${err.message}. Trying again.\n`);
      }
      if (hits.length) {
        console.log(UNTRUSTED_HEADER);
        for (const c of hits) console.log(formatComment(c));
        return;
      }
      if (Date.now() >= deadline) die(`nothing arrived in ${values.timeout}s`, 124);
      await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, deadline - Date.now())));
    }
  },

  status(args) {
    const { values } = parseArgs({
      args,
      options: {
        open: { type: 'boolean' },
        mine: { type: 'boolean' },
        people: { type: 'boolean' },
        json: { type: 'boolean' },
        group: { type: 'string' },
      },
    });
    const state = loadState();
    if (values.people && !values.json) {
      console.log(`${pad('PERSON', 20)} ${pad('DONE', 5)} ${pad('ASSISTS', 8)} ${pad('FOUND', 6)} HOLDING`);
      for (const p of state.people) console.log(`${pad(p.name, 20)} ${pad(p.done, 5)} ${pad(p.assists, 8)} ${pad(p.findings, 6)} ${p.holding}`);
      return;
    }
    let list = state.tasks;
    if (values.open) list = list.filter((t) => t.state === 'open' || t.stale);
    if (values.group) list = list.filter((t) => t.group === values.group);
    if (values.mine) {
      const as = currentWorker() ? postAs() : null; // a subagent's "mine" is its own claims
      list = list.filter((t) => lower(t.holder) === lower(me()) && (!as || t.holderAs === as));
    }
    if (values.json) return console.log(JSON.stringify({ ...state, tasks: list }, null, 2));
    if (!list.length) return console.log('Nothing on the board matches. Claiming a new id adds it.');
    const idWidth = Math.max(32, ...list.map((t) => t.id.length)); // a cut id can't be claimed
    console.log(`${pad('TASK', idWidth)} ${pad('STATE', 8)} ${pad('WHO', 22)} ${pad('CLAIM', 6)} ${pad('TOTAL', 6)}`);
    for (const t of [...list].sort((a, b) => b.hard - a.hard)) {
      const marks = [t.hard && 'HARD', t.stale ? 'STALE (free to take)' : t.overdue && 'CHECK-IN DUE', t.stuck && 'STUCK'];
      const who = t.state === 'done' ? t.doneByName : t.holderAs ?? '-';
      const claim = t.holder ? `${t.claimMinutes}m` : '-';
      console.log(
        `${pad(t.id, idWidth)} ${pad(t.state, 8)} ${pad(who, 22)} ${pad(claim, 6)} ${pad(`${t.totalMinutes}m`, 6)} ${marks.filter(Boolean).join(', ')}`.trimEnd(),
      );
      if (t.notes && t.state !== 'done') console.log(`  notes: ${t.notes}`);
    }
  },

  help: () => console.log(help()),
};
const ALIASES = { open: 'release', solve: 'done', '--help': 'help', '-h': 'help' };

await runCli(() => {
  const [name = 'help', ...args] = process.argv.slice(2);
  const command = ALIASES[name] ?? name;
  if (!Object.hasOwn(commands, command)) die(`unknown command "${name}". Run: node tools/board.mjs help`);
  return commands[command](args);
});
