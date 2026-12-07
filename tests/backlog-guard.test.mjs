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
    assert.equal(rustBinOnly.test_file_regex, '^tests/[A-Za-z0-9_-]+\\.rs$');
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
});
