import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import test from 'node:test';
import { discoverPullRequests } from '../src/github.mjs';

const repository = 'Acme/app.js';
const endpoint = `https://api.github.com/repos/${repository}`;
const base = 'release/v2+fix&state=all#한';
const repo = { full_name: 'acme/App.js', default_branch: base };
const token = 'synthetic_only_123';

function pull(number, { ref = base, ...fields } = {}) {
  return { number, state: 'open', draft: false, base: { ref, repo }, ...fields };
}

function sandbox(t, replies, auth) {
  const previous = process.env;
  process.env = { GH_TOKEN: 'ambient', GITHUB_TOKEN: 'ambient', GIT_ASKPASS: 'disabled' };
  if (auth) process.env.MERGECUE_GITHUB_TOKEN = auth;
  t.after(() => { process.env = previous; });
  const git = t.mock.method(childProcess, 'spawnSync', () => assert.fail('unexpected Git command'));
  t.after(() => assert.equal(git.mock.callCount(), 0));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const reply = replies[requests.length];
    requests.push({ url: String(url), ...options });
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return requests;
}

test('looks up the default branch and keeps the first four distinct eligible PRs in creation order', async t => {
  const requests = sandbox(t, [repo, [
    pull(7, { draft: true }), pull(8, { state: 'closed' }), pull(9, { ref: base.toUpperCase() }),
    pull(60), pull(12), pull(60), pull(33), pull(4), pull(56),
  ]]);
  assert.deepEqual(await discoverPullRequests(repository), {
    base, numbers: ['60', '12', '33', '4'], truncated: true,
  });
  assert.deepEqual(requests.map(r => r.url), [endpoint,
    `${endpoint}/pulls?state=open&base=${encodeURIComponent(base)}&sort=created&direction=asc&per_page=20&page=1`,
  ]);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(new Headers(request.headers).has('authorization'), false);
  }
});

test('uses the explicit base directly and deduplicates across pages without overstating truncation', async t => {
  const first = Array.from({ length: 19 }, (_, i) => pull(i + 1, { draft: true }));
  const requests = sandbox(t, [[...first, pull(20)], [pull(20), pull(21), pull(21), pull(22, { draft: true })]], token);
  const options = { base, limit: 2 };
  const pending = discoverPullRequests(repository, options);
  options.base = 'other';
  options.limit = 1;
  assert.deepEqual(await pending, { base, numbers: ['20', '21'], truncated: false });
  assert.equal(requests.length, 2);
  for (const [index, request] of requests.entries()) {
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, `${endpoint}/pulls`);
    assert.equal(url.searchParams.get('base'), base);
    assert.equal(url.searchParams.get('page'), String(index + 1));
    assert.equal(new Headers(request.headers).get('authorization'), `Bearer ${token}`);
    assert.doesNotMatch(request.url, /ambient|synthetic/);
  }
});

test('stops at either selection bound on a full page without requesting a lookahead page', async t => {
  const page = Array.from({ length: 20 }, (_, i) => pull(i + 1));
  const requests = sandbox(t, [page, Array(20).fill(pull(42))]);
  assert.deepEqual(await discoverPullRequests(repository, { base, limit: 20 }), {
    base, numbers: page.map(pr => String(pr.number)), truncated: true,
  });
  assert.deepEqual(await discoverPullRequests(repository, { base, limit: 1 }), {
    base, numbers: ['42'], truncated: true,
  });
  assert.equal(requests.length, 2);
});

test('bounds a draft-only search at five full pages and reports that later PRs may exist', async t => {
  const pages = Array.from({ length: 5 }, (_, page) =>
    Array.from({ length: 20 }, (_, i) => pull(20 * page + i + 1, { draft: true })));
  const requests = sandbox(t, pages);
  assert.deepEqual(await discoverPullRequests(repository, { base }), { base, numbers: [], truncated: true });
  assert.deepEqual(requests.map(r => new URL(r.url).searchParams.get('page')), ['1', '2', '3', '4', '5']);
});

test('reports a known empty queue on a short filtered page or an empty first page', async t => {
  const requests = sandbox(t, [[pull(1, { draft: true }), pull(2, { state: 'closed' }), pull(3, { ref: 'other' })], []]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await discoverPullRequests(repository, { base }), { base, numbers: [], truncated: false });
  }
  assert.equal(requests.length, 2);
});

test('refuses unsafe repositories, options, branch names, limits and malformed tokens before any request', async t => {
  const requests = sandbox(t, []);
  for (const name of [null, [repository], 'a/.', 'a/..', 'a/b.git', 'a/b/c', 'https://host/a/b', 'a/b?x', 'a/%2f', 'a/b\n']) {
    await assert.rejects(discoverPullRequests(name), /OWNER\/REPO/);
  }
  for (const options of [null, false, 'main', []]) await assert.rejects(discoverPullRequests(repository, options), /options/);
  for (const limit of [0, -1, 21, 1.5, NaN, Infinity, true, null, '4']) {
    await assert.rejects(discoverPullRequests(repository, { limit }), /limit/);
  }
  for (const ref of [null, 1, [], '', '-x', 'HEAD', '@', 'x..y', 'x@{1}', 'x/.y', 'x.lock/y', 'x.', 'x//y', '/x',
    'x/', 'x y', 'x\t', 'x\n', 'x\0', 'x\u202e', 'x\ud800', 'x:y', 'x*', 'x?', 'x[', 'x~', 'x^', 'x\\y', 'x'.repeat(1025)]) {
    await assert.rejects(discoverPullRequests(repository, { base: ref }), /base branch/);
  }
  process.env.MERGECUE_GITHUB_TOKEN = 'synthetic\nheader';
  await assert.rejects(discoverPullRequests(repository), /Invalid MERGECUE_GITHUB_TOKEN/);
  assert.deepEqual(requests, []);
});

test('rejects mismatched repository metadata and malformed default branches before listing', async t => {
  const invalid = [null, [], {}, { ...repo, full_name: 'other/app' }, { ...repo, default_branch: 1 },
    { ...repo, default_branch: `${token}/.hidden` }];
  const requests = sandbox(t, invalid);
  for (const info of invalid) {
    await assert.rejects(discoverPullRequests(repository), /repository|base branch/, JSON.stringify(info));
  }
  assert.deepEqual(requests.map(r => r.url), invalid.map(() => endpoint));
});

test('validates the whole returned page, including skipped and surplus rows, without echoing data', async t => {
  const invalid = [null, {}, 'not a list', Array(21).fill(pull(1)),
    ...[null, pull(0), pull(-1), pull(1.5), pull('2'), pull(Number.MAX_SAFE_INTEGER + 1),
      pull(2, { state: 'unknown' }), pull(2, { draft: undefined }), pull(2, { draft: 'false' }),
      pull(2, { merged: true }), pull(2, { merged_at: '2026-01-01T12:00:00Z' }),
      pull(2, { base: null }), pull(2, { ref: '../other' }), pull(2, { base: { ref: base } }),
      pull(2, { base: { ref: base, repo: { full_name: 'other/app.js' } } }),
      pull(2, { draft: true, base: { ref: base, repo: { full_name: `other/${token}` } } }),
    ].map(row => [pull(1), row]),
  ];
  const requests = sandbox(t, invalid);
  for (const data of invalid) {
    await assert.rejects(discoverPullRequests(repository, { base, limit: 1 }), error => {
      assert.match(error.message, /Invalid GitHub|mismatched base repository/);
      assert.doesNotMatch(error.stack, /synthetic/);
      return true;
    }, JSON.stringify(data));
  }
  assert.equal(requests.length, invalid.length);
});

test('bounds discovery responses and redacts HTTP, JSON, transport and timeout failures', async t => {
  const invalidUtf8 = Buffer.concat([Buffer.from('{"default_branch":"'), Buffer.of(255), Buffer.from('"}')]);
  const failures = [
    [new Response(token, { status: 302, headers: { Location: 'https://other.invalid' } }), /HTTP 302/],
    [new Response(token, { status: 429 }), /HTTP 429/],
    [new Response(token), /Invalid JSON/], [new Response(invalidUtf8), /Invalid JSON/],
    [new Response(new Uint8Array(2 * 1024 * 1024 + 1)), /exceeds/], [new Error(token), /connectivity/],
  ];
  const requests = sandbox(t, [...failures.map(([reply]) => reply), new Error(token)], token);
  for (const [, reason] of failures) {
    await assert.rejects(discoverPullRequests(repository), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.stack, /synthetic/);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  await assert.rejects(discoverPullRequests(repository, { base }), /timed out/);
  assert.deepEqual(timeout.mock.calls[0].arguments, [15_000]);
  assert.equal(requests.length, failures.length + 1);
  for (const request of requests) assert.equal(new Headers(request.headers).get('authorization'), `Bearer ${token}`);
});
