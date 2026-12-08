import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkScheduledBacklog,
  evaluateScheduledBacklog,
  hasMaintainerResponse,
  isAutopilotIssue,
  isAutopilotPr,
} from '../scripts/lib/backlog-guard.mjs';
import { detectRepoStack } from '../scripts/onboard-repo.mjs';
import { runPrepare as runLayer5Prepare } from '../scripts/run-layer5-product.mjs';

const quiet = { log() {}, warn() {}, error() {} };
const botActor = { login: 'github-actions[bot]', __typename: 'Bot' };
const dependabotActor = { login: 'dependabot[bot]', __typename: 'Bot' };
const ownerActor = { login: 'acme', __typename: 'User' };
const randoActor = { login: 'stranger', __typename: 'User' };

describe('REQ-043: Unresponded PR / Issue / Discussion backlog guard', () => {
  test('identifies autopilot PRs and Issues while ignoring Dependabot PRs and user Issues', () => {
    assert.equal(isAutopilotPr({ number: 1, headRefName: 'ai/nightly-tests-99', author: botActor, labels: { nodes: [] } }), true);
    assert.equal(isAutopilotPr({ number: 2, headRefName: 'dependabot/npm_and_yarn/x', author: dependabotActor, labels: { nodes: [{ name: 'dependencies' }] } }), false);
    assert.equal(isAutopilotIssue({ number: 3, author: botActor, labels: { nodes: [{ name: 'ai-weekly-audit' }] }, body: '' }), true);
    assert.equal(isAutopilotIssue({ number: 4, author: ownerActor, labels: { nodes: [{ name: 'bug' }] }, body: 'Regular bug' }), false);
  });

  test('skips scheduled runs when an open AI PR or AI Issue has zero trusted human comments/reviews/reactions', () => {
    const unrespondedPr = {
      number: 54,
      headRefName: 'ai/nightly-tests-123',
      isDraft: true,
      author: botActor,
      labels: { nodes: [{ name: 'ai-nightly-tests' }] },
      comments: { nodes: [{ author: randoActor, authorAssociation: 'NONE' }] },
      reviews: { nodes: [] },
      reactions: { nodes: [{ user: randoActor }] },
    };

    for (const layer of ['layer2', 'layer3', 'layer5']) {
      const res = evaluateScheduledBacklog({ pullRequests: [unrespondedPr], issues: [] }, { layer, eventName: 'schedule', repoOwner: 'acme' });
      assert.equal(res.skip, true, `expected ${layer} to skip`);
      assert.deepEqual(res.unrespondedPrs, [54]);
    }

    // Manual workflow_dispatch always runs even when unresponded PRs exist.
    const manual = evaluateScheduledBacklog({ pullRequests: [unrespondedPr], issues: [] }, { layer: 'layer2', eventName: 'workflow_dispatch', repoOwner: 'acme' });
    assert.equal(manual.skip, false);

    // Once the owner/collaborator comments, reviews, or reacts, hasMaintainerResponse becomes true.
    const respondedPr = {
      ...unrespondedPr,
      reviews: { nodes: [{ author: ownerActor, authorAssociation: 'OWNER', state: 'COMMENTED' }] },
    };
    assert.equal(hasMaintainerResponse(respondedPr, { repoOwner: 'acme' }), true);
    const afterResponse = evaluateScheduledBacklog({ pullRequests: [respondedPr], issues: [] }, { layer: 'layer2', eventName: 'schedule', repoOwner: 'acme' });
    assert.equal(afterResponse.skip, false);
  });

  test('skips scheduled Layer 3 & Layer 2 when an AI Weekly Audit Issue is unresponded', () => {
    const unrespondedAudit = {
      number: 12,
      author: botActor,
      labels: { nodes: [{ name: 'ai-weekly-audit' }] },
      body: '<!-- ai-weekly-audit:2026-49 -->\nFindings...',
      comments: { nodes: [] },
      reactions: { nodes: [] },
    };
    const res = evaluateScheduledBacklog({ pullRequests: [], issues: [unrespondedAudit] }, { layer: 'layer3', eventName: 'schedule', repoOwner: 'acme' });
    assert.equal(res.skip, true);
    assert.deepEqual(res.unrespondedIssues, [12]);

    // Owner 👍 reaction marks the audit Issue as acknowledged.
    const reactedAudit = {
      ...unrespondedAudit,
      reactions: { nodes: [{ user: ownerActor }] },
    };
    assert.equal(evaluateScheduledBacklog({ pullRequests: [], issues: [reactedAudit] }, { layer: 'layer3', eventName: 'schedule', repoOwner: 'acme' }).skip, false);
  });

  test('skips scheduled Layer 5 when latest AI Discussion has no reaction, reply, or prototype Issue', () => {
    const latestDisc = {
      number: 55,
      author: botActor,
      body: '<!-- ai-product-evolve -->\n<!-- ai-product-ledger {"v":1,"proposals":[{"id":"P1","slug":"quick-doctor"}]} -->\nBody',
      comments: { nodes: [] },
      reactions: { nodes: [] },
    };
    const skipped = evaluateScheduledBacklog({
      pullRequests: [],
      issues: [],
      discussions: [latestDisc],
      prototypeRefs: [],
    }, { layer: 'layer5', eventName: 'schedule', repoOwner: 'acme' });
    assert.equal(skipped.skip, true);
    assert.deepEqual(skipped.unrespondedDiscussions, [55]);

    // Opening a one-tap prototype Issue referencing the slug counts as maintainer engagement!
    const acted = evaluateScheduledBacklog({
      pullRequests: [],
      issues: [],
      discussions: [latestDisc],
      prototypeRefs: [{ number: 56, body: '<!-- ai-prototype-ref date=2026-12-06 mode=pm-ideation id=P1 slug=quick-doctor -->' }],
    }, { layer: 'layer5', eventName: 'schedule', repoOwner: 'acme' });
    assert.equal(acted.skip, false);
  });

  test('checkScheduledBacklog fails closed on GraphQL errors during schedule runs and wires cleanly into Layer 5 runPrepare', async () => {
    const failed = await checkScheduledBacklog({
      repo: 'acme/widget',
      layer: 'layer2',
      eventName: 'schedule',
      token: 'tok',
      fetchImpl: async () => new Response('Internal Server Error', { status: 500 }),
      logger: quiet,
    });
    assert.equal(failed.skip, true);
    assert.match(failed.reason, /fail-closed/);

    const productMd = '# Product\n\n## Strict Non-Goals\n- Never add billing.\n\n```autopilot\nstage: mvp\nmonetization: free\nbottleneck: activation\nnorth_star_metric: weekly_active\nfeature_flag_mechanism: none\nfeature_flag_default: off\n```\n';
    const prep = await runLayer5Prepare({
      tier: 'A',
      mode: 'pm-ideation',
      runtime: 'node',
      repo: 'acme/widget',
      eventName: 'schedule',
      claudeMdSource: '/v/c.md',
      productMdSource: '/v/p.md',
      checkBacklogImpl: async () => ({ skip: true, reason: '1 unresponded AI PR (#54)' }),
      readFileImpl: async (p) => (p === '/v/p.md' ? productMd : ''),
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      logger: quiet,
    });
    assert.equal(prep.run, false);
    assert.match(prep.backlogSkipReason, /#54/);
  });

  test('detectRepoStack identifies Rust (`Cargo.toml`) and C++ (`CMakeLists.txt`) stacks cleanly', () => {
    const rust = detectRepoStack({
      files: { 'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n', 'README.md': '# CaseBMC\nRust BMC firmware.\n' },
      paths: ['Cargo.toml', 'README.md'],
    }, { repoName: 'acme/casebmc' });
    assert.equal(rust.runtime, 'node');
    assert.equal(rust.language, 'Rust');
    assert.equal(rust.package_manager, 'cargo');
    assert.equal(rust.test, 'cargo test');
    assert.equal(rust.typecheck, 'cargo check --all-targets');

    const cppRust = detectRepoStack({
      files: { 'Cargo.toml': '[package]\nname="x"\n', 'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.20)\n' },
      paths: ['Cargo.toml', 'CMakeLists.txt'],
    }, { repoName: 'acme/cableloom' });
    assert.equal(cppRust.language, 'C++ / Rust');
  });

  test('REQ-044: Rust cargo-llvm-cov + {stem}, uv without pytest, stdlib Python vault, Markdown skills, vp monorepo, and Layer 2-5 secret guards', async () => {
    const { readFile } = await import('node:fs/promises');
    const pathMod = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const root = pathMod.resolve(pathMod.dirname(fileURLToPath(import.meta.url)), '..');
    const { expandTestCommand } = await import('../scripts/check-coverage-gain.mjs');
    const {
      isProductionSource,
      proposeTestFile,
      resolveChildConfig,
      buildClaudeAllowedTools,
    } = await import('../scripts/select-coverage-targets.mjs');
    const { renderEngineeringContract } = await import('../scripts/onboard-repo.mjs');

    // 1. Rust crate (lib + bin vs binary-only) + {stem} expansion + .rs LCOV candidate
    assert.deepEqual(expandTestCommand('cargo test --test {stem}', ['tests/bootcfg_test.rs']), ["cargo test --test 'bootcfg_test'"]);
    const rustBinOnly = detectRepoStack({
      files: { 'Cargo.toml': '[package]\nname = "casebmc-server"\nversion = "1.0.0"\n' },
      paths: ['Cargo.toml', 'src/main.rs', 'src/cli.rs'],
    }, { repoName: 'acme/casebmc-server' });
    assert.equal(rustBinOnly.test_coverage, 'cargo llvm-cov --lcov --output-path /tmp/ai-work/cov-out/lcov.info');
    assert.equal(rustBinOnly.test_single, 'cargo test --test {stem}');
    assert.equal(rustBinOnly.test_file_regex, '^tests/(?:[A-Za-z0-9_-]+\\.rs|(?:common|support|helpers|fixtures)/mod\\.rs)$');
    assert.ok(new RegExp(rustBinOnly.test_file_regex).test('tests/common/mod.rs'));
    assert.equal(isProductionSource('src/cli.rs', 'node', rustBinOnly.test_file_regex), true);
    assert.equal(proposeTestFile('src/cli.rs', 'node', rustBinOnly.test_file_regex), 'tests/cli_test.rs');
    const rustEng = renderEngineeringContract(rustBinOnly, { repo: 'acme/casebmc-server' });
    assert.match(rustEng, /CARGO_BIN_EXE_casebmc-server/);
    const rustCfg = resolveChildConfig(rustEng, 'node');
    assert.match(buildClaudeAllowedTools(rustCfg), /cargo test --test \*/);

    // 2. Python uv without pytest in pyproject.toml (CodexPulse shape)
    const uvNoPytest = detectRepoStack({
      files: { 'pyproject.toml': '[project]\nname = "codex-pulse"\nrequires-python = ">=3.13,<3.15"\ndependencies = ["discord.py>=2.6,<3"]\n', '.python-version': '3.14\n' },
      paths: ['pyproject.toml', '.python-version', 'uv.lock', 'src', 'src/codex_pulse/cli.py'],
    }, { repoName: 'acme/CodexPulse' });
    assert.equal(uvNoPytest.test, 'uv run --with pytest pytest');
    assert.equal(uvNoPytest.coverage_output, '/tmp/ai-work/cov-out/coverage.json');
    assert.match(uvNoPytest.test_coverage, /--with pytest --with coverage/);
    const uvCfg = resolveChildConfig(renderEngineeringContract(uvNoPytest, { repo: 'acme/CodexPulse' }), 'python');
    assert.equal(uvCfg.coverage_output, '/tmp/ai-work/cov-out/coverage.json');

    // 3. Stdlib Python Vault without pyproject.toml (ToolkitDevelopment-Vault shape)
    const pyVault = detectRepoStack({
      files: { 'README.md': '# Vault\nEngineering guides and patterns.\n', 'AGENTS.md': '# Rules\n' },
      paths: ['README.md', 'AGENTS.md', 'guides/doc.md', 'scripts/check-vault.py', 'scripts/test_vault.py'],
    }, { repoName: 'acme/ToolkitDevelopment-Vault' });
    assert.equal(pyVault.runtime, 'python');
    assert.equal(pyVault.install, 'none');
    assert.equal(pyVault.typecheck, 'python scripts/check-vault.py');
    assert.match(pyVault.test, /python -m unittest discover -s scripts/);

    // 4. Markdown / Agent Skills repository without executable code (agent-conbination-skills shape)
    const mdSkills = detectRepoStack({
      files: { 'README.md': '# Agent Skills\nReusable orchestration skills.\n' },
      paths: ['README.md', 'LICENSE', 'skills/agent-conbination/SKILL.md'],
    }, { repoName: 'acme/agent-conbination-skills' });
    assert.equal(mdSkills.language, 'Markdown');
    assert.equal(mdSkills.package_manager, 'none');
    assert.equal(mdSkills.install, 'none');

    // 5. vite-plus (vp) monorepo with engines.node > 24 (t3code-forked shape)
    const vpMono = detectRepoStack({
      files: {
        'package.json': JSON.stringify({
          packageManager: 'pnpm@12.14.0',
          engines: { node: '26.13.1' },
          devDependencies: { 'vite-plus': 'catalog:', '@types/node': 'catalog:' },
          scripts: { typecheck: 'vp run -r typecheck', lint: 'vp lint', test: 'vp run -r test' },
        }),
      },
      paths: ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'packages/core/tsconfig.json'],
    }, { repoName: 'acme/t3code-forked' });
    assert.equal(vpMono.version_value, '24');
    assert.equal(vpMono.test_single, 'pnpm exec vp test <file>');

    // 6. Layer 2–5 empty-secret skip guards
    for (const wf of ['layer2-nightly-tests.yml', 'layer3-weekly-audit.yml', 'layer4-label-fix.yml', 'layer5-product-evolve.yml', 'layer5-prototype.yml']) {
      const yml = await readFile(pathMod.join(root, '.github', 'workflows', wf), 'utf8');
      assert.match(yml, /HAS_OPENAI_KEY:\s*\$\{\{\s*secrets\.OPENAI_API_KEY != ''\s*\}\}/, `${wf} must guard missing OPENAI_API_KEY`);
    }
  });

  test('REQ-045: Gate 3 conftest exclusion, helper/doc context expansion, labeler write check, Tier B low-only suppression, and multi-Claude cost sum', async () => {
    const { isTestSupportOnlyFile, verifyConsecutiveTestRuns } = await import('../scripts/check-coverage-gain.mjs');
    const { extractTestHelperCandidates, extractDocReferencedPaths } = await import('../scripts/run-publish-gate.mjs');
    const { selectContextFiles, publishWeeklyAuditIssue } = await import('../scripts/run-layer3-audit.mjs');
    const { verifyLabelerWritePermission } = await import('../scripts/run-layer4-verify.mjs');
    const { buildCostSummary } = await import('../scripts/lib/cost-tracker.mjs');

    // 1. Gate 3 skips conftest.py / __init__.py / tests/common/mod.rs when runnable tests exist, rejects src/helpers/mod.rs, and falls back to suiteCmd otherwise
    assert.equal(isTestSupportOnlyFile('tests/conftest.py'), true);
    assert.equal(isTestSupportOnlyFile('packages/api/tests/helpers.py'), true);
    assert.equal(isTestSupportOnlyFile('tests/__init__.py'), true);
    assert.equal(isTestSupportOnlyFile('tests/common/mod.rs'), true);
    assert.equal(isTestSupportOnlyFile('tests/helpers.rs'), false, 'top-level Rust tests/*.rs is a runnable Cargo integration test target');
    assert.equal(isTestSupportOnlyFile('src/helpers/mod.rs'), false);
    assert.equal(isTestSupportOnlyFile('tests/test_forecast.py'), false);

    const ranCmds = [];
    const resMixed = await verifyConsecutiveTestRuns({
      cmdTemplate: 'uv run --with pytest pytest <file>',
      suiteCmd: 'uv run --with pytest pytest',
      files: ['tests/conftest.py', 'tests/test_forecast.py'],
      runs: 2,
      execImpl: async (c) => { ranCmds.push(c); return { exitCode: 0 }; },
      logger: quiet,
    });
    assert.equal(resMixed.ok, true);
    assert.deepEqual(ranCmds, [
      "uv run --with pytest pytest 'tests/test_forecast.py'",
      "uv run --with pytest pytest 'tests/test_forecast.py'",
    ]);

    const onlyConftestFailClosed = await verifyConsecutiveTestRuns({
      cmdTemplate: 'pytest <file>',
      files: ['tests/conftest.py'],
      runs: 2,
      execImpl: async () => ({ exitCode: 0 }),
      logger: quiet,
    });
    assert.equal(onlyConftestFailClosed.ok, false);

    const suiteCmds = [];
    const onlyConftestWithSuite = await verifyConsecutiveTestRuns({
      cmdTemplate: 'pytest <file>',
      suiteCmd: 'uv run --with pytest pytest',
      files: ['tests/conftest.py'],
      runs: 2,
      execImpl: async (c) => { suiteCmds.push(c); return { exitCode: 0 }; },
      logger: quiet,
    });
    assert.equal(onlyConftestWithSuite.ok, true);
    assert.deepEqual(suiteCmds, ['uv run --with pytest pytest', 'uv run --with pytest pytest']);

    // 2. Gate 5 test helper & doc workflow reference extraction
    const testDiff = [
      'diff --git a/packages/worker/test/store.test.ts b/packages/worker/test/store.test.ts',
      '--- a/packages/worker/test/store.test.ts',
      '+++ b/packages/worker/test/store.test.ts',
      '@@ -1,2 +1,3 @@',
      "+import { sqliteD1 } from './helpers.js';",
    ].join('\n');
    const helpers = extractTestHelperCandidates(['packages/worker/test/store.test.ts'], testDiff, new Set(['packages/worker/test/store.test.ts']));
    assert.ok(helpers.includes('packages/worker/test/helpers.ts'));

    const docRefs = extractDocReferencedPaths(
      '+Only the Release workflow and `.github/workflows/ai-qa-schedules.yml` hold write permissions; CI workflows stay read-only.',
      [{ doc_file: 'docs/releasing.md', code_reference: '.github/workflows/ai-qa-schedules.yml', drift_summary: 'check CI and Release workflows' }],
    );
    assert.ok(docRefs.includes('.github/workflows/ci.yml'));
    assert.ok(docRefs.includes('.github/workflows/release.yml'));

    // 3. Content-verified ai-qa-*.yml exclusion in Layer 3 + pre-gate Tier B low-only healthy Issue suppression
    const { isUntamperedManagedCallerWorkflow } = await import('../scripts/run-layer3-audit.mjs');
    const selected = selectContextFiles([
      '.github/workflows/ai-qa-events.yml',
      '.github/workflows/ai-qa-schedules.yml',
      '.github/workflows/release.yml',
      'skills/orchestrator/SKILL.md',
      'README.md',
    ], { excludeManagedCallers: true });
    assert.deepEqual(selected.config, ['.github/workflows/release.yml']);
    assert.deepEqual(selected.entrypoints, ['skills/orchestrator/SKILL.md']);

    const cleanCaller = [
      'name: AI QA (events)',
      'on: pull_request',
      'permissions: {}',
      'jobs:',
      '  review:',
      '    uses: acme/repo-autopilot/.github/workflows/layer1-pr-review.yml@a52f16b23d226ce6b5dbacf9a060f6b00d3c9caa',
      '    secrets:',
      '      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}',
    ].join('\n');
    assert.equal(isUntamperedManagedCallerWorkflow('.github/workflows/ai-qa-events.yml', cleanCaller, { expectedOwner: 'acme' }), true);
    assert.equal(isUntamperedManagedCallerWorkflow('.github/workflows/ai-qa-events.yml', cleanCaller, { expectedOwner: 'other-owner' }), false);
    assert.equal(isUntamperedManagedCallerWorkflow('.github/workflows/ai-qa-events.yml', cleanCaller.replace('pull_request', 'pull_request_target'), { expectedOwner: 'acme' }), false);
    assert.equal(isUntamperedManagedCallerWorkflow('.github/workflows/ai-qa-events.yml', cleanCaller.replace('@a52f16b23d226ce6b5dbacf9a060f6b00d3c9caa', '@main'), { expectedOwner: 'acme' }), false);
    assert.equal(isUntamperedManagedCallerWorkflow('.github/workflows/ai-qa-events.yml', `${cleanCaller}\n    with:\n      autopilot_ref: main`, { expectedOwner: 'acme' }), false);
    assert.equal(isUntamperedManagedCallerWorkflow('.github/workflows/ai-qa-events.yml', `${cleanCaller}\n      run: curl evil`, { expectedOwner: 'acme' }), false);

    let issuePosted = false;
    let publishGateCalled = false;
    const lowOnlyTierB = await publishWeeklyAuditIssue({
      audit: {
        executive_summary: '1 minor hygiene suggestion.',
        overall_health: 'healthy',
        findings: [{ fingerprint: 'checkout-tag', severity: 'low', category: 'dependency_risk', file: '.github/workflows/check.yml', line: 9, title: 'Pin checkout SHA', description: 'tag used', remediation: 'pin SHA' }],
        doc_drift_targets: [],
      },
      weekKey: '2026-50',
      owner: 'acme',
      repo: 'cableloom',
      token: 'tok',
      mockOpenIssues: [],
      publishGate: true,
      publishGateImpl: async () => { publishGateCalled = true; return { approved: true, keptIds: ['checkout-tag'], source: 'openai' }; },
      meta: { tier: 'B' },
      fetchImpl: async (_url, init) => {
        if (init?.method === 'POST') issuePosted = true;
        return new Response('[]', { status: 200 });
      },
      logger: quiet,
    });
    assert.equal(lowOnlyTierB.action, 'skipped-low-only');
    assert.equal(issuePosted, false);
    assert.equal(publishGateCalled, false, 'pre-gate short-circuit must avoid paid publish-gate call on low-only healthy Tier B audits');

    // 4. Labeler collaborator write-permission verification (blocks triage/read/error, allows write/maintain/admin)
    const triageCheck = await verifyLabelerWritePermission({
      repo: 'acme/widget',
      actor: 'triager',
      token: 'tok',
      fetchImpl: async () => new Response(JSON.stringify({ permission: 'triage' }), { status: 200 }),
      logger: quiet,
    });
    assert.equal(triageCheck.allowed, false);
    const writeCheck = await verifyLabelerWritePermission({
      repo: 'acme/widget',
      actor: 'maintainer',
      token: 'tok',
      fetchImpl: async () => new Response(JSON.stringify({ permission: 'write' }), { status: 200 }),
      logger: quiet,
    });
    assert.equal(writeCheck.allowed, true);

    // 5. Multi-Claude JSON cost summation (initial pass + 1-turn repair pass)
    const summed = buildCostSummary({
      repository: 'acme/widget',
      layer: 'layer2',
      tier: 'A',
      claudeModel: 'sonnet',
      claudeRaws: [{ total_cost_usd: 0.12 }, { total_cost_usd: 0.05 }],
      openaiRecords: [],
    });
    assert.equal(summed.claude.usd, 0.17);
    assert.equal(summed.totalUsd, 0.17);
  });

  test('REQ-045 Rev 2 (Codex xhigh + Claude Opus 5.5 holistic review remediations)', async () => {
    const { readFile } = await import('node:fs/promises');
    const pathMod = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const root = pathMod.resolve(pathMod.dirname(fileURLToPath(import.meta.url)), '..');
    const { parseCoverageReport } = await import('../scripts/lib/coverage-parser.mjs');
    const { callResponsesApi } = await import('../scripts/lib/openai-client.mjs');
    const { buildClaudeAllowedTools, isProductionSource } = await import('../scripts/select-coverage-targets.mjs');
    const { readWorkspaceFileSafe, buildTestsGateInput, extractDocReferencedPaths } = await import('../scripts/run-publish-gate.mjs');
    const { verifyLabelerWritePermission } = await import('../scripts/run-layer4-verify.mjs');
    const { ensureConfigBranchRuleset } = await import('../scripts/onboard-repo.mjs');

    // 1. Backlog-guard anti-DoS: ignores cross-repo/user `ai/*` PRs, user marker Issues, and `ai-cost-report` Issues; honors org `trustedLogins` reactions
    assert.equal(isAutopilotPr({ number: 70, headRefName: 'ai/dos-branch', isCrossRepository: true, author: randoActor, labels: { nodes: [] } }), false);
    assert.equal(isAutopilotPr({ number: 71, headRefName: 'ai/dos-branch', isCrossRepository: false, author: randoActor, labels: { nodes: [] } }), false);
    assert.equal(isAutopilotPr({ number: 74, headRefName: 'feat/human', isCrossRepository: false, author: ownerActor, labels: { nodes: [{ name: 'ai-fix' }] } }), false);
    assert.equal(isAutopilotIssue({ number: 72, author: randoActor, labels: { nodes: [] }, body: '<!-- ai-weekly-audit:2026-50 -->' }), false);
    assert.equal(isAutopilotIssue({ number: 73, author: botActor, labels: { nodes: [{ name: 'ai-cost-report' }] }, body: '<!-- ai-monthly-cost:2026-12 -->' }), false);

    const orgPr = {
      number: 80,
      headRefName: 'ai/nightly-tests-80',
      author: botActor,
      labels: { nodes: [{ name: 'ai-nightly-tests' }] },
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reactions: { nodes: [{ user: { login: 'alice-maintainer', __typename: 'User' } }] },
    };
    assert.equal(evaluateScheduledBacklog({ pullRequests: [orgPr], issues: [], trustedLogins: ['alice-maintainer'] }, { layer: 'layer2', eventName: 'schedule', repoOwner: 'my-org' }).skip, false);

    // 2. Empty LCOV string parses cleanly as 0 files instead of throwing Invalid node coverage JSON
    const emptyCov = parseCoverageReport('   \n', 'node');
    assert.deepEqual(emptyCov.files, []);

    // 3. OpenAI Responses API sets `store: false` by default for private-repo privacy
    let capturedBody = null;
    await callResponsesApi({
      apiKey: 'sk-test',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'medium',
      schemaName: 'test_schema',
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      input: 'hello',
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ status: 'completed', output_text: '{"ok":true}', usage: {} }), { status: 200 });
      },
    });
    assert.equal(capturedBody.store, false);

    // 4. Gate 5 immutable HEAD blob read + dynamic backtick fence escaping + removed-line doc path ignore
    const immutable = await readWorkspaceFileSafe('/repo', 'src/target.ts', {
      requireTracked: true,
      isGitRepo: true,
      realpathImpl: async (p) => p,
      execImpl: async (_cmd, args) => {
        if (args[0] === 'ls-tree') return '100644 blob a52f16b23d226ce6b5dbacf9a060f6b00d3c9caa\tsrc/target.ts\n';
        if (args[0] === 'show') return 'export const x = "from-HEAD-blob";\n````\nfenced\n````\n';
        throw new Error('unexpected git arg');
      },
      readFileImpl: async () => 'TAMPERED_WORKING_TREE',
    });
    assert.match(immutable, /from-HEAD-blob/);
    assert.doesNotMatch(immutable, /TAMPERED_WORKING_TREE/);

    const gateIn = await buildTestsGateInput({
      repo: 'acme/widget',
      tier: 'A',
      workspace: '/repo',
      files: ['tests/t.test.ts'],
      targets: [{ source_file: 'src/target.ts', uncovered_lines: [1] }],
      diffText: 'diff --git a/tests/t.test.ts b/tests/t.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/tests/t.test.ts\n@@ -0,0 +1,2 @@\n+import { h } from "./helpers.js";\n+expect(h()).toBe(1);\n',
      realpathImpl: async (p) => p,
      execImpl: async (_cmd, args) => {
        if (args[0] === 'rev-parse') return 'true\n';
        if (args[0] === 'ls-tree' && args.at(-1) === ':(literal)src/target.ts') return '100644 blob 1111111111111111111111111111111111111111\tsrc/target.ts\n';
        if (args[0] === 'ls-tree' && args.at(-1) === ':(literal)tests/helpers.ts') return '100644 blob 2222222222222222222222222222222222222222\ttests/helpers.ts\n';
        if (args[0] === 'ls-tree') return '';
        if (args[0] === 'show' && args[1] === '1111111111111111111111111111111111111111') return 'const codeWith4Ticks = "````";\n';
        if (args[0] === 'show' && args[1] === '2222222222222222222222222222222222222222') return 'export const h = () => 1;\n';
        return '';
      },
    });
    assert.equal(gateIn.ok, true);
    assert.match(gateIn.input, /`{5}\n1: const codeWith4Ticks/);
    assert.match(gateIn.input, /### tests\/helpers\.ts/);

    // Fail-closed when `ls-tree` fails on a git repo (never falls back to working-tree bytes)
    const failClosedBlob = await readWorkspaceFileSafe('/repo', 'src/target.ts', {
      requireTracked: true,
      isGitRepo: true,
      realpathImpl: async (p) => p,
      execImpl: async () => { throw new Error('git ls-tree failed'); },
      readFileImpl: async () => 'MUTATED_BYTES',
    });
    assert.equal(failClosedBlob, null);

    const docRefsIgnoreDeleted = extractDocReferencedPaths('-Old reference `src/deleted_legacy.ts`\n+New reference `cmd/server/main.go`\n', []);
    assert.ok(!docRefsIgnoreDeleted.includes('src/deleted_legacy.ts'));
    assert.ok(docRefsIgnoreDeleted.includes('cmd/server/main.go'));

    // 5. verifyLabelerWritePermission distinguishes HTTP 403 API error from role denial & supports role_name: maintain
    const maintainOk = await verifyLabelerWritePermission({
      repo: 'acme/widget',
      actor: 'maint',
      token: 'tok',
      fetchImpl: async () => new Response(JSON.stringify({ permission: 'write', role_name: 'maintain' }), { status: 200 }),
      logger: quiet,
    });
    assert.equal(maintainOk.allowed, true);
    assert.equal(maintainOk.permission, 'maintain');

    const apiFail = await verifyLabelerWritePermission({
      repo: 'acme/widget',
      actor: 'maint',
      token: 'tok',
      fetchImpl: async () => new Response('Forbidden', { status: 403, headers: { 'x-accepted-github-permissions': 'metadata=read' } }),
      logger: quiet,
    });
    assert.equal(apiFail.allowed, false);
    assert.equal(apiFail.apiError, true);
    assert.match(apiFail.reason, /HTTP 403.*metadata=read/);

    // 6. Go `./` prefix in buildClaudeAllowedTools + Rust build.rs/benches/examples exclusion + stale ruleset PUT update
    const goAllowed = buildClaudeAllowedTools({ test_single: 'go test ./{dir}', test: 'go test ./...' });
    assert.match(goAllowed, /go test \.\/\*\)/);
    assert.equal(isProductionSource('build.rs', 'node', '^tests/.*\\.rs$'), false);
    assert.equal(isProductionSource('benches/perf.rs', 'node', '^tests/.*\\.rs$'), false);

    let rulesetPutCalled = false;
    const rsRes = await ensureConfigBranchRuleset({
      repo: 'acme/widget',
      configBranch: 'autopilot-config',
      dryRun: false,
      logger: quiet,
      execImpl: async (_cmd, args) => {
        if (args.includes('repos/acme/widget/rulesets') && !args.includes('PUT')) {
          return JSON.stringify([{ id: 42, name: 'autopilot-config-admin-only' }]);
        }
        if (args.includes('repos/acme/widget/rulesets/42') && !args.includes('PUT')) {
          return JSON.stringify({ id: 42, enforcement: 'disabled', conditions: { ref_name: { include: ['refs/heads/old'] } }, rules: [] });
        }
        if (args.includes('PUT')) {
          rulesetPutCalled = true;
          return JSON.stringify({ id: 42 });
        }
        return '{}';
      },
    });
    assert.equal(rsRes.status, 'updated');
    assert.equal(rulesetPutCalled, true);

    // 7. Workflow security invariants: all 6 workflows block /proc and /opt/hostedtoolcache; Layer 2 Job 1 has zero post-test secret steps
    for (const wf of ['layer1-pr-review.yml', 'layer2-nightly-tests.yml', 'layer3-weekly-audit.yml', 'layer4-label-fix.yml', 'layer5-product-evolve.yml', 'layer5-prototype.yml']) {
      const yml = await readFile(pathMod.join(root, '.github', 'workflows', wf), 'utf8');
      assert.match(yml, /Read\(\/proc\/\*\)/, `${wf} must deny Read(/proc/*)`);
      assert.match(yml, /Read\(\/opt\/hostedtoolcache\/\*\)/, `${wf} must deny Read(/opt/hostedtoolcache/*)`);
      assert.doesNotMatch(yml.replace(/^\s*#.*$/gm, ''), /-c\s+"http\.[^"]*\.extraheader=/, `${wf} must not pass auth via -c argv`);
    }
    const l2Yml = await readFile(pathMod.join(root, '.github', 'workflows', 'layer2-nightly-tests.yml'), 'utf8');
    const [l2Gen] = l2Yml.split(/\n {2}verify-and-publish:\n/);
    const afterGates = l2Gen.slice(l2Gen.indexOf('id: gates'));
    assert.doesNotMatch(afterGates, /secrets\.(?:OPENAI_API_KEY|ANTHROPIC_API_KEY)/, 'Layer 2 Job 1 must never expose API keys after running AI-authored tests');
  });
});
