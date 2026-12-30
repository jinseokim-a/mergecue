import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { githubInput, parse } from '../src/cli.mjs';

const remote = 'example/client';

test('open PR discovery is opt-in, ordered and bounded before network access', () => {
  assert.equal(parse(['github', remote, '--open']).limit, 4);
  const chosen = parse(['github', remote, '--base=release/2', '--open', '--limit', '20', '--plan', '--strict']);
  assert.equal(chosen.base, 'release/2');
  assert.equal(chosen.limit, 20);
  assert.ok(chosen.plan && chosen.strict);
  for (const argv of [
    ['demo', '--open'], ['check', '--base', 'main', 'feature', '--open'],
    ['github', '--open'], ['github', remote, '12', '--open'], ['github', remote, '--base', 'x', '12'],
    ['github', remote, '--open', '--base='], ['github', remote, '1', '--limit=2'],
    ['github', remote, '--open', '--repo=.'], ['demo', '--limit', '4'],
    ...['0', '21', '-1', '2.5', '2e0', '0x2', '01', 'x', ''].map(v => ['github', remote, '--open', '--limit=' + v]),
  ]) assert.throws(() => parse(argv), Error, argv.join(' '));
});

test('explicit PRs preserve caller order and never invoke discovery', async () => {
  const calls = [];
  const result = await githubInput(parse(['github', remote, '#45', '2']), {
    fetchPullRequests: (repo, numbers) => { calls.push([repo, numbers]); return { cwd: 'test' }; },
  });
  assert.deepEqual(calls, [[remote, ['45', '2']]]);
  assert.equal(result.selection, undefined);
});

test('only checked-out metadata for the chosen branch proceeds, with honest scope', async () => {
  let cleaned = 0;
  const args = parse(['github', remote, '--open', '--base=main', '--limit=2']);
  const adapter = {
    async discoverPullRequests(repo, opts) {
      assert.equal(repo, remote);
      assert.deepEqual(opts, { base: 'main', limit: 2 });
      return { base: 'main', numbers: ['17', '21'], truncated: true };
    },
    async fetchPullRequests(repo, numbers) {
      assert.equal(repo, remote);
      assert.deepEqual(numbers, ['17', '21']);
      return { baseBranch: 'main', refs: ['pr/17', 'pr/21'], dispose() { cleaned++; } };
    },
  };
  const input = await githubInput(args, adapter);
  assert.deepEqual(input.selection, { mode: 'open', limit: 2, truncated: true });
  assert.deepEqual(input.refs, ['pr/17', 'pr/21']);
  assert.equal(cleaned, 0);
  input.dispose();
  await assert.rejects(githubInput(args, { ...adapter,
    fetchPullRequests: () => ({ baseBranch: 'release', dispose() { cleaned++; } }),
  }), /target branch changed/);
  assert.equal(cleaned, 2);
});

test('an empty selection never downloads a repo or presents a green queue', async () => {
  const args = parse(['github', remote, '--open']);
  for (const truncated of [true, false]) {
    await assert.rejects(githubInput(args, {
      discoverPullRequests: () => ({ base: 'main', numbers: [], truncated }),
      fetchPullRequests: () => assert.fail('unexpected download'),
    }), e => /No open non-draft PRs/.test(e.message) && e.message.includes('later pages') === truncated);
  }
});

test('the Action rejects incompatible modes and options before fetching', () => {
  const script = fileURLToPath(new URL('../scripts/action.mjs', import.meta.url));
  for (const env of [
    { MC_PRS: 'open', MC_REFS: 'x', MC_BASE: 'main' },
    { MC_REFS: 'x', MC_BASE: 'main', MC_LIMIT: '1' },
    { MC_PRS: 'open', MC_PLAN: 'sometimes' },
    { MC_PRS: '12', MC_BASE: 'main' },
    { MC_PRS: 'open', MC_LIMIT: '999' },
    { MC_PRS: '--help' }, { MC_PRS: '--open' },
  ]) {
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8', timeout: 5000,
      env: { PATH: process.env.PATH, GITHUB_REPOSITORY: remote, ...env },
    });
    assert.equal(result.status, 2, JSON.stringify(env));
    assert.match(result.stderr, /^MergeCue error/);
    assert.doesNotMatch(result.stderr, /GitHub returned|Check connectivity/);
  }
});
