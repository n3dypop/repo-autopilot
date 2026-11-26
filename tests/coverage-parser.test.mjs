import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCoverageReport,
  normalizeRepoPath,
  verifyTestOnlyChanges,
  checkCoverageNetGain,
  parsePorcelainPaths,
} from '../scripts/lib/coverage-parser.mjs';

const metric = (covered, total) => ({ total, covered, skipped: 0, pct: total ? Math.round((covered / total) * 10000) / 100 : 100 });
const nodeEntry = (lc, lt, extra = {}) => ({
  lines: metric(lc, lt),
  statements: metric(lc, lt),
  functions: metric(1, 2),
  branches: metric(3, 4),
  ...extra,
});

function nodeSummary(files, root = '/home/runner/work/app/app') {
  const out = {};
  let c = 0, t = 0;
  for (const [p, [lc, lt]] of Object.entries(files)) {
    out[`${root}/${p}`] = nodeEntry(lc, lt);
    c += lc;
    t += lt;
  }
  return { total: nodeEntry(c, t), ...out };
}

const TEST_RE = /(^|\/)(tests?|__tests__)\/.*\.(test|spec)\.[cm]?[jt]sx?$|\.(test|spec)\.[cm]?[jt]sx?$/;

describe('normalizeRepoPath', () => {
  test('POSIX absolute paths under workspace root', () => {
    assert.equal(normalizeRepoPath('/home/runner/work/app/app/src/a.js', '/home/runner/work/app/app'), 'src/a.js');
    assert.equal(normalizeRepoPath('/home/runner/work/app/app/src/a.js', '/home/runner/work/app/app/'), 'src/a.js');
  });

  test('Windows paths, backslashes and case-insensitive drive letters', () => {
    assert.equal(normalizeRepoPath('D:\\repo\\src\\a.js', 'd:\\repo'), 'src/a.js');
    assert.equal(normalizeRepoPath('src\\lib\\b.ts'), 'src/lib/b.ts');
  });

  test('strips ./ and leading slashes; does not strip partial root matches', () => {
    assert.equal(normalizeRepoPath('./src/a.js'), 'src/a.js');
    assert.equal(normalizeRepoPath('././src/a.js'), 'src/a.js');
    assert.equal(normalizeRepoPath('/src/a.js'), 'src/a.js');
    assert.equal(normalizeRepoPath('/repo-other/src/a.js', '/repo'), 'repo-other/src/a.js');
  });
});

describe('parseCoverageReport', () => {
  test('node json-summary (string input, absolute paths)', () => {
    const json = JSON.stringify(nodeSummary({ 'src/a.js': [8, 10], 'src/b.js': [0, 0] }));
    const r = parseCoverageReport(json, 'node', { workspaceRoot: '/home/runner/work/app/app' });
    assert.equal(r.runtime, 'node');
    assert.deepEqual(r.files[0], { path: 'src/a.js', linesPct: 80, statementsPct: 80, branchesPct: 75, functionsPct: 50, coveredLines: 8, totalLines: 10 });
    assert.equal(r.files[1].linesPct, 100, 'empty file counts as fully covered');
    assert.equal(r.total.coveredLines, 8);
    assert.equal(r.total.totalLines, 10);
  });

  test('node: "Unknown" pct and missing metrics are tolerated', () => {
    const r = parseCoverageReport({ total: { lines: { total: 0, covered: 0, pct: 'Unknown' } }, 'x.js': { lines: { total: 3, covered: 1, pct: 33.33 } } });
    assert.equal(r.total.linesPct, 100);
    assert.equal(r.files[0].linesPct, 33.33);
    assert.equal(r.files[0].branchesPct, null);
  });

  test('python coverage.py JSON', () => {
    const report = {
      meta: { version: '7.6.1', branch_coverage: true },
      files: {
        'pkg/mod.py': { executed_lines: [1, 2], summary: { covered_lines: 3, num_statements: 4, percent_covered: 70, missing_lines: 1, excluded_lines: 0, num_branches: 4, covered_branches: 2 } },
        './pkg/__init__.py': { summary: { covered_lines: 0, num_statements: 0, percent_covered: 100, missing_lines: 0 } },
      },
      totals: { covered_lines: 3, num_statements: 4, percent_covered: 70, missing_lines: 1, num_branches: 4, covered_branches: 2 },
    };
    const r = parseCoverageReport(JSON.stringify(report), 'python');
    assert.deepEqual(r.files[0], { path: 'pkg/mod.py', linesPct: 75, statementsPct: 75, branchesPct: 50, functionsPct: null, coveredLines: 3, totalLines: 4 });
    assert.equal(r.files[1].path, 'pkg/__init__.py');
    assert.equal(r.files[1].branchesPct, null);
    assert.equal(r.total.linesPct, 75);
  });

  test('go coverprofile text with module prefix, duplicate blocks and CRLF', () => {
    const profile = [
      'mode: count',
      'github.com/acme/app/pkg/calc.go:3.20,5.2 2 1',
      'github.com/acme/app/pkg/calc.go:7.20,9.2 3 0',
      'github.com/acme/app/pkg/calc.go:7.20,9.2 3 4', // merged duplicate: max count wins
      'github.com/acme/app/pkg/util.go:1.1,2.2 5 0',
      '',
    ].join('\r\n');
    const r = parseCoverageReport(profile, 'go', { goModulePath: 'github.com/acme/app' });
    const calc = r.files.find((f) => f.path === 'pkg/calc.go');
    assert.deepEqual(calc, { path: 'pkg/calc.go', linesPct: 100, statementsPct: 100, branchesPct: null, functionsPct: null, coveredLines: 5, totalLines: 5 });
    const util = r.files.find((f) => f.path === 'pkg/util.go');
    assert.equal(util.linesPct, 0);
    assert.equal(r.total.coveredLines, 5);
    assert.equal(r.total.totalLines, 10);
    assert.equal(r.total.linesPct, 50);
  });

  test('go JSON summary adapter', () => {
    const r = parseCoverageReport({ files: { 'pkg/a.go': { coveredStatements: 1, statements: 4 } } }, 'go');
    assert.deepEqual(r.files[0], { path: 'pkg/a.go', linesPct: 25, statementsPct: 25, branchesPct: null, functionsPct: null, coveredLines: 1, totalLines: 4 });
  });

  test('rejects malformed input and unsupported runtime', () => {
    assert.throws(() => parseCoverageReport('{bad', 'node'), /Invalid node coverage JSON/);
    assert.throws(() => parseCoverageReport('mode: set\ngarbage line', 'go'), /Invalid Go coverprofile line 2/);
    assert.throws(() => parseCoverageReport({}, 'rust'), /Unsupported runtime/);
    assert.throws(() => parseCoverageReport({ totals: {} }, 'python'), /files/);
  });
});

describe('parsePorcelainPaths', () => {
  test('extracts both rename sides and quoted paths', () => {
    const out = parsePorcelainPaths(' M src/a.js\n?? tests/new.test.js\nR  src/prod.js -> tests/prod.test.js\n D "src/with space.js"\n');
    assert.deepEqual(out, ['src/a.js', 'tests/new.test.js', 'src/prod.js', 'tests/prod.test.js', 'src/with space.js']);
  });
});

describe('verifyTestOnlyChanges (Gate 2)', () => {
  test('passes when every changed file is a test file', () => {
    const r = verifyTestOnlyChanges(['tests/a.test.js', 'src/__tests__/b.spec.ts', './tests/a.test.js'], TEST_RE);
    assert.equal(r.ok, true);
    assert.deepEqual(r.matchedTestFiles, ['tests/a.test.js', 'src/__tests__/b.spec.ts']);
    assert.deepEqual(r.violations, []);
  });

  test('rejects when 1 production file is mixed with 5 test files', () => {
    const changed = ['tests/1.test.js', 'tests/2.test.js', 'tests/3.test.js', 'tests/4.test.js', 'tests/5.test.js', 'src/payment.js'];
    const r = verifyTestOnlyChanges(changed, TEST_RE);
    assert.equal(r.ok, false);
    assert.deepEqual(r.violations, ['src/payment.js']);
    assert.equal(r.matchedTestFiles.length, 5);
    assert.match(r.reason, /src\/payment\.js/);
  });

  test('rejects an empty change set', () => {
    for (const input of [[], ['', '  ']]) {
      const r = verifyTestOnlyChanges(input, TEST_RE);
      assert.equal(r.ok, false);
      assert.match(r.reason, /No changed files/);
    }
  });

  test('rejects path traversal and absolute paths even if they look like tests', () => {
    for (const p of ['tests/../src/x.test.js', '../outside/x.test.js', '/etc/x.test.js', 'C:\\x\\a.test.js', 'tests\\..\\..\\x.test.js']) {
      const r = verifyTestOnlyChanges([p], TEST_RE);
      assert.equal(r.ok, false, `${p} must be rejected`);
      assert.equal(r.violations.length, 1);
    }
  });

  test('rejects config / package.json / snapshot-adjacent production files', () => {
    const r = verifyTestOnlyChanges(['tests/a.test.js', 'package.json', 'vitest.config.ts'], TEST_RE);
    assert.equal(r.ok, false);
    assert.deepEqual(r.violations, ['package.json', 'vitest.config.ts']);
  });

  test('accepts regex strings and ignores g-flag statefulness', () => {
    const g = /\.test\.js$/g;
    const r = verifyTestOnlyChanges(['a.test.js', 'b.test.js', 'c.test.js'], g);
    assert.equal(r.ok, true);
    assert.equal(verifyTestOnlyChanges(['a.test.js'], '\\.test\\.js$').ok, true);
    assert.throws(() => verifyTestOnlyChanges(['a.test.js'], ''), /testPatternRegex/);
  });

  test('a rename moving a production file into tests/ is rejected via porcelain parsing', () => {
    const r = verifyTestOnlyChanges(parsePorcelainPaths('R  src/prod.js -> tests/prod.test.js\n'), TEST_RE);
    assert.equal(r.ok, false);
    assert.deepEqual(r.violations, ['src/prod.js']);
  });
});

describe('checkCoverageNetGain (Gate 4)', () => {
  const ROOT = '/home/runner/work/app/app';
  const opts = { runtime: 'node', workspaceRoot: ROOT };

  test('passes on strict gain with no total regression', () => {
    const base = nodeSummary({ 'src/a.js': [5, 10], 'src/b.js': [10, 10] });
    const after = nodeSummary({ 'src/a.js': [8, 10], 'src/b.js': [10, 10] });
    const r = checkCoverageNetGain(base, after, ['src/a.js'], opts);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.targets[0].deltaPct, 30);
    assert.equal(r.targets[0].deltaCoveredLines, 3);
    assert.equal(r.total.after > r.total.base, true);
  });

  test('accepts raw JSON strings and Windows-style target paths', () => {
    const base = JSON.stringify(nodeSummary({ 'src/a.js': [5, 10] }));
    const after = JSON.stringify(nodeSummary({ 'src/a.js': [6, 10] }));
    assert.equal(checkCoverageNetGain(base, after, ['.\\src\\a.js'], opts).ok, true);
  });

  test('rejects zero gain', () => {
    const base = nodeSummary({ 'src/a.js': [5, 10] });
    const r = checkCoverageNetGain(base, base, ['src/a.js'], opts);
    assert.equal(r.ok, false);
    assert.match(r.reason, /no target file gained/);
  });

  test('rejects when overall total regresses even if the target gains', () => {
    const base = nodeSummary({ 'src/a.js': [5, 10], 'src/b.js': [10, 10] });
    const after = nodeSummary({ 'src/a.js': [6, 10], 'src/b.js': [5, 10] });
    const r = checkCoverageNetGain(base, after, ['src/a.js'], opts);
    assert.equal(r.ok, false);
    assert.match(r.reason, /baseline file coverage regressed|total covered lines regressed/);
  });

  test('rejects when one target regresses while another gains', () => {
    const base = nodeSummary({ 'src/a.js': [5, 10], 'src/b.js': [8, 10], 'src/c.js': [0, 80] });
    const after = nodeSummary({ 'src/a.js': [9, 10], 'src/b.js': [7, 10], 'src/c.js': [0, 80] });
    const r = checkCoverageNetGain(base, after, ['src/a.js', 'src/b.js'], opts);
    assert.equal(r.ok, false);
    assert.match(r.reason, /regressed: src\/b\.js/);
  });

  test('gain in covered lines counts when rounded pct is equal', () => {
    const base = { total: { path: 'total', linesPct: 50, coveredLines: 50000, totalLines: 100000 }, files: [{ path: 'src/big.js', linesPct: 50, coveredLines: 50000, totalLines: 100000 }] };
    const after = { total: { path: 'total', linesPct: 50, coveredLines: 50001, totalLines: 100000 }, files: [{ path: 'src/big.js', linesPct: 50, coveredLines: 50001, totalLines: 100000 }] };
    assert.equal(checkCoverageNetGain(base, after, ['src/big.js']).ok, true);
  });

  test('target absent at baseline but covered afterwards counts as gain', () => {
    const base = nodeSummary({ 'src/a.js': [5, 10] });
    const after = nodeSummary({ 'src/a.js': [5, 10], 'src/new.js': [4, 4] });
    assert.equal(checkCoverageNetGain(base, after, ['src/new.js'], opts).ok, true);
  });

  test('rejects missing targets and empty target lists', () => {
    const base = nodeSummary({ 'src/a.js': [5, 10] });
    const after = nodeSummary({ 'src/a.js': [6, 10] });
    const missing = checkCoverageNetGain(base, after, ['src/a.js', 'src/ghost.js'], opts);
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /missing from post-change report: src\/ghost\.js/);
    assert.equal(checkCoverageNetGain(base, after, [], opts).ok, false);
  });

  test('works with python reports', () => {
    const py = (c) => ({ files: { 'pkg/m.py': { summary: { covered_lines: c, num_statements: 10 } } }, totals: { covered_lines: c, num_statements: 10 } });
    assert.equal(checkCoverageNetGain(py(2), py(4), ['pkg/m.py'], { runtime: 'python' }).ok, true);
    assert.equal(checkCoverageNetGain(py(4), py(2), ['pkg/m.py'], { runtime: 'python' }).ok, false);
  });
});

// ---------------------------------------------------------------------------
describe('LCOV parsing (REQ-019)', () => {
  const LCOV = [
    'TN:',
    'SF:/ws/src/a.js',
    'FNF:2', 'FNH:1',
    'DA:1,1', 'DA:2,0', 'DA:3,4', 'DA:4,0',
    'LF:4', 'LH:2',
    'BRF:4', 'BRH:1',
    'end_of_record',
    'SF:/ws/src/b.js',
    'DA:1,1,abcdef', 'DA:2,1',
    'LF:2', 'LH:2',
    'end_of_record',
  ].join('\n');

  test('parses node --test lcov output with DA, FN and BR counters', () => {
    const r = parseCoverageReport(LCOV, 'node', { workspaceRoot: '/ws' });
    assert.equal(r.runtime, 'node');
    const a = r.files.find((f) => f.path === 'src/a.js');
    assert.equal(a.totalLines, 4);
    assert.equal(a.coveredLines, 2);
    assert.equal(a.linesPct, 50);
    assert.equal(a.branchesPct, 25);
    assert.equal(a.functionsPct, 50);
    const b = r.files.find((f) => f.path === 'src/b.js');
    assert.equal(b.linesPct, 100);
    assert.equal(b.branchesPct, null);
    assert.equal(b.functionsPct, null);
    assert.equal(r.total.totalLines, 6);
    assert.equal(r.total.coveredLines, 4);
  });

  test('merged records for one file keep max hits per line', () => {
    const merged = `${['SF:src/a.js', 'DA:1,0', 'DA:2,1', 'end_of_record', 'SF:./src/a.js', 'DA:1,3', 'DA:2,0', 'DA:3,0', 'end_of_record'].join('\n')}\n`;
    const r = parseCoverageReport(merged, 'python');
    assert.equal(r.files.length, 1);
    assert.equal(r.files[0].totalLines, 3);
    assert.equal(r.files[0].coveredLines, 2);
  });

  test('falls back to LF/LH when a record has no DA lines; strips go module', () => {
    const r = parseCoverageReport('SF:github.com/o/r/pkg/x.go\nLF:10\nLH:7\nend_of_record\n', 'go', { goModulePath: 'github.com/o/r' });
    assert.equal(r.files[0].path, 'pkg/x.go');
    assert.equal(r.files[0].coveredLines, 7);
    assert.equal(r.files[0].totalLines, 10);
  });

  test('JSON input is still parsed as JSON', () => {
    assert.equal(parseCoverageReport(nodeSummary({ 'src/a.js': [1, 2] }), 'node', { workspaceRoot: '/home/runner/work/app/app' }).files[0].linesPct, 50);
  });
});

describe('Gate 4 per-file baseline non-regression (REQ-019)', () => {
  const f = (path, c, t) => ({ path, linesPct: Math.round((c / t) * 10000) / 100, coveredLines: c, totalLines: t });
  const rep = (files) => {
    const c = files.reduce((s, x) => s + x.coveredLines, 0);
    const t = files.reduce((s, x) => s + x.totalLines, 0);
    return { total: f('total', c, t), files };
  };

  test('newly loaded 80% file that dilutes aggregate pct still passes', () => {
    const base = rep([f('src/a.js', 5, 10), f('src/big.js', 4582, 4597)]);
    const after = rep([f('src/a.js', 8, 10), f('src/big.js', 4582, 4597), f('src/new.js', 80, 100)]);
    assert.ok(after.total.linesPct < base.total.linesPct);
    const r = checkCoverageNetGain(base, after, ['src/a.js']);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.total.regressed, false);
    assert.deepEqual(r.total.regressedFiles, []);
    assert.equal(r.total.afterCoveredLines, 4670);
  });

  test('non-target baseline file losing lines fails even if target gains more', () => {
    const base = rep([f('src/a.js', 5, 10), f('src/b.js', 50, 60)]);
    const after = rep([f('src/a.js', 10, 10), f('src/b.js', 49, 60)]);
    assert.ok(after.total.coveredLines > base.total.coveredLines);
    const r = checkCoverageNetGain(base, after, ['src/a.js']);
    assert.equal(r.ok, false);
    assert.deepEqual(r.total.regressedFiles, ['src/b.js']);
    assert.match(r.reason, /baseline file coverage regressed: src\/b\.js/);
  });

  test('baseline file missing after the change counts as regressed', () => {
    const base = rep([f('src/a.js', 5, 10), f('src/b.js', 5, 10)]);
    const after = rep([f('src/a.js', 9, 10)]);
    const r = checkCoverageNetGain(base, after, ['src/a.js']);
    assert.equal(r.ok, false);
    assert.deepEqual(r.total.regressedFiles, ['src/b.js']);
  });
});
