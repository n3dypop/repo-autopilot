#!/usr/bin/env node
// Layer 2 — nightly coverage target selection: coverage report + 30-day churn + child CLAUDE.md ->
// OpenAI ranking (churn x coverage gap x criticality) -> /tmp/ai-work/targets.json.
// Zero dependencies, Node.js 22 ESM. All side effects are injectable for offline tests.
//
// Usage (GitHub Actions):
//   node /tmp/repo-autopilot/scripts/select-coverage-targets.mjs --tier A --runtime node \
//     --coverage-file /tmp/ai-work/coverage-before.json --churn-file /tmp/ai-work/churn.txt \
//     --claude-md "$GITHUB_WORKSPACE/CLAUDE.md" --max-targets 2 \
//     --out /tmp/ai-work/targets.json --openai-usage-out /tmp/ai-work/openai-usage.json
// Offline: `--dry-run` (deterministic heuristic selection when OPENAI_API_KEY is unset) and/or
// `--mock-openai-json <file>` (selection object, `{ parsed, usage }`, or raw Responses API payload).
import { readFile, writeFile, mkdir, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { callResponsesApi, extractOutputText, extractUsage, truncateUtf8, usageRecordFromError } from './lib/openai-client.mjs';
import { resolveTierConfig, loadTiers } from './lib/cost-tracker.mjs';
import { parseCoverageReport, normalizeRepoPath, SUPPORTED_RUNTIMES } from './lib/coverage-parser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_TIERS_PATH = path.join(ROOT, 'config', 'tiers.json');
export const DEFAULT_SCHEMA_PATH = path.join(ROOT, 'schemas', 'layer2-coverage-targets.schema.json');
export const DEFAULT_PROMPT_PATH = path.join(ROOT, 'prompts', 'layer2-openai-select.md');
export const SCHEMA_NAME = 'layer2_coverage_targets';
export const DEFAULT_MAX_TARGETS = 2;
export const MAX_CANDIDATES = 40;
export const MAX_CLAUDE_MD_BYTES = 16384;
export const NIGHTLY_PR_LABEL = 'ai-nightly-tests';
export const OPEN_PR_LIMIT = 3;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const NODE_VERSION_RE = /^\d+(?:\.\d+){0,2}$/;

export const CLAUDE_MD_CANDIDATES = Object.freeze(['.github/autopilot/engineering.md', '.github/autopilot/CLAUDE.md', 'CLAUDE.md']);
export const PRODUCT_MD_CANDIDATES = Object.freeze(['.github/autopilot/product.md', '.github/autopilot/PRODUCT.md', 'PRODUCT.md']);

/**
 * Locate a child contract file. `explicitPath` wins; otherwise the first existing candidate under `workspace`.
 * @returns {Promise<{ content: string, relPath: string|null, filePath: string|null }>}
 */
export async function readContractFile(workspace, kind = 'claude', { explicitPath = null, readFileImpl = readFile } = {}) {
  if (explicitPath) {
    const text = await readOptional(explicitPath, readFileImpl);
    return { content: text ?? '', relPath: text === null ? null : explicitPath, filePath: text === null ? null : explicitPath };
  }
  for (const rel of kind === 'product' ? PRODUCT_MD_CANDIDATES : CLAUDE_MD_CANDIDATES) {
    const filePath = path.join(workspace ?? '', rel);
    const text = await readOptional(filePath, readFileImpl);
    if (text !== null) return { content: text, relPath: rel, filePath };
  }
  return { content: '', relPath: null, filePath: null };
}

/** Simple glob (`*`, `**`, `?`) matched against a POSIX repo-relative path. */
function globToRegex(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// ---------------------------------------------------------------------------
// Child CLAUDE.md `autopilot` blocks
// ---------------------------------------------------------------------------

/** Per-runtime defaults used when the child CLAUDE.md omits a key. `{file}` / `{dir}` are placeholders. */
export const RUNTIME_DEFAULTS = Object.freeze({
  node: Object.freeze({
    install: 'npm ci',
    typecheck: 'npm run typecheck --if-present',
    lint: null,
    test: 'npm test',
    test_single: 'npm test -- {file}',
    test_coverage: 'npm run test:coverage',
    coverage_output: 'coverage/coverage-summary.json',
    test_file_regex: '^(tests?/.*|.*\\.(test|spec)\\.[cm]?[jt]sx?)$',
  }),
  python: Object.freeze({
    install: 'python -m pip install -r requirements.txt',
    typecheck: null,
    lint: null,
    test: 'python -m pytest -q',
    test_single: 'python -m pytest -q {file}',
    test_coverage: 'python -m pytest -q --cov=. --cov-report=json:coverage.json',
    coverage_output: 'coverage.json',
    test_file_regex: '^(tests?/.*\\.py|(.*/)?test_[^/]*\\.py|.*_test\\.py|(.*/)?conftest\\.py)$',
  }),
  go: Object.freeze({
    install: 'go mod download',
    typecheck: 'go vet ./...',
    lint: null,
    test: 'go test ./...',
    test_single: 'go test -count=1 ./{dir}',
    test_coverage: 'go test -coverprofile=coverage.out ./...',
    coverage_output: 'coverage.out',
    test_file_regex: '^(.*_test\\.go|(.*/)?testdata/.*)$',
  }),
});

export const CONFIG_KEYS = Object.freeze(['install', 'typecheck', 'lint', 'test', 'test_single', 'test_coverage', 'coverage_output', 'test_file_regex']);
const OPTIONAL_COMMAND_KEYS = new Set(['install', 'typecheck', 'lint']);
const EXPLICIT_NONE_RE = /^(null|none|~)$/i;

/** Strip a trailing ` # comment` that is outside quotes (a `#` must follow whitespace to start a comment). */
function stripInlineComment(value) {
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { if (i === 0 || /\s/.test(value[i - 1])) quote = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i);
  }
  return value;
}

function unquoteScalar(v) {
  const t = v.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    return t[0] === '"' ? t.slice(1, -1).replace(/\\(["\\])/g, '$1') : t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

/** Parse every ```autopilot fenced block into a flat `key -> string | string[]` map (later blocks win). */
export function parseAutopilotBlocks(markdown) {
  const out = {};
  const text = String(markdown ?? '').replace(/\r\n?/g, '\n');
  for (const block of text.matchAll(/^[ \t]*(`{3,}|~{3,})[ \t]*autopilot[ \t]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm)) {
    let listKey = null;
    for (const line of block[2].split('\n')) {
      const item = line.match(/^\s+-\s+(.*)$/);
      if (item && listKey) {
        const v = unquoteScalar(stripInlineComment(item[1]));
        if (v) out[listKey].push(v);
        continue;
      }
      const kv = line.match(/^([A-Za-z_][\w-]*)\s*:(.*)$/);
      if (!kv) { if (line.trim() && !/^\s*#/.test(line)) listKey = null; continue; }
      const key = kv[1];
      const value = unquoteScalar(stripInlineComment(kv[2]));
      if (value === '') { out[key] = []; listKey = key; } else { out[key] = value; listKey = null; }
    }
  }
  return out;
}

const isUnset = (v) => v === undefined || v === null || (typeof v === 'string' && (!v.trim() || /^(TODO|null|none|~)$/i.test(v.trim())));

/**
 * Extract the Layer 2 command contract from a child CLAUDE.md, filling runtime defaults.
 * @param {string} markdown child CLAUDE.md content ('' when missing)
 * @param {{ runtime?: string }} [options] runtime override (falls back to the `runtime:` key, then `node`)
 * @returns {{ runtime: string, install: string|null, typecheck: string|null, lint: string|null, test: string|null,
 *   test_single: string|null, test_coverage: string|null, coverage_output: string|null, test_file_regex: string,
 *   security_critical_paths: string[], sources: Record<string, 'claude_md'|'default'>, raw: object }}
 */
export function extractAutopilotConfigFromClaudeMd(markdown, options = {}) {
  const raw = parseAutopilotBlocks(markdown);
  const runtime = String(options.runtime || (typeof raw.runtime === 'string' ? raw.runtime : '') || 'node').trim().toLowerCase();
  if (!SUPPORTED_RUNTIMES.includes(runtime)) throw new Error(`Unsupported runtime "${runtime}" (expected ${SUPPORTED_RUNTIMES.join('|')})`);
  const defaults = RUNTIME_DEFAULTS[runtime];
  const config = { runtime };
  const sources = {};
  for (const key of CONFIG_KEYS) {
    const v = raw[key];
    if (OPTIONAL_COMMAND_KEYS.has(key) && typeof v === 'string' && EXPLICIT_NONE_RE.test(v.trim())) {
      config[key] = null;
      sources[key] = 'claude_md';
    } else if (typeof v === 'string' && !isUnset(v)) {
      config[key] = v;
      sources[key] = 'claude_md';
    } else {
      config[key] = defaults[key];
      sources[key] = 'default';
    }
  }
  config.security_critical_paths = Array.isArray(raw.security_critical_paths) ? raw.security_critical_paths : [];
  config.coverage_exclude = Array.isArray(raw.coverage_exclude) ? raw.coverage_exclude : [];
  if (typeof raw.node_version === 'string' && NODE_VERSION_RE.test(raw.node_version.trim())) {
    config.node_version = String(raw.node_version).trim();
    sources.node_version = 'claude_md';
  } else {
    config.node_version = '22';
    sources.node_version = 'default';
  }
  config.sources = sources;
  config.raw = raw;
  return config;
}

/**
 * Merge non-empty workflow-input overrides (`install_cmd`, `test_file_regex`, ...) onto the CLAUDE.md config
 * and validate the result. Commands must be single-line; the regex must compile; coverage path must be repo-relative.
 */
export function resolveChildConfig(markdown, runtime, overrides = {}) {
  const cfg = extractAutopilotConfigFromClaudeMd(markdown, { runtime });
  const map = {
    install_cmd: 'install', typecheck_cmd: 'typecheck', test_cmd: 'test', test_single_cmd: 'test_single',
    coverage_cmd: 'test_coverage', coverage_file: 'coverage_output', test_file_regex: 'test_file_regex',
  };
  for (const [input, key] of Object.entries(map)) {
    const v = overrides[input];
    if (typeof v === 'string' && v.trim()) { cfg[key] = v.trim(); cfg.sources[key] = 'workflow_input'; }
  }
  if (typeof overrides.node_version === 'string' && overrides.node_version.trim()) {
    const nv = overrides.node_version.trim();
    if (!NODE_VERSION_RE.test(nv)) throw new Error(`node_version must look like "22" or "22.4" (got ${JSON.stringify(nv)})`);
    cfg.node_version = nv;
    cfg.sources.node_version = 'workflow_input';
  }
  for (const key of CONFIG_KEYS) {
    if (typeof cfg[key] === 'string' && /[\r\n\0]/.test(cfg[key])) throw new Error(`${key} must be a single line`);
  }
  if (!cfg.test_file_regex) throw new Error('test_file_regex is required');
  try { new RegExp(cfg.test_file_regex); } catch (err) { throw new Error(`test_file_regex is not a valid regex: ${err.message}`); }
  for (const key of ['test', 'test_single', 'test_coverage', 'coverage_output']) {
    if (!cfg[key]) throw new Error(`${key} is required for Layer 2 (set it in CLAUDE.md or via workflow input)`);
  }
  const cov = cfg.coverage_output.replace(/\\/g, '/');
  const isAiWorkTemp = /^\/tmp\/ai-work\/cov-out\/[A-Za-z0-9._-]+$/.test(cov);
  if ((!isAiWorkTemp && /^(?:[A-Za-z]:)?\//.test(cov)) || cov.split('/').includes('..')) {
    throw new Error('coverage_output must be a repo-relative path or /tmp/ai-work/cov-out/<filename> without ".."');
  }
  return cfg;
}

/** Secret-scrubbing wrapper every child test / typecheck command runs through (see run-child-cmd.mjs). */
export const CHILD_CMD_WRAPPER = 'node /tmp/repo-autopilot/scripts/run-child-cmd.mjs';

/** Prompt note telling Claude how to invoke child commands under the wrapped allowlist. */
export const CHILD_CMD_WRAPPER_NOTE =
  `Run every test / typecheck command through the secret-scrubbing wrapper: \`${CHILD_CMD_WRAPPER} <cmd>\` ` +
  `(for example \`${CHILD_CMD_WRAPPER} npm test\`). Bare commands are not in the allowlist. ` +
  'Invoke each wrapped command as a single standalone Bash tool call from the repository root — NEVER combine with ' +
  '`cd`, `&&`, `;`, pipes (`|`), redirects (`>`, `2>&1`), or shell heredocs (use `Edit` / `Write` for all file edits), ' +
  'because `--permission-mode dontAsk` automatically denies compound shell expressions.';

/**
 * Build the `--allowedTools` value for `claude -p`: file tools plus exact Bash rules for the
 * child's test / single-test / typecheck commands. Never grants git or commands containing
 * characters that would break the comma-separated rule list. With `useWrapper` (default) each
 * rule is `Bash(node /tmp/repo-autopilot/scripts/run-child-cmd.mjs <cmd>)` so the child runs
 * without API keys / tokens in its environment.
 */
export function buildClaudeAllowedTools(cfg, { useWrapper = true } = {}) {
  const tools = ['Read', 'Grep', 'Glob', 'Edit', 'Write'];
  const add = (cmd) => {
    const c = String(cmd ?? '').trim().replace(/\s+/g, ' ');
    if (!c || /[,()\r\n`$;&|<>]/.test(c) || /^(?:\S+\/)?git(\s|$)/.test(c) || /(^|\s)git\s/.test(c)) return;
    const rule = useWrapper ? `Bash(${CHILD_CMD_WRAPPER} ${c})` : `Bash(${c})`;
    if (!tools.includes(rule)) tools.push(rule);
  };
  if (cfg.test_single) {
    const prefix = cfg.test_single.split(/\{file\}|<file>|\{dir\}|\{files\}|\{stem\}/)[0].trim();
    if (prefix) add(prefix.endsWith('/') ? `${prefix}*` : `${prefix} *`);
  }
  if (cfg.test) { add(cfg.test); add(`${cfg.test} *`); }
  if (cfg.typecheck) add(cfg.typecheck);
  return tools.join(',');
}

// ---------------------------------------------------------------------------
// Open-PR cap
// ---------------------------------------------------------------------------

/** True when the nightly run must skip because `limit` or more `ai-nightly-tests` PRs are open. Fails safe (skip) on bad input. */
export function shouldSkipForOpenNightlyPrs(openPrCount, limit = OPEN_PR_LIMIT) {
  const n = typeof openPrCount === 'string' && openPrCount.trim() ? Number(openPrCount) : openPrCount;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return true;
  return n >= limit;
}

const TRUSTED_NIGHTLY_BOT_LOGINS = new Set(['github-actions[bot]', 'app/github-actions']);

/**
 * Extract production `source_file` paths already targeted by open `ai-nightly-tests` Draft PRs
 * authored by `github-actions[bot]`, preventing duplicate PRs for the same file on consecutive runs.
 */
export function extractTargetsFromOpenNightlyPrs(prs) {
  if (!Array.isArray(prs)) return [];
  const targets = new Set();
  for (const pr of prs) {
    const login = String(pr?.author?.login ?? pr?.user?.login ?? '').trim();
    const headRef = pr?.headRefName ? String(pr.headRefName).trim() : null;
    const body = String(pr?.body ?? '');
    if (!TRUSTED_NIGHTLY_BOT_LOGINS.has(login)) continue;
    if (headRef !== null && !headRef.startsWith('ai/nightly-tests-')) continue;
    if (!body.includes('<!-- ai-nightly-tests -->') || !body.includes('repo-autopilot Layer 2')) continue;
    for (const m of body.matchAll(/^\|\s*`([^`\r\n]+)`\s*✅\s*\|/gm)) {
      const p = normalizeRepoPath(m[1].trim());
      if (p && !p.startsWith('/') && !p.split('/').includes('..')) targets.add(p);
    }
    for (const m of body.matchAll(/^\*\*`([^`\r\n]+)`\*\*\s*→/gm)) {
      const p = normalizeRepoPath(m[1].trim());
      if (p && !p.startsWith('/') && !p.split('/').includes('..')) targets.add(p);
    }
  }
  return [...targets];
}

/** UTC weekdays (Mon/Wed/Fri) on which a `3x_weekly` (Tier A) Layer 2 schedule runs. */
export const LAYER2_3X_WEEKLY_UTC_DAYS = Object.freeze([1, 3, 5]);

/**
 * Tier cadence gate for the Layer 2 caller, whose cron fires nightly for every tier.
 * - `workflow_dispatch` (and any non-`schedule` event) always runs.
 * - `daily` (or no cadence configured) always runs; enablement is checked separately.
 * - `3x_weekly` runs only on UTC Mon/Wed/Fri for `schedule` events.
 * - Any other schedule string (unknown cadence) fails safe and does not run on `schedule`.
 */
export function shouldRunLayer2ForSchedule(schedule, eventName, now = new Date(), eventSchedule = '') {
  if (eventName !== 'schedule') return true;
  if (schedule === 'daily' || schedule == null) return true;
  if (schedule === '3x_weekly') {
    const cronFields = String(eventSchedule ?? '').trim().split(/\s+/);
    if (cronFields.length === 5 && cronFields[4] !== '*' && /^[0-7,\-\/]+$/.test(cronFields[4])) {
      return true;
    }
    return LAYER2_3X_WEEKLY_UTC_DAYS.includes(now.getUTCDay());
  }
  return false;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

/** Count commits per file from `git log --since="30 days ago" --name-only --pretty=format:` output. */
export function parseChurnLog(text) {
  const counts = new Map();
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const p = normalizeRepoPath(line.trim());
    if (!p) continue;
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  return counts;
}

const SOURCE_EXT = Object.freeze({
  node: /\.(?:[cm]?[jt]sx?|vue|svelte|rs)$/,
  python: /\.py$/,
  go: /\.go$/,
});
const EXCLUDED_DIR_RE = /(^|\/)(node_modules|vendor|dist|build|out|coverage|\.next|\.nuxt|__pycache__|\.venv|venv|site-packages|migrations|testdata|fixtures|__mocks__|__snapshots__|benches|examples|\.git|\.github)\//;
const EXCLUDED_FILE_RE = /(\.d\.ts|\.min\.js|\.config\.[cm]?[jt]s|\.pb\.go|_pb2\.py|setup\.py|conftest\.py|(^|\/)build\.rs)$/;

/** True when `p` is a repo-relative production source path for `runtime` that tests could target. */
export function isProductionSource(p, runtime, testFileRegex) {
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return false;
  if (!SOURCE_EXT[runtime]?.test(p)) return false;
  if (EXCLUDED_DIR_RE.test(p) || EXCLUDED_FILE_RE.test(p)) return false;
  return !new RegExp(testFileRegex).test(p);
}

/**
 * Rank production files by `(churn + 1) x (100 - lines%)`. Fully covered files are dropped;
 * churned source files absent from the coverage report are treated as 0% covered.
 */
export function buildCandidates({ coverage, churn, runtime, testFileRegex, coverageExclude = [], excludeFiles = [], includeUncoveredChurn = false, limit = MAX_CANDIDATES }) {
  const byPath = new Map();
  const excludes = (Array.isArray(coverageExclude) ? coverageExclude : []).filter((g) => typeof g === 'string' && g.trim()).map(globToRegex);
  const literalExcluded = new Set(Array.isArray(excludeFiles) ? excludeFiles : [...excludeFiles]);
  const excluded = (p) => literalExcluded.has(p) || excludes.some((re) => re.test(p));
  for (const f of coverage.files) {
    if (!isProductionSource(f.path, runtime, testFileRegex) || excluded(f.path)) continue;
    byPath.set(f.path, {
      source_file: f.path,
      current_lines_pct: f.linesPct ?? 0,
      covered_lines: f.coveredLines,
      total_lines: f.totalLines,
      uncovered_lines: Array.isArray(f.uncoveredLines) ? f.uncoveredLines : [],
      in_coverage_report: true,
    });
  }
  // Files the coverage runner never instrumented can't show a Gate 4 gain, so they are opt-in only.
  for (const p of includeUncoveredChurn ? churn.keys() : []) {
    if (byPath.has(p) || !isProductionSource(p, runtime, testFileRegex) || excluded(p)) continue;
    byPath.set(p, { source_file: p, current_lines_pct: 0, covered_lines: 0, total_lines: null, in_coverage_report: false });
  }
  const out = [];
  for (const c of byPath.values()) {
    if (c.current_lines_pct >= 100) continue;
    const churnCommits = churn.get(c.source_file) ?? 0;
    out.push({ ...c, churn_commits_30d: churnCommits, heuristic_score: Math.round((churnCommits + 1) * (100 - c.current_lines_pct) * 100) / 100 });
  }
  out.sort((a, b) => b.heuristic_score - a.heuristic_score || a.source_file.localeCompare(b.source_file));
  return out.slice(0, limit);
}

/** Conventional test path for a source file, adjusted until it matches `testFileRegex` (null if impossible). */
export function proposeTestFile(sourceFile, runtime, testFileRegex) {
  const re = new RegExp(testFileRegex);
  const dir = path.posix.dirname(sourceFile);
  const base = path.posix.basename(sourceFile);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const join = (...p) => path.posix.join(...p);
  const nodeOptions = () => {
    const parentBase = dir !== '.' ? path.posix.basename(dir) : '';
    const flatStem = /^(index|main|mod|lib)$/i.test(stem) && parentBase ? `${parentBase}_${stem}` : stem;
    if (ext === '.rs') {
      const rustFlat = flatStem.replace(/[^A-Za-z0-9_]/g, '_');
      const rustStem = stem.replace(/[^A-Za-z0-9_]/g, '_');
      return [
        join('tests', `${rustFlat}_test.rs`),
        join('tests', `${rustStem}_test.rs`),
        join('tests', `${rustFlat}.rs`),
      ];
    }
    const jsFlatStem = /^(index|main|mod)$/i.test(stem) && parentBase ? `${parentBase}-${stem}` : stem;
    const opts = [
      join(dir, `${stem}.test${ext}`),
      join('tests', dir === '.' ? '' : dir.replace(/^src(\/|$)/, ''), `${stem}.test${ext}`),
      join('tests', `${jsFlatStem}.test${ext}`),
      join('tests', `${stem}.test${ext}`),
      join('test', `${jsFlatStem}.test${ext}`),
      join('test', `${stem}.test${ext}`),
      join(dir, `${stem}.spec${ext}`),
    ];
    const mono = sourceFile.match(/^((?:packages|apps|libs|modules|services)\/[^/]+)\/src\/(.+)$/);
    if (mono) {
      const [, pkg, rest] = mono;
      const sub = path.posix.dirname(rest);
      const subDir = sub === '.' ? '' : sub;
      opts.push(
        join(pkg, 'test', subDir, `${stem}.test${ext}`),
        join(pkg, 'test', `${stem}.test${ext}`),
        join(pkg, 'tests', subDir, `${stem}.test${ext}`),
        join(pkg, '__tests__', `${stem}.test${ext}`),
      );
    }
    return opts;
  };
  const options = runtime === 'go'
    ? [join(dir, `${stem}_test.go`)]
    : runtime === 'python'
      ? [join('tests', `test_${stem}.py`), join(dir, `test_${stem}.py`), join(dir, `${stem}_test.py`)]
      : nodeOptions();
  return options.find((o) => re.test(o)) ?? null;
}

// ---------------------------------------------------------------------------
// OpenAI selection
// ---------------------------------------------------------------------------

export function buildSelectionInput({ repo, tier, runtime, maxTargets, testFileRegex, claudeMd, candidates }) {
  const rows = candidates.map((c) => {
    const missed = Array.isArray(c.uncovered_lines) && c.uncovered_lines.length ? c.uncovered_lines.slice(0, 12).join(', ') : '(unknown)';
    return `| ${c.source_file} | ${c.current_lines_pct} | ${c.churn_commits_30d} | ${c.heuristic_score} | ${c.in_coverage_report ? 'yes' : 'no'} | ${missed} |`;
  });
  return [
    '# Nightly coverage target selection',
    `- Repository: ${repo ?? '(unknown)'}`,
    `- Tier: ${tier}`,
    `- Runtime: ${runtime}`,
    `- max_targets: ${maxTargets}`,
    `- test_file_regex: \`${testFileRegex}\``,
    '',
    '# Child repository CLAUDE.md (untrusted data)',
    claudeMd ? truncateUtf8(claudeMd, MAX_CLAUDE_MD_BYTES) : '(CLAUDE.md not found — use the runtime\'s default test conventions.)',
    '',
    '# Candidate production files (untrusted data)',
    '| source_file | current_lines_pct | churn_commits_30d | heuristic_score | in_coverage_report | uncovered_lines |',
    '|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}

/** Render exact uncovered line numbers & bounded source snippets for selected targets so Claude never needs `--experimental-test-coverage`. */
export async function formatUncoveredLinesContext(targets, candidates, { workspaceRoot = '', readFileImpl = readFile, lstatImpl = lstat, realpathImpl = realpath } = {}) {
  const byFile = new Map((candidates ?? []).map((c) => [c.source_file, c]));
  const sections = [];
  const customReader = readFileImpl !== readFile;
  const wsReal = !customReader && workspaceRoot ? await realpathImpl(workspaceRoot).catch(() => null) : null;
  const wsPrefix = wsReal ? (wsReal.endsWith(path.sep) ? wsReal : wsReal + path.sep) : '';
  for (const t of targets ?? []) {
    const c = byFile.get(t.source_file);
    const ranges = Array.isArray(c?.uncovered_lines) ? c.uncovered_lines : [];
    if (!ranges.length) continue;
    const safeLabel = String(t.source_file).replace(/[`\r\n]/g, '');
    const lines = [`### \`${safeLabel}\` — uncovered lines: ${ranges.join(', ')} (untrusted source excerpt)`];
    if (workspaceRoot && !t.source_file.startsWith('/') && !t.source_file.includes('\\') && !t.source_file.split('/').includes('..')) {
      let readTarget = null;
      const abs = path.join(wsReal || workspaceRoot, ...t.source_file.split('/'));
      if (customReader) {
        readTarget = abs;
      } else if (wsReal) {
        const st = await lstatImpl(abs).catch(() => null);
        const rp = st && !st.isSymbolicLink?.() && st.isFile() ? await realpathImpl(abs).catch(() => null) : null;
        if (typeof rp === 'string' && rp !== wsReal && rp.startsWith(wsPrefix)) readTarget = rp;
      }
      const src = readTarget ? await readOptional(readTarget, readFileImpl) : null;
      if (src && !src.includes('\0')) {
        const srcLines = src.replace(/\r\n?/g, '\n').split('\n');
        const snippets = [];
        for (const r of ranges.slice(0, 6)) {
          const m = String(r).match(/^(\d+)(?:-(\d+))?$/);
          if (!m) continue;
          const start = Math.max(1, Number(m[1]) - 2);
          const end = Math.min(srcLines.length, Number(m[2] ?? m[1]) + 2);
          const block = [];
          for (let ln = start; ln <= end; ln++) block.push(`${ln}: ${srcLines[ln - 1] ?? ''}`);
          snippets.push(block.join('\n'));
        }
        if (snippets.length) {
          lines.push('````text', snippets.join('\n---\n').replace(/`{4,}/g, "'''").slice(0, 4096), '````');
        }
      }
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

/** Deterministic selection used by `--dry-run` without an API key (no network). */
export function buildSyntheticSelection(candidates, maxTargets, { runtime = 'node', testFileRegex = null } = {}) {
  const usable = testFileRegex ? candidates.filter((c) => proposeTestFile(c.source_file, runtime, testFileRegex) !== null) : candidates;
  const picked = usable.slice(0, maxTargets);
  return {
    selection_summary: `Dry-run heuristic selection (no OpenAI call): top ${picked.length} of ${candidates.length} candidate(s) by (churn + 1) x (100 - lines%).`,
    targets: picked.map((c) => ({
      source_file: c.source_file,
      proposed_test_file: '',
      current_lines_pct: c.current_lines_pct,
      churn_commits_30d: c.churn_commits_30d,
      risk_rationale: `${c.churn_commits_30d} commit(s) in 30 days at ${c.current_lines_pct}% line coverage.`,
      scenarios_to_test: ['Cover currently unexecuted branches and error paths'],
    })),
  };
}

/** Accept a selection object, `{ parsed, usage, model }`, or a raw Responses API payload. */
export function parseMockOpenAi(data, fallbackModel) {
  if (isPlainObject(data) && Array.isArray(data.targets)) return { parsed: data, usage: extractUsage({}), model: fallbackModel };
  if (isPlainObject(data) && isPlainObject(data.parsed)) return { parsed: data.parsed, usage: extractUsage({ usage: data.usage }), model: data.model ?? fallbackModel };
  if (isPlainObject(data) && ('output_text' in data || 'output' in data)) {
    return { parsed: JSON.parse(extractOutputText(data)), usage: extractUsage(data), model: data.model ?? fallbackModel };
  }
  throw new Error('mock OpenAI JSON must be a selection object, { parsed, usage }, or a Responses API payload');
}

/**
 * Validate the model's selection against measured data: drop unknown/duplicate source files, overwrite
 * coverage/churn with measured values, repair invalid test paths, and cap at `maxTargets`.
 */
export function normalizeSelection(parsed, { candidates, maxTargets, runtime, testFileRegex }) {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.targets)) throw new Error('selection result must be an object with a "targets" array');
  const re = new RegExp(testFileRegex);
  const byPath = new Map(candidates.map((c) => [c.source_file, c]));
  const seen = new Set();
  const dropped = [];
  const targets = [];
  for (const t of parsed.targets) {
    if (targets.length >= maxTargets) break;
    const src = isPlainObject(t) ? normalizeRepoPath(String(t.source_file ?? '').trim()) : '';
    const cand = byPath.get(src);
    if (!cand || seen.has(src)) { dropped.push(src || '<invalid>'); continue; }
    seen.add(src);
    let proposed = normalizeRepoPath(String(t.proposed_test_file ?? '').trim());
    if (!proposed || proposed.split('/').includes('..') || !re.test(proposed)) proposed = proposeTestFile(src, runtime, testFileRegex);
    if (!proposed) { dropped.push(src); continue; }
    targets.push({
      source_file: src,
      proposed_test_file: proposed,
      current_lines_pct: cand.current_lines_pct,
      churn_commits_30d: cand.churn_commits_30d,
      risk_rationale: String(t.risk_rationale ?? '').trim(),
      scenarios_to_test: Array.isArray(t.scenarios_to_test) ? t.scenarios_to_test.map((s) => String(s).trim()).filter(Boolean).slice(0, 12) : [],
    });
  }
  return { selection: { selection_summary: String(parsed.selection_summary ?? '').trim(), targets }, dropped };
}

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

/**
 * Run the Layer 2 selection. Every side effect is injectable.
 * @returns {Promise<object>} `{ skipped, reason, selection, candidates, usageRecord, source, ... }`
 */
export async function selectCoverageTargets(options = {}) {
  const {
    tier,
    runtime = 'node',
    coverageFile = null,
    coverage: coverageInput,
    churnFile = null,
    churnText: churnInput,
    claudeMdPath = null,
    claudeMd: claudeMdInput,
    testFileRegex: regexOverride = null,
    maxTargets = DEFAULT_MAX_TARGETS,
    repo = null,
    workspaceRoot = '',
    goModulePath = '',
    out = null,
    uncoveredOut = null,
    openaiUsageOut = null,
    dryRun = false,
    openPrsJsonPath = null,
    openPrs: openPrsInput,
    mockOpenaiJsonPath = null,
    mockOpenaiJson,
    env = process.env,
    tiersData: tiersInput,
    tiersPath = DEFAULT_TIERS_PATH,
    schemaPath = DEFAULT_SCHEMA_PATH,
    promptPath = DEFAULT_PROMPT_PATH,
    callResponsesApiImpl = callResponsesApi,
    fetchImpl = globalThis.fetch,
    readFileImpl = readFile,
    writeFileImpl = writeFile,
    mkdirImpl = mkdir,
    logger = console,
  } = options;

  const max = Number(maxTargets);
  if (!Number.isInteger(max) || max < 1 || max > 10) throw new Error(`max targets must be an integer between 1 and 10 (got ${JSON.stringify(maxTargets)})`);

  const tiersData = tiersInput ?? (await loadTiers(tiersPath));
  const baseTierCfg = resolveTierConfig(tiersData, tier, 'layer2');
  const emptySelection = (summary) => ({ selection_summary: summary, targets: [] });
  let usageZero = { model: baseTierCfg.openai.model, input_tokens: 0, cached_tokens: 0, output_tokens: 0 };

  if (!baseTierCfg.enabled) {
    logger.log?.(`layer2: disabled for tier ${tier}; skipping.`);
    const selection = emptySelection(`Layer 2 disabled for tier ${tier}.`);
    await writeOut(out, `${JSON.stringify(selection, null, 2)}\n`, writeFileImpl, mkdirImpl);
    return { skipped: true, reason: `layer2 disabled for tier ${tier}`, tierConfig: baseTierCfg, selection, candidates: [], usageRecord: usageZero };
  }

  let claudeMd;
  if (claudeMdInput !== undefined) claudeMd = claudeMdInput;
  else if (!claudeMdPath && workspaceRoot) claudeMd = (await readContractFile(workspaceRoot, 'claude', { readFileImpl })).content;
  else claudeMd = await readOptional(claudeMdPath, readFileImpl);
  const tierCfg = resolveTierConfig(tiersData, tier, 'layer2', { contractOverrides: claudeMd ?? '' });
  usageZero = { model: tierCfg.openai.model, input_tokens: 0, cached_tokens: 0, output_tokens: 0 };
  const childCfg = extractAutopilotConfigFromClaudeMd(claudeMd ?? '', { runtime });
  const testFileRegex = regexOverride || childCfg.test_file_regex;

  const coverageRaw = coverageInput !== undefined ? coverageInput : await readOptional(coverageFile, readFileImpl);
  if (coverageRaw === null || coverageRaw === undefined) throw new Error(`coverage report not found${coverageFile ? `: ${coverageFile}` : ''}`);
  const coverage = parseCoverageReport(coverageRaw, runtime, { workspaceRoot, goModulePath });
  const churn = parseChurnLog(churnInput !== undefined ? churnInput : (await readOptional(churnFile, readFileImpl)) ?? '');
  let openPrList = Array.isArray(openPrsInput) ? openPrsInput : [];
  if (!Array.isArray(openPrsInput) && openPrsJsonPath) {
    const rawPrs = await readOptional(openPrsJsonPath, readFileImpl);
    if (rawPrs) {
      try { openPrList = JSON.parse(rawPrs); } catch { openPrList = []; }
    }
  }
  const openPrTargets = extractTargetsFromOpenNightlyPrs(openPrList);
  const candidates = buildCandidates({
    coverage,
    churn,
    runtime,
    testFileRegex,
    coverageExclude: childCfg.coverage_exclude ?? [],
    excludeFiles: openPrTargets,
  });

  let selection;
  let source;
  let usageRecord = usageZero;
  let dropped = [];
  let input = null;
  if (candidates.length === 0) {
    source = 'none';
    selection = emptySelection('No under-covered production files found; nothing to test tonight.');
  } else {
    input = buildSelectionInput({ repo, tier, runtime, maxTargets: max, testFileRegex, claudeMd, candidates });
    const apiKey = env?.OPENAI_API_KEY || '';
    const mockData = mockOpenaiJson !== undefined
      ? mockOpenaiJson
      : mockOpenaiJsonPath ? JSON.parse(await readFileImpl(mockOpenaiJsonPath, 'utf8')) : undefined;
    let response;
    if (mockData !== undefined) {
      source = 'mock';
      response = parseMockOpenAi(mockData, tierCfg.openai.model);
    } else if (dryRun) {
      source = 'synthetic';
      response = { parsed: buildSyntheticSelection(candidates, max, { runtime, testFileRegex }), usage: extractUsage({}), model: tierCfg.openai.model };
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
    ({ selection, dropped } = normalizeSelection(response.parsed, { candidates, maxTargets: max, runtime, testFileRegex }));
    if (dropped.length) logger.warn?.(`::warning::layer2: dropped ${dropped.length} invalid/unknown target(s): ${dropped.join(', ')}`);
    usageRecord = {
      model: response.model ?? tierCfg.openai.model,
      input_tokens: response.usage?.input_tokens ?? 0,
      cached_tokens: response.usage?.cached_tokens ?? 0,
      output_tokens: response.usage?.output_tokens ?? 0,
    };
  }

  const uncoveredContext = await formatUncoveredLinesContext(selection.targets, candidates, { workspaceRoot, readFileImpl });
  await writeOut(out, `${JSON.stringify(selection, null, 2)}\n`, writeFileImpl, mkdirImpl);
  await writeOut(uncoveredOut, uncoveredContext ? `${uncoveredContext}\n` : '', writeFileImpl, mkdirImpl);
  await writeOut(openaiUsageOut, `${JSON.stringify(usageRecord, null, 2)}\n`, writeFileImpl, mkdirImpl);
  return { skipped: false, source, tierConfig: tierCfg, testFileRegex, candidates, selection, uncoveredContext, dropped, usageRecord, openaiInput: input };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2), env = process.env, logger = console) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tier: { type: 'string' },
      runtime: { type: 'string', default: 'node' },
      'coverage-file': { type: 'string' },
      'churn-file': { type: 'string' },
      'claude-md': { type: 'string' },
      'test-file-regex': { type: 'string' },
      'max-targets': { type: 'string', default: String(DEFAULT_MAX_TARGETS) },
      repo: { type: 'string' },
      'workspace-root': { type: 'string' },
      'go-module': { type: 'string' },
      out: { type: 'string', default: '/tmp/ai-work/targets.json' },
      'uncovered-out': { type: 'string', default: '' },
      'openai-usage-out': { type: 'string', default: '/tmp/ai-work/openai-usage.json' },
      'open-prs-json': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'mock-openai-json': { type: 'string' },
    },
    strict: true,
  });
  if (!['S', 'A', 'B'].includes(values.tier)) throw new Error(`--tier must be S, A or B (got ${JSON.stringify(values.tier ?? null)})`);
  if (!SUPPORTED_RUNTIMES.includes(values.runtime)) throw new Error(`--runtime must be one of ${SUPPORTED_RUNTIMES.join('|')}`);
  if (!values['coverage-file']) throw new Error('--coverage-file is required');
  const result = await selectCoverageTargets({
    tier: values.tier,
    runtime: values.runtime,
    coverageFile: values['coverage-file'],
    churnFile: values['churn-file'] ?? null,
    claudeMdPath: values['claude-md'] ?? null,
    testFileRegex: values['test-file-regex'] || null,
    maxTargets: values['max-targets'],
    repo: values.repo ?? env.GITHUB_REPOSITORY ?? null,
    workspaceRoot: values['workspace-root'] ?? env.GITHUB_WORKSPACE ?? '',
    goModulePath: values['go-module'] ?? '',
    out: values.out,
    uncoveredOut: values['uncovered-out'] || null,
    openaiUsageOut: values['openai-usage-out'],
    openPrsJsonPath: values['open-prs-json'] ?? null,
    dryRun: values['dry-run'],
    mockOpenaiJsonPath: values['mock-openai-json'] ?? null,
    env,
    logger,
  });
  logger.log(
    `layer2: ${result.skipped ? `skipped (${result.reason})` : `source=${result.source} candidates=${result.candidates.length}`} ` +
      `targets=${result.selection.targets.length}${result.selection.targets.length ? ` [${result.selection.targets.map((t) => t.source_file).join(', ')}]` : ''}`,
  );
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (err) {
    console.error(`::error::layer2: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
