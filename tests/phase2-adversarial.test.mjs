import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  checkCoverageGainGate,
  checkFilesOnly,
  expandTestCommand,
} from '../scripts/check-coverage-gain.mjs';
import { upsertIssueComment } from '../scripts/lib/github-comment.mjs';

const testPattern = '^tests/.*\\.test\\.mjs$';
const target = 'src/rates.mjs';
const report = (covered, total) => ({
  total: { lines: { covered, total, pct: total ? (covered / total) * 100 : 100 } },
  [target]: { lines: { covered, total, pct: total ? (covered / total) * 100 : 100 } },
});

test('Gate 1 preserves the actual name of a UTF-8 test file from git porcelain octal escapes', () => {
  const status = String.raw`?? "tests/caf\303\251.test.mjs"` + '\n';
  const result = checkFilesOnly(status, testPattern);

  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.testFiles, ['tests/café.test.mjs']);
});

test('Gate 3 preserves a literal dollar in the selected filename', () => {
  const file = 'tests/report-$&.test.mjs';

  assert.deepEqual(expandTestCommand('node --test {file}', [file]), [
    "node --test 'tests/report-$&.test.mjs'",
  ]);
});

test('Gate 4 requires more covered lines in the same target and rejects shrinking denominators', () => {
  const gate = (after) =>
    checkCoverageGainGate({
      porcelainText: '?? tests/rates.test.mjs\n',
      testFileRegex: testPattern,
      before: report(4, 10),
      after,
      selection: { targets: [{ source_file: target }] },
    });

  assert.equal(gate(report(5, 10)).ok, true);
  assert.equal(gate(report(4, 5)).ok, false, 'fewer measured lines with equal covered lines is not a gain');
  assert.equal(gate(report(3, 5)).ok, false, 'fewer covered lines is a regression even if pct rose');
});

test('upsertIssueComment ignores quoted inline markers in middle of user comments and matches line-1 marker', async () => {
  const patchedIds = [];
  const res = await upsertIssueComment({
    owner: 'org',
    repo: 'app',
    issueNumber: 5,
    marker: '<!-- ai-dual-review -->',
    body: 'Fresh review',
    token: 'tok',
    fetchImpl: async (url, init = {}) => {
      if (!init.method || init.method === 'GET') {
        return Response.json([
          { id: 101, body: 'Why did <!-- ai-dual-review --> flag this line?' },
          { id: 202, body: '<!-- ai-dual-review -->\n## Previous AI Review' },
        ]);
      }
      if (init.method === 'PATCH') {
        patchedIds.push(url);
        return Response.json({ id: 202, html_url: 'https://github.com/org/app/issues/5#issuecomment-202' });
      }
      throw new Error(`Unexpected method ${init.method}`);
    },
  });
  assert.equal(res.action, 'updated');
  assert.equal(res.commentId, 202);
  assert.equal(patchedIds.length, 1);
  assert.match(patchedIds[0], /\/comments\/202$/);
});

test('Layer 1 and Layer 2 workflows isolate Claude settings (--setting-sources user) and pin job.workflow_sha', async () => {
  const wf1 = await readFile(new URL('../.github/workflows/layer1-pr-review.yml', import.meta.url), 'utf8');
  const wf2 = await readFile(new URL('../.github/workflows/layer2-nightly-tests.yml', import.meta.url), 'utf8');
  assert.match(wf1, /--setting-sources\s+user/);
  assert.match(wf2, /--setting-sources\s+user/);
  assert.match(wf1, /job\.workflow_sha/);
  assert.match(wf2, /job\.workflow_sha/);
  assert.equal(/--add-dir\s+\/tmp\/ai-work\b/.test(wf2), false, 'Layer 2 must not expose gate verifier dir /tmp/ai-work to Claude');
});
