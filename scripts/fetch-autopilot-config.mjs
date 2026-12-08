#!/usr/bin/env node
// Resolve child-repository engineering & product contracts into /tmp/ai-work without requiring
// CLAUDE.md, AGENTS.md, or PRODUCT.md in the child's default branch or local working tree.
// Zero dependencies, Node.js 22 ESM. All side effects (git, fs, env) are injectable for offline tests.
//
// Lookup priority for each contract (`engineering` and `product`):
//   1. Remote orphan/config branch `refs/heads/<config-branch>` (default: `autopilot-config`):
//        engineering: `engineering.md` -> `autopilot.md` -> `CLAUDE.md`
//        product:     `product.md`     -> `PRODUCT.md`
//   2. Repository fallback:
//      - On PR runs (`--base-ref <ref>` or `--pr-run`): fetched from `refs/heads/<base-ref>` ONLY
//        (never reads the untrusted PR working tree; fails closed if the base fetch fails).
//      - On non-PR runs (`schedule`, `workflow_dispatch`, `issues`): read symlink-safely from `--workspace`.
//        engineering: `.github/autopilot/engineering.md` -> `.github/autopilot/CLAUDE.md` -> `CLAUDE.md`
//        product:     `.github/autopilot/product.md`     -> `.github/autopilot/PRODUCT.md` -> `PRODUCT.md`
import { readFile, writeFile, mkdir, mkdtemp, rm, lstat, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileP = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const defaultExec = async (cmd, args, { cwd } = {}) =>
  (await execFileP(cmd, args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })).stdout;

export const DEFAULT_CONFIG_BRANCH = 'autopilot-config';
export const REMOTE_ENGINEERING_CANDIDATES = Object.freeze(['engineering.md', 'autopilot.md', 'CLAUDE.md']);
export const REMOTE_PRODUCT_CANDIDATES = Object.freeze(['product.md', 'PRODUCT.md']);
export const WORKSPACE_ENGINEERING_CANDIDATES = Object.freeze([
  '.github/autopilot/engineering.md',
  '.github/autopilot/CLAUDE.md',
  'CLAUDE.md',
]);
export const WORKSPACE_PRODUCT_CANDIDATES = Object.freeze([
  '.github/autopilot/product.md',
  '.github/autopilot/PRODUCT.md',
  'PRODUCT.md',
]);

const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_SERVER_RE = /^(?:https:\/\/[A-Za-z0-9.-]+(?::\d+)?|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(?:\/[A-Za-z0-9._/-]*)?$/;
const MISSING_REMOTE_REF_RE = /couldn't find remote ref|no such remote ref|remote ref does not exist|not found.*refs\/heads\//i;

export function assertSafeRefName(ref, label = 'git ref') {
  const s = String(ref ?? '').trim();
  if (
    !s ||
    !SAFE_REF_RE.test(s) ||
    s.startsWith('-') ||
    s.startsWith('/') ||
    s.startsWith('.') ||
    s.endsWith('/') ||
    s.endsWith('.') ||
    s.endsWith('.lock') ||
    s.includes('..') ||
    s.includes('//') ||
    s.includes('/.') ||
    s.includes('.lock/')
  ) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(ref)}`);
  }
  return s;
}

export function assertSafeServerUrl(url) {
  const clean = String(url || 'https://github.com').trim().replace(/\/+$/, '');
  if (!SAFE_SERVER_RE.test(clean)) throw new Error(`Invalid server URL: ${JSON.stringify(url)}`);
  return clean;
}

function redactSecrets(message, secrets = []) {
  let out = String(message ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) out = out.split(s).join('[REDACTED]');
  }
  return out;
}

async function writeOut(filePath, content, writeFileImpl, mkdirImpl) {
  if (!filePath) return;
  await mkdirImpl(path.dirname(path.resolve(filePath)), { recursive: true });
  await writeFileImpl(filePath, content, 'utf8');
}

async function readSafeFromWorkspace(workspace, candidates, { readFileImpl, lstatImpl, realpathImpl }) {
  if (!workspace) return { content: null, source: null };
  const wsReal = await realpathImpl(workspace).catch(() => null);
  if (!wsReal) return { content: null, source: null };
  const normWs = String(wsReal).replace(/\\/g, '/').replace(/\/+$/, '');
  for (const rel of candidates) {
    const abs = path.join(wsReal, rel);
    const st = await lstatImpl(abs).catch(() => null);
    if (!st || st.isSymbolicLink?.() || !st.isFile()) continue;
    const real = await realpathImpl(abs).catch(() => null);
    const normReal = typeof real === 'string' ? real.replace(/\\/g, '/') : '';
    if (!normReal || (normReal !== normWs && !normReal.startsWith(`${normWs}/`))) continue;
    const text = await readFileImpl(abs, 'utf8').catch(() => null);
    if (typeof text === 'string' && !text.includes('\0')) {
      return { content: text, source: `workspace:${rel}` };
    }
  }
  return { content: null, source: null };
}

/**
 * Resolve engineering and product contracts into baseline files without touching `$GITHUB_WORKSPACE`.
 */
export async function fetchAutopilotConfig(options = {}) {
  const {
    repo = null,
    workspace = null,
    baseRef = '',
    prRun = false,
    configBranch = DEFAULT_CONFIG_BRANCH,
    serverUrl = 'https://github.com',
    engineeringOut = null,
    productOut = null,
    metaOut = null,
    dryRun = false,
    env = process.env,
    execImpl = defaultExec,
    readFileImpl = readFile,
    writeFileImpl = writeFile,
    mkdirImpl = mkdir,
    mkdtempImpl = mkdtemp,
    rmImpl = rm,
    lstatImpl = lstat,
    realpathImpl = realpath,
    logger = console,
  } = options;

  const branch = assertSafeRefName(configBranch || DEFAULT_CONFIG_BRANCH, 'config-branch');
  const trimmedBase = String(baseRef ?? '').trim();
  const isPr = Boolean(prRun || trimmedBase);
  if (isPr && !trimmedBase) throw new Error('PR run requires a non-empty --base-ref');
  const safeBase = trimmedBase ? assertSafeRefName(trimmedBase, 'base-ref') : '';

  const token = String(env?.GH_TOKEN || env?.GITHUB_TOKEN || '').trim();
  const authB64 = token ? Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64') : '';
  if (authB64 && env?.GITHUB_ACTIONS === 'true') {
    logger.log?.(`::add-mask::${authB64}`);
  }
  const cleanServer = assertSafeServerUrl(serverUrl);

  let engineering = { content: null, source: null };
  let product = { content: null, source: null };

  const canFetchRemote = !dryRun && Boolean(repo && SAFE_REPO_RE.test(repo));
  if (canFetchRemote) {
    const tmpParent = path.join(os.tmpdir(), 'ai-work');
    await mkdirImpl(tmpParent, { recursive: true });
    const bareDir = await mkdtempImpl(path.join(tmpParent, 'cfg-git-'));
    const gitNetOpts = [
      '-c', 'http.lowSpeedLimit=1000',
      '-c', 'http.lowSpeedTime=30',
      ...(authB64 ? ['-c', `http.${cleanServer}/.extraheader=AUTHORIZATION: basic ${authB64}`] : []),
    ];
    const remoteUrl = `${cleanServer}/${repo}.git`;
    const gitFetchArgs = (refSpec) => [
      '-C', bareDir,
      ...gitNetOpts,
      'fetch', '--no-tags', '--depth', '1', remoteUrl, refSpec,
    ];
    const readFromTree = async (refName, candidates, prefixLabel) => {
      const lsOut = await execImpl('git', ['-C', bareDir, 'ls-tree', refName, '--', ...candidates], {});
      const entries = new Map();
      for (const line of String(lsOut ?? '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const m = line.match(/^(\d+)\s+(\w+)\s+([0-9a-f]{40}(?:[0-9a-f]{24})?)\t(.+)$/i);
        if (!m) throw new Error(`Unexpected git ls-tree entry for ${prefixLabel}`);
        entries.set(m[4], { mode: m[1], type: m[2], sha: m[3] });
      }
      for (const rel of candidates) {
        const entry = entries.get(rel);
        if (!entry) continue;
        // Reject symlinks (`120000`), submodules (`160000`), and directories (`040000`).
        if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
          throw new Error(`Refused non-regular contract entry ${prefixLabel}:${rel} (mode ${entry.mode}, type ${entry.type})`);
        }
        let out;
        try {
          out = await execImpl('git', ['-C', bareDir, 'show', `${refName}:${rel}`], {});
        } catch (err) {
          throw new Error(`Failed reading blob ${prefixLabel}:${rel}: ${redactSecrets(err?.message ?? err, [token, authB64])}`);
        }
        if (typeof out === 'string' && !out.includes('\0') && out.trim().length > 0) {
          return { content: out, source: `${prefixLabel}:${rel}` };
        }
      }
      return { content: null, source: null };
    };

    try {
      await execImpl('git', ['init', '--bare', '-q', bareDir], {});
      // 1. Remote `refs/heads/<configBranch>` (orphan config branch — keeps local child `main` 100% clean).
      //    Probe ref existence via `git ls-remote --exit-code` (exit 0 = present, exit 2 = absent, anything else = fail closed).
      let hasConfigBranch = false;
      try {
        await execImpl('git', ['-C', bareDir, ...gitNetOpts, 'ls-remote', '--exit-code', '--heads', remoteUrl, `refs/heads/${branch}`], {});
        hasConfigBranch = true;
      } catch (err) {
        const rawErr = `${err?.message ?? ''}\n${err?.stderr ?? ''}`;
        if (err?.code === 2 || MISSING_REMOTE_REF_RE.test(rawErr)) {
          hasConfigBranch = false;
        } else {
          throw new Error(`Failed to probe config branch ${branch}: ${redactSecrets(rawErr.trim(), [token, authB64])}`);
        }
      }
      if (hasConfigBranch) {
        try {
          await execImpl('git', gitFetchArgs(`+refs/heads/${branch}:refs/heads/cfg`), {});
        } catch (err) {
          const rawErr = `${err?.message ?? ''}\n${err?.stderr ?? ''}`;
          throw new Error(`Failed to fetch config branch ${branch}: ${redactSecrets(rawErr.trim(), [token, authB64])}`);
        }
        engineering = await readFromTree('refs/heads/cfg', REMOTE_ENGINEERING_CANDIDATES, `remote:${branch}`);
        product = await readFromTree('refs/heads/cfg', REMOTE_PRODUCT_CANDIDATES, `remote:${branch}`);
      }

      // 2. PR base-branch fallback ONLY when `<configBranch>` does not exist (or holds no contracts at all),
      //    preventing split-source policy downgrade across branches.
      const configAuthoritative = hasConfigBranch && (engineering.content !== null || product.content !== null);
      if (isPr && !configAuthoritative) {
        try {
          await execImpl('git', gitFetchArgs(`+refs/heads/${safeBase}:refs/heads/base`), {});
        } catch (err) {
          throw new Error(`Failed to fetch trusted base branch ${safeBase}: ${redactSecrets(err?.message ?? err, [token, authB64])}`);
        }
        engineering = await readFromTree('refs/heads/base', WORKSPACE_ENGINEERING_CANDIDATES, `base:${safeBase}`);
        product = await readFromTree('refs/heads/base', WORKSPACE_PRODUCT_CANDIDATES, `base:${safeBase}`);
      }
    } finally {
      await rmImpl(bareDir, { recursive: true, force: true }).catch(() => {});
    }
  } else if (isPr && !dryRun) {
    throw new Error('PR run requires a valid --repo (owner/name) to read trusted baseline contracts');
  }

  // 3. Non-PR workspace fallback ONLY when remote `<configBranch>` did not supply authoritative contracts.
  if (!isPr && engineering.content === null && product.content === null) {
    engineering = await readSafeFromWorkspace(workspace, WORKSPACE_ENGINEERING_CANDIDATES, { readFileImpl, lstatImpl, realpathImpl });
    product = await readSafeFromWorkspace(workspace, WORKSPACE_PRODUCT_CANDIDATES, { readFileImpl, lstatImpl, realpathImpl });
  }

  const meta = {
    configBranch: branch,
    prRun: isPr,
    baseRef: safeBase || null,
    engineeringSource: engineering.source ?? 'none',
    productSource: product.source ?? 'none',
  };

  await writeOut(engineeringOut, engineering.content ?? '', writeFileImpl, mkdirImpl);
  await writeOut(productOut, product.content ?? '', writeFileImpl, mkdirImpl);
  await writeOut(metaOut, `${JSON.stringify(meta, null, 2)}\n`, writeFileImpl, mkdirImpl);
  logger.log?.(`autopilot-config: engineering=${meta.engineeringSource} product=${meta.productSource}`);

  return {
    engineering: engineering.content ?? '',
    product: product.content ?? '',
    meta,
  };
}

export async function main(argv = process.argv.slice(2), env = process.env, logger = console, deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      workspace: { type: 'string' },
      'base-ref': { type: 'string', default: '' },
      'pr-run': { type: 'boolean', default: false },
      'config-branch': { type: 'string', default: '' },
      'server-url': { type: 'string', default: '' },
      'engineering-out': { type: 'string', default: '/tmp/ai-work/baseline-CLAUDE.md' },
      'product-out': { type: 'string', default: '/tmp/ai-work/baseline-PRODUCT.md' },
      'meta-out': { type: 'string', default: '/tmp/ai-work/autopilot-config-meta.json' },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });
  return fetchAutopilotConfig({
    ...deps,
    repo: values.repo ?? env.GITHUB_REPOSITORY ?? null,
    workspace: values.workspace ?? env.GITHUB_WORKSPACE ?? process.cwd(),
    baseRef: values['base-ref'] || '',
    prRun: values['pr-run'],
    configBranch: values['config-branch'] || env.AUTOPILOT_CONFIG_BRANCH || DEFAULT_CONFIG_BRANCH,
    serverUrl: values['server-url'] || env.GITHUB_SERVER_URL || 'https://github.com',
    engineeringOut: values['engineering-out'] || null,
    productOut: values['product-out'] || null,
    metaOut: values['meta-out'] || null,
    dryRun: values['dry-run'],
    env,
    logger,
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (err) {
    console.error(`::error::fetch-autopilot-config: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
