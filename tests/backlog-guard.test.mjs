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
});
