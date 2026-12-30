import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemo } from '../src/demo.mjs';
import { openRepository } from '../src/git.mjs';

function fixture(t, format = 'sha1') {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-config-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: cwd, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z',
  };
  const git = (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, input, encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
  }).trim();
  git(['init', '--quiet', '--template=', '-b', 'main', `--object-format=${format}`]);
  const blob = data => git(['hash-object', '-w', '--stdin'], data);
  const tree = files => git(['mktree', '--missing', '-z'], Object.entries(files)
    .map(([path, spec]) => `${spec}\t${path}\0`).join(''));
  const commit = (files, ...parents) => git(['commit-tree', tree(files), ...parents.flatMap(p => ['-p', p]), '-m', 'fixture']);
  const repo = openRepository(cwd);
  t.after(repo.dispose);
  return { cwd, git, blob, tree, commit, repo };
}

test('snapshots include only regular committed configs at any depth alongside sources', t => {
  const { cwd, git, blob, tree, commit, repo } = fixture(t);
  const text = '\uFEFF{\r\n  // 雪\r\n  "compilerOptions": {},\r\n}\r\n';
  const config = blob(text);
  const ignored = `100644 blob ${blob(Buffer.from([0xff]))}`;
  const nested = tree({
    'jsconfig.json': `100755 blob ${config}`,
    'tsconfig.test.web.json': `100644 blob ${config}`,
    'app.ts': `100644 blob ${blob('export {};')}`,
    'tsconfig.link.json': `120000 blob ${blob('jsconfig.json')}`,
    'jsconfig.sub.json': `160000 commit ${commit({})}`,
    'package.json': ignored, 'other.tsconfig.json': ignored, 'jsconfig..json': ignored,
    'tsconfig.json.bak': ignored, 'tsconfig.bad': `040000 tree ${tree({ 'name.json': ignored })}`,
  });
  const sha = commit({
    'tsconfig.json': `100644 blob ${config}`,
    'jsconfig.base.json': `100644 blob ${blob('{}')}`,
    packages: `040000 tree ${tree({ app: `040000 tree ${nested}`, node_modules: `040000 tree ${nested}` })}`,
    '.Git': `040000 tree ${nested}`, 'NODE_MODULES': `040000 tree ${nested}`, 'data.json': ignored,
  });
  git(['update-ref', 'refs/heads/main', sha]);
  writeFileSync(join(cwd, 'tsconfig.json'), 'staged');
  git(['add', 'tsconfig.json']);
  writeFileSync(join(cwd, 'tsconfig.json'), 'dirty');
  writeFileSync(join(cwd, 'jsconfig.json'), 'untracked');
  const expected = new Map([
    ['tsconfig.json', text], ['jsconfig.base.json', '{}'], ['packages/app/jsconfig.json', text],
    ['packages/app/tsconfig.test.web.json', text], ['packages/app/app.ts', 'export {};'],
  ]);
  const files = repo.sources(repo.resolve('HEAD'));
  assert.deepEqual(files, expected);
  files.set('tsconfig.json', 'modified by caller');
  assert.deepEqual(repo.sources(sha), expected);
});

test('config paths share source validation and count toward snapshot limits even for identical blobs', t => {
  const { blob, tree, commit, repo } = fixture(t);
  const config = oid => ({ 'jsconfig.dev.json': `100644 blob ${oid}` });
  const size = 2 * 1024 * 1024;
  assert.throws(() => repo.sources(commit(config('f'.repeat(40)))), /missing/i);
  assert.throws(() => repo.sources(commit(config(blob(Buffer.from([0xff]))))), /UTF-8/);
  assert.throws(() => repo.sources(commit(config(blob(Buffer.alloc(size + 1))))), /2 MiB/);
  const small = blob('x');
  const invalid = commit({ '..': `040000 tree ${tree(config(small))}` });
  assert.throws(() => repo.sources(invalid), /Invalid source path/);
  const large = blob(Buffer.alloc(size, 65));
  const files = { 'app.ts': `100644 blob ${small}` };
  for (let i = 0; i < 32; i++) files[`tsconfig.${i}.json`] = `100644 blob ${large}`;
  assert.throws(() => repo.sources(commit(files)), /64 MiB/);
  const configs = {};
  for (let i = 0; i < 100; i++) configs[`jsconfig.${i}.json`] = `100644 blob ${small}`;
  const subtree = tree(configs);
  const many = { 'app.ts': `100644 blob ${small}` };
  for (let i = 0; i < 500; i++) many[`pkg${i}`] = `040000 tree ${subtree}`;
  assert.throws(() => repo.sources(commit(many)), /50,000 files/);
});

for (const format of ['sha1', 'sha256']) {
  test(`reuses a synthetic ${format} subtree on either side and still reports config conflicts`, t => {
    const { blob, tree, commit, repo } = fixture(t, format);
    const files = (a, b) => {
      const config = blob(`{\n  "a": ${a},\n  "middle": true,\n  "b": ${b}\n}\n`);
      return { app: `040000 tree ${tree({ 'tsconfig.json': `100644 blob ${config}` })}` };
    };
    const initial = files(0, 0);
    const base = commit(initial);
    const left = commit(files(1, 0), base);
    const right = commit(files(0, 2), base);
    const extra = commit({ ...initial, 'app.js': `100644 blob ${blob('export {};')}` }, base);
    const conflict = commit(files(3, 0), base);
    const merged = repo.merge(left, right);
    assert.equal(merged.ok, true);
    for (const pair of [[merged.commit, extra], [extra, merged.commit]]) {
      const result = repo.merge(...pair);
      assert.equal(result.ok, true);
      const sources = repo.sources(result.commit);
      assert.deepEqual(JSON.parse(sources.get('app/tsconfig.json')), { a: 1, middle: true, b: 2 });
      assert.equal(sources.get('app.js'), 'export {};');
    }
    assert.deepEqual(repo.merge(merged.commit, conflict), { ok: false, paths: ['app/tsconfig.json'] });
  });
}

test('known tips still need their missing history for a criss-cross merge', t => {
  const { blob, commit, repo } = fixture(t);
  const original = `100644 blob ${blob('{}')}`;
  const changed = `100644 blob ${blob('{"strict": true}')}`;
  const files = { 'tsconfig.json': original, 'jsconfig.json': original };
  const base = commit(files);
  const one = { ...files, 'tsconfig.json': changed };
  const two = { ...files, 'jsconfig.json': changed };
  const x = commit(one, base);
  const y = commit(two, base);
  const left = commit(two, x, y);
  const right = commit(one, y, x);
  const other = commit({ ...files, 'other.ts': original }, base);
  // Both single-base merges copy the tips but omit x and y.
  assert.ok(repo.merge(left, other).ok);
  assert.ok(repo.merge(right, other).ok);
  const result = repo.merge(left, right);
  assert.ok(result.ok);
  assert.deepEqual(repo.sources(result.commit), new Map([['tsconfig.json', '{}'], ['jsconfig.json', '{}']]));
});

test('warmed merge prefixes reuse private objects and nonconsecutive snapshot blobs', t => {
  const demo = createDemo();
  t.after(demo.dispose);
  const repo = openRepository(demo.cwd);
  t.after(repo.dispose);
  const [a, b, c] = demo.refs.map(ref => repo.resolve(ref));
  const prefix = repo.merge(a, b);
  assert.ok(prefix.ok);
  assert.ok(repo.merge(a, c).ok);
  const expected = repo.sources(prefix.commit);
  expected.set('invoice.mjs', repo.sources(c).get('invoice.mjs'));

  // Observe real Git invocations, not wall time, and restore ESM bindings too.
  const spawn = t.mock.method(childProcess, 'spawnSync');
  syncBuiltinESMExports();
  try {
    const full = repo.merge(prefix.commit, c);
    assert.ok(full.ok);
    assert.deepEqual(repo.sources(full.commit), expected);
    const commands = spawn.mock.calls.map(call => call.arguments[1]);
    assert.ok(commands.some(args => args.includes('merge-tree')));
    assert.ok(!commands.some(args => args.includes('pack-objects')));
    assert.ok(!commands.some(args => args.includes('cat-file') && args.includes('--batch')));
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});
