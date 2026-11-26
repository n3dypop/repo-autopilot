import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStrictJsonSchema, validateWorkflowYaml, parseYamlTree } from '../scripts/validate-repo.mjs';
import { hasMarker } from '../scripts/lib/github-comment.mjs';
import {
  parseProductMdContract,
  featureFlagPatternToRegExp,
  filterCompliantProposals,
  nonGoalPhrases,
  publishGitHubDiscussion,
  pickDiscussionCategory,
  verifyFeatureFlagInDiff,
  verifyPrototypeGates,
  countChangedLines,
  normalizeLayer5Output,
  runLayer5Product,
  runPrepare,
  REPOSITORY_CATEGORIES_QUERY,
  CREATE_DISCUSSION_MUTATION,
  MARKER,
} from '../scripts/run-layer5-product.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run-layer5-product.mjs');
const WORKFLOW = '.github/workflows/layer5-product-evolve.yml';
const PROTO_WORKFLOW = '.github/workflows/layer5-prototype.yml';
const read = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).replace(/\r\n?/g, '\n');
const readJson = async (rel) => JSON.parse(await read(rel));
const keyed = (node) => new Map((node?.children ?? []).filter((c) => !c.item && c.key !== null).map((c) => [c.key, c]));
const dig = (node, ...keys) => keys.reduce((n, k) => keyed(n).get(k), node);
const quiet = { log() {}, warn() {}, error() {} };

const CLAUDE_MD = ['# x', '', '```autopilot', 'test: npm test', 'security_critical_paths:', '  - "src/auth/**"', '  - "src/billing/**"', '```', ''].join('\n');
const PRODUCT_MD = [
  '```autopilot',
  'stage: growth',
  'monetization: subscription',
  'bottleneck: activation',
  'north_star_metric: weekly active projects',
  'feature_flag_mechanism: env',
  'feature_flag_pattern: FEATURE_AI_<SNAKE_CASE_NAME>',
  'feature_flag_default: off',
  '```',
  '',
  '## 6. Strict Non-Goals (NEVER Propose or Prototype)',
  '- Never change pricing, billing, or payment flows.',
  '- No native mobile app',
  '- TODO: e.g. "no enterprise sso"',
  '',
  '---',
  '- not a non-goal',
].join('\n');

const proposal = (extra = {}) => ({
  id: 'P1', title: 'Inline quick start', problem_evidence: 'src/onboarding.ts empty state', hypothesis: 'If ..., activation rises',
  target_metric: 'activation rate', estimated_effort: 's', impact_score: 7, confidence_score: 6,
  implementation_sketch: 'Add a quick start card behind a flag', feature_flag_name: 'FEATURE_AI_QUICK_START',
  touches_non_goal: false, non_goal_check_note: 'Checked all non-goals.', ...extra,
});
const ideationOutput = (mode, proposals) => ({ mode, product_context_summary: 'B2B SaaS', target_bottleneck: 'activation', proposals, prototype_audit: null });
const AUDIT_OK = { approved: true, flag_verified: true, non_goals_respected: true, blocking_reasons: [] };
const prototypeOutput = (audit = AUDIT_OK, extra = {}) => ({ mode: 'prototype', product_context_summary: 'x', target_bottleneck: 'activation', proposals: [proposal(extra)], prototype_audit: audit });

const PORCELAIN_OK = ' M src/onboarding.ts\n?? tests/onboarding.test.ts\n';
const PROD_SECTION = [
  'diff --git a/src/onboarding.ts b/src/onboarding.ts',
  '--- a/src/onboarding.ts',
  '+++ b/src/onboarding.ts',
  '@@ -1 +1,3 @@',
  "+const quickStart = process.env.FEATURE_AI_QUICK_START === 'on';",
  ' export const steps = 3;',
  '+export const showQuickStart = () => quickStart;',
  '',
].join('\n');
const testSection = (flagLine) => [
  'diff --git a/tests/onboarding.test.ts b/tests/onboarding.test.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/tests/onboarding.test.ts',
  '@@ -0,0 +1,2 @@',
  `+${flagLine}`,
  "+test('flag off keeps default', () => {});",
  '',
].join('\n');
const DIFF_OK = `${PROD_SECTION}${testSection("process.env.FEATURE_AI_QUICK_START = 'on';")}`;

function protoOpts(extra = {}) {
  const posted = [];
  const calls = [];
  return {
    posted,
    calls,
    opts: {
      mode: 'prototype', tier: 'S', repo: 'acme/app', number: 7, workspace: '/nonexistent',
      claudeMdText: CLAUDE_MD, productMdText: PRODUCT_MD, claudeReport: '', problem: 'Add a quick start',
      testsPassed: true, porcelainText: PORCELAIN_OK, diffText: DIFF_OK, env: {},
      mockOpenaiJson: prototypeOutput(),
      callResponsesApiImpl: async (o) => { calls.push(o); throw new Error('must not call OpenAI'); },
      upsertIssueCommentImpl: async (o) => { posted.push(o); return { action: 'created', commentId: 1 }; },
      logger: quiet,
      ...extra,
    },
  };
}

/** Mock fetch for GitHub GraphQL: answers the categories query, then the createDiscussion mutation. */
function graphqlFetch({ categories = [{ id: 'C1', name: 'General', slug: 'general' }, { id: 'C2', name: 'Ideas', slug: 'ideas' }], mutationResponse, status = 200 } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    let payload;
    if (body.query.includes('createDiscussion')) payload = mutationResponse ?? { data: { createDiscussion: { discussion: { id: 'D1', number: 12, url: 'https://github.com/acme/app/discussions/12' } } } };
    else payload = { data: { repository: { id: 'R1', discussionCategories: { nodes: categories } } } };
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
  };
  return { impl, calls };
}

describe('Layer 5 schema & workflow', () => {
  test('schema is strict and prototype_audit is a strict nullable object', async () => {
    const schema = await readJson('schemas/layer5-product-proposals.schema.json');
    assert.deepEqual(validateStrictJsonSchema(schema, 'layer5'), []);
    assert.deepEqual(schema.properties.mode.enum, ['ux-friction', 'pm-ideation', 'prototype']);
    const item = schema.properties.proposals.items;
    assert.deepEqual(item.properties.estimated_effort.enum, ['xs', 's', 'm', 'l']);
    assert.equal(item.properties.touches_non_goal.type, 'boolean');
    const audit = schema.properties.prototype_audit;
    assert.deepEqual(audit.type, ['object', 'null']);
    assert.equal(audit.additionalProperties, false);
    assert.deepEqual([...audit.required].sort(), ['approved', 'blocking_reasons', 'flag_verified', 'non_goals_respected']);
    assert.ok(!JSON.stringify(schema).match(/temperature|top_p/));
  });

  test('workflows pass validateWorkflowYaml', async () => {
    assert.deepEqual(validateWorkflowYaml(await read(WORKFLOW), 'layer5-product-evolve.yml'), []);
    assert.deepEqual(validateWorkflowYaml(await read(PROTO_WORKFLOW), 'layer5-prototype.yml'), []);
  });

  test('workflows: split by permission envelope, top-level permissions {}, concurrency and guards', async () => {
    const ideationPart = await read(WORKFLOW);
    const protoPart = await read(PROTO_WORKFLOW);
    const perms = (job) => Object.fromEntries([...keyed(dig(job, 'permissions')).entries()].map(([k, v]) => [k, v.value]));
    const ideationJobs = keyed(dig(parseYamlTree(ideationPart), 'jobs'));
    const protoJobs = keyed(dig(parseYamlTree(protoPart), 'jobs'));
    assert.deepEqual([...ideationJobs.keys()], ['product-ideation']);
    assert.deepEqual([...protoJobs.keys()], ['build-prototype', 'verify-and-publish']);
    const ideation = ideationJobs.get('product-ideation');
    const build = protoJobs.get('build-prototype');
    const proto = protoJobs.get('verify-and-publish');
    for (const yml of [ideationPart, protoPart]) {
      assert.match(yml, /^permissions: \{\}$/m);
      assert.match(yml, /cancel-in-progress: true/);
      assert.doesNotMatch(yml, /pull_request_target/);
    }
    assert.match(ideationPart, /group: layer5-\$\{\{ inputs\.mode \}\}-\$\{\{ github\.repository \}\}/);
    assert.match(protoPart, /group: layer5-prototype-\$\{\{ github\.repository \}\}/);
    assert.deepEqual(perms(ideation), { contents: 'read', discussions: 'write' });
    // REQ-017: Job 1 (Claude + child code) holds ZERO write scopes; Job 2 (publish) never runs child code.
    assert.deepEqual(perms(build), { contents: 'read', issues: 'read', 'pull-requests': 'read' });
    assert.deepEqual(perms(proto), { contents: 'write', issues: 'write', 'pull-requests': 'write' });
    assert.equal(dig(proto, 'needs').value, 'build-prototype');
    assert.equal(dig(ideation, 'timeout-minutes').value, '25');
    assert.equal(dig(build, 'timeout-minutes').value, '25');
    assert.equal(dig(proto, 'timeout-minutes').value, '15');
    const [buildPart, publishPart] = protoPart.replace(/\r\n?/g, '\n').split(/\n {2}verify-and-publish:\n/);
    assert.ok(publishPart, 'verify-and-publish job block not found');
    for (const part of [buildPart, publishPart]) assert.match(part, /\(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository\)/);
    assert.match(buildPart, /claude -p/);
    assert.match(buildPart, /GIT_INDEX_FILE=\/tmp\/ai-work\/tmp\.index git diff --cached --binary [^\n]*HEAD > \/tmp\/ai-work\/bundle\/candidate\.patch/);
    assert.match(buildPart, /uses: actions\/upload-artifact@v4[\s\S]*name: layer5-prototype-bundle-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}[\s\S]*retention-days: 1/);
    assert.doesNotMatch(publishPart, /claude -p|-c\s+"\$\{?[A-Z_]*_CMD|CHILD_ENV|npm (ci|install)/, 'Job 2 must never run Claude or child commands');
    assert.match(publishPart, /uses: actions\/download-artifact@v4/);
    assert.match(publishPart, /git apply --whitespace=nowarn \/tmp\/ai-work\/bundle\/candidate\.patch/);
    assert.match(publishPart, /run-layer5-product\.mjs --phase run \\\n\s+--mode prototype/);
    assert.match(publishPart, /- name: Record AI cost\n\s+if: always\(\)/);
    assert.match(protoPart, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/);
    assert.match(protoPart, /CLAUDE_CODE_VERSION: '2\.1\.330'/);
    assert.match(ideationPart, /inputs\.mode != 'prototype'/);
    assert.match(protoPart, /github\.event\.label\.name == 'ai-prototype'/);
    assert.match(protoPart, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
    // Touched-file SHA-256 snapshot at the gate, re-verified in the verify step; marker-upserted fallback.
    assert.match(protoPart, /--phase gate[\s\S]*--manifest \/tmp\/ai-work\/touched-manifest\.json/);
    assert.match(protoPart, /--manifest-in \/tmp\/ai-work\/bundle\/touched-manifest\.json/);
    assert.match(protoPart, /--phase report-failure/);
    assert.doesNotMatch(protoPart, /gh issue comment/);
    // Read-only ideation: no Edit/Write tools and no extra directories for Claude.
    assert.match(ideationPart, /--tools "Read,Grep,Glob,Bash"/);
    assert.match(ideationPart, /--allowedTools "Read,Grep,Glob,Bash\(git diff \*\),Bash\(git log \*\)"/);
    for (const deny of ['Bash(git diff *--output*)', 'Bash(git diff *-o *)', 'Bash(git diff *--ext-diff*)', 'Bash(git diff *--textconv*)', 'Bash(git log *--output*)']) {
      assert.ok(ideationPart.includes(deny), `ideation --disallowedTools missing ${deny}`);
    }
    assert.match(ideationPart, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/);
    for (const part of [ideationPart, protoPart]) assert.doesNotMatch(part, /--add-dir/);
    for (const part of [ideationPart, protoPart]) {
      for (const flag of ['--permission-mode dontAsk', '--setting-sources user', '--no-session-persistence', '--output-format json', '--max-turns', '--max-budget-usd', 'Read(/tmp/*),Edit(/tmp/*),Write(/tmp/*)']) assert.ok(part.includes(flag), flag);
      assert.match(part, /job\.workflow_sha/);
      assert.match(part, /cost-tracker\.mjs/);
    }
    assert.match(protoPart, /--draft --label ai-prototype/);
    assert.match(protoPart, /git restore --staged --worktree \. && git clean -fd/);
    assert.match(protoPart, /--phase gate/);
    assert.match(protoPart, /baseline-PRODUCT\.md/);
  });

  for (const [caller, jobIds, expectedPerms, workflow, optionalInputs] of [
    ['templates/child-workflows/ai-qa-schedules.yml', ['ux-friction', 'pm-ideation'], { contents: 'read', discussions: 'write' }, WORKFLOW, ['discussion_category', 'autopilot_ref']],
    ['templates/child-workflows/ai-qa-events.yml', ['product-prototype'], { contents: 'write', issues: 'write', 'pull-requests': 'write' }, PROTO_WORKFLOW, ['typecheck_cmd', 'test_cmd', 'autopilot_ref']],
  ]) {
    test(`compatible with ${path.basename(caller)} (${jobIds.join(', ')})`, async () => {
      const wf = parseYamlTree(await read(workflow));
      const inputs = keyed(dig(wf, 'on', 'workflow_call', 'inputs'));
      const secrets = [...keyed(dig(wf, 'on', 'workflow_call', 'secrets')).keys()].sort();
      assert.deepEqual(secrets, ['ANTHROPIC_API_KEY', 'AUTOPILOT_PAT', 'COST_WEBHOOK_TOKEN', 'COST_WEBHOOK_URL', 'OPENAI_API_KEY']);
      for (const name of optionalInputs) assert.equal(dig(inputs.get(name), 'required')?.value, 'false', name);
      const tree = parseYamlTree(await read(caller));
      for (const id of jobIds) {
        const job = dig(tree, 'jobs', id);
        assert.equal(dig(job, 'uses').value.match(/\/\.github\/workflows\/([^@]+)@/)?.[1], path.basename(workflow));
        const withKeys = [...keyed(dig(job, 'with')).keys()];
        for (const k of withKeys) assert.ok(inputs.has(k), `caller passes unknown input ${k}`);
        for (const [k, node] of inputs) if (dig(node, 'required')?.value === 'true') assert.ok(withKeys.includes(k), `caller misses required input ${k}`);
        if (workflow === WORKFLOW) {
          const mode = String(dig(job, 'with', 'mode').value).replace(/^'|'$/g, '');
          assert.ok(['ux-friction', 'pm-ideation'].includes(mode));
        }
        const callerPerms = Object.fromEntries([...keyed(dig(job, 'permissions')).entries()].map(([k, v]) => [k, v.value]));
        assert.deepEqual(callerPerms, expectedPerms);
      }
    });
  }
});

describe('PRODUCT.md contract', () => {
  test('parseProductMdContract reads templates/PRODUCT.md', async () => {
    const c = parseProductMdContract(await read('templates/PRODUCT.md'));
    assert.equal(c.stage, 'pre-pmf');
    assert.equal(c.monetization, 'freemium');
    assert.equal(c.bottleneck, 'activation');
    assert.equal(c.north_star_metric, 'TODO');
    assert.equal(c.feature_flag_mechanism, 'env');
    assert.equal(c.feature_flag_pattern, 'FEATURE_AI_<SNAKE_CASE_NAME>');
    assert.equal(c.feature_flag_default, 'off');
    // The template's TODO placeholder bullet is excluded from the parsed policy.
    assert.equal(c.nonGoals.length, 5);
    assert.ok(c.nonGoals.every((g) => !/\bTODO\b/i.test(g)));
    assert.match(c.nonGoals[0], /^Never add features that require collecting additional personal data/);
    assert.match(c.nonGoals[1], /pricing, billing, or payment flows/);
  });

  test('non-goals stop at the horizontal rule; flag pattern -> regex', () => {
    const c = parseProductMdContract(PRODUCT_MD);
    assert.equal(c.nonGoals.length, 2); // TODO placeholder bullet excluded
    assert.ok(!c.nonGoals.includes('not a non-goal'));
    assert.equal(String(featureFlagPatternToRegExp('FEATURE_AI_<SNAKE_CASE_NAME>')), '/^FEATURE_AI_[A-Z0-9_]+$/');
    assert.equal(String(featureFlagPatternToRegExp('^ff_[a-z]+$')), '/^ff_[a-z]+$/');
    assert.ok(featureFlagPatternToRegExp('FEATURE_AI_<SNAKE_CASE_NAME>').test('FEATURE_AI_QUICK_START'));
    assert.ok(!featureFlagPatternToRegExp('FEATURE_AI_<SNAKE_CASE_NAME>').test('FEATURE_QUICK_START'));
  });

  test('Strict Non-Goals filtering drops touches_non_goal and direct phrase matches; ignores placeholders', () => {
    const nonGoals = parseProductMdContract(PRODUCT_MD).nonGoals;
    assert.deepEqual(nonGoalPhrases('TODO: e.g. "no enterprise sso"'), []);
    const warnings = [];
    const { kept, dropped } = filterCompliantProposals([
      proposal({ id: 'ok' }),
      proposal({ id: 'flagged', touches_non_goal: true }),
      proposal({ id: 'phrase', title: 'Ship a Native Mobile App for onboarding' }),
      proposal({ id: 'sketch', implementation_sketch: 'We change pricing, billing, or payment flows to annual-first' }),
      proposal({ id: 'placeholder', title: 'Add enterprise SSO' }),
      proposal({ id: 'missing', touches_non_goal: undefined }),
    ], nonGoals, { logger: { warn: (m) => warnings.push(m) } });
    assert.deepEqual(kept.map((p) => p.id), ['ok', 'placeholder']);
    assert.deepEqual(dropped.map((d) => d.proposal.id), ['flagged', 'phrase', 'sketch', 'missing']);
    assert.match(dropped[0].reason, /touches_non_goal is true/);
    assert.match(dropped[1].reason, /No native mobile app/);
    assert.equal(warnings.length, 4);
  });

  test('normalizeLayer5Output is fail-closed', () => {
    const out = normalizeLayer5Output({ mode: 'prototype', proposals: [{ estimated_effort: 'huge', impact_score: 99 }], prototype_audit: { approved: 'yes' } }, 'prototype');
    assert.equal(out.proposals[0].estimated_effort, 'l');
    assert.equal(out.proposals[0].impact_score, 10);
    assert.equal(out.proposals[0].touches_non_goal, true);
    assert.equal(out.prototype_audit.approved, false);
    assert.throws(() => normalizeLayer5Output({ mode: 'pm-ideation', proposals: [] }, 'ux-friction'), /does not match/);
  });
});

describe('GitHub Discussions (GraphQL)', () => {
  test('queries categories, then runs createDiscussion with the preferred category', async () => {
    const { impl, calls } = graphqlFetch();
    const res = await publishGitHubDiscussion({ owner: 'acme', repo: 'app', categoryName: 'IDEAS', title: 'T', body: 'B', token: 'tok', fetchImpl: impl, graphqlUrl: 'https://gql.test/graphql' });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://gql.test/graphql');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
    assert.equal(calls[0].body.query, REPOSITORY_CATEGORIES_QUERY);
    assert.match(calls[0].body.query, /discussionCategories\(first: 25\) \{ nodes \{ id name slug \} \}/);
    assert.deepEqual(calls[0].body.variables, { owner: 'acme', name: 'app' });
    assert.equal(calls[1].body.query, CREATE_DISCUSSION_MUTATION);
    assert.deepEqual(calls[1].body.variables, { repositoryId: 'R1', categoryId: 'C2', title: 'T', body: 'B' });
    assert.equal(res.action, 'created');
    assert.equal(res.discussion.url, 'https://github.com/acme/app/discussions/12');
    assert.equal(res.category.name, 'Ideas');
  });

  test('category matching: slug, defaults, fallback to first', () => {
    const cats = [{ id: 'A', name: 'Q&A', slug: 'q-a' }, { id: 'P', name: 'Polls', slug: 'polls' }];
    assert.equal(pickDiscussionCategory(cats, 'q-a').id, 'A');
    assert.equal(pickDiscussionCategory(cats, 'nope').id, 'P');
    assert.equal(pickDiscussionCategory([{ id: 'X', name: 'Show and tell', slug: 'show-and-tell' }], null).id, 'X');
    assert.equal(pickDiscussionCategory([], 'Ideas'), null);
  });

  test('GraphQL errors[] with HTTP 200 is a failure', async () => {
    const { impl } = graphqlFetch({ mutationResponse: { data: null, errors: [{ message: 'Resource not accessible by integration' }] } });
    await assert.rejects(publishGitHubDiscussion({ owner: 'acme', repo: 'app', title: 'T', body: 'B', token: 'tok', fetchImpl: impl }), /GraphQL errors: Resource not accessible/);
  });

  test('HTTP error status is a failure; dry-run never calls fetch', async () => {
    const { impl, calls } = graphqlFetch({ status: 502 });
    await assert.rejects(publishGitHubDiscussion({ owner: 'acme', repo: 'app', title: 'T', body: 'B', token: 'tok', fetchImpl: impl }), /HTTP 502/);
    const before = calls.length;
    const res = await publishGitHubDiscussion({ owner: 'acme', repo: 'app', title: 'T', body: 'B', token: 'tok', fetchImpl: impl, dryRun: true });
    assert.equal(res.action, 'dry-run');
    assert.equal(calls.length, before);
  });
});

describe('runLayer5Product ideation modes', () => {
  test('Tier S pm-ideation resolves gpt-6.2-astra (xhigh); ux-friction uses gpt-6.2-sol (high)', async () => {
    const pm = await runLayer5Product({ mode: 'pm-ideation', tier: 'S', productMdText: PRODUCT_MD, claudeReport: 'report', dryRun: true, env: {}, logger: quiet });
    assert.equal(pm.model, 'gpt-6.2-astra');
    assert.equal(pm.reasoningEffort, 'xhigh');
    assert.equal(pm.source, 'synthetic');
    assert.equal(pm.discussion.action, 'dry-run');
    const ux = await runLayer5Product({ mode: 'ux-friction', tier: 'S', productMdText: PRODUCT_MD, claudeReport: 'report', dryRun: true, env: {}, logger: quiet });
    assert.equal(ux.model, 'gpt-6.2-sol');
    assert.equal(ux.reasoningEffort, 'high');
  });

  test('passes the tier model/effort to the Responses API and publishes only compliant proposals', async () => {
    const apiCalls = [];
    const { impl, calls } = graphqlFetch();
    const res = await runLayer5Product({
      mode: 'pm-ideation', tier: 'S', repo: 'acme/app', productMdText: PRODUCT_MD, claudeReport: 'report', env: { OPENAI_API_KEY: 'k', GH_TOKEN: 'tok' },
      callResponsesApiImpl: async (o) => { apiCalls.push(o); return { parsed: ideationOutput('pm-ideation', [proposal(), proposal({ id: 'P2', title: 'Bad', touches_non_goal: true })]), usage: { input_tokens: 10, cached_tokens: 0, output_tokens: 5 }, model: o.model }; },
      fetchImpl: impl, logger: quiet,
    });
    assert.equal(apiCalls[0].model, 'gpt-6.2-astra');
    assert.equal(apiCalls[0].reasoningEffort, 'xhigh');
    assert.equal(apiCalls[0].schemaName, 'layer5_product_proposals');
    assert.ok(!('temperature' in apiCalls[0]) && !('top_p' in apiCalls[0]));
    assert.match(apiCalls[0].input, /Never change pricing, billing, or payment flows/);
    assert.deepEqual(res.kept.map((p) => p.id), ['P1']);
    assert.equal(res.dropped.length, 1);
    assert.equal(res.discussion.action, 'created');
    assert.equal(calls.length, 2);
    assert.match(calls[1].body.variables.body, /Inline quick start/);
    assert.match(calls[1].body.variables.title, /PM ideation/);
    assert.equal(res.usageRecord.input_tokens, 10);
  });

  test('Tier B (layer5 disabled) is skipped without any call', async () => {
    const res = await runLayer5Product({ mode: 'ux-friction', tier: 'B', productMdText: PRODUCT_MD, env: {}, callResponsesApiImpl: async () => { throw new Error('no'); }, logger: quiet });
    assert.equal(res.skipped, true);
  });
});

describe('prototype gates', () => {
  test('approves when paths, size, flag (prod + tests), tests and audit all pass', async () => {
    const { opts, posted, calls } = protoOpts();
    const res = await runLayer5Product(opts);
    assert.equal(res.approved, true, res.reasons.join('; '));
    assert.deepEqual(res.flagCheck.commonFlags, ['FEATURE_AI_QUICK_START']);
    assert.equal(res.source, 'mock');
    assert.equal(posted.length, 0);
    assert.equal(calls.length, 0);
  });

  test('rejects when the flag is missing from the tests (no OpenAI call) and posts the rationale', async () => {
    const { opts, posted } = protoOpts({ diffText: `${PROD_SECTION}${testSection('// no flag here')}`, mockOpenaiJson: undefined });
    const res = await runLayer5Product(opts);
    assert.equal(res.approved, false);
    assert.equal(res.source, 'skipped');
    assert.ok(res.reasons.some((r) => /added in test code/.test(r)));
    assert.equal(posted.length, 1);
    assert.ok(hasMarker(posted[0].body, MARKER));
    assert.match(posted[0].body, /AI prototype rejected/);
  });

  test('rejects when the flag is missing from production code', () => {
    const check = verifyFeatureFlagInDiff(testSection("process.env.FEATURE_AI_QUICK_START = 'on';"));
    assert.equal(check.ok, false);
    assert.match(check.reason, /production code/);
    const mismatch = verifyFeatureFlagInDiff(`${PROD_SECTION}${testSection("process.env.FEATURE_AI_OTHER = 'on';")}`);
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.reason, /not exercised by the tests/);
  });

  test('rejects security_critical_paths, traversal and oversized diffs', async () => {
    const sec = await runLayer5Product(protoOpts({ porcelainText: ' M src/auth/session.ts\n?? tests/onboarding.test.ts\n' }).opts);
    assert.equal(sec.approved, false);
    assert.ok(sec.reasons.some((r) => /security_critical_paths/.test(r)));
    const trav = await runLayer5Product(protoOpts({ porcelainText: '?? ../evil.ts\n' }).opts);
    assert.equal(trav.approved, false);
    const big = await runLayer5Product(protoOpts({ maxChangedLines: 3 }).opts);
    assert.equal(big.approved, false);
    assert.ok(big.reasons.some((r) => /hard cap 3/.test(r)));
    assert.equal(countChangedLines(DIFF_OK), 4);
  });

  test('rejects when the OpenAI audit does not approve, tests failed, or the proposal touches a non-goal', async () => {
    const denied = await runLayer5Product(protoOpts({ mockOpenaiJson: prototypeOutput({ approved: false, flag_verified: true, non_goals_respected: true, blocking_reasons: ['flag ON path untested'] }) }).opts);
    assert.equal(denied.approved, false);
    assert.ok(denied.reasons.includes('Audit: flag ON path untested'));
    const noFlag = await runLayer5Product(protoOpts({ mockOpenaiJson: prototypeOutput({ ...AUDIT_OK, flag_verified: false }) }).opts);
    assert.equal(noFlag.approved, false);
    const failed = await runLayer5Product(protoOpts({ testsPassed: false }).opts);
    assert.equal(failed.approved, false);
    const nonGoal = await runLayer5Product(protoOpts({ mockOpenaiJson: prototypeOutput(AUDIT_OK, { touches_non_goal: true }) }).opts);
    assert.equal(nonGoal.approved, false);
    assert.ok(nonGoal.reasons.some((r) => /Strict Non-Goal/.test(r)));
    const nullAudit = await runLayer5Product(protoOpts({ mockOpenaiJson: prototypeOutput(null) }).opts);
    assert.equal(nullAudit.approved, false);
  });

  test('verifyPrototypeGates rejects excluded (unreviewed) files and warns above the 300-line target', () => {
    const base = { gate: { ok: true }, flagCheck: { ok: true }, changedLines: 350, testsPassed: true, audit: AUDIT_OK };
    const ok = verifyPrototypeGates(base);
    assert.equal(ok.approved, true);
    assert.match(ok.warnings[0], /target < 300/);
    const excluded = verifyPrototypeGates({ ...base, excludedFiles: ['dist/bundle.js'] });
    assert.equal(excluded.approved, false);
    assert.match(excluded.reasons[0], /dist\/bundle\.js/);
    assert.equal(verifyPrototypeGates({ ...base, changedLines: 501 }).approved, false);
  });

  test('prepare: prototype never grants git and needs PRODUCT.md; ideation is read-only', async () => {
    const files = new Map([['/b/CLAUDE.md', CLAUDE_MD], ['/b/PRODUCT.md', PRODUCT_MD]]);
    const readFileImpl = async (p) => { if (files.has(p)) return files.get(p); if (p.endsWith('.md') && p.includes('prompts')) return readFile(p, 'utf8'); throw Object.assign(new Error('nf'), { code: 'ENOENT' }); };
    const writes = new Map();
    const common = { tier: 'S', claudeMdSource: '/b/CLAUDE.md', productMdSource: '/b/PRODUCT.md', readFileImpl, writeFileImpl: async (p, t) => writes.set(p, t), mkdirImpl: async () => {} };
    const proto = await runPrepare({ ...common, mode: 'prototype', promptOut: '/o/p.md', event: { issue: { number: 7, title: 'Quick start', body: 'please' } } });
    assert.equal(proto.run, true);
    assert.doesNotMatch(proto.outputs.claude_allowed_tools, /git/);
    assert.match(proto.outputs.claude_allowed_tools, /Bash\(node \/tmp\/repo-autopilot\/scripts\/run-child-cmd\.mjs npm test\)/);
    assert.match(writes.get('/o/p.md'), /Builder \(Part A\)/);
    const idea = await runPrepare({ ...common, mode: 'ux-friction' });
    assert.equal(idea.outputs.claude_allowed_tools, 'Read,Grep,Glob,Bash(git diff *),Bash(git log *)');
    const missing = await runPrepare({ ...common, mode: 'prototype', productMdSource: '/b/none.md' });
    assert.equal(missing.run, false);
  });
});

describe('REQ-020: non-goal phrases, forbidden_terms, contracts, author gate', () => {
  const HEADROOM_NON_GOALS = [
    'Never read, transmit, or store provider credentials, API keys, OAuth tokens, emails, account IDs, organization IDs, raw CLI output, or local file paths.',
    'Never exceed Cloudflare Workers + D1 Free Plan daily read/write limits.',
    'Never change pricing/billing.',
  ];

  test('nonGoalPhrases keeps REQ-013 behavior', () => {
    const phrases = nonGoalPhrases('Never change pricing, billing, or payment flows.');
    for (const p of ['change pricing billing or payment flows', 'pricing', 'billing', 'payment flows']) assert.ok(phrases.includes(p), p);
    assert.deepEqual(nonGoalPhrases('TODO: e.g. "no enterprise sso"'), []);
  });

  test('compound verb prefixes are stripped and generic words never become standalone bans', () => {
    const creds = nonGoalPhrases(HEADROOM_NON_GOALS[0]);
    for (const p of ['provider credentials', 'api keys', 'oauth tokens', 'emails', 'account ids', 'organization ids', 'raw cli output', 'local file paths']) assert.ok(creds.includes(p), p);
    for (const bad of ['read', 'transmit', 'store', 'or store provider credentials', 'paths', 'output']) assert.ok(!creds.includes(bad), `unexpected phrase ${bad}`);
    const limits = nonGoalPhrases(HEADROOM_NON_GOALS[1]);
    assert.ok(limits.includes('cloudflare workers d1 free plan daily read write limits'));
    for (const bad of ['write limits', 'read', 'write', 'limits']) assert.ok(!limits.includes(bad), `unexpected phrase ${bad}`);
  });

  test('Headroom probe: harmless read proposal passes; token storage and pricing/billing are dropped', () => {
    const mk = (title) => ({ title, implementation_sketch: 'x', touches_non_goal: false });
    const ok = mk('Read existing config validity booleans');
    const { kept, dropped } = filterCompliantProposals([ok, mk('Store OAuth tokens'), mk('Add pricing/billing page')], HEADROOM_NON_GOALS);
    assert.deepEqual(kept, [ok]);
    assert.equal(dropped.length, 2);
  });

  test('forbidden_terms: parsed from PRODUCT.md and enforced on title + sketch', () => {
    const md = `${PRODUCT_MD}\n\`\`\`autopilot\nforbidden_terms:\n  - "telemetry upload"\n  - "TODO"\n\`\`\`\n`;
    const contract = parseProductMdContract(md);
    assert.deepEqual(contract.forbiddenTerms, ['telemetry upload']);
    assert.deepEqual(parseProductMdContract(PRODUCT_MD).forbiddenTerms, []);
    const ok = { title: 'Faster start', implementation_sketch: 'cache', touches_non_goal: false };
    const bad = { title: 'Faster start', implementation_sketch: 'Add Telemetry Upload on boot', touches_non_goal: false };
    const logs = [];
    const { kept, dropped } = filterCompliantProposals([ok, bad], [], { forbiddenTerms: contract.forbiddenTerms, logger: { warn: (m) => logs.push(m) } });
    assert.deepEqual(kept, [ok]);
    assert.match(dropped[0].reason, /forbidden_terms "telemetry upload"/);
    assert.equal(logs.length, 1);
  });

  test('runLayer5Product ideation applies forbidden_terms; --dry-run never calls OpenAI with a key', async () => {
    const md = `${PRODUCT_MD}\n\`\`\`autopilot\nforbidden_terms:\n  - "dry run example"\n\`\`\`\n`;
    const res = await runLayer5Product({
      mode: 'pm-ideation', tier: 'S', productMdText: md, claudeReport: 'r', dryRun: true, env: { OPENAI_API_KEY: 'k' }, logger: quiet,
      callResponsesApiImpl: async () => { throw new Error('live call in dry-run'); },
    });
    assert.equal(res.source, 'synthetic');
    assert.equal(res.kept.length, 0);
    assert.equal(res.dropped.length, 1);
    assert.match(res.dropped[0].reason, /forbidden_terms/);
  });

  const norm = (p) => String(p).replace(/\\/g, '/');
  const mkRead = (map) => async (p) => {
    const k = norm(p);
    if (map.has(k)) return map.get(k);
    if (k.includes('/prompts/')) return readFile(p, 'utf8');
    throw Object.assign(new Error('nf'), { code: 'ENOENT' });
  };
  const prep = (map, extra = {}) => {
    const writes = new Map();
    return runPrepare({
      tier: 'S', runtime: 'node', workspace: '/w', overrides: { test_cmd: 'npm test' }, promptOut: '/o/p.md',
      readFileImpl: mkRead(map), writeFileImpl: async (p, t) => { writes.set(p, t); }, mkdirImpl: async () => {},
      logger: { log() {}, error() {}, warn() {} }, ...extra,
    }).then((r) => ({ r, writes }));
  };

  test('runPrepare resolves .github/autopilot/{CLAUDE,PRODUCT}.md before root files', async () => {
    const AP_PRODUCT = PRODUCT_MD.replace('bottleneck: activation', 'bottleneck: AUTOPILOT-BOTTLENECK');
    const ROOT_PRODUCT = PRODUCT_MD.replace('bottleneck: activation', 'bottleneck: ROOT-BOTTLENECK');
    const AP_CLAUDE = CLAUDE_MD.replace('npm test', 'npm run ap-test');
    const { r } = await prep(new Map([
      ['/w/.github/autopilot/PRODUCT.md', AP_PRODUCT], ['/w/PRODUCT.md', ROOT_PRODUCT],
      ['/w/.github/autopilot/CLAUDE.md', AP_CLAUDE], ['/w/CLAUDE.md', CLAUDE_MD],
    ]), { mode: 'ux-friction', overrides: {} });
    assert.equal(r.contract.bottleneck, 'AUTOPILOT-BOTTLENECK');
    assert.equal(r.outputs.test_cmd, 'npm run ap-test');
    const rootOnly = await prep(new Map([['/w/PRODUCT.md', ROOT_PRODUCT], ['/w/CLAUDE.md', CLAUDE_MD]]), { mode: 'ux-friction', overrides: {} });
    assert.equal(rootOnly.r.contract.bottleneck, 'ROOT-BOTTLENECK');
    assert.equal(rootOnly.r.outputs.test_cmd, 'npm test');
    const protoAp = await prep(new Map([['/w/.github/autopilot/PRODUCT.md', AP_PRODUCT], ['/w/.github/autopilot/CLAUDE.md', AP_CLAUDE]]), { mode: 'prototype', overrides: {}, event: { issue: { number: 1, title: 't', body: 'b' } } });
    assert.equal(protoAp.r.outputs.test_cmd, 'npm run ap-test');
  });

  test('runPrepare skips every mode without PRODUCT.md (no prompt, no spend)', async () => {
    for (const mode of ['ux-friction', 'pm-ideation']) {
      const { r, writes } = await prep(new Map([['/w/CLAUDE.md', CLAUDE_MD]]), { mode });
      assert.equal(r.run, false, mode);
      assert.equal(r.outputs.run, false, mode);
      assert.ok(!writes.has('/o/p.md'));
    }
    const { r } = await prep(new Map([['/w/PRODUCT.md', PRODUCT_MD], ['/w/CLAUDE.md', CLAUDE_MD]]), { mode: 'pm-ideation' });
    assert.equal(r.run, true);
  });

  test('runPrepare skips ai-prototype for untrusted Issue authors only', async () => {
    const files = new Map([['/w/PRODUCT.md', PRODUCT_MD], ['/w/CLAUDE.md', CLAUDE_MD]]);
    const ev = (assoc) => ({ issue: { number: 3, title: 't', body: 'b', author_association: assoc } });
    const warnings = [];
    const logger = { log() {}, error() {}, warn: (m) => warnings.push(m) };
    const bad = await prep(files, { mode: 'prototype', event: ev('NONE'), logger });
    assert.equal(bad.r.run, false);
    assert.ok(!bad.writes.has('/o/p.md'));
    assert.ok(warnings.some((m) => /::warning::/.test(m)));
    assert.equal((await prep(files, { mode: 'prototype', event: ev('OWNER') })).r.run, true);
    assert.equal((await prep(files, { mode: 'prototype', event: { issue: { number: 3, title: 't', body: 'b' } } })).r.run, true);
    // Author association never gates scheduled ideation.
    assert.equal((await prep(files, { mode: 'ux-friction', event: ev('NONE') })).r.run, true);
  });
});

describe('CLI --dry-run', () => {
  test('ux-friction and prototype run offline without API keys', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'layer5-'));
    try {
      const productMd = path.join(dir, 'PRODUCT.md');
      const claudeMd = path.join(dir, 'CLAUDE.md');
      await writeFile(productMd, PRODUCT_MD);
      await writeFile(claudeMd, CLAUDE_MD);
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '' };
      const common = ['--tier', 'S', '--dry-run', '--product-md', productMd, '--claude-md', claudeMd, '--claude-json', path.join(dir, 'none.json'), '--openai-usage-out', path.join(dir, 'usage.json'), '--repo', 'acme/app'];
      const out1 = path.join(dir, 'ux.json');
      const r1 = await execFileP(process.execPath, [SCRIPT, '--mode', 'ux-friction', ...common, '--out', out1, '--discussion-out', path.join(dir, 'd.md')], { env });
      assert.match(r1.stdout, /discussion=dry-run/);
      const res1 = JSON.parse(await readFile(out1, 'utf8'));
      assert.equal(res1.source, 'synthetic');
      assert.ok(hasMarker(await readFile(path.join(dir, 'd.md'), 'utf8'), '<!-- ai-product-evolve -->'));

      const porcelain = path.join(dir, 'porcelain.txt');
      const diff = path.join(dir, 'diff.txt');
      await writeFile(porcelain, PORCELAIN_OK);
      await writeFile(diff, DIFF_OK);
      const out2 = path.join(dir, 'proto.json');
      const r2 = await execFileP(process.execPath, [SCRIPT, '--mode', 'prototype', ...common, '--number', '7', '--tests-passed', 'true', '--porcelain-file', porcelain, '--diff-file', diff,
        '--problem', path.join(dir, 'problem.md'), '--out', out2, '--comment-out', path.join(dir, 'c.md'), '--files-out', path.join(dir, 'f.txt'), '--pr-body-out', path.join(dir, 'pr.md')], { env });
      assert.match(r2.stdout, /approved=false source=synthetic/);
      const res2 = JSON.parse(await readFile(out2, 'utf8'));
      assert.equal(res2.approved, false); // synthetic audit is fail-closed
      assert.equal(res2.comment.action, 'dry-run');
      assert.ok(res2.flagCheck.ok);

      await assert.rejects(execFileP(process.execPath, [SCRIPT, '--mode', 'bogus', ...common], { env }), /--mode must be/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('REQ-013 fixes', async () => {
  const mod = await import('../scripts/run-layer5-product.mjs');

  test('compound non-goals split into word-bounded sub-items; full phrase kept', () => {
    const phrases = mod.nonGoalPhrases('Never change pricing, billing, or payment flows.');
    for (const p of ['change pricing billing or payment flows', 'pricing', 'billing', 'payment flows']) assert.ok(phrases.includes(p), p);
    const ok = { title: 'Rebuild onboarding checklist', implementation_sketch: 'Guide new users', touches_non_goal: false };
    const bad = { title: 'Payment flows revamp', implementation_sketch: 'x', touches_non_goal: false };
    const { kept, dropped } = mod.filterCompliantProposals([ok, bad], ['Never change pricing, billing, or payment flows.']);
    assert.deepEqual(kept, [ok]);
    assert.equal(dropped.length, 1);
    // Word-bounded: "billings" / "repricing" do not match "billing" / "pricing".
    assert.equal(mod.filterCompliantProposals([{ title: 'repricing billings', implementation_sketch: '', touches_non_goal: false }], ['No pricing or billing']).dropped.length, 0);
  });

  test('Discussion body never republishes dropped proposal titles', () => {
    const body = mod.formatDiscussionBody({ mode: 'pm-ideation', output: {}, kept: [], dropped: [{ proposal: { title: 'Secret billing idea' }, reason: 'r' }] });
    assert.doesNotMatch(body, /Secret billing idea/);
    assert.match(body, /1 proposal\(s\) were filtered/);
  });

  test('isDefaultOffContract accepts off / false / omitted only', () => {
    assert.ok(mod.isDefaultOffContract({}));
    assert.ok(mod.isDefaultOffContract({ feature_flag_default: 'FALSE' }));
    assert.ok(!mod.isDefaultOffContract({ feature_flag_default: 'on' }));
    assert.equal(mod.parseProductMdContract('```autopilot\nfeature_flag_default: Off\n```').feature_flag_default, 'off');
  });

  test('prototype run rejects a touched file rewritten after the gate snapshot (SHA-256)', async () => {
    const st = { isFile: () => true, isSymbolicLink: () => false };
    const content = new Map([['src/onboarding.ts', 'v1'], ['tests/onboarding.test.ts', 't1']]);
    const deps = { lstatImpl: async () => st, readImpl: async (abs) => content.get(path.relative('/nonexistent', abs).split(path.sep).join('/')) };
    const { buildChangeManifest } = await import('../scripts/run-layer4-verify.mjs');
    const manifest = await buildChangeManifest({ porcelainText: PORCELAIN_OK, cwd: '/nonexistent', ...deps });
    const good = await mod.runLayer5Product(protoOpts({ manifest, ...deps }).opts);
    assert.equal(good.approved, true, good.reasons?.join('; '));
    assert.equal(good.manifestCheck.ok, true);
    content.set('src/onboarding.ts', 'rewritten by tests');
    const { opts, calls } = protoOpts({ manifest, ...deps });
    const bad = await mod.runLayer5Product(opts);
    assert.equal(bad.approved, false);
    assert.match(bad.reasons.join('\n'), /Touched-file integrity: .*SHA-256 mismatch/);
    assert.equal(calls.length, 0);
    const missing = await mod.runLayer5Product(protoOpts({ manifest: null, ...deps }).opts);
    assert.equal(missing.approved, false);
  });

  test('prototype run fails closed for a default-on contract', async () => {
    const res = await mod.runLayer5Product(protoOpts({ productMdText: `${PRODUCT_MD}\n\`\`\`autopilot\nfeature_flag_default: on\n\`\`\`\n` }).opts);
    assert.equal(res.approved, false);
    assert.match(res.reasons.join('\n'), /feature_flag_default/);
  });

  test('report-failure upserts the ai-prototype marker comment (no duplicates on retry)', async () => {
    const posted = [];
    const res = await mod.runReportFailure({ repo: 'acme/app', number: 7, reason: 'verify crashed', env: { GH_TOKEN: 't' }, upsertIssueCommentImpl: async (o) => { posted.push(o); return { action: 'updated' }; } });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].marker, mod.MARKER);
    assert.equal(posted[0].issueNumber, 7);
    assert.match(res.body, /verify crashed/);
    assert.equal((await mod.runReportFailure({ repo: 'acme/app', number: null })).comment.action, 'skipped');
  });
});
