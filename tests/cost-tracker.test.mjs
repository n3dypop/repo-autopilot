import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadPricing,
  loadTiers,
  resolveTierConfig,
  calculateOpenAiCost,
  extractClaudeCost,
  formatCostSummaryMarkdown,
  buildCostSummary,
  recordWorkflowCost,
  findModelPricing,
  main,
} from '../scripts/lib/cost-tracker.mjs';

const pricing = await loadPricing();
const tiers = await loadTiers();
const silent = { warn: () => {}, log: () => {} };

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cost-tracker-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('calculateOpenAiCost', () => {
  test('bills cached input at the cached rate and the rest at the input rate', () => {
    // gpt-6.2-sol: input 2.0, cached 0.1, output 10.0 per 1M
    const r = calculateOpenAiCost({ input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 400_000 }, output_tokens: 100_000 }, 'gpt-6.2-sol', pricing);
    assert.equal(r.uncached_input_tokens, 600_000);
    assert.equal(r.inputUsd, 1.2);
    assert.equal(r.cachedUsd, 0.04);
    assert.equal(r.outputUsd, 1);
    assert.equal(r.usd, 2.24);
    assert.equal(r.priced, true);
  });

  test('no cache: full input rate; astra pricing', () => {
    const r = calculateOpenAiCost({ input_tokens: 2000, output_tokens: 500 }, 'gpt-6.2-astra', pricing);
    // 2000*8/1e6 + 500*40/1e6 = 0.016 + 0.02
    assert.equal(r.usd, 0.036);
    assert.equal(r.cached_tokens, 0);
  });

  test('accepts normalized usage shape and clamps cached > input', () => {
    const r = calculateOpenAiCost({ input_tokens: 100, cached_tokens: 500, output_tokens: 0 }, 'gpt-6.2-sol', pricing);
    assert.equal(r.cached_tokens, 100);
    assert.equal(r.uncached_input_tokens, 0);
    assert.equal(r.usd, 0.00001); // 100 * 0.1 / 1e6 = 0.00001
  });

  test('rounds to 6 decimal places', () => {
    const r = calculateOpenAiCost({ input_tokens: 1, output_tokens: 1 }, 'gpt-6.2-sol', pricing);
    assert.equal(r.usd, 0.000012); // 0.000002 + 0.00001
    const astra = calculateOpenAiCost({ input_tokens: 3, cached_tokens: 1, output_tokens: 0 }, 'gpt-6.2-astra', pricing);
    assert.equal(astra.usd, 0.000016); // 2*8/1e6 + 1*0.4/1e6 = 0.0000164 -> 6 dp
  });

  test('unknown model is priced at 0 and flagged; dated snapshot resolves by prefix', () => {
    const unknown = calculateOpenAiCost({ input_tokens: 1000 }, 'gpt-x', pricing);
    assert.equal(unknown.priced, false);
    assert.equal(unknown.usd, 0);
    const dated = calculateOpenAiCost({ input_tokens: 1_000_000 }, 'gpt-6.2-sol-2026-11-01', pricing);
    assert.equal(dated.priced, true);
    assert.equal(dated.usd, 2);
  });

  test('findModelPricing resolves anthropic model_id and claude-opus-5-5 / claude-sonnet-5-5 families', () => {
    assert.equal(findModelPricing(pricing.anthropic, 'claude-opus-4-6').key, 'opus');
    assert.equal(findModelPricing(pricing.anthropic, 'claude-opus-5-5').key, 'opus');
    assert.equal(findModelPricing(pricing.anthropic, 'claude-sonnet-5-5').key, 'sonnet');
  });
});

describe('extractClaudeCost', () => {
  test('prefers total_cost_usd', () => {
    assert.equal(extractClaudeCost({ total_cost_usd: 0.4321, usage: { input_tokens: 1e6 } }, pricing), 0.4321);
  });

  test('falls back to usage × pricing (sonnet default)', () => {
    const raw = { usage: { input_tokens: 100_000, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 1_000_000, output_tokens: 10_000 } };
    // sonnet (Dec 2026): 100k*2 + 100k*2.5 (cache write) + 1M*0.1 + 10k*10 per 1M = 0.2 + 0.25 + 0.1 + 0.1
    assert.equal(extractClaudeCost(raw, pricing), 0.65);
    // opus fallback model (Dec 2026): 100k*4 + 100k*5 + 1M*0.2 + 10k*20 = 0.4 + 0.5 + 0.2 + 0.2
    assert.equal(extractClaudeCost(raw, pricing, 'opus'), 1.3);
  });

  test('cache writes fall back to input_per_1m when cache_write_per_1m is absent', () => {
    const noWriteRate = {
      anthropic: { sonnet: { model_id: 'claude-sonnet-4-6', input_per_1m: 3.0, cached_input_per_1m: 0.3, output_per_1m: 15.0 } },
    };
    const raw = { usage: { input_tokens: 0, cache_creation_input_tokens: 1_000_000, output_tokens: 0 } };
    assert.equal(extractClaudeCost(raw, noWriteRate), 3);
    assert.equal(extractClaudeCost(raw, pricing), 2.5);
    assert.equal(pricing.anthropic.sonnet.cache_write_per_1m, 2.5);
    assert.equal(pricing.anthropic.opus.cache_write_per_1m, 5.0);
  });

  test('returns 0 for missing / null / invalid input', () => {
    assert.equal(extractClaudeCost(null, pricing), 0);
    assert.equal(extractClaudeCost(undefined, pricing), 0);
    assert.equal(extractClaudeCost('not json', pricing), 0);
    assert.equal(extractClaudeCost({ is_error: true }, pricing), 0);
    assert.equal(extractClaudeCost({ total_cost_usd: 'NaN' }, pricing), 0);
  });

  test('parses JSON strings and stream arrays', () => {
    assert.equal(extractClaudeCost('{"total_cost_usd":0.12}', pricing), 0.12);
    assert.equal(extractClaudeCost([{ type: 'system' }, { type: 'result', total_cost_usd: 0.2 }], pricing), 0.2);
  });
});

describe('resolveTierConfig', () => {
  test('tier S layer1 default and deepAudit', () => {
    assert.deepEqual(resolveTierConfig(tiers, 'S', 'layer1'), {
      enabled: true,
      schedule: 'pull_request',
      claude: { model: 'sonnet', maxBudgetUsd: 1.5, maxTurns: 25 },
      openai: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    });
    assert.deepEqual(resolveTierConfig(tiers, 'S', 'layer1', { deepAudit: true }), {
      enabled: true,
      schedule: 'pull_request',
      claude: { model: 'fable', maxBudgetUsd: 3, maxTurns: 35 },
      openai: { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
    });
  });

  test('tier S layer3 uses layer3_audit; layer5 pm mode uses layer5_pm and schedule by mode', () => {
    assert.deepEqual(resolveTierConfig(tiers, 'S', 'layer3').openai, { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
    const pm = resolveTierConfig(tiers, 'S', 'layer5', { mode: 'pm' });
    assert.deepEqual(pm.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
    assert.equal(pm.schedule, 'monthly');
    const ux = resolveTierConfig(tiers, 'S', 'layer5', { mode: 'ux' });
    assert.deepEqual(ux.openai, { model: 'gpt-6.2-sol', reasoningEffort: 'high' });
    assert.equal(ux.schedule, 'biweekly');
    assert.deepEqual(resolveTierConfig(tiers, 'S', 'layer5').schedule, { ux: 'biweekly', pm: 'monthly' });
  });

  test('tier A: layer3 disabled, deepAudit escalates to opus + gpt-6.3-astra (high)', () => {
    const l3 = resolveTierConfig(tiers, 'A', 'layer3');
    assert.equal(l3.enabled, false);
    assert.equal(l3.schedule, null);
    const deep = resolveTierConfig(tiers, 'A', 'layer1', { deepAudit: true });
    assert.deepEqual(deep.claude, { model: 'opus', maxBudgetUsd: 2, maxTurns: 30 });
    assert.deepEqual(deep.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'high' });
    assert.equal(resolveTierConfig(tiers, 'A', 'layer2').schedule, '3x_weekly');
  });

  test('tier B: medium effort, layer2 disabled, layer3 monthly', () => {
    const b1 = resolveTierConfig(tiers, 'B', 'layer1');
    assert.deepEqual(b1.claude, { model: 'sonnet', maxBudgetUsd: 0.6, maxTurns: 15 });
    assert.deepEqual(b1.openai, { model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
    assert.equal(resolveTierConfig(tiers, 'B', 'layer2').enabled, false);
    const b3 = resolveTierConfig(tiers, 'B', 'layer3');
    assert.equal(b3.enabled, true);
    assert.equal(b3.schedule, 'monthly');
  });

  test('rejects unknown tier / layer', () => {
    assert.throws(() => resolveTierConfig(tiers, 'Z', 'layer1'), /Unknown repo tier/);
    assert.throws(() => resolveTierConfig(tiers, '__proto__', 'layer1'), /Unknown repo tier/);
    assert.throws(() => resolveTierConfig(tiers, 'S', 'layer9'), /Unknown layer/);
    assert.throws(() => resolveTierConfig(null, 'S', 'layer1'), /tiersData/);
  });
});

describe('formatCostSummaryMarkdown', () => {
  test('renders all required fields', () => {
    const summary = buildCostSummary({
      repository: 'acme/widget',
      layer: 'layer1',
      tier: 'S',
      claudeRaw: { total_cost_usd: 0.5 },
      claudeModel: 'opus',
      openaiRecords: [
        { model: 'gpt-6.2-sol', usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 400_000 }, output_tokens: 100_000 } },
        { model: 'gpt-6.2-astra', usage: { input_tokens: 2000, output_tokens: 500 } },
      ],
      pricingData: pricing,
    });
    assert.equal(summary.totalUsd, 2.776);
    const md = formatCostSummaryMarkdown(summary);
    for (const needle of ['acme/widget', 'layer1', '| Tier | S |', 'opus', '$0.5000', 'gpt-6.2-sol, gpt-6.2-astra', '1,002,000 / 400,000 / 100,500', '$2.2760', '**$2.7760**']) {
      assert.ok(md.includes(needle), `missing ${needle}\n${md}`);
    }
  });

  test('escapes pipes and handles empty summary', () => {
    const md = formatCostSummaryMarkdown({ repository: 'a|b' });
    assert.match(md, /a\\\|b/);
    assert.match(md, /\*\*\$0\.0000\*\*/);
  });
});

describe('recordWorkflowCost', () => {
  test('writes summary file from claude + openai usage JSON files', async () => {
    await withTmp(async (dir) => {
      const summaryPath = path.join(dir, 'summary.md');
      await writeFile(summaryPath, '# existing\n');
      const claudeJsonPath = path.join(dir, 'claude_raw.json');
      await writeFile(claudeJsonPath, JSON.stringify({ total_cost_usd: 0.25 }));
      const usagePath = path.join(dir, 'openai.json');
      await writeFile(usagePath, JSON.stringify([{ model: 'gpt-6.2-sol', usage: { input_tokens: 1_000_000, output_tokens: 0 } }]));
      const single = path.join(dir, 'openai2.json');
      await writeFile(single, JSON.stringify({ model: 'gpt-6.2-sol', usage: { input_tokens: 0, output_tokens: 100_000 } }));

      const r = await recordWorkflowCost({
        env: { GITHUB_STEP_SUMMARY: summaryPath, GITHUB_REPOSITORY: 'acme/widget' },
        claudeJsonPath,
        openaiUsageJsonPaths: [usagePath, single, path.join(dir, 'missing.json')],
        layer: 'layer2',
        tier: 'A',
        logger: silent,
      });
      assert.equal(r.summaryWritten, true);
      assert.equal(r.summary.totalUsd, 0.25 + 2 + 1);
      assert.equal(r.webhook.attempted, false);
      const written = await readFile(summaryPath, 'utf8');
      assert.ok(written.startsWith('# existing\n'), 'appends, does not overwrite');
      assert.match(written, /acme\/widget/);
      assert.match(written, /\*\*\$3\.2500\*\*/);
    });
  });

  test('missing claude file (skipped step) yields $0 Claude cost without warnings', async () => {
    await withTmp(async (dir) => {
      const r = await recordWorkflowCost({
        env: {},
        summaryPath: path.join(dir, 's.md'),
        claudeJsonPath: path.join(dir, 'nope.json'),
        logger: silent,
      });
      assert.equal(r.summary.claude.usd, 0);
      assert.deepEqual(r.warnings, []);
    });
  });

  test('POSTs JSON payload to COST_WEBHOOK_URL', async () => {
    await withTmp(async (dir) => {
      const calls = [];
      const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return new Response('ok', { status: 200 });
      };
      const r = await recordWorkflowCost({
        env: { COST_WEBHOOK_URL: 'https://hooks.example.test/cost', GITHUB_RUN_ID: '42' },
        summaryPath: path.join(dir, 's.md'),
        claudeRaw: { total_cost_usd: 0.1 },
        openaiRecords: [{ model: 'gpt-6.2-sol', usage: { input_tokens: 1000, output_tokens: 10 } }],
        repository: 'acme/widget',
        layer: 'layer1',
        tier: 'S',
        fetchImpl,
        now: () => new Date('2026-11-25T00:00:00Z'),
        logger: silent,
      });
      assert.equal(r.webhook.ok, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://hooks.example.test/cost');
      assert.equal(calls[0].init.method, 'POST');
      const payload = JSON.parse(calls[0].init.body);
      assert.equal(payload.repository, 'acme/widget');
      assert.equal(payload.run_id, '42');
      assert.equal(payload.timestamp, '2026-11-25T00:00:00.000Z');
      assert.equal(payload.claude.usd, 0.1);
      assert.equal(payload.openai[0].input_tokens, 1000);
      assert.equal(payload.total_usd, r.summary.totalUsd);
    });
  });

  for (const [name, fetchImpl] of [
    ['HTTP 500', async () => new Response('boom', { status: 500 })],
    ['network error', async () => { throw new TypeError('fetch failed'); }],
  ]) {
    test(`webhook ${name} is non-fatal and logs ::warning:: without leaking the URL`, async () => {
      await withTmp(async (dir) => {
        const logs = [];
        const summaryPath = path.join(dir, 's.md');
        const r = await recordWorkflowCost({
          env: { COST_WEBHOOK_URL: 'https://secret.example.test/token123' },
          summaryPath,
          claudeRaw: { total_cost_usd: 0.1 },
          fetchImpl,
          logger: { warn: (m) => logs.push(m), log: () => {} },
        });
        assert.equal(r.webhook.attempted, true);
        assert.equal(r.webhook.ok, false);
        assert.equal(r.summaryWritten, true);
        assert.ok(logs.some((l) => l.startsWith('::warning::')));
        assert.ok(logs.every((l) => !l.includes('token123')));
      });
    });
  }

  test('empty / whitespace webhook URL and dry-run skip the POST', async () => {
    await withTmp(async (dir) => {
      let called = 0;
      const fetchImpl = async () => { called++; return new Response('', { status: 200 }); };
      await recordWorkflowCost({ env: { COST_WEBHOOK_URL: '   ' }, summaryPath: path.join(dir, 'a.md'), fetchImpl, logger: silent });
      await recordWorkflowCost({ env: { COST_WEBHOOK_URL: 'https://x.test' }, dryRun: true, summaryPath: path.join(dir, 'b.md'), fetchImpl, logger: silent });
      assert.equal(called, 0);
    });
  });

  test('invalid JSON input and unwritable summary path only warn', async () => {
    await withTmp(async (dir) => {
      const bad = path.join(dir, 'bad.json');
      await writeFile(bad, '{not json');
      const r = await recordWorkflowCost({
        env: {},
        claudeJsonPath: bad,
        summaryPath: path.join(dir, 'no-such-dir', 's.md'),
        logger: silent,
      });
      assert.equal(r.summaryWritten, false);
      assert.equal(r.warnings.length, 2);
    });
  });

  test('CLI main parses flags', async () => {
    await withTmp(async (dir) => {
      const summaryPath = path.join(dir, 's.md');
      const claude = path.join(dir, 'c.json');
      await writeFile(claude, JSON.stringify({ total_cost_usd: 0.3 }));
      const r = await main(['--claude-json', claude, '--summary-path', summaryPath, '--layer', 'layer4', '--tier', 'A', '--repository', 'o/r'], {});
      assert.equal(r.summary.claude.usd, 0.3);
      assert.match(await readFile(summaryPath, 'utf8'), /layer4/);
    });
  });
});
