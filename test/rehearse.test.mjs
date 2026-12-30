import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzer } from '../src/graph.mjs';
import { rehearse } from '../src/rehearse.mjs';

const sha = n => n.toString(16).padStart(40, '0');
const issue = (symbol, line = 1) => Object.freeze({
  kind: 'missing-export', file: 'use.js', line, specifier: './lib.js', symbol, origins: Object.freeze([]),
});
const skip = file => ({ file, line: 1, reason: 'dynamic', specifier: './lazy.js' });
const stats = Object.freeze({ files: 3, imports: 5 });
const report = (issues = [], skipped = []) => Object.freeze({
  issues: Object.freeze(issues), skipped: Object.freeze(skipped), stats,
});

// Only the base and successful synthetic commits have readable trees. Each tree
// contains its merge history, so an incorrect order changes what the graph sees.
function fixture(refs, graph = () => report(), conflict = () => undefined) {
  const names = ['main', ...refs];
  const commits = new Map(names.map((name, i) => [sha(i + 1), name]));
  const trees = new Map([[sha(1), '[]']]);
  const merged = new Set();
  const read = new Set();
  const repo = {
    resolve(ref) {
      assert.ok(names.includes(ref));
      return sha(names.indexOf(ref) + 1);
    },
    merge(left, right) {
      assert.ok(commits.has(right));
      const order = [...JSON.parse(trees.get(left)), commits.get(right)];
      const key = JSON.stringify(order);
      assert.ok(!merged.has(key), `repeated merge ${key}`);
      merged.add(key);
      const paths = conflict(order);
      if (paths) return { ok: false, paths };
      const commit = sha(names.length + trees.size);
      trees.set(commit, key);
      return { ok: true, commit };
    },
    sources(commit) {
      assert.ok(trees.has(commit), `unexpected commit ${commit}`);
      assert.ok(!read.has(commit), `repeated read ${commit}`);
      read.add(commit);
      return new Map([['tree.js', trees.get(commit)]]);
    },
  };
  return {
    repo, base: 'main', refs: Object.freeze(refs),
    analyze: files => graph(JSON.parse(files.get('tree.js'))),
  };
}

test('returns the v1 report in input order, with only full-tree skips and findings', () => {
  const old = issue('old');
  const drift = { ...old, line: 17, origins: ['other.js'] };
  const regression = issue('new');
  const transient = issue('temporary');
  const baseline = report([old], [skip('base.js')]);
  const fullSkip = skip('full.js');
  const input = fixture(['z', 'a'], order => ({
    '': baseline, z: report([drift, transient]), a: report([], [skip('single.js')]),
    za: report([drift, regression], [fullSkip]),
  })[order.join('')]);

  const result = rehearse(input);

  const clear = { refs: [], status: 'clear', issues: [], conflicts: [], skippedCount: 1, stats };
  const full = { ...clear, refs: ['z', 'a'], status: 'broken', issues: [regression] };
  assert.deepEqual(result, {
    schemaVersion: 1, base: { ref: 'main', sha: sha(1) },
    candidates: [{ ref: 'z', sha: sha(2) }, { ref: 'a', sha: sha(3) }], baseline,
    checks: [clear, { ...clear, refs: ['z'], status: 'broken', issues: [transient], skippedCount: 0 },
      { ...clear, refs: ['a'] }, full],
    full, skipped: [fullSkip],
    findings: [{ issue: regression, refs: ['z', 'a'], verified: true, interaction: true }],
    exhaustive: true,
  });
  assert.equal(result.full, result.checks[3]);
});

test('matches baseline multiplicity, retaining new instances and every distinct identity field', () => {
  const old = issue('x', 10);
  const repeated = { ...issue('repeated', 17), file: 'other.js' };
  const extras = [{ ...repeated, line: 2 }, { ...old, kind: 'ambiguous-export' }, { ...old, file: 'next.js' },
    { ...old, specifier: './next.js' }, issue('y'), { ...repeated, line: 40 }];
  const input = fixture(['one'], order => order.length
    ? report([...extras.slice(0, 2), repeated, ...extras.slice(2)]) : report([old, repeated]));

  const result = rehearse({ ...input, maxChecks: 2 });

  assert.deepEqual(result.full.issues, extras);
  assert.deepEqual(result.findings, extras.map(issue => ({
    issue, refs: ['one'], verified: true, interaction: false,
  })));
  assert.equal(result.checks.length, 2);
});

test('attributes repeated imports on distinct lines to their own single branches, not an interaction', () => {
  const first = issue('same', 10);
  const second = issue('same', 20);
  const input = fixture(['a', 'b'], order => report([
    ...(order.includes('b') ? [first] : []), ...(order.includes('a') ? [second] : []),
  ]));

  assert.deepEqual(rehearse(input).findings, [
    { issue: first, refs: ['b'], verified: true, interaction: false },
    { issue: second, refs: ['a'], verified: true, interaction: false },
  ]);
});

test('a clean large full tree at the minimum budget keeps its own stats and no transient finding', () => {
  const refs = ['a', 'b', 'c', 'd', 'e'];
  const input = fixture(refs, order => ({
    issues: order.length === 1 ? [issue('fixed')] : [], skipped: [], stats: { files: order.length, imports: 0 },
  }));

  const result = rehearse({ ...input, maxChecks: 7 });

  assert.deepEqual(result.checks.map(check => check.refs), [[], ...refs.map(ref => [ref]), refs]);
  assert.deepEqual(result.full, {
    refs, issues: [], status: 'clear', conflicts: [], skippedCount: 0, stats: { files: 5, imports: 0 },
  });
  assert.deepEqual(result.findings, []);
  assert.equal(result.exhaustive, false);
});

test('checks all four-ref subsets once, propagating a prefix conflict without reading a failed tree', () => {
  const paths = Object.freeze(['z.js', 'a.js']);
  const input = fixture(['d', 'a', 'c', 'b'], () => report([issue('old')], [skip('p.js')]),
    order => order.join('') === 'da' ? paths : undefined);

  const result = rehearse({ ...input, maxChecks: 16 });

  assert.deepEqual(result.checks.map(check => check.refs.join('')).sort(),
    ['', 'a', 'ab', 'ac', 'acb', 'b', 'c', 'cb', 'd', 'da', 'dab', 'dac', 'dacb', 'db', 'dc', 'dcb']);
  assert.equal(result.exhaustive, true);
  assert.deepEqual(result.full, {
    refs: input.refs, status: 'conflict', conflicts: paths, issues: [], skippedCount: 0, stats: { files: 0, imports: 0 },
  });
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.findings, []);
});

test('does not verify a witness if a one-removal conflicts', () => {
  const problem = issue('blocked');
  const input = fixture(['a', 'b', 'c'], order => report(order.length === 3 ? [problem] : []),
    order => order.join('') === 'bc' ? ['conflict.js'] : undefined);

  assert.deepEqual(rehearse(input).findings, [
    { issue: problem, refs: input.refs, verified: false, interaction: false },
  ]);
});

test('requires clean implicated singles for interaction even when all immediate removals succeed', () => {
  const problem = issue('triple');
  const input = fixture(['a', 'b', 'c'], order => report(order.length === 3 ? [problem] : []),
    order => order.join('') === 'c' ? ['conflict.js'] : undefined);

  assert.deepEqual(rehearse(input).findings, [
    { issue: problem, refs: input.refs, verified: true, interaction: false },
  ]);
});

test('revisits removals after a nonmonotone change and preserves a masked single regression', () => {
  const triple = issue('triple', 99);
  const single = issue('single');
  const input = fixture(['a', 'b', 'c', 'd', 'e'], order => {
    const tree = order.join('');
    if (tree === 'abcde') return report([triple, single]);
    if (tree === 'abde' || tree === 'bde') return report([issue('triple', 3)]);
    if (tree === 'e') return report([single]);
    return report();
  });

  assert.deepEqual(rehearse(input).findings, [
    { issue: triple, refs: ['b', 'd', 'e'], verified: true, interaction: true },
    { issue: single, refs: ['e'], verified: true, interaction: false },
  ]);
});

test('isolates three separated causes among 17 noise refs deterministically within the default budget', () => {
  const refs = Array.from({ length: 20 }, (_, i) => `branch/${i}`);
  const causes = [refs[0], refs[9], refs[19]];
  const problem = { ...issue(''), kind: 'missing-module' };
  const run = () => rehearse(fixture(refs, order => report(causes.every(ref => order.includes(ref)) ? [problem] : [])));

  const result = run();

  assert.deepEqual(result, run());
  assert.deepEqual(result.findings, [{ issue: problem, refs: causes, verified: true, interaction: true }]);
  assert.equal(result.exhaustive, false);
  assert.ok(result.checks.length <= 120);
  const checked = new Map(result.checks.map(check => [check.refs.join(), check.status]));
  assert.equal(checked.size, result.checks.length);
  for (const ref of refs) assert.equal(checked.get(ref), 'clear');
  for (const ref of causes) assert.equal(checked.get(causes.filter(r => r !== ref).join()), 'clear');
});

test('shares the budget across issues and still proves a cached single after checks run out', () => {
  const refs = ['a', 'b', 'c', 'd', 'e', 'f'];
  const pair = issue('pair');
  const all = issue('all');
  const single = issue('single');
  const input = fixture(refs, order => report([
    ...(order.length >= 2 ? [pair] : []), ...(order.length === 6 ? [all] : []),
    ...(order.includes('b') ? [single] : []),
  ]));

  const result = rehearse({ ...input, maxChecks: 9 });

  assert.equal(result.checks.length, 9);
  assert.equal(result.exhaustive, false);
  assert.deepEqual(result.findings, [
    { issue: pair, refs: ['d', 'e', 'f'], verified: false, interaction: false },
    { issue: all, refs, verified: false, interaction: false },
    { issue: single, refs: ['b'], verified: true, interaction: false },
  ]);
});

for (const stage of ['resolve', 'merge', 'sources', 'analyze']) {
  test(`propagates ${stage} errors unchanged instead of reporting a conflict`, () => {
    const input = fixture(['a']);
    const cause = new Error('operational error');
    const target = stage === 'analyze' ? input : input.repo;
    target[stage] = () => { throw cause; };

    assert.throws(() => rehearse(input), error => error === cause);
  });
}

test('rejects invalid refs and infeasible or noninteger budgets before repository access', () => {
  const input = { base: 'main', refs: ['a', 'b'], repo: { resolve: () => assert.fail('resolved invalid input') } };
  for (const value of [null, 1, '', ' ', 'a\0b', 'a\nb']) {
    assert.throws(() => rehearse({ ...input, base: value }), TypeError);
    assert.throws(() => rehearse({ ...input, refs: ['a', value] }), TypeError);
  }
  assert.throws(() => rehearse({ ...input, refs: 'branch' }), TypeError);
  for (const refs of [[], ['a', 'a'], Array.from({ length: 21 }, (_, i) => `r${i}`)]) {
    assert.throws(() => rehearse({ ...input, refs }), RangeError);
  }
  for (const maxChecks of [0, 3, 4.5, NaN, Infinity, '12']) {
    assert.throws(() => rehearse({ ...input, maxChecks }), RangeError);
  }
  assert.throws(() => rehearse({ ...input, refs: ['a', 'b', 'c', 'd'], maxChecks: 15 }), RangeError);
  assert.throws(() => rehearse({ ...input, refs: ['a', 'b', 'c', 'd', 'e'], maxChecks: 6 }), RangeError);
});

test('a skipped matching import cannot prove that removing a branch fixes the finding', () => {
  const failure = issue('format');
  for (const [reason, specifier] of [
    ['unknown-exports', './lib.js'], ['ambiguous-path', './lib.js'],
    ['resolution-limit', './lib.js'], ['syntax-error', ''], ['file-too-large', ''],
  ]) {
    const skipped = { file: failure.file, line: 5, reason, specifier };
    const input = fixture(['add-consumer', 'remove-star'], selected => {
      if (selected.length === 2) return report([failure]);
      if (selected[0] === 'add-consumer') return report([], [skipped]);
      return report();
    });
    const result = rehearse(input);
    assert.equal(result.full.status, 'broken');
    assert.equal(result.findings[0].verified, false, reason);
    assert.equal(result.findings[0].interaction, false, reason);
  }
});

test('unrelated skips in the same file leave a measured failure attributable', () => {
  const failure = issue('format');
  const gaps = [
    { file: 'use.js', line: 1, reason: 'external', specifier: 'some-package' },
    { file: 'use.js', line: 2, reason: 'unknown-exports', specifier: './other.js' },
    { file: 'use.js', line: 3, reason: 'dynamic-import', specifier: './lib.js' },
  ];
  const result = rehearse(fixture(['a', 'b'], refs => report(refs.length === 2 ? [failure] : [], gaps)));
  assert.equal(result.findings[0].verified, true);
  assert.equal(result.findings[0].interaction, true);
});

test('an opaque package star makes attribution uncertain even when the full import definitely breaks', () => {
  const analyze = createAnalyzer();
  const result = rehearse(fixture(['consumer', 'remove-star'], selected => {
    const files = new Map([['lib.js', selected.includes('remove-star') ? 'export {};' : "export * from 'external';"]]);
    if (selected.includes('consumer')) files.set('use.js', "import { format } from './lib.js';");
    return analyze(files);
  }));
  const [finding] = result.findings;
  assert.equal(finding.issue.kind, 'missing-export');
  assert.equal(result.full.skippedCount, 0);
  assert.ok(result.checks.find(c => c.refs.join() === 'consumer').skippedCount > 0);
  assert.equal(finding.verified, false);
  assert.equal(finding.interaction, false);
});

test('an external skipped request cannot prove absence when another branch introduces the alias', () => {
  const analyze = createAnalyzer();
  const input = fixture(['alias', 'import'], refs => {
    const files = new Map([['lib.js', 'export {};']]);
    if (refs.includes('alias')) files.set('jsconfig.json', '{"compilerOptions":{"paths":{"api":["./lib"]}}}');
    if (refs.includes('import')) files.set('client.js', "import {x} from 'api';");
    return analyze(files);
  });
  const report = rehearse(input);
  assert.equal(report.full.status, 'broken');
  assert.equal(report.findings[0].verified, false);
  assert.equal(report.findings[0].interaction, false);
});
