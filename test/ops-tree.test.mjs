import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRepository } from '../src/git.mjs';

const MiB = 1024 * 1024;

function fixture(t, format = 'sha1') {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-tree-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: cwd, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, input, encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
  }).trim();
  git(['init', '--quiet', '--template=', '-b', 'main', `--object-format=${format}`]);
  const file = (bytes, mode = '100644') => `${mode} blob ${git(['hash-object', '-w', '--stdin'], bytes)}`;
  const tree = files => git(['mktree', '--missing', '-z'], Object.entries(files)
    .map(([path, spec]) => `${spec}\t${path}\0`).join(''));
  const dir = files => `040000 tree ${tree(files)}`;
  const commit = (files, parent) => git(['commit-tree', tree(files), ...(parent ? ['-p', parent] : []), '-m', 'fixture']);
  const repo = openRepository(cwd);
  t.after(repo.dispose);
  return { cwd, git, file, dir, commit, repo };
}

test('runtime files preserve committed bytes, not the index, worktree or a generated manifest', t => {
  const { cwd, git, file, dir, commit, repo } = fixture(t);
  const source = '\uFEFFthrow Error("do not run");\r\n';
  const manifest = '{"type":"commonjs","private":true}\r\n';
  const binary = Buffer.from([0xff, 0, 10, 0x80, 13]);
  const asset = file(binary);
  const sha = commit({
    'package.json': file(manifest), 'app.js': file(source, '100755'), 'tsconfig.json': file('{}'),
    '.github': dir({ '雪 data.json': file('[2]') }), '.gitignore': file(''), 'types.d.ts': file('type A = 1;'),
    'a.bin': asset, assets: dir({ 'copy.bin': asset }),
  });
  git(['update-ref', 'refs/heads/main', sha]);
  const path = join(cwd, 'package.json');
  writeFileSync(path, 'staged');
  git(['add', 'package.json']);
  writeFileSync(path, 'dirty');
  writeFileSync(join(cwd, 'untracked.txt'), 'untracked');
  const index = readFileSync(join(cwd, '.git', 'index'));
  const sources = new Map([['app.js', source], ['tsconfig.json', '{}']]);
  assert.deepEqual(repo.sources(sha), sources);
  const expected = new Map([
    ['package.json', Buffer.from(manifest)], ['app.js', Buffer.from(source)], ['tsconfig.json', Buffer.from('{}')],
    ['.github/雪 data.json', Buffer.from('[2]')], ['.gitignore', Buffer.alloc(0)], ['types.d.ts', Buffer.from('type A = 1;')],
    ['a.bin', binary], ['assets/copy.bin', binary],
  ]);
  const first = repo.runtimeFiles(sha);
  assert.deepEqual(first, expected);
  first.get('a.bin').fill(0);
  first.get('app.js').fill(0);
  assert.deepEqual(first.get('assets/copy.bin'), binary);
  assert.deepEqual(repo.runtimeFiles(sha), expected);
  assert.deepEqual(repo.sources(sha), sources);
  assert.equal(readFileSync(path, 'utf8'), 'dirty');
  assert.deepEqual(readFileSync(join(cwd, '.git', 'index')), index);
});

test('runtime reads synthetic SHA-256 trees without decoding blobs or weakening source validation', t => {
  const { file, commit, repo } = fixture(t, 'sha256');
  const base = commit({});
  const bytes = Buffer.from([0xff, 0x00]);
  const left = commit({ 'binary.ts': file(bytes) }, base);
  const right = commit({ 'data.json': file('42') }, base);
  const merged = repo.merge(left, right);
  assert.equal(merged.ok, true);
  assert.deepEqual(repo.runtimeFiles(merged.commit), new Map([['binary.ts', bytes], ['data.json', Buffer.from('42')]]));
  assert.throws(() => repo.sources(merged.commit), /UTF-8/);
  assert.deepEqual(repo.runtimeFiles(base), new Map());
  assert.throws(() => repo.runtimeFiles('HEAD'), /SHA/);
  repo.dispose();
  assert.throws(() => repo.runtimeFiles(base), /disposed/);
});

test('runtime fails the whole snapshot on links, gitlinks, missing objects and unsafe paths', t => {
  const { file, dir, commit, repo } = fixture(t);
  const valid = file('ok');
  const missing = 'f'.repeat(40);
  const empty = dir({});
  for (const [name, spec, reason] of [
    ['link', file('../../outside', '120000'), /symlink/i], ['vendor', `160000 commit ${commit({})}`, /submodule/i],
    ['missing.bin', `100644 blob ${missing}`, /missing/i], ['missing', `040000 tree ${missing}`, /ls-tree/i],
    ['.GiT', empty, /path/i], ['Node_Modules', dir({ dep: valid }), /path/i], ['node_modules', valid, /path/i],
    ['..', dir({ escape: valid }), /path/i], ['.', valid, /path/i], ['a\\b', valid, /path/i],
    ['bad\x1b[2J\n\t\u202e.txt', valid, /path/i], ['雪'.repeat(86), valid, /path/i],
  ]) {
    const sha = commit({ 'app.js': valid, nested: dir({ [name]: spec }) });
    assert.throws(() => repo.runtimeFiles(sha), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /[\p{Cc}\p{Cf}]/u);
      return true;
    });
  }
});

test('runtime rejects invalid UTF-8 and duplicate names instead of replacing or collapsing paths', t => {
  const { git, file, repo } = fixture(t);
  const entry = `${file('data')}\t`;
  for (const [records, reason] of [
    [Buffer.concat([Buffer.from(entry), Buffer.from([0xff, 0])]), /UTF-8/],
    [`${entry}dup\0${entry}dup\0`, /path/i],
  ]) {
    const tree = git(['mktree', '-z'], records);
    const sha = git(['commit-tree', tree, '-m', 'invalid']);
    assert.throws(() => repo.runtimeFiles(sha), reason);
  }
});

test('runtime batches distinct binary blobs and counts repeated files toward all snapshot limits', t => {
  const { file, dir, commit, repo } = fixture(t);
  const files = {};
  for (let i = 0; i < 9; i++) files[i] = file(Buffer.alloc(2 * MiB, 255 - i));
  for (let i = 9; i < 32; i++) files[i] = files[0];
  const snapshot = repo.runtimeFiles(commit(files));
  assert.equal(snapshot.size, 32);
  assert.deepEqual(snapshot.get('8'), Buffer.alloc(2 * MiB, 247));
  const small = file('x');
  assert.throws(() => repo.runtimeFiles(commit({ ...files, extra: small })), /64 MiB/);
  assert.throws(() => repo.runtimeFiles(commit({ big: file(Buffer.alloc(2 * MiB + 1)) })), /2 MiB/);
  const subtree = dir(Array(100).fill(small));
  assert.throws(() => repo.runtimeFiles(commit({ ...Array(500).fill(subtree), extra: small })), /50,000 files/);
});
