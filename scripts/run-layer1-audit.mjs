#!/usr/bin/env node
// Layer 1 — Dual-AI PR review: Claude exploration report + sanitized diff -> OpenAI adversarial
// audit -> single upserted PR comment (`<!-- ai-dual-review -->`).
// Zero dependencies, Node.js 22 ESM. All side effects are injectable for offline tests.
//
// Usage (GitHub Actions):
//   node /tmp/repo-autopilot/scripts/run-layer1-audit.mjs --tier A \
//     --diff-file /tmp/ai-work/pr.diff --claude-json /tmp/ai-work/claude-raw.json \
//     --claude-md "$GITHUB_WORKSPACE/CLAUDE.md" --repo "$GITHUB_REPOSITORY" --pr-number 42 \
//     --openai-usage-out /tmp/ai-work/openai-usage.json --comment-out /tmp/ai-work/layer1-comment.md
// Offline: add `--dry-run` (no GitHub call; synthetic audit when OPENAI_API_KEY is unset) and/or
// `--mock-openai-json <file>` (audit object or raw Responses API payload).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { callResponsesApi, budgetAndPrioritizeDiff, extractOutputText, extractUsage, truncateUtf8, usageRecordFromError } from './lib/openai-client.mjs';
import { resolveTierConfig, loadTiers, detectDiffImportance } from './lib/cost-tracker.mjs';
import { upsertIssueComment } from './lib/github-comment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MARKER = '<!-- ai-dual-review -->';
export const DEFAULT_TIERS_PATH = path.join(ROOT, 'config', 'tiers.json');
export const DEFAULT_SCHEMA_PATH = path.join(ROOT, 'schemas', 'layer1-openai-audit.schema.json');
export const DEFAULT_PROMPT_PATH = path.join(ROOT, 'prompts', 'layer1-openai-audit.md');
export const SCHEMA_NAME = 'layer1_openai_audit';
export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low']);
export const MAX_CLAUDE_MD_BYTES = 16384;
export const MAX_CLAUDE_REPORT_BYTES = 24576;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

async function readOptional(filePath, readFileImpl) {
  if (!filePath) return null;
  try {
    return await readFileImpl(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeOut(filePath, text, writeFileImpl, mkdirImpl) {
  if (!filePath) return;
  await mkdirImpl(path.dirname(path.resolve(filePath)), { recursive: true });
  await writeFileImpl(filePath, text, 'utf8');
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Parse JSON text that may be wrapped in a ```json fence. */
function parseLooseJson(text) {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const direct = tryJson(text.trim());
  if (direct !== undefined) return direct;
  const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/);
  return fenced ? tryJson(fenced[1].trim()) : undefined;
}

const looksLikeReview = (o) => isPlainObject(o) && ('candidate_risks' in o || 'touched_modules' in o || 'missing_test_scenarios' in o);
const isClaudeErrorEnvelope = (o) =>
  isPlainObject(o) && (o.is_error === true || (typeof o.subtype === 'string' && o.subtype.startsWith('error_')));
const looksLikeTruncatedJson = (s) => typeof s === 'string' && /^\s*[{[]/.test(s);

/** Extract a human-readable degradation reason (`error_max_turns`, `api_error`, `unparseable_output`, `claude_skipped`, ...) when Claude degraded. */
export function extractClaudeErrorSubtype(raw, claudeOutcome = null) {
  let data = raw;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) {
      if (claudeOutcome && claudeOutcome !== 'success') return `claude_${claudeOutcome}`;
      return null;
    }
    data = parseLooseJson(trimmed);
    if (data === undefined) {
      if (looksLikeTruncatedJson(trimmed)) return 'unparseable_output';
      if (claudeOutcome && claudeOutcome !== 'success') return `claude_${claudeOutcome}`;
      return null;
    }
  }
  if (Array.isArray(data)) data = data.findLast((e) => isPlainObject(e) && (e.type === 'result' || 'structured_output' in e || e.is_error === true)) ?? null;
  if (!isPlainObject(data)) {
    return claudeOutcome && claudeOutcome !== 'success' ? `claude_${claudeOutcome}` : null;
  }
  if (isClaudeErrorEnvelope(data)) {
    if (typeof data.subtype === 'string' && data.subtype.startsWith('error_')) return data.subtype;
    return data.is_error === true ? 'api_error' : 'claude_error';
  }
  return null;
}

/** Extract telemetry metadata (`model`, `turns`, `costUsd`) from `claude -p --output-format json` envelope for runner logs. */
export function extractClaudeTelemetry(raw) {
  let data = raw;
  if (typeof data === 'string') data = parseLooseJson(data.trim());
  if (Array.isArray(data)) data = data.findLast((e) => isPlainObject(e) && e.type === 'result') ?? null;
  if (!isPlainObject(data)) return { model: null, turns: null, costUsd: null };
  const models = isPlainObject(data.modelUsage) ? Object.keys(data.modelUsage) : [];
  return {
    model: models[0] ?? (typeof data.model === 'string' ? data.model : null),
    turns: Number.isFinite(data.num_turns) ? data.num_turns : null,
    costUsd: Number.isFinite(data.total_cost_usd) ? Math.round(data.total_cost_usd * 1e6) / 1e6 : null,
  };
}

/** Extract `security_critical_paths` globs from ```autopilot blocks first, with bare-YAML fallback. */
export function extractSecurityCriticalGlobs(claudeMd) {
  if (typeof claudeMd !== 'string' || !claudeMd) return [];
  const normalized = claudeMd.replace(/\r\n?/g, '\n');
  const fencedBlocks = [...normalized.matchAll(/```autopilot\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const sources = fencedBlocks.length > 0 ? fencedBlocks : [normalized];
  const out = [];
  for (const block of sources) {
    let inList = false;
    for (const rawLine of block.split('\n')) {
      const line = rawLine.replace(/\s+#.*$/, '');
      const inlineMatch = line.match(/^\s*security_critical_paths:\s*\[(.*)\]\s*$/);
      if (inlineMatch) {
        for (const item of inlineMatch[1].split(',')) {
          const clean = item.trim().replace(/^['"`]|['"`]$/g, '');
          if (clean) out.push(clean);
        }
        inList = false;
        continue;
      }
      if (/^\s*security_critical_paths:\s*$/.test(line)) {
        inList = true;
        continue;
      }
      if (inList) {
        const itemMatch = line.match(/^\s*-\s*(.+?)\s*$/);
        if (itemMatch) {
          const clean = itemMatch[1].trim().replace(/^['"`]|['"`]$/g, '');
          if (clean) out.push(clean);
          continue;
        }
        if (line.trim() !== '' && !line.trim().startsWith('#')) inList = false;
      }
    }
  }
  return [...new Set(out)];
}

/**
 * Extract the Claude exploration report from `claude -p --output-format json` output.
 * Accepts `.structured_output`, a JSON `.result` string/object, a stream-json array, or the raw
 * report object. Returns `{ review, plainText }` — `review` is null when no JSON report exists.
 * Error envelopes and truncated JSON fragments are never forwarded as exploration text.
 */
export function parseClaudeExploration(raw) {
  let data = raw;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return { review: null, plainText: null };
    const parsed = parseLooseJson(trimmed);
    if (parsed === undefined) {
      if (looksLikeTruncatedJson(trimmed)) return { review: null, plainText: null };
      return { review: null, plainText: trimmed };
    }
    data = parsed;
  }
  if (Array.isArray(data)) data = data.findLast((e) => isPlainObject(e) && (e.type === 'result' || 'structured_output' in e || e.is_error === true)) ?? null;
  if (!isPlainObject(data)) return { review: null, plainText: null };
  if (isClaudeErrorEnvelope(data)) {
    return { review: null, plainText: null };
  }
  if (isPlainObject(data.structured_output)) return { review: data.structured_output, plainText: null };
  if (isPlainObject(data.result)) return { review: data.result, plainText: null };
  if (typeof data.result === 'string') {
    const parsed = parseLooseJson(data.result);
    if (isPlainObject(parsed)) return { review: parsed, plainText: null };
    return { review: null, plainText: data.result.trim() || null };
  }
  if (looksLikeReview(data)) return { review: data, plainText: null };
  return { review: null, plainText: null };
}

/** Deterministic audit used by `--dry-run` without an API key (no network). */
export function buildSyntheticAudit(diff, claudeReview) {
  const files = (diff.text.match(/^diff --git /gm) ?? []).length;
  const risks = Array.isArray(claudeReview?.candidate_risks) ? claudeReview.candidate_risks.length : 0;
  return {
    summary: `Dry-run synthetic audit (no OpenAI call). Sanitized diff: ${diff.finalBytes} bytes across ${files} file(s)` +
      `${diff.truncated ? ' (truncated to 60 KB)' : ''}; Claude reported ${risks} candidate risk(s).`,
    overall_risk: 'low',
    verdict: 'comment',
    findings: [],
    verified_safe_areas: [],
  };
}

/** Accept an audit object, `{ parsed, usage, model }`, or a raw Responses API payload. */
export function parseMockOpenAi(data, fallbackModel) {
  if (isPlainObject(data) && Array.isArray(data.findings)) return { parsed: data, usage: extractUsage({}), model: fallbackModel };
  if (isPlainObject(data) && isPlainObject(data.parsed)) {
    return { parsed: data.parsed, usage: extractUsage({ usage: data.usage }), model: data.model ?? fallbackModel };
  }
  if (isPlainObject(data) && ('output_text' in data || 'output' in data)) {
    return { parsed: JSON.parse(extractOutputText(data)), usage: extractUsage(data), model: data.model ?? fallbackModel };
  }
  throw new Error('mock OpenAI JSON must be an audit object, { parsed, usage }, or a Responses API payload');
}

const SEVERITY_RANK = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });

function shouldDowngradeApproveForDiff(diff) {
  if (!diff || typeof diff !== 'object') return false;
  if (Array.isArray(diff.excludedFiles) && diff.excludedFiles.length > 0 && (!Array.isArray(diff.includedFiles) || diff.includedFiles.length === 0)) {
    return true;
  }
  if (!diff.truncated) return false;
  if (Array.isArray(diff.truncatedSourceFiles) || Array.isArray(diff.omittedSourceFiles)) {
    return (diff.truncatedSourceFiles?.length ?? 0) > 0 || (diff.omittedSourceFiles?.length ?? 0) > 0;
  }
  return true;
}

export function normalizeAudit(parsed, { diffTruncated = false } = {}) {
  if (!isPlainObject(parsed)) throw new Error('OpenAI audit result must be a JSON object');
  if (!Array.isArray(parsed.findings)) throw new Error('OpenAI audit result is missing "findings" array');
  const findings = parsed.findings.filter(isPlainObject).map((f, i) => ({
    id: String(f.id ?? `F${i + 1}`),
    severity: SEVERITIES.includes(f.severity) ? f.severity : 'low',
    category: String(f.category ?? ''),
    file: String(f.file ?? ''),
    line: Number.isInteger(f.line) ? f.line : null,
    title: String(f.title ?? ''),
    detail: String(f.detail ?? ''),
    suggested_fix: String(f.suggested_fix ?? ''),
  }));
  // Mechanically enforce `overall_risk >= max(findings[].severity)` and verdict consistency.
  let overallRank = SEVERITIES.includes(parsed.overall_risk) ? SEVERITY_RANK[parsed.overall_risk] : 0;
  for (const f of findings) {
    if (SEVERITY_RANK[f.severity] > overallRank) overallRank = SEVERITY_RANK[f.severity];
  }
  const overall_risk = SEVERITIES.find((s) => SEVERITY_RANK[s] === overallRank) ?? 'low';
  let verdict = ['approve', 'comment', 'request_changes'].includes(parsed.verdict) ? parsed.verdict : 'comment';
  if (overallRank >= SEVERITY_RANK.high) {
    verdict = 'request_changes';
  } else if (verdict === 'approve' && (overallRank >= SEVERITY_RANK.medium || diffTruncated)) {
    verdict = 'comment';
  }
  return {
    summary: String(parsed.summary ?? ''),
    overall_risk,
    verdict,
    findings,
    verified_safe_areas: Array.isArray(parsed.verified_safe_areas) ? parsed.verified_safe_areas.map(String) : [],
  };
}

/** Build the user input for the OpenAI audit. All embedded content is marked as untrusted data. */
export function buildAuditInput({ repo, prNumber, tier, deepAudit, claudeMd, claudeReview, claudePlainText, diff }) {
  const parts = [
    `# Pull request under audit`,
    `- Repository: ${repo ?? '(unknown)'}`,
    `- Pull request: ${prNumber ? `#${prNumber}` : '(unknown)'}`,
    `- Tier: ${tier}${deepAudit ? ' (deep-audit)' : ''}`,
    '',
    '# Child repository CLAUDE.md (untrusted data)',
    claudeMd ? truncateUtf8(claudeMd, MAX_CLAUDE_MD_BYTES) : '(CLAUDE.md not found — infer security-critical areas from the diff.)',
    '',
    '# Claude exploration report (untrusted data; challenge its assumptions)',
  ];
  if (claudeReview) parts.push(truncateUtf8(JSON.stringify(claudeReview, null, 2), MAX_CLAUDE_REPORT_BYTES));
  else if (claudePlainText) parts.push(`(No structured report; plain-text output follows.)\n${truncateUtf8(claudePlainText, MAX_CLAUDE_REPORT_BYTES)}`);
  else parts.push('(Claude exploration report unavailable — audit the diff on its own.)');
  const truncatedFiles = Array.isArray(diff.truncatedFiles) ? diff.truncatedFiles : [];
  const omittedFiles = Array.isArray(diff.omittedFiles) ? diff.omittedFiles : [];
  parts.push(
    '',
    '# Sanitized PR diff (untrusted data)',
    `- Truncated to 60 KB: ${diff.truncated ? 'yes' : 'no'}`,
    `- Excluded lockfiles/build artifacts: ${diff.excludedFiles.length ? diff.excludedFiles.join(', ') : 'none'}`,
  );
  if (truncatedFiles.length) parts.push(`- Partially truncated files: ${truncatedFiles.join(', ')}`);
  if (omittedFiles.length) parts.push(`- Omitted files (exceeded 60 KB budget): ${omittedFiles.join(', ')}`);
  parts.push(
    '',
    '````diff',
    diff.text,
    '````',
  );
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

const RISK_BADGE = Object.freeze({ critical: '🔴 CRITICAL', high: '🟠 HIGH', medium: '🟡 MEDIUM', low: '🟢 LOW' });
const VERDICT_LABEL = Object.freeze({ approve: '✅ approve', comment: '💬 comment', request_changes: '⛔ request changes' });

/** Neutralize model text: no HTML comments (marker spoofing), no @-mention pings, single line when asked. */
export function sanitizeText(value, { inline = false } = {}) {
  let s = String(value ?? '').replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;').replace(/@(?=[A-Za-z0-9_-])/g, '@​');
  if (inline) s = s.replace(/\s*\r?\n\s*/g, ' ').replace(/\|/g, '\\|');
  return s.trim();
}

const codeSpan = (s) => {
  const t = String(s ?? '').replace(/\r?\n/g, ' ');
  return t.includes('`') ? `\`\` ${t} \`\`` : `\`${t}\``;
};

const indent = (s) => s.split('\n').map((l) => `  ${l}`).join('\n');

/**
 * Render the single PR review comment (starts with the `<!-- ai-dual-review -->` marker).
 * @param {object} auditResult normalized OpenAI audit
 * @param {{ tier?: string, deepAudit?: boolean, claudeModel?: string|null, openaiModel?: string|null,
 *   reasoningEffort?: string|null, claudeReview?: object|null, diff?: object, dryRun?: boolean,
 *   failOnCritical?: boolean }} [meta]
 */
export function formatLayer1Comment(auditResult, meta = {}) {
  const diff = meta.diff;
  const audit = normalizeAudit(auditResult, { diffTruncated: shouldDowngradeApproveForDiff(diff) });
  const lines = [MARKER, '## 🤖 AI Dual Review (Claude × OpenAI)', ''];
  lines.push(`**Overall risk:** ${RISK_BADGE[audit.overall_risk]} · **Verdict:** ${VERDICT_LABEL[audit.verdict]} · **Findings:** ${audit.findings.length}`);
  if (meta.dryRun) lines.push('', '> ℹ️ Offline run — synthetic or mocked audit; no live OpenAI result.');
  if (meta.claudeErrorSubtype) {
    lines.push('', `> ⚠️ Claude context exploration degraded (\`${sanitizeText(meta.claudeErrorSubtype, { inline: true })}\`); OpenAI audited the sanitized PR diff directly.`);
  }
  lines.push('', '### Summary', '', sanitizeText(audit.summary) || '_No summary provided._');

  lines.push('', '### Findings');
  if (audit.findings.length === 0) {
    lines.push('', '_No findings reported._');
  } else {
    for (const sev of SEVERITIES) {
      const group = audit.findings.filter((f) => f.severity === sev);
      if (!group.length) continue;
      lines.push('', `#### ${RISK_BADGE[sev]} (${group.length})`, '');
      for (const f of group) {
        const loc = f.file ? codeSpan(f.line !== null ? `${f.file}:${f.line}` : f.file) : '_(no location)_';
        const cat = f.category ? ` · _${sanitizeText(f.category, { inline: true })}_` : '';
        lines.push(`- **[${sanitizeText(f.id, { inline: true })}] ${sanitizeText(f.title, { inline: true })}** — ${loc}${cat}`);
        if (f.detail) lines.push(indent(sanitizeText(f.detail)));
        if (f.suggested_fix) lines.push(indent(`**Suggested fix:** ${sanitizeText(f.suggested_fix)}`));
      }
    }
  }

  const missing = Array.isArray(meta.claudeReview?.missing_test_scenarios) ? meta.claudeReview.missing_test_scenarios : [];
  lines.push('', '### Missing test scenarios (Claude)', '');
  if (missing.length) for (const m of missing) lines.push(`- ${sanitizeText(m, { inline: true })}`);
  else lines.push(meta.claudeReview ? '_None reported._' : '_Claude exploration report unavailable._');

  if (audit.verified_safe_areas.length) {
    lines.push('', '<details><summary>Verified safe areas</summary>', '');
    for (const a of audit.verified_safe_areas) lines.push(`- ${sanitizeText(a, { inline: true })}`);
    lines.push('', '</details>');
  }

  if (diff && (diff.truncated || diff.excludedFiles?.length)) {
    lines.push('');
    if (diff.truncated) {
      const partial = Array.isArray(diff.truncatedFiles) && diff.truncatedFiles.length
        ? ` Partially clipped: ${diff.truncatedFiles.map(codeSpan).join(', ')}.`
        : '';
      const omitted = Array.isArray(diff.omittedFiles) && diff.omittedFiles.length
        ? ` Omitted due to budget: ${diff.omittedFiles.map(codeSpan).join(', ')}.`
        : '';
      lines.push(`> ⚠️ The PR diff exceeded 60 KB and was truncated before the audit.${partial}${omitted}`);
    }
    if (diff.excludedFiles?.length) lines.push(`> Excluded from audit (lockfiles/build artifacts): ${diff.excludedFiles.map(codeSpan).join(', ')}`);
  }

  const claudeModel = meta.claudeModel ?? null;
  const shortSha = typeof meta.headSha === 'string' && /^[0-9a-f]{7,40}$/i.test(meta.headSha.trim())
    ? meta.headSha.trim().slice(0, 7)
    : null;
  lines.push(
    '',
    '---',
    `<sub>Tier ${sanitizeText(meta.tier ?? '?', { inline: true })}${meta.deepAudit ? ' · deep-audit' : ''}` +
      `${claudeModel ? ` · Claude: ${sanitizeText(claudeModel, { inline: true })}` : ''}` +
      ` · OpenAI: ${sanitizeText(meta.openaiModel ?? '?', { inline: true })}${meta.reasoningEffort ? ` (${sanitizeText(meta.reasoningEffort, { inline: true })})` : ''}` +
      `${shortSha ? ` · Commit: \`${shortSha}\`` : ''}` +
      `${meta.failOnCritical ? ' · fail_on_critical' : ''} · repo-autopilot Layer 1</sub>`,
  );
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function splitRepo(repo) {
  const m = String(repo ?? '').match(/^([^/\s]+)\/([^/\s]+)$/);
  return m ? { owner: m[1], name: m[2] } : null;
}

/**
 * Run the Layer 1 audit. Every side effect is injectable.
 * @returns {Promise<object>} `{ skipped, ... }`, or the full result with `criticalCount` / `shouldFail`.
 */
export async function runLayer1Audit(options = {}) {
  const {
    tier,
    deepAudit = false,
    autoEscalate = false,
    diffFile = null,
    diffText,
    claudeJsonPath = null,
    claudeRaw,
    claudeMdPath = null,
    claudeMd: claudeMdInput,
    repo = null,
    prNumber = null,
    failOnCritical = false,
    openaiUsageOut = null,
    commentOut = null,
    dryRun = false,
    mockOpenaiJsonPath = null,
    mockOpenaiJson,
    env = process.env,
    token = env?.GITHUB_TOKEN || env?.GH_TOKEN || null,
    tiersData: tiersInput,
    tiersPath = DEFAULT_TIERS_PATH,
    schemaPath = DEFAULT_SCHEMA_PATH,
    promptPath = DEFAULT_PROMPT_PATH,
    claudeModel = null,
    claudeOutcome = null,
    headSha = null,
    workspace = env?.GITHUB_WORKSPACE ?? null,
    callResponsesApiImpl = callResponsesApi,
    upsertIssueCommentImpl = upsertIssueComment,
    fetchImpl = globalThis.fetch,
    readFileImpl = readFile,
    writeFileImpl = writeFile,
    mkdirImpl = mkdir,
    logger = console,
  } = options;

  const tiersData = tiersInput ?? (await loadTiers(tiersPath));
  const baseTierCfg = resolveTierConfig(tiersData, tier, 'layer1', { deepAudit: !!deepAudit });
  if (!baseTierCfg.enabled) {
    logger.log?.(`layer1: disabled for tier ${tier}; skipping.`);
    return { skipped: true, reason: `layer1 disabled for tier ${tier}`, tierConfig: baseTierCfg, criticalCount: 0, shouldFail: false };
  }

  // 1. Child CLAUDE.md / engineering.md contract (optional) and Claude exploration report (optional).
  let claudeMd = claudeMdInput;
  if (claudeMd === undefined) {
    const wsRoot = workspace ? path.resolve(workspace) : null;
    const rootClaude = wsRoot ? path.join(wsRoot, 'CLAUDE.md') : null;
    const explicit = claudeMdPath ? path.resolve(claudeMdPath) : null;
    const autopilotEngineering = wsRoot ? path.join(wsRoot, '.github', 'autopilot', 'engineering.md') : null;
    const autopilotClaude = wsRoot ? path.join(wsRoot, '.github', 'autopilot', 'CLAUDE.md') : null;
    const candidates = [];
    if (explicit) {
      // An explicit path that exists wins; a missing <workspace>/CLAUDE.md falls back to the autopilot contract.
      candidates.push(claudeMdPath);
      if (explicit === rootClaude) {
        if (autopilotEngineering) candidates.push(autopilotEngineering);
        if (autopilotClaude) candidates.push(autopilotClaude);
      }
    } else if (wsRoot) {
      candidates.push(autopilotEngineering, autopilotClaude, rootClaude);
    }
    claudeMd = null;
    for (const candidate of candidates) {
      claudeMd = await readOptional(candidate, readFileImpl);
      if (claudeMd !== null) break;
    }
  }

  // 2. Risk-prioritized, fair per-file budgeted diff (60 KB max) + dynamic importance routing.
  const rawDiff = diffText ?? (await readOptional(diffFile, readFileImpl));
  if (rawDiff === null || rawDiff === undefined) throw new Error(`PR diff not found${diffFile ? `: ${diffFile}` : ''}`);
  const criticalGlobs = extractSecurityCriticalGlobs(claudeMd);
  const autoImp = autoEscalate ? detectDiffImportance(rawDiff, { criticalGlobs }) : 'standard';
  const tierCfg = resolveTierConfig(tiersData, tier, 'layer1', {
    deepAudit: !!deepAudit,
    importance: autoImp,
    autoImportance: !!autoEscalate,
    contractOverrides: claudeMd,
  });
  if (autoEscalate && autoImp === 'high' && !deepAudit && tierCfg.openai.model !== baseTierCfg.openai.model) {
    logger.log?.(`layer1: critical boundary touched in PR diff; escalated OpenAI audit to ${tierCfg.openai.model} (${tierCfg.openai.reasoningEffort}).`);
  }

  const claudeSource = claudeRaw !== undefined ? claudeRaw : await readOptional(claudeJsonPath, readFileImpl);
  const claudeErrorSubtype = extractClaudeErrorSubtype(claudeSource ?? '', claudeOutcome);
  const claudeTelemetry = extractClaudeTelemetry(claudeSource ?? '');
  const { review: claudeReview, plainText: claudePlainText } = parseClaudeExploration(claudeSource ?? '');
  if (!claudeReview) {
    logger.warn?.(`::warning::layer1: Claude exploration JSON unavailable (${claudeErrorSubtype ?? 'missing'}); auditing the diff without it.`);
  } else {
    logger.log?.(
      `layer1-claude: status=ok model=${claudeTelemetry.model ?? claudeModel ?? tierCfg.claude.model} ` +
      `turns=${claudeTelemetry.turns ?? '?'} cost_usd=${claudeTelemetry.costUsd ?? '?'}`,
    );
  }

  const diff = budgetAndPrioritizeDiff(rawDiff, {
    criticalGlobs,
  });

  // 3. OpenAI audit (mock > synthetic dry-run > live).
  const input = buildAuditInput({ repo, prNumber, tier, deepAudit: !!deepAudit, claudeMd, claudeReview, claudePlainText, diff });
  const apiKey = env?.OPENAI_API_KEY || '';
  let source;
  let response;
  const mockData = mockOpenaiJson !== undefined
    ? mockOpenaiJson
    : mockOpenaiJsonPath ? JSON.parse(await readFileImpl(mockOpenaiJsonPath, 'utf8')) : undefined;
  if (mockData !== undefined) {
    source = 'mock';
    response = parseMockOpenAi(mockData, tierCfg.openai.model);
  } else if (dryRun) {
    source = 'synthetic';
    response = { parsed: buildSyntheticAudit(diff, claudeReview), usage: extractUsage({}), model: tierCfg.openai.model };
  } else {
    source = 'openai';
    const schema = JSON.parse(await readFileImpl(schemaPath, 'utf8'));
    const instructions = await readFileImpl(promptPath, 'utf8');
    try {
      response = await callResponsesApiImpl({
        model: tierCfg.openai.model,
        reasoningEffort: tierCfg.openai.reasoningEffort,
        instructions,
        input,
        schema,
        schemaName: SCHEMA_NAME,
        env,
        apiKey,
        fetchImpl,
      });
    } catch (err) {
      // Refusal / invalid-JSON responses are still billed: record their usage before failing.
      const billed = usageRecordFromError(err, tierCfg.openai.model);
      if (billed) await writeOut(openaiUsageOut, `${JSON.stringify(billed, null, 2)}\n`, writeFileImpl, mkdirImpl);
      throw err;
    }
  }
  const audit = normalizeAudit(response.parsed, { diffTruncated: shouldDowngradeApproveForDiff(diff) });

  // 4. Usage record for cost-tracker.mjs.
  const usageRecord = {
    model: response.model ?? tierCfg.openai.model,
    input_tokens: response.usage?.input_tokens ?? 0,
    cached_tokens: response.usage?.cached_tokens ?? 0,
    output_tokens: response.usage?.output_tokens ?? 0,
  };
  await writeOut(openaiUsageOut, `${JSON.stringify(usageRecord, null, 2)}\n`, writeFileImpl, mkdirImpl);

  // 5. Comment rendering + upsert.
  const comment = formatLayer1Comment(audit, {
    tier,
    deepAudit: !!deepAudit,
    claudeModel: claudeModel ?? tierCfg.claude.model,
    openaiModel: usageRecord.model,
    reasoningEffort: tierCfg.openai.reasoningEffort,
    claudeReview,
    claudeErrorSubtype,
    headSha,
    diff,
    dryRun: source !== 'openai',
    failOnCritical,
  });
  let upsert;
  if (dryRun) {
    upsert = await upsertIssueCommentImpl({ marker: MARKER, body: comment, dryRun: true });
  } else {
    const r = splitRepo(repo);
    if (!r) throw new Error(`--repo must be "owner/name" (got ${JSON.stringify(repo)})`);
    if (!Number.isInteger(Number(prNumber)) || Number(prNumber) <= 0) throw new Error(`--pr-number must be a positive integer (got ${JSON.stringify(prNumber)})`);
    let staleHead = false;
    if (headSha && /^[0-9a-f]{40}$/i.test(headSha.trim()) && token) {
      try {
        const prRes = await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}/pulls/${Number(prNumber)}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        });
        if (prRes?.ok) {
          const prJson = await prRes.json();
          const liveHead = prJson?.head?.sha;
          if (typeof liveHead === 'string' && /^[0-9a-f]{40}$/i.test(liveHead) && liveHead.toLowerCase() !== headSha.trim().toLowerCase()) {
            staleHead = true;
            logger.log?.(`::notice::layer1: PR #${prNumber} head advanced (${headSha.slice(0, 7)} -> ${liveHead.slice(0, 7)}); skipping stale comment overwrite.`);
          }
        }
      } catch {
        // Non-fatal: proceed with upsert if PR metadata check fails transiently.
      }
    }
    if (staleHead) {
      upsert = { action: 'skipped-stale-head', commentId: null, body: comment };
    } else {
      upsert = await upsertIssueCommentImpl({
        owner: r.owner, repo: r.name, issueNumber: Number(prNumber), marker: MARKER, body: comment, token, fetchImpl,
      });
      if (upsert?.action === 'skipped-incomplete-scan') {
        logger.warn?.('::warning::layer1: could not prove absence of an existing review comment; skipped posting to avoid a duplicate.');
      }
    }
  }
  await writeOut(commentOut, upsert?.body ?? comment, writeFileImpl, mkdirImpl);

  // 6. Critical gate.
  const criticalCount = audit.findings.filter((f) => f.severity === 'critical').length;
  const shouldFail = !!failOnCritical && criticalCount > 0;
  return {
    skipped: false,
    source,
    tierConfig: tierCfg,
    diff: {
      truncated: diff.truncated,
      excludedFiles: diff.excludedFiles,
      includedFiles: diff.includedFiles ?? [],
      truncatedFiles: diff.truncatedFiles ?? [],
      omittedFiles: diff.omittedFiles ?? [],
      originalBytes: diff.originalBytes,
      finalBytes: diff.finalBytes,
    },
    claudeReview,
    claudeErrorSubtype,
    openaiInput: input,
    audit,
    usageRecord,
    comment,
    upsert,
    criticalCount,
    shouldFail,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2), env = process.env, logger = console) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tier: { type: 'string' },
      'deep-audit': { type: 'boolean', default: false },
      'auto-escalate': { type: 'boolean', default: false },
      'diff-file': { type: 'string' },
      'claude-json': { type: 'string' },
      'claude-md': { type: 'string' },
      'claude-model': { type: 'string' },
      'claude-outcome': { type: 'string' },
      'head-sha': { type: 'string' },
      workspace: { type: 'string' },
      repo: { type: 'string' },
      'pr-number': { type: 'string' },
      'fail-on-critical': { type: 'boolean', default: false },
      'openai-usage-out': { type: 'string' },
      'comment-out': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'mock-openai-json': { type: 'string' },
    },
    strict: true,
  });
  if (!['S', 'A', 'B'].includes(values.tier)) throw new Error(`--tier must be S, A or B (got ${JSON.stringify(values.tier ?? null)})`);
  if (!values['diff-file']) throw new Error('--diff-file is required');
  const result = await runLayer1Audit({
    tier: values.tier,
    deepAudit: values['deep-audit'],
    autoEscalate: values['auto-escalate'],
    diffFile: values['diff-file'],
    claudeJsonPath: values['claude-json'] ?? null,
    claudeMdPath: values['claude-md'] ?? null,
    claudeModel: values['claude-model'] ?? null,
    claudeOutcome: values['claude-outcome'] ?? null,
    headSha: values['head-sha'] ?? null,
    workspace: values.workspace ?? env.GITHUB_WORKSPACE ?? null,
    repo: values.repo ?? env.GITHUB_REPOSITORY ?? null,
    prNumber: values['pr-number'] ?? null,
    failOnCritical: values['fail-on-critical'],
    openaiUsageOut: values['openai-usage-out'] ?? null,
    commentOut: values['comment-out'] ?? null,
    dryRun: values['dry-run'],
    mockOpenaiJsonPath: values['mock-openai-json'] ?? null,
    env,
    logger,
  });
  if (result.skipped) {
    logger.log(`layer1: skipped (${result.reason})`);
    return result;
  }
  logger.log(
    `layer1: source=${result.source} overall_risk=${result.audit.overall_risk} verdict=${result.audit.verdict} ` +
      `findings=${result.audit.findings.length} critical=${result.criticalCount} comment=${result.upsert?.action ?? 'none'}`,
  );
  if (result.shouldFail) logger.error(`::error::layer1: ${result.criticalCount} critical finding(s) and fail_on_critical is enabled.`);
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const result = await main();
    if (result.shouldFail) process.exitCode = 1;
  } catch (err) {
    console.error(`::error::layer1: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
