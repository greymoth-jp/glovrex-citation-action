// Glovrex citation-check action -- minimal GitHub REST calls, plain fetch,
// zero dependency (no @actions/core, no @actions/github, no @octokit/*).
// Only two calls this action ever makes to GitHub: list a PR's changed
// files (to find added citations in changed .md/docs) and post one issue
// comment on the PR. Both take an injectable fetchImpl so they are unit-
// testable without a live token or a live repo.

const API_BASE = 'https://api.github.com';
const USER_AGENT = 'glovrex-citation-action';

function authHeaders(token) {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': USER_AGENT,
  };
}

// Only files whose path looks like documentation: *.md / *.mdx, or anything
// under a docs/ directory. A citation fabricated in application code is out
// of scope for this action (spec: "変更 .md/docs から").
function isDocPath(filename) {
  return /\.mdx?$/i.test(filename) || /(^|\/)docs\//i.test(filename);
}

// Pull only the ADDED lines out of a unified diff patch: what the PR is
// actually introducing, not context lines or removed lines. GitHub's Files
// API patch field is unified-diff text with no leading "@@" line numbers
// re-fetch needed.
export function addedLinesFromPatch(patch) {
  if (!patch) return '';
  return patch
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .join('\n');
}

// Lists this PR's changed doc files and returns, per file, the added-lines
// text (diff patch, '+' lines only) to run extraction over. Paginates up to
// a generous cap (10 pages x 100 = 1000 changed files) so a huge PR cannot
// hang this action indefinitely.
export async function listChangedMarkdownAdditions(owner, repo, prNumber, token, opts = {}) {
  const doFetch = opts.fetchImpl ?? fetch;
  const results = [];
  for (let page = 1; page <= (opts.maxPages ?? 10); page++) {
    const url = `${API_BASE}/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`;
    const r = await doFetch(url, { headers: authHeaders(token) });
    if (!r.ok) throw new Error(`GitHub files API ${r.status} for ${owner}/${repo}#${prNumber}`);
    const files = await r.json();
    if (!Array.isArray(files) || files.length === 0) break;
    for (const f of files) {
      if (!isDocPath(f.filename)) continue;
      if (f.status === 'removed') continue; // nothing added in a deleted file
      const addedText = addedLinesFromPatch(f.patch);
      if (addedText.trim().length > 0) results.push({ filename: f.filename, addedText });
    }
    if (files.length < 100) break; // last page
  }
  return results;
}

// Posts one issue-style comment on the PR (PR comments use the Issues API).
export async function postPrComment(owner, repo, prNumber, token, body, opts = {}) {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `${API_BASE}/repos/${owner}/${repo}/issues/${prNumber}/comments`;
  const r = await doFetch(url, {
    method: 'POST',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error(`GitHub comment POST ${r.status} for ${owner}/${repo}#${prNumber}: ${text.slice(0, 300)}`);
  }
  return r.json();
}
