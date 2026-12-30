import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRepository } from '../src/git.mjs';

const MiB = 1024 * 1024;

function fixture(t, { format = 'sha1', bare = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mergecue-git-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'source :"\\\nrepo');
  mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH, HOME: root, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z',
  };
  const git = (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, input, encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
  }).trim();
  git(['init', '--quiet', '--template=', '-b', 'main', `--object-format=${format}`, ...(bare ? ['--bare'] : [])]);
  const blob = data => git(['hash-object', '-w', '--stdin'], data);
  // Use plumbing so trees can include gitlinks, missing objects and arbitrary
  // file modes without checking out or following any of their paths.
  function tree(files) {
    const records = Object.entries(files).map(([path, data]) => {
      const spec = Array.isArray(data) ? data.join(' ') : `100644 blob ${blob(data)}`;
      return `${spec}\t${path}\0`;
    });
    return git(['mktree', '--missing', '-z'], records.join(''));
  }
  const commit = (files, ...parents) => git(['commit-tree', tree(files), ...parents.flatMap(p => ['-p', p]), '-m', 'fixture']);
  function open(dir = cwd) {
    const repo = openRepository(dir);
    t.after(repo.dispose);
    return repo;
  }
  return { root, cwd, git, blob, tree, commit, open };
}

// Include untracked files, every object, reflogs, refs, config and the actual
// index bytes. Metadata catches a write that restores the same contents.
function state(root) {
  return readdirSync(root, { recursive: true }).sort().map(path => {
    const file = join(root, path);
    const stat = lstatSync(file, { bigint: true });
    return [path, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.isFile() && readFileSync(file)];
  });
}

test('resolves branches, annotated tags and revisions to commits, including from a linked worktree', t => {
  const { root, git, commit, open } = fixture(t);
  const base = commit({ 'a.js': 'original' });
  const tip = commit({ 'a.js': 'tip' }, base);
  git(['update-ref', 'refs/heads/main', base]);
  git(['update-ref', 'refs/heads/pull/$x;42', tip]);
  git(['tag', '-a', 'v1', '-m', 'release', tip]);
  git(['pack-refs', '--all']);
  const linked = join(root, 'linked');
  git(['worktree', 'add', '--detach', '--no-checkout', linked, tip]);
  const nested = join(linked, 'nested');
  mkdirSync(nested);
  const repo = open(nested);
  for (const ref of ['HEAD', 'pull/$x;42', 'refs/tags/v1', tip.toUpperCase(), tip.slice(0, 12)]) {
    assert.equal(repo.resolve(ref), tip);
  }
  assert.equal(repo.resolve('HEAD~1'), base);
  assert.deepEqual(repo.sources(tip), new Map([['a.js', 'tip']]));
});

test('isolates clean and conflicted merges from dirty files, staged changes, local drivers and all Git state', t => {
  const { cwd, git, tree, commit, open } = fixture(t);
  const path = '- tab\tand\nline "☃".js';
  const original = { [path]: 'base', 'binary.dat': '\0base', 'keep.js': 'committed' };
  const base = commit(original);
  const left = commit({ ...original, [path]: 'left', 'binary.dat': '\0left' }, base);
  const right = commit({ ...original, [path]: 'right', 'binary.dat': '\0right' }, base);
  const other = commit({ ...original, 'extra.ts': 'extra' }, base);
  // A pre-existing output tree outside the inputs must not be freshened either.
  tree({ ...original, [path]: 'left', 'binary.dat': '\0left', 'extra.ts': 'extra' });
  git(['update-ref', 'refs/heads/main', base]);
  git(['read-tree', base]);
  writeFileSync(join(cwd, 'keep.js'), 'staged');
  git(['add', 'keep.js']);
  writeFileSync(join(cwd, 'keep.js'), 'dirty');
  writeFileSync(join(cwd, 'untracked.js'), 'untracked');
  git(['config', '--local', 'merge.keep.driver', 'true']);
  git(['config', '--local', 'commit.gpgSign', 'true']);
  mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
  writeFileSync(join(cwd, '.git', 'info', 'attributes'), '*.js merge=keep\n');
  const before = state(cwd);
  const repo = open();
  assert.equal(repo.resolve('HEAD'), base);
  assert.deepEqual(repo.merge(left, right), { ok: false, paths: [path, 'binary.dat'] });
  assert.deepEqual(state(cwd), before);
  const clean = repo.merge(left, other);
  assert.equal(clean.ok, true);
  assert.deepEqual(repo.sources(clean.commit), new Map([[path, 'left'], ['keep.js', 'committed'], ['extra.ts', 'extra']]));
  repo.dispose();
  assert.deepEqual(state(cwd), before);
});

test('recursively merges both criss-cross bases without freshening the source pack', t => {
  const { cwd, git, commit, open } = fixture(t);
  const root = commit({ 'a.js': '0', 'b.js': '0' });
  const one = { 'a.js': '1', 'b.js': '0' };
  const two = { 'a.js': '0', 'b.js': '1' };
  const x = commit(one, root);
  const y = commit(two, root);
  const left = commit(two, x, y);
  const right = commit(one, y, x);
  git(['update-ref', 'refs/heads/main', left]);
  git(['update-ref', 'refs/heads/right', right]);
  git(['repack', '-adq']);
  const before = state(cwd);
  const repo = open();
  const result = repo.merge(left, right);
  assert.equal(result.ok, true);
  assert.deepEqual(repo.sources(result.commit), new Map([['a.js', '0'], ['b.js', '0']]));
  assert.deepEqual(state(cwd), before);
});

for (const format of ['sha1', 'sha256']) {
  test(`bare ${format} simulations retain both parents, handle no-ops and merge again in either position`, t => {
    const { git, commit, open } = fixture(t, { format, bare: true });
    const base = commit({ 'a.js': 'one\ntwo\nthree\n' });
    const left = commit({ 'a.js': 'ONE\ntwo\nthree\n' }, base);
    const right = commit({ 'a.js': 'one\ntwo\nTHREE\n' }, base);
    const next = commit({ 'a.js': 'one\ntwo\nFINAL\n' }, right);
    git(['update-ref', 'refs/heads/main', base]);
    const repo = open();
    assert.equal(repo.resolve('main'), base);
    assert.deepEqual(repo.merge(base, left), { ok: true, commit: left });
    assert.deepEqual(repo.merge(left, left), { ok: true, commit: left });
    const merged = repo.merge(left, right);
    assert.equal(merged.ok, true);
    assert.match(merged.commit, format === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/);
    assert.deepEqual(repo.merge(left, right), merged);
    assert.deepEqual(repo.merge(merged.commit, left), merged);
    assert.deepEqual(repo.merge(right, merged.commit), merged);
    assert.equal(repo.sources(merged.commit).get('a.js'), 'ONE\ntwo\nTHREE\n');
    const result = repo.merge(merged.commit, next);
    assert.equal(result.ok, true);
    assert.equal(repo.sources(result.commit).get('a.js'), 'ONE\ntwo\nFINAL\n');
  });
}

test('reads only tracked regular sources, preserving exact UTF-8 bytes, path separators and unusual names', t => {
  const { blob, tree, commit, open } = fixture(t);
  const executable = blob('\uFEFFexport const snow = "☃";\r\n');
  const nested = tree({
    'b.mTs': 'β', 'file.D.MTS': 'ignored', 'test.TSX': '',
    'node_modules': ['040000 tree', tree({ 'dep.js': 'ignored' })],
  });
  const sha = commit({
    'dir': ['040000 tree', nested], '.Git': ['040000 tree', nested],
    'bin.MJS': ['100755 blob', executable], 'copy.Js': ['100644 blob', executable],
    ' -a\t\n\\.jSx': '🚀\n', '.secret.ts': 'private', 'types.D.tS': 'ignored',
    'link.js': ['120000 blob', blob('bin.MJS')], 'sub.js': ['160000 commit', commit({})],
    'ignored.cjs': Buffer.from([0xff]), 'start.mtsx': 'ignored', 'doc.txt': 'text',
  });
  const repo = open();
  const expected = new Map([
    ['dir/b.mTs', 'β'], ['dir/test.TSX', ''], [' -a\t\n\\.jSx', '🚀\n'], ['.secret.ts', 'private'],
    ['bin.MJS', '\uFEFFexport const snow = "☃";\r\n'], ['copy.Js', '\uFEFFexport const snow = "☃";\r\n'],
  ]);
  const files = repo.sources(sha);
  assert.deepEqual(files, expected);
  files.clear();
  assert.deepEqual(repo.sources(sha), expected);
});

test('rejects options, controls, missing refs and non-commits, and never reports Git failures as conflicts', t => {
  const { root, git, blob, commit, open } = fixture(t);
  assert.throws(() => openRepository(root), /not a git repository/i);
  const a = commit({});
  const b = commit({ 'other.ts': '' });
  git(['update-ref', 'refs/heads/main', a]);
  const repo = open();
  for (const ref of ['', null, ' HEAD', '--help', '-n1', ':file', 'a\0b', 'x\n', 'a\t', 'x\x1b[31m', 'x\u202e']) {
    assert.throws(() => repo.resolve(ref), /Invalid Git ref/);
  }
  for (const ref of ['missing', 'HEAD^{tree}', blob('not a commit')]) {
    assert.throws(() => repo.resolve(ref), error => {
      assert.match(error.message, /rev-parse/);
      assert.ok(error.message.includes(ref));
      return true;
    });
  }
  for (const value of ['HEAD', '--help', a.slice(0, 12), 'a'.repeat(64), a + '\n', null]) {
    assert.throws(() => repo.merge(a, value), /SHA/);
    assert.throws(() => repo.sources(value), /SHA/);
  }
  const missing = commit({ 'bad.js': ['100644 blob', 'a'.repeat(40)] }, a);
  const sibling = commit({ 'valid.js': 'valid' }, a);
  assert.throws(() => repo.merge(missing, sibling), /missing|unable to read|bad object/i);
  assert.throws(() => repo.merge(a, b), /unrelated histories/);
  assert.throws(() => repo.merge(a, '0'.repeat(40)), /merge-base/);
  assert.throws(() => repo.sources('0'.repeat(40)), /ls-tree/);
  assert.deepEqual(repo.sources(a), new Map());
});

test('rejects missing blobs, invalid UTF-8 and oversized files without terminal controls in errors', t => {
  const { commit, open } = fixture(t);
  const repo = open();
  for (const [data, reason] of [
    [['100644 blob', 'f'.repeat(40)], /missing/i],
    [Buffer.from([0xf0, 0x9f]), /UTF-8/],
    [Buffer.alloc(2 * MiB + 1, 65), /2 MiB/],
  ]) {
    const sha = commit({ 'bad\x1b[2J\n\t\u009b.ts': data });
    assert.throws(() => repo.sources(sha), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /\p{Cc}/u);
      return true;
    });
  }
});

test('batches distinct large blobs and counts duplicate content per path at the 64 MiB boundary', t => {
  const { blob, commit, open } = fixture(t);
  const files = {};
  for (let i = 0; i < 9; i++) files[`${i}.js`] = ['100644 blob', blob(Buffer.alloc(2 * MiB, 65 + i))];
  for (let i = 9; i < 32; i++) files[`${i}.js`] = files['0.js'];
  const repo = open();
  const sources = repo.sources(commit(files));
  assert.equal(sources.size, 32);
  for (let i = 0; i < 32; i++) {
    assert.equal(sources.get(`${i}.js`), String.fromCharCode(i < 9 ? 65 + i : 65).repeat(2 * MiB));
  }
  const over = commit({ ...files, 'extra.js': 'x' });
  assert.throws(() => repo.sources(over), /64 MiB/);
});

test('discards inherited Git overrides and removes scratch data on idempotent disposal', t => {
  const { root, cwd, git, commit } = fixture(t);
  const head = commit({ 'src.ts': 'committed' });
  git(['update-ref', 'refs/heads/main', head]);
  const tmp = join(root, 'scratch');
  mkdirSync(tmp);
  const child = `
    import assert from 'node:assert/strict';
    import { openRepository } from ${JSON.stringify(import.meta.resolve('../src/git.mjs'))};
    const repo = openRepository('.');
    const sha = repo.resolve('HEAD');
    assert.equal(repo.sources(sha).get('src.ts'), 'committed');
    repo.dispose();
    repo.dispose();
    assert.throws(() => repo.resolve('HEAD'), /disposed/);
    assert.throws(() => repo.merge(sha, sha), /disposed/);
    assert.throws(() => repo.sources(sha), /disposed/);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', child], {
    cwd, timeout: 30_000, stdio: 'pipe', env: {
      PATH: process.env.PATH, TMPDIR: tmp, HOME: tmp, GIT_DIR: tmp, GIT_WORK_TREE: tmp,
      GIT_INDEX_FILE: join(tmp, 'index'), GIT_OBJECT_DIRECTORY: tmp, GIT_TRACE: join(tmp, 'trace'),
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'not-a-key', GIT_CONFIG_VALUE_0: 'invalid',
    },
  });
  assert.deepEqual(readdirSync(tmp), []);
});
