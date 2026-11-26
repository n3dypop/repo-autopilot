// REQ-022: regression suite for the Codex Phase 7 audit findings (pilot hardening).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCoverageReport, checkCoverageNetGain } from '../scripts/lib/coverage-parser.mjs';
import { callResponsesApi, extractOutputText, OpenAIRefusalError, OpenAIApiError } from '../scripts/lib/openai-client.mjs';
import { nonGoalPhrases, filterCompliantProposals, verifyPrototypeGates, runLayer5Product } from '../scripts/run-layer5-product.mjs';
import { isTrustedAuditIssue } from '../scripts/run-layer3-audit.mjs';
import { runPreTestGate } from '../scripts/run-layer4-verify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).replace(/\r\n?/g, '\n');
const quiet = { log() {}, warn() {}, error() {} };

// ---------------------------------------------------------------------------
// 1. ENGINE_NODE pinning (Layer 2 / 4 / 5 prototype)
// ---------------------------------------------------------------------------
describe('ENGINE_NODE is pinned before the child setup-node', () => {
  const cases = [
    ['.github/workflows/layer2-nightly-tests.yml', '\n  verify-and-publish:'],
    ['.github/workflows/layer4-label-fix.yml', '\n  verify-and-publish:'],
    ['.github/workflows/layer5-prototype.yml', '\n  verify-and-publish:'],
  ];
  for (const [file, job2] of cases) {
    test(`${path.basename(file)}: captures ENGINE_NODE and uses it after child setup`, async () => {
      const yml = await read(file);
      const capture = yml.indexOf('echo "ENGINE_NODE=$(command -v node)" >> "$GITHUB_ENV"');
      const child = yml.indexOf('- name: Set up child Node.js');
      const end = yml.indexOf(job2);
      assert.ok(capture > 0, 'ENGINE_NODE capture missing');
      assert.ok(child > capture, 'ENGINE_NODE must be captured before the child setup-node');
      assert.ok(end > child);
      const afterChild = yml.slice(child, end);
      assert.match(afterChild, /"\$\{ENGINE_NODE:-node\}"/);
      // No engine script may still be launched with a bare `node` after the child Node replaced it on PATH.
      assert.doesNotMatch(afterChild, /(^|[\s(])node (?:"\$GATE"|\/tmp\/repo-autopilot\/|-e |--input-type)/m);
      // Job 2 never runs child setup-node and is left untouched.
      assert.ok(!yml.slice(end).includes('ENGINE_NODE'));
      // Every `-e` inline evaluation flag must be separated from its script argument by whitespace.
      assert.doesNotMatch(yml, /(?:node|\$\{ENGINE_NODE:-node\}"?)\s+-e["']/);
    });
  }
});

// ---------------------------------------------------------------------------
// 2. LCOV validation
// ---------------------------------------------------------------------------
describe('parseLcov validation', () => {
  test('rejects traversal SF paths and ignores their records', () => {
    const r = parseCoverageReport('SF:../../etc/passwd\nDA:1,1\nend_of_record\nSF:src/a.js\nDA:1,1\nend_of_record\n', 'node');
    assert.deepEqual(r.files.map((f) => f.path), ['src/a.js']);
    const empty = parseCoverageReport('SF:\nDA:1,1\nend_of_record\nSF:src/a.js\nDA:1,0\nend_of_record\n', 'node');
    assert.deepEqual(empty.files.map((f) => f.path), ['src/a.js']);
  });

  test('rejects absolute paths outside a set workspaceRoot but accepts those inside', () => {
    const text = 'SF:/etc/passwd\nDA:1,1\nend_of_record\nSF:/work/repo/src/a.js\nDA:1,1\nend_of_record\n';
    const r = parseCoverageReport(text, 'node', { workspaceRoot: '/work/repo' });
    assert.deepEqual(r.files.map((f) => f.path), ['src/a.js']);
  });

  test('malformed / zero / fractional / negative / overflowing DA lines never suppress LF/LH fallback', () => {
    const huge = '9'.repeat(400);
    const text = `SF:src/a.js\nDA:1\nDA:0,1\nDA:1.5,1\nDA:-1,1\nDA:NaN,1\nDA:2,-1\nDA:3,1.5\nDA:${huge},1\nDA:4,${huge}\nLF:4\nLH:3\nend_of_record\n`;
    const [f] = parseCoverageReport(text, 'node').files;
    assert.equal(f.totalLines, 4);
    assert.equal(f.coveredLines, 3);
  });

  test('valid DA records still win over LF/LH', () => {
    const [f] = parseCoverageReport('SF:src/a.js\nDA:1,2\nDA:2,0\nLF:9\nLH:9\nend_of_record\n', 'node').files;
    assert.equal(f.totalLines, 2);
    assert.equal(f.coveredLines, 1);
  });
});

// ---------------------------------------------------------------------------
// 3. Gate 4 exact path matching
// ---------------------------------------------------------------------------
describe('Gate 4 exact path matching', () => {
  const lcov = (files) => files.map(([p, hits]) => `SF:${p}\n${hits.map((h, i) => `DA:${i + 1},${h}`).join('\n')}\nend_of_record\n`).join('');

  test('a repo-relative packages/core/src/shared.js never stands in for a missing src/shared.js', () => {
    const before = lcov([['src/a.js', [0, 0]], ['src/shared.js', [1, 1]]]);
    const after = lcov([['src/a.js', [1, 1]], ['packages/core/src/shared.js', [1, 1]]]);
    const res = checkCoverageNetGain(before, after, ['src/a.js'], { runtime: 'node' });
    assert.equal(res.ok, false);
    assert.deepEqual(res.total.regressedFiles, ['src/shared.js']);
  });

  test('a target is not credited with a differently-rooted file of the same suffix', () => {
    const before = lcov([['src/shared.js', [0, 0]]]);
    const after = lcov([['packages/core/src/shared.js', [1, 1]]]);
    const res = checkCoverageNetGain(before, after, ['src/shared.js'], { runtime: 'node' });
    assert.equal(res.ok, false);
    assert.equal(res.targets[0].missing, true);
  });

  test('un-stripped absolute paths (no workspaceRoot) still suffix-match a target', () => {
    const before = lcov([['/runner/work/repo/src/a.js', [0, 0]]]);
    const after = lcov([['/runner/work/repo/src/a.js', [1, 1]]]);
    assert.equal(checkCoverageNetGain(before, after, ['src/a.js'], { runtime: 'node' }).ok, true);
  });

  test('unrootedAbsolute is non-enumerable and does not leak into file entries', () => {
    const [f] = parseCoverageReport(lcov([['/abs/src/a.js', [1]]]), 'node').files;
    assert.equal(f.unrootedAbsolute, true);
    assert.ok(!Object.keys(f).includes('unrootedAbsolute'));
  });
});

// ---------------------------------------------------------------------------
// 4-5. Layer 5 PRODUCT.md requirement and Strict Non-Goals matching
// ---------------------------------------------------------------------------
const PRODUCT_MD = ['```autopilot', 'stage: growth', 'monetization: subscription', 'bottleneck: activation', 'north_star_metric: wap',
  'feature_flag_mechanism: env', 'feature_flag_pattern: FEATURE_AI_<SNAKE_CASE_NAME>', 'feature_flag_default: off', '```', '',
  '## 6. Strict Non-Goals (NEVER Propose or Prototype)', '- Never change pricing, billing, or payment flows.', ''].join('\n');
const CLAUDE_MD = ['# x', '```autopilot', 'test: npm test', 'security_critical_paths:', '  - "src/auth/**"', '```', ''].join('\n');
const proposal = (extra = {}) => ({
  id: 'P1', title: 'Inline quick start', problem_evidence: 'e', hypothesis: 'h', target_metric: 'activation', estimated_effort: 's',
  impact_score: 7, confidence_score: 6, implementation_sketch: 'Add a quick start card behind a flag', feature_flag_name: 'FEATURE_AI_QUICK_START',
  touches_non_goal: false, non_goal_check_note: 'ok', ...extra,
});
const AUDIT_OK = { approved: true, flag_verified: true, non_goals_respected: true, blocking_reasons: [] };
const protoOutput = (proposals = [proposal()]) => ({ mode: 'prototype', product_context_summary: 'x', target_bottleneck: 'activation', proposals, prototype_audit: AUDIT_OK });
const PROD = ['diff --git a/src/onboarding.ts b/src/onboarding.ts', '--- a/src/onboarding.ts', '+++ b/src/onboarding.ts', '@@ -1 +1,3 @@',
  "+const q = process.env.FEATURE_AI_QUICK_START === 'on';", ' export const steps = 3;', '+export const s = () => q;', ''].join('\n');
const TST = ['diff --git a/tests/onboarding.test.ts b/tests/onboarding.test.ts', 'new file mode 100644', '--- /dev/null', '+++ b/tests/onboarding.test.ts',
  '@@ -0,0 +1,2 @@', "+process.env.FEATURE_AI_QUICK_START = 'on';", "+test('flag off keeps default', () => {});", ''].join('\n');

function protoOpts(extra = {}) {
  const calls = [];
  return {
    calls,
    opts: {
      mode: 'prototype', tier: 'S', repo: 'acme/app', number: 7, workspace: '/nonexistent',
      claudeMdText: CLAUDE_MD, productMdText: PRODUCT_MD, claudeReport: '', problem: 'Add a quick start',
      testsPassed: true, porcelainText: ' M src/onboarding.ts\n?? tests/onboarding.test.ts\n', diffText: `${PROD}${TST}`, env: {},
      mockOpenaiJson: protoOutput(),
      callResponsesApiImpl: async (o) => { calls.push(o); throw new Error('must not call OpenAI'); },
      upsertIssueCommentImpl: async () => ({ action: 'created', commentId: 1 }),
      logger: quiet,
      ...extra,
    },
  };
}

describe('runLayer5Product requires a non-empty PRODUCT.md', () => {
  for (const [label, productMdText] of [['empty', ''], ['whitespace-only', '  \n\t\n'], ['missing', undefined]]) {
    test(`ideation is skipped before any OpenAI call or publish (${label})`, async () => {
      const calls = [];
      const published = [];
      const res = await runLayer5Product({
        mode: 'pm-ideation', tier: 'S', repo: 'acme/app', workspace: '/nonexistent', productMdText, env: {}, logger: quiet,
        callResponsesApiImpl: async (o) => { calls.push(o); throw new Error('must not call OpenAI'); },
        publishDiscussionImpl: async (o) => { published.push(o); return { action: 'created' }; },
      });
      assert.equal(res.skipped, true);
      assert.equal(res.approved, false);
      assert.equal(res.reason, 'PRODUCT.md is missing or empty');
      assert.deepEqual(res.kept, []);
      assert.equal(res.discussion.action, 'skipped');
      assert.equal(calls.length, 0);
      assert.equal(published.length, 0);
    });
  }

  test('prototype mode fails closed before any OpenAI call', async () => {
    const { opts, calls } = protoOpts({ productMdText: '' });
    const res = await runLayer5Product(opts);
    assert.equal(res.approved, false);
    assert.equal(res.source, 'skipped');
    assert.ok(res.reasons.some((r) => /PRODUCT\.md is missing or empty/.test(r)), res.reasons.join('; '));
    assert.equal(calls.length, 0);
  });
});

describe('Strict Non-Goals matching', () => {
  test('a standalone subject is kept: "Never add billing." blocks "Billing dashboard"', () => {
    assert.ok(nonGoalPhrases('Never add billing.').includes('billing'));
    const { kept, dropped } = filterCompliantProposals([proposal({ title: 'Billing dashboard' })], ['Never add billing.']);
    assert.equal(kept.length, 0);
    assert.equal(dropped.length, 1);
  });

  test('Unicode terms survive normalization (forbidden_terms and Non-Goal bullets)', () => {
    const p = proposal({ title: '課金ページを追加' });
    assert.equal(filterCompliantProposals([p], [], { forbiddenTerms: ['課金'] }).dropped.length, 1);
    assert.ok(nonGoalPhrases('Never add 課金.').includes('課金'));
    assert.equal(filterCompliantProposals([p], ['Never add 課金.']).dropped.length, 1);
    assert.equal(filterCompliantProposals([proposal({ title: 'テレメトリ収集' })], [], { forbiddenTerms: ['テレメトリ'] }).dropped.length, 1);
    assert.equal(filterCompliantProposals([proposal()], ['Never add 課金.'], { forbiddenTerms: ['テレメトリ'] }).kept.length, 1);
  });

  test('Headroom: verbs of a compound rule are not forbidden subjects', () => {
    const bullet = 'Never read, transmit, or store provider credentials, API keys, or tokens.';
    const phrases = nonGoalPhrases(bullet);
    assert.ok(!phrases.includes('read'));
    assert.ok(phrases.includes('provider credentials') && phrases.includes('api keys'));
    const ok = proposal({ title: 'Read existing config for onboarding hints', implementation_sketch: 'Read existing config file to preselect defaults' });
    assert.equal(filterCompliantProposals([ok], [bullet]).kept.length, 1);
    assert.equal(filterCompliantProposals([proposal({ title: 'Store provider credentials in the app' })], [bullet]).dropped.length, 1);
  });

  test('long whitespace runs in a bullet are handled in linear time', () => {
    const t = Date.now();
    nonGoalPhrases(`Never change${' '.repeat(50000)}billing,${' '.repeat(50000)}or payments`);
    assert.ok(Date.now() - t < 2000);
  });

  test('prototype with proposals: [] or multiple proposals is rejected (verifyPrototypeGates and end to end)', async () => {
    const base = { gate: { ok: true }, flagCheck: { ok: true }, changedLines: 10, testsPassed: true, audit: AUDIT_OK };
    assert.equal(verifyPrototypeGates(base).approved, true); // omitted proposalCount keeps standalone callers unchanged
    const zero = verifyPrototypeGates({ ...base, proposalCount: 0 });
    assert.equal(zero.approved, false);
    assert.ok(zero.reasons.some((r) => /exactly 1 proposal/.test(r)));
    assert.equal(verifyPrototypeGates({ ...base, proposalCount: 2 }).approved, false);
    assert.equal(verifyPrototypeGates({ ...base, proposalCount: 1 }).approved, true);

    const { opts } = protoOpts({ mockOpenaiJson: protoOutput([]) });
    const res = await runLayer5Product(opts);
    assert.equal(res.approved, false);
    assert.ok(res.reasons.some((r) => /exactly 1 proposal|prototype audit failed/.test(r)), res.reasons.join('; '));

    const multi = await runLayer5Product(protoOpts({ mockOpenaiJson: protoOutput([proposal(), proposal({ id: 'P2' })]) }).opts);
    assert.equal(multi.approved, false);
  });

  test('a normal prototype with one proposal is still approved', async () => {
    const res = await runLayer5Product(protoOpts().opts);
    assert.equal(res.approved, true, res.reasons.join('; '));
  });
});

// ---------------------------------------------------------------------------
// 6. OpenAI refusal-first and strict status guard
// ---------------------------------------------------------------------------
describe('openai-client refusal-first and status guard', () => {
  const okData = (extra = {}) => ({
    id: 'resp_1', model: 'gpt-6.2-sol', output_text: '{}',
    usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, total_tokens: 15 }, ...extra,
  });
  const call = (data) => callResponsesApi({
    apiKey: 'k', model: 'gpt-6.2-sol', reasoningEffort: 'high', instructions: 'i', input: 'x', schemaName: 's',
    schema: { type: 'object', additionalProperties: false, required: [], properties: {} },
    sleepImpl: async () => {},
    fetchImpl: async () => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const refusal = [{ type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }];

  test('extractOutputText throws on a nested refusal even when output_text is present', () => {
    assert.throws(() => extractOutputText({ output_text: '{}', output: refusal }), OpenAIRefusalError);
  });

  test('refusal with status "completed" and output_text "{}" throws OpenAIRefusalError with usage', async () => {
    await assert.rejects(call(okData({ status: 'completed', output: refusal })), (err) => {
      assert.ok(err instanceof OpenAIRefusalError);
      assert.equal(err.usage.input_tokens, 10);
      assert.equal(err.usage.output_tokens, 5);
      return true;
    });
  });

  for (const status of [null, 'incomplete', 'failed', 0]) {
    test(`status ${JSON.stringify(status)} is rejected with usage attached`, async () => {
      await assert.rejects(call(okData({ status })), (err) => {
        assert.ok(err instanceof OpenAIApiError);
        assert.match(err.message, /status is/);
        assert.equal(err.usage.input_tokens, 10);
        return true;
      });
    });
  }

  test('"completed" and an omitted status (minimal mocks) are accepted', async () => {
    assert.deepEqual((await call(okData({ status: 'completed' }))).parsed, {});
    assert.deepEqual((await call(okData())).parsed, {});
  });
});

// ---------------------------------------------------------------------------
// 7. Layer 3 bot type + Layer 4 standalone contract discovery
// ---------------------------------------------------------------------------
describe('Layer 3 / Layer 4 standalone guards', () => {
  test('isTrustedAuditIssue requires user.type === "Bot" for the bot exception', () => {
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]', type: 'User' } }), false);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]', type: 'Bot' } }), true);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]' } }), false);
  });

  test('runPreTestGate discovers .github/autopilot/CLAUDE.md when claudeMdPath is omitted', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'phase7-'));
    try {
      await mkdir(path.join(dir, '.github', 'autopilot'), { recursive: true });
      await writeFile(path.join(dir, '.github', 'autopilot', 'CLAUDE.md'), '```autopilot\nsecurity_critical_paths:\n  - "src/secret/**"\n```\n');
      const blocked = await runPreTestGate({ workspace: dir, porcelainText: ' M src/secret/key.js\n', logger: quiet });
      assert.equal(blocked.ok, false);
      const fine = await runPreTestGate({ workspace: dir, porcelainText: ' M src/math.js\n', logger: quiet });
      assert.equal(fine.ok, true);
      // Root CLAUDE.md remains the fallback.
      const rootDir = await mkdtemp(path.join(os.tmpdir(), 'phase7-root-'));
      try {
        await writeFile(path.join(rootDir, 'CLAUDE.md'), '```autopilot\nsecurity_critical_paths:\n  - "src/secret/**"\n```\n');
        assert.equal((await runPreTestGate({ workspace: rootDir, porcelainText: ' M src/secret/key.js\n', logger: quiet })).ok, false);
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
