import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createDemo, fixLine } from '../src/demo.mjs';

test('demo builds three independent Git commits and changes only the barrel for the fix', t => {
  const a = createDemo();
  const b = createDemo({ fixed: true });
  t.after(a.dispose);
  t.after(b.dispose);
  const git = (repo, ...args) => execFileSync('git', ['-C', repo.cwd, ...args], {
    encoding: 'utf8',
  }).trim();
  assert.deepEqual(a.refs, ['pr/41', 'pr/42', 'pr/43']);
  assert.deepEqual(a.refs.map(ref => git(a, 'diff', '--name-only', a.base, ref)),
    ['index.mjs', 'date.mjs', 'invoice.mjs']);
  for (const ref of a.refs) {
    assert.equal(git(a, 'rev-parse', ref + '^'), git(a, 'rev-parse', a.base));
  }
  assert.equal(git(b, 'show', 'pr/41:index.mjs'), git(a, 'show', 'pr/41:index.mjs') + '\n' + fixLine);
  for (const ref of ['main', 'pr/42', 'pr/43']) {
    assert.equal(git(a, 'rev-parse', ref), git(b, 'rev-parse', ref));
  }
  a.dispose();
  assert.equal(existsSync(a.cwd), false);
});
