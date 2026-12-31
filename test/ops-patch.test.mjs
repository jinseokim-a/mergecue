import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createRepairBranch, makePatch, validateRepairPath } from '../src/ops/patch.mjs';

const file = 'src/@app/routes/[id].ts';
const id = 'fix-a1b2c3d4';
const ref = `refs/heads/mergecue/${id}`;
const before = '\uFEFF// original\r\nexport const label = "서울";';
const after = '\uFEFF// original\r\nexport const label = "🦊";';
const limit = 128 * 1024;

function fixture(t, { format = 'sha1', text = before } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mergecue-patch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo :"\\\n$HOME');
  const nested = join(cwd, dirname(file));
  mkdirSync(nested, { recursive: true });
  const env = {
    PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', HOME: root, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_LITERAL_PATHSPECS: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'a@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'b@example.invalid',
  };
  const git = (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, env, input, encoding: 'utf8', stdio: 'pipe', timeout: 15_000,
  });
  git(['init', '--quiet', '--template=', '-b', 'main', `--object-format=${format}`]);
  writeFileSync(join(cwd, file), text, { mode: format === 'sha1' ? 0o644 : 0o755 });
  writeFileSync(join(nested, 'i.ts'), 'not a glob match');
  writeFileSync(join(cwd, 'other.js'), 'original');
  git(['add', '-A']);
  git(['commit', '-qm', 'deployed']);
  const sha = git(['rev-parse', 'HEAD']).trim();
  return { root, cwd, git, input: { cwd: nested, sha, file, before: text, after, id } };
}

// Include index, refs, reflogs, config, objects and untracked files. Timestamps
// and inode numbers also catch silent object refreshes and write-then-restore.
function state(cwd) {
  const result = new Map();
  for (const path of readdirSync(cwd, { recursive: true }).sort()) {
    const full = join(cwd, path);
    const stat = lstatSync(full, { bigint: true });
    result.set(path, [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.isFile() && readFileSync(full)]);
  }
  return result;
}

test('only accepts conservative production source paths, including literal route names', () => {
  for (const path of [file, 'x.js', 'a_b/src-v2.mjs', 'a.b.jsx', 'src/entry.mts', '[[...slug]].tsx', 'x'.repeat(237) + '.js']) {
    assert.equal(validateRepairPath(path), path);
  }
  for (const path of [null, 4, '', '/a.js', 'a//b.js', '../a.js', 'x/../a.js', './x.js', 'src/./x.js', 'a\\b.ts',
    'a b.js', 'a\t.js', 'a\0.js', 'a.js\n', 'a\x7f.js', 'a".jsx', "a'.js", 'a;id.js', 'a$HOME.js', '`id`.js',
    '-x.js', 'a:*?.js', 'é.ts', 'x.cjs', 'x.cts', 'a.json', 'a.d.ts', 'a.d.mts', '.Git/x.ts', '.github/a.js',
    'src/node_modules/a.js', 'test/a.js', 'tests/a.mjs', 'a/__tests__/x.ts', 'fixtures/a.js', '__fixtures__/x.ts',
    'a.test.js', 'a.spec.unit.tsx', 'x'.repeat(238) + '.js']) {
    assert.throws(() => validateRepairPath(path), /path/i, String(path));
  }
});

for (const [name, oldText, newText] of [
  ['BOM, CRLF and neither final newline', before, after],
  ['adding a final newline', 'hello', 'hello\n'],
  ['removing a final newline', 'hello\n', 'hello'],
  ['empty to exactly 128 KiB', '', 'é'.repeat(limit / 2)],
  ['empty result', 'hello\n', ''],
]) {
  test(`patch applies byte-for-byte without writing any repository state: ${name}`, t => {
    const { cwd, git, input } = fixture(t, { text: oldText });
    git(['hash-object', '-w', '--stdin'], newText); // existing object must not be freshened
    const original = state(cwd);
    const patch = makePatch({ ...input, after: newText });
    assert.deepEqual(state(cwd), original);
    assert.equal(patch.split('\n')[0], `diff --git a/${file} b/${file}`);
    git(['apply', '--check', '--index', '-'], patch);
    git(['apply', '--index', '-'], patch);
    assert.equal(readFileSync(join(cwd, file), 'utf8'), newText);
    assert.equal(git(['diff', '--cached', '--name-only', '-z']), `${file}\0`);
  });
}

for (const format of ['sha1', 'sha256']) {
  test(`${format}: repair branches from the deployed commit only, bypassing dirty files, hooks and filters`, t => {
    const { cwd, git, input } = fixture(t, { format });
    if (format === 'sha256') {
      // The complete proposed tree is already present; no existing object may be refreshed.
      writeFileSync(join(cwd, file), after);
      git(['commit', '-qam', 'same tree on a different commit']);
    }
    writeFileSync(join(cwd, 'other.js'), 'newer');
    writeFileSync(join(cwd, file), 'different HEAD');
    git(['commit', '-qam', 'newer HEAD']);
    git(['replace', input.sha, 'HEAD']);
    writeFileSync(join(cwd, file), 'staged');
    writeFileSync(join(cwd, 'other.js'), 'staged too');
    git(['add', '-A']);
    writeFileSync(join(cwd, file), 'unstaged');
    writeFileSync(join(cwd, 'untracked.ts'), 'untracked');
    const hooks = join(cwd, 'blocked');
    mkdirSync(hooks);
    for (const name of ['reference-transaction', 'post-index-change', 'driver']) {
      writeFileSync(join(hooks, name), '#!/bin/sh\n: > "$0.ran"\nexit 1\n', { mode: 0o755 });
    }
    mkdirSync(join(cwd, '.git/info'), { recursive: true });
    writeFileSync(join(cwd, '.git/info/attributes'), '*.ts filter=bad diff=bad\n');
    for (const [key, value] of Object.entries({
      'core.hooksPath': hooks, 'core.fsmonitor': './blocked/driver', 'commit.gpgSign': 'true',
      'gpg.program': './blocked/driver', 'filter.bad.clean': './blocked/driver', 'filter.bad.required': 'true',
      'diff.bad.textconv': './blocked/driver', 'diff.external': './blocked/driver', 'core.autocrlf': 'true',
      'user.name': 'Wrong Author', 'user.email': 'wrong@example.invalid',
    })) git(['config', '--local', key, value]);
    const original = state(cwd);
    assert.ok(makePatch(input).includes(`+++ b/${file}\n`));
    assert.deepEqual(state(cwd), original);
    const { branch, commit } = createRepairBranch(input);
    const changed = state(cwd);
    assert.equal(branch, `mergecue/${id}`);
    assert.equal(git(['rev-parse', ref]).trim(), commit);
    assert.equal(git(['rev-list', '--parents', '-1', commit]).trim(), `${commit} ${input.sha}`);
    assert.equal(git(['diff-tree', '--no-commit-id', '-r', '--name-status', '-z', input.sha, commit]), `M\0${file}\0`);
    assert.match(git(['ls-tree', commit, '--', file]), format === 'sha1' ? /^100644 blob / : /^100755 blob /);
    assert.equal(git(['cat-file', 'blob', `${commit}:${file}`]), after);
    const metadata = git(['cat-file', 'commit', commit]);
    assert.match(metadata, /^author MergeCue Bot <mergecue@example\.invalid> /m);
    assert.match(metadata, /^committer MergeCue Bot <mergecue@example\.invalid> /m);
    assert.doesNotMatch(metadata, /gpgsig|Wrong Author/);
    const allowed = new Set([`.git/${ref}`, `.git/logs/${ref}`]);
    for (const oid of git(['rev-list', '--objects', '--no-object-names', commit, `^${input.sha}`]).trim().split('\n')) {
      allowed.add(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
    }
    for (const [path, details] of original) {
      if (details[3] !== false || !path.startsWith('.git')) assert.deepEqual(changed.get(path), details, path);
    }
    for (const [path, details] of changed) {
      if (!original.has(path) && details[3] !== false) assert.ok(allowed.has(path), path);
    }
  });
}

test('both operations reject untrusted inputs and mismatched or non-regular base data without writes', t => {
  const { cwd, git, input } = fixture(t);
  const { sha } = input;
  writeFileSync(join(cwd, 'bad.js'), Buffer.from([0xff]));
  writeFileSync(join(cwd, 'binary.ts'), 'a\0b');
  writeFileSync(join(cwd, 'large.ts'), 'x'.repeat(limit + 1));
  git(['add', '-A']);
  const link = git(['hash-object', '-w', '--stdin'], before).trim();
  git(['update-index', '--add', '--cacheinfo', `120000,${link},link.ts`]);
  git(['commit', '-qm', 'unsafe targets']);
  git(['tag', '-a', 'release', '-m', 'release', sha]);
  const newer = git(['rev-parse', 'HEAD']).trim();
  const tag = git(['rev-parse', 'release']).trim();
  const original = state(cwd);
  for (const operation of [makePatch, createRepairBranch]) {
    assert.throws(() => operation({ ...input, cwd: join(cwd, '.git') }), /worktree/);
    for (const value of ['HEAD', sha.slice(0, 12), sha.toUpperCase(), `${sha}\n`, '0'.repeat(64), null, tag, link, 'f'.repeat(40)]) {
      assert.throws(() => operation({ ...input, sha: value }), /SHA|cat-file/);
    }
    for (const value of [null, '', '-fix', 'fix/abc', 'fix..id', 'fix-a\n', 'fix;id', 'Foo', 'x'.repeat(65)]) {
      assert.throws(() => operation({ ...input, id: value }), /ID/);
    }
    for (const [override, reason] of [
      [{ file: '../x.js' }, /path/], [{ file: 'missing.ts' }, /regular/], [{ before: before + '\n' }, /match/],
      [{ after: before }, /unchanged/], [{ after: '\ud800' }, /UTF-8/], [{ after: 'a\0b' }, /binary/],
      [{ before: 42 }, /UTF-8/], [{ after: 'é'.repeat(limit / 2 + 1) }, /128 KiB/],
      [{ sha: newer, file: 'link.ts' }, /regular/], [{ sha: newer, file: 'bad.js', before: '�' }, /UTF-8/],
      [{ sha: newer, file: 'binary.ts' }, /UTF-8/], [{ sha: newer, file: 'large.ts' }, /128 KiB/],
    ]) assert.throws(() => operation({ ...input, ...override }), reason);
  }
  assert.deepEqual(state(cwd), original);
});

for (const [kind, suffix] of [['blob', `:${file}`], ['subtree', `:${dirname(file)}`], ['commit', '']]) {
  test(`a corrupt ${kind} cannot substitute matching before text under the original object ID`, t => {
    const { cwd, git, input } = fixture(t);
    const object = rev => {
      const oid = git(['rev-parse', rev + suffix]).trim();
      return join(cwd, '.git/objects', oid.slice(0, 2), oid.slice(2));
    };
    writeFileSync(join(cwd, file), 'forged');
    git(['commit', '-qam', 'different source']);
    const old = object(input.sha);
    rmSync(old);
    copyFileSync(object('HEAD'), old);
    const original = state(cwd);
    for (const operation of [makePatch, createRepairBranch]) {
      assert.throws(() => operation({ ...input, before: 'forged' }), /base|cat-file/);
    }
    assert.deepEqual(state(cwd), original);
  });
}

test('existing packed or dangling symbolic branches are never overwritten or followed', t => {
  const { cwd, git, input } = fixture(t);
  git(['update-ref', ref, input.sha]);
  git(['pack-refs', '--all']);
  git(['symbolic-ref', `${ref}-alias`, 'refs/heads/missing']);
  const original = state(cwd);
  for (const value of [id, `${id}-alias`]) assert.throws(() => createRepairBranch({ ...input, id: value }), /exists/);
  assert.deepEqual(state(cwd), original);
});

test('competing writers ignore inherited Git overrides and only one wins the local branch', async t => {
  const { root, cwd, git, input } = fixture(t);
  const tmp = join(root, 'scratch');
  mkdirSync(tmp);
  const env = {
    TMPDIR: tmp, HOME: tmp, GIT_DIR: tmp, GIT_WORK_TREE: tmp, GIT_INDEX_FILE: join(tmp, 'index'),
    GIT_OBJECT_DIRECTORY: tmp, GIT_TRACE: join(tmp, 'trace'), GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'invalid', GIT_CONFIG_VALUE_0: 'bad', GIT_AUTHOR_NAME: 'Impostor',
  };
  const script = `import { createRepairBranch } from ${JSON.stringify(import.meta.resolve('../src/ops/patch.mjs'))};
    console.log(createRepairBranch(JSON.parse(process.argv[1])).commit);`;
  const edits = ['edit A', 'edit B'];
  const results = await Promise.allSettled(edits.map(after => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify({ ...input, after })], { cwd, env, timeout: 30_000 })));
  const winners = results.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.stderr, /already exists|update-ref/);
  assert.equal(git(['rev-parse', ref]), winners[0].value.stdout);
  assert.equal(git(['cat-file', 'blob', `${ref}:${file}`]), edits[results.indexOf(winners[0])]);
  assert.deepEqual(readdirSync(tmp), []);
});
