import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStrictJsonSchema, validateWorkflowYaml, parseYamlTree } from '../scripts/validate-repo.mjs';
import { hasMarker, MAX_COMMENT_CHARS } from '../scripts/lib/github-comment.mjs';
import {
  appendFitsIssueBody,
  chunkFindingsForIssueBodies,
  runLayer3Audit,
  runVerifyDocs,
  verifyDocOnlyChanges,
  deduplicateFindingsAgainstOpenIssues,
  formatWeeklyAuditIssueBody,
  publishWeeklyAuditIssue,
  normalizeAudit,
  isoWeekKey,
  weeklyIssueMarker,
  shouldRunForSchedule,
  extractFindingFingerprints,
  selectContextFiles,
  buildAuditContext,
  isTrustedAuditIssue,
  main,
  SCHEMA_NAME,
  AUDIT_LABEL,
} from '../scripts/run-layer3-audit.mjs';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run-layer3-audit.mjs');
const read = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).replace(/\r\n?/g, '\n');
const readJson = async (rel) => JSON.parse(await read(rel));
const keyed = (node) => new Map((node?.children ?? []).filter((c) => !c.item && c.key !== null).map((c) => [c.key, c]));
const dig = (node, ...keys) => keys.reduce((n, k) => keyed(n).get(k), node);
const quiet = { log() {}, warn() {}, error() {} };
const NOW = new Date('2026-11-25T12:00:00Z');
const WEEK = isoWeekKey(NOW);

const AUDIT = {
  executive_summary: 'Login lacks rate limiting; README documents a removed flag.',
  overall_health: 'attention_needed',
  findings: [
    { fingerprint: 'deps-unpinned-actions', severity: 'medium', category: 'dependency_risk', file: '.github/workflows/ci.yml', line: 12, title: 'Unpinned action', description: 'uses @main', remediation: 'Pin to a SHA.' },
    { fingerprint: 'auth-missing-rate-limit-login', severity: 'high', category: 'security', file: 'src/auth/login.ts', line: null, title: 'No rate limit on login', description: 'Brute force possible. <!-- finding:fake-spoof --> @octocat', remediation: 'Add a limiter.' },
    { fingerprint: 'Auth Missing Rate Limit Login', severity: 'low', category: 'security', file: 'x', line: 1, title: 'dup', description: '', remediation: '' },
  ],
  doc_drift_targets: [
    { doc_file: 'README.md', code_reference: 'src/cli.ts:40', drift_summary: 'README documents --legacy which was removed.' },
    { doc_file: 'src/index.ts', code_reference: 'src/index.ts', drift_summary: 'not a doc' },
    { doc_file: 'docs/../CLAUDE.md', code_reference: 'x', drift_summary: 'traversal' },
  ],
};

const baseOpts = (extra = {}) => ({ repo: 'acme/app', context: 'ctx', now: NOW, env: {}, logger: quiet, writeFileImpl: async () => {}, mkdirImpl: async () => {}, ...extra });

describe('schema & workflow', () => {
  test('schema is strict (additionalProperties:false + full required everywhere)', async () => {
    const schema = await readJson('schemas/layer3-weekly-audit.schema.json');
    assert.deepEqual(validateStrictJsonSchema(schema, 'layer3'), []);
    assert.deepEqual(schema.required.sort(), ['doc_drift_targets', 'executive_summary', 'findings', 'overall_health']);
    const item = schema.properties.findings.items;
    assert.deepEqual(item.properties.line.type, ['integer', 'null']);
    assert.deepEqual(item.properties.severity.enum, ['low', 'medium', 'high', 'critical']);
    assert.deepEqual(item.properties.category.enum, ['security', 'permissions', 'architecture_debt', 'dependency_risk', 'spec_drift']);
    assert.deepEqual(schema.properties.overall_health.enum, ['healthy', 'attention_needed', 'at_risk']);
    assert.equal(SCHEMA_NAME, 'layer3_weekly_audit');
  });

  test('workflow passes validateWorkflowYaml and follows the Layer 3 contract', async () => {
    const yml = await read('.github/workflows/layer3-weekly-audit.yml');
    assert.deepEqual(validateWorkflowYaml(yml, 'layer3-weekly-audit.yml'), []);
    const tree = parseYamlTree(yml);
    const perms = dig(tree, 'permissions');
    assert.deepEqual([...keyed(perms).keys()].sort(), ['contents', 'issues', 'pull-requests']);
    assert.match(yml, /group: layer3-weekly-\$\{\{ github\.repository \}\}\n\s+cancel-in-progress: false/);
    assert.match(yml, /timeout-minutes: 45/);
    assert.match(yml, /if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'/);
    assert.match(yml, /job\.workflow_repository \|\| format\('\{0\}\/repo-autopilot', github\.repository_owner\)/);
    assert.match(yml, /inputs\.autopilot_ref \|\| job\.workflow_sha \|\| 'main'/);
    assert.doesNotMatch(yml, /pull_request_target/);
    assert.doesNotMatch(yml, /GITHUB_WORKSPACE[^\n]*repo-autopilot/);
    // Claude: hardened flags, file tools only, no git, no /tmp/ai-work.
    const claude = yml.slice(yml.indexOf('claude -p'), yml.indexOf('claude-raw.json'));
    for (const flag of ['--setting-sources user', '--permission-mode dontAsk', '--no-session-persistence', '--output-format json', '--max-turns', '--max-budget-usd',
      '--tools "Read,Grep,Glob,Edit,Write"', '--allowedTools "Read,Grep,Glob,Edit(README.md),Edit(CHANGELOG.md),Edit(docs/**),Write(README.md),Write(CHANGELOG.md),Write(docs/**)"','< /tmp/ai-work/claude-doc-prompt.md']) {
      assert.ok(claude.includes(flag), `missing ${flag}`);
    }
    // `\bgit` would still match `.git` (dot is a non-word char), so exclude a preceding dot explicitly.
    assert.doesNotMatch(claude, /--add-dir|Bash|(?<!\.)\bgit\b/);
    assert.match(claude, /Edit\(\.git\/\*\*\)/);
    assert.match(yml, /--phase audit/);
    assert.match(yml, /--phase verify-docs/);
    assert.match(yml, /ai\/doc-sync-\$\{RUN_ID\}/);
    assert.match(yml, /gh pr create[^\n]*--draft/);
    assert.match(yml, /if: always\(\)\n[\s\S]*cost-tracker\.mjs[\s\S]*--layer layer3/);
  });

  test('compatible with templates/child-workflows/ai-qa-schedules.yml caller', async () => {
    const caller = await read('templates/child-workflows/ai-qa-schedules.yml');
    const called = parseYamlTree(await read('.github/workflows/layer3-weekly-audit.yml'));
    const job = dig(parseYamlTree(caller), 'jobs', 'weekly-audit');
    assert.ok(job, 'caller weekly-audit job');
    const withKeys = [...keyed(dig(job, 'with')).keys()];
    const inputs = keyed(dig(called, 'on', 'workflow_call', 'inputs'));
    for (const k of withKeys) assert.ok(inputs.has(k), `called workflow must accept input ${k}`);
    for (const [k, node] of inputs) {
      const required = keyed(node).get('required')?.value === 'true';
      if (required) assert.ok(withKeys.includes(k), `caller must pass required input ${k}`);
    }
    assert.ok(inputs.has('autopilot_ref'));
    const secrets = keyed(dig(called, 'on', 'workflow_call', 'secrets'));
    assert.deepEqual([...secrets.keys()].sort(), ['ANTHROPIC_API_KEY', 'AUTOPILOT_PAT', 'COST_WEBHOOK_TOKEN', 'COST_WEBHOOK_URL', 'OPENAI_API_KEY']);
    const callerPerms = keyed(dig(job, 'permissions'));
    for (const [k, node] of keyed(dig(called, 'permissions'))) {
      assert.equal(callerPerms.get(k)?.value, node.value, `caller must grant ${k}: ${node.value}`);
    }
  });
});

describe('REQ-017: layer3 Claude CLI pin', () => {
  test('installs a pinned @anthropic-ai/claude-code version', async () => {
    const yml = await read('.github/workflows/layer3-weekly-audit.yml');
    assert.deepEqual(validateWorkflowYaml(yml, 'layer3-weekly-audit.yml'), []);
    assert.match(yml, /CLAUDE_CODE_VERSION: '2\.1\.330'/);
    assert.match(yml, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/);
    assert.doesNotMatch(yml, /npm install -g @anthropic-ai\/claude-code\s*$/m);
  });
});

describe('REQ-020: offline dry-run, context expansion, authenticated dedup', () => {
  test('--dry-run never calls OpenAI even when OPENAI_API_KEY is present', async () => {
    const r = await runLayer3Audit(baseOpts({
      tier: 'S', dryRun: true, env: { OPENAI_API_KEY: 'k' },
      callResponsesApiImpl: async () => { throw new Error('must not call OpenAI in dry-run'); },
    }));
    assert.equal(r.source, 'synthetic');
  });

  test('selectContextFiles includes nested manifests, child contracts, critical globs and entrypoints in priority order', () => {
    const tracked = [
      'package.json', 'agent/package.json', 'wrangler.toml', 'worker/wrangler.jsonc', '.github/autopilot/CLAUDE.md', '.github/autopilot/PRODUCT.md',
      '.github/dependabot.yml', 'README.md', 'agent/src/providers/codex.ts', 'src/util/auth-helper.ts', 'src/index.ts', 'src/other.ts',
    ];
    const r = selectContextFiles(tracked, { securityCriticalGlobs: ['agent/src/providers/**'] });
    for (const f of ['package.json', 'agent/package.json', 'wrangler.toml', 'worker/wrangler.jsonc', '.github/autopilot/CLAUDE.md', '.github/autopilot/PRODUCT.md', '.github/dependabot.yml']) {
      assert.ok(r.config.includes(f), `${f} should be config`);
    }
    assert.deepEqual(r.docs, ['README.md']);
    assert.deepEqual(r.critical, ['agent/src/providers/codex.ts']);
    assert.deepEqual(r.security, ['src/util/auth-helper.ts']);
    assert.deepEqual(r.entrypoints, ['src/index.ts']);
    assert.deepEqual(selectContextFiles(['src/auth/a.ts']).critical, []);
  });

  test('buildAuditContext prefers .github/autopilot/CLAUDE.md and orders critical paths ahead of heuristics', async () => {
    const files = new Map([
      ['.github/autopilot/CLAUDE.md', '```autopilot\nsecurity_critical_paths:\n  - "agent/src/providers/**"\n```\n'],
      ['CLAUDE.md', 'ROOT FALLBACK'],
    ]);
    const tracked = ['src/auth/a.ts', 'agent/src/providers/codex.ts', '.github/autopilot/CLAUDE.md', 'CLAUDE.md', 'src/main.ts'];
    const execImpl = async (_c, args) => (args[0] === 'ls-files' ? `${tracked.join('\0')}\0` : '');
    const ctx = await buildAuditContext({
      cwd: '/w', repo: 'acme/app', tier: 'S', execImpl,
      readFileImpl: async (p) => files.get(path.relative(path.resolve('/w'), path.resolve(p)).split(path.sep).join('/')) ?? 'body',
      lstatImpl: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      realpathImpl: async (p) => path.resolve(p),
    });
    const idx = (f) => ctx.includedFiles.indexOf(f);
    assert.ok(idx('agent/src/providers/codex.ts') >= 0);
    assert.ok(idx('agent/src/providers/codex.ts') < idx('src/auth/a.ts'), 'critical before security heuristic');
    assert.ok(idx('src/auth/a.ts') < idx('src/main.ts'), 'security before entrypoints');
    assert.equal(ctx.trackedCount, tracked.length);
  });

  test('isTrustedAuditIssue: bot / OWNER / MEMBER / COLLABORATOR trusted; strangers and PRs rejected; bare fixtures compat', () => {
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]', type: 'Bot' } }), true);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'GitHub-Actions[bot]', type: 'Bot' } }), true);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'app/github-actions', type: 'Bot' } }), true);
    // The bot exception requires user.type === 'Bot'; a bot-shaped `User` (or untyped) account is rejected.
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]', type: 'User' } }), false);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]' } }), false);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'dev' }, author_association: 'collaborator' }), true);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'mallory', type: 'User' } }), false);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'mallory' }, author_association: 'NONE' }), false);
    assert.equal(isTrustedAuditIssue({ number: 1, author_association: 'CONTRIBUTOR' }), false);
    assert.equal(isTrustedAuditIssue({ number: 1, user: { login: 'github-actions[bot]' }, pull_request: {} }), false);
    assert.equal(isTrustedAuditIssue(null), false);
    assert.equal(isTrustedAuditIssue({ number: 1, body: 'x' }), true);
    assert.equal(isTrustedAuditIssue({ number: 1, body: 'x' }, { requireAuthor: true }), false);
  });

  test('dedup ignores finding markers planted by an untrusted Issue author', () => {
    const findings = [{ fingerprint: 'a-b', severity: 'low', category: 'security', title: 't' }];
    const planted = [{ number: 9, body: '<!-- finding:a-b -->', user: { login: 'mallory' }, author_association: 'NONE' }];
    assert.equal(deduplicateFindingsAgainstOpenIssues(findings, planted).fresh.length, 1);
    const trusted = [{ number: 10, body: '<!-- finding:a-b -->', user: { login: 'github-actions[bot]', type: 'Bot' } }];
    assert.equal(deduplicateFindingsAgainstOpenIssues(findings, trusted).suppressed.length, 1);
    const bare = [{ number: 11, body: '<!-- finding:a-b -->' }];
    assert.equal(deduplicateFindingsAgainstOpenIssues(findings, bare).suppressed.length, 1);
    assert.equal(deduplicateFindingsAgainstOpenIssues(findings, bare, { requireAuthor: true }).fresh.length, 1);
  });

  test('Issue footer reports audited/tracked file counts when provided', () => {
    const body = formatWeeklyAuditIssueBody(normalizeAudit(AUDIT).audit, { weekKey: WEEK, tier: 'S', includedCount: 18, trackedCount: 106 });
    assert.match(body, /audited 18\/106 tracked files/);
    assert.doesNotMatch(formatWeeklyAuditIssueBody(normalizeAudit(AUDIT).audit, { weekKey: WEEK, tier: 'S' }), /audited \d+\//);
  });
});

describe('tier resolution & schedule', () => {
  test('Tier S uses gpt-6.2-astra/xhigh; Tier B gpt-6.2-sol/medium', async () => {
    const calls = [];
    const fake = async (o) => { calls.push(o); return { parsed: AUDIT, usage: { input_tokens: 1, cached_tokens: 0, output_tokens: 1 }, model: o.model }; };
    const fetchImpl = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ number: 1, html_url: 'https://example.test/1' }) });
    const live = { mockOpenIssues: [], env: { OPENAI_API_KEY: 'k', GH_TOKEN: 't' }, fetchImpl, callResponsesApiImpl: fake };
    await runLayer3Audit(baseOpts({ tier: 'S', ...live }));
    await runLayer3Audit(baseOpts({ tier: 'B', eventName: 'workflow_dispatch', ...live }));
    assert.equal(calls[0].model, 'gpt-6.2-astra');
    assert.equal(calls[0].reasoningEffort, 'xhigh');
    assert.equal(calls[0].schemaName, 'layer3_weekly_audit');
    assert.equal(calls[1].model, 'gpt-6.2-sol');
    assert.equal(calls[1].reasoningEffort, 'medium');
    for (const c of calls) { assert.ok(!('temperature' in c)); assert.ok(!('top_p' in c)); }
  });

  test('Tier A is disabled: skipped with zero usage and no OpenAI call', async () => {
    const written = {};
    const r = await runLayer3Audit(baseOpts({
      tier: 'A', out: '/o/audit.json', openaiUsageOut: '/o/usage.json',
      writeFileImpl: async (p, t) => { written[p] = t; },
      callResponsesApiImpl: async () => { throw new Error('must not call OpenAI'); },
    }));
    assert.equal(r.skipped, true);
    assert.match(r.reason, /disabled for tier A/);
    assert.equal(r.audit.doc_drift_targets.length, 0);
    assert.equal(JSON.parse(written['/o/usage.json']).input_tokens, 0);
  });

  test('monthly Tier B schedule only runs in the first week; dispatch always runs', () => {
    assert.equal(shouldRunForSchedule('monthly', { eventName: 'schedule', now: new Date('2026-11-01T19:00:00Z') }), true);
    assert.equal(shouldRunForSchedule('monthly', { eventName: 'schedule', now: NOW }), false);
    assert.equal(shouldRunForSchedule('monthly', { eventName: 'workflow_dispatch', now: NOW }), true);
    assert.equal(shouldRunForSchedule('weekly', { eventName: 'schedule', now: NOW }), true);
  });

  test('isoWeekKey follows ISO-8601', () => {
    assert.equal(isoWeekKey(new Date('2021-01-03T00:00:00Z')), '2020-53');
    assert.equal(isoWeekKey(new Date('2026-01-01T00:00:00Z')), '2026-01');
    assert.equal(WEEK, '2026-48');
  });
});

describe('normalization & dedup', () => {
  test('normalizeAudit slugs, dedups, sorts and drops non-doc drift targets', () => {
    const { audit, dropped } = normalizeAudit(AUDIT);
    assert.deepEqual(audit.findings.map((f) => f.fingerprint), ['auth-missing-rate-limit-login', 'deps-unpinned-actions']);
    assert.deepEqual(audit.doc_drift_targets.map((t) => t.doc_file), ['README.md']);
    assert.equal(dropped.length, 3);
  });

  test('findings already in an open Issue are suppressed', () => {
    const { audit } = normalizeAudit(AUDIT);
    const open = [
      { number: 7, body: '<!-- ai-weekly-audit:2026-47 -->\n### x\n<!-- finding:auth-missing-rate-limit-login -->' },
      { number: 9, pull_request: {}, body: '<!-- finding:deps-unpinned-actions -->' },
    ];
    const { fresh, suppressed } = deduplicateFindingsAgainstOpenIssues(audit.findings, open);
    assert.deepEqual(fresh.map((f) => f.fingerprint), ['deps-unpinned-actions']);
    assert.deepEqual(suppressed.map((f) => [f.fingerprint, f.issue_number]), [['auth-missing-rate-limit-login', 7]]);
  });

  test('issue body: week marker on line 1, finding markers, spoofed markers neutralized', () => {
    const { audit } = normalizeAudit(AUDIT);
    const body = formatWeeklyAuditIssueBody(audit, { weekKey: WEEK, tier: 'S', model: 'gpt-6.2-astra', reasoningEffort: 'xhigh' });
    assert.equal(body.split('\n')[0], weeklyIssueMarker(WEEK));
    assert.ok(hasMarker(body, weeklyIssueMarker(WEEK)));
    assert.deepEqual(extractFindingFingerprints(body).sort(), ['auth-missing-rate-limit-login', 'deps-unpinned-actions']);
    assert.ok(body.indexOf('auth-missing') < body.indexOf('deps-unpinned'), 'highest severity first');
    assert.doesNotMatch(body, /@octocat/);
  });

  test('publish: all findings already open -> no Issue; incomplete scan -> skipped', async () => {
    const { audit } = normalizeAudit(AUDIT);
    const open = [{ number: 3, body: '<!-- finding:auth-missing-rate-limit-login -->\n<!-- finding:deps-unpinned-actions -->' }];
    const none = await publishWeeklyAuditIssue({ audit, weekKey: WEEK, dryRun: true, mockOpenIssues: open, logger: quiet });
    assert.equal(none.action, 'none');

    const fetchImpl = async () => new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: i + 1, body: '' }))), { status: 200 });
    let posted = false;
    const skipped = await publishWeeklyAuditIssue({
      audit, weekKey: WEEK, owner: 'acme', repo: 'app', token: 't', maxPages: 1, logger: quiet,
      fetchImpl: async (url, init) => { if (init?.method === 'POST') posted = true; return fetchImpl(url, init); },
    });
    assert.equal(skipped.action, 'skipped-incomplete-scan');
    assert.equal(posted, false);
  });

  test('publish: findOpenIssueByMarker INCOMPLETE_SCAN is caught', async () => {
    const { audit } = normalizeAudit(AUDIT);
    const r = await publishWeeklyAuditIssue({
      audit, weekKey: WEEK, owner: 'acme', repo: 'app', token: 't', logger: quiet,
      fetchImpl: async () => new Response('[]', { status: 200 }),
      findOpenIssueByMarkerImpl: async () => { throw Object.assign(new Error('x'), { code: 'INCOMPLETE_SCAN' }); },
    });
    assert.equal(r.action, 'skipped-incomplete-scan');
  });

  test('publish: creates a labelled Issue, or updates the current week Issue by appending', async () => {
    const { audit } = normalizeAudit(AUDIT);
    const reqs = [];
    const mk = (existing) => async (url, init = {}) => {
      reqs.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
      if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify(existing ? [existing] : []), { status: 200 });
      return new Response(JSON.stringify({ number: existing?.number ?? 42, html_url: 'u' }), { status: 201 });
    };
    const created = await publishWeeklyAuditIssue({ audit, weekKey: WEEK, owner: 'acme', repo: 'app', token: 't', logger: quiet, fetchImpl: mk(null) });
    assert.equal(created.action, 'created');
    const post = reqs.find((r) => r.method === 'POST');
    assert.deepEqual(post.body.labels, [AUDIT_LABEL]);
    assert.ok(post.body.body.startsWith(weeklyIssueMarker(WEEK)));

    reqs.length = 0;
    const existing = { number: 5, body: `${weeklyIssueMarker(WEEK)}\nold\n<!-- finding:auth-missing-rate-limit-login -->` };
    const updated = await publishWeeklyAuditIssue({ audit, weekKey: WEEK, owner: 'acme', repo: 'app', token: 't', logger: quiet, fetchImpl: mk(existing) });
    assert.equal(updated.action, 'updated');
    assert.deepEqual(updated.fresh.map((f) => f.fingerprint), ['deps-unpinned-actions']);
    const patch = reqs.find((r) => r.method === 'PATCH');
    assert.match(patch.url, /\/issues\/5$/);
    assert.ok(patch.body.body.startsWith(`${weeklyIssueMarker(WEEK)}\nold`));
    assert.deepEqual(extractFindingFingerprints(patch.body.body).sort(), ['auth-missing-rate-limit-login', 'deps-unpinned-actions']);
  });
});

describe('doc-only gate', () => {
  test('accepts README.md and docs/guide.md', () => {
    const r = verifyDocOnlyChanges(' M README.md\n?? docs/guide.md\n M docs/api/ref.mdx\n');
    assert.equal(r.ok, true);
    assert.deepEqual(r.files, ['README.md', 'docs/guide.md', 'docs/api/ref.mdx']);
  });

  test('rejects src/index.ts, CLAUDE.md, traversal, deletions and renames', () => {
    for (const bad of [' M src/index.ts', ' M CLAUDE.md', '?? docs/../src/a.md', ' D docs/old.md', 'R  docs/a.md -> docs/b.md', '?? docs/x.txt', '?? readme.md']) {
      const r = verifyDocOnlyChanges(` M README.md\n${bad}\n`);
      assert.equal(r.ok, false, bad);
      assert.deepEqual(r.files, []);
    }
    assert.equal(verifyDocOnlyChanges(['README.md', 'src/index.ts']).ok, false);
    assert.deepEqual(verifyDocOnlyChanges(''), { ok: true, files: [], violations: [], reason: 'no changes' });
  });

  test('runVerifyDocs rejects symlinked doc paths and writes PR body when valid', async () => {
    const written = {};
    const io = { writeFileImpl: async (p, t) => { written[p] = t; }, mkdirImpl: async () => {}, readFileImpl: async () => JSON.stringify(normalizeAudit(AUDIT).audit) };
    const link = await runVerifyDocs({ ...io, porcelainText: ' M README.md\n', lstatImpl: async () => ({ isFile: () => false }) });
    assert.equal(link.ok, false);
    const ok = await runVerifyDocs({ ...io, porcelainText: ' M README.md\n', auditPath: '/a.json', filesOut: '/f.txt', prBodyOut: '/b.md', lstatImpl: async () => ({ isFile: () => true }) });
    assert.equal(ok.ok, true);
    assert.equal(written['/f.txt'], 'README.md\n');
    assert.match(written['/b.md'], /^<!-- ai-doc-sync -->/);
    assert.match(written['/b.md'], /--legacy/);
  });
});

describe('context & CLI', () => {
  test('selectContextFiles excludes secrets/lockfiles and picks config, docs, security files', () => {
    const r = selectContextFiles(['.env', 'certs/server.pem', 'package-lock.json', 'package.json', '.github/workflows/ci.yml', 'README.md', 'docs/a.md', 'src/auth/login.ts', 'src/util.ts']);
    assert.deepEqual(r.config, ['package.json', '.github/workflows/ci.yml']);
    assert.deepEqual(r.docs, ['README.md', 'docs/a.md']);
    assert.deepEqual(r.security, ['src/auth/login.ts']);
  });

  test('buildAuditContext uses injected git + fs', async () => {
    const execImpl = async (_c, args) => (args[0] === 'ls-files' ? 'README.md\0src/auth/a.ts\0.env\0' : 'abc123 2026-11-20 fix login');
    const ctx = await buildAuditContext({
      cwd: '/w', repo: 'acme/app', tier: 'S', execImpl,
      readFileImpl: async (p) => `content of ${path.basename(p)}`,
      lstatImpl: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      realpathImpl: async (p) => path.resolve(p),
    });
    assert.deepEqual(ctx.includedFiles, ['README.md', 'src/auth/a.ts']);
    assert.match(ctx.input, /fix login/);
    assert.doesNotMatch(ctx.input, /content of \.env/);
  });

  test('buildAuditContext rejects tracked symlinks and paths resolving outside the workspace', async () => {
    const execImpl = async (_c, args) => (args[0] === 'ls-files' ? 'README.md\0docs/link.md\0src/auth/escape.ts\0' : '');
    const reads = [];
    const ctx = await buildAuditContext({
      cwd: '/w', repo: 'acme/app', tier: 'S', execImpl,
      readFileImpl: async (p) => { reads.push(path.basename(p)); return `content of ${path.basename(p)}`; },
      lstatImpl: async (p) => ({ isSymbolicLink: () => p.endsWith('link.md'), isFile: () => !p.endsWith('link.md') }),
      realpathImpl: async (p) => (p.endsWith('escape.ts') ? path.resolve('/etc/passwd') : path.resolve(p)),
    });
    assert.deepEqual(ctx.includedFiles, ['README.md']);
    assert.deepEqual(reads, ['README.md']);
  });

  test('CLI --dry-run (synthetic + mocked) writes outputs without API keys', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'l3-'));
    try {
      const env = { ...process.env, OPENAI_API_KEY: '', GH_TOKEN: '', GITHUB_TOKEN: '', GITHUB_OUTPUT: '' };
      const common = ['--workspace', ROOT, '--out', path.join(dir, 'audit.json'), '--openai-usage-out', path.join(dir, 'usage.json'),
        '--claude-prompt-out', path.join(dir, 'prompt.md'), '--issue-body-out', path.join(dir, 'issue.md'), '--github-output', path.join(dir, 'gh.txt')];
      const { stdout } = await execFileP(process.execPath, [SCRIPT, '--phase', 'audit', '--tier', 'S', '--dry-run', ...common], { env });
      assert.match(stdout, /source=synthetic/);
      assert.match(await readFile(path.join(dir, 'gh.txt'), 'utf8'), /run=true\ndoc_drift_count=0\nissue_action=none/);

      await writeFile(path.join(dir, 'mock.json'), JSON.stringify(AUDIT));
      await writeFile(path.join(dir, 'issues.json'), JSON.stringify([{ number: 7, body: '<!-- finding:deps-unpinned-actions -->' }]));
      await rm(path.join(dir, 'gh.txt'));
      const r2 = await execFileP(process.execPath, [SCRIPT, '--phase', 'audit', '--tier', 'B', '--dry-run', '--event-name', 'workflow_dispatch',
        '--mock-openai-json', path.join(dir, 'mock.json'), '--mock-open-issues-json', path.join(dir, 'issues.json'), ...common], { env });
      assert.match(r2.stdout, /net_new=1 suppressed=1 issue=dry-run/);
      assert.match(await readFile(path.join(dir, 'gh.txt'), 'utf8'), /doc_drift_count=1/);
      assert.match(await readFile(path.join(dir, 'prompt.md'), 'utf8'), /README\.md[\s\S]*--legacy/);
      const issue = await readFile(path.join(dir, 'issue.md'), 'utf8');
      assert.deepEqual(extractFindingFingerprints(issue), ['auth-missing-rate-limit-login']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('main rejects bad --tier and --phase', async () => {
    await assert.rejects(main(['--phase', 'audit', '--tier', 'Z'], {}, quiet), /--tier/);
    await assert.rejects(main(['--phase', 'nope'], {}, quiet), /--phase/);
  });
});

describe('REQ-010 fixes: weekly Issue capacity and doc-sync tool scoping', () => {
  const finding = (fp) => ({ fingerprint: fp, category: 'spec_drift', severity: 'low', file: 'README.md', line: 1, title: fp, description: 'd', remediation: 'r' });
  const audit = { executive_summary: 's', overall_health: 'attention_needed', doc_drift_targets: [], findings: [finding('alpha-one')] };

  test('appendFitsIssueBody is false when appending would truncate a finding marker', () => {
    const marker = weeklyIssueMarker('2026-48');
    assert.equal(appendFitsIssueBody(`${marker}\nsmall`, [finding('alpha-one')], { weekKey: '2026-48' }), true);
    assert.equal(appendFitsIssueBody(`${marker}\n`.padEnd(MAX_COMMENT_CHARS, 'x'), [finding('alpha-one')], { weekKey: '2026-48' }), false);
  });

  test('a full weekly Issue gets a Cont. overflow Issue carrying the finding marker', async () => {
    const marker = weeklyIssueMarker('2026-48');
    const issues = [{ number: 1, body: `${marker}\n`.padEnd(MAX_COMMENT_CHARS, 'x') }];
    const methods = [];
    const fetchImpl = async (_url, init = {}) => {
      methods.push(init.method ?? 'GET');
      if (!init.method || init.method === 'GET') return Response.json(issues);
      const parsed = JSON.parse(init.body);
      const issue = { number: issues.length + 1, body: parsed.body, title: parsed.title };
      issues.push(issue);
      return Response.json(issue, { status: 201 });
    };
    const res = await publishWeeklyAuditIssue({ owner: 'o', repo: 'r', token: 't', audit, weekKey: '2026-48', fetchImpl, logger: quiet });
    assert.equal(res.action, 'created');
    assert.equal(res.overflow, true);
    assert.ok(!methods.includes('PATCH'));
    assert.match(issues[1].title, /^\[Weekly AI Audit 2026-48 — Cont\.\]/);
    assert.deepEqual(extractFindingFingerprints(issues[1].body), ['alpha-one']);
  });

  test('many large findings are split across Issues without losing any marker', () => {
    const big = Array.from({ length: 12 }, (_, i) => ({ ...finding(`big-${i}`), description: 'y'.repeat(10000) }));
    const chunks = chunkFindingsForIssueBodies({ ...audit, findings: big }, big, { weekKey: '2026-48' });
    assert.ok(chunks.length > 1);
    assert.equal(chunks.flat().length, big.length);
    for (const chunk of chunks) {
      const body = formatWeeklyAuditIssueBody(audit, { weekKey: '2026-48', findings: chunk });
      assert.ok(body.length <= MAX_COMMENT_CHARS);
      assert.deepEqual(extractFindingFingerprints(body).sort(), chunk.map((f) => f.fingerprint).sort());
    }
  });

  test('workflow scopes Claude to doc paths, denies /tmp, and checks new ignored files', async () => {
    const wf = await readFile(new URL('../.github/workflows/layer3-weekly-audit.yml', import.meta.url), 'utf8');
    assert.match(wf, /--allowedTools "Read,Grep,Glob,Edit\(README\.md\),Edit\(CHANGELOG\.md\),Edit\(docs\/\*\*\),Write\(README\.md\),Write\(CHANGELOG\.md\),Write\(docs\/\*\*\)"/);
    assert.match(wf, /--disallowedTools "Read\(\/tmp\/\*\),Edit\(\/tmp\/\*\),Write\(\/tmp\/\*\)/);
    assert.match(wf, /git status --porcelain --ignored=matching -uall[^\n]*> \/tmp\/ai-work\/ignored-before\.txt/);
    assert.ok(wf.indexOf('ignored-before.txt') < wf.indexOf('claude -p'));
    assert.match(wf, /ignored-after\.txt/);
  });
});
