import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/mergecue.mjs', import.meta.url));

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-queue-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', stdio: 'pipe',
  });
  git('init', '--template=', '--initial-branch=main', '--quiet');
  function branch(ref, file, body) {
    if (ref !== 'main') git('checkout', '-q', '-b', ref, 'main');
    writeFileSync(join(cwd, file), body);
    git('add', '--all');
    git('commit', '-q', '-m', ref);
  }
  writeFileSync(join(cwd, 'money.ts'), 'export const format = (n: number) => n.toFixed(2);\n');
  branch('main', 'tsconfig.json', '{ // exact alias\n"compilerOptions":{"paths":{"@billing/*":["./*"],},},}\n');
  branch('rename', 'money.ts', 'export const formatAmount = (n: number) => n.toFixed(2);\n');
  branch('invoice', 'invoice.tsx', "import { format } from '@billing/money';\nexport const invoice = <p>{format(30)}</p>;\n");
  branch('unrelated', 'other.js', 'export const n = 10;\n');
  branch('other-format', 'money.ts', 'export const format = (n: number) => Math.trunc(n);\n');
  branch('package-use', 'format.js', "import 'unavailable-package';\n");
  // A dirty file must never alter the alias mapping in the commit under test.
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');
  return (...args) => {
    const result = spawnSync(process.execPath, [bin, 'check', '--base', 'main', '--format', 'json', ...args], {
      cwd, env, encoding: 'utf8', timeout: 45_000,
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    return { exit: result.status, ...JSON.parse(result.stdout) };
  };
}

test('committed paths reveal a cross-branch TSX import failure and two tested ways to defer one ref', t => {
  const check = project(t);
  const result = check('rename', 'invoice', 'unrelated', '--plan');
  assert.equal(result.exit, 1);
  assert.equal(result.full.status, 'broken');
  assert.equal(result.full.skippedCount, 0);
  assert.equal(result.full.stats.files, 3);
  assert.equal(result.findings[0].issue.kind, 'missing-export');
  assert.equal(result.findings[0].issue.specifier, '@billing/money');
  assert.deepEqual(result.findings[0].refs, ['rename', 'invoice']);
  assert.equal(result.findings[0].interaction, true);
  assert.equal(result.plan.optimal, true);
  assert.deepEqual(result.plan.options.map(o => o.keep), [['rename', 'unrelated'], ['invoice', 'unrelated']]);
  for (const option of result.plan.options) {
    assert.equal(check(...option.keep).exit, 0);
    assert.equal(option.skippedCount, 0);
    assert.equal(option.defer.length, 1);
  }
});

test('Git conflicts still block the full sequence when one candidate can be held back', t => {
  const result = project(t)('rename', 'other-format', 'unrelated', '--plan');
  assert.equal(result.exit, 1);
  assert.equal(result.full.status, 'conflict');
  assert.deepEqual(result.full.conflicts, ['money.ts']);
  assert.equal(result.plan.optimal, true);
  assert.deepEqual(result.plan.options.map(o => o.defer), [['other-format'], ['rename']]);
});

test('a strict plan excludes incomplete results and preserves the full queue coverage exit', t => {
  const check = project(t);
  const report = check('unrelated', 'package-use', '--strict', '--plan');
  assert.equal(report.exit, 2);
  assert.equal(report.full.status, 'clear');
  assert.deepEqual(report.plan.options, [{ keep: ['unrelated'], defer: ['package-use'], skippedCount: 0 }]);
  const ordinary = check('unrelated', 'package-use', '--plan');
  assert.equal(ordinary.exit, 0);
  assert.equal(ordinary.plan.options[0].skippedCount, 1);
  assert.equal(ordinary.plan.options[0].defer.length, 0);
});
