import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustedComments } from '../dashboard/lib/comments.js';
import { loadComments } from '../dashboard/lib/github.js';
import { GET } from '../dashboard/api/state.js';

const row = (id, role = 'OWNER') => ({
  id,
  user: { login: `u${id}` },
  author_association: role,
  created_at: '2026-01-05T09:00:00Z',
  updated_at: '2026-01-05T09:00:00Z',
  html_url: `https://github.com/o/r/issues/1#issuecomment-${id}`,
  body: 'hi',
});

test('reads every page of every issue', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url.pathname);
    const issue = Number(/issues\/(\d+)/.exec(url.pathname)[1]);
    if (!url.pathname.endsWith('/comments')) return Response.json({ number: issue });
    const page = Number(url.searchParams.get('page'));
    const rows = issue === 1 && page === 1 ? Array.from({ length: 100 }, (_, i) => row(i + 1)) : [row(issue * 1000)];
    return Response.json(rows);
  };
  const comments = await loadComments({ repo: 'o/pages', issues: [1, 2], token: 't', fetchImpl });
  assert.equal(comments.length, 102);
  assert.equal(calls.length, 5, 'one check per issue and three pages of comments');
  await loadComments({ repo: 'o/pages', issues: [1, 2], token: 't', fetchImpl });
  assert.equal(calls.length, 5, 'a second read within 10 seconds uses memory');
});

test('a missing issue explains itself', async () => {
  const fetchImpl = async () => new Response('', { status: 404 });
  await assert.rejects(loadComments({ repo: 'o/missing', issues: [1], token: 't', fetchImpl }), /issue #1 was not found/);
});

test('a pull request is refused as a board issue', async () => {
  const fetchImpl = async (url) => Response.json(url.pathname.endsWith('/comments') ? [row(1)] : { number: 3, pull_request: {} });
  await assert.rejects(loadComments({ repo: 'o/pr', issues: [3], token: 't', fetchImpl }), /#3 is a pull request, not a board issue/);
});

test('a board issue is checked once, not on every refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-05T10:00:00Z') });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url.pathname);
    return Response.json(url.pathname.endsWith('/comments') ? [row(1)] : { number: 1 });
  };
  await loadComments({ repo: 'o/once', issues: [1], token: 't', fetchImpl });
  t.mock.timers.tick(11_000);
  await loadComments({ repo: 'o/once', issues: [1], token: 't', fetchImpl });
  assert.deepEqual(calls, ['/repos/o/once/issues/1', '/repos/o/once/issues/1/comments', '/repos/o/once/issues/1/comments']);
});

test('strangers on a public repo do not count; collaborators and trusted bots do', () => {
  const comments = [
    { login: 'owner', role: 'OWNER' },
    { login: 'teammate', role: 'COLLABORATOR' },
    { login: 'stranger', role: 'NONE' },
    { login: 'past-pr', role: 'CONTRIBUTOR' },
    { login: 'ci[bot]', role: 'NONE' },
  ];
  assert.deepEqual(trustedComments(comments, ['CI[bot]']).map((c) => c.login), ['owner', 'teammate', 'ci[bot]']);
});

test('the serverless function serves the demo without a token, and says what is missing otherwise', async () => {
  delete process.env.GITHUB_TOKEN;
  const demo = await GET(new Request('https://board.example/api/state?demo=1'));
  assert.equal(demo.status, 200);
  assert.ok((await demo.json()).tasks.length);
  const live = await GET(new Request('https://board.example/api/state'));
  assert.equal(live.status, 500);
  assert.match((await live.json()).error, /GITHUB_TOKEN/);
});
