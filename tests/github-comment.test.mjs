import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarkedComment,
  upsertIssueComment,
  findOpenIssueByMarker,
  findLatestBotCommentByMarker,
  hasMarker,
  isExpectedBotAuthor,
  MAX_COMMENT_CHARS,
} from '../scripts/lib/github-comment.mjs';

const MARKER = '<!-- ai-dual-review -->';
const API = 'https://api.github.test';

/** Route-based fetch mock: handler(method, url, body) -> { status, json } */
function mockGitHub(handler) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: new URL(url), headers: init.headers, body });
    const { status = 200, json = null } = handler(method, new URL(url), body) ?? {};
    return new Response(json === null ? '' : JSON.stringify(json), { status });
  };
  return { impl, calls };
}

const comments = (n, startId = 1, extra = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: startId + i, body: `comment ${startId + i}`, ...extra }));

describe('hasMarker', () => {
  test('matches the marker at the start of the body or alone on its own line only', () => {
    assert.equal(hasMarker(`${MARKER}\n## Review`, MARKER), true);
    assert.equal(hasMarker(`  \n${MARKER}\nx`, MARKER), true);
    assert.equal(hasMarker(`intro\r\n  ${MARKER}  \r\nx`, MARKER), true);
    assert.equal(hasMarker(`Why did ${MARKER} flag this?`, MARKER), false);
    assert.equal(hasMarker(`> quoted ${MARKER}`, MARKER), false);
    assert.equal(hasMarker(null, MARKER), false);
  });
});

describe('buildMarkedComment', () => {
  test('prepends marker once (idempotent)', () => {
    const body = buildMarkedComment(MARKER, '## Review');
    assert.equal(body, `${MARKER}\n## Review`);
    assert.equal(buildMarkedComment(MARKER, body), body);
  });

  test('rejects non-HTML-comment markers', () => {
    assert.throws(() => buildMarkedComment('ai-dual-review', 'x'), /HTML comment/);
    assert.throws(() => buildMarkedComment('', 'x'), /HTML comment/);
  });

  test('truncates bodies above the GitHub limit but keeps the marker', () => {
    const body = buildMarkedComment(MARKER, 'x'.repeat(70000));
    assert.ok(body.length <= MAX_COMMENT_CHARS);
    assert.ok(body.startsWith(MARKER));
    assert.match(body, /truncated/);
  });
});

describe('upsertIssueComment', () => {
  test('dry-run makes no HTTP calls', async () => {
    const { impl, calls } = mockGitHub(() => ({}));
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'hi', dryRun: true, fetchImpl: impl });
    assert.deepEqual(r, { action: 'dry-run', commentId: null, body: `${MARKER}\nhi` });
    assert.equal(calls.length, 0);
  });

  test('creates a comment when the marker is absent', async () => {
    const { impl, calls } = mockGitHub((method, url) => {
      if (method === 'GET') return { json: comments(3) };
      if (method === 'POST' && url.pathname === '/repos/o/r/issues/7/comments') return { status: 201, json: { id: 99, html_url: 'u' } };
      return { status: 404 };
    });
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'new', token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(r.action, 'created');
    assert.equal(r.commentId, 99);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.searchParams.get('per_page'), '100');
    assert.equal(calls[0].headers.Authorization, 'Bearer t');
    assert.deepEqual(calls[1].body, { body: `${MARKER}\nnew` });
  });

  test('PATCHes the existing comment found on page 1', async () => {
    const { impl, calls } = mockGitHub((method, url) => {
      if (method === 'GET') return { json: [...comments(2), { id: 55, body: `${MARKER}\nold` }] };
      if (method === 'PATCH' && url.pathname === '/repos/o/r/issues/comments/55') return { json: { id: 55 } };
      return { status: 500 };
    });
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'updated', token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(r.action, 'updated');
    assert.equal(r.commentId, 55);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    assert.deepEqual(calls.at(-1).body, { body: `${MARKER}\nupdated` });
  });

  test('paginates to page 2 to find the marker', async () => {
    const { impl, calls } = mockGitHub((method, url) => {
      if (method === 'GET') {
        const page = Number(url.searchParams.get('page'));
        if (page === 1) return { json: comments(100, 1) };
        if (page === 2) return { json: [...comments(5, 101), { id: 776, body: `prefix ${MARKER} inline` }, { id: 777, body: `\n  ${MARKER}\nprevious` }] };
        return { json: [] };
      }
      if (method === 'PATCH') return { json: { id: 777 } };
      return { status: 500 };
    });
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'b', token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(r.action, 'updated');
    assert.equal(r.commentId, 777);
    assert.deepEqual(calls.filter((c) => c.method === 'GET').map((c) => c.url.searchParams.get('page')), ['1', '2']);
  });

  test('stops paginating at maxPages and skips creating when more pages remain', async () => {
    const { impl, calls } = mockGitHub((method) => (method === 'GET' ? { json: comments(100) } : { status: 201, json: { id: 1 } }));
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'b', token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(r.action, 'skipped-incomplete-scan');
    assert.equal(r.truncatedScan, true);
    assert.equal(r.commentId, null);
    assert.equal(calls.filter((c) => c.method === 'GET').length, 5);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  });

  test('requires a token outside dry-run and surfaces HTTP errors', async () => {
    await assert.rejects(upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 1, marker: MARKER, body: 'b' }), /token is required/);
    const { impl } = mockGitHub(() => ({ status: 403, json: { message: 'Resource not accessible' } }));
    await assert.rejects(
      upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 1, marker: MARKER, body: 'b', token: 't', fetchImpl: impl, apiBaseUrl: API }),
      (err) => err.status === 403,
    );
  });
});

describe('isExpectedBotAuthor', () => {
  test('accepts omitted users, bots, and [bot] logins; rejects humans', () => {
    assert.equal(isExpectedBotAuthor(undefined), true);
    assert.equal(isExpectedBotAuthor(null, 'someone'), true);
    assert.equal(isExpectedBotAuthor({ login: 'github-actions[bot]', type: 'Bot' }), true);
    assert.equal(isExpectedBotAuthor({ login: 'my-app[bot]', type: 'User' }), true);
    assert.equal(isExpectedBotAuthor({ login: 'automation', type: 'Bot' }), true);
    assert.equal(isExpectedBotAuthor({ login: 'alice', type: 'User' }), false);
    assert.equal(isExpectedBotAuthor({}), false);
  });

  test('expectedAuthor requires an exact login match', () => {
    assert.equal(isExpectedBotAuthor({ login: 'autopilot-pat-user', type: 'User' }, 'autopilot-pat-user'), true);
    assert.equal(isExpectedBotAuthor({ login: 'github-actions[bot]', type: 'Bot' }, 'autopilot-pat-user'), false);
    assert.equal(isExpectedBotAuthor({ login: 'alice', type: 'User' }, ''), false);
  });
});

describe('upsertIssueComment author verification', () => {
  const human = { login: 'alice', type: 'User' };
  const bot = { login: 'github-actions[bot]', type: 'Bot' };

  test('ignores a human comment that starts with the marker and PATCHes the bot comment', async () => {
    const { impl, calls } = mockGitHub((method, url) => {
      if (method === 'GET') return { json: [{ id: 10, body: `${MARKER}\nhuman copy`, user: human }, { id: 20, body: `${MARKER}\nbot`, user: bot }] };
      if (method === 'PATCH' && url.pathname === '/repos/o/r/issues/comments/20') return { json: { id: 20 } };
      return { status: 403 };
    });
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'b', token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(r.action, 'updated');
    assert.equal(r.commentId, 20);
    assert.equal(calls.some((c) => c.url.pathname.endsWith('/comments/10')), false);
  });

  test('creates a new bot comment when only a human comment carries the marker', async () => {
    const { impl, calls } = mockGitHub((method) => {
      if (method === 'GET') return { json: [{ id: 10, body: `${MARKER}\nhuman copy`, user: human }] };
      if (method === 'POST') return { status: 201, json: { id: 30 } };
      return { status: 403 };
    });
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'b', token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(r.action, 'created');
    assert.equal(r.commentId, 30);
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0);
  });

  test('expectedAuthor selects the configured login only', async () => {
    const { impl } = mockGitHub((method) => {
      if (method === 'GET') return { json: [{ id: 20, body: MARKER, user: bot }, { id: 40, body: MARKER, user: { login: 'svc', type: 'User' } }] };
      if (method === 'PATCH') return { json: { id: 40 } };
      return { status: 403 };
    });
    const r = await upsertIssueComment({ owner: 'o', repo: 'r', issueNumber: 7, marker: MARKER, body: 'b', token: 't', fetchImpl: impl, apiBaseUrl: API, expectedAuthor: 'svc' });
    assert.equal(r.commentId, 40);
  });

  test('findOpenIssueByMarker skips human-authored Issues carrying the marker', async () => {
    const AUDIT = '<!-- ai-weekly-audit -->';
    const { impl } = mockGitHub(() => ({ json: [{ number: 1, body: AUDIT, user: human }, { number: 2, body: AUDIT, user: bot }] }));
    const issue = await findOpenIssueByMarker({ owner: 'o', repo: 'r', marker: AUDIT, token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(issue.number, 2);
    const { impl: humanOnly } = mockGitHub(() => ({ json: [{ number: 1, body: AUDIT, user: human }] }));
    assert.equal(await findOpenIssueByMarker({ owner: 'o', repo: 'r', marker: AUDIT, token: 't', fetchImpl: humanOnly, apiBaseUrl: API }), null);
  });
});

describe('findOpenIssueByMarker', () => {
  const AUDIT = '<!-- ai-weekly-audit -->';

  test('ignores PR items and returns the matching open Issue', async () => {
    const { impl, calls } = mockGitHub(() => ({
      json: [
        { number: 1, body: `${AUDIT} pr`, pull_request: { url: 'x' } },
        { number: 2, body: 'unrelated' },
        { number: 3, body: `${AUDIT}\nreport` },
      ],
    }));
    const issue = await findOpenIssueByMarker({ owner: 'o', repo: 'r', marker: AUDIT, labels: ['ai-audit', 'weekly'], token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(issue.number, 3);
    const url = calls[0].url;
    assert.equal(url.pathname, '/repos/o/r/issues');
    assert.equal(url.searchParams.get('state'), 'open');
    assert.equal(url.searchParams.get('per_page'), '100');
    assert.equal(url.searchParams.get('labels'), 'ai-audit,weekly');
  });

  test('returns null when only PRs carry the marker', async () => {
    const { impl } = mockGitHub(() => ({ json: [{ number: 1, body: AUDIT, pull_request: {} }] }));
    assert.equal(await findOpenIssueByMarker({ owner: 'o', repo: 'r', marker: AUDIT, token: 't', fetchImpl: impl, apiBaseUrl: API }), null);
  });

  test('searches across pages and tolerates null bodies', async () => {
    const { impl } = mockGitHub((method, url) => {
      const page = Number(url.searchParams.get('page'));
      if (page === 1) return { json: Array.from({ length: 100 }, (_, i) => ({ number: i + 1, body: null })) };
      return { json: [{ number: 499, body: `quoted ${AUDIT} inline` }, { number: 500, body: `${AUDIT}\nbody` }] };
    });
    const issue = await findOpenIssueByMarker({ owner: 'o', repo: 'r', marker: AUDIT, token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(issue.number, 500);
  });
});

describe('findLatestBotCommentByMarker', () => {
  const PROTO = '<!-- ai-prototype -->';
  const ghBot = { login: 'github-actions[bot]', type: 'Bot' };
  const otherBot = { login: 'third-party-app[bot]', type: 'Bot' };
  const human = { login: 'alice', type: 'User' };

  test('returns the latest github-actions[bot] comment carrying the marker and ignores humans / third-party / userless items', async () => {
    const { impl } = mockGitHub(() => ({
      json: [
        { id: 1, body: `${PROTO}\nfirst`, user: ghBot },
        { id: 2, body: `${PROTO}\nlatest-trusted`, user: ghBot },
        { id: 3, body: `${PROTO}\nspoofed-by-other-bot`, user: otherBot },
        { id: 4, body: `${PROTO}\nspoofed-by-human`, user: human },
        { id: 5, body: `${PROTO}\nmissing-user` },
      ],
    }));
    const hit = await findLatestBotCommentByMarker({ owner: 'o', repo: 'r', issueNumber: 4, marker: PROTO, token: 't', fetchImpl: impl, apiBaseUrl: API });
    assert.equal(hit.id, 2);
  });

  test('returns null on a truncated scan so an older comment is never mistaken for the latest status', async () => {
    const { impl } = mockGitHub(() => ({
      json: [{ id: 1, body: `${PROTO}\nstale`, user: ghBot }, ...comments(99, 2)],
    }));
    const hit = await findLatestBotCommentByMarker({ owner: 'o', repo: 'r', issueNumber: 4, marker: PROTO, token: 't', maxPages: 1, fetchImpl: impl, apiBaseUrl: API });
    assert.equal(hit, null);
  });

  test('returns null without a token or positive issueNumber without making HTTP calls', async () => {
    const { impl, calls } = mockGitHub(() => ({ json: [] }));
    assert.equal(await findLatestBotCommentByMarker({ owner: 'o', repo: 'r', issueNumber: 4, marker: PROTO, token: '', fetchImpl: impl, apiBaseUrl: API }), null);
    assert.equal(await findLatestBotCommentByMarker({ owner: 'o', repo: 'r', issueNumber: 0, marker: PROTO, token: 't', fetchImpl: impl, apiBaseUrl: API }), null);
    assert.equal(calls.length, 0);
  });
});
