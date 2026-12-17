#!/usr/bin/env node
// Layer 2 — deterministic mechanical gate verifier (zero dependencies, Node.js 22 ESM).
//
//   Gate 1  --mode files-only       every changed/added/untracked/renamed path matches test_file_regex,
//                                   at least one change, and no file was deleted.
//   Gate 3  --mode consecutive-test touched test files pass N (default 2) consecutive runs.
//           (Gate 2 — child typecheck + full suite — is run directly by the workflow.)
//   Gate 4  --mode coverage-gain    re-verifies Gate 1, then strict net line-coverage gain on the
//                                   target source files with zero regressions; writes the Draft PR body.
//
// Exit code 0 only when the gate passes; 1 on gate failure or error.
import { readFile, writeFile, mkdir, lstat, rm, rmdir, realpath } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  parsePorcelainPaths,
  verifyTestOnlyChanges,
  checkCoverageNetGain,
  parseCoverageReport,
  SUPPORTED_RUNTIMES,
} from './lib/coverage-parser.mjs';
import { sanitizeText } from './run-layer1-audit.mjs';

export const MODES = Object.freeze(['files-only', 'consecutive-test', 'coverage-gain']);
export const DEFAULT_CONSECUTIVE_RUNS = 2;
export const PR_MARKER = '<!-- ai-nightly-tests -->';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Gate 1: test-files-only
// ---------------------------------------------------------------------------

/** Parse `git status --porcelain` (v1) lines into `{ x, y, path, origPath }` entries. */
export function parsePorcelainEntries(text) {
  const entries = [];
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (line.length < 4) continue;
    const paths = parsePorcelainPaths(line);
    const x = line[0];
    const y = line[1];
    entries.push(paths.length === 2 ? { x, y, origPath: paths[0], path: paths[1] } : { x, y, origPath: null, path: paths[0] });
  }
  return entries;
}

/**
 * Gate 1. Every path (both sides of renames, untracked files included) must match the test regex,
 * there must be at least one change, and no file may be deleted (deleting tests weakens the suite).
 * @returns {{ ok: boolean, reason: string, violations: string[], deleted: string[], testFiles: string[], paths: string[] }}
 */
export function checkFilesOnly(porcelainText, testFileRegex) {
  const entries = parsePorcelainEntries(porcelainText);
  const paths = parsePorcelainPaths(porcelainText);
  const base = verifyTestOnlyChanges(paths, testFileRegex);
  const deleted = entries.filter((e) => e.x === 'D' || e.y === 'D').map((e) => e.path);
  const live = new Set(entries.filter((e) => e.x !== 'D' && e.y !== 'D').map((e) => e.path));
  const testFiles = base.matchedTestFiles.filter((p) => live.has(p));
  const problems = [];
  if (!base.ok) problems.push(base.reason);
  if (deleted.length) problems.push(`${deleted.length} file(s) deleted (Layer 2 may only add or extend tests): ${deleted.join(', ')}`);
  if (base.ok && !deleted.length && testFiles.length === 0) problems.push('No added or modified test files');
  const ok = problems.length === 0;
  return { ok, reason: ok ? base.reason : problems.join('; '), violations: base.violations, deleted, testFiles, paths };
}

// ---------------------------------------------------------------------------
// Gate 1 -> Gate 4 binding: SHA-256 manifest of the touched test files
// ---------------------------------------------------------------------------

export const MANIFEST_VERSION = 1;

/** SHA-256 hex digest of a Buffer/string. */
export const sha256 = (content) => createHash('sha256').update(content).digest('hex');

/**
 * Hash every touched test file (repo-relative path resolved under `cwd`).
 * @param {string[]} files
 * @param {{ cwd?: string, readImpl?: (absPath: string) => Promise<Buffer|string> }} [opts]
 * @returns {Promise<{ version: number, files: { path: string, sha256: string }[] }>}
 */
export async function buildTestFileManifest(files, { cwd = process.cwd(), readImpl = (p) => readFile(p) } = {}) {
  const sorted = [...new Set(files)].sort();
  const entries = [];
  for (const f of sorted) entries.push({ path: f, sha256: sha256(await readImpl(path.resolve(cwd, f))) });
  return { version: MANIFEST_VERSION, files: entries };
}

/**
 * Verify the current touched-test set and contents are exactly those recorded at Gate 1, so nothing
 * run during Gates 2-4 (typecheck, test suites, coverage) can swap or rewrite the gated tests.
 * @param {object} manifest Gate 1 manifest
 * @param {{ version: number, files: { path: string, sha256: string }[] }} current freshly built manifest
 * @returns {{ ok: boolean, reason: string, added: string[], removed: string[], changed: string[] }}
 */
export function verifyTestFileManifest(manifest, current) {
  const fail = (reason) => ({ ok: false, reason, added: [], removed: [], changed: [] });
  if (!isPlainObject(manifest) || manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.files)) {
    return fail('Gate 1 manifest is missing or malformed');
  }
  const before = new Map();
  for (const e of manifest.files) {
    if (!isPlainObject(e) || typeof e.path !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256 ?? '')) return fail('Gate 1 manifest has a malformed entry');
    before.set(e.path, e.sha256);
  }
  if (before.size === 0) return fail('Gate 1 manifest lists no test files');
  const after = new Map(current.files.map((e) => [e.path, e.sha256]));
  const added = [...after.keys()].filter((p) => !before.has(p));
  const removed = [...before.keys()].filter((p) => !after.has(p));
  const changed = [...before.keys()].filter((p) => after.has(p) && after.get(p) !== before.get(p));
  const problems = [];
  if (added.length) problems.push(`test file(s) added after Gate 1: ${added.join(', ')}`);
  if (removed.length) problems.push(`test file(s) gone after Gate 1: ${removed.join(', ')}`);
  if (changed.length) problems.push(`test file content changed after Gate 1 (SHA-256 mismatch): ${changed.join(', ')}`);
  const ok = problems.length === 0;
  return { ok, reason: ok ? `All ${before.size} test file(s) unchanged since Gate 1 (SHA-256)` : problems.join('; '), added, removed, changed };
}

// ---------------------------------------------------------------------------
// Gate 3: consecutive runs
// ---------------------------------------------------------------------------

const runPassed = (r) => r === true || (isPlainObject(r) && r.ok !== false && (r.exitCode === undefined || r.exitCode === 0) && (r.status === undefined || r.status === 0));

/**
 * Call `runFn(runNumber)` `runs` times in sequence; stop at the first failing (or throwing) run.
 * A run passes when `runFn` returns `true` or an object without `ok: false` / non-zero `exitCode`/`status`.
 */
export async function runConsecutiveChecks(runFn, runs = DEFAULT_CONSECUTIVE_RUNS) {
  if (typeof runFn !== 'function') throw new TypeError('runFn must be a function');
  if (!Number.isInteger(runs) || runs < 1) throw new TypeError('runs must be a positive integer');
  const results = [];
  for (let i = 1; i <= runs; i++) {
    let r;
    try {
      r = await runFn(i);
    } catch (err) {
      results.push({ run: i, ok: false, error: err?.message ?? String(err) });
      return { ok: false, failedRun: i, runs: results, reason: `run ${i}/${runs} threw: ${err?.message ?? err}` };
    }
    const ok = runPassed(r);
    results.push({ run: i, ok, ...(isPlainObject(r) ? { exitCode: r.exitCode ?? r.status ?? null } : {}) });
    if (!ok) return { ok: false, failedRun: i, runs: results, reason: `run ${i}/${runs} failed` };
  }
  return { ok: true, failedRun: null, runs: results, reason: `all ${runs} consecutive run(s) passed` };
}

/** POSIX single-quote a shell argument (file paths are untrusted: they come from AI-authored changes). */
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Expand a single-test command template for one file. Supports `{file}`, `<file>`, `{dir}`
 * (`.`-relative package dir, for `go test ./{dir}`), `{stem}` (basename without extension,
 * for `cargo test --test {stem}`), and `{files}` (all files at once).
 * Without a placeholder the quoted file is appended.
 */
export function expandTestCommand(template, files) {
  const tpl = String(template ?? '').trim();
  if (!tpl) throw new Error('test command template is empty');
  const list = Array.isArray(files) ? files : [files];
  // Function replacers: `$&`, `$$`, `$'`, `` $` `` in (untrusted) file names must stay literal.
  if (tpl.includes('{files}')) {
    const all = list.map(shellQuote).join(' ');
    return [tpl.replaceAll('{files}', () => all)];
  }
  return list.map((f) => {
    const dir = path.posix.dirname(f);
    const stem = path.posix.basename(f, path.posix.extname(f));
    if (/\{file\}|<file>|\{dir\}|\{stem\}/.test(tpl)) {
      const qf = shellQuote(f);
      const qd = shellQuote(dir === '.' ? '' : dir);
      const qs = shellQuote(stem);
      return tpl
        .replaceAll('{file}', () => qf)
        .replaceAll('<file>', () => qf)
        .replaceAll('{dir}', () => qd)
        .replaceAll('{stem}', () => qs);
    }
    return `${tpl} ${shellQuote(f)}`;
  });
}

function defaultExec(command, { cwd, logger }) {
  logger.log?.(`$ ${command}`);
  const r = process.platform === 'win32'
    ? spawnSync(command, { cwd, shell: true, stdio: 'inherit' })
    : spawnSync('bash', ['-euo', 'pipefail', '-c', command], { cwd, stdio: 'inherit' });
  return { exitCode: r.status ?? 1, error: r.error?.message };
}

/**
 * True for shared test fixture / package marker modules (`conftest.py`, `__init__.py`, `tests/common/mod.rs`,
 * `tests/helpers.py`) located inside a test directory (or root `conftest.py`) that are permitted by Gate 1
 * `test_file_regex` but contain zero standalone test entrypoints when passed individually to `pytest <file>`
 * (exit code 5) or `cargo test --test <stem>`. Production paths like `src/helpers/mod.rs` NEVER match.
 */
const TEST_ROOT_PREFIX_RE = /^(?:(?:packages|apps|crates|services|libs|modules|plugins)\/[^/]+\/)*(?:tests?|__tests__)\//;
// Note: In Rust Cargo, top-level `tests/<name>.rs` (even `tests/helpers.rs`) IS an executable integration test target,
// whereas nested `tests/<subdir>/*.rs` (e.g. `tests/common/mod.rs`) is a non-executable module.
const NON_EXECUTABLE_TEST_SUPPORT_LEAF_RE = /^(?:(?:[^/]+\/)*(?:conftest\.py|__init__\.py)|(?:[^/]+\/)+(?:mod|[A-Za-z0-9_-]+)\.rs|(?:[^/]+\/)*(?:helpers?|utils?|support|fixtures?|factories|test_helpers?)\.py)$/;

export function isTestSupportOnlyFile(relPath) {
  const norm = String(relPath ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!norm) return false;
  if (norm === 'conftest.py') return true;
  const m = norm.match(TEST_ROOT_PREFIX_RE);
  if (!m) return false;
  const subPath = norm.slice(m[0].length);
  return Boolean(subPath) && NON_EXECUTABLE_TEST_SUPPORT_LEAF_RE.test(subPath);
}

/**
 * Gate 3: run every touched executable test file `runs` consecutive times. Any failing command fails the run.
 * Shared fixture-only modules (`conftest.py`, `__init__.py`, `tests/common/mod.rs`) are excluded from per-file
 * invocation when at least one executable test file is present; if ONLY support files were touched, `suiteCmd`
 * is executed `runs` consecutive times (failing closed when `suiteCmd` is unset).
 * @param {{ cmdTemplate: string, files: string[], suiteCmd?: string, runs?: number, cwd?: string, execImpl?: Function, logger?: object }} opts
 */
export async function verifyConsecutiveTestRuns({ cmdTemplate, files, suiteCmd = '', runs = DEFAULT_CONSECUTIVE_RUNS, cwd = process.cwd(), execImpl = defaultExec, logger = console }) {
  const list = (files ?? []).filter((f) => typeof f === 'string' && f.trim());
  if (list.length === 0) return { ok: false, failedRun: null, runs: [], reason: 'no test files to run' };
  const runnableFiles = list.filter((f) => !isTestSupportOnlyFile(f));
  let commands;
  if (runnableFiles.length > 0) {
    commands = expandTestCommand(cmdTemplate, runnableFiles);
  } else if (typeof suiteCmd === 'string' && suiteCmd.trim()) {
    commands = [suiteCmd.trim()];
  } else {
    return {
      ok: false,
      failedRun: null,
      runs: [],
      commands: [],
      reason: 'only non-executable test support file(s) touched and no --suite-cmd fallback provided',
    };
  }
  const result = await runConsecutiveChecks(async (run) => {
    for (const command of commands) {
      const r = await execImpl(command, { cwd, run, logger });
      if (!runPassed(r)) return { ok: false, exitCode: r?.exitCode ?? r?.status ?? 1, command };
    }
    return { ok: true, exitCode: 0 };
  }, runs);
  return { ...result, commands };
}

// ---------------------------------------------------------------------------
// Gate 4: strict net coverage gain + PR body
// ---------------------------------------------------------------------------

const fmtPct = (v) => (typeof v === 'number' ? `${v.toFixed(2)}%` : 'n/a');
const fmtDelta = (v) => (typeof v === 'number' ? `${v > 0 ? '+' : ''}${v.toFixed(2)}` : 'n/a');
const code = (s) => `\`${String(s ?? '').replace(/[`\r\n]/g, '')}\``;

/** Render the Draft PR body (Markdown) for a passing (or failing, for logs) Gate 4 result. */
export function formatPrBody({ selection, gain, testFiles = [], runtime = 'node', runId = null, consecutiveRuns = DEFAULT_CONSECUTIVE_RUNS, gatesPassed = null }) {
  const box = (gate) => (gatesPassed ? (gatesPassed[gate] ? '[x]' : '[ ]') : '[x]');
  const targets = Array.isArray(selection?.targets) ? selection.targets : [];
  const bySource = new Map(targets.map((t) => [t.source_file, t]));
  const lines = [PR_MARKER, '## 🤖 AI Nightly Tests', ''];
  lines.push('Automated test-only change from repo-autopilot Layer 2. All four mechanical gates passed before this Draft PR was opened.', '');
  if (selection?.selection_summary) lines.push('### Selection', '', sanitizeText(selection.selection_summary), '');
  lines.push('### Coverage (lines)', '', '| Target | Before | After | Δ pct | Δ lines |', '|---|---:|---:|---:|---:|');
  for (const r of gain?.targets ?? []) {
    const before = r.base?.linesPct ?? (r.missing ? null : 0);
    lines.push(`| ${code(r.path)}${r.gained ? ' ✅' : ''} | ${fmtPct(before)} | ${fmtPct(r.after?.linesPct)} | ${fmtDelta(r.deltaPct)} | ${typeof r.deltaCoveredLines === 'number' ? fmtDelta(r.deltaCoveredLines).replace('.00', '') : 'n/a'} |`);
  }
  if (gain?.total) lines.push(`| **Total** | ${fmtPct(gain.total.base)} | ${fmtPct(gain.total.after)} | ${fmtDelta(Math.round((gain.total.after - gain.total.base) * 100) / 100)} | |`);
  lines.push('', '### Tested scenarios');
  for (const r of gain?.targets ?? []) {
    const t = bySource.get(r.path);
    lines.push('', `**${code(r.path)}**${t?.proposed_test_file ? ` → ${code(t.proposed_test_file)}` : ''}`);
    if (t?.risk_rationale) lines.push('', `_${sanitizeText(t.risk_rationale, { inline: true })}_`);
    const scen = Array.isArray(t?.scenarios_to_test) ? t.scenarios_to_test : [];
    lines.push('', ...(scen.length ? scen.map((s) => `- ${sanitizeText(s, { inline: true })}`) : ['- _No scenarios listed._']));
  }
  lines.push('', '### Test files changed', '', ...(testFiles.length ? testFiles.map((f) => `- ${code(f)}`) : ['- _none_']));
  lines.push(
    '',
    '### Mechanical gates',
    '',
    `- ${box('gate1')} Gate ① Only files matching \`test_file_regex\` were added/modified (no deletions)`,
    `- ${box('gate2')} Gate ② Typecheck + full test suite pass`,
    `- ${box('gate3')} Gate ③ Touched test files pass ${consecutiveRuns} consecutive runs`,
    `- ${box('gate4')} Gate ④ Strict net line-coverage gain on target file(s), zero regressions`,
    '',
    '> Review the assertions before marking ready: gates prove the tests are deterministic and add coverage, not that they assert the right behaviour.',
    '',
    '---',
    `<sub>repo-autopilot Layer 2 · runtime ${sanitizeText(runtime, { inline: true })}${runId ? ` · run ${sanitizeText(runId, { inline: true })}` : ''}</sub>`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Gate 4: Gate 1 re-check + strict net coverage gain on the selected targets.
 * @returns {{ ok: boolean, reason: string, filesOnly: object, gain: object|null, prBody: string|null }}
 */
export function checkCoverageGainGate({ porcelainText, testFileRegex, before, after, selection, runtime = 'node', workspaceRoot = '', goModulePath = '', runId = null }) {
  const filesOnly = checkFilesOnly(porcelainText, testFileRegex);
  if (!filesOnly.ok) return { ok: false, reason: `Gate 1 re-check failed: ${filesOnly.reason}`, filesOnly, gain: null, prBody: null };
  const targets = (Array.isArray(selection?.targets) ? selection.targets : []).map((t) => t?.source_file).filter(Boolean);
  if (targets.length === 0) return { ok: false, reason: 'No targets in targets.json', filesOnly, gain: null, prBody: null };
  const opts = { runtime, workspaceRoot, goModulePath };
  const gain = checkCoverageNetGain(parseCoverageReport(before, runtime, opts), parseCoverageReport(after, runtime, opts), targets, opts);
  const prBody = gain.ok ? formatPrBody({ selection, gain, testFiles: filesOnly.testFiles, runtime, runId }) : null;
  return { ok: gain.ok, reason: gain.reason, filesOnly, gain, prBody };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function writeOut(filePath, text) {
  if (!filePath) return;
  await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await writeFile(filePath, text, 'utf8');
}

function gitPorcelain(cwd) {
  return execFileSync('git', ['status', '--porcelain', '-uall'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

async function readFilesList(values) {
  const files = [...(values.files ?? [])];
  if (values['files-from']) {
    files.push(...(await readFile(values['files-from'], 'utf8')).split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  }
  return files;
}

const isSafeRepoRelPath = (rel) => {
  const s = String(rel ?? '');
  return Boolean(s) && !path.isAbsolute(s) && !s.startsWith('/') && !s.includes('\\') && !s.includes('\0') && !/(^|\/)\.\.?(\/|$)|^\.git(\/|$)/.test(s);
};

async function lstatIfExists(targetPath, lstatImpl = lstat) {
  try {
    return await lstatImpl(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function assertNoSymlinkInAbsolutePath(absPath, {
  allowMissingLeaf = false,
  expectDirectoryLeaf = false,
  expectFileLeaf = false,
  lstatImpl = lstat,
} = {}) {
  const resolved = path.resolve(String(absPath ?? ''));
  const tmpDir = path.resolve(os.tmpdir());
  const tmpReal = await realpath(tmpDir).catch(() => tmpDir);
  let startRoot = path.parse(resolved).root;
  let rest = resolved.slice(startRoot.length);
  if (tmpDir !== tmpReal && (resolved === tmpDir || resolved.startsWith(tmpDir + path.sep))) {
    startRoot = tmpDir;
    rest = resolved.slice(tmpDir.length);
  }
  const segs = rest.split(path.sep).filter(Boolean);
  let cur = startRoot;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    const isLeaf = i === segs.length - 1;
    const st = await lstatIfExists(cur, lstatImpl);
    if (!st) {
      if (isLeaf && allowMissingLeaf) return resolved;
      // Missing intermediate directories are allowed only when allowMissingLeaf is true and leaf doesn't exist yet.
      if (allowMissingLeaf) continue;
      throw new Error(`Expected path does not exist: "${cur}"`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink encountered in path "${resolved}" at "${cur}"`);
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`Non-directory ancestor encountered in path "${resolved}" at "${cur}"`);
    }
    if (isLeaf && expectDirectoryLeaf && !st.isDirectory()) {
      throw new Error(`Expected directory at "${cur}"`);
    }
    if (isLeaf && expectFileLeaf && !st.isFile()) {
      throw new Error(`Expected regular file at "${cur}"`);
    }
  }
  return resolved;
}

export async function assertSymlinkFreeAncestors(ws, relPath, {
  createMissing = false,
  allowNonFileTarget = false,
  lstatImpl = lstat,
  mkdirImpl = mkdir,
} = {}) {
  if (!isSafeRepoRelPath(relPath)) throw new Error(`Unsafe repo-relative path: ${relPath}`);
  const segs = relPath.split('/').slice(0, -1);
  let cur = ws;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = await lstatIfExists(cur, lstatImpl);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Symlink or non-directory ancestor encountered at "${cur}"`);
      }
    } else if (createMissing) {
      await mkdirImpl(cur);
    }
  }
  const targetAbs = path.join(ws, relPath);
  const tst = await lstatIfExists(targetAbs, lstatImpl);
  if (tst && (tst.isSymbolicLink() || (!allowNonFileTarget && !tst.isFile()))) {
    throw new Error(`Symlink or non-regular target file encountered at "${targetAbs}"`);
  }
  return targetAbs;
}

/**
 * Capture standalone per-file test + coverage proof for 2..4 independent executable test files in Job 1
 * (under secret-free `CHILD_ENV`) so Job 2 can salvage Gate-5-verified sibling files without executing
 * child code on the untainted runner.
 *
 * Security & integrity invariants:
 * - Every path and ancestor component is checked with `lstat` (symlinks rejected before every read/write/rm).
 * - Each isolated candidate must pass Gate 3 (`verifyConsecutiveTestRuns` x2), `testCmd`, and `coverageCmd`,
 *   and after child commands finish, `git status --porcelain -uall` must list ONLY that 1 file with its
 *   exact original Gate 1 SHA-256 and regular-file mode.
 * - Proof files (`outDir/cov-<idx>.dat` + `outDir/index.json`) are staged in memory and written ONLY AFTER
 *   all touched files are restored and verified against `gate1-manifest.json`. Any restoration/integrity
 *   error throws (exit non-zero -> workflow `discard`), whereas benign skip conditions return `{ skipped: true }`.
 */
export async function capturePerFileCoverageProofs({
  workspaceRoot = process.cwd(),
  testFileRegex,
  manifestPath,
  beforePath,
  targetsPath,
  runtime = 'node',
  goModulePath = '',
  typecheckCmd = '',
  testSingleCmd = '',
  testCmd = '',
  coverageCmd = '',
  coverageFile = '',
  outDir = '/tmp/ai-work/bundle/per-file',
  consecutiveRuns = DEFAULT_CONSECUTIVE_RUNS,
  execImpl = defaultExec,
  logger = console,
} = {}) {
  // Invalidate any pre-existing or child-planted proof directory BEFORE any early skip return,
  // failing closed on symlink ancestors or cleanup failures so stale/spoofed proofs can never survive.
  if (outDir) {
    await assertNoSymlinkInAbsolutePath(outDir, { allowMissingLeaf: true });
    await rm(outDir, { recursive: true, force: true });
  }
  if (!manifestPath || !beforePath || !targetsPath || !coverageCmd || !coverageFile || !testCmd || !testSingleCmd || !testFileRegex) {
    return { skipped: true, reason: 'missing required inputs (including standalone testSingleCmd)', entries: [] };
  }
  const ws = await realpath(workspaceRoot);
  // Validate input paths for symlinks/non-regular files OUTSIDE the benign-skip catch so any symlink tampering
  // fails closed (throws -> workflow `discard`) instead of returning `{ skipped: true }`.
  for (const inputFile of [manifestPath, beforePath, targetsPath]) {
    await assertNoSymlinkInAbsolutePath(inputFile, { allowMissingLeaf: true });
    const ist = await lstatIfExists(inputFile);
    if (ist && !ist.isFile()) {
      throw new Error(`Non-regular input file for per-file proof capture: "${inputFile}"`);
    }
  }
  let manifest;
  let beforeRaw;
  let selection;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    beforeRaw = await readFile(beforePath, 'utf8');
    selection = JSON.parse(await readFile(targetsPath, 'utf8'));
  } catch (err) {
    return { skipped: true, reason: `cannot read inputs: ${err?.message ?? err}`, entries: [] };
  }
  const manifestFiles = Array.isArray(manifest?.files) ? manifest.files : [];
  if (manifestFiles.length < 2 || manifestFiles.length > 4) {
    return { skipped: true, reason: `file count ${manifestFiles.length} outside 2..4`, entries: [] };
  }
  if (manifestFiles.some((e) => !isSafeRepoRelPath(e?.path) || isTestSupportOnlyFile(e.path) || !/^[0-9a-f]{64}$/.test(e?.sha256 ?? ''))) {
    return { skipped: true, reason: 'unsafe, malformed, or support-only test file present', entries: [] };
  }

  const isTmpCovFile = /^\/tmp\/ai-work\/cov-out\/[A-Za-z0-9._-]+$/.test(coverageFile);
  if (!isTmpCovFile && !isSafeRepoRelPath(coverageFile)) {
    return { skipped: true, reason: 'unsafe coverageFile path', entries: [] };
  }

  const staged = new Map();
  for (const entry of manifestFiles) {
    const abs = await assertSymlinkFreeAncestors(ws, entry.path);
    const bytes = await readFile(abs);
    if (sha256(bytes) !== entry.sha256) {
      throw new Error(`Touched file "${entry.path}" does not match Gate 1 SHA-256 before per-file proof capture`);
    }
    let wasTracked = false;
    try {
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'ls-files', '--error-unmatch', '--', entry.path], { cwd: ws, stdio: 'ignore' });
      wasTracked = true;
    } catch {
      wasTracked = false;
    }
    staged.set(entry.path, { bytes, sha256: entry.sha256, wasTracked });
  }

  const covAbs = isTmpCovFile ? coverageFile : path.join(ws, coverageFile);
  let covTracked = false;
  if (!isTmpCovFile) {
    try {
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'ls-files', '--error-unmatch', '--', coverageFile], { cwd: ws, stdio: 'ignore' });
      covTracked = true;
    } catch {
      covTracked = false;
    }
  }

  const stagedProofs = [];
  const createdCovDirs = new Set();
  const cleanupCovOutput = async () => {
    if (isTmpCovFile || !covTracked) {
      const targetCov = isTmpCovFile
        ? await assertNoSymlinkInAbsolutePath(covAbs, { allowMissingLeaf: true })
        : await assertSymlinkFreeAncestors(ws, coverageFile);
      const st = await lstatIfExists(targetCov);
      if (st) {
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Unsafe coverage output encountered during cleanup: ${targetCov}`);
        }
        await rm(targetCov, { force: true });
      }
    }
    for (const dir of [...createdCovDirs].reverse()) {
      await assertNoSymlinkInAbsolutePath(dir, { allowMissingLeaf: true });
      const dst = await lstatIfExists(dir);
      if (dst) {
        if (dst.isSymbolicLink() || !dst.isDirectory()) {
          throw new Error(`Unsafe coverage directory encountered during cleanup: ${dir}`);
        }
        await rmdir(dir).catch((err) => {
          if (err?.code !== 'ENOTEMPTY' && err?.code !== 'ENOENT') throw err;
        });
      }
    }
    createdCovDirs.clear();
  };

  let loopError = null;
  try {
    for (let idx = 0; idx < manifestFiles.length; idx++) {
      const item = manifestFiles[idx];
      for (const other of manifestFiles) {
        const info = staged.get(other.path);
        const otherAbs = await assertSymlinkFreeAncestors(ws, other.path, { createMissing: other.path === item.path });
        if (other.path === item.path) {
          await writeFile(otherAbs, info.bytes);
        } else if (info.wasTracked) {
          execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', 'HEAD', '--', other.path], { cwd: ws, stdio: 'ignore' });
          // Verify HEAD did not restore a symlink at `other.path`.
          await assertSymlinkFreeAncestors(ws, other.path);
        } else {
          await rm(otherAbs, { force: true });
        }
      }

      if (typecheckCmd) {
        const tc = await execImpl(typecheckCmd, { cwd: ws, logger });
        if (!runPassed(tc)) continue;
      }
      const consec = await verifyConsecutiveTestRuns({
        cmdTemplate: testSingleCmd,
        suiteCmd: testCmd,
        files: [item.path],
        runs: consecutiveRuns,
        cwd: ws,
        execImpl,
        logger,
      });
      if (!consec.ok) continue;
      const tr = await execImpl(testCmd, { cwd: ws, logger });
      if (!runPassed(tr)) continue;

      if (isTmpCovFile) {
        await assertNoSymlinkInAbsolutePath('/tmp/ai-work/cov-out', { allowMissingLeaf: true });
        await mkdir('/tmp/ai-work/cov-out', { recursive: true });
        await assertNoSymlinkInAbsolutePath('/tmp/ai-work/cov-out', { expectDirectoryLeaf: true });
      } else {
        let cur = ws;
        for (const seg of coverageFile.split('/').slice(0, -1)) {
          cur = path.join(cur, seg);
          const st = await lstatIfExists(cur);
          if (st) {
            if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Unsafe coverage directory: ${cur}`);
          } else {
            await mkdir(cur);
            createdCovDirs.add(cur);
          }
        }
      }
      if (isTmpCovFile) {
        await assertNoSymlinkInAbsolutePath(covAbs, { allowMissingLeaf: true });
      } else {
        await assertSymlinkFreeAncestors(ws, coverageFile);
      }
      const preCovSt = await lstatIfExists(covAbs);
      if (preCovSt) {
        if (preCovSt.isSymbolicLink() || !preCovSt.isFile()) throw new Error(`Unsafe pre-existing coverage file: ${covAbs}`);
        await rm(covAbs, { force: true });
      }
      const cr = await execImpl(coverageCmd, { cwd: ws, logger });
      if (!runPassed(cr)) {
        await cleanupCovOutput();
        continue;
      }
      if (isTmpCovFile) {
        await assertNoSymlinkInAbsolutePath(covAbs, { allowMissingLeaf: true });
      } else {
        await assertSymlinkFreeAncestors(ws, coverageFile);
      }
      const cst = await lstatIfExists(covAbs);
      if (!cst || cst.isSymbolicLink() || !cst.isFile()) {
        await cleanupCovOutput();
        continue;
      }
      const covRaw = await readFile(covAbs, 'utf8');
      await cleanupCovOutput();

      // Re-verify after child execution: ONLY `item.path` may be modified/untracked, it must still be a
      // regular non-executable non-symlink file, and its bytes on disk must still match `item.sha256`.
      const postItemAbs = await assertSymlinkFreeAncestors(ws, item.path);
      const postRegular = await verifyRegularTestFiles([item.path], { cwd: ws });
      if (!postRegular.ok) continue;
      const postSha = sha256(await readFile(postItemAbs));
      if (postSha !== item.sha256) continue;

      const porcelainText = execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain', '-uall'], {
        cwd: ws,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      const gateRes = checkCoverageGainGate({
        porcelainText,
        testFileRegex,
        before: beforeRaw,
        after: covRaw,
        selection,
        runtime,
        workspaceRoot: ws,
        goModulePath,
      });
      if (!gateRes.ok) continue;
      if (gateRes.filesOnly.testFiles.length !== 1 || gateRes.filesOnly.testFiles[0] !== item.path) continue;

      stagedProofs.push({
        index: idx,
        file: item.path,
        sha256: item.sha256,
        coverageFile: `per-file/cov-${idx}.dat`,
        coverageSha256: sha256(covRaw),
        consecutivePassed: true,
        covRaw,
      });
    }
  } catch (err) {
    loopError = err;
  } finally {
    await cleanupCovOutput();
    for (const entry of manifestFiles) {
      const info = staged.get(entry.path);
      const abs = await assertSymlinkFreeAncestors(ws, entry.path, { createMissing: true });
      await writeFile(abs, info.bytes);
    }
    const restoredPaths = manifestFiles.map((e) => e.path);
    const regular = await verifyRegularTestFiles(restoredPaths, { cwd: ws });
    if (!regular.ok) {
      throw new Error(`Failed regular-file check after per-file proof capture: ${regular.reason}`);
    }
    const restored = await buildTestFileManifest(restoredPaths, { cwd: ws });
    const verify = verifyTestFileManifest(manifest, restored);
    if (!verify.ok) {
      throw new Error(`Failed to restore Gate 1 manifest after per-file proof capture: ${verify.reason}`);
    }
    const finalPorcelain = execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain', '-uall'], {
      cwd: ws,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const finalFilesOnly = checkFilesOnly(finalPorcelain, testFileRegex);
    if (!finalFilesOnly.ok || finalFilesOnly.testFiles.slice().sort().join('\0') !== restoredPaths.slice().sort().join('\0')) {
      throw new Error(`Workspace dirty or mismatched after per-file proof restore: ${finalFilesOnly.reason}`);
    }
  }

  // Publish proof artifacts ONLY after workspace restoration & Gate 1 manifest verification succeeded,
  // re-validating that `outDir` has zero symlink ancestors and failing closed on any cleanup/write error.
  await assertNoSymlinkInAbsolutePath(outDir, { allowMissingLeaf: true });
  await rm(outDir, { recursive: true, force: true });
  if (loopError) {
    logger.warn?.(`::notice::Per-file proof capture skipped due to isolated run error (workspace cleanly restored): ${loopError?.message ?? loopError}`);
    return { skipped: true, reason: String(loopError?.message ?? loopError), entries: [] };
  }
  await mkdir(outDir, { recursive: true });
  await assertNoSymlinkInAbsolutePath(outDir, { expectDirectoryLeaf: true });
  const entries = [];
  for (const p of stagedProofs) {
    await writeFile(path.join(outDir, `cov-${p.index}.dat`), p.covRaw, 'utf8');
    entries.push({
      index: p.index,
      file: p.file,
      sha256: p.sha256,
      coverageFile: p.coverageFile,
      coverageSha256: p.coverageSha256,
      consecutivePassed: true,
    });
  }
  await writeFile(path.join(outDir, 'index.json'), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8');
  return { skipped: false, entries };
}

/**
 * Every touched test file must be a regular, non-executable, non-symlink file inside the workspace
 * (checked with lstat, so a symlink is never followed). Fails closed on any lstat error.
 * @returns {Promise<{ ok: boolean, reason: string, offending: { path: string, issue: string }[] }>}
 */
export async function verifyRegularTestFiles(files, { cwd = process.cwd(), lstatImpl = lstat } = {}) {
  const list = [...(files ?? [])];
  if (list.length === 0) return { ok: false, reason: 'no touched test files to verify', offending: [] };
  const offending = [];
  for (const rel of list) {
    const p = String(rel ?? '');
    if (!p || path.isAbsolute(p) || p.startsWith('/') || p.split(/[\\/]/).includes('..')) {
      offending.push({ path: p, issue: 'unsafe path' });
      continue;
    }
    let st;
    try {
      st = await lstatImpl(path.join(cwd, p));
    } catch (err) {
      offending.push({ path: p, issue: `lstat failed (${err?.code ?? err?.message ?? err})` });
      continue;
    }
    if (st.isSymbolicLink()) offending.push({ path: p, issue: 'symlink' });
    else if (!st.isFile()) offending.push({ path: p, issue: 'not a regular file' });
    else if ((Number(st.mode) & 0o111) !== 0) offending.push({ path: p, issue: 'executable' });
  }
  if (offending.length) {
    return { ok: false, reason: `non-regular test file(s): ${offending.map((o) => `${o.path} (${o.issue})`).join(', ')}`, offending };
  }
  return { ok: true, reason: `${list.length} regular non-executable test file(s)`, offending };
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const { logger = console, porcelainImpl = gitPorcelain, execImpl = defaultExec, readImpl, lstatImpl } = deps;
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string' },
      'test-file-regex': { type: 'string' },
      'porcelain-file': { type: 'string' },
      'files-out': { type: 'string' },
      'manifest-out': { type: 'string' },
      'manifest-in': { type: 'string' },
      cmd: { type: 'string' },
      'suite-cmd': { type: 'string' },
      files: { type: 'string', multiple: true },
      'files-from': { type: 'string' },
      runs: { type: 'string', default: String(DEFAULT_CONSECUTIVE_RUNS) },
      before: { type: 'string', default: '/tmp/ai-work/coverage-before.json' },
      after: { type: 'string', default: '/tmp/ai-work/coverage-after.json' },
      targets: { type: 'string', default: '/tmp/ai-work/targets.json' },
      runtime: { type: 'string', default: 'node' },
      'workspace-root': { type: 'string' },
      'go-module': { type: 'string' },
      'pr-body-out': { type: 'string', default: '/tmp/ai-work/layer2-pr-body.md' },
      'result-out': { type: 'string' },
      'run-id': { type: 'string' },
      cwd: { type: 'string' },
    },
    strict: true,
  });
  if (!MODES.includes(values.mode)) throw new Error(`--mode must be one of ${MODES.join('|')} (got ${JSON.stringify(values.mode ?? null)})`);
  const cwd = values.cwd ?? process.cwd();
  const porcelain = async () => (values['porcelain-file'] ? readFile(values['porcelain-file'], 'utf8') : porcelainImpl(cwd));
  const requireRegex = () => {
    if (!values['test-file-regex']) throw new Error('--test-file-regex is required');
    return values['test-file-regex'];
  };

  let result;
  if (values.mode === 'files-only') {
    result = checkFilesOnly(await porcelain(), requireRegex());
    if (result.ok) {
      await writeOut(values['files-out'], result.testFiles.length ? `${result.testFiles.join('\n')}\n` : '');
      if (values['manifest-out']) {
        const manifest = await buildTestFileManifest(result.testFiles, { cwd, ...(readImpl ? { readImpl } : {}) });
        await writeOut(values['manifest-out'], `${JSON.stringify(manifest, null, 2)}\n`);
      }
    }
    logger.log(`layer2 gate 1 (files-only): ${result.ok ? 'PASS' : 'FAIL'} — ${result.reason}`);
  } else if (values.mode === 'consecutive-test') {
    if (!values.cmd) throw new Error('--cmd is required for --mode consecutive-test');
    const runs = Number(values.runs);
    if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
    result = await verifyConsecutiveTestRuns({
      cmdTemplate: values.cmd,
      suiteCmd: values['suite-cmd'] ?? '',
      files: await readFilesList(values),
      runs,
      cwd,
      execImpl,
      logger,
    });
    logger.log(`layer2 gate 3 (consecutive-test x${runs}): ${result.ok ? 'PASS' : 'FAIL'} — ${result.reason}`);
  } else {
    if (!SUPPORTED_RUNTIMES.includes(values.runtime)) throw new Error(`--runtime must be one of ${SUPPORTED_RUNTIMES.join('|')}`);
    const selection = JSON.parse(await readFile(values.targets, 'utf8'));
    result = checkCoverageGainGate({
      porcelainText: await porcelain(),
      testFileRegex: requireRegex(),
      before: await readFile(values.before, 'utf8'),
      after: await readFile(values.after, 'utf8'),
      selection,
      runtime: values.runtime,
      workspaceRoot: values['workspace-root'] ?? env.GITHUB_WORKSPACE ?? '',
      goModulePath: values['go-module'] ?? '',
      runId: values['run-id'] ?? env.GITHUB_RUN_ID ?? null,
    });
    if (result.ok && values['manifest-in']) {
      let manifest = null;
      try {
        manifest = JSON.parse(await readFile(values['manifest-in'], 'utf8'));
      } catch {
        manifest = null;
      }
      const current = await buildTestFileManifest(result.filesOnly.testFiles, { cwd, ...(readImpl ? { readImpl } : {}) });
      const binding = verifyTestFileManifest(manifest, current);
      result = { ...result, manifest: binding };
      if (!binding.ok) result = { ...result, ok: false, reason: `Gate 1 binding failed: ${binding.reason}`, prBody: null };
    }
    if (result.ok) {
      const regular = await verifyRegularTestFiles(result.filesOnly.testFiles, { cwd, ...(lstatImpl ? { lstatImpl } : {}) });
      result = { ...result, regularFiles: regular };
      if (!regular.ok) result = { ...result, ok: false, reason: `Test file type check failed: ${regular.reason}`, prBody: null };
    }
    if (result.ok) {
      await writeOut(values['pr-body-out'], result.prBody);
      await writeOut(values['files-out'], `${result.filesOnly.testFiles.join('\n')}\n`);
    }
    logger.log(`layer2 gate 4 (coverage-gain): ${result.ok ? 'PASS' : 'FAIL'} — ${result.reason}`);
  }
  await writeOut(values['result-out'], `${JSON.stringify({ mode: values.mode, ...result }, null, 2)}\n`);
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const result = await main();
    if (!result.ok) {
      console.error(`::error::layer2 gate failed: ${result.reason}`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`::error::layer2 gate error: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
