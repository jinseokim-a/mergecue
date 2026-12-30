import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzer } from '../src/graph.mjs';
import { rehearse } from '../src/rehearse.mjs';

const issue = symbol => ({ kind: 'missing-export', file: 'use.js', line: 1, specifier: './lib.js', symbol, origins: [] });
const gap = { file: 'use.js', line: 1, specifier: './lib.js', reason: 'unknown-exports' };
const tree = (issues = [], skips = 0, files = 1) => ({
  issues, skipped: Array(skips).fill(gap), stats: { files, imports: 1 },
});
const queue = Array.from({ length: 20 }, (_, i) => `pr/${i + 1}`);

// Commits encode the actual merge sequence. A failed prefix has no readable tree.
function fixture(refs, analyze, conflict = () => false) {
  const merged = new Set();
  const read = new Set();
  const repo = {
    resolve: ref => ref === 'main' ? '[]' : ref,
    merge(left, right) {
      const order = [...JSON.parse(left), right];
      const commit = JSON.stringify(order);
      assert.ok(!merged.has(commit), `repeated merge: ${commit}`);
      merged.add(commit);
      return conflict(order) ? { ok: false, paths: ['shared.js'] } : { ok: true, commit };
    },
    sources(commit) {
      assert.ok(!read.has(commit), `repeated analysis: ${commit}`);
      read.add(commit);
      const order = JSON.parse(commit);
      assert.ok(!conflict(order));
      assert.deepEqual(order, refs.filter(ref => order.includes(ref)));
      return order;
    },
  };
  return { base: 'main', refs: Object.freeze(refs), repo, analyze, plan: true };
}

// Include-first recursion visits equal-length choices in input priority order.
// Evaluate each tree independently, without consulting the rehearsal's checks.
function oracle({ refs, analyze, strict }) {
  const choices = [];
  function visit(index, keep, defer) {
    if (index < refs.length) {
      visit(index + 1, [...keep, refs[index]], defer);
      visit(index + 1, keep, [...defer, refs[index]]);
    } else if (keep.length) {
      const { issues, skipped, stats } = analyze(keep);
      if (!issues.length && stats.files && (!strict || !skipped.length)) {
        choices.push({ keep, defer, skippedCount: skipped.length });
      }
    }
  }
  visit(0, [], []);
  choices.sort((a, b) => b.keep.length - a.keep.length || a.skippedCount - b.skippedCount);
  return { optimal: true, options: choices.filter(c => c.keep.length === choices[0].keep.length).slice(0, 3) };
}

test('matches brute force across nonmonotonic queues, strict coverage and input-order ties', () => {
  for (let n = 1; n <= 7; n++) {
    const refs = ['z', 'a', 'w', '1', 'y', 'b', 'x'].slice(0, n);
    for (const strict of [true, false]) {
      const input = { ...fixture(refs, selected => {
        const broken = selected.length > 3 || (selected.includes('z') && !selected.includes('a'));
        const skips = selected.includes('w') ? 2 : Number(selected.includes('1'));
        return tree(broken ? [issue('x')] : [], skips, Number(!selected.includes('y')));
      }), strict, maxChecks: 2 ** n };
      const result = rehearse(input);
      assert.deepEqual(result.plan, oracle(input), `${n} refs, strict=${strict}`);
      if (n <= 4) assert.equal(result.checks.length, 2 ** n);
    }
  }
});

test('keeps the full queue despite baseline issues, skips and a broken intermediate tree', () => {
  const input = fixture(queue, selected => tree([
    issue('old'), ...(selected.length === 1 ? [issue('transient')] : []),
  ], 1));
  const result = rehearse(input);
  assert.deepEqual(result.plan, { optimal: true, options: [{ keep: queue, defer: [], skippedCount: 1 }] });
  assert.equal(result.checks.length, 22);
  assert.equal(result.exhaustive, false);
});

test('strict planning defers skipped imports without changing the full clear result', () => {
  const result = rehearse({ ...fixture(queue, refs => tree([], Number(refs.includes(queue[0])))), strict: true });
  assert.equal(result.full.status, 'clear');
  assert.equal(result.full.skippedCount, 1);
  assert.deepEqual(result.plan, { optimal: true, options: [{ keep: queue.slice(1), defer: [queue[0]], skippedCount: 0 }] });
});

for (const [name, analyze] of [
  ['every candidate is broken', () => tree([issue('bad')])],
  ['no source files remain', () => tree([], 0, 0)],
  ['all candidates have skips under strict mode', () => tree([], 1)],
]) {
  test(`never recommends the base when ${name}`, () => {
    const input = fixture(queue.slice(0, 5), selected => selected.length ? analyze() : tree());
    const result = rehearse({ ...input, strict: true });
    assert.deepEqual(result.plan, { optimal: true, options: [] });
    assert.equal(result.exhaustive, true);
  });
}

test('an exhausted budget retains checked singles but does not prove their maximality', () => {
  const input = fixture(queue, selected => tree(selected.length > 1 ? [issue('pair')] : []));
  const result = rehearse({ ...input, maxChecks: 22 });
  assert.equal(result.checks.length, 22);
  assert.deepEqual(result.plan, { optimal: false, options: queue.slice(0, 3).map(ref => ({
    keep: [ref], defer: queue.filter(other => other !== ref), skippedCount: 0,
  })) });
  assert.equal(result.findings[0].verified, false);
});

test('retains the larger clear tree found during isolation when planning runs out of checks', () => {
  const input = fixture(queue, selected => tree(selected.length > 10 ? [issue('limit')] : []));
  const result = rehearse({ ...input, maxChecks: 50 });
  assert.equal(result.plan.optimal, false);
  assert.equal(result.plan.options[0].keep.length, 10);
  assert.ok(result.checks.some(c => c.status === 'clear' && c.refs.join() === result.plan.options[0].keep.join()));
});

test('an unchecked layer is not evidence that no nonempty option exists', () => {
  const input = fixture(queue, selected => tree([], 0, Number(selected.length === 2)));
  const result = rehearse({ ...input, maxChecks: 23 });
  assert.deepEqual(result.plan, { optimal: false, options: [] });
  assert.equal(result.checks.length, 23);
});

test('one checked removal can prove size without proving all equal-size alternatives', () => {
  const input = fixture(queue, selected => tree([], 0, Number(selected.length !== queue.length)));
  const result = rehearse({ ...input, maxChecks: 23 });
  assert.equal(result.checks.length, 23);
  assert.equal(result.exhaustive, false);
  assert.deepEqual(result.plan, { optimal: true, options: [
    { keep: queue.slice(0, -1), defer: queue.slice(-1), skippedCount: 0 },
  ] });
});

for (const failure of ['conflict', 'broken']) {
  test(`uses the only spare check on the early blocker (${failure}) rather than unrelated changes`, () => {
    const blocker = queue[1];
    const input = fixture(queue,
      refs => tree(failure === 'broken' && refs.includes(blocker) ? [issue('x')] : []),
      refs => failure === 'conflict' && refs.includes(queue[0]) && refs.includes(blocker));
    const result = rehearse({ ...input, maxChecks: 23 });
    assert.equal(result.checks.length, 23);
    assert.deepEqual(result.plan, { optimal: true, options: [
      { keep: queue.filter(ref => ref !== blocker), defer: [blocker], skippedCount: 0 },
    ] });
  });
}

test('preserves a repaired import pair even when the individual consumer is broken', () => {
  const analyze = createAnalyzer();
  const input = fixture(['consumer', 'provider', 'bad', 'docs', 'style'], refs => {
    const files = new Map([['index.js', 'export {};']]);
    if (refs.includes('consumer')) files.set('use.js', "import { x } from './lib.js';");
    if (refs.includes('provider')) files.set('lib.js', 'export const x = 1;');
    if (refs.includes('bad')) files.set('bad.js', "import './missing.js';");
    return analyze(files);
  });
  const result = rehearse(input);
  assert.equal(result.full.status, 'broken');
  assert.deepEqual(result.plan, { optimal: true, options: [
    { keep: ['consumer', 'provider', 'docs', 'style'], defer: ['bad'], skippedCount: 0 },
  ] });
});

test('isolates independent interactions and finds checked 18-ref plans among unrelated changes', () => {
  const pairs = [[queue[0], queue[2]], [queue[1], queue[3]]];
  const input = fixture(queue, selected => tree(pairs.filter(pair => pair.every(ref => selected.includes(ref)))
    .map(([ref]) => issue(ref))));
  const result = rehearse(input);
  assert.deepEqual(result.findings, pairs.map(refs => ({ issue: issue(refs[0]), refs, verified: true, interaction: true })));
  assert.equal(result.full.status, 'broken');
  assert.equal(result.checks.filter(c => c.refs.length === 19).length, 20);
  assert.ok(result.checks.length <= 120);
  assert.deepEqual(result.plan, { optimal: true, options: [[2, 3], [1, 2], [0, 3]].map(indices => ({
    keep: queue.filter((_, i) => !indices.includes(i)), defer: indices.map(i => queue[i]), skippedCount: 0,
  })) });
  for (const { keep } of result.plan.options) {
    assert.equal(result.checks.find(c => c.refs.join() === keep.join())?.status, 'clear');
  }
});

test('successive Git conflicts on the same path yield a checked near-full plan, not a proof', () => {
  const pairs = [[0, 2], [4, 6], [8, 10]];
  const input = fixture(queue, () => tree(), selected => pairs.some(pair => pair.every(i => selected.includes(queue[i]))));
  const result = rehearse({ ...input, maxChecks: 50 });
  assert.equal(result.full.status, 'conflict');
  assert.deepEqual(result.findings, []);
  assert.equal(result.plan.optimal, false);
  const expected = queue.filter((_, i) => ![2, 6, 10].includes(i));
  assert.deepEqual(result.plan.options[0], { keep: expected, defer: [queue[2], queue[6], queue[10]], skippedCount: 0 });
  assert.equal(result.checks.find(c => c.refs.join() === expected.join())?.status, 'clear');
  assert.ok(result.checks.length <= 50);
});

test('planning checks cannot verify a finding through a conflict or matching coverage gap', () => {
  const refs = ['a', 'b', 'c', 'd', 'e'];
  for (const blocked of ['conflict', 'skip', 'neither']) {
    const input = fixture(refs, selected => {
      const skipped = blocked === 'skip' && selected.join('') === 'abcd';
      return tree(selected.length === 5 ? [issue('x')] : [], Number(skipped));
    }, selected => blocked === 'conflict' && selected.join('') === 'bcde');
    const result = rehearse({ ...input, maxChecks: 12 });
    assert.equal(result.findings[0].verified, blocked === 'neither');
    assert.equal(result.findings[0].interaction, blocked === 'neither');
    assert.equal(result.checks.filter(c => c.refs.length === 4).length, 5);
  }
});

test('disabled planning leaves rehearsal untouched and invalid flags fail before repository access', () => {
  const input = () => fixture(queue.slice(0, 6), selected => tree(selected.length > 2 ? [issue('x')] : []));
  assert.deepEqual(rehearse({ ...input(), plan: false, strict: true }), rehearse({ ...input(), plan: undefined }));
  for (const key of ['plan', 'strict']) {
    const repo = { resolve: () => assert.fail('resolved invalid input') };
    assert.throws(() => rehearse({ ...input(), repo, [key]: 'false' }), TypeError);
  }
});
