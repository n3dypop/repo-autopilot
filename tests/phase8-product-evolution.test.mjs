// REQ-025: Phase 8 tripartite final-audit regression suite (Codex xhigh + Claude Opus + Gemini findings).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDiscussionLedger,
  parseDiscussionLedger,
  collectProductMemory,
  filterCompliantProposals,
  buildPrototypeIssueUrl,
  extractPrototypeRef,
  proposalSlug,
  formatDiscussionBody,
  formatDiscussionTitle,
  formatPrototypePrBody,
  verifyFlaglessTestEvidence,
  verifyPrototypeGates,
  normalizeProposal,
  parseProductMdContract,
  main as layer5Main,
  DISCUSSION_MARKER,
} from '../scripts/run-layer5-product.mjs';
import { computeCreditBalanceAndMenu } from '../scripts/run-monthly-cost-report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quiet = { log() {}, warn() {}, error() {} };
const NOW = new Date('2026-11-27T00:00:00Z');
const gql = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data }) });

const baseProposal = (extra = {}) => ({
  id: 'P1',
  title: 'Add an offline doctor for first-sync failures',
  problem_evidence: 'agent/src/cli.rs lists subcommands without doctor.',
  hypothesis: 'If doctor diagnoses first-sync state, onboarding time drops; drop if < 30s saved.',
  target_metric: 'time_to_first_live_widget',
  estimated_effort: 's',
  impact_score: 8,
  confidence_score: 7,
  implementation_sketch: 'Add read-only doctor subcommand with fixture tests.',
  leverage_type: 'self_diagnosis',
  ops_footprint: 'none',
  maintenance_burden: 'neutral',
  first_step: 'In agent/src/cli.rs, inspect status() and add a table-driven doctor fixture test.',
  feature_flag_name: null,
  touches_non_goal: false,
  non_goal_check_note: 'Reads allowlisted local state only; zero credentials or network calls.',
  ...extra,
});

describe('REQ-025: provenance, ghost authors, org owner_login, and split memory queries', () => {
  test('ghost (null) and third-party bot Discussion authors are rejected; github-actions[bot] is trusted', async () => {
    const body = (title) => `${DISCUSSION_MARKER}\n${buildDiscussionLedger({ mode: 'pm-ideation', kept: [baseProposal({ title })], runDate: '2026-11-20' })}`;
    const fetchImpl = async (_u, init) => {
      const { query } = JSON.parse(init.body);
      if (query.includes('discussions(')) {
        return gql({
          repository: {
            discussions: {
              nodes: [
                { number: 1, title: 'Ghost post', createdAt: '2026-11-26T00:00:00Z', body: body('Poisoned ghost idea'), author: null, reactions: { nodes: [] } },
                { number: 2, title: 'Other bot', createdAt: '2026-11-26T00:00:00Z', body: body('Other bot idea'), author: { login: 'dependabot[bot]', __typename: 'Bot' }, reactions: { nodes: [] } },
                { number: 3, title: 'Trusted actions', createdAt: '2026-11-25T00:00:00Z', body: body('Legit actions idea'), author: { login: 'github-actions[bot]', __typename: 'Bot' }, reactions: { nodes: [{ content: 'THUMBS_UP', user: { login: 'solo-human' } }] } },
              ],
            },
          },
        });
      }
      return gql({ repository: { issues: { nodes: [] }, pullRequests: { nodes: [] } } });
    };
    const mem = await collectProductMemory({
      repo: 'my-org/headroom', workspace: ROOT, owner: 'solo-human', token: 'tok', now: NOW, fetchImpl, execImpl: async () => '', logger: quiet,
    });
    assert.deepEqual(mem.discussions.map((d) => d.number), [3]);
    assert.ok(mem.endorsedSlugs.some((e) => e.slug === proposalSlug('Legit actions idea')));
    // 👍 endorsed ideas must NOT be suppressed by recentSlugs for 60 days.
    assert.ok(!mem.recentSlugs.some((e) => e.slug === proposalSlug('Legit actions idea')));
    assert.equal(filterCompliantProposals([baseProposal({ title: 'Legit actions idea' })], [], { memory: mem }).kept.length, 1);
  });

  test('PRODUCT.md owner_login contract key is parsed; split Issues vs PRs query survives partial failure', async () => {
    const c = parseProductMdContract('```autopilot\nowner_login: solo-human\n```');
    assert.equal(c.ownerLogin, 'solo-human');
    assert.equal(parseProductMdContract('```autopilot\nowner_login: TODO\n```').ownerLogin, null);

    const fetchImpl = async (_u, init) => {
      const { query } = JSON.parse(init.body);
      if (query.includes('discussions(')) return gql({ repository: { discussions: { nodes: [] } } });
      if (query.includes('issues(')) return { ok: false, status: 403, text: async () => 'Issues forbidden' };
      return gql({
        repository: {
          pullRequests: {
            nodes: [{ number: 55, title: '[Prototype] Shipped widget hint', state: 'MERGED', merged: true, body: '', authorAssociation: 'OWNER', author: { login: 'solo-human', __typename: 'User' } }],
          },
        },
      });
    };
    const mem = await collectProductMemory({ repo: 'my-org/app', workspace: ROOT, token: 'tok', now: NOW, fetchImpl, execImpl: async () => '', logger: quiet });
    assert.equal(mem.issuesAndPrs.length, 1);
    assert.equal(mem.issuesAndPrs[0].status, 'shipped');
    assert.ok(mem.blockedSlugs.some((b) => b.slug === 'shipped-widget-hint'));
  });

  test('parseDiscussionLedger resists early --> frame injection and recomputes forged slugs from title', () => {
    const forged = `${DISCUSSION_MARKER}\n<!-- ai-product-ledger {"v":1,"date":"2026-11-20","mode":"pm-ideation","proposals":[{"id":"P1","slug":"forged-unrelated-slug","title":"Real title here"}]} -->`;
    const parsed = parseDiscussionLedger(forged);
    assert.equal(parsed.proposals[0].slug, 'real-title-here');
    const brokenFrame = `${DISCUSSION_MARKER}\n<!-- ai-product-ledger {"bad": 1} --> sneaky {"v":1,"proposals":[]} -->\n### 1. Fallback heading`;
    const fb = parseDiscussionLedger(brokenFrame);
    assert.equal(fb.v, 0);
    assert.equal(fb.proposals[0].slug, 'fallback-heading');
  });
});

describe('REQ-025: one-tap /issues/new slug parity, Unicode slugs, ellipsis, and bracket-safe labels', () => {
  test('45+ char and Unicode slugs match identically between ledger and ai-prototype-ref', () => {
    for (const title of [
      'Add an offline doctor for first-sync failures',
      '死蔵データのScriptableウィジェット表示と自己診断',
    ]) {
      const p = baseProposal({ title, hypothesis: 'H'.repeat(400) });
      const ledger = parseDiscussionLedger(`${DISCUSSION_MARKER}\n${buildDiscussionLedger({ mode: 'pm-ideation', kept: [p], runDate: '2026-11-26' })}`);
      const url = buildPrototypeIssueUrl({ repo: 'owner/headroom', proposal: p, mode: 'pm-ideation', runDate: '2026-11-26' });
      assert.ok(url && !url.includes('(') && !url.includes(')'), 'parentheses must be percent-encoded');
      const body = new URL(url).searchParams.get('body');
      const ref = extractPrototypeRef(body);
      assert.equal(ref.slug, ledger.proposals[0].slug, `slug mismatch for "${title}"`);
      assert.match(body, /…/, 'truncated hypothesis ends with an ellipsis');
      assert.match(body, /\*\*First 30-min step:\*\*/, 'first_step is preserved in the Issue body');
    }
  });

  test('malformed bracketed proposal id cannot break Markdown link syntax', () => {
    const body = formatDiscussionBody({
      mode: 'pm-ideation',
      output: {},
      kept: [baseProposal({ id: 'P1](https://evil.example/x)[' })],
      repo: 'acme/app',
      runDate: '2026-11-26',
    });
    assert.doesNotMatch(body, /evil\.example/);
    assert.match(body, /\[🚀 Open Prototype Issue \(P1\)\]\(https:\/\/github\.com\/acme\/app\/issues\/new\?/);
  });
});

describe('REQ-025: strict flagless evidence, PR body copy, fail-closed normalization, and --focus=-flag', () => {
  test('verifyFlaglessTestEvidence rejects README.js and comment-only test edits, accepts real assertions', () => {
    const readmeJs = [
      'diff --git a/README.js b/README.js',
      '--- a/README.js',
      '+++ b/README.js',
      '@@ -1 +1,2 @@',
      '+module.exports = 1;',
      '',
    ].join('\n');
    assert.equal(verifyFlaglessTestEvidence(readmeJs).ok, false);

    const commentOnlyTest = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1,2 @@',
      '+export const v = 2;',
      'diff --git a/tests/app.test.ts b/tests/app.test.ts',
      '--- a/tests/app.test.ts',
      '+++ b/tests/app.test.ts',
      '@@ -1 +1,2 @@',
      '+// TODO write a test later',
      '',
    ].join('\n');
    assert.equal(verifyFlaglessTestEvidence(commentOnlyTest).ok, false);

    const realTest = commentOnlyTest.replace('+// TODO write a test later', '+assert.equal(v, 2);');
    const ok = verifyFlaglessTestEvidence(realTest);
    assert.equal(ok.ok, true);
    assert.equal(ok.docsOnly, false);
  });

  test('flagless PR body contains zero "flag on vs. off" or "With the flag off" copy', () => {
    const body = formatPrototypePrBody({
      proposal: baseProposal(),
      contract: { feature_flag_mechanism: 'none', bottleneck: 'onboarding', north_star_metric: 'ttfv' },
      number: 12,
      changedLines: 28,
    });
    assert.match(body, /Flagless prototype/);
    assert.match(body, /before vs\. after enabling this change/);
    assert.doesNotMatch(body, /flag on vs\. off|With the flag off/i);
  });

  test('invalid ops_footprint fails closed to new_service; behavior_change_tested: false rejects flagged audits too', () => {
    assert.equal(normalizeProposal({ id: 'P1', title: 'x', ops_footprint: 'serverless_magic' }).ops_footprint, 'new_service');
    assert.equal(normalizeProposal({ id: 'P1', title: 'x' }).ops_footprint, 'none');
    const gate = verifyPrototypeGates({
      flagless: false,
      gate: { ok: true },
      flagCheck: { ok: true },
      changedLines: 12,
      testsPassed: true,
      proposalCount: 1,
      audit: { approved: true, flag_verified: true, behavior_change_tested: false, non_goals_respected: true, blocking_reasons: [] },
    });
    assert.equal(gate.approved, false);
    assert.ok(gate.reasons.some((r) => /automated tests covering the prototype behavior/.test(r)));
  });

  test('--focus="--doctor flag UX" (leading hyphen) parses cleanly via equals syntax', async () => {
    const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'layer5-product-evolve.yml'), 'utf8');
    assert.equal((wf.match(/--focus="\$LAYER5_FOCUS"/g) ?? []).length, 2);
    const res = await layer5Main([
      '--phase', 'prepare',
      '--mode', 'ux-friction',
      '--tier', 'B',
      '--runtime', 'node',
      '--focus=--doctor flag UX',
      '--workspace', ROOT,
    ], {}, quiet);
    assert.equal(res.focus, '--doctor flag UX');
  });

  test('surplus menu requires both Anthropic and OpenAI headroom for layer5-ai-prototype', () => {
    const openaiExhausted = computeCreditBalanceAndMenu({
      month: '2026-11',
      records: [{ month: '2026-11', repository: 'a/b', layer: 'layer5', provider: 'openai', usd: 49.5 }],
      now: new Date('2026-11-22T00:00:00Z'),
    });
    assert.deepEqual(openaiExhausted.menu.map((m) => m.id), ['layer2-max-targets']);
  });

  test('formatDiscussionTitle prioritizes focus and clips long bottlenecks cleanly on word boundaries', () => {
    const withFocus = formatDiscussionTitle({
      mode: 'pm-ideation',
      focus: 'Surface already-stored D1 fields in Scriptable widget & offline doctor CLI',
      output: { target_bottleneck: 'Onboarding — time_to_first_live_widget_under_10_minutes. The finish line is a fresh provider quota.' },
      runDate: '2026-11-28',
    });
    assert.equal(withFocus, '[AI PM ideation] 2026-11-28 — Surface already-stored D1 fields in Scriptable widget & offline doctor CLI');

    const longNoFocus = formatDiscussionTitle({
      mode: 'pm-ideation',
      focus: '   ',
      output: { target_bottleneck: 'Onboarding — time_to_first_live_widget_under_10_minutes: the finish line is a fresh provider quota visible on the iPhone widget' },
      runDate: '2026-11-28',
    });
    assert.equal(longNoFocus, '[AI PM ideation] 2026-11-28 — Onboarding — time_to_first_live_widget_under_10_minutes: the finish line is a…');

    const emojiBoundary = formatDiscussionTitle({
      mode: 'pm-ideation',
      focus: `${'a'.repeat(78)}🚀🎉extra`,
      runDate: '2026-11-28',
    });
    assert.ok(!emojiBoundary.includes('\uFFFD') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiBoundary));
  });
});
