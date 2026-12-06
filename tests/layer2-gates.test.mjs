import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStrictJsonSchema, validateWorkflowYaml, parseYamlTree } from '../scripts/validate-repo.mjs';
import {
  extractAutopilotConfigFromClaudeMd,
  resolveChildConfig,
  buildClaudeAllowedTools,
  shouldSkipForOpenNightlyPrs,
  selectCoverageTargets,
  parseChurnLog,
  proposeTestFile,
  readContractFile,
  buildCandidates,
  buildSyntheticSelection,
  RUNTIME_DEFAULTS,
  SCHEMA_NAME,
} from '../scripts/select-coverage-targets.mjs';
import {
  checkFilesOnly,
  runConsecutiveChecks,
  verifyConsecutiveTestRuns,
  expandTestCommand,
  checkCoverageGainGate,
  buildTestFileManifest,
  verifyTestFileManifest,
  verifyRegularTestFiles,
  main as gateMain,
  sha256,
  PR_MARKER,
} from '../scripts/check-coverage-gain.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELECT = path.join(ROOT, 'scripts', 'select-coverage-targets.mjs');
const GATE = path.join(ROOT, 'scripts', 'check-coverage-gain.mjs');
const read = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).replace(/\r\n?/g, '\n');
const readJson = async (rel) => JSON.parse(await read(rel));
const keyed = (node) => new Map((node?.children ?? []).filter((c) => !c.item && c.key !== null).map((c) => [c.key, c]));
const dig = (node, ...keys) => keys.reduce((n, k) => keyed(n).get(k), node);
const quiet = { log() {}, warn() {}, error() {} };

const TEST_RE = '^(tests?/.*|.*\\.(test|spec)\\.[cm]?[jt]sx?)$';
const metric = (covered, total) => ({ total, covered, skipped: 0, pct: total ? Math.round((covered / total) * 10000) / 100 : 100 });
const entry = (covered, total) => ({ lines: metric(covered, total), statements: metric(covered, total), functions: metric(1, 1), branches: metric(1, 1) });
const nodeSummary = (files) => {
  const out = {};
  let c = 0; let t = 0;
  for (const [p, [cov, tot]] of Object.entries(files)) { out[p] = entry(cov, tot); c += cov; t += tot; }
  return { total: entry(c, t), ...out };
};
const BEFORE = nodeSummary({ 'src/billing/invoice.ts': [10, 50], 'src/util/format.ts': [40, 40], 'src/auth/session.ts': [5, 20] });
const AFTER_GAIN = nodeSummary({ 'src/billing/invoice.ts': [35, 50], 'src/util/format.ts': [40, 40], 'src/auth/session.ts': [5, 20] });
const AFTER_SAME = BEFORE;
const AFTER_REGRESS = nodeSummary({ 'src/billing/invoice.ts': [35, 50], 'src/util/format.ts': [40, 40], 'src/auth/session.ts': [3, 20] });
const CHURN = ['src/billing/invoice.ts', 'src/auth/session.ts', '', 'src/billing/invoice.ts', 'README.md', '', 'src/billing/invoice.ts', 'tests/x.test.ts'].join('\n');
const SELECTION = {
  selection_summary: 'Invoice math churns and is half uncovered.',
  targets: [
    { source_file: 'src/billing/invoice.ts', proposed_test_file: 'src/billing/invoice.test.ts', current_lines_pct: 20, churn_commits_30d: 3, risk_rationale: 'Billing math.', scenarios_to_test: ['Rounds half-cent totals up', 'Rejects negative quantities'] },
    { source_file: 'src/auth/session.ts', proposed_test_file: 'src/auth/session.test.ts', current_lines_pct: 25, churn_commits_30d: 1, risk_rationale: 'Session expiry.', scenarios_to_test: ['Expired session returns null'] },
  ],
};

// ---------------------------------------------------------------------------
describe('layer2 schema, prompts and workflow', () => {
  test('coverage-targets schema is strict (additionalProperties:false, full required) with the required shape', async () => {
    const schema = await readJson('schemas/layer2-coverage-targets.schema.json');
    assert.deepEqual(validateStrictJsonSchema(schema, 'layer2'), []);
    assert.deepEqual(schema.required, ['selection_summary', 'targets']);
    const item = schema.properties.targets.items;
    assert.deepEqual(item.required, ['source_file', 'proposed_test_file', 'current_lines_pct', 'churn_commits_30d', 'risk_rationale', 'scenarios_to_test']);
    assert.equal(item.additionalProperties, false);
    assert.equal(item.properties.scenarios_to_test.items.type, 'string');
    assert.equal(SCHEMA_NAME, 'layer2_coverage_targets');
  });

  test('prompts encode ranking formula and test-only / no-weakening rules', async () => {
    const select = await read('prompts/layer2-openai-select.md');
    assert.match(select, /churn_commits_30d x \(100 - current_lines_pct\) x criticality/);
    assert.match(select, /max_targets/);
    assert.match(select, /test_file_regex/);
    const claude = await read('prompts/layer2-claude-test.md');
    for (const re of [/test_file_regex/, /Never weaken assertions/i, /lockfiles/, /2 consecutive runs/, /no `git` access/]) assert.match(claude, re);
  });

  test('layer2-nightly-tests.yml passes validateWorkflowYaml and enforces isolation, cap, gates and headless safety', async () => {
    const yml = await read('.github/workflows/layer2-nightly-tests.yml');
    assert.deepEqual(validateWorkflowYaml(yml, 'layer2-nightly-tests.yml'), []);
    assert.doesNotMatch(yml, /pull_request_target/);
    const tree = parseYamlTree(yml);
    // REQ-017: deny-all at the top; Job 1 (AI + child code) read-only, Job 2 (publish) write.
    assert.match(yml, /^permissions: \{\}$/m);
    const conc = keyed(dig(tree, 'concurrency'));
    assert.equal(conc.get('group').value, 'layer2-nightly-${{ github.repository }}');
    assert.equal(conc.get('cancel-in-progress').value, 'false');
    assert.deepEqual([...keyed(dig(tree, 'jobs')).keys()], ['generate-tests', 'verify-and-publish']);
    const perms = (id) => Object.fromEntries([...keyed(dig(tree, 'jobs', id, 'permissions')).entries()].map(([k, v]) => [k, v.value]));
    assert.deepEqual(perms('generate-tests'), { contents: 'read', issues: 'read', 'pull-requests': 'read' });
    assert.deepEqual(perms('verify-and-publish'), { contents: 'write', 'pull-requests': 'write' });
    const job = keyed(dig(tree, 'jobs', 'generate-tests'));
    assert.equal(job.get('runs-on').value, 'ubuntu-latest');
    assert.equal(job.get('timeout-minutes').value, '30');
    assert.equal(job.get('if').value, "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    const pub = keyed(dig(tree, 'jobs', 'verify-and-publish'));
    assert.equal(pub.get('runs-on').value, 'ubuntu-latest');
    assert.equal(pub.get('timeout-minutes').value, '20');
    assert.equal(pub.get('needs').value, 'generate-tests');
    assert.equal(pub.get('if').value, "always() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')");
    const [genPart, publishPart] = yml.split(/\n {2}verify-and-publish:\n/);
    assert.ok(publishPart, 'verify-and-publish job block not found');
    // Job 1 exports the candidate via a throwaway index (untracked tests included) and uploads the bundle.
    assert.match(genPart, /cp \.git\/index \/tmp\/ai-work\/tmp\.index\n\s+GIT_INDEX_FILE=\/tmp\/ai-work\/tmp\.index git add -- "\$\{FILES\[@\]\}"/);
    assert.match(genPart, /GIT_INDEX_FILE=\/tmp\/ai-work\/tmp\.index git diff --cached --binary [^\n]*HEAD > \/tmp\/ai-work\/bundle\/candidate\.patch/);
    for (const f of ['coverage-before.json', 'coverage-after.json', 'targets.json', 'gate1-manifest.json', 'claude-raw.json', 'openai-usage.json']) assert.ok(genPart.includes(f), f);
    assert.match(genPart, /bundle\/meta\.json/);
    assert.match(genPart, /uses: actions\/upload-artifact@v4\n\s+with:\n\s+name: layer2-bundle-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\n\s+path: \/tmp\/ai-work\/bundle\n\s+retention-days: 1/);
    assert.doesNotMatch(genPart, /gh pr create|git push|git commit/);
    // Job 2 never runs Claude or any child command; it re-runs Gate 4 on the clean runner.
    assert.doesNotMatch(publishPart, /claude -p|-c\s+"\$\{?[A-Z_]*_CMD|CHILD_ENV|npm (ci|install)|setup-python|setup-go/, 'Job 2 must never run child code');
    assert.match(publishPart, /persist-credentials: false/);
    assert.match(publishPart, /uses: actions\/download-artifact@v4\n\s+with:\n\s+name: layer2-bundle-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\n\s+path: \/tmp\/ai-work\/bundle/);
    assert.match(publishPart, /continue-on-error: true\n\s+uses: actions\/download-artifact@v4/);
    assert.match(publishPart, /git apply --whitespace=nowarn "\$B\/candidate\.patch"/);
    assert.match(publishPart, /check-coverage-gain\.mjs --mode coverage-gain/);
    assert.match(publishPart, /--manifest-in "\$B\/gate1-manifest\.json"/);
    assert.match(publishPart, /git restore --staged --worktree \. && git clean -fd\n/);
    assert.match(publishPart, /--claude-json \/tmp\/ai-work\/bundle\/claude-raw\.json/);
    assert.match(publishPart, /--openai-usage-json \/tmp\/ai-work\/bundle\/openai-usage\.json/);
    assert.doesNotMatch(genPart, /--mode coverage-gain/);
    assert.match(yml, /CLAUDE_CODE_VERSION: '2\.1\.330'/);
    assert.match(yml, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/);
    assert.match(yml, /ENGINE_REPO: \$\{\{ job\.workflow_repository \|\| format\('\{0\}\/repo-autopilot', github\.repository_owner\) \}\}/);
    assert.match(yml, /ENGINE_REF: \$\{\{ inputs\.autopilot_ref \|\| job\.workflow_sha \|\| 'main' \}\}/);
    assert.match(yml, /git init -q \/tmp\/repo-autopilot\n/);
    assert.match(yml, /git -C \/tmp\/repo-autopilot fetch --depth 1 origin "\$ENGINE_REF"/);
    assert.match(yml, /git -C \/tmp\/repo-autopilot checkout -q --detach FETCH_HEAD/);
    assert.doesNotMatch(yml.replace(/^\s*#.*$/gm, ''), /clone [^\n]*--branch/);
    assert.match(yml, /mkdir -p \/tmp\/ai-work/);
    assert.match(yml, /gh pr list [^\n]*--state open --label "\$NIGHTLY_LABEL" --limit 10 --json number,body,author,isDraft,headRefName/);
    assert.match(yml, /NIGHTLY_LABEL: ai-nightly-tests/);
    assert.match(yml, /shouldSkipForOpenNightlyPrs/);
    assert.match(yml, /resolveTierConfig\(await loadTiers\(\), process\.env\.REPO_TIER, 'layer2'\)/);
    assert.match(yml, /coverage-before\.json/);
    assert.match(yml, /select-coverage-targets\.mjs/);
    for (const flag of ['--permission-mode dontAsk', '--setting-sources user', '--no-session-persistence', '--output-format json', '--max-turns', '--max-budget-usd',
      '--tools "Read,Grep,Glob,Edit,Write,Bash"', '--allowedTools "$CLAUDE_ALLOWED_TOOLS"']) {
      assert.ok(yml.includes(flag), `claude -p missing ${flag}`);
    }
    assert.doesNotMatch(yml, /--add-dir/, 'Claude must not be given /tmp/ai-work (or any extra dir) in Layer 2');
    assert.match(yml, /< \/tmp\/ai-work\/claude-prompt\.md/);
    assert.doesNotMatch(yml, /--allowedTools "[^"$]*git/i);
    assert.match(yml, /--mode files-only/);
    assert.match(yml, /\$TYPECHECK_CMD[\s\S]*\$TEST_CMD/);
    assert.match(yml, /--mode consecutive-test --runs 2/);
    assert.match(yml, /coverage-after\.json/);
    assert.match(yml, /--mode coverage-gain/);
    assert.match(yml, /--mode files-only [^\n]*--manifest-out "\$MANIFEST"/);
    assert.match(yml, /rm -f -- "\$COVERAGE_FILE" \/tmp\/ai-work\/coverage-after\.json\n\s+"\$\{CHILD_ENV\[@\]\}" bash -euo pipefail -c "\$COVERAGE_CMD"/);
    assert.match(yml, /cp -- "\$COVERAGE_FILE" \/tmp\/ai-work\/coverage-after\.json \|\| discard/);
    assert.doesNotMatch(genPart, /git clean -fd\n/);
    const discards = genPart.match(/git restore --staged --worktree \. && git clean -fdx -e node_modules -e \.venv\n\s+if \[ -n "\$\(git status --porcelain -uall\)" \]/g) ?? [];
    assert.equal(discards.length, 2, 'both discard paths must clean ignored files and verify a clean tree');
    assert.match(yml, /BRANCH="ai\/nightly-tests-\$\{RUN_ID\}"/);
    assert.match(yml, /RUN_ID: \$\{\{ github\.run_id \}\}/);
    assert.match(yml, /gh pr create [^\n]*--draft/);
    assert.match(yml, /--label "\$NIGHTLY_LABEL"/);
    assert.match(publishPart, /- name: Create Draft PR\n\s+if: steps\.verify\.outputs\.passed == 'true'/);
    // The cost step runs unconditionally and writes a summary even when the run was skipped early.
    assert.match(publishPart, /- name: Record AI cost\n\s+if: always\(\)\n[\s\S]*GUARD_RUN: \$\{\{ needs\.generate-tests\.outputs\.run \}\}[\s\S]*GUARD_RUN" != "true"[\s\S]*>> "\$GITHUB_STEP_SUMMARY"[\s\S]*cost-tracker\.mjs \\\n\s+--layer layer2/);
    assert.doesNotMatch(yml, /GITHUB_WORKSPACE\}?\/[^\s'"]*(ai-work|repo-autopilot)/);
    // REQ-027 Rev 2: canonical realpath/lstat symlink checks + tracked created-cov-dirs.json cleanup + 1..10 max_targets check.
    assert.equal((yml.match(/\/tmp\/ai-work\/created-cov-dirs\.json/g) ?? []).length, 8);
    assert.match(yml, /st\.isSymbolicLink\(\) \|\| !st\.isFile\(\)/);
    assert.match(yml, /max_targets must be an integer between 1 and 10/);
  });

  test('workflow is compatible with templates/child-workflows/ai-qa-schedules.yml', async () => {
    const callee = parseYamlTree(await read('.github/workflows/layer2-nightly-tests.yml'));
    const caller = parseYamlTree(await read('templates/child-workflows/ai-qa-schedules.yml'));
    const callerJob = dig(caller, 'jobs', 'nightly-tests');
    assert.match(keyed(callerJob).get('uses').value, /\/\.github\/workflows\/layer2-nightly-tests\.yml@/);
    const inputs = keyed(dig(callee, 'on', 'workflow_call', 'inputs'));
    for (const name of ['repo_tier', 'runtime', 'max_targets', 'test_file_regex', 'install_cmd', 'typecheck_cmd', 'test_cmd', 'test_single_cmd', 'coverage_cmd', 'coverage_file', 'autopilot_ref']) {
      assert.ok(inputs.has(name), `missing input ${name}`);
    }
    const passed = [...keyed(dig(callerJob, 'with')).keys()];
    for (const k of passed) assert.ok(inputs.has(k), `caller passes unknown input ${k}`);
    for (const [name, node] of inputs) {
      if (keyed(node).get('required')?.value === 'true') assert.ok(passed.includes(name), `caller must pass required input ${name}`);
    }
    const secrets = keyed(dig(callee, 'on', 'workflow_call', 'secrets'));
    assert.deepEqual([...secrets.keys()].sort(), ['ANTHROPIC_API_KEY', 'AUTOPILOT_PAT', 'COST_WEBHOOK_TOKEN', 'COST_WEBHOOK_URL', 'OPENAI_API_KEY']);
    const callerSecrets = keyed(callerJob).get('secrets');
    if (callerSecrets.value !== 'inherit') {
      const passedSecrets = [...keyed(callerSecrets).keys()];
      assert.ok(passedSecrets.length > 0, 'caller must pass secrets: inherit or an explicit secrets mapping');
      for (const k of passedSecrets) assert.ok(secrets.has(k), `caller passes undeclared secret ${k}`);
      assert.ok(passedSecrets.includes('ANTHROPIC_API_KEY') && passedSecrets.includes('OPENAI_API_KEY'));
    }
    const callerPerms = keyed(dig(callerJob, 'permissions'));
    const rank = { none: 0, read: 1, write: 2 };
    for (const [id, job] of keyed(dig(callee, 'jobs'))) {
      for (const [scope, node] of keyed(dig(job, 'permissions'))) {
        assert.ok(rank[callerPerms.get(scope)?.value ?? 'none'] >= rank[node.value], `caller must grant ${scope}: ${node.value} (job ${id})`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
describe('child CLAUDE.md config extraction', () => {
  test('extracts commands, regex and security paths from templates/CLAUDE.md', async () => {
    const cfg = extractAutopilotConfigFromClaudeMd(await read('templates/CLAUDE.md'));
    assert.equal(cfg.runtime, 'node');
    assert.equal(cfg.install, 'npm ci');
    assert.equal(cfg.typecheck, 'npm run typecheck');
    assert.equal(cfg.test, 'npm test');
    assert.equal(cfg.test_single, 'npx vitest run <file>');
    assert.equal(cfg.test_coverage, 'npm run test:coverage');
    assert.equal(cfg.coverage_output, 'coverage/coverage-summary.json');
    assert.equal(cfg.test_file_regex, TEST_RE);
    assert.ok(cfg.security_critical_paths.includes('src/auth/**'));
    assert.ok(cfg.security_critical_paths.includes('**/*.env*'));
    assert.equal(cfg.sources.test, 'claude_md');
    const re = new RegExp(cfg.test_file_regex);
    assert.ok(re.test('src/a.test.ts') && re.test('tests/x.js') && !re.test('src/a.ts'));
  });

  test('falls back to clean per-runtime defaults (node, python, go) when CLAUDE.md is missing', () => {
    for (const runtime of ['node', 'python', 'go']) {
      const cfg = extractAutopilotConfigFromClaudeMd('', { runtime });
      assert.equal(cfg.runtime, runtime);
      assert.equal(cfg.test, RUNTIME_DEFAULTS[runtime].test);
      assert.equal(cfg.sources.test, 'default');
      assert.doesNotThrow(() => new RegExp(cfg.test_file_regex));
    }
    assert.ok(new RegExp(RUNTIME_DEFAULTS.python.test_file_regex).test('tests/test_api.py'));
    assert.ok(!new RegExp(RUNTIME_DEFAULTS.python.test_file_regex).test('app/api.py'));
    assert.ok(new RegExp(RUNTIME_DEFAULTS.go.test_file_regex).test('pkg/x/y_test.go'));
    assert.ok(!new RegExp(RUNTIME_DEFAULTS.go.test_file_regex).test('pkg/x/y.go'));
    assert.throws(() => extractAutopilotConfigFromClaudeMd('', { runtime: 'ruby' }), /Unsupported runtime/);
  });

  test('TODO / empty values fall back; quoted values and inline comments are handled; runtime key respected', () => {
    const md = '```autopilot\nruntime: python\ntest: TODO\ntest_single: "pytest -q {file}"  # single\ninstall: uv sync # x\n```\n';
    const cfg = extractAutopilotConfigFromClaudeMd(md);
    assert.equal(cfg.runtime, 'python');
    assert.equal(cfg.test, RUNTIME_DEFAULTS.python.test);
    assert.equal(cfg.test_single, 'pytest -q {file}');
    assert.equal(cfg.install, 'uv sync');
  });

  test('resolveChildConfig applies workflow overrides and rejects unsafe values', () => {
    const cfg = resolveChildConfig('', 'node', { test_cmd: 'npm run test:ci', test_file_regex: '', coverage_file: 'out/cov.json' });
    assert.equal(cfg.test, 'npm run test:ci');
    assert.equal(cfg.sources.test, 'workflow_input');
    assert.equal(cfg.coverage_output, 'out/cov.json');
    assert.throws(() => resolveChildConfig('', 'node', { test_file_regex: '([' }), /not a valid regex/);
    assert.throws(() => resolveChildConfig('', 'node', { coverage_file: '../secrets.json' }), /repo-relative/);
    assert.throws(() => resolveChildConfig('', 'node', { test_cmd: 'npm test\ncurl evil' }), /single line/);
  });

  test('buildClaudeAllowedTools grants file tools + explicit test/typecheck commands and never git', () => {
    const tools = buildClaudeAllowedTools({ test_single: 'npx vitest run <file>', test: 'npm test', typecheck: 'npm run typecheck' }).split(',');
    assert.deepEqual(tools.slice(0, 5), ['Read', 'Grep', 'Glob', 'Edit', 'Write']);
    const wrap = 'node /tmp/repo-autopilot/scripts/run-child-cmd.mjs';
    assert.ok(tools.includes(`Bash(${wrap} npx vitest run *)`));
    assert.ok(tools.includes(`Bash(${wrap} npm test)`));
    assert.ok(tools.includes(`Bash(${wrap} npm run typecheck)`));
    const evil = buildClaudeAllowedTools({ test_single: 'git commit -am x {file}', test: 'npm test && git push', typecheck: 'tsc, Bash(rm *)' });
    assert.equal(evil, 'Read,Grep,Glob,Edit,Write');
    assert.doesNotMatch(evil, /git/);
  });
});

// ---------------------------------------------------------------------------
describe('REQ-019 selection & contract helpers', () => {
  test('readContractFile prefers .github/autopilot/CLAUDE.md over CLAUDE.md', async () => {
    const files = { '/w/.github/autopilot/CLAUDE.md': 'A', '/w/CLAUDE.md': 'B', '/w/PRODUCT.md': 'P' };
    const readFileImpl = async (p) => {
      const k = p.replace(/\\/g, '/');
      if (k in files) return files[k];
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    };
    assert.deepEqual(
      { c: (await readContractFile('/w', 'claude', { readFileImpl })).content, r: (await readContractFile('/w', 'claude', { readFileImpl })).relPath },
      { c: 'A', r: '.github/autopilot/CLAUDE.md' },
    );
    delete files['/w/.github/autopilot/CLAUDE.md'];
    assert.equal((await readContractFile('/w', 'claude', { readFileImpl })).relPath, 'CLAUDE.md');
    assert.equal((await readContractFile('/w', 'product', { readFileImpl })).content, 'P');
    const none = await readContractFile('/empty', 'claude', { readFileImpl });
    assert.deepEqual({ content: none.content, relPath: none.relPath, filePath: none.filePath }, { content: '', relPath: null, filePath: null });
    assert.equal((await readContractFile('/w', 'claude', { explicitPath: '/w/CLAUDE.md', readFileImpl })).content, 'B');
  });

  test('node_version and coverage_exclude are extracted with defaults and overrides', () => {
    const md = '```autopilot\nnode_version: 20.11\ncoverage_exclude:\n  - "scripts/**"\n```\n';
    const cfg = extractAutopilotConfigFromClaudeMd(md);
    assert.equal(cfg.node_version, '20.11');
    assert.equal(cfg.sources.node_version, 'claude_md');
    assert.deepEqual(cfg.coverage_exclude, ['scripts/**']);
    const def = extractAutopilotConfigFromClaudeMd('```autopilot\nnode_version: latest\n```\n');
    assert.equal(def.node_version, '22');
    assert.equal(def.sources.node_version, 'default');
    assert.deepEqual(def.coverage_exclude, []);
    assert.equal(resolveChildConfig(md, 'node', { node_version: '24' }).node_version, '24');
    assert.throws(() => resolveChildConfig(md, 'node', { node_version: 'v24; rm' }), /node_version/);
  });

  test('buildCandidates skips unmeasured churn by default and honours coverage_exclude', () => {
    const coverage = { files: [
      { path: 'src/a.js', linesPct: 50, coveredLines: 5, totalLines: 10 },
      { path: 'scripts/gen/x.js', linesPct: 0, coveredLines: 0, totalLines: 10 },
    ] };
    const churn = new Map([['src/unloaded.js', 9], ['src/a.js', 1]]);
    const base = { coverage, churn, runtime: 'node', testFileRegex: TEST_RE };
    assert.deepEqual(buildCandidates(base).map((c) => c.source_file).sort(), ['scripts/gen/x.js', 'src/a.js']);
    assert.deepEqual(buildCandidates({ ...base, coverageExclude: ['scripts/**'] }).map((c) => c.source_file), ['src/a.js']);
    const withChurn = buildCandidates({ ...base, includeUncoveredChurn: true });
    assert.equal(withChurn.find((c) => c.source_file === 'src/unloaded.js').in_coverage_report, false);
    assert.equal(buildCandidates({ ...base, includeUncoveredChurn: true, coverageExclude: ['src/unloaded.*'] }).some((c) => c.source_file === 'src/unloaded.js'), false);
  });

  test('proposeTestFile supports monorepo package conventions', () => {
    const re = '^packages/[^/]+/test/.*\\.test\\.ts$';
    assert.equal(proposeTestFile('packages/worker/src/auth.ts', 'node', re), 'packages/worker/test/auth.test.ts');
    assert.equal(proposeTestFile('packages/worker/src/lib/auth.ts', 'node', re), 'packages/worker/test/lib/auth.test.ts');
    assert.equal(proposeTestFile('src/auth.ts', 'node', re), null);
  });

  test('buildSyntheticSelection skips candidates whose test path cannot match the regex', () => {
    const cands = [
      { source_file: 'lib/unreachable.js', current_lines_pct: 0, churn_commits_30d: 9 },
      { source_file: 'src/ok.js', current_lines_pct: 10, churn_commits_30d: 1 },
    ];
    const re = '^src/.*\\.test\\.js$';
    const sel = buildSyntheticSelection(cands, 1, { runtime: 'node', testFileRegex: re });
    assert.deepEqual(sel.targets.map((t) => t.source_file), ['src/ok.js']);
    assert.equal(buildSyntheticSelection(cands, 1).targets[0].source_file, 'lib/unreachable.js');
  });

  test('dryRun stays offline even when OPENAI_API_KEY is present', async () => {
    const r = await selectCoverageTargets({
      tier: 'A', runtime: 'node', dryRun: true, env: { OPENAI_API_KEY: 'live-key' },
      coverage: BEFORE, churnText: CHURN, claudeMd: '', testFileRegex: TEST_RE, workspaceRoot: '', logger: quiet,
      tiersData: await readJson('config/tiers.json'),
      callResponsesApiImpl: async () => { throw new Error('network call attempted'); },
      fetchImpl: async () => { throw new Error('network call attempted'); },
    });
    assert.equal(r.source, 'synthetic');
  });
});

describe('open nightly PR cap', () => {
  test('skips at >= 3 open PRs and fails safe on bad input', () => {
    assert.equal(shouldSkipForOpenNightlyPrs(0), false);
    assert.equal(shouldSkipForOpenNightlyPrs(2), false);
    assert.equal(shouldSkipForOpenNightlyPrs(3), true);
    assert.equal(shouldSkipForOpenNightlyPrs(5), true);
    assert.equal(shouldSkipForOpenNightlyPrs('2'), false);
    assert.equal(shouldSkipForOpenNightlyPrs('3'), true);
    assert.equal(shouldSkipForOpenNightlyPrs(4, 5), false);
    for (const bad of [undefined, null, '', 'abc', NaN, -1]) assert.equal(shouldSkipForOpenNightlyPrs(bad), true, `bad input ${String(bad)}`);
  });
});

// ---------------------------------------------------------------------------
describe('selectCoverageTargets', () => {
  const tiers = { A: { layers: { layer2: { enabled: true } }, claude: { model: 'sonnet' }, openai: { model: 'gpt-6.2-sol', reasoning_effort: 'high' } },
    B: { layers: { layer2: { enabled: false } }, claude: {}, openai: { model: 'gpt-6.2-sol' } } };
  const base = { tier: 'A', runtime: 'node', coverage: BEFORE, churnText: CHURN, claudeMd: '', tiersData: tiers, env: {}, logger: quiet };

  test('parseChurnLog counts commits per file', () => {
    const c = parseChurnLog(CHURN);
    assert.equal(c.get('src/billing/invoice.ts'), 3);
    assert.equal(c.get('src/auth/session.ts'), 1);
  });

  test('dry-run without API key: deterministic heuristic ranking, no network, fully covered files excluded', async () => {
    const r = await selectCoverageTargets({ ...base, dryRun: true, callResponsesApiImpl: () => { throw new Error('network!'); } });
    assert.equal(r.source, 'synthetic');
    assert.deepEqual(r.candidates.map((c) => c.source_file), ['src/billing/invoice.ts', 'src/auth/session.ts']);
    assert.equal(r.selection.targets.length, 2);
    assert.equal(r.selection.targets[0].proposed_test_file, 'src/billing/invoice.test.ts');
    assert.equal(r.selection.targets[0].churn_commits_30d, 3);
    assert.equal(r.usageRecord.input_tokens, 0);
  });

  test('mock OpenAI: hallucinated/test/duplicate paths dropped, measured values enforced, invalid test path repaired, max_targets cap', async () => {
    const mock = { selection_summary: 's', targets: [
      { source_file: 'src/ghost.ts', proposed_test_file: 'src/ghost.test.ts', current_lines_pct: 0, churn_commits_30d: 99, risk_rationale: '', scenarios_to_test: [] },
      { source_file: 'src/auth/session.ts', proposed_test_file: '../evil.ts', current_lines_pct: 0, churn_commits_30d: 99, risk_rationale: 'r', scenarios_to_test: ['a'] },
      { source_file: 'src/auth/session.ts', proposed_test_file: 'x.test.ts', current_lines_pct: 0, churn_commits_30d: 0, risk_rationale: '', scenarios_to_test: [] },
      { source_file: 'src/billing/invoice.ts', proposed_test_file: 'src/billing/invoice.ts', current_lines_pct: 1, churn_commits_30d: 1, risk_rationale: '', scenarios_to_test: [] },
    ] };
    const r = await selectCoverageTargets({ ...base, mockOpenaiJson: { parsed: mock, usage: { input_tokens: 100, output_tokens: 20 } }, maxTargets: 2 });
    assert.equal(r.source, 'mock');
    assert.deepEqual(r.selection.targets.map((t) => t.source_file), ['src/auth/session.ts', 'src/billing/invoice.ts']);
    assert.equal(r.selection.targets[0].proposed_test_file, 'src/auth/session.test.ts');
    assert.equal(r.selection.targets[0].churn_commits_30d, 1);
    assert.equal(r.selection.targets[0].current_lines_pct, 25);
    assert.equal(r.selection.targets[1].proposed_test_file, 'src/billing/invoice.test.ts');
    assert.ok(r.dropped.includes('src/ghost.ts'));
    assert.equal(r.usageRecord.input_tokens, 100);
  });

  test('live path calls the Responses API helper with strict schema and tier model (no sampling params)', async () => {
    let call;
    const r = await selectCoverageTargets({ ...base, env: { OPENAI_API_KEY: 'test' }, maxTargets: 1,
      callResponsesApiImpl: async (o) => { call = o; return { parsed: SELECTION, usage: { input_tokens: 5, cached_tokens: 0, output_tokens: 3 }, model: 'gpt-6.2-sol' }; } });
    assert.equal(r.source, 'openai');
    assert.equal(call.model, 'gpt-6.2-sol');
    assert.equal(call.reasoningEffort, 'high');
    assert.equal(call.schemaName, 'layer2_coverage_targets');
    assert.ok(!('temperature' in call) && !('top_p' in call));
    assert.match(call.input, /src\/billing\/invoice\.ts \| 20 \| 3 \|/);
    assert.equal(r.selection.targets.length, 1);
  });

  test('disabled tier skips and writes empty targets', async () => {
    const r = await selectCoverageTargets({ ...base, tier: 'B' });
    assert.equal(r.skipped, true);
    assert.deepEqual(r.selection.targets, []);
  });

  test('proposeTestFile follows runtime conventions and the regex', () => {
    assert.equal(proposeTestFile('src/a/b.ts', 'node', TEST_RE), 'src/a/b.test.ts');
    assert.equal(proposeTestFile('pkg/x.go', 'go', RUNTIME_DEFAULTS.go.test_file_regex), 'pkg/x_test.go');
    assert.equal(proposeTestFile('app/api.py', 'python', RUNTIME_DEFAULTS.python.test_file_regex), 'tests/test_api.py');
    assert.equal(proposeTestFile('src/a.ts', 'node', '^never$'), null);
  });
});

// ---------------------------------------------------------------------------
describe('Gate 1: test files only', () => {
  test('passes with only test files (modified, added, untracked)', () => {
    const r = checkFilesOnly(' M tests/a.test.ts\nA  src/b.test.ts\n?? tests/helpers/fixture.ts\n', TEST_RE);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.testFiles, ['tests/a.test.ts', 'src/b.test.ts', 'tests/helpers/fixture.ts']);
  });

  test('rejects one production file mixed with tests (modified / untracked / renamed)', () => {
    for (const bad of [' M src/billing/invoice.ts', '?? src/new-helper.ts', 'R  src/auth/session.ts -> tests/session.test.ts', 'R  tests/a.test.ts -> src/a.ts', ' M package-lock.json']) {
      const r = checkFilesOnly(` M tests/a.test.ts\n?? src/b.test.ts\n${bad}\n`, TEST_RE);
      assert.equal(r.ok, false, `should reject: ${bad}`);
      assert.ok(r.violations.length >= 1);
    }
  });

  test('rejects deletions (even of test files) and an empty change set', () => {
    assert.equal(checkFilesOnly(' D src/legacy.ts\n M tests/a.test.ts\n', TEST_RE).ok, false);
    const del = checkFilesOnly(' D tests/old.test.ts\n M tests/a.test.ts\n', TEST_RE);
    assert.equal(del.ok, false);
    assert.match(del.reason, /deleted/);
    assert.equal(checkFilesOnly('', TEST_RE).ok, false);
    assert.equal(checkFilesOnly('\n', TEST_RE).ok, false);
  });

  test('rejects traversal / absolute paths even if they look like tests', () => {
    assert.equal(checkFilesOnly('?? tests/../src/a.ts\n', TEST_RE).ok, false);
    assert.equal(checkFilesOnly('?? "tests/../../etc/x.test.ts"\n', TEST_RE).ok, false);
  });
});

// ---------------------------------------------------------------------------
describe('Gate 3: consecutive runs', () => {
  test('runConsecutiveChecks passes when both runs pass', async () => {
    let n = 0;
    const r = await runConsecutiveChecks(() => { n++; return { exitCode: 0 }; });
    assert.equal(r.ok, true);
    assert.equal(n, 2);
  });

  test('second-run flake fails; first-run failure stops immediately; throw fails', async () => {
    const flake = await runConsecutiveChecks((i) => ({ exitCode: i === 2 ? 1 : 0 }));
    assert.equal(flake.ok, false);
    assert.equal(flake.failedRun, 2);
    let calls = 0;
    const first = await runConsecutiveChecks(() => { calls++; return false; });
    assert.equal(first.failedRun, 1);
    assert.equal(calls, 1);
    const threw = await runConsecutiveChecks(() => { throw new Error('boom'); });
    assert.equal(threw.ok, false);
    assert.match(threw.reason, /boom/);
  });

  test('verifyConsecutiveTestRuns runs every file per run with shell-quoted paths', async () => {
    const seen = [];
    const ok = await verifyConsecutiveTestRuns({ cmdTemplate: 'npx vitest run <file>', files: ['tests/a.test.ts', "tests/it's.test.ts"], execImpl: (c, { run }) => { seen.push([run, c]); return { exitCode: 0 }; }, logger: quiet });
    assert.equal(ok.ok, true);
    assert.equal(seen.length, 4);
    assert.deepEqual(seen[3], [2, "npx vitest run 'tests/it'\\''s.test.ts'"]);
    const flaky = await verifyConsecutiveTestRuns({ cmdTemplate: 'npm test --', files: ['tests/a.test.ts'], execImpl: (c, { run }) => ({ exitCode: run === 2 ? 1 : 0 }), logger: quiet });
    assert.equal(flaky.ok, false);
    assert.equal(flaky.failedRun, 2);
    assert.equal((await verifyConsecutiveTestRuns({ cmdTemplate: 'x {file}', files: [], logger: quiet })).ok, false);
  });

  test('expandTestCommand supports {file}, {dir}, {files} and append', () => {
    assert.deepEqual(expandTestCommand('go test -count=1 ./{dir}', ['pkg/x/y_test.go']), ["go test -count=1 ./'pkg/x'"]);
    assert.deepEqual(expandTestCommand('pytest {files}', ['a.py', 'b.py']), ["pytest 'a.py' 'b.py'"]);
    assert.deepEqual(expandTestCommand('npm test --', ['$(rm -rf ~).test.js']), ["npm test -- '$(rm -rf ~).test.js'"]);
  });
});

// ---------------------------------------------------------------------------
describe('Gate 4: strict net coverage gain', () => {
  const porcelain = '?? src/billing/invoice.test.ts\n';

  test('passes on strict gain with no regressions and renders the PR body', () => {
    const r = checkCoverageGainGate({ porcelainText: porcelain, testFileRegex: TEST_RE, before: BEFORE, after: AFTER_GAIN, selection: SELECTION, runId: '42' });
    assert.equal(r.ok, true, r.reason);
    assert.ok(r.prBody.startsWith(PR_MARKER));
    assert.match(r.prBody, /`src\/billing\/invoice\.ts` ✅ \| 20\.00% \| 70\.00% \| \+50\.00 \| \+25 \|/);
    assert.match(r.prBody, /Rounds half-cent totals up/);
    assert.match(r.prBody, /`src\/billing\/invoice\.test\.ts`/);
    assert.match(r.prBody, /Gate ④/);
  });

  test('fails on zero gain, on target regression, and when Gate 1 re-check fails', () => {
    assert.equal(checkCoverageGainGate({ porcelainText: porcelain, testFileRegex: TEST_RE, before: BEFORE, after: AFTER_SAME, selection: SELECTION }).ok, false);
    const reg = checkCoverageGainGate({ porcelainText: porcelain, testFileRegex: TEST_RE, before: BEFORE, after: AFTER_REGRESS, selection: SELECTION });
    assert.equal(reg.ok, false);
    assert.match(reg.reason, /regressed/);
    const g1 = checkCoverageGainGate({ porcelainText: `${porcelain} M src/billing/invoice.ts\n`, testFileRegex: TEST_RE, before: BEFORE, after: AFTER_GAIN, selection: SELECTION });
    assert.equal(g1.ok, false);
    assert.match(g1.reason, /Gate 1/);
    assert.equal(checkCoverageGainGate({ porcelainText: porcelain, testFileRegex: TEST_RE, before: BEFORE, after: AFTER_GAIN, selection: { targets: [] } }).ok, false);
  });

  test('PR body neutralizes marker spoofing and mentions in model text', () => {
    const sel = { selection_summary: '<!-- ai-nightly-tests --> ping @octocat', targets: [{ ...SELECTION.targets[0], scenarios_to_test: ['@admin <!-- x -->'] }] };
    const r = checkCoverageGainGate({ porcelainText: porcelain, testFileRegex: TEST_RE, before: BEFORE, after: AFTER_GAIN, selection: sel });
    assert.equal(r.ok, true);
    assert.equal(r.prBody.split(PR_MARKER).length, 2);
    assert.doesNotMatch(r.prBody, /@octocat|@admin/);
  });
});

// ---------------------------------------------------------------------------
describe('Gate 4: touched test files are regular, non-executable, non-symlink (lstat)', () => {
  const stat = (kind, mode = 0o100644) => ({ isSymbolicLink: () => kind === 'link', isFile: () => kind === 'file', mode });
  const fake = (table) => async (abs) => {
    const key = Object.keys(table).find((k) => abs.replace(/\\/g, '/').endsWith(k));
    if (!key) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return table[key];
  };

  test('regular non-executable files pass', async () => {
    const r = await verifyRegularTestFiles(['tests/a.test.ts', 'src/b.test.ts'], { cwd: '/ws', lstatImpl: fake({ '/tests/a.test.ts': stat('file'), '/src/b.test.ts': stat('file') }) });
    assert.equal(r.ok, true, r.reason);
  });

  test('symlink, executable, directory, missing and unsafe paths fail closed', async () => {
    const lstatImpl = fake({ '/tests/link.test.ts': stat('link', 0o120777), '/tests/exec.test.ts': stat('file', 0o100755), '/tests/dir.test.ts': stat('dir', 0o040755) });
    for (const [file, issue] of [['tests/link.test.ts', /symlink/], ['tests/exec.test.ts', /executable/], ['tests/dir.test.ts', /not a regular file/], ['tests/gone.test.ts', /lstat failed/], ['../escape.test.ts', /unsafe path/], ['/abs.test.ts', /unsafe path/]]) {
      const r = await verifyRegularTestFiles([file], { cwd: '/ws', lstatImpl });
      assert.equal(r.ok, false, file);
      assert.match(r.reason, issue, file);
    }
    assert.equal((await verifyRegularTestFiles([], { lstatImpl })).ok, false);
  });

  test('gate main (coverage-gain) rejects a symlinked test file even when coverage gains', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'layer2-lstat-'));
    try {
      const f = (n) => path.join(dir, n);
      await writeFile(f('before.json'), JSON.stringify(BEFORE));
      await writeFile(f('after.json'), JSON.stringify(AFTER_GAIN));
      await writeFile(f('targets.json'), JSON.stringify(SELECTION));
      await writeFile(f('ok.porcelain'), '?? src/billing/invoice.test.ts\n');
      const args = ['--mode', 'coverage-gain', '--runtime', 'node', '--test-file-regex', TEST_RE, '--porcelain-file', f('ok.porcelain'), '--before', f('before.json'),
        '--after', f('after.json'), '--targets', f('targets.json'), '--pr-body-out', f('body.md'), '--cwd', dir];
      const ok = await gateMain(args, {}, { logger: quiet, lstatImpl: async () => stat('file') });
      assert.equal(ok.ok, true, ok.reason);
      const bad = await gateMain(args, {}, { logger: quiet, lstatImpl: async () => stat('link', 0o120777) });
      assert.equal(bad.ok, false);
      assert.match(bad.reason, /symlink/);
      assert.equal(bad.prBody, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI dry-run execution', () => {
  test('select-coverage-targets + all gate modes run end-to-end offline', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'layer2-'));
    try {
      const f = (n) => path.join(dir, n);
      await writeFile(f('before.json'), JSON.stringify(BEFORE));
      await writeFile(f('after.json'), JSON.stringify(AFTER_GAIN));
      await writeFile(f('same.json'), JSON.stringify(AFTER_SAME));
      await writeFile(f('churn.txt'), CHURN);
      await writeFile(f('ok.porcelain'), '?? src/billing/invoice.test.ts\n M tests/auth/session.test.ts\n');
      await writeFile(f('bad.porcelain'), '?? src/billing/invoice.test.ts\n M src/billing/invoice.ts\n');
      const env = { ...process.env, OPENAI_API_KEY: '' };
      const node = (args) => execFileP(process.execPath, args, { env, cwd: dir });

      const sel = await node([SELECT, '--tier', 'A', '--runtime', 'node', '--coverage-file', f('before.json'), '--churn-file', f('churn.txt'),
        '--claude-md', path.join(ROOT, 'templates', 'CLAUDE.md'), '--out', f('targets.json'), '--openai-usage-out', f('usage.json'), '--dry-run']);
      assert.match(sel.stdout, /source=synthetic/);
      const targets = JSON.parse(await readFile(f('targets.json'), 'utf8'));
      assert.equal(targets.targets.length, 2);
      assert.deepEqual(Object.keys(targets), ['selection_summary', 'targets']);
      assert.equal(JSON.parse(await readFile(f('usage.json'), 'utf8')).model, 'gpt-6.2-sol');

      const g1 = await node([GATE, '--mode', 'files-only', '--test-file-regex', TEST_RE, '--porcelain-file', f('ok.porcelain'), '--files-out', f('touched.txt')]);
      assert.match(g1.stdout, /PASS/);
      assert.equal(await readFile(f('touched.txt'), 'utf8'), 'src/billing/invoice.test.ts\ntests/auth/session.test.ts\n');
      await assert.rejects(node([GATE, '--mode', 'files-only', '--test-file-regex', TEST_RE, '--porcelain-file', f('bad.porcelain')]), (e) => e.code === 1);

      const g3 = await node([GATE, '--mode', 'consecutive-test', '--cmd', `"${process.execPath}" -e "process.exit(0)" --`, '--files-from', f('touched.txt')]);
      assert.match(g3.stdout, /gate 3 .*PASS/);
      await assert.rejects(node([GATE, '--mode', 'consecutive-test', '--cmd', `"${process.execPath}" -e "process.exit(1)" --`, '--files', 'tests/a.test.ts']), (e) => e.code === 1);

      // Gate 4 lstat-checks every touched test file: they must exist as regular files under cwd.
      await mkdir(path.join(dir, 'src', 'billing'), { recursive: true });
      await mkdir(path.join(dir, 'tests', 'auth'), { recursive: true });
      await writeFile(path.join(dir, 'src', 'billing', 'invoice.test.ts'), 'test("x", () => {});\n');
      await writeFile(path.join(dir, 'tests', 'auth', 'session.test.ts'), 'test("y", () => {});\n');
      const common = ['--mode', 'coverage-gain', '--runtime', 'node', '--test-file-regex', TEST_RE, '--porcelain-file', f('ok.porcelain'), '--before', f('before.json'), '--targets', f('targets.json'), '--pr-body-out', f('body.md')];
      const g4 = await node([GATE, ...common, '--after', f('after.json')]);
      assert.match(g4.stdout, /gate 4 .*PASS/);
      assert.ok((await readFile(f('body.md'), 'utf8')).startsWith(PR_MARKER));
      await assert.rejects(node([GATE, ...common, '--after', f('same.json')]), (e) => e.code === 1);
      await assert.rejects(node([GATE, '--mode', 'bogus']), (e) => e.code === 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
