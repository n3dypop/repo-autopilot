#!/usr/bin/env node
// repo-autopilot — Monthly cost report & surplus credit utilization Issue (zero dependencies, Node.js 22).
//
// Runs on the 22nd of each month (monthly-cost-report.yml). Aggregates month-to-date Anthropic / OpenAI
// spend from an optional local records file (`--records-json`) and/or the cost collector webhook
// (`GET <COST_WEBHOOK_URL>/summary?month=YYYY-MM`), computes the remaining (expiring) credit per
// provider, renders a cost-estimated utilization menu, writes it to $GITHUB_STEP_SUMMARY and
// opens / updates a single `<!-- ai-monthly-cost-report:YYYY-MM -->` Issue.
//
// Every side effect (fetch, file IO, env, clock) is injectable; `--dry-run` never calls GitHub or the
// webhook, so all logic paths are testable offline.
import { readFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { roundUsd, redactUrls, redactSecret, stripCredentialQuery, VALID_LAYERS } from './lib/cost-tracker.mjs';
import { buildMarkedComment, DEFAULT_API_BASE_URL } from './lib/github-comment.mjs';

export const REPORT_LABEL = 'ai-cost-report';
export const DEFAULT_BUDGET_USD = 50;
/** Minimum remaining credit that justifies spending on extra runs. */
export const SURPLUS_THRESHOLD_USD = 2;
/** Spend ratio at or above which the report recommends conservation. */
export const NEAR_CAP_RATIO = 0.9;
export const PROVIDERS = Object.freeze(['anthropic', 'openai']);
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const toUsd = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export const monthlyReportMarker = (month) => `<!-- ai-monthly-cost-report:${assertMonth(month)} -->`;

export function assertMonth(month) {
  if (typeof month !== 'string' || !MONTH_RE.test(month)) throw new TypeError(`month must be YYYY-MM (got ${JSON.stringify(month)})`);
  return month;
}

/** Current UTC year-month (`YYYY-MM`). */
export function currentUtcMonth(now = new Date()) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Days left in `month` (including today) relative to `now`; 0 when the month is over, full length when in the future. */
export function daysRemainingInMonth(month, now = new Date()) {
  const [, y, m] = assertMonth(month).match(MONTH_RE);
  const start = Date.UTC(Number(y), Number(m) - 1, 1);
  const end = Date.UTC(Number(y), Number(m), 1);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (month < currentUtcMonth(now) || today >= end) return 0;
  return Math.round((end - Math.max(today, start)) / 86400000);
}

function parseBudget(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new TypeError(`${name} must be a non-negative number (got ${JSON.stringify(value)})`);
  return n;
}

export function parseRepoList(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return [...new Set(list.map((s) => String(s).trim()).filter((s) => /^[\w.-]+\/[\w.-]+$/.test(s) || /^[\w.-]+$/.test(s)))];
}

// ---------------------------------------------------------------------------
// Record normalization
// ---------------------------------------------------------------------------

function normalizeLayer(layer) {
  const l = typeof layer === 'string' ? layer.trim().toLowerCase() : '';
  return VALID_LAYERS.includes(l) ? l : 'other';
}

/**
 * Normalize one cost record. Accepted shapes:
 *  - cost-tracker webhook payload: `{ timestamp, repository, layer, claude: { usd }, openai: [{ usd }], openai_usd, total_usd }`
 *  - flat provider record: `{ timestamp|month, repository, layer, provider: 'anthropic'|'openai', usd }`
 *  - flat split record: `{ repository, layer, anthropic_usd, openai_usd }`
 * @returns {{ repository: string, layer: string, anthropicUsd: number, openaiUsd: number, month: string|null }|null}
 */
export function normalizeCostRecord(record) {
  if (!isPlainObject(record)) return null;
  const repository = typeof record.repository === 'string' && record.repository.trim() ? record.repository.trim() : '(unknown)';
  const layer = normalizeLayer(record.layer);
  let month = null;
  if (typeof record.month === 'string' && MONTH_RE.test(record.month)) month = record.month;
  else if (typeof record.timestamp === 'string' && /^\d{4}-\d{2}/.test(record.timestamp)) month = record.timestamp.slice(0, 7);

  let anthropicUsd = 0;
  let openaiUsd = 0;
  if (typeof record.provider === 'string') {
    const p = record.provider.trim().toLowerCase();
    if (p === 'anthropic' || p === 'claude') anthropicUsd = toUsd(record.usd);
    else if (p === 'openai') openaiUsd = toUsd(record.usd);
    else return null;
  } else {
    anthropicUsd = toUsd(isPlainObject(record.claude) ? record.claude.usd : record.anthropic_usd ?? record.claude_usd);
    if (record.openai_usd !== undefined) openaiUsd = toUsd(record.openai_usd);
    else if (Array.isArray(record.openai)) openaiUsd = record.openai.reduce((s, r) => s + toUsd(r?.usd), 0);
  }
  return { repository, layer, anthropicUsd: roundUsd(anthropicUsd), openaiUsd: roundUsd(openaiUsd), month };
}

/** Extract a record array from `[...]`, `{ records: [...] }` or newline-delimited JSON text. */
export function parseRecordsPayload(data) {
  if (Array.isArray(data)) return data;
  if (isPlainObject(data) && Array.isArray(data.records)) return data.records;
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return [];
    try {
      return parseRecordsPayload(JSON.parse(text));
    } catch {
      return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
    }
  }
  return [];
}

function readTotals(node) {
  if (typeof node === 'number') return { anthropicUsd: 0, openaiUsd: 0, totalUsd: toUsd(node) };
  if (!isPlainObject(node)) return { anthropicUsd: 0, openaiUsd: 0, totalUsd: 0 };
  const anthropicUsd = toUsd(node.anthropic_usd ?? node.claude_usd ?? node.anthropic);
  const openaiUsd = toUsd(node.openai_usd ?? node.openai);
  const total = node.total_usd !== undefined ? toUsd(node.total_usd) : anthropicUsd + openaiUsd;
  return { anthropicUsd, openaiUsd, totalUsd: Math.max(total, anthropicUsd + openaiUsd) };
}

/**
 * Normalize a webhook `GET /summary` response into an aggregate. Accepts either raw `records`
 * (aggregated locally) or pre-aggregated totals:
 * `{ month, anthropic_usd, openai_usd, by_repo: { repo: { anthropic_usd, openai_usd } | number }, by_layer: {...} }`.
 */
export function normalizeWebhookSummary(data, month) {
  if (!isPlainObject(data) && !Array.isArray(data)) throw new TypeError('collector summary must be a JSON object');
  if (Array.isArray(data) || Array.isArray(data.records)) {
    return { kind: 'records', records: parseRecordsPayload(data) };
  }
  if (typeof data.month === 'string' && month && data.month !== month) {
    throw new Error(`collector returned month ${data.month} but ${month} was requested`);
  }
  const KNOWN_KEYS = ['providers', 'anthropic_usd', 'claude_usd', 'anthropic', 'openai_usd', 'openai', 'total_usd', 'by_repo', 'repositories', 'by_layer', 'layers'];
  if (!KNOWN_KEYS.some((k) => k in data)) throw new Error('collector summary has an unrecognized shape (no provider totals, by_repo or by_layer)');
  const providers = isPlainObject(data.providers) ? data.providers : data;
  const anthropicUsd = toUsd(providers.anthropic_usd ?? providers.claude_usd ?? providers.anthropic?.usd ?? providers.anthropic);
  const openaiUsd = toUsd(providers.openai_usd ?? providers.openai?.usd ?? providers.openai);
  const mapTotals = (node, keyFn = (k) => k) =>
    isPlainObject(node) ? Object.entries(node).map(([k, v]) => [keyFn(k), readTotals(v)]) : [];
  return {
    kind: 'aggregate',
    aggregate: {
      anthropicUsd: roundUsd(anthropicUsd),
      openaiUsd: roundUsd(openaiUsd),
      unattributedUsd: roundUsd(Math.max(0, toUsd(providers.total_usd ?? data.total_usd) - anthropicUsd - openaiUsd)),
      byRepo: mapTotals(data.by_repo ?? data.repositories),
      byLayer: mapTotals(data.by_layer ?? data.layers, normalizeLayer),
    },
  };
}

// ---------------------------------------------------------------------------
// Data collection
// ---------------------------------------------------------------------------

/**
 * Build `<base>/summary?month=YYYY-MM`. A base that already ends in `/summary` is reused; a trailing
 * `/ingest` (the documented `COST_WEBHOOK_URL`) is replaced by `/summary`. Credential query parameters
 * (`?key=`, `?token=`, ...) are always dropped: authentication is header-only (`Authorization: Bearer`),
 * so no secret ever lands in Cloud Run request logs.
 */
export function buildSummaryUrl(baseUrl, month) {
  const url = new URL(stripCredentialQuery(String(baseUrl)).url);
  if (/\/ingest\/?$/.test(url.pathname)) url.pathname = url.pathname.replace(/\/ingest\/?$/, '/summary');
  else if (!/\/summary\/?$/.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/+$/, '')}/summary`;
  url.searchParams.set('month', assertMonth(month));
  return url.toString();
}

/**
 * Collect month-to-date cost data. Never throws for collector / file problems: they are returned as
 * `warnings` and the collector status, so the report still renders ($0.00 when nothing is available).
 * @returns {Promise<{ month: string, records: object[], aggregates: object[], sources: string[],
 *   collector: { configured: boolean, attempted: boolean, ok: boolean, status: number|null, error: string|null },
 *   warnings: string[] }>}
 */
export async function fetchMonthlyCostData({
  month,
  records: recordsInput = null,
  recordsJsonPath = null,
  webhookSummaryUrl = '',
  webhookToken = '',
  fetchImpl = globalThis.fetch,
  readFileImpl = readFile,
  timeoutMs = 15000,
  skipWebhook = false,
} = {}) {
  assertMonth(month);
  const warnings = [];
  const sources = [];
  let rawRecords = [];

  if (Array.isArray(recordsInput)) {
    rawRecords = rawRecords.concat(recordsInput);
    sources.push('injected records');
  }
  if (recordsJsonPath) {
    try {
      rawRecords = rawRecords.concat(parseRecordsPayload(await readFileImpl(recordsJsonPath, 'utf8')));
      sources.push(`records file ${path.basename(recordsJsonPath)}`);
    } catch (err) {
      warnings.push(`cannot read records file (${err?.code ?? err?.message ?? err}); ignored`);
    }
  }

  const aggregates = [];
  const url = typeof webhookSummaryUrl === 'string' ? webhookSummaryUrl.trim() : '';
  const collector = { configured: !!url, attempted: false, ok: false, status: null, error: null };
  if (url && !skipWebhook) {
    collector.attempted = true;
    try {
      const headers = { Accept: 'application/json' };
      if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`;
      const res = await fetchImpl(buildSummaryUrl(url, month), { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
      collector.status = res.status;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = normalizeWebhookSummary(JSON.parse(await res.text()), month);
      if (parsed.kind === 'records') rawRecords = rawRecords.concat(parsed.records);
      else aggregates.push(parsed.aggregate);
      collector.ok = true;
      sources.push('cost collector webhook');
    } catch (err) {
      // Never echo the collector URL or token: both are secrets.
      let msg = err?.name === 'TimeoutError' ? 'timeout' : redactUrls(String(err?.message ?? err), url);
      if (webhookToken) msg = redactSecret(msg, webhookToken);
      const urlToken = stripCredentialQuery(url).strippedToken;
      if (urlToken) msg = redactSecret(msg, urlToken);
      collector.error = msg;
      warnings.push(`cost collector summary GET failed: ${msg} (non-fatal; collector data omitted)`);
    }
  } else if (url && skipWebhook) {
    warnings.push('dry run: cost collector webhook not queried');
  }

  const records = [];
  let otherMonth = 0;
  let invalid = 0;
  for (const r of rawRecords) {
    const n = normalizeCostRecord(r);
    if (!n) invalid++;
    else if (n.month && n.month !== month) otherMonth++;
    else records.push(n);
  }
  if (invalid) warnings.push(`${invalid} malformed cost record(s) ignored`);
  if (otherMonth) warnings.push(`${otherMonth} record(s) outside ${month} ignored`);

  return { month, records, aggregates, sources, collector, warnings };
}

// ---------------------------------------------------------------------------
// Balance & utilization menu
// ---------------------------------------------------------------------------

function addTo(map, key, anthropicUsd, openaiUsd, unattributedUsd = 0) {
  const cur = map.get(key) ?? { anthropicUsd: 0, openaiUsd: 0, unattributedUsd: 0, totalUsd: 0 };
  cur.anthropicUsd += anthropicUsd;
  cur.openaiUsd += openaiUsd;
  cur.unattributedUsd += unattributedUsd;
  cur.totalUsd += anthropicUsd + openaiUsd + unattributedUsd;
  map.set(key, cur);
}

const finalizeMap = (map) =>
  [...map.entries()]
    .map(([key, v]) => ({ key, anthropicUsd: roundUsd(v.anthropicUsd), openaiUsd: roundUsd(v.openaiUsd), unattributedUsd: roundUsd(v.unattributedUsd), totalUsd: roundUsd(v.totalUsd) }))
    .sort((a, b) => b.totalUsd - a.totalUsd || a.key.localeCompare(b.key));

/** Utilization actions with conservative per-run cost estimates (USD) and their primary billing provider(s). */
export const UTILIZATION_ACTIONS = Object.freeze([
  {
    id: 'layer5-pm-ideation',
    title: 'Layer 5 `pm-ideation` — themed deep run (`gpt-6.2-astra`, reasoning `xhigh`)',
    providers: ['openai'],
    minUsd: 0.5,
    maxUsd: 1.5,
    detail: 'Offense-first: themed product backlog review (primary spend is OpenAI `gpt-6.2-astra` `xhigh`; the read-only Claude explorer uses `continue-on-error` if Anthropic credit is low).',
    command: (repo) => `gh workflow run ai-qa-schedules.yml -R ${repo} -f layer=pm-ideation -f focus="onboarding & first-minute value"`,
  },
  {
    id: 'layer5-ai-prototype',
    title: 'Layer 5 `ai-prototype` — prototype the top backlog item',
    providers: ['anthropic', 'openai'],
    minUsd: 1.0,
    maxUsd: 2.5,
    detail: 'Draft PR for the highest-ranked open proposal Issue (Claude builds the MVP and OpenAI runs the prototype gate audit).',
    command: (repo) => `gh issue edit <top-backlog-issue> -R ${repo} --add-label ai-prototype`,
  },
  {
    id: 'layer2-max-targets',
    title: 'Layer 2 Nightly Tests — manual dispatch with `max_targets=5`',
    providers: ['anthropic'],
    minUsd: 1.5,
    maxUsd: 3.0,
    detail: 'Claude writes tests for 5 coverage targets in one run (4 mechanical gates still apply).',
    command: (repo) => `gh workflow run ai-qa-schedules.yml -R ${repo} -f layer=nightly-tests -f max_targets=5`,
  },
  {
    id: 'deep-audit',
    title: '`deep-audit` — PR review / Layer 3 sweep with the deep-audit models (`opus` + `gpt-6.2-astra` `xhigh`)',
    providers: ['anthropic', 'openai'],
    minUsd: 1.5,
    maxUsd: 3.5,
    detail: 'Label a risky open PR `deep-audit`, or dispatch an extra Layer 3 weekly audit.',
    command: (repo) => `gh workflow run ai-qa-schedules.yml -R ${repo} -f layer=weekly-audit`,
  },
]);

/**
 * Aggregate month-to-date spend and derive the expiring-credit balance and utilization menu.
 * @param {{ month: string, records?: object[], aggregates?: object[], budgets?: { anthropic?: number, openai?: number },
 *   flagshipRepos?: string[], now?: Date }} input
 */
export function computeCreditBalanceAndMenu({ month, records = [], aggregates = [], budgets = {}, flagshipRepos = [], now = new Date(), spendUnknown: spendUnknownInput = false, spendKnown = true } = {}) {
  assertMonth(month);
  // `spendKnown: false` (no telemetry source at all) and `spendUnknown: true` (collector failure) both mean
  // month-to-date spend cannot be trusted, so nothing is recommended against an assumed $0.
  const spendUnknown = !!spendUnknownInput || spendKnown === false;
  const budget = {
    anthropic: parseBudget(budgets.anthropic, DEFAULT_BUDGET_USD, 'anthropic budget'),
    openai: parseBudget(budgets.openai, DEFAULT_BUDGET_USD, 'openai budget'),
  };
  const spent = { anthropic: 0, openai: 0 };
  let unattributed = 0;
  const byRepo = new Map();
  const byLayer = new Map();

  for (const r of records) {
    const n = r && 'anthropicUsd' in r ? r : normalizeCostRecord(r);
    if (!n) continue;
    spent.anthropic += n.anthropicUsd;
    spent.openai += n.openaiUsd;
    addTo(byRepo, n.repository, n.anthropicUsd, n.openaiUsd);
    addTo(byLayer, n.layer, n.anthropicUsd, n.openaiUsd);
  }
  for (const a of aggregates) {
    if (!isPlainObject(a)) continue;
    spent.anthropic += toUsd(a.anthropicUsd);
    spent.openai += toUsd(a.openaiUsd);
    unattributed += toUsd(a.unattributedUsd);
    // Total-only entries cannot be attributed to a provider: keep them in an `unattributedUsd` bucket.
    for (const [k, v] of a.byRepo ?? []) addTo(byRepo, k, v.anthropicUsd, v.openaiUsd, Math.max(0, v.totalUsd - v.anthropicUsd - v.openaiUsd));
    for (const [k, v] of a.byLayer ?? []) addTo(byLayer, k, v.anthropicUsd, v.openaiUsd, Math.max(0, v.totalUsd - v.anthropicUsd - v.openaiUsd));
  }

  const providers = {};
  for (const p of PROVIDERS) {
    const s = roundUsd(spent[p]);
    providers[p] = {
      budgetUsd: budget[p],
      spentUsd: s,
      remainingUsd: roundUsd(Math.max(0, budget[p] - s)),
      spentRatio: budget[p] > 0 ? s / budget[p] : s > 0 ? Infinity : 0,
    };
  }
  const totalBudget = budget.anthropic + budget.openai;
  const unattributedUsd = roundUsd(unattributed);
  const totalSpent = roundUsd(spent.anthropic + spent.openai + unattributedUsd);
  // Per-provider credit (one provider's overspend never eats the other's); unattributed spend is deducted.
  const totalRemaining = roundUsd(Math.max(0, providers.anthropic.remainingUsd + providers.openai.remainingUsd - unattributedUsd));
  const spentRatio = totalBudget > 0 ? totalSpent / totalBudget : totalSpent > 0 ? Infinity : 0;
  const nearCap = spentRatio >= NEAR_CAP_RATIO;
  const daysRemaining = daysRemainingInMonth(month, now);
  const expired = daysRemaining === 0;
  // Unknown spend (collector failure) or an expired month never advertises spendable credit.
  const mode = spendUnknown ? 'unknown' : expired ? 'expired' : totalRemaining >= SURPLUS_THRESHOLD_USD && !nearCap ? 'utilize' : 'conserve';

  const repos = parseRepoList(flagshipRepos);
  const menu = [];
  if (mode === 'utilize') {
    for (const action of UTILIZATION_ACTIONS) {
      // Every provider the action bills must hold the action's minimum cost and must not be near its own cap.
      const affordable = action.providers.every((p) => providers[p].remainingUsd >= action.minUsd && providers[p].spentRatio < NEAR_CAP_RATIO);
      if (!affordable) continue;
      const budgetForAction = Math.min(totalRemaining, ...action.providers.map((p) => providers[p].remainingUsd));
      const maxRuns = Math.floor(budgetForAction / action.maxUsd);
      if (maxRuns < 1) continue;
      menu.push({
        id: action.id,
        title: action.title,
        detail: action.detail,
        providers: [...action.providers],
        estimateUsd: { min: action.minUsd, max: action.maxUsd },
        maxRuns,
        commands: repos.map((repo) => action.command(repo)),
      });
    }
  }

  return {
    month,
    providers,
    total: { budgetUsd: totalBudget, spentUsd: totalSpent, remainingUsd: totalRemaining, spentRatio },
    unattributedUsd,
    spendUnknown,
    spendKnown: !spendUnknown,
    expired,
    byRepo: finalizeMap(byRepo),
    byLayer: finalizeMap(byLayer),
    nearCap,
    mode: mode === 'utilize' && menu.length === 0 ? 'conserve' : mode,
    menu,
    flagshipRepos: repos,
    daysRemaining,
  };
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const pct = (r) => (Number.isFinite(r) ? `${(r * 100).toFixed(1)}%` : '∞');
const cell = (v) => String(v ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const PROVIDER_LABEL = { anthropic: 'Anthropic (Claude)', openai: 'OpenAI' };

export function formatMonthlyReportIssue(report, { collector = null, sources = [], warnings = [], generatedAt = new Date() } = {}) {
  const r = report;
  const unconfigured = !!collector && !collector.configured;
  const title = r.spendUnknown
    ? `AI Cost Report ${r.month} — spend unknown (${unconfigured ? 'cost collector not configured' : 'collector unavailable'})`
    : r.expired
      ? `AI Cost Report ${r.month} — month closed`
      : `AI Cost Report ${r.month} — ${usd(r.total.remainingUsd)} credit remaining`;
  const lines = [
    `## 💳 AI Cost Report — ${r.month} (month to date)`,
    '',
    `Generated ${generatedAt.toISOString()} · ${r.daysRemaining} day(s) left before this month's credit expires.`,
    '',
    '| Provider | Budget | Spent (MTD) | Used | Remaining (expiring) |',
    '|---|---:|---:|---:|---:|',
  ];
  for (const p of PROVIDERS) {
    const v = r.providers[p];
    lines.push(`| ${PROVIDER_LABEL[p]} | ${usd(v.budgetUsd)} | ${usd(v.spentUsd)} | ${pct(v.spentRatio)} | ${usd(v.remainingUsd)} |`);
  }
  if (r.unattributedUsd > 0) lines.push(`| Unattributed (total-only records) | — | ${usd(r.unattributedUsd)} | — | — |`);
  lines.push(`| **Total** | **${usd(r.total.budgetUsd)}** | **${usd(r.total.spentUsd)}** | **${pct(r.total.spentRatio)}** | **${usd(r.total.remainingUsd)}** |`);

  if (r.spendUnknown && unconfigured) {
    lines.push('', '> ⚠️ Cost collector not configured (`COST_WEBHOOK_URL` unset) and no local cost records were supplied — month-to-date spend is **unknown**, so the figures above are not real spend and no surplus runs are recommended.');
  } else if (r.spendUnknown) {
    lines.push('', `> ⚠️ Collector summary unavailable (${cell(collector?.error ?? 'unknown error')}); month-to-date spend is **unknown**, so the figures above are incomplete and no surplus runs are recommended.`);
  } else if (collector && !collector.configured) {
    lines.push('', '> ℹ️ Cost collector not configured (`COST_WEBHOOK_URL` unset) — spend shown is only what local records report (**$0.00** when none).');
  } else if (collector?.attempted && !collector.ok) {
    lines.push('', `> ⚠️ Cost collector summary unavailable (${cell(collector.error)}); collector spend is omitted, so the remaining credit may be overstated.`);
  }

  lines.push('', '### Spend by layer', '');
  if (r.byLayer.length) {
    lines.push('| Layer | Anthropic | OpenAI | Total |', '|---|---:|---:|---:|');
    for (const l of r.byLayer) lines.push(`| ${cell(l.key)} | ${usd(l.anthropicUsd)} | ${usd(l.openaiUsd)} | ${usd(l.totalUsd)} |`);
  } else lines.push('_No spend recorded._');

  lines.push('', '### Spend by repository', '');
  if (r.byRepo.length) {
    lines.push('| Repository | Anthropic | OpenAI | Total |', '|---|---:|---:|---:|');
    for (const l of r.byRepo) lines.push(`| ${cell(l.key)} | ${usd(l.anthropicUsd)} | ${usd(l.openaiUsd)} | ${usd(l.totalUsd)} |`);
  } else lines.push('_No spend recorded._');

  lines.push('', '### Surplus credit utilization', '');
  if (r.mode === 'unknown') {
    lines.push('⚠️ **Spend unknown:** the cost collector summary is unavailable, so surplus dispatch recommendations are withheld. Re-run once the collector is healthy.');
  } else if (r.mode === 'expired') {
    lines.push(`ℹ️ **Month closed:** ${r.month} is over; its credit has expired, so no surplus runs are recommended.`);
  } else if (r.mode === 'utilize') {
    lines.push(`**${usd(r.total.remainingUsd)}** of this month's credit is still unused and expires at month end. Suggested runs (estimates per run):`, '');
    r.menu.forEach((m, i) => {
      lines.push(`${i + 1}. **${m.title}** — ~${usd(m.estimateUsd.min)}–${usd(m.estimateUsd.max)}/run (${m.providers.map((p) => PROVIDER_LABEL[p]).join(' + ')}; up to ${m.maxRuns} run(s) at the upper estimate)`);
      lines.push(`   - ${m.detail}`);
      for (const c of m.commands) lines.push(`   - \`${c.replace(/`/g, "'")}\``);
    });
    if (!r.flagshipRepos.length) lines.push('', '_Tip: pass `flagship_repos` (Tier S repos) to get ready-to-run dispatch commands._');
  } else {
    const why = r.nearCap
      ? `${pct(r.total.spentRatio)} of the monthly budget is already spent (≥ ${pct(NEAR_CAP_RATIO)})`
      : `only ${usd(r.total.remainingUsd)} remains (below the ${usd(SURPLUS_THRESHOLD_USD)} utilization threshold, or no provider can cover an extra run)`;
    lines.push(`⚠️ **Conserve budget:** ${why}. Keep routine Layer 1 PR guards only; postpone manual Layer 2 / Layer 5 / \`deep-audit\` dispatches until next month.`);
  }

  if (sources.length || warnings.length) {
    lines.push('', '<details><summary>Data sources & warnings</summary>', '');
    lines.push(`- Sources: ${sources.length ? sources.map(cell).join(', ') : 'none'}`);
    for (const w of warnings) lines.push(`- ⚠️ ${cell(w)}`);
    lines.push('', '</details>');
  }
  lines.push('', '_Estimates are approximate; actual cost depends on repository size and model output._');

  return { title, body: buildMarkedComment(monthlyReportMarker(r.month), `${lines.join('\n')}\n`) };
}

// ---------------------------------------------------------------------------
// Issue upsert
// ---------------------------------------------------------------------------

async function githubJson(fetchImpl, url, { method = 'GET', token, body } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'repo-autopilot',
    Authorization: `Bearer ${token}`,
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, init);
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const err = new Error(`GitHub API ${method} ${new URL(url).pathname} failed with HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/**
 * Create the month's report Issue, or PATCH the open one carrying the month marker.
 * @returns {Promise<{ action: 'created'|'updated'|'skipped-incomplete-scan', issueNumber: number|null, url: string|null, labeled?: boolean }>}
 */
export const MAX_ISSUE_SCAN_PAGES = 10;

/**
 * Whether an Issue author may own the report: a bot / automation account, or `expectedAuthor`.
 * Lightweight mocks without `user` stay compatible.
 */
export function isTrustedReportAuthor(user, expectedAuthor = null) {
  if (user === undefined || user === null) return true;
  if (!isPlainObject(user)) return false;
  const login = typeof user.login === 'string' ? user.login : '';
  if (expectedAuthor && login.toLowerCase() === String(expectedAuthor).toLowerCase()) return true;
  return user.type === 'Bot' || login.endsWith('[bot]');
}

/** Paged open-Issue scan for the month marker, restricted to trusted (bot / expected) authors. */
async function findReportIssue({ base, marker, token, fetchImpl, expectedAuthor, maxPages = MAX_ISSUE_SCAN_PAGES }) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'repo-autopilot', Authorization: `Bearer ${token}` };
  for (let page = 1; page <= maxPages; page++) {
    const url = `${base}/issues?state=open&per_page=100&page=${page}`;
    const res = await fetchImpl(url, { method: 'GET', headers });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error(`GitHub API GET ${new URL(url).pathname} failed with HTTP ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    const items = text ? JSON.parse(text) : [];
    if (!Array.isArray(items)) throw new Error('GitHub API returned a non-array Issue list');
    const hit = items.find((it) => isPlainObject(it) && !it.pull_request && typeof it.body === 'string' && it.body.includes(marker) && isTrustedReportAuthor(it.user, expectedAuthor));
    if (hit) return hit;
    if (!items.length || !/rel="next"/.test(String(res.headers?.get?.('link') ?? ''))) return null;
  }
  const err = new Error(`scanned ${maxPages} page(s) of open issues without finding the marker but more pages remain`);
  err.code = 'INCOMPLETE_SCAN';
  throw err;
}

export async function upsertMonthlyReportIssue({ owner, repo, month, title, body, token, expectedAuthor = null, fetchImpl = globalThis.fetch, apiBaseUrl = DEFAULT_API_BASE_URL, logger = console }) {
  if (!token) throw new Error('GitHub token is required (GITHUB_TOKEN / GH_TOKEN) unless --dry-run is set');
  const marker = monthlyReportMarker(month);
  const base = `${String(apiBaseUrl).replace(/\/+$/, '')}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  let existing;
  try {
    existing = await findReportIssue({ base, marker, token, fetchImpl, expectedAuthor });
  } catch (err) {
    if (err?.code === 'INCOMPLETE_SCAN') {
      logger.warn?.(`::warning::monthly-cost-report: open-Issue scan incomplete; not creating a possibly duplicate ${month} report Issue.`);
      return { action: 'skipped-incomplete-scan', issueNumber: null, url: null };
    }
    throw err;
  }
  if (existing) {
    const updated = await githubJson(fetchImpl, `${base}/issues/${Number(existing.number)}`, { method: 'PATCH', token, body: { title, body } });
    return { action: 'updated', issueNumber: updated?.number ?? existing.number, url: updated?.html_url ?? existing.html_url ?? null };
  }
  try {
    const created = await githubJson(fetchImpl, `${base}/issues`, { method: 'POST', token, body: { title, body, labels: [REPORT_LABEL] } });
    return { action: 'created', issueNumber: created?.number ?? null, url: created?.html_url ?? null, labeled: true };
  } catch (err) {
    if (err?.status !== 422) throw err;
    logger.warn?.(`::warning::monthly-cost-report: could not apply label "${REPORT_LABEL}" (HTTP 422); creating the Issue without labels.`);
    const created = await githubJson(fetchImpl, `${base}/issues`, { method: 'POST', token, body: { title, body } });
    return { action: 'created', issueNumber: created?.number ?? null, url: created?.html_url ?? null, labeled: false };
  }
}

// ---------------------------------------------------------------------------
// Orchestration & CLI
// ---------------------------------------------------------------------------

export async function runMonthlyCostReport(options = {}) {
  const {
    env = process.env,
    month: monthInput = null,
    anthropicBudgetUsd = DEFAULT_BUDGET_USD,
    openaiBudgetUsd = DEFAULT_BUDGET_USD,
    recordsJsonPath = null,
    records = null,
    webhookSummaryUrl = env?.COST_WEBHOOK_URL ?? '',
    webhookToken = env?.COST_WEBHOOK_TOKEN ?? '',
    flagshipRepos = [],
    repository = env?.GITHUB_REPOSITORY ?? '',
    token = env?.GITHUB_TOKEN || env?.GH_TOKEN || '',
    summaryPath = env?.GITHUB_STEP_SUMMARY || null,
    dryRun = false,
    fetchImpl = globalThis.fetch,
    readFileImpl = readFile,
    appendFileImpl = appendFile,
    apiBaseUrl = env?.GITHUB_API_URL || DEFAULT_API_BASE_URL,
    now = () => new Date(),
    logger = console,
  } = options;
  const at = now();
  const month = assertMonth(monthInput && String(monthInput).trim() ? String(monthInput).trim() : currentUtcMonth(at));

  const data = await fetchMonthlyCostData({ month, records, recordsJsonPath, webhookSummaryUrl, webhookToken, fetchImpl, readFileImpl, skipWebhook: dryRun });
  for (const w of data.warnings) logger.warn?.(`::warning::monthly-cost-report: ${w}`);
  // Spend is known only from a successful collector read, or (collector unconfigured / skipped in
  // dry-run) from local records actually supplied. No telemetry at all is "unknown", never "$0".
  const hasLocalRecords = Array.isArray(records) || data.sources.some((s) => s.startsWith('records file'));
  const spendKnown = data.collector.configured && data.collector.attempted ? data.collector.ok : hasLocalRecords;
  const report = computeCreditBalanceAndMenu({
    month,
    records: data.records,
    aggregates: data.aggregates,
    budgets: { anthropic: parseBudget(anthropicBudgetUsd, DEFAULT_BUDGET_USD, '--anthropic-budget-usd'), openai: parseBudget(openaiBudgetUsd, DEFAULT_BUDGET_USD, '--openai-budget-usd') },
    flagshipRepos,
    now: at,
    spendUnknown: data.collector.attempted && !data.collector.ok,
    spendKnown,
  });
  const { title, body } = formatMonthlyReportIssue(report, { collector: data.collector, sources: data.sources, warnings: data.warnings, generatedAt: at });

  let summaryWritten = false;
  if (summaryPath) {
    try {
      await appendFileImpl(summaryPath, `${body}\n`, 'utf8');
      summaryWritten = true;
    } catch (err) {
      logger.warn?.(`::warning::monthly-cost-report: cannot write step summary (${err?.code ?? err?.message})`);
    }
  }

  let issue;
  if (dryRun) {
    logger.log?.(`# ${title}\n\n${body}`);
    issue = { action: 'dry-run', issueNumber: null, url: null };
  } else {
    const [owner, repo, extra] = String(repository ?? '').split('/');
    if (!owner || !repo || extra !== undefined) throw new Error(`--repo must be "owner/name" (got ${JSON.stringify(repository)})`);
    issue = await upsertMonthlyReportIssue({ owner, repo, month, title, body, token, fetchImpl, apiBaseUrl, logger });
    logger.log?.(`monthly-cost-report: ${issue.action} Issue${issue.issueNumber ? ` #${issue.issueNumber}` : ''} for ${month}`);
  }
  return { month, report, title, body, issue, collector: data.collector, warnings: data.warnings, summaryWritten };
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      month: { type: 'string' },
      'anthropic-budget-usd': { type: 'string' },
      'openai-budget-usd': { type: 'string' },
      'records-json': { type: 'string' },
      'webhook-summary-url': { type: 'string' },
      'flagship-repos': { type: 'string' },
      repo: { type: 'string' },
      'summary-path': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });
  return runMonthlyCostReport({
    env,
    month: values.month ?? null,
    anthropicBudgetUsd: values['anthropic-budget-usd'] ?? DEFAULT_BUDGET_USD,
    openaiBudgetUsd: values['openai-budget-usd'] ?? DEFAULT_BUDGET_USD,
    recordsJsonPath: values['records-json'] || null,
    webhookSummaryUrl: values['webhook-summary-url'] || env.COST_WEBHOOK_URL || '',
    webhookToken: env.COST_WEBHOOK_TOKEN || '',
    flagshipRepos: parseRepoList(values['flagship-repos'] ?? ''),
    repository: values.repo || env.GITHUB_REPOSITORY || '',
    summaryPath: values['summary-path'] ?? (env.GITHUB_STEP_SUMMARY || null),
    dryRun: values['dry-run'],
    ...deps,
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (err) {
    console.error(`::error::monthly-cost-report: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
