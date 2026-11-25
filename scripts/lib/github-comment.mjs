// HTML-marker based GitHub comment / Issue helpers (zero dependencies, Node.js 22).
// Used by Layer 1 (single upserted PR comment), Layer 3 and the monthly cost
// report (open Issue deduplication).

export const DEFAULT_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_MAX_PAGES = 5;
export const PER_PAGE = 100;
/** GitHub rejects comment bodies above 65,536 characters. */
export const MAX_COMMENT_CHARS = 65536;
const TRUNCATION_NOTE = '\n\n…[comment truncated to fit GitHub size limit]';
const MARKER_RE = /^<!--[\s\S]*?-->$/;

function assertMarker(marker) {
  if (typeof marker !== 'string' || !MARKER_RE.test(marker.trim()) || marker.trim().length <= 7) {
    throw new TypeError(`marker must be a non-empty HTML comment such as "<!-- ai-dual-review -->" (got ${JSON.stringify(marker)})`);
  }
  return marker.trim();
}

/** Return `markdown` with `marker` as its first line (idempotent), truncated to GitHub's limit. */
export function buildMarkedComment(marker, markdown) {
  const m = assertMarker(marker);
  const text = String(markdown ?? '');
  let body = text.trimStart().startsWith(m) ? text.trimStart() : `${m}\n${text}`;
  if (body.length > MAX_COMMENT_CHARS) body = body.slice(0, MAX_COMMENT_CHARS - TRUNCATION_NOTE.length) + TRUNCATION_NOTE;
  return body;
}

function githubHeaders(token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'repo-autopilot',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function repoPath(owner, repo) {
  if (!owner || !repo) throw new TypeError('owner and repo are required');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function githubRequest(fetchImpl, url, { method = 'GET', token, body } = {}) {
  const init = { method, headers: githubHeaders(token) };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, init);
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const err = new Error(`GitHub API ${method} ${new URL(url).pathname} failed with HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/** Fetch up to `maxPages` pages; stop early on a short page. Calls `match` per item; returns first hit. */
async function findInPages({ fetchImpl, token, buildUrl, maxPages, match }) {
  for (let page = 1; page <= maxPages; page++) {
    const items = await githubRequest(fetchImpl, buildUrl(page), { token });
    if (!Array.isArray(items)) break;
    const hit = items.find(match);
    if (hit) return hit;
    if (items.length < PER_PAGE) break;
  }
  return null;
}

/**
 * Create or update the single comment carrying `marker` on an Issue / PR.
 * @returns {Promise<{ action: 'dry-run'|'created'|'updated', commentId: number|null, body: string, url?: string|null }>}
 */
export async function upsertIssueComment({
  owner,
  repo,
  issueNumber,
  marker,
  body,
  token,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  dryRun = false,
  maxPages = DEFAULT_MAX_PAGES,
} = {}) {
  const markedBody = buildMarkedComment(marker, body);
  if (dryRun) return { action: 'dry-run', commentId: null, body: markedBody };
  if (!token) throw new Error('upsertIssueComment: token is required unless dryRun is set');
  if (!Number.isInteger(Number(issueNumber)) || Number(issueNumber) <= 0) throw new TypeError('issueNumber must be a positive integer');
  const m = assertMarker(marker);
  const base = `${String(apiBaseUrl).replace(/\/+$/, '')}${repoPath(owner, repo)}`;

  const existing = await findInPages({
    fetchImpl,
    token,
    maxPages,
    buildUrl: (page) => `${base}/issues/${Number(issueNumber)}/comments?per_page=${PER_PAGE}&page=${page}`,
    match: (c) => typeof c?.body === 'string' && c.body.includes(m),
  });

  if (existing) {
    const updated = await githubRequest(fetchImpl, `${base}/issues/comments/${existing.id}`, { method: 'PATCH', token, body: { body: markedBody } });
    return { action: 'updated', commentId: updated?.id ?? existing.id, body: markedBody, url: updated?.html_url ?? null };
  }
  const created = await githubRequest(fetchImpl, `${base}/issues/${Number(issueNumber)}/comments`, { method: 'POST', token, body: { body: markedBody } });
  return { action: 'created', commentId: created?.id ?? null, body: markedBody, url: created?.html_url ?? null };
}

/**
 * Find an open Issue (never a PR) whose body contains `marker`.
 * @returns {Promise<object|null>} the GitHub Issue object or null
 */
export async function findOpenIssueByMarker({
  owner,
  repo,
  marker,
  labels = [],
  token,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  maxPages = DEFAULT_MAX_PAGES,
} = {}) {
  const m = assertMarker(marker);
  const base = `${String(apiBaseUrl).replace(/\/+$/, '')}${repoPath(owner, repo)}`;
  const labelList = (Array.isArray(labels) ? labels : String(labels ?? '').split(',')).map((l) => String(l).trim()).filter(Boolean);
  const labelParam = labelList.length ? `&labels=${encodeURIComponent(labelList.join(','))}` : '';
  return findInPages({
    fetchImpl,
    token,
    maxPages,
    buildUrl: (page) => `${base}/issues?state=open&per_page=${PER_PAGE}&page=${page}${labelParam}`,
    match: (item) => !item?.pull_request && typeof item?.body === 'string' && item.body.includes(m),
  });
}
