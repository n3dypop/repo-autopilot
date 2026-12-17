// REQ-014: README.md and docs/gcp-cost-collector.md must stay in sync with the implementation.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordWorkflowCost } from '../scripts/lib/cost-tracker.mjs';
import { normalizeWebhookSummary, buildSummaryUrl, assertMonth } from '../scripts/run-monthly-cost-report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

const README = await read('README.md');
const GCP_DOC = await read('docs/gcp-cost-collector.md');
const DOCS = { 'README.md': README, 'docs/gcp-cost-collector.md': GCP_DOC };
const TIERS = JSON.parse(await read('config/tiers.json'));
const PRICING = JSON.parse(await read('config/pricing.json'));
const WORKFLOW_FILES = (await readdir(WORKFLOW_DIR)).filter((f) => /\.ya?ml$/.test(f)).sort();
const WORKFLOWS = Object.fromEntries(await Promise.all(WORKFLOW_FILES.map(async (f) => [f, await readFile(path.join(WORKFLOW_DIR, f), 'utf8')])));

const REQUIRED_SECRETS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'COST_WEBHOOK_URL', 'COST_WEBHOOK_TOKEN', 'AUTOPILOT_PAT', 'COST_REPORT_PAT'];
const REQUIRED_LABELS = ['deep-audit', 'ai-nightly-tests', 'ai-weekly-audit', 'ai-fix', 'ai-prototype', 'ai-cost-report', 'ai-doc-sync'];

/** Fenced code block that directly follows `<!-- marker -->`. */
function blockAfterMarker(doc, marker) {
  const m = doc.match(new RegExp(`<!-- ${marker} -->\\s*\\n\`\`\`([a-z]+)\\n([\\s\\S]*?)\\n\`\`\``));
  assert.ok(m, `missing fenced block after <!-- ${marker} -->`);
  return { lang: m[1], body: m[2] };
}

/** Markdown table row whose first cell is exactly `firstCell`, split into trimmed cells. */
function tableRow(doc, firstCell) {
  const line = doc.split(/\r?\n/).find((l) => l.startsWith(`| ${firstCell} |`));
  assert.ok(line, `missing table row "| ${firstCell} |"`);
  return line.split('|').slice(1, -1).map((c) => c.trim());
}

/** Sorted recursive key paths of a JSON value (array items collapse to `[]`). */
function keyPaths(value, prefix = '') {
  if (Array.isArray(value)) return value.length ? keyPaths(value[0], `${prefix}[]`) : [`${prefix}[]`];
  if (value && typeof value === 'object') {
    return Object.keys(value).flatMap((k) => {
      const p = prefix ? `${prefix}.${k}` : k;
      const child = value[k];
      return child && typeof child === 'object' ? [p, ...keyPaths(child, p)] : [p];
    }).sort();
  }
  return [];
}

/** `workflow_call.inputs` names (6-space-indented keys) of a reusable workflow. */
function workflowCallInputs(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {2}workflow_call:\s*$/.test(l));
  if (start < 0) return null;
  const inputs = [];
  let inInputs = false;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line) || /^ {2}\S/.test(line)) break;
    if (/^ {4}\S/.test(line)) inInputs = /^ {4}inputs:\s*$/.test(line);
    else if (inInputs) {
      const m = line.match(/^ {6}([A-Za-z_][\w-]*):\s*$/);
      if (m) inputs.push(m[1]);
    }
  }
  return inputs;
}

async function captureWebhookPayload() {
  let captured = null;
  const fetchImpl = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return { ok: true, status: 200 };
  };
  await recordWorkflowCost({
    env: {},
    claudeRaw: { type: 'result', total_cost_usd: 0.42 },
    claudeModel: 'sonnet',
    openaiRecords: [{ model: 'gpt-6.2-sol', usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 100 }, output_tokens: 50 } }],
    pricingData: PRICING,
    summaryPath: null,
    webhookUrl: 'https://collector.example.test/?key=abc',
    repository: 'owner/repo',
    layer: 'layer1',
    tier: 'S',
    runId: '42',
    fetchImpl,
    now: () => new Date('2026-11-26T00:00:00.000Z'),
    logger: { log() {}, warn() {} },
  });
  assert.ok(captured, 'cost-tracker did not POST');
  return captured;
}

describe('docs: existence & hygiene', () => {
  test('README.md and docs/gcp-cost-collector.md exist and are non-trivial', async () => {
    for (const rel of Object.keys(DOCS)) {
      await access(path.join(ROOT, rel));
      assert.ok(DOCS[rel].length > 2000, `${rel} is too short`);
    }
  });

  test('no hardcoded local paths, usernames, emails or secret tokens', () => {
    const forbidden = [
      [/[A-Za-z]:\\Users\\/i, 'Windows user path'],
      [/\/Users\/[A-Za-z0-9._-]+/, 'macOS user path'],
      [/\/home\/(?!runner\b)[A-Za-z0-9._-]+/, 'Linux home path'],
      [/(sk-proj-|sk-ant-|sk-[A-Za-z0-9]{20,}|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{6,}/, 'API key / PAT'],
      [/AIza[0-9A-Za-z_-]{20,}/, 'Google API key'],
      [/[A-Za-z0-9._%+-]+@(?!google-cloud\/)[A-Za-z0-9.-]+\.(com|net|org|io|dev|jp)\b/, 'email address'],
      [/https:\/\/[a-z0-9-]+-[a-z0-9]{6,}-[a-z]{2}\.a\.run\.app/i, 'concrete Cloud Run URL'],
      [/\brun\.app\/\?key=[0-9a-f]{16,}/i, 'embedded collector key'],
    ];
    for (const [rel, text] of Object.entries(DOCS)) {
      for (const [re, what] of forbidden) assert.doesNotMatch(text, re, `${rel} contains a ${what}`);
    }
  });

  test('docs do not contain the local git user name (when configured)', (t) => {
    let name = '';
    try {
      name = execFileSync('git', ['config', 'user.name'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      /* not configured (e.g. CI) */
    }
    if (name.length < 3) return t.skip('git user.name not configured');
    for (const [rel, text] of Object.entries(DOCS)) assert.ok(!text.includes(name), `${rel} contains the local git user name`);
  });

  test('docs never document forbidden OpenAI sampling params or privileged PR triggers', () => {
    for (const [rel, text] of Object.entries(DOCS)) {
      assert.doesNotMatch(text, /["']?\b(temperature|top_p)\b["']?\s*:/, `${rel} documents a sampling param`);
      assert.doesNotMatch(text, /pull_request_target/, `${rel} mentions the forbidden trigger`);
    }
  });

  test('every repo path referenced in README exists', async () => {
    const refs = new Set();
    for (const m of README.matchAll(/(?:`|\]\()((?:\.github\/workflows|scripts|templates|config|schemas|prompts|docs|tests)(?:\/[\w.-]+)*\/?)(?:`|\)|#)/g)) refs.add(m[1]);
    assert.ok(refs.size >= 8, 'expected README to reference repo paths');
    for (const ref of refs) await access(path.join(ROOT, ref)).catch(() => assert.fail(`README references missing path ${ref}`));
  });

  test('README local commands reference existing scripts', async () => {
    assert.match(README, /node scripts\/validate-repo\.mjs/);
    assert.match(README, /node --test/);
    for (const m of README.matchAll(/\bnode ((?:scripts)\/[\w./-]+\.mjs)/g)) await access(path.join(ROOT, m[1]));
  });
});

describe('README: workflows, inputs, secrets, labels', () => {
  test('documents every workflow file in .github/workflows/', () => {
    assert.ok(WORKFLOW_FILES.includes('layer5-product-evolve.yml'));
    assert.ok(WORKFLOW_FILES.includes('layer5-prototype.yml'));
    for (const f of WORKFLOW_FILES) assert.ok(README.includes(`\`${f}\``), `README does not document ${f}`);
  });

  test('Layer 5 is documented as both Discussions (evolve) and ai-prototype Draft PRs (prototype)', () => {
    const evolve = README.split(/\r?\n/).find((l) => l.includes('`layer5-product-evolve.yml`') && l.startsWith('| 5 '));
    const proto = README.split(/\r?\n/).find((l) => l.includes('`layer5-prototype.yml`') && l.startsWith('| 5 '));
    assert.ok(evolve && /Discussions/.test(evolve) && /ux-friction/.test(evolve) && /pm-ideation/.test(evolve));
    assert.ok(proto && /ai-prototype/.test(proto) && /Draft PR/.test(proto));
  });

  test('workflow input table matches workflow_call inputs exactly', () => {
    for (const f of WORKFLOW_FILES) {
      const inputs = workflowCallInputs(WORKFLOWS[f]);
      const row = tableRow(README, `\`${f}\``);
      const documented = [...(row[1] ?? '').matchAll(/`([A-Za-z_][\w-]*)`/g)].map((m) => m[1]);
      if (inputs === null) {
        assert.deepEqual(documented, [], `${f} is not reusable but README lists inputs`);
        continue;
      }
      assert.deepEqual([...documented].sort(), [...inputs].sort(), `${f} inputs drift`);
    }
  });

  test('secrets table lists every required secret and every secret the workflows use', () => {
    const used = new Set(REQUIRED_SECRETS);
    for (const text of Object.values(WORKFLOWS)) for (const m of text.matchAll(/secrets\.([A-Z][A-Z0-9_]*)/g)) used.add(m[1]);
    for (const name of used) {
      const row = tableRow(README, `\`${name}\``);
      assert.match(row[1], name.endsWith('_API_KEY') ? /Yes/ : /Optional/, `${name} required/optional mismatch`);
    }
  });

  test('declared workflow_call secrets match the README table', () => {
    for (const [f, text] of Object.entries(WORKFLOWS)) {
      const block = text.match(/^ {4}secrets:\s*\n((?: {6}.*\n?)+)/m);
      if (!block) continue;
      for (const m of block[1].matchAll(/^ {6}([A-Z][A-Z0-9_]*):/gm)) {
        assert.ok(REQUIRED_SECRETS.includes(m[1]), `${f} declares undocumented secret ${m[1]}`);
      }
    }
  });

  test('single copy-pasteable gh label create snippet covers all labels', () => {
    const block = README.match(/```bash\n((?:gh label create .*\n)+)```/);
    assert.ok(block, 'missing gh label create block');
    const created = [...block[1].matchAll(/^gh label create (\S+)/gm)].map((m) => m[1]);
    assert.deepEqual([...created].sort(), [...REQUIRED_LABELS].sort());
    assert.match(README, /Discussions/);
  });

  test('labels documented in README match the labels the engine actually uses', async () => {
    const engineText = [
      ...Object.values(WORKFLOWS),
      await read('scripts/run-layer1-audit.mjs'),
      await read('scripts/run-layer3-audit.mjs'),
      await read('scripts/select-coverage-targets.mjs'),
      await read('scripts/run-monthly-cost-report.mjs'),
    ].join('\n');
    for (const label of REQUIRED_LABELS) {
      assert.ok(engineText.includes(`'${label}'`) || new RegExp(`_LABEL: ${label}\\b`).test(engineText), `engine never uses label ${label}`);
    }
  });

  test('onboarding, access and billing guardrails are documented', () => {
    for (const s of [
      'templates/CLAUDE.md', 'templates/PRODUCT.md', 'ai-qa-events.yml', 'ai-qa-schedules.yml',
      'YOUR_ORG_OR_USER', 'test_file_regex', 'security_critical_paths', 'Strict Non-Goals', 'Feature Flag Convention',
      'Settings → Actions → General → Access', 'Contents: Read-only', '/tmp/repo-autopilot', '/tmp/ai-work',
      'auto-reload OFF', 'auto-recharge OFF', 'spending limit', '`$5`', '`$10`', 'concurrency',
      'github.event.pull_request.head.repo.full_name == github.repository',
      '--permission-mode dontAsk', '--no-session-persistence', '--max-budget-usd', 'https://api.openai.com/v1/responses',
    ]) assert.ok(README.includes(s), `README missing "${s}"`);
  });
});

describe('README: Layer 5 solo-developer capabilities (REQ-024)', () => {
  test('documents focus, focus_areas, ai-product-ledger and feature_flag_mechanism: none', () => {
    for (const s of ['focus', 'focus_areas', 'ai-product-ledger', 'feature_flag_mechanism: none']) {
      assert.ok(README.includes(s), `README missing "${s}"`);
    }
  });
});

describe('README: tier matrix & pricing match config', () => {
  const tierNames = Object.keys(TIERS);
  const layerNames = ['layer1', 'layer2', 'layer3', 'layer4', 'layer5'];

  test('layer enablement table matches config/tiers.json', () => {
    const header = tableRow(README, 'Layer / Tier');
    for (const [i, t] of tierNames.entries()) assert.ok(header[i + 1].startsWith(`${t} (${TIERS[t].description})`), `tier header ${t}`);
    for (const layer of layerNames) {
      const row = tableRow(README, `\`${layer}\``);
      tierNames.forEach((t, i) => {
        const cfg = TIERS[t].layers[layer];
        const cellText = row[i + 1];
        if (!cfg.enabled) return assert.equal(cellText, '—', `${layer}/${t} should be disabled`);
        assert.ok(cellText.startsWith('✅'), `${layer}/${t} should be enabled`);
        const schedules = typeof cfg.schedule === 'object' && cfg.schedule ? Object.entries(cfg.schedule).map(([k, v]) => `${k}: ${v}`) : [cfg.schedule];
        for (const s of schedules) assert.ok(cellText.includes(s), `${layer}/${t} schedule "${s}" not in "${cellText}"`);
      });
    }
  });

  test('model & budget caps table matches config/tiers.json', () => {
    for (const t of tierNames) {
      const row = tableRow(README, `**${t}**`).join(' | ');
      const { claude, openai } = TIERS[t];
      for (const c of [claude, claude.deep_audit]) {
        assert.ok(row.includes(`\`${c.model}\` / $${c.max_budget_usd} / ${c.max_turns} turns`), `${t} claude caps ${JSON.stringify(c)}`);
      }
      assert.ok(row.includes(`\`${openai.model}\` / \`${openai.reasoning_effort}\``), `${t} openai default`);
      for (const key of ['deep_audit', 'layer3_audit', 'layer5_pm']) {
        if (!openai[key]) continue;
        assert.ok(row.includes(key), `${t} missing override ${key}`);
        assert.ok(row.includes(`\`${openai[key].model}\` / \`${openai[key].reasoning_effort}\``), `${t} override ${key}`);
      }
    }
  });

  test('pricing table matches config/pricing.json', () => {
    for (const provider of ['openai', 'anthropic']) {
      for (const [key, rates] of Object.entries(PRICING[provider])) {
        const row = tableRow(README, `${provider === 'openai' ? 'OpenAI' : 'Anthropic'} | \`${key}\``);
        assert.equal(row[2], `\`${rates.model_id ?? key}\``);
        const money = (v) => (v === undefined ? '—' : `$${v.toFixed(2)}`);
        assert.deepEqual(
          row.slice(3, 7),
          [money(rates.input_per_1m), money(rates.cached_input_per_1m), money(rates.output_per_1m), money(rates.cache_write_per_1m)],
          `${provider}/${key}`,
        );
      }
    }
  });
});

describe('docs/gcp-cost-collector.md: contract alignment', () => {
  test('ingest payload example has exactly the keys cost-tracker.mjs POSTs (schema_version 1)', async () => {
    const { body: actual, init } = await captureWebhookPayload();
    assert.equal(init.method, 'POST');
    assert.equal(actual.schema_version, 1);
    const { lang, body } = blockAfterMarker(GCP_DOC, 'ingest-payload-example');
    assert.equal(lang, 'json');
    const example = JSON.parse(body);
    assert.equal(example.schema_version, 1);
    assert.deepEqual(keyPaths(example), keyPaths(actual));
    assert.deepEqual(Object.keys(example), Object.keys(actual), 'top-level key order should mirror cost-tracker');
    assert.ok(Math.abs(example.total_usd - (example.claude.usd + example.openai_usd)) < 1e-9);
    for (const field of Object.keys(actual)) assert.ok(GCP_DOC.includes(`| \`${field}\` |`), `field table missing ${field}`);
  });

  test('summary response example is accepted by normalizeWebhookSummary as a clean aggregate', () => {
    const { body } = blockAfterMarker(GCP_DOC, 'summary-response-example');
    const example = JSON.parse(body);
    assertMonth(example.month);
    const parsed = normalizeWebhookSummary(example, example.month);
    assert.equal(parsed.kind, 'aggregate');
    assert.equal(parsed.aggregate.anthropicUsd, example.anthropic_usd);
    assert.equal(parsed.aggregate.openaiUsd, example.openai_usd);
    assert.equal(parsed.aggregate.unattributedUsd, 0);
    assert.deepEqual(parsed.aggregate.byRepo.map(([k]) => k).sort(), Object.keys(example.by_repo).sort());
    assert.deepEqual(parsed.aggregate.byLayer.map(([k]) => k).sort(), Object.keys(example.by_layer).sort());
    const sum = (o, k) => Object.values(o).reduce((s, v) => s + v[k], 0);
    assert.ok(Math.abs(sum(example.by_repo, 'anthropic_usd') - example.anthropic_usd) < 1e-9);
    assert.ok(Math.abs(sum(example.by_layer, 'openai_usd') - example.openai_usd) < 1e-9);
    assert.throws(() => normalizeWebhookSummary({ ...example, month: '1999-01' }, example.month));
  });

  test('documented COST_WEBHOOK_URL is credential-free /ingest and resolves to GET /summary without key', () => {
    assert.ok(GCP_DOC.includes('COST_WEBHOOK_URL   = https://SERVICE_HOST/ingest'));
    const CREDENTIAL_URL = /https?:\/\/[^\s`'")>]*[?&](key|token)=/i;
    assert.doesNotMatch(GCP_DOC, CREDENTIAL_URL, 'no URLs carrying query-string credentials anywhere in the guide');
    assert.doesNotMatch(README, CREDENTIAL_URL, 'no URLs carrying query-string credentials in README');
    const url = new URL(buildSummaryUrl('https://collector.example.test/ingest', '2026-11'));
    assert.equal(url.pathname, '/summary');
    assert.equal(url.searchParams.get('month'), '2026-11');
    const legacy = new URL(buildSummaryUrl('https://collector.example.test/?key=abc', '2026-11'));
    assert.equal(legacy.searchParams.get('key'), null, 'legacy ?key= is stripped');
    assert.ok(GCP_DOC.includes('GET /summary?month=YYYY-MM'));
  });

  test('cost-tracker strips ?key= from the URL and authenticates with a Bearer header (doc states this)', async () => {
    const { url, init } = await captureWebhookPayload();
    assert.doesNotMatch(url, /key=/);
    assert.equal(init.headers.Authorization, 'Bearer abc');
    assert.match(GCP_DOC, /`Authorization: Bearer <COST_WEBHOOK_TOKEN>`/);
  });

  test('collector source: syntax-valid ESM with timingSafeEqual, idempotent key, routes & validation', async (t) => {
    const { lang, body } = blockAfterMarker(GCP_DOC, 'collector-source');
    assert.equal(lang, 'js');
    for (const s of [
      'crypto.timingSafeEqual', "${repoSlug}_${runId}_${attempt}_${p.layer}", ".doc(id).set(doc)",
      "url.pathname === '/ingest'", '/\\/summary\\/?$/', 'p.schema_version !== 1', "from '@google-cloud/firestore'",
      "where('month', '==', month)", 'anthropic_usd', 'openai_usd', 'by_repo', 'by_layer', 'MAX_BODY_BYTES',
    ]) assert.ok(body.includes(s), `collector source missing ${s}`);
    assert.doesNotMatch(body, /console\.(log|error)\([^)]*req\.url/, 'collector must not log request URLs');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'docs-collector-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'index.mjs');
    await writeFile(file, body, 'utf8');
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  });

  test('collector package.json is valid, ESM, Node 22, Firestore-only dependency', () => {
    const m = GCP_DOC.match(/### `package\.json`\s*\n```json\n([\s\S]*?)\n```/);
    assert.ok(m);
    const pkg = JSON.parse(m[1]);
    assert.equal(pkg.type, 'module');
    assert.deepEqual(Object.keys(pkg.dependencies), ['@google-cloud/firestore']);
    assert.equal(pkg.devDependencies, undefined);
  });

  test('repo-autopilot package.json stays zero-dependency', async () => {
    const pkg = JSON.parse(await read('package.json'));
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
  });

  test('deploy commands carry the required Cloud Run limits, Firestore Native and budget thresholds', () => {
    for (const s of [
      '--min-instances=0 --max-instances=2 --memory=256Mi --cpu=1 --concurrency=20',
      'gcloud firestore databases create', '--type=firestore-native', 'gcloud run deploy',
      '--set-secrets="COLLECTOR_TOKEN=', 'gcloud billing budgets create', '--budget-amount=10USD',
      '--threshold-rule=percent=0.5', '--threshold-rule=percent=1.0', '$0.00–$0.50/mo', '`$10/mo`',
      'gh secret set COST_WEBHOOK_URL', 'gh secret set COST_WEBHOOK_TOKEN',
    ]) assert.ok(GCP_DOC.includes(s), `gcp doc missing "${s}"`);
  });

  test('documented smoke-test payload has the cost-tracker top-level shape', async () => {
    const m = GCP_DOC.match(/-d '(\{"schema_version":1[^']*\})'/);
    assert.ok(m, 'missing smoke-test payload');
    const payload = JSON.parse(m[1]);
    const { body: actual } = await captureWebhookPayload();
    assert.deepEqual(Object.keys(payload), Object.keys(actual));
    assert.deepEqual(Object.keys(payload.claude), Object.keys(actual.claude));
    assert.ok(GCP_DOC.includes(`${payload.repository.replace('/', '__')}_${payload.run_id}_${payload.run_attempt}_${payload.layer}`), 'smoke doc id');
  });
});
