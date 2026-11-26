// REQ-015: Phase 5 release-audit regression suite (one describe block per release fix).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recordWorkflowCost } from '../scripts/lib/cost-tracker.mjs';
import { buildAuditContext } from '../scripts/run-layer3-audit.mjs';
import { runMonthlyCostReport, fetchMonthlyCostData } from '../scripts/run-monthly-cost-report.mjs';
import { shouldRunLayer2ForSchedule } from '../scripts/select-coverage-targets.mjs';
import { shouldRunLayer5ForSchedule } from '../scripts/run-layer5-product.mjs';
import { validateRepo, checkReleaseInventory, REQUIRED_RELEASE_FILES } from '../scripts/validate-repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const PRICING = JSON.parse(await read('config/pricing.json'));
const SILENT = { log() {}, warn() {} };
const roundUsd = (n) => Math.round(n * 1e6) / 1e6;
const utc = (y, m, d) => new Date(Date.UTC(y, m - 1, d, 3, 0, 0));

// ---------------------------------------------------------------------------
// Fix 1: child command steps cannot write workflow-command files
// ---------------------------------------------------------------------------

const WORKFLOW_COMMAND_FILES = ['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STATE'];
const CHILD_EXEC_RE = /-c\s+"\$\{?(INSTALL|TEST|TEST_SINGLE|TYPECHECK|COVERAGE)_CMD\b|\bclaude -p\b/;

/** Split a workflow into `      - name:` step blocks. */
function steps(yml) {
  return yml.replace(/\r\n?/g, '\n').split(/\n(?= {6}- )/).filter((s) => /^ {6}- /.test(s));
}

function stepEnvDisablesCommandFiles(step) {
  return WORKFLOW_COMMAND_FILES.every((k) => new RegExp(`^ {10}${k}: /dev/null\\s*$`, 'm').test(step));
}

function stepWrapsChildCommands(step) {
  const def = step.match(/CHILD_ENV=\(([^)]*)\)/);
  if (!def || !WORKFLOW_COMMAND_FILES.every((k) => def[1].includes(`${k}=/dev/null`))) return false;
  const execLines = step.split('\n').filter((l) => /-c\s+"\$\{?[A-Z_]+_CMD/.test(l));
  return execLines.length > 0 && execLines.every((l) => l.includes('"${CHILD_ENV[@]}"'));
}

describe('fix 1: GITHUB_ENV/PATH/OUTPUT/STATE are /dev/null for child command steps', () => {
  for (const file of ['layer2-nightly-tests.yml', 'layer4-label-fix.yml', 'layer5-prototype.yml']) {
    test(file, async () => {
      const yml = await read(`.github/workflows/${file}`);
      const childSteps = steps(yml).filter((s) => CHILD_EXEC_RE.test(s));
      assert.ok(childSteps.length >= 2, `${file}: expected install + Claude child-command steps`);
      assert.ok(childSteps.some((s) => /\bclaude -p\b/.test(s)), `${file}: Claude step not detected`);
      for (const s of childSteps) {
        const name = (s.match(/name:\s*(.+)/) ?? [])[1] ?? '(unnamed)';
        assert.ok(stepEnvDisablesCommandFiles(s) || stepWrapsChildCommands(s), `${file}: step "${name}" runs child commands with writable workflow-command files`);
      }
      // The Claude step (its Bash tool runs child commands) must override at step-env level.
      for (const s of childSteps.filter((x) => /\bclaude -p\b/.test(x))) assert.ok(stepEnvDisablesCommandFiles(s));
    });
  }

  test('detector rejects a step that runs INSTALL_CMD without overrides', () => {
    const bad = '      - name: Install\n        env:\n          INSTALL_CMD: x\n        run: bash -c "$INSTALL_CMD"\n';
    assert.ok(CHILD_EXEC_RE.test(bad));
    assert.equal(stepEnvDisablesCommandFiles(bad) || stepWrapsChildCommands(bad), false);
  });
});

// ---------------------------------------------------------------------------
// REQ-017: two-job privilege separation (Layers 2, 4, 5 prototype) + Claude CLI hardening
// ---------------------------------------------------------------------------

/** Split a workflow into `  <job-id>:` blocks under `jobs:` (2-space indented job keys). */
function jobBlocks(yml) {
  const text = yml.replace(/\r\n?/g, '\n');
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const out = new Map();
  const re = /^ {2}([A-Za-z0-9_-]+):\n/gm;
  const marks = [...body.matchAll(re)];
  marks.forEach((m, i) => out.set(m[1], body.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : body.length)));
  return out;
}

function jobPermissions(block) {
  const m = block.match(/^ {4}permissions:\n((?: {6}[a-z-]+: [a-z]+\n)+)/m);
  if (!m) return null;
  return Object.fromEntries(m[1].trim().split('\n').map((l) => l.trim().split(/:\s*/)));
}

describe('REQ-017: two-job privilege separation', () => {
  for (const [file, aiJob, publishJob, artifact] of [
    ['layer2-nightly-tests.yml', 'generate-tests', 'verify-and-publish', 'layer2-bundle-'],
    ['layer4-label-fix.yml', 'prepare-and-test', 'verify-and-publish', 'layer4-bundle-'],
    ['layer5-prototype.yml', 'build-prototype', 'verify-and-publish', 'layer5-prototype-bundle-'],
  ]) {
    test(file, async () => {
      const yml = (await read(`.github/workflows/${file}`)).replace(/\r\n?/g, '\n');
      assert.match(yml, /^permissions: \{\}$/m, `${file}: top-level permissions must be {}`);
      const jobs = jobBlocks(yml);
      assert.deepEqual([...jobs.keys()], [aiJob, publishJob]);
      const ai = jobs.get(aiJob);
      const pub = jobs.get(publishJob);
      // Job 1: ZERO write permissions, runs Claude + every child command, uploads the bundle.
      const aiPerms = jobPermissions(ai);
      assert.ok(aiPerms, `${file}: ${aiJob} must declare permissions`);
      assert.deepEqual(Object.values(aiPerms).filter((v) => v !== 'read'), [], `${file}: ${aiJob} must hold no write scope`);
      assert.ok(steps(ai).some((s) => /\bclaude -p\b/.test(s)));
      assert.ok(steps(ai).some((s) => CHILD_EXEC_RE.test(s) && !/\bclaude -p\b/.test(s)), `${file}: child commands must run in ${aiJob}`);
      assert.match(ai, /GIT_INDEX_FILE=\/tmp\/ai-work\/tmp\.index git diff --cached --binary [^\n]*HEAD > \/tmp\/ai-work\/bundle\/candidate\.patch/);
      assert.match(ai, new RegExp(`uses: actions/upload-artifact@v4\\n\\s+with:\\n\\s+name: ${artifact}\\$\\{\\{ github\\.run_id \\}\\}-\\$\\{\\{ github\\.run_attempt \\}\\}\\n\\s+path: /tmp/ai-work/bundle\\n\\s+retention-days: 1`));
      assert.doesNotMatch(ai, /gh pr create|git push|--phase verify|--phase run\b/, `${file}: ${aiJob} must never publish`);
      // Job 2: write permissions, needs Job 1, never runs Claude or any child command.
      const pubPerms = jobPermissions(pub);
      assert.equal(pubPerms?.contents, 'write');
      assert.equal(pubPerms?.['pull-requests'], 'write');
      assert.match(pub, new RegExp(`^ {4}needs: ${aiJob}$`, 'm'));
      assert.match(pub, /^ {4}if: (>-\n\s+)?always\(\) &&/m);
      assert.deepEqual(steps(pub).filter((s) => CHILD_EXEC_RE.test(s) || /CHILD_ENV|npm (ci|install)/.test(s)).map((s) => s.split('\n')[0]), [], `${file}: ${publishJob} runs child code`);
      assert.match(pub, /persist-credentials: false/);
      assert.match(pub, /uses: actions\/download-artifact@v4/);
      assert.match(pub, /git apply --whitespace=nowarn [^\n]*candidate\.patch/);
      assert.match(pub, /git restore --staged --worktree \. && git clean -fd/);
      assert.match(pub, /- name: Record AI cost\n\s+if: always\(\)/);
      assert.match(pub, /gh pr create [^\n]*--draft|--draft --label ai-prototype|gh pr create --repo "\$GITHUB_REPOSITORY" --draft/);
    });
  }

  test('every layer workflow pins @anthropic-ai/claude-code', async () => {
    for (const file of ['layer1-pr-review.yml', 'layer2-nightly-tests.yml', 'layer3-weekly-audit.yml', 'layer4-label-fix.yml', 'layer5-product-evolve.yml', 'layer5-prototype.yml']) {
      const yml = await read(`.github/workflows/${file}`);
      const installs = yml.match(/npm install -g [^\n]*claude-code[^\n]*/g) ?? [];
      assert.ok(installs.length >= 1, `${file}: no Claude Code install`);
      for (const line of installs) assert.match(line, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/, `${file}: unpinned install: ${line}`);
      assert.match(yml, /CLAUDE_CODE_VERSION: '2\.1\.330'/, file);
    }
  });

  test('read-only git Claude sessions deny git diff/log output-writing and external-diff flags', async () => {
    for (const file of ['layer1-pr-review.yml', 'layer5-product-evolve.yml']) {
      const yml = await read(`.github/workflows/${file}`);
      const deny = (yml.match(/--disallowedTools "([^"]*)"/)?.[1] ?? '').split(',');
      for (const rule of ['Bash(git diff *--output*)', 'Bash(git diff *-o *)', 'Bash(git diff *--ext-diff*)', 'Bash(git diff *--textconv*)', 'Bash(git log *--output*)']) {
        assert.ok(deny.includes(rule), `${file}: missing deny rule ${rule}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Fix 2: cost-tracker Bearer auth, credential stripping, redaction, run_attempt
// ---------------------------------------------------------------------------

function costOptions(overrides = {}) {
  return {
    env: {},
    claudeRaw: { type: 'result', total_cost_usd: 0.42 },
    claudeModel: 'sonnet',
    openaiRecords: [],
    pricingData: PRICING,
    summaryPath: null,
    repository: 'owner/repo',
    layer: 'layer1',
    tier: 'S',
    runId: '42',
    now: () => new Date('2026-11-26T00:00:00.000Z'),
    logger: SILENT,
    ...overrides,
  };
}

describe('fix 2: recordWorkflowCost webhook hygiene', () => {
  test('sends Authorization: Bearer <COST_WEBHOOK_TOKEN> and run_attempt', async () => {
    let seen = null;
    const fetchImpl = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return { ok: true, status: 200 }; };
    const r = await recordWorkflowCost(costOptions({ webhookUrl: 'https://collector.example.test/ingest', webhookToken: 'tok-123', runAttempt: '3', fetchImpl }));
    assert.equal(r.webhook.ok, true);
    assert.equal(seen.url, 'https://collector.example.test/ingest');
    assert.equal(seen.init.method, 'POST');
    assert.equal(seen.init.headers.Authorization, 'Bearer tok-123');
    assert.equal(seen.body.run_attempt, '3');
    assert.equal(seen.body.schema_version, 1);
  });

  test('run_attempt defaults from GITHUB_RUN_ATTEMPT, then to "1"', async () => {
    const bodies = [];
    const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
    await recordWorkflowCost(costOptions({ env: { GITHUB_RUN_ATTEMPT: '2' }, webhookUrl: 'https://c.example.test/ingest', fetchImpl }));
    await recordWorkflowCost(costOptions({ webhookUrl: 'https://c.example.test/ingest', fetchImpl }));
    assert.deepEqual(bodies.map((b) => b.run_attempt), ['2', '1']);
  });

  for (const param of ['key', 'token']) {
    test(`strips ?${param}= from COST_WEBHOOK_URL and moves it to the Bearer header`, async () => {
      let seen = null;
      const fetchImpl = async (url, init) => { seen = { url, init }; return { ok: true, status: 200 }; };
      const r = await recordWorkflowCost(costOptions({ webhookUrl: `https://collector.example.test/ingest?${param}=s3cr3t&x=1`, fetchImpl }));
      assert.doesNotMatch(seen.url, /s3cr3t|[?&](key|token)=/);
      assert.match(seen.url, /x=1/);
      assert.equal(seen.init.headers.Authorization, 'Bearer s3cr3t');
      assert.ok(r.warnings.some((w) => /credential query parameter removed/.test(w)));
    });
  }

  test('explicit COST_WEBHOOK_TOKEN wins over a stripped query credential', async () => {
    let seen = null;
    const fetchImpl = async (url, init) => { seen = { url, init }; return { ok: true, status: 200 }; };
    await recordWorkflowCost(costOptions({ webhookUrl: 'https://c.example.test/ingest?key=legacy', webhookToken: 'explicit', fetchImpl }));
    assert.equal(seen.init.headers.Authorization, 'Bearer explicit');
    assert.doesNotMatch(seen.url, /legacy/);
  });

  test('redacts the token and URL from network error messages', async () => {
    const token = 'SuperSecretToken-987';
    const warnings = [];
    const fetchImpl = async () => { throw new Error(`connect failed for https://c.example.test/ingest auth=${token} raw ${token}`); };
    const r = await recordWorkflowCost(costOptions({ webhookUrl: 'https://c.example.test/ingest', webhookToken: token, fetchImpl, logger: { log() {}, warn: (m) => warnings.push(m) } }));
    assert.equal(r.webhook.ok, false);
    assert.ok(r.webhook.error);
    for (const text of [r.webhook.error, ...r.warnings, ...warnings]) {
      assert.ok(!text.includes(token), `token leaked: ${text}`);
      assert.ok(!text.includes('c.example.test'), `URL leaked: ${text}`);
    }
  });

  test('redacts a stripped query-string token from error messages', async () => {
    const fetchImpl = async () => { throw new Error('boom qsToken-555'); };
    const r = await recordWorkflowCost(costOptions({ webhookUrl: 'https://c.example.test/ingest?token=qsToken-555', fetchImpl }));
    assert.ok(!r.webhook.error.includes('qsToken-555'));
  });
});

// ---------------------------------------------------------------------------
// Fix 3: Layer 3 audit context never follows symlinks out of the workspace
// ---------------------------------------------------------------------------

describe('fix 3: buildAuditContext skips symlinks and out-of-workspace realpaths', () => {
  test('only regular in-workspace files are read into the audit input', async () => {
    const cwd = path.resolve(os.tmpdir(), 'fake-audit-ws');
    const outside = path.resolve(os.tmpdir(), 'outside-host-secret.md');
    const tracked = ['README.md', 'package.json', 'docs/link.md', 'docs/escape.md', 'docs/ok.md'];
    const reads = [];
    const ctx = await buildAuditContext({
      cwd,
      repo: 'owner/repo',
      tier: 'S',
      execImpl: async (_cmd, args) => (args[0] === 'ls-files' ? `${tracked.join('\0')}\0` : ''),
      lstatImpl: async (abs) => ({ isSymbolicLink: () => abs.endsWith('link.md'), isFile: () => true }),
      realpathImpl: async (p) => (p.endsWith('escape.md') ? outside : p),
      readFileImpl: async (p) => { reads.push(p); return `CONTENT:${path.basename(p)}`; },
    });
    assert.ok(ctx.includedFiles.includes('README.md'));
    assert.ok(ctx.includedFiles.includes('docs/ok.md'));
    assert.ok(!ctx.includedFiles.includes('docs/link.md'), 'symlink must be skipped');
    assert.ok(!ctx.includedFiles.includes('docs/escape.md'), 'out-of-workspace realpath must be skipped');
    assert.ok(!reads.some((p) => /link\.md|escape\.md/.test(p)), 'skipped files must never be read');
    assert.doesNotMatch(ctx.input, /CONTENT:(link|escape)\.md/);
    assert.match(ctx.input, /CONTENT:ok\.md/);
  });
});

// ---------------------------------------------------------------------------
// Fix 4: no telemetry at all => spend unknown, empty menu
// ---------------------------------------------------------------------------

describe('fix 4: monthly report without any telemetry source', () => {
  const base = { month: '2026-11', dryRun: true, summaryPath: null, logger: SILENT, now: () => new Date('2026-11-26T00:00:00Z'), fetchImpl: async () => { throw new Error('no network'); } };

  test('no webhookSummaryUrl and no records => spendKnown false, menu []', async () => {
    const { report } = await runMonthlyCostReport({ ...base, env: {} });
    assert.equal(report.spendKnown, false);
    assert.deepEqual(report.menu, []);
  });

  test('injected records (even empty) make spend known', async () => {
    const { report } = await runMonthlyCostReport({ ...base, env: {}, records: [] });
    assert.equal(report.spendKnown, true);
  });
});

// ---------------------------------------------------------------------------
// Fix 5: tier cadence gates
// ---------------------------------------------------------------------------

describe('fix 5: schedule cadence gates', () => {
  test('Layer 2 3x_weekly runs Mon/Wed/Fri only on schedule', () => {
    // 2026-11-23 is a Monday.
    const expected = { 23: true, 24: false, 25: true, 26: false, 27: true, 28: false, 29: false };
    for (const [d, want] of Object.entries(expected)) {
      assert.equal(shouldRunLayer2ForSchedule('3x_weekly', 'schedule', utc(2026, 11, Number(d))), want, `2026-11-${d}`);
      assert.equal(shouldRunLayer2ForSchedule('3x_weekly', 'workflow_dispatch', utc(2026, 11, Number(d))), true);
    }
    assert.equal(utc(2026, 11, 23).getUTCDay(), 1);
    assert.equal(shouldRunLayer2ForSchedule('daily', 'schedule', utc(2026, 11, 24)), true);
  });

  test('Layer 5 monthly ux-friction skips the 15th tick on schedule', () => {
    assert.equal(shouldRunLayer5ForSchedule('monthly', 'ux-friction', 'schedule', utc(2026, 11, 1)), true);
    assert.equal(shouldRunLayer5ForSchedule('monthly', 'ux-friction', 'schedule', utc(2026, 11, 15)), false);
    assert.equal(shouldRunLayer5ForSchedule('monthly', 'ux-friction', 'workflow_dispatch', utc(2026, 11, 15)), true);
    assert.equal(shouldRunLayer5ForSchedule('biweekly', 'ux-friction', 'schedule', utc(2026, 11, 15)), true);
  });
});

// ---------------------------------------------------------------------------
// Fix 6: SPEC release inventory
// ---------------------------------------------------------------------------

describe('fix 6: validateRepo enforces the SPEC file inventory', () => {
  test('real repository passes, inventory included', async () => {
    assert.deepEqual(await checkReleaseInventory(ROOT), []);
    const r = await validateRepo(ROOT);
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
  });

  test('fixture with .agents/SPEC.md reports every missing release file; without it inventory is skipped', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'inventory-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const without = await validateRepo(dir);
    assert.ok(!without.errors.some((e) => e.startsWith('release inventory:')));
    await mkdir(path.join(dir, '.agents'));
    await writeFile(path.join(dir, '.agents', 'SPEC.md'), '# spec\n');
    const withSpec = await validateRepo(dir);
    assert.equal(withSpec.ok, false);
    const missing = withSpec.errors.filter((e) => e.startsWith('release inventory: missing required file '));
    assert.equal(missing.length, REQUIRED_RELEASE_FILES.length);
    assert.ok(missing.includes('release inventory: missing required file docs/gcp-cost-collector.md'));
  });
});

// ---------------------------------------------------------------------------
// Fix 7/8: documented collector round-trip with cost-tracker + monthly report
// ---------------------------------------------------------------------------

async function startDocumentedCollector(t, token) {
  const doc = await read('docs/gcp-cost-collector.md');
  const m = doc.match(/<!-- collector-source -->\s*\n```js\n([\s\S]*?)\n```/);
  assert.ok(m, 'collector source block missing');
  let src = m[1];
  const swap = (from, to) => {
    assert.ok(src.includes(from), `collector source no longer contains: ${from}`);
    src = src.replace(from, to);
  };
  swap("import { Firestore, FieldValue } from '@google-cloud/firestore';", 'const { Firestore, FieldValue } = globalThis.__collectorStub;');
  swap('process.env.COLLECTOR_TOKEN', 'globalThis.__collectorStub.token');
  swap('server.listen(PORT, () => console.log(`cost collector listening on :${PORT}`));', 'globalThis.__collectorStub.server = server;');

  const store = new Map();
  const stub = {
    token,
    server: null,
    FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    Firestore: class {
      collection() {
        return {
          doc: (id) => ({ set: async (d) => { store.set(id, structuredClone(d)); } }),
          where: (field, op, value) => {
            assert.equal(op, '==');
            return {
              get: async () => {
                const docs = [...store.values()].filter((d) => d[field] === value);
                return { size: docs.length, forEach: (fn) => docs.forEach((d) => fn({ data: () => d })) };
              },
            };
          },
        };
      }
    },
  };
  globalThis.__collectorStub = stub;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'collector-'));
  const file = path.join(dir, 'collector.mjs');
  await writeFile(file, src, 'utf8');
  await import(pathToFileURL(file).href);
  const { server } = stub;
  assert.ok(server, 'collector did not expose its server');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    delete globalThis.__collectorStub;
    await rm(dir, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${server.address().port}`, store };
}

describe('fix 7/8: collector round-trip (ingest idempotency + summary totals)', () => {
  test('recordWorkflowCost -> /ingest -> /summary -> fetchMonthlyCostData', async (t) => {
    const TOKEN = 'collector-test-token-0001';
    const { base, store } = await startDocumentedCollector(t, TOKEN);
    const ingestUrl = `${base}/ingest`;
    const requests = [];
    const fetchImpl = async (url, init) => { requests.push({ url: String(url), auth: init?.headers?.Authorization }); return fetch(url, init); };
    const post = (o) => recordWorkflowCost(costOptions({ webhookUrl: ingestUrl, webhookToken: TOKEN, fetchImpl, ...o }));

    const openaiRecords = [{ model: 'gpt-6.2-sol', usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 100 }, output_tokens: 50 } }];
    const first = await post({ runId: '100', runAttempt: '1', openaiRecords });
    assert.equal(first.webhook.ok, true, first.webhook.error ?? '');
    assert.equal(store.size, 1);

    // Retry of the same attempt overwrites the same document (idempotent).
    const retry = await post({ runId: '100', runAttempt: '1', openaiRecords });
    assert.equal(retry.webhook.ok, true);
    assert.equal(store.size, 1);
    assert.ok(store.has('owner__repo_100_1_layer1'));

    // A re-run (attempt 2) is a distinct billable record.
    const second = await post({ runId: '100', runAttempt: '2', openaiRecords });
    assert.equal(second.webhook.ok, true);
    assert.equal(store.size, 2);
    assert.ok(store.has('owner__repo_100_2_layer1'));

    // Another repo/layer in the same month, plus one record in a different month (must be excluded).
    assert.equal((await post({ repository: 'other/svc', layer: 'layer3', runId: '200', claudeRaw: { type: 'result', total_cost_usd: 1.25 } })).webhook.ok, true);
    assert.equal((await post({ runId: '300', claudeRaw: { type: 'result', total_cost_usd: 9 }, now: () => new Date('2026-10-31T23:59:59.000Z') })).webhook.ok, true);
    assert.equal(store.size, 4);

    // Ingest rejects a wrong token and a missing token.
    const bad = await recordWorkflowCost(costOptions({ webhookUrl: ingestUrl, webhookToken: 'wrong', runId: '999' }));
    assert.equal(bad.webhook.status, 401);
    const none = await recordWorkflowCost(costOptions({ webhookUrl: ingestUrl, runId: '998' }));
    assert.equal(none.webhook.status, 401);
    assert.equal(store.size, 4);

    for (const r of requests) {
      assert.equal(r.auth, `Bearer ${TOKEN}`);
      assert.doesNotMatch(r.url, /[?&](key|token)=/);
    }

    const perRunOpenai = roundUsd(first.summary.openaiUsd);
    assert.ok(perRunOpenai > 0, 'priced OpenAI usage expected');
    const expectedAnthropic = roundUsd(0.42 + 0.42 + 1.25);
    const expectedOpenai = roundUsd(perRunOpenai * 2);

    // Raw collector summary (exact USD values).
    const raw = await fetch(`${base}/summary?month=2026-11`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(raw.status, 200);
    const summary = await raw.json();
    assert.equal(summary.month, '2026-11');
    assert.equal(summary.record_count, 3);
    assert.equal(summary.anthropic_usd, expectedAnthropic);
    assert.equal(summary.openai_usd, expectedOpenai);
    assert.deepEqual(Object.keys(summary.by_repo).sort(), ['other/svc', 'owner/repo']);
    assert.equal(summary.by_repo['owner/repo'].anthropic_usd, 0.84);
    assert.equal(summary.by_repo['other/svc'].anthropic_usd, 1.25);
    assert.equal(summary.by_repo['other/svc'].openai_usd, 0);
    assert.deepEqual(Object.keys(summary.by_layer).sort(), ['layer1', 'layer3']);
    assert.equal((await fetch(`${base}/summary?month=2026-11`)).status, 401);
    assert.equal((await fetch(`${base}/summary?month=2026-11&token=${TOKEN}`)).status, 401, 'query-string tokens are never accepted');

    // Monthly report client against the same collector (documented /ingest URL is rewritten to /summary).
    requests.length = 0;
    const data = await fetchMonthlyCostData({ month: '2026-11', webhookSummaryUrl: ingestUrl, webhookToken: TOKEN, fetchImpl });
    assert.equal(data.collector.ok, true, data.collector.error ?? '');
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].url).pathname, '/summary');
    assert.equal(new URL(requests[0].url).searchParams.get('month'), '2026-11');
    assert.equal(requests[0].auth, `Bearer ${TOKEN}`);
    assert.equal(data.aggregates.length, 1);
    const agg = data.aggregates[0];
    assert.ok(Math.abs(agg.anthropicUsd - expectedAnthropic) < 1e-9, `anthropic ${agg.anthropicUsd}`);
    assert.ok(Math.abs(agg.openaiUsd - expectedOpenai) < 1e-9, `openai ${agg.openaiUsd}`);
    assert.equal(agg.unattributedUsd, 0);
    assert.deepEqual(agg.byRepo.map(([k]) => k).sort(), ['other/svc', 'owner/repo']);

    const wrong = await fetchMonthlyCostData({ month: '2026-11', webhookSummaryUrl: ingestUrl, webhookToken: 'nope', fetchImpl: fetch });
    assert.equal(wrong.collector.ok, false);
    assert.equal(wrong.collector.status, 401);
    assert.ok(!wrong.warnings.join('\n').includes('nope'));
  });
});
