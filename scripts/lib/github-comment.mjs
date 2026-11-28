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

/**
 * True when `body` carries `marker` as a marker — at the very start of the body (where
 * `buildMarkedComment` puts it) or alone on its own line — never inside inline prose such as
 * "Why did <!-- ai-dual-review --> flag this?".
 */
export function hasMarker(body, marker) {
  if (typeof body !== 'string') return false;
  const m = assertMarker(marker);
  if (body.trimStart().startsWith(m)) return true;
  return body.split(/\r\n?|\n/).some((line) => line.trim() === m);
}

/** Return `markdown` with `marker` as its first line (idempotent), truncated to GitHub's limit. */
export function buildMarkedComment(marker, markdown) {
  const m = assertMarker(marker);
  const text = String(markdown ?? '');
  let body = text.trimStart().startsWith(m) ? text.trimStart() : `${m}\n${text}`;
  if (body.length > MAX_COMMENT_CHARS) body = body.slice(0, MAX_COMMENT_CHARS - TRUNCATION_NOTE.length) + TRUNCATION_NOTE;
  return body;
}

/**
 * True when `user` (a GitHub comment / Issue `user` object) is the automation account that
 * owns marker comments. A human who pastes `<!-- ai-dual-review -->` must never be matched:
 * PATCHing their comment would fail with 403 (or hijack it).
 * - `user == null` (lightweight test mocks): accepted for backward compatibility.
 * - `expectedAuthor` set: exact `login` match.
 * - otherwise: `type === 'Bot'` or a `login` ending in `[bot]`.
 */
export function isExpectedBotAuthor(user, expectedAuthor) {
  if (user == null) return true;
  if (typeof expectedAuthor === 'string' && expectedAuthor) return user.login === expectedAuthor;
  return user.type === 'Bot' || (typeof user.login === 'string' && user.login.endsWith('[bot]'));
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

async function githubRequestRaw(fetchImpl, url, { method = 'GET', token, body } = {}) {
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
  return { data: text ? JSON.parse(text) : null, headers: res.headers };
}

async function githubRequest(fetchImpl, url, options = {}) {
  return (await githubRequestRaw(fetchImpl, url, options)).data;
}

/** True when a `Link` response header advertises a `rel="next"` page. */
export function hasNextLink(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader) return false;
  return linkHeader.split(',').some((part) => {
    const m = part.match(/;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;]+))/i);
    return !!m && (m[1] ?? m[2]).toLowerCase().split(/\s+/).includes('next');
  });
}

/**
 * Fetch up to `maxPages` pages. A further page exists when the response advertises
 * `Link: rel="next"`, or (without a Link header) when the page was a full `PER_PAGE` batch.
 * @returns {Promise<{ hit: object|null, truncatedScan: boolean }>} `truncatedScan` is true when
 *   the scan stopped at `maxPages` although more pages remained (absence is then unproven).
 */
async function findInPages({ fetchImpl, token, buildUrl, maxPages, match }) {
  const limit = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : DEFAULT_MAX_PAGES;
  for (let page = 1; page <= limit; page++) {
    const { data: items, headers } = await githubRequestRaw(fetchImpl, buildUrl(page), { token });
    if (!Array.isArray(items)) return { hit: null, truncatedScan: false };
    const hit = items.find(match);
    if (hit) return { hit, truncatedScan: false };
    const link = headers?.get?.('link') ?? null;
    const morePages = link ? hasNextLink(link) : items.length >= PER_PAGE;
    if (!morePages) return { hit: null, truncatedScan: false };
  }
  return { hit: null, truncatedScan: true };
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
  expectedAuthor = null,
} = {}) {
  const markedBody = buildMarkedComment(marker, body);
  if (dryRun) return { action: 'dry-run', commentId: null, body: markedBody };
  if (!token) throw new Error('upsertIssueComment: token is required unless dryRun is set');
  if (!Number.isInteger(Number(issueNumber)) || Number(issueNumber) <= 0) throw new TypeError('issueNumber must be a positive integer');
  const m = assertMarker(marker);
  const base = `${String(apiBaseUrl).replace(/\/+$/, '')}${repoPath(owner, repo)}`;

  const { hit: existing, truncatedScan } = await findInPages({
    fetchImpl,
    token,
    maxPages,
    buildUrl: (page) => `${base}/issues/${Number(issueNumber)}/comments?per_page=${PER_PAGE}&page=${page}`,
    match: (c) => hasMarker(c?.body, m) && isExpectedBotAuthor(c?.user, expectedAuthor),
  });

  // Never POST a possible duplicate when the marker could sit on an unscanned page.
  if (!existing && truncatedScan) return { action: 'skipped-incomplete-scan', commentId: null, body: markedBody, truncatedScan: true };

  if (existing) {
    const updated = await githubRequest(fetchImpl, `${base}/issues/comments/${existing.id}`, { method: 'PATCH', token, body: { body: markedBody } });
    return { action: 'updated', commentId: updated?.id ?? existing.id, body: markedBody, url: updated?.html_url ?? null };
  }
  const created = await githubRequest(fetchImpl, `${base}/issues/${Number(issueNumber)}/comments`, { method: 'POST', token, body: { body: markedBody } });
  return { action: 'created', commentId: created?.id ?? null, body: markedBody, url: created?.html_url ?? null };
}

/**
 * Find the latest comment carrying `marker` from an explicitly verified bot author on an Issue / PR.
 * Used on label-triggered retries (`ai-fix` / `ai-prototype`) to surface prior rejection reasons.
 * Requires a present `user` object matching `expectedAuthor` (`github-actions[bot]` by default) and
 * returns `null` if pagination hits `maxPages` with more pages remaining (so an older comment is
 * never mistaken for the latest status).
 * @returns {Promise<object|null>}
 */
export async function findLatestBotCommentByMarker({
  owner,
  repo,
  issueNumber,
  marker,
  token,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  maxPages = DEFAULT_MAX_PAGES,
  expectedAuthor = 'github-actions[bot]',
} = {}) {
  if (!token) return null;
  if (!Number.isInteger(Number(issueNumber)) || Number(issueNumber) <= 0) return null;
  const m = assertMarker(marker);
  const base = `${String(apiBaseUrl).replace(/\/+$/, '')}${repoPath(owner, repo)}`;
  const limit = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : DEFAULT_MAX_PAGES;
  const isStrictTrustedBot = (u) => Boolean(u) && typeof u === 'object'
    && (u.type === 'Bot' || (typeof u.login === 'string' && u.login.endsWith('[bot]')))
    && (expectedAuthor ? u.login === expectedAuthor : true);
  let latest = null;
  for (let page = 1; page <= limit; page++) {
    const { data: items, headers } = await githubRequestRaw(
      fetchImpl,
      `${base}/issues/${Number(issueNumber)}/comments?per_page=${PER_PAGE}&page=${page}`,
      { token },
    );
    if (!Array.isArray(items)) return null;
    for (const c of items) {
      if (hasMarker(c?.body, m) && isStrictTrustedBot(c?.user)) latest = c;
    }
    const link = headers?.get?.('link') ?? null;
    const morePages = link ? hasNextLink(link) : items.length >= PER_PAGE;
    if (!morePages) return latest;
  }
  // Truncated scan: a newer approval or rejection could sit on a later page, so refuse to guess.
  return null;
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
  expectedAuthor = null,
} = {}) {
  const m = assertMarker(marker);
  const base = `${String(apiBaseUrl).replace(/\/+$/, '')}${repoPath(owner, repo)}`;
  const labelList = (Array.isArray(labels) ? labels : String(labels ?? '').split(',')).map((l) => String(l).trim()).filter(Boolean);
  const labelParam = labelList.length ? `&labels=${encodeURIComponent(labelList.join(','))}` : '';
  const { hit, truncatedScan } = await findInPages({
    fetchImpl,
    token,
    maxPages,
    buildUrl: (page) => `${base}/issues?state=open&per_page=${PER_PAGE}&page=${page}${labelParam}`,
    match: (item) => !item?.pull_request && hasMarker(item?.body, m) && isExpectedBotAuthor(item?.user, expectedAuthor),
  });
  if (hit || !truncatedScan) return hit;
  // Absence is unproven: callers would otherwise open a duplicate Issue.
  const err = new Error(`findOpenIssueByMarker: scanned ${maxPages} page(s) of open issues without finding the marker but more pages remain; refusing to report "not found"`);
  err.code = 'INCOMPLETE_SCAN';
  err.truncatedScan = true;
  throw err;
}
