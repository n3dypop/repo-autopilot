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
export const VALID_CLAUDE_MODELS = Object.freeze(['haiku', 'sonnet', 'opus', 'fable']);
export const VALID_IMPORTANCE_LEVELS = Object.freeze(['auto', 'standard', 'high', 'critical']);
export const VALID_MODEL_PRESETS = Object.freeze(['economy', 'balanced', 'quality', 'frontier']);
export const PUBLISH_GATE_FLOOR = Object.freeze({
  model: 'gpt-6.3-astra',
  minModelRank: 2, // Accepts Astra-class (`gpt-6.2-astra` rank 2 or `gpt-6.3-astra` rank 3); escalates sub-Astra to `gpt-6.3-astra`.
  reasoningEffort: 'high',
});

export const MODEL_PRESETS = Object.freeze({
  economy: Object.freeze({
    description: 'Low-cost routine exploration (`haiku` + `gpt-6.1-terra`); yields to standard escalation on high/critical importance and keeps Astra `publish_gate` floor.',
    readOnlyClaudeModel: 'haiku',
    authoringClaudeModel: 'sonnet',
    standardOpenAiModel: 'gpt-6.1-terra',
    standardOpenAiEffort: 'medium',
    specializedOpenAiModel: 'gpt-6.2-sol',
    specializedOpenAiEffort: 'high',
  }),
  balanced: Object.freeze({
    description: 'Default tier configuration (`sonnet` + `gpt-6.2-sol` routine; `opus`/`fable` + `gpt-6.3-astra` on high/critical & `publish_gate`).',
  }),
  quality: Object.freeze({
    description: 'Proactive higher-tier authoring & review (`opus` minimum for Claude; `gpt-6.2-sol` `high` routine, `gpt-6.3-astra` on audits & `publish_gate`).',
    minClaudeModel: 'opus',
    minOpenAiModel: 'gpt-6.2-sol',
    minOpenAiEffort: 'high',
  }),
  frontier: Object.freeze({
    description: 'Maximum capability across all layers (`fable` on authoring/critical, `opus` on exploration; `gpt-6.3-astra` `high`/`xhigh` everywhere).',
    readOnlyClaudeModel: 'opus',
    authoringClaudeModel: 'fable',
    minOpenAiModel: 'gpt-6.3-astra',
    minOpenAiEffort: 'high',
  }),
});

const EFFORT_RANK = Object.freeze({ medium: 0, high: 1, xhigh: 2 });
const OPEN_MODEL_RANK = Object.freeze({ 'gpt-6.1-terra': 0, 'gpt-6.2-sol': 1, 'gpt-6.2-astra': 2, 'gpt-6.3-astra': 3 });
const CLAUDE_MODEL_RANK = Object.freeze({ haiku: 0, sonnet: 1, opus: 2, fable: 3 });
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
  if (/^claude-fable(?:-|$)/.test(s)) return 'fable';
  if (/^claude-opus(?:-|$)/.test(s)) return 'opus';
  if (/^claude-sonnet(?:-|$)/.test(s)) return 'sonnet';
  if (/^claude-haiku(?:-|$)/.test(s)) return 'haiku';
  return null;
}

/** Resolve Claude Code CLI `--fallback-model` (`fable -> opus`, `opus -> sonnet`, else `''`). */
export function resolveClaudeFallbackModel(model) {
  const norm = normalizeClaudeModelOverride(model);
  if (norm === 'fable') return 'opus';
  if (norm === 'opus') return 'sonnet';
  return '';
}

/**
 * Parse flat model/importance/preset overrides from trusted child `engineering.md` (```autopilot blocks).
 * Child contracts may select a preset or escalate drafting/importance, NEVER weaken `publish_gate`.
 */
export function parseModelOverridesFromContract(claudeMdText) {
  const out = {
    modelPreset: null,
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
      const valLower = val.toLowerCase();
      if (key === 'model_preset' && VALID_MODEL_PRESETS.includes(valLower)) out.modelPreset = valLower;
      else if (key === 'importance' && VALID_IMPORTANCE_LEVELS.includes(valLower)) out.importance = valLower;
      else if (key.startsWith('importance_') && VALID_LAYERS.includes(key.slice('importance_'.length)) && VALID_IMPORTANCE_LEVELS.includes(valLower)) {
        out.layerImportance[key.slice('importance_'.length)] = valLower;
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
  const requestedPreset = String(options.modelPreset ?? rawOverrides?.modelPreset ?? 'balanced').trim().toLowerCase();
  const modelPreset = VALID_MODEL_PRESETS.includes(requestedPreset) ? requestedPreset : 'balanced';
  const isAuthoringClaudePhase = layerName === 'layer2' || layerName === 'layer4' || (layerName === 'layer5' && mode === 'prototype');

  let schedule = layer.schedule ?? null;
  if (isPlainObject(schedule) && mode) schedule = schedule[mode] ?? null;

  const claudeBase = tier.claude ?? {};
  // Budgets & turn limits always derive from configured `tier.claude` profiles (validated by `validateTiers`),
  // never from hardcoded constants that could exceed a tier's configured ceiling.
  const upgradeClaudeProfile = (src, targetModel) => {
    const curRank = CLAUDE_MODEL_RANK[src.model] ?? 0;
    const tgtRank = CLAUDE_MODEL_RANK[targetModel] ?? -1;
    if (tgtRank <= curRank) return src;
    if (targetModel === 'fable') {
      const fableCfg = [claudeBase.frontier, claudeBase.deep_audit, claudeBase.high_importance].find(
        (p) => isPlainObject(p) && p.model === 'fable',
      ) ?? (isPlainObject(claudeBase.frontier) ? claudeBase.frontier : (isPlainObject(claudeBase.deep_audit) ? claudeBase.deep_audit : (isPlainObject(claudeBase.high_importance) ? claudeBase.high_importance : {})));
      return {
        ...claudeBase,
        ...src,
        ...fableCfg,
        model: 'fable',
        max_budget_usd: Math.max(Number(src.max_budget_usd) || 0, Number(fableCfg.max_budget_usd) || 0),
        max_turns: Math.max(Number(src.max_turns) || 0, Number(fableCfg.max_turns) || 0),
      };
    }
    if (targetModel === 'opus') {
      const hi = isPlainObject(claudeBase.high_importance) ? claudeBase.high_importance : (isPlainObject(claudeBase.deep_audit) ? claudeBase.deep_audit : {});
      return {
        ...claudeBase,
        ...src,
        ...hi,
        model: 'opus',
        max_budget_usd: Math.max(Number(src.max_budget_usd) || 0, Number(hi.max_budget_usd) || 0),
        max_turns: Math.max(Number(src.max_turns) || 0, Number(hi.max_turns) || 0),
      };
    }
    return { ...src, model: targetModel };
  };

  // Claude routing:
  // - `deepAudit` / `critical` -> `claude.deep_audit`
  // - `high` importance on bounded authoring layers (`layer2`, `layer4`, `layer5` prototype) -> `claude.high_importance` (falls back to `deep_audit`)
  // - `model_preset`: `economy` uses `haiku` on standard read-only exploration (`layer1`, `layer5` `ux`/`pm`), yielding on `high`/`critical`;
  //   `quality` sets `opus` floor; `frontier` uses `fable` on authoring/critical and `opus` on exploration.
  // - Contract `claude_model` may escalate (`haiku -> sonnet -> opus -> fable`), NEVER downgrade an escalated profile.
  let claudeSrc = { ...claudeBase };
  if (isCritical && isPlainObject(claudeBase.deep_audit)) {
    claudeSrc = { ...claudeBase, ...claudeBase.deep_audit };
  } else if (isHighImportance && layerName !== 'layer1' && layerName !== 'layer3') {
    const hiProfile = isPlainObject(claudeBase.high_importance) ? claudeBase.high_importance : claudeBase.deep_audit;
    if (isPlainObject(hiProfile)) claudeSrc = { ...claudeBase, ...hiProfile };
  }

  if (modelPreset === 'economy' && !isHighImportance && !isCritical) {
    const isReadOnlyExplorer = layerName === 'layer1' || (layerName === 'layer5' && mode !== 'prototype');
    if (isReadOnlyExplorer) {
      claudeSrc = {
        ...claudeSrc,
        model: 'haiku',
        max_budget_usd: Math.min(Number(claudeSrc.max_budget_usd) || 0.4, 0.4),
      };
    }
  } else if (modelPreset === 'quality') {
    claudeSrc = upgradeClaudeProfile(claudeSrc, 'opus');
  } else if (modelPreset === 'frontier') {
    claudeSrc = upgradeClaudeProfile(claudeSrc, isAuthoringClaudePhase || isCritical ? 'fable' : 'opus');
  }

  const contractClaudeModel = rawOverrides?.layerClaudeModel?.[layerName] ?? rawOverrides?.claudeModel ?? null;
  if (contractClaudeModel && VALID_CLAUDE_MODELS.includes(contractClaudeModel)) {
    if ((CLAUDE_MODEL_RANK[contractClaudeModel] ?? -1) >= (CLAUDE_MODEL_RANK[claudeSrc.model] ?? 0)) {
      claudeSrc = (CLAUDE_MODEL_RANK[contractClaudeModel] ?? -1) > (CLAUDE_MODEL_RANK[claudeSrc.model] ?? 0)
        ? upgradeClaudeProfile(claudeSrc, contractClaudeModel)
        : { ...claudeSrc, model: contractClaudeModel };
    }
  }

  // OpenAI routing:
  // 1. `publish_gate` phase -> enforces non-downgradable Astra (`gpt-6.3-astra` / `gpt-6.2-astra`) + `high` floor (`xhigh` if `deepAudit` uses `xhigh`)
  // 2. `deepAudit` / `critical` -> `openai.deep_audit`
  // 3. Layer-specific (`layer3_audit`, `layer5_pm`)
  // 4. `high` importance -> `openai.publish_gate` (`gpt-6.3-astra` `high`)
  // 5. Tier default + `model_preset` + monotonic contract upgrade (never downgrades an escalated/specialized profile)
  const openaiBase = tier.openai ?? {};
  let openaiOverride = null;
  const hasLayer3Override = layerName === 'layer3' && isPlainObject(openaiBase.layer3_audit);
  const hasLayer5PmOverride = layerName === 'layer5' && mode === 'pm' && isPlainObject(openaiBase.layer5_pm);
  if (phase === 'publish_gate') {
    const gateCfg = isPlainObject(openaiBase.publish_gate) ? openaiBase.publish_gate : { model: PUBLISH_GATE_FLOOR.model, reasoning_effort: PUBLISH_GATE_FLOOR.reasoningEffort };
    if (isCritical && isPlainObject(openaiBase.deep_audit) && EFFORT_RANK[openaiBase.deep_audit.reasoning_effort] > EFFORT_RANK[gateCfg.reasoning_effort]) {
      openaiOverride = { ...gateCfg, reasoning_effort: openaiBase.deep_audit.reasoning_effort };
    } else {
      openaiOverride = gateCfg;
    }
  } else if (isCritical && isPlainObject(openaiBase.deep_audit)) {
    openaiOverride = openaiBase.deep_audit;
  } else if (hasLayer3Override) {
    openaiOverride = openaiBase.layer3_audit;
  } else if (hasLayer5PmOverride) {
    openaiOverride = openaiBase.layer5_pm;
  } else if (isHighImportance) {
    openaiOverride = isPlainObject(openaiBase.publish_gate)
      ? openaiBase.publish_gate
      : { model: PUBLISH_GATE_FLOOR.model, reasoning_effort: PUBLISH_GATE_FLOOR.reasoningEffort };
  }
  let openaiSrc = openaiOverride ? { ...openaiBase, ...openaiOverride } : { ...openaiBase };

  if (phase !== 'publish_gate') {
    if (modelPreset === 'economy' && !isHighImportance && !isCritical) {
      if (hasLayer3Override || hasLayer5PmOverride) {
        openaiSrc = { ...openaiSrc, model: 'gpt-6.2-sol', reasoning_effort: 'high' };
      } else {
        openaiSrc = { ...openaiSrc, model: 'gpt-6.1-terra', reasoning_effort: 'medium' };
      }
    } else if (modelPreset === 'quality') {
      if ((OPEN_MODEL_RANK[openaiSrc.model] ?? -1) < OPEN_MODEL_RANK['gpt-6.2-sol']) openaiSrc.model = 'gpt-6.2-sol';
      if ((EFFORT_RANK[openaiSrc.reasoning_effort] ?? -1) < EFFORT_RANK.high) openaiSrc.reasoning_effort = 'high';
    } else if (modelPreset === 'frontier') {
      if ((OPEN_MODEL_RANK[openaiSrc.model] ?? -1) < OPEN_MODEL_RANK['gpt-6.3-astra']) openaiSrc.model = 'gpt-6.3-astra';
      const targetEffort = (isCritical || layerName === 'layer3' || (layerName === 'layer5' && mode === 'pm')) ? 'xhigh' : 'high';
      if ((EFFORT_RANK[openaiSrc.reasoning_effort] ?? -1) < EFFORT_RANK[targetEffort]) openaiSrc.reasoning_effort = targetEffort;
    }
  }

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
    // Hard engine floor: never allow any tier, preset, or child contract to weaken `publish_gate` below Astra (`high`).
    const minRank = PUBLISH_GATE_FLOOR.minModelRank ?? OPEN_MODEL_RANK[PUBLISH_GATE_FLOOR.model];
    if ((OPEN_MODEL_RANK[openaiSrc.model] ?? -1) < minRank) {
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
  const claudeFamily = model.match(/^claude-(fable|opus|sonnet|haiku)(?:-|$)/i)?.[1]?.toLowerCase();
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

function computeAnthropicSingleTurnUsd(usage, activeRates) {
  const input = toCount(usage.input_tokens ?? usage.inputTokens);
  const cacheWrite = toCount(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens);
  const cached = toCount(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cached_tokens);
  const output = toCount(usage.output_tokens ?? usage.outputTokens);
  const rate = (k) => (Number.isFinite(activeRates?.[k]) ? activeRates[k] : 0);
  const cacheWriteRate = Number.isFinite(activeRates?.cache_write_per_1m) ? activeRates.cache_write_per_1m : rate('input_per_1m');
  return (input * rate('input_per_1m') + cacheWrite * cacheWriteRate + cached * rate('cached_input_per_1m') + output * rate('output_per_1m')) / 1e6;
}

const sumTokenTuple = (u) => ({
  input: toCount(u?.input_tokens ?? u?.inputTokens),
  cacheWrite: toCount(u?.cache_creation_input_tokens ?? u?.cacheCreationInputTokens),
  cached: toCount(u?.cache_read_input_tokens ?? u?.cacheReadInputTokens ?? u?.cached_tokens),
  output: toCount(u?.output_tokens ?? u?.outputTokens),
});

function requestsMatchAggregate(reqList, aggUsage) {
  if (!isPlainObject(aggUsage)) return true;
  const agg = sumTokenTuple(aggUsage);
  const aggTotal = agg.input + agg.cacheWrite + agg.cached + agg.output;
  if (aggTotal === 0) return true;
  const reqSum = reqList.reduce((acc, r) => {
    const t = sumTokenTuple(r);
    return {
      input: acc.input + t.input,
      cacheWrite: acc.cacheWrite + t.cacheWrite,
      cached: acc.cached + t.cached,
      output: acc.output + t.output,
    };
  }, { input: 0, cacheWrite: 0, cached: 0, output: 0 });
  return (
    reqSum.input === agg.input &&
    reqSum.cacheWrite === agg.cacheWrite &&
    reqSum.cached === agg.cached &&
    reqSum.output === agg.output
  );
}

function computeAnthropicUsageDetails(usage, found, { numTurns = 1 } = {}) {
  if (!isPlainObject(usage) || !found) return { usd: 0, uncertain: false };
  const threshold = Number(found.rates?.long_context_threshold_tokens);
  const hasLongTier = Number.isFinite(threshold) && threshold > 0 && isPlainObject(found.rates?.long_context);

  // When complete per-request usage entries are present, price each API request independently (exact Anthropic billing).
  // Reject partial/mismatched request breakdowns so incomplete `requests[]` never under-bills aggregate usage.
  const hasRequestsField = 'requests' in usage;
  const reqList = Array.isArray(usage.requests) ? usage.requests.filter(isPlainObject) : [];
  const completeRequests = reqList.length > 0 && (!Array.isArray(usage.requests) || reqList.length === usage.requests.length) && requestsMatchAggregate(reqList, usage);
  if (completeRequests) {
    let sum = 0;
    for (const req of reqList) {
      const pTok =
        toCount(req.input_tokens ?? req.inputTokens) +
        toCount(req.cache_creation_input_tokens ?? req.cacheCreationInputTokens) +
        toCount(req.cache_read_input_tokens ?? req.cacheReadInputTokens ?? req.cached_tokens);
      const rates = hasLongTier && pTok > threshold ? found.rates.long_context : found.rates;
      sum += computeAnthropicSingleTurnUsd(req, rates);
    }
    return { usd: sum, uncertain: false };
  }

  const input = toCount(usage.input_tokens ?? usage.inputTokens);
  const cacheWrite = toCount(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens);
  const cached = toCount(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cached_tokens);
  const promptTokens = input + cacheWrite + cached;
  const turns = Math.max(1, toCount(numTurns) || 1);
  if (hasRequestsField && !completeRequests) {
    const conservativeRates = hasLongTier && promptTokens > threshold ? found.rates.long_context : found.rates;
    return { usd: computeAnthropicSingleTurnUsd(usage, conservativeRates), uncertain: true };
  }
  if (!hasLongTier || promptTokens <= threshold) {
    // Even across multiple turns, if cumulative promptTokens <= threshold, no single turn could exceed threshold.
    return { usd: computeAnthropicSingleTurnUsd(usage, found.rates), uncertain: false };
  }
  if (turns === 1) {
    return { usd: computeAnthropicSingleTurnUsd(usage, found.rates.long_context), uncertain: false };
  }
  // Multi-turn aggregate-only usage with cumulative promptTokens > threshold cannot disambiguate mixed
  // short/long-context turns (e.g. 40k + 120k); use conservative long-context upper bound and flag uncertain.
  return { usd: computeAnthropicSingleTurnUsd(usage, found.rates.long_context), uncertain: true };
}

/** Extract actual Claude model name(s) reported in `claude -p --output-format json` (`modelUsage` or `model`). */
export function extractClaudeReportedModel(claudeRaw, fallbackModel = 'sonnet') {
  let raw = claudeRaw;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return fallbackModel; }
  }
  if (Array.isArray(raw)) raw = raw.findLast?.((e) => isPlainObject(e) && (e.type === 'result' || 'total_cost_usd' in e || 'modelUsage' in e)) ?? null;
  if (!isPlainObject(raw)) return fallbackModel;
  if (isPlainObject(raw.modelUsage)) {
    const keys = Object.keys(raw.modelUsage).filter(Boolean);
    if (keys.length > 0) return keys.join(', ');
  }
  if (typeof raw.model === 'string' && raw.model.trim()) return raw.model.trim();
  return fallbackModel;
}

export function extractClaudeCostDetails(claudeRaw, pricingData, fallbackModel = 'sonnet') {
  let raw = claudeRaw;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { usd: 0, unpricedModels: [], uncertain: false };
    }
  }
  if (Array.isArray(raw)) raw = raw.findLast?.((e) => isPlainObject(e) && (e.type === 'result' || 'total_cost_usd' in e || 'modelUsage' in e)) ?? null;
  if (!isPlainObject(raw)) return { usd: 0, unpricedModels: [], uncertain: false };
  const total = raw.total_cost_usd;
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
    return { usd: roundUsd(total), unpricedModels: [], uncertain: false };
  }

  const unpricedModels = [];
  let uncertain = false;
  const numTurns = Math.max(1, toCount(raw.num_turns) || 1);
  const muEntries = isPlainObject(raw.modelUsage) ? Object.entries(raw.modelUsage).filter(([, v]) => isPlainObject(v)) : [];
  const allMuHaveCostUsd = muEntries.length > 0 && muEntries.every(([, mu]) => typeof mu.costUSD === 'number' && Number.isFinite(mu.costUSD) && mu.costUSD >= 0);

  // Prefer complete, model-attributable top-level `raw.requests` over aggregate `modelUsage` when `modelUsage`
  // lacks direct `costUSD` fields (e.g. multi-turn Haiku 40k + 120k where aggregate `modelUsage` hides per-turn tiers).
  if (!allMuHaveCostUsd && Array.isArray(raw.requests) && raw.requests.length > 0) {
    const reqList = raw.requests.filter(isPlainObject);
    const singleImplicitModel =
      muEntries.length === 1
        ? String(muEntries[0][0] ?? '').trim()
        : (muEntries.length === 0 && typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : '');
    const allAttributable =
      reqList.length === raw.requests.length &&
      reqList.every((r) => (typeof r.model === 'string' && r.model.trim()) || singleImplicitModel || muEntries.length === 0);

    const canonicalModelBucket = (name) => {
      const clean = String(name ?? '').trim();
      if (!clean) return '';
      return findModelPricing(pricingData?.anthropic, clean)?.key ?? clean.toLowerCase();
    };

    // Build expected aggregate across `raw.usage` (if present) AND per-model across `modelUsage` (if present)
    // so swapped or misattributed per-request model assignments are caught and rejected.
    let matchesAgg = true;
    if (isPlainObject(raw.usage) && !requestsMatchAggregate(reqList, raw.usage)) matchesAgg = false;
    if (allAttributable && muEntries.length > 0) {
      const expectedByBucket = new Map();
      for (const [rawModelName, mu] of muEntries) {
        const b = canonicalModelBucket(rawModelName || fallbackModel);
        const t = sumTokenTuple(mu);
        const prev = expectedByBucket.get(b) ?? { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
        expectedByBucket.set(b, {
          input_tokens: prev.input_tokens + t.input,
          cache_creation_input_tokens: prev.cache_creation_input_tokens + t.cacheWrite,
          cache_read_input_tokens: prev.cache_read_input_tokens + t.cached,
          output_tokens: prev.output_tokens + t.output,
        });
      }
      const reqsByBucket = new Map();
      for (const req of reqList) {
        const reqModel = (typeof req.model === 'string' && req.model.trim()) ? req.model.trim() : (singleImplicitModel || fallbackModel);
        const b = canonicalModelBucket(reqModel);
        if (!reqsByBucket.has(b)) reqsByBucket.set(b, []);
        reqsByBucket.get(b).push(req);
      }
      if (reqsByBucket.size !== expectedByBucket.size) {
        matchesAgg = false;
      } else {
        for (const [b, expAgg] of expectedByBucket.entries()) {
          const bucketReqs = reqsByBucket.get(b);
          if (!bucketReqs || !requestsMatchAggregate(bucketReqs, expAgg)) {
            matchesAgg = false;
            break;
          }
        }
      }
    }

    if (allAttributable && matchesAgg) {
      let sumUsd = 0;
      for (const req of reqList) {
        const explicitReqModel = (typeof req.model === 'string' && req.model.trim()) ? req.model.trim() : singleImplicitModel;
        const found = explicitReqModel
          ? findModelPricing(pricingData?.anthropic, explicitReqModel)
          : findModelPricing(pricingData?.anthropic, fallbackModel);
        if (!found) {
          if (explicitReqModel) unpricedModels.push(explicitReqModel);
          continue;
        }
        const detail = computeAnthropicUsageDetails({ requests: [req] }, found, { numTurns: 1 });
        sumUsd += detail.usd;
      }
      return { usd: roundUsd(sumUsd), unpricedModels: [...new Set(unpricedModels)], uncertain: false };
    }
    uncertain = true;
  }

  if (muEntries.length > 0) {
    let sumUsd = 0;
    for (const [rawModelName, mu] of muEntries) {
      if (typeof mu.costUSD === 'number' && Number.isFinite(mu.costUSD) && mu.costUSD >= 0) {
        sumUsd += mu.costUSD;
        continue;
      }
      const explicitName = String(rawModelName ?? '').trim();
      const found = explicitName
        ? findModelPricing(pricingData?.anthropic, explicitName)
        : findModelPricing(pricingData?.anthropic, fallbackModel);
      if (!found) {
        if (explicitName) unpricedModels.push(explicitName);
        continue;
      }
      const detail = computeAnthropicUsageDetails(mu, found, { numTurns });
      sumUsd += detail.usd;
      if (detail.uncertain) uncertain = true;
    }
    return { usd: roundUsd(sumUsd), unpricedModels: [...new Set(unpricedModels)], uncertain };
  }

  const usage = raw.usage;
  if (!isPlainObject(usage)) return { usd: 0, unpricedModels: [], uncertain: false };
  const explicitModel = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : '';
  const found = explicitModel
    ? findModelPricing(pricingData?.anthropic, explicitModel)
    : findModelPricing(pricingData?.anthropic, fallbackModel);
  if (!found) {
    return { usd: 0, unpricedModels: explicitModel ? [explicitModel] : [], uncertain: false };
  }
  const detail = computeAnthropicUsageDetails(usage, found, { numTurns });
  return { usd: roundUsd(detail.usd), unpricedModels: [], uncertain: uncertain || detail.uncertain };
}

/**
 * Claude cost in USD from `claude -p --output-format json` output.
 * Prefers `.total_cost_usd`; falls back to `.modelUsage` (per-model breakdown, accurate across `--fallback-model`),
 * then `.usage` × pricing; 0 when missing or when an explicit model is absent from `pricing.json`.
 */
export function extractClaudeCost(claudeRaw, pricingData, fallbackModel = 'sonnet') {
  return extractClaudeCostDetails(claudeRaw, pricingData, fallbackModel).usd;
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
    repository = null, layer = null, tier = null, runId = null, runAttempt = null, timestamp = null,
    claudeRaw = null, claudeRaws = null, claudeModel = 'sonnet', openaiRecords = [], pricingData = {}, defaultOpenAiModel = null,
  } = input;
  const rawList = Array.isArray(claudeRaws) && claudeRaws.length > 0
    ? claudeRaws.filter((x) => x !== null && x !== undefined)
    : (claudeRaw !== null && claudeRaw !== undefined ? [claudeRaw] : []);
  const claudeDetails = rawList.map((item) => extractClaudeCostDetails(item, pricingData, claudeModel));
  const claudeUsd = roundUsd(claudeDetails.reduce((acc, d) => acc + d.usd, 0));
  const claudeUnpricedModels = [...new Set(claudeDetails.flatMap((d) => d.unpricedModels))];
  const claudePricingUncertain = claudeDetails.some((d) => d.uncertain);
  const reportedClaudeModels = [...new Set(rawList.map((item) => extractClaudeReportedModel(item, claudeModel)).filter(Boolean))];
  const effectiveClaudeModel = rawList.length > 0 ? (reportedClaudeModels.join(', ') || claudeModel) : null;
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
    ...(runAttempt !== null && runAttempt !== undefined ? { runAttempt: String(runAttempt) } : {}),
    ...(timestamp ? { timestamp } : {}),
    claude: {
      model: effectiveClaudeModel,
      usd: claudeUsd,
      present: rawList.length > 0,
      ...(claudeUnpricedModels.length > 0 ? { unpricedModels: claudeUnpricedModels } : {}),
      ...(claudePricingUncertain ? { pricingUncertain: true } : {}),
    },
    openai,
    openaiUsd,
    totalUsd: roundUsd(claudeUsd + openaiUsd),
  };
}

const fmtUsd = (n) => `$${(Number(n) || 0).toFixed(4)}`;
const fmtInt = (n) => (Number(n) || 0).toLocaleString('en-US');
const cell = (v) => String(v ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export const COST_RECORD_MARKER_PREFIX = '<!-- autopilot-cost-record ';
export const COST_STEP_LOG_START_MARKER = 'cost-tracker-step-begin: v1';

/** Build the structured JSON cost record embedded in `$GITHUB_STEP_SUMMARY` and job logs. */
export function buildEmbeddedCostRecord(summary = {}) {
  const openai = Array.isArray(summary.openai) ? summary.openai : [];
  const openaiUsd = summary.openaiUsd ?? roundUsd(openai.reduce((acc, r) => acc + (Number(r?.usd) || 0), 0));
  const claudeUsd = roundUsd(summary.claude?.usd ?? 0);
  const claudeUnpriced = Array.isArray(summary.claude?.unpricedModels) ? summary.claude.unpricedModels.filter(Boolean) : [];
  const unpricedModels = [...new Set([...claudeUnpriced, ...openai.filter((r) => r?.priced === false).map((r) => r?.model ?? '(unknown)')])];
  return {
    schema_version: 1,
    timestamp: summary.timestamp ?? null,
    repository: summary.repository ?? null,
    layer: summary.layer ?? null,
    tier: summary.tier ?? null,
    run_id: summary.runId ?? null,
    run_attempt: String(summary.runAttempt ?? '1').trim() || '1',
    claude: { model: summary.claude?.model ?? null, usd: claudeUsd },
    openai_usd: openaiUsd,
    total_usd: summary.totalUsd ?? roundUsd(claudeUsd + openaiUsd),
    ...(unpricedModels.length > 0 ? { unpriced_models: unpricedModels } : {}),
    ...(summary.claude?.pricingUncertain ? { pricing_uncertain: true } : {}),
  };
}

/** Escape `--` and `>` inside JSON so untrusted strings can never break out of an HTML comment. */
function serializeHtmlCommentJson(obj) {
  return JSON.stringify(obj)
    .replace(/--/g, '\\u002d\\u002d')
    .replace(/>/g, '\\u003e')
    .replace(/</g, '\\u003c');
}

/** Render the cost summary as a GitHub-flavored Markdown section. */
export function formatCostSummaryMarkdown(summary) {
  const s = summary ?? {};
  const openai = Array.isArray(s.openai) ? s.openai : [];
  const sum = (k) => openai.reduce((acc, r) => acc + (Number(r[k]) || 0), 0);
  const models = [...new Set(openai.map((r) => r.model).filter(Boolean))];
  const claudeUnpriced = Array.isArray(s.claude?.unpricedModels) ? s.claude.unpricedModels.filter(Boolean) : [];
  const unpriced = [...new Set([...claudeUnpriced, ...openai.filter((r) => r.priced === false).map((r) => r.model ?? '(unknown)')])];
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
  if (s.claude?.pricingUncertain) {
    lines.push('', '> ℹ️ Multi-turn long-context token breakdown unavailable; Claude USD uses conservative long-context rates.');
  }
  lines.push('', `${COST_RECORD_MARKER_PREFIX}${serializeHtmlCommentJson(buildEmbeddedCostRecord(s))} -->`);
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

  const attempt = String(runAttempt ?? '').trim() || '1';
  const isoTimestamp = now().toISOString();
  const summary = buildCostSummary({
    repository, layer, tier, runId, runAttempt: attempt, timestamp: isoTimestamp,
    claudeRaw, claudeRaws, claudeModel, openaiRecords, pricingData, defaultOpenAiModel,
  });
  for (const r of summary.openai) if (!r.priced) warn(`no pricing entry for OpenAI model "${r.model}"`);
  for (const m of summary.claude?.unpricedModels ?? []) warn(`no pricing entry for Claude model "${m}"`);
  if (summary.claude?.pricingUncertain) warn('multi-turn long-context Claude usage lacked per-request token breakdown; applied conservative long-context pricing');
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
  if (url && !dryRun) {
    webhook.attempted = true;
    const payload = {
      schema_version: 1,
      timestamp: isoTimestamp,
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
      console.log(COST_STEP_LOG_START_MARKER);
      console.log(
        `cost-tracker: layer=${s.layer ?? 'unknown'} tier=${s.tier ?? '?'} ` +
        `claude=$${s.claude?.usd ?? 0} openai=$${openaiSum} total=$${s.totalUsd ?? roundUsd((s.claude?.usd ?? 0) + openaiSum)}`,
      );
      console.log(`cost-tracker-record: ${JSON.stringify(buildEmbeddedCostRecord(s))}`);
    }
  } catch (err) {
    // Cost tracking must never fail CI (runs under `if: always()`).
    console.warn(`::warning::cost-tracker: ${err?.message ?? err}`);
  }
  process.exitCode = 0;
}
