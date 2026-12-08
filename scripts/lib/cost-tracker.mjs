#!/usr/bin/env node
// Cost tracker for repo-autopilot workflows (zero dependencies, Node.js 22).
// Usage (GitHub Actions, `if: always()`):
//   node /tmp/repo-autopilot/scripts/lib/cost-tracker.mjs \
//     --layer layer1 --tier S \
//     --claude-json /tmp/ai-work/claude_raw.json \
//     --openai-usage-json /tmp/ai-work/openai_usage.json
// Writes a Markdown table to $GITHUB_STEP_SUMMARY and POSTs to $COST_WEBHOOK_URL
// when configured. Webhook / IO failures only emit `::warning::`; exit code stays 0.
import { readFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ALLOWED_MODELS, VALID_REASONING_EFFORTS, getDiffSectionPaths } from './openai-client.mjs';

const CONFIG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config');
export const DEFAULT_PRICING_PATH = path.join(CONFIG_DIR, 'pricing.json');
export const DEFAULT_TIERS_PATH = path.join(CONFIG_DIR, 'tiers.json');
export const VALID_LAYERS = Object.freeze(['layer1', 'layer2', 'layer3', 'layer4', 'layer5']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const roundUsd = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
const toCount = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);

// ---------------------------------------------------------------------------
// Config loading & tier resolution
// ---------------------------------------------------------------------------

export async function loadPricing(pricingPath = DEFAULT_PRICING_PATH) {
  return JSON.parse(await readFile(pricingPath, 'utf8'));
}

export async function loadTiers(tiersPath = DEFAULT_TIERS_PATH) {
  return JSON.parse(await readFile(tiersPath, 'utf8'));
}

/**
 * Canonical tier resolver shared by every Layer 1–5 script.
 * OpenAI override precedence: `deep_audit` (when deepAudit) > layer-specific
 * (`layer3_audit` for layer3, `layer5_pm` for layer5 + mode "pm") > tier default.
 * @param {object} tiersData parsed config/tiers.json
 * @param {'S'|'A'|'B'} tierName
 * @param {'layer1'|'layer2'|'layer3'|'layer4'|'layer5'} layerName
 * @param {{ deepAudit?: boolean, mode?: string|null }} [options]
 */
/** Caller-facing Layer 5 mode names (workflow `mode:` input) -> canonical tiers.json keys. */
export const LAYER5_MODE_ALIASES = Object.freeze({ 'pm-ideation': 'pm', 'ux-friction': 'ux' });
export const VALID_CLAUDE_MODELS = Object.freeze(['sonnet', 'opus']);
export const VALID_IMPORTANCE_LEVELS = Object.freeze(['auto', 'standard', 'high', 'critical']);
export const PUBLISH_GATE_FLOOR = Object.freeze({ model: 'gpt-6.2-astra', reasoningEffort: 'high' });

const EFFORT_RANK = Object.freeze({ medium: 0, high: 1, xhigh: 2 });
const OPEN_MODEL_RANK = Object.freeze({ 'gpt-6.2-sol': 0, 'gpt-6.2-astra': 1 });
const CLAUDE_MODEL_RANK = Object.freeze({ sonnet: 0, opus: 1 });
const IMPORTANCE_RANK = Object.freeze({ auto: 0, standard: 0, high: 1, critical: 2 });

// Spend-safe importance boundary regex (matches `src/auth.ts`, `src/auth/jwt.ts`, `authentication.ts`; excludes `tokens.css` and `authors/`).
const IMPORTANCE_BOUNDARY_RE = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/|migrations\/|(?:auth(?:entication|orization|n|z)?|crypto|signing|signature|release-signing|selfupdate|updater|permissions|acl)(?:[._/-]|$))|\.(?:pem|key|pub|cer|crt|entitlements)$/i;

function matchSimpleGlobWithParents(filePath, rawGlob) {
  let g = String(rawGlob ?? '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  if (!g) return false;
  if (g.endsWith('/')) g = `${g}**`;
  let reStr = '';
  for (let i = 0; i < g.length; i++) {
    if (g[i] === '*' && g[i + 1] === '*') {
      const atSegStart = i === 0 || g[i - 1] === '/';
      if (atSegStart && g[i + 2] === '/') { reStr += '(?:[^/]*/)*'; i += 2; }
      else { reStr += '.*'; i += 1; }
    } else if (g[i] === '*') reStr += '[^/]*';
    else if (g[i] === '?') reStr += '[^/]';
    else reStr += g[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  let re;
  try { re = new RegExp(`^${reStr}$`, 'i'); } catch { return false; }
  const p = String(filePath ?? '').replace(/^(?:\.\/|\/)+/, '');
  if (re.test(p)) return true;
  const segs = p.split('/');
  for (let i = 1; i < segs.length; i++) if (re.test(segs.slice(0, i).join('/'))) return true;
  return false;
}

function normalizeClaudeModelOverride(val) {
  const s = String(val ?? '').trim().toLowerCase();
  if (VALID_CLAUDE_MODELS.includes(s)) return s;
  if (/^claude-opus(?:-|$)/.test(s)) return 'opus';
  if (/^claude-sonnet(?:-|$)/.test(s)) return 'sonnet';
  return null;
}

/**
 * Parse flat model/importance overrides from trusted child `engineering.md` (```autopilot blocks).
 * Child contracts may escalate drafting/importance, NEVER weaken `publish_gate`.
 */
export function parseModelOverridesFromContract(claudeMdText) {
  const out = {
    importance: null,
    layerImportance: {},
    claudeModel: null,
    layerClaudeModel: {},
    openaiModel: null,
    openaiReasoningEffort: null,
  };
  if (typeof claudeMdText !== 'string' || !claudeMdText.trim()) return out;
  const blocks = [...claudeMdText.replace(/\r\n?/g, '\n').matchAll(/```autopilot\s*\n([\s\S]*?)```/g)];
  for (const m of blocks) {
    for (const rawLine of m[1].split('\n')) {
      const kv = rawLine.replace(/\s+#.*$/, '').match(/^\s*([A-Za-z_][\w]*)\s*:\s*([^\s#]+)\s*$/);
      if (!kv) continue;
      const key = kv[1].trim();
      const val = kv[2].trim().replace(/^['"]|['"]$/g, '');
      if (key === 'importance' && VALID_IMPORTANCE_LEVELS.includes(val)) out.importance = val;
      else if (key.startsWith('importance_') && VALID_LAYERS.includes(key.slice('importance_'.length)) && VALID_IMPORTANCE_LEVELS.includes(val)) {
        out.layerImportance[key.slice('importance_'.length)] = val;
      } else if (key === 'claude_model') {
        const norm = normalizeClaudeModelOverride(val);
        if (norm) out.claudeModel = norm;
      } else if (key.startsWith('claude_model_') && VALID_LAYERS.includes(key.slice('claude_model_'.length))) {
        const norm = normalizeClaudeModelOverride(val);
        if (norm) out.layerClaudeModel[key.slice('claude_model_'.length)] = norm;
      } else if (key === 'openai_model' && ALLOWED_MODELS.includes(val)) out.openaiModel = val;
      else if (key === 'openai_reasoning_effort' && VALID_REASONING_EFFORTS.includes(val)) out.openaiReasoningEffort = val;
    }
  }
  return out;
}

/**
 * Inspect all changed paths in a unified diff (before filtering/truncation) to classify importance.
 * Returns `'high'` when trusted `security_critical_paths` or workflow/crypto/auth/updater boundaries are touched.
 */
export function detectDiffImportance(diffText, { criticalGlobs = [] } = {}) {
  if (typeof diffText !== 'string' || !diffText) return 'standard';
  const globs = Array.isArray(criticalGlobs) ? criticalGlobs.filter(Boolean) : [];
  for (const sec of diffText.split(/^(?=diff --git )/m)) {
    if (!sec.startsWith('diff --git ')) continue;
    const paths = getDiffSectionPaths(sec);
    for (const p of paths) {
      if (IMPORTANCE_BOUNDARY_RE.test(p)) return 'high';
      if (globs.some((g) => matchSimpleGlobWithParents(p, g))) return 'high';
    }
  }
  return 'standard';
}

export function normalizeMode(mode) {
  if (typeof mode !== 'string' || !mode.trim()) return null;
  const m = mode.trim();
  return Object.prototype.hasOwnProperty.call(LAYER5_MODE_ALIASES, m) ? LAYER5_MODE_ALIASES[m] : m;
}

export function resolveTierConfig(tiersData, tierName, layerName, options = {}) {
  const deepAudit = options.deepAudit ?? false;
  const mode = normalizeMode(options.mode ?? null);
  const phase = options.phase ?? 'default';
  const rawOverrides = options.contractOverrides
    ? (typeof options.contractOverrides === 'string' ? parseModelOverridesFromContract(options.contractOverrides) : options.contractOverrides)
    : null;

  if (!isPlainObject(tiersData)) throw new TypeError('tiersData must be the parsed config/tiers.json object');
  const tier = Object.prototype.hasOwnProperty.call(tiersData, tierName) ? tiersData[tierName] : undefined;
  if (!isPlainObject(tier)) throw new Error(`Unknown repo tier "${tierName}" (expected one of ${Object.keys(tiersData).join(', ')})`);
  if (!VALID_LAYERS.includes(layerName)) throw new Error(`Unknown layer "${layerName}" (expected one of ${VALID_LAYERS.join(', ')})`);
  const layer = tier.layers?.[layerName];
  if (!isPlainObject(layer)) throw new Error(`Tier "${tierName}" does not define layers.${layerName}`);

  // Effective importance: strictly monotonic maximum across explicit/auto option and child contract.
  // Child contracts may escalate importance (`standard -> high -> critical`), NEVER lower detected importance.
  const contractImp = rawOverrides?.layerImportance?.[layerName] ?? rawOverrides?.importance ?? null;
  let effectiveImportance = options.importance ?? 'standard';
  if (contractImp && (IMPORTANCE_RANK[contractImp] ?? 0) > (IMPORTANCE_RANK[effectiveImportance] ?? 0)) {
    effectiveImportance = contractImp;
  }
  const isCritical = deepAudit || effectiveImportance === 'critical';
  const isHighImportance = isCritical || effectiveImportance === 'high';

  let schedule = layer.schedule ?? null;
  if (isPlainObject(schedule) && mode) schedule = schedule[mode] ?? null;

  // Claude routing:
  // - `deepAudit` / `critical` -> `claude.deep_audit`
  // - `high` importance on bounded authoring layers (`layer2`, `layer4`, `layer5` prototype) -> `claude.high_importance` (falls back to `deep_audit`)
  // - Contract `claude_model` may escalate (`sonnet -> opus`), NEVER downgrade an escalated (`opus`) profile.
  const claudeBase = tier.claude ?? {};
  let claudeSrc = claudeBase;
  if (isCritical && isPlainObject(claudeBase.deep_audit)) {
    claudeSrc = { ...claudeBase, ...claudeBase.deep_audit };
  } else if (isHighImportance && layerName !== 'layer1' && layerName !== 'layer3') {
    const hiProfile = isPlainObject(claudeBase.high_importance) ? claudeBase.high_importance : claudeBase.deep_audit;
    if (isPlainObject(hiProfile)) claudeSrc = { ...claudeBase, ...hiProfile };
  }
  const contractClaudeModel = rawOverrides?.layerClaudeModel?.[layerName] ?? rawOverrides?.claudeModel ?? null;
  if (contractClaudeModel && VALID_CLAUDE_MODELS.includes(contractClaudeModel)) {
    if ((CLAUDE_MODEL_RANK[contractClaudeModel] ?? -1) >= (CLAUDE_MODEL_RANK[claudeSrc.model] ?? 0)) {
      const hiProfile = isPlainObject(claudeBase.high_importance) ? claudeBase.high_importance : claudeBase.deep_audit;
      if (contractClaudeModel === 'opus' && isPlainObject(hiProfile) && claudeSrc.model !== 'opus') {
        claudeSrc = { ...claudeBase, ...hiProfile, model: 'opus' };
      } else {
        claudeSrc = { ...claudeSrc, model: contractClaudeModel };
      }
    }
  }

  // OpenAI routing:
  // 1. `publish_gate` phase -> enforces non-downgradable `gpt-6.2-astra` + `high` floor (`xhigh` if `deepAudit` uses `xhigh`)
  // 2. `deepAudit` / `critical` -> `openai.deep_audit`
  // 3. Layer-specific (`layer3_audit`, `layer5_pm`)
  // 4. `high` importance -> `openai.publish_gate` (`gpt-6.2-astra` `high`)
  // 5. Tier default + monotonic contract upgrade (never downgrades an escalated/specialized profile)
  const openaiBase = tier.openai ?? {};
  let openaiOverride = null;
  if (phase === 'publish_gate') {
    const gateCfg = isPlainObject(openaiBase.publish_gate) ? openaiBase.publish_gate : { model: PUBLISH_GATE_FLOOR.model, reasoning_effort: PUBLISH_GATE_FLOOR.reasoningEffort };
    if (isCritical && isPlainObject(openaiBase.deep_audit) && EFFORT_RANK[openaiBase.deep_audit.reasoning_effort] > EFFORT_RANK[gateCfg.reasoning_effort]) {
      openaiOverride = { ...gateCfg, reasoning_effort: openaiBase.deep_audit.reasoning_effort };
    } else {
      openaiOverride = gateCfg;
    }
  } else if (isCritical && isPlainObject(openaiBase.deep_audit)) {
    openaiOverride = openaiBase.deep_audit;
  } else if (layerName === 'layer3' && isPlainObject(openaiBase.layer3_audit)) {
    openaiOverride = openaiBase.layer3_audit;
  } else if (layerName === 'layer5' && mode === 'pm' && isPlainObject(openaiBase.layer5_pm)) {
    openaiOverride = openaiBase.layer5_pm;
  } else if (isHighImportance) {
    openaiOverride = isPlainObject(openaiBase.publish_gate)
      ? openaiBase.publish_gate
      : { model: PUBLISH_GATE_FLOOR.model, reasoning_effort: PUBLISH_GATE_FLOOR.reasoningEffort };
  }
  let openaiSrc = openaiOverride ? { ...openaiBase, ...openaiOverride } : { ...openaiBase };

  if (rawOverrides?.openaiModel && ALLOWED_MODELS.includes(rawOverrides.openaiModel)) {
    if ((OPEN_MODEL_RANK[rawOverrides.openaiModel] ?? -1) >= (OPEN_MODEL_RANK[openaiSrc.model] ?? 0)) {
      openaiSrc.model = rawOverrides.openaiModel;
    }
  }
  if (rawOverrides?.openaiReasoningEffort && VALID_REASONING_EFFORTS.includes(rawOverrides.openaiReasoningEffort)) {
    if ((EFFORT_RANK[rawOverrides.openaiReasoningEffort] ?? -1) >= (EFFORT_RANK[openaiSrc.reasoning_effort] ?? 0)) {
      openaiSrc.reasoning_effort = rawOverrides.openaiReasoningEffort;
    }
  }
  if (phase === 'publish_gate') {
    // Hard engine floor: never allow any tier or child contract to weaken `publish_gate` below `gpt-6.2-astra` (`high`).
    if ((OPEN_MODEL_RANK[openaiSrc.model] ?? -1) < OPEN_MODEL_RANK[PUBLISH_GATE_FLOOR.model]) {
      openaiSrc.model = PUBLISH_GATE_FLOOR.model;
    }
    if ((EFFORT_RANK[openaiSrc.reasoning_effort] ?? -1) < EFFORT_RANK[PUBLISH_GATE_FLOOR.reasoningEffort]) {
      openaiSrc.reasoning_effort = PUBLISH_GATE_FLOOR.reasoningEffort;
    }
  }

  return {
    enabled: layer.enabled === true,
    schedule,
    claude: {
      model: claudeSrc.model ?? null,
      maxBudgetUsd: claudeSrc.max_budget_usd ?? null,
      maxTurns: claudeSrc.max_turns ?? null,
    },
    openai: {
      model: openaiSrc.model ?? null,
      reasoningEffort: openaiSrc.reasoning_effort ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Cost math
// ---------------------------------------------------------------------------

/** Look up a model's rates: exact key, then `model_id`, then longest key prefix (e.g. dated snapshots). */
export function findModelPricing(providerTable, model) {
  if (!isPlainObject(providerTable) || typeof model !== 'string' || !model) return null;
  if (isPlainObject(providerTable[model])) return { key: model, rates: providerTable[model] };
  for (const [key, rates] of Object.entries(providerTable)) {
    if (isPlainObject(rates) && rates.model_id === model) return { key, rates };
  }
  let best = null;
  for (const [key, rates] of Object.entries(providerTable)) {
    const id = rates?.model_id;
    for (const candidate of [key, id]) {
      if (typeof candidate === 'string' && model.startsWith(`${candidate}-`) && (!best || candidate.length > best.len)) {
        best = { key, rates, len: candidate.length };
      }
    }
  }
  if (best) return { key: best.key, rates: best.rates };
  const claudeFamily = model.match(/^claude-(opus|sonnet)(?:-|$)/i)?.[1]?.toLowerCase();
  if (claudeFamily && isPlainObject(providerTable[claudeFamily])) {
    return { key: claudeFamily, rates: providerTable[claudeFamily] };
  }
  return null;
}

function normalizeOpenAiUsage(usage) {
  const u = isPlainObject(usage) ? usage : {};
  const input_tokens = toCount(u.input_tokens);
  const cached_tokens = Math.min(input_tokens, toCount(u.input_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0));
  const output_tokens = toCount(u.output_tokens);
  const total_tokens = u.total_tokens !== undefined ? toCount(u.total_tokens) : input_tokens + output_tokens;
  return { input_tokens, cached_tokens, output_tokens, total_tokens };
}

/**
 * OpenAI cost: uncached input × input rate + cached input × cached rate + output × output rate.
 * Accepts raw Responses API `.usage` or the normalized shape from `extractUsage`.
 */
export function calculateOpenAiCost(usage, model, pricingData) {
  const u = normalizeOpenAiUsage(usage);
  const uncached_input_tokens = Math.max(0, u.input_tokens - u.cached_tokens);
  const found = findModelPricing(pricingData?.openai, model);
  const rate = (k) => (Number.isFinite(found?.rates?.[k]) ? found.rates[k] : 0);
  const inputUsd = (uncached_input_tokens * rate('input_per_1m')) / 1e6;
  const cachedUsd = (u.cached_tokens * rate('cached_input_per_1m')) / 1e6;
  const outputUsd = (u.output_tokens * rate('output_per_1m')) / 1e6;
  return {
    model: model ?? null,
    priced: !!found,
    ...u,
    uncached_input_tokens,
    inputUsd: roundUsd(inputUsd),
    cachedUsd: roundUsd(cachedUsd),
    outputUsd: roundUsd(outputUsd),
    usd: roundUsd(inputUsd + cachedUsd + outputUsd),
  };
}

/**
 * Claude cost in USD from `claude -p --output-format json` output.
 * Prefers `.total_cost_usd`; falls back to `.usage` × pricing; 0 when missing.
 */
export function extractClaudeCost(claudeRaw, pricingData, fallbackModel = 'sonnet') {
  let raw = claudeRaw;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return 0;
    }
  }
  if (Array.isArray(raw)) raw = raw.findLast?.((e) => isPlainObject(e) && (e.type === 'result' || 'total_cost_usd' in e)) ?? null;
  if (!isPlainObject(raw)) return 0;
  const total = raw.total_cost_usd;
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0) return roundUsd(total);

  const usage = raw.usage;
  if (!isPlainObject(usage)) return 0;
  const found = findModelPricing(pricingData?.anthropic, raw.model ?? fallbackModel) ?? findModelPricing(pricingData?.anthropic, fallbackModel);
  if (!found) return 0;
  const rate = (k) => (Number.isFinite(found.rates[k]) ? found.rates[k] : 0);
  // Cache writes use `cache_write_per_1m` when configured, else (at least) the base input rate.
  const input = toCount(usage.input_tokens);
  const cacheWrite = toCount(usage.cache_creation_input_tokens);
  const cacheWriteRate = Number.isFinite(found.rates.cache_write_per_1m) ? found.rates.cache_write_per_1m : rate('input_per_1m');
  const cached = toCount(usage.cache_read_input_tokens ?? usage.cached_tokens);
  const output = toCount(usage.output_tokens);
  return roundUsd((input * rate('input_per_1m') + cacheWrite * cacheWriteRate + cached * rate('cached_input_per_1m') + output * rate('output_per_1m')) / 1e6);
}

// ---------------------------------------------------------------------------
// Summary building & Markdown rendering
// ---------------------------------------------------------------------------

/** Normalize an OpenAI usage record: `{ model, usage }`, a raw Responses payload, or a bare usage object. */
export function normalizeOpenAiRecord(record, defaultModel = null) {
  if (!isPlainObject(record)) return null;
  const usage = isPlainObject(record.usage) ? record.usage : 'input_tokens' in record ? record : null;
  if (!usage) return null;
  return { model: typeof record.model === 'string' && record.model ? record.model : defaultModel, usage, label: record.label ?? null };
}

/**
 * @param {{ repository?: string, layer?: string, tier?: string, runId?: string|null,
 *   claudeRaw?: any, claudeModel?: string, openaiRecords?: any[], pricingData?: object,
 *   defaultOpenAiModel?: string }} input
 */
export function buildCostSummary(input = {}) {
  const {
    repository = null, layer = null, tier = null, runId = null,
    claudeRaw = null, claudeRaws = null, claudeModel = 'sonnet', openaiRecords = [], pricingData = {}, defaultOpenAiModel = null,
  } = input;
  const rawList = Array.isArray(claudeRaws) && claudeRaws.length > 0
    ? claudeRaws.filter((x) => x !== null && x !== undefined)
    : (claudeRaw !== null && claudeRaw !== undefined ? [claudeRaw] : []);
  const claudeUsd = roundUsd(rawList.reduce((acc, item) => acc + extractClaudeCost(item, pricingData, claudeModel), 0));
  const openai = (Array.isArray(openaiRecords) ? openaiRecords : [openaiRecords])
    .map((r) => normalizeOpenAiRecord(r, defaultOpenAiModel))
    .filter(Boolean)
    .map((r) => ({ label: r.label, ...calculateOpenAiCost(r.usage, r.model, pricingData) }));
  const openaiUsd = roundUsd(openai.reduce((s, r) => s + r.usd, 0));
  return {
    repository,
    layer,
    tier,
    runId,
    claude: { model: rawList.length > 0 ? claudeModel : null, usd: claudeUsd, present: rawList.length > 0 },
    openai,
    openaiUsd,
    totalUsd: roundUsd(claudeUsd + openaiUsd),
  };
}

const fmtUsd = (n) => `$${(Number(n) || 0).toFixed(4)}`;
const fmtInt = (n) => (Number(n) || 0).toLocaleString('en-US');
const cell = (v) => String(v ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Render the cost summary as a GitHub-flavored Markdown section. */
export function formatCostSummaryMarkdown(summary) {
  const s = summary ?? {};
  const openai = Array.isArray(s.openai) ? s.openai : [];
  const sum = (k) => openai.reduce((acc, r) => acc + (Number(r[k]) || 0), 0);
  const models = [...new Set(openai.map((r) => r.model).filter(Boolean))];
  const unpriced = [...new Set(openai.filter((r) => r.priced === false).map((r) => r.model ?? '(unknown)'))];
  const openaiUsd = s.openaiUsd ?? roundUsd(sum('usd'));
  const lines = [
    '## AI Cost Summary',
    '',
    '| Item | Value |',
    '|---|---|',
    `| Repository | ${cell(s.repository)} |`,
    `| Layer | ${cell(s.layer)} |`,
    `| Tier | ${cell(s.tier)} |`,
    `| Claude model | ${cell(s.claude?.model)} |`,
    `| Claude USD | ${fmtUsd(s.claude?.usd)} |`,
    `| OpenAI model(s) | ${cell(models.length ? models.join(', ') : null)} |`,
    `| OpenAI tokens (input / cached / output) | ${fmtInt(sum('input_tokens'))} / ${fmtInt(sum('cached_tokens'))} / ${fmtInt(sum('output_tokens'))} |`,
    `| OpenAI USD | ${fmtUsd(openaiUsd)} |`,
    `| **Total Estimated USD** | **${fmtUsd(s.totalUsd ?? roundUsd((s.claude?.usd ?? 0) + openaiUsd))}** |`,
  ];
  if (openai.length > 1) {
    lines.push('', '| OpenAI call | Model | Input | Cached | Output | USD |', '|---|---|---|---|---|---|');
    openai.forEach((r, i) => {
      lines.push(`| ${cell(r.label ?? `#${i + 1}`)} | ${cell(r.model)} | ${fmtInt(r.input_tokens)} | ${fmtInt(r.cached_tokens)} | ${fmtInt(r.output_tokens)} | ${fmtUsd(r.usd)} |`);
    });
  }
  if (unpriced.length) lines.push('', `> ⚠️ No pricing entry for: ${unpriced.map(cell).join(', ')} (counted as $0).`);
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Workflow entry point
// ---------------------------------------------------------------------------

async function readJsonOptional(filePath, warn, label) {
  if (!filePath) return null;
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null; // step skipped or failed before writing output
    warn(`${label}: cannot read file (${err?.code ?? err?.message})`);
    return null;
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    warn(`${label}: invalid JSON (${err.message})`);
    return null;
  }
}

/** Remove a secret URL (verbatim and encoded) and any http(s) URL from a diagnostic message. */
export function redactUrls(message, secretUrl = '') {
  let msg = String(message ?? '');
  if (secretUrl) {
    for (const variant of new Set([secretUrl, encodeURI(secretUrl), encodeURIComponent(secretUrl)])) {
      if (variant) msg = msg.split(variant).join('[REDACTED_URL]');
    }
  }
  return msg.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]');
}

/** Query parameter names treated as credentials and never sent in a URL (they land in Cloud Run request logs). */
export const CREDENTIAL_QUERY_PARAMS = Object.freeze(['key', 'token', 'access_token', 'api_key', 'apikey', 'auth']);

/**
 * Remove credential-bearing query parameters (`?key=`, `?token=`, ...) from a URL.
 * Returns `{ url, strippedToken }` where `strippedToken` is the first removed credential
 * value (or null). Unparseable URLs are returned unchanged.
 */
export function stripCredentialQuery(rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input) return { url: '', strippedToken: null };
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { url: input, strippedToken: null };
  }
  let strippedToken = null;
  for (const name of [...parsed.searchParams.keys()]) {
    if (CREDENTIAL_QUERY_PARAMS.includes(name.toLowerCase())) {
      strippedToken ??= parsed.searchParams.get(name) || null;
      parsed.searchParams.delete(name);
    }
  }
  return { url: parsed.toString(), strippedToken };
}

/** Replace every occurrence of a secret token in a message. */
export function redactSecret(message, secret = '') {
  const msg = String(message ?? '');
  if (!secret) return msg;
  let out = msg;
  for (const variant of new Set([secret, encodeURIComponent(secret)])) {
    if (variant) out = out.split(variant).join('[REDACTED]');
  }
  return out;
}

/**
 * Record cost at the end of a workflow. Never throws: all IO / webhook problems
 * are reported as `::warning::` lines.
 */
export async function recordWorkflowCost(options = {}) {
  const {
    env = process.env,
    claudeJsonPath = null,
    claudeJsonPaths = null,
    claudeRaw: claudeRawInput,
    claudeModel = 'sonnet',
    openaiUsageJsonPaths = [],
    openaiRecords: openaiRecordsInput,
    defaultOpenAiModel = null,
    pricingPath = DEFAULT_PRICING_PATH,
    pricingData: pricingInput,
    summaryPath = env?.GITHUB_STEP_SUMMARY || null,
    webhookUrl = env?.COST_WEBHOOK_URL ?? '',
    webhookToken = env?.COST_WEBHOOK_TOKEN ?? '',
    repository = env?.GITHUB_REPOSITORY ?? null,
    layer = null,
    tier = null,
    runId = env?.GITHUB_RUN_ID ?? null,
    runAttempt = env?.GITHUB_RUN_ATTEMPT ?? '1',
    dryRun = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 10000,
    now = () => new Date(),
    logger = console,
  } = options;
  const warnings = [];
  const warn = (msg) => {
    warnings.push(msg);
    logger.warn?.(`::warning::cost-tracker: ${msg}`);
  };

  let pricingData = pricingInput;
  if (!pricingData) {
    try {
      pricingData = await loadPricing(pricingPath);
    } catch (err) {
      warn(`cannot load pricing (${err.message}); OpenAI costs reported as $0`);
      pricingData = {};
    }
  }

  let claudeRaw = claudeRawInput;
  let claudeRaws = null;
  if (claudeRawInput === undefined) {
    const cPaths = Array.isArray(claudeJsonPaths)
      ? claudeJsonPaths.filter(Boolean)
      : (Array.isArray(claudeJsonPath) ? claudeJsonPath.filter(Boolean) : (claudeJsonPath ? [claudeJsonPath] : []));
    const loaded = [];
    for (const cp of cPaths) {
      const parsed = await readJsonOptional(cp, warn, 'claude-json');
      if (parsed !== null) loaded.push(parsed);
    }
    claudeRaw = loaded.length === 1 ? loaded[0] : (loaded.length === 0 ? null : loaded[0]);
    if (loaded.length > 1) claudeRaws = loaded;
  }
  let openaiRecords = openaiRecordsInput ?? [];
  if (!openaiRecordsInput) {
    const paths = Array.isArray(openaiUsageJsonPaths) ? openaiUsageJsonPaths : [openaiUsageJsonPaths];
    for (const p of paths.filter(Boolean)) {
      const data = await readJsonOptional(p, warn, 'openai-usage-json');
      if (data !== null) openaiRecords = openaiRecords.concat(Array.isArray(data) ? data : [data]);
    }
  }

  const summary = buildCostSummary({ repository, layer, tier, runId, claudeRaw, claudeRaws, claudeModel, openaiRecords, pricingData, defaultOpenAiModel });
  for (const r of summary.openai) if (!r.priced) warn(`no pricing entry for OpenAI model "${r.model}"`);
  const markdown = formatCostSummaryMarkdown(summary);

  let summaryWritten = false;
  if (summaryPath) {
    try {
      await appendFile(summaryPath, `${markdown}\n`, 'utf8');
      summaryWritten = true;
    } catch (err) {
      warn(`cannot write step summary (${err.code ?? err.message})`);
    }
  } else {
    logger.log?.(markdown);
  }

  const webhook = { attempted: false, ok: false, status: null, error: null };
  const rawUrl = typeof webhookUrl === 'string' ? webhookUrl.trim() : '';
  // Credentials never travel in the query string: strip `?key=` / `?token=` and send a Bearer header.
  const { url, strippedToken } = stripCredentialQuery(rawUrl);
  const explicitToken = typeof webhookToken === 'string' ? webhookToken.trim() : '';
  const token = explicitToken || strippedToken || '';
  if (strippedToken) warn('credential query parameter removed from COST_WEBHOOK_URL; use COST_WEBHOOK_TOKEN (Authorization: Bearer) instead');
  const attempt = String(runAttempt ?? '').trim() || '1';
  if (url && !dryRun) {
    webhook.attempted = true;
    const payload = {
      schema_version: 1,
      timestamp: now().toISOString(),
      repository: summary.repository,
      layer: summary.layer,
      tier: summary.tier,
      run_id: summary.runId,
      run_attempt: attempt,
      claude: { model: summary.claude.model, usd: summary.claude.usd },
      openai: summary.openai.map((r) => ({
        model: r.model,
        input_tokens: r.input_tokens,
        cached_tokens: r.cached_tokens,
        output_tokens: r.output_tokens,
        usd: r.usd,
      })),
      openai_usd: summary.openaiUsd,
      total_usd: summary.totalUsd,
    };
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      webhook.status = res.status;
      webhook.ok = res.ok;
      if (!res.ok) {
        webhook.error = `HTTP ${res.status}`;
        warn(`cost webhook POST failed with HTTP ${res.status} (non-fatal)`);
      }
    } catch (err) {
      // Never echo the webhook URL: it is a secret (e.g. `TypeError: Invalid URL: <url>`).
      webhook.error = err?.name === 'TimeoutError' ? 'timeout' : redactSecret(redactUrls(redactUrls(String(err?.message ?? err), rawUrl), url), token);
      warn(`cost webhook POST failed: ${webhook.error} (non-fatal)`);
    }
  }

  return { summary, markdown, summaryWritten, webhook, warnings };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'claude-json': { type: 'string', multiple: true },
      'claude-model': { type: 'string', default: 'sonnet' },
      'openai-usage-json': { type: 'string', multiple: true },
      'openai-model': { type: 'string' },
      'summary-path': { type: 'string' },
      'webhook-url': { type: 'string' },
      'webhook-token': { type: 'string' },
      pricing: { type: 'string' },
      repository: { type: 'string' },
      layer: { type: 'string' },
      tier: { type: 'string' },
      'run-id': { type: 'string' },
      'run-attempt': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });
  return recordWorkflowCost({
    env,
    claudeJsonPaths: values['claude-json'] ?? [],
    claudeModel: values['claude-model'],
    openaiUsageJsonPaths: values['openai-usage-json'] ?? [],
    defaultOpenAiModel: values['openai-model'] ?? null,
    pricingPath: values.pricing ?? DEFAULT_PRICING_PATH,
    summaryPath: values['summary-path'] ?? (env.GITHUB_STEP_SUMMARY || null),
    webhookUrl: values['webhook-url'] ?? env.COST_WEBHOOK_URL ?? '',
    webhookToken: values['webhook-token'] ?? env.COST_WEBHOOK_TOKEN ?? '',
    repository: values.repository ?? env.GITHUB_REPOSITORY ?? null,
    layer: values.layer ?? null,
    tier: values.tier ?? null,
    runId: values['run-id'] ?? env.GITHUB_RUN_ID ?? null,
    runAttempt: values['run-attempt'] ?? env.GITHUB_RUN_ATTEMPT ?? '1',
    dryRun: values['dry-run'],
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const res = await main();
    const s = res?.summary;
    if (s) {
      const openaiSum = roundUsd((s.openai ?? []).reduce((acc, r) => acc + (r?.usd || 0), 0));
      console.log(
        `cost-tracker: layer=${s.layer ?? 'unknown'} tier=${s.tier ?? '?'} ` +
        `claude=$${s.claude?.usd ?? 0} openai=$${openaiSum} total=$${s.totalUsd ?? roundUsd((s.claude?.usd ?? 0) + openaiSum)}`,
      );
    }
  } catch (err) {
    // Cost tracking must never fail CI (runs under `if: always()`).
    console.warn(`::warning::cost-tracker: ${err?.message ?? err}`);
  }
  process.exitCode = 0;
}
