// Runtime-agnostic coverage adapters and Layer 2 mechanical gates (zero dependencies).
// Normalized file shape:
//   { path, linesPct, statementsPct, branchesPct, functionsPct, coveredLines, totalLines }
// Percentages are rounded to 2 decimals; null means "not reported by this runtime".

import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const SUPPORTED_RUNTIMES = Object.freeze(['node', 'python', 'go']);
const MAX_GO_MOD_BYTES = 256 * 1024;

/** Extract `module <path>` from a Go `go.mod` file text (handles comments, quotes, and backticks). */
export function parseGoModModulePath(goModText) {
  if (typeof goModText !== 'string' || !goModText) return '';
  for (const rawLine of goModText.replace(/\r\n?/g, '\n').split('\n')) {
    const clean = rawLine.replace(/\/\/.*$/, '').trim();
    const m = clean.match(/^module\s+(?:"([^"]+)"|`([^`]+)`|(\S+))\s*$/);
    if (m) return (m[1] ?? m[2] ?? m[3] ?? '').trim();
  }
  return '';
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round2 = (n) => Math.round(n * 100) / 100;
const toCount = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** Percentage from counts; an empty set counts as fully covered (Istanbul semantics). */
export function pct(covered, total) {
  const t = toCount(total);
  if (t === 0) return 100;
  return round2((Math.min(toCount(covered), t) / t) * 100);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const isAbsolutePath = (p) => /^(?:[A-Za-z]:)?[\\/]/.test(p) || /^[A-Za-z]:$/.test(p);

/**
 * Normalize a coverage / git path to a repo-relative POSIX path:
 * `\` -> `/`, strip `workspaceRoot` prefix, strip leading `./` and `/`.
 */
export function normalizeRepoPath(filePath, workspaceRoot = '') {
  let p = String(filePath ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const root = String(workspaceRoot ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (root) {
    // Windows drive letters are case-insensitive (`D:/repo` vs `d:/repo`).
    const ci = /^[A-Za-z]:/.test(root);
    const head = p.slice(0, root.length);
    if ((ci ? head.toLowerCase() === root.toLowerCase() : head === root) && (p.length === root.length || p[root.length] === '/')) {
      p = p.slice(root.length);
    }
  }
  while (p.startsWith('./')) p = p.slice(2);
  return p.replace(/^\/+/, '');
}

/** True when `rawPath` is absolute and lies inside a non-empty `workspaceRoot` (so it normalizes to a real repo-relative path). */
function isUnderRoot(rawPath, workspaceRoot) {
  const p = String(rawPath ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const root = String(workspaceRoot ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!root) return false;
  const ci = /^[A-Za-z]:/.test(root);
  const head = p.slice(0, root.length);
  return (ci ? head.toLowerCase() === root.toLowerCase() : head === root) && (p.length === root.length || p[root.length] === '/');
}

/** An absolute raw path whose root prefix could not be stripped: only these may suffix-match in Gate 4. */
const isUnrootedAbsolute = (rawPath, workspaceRoot) => isAbsolutePath(String(rawPath ?? '')) && !isUnderRoot(rawPath, workspaceRoot);

// ---------------------------------------------------------------------------
// Report adapters
// ---------------------------------------------------------------------------

/** Compact sorted 1-based line numbers into bounded range strings (`['12', '20-24']`). */
export function compressLineRanges(lines, maxRanges = 30) {
  const nums = [...new Set((lines ?? []).filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
  const ranges = [];
  let i = 0;
  while (i < nums.length && ranges.length < maxRanges) {
    const start = nums[i];
    let end = start;
    while (i + 1 < nums.length && nums[i + 1] === end + 1) {
      i++;
      end = nums[i];
    }
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    i++;
  }
  if (i < nums.length) ranges.push(`+${nums.length - i} more`);
  return ranges;
}

function fileEntry(path, { linesPct, statementsPct = null, branchesPct = null, functionsPct = null, coveredLines, totalLines, uncoveredLines = [] }, unrootedAbsolute = false) {
  const entry = { path, linesPct, statementsPct, branchesPct, functionsPct, coveredLines, totalLines };
  // Non-enumerable so deepEqual / JSON output of file entries is unaffected.
  Object.defineProperty(entry, 'unrootedAbsolute', { value: Boolean(unrootedAbsolute), enumerable: false });
  Object.defineProperty(entry, 'uncoveredLines', { value: Array.isArray(uncoveredLines) ? uncoveredLines : [], enumerable: false });
  return entry;
}

function istanbulMetric(m) {
  if (!isPlainObject(m)) return null;
  if (toCount(m.total) > 0) return pct(m.covered, m.total);
  return typeof m.pct === 'number' && Number.isFinite(m.pct) ? round2(m.pct) : 100;
}

function parseNode(data, workspaceRoot) {
  if (!isPlainObject(data)) throw new Error('Node coverage summary must be a JSON object (coverage-summary.json)');
  const toEntry = (path, e, unrooted = false) => fileEntry(path, {
    linesPct: istanbulMetric(e.lines) ?? 100,
    statementsPct: istanbulMetric(e.statements),
    branchesPct: istanbulMetric(e.branches),
    functionsPct: istanbulMetric(e.functions),
    coveredLines: toCount(e.lines?.covered),
    totalLines: toCount(e.lines?.total),
  }, unrooted);
  const files = [];
  for (const [key, entry] of Object.entries(data)) {
    if (key === 'total' || !isPlainObject(entry)) continue;
    files.push(toEntry(normalizeRepoPath(key, workspaceRoot), entry, isUnrootedAbsolute(key, workspaceRoot)));
  }
  const total = isPlainObject(data.total) ? toEntry('total', data.total) : aggregateTotal(files);
  return { total, files };
}

function pythonSummary(path, s, unrooted = false, missingLines = []) {
  const statements = toCount(s?.num_statements);
  const covered = toCount(s?.covered_lines);
  const hasBranches = s && 'num_branches' in s;
  return fileEntry(path, {
    linesPct: pct(covered, statements),
    statementsPct: pct(covered, statements),
    branchesPct: hasBranches ? pct(s.covered_branches, s.num_branches) : null,
    functionsPct: null,
    coveredLines: covered,
    totalLines: statements,
    uncoveredLines: compressLineRanges(missingLines),
  }, unrooted);
}

function parsePython(data, workspaceRoot) {
  if (!isPlainObject(data) || !isPlainObject(data.files)) throw new Error('Python coverage report must be coverage.py JSON with a "files" object');
  const files = Object.entries(data.files).map(([key, f]) =>
    pythonSummary(normalizeRepoPath(key, workspaceRoot), f?.summary ?? {}, isUnrootedAbsolute(key, workspaceRoot), f?.missing_lines ?? []),
  );
  const total = isPlainObject(data.totals) ? pythonSummary('total', data.totals) : aggregateTotal(files);
  return { total, files };
}

/** Strip a Go module import path prefix (e.g. `github.com/org/repo/`) from coverprofile paths. */
function stripGoModule(p, modulePath) {
  const mod = String(modulePath ?? '').replace(/\/+$/, '');
  if (mod && (p === mod || p.startsWith(`${mod}/`))) return p.slice(mod.length + 1);
  return p;
}

/**
 * Go coverprofile: `mode: set|count|atomic` then
 * `path/file.go:startLine.startCol,endLine.endCol numStmt count`.
 * Lines metrics use statements (the unit `go tool cover` reports). Duplicate
 * blocks (merged profiles) are deduplicated keeping the max hit count.
 */
function parseGoProfile(text, workspaceRoot, goModulePath) {
  const blocks = new Map();
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('mode:')) return;
    const m = t.match(/^(.+):(\d+)\.(\d+),(\d+)\.(\d+) (\d+) (\d+)$/);
    if (!m) throw new Error(`Invalid Go coverprofile line ${i + 1}: ${JSON.stringify(t.slice(0, 200))}`);
    const [, file, sl, sc, el, ec, stmts, count] = m;
    const key = `${file}:${sl}.${sc},${el}.${ec}`;
    const prev = blocks.get(key);
    if (!prev || Number(count) > prev.count) blocks.set(key, { file, stmts: Number(stmts), count: Number(count) });
  });
  const perFile = new Map();
  for (const b of blocks.values()) {
    const f = perFile.get(b.file) ?? { total: 0, covered: 0 };
    f.total += b.stmts;
    if (b.count > 0) f.covered += b.stmts;
    perFile.set(b.file, f);
  }
  const files = [...perFile.entries()].map(([file, f]) => {
    const p = pct(f.covered, f.total);
    const stripped = stripGoModule(file.replace(/\\/g, '/'), goModulePath);
    return fileEntry(normalizeRepoPath(stripped, workspaceRoot), {
      linesPct: p, statementsPct: p, coveredLines: f.covered, totalLines: f.total,
    }, isUnrootedAbsolute(stripped, workspaceRoot));
  });
  return { total: aggregateTotal(files), files };
}

/**
 * Go JSON summary adapter: `{ total?, files: [{ path, coveredLines, totalLines, ... }] | { [path]: {...} } }`
 * (`coveredStatements` / `statements` accepted as aliases).
 */
function parseGoJson(data, workspaceRoot, goModulePath) {
  if (!isPlainObject(data) || (data.files === undefined)) throw new Error('Go JSON coverage summary must contain "files"');
  const raw = Array.isArray(data.files) ? data.files : Object.entries(data.files).map(([p, v]) => ({ path: p, ...v }));
  const toEntry = (path, f, unrooted = false) => {
    const covered = toCount(f.coveredLines ?? f.coveredStatements ?? f.covered);
    const total = toCount(f.totalLines ?? f.statements ?? f.total);
    const p = typeof f.linesPct === 'number' ? round2(f.linesPct) : pct(covered, total);
    return fileEntry(path, {
      linesPct: p,
      statementsPct: typeof f.statementsPct === 'number' ? round2(f.statementsPct) : p,
      branchesPct: typeof f.branchesPct === 'number' ? round2(f.branchesPct) : null,
      functionsPct: typeof f.functionsPct === 'number' ? round2(f.functionsPct) : null,
      coveredLines: covered,
      totalLines: total,
    }, unrooted);
  };
  const files = raw.filter(isPlainObject).map((f) => {
    const stripped = stripGoModule(String(f.path ?? '').replace(/\\/g, '/'), goModulePath);
    return toEntry(normalizeRepoPath(stripped, workspaceRoot), f, isUnrootedAbsolute(stripped, workspaceRoot));
  });
  const total = isPlainObject(data.total) ? toEntry('total', data.total) : aggregateTotal(files);
  return { total, files };
}

/** Sum line counts across files into a `total` entry. */
export function aggregateTotal(files) {
  const covered = files.reduce((s, f) => s + f.coveredLines, 0);
  const total = files.reduce((s, f) => s + f.totalLines, 0);
  return fileEntry('total', { linesPct: pct(covered, total), statementsPct: null, coveredLines: covered, totalLines: total });
}

/**
 * LCOV tracefile: SF/DA/LF/LH/FNF/FNH/BRF/BRH/end_of_record. Repeated records for one
 * file (merged tracefiles) deduplicate DA lines by max hit count.
 */
function parseLcov(text, workspaceRoot, goModulePath, runtime) {
  const perFile = new Map();
  let cur = null;
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith('SF:')) {
      const rawPath = t.slice(3).trim();
      const slashed = rawPath.replace(/\\/g, '/');
      const hasRoot = Boolean(String(workspaceRoot ?? '').trim());
      const invalid = !rawPath
        || rawPath.includes('\0')
        || slashed.split('/').includes('..')
        || (hasRoot && isAbsolutePath(rawPath) && !isUnderRoot(rawPath, workspaceRoot));
      if (invalid) {
        cur = null; // ignore every record until end_of_record
        continue;
      }
      let p = slashed;
      if (runtime === 'go') p = stripGoModule(p, goModulePath);
      const key = normalizeRepoPath(p, workspaceRoot);
      if (!key) { cur = null; continue; }
      cur = perFile.get(key) ?? { da: new Map(), lf: 0, lh: 0, fnf: 0, fnh: 0, brf: 0, brh: 0, unrooted: false };
      if (isUnrootedAbsolute(p, workspaceRoot)) cur.unrooted = true;
      perFile.set(key, cur);
    } else if (t === 'end_of_record') {
      cur = null;
    } else if (cur) {
      const idx = t.indexOf(':');
      if (idx < 0) continue;
      const k = t.slice(0, idx);
      const v = t.slice(idx + 1);
      if (k === 'DA') {
        const parts = v.split(',');
        // Only positive safe-integer line numbers with non-negative safe-integer hit counts are evidence.
        if (!(parts.length >= 2 && /^[1-9]\d*$/.test(parts[0].trim()) && /^\d+$/.test(parts[1].trim()))) continue;
        const n = Number(parts[0].trim());
        const hits = Number(parts[1].trim());
        if (!Number.isSafeInteger(n) || !Number.isSafeInteger(hits)) continue;
        cur.da.set(n, Math.max(cur.da.get(n) ?? 0, hits));
      } else if (['LF', 'LH', 'FNF', 'FNH', 'BRF', 'BRH'].includes(k)) {
        if (!/^\d+$/.test(v.trim())) continue;
        const val = Number(v.trim());
        if (!Number.isSafeInteger(val)) continue;
        const field = k.toLowerCase();
        cur[field] = Math.max(cur[field], val);
      }
    }
  }
  const files = [...perFile.entries()].map(([path, f]) => {
    const hasDa = f.da.size > 0;
    const totalLines = hasDa ? f.da.size : f.lf;
    const coveredLines = hasDa ? [...f.da.values()].filter((h) => h > 0).length : Math.min(f.lh, f.lf);
    const p = pct(coveredLines, totalLines);
    const missed = hasDa
      ? compressLineRanges([...f.da.entries()].filter(([, h]) => h === 0).map(([n]) => n))
      : [];
    return fileEntry(path, {
      linesPct: p,
      statementsPct: p,
      branchesPct: f.brf > 0 ? pct(f.brh, f.brf) : null,
      functionsPct: f.fnf > 0 ? pct(f.fnh, f.fnf) : null,
      coveredLines,
      totalLines,
      uncoveredLines: missed,
    }, f.unrooted);
  });
  return { total: aggregateTotal(files), files };
}

const looksLikeLcov = (s) => s.includes('SF:') && s.includes('end_of_record');

/**
 * Parse a coverage report into `{ runtime, total, files }`.
 * @param {string|object} input JSON string / parsed object, or Go coverprofile text
 * @param {'node'|'python'|'go'} runtime
 * @param {{ workspaceRoot?: string, goModulePath?: string }} [options]
 */
export function parseCoverageReport(input, runtime = 'node', options = {}) {
  const { workspaceRoot = '' } = options;
  let { goModulePath = '' } = options;
  if (runtime === 'go' && !goModulePath && workspaceRoot) {
    try {
      const rootStat = lstatSync(workspaceRoot);
      if (rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
        const goModPath = path.join(workspaceRoot, 'go.mod');
        const st = lstatSync(goModPath);
        if (st.isFile() && !st.isSymbolicLink() && st.size >= 0 && st.size <= MAX_GO_MOD_BYTES) {
          goModulePath = parseGoModModulePath(readFileSync(goModPath, 'utf8'));
        }
      }
    } catch {
      goModulePath = '';
    }
  }
  if (!SUPPORTED_RUNTIMES.includes(runtime)) throw new Error(`Unsupported runtime "${runtime}" (expected ${SUPPORTED_RUNTIMES.join('|')})`);
  let data = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (runtime === 'node' && trimmed === '') return { runtime, total: aggregateTotal([]), files: [] };
    if (!trimmed.startsWith('{') && looksLikeLcov(trimmed)) return { runtime, ...parseLcov(input, workspaceRoot, goModulePath, runtime) };
    if (runtime === 'go' && !trimmed.startsWith('{')) return { runtime, ...parseGoProfile(input, workspaceRoot, goModulePath) };
    try {
      data = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid ${runtime} coverage JSON: ${err.message}`);
    }
  }
  if (runtime === 'node') return { runtime, ...parseNode(data, workspaceRoot) };
  if (runtime === 'python') return { runtime, ...parsePython(data, workspaceRoot) };
  return { runtime, ...parseGoJson(data, workspaceRoot, goModulePath) };
}

// ---------------------------------------------------------------------------
// Layer 2 Gate 2: test-only changes
// ---------------------------------------------------------------------------

function toRegex(pattern) {
  if (pattern instanceof RegExp) return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')); // drop stateful flags
  if (typeof pattern === 'string' && pattern.trim()) return new RegExp(pattern);
  throw new TypeError('testPatternRegex must be a RegExp or a non-empty regex string');
}

const C_ESCAPES = { a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '"': 0x22, '\\': 0x5c };

/**
 * Undo Git's C-style path quoting (core.quotePath): backslash escapes (`\\`, `\"`, `\t`, `\n`, ...)
 * and 3-digit octal byte escapes (e.g. `\303\251` for "é"), collected as raw bytes and decoded as UTF-8.
 * @param {string} inner the quoted path without its surrounding double quotes
 */
export function unquoteGitPath(inner) {
  const src = String(inner);
  const bytes = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\\' && i + 1 < src.length) {
      const oct = src.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8) & 0xff);
        i += 3;
        continue;
      }
      const esc = C_ESCAPES[src[i + 1]];
      if (esc !== undefined) {
        bytes.push(esc);
        i += 1;
        continue;
      }
    }
    // Encode by code point (not code unit) so astral characters survive the byte round trip.
    const cp = src.codePointAt(i);
    if (cp > 0xffff) i++;
    bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Extract paths from `git status --porcelain` (v1) output. Both sides of a
 * rename/copy are returned so that moving a production file is caught.
 */
export function parsePorcelainPaths(text) {
  const out = [];
  const unq = (s) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? unquoteGitPath(s.slice(1, -1)) : s);
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (line.length < 4) continue;
    const rest = line.slice(3);
    const arrow = rest.indexOf(' -> ');
    if (/[RC]/.test(line.slice(0, 2)) && arrow >= 0) out.push(unq(rest.slice(0, arrow)), unq(rest.slice(arrow + 4)));
    else out.push(unq(rest));
  }
  return out;
}

/**
 * Gate 2: every changed path must match the test-file regex.
 * Fails on an empty change set, absolute paths, or `..` traversal.
 * @returns {{ ok: boolean, violations: string[], matchedTestFiles: string[], reason: string }}
 */
export function verifyTestOnlyChanges(changedFiles, testPatternRegex) {
  const re = toRegex(testPatternRegex);
  if (!Array.isArray(changedFiles)) throw new TypeError('changedFiles must be an array of repo-relative paths');
  const violations = [];
  const matchedTestFiles = [];
  const seenViolations = new Set();
  const seenMatched = new Set();
  let nonBlank = 0;
  const addViolation = (v) => {
    if (!seenViolations.has(v)) { seenViolations.add(v); violations.push(v); }
  };
  // Validate EVERY raw entry before any deduplication, so an unsafe alias can never
  // hide behind an equivalent safe spelling of the same path.
  for (const raw of changedFiles) {
    if (typeof raw !== 'string') { addViolation(`<non-string entry: ${JSON.stringify(raw) ?? String(raw)}>`); nonBlank++; continue; }
    if (!raw.trim()) { addViolation('<empty path>'); continue; }
    nonBlank++;
    const slashed = raw.replace(/\\/g, '/');
    const p = normalizeRepoPath(raw); // no trimming: whitespace is significant in file names
    const unsafe = raw.includes('\0') || isAbsolutePath(raw) || slashed.split('/').includes('..') || p.split('/').includes('..');
    if (unsafe || !p || !re.test(p)) addViolation(p || raw);
    else if (!seenMatched.has(p)) { seenMatched.add(p); matchedTestFiles.push(p); }
  }
  if (nonBlank === 0) return { ok: false, violations, matchedTestFiles, reason: 'No changed files: nothing to verify (Gate 2 requires at least one test file change)' };
  if (violations.length) {
    return { ok: false, violations, matchedTestFiles, reason: `${violations.length} non-test or unsafe file(s) changed: ${violations.join(', ')}` };
  }
  return { ok: true, violations, matchedTestFiles, reason: `All ${matchedTestFiles.length} changed file(s) match the test pattern` };
}

// ---------------------------------------------------------------------------
// Layer 2 Gate 4: strict coverage net gain
// ---------------------------------------------------------------------------

function ensureParsed(report, options) {
  if (isPlainObject(report) && Array.isArray(report.files) && isPlainObject(report.total)) return report;
  return parseCoverageReport(report, options.runtime ?? 'node', options);
}

function lookup(report, target) {
  const exact = report.files.find((f) => f.path === target);
  if (exact) return exact;
  // Suffix fallback ONLY for entries that came from an absolute path that could not be root-stripped.
  // Repo-relative entries (e.g. packages/core/src/shared.js) never match a shorter target (src/shared.js).
  const hits = report.files.filter((f) => f.unrootedAbsolute === true && f.path.endsWith(`/${target}`));
  return hits.length === 1 ? hits[0] : null;
}

// Covered-line counts are authoritative: a shrinking denominator (4/10 -> 4/5, 4/10 -> 3/5) raises
// linesPct without testing anything new. A gain needs strictly more covered lines (and no pct drop);
// fewer covered lines, or a lower pct, is always a regression.
const gained = (b, a) => a.coveredLines > b.coveredLines && a.linesPct >= b.linesPct;
const regressed = (b, a) => a.coveredLines < b.coveredLines || a.linesPct < b.linesPct;

/**
 * Gate 4: at least one target file strictly gains line coverage, no target
 * regresses, and overall total line coverage does not regress.
 * Reports may be raw (parsed with `options.runtime`) or already normalized.
 * @param {{ runtime?: string, workspaceRoot?: string, goModulePath?: string }} [options]
 */
export function checkCoverageNetGain(baselineReport, afterReport, targetFiles, options = {}) {
  const base = ensureParsed(baselineReport, options);
  const after = ensureParsed(afterReport, options);
  const targets = [...new Set((Array.isArray(targetFiles) ? targetFiles : [targetFiles])
    .filter((t) => typeof t === 'string' && t.trim())
    .map((t) => normalizeRepoPath(t.trim(), options.workspaceRoot ?? '')))];

  const totalResult = {
    base: base.total.linesPct,
    after: after.total.linesPct,
    baseCoveredLines: base.total.coveredLines,
    afterCoveredLines: after.total.coveredLines,
    regressed: after.total.coveredLines < base.total.coveredLines,
    regressedFiles: [],
  };
  if (targets.length === 0) {
    return { ok: false, reason: 'No target files given for coverage net-gain check', targets: [], total: totalResult };
  }

  const results = targets.map((t) => {
    const b = lookup(base, t);
    const a = lookup(after, t);
    if (!a) return { path: t, base: b, after: null, gained: false, regressed: !!b && b.coveredLines > 0, missing: true };
    // Not loaded (or zero measurable lines) at baseline = nothing covered yet.
    const bEff = b && b.totalLines > 0 ? b : { linesPct: 0, coveredLines: 0 };
    // A target absent (or with nothing covered) at baseline only gains when real lines are now covered;
    // a zero-line file reported as 100% is not a gain.
    const fromNothing = !b || b.coveredLines === 0;
    const realGain = gained(bEff, a) && (!fromNothing || (a.totalLines > 0 && a.coveredLines > 0));
    return {
      path: t,
      base: b,
      after: a,
      gained: realGain,
      regressed: regressed(bEff, a),
      missing: false,
      deltaPct: round2(a.linesPct - bEff.linesPct),
      deltaCoveredLines: a.coveredLines - bEff.coveredLines,
    };
  });

  // Per-file non-regression for covered non-target baseline files. Aggregate pct is not used:
  // newly loaded files can legitimately dilute it.
  const targetSet = new Set(targets);
  const regressedFiles = [];
  const afterByPath = new Map(after.files.map((f) => [f.path, f]));
  for (const b of base.files) {
    if (b.coveredLines <= 0 || targetSet.has(b.path)) continue;
    const a = afterByPath.get(b.path);
    if (!a || regressed(b, a)) regressedFiles.push(b.path);
  }
  totalResult.regressedFiles = regressedFiles;
  totalResult.regressed = regressedFiles.length > 0 || after.total.coveredLines < base.total.coveredLines;

  const problems = [];
  if (!results.some((r) => r.gained)) problems.push('no target file gained line coverage');
  const reg = results.filter((r) => r.regressed).map((r) => r.path);
  if (reg.length) problems.push(`target coverage regressed: ${reg.join(', ')}`);
  const missing = results.filter((r) => r.missing).map((r) => r.path);
  if (missing.length) problems.push(`target missing from post-change report: ${missing.join(', ')}`);
  if (regressedFiles.length > 0) problems.push(`baseline file coverage regressed: ${regressedFiles.join(', ')}`);
  else if (totalResult.regressed) problems.push(`total covered lines regressed (${base.total.coveredLines} -> ${after.total.coveredLines})`);

  const ok = problems.length === 0;
  const gainedList = results.filter((r) => r.gained).map((r) => `${r.path} (+${r.deltaPct}%, +${r.deltaCoveredLines} lines)`);
  return {
    ok,
    reason: ok ? `Net coverage gain on ${gainedList.join(', ')}; total ${totalResult.base}% -> ${totalResult.after}%` : problems.join('; '),
    targets: results,
    total: totalResult,
  };
}
