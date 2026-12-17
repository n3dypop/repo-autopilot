import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStrictJsonSchema, validateWorkflowYaml, parseYamlTree } from '../scripts/validate-repo.mjs';
import {
  runLayer1Audit,
  formatLayer1Comment,
  parseClaudeExploration,
  extractClaudeErrorSubtype,
  normalizeAudit,
  MARKER,
  SCHEMA_NAME,
} from '../scripts/run-layer1-audit.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run-layer1-audit.mjs');
const read = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).replace(/\r\n?/g, '\n');
const readJson = async (rel) => JSON.parse(await read(rel));

const keyed = (node) => new Map((node?.children ?? []).filter((c) => !c.item && c.key !== null).map((c) => [c.key, c]));
const dig = (node, ...keys) => keys.reduce((n, k) => keyed(n).get(k), node);

const SAMPLE_DIFF = [
  'diff --git a/src/auth/session.js b/src/auth/session.js',
  'index 1111111..2222222 100644',
  '--- a/src/auth/session.js',
  '+++ b/src/auth/session.js',
  '@@ -1,3 +1,4 @@',
  ' export function getSession(req) {',
  '+  if (!req.cookies) return null;',
  '   return lookup(req.cookies.sid);',
  ' }',
  '',
].join('\n');

const LOCKFILE_SECTION = [
  'diff --git a/package-lock.json b/package-lock.json',
  'index 3333333..4444444 100644',
  '--- a/package-lock.json',
  '+++ b/package-lock.json',
  '@@ -1,1 +1,1 @@',
  '-  "version": "1.0.0"',
  '+  "version": "1.0.1"',
  '',
].join('\n');

const CLAUDE_REVIEW = {
  summary: 'Adds a null guard to getSession.',
  touched_modules: ['src/auth'],
  call_chain_notes: ['getSession is called by requireUser middleware'],
  security_surface_touched: true,
  candidate_risks: [{ file: 'src/auth/session.js', line: 2, severity: 'medium', category: 'authz', description: 'Null session may bypass checks' }],
  missing_test_scenarios: ['Request without cookies returns 401'],
};
const CLAUDE_RAW = { type: 'result', subtype: 'success', total_cost_usd: 0.12, structured_output: CLAUDE_REVIEW };

const finding = (severity, id = 'F1') => ({
  id, severity, category: 'authz', file: 'src/auth/session.js', line: 2,
  title: `${severity} issue`, detail: 'Detail text.', suggested_fix: 'Return 401.',
});
const audit = (findings, overall = 'medium') => ({
  summary: 'Audit summary.', overall_risk: overall, verdict: findings.length ? 'request_changes' : 'approve', findings, verified_safe_areas: ['cookie parsing'],
});

const silent = { log() {}, warn() {}, error() {} };

/** Mock fetch routing OpenAI Responses API and GitHub comment endpoints. */
function makeFetch({ auditResult, existingComments = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (u === 'https://api.openai.com/v1/responses') {
      return json({
        id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(auditResult) }] }],
        usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 300, total_tokens: 1500 },
      });
    }
    if (/\/issues\/\d+\/comments\?/.test(u) && (init.method ?? 'GET') === 'GET') return json(existingComments);
    if (/\/issues\/\d+\/comments$/.test(u) && init.method === 'POST') return json({ id: 101, html_url: 'https://github.example/c/101' }, 201);
    if (/\/issues\/comments\/\d+$/.test(u) && init.method === 'PATCH') return json({ id: Number(u.split('/').pop()), html_url: 'https://github.example/c/x' });
    return json({ message: 'not found' }, 404);
  };
  return { fetchImpl, calls };
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

describe('layer1 schemas', () => {
  for (const name of ['layer1-claude-review.schema.json', 'layer1-openai-audit.schema.json']) {
    test(`${name} satisfies strict Structured Outputs rules`, async () => {
      const schema = await readJson(`schemas/${name}`);
      assert.deepEqual(validateStrictJsonSchema(schema, name), []);
    });
  }

  test('claude review schema exposes the contracted keys', async () => {
    const s = await readJson('schemas/layer1-claude-review.schema.json');
    assert.deepEqual(Object.keys(s.properties).sort(), ['call_chain_notes', 'candidate_risks', 'missing_test_scenarios', 'security_surface_touched', 'summary', 'touched_modules']);
    assert.equal(s.properties.security_surface_touched.type, 'boolean');
    assert.deepEqual(Object.keys(s.properties.candidate_risks.items.properties).sort(), ['category', 'description', 'file', 'line', 'severity']);
    assert.deepEqual(s.properties.candidate_risks.items.properties.line.type, ['integer', 'null']);
  });

  test('openai audit schema exposes the contracted keys and enums', async () => {
    const s = await readJson('schemas/layer1-openai-audit.schema.json');
    assert.deepEqual(Object.keys(s.properties).sort(), ['findings', 'overall_risk', 'summary', 'verdict', 'verified_safe_areas']);
    assert.deepEqual(s.properties.overall_risk.enum, ['low', 'medium', 'high', 'critical']);
    assert.deepEqual(s.properties.verdict.enum, ['approve', 'comment', 'request_changes']);
    const item = s.properties.findings.items;
    assert.deepEqual(Object.keys(item.properties).sort(), ['category', 'detail', 'file', 'id', 'line', 'severity', 'suggested_fix', 'title']);
    assert.deepEqual(item.properties.severity.enum, ['low', 'medium', 'high', 'critical']);
  });
});

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

describe('layer1-pr-review.yml', () => {
  test('passes validateWorkflowYaml', async () => {
    const yml = await read('.github/workflows/layer1-pr-review.yml');
    assert.deepEqual(validateWorkflowYaml(yml, 'layer1-pr-review.yml'), []);
  });

  test('removing the fork guard is detected (sanity check of the guard)', async () => {
    const yml = await read('.github/workflows/layer1-pr-review.yml');
    const broken = yml.replace('github.event.pull_request.head.repo.full_name == github.repository && ', '');
    assert.notEqual(broken, yml);
    assert.ok(validateWorkflowYaml(broken, 'layer1-pr-review.yml').some((e) => /fork guard/.test(e)));
  });

  test('declares every input / secret used by the ai-qa-events.yml caller', async () => {
    const callee = parseYamlTree(await read('.github/workflows/layer1-pr-review.yml'));
    const caller = parseYamlTree(await read('templates/child-workflows/ai-qa-events.yml'));
    const callerJob = dig(caller, 'jobs', 'pr-review');
    assert.match(keyed(callerJob).get('uses').value, /\/\.github\/workflows\/layer1-pr-review\.yml@/);
    const passed = [...keyed(dig(callerJob, 'with')).keys()];
    const inputs = keyed(dig(callee, 'on', 'workflow_call', 'inputs'));
    for (const k of passed) assert.ok(inputs.has(k), `callee missing input "${k}"`);
    for (const [k, node] of inputs) {
      const required = keyed(node).get('required')?.value === 'true';
      if (required) assert.ok(passed.includes(k), `required input "${k}" not passed by caller`);
    }
    for (const k of ['repo_tier', 'runtime', 'fail_on_critical', 'autopilot_ref']) assert.ok(inputs.has(k), `missing input ${k}`);
    assert.equal(keyed(inputs.get('fail_on_critical')).get('type').value, 'boolean');
    const secrets = keyed(dig(callee, 'on', 'workflow_call', 'secrets'));
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'COST_WEBHOOK_URL', 'AUTOPILOT_PAT']) assert.ok(secrets.has(k), `missing secret ${k}`);
    // A called workflow cannot request more permissions than the caller job grants.
    const callerPerms = keyed(dig(callerJob, 'permissions'));
    for (const [scope, node] of keyed(dig(callee, 'permissions'))) {
      assert.ok(callerPerms.has(scope), `callee requests "${scope}" which the caller does not grant`);
      if (node.value === 'write') assert.equal(callerPerms.get(scope).value, 'write', `caller must grant ${scope}: write`);
    }
  });

  test('job settings, isolation and headless Claude safety flags', async () => {
    const yml = await read('.github/workflows/layer1-pr-review.yml');
    const tree = parseYamlTree(yml);
    const job = dig(tree, 'jobs', 'pr-review');
    assert.equal(keyed(job).get('runs-on').value, 'ubuntu-latest');
    assert.equal(keyed(job).get('timeout-minutes').value, '25');
    assert.match(keyed(job).get('if').value, /!github\.event\.pull_request\.draft/);
    assert.equal(keyed(dig(tree, 'concurrency')).get('cancel-in-progress').value, 'true');
    assert.match(yml, /fetch-depth: 0/);
    // Engine pinned to this reusable workflow's own repo + exact commit; raw SHAs need init + fetch.
    assert.match(yml, /ENGINE_REPO: \$\{\{ job\.workflow_repository \|\| format\('\{0\}\/repo-autopilot', github\.repository_owner\) \}\}/);
    assert.match(yml, /ENGINE_REF: \$\{\{ inputs\.autopilot_ref \|\| job\.workflow_sha \|\| 'main' \}\}/);
    assert.match(yml, /git init -q \/tmp\/repo-autopilot\n/);
    assert.match(yml, /git -C \/tmp\/repo-autopilot fetch --depth 1 origin "\$ENGINE_REF"/);
    assert.match(yml, /git -C \/tmp\/repo-autopilot checkout -q --detach FETCH_HEAD/);
    assert.doesNotMatch(yml.replace(/^\s*#.*$/gm, ''), /clone [^\n]*--branch/);
    assert.equal(keyed(dig(tree, 'on', 'workflow_call', 'inputs', 'autopilot_ref')).get('default').value, "''");
    assert.doesNotMatch(yml, /YOUR_ORG_OR_USER/);
    for (const flag of ['--permission-mode dontAsk', '--setting-sources user', '--no-session-persistence', '--output-format json', '--max-turns', '--max-budget-usd',
      '--json-schema "$(cat /tmp/repo-autopilot/schemas/layer1-claude-review.schema.json)"',
      '--add-dir /tmp/ai-work/prompt', '--tools "Read,Grep,Glob,Bash"',
      '--allowedTools "Read,Grep,Glob,Bash(git diff *),Bash(git log *)"', '< /tmp/ai-work/claude-prompt.md > /tmp/ai-work/claude-raw.json']) {
      assert.ok(yml.includes(flag), `missing ${flag}`);
    }
    // Claude never gets /tmp/ai-work itself; it sees only a read-only diff copy in /tmp/ai-work/prompt.
    assert.doesNotMatch(yml, /--add-dir\s+\/tmp\/ai-work(?!\/prompt\b)/);
    assert.doesNotMatch(yml, /\/tmp\/ai-prompt/, 'all scratch paths must live under /tmp/ai-work');
    assert.match(yml, /mkdir -p \/tmp\/ai-work\/prompt/);
    assert.match(yml, /cp -- \/tmp\/ai-work\/pr\.diff \/tmp\/ai-work\/prompt\/pr\.diff\n\s+chmod -R a-w \/tmp\/ai-work\/prompt/);
    assert.doesNotMatch(yml, /Bash\(git (commit|push|add|checkout|reset)/);
    assert.match(yml, /node \/tmp\/repo-autopilot\/scripts\/run-layer1-audit\.mjs/);
    assert.match(yml, /if: always\(\)[^\n]*\n[\s\S]*?node \/tmp\/repo-autopilot\/scripts\/lib\/cost-tracker\.mjs[\s\S]*?--layer layer1[\s\S]*?--claude-json \/tmp\/ai-work\/claude-raw\.json[\s\S]*?--openai-usage-json \/tmp\/ai-work\/openai-usage\.json/);
    assert.doesNotMatch(yml, /pull_request_target/);
  });
});

// ---------------------------------------------------------------------------
// runLayer1Audit
// ---------------------------------------------------------------------------

describe('REQ-017: layer1 Claude CLI pin, read-only git deny rules, early-failure cost notice', () => {
  test('pins @anthropic-ai/claude-code and denies git diff/log write flags and /tmp engine access', async () => {
    const yml = await read('.github/workflows/layer1-pr-review.yml');
    assert.deepEqual(validateWorkflowYaml(yml, 'layer1-pr-review.yml'), []);
    assert.match(yml, /CLAUDE_CODE_VERSION: '2\.1\.346'/);
    assert.match(yml, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/);
    assert.doesNotMatch(yml, /npm install -g @anthropic-ai\/claude-code\s*$/m, 'unpinned Claude Code install');
    const deny = yml.match(/--disallowedTools "([^"]*)"/)?.[1] ?? '';
    for (const rule of ['Bash(git diff *--no-index*)', 'Bash(git diff *--output*)', 'Bash(git diff *-o *)', 'Bash(git diff *--ext-diff*)', 'Bash(git diff *--textconv*)', 'Bash(git log *--output*)',
      'Read(/proc/*)', 'Read(//proc/**)', 'Read(/tmp/repo-autopilot/*)', 'Read(//tmp/repo-autopilot/**)', 'Edit(/tmp/*)', 'Edit(//tmp/**)', 'Write(/tmp/*)', 'Write(//tmp/**)']) {
      assert.ok(deny.split(',').includes(rule), `--disallowedTools missing ${rule}`);
    }
    assert.ok(!deny.split(',').some((r) => /^Read\(\/?\/home\/(?:\*|\*\*|runner\/(?:\*|\*\*|work\/(?:\*|\*\*)))\)/.test(r)), 'must not block $GITHUB_WORKSPACE under /home/runner/work/<repo>');
    assert.match(yml, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
    assert.match(yml, /git -c core\.quotepath=false diff --no-color/);
    assert.match(yml, /timeout-minutes: 8/);
    // The PR diff handed to Claude via --add-dir stays readable.
    assert.ok(!deny.split(',').some((r) => /^Read\(\/?\/tmp\/(\*|\*\*|ai-work)/.test(r)), 'must not deny reading /tmp/ai-work/prompt/pr.diff');
    assert.match(yml, /--add-dir \/tmp\/ai-work\/prompt/);
  });

  test('Record AI cost writes a Markdown notice when the engine failed to bootstrap', async () => {
    const yml = await read('.github/workflows/layer1-pr-review.yml');
    const step = yml.slice(yml.indexOf('- name: Record AI cost'));
    assert.match(step, /if \[ -f \/tmp\/repo-autopilot\/scripts\/lib\/cost-tracker\.mjs \]; then[\s\S]*--layer layer1[\s\S]*\n\s+else\n[\s\S]*engine failed to bootstrap[\s\S]*>> "\$GITHUB_STEP_SUMMARY"\n\s+fi/);
  });
});

describe('runLayer1Audit', () => {
  test('normal pass: calls Responses API strictly and creates the marked PR comment', async () => {
    const { fetchImpl, calls } = makeFetch({ auditResult: audit([finding('high')], 'high') });
    const writes = new Map();
    const result = await runLayer1Audit({
      tier: 'A',
      diffText: SAMPLE_DIFF,
      claudeRaw: JSON.stringify(CLAUDE_RAW),
      claudeMd: 'security_critical_paths:\n  - src/auth/**\n',
      repo: 'octo-org/child-repo',
      prNumber: '42',
      openaiUsageOut: '/virtual/openai-usage.json',
      commentOut: '/virtual/comment.md',
      env: { OPENAI_API_KEY: 'test-key', GITHUB_TOKEN: 'gh-test-token' },
      fetchImpl,
      writeFileImpl: async (p, t) => writes.set(p, t),
      mkdirImpl: async () => {},
      logger: silent,
    });
    assert.equal(result.skipped, false);
    assert.equal(result.source, 'openai');
    const oa = calls.find((c) => c.url.endsWith('/v1/responses'));
    assert.equal(oa.body.model, 'gpt-6.2-sol');
    assert.deepEqual(oa.body.reasoning, { effort: 'high' });
    assert.equal(oa.body.text.format.name, SCHEMA_NAME);
    assert.equal(oa.body.text.format.strict, true);
    assert.ok(!('temperature' in oa.body) && !('top_p' in oa.body));
    assert.match(oa.body.input, /src\/auth\/\*\*/);
    assert.match(oa.body.input, /Null session may bypass checks/);

    const post = calls.find((c) => c.method === 'POST' && /\/repos\/octo-org\/child-repo\/issues\/42\/comments$/.test(c.url));
    assert.ok(post, 'comment POSTed');
    assert.ok(post.body.body.startsWith(MARKER));
    assert.equal(result.upsert.action, 'created');
    assert.match(result.comment, /🟠 HIGH/);
    assert.match(result.comment, /`src\/auth\/session\.js:2`/);
    assert.match(result.comment, /\*\*Suggested fix:\*\* Return 401\./);
    assert.match(result.comment, /Request without cookies returns 401/);
    assert.match(result.comment, /Tier A · Claude: sonnet · OpenAI: gpt-6\.2-sol \(high\)/);
    assert.deepEqual(JSON.parse(writes.get('/virtual/openai-usage.json')), { model: 'gpt-6.2-sol', input_tokens: 1200, cached_tokens: 200, output_tokens: 300 });
    assert.ok(writes.get('/virtual/comment.md').startsWith(MARKER));
    assert.equal(result.criticalCount, 0);
    assert.equal(result.shouldFail, false);
  });

  test('updates the existing marked comment instead of creating a duplicate', async () => {
    const { fetchImpl, calls } = makeFetch({
      auditResult: audit([]),
      existingComments: [{ id: 7, body: 'unrelated' }, { id: 9, body: `${MARKER}\nold review` }],
    });
    const result = await runLayer1Audit({
      tier: 'B', diffText: SAMPLE_DIFF, claudeRaw: '', claudeMd: null, repo: 'o/r', prNumber: 3,
      env: { OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't' }, fetchImpl, logger: silent,
    });
    assert.equal(result.upsert.action, 'updated');
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/9')));
    assert.ok(!calls.some((c) => c.method === 'POST' && c.url.includes('/issues/')));
    assert.deepEqual(calls.find((c) => c.url.endsWith('/v1/responses')).body.reasoning, { effort: 'medium' });
  });

  test('deep-audit on Tier S escalates to fable / gpt-6.3-astra / xhigh', async () => {
    let captured;
    const callResponsesApiImpl = async (opts) => {
      captured = opts;
      return { parsed: audit([]), usage: { input_tokens: 10, cached_tokens: 0, output_tokens: 5 }, model: opts.model };
    };
    const live = { repo: 'acme/app', prNumber: 1, upsertIssueCommentImpl: async (a) => ({ action: 'created', body: a.body }) };
    const deep = await runLayer1Audit({
      tier: 'S', deepAudit: true, diffText: SAMPLE_DIFF, claudeRaw: CLAUDE_RAW, claudeMd: null, ...live,
      env: { OPENAI_API_KEY: 'k' }, callResponsesApiImpl, logger: silent,
    });
    assert.equal(deep.tierConfig.claude.model, 'fable');
    assert.equal(deep.tierConfig.claude.maxBudgetUsd, 3);
    assert.equal(captured.model, 'gpt-6.3-astra');
    assert.equal(captured.reasoningEffort, 'xhigh');
    assert.equal(captured.schemaName, 'layer1_openai_audit');
    assert.equal(captured.schema.additionalProperties, false);
    assert.match(deep.comment, /Tier S · deep-audit · Claude: fable · OpenAI: gpt-6\.3-astra \(xhigh\)/);
    assert.equal(deep.source, 'openai');

    const normal = await runLayer1Audit({
      tier: 'S', diffText: SAMPLE_DIFF, claudeRaw: CLAUDE_RAW, claudeMd: null, ...live,
      env: { OPENAI_API_KEY: 'k' }, callResponsesApiImpl, logger: silent,
    });
    assert.equal(normal.tierConfig.claude.model, 'sonnet');
    assert.equal(captured.model, 'gpt-6.2-sol');
    assert.equal(captured.reasoningEffort, 'high');
  });

  test('strips lockfiles and truncates diffs above 60 KB', async () => {
    const bigLines = Array.from({ length: 2000 }, (_, i) => `+const value${i} = "${'x'.repeat(40)}";`).join('\n');
    const bigSection = `diff --git a/src/big.js b/src/big.js\n--- a/src/big.js\n+++ b/src/big.js\n@@ -0,0 +1,2000 @@\n${bigLines}\n`;
    const result = await runLayer1Audit({
      tier: 'A', diffText: LOCKFILE_SECTION + bigSection, claudeRaw: CLAUDE_RAW, claudeMd: null,
      dryRun: true, env: {}, logger: silent,
    });
    assert.equal(result.source, 'synthetic');
    assert.ok(result.diff.originalBytes > 61440);
    assert.equal(result.diff.truncated, true);
    assert.ok(result.diff.finalBytes <= 61440);
    assert.deepEqual(result.diff.excludedFiles, ['package-lock.json']);
    assert.ok(!result.openaiInput.includes('diff --git a/package-lock.json'));
    assert.match(result.openaiInput, /TRUNCATED_TO_60KB/);
    assert.match(result.openaiInput, /Truncated to 60 KB: yes/);
    assert.match(result.comment, /exceeded 60 KB and was truncated/);
    assert.match(result.comment, /`package-lock\.json`/);
  });

  test('failOnCritical fails on a critical finding but not on high', async () => {
    const base = { tier: 'A', diffText: SAMPLE_DIFF, claudeRaw: CLAUDE_RAW, claudeMd: null, dryRun: true, env: {}, logger: silent };
    const crit = await runLayer1Audit({ ...base, failOnCritical: true, mockOpenaiJson: audit([finding('critical'), finding('low', 'F2')], 'critical') });
    assert.equal(crit.criticalCount, 1);
    assert.equal(crit.shouldFail, true);
    assert.match(crit.comment, /🔴 CRITICAL \(1\)/);

    const high = await runLayer1Audit({ ...base, failOnCritical: true, mockOpenaiJson: audit([finding('high')], 'high') });
    assert.equal(high.criticalCount, 0);
    assert.equal(high.shouldFail, false);

    const notEnabled = await runLayer1Audit({ ...base, failOnCritical: false, mockOpenaiJson: audit([finding('critical')], 'critical') });
    assert.equal(notEnabled.criticalCount, 1);
    assert.equal(notEnabled.shouldFail, false);
  });

  test('skips cleanly when layer1 is disabled for the tier', async () => {
    const tiersData = JSON.parse(await read('config/tiers.json'));
    tiersData.B.layers.layer1.enabled = false;
    const result = await runLayer1Audit({ tier: 'B', tiersData, diffText: SAMPLE_DIFF, logger: silent,
      callResponsesApiImpl: () => assert.fail('must not call OpenAI') });
    assert.equal(result.skipped, true);
    assert.equal(result.shouldFail, false);
  });

  test('non-dry-run requires owner/name repo and a positive PR number', async () => {
    const opts = { tier: 'A', diffText: SAMPLE_DIFF, claudeRaw: '', claudeMd: null, mockOpenaiJson: audit([]), env: { GITHUB_TOKEN: 't' }, logger: silent };
    await assert.rejects(runLayer1Audit({ ...opts, repo: 'no-slash', prNumber: 1 }), /owner\/name/);
    await assert.rejects(runLayer1Audit({ ...opts, repo: 'o/r', prNumber: 'abc' }), /positive integer/);
  });
});

// ---------------------------------------------------------------------------
// Parsing & formatting helpers
// ---------------------------------------------------------------------------

describe('parseClaudeExploration', () => {
  test('accepts structured_output, JSON result string, fenced result, raw object and stream arrays', () => {
    assert.deepEqual(parseClaudeExploration(CLAUDE_RAW).review, CLAUDE_REVIEW);
    assert.deepEqual(parseClaudeExploration(JSON.stringify(CLAUDE_RAW)).review, CLAUDE_REVIEW);
    assert.deepEqual(parseClaudeExploration({ type: 'result', result: JSON.stringify(CLAUDE_REVIEW) }).review, CLAUDE_REVIEW);
    assert.deepEqual(parseClaudeExploration({ result: `Here:\n\`\`\`json\n${JSON.stringify(CLAUDE_REVIEW)}\n\`\`\`` }).review, CLAUDE_REVIEW);
    assert.deepEqual(parseClaudeExploration(CLAUDE_REVIEW).review, CLAUDE_REVIEW);
    assert.deepEqual(parseClaudeExploration([{ type: 'system' }, CLAUDE_RAW]).review, CLAUDE_REVIEW);
  });

  test('handles missing, empty, plain-text, and Claude CLI error envelopes gracefully', () => {
    assert.deepEqual(parseClaudeExploration(''), { review: null, plainText: null });
    assert.deepEqual(parseClaudeExploration(null), { review: null, plainText: null });
    assert.deepEqual(parseClaudeExploration('not json at all'), { review: null, plainText: 'not json at all' });
    assert.deepEqual(parseClaudeExploration({ type: 'result', result: 'I explored the code.' }), { review: null, plainText: 'I explored the code.' });
    // Error envelopes (REQ-039) must never be forwarded as exploration plainText
    const maxTurnsErr = { type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Error: Reached max turns (20)' };
    assert.deepEqual(parseClaudeExploration(maxTurnsErr), { review: null, plainText: null });
    assert.equal(extractClaudeErrorSubtype(maxTurnsErr), 'error_max_turns');
  });
});

describe('REQ-039: mechanical risk/verdict enforcement & degradation banner', () => {
  test('normalizeAudit upgrades overall_risk/verdict to match findings and downgrades approve on truncated diffs', () => {
    const mismatched = normalizeAudit({
      summary: 'Model claimed low/approve despite a high finding.',
      overall_risk: 'low',
      verdict: 'approve',
      findings: [finding('high')],
      verified_safe_areas: [],
    });
    assert.equal(mismatched.overall_risk, 'high');
    assert.equal(mismatched.verdict, 'request_changes');

    const truncatedApprove = normalizeAudit(
      { summary: 'Clean', overall_risk: 'low', verdict: 'approve', findings: [], verified_safe_areas: [] },
      { diffTruncated: true },
    );
    assert.equal(truncatedApprove.verdict, 'comment');
  });

  test('formatLayer1Comment surfaces Claude degradation subtype and truncated file lists', () => {
    const body = formatLayer1Comment(
      { summary: 'Partial review.', overall_risk: 'low', verdict: 'approve', findings: [], verified_safe_areas: [] },
      {
        tier: 'A',
        openaiModel: 'gpt-6.2-sol',
        reasoningEffort: 'high',
        claudeReview: null,
        claudeErrorSubtype: 'error_max_turns',
        diff: { truncated: true, excludedFiles: [], truncatedFiles: ['src/big.rs', 'tests/parity.json'], omittedFiles: [] },
      },
    );
    assert.match(body, /💬 comment/, 'approve downgraded to comment on truncated diff');
    assert.match(body, /Claude context exploration degraded \(`error_max_turns`\)/);
    assert.match(body, /Partially clipped: `src\/big\.rs`, `tests\/parity\.json`/);
  });

  test('REQ-040: P4-only fixture truncation keeps approve, lockfile-only PR downgrades approve, and stale head skips overwrite', async () => {
    // 1. P4-only truncation (`truncatedSourceFiles: []`) preserves `approve`
    const p4Only = formatLayer1Comment(
      { summary: 'All source files reviewed in full.', overall_risk: 'low', verdict: 'approve', findings: [], verified_safe_areas: [] },
      {
        tier: 'A',
        openaiModel: 'gpt-6.2-sol',
        headSha: 'abcdef0123456789abcdef0123456789abcdef01',
        diff: {
          truncated: true,
          excludedFiles: [],
          includedFiles: ['src/app.ts'],
          truncatedFiles: ['tests/parity.json'],
          omittedFiles: [],
          truncatedSourceFiles: [],
          omittedSourceFiles: [],
        },
      },
    );
    assert.match(p4Only, /✅ approve/);
    assert.match(p4Only, /Commit: `abcdef0`/);

    // 2. Pure lockfile PR (`includedFiles: []`, `excludedFiles: ['package-lock.json']`) downgrades `approve` -> `comment`
    const lockOnly = formatLayer1Comment(
      { summary: 'Lockfile only.', overall_risk: 'low', verdict: 'approve', findings: [], verified_safe_areas: [] },
      { tier: 'A', openaiModel: 'gpt-6.2-sol', diff: { truncated: false, excludedFiles: ['package-lock.json'], includedFiles: [] } },
    );
    assert.match(lockOnly, /💬 comment/);

    // 3. Truncated JSON fragment & `is_error: true` (`subtype: "success"`) never leak as plainText
    assert.deepEqual(parseClaudeExploration('{"type":"result","partial'), { review: null, plainText: null });
    assert.equal(extractClaudeErrorSubtype('{"type":"result","partial'), 'unparseable_output');
    assert.equal(extractClaudeErrorSubtype({ type: 'result', subtype: 'success', is_error: true }), 'api_error');
    assert.equal(extractClaudeErrorSubtype('', 'skipped'), 'claude_skipped');

    // 4. Stale rerun (`headSha` != live PR `head.sha`) skips overwriting newer review comment
    let commentPosted = false;
    const staleRes = await runLayer1Audit({
      tier: 'A',
      diffText: SAMPLE_DIFF,
      claudeRaw: CLAUDE_RAW,
      claudeMd: null,
      repo: 'acme/app',
      prNumber: 12,
      headSha: '1111111111111111111111111111111111111111',
      mockOpenaiJson: audit([]),
      env: { GITHUB_TOKEN: 'tok' },
      logger: silent,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/pulls/12')) {
          return new Response(JSON.stringify({ head: { sha: '2222222222222222222222222222222222222222' } }), { status: 200 });
        }
        commentPosted = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(staleRes.upsert.action, 'skipped-stale-head');
    assert.equal(commentPosted, false);
  });
});

describe('formatLayer1Comment', () => {
  test('starts with the marker and neutralizes marker spoofing and @mentions', () => {
    const body = formatLayer1Comment(
      audit([{ ...finding('medium'), title: 'ping @admin <!-- ai-dual-review -->', detail: 'multi\nline | detail' }], 'medium'),
      { tier: 'A', openaiModel: 'gpt-6.2-sol', reasoningEffort: 'high', claudeReview: null },
    );
    assert.ok(body.startsWith(`${MARKER}\n`));
    assert.equal(body.split(MARKER).length, 2, 'marker appears exactly once');
    assert.ok(!body.includes('@admin'));
    assert.match(body, /🟡 MEDIUM \(1\)/);
    assert.match(body, /Claude exploration report unavailable/);
  });

  test('orders severity groups critical > high > medium > low and reports empty findings', () => {
    const body = formatLayer1Comment(audit([finding('low', 'F1'), finding('critical', 'F2'), finding('high', 'F3')], 'critical'), {});
    const idx = ['🔴 CRITICAL', '🟠 HIGH', '🟢 LOW'].map((b) => body.indexOf(`#### ${b}`));
    assert.ok(idx.every((i) => i > 0) && idx[0] < idx[1] && idx[1] < idx[2]);
    assert.match(formatLayer1Comment(audit([], 'low'), {}), /_No findings reported\._/);
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe('REQ-020: offline dry-run and child contract resolution', () => {
  const ws = path.resolve('/ws');
  const files = (entries) => async (p) => {
    const hit = entries[path.relative(ws, path.resolve(String(p))).split(path.sep).join('/')];
    if (hit !== undefined) return hit;
    throw Object.assign(new Error('nf'), { code: 'ENOENT' });
  };
  const run = (extra) => runLayer1Audit({ tier: 'A', diffText: SAMPLE_DIFF, claudeRaw: CLAUDE_RAW, dryRun: true, env: {}, logger: silent, workspace: ws, ...extra });

  test('--dry-run never calls OpenAI even when OPENAI_API_KEY is set', async () => {
    const r = await run({ env: { OPENAI_API_KEY: 'k' }, callResponsesApiImpl: async () => { throw new Error('live call'); } });
    assert.equal(r.source, 'synthetic');
  });

  test('prefers <workspace>/.github/autopilot/CLAUDE.md, then root CLAUDE.md', async () => {
    const both = await run({ readFileImpl: files({ '.github/autopilot/CLAUDE.md': 'AUTOPILOT-CONTRACT', 'CLAUDE.md': 'ROOT-CONTRACT' }) });
    assert.match(both.openaiInput, /AUTOPILOT-CONTRACT/);
    assert.doesNotMatch(both.openaiInput, /ROOT-CONTRACT/);
    const rootOnly = await run({ readFileImpl: files({ 'CLAUDE.md': 'ROOT-CONTRACT' }) });
    assert.match(rootOnly.openaiInput, /ROOT-CONTRACT/);
    const none = await run({ readFileImpl: files({}) });
    assert.match(none.openaiInput, /CLAUDE\.md not found/);
  });

  test('a claudeMdPath pointing at a missing <workspace>/CLAUDE.md falls back; an existing explicit path wins', async () => {
    const readFileImpl = files({ '.github/autopilot/CLAUDE.md': 'AUTOPILOT-CONTRACT', 'custom/other.md': 'EXPLICIT-CONTRACT', 'CLAUDE.md': 'ROOT-CONTRACT' });
    const missingRoot = await run({ claudeMdPath: path.join(ws, 'CLAUDE.md'), readFileImpl: files({ '.github/autopilot/CLAUDE.md': 'AUTOPILOT-CONTRACT' }) });
    assert.match(missingRoot.openaiInput, /AUTOPILOT-CONTRACT/);
    const explicit = await run({ claudeMdPath: path.join(ws, 'custom', 'other.md'), readFileImpl });
    assert.match(explicit.openaiInput, /EXPLICIT-CONTRACT/);
    assert.doesNotMatch(explicit.openaiInput, /AUTOPILOT-CONTRACT/);
  });
});

describe('run-layer1-audit CLI', () => {
  const cleanEnv = () => {
    const env = { ...process.env };
    for (const k of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'ANTHROPIC_API_KEY']) delete env[k];
    return env;
  };

  test('--dry-run works offline without API keys', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'layer1-cli-'));
    try {
      const diffFile = path.join(dir, 'pr.diff');
      await writeFile(diffFile, SAMPLE_DIFF + LOCKFILE_SECTION);
      const commentOut = path.join(dir, 'out', 'comment.md');
      const usageOut = path.join(dir, 'out', 'openai-usage.json');
      const { stdout } = await execFileP(process.execPath, [SCRIPT, '--dry-run', '--tier', 'A', '--diff-file', diffFile,
        '--claude-json', path.join(dir, 'missing-claude.json'), '--claude-md', path.join(dir, 'missing-CLAUDE.md'),
        '--repo', 'o/r', '--pr-number', '5', '--comment-out', commentOut, '--openai-usage-out', usageOut], { env: cleanEnv() });
      assert.match(stdout, /source=synthetic/);
      assert.match(stdout, /comment=dry-run/);
      const comment = await readFile(commentOut, 'utf8');
      assert.ok(comment.startsWith(MARKER));
      assert.match(comment, /Dry-run synthetic audit/);
      assert.deepEqual(JSON.parse(await readFile(usageOut, 'utf8')), { model: 'gpt-6.2-sol', input_tokens: 0, cached_tokens: 0, output_tokens: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('--fail-on-critical with a critical mock exits 1', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'layer1-cli-'));
    try {
      const diffFile = path.join(dir, 'pr.diff');
      const mock = path.join(dir, 'mock.json');
      await writeFile(diffFile, SAMPLE_DIFF);
      await writeFile(mock, JSON.stringify(audit([finding('critical')], 'critical')));
      const args = [SCRIPT, '--dry-run', '--tier', 'B', '--diff-file', diffFile, '--mock-openai-json', mock];
      await assert.rejects(execFileP(process.execPath, [...args, '--fail-on-critical'], { env: cleanEnv() }), (err) => err.code === 1 && /critical finding/.test(err.stderr));
      const ok = await execFileP(process.execPath, args, { env: cleanEnv() });
      assert.match(ok.stdout, /critical=1/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rejects an invalid tier', async () => {
    await assert.rejects(execFileP(process.execPath, [SCRIPT, '--dry-run', '--tier', 'Z', '--diff-file', 'x'], { env: cleanEnv() }), (err) => err.code === 1 && /--tier must be/.test(err.stderr));
  });
});
