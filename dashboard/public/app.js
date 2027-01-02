const POLL_MS = 20_000;
const $ = (id) => document.getElementById(id);
const demoQuery = new URLSearchParams(location.search).get('demo') === '1' ? '?demo=1' : '';

const STATUS = {
  CLAIMED: 'Claimed',
  CONTINUING: 'Continued',
  OPEN: 'Released',
  DONE: 'Done',
  FOUND: 'Finding',
  STUCK: 'Stuck',
  REVERSED: 'Reversed',
};
const FILTERS = {
  All: Object.keys(STATUS),
  Claims: ['CLAIMED', 'CONTINUING'],
  Done: ['DONE', 'REVERSED'],
  Findings: ['FOUND'],
  Released: ['OPEN'],
  Stuck: ['STUCK'],
};
const LOOKS = { done: 'Done', claimed: 'Claimed', stale: 'Stale', stuck: 'Stuck', open: 'Open' };

let board = null;
let filter = 'All';
let openTask = null;
let refreshSeq = 0;

/** Build an element. Text always goes in as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value);
  }
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const look = (t) => (t.state !== 'claimed' ? t.state : t.stuck ? 'stuck' : t.stale ? 'stale' : 'claimed');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const time = (ms) => {
  const date = new Date(ms);
  const today = date.toDateString() === new Date().toDateString();
  const text = today
    ? date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return h('time', { datetime: date.toISOString(), title: date.toLocaleString() }, text);
};
const duration = (min) => (min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`);
const link = (url, text) => h('a', { href: url, target: '_blank', rel: 'noopener' }, text);
const tag = (status) => h('span', { class: `tag ${status}` }, h('i'), STATUS[status]);
const taskButton = (id, cls = 'mono') => h('button', { type: 'button', class: cls, title: id, 'data-task': id, onclick: () => show(id) }, id);

function copyButton(text) {
  const button = h('button', { type: 'button', class: 'copy' }, 'Copy');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copy failed';
    }
    setTimeout(() => (button.textContent = 'Copy'), 1500);
  });
  return button;
}

/** How far a claim is toward going stale, with a mark where the check-in is due. */
function track(t) {
  const { checkpointMinutes, staleMinutes } = board.timers;
  const bar = h('span', { class: `track ${look(t)}` }, h('b'), h('u'));
  bar.firstChild.style.width = `${Math.min(100, (t.claimMinutes / staleMinutes) * 100)}%`;
  bar.lastChild.style.left = `${(checkpointMinutes / staleMinutes) * 100}%`;
  return bar;
}

function renderTotals() {
  const count = (state) => board.tasks.filter((t) => t.state === state).length;
  const totals = [
    ['Done', count('done')],
    ['Active claims', count('claimed')],
    ['Open', count('open')],
    ['Findings', board.people.reduce((sum, p) => sum + p.findings, 0)],
    ['Contributors', board.people.length],
  ];
  $('totals').replaceChildren(
    ...totals.map(([label, n]) => h('div', { class: n ? '' : 'zero' }, h('dt', {}, label), h('dd', {}, String(n)))),
  );
}

function renderGroups() {
  const order = ['done', 'claimed', 'stuck', 'stale', 'open'];
  const extra = board.tasks.map((t) => t.group).filter((g) => !board.groups.includes(g));
  $('groups').replaceChildren(
    ...[...board.groups, ...new Set(extra)].map((name) => {
      const tasks = board.tasks.filter((t) => t.group === name).sort((a, b) => order.indexOf(look(a)) - order.indexOf(look(b)));
      const done = tasks.filter((t) => t.state === 'done').length;
      const cells = tasks.map((t) => {
        const label = `${t.id}, ${LOOKS[look(t)].toLowerCase()}`;
        return h('button', { type: 'button', class: `cell ${look(t)}`, title: label, 'aria-label': label, 'data-task': t.id, onclick: () => show(t.id) });
      });
      if (!cells.length) cells.push(...Array.from({ length: 5 }, () => h('i', { class: 'cell ghost' })));
      return h(
        'article',
        { class: 'group' },
        h('header', {}, h('h3', {}, name), h('span', { 'aria-label': `${done} of ${tasks.length} done` }, tasks.length ? `${done}/${tasks.length}` : '0')),
        h('div', { class: 'cells' }, ...cells),
      );
    }),
  );
}

function renderStart() {
  const steps = [
    ['Save your name', 'node tools/board.mjs init --as "Your name"'],
    ['Claim your first task', `node tools/board.mjs claim ${board.groups[0]}/first-task`],
  ];
  $('steps').replaceChildren(...steps.map(([label, command]) => h('li', {}, h('span', {}, label), h('code', {}, command), copyButton(command))));
}

function renderClaims() {
  const claims = board.tasks.filter((t) => t.state === 'claimed').sort((a, b) => b.claimMinutes - a.claimMinutes);
  $('active-note').textContent = claims.length
    ? `Check in every ${board.timers.checkpointMinutes} min, free to take after ${board.timers.staleMinutes}`
    : '';
  $('claims').replaceChildren(
    ...(claims.length
      ? claims.map((t) =>
          h(
            'li',
            {},
            h(
              'button',
              { type: 'button', class: 'claim', 'data-task': t.id, onclick: () => show(t.id) },
              h('span', { class: 'mono', title: t.id }, t.id),
              h('span', { class: 'who' }, t.holderAs),
              track(t),
              h('time', {}, duration(t.claimMinutes)),
            ),
          ),
        )
      : [h('li', { class: 'empty' }, 'Nobody is holding a task right now')]),
  );
}

function attentionReason(t) {
  if (t.stuck) return `${t.holderAs} is stuck and asked for help`;
  if (t.stale) return `No check-in from ${t.holderAs} for ${duration(t.claimMinutes)}, free to take`;
  if (t.hard && t.state === 'open') return `Hard: ${plural(t.releases, 'release')}, ${duration(t.totalMinutes)} spent, needs fresh eyes`;
  if (t.hard) return `Hard: ${duration(t.totalMinutes)} spent so far, ${t.holderAs} is on it`;
  return null;
}

function renderAttention() {
  const rank = (t) => (t.stuck ? 0 : t.stale ? 1 : t.state === 'open' ? 2 : 3);
  const items = board.tasks.filter(attentionReason).sort((a, b) => rank(a) - rank(b));
  $('attention').replaceChildren(
    ...(items.length
      ? items.map((t) => h('li', {}, h('i', { class: `cell ${look(t)}` }), taskButton(t.id), h('p', {}, attentionReason(t))))
      : [h('li', { class: 'empty' }, 'Stuck, stale and hard tasks are listed here')]),
  );
}

function renderPeople() {
  if (!board.people.length) {
    $('people').replaceChildren(h('p', { class: 'empty' }, 'Anyone who posts on the board is added here'));
    return;
  }
  const number = (n) => h('td', { class: n ? '' : 'zero' }, String(n));
  $('people').replaceChildren(
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Done'), h('th', { title: 'Finished by someone else, starting from this person\'s notes' }, 'Assists'), h('th', {}, 'Findings'))),
      h('tbody', {}, ...board.people.map((p) => h('tr', {}, h('td', {}, p.name), number(p.done), number(p.assists), number(p.findings)))),
    ),
  );
}

function renderFeed() {
  $('filters').hidden = !board.events.length;
  $('filters').replaceChildren(
    ...Object.keys(FILTERS).map((name) =>
      h('button', { type: 'button', 'data-filter': name, 'aria-pressed': String(name === filter), onclick: () => { filter = name; render(); } }, name),
    ),
  );
  const events = board.events.filter((e) => FILTERS[filter].includes(e.status)).slice(0, 20);
  const nothing = board.events.length ? 'Nothing recent of this kind' : 'Claims, findings and finished tasks are listed here as they are posted';
  $('feed').replaceChildren(
    ...(events.length
      ? events.map((e) => h('li', {}, time(e.at), tag(e.status), taskButton(e.task), h('span', { class: 'who' }, e.as)))
      : [h('li', { class: 'empty' }, nothing)]),
  );
}

function renderDrawer() {
  const t = board.tasks.find((task) => task.id === openTask);
  if (!t) {
    openTask = null;
    $('drawer').close();
    return;
  }
  const facts = [
    t.state === 'claimed' && ['Held by', t.holderAs],
    t.state === 'done' && ['Finished by', t.doneByName],
    ['Time spent', duration(t.totalMinutes)],
    ['Releases', String(t.releases)],
    ['Findings', String(t.findings)],
    t.notes && ['Notes', board.mode === 'demo' ? t.notes.split('/').at(-1) : link(t.notes, 'Open the latest notes')],
  ].filter(Boolean);
  const command = `node tools/board.mjs claim ${t.id}`;
  $('drawer').replaceChildren(
    h(
      'div',
      { class: 'drawer-top' },
      h('span', { class: 'state' }, h('i', { class: `cell ${look(t)}` }), LOOKS[look(t)] + (t.hard ? ', hard' : '')),
      h('button', { type: 'button', class: 'copy', onclick: () => $('drawer').close() }, 'Close'),
    ),
    h('h2', { id: 'drawer-title' }, t.id),
    ...(t.state === 'claimed'
      ? [
          track(t),
          h('p', { class: 'track-note' }, t.stale
            ? `Last check-in ${duration(t.claimMinutes)} ago, free to take`
            : `Last check-in ${duration(t.claimMinutes)} ago, next due at ${board.timers.checkpointMinutes}m`),
        ]
      : []),
    h('dl', { class: 'facts' }, ...facts.map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value)))),
    ...(t.state === 'open' || t.stale ? [h('h3', {}, 'Pick it up'), h('div', { class: 'command' }, h('code', {}, command), copyButton(command))] : []),
    h('h3', {}, 'History'),
    h('ul', { class: 'history' }, ...t.history.map((e) =>
      h('li', {}, time(e.at), tag(e.status), h('span', { class: 'who' }, e.postUrl ? link(e.postUrl, e.as) : e.as)),
    )),
  );
}

function show(id) {
  openTask = id;
  renderDrawer();
  if (!$('drawer').open) $('drawer').showModal();
}
$('drawer').addEventListener('close', () => (openTask = null));
$('drawer').addEventListener('click', (event) => {
  if (event.target === $('drawer') && event.clientX < $('drawer').getBoundingClientRect().left) $('drawer').close();
});

function render() {
  // Rebuilding the lists would drop keyboard focus, so put it back on the same control.
  const focused = document.activeElement;
  const area = focused?.closest('[id]:not(button)')?.id;
  const key = ['task', 'filter'].find((name) => focused?.dataset?.[name]);
  const value = key && focused.dataset[key];

  const { project, mode } = board;
  document.title = project.name;
  document.documentElement.style.setProperty('--accent', project.accentColor);
  $('name').textContent = project.name;
  $('subtitle').textContent = project.subtitle;
  $('issue').hidden = !project.issueUrl;
  if (project.issueUrl) $('issue').href = project.issueUrl;
  $('updated').textContent = { demo: 'Demo data', blank: 'Preview of an empty board' }[mode] ?? `Updated ${new Date(board.generatedAt).toLocaleTimeString('en-GB')}`;

  const blank = !board.tasks.length;
  $('start').hidden = !blank;
  $('active').hidden = blank;
  renderTotals();
  renderGroups();
  if (blank && !$('steps').children.length) renderStart();
  renderClaims();
  renderAttention();
  renderPeople();
  renderFeed();
  if (openTask) renderDrawer();
  $('main').hidden = false;

  if (value && !$('drawer').open) {
    [...document.querySelectorAll(`#${area} [data-${key}]`)].find((el) => el.dataset[key] === value)?.focus({ preventScroll: true });
  }
}

async function refresh() {
  if (document.hidden) return;
  const seq = ++refreshSeq; // a slow response must not replace a newer one
  try {
    const res = await fetch(`api/state${demoQuery}`);
    const data = await res.json();
    if (seq !== refreshSeq) return;
    if (data.error) throw new Error(data.error);
    board = data;
    $('problem').hidden = true;
    render();
  } catch (err) {
    if (seq !== refreshSeq) return;
    $('problem').textContent = `The board could not be read: ${err.message}.${board ? ' Showing the last good copy.' : ''}`;
    $('problem').hidden = false;
    if (!board) $('updated').textContent = 'Not connected';
  }
}

refresh();
setInterval(refresh, POLL_MS);
document.addEventListener('visibilitychange', refresh);
