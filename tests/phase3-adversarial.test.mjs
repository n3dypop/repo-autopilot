import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  publishWeeklyAuditIssue,
  runLayer3Audit,
  verifyDocOnlyChanges,
  weeklyIssueMarker,
} from '../scripts/run-layer3-audit.mjs';
import { runLayer4Verify, runMechanicalGate } from '../scripts/run-layer4-verify.mjs';
import { MAX_COMMENT_CHARS } from '../scripts/lib/github-comment.mjs';

const quiet = { log() {}, warn() {}, error() {} };
const issueOptions = { owner: 'example', repo: 'app', token: 'fixture', logger: quiet };
const week = '2026-48';
const audit = {
  executive_summary: 'One documentation issue.',
  overall_health: 'attention_needed',
  doc_drift_targets: [],
  findings: [
    {
      fingerprint: 'stale-help-text',
      category: 'spec_drift',
      severity: 'low',
      file: 'README.md',
      line: 1,
      title: 'Stale help text',
      description: 'The example flag differs from help.',
      remediation: 'Update the example.',
    },
  ],
};

test('weekly replay retains finding identity at the Issue body limit', async () => {
  const marker = weeklyIssueMarker(week);
  const issues = [{ number: 1, body: (marker + '\n').padEnd(MAX_COMMENT_CHARS, 'x') }];
  const fetchImpl = async (_url, init = {}) => {
    if (!init.method || init.method === 'GET') return Response.json(issues);
    const { body } = JSON.parse(init.body);
    if (init.method === 'PATCH') {
      issues[0].body = body;
      return Response.json(issues[0]);
    }
    assert.equal(init.method, 'POST');
    const issue = { number: issues.length + 1, body };
    issues.push(issue);
    return Response.json(issue, { status: 201 });
  };
  const opts = { ...issueOptions, audit, fetchImpl };
  await publishWeeklyAuditIssue({ ...opts, weekKey: week });
  const replay = await publishWeeklyAuditIssue({ ...opts, weekKey: '2026-49' });
  assert.equal(replay.action, 'none');
});

test('an incomplete weekly scan performs no Issue write', async () => {
  const result = await publishWeeklyAuditIssue({
    ...issueOptions,
    audit,
    weekKey: week,
    maxPages: 1,
    fetchImpl: async (_url, init = {}) => {
      assert.equal(init.method ?? 'GET', 'GET');
      return Response.json([], { headers: { link: '<https://example.invalid/page/2>; rel="next"' } });
    },
  });
  assert.equal(result.action, 'skipped-incomplete-scan');
});

test('Layer 3 resolves S to astra/xhigh and A skips by default', async () => {
  const opts = { context: 'fixture', env: {}, dryRun: true, logger: quiet };
  const s = await runLayer3Audit({ ...opts, tier: 'S', eventName: 'schedule' });
  assert.equal(s.skipped, false);
  assert.equal(s.usageRecord.model, 'gpt-6.2-astra');
  assert.equal(s.tierConfig.openai.reasoningEffort, 'xhigh');
  for (const eventName of ['schedule', 'workflow_dispatch']) {
    assert.equal((await runLayer3Audit({ ...opts, tier: 'A', eventName })).skipped, true);
  }
});

test('a disallowed path invalidates the entire documentation change set', () => {
  for (const line of [
    ' M src/index.js',
    ' M package.json',
    '?? .github/notes.md',
    ' M CLAUDE.md',
    'R  src/index.js -> docs/guide.md',
    '?? docs/../README.md',
  ]) {
    const result = verifyDocOnlyChanges(' M README.md\n' + line + '\n');
    assert.equal(result.ok, false, line);
    assert.deepEqual(result.files, []);
  }
});

test('Layer 4 rejects protected paths, alternate separators, and renames', () => {
  const globs = ['src/auth/**', '**/*.env*', '.github/workflows/**'];
  for (const line of [
    ' M src/auth/nested/login.js',
    ' M app.env.local',
    '?? nested/app.env.local',
    ' M .github/workflows/ci.yml',
    ' M ./src/auth/login.js',
    ' M src\\auth\\login.js',
    'R  src/auth/login.js -> src/login.js',
  ]) {
    assert.equal(runMechanicalGate(line + '\n', globs).ok, false, line);
  }
});

const approval = {
  approved: true,
  risk_level: 'low',
  summary: 'Fixture verdict',
  scope_minimal: true,
  tests_adequate: true,
  blocking_issues: [],
  side_effects: [],
};

async function assertRejected(options, reason) {
  const comments = [];
  const files = new Map();
  const result = await runLayer4Verify({
    tier: 'S',
    repo: 'example/app',
    number: 1,
    testsPassed: true,
    claudeMdText: '',
    porcelainText: ' M src/math.js\n',
    diffText: '',
    mockOpenaiJson: approval,
    filesOut: 'approved-files.txt',
    env: {},
    logger: quiet,
    mkdirImpl: async () => {},
    writeFileImpl: async (file, text) => {
      files.set(file, text);
    },
    fetchImpl: async () => assert.fail('Unexpected network call'),
    upsertIssueCommentImpl: async ({ body }) => {
      comments.push(body);
      return { action: 'created', commentId: 1 };
    },
    ...options,
  });
  assert.equal(result.approved, false);
  assert.match(result.reasons.join('\n'), reason);
  assert.equal(files.get('approved-files.txt') ?? '', '');
  assert.equal(comments.length, 1);
  assert.match(comments[0], /^<!-- ai-label-fix -->\n/);
}

test('Layer 4 rejects each independent verdict failure and posts its reason', async () => {
  await assertRejected({ testsPassed: false }, /test suite did not pass/i);
  await assertRejected({ mockOpenaiJson: { ...approval, approved: false } }, /did not approve/i);
  for (const severity of ['high', 'critical']) {
    const blocking_issues = [{ severity, file: 'src/math.js', line: 1, description: 'Fixture' }];
    await assertRejected({ mockOpenaiJson: { ...approval, blocking_issues } }, /blocking issue/i);
  }
});

test('Layer 4 rejects candidate files omitted from re-audit', async () => {
  const file = 'build/report.js';
  const diffText = [
    'diff --git a/' + file + ' b/' + file,
    '--- a/' + file,
    '+++ b/' + file,
    '@@ -1 +1 @@',
    '-export const count = 1;',
    '+export const count = 2;',
    '',
  ].join('\n');
  await assertRejected({ porcelainText: ' M ' + file + '\n', diffText }, /excluded|omitted|unreviewed/i);
});

test('Layer 4 reports a rejection when change enumeration fails', async () => {
  await assertRejected(
    {
      porcelainText: undefined,
      execImpl: async () => {
        throw new Error('Fixture: git status unavailable');
      },
    },
    /git status|enumerat/i,
  );
});

test('Layer 4 routes rejected candidates to cleanup and gates publication on approval', async () => {
  const workflow = await readFile(new URL('../.github/workflows/layer4-label-fix.yml', import.meta.url), 'utf8');
  assert.match(workflow, /Create fix branch and PR[\s\S]*?if: steps\.verify\.outputs\.approved == 'true'/);
  const cleanup = workflow.slice(workflow.indexOf('- name: Discard rejected changes'));
  assert.match(cleanup, /if: always\(\)[^\n]*steps\.verify\.outputs\.approved != 'true'/);
  assert.match(cleanup, /git restore --staged --worktree \. && git clean -fd\b/);
});
