import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseYamlTree } from '../scripts/validate-repo.mjs';
import {
  filterCompliantProposals,
  parseProductMdContract,
  publishGitHubDiscussion,
  runPrepare,
} from '../scripts/run-layer5-product.mjs';
import {
  computeCreditBalanceAndMenu,
  upsertMonthlyReportIssue,
  runMonthlyCostReport,
} from '../scripts/run-monthly-cost-report.mjs';

const month = '2026-11';
const now = () => new Date('2026-11-22T00:00:00Z');
const quiet = { log() {}, warn() {} };
const response = (data, { status = 200, link = null } = {}) => ({
  ok: status < 300,
  status,
  headers: { get: () => link },
  text: async () => JSON.stringify(data),
});
const readYaml = async (file) => parseYamlTree(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
const children = (node) => (node?.children ?? []).filter((n) => !n.item && n.key !== null);
const get = (node, key) => children(node).find((n) => n.key === key);
const permissions = (node) => Object.fromEntries(children(get(node, 'permissions')).map((n) => [n.key, n.value]));

test('every Layer 5 caller covers the invoked workflow permission envelope', async () => {
  const rank = { none: 0, read: 1, write: 2 };
  const missing = [];
  for (const [file, names] of [
    ['ai-qa-events.yml', ['product-prototype']],
    ['ai-qa-schedules.yml', ['ux-friction', 'pm-ideation']],
  ]) {
    const caller = await readYaml('templates/child-workflows/' + file);
    for (const name of names) {
      const job = get(get(caller, 'jobs'), name);
      const [, calledFile] = get(job, 'uses').value.match(/\/\.github\/workflows\/([^@]+)@/);
      const called = await readYaml('.github/workflows/' + calledFile);
      const granted = permissions(job);
      for (const target of children(get(called, 'jobs'))) {
        const required = get(target, 'permissions') ? permissions(target) : permissions(called);
        for (const [scope, level] of Object.entries(required)) {
          if (rank[granted[scope] ?? 'none'] < rank[level]) missing.push(name + '/' + target.key + ' ' + scope + ':' + level);
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('TODO template examples never enter the parsed policy', () => {
  const contract = parseProductMdContract('## Strict Non-Goals\n- No pricing changes\n- TODO: e.g. "no native app"\n');
  assert.deepEqual(contract.nonGoals, ['No pricing changes']);
});

test('a proposal touching one item in a compound non-goal is dropped', () => {
  const item = { title: 'Redesign billing', implementation_sketch: 'Update billing', touches_non_goal: false };
  assert.equal(filterCompliantProposals([item], ['Never change pricing, billing, or payment flows.']).dropped.length, 1);
});

test('missing Discussion categories stop before mutation', async () => {
  let calls = 0;
  await assert.rejects(
    publishGitHubDiscussion({
      owner: 'example',
      repo: 'product',
      token: 'test',
      title: 'Idea',
      body: 'Details',
      fetchImpl: async () => {
        calls++;
        return response({ data: { repository: { id: 'R', discussionCategories: { nodes: [] } } } });
      },
    }),
    /enable Discussions/i,
  );
  assert.equal(calls, 1);
});

test('a GraphQL mutation with partial data and errors still fails', async () => {
  let calls = 0;
  await assert.rejects(
    publishGitHubDiscussion({
      owner: 'example',
      repo: 'product',
      token: 'test',
      title: 'Idea',
      body: 'Details',
      fetchImpl: async () =>
        ++calls === 1
          ? response({ data: { repository: { id: 'R', discussionCategories: { nodes: [{ id: 'C', name: 'Ideas' }] } } } })
          : response({ data: { createDiscussion: null }, errors: [{ message: 'Write failed' }] }),
    }),
    /Write failed/,
  );
  assert.equal(calls, 2);
});

test('prototype preparation fails closed for a default-on contract', async () => {
  const prepared = await runPrepare({
    mode: 'prototype',
    tier: 'S',
    runtime: 'node',
    productMdSource: 'strategy',
    readFileImpl: async (p) => (p === 'strategy' ? '```autopilot\nfeature_flag_default: on\n```' : ''),
  }).catch((err) => {
    assert.match(err.message, /default.off|feature.flag.default/i);
    return { run: false };
  });
  assert.equal(prepared.run, false);
});

test('collector failure still writes the summary and withholds surplus dispatches', async () => {
  let summary = '';
  const result = await runMonthlyCostReport({
    month,
    now,
    logger: quiet,
    env: { GITHUB_TOKEN: 'test' },
    repository: 'example/product',
    webhookSummaryUrl: 'https://collector.example.invalid/cost',
    summaryPath: 'in-memory',
    appendFileImpl: async (_path, body) => {
      summary = body;
    },
    fetchImpl: async (u, i = {}) => {
      if (new URL(u).hostname === 'collector.example.invalid') return response({}, { status: 503 });
      return i.method === 'POST' ? response({ number: 1 }, { status: 201 }) : response([]);
    },
  });
  assert.equal(result.collector.ok, false);
  assert.match(summary, /summary unavailable/i);
  assert.deepEqual(result.report.menu, []);
});

test('a historical month never advertises spendable expiring credit', () => {
  const report = computeCreditBalanceAndMenu({ month: '2026-10', now: now() });
  assert.equal(report.daysRemaining, 0);
  assert.deepEqual(report.menu, []);
});

test('a paginated matching month is updated, with no new Issue', async () => {
  const methods = [];
  const result = await upsertMonthlyReportIssue({
    owner: 'example',
    repo: 'product',
    month,
    title: 'Updated',
    body: 'Report',
    token: 'test',
    fetchImpl: async (request, { method = 'GET' } = {}) => {
      methods.push(method);
      if (method === 'PATCH') return response({ number: 9 });
      const page = new URL(request).searchParams.get('page');
      const user = { login: 'github-actions[bot]', type: 'Bot' };
      return page === '1'
        ? response([{ number: 8, body: '<!-- ai-monthly-cost-report:2026-10 -->', user }], {
            link: '<https://api.github.com/repos/example/product/issues?page=2>; rel="next"',
          })
        : response([{ number: 9, body: '<!-- ai-monthly-cost-report:2026-11 -->', user }]);
    },
  });
  assert.equal(result.issueNumber, 9);
  assert.deepEqual(methods, ['GET', 'GET', 'PATCH']);
});
