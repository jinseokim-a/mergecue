import assert from 'node:assert/strict';
import test from 'node:test';
import { githubDeployments } from '../src/ops/deployments.mjs';

const repository = 'Acme/app.js';
const api = `https://api.github.com/repos/${repository}`;
const options = { service: 'docs', environment: 'github-pages' };
const sha = 'a1'.repeat(20);
const early = '2026-01-01T00:01:00.125Z';
const late = '2026-01-01T00:02:00Z';
const success = { state: 'success', created_at: early };
const token = 'synthetic_only_123';

function deployment(id, fields) {
  return { id, sha, environment: options.environment, created_at: '2026-01-01T00:00:00Z', ...fields };
}

function sandbox(t, replies, auth) {
  const previous = process.env;
  process.env = { GH_TOKEN: 'ambient', GITHUB_TOKEN: 'ambient' };
  if (auth) process.env.MERGECUE_GITHUB_TOKEN = auth;
  t.after(() => { process.env = previous; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const reply = replies[requests.length];
    requests.push({ url: String(url), ...init });
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return requests;
}

test('orders distinct deployments by first success, retaining redeploys and historical successes after inactivity', async t => {
  const first = deployment(41, { sha: sha.toUpperCase(), repository_url: api.toLowerCase(),
    repository: { full_name: 'acme/App.js' }, url: `${api}/deployments/41` });
  const nextSha = 'b2'.repeat(20);
  const requests = sandbox(t, [
    [deployment(43, { sha: nextSha }), first, deployment(41), deployment(40), deployment(42, { environment: 'GitHub-Pages' })],
    [{ state: 'success', created_at: late }],
    [{ state: 'inactive' }, { state: 'success', created_at: late },
      { ...success, id: 52, updated_at: late, environment: options.environment, deployment_id: 41,
        repository_url: api, deployment_url: `${api}/deployments/41`, url: `${api}/deployments/41/statuses/52` },
      { state: 'pending' }],
    [success, success, { state: 'success', created_at: late }],
  ]);
  const result = await githubDeployments(repository, options);
  const record = { ...options, version: sha, sha, source: 'github', at: Date.UTC(2026, 0, 1, 0, 1, 0, 125) };
  assert.deepEqual(result, { deployments: [
    { ...record, id: 'gh-40' }, { ...record, id: 'gh-41' },
    { ...record, id: 'gh-43', sha: nextSha, version: nextSha, at: Date.UTC(2026, 0, 1, 0, 2) },
  ], scanned: 5, truncated: false });
  assert.equal(requests[0].url, `${api}/deployments?environment=github-pages&per_page=10`);
  assert.deepEqual(requests.slice(1).map(r => r.url).sort(), [40, 41, 43].map(id => `${api}/deployments/${id}/statuses?per_page=100`));
  for (const r of requests) assert.equal(new Headers(r.headers).has('authorization'), false);
});

test('uses only scoped GETs and the explicit token, never response links or payload fields', async t => {
  const environment = 'Preview / 한+&per_page=99#x';
  const untrusted = 'https://other.invalid/anything';
  const requests = sandbox(t, [[deployment(7, { environment, statuses_url: untrusted,
    payload: { version: 'untrusted' }, ref: 'not-a-version' })], [{ ...success, log_url: untrusted }]], token);
  const input = { ...options, environment, limit: 1 };
  const pending = githubDeployments(repository, input);
  Object.assign(input, { service: 'changed', environment: 'changed', limit: 2 });
  assert.deepEqual(await pending, { deployments: [{ id: 'gh-7', service: 'docs', environment, sha, version: sha,
    at: Date.UTC(2026, 0, 1, 0, 1, 0, 125), source: 'github' }], scanned: 1, truncated: true });
  assert.deepEqual(requests.map(r => r.url), [
    `${api}/deployments?environment=Preview+%2F+%ED%95%9C%2B%26per_page%3D99%23x&per_page=1`,
    `${api}/deployments/7/statuses?per_page=100`,
  ]);
  for (const r of requests) {
    assert.equal(r.method, 'GET');
    assert.equal(r.redirect, 'error');
    assert.equal(r.credentials, 'omit');
    assert.ok(r.signal instanceof AbortSignal);
    assert.equal(new Headers(r.headers).get('authorization'), `Bearer ${token}`);
  }
});

test('creation, pending, failures, inactivity and empty histories never imply success', async t => {
  const states = ['pending', 'queued', 'in_progress', 'error', 'failure', 'inactive'];
  sandbox(t, [[deployment(1), deployment(2), deployment(3)],
    states.map(state => ({ state, created_at: early })), [{ state: 'inactive', created_at: late }], []]);
  assert.deepEqual(await githubDeployments(repository, options), { deployments: [], scanned: 3, truncated: false });
});

test('bounds the scan to 20 deployments with no lookahead and reports possibly missing older deployments', async t => {
  const rows = Array.from({ length: 20 }, (_, i) => deployment(i + 1));
  const requests = sandbox(t, [rows, ...rows.map(() => [])]);
  assert.deepEqual(await githubDeployments(repository, { ...options, limit: 20 }),
    { deployments: [], scanned: 20, truncated: true });
  assert.equal(requests.length, 21);
  assert.equal(requests[0].url, `${api}/deployments?environment=github-pages&per_page=20`);
});

test('a full status page alone warns that earlier history may be missing', async t => {
  const requests = sandbox(t, [[deployment(1)], Array(100).fill({ state: 'pending' })]);
  assert.deepEqual(await githubDeployments(repository, options), { deployments: [], scanned: 1, truncated: true });
  assert.equal(requests.length, 2);
});

test('accepts 100 Unicode code points in a scope label and reports an empty deployment page', async t => {
  sandbox(t, [[]]);
  const input = { ...options, service: '🚀'.repeat(100) };
  assert.deepEqual(await githubDeployments(repository, input), { deployments: [], scanned: 0, truncated: false });
});

test('rejects unsafe names, malformed options, limits and tokens before any request', async t => {
  const requests = sandbox(t, []);
  for (const repo of ['a/..', 'a/b.git', 'other.invalid/a/b', 'a/b?x', 'a/%2f', 'a/b\n']) {
    await assert.rejects(githubDeployments(repo, options), /OWNER\/REPO/);
  }
  for (const input of [undefined, false, null, [], 'docs']) {
    await assert.rejects(githubDeployments(repository, input), /options/);
  }
  for (const limit of [0, -1, 1.5, 21, NaN, Infinity, null, '10']) {
    await assert.rejects(githubDeployments(repository, { ...options, limit }), /limit/);
  }
  for (const key of ['service', 'environment']) {
    for (const value of [undefined, 1, [], '', ' x', 'x ', 'x\0', 'x\n', 'x\u202e', 'x\ud800', 'x'.repeat(256),
      'x'.repeat(101), 'x\ue000']) {
      await assert.rejects(githubDeployments(repository, { ...options, [key]: value }), /service|environment/);
    }
  }
  process.env.MERGECUE_GITHUB_TOKEN = 'synthetic\nheader';
  await assert.rejects(githubDeployments(repository, options), /Invalid MERGECUE_GITHUB_TOKEN/);
  assert.deepEqual(requests, []);
});

test('validates the whole deployment page and rejects conflicting duplicates before looking up statuses', async t => {
  const invalid = [null, {}, Array(11).fill(deployment(1)),
    ...[null, ...[0, -1, 2.5, '2', '../statuses', Number.MAX_SAFE_INTEGER + 1].map(id => deployment(id)),
      ...[null, [], '0'.repeat(40), 'x'.repeat(40), sha.slice(1)].map(sha => deployment(2, { sha })),
      deployment(2, { environment: null }), deployment(2, { repository: { full_name: 'other/app.js' } }),
      deployment(2, { repository_url: `${api}.other` }), deployment(2, { repository_url: `${api}/../app.js` }),
      deployment(2, { url: `${api}/deployments/3` }), deployment(1, { sha: 'b'.repeat(40) }),
      deployment(1, { environment: 'staging' }),
    ].map(row => [deployment(1), row])];
  const requests = sandbox(t, invalid);
  for (const page of invalid) {
    await assert.rejects(githubDeployments(repository, options), /Invalid GitHub|mismatched|Conflicting/, JSON.stringify(page));
  }
  assert.equal(requests.length, invalid.length);
});

test('rejects malformed or contradictory statuses even after a valid success', async t => {
  const invalid = [null, {}, Array(101).fill(success),
    ...[null, { state: 'unknown' }, { state: 'success' }, { ...success, id: -1 },
      ...[null, 42, 'today', '2026-02-30T00:00:00Z', '2025-12-31T23:59:59Z'].map(created_at => ({ ...success, created_at })),
      { ...success, environment: 'GitHub-Pages' }, { ...success, deployment_id: 2 },
      { ...success, repository_url: `https://other.invalid/repos/${repository}` },
      { ...success, deployment_url: `${api}/deployments/10` }, { ...success, id: 1, url: `${api}/deployments/1/statuses/2` },
      { ...success, url: `${api}/deployments/1/statuses/undefined` }, { id: 1, state: 'failure', created_at: early },
    ].map(row => [{ ...success, id: 1 }, row])];
  sandbox(t, invalid.flatMap(page => [[deployment(1)], page]));
  for (const page of invalid) {
    await assert.rejects(githubDeployments(repository, options), /Invalid GitHub|mismatched|Conflicting|predates/, JSON.stringify(page));
  }
});

test('fails closed without exposing a partial history, transport diagnostics, credentials or response bodies', async t => {
  const failures = [
    [new Response(token, { status: 302, headers: { Location: 'https://other.invalid' } }), /HTTP 302/],
    [new Response(token, { status: 404 }), /HTTP 404/], [new Response(token), /Invalid JSON/],
    [new Response(new Uint8Array(2 * 1024 * 1024 + 1)), /exceeds/], [new Error(token), /connectivity/],
  ];
  sandbox(t, failures.flatMap(([reply]) => [[deployment(1), deployment(2)], [success], reply]), token);
  for (const [, reason] of failures) {
    await assert.rejects(githubDeployments(repository, options), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.stack, /synthetic|PR number/);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('GitHub Pages waiting statuses carry no success signal and can precede a completed release', async t => {
  const waiting = { state: 'waiting', created_at: '2026-01-01T00:00:03Z' };
  sandbox(t, [[deployment(91), deployment(92)], [success, { state: 'queued' }, waiting], [waiting]]);
  const result = await githubDeployments(repository, options);
  assert.deepEqual(result.deployments.map(d => d.id), ['gh-91']);
});
