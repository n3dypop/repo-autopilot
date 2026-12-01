import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorkflowYaml } from '../scripts/validate-repo.mjs';
import { hasMarker } from '../scripts/lib/github-comment.mjs';
import {
  fetchMonthlyCostData,
  computeCreditBalanceAndMenu,
  formatMonthlyReportIssue,
  runMonthlyCostReport,
  normalizeCostRecord,
  buildSummaryUrl,
  monthlyReportMarker,
  currentUtcMonth,
  daysRemainingInMonth,
  main,
  REPORT_LABEL,
} from '../scripts/run-monthly-cost-report.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run-monthly-cost-report.mjs');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'monthly-cost-report.yml');
const quiet = { log() {}, warn() {}, error() {} };
const NOW = new Date('2026-11-22T00:05:00Z');
const MONTH = '2026-11';

const RECORDS = [
  // cost-tracker webhook payload shape
  { timestamp: '2026-11-03T10:00:00Z', repository: 'acme/app', layer: 'layer1', claude: { usd: 1.25 }, openai: [{ usd: 0.5 }], openai_usd: 0.5 },
  { timestamp: '2026-11-10T10:00:00Z', repository: 'acme/app', layer: 'layer2', claude: { usd: 2.0 }, openai_usd: 0.25 },
  // flat provider records
  { timestamp: '2026-11-12T10:00:00Z', repository: 'acme/lib', layer: 'layer5', provider: 'openai', usd: 3.0 },
  { month: '2026-11', repository: 'acme/lib', layer: 'layer3', provider: 'anthropic', usd: 1.0 },
  // outside the month -> ignored
  { timestamp: '2026-10-30T10:00:00Z', repository: 'acme/app', layer: 'layer1', claude: { usd: 99 } },
];

function jsonResponse(status, data, headers = {}) {
  const text = data === undefined ? '' : JSON.stringify(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => text,
  };
}

/** Fake GitHub API: records calls and answers by method + path. */
function fakeGitHub({ openIssues = [], labelRejected = false, linkNext = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: u.pathname, search: u.search, body, headers: init.headers });
    if (method === 'GET' && u.pathname.endsWith('/issues')) {
      return jsonResponse(200, openIssues, linkNext ? { link: '<https://api.github.com/x?page=2>; rel="next"' } : {});
    }
    if (method === 'PATCH') return jsonResponse(200, { number: Number(u.pathname.split('/').pop()), html_url: 'https://github.com/o/r/issues/7' });
    if (method === 'POST' && u.pathname.endsWith('/issues')) {
      if (labelRejected && body.labels) return jsonResponse(422, { message: 'Validation Failed' });
      return jsonResponse(201, { number: 42, html_url: 'https://github.com/o/r/issues/42' });
    }
    return jsonResponse(404, { message: 'not found' });
  };
  return { calls, fetchImpl };
}

describe('workflow', () => {
  test('monthly-cost-report.yml passes validateWorkflowYaml with 0 errors', async () => {
    const content = await readFile(WORKFLOW, 'utf8');
    assert.deepEqual(validateWorkflowYaml(content, 'monthly-cost-report.yml'), []);
  });

  test('workflow has the required triggers, permissions, concurrency and isolation', async () => {
    const content = (await readFile(WORKFLOW, 'utf8')).replace(/\r\n?/g, '\n');
    assert.match(content, /- cron: '0 0 22 \* \*'/);
    assert.match(content, /^\s{2}workflow_dispatch:/m);
    assert.match(content, /^\s{2}workflow_call:/m);
    for (const input of ['month', 'anthropic_budget_usd', 'openai_budget_usd', 'flagship_repos']) {
      assert.equal(content.match(new RegExp(`^\\s{6}${input}:`, 'gm'))?.length, 2, `${input} declared for dispatch and call`);
    }
    assert.match(content, /COST_WEBHOOK_URL:\n\s+required: false/);
    assert.match(content, /COST_WEBHOOK_TOKEN:\n\s+required: false/);
    assert.match(content, /^permissions:\n {2}contents: read\n {2}issues: write$/m);
    assert.match(content, /group: monthly-cost-report-\$\{\{ github\.repository \}\}\n\s+cancel-in-progress: true/);
    assert.match(content, /timeout-minutes: 10/);
    assert.match(content, /node \/tmp\/repo-autopilot\/scripts\/run-monthly-cost-report\.mjs/);
    assert.doesNotMatch(content, /pull_request_target|actions\/checkout/);
  });

  test('validator rejects a variant that clones repo-autopilot into the workspace', async () => {
    const content = (await readFile(WORKFLOW, 'utf8')).replace('git init -q /tmp/repo-autopilot', 'git clone https://github.com/o/repo-autopilot.git repo-autopilot');
    assert.ok(validateWorkflowYaml(content, 'monthly-cost-report.yml').length > 0);
  });
});

describe('helpers', () => {
  test('month helpers', () => {
    assert.equal(currentUtcMonth(new Date('2026-01-31T23:59:59Z')), '2026-01');
    assert.equal(monthlyReportMarker('2026-11'), '<!-- ai-monthly-cost-report:2026-11 -->');
    assert.throws(() => monthlyReportMarker('2026-13'), TypeError);
    assert.equal(daysRemainingInMonth('2026-11', NOW), 9);
    assert.equal(daysRemainingInMonth('2026-10', NOW), 0);
    assert.equal(daysRemainingInMonth('2026-12', NOW), 31);
  });

  test('buildSummaryUrl appends /summary and month', () => {
    assert.equal(buildSummaryUrl('https://cost.example.com/hook/', '2026-11'), 'https://cost.example.com/hook/summary?month=2026-11');
    assert.equal(buildSummaryUrl('https://cost.example.com/summary', '2026-11'), 'https://cost.example.com/summary?month=2026-11');
  });

  test('normalizeCostRecord handles payload, flat and malformed records', () => {
    assert.deepEqual(normalizeCostRecord(RECORDS[0]), { repository: 'acme/app', layer: 'layer1', anthropicUsd: 1.25, openaiUsd: 0.5, month: '2026-11' });
    assert.equal(normalizeCostRecord({ provider: 'azure', usd: 1 }), null);
    assert.equal(normalizeCostRecord('nope'), null);
    assert.equal(normalizeCostRecord({ layer: 'layer9', claude: { usd: -5 } }).anthropicUsd, 0);
    assert.equal(normalizeCostRecord({ layer: 'layer9' }).layer, 'other');
  });
});

describe('MTD aggregation & utilization menu', () => {
  test('aggregates by provider, repo and layer; filters other months', async () => {
    const data = await fetchMonthlyCostData({ month: MONTH, records: RECORDS });
    assert.equal(data.records.length, 4);
    assert.ok(data.warnings.some((w) => /outside 2026-11/.test(w)));
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: data.records, now: NOW });
    assert.equal(r.providers.anthropic.spentUsd, 4.25);
    assert.equal(r.providers.openai.spentUsd, 3.75);
    assert.equal(r.providers.anthropic.remainingUsd, 45.75);
    assert.equal(r.providers.openai.remainingUsd, 46.25);
    assert.equal(r.total.spentUsd, 8);
    assert.equal(r.total.remainingUsd, 92);
    const repo = Object.fromEntries(r.byRepo.map((x) => [x.key, x.totalUsd]));
    assert.deepEqual(repo, { 'acme/app': 4, 'acme/lib': 4 });
    const layer = Object.fromEntries(r.byLayer.map((x) => [x.key, x]));
    assert.equal(layer.layer1.totalUsd, 1.75);
    assert.equal(layer.layer2.anthropicUsd, 2);
    assert.equal(layer.layer5.openaiUsd, 3);
    assert.equal(layer.layer3.anthropicUsd, 1);
  });

  test('high surplus -> full utilization menu with concrete dispatch commands', () => {
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: RECORDS.slice(0, 4), flagshipRepos: ['acme/app', 'bad repo!'], now: NOW });
    assert.equal(r.mode, 'utilize');
    // Offense-first: Product Evolution actions rank ahead of QA / audit actions.
    assert.deepEqual(r.menu.map((m) => m.id), ['layer5-pm-ideation', 'layer5-ai-prototype', 'layer2-max-targets', 'deep-audit']);
    assert.match(r.menu[0].commands[0], /-f layer=pm-ideation -f focus=/);
    const l2 = r.menu.find((m) => m.id === 'layer2-max-targets');
    assert.deepEqual(l2.estimateUsd, { min: 1.5, max: 3 });
    assert.equal(l2.maxRuns, Math.floor(45.75 / 3));
    assert.deepEqual(r.flagshipRepos, ['acme/app']);
    assert.equal(l2.commands[0], 'gh workflow run ai-qa-schedules.yml -R acme/app -f layer=nightly-tests -f max_targets=5');
    const { body, title } = formatMonthlyReportIssue(r, { generatedAt: NOW });
    assert.match(title, /AI Cost Report 2026-11 — \$92\.00 credit remaining/);
    assert.match(body, /max_targets=5/);
    assert.match(body, /\$1\.50–\$3\.00\/run/);
    assert.match(body, /gpt-6\.2-astra/);
    assert.match(body, /xhigh/);
    assert.match(body, /ai-prototype/);
    assert.match(body, /deep-audit/);
    assert.doesNotMatch(body, /Conserve budget/);
    assert.ok(hasMarker(body, monthlyReportMarker(MONTH)));
    assert.ok(body.startsWith('<!-- ai-monthly-cost-report:2026-11 -->'));
  });

  test('near cap (>= 90% spent) -> conservation warning, no menu', () => {
    const recs = [{ month: MONTH, repository: 'a/b', layer: 'layer2', anthropic_usd: 9.5, openai_usd: 9 }];
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: recs, budgets: { anthropic: 10, openai: 10 }, now: NOW });
    assert.equal(r.total.remainingUsd, 1.5);
    assert.equal(r.nearCap, true);
    assert.equal(r.mode, 'conserve');
    assert.deepEqual(r.menu, []);
    const { body } = formatMonthlyReportIssue(r, { generatedAt: NOW });
    assert.match(body, /Conserve budget/);
    assert.match(body, /Layer 1 PR guards only/);
    assert.match(body, /92\.5% of the monthly budget/);
  });

  test('surplus below $2.00 without near cap -> conserve', () => {
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: [], budgets: { anthropic: 1, openai: 0.5 }, now: NOW });
    assert.equal(r.nearCap, false);
    assert.equal(r.total.remainingUsd, 1.5);
    assert.equal(r.mode, 'conserve');
    assert.match(formatMonthlyReportIssue(r).body, /below the \$2\.00 utilization threshold/);
  });

  test('provider-specific exhaustion filters actions billed to that provider', () => {
    const recs = [{ month: MONTH, repository: 'a/b', layer: 'layer2', provider: 'anthropic', usd: 49.5 }];
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: recs, now: NOW });
    assert.equal(r.mode, 'utilize');
    assert.deepEqual(r.menu.map((m) => m.id), ['layer5-pm-ideation']);
  });

  test('REQ-013: spend unknown / historical month withhold the menu; unattributed totals not billed to OpenAI', async () => {
    const unknown = computeCreditBalanceAndMenu({ month: MONTH, now: NOW, spendUnknown: true });
    assert.deepEqual(unknown.menu, []);
    assert.equal(unknown.mode, 'unknown');
    assert.match(formatMonthlyReportIssue(unknown, { collector: { configured: true, attempted: true, ok: false, error: 'HTTP 503' } }).body, /summary unavailable/i);
    const past = computeCreditBalanceAndMenu({ month: '2026-10', now: NOW });
    assert.equal(past.daysRemaining, 0);
    assert.equal(past.mode, 'expired');
    assert.equal(daysRemainingInMonth('2026-10', new Date('2026-11-01T00:00:00Z')), 0);
    const agg = computeCreditBalanceAndMenu({ month: MONTH, now: NOW, aggregates: [{ anthropicUsd: 0, openaiUsd: 0, unattributedUsd: 7, byRepo: [['a/b', { anthropicUsd: 0, openaiUsd: 0, totalUsd: 7 }]], byLayer: [] }] });
    assert.equal(agg.providers.openai.spentUsd, 0);
    assert.equal(agg.unattributedUsd, 7);
    assert.equal(agg.byRepo[0].openaiUsd, 0);
    assert.equal(agg.byRepo[0].unattributedUsd, 7);
    assert.equal(agg.total.spentUsd, 7);
    // Every advertised action is affordable at least once.
    const tight = computeCreditBalanceAndMenu({ month: MONTH, now: NOW, budgets: { anthropic: 2.9, openai: 1.4 } });
    for (const m of tight.menu) assert.ok(m.maxRuns >= 1, m.id);
  });

  test('REQ-013: unrecognized collector shape marks the collector failed', async () => {
    const res = await fetchMonthlyCostData({ month: MONTH, webhookSummaryUrl: 'https://c.example.invalid', fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"hello":1}' }) });
    assert.equal(res.collector.ok, false);
    assert.match(res.collector.error, /unrecognized/);
  });

  test('REQ-013: a marker Issue by a non-bot author is never updated', async () => {
    const { upsertMonthlyReportIssue, isTrustedReportAuthor } = await import('../scripts/run-monthly-cost-report.mjs');
    assert.ok(isTrustedReportAuthor(undefined));
    assert.ok(isTrustedReportAuthor({ login: 'ci-user', type: 'User' }, 'ci-user'));
    assert.ok(!isTrustedReportAuthor({ login: 'mallory', type: 'User' }));
    const methods = [];
    const r = await upsertMonthlyReportIssue({
      owner: 'o', repo: 'r', month: MONTH, title: 't', body: 'b', token: 'x', logger: quiet,
      fetchImpl: async (_u, { method = 'GET' } = {}) => {
        methods.push(method);
        const data = method === 'GET' ? [{ number: 3, body: monthlyReportMarker(MONTH), user: { login: 'mallory', type: 'User' } }] : { number: 4 };
        return { ok: true, status: method === 'POST' ? 201 : 200, headers: { get: () => null }, text: async () => JSON.stringify(data) };
      },
    });
    assert.deepEqual(methods, ['GET', 'POST']);
    assert.equal(r.issueNumber, 4);
  });

  test('overspend never yields negative remaining credit', () => {
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: [{ month: MONTH, provider: 'openai', usd: 80 }], now: NOW });
    assert.equal(r.providers.openai.remainingUsd, 0);
    assert.equal(r.total.remainingUsd, 50);
  });
});

describe('webhook summary', () => {
  test('GET <base>/summary?month= with Bearer token; aggregate response parsed', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return jsonResponse(200, {
        month: MONTH,
        anthropic_usd: 12.5,
        openai_usd: 7.25,
        by_repo: { 'acme/app': { anthropic_usd: 10, openai_usd: 5 }, 'acme/lib': 4.75 },
        by_layer: { layer1: { anthropic_usd: 2.5, openai_usd: 1.25 }, layer2: { anthropic_usd: 10, openai_usd: 6 } },
      });
    };
    const data = await fetchMonthlyCostData({ month: MONTH, webhookSummaryUrl: 'https://cost.example.com/hook', webhookToken: 'tok123', fetchImpl });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://cost.example.com/hook/summary?month=2026-11');
    assert.equal(seen[0].init.method, 'GET');
    assert.equal(seen[0].init.headers.Authorization, 'Bearer tok123');
    assert.deepEqual(data.collector, { configured: true, attempted: true, ok: true, status: 200, error: null });
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: data.records, aggregates: data.aggregates, now: NOW });
    assert.equal(r.providers.anthropic.spentUsd, 12.5);
    assert.equal(r.providers.openai.spentUsd, 7.25);
    assert.equal(r.byRepo.find((x) => x.key === 'acme/lib').totalUsd, 4.75);
    assert.equal(r.byLayer.find((x) => x.key === 'layer2').totalUsd, 16);
  });

  test('records-array response is aggregated locally; no token -> no Authorization header', async () => {
    let headers;
    const fetchImpl = async (_url, init) => {
      headers = init.headers;
      return jsonResponse(200, { records: RECORDS.slice(0, 2) });
    };
    const data = await fetchMonthlyCostData({ month: MONTH, webhookSummaryUrl: 'https://cost.example.com', fetchImpl });
    assert.equal(headers.Authorization, undefined);
    assert.equal(data.records.length, 2);
  });

  test('HTTP failure / network error / bad JSON are non-fatal and never leak URL or token', async () => {
    const secretUrl = 'https://secret-collector.example.com/hook-abc';
    for (const fetchImpl of [
      async () => jsonResponse(500, { error: 'boom' }),
      async () => { throw new TypeError(`fetch failed for ${secretUrl}/summary?month=2026-11 token tok999`); },
      async () => ({ ok: true, status: 200, text: async () => '<html>' }),
    ]) {
      const data = await fetchMonthlyCostData({ month: MONTH, webhookSummaryUrl: secretUrl, webhookToken: 'tok999', fetchImpl });
      assert.equal(data.collector.ok, false);
      assert.ok(data.collector.error);
      const all = JSON.stringify(data);
      assert.doesNotMatch(all, /secret-collector|tok999/);
      const r = computeCreditBalanceAndMenu({ month: MONTH, records: data.records, aggregates: data.aggregates, now: NOW });
      assert.equal(r.total.spentUsd, 0);
      assert.match(formatMonthlyReportIssue(r, { collector: data.collector }).body, /Cost collector summary unavailable/);
    }
  });

  test('mismatched month in collector response is rejected non-fatally', async () => {
    const data = await fetchMonthlyCostData({ month: MONTH, webhookSummaryUrl: 'https://c.example.com', fetchImpl: async () => jsonResponse(200, { month: '2026-10', anthropic_usd: 9 }) });
    assert.equal(data.collector.ok, false);
    assert.equal(data.aggregates.length, 0);
  });

  test('unconfigured collector -> $0.00 report with notice and no fetch', async () => {
    let called = false;
    const data = await fetchMonthlyCostData({ month: MONTH, fetchImpl: async () => { called = true; } });
    assert.equal(called, false);
    assert.equal(data.collector.configured, false);
    const r = computeCreditBalanceAndMenu({ month: MONTH, records: data.records, now: NOW });
    const { body } = formatMonthlyReportIssue(r, { collector: data.collector });
    assert.match(body, /Cost collector not configured/);
    assert.match(body, /\*\*\$0\.00\*\*/);
  });

  test('unreadable records file is a warning, not a crash', async () => {
    const data = await fetchMonthlyCostData({ month: MONTH, recordsJsonPath: path.join(os.tmpdir(), 'does-not-exist-xyz.json') });
    assert.equal(data.records.length, 0);
    assert.ok(data.warnings.some((w) => /cannot read records file/.test(w)));
  });
});

describe('Issue upsert', () => {
  const base = { env: {}, records: RECORDS.slice(0, 4), repository: 'o/r', token: 't', now: () => NOW, logger: quiet, summaryPath: null, month: MONTH };

  test('creates a labeled Issue when the month marker is absent', async () => {
    const gh = fakeGitHub({ openIssues: [{ number: 3, body: monthlyReportMarker('2026-10') }, { number: 4, pull_request: {}, body: monthlyReportMarker(MONTH) }] });
    const res = await runMonthlyCostReport({ ...base, fetchImpl: gh.fetchImpl });
    assert.equal(res.issue.action, 'created');
    assert.equal(res.issue.issueNumber, 42);
    const post = gh.calls.find((c) => c.method === 'POST');
    assert.equal(post.path, '/repos/o/r/issues');
    assert.deepEqual(post.body.labels, [REPORT_LABEL]);
    assert.ok(post.body.body.startsWith(monthlyReportMarker(MONTH)));
    assert.equal(post.headers.Authorization, 'Bearer t');
    assert.equal(gh.calls.filter((c) => c.method === 'PATCH').length, 0);
  });

  test('PATCHes the open Issue for the same YYYY-MM instead of creating a duplicate', async () => {
    const gh = fakeGitHub({ openIssues: [{ number: 7, body: `${monthlyReportMarker(MONTH)}\nold body` }] });
    const res = await runMonthlyCostReport({ ...base, fetchImpl: gh.fetchImpl });
    assert.equal(res.issue.action, 'updated');
    assert.equal(res.issue.issueNumber, 7);
    const patch = gh.calls.find((c) => c.method === 'PATCH');
    assert.equal(patch.path, '/repos/o/r/issues/7');
    assert.match(patch.body.body, /AI Cost Report — 2026-11/);
    assert.equal(gh.calls.filter((c) => c.method === 'POST').length, 0);
  });

  test('falls back to creating without labels on HTTP 422', async () => {
    const gh = fakeGitHub({ labelRejected: true });
    const res = await runMonthlyCostReport({ ...base, fetchImpl: gh.fetchImpl });
    assert.equal(res.issue.action, 'created');
    assert.equal(res.issue.labeled, false);
    const posts = gh.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 2);
    assert.equal(posts[1].body.labels, undefined);
  });

  test('incomplete open-Issue scan (INCOMPLETE_SCAN) skips creation gracefully', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ number: i + 100, body: 'unrelated' }));
    const gh = fakeGitHub({ openIssues: full, linkNext: true });
    const res = await runMonthlyCostReport({ ...base, fetchImpl: gh.fetchImpl });
    assert.equal(res.issue.action, 'skipped-incomplete-scan');
    assert.equal(gh.calls.filter((c) => c.method !== 'GET').length, 0);
  });

  test('missing token or malformed repo fails loudly outside dry-run', async () => {
    await assert.rejects(runMonthlyCostReport({ ...base, token: '', fetchImpl: fakeGitHub().fetchImpl }), /token is required/);
    await assert.rejects(runMonthlyCostReport({ ...base, repository: 'nope', fetchImpl: fakeGitHub().fetchImpl }), /owner\/name/);
  });

  test('writes the Markdown summary to the step summary path', async () => {
    const writes = [];
    const gh = fakeGitHub();
    const res = await runMonthlyCostReport({ ...base, fetchImpl: gh.fetchImpl, summaryPath: '/tmp/summary.md', appendFileImpl: async (p, t) => writes.push([p, t]) });
    assert.equal(res.summaryWritten, true);
    assert.equal(writes[0][0], '/tmp/summary.md');
    assert.match(writes[0][1], /Surplus credit utilization/);
  });
});

describe('CLI', () => {
  test('main --dry-run makes no network calls and defaults month to current UTC', async () => {
    let calls = 0;
    const logs = [];
    const res = await main(['--dry-run', '--flagship-repos', 'acme/app,acme/web'], { COST_WEBHOOK_URL: 'https://c.example.com' }, {
      fetchImpl: async () => { calls++; },
      now: () => NOW,
      logger: { log: (m) => logs.push(m), warn() {} },
      summaryPath: null,
    });
    assert.equal(calls, 0);
    assert.equal(res.issue.action, 'dry-run');
    assert.equal(res.month, MONTH);
    assert.deepEqual(res.report.flagshipRepos, ['acme/app', 'acme/web']);
    assert.match(logs.join('\n'), /ai-monthly-cost-report:2026-11/);
  });

  test('main rejects invalid month and budget', async () => {
    await assert.rejects(main(['--dry-run', '--month', '2026-1'], {}, { logger: quiet, summaryPath: null }), /YYYY-MM/);
    await assert.rejects(main(['--dry-run', '--openai-budget-usd=-3'], {}, { logger: quiet, summaryPath: null }), /non-negative/);
    await assert.rejects(main(['--bogus'], {}, { logger: quiet }), /Unknown option/);
  });

  test('subprocess --dry-run with --records-json prints the report and exits 0', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'monthly-cost-'));
    try {
      const curMonth = currentUtcMonth();
      const liveRecords = JSON.parse(JSON.stringify(RECORDS).split(MONTH).join(curMonth));
      const recordsPath = path.join(dir, 'records.json');
      await writeFile(recordsPath, JSON.stringify(liveRecords));
      const env = { ...process.env, GITHUB_STEP_SUMMARY: '', COST_WEBHOOK_URL: '', GITHUB_TOKEN: '', GH_TOKEN: '' };
      const { stdout } = await execFileP(process.execPath, [SCRIPT, '--dry-run', '--month', curMonth, '--records-json', recordsPath, '--anthropic-budget-usd', '20', '--repo', 'o/r'], { env });
      assert.match(stdout, new RegExp(`<!-- ai-monthly-cost-report:${curMonth} -->`));
      assert.match(stdout, /\$4\.25/);
      assert.match(stdout, /\$15\.75/);
      assert.match(stdout, /max_targets=5/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
