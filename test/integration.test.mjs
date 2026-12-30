import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemo } from '../src/demo.mjs';
import { openRepository } from '../src/git.mjs';
import { createAnalyzer } from '../src/graph.mjs';
import { rehearse } from '../src/rehearse.mjs';

function setup(t, options) {
  const fixture = createDemo(options);
  t.after(fixture.dispose);
  const repo = openRepository(fixture.cwd);
  t.after(repo.dispose);
  const report = rehearse({ ...fixture, repo, analyze: createAnalyzer() });
  return { repo, report };
}

// Only our four hard-coded demo modules enter this oracle. The shipped analyzer
// never imports or evaluates the checked repository's code.
function nodeResult(files) {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-oracle-'));
  try {
    for (const [file, source] of files) {
      assert.ok(['money.mjs', 'date.mjs', 'index.mjs', 'invoice.mjs'].includes(file));
      writeFileSync(join(cwd, file), source);
    }
    const entry = files.has('invoice.mjs') ? 'invoice.mjs' : 'index.mjs';
    const result = spawnSync(process.execPath, [entry], { cwd, env: {}, encoding: 'utf8', timeout: 5000 });
    if (result.status === 0) return 'clear';
    assert.equal(result.status, 1, result.error?.message);
    assert.match(result.stderr, /conflicting star exports.*format/i);
    return 'broken';
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const fixed of [false, true]) {
  test(`real Node.js agrees on all eight subsets (explicit export ${fixed ? 'on' : 'off'})`, t => {
    const { repo, report } = setup(t, { fixed });
    assert.equal(report.exhaustive, true);
    assert.equal(report.checks.length, 8);
    assert.equal(report.checks.filter(c => c.status === 'clear').length, fixed ? 8 : 7);
    for (const check of report.checks) {
      let head = report.base.sha;
      for (const ref of check.refs) {
        const merged = repo.merge(head, repo.resolve(ref));
        assert.ok(merged.ok);
        head = merged.commit;
      }
      assert.equal(check.status, nodeResult(repo.sources(head)), check.refs.join(' + '));
      assert.equal(check.skippedCount, 0);
    }
    if (!fixed) {
      assert.deepEqual(report.findings, [{
        issue: { kind: 'ambiguous-export', file: 'invoice.mjs', line: 1,
          specifier: './index.mjs', symbol: 'format', origins: ['date.mjs', 'money.mjs'] },
        refs: ['pr/41', 'pr/42', 'pr/43'], verified: true, interaction: true,
      }]);
    }
  });
}

test('a real 20-branch Git history isolates only the three participating PRs', t => {
  const { report } = setup(t, { noise: 17 });
  assert.equal(report.exhaustive, false);
  assert.equal(report.candidates.length, 20);
  assert.ok(report.checks.length <= 120);
  assert.equal(report.findings.length, 1);
  const [finding] = report.findings;
  assert.equal(finding.verified, true);
  assert.equal(finding.interaction, true);
  assert.deepEqual(finding.refs, ['pr/41', 'pr/42', 'pr/43']);
});
