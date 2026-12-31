import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRepairBranch, findRepairBranch, makePatch, stagedRepairSource } from '../src/ops/patch.mjs';

const file = 'src/[name].ts';
const id = 'fix-resume';
const branch = `mergecue/${id}`;
const ref = `refs/heads/${branch}`;
const before = '\uFEFF// 서울\r\nexport const price = 10;';
const after = '\uFEFF// 서울\r\nexport const price = 12;';

function fixture(t, format = 'sha1') {
  const cwd = mkdtempSync(join(tmpdir(), 'mergecue-resume-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', HOME: '/dev/null', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_LITERAL_PATHSPECS: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  };
  const git = (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, input, encoding: 'utf8', stdio: 'pipe', timeout: 15_000,
  });
  git(['init', '-q', '--template=', '-b', 'main', `--object-format=${format}`]);
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, file), before, { mode: format === 'sha256' ? 0o755 : 0o644 });
  writeFileSync(join(cwd, 'other.js'), 'untouched');
  git(['add', '-A']);
  git(['commit', '-qm', 'deployed']);
  const base = { cwd, sha: git(['rev-parse', 'HEAD']).trim(), file, id };
  const change = { ...base, before, after };
  return { cwd, git, change, request: { ...base, patch: makePatch(change) } };
}

// Detect even a silent object refresh or a write followed by a restore.
function snapshot(cwd) {
  return readdirSync(cwd, { recursive: true }).sort().map(path => {
    const full = join(cwd, path);
    const stat = lstatSync(full, { bigint: true });
    return [path, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.isFile() && readFileSync(full)];
  });
}

test('a failed metadata save after publication can be reconciled without republishing or touching Git', t => {
  const { cwd, git, change, request } = fixture(t, 'sha256');
  const metadata = join(cwd, 'status');
  writeFileSync(metadata, 'verified');
  assert.throws(() => {
    createRepairBranch(change);
    writeFileSync(metadata, 'applied', { flag: 'wx' });
  }, { code: 'EEXIST' });
  const commit = git(['rev-parse', ref]).trim();
  git(['pack-refs', '--all']);
  git(['replace', commit, request.sha]);
  writeFileSync(join(cwd, file), 'staged');
  git(['add', '--', file]);
  writeFileSync(join(cwd, file), 'dirty');
  mkdirSync(join(cwd, '.git/hooks'), { recursive: true });
  for (const hook of ['reference-transaction', 'post-index-change', 'post-checkout']) {
    writeFileSync(join(cwd, '.git/hooks', hook), '#!/bin/sh\n: > "$0.ran"\nexit 1\n', { mode: 0o755 });
  }
  const original = snapshot(cwd);
  assert.deepEqual(findRepairBranch(request), { branch, commit });
  assert.deepEqual(stagedRepairSource(request), { before, after });
  assert.throws(() => createRepairBranch(change), /already exists/);
  assert.deepEqual(snapshot(cwd), original);
});

test('an unpublished patch recovers exact source without installing its blob or matching similarly named refs', t => {
  const { cwd, git, change, request } = fixture(t);
  git(['update-ref', `refs/tags/${ref}`, request.sha]);
  git(['update-ref', `${ref}-other`, request.sha]);
  const empty = makePatch({ ...change, after: '' });
  const original = snapshot(cwd);
  assert.equal(findRepairBranch(request), null);
  assert.deepEqual(stagedRepairSource(request), { before, after });
  assert.deepEqual(stagedRepairSource({ ...request, patch: empty }), { before, after: '' });
  assert.deepEqual(snapshot(cwd), original);
});

test('both recovery paths reject noncanonical patches even when Git can apply them to the same bytes', t => {
  const { cwd, change, request } = fixture(t);
  createRepairBranch(change);
  const { patch } = request;
  const different = makePatch({ ...change, after: 'different' });
  const original = snapshot(cwd);
  for (const candidate of [
    patch.replace(/\.\.[a-f0-9]+ /, `..${'0'.repeat(40)} `), patch + '\n',
    patch.replace('price = 12', 'price = 10'), patch.replace('price = 12', 'price = 13'),
    patch + patch, patch.replaceAll(file, '../escape.ts'),
  ]) {
    for (const recover of [stagedRepairSource, findRepairBranch]) {
      assert.throws(() => recover({ ...request, patch: candidate }), /patch|unchanged|apply/i);
    }
  }
  assert.throws(() => findRepairBranch({ ...request, patch: different }), /one-file repair commit/);
  assert.deepEqual(snapshot(cwd), original);
});

test('untrusted input is rejected before a missing ref can be treated as a recovery opportunity', t => {
  const { request } = fixture(t);
  for (const [override, reason] of [
    [{ patch: undefined }, /patch/], [{ patch: Buffer.from(request.patch) }, /patch/],
    [{ patch: '/tmp/saved.patch' }, /patch/], [{ patch: request.patch + '\0' }, /binary/],
    [{ patch: request.patch + '\ud800' }, /UTF-8/], [{ patch: 'a'.repeat(512 * 1024 + 1) }, /512 KiB/],
    [{ patch: 'é'.repeat(256 * 1024 + 1) }, /512 KiB/], [{ id: '--help' }, /ID/],
    [{ id: '../other' }, /ID/], [{ sha: '--all' }, /SHA/], [{ file: '../x.ts' }, /path/], [{ file: '-x.ts' }, /path/],
  ]) {
    for (const recover of [stagedRepairSource, findRepairBranch]) {
      assert.throws(() => recover({ ...request, ...override }), reason);
    }
  }
});

test('symbolic, dangling and filesystem-linked refs are neither recovered nor treated as absent', t => {
  const { git, cwd, change, request } = fixture(t);
  createRepairBranch(change);
  const loose = join(cwd, '.git', ref);
  renameSync(loose, `${loose}-real`);
  symlinkSync(`${id}-real`, loose);
  assert.throws(() => findRepairBranch(request), /branch/);
  for (const target of [`${ref}-real`, `${ref}-missing`]) {
    git(['symbolic-ref', ref, target]);
    assert.throws(() => findRepairBranch(request), /symbolic/i);
  }
});

test('a loose direct branch is recoverable, but a zero ref or trailing bytes are not', t => {
  const { cwd, change, request } = fixture(t, 'sha256');
  const published = createRepairBranch(change);
  assert.deepEqual(findRepairBranch(request), published);
  for (const contents of ['0'.repeat(64) + '\n', published.commit + ' junk\n', published.commit + '\0']) {
    writeFileSync(join(cwd, '.git', ref), contents);
    assert.throws(() => findRepairBranch(request), /branch/);
  }
});

test('a matching diff does not excuse a wrong parent, merge, identity, message or unexpected headers', t => {
  const { git, change, request } = fixture(t);
  const { commit } = createRepairBranch(change);
  const raw = git(['cat-file', 'commit', commit]);
  const parent = `parent ${request.sha}`;
  const other = git(['commit-tree', `${request.sha}^{tree}`, '-m', 'other deployment']).trim();
  for (const altered of [
    raw.replace(parent, `parent ${other}`), raw.replace(parent, `${parent}\nparent ${other}`),
    raw.replace('author MergeCue Bot', 'author Other Bot'), raw.replace('committer MergeCue Bot', 'committer Someone'),
    raw.replace(`repair ${id}`, 'repair fix-other'), raw + 'extra\n', raw.replace('\n\n', '\nencoding UTF-8\n\n'),
  ]) {
    const oid = git(['hash-object', '-w', '-t', 'commit', '--stdin'], altered).trim();
    git(['update-ref', ref, oid]);
    assert.throws(() => findRepairBranch(request), /commit/);
    assert.equal(git(['rev-parse', ref]).trim(), oid);
  }
});

test('a moved branch must still contain exactly the expected regular file edit and mode', t => {
  const { git, change, request } = fixture(t);
  const { commit } = createRepairBranch(change);
  const raw = git(['cat-file', 'commit', commit]);
  const blob = git(['rev-parse', `${commit}:${file}`]).trim();
  const other = git(['hash-object', '-w', '--stdin'], 'altered').trim();
  for (const entry of [null, `100644,${other},${file}`, `100755,${blob},${file}`, `120000,${blob},${file}`,
    `100644,${other},other.js`]) {
    git(['read-tree', entry ? commit : request.sha]);
    if (entry) git(['update-index', '--cacheinfo', entry]);
    const tree = git(['write-tree']).trim();
    const altered = raw.replace(/^tree [a-f0-9]+/, `tree ${tree}`);
    const moved = git(['hash-object', '-w', '-t', 'commit', '--stdin'], altered).trim();
    git(['update-ref', ref, moved]);
    assert.throws(() => findRepairBranch(request), /one-file repair commit/);
    if (entry?.startsWith('120000')) {
      assert.throws(() => stagedRepairSource({ ...request, sha: moved }), /regular/);
    }
  }
});
