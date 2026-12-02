import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateRepo,
  validateWorkflowYaml,
  parseYamlTree,
  getTriggers,
  stripYamlComment,
  FORK_GUARD,
} from '../scripts/validate-repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Normalize line endings so assertions hold on Windows checkouts with autocrlf.
const read = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).replace(/\r\n?/g, '\n');

const CHILD_WORKFLOWS = ['ai-qa-events.yml', 'ai-qa-schedules.yml'];
const PLACEHOLDER_OWNER = 'YOUR_ORG_OR_USER';
const ALLOWED_SECRETS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'COST_WEBHOOK_URL', 'COST_WEBHOOK_TOKEN', 'AUTOPILOT_PAT'];
const TODO_MARKER = '<!-- TODO: Customize for your repository -->';

/** Parse `key: value` lines from all ```autopilot fenced blocks (inline ` #` comments stripped). */
function autopilotKeys(md) {
  const out = new Map();
  for (const m of md.replace(/\r\n?/g, '\n').matchAll(/```autopilot\n([\s\S]*?)```/g)) {
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*?)\s*(?:\s#.*)?$/);
      if (kv) out.set(kv[1], kv[2]);
    }
  }
  return out;
}

const headings = (md) => [...md.matchAll(/^#{2,3} +(.+?)\s*$/gm)].map((m) => m[1]);
const nonCommentText = (yml) => yml.replace(/\r\n?/g, '\n').split('\n').map(stripYamlComment).join('\n');

const keyed = (node) => new Map((node?.children ?? []).filter((c) => !c.item && c.key !== null).map((c) => [c.key, c]));
const scalar = (node) => (node ? (node.block ? node.block.join(' ') : node.value) : '').replace(/\s+/g, ' ').trim();
const unq = (s) => s.replace(/^(['"])(.*)\1$/, '$2');

function jobsOf(yml) {
  const jobs = keyed(parseYamlTree(yml)).get('jobs');
  return [...keyed(jobs).entries()].map(([id, node]) => ({ id, props: keyed(node) }));
}

// ---------------------------------------------------------------------------
// templates/CLAUDE.md
// ---------------------------------------------------------------------------

describe('templates/CLAUDE.md', async () => {
  const md = await read('templates/CLAUDE.md');
  const keys = autopilotKeys(md);

  test('has customization placeholder', () => {
    assert.ok(md.includes(TODO_MARKER));
  });

  test('contains all required contract sections', () => {
    const hs = headings(md).join('\n');
    for (const re of [
      /Tech Stack & Runtime/,
      /Canonical Commands/,
      /Test File Conventions & Gate 1 \(Test-Files-Only\) Regex/,
      /Mocking & Determinism Policy/,
      /Security-Critical Paths/,
      /Per-Layer Bot Constraints/,
      /Layer 2/,
      /Layer 4/,
      /Layer 5/,
    ]) assert.match(hs, re);
  });

  test('declares runtime and canonical commands machine-readably', () => {
    assert.match(keys.get('runtime') ?? '', /^(node|python|go)$/);
    for (const k of ['package_manager', 'install', 'typecheck', 'lint', 'test', 'test_single', 'test_coverage', 'coverage_output']) {
      assert.ok(keys.get(k), `missing autopilot key "${k}"`);
    }
  });

  test('test_file_regex is a valid regex that accepts tests and rejects production files', () => {
    const raw = keys.get('test_file_regex');
    assert.ok(raw, 'missing test_file_regex');
    const re = new RegExp(raw);
    for (const p of ['tests/foo.test.ts', 'test/helpers/x.js', 'src/a.spec.mjs', 'src/ui/b.test.tsx', 'lib/c.spec.cjs']) {
      assert.ok(re.test(p), `should accept ${p}`);
    }
    for (const p of ['src/index.ts', 'package.json', 'src/test-utils.ts', '.github/workflows/ci.yml', 'src/latest/x.ts']) {
      assert.ok(!re.test(p), `should reject ${p}`);
    }
  });

  test('documents Python and Go regex examples', () => {
    assert.match(md, /Python example:\s+test_file_regex:/);
    assert.match(md, /Go example:\s+test_file_regex:/);
  });

  test('includes per-layer bot rules', () => {
    for (const re of [
      /Test files ONLY/i,
      /Never modify production code/i,
      /Never weaken assertions/i,
      /Minimal diff/i,
      /Never touch.*migrations.*auth.*secrets.*human review/i,
      /default-off feature flag/i,
      /Strict Non-Goals/,
      /no live external network/i,
    ]) assert.match(md, re);
  });
});

// ---------------------------------------------------------------------------
// templates/PRODUCT.md
// ---------------------------------------------------------------------------

describe('templates/PRODUCT.md', async () => {
  const md = await read('templates/PRODUCT.md');

  test('has customization placeholder', () => {
    assert.ok(md.includes(TODO_MARKER));
  });

  test('contains all SPEC §5 sections', () => {
    const hs = headings(md).join('\n');
    for (const re of [
      /One-Liner & Value Proposition/,
      /Target Users & Core Jobs-to-be-Done/,
      /Differentiators/,
      /Current Stage & Monetization Model/,
      /Current #1 Bottleneck & North Star Metric/,
      /Strict Non-Goals \(NEVER Propose or Prototype\)/,
      /User Feedback & Competitor Notes/,
      /`ai-prototype` Acceptance Criteria & Feature Flag Convention/,
    ]) assert.match(hs, re);
  });

  test('Strict Non-Goals lists explicit bullets and is marked as hard exclusion', () => {
    const section = md.split(/^## .*Strict Non-Goals.*$/m)[1].split(/^## /m)[0];
    assert.match(section, /hard exclusion/i);
    assert.ok((section.match(/^- \S/gm) ?? []).length >= 3);
  });

  test('declares stage, bottleneck and default-off feature flag convention', () => {
    const keys = autopilotKeys(md);
    assert.match(keys.get('stage') ?? '', /^(pre-pmf|growth|maintenance)$/);
    assert.ok(keys.get('bottleneck'));
    assert.ok(keys.get('north_star_metric'));
    assert.equal(keys.get('feature_flag_default'), 'off');
    assert.ok(keys.get('feature_flag_pattern'));
  });
});

// ---------------------------------------------------------------------------
// templates/child-workflows/*.yml
// ---------------------------------------------------------------------------

describe('templates/child-workflows', async () => {
  const files = Object.fromEntries(
    await Promise.all(CHILD_WORKFLOWS.map(async (n) => [n, await read(`templates/child-workflows/${n}`)])),
  );

  for (const name of CHILD_WORKFLOWS) {
    const yml = files[name];
    const code = nonCommentText(yml);

    test(`${name}: passes validateWorkflowYaml`, () => {
      assert.deepEqual(validateWorkflowYaml(yml, name), []);
    });

    test(`${name}: never uses pull_request_target`, () => {
      assert.doesNotMatch(code, /pull_request_target/);
      assert.ok(!getTriggers(yml).includes('pull_request_target'));
    });

    test(`${name}: every job calls a placeholder-owner reusable workflow with tier, runtime, secrets, permissions`, () => {
      const jobs = jobsOf(yml);
      assert.ok(jobs.length > 0);
      for (const j of jobs) {
        const uses = unq(scalar(j.props.get('uses')));
        assert.match(
          uses,
          new RegExp(`^${PLACEHOLDER_OWNER}/repo-autopilot/\\.github/workflows/layer[1-5]-[a-z0-9-]+\\.yml@main$`),
          `job ${j.id} uses "${uses}"`,
        );
        const secretsMap = keyed(j.props.get('secrets'));
        assert.deepEqual([...secretsMap.keys()].sort(), [...ALLOWED_SECRETS].sort(), `job ${j.id} must forward exactly the allowed secrets`);
        for (const name of ALLOWED_SECRETS) {
          assert.equal(scalar(secretsMap.get(name)), `\${{ secrets.${name} }}`, `job ${j.id} secret ${name}`);
        }
        assert.ok(j.props.has('permissions'), `job ${j.id} missing permissions`);
        const withMap = keyed(j.props.get('with'));
        assert.match(unq(scalar(withMap.get('repo_tier'))), /^[SAB]$/, `job ${j.id} repo_tier`);
        assert.match(unq(scalar(withMap.get('runtime'))), /^(node|python|go)$/, `job ${j.id} runtime`);
      }
    });

    test(`${name}: top-level permissions deny by default, no write-all`, () => {
      assert.match(code, /^permissions: \{\}$/m);
      assert.doesNotMatch(code, /write-all/);
    });

    test(`${name}: contains no hardcoded owners, secrets, or local paths`, () => {
      const owners = [...code.matchAll(/^\s*uses:\s*['"]?([^/\s'"]+)\//gm)].map((m) => m[1]);
      assert.ok(owners.length > 0);
      for (const o of owners) assert.equal(o, PLACEHOLDER_OWNER);
      assert.doesNotMatch(yml, /(sk-proj-|sk-ant-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{6,}/);
      assert.doesNotMatch(code, /secrets:\s*inherit/, 'never use `secrets: inherit`; forward explicit secrets');
      const referenced = [...code.matchAll(/\$\{\{\s*secrets\.([A-Z][A-Z0-9_]*)\s*\}\}/g)].map((m) => m[1]);
      assert.ok(referenced.length > 0);
      for (const n of referenced) assert.ok(ALLOWED_SECRETS.includes(n), `unexpected forwarded secret ${n}`);
      assert.doesNotMatch(yml, /[A-Za-z]:\\|\/Users\/|\/home\/[a-z]/);
    });
  }

  test('ai-qa-events.yml: triggers, PR guards and label routing', () => {
    const yml = files['ai-qa-events.yml'];
    const code = nonCommentText(yml);
    assert.deepEqual(getTriggers(yml).sort(), ['issues', 'pull_request']);
    assert.match(code, /pull_request:\s*\n\s+types: \[opened, synchronize, reopened, labeled, ready_for_review\]/);
    assert.match(code, /issues:\s*\n\s+types: \[labeled\]/);

    const jobs = Object.fromEntries(jobsOf(yml).map((j) => [j.id, j.props]));
    assert.deepEqual(Object.keys(jobs).sort(), ['label-fix', 'pr-review', 'product-prototype']);

    const ifOf = (id) => scalar(jobs[id].get('if'));
    assert.ok(ifOf('pr-review').includes(FORK_GUARD));
    assert.ok(ifOf('pr-review').includes("github.actor != 'dependabot[bot]'"));
    assert.ok(ifOf('pr-review').includes('!github.event.pull_request.draft'));
    assert.match(scalar(jobs['pr-review'].get('uses')), /layer1-pr-review\.yml@/);

    assert.ok(ifOf('label-fix').includes("github.event.label.name == 'ai-fix'"));
    assert.ok(ifOf('label-fix').includes(FORK_GUARD));
    assert.match(scalar(jobs['label-fix'].get('uses')), /layer4-label-fix\.yml@/);

    assert.ok(ifOf('product-prototype').includes("github.event.label.name == 'ai-prototype'"));
    assert.ok(ifOf('product-prototype').includes(FORK_GUARD));
    // Public Issue label guard: only OWNER / MEMBER / COLLABORATOR authors may trigger paid write layers.
    const ASSOC = `(github.event_name != 'issues' || contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.issue.author_association))`;
    assert.ok(ifOf('label-fix').includes(ASSOC), 'label-fix author_association guard');
    assert.ok(ifOf('product-prototype').includes(ASSOC), 'product-prototype author_association guard');
    // Dedicated write-scoped entry point (ideation's layer5-product-evolve.yml stays read-only).
    assert.match(scalar(jobs['product-prototype'].get('uses')), /layer5-prototype\.yml@/);
    assert.equal(keyed(jobs['product-prototype'].get('with')).get('mode'), undefined);

    for (const [id, props] of Object.entries(jobs)) {
      const c = keyed(props.get('concurrency'));
      assert.equal(scalar(c.get('cancel-in-progress')), 'true', `${id} cancel-in-progress`);
      assert.ok(scalar(c.get('group')), `${id} concurrency group`);
    }
  });

  test('ai-qa-schedules.yml: schedule + dispatch routing to layers 2/3/5', () => {
    const yml = files['ai-qa-schedules.yml'];
    const code = nonCommentText(yml);
    assert.deepEqual(getTriggers(yml).sort(), ['schedule', 'workflow_dispatch']);
    const crons = [...code.matchAll(/-\s*cron:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.ok(crons.length >= 3);
    assert.ok(crons.includes('0 19 * * 0'), 'weekly Sunday cron');
    for (const opt of ['nightly-tests', 'weekly-audit', 'ux-friction', 'pm-ideation']) {
      assert.match(code, new RegExp(`^\\s+- ${opt}$`, 'm'), `dispatch option ${opt}`);
    }

    const jobs = Object.fromEntries(jobsOf(yml).map((j) => [j.id, j.props]));
    const expected = {
      'nightly-tests': /layer2-nightly-tests\.yml@/,
      'weekly-audit': /layer3-weekly-audit\.yml@/,
      'ux-friction': /layer5-product-evolve\.yml@/,
      'pm-ideation': /layer5-product-evolve\.yml@/,
    };
    assert.deepEqual(Object.keys(jobs).sort(), Object.keys(expected).sort());
    for (const [id, re] of Object.entries(expected)) {
      assert.match(scalar(jobs[id].get('uses')), re);
      const cond = scalar(jobs[id].get('if'));
      assert.ok(cond.includes(`inputs.layer == '${id}'`), `${id} dispatch routing`);
      const sched = cond.match(/github\.event\.schedule == '([^']+)'/)?.[1];
      assert.ok(sched && crons.includes(sched), `${id} schedule "${sched}" must match a declared cron`);
    }
    assert.equal(unq(scalar(keyed(jobs['ux-friction'].get('with')).get('mode'))), 'ux-friction');
    assert.equal(unq(scalar(keyed(jobs['pm-ideation'].get('with')).get('mode'))), 'pm-ideation');
  });

  test('ai-qa-schedules.yml: optional max_targets dispatch input is forwarded to nightly-tests (REQ-018)', () => {
    const yml = files['ai-qa-schedules.yml'];
    const tree = keyed(parseYamlTree(yml));
    const inputs = keyed(keyed(keyed(tree.get('on')).get('workflow_dispatch')).get('inputs'));
    const mt = keyed(inputs.get('max_targets'));
    assert.ok(inputs.has('max_targets'), 'workflow_dispatch.inputs.max_targets');
    assert.equal(unq(scalar(mt.get('description'))), 'Max targets for nightly-tests');
    assert.equal(scalar(mt.get('required')), 'false');
    assert.equal(scalar(mt.get('type')), 'number');
    assert.equal(scalar(mt.get('default')), '2');
    const jobs = Object.fromEntries(jobsOf(yml).map((j) => [j.id, j.props]));
    assert.equal(scalar(keyed(jobs['nightly-tests'].get('with')).get('max_targets')), "${{ fromJSON(github.event_name == 'workflow_dispatch' && format('{0}', inputs.max_targets) != '' && format('{0}', inputs.max_targets) || '2') }}");
    for (const id of ['weekly-audit', 'ux-friction', 'pm-ideation']) {
      assert.ok(!keyed(jobs[id].get('with')).has('max_targets'), `${id} must not receive max_targets`);
    }
  });

  test('ai-qa-schedules.yml: optional focus dispatch input is forwarded only to ux-friction and pm-ideation (REQ-024)', () => {
    const yml = files['ai-qa-schedules.yml'];
    const tree = keyed(parseYamlTree(yml));
    const inputs = keyed(keyed(keyed(tree.get('on')).get('workflow_dispatch')).get('inputs'));
    assert.ok(inputs.has('focus'), 'workflow_dispatch.inputs.focus');
    const f = keyed(inputs.get('focus'));
    assert.equal(scalar(f.get('required')), 'false');
    assert.equal(scalar(f.get('type')), 'string');
    const jobs = Object.fromEntries(jobsOf(yml).map((j) => [j.id, j.props]));
    for (const id of ['ux-friction', 'pm-ideation']) {
      assert.equal(scalar(keyed(jobs[id].get('with')).get('focus')), "${{ inputs.focus || '' }}");
    }
    for (const id of ['nightly-tests', 'weekly-audit']) {
      assert.ok(!keyed(jobs[id].get('with')).has('focus'), `${id} must not receive focus`);
    }
  });

  test('templates/PRODUCT.md documents feature_flag_mechanism env + none and focus_areas (REQ-024)', async () => {
    const md = await read('templates/PRODUCT.md');
    assert.match(md, /feature_flag_mechanism: env\s+# env \| config-file \| flag-service \| none/);
    assert.match(md, /feature_flag_mechanism: none/);
    assert.match(md, /^focus_areas:/m);
    assert.match(md, /side-project \| pre-release \| pre-pmf \| growth \| maintenance/);
  });

  test('monthly-cost-report.yml: budgets fall back to repository variables, then 50 (REQ-018)', async () => {
    const code = nonCommentText(await read('.github/workflows/monthly-cost-report.yml'));
    assert.ok(code.includes("ANTHROPIC_BUDGET_USD: ${{ inputs.anthropic_budget_usd || vars.MONTHLY_ANTHROPIC_BUDGET_USD || '50' }}"));
    assert.ok(code.includes("OPENAI_BUDGET_USD: ${{ inputs.openai_budget_usd || vars.MONTHLY_OPENAI_BUDGET_USD || '50' }}"));
  });

  test('validator rejects tampered templates (guards are load-bearing)', () => {
    const events = files['ai-qa-events.yml'];
    const noGuard = events.replace(/^\s*github\.event\.pull_request\.head\.repo\.full_name == github\.repository &&\n/m, '');
    assert.notEqual(noGuard, events);
    assert.ok(validateWorkflowYaml(noGuard, 'x.yml').some((e) => e.includes('pr-review') && e.includes('fork guard')));

    const target = events.replace(/^ {2}pull_request:$/m, '  pull_request_target:');
    assert.ok(validateWorkflowYaml(target, 'x.yml').some((e) => e.includes('pull_request_target')));

    const noCancel = events.replace(/cancel-in-progress: true/g, 'cancel-in-progress: false');
    assert.ok(validateWorkflowYaml(noCancel, 'x.yml').some((e) => e.includes('cancel-in-progress')));
  });
});

// ---------------------------------------------------------------------------
// .github/workflows/self-test.yml & repository validation
// ---------------------------------------------------------------------------

describe('.github/workflows/self-test.yml', async () => {
  const yml = await read('.github/workflows/self-test.yml');
  const code = nonCommentText(yml);

  test('passes validateWorkflowYaml', () => {
    assert.deepEqual(validateWorkflowYaml(yml, 'self-test.yml'), []);
  });

  test('triggers, permissions and concurrency', () => {
    assert.deepEqual(getTriggers(yml), ['push', 'pull_request', 'workflow_dispatch']);
    assert.match(code, /push:\s*\n\s+branches: \[main\]/);
    assert.match(code, /pull_request:\s*\n\s+types: \[opened, synchronize, reopened\]/);
    assert.match(code, /^permissions:\s*\n\s+contents: read$/m);
    assert.doesNotMatch(code, /:\s*write\b/);
    assert.ok(code.includes('group: self-test-${{ github.workflow }}-${{ github.ref }}'));
    assert.match(code, /^\s+cancel-in-progress: true$/m);
  });

  test('validate-and-test job is fork-guarded, bounded and runs validation + tests on Node 22', () => {
    const [job] = jobsOf(yml);
    assert.equal(job.id, 'validate-and-test');
    assert.equal(
      scalar(job.props.get('if')),
      `github.event_name != 'pull_request' || ${FORK_GUARD}`,
    );
    assert.equal(scalar(job.props.get('runs-on')), 'ubuntu-latest');
    assert.equal(scalar(job.props.get('timeout-minutes')), '10');
    assert.match(code, /uses: actions\/checkout@v4/);
    assert.match(code, /uses: actions\/setup-node@v4\s*\n\s+with:\s*\n\s+node-version: '22'/);
    assert.match(code, /run: node scripts\/validate-repo\.mjs$/m);
    assert.match(code, /run: node --test tests\/\*\.test\.mjs$/m);
    assert.doesNotMatch(code, /pull_request_target|\$\{\{\s*secrets\./);
  });

  test('validateRepo passes end-to-end on the repository root', async () => {
    const { ok, errors } = await validateRepo(ROOT);
    assert.deepEqual(errors, []);
    assert.equal(ok, true);
  });
});
