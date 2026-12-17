#!/usr/bin/env node
// One-command child-repository onboarding & migration CLI for `repo-autopilot`.
// Zero external dependencies, Node.js 22 ESM. All side effects (`execImpl`, `readFileImpl`, `writeFileImpl`)
// are injectable for 100% offline unit tests and `--dry-run` previews.
//
// Key design:
//   1. Publishes child contracts as `engineering.md` & `product.md` onto a remote-only orphan/config
//      branch (`refs/heads/autopilot-config` by default) via the GitHub Git Data API — keeping the child
//      repository's `main` branch and local working tree 100% free of `CLAUDE.md`, `AGENTS.md`, or `PRODUCT.md`
//      so interactive local coding agents never experience instruction collisions.
//   2. Auto-detects stack (`node` / `python` / `go`), package manager, test/coverage commands (Istanbul,
//      Vitest, Jest, native `node --test` LCOV, monorepo `packages/*`, `pytest`, `go test`), and `test_file_regex`.
//   3. Supports `--migrate-from-repo` to copy existing `.github/autopilot/{engineering,CLAUDE}.md` and
//      `.github/autopilot/{product,PRODUCT}.md` onto remote `refs/heads/autopilot-config` while deleting
//      legacy `.github/autopilot/CLAUDE.md` & `.github/autopilot/PRODUCT.md` from the default branch in the PR.
//   4. Provisions labels (7), Discussions, and Actions PR permissions via `gh`, and opens a SHA-pinned
//      `.github/workflows/ai-qa-events.yml` + `ai-qa-schedules.yml` Pull Request.
import { readFile, writeFile, mkdir, readdir, stat, lstat, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { assertSafeRefName, DEFAULT_CONFIG_BRANCH } from './fetch-autopilot-config.mjs';

const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const SAFE_CMD_VALUE_RE = /^[^\r\n\0]+$/;
const RESERVED_PRIMARY_BRANCHES = new Set(['main', 'master', 'develop', 'trunk', 'production', 'staging', 'release']);
const ALLOWED_CONFIG_TREE_PATHS = new Set(['engineering.md', 'autopilot.md', 'CLAUDE.md', 'product.md', 'PRODUCT.md']);
const CONTRACT_CANDIDATES = new Set([
  '.github/autopilot/engineering.md',
  '.github/autopilot/CLAUDE.md',
  'CLAUDE.md',
  '.github/autopilot/product.md',
  '.github/autopilot/PRODUCT.md',
  'PRODUCT.md',
]);

export function assertDistinctOnboardingBranches({
  defaultBranch = 'main',
  configBranch = DEFAULT_CONFIG_BRANCH,
  prBranch = 'autopilot/onboard',
  syncConfigOnly = false,
  forcePrBranch = false,
}) {
  const def = assertSafeRefName(defaultBranch, 'base-branch');
  const cfg = assertSafeRefName(configBranch, 'config-branch');
  if (cfg === def || RESERVED_PRIMARY_BRANCHES.has(cfg)) {
    throw new Error(`Refusing unsafe --config-branch "${cfg}" (must be distinct from "${def}" and primary branches)`);
  }
  if (!syncConfigOnly) {
    const pr = assertSafeRefName(prBranch, 'pr-branch');
    if (pr === def || pr === cfg || RESERVED_PRIMARY_BRANCHES.has(pr)) {
      throw new Error(`Refusing unsafe --pr-branch "${pr}" (must be distinct from "${def}", "${cfg}", and primary branches)`);
    }
    if (!forcePrBranch && !pr.startsWith('autopilot/')) {
      throw new Error(`--pr-branch "${pr}" must start with "autopilot/" (or pass --force-pr-branch)`);
    }
  }
}

export const REQUIRED_LABELS = Object.freeze([
  { name: 'deep-audit', color: 'B60205', description: 'Layer 1: re-run PR review with deep-audit models' },
  { name: 'ai-nightly-tests', color: '0E8A16', description: 'Layer 2: AI-generated nightly test PRs' },
  { name: 'ai-weekly-audit', color: '5319E7', description: 'Layer 3: weekly security/debt audit' },
  { name: 'ai-fix', color: 'D93F0B', description: 'Layer 4: request a minimal-diff AI fix' },
  { name: 'ai-prototype', color: '1D76DB', description: 'Layer 5: request a feature-flagged MVP Draft PR' },
  { name: 'ai-cost-report', color: 'FBCA04', description: 'Monthly AI cost & credit report' },
  { name: 'ai-doc-sync', color: 'C5DEF5', description: 'Layer 3: AI documentation-sync Draft PRs' },
]);

export const LEGACY_CONTRACT_PATHS = Object.freeze([
  '.github/autopilot/CLAUDE.md',
  '.github/autopilot/PRODUCT.md',
]);

function defaultExec(cmd, args, { cwd, input, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    child.stdout.on('data', (buf) => {
      outLen += buf.length;
      if (outLen <= maxBuffer) outChunks.push(buf);
    });
    child.stderr.on('data', (buf) => {
      errLen += buf.length;
      if (errLen <= maxBuffer) errChunks.push(buf);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) return resolve(stdout);
      const err = new Error(`Command failed (${cmd} ${args.slice(0, 3).join(' ')}): ${stderr.trim() || `exit ${code}`}`);
      err.code = code;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
    if (input !== undefined && input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function parseGitHubRepoSlug(raw) {
  const s = String(raw ?? '').trim();
  if (SAFE_REPO_RE.test(s) && !s.endsWith('.git')) return s;
  const m = s.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (m && SAFE_REPO_RE.test(m[1])) return m[1];
  throw new Error(`Invalid GitHub repository slug (expected owner/name): ${JSON.stringify(raw)}`);
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
}

function cleanSingleLine(val, fallback) {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s && SAFE_CMD_VALUE_RE.test(s) ? s : fallback;
}

function extractFirstReadmeSummary(readme, repoName) {
  const lines = String(readme ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('![') || line.startsWith('[!') || line.startsWith('>') || line.startsWith('```') || line.startsWith('<!--') || line.startsWith('|') || line.startsWith('- ')) continue;
    const stripped = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, '').trim();
    if (stripped.length >= 16) return stripped.slice(0, 220);
  }
  return `${repoName} helps developers ship reliable software faster with minimal operational overhead.`;
}

function parseMajorNodeVersion(raw, { capAtLts = false } = {}) {
  const m = String(raw ?? '').match(/(\d{2})/);
  if (!m) return '22';
  const n = Number.parseInt(m[1], 10);
  if (n < 18 || n > 26) return '22';
  if (capAtLts && n > 24) return '24';
  return String(n);
}

function parsePythonVersion(pyVerFile, pyproj) {
  const fromFile = String(pyVerFile ?? '').match(/(\d+\.\d+)/)?.[1];
  if (fromFile) return fromFile;
  const fromReq = String(pyproj ?? '').match(/requires-python\s*=\s*["'][^"']*?(\d+\.\d+)/)?.[1];
  return fromReq || '3.12';
}

/**
 * Inspect repository manifest files and file list to infer stack & canonical commands.
 * @param {object} snapshot
 * @param {Record<string, string>} [snapshot.files] map of repo-relative path -> UTF-8 content
 * @param {string[]} [snapshot.paths] repo-relative file paths present at HEAD
 * @param {object} [opts]
 */
export function detectRepoStack(snapshot = {}, opts = {}) {
  const files = snapshot.files ?? {};
  const pathSet = new Set([...Object.keys(files), ...(snapshot.paths ?? [])].map((p) => p.replace(/\\/g, '/')));
  const has = (p) => pathSet.has(p);
  const repoName = String(opts.repoName || 'project').split('/').pop();
  const readme = files['README.md'] || files['readme.md'] || '';
  const oneLiner = extractFirstReadmeSummary(readme, repoName);

  const forcedRuntime = opts.runtimeOverride ? String(opts.runtimeOverride).trim() : '';
  if (forcedRuntime && !['node', 'python', 'go'].includes(forcedRuntime)) {
    throw new Error(`Invalid runtime "${forcedRuntime}" (expected node, python or go)`);
  }

  const hasNoManifest = !has('package.json')
    && !has('pyproject.toml')
    && !has('requirements.txt')
    && !has('setup.py')
    && !has('go.mod')
    && !has('Cargo.toml')
    && !has('CMakeLists.txt');
  const nonWorkflowPaths = [...pathSet].filter((p) => !p.startsWith('.github/') && !p.startsWith('.git/'));
  const hasPythonFiles = nonWorkflowPaths.some((p) => p.endsWith('.py'));
  const hasJsTsFiles = nonWorkflowPaths.some((p) => /\.[cm]?[jt]sx?$/.test(p));
  const hasAnyCodeFiles = nonWorkflowPaths.some((p) => /\.(?:[cm]?[jt]sx?|py|go|rs|cpp|cc|cxx|c|h|hpp|java|kt|swift)$/.test(p));

  let runtime = forcedRuntime;
  if (!runtime) {
    if (has('package.json')) runtime = 'node';
    else if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) runtime = 'python';
    else if (has('go.mod')) runtime = 'go';
    else if (hasNoManifest && hasPythonFiles && !hasJsTsFiles) runtime = 'python';
    else runtime = 'node';
  }

  if (runtime === 'go') {
    const goMod = files['go.mod'] ?? '';
    const goVer = goMod.match(/^go\s+(\d+\.\d+)/m)?.[1] ?? '1.22';
    return {
      runtime: 'go',
      language: 'Go',
      framework: 'Go module',
      package_manager: 'go',
      version_key: 'go_version',
      version_value: goVer,
      install: 'go mod download',
      typecheck: 'go vet ./...',
      lint: has('.golangci.yml') || has('.golangci.yaml') ? 'golangci-lint run' : 'go vet ./...',
      test: 'go test ./...',
      test_single: 'go test ./{dir}',
      test_coverage: 'go test -coverprofile=coverage.out ./...',
      coverage_output: 'coverage.out',
      test_file_regex: '(^|/)[^/]+_test\\.go$',
      source_dirs: has('cmd') || has('internal') ? '`cmd/`, `internal/`' : 'repository root packages',
      test_dirs: 'colocated `*_test.go`',
      security_critical_paths: ['**/auth/**', '**/crypto/**', '.github/**'],
      oneLiner,
    };
  }

  if (runtime === 'python') {
    const pyproj = files['pyproject.toml'] ?? '';
    const hasPythonManifest = has('pyproject.toml') || has('requirements.txt') || has('setup.py');
    const pyVer = hasPythonManifest ? parsePythonVersion(files['.python-version'], pyproj) : (parsePythonVersion(files['.python-version'], '') || '3.11');
    const pm = has('uv.lock') || /\[tool\.uv\]/.test(pyproj)
      ? 'uv'
      : has('poetry.lock') || /\[tool\.poetry\]/.test(pyproj)
        ? 'poetry'
        : 'pip';
    const runPrefix = pm === 'uv' ? 'uv run ' : pm === 'poetry' ? 'poetry run ' : '';
    const install = pm === 'uv'
      ? 'uv sync'
      : pm === 'poetry'
        ? 'poetry install'
        : has('requirements-dev.txt')
          ? 'pip install -r requirements-dev.txt'
          : has('requirements.txt')
            ? 'pip install -r requirements.txt'
            : has('pyproject.toml') || has('setup.py')
              ? 'pip install -e .'
              : 'none';
    const hasMypy = /mypy/.test(pyproj) || has('mypy.ini');
    const hasRuff = /ruff/.test(pyproj) || has('ruff.toml');
    const hasPytestInDeps = /\bpytest\b/i.test(pyproj)
      || /\bpytest\b/i.test(files['requirements.txt'] ?? '')
      || /\bpytest\b/i.test(files['requirements-dev.txt'] ?? '');
    const hasScriptsVaultCheck = has('scripts/check-vault.py');
    const hasScriptsUnittest = !has('tests') && nonWorkflowPaths.some((p) => /^scripts\/test_[^/]+\.py$/.test(p));
    const framework = /fastapi/i.test(pyproj)
      ? 'FastAPI'
      : /django/i.test(pyproj)
        ? 'Django'
        : /flask/i.test(pyproj)
          ? 'Flask'
          : !hasPythonManifest
            ? 'Python (stdlib / documentation validation)'
            : 'Python';
    const typecheck = hasMypy
      ? `${runPrefix}mypy .`
      : hasScriptsVaultCheck
        ? 'python scripts/check-vault.py'
        : `${runPrefix}python -m compileall -q .`;
    const lint = hasRuff
      ? `${runPrefix}ruff check .`
      : hasScriptsVaultCheck
        ? 'python scripts/check-vault.py'
        : `${runPrefix}python -m compileall -q .`;
    const pytestCmd = pm === 'uv' && !hasPytestInDeps ? 'uv run --with pytest pytest' : `${runPrefix}pytest`;
    const test = hasScriptsUnittest ? 'python -m unittest discover -s scripts -p "test_*.py" -v' : pytestCmd;
    const testSingle = hasScriptsUnittest ? 'python -m unittest <file>' : `${pytestCmd} <file>`;
    const covSrc = has('src') ? 'src' : '.';
    const testCoverage = pm === 'uv'
      ? `uv run --with pytest --with coverage python -c "import subprocess,sys; r=subprocess.run(['coverage','run','--data-file=/tmp/ai-work/cov-out/.coverage','--source=${covSrc}','-m','pytest']); r.returncode in (0,5) or sys.exit(r.returncode); sys.exit(subprocess.call(['coverage','json','--data-file=/tmp/ai-work/cov-out/.coverage','-o','/tmp/ai-work/cov-out/coverage.json']))"`
      : hasScriptsUnittest
        ? 'python -m unittest discover -s scripts -p "test_*.py"'
        : `${runPrefix}pytest --cov --cov-report=json:coverage.json`;
    const coverageOutput = pm === 'uv' ? '/tmp/ai-work/cov-out/coverage.json' : 'coverage.json';
    const testFileRegex = hasScriptsUnittest
      ? '^scripts/test_[^/]+\\.py$'
      : '(^|/)(tests?/.+\\.py|test_[^/]+\\.py|[^/]+_test\\.py)$';
    const sourceDirs = has('src')
      ? '`src/`'
      : hasScriptsVaultCheck
        ? '`guides/`, `patterns/`, `templates/`, `scripts/`'
        : '`app/` / package directories';
    const testDirs = hasScriptsUnittest ? '`scripts/test_*.py`' : '`tests/` (`test_*.py` / `*_test.py`)';
    const secPaths = ['**/migrations/**', '**/auth/**', '.github/**'];
    if (has('AGENTS.md')) secPaths.push('AGENTS.md');
    return {
      runtime: 'python',
      language: 'Python',
      framework,
      package_manager: hasPythonManifest ? pm : 'none',
      version_key: 'python_version',
      version_value: pyVer,
      install,
      typecheck,
      lint,
      test,
      test_single: testSingle,
      test_coverage: testCoverage,
      coverage_output: coverageOutput,
      test_file_regex: testFileRegex,
      source_dirs: sourceDirs,
      test_dirs: testDirs,
      security_critical_paths: secPaths,
      has_agents_md: has('AGENTS.md'),
      oneLiner,
    };
  }

  if (!forcedRuntime && !has('package.json') && !has('pyproject.toml') && !has('requirements.txt') && !has('setup.py') && !has('go.mod')) {
    if (has('Cargo.toml')) {
      const cargoToml = files['Cargo.toml'] ?? '';
      const isWorkspace = /\[workspace\]/.test(cargoToml);
      const hasCmake = has('CMakeLists.txt');
      const isBinOnlyCrate = !isWorkspace && has('src/main.rs') && !has('src/lib.rs');
      const crateName = cargoToml.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1] ?? repoName;
      const extraNotes = [
        ...(isBinOnlyCrate
          ? [`Binary-only Cargo crate (\`src/main.rs\`, no \`src/lib.rs\`): integration tests under \`tests/*.rs\` cannot \`use\` internal crate modules directly; exercise CLI subcommands, flags, and config parsing via \`std::process::Command::new(env!("CARGO_BIN_EXE_${crateName}"))\` with isolated temporary directories.`]
          : []),
        'Keep all generated Rust tests `rustfmt`-clean and `cargo clippy --all-targets -- -D warnings`-clean.',
      ];
      return {
        runtime: 'node',
        language: hasCmake ? 'C++ / Rust' : 'Rust',
        framework: isWorkspace ? 'Cargo workspace' : 'Cargo crate',
        package_manager: 'cargo',
        version_key: 'node_version',
        version_value: '22',
        install: 'cargo fetch',
        typecheck: 'cargo check --all-targets',
        lint: 'cargo clippy --all-targets -- -D warnings',
        test: 'cargo test',
        test_single: isWorkspace ? 'cargo test --workspace --tests' : 'cargo test --test {stem}',
        test_coverage: 'cargo llvm-cov --lcov --output-path /tmp/ai-work/cov-out/lcov.info',
        coverage_output: '/tmp/ai-work/cov-out/lcov.info',
        test_file_regex: isWorkspace
          ? '(^|/)(tests/(?:[A-Za-z0-9_-]+\\.rs|(?:common|support|helpers|fixtures)/mod\\.rs)|.+_tests?\\.rs)$'
          : '^tests/(?:[A-Za-z0-9_-]+\\.rs|(?:common|support|helpers|fixtures)/mod\\.rs)$',
        source_dirs: isWorkspace ? '`crates/*/src/` or workspace crates' : '`src/`',
        test_dirs: '`tests/*.rs` integration tests and inline `#[cfg(test)]`',
        security_critical_paths: ['**/migrations/**', '**/auth*', '**/selfupdate*', '**/update*', '**/*.pem', '.github/**', ...(has('AGENTS.md') ? ['AGENTS.md'] : [])],
        has_agents_md: has('AGENTS.md'),
        extra_notes: extraNotes,
        oneLiner,
      };
    }
    if (has('CMakeLists.txt')) {
      return {
        runtime: 'node',
        language: 'C++',
        framework: 'CMake',
        package_manager: 'none',
        version_key: 'node_version',
        version_value: '22',
        install: 'none',
        typecheck: 'cmake -B /tmp/ai-work/cmake-build',
        lint: 'none',
        test: 'ctest --test-dir /tmp/ai-work/cmake-build --output-on-failure',
        test_single: 'ctest --test-dir /tmp/ai-work/cmake-build -R <file>',
        test_coverage: 'node -e "require(\'fs\').writeFileSync(\'/tmp/ai-work/cov-out/lcov.info\',\'\')"',
        coverage_output: '/tmp/ai-work/cov-out/lcov.info',
        test_file_regex: '(^|/)(tests?/.+\\.(cpp|cc|cxx|h|hpp)|.+_test\\.(cpp|cc|cxx))$',
        source_dirs: '`src/`, `include/`',
        test_dirs: '`tests/`',
        security_critical_paths: ['**/auth*', '**/*.pem', '.github/**', ...(has('AGENTS.md') ? ['AGENTS.md'] : [])],
        has_agents_md: has('AGENTS.md'),
        oneLiner,
      };
    }
    if (!hasAnyCodeFiles) {
      const hasSkillsDir = has('skills') || nonWorkflowPaths.some((p) => p.startsWith('skills/'));
      return {
        runtime: 'node',
        language: 'Markdown',
        framework: hasSkillsDir ? 'Agent Skills / Documentation' : 'Documentation',
        package_manager: 'none',
        version_key: 'node_version',
        version_value: '22',
        install: 'none',
        typecheck: 'none',
        lint: 'none',
        test: 'node -e "process.exit(0)"',
        test_single: 'node -e "process.exit(0)"',
        test_coverage: 'node -e "require(\'fs\').writeFileSync(\'/tmp/ai-work/cov-out/lcov.info\',\'\')"',
        coverage_output: '/tmp/ai-work/cov-out/lcov.info',
        test_file_regex: '^tests/.+\\.test\\.mjs$',
        source_dirs: hasSkillsDir ? '`skills/`, `README.md`' : 'markdown documents (`README.md`, `docs/`)',
        test_dirs: 'none (documentation-only repository)',
        security_critical_paths: ['.github/**', ...(hasSkillsDir ? ['skills/**/*restriction*.md'] : []), ...(has('AGENTS.md') ? ['AGENTS.md'] : [])],
        has_agents_md: has('AGENTS.md'),
        extra_notes: ['Documentation / skill definition repository without executable runtime tests; focus reviews and audits on prompt safety, accuracy, and structural consistency.'],
        oneLiner,
      };
    }
  }

  // Node.js / TypeScript
  const pkg = parseJsonSafe(files['package.json']) ?? {};
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
  const hasAnyDeps = Object.keys(allDeps).length > 0 || Boolean(pkg.workspaces) || has('pnpm-workspace.yaml');
  const pm = String(pkg.packageManager ?? '').startsWith('pnpm') || has('pnpm-lock.yaml')
    ? 'pnpm'
    : String(pkg.packageManager ?? '').startsWith('yarn') || has('yarn.lock')
      ? 'yarn'
      : 'npm';
  const runScript = (name) => (pm === 'npm' ? `npm run ${name}` : `${pm} run ${name}`);
  const hasTs = Boolean(allDeps.typescript || has('tsconfig.json') || [...pathSet].some((p) => p.endsWith('/tsconfig.json')));
  const explicitNodeFile = files['.nvmrc'] || files['.node-version'] || '';
  const nodeVersion = explicitNodeFile
    ? parseMajorNodeVersion(explicitNodeFile)
    : parseMajorNodeVersion(pkg.engines?.node || '22', { capAtLts: true });

  let framework = hasTs ? 'TypeScript (Node.js)' : 'Node.js (ESM)';
  if (allDeps.next) framework = 'Next.js';
  else if (allDeps.wrangler || [...pathSet].some((p) => p.endsWith('wrangler.toml') || p.endsWith('wrangler.jsonc'))) framework = 'Cloudflare Workers + Node.js';
  else if (allDeps.vite) framework = 'Vite';
  else if (allDeps.fastify) framework = 'Fastify';
  else if (allDeps.hono) framework = 'Hono';
  else if (allDeps.express) framework = 'Express';

  const install = pm === 'pnpm'
    ? 'pnpm install --frozen-lockfile'
    : pm === 'yarn'
      ? 'yarn install --immutable'
      : has('package-lock.json')
        ? 'npm ci'
        : hasAnyDeps
          ? 'npm install --no-package-lock'
          : 'none';

  const typecheck = scripts.typecheck
    ? runScript('typecheck')
    : scripts['check:types']
      ? runScript('check:types')
      : scripts.check
        ? runScript('check')
        : hasTs && has('tsconfig.json')
          ? 'npx tsc --noEmit'
          : 'none';

  const lint = scripts.lint ? runScript('lint') : typecheck;
  const test = scripts.test ? (pm === 'npm' ? 'npm test' : `${pm} test`) : 'node --test';

  const testScriptBody = String(scripts.test ?? '').trim();
  const covScriptName = ['test:coverage', 'coverage', 'test:cov'].find((k) => Boolean(scripts[k]));
  const covScriptBody = covScriptName ? String(scripts[covScriptName]) : '';
  const usesVitePlus = Boolean(allDeps['vite-plus'] || /\bvp\s+(?:run|test|lint)\b/.test(testScriptBody));
  const usesVitest = Boolean(allDeps.vitest || /vitest/.test(testScriptBody) || /vitest/.test(covScriptBody));
  const usesJest = Boolean(allDeps.jest || /jest/.test(testScriptBody));
  const usesNodeTest = /^node\s+.*--test\b/.test(testScriptBody) || (!usesVitePlus && !usesVitest && !usesJest && !scripts.test);

  let testSingle = 'node --test <file>';
  if (usesVitePlus) testSingle = pm === 'pnpm' ? 'pnpm exec vp test <file>' : 'npx vp test <file>';
  else if (usesVitest) testSingle = pm === 'pnpm' ? 'pnpm exec vitest run <file>' : 'npx vitest run <file>';
  else if (usesJest) testSingle = pm === 'pnpm' ? 'pnpm exec jest <file>' : 'npx jest <file>';
  else if (hasTs && (allDeps.tsx || /--import\s+tsx/.test(testScriptBody))) testSingle = 'npx tsx --test <file>';

  let testCoverage;
  let coverageOutput = 'coverage/lcov.info';
  if (covScriptName) {
    testCoverage = runScript(covScriptName);
    if (/coverage-summary\.json|json-summary/.test(covScriptBody)) coverageOutput = 'coverage/coverage-summary.json';
    else if (/lcov/.test(covScriptBody)) coverageOutput = 'coverage/lcov.info';
    else if (usesVitest || usesJest) coverageOutput = 'coverage/coverage-summary.json';
  } else if (usesVitest) {
    testCoverage = `${pm === 'pnpm' ? 'pnpm exec' : 'npx'} vitest run --coverage --coverage.reporter=json-summary`;
    coverageOutput = 'coverage/coverage-summary.json';
  } else if (usesJest) {
    testCoverage = `${pm === 'pnpm' ? 'pnpm exec' : 'npx'} jest --coverage --coverageReporters=json-summary`;
    coverageOutput = 'coverage/coverage-summary.json';
  } else if (usesNodeTest) {
    // Write LCOV into dedicated `/tmp/ai-work/cov-out/lcov.info` (outside `$GITHUB_WORKSPACE` and workflow metadata)
    // while preserving pre-`--test` Node flags (`--import tsx`) and test globs, unless custom reporters are already set.
    const nodeTestMatch = testScriptBody.match(/^node\s+(.*?)--test\b(.*)$/);
    const hasCustomReporter = /--test-reporter\b/.test(testScriptBody);
    if (nodeTestMatch && !hasCustomReporter && SAFE_CMD_VALUE_RE.test(nodeTestMatch[1] + nodeTestMatch[2])) {
      testCoverage = `node ${nodeTestMatch[1]}--test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=/tmp/ai-work/cov-out/lcov.info${nodeTestMatch[2]}`;
    } else if (!testScriptBody) {
      testCoverage = 'node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=/tmp/ai-work/cov-out/lcov.info';
    } else {
      testCoverage = test;
    }
    coverageOutput = '/tmp/ai-work/cov-out/lcov.info';
  } else {
    testCoverage = test;
    coverageOutput = 'coverage/lcov.info';
  }

  const isMonorepo = Boolean(pkg.workspaces || has('pnpm-workspace.yaml') || [...pathSet].some((p) => /^packages\/[^/]+\/package\.json$/.test(p)));
  const hasApps = has('apps') || [...pathSet].some((p) => p.startsWith('apps/'));
  const sourceDirs = isMonorepo
    ? '`packages/*/src/`'
    : hasApps
      ? '`apps/`'
      : has('src')
        ? '`src/`'
        : 'repository root modules';
  const secPaths = ['**/migrations/**', '**/auth*', '.github/**'];
  if ([...pathSet].some((p) => /(?:^|\/)(?:Cargo\.toml|Package\.swift)$|\.pem$|(?:^|\/)(?:self)?update[^/]*\.(?:rs|swift|go|py|[cm]?[jt]s)$/i.test(p))) {
    secPaths.push('**/selfupdate*', '**/update*', '**/*.pem');
  }
  if (has('AGENTS.md')) secPaths.push('AGENTS.md');
  const flatMatch = !/\*\*/.test(testScriptBody)
    ? testScriptBody.match(/(?:^|\s)(tests?)\/\*\.(test|spec)\.([A-Za-z0-9]+)(?:\s|$)/)
    : null;
  const recursiveTestsGlob = /\b(tests?)\/\*\*/.test(testScriptBody);
  const testFileRegex = flatMatch
    ? `^${flatMatch[1]}/[^/]+\\.${flatMatch[2]}\\.${flatMatch[3]}$`
    : recursiveTestsGlob
      ? '^tests?/.+\\.(test|spec)\\.[cm]?[jt]sx?$'
      : '(^|/)(__tests__/.*|tests?/.+|.+\\.(test|spec))\\.[cm]?[jt]sx?$';
  const testDirs = flatMatch
    ? `\`${flatMatch[1]}/*.${flatMatch[2]}.${flatMatch[3]}\` (flat \`${flatMatch[1]}/\` directory)`
    : isMonorepo
      ? '`packages/*/test/` or colocated `*.test.ts`'
      : '`tests/` and/or colocated `*.test.*`';
  return {
    runtime: 'node',
    language: hasTs ? 'TypeScript' : 'JavaScript',
    framework: isMonorepo ? `${framework} (monorepo)` : framework,
    package_manager: pm,
    version_key: 'node_version',
    version_value: nodeVersion,
    install,
    typecheck,
    lint,
    test,
    test_single: testSingle,
    test_coverage: testCoverage,
    coverage_output: coverageOutput,
    test_file_regex: testFileRegex,
    source_dirs: sourceDirs,
    test_dirs: testDirs,
    security_critical_paths: secPaths,
    has_agents_md: has('AGENTS.md'),
    oneLiner: cleanSingleLine(pkg.description, '') || oneLiner,
  };
}

// ---------------------------------------------------------------------------
// Contract & caller-workflow renderers (zero `CLAUDE.md` / `AGENTS.md` naming)
// ---------------------------------------------------------------------------

export function renderEngineeringContract(stack, { repo } = {}) {
  const titleRepo = repo || 'repository';
  const secList = (stack.security_critical_paths ?? ['**/auth/**', '.github/**']).map((g) => `  - "${g}"`).join('\n');
  return `# Engineering Contract — ${titleRepo}

> Stored on the remote-only \`${DEFAULT_CONFIG_BRANCH}\` branch (\`engineering.md\`) and read in CI by \`repo-autopilot\`
> (Layers 1–5). Keeping this file off the default branch ensures interactive local coding agents never treat CI bot
> constraints as local workspace instructions.

---

## 1. Tech Stack & Runtime

\`\`\`autopilot
runtime: ${stack.runtime}
language: ${cleanSingleLine(stack.language, 'TypeScript')}
framework: ${cleanSingleLine(stack.framework, 'Application')}
package_manager: ${stack.package_manager}
${stack.version_key}: ${stack.version_value}
\`\`\`

- Source code lives in: ${stack.source_dirs}
- Tests live in: ${stack.test_dirs}${stack.has_agents_md ? '\n- Repository agent rules: honor architectural/documentation rules in root `AGENTS.md` (never modify `AGENTS.md`).' : ''}

---

## 2. Canonical Commands

\`\`\`autopilot
install: ${stack.install}
typecheck: ${stack.typecheck}
lint: ${stack.lint}
test: ${stack.test}
test_single: ${stack.test_single}
test_coverage: ${stack.test_coverage}
coverage_output: ${stack.coverage_output}
\`\`\`

\`\`\`autopilot
coverage_exclude:
  - "**/*.generated.*"
  - "**/dist/**"
  - "**/vendor/**"
\`\`\`

---

## 3. Test File Conventions & Gate 1 (Test-Files-Only) Regex

\`\`\`autopilot
test_file_regex: ${stack.test_file_regex}
\`\`\`

- Follow existing assertion and fixture conventions in the repository.
- Run every test or typecheck command as a standalone \`node /tmp/repo-autopilot/scripts/run-child-cmd.mjs <cmd>\` call from the repository root.${Array.isArray(stack.extra_notes) && stack.extra_notes.length ? `\n${stack.extra_notes.map((n) => `- ${n}`).join('\n')}` : ''}

---

## 4. Mocking & Determinism Policy

- **Offline deterministic tests ONLY:** no live external network calls, real cloud APIs, or unseeded randomness in tests.
- Stub clocks, timers, and external HTTP boundaries with local fakes/mocks.
- Clean up temporary directories and environment overrides in \`afterEach\` / \`finally\`.

---

## 5. Security-Critical Paths

\`\`\`autopilot
security_critical_paths:
${secList}
\`\`\`

Changes touching \`security_critical_paths\` require human review and are rejected by automated fix/prototype gates.

---

## 6. Per-Layer Bot Constraints

### Layer 2 (\`ai-nightly-tests\`)
- **Test files ONLY** matching \`test_file_regex\`; **never modify production code** and **never weaken assertions**.
- Every target file's line coverage must strictly increase with zero regressions across existing covered files.

### Layer 4 (\`ai-fix\`)
- **Minimal diff** directly addressing the labeled Issue/PR; add or update a regression test proving the fix.
- **Never touch** migrations, auth, billing, secrets, or workflow definitions without human review.

### Layer 5 (\`ai-prototype\`)
- Respect **Strict Non-Goals** in \`product.md\`, keep operational footprint zero-cost unless explicitly requested, and open as a **Draft PR** with behavior-verifying tests.
`;
}

export function renderProductContract(stack, {
  repo,
  stage = 'pre-pmf',
  monetization = 'none',
  bottleneck = 'activation',
  flagMechanism = 'env',
} = {}) {
  const titleRepo = repo || 'repository';
  const useNone = flagMechanism === 'none';
  return `# Product Strategy Contract — ${titleRepo}

> Stored on the remote-only \`${DEFAULT_CONFIG_BRANCH}\` branch (\`product.md\`) and read by \`repo-autopilot\` Layer 5
> (\`ux-friction\`, \`pm-ideation\`, and \`ai-prototype\`).

---

## 1. One-Liner & Value Proposition

- **One-liner:** ${cleanSingleLine(stack.oneLiner, `${titleRepo} delivers fast, reliable developer/user workflows.`)}
- **Value proposition:** High leverage, low operational overhead, clear diagnostics, and fast time-to-first-value.

---

## 2. Target Users & Core Jobs-to-be-Done

| Persona | Context | Core Job-to-be-Done | Current Alternative |
|---|---|---|---|
| Primary user / solo developer | Daily workflow in ${titleRepo} | Complete core tasks quickly with clear feedback and zero manual toil | Ad-hoc scripts or manual checks |

---

## 3. Differentiators

- Simple, reliable architecture with minimal moving parts and clear failure diagnostics.
- Fast local and CI feedback loops without paid external infrastructure dependencies.

---

## 4. Current Stage & Monetization Model

\`\`\`autopilot
stage: ${stage}
monetization: ${monetization}
\`\`\`

- **Revenue / cost constraint:** Keep recurring infrastructure cost at \$0 (solo-developer friendly).

---

## 5. Current #1 Bottleneck & North Star Metric

\`\`\`autopilot
bottleneck: ${bottleneck}
north_star_metric: Weekly active completed workflows with zero unhandled user-facing errors
focus_areas:
  - "First-run onboarding clarity, actionable error messages, and self-service diagnostics"
  - "Surface high-value insights from data/state the project already computes or stores"
\`\`\`

---

## 6. Strict Non-Goals (NEVER Propose or Prototype)

> Layer 5 AI MUST treat every bullet below as a **hard exclusion**. Proposals or prototypes that touch
> any of these are rejected automatically.

- Never introduce paid SaaS dependencies, external telemetry SDKs, or recurring cloud infrastructure costs.
- Never weaken authentication, secret handling, or permission boundaries.
- Never add multi-tenant billing, account management, or heavy background daemons unless explicitly requested.

---

## 7. User Feedback & Competitor Notes

- Prioritize small, self-contained improvements (\`xs\`–\`m\` effort) that eliminate user friction or leverage existing state.

---

## 8. \`ai-prototype\` Acceptance Criteria & Feature Flag Convention

\`\`\`autopilot
feature_flag_default: off
feature_flag_pattern: ${useNone ? 'NONE' : 'FEATURE_AI_<UPPER_SNAKE>'}
feature_flag_mechanism: ${useNone ? 'none' : 'env'}
\`\`\`

${useNone
    ? '- Flagless MVP mode (`feature_flag_mechanism: none`): keep diffs small, additive, backward-compatible, and directly verified by automated tests.'
    : '- Gate new prototype behavior behind `FEATURE_AI_<UPPER_SNAKE>` defaulting to off (`false` when unset), with tests covering both flag-off and flag-on paths.'}
`;
}

/**
 * Clean up legacy heading/placement banners when migrating `.github/autopilot/CLAUDE.md` or `PRODUCT.md`
 * to remote `autopilot-config` (`engineering.md` / `product.md`), while preserving all `autopilot` blocks
 * and project-specific rules intact.
 */
export function sanitizeMigratedContract(markdown, kind = 'engineering') {
  let out = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (kind === 'engineering') {
    out = out.replace(/^#\s+CLAUDE\.md\b/m, '# Engineering Contract');
  } else {
    out = out.replace(/^#\s+PRODUCT\.md\b/m, '# Product Strategy Contract');
  }
  return out.endsWith('\n') ? out : `${out}\n`;
}

const DEFAULT_TIER_SCHEDULES = Object.freeze({
  S: { layer2: '0 18 * * *', layer3: '0 19 * * 0', ux: '0 20 1,15 * *', pm: '0 21 1 * *', crons: ['0 18 * * *', '0 19 * * 0', '0 20 1,15 * *', '0 21 1 * *'] },
  A: { layer2: '0 18 * * 1,3,5', layer3: '0 19 * * 0', ux: '0 20 1 * *', pm: '0 21 1 * *', crons: ['0 18 * * 1,3,5', '0 20 1 * *', '0 21 1 * *'] },
  // Tier B enables Layer 3 monthly (`shouldRunForSchedule('monthly')` gates on days 1..7 of `0 19 * * 0`).
  B: { layer2: '0 18 * * 1', layer3: '0 19 * * 0', ux: '0 20 1 * *', pm: '0 21 1 * *', crons: ['0 19 * * 0'] },
});

/** Deterministic 1-minute cron slot (0..59) derived from `owner/repo` so multi-repo schedules do not burst at `:00`. */
export function computeRepoCronMinute(repo) {
  const clean = String(repo ?? '').trim().toLowerCase();
  if (!clean) return 0;
  const digest = createHash('sha256').update(clean).digest();
  return digest[0] % 60;
}

/**
 * Deterministic 180-slot cron offset (`staggerMinute`: `0..59`, `hourOffset`: `0..2`) derived from `owner/repo`.
 * `hourOffset` is capped at `2` so base hours `18..21` shift at most to `20..23` UTC (never wrapping across UTC midnight).
 */
export function computeRepoCronOffset(repo) {
  const clean = String(repo ?? '').trim().toLowerCase();
  if (!clean) return { staggerMinute: 0, hourOffset: 0 };
  const digest = createHash('sha256').update(clean).digest();
  return {
    staggerMinute: digest[0] % 60,
    hourOffset: digest[1] % 3,
  };
}

export function buildTierSchedules(tier, { staggerMinute = 0, hourOffset = 0 } = {}) {
  const base = DEFAULT_TIER_SCHEDULES[tier];
  if (!base) throw new Error(`Invalid tier "${tier}" (expected S, A or B)`);
  const min = Number(staggerMinute);
  if (!Number.isInteger(min) || min < 0 || min > 59) {
    throw new Error(`staggerMinute must be an integer 0..59 (got ${JSON.stringify(staggerMinute)})`);
  }
  const hrOff = Number(hourOffset);
  if (!Number.isInteger(hrOff) || hrOff < 0 || hrOff > 2) {
    throw new Error(`hourOffset must be an integer 0..2 (got ${JSON.stringify(hourOffset)})`);
  }
  if (min === 0 && hrOff === 0) return base;
  const shiftCron = (cron) => cron.replace(/^0\s+(\d{1,2})\s+/, (_m, h) => `${min} ${Number(h) + hrOff} `);
  return {
    layer2: shiftCron(base.layer2),
    layer3: shiftCron(base.layer3),
    ux: shiftCron(base.ux),
    pm: shiftCron(base.pm),
    crons: base.crons.map(shiftCron),
  };
}

export function renderCallerWorkflows({
  engineRepo,
  engineRef,
  engineTag = '',
  tier = 'A',
  runtime = 'node',
  privateEngine = false,
  activeTriggers = false,
  activeEvents = undefined,
  activeSchedules = undefined,
  allowMutableRef = false,
  staggerMinute = 0,
  hourOffset = 0,
}) {
  const cleanEngineRepo = parseGitHubRepoSlug(engineRepo);
  const cleanRef = assertSafeRefName(engineRef, 'engine-ref');
  if (!allowMutableRef && !SHA40_RE.test(cleanRef)) {
    throw new Error(`Immutable 40-char commit SHA required for engineRef (got "${cleanRef}"); pass --allow-mutable-ref to override`);
  }
  if (!['S', 'A', 'B'].includes(tier)) throw new Error(`Invalid tier "${tier}" (expected S, A or B)`);
  if (!['node', 'python', 'go'].includes(runtime)) throw new Error(`Invalid runtime "${runtime}" (expected node, python or go)`);

  const tagComment = engineTag ? ` # ${String(engineTag).replace(/[\r\n]/g, '').trim()}` : '';
  const usesOf = (wf) => `${cleanEngineRepo}/.github/workflows/${wf}@${cleanRef}${tagComment}`;
  const secretLines = [
    '      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}',
    '      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}',
    '      COST_WEBHOOK_URL: ${{ secrets.COST_WEBHOOK_URL }}',
    '      COST_WEBHOOK_TOKEN: ${{ secrets.COST_WEBHOOK_TOKEN }}',
    ...(privateEngine ? ['      AUTOPILOT_PAT: ${{ secrets.AUTOPILOT_PAT }}'] : []),
  ].join('\n');

  const useActiveEvents = activeEvents !== undefined ? Boolean(activeEvents) : Boolean(activeTriggers);
  const useActiveSchedules = activeSchedules !== undefined ? Boolean(activeSchedules) : Boolean(activeTriggers);

  const prTriggerBlock = useActiveEvents
    ? `  pull_request:\n    types: [opened, synchronize, reopened, labeled, ready_for_review]`
    : `  pull_request:\n    types: [labeled]\n    # After verifying ANTHROPIC_API_KEY and OPENAI_API_KEY secrets, switch to:\n    # types: [opened, synchronize, reopened, labeled, ready_for_review]`;

  const eventsYml = `# Event-driven AI QA caller workflow (Layer 1 PR review / Layer 4 ai-fix / Layer 5 ai-prototype).
# Contracts (engineering.md & product.md) are loaded from the remote \`${DEFAULT_CONFIG_BRANCH}\` branch.

name: AI QA (events)

on:
${prTriggerBlock}
  issues:
    types: [labeled]

permissions: {}

jobs:
  pr-review:
    if: >-
      github.event_name == 'pull_request' &&
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.actor != 'dependabot[bot]' &&
      !github.event.pull_request.draft &&
      (github.event.action != 'labeled' || github.event.label.name == 'deep-audit')
    concurrency:
      group: ai-qa-pr-review-\${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: read
      pull-requests: write
    uses: ${usesOf('layer1-pr-review.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
    secrets:
${secretLines}

  label-fix:
    if: >-
      github.event.label.name == 'ai-fix' &&
      (github.event_name == 'issues' ||
       github.event.pull_request.head.repo.full_name == github.repository) &&
      (github.event_name != 'issues' || contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.issue.author_association))
    concurrency:
      group: ai-qa-label-fix-\${{ github.event.issue.number || github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: write
      issues: write
      pull-requests: write
    uses: ${usesOf('layer4-label-fix.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
    secrets:
${secretLines}

  product-prototype:
    if: >-
      github.event.label.name == 'ai-prototype' &&
      (github.event_name == 'issues' ||
       github.event.pull_request.head.repo.full_name == github.repository) &&
      (github.event_name != 'issues' || contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.issue.author_association))
    concurrency:
      group: ai-qa-product-prototype-\${{ github.event.issue.number || github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: write
      issues: write
      pull-requests: write
    uses: ${usesOf('layer5-prototype.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
    secrets:
${secretLines}
`;

  const sched = buildTierSchedules(tier, { staggerMinute, hourOffset });
  const cronLines = sched.crons.map((c) => `    - cron: '${c}'`).join('\n');
  const scheduleBlock = useActiveSchedules
    ? `  schedule:\n${cronLines}`
    : `  # Uncomment after verifying ANTHROPIC_API_KEY and OPENAI_API_KEY repository secrets:\n  # schedule:\n${sched.crons.map((c) => `  #   - cron: '${c}'`).join('\n')}`;

  const schedulesYml = `# Scheduled & manual AI QA caller workflow (Layer 2 nightly tests / Layer 3 audit / Layer 5 product evolution).
# Contracts (engineering.md & product.md) are loaded from the remote \`${DEFAULT_CONFIG_BRANCH}\` branch.

name: AI QA (schedules)

on:
${scheduleBlock}
  workflow_dispatch:
    inputs:
      layer:
        description: 'Layer to run'
        required: true
        type: choice
        options:
          - nightly-tests
          - weekly-audit
          - ux-friction
          - pm-ideation
      max_targets:
        description: 'Max targets for nightly-tests'
        required: false
        type: number
        default: 2
      focus:
        description: 'Optional focus theme for Layer 5 ux-friction / pm-ideation'
        required: false
        type: string
        default: ''

permissions: {}

jobs:
  nightly-tests:
    if: >-
      github.event.schedule == '${sched.layer2}' ||
      (github.event_name == 'workflow_dispatch' && inputs.layer == 'nightly-tests')
    concurrency:
      group: ai-qa-nightly-tests
      cancel-in-progress: false
    permissions:
      contents: write
      issues: read
      pull-requests: write
    uses: ${usesOf('layer2-nightly-tests.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
      max_targets: \${{ fromJSON(github.event_name == 'workflow_dispatch' && format('{0}', inputs.max_targets) != '' && format('{0}', inputs.max_targets) || '2') }}
    secrets:
${secretLines}

  weekly-audit:
    if: >-
      github.event.schedule == '${sched.layer3}' ||
      (github.event_name == 'workflow_dispatch' && inputs.layer == 'weekly-audit')
    concurrency:
      group: ai-qa-weekly-audit
      cancel-in-progress: false
    permissions:
      contents: write
      issues: write
      pull-requests: write
    uses: ${usesOf('layer3-weekly-audit.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
    secrets:
${secretLines}

  ux-friction:
    if: >-
      github.event.schedule == '${sched.ux}' ||
      (github.event_name == 'workflow_dispatch' && inputs.layer == 'ux-friction')
    concurrency:
      group: ai-qa-ux-friction
      cancel-in-progress: false
    permissions:
      contents: read
      discussions: write
      issues: read
      pull-requests: read
    uses: ${usesOf('layer5-product-evolve.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
      mode: 'ux-friction'
      focus: \${{ inputs.focus || '' }}
    secrets:
${secretLines}

  pm-ideation:
    if: >-
      github.event.schedule == '${sched.pm}' ||
      (github.event_name == 'workflow_dispatch' && inputs.layer == 'pm-ideation')
    concurrency:
      group: ai-qa-pm-ideation
      cancel-in-progress: false
    permissions:
      contents: read
      discussions: write
      issues: read
      pull-requests: read
    uses: ${usesOf('layer5-product-evolve.yml')}
    with:
      repo_tier: '${tier}'
      runtime: '${runtime}'
      mode: 'pm-ideation'
      focus: \${{ inputs.focus || '' }}
    secrets:
${secretLines}
`;

  return { eventsYml, schedulesYml };
}

// ---------------------------------------------------------------------------
// Local / Remote repository inspection & Git Data API publishing
// ---------------------------------------------------------------------------

const MANIFEST_CANDIDATES = Object.freeze([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'package-lock.json',
  '.nvmrc',
  '.node-version',
  '.python-version',
  'tsconfig.json',
  'pyproject.toml',
  'requirements.txt',
  'requirements-dev.txt',
  'uv.lock',
  'poetry.lock',
  'mypy.ini',
  'ruff.toml',
  'go.mod',
  '.golangci.yml',
  '.golangci.yaml',
  'Cargo.toml',
  'CMakeLists.txt',
  'Package.swift',
  'release-signing.pub.pem',
  'README.md',
  'AGENTS.md',
  '.github/workflows/ai-qa-events.yml',
  '.github/workflows/ai-qa-schedules.yml',
  '.github/autopilot/engineering.md',
  '.github/autopilot/CLAUDE.md',
  'CLAUDE.md',
  '.github/autopilot/product.md',
  '.github/autopilot/PRODUCT.md',
  'PRODUCT.md',
]);

export async function inspectLocalRepo(localDir, {
  migrateFromRepo = false,
  execImpl = defaultExec,
  readFileImpl = readFile,
  readdirImpl = readdir,
  statImpl = stat,
  lstatImpl = lstat,
  realpathImpl = realpath,
} = {}) {
  const files = {};
  const paths = [];
  const rootReal = await realpathImpl(localDir);
  const normRoot = String(rootReal).replace(/\\/g, '/').replace(/\/+$/, '');
  const isContainedRegularFile = async (abs) => {
    const lst = await lstatImpl(abs).catch(() => null);
    if (!lst || lst.isSymbolicLink?.() || !lst.isFile()) return false;
    const rp = await realpathImpl(abs).catch(() => null);
    const normRp = typeof rp === 'string' ? rp.replace(/\\/g, '/') : '';
    return Boolean(normRp && (normRp === normRoot || normRp.startsWith(`${normRoot}/`)));
  };

  for (const rel of MANIFEST_CANDIDATES) {
    if (migrateFromRepo && CONTRACT_CANDIDATES.has(rel)) continue; // Read committed blobs below.
    const abs = path.join(rootReal, ...rel.split('/'));
    if (!(await isContainedRegularFile(abs))) continue;
    paths.push(rel);
    if (!rel.endsWith('.lock') && rel !== 'package-lock.json' && rel !== 'pnpm-lock.yaml') {
      const text = await readFileImpl(abs, 'utf8').catch(() => null);
      if (typeof text === 'string') files[rel] = text;
    }
  }

  if (migrateFromRepo) {
    // Read automatic migration contracts ONLY from committed regular Git blobs (never symlinks/untracked files).
    const cands = [...CONTRACT_CANDIDATES];
    const lsOut = await execImpl('git', ['-C', rootReal, 'ls-tree', 'HEAD', '--', ...cands]);
    for (const line of String(lsOut ?? '').split(/\r?\n/)) {
      const m = line.match(/^(\d+)\s+(\w+)\s+([0-9a-f]{40})\t(.+)$/i);
      if (!m) continue;
      const [, mode, type, , rel] = m;
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
        throw new Error(`Refusing non-regular contract entry in HEAD:${rel} (mode ${mode}, type ${type})`);
      }
      const content = await execImpl('git', ['-C', rootReal, 'show', `HEAD:${rel}`]);
      files[rel] = content;
      paths.push(rel);
    }
  }

  for (const top of ['src', 'apps', 'cmd', 'internal', 'packages']) {
    const abs = path.join(rootReal, top);
    const lst = await lstatImpl(abs).catch(() => null);
    if (lst && !lst.isSymbolicLink?.() && lst.isDirectory()) paths.push(top);
  }
  const pkgsDir = path.join(rootReal, 'packages');
  const pkgEntries = await readdirImpl(pkgsDir, { withFileTypes: true }).catch(() => []);
  for (const ent of pkgEntries) {
    if (!ent.isDirectory() || ent.isSymbolicLink?.()) continue;
    for (const sub of ['package.json', 'tsconfig.json', 'wrangler.toml', 'wrangler.jsonc']) {
      const rel = `packages/${ent.name}/${sub}`;
      const abs = path.join(rootReal, 'packages', ent.name, sub);
      if (await isContainedRegularFile(abs)) paths.push(rel);
    }
  }
  return { files, paths };
}

async function ghApiJson(execImpl, endpoint, { method = 'GET', payload = undefined } = {}) {
  const args = ['api', endpoint];
  if (method !== 'GET') args.push('-X', method);
  let input;
  if (payload !== undefined) {
    args.push('--input', '-');
    input = JSON.stringify(payload);
  }
  const out = await execImpl('gh', args, { input });
  return parseJsonSafe(out);
}

async function inspectRemoteRepo(repo, baseTreeSha, { migrateFromRepo = false, execImpl }) {
  const files = {};
  const paths = [];
  const treeRes = await ghApiJson(execImpl, `repos/${repo}/git/trees/${encodeURIComponent(baseTreeSha)}?recursive=1`);
  if (!Array.isArray(treeRes?.tree)) {
    throw new Error(`Failed to inspect base tree ${baseTreeSha} on ${repo}`);
  }
  const blobShas = new Map();
  for (const item of treeRes.tree) {
    if (!item?.path) continue;
    paths.push(item.path);
    if (migrateFromRepo && CONTRACT_CANDIDATES.has(item.path)) {
      if (item.type !== 'blob' || (item.mode && item.mode !== '100644' && item.mode !== '100755')) {
        throw new Error(`Refusing non-regular remote contract ${item.path} (mode ${item.mode}, type ${item.type})`);
      }
    }
    if (item.type === 'blob' && item.sha && (!item.mode || item.mode === '100644' || item.mode === '100755')) {
      blobShas.set(item.path, item.sha);
    }
  }
  const toRead = MANIFEST_CANDIDATES.filter((rel) =>
    blobShas.has(rel) && !rel.endsWith('.lock') && rel !== 'package-lock.json' && rel !== 'pnpm-lock.yaml',
  );
  for (const rel of toRead) {
    const isRequiredMigrationContract = migrateFromRepo && CONTRACT_CANDIDATES.has(rel);
    let blob = null;
    try {
      blob = await ghApiJson(execImpl, `repos/${repo}/git/blobs/${blobShas.get(rel)}`);
    } catch (err) {
      if (isRequiredMigrationContract) {
        throw new Error(`Failed to read contract blob ${rel} during migration: ${err?.message ?? err}`);
      }
    }
    if (blob?.encoding === 'base64' && typeof blob.content === 'string') {
      files[rel] = Buffer.from(blob.content.replace(/\s+/g, ''), 'base64').toString('utf8');
    } else if (isRequiredMigrationContract) {
      throw new Error(`Contract blob ${rel} returned invalid encoding during migration`);
    }
  }
  return { files, paths, treePaths: new Set(blobShas.keys()) };
}

function isNotFoundError(err) {
  const msg = `${err?.message ?? ''}\n${err?.stderr ?? ''}`;
  if (/\b403\b|PERMISSION_DENIED/i.test(msg)) return false;
  return /\b404\b|Not Found/i.test(msg);
}

/**
 * Inspect existing `.github/workflows/ai-qa-events.yml` & `ai-qa-schedules.yml` so version-bump
 * re-runs preserve `eventsActive`, `schedulesActive`, and staggered cron minutes independently.
 */
export function detectExistingRolloutState(files = {}) {
  const events = String(files?.['.github/workflows/ai-qa-events.yml'] ?? '');
  const schedules = String(files?.['.github/workflows/ai-qa-schedules.yml'] ?? '');
  const exists = Boolean(events.trim() || schedules.trim());
  if (!exists) {
    return { exists: false, eventsActive: false, schedulesActive: false, isActive: false, cronFound: false, staggerMinute: 0, hourOffset: 0 };
  }

  const uncommentedEvents = events.replace(/^\s*#.*$/gm, '');
  const uncommentedSchedules = schedules.replace(/^\s*#.*$/gm, '');

  // Extract the `pull_request:` sub-block (up to the next 2-space or 0-space YAML key) to support
  // inline `types: [...]`, block `- opened`, and bare `pull_request:` (which GitHub defaults to opened/synchronize/reopened).
  const prBlockMatch = uncommentedEvents.match(/^[ \t]{2}pull_request:[ \t]*(?:\r?\n([\s\S]*?))?(?=^[ \t]{0,2}[A-Za-z_-]+:|(?![\s\S]))/m);
  let eventsActive = false;
  if (prBlockMatch) {
    const prBody = prBlockMatch[1] ?? '';
    const hasTypesKey = /\btypes\s*:/.test(prBody);
    if (!hasTypesKey) {
      eventsActive = true;
    } else {
      eventsActive =
        /types:\s*\[[^\]]*\b(?:opened|synchronize|reopened|ready_for_review)\b[^\]]*\]/.test(prBody) ||
        /^\s*-\s*(?:opened|synchronize|reopened|ready_for_review)\b/m.test(prBody);
    }
  }

  const hasActiveScheduleHeader = /^\s*['"]?schedule['"]?\s*:[ \t]*\r?$/m.test(uncommentedSchedules) && /^\s*schedule:\s*$/m.test(uncommentedSchedules);
  const countRawCronKeys = (src) => (src.match(/(?:^|[\s\-[{,])['"]?cron['"]?\s*:/gm) ?? []).length;
  const parseCronTuples = (src) =>
    [...src.matchAll(/(?:^|\s)-\s+cron:\s*['"](\d{1,2})\s+(\d{1,2})\s+([^'"]+)['"]/gm)].map((m) => ({
      min: Number(m[1]),
      hr: Number(m[2]),
      tail: m[3].trim().replace(/\s+/g, ' '),
      expr: `${Number(m[1])} ${Number(m[2])} ${m[3].trim().replace(/\s+/g, ' ')}`,
    }));

  const activeCrons = parseCronTuples(uncommentedSchedules);
  const commentedCrons = !hasActiveScheduleHeader ? parseCronTuples(schedules) : [];
  const candidateCrons = hasActiveScheduleHeader ? activeCrons : commentedCrons;
  const expectedRawCronCount = hasActiveScheduleHeader ? countRawCronKeys(uncommentedSchedules) : countRawCronKeys(schedules);

  const JOB_SCHEDULE_SPECS = new Map([
    ['nightly-tests', { baseHour: 18, allowedTails: new Set(['* * *', '* * 1,3,5', '* * 1']) }],
    ['weekly-audit', { baseHour: 19, allowedTails: new Set(['* * 0']) }],
    ['ux-friction', { baseHour: 20, allowedTails: new Set(['1,15 * *', '1 * *']) }],
    ['pm-ideation', { baseHour: 21, allowedTails: new Set(['1 * *']) }],
  ]);

  let cronConsistent =
    candidateCrons.length >= 1 &&
    candidateCrons.length <= 4 &&
    candidateCrons.length === expectedRawCronCount &&
    new Set(candidateCrons.map((c) => c.expr)).size === candidateCrons.length;
  if (/^\s*['"]schedule['"]\s*:/m.test(uncommentedSchedules)) cronConsistent = false;

  // Extract the `jobs:` section and require EXACTLY the 4 managed jobs (`nightly-tests`, `weekly-audit`,
  // `ux-friction`, `pm-ideation`) with zero extra jobs, zero quoted job keys, and zero non-canonical
  // schedule references (`event_name == 'schedule'`, bracket notation `['schedule']`, etc.).
  const jobsSectionMatch = uncommentedSchedules.match(/^jobs:[ \t]*\r?\n([\s\S]*)$/m);
  const jobBlocks = new Map();
  if (!jobsSectionMatch) {
    cronConsistent = false;
  } else {
    const jobsBody = jobsSectionMatch[1];
    const anyTwoSpaceKeys = jobsBody.match(/^[ \t]{2}[^\s#][^:\r\n]*:[ \t]*\r?$/gm) ?? [];
    const headerMatches = [...jobsBody.matchAll(/^[ \t]{2}([A-Za-z0-9_-]+):[ \t]*\r?$/gm)];
    if (anyTwoSpaceKeys.length !== JOB_SCHEDULE_SPECS.size || headerMatches.length !== JOB_SCHEDULE_SPECS.size) {
      cronConsistent = false;
    }
    for (let i = 0; i < headerMatches.length; i++) {
      const name = headerMatches[i][1];
      if (jobBlocks.has(name) || !JOB_SCHEDULE_SPECS.has(name)) cronConsistent = false;
      const start = headerMatches[i].index;
      const end = i + 1 < headerMatches.length ? headerMatches[i + 1].index : jobsBody.length;
      jobBlocks.set(name, jobsBody.slice(start, end));
    }
  }

  const jobClauses = [];
  const canonicalClauseRe = /github\.event\.schedule\s*==\s*['"](\d{1,2})\s+(\d{1,2})\s+([^'"]+)['"]/g;
  for (const [jobName, block] of jobBlocks.entries()) {
    const spec = JOB_SCHEDULE_SPECS.get(jobName);
    if (!spec) {
      cronConsistent = false;
      continue;
    }
    const validMatches = [...block.matchAll(canonicalClauseRe)];
    if (validMatches.length !== 1) {
      cronConsistent = false;
      continue;
    }
    const strippedBlock = block.replace(canonicalClauseRe, '');
    if (/schedule/i.test(strippedBlock)) {
      cronConsistent = false;
      continue;
    }
    const jm = validMatches[0];
    const min = Number(jm[1]);
    const hr = Number(jm[2]);
    const tail = jm[3].trim().replace(/\s+/g, ' ');
    if (!spec.allowedTails.has(tail)) cronConsistent = false;
    jobClauses.push({
      jobName,
      baseHour: spec.baseHour,
      min,
      hr,
      hrOff: hr - spec.baseHour,
      tail,
      expr: `${min} ${hr} ${tail}`,
    });
  }
  if (jobClauses.length !== JOB_SCHEDULE_SPECS.size) cronConsistent = false;

  for (const c of candidateCrons) {
    if (!Number.isInteger(c.min) || c.min < 0 || c.min > 59 || !Number.isInteger(c.hr) || c.hr < 0 || c.hr > 23) {
      cronConsistent = false;
    }
  }
  const uniqueCronMins = new Set(candidateCrons.map((c) => c.min));
  if (uniqueCronMins.size !== 1) cronConsistent = false;

  for (const jc of jobClauses) {
    if (!Number.isInteger(jc.min) || jc.min < 0 || jc.min > 59 || !Number.isInteger(jc.hrOff) || jc.hrOff < 0 || jc.hrOff > 2) {
      cronConsistent = false;
    }
  }
  if (jobClauses.length > 0) {
    const uniqueJobMins = new Set(jobClauses.map((j) => j.min));
    const uniqueJobHrOffs = new Set(jobClauses.map((j) => j.hrOff));
    if (uniqueJobMins.size !== 1 || uniqueJobHrOffs.size !== 1) cronConsistent = false;
    if (uniqueCronMins.size === 1 && [...uniqueCronMins][0] !== [...uniqueJobMins][0]) cronConsistent = false;
    const jobExprSet = new Set(jobClauses.map((j) => j.expr));
    if (candidateCrons.some((c) => !jobExprSet.has(c.expr))) cronConsistent = false;
  }

  const schedulesActive = hasActiveScheduleHeader && cronConsistent;
  const isActive = eventsActive && schedulesActive;
  const cronFound = cronConsistent && candidateCrons.length > 0;
  const staggerMinute = cronFound ? candidateCrons[0].min : 0;
  const hourOffset = cronFound && jobClauses.length > 0 ? jobClauses[0].hrOff : 0;
  return { exists, eventsActive, schedulesActive, isActive, cronFound, cronConsistent, staggerMinute, hourOffset };
}

async function readExistingRemoteContracts(repo, configBranch, { execImpl }) {
  const branch = assertSafeRefName(configBranch, 'config-branch');
  let ref = null;
  try {
    ref = await ghApiJson(execImpl, `repos/${repo}/git/ref/heads/${branch}`);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
  if (!ref?.object?.sha) return { exists: false, engineeringMd: '', productMd: '' };
  const commit = await ghApiJson(execImpl, `repos/${repo}/git/commits/${ref.object.sha}`);
  const tree = await ghApiJson(execImpl, `repos/${repo}/git/trees/${commit?.tree?.sha}`);
  const shas = new Map();
  for (const item of tree?.tree ?? []) {
    if (item?.type === 'blob' && (item.mode === '100644' || item.mode === '100755')) shas.set(item.path, item.sha);
  }
  const readOne = async (cands) => {
    for (const c of cands) {
      if (!shas.has(c)) continue;
      const b = await ghApiJson(execImpl, `repos/${repo}/git/blobs/${shas.get(c)}`);
      if (b?.encoding === 'base64' && typeof b.content === 'string') {
        return Buffer.from(b.content.replace(/\s+/g, ''), 'base64').toString('utf8');
      }
    }
    return '';
  };
  return {
    exists: true,
    engineeringMd: await readOne(['engineering.md', 'autopilot.md', 'CLAUDE.md']),
    productMd: await readOne(['product.md', 'PRODUCT.md']),
  };
}

/**
 * Publish `engineering.md` & `product.md` onto `refs/heads/<configBranch>` without touching any local working tree.
 */
export async function publishConfigBranch({
  repo,
  configBranch = DEFAULT_CONFIG_BRANCH,
  engineeringMd,
  productMd,
  commitMessage = 'chore(autopilot): update remote engineering & product contracts',
  execImpl = defaultExec,
  dryRun = false,
}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  const branch = assertSafeRefName(configBranch, 'config-branch');
  if (RESERVED_PRIMARY_BRANCHES.has(branch)) {
    throw new Error(`Refusing to publish orphan contracts onto primary branch "${branch}"`);
  }
  if (dryRun) {
    return { dryRun: true, branch, changed: true, commitSha: null };
  }

  let parentSha = null;
  let parentTreeSha = null;
  let existingRef = null;
  try {
    existingRef = await ghApiJson(execImpl, `repos/${cleanRepo}/git/ref/heads/${branch}`);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
  if (existingRef?.object?.sha) {
    parentSha = existingRef.object.sha;
    const parentCommit = await ghApiJson(execImpl, `repos/${cleanRepo}/git/commits/${parentSha}`);
    parentTreeSha = parentCommit?.tree?.sha ?? null;
    if (!parentTreeSha) throw new Error(`Could not inspect existing tree on branch "${branch}"`);
    const existingTree = await ghApiJson(execImpl, `repos/${cleanRepo}/git/trees/${parentTreeSha}`);
    if (Array.isArray(existingTree?.tree)) {
      const unexpected = existingTree.tree.map((e) => e?.path).filter((p) => p && !ALLOWED_CONFIG_TREE_PATHS.has(p));
      if (unexpected.length > 0) {
        throw new Error(`Refusing to overwrite branch "${branch}": contains non-contract files (${unexpected.slice(0, 3).join(', ')})`);
      }
    }
  }

  const engBlob = await ghApiJson(execImpl, `repos/${cleanRepo}/git/blobs`, {
    method: 'POST',
    payload: { content: engineeringMd, encoding: 'utf-8' },
  });
  const prodBlob = await ghApiJson(execImpl, `repos/${cleanRepo}/git/blobs`, {
    method: 'POST',
    payload: { content: productMd, encoding: 'utf-8' },
  });
  if (!engBlob?.sha || !prodBlob?.sha) throw new Error(`Failed to create contract blobs on ${cleanRepo}`);

  // Root-only tree (no `base_tree`) so `refs/heads/<configBranch>` contains ONLY `engineering.md` and `product.md`.
  const tree = await ghApiJson(execImpl, `repos/${cleanRepo}/git/trees`, {
    method: 'POST',
    payload: {
      tree: [
        { path: 'engineering.md', mode: '100644', type: 'blob', sha: engBlob.sha },
        { path: 'product.md', mode: '100644', type: 'blob', sha: prodBlob.sha },
      ],
    },
  });
  if (!tree?.sha) throw new Error(`Failed to create contract tree on ${cleanRepo}`);

  if (parentSha && parentTreeSha === tree.sha) {
    return { dryRun: false, branch, changed: false, commitSha: parentSha };
  }

  const commit = await ghApiJson(execImpl, `repos/${cleanRepo}/git/commits`, {
    method: 'POST',
    payload: {
      message: commitMessage,
      tree: tree.sha,
      parents: parentSha ? [parentSha] : [],
    },
  });
  if (!commit?.sha) throw new Error(`Failed to create contract commit on ${cleanRepo}`);

  if (parentSha) {
    await ghApiJson(execImpl, `repos/${cleanRepo}/git/refs/heads/${branch}`, {
      method: 'PATCH',
      payload: { sha: commit.sha, force: false },
    });
  } else {
    await ghApiJson(execImpl, `repos/${cleanRepo}/git/refs`, {
      method: 'POST',
      payload: { ref: `refs/heads/${branch}`, sha: commit.sha },
    });
  }

  return { dryRun: false, branch, changed: true, commitSha: commit.sha };
}

export const CONFIG_RULESET_NAME = 'autopilot-config-admin-only';

/**
 * Protect `refs/heads/<configBranch>` with an Admin-only GitHub Repository Ruleset (`actor_id: 5` = Repository Admin).
 * Blocks non-admin collaborators and workflow `GITHUB_TOKEN` writes while letting the repo owner update contracts cleanly.
 */
export async function ensureConfigBranchRuleset({
  repo,
  configBranch = DEFAULT_CONFIG_BRANCH,
  execImpl = defaultExec,
  dryRun = false,
  logger = console,
}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  const branch = assertSafeRefName(configBranch, 'config-branch');
  if (dryRun) {
    return { dryRun: true, status: 'planned', rulesetId: null, branch };
  }
  let existingList = [];
  try {
    const res = await ghApiJson(execImpl, `repos/${cleanRepo}/rulesets`);
    if (Array.isArray(res)) existingList = res;
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/Upgrade to GitHub Pro|not available|404/i.test(msg)) {
      logger.warn?.(`::warning::onboard-repo: GitHub Rulesets unavailable on ${cleanRepo} (${msg.slice(0, 120)})`);
      return { dryRun: false, status: 'unsupported_plan', rulesetId: null, branch };
    }
    throw err;
  }
  const existing = existingList.find((r) => r?.name === CONFIG_RULESET_NAME);
  const payload = {
    name: CONFIG_RULESET_NAME,
    target: 'branch',
    enforcement: 'active',
    bypass_actors: [
      { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' },
    ],
    conditions: {
      ref_name: {
        include: [`refs/heads/${branch}`],
        exclude: [],
      },
    },
    rules: [
      { type: 'creation' },
      { type: 'update' },
      { type: 'deletion' },
      { type: 'non_fast_forward' },
    ],
  };
  if (existing?.id) {
    let detail = null;
    try {
      detail = await ghApiJson(execImpl, `repos/${cleanRepo}/rulesets/${existing.id}`);
    } catch {
      detail = null;
    }
    const inc = Array.isArray(detail?.conditions?.ref_name?.include) ? detail.conditions.ref_name.include : [];
    const exc = Array.isArray(detail?.conditions?.ref_name?.exclude) ? detail.conditions.ref_name.exclude : [];
    const bypass = Array.isArray(detail?.bypass_actors) ? detail.bypass_actors : [];
    const adminOnlyBypass = bypass.length === 1
      && bypass[0]?.actor_type === 'RepositoryRole'
      && Number(bypass[0]?.actor_id) === 5;
    const ruleTypes = new Set((Array.isArray(detail?.rules) ? detail.rules : []).map((r) => r?.type));
    const matchesTarget = detail?.enforcement === 'active'
      && inc.includes(`refs/heads/${branch}`)
      && exc.length === 0
      && adminOnlyBypass
      && ['creation', 'update', 'deletion', 'non_fast_forward'].every((t) => ruleTypes.has(t));
    if (matchesTarget) {
      return { dryRun: false, status: 'exists', rulesetId: existing.id, branch };
    }
    const updated = await ghApiJson(execImpl, `repos/${cleanRepo}/rulesets/${existing.id}`, { method: 'PUT', payload });
    return { dryRun: false, status: 'updated', rulesetId: updated?.id ?? existing.id, branch };
  }
  try {
    const created = await ghApiJson(execImpl, `repos/${cleanRepo}/rulesets`, { method: 'POST', payload });
    return { dryRun: false, status: 'created', rulesetId: created?.id ?? null, branch };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/Upgrade to GitHub Pro|make this repository public/i.test(msg)) {
      logger.warn?.(`::warning::onboard-repo: GitHub Rulesets require Pro/Public plan on ${cleanRepo}`);
      return { dryRun: false, status: 'unsupported_plan', rulesetId: null, branch };
    }
    throw err;
  }
}

/**
 * Provision labels, Discussions, Actions PR permissions, and check secret names.
 */
export async function provisionRepoSettings({
  repo,
  tier = 'A',
  configBranch = DEFAULT_CONFIG_BRANCH,
  enableDiscussions = true,
  privateEngine = false,
  execImpl = defaultExec,
  dryRun = false,
}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  const branch = assertSafeRefName(configBranch, 'config-branch');
  if (dryRun) {
    return {
      dryRun: true,
      labelsCreated: REQUIRED_LABELS.map((l) => l.name),
      discussionsEnabled: enableDiscussions && tier !== 'B',
      workflowPrApproveEnabled: true,
      configBranchVarSet: branch !== DEFAULT_CONFIG_BRANCH,
      configuredSecrets: [],
      missingSecrets: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', ...(privateEngine ? ['AUTOPILOT_PAT'] : [])],
    };
  }

  for (const label of REQUIRED_LABELS) {
    await execImpl('gh', [
      'label', 'create', label.name,
      '--repo', cleanRepo,
      '--color', label.color,
      '--description', label.description,
      '--force',
    ]);
  }

  if (branch !== DEFAULT_CONFIG_BRANCH) {
    await execImpl('gh', ['variable', 'set', 'AUTOPILOT_CONFIG_BRANCH', '--repo', cleanRepo, '--body', branch]);
  }

  let discussionsOk = false;
  if (enableDiscussions && tier !== 'B') {
    await execImpl('gh', ['repo', 'edit', cleanRepo, '--enable-discussions']).then(() => {
      discussionsOk = true;
    }).catch(() => {
      discussionsOk = false;
    });
  }

  let workflowPrOk = false;
  await ghApiJson(execImpl, `repos/${cleanRepo}/actions/permissions/workflow`, {
    method: 'PUT',
    payload: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true },
  }).then(() => {
    workflowPrOk = true;
  }).catch(() => {
    workflowPrOk = false;
  });

  const { configuredSecrets, missingSecrets } = await listRepoVisibleSecrets(cleanRepo, {
    privateEngine,
    tolerateRepoListFailure: true,
    execImpl,
  });

  return {
    dryRun: false,
    labelsCreated: REQUIRED_LABELS.map((l) => l.name),
    discussionsEnabled: discussionsOk,
    workflowPrApproveEnabled: workflowPrOk,
    configuredSecrets,
    missingSecrets,
  };
}

/**
 * List repository-level and repository-visible organization-level Actions secret names (paginated).
 * Shared across `onboard-repo.mjs` (`setup`) and `rollout-repo.mjs` (`verify` / `activate`).
 * Rethrows HTTP 403 / PERMISSION_DENIED errors immediately per AGENTS.md §3.
 */
export async function listRepoVisibleSecrets(repo, {
  privateEngine = false,
  tolerateRepoListFailure = false,
  execImpl = defaultExec,
} = {}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  let secretListRaw = '';
  try {
    secretListRaw = await execImpl('gh', ['secret', 'list', '--repo', cleanRepo]);
  } catch (err) {
    if (/\b403\b|PERMISSION_DENIED/i.test(String(err?.message ?? ''))) throw err;
    if (!tolerateRepoListFailure) throw err;
  }
  const configuredSet = new Set(
    String(secretListRaw ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/)[0])
      .filter(Boolean),
  );
  const requiredNames = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', ...(privateEngine ? ['AUTOPILOT_PAT'] : [])];
  let missingSecrets = requiredNames.filter((n) => !configuredSet.has(n));
  if (missingSecrets.length > 0) {
    try {
      const orgSecretNames = [];
      let seenOrgCount = 0;
      for (let page = 1; page <= 20; page++) {
        const orgRaw = await execImpl('gh', ['api', `repos/${cleanRepo}/actions/organization-secrets?per_page=100&page=${page}`]);
        const parsed = parseJsonSafe(orgRaw);
        const batch = Array.isArray(parsed?.secrets) ? parsed.secrets : [];
        for (const s of batch) {
          if (typeof s?.name === 'string' && s.name.trim()) orgSecretNames.push(s.name.trim());
        }
        seenOrgCount += batch.length;
        const total = Number(parsed?.total_count);
        if (!batch.length || (Number.isInteger(total) ? seenOrgCount >= total : batch.length < 100)) break;
      }
      // GitHub Actions exposes only the alphabetically first 100 organization secrets when >100 are shared
      // with a repository (repository-level secrets always remain accessible).
      const accessibleOrgSecrets = [...new Set(orgSecretNames)].sort().slice(0, 100);
      for (const name of accessibleOrgSecrets) configuredSet.add(name);
      missingSecrets = requiredNames.filter((n) => !configuredSet.has(n));
    } catch (err) {
      if (/\b403\b|PERMISSION_DENIED/i.test(String(err?.message ?? ''))) throw err;
    }
  }
  return { configuredSecrets: [...configuredSet], missingSecrets };
}

/**
 * Commit `.github/workflows/ai-qa-{events,schedules}.yml` (and optional removals of legacy `.github/autopilot/{CLAUDE,PRODUCT}.md`)
 * onto `refs/heads/<prBranch>` via Git Data API and open or update a Pull Request.
 */
export async function publishWorkflowsPr({
  repo,
  baseBranch = 'main',
  baseCommitSha: preResolvedBaseSha = null,
  baseTreeSha: preResolvedBaseTreeSha = null,
  prBranch = 'autopilot/onboard',
  forcePrBranch = false,
  eventsYml,
  schedulesYml,
  removePaths = [],
  existingBasePaths = null,
  tier = 'A',
  runtime = 'node',
  configBranch = DEFAULT_CONFIG_BRANCH,
  engineRepo,
  engineRef,
  engineTag = '',
  activeTriggers = false,
  execImpl = defaultExec,
  dryRun = false,
}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  assertDistinctOnboardingBranches({ defaultBranch: baseBranch, configBranch, prBranch, syncConfigOnly: false, forcePrBranch });
  const safeBase = assertSafeRefName(baseBranch, 'base-branch');
  const safePrBranch = assertSafeRefName(prBranch, 'pr-branch');

  const deletions = [];
  for (const rel of removePaths) {
    if (!existingBasePaths || existingBasePaths.has(rel)) deletions.push(rel);
  }

  if (dryRun) {
    return {
      dryRun: true,
      branch: safePrBranch,
      baseBranch: safeBase,
      deletedPaths: deletions,
      prUrl: null,
    };
  }

  let baseCommitSha = preResolvedBaseSha;
  let baseTreeSha = preResolvedBaseTreeSha;
  if (!baseCommitSha || !baseTreeSha) {
    const baseRefObj = await ghApiJson(execImpl, `repos/${cleanRepo}/git/ref/heads/${safeBase}`);
    baseCommitSha = baseRefObj?.object?.sha;
    if (!baseCommitSha) throw new Error(`Could not resolve base branch ${safeBase} on ${cleanRepo}`);
    const baseCommit = await ghApiJson(execImpl, `repos/${cleanRepo}/git/commits/${baseCommitSha}`);
    baseTreeSha = baseCommit?.tree?.sha;
    if (!baseTreeSha) throw new Error(`Could not resolve base tree for ${safeBase} on ${cleanRepo}`);
  }

  // If `existingBasePaths` wasn't pre-fetched, probe each candidate path before requesting `sha: null` deletion.
  const verifiedDeletions = [];
  for (const rel of removePaths) {
    if (existingBasePaths) {
      if (existingBasePaths.has(rel)) verifiedDeletions.push(rel);
    } else {
      const exists = await ghApiJson(execImpl, `repos/${cleanRepo}/contents/${rel}?ref=${encodeURIComponent(safeBase)}`).catch(() => null);
      if (exists?.sha) verifiedDeletions.push(rel);
    }
  }

  const evBlob = await ghApiJson(execImpl, `repos/${cleanRepo}/git/blobs`, {
    method: 'POST',
    payload: { content: eventsYml, encoding: 'utf-8' },
  });
  const scBlob = await ghApiJson(execImpl, `repos/${cleanRepo}/git/blobs`, {
    method: 'POST',
    payload: { content: schedulesYml, encoding: 'utf-8' },
  });

  const treeEntries = [
    { path: '.github/workflows/ai-qa-events.yml', mode: '100644', type: 'blob', sha: evBlob.sha },
    { path: '.github/workflows/ai-qa-schedules.yml', mode: '100644', type: 'blob', sha: scBlob.sha },
    ...verifiedDeletions.map((p) => ({ path: p, mode: '100644', type: 'blob', sha: null })),
  ];

  const newTree = await ghApiJson(execImpl, `repos/${cleanRepo}/git/trees`, {
    method: 'POST',
    payload: { base_tree: baseTreeSha, tree: treeEntries },
  });
  if (!newTree?.sha) throw new Error(`Failed to build onboarding workflow tree on ${cleanRepo}`);

  if (newTree.sha === baseTreeSha) {
    return { dryRun: false, branch: safePrBranch, baseBranch: safeBase, deletedPaths: [], prUrl: null, unchanged: true };
  }

  const isMigration = verifiedDeletions.length > 0;
  const commitMsg = isMigration
    ? `ci(autopilot): migrate contracts to remote ${configBranch} & pin ${engineTag || engineRef.slice(0, 7)}`
    : `ci(autopilot): onboard repo-autopilot caller workflows (Tier ${tier})`;

  const commit = await ghApiJson(execImpl, `repos/${cleanRepo}/git/commits`, {
    method: 'POST',
    payload: { message: commitMsg, tree: newTree.sha, parents: [baseCommitSha] },
  });

  const openPrsRaw = await execImpl('gh', [
    'pr', 'list', '--repo', cleanRepo, '--head', safePrBranch, '--base', safeBase, '--state', 'open', '--json', 'number,url',
  ]);
  const openPrs = parseJsonSafe(openPrsRaw) ?? [];
  const hasOpenOnboardingPr = Array.isArray(openPrs) && Boolean(openPrs[0]?.url);

  let existingPrBranch = null;
  try {
    existingPrBranch = await ghApiJson(execImpl, `repos/${cleanRepo}/git/ref/heads/${safePrBranch}`);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
  if (existingPrBranch?.object?.sha) {
    if (!hasOpenOnboardingPr && !forcePrBranch) {
      const prevCommit = await ghApiJson(execImpl, `repos/${cleanRepo}/git/commits/${existingPrBranch.object.sha}`).catch(() => null);
      if (!String(prevCommit?.message ?? '').startsWith('ci(autopilot):')) {
        throw new Error(`Refusing to overwrite existing branch "${safePrBranch}" without an open PR or autopilot commit; pass --force-pr-branch to override`);
      }
    }
    await ghApiJson(execImpl, `repos/${cleanRepo}/git/refs/heads/${safePrBranch}`, {
      method: 'PATCH',
      payload: { sha: commit.sha, force: true },
    });
  } else {
    await ghApiJson(execImpl, `repos/${cleanRepo}/git/refs`, {
      method: 'POST',
      payload: { ref: `refs/heads/${safePrBranch}`, sha: commit.sha },
    });
  }

  const prTitle = isMigration
    ? `ci(autopilot): move contracts to remote ${configBranch} branch & pin ${engineTag || engineRef.slice(0, 7)}`
    : `ci(autopilot): onboard repo-autopilot workflows (Tier ${tier}, ${runtime})`;
  const deletionNote = verifiedDeletions.length
    ? `\n- Removed ${verifiedDeletions.map((d) => `\`${d}\``).join(', ')} from \`${safeBase}\` so local checkouts contain zero \`CLAUDE.md\` / \`PRODUCT.md\` files.`
    : '';
  const prBody = [
    '## Summary',
    `- Published \`engineering.md\` and \`product.md\` to remote-only branch \`refs/heads/${configBranch}\` (keeping \`${safeBase}\` and local working trees free of \`CLAUDE.md\` / \`AGENTS.md\` / \`PRODUCT.md\`).${deletionNote}`,
    `- Configured \`.github/workflows/ai-qa-events.yml\` and \`.github/workflows/ai-qa-schedules.yml\` pinned to \`${engineRepo}@${engineRef}\`${engineTag ? ` (\`${engineTag}\`)` : ''} (\`repo_tier: '${tier}'\`, \`runtime: '${runtime}'\`, rollout: \`${activeTriggers ? 'active' : 'safe-rollout'}\`).`,
    '',
    '## Verification',
    `- Trigger a manual check after merging: \`gh workflow run ai-qa-schedules.yml -R ${cleanRepo} -f layer=ux-friction\``,
  ].join('\n');

  let prUrl = null;
  if (hasOpenOnboardingPr) {
    prUrl = openPrs[0].url;
    await execImpl('gh', ['pr', 'edit', String(openPrs[0].number), '--repo', cleanRepo, '--title', prTitle, '--body', prBody]);
  } else {
    const out = await execImpl('gh', [
      'pr', 'create', '--repo', cleanRepo, '--base', safeBase, '--head', safePrBranch, '--title', prTitle, '--body', prBody,
    ]);
    prUrl = out.trim().split(/\r?\n/).pop() || null;
  }

  return {
    dryRun: false,
    branch: safePrBranch,
    baseBranch: safeBase,
    deletedPaths: verifiedDeletions,
    prUrl,
    commitSha: commit.sha,
  };
}

async function resolveEngineDefaults({ engineRoot = ENGINE_ROOT, engineRepo, engineRef, engineTag, allowMutableRef = false, dryRun = false, execImpl }) {
  let resolvedRepo = engineRepo ? parseGitHubRepoSlug(engineRepo) : '';
  if (!resolvedRepo) {
    const remoteUrl = (await execImpl('git', ['-C', engineRoot, 'remote', 'get-url', 'origin']).catch(() => '')).trim();
    if (!remoteUrl) throw new Error('Could not infer --engine-repo from git remote origin; pass --engine-repo <owner/repo>');
    resolvedRepo = parseGitHubRepoSlug(remoteUrl);
  }
  let resolvedRef = String(engineRef ?? '').trim();
  let resolvedTag = String(engineTag ?? '').trim();
  if (!resolvedRef) {
    resolvedRef = (await execImpl('git', ['-C', engineRoot, 'rev-parse', 'HEAD'])).trim();
    if (!resolvedTag) {
      resolvedTag = (await execImpl('git', ['-C', engineRoot, 'describe', '--tags', '--exact-match', 'HEAD']).catch(() => '')).trim();
    }
  } else if (!SHA40_RE.test(resolvedRef)) {
    const safeCandidate = assertSafeRefName(resolvedRef, 'engine-ref');
    let maybeSha = (await execImpl('git', ['-C', engineRoot, 'rev-parse', `${safeCandidate}^{commit}`]).catch(() => '')).trim();
    if (!SHA40_RE.test(maybeSha) && !dryRun) {
      const remoteCommit = await ghApiJson(execImpl, `repos/${resolvedRepo}/commits/${encodeURIComponent(safeCandidate)}`).catch(() => null);
      if (SHA40_RE.test(remoteCommit?.sha ?? '')) maybeSha = remoteCommit.sha;
    }
    if (SHA40_RE.test(maybeSha)) {
      if (!resolvedTag) resolvedTag = safeCandidate;
      resolvedRef = maybeSha;
    } else if (!allowMutableRef) {
      throw new Error(`Could not resolve --engine-ref "${safeCandidate}" to an immutable 40-char commit SHA`);
    }
  }
  return { engineRepo: resolvedRepo, engineRef: resolvedRef, engineTag: resolvedTag };
}

export async function onboardRepo(options = {}) {
  const {
    repo: rawRepo = '',
    localDir = '',
    tier = 'A',
    runtime = '',
    engineRepo = '',
    engineRef = '',
    engineTag = '',
    allowMutableRef = false,
    configBranch = DEFAULT_CONFIG_BRANCH,
    prBranch = 'autopilot/onboard',
    forcePrBranch = false,
    overwriteConfig = false,
    engineeringFile = '',
    productFile = '',
    migrateFromRepo = false,
    exportDir = '',
    syncConfigOnly = false,
    activeTriggers = null, // null = auto (safe-rollout unless explicitly --active)
    stagger = false,
    protectConfig = false,
    flagless = false,
    enableDiscussions = true,
    configureSettings = true,
    privateEngine = null,
    dryRun = false,
    engineRoot = ENGINE_ROOT,
    execImpl = defaultExec,
    readFileImpl = readFile,
    writeFileImpl = writeFile,
    mkdirImpl = mkdir,
    readdirImpl = readdir,
    statImpl = stat,
    lstatImpl = lstat,
    realpathImpl = realpath,
    logger = console,
  } = options;

  let repo = rawRepo ? parseGitHubRepoSlug(rawRepo) : '';
  if (!repo && localDir) {
    const url = (await execImpl('git', ['-C', localDir, 'remote', 'get-url', 'origin'])).trim();
    repo = parseGitHubRepoSlug(url);
  }
  if (!repo) throw new Error('Missing target repository: pass --repo <owner/name> or --local <dir>');

  const engine = await resolveEngineDefaults({ engineRoot, engineRepo, engineRef, engineTag, allowMutableRef, dryRun, execImpl });

  let isPrivateEngine = Boolean(privateEngine);
  let defaultBranch = 'main';
  let baseCommitSha = null;
  let baseTreeSha = null;
  if (!dryRun) {
    const repoMeta = await ghApiJson(execImpl, `repos/${repo}`);
    if (repoMeta?.default_branch) defaultBranch = repoMeta.default_branch;
    assertDistinctOnboardingBranches({ defaultBranch, configBranch, prBranch, syncConfigOnly, forcePrBranch });
    const baseRefObj = await ghApiJson(execImpl, `repos/${repo}/git/ref/heads/${assertSafeRefName(defaultBranch, 'base-branch')}`);
    baseCommitSha = baseRefObj?.object?.sha ?? null;
    if (!baseCommitSha) throw new Error(`Could not resolve HEAD SHA for ${defaultBranch} on ${repo}`);
    const baseCommit = await ghApiJson(execImpl, `repos/${repo}/git/commits/${baseCommitSha}`);
    baseTreeSha = baseCommit?.tree?.sha ?? null;
    if (!baseTreeSha) throw new Error(`Could not resolve root tree SHA for ${defaultBranch} on ${repo}`);
    if (privateEngine === null) {
      const engMeta = await ghApiJson(execImpl, `repos/${engine.engineRepo}`).catch(() => null);
      isPrivateEngine = engMeta?.private === true;
    }
  } else {
    assertDistinctOnboardingBranches({ defaultBranch, configBranch, prBranch, syncConfigOnly, forcePrBranch });
  }

  let snapshot;
  let remoteInspected = !dryRun;
  if (localDir) {
    snapshot = await inspectLocalRepo(localDir, { migrateFromRepo, execImpl, readFileImpl, readdirImpl, statImpl, lstatImpl, realpathImpl });
    remoteInspected = false;
  } else if (dryRun) {
    // Attempt read-only remote inspection so `--repo X --dry-run` previews real stack details when `gh` is available.
    try {
      const repoMeta = await ghApiJson(execImpl, `repos/${repo}`);
      if (repoMeta?.default_branch) defaultBranch = repoMeta.default_branch;
      const baseRefObj = await ghApiJson(execImpl, `repos/${repo}/git/ref/heads/${assertSafeRefName(defaultBranch, 'base-branch')}`);
      const dryTreeSha = (await ghApiJson(execImpl, `repos/${repo}/git/commits/${baseRefObj?.object?.sha}`))?.tree?.sha;
      if (dryTreeSha) {
        snapshot = await inspectRemoteRepo(repo, dryTreeSha, { migrateFromRepo: false, execImpl });
        remoteInspected = true;
      } else {
        snapshot = { files: {}, paths: [], treePaths: new Set() };
      }
    } catch (err) {
      if (/\b403\b|PERMISSION_DENIED/i.test(String(err?.message ?? ''))) throw err;
      logger.warn?.(`onboard-repo --dry-run: remote inspection unavailable (${String(err?.message ?? err).slice(0, 120)}); using offline defaults.`);
      snapshot = { files: {}, paths: [], treePaths: new Set() };
    }
    assertDistinctOnboardingBranches({ defaultBranch, configBranch, prBranch, syncConfigOnly, forcePrBranch });
  } else {
    snapshot = await inspectRemoteRepo(repo, baseTreeSha, { migrateFromRepo, execImpl });
  }

  const stack = detectRepoStack(snapshot, { repoName: repo, runtimeOverride: runtime });

  const existingRemote = !dryRun
    ? await readExistingRemoteContracts(repo, configBranch, { execImpl })
    : { exists: false, engineeringMd: '', productMd: '' };

  let engineeringMd = '';
  let productMd = '';
  let migratedEngineering = false;
  let migratedProduct = false;
  if (engineeringFile) {
    engineeringMd = await readFileImpl(engineeringFile, 'utf8');
  } else if (migrateFromRepo) {
    const existingEng = snapshot.files['.github/autopilot/engineering.md']
      ?? snapshot.files['.github/autopilot/CLAUDE.md']
      ?? snapshot.files['CLAUDE.md'];
    if (existingEng) {
      engineeringMd = sanitizeMigratedContract(existingEng, 'engineering');
      migratedEngineering = true;
    } else if (existingRemote.engineeringMd) {
      engineeringMd = existingRemote.engineeringMd;
      migratedEngineering = true;
    }
  } else if (!overwriteConfig && existingRemote.engineeringMd) {
    engineeringMd = existingRemote.engineeringMd;
  }
  if (!engineeringMd) engineeringMd = renderEngineeringContract(stack, { repo });

  if (productFile) {
    productMd = await readFileImpl(productFile, 'utf8');
  } else if (migrateFromRepo) {
    const existingProd = snapshot.files['.github/autopilot/product.md']
      ?? snapshot.files['.github/autopilot/PRODUCT.md']
      ?? snapshot.files['PRODUCT.md'];
    if (existingProd) {
      productMd = sanitizeMigratedContract(existingProd, 'product');
      migratedProduct = true;
    } else if (existingRemote.productMd) {
      productMd = existingRemote.productMd;
      migratedProduct = true;
    }
  } else if (!overwriteConfig && existingRemote.productMd) {
    productMd = existingRemote.productMd;
  }
  if (!productMd) {
    productMd = renderProductContract(stack, {
      repo,
      flagMechanism: flagless ? 'none' : 'env',
    });
  }

  let settingsResult = null;
  if (configureSettings && !syncConfigOnly) {
    settingsResult = await provisionRepoSettings({
      repo,
      tier,
      configBranch,
      enableDiscussions,
      privateEngine: isPrivateEngine,
      execImpl,
      dryRun,
    });
  }

  const existingRollout = detectExistingRolloutState(snapshot.files);
  const autoPreserve = activeTriggers === null || activeTriggers === undefined;
  const useActiveEvents = autoPreserve ? existingRollout.eventsActive : Boolean(activeTriggers);
  const useActiveSchedules = autoPreserve ? existingRollout.schedulesActive : Boolean(activeTriggers);
  const useActive = useActiveEvents && useActiveSchedules;
  const computedOffset = stagger ? computeRepoCronOffset(repo) : { staggerMinute: 0, hourOffset: 0 };
  const staggerMinute = stagger
    ? (existingRollout.cronFound ? existingRollout.staggerMinute : computedOffset.staggerMinute)
    : existingRollout.staggerMinute;
  const hourOffset = stagger
    ? (existingRollout.cronFound ? existingRollout.hourOffset : computedOffset.hourOffset)
    : existingRollout.hourOffset;
  const { eventsYml, schedulesYml } = renderCallerWorkflows({
    engineRepo: engine.engineRepo,
    engineRef: engine.engineRef,
    engineTag: engine.engineTag,
    tier,
    runtime: stack.runtime,
    privateEngine: isPrivateEngine,
    activeTriggers: useActive,
    activeEvents: useActiveEvents,
    activeSchedules: useActiveSchedules,
    allowMutableRef,
    staggerMinute,
    hourOffset,
  });

  if (exportDir) {
    const absExport = path.resolve(exportDir);
    await mkdirImpl(path.join(absExport, 'workflows'), { recursive: true });
    await writeFileImpl(path.join(absExport, 'engineering.md'), engineeringMd, 'utf8');
    await writeFileImpl(path.join(absExport, 'product.md'), productMd, 'utf8');
    await writeFileImpl(path.join(absExport, 'workflows', 'ai-qa-events.yml'), eventsYml, 'utf8');
    await writeFileImpl(path.join(absExport, 'workflows', 'ai-qa-schedules.yml'), schedulesYml, 'utf8');
  }

  const configResult = await publishConfigBranch({
    repo,
    configBranch,
    engineeringMd,
    productMd,
    execImpl,
    dryRun,
  });

  let rulesetResult = null;
  if (protectConfig) {
    rulesetResult = await ensureConfigBranchRuleset({
      repo,
      configBranch,
      execImpl,
      dryRun,
      logger,
    });
  }

  const safeRemovePaths = [];
  if (migrateFromRepo) {
    if (migratedEngineering || dryRun) safeRemovePaths.push('.github/autopilot/CLAUDE.md');
    if (migratedProduct || dryRun) safeRemovePaths.push('.github/autopilot/PRODUCT.md');
  }

  let prResult = null;
  if (!syncConfigOnly) {
    prResult = await publishWorkflowsPr({
      repo,
      baseBranch: defaultBranch,
      baseCommitSha,
      baseTreeSha,
      prBranch,
      forcePrBranch,
      eventsYml,
      schedulesYml,
      removePaths: safeRemovePaths,
      existingBasePaths: snapshot.treePaths ?? null,
      tier,
      runtime: stack.runtime,
      configBranch,
      engineRepo: engine.engineRepo,
      engineRef: engine.engineRef,
      engineTag: engine.engineTag,
      activeTriggers: useActive,
      execImpl,
      dryRun,
    });
  }

  const summary = {
    repo,
    tier,
    runtime: stack.runtime,
    engine: `${engine.engineRepo}@${engine.engineRef}${engine.engineTag ? ` (${engine.engineTag})` : ''}`,
    configBranch: configResult.branch,
    configCommitSha: configResult.commitSha,
    configChanged: configResult.changed,
    rulesetStatus: rulesetResult?.status ?? null,
    previousRolloutMode: !existingRollout.exists
      ? 'uninstalled'
      : existingRollout.isActive
        ? 'active'
        : (existingRollout.eventsActive || existingRollout.schedulesActive)
          ? 'partial'
          : 'safe-rollout',
    rolloutMode: useActive ? 'active' : (useActiveEvents || useActiveSchedules) ? 'partial' : 'safe-rollout',
    eventsActive: useActiveEvents,
    schedulesActive: useActiveSchedules,
    staggerMinute,
    hourOffset,
    prUrl: prResult?.prUrl ?? null,
    deletedLegacyPaths: prResult?.deletedPaths ?? [],
    missingSecrets: settingsResult?.missingSecrets ?? [],
    remoteInspected,
    dryRun,
  };
  logger.log?.(`onboard-repo: ${JSON.stringify(summary)}`);
  return {
    summary,
    stack,
    stackPaths: snapshot.paths ?? [],
    engineeringMd,
    productMd,
    eventsYml,
    schedulesYml,
    settingsResult,
    configResult,
    rulesetResult,
    prResult,
  };
}

const HELP_TEXT = `Usage: node scripts/onboard-repo.mjs --repo <owner/name> [options]

Options:
  --repo <owner/name>         Target child GitHub repository (or inferred from --local)
  --local <dir>               Optional local clone path for stack detection / contract migration
  --tier <S|A|B>              Repository tier (default: A)
  --runtime <node|python|go>  Override auto-detected runtime
  --engine-repo <owner/name>  Engine repository slug (default: origin remote of repo-autopilot)
  --engine-ref <sha-or-tag>   Engine commit SHA or tag to pin (default: HEAD of repo-autopilot)
  --engine-tag <tag>          Optional version comment on uses: lines (e.g. v0.2.0)
  --config-branch <name>      Remote-only contract branch name (default: autopilot-config)
  --pr-branch <name>          Branch name for the caller-workflow PR (default: autopilot/onboard)
  --engineering-file <path>   Custom engineering.md file to publish
  --product-file <path>       Custom product.md file to publish
  --migrate-from-repo         Migrate existing .github/autopilot/{CLAUDE,PRODUCT}.md to remote config branch & delete from main
  --export-dir <dir>          Export rendered engineering.md, product.md, and workflows locally
  --sync-config-only          Only publish engineering.md & product.md to remote config branch (skip PR)
  --active                    Enable full PR & cron schedule triggers immediately (default: safe-rollout)
  --safe-rollout              Keep automatic PR/cron triggers gated until secrets are verified (default)
  --stagger                   Deterministically stagger cron minute (0..59) & hour offset (0..2) per repo slug
  --protect-config            Create/verify Admin-only Branch Ruleset on refs/heads/<config-branch>
  --flagless                  Default product.md to feature_flag_mechanism: none
  --no-discussions            Skip enabling GitHub Discussions
  --no-settings               Skip GitHub label / Discussions / workflow-permission provisioning
  --private-engine            Always forward AUTOPILOT_PAT secret for a private engine repo
  --dry-run                   Preview detection & rendered outputs without calling GitHub write APIs
  --help                      Show this help message
`;

export async function main(argv = process.argv.slice(2), logger = console, deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string', default: '' },
      local: { type: 'string', default: '' },
      tier: { type: 'string', default: 'A' },
      runtime: { type: 'string', default: '' },
      'engine-repo': { type: 'string', default: '' },
      'engine-ref': { type: 'string', default: '' },
      'engine-tag': { type: 'string', default: '' },
      'config-branch': { type: 'string', default: DEFAULT_CONFIG_BRANCH },
      'pr-branch': { type: 'string', default: 'autopilot/onboard' },
      'force-pr-branch': { type: 'boolean', default: false },
      'overwrite-config': { type: 'boolean', default: false },
      'allow-mutable-ref': { type: 'boolean', default: false },
      'engineering-file': { type: 'string', default: '' },
      'product-file': { type: 'string', default: '' },
      'migrate-from-repo': { type: 'boolean', default: false },
      'export-dir': { type: 'string', default: '' },
      'sync-config-only': { type: 'boolean', default: false },
      active: { type: 'boolean', default: false },
      'safe-rollout': { type: 'boolean', default: false },
      stagger: { type: 'boolean', default: false },
      'protect-config': { type: 'boolean', default: false },
      flagless: { type: 'boolean', default: false },
      'no-discussions': { type: 'boolean', default: false },
      'no-settings': { type: 'boolean', default: false },
      'private-engine': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.help) {
    logger.log?.(HELP_TEXT);
    return { help: true };
  }
  if (values.active && values['safe-rollout']) {
    throw new Error('Cannot pass both --active and --safe-rollout');
  }
  const explicitActiveTriggers = values.active ? true : values['safe-rollout'] ? false : null;
  return onboardRepo({
    ...deps,
    repo: values.repo,
    localDir: values.local,
    tier: values.tier,
    runtime: values.runtime,
    engineRepo: values['engine-repo'],
    engineRef: values['engine-ref'],
    engineTag: values['engine-tag'],
    configBranch: values['config-branch'],
    prBranch: values['pr-branch'],
    forcePrBranch: values['force-pr-branch'],
    overwriteConfig: values['overwrite-config'],
    allowMutableRef: values['allow-mutable-ref'],
    engineeringFile: values['engineering-file'],
    productFile: values['product-file'],
    migrateFromRepo: values['migrate-from-repo'],
    exportDir: values['export-dir'],
    syncConfigOnly: values['sync-config-only'],
    activeTriggers: explicitActiveTriggers,
    stagger: values.stagger,
    protectConfig: values['protect-config'],
    flagless: values.flagless,
    enableDiscussions: !values['no-discussions'],
    configureSettings: !values['no-settings'],
    privateEngine: values['private-engine'] ? true : null,
    dryRun: values['dry-run'],
    logger,
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (err) {
    console.error(`onboard-repo error: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
