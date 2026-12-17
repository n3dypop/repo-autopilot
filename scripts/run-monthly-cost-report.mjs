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
import { COST_STEP_LOG_START_MARKER, roundUsd, redactUrls, redactSecret, stripCredentialQuery, VALID_LAYERS, loadPricing, DEFAULT_PRICING_PATH } from './lib/cost-tracker.mjs';
import { buildMarkedComment, DEFAULT_API_BASE_URL } from './lib/github-comment.mjs';
import { checkPricingFreshness } from './validate-repo.mjs';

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
 * Deduplicate raw cost records carrying a run identity `(repository, run_id, run_attempt, layer[, provider])`.
 * Matches Firestore `doc(id).set(doc)` upsert semantics (latest record wins) while leaving ad-hoc records
 * without `run_id` / `runId` untouched.
 */
export function deduplicateRawCostRecords(rawRecords = []) {
  const out = [];
  const indexByKey = new Map();
  let duplicatesRemoved = 0;
  for (const rec of Array.isArray(rawRecords) ? rawRecords : []) {
    if (!isPlainObject(rec)) {
      out.push(rec);
      continue;
    }
    const rawRunId = rec.run_id ?? rec.runId ?? null;
    const runId = rawRunId !== null && rawRunId !== undefined ? String(rawRunId).trim() : '';
    if (!runId) {
      out.push(rec);
      continue;
    }
    const repo = typeof rec.repository === 'string' && rec.repository.trim() ? rec.repository.trim().toLowerCase() : '(unknown)';
    const attempt = String(rec.run_attempt ?? rec.runAttempt ?? '1').trim() || '1';
    const rawLayer = typeof rec.layer === 'string' && rec.layer.trim() ? rec.layer.trim().toLowerCase() : 'other';
    const providerTag = typeof rec.provider === 'string' && rec.provider.trim() ? `::${rec.provider.trim().toLowerCase()}` : '';
    const key = `${repo}::${runId}::${attempt}::${rawLayer}${providerTag}`;
    if (indexByKey.has(key)) {
      out[indexByKey.get(key)] = rec;
      duplicatesRemoved++;
    } else {
      indexByKey.set(key, out.length);
      out.push(rec);
    }
  }
  return { records: out, duplicatesRemoved };
}

/** Extract any unpriced model names recorded on raw cost records (`unpriced_models` or `openai[].priced === false`). */
export function extractUnpricedModels(rawRecords = []) {
  const names = new Set();
  for (const rec of Array.isArray(rawRecords) ? rawRecords : []) {
    if (!isPlainObject(rec)) continue;
    if (Array.isArray(rec.unpriced_models)) {
      for (const m of rec.unpriced_models) if (typeof m === 'string' && m.trim()) names.add(m.trim());
    }
    if (Array.isArray(rec.openai)) {
      for (const item of rec.openai) {
        if (isPlainObject(item) && item.priced === false && typeof item.model === 'string' && item.model.trim()) {
          names.add(item.model.trim());
        }
      }
    }
  }
  return [...names].sort();
}

const isValidUsd = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000;

function extractAuthoritativeCostStepSection(rawLog) {
  const src = String(rawLog ?? '');
  if (!src) return '';
  const hasAnyStepGroups = /^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?##\[group\]/m.test(src);
  let bestStart = -1;

  // 1. Real GitHub Actions `##[group]Run ...` step header for the workflow `Record AI cost` command:
  //    must start with the workflow's `if [ "$GUARD_RUN" != "true" ]`, `if [ "$CFG_RUN" != "true" ]`,
  //    `if [ -f /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs ]`, or direct `node /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs`
  //    line (stripping GitHub's `\x1b[36;1m` ANSI escapes) and contain an actual `node /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs`
  //    command line with `--layer`, never an arbitrary `echo` or child step.
  const stripAnsi = (s) => String(s ?? '').replace(/\u001b\[[0-9;]*m/g, '');
  const groupRe = /^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?##\[group\]Run ([^\r\n]*)([\s\S]*?)^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?##\[endgroup\][ \t]*\r?$/gm;
  for (const m of src.matchAll(groupRe)) {
    const firstCmdLine = stripAnsi(m[1]).trim();
    const cleanBody = stripAnsi(m[0]);
    const validFirstLine =
      /^(?:if\s+\[\s+"?\$(?:GUARD_RUN|CFG_RUN)"?\s*!=\s*"true"\s*\];\s*then|if\s+\[\s+-f\s+["']?\/tmp\/repo-autopilot\/scripts\/lib\/cost-tracker\.mjs["']?\s*\];\s*then|(?:node|"\$\{ENGINE_NODE:-node\}")\s+["']?\/tmp\/repo-autopilot\/scripts\/lib\/cost-tracker\.mjs["']?\b)/.test(firstCmdLine);
    const hasNodeInvocationLine =
      /(?:^|\r?\n)(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?(?:##\[group\]Run )?[ \t]*(?:node|"\$\{ENGINE_NODE:-node\}")\s+["']?\/tmp\/repo-autopilot\/scripts\/lib\/cost-tracker\.mjs["']?\b/.test(cleanBody);
    const isWorkflowCostStep = validFirstLine && hasNodeInvocationLine && /--layer\b/.test(cleanBody);
    if (!/##\[group\]/.test(m[2]) && isWorkflowCostStep) {
      const afterEndgroup = m.index + m[0].length;
      if (afterEndgroup > bestStart) bestStart = afterEndgroup;
    }
  }

  // 2. Explicit `##[group]Record AI cost` step boundary (used by step-grouped logs/fixtures).
  const namedGroupRe = /^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?##\[group\]Record AI cost[ \t]*\r?$/gm;
  for (const m of src.matchAll(namedGroupRe)) {
    const afterLine = m.index + m[0].length;
    if (afterLine > bestStart) bestStart = afterLine;
  }

  // 3. Bare `cost-tracker-step-begin: v1` marker is accepted ONLY in step-headerless single-step log excerpts
  //    (when `##[group]` headers exist, a subsequent step cannot forge `cost-tracker-step-begin: v1` to supersede step 1/2).
  if (!hasAnyStepGroups && bestStart < 0) {
    const markerRe = /^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?cost-tracker-step-begin: v1[ \t]*\r?$/gm;
    for (const m of src.matchAll(markerRe)) {
      const afterLine = m.index + m[0].length;
      if (afterLine > bestStart) bestStart = afterLine;
    }
  }

  if (bestStart < 0) return '';
  const tail = src.slice(bestStart);
  // Terminate at the start of any subsequent GitHub Actions step (`##[group]`) so later steps cannot overwrite records.
  const nextStepMatch = tail.match(/^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?##\[group\]/m);
  return nextStepMatch ? tail.slice(0, nextStepMatch.index) : tail;
}

function buildAllowlistedLogRecord(rec, fallbackMeta = {}) {
  const cUsd = roundUsd(isPlainObject(rec.claude) ? Number(rec.claude.usd ?? 0) : Number(rec.anthropic_usd ?? rec.claude_usd ?? 0));
  const oUsd = roundUsd(Number(rec.openai_usd ?? 0));
  const claudeModel = isPlainObject(rec.claude) && typeof rec.claude.model === 'string' && rec.claude.model.trim()
    ? rec.claude.model.trim().slice(0, 120)
    : null;
  const unpricedModels = Array.isArray(rec.unpriced_models)
    ? [...new Set(rec.unpriced_models.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim().slice(0, 120)))].slice(0, 20)
    : [];
  return {
    schema_version: 1,
    repository: fallbackMeta.repository || '(unknown)',
    run_id: fallbackMeta.runId ?? null,
    run_attempt: String(fallbackMeta.runAttempt ?? '1'),
    timestamp: fallbackMeta.timestamp || null,
    layer: String(rec.layer).trim().toLowerCase(),
    tier: typeof rec.tier === 'string' && rec.tier.trim() ? rec.tier.trim().slice(0, 16) : null,
    claude: { model: claudeModel, usd: cUsd },
    openai_usd: oUsd,
    total_usd: roundUsd(cUsd + oUsd),
    ...(unpricedModels.length > 0 ? { unpriced_models: unpricedModels } : {}),
    ...(rec.pricing_uncertain === true ? { pricing_uncertain: true } : {}),
  };
}

/**
 * Parse embedded cost records from `$GITHUB_STEP_SUMMARY` Markdown or GitHub Actions job logs.
 * Supports:
 *  1. `<!-- autopilot-cost-record {...} -->` (step summaries only; disabled when `allowHtmlComments === false`)
 *  2. `cost-tracker-record: {...}`
 *  3. Legacy `cost-tracker: layer=<L> tier=<T> claude=$<C> openai=$<O> total=$<S>` stdout lines
 *
 * When `authoritativeMeta === true` (raw job logs):
 *  - Requires an explicit cost-recording step boundary (`${COST_STEP_LOG_START_MARKER}` or `##[group]Run ... cost-tracker.mjs ... ##[endgroup]`).
 *  - Matches only line-anchored `cost-tracker-record:` / `cost-tracker:` emissions in chronological order (taking the final emission).
 *  - Builds a strict allowlisted normalized record using authoritative `(repository, run_id, run_attempt, timestamp)` metadata,
 *    dropping untrusted `month`, `provider`, `usd`, or extra payload fields.
 */
export function parseEmbeddedCostRecordsFromText(text, fallbackMeta = {}, options = {}) {
  const { authoritativeMeta = false, allowHtmlComments = !authoritativeMeta } = options;
  const rawSrc = String(text ?? '');
  if (!rawSrc) return [];

  const isSchemaValidRecord = (rec) => {
    if (!isPlainObject(rec)) return false;
    if (rec.schema_version !== undefined && rec.schema_version !== 1) return false;
    if (typeof rec.layer !== 'string' || !VALID_LAYERS.includes(rec.layer.trim().toLowerCase())) return false;
    const rawClaudeUsd = isPlainObject(rec.claude) ? rec.claude.usd : (rec.anthropic_usd ?? rec.claude_usd);
    const rawOpenAiUsd = rec.openai_usd;
    return isValidUsd(rawClaudeUsd) && isValidUsd(rawOpenAiUsd);
  };

  if (authoritativeMeta) {
    const stepSection = extractAuthoritativeCostStepSection(rawSrc);
    if (!stepSection) return [];
    let lastAccepted = null;
    for (const rawLine of stepSection.split(/\r?\n/)) {
      const stripped = rawLine.replace(/^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?/, '');
      const jsonMatch = stripped.match(/^cost-tracker-record:\s*(\{.*\})\s*$/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[1]);
          if (isSchemaValidRecord(parsed)) lastAccepted = buildAllowlistedLogRecord(parsed, fallbackMeta);
        } catch { /* ignore malformed line */ }
        continue;
      }
      const legacyMatch = stripped.match(/^cost-tracker:\s+layer=([A-Za-z0-9_-]+)\s+tier=([A-Za-z0-9_?-]+)\s+claude=\$([0-9.]+)\s+openai=\$([0-9.]+)\s+total=\$([0-9.]+)\s*$/);
      if (legacyMatch) {
        const rec = {
          schema_version: 1,
          layer: legacyMatch[1],
          tier: legacyMatch[2],
          claude: { usd: Number(legacyMatch[3]) },
          openai_usd: Number(legacyMatch[4]),
          total_usd: Number(legacyMatch[5]),
        };
        if (isSchemaValidRecord(rec)) lastAccepted = buildAllowlistedLogRecord(rec, fallbackMeta);
      }
    }
    return lastAccepted ? [lastAccepted] : [];
  }

  const applySummaryMeta = (rec) => ({
    ...rec,
    repository: rec.repository || fallbackMeta.repository || '(unknown)',
    run_id: rec.run_id ?? rec.runId ?? fallbackMeta.runId ?? null,
    run_attempt: rec.run_attempt ?? rec.runAttempt ?? fallbackMeta.runAttempt ?? '1',
    timestamp: rec.timestamp || fallbackMeta.timestamp || null,
  });

  const found = [];
  if (allowHtmlComments) {
    for (const m of rawSrc.matchAll(/<!--\s*autopilot-cost-record\s+([\s\S]*?)\s*-->/g)) {
      try {
        const parsed = JSON.parse(m[1]);
        if (isPlainObject(parsed)) found.push(applySummaryMeta(parsed));
      } catch { /* ignore malformed comment */ }
    }
  }
  for (const m of rawSrc.matchAll(/(?:^|\r?\n)(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?cost-tracker-record:\s*(\{[^\r\n]*\})/g)) {
    try {
      const parsed = JSON.parse(m[1]);
      if (isPlainObject(parsed)) found.push(applySummaryMeta(parsed));
    } catch { /* ignore malformed line */ }
  }
  if (found.length > 0) return found;

  const legacyMatches = [];
  for (const m of rawSrc.matchAll(/(?:^|\r?\n)(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T[0-9:.]+Z )?cost-tracker:\s+layer=([A-Za-z0-9_-]+)\s+tier=([A-Za-z0-9_?-]+)\s+claude=\$([0-9.]+)\s+openai=\$([0-9.]+)\s+total=\$([0-9.]+)/g)) {
    legacyMatches.push(applySummaryMeta({
      schema_version: 1,
      layer: m[1],
      tier: m[2],
      claude: { usd: Number(m[3]) || 0 },
      openai_usd: Number(m[4]) || 0,
      total_usd: Number(m[5]) || 0,
    }));
  }
  return legacyMatches;
}

const AI_WORKFLOW_FILES = Object.freeze(['ai-qa-events.yml', 'ai-qa-schedules.yml']);

/**
 * GCP-free fallback: collect month-to-date cost records directly from GitHub Actions workflow runs & job logs.
 * - Paginates workflow runs and per-attempt jobs (`1..run_attempt`) so busy repos and retried runs are complete.
 * - Tracks `complete`: ANY HTTP failure (except 404 on an absent workflow file), malformed JSON, or page-cap
 *   truncation marks `complete: false` so `spendKnown` stays `false` and surplus recommendations are withheld.
 * - Obeys AGENTS.md §3 `403 PERMISSION_DENIED` stop rule: halts immediately on returned or thrown 403.
 */
export async function collectGitHubActionsCosts({
  repos = [],
  month,
  token = '',
  apiBaseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = globalThis.fetch,
  maxPagesPerQuery = 10,
} = {}) {
  assertMonth(month);
  const warnings = [];
  const records = [];
  const targetRepos = parseRepoList(repos).filter((r) => r.includes('/'));
  if (!token || targetRepos.length === 0) {
    return { attempted: false, ok: false, complete: false, stoppedOn403: false, records: [], warnings };
  }
  const [, y, m] = month.match(MONTH_RE);
  const lastDay = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
  // Include a 31-day lookback window before month start because GitHub permits re-running workflow runs up to
  // 30 days after initial creation; each attempt is then attributed to the month of its own cost-step timestamp.
  const lookbackStart = new Date(Date.UTC(Number(y), Number(m) - 1, 1 - 31)).toISOString().slice(0, 10);
  const createdRange = `${lookbackStart}..${month}-${String(lastDay).padStart(2, '0')}`;
  const baseApi = String(apiBaseUrl).replace(/\/+$/, '');
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'repo-autopilot',
    Authorization: `Bearer ${token}`,
  };
  const sanitizeErr = (err) => redactUrls(redactSecret(String(err?.message ?? err), token)).slice(0, 240);
  const is403Err = (err) =>
    err?.status === 403 ||
    err?.statusCode === 403 ||
    err?.response?.status === 403 ||
    err?.cause?.status === 403 ||
    /\b403\b|PERMISSION_DENIED/i.test(String(err?.message ?? ''));
  let complete = true;

  const safeFetch = async (url, label, { allow404 = false, asJson = true } = {}) => {
    let res;
    try {
      res = await fetchImpl(url, { method: 'GET', headers });
    } catch (err) {
      if (is403Err(err)) return { stop403: true, data: null };
      complete = false;
      warnings.push(`GitHub Actions cost scan request failed (${label}): ${sanitizeErr(err)}`);
      return { stop403: false, notFound: false, ok: false, data: null, res: null };
    }
    if (res.status === 403) return { stop403: true, data: null };
    if (allow404 && res.status === 404) return { stop403: false, notFound: true, ok: false, data: null, res };
    if (!res.ok) {
      complete = false;
      warnings.push(`GitHub Actions cost scan HTTP ${res.status} (${label})`);
      return { stop403: false, notFound: false, ok: false, data: null, res };
    }
    let raw;
    try {
      raw = await res.text();
    } catch (err) {
      if (is403Err(err)) return { stop403: true, data: null };
      complete = false;
      warnings.push(`GitHub Actions cost scan unreadable body (${label}): ${sanitizeErr(err)}`);
      return { stop403: false, notFound: false, ok: false, data: null, res };
    }
    if (!asJson) return { stop403: false, notFound: false, ok: true, data: raw, res };
    try {
      return { stop403: false, notFound: false, ok: true, data: raw ? JSON.parse(raw) : {}, res };
    } catch {
      complete = false;
      warnings.push(`GitHub Actions cost scan received malformed JSON (${label})`);
      return { stop403: false, notFound: false, ok: false, data: null, res };
    }
  };

  const fetchPagedList = async (buildPageUrl, listKey, label, { allow404FirstPage = false } = {}) => {
    const items = [];
    const seenIds = new Set();
    let usesDistinctIds = false;
    for (let page = 1; page <= maxPagesPerQuery; page++) {
      const r = await safeFetch(buildPageUrl(page), `${label} page ${page}`, { allow404: allow404FirstPage && page === 1 });
      if (r.stop403) return { stop403: true, notFound: false, items };
      if (r.notFound) return { stop403: false, notFound: true, items: [] };
      if (!r.ok) return { stop403: false, notFound: false, items };
      const batch = Array.isArray(r.data?.[listKey]) ? r.data[listKey] : null;
      if (!batch) {
        complete = false;
        warnings.push(`GitHub Actions cost scan missing ${listKey} array (${label})`);
        return { stop403: false, notFound: false, items };
      }
      const totalCount = Number(r.data?.total_count);
      const hasTotal = Number.isInteger(totalCount) && totalCount >= 0;
      const effectiveCount = () => (usesDistinctIds ? seenIds.size : items.length);
      if (!batch.length) {
        if (hasTotal && effectiveCount() < totalCount) {
          complete = false;
          warnings.push(`GitHub Actions cost scan short result (${effectiveCount()}/${totalCount}) (${label})`);
        }
        return { stop403: false, notFound: false, items };
      }
      let newDistinct = 0;
      for (const it of batch) {
        if (it && (typeof it.id === 'number' || typeof it.id === 'string')) {
          usesDistinctIds = true;
          const idKey = String(it.id);
          if (seenIds.has(idKey)) continue;
          seenIds.add(idKey);
          newDistinct++;
          items.push(it);
        } else {
          newDistinct++;
          items.push(it);
        }
      }
      const hasLinkNext = /rel="next"/.test(String(r.res?.headers?.get?.('link') ?? ''));
      if (newDistinct === 0 && (hasLinkNext || (hasTotal && effectiveCount() < totalCount))) {
        complete = false;
        warnings.push(`GitHub Actions cost scan received duplicate page items (${effectiveCount()}/${totalCount}) (${label})`);
        return { stop403: false, notFound: false, items };
      }
      const moreByTotal = hasTotal && effectiveCount() < totalCount;
      const moreByFullPage = !hasTotal && batch.length === 100;
      if (!hasLinkNext && !moreByTotal && !moreByFullPage) return { stop403: false, notFound: false, items };
      if (page === maxPagesPerQuery) {
        complete = false;
        warnings.push(`GitHub Actions cost scan truncated after ${maxPagesPerQuery} pages (${label}); telemetry is incomplete`);
      }
    }
    return { stop403: false, notFound: false, items };
  };

  for (const slug of targetRepos) {
    const [owner, repo] = slug.split('/');
    const repoRunsMap = new Map();
    let accessibleWorkflowEndpoints = 0;

    // Query exact workflow file identities only (`ai-qa-events.yml`, `ai-qa-schedules.yml`) — never trust
    // arbitrary workflow display names across `/actions/runs`.
    for (const wf of AI_WORKFLOW_FILES) {
      const wfRes = await fetchPagedList(
        (page) => `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(wf)}/runs?created=${encodeURIComponent(createdRange)}&per_page=100&page=${page}`,
        'workflow_runs',
        `${slug} ${wf} runs`,
        { allow404FirstPage: true },
      );
      if (wfRes.stop403) {
        warnings.push(`GitHub Actions cost scan stopped on HTTP 403 PERMISSION_DENIED (${slug}); ensure COST_REPORT_PAT grants Actions: Read-only`);
        return { attempted: true, ok: false, complete: false, stoppedOn403: true, records, warnings };
      }
      if (!wfRes.notFound) {
        accessibleWorkflowEndpoints++;
        for (const run of wfRes.items) {
          if (!run?.id || run?.status !== 'completed') continue;
          if (typeof run.path === 'string' && run.path && !/\/ai-qa-(?:events|schedules)\.yml$/i.test(run.path)) continue;
          repoRunsMap.set(String(run.id), run);
        }
      }
    }
    if (accessibleWorkflowEndpoints === 0) {
      complete = false;
      warnings.push(`GitHub Actions cost scan could not access ai-qa-events.yml or ai-qa-schedules.yml on ${slug} (404 / insufficient COST_REPORT_PAT repository scope)`);
      continue;
    }

    for (const run of repoRunsMap.values()) {
      const rawMaxAttempt = Math.max(1, Number(run.run_attempt) || 1);
      if (rawMaxAttempt > 50) {
        complete = false;
        warnings.push(`GitHub Actions cost scan capped run ${run.id} at 50 attempts (reported ${rawMaxAttempt})`);
      }
      const maxAttempt = Math.min(50, rawMaxAttempt);
      const seenJobIds = new Set();
      for (let attempt = 1; attempt <= maxAttempt; attempt++) {
        let jobsList = await fetchPagedList(
          (page) => `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
          'jobs',
          `${slug} run ${run.id} attempt ${attempt} jobs`,
          { allow404FirstPage: attempt === 1 && maxAttempt === 1 },
        );
        if (jobsList.stop403) {
          warnings.push(`GitHub Actions cost scan stopped on HTTP 403 PERMISSION_DENIED (${slug} jobs); ensure COST_REPORT_PAT grants Actions: Read-only`);
          return { attempted: true, ok: false, complete: false, stoppedOn403: true, records, warnings };
        }
        if (jobsList.notFound && attempt === 1 && maxAttempt === 1) {
          jobsList = await fetchPagedList(
            (page) => `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${run.id}/jobs?per_page=100&page=${page}`,
            'jobs',
            `${slug} run ${run.id} jobs`,
          );
          if (jobsList.stop403) {
            warnings.push(`GitHub Actions cost scan stopped on HTTP 403 PERMISSION_DENIED (${slug} jobs); ensure COST_REPORT_PAT grants Actions: Read-only`);
            return { attempted: true, ok: false, complete: false, stoppedOn403: true, records, warnings };
          }
        }
        const attemptJobs = [];
        for (const job of jobsList.items) {
          if (!job?.id || seenJobIds.has(String(job.id))) continue;
          seenJobIds.add(String(job.id));
          attemptJobs.push(job);
        }

        // In 2-job privilege-separated workflows (Layer 2 `generate-tests`, Layer 4 `implement-fix`,
        // Layer 5 `implement-prototype`), Job 1 uploads its usage JSON bundle and delegates `Record AI cost`
        // to Job 2 (`verify-and-publish`) in the same attempt.
        const isTwoJobProducer = (j) =>
          /\b(?:generate-tests|prepare-and-test|build-prototype|implement-fix|implement-prototype)\b/i.test(String(j?.name ?? '')) ||
          (Array.isArray(j?.steps) && j.steps.some((s) => /^Upload (?:candidate|fix|prototype) bundle$/i.test(String(s?.name ?? ''))));
        const hasExecutedProducerInMonth = attemptJobs.some((j) => {
          if (j?.status !== 'completed' || j?.conclusion === 'skipped' || !isTwoJobProducer(j)) return false;
          const engSkip = Array.isArray(j?.steps) && j.steps.some(
            (s) => /(?:Fetch|Clone)\s+repo-autopilot/i.test(String(s?.name ?? '')) && (s?.conclusion === 'skipped' || s?.conclusion === 'failure'),
          );
          if (engSkip) return false;
          const jTs = String(j.completed_at || j.started_at || run.updated_at || run.created_at || '');
          return !/^\d{4}-\d{2}/.test(jTs) || jTs.slice(0, 7) === month;
        });
        let verifierRecordedForProducer = false;

        for (const job of attemptJobs) {
          if (job?.status !== 'completed' || job?.conclusion === 'skipped' || !Array.isArray(job?.steps)) continue;
          const engineStepSkipped = job.steps.some(
            (s) => /(?:Fetch|Clone)\s+repo-autopilot/i.test(String(s?.name ?? '')) && (s?.conclusion === 'skipped' || s?.conclusion === 'failure'),
          );
          const anyCostStep = job.steps.find((s) => /Record AI cost/i.test(String(s?.name ?? '')));
          if (!anyCostStep) {
            if (isTwoJobProducer(job)) continue;
            if (!engineStepSkipped) {
              const jobTs = String(job.completed_at || job.started_at || run.updated_at || run.created_at || '');
              if (!/^\d{4}-\d{2}/.test(jobTs) || jobTs.slice(0, 7) === month) {
                complete = false;
                warnings.push(`GitHub Actions cost scan found executed job without Record AI cost step (${slug} run ${run.id} job ${job.id})`);
              }
            }
            continue;
          }
          const bundleDownloadFailed = job.steps.some(
            (s) => /^Download (?:candidate|fix|prototype) bundle$/i.test(String(s?.name ?? '')) && s?.conclusion !== 'success',
          );
          const rawTs = anyCostStep.completed_at || anyCostStep.started_at || job.completed_at || job.started_at || run.updated_at || run.created_at || '';
          const authoritativeTs = typeof rawTs === 'string' && /^\d{4}-\d{2}/.test(rawTs) ? rawTs : `${month}-01T00:00:00Z`;
          // Attribute each attempt to the calendar month in which its `Record AI cost` step actually ran.
          if (authoritativeTs.slice(0, 7) !== month) continue;
          if (anyCostStep.conclusion !== 'success') {
            if (!engineStepSkipped || hasExecutedProducerInMonth) {
              complete = false;
              warnings.push(`GitHub Actions cost scan found non-successful Record AI cost step (${anyCostStep.conclusion ?? 'unknown'}) (${slug} run ${run.id} job ${job.id})`);
            }
            continue;
          }
          if (bundleDownloadFailed && hasExecutedProducerInMonth) {
            complete = false;
            warnings.push(`GitHub Actions cost scan detected failed bundle download before Record AI cost (${slug} run ${run.id} job ${job.id})`);
          }

          const logUrl = `${baseApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${job.id}/logs`;
          const logRes = await safeFetch(logUrl, `${slug} job ${job.id} logs`, { asJson: false });
          if (logRes.stop403) {
            warnings.push(`GitHub Actions job-log cost scan stopped on HTTP 403 PERMISSION_DENIED (${slug}); ensure COST_REPORT_PAT grants Actions: Read-only`);
            return { attempted: true, ok: false, complete: false, stoppedOn403: true, records, warnings };
          }
          if (!logRes.ok) continue;
          const jobAttempt = Number.isInteger(job?.run_attempt) && job.run_attempt > 0 ? job.run_attempt : attempt;
          const parsed = parseEmbeddedCostRecordsFromText(
            logRes.data,
            {
              repository: slug,
              runId: String(run.id),
              runAttempt: String(jobAttempt),
              timestamp: authoritativeTs,
            },
            { authoritativeMeta: true, allowHtmlComments: false },
          );
          if (parsed.length === 0 && (!engineStepSkipped || hasExecutedProducerInMonth)) {
            complete = false;
            warnings.push(`GitHub Actions cost scan found no valid cost-tracker record in completed Record AI cost step (${slug} run ${run.id} job ${job.id})`);
            continue;
          }
          if (parsed.length > 0 && !bundleDownloadFailed) verifierRecordedForProducer = true;
          records.push(...parsed);
        }
        if (hasExecutedProducerInMonth && !verifierRecordedForProducer) {
          complete = false;
          warnings.push(`GitHub Actions cost scan missing verify-and-publish cost record for executed producer job (${slug} run ${run.id} attempt ${attempt})`);
        }
      }
    }
  }
  return { attempted: true, ok: complete, complete, stoppedOn403: false, records, warnings };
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
  discoverGitHubActions = false,
  discoverRepos = [],
  githubActionsToken = '',
  apiBaseUrl = DEFAULT_API_BASE_URL,
  pricingPath = DEFAULT_PRICING_PATH,
  pricingData = null,
  now = new Date(),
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
  let githubDiscoveryAttempted = false;
  let githubDiscoveryComplete = false;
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
  } else if (!url && discoverGitHubActions && !skipWebhook) {
    const cleanDiscoverRepos = parseRepoList(discoverRepos).filter((r) => r.includes('/'));
    if (!githubActionsToken) {
      githubDiscoveryAttempted = true;
      githubDiscoveryComplete = false;
      warnings.push('COST_REPORT_PAT is not configured; GitHub Actions cost discovery skipped and telemetry marked incomplete');
      sources.push('GitHub Actions job logs (incomplete)');
    } else if (cleanDiscoverRepos.length === 0) {
      githubDiscoveryAttempted = true;
      githubDiscoveryComplete = false;
      warnings.push('no tracked repositories configured for GitHub Actions cost discovery; telemetry marked incomplete');
      sources.push('GitHub Actions job logs (incomplete)');
    } else {
      const ghScan = await collectGitHubActionsCosts({
        repos: cleanDiscoverRepos,
        month,
        token: githubActionsToken,
        apiBaseUrl,
        fetchImpl,
      });
      githubDiscoveryAttempted = ghScan.attempted;
      githubDiscoveryComplete = ghScan.attempted && ghScan.complete === true;
      warnings.push(...ghScan.warnings);
      if (ghScan.attempted && ghScan.records.length > 0) {
        rawRecords = rawRecords.concat(ghScan.records);
      }
      if (githubDiscoveryComplete) {
        sources.push('GitHub Actions job logs');
      } else if (ghScan.attempted) {
        sources.push('GitHub Actions job logs (incomplete)');
      }
    }
  }

  const loadedPricing = pricingData ?? await loadPricing(pricingPath).catch(() => null);
  if (loadedPricing) {
    const freshness = checkPricingFreshness(loadedPricing, { now });
    if (freshness.validDate && freshness.stale) {
      warnings.push(`config/pricing.json updated_at (${loadedPricing.updated_at}) is ${freshness.ageDays} days old; review provider token pricing`);
    }
  }

  const deduped = deduplicateRawCostRecords(rawRecords);
  if (deduped.duplicatesRemoved > 0) {
    warnings.push(`${deduped.duplicatesRemoved} duplicate run cost record(s) deduplicated`);
  }
  const unpricedModels = extractUnpricedModels(deduped.records);
  if (unpricedModels.length > 0) {
    warnings.push(`unpriced model(s) encountered (counted as $0): ${unpricedModels.join(', ')}`);
  }

  const records = [];
  let otherMonth = 0;
  let invalid = 0;
  for (const r of deduped.records) {
    const n = normalizeCostRecord(r);
    if (!n) invalid++;
    else if (n.month && n.month !== month) otherMonth++;
    else records.push(n);
  }
  if (invalid) warnings.push(`${invalid} malformed cost record(s) ignored`);
  if (otherMonth) warnings.push(`${otherMonth} record(s) outside ${month} ignored`);

  return {
    month,
    records,
    aggregates,
    sources,
    collector,
    githubDiscoveryOk: githubDiscoveryComplete,
    githubDiscoveryAttempted,
    githubDiscoveryComplete,
    unpricedModels,
    warnings,
  };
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
    title: 'Layer 5 `pm-ideation` — themed deep run (`gpt-6.3-astra`, reasoning `xhigh`)',
    providers: ['openai'],
    minUsd: 0.5,
    maxUsd: 1.5,
    detail: 'Offense-first: themed product backlog review (primary spend is OpenAI `gpt-6.3-astra` `xhigh`; the read-only Claude explorer uses `continue-on-error` if Anthropic credit is low).',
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
    title: '`deep-audit` — PR review / Layer 3 sweep with the deep-audit models (`fable`/`opus` + `gpt-6.3-astra` `xhigh`)',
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
    discoverGitHubActions = false,
    discoverRepos = [],
    githubActionsToken = env?.COST_REPORT_PAT || env?.GITHUB_ACTIONS_READ_TOKEN || '',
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

  const effectiveDiscoverRepos = discoverRepos.length > 0 ? discoverRepos : flagshipRepos;
  const data = await fetchMonthlyCostData({
    month,
    records,
    recordsJsonPath,
    webhookSummaryUrl,
    webhookToken,
    discoverGitHubActions,
    discoverRepos: effectiveDiscoverRepos,
    githubActionsToken,
    apiBaseUrl,
    now: at,
    fetchImpl,
    readFileImpl,
    skipWebhook: dryRun,
  });
  for (const w of data.warnings) logger.warn?.(`::warning::monthly-cost-report: ${w}`);
  // Spend is known only from a successful collector read, a COMPLETE GitHub Actions log scan, or local records
  // (when neither collector nor an incomplete GitHub scan failed). Any incomplete scan marks spendUnknown=true.
  const hasLocalRecords = Array.isArray(records) || data.sources.some((s) => s.startsWith('records file'));
  const githubScanIncomplete = data.githubDiscoveryAttempted === true && data.githubDiscoveryComplete !== true;
  const spendKnown = data.collector.configured && data.collector.attempted
    ? data.collector.ok
    : (!githubScanIncomplete && (hasLocalRecords || data.githubDiscoveryComplete === true));
  const report = computeCreditBalanceAndMenu({
    month,
    records: data.records,
    aggregates: data.aggregates,
    budgets: { anthropic: parseBudget(anthropicBudgetUsd, DEFAULT_BUDGET_USD, '--anthropic-budget-usd'), openai: parseBudget(openaiBudgetUsd, DEFAULT_BUDGET_USD, '--openai-budget-usd') },
    flagshipRepos,
    now: at,
    spendUnknown: (data.collector.attempted && !data.collector.ok) || githubScanIncomplete,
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
      'tracked-repos': { type: 'string' },
      'discover-github': { type: 'boolean', default: false },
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
    discoverGitHubActions: values['discover-github'],
    discoverRepos: parseRepoList(values['tracked-repos'] ?? env.AUTOPILOT_TRACKED_REPOS ?? values['flagship-repos'] ?? ''),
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
