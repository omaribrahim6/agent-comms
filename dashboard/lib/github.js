// Reads the board's issues from the GitHub REST API with a read-only token.
// Keeps comments in memory and only asks for what changed, so a warm server
// makes one API call per issue per refresh.
import { normalizeComment, resumePoint } from './comments.js';

const REFRESH_MS = 10_000;
const cache = new Map(); // "owner/name#issue" -> { byId, fetchedAt, inflight, verified }

async function getJson(url, { issue, token, fetchImpl }) {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agent-comms',
    },
  });
  if (res.status === 404) throw new Error(`issue #${issue} was not found. Create it, or check that the token can read this repo's issues`);
  if (!res.ok) throw new Error(`GitHub returned ${res.status} for issue #${issue}`);
  return res.json();
}

/** GitHub serves a pull request's comments as an issue's, so check what the number really is. */
async function verifyIssue({ repo, issue, token, fetchImpl }) {
  const item = await getJson(new URL(`https://api.github.com/repos/${repo}/issues/${issue}`), { issue, token, fetchImpl });
  if (item.pull_request) {
    throw new Error(`${repo}#${issue} is a pull request, not a board issue. Open a real issue for the board and put its number in project.issues in board.config.json`);
  }
}

async function fetchIssue({ repo, issue, token, since, fetchImpl }) {
  const rows = [];
  for (let page = 1; ; page++) {
    const url = new URL(`https://api.github.com/repos/${repo}/issues/${issue}/comments`);
    url.searchParams.set('per_page', '100');
    url.searchParams.set('page', String(page));
    if (since) url.searchParams.set('since', since);
    const batch = await getJson(url, { issue, token, fetchImpl });
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

async function loadIssue({ repo, issue, token, fetchImpl }) {
  const key = `${repo}#${issue}`;
  if (!cache.has(key)) cache.set(key, { byId: new Map(), fetchedAt: 0, inflight: null, verified: false });
  const entry = cache.get(key);
  if (Date.now() - entry.fetchedAt >= REFRESH_MS) {
    entry.inflight ??= (async () => {
      if (!entry.verified) {
        await verifyIssue({ repo, issue, token, fetchImpl });
        entry.verified = true;
      }
      const rows = await fetchIssue({ repo, issue, token, since: resumePoint(entry.byId.values()), fetchImpl });
      for (const row of rows) entry.byId.set(row.id, normalizeComment(row, issue));
      entry.fetchedAt = Date.now();
    })().finally(() => {
      entry.inflight = null;
    });
    await entry.inflight;
  }
  return [...entry.byId.values()];
}

/** Every comment from every board issue. */
export async function loadComments({ repo, issues, token, fetchImpl = fetch }) {
  const lists = await Promise.all(issues.map((issue) => loadIssue({ repo, issue, token, fetchImpl })));
  return lists.flat();
}
