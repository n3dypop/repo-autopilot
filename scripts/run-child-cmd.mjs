#!/usr/bin/env node
// Secret-scrubbing child command wrapper (zero dependencies, Node.js 22).
//
// Claude (Layer 2 / 4 / 5 prototype) runs child-repository test / typecheck commands ONLY through
// this wrapper, so the child's code never sees API keys, GitHub tokens or the Actions OIDC
// endpoint, and cannot inject variables / outputs into later workflow steps via GITHUB_ENV etc.
//
// Usage:
//   node /tmp/repo-autopilot/scripts/run-child-cmd.mjs npm test
//   node /tmp/repo-autopilot/scripts/run-child-cmd.mjs -- npm test -- src/foo.test.js
//
// The remaining argv is joined with spaces and executed via `bash -euo pipefail -c <cmd>` on
// POSIX (`cmd.exe /d /s /c` on Windows); the wrapper exits with the child's exit code.

import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** Environment variables copied through to the child (matched case-insensitively). */
export const SAFE_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'TERM',
  'NODE_OPTIONS', 'PYTHONPATH', 'GOPATH', 'GOROOT', 'GOCACHE', 'CARGO_HOME', 'RUSTUP_HOME',
  'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
]);

/** Secrets / tokens that must never reach the child (removed even if a caller adds them). */
export const SECRET_ENV_KEYS = Object.freeze([
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'AUTOPILOT_PAT', 'COST_REPORT_PAT',
  'COST_WEBHOOK_URL', 'COST_WEBHOOK_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_RUNTIME_TOKEN',
]);

/** GitHub Actions file commands, pointed at the null device so the child cannot use them. */
export const GITHUB_FILE_COMMAND_KEYS = Object.freeze(['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STATE']);

/**
 * Build the sanitized child environment from `env` (an allowlist copy; secrets are also
 * explicitly deleted, case-insensitively, as defense in depth).
 */
export function buildChildEnv(env = process.env, { devNull = os.devNull } = {}) {
  const safe = new Set(SAFE_ENV_KEYS);
  const secrets = new Set(SECRET_ENV_KEYS);
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (safe.has(upper) && !secrets.has(upper)) out[key] = value;
  }
  out.CI = 'true';
  out.NODE_ENV = (typeof env?.NODE_ENV === 'string' && env.NODE_ENV) || 'test';
  for (const key of GITHUB_FILE_COMMAND_KEYS) out[key] = devNull;
  for (const key of Object.keys(out)) if (secrets.has(key.toUpperCase())) delete out[key];
  return out;
}

/** Shell + argv used to run `commandString` on `platform`. */
export function buildShellInvocation(commandString, { platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const comspec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
    return { file: comspec, args: ['/d', '/s', '/c', `"${commandString}"`], windowsVerbatimArguments: true };
  }
  return { file: 'bash', args: ['-euo', 'pipefail', '-c', commandString], windowsVerbatimArguments: false };
}

/**
 * Run `commandString` with a scrubbed environment.
 * @returns {Promise<{ code: number, signal: string|null, env: object }>} `code` is the child's
 *   exit code (1 on spawn failure or when the child was killed by a signal).
 */
export function runChildCommand(commandString, options = {}) {
  const {
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    spawnImpl = spawn,
    stdio = 'inherit',
    devNull = os.devNull,
    logger = console,
  } = options;
  const cmd = String(commandString ?? '').trim();
  if (!cmd) return Promise.reject(new TypeError('runChildCommand: a non-empty command string is required'));
  const childEnv = buildChildEnv(env, { devNull });
  const { file, args, windowsVerbatimArguments } = buildShellInvocation(cmd, { platform, env });
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (!settled) {
        settled = true;
        resolve({ ...result, env: childEnv });
      }
    };
    let child;
    try {
      child = spawnImpl(file, args, { cwd, env: childEnv, stdio, windowsVerbatimArguments });
    } catch (err) {
      logger.error?.(`run-child-cmd: failed to start ${file}: ${err?.message ?? err}`);
      done({ code: 1, signal: null });
      return;
    }
    child.on('error', (err) => {
      logger.error?.(`run-child-cmd: failed to start ${file}: ${err?.message ?? err}`);
      done({ code: 1, signal: null });
    });
    child.on('close', (code, signal) => done({ code: Number.isInteger(code) ? code : 1, signal: signal ?? null }));
  });
}

/** Turn CLI argv into the command string (a leading `--` separator is dropped). */
export function commandFromArgv(argv) {
  const rest = [...(argv ?? [])];
  if (rest[0] === '--') rest.shift();
  return rest.join(' ').trim();
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const cmd = commandFromArgv(argv);
  if (!cmd) {
    (options.logger ?? console).error?.('usage: node run-child-cmd.mjs <command...>');
    return 2;
  }
  const { code } = await runChildCommand(cmd, options);
  return code;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().then(
    (code) => { process.exitCode = code; },
    (err) => { console.error(`run-child-cmd: ${err?.message ?? err}`); process.exitCode = 1; },
  );
}
