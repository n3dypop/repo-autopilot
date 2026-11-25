import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { getTriggers, minNodeMajor, validateStrictJsonSchema, validateTiers, validateWorkflowYaml } from '../scripts/validate-repo.mjs';
import { callResponsesApi, extractOutputText, sanitizeAndTruncateDiff } from '../scripts/lib/openai-client.mjs';
import { recordWorkflowCost, resolveTierConfig } from '../scripts/lib/cost-tracker.mjs';
import { findOpenIssueByMarker, upsertIssueComment } from '../scripts/lib/github-comment.mjs';
import { checkCoverageNetGain, verifyTestOnlyChanges } from '../scripts/lib/coverage-parser.mjs';

test('checks strict object contracts inside nullable tuple entries', () => {
  const errors = validateStrictJsonSchema({
    type: 'array',
    prefixItems: [
      { type: ['object', 'null'], properties: [], required: [], additionalProperties: false },
      { type: 'object', properties: { id: { type: 'string' } }, required: ['id', 'id'], additionalProperties: false },
    ],
  });
  assert.match(errors.join('\n'), /prefixItems\/0.*properties.*object/i);
  assert.match(errors.join('\n'), /prefixItems\/1.*duplicate/i);
});

test('applies the finite budget check to the deep-audit override', async () => {
  const tiers = JSON.parse(await readFile(new URL('../config/tiers.json', import.meta.url), 'utf8'));
  tiers.S.claude.deep_audit.max_budget_usd = JSON.parse('1e309');
  assert.match(validateTiers(tiers).join('\n'), /S\.claude\.deep_audit\.max_budget_usd/);
});

test('reads a multiline YAML flow event list', () => {
  assert.deepEqual(getTriggers('on: [push, # keep both events\n  pull_request]\n'), ['push', 'pull_request']);
});

test('rejects bypassed fork guard with OR fallback, missing concurrency group, and timeout-minutes on uses caller job', () => {
  const bypassedIf = [
    'on: pull_request',
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  cancel-in-progress: true',
    'jobs:',
    '  audit:',
    '    if: always() || github.event.pull_request.head.repo.full_name == github.repository',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    steps:',
    '      - run: echo ok',
  ].join('\n');
  const errs1 = validateWorkflowYaml(bypassedIf, 'pr.yml').join('\n');
  assert.match(errs1, /fork guard/i);
  assert.match(errs1, /group/i);

  const callerWithTimeout = [
    'on: workflow_dispatch',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  call-layer:',
    '    uses: org/repo-autopilot/.github/workflows/layer2-nightly-tests.yml@main',
    '    timeout-minutes: 20',
  ].join('\n');
  const errs2 = validateWorkflowYaml(callerWithTimeout, 'caller.yml').join('\n');
  assert.match(errs2, /timeout-minutes.*reusable|uses/i);
});

test('rejects folded run block cloning repo-autopilot into non-isolated path and trailing garbage in engines.node', () => {
  const foldedBadClone = [
    'on: workflow_dispatch',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  run-job:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    steps:',
    '      - run: >',
    '          git clone --depth 1',
    '          https://github.com/org/repo-autopilot.git',
    '          /tmp/repo-autopilot-bad',
  ].join('\n');
  assert.match(validateWorkflowYaml(foldedBadClone, 'layer2-nightly-tests.yml').join('\n'), /\/tmp\/repo-autopilot/);
  assert.equal(minNodeMajor('>=22.0.0 garbage-token'), null);
});

test('honors an HTTP-date Retry-After on 503 and parses only message content', async () => {
  const delays = [];
  let calls = 0;
  const result = await callResponsesApi({
    apiKey: 'test-key',
    model: 'gpt-6.2-astra',
    reasoningEffort: 'xhigh',
    input: 'fixture',
    schemaName: 'fixture',
    schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    now: () => Date.UTC(2026, 0, 1),
    sleepImpl: async (ms) => delays.push(ms),
    fetchImpl: async (endpoint, request) => {
      assert.equal(endpoint, 'https://api.openai.com/v1/responses');
      assert.equal(JSON.parse(request.body).text.format.strict, true);
      if (calls++ === 0) {
        return new Response('', { status: 503, headers: { 'Retry-After': 'Thu, 01 Jan 2026 00:00:04 GMT' } });
      }
      return Response.json({
        output_text: ' ',
        output: [
          { type: 'reasoning', content: [{ type: 'output_text', text: 'ignored' }] },
          { type: 'message', content: [{ type: 'output_text', text: '{' }, { type: 'output_text', text: '}' }] },
        ],
      });
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [4000]);
  assert.deepEqual(result.parsed, {});
  assert.throws(() => extractOutputText({ output: [{ type: 'reasoning', content: [{ type: 'output_text', text: '{}' }] }] }));
});

test('filters a binary lockfile before applying the UTF-8 budget', () => {
  const lock = 'diff --git a/vendor/bun.lockb b/vendor/bun.lockb\nBinary files differ\n';
  const header = 'diff --git a/src/fixture.js b/src/fixture.js\n';
  const notice = '\n...[TRUNCATED_TO_60KB]';
  const prefix = header + 'a'.repeat(61_440 - Buffer.byteLength(notice) - Buffer.byteLength(header) - 1);
  const result = sanitizeAndTruncateDiff(lock + prefix + '🚀'.repeat(10));
  assert.deepEqual(result.excludedFiles, ['vendor/bun.lockb']);
  assert.equal(result.truncated, true);
  assert.equal(result.finalBytes, Buffer.byteLength(result.text));
  assert.ok(result.finalBytes <= 61440);
  assert.equal(result.text, prefix + notice);
});

test('webhook transport failures resolve and retain the cost summary', async () => {
  const result = await recordWorkflowCost({
    env: { COST_WEBHOOK_URL: 'https://example.invalid/cost' },
    pricingData: {},
    claudeRaw: { total_cost_usd: 0.25 },
    logger: {},
    fetchImpl: async () => {
      throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' });
    },
  });
  assert.equal(result.summary.totalUsd, 0.25);
  assert.match(result.markdown, /Total Estimated USD.*0\.2500/);
  assert.deepEqual(result.webhook, { attempted: true, ok: false, status: null, error: 'timeout' });
});

test('redacts the webhook address from transport diagnostics', async () => {
  const target = 'https://example.invalid/fixture-private-path?secret=123';
  const result = await recordWorkflowCost({
    env: { COST_WEBHOOK_URL: target },
    pricingData: {},
    logger: {},
    fetchImpl: async (address) => {
      throw new TypeError(`Invalid URL: ${address}`);
    },
  });
  assert.equal(result.webhook.ok, false);
  assert.equal(JSON.stringify(result.warnings).includes('fixture-private-path'), false);
  assert.equal(String(result.webhook.error).includes('fixture-private-path'), false);
});

test('passes the scheduled PM and UX modes from the caller to the tier resolver', async () => {
  const template = await readFile(new URL('../templates/child-workflows/ai-qa-schedules.yml', import.meta.url), 'utf8');
  const pmMode = template.match(/^\s*mode:\s*['"]?(pm(?:-ideation)?)['"]?\s*$/m)?.[1];
  const uxMode = template.match(/^\s*mode:\s*['"]?(ux(?:-friction)?)['"]?\s*$/m)?.[1];
  assert.ok(pmMode);
  assert.ok(uxMode);
  const tiers = JSON.parse(await readFile(new URL('../config/tiers.json', import.meta.url), 'utf8'));
  const pmCfg = resolveTierConfig(tiers, 'S', 'layer5', { mode: pmMode });
  const uxCfg = resolveTierConfig(tiers, 'S', 'layer5', { mode: uxMode });
  assert.deepEqual([pmCfg.schedule, pmCfg.openai.model, pmCfg.openai.reasoningEffort], ['monthly', 'gpt-6.2-astra', 'xhigh']);
  assert.deepEqual([uxCfg.schedule, uxCfg.openai.model, uxCfg.openai.reasoningEffort], ['biweekly', 'gpt-6.2-sol', 'high']);
});

test('GitHub comment upsert never creates after a failed read or incomplete capped pagination when Link next exists', async () => {
  const methods = [];
  await assert.rejects(
    upsertIssueComment({
      owner: 'example',
      repo: 'fixture',
      issueNumber: 17,
      marker: '<!-- fixture -->',
      body: 'summary',
      token: 'test-token',
      fetchImpl: async (_url, { method }) => {
        methods.push(method);
        return new Response('temporarily unavailable', { status: 503 });
      },
    }),
    { status: 503 },
  );
  assert.deepEqual(methods, ['GET']);

  const cappedMethods = [];
  const cappedRes = await upsertIssueComment({
    owner: 'example',
    repo: 'fixture',
    issueNumber: 17,
    marker: '<!-- fixture -->',
    body: 'summary',
    token: 'test-token',
    maxPages: 2,
    fetchImpl: async (_url, { method = 'GET' } = {}) => {
      cappedMethods.push(method);
      return new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: 'other' }))), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          Link: '<https://api.github.com/repositories/1/issues/17/comments?page=3>; rel="next"',
        },
      });
    },
  });
  assert.deepEqual(cappedMethods, ['GET', 'GET']);
  assert.equal(cappedRes.action, 'skipped-incomplete-scan');
});

test('open issue dedup ignores PRs while paging to a matching issue', async () => {
  const marker = '<!-- fixture -->';
  const pages = [];
  const issue = await findOpenIssueByMarker({
    owner: 'example',
    repo: 'fixture',
    marker,
    token: 'test-token',
    fetchImpl: async (requestUrl) => {
      const query = new URL(requestUrl).searchParams;
      assert.equal(query.get('state'), 'open');
      pages.push(query.get('page'));
      return Response.json(
        pages.length === 1
          ? Array.from({ length: 100 }, () => ({ body: marker, pull_request: {} }))
          : [{ number: 71, body: marker }],
      );
    },
  });
  assert.equal(issue.number, 71);
  assert.deepEqual(pages, ['1', '2']);
});

test('Gate 2 validates every raw path before deduplication and preserves significant whitespace', () => {
  const traversalBehindValid = verifyTestOnlyChanges(['./tests/fixture.mjs', 'tests/../tests/fixture.mjs'], /^tests\/.*\.mjs$/);
  assert.equal(traversalBehindValid.ok, false);

  const trailingSpaceProd = verifyTestOnlyChanges(['tests/fixture.mjs', 'tests/fixture.mjs '], /^tests\/[^\s]+\.mjs$/);
  assert.equal(trailingSpaceProd.ok, false);
});

test('Gate 4 rejects an empty zero-line target newly listed as 100% covered', () => {
  const baseline = { total: { lines: { total: 10, covered: 7, pct: 70 } } };
  const after = { ...baseline, 'src/empty.mjs': { lines: { total: 0, covered: 0, pct: 100 } } };
  assert.equal(checkCoverageNetGain(baseline, after, ['src/empty.mjs']).ok, false);
});
