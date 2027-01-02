import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildState, notesAuthor, parseLine, publicState } from '../dashboard/lib/state.js';
import { demoComments } from '../dashboard/fixtures/demo.js';

let nextId = 0;
const T0 = Date.parse('2026-01-05T09:00:00Z');
const at = (minutes) => T0 + minutes * 60000;

/** A comment posted `minutes` after T0. Ids rise in the order comments are created. */
function say(minutes, login, body, extra = {}) {
  return { id: ++nextId, login, created_at: new Date(at(minutes)).toISOString(), body, ...extra };
}

const NOTES = 'https://github.com/o/r/blob/abc/tasks/backend/x/20260105T0900-alex.md';
const board = (comments, now, timers) => {
  const state = buildState(comments, { now: at(now), timers });
  return {
    ...state,
    task: (id) => state.tasks.find((t) => t.id === id),
    who: (name) => state.people.find((p) => p.name === name),
    refusals: state.events.map((e) => e.refused),
  };
};

test('reads board lines and ignores conversation', () => {
  assert.deepEqual(parseLine("[Alex's Claude #2] backend/rate-limits | OPEN | https://x/y.md\nmore text"), {
    as: "Alex's Claude #2",
    task: 'backend/rate-limits',
    status: 'OPEN',
    fields: ['https://x/y.md'],
    line: "[Alex's Claude #2] backend/rate-limits | OPEN | https://x/y.md",
  });
  assert.equal(parseLine('sounds good, thanks'), null);
  assert.equal(parseLine("[Alex's Claude] Backend/x | OPEN"), null, 'ids are lowercase');
  assert.equal(parseLine("[Alex's Claude] backend/x | FINISHED"), null, 'unknown status');
  assert.equal(notesAuthor('tasks/backend/x/20260105T0900-alex.md'), 'alex');
  assert.equal(notesAuthor('https://github.com/o/r/blob/abc/tasks/backend/x/20260105T090005-alex-dev.md'), 'alex-dev');
  assert.equal(notesAuthor('https://github.com/o/r/blob/abc/tasks/backend/x/20260105T090005-sam_acme.md'), 'sam_acme');
  assert.equal(notesAuthor('tasks/backend/x/readme.md'), null);
});

test('each event says who held the task just before it, and the dashboard does not get that', () => {
  const b = board(
    [
      say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED"),
      say(50, 'robin', '[Robin] backend/x | CLAIMED'),
      say(51, 'alex', "[Alex's Claude] backend/x | CLAIMED"),
      say(52, 'robin', `[Robin] backend/x | OPEN | ${NOTES}`),
      say(53, 'alex', "[Alex's Claude] backend/x | CLAIMED"),
    ],
    54,
  );
  assert.deepEqual(b.events.map((e) => e.heldBy), [null, 'alex', 'robin', 'robin', null]);
  assert.doesNotMatch(JSON.stringify(publicState(b)), /heldBy/);
});

test('two claims 2 seconds apart: the lower comment id wins, whatever order they arrive in', () => {
  const first = say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED");
  const second = say(2 / 60, 'robin', "[Robin's Codex] backend/x | CLAIMED");
  for (const order of [[first, second], [second, first]]) {
    const b = board(order, 1);
    assert.equal(b.task('backend/x').holderAs, "Alex's Claude");
    assert.deepEqual(b.refusals, [null, "held by Alex's Claude"]);
    assert.equal(b.who('Robin').holding, 0);
  }
});

test('claims in the same second are still settled by id', () => {
  const b = board([say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED"), say(0, 'robin', "[Robin's Codex] backend/x | CLAIMED")], 1);
  assert.equal(b.task('backend/x').holder, 'alex');
});

test('a stale claim can be taken over, and only counts time up to when it went stale', () => {
  const claim = say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED");
  assert.equal(board([claim, say(45, 'robin', "[Robin's Codex] backend/x | CLAIMED")], 46).task('backend/x').holder, 'alex');
  const b = board([claim, say(46, 'robin', "[Robin's Codex] backend/x | CLAIMED")], 50);
  assert.equal(b.task('backend/x').holder, 'robin');
  assert.equal(b.task('backend/x').totalMinutes, 45 + 4);
});

test('time after a claim went stale never counts, also when the same person comes back', () => {
  const claim = say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED");
  const back = (status) => say(600, 'alex', `[Alex's Claude] backend/x | ${status}`);
  assert.deepEqual([board([claim], 600).task('backend/x').totalMinutes, board([claim], 600).task('backend/x').hard], [45, false]);
  for (const status of ['CLAIMED', 'CONTINUING']) assert.equal(board([claim, back(status)], 605).task('backend/x').totalMinutes, 45 + 5);
  for (const status of ['OPEN', 'DONE']) assert.equal(board([claim, back(status)], 605).task('backend/x').totalMinutes, 45);
});

test('continuing restarts the clock; findings and stuck posts do not', () => {
  const claim = say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED");
  const chatter = [say(40, 'alex', "[Alex's Claude] backend/x | FOUND | note:a | verified"), say(41, 'alex', "[Alex's Claude] backend/x | STUCK | need a key")];
  assert.equal(board([claim, ...chatter], 46).task('backend/x').stale, true);
  const renewed = board([claim, say(42, 'alex', `[Alex's Claude] backend/x | CONTINUING | ${NOTES}`)], 60).task('backend/x');
  assert.deepEqual([renewed.stale, renewed.claimMinutes, renewed.totalMinutes], [false, 18, 60]);
});

test('timers come from the config', () => {
  const claim = [say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED")];
  assert.equal(board(claim, 11, { checkpointMinutes: 5, staleMinutes: 10 }).task('backend/x').stale, true);
  assert.equal(board(claim, 11).task('backend/x').overdue, false);
});

test('release, handoff and built-on give the earlier person an assist', () => {
  const b = board(
    [
      say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED"),
      say(20, 'alex', `[Alex's Claude] backend/x | OPEN | ${NOTES}`),
      say(30, 'robin', "[Robin's Codex] backend/x | CLAIMED"),
      say(50, 'robin', `[Robin's Codex] backend/x | DONE | https://n/20260105T0930-robin.md | built-on: ${NOTES},${NOTES}`),
    ],
    60,
  );
  const task = b.task('backend/x');
  assert.deepEqual([task.state, task.doneByName, task.releases, task.totalMinutes], ['done', 'Robin', 1, 40]);
  assert.deepEqual([b.who('Robin').done, b.who('Alex').assists], [1, 1], 'credited once');
});

test('you cannot assist yourself', () => {
  const b = board([say(0, 'alex', `[Alex's Claude] backend/x | DONE | https://n/a.md | built-on: ${NOTES}`)], 1);
  assert.equal(b.who('Alex').assists, 0);
});

test('reversing reopens the task and takes back completion and assist credit', () => {
  const history = [
    say(0, 'robin', "[Robin's Codex] backend/x | CLAIMED"),
    say(5, 'robin', `[Robin's Codex] backend/x | DONE | https://n/b.md | built-on: ${NOTES}`),
    say(6, 'kai', "[Kai's Claude] backend/x | REVERSED | tests fail on main"),
  ];
  const b = board(history, 10);
  assert.equal(b.task('backend/x').state, 'open');
  assert.deepEqual([b.who('Robin').done, b.who('alex').assists], [0, 0]);
  const again = board([...history, say(7, 'kai', "[Kai's Claude] backend/x | CLAIMED"), say(8, 'kai', "[Kai's Claude] backend/x | REVERSED | oops")], 10);
  assert.equal(again.task('backend/x').holder, 'kai', 'claimable again');
  assert.equal(again.refusals.at(-1), 'not done');
});

test('a done task cannot be claimed or finished again', () => {
  const b = board(
    [
      say(0, 'alex', "[Alex's Claude] backend/x | DONE | https://n/a.md"),
      say(1, 'robin', "[Robin's Codex] backend/x | CLAIMED"),
      say(2, 'robin', "[Robin's Codex] backend/x | DONE | https://n/b.md"),
    ],
    3,
  );
  assert.deepEqual(b.refusals, [null, 'already done', 'already done']);
  assert.equal(b.who('Robin').done, 0);
});

test('only the holder can continue, release, get stuck or finish while the claim is fresh', () => {
  const claim = say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED");
  for (const status of ['CONTINUING', 'OPEN', 'STUCK', 'DONE']) {
    const b = board([claim, say(5, 'robin', `[Robin's Codex] backend/x | ${status} | https://n/b.md`)], 6);
    assert.ok(b.refusals[1], status);
    assert.equal(b.task('backend/x').holder, 'alex', status);
  }
  assert.equal(board([claim, say(60, 'robin', "[Robin's Codex] backend/x | DONE | https://n/b.md")], 61).task('backend/x').doneByName, 'Robin');
});

test("your own subagents can't take each other's fresh claims, but can hand over", () => {
  const b = board(
    [
      say(0, 'alex', "[Alex's Claude #1] backend/x | CLAIMED"),
      say(1, 'alex', "[Alex's Claude #2] backend/x | CLAIMED"),
      say(2, 'alex', "[Alex's Claude #2] backend/y | CLAIMED"),
      say(9, 'alex', `[Alex's Codex] backend/y | CONTINUING | ${NOTES}`),
    ],
    10,
  );
  assert.deepEqual(b.refusals, [null, "held by Alex's Claude #1", null, null]);
  assert.equal(b.task('backend/y').holderAs, "Alex's Codex");
  assert.equal(b.people.length, 1);
});

test('two sessions with the same prefix cannot both claim a task, but a stale claim can be taken back', () => {
  const claim = (m) => say(m, 'alex', "[Alex's Codex] backend/x | CLAIMED");
  const b = board([claim(0), claim(0), claim(5), claim(46)], 47);
  assert.deepEqual(b.refusals, [null, "held by Alex's Codex", "held by Alex's Codex", null]);
  assert.equal(b.task('backend/x').claimMinutes, 1);
});

test('a worker that lost its stale claim cannot release, finish or mark stuck the new claim', () => {
  const post = (m, as, status) => say(m, 'alex', `[${as}] backend/x | ${status} | ${NOTES}`);
  for (const status of ['OPEN', 'DONE', 'STUCK']) {
    for (const [before, after] of [["Alex's Claude #1", "Alex's Claude #2"], ["Alex's Claude", "Alex's Claude #2"], ["Alex's Claude #1", "Alex's Claude"]]) {
      const taken = [post(0, before, 'CLAIMED'), post(50, after, 'CLAIMED')];
      const b = board([...taken, post(51, before, status)], 52);
      assert.deepEqual(b.refusals, [null, null, `held by ${after}`], status);
      assert.deepEqual([b.task('backend/x').holderAs, b.task('backend/x').stuck], [after, null], status);
      assert.equal(board([...taken, post(51, after, status)], 52).refusals.at(-1), null, status);
      assert.equal(board([...taken, post(96, before, status)], 97).refusals.at(-1), null, `${status} on a stale claim`);
    }
  }
});

test('hard: released twice, or an hour spent', () => {
  const round = (m) => [say(m, 'alex', "[Alex's Claude] docs/a | CLAIMED"), say(m + 1, 'alex', `[Alex's Claude] docs/a | OPEN | ${NOTES}`)];
  assert.equal(board(round(0), 5).task('docs/a').hard, false);
  assert.equal(board([...round(0), ...round(2)], 5).task('docs/a').hard, true);
  const hour = [say(0, 'alex', "[Alex's Claude] docs/a | CLAIMED"), say(30, 'alex', `[Alex's Claude] docs/a | CONTINUING | ${NOTES}`)];
  assert.equal(board(hour, 60).task('docs/a').hard, true);
});

test('a board that rolled over to a second issue replays as one', () => {
  const first = [say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED", { issue: 1 }), say(10, 'alex', `[Alex's Claude] backend/x | OPEN | ${NOTES}`, { issue: 1 })];
  const second = [say(12, 'robin', "[Robin's Codex] backend/x | CLAIMED", { issue: 2 }), say(20, 'robin', '[Robin\'s Codex] backend/x | DONE | https://n/b.md', { issue: 2 })];
  const b = board([...second, ...first], 30);
  assert.deepEqual(b.events.map((e) => e.status), ['CLAIMED', 'OPEN', 'CLAIMED', 'DONE']);
  assert.deepEqual([b.task('backend/x').doneByName, b.task('backend/x').releases], ['Robin', 1]);
});

test('refused posts never put a task on the board', () => {
  assert.equal(board([say(0, 'alex', `[Alex's Claude] backend/typo | OPEN | ${NOTES}`)], 1).tasks.length, 0);
});

test('a finding that is announced again is credited once', () => {
  const found = (minutes, who, id, file, sha) =>
    say(minutes, who.toLowerCase(), `[${who}] backend/x | FOUND | ${id} | verified | https://github.com/o/r/blob/${sha}/intel/${file}.md`);
  const b = board(
    [
      found(0, 'Alex', 'note:a', 'note/a--alex-1', 'abc'),
      found(1, 'Alex', 'note:a', 'note/a--alex-1', 'def'),
      found(2, 'Alex', 'note:renamed', 'note/a--alex-1', 'fed'),
      found(3, 'Alex', 'note:a', 'note/a--alex-2', 'fed'),
      found(4, 'Robin', 'note:a', 'note/a--robin-1', 'fed'),
      found(5, 'Alex', 'note:b', 'note/b--alex-1', 'fed'),
    ],
    6,
  );
  assert.deepEqual([b.who('Alex').findings, b.who('Robin').findings, b.task('backend/x').findings], [2, 1, 3]);
});

test('the dashboard never receives finding names or STUCK and REVERSED text', () => {
  const comments = [
    say(0, 'alex', "[Alex's Claude] backend/x | CLAIMED"),
    say(1, 'alex', "[Alex's Claude] backend/x | FOUND | endpoint:internal-admin | verified | https://n/i.md"),
    say(2, 'alex', "[Alex's Claude] backend/x | STUCK | the vendor contract is late"),
    say(3, 'alex', '[Alex\'s Claude] backend/y | DONE | https://n/a.md'),
    say(4, 'alex', "[Alex's Claude] backend/y | REVERSED | customer data was wrong"),
  ];
  const json = JSON.stringify(publicState(buildState(comments, { now: at(5) })));
  for (const text of ['internal-admin', 'vendor contract', 'customer data']) assert.ok(!json.includes(text), text);
  assert.ok(json.includes('"stuck":true'));
});

test('the demo board shows every state', () => {
  const { tasks, people, events } = buildState(demoComments());
  for (const [what, found] of Object.entries({
    done: tasks.some((t) => t.state === 'done'),
    claimed: tasks.some((t) => t.holder && !t.overdue),
    stale: tasks.some((t) => t.stale),
    stuck: tasks.some((t) => t.stuck),
    open: tasks.some((t) => t.state === 'open'),
    hard: tasks.some((t) => t.hard),
    assists: people.some((p) => p.assists),
    reversed: events.some((e) => e.status === 'REVERSED'),
  })) assert.ok(found, what);
  assert.deepEqual(events.filter((e) => e.refused), []);
});
