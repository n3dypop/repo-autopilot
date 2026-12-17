import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  PUBLISH_GATE_FLOOR,
  detectDiffImportance,
  loadPricing,
  loadTiers,
  parseModelOverridesFromContract,
  resolveTierConfig,
} from '../scripts/lib/cost-tracker.mjs';
import {
  evaluatePublishGateVerdict,
  isSensitiveGatePath,
  readWorkspaceFileSafe,
  runPublishGate,
} from '../scripts/run-publish-gate.mjs';
import { runLayer1Audit } from '../scripts/run-layer1-audit.mjs';
import { publishWeeklyAuditIssue, shouldRunForSchedule } from '../scripts/run-layer3-audit.mjs';
import { shouldRunLayer2ForSchedule } from '../scripts/select-coverage-targets.mjs';
import { runPrepare as runLayer4Prepare, runLayer4Verify } from '../scripts/run-layer4-verify.mjs';
import { runPrepare as runLayer5Prepare, runLayer5Product } from '../scripts/run-layer5-product.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE_SCRIPT = path.join(ROOT, 'scripts', 'run-publish-gate.mjs');
const quiet = { log() {}, warn() {}, error() {} };

const tiers = await loadTiers();
const pricing = await loadPricing();

describe('REQ-041: flexible importance routing & non-downgradable publish_gate floor', () => {
  test('pricing defaults use claude-sonnet-5-5 and claude-opus-5-5', () => {
    assert.equal(pricing.anthropic.sonnet.model_id, 'claude-sonnet-5-5');
    assert.equal(pricing.anthropic.opus.model_id, 'claude-opus-5-5');
  });

  test('publish_gate enforces gpt-6.2-astra (high) across S/A/B and cannot be downgraded by child engineering.md', () => {
    const downgradeAttempt = [
      '```autopilot',
      'importance: standard',
      'claude_model: sonnet',
      'openai_model: gpt-6.2-sol',
      'openai_reasoning_effort: medium',
      '```',
    ].join('\n');

    for (const tier of ['S', 'A', 'B']) {
      for (const layer of ['layer2', 'layer3', 'layer4', 'layer5']) {
        const cfg = resolveTierConfig(tiers, tier, layer, {
          phase: 'publish_gate',
          contractOverrides: downgradeAttempt,
        });
        assert.equal(cfg.openai.model, PUBLISH_GATE_FLOOR.model, `${tier}/${layer} model floor`);
        assert.ok(['high', 'xhigh'].includes(cfg.openai.reasoningEffort), `${tier}/${layer} effort floor`);
      }
    }

    // Upgrading reasoning_effort to xhigh in publish_gate IS permitted.
    const upgradeAttempt = '```autopilot\nopenai_reasoning_effort: xhigh\n```';
    const up = resolveTierConfig(tiers, 'B', 'layer3', { phase: 'publish_gate', contractOverrides: upgradeAttempt });
    assert.equal(up.openai.model, 'gpt-6.3-astra');
    assert.equal(up.openai.reasoningEffort, 'xhigh');
  });

  test('parseModelOverridesFromContract supports opus/claude-opus-5-5 and per-layer overrides', () => {
    const md = [
      '```autopilot',
      'importance: high',
      'importance_layer1: standard',
      'claude_model: claude-opus-5-5',
      'claude_model_layer3: claude-sonnet-5-5',
      'openai_model: gpt-6.2-astra',
      'openai_reasoning_effort: xhigh',
      '```',
    ].join('\n');
    const parsed = parseModelOverridesFromContract(md);
    assert.equal(parsed.importance, 'high');
    assert.equal(parsed.layerImportance.layer1, 'standard');
    assert.equal(parsed.claudeModel, 'opus');
    assert.equal(parsed.layerClaudeModel.layer3, 'sonnet');
    assert.equal(parsed.openaiModel, 'gpt-6.2-astra');
    assert.equal(parsed.openaiReasoningEffort, 'xhigh');

    const l2 = resolveTierConfig(tiers, 'A', 'layer2', { contractOverrides: md });
    assert.equal(l2.claude.model, 'opus');
    assert.equal(l2.claude.maxBudgetUsd, 2);
    assert.equal(l2.openai.model, 'gpt-6.3-astra');
    assert.equal(l2.openai.reasoningEffort, 'xhigh');

    // Explicit `importance_layer1: standard` cannot downgrade auto-detected security/workflow importance.
    const nonDowngraded = resolveTierConfig(tiers, 'A', 'layer1', {
      importance: 'high',
      autoImportance: true,
      contractOverrides: '```autopilot\nimportance_layer1: standard\n```',
    });
    assert.equal(nonDowngraded.openai.model, 'gpt-6.3-astra');
  });

  test('detectDiffImportance escalates security/workflow/crypto/updater diffs without false positives on CSS tokens or authors', () => {
    const mkDiff = (p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-old\n+new\n`;
    assert.equal(detectDiffImportance(mkDiff('.github/workflows/release.yml')), 'high');
    assert.equal(detectDiffImportance(mkDiff('crates/selfupdate/src/verify.rs')), 'high');
    assert.equal(detectDiffImportance(mkDiff('src/auth/jwt.ts')), 'high');
    assert.equal(detectDiffImportance(mkDiff('certs/root.pem')), 'high');
    assert.equal(detectDiffImportance(mkDiff('packages/pay/charge.ts'), { criticalGlobs: ['packages/pay/**'] }), 'high');

    // Spend-safe non-matches:
    assert.equal(detectDiffImportance(mkDiff('styles/tokens.css')), 'standard');
    assert.equal(detectDiffImportance(mkDiff('docs/authors.md')), 'standard');
    assert.equal(detectDiffImportance(mkDiff('src/components/Button.tsx')), 'standard');
  });
});

describe('REQ-041: evaluatePublishGateVerdict & runPublishGate across tests, docs, findings, proposals', () => {
  test('all-or-nothing (`tests` & `docs`) rejects tautologies, missing IDs, and non-verified keep entries', () => {
    const ok = evaluatePublishGateVerdict({
      approved: true,
      summary: 'Strong behavioral regression coverage.',
      items: [{ id: 'tests/auth.test.ts', verdict: 'keep', reason_code: 'verified', evidence: 'Fails if verifySignature skips expiry check.' }],
    }, { kind: 'tests', expectedIds: ['tests/auth.test.ts'] });
    assert.equal(ok.approved, true);
    assert.deepEqual(ok.keptIds, ['tests/auth.test.ts']);

    const tautology = evaluatePublishGateVerdict({
      approved: false,
      summary: 'Only asserts true === true.',
      items: [{ id: 'tests/auth.test.ts', verdict: 'reject', reason_code: 'tautology', evidence: 'No production call.' }],
    }, { kind: 'tests', expectedIds: ['tests/auth.test.ts'] });
    assert.equal(tautology.approved, false);
    assert.match(tautology.reasons.join('; '), /tautology/);

    // Contradictory keep + mock_only must fail closed.
    const contradictory = evaluatePublishGateVerdict({
      approved: true,
      summary: 'Contradictory',
      items: [{ id: 'tests/auth.test.ts', verdict: 'keep', reason_code: 'mock_only', evidence: 'Mocks the SUT itself.' }],
    }, { kind: 'tests', expectedIds: ['tests/auth.test.ts'] });
    assert.equal(contradictory.approved, false);

    // Missing expected file must fail closed even when approved:true.
    const partial = evaluatePublishGateVerdict({
      approved: true,
      summary: 'Partial',
      items: [{ id: 'tests/a.test.ts', verdict: 'keep', reason_code: 'verified', evidence: 'ok' }],
    }, { kind: 'tests', expectedIds: ['tests/a.test.ts', 'tests/b.test.ts'] });
    assert.equal(partial.approved, false);
    assert.deepEqual(partial.missingIds, ['tests/b.test.ts']);
  });

  test('runPublishGate (`tests` & `docs`) calls gpt-6.2-astra, appends PR provenance on pass, and blocks hallucinated docs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pubgate-'));
    try {
      await writeFile(path.join(dir, 'pr-body.md'), '## Nightly Tests\n\nCoverage increased.');
      let capturedCall = null;
      const res = await runPublishGate({
        kind: 'tests',
        tier: 'B',
        repo: 'acme/widget',
        workspace: dir,
        files: ['tests/math.test.js'],
        targets: [{ source_file: 'src/math.js' }],
        claudeMd: '```autopilot\nopenai_model: gpt-6.2-sol\nopenai_reasoning_effort: medium\n```',
        diffText: 'diff --git a/tests/math.test.js b/tests/math.test.js\nnew file mode 100644\n--- /dev/null\n+++ b/tests/math.test.js\n@@ -0,0 +1,3 @@\n+import { add } from "../src/math.js";\n+assert.equal(add(2, 3), 5);\n',
        prBodyPath: path.join(dir, 'pr-body.md'),
        openaiUsageOut: path.join(dir, 'gate-usage.json'),
        env: { OPENAI_API_KEY: 'test-key' },
        callResponsesApiImpl: async (opts) => {
          capturedCall = opts;
          return {
            parsed: {
              approved: true,
              summary: 'Catches off-by-one mutation in add().',
              items: [{ id: 'tests/math.test.js', verdict: 'keep', reason_code: 'verified', evidence: 'Mutating + to - fails.' }],
            },
            usage: { input_tokens: 400, cached_tokens: 0, output_tokens: 90 },
            model: opts.model,
          };
        },
        logger: quiet,
      });
      assert.equal(res.approved, true);
      assert.equal(capturedCall.model, 'gpt-6.3-astra');
      assert.equal(capturedCall.reasoningEffort, 'high');
      assert.ok(!('temperature' in capturedCall) && !('top_p' in capturedCall));
      const updatedBody = await readFile(path.join(dir, 'pr-body.md'), 'utf8');
      assert.match(updatedBody, /Upper-tier quality gate \(`gpt-6\.3-astra`, `high`\)/);

      const docReject = await runPublishGate({
        kind: 'docs',
        tier: 'A',
        repo: 'acme/widget',
        workspace: dir,
        files: ['README.md'],
        audit: { doc_drift_targets: [{ doc_file: 'README.md', code_reference: 'src/cli.js', drift_summary: 'flags' }] },
        diffText: 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # CLI\n+Run `cli --nonexistent-magic-flag`.\n',
        mockOpenaiJson: {
          approved: false,
          summary: 'Invented CLI flag.',
          items: [{ id: 'README.md', verdict: 'reject', reason_code: 'hallucinated_claim', evidence: '--nonexistent-magic-flag is absent from src/cli.js' }],
        },
        logger: quiet,
      });
      assert.equal(docReject.approved, false);
      assert.match(docReject.reasons.join('; '), /hallucinated_claim/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('CLI --dry-run runs offline with zero network calls and fails closed (exit code 1)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pubgate-cli-'));
    try {
      const filesPath = path.join(dir, 'files.txt');
      const diffPath = path.join(dir, 'cand.diff');
      await writeFile(filesPath, 'README.md\n');
      await writeFile(diffPath, 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-a\n+b\n');
      let exitCode = 0;
      try {
        await execFileP(process.execPath, [
          GATE_SCRIPT,
          '--kind', 'docs',
          '--tier', 'A',
          '--workspace', dir,
          '--files', filesPath,
          '--diff-file', diffPath,
          '--dry-run',
        ], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '' } });
      } catch (err) {
        exitCode = err.code;
      }
      assert.equal(exitCode, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('REQ-041: Cross-layer integration (L1 auto-escalate, L3 Issue gate, L4/L5 retry opus & empty Discussion skip)', () => {
  test('Layer 1 --auto-escalate upgrades OpenAI to gpt-6.2-astra on workflow/security diffs only', async () => {
    let modelUsed = null;
    const callResponsesApiImpl = async (opts) => {
      modelUsed = opts.model;
      return {
        parsed: { summary: 'ok', overall_risk: 'low', verdict: 'approve', findings: [], verified_safe_areas: [] },
        usage: { input_tokens: 10, cached_tokens: 0, output_tokens: 5 },
        model: opts.model,
      };
    };
    const common = {
      tier: 'A',
      autoEscalate: true,
      claudeRaw: '',
      repo: 'acme/widget',
      prNumber: 9,
      env: { OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't' },
      callResponsesApiImpl,
      upsertIssueCommentImpl: async (a) => ({ action: 'created', body: a.body }),
      logger: quiet,
    };
    await runLayer1Audit({
      ...common,
      diffText: 'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-a\n+b\n',
    });
    assert.equal(modelUsed, 'gpt-6.3-astra');

    await runLayer1Audit({
      ...common,
      diffText: 'diff --git a/src/ui/label.ts b/src/ui/label.ts\n--- a/src/ui/label.ts\n+++ b/src/ui/label.ts\n@@ -1 +1 @@\n-a\n+b\n',
    });
    assert.equal(modelUsed, 'gpt-6.2-sol');
  });

  test('Layer 3 publishWeeklyAuditIssue filters speculative findings, recomputes health, and skips Issue when 0 survive', async () => {
    const auditPayload = {
      executive_summary: 'CRITICAL RCE in foo.js and minor drift in bar.js',
      overall_health: 'at_risk',
      findings: [
        { fingerprint: 'hallucinated-rce', severity: 'critical', category: 'security', file: 'src/foo.js', line: 10, title: 'Fake RCE', description: 'Speculative', remediation: 'None' },
        { fingerprint: 'real-low-debt', severity: 'low', category: 'architecture_debt', file: 'src/bar.js', line: 4, title: 'Dead branch', description: 'Unreachable if', remediation: 'Remove branch' },
      ],
      doc_drift_targets: [],
    };
    let postedIssue = null;
    const partialRes = await publishWeeklyAuditIssue({
      audit: auditPayload,
      weekKey: '2026-49',
      owner: 'acme',
      repo: 'widget',
      token: 'tok',
      mockOpenIssues: [],
      publishGate: true,
      publishGateImpl: async () => ({
        approved: true,
        model: 'gpt-6.2-astra',
        keptIds: ['real-low-debt'],
        rejectedItems: [{ id: 'hallucinated-rce', verdict: 'reject', reason_code: 'hallucinated_claim', evidence: 'No exec call in foo.js' }],
      }),
      fetchImpl: async (_url, init) => {
        if (init?.method === 'POST') {
          postedIssue = JSON.parse(init.body);
          return new Response(JSON.stringify({ number: 77, html_url: 'https://github.com/acme/widget/issues/77' }), { status: 201 });
        }
        return new Response('[]', { status: 200 });
      },
      logger: quiet,
    });
    assert.equal(partialRes.action, 'created');
    assert.equal(partialRes.fresh.length, 1);
    assert.equal(partialRes.fresh[0].fingerprint, 'real-low-debt');
    assert.match(postedIssue.title, /\(healthy\)/);
    assert.doesNotMatch(postedIssue.body, /CRITICAL RCE in foo\.js/);

    // When 0 findings survive the upper-tier gate, zero GitHub Issues are created.
    let postCount = 0;
    const zeroRes = await publishWeeklyAuditIssue({
      audit: auditPayload,
      weekKey: '2026-49',
      owner: 'acme',
      repo: 'widget',
      token: 'tok',
      mockOpenIssues: [],
      publishGate: true,
      publishGateImpl: async () => ({ approved: false, model: 'gpt-6.2-astra', keptIds: [], rejectedItems: [] }),
      fetchImpl: async (_url, init) => {
        if (init?.method === 'POST') postCount += 1;
        return new Response('[]', { status: 200 });
      },
      logger: quiet,
    });
    assert.equal(zeroRes.action, 'skipped-publish-gate');
    assert.equal(postCount, 0);
  });

  test('Layer 4 & Layer 5 escalate Claude to opus on retry (`priorFeedback`) and verify with gpt-6.2-astra', async () => {
    const l4Retry = await runLayer4Prepare({
      tier: 'A',
      runtime: 'node',
      repo: 'acme/widget',
      event: { issue: { number: 5, title: 'Bug', body: 'Fix', author_association: 'OWNER' } },
      overrides: { test_cmd: 'npm test' },
      claudeMdSource: '/virtual/CLAUDE.md',
      priorFeedback: 'Audit: previous attempt missed null check',
      readFileImpl: async (p, enc) => (p === '/virtual/CLAUDE.md' ? '' : readFile(p, enc ?? 'utf8')),
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      logger: quiet,
    });
    assert.equal(l4Retry.outputs.claude_model, 'opus');
    assert.equal(l4Retry.outputs.claude_max_budget_usd, 2);

    let l4VerifyModel = null;
    await runLayer4Verify({
      tier: 'B',
      repo: 'acme/widget',
      number: 5,
      testsPassed: true,
      claudeMdText: '```autopilot\nopenai_model: gpt-6.2-sol\n```',
      porcelainText: ' M src/math.js\n M tests/math.test.js\n',
      diffText: 'diff --git a/src/math.js b/src/math.js\n--- a/src/math.js\n+++ b/src/math.js\n@@ -1 +1 @@\n-return a - b;\n+return a + b;\n\ndiff --git a/tests/math.test.js b/tests/math.test.js\n--- a/tests/math.test.js\n+++ b/tests/math.test.js\n@@ -1 +1 @@\n-assert(true);\n+assert.equal(add(1,2),3);\n',
      env: { OPENAI_API_KEY: 'k', GH_TOKEN: 't' },
      callResponsesApiImpl: async (opts) => {
        l4VerifyModel = opts.model;
        return {
          parsed: { approved: true, risk_level: 'low', summary: 'ok', scope_minimal: true, tests_adequate: true, blocking_issues: [], side_effects: [] },
          usage: { input_tokens: 10, cached_tokens: 0, output_tokens: 5 },
          model: opts.model,
        };
      },
      upsertIssueCommentImpl: async (a) => ({ action: 'created', body: a.body }),
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      logger: quiet,
    });
    assert.equal(l4VerifyModel, 'gpt-6.3-astra');

    const productMd = '# Product\n\n## Strict Non-Goals\n- Never add telemetry.\n\n```autopilot\nstage: mvp\nmonetization: free\nbottleneck: activation\nnorth_star_metric: weekly_active\nfeature_flag_mechanism: none\nfeature_flag_default: off\n```\n';
    const l5Retry = await runLayer5Prepare({
      tier: 'A',
      mode: 'prototype',
      runtime: 'node',
      repo: 'acme/widget',
      event: { issue: { number: 8, title: '[Prototype] X', body: 'Y', author_association: 'OWNER' } },
      overrides: { test_cmd: 'npm test' },
      claudeMdSource: '/virtual/CLAUDE.md',
      productMdSource: '/virtual/PRODUCT.md',
      priorFeedback: 'Audit: missing negative test',
      readFileImpl: async (p, enc) => (p === '/virtual/PRODUCT.md' ? productMd : p === '/virtual/CLAUDE.md' ? '' : readFile(p, enc ?? 'utf8')),
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      logger: quiet,
    });
    assert.equal(l5Retry.outputs.claude_model, 'opus');
  });

  test('Layer 5 ux-friction / pm-ideation runs publish_gate and skips empty Discussions (`skipped-empty`)', async () => {
    const productMd = '# Product\n\n## Strict Non-Goals\n- Never add billing.\n\n```autopilot\nstage: mvp\nmonetization: free\nbottleneck: activation\nnorth_star_metric: weekly_active\nfeature_flag_pattern: FEATURE_AI_<SNAKE_CASE_NAME>\nfeature_flag_mechanism: env\nfeature_flag_default: off\n```\n';
    let discussionCalled = false;
    const res = await runLayer5Product({
      mode: 'ux-friction',
      tier: 'A',
      repo: 'acme/widget',
      productMdText: productMd,
      claudeMdText: '',
      claudeReport: 'Explorer notes',
      publishGate: true,
      mockOpenaiJson: {
        mode: 'ux-friction',
        product_context_summary: 'Summary',
        target_bottleneck: 'activation',
        proposals: [{
          id: 'P1',
          title: 'Speculative rewrite',
          leverage_type: 'other',
          ops_footprint: 'none',
          maintenance_burden: 'adds',
          problem_evidence: 'Weak',
          hypothesis: 'Maybe faster',
          target_metric: 'speed',
          estimated_effort: 'l',
          impact_score: 5,
          confidence_score: 4,
          first_step: 'Rewrite everything',
          implementation_sketch: 'Big refactor',
          feature_flag_name: 'FEATURE_AI_REWRITE',
          touches_non_goal: false,
          non_goal_check_note: 'ok',
        }],
        prototype_audit: null,
      },
      publishGateImpl: async (gateOpts) => {
        assert.equal(gateOpts.kind, 'proposals');
        return {
          approved: false,
          model: 'gpt-6.2-astra',
          keptIds: [],
          rejectedItems: [{ id: 'P1', verdict: 'reject', reason_code: 'speculative_or_unactionable', evidence: 'Broad rewrite without evidence' }],
        };
      },
      publishDiscussionImpl: async () => {
        discussionCalled = true;
        return { action: 'created', discussion: { id: 'D1', number: 1, url: 'https://x/1' }, category: null };
      },
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      logger: quiet,
    });
    assert.equal(res.kept.length, 0);
    assert.equal(res.dropped.length, 1);
    assert.match(res.dropped[0].reason, /publish-gate rejected/);
    assert.equal(res.discussion.action, 'skipped-empty');
    assert.equal(discussionCalled, false);
  });

  test('Codex & Opus 5.5 audit regressions: secret exclusions, duplicate IDs, non-downgradable retries, auth.ts vs authors/, and gate outage failure', async () => {
    // 1. Secret / key / lockfile paths are blocked in readWorkspaceFileSafe (both requested & resolved).
    for (const p of ['.env', '.envrc', 'config/.env.production', 'certs/private.key', 'certs/cert.pem', 'secrets/token.txt', 'package-lock.json', 'poetry.lock', 'custom.lock']) {
      assert.equal(isSensitiveGatePath(p), true, `expected ${p} to be blocked`);
    }
    assert.equal(isSensitiveGatePath('src/auth.ts'), false);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'pubgate-sec-'));
    try {
      await writeFile(path.join(dir, '.env'), 'SECRET_KEY=topsecret\n');
      assert.equal(await readWorkspaceFileSafe(dir, '.env'), null);
      const longLines = Array.from({ length: 1800 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
      await writeFile(path.join(dir, 'big.ts'), longLines);
      const sliced = await readWorkspaceFileSafe(dir, 'big.ts:1750-1755', { maxBytes: 4096 });
      assert.match(sliced, /1750: const line1750 = 1750;/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    // 2. Standalone auth files (`src/auth.ts`, `src/authentication.ts`) escalate; `authors/` does NOT.
    const mkDiff = (p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-old\n+new\n`;
    assert.equal(detectDiffImportance(mkDiff('src/auth.ts')), 'high');
    assert.equal(detectDiffImportance(mkDiff('src/authentication.ts')), 'high');
    assert.equal(detectDiffImportance(mkDiff('authors/list.json')), 'standard');

    // 3. `importance: critical` beats auto-detected `high`, and `claude_model: sonnet` never cancels retry `opus` or `deep-audit`.
    const critCfg = resolveTierConfig(tiers, 'S', 'layer1', {
      importance: 'high',
      autoImportance: true,
      contractOverrides: '```autopilot\nimportance: critical\nclaude_model: sonnet\nopenai_model: gpt-6.2-sol\n```',
    });
    assert.equal(critCfg.claude.model, 'fable');
    assert.equal(critCfg.openai.model, 'gpt-6.3-astra');
    assert.equal(critCfg.openai.reasoningEffort, 'xhigh');

    const retryCfg = resolveTierConfig(tiers, 'A', 'layer4', {
      importance: 'high',
      contractOverrides: '```autopilot\nclaude_model: sonnet\n```',
    });
    assert.equal(retryCfg.claude.model, 'opus');

    // 4. Duplicate proposal IDs (`P1`, `P1`) get deduplicated before publish_gate so one approval never publishes two proposals.
    const productMd = '# Product\n\n## Strict Non-Goals\n- Never add billing.\n\n```autopilot\nstage: mvp\nmonetization: free\nbottleneck: activation\nnorth_star_metric: weekly_active\nfeature_flag_pattern: FEATURE_AI_<SNAKE_CASE_NAME>\nfeature_flag_mechanism: env\nfeature_flag_default: off\n```\n';
    const mkProp = (title) => ({
      id: 'P1',
      title,
      leverage_type: 'time_to_aha',
      ops_footprint: 'none',
      maintenance_burden: 'reduces',
      problem_evidence: 'src/cli.ts:10',
      hypothesis: 'Faster setup',
      target_metric: 'activation',
      estimated_effort: 'xs',
      impact_score: 7,
      confidence_score: 7,
      first_step: 'Add check',
      implementation_sketch: 'Small helper',
      feature_flag_name: 'FEATURE_AI_DOCTOR',
      touches_non_goal: false,
      non_goal_check_note: 'ok',
    });
    let seenGateIds = [];
    const dupRes = await runLayer5Product({
      mode: 'ux-friction',
      tier: 'A',
      repo: 'acme/widget',
      productMdText: productMd,
      claudeReport: 'ok',
      publishGate: true,
      mockOpenaiJson: {
        mode: 'ux-friction',
        product_context_summary: 'UNVERIFIED SECOND CLAIM',
        target_bottleneck: 'activation',
        proposals: [mkProp('First distinct idea'), mkProp('Second distinct idea')],
        prototype_audit: null,
      },
      publishGateImpl: async (gateOpts) => {
        seenGateIds = gateOpts.proposals.map((p) => p.id);
        return {
          approved: true,
          model: 'gpt-6.2-astra',
          keptIds: ['P1'],
          rejectedItems: [{ id: 'P2', verdict: 'reject', reason_code: 'insufficient_evidence', evidence: 'Weak second idea' }],
        };
      },
      publishDiscussionImpl: async () => ({ action: 'created', discussion: { id: 'D2', number: 2, url: 'https://x/2' }, category: null }),
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      logger: quiet,
    });
    assert.deepEqual(seenGateIds, ['P1', 'P2']);
    assert.equal(dupRes.kept.length, 1);
    assert.doesNotMatch(dupRes.body, /UNVERIFIED SECOND CLAIM/);

    // 5. Empty evidence or approved:false in item-filtered mode fails closed, and `source === 'error'` throws instead of looking green.
    assert.equal(evaluatePublishGateVerdict({
      approved: true,
      summary: 'No evidence',
      items: [{ id: 'P1', verdict: 'keep', reason_code: 'verified', evidence: '   ' }],
    }, { kind: 'proposals', expectedIds: ['P1'] }).approved, false);

    await assert.rejects(
      publishWeeklyAuditIssue({
        audit: { executive_summary: 's', overall_health: 'attention_needed', findings: [{ fingerprint: 'fp-1', severity: 'medium', category: 'security', file: 'src/a.js', line: 1, title: 't', description: 'd', remediation: 'r' }], doc_drift_targets: [] },
        weekKey: '2026-49',
        owner: 'acme',
        repo: 'widget',
        token: 'tok',
        mockOpenIssues: [],
        publishGate: true,
        publishGateImpl: async () => ({ source: 'error', approved: false, reasons: ['OpenAI HTTP 503'] }),
        logger: quiet,
      }),
      /OpenAI HTTP 503/,
    );

    // 6. REQ-042: Friday 18:40 UTC cron delayed past midnight into Saturday 01:19 UTC still runs when cron specifies 1,3,5.
    const satUtc = new Date('2026-12-05T01:19:11Z'); // Saturday (getUTCDay() === 6)
    assert.equal(shouldRunLayer2ForSchedule('3x_weekly', 'schedule', satUtc, '40 18 * * 1,3,5'), true);
    assert.equal(shouldRunLayer2ForSchedule('3x_weekly', 'schedule', satUtc, '0 18 * * *'), false);
    const day8Utc = new Date('2026-12-08T00:30:00Z');
    assert.equal(shouldRunForSchedule('monthly', { eventName: 'schedule', now: day8Utc, eventSchedule: '0 19 1-7 * 0' }), true);
    assert.equal(shouldRunForSchedule('monthly', { eventName: 'schedule', now: day8Utc, eventSchedule: '0 19 * * 0' }), false);
  });
});
