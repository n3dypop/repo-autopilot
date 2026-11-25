import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateRepo,
  validateStrictJsonSchema,
  validateWorkflowYaml,
  validatePackageJson,
  validateTiers,
  stripYamlComment,
  getTriggers,
  isPrTriggered,
  minNodeMajor,
  FORK_GUARD,
} from '../scripts/validate-repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('validateRepo', () => {
  test('actual repository root passes', async () => {
    const { ok, errors } = await validateRepo(ROOT);
    assert.deepEqual(errors, []);
    assert.equal(ok, true);
  });

  test('missing files are reported', async () => {
    const { ok, errors } = await validateRepo(path.join(ROOT, 'does-not-exist'));
    assert.equal(ok, false);
    assert.ok(errors.some((e) => e.startsWith('package.json: file not found')));
  });
});

describe('validatePackageJson / validateTiers', () => {
  test('rejects non-empty dependencies', () => {
    const errs = validatePackageJson({ name: 'repo-autopilot', type: 'module', engines: { node: '>=22.0.0' }, dependencies: { yaml: '^2' } });
    assert.ok(errs.some((e) => e.includes('"dependencies"')));
  });

  test('rejects temperature, bad effort, and missing tier', () => {
    const tiers = {
      S: {
        layers: { layer1: { enabled: true }, layer2: { enabled: true }, layer3: { enabled: true }, layer4: { enabled: true }, layer5: { enabled: true } },
        claude: { model: 'sonnet', max_budget_usd: 1.5, max_turns: 25 },
        openai: { model: 'gpt-6.2-sol', reasoning_effort: 'low', temperature: 0.2 },
      },
    };
    const errs = validateTiers(tiers);
    assert.ok(errs.some((e) => e.includes('missing tier "A"')));
    assert.ok(errs.some((e) => e.includes('reasoning_effort')));
    assert.ok(errs.some((e) => e.includes('temperature')));
  });
});

const validNested = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'meta'],
  properties: {
    summary: { type: 'string' },
    meta: { type: ['object', 'null'], additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'line', 'ref'],
        properties: { file: { type: 'string' }, line: { type: ['integer', 'null'] }, ref: { $ref: '#/$defs/ref' } },
      },
    },
  },
  $defs: { ref: { type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string' } } } },
};

describe('validateStrictJsonSchema', () => {
  test('accepts valid nested schema', () => {
    assert.deepEqual(validateStrictJsonSchema(validNested, 'ok'), []);
  });

  test('rejects missing additionalProperties', () => {
    const s = structuredClone(validNested);
    delete s.additionalProperties;
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /# object schema must set "additionalProperties": false/);
  });

  test('rejects additionalProperties: true', () => {
    const s = structuredClone(validNested);
    s.properties.meta.additionalProperties = true;
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /#\/properties\/meta object schema must set "additionalProperties"/);
  });

  test('rejects property missing from required', () => {
    const s = structuredClone(validNested);
    s.required = ['summary', 'findings'];
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /property "meta" missing from "required"/);
  });

  test('rejects required listing a nonexistent property', () => {
    const s = structuredClone(validNested);
    s.required.push('ghost');
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /nonexistent property "ghost"/);
  });

  test('rejects nested array item object missing required', () => {
    const s = structuredClone(validNested);
    delete s.properties.findings.items.required;
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /#\/properties\/findings\/items object schema must define a "required" array/);
  });

  test('rejects $defs object violation', () => {
    const s = structuredClone(validNested);
    s.$defs.ref.additionalProperties = true;
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /#\/\$defs\/ref object schema/);
  });

  test('rejects anyOf branch violation', () => {
    const s = { anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }] };
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /#\/anyOf\/0 object schema must set/);
  });
});

const SELF_TEST = `name: self-test
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: node --test tests/*.test.mjs
      - run: node scripts/validate-repo.mjs
`;

const LAYER1 = `name: layer1-pr-review
on:
  workflow_call:
    inputs:
      repo_tier:
        type: string
        required: true
  pull_request:
    types: [opened, synchronize]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: layer1-\${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  review:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      # pull_request_target is never used (comment lines are ignored)
      - run: git clone --depth 1 https://github.com/\${{ github.repository_owner }}/repo-autopilot /tmp/repo-autopilot
      - run: mkdir -p /tmp/ai-work && node /tmp/repo-autopilot/scripts/run-layer1.mjs --out /tmp/ai-work
        env:
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
`;

const errorsFor = (content, name) => validateWorkflowYaml(content, name).join('\n');

describe('validateWorkflowYaml', () => {
  test('accepts valid self-test.yml', () => {
    assert.deepEqual(validateWorkflowYaml(SELF_TEST, 'self-test.yml'), []);
  });

  test('accepts valid layer1-pr-review.yml', () => {
    assert.deepEqual(validateWorkflowYaml(LAYER1, 'layer1-pr-review.yml'), []);
  });

  test('rejects pull_request_target', () => {
    const wf = LAYER1.replace('  pull_request:\n', '  pull_request_target:\n');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /pull_request_target/);
  });

  test('rejects PR workflow missing fork guard', () => {
    const wf = LAYER1.replace(/^\s*if: github\.event.*\n/m, '');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /fork guard/);
  });

  test('detects PR trigger regardless of filename', () => {
    const wf = LAYER1.replace(/^\s*if: github\.event.*\n/m, '');
    assert.match(errorsFor(wf, 'custom.yml'), /fork guard/);
  });

  test('rejects missing cancel-in-progress: true', () => {
    const wf = LAYER1.replace('cancel-in-progress: true', 'cancel-in-progress: false');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /cancel-in-progress: true/);
  });

  test('rejects missing permissions:', () => {
    const wf = SELF_TEST.replace('permissions:\n  contents: read\n', '');
    assert.match(errorsFor(wf, 'self-test.yml'), /missing "permissions:"/);
  });

  test('rejects missing timeout-minutes:', () => {
    const wf = SELF_TEST.replace('    timeout-minutes: 10\n', '');
    assert.match(errorsFor(wf, 'self-test.yml'), /missing "timeout-minutes:"/);
  });

  test('rejects cloning repo-autopilot into $GITHUB_WORKSPACE', () => {
    const wf = LAYER1.replace('/tmp/repo-autopilot\n', '$GITHUB_WORKSPACE/repo-autopilot\n');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /cloned only into \/tmp\/repo-autopilot/);
  });

  test('rejects actions/checkout of repo-autopilot into the workspace', () => {
    const wf = SELF_TEST.replace('      - uses: actions/checkout@v4\n', '      - uses: actions/checkout@v4\n        with:\n          repository: owner/repo-autopilot\n');
    assert.match(errorsFor(wf, 'self-test.yml'), /actions\/checkout of repo-autopilot/);
  });

  test('rejects leaked secret token', () => {
    const wf = LAYER1.replace('${{ secrets.OPENAI_API_KEY }}', 'sk-proj-AbCdEf1234567890');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /leaked secret/);
  });

  test('rejects temperature / top_p parameters', () => {
    const wf = SELF_TEST + "      - run: echo '{\"temperature\": 0.2}'\n";
    assert.match(errorsFor(wf, 'self-test.yml'), /temperature/);
  });
});

// --- REQ-001 Rev 2 regressions (Codex audit findings) ---------------------

const GUARD_IF = `if: ${FORK_GUARD}`;
const wfWith = (onBlock, jobsBlock, extra = '') => `name: t
${onBlock}
permissions:
  contents: read
${extra}jobs:
${jobsBlock}`;
const guardedJob = (id, cond = GUARD_IF) => `  ${id}:
    ${cond}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo ok
`;
const CANCEL = 'concurrency:\n  group: g\n  cancel-in-progress: true\n';

describe('YAML comment stripping & trigger parsing (finding 1)', () => {
  test('stripYamlComment is quote- and boundary-aware', () => {
    assert.equal(stripYamlComment('on: push # pull_request'), 'on: push');
    assert.equal(stripYamlComment('url: https://x.test/a#frag'), 'url: https://x.test/a#frag');
    assert.equal(stripYamlComment('run: echo "a # b" # c'), 'run: echo "a # b"');
    assert.equal(stripYamlComment("run: echo 'it''s # x' # y"), "run: echo 'it''s # x'");
    assert.equal(stripYamlComment('# full line'), '');
  });

  test('getTriggers handles scalar, flow, block sequence, and mapping forms', () => {
    assert.deepEqual(getTriggers('on: pull_request\n'), ['pull_request']);
    assert.deepEqual(getTriggers('on: [push, "pull_request"]\n'), ['push', 'pull_request']);
    assert.deepEqual(getTriggers('on:\n  - push\n  - pull_request\n'), ['push', 'pull_request']);
    assert.deepEqual(getTriggers('on:\n- pull_request\n'), ['pull_request']);
    assert.deepEqual(getTriggers('on:\n  push:\n    branches: [main]\n  pull_request: { types: [opened] } # c\n'), ['push', 'pull_request']);
    assert.deepEqual(getTriggers('"on": { pull_request: {}, issues: {} }\n'), ['pull_request', 'issues']);
  });

  test('on: push # pull_request does NOT trigger PR checks', () => {
    const wf = wfWith('on: push # pull_request', guardedJob('a', 'if: always()'));
    assert.equal(isPrTriggered(wf), false);
    assert.deepEqual(validateWorkflowYaml(wf, 'x.yml'), []);
  });

  test('pull_request with inline mapping + comment DOES trigger PR checks', () => {
    const wf = wfWith('on:\n  pull_request: { types: [opened] } # comment', guardedJob('a', 'if: always()'));
    assert.equal(isPrTriggered(wf), true);
    const errs = errorsFor(wf, 'x.yml');
    assert.match(errs, /fork guard/);
    assert.match(errs, /cancel-in-progress: true/);
  });

  test('inline-sequence and block-sequence PR triggers are detected', () => {
    for (const on of ['on: [push, pull_request]', 'on:\n  - push\n  - pull_request']) {
      assert.match(errorsFor(wfWith(on, guardedJob('a', 'if: always()')), 'x.yml'), /fork guard/);
    }
  });
});

describe('per-job fork guard (finding 2)', () => {
  test('(a) two-job PR workflow with only one guarded job fails', () => {
    const wf = wfWith('on: pull_request', guardedJob('good') + guardedJob('bad', 'name: unguarded'), CANCEL);
    const errs = validateWorkflowYaml(wf, 'x.yml');
    assert.equal(errs.length, 1);
    assert.match(errs[0], /job "bad" missing fork guard/);
  });

  test('(b) fork guard inside a run: step instead of job-level if: fails', () => {
    const job = `  a:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - if: ${FORK_GUARD}
        run: echo "${FORK_GUARD}"
`;
    assert.match(errorsFor(wfWith('on: pull_request', job, CANCEL), 'x.yml'), /job "a" missing fork guard/);
  });

  test('(c) mixed pull_request + issues workflow with issues-only job passes', () => {
    const jobs = guardedJob('pr') + guardedJob('triage', "if: github.event_name == 'issues'");
    assert.deepEqual(validateWorkflowYaml(wfWith('on: [pull_request, issues]', jobs, CANCEL), 'ai-qa-events.yml'), []);
  });

  test('issues-or-PR job condition is still PR-reachable', () => {
    const jobs = guardedJob('pr') + guardedJob('both', "if: github.event_name == 'issues' || github.event_name == 'pull_request'");
    assert.match(errorsFor(wfWith('on: [pull_request, issues]', jobs, CANCEL), 'x.yml'), /job "both" missing fork guard/);
  });

  test('multiline folded job-level if: with fork guard passes', () => {
    const job = guardedJob('a', `if: >-\n      github.event_name == 'pull_request' &&\n      ${FORK_GUARD}`);
    assert.deepEqual(validateWorkflowYaml(wfWith('on: pull_request', job, CANCEL), 'x.yml'), []);
  });
});

describe('permissions / timeout-minutes / concurrency (finding 3)', () => {
  test('rejects permissions: write-all (top-level and job-level)', () => {
    assert.match(errorsFor(SELF_TEST.replace('permissions:\n  contents: read\n', 'permissions: write-all\n'), 'self-test.yml'), /write-all/);
    const wf = SELF_TEST.replace('    timeout-minutes: 10\n', '    timeout-minutes: 10\n    permissions: write-all\n');
    assert.match(errorsFor(wf, 'self-test.yml'), /write-all/);
  });

  test('accepts per-job permissions without top-level permissions', () => {
    const wf = SELF_TEST.replace('permissions:\n  contents: read\n', '').replace('    timeout-minutes: 10\n', '    timeout-minutes: 10\n    permissions:\n      contents: read\n');
    assert.deepEqual(validateWorkflowYaml(wf, 'self-test.yml'), []);
  });

  test('rejects a job without permissions when there is no top-level block', () => {
    const jobs = `  a:\n    permissions: {}\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: echo\n  b:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: echo\n`;
    const wf = `name: t\non: push\njobs:\n${jobs}`;
    assert.match(errorsFor(wf, 'x.yml'), /missing "permissions:".*missing on: b/);
  });

  test('requires timeout-minutes on every runner job, not reusable-workflow callers', () => {
    const jobs = guardedJob('a', 'name: a') + '  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n' +
      '  call:\n    uses: ./.github/workflows/reusable.yml\n    secrets: inherit\n';
    const errs = validateWorkflowYaml(wfWith('on: push', jobs), 'x.yml');
    assert.equal(errs.length, 1);
    assert.match(errs[0], /job "b" missing "timeout-minutes:"/);
  });

  test('rejects non-positive / non-integer timeout-minutes', () => {
    for (const v of ['0', '-5', '1.5', 'abc']) {
      const wf = SELF_TEST.replace('timeout-minutes: 10', `timeout-minutes: ${v}`);
      assert.match(errorsFor(wf, 'self-test.yml'), /positive integer/, v);
    }
  });

  test('cancel-in-progress: false with a comment claiming true fails', () => {
    const wf = LAYER1.replace('cancel-in-progress: true', 'cancel-in-progress: false # cancel-in-progress: true');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /not covered by a "concurrency:" block/);
  });

  test('cancel-in-progress outside the concurrency block does not count', () => {
    const wf = LAYER1.replace('  cancel-in-progress: true\n', '').replace('    timeout-minutes: 20\n', '    timeout-minutes: 20\n    env:\n      cancel-in-progress: true\n');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /not covered by a "concurrency:" block/);
  });

  test('accepts job-level and flow-style concurrency blocks', () => {
    const job = guardedJob('a').replace('    runs-on:', '    concurrency: { group: g, cancel-in-progress: true }\n    runs-on:');
    assert.deepEqual(validateWorkflowYaml(wfWith('on: pull_request', job), 'x.yml'), []);
    const scalar = guardedJob('a').replace('    runs-on:', '    concurrency: my-group\n    runs-on:');
    assert.match(errorsFor(wfWith('on: pull_request', scalar), 'x.yml'), /cancel-in-progress: true/);
  });
});

describe('workspace isolation (finding 4)', () => {
  const clone = (cmd) => LAYER1.replace(/      - run: git clone .*\n/, cmd);

  test('rejects boundary-adjacent destinations', () => {
    for (const dest of ['/tmp/repo-autopilot-cache', '/tmp/repo-autopilot2', '$GITHUB_WORKSPACE/repo-autopilot', '.']) {
      const wf = clone(`      - run: git clone https://github.com/o/repo-autopilot ${dest}\n`);
      assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /cloned only into \/tmp\/repo-autopilot/, dest);
    }
  });

  test('rejects omitted destination (clones into cwd)', () => {
    const wf = clone('      - run: git clone --depth 1 https://github.com/o/repo-autopilot\n');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /no destination/);
  });

  test('rejects multiline clone with backslash continuation into the workspace', () => {
    const wf = clone('      - run: |\n          git clone --depth 1 \\\n            https://github.com/o/repo-autopilot.git \\\n            "$GITHUB_WORKSPACE/engine"\n');
    assert.match(errorsFor(wf, 'layer1-pr-review.yml'), /cloned only into \/tmp\/repo-autopilot/);
  });

  test('accepts multiline clone into exactly /tmp/repo-autopilot', () => {
    const wf = clone('      - run: |\n          set -e\n          git clone --depth 1 --branch main \\\n            https://github.com/${{ github.repository_owner }}/repo-autopilot \\\n            /tmp/repo-autopilot/\n');
    assert.deepEqual(validateWorkflowYaml(wf, 'layer1-pr-review.yml'), []);
  });

  test('rejects multiline actions/checkout with repository: repo-autopilot', () => {
    const wf = SELF_TEST.replace('      - uses: actions/checkout@v4\n', '      - name: engine\n        uses: actions/checkout@v4\n        with:\n          path: engine\n          repository: "${{ github.repository_owner }}/repo-autopilot"\n');
    assert.match(errorsFor(wf, 'self-test.yml'), /actions\/checkout of repo-autopilot/);
  });

  test('keeps standard checkout of another repository valid', () => {
    const wf = SELF_TEST.replace('      - uses: actions/checkout@v4\n', '      - uses: actions/checkout@v4\n        with:\n          repository: owner/other-repo\n');
    assert.deepEqual(validateWorkflowYaml(wf, 'self-test.yml'), []);
  });
});

describe('schema / package / tiers hardening (findings 5 & 6)', () => {
  test('rejects duplicate required entries', () => {
    const s = structuredClone(validNested);
    s.required.push('summary');
    assert.match(validateStrictJsonSchema(s, 't').join('\n'), /duplicate property "summary"/);
  });

  test('rejects non-object properties', () => {
    for (const bad of [[], null, 'x', 3]) {
      const s = { type: 'object', additionalProperties: false, required: [], properties: bad };
      assert.match(validateStrictJsonSchema(s, 't').join('\n'), /"properties" must be a JSON object/, String(bad));
    }
  });

  test('engines.node must have minimum major >= 22', () => {
    const pkg = (node) => ({ name: 'repo-autopilot', type: 'module', engines: { node } });
    for (const bad of ['>=18.22.0', '*', '<24', '', '^20 || >=22']) {
      assert.ok(validatePackageJson(pkg(bad)).some((e) => e.includes('engines.node')), bad);
    }
    for (const good of ['>=22.0.0', '>=22', '^22.1.0 || >=24', '22.x', '>=22 <25']) {
      assert.deepEqual(validatePackageJson(pkg(good)), [], good);
    }
    assert.equal(minNodeMajor('>=18.22.0'), 18);
  });

  test('rejects non-finite max_budget_usd', () => {
    const layers = Object.fromEntries(['layer1', 'layer2', 'layer3', 'layer4', 'layer5'].map((l) => [l, { enabled: true }]));
    const tier = (budget) => ({ layers, claude: { model: 'sonnet', max_budget_usd: budget, max_turns: 5 }, openai: { model: 'gpt-6.2-sol', reasoning_effort: 'high' } });
    const errs = validateTiers({ S: tier(JSON.parse('1e309')), A: tier(1), B: tier(1) });
    assert.equal(errs.length, 1);
    assert.match(errs[0], /S\.claude\.max_budget_usd/);
  });
});
