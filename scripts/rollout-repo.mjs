#!/usr/bin/env node
// End-to-end multi-repository rollout orchestrator for `repo-autopilot`.
// Automates the verified 4-stage rollout playbook across one or more child repositories:
//   1. `setup`:    Safe-rollout onboarding (`autopilot-config` orphan contracts + labels + Discussions +
//                  Actions PR permissions + staggered cron templates) + Admin-only Branch Ruleset protection.
//   2. `merge`:    Wait for child CI checks on the onboarding PR and squash-merge it onto the default branch.
//   3. `verify`:   Verify required secrets (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) exist, dispatch 1 manual
//                  smoke gate run (`nightly-tests` `max_targets=1` or `ux-friction` / `weekly-audit`), and
//                  require `conclusion === "success"` before allowing schedule activation.
//   4. `activate`: Switch caller workflows from `safe-rollout` to `--active` (staggered crons + PR review)
//                  while preserving remote `autopilot-config` contracts untouched, and merge the activation PR.
//
// Zero external dependencies, Node.js 22 ESM. Fully injectable for offline unit tests.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_BRANCH, assertSafeRefName } from './fetch-autopilot-config.mjs';
import {
  parseGitHubRepoSlug,
  ensureConfigBranchRuleset,
  listRepoVisibleSecrets,
  onboardRepo,
} from './onboard-repo.mjs';

export const VALID_PHASES = Object.freeze(['setup', 'merge', 'verify', 'activate', 'protect-only', 'full']);
export const VALID_VERIFY_LAYERS = Object.freeze(['auto', 'nightly-tests', 'ux-friction', 'pm-ideation', 'weekly-audit']);

function spawnOnce(cmd, args, { cwd, input, maxBuffer = 16 * 1024 * 1024 } = {}) {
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

async function defaultExec(cmd, args, opts = {}) {
  const maxAttempts = cmd === 'gh' ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await spawnOnce(cmd, args, opts);
    } catch (err) {
      const msg = String(err?.stderr || err?.message || '');
      const transient = /Something went wrong while executing your query|HTTP 50[234]|Bad Gateway|Service Unavailable/i.test(msg);
      if (!transient || attempt >= maxAttempts) throw err;
      await defaultSleep(1500 * attempt);
    }
  }
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
}

export function parseRepoTargets(repo, repos) {
  const rawList = [
    ...(repo ? [repo] : []),
    ...String(repos ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  ];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const slug = parseGitHubRepoSlug(item);
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  if (out.length === 0) throw new Error('Pass at least one target repository via --repo <owner/name> or --repos <a/b,c/d>');
  return out;
}

export async function checkRequiredSecrets(repo, { privateEngine = false, execImpl = defaultExec } = {}) {
  const { configuredSecrets, missingSecrets } = await listRepoVisibleSecrets(repo, {
    privateEngine,
    tolerateRepoListFailure: false,
    execImpl,
  });
  return { configured: configuredSecrets, missing: missingSecrets };
}

export async function mergeOnboardingPr(repo, {
  prBranch = 'autopilot/onboard',
  waitChecks = true,
  checkPollAttempts = 4,
  execImpl = defaultExec,
  sleepImpl = defaultSleep,
  dryRun = false,
} = {}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  const safeHead = assertSafeRefName(prBranch, 'pr-branch');
  if (dryRun) return { dryRun: true, merged: false, prNumber: null, prUrl: null };

  const listOpenPr = async () => {
    const raw = await execImpl('gh', [
      'pr', 'list', '--repo', cleanRepo, '--head', safeHead, '--state', 'open', '--json', 'number,url,headRefOid,statusCheckRollup',
    ]);
    const prs = parseJsonSafe(raw) ?? [];
    return Array.isArray(prs) && prs[0]?.number ? prs[0] : null;
  };

  let pr = await listOpenPr();
  if (!pr) {
    return { dryRun: false, merged: false, alreadyMergedOrAbsent: true, prNumber: null, prUrl: null };
  }
  const prNumber = String(pr.number);
  const prUrl = pr.url ?? null;
  if (waitChecks) {
    // Poll briefly so freshly-created PRs register status checks before we decide `--watch` vs merge.
    for (let attempt = 0; (!Array.isArray(pr.statusCheckRollup) || pr.statusCheckRollup.length === 0) && attempt < checkPollAttempts; attempt++) {
      await sleepImpl(3_000);
      const refreshed = await listOpenPr();
      if (!refreshed) return { dryRun: false, merged: false, alreadyMergedOrAbsent: true, prNumber: Number(prNumber), prUrl };
      pr = refreshed;
    }
    if (Array.isArray(pr.statusCheckRollup) && pr.statusCheckRollup.length > 0) {
      await execImpl('gh', ['pr', 'checks', prNumber, '--repo', cleanRepo, '--watch']);
    }
  }
  const headOid = typeof pr.headRefOid === 'string' && pr.headRefOid ? pr.headRefOid : null;
  const mergeArgs = ['pr', 'merge', prNumber, '--repo', cleanRepo, '--squash', '--delete-branch'];
  if (headOid) mergeArgs.push('--match-head-commit', headOid);
  await execImpl('gh', mergeArgs);
  return { dryRun: false, merged: true, prNumber: Number(prNumber), prUrl };
}

export function chooseSmokeVerifyLayer({ tier = 'A', verifyLayer = 'auto', hasExistingTests = true } = {}) {
  if (!VALID_VERIFY_LAYERS.includes(verifyLayer)) {
    throw new Error(`Invalid --verify-layer "${verifyLayer}" (expected ${VALID_VERIFY_LAYERS.join('|')})`);
  }
  if (verifyLayer !== 'auto') return verifyLayer;
  if (tier === 'B') return 'weekly-audit';
  return hasExistingTests ? 'nightly-tests' : 'ux-friction';
}

export async function detectRemoteHasTests(repo, { execImpl = defaultExec } = {}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  try {
    const repoMeta = parseJsonSafe(await execImpl('gh', ['api', `repos/${cleanRepo}`]));
    const branch = repoMeta?.default_branch || 'main';
    const safeBranch = assertSafeRefName(branch, 'default-branch');
    const treeRes = parseJsonSafe(await execImpl('gh', ['api', `repos/${cleanRepo}/git/trees/${encodeURIComponent(safeBranch)}?recursive=1`]));
    if (!Array.isArray(treeRes?.tree)) return true;
    const testPathRe = /(?:^|\/)(?:__tests__\/|tests?\/.*\.(?:[cm]?[jt]sx?|py)|.*\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/i;
    return treeRes.tree.some((item) => item?.type === 'blob' && typeof item.path === 'string' && testPathRe.test(item.path));
  } catch (err) {
    if (/\b403\b|PERMISSION_DENIED/i.test(String(err?.message ?? ''))) throw err;
    return true;
  }
}

export async function runManualVerifyGate(repo, {
  tier = 'A',
  verifyLayer = 'auto',
  maxTargets = 1,
  focus = '',
  hasExistingTests = undefined,
  privateEngine = false,
  execImpl = defaultExec,
  sleepImpl = defaultSleep,
  dryRun = false,
} = {}) {
  const cleanRepo = parseGitHubRepoSlug(repo);
  if (dryRun) {
    const chosenDry = chooseSmokeVerifyLayer({ tier, verifyLayer, hasExistingTests: hasExistingTests ?? true });
    return { dryRun: true, ok: true, layer: chosenDry, runId: null, runUrl: null };
  }
  const effectiveHasTests = hasExistingTests !== undefined
    ? hasExistingTests
    : (verifyLayer === 'auto' && tier !== 'B' ? await detectRemoteHasTests(cleanRepo, { execImpl }) : true);
  const chosenLayer = chooseSmokeVerifyLayer({ tier, verifyLayer, hasExistingTests: effectiveHasTests });

  const secrets = await checkRequiredSecrets(cleanRepo, { privateEngine, execImpl });
  if (secrets.missing.length > 0) {
    throw new Error(
      `Cannot run manual verification on ${cleanRepo}: missing required secret(s): ${secrets.missing.join(', ')}. ` +
      `Set them first (e.g. pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo ${cleanRepo} or gh secret set <NAME> -R ${cleanRepo}).`,
    );
  }

  // Snapshot existing run IDs before dispatching (fail-closed if listing fails) + monotonic ID / timestamp floor.
  const beforeStartedAt = Date.now() - 60_000;
  const preListRaw = await execImpl('gh', [
    'run', 'list', '--repo', cleanRepo, '--workflow', 'ai-qa-schedules.yml',
    '--event', 'workflow_dispatch', '--limit', '10', '--json', 'databaseId',
  ]);
  const priorParsed = parseJsonSafe(preListRaw);
  if (!Array.isArray(priorParsed)) {
    throw new Error(`Failed to list prior workflow_dispatch runs on ${cleanRepo} before verification dispatch`);
  }
  const priorIds = new Set(priorParsed.map((r) => String(r?.databaseId ?? '')).filter(Boolean));
  const maxPriorId = priorParsed.reduce((mx, r) => Math.max(mx, Number(r?.databaseId) || 0), 0);

  const dispatchArgs = ['workflow', 'run', 'ai-qa-schedules.yml', '--repo', cleanRepo, '-f', `layer=${chosenLayer}`];
  if (chosenLayer === 'nightly-tests') {
    dispatchArgs.push('-f', `max_targets=${maxTargets}`);
  } else if ((chosenLayer === 'ux-friction' || chosenLayer === 'pm-ideation') && focus) {
    dispatchArgs.push('-f', `focus=${focus}`);
  }
  const dispatchOut = await execImpl('gh', dispatchArgs);
  const directUrlMatch = String(dispatchOut ?? '').match(/https:\/\/github\.com\/[^\s]+\/actions\/runs\/(\d+)/);
  let runId = directUrlMatch ? directUrlMatch[1] : null;
  let runUrl = directUrlMatch ? directUrlMatch[0] : null;

  for (let attempt = 0; !runId && attempt < 8; attempt++) {
    await sleepImpl(2_500);
    const listRaw = await execImpl('gh', [
      'run', 'list', '--repo', cleanRepo, '--workflow', 'ai-qa-schedules.yml',
      '--event', 'workflow_dispatch', '--limit', '10', '--json', 'databaseId,createdAt,url',
    ]);
    const runs = parseJsonSafe(listRaw) ?? [];
    const unseen = runs
      .filter((r) => {
        const idNum = Number(r?.databaseId);
        if (!idNum || priorIds.has(String(r.databaseId))) return false;
        if (maxPriorId > 0) return idNum > maxPriorId;
        return !r.createdAt || Date.parse(r.createdAt) >= beforeStartedAt;
      })
      .sort((a, b) => Number(a.databaseId) - Number(b.databaseId));
    if (unseen[0]) {
      runId = String(unseen[0].databaseId);
      runUrl = unseen[0].url ?? null;
    }
  }
  if (!runId) throw new Error(`Triggered ai-qa-schedules.yml (${chosenLayer}) on ${cleanRepo}, but could not locate the workflow run ID`);

  await execImpl('gh', ['run', 'watch', runId, '--repo', cleanRepo, '--exit-status']);
  const finalRaw = await execImpl('gh', ['run', 'view', runId, '--repo', cleanRepo, '--json', 'conclusion,url']);
  const finalView = parseJsonSafe(finalRaw) ?? {};
  if (finalView.conclusion !== 'success') {
    throw new Error(`Manual verification run ${runId} concluded "${finalView.conclusion || 'unknown'}" on ${cleanRepo}; aborting schedule activation`);
  }
  return {
    dryRun: false,
    ok: true,
    layer: chosenLayer,
    runId,
    runUrl: finalView.url || runUrl,
  };
}

export async function rolloutSingleRepo(options = {}) {
  const {
    repo: rawRepo,
    phase = 'full',
    tier = 'A',
    runtime = '',
    configBranch = DEFAULT_CONFIG_BRANCH,
    prBranch = 'autopilot/onboard',
    flagless = false,
    migrateFromRepo = false,
    overwriteConfig = false,
    stagger = true,
    protectConfig = true,
    verifyLayer = 'auto',
    forceVerify = false,
    maxTargets = 1,
    focus = '',
    waitChecks = true,
    autoMergeActivate = true,
    privateEngine = null,
    dryRun = false,
    execImpl = defaultExec,
    sleepImpl = defaultSleep,
    logger = console,
    onboardImpl = onboardRepo,
  } = options;

  if (!VALID_PHASES.includes(phase)) {
    throw new Error(`Invalid --phase "${phase}" (expected ${VALID_PHASES.join('|')})`);
  }
  const repo = parseGitHubRepoSlug(rawRepo);
  const report = {
    repo,
    phase,
    tier,
    dryRun,
    setup: null,
    ruleset: null,
    mergedSetupPr: null,
    verify: null,
    activate: null,
    mergedActivatePr: null,
  };

  if (phase === 'protect-only') {
    report.ruleset = await ensureConfigBranchRuleset({ repo, configBranch, execImpl, dryRun, logger });
    logger.log?.(`rollout-repo [${repo}]: ${JSON.stringify(report)}`);
    return report;
  }

  let hasExistingTests = undefined;

  // Stage 1: Safe-rollout setup (or in-place upgrade if already active) + Admin-only Ruleset
  if (phase === 'setup' || phase === 'full') {
    const setupRes = await onboardImpl({
      repo,
      tier,
      runtime,
      configBranch,
      prBranch,
      flagless,
      migrateFromRepo,
      overwriteConfig,
      activeTriggers: null,
      stagger,
      protectConfig,
      privateEngine,
      dryRun,
      execImpl,
      logger,
    });
    report.setup = setupRes.summary;
    report.ruleset = setupRes.rulesetResult;
    const testRe = setupRes.stack?.test_file_regex ? new RegExp(setupRes.stack.test_file_regex) : null;
    if (testRe && Array.isArray(setupRes.stackPaths)) {
      hasExistingTests = setupRes.stackPaths.some((p) => testRe.test(p));
    }
    if (phase === 'setup') {
      logger.log?.(`rollout-repo [${repo}]: ${JSON.stringify(report)}`);
      return report;
    }
    if (!dryRun && (setupRes.summary.missingSecrets?.length ?? 0) > 0) {
      throw new Error(
        `Setup & PR completed for ${repo} (${setupRes.summary.prUrl || 'up to date'}), ` +
        `but secret(s) [${setupRes.summary.missingSecrets.join(', ')}] are not set yet. ` +
        `Set them via "pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo ${repo} -Phase full" ` +
        `(or "gh secret set <NAME> -R ${repo}") before merging and running verification.`,
      );
    }
  }

  // Stage 2: Merge the safe-rollout onboarding PR onto the default branch
  if (phase === 'merge' || phase === 'full') {
    report.mergedSetupPr = await mergeOnboardingPr(repo, { prBranch, waitChecks, execImpl, sleepImpl, dryRun });
    if (phase === 'merge') {
      logger.log?.(`rollout-repo [${repo}]: ${JSON.stringify(report)}`);
      return report;
    }
  }

  // Stage 3: Gate schedule activation on 1 green manual `workflow_dispatch` run
  if (phase === 'verify' || phase === 'full') {
    if (phase === 'full' && !forceVerify && report.setup?.eventsActive === true && report.setup?.schedulesActive === true) {
      report.verify = { skippedAlreadyActive: true };
    } else {
      report.verify = await runManualVerifyGate(repo, {
        tier,
        verifyLayer,
        maxTargets,
        focus,
        hasExistingTests,
        privateEngine: Boolean(privateEngine),
        execImpl,
        sleepImpl,
        dryRun,
      });
    }
    if (phase === 'verify') {
      logger.log?.(`rollout-repo [${repo}]: ${JSON.stringify(report)}`);
      return report;
    }
  }

  // Stage 4: Enable `--active` triggers (PR review + staggered cron schedules) while preserving remote contracts
  if (phase === 'activate' || phase === 'full') {
    if (phase === 'full' && report.setup?.eventsActive === true && report.setup?.schedulesActive === true) {
      report.activate = { skippedAlreadyActive: true };
    } else {
      if (!dryRun && phase === 'activate') {
        const secrets = await checkRequiredSecrets(repo, { privateEngine: Boolean(privateEngine), execImpl });
        if (secrets.missing.length > 0) {
          throw new Error(`Cannot activate schedules on ${repo}: missing secret(s) [${secrets.missing.join(', ')}]`);
        }
      }
      const actRes = await onboardImpl({
        repo,
        tier,
        runtime,
        configBranch,
        prBranch: `${prBranch}-activate`,
        forcePrBranch: true,
        flagless,
        overwriteConfig: false,
        configureSettings: false,
        activeTriggers: true,
        stagger,
        protectConfig: false,
        privateEngine,
        dryRun,
        execImpl,
        logger,
      });
      report.activate = actRes.summary;
      if (autoMergeActivate && actRes.summary.prUrl) {
        report.mergedActivatePr = await mergeOnboardingPr(repo, {
          prBranch: `${prBranch}-activate`,
          waitChecks,
          execImpl,
          sleepImpl,
          dryRun,
        });
      }
    }
  }

  logger.log?.(`rollout-repo [${repo}]: ${JSON.stringify(report)}`);
  return report;
}

const HELP_TEXT = `Usage: node scripts/rollout-repo.mjs --repo <owner/name> [options]
   or: node scripts/rollout-repo.mjs --repos <owner/a,owner/b> [options]

Automated 4-stage rollout playbook:
  setup        -> Safe-rollout onboarding + Admin-only Branch Ruleset on refs/heads/autopilot-config
  merge        -> Wait for CI checks and squash-merge the onboarding PR
  verify       -> Run 1 manual workflow_dispatch smoke check and require success
  activate     -> Open (and optionally merge) the --active PR with staggered cron schedules
  protect-only -> Only create/verify the Admin-only Branch Ruleset on refs/heads/autopilot-config
  full         -> Execute setup -> merge -> verify -> activate end-to-end (default)

Options:
  --repo <owner/name>              Single target repository
  --repos <owner/a,owner/b>        Comma-separated list of target repositories
  --phase <phase>                  setup | merge | verify | activate | protect-only | full (default: full)
  --tier <S|A|B>                   Repository tier (default: A)
  --runtime <node|python|go>       Override auto-detected runtime
  --verify-layer <layer>           auto | nightly-tests | ux-friction | pm-ideation | weekly-audit (default: auto)
  --force-verify                   Re-run the manual verify dispatch even if schedules are already active
  --max-targets <1..10>            Max targets for nightly-tests smoke run (default: 1)
  --focus <text>                   Optional focus theme when --verify-layer is ux-friction / pm-ideation
  --config-branch <name>           Remote contract branch (default: autopilot-config)
  --pr-branch <name>               Onboarding PR branch (default: autopilot/onboard)
  --flagless                       Default product.md to feature_flag_mechanism: none
  --migrate-from-repo              Migrate & remove legacy .github/autopilot/{CLAUDE,PRODUCT}.md
  --overwrite-config               Regenerate remote engineering.md & product.md even if already present
  --no-stagger                     Disable deterministic per-repo cron minute staggering
  --no-ruleset                     Skip creating the Admin-only Branch Ruleset on autopilot-config
  --no-wait-checks                 Merge onboarding/activation PR without waiting on status checks
  --no-auto-merge                  Leave the final --active PR open for manual merge
  --private-engine                 Forward AUTOPILOT_PAT for a private repo-autopilot engine
  --dry-run                        Preview all rollout stages without mutating GitHub
  --help                           Show this help message
`;

export async function main(argv = process.argv.slice(2), logger = console, deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string', default: '' },
      repos: { type: 'string', default: '' },
      phase: { type: 'string', default: 'full' },
      tier: { type: 'string', default: 'A' },
      runtime: { type: 'string', default: '' },
      'verify-layer': { type: 'string', default: 'auto' },
      'force-verify': { type: 'boolean', default: false },
      'max-targets': { type: 'string', default: '1' },
      focus: { type: 'string', default: '' },
      'config-branch': { type: 'string', default: DEFAULT_CONFIG_BRANCH },
      'pr-branch': { type: 'string', default: 'autopilot/onboard' },
      flagless: { type: 'boolean', default: false },
      'migrate-from-repo': { type: 'boolean', default: false },
      'overwrite-config': { type: 'boolean', default: false },
      'no-stagger': { type: 'boolean', default: false },
      'no-ruleset': { type: 'boolean', default: false },
      'no-wait-checks': { type: 'boolean', default: false },
      'no-auto-merge': { type: 'boolean', default: false },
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
  const targets = parseRepoTargets(values.repo, values.repos);
  const maxTargets = Number.parseInt(values['max-targets'], 10);
  if (!Number.isInteger(maxTargets) || maxTargets < 1 || maxTargets > 10) {
    throw new Error(`--max-targets must be an integer between 1 and 10 (got ${JSON.stringify(values['max-targets'])})`);
  }
  const results = [];
  for (const target of targets) {
    results.push(await rolloutSingleRepo({
      ...deps,
      repo: target,
      phase: values.phase,
      tier: values.tier,
      runtime: values.runtime,
      configBranch: values['config-branch'],
      prBranch: values['pr-branch'],
      flagless: values.flagless,
      migrateFromRepo: values['migrate-from-repo'],
      overwriteConfig: values['overwrite-config'],
      stagger: !values['no-stagger'],
      protectConfig: !values['no-ruleset'],
      verifyLayer: values['verify-layer'],
      forceVerify: values['force-verify'],
      maxTargets,
      focus: values.focus,
      waitChecks: !values['no-wait-checks'],
      autoMergeActivate: !values['no-auto-merge'],
      privateEngine: values['private-engine'] ? true : null,
      dryRun: values['dry-run'],
      logger,
    }));
  }
  return { results };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    await main();
  } catch (err) {
    console.error(`rollout-repo error: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
