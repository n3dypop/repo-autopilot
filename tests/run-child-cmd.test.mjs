import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildChildEnv,
  buildShellInvocation,
  runChildCommand,
  commandFromArgv,
  main,
  SECRET_ENV_KEYS,
  GITHUB_FILE_COMMAND_KEYS,
} from '../scripts/run-child-cmd.mjs';
import { buildClaudeAllowedTools, CHILD_CMD_WRAPPER } from '../scripts/select-coverage-targets.mjs';

const silent = { log() {}, warn() {}, error() {} };

const dirtyEnv = () => ({
  PATH: process.env.PATH ?? process.env.Path ?? '',
  HOME: '/home/runner',
  SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
  NODE_OPTIONS: '--max-old-space-size=4096',
  ANTHROPIC_API_KEY: 'sk-ant-secret',
  OPENAI_API_KEY: 'sk-openai-secret',
  GITHUB_TOKEN: 'ghs_secret',
  GH_TOKEN: 'gho_secret',
  AUTOPILOT_PAT: 'pat_secret',
  COST_WEBHOOK_URL: 'https://hooks.example/secret',
  COST_WEBHOOK_TOKEN: 'hook_secret',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc_secret',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example',
  ACTIONS_RUNTIME_TOKEN: 'runtime_secret',
  GITHUB_ENV: '/home/runner/work/_temp/_runner_file_commands/set_env',
  GITHUB_PATH: '/home/runner/work/_temp/_runner_file_commands/add_path',
  GITHUB_OUTPUT: '/home/runner/work/_temp/_runner_file_commands/set_output',
  GITHUB_STATE: '/home/runner/work/_temp/_runner_file_commands/save_state',
  RANDOM_UNLISTED: 'dropped',
});

/** Fake spawn that records its arguments and exits with `code`. */
function fakeSpawn(code = 0, signal = null) {
  const calls = [];
  const impl = (file, args, opts) => {
    calls.push({ file, args, opts });
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', code, signal));
    return child;
  };
  return { impl, calls };
}

describe('buildChildEnv', () => {
  test('drops every secret, keeps safe keys, neutralizes GitHub file commands', () => {
    const env = buildChildEnv(dirtyEnv(), { devNull: '/dev/null' });
    for (const key of SECRET_ENV_KEYS) assert.equal(key in env, false, `${key} leaked`);
    for (const key of GITHUB_FILE_COMMAND_KEYS) assert.equal(env[key], '/dev/null');
    assert.equal(env.HOME, '/home/runner');
    assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096');
    assert.equal(env.CI, 'true');
    assert.equal(env.NODE_ENV, 'test');
    assert.equal('RANDOM_UNLISTED' in env, false);
    assert.equal(buildChildEnv({ NODE_ENV: 'production' }).NODE_ENV, 'production');
  });

  test('matches keys case-insensitively (Windows `Path`, lowercase secrets)', () => {
    const env = buildChildEnv({ Path: 'C:\\bin', openai_api_key: 'x', Github_Token: 'y' });
    assert.equal(env.Path, 'C:\\bin');
    assert.equal(Object.keys(env).some((k) => /api_key|token/i.test(k)), false);
  });

  test('defaults file commands to os.devNull', () => {
    assert.equal(buildChildEnv({}).GITHUB_ENV, os.devNull);
  });
});

describe('buildShellInvocation / commandFromArgv', () => {
  test('POSIX uses bash -euo pipefail -c; Windows uses cmd.exe', () => {
    assert.deepEqual(buildShellInvocation('npm test', { platform: 'linux' }), { file: 'bash', args: ['-euo', 'pipefail', '-c', 'npm test'], windowsVerbatimArguments: false });
    const win = buildShellInvocation('npm test', { platform: 'win32', env: {} });
    assert.equal(win.file, 'cmd.exe');
    assert.deepEqual(win.args, ['/d', '/s', '/c', '"npm test"']);
  });

  test('joins argv and drops a leading --', () => {
    assert.equal(commandFromArgv(['npm', 'test']), 'npm test');
    assert.equal(commandFromArgv(['--', 'npm', 'test', '--', 'a.test.js']), 'npm test -- a.test.js');
    assert.equal(commandFromArgv([]), '');
  });
});

describe('runChildCommand', () => {
  test('spawns with the scrubbed env and returns the child exit code', async () => {
    const { impl, calls } = fakeSpawn(3);
    const r = await runChildCommand('npm test', { env: dirtyEnv(), platform: 'linux', spawnImpl: impl, devNull: '/dev/null', logger: silent });
    assert.equal(r.code, 3);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'bash');
    assert.deepEqual(calls[0].args, ['-euo', 'pipefail', '-c', 'npm test']);
    const childEnv = calls[0].opts.env;
    for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN']) assert.equal(key in childEnv, false);
    assert.equal(childEnv.GITHUB_ENV, '/dev/null');
  });

  test('signal termination and spawn errors map to exit code 1', async () => {
    const killed = fakeSpawn(null, 'SIGKILL');
    assert.equal((await runChildCommand('x', { env: {}, spawnImpl: killed.impl, logger: silent })).code, 1);
    const throwing = () => { throw new Error('ENOENT'); };
    assert.equal((await runChildCommand('x', { env: {}, spawnImpl: throwing, logger: silent })).code, 1);
    const erroring = () => {
      const child = new EventEmitter();
      setImmediate(() => child.emit('error', new Error('spawn bash ENOENT')));
      return child;
    };
    assert.equal((await runChildCommand('x', { env: {}, spawnImpl: erroring, logger: silent })).code, 1);
    await assert.rejects(runChildCommand('  ', { env: {} }), /non-empty command/);
  });

  test('real child process sees no secrets and GITHUB_ENV = os.devNull', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'run-child-cmd-'));
    try {
      const script = path.join(dir, 'dump-env.mjs');
      const outFile = path.join(dir, 'env.json');
      await writeFile(script, "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], JSON.stringify(process.env));\n");
      const env = { ...dirtyEnv(), TEMP: os.tmpdir(), TMP: os.tmpdir(), TMPDIR: os.tmpdir() };
      if (process.platform === 'win32') env.ComSpec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe';
      const r = await runChildCommand(`"${process.execPath}" "${script}" "${outFile}"`, { env, stdio: 'ignore', logger: silent });
      assert.equal(r.code, 0);
      const seen = JSON.parse(await readFile(outFile, 'utf8'));
      const upperKeys = Object.keys(seen).map((k) => k.toUpperCase());
      for (const key of SECRET_ENV_KEYS) assert.equal(upperKeys.includes(key), false, `${key} leaked to child`);
      assert.equal(seen.GITHUB_ENV, os.devNull);
      assert.equal(seen.GITHUB_OUTPUT, os.devNull);
      assert.equal(seen.CI, 'true');
      const serialized = JSON.stringify(seen);
      for (const secret of ['sk-ant-secret', 'sk-openai-secret', 'ghs_secret']) assert.equal(serialized.includes(secret), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('main returns the child exit code and 2 on empty argv', async () => {
    const { impl, calls } = fakeSpawn(7);
    assert.equal(await main(['--', 'npm', 'test'], { env: {}, platform: 'linux', spawnImpl: impl, logger: silent }), 7);
    assert.equal(calls[0].args.at(-1), 'npm test');
    assert.equal(await main([], { logger: silent }), 2);
  });
});

describe('buildClaudeAllowedTools wrapper integration', () => {
  test('wraps child commands by default and never grants git', () => {
    const tools = buildClaudeAllowedTools({ test: 'npm test', test_single: 'npm test -- {file}', typecheck: 'npx tsc --noEmit' });
    assert.ok(tools.includes(`Bash(${CHILD_CMD_WRAPPER} npm test)`));
    assert.ok(tools.includes(`Bash(${CHILD_CMD_WRAPPER} npm test -- *)`));
    assert.ok(tools.includes(`Bash(${CHILD_CMD_WRAPPER} npx tsc --noEmit)`));
    assert.equal(/Bash\(npm test\)/.test(tools), false);
    assert.equal(CHILD_CMD_WRAPPER, 'node /tmp/repo-autopilot/scripts/run-child-cmd.mjs');
    assert.equal(/git/.test(buildClaudeAllowedTools({ test: 'git push' })), false);
    assert.ok(buildClaudeAllowedTools({ test: 'npm test' }, { useWrapper: false }).includes('Bash(npm test)'));
  });
});
