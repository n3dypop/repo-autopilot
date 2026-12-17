import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_MODELS,
  DEEP_TIMEOUT_MS,
  DEEP_TOTAL_TIMEOUT_MS,
  callResponsesApi,
  isModelNotFoundError,
  resolveDefaultTimeouts,
} from '../scripts/lib/openai-client.mjs';
import {
  PUBLISH_GATE_FLOOR,
  VALID_CLAUDE_MODELS,
  VALID_MODEL_PRESETS,
  buildCostSummary,
  calculateOpenAiCost,
  extractClaudeCost,
  findModelPricing,
  formatCostSummaryMarkdown,
  loadPricing,
  loadTiers,
  parseModelOverridesFromContract,
  resolveClaudeFallbackModel,
  resolveTierConfig,
} from '../scripts/lib/cost-tracker.mjs';
import { checkCoverageNetGain, parseCoverageReport, parseGoModModulePath } from '../scripts/lib/coverage-parser.mjs';
import { buildTestFileManifest, capturePerFileCoverageProofs } from '../scripts/check-coverage-gain.mjs';
import { evaluatePublishGateVerdict, salvageVerifiedLayer2Subset } from '../scripts/run-publish-gate.mjs';
import {
  collectGitHubActionsCosts,
  deduplicateRawCostRecords,
  extractUnpricedModels,
  fetchMonthlyCostData,
  parseEmbeddedCostRecordsFromText,
  runMonthlyCostReport,
} from '../scripts/run-monthly-cost-report.mjs';
import {
  buildTierSchedules,
  computeRepoCronOffset,
  detectExistingRolloutState,
  renderCallerWorkflows,
} from '../scripts/onboard-repo.mjs';
import { checkRequiredSecrets, rolloutSingleRepo } from '../scripts/rollout-repo.mjs';
import { checkPricingFreshness, validatePricing, validateTiers } from '../scripts/validate-repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pricing = await loadPricing();
const tiers = await loadTiers();
const quiet = { log() {}, warn() {}, error() {} };

describe('REQ-046: Dec 2026 provider models, pricing, presets & non-downgradable Astra publish_gate', () => {
  test('pricing & model registries cover gpt-6.1-terra..gpt-6.3-astra and haiku..fable', () => {
    assert.deepEqual(ALLOWED_MODELS, ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']);
    assert.deepEqual(VALID_CLAUDE_MODELS, ['haiku', 'sonnet', 'opus', 'fable']);
    assert.deepEqual(VALID_MODEL_PRESETS, ['economy', 'balanced', 'quality', 'frontier']);
    assert.equal(PUBLISH_GATE_FLOOR.model, 'gpt-6.3-astra');

    // gpt-6.1-terra: $1.00 input / $0.05 cached / $5.00 output
    const terra = calculateOpenAiCost({ input_tokens: 1_000_000, cached_tokens: 200_000, output_tokens: 100_000 }, 'gpt-6.1-terra', pricing);
    assert.equal(terra.usd, 1.31);

    // gpt-6.3-astra: $8.00 input / $0.40 cached / $40.00 output
    const astra63 = calculateOpenAiCost({ input_tokens: 100_000, cached_tokens: 50_000, output_tokens: 10_000 }, 'gpt-6.3-astra', pricing);
    assert.equal(astra63.usd, 0.82);

    // Claude Haiku 5.5 & Fable 5.2 pricing + family resolution
    assert.equal(findModelPricing(pricing.anthropic, 'claude-haiku-5-5-20261101')?.key, 'haiku');
    assert.equal(findModelPricing(pricing.anthropic, 'claude-fable-5-2-20261201')?.key, 'fable');
    const claudeUsage = { usage: { input_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10_000 } };
    assert.equal(extractClaudeCost(claudeUsage, pricing, 'haiku'), 0.015); // <=100k short-context tier
    // >100k single-turn Haiku 5.5 triggers long-context tier ($0.50/M input, $2.50/M output)
    const haikuLong = { num_turns: 1, usage: { input_tokens: 150_000, output_tokens: 0 } };
    assert.equal(extractClaudeCost(haikuLong, pricing, 'haiku'), 0.075);
    // Multi-turn per-request Haiku 5.5 (40k short-context + 120k long-context) prices each request independently ($0.004 + $0.060 = $0.064)
    const haikuPerReq = {
      num_turns: 2,
      usage: {
        input_tokens: 160_000,
        output_tokens: 0,
        requests: [
          { input_tokens: 40_000, output_tokens: 0 },
          { input_tokens: 120_000, output_tokens: 0 },
        ],
      },
    };
    assert.equal(extractClaudeCost(haikuPerReq, pricing, 'haiku'), 0.064);
    // Multi-turn per-request Haiku 5.5 ALSO wins when aggregate modelUsage coexists, while incomplete requests[] is rejected
    const haikuMuWithReqs = {
      num_turns: 2,
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 160_000, outputTokens: 0 } },
      requests: [
        { input_tokens: 40_000, output_tokens: 0 },
        { input_tokens: 120_000, output_tokens: 0 },
      ],
    };
    assert.equal(extractClaudeCost(haikuMuWithReqs, pricing, 'haiku'), 0.064);
    const haikuIncompleteReqs = buildCostSummary({
      claudeRaw: {
        num_turns: 2,
        modelUsage: { 'claude-haiku-5-5': { inputTokens: 160_000, outputTokens: 0 } },
        requests: [{ input_tokens: 40_000, output_tokens: 0 }],
      },
      claudeModel: 'haiku',
      pricingData: pricing,
    });
    assert.equal(haikuIncompleteReqs.claude.usd, 0.08);
    assert.equal(haikuIncompleteReqs.claude.pricingUncertain, true);

    // Swapped Opus / Haiku per-request model attribution vs modelUsage fails per-model reconciliation ($0.484, uncertain:true)
    const swappedModelReqs = buildCostSummary({
      claudeRaw: {
        num_turns: 2,
        modelUsage: {
          'claude-opus-5-5': { inputTokens: 120_000, outputTokens: 0 },
          'claude-haiku-5-5': { inputTokens: 40_000, outputTokens: 0 },
        },
        requests: [
          { model: 'claude-haiku-5-5', input_tokens: 120_000, output_tokens: 0 },
          { model: 'claude-opus-5-5', input_tokens: 40_000, output_tokens: 0 },
        ],
      },
      claudeModel: 'sonnet',
      pricingData: pricing,
    });
    assert.equal(swappedModelReqs.claude.usd, 0.484);
    assert.equal(swappedModelReqs.claude.pricingUncertain, true);

    // Aggregate-only multi-turn Haiku >100k flags pricingUncertain=true and uses conservative upper bound
    const haikuAggUncertain = buildCostSummary({
      claudeRaw: { num_turns: 2, usage: { input_tokens: 160_000, output_tokens: 0 } },
      claudeModel: 'haiku',
      pricingData: pricing,
    });
    assert.equal(haikuAggUncertain.claude.usd, 0.08);
    assert.equal(haikuAggUncertain.claude.pricingUncertain, true);

    // modelUsage per-model breakdown accurately prices --fallback-model switches (fable -> opus)
    const fallbackRaw = {
      modelUsage: {
        'claude-opus-5-5': { inputTokens: 100_000, outputTokens: 10_000 },
      },
    };
    assert.equal(extractClaudeCost(fallbackRaw, pricing, 'fable'), 0.6);

    // Unknown explicit model in modelUsage must NOT inherit fable pricing and must propagate into unpriced_models
    const unknownClaudeSummary = buildCostSummary({
      claudeRaw: {
        modelUsage: {
          'claude-mystery-9-9': { inputTokens: 100_000, outputTokens: 10_000 },
        },
      },
      claudeModel: 'fable',
      pricingData: pricing,
    });
    assert.equal(unknownClaudeSummary.claude.usd, 0);
    assert.deepEqual(unknownClaudeSummary.claude.unpricedModels, ['claude-mystery-9-9']);
    assert.match(formatCostSummaryMarkdown(unknownClaudeSummary), /claude-mystery-9-9/);

    const fableUsage = { usage: { input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, output_tokens: 100_000 } };
    assert.equal(extractClaudeCost(fableUsage, pricing, 'fable'), 22.2);
  });

  test('model_preset routes economy / balanced / quality / frontier while yielding on high importance and keeping Astra publish_gate', () => {
    const economyMd = '```autopilot\nmodel_preset: economy\n```';
    assert.equal(parseModelOverridesFromContract(economyMd).modelPreset, 'economy');

    // Economy routine read-only Layer 1 -> haiku + gpt-6.1-terra (medium)
    const ecoL1 = resolveTierConfig(tiers, 'A', 'layer1', { contractOverrides: economyMd });
    assert.equal(ecoL1.claude.model, 'haiku');
    assert.equal(ecoL1.claude.maxBudgetUsd, 0.4);
    assert.deepEqual(ecoL1.openai, { model: 'gpt-6.1-terra', reasoningEffort: 'medium' });

    // Economy routine Layer 2 -> sonnet test writer + gpt-6.1-terra target selector, BUT publish_gate stays gpt-6.3-astra (high)!
    const ecoL2 = resolveTierConfig(tiers, 'A', 'layer2', { contractOverrides: economyMd });
    assert.equal(ecoL2.claude.model, 'sonnet');
    assert.deepEqual(ecoL2.openai, { model: 'gpt-6.1-terra', reasoningEffort: 'medium' });
    const ecoGate = resolveTierConfig(tiers, 'A', 'layer2', { phase: 'publish_gate', contractOverrides: economyMd });
    assert.deepEqual(ecoGate.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'high' });

    // Economy auto-yields on security-critical / high-importance diffs!
    const ecoHighL1 = resolveTierConfig(tiers, 'A', 'layer1', { importance: 'high', contractOverrides: economyMd });
    assert.equal(ecoHighL1.claude.model, 'sonnet');
    assert.deepEqual(ecoHighL1.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'high' });
    const ecoHighL4 = resolveTierConfig(tiers, 'A', 'layer4', { importance: 'high', contractOverrides: economyMd });
    assert.equal(ecoHighL4.claude.model, 'opus');

    // Quality preset upgrades Claude to opus across tiers (including Tier B) with viable budget/turns
    const qualB = resolveTierConfig(tiers, 'B', 'layer1', { contractOverrides: '```autopilot\nmodel_preset: quality\n```' });
    assert.equal(qualB.claude.model, 'opus');
    assert.ok(qualB.claude.maxBudgetUsd >= 1.2);
    assert.equal(qualB.openai.reasoningEffort, 'high');

    // Frontier preset uses tier-backed fable budgets from config/tiers.json (no hardcoded override bypassing tier caps)
    const frontMd = '```autopilot\nmodel_preset: frontier\n```';
    const frontL2 = resolveTierConfig(tiers, 'A', 'layer2', { contractOverrides: frontMd });
    assert.equal(frontL2.claude.model, 'fable');
    assert.equal(frontL2.claude.maxBudgetUsd, 2.5);
    assert.deepEqual(frontL2.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'high' });
    const frontB = resolveTierConfig(tiers, 'B', 'layer2', { contractOverrides: frontMd });
    assert.equal(frontB.claude.model, 'fable');
    assert.equal(frontB.claude.maxBudgetUsd, 1.8);
    const frontL1 = resolveTierConfig(tiers, 'A', 'layer1', { contractOverrides: frontMd });
    assert.equal(frontL1.claude.model, 'opus');
    assert.deepEqual(frontL1.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'high' });
    const frontPm = resolveTierConfig(tiers, 'A', 'layer5', { mode: 'pm-ideation', contractOverrides: frontMd });
    assert.deepEqual(frontPm.openai, { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
  });

  test('Claude fallback ladder and workflow --fallback-model wiring', async () => {
    assert.equal(resolveClaudeFallbackModel('fable'), 'opus');
    assert.equal(resolveClaudeFallbackModel('claude-fable-5-2'), 'opus');
    assert.equal(resolveClaudeFallbackModel('opus'), 'sonnet');
    assert.equal(resolveClaudeFallbackModel('sonnet'), '');
    assert.equal(resolveClaudeFallbackModel('haiku'), '');

    for (const wf of ['layer1-pr-review.yml', 'layer2-nightly-tests.yml', 'layer3-weekly-audit.yml', 'layer4-label-fix.yml', 'layer5-product-evolve.yml', 'layer5-prototype.yml']) {
      const yml = await readFile(path.join(ROOT, '.github', 'workflows', wf), 'utf8');
      assert.match(yml, /--fallback-model opus/, wf);
      assert.match(yml, /--fallback-model sonnet/, wf);
    }
  });

  test('OpenAI gpt-6.3-astra deep timeout, 1-shot model_not_found fallback to gpt-6.2-astra, and strict 403 stop rule', async () => {
    assert.deepEqual(resolveDefaultTimeouts({ model: 'gpt-6.3-astra', reasoningEffort: 'high' }), {
      timeoutMs: DEEP_TIMEOUT_MS,
      totalTimeoutMs: DEEP_TOTAL_TIMEOUT_MS,
    });
    assert.equal(isModelNotFoundError(404, JSON.stringify({ error: { code: 'model_not_found', message: 'The model `gpt-6.3-astra` does not exist' } })), true);
    assert.equal(isModelNotFoundError(403, JSON.stringify({ error: { code: 'model_not_found', message: 'PERMISSION_DENIED' } })), false);
    assert.equal(isModelNotFoundError(400, JSON.stringify({ error: { code: 'invalid_json_schema', message: 'Invalid schema' } })), false);
    // Generic invalid_request_error mentioning "model parameter not found" must NEVER trigger Astra fallback
    assert.equal(isModelNotFoundError(400, JSON.stringify({ error: { code: 'invalid_request_error', message: 'model parameter not found' } })), false);
    assert.equal(isModelNotFoundError(404, 'plain text model_not_found gateway error'), false);

    const schema = { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } };
    const requestedModels = [];
    const fallbacks = [];
    const res = await callResponsesApi({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      input: 'check',
      schema,
      schemaName: 'test_fallback',
      apiKey: 'test-key',
      onFallback: (info) => fallbacks.push(info),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        requestedModels.push(body.model);
        if (body.model === 'gpt-6.3-astra') {
          return new Response(JSON.stringify({ error: { code: 'model_not_found', message: 'Model gpt-6.3-astra does not exist' } }), { status: 404 });
        }
        return new Response(JSON.stringify({
          id: 'resp_1',
          status: 'completed',
          model: 'gpt-6.2-astra',
          output_text: '{"ok":true}',
          usage: { input_tokens: 100, output_tokens: 20 },
        }), { status: 200 });
      },
    });
    assert.deepEqual(requestedModels, ['gpt-6.3-astra', 'gpt-6.2-astra']);
    assert.equal(fallbacks.length, 1);
    assert.equal(res.model, 'gpt-6.2-astra');
    assert.deepEqual(res.parsed, { ok: true });

    // AGENTS.md §3: HTTP 403 must stop immediately with 0 retries and 0 model fallbacks.
    let calls403 = 0;
    await assert.rejects(
      callResponsesApi({
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        input: 'check',
        schema,
        schemaName: 'test_403',
        apiKey: 'test-key',
        fetchImpl: async () => {
          calls403++;
          return new Response(JSON.stringify({ error: { code: 'model_not_found', message: '403 PERMISSION_DENIED' } }), { status: 403 });
        },
      }),
      /HTTP 403/,
    );
    assert.equal(calls403, 1);
  });

  test('checkPricingFreshness, validatePricing & validateTiers enforce nested long-context rates and Fable frontier profiles', () => {
    assert.equal(checkPricingFreshness({ updated_at: '2026-02-30' }).validDate, false);
    assert.ok(validatePricing({ ...pricing, updated_at: '2026-02-30' }).some((e) => /YYYY-MM-DD/.test(e)));
    const stale = checkPricingFreshness({ updated_at: '2026-01-01' }, { now: new Date('2026-12-15T00:00:00Z'), maxAgeDays: 180 });
    assert.equal(stale.validDate, true);
    assert.equal(stale.stale, true);
    assert.ok(validatePricing({ ...pricing, updated_at: '2026-01-01' }, { now: new Date('2026-12-15T00:00:00Z'), maxAgeDays: 180 }).some((e) => /exceeds 180 days/.test(e)));

    const badLongPricing = structuredClone(pricing);
    badLongPricing.anthropic.haiku.long_context.input_per_1m = -0.5;
    assert.ok(validatePricing(badLongPricing).some((e) => /haiku\.long_context\.input_per_1m/.test(e)));

    const badTiers = structuredClone(tiers);
    badTiers.A.claude.frontier = 'fable';
    assert.ok(validateTiers(badTiers, pricing).some((e) => /A\.claude\.frontier/.test(e)));
    const missingFrontierTiers = structuredClone(tiers);
    delete missingFrontierTiers.B.claude.frontier;
    assert.ok(validateTiers(missingFrontierTiers, pricing).some((e) => /B\.claude\.frontier/.test(e)));
  });
});

describe('REQ-046: Layer 2 per-file coverage proof capture & untainted Job 2 verified-subset salvage', () => {
  test('captures per-file standalone proofs in Job 1 and salvages the Gate-5-verified sibling in Job 2 without child execution', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'l2-salvage-'));
    const job1Ws = path.join(tmp, 'job1-ws');
    const job2Ws = path.join(tmp, 'job2-ws');
    const bundleDir = path.join(tmp, 'bundle');
    try {
      await mkdir(path.join(job1Ws, 'src'), { recursive: true });
      await mkdir(path.join(job1Ws, 'tests'), { recursive: true });
      await mkdir(bundleDir, { recursive: true });

      await writeFile(path.join(job1Ws, 'src', 'session_collector.py'), 'def collect():\n    return 1\n');
      await writeFile(path.join(job1Ws, 'src', 'storage.py'), 'def cleanup():\n    return 2\n');
      execFileSync('git', ['init', '-q'], { cwd: job1Ws });
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: job1Ws });
      execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: job1Ws });
      execFileSync('git', ['add', '.'], { cwd: job1Ws });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: job1Ws });

      // Clone clean Job 2 checkout before AI edits in Job 1
      execFileSync('git', ['clone', '-q', job1Ws, job2Ws]);

      // AI creates two test files in Job 1
      const goodTest = 'def test_collect():\n    assert 1 + 1 == 2\n';
      const flakyTest = 'def test_cleanup_wallclock():\n    assert True\n';
      await writeFile(path.join(job1Ws, 'tests', 'test_session_collector.py'), goodTest);
      await writeFile(path.join(job1Ws, 'tests', 'test_storage.py'), flakyTest);

      const touched = ['tests/test_session_collector.py', 'tests/test_storage.py'];
      const manifest = await buildTestFileManifest(touched, { cwd: job1Ws });
      const manifestPath = path.join(bundleDir, 'gate1-manifest.json');
      const beforePath = path.join(bundleDir, 'coverage-before.json');
      const targetsPath = path.join(bundleDir, 'targets.json');

      const pyCov = (collectorCovered, storageCovered) => JSON.stringify({
        totals: { percent_covered: ((collectorCovered + storageCovered) / 20) * 100, covered_lines: collectorCovered + storageCovered, num_statements: 20 },
        files: {
          'src/session_collector.py': {
            summary: { percent_covered: collectorCovered * 10, covered_lines: collectorCovered, num_statements: 10 },
            executed_lines: Array.from({ length: collectorCovered }, (_, i) => i + 1),
            missing_lines: Array.from({ length: 10 - collectorCovered }, (_, i) => collectorCovered + i + 1),
          },
          'src/storage.py': {
            summary: { percent_covered: storageCovered * 10, covered_lines: storageCovered, num_statements: 10 },
            executed_lines: Array.from({ length: storageCovered }, (_, i) => i + 1),
            missing_lines: Array.from({ length: 10 - storageCovered }, (_, i) => storageCovered + i + 1),
          },
        },
      });

      await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      await writeFile(beforePath, pyCov(0, 0));
      await writeFile(targetsPath, JSON.stringify({
        selection_summary: 'Two Python modules selected.',
        targets: [
          { source_file: 'src/session_collector.py', proposed_test_file: 'tests/test_session_collector.py', risk_rationale: 'Collector edge cases', scenarios_to_test: ['Valid session parse'] },
          { source_file: 'src/storage.py', proposed_test_file: 'tests/test_storage.py', risk_rationale: 'Cleanup retention', scenarios_to_test: ['Expired row deletion'] },
        ],
      }, null, 2));

      const regex = '^tests/test_[^/]+\\.py$';
      const executedCmds = [];
      const proofRes = await capturePerFileCoverageProofs({
        workspaceRoot: job1Ws,
        testFileRegex: regex,
        manifestPath,
        beforePath,
        targetsPath,
        runtime: 'python',
        testSingleCmd: 'pytest {file}',
        testCmd: 'pytest -q',
        coverageCmd: 'pytest --cov',
        coverageFile: 'coverage.json',
        outDir: path.join(bundleDir, 'per-file'),
        logger: quiet,
        execImpl: async (cmd, { cwd }) => {
          executedCmds.push(cmd);
          if (cmd === 'pytest --cov') {
            const hasCollector = await readFile(path.join(cwd, 'tests', 'test_session_collector.py'), 'utf8').then(() => true, () => false);
            const hasStorage = await readFile(path.join(cwd, 'tests', 'test_storage.py'), 'utf8').then(() => true, () => false);
            await writeFile(path.join(cwd, 'coverage.json'), pyCov(hasCollector ? 9 : 0, hasStorage ? 8 : 0));
          }
          return { exitCode: 0 };
        },
      });
      assert.equal(proofRes.skipped, false);
      assert.equal(proofRes.entries.length, 2);
      assert.deepEqual(executedCmds, [
        "pytest 'tests/test_session_collector.py'",
        "pytest 'tests/test_session_collector.py'",
        'pytest -q',
        'pytest --cov',
        "pytest 'tests/test_storage.py'",
        "pytest 'tests/test_storage.py'",
        'pytest -q',
        'pytest --cov',
      ]);

      // Both files were restored byte-for-byte in Job 1 after proof capture, and coverage.json was cleaned up!
      const postCaptureManifest = await buildTestFileManifest(touched, { cwd: job1Ws });
      assert.deepEqual(postCaptureManifest, manifest);
      await assert.rejects(readFile(path.join(job1Ws, 'coverage.json')));

      // Simulate Job 2 applying candidate.patch to clean checkout
      await mkdir(path.join(job2Ws, 'tests'), { recursive: true });
      await writeFile(path.join(job2Ws, 'tests', 'test_session_collector.py'), goodTest);
      await writeFile(path.join(job2Ws, 'tests', 'test_storage.py'), flakyTest);

      // Gate 5 approves test_session_collector.py and rejects test_storage.py (nondeterministic clock)
      const gateVerdict = evaluatePublishGateVerdict({
        approved: false,
        summary: 'test_storage.py leaves now=None unstubbed.',
        items: [
          { id: 'tests/test_session_collector.py', verdict: 'keep', reason_code: 'verified', evidence: 'Deterministic fixture assertions.' },
          { id: 'tests/test_storage.py', verdict: 'reject', reason_code: 'nondeterministic', evidence: 'Calls due_discord_cleanups() with live time.time().' },
        ],
      }, { kind: 'tests', expectedIds: touched });
      assert.equal(gateVerdict.approved, false);
      assert.deepEqual(gateVerdict.keptIds, []);
      assert.deepEqual(gateVerdict.verifiedIds, ['tests/test_session_collector.py']);

      const prBodyOut = path.join(tmp, 'salvaged-pr-body.md');
      const filesOut = path.join(tmp, 'salvaged-files.txt');
      const salvage = await salvageVerifiedLayer2Subset({
        workspace: job2Ws,
        bundleDir,
        gateResult: { model: 'gpt-6.3-astra', reasoningEffort: 'high', source: 'openai', ...gateVerdict },
        testFileRegex: regex,
        runtime: 'python',
        runId: '48957293627',
        prBodyOut,
        filesOut,
        logger: quiet,
      });
      assert.equal(salvage.salvaged, true, salvage.reason);
      assert.equal(salvage.file, 'tests/test_session_collector.py');
      assert.deepEqual(salvage.droppedFiles, ['tests/test_storage.py']);
      assert.deepEqual(salvage.gainedTargets, ['src/session_collector.py']);

      // Rejected sibling file was removed from Job 2 workspace, and PR body advertises ONLY session_collector.py!
      await assert.rejects(readFile(path.join(job2Ws, 'tests', 'test_storage.py')));
      assert.equal((await readFile(filesOut, 'utf8')).trim(), 'tests/test_session_collector.py');
      const prBody = await readFile(prBodyOut, 'utf8');
      assert.match(prBody, /`src\/session_collector\.py`/);
      assert.doesNotMatch(prBody, /\*\*`src\/storage\.py`\*\*/);
      assert.match(prBody, /filtered rejected sibling file\(s\): `tests\/test_storage\.py`/);
      assert.match(prBody, /<!-- publish-gate:tests -->/);

      // Contradictory approved:false with every item verified (0 rejectedItems) must fail closed
      const contradictory = await salvageVerifiedLayer2Subset({
        workspace: job2Ws,
        bundleDir,
        gateResult: {
          model: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          source: 'openai',
          approved: false,
          verifiedIds: touched,
          rejectedItems: [],
          missingIds: [],
        },
        testFileRegex: regex,
        runtime: 'python',
        logger: quiet,
      });
      assert.equal(contradictory.salvaged, false);

      // Cross-file coverage report swap in per-file/index.json (file 0 pointing at cov-1.dat) must fail closed
      const swappedBundle = path.join(tmp, 'bundle-swapped');
      await mkdir(path.join(swappedBundle, 'per-file'), { recursive: true });
      for (const f of ['gate1-manifest.json', 'coverage-before.json', 'targets.json']) {
        await writeFile(path.join(swappedBundle, f), await readFile(path.join(bundleDir, f)));
      }
      await writeFile(path.join(swappedBundle, 'per-file', 'cov-1.dat'), await readFile(path.join(bundleDir, 'per-file', 'cov-1.dat')));
      const origIndex = JSON.parse(await readFile(path.join(bundleDir, 'per-file', 'index.json'), 'utf8'));
      await writeFile(path.join(swappedBundle, 'per-file', 'index.json'), JSON.stringify({
        version: 1,
        entries: [{ ...origIndex.entries[0], coverageFile: 'per-file/cov-1.dat', coverageSha256: origIndex.entries[1].coverageSha256 }],
      }));
      await writeFile(path.join(job2Ws, 'tests', 'test_storage.py'), flakyTest);
      const swapAttempt = await salvageVerifiedLayer2Subset({
        workspace: job2Ws,
        bundleDir: swappedBundle,
        gateResult: { model: 'gpt-6.3-astra', reasoningEffort: 'high', source: 'openai', ...gateVerdict },
        testFileRegex: regex,
        runtime: 'python',
        logger: quiet,
      });
      assert.equal(swapAttempt.salvaged, false);
      assert.match(swapAttempt.reason, /1-to-1 manifest position/);

      // Tampered SHA-256 in per-file/index.json must fail closed
      await writeFile(path.join(job2Ws, 'tests', 'test_session_collector.py'), `${goodTest}# tampered\n`);
      const badSha = await salvageVerifiedLayer2Subset({
        workspace: job2Ws,
        bundleDir,
        gateResult: { model: 'gpt-6.3-astra', reasoningEffort: 'high', source: 'openai', ...gateVerdict },
        testFileRegex: regex,
        runtime: 'python',
        logger: quiet,
      });
      assert.equal(badSha.salvaged, false);
      assert.match(badSha.reason, /SHA-256/);

      // Duplicate keep verdicts for a sibling must NEVER synthesize a partial rejection for salvage
      const dupVerdict = evaluatePublishGateVerdict({
        approved: false,
        summary: 'duplicate sibling verdict',
        items: [
          { id: 'tests/test_session_collector.py', verdict: 'keep', reason_code: 'verified', evidence: 'ok' },
          { id: 'tests/test_storage.py', verdict: 'keep', reason_code: 'verified', evidence: 'ok 1' },
          { id: 'tests/test_storage.py', verdict: 'keep', reason_code: 'verified', evidence: 'ok 2' },
        ],
      }, { kind: 'tests', expectedIds: touched });
      assert.deepEqual(dupVerdict.verifiedIds, []);
      assert.deepEqual(dupVerdict.duplicateIds, ['tests/test_storage.py']);

      // Early-skip capture (e.g. >4 files or missing testSingleCmd) MUST wipe any pre-seeded proof directory
      const skippedRes = await capturePerFileCoverageProofs({
        workspaceRoot: job1Ws,
        testFileRegex: regex,
        manifestPath,
        beforePath,
        targetsPath,
        runtime: 'python',
        testSingleCmd: '', // triggers early skip
        testCmd: 'pytest -q',
        coverageCmd: 'pytest --cov',
        coverageFile: 'coverage.json',
        outDir: path.join(bundleDir, 'per-file'),
        logger: quiet,
      });
      assert.equal(skippedRes.skipped, true);
      await assert.rejects(readFile(path.join(bundleDir, 'per-file', 'index.json')));

      // Symlinked input file (e.g. beforePath) MUST throw (fail closed -> workflow discard), NOT return { skipped: true }
      const symBefore = path.join(tmp, 'sym-before.json');
      const canSymInput = await symlink(beforePath, symBefore).then(() => true, () => false);
      if (canSymInput) {
        await assert.rejects(
          capturePerFileCoverageProofs({
            workspaceRoot: job1Ws,
            testFileRegex: regex,
            manifestPath,
            beforePath: symBefore,
            targetsPath,
            runtime: 'python',
            testSingleCmd: 'pytest {file}',
            testCmd: 'pytest -q',
            coverageCmd: 'pytest --cov',
            coverageFile: 'coverage.json',
            outDir: path.join(bundleDir, 'per-file'),
            logger: quiet,
          }),
          /Symlink encountered/,
        );
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('REQ-046: GCP-free monthly cost aggregation, HTML-comment-safe cost record & deduplication', () => {
  test('formatCostSummaryMarkdown embeds breakout-safe cost record and round-trips with legacy log lines', () => {
    const summary = buildCostSummary({
      repository: 'acme/evil-->repo',
      layer: 'layer2',
      tier: 'A',
      runId: '501',
      runAttempt: '2',
      timestamp: '2026-12-12T18:00:00.000Z',
      claudeRaw: { total_cost_usd: 0.25 },
      claudeModel: 'sonnet',
      openaiRecords: [
        { model: 'gpt-6.3-astra', usage: { input_tokens: 100_000, output_tokens: 10_000 } },
        { model: 'gpt-future-unknown', usage: { input_tokens: 5_000, output_tokens: 1_000 } },
      ],
      pricingData: pricing,
    });
    const md = formatCostSummaryMarkdown(summary);
    const commentLine = md.split('\n').find((l) => l.startsWith('<!-- autopilot-cost-record '));
    assert.ok(commentLine);
    assert.equal((commentLine.match(/-->/g) ?? []).length, 1, 'untrusted repository string must never inject premature -->');

    const extracted = parseEmbeddedCostRecordsFromText(md);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].repository, 'acme/evil-->repo');
    assert.equal(extracted[0].run_id, '501');
    assert.equal(extracted[0].run_attempt, '2');
    assert.deepEqual(extracted[0].unpriced_models, ['gpt-future-unknown']);

    // Legacy v0.1-v0.3 stdout format also parses cleanly
    const legacy = parseEmbeddedCostRecordsFromText(
      '2026-12-10T07:57:51Z cost-tracker: layer=layer2 tier=A claude=$0.115022 openai=$0.114598 total=$0.22962\n',
      { repository: 'acme/casebmc', runId: '48499727686', runAttempt: '1', timestamp: '2026-12-10T07:57:51Z' },
    );
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].claude.usd, 0.115022);
    assert.equal(legacy[0].openai_usd, 0.114598);
  });

  test('deduplicates duplicate (repository, run_id, run_attempt, layer) records and aggregates GitHub Actions logs with 403 stop rule', async () => {
    const dupInput = [
      { timestamp: '2026-12-10T01:00:00Z', repository: 'acme/app', run_id: '100', run_attempt: '1', layer: 'layer2', claude: { usd: 0.2 }, openai_usd: 0.1 },
      { timestamp: '2026-12-10T01:00:05Z', repository: 'acme/app', run_id: '100', run_attempt: '1', layer: 'layer2', claude: { usd: 0.25 }, openai_usd: 0.15, unpriced_models: ['gpt-9-preview'] },
      { timestamp: '2026-12-10T02:00:00Z', repository: 'acme/app', run_id: '100', run_attempt: '2', layer: 'layer2', claude: { usd: 0.3 }, openai_usd: 0.1 },
    ];
    const dedup = deduplicateRawCostRecords(dupInput);
    assert.equal(dedup.duplicatesRemoved, 1);
    assert.equal(dedup.records.length, 2);
    assert.deepEqual(extractUnpricedModels(dedup.records), ['gpt-9-preview']);

    const monthly = await fetchMonthlyCostData({ month: '2026-12', records: dupInput, pricingData: pricing, now: new Date('2026-12-15T00:00:00Z') });
    assert.equal(monthly.records.length, 2);
    assert.ok(monthly.warnings.some((w) => /1 duplicate run cost record/.test(w)));
    assert.ok(monthly.warnings.some((w) => /gpt-9-preview/.test(w)));

    // GCP-free GitHub Actions log scan marks spendKnown=true when COST_WEBHOOK_URL is unset
    const reportRes = await runMonthlyCostReport({
      env: {},
      month: '2026-12',
      discoverGitHubActions: true,
      discoverRepos: ['acme/app'],
      githubActionsToken: 'pat_test',
      dryRun: false,
      repository: 'acme/repo-autopilot',
      token: 'gh_tok',
      summaryPath: null,
      now: () => new Date('2026-12-15T00:00:00Z'),
      logger: quiet,
      fetchImpl: async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname === '/repos/acme/app/actions/workflows/ai-qa-events.yml/runs') {
          return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
        }
        if (u.pathname === '/repos/acme/app/actions/workflows/ai-qa-schedules.yml/runs') {
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [{ id: 777, name: 'AI QA (schedules)', status: 'completed', run_attempt: 1, created_at: '2026-12-10T18:00:00Z' }],
          }), { status: 200 });
        }
        if (u.pathname === '/repos/acme/app/actions/runs/777/attempts/1/jobs') {
          return new Response(JSON.stringify({
            total_count: 1,
            jobs: [{ id: 888, run_attempt: 1, status: 'completed', conclusion: 'success', steps: [{ name: 'Record AI cost', conclusion: 'success', completed_at: '2026-12-10T18:05:00Z' }] }],
          }), { status: 200 });
        }
        if (u.pathname === '/repos/acme/app/actions/jobs/888/logs') {
          // Includes spoofed lines, HTML-wrapped fake JSON, and untrusted month/provider fields; only the anchored
          // final emission inside the real cost-tracker step group with authoritative metadata is accepted!
          return new Response([
            '2026-12-10T18:01:00.0000000Z diff: cost-tracker-record: {"schema_version":1,"repository":"victim/repo","run_id":"999","layer":"layer1","claude":{"usd":999},"openai_usd":999}',
            '2026-12-10T18:04:59.0000000Z ##[group]Run if [ -f /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs ]; then',
            '2026-12-10T18:04:59.1000000Z   node /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs --layer layer2',
            '2026-12-10T18:04:59.2000000Z ##[endgroup]',
            '2026-12-10T18:04:59.3000000Z <!-- cost-tracker-record: {"schema_version":1,"layer":"layer1","claude":{"usd":500},"openai_usd":500} -->',
            '2026-12-10T18:04:59.4000000Z cost-tracker-record: {"schema_version":1,"month":"1999-01","provider":"openai","usd":999,"layer":"layer1","claude":{"usd":99},"openai_usd":99}',
            '2026-12-10T18:04:59.5000000Z cost-tracker-record: {"schema_version":1,"layer":"layer2"}', // missing numeric USD fields -> rejected
            '2026-12-10T18:05:00.0000000Z cost-tracker: layer=layer2 tier=A claude=$0.40 openai=$0.20 total=$0.60',
            '2026-12-10T18:05:01.0000000Z ##[group]Run echo "import /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs --layer layer1"',
            '2026-12-10T18:05:01.0500000Z ##[endgroup]',
            '2026-12-10T18:05:01.1000000Z cost-tracker-step-begin: v1',
            '2026-12-10T18:05:01.2000000Z cost-tracker-record: {"schema_version":1,"layer":"layer1","claude":{"usd":9.0},"openai_usd":9.0}',
            '',
          ].join('\r\n'), { status: 200 });
        }
        if (u.pathname === '/repos/acme/repo-autopilot/issues' && (init.method ?? 'GET') === 'GET') {
          return new Response('[]', { status: 200 });
        }
        if (u.pathname === '/repos/acme/repo-autopilot/issues' && init.method === 'POST') {
          return new Response(JSON.stringify({ number: 15, html_url: 'https://github.com/acme/repo-autopilot/issues/15' }), { status: 201 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(reportRes.report.spendKnown, true);
    assert.equal(reportRes.report.providers.anthropic.spentUsd, 0.4);
    assert.equal(reportRes.report.providers.openai.spentUsd, 0.2);

    // Normal 2-job Layer 2 run (`generate-tests` producer + `verify-and-publish` recorder) produces complete=true
    const twoJobScan = await collectGitHubActionsCosts({
      repos: ['acme/app'],
      month: '2026-12',
      token: 'pat_test',
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/ai-qa-events.yml/runs')) return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
        if (u.pathname.endsWith('/ai-qa-schedules.yml/runs')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [{ id: 88, status: 'completed', run_attempt: 1, created_at: '2026-12-12T18:00:00Z' }],
          }), { status: 200 });
        }
        if (u.pathname.endsWith('/attempts/1/jobs')) {
          return new Response(JSON.stringify({
            total_count: 2,
            jobs: [
              {
                id: 881,
                name: 'nightly-tests / generate-tests',
                run_attempt: 1,
                status: 'completed',
                conclusion: 'success',
                steps: [
                  { name: 'Fetch repo-autopilot engine', conclusion: 'success' },
                  { name: 'Upload candidate bundle', conclusion: 'success' },
                ],
              },
              {
                id: 882,
                name: 'nightly-tests / verify-and-publish',
                run_attempt: 1,
                status: 'completed',
                conclusion: 'success',
                steps: [
                  { name: 'Fetch repo-autopilot engine', conclusion: 'success' },
                  { name: 'Download candidate bundle', conclusion: 'success' },
                  { name: 'Record AI cost', conclusion: 'success', completed_at: '2026-12-12T18:08:00Z' },
                ],
              },
            ],
          }), { status: 200 });
        }
        if (u.pathname.endsWith('/jobs/882/logs')) {
          return new Response([
            '2026-12-12T18:07:59.0000000Z ##[group]Run if [ "$GUARD_RUN" != "true" ]; then',
            '2026-12-12T18:07:59.0500000Z \u001b[36;1mif [ -f /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs ]; then\u001b[0m',
            '2026-12-12T18:07:59.1000000Z \u001b[36;1m  node /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs --layer layer2\u001b[0m',
            '2026-12-12T18:07:59.2000000Z ##[endgroup]',
            '2026-12-12T18:08:00.0000000Z cost-tracker-step-begin: v1',
            '2026-12-12T18:08:00.0100000Z cost-tracker-record: {"schema_version":1,"layer":"layer2","tier":"A","claude":{"usd":0.18},"openai_usd":0.12,"total_usd":0.30}',
          ].join('\n'), { status: 200 });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    assert.equal(twoJobScan.complete, true);
    assert.equal(twoJobScan.records.length, 1);
    assert.equal(twoJobScan.records[0].total_usd, 0.3);

    // Partial HTTP 500 during live (dryRun:false) GitHub Actions log scan marks spendKnown=false (mode='unknown') so surplus runs are withheld
    const partialFail = await runMonthlyCostReport({
      env: {},
      month: '2026-12',
      discoverGitHubActions: true,
      discoverRepos: ['acme/app'],
      githubActionsToken: 'pat_test',
      dryRun: false,
      repository: 'acme/repo-autopilot',
      token: 'gh_tok',
      summaryPath: null,
      now: () => new Date('2026-12-15T00:00:00Z'),
      logger: quiet,
      fetchImpl: async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname.startsWith('/repos/acme/app/actions/')) {
          return new Response('upstream 500', { status: 500 });
        }
        if (u.pathname === '/repos/acme/repo-autopilot/issues' && (init.method ?? 'GET') === 'GET') {
          return new Response('[]', { status: 200 });
        }
        if (u.pathname === '/repos/acme/repo-autopilot/issues' && init.method === 'POST') {
          return new Response(JSON.stringify({ number: 16, html_url: 'https://github.com/acme/repo-autopilot/issues/16' }), { status: 201 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(partialFail.report.spendKnown, false);
    assert.equal(partialFail.report.mode, 'unknown');
    assert.match(partialFail.body, /GitHub Actions job logs \(incomplete\)/);

    // Inaccessible (both 404) workflow endpoints, duplicate pagination IDs, and failed Record AI cost steps ALL mark complete=false
    const both404Scan = await collectGitHubActionsCosts({
      repos: ['acme/private-no-scope'],
      month: '2026-12',
      token: 'pat_test',
      fetchImpl: async () => new Response('not found', { status: 404 }),
    });
    assert.equal(both404Scan.complete, false);

    const dupPageScan = await collectGitHubActionsCosts({
      repos: ['acme/app'],
      month: '2026-12',
      token: 'pat_test',
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/ai-qa-events.yml/runs')) return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
        if (u.pathname.endsWith('/ai-qa-schedules.yml/runs')) {
          return new Response(JSON.stringify({ total_count: 2, workflow_runs: [{ id: 10, status: 'in_progress' }] }), { status: 200 });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    assert.equal(dupPageScan.complete, false);

    const failedCostStepScan = await collectGitHubActionsCosts({
      repos: ['acme/app'],
      month: '2026-12',
      token: 'pat_test',
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/ai-qa-events.yml/runs')) return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
        if (u.pathname.endsWith('/ai-qa-schedules.yml/runs')) {
          return new Response(JSON.stringify({ total_count: 1, workflow_runs: [{ id: 11, status: 'completed', run_attempt: 1, created_at: '2026-12-10T00:00:00Z' }] }), { status: 200 });
        }
        if (u.pathname.endsWith('/attempts/1/jobs')) {
          return new Response(JSON.stringify({ total_count: 1, jobs: [{ id: 21, status: 'completed', conclusion: 'failure', steps: [{ name: 'Record AI cost', conclusion: 'failure', completed_at: '2026-12-10T00:01:00Z' }] }] }), { status: 200 });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    assert.equal(failedCostStepScan.complete, false);

    // Empty cost log on a completed Record AI cost step ALSO marks complete=false (never advertises fake $100 surplus!)
    const emptyCostLogScan = await collectGitHubActionsCosts({
      repos: ['acme/app'],
      month: '2026-12',
      token: 'pat_test',
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/ai-qa-events.yml/runs')) return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
        if (u.pathname.endsWith('/ai-qa-schedules.yml/runs')) {
          return new Response(JSON.stringify({ total_count: 1, workflow_runs: [{ id: 10, status: 'completed', run_attempt: 1, created_at: '2026-12-10T00:00:00Z' }] }), { status: 200 });
        }
        if (u.pathname.endsWith('/attempts/1/jobs')) {
          return new Response(JSON.stringify({ total_count: 1, jobs: [{ id: 20, status: 'completed', conclusion: 'success', steps: [{ name: 'Record AI cost', conclusion: 'success', completed_at: '2026-12-10T00:01:00Z' }] }] }), { status: 200 });
        }
        return new Response('', { status: 200 });
      },
    });
    assert.equal(emptyCostLogScan.complete, false);

    // Cross-month rerun (created in Nov, attempt 2 executed in Dec) attributes ONLY Dec attempt and deduplicates carried-over job.id
    const crossMonthScan = await collectGitHubActionsCosts({
      repos: ['acme/app'],
      month: '2026-12',
      token: 'pat_test',
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/ai-qa-events.yml/runs')) return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
        if (u.pathname.endsWith('/ai-qa-schedules.yml/runs')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [{ id: 55, status: 'completed', run_attempt: 2, created_at: '2026-11-28T18:00:00Z' }],
          }), { status: 200 });
        }
        if (u.pathname.endsWith('/attempts/1/jobs')) {
          return new Response(JSON.stringify({
            total_count: 1,
            jobs: [{ id: 101, run_attempt: 1, status: 'completed', conclusion: 'success', steps: [{ name: 'Record AI cost', conclusion: 'success', completed_at: '2026-11-28T18:05:00Z' }] }],
          }), { status: 200 });
        }
        if (u.pathname.endsWith('/attempts/2/jobs')) {
          // GitHub returns BOTH carried-over job 101 (attempt 1) and new job 102 (attempt 2)
          return new Response(JSON.stringify({
            total_count: 2,
            jobs: [
              { id: 101, run_attempt: 1, status: 'completed', conclusion: 'success', steps: [{ name: 'Record AI cost', conclusion: 'success', completed_at: '2026-11-28T18:05:00Z' }] },
              { id: 102, run_attempt: 2, status: 'completed', conclusion: 'success', steps: [{ name: 'Record AI cost', conclusion: 'success', completed_at: '2026-12-03T10:00:00Z' }] },
            ],
          }), { status: 200 });
        }
        if (u.pathname.endsWith('/jobs/102/logs')) {
          return new Response('cost-tracker-step-begin: v1\ncost-tracker-record: {"schema_version":1,"layer":"layer2","tier":"A","claude":{"usd":0.5},"openai_usd":0.25}\n', { status: 200 });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    assert.equal(crossMonthScan.complete, true);
    assert.equal(crossMonthScan.records.length, 1);
    assert.equal(crossMonthScan.records[0].run_attempt, '2');
    assert.equal(crossMonthScan.records[0].timestamp, '2026-12-03T10:00:00Z');

    // Dedicated token boundary: GH_TOKEN / GITHUB_TOKEN alone must NOT silently be used for child-repo discovery
    const noPatRes = await fetchMonthlyCostData({
      month: '2026-12',
      discoverGitHubActions: true,
      discoverRepos: ['acme/app'],
      githubActionsToken: '',
      pricingData: pricing,
    });
    assert.equal(noPatRes.githubDiscoveryAttempted, true);
    assert.equal(noPatRes.githubDiscoveryComplete, false);

    // HTTP 403 (returned OR thrown with structured status:403) halts scan immediately without probing repo B
    const visitedRepos = [];
    const stopped = await collectGitHubActionsCosts({
      repos: ['acme/repo-a', 'acme/repo-b'],
      month: '2026-12',
      token: 'restricted_tok',
      fetchImpl: async (url) => {
        visitedRepos.push(url);
        return new Response('Resource not accessible by integration', { status: 403 });
      },
    });
    assert.equal(stopped.stoppedOn403, true);
    assert.equal(visitedRepos.length, 1);

    const thrown403Urls = [];
    const stoppedThrown = await collectGitHubActionsCosts({
      repos: ['acme/repo-a', 'acme/repo-b'],
      month: '2026-12',
      token: 'restricted_tok',
      fetchImpl: async (url) => {
        thrown403Urls.push(url);
        const e = new Error('Forbidden');
        e.status = 403;
        throw e;
      },
    });
    assert.equal(stoppedThrown.stoppedOn403, true);
    assert.equal(thrown403Urls.length, 1);
  });
});

describe('REQ-046: 180-slot cron staggering, Go go.mod auto-detection & rollout org-secret / active-skip', () => {
  test('180-slot cron offset never wraps across UTC midnight and preserves existing staggerMinute + hourOffset', () => {
    assert.equal(parseGoModModulePath('// comment\nmodule github.com/acme/gopulse // inline\n\ngo 1.23\n'), 'github.com/acme/gopulse');

    for (const slug of ['acme/a', 'acme/b', 'acme/c', 'acme/pulse-svc', 'acme/studio-web']) {
      const off = computeRepoCronOffset(slug);
      assert.ok(off.staggerMinute >= 0 && off.staggerMinute <= 59);
      assert.ok(off.hourOffset >= 0 && off.hourOffset <= 2);
      const sched = buildTierSchedules('S', off);
      for (const cron of sched.crons) {
        const [, hr] = cron.split(' ').map(Number);
        assert.ok(hr >= 18 && hr <= 23, `cron "${cron}" wrapped past UTC midnight`);
      }
    }

    const rendered = renderCallerWorkflows({
      engineRepo: 'acme/repo-autopilot',
      engineRef: 'caa609a00420bf501b9062eddcd6d0d5e2e9c31a',
      tier: 'A',
      runtime: 'go',
      activeTriggers: true,
      staggerMinute: 47,
      hourOffset: 2,
    });
    assert.match(rendered.schedulesYml, /cron: '47 20 \* \* 1,3,5'/);
    assert.match(rendered.schedulesYml, /cron: '47 23 1 \* \*'/);
    const detected = detectExistingRolloutState({
      '.github/workflows/ai-qa-events.yml': rendered.eventsYml,
      '.github/workflows/ai-qa-schedules.yml': `# stale comment cron: '5 18 * * 1,3,5'\n${rendered.schedulesYml}`,
    });
    assert.equal(detected.staggerMinute, 47);
    assert.equal(detected.hourOffset, 2);
    assert.equal(detected.isActive, true);

    // Conflicting active cron offsets must be rejected (isActive=false, cronConsistent=false)
    const corruptedSchedules = rendered.schedulesYml.replace("cron: '47 23 1 * *'", "cron: '12 23 1 * *'");
    const badDetected = detectExistingRolloutState({
      '.github/workflows/ai-qa-events.yml': rendered.eventsYml,
      '.github/workflows/ai-qa-schedules.yml': corruptedSchedules,
    });
    assert.equal(badDetected.cronConsistent, false);
    assert.equal(badDetected.schedulesActive, false);
    assert.equal(badDetected.isActive, false);

    // Extra conflicting github.event.schedule clause or unsupported cron suffix also fails closed
    const extraClauseSchedules = rendered.schedulesYml.replace(
      "github.event.schedule == '47 20 * * 1,3,5' ||",
      "github.event.schedule == '47 20 * * 1,3,5' || github.event.schedule == '10 18 * * *' ||",
    );
    assert.equal(detectExistingRolloutState({
      '.github/workflows/ai-qa-events.yml': rendered.eventsYml,
      '.github/workflows/ai-qa-schedules.yml': extraClauseSchedules,
    }).isActive, false);

    // Extra job using github.event_name == 'schedule', bracket notation, or quoted "cron": also fails closed
    const extraJobSchedules = `${rendered.schedulesYml}\n  extra-job:\n    if: github.event_name == 'schedule'\n    runs-on: ubuntu-latest\n`;
    assert.equal(detectExistingRolloutState({
      '.github/workflows/ai-qa-events.yml': rendered.eventsYml,
      '.github/workflows/ai-qa-schedules.yml': extraJobSchedules,
    }).isActive, false);
    const quotedCronSchedules = rendered.schedulesYml.replace("- cron: '47 20 * * 1,3,5'", "- \"cron\": '12 18 * * *'");
    assert.equal(detectExistingRolloutState({
      '.github/workflows/ai-qa-events.yml': rendered.eventsYml,
      '.github/workflows/ai-qa-schedules.yml': quotedCronSchedules,
    }).isActive, false);
    const bracketSched = rendered.schedulesYml.replace(
      "github.event.schedule == '47 20 * * 1,3,5' ||",
      "github.event.schedule == '47 20 * * 1,3,5' || github['event']['schedule'] == '0 18 * * *' ||",
    );
    assert.equal(detectExistingRolloutState({
      '.github/workflows/ai-qa-events.yml': rendered.eventsYml,
      '.github/workflows/ai-qa-schedules.yml': bracketSched,
    }).isActive, false);
  });

  test('Go coverage automatically strips module path read from workspaceRoot/go.mod and ignores symlinked go.mod', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'go-mod-cov-'));
    try {
      await writeFile(path.join(dir, 'go.mod'), 'module github.com/acme/gopulse\n\ngo 1.23\n');
      const before = 'mode: set\ngithub.com/acme/gopulse/internal/auth/jwt.go:10.1,15.2 4 1\ngithub.com/acme/gopulse/internal/auth/jwt.go:16.1,25.2 6 0\n';
      const after = 'mode: set\ngithub.com/acme/gopulse/internal/auth/jwt.go:10.1,15.2 4 1\ngithub.com/acme/gopulse/internal/auth/jwt.go:16.1,25.2 6 1\n';
      const parsed = parseCoverageReport(before, 'go', { workspaceRoot: dir });
      assert.equal(parsed.files[0].path, 'internal/auth/jwt.go');
      const gain = checkCoverageNetGain(before, after, ['internal/auth/jwt.go'], { runtime: 'go', workspaceRoot: dir });
      assert.equal(gain.ok, true);
      assert.equal(gain.targets[0].deltaCoveredLines, 6);

      // Symlinked go.mod must not be followed
      const symDir = path.join(dir, 'sym-ws');
      await mkdir(symDir);
      const canSymlink = await symlink(path.join(dir, 'go.mod'), path.join(symDir, 'go.mod')).then(() => true, () => false);
      if (canSymlink) {
        const symParsed = parseCoverageReport(before, 'go', { workspaceRoot: symDir });
        assert.equal(symParsed.files[0].path, 'github.com/acme/gopulse/internal/auth/jwt.go');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rollout-repo accepts paginated organization-secrets and skips verify on already-active upgrades unless --force-verify', async () => {
    const sec = await checkRequiredSecrets('acme/service', {
      execImpl: async (_cmd, args) => {
        if (args[0] === 'secret') return 'ANTHROPIC_API_KEY\t2026-12-01\n';
        if (args[0] === 'api' && String(args[1]).startsWith('repos/acme/service/actions/organization-secrets')) {
          const isPage1 = /[?&]page=1(?:&|$)/.test(String(args[1]));
          const batch = isPage1
            ? Array.from({ length: 100 }, (_, i) => ({ name: `OTHER_SECRET_${i}` }))
            : [{ name: 'OPENAI_API_KEY' }];
          return JSON.stringify({ total_count: 101, secrets: batch });
        }
        return '';
      },
    });
    assert.deepEqual(sec.missing, []);

    // Organization secrets beyond the alphabetically first 100 are NOT workflow-accessible on GitHub Actions
    const overLimitSec = await checkRequiredSecrets('acme/service', {
      execImpl: async (_cmd, args) => {
        if (args[0] === 'secret') return 'ANTHROPIC_API_KEY\t2026-12-01\n';
        if (args[0] === 'api' && String(args[1]).startsWith('repos/acme/service/actions/organization-secrets')) {
          const isPage1 = /[?&]page=1(?:&|$)/.test(String(args[1]));
          const batch = isPage1
            ? Array.from({ length: 100 }, (_, i) => ({ name: `AAA_SECRET_${String(i).padStart(3, '0')}` }))
            : [{ name: 'OPENAI_API_KEY' }]; // sorts after AAA_SECRET_000..099 -> index 100 (excluded!)
          return JSON.stringify({ total_count: 101, secrets: batch });
        }
        return '';
      },
    });
    assert.deepEqual(overLimitSec.missing, ['OPENAI_API_KEY']);

    let dispatched = 0;
    const activeUpgrade = await rolloutSingleRepo({
      repo: 'acme/service',
      phase: 'full',
      logger: quiet,
      sleepImpl: async () => {},
      onboardImpl: async (opts) => ({
        summary: { repo: opts.repo, prUrl: null, missingSecrets: [], eventsActive: true, schedulesActive: true },
        rulesetResult: { status: 'unchanged', rulesetId: 1 },
        stack: {},
        stackPaths: [],
      }),
      execImpl: async (_cmd, args) => {
        if (args[0] === 'pr' && args[1] === 'list') return '[]';
        if (args[0] === 'workflow' && args[1] === 'run') dispatched++;
        return '';
      },
    });
    assert.deepEqual(activeUpgrade.verify, { skippedAlreadyActive: true });
    assert.deepEqual(activeUpgrade.activate, { skippedAlreadyActive: true });
    assert.equal(dispatched, 0);
  });
});
