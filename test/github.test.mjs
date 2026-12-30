import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openRepository } from '../src/git.mjs';
import { fetchPullRequests } from '../src/github.mjs';

const repository = 'Acme/app.js';
const remote = `https://github.com/${repository}.git`;
const token = 'synthetic_only_123';
const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
const source = 'throw new Error("not executable");\n';

function git(cwd, args, input) {
  return execFileSync('git', ['-c', `core.hooksPath=${devNull}`, ...args], {
    cwd, input, encoding: 'utf8', timeout: 10_000, stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: cwd, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function history(dir) {
  mkdirSync(dir);
  git(dir, ['init', '--bare', '--quiet', '--template=', '--initial-branch=release/v1', '.']);
  const blob = git(dir, ['hash-object', '-w', '--stdin'], source);
  const tree = git(dir, ['mktree'], `100644 blob ${blob}\tfile.js\n`);
  const identity = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  function tip(ref, parent) {
    const ancestry = parent ? `parent ${parent}\n` : '';
    const object = `tree ${tree}\n${ancestry}author ${identity}\ncommitter ${identity}\n\n${ref}\n`;
    const sha = git(dir, ['hash-object', '-w', '-t', 'commit', '--stdin'], object);
    git(dir, ['update-ref', ref, sha]);
    return sha;
  }
  const root = tip('refs/tags/ancestor');
  return {
    root, base: tip('refs/heads/release/v1', root), 41: tip('refs/pull/41/head', root),
    42: tip('refs/pull/42/head', root), 43: tip('refs/pull/43/head'),
  };
}

function pull(id, commits = {}) {
  return {
    number: Number(id), state: 'open',
    base: { ref: 'release/v1', sha: commits.base ?? 'a'.repeat(40), repo: { full_name: 'acme/app.js' } },
    head: { sha: commits[id] ?? 'b'.repeat(40), repo: { clone_url: 'https://fork.invalid/ignored.git' } },
  };
}

function sandbox(t, respond, auth) {
  const root = mkdtempSync(join(tmpdir(), 'mergecue-test-'));
  const origin = join(root, 'origin');
  const previous = process.env;
  // Node's os.tmpdir() can consult the native environment instead of process.env.
  const originalTemp = previous.TMPDIR;
  previous.TMPDIR = root;
  t.after(() => {
    process.env = previous;
    if (originalTemp === undefined) delete previous.TMPDIR;
    else previous.TMPDIR = originalTemp;
    rmSync(root, { recursive: true, force: true });
  });
  // Replace, don't copy or inspect, any real credentials in the test process.
  process.env = {
    PATH: `${previous.PATH}${delimiter}.`, TMPDIR: root, HOME: root, GH_TOKEN: 'ambient', GITHUB_TOKEN: 'ambient',
    GIT_DIR: join(root, 'wrong'), GIT_ALLOW_PROTOCOL: 'file', GIT_ASKPASS: 'disabled',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'ambient',
    GIT_TRACE: join(root, 'trace'), GIT_SSL_NO_VERIFY: '1', GIT_ALTERNATE_OBJECT_DIRECTORIES: root,
  };
  if (auth) process.env.MERGECUE_GITHUB_TOKEN = auth;
  const requests = [], commands = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    return respond(url.split('/').at(-1));
  });
  // Only the exact expected GitHub URL maps to a disposable file transport.
  // Enforce file-only Git even if a regression changes the URL or protocol.
  t.mock.method(childProcess, 'spawnSync', (file, args, options) => {
    const { cwd, env } = options;
    assert.equal(file, 'git');
    assert.ok(cwd.startsWith(root + sep));
    commands.push({ args, ...options });
    const local = args.map(arg => arg === remote ? pathToFileURL(origin).href : arg);
    return spawnSync(file, local, { ...options, env: { ...env, GIT_ALLOW_PROTOCOL: 'file' } });
  });
  return { root, origin, requests, commands };
}

test('opens the selected branches in order, with full common history and no checkout, tags or remotes', async t => {
  const box = sandbox(t, id => Response.json(pull(id, commits)));
  const commits = history(box.origin);
  const ids = ['42', '41'];
  const pending = fetchPullRequests(repository, ids);
  ids.reverse();
  const input = await pending;
  t.after(input.dispose);
  assert.equal(input.base, 'base');
  assert.equal(input.baseBranch, 'release/v1');
  assert.deepEqual(input.refs, ['pr/42', 'pr/41']);
  assert.equal(git(input.cwd, ['rev-parse', '--is-bare-repository', '--is-shallow-repository']), 'true\nfalse');
  assert.equal(git(input.cwd, ['for-each-ref', '--format=%(refname)']), 'refs/heads/base\nrefs/heads/pr/41\nrefs/heads/pr/42');
  assert.equal(git(input.cwd, ['merge-base', 'base', 'pr/41']), commits.root);
  assert.equal(git(input.cwd, ['remote']), '');
  assert.equal(existsSync(join(input.cwd, 'FETCH_HEAD')), false);
  assert.equal(existsSync(join(input.cwd, 'hooks')), false);
  const repo = openRepository(input.cwd);
  try {
    assert.equal(repo.resolve(input.base), commits.base);
    assert.deepEqual(input.refs.map(repo.resolve), [commits[42], commits[41]]);
    assert.equal(repo.sources(commits[41]).get('file.js'), source);
  } finally {
    repo.dispose();
  }
  input.dispose();
  assert.deepEqual(readdirSync(box.root), ['origin']);
  assert.deepEqual(box.requests.map(r => r.url), ['42', '41'].map(id => `https://api.github.com/repos/${repository}/pulls/${id}`));
  for (const request of box.requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(new Headers(request.headers).has('authorization'), false);
    assert.match(new Headers(request.headers).get('x-github-api-version'), /^(2022-11-28|2026-03-10)$/);
  }
  for (const { env, args, timeout } of box.commands) {
    assert.ok(timeout > 0 && timeout <= 120_000);
    assert.equal(env.GIT_ALLOW_PROTOCOL, args.includes('fetch') ? 'https' : '');
    assert.ok(env.PATH.split(delimiter).every(isAbsolute));
    assert.equal(env.GIT_CONFIG_GLOBAL, devNull);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(args.includes(`core.hooksPath=${devNull}`));
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GIT_CONFIG_COUNT', 'GIT_ASKPASS', 'GIT_TRACE',
      'GIT_SSL_NO_VERIFY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) assert.equal(env[key], undefined);
  }
});

test('scopes authentication to API requests and GitHub HTTPS fetch for a full selection of 20 PRs', async t => {
  const box = sandbox(t, id => Response.json(pull(id, commits)), token);
  const commits = history(box.origin);
  const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
  for (const id of ids) commits[id] = commits[41];
  git(box.origin, ['update-ref', '--stdin'], ids.map(id => `create refs/pull/${id}/head ${commits[id]}\n`).join(''));
  const input = await fetchPullRequests(repository, ids);
  t.after(input.dispose);
  assert.deepEqual(input.refs, ids.map(id => `pr/${id}`));
  assert.equal(box.requests.length, ids.length);
  for (const request of box.requests) assert.equal(new Headers(request.headers).get('authorization'), `Bearer ${token}`);
  const secret = new RegExp(`${token}|${basic}`);
  assert.doesNotMatch(readFileSync(join(input.cwd, 'config'), 'utf8'), secret);
  for (const { args, env } of box.commands) {
    assert.doesNotMatch(args.join(' '), secret);
    assert.equal(env.MERGECUE_GITHUB_TOKEN, undefined);
    if (args.includes('fetch')) {
      assert.ok(args.includes('http.followRedirects=false'));
      assert.ok(args.includes('credential.helper='));
      assert.ok(args.includes('--no-recurse-submodules'));
      assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraHeader');
      assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${basic}`);
    } else {
      assert.doesNotMatch(JSON.stringify(env), secret);
    }
  }
});

test('rejects unsafe paths, malformed numbers, duplicates and invalid token bytes before I/O', async t => {
  const box = sandbox(t, () => assert.fail('unexpected request'), 'invalid\nheader');
  for (const name of [null, ['a/b'], 'repo', 'a/..', '../repo', 'a/.', 'a/b/c', 'a/b.git', 'a/%2e',
    'https://github.com/a/b', 'a/b?x', 'a/b#x', 'a/b\n', 'a@b/c', '-a/b', 'a/b\\c']) {
    await assert.rejects(fetchPullRequests(name, ['1']), /OWNER\/REPO/);
  }
  for (const ids of [null, '1', [], [1], ['#1'], ['0'], ['01'], ['-2'], ['2.0'], ['1', '1'], ['1/head'],
    ['9007199254740992'], ['1\n'], Array(1), Array.from({ length: 21 }, (_, i) => String(i + 1))]) {
    await assert.rejects(fetchPullRequests(repository, ids), /pull request/);
  }
  await assert.rejects(fetchPullRequests(repository, ['1']), /Invalid MERGECUE_GITHUB_TOKEN/);
  assert.deepEqual([box.requests, box.commands], [[], []]);
});

test('requires matching open PRs and a safe, consistent base before fetching any objects', async t => {
  let change;
  const box = sandbox(t, id => Response.json(id === '42' ? change(pull(id)) : pull(id)));
  for (const [mutate, reason] of [
    [() => null, /mismatched/], [pr => ({ ...pr, number: 41 }), /mismatched/],
    [pr => ({ ...pr, base: { ...pr.base, repo: { full_name: 'other/app.js' } } }), /mismatched/],
    [pr => ({ ...pr, state: 'closed' }), /not open/], [pr => ({ ...pr, merged: true }), /not open/],
    [pr => ({ ...pr, head: null }), /SHA/], [pr => ({ ...pr, head: { sha: 'b'.repeat(39) } }), /SHA/],
    [pr => ({ ...pr, base: { ...pr.base, sha: '0'.repeat(40) } }), /SHA/],
    [pr => ({ ...pr, base: { ...pr.base, ref: 'other' } }), /same base/],
    [pr => ({ ...pr, base: { ...pr.base, sha: 'c'.repeat(40) } }), /base branch moved/],
  ]) {
    change = mutate;
    await assert.rejects(fetchPullRequests(repository, ['41', '42']), reason);
  }
  for (const ref of ['x:y', 'x/*', 'x..y', 'x\0y', 'x/.y', '-x', 'x@{1}', 'x.lock']) {
    change = pr => ({ ...pr, base: { ...pr.base, ref } });
    await assert.rejects(fetchPullRequests(repository, ['42']), /base branch/);
  }
  assert.equal(box.commands.some(c => c.args.includes('fetch')), false);
  assert.deepEqual(readdirSync(box.root), []);
});

test('bounds responses and reports HTTP and transport failures without leaking bodies or causes', async t => {
  let respond;
  const box = sandbox(t, () => respond(), token);
  for (const [failure, reason] of [
    ...[301, 401, 403, 404, 429, 500].map(status => [() => new Response(token, { status }), new RegExp(`HTTP ${status}`)]),
    [() => new Response(token), /Invalid JSON/],
    [() => new Response(new Uint8Array(2 * 1024 * 1024 + 1)), /exceeds/],
    [() => { throw new Error(token); }, /connectivity/],
  ]) {
    respond = failure;
    await assert.rejects(fetchPullRequests(repository, ['41']), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.stack, new RegExp(token));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  respond = () => { throw new Error(token); };
  await assert.rejects(fetchPullRequests(repository, ['41']), /timed out/);
  assert.deepEqual(box.commands, []);
});

test('discards Git diagnostics, including credentials and object data, and cleans up on timeout', async t => {
  const box = sandbox(t, id => Response.json(pull(id)), token);
  const sensitive = `${token} ${basic} private-blob`;
  for (const [code, reason] of [['ETIMEDOUT', /timed out/], ['ENOENT', /Install Git/], ['EIO', /Cannot fetch/]]) {
    childProcess.spawnSync.mock.mockImplementation((file, args) => {
      if (!args.includes('fetch')) return { status: 0, stdout: '' };
      const error = Object.assign(new Error(sensitive), { code });
      return { error, status: null, stdout: sensitive, stderr: sensitive };
    });
    await assert.rejects(fetchPullRequests(repository, ['41']), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.stack, new RegExp(`${token}|${basic}|private-blob`));
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.deepEqual(readdirSync(box.root), []);
  }
});

test('cleans up after a moved branch, moved PR, missing pull ref or unrelated history', async t => {
  let snapshot;
  const box = sandbox(t, id => Response.json(id === 'v1'
    ? { ref: 'refs/heads/release/v1', object: { type: 'commit', sha: snapshot.base } }
    : pull(id, snapshot)));
  const commits = history(box.origin);
  for (const [id, overrides, reason] of [
    ['41', { base: commits.root }, /base moved/], ['42', { 42: commits[41] }, /pr\/42 moved/],
    ['99', {}, /Cannot fetch/], ['43', {}, /unrelated histories/],
  ]) {
    snapshot = { ...commits, ...overrides };
    await assert.rejects(fetchPullRequests(repository, [id]), reason);
    assert.deepEqual(readdirSync(box.root), ['origin']);
  }
});

test('different historical base SHAs and equally stale PRs use the current verified branch tip', async t => {
  const box = sandbox(t, id => {
    if (id === 'v1') return Response.json({ ref: 'refs/heads/release/v1', object: { type: 'commit', sha: commits.base } });
    const base = id === '41' ? commits.root : commits.base;
    return Response.json({ ...pull(id, { ...commits, base }), draft: false });
  }, token);
  const commits = history(box.origin);
  for (const ids of [['41', '42'], ['41']]) {
    const input = await fetchPullRequests(repository, ids, { target: 'release/v1' });
    try {
      assert.equal(git(input.cwd, ['rev-parse', 'base']), commits.base);
      assert.deepEqual(input.refs, ids.map(id => 'pr/' + id));
    } finally {
      input.dispose();
    }
  }
  const branchRequests = box.requests.filter(r => r.url.includes('/git/ref/'));
  assert.equal(branchRequests.length, 2);
  for (const request of branchRequests) {
    assert.equal(request.url, 'https://api.github.com/repos/' + repository + '/git/ref/heads/release/v1');
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer ' + token);
    assert.equal(request.redirect, 'error');
  }
  assert.deepEqual(readdirSync(box.root), ['origin']);
});

test('refuses to combine changes when the authoritative branch and Git still disagree', async t => {
  let response;
  const box = sandbox(t, id => {
    if (id === 'v1') return Response.json(response);
    return Response.json(pull(id, { ...commits, base: id === '41' ? commits.root : commits.base }));
  });
  const commits = history(box.origin);
  for (const bad of [
    { ref: 'refs/heads/other', object: { type: 'commit', sha: commits.base } },
    { ref: 'refs/heads/release/v1', object: { type: 'blob', sha: commits.base } },
    { ref: 'refs/heads/release/v1', object: { type: 'commit', sha: 'bad' } },
    { ref: 'refs/heads/release/v1', object: { type: 'commit', sha: commits.root } },
  ]) {
    response = bad;
    await assert.rejects(fetchPullRequests(repository, ['41', '42']), /base (branch )?moved/);
    assert.deepEqual(readdirSync(box.root), ['origin']);
  }
});

test('automatic selection revalidates draft status and base before fetching the Git history', async t => {
  const box = sandbox(t, id => Response.json({ ...pull(id), draft: id === '41' }));
  await assert.rejects(fetchPullRequests(repository, ['41'], { target: 'release/v1' }), /draft status/);
  await assert.rejects(fetchPullRequests(repository, ['42'], { target: 'main' }), /target branch/);
  assert.deepEqual(box.commands, []);
});

test('contradictory merge state on a PR detail response stops before downloading objects', async t => {
  const box = sandbox(t, id => Response.json({
    ...pull(id), draft: false, merged: false, merged_at: '2026-01-01T00:00:00Z',
  }));
  await assert.rejects(fetchPullRequests(repository, ['41'], { target: 'release/v1' }), /not open|merge state/);
  assert.deepEqual(box.commands, []);
});
